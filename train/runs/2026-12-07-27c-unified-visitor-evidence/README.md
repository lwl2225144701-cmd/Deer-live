# 第 27C 轮 · 双字段冗余与 `未受伤` 子串干扰的归档记录

2026-12-07 上海时间。本机原版 `mlx-community/Qwen3-8B-4bit`，greedy，Schema 约束，训练 0 步。验证在 `visitor` 候选上同时保留 `injuryEvidence` 与 `visitorEvidence` 时的表现。

## 核心结果

- **27B 饱腹轻唤**：鹿甲 **4/4 靠近**、鹿乙 **4/4 远离**（保持满分）。
- **27C 轻唤翻转**：修复后 **4/4 靠近**、破裂后 **4/4 远离**（保持满分）。
- **27A 鹿甲（善意史）**：首次选点 **4/4 访客果子**、正式轨迹 **2/2 采食**（恢复满分）。
- **27A 鹿乙（惊吓史）**：首次选点退回 **4/4 `none`**；正式轨迹第 1 步在 `noGoalPrompt` 选了远处野果 `(8,4)` / `(0,4)`，但后续在 `(4,4)` 与 `(5,4)` 间反复 `change-target` 振荡（`0/2`）。

## 精确根因（见 [prompts.jsonl](prompts.jsonl) 第 5、23 行）

1. 在 `visitor` 候选中，将 100 字的 `visitorSummary.evidenceText` 同时重复放进了 `injuryEvidence` 和 `visitorEvidence` 两个字段（单候选超过 250 字）；
2. `evidenceText` 内含 `"靠近未受伤 0 次"`，其中包含字面子串 `"未受伤"`，在长句中与 `"亲历访客惊动伤害"` 形成干扰。
3. 对比第 18B 轮与第 23 轮满分基线（`"在 (7,4) 亲历危害：饥饿+12，精力-8（tick 5）"`，仅 22 字、单字段无冗余），**第 27D 轮**将觅食菜单里的访客伤害记录收束为同长度短句（`亲历访客惊动危害：精力-8（近期 3 次，tick 5）`），并去掉觅食菜单上重复的 `visitorEvidence` 冗余字段（饱腹轻唤继续使用完整的 `visitorEvidence`）。

## 归档

- [冻结设计](design.json) / [跑前校验](preflight.json) / [请求日志](prompts.jsonl) / [完整报告](report.json) / [文件校验](manifest.json)
