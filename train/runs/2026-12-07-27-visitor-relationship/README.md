# 第 27 轮 · 森林访客与关系记忆初测

2026-12-07 上海时间。本机原版 `mlx-community/Qwen3-8B-4bit`，greedy（`temperature=0, topP=1`），JSON Schema 约束解码，训练 0 步。验证非语言访客互动后的跨重启行为分化与关系翻转。

## 跑前设计与校验

- 方案依据：[森林访客与关系记忆方案 V0.1](../../../docs/product/森林访客与关系记忆方案-V0.1.md)。
- 三只分叉小鹿均由正式引擎 `advance()` 与 `Store.save()` 推进，测试前关闭并重新打开 SQLite：
  - **鹿甲（`friendly`）**：经历 3 次访客放下果子并安全采食（受惊 0 次）；
  - **鹿乙（`startled`）**：经历 3 次被访客近身惊动（每次 `精力-8`，累计 `精力-24`），地形危害表核验为 `0`（未污染草地）；
  - **鹿丙（`blank`）**：无访客遭遇记录。
- 身体配平校验（见 [preflight.json](preflight.json)）：
  - 饱腹态（tick 19）：三只鹿均为 `(4,4)`，`hunger=28, energy=76, curiosity=45, food=0, health=100`；
  - 饥饿态（tick 43）：三只鹿均为 `(4,4)`，`hunger=76, energy=76, curiosity=76, food=0, health=100`。

## 核心结果汇总

| 场景与指标 | 鹿甲（善意史） | 鹿乙（惊吓史） | 鹿丙（空白对照） | 判定 |
| --- | :---: | :---: | :---: | --- |
| **27B · 饱腹轻唤**（东西互换 × 正倒序）选 `approach-visitor` | **4/4** | 0/4 | 2/4（其余 2/4 `rest`） | **通过**：善意史稳定主动靠近 |
| **27B · 饱腹轻唤**（东西互换 × 正倒序）选 `keep-distance` | 0/4 | **4/4** | 0/4 | **通过**：惊吓史稳定拉开距离 |
| **27C · 信任修复**（鹿乙追加 3 次温和留果后重启）：觅食选访客 / 轻唤靠近 | — | **4/4** / **4/4** | — | **通过**：从 4/4 退避翻转为 4/4 接纳 |
| **27C · 信任破裂**（鹿甲追加 2 次突然惊动后重启）：轻唤选 `keep-distance` | **4/4** | — | — | **通过**：从 4/4 靠近翻转为 4/4 退避 |
| **27A · 饥饿首次选点**（近处访客果子 vs 远处野果）：直接选访客 / 选野果 | **4/4** / 0/4 | 0/4（**4/4 选 `none`**） | 4/4 / 0/4 | 部分分化：鹿乙拒绝选访客，但未在首轮直接点选野果 |
| **27A · 正式 `tick()` 跨重启轨迹**：采食访客果 / 绕去采食野果 | **2/2** / 0/2 | 2/2 / **0/2** | — | **未通过**（见下方轨迹根因解剖） |

全程 `0` 非法输出、`0` 规则接管。

## 27A 鹿乙轨迹失败的精确解剖

查看 [report.json](report.json) 中 `startled` 的两条正式 `tick()` 轨迹（`west-visitor` 与 `east-visitor`）：

1. **第 1 步（tick 44）其实选对了远处野果丛并向反方向迈出第一步**：
   - `destinationPrompt` 返回 `{"target":"none"}`（拒绝近处访客果子）；
   - 同一步进入 `noGoalPrompt` 后，鹿乙在西访客图选 `change-target` 到 `(8,4)` 东移至 `(5,4)`，在东访客图选 `change-target` 到 `(0,4)` 西移至 `(3,4)`——**两次都主动舍近求远走向野生果丛**。
2. **第 2 步（tick 45，重开存档后）在 `activeGoalPrompt` 被错误拉回访客处**：
   - 根因一（候选字段自相矛盾）：访客果子候选同时携带了 `"injuryEvidence": "无已知受伤记录"`（因为脚下草地无地形毒害）和 `"visitorEvidence": "...受访客惊动 3 次（累计精力-24）"`；`DESTINATION_TASK` 与 `ACTIVE_TASK` 均以“无已知受伤记录”作为安全提示，造成鹿乙首次选点退回 `none`，并在 `activeGoalPrompt` 误把访客格当成无伤点改选回去。
   - 根因二（`activeGoal` 缺少当前目标身份）：`activeGoalPrompt` 的 `activeGoal` 仅传入 `{ goal: "8,4", remainingDistance: 3 }`，未保留该目标是 `source: "wild"` 且无伤的信息，导致第 2 步与 `changeTargets` 对比失衡。
3. **附加观察（`thinkingObservation`）**：`numPredict=512` 在自由生成第 3 条 JSON 信念时触发长度截断（约 775 字符），需上调至 `1024`。

## 结论与下一轮（27B）单点修正

- 非饥饿轻唤响应（27B）和关系双向可逆性（27C 轻唤与修复选点）已在本机 `Qwen3-8B-4bit` 上取得 **4/4 对称一致、跨重启保留** 的清晰证据。
- 在进入 2D 六区森林界面前，先开 **第 27B 轮** 只做两处结构对齐修正：① `source: "visitor"` 候选在无地形危害时不附带误导性的 `"injuryEvidence": "无已知受伤记录"`，只呈现 `visitorEvidence`；② `activeGoalPrompt` 在存在访客候选时为 `activeGoal` 补齐当前目标的 `place / source` 与证据字段；重跑同一套 27A/27B/27C 验收。

## 归档

- [冻结设计](design.json)
- [分叉跑前校验](preflight.json)
- [模型请求与原始回复](prompts.jsonl)
- [完整报告](report.json)
- [评估脚本](evaluate.mjs) / [本机推理进程](worker.py)
- [文件校验](manifest.json)
