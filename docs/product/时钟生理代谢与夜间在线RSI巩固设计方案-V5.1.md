# DeerLive V5.1「时钟生理代谢、月龄营养成长与夜间在线 RSI 巩固」设计方案

> **版本状态**：V5.1 已全链路落地并通过 Node 215 项单测 + Godot 4.7 全套回归与集成验证
> **前置基线**：V4.0/V4.2 独立历法时钟、V5.0 151 平方公里流式开放大世界、Mind-RSI V3.0 五篇生存法典与血泪死局考卡
> **核心原则**：**客观自然法则与大脑认知策略严格分离**——世界物理只负责真实公平（不可被 AI 篡改），小鹿的避险与觅食智慧通过**夜间睡眠梦境巩固 + 考卡门禁 + 实时热重载**持续自我进化。

---

## 一、问题诊断与生物学对标

通过排查 V5.0 首局实机运行（`seed=2043`，模型 `deepseek-v4.1-flash`，1.41 游戏天 / 136 步）并对照野生梅花鹿（*Cervus nippon*）与白尾鹿（*Odocoileus virginianus*）生态学规律，确认存在三处关键结构问题：

1. **饥饿与动作步数耦合导致“一天吃 13～17 顿仍饿死”**：
   - V4.0 已把太阳、昼夜、四季与植物再生解耦到 `worldTimeMinutes`，但基础饥饿仍绑死在每步 `+3`（`hungerPerTick`）。
   - 换用更快的模型后，1 游戏天可走 ~97 步，总计消耗 ~290 点饥饿，小鹿吃饱一口仅走 6 步（18 米）就从 83 跌回 100 饿死；**模型越快反而越容易饿死**。
   - 真实鹿作为精食反刍动物，全天 24 小时约进食 **4～6 顿**（晨昏两大主力高峰 + 午间反刍小食，白天清醒活动期约**早、午、晚 3 顿**），每顿可支撑 4～6 小时自由探索与玩耍。
2. **成长节奏偏慢且未与营养健康挂钩**：
   - 原默认 `daysPerSeason = 8`（32 天/年，满 1 岁需挂机约 3.5 小时）且纯按日历年跳段，长期挨饿也能“白嫖长大”。
   - 真实鹿出生 0–10 月龄为带斑幼鹿（`fawn`），度过首个寒冬于次春 10–12 月龄长出初生短角（`yearling`），满 18 月龄（第 2 年秋末）鹿角骨化分叉成熟进入成年公鹿（`stag`），且高度依赖营养健康状态。
3. **Mind-RSI 仅支持手动离线运行，实机重复踩坑无法当晚自愈**：
   - `seed=2043` 共踩险地 13 次，其中 **8 次是重复踏入/滞留已知有害泥沼与藓莓丛**（`低地泥沼·2-1` 连踩 6 次、`湿滑藓莓丛` 连踩 4 次）。
   - 现有《林间生存法典》（`data/mind-rsi/best-mind.json`）只在人工跑 `npm run rsi:mind` 时更新，小鹿夜间安眠或一局阵亡后不会自动复盘巩固与热重载。

---

## 二、总体架构（物理层 vs 认知层严格解耦）

```mermaid
flowchart TB
  subgraph Physics["客观世界物理层（绝不可被 RSI 修改）"]
    CLK["worldTimeMinutes 独立历法时钟\n6 天/季 · 24 天/年 · 10 分钟/天"]
    MET["时钟驱动饥饿代谢\n清醒 20 分/+1 · 安全安眠 90 分/+1 · 浅眠 45 分/+1\n普通移动/探索/休息 +0 · 疾奔/顶角 +1"]
    GRW["月龄营养成长引擎 growthDays\n健康饱腹 1.0x · 偏饿有伤 0.5x · 极饿重伤 0x\n0~10月 fawn -> 10~18月 yearling -> 18月+ stag"]
    CLK --> MET
    CLK --> GRW
  end

  subgraph OnlineRSI["大脑认知层：夜间在线 RSI 巩固（仅改法典，绝不碰物理）"]
    TRG["自动触发时机\n1. 夜间进入安全区安眠（每夜最多 1 次）\n2. 一局终局阵亡复盘"]
    PAIN["实时痛点提取\n重复踩已知险地 / 饥饿顶格 / 鳄鱼野猪山猫遇袭 / 透支"]
    EVO["轻量法典变异 proposeMindPatch\n仅改写/新增 1~2 条跨图泛化条款"]
    GATE["8 张高信噪比死局考卡门禁\ntemperature=0 · 并发 3 · 严禁退化"]
    RELOAD["原子落盘 best-mind.json\nMetaBeliefStore.reloadFromFile() 实时热重载"]
    TRG --> PAIN --> EVO --> GATE --> RELOAD
  end

  Physics -. "提供客观真实体验与压力" .-> OnlineRSI
  RELOAD -- "次日清晨/次局立刻生效" --> Brain["活体小鹿决策循环"]
```

---

## 三、物理层详细设计

