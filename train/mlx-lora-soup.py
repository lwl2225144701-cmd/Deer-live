"""
1 秒钟 LoRA 权重轻混工具（Weight Soup / SWA）

两种模式：
1. --b bare：向裸模型回拉平滑（仅按 alpha 缩放 lora_b，严格保证 ΔW_soup = alpha * ΔW_A，无二次缩放失真）
2. --b <adapter>：按 alpha * W_A + (1 - alpha) * W_B 线性融合两个同结构 LoRA 权重

零训练时间、纯张量运算，常用于压低累计 KL、削平过冲权重尖刺、提升陌生图（OOD）稳健性。
"""

import argparse
import json
import math
from pathlib import Path
import time

import mlx.core as mx


def resolve_adapter_files(target: str) -> tuple[Path, Path]:
    p = Path(target).resolve()
    if not p.exists():
        raise FileNotFoundError(f"未找到适配器路径：{p}")
    if p.is_file() and p.suffix == ".safetensors":
        weight_path = p
        cfg_path = p.parent / "adapter_config.json"
    else:
        weight_path = p / "adapters.safetensors"
        cfg_path = p / "adapter_config.json"
    if not weight_path.exists():
        raise FileNotFoundError(f"缺少权重文件：{weight_path}")
    if not cfg_path.exists():
        raise FileNotFoundError(f"缺少配置文件：{cfg_path}")
    return weight_path, cfg_path


def l2_norm(weights: dict) -> float:
    total = 0.0
    for arr in weights.values():
        val = mx.sum(arr.astype(mx.float32) ** 2)
        mx.eval(val)
        total += float(val.item())
    return math.sqrt(total)


def main():
    parser = argparse.ArgumentParser(description="1 秒钟 LoRA 权重轻混（Weight Soup / SWA）")
    parser.add_argument("--a", required=True, help="主适配器目录或 .safetensors 文件（权重占比 alpha）")
    parser.add_argument("--b", default="bare", help="副适配器目录/.safetensors 文件，或 bare（表示向裸模型回拉）")
    parser.add_argument("--alpha", type=float, default=0.8, help="主适配器 A 的占比 (0.05 ~ 1.0)，默认 0.8")
    parser.add_argument("--out", type=Path, required=True, help="输出融合适配器目录")
    args = parser.parse_args()

    if not (0.05 <= args.alpha <= 1.0):
        raise ValueError("--alpha 必须在 0.05 ~ 1.0 之间")

    t0 = time.perf_counter()
    weight_a_path, cfg_a_path = resolve_adapter_files(args.a)
    weights_a = mx.load(str(weight_a_path))
    cfg_a = json.loads(cfg_a_path.read_text(encoding="utf-8"))

    norm_a = l2_norm(weights_a)
    blended = {}

    if args.b.strip().lower() == "bare":
        mode = "shrink_to_bare"
        norm_b = 0.0
        weight_b_str = "bare"
        for k, v in weights_a.items():
            if k.endswith(".lora_b"):
                blended[k] = (v.astype(mx.float32) * args.alpha).astype(v.dtype)
            else:
                blended[k] = v
    else:
        mode = "blend_two_adapters"
        weight_b_path, _ = resolve_adapter_files(args.b)
        weight_b_str = str(weight_b_path)
        weights_b = mx.load(str(weight_b_path))
        if set(weights_a.keys()) != set(weights_b.keys()):
            raise ValueError("两个适配器的 LoRA 层结构不一致，无法直接融合")
        norm_b = l2_norm(weights_b)
        beta = 1.0 - args.alpha
        for k, va in weights_a.items():
            vb = weights_b[k]
            if va.shape != vb.shape:
                raise ValueError(f"张量形状不一致：{k} ({va.shape} vs {vb.shape})")
            blended[k] = (va.astype(mx.float32) * args.alpha + vb.astype(mx.float32) * beta).astype(va.dtype)

    mx.eval(list(blended.values()))
    norm_out = l2_norm(blended)

    out_dir = args.out.resolve()
    out_dir.mkdir(parents=True, exist_ok=True)
    mx.save_safetensors(str(out_dir / "adapters.safetensors"), blended)
    out_cfg = {
        **cfg_a,
        "adapter_path": str(out_dir),
        "soup": {
            "mode": mode,
            "alpha": args.alpha,
            "source_a": str(weight_a_path),
            "source_b": weight_b_str,
        },
    }
    (out_dir / "adapter_config.json").write_text(
        json.dumps(out_cfg, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    (out_dir / "soup_meta.json").write_text(
        json.dumps(
            {
                "mode": mode,
                "alpha": args.alpha,
                "source_a": str(weight_a_path),
                "source_b": weight_b_str,
                "norm_a": round(norm_a, 6),
                "norm_b": round(norm_b, 6),
                "norm_out": round(norm_out, 6),
                "elapsed_sec": round(time.perf_counter() - t0, 3),
            },
            indent=2,
            ensure_ascii=False,
        )
        + "\n",
        encoding="utf-8",
    )
    print(
        f"✅ 1 秒 LoRA 权重轻混完成（{mode}，alpha={args.alpha:.2f}，耗时 {time.perf_counter() - t0:.2f}s）\n"
        f"   L2 范数：A={norm_a:.4f} | B={norm_b:.4f} -> 融合后={norm_out:.4f}\n"
        f"   输出目录：{out_dir}",
        flush=True,
    )


if __name__ == "__main__":
    main()
