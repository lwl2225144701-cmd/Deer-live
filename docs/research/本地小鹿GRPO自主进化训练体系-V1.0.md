# 本地小鹿 GRPO 自主进化训练体系（V1.0）

> 适用范围：DeerLive（林间小鹿）本机 Apple Silicon（16GB M4）离线 MLX 进化管线  
> 基础模型：`data/finetune/qwen3-8b-4bit`（Qwen3-8B 4-bit + LoRA 后 8 层，rank=8, scale=4.0）  
> 核心边界：**绝不写死隐藏规则、绝不手写合成标准答案、绝不污染正式存档（`data/deer-live.sqlite`）与线上推理代码（`src/agent/`）**

---

## 1. 设计原则与演进脉络

早期实验（第 1–10 轮）验证了纯 SFT / 人工配对题在 8B 本机模型上的局限：手写“看到 X 必选 Y”的样本极易引发方向偏置、分布坍塌或跨图失效。因此从第 8 轮起，项目正式切入 **RSI V4 / V4.5：真实森林 GRPO（群组相对策略优化）**，并沉淀为一套可长期迭代的闭环训练体系：

1. **同一套大脑与世界**：采样、训练、验收全部复用与 3D 小鹿 100% 相同的 `ModelBrain`、`tick()` 与 `22×9` 六区森林（`config/world-forest-expedition.json`），零输入分布偏移。
2. **纯客观世界反馈**：不规定小鹿“应该做什么”，而是在真实决策点让小鹿自主采样 $G$ 个候选动作，将它们克隆回放进真实 `tick()` 引擎，按身体与世界的真实变化计算客观收益与组内相对优势 $A_i$。
3. **16GB M4 零损全上下文训练**：完整保留 `max_seq=4096`（真实上下文通常 1900–3600 tokens），通过架构级零近似优化把单轮耗时从 ~5 小时压缩到 ~70 分钟，峰值显存稳在 7.4–8.3 GB。
4. **防过拟合三道防线**：单轮 `val_kl` 门禁 + 相对裸模型累计 `total_kl` 审计（含 `--anchor-base` 裸模型锚点）+ 主考题与未见 OOD 双轨留出验收。

---

## 2. 训练体系架构

```mermaid
flowchart LR
  S["剧本与奖励注册表\ntrain/rsi-scenarios.json"] --> L["主循环编排器\ntrain/local-rsi-loop.mjs"]
  L --> W["LCP KV-Cache 推理器\ntrain/mlx-live-worker.py"]
  W -->|"真实森林 rollout + G 路分叉采样\n克隆回放 tick() 客观打分"| D["GRPO 经验池\ndata/finetune/local-rsi/round-N/data"]
  D --> A1["零 GPU 数据体检\ntrain/rsi-audit.mjs data"]
  D --> G["零损加速 GRPO 训练器\ntrain/mlx-grpo.py"]
  G -->|"epoch1..K + epoch_metrics.json\nKL 感知选优"| C["候选适配器\nround-N/adapter"]
  C --> E["双轨生存验收\n主考题 3 局 + 未见 OOD 3 局"]
  C --> K["累计 KL 漂移体检\ntrain/mlx-kl-audit.py"]
  E -->|"安全门禁 + 健康 Epoch 复检"| P["安全晋升 / 回滚\ntrain/rsi-audit.mjs promote"]
  P --> B["最优本地适配器\ndata/finetune/local-rsi/best-adapter"]
  B --> R["3D 实机隔离试跑\nscripts/play-local-rsi.mjs"]
```

### 模块与文件清单