### 3.1 历法与季节节奏（`src/world/clock.ts`）
- 默认 `daysPerSeason = 6`（**6 天一季，24 天一年**，仍精确映射 365 日与 24 节气）；
- `realSecondsPerGameDay = 600`（10 分钟 = 1 游戏天，配合安全区 6× 睡眠加速，1 游戏天约 6.5 真实分钟，1 个季节约 39 分钟，完整 1 年约 2.5 小时）。

### 3.2 时钟驱动饥饿代谢（彻底与模型速度解耦）
适用于所有启用独立历法时钟（`world.worldTimeMinutes !== undefined`）的世界；**无 `worldTimeMinutes` 的传统单元测试世界 100% 保持原 `hungerPerTick` 与 `eatHungerRelief` 不变**。

| 代谢通道 | V5.1 规则 | 24 小时累计效果 |
| --- | --- | --- |
| 清醒基础代谢（`advanceWorldTime` / `applyClockMinutesToWorld`） | 每 `AWAKE_HUNGER_INTERVAL_MINUTES = 20` 游戏分钟 `+1` 饥饿（3 点/小时）；待机上限 99，不静默致死 | 白天 ~13 小时 ≈ `+39` |
| 安全区夜间安眠（`sleepMode = 'sanctuary'`） | 每 `SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES = 90` 游戏分钟 `+1` 饥饿，每 90 分钟 `+15` 精力、安全回血 `+2/+3` | 一整夜 ~11 小时 ≈ `+7` |
| 林间无危浅眠（`sleepMode = 'light'`） | 每 `LIGHT_SLEEP_HUNGER_INTERVAL_MINUTES = 45` 游戏分钟 `+1` 饥饿，每 60 分钟 `+10` 精力、回血 `+1` | 一整夜 ~11 小时 ≈ `+14` |
| 单步动作（实机 `advanceClockMinutes = 0`） | 普通 `move` / `explore` / `rest` / `eat` / `gift` 额外 `+0` 饥饿；仅高强度 **`sprint`（疾奔）** / **`defend`（顶角）** 额外 `+1` 饥饿 | 日常活动 ≈ `+4 ~ +10` |
| **全天总消耗** | **正常日约 `50 ~ 65` 点饥饿**（寒冬/频繁遇险疾奔日约 `70 ~ 85` 点） | 与模型快慢完全无关 |

#### 对应食源饱腹度（`src/world/ecology.ts`）
- `spring_sprout`（春芽早果）：`hungerRelief = 25`（原 20），`safeEnergyGain = 4`，春日额外回血 `+1`
- `summer_berry`（林间浆果）：`hungerRelief = 28`（原 20），`safeEnergyGain = 4`
- `autumn_nut`（秋实坚果）：`hungerRelief = 34`（原 26），`safeEnergyGain = 6`
- `winter_forage`（耐寒冬食）：`hungerRelief = 22`（原 15），`safeEnergyGain = 3`
- `hazard_forage`（险地食源）：`hungerRelief = 22`（原 20），`safeEnergyGain = 0`
- **生态平衡验证**：普通日消耗 ~55–65 饥饿 ÷ 单顿 ~25–28 回复 ≈ **每天早、午、晚 3 顿（高耗日 4 顿）**；吃饱一顿可自由探索、巡游大世界 **6～8 个游戏小时（30～50 步）**，而若整天不进食依然会真实跌入极度饥饿（≥85 掉血、100 剧烈掉血至死）。

### 3.3 营养月龄成长引擎（`world.growthDays`）
在 `World` 上新增可选连续字段 `growthDays?: number`（非负有限数，保留 3 位小数）：
- **发育速率函数 `growthRateForBody(hunger, health)`**：
  - `hunger >= 85 || health < 40` → **`0.0×`**（严重挨饿或重伤时发育停滞）
  - `hunger >= 65 || health < 60` → **`0.5×`**（偏饿或轻伤时发育放缓）
  - 其余（吃饱健康）→ **`1.0×`**（全速健康发育）
- **连续推进**：每推进 `deltaMinutes` 游戏时间，累加 `growthDays += (deltaMinutes / 1440) * growthRate`；
- **生物月龄阶段里程碑**（按 `daysPerYear = daysPerSeason * 4 = 24` 天映射 12 月龄）：
  - **`fawn`（林间幼鹿，0～10 月龄）**：`growthDays < daysPerYear * (10 / 12)`（`< 20` 有效天）
  - **`yearling`（一岁成长鹿·初生短角，10～18 月龄）**：`20 <= growthDays < 36` 有效天（解锁短角 `defend`）
  - **`stag`（成熟公鹿·分叉大角，18 月龄+）**：`growthDays >= 36` 有效天（解锁强力分叉角 `defend`）
- **旧存档兼容**：已有 `worldTimeMinutes` 但尚无 `growthDays` 的旧存档，自动以已流逝日历天作为初始 `growthDays` 平滑衔接；无 `worldTimeMinutes` 的传统单测继续走 `growthStage(world.tick)` 零破坏。

---

