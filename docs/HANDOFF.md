# DeerLive 林间小鹿 · 工作交接

2026-12-21 · 本机 `main` 工作区 · 基线 `e083555` · Node 25.9.0 · Godot 4.7.2 · Apple M4 / Metal Forward+

**接手结论**　就地取食、分开听觉与视觉、实体绕行和山猫独立追击已接入。后端 159/159 通过，三张图的通行检查通过。独立窗口里轻盈档有较多帧率余量，精致档约 36 FPS。下一步先用隔离场景核对连续追击、伤情记录与帧时间，再试换一棵树。**重新训练前先修正取食评分。**

## 1. 接手时先保住原来的小鹿

本次交接依据本机未提交的工作区。仅检出上述提交会缺少启动、通行、山猫、声音和测试文件。先看 `git status --short`、`git diff --stat`、`git ls-files --others --exclude-standard`。注意旧 `web/` 与 Godot 有大量待删除文件，`src/web/` 仍承担后端服务。按功能核对新增文件与删除项，避免全量还原或一并提交。不要改写 `deerlive.config.json`、`data/deer-live.sqlite` 或用正式存档跑验收。

常用启动方式如下。若原先用这个入口和种子，继续沿用。

```sh
cd /Users/luweiliang/Downloads/myProject/Deer-live
PATH="/opt/homebrew/bin:/usr/local/bin:$PATH" npm run play -- --seed=2029
```

| 入口 | 默认存档目录 | 默认服务 |
|---|---|---|
| `npm run play -- --seed=2029` | `data/procedural-seed-2029/` | 内核 4317，模型由配置与环境决定 |
| `npm run play`，默认固定远征图 | `data/forest-expedition/` | 内核 4317 |
| `npm run play:local-rsi -- --seed=2029` | `data/local-rsi-play-seed-2029/` | 内核 4318，MLX 4321，默认轻盈 30 FPS |

- **种子决定地图，存档决定是哪一只鹿。** 核对 `DEER_LIVE_DB` 与各记忆层路径覆盖项。停服后备份整个实际存档目录，包括 `deer.sqlite` 和已有的 `experience.json`、`thinking.json`、`calibration.json`、`motivation.json`。续接时避开随机种子、`--fresh-save` 和界面重开。先核对步数、位置、身体与最近日记，再开始生活。
- [启动器](../scripts/launch-godot.ts)与[会话解析](../src/web/launch.ts)按地图、存档、启用的记忆路径、模型等校验会话。代码更新后应正常退出旧内核再启动。换端口无法隔离写入同一存档的两个进程。
- 本地试跑默认启用经验，`--with-reflection` 再启用思考、校准和动机。`npm run play:local-rsi -- --seed=2029 --check` 只检查路径和配置。普通入口可追加 `--quality=light`，无需换档案。

## 2. 已接入的行为与边界

| 模块 | 当前规则和接手位置 |
|---|---|
| 就地取食 | [loadSettings](../src/config/settings.ts) 将携带上限设为 0。旧余粮在内存中忽略，下次正常行动持久化为 0。直接取默认常量仍可跑旧版正容量模拟。`explore` 只嗅闻，`eat` 在脚下吃一份，同格优先访客留果。野果受成熟窗口和休养限制。见[世界结算](../src/world/world.ts)与[取食测试](../test/grazing-senses.test.ts)。 |
| 感知与记忆 | [lynxSenses](../src/world/predators.ts)区分真实脚步与目击。雨天听距缩短，视距受天色、天气和遮挡影响。只听见时提供方向与动静。远处草动可继续巡航，近距目击唤起决策。`world.predators` 供世界与渲染使用，不把内部追踪状态交给小鹿。 |
| 通行与险地 | [网格通行](../src/world/passage.ts)与[实体避让](../godot/scripts/woodland_solids.gd)共用[林木布局](../src/world/woodland.json)，分发时一起保留。深水禁行、浅滩多耗 2 精力，桥正常通过，小屋落点在门前。泥沼耗精力并加饥饿，荆棘和孢子还可扣健康。详见[通行专项](forest-passages.md)。 |
| 小鹿与山猫动作 | [小鹿](../godot/scripts/fawn_actor_3d.gd)根据感知警觉。跑跳只表现已选定的移动，跳跃还受蓄势、体能、坡度与通路约束，不增加位移格数。 [山猫](../godot/scripts/woodland_lynx.gd)有嗅探、伏身、扑咬、扑空和撤退。[动作分帧](forest-preview/lynx-and-fawn-gaits.jpg)来自较早的独立场景。 |