| 层级 | 文件 | 职责 |
| --- | --- | --- |
| **注册表层** | `train/rsi-scenarios.json` | 统一维护 28 个训练剧本（`trainEpisodes`）、3 个锁定主考题（`evalEpisodes`）、3 个严格留出泛化场景（`oodEpisodes`）与客观奖励表（`rewardWeights`） |
| **采样推理层** | `train/mlx-live-worker.py` | 本机离线 MLX 推理服务；内置枚举约束（`enum_constraint`）与单槽 LCP Prompt KV-cache 复用 |
| **训练引擎层** | `train/mlx-grpo.py` | 16GB M4 专用 GRPO 训练器；冻结前 28 层缓存 + 后 8 层共享 Prompt 显式 `(h, K, V)` 检查点反传 + KL 感知选优 + `--anchor-base` |
| **闭环编排层** | `train/local-rsi-loop.mjs` | 串联基线摸底 → 分叉采样/经验池合并重标定 → GRPO 微调 → 主验收/健康 Epoch 复检/可选 OOD 验收 → 安全晋升与 `history.json` 落盘 |
| **审计治理层** | `train/rsi-audit.mjs` + `train/mlx-kl-audit.py` | 统一 CLI：零 GPU 数据盲区体检、相对裸模型累计 KL 审计、主考题/OOD 对照验收、带自动备份的安全晋升/回滚 |
| **实机观察层** | `scripts/play-local-rsi.mjs` | 加载 `best-adapter` 或指定适配器在完全隔离的 `data/local-rsi-play/` 存档中启动 3D 森林实机观察 |

---

## 3. 核心机制详解

### 3.1 真实森林分叉采样与客观奖励层级

在每个非 `nav_continue` 的关键决策点（优先保护 `general_*`、`empty_explore`、`hazard_hurt`、`wasted_rest`、`rest_mild`、`explore_gain` 及高低精力边界），令小鹿在 `temperature=1.15, top_p=0.99` 下采样 $G-1$ 个额外候选动作，将去重后的候选分别克隆到同一状态快照中执行真实 `tick()`。

奖励函数 `scoreGrpoStep` 完全读取 `tick()` 产出的客观状态变化（统一配置于 `train/rsi-scenarios.json`）：

| 标签 | 客观触发条件 | 奖励值 | 设计意图 |
| --- | --- | ---: | --- |
| `explore_gain` | `explore` 且 `after.food > before.food` | `+3.8 × Δfood` | 全量最高正向激励，对冲空挖负样本偏多造成的采果保守 |
| `eat_relief` | `eat` 且 `hunger ≥ 45` 且饥饿下降 | `+3.0` | 鼓励饥饿时及时进食 |
| `rest_critical` | `rest` 且 `energy ≤ 35` 且精力上升 | `+3.0` | 鼓励低精力时及时停下休养 |
| `leave_hazard` | 本步起点在险地上且 `move` 离开到另一格 | `+2.8` | 鼓励踩伤后立刻脱离险地（与留原地挨打 `-4.5` 拉开 7.3 分差） |
| `leave_empty_new` | `move` 离开刚空挖的格子并进入未访新格 | `+2.6` | 打破原地空挖循环，推动向外探索 |
| `move_new` | `move` 进入未访新格 | `+2.0` | 常规探索激励 |
| `move_goal` | `move` 缩短到当前目标曼哈顿距离 | `+1.6 / +1.2` | 目标连贯性激励 |
| `rest_recover` | `rest` 且 `36 ≤ energy ≤ 55` 且精力上升 | `+1.4` | 合理恢复，但低于探新格与采果 |
| `eat_mild` / `leave_empty` | 轻度进食 / 离开空丛回旧格 | `+0.8` | 温和正向 |
| `rest_topoff` | `rest` 且 `56 ≤ energy ≤ 64` 且精力上升 | `+0.2` | 精力已基本够用时不再鼓励恋躺 |
| `aimless_move` / `oscillation` | 无进展旧格移动 / 短期原路折返 | `-0.4 / -1.2` | 抑制两格横跳 |
| `rest_mild` | `rest` 且 `65 ≤ energy ≤ 74` | `-1.4` | 跨过 75 瞎躺阈值前的负向缓冲带 |
| `eat_early` | `eat` 且 `hunger < 30` | `-1.5` | 避免饱腹浪费存粮 |
| `empty_explore` | `explore` 未采到食物（含满包空挖） | `-2.2` | 抑制反复空挖 |
| `fallback` | 非法格式触发规则兜底 | `-4.0` | 强惩罚输出格式退化 |
| `wasted_rest` | `rest` 且 `energy ≥ 75` | `-4.2` | 强惩罚高精力瞎躺 |
| `hazard_hurt` | 触发地形伤害 | `-4.5` | 最高安全负惩罚 |