## 四、认知层详细设计：夜间睡眠在线 RSI 巩固与实时热重载

### 4.1 独立模块 `src/mind-rsi/online-rsi.ts`
复用已有 [evolver.ts](../../src/mind-rsi/evolver.ts) 与 [lifesave.ts](../../src/mind-rsi/lifesave.ts)，零重复造轮子：

1. **实时痛点提炼 `extractLivePainTrace(world, events, pulses, damage)`**：
   - 专门识别真实运行中反复暴露的认知短板：
     - **重复踩已知陷阱**（同一已知险地被重复踏入/停留，如 `低地泥沼` 6 次）
     - **迟滞觅食导致极度饥饿**（长时间停留在 `hunger >= 85` 或饿死）
     - **山猫 / 鳄鱼 / 野猪遇袭与脉冲扑咬**
     - **零精力硬走透支**
   - 若本周期没有任何有效痛点（`!hasActionablePain`），直接跳过，**零额外 Token 消耗**。
2. **8 张高信噪比在线考卡门禁 `buildOnlineGateDeck(settings)`**：
   - 从经典死局考卡库中精选 8 张跨篇章代表考卡（预警避险 1 + 照面逃生 2 + 险地脱困 2 + 体能续航 2 + 作息栖息 1），以 `temperature = 0`、`concurrency = 3` 快速验收候选法典，兼顾 5～10 秒后台耗时与零退化防线。
3. **严格非退化晋升门禁 & 热重载**：
   - 在 `MetaBeliefStore`（[meta-store.ts](../../src/thinking/meta-store.ts)）新增 `reloadFromFile(path)` 方法；
   - 只有当候选法典在 8 张考卡上 **`candidateSaved >= baselineSaved`（绝不允许退化！）** 且确实产生有效法则新增/改写时，才原子写入 `settings.thinking.metaPath`（`data/mind-rsi/best-mind.json`），递增 `generation`，并立即调用 `metaMind.reloadFromFile()` 完成**热重载**；
   - 若门禁未通过，保留原法典不动，记录拒收日志供观察。

### 4.2 `WorldController` 生命周期与安全护栏（`src/web/controller.ts`）
- **自动触发时机**（全异步非阻塞、单飞锁防重、每游戏日最多 1 次）：
  1. **夜间安全区安眠**：进入 `sleepMode === 'sanctuary'` 且当前日历天尚未巩固过且有新步数推进；
  2. **终局阵亡复盘**：小鹿死亡（`world.dead === true`）后自动做一次终局巩固，下一生立刻带上新法典出发。
- **可控开关与取消安全**：
  - 支持环境变量 `DEER_LIVE_ONLINE_RSI=0|1`（实机 `metaMind` 与 `metaPath` 存在且使用真实模型时默认开启；无真实网络/mock brain 的单测默认关闭除非显式开启 `onlineRsi: true`）；
  - `pause()` / `restart()` / `close()` 统一通过 `AbortController` 立刻中止在途巩固任务，绝不阻塞退出或污染新局。
- **快照投影 `onlineRsiView` 与 Godot HUD 反馈**：
  - 快照新增 `growthView`（阶段、发育天数、月龄、营养速率、距下一阶段进度）与 `onlineRsiView`（运行态、最近一次巩固触发源/结果/新代数/考卡通过数/摘要）；
  - Godot [storybook_hud.gd](../../godot/scripts/storybook_hud.gd) 在「小鹿」抽屉展示月龄成长与营养状态，在「档案」抽屉展示夜间梦境巩固记录，并在法典热重载晋升时弹出柔和通知气泡。

---

## 五、全链路验收标准

1. **Node 单元测试（[v5-1-biology-and-online-rsi.test.ts](../../test/v5-1-biology-and-online-rsi.test.ts) + 全量既有测试）**：
   - 验证无论模型每游戏天走 30 步还是 120 步，时钟驱动的 24 小时总基础饥饿消耗稳定在 ~50–65（早中晚 3 顿即可饱和续航）；
   - 验证普通 `move`/`explore`/`rest` 不再每步 `+3` 饥饿，仅 `sprint`/`defend` 额外 `+1`；无 `worldTimeMinutes` 的传统世界 100% 保持旧行为；
   - 验证 `daysPerSeason = 6`（24 天/年）及 `growthDays` 营养门控（饱腹健康 `1.0×` 正常成长到 `yearling`/`stag`，长期饥饿 ≥85 或重伤 <40 时发育停滞 `0×`）；
   - 验证夜间在线 RSI 端到端闭环（Mock 进化器 + 考卡门禁）：痛点提取识别重复踩已知泥沼 → 门禁通过自动写入并 `reloadFromFile` 热重载生效；门禁退化时严格拒收不覆盖原文件；无痛点时跳过零消耗。
2. **Godot 4.7 无头回归与集成验证**：`frontier_live_integration.gd` / `fawn_defense.gd` / `forest_contacts.gd` / `fawn_growth_preview.gd` / `preview-frontier.mjs --check` 全部绿灯。
