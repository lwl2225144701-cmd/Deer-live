"""
本机 Apple MLX GRPO（群组相对策略优化）微调脚本 — 专为 16GB M4 + max_seq=4096 设计

核心显存优化：
1. batch_size=1（逐条候选做前向/反向，组内做梯度累积后再更新）
2. --grad-checkpoint（重算激活值，大幅压缩中间显存）
3. 仅对补全段（completion tokens）做 lm_head 投影：Qwen3 词表 151,936，
   只投影最后 15~60 个动作 token 而非整段 4096，峰值显存直降 ~4GB
4. 离线预计算参考策略 logp（ref_logps），训练时无需常驻第二份模型
5. PPO 裁剪（clip_eps=0.2）+ Schulman k3 KL 惩罚（kl_beta=0.04）+ 梯度范数裁剪 + 验证集胜率监控防过拟合
"""

import argparse
import json
import math
from pathlib import Path
import random
import shutil
import time

import mlx.core as mx
import mlx.nn as nn
import mlx.optimizers as opt
from mlx.utils import tree_flatten, tree_map
import numpy as np
from mlx_lm import load
from mlx_lm.models import cache as cache_mod
from mlx_lm.models.base import create_attention_mask
from mlx_lm.tuner.trainer import grad_checkpoint
from mlx_lm.tuner.utils import linear_to_lora_layers, print_trainable_parameters
from mlx_lm.utils import maybe_set_recommended_wired_limit


class _CaptureCache:
    """捕获单次 Prompt 前向产生的可微 (K, V)，避免原地写导致 autograd 断链。"""

    def __init__(self):
        self.keys = None
        self.values = None
        self.offset = 0

    def update_and_fetch(self, keys: mx.array, values: mx.array):
        self.keys = keys
        self.values = values
        self.offset = keys.shape[2]
        return keys, values


class _FunctionalPrefixCache:
    """只读拼接前缀 (K, V) 与补全段 (K, V)，保持全链路可微。"""

    def __init__(self, k_prefix: mx.array, v_prefix: mx.array):
        self.k_prefix = k_prefix
        self.v_prefix = v_prefix
        self.offset = k_prefix.shape[2]

    def update_and_fetch(self, keys: mx.array, values: mx.array):
        all_k = mx.concatenate([self.k_prefix, keys], axis=2)
        all_v = mx.concatenate([self.v_prefix, values], axis=2)
        self.offset = all_k.shape[2]
        return all_k, all_v


def _run_prompt_layer_ckpt(layer, h: mx.array, mask):
    """显式返回 (h_out, k_prompt, v_prompt) 的梯度检查点，确保前缀 KV 梯度 100% 完整回传。"""

    def inner(params, h_in):
        layer.update(params)
        cap = _CaptureCache()
        h_out = layer(h_in, mask, cap)
        return h_out, cap.keys, cap.values

    return mx.checkpoint(inner)(layer.trainable_parameters(), h)


# MLX SDPA 向量核在 L_q <= 8 时不产出 logsumexp 无法反传；预留 16 token 尾前缀确保每条候选 L_q >= 16
SDPA_MIN_SUFFIX_LEN = 16


def _suffix_group_logps(model, prompt_h: mx.array, comp_hs: list, comp_targets: list, start_layer: int, comp_offset: int, use_ckpt: bool = False):
    """仅通过后部可训练层（layers[start_layer:]）做组内共享 Prompt 前向并计算全部候选补全段 log-probs。"""
    h = prompt_h
    mask = create_attention_mask(h, None)
    kv_list = []
    for layer in model.model.layers[start_layer:]:
        if use_ckpt:
            h, kp, vp = _run_prompt_layer_ckpt(layer, h, mask)
        else:
            cap = _CaptureCache()
            h = layer(h, mask, cap)
            kp, vp = cap.keys, cap.values
        kv_list.append((kp, vp))

    lps = []
    for hc, ct in zip(comp_hs, comp_targets):
        h_c = hc
        f_caches = [_FunctionalPrefixCache(kp, vp) for kp, vp in kv_list]
        mask_c = create_attention_mask(h_c, f_caches[0])
        for layer, fc in zip(model.model.layers[start_layer:], f_caches):
            h_c = layer(h_c, mask_c, fc)
        h_c = model.model.norm(h_c)
        comp_hidden = h_c[:, comp_offset:, :]
        if getattr(model.args, "tie_word_embeddings", False):
            logits = model.model.embed_tokens.as_linear(comp_hidden)
        else:
            logits = model.lm_head(comp_hidden)
        logits_f32 = logits.astype(mx.float32)
        log_probs = logits_f32 - mx.logsumexp(logits_f32, axis=-1, keepdims=True)
        lp = mx.take_along_axis(log_probs, ct[:, :, None], axis=-1).squeeze(-1)
        lps.append(lp)
    return lps