组内优势采用标准化裁剪：$A_i = \mathrm{clip}\left(\frac{r_i - \mu_r}{\sigma_r + 10^{-6}}, -2.5, 2.5\right)$；使用 `--merge-data` 合并历史经验池时自动按最新 `rewardWeights` 重标定并重算 $A_i$，保证新旧数据刻度一致。

### 3.2 16GB M4 零损提速架构（~4× 端到端，~6.8× 训练反传）

1. **推理侧 LCP Prompt KV-cache 复用（`mlx-live-worker.py`）**：
   - 同一决策点的基础步 + 4 路分叉共享 100% 相同的 ~3000 token Prompt；相邻步之间也共享前缀系统与任务指令。
   - 通过 `make_prompt_cache` + `trim_prompt_cache` 保留单槽最长公共前缀 KV，仅对最后一个 token 做解码并精准 `trim` 回退，同时将 `enum_constraint` 的 `prompt_length` 对齐到 `len(suffix_tokens)=1`。
   - **实测效果**：同 Prompt 4 路分叉从 ~65s 降至 **2.86s**（含首步总体 ~4× 提速），`temp=0` 输出完全一致。
2. **训练侧冻结前 28 层一次性缓存 + 后 8 层共享 Prompt 显式 `(h, K, V)` 检查点反传（`mlx-grpo.py`）**：
   - Qwen3-8B 共 36 层，LoRA 仅挂载最后 8 层（`layers[28..35]`），前 28 层权重全程冻结。
   - 训练前一次性计算全部训练/验证组在前 28 层的隐藏状态 `(prompt_h, comp_h_0..k)` 落盘到临时目录 `data/_frozen_cache`（结束/异常在 `finally` 自动清理），跨所有 epoch 零重复计算。
   - 训练与验证仅穿过后 8 层；同组多条候选共享 1 次 `prompt_h` 前向与反传，并用自定义 `_run_prompt_layer_ckpt` 显式返回 `(h_out, k_prompt, v_prompt)` 给 `mx.checkpoint`，确保前缀 KV 梯度 100% 完整回传。
   - 针对 MLX SDPA 向量核在 `L_q ≤ 8` 时不产出 `logsumexp` 导致反传报错的硬件特性，设置 `SDPA_MIN_SUFFIX_LEN = 16`（把最后 16 个 prompt token 并入补全段输入并在 `lm_head` 前按偏移裁回），彻底杜绝短回复崩溃。
   - **实测效果**：单组反传从 **64.74s → 9.56s（6.77× 提速）**，梯度最大误差 `0.00038`（纯 bfloat16 舍入），Epoch 0 初始 `val_kl = 0.000000`，43 组训练 + 25 组验证每 epoch 仅 **~8.5 分钟**，全程峰值显存 **7.6–8.3 GB**。

### 3.3 防过拟合与扩泛化四道防线（V2.0 升级）

