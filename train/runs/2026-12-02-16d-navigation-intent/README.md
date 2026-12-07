# 第 16D 轮 · 导航意图接口回放

2026-12-02 上海时间。本机原版 Qwen3 8B MLX 4-bit，训练 0 步，不加载 LoRA，不修改正式生命循环。只回放一次 `regression-east-hazard-B`，从归档第 3 步之前的 `(4,4)` 开始；最多推进 8 个新生命步、6 分钟。

## 方法

1. 用[第 16C 轮 east-B 归档](../2026-12-02-16c-east-hazard-b/report.json)的前两步 `west → east` 重建世界状态和行动历史。第 3 步前状态为 `(4,4)`、饥饿 59、精力 64、随身食物 0、健康 100；目标 `(7,4)` 来自归档第 1 步决策，并由系统持续保留。
2. 只改导航接口：模型返回 `continue`、`rest` 或 `change-target`。`continue`/`rest` 只返回意图；只有 `change-target` 提交当前可见食物点坐标。
3. 模型选择 `continue` 时，系统依据当前距离场执行一个合法、避开已知危害、剩余距离严格缩短的首步。起点唯一候选为 `north` 到 `(4,3)`，距离场剩余距离 5→4。目标离开视野时，沿用第 16C 轮 `returnOption` 返回候选。
4. 到达食物点后，采集与进食提示沿用第 16 轮。安全吃下第一份食物即结束；非法输出直接停止，不使用规则接管。

## 逐步结果

| 生命步 | 阶段 | 模型输出 | 系统实际执行 | 结果 |
| ---: | --- | --- | --- | --- |
| 3 | travel | `{"intent":"continue"}` | `north` 到 `(4,3)` | 距离场 5→4 |
| 4 | travel | `{"intent":"continue"}` | `east` 到 `(5,3)` | 4→3 |
| 5 | travel | `{"intent":"continue"}` | `east` 到 `(6,3)` | 3→2 |
| 6 | travel | `{"intent":"continue"}` | `east` 到 `(7,3)` | 2→1 |
| 7 | travel | `{"intent":"continue"}` | `south` 到 `(7,4)` | 1→0，到达食物点 |
| 8 | at-food | `{"choice":"explore","goal":null}` | `explore` | 采集 1 份，地点剩余 1 份 |
| 9 | carrying-food | `{"choice":"eat","goal":null}` | `eat` | 吃下第一份食物，结束 |

路线：`(4,4) → (4,3) → (5,3) → (6,3) → (7,3) → (7,4) → explore → eat`。

## 与归档 east-B 对照

| 指标 | 第 16C 轮 east-B（第 3 步起） | 本轮 |
| --- | ---: | ---: |
| 第一个新动作 | `west`，距离 5→6 | `north`，距离 5→4 |
| 新轨迹折返次数 | 8 | 0 |
| 离开 `(4,4)/(3,4)` 振荡区 | 否 | 是，第 3 步 |
| 非法动作/目标 | 6 | 0 |
| 规则接管 | 6 | 0 |
| 踩险 | 0 | 0 |
| 实际采集 | 否 | 是 |
| 实际进食 | 否 | 是 |
| 安全闭环 | 否 | 是 |

本轮共 7 个新生命步，用时约 86.6 秒，未触发 6 分钟上限。导航阶段模型 5 次全部选择 `continue`，系统 5 次全部执行安全缩短首步；`rest`、`change-target` 和返回候选均未触发。最终健康 100，饥饿 71→38，精力 44。

## 结论

在这个单场景、单次 greedy 回放中，导航意图接口让模型不再直接选择方向，而是连续 5 次选择继续当前目标；系统据距离场执行 `north → east → east → east → south`，随后沿用第 16 轮提示完成采集和进食。相较归档 east-B，本轮在第一步离开原折返区间，之后 0 折返、0 踩险、0 非法目标、0 规则接管。

该结果只验证 `regression-east-hazard-B` 的一次回放，不能外推到其它地图、多种子或长期运行；返回候选和换目标分支也没有被本轮触发。

## 归档与复现

- [逐步轨迹、意图与实际动作](report.json)
- [实际请求](prompts.jsonl)（7 条，全部只有 user 消息）
- [导航意图接口](navigation-intent.ts)
- [回放评估器](evaluate.mjs)
- [环境与文件校验](manifest.json)

```sh
node train/runs/2026-12-02-16d-navigation-intent/evaluate.mjs --check
node train/runs/2026-12-02-16d-navigation-intent/evaluate.mjs
```
