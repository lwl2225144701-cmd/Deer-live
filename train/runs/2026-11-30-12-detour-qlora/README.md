# 第 12 轮 · 必须绕路单步 LoRA（训练完成，基线后来发现泄漏）

2026-11-30 上海时间。训练 240 步；本轮只训练，不修改正式流程。

## 配置

- 基模：`mlx-community/Qwen3-8B-4bit`，本地 `data/finetune/qwen3-8b-4bit`。
- Apple M4 / 16 GB，MLX LM 0.32.2。
- LoRA：8 层、rank 16、lr `1e-4`、batch 2、240 步、max seq 512、prompt mask。
- 数据：`data/finetune/detour-pilot`，train 240 / valid 48 / test 96；80% 必须绕路，20% 直走对照。
- 标签：BFS 在安全格上求最短距离，取唯一最优第一步。提示词复用正式 `forageActionPrompt`。
- [训练配置](adapter_config.json) · [训练日志](training-log.txt) · [数据生成器](generate.mjs) · [评估器](evaluate.mjs)

## 当时记录的结果

| 指标 | 原模型 | 绕路 LoRA |
|---|---|---|
| 首步最优 | 82/96 | 32/96 |
| 安全首步 | 82/96 | 77/96 |
| 踏入已标注危害 | 14/96 | 19/96 |
| 绕路首步 | 57/71 | 26/71 |
| 直走首步 | 25/25 | 6/25 |

LoRA 把大量直走局面输出成 `north`，呈现窄分布过拟合。

## 2026-12-01 基线审计更正

第 13 轮复现发现：本评估器把 `item.messages` 发给模型，其中包含 `assistant` 标签。发送完整 messages 可精确复现上表原模型的 82/96、57/71、25/25，因此这些数字是**标签泄漏，不是无泄漏基线**。

同 96 题只发送用户提示时，原模型为：

- 绕路首步 10/71；
- 直走首步 19/25；
- 全部首步 29/96。

泄漏审计的逐题输出见 [第 13 轮 baseline-leak-audit.json](../2026-12-01-13-local-plan/baseline-leak-audit.json)。本轮的 LoRA 比较结论仍保留为“当时设置下的负结果”，但不再用泄漏基线证明输入改进的幅度。
