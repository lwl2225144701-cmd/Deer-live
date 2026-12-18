"""
本地 RSI 累计 KL 漂移与过拟合审计工具（相对裸模型 qwen3-8b-4bit）

复用 mlx-grpo.py 的冻结前缀缓存，在独立验证组上同时评估一个或多个适配器的：
- LoRA 权重范数（L2 / max_abs）
- 相对原始裸模型的累计 total_kl（防止多轮接力续训造成隐性分布漂移）
- 独立验证集高分动作胜率（win_rate）、好坏动作概率差（margin）与不安全动作越界率（unsafe_rate）
"""

import argparse
import importlib.util
import json
import math
from pathlib import Path
import shutil
import tempfile

import mlx.core as mx
from mlx_lm import load
from mlx_lm.tuner.utils import linear_to_lora_layers
from mlx_lm.utils import maybe_set_recommended_wired_limit


def load_grpo_module():
    grpo_path = Path(__file__).resolve().parent / "mlx-grpo.py"
    spec = importlib.util.spec_from_file_location("mlx_grpo", str(grpo_path))
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def resolve_adapter_spec(raw: Path):
    resolved = raw.resolve()
    if resolved.is_file() and resolved.suffix == ".safetensors":
        weight_file = resolved
        cfg_file = resolved.parent / "adapter_config.json"
        label = f"{resolved.parent.parent.name}/{resolved.name}"
    else:
        weight_file = resolved / "adapters.safetensors"
        cfg_file = resolved / "adapter_config.json"
        label = resolved.name if resolved.name == "best-adapter" else f"{resolved.parent.name}/{resolved.name}"
    if not weight_file.exists():
        raise FileNotFoundError(f"未找到适配器权重文件：{weight_file}")
    if not cfg_file.exists():
        raise FileNotFoundError(f"未找到适配器配置：{cfg_file}")
    return label, weight_file, cfg_file


def kl_health_badge(total_kl: float) -> str:
    if total_kl <= 0.35:
        return "✅ 健康"
    if total_kl <= 1.0:
        return "⚠️ 偏高"
    return "🔴 漂移警报"


def main():
    parser = argparse.ArgumentParser(description="相对裸模型的累计 KL 与独立验证集体检工具")
    parser.add_argument("--model", type=Path, required=True)
    parser.add_argument("--valid", type=Path, required=True)
    parser.add_argument("--adapter", type=Path, action="append", required=True, help="适配器目录或 .safetensors 文件（可多次指定）")
    parser.add_argument("--kl-beta", type=float, default=0.08)
    parser.add_argument("--clip-eps", type=float, default=0.2)
    parser.add_argument("--max-seq-length", type=int, default=4096)
    parser.add_argument("--json-out", type=Path, default=None)
    args = parser.parse_args()

    _ = maybe_set_recommended_wired_limit()
    grpo = load_grpo_module()

    specs = [resolve_adapter_spec(p) for p in args.adapter]
    first_cfg = json.loads(specs[0][2].read_text(encoding="utf-8"))

    print(f"加载本地裸模型：{args.model}", flush=True)
    model, tokenizer = load(str(args.model.resolve()))
    valid_groups, dropped, _ = grpo.load_groups(args.valid, tokenizer, args.max_seq_length)
    if not valid_groups:
        raise RuntimeError(f"未在 {args.valid} 中加载到有效验证组")
    print(f"独立验证集就绪：{len(valid_groups)} 组（跳过超长 {dropped} 条）", flush=True)

    model.freeze()
    linear_to_lora_layers(model, first_cfg["num_layers"], first_cfg["lora_parameters"], use_dora=False)
    use_fast = grpo._can_use_frozen_split(model, first_cfg["num_layers"], valid_groups)
    start_layer = len(model.model.layers) - first_cfg["num_layers"] if use_fast else 0

    tmp_cache = Path(tempfile.mkdtemp(prefix="deerlive-kl-audit-"))
    report = {"valid_file": str(args.valid), "valid_groups": len(valid_groups), "results": []}
    try:
        # 构造裸模型参考策略（lora_b=0）
        first_weights = mx.load(str(specs[0][1]))
        zero_weights = {k: (mx.zeros_like(v) if "lora_b" in k else v) for k, v in first_weights.items()}
        model.load_weights(list(zero_weights.items()), strict=False)

        if use_fast:
            grpo.precompute_frozen_prefix_cache(model, valid_groups, start_layer, tmp_cache, "valid")
            grpo.precompute_logps_fast(model, valid_groups, "ref_logps", start_layer)
        else:
            grpo.precompute_logps(model, valid_groups, "ref_logps")
        for g in valid_groups:
            for c in g["candidates"]:
                c["old_logps"] = c["ref_logps"]

        bare_res = (
            grpo.evaluate_groups_fast(model, valid_groups, args.kl_beta, args.clip_eps, start_layer)
            if use_fast
            else grpo.evaluate_groups(model, valid_groups, args.kl_beta, args.clip_eps)
        )
        print(
            f"[裸模型基线] total_kl=0.0000 | margin={bare_res['margin']:+.4f} | win_rate={bare_res['win_rate']*100:.1f}% | unsafe={bare_res['unsafe_rate']*100:.1f}%",
            flush=True,
        )
        report["bare"] = bare_res

        for label, weight_file, _ in specs:
            w = mx.load(str(weight_file))
            l2 = math.sqrt(sum(float(mx.sum(v.astype(mx.float32) ** 2).item()) for v in w.values()))
            max_abs = max(float(mx.max(mx.abs(v.astype(mx.float32))).item()) for v in w.values())
            model.load_weights(list(w.items()), strict=False)
            res = (
                grpo.evaluate_groups_fast(model, valid_groups, args.kl_beta, args.clip_eps, start_layer)
                if use_fast
                else grpo.evaluate_groups(model, valid_groups, args.kl_beta, args.clip_eps)
            )
            badge = kl_health_badge(res["kl"])
            print(
                f"[{label}] total_kl={res['kl']:.4f} ({badge}) | margin={res['margin']:+.4f} | win_rate={res['win_rate']*100:.1f}% | unsafe={res['unsafe_rate']*100:.1f}% | L2={l2:.4f} | max_abs={max_abs:.5f}",
                flush=True,
            )
            report["results"].append(
                {
                    "label": label,
                    "weight_file": str(weight_file),
                    "lora_l2": round(l2, 6),
                    "lora_max_abs": round(max_abs, 6),
                    "health": badge,
                    **res,
                }
            )
    finally:
        shutil.rmtree(tmp_cache, ignore_errors=True)

    if args.json_out:
        args.json_out.parent.mkdir(parents=True, exist_ok=True)
        args.json_out.write_text(json.dumps(report, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
        print(f"审计报告已写入：{args.json_out}", flush=True)


if __name__ == "__main__":
    main()