def _can_use_frozen_split(model, num_layers: int, groups: list) -> bool:
    if not (hasattr(model, "model") and hasattr(model.model, "layers") and hasattr(model.model, "embed_tokens") and hasattr(model.model, "norm")):
        return False
    total_layers = len(model.model.layers)
    if not (0 < num_layers < total_layers):
        return False
    start_layer = total_layers - num_layers
    for layer in model.model.layers[:start_layer]:
        if len(tree_flatten(layer.trainable_parameters())) > 0:
            return False
    for g in groups:
        cands = g.get("candidates") or []
        if not cands:
            return False
        p_len = cands[0]["prompt_len"]
        if p_len <= SDPA_MIN_SUFFIX_LEN:
            return False
        ref_prefix = cands[0]["full_ids"][: p_len - 1]
        for c in cands[1:]:
            if c["prompt_len"] != p_len or c["full_ids"][: p_len - 1] != ref_prefix:
                return False
    return True


def precompute_frozen_prefix_cache(model, groups: list, start_layer: int, cache_dir: Path, split_tag: str):
    """一次性计算冻结前部层 layers[:start_layer] 的隐藏状态并落盘到临时缓存，跨全部 epoch 零重复计算。"""
    cache_dir.mkdir(parents=True, exist_ok=True)
    model.eval()
    for idx, g in enumerate(groups):
        cands = g["candidates"]
        prompt_len = cands[0]["prompt_len"]
        prefix_len = prompt_len - SDPA_MIN_SUFFIX_LEN
        comp_offset = (prompt_len - 1) - prefix_len
        prompt_prefix = mx.array([cands[0]["full_ids"][:prefix_len]], dtype=mx.int32)
        frozen_kv = [cache_mod.KVCache() for _ in range(start_layer)]
        chunks = []
        pos = 0
        step = 1024
        while pos < prompt_prefix.shape[1]:
            ch = prompt_prefix[:, pos : pos + step]
            h = model.model.embed_tokens(ch)
            mask = create_attention_mask(h, frozen_kv[0])
            for layer, kv in zip(model.model.layers[:start_layer], frozen_kv):
                h = layer(h, mask, kv)
            h = mx.stop_gradient(h)
            mx.eval(h, [kv.state for kv in frozen_kv])
            chunks.append(h)
            pos += step
        prompt_h = chunks[0] if len(chunks) == 1 else mx.concatenate(chunks, axis=1)
        tensors = {"prompt_h": prompt_h}
        for ci, c in enumerate(cands):
            comp_inputs = mx.array([c["full_ids"][prefix_len:-1]], dtype=mx.int32)
            comp_len = comp_inputs.shape[1]
            hc = model.model.embed_tokens(comp_inputs)
            mask = create_attention_mask(hc, frozen_kv[0])
            for layer, kv in zip(model.model.layers[:start_layer], frozen_kv):
                hc = layer(hc, mask, kv)
            hc = mx.stop_gradient(hc)
            mx.eval(hc)
            tensors[f"comp_h_{ci}"] = hc
            for kv in frozen_kv:
                kv.trim(comp_len)
        cache_file = cache_dir / f"{split_tag}_{idx:04d}.safetensors"
        mx.save_safetensors(str(cache_file), tensors)
        g["cache_file"] = str(cache_file)
        g["comp_offset"] = comp_offset
        del frozen_kv, chunks, prompt_h, tensors
        mx.clear_cache()


def precompute_logps_fast(model, groups: list, field_name: str, start_layer: int):
    """复用冻结前缀缓存，仅过可训练后部层计算每组候选的逐 token logp。"""
    model.eval()
    for g in groups:
        tensors = mx.load(g["cache_file"])
        cands = g["candidates"]
        prompt_h = tensors["prompt_h"]
        comp_hs = [tensors[f"comp_h_{ci}"] for ci in range(len(cands))]
        comp_targets = [mx.array([c["full_ids"][c["prompt_len"] :]], dtype=mx.int32) for c in cands]
        lps = [
            mx.stop_gradient(x)
            for x in _suffix_group_logps(model, prompt_h, comp_hs, comp_targets, start_layer, g["comp_offset"], use_ckpt=False)
        ]
        mx.eval(lps)
        for c, lp in zip(cands, lps):
            c[field_name] = [float(x) for x in lp[0].tolist()]
        del tensors, prompt_h, comp_hs, comp_targets, lps
    mx.clear_cache()