**实时追击有两条时间线。** 常规回合处理移动和扑空。[控制器](../src/web/controller.ts)在连续运行时另每 1,400 ms 检查 `advancePredatorPulse`，同一世界步最多两次有效状态变化，包含移动和蓄势。相邻且扑击通道无遮挡才可能咬中。进入庇护范围会中止脉冲，离开视野后仍可能追到最后目击位置。暂停应停止计时。

[运行时](../src/app/runtime.ts)在推理结束后重新读取同一步的世界，以保留山猫位移与伤情。[3D 场景](../godot/scripts/forest_world_3d.gd)通过 `predatorPulse.seq` 和 `last_pulse_seq` 区分同一步内的新动作。**待查**　脉冲调用 [saveWorld](../src/storage/store.ts) 更新世界，未走常规事件和经验写入。要核对仅由脉冲造成的掉血或死亡能否在日记、经验与重启后追溯。

## 3. 这次实际验证到哪里

本轮未启动 MLX、云端推理或训练。见[复测输出](evidence/woodland-20261221.md)。在项目根目录运行以下命令即可复查。

```sh
npm test
node scripts/diagnostics/forest-passages.ts > /tmp/deerlive-passages.json
godot --headless --path godot --script res://tests/forest_contacts.gd --quit-after 240 -- --passages=/tmp/deerlive-passages.json
/usr/bin/time -l godot --path godot --resolution 2194x1510 --disable-vsync --script res://tests/forest_frame_time.gd
```

- Node 159 项全部通过。Godot 最终复测无脚本或着色器错误。枝叶接触 56/56、涉水 8/8。固定图、2028、2029 各检查 343 对合法相邻格，共 1,029 对。其中 295 对满足直扑几何条件，这个数字不能当成命中次数。
- [独立窗口测试](../godot/tests/forest_frame_time.gd)使用春雨桥头转镜，每档预热 90 帧、测 240 帧，不含 HUD、后端和模型。请求 2194×1510，窗口实际为 **1920×935**。与[旧报告](woodland-3d-validation.md)分辨率不同，不能直接计算提速比例。

| 档位 | 3D 缩放 | 平均 FPS | P95 帧间隔 | 最长帧 | Godot 渲染内存 |
|---|---:|---:|---:|---:|---:|
| 绘本精致 | 1.00 | 35.8 | 29.5 ms | 29.9 ms | 426 MB |
| 轻盈流畅 | 0.78 | 97.7 | 11.1 ms | 11.6 ms | 301 MB |

两档共用一个进程，峰值内存占用约 **1.14 GB**。无法按档位拆分，轻盈档单独运行低于 1 GB 的目标仍待验证。表内帧率不代表正式入口锁帧或模型推理时的体验。

## 4. 接手后的顺序与验收

1. **先补连续追击回放。** 使用临时库和延迟返回的模拟决策，覆盖同一步追近、扑咬、重复快照、暂停、入屋、重连和致命伤。按 `tick + seq` 核对一次命中只扣一次、旧决策不覆盖伤情、暂停后不再掉血、死因能追溯。现有[后端用例](../test/body-autonomy.test.ts)与无窗口单扑检查分开验证，尚未覆盖整条链路。保留小鹿自主选择，不写死逃生方向。
2. **再验正式画面和帧时间。** 已接入 AgX、长斜影、远雾、材质降噪、低机位与两层外围林。关闭 SSIL、SSR 和 FXAA，默认视角关闭景深。用相同实际分辨率分进程测两档，观察转镜、穿林、雨夜、扑击和长焦切换。建议先以轻盈档 30 FPS、P95 不超过 33.3 ms 为目标。需要真实模型时再限量单步。
3. **恢复 GRPO 前修评分。** [训练循环](../train/local-rsi-loop.mjs)的 `makeExpeditionSettings` 继承零携带，但 `scoreGrpoStep` 与 `runForestEpisode` 仍按背包增量判断采果，可能把有效嗅闻罚为空挖。用 `effects.meal.source` 区分野果和留果，覆盖有果嗅闻、空地嗅闻、野果进食、访客留果四例，验证每餐只计一次。同步检查 `recentEmptyTiles`、`rescoreGroupWithCurrentRewards` 和历史标签，分版本保存评分，避免跨口径直接比较。
4. **最后小范围换资产。** 先读[美术规范](../ART_STYLE.md)，以一棵松树试验原生修长几何和法线、粗糙度、AO 贴图，减轻纵向拉伸。保留树干碰撞范围，复查通行、主体可见性、显存与帧时间，再决定是否扩展到橡树、洞岩、林下灌木与远山。保留脚印和自然声景，避免路线线条和战斗式提示。
