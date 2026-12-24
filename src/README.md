# 源码结构

| 目录 | 文件 | 职责 |
|---|---|---|
| `app/` | `cli.ts` | 命令入口、启动、日志、停止信号 |
| `app/` | `session.ts` | 统一生命会话装配（SQLite + 四层心智库 + ModelBrain + 林栖 `SylvaAgent` facade），供 CLI 与 Web 复用 |
| `app/` | `runtime.ts` | 串起观察、记忆检索、模型决策、规则接管、世界推进和保存，并写入事件溯源元信息（`saveId` / `worldVersion` / `actionSource`） |
| `world/` | `world.ts` | 世界与角色状态、视野、合法动作、就地采食、隐形危害、多点留果与自然距离访客规则，并写入结构化 `Event.effects` |
| `agent/` | `sylva-agent.ts` | **林栖（`SylvaAgent`）**显式本体 facade（`observe / decide / proposeAction / learn / reflect / evolve / reset / snapshot`），统一编排心智栈、世界模型、短程规划器，并为技能库/自我模型预留标准插槽 |
| `agent/` | `brain.ts` | 统一四态意图路由（进食 / 访客与避险呼唤 / 饥饿分步觅食 / 自由林间探索）、输出校验与可选 `worldModelPlan` 注入 |
| `evaluation/` | `step-scorer.ts` / `joint-benchmark.ts` | 统一单步评分（区分有效嗅闻/空探索/野果/访客留果 + 滑动窗口 `EmptyTileTracker`）与完整心智栈多 seed 联合评测基线 |
| `world-model/` | `types.ts` / `features.ts` / `dataset.ts` / `tree-model.ts` / `shadow-adapter.ts` / `planner.ts` / `evaluate.ts` | Phase 1–2 纯函数零泄漏特征提取、Transition Dataset 导出、分层统计/装袋决策树世界模型、Shadow Mode 误差对账适配器，以及带低风险白名单与不确定性门控的 1～2 步短程规划器（`ModelBasedPlanner`） |
| `skills/` | `types.ts` / `evaluator.ts` / `catalog.ts` / `validator.ts` / `library.ts` | Phase 3 可执行技能库（`SkillLibrary`）：零地图坐标硬编码的声明式技能卡、Mind-RSI 法典提炼器、世界引擎回放验证门禁、在线漂移自动退役与版本化原子回滚 |
| `self-model/` | `types.ts` / `model.ts` / `evaluate.ts` | Phase 4 预测性自我模型（`PredictiveSelfModel`）：按动作/精力/地形/天气/成长阶段分层的动态能力表、安全门控不确定性好奇心、预测误差与过度自信元认知反思摘要及校准评测 |
| `adaptation/` | `types.ts` / `inheritance.ts` / `engine.ts` / `bootstrap.ts` / `auto-evolve.ts` | Phase 5 在线适应与跨生命传承：§9 八项晋升门禁、版本化冠军注册表与一键回滚、跨生命白名单传承包与防污染静态审计、`createLifeSession` 全栈自动装配，以及切种子重启时的零命令自动进化钩子 |
| `agent/` | `navigation.ts` | 选点、距离场首步、无/有目标导航与访客回应提示词及解析器 |
| `agent/` | `forage.ts` | 历史两步觅食提示词（`@deprecated`，仅保留给早期 `train/runs` 归档脚本复现） |
| `agent/` | `client.ts` | Ollama 与 OpenAI 兼容协议的统一调用、鉴权、JSON Schema 和响应解析 |
| `agent/` | `learning.ts` | 探索事实汇总、候选目的地和持续目标的更新 |
| `agent/` | `memory.ts` | 地点记忆与行动经历的数据类型 |
| `experience/` | `types.ts` / `store.ts` / `facts.ts` | 独立经验事实的记录、聚合、检索与 JSON 持久化；`facts.ts` 负责世界事件 ↔ 经验事实的双向转换 |
| `experience/` | `forage.ts` | 统一的可见食物点聚合（野生 + 多点访客留果）与觅食候选生成 |
| `experience/` | `visitor.ts` | 访客客观遭遇解析（优先读取结构化 `Event.effects.visitor`，兼容旧存档文本）与关系阶段汇总 |
| `thinking/` | `types.ts` / `store.ts` / `generate.ts` | 思考系统：模型基于事实写下的自我判断——生成、复核（keep/drop）、持久化与自我信念注入 |
| `calibration/` | `types.ts` / `store.ts` / `desire-audit.ts` | 校准系统：信念对账（claim vs 事实）+ 心愿账本（结构/此刻/节律三层动态判定），零模型调用 |
| `calibration/` | `hazard.ts` | 危害解析（优先读取结构化 `Event.effects.hazard`，旧存档回退文本解析） |
| `motivation/` | `types.ts` / `store.ts` / `generate.ts` | 动机系统：模型基于经历定下的心愿（必须带可核对度量），进度由现实数据机械计算，达成留档 |
| `storage/` | `store.ts` | SQLite 存取、事务、历史检索和上下文组装 |
| `web/` | `server.ts` / `controller.ts` | 本机森林内核 HTTP/SSE 服务（供 Godot 3D 连接）、持有并透传 `SylvaAgent`、访客接口、状态投影（含 `sylva` 诊断视图）、运行控制与思考中交互排队 |
| `config/` | `settings.ts` | 配置类型、默认值（含 `life.maxCarryFood`）、JSON 加载、校验和环境变量覆盖 |