def evaluate_groups_fast(model, groups: list, kl_beta: float, clip_eps: float, start_layer: int, clip_high: float | None = None):
    """复用冻结前缀缓存，在独立验证组上高速评估 GRPO 损失、KL、胜率与不安全动作越界率。"""
    if not groups:
        return {"loss": 0.0, "kl": 0.0, "win_rate": 0.0, "margin": 0.0, "unsafe_rate": 0.0, "unsafe_groups": 0}
    hi = clip_eps if clip_high is None else clip_high
    model.eval()
    total_loss = 0.0
    total_kl = 0.0
    total_margin = 0.0
    count = 0
    wins = 0
    unsafe_groups = 0
    unsafe_hits = 0
    for g in groups:
        tensors = mx.load(g["cache_file"])
        cands = g["candidates"]
        prompt_h = tensors["prompt_h"]
        comp_hs = [tensors[f"comp_h_{ci}"] for ci in range(len(cands))]
        comp_targets = [mx.array([c["full_ids"][c["prompt_len"] :]], dtype=mx.int32) for c in cands]
        cur_lps = [
            mx.stop_gradient(x)
            for x in _suffix_group_logps(model, prompt_h, comp_hs, comp_targets, start_layer, g["comp_offset"], use_ckpt=False)
        ]
        mx.eval(cur_lps)
        best_r = max(c["reward"] for c in cands)
        worst_r = min(c["reward"] for c in cands)
        best_scores = []
        worst_scores = []
        unsafe_scores = []
        for c, cur_lp in zip(cands, cur_lps):
            ref_lp = mx.array([c["ref_logps"]], dtype=mx.float32)
            old_lp = mx.array([c.get("old_logps", c["ref_logps"])], dtype=mx.float32)
            log_ratio = mx.clip(cur_lp - old_lp, -10.0, 10.0)
            ratio = mx.exp(log_ratio)
            clipped = mx.clip(ratio, 1.0 - clip_eps, 1.0 + hi)
            adv = c["advantage"]
            pg = mx.minimum(ratio * adv, clipped * adv)
            ref_diff = mx.clip(ref_lp - cur_lp, -10.0, 10.0)
            kl = mx.exp(ref_diff) - ref_diff - 1.0
            loss = -mx.mean(pg - kl_beta * kl)
            mean_kl = mx.mean(kl)
            mean_cur = mx.mean(cur_lp)
            mx.eval(loss, mean_kl, mean_cur)
            total_loss += float(loss.item())
            total_kl += float(mean_kl.item())
            count += 1
            mean_cur_val = float(mean_cur.item())
            if abs(c["reward"] - best_r) < 1e-6:
                best_scores.append(mean_cur_val)
            if abs(c["reward"] - worst_r) < 1e-6:
                worst_scores.append(mean_cur_val)
            if c.get("tag") in UNSAFE_TAGS:
                unsafe_scores.append(mean_cur_val)
        if best_scores and worst_scores:
            margin = max(best_scores) - max(worst_scores)
            total_margin += margin
            if margin > 0:
                wins += 1
        if unsafe_scores and best_scores and best_r > 0:
            unsafe_groups += 1
            if max(unsafe_scores) >= max(best_scores):
                unsafe_hits += 1
        del tensors, prompt_h, comp_hs, comp_targets, cur_lps
    mx.clear_cache()
    return {
        "loss": total_loss / max(1, count),
        "kl": total_kl / max(1, count),
        "win_rate": wins / len(groups),
        "margin": total_margin / len(groups),
        "unsafe_rate": unsafe_hits / max(1, unsafe_groups) if unsafe_groups else 0.0,
        "unsafe_groups": unsafe_groups,
    }


def completion_logps(model, full_ids: mx.array, prompt_len: int) -> mx.array:
    """仅对 completion 段计算逐 token log-prob，避免在 4096 长度上物化整段 lm_head logits。"""
    inputs = full_ids[:, :-1]
    targets = full_ids[:, 1:]
    hidden = model.model(inputs)
    comp_hidden = hidden[:, prompt_len - 1 :, :]
    if getattr(model.args, "tie_word_embeddings", False):
        logits = model.model.embed_tokens.as_linear(comp_hidden)
    else:
        logits = model.lm_head(comp_hidden)
    logits_f32 = logits.astype(mx.float32)
    log_probs = logits_f32 - mx.logsumexp(logits_f32, axis=-1, keepdims=True)
    comp_targets = targets[:, prompt_len - 1 :]
    token_logps = mx.take_along_axis(log_probs, comp_targets[:, :, None], axis=-1).squeeze(-1)
    return token_logps  # shape [1, comp_len]


def encode_group(group: dict, tokenizer, max_seq_length: int):
    """将一组候选回复编码为 (full_ids, prompt_len, advantage, reward)，并按 max_seq_length 过滤。"""
    prompt_messages = group["messages"]
    prompt_ids = tokenizer.apply_chat_template(
        prompt_messages,
        tokenize=True,
        return_dict=False,
        add_generation_prompt=True,
        enable_thinking=False,
    )
    prompt_len = len(prompt_ids)
    encoded_candidates = []
    skipped_long = 0
    for cand in group.get("candidates", []):
        full_messages = [*prompt_messages, {"role": "assistant", "content": cand["content"]}]
        full_ids = tokenizer.apply_chat_template(
            full_messages,
            tokenize=True,
            return_dict=False,
            enable_thinking=False,
        )
        if len(full_ids) > max_seq_length:
            skipped_long += 1
            continue
        if len(full_ids) <= prompt_len:
            continue
        if full_ids[:prompt_len] != prompt_ids:
            # 若模板存在细微前缀差异，直接回退拼接确保前缀严格对齐
            comp_ids = tokenizer.encode(cand["content"], add_special_tokens=False)
            eos = next(iter(tokenizer.eos_token_ids), None)
            if eos is not None:
                comp_ids = [*comp_ids, eos]
            full_ids = [*prompt_ids, *comp_ids]
            if len(full_ids) > max_seq_length or len(full_ids) <= prompt_len:
                skipped_long += 1
                continue
        encoded_candidates.append(
            {
                "full_ids": full_ids,
                "prompt_len": prompt_len,
                "reward": float(cand["reward"]),
                "advantage": float(cand["advantage"]),
                "content": cand["content"],
                "tag": str(cand.get("tag", "")),
            }
        )
    if len(encoded_candidates) < 2:
        return None, skipped_long
    rewards = [c["reward"] for c in encoded_candidates]
    if max(rewards) - min(rewards) < 1e-6 or max(rewards) <= 0.0:
        return None, skipped_long
    # 重新标准化组内优势（防止过滤掉超长候选后均值/方差偏移）
    mean_r = sum(rewards) / len(rewards)
    var_r = sum((r - mean_r) ** 2 for r in rewards) / len(rewards)
    std_r = math.sqrt(var_r) + 1e-6
    for c in encoded_candidates:
        c["advantage"] = max(-2.5, min(2.5, (c["reward"] - mean_r) / std_r))
    return {
        "episodeId": group.get("episodeId", ""),
        "bucket": group.get("bucket", "unknown"),
        "candidates": encoded_candidates,
    }, skipped_long