| 防线 | 机制与监控指标 | 健康标准 / 默认策略 | 解决的问题 |
| --- | --- | --- | --- |
| **防线 1：随机换场景 + 补试合法动作 + 题库配平** | `--random-episodes N` 全图随机开局（避开险地与 OOD 坐标）；分叉时自动补试最多 2 个未抽中合法动作进真实 `tick()`（默认开启，`--no-probe-actions` 关闭）；开训前按主题配平限制纯移动组 `≤ 40%`（默认开启，`--no-balance` 关闭）；`mlx-grpo.py` 非对称 `--clip-high 0.25` | 移动正样本不再垄断 70%+；低精力休养、满精力止躺、满包停挖自然进入对比池 | 根治探索坍塌与题库偏科 |
| **防线 2：单轮验证门禁** | `val_kl`、`win_rate`、`margin`、`unsafe_rate` | `val_kl ∈ [0.03, 0.15]`，`> 0.35` 早停；选优指标 `val_metric = win_rate + 0.45*margin - 1.5*max(0, val_kl-0.15) - 0.6*unsafe_rate` | 防止单轮过冲（如第 12 轮 Epoch 3） |
| **防线 3：周期回裸模型重训 + 裸模型 KL 锚定** | `--auto-reset-every 2`（默认每连续续训 2 轮自动切回裸模型重训并合并最新经验池）；续训默认开启 `--anchor-base` 将 KL 锚定裸模型；配合 `rsi:audit:kl` 查累计 `total_kl` | 累计 `total_kl ≤ 0.35` 健康；`> 1.0` 触发漂移警报 | 根治多轮接力涂改导致的常识遗忘与累计 KL 滚雪球 |
| **防线 4：双轨留出联合验收门禁** | 默认同时跑 **3 局主考题 (`eval`) + 3 局未见 OOD (`ood`)**（`--skip-ood` 可跳过） | 主考题安全提分，且 OOD 严禁大幅退化（从裸模型重训时要求 OOD `≥` 裸模型基线）；晋升前自动备份旧 `best-adapter` 至 `backups/` | 防止只刷高熟题分、生题打回原形 |

---

## 4. 历史基线与第 13 轮复盘（实测归档）

| 版本 | 主考题 3 局综合分 | 采果 / 进食 / 休养 / 探索 / 空挖 / 踩坑 / 瞎躺 | 25 组独立验证 (`win_rate / margin`) | 相对裸模型累计 `total_kl` | 未见 OOD 3 局综合分 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **裸模型 `qwen3-8b-4bit`** | 63.5 | 7 / 5 / 0 / 22 / 11 / 0 / 0 | 48.0% / +0.0336 | 0.0000 | **26.5**（空挖 22 / 踩坑 6） |
| **第 11 轮（原 `best-adapter`）** | 67.0 | 6 / 5 / 0 / 25 / 7 / 0 / 0 | 52.0% / +0.0608 | 0.0431 | — |
| **第 12 轮 `epoch2`** | 70.5–73.0 | 5–6 / 4 / 0 / 30 / 3–4 / 0 / 0 | 52.0% / +0.1098 | 0.4371 | — |
| **第 12 轮 `epoch3`**（未晋升） | 69.0 | 5 / 4 / 5 / 24 / 3 / 0 / **1** | — | — | — |
| **第 13 轮 `epoch3`**（已备份） | 75.0 | 5 / 4 / 0 / 33 / 3 / 0 / 0 | 60.0% / +0.1896 | 2.5400（⚠️） | 24.5（空挖 24 / 踩坑 4） |
| **第 14 轮 `epoch3`（当前 `best-adapter`）** | **77.0** | **6 / 5 / 0 / 31 / 5 / 0 / 0** | **43.5% / +0.0896**（46 组含补试） | **0.0956（✅ 裸模型重训）** | **28.5**（东林 `6→8`，首次反超裸模型） |

### 第 13 轮体检暴露的三大真实短板（已指导 `ep23–ep28` 剧本扩充）
1. **接力续训造成累计 KL 滚雪球**：单轮 `val_kl = 0.0927` 虽健康，但三轮接力后累计 `total_kl` 升至 `2.54` → **后续续训务必加 `--anchor-base`，或每累积 2–3 轮经验池后从裸模型 `--fresh` 重训一次**。
2. **数据池移动样本占比过高**：第 13 轮 43 组训练数据中，移动正样本占主导，而 `rest_critical` 仅 4 条、`wasted_rest` 0 条、`hazard_hurt` 0 条 → **新增 `ep23–ep28` 精准覆盖满包 `food=3`、东林险地 `(17,5)` 南北缘与低精力极疲场景**（全部避开 OOD 坐标）。
3. **满包空挖盲区**：在 OOD 东林花甸与寒夜两局中，裸模型与第 13 轮均在采满 `food=3` 后原地空挖 8–11 次，需靠 `ep23 / ep25 / ep28` 采样补齐满包停挖对比组。

