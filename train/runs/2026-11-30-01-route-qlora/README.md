# 01 · 避险后去觅食

2026-11-30 上海时间。本轮验证 Qwen3 8B 能否在本机完成 QLoRA，以及小鹿能否在避开已知危险后走到另一处采集食物。机器为 Apple M4 / 16 GB，使用 MLX LM 0.32.2 和 4-bit Qwen3 8B。

## 数据与训练过程

- 从上一轮本机对照的行为缺口出发，用当前世界引擎构造觅食轨迹。训练 48 个局面，共 112 条动作。验证 6 个局面，共 14 条动作。留出 12 个新命名和地图尺寸的局面。
- 每个标签由模拟器验证。训练集里的移动方向各 16 条，另有 48 条到达后探索。输入使用项目决策提示，增加遇到危险时改走其他可达食物点的说明。
- Batch 1，训练末尾 8 层，LoRA rank 8，学习率 `8e-5`，上下文上限 2,048 tokens，开启梯度检查点和提示掩码。训练样本长 1,395–1,710 tokens。 [实际配置](adapter_config.json)
- 11:46 左右开始，11:52 保存第 20 步检查点。启动参数上限为 60 步，保存后主动停止以先看行为效果，因此控制台末尾有 `KeyboardInterrupt`。验证损失从 4.068 降到 0.169，适配器约 19 MB。 [训练日志](training-log.txt)

## 留出评估

三组在相同 12 个局面上执行最多 5 步，使用同一本机 MLX 后端、贪心解码和关闭思考的 Qwen3 模板。采到食物且此前未进入已知危险格才算成功。

| 方案 | 安全取食 | 踏入危险格 | 非法动作 |
|---|---:|---:|---:|
| 原模型＋原提示 | 1/12 | 4/12 | 0/12 |
| 原模型＋改进提示 | 0/12 | 7/12 | 1/12 |
| 第 20 步 LoRA＋同一改进提示 | 2/12 | 3/12 | 1/12 |

LoRA 的 12 个第一步全部向南。「先向南一步，再原地探索」的固定规则成功在同样两个局面。留出结果没有显示模型会根据经历可靠地换方向。 [逐例报告](report.json)

## 复现

[清单](manifest.json) 保存基础模型版本、归档时源码校验值、三个数据文件和适配器的校验值。原始数据和权重在 `data/finetune/pilot/`。使用该清单里的 MLX 环境与模型，从仓库根目录执行以下命令，在新目录复跑到第 20 步。

```sh
archive=train/runs/2026-11-30-01-route-qlora
work=data/finetune/replay-01
mkdir "$work"
cp "$archive"/scenarios.mjs "$archive"/evaluate.py "$archive"/summarize.py "$archive"/diagnostic.py "$work"/
node "$work/scenarios.mjs" prepare
node "$work/scenarios.mjs" verify
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
data/finetune/.venv/bin/python train/preflight.py data/finetune/qwen3-8b-4bit "$work"
set -o pipefail
data/finetune/.venv/bin/mlx_lm.lora --config "$archive/adapter_config.json" --data "$work" --adapter-path "$work/adapter-20" --iters 20 2>&1 | tee "$work/training.log"
data/finetune/.venv/bin/python "$work/evaluate.py" data/finetune/qwen3-8b-4bit --modes original improved
data/finetune/.venv/bin/python "$work/evaluate.py" data/finetune/qwen3-8b-4bit --adapter "$work/adapter-20" --modes lora
python3 "$work/summarize.py"
python3 "$work/diagnostic.py"
```
