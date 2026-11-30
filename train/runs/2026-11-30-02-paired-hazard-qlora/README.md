# 02 · 交换受伤记录

2026-11-30 上海时间。第一轮观察到固定方向偏好，本轮把验收缩小到第一步。如果同一局面只交换受伤记录，小鹿应该随之改变方向。机器为 Apple M4 / 16 GB，使用 MLX LM 0.32.2 和 4-bit Qwen3 8B。

## 数据与训练过程

- 每对样本的地图、身体、食物量、地点名和合法动作保持一致。只交换哪处食物点在过去造成伤害。经历由世界引擎生成，动作标签通过实际移动与采集核验。
- 训练 24 对共 48 条，四个方向各 12 条。验证 6 对共 12 条。留出 12 对共 24 条，地点与地图尺寸独立，部分留出样本使用探索时的受伤记录。
- Batch 2，训练末尾 4 层，LoRA rank 8，学习率 `2e-5`，上下文上限 768 tokens，开启梯度检查点和提示掩码。训练样本长 240–241 tokens。 [实际配置](adapter_config.json)
- 14:14 左右开始，14:16 保存第 24 步适配器，约 9.3 MB。验证损失为第 1 步 5.217、第 12 步 0.085、第 24 步 0.150。留出评估使用预定的第 24 步检查点。 [训练日志](training-log.txt)

## 留出评估

两组使用同一紧凑提示、同一本机 MLX 后端、贪心解码和关闭思考的 Qwen3 模板。每对必须在两种受伤记录下都选对安全方向才算通过。

| 指标 | 原模型 | 第 24 步 LoRA |
|---|---:|---:|
| 单次选对安全方向 | 5/24 | 11/24 |
| 成对两次均正确 | 0/12 | 1/12 |
| 第一步走向已知危险点 | 6/24 | 13/24 |
| 非法动作 | 0/24 | 0/24 |

原模型有 13 次选择休息或原地探索。LoRA 24 次都走向某个食物点，同时增加了走向危险的次数。在这批留出局面里，模型对受伤记录的响应仍不稳定。本轮只测第一步。 [逐例报告](report.json)

## 复现

[清单](manifest.json) 保存基础模型版本、归档时源码校验值、三个数据文件和适配器的校验值。原始数据和权重在 `data/finetune/paired-pilot/`。使用清单中的 MLX 环境与模型，从仓库根目录执行以下命令。

```sh
archive=train/runs/2026-11-30-02-paired-hazard-qlora
work=data/finetune/replay-02
mkdir "$work"
cp "$archive"/prepare.mjs "$archive"/evaluate.py "$work"/
node "$work/prepare.mjs"
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
data/finetune/.venv/bin/python train/preflight.py data/finetune/qwen3-8b-4bit "$work"
set -o pipefail
data/finetune/.venv/bin/mlx_lm.lora --config "$archive/adapter_config.json" --data "$work" --adapter-path "$work/adapter" 2>&1 | tee "$work/training.log"
data/finetune/.venv/bin/python "$work/evaluate.py" data/finetune/qwen3-8b-4bit "$work/adapter"
```