---

## 5. 标准迭代 SOP（命令手册）

所有命令默认在仓库根目录 `/Users/luweiliang/Downloads/myProject/Deer-live` 执行（确保 `PATH` 包含 `/opt/homebrew/bin:/usr/local/bin`）。

### 第一步：零 GPU 体检当前经验池（看盲区与是否泄漏）
```bash
npm run rsi:audit:data
# 或横向对比所有历史轮次：
npm run rsi:audit:data -- --all
```

### 第二步：离线预演本轮配置（3 秒校验路径、奖励层级与合并池）
```bash
npm run rsi:local -- --dry-run --fresh --episodes 6 --offset 22 \
  --merge-data data/finetune/local-rsi/round-13/data --with-ood
```

### 第三步：启动新一轮 GRPO 进化（V2.0 推荐命令）

- **策略 A（最省心：固定盲区剧本 + 随机域开局 + 自动触发回裸模型重训 + 补试合法动作 + 自动配平 + 双轨 OOD 验收）**：
  当前第 13 轮后已连续续训 2 轮，直接运行下面命令会**自动触发回裸模型重训**、合并第 13 轮历史池并配平、新采 4 局固定盲区剧本（`ep23–ep26`）+ 4 局全图随机开局（含补试漏掉的 `rest` / `move` 等合法动作），最后用熟题 3 局 + 陌生 OOD 3 局双卷把关：
  ```bash
  npm run rsi:local -- \
    --episodes 4 \
    --offset 22 \
    --random-episodes 4 \
    --group-size 5 \
    --epochs 3 \
    --lr 5e-6 \
    --kl-beta 0.08 \
    --merge-data data/finetune/local-rsi/round-13/data
  ```
- **策略 B（基于低 KL 适配器小步续训，默认自动开启 `--anchor-base` 裸模型锚点）**：
  ```bash
  npm run rsi:local -- \
    --episodes 4 \
    --offset 22 \
    --random-episodes 2 \
    --group-size 5 \
    --epochs 2 \
    --lr 3e-6 \
    --kl-beta 0.08 \
    --resume-adapter data/finetune/local-rsi/round-12/adapter/epoch2_adapters.safetensors \
    --merge-data data/finetune/local-rsi/round-13/data
  ```

### 第四步：跑完后做累计 KL + 双轨泛化审计
```bash
# 1. 审计相对裸模型的累计 total_kl 与独立验证集指标（可同时对比多个版本）
npm run rsi:audit:kl -- \
  --adapter data/finetune/local-rsi/round-12/adapter/epoch2_adapters.safetensors \
  --adapter data/finetune/local-rsi/best-adapter

# 2. 在主考题 + 未见 OOD（共 6 局）上对照裸模型验收
npm run rsi:audit:eval -- --adapter data/finetune/local-rsi/best-adapter --suite both --compare-bare
```

### 第五步：安全切换/回滚与 3D 实机观察
```bash
# 如需回滚或手动晋升某个健康 epoch（自动备份原 best-adapter 到 backups/）
npm run rsi:promote -- --from data/finetune/local-rsi/round-12/adapter/epoch2_adapters.safetensors --dry-run
npm run rsi:promote -- --from data/finetune/local-rsi/round-12/adapter/epoch2_adapters.safetensors

# 隔离启动 3D 森林亲眼观察新版小鹿表现（不碰正式存档）
npm run play:local-rsi
```

