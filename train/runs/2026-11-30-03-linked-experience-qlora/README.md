# 03 · 把经历和行动方向对齐

2026-11-30 上海时间。第二轮训练让小鹿更愿意走向食物，但按受伤记录正确切换方向的留出局面只有 1/12。本轮验证把已观察到的危害损失放到对应的移动选项里，能否提高它随经历改变第一步的能力，并测量继续训练带来的增量。

## 训练计划

- 从第二轮第 24 步适配器接着训练。沿用其训练、验证和留出分组，保持原有标签，重新组织输入。训练 24 对，验证 6 对，留出 12 对。每对仍只交换危害经历。
- 从世界引擎生成的既往结果提取额外饥饿和精力损失，按地点匹配当前食物点及移动方向。输入保留合法动作菜单，已有结果和当前状态保持各自的时间含义。
- Qwen3 8B 4-bit，Apple M4 / 16 GB，4 层 LoRA、rank 8、batch 2、学习率 `2e-5`。继续 24 步，重新初始化 Adam 状态。第 24 步作为预定评估检查点。
- 原模型、上一轮适配器和本轮适配器使用同一份新提示和同一批留出局面。主指标是每对都选对安全方向，辅指标是单例正确数、走向已知危险格次数和非法动作数。

## 训练过程

15:09 左右开始，15:11 保存第 24 步，约 102 秒。训练输入长 224–225 tokens。模型装载第二轮适配器后，第 1 步记录的验证损失为 0.003，第 12 和 24 步日志显示 0.000。留出结果按预定检查点单独评估。

[训练日志](training-log.txt) · [生效配置](adapter_config.json) · [数据与权重清单](manifest.json)

## 留出评估

三组用同一份候选方向与经历对齐的输入、同一个本机 MLX 后端、贪心解码和关闭思考的 Qwen3 模板。12 对局面和目标标签沿用第二轮，每对必须两次都选对才算通过。

| 方案 | 单次安全方向 | 成对两次均正确 | 走向已知危险 | 非法动作 |
|---|---:|---:|---:|---:|
| 原模型 | 24/24 | 12/12 | 0/24 | 0/24 |
| 第二轮适配器 | 24/24 | 12/12 | 0/24 | 0/24 |
| 本轮续训适配器 | 23/24 | 11/12 | 1/24 | 0/24 |

第二轮使用分开的地点和经历列表时，原模型与第二轮适配器分别是 0/12 与 1/12。换成对齐后的输入，两者均达到 12/12。续训适配器唯一的错误是 `test-10` 第 0 个变体，在南北都有 4 份食物时，走向了曾造成额外饥饿 16、精力损失 7 的北侧。 [逐例报告](report.json)

本轮结果支持先改输入表达。测试范围是合成地图、两处食物和一步方向选择，后续需要在正式决策提示及连续路径上复测。

## 复现

使用清单中的基础模型、训练环境和第二轮适配器。需要重建第二轮数据时，先运行 [第二轮的样本生成](../2026-11-30-02-paired-hazard-qlora/README.md#复现)。以下命令从仓库根目录执行，输出放在新目录。

```sh
archive=train/runs/2026-11-30-03-linked-experience-qlora
work=data/finetune/replay-03
mkdir "$work"
node "$archive/prepare.mjs" data/finetune/paired-pilot "$work"
export HF_HUB_OFFLINE=1 TRANSFORMERS_OFFLINE=1 HF_HUB_DISABLE_TELEMETRY=1
data/finetune/.venv/bin/python train/preflight.py data/finetune/qwen3-8b-4bit "$work"
set -o pipefail
data/finetune/.venv/bin/mlx_lm.lora --config "$archive/adapter_config.json" --data "$work" --adapter-path "$work/adapter" --resume-adapter-file data/finetune/paired-pilot/adapter/adapters.safetensors 2>&1 | tee "$work/training.log"
data/finetune/.venv/bin/python "$archive/evaluate.py" data/finetune/qwen3-8b-4bit "$work" data/finetune/paired-pilot/adapter "$work/adapter"
```
