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

### 3.3 防过拟合三道防线

| 防线 | 监控指标 | 健康标准 | 失守应对 |
| --- | --- | --- | --- |
| **防线 1：单轮验证门禁** | `val_kl`、`win_rate`、`margin`、`unsafe_rate` | `val_kl ∈ [0.03, 0.15]`，`> 0.35` 早停；选优指标 `val_metric = win_rate + 0.45*margin - 1.5*max(0, val_kl-0.15) - 0.6*unsafe_rate` | 降低 `--lr` 或加大 `--kl-beta`；由健康 Epoch 自动复检兜底 |
| **防线 2：累计裸模型漂移审计** | 相对裸模型 `total_kl`（`rsi:audit:kl`） | `≤ 0.35` 健康；`0.35–1.0` 偏高；`> 1.0` 漂移警报 | 续训开启 **`--anchor-base`**，或合并经验池后用 **`--fresh`** 从裸模型一次性重训 |
| **防线 3：双轨留出真机验收** | 固定主考题（3 局）+ 严禁入训的未见 OOD（3 局） | 主考题创新高且 `踩坑/瞎躺/兜底` 零退化；OOD 相对裸模型同步提升 | 用 `rsi:audit:data` 查盲区标签并补新开局剧本（不泄露 OOD 坐标） |

---

## 4. 历史基线与第 13 轮复盘（实测归档）

| 版本 | 主考题 3 局综合分 | 采果 / 进食 / 休养 / 探索 / 空挖 / 踩坑 / 瞎躺 | 25 组独立验证 (`win_rate / margin`) | 相对裸模型累计 `total_kl` | 未见 OOD 3 局综合分 |
| --- | :---: | :---: | :---: | :---: | :---: |
| **裸模型 `qwen3-8b-4bit`** | 63.5 | 7 / 5 / 0 / 22 / 11 / 0 / 0 | 48.0% / +0.0336 | 0.0000 | **26.5**（空挖 22 / 踩坑 6） |
| **第 11 轮（原 `best-adapter`）** | 67.0 | 6 / 5 / 0 / 25 / 7 / 0 / 0 | 52.0% / +0.0608 | 0.0431 | — |
| **第 12 轮 `epoch2`** | 70.5–73.0 | 5–6 / 4 / 0 / 30 / 3–4 / 0 / 0 | 52.0% / +0.1098 | 0.4371 | — |
| **第 12 轮 `epoch3`**（未晋升） | 69.0 | 5 / 4 / 5 / 24 / 3 / 0 / **1** | — | — | — |
| **第 13 轮 `epoch3`（当前 `best-adapter`）** | **75.0** | **5 / 4 / 0 / 33 / 3 / 0 / 0** | **60.0% / +0.1896** | **2.5400（⚠️）** | **24.5**（空挖 24 / **踩坑 4**） |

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

### 第三步：启动新一轮 GRPO 进化（两种推荐策略）

- **策略 A（推荐，每 2–3 轮做一次“全池从裸模型重训”，彻底清零累计 KL 漂移）**：
  用 `ep23–ep28`（`--offset 22 --episodes 6`）补齐满包/东林险地/低精力新样本，合并第 13 轮 43+25 组历史池，从裸模型 `--fresh` 一次性重训，并在末尾顺带跑 3 局未见 OOD 体检：
  ```bash
  npm run rsi:local -- \
    --fresh \
    --episodes 6 \
    --offset 22 \
    --group-size 5 \
    --epochs 3 \
    --lr 5e-6 \
    --kl-beta 0.08 \
    --merge-data data/finetune/local-rsi/round-13/data \
    --with-ood
  ```
- **策略 B（基于某个低 KL 适配器做小步续训，开启 `--anchor-base` 把 KL 钉在裸模型上）**：
  ```bash
  npm run rsi:local -- \
    --episodes 6 \
    --offset 22 \
    --group-size 5 \
    --epochs 2 \
    --lr 3e-6 \
    --kl-beta 0.08 \
    --anchor-base \
    --resume-adapter data/finetune/local-rsi/round-12/adapter/epoch2_adapters.safetensors \
    --merge-data data/finetune/local-rsi/round-13/data \
    --with-ood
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