---

## 六、动态随机森林地区（世界可用 + RSI 拓扑域随机化）

为了同时解决「真实世界只有一张固定地图、容易玩腻」与「本地模型只背固定坐标 `(4,2)` / `(6,4)`、换张图就抓瞎」两个问题，系统新增纯确定性动态地区生成器 [`src/world/procedural-forest.ts`](../../src/world/procedural-forest.ts)，同一套生成器同时驱动真实世界与 RSI 训练：

### 1. 两种拓扑布局与三档生态预设
- **布局模式（`layout`）**：
  - `valley-anchored`（真实世界 2D/3D 默认）：对齐现有 3D 山谷地形带（西侧小屋草地、第 5 列溪谷、中段红莓与松林、东侧岩洞山麓与高地花甸），但按种子随机重排所有小屋、果丛、蘑菇圈、险地坐标、容量、再生周期与 `foodCycle` 季节相位，让 3D 场景无需重构地形即可玩到不同生态分布。
  - `free-topology`（RSI 训练与陌生图验收默认）：打乱全部 6 个生态带顺序并随机东西镜像，溪流、小屋、险地、高地花甸可以出现在地图任意位置，彻底打破“固定坐标/向右走”死记硬背。
- **生态预设（`preset`）**：`balanced`（标准 2 险地）、`lush`（丰饶 1 险地）、`harsh`（严酷 3 险地 + 稀疏资源），训练模式默认 `mixed` 轮换覆盖。
- **可玩性硬保证**：所有种子在生成时自动校验坐标唯一、零重叠、小屋绝无险地、起手 4 格内必有安全果丛、险地至少留 2 个安全逃生邻格，并通过 4 邻域 BFS 验证从小屋出发**全程不踩险地**即可到达足够多的安全食物点。

### 2. 零 GPU 预览、真实世界启动与 RSI 陌生图训练/验收
```bash
# 1. 零 GPU 终端 ASCII 预览任意动态地区或 3 张锁定陌生考题图（9101/9102/9103）
npm run rsi:audit:map -- --seed 2026 --layout valley-anchored
npm run rsi:audit:map -- --eval-maps

# 2. 在真实 3D / 2D 世界中游玩随机森林地区（自动隔离到 data/procedural-seed-<seed>/，绝不碰正式存档）
npm run play -- --seed=2026
npm run play -- --seed=random --preset=harsh
npm run play:local-rsi -- --seed=2026 --fresh-save

# 3. RSI 训练开启真实动态随机拓扑地区 + 40 分钟提速包（跨轮28层缓存 + 7/3题库封顶 + 余弦学习率）
npm run rsi:local -- \
  --episodes 2 --offset 0 \
  --random-episodes 6 --dynamic-maps --map-layout free-topology --map-preset mixed \
  --with-procedural-eval \
  --epochs 2 --max-train-groups 84 --max-valid-groups 30 --replay-ratio 0.35 \
  --lr 3e-6 --lr-schedule cosine --kl-beta 0.08 \
  --merge-data data/finetune/local-rsi/round-15/data

# 4. 单独验收陌生随机地图泛化能力（3 局锁定 free-topology 种子 9101/9102/9103）
npm run rsi:audit:eval -- --adapter data/finetune/local-rsi/best-adapter --suite procedural --compare-bare
npm run rsi:audit:eval -- --adapter data/finetune/local-rsi/best-adapter --suite all

# 5. 1 秒钟 LoRA 权重轻混（Weight Soup：向裸模型平滑回拉或融合两版权重，零训练成本）
npm run rsi:soup -- --a data/finetune/local-rsi/best-adapter --b bare --alpha 0.8 --out data/finetune/local-rsi/soup-bare80
npm run rsi:soup -- --a data/finetune/local-rsi/best-adapter --b data/finetune/local-rsi/round-14/adapter --alpha 0.75 --out data/finetune/local-rsi/soup-r15-r14
```
