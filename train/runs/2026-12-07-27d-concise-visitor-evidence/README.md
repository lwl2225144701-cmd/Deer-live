# 第 27D 轮 · `distance` 提示句覆盖伤害提示的归档记录

2026-12-07 上海时间。本机原版 `mlx-community/Qwen3-8B-4bit`，greedy，Schema 约束，训练 0 步。验证在觅食候选中去掉冗余 `visitorEvidence`、将访客惊动改写为短句后，追加 `VISITOR_DESTINATION_NOTE`（“优先选择距离更近的目的地以节省精力”）的效果。

## 结果与消融结论

- 27A 鹿甲 **4/4**（轨迹 **2/2**）、27B 饱腹轻唤 **4/4 / 4/4**、27C 轻唤翻转 **4/4 / 4/4** 均通过；
- 但 27A 鹿乙（惊吓史）选了 **4/4 近处访客果子**（轨迹 `0/2`）。
- 随后跑了 8 次单点消融探针对照，证实**真正导致失灵的是后置的 `VISITOR_DESTINATION_NOTE` 提示句**——一旦去掉 `VISITOR_DESTINATION_NOTE`、完全沿用第 18B 轮原始 `DESTINATION_TASK` 并保留对称字段 `{ id, place, position, food, injuryEvidence, distance }`，`friendly` 与 `startled` 立即在正倒序下全部 **4/4 命中**。
- 进入 **第 27E 轮**全量验收。

## 归档

- [冻结设计](design.json) / [跑前校验](preflight.json) / [请求日志](prompts.jsonl) / [完整报告](report.json) / [文件校验](manifest.json)