> 历史旁路实验模块（原 `src/life/`、`src/agent/blank.ts`、`src/agent/discovery.ts`）已迁至 `scripts/experiments/lib/`，不再留在 `src/` 正式源码树中。

每步由 `app/runtime.ts` 调度：补写上次未落盘的经验 → 读取世界 → 检索经历 → 按候选动作取回经验线索 → 组装觅食候选 → 调用模型（饥饿且无食物时先选食物点、再选下一步）→ 按世界规则执行 → 世界状态、事件与经验事实同事务提交 → 同步经验文件 → 核算心愿与账本。模型失败时是否接管由运行设定决定。

觅食候选只在饥饿、身上没有食物且精力允许时生成；`forage.separateGoal` 决定"选点"和"选步"是否拆成两次调用，`forage.maxTargets` 限制菜单长度。选定的食物点作为 `purpose: 'forage'` 的目标跨步保留，仍在视野且有食物时复用。

世界状态变化放 `world/`，模型输入输出与目标逻辑放 `agent/`，数据库操作放 `storage/`；入口负责协调这些模块。记忆类型独立于 SQLite 实现，模型代码无需导入存档实现。

根目录的 `config/` 是用户可修改的设定文件，`src/config/` 是读取这些设定的程序。微调训练不在 `src/` 内：训练数据、配置、日志和留出评估归档在根目录 [`train/`](../train/README.md)，基础权重与适配器放在被忽略的 `data/finetune/`。

Godot 3D 客户端位于根目录 `godot/`，通过本机 `/api/*` HTTP 与 SSE 事件流连接同一个生命循环（不再维护浏览器 2D 页面）。

根目录 `worlds/` 保存旁路实验的森林、洞穴和经验选择世界数据；它们与正式 `config/world.json` 无关。经验系统已接入正式循环：决策前按候选动作注入 `experienceHints`，行动后把事实与行动同事务提交，再同步到 `memory.experience.path`（默认 `data/experience.json`）；思考、校准、动机三层也已接入（见上表）。持续自我状态仍未实现，不能视为已经完成自我系统。

从项目根目录使用 `npm run play`（一键启动内核 + Godot 3D）、`npm run core` 或 `npm start -- …`；运行配置、存档和实验输出路径仍相对项目根目录解析。更多说明见 [项目 README](../README.md)。

## 时间模型口径（CLI 与 Web/3D 统一说明）

| 运行入口 | 时钟模式 | 推进机制 | 适用场景 |
|---|---|---|---|
| **CLI (`npm start -- step/live/run`) & 离线评测/单测** | 确定性步进时钟 (`realTimeClock: false`) | 启用历法时钟的世界每步推进 `clock.minutesPerEvalStep`（默认 `30` 游戏分钟）；无 `worldTimeMinutes` 的传统存档保持纯步数推进 | 可复现实验、回归测试、多 seed 评测 |
| **Web / Godot 3D (`npm run play` / `npm run core`) 连续运行** | 独立实时世界时钟 (`realTimeClock: true`) | 后台按真实墙钟与 `clock.realSecondsPerGameDay`（默认 `600s = 1` 游戏日）及安眠倍率（安全区 `6×` / 浅眠 `3×`）自然推进，动作本身 `advanceClockMinutes = 0`，彻底与模型快慢解耦 | 长期实机 3D 观察与四季作息体验 |
| **Web / Godot 3D 暂停后“走一步”** | 单步步进 (`realTimeClock: false`) | 与 CLI 一致，按 `minutesPerEvalStep` 推进 1 步 | 逐帧调试与状态核对 |