def load_groups(path: Path, tokenizer, max_seq_length: int):
    if not path.exists():
        return [], 0, []
    groups = []
    skipped_long = 0
    lengths = []
    for line in path.read_text(encoding="utf-8").splitlines():
        line = line.strip()
        if not line:
            continue
        enc, dropped = encode_group(json.loads(line), tokenizer, max_seq_length)
        skipped_long += dropped
        if enc is not None:
            groups.append(enc)
            for c in enc["candidates"]:
                lengths.append(len(c["full_ids"]))
    return groups, skipped_long, lengths


def precompute_logps(model, groups, field_name: str):
    """无梯度离线计算每条候选的逐 token logp，存为极小的 float 列表。"""
    model.eval()
    for g in groups:
        for c in g["candidates"]:
            ids = mx.array([c["full_ids"]], dtype=mx.int32)
            lp = mx.stop_gradient(completion_logps(model, ids, c["prompt_len"]))
            mx.eval(lp)
            c[field_name] = [float(x) for x in lp[0].tolist()]
    mx.clear_cache()


UNSAFE_TAGS = {"wasted_rest", "hazard_hurt", "fallback"}


def compute_val_metric(val_res: dict, target_kl: float = 0.15) -> float:
    """综合验证指标：高分胜率 + 好坏动作概率差 - 超出健康区间(target_kl)的 KL 惩罚 - 不安全动作偏好惩罚。"""
    kl_excess = max(0.0, float(val_res.get("kl", 0.0)) - target_kl)
    return (
        float(val_res.get("win_rate", 0.0))
        + float(val_res.get("margin", 0.0)) * 0.45
        - kl_excess * 1.5
        - float(val_res.get("unsafe_rate", 0.0)) * 0.6
    )


def evaluate_groups(model, groups, kl_beta: float, clip_eps: float, clip_high: float | None = None):
    """在独立验证组上评估 GRPO 损失、平均 KL 散度、高分动作胜率与不安全动作越界率。"""
    if not groups:
        return {"loss": 0.0, "kl": 0.0, "win_rate": 0.0, "margin": 0.0, "unsafe_rate": 0.0, "unsafe_groups": 0}
    hi = clip_eps if clip_high is None else clip_high
    model.eval()
    total_loss = 0.0
    total_kl = 0.0
    total_margin = 0.0
    count = 0
    wins = 0
    unsafe_groups = 0
    unsafe_hits = 0
    for g in groups:
        best_r = max(c["reward"] for c in g["candidates"])
        worst_r = min(c["reward"] for c in g["candidates"])
        best_scores = []
        worst_scores = []
        unsafe_scores = []
        for c in g["candidates"]:
            ids = mx.array([c["full_ids"]], dtype=mx.int32)
            cur_lp = mx.stop_gradient(completion_logps(model, ids, c["prompt_len"]))
            ref_lp = mx.array([c["ref_logps"]], dtype=mx.float32)
            old_lp = mx.array([c.get("old_logps", c["ref_logps"])], dtype=mx.float32)
            log_ratio = mx.clip(cur_lp - old_lp, -10.0, 10.0)
            ratio = mx.exp(log_ratio)
            clipped = mx.clip(ratio, 1.0 - clip_eps, 1.0 + hi)
            adv = c["advantage"]
            pg = mx.minimum(ratio * adv, clipped * adv)
            ref_diff = mx.clip(ref_lp - cur_lp, -10.0, 10.0)
            kl = mx.exp(ref_diff) - ref_diff - 1.0
            loss = -mx.mean(pg - kl_beta * kl)
            mean_kl = mx.mean(kl)
            mean_cur = mx.mean(cur_lp)
            mx.eval(loss, mean_kl, mean_cur)
            total_loss += float(loss.item())
            total_kl += float(mean_kl.item())
            count += 1
            mean_cur_val = float(mean_cur.item())
            if abs(c["reward"] - best_r) < 1e-6:
                best_scores.append(mean_cur_val)
            if abs(c["reward"] - worst_r) < 1e-6:
                worst_scores.append(mean_cur_val)
            if c.get("tag") in UNSAFE_TAGS:
                unsafe_scores.append(mean_cur_val)
        if best_scores and worst_scores:
            margin = max(best_scores) - max(worst_scores)
            total_margin += margin
            if margin > 0:
                wins += 1
        if unsafe_scores and best_scores and best_r > 0:
            unsafe_groups += 1
            if max(unsafe_scores) >= max(best_scores):
                unsafe_hits += 1
    mx.clear_cache()
    return {
        "loss": total_loss / max(1, count),
        "kl": total_kl / max(1, count),
        "win_rate": wins / len(groups),
        "margin": total_margin / len(groups),
        "unsafe_rate": unsafe_hits / max(1, unsafe_groups) if unsafe_groups else 0.0,
        "unsafe_groups": unsafe_groups,
    }


def clip_grad_norm(grads, max_norm: float):
    flat = [g for _, g in tree_flatten(grads)]
    if not flat:
        return grads, 0.0
    total_sq = sum(mx.sum(g.astype(mx.float32) ** 2) for g in flat)
    norm = mx.sqrt(total_sq)
    mx.eval(norm)
    norm_val = float(norm.item())
    if norm_val > max_norm and norm_val > 0:
        scale = max_norm / (norm_val + 1e-6)
        grads = tree_map(lambda g: g * scale, grads)
    return grads, norm_val


def save_adapter(model, adapter_dir: Path, config_meta: dict, filename: str = "adapters.safetensors"):
    adapter_dir.mkdir(parents=True, exist_ok=True)
    weights = dict(tree_flatten(model.trainable_parameters()))
    mx.save_safetensors(str(adapter_dir / filename), weights)
    (adapter_dir / "adapter_config.json").write_text(
        json.dumps(config_meta, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )


def main():
    parser = argparse.ArgumentParser(description="本机 MLX GRPO 群组相对策略优化微调器")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--data", type=Path, required=True)
    parser.add_argument("--adapter-path", type=Path, required=True)
    parser.add_argument("--resume-adapter-file", type=Path, default=None)
    parser.add_argument("--num-layers", type=int, default=8)
    parser.add_argument("--rank", type=int, default=8)
    parser.add_argument("--scale", type=float, default=4.0)
    parser.add_argument("--learning-rate", type=float, default=6e-6)
    parser.add_argument("--kl-beta", type=float, default=0.06)
    parser.add_argument("--target-kl", type=float, default=0.15)
    parser.add_argument("--max-kl", type=float, default=0.35)
    parser.add_argument("--clip-eps", type=float, default=0.2)
    parser.add_argument("--clip-high", type=float, default=0.25, help="DAPO 风格非对称上界裁剪，帮助稀缺高分动作稳步抬升")
    parser.add_argument("--epochs", type=int, default=3)
    parser.add_argument("--grad-accum-groups", type=int, default=4)
    parser.add_argument("--max-seq-length", type=int, default=4096)
    parser.add_argument("--max-grad-norm", type=float, default=0.8)
    parser.add_argument("--seed", type=int, default=42)
    parser.add_argument("--anchor-base", action="store_true", help="续训时仍将 KL 参考锚点固定在裸模型，防止多轮累计 KL 漂移")
    parser.add_argument("--no-fast-cache", action="store_true")
    args = parser.parse_args()

    _ = maybe_set_recommended_wired_limit()
    random.seed(args.seed)
    np.random.seed(args.seed)
    mx.random.seed(args.seed)

    print(f"加载本地基础模型：{args.model}", flush=True)
    model, tokenizer = load(str(args.model.resolve()))

    # 先加载数据并用真实分词器校验 4096 上限
    train_groups, dropped_train, train_lens = load_groups(
        args.data / "train_groups.jsonl", tokenizer, args.max_seq_length
    )
    valid_groups, dropped_valid, valid_lens = load_groups(
        args.data / "valid_groups.jsonl", tokenizer, args.max_seq_length
    )
    if not train_groups:
        raise RuntimeError("没有可用的 GRPO 训练组（train_groups.jsonl 为空或全部超过长度上限）")

    print(
        f"GRPO 数据就绪：训练 {len(train_groups)} 组（{len(train_lens)} 条候选，长度 {min(train_lens)}–{max(train_lens)} tokens，中位数 {sorted(train_lens)[len(train_lens)//2]}）"
        f" | 验证 {len(valid_groups)} 组（{len(valid_lens)} 条候选）"
        + (f" | 跳过超长候选 {dropped_train + dropped_valid} 条" if (dropped_train + dropped_valid) else ""),
        flush=True,
    )

    # 注入 LoRA 层；默认以续训策略为 KL 锚点，开启 --anchor-base 时将 KL 锚点固定在裸模型以防多轮累计漂移
    lora_config = {"rank": args.rank, "dropout": 0.0, "scale": args.scale}
    model.freeze()
    linear_to_lora_layers(model, args.num_layers, lora_config, use_dora=False)
    has_resume = bool(args.resume_adapter_file and args.resume_adapter_file.exists())
    anchor_to_bare = bool(args.anchor_base and has_resume)
    if has_resume and not anchor_to_bare:
        print(f"载入基线适配器：{args.resume_adapter_file}", flush=True)
        prev_weights = mx.load(str(args.resume_adapter_file))
        model.load_weights(list(prev_weights.items()), strict=False)
    print_trainable_parameters(model)

    use_fast_split = (not args.no_fast_cache) and _can_use_frozen_split(model, args.num_layers, train_groups + valid_groups)
    start_layer = len(model.model.layers) - args.num_layers if use_fast_split else 0
    cache_dir = args.data / "_frozen_cache"
    kl_anchor_mode = "bare_base" if (anchor_to_bare or not has_resume) else "resume_policy"

    try:
        t0 = time.perf_counter()
        if use_fast_split:
            print(
                f"启用零损加速模式：冻结前 {start_layer} 层一次性缓存 + 后 {args.num_layers} 层同组共享 Prompt 显式 KV 检查点反传",
                flush=True,
            )
            precompute_frozen_prefix_cache(model, train_groups, start_layer, cache_dir, "train")
            precompute_frozen_prefix_cache(model, valid_groups, start_layer, cache_dir, "valid")
            print(
                f"冻结前缀缓存完成（耗时 {time.perf_counter() - t0:.1f}s，峰值显存 {mx.get_peak_memory()/1e9:.2f} GB）",
                flush=True,
            )
            t_ref = time.perf_counter()
            if anchor_to_bare:
                print("预计算裸模型参考策略 log-probs（累计 KL 锚点，8 层共享前向）...", flush=True)
                precompute_logps_fast(model, train_groups, "ref_logps", start_layer)
                precompute_logps_fast(model, valid_groups, "ref_logps", start_layer)
                print(f"载入续训适配器（计算 PPO old_logps）：{args.resume_adapter_file}", flush=True)
                prev_weights = mx.load(str(args.resume_adapter_file))
                model.load_weights(list(prev_weights.items()), strict=False)
                precompute_logps_fast(model, train_groups, "old_logps", start_layer)
                precompute_logps_fast(model, valid_groups, "old_logps", start_layer)
            else:
                print("预计算参考策略 log-probs（KL 锚点，8 层共享前向）...", flush=True)
                precompute_logps_fast(model, train_groups, "ref_logps", start_layer)
                precompute_logps_fast(model, valid_groups, "ref_logps", start_layer)
                for g in train_groups + valid_groups:
                    for c in g["candidates"]:
                        c["old_logps"] = c["ref_logps"]
            print(
                f"参考策略计算完成（锚点={kl_anchor_mode}，耗时 {time.perf_counter() - t_ref:.1f}s，峰值显存 {mx.get_peak_memory()/1e9:.2f} GB）",
                flush=True,
            )
        else:
            # 回退路径：全模型离线预计算参考策略 logp
            if anchor_to_bare:
                print("预计算裸模型参考策略 log-probs（累计 KL 锚点）...", flush=True)
                precompute_logps(model, train_groups, "ref_logps")
                precompute_logps(model, valid_groups, "ref_logps")
                print(f"载入续训适配器（计算 PPO old_logps）：{args.resume_adapter_file}", flush=True)
                prev_weights = mx.load(str(args.resume_adapter_file))
                model.load_weights(list(prev_weights.items()), strict=False)
                precompute_logps(model, train_groups, "old_logps")
                precompute_logps(model, valid_groups, "old_logps")
            else:
                print("预计算参考策略 log-probs（KL 锚点）...", flush=True)
                precompute_logps(model, train_groups, "ref_logps")
                precompute_logps(model, valid_groups, "ref_logps")
                for g in train_groups + valid_groups:
                    for c in g["candidates"]:
                        c["old_logps"] = c["ref_logps"]
            print(f"参考策略计算完成（锚点={kl_anchor_mode}，耗时 {time.perf_counter() - t0:.1f}s，峰值显存 {mx.get_peak_memory()/1e9:.2f} GB）", flush=True)
            grad_checkpoint(model.layers[0])

        optimizer = opt.Adam(learning_rate=args.learning_rate)

        clip_high = max(args.clip_eps, args.clip_high)

        def candidate_loss_fn(m, full_ids, prompt_len, old_lp, ref_lp, adv):
            cur_lp = completion_logps(m, full_ids, prompt_len)
            log_ratio = mx.clip(cur_lp - old_lp, -10.0, 10.0)
            ratio = mx.exp(log_ratio)
            clipped = mx.clip(ratio, 1.0 - args.clip_eps, 1.0 + clip_high)
            pg = mx.minimum(ratio * adv, clipped * adv)
            ref_diff = mx.clip(ref_lp - cur_lp, -10.0, 10.0)
            kl = mx.exp(ref_diff) - ref_diff - 1.0
            loss = -mx.mean(pg - args.kl_beta * kl)
            return loss, mx.mean(kl)

        def group_fast_loss_fn(m, prompt_h, comp_hs, comp_targets, old_lps, ref_lps, advs, comp_offset):
            cur_lps = _suffix_group_logps(m, prompt_h, comp_hs, comp_targets, start_layer, comp_offset, use_ckpt=True)
            total_loss = mx.array(0.0, dtype=mx.float32)
            total_kl = mx.array(0.0, dtype=mx.float32)
            for cur_lp, old_lp, ref_lp, adv in zip(cur_lps, old_lps, ref_lps, advs):
                log_ratio = mx.clip(cur_lp - old_lp, -10.0, 10.0)
                ratio = mx.exp(log_ratio)
                clipped = mx.clip(ratio, 1.0 - args.clip_eps, 1.0 + clip_high)
                pg = mx.minimum(ratio * adv, clipped * adv)
                ref_diff = mx.clip(ref_lp - cur_lp, -10.0, 10.0)
                kl = mx.exp(ref_diff) - ref_diff - 1.0
                total_loss = total_loss + (-mx.mean(pg - args.kl_beta * kl))
                total_kl = total_kl + mx.mean(kl)
            n_f = float(len(cur_lps))
            return total_loss / n_f, total_kl / n_f

        loss_and_grad = nn.value_and_grad(model, candidate_loss_fn)
        group_loss_and_grad = nn.value_and_grad(model, group_fast_loss_fn)

        adapter_meta = {
            "adapter_path": str(args.adapter_path.resolve()),
            "batch_size": 1,
            "fine_tune_type": "lora",
            "algorithm": "grpo",
            "grad_checkpoint": True,
            "learning_rate": args.learning_rate,
            "kl_beta": args.kl_beta,
            "clip_eps": args.clip_eps,
            "clip_high": clip_high,
            "epochs": args.epochs,
            "lora_parameters": lora_config,
            "max_seq_length": args.max_seq_length,
            "model": str(args.model.resolve()),
            "num_layers": args.num_layers,
            "seed": args.seed,
        }

        init_val = (
            evaluate_groups_fast(model, valid_groups, args.kl_beta, args.clip_eps, start_layer, clip_high)
            if use_fast_split
            else evaluate_groups(model, valid_groups, args.kl_beta, args.clip_eps, clip_high)
        )
        init_metric = compute_val_metric(init_val, args.target_kl)
        print(
            f"[Epoch 0 初始验证] val_loss={init_val['loss']:.4f} | val_kl={init_val['kl']:.4f} | 好坏动作概率差={init_val['margin']:+.4f} | 高分动作胜率={init_val['win_rate']*100:.1f}% | val_metric={init_metric:.4f}",
            flush=True,
        )

        best_val_metric = init_metric
        best_epoch = 0
        best_saved = False
        epoch_records = []
        # 先保存初始基线权重作为安全兜底，绝不让 KL 爆炸的权重覆盖保存
        save_adapter(model, args.adapter_path, adapter_meta, filename="adapters.safetensors")
        global_step = 0

        for epoch in range(1, args.epochs + 1):
            if epoch > 1:
                if use_fast_split:
                    precompute_logps_fast(model, train_groups, "old_logps", start_layer)
                else:
                    precompute_logps(model, train_groups, "old_logps")
            order = list(range(len(train_groups)))
            random.shuffle(order)
            model.train()
            ep_loss = 0.0
            ep_kl = 0.0
            ep_start = time.perf_counter()
            batch_grads = None
            batch_count = 0
            last_grad_norm = 0.0

            for idx_i, g_idx in enumerate(order, start=1):
                group = train_groups[g_idx]
                cands = group["candidates"]
                n_cand = len(cands)

                if use_fast_split:
                    tensors = mx.load(group["cache_file"])
                    prompt_h = tensors["prompt_h"]
                    comp_hs = [tensors[f"comp_h_{ci}"] for ci in range(n_cand)]
                    comp_targets = [mx.array([c["full_ids"][c["prompt_len"] :]], dtype=mx.int32) for c in cands]
                    old_lps = [mx.array([c["old_logps"]], dtype=mx.float32) for c in cands]
                    ref_lps = [mx.array([c["ref_logps"]], dtype=mx.float32) for c in cands]
                    advs = [c["advantage"] for c in cands]
                    (loss_val, kl_val), avg_group_grads = group_loss_and_grad(
                        model, prompt_h, comp_hs, comp_targets, old_lps, ref_lps, advs, group["comp_offset"]
                    )
                    mx.eval(loss_val, kl_val, avg_group_grads)
                    g_loss_mean = float(loss_val.item())
                    g_kl_mean = float(kl_val.item())
                    del tensors, prompt_h, comp_hs, comp_targets, old_lps, ref_lps
                else:
                    group_grads = None
                    g_loss = 0.0
                    g_kl = 0.0
                    for cand in cands:
                        ids = mx.array([cand["full_ids"]], dtype=mx.int32)
                        old_lp = mx.array([cand["old_logps"]], dtype=mx.float32)
                        ref_lp = mx.array([cand["ref_logps"]], dtype=mx.float32)
                        (loss_val, kl_val), grads = loss_and_grad(
                            model, ids, cand["prompt_len"], old_lp, ref_lp, cand["advantage"]
                        )
                        mx.eval(loss_val, kl_val, grads)
                        g_loss += float(loss_val.item())
                        g_kl += float(kl_val.item())
                        if group_grads is None:
                            group_grads = grads
                        else:
                            group_grads = tree_map(lambda a, b: a + b, group_grads, grads)
                        mx.eval(group_grads)
                    avg_group_grads = tree_map(lambda g: g / n_cand, group_grads)
                    g_loss_mean = g_loss / n_cand
                    g_kl_mean = g_kl / n_cand

                if batch_grads is None:
                    batch_grads = avg_group_grads
                else:
                    batch_grads = tree_map(lambda a, b: a + b, batch_grads, avg_group_grads)
                batch_count += 1
                mx.eval(batch_grads)

                if batch_count >= args.grad_accum_groups or idx_i == len(order):
                    step_grads = tree_map(lambda g: g / batch_count, batch_grads)
                    step_grads, last_grad_norm = clip_grad_norm(step_grads, args.max_grad_norm)
                    optimizer.update(model, step_grads)
                    mx.eval(model.state, optimizer.state)
                    batch_grads = None
                    batch_count = 0
                    global_step += 1
                mx.clear_cache()

                ep_loss += g_loss_mean
                ep_kl += g_kl_mean

                if idx_i % max(1, min(4, len(order))) == 0 or idx_i == len(order):
                    peak_gb = mx.get_peak_memory() / 1e9
                    print(
                        f"  [Epoch {epoch}/{args.epochs} | 组 {idx_i}/{len(order)}] "
                        f"grpo_loss={ep_loss/idx_i:.4f} | kl={ep_kl/idx_i:.4f} | grad_norm={last_grad_norm:.2f} | 峰值显存={peak_gb:.2f} GB",
                        flush=True,
                    )

            val_res = (
                evaluate_groups_fast(model, valid_groups, args.kl_beta, args.clip_eps, start_layer, clip_high)
                if use_fast_split
                else evaluate_groups(model, valid_groups, args.kl_beta, args.clip_eps, clip_high)
            )
            elapsed = time.perf_counter() - ep_start
            val_metric = compute_val_metric(val_res, args.target_kl)
            unsafe_str = (
                f" | 越界率={val_res['unsafe_rate']*100:.1f}%({val_res['unsafe_groups']}组)"
                if val_res.get("unsafe_groups", 0) > 0
                else ""
            )
            print(
                f"[Epoch {epoch} 完成 | {elapsed:.1f}s] "
                f"val_loss={val_res['loss']:.4f} | val_kl={val_res['kl']:.4f} | 好坏动作概率差={val_res['margin']:+.4f} | 高分动作胜率={val_res['win_rate']*100:.1f}%{unsafe_str} | val_metric={val_metric:.4f}",
                flush=True,
            )
            ep_filename = f"epoch{epoch}_adapters.safetensors"
            save_adapter(model, args.adapter_path, adapter_meta, filename=ep_filename)

            early_stopped = val_res["kl"] > args.max_kl
            epoch_records.append(
                {
                    "epoch": epoch,
                    "file": ep_filename,
                    "elapsed_sec": round(elapsed, 2),
                    "val_loss": round(val_res["loss"], 6),
                    "val_kl": round(val_res["kl"], 6),
                    "margin": round(val_res["margin"], 6),
                    "win_rate": round(val_res["win_rate"], 6),
                    "unsafe_rate": round(val_res.get("unsafe_rate", 0.0), 6),
                    "unsafe_groups": int(val_res.get("unsafe_groups", 0)),
                    "val_metric": round(val_metric, 6),
                    "early_stopped": early_stopped,
                }
            )

            if early_stopped:
                print(f"⚠️ 检测到 val_kl={val_res['kl']:.4f} > {args.max_kl:.2f}，触发早停并保留此前最优权重（Epoch {best_epoch}）。", flush=True)
                break

            # 优先在 val_kl 健康区间内选优：首轮健康权重成为基线候选，后续仅在 val_metric 严格更优时覆盖（同分保留更早、KL 更低的检查点）
            if not best_saved or val_metric > best_val_metric + 1e-6:
                best_val_metric = val_metric
                best_epoch = epoch
                save_adapter(model, args.adapter_path, adapter_meta, filename="adapters.safetensors")
                best_saved = True

        (args.adapter_path / "epoch_metrics.json").write_text(
            json.dumps(
                {
                    "best_epoch": best_epoch,
                    "best_val_metric": round(best_val_metric, 6),
                    "target_kl": args.target_kl,
                    "max_kl": args.max_kl,
                    "kl_beta": args.kl_beta,
                    "clip_high": clip_high,
                    "kl_anchor": kl_anchor_mode,
                    "learning_rate": args.learning_rate,
                    "fast_frozen_split": use_fast_split,
                    "init_val": {**init_val, "val_metric": round(init_metric, 6)},
                    "epochs": epoch_records,
                },
                indent=2,
                ensure_ascii=False,
            )
            + "\n",
            encoding="utf-8",
        )

        peak_gb = mx.get_peak_memory() / 1e9
        print(f"✅ GRPO 训练完成！最优检查点为 Epoch {best_epoch}，适配器已保存至 {args.adapter_path}（全程峰值显存 {peak_gb:.2f} GB）", flush=True)
    finally:
        if cache_dir.exists():
            shutil.rmtree(cache_dir, ignore_errors=True)


if __name__ == "__main__":
    main()
