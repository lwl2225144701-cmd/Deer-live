# DeerLive 林间小鹿 · 工作交接

2026-12-21 · 本机 `main` 工作区 · 基线 `ee30c8c` · Node 25.9.0 · Godot 4.7.2 · Apple M4 / Metal Forward+

**接手结论**　就地取食、分开听觉与视觉、实体绕行和山猫独立追击已接入。后端 164/164 通过，三张图的通行检查通过。实时受击已通过临时存档与 Godot 回放检查。[溪岸回放](evidence/forest-performance-20261221.md)中精致档从 37.7 提升到 56.5 FPS，轻盈档进程峰值约 868 MB。尚未测模型同跑。下一步可以先试换一棵松树。**重新训练前先修正取食评分。**

## 1. 接手时先保住原来的小鹿

基础版本 `ee30c8c` 已推送至 `origin/main`，包含 3D 入口与旧 2D 客户端清理。实时伤情追溯为该版本之后的改动。接手时先看 `git status --short`、`git log -1 --oneline` 和 `git diff --stat`。不要改写 `deerlive.config.json`、`data/deer-live.sqlite` 或用正式存档跑验收。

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

**山猫模型**　[运行版 GLB](../godot/assets/world3d/models/lynx_3d.glb) 有 23 根骨骼、11,974 个三角面，约 1.61 MB。以确认的[四视图](art/lynx-3d/turnaround.png)为基准，脸部和全身分别使用内嵌的两张新贴图。重新导出时保留 `Winter_Coat`、`Facial_Markings` 的顶点色及其透明通道、两套纹理坐标和材质名。[毛色着色器](../godot/shaders/lynx_mask.gdshader)用这些数据处理额头、后颈、背脊和四肢的花纹过渡。保留尾骨链 `Tail → TailMid → TailTip` 和头骨下的 `Jaw`。巡游时头颈抬高，伏低时尾尖轻摆。[捕捉动作](../godot/scripts/lynx_capture.gd)分命中和扑空两种，游戏使用实时驱动。[独立动画包与预览](art/lynx-3d/README.md)可用于对照。近景的胡须边缘和大幅扑击时的肩部拉伸仍可细化。

[上一版同机位](forest-preview/lynx-before-coat.jpg) · [新版侧面](forest-preview/lynx-profile.jpg) · [巡游](forest-preview/lynx-walk.jpg) · [后侧短尾](forest-preview/lynx-tail.jpg) · [巡游回放](forest-preview/lynx-in-motion.mp4) · [捕捉及扑空](forest-preview/lynx-capture.mp4)

**实时追击有两条时间线。** 常规回合处理移动和扑空。[控制器](../src/web/controller.ts)在连续运行时另每 1,400 ms 检查 `advancePredatorPulse`，同一世界步最多两次有效状态变化，包含移动和蓄势。相邻且扑击通道无遮挡才可能咬中。进入庇护范围会中止脉冲，离开视野后仍可能追到最后目击位置。暂停应停止计时。

[运行时](../src/app/runtime.ts)在推理结束后重新读取同一步的世界，以保留山猫位移与伤情。[3D 场景](../godot/scripts/forest_world_3d.gd)通过 `predatorPulse.seq` 和 `last_pulse_seq` 区分同一步内的新动作。**伤情记录**　[存档层](../src/storage/store.ts)新增 `predator_pulses` 表，同一事务写入身体变化、受击记录与待写经验。未命中的移动和蓄势只保留最近两次变化的计数所需记录。原有行动表仍为每步一条。日记使用 `journalViews` 展示按步数、序号排序的最近 25 条，动作播放继续使用 `events` 和 `eventViews`。受击经验在相同预警情境下可检索，不作为可选动作。经验写盘失败后暂停，重连时按事实 ID 补写去重。旧库首次打开自动建表，历史上未记录的扑咬无法追补。

## 3. 验证记录

实时追击更新后，Node 164 项全部通过。Godot 4.7.2 无窗口复测通过，覆盖同一步追近与扑咬、延迟及重复快照、满 25 条时日记刷新和三图通行。后端使用模拟时钟和临时库，前端使用构造快照。未启动 MLX、云端推理或训练。最新性能数据见[分档实测与截图](evidence/forest-performance-20261221.md)。在项目根目录运行以下命令即可复查。

```sh
npm test
node scripts/diagnostics/forest-passages.ts > /tmp/deerlive-passages.json
godot --headless --path godot --script res://tests/forest_contacts.gd --quit-after 240 -- --passages=/tmp/deerlive-passages.json
/usr/bin/time -l godot --path godot --resolution 1920x935 --fixed-fps 30 --disable-vsync --script res://tests/forest_frame_time.gd -- --quality=fine --walk
```

- Godot 最终复测无脚本或着色器错误。枝叶接触 56/56、涉水 8/8。固定图、2028、2029 各检查 343 对合法相邻格，共 1,029 对。其中 295 对满足直扑几何条件，这个数字不能当成命中次数。

### 旧版转镜基线

以下为[159 项基线输出](evidence/woodland-20261221.md)同期记录。

[独立窗口测试](../godot/tests/forest_frame_time.gd)使用春雨桥头转镜，每档预热 90 帧、测 240 帧，不含 HUD、后端和模型。请求 2194×1510，窗口实际为 **1920×935**。与[旧报告](woodland-3d-validation.md)分辨率不同，不能直接计算提速比例。

| 档位 | 3D 缩放 | 平均 FPS | P95 帧间隔 | 最长帧 | Godot 渲染内存 |
|---|---:|---:|---:|---:|---:|
| 绘本精致 | 1.00 | 35.8 | 29.5 ms | 29.9 ms | 426 MB |
| 轻盈流畅 | 0.78 | 97.7 | 11.1 ms | 11.6 ms | 301 MB |

两档共用一个进程，峰值内存占用约 **1.14 GB**。当时无法按档位拆分，最新回放已分进程测量。表内帧率不代表正式入口锁帧或模型推理时的体验。

## 4. 接手后的顺序与验收

1. **连续追击回放已补齐。** 复查可运行 `node --test test/predator-pulse.test.ts`。[五个用例](../test/predator-pulse.test.ts)覆盖延迟决策、重连上限、庇护、致命伤、写入中断和旧库升级。Godot 复查用上面的无窗口命令。未做真实模型连续生存评估。
2. **离线分档回放已完成。** 精致档改用 SMAA，保留四层阴影和原分辨率。轻盈档日间与雨夜的进程峰值均低于 1 GB。两档均已覆盖转镜、溪边移动和界面刷新，雨夜另测扑咬与长焦。正式入口的限帧策略未改。尚需观察真实推理并行时的偶发停顿。
3. **恢复 GRPO 前修评分。** [训练循环](../train/local-rsi-loop.mjs)的 `makeExpeditionSettings` 继承零携带，但 `scoreGrpoStep` 与 `runForestEpisode` 仍按背包增量判断采果，可能把有效嗅闻罚为空挖。用 `effects.meal.source` 区分野果和留果，覆盖有果嗅闻、空地嗅闻、野果进食、访客留果四例，验证每餐只计一次。同步检查 `recentEmptyTiles`、`rescoreGroupWithCurrentRewards` 和历史标签，分版本保存评分，避免跨口径直接比较。
4. **最后小范围换资产。** 先读[美术规范](../ART_STYLE.md)，以一棵松树试验原生修长几何和法线、粗糙度、AO 贴图，减轻纵向拉伸。保留树干碰撞范围，复查通行、主体可见性、显存与帧时间，再决定是否扩展到橡树、洞岩、林下灌木与远山。保留脚印和自然声景，避免路线线条和战斗式提示。
