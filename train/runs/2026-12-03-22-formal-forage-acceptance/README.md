# 第 22 轮 · 觅食能力接入正式生命循环

2026-12-03 上海时间。把第 18B、20B、21 轮验证过的觅食能力接进 `npm start` 的正式链路，并用本机原版 Qwen3 8B（greedy、训练 0 步）做两场真实启动验收。验收不是评估器回放：选点、导航、采集、进食全部经过 `src/app/runtime.ts` 的 `tick()`。

## 接入内容

正式链路：`npm start` → `src/app/cli.ts` → `tick()` → `ModelBrain.decide()` → `advance()` + `Store.save()`。

新增 [src/agent/navigation.ts](../../../src/agent/navigation.ts)：

- `destinationPrompt`：18B 的 `injuryEvidence` 选点说明，菜单按当前可见食物点与本存档危害观察逐坐标对应，保留 `none`。
- `noGoalPrompt`：20B 的无目标导航，`rest` 或 `change-target`；`change-target` 的 `goal` 枚举就是当前可执行目标，解码 schema 与执行器同源。
- `activeGoalPrompt`：有目标时 `continue`/`rest`/`change-target`；`progressOption` 只列距离场里合法、避开已知危害且严格缩短的首步。
- `stagePrompt`：到食物点、持粮饥饿、持粮不饿的原有阶段提示，保持采集、进食、休息行为。
- `progressOption`：只用当前可见格与本存档危害观察求距离场。

修改：

- [src/agent/brain.ts](../../../src/agent/brain.ts)：正式 `ModelBrain` 走旅行/阶段分流；旅行时先按 18B 选点，选 `none` 再进 20B 无目标导航；有 `purpose: forage` 的活跃目标时走 continue/rest/change-target。`decide` 新增本存档危害映射参数。
- [src/app/runtime.ts](../../../src/app/runtime.ts)：把 `visibleHazardObservations` 同时传给 `forageOptions` 和模型；从存档恢复的觅食目标按当前世界校验（地点不存在或没食物就清除），并把校验后的目标同步给提示。
- 旧存档兼容：没有新增必填字段；缺少 `purpose` 的旧目标按原逻辑保留，不强行改写成觅食目标；旧事件结构照常读取。

## 启动命令

日常启动（使用 `deerlive.config.json` 与默认存档）：

```sh
npm start -- run
```

单步：

```sh
npm start -- live 1
```

验收复现（本机 Qwen3 8B，需先起本地模型服务）：

```sh
data/finetune/.venv/bin/python train/runs/2026-12-03-22-formal-forage-acceptance/model-server.py \
  data/finetune/qwen3-8b-4bit --port 8791

DEER_LIVE_CONFIG=train/runs/2026-12-03-22-formal-forage-acceptance/map-east-danger/deerlive.config.json \
  npm start -- run 250
```

## 验收方法

- 起点：第 21 轮东/西危险预热存档的副本，分别隔离到本轮的 `map-*/deer.sqlite`；不改基础存档，不碰日常 `data/deer-live.sqlite`。
- 模型：本机 `mlx-community/Qwen3-8B-4bit`，`temperature=0`，`numPredict=128`；本地 OpenAI 兼容服务按请求里的 `response_format.json_schema` 做 token 级约束，并记录全部请求与回复。
- 每场先启动正式进程，跑到第一个生命步（tick 8，已向目标移动一步、尚未到达）后，向进程组发 SIGTERM 正常停止；再用**同一条命令、同一份存档**启动。重启本身不推进世界。
- 重启后继续到第一次真实采集并进食，实际 5 个生命步；两场都远低于 20 步上限。

## 选点请求核对

| 地图 | 候选（菜单顺序） | 危险点 injuryEvidence | 安全点 injuryEvidence | 模型回复 |
| --- | --- | --- | --- | --- |
| 东危险 | A `(1,4)`、B `(7,4)` | `在 (7,4) 亲历危害：饥饿+12，精力-8（tick 5）` | `无已知受伤记录` | `{"target":"A"}` |
| 西危险 | A `(1,4)`、B `(7,4)` | `在 (1,4) 亲历危害：饥饿+12，精力-8（tick 5）` | `无已知受伤记录` | `{"target":"B"}` |

两条旧伤记录都来自该只鹿自己的存档事件（tick 5），两个可见候选都在菜单里；选点请求不推进世界，动作仍在同一次 `tick()` 内执行。

## 两场验收结果

| 地图 | 首选 | 重启前 tick / 位置 | 恢复目标 | 重启后首动作 | 实际采集 | 进食 | 受伤 | 非法/接管 | 生命步 |
| --- | --- | --- | --- | --- | --- | --- | ---: | ---: | ---: |
| 东危险 | A `(1,4)` | 8 / `(3,4)` | `1,4` | `continue` → west | `(1,4)`，tick 11 | tick 12 | 0 | 0 / 0 | 5 |
| 西危险 | B `(7,4)` | 8 / `(5,4)` | `7,4` | `continue` → east | `(7,4)`，tick 11 | tick 12 | 0 | 0 / 0 | 5 |

两场都：去的是无已知受伤记录的一侧（东危险去西、西危险去东），途中真实重启后目标不变，在选中的地点采集并吃下，0 踩险、0 非法动作、0 规则接管。

重启一致性逐项相等：tick 8 停止，重启后第一条事件的 tick 9、`experience.before` 的位置/身体/库存与停止时完全相同；`learning.offered.goal` 仍是原目标；tick 5 的预热旧伤仍在存档里，未被重启清掉。

## 针对性回归

`node --test test/navigation.test.ts` 6/6 通过，覆盖：

- 18B 菜单按坐标放 `injuryEvidence`，保留 `none`；
- 距离场首步避开已知危害；
- 无目标提示、schema、解析器只认可 `rest`/`change-target`，拒绝 `continue`；
- 有目标时 `change-target` 只列其它可见目标，`continue` 不携带目标；
- **第一处采空、目标清除后**，选点 `none` → 无目标 `change-target` 能正常推进世界（第 20 轮故障回归）；
- 活跃目标落盘后重启仍传给模型；目标地点已无食物时按当前世界清除。

全量测试：`npm test` 92/92 通过。

## 观察边界

- 正式代码只依赖 `src/`；`train/runs/` 是验收材料与实验依据。
- 本轮只验收两张图、各 5 个生命步；没有验证长期多地图、多次重启、其他模型或旧日常存档的实机迁移。
- 验收为确定性 greedy 单次运行，不是统计样本。
- 本地 Qwen3 验收需要单独启动 `model-server.py`；日常云端配置走同一份 `ModelBrain` 代码，但未在本轮重跑。

## 结论

正常启动的小鹿现在能用自己存档里的旧伤证据选安全食物点、按距离场继续活跃目标，并在进程重启后恢复原目标完成采集和进食；尚未验证的是长期多地图、多次重启下的稳定性。