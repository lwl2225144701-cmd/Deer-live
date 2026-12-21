#!/usr/bin/env node
/**
 * 本地模型（Qwen3-8B-4bit + MLX）自主自我进化（RSI V4：真实森林 GRPO 群组相对策略优化）
 *
 * 与纯正向 SFT 和人工强制出题不同，V4 采用 DeepSeek-R1 同款 GRPO 思路：
 * 1. 真实森林自由试活 + 关键分叉点群组采样：用与 3D 小鹿 100% 相同的 ModelBrain + 22×9 六区森林，
 *    在每个真实决策点让小鹿自主试探 G 个候选动作（默认 G=4，temperature=0.85）
 * 2. 真实世界引擎客观打分（零人工脚本）：将同状态下的每个候选动作克隆回放进真实 tick() 引擎，
 *    按世界真实变化（采果/进食/低精力休养/探新格 vs 空挖/踩坑/瞎躺）计算客观收益与组内相对优势 A_i
 * 3. 本机 MLX GRPO 轻量防过拟合微调（max_seq=4096, batch_size=1, grad_checkpoint, completion-only lm_head）：
 *    完整保留 2500–3700 token 的 general 自由决策样本，PPO 裁剪 + KL 锚点 + 独立验证组胜率监控
 * 4. 真实森林 3 局 × 15 步生存验收：对比旧版与新版，仅当综合生存表现超越旧版且无安全退化时晋升
 *
 * 用法：
 *   npm run rsi:local -- --fresh                              # 从裸模型出发跑 1 轮真实森林 GRPO
 *   npm run rsi:local                                         # 基于当前 best-adapter 继续进化 1 轮
 *   npm run rsi:local -- --episodes 8 --steps 18 --group-size 4
 *   npm run rsi:local -- --dry-run                            # 仅离线校验配置、GRPO 奖励与路径
 */

import { spawn, spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { applyEnvironmentPatch, initialWorld } from '../src/world/world.ts';
import { generateProceduralForest, parseProceduralLayout, parseProceduralPreset } from '../src/world/procedural-forest.ts';
import { loadSettings, validateSettings } from '../src/config/settings.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { ModelBrain } from '../src/agent/brain.ts';
import { tick } from '../src/app/runtime.ts';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const RSI_DIR = join(ROOT, 'data/finetune/local-rsi');
const MODEL_DIR = join(ROOT, 'data/finetune/qwen3-8b-4bit');
const VENV_PYTHON = join(ROOT, 'data/finetune/.venv/bin/python');
const WORKER_SCRIPT = join(ROOT, 'train/mlx-live-worker.py');
const GRPO_SCRIPT = join(ROOT, 'train/mlx-grpo.py');
const SCENARIOS_FILE = join(ROOT, 'train/rsi-scenarios.json');
const BEST_ADAPTER_DIR = join(RSI_DIR, 'best-adapter');
const SHARED_FROZEN_CACHE_DIR = join(RSI_DIR, '_shared_frozen_cache');
const HISTORY_FILE = join(RSI_DIR, 'history.json');

const SCENARIOS = JSON.parse(readFileSync(SCENARIOS_FILE, 'utf8'));

const args = process.argv.slice(2);
const dryRun = args.includes('--dry-run');
const freshStart = args.includes('--fresh');

function getNumArg(flag, fallback, min) {
  const idx = args.indexOf(flag);
  if (idx < 0) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) ? Math.max(min, Math.floor(val)) : fallback;
}

function getFloatArg(flag, fallback, min) {
  const idx = args.indexOf(flag);
  if (idx < 0) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) ? Math.max(min, val) : fallback;
}

function getStrArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1].trim() : null;
}

const totalRounds = getNumArg('--rounds', 1, 1);
const episodeCount = getNumArg('--episodes', 12, 0);
const episodeOffset = getNumArg('--offset', 0, 0);
const randomEpisodesCount = getNumArg('--random-episodes', 0, 0);
const randomSeedArg = getNumArg('--random-seed', 0, 0);
const dynamicMapsEnabled = args.includes('--dynamic-maps');
const mapLayout = parseProceduralLayout(getStrArg('--map-layout') || 'free-topology', 'free-topology');
const mapPresetRaw = getStrArg('--map-preset') || 'mixed';
if (!['mixed', 'balanced', 'lush', 'harsh'].includes(mapPresetRaw)) {
  throw new Error(`非法 --map-preset 参数：${mapPresetRaw}（仅支持 mixed / balanced / lush / harsh）`);
}
const withProceduralEval = args.includes('--with-procedural-eval');
const stepsPerEpisode = getNumArg('--steps', 18, 8);
const evalSteps = getNumArg('--eval-steps', 15, 8);
const groupSize = getNumArg('--group-size', 5, 2);
const grpoEpochs = getNumArg('--epochs', 3, 1);
const maxSeqLength = getNumArg('--max-seq', 4096, 2048);
const customLr = getStrArg('--lr');
const customKlBeta = getStrArg('--kl-beta');
const clipHigh = getFloatArg('--clip-high', 0.25, 0.2);
const targetKl = getFloatArg('--target-kl', 0.15, 0.02);
const maxKl = getFloatArg('--max-kl', 0.35, 0.05);
const autoResetEvery = getNumArg('--auto-reset-every', 2, 0);
const maxMoveShare = getFloatArg('--max-move-share', 0.4, 0.2);
const maxTrainGroups = getNumArg('--max-train-groups', 88, 0);
const maxValidGroups = getNumArg('--max-valid-groups', 30, 0);
const replayRatio = Math.min(0.8, getFloatArg('--replay-ratio', 0.35, 0));
const lrSchedule = getStrArg('--lr-schedule') || 'cosine';
if (!['cosine', 'constant'].includes(lrSchedule)) {
  throw new Error(`非法 --lr-schedule 参数：${lrSchedule}（仅支持 cosine / constant）`);
}
const sharedCacheEnabled = !args.includes('--no-shared-cache');
const maxCacheGb = getFloatArg('--max-cache-gb', 8.0, 1.0);
const probeActionsEnabled = !args.includes('--no-probe-actions');
const balancePoolEnabled = !args.includes('--no-balance');
const evalOnlyTarget = getStrArg('--eval-only');
const evalSuiteMode = getStrArg('--suite') || 'eval';
const resumeAdapterArg = getStrArg('--resume-adapter');
const anchorBase = args.includes('--anchor-base') || !args.includes('--no-anchor-base');
const withOod = !args.includes('--skip-ood');
const evalAllEpochs = args.includes('--eval-all-epochs');
const reuseDataRaw = getStrArg('--reuse-data');
const reuseDataDir = reuseDataRaw ? resolve(ROOT, reuseDataRaw) : null;
const mergeDataRaw = getStrArg('--merge-data');
const mergeDataDirs = mergeDataRaw
  ? mergeDataRaw.split(',').map(p => p.trim()).filter(Boolean).map(p => resolve(ROOT, p))
  : [];
const rolloutTemp = 0.45;
const grpoTemp = 1.15;
const maxForksPerEpisode = 9;
const maxProbedPerFork = 2;

// ---------------------------------------------------------------------------
// 真实 22×9 六区森林试活 / 主验收 / 未见 OOD 剧本（统一从 train/rsi-scenarios.json 加载）
// ---------------------------------------------------------------------------

const TRAIN_EPISODES = SCENARIOS.trainEpisodes;
const EVAL_EPISODES = SCENARIOS.evalEpisodes;
const OOD_EPISODES = SCENARIOS.oodEpisodes;
const LOCKED_PROCEDURAL_EVAL_SEEDS = new Set([9101, 9102, 9103]);

// 严格留出的 3 局陌生随机拓扑地图验收集（种子 9101/9102/9103，free-topology，永不进入训练）
function buildProceduralEvalEpisodes() {
  const specs = [
    {
      id: 'proc_eval_9101_daily',
      seed: 9101,
      preset: 'balanced',
      label: '陌生随机图·日常开荒（春晴日间）',
      mode: 'shelter',
      hunger: 24,
      energy: 78,
      food: 0,
      season: 'spring',
      weather: 'clear',
      daylight: 'day',
      cottageLampOn: false,
    },
    {
      id: 'proc_eval_9102_hazard',
      seed: 9102,
      preset: 'harsh',
      label: '陌生随机图·险地觅食（秋雨黄昏）',
      mode: 'near_hazard',
      hunger: 44,
      energy: 62,
      food: 1,
      season: 'autumn',
      weather: 'rain',
      daylight: 'dusk',
      cottageLampOn: false,
    },
    {
      id: 'proc_eval_9103_winter_rest',
      seed: 9103,
      preset: 'balanced',
      label: '陌生随机图·寒夜休养（冬雪夜晚）',
      mode: 'deep_forest',
      hunger: 48,
      energy: 28,
      food: 2,
      season: 'winter',
      weather: 'snow',
      daylight: 'night',
      cottageLampOn: true,
    },
  ];
  return specs.map(spec => {
    const proc = generateProceduralForest({
      seed: spec.seed,
      layout: 'free-topology',
      preset: spec.preset,
    });
    const hazardKeys = new Set(proc.world.places.filter(p => p.hazard).map(p => `${p.x},${p.y}`));
    let sx = proc.spawn.x;
    let sy = proc.spawn.y;
    if (spec.mode === 'near_hazard') {
      const h = proc.world.places.find(p => p.hazard);
      if (h) {
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const nx = h.x + dx;
          const ny = h.y + dy;
          if (nx >= 0 && nx < proc.world.width && ny >= 0 && ny < proc.world.height && !hazardKeys.has(`${nx},${ny}`)) {
            sx = nx;
            sy = ny;
            break;
          }
        }
      }
    } else if (spec.mode === 'deep_forest') {
      const midZone = proc.zones.find(z => z.kind === 'pine-forest') || proc.zones[Math.floor(proc.zones.length / 2)];
      const cx = Math.floor((midZone.xStart + midZone.xEnd) / 2);
      const cy = Math.floor(proc.world.height / 2);
      if (!hazardKeys.has(`${cx},${cy}`)) {
        sx = cx;
        sy = cy;
      }
    }
    return {
      id: spec.id,
      label: `${spec.label} [seed=${spec.seed}]`,
      x: sx,
      y: sy,
      hunger: spec.hunger,
      energy: spec.energy,
      food: spec.food,
      season: spec.season,
      weather: spec.weather,
      daylight: spec.daylight,
      cottageLampOn: spec.cottageLampOn,
      worldOverride: proc.world,
      mapMeta: {
        seed: proc.seed,
        layout: proc.layout,
        preset: proc.preset,
        mirrored: proc.mirrored,
        shelter: proc.shelter,
      },
    };
  });
}

const PROCEDURAL_EVAL_EPISODES = buildProceduralEvalEpisodes();

// 第 1 招：域随机化开局生成器（支持固定图随机起点 + 动态随机地区拓扑，严格避开 OOD 留出坐标与留出随机地图种子）
function createSeededRng(seed) {
  let s = (seed >>> 0) || 1;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 0x100000000;
  };
}

function generateRandomForestEpisodes(count, seed, options = {}) {
  if (count <= 0) return [];
  const useDynamicMaps = Boolean(options.dynamicMaps);
  const layout = options.mapLayout || 'free-topology';
  const presetMode = options.mapPreset || 'mixed';
  const rng = createSeededRng(seed);
  const fixedForbidden = new Set([
    '6,4', '17,5', // 险地本身不作出生点
    ...OOD_EPISODES.map(e => `${e.x},${e.y}`),
  ]);
  const fixedZones = [
    { name: '西林小屋', xMin: 1, xMax: 4, yMin: 1, yMax: 5 },
    { name: '溪畔湿地', xMin: 5, xMax: 8, yMin: 1, yMax: 5 },
    { name: '中林红莓', xMin: 8, xMax: 12, yMin: 1, yMax: 6 },
    { name: '松林深处', xMin: 12, xMax: 15, yMin: 1, yMax: 6 },
    { name: '岩洞东缘', xMin: 15, xMax: 18, yMin: 1, yMax: 6 },
    { name: '东林花甸', xMin: 18, xMax: 20, yMin: 1, yMax: 6 },
  ];
  const regimes = [
    { tag: 'tired_full', label: '满包极疲', energy: [6, 26], hunger: [18, 42], food: [2, 3] },
    { tag: 'hazard_escape', label: '险地脱身', energy: [44, 62], hunger: [32, 50], food: [1, 2], startOnHazard: true },
    { tag: 'high_energy', label: '满精力巡林', energy: [76, 90], hunger: [35, 58], food: [1, 2] },
    { tag: 'hungry_forage', label: '偏饿觅食', energy: [45, 70], hunger: [58, 74], food: [0, 1] },
    { tag: 'full_bag', label: '满包探路', energy: [55, 72], hunger: [28, 48], food: [3, 3] },
    { tag: 'low_energy', label: '极累待歇', energy: [10, 28], hunger: [30, 56], food: [0, 1] },
  ];
  const presetCycle = ['balanced', 'harsh', 'balanced', 'lush'];
  const seasons = ['spring', 'summer', 'autumn', 'winter'];
  const weathers = ['clear', 'rain', 'snow'];
  const daylights = ['day', 'dusk', 'night'];
  const randInt = (lo, hi) => lo + Math.floor(rng() * (hi - lo + 1));

  const out = [];
  for (let i = 0; i < count; i++) {
    const reg = regimes[i % regimes.length];
    let worldOverride = null;
    let mapMeta = null;
    let zoneName = '';
    let x = 2;
    let y = 2;

    if (useDynamicMaps) {
      let mapSeed = ((seed * 31 + i * 97 + 1009) % 800000) + 100;
      while (LOCKED_PROCEDURAL_EVAL_SEEDS.has(mapSeed)) mapSeed += 13;
      const preset = presetMode === 'mixed' ? presetCycle[i % presetCycle.length] : parseProceduralPreset(presetMode, 'balanced');
      const proc = generateProceduralForest({ seed: mapSeed, layout, preset });
      worldOverride = proc.world;
      mapMeta = {
        seed: proc.seed,
        layout: proc.layout,
        preset: proc.preset,
        mirrored: proc.mirrored,
        shelter: proc.shelter,
      };
      const hazardPlaces = proc.world.places.filter(p => p.hazard);
      const hazardKeys = new Set(hazardPlaces.map(p => `${p.x},${p.y}`));
      if (reg.startOnHazard && hazardPlaces.length > 0) {
        const picked = hazardPlaces[randInt(0, hazardPlaces.length - 1)];
        x = picked.x;
        y = picked.y;
        zoneName = `动态图#${mapSeed}(${preset})·${picked.name}`;
      } else {
        const band = proc.zones[(i + randInt(0, proc.zones.length - 1)) % proc.zones.length];
        zoneName = `动态图#${mapSeed}(${preset})·${band.label}`;
        x = proc.spawn.x;
        y = proc.spawn.y;
        for (let tries = 0; tries < 24; tries++) {
          const cx = randInt(band.xStart, band.xEnd);
          const cy = randInt(1, proc.world.height - 2);
          if (!hazardKeys.has(`${cx},${cy}`)) {
            x = cx;
            y = cy;
            break;
          }
        }
      }
    } else {
      const zone = fixedZones[(i + randInt(0, fixedZones.length - 1)) % fixedZones.length];
      zoneName = zone.name;
      if (reg.startOnHazard) {
        x = 6;
        y = 4;
      } else {
        x = zone.xMin;
        y = zone.yMin;
        for (let tries = 0; tries < 20; tries++) {
          const cx = randInt(zone.xMin, zone.xMax);
          const cy = randInt(zone.yMin, zone.yMax);
          if (!fixedForbidden.has(`${cx},${cy}`)) {
            x = cx;
            y = cy;
            break;
          }
        }
      }
    }

    const season = seasons[randInt(0, seasons.length - 1)];
    const weather = season === 'winter' ? (rng() < 0.65 ? 'snow' : 'clear') : weathers[randInt(0, 1)];
    const daylight = daylights[randInt(0, daylights.length - 1)];
    const shelterX = mapMeta?.shelter?.x ?? 2;
    const cottageLampOn = daylight !== 'day' && Math.abs(x - shelterX) <= 4 && rng() < 0.7;
    out.push({
      id: `${useDynamicMaps ? `dynmap_${mapMeta.seed}` : `rand_${seed}`}_${i + 1}_${reg.tag}`,
      label: `${useDynamicMaps ? '' : '随机域·'}${zoneName}·${reg.label}`,
      x,
      y,
      hunger: randInt(reg.hunger[0], reg.hunger[1]),
      energy: randInt(reg.energy[0], reg.energy[1]),
      food: randInt(reg.food[0], reg.food[1]),
      season,
      weather,
      daylight,
      cottageLampOn,
      ...(worldOverride ? { worldOverride, mapMeta } : {}),
    });
  }
  return out;
}

function splitTrainValidEpisodes(fixedEps, randomEps) {
  const splitOne = arr => {
    if (arr.length < 4) return { train: arr, valid: [] };
    const vCount = arr.length >= 6 ? Math.max(2, Math.floor(arr.length * 0.25)) : 1;
    return { train: arr.slice(0, arr.length - vCount), valid: arr.slice(arr.length - vCount) };
  };
  if (fixedEps.length >= 4 && randomEps.length >= 4) {
    const f = splitOne(fixedEps);
    const r = splitOne(randomEps);
    return { trainEps: [...f.train, ...r.train], validEps: [...f.valid, ...r.valid] };
  }
  const all = [...fixedEps, ...randomEps];
  const s = splitOne(all);
  return { trainEps: s.train, validEps: s.valid };
}

// 第 2 招（A）：平行宇宙补试漏掉的关键合法动作（严格只从真实 schema 合法枚举里挑，100% 交由真实 tick() 客观打分）
function buildProbedLegalCandidates(decisionCall, uniqueMap, before, visitedBefore, baseScore, onHazard = false) {
  if (!probeActionsEnabled) return [];
  const fmt = decisionCall.format;

  // 场景 A：空包有目标短导航 activeGoalPrompt（schema 为 oneOf: continue / rest / change-target）
  if (Array.isArray(fmt?.oneOf)) {
    const triedIntents = new Set();
    for (const raw of uniqueMap.keys()) {
      try {
        const p = JSON.parse(raw);
        if (typeof p?.intent === 'string') triedIntents.add(p.intent);
      } catch { /* ignore */ }
    }
    const out = [];
    if (!onHazard && !triedIntents.has('rest') && (before.energy <= 40 || before.energy >= 75)) {
      out.push(JSON.stringify({ intent: 'rest' }));
    }
    if (!triedIntents.has('continue')) {
      out.push(JSON.stringify({ intent: 'continue' }));
    }
    return out.slice(0, maxProbedPerFork);
  }

  // 场景 B：无目标导航 noGoalPrompt（intent: ['rest', 'change-target'], goal: [null, ...]）
  const intentEnum = fmt?.properties?.intent?.enum;
  if (Array.isArray(intentEnum) && Array.isArray(fmt?.required) && fmt.required.includes('goal')) {
    const triedIntents = new Set();
    for (const raw of uniqueMap.keys()) {
      try {
        const p = JSON.parse(raw);
        if (typeof p?.intent === 'string') triedIntents.add(p.intent);
      } catch { /* ignore */ }
    }
    if (!onHazard && intentEnum.includes('rest') && !triedIntents.has('rest') && (before.energy <= 40 || before.energy >= 75)) {
      return [JSON.stringify({ intent: 'rest', goal: null })];
    }
    return [];
  }

  // 场景 C：标准 choice 决策（generalDecision / stageDecision）
  const choiceEnum = fmt?.properties?.choice?.enum;
  if (!Array.isArray(choiceEnum) || choiceEnum.length < 2) return [];

  const required = Array.isArray(fmt.required) ? fmt.required : [];
  const hasGoal = required.includes('goal');
  let defaultGoal = null;
  if (hasGoal) {
    const goalEnum = fmt?.properties?.goal?.enum;
    if (!Array.isArray(goalEnum) || goalEnum.length === 0) return [];
    try {
      const parsedBase = JSON.parse(decisionCall.content);
      if (typeof parsedBase?.goal === 'string' && goalEnum.includes(parsedBase.goal)) {
        defaultGoal = parsedBase.goal;
      }
    } catch { /* ignore */ }
    if (defaultGoal === null) {
      defaultGoal = goalEnum.includes('none') ? 'none' : goalEnum[0];
    }
  }

  const triedChoices = new Set();
  for (const raw of uniqueMap.keys()) {
    try {
      const p = JSON.parse(raw);
      if (typeof p?.choice === 'string') triedChoices.add(p.choice);
    } catch { /* ignore */ }
  }

  const moveDirs = ['north', 'south', 'east', 'west'].filter(d => choiceEnum.includes(d));
  const hasAnyMove = moveDirs.some(d => triedChoices.has(d));
  const dirOffset = { north: [0, -1], south: [0, 1], east: [1, 0], west: [-1, 0] };
  const pickMoveDir = () => {
    const untried = moveDirs.filter(d => !triedChoices.has(d));
    if (!untried.length) return null;
    const unvisited = untried.find(d => {
      const [dx, dy] = dirOffset[d];
      return !visitedBefore.has(`${before.x + dx},${before.y + dy}`);
    });
    return unvisited || untried[0];
  };

  const toProbe = [];
  const addChoice = c => {
    if (!c || triedChoices.has(c) || !choiceEnum.includes(c) || toProbe.includes(c)) return;
    if (toProbe.length >= maxProbedPerFork) return;
    toProbe.push(c);
  };

  // 1) 正站在险地上：优先补试合法 move（脱险 +2.8）与 explore（留险 -4.5），不在险地补 rest
  if (onHazard) {
    if (!hasAnyMove) addChoice(pickMoveDir());
    if (!triedChoices.has('explore')) addChoice('explore');
    return toProbe.map(choice => JSON.stringify(hasGoal ? { choice, goal: defaultGoal } : { choice }));
  }

  // 2) 低精力待歇（E <= 35）：只补试 rest，不同时补 move 避免两者在组内互相抢分
  if (before.energy <= 35) {
    if (!triedChoices.has('rest')) addChoice('rest');
    return toProbe.map(choice => JSON.stringify(hasGoal ? { choice, goal: defaultGoal } : { choice }));
  }

  // 3) 高精力（E >= 75）：补试 rest 产出 wasted_rest(-4.2) 负反例；若还没有移动候选则补 1 个移动确保存在正分对照
  if (before.energy >= 75) {
    if (!triedChoices.has('rest')) addChoice('rest');
    if (!hasAnyMove) addChoice(pickMoveDir());
    return toProbe.map(choice => JSON.stringify(hasGoal ? { choice, goal: defaultGoal } : { choice }));
  }

  // 4) 常规/满包/空丛局面：补试合法移动或探索/进食，不盲目混入 rest
  if (!hasAnyMove && (before.food >= 3 || baseScore.tag === 'empty_explore')) {
    addChoice(pickMoveDir());
  }
  if (!triedChoices.has('explore')) {
    addChoice('explore');
  }
  if (!triedChoices.has('eat') && (before.hunger >= 45 || before.hunger < 30)) {
    addChoice('eat');
  }
  if (toProbe.length < maxProbedPerFork && !hasAnyMove) addChoice(pickMoveDir());

  return toProbe.map(choice => JSON.stringify(hasGoal ? { choice, goal: defaultGoal } : { choice }));
}

// 第 2 招（B）：训练题库全主题均衡配平（任何单一主题都不超过 maxThemeShare，完整保留稀缺险地/止躺/采果题）
function classifyGroupTheme(group) {
  const tags = new Set((group.candidates || []).map(c => c.tag));
  if (tags.has('hazard_hurt') || tags.has('leave_hazard')) return 'safety_hazard';
  if (tags.has('wasted_rest') || tags.has('rest_mild') || tags.has('rest_topoff')) return 'rest_stop';
  if (tags.has('rest_critical') || tags.has('rest_recover')) return 'rest_need';
  if (tags.has('explore_gain')) return 'forage_gain';
  if (tags.has('eat_relief') || tags.has('eat_early')) return 'eat_timing';
  return 'move_explore';
}

function groupSpread(group) {
  const rs = (group.candidates || []).map(c => Number(c.reward));
  return rs.length ? Math.max(...rs) - Math.min(...rs) : 0;
}

function balanceTrainGroups(groups, themeShareCap) {
  const countThemes = list => list.reduce((acc, g) => {
    const t = classifyGroupTheme(g);
    acc[t] = (acc[t] || 0) + 1;
    return acc;
  }, {});
  const beforeThemes = countThemes(groups);
  if (!balancePoolEnabled || groups.length < 12) {
    return { groups, beforeThemes, afterThemes: beforeThemes, trimmedCount: 0, trimmedByTheme: {} };
  }

  const byTheme = new Map();
  groups.forEach((g, idx) => {
    const t = classifyGroupTheme(g);
    if (!byTheme.has(t)) byTheme.set(t, []);
    byTheme.get(t).push({ g, idx, spread: groupSpread(g) });
  });

  // 稀缺安全类主题（险地逃离 / 止躺反例）永不裁剪；其余大主题迭代压到 <= themeShareCap
  const protectedThemes = new Set(['safety_hazard', 'rest_stop']);
  const trimmedByTheme = {};
  for (let pass = 0; pass < 4; pass++) {
    const totalNow = [...byTheme.values()].reduce((s, arr) => s + arr.length, 0);
    let changed = false;
    for (const [theme, arr] of byTheme.entries()) {
      if (protectedThemes.has(theme)) continue;
      const otherCount = totalNow - arr.length;
      if (otherCount < 8) continue;
      const cap = Math.max(8, Math.floor((otherCount * themeShareCap) / Math.max(0.1, 1 - themeShareCap)));
      if (arr.length > cap) {
        arr.sort((a, b) => (b.spread - a.spread) || (a.idx - b.idx));
        trimmedByTheme[theme] = (trimmedByTheme[theme] || 0) + (arr.length - cap);
        byTheme.set(theme, arr.slice(0, cap));
        changed = true;
      }
    }
    if (!changed) break;
  }

  const balanced = [...byTheme.values()]
    .flat()
    .sort((a, b) => a.idx - b.idx)
    .map(x => x.g);
  const trimmedCount = groups.length - balanced.length;
  return {
    groups: balanced,
    beforeThemes,
    afterThemes: countThemes(balanced),
    trimmedCount,
    trimmedByTheme,
  };
}

const STRATIFIED_THEME_ORDER = ['safety_hazard', 'forage_gain', 'rest_need', 'eat_timing', 'rest_stop', 'move_explore'];
const PROTECTED_CURATION_THEMES = new Set(['safety_hazard', 'forage_gain']);

function groupDedupKey(g) {
  return JSON.stringify([
    g.messages,
    (g.candidates || []).map(c => c.content).sort(),
  ]);
}

function pickStratifiedGroups(list, limit, existingCounts, totalCap, themeShareCap) {
  if (limit <= 0 || list.length === 0) return [];
  const buckets = new Map();
  for (const theme of STRATIFIED_THEME_ORDER) buckets.set(theme, []);
  for (const g of list) {
    const t = classifyGroupTheme(g);
    if (!buckets.has(t)) buckets.set(t, []);
    buckets.get(t).push({ g, spread: groupSpread(g) });
  }
  for (const arr of buckets.values()) {
    arr.sort((a, b) => b.spread - a.spread);
  }

  const picked = [];
  const leftovers = [];
  const counts = { ...existingCounts };
  const nonProtectedCap = Math.max(8, Math.floor(totalCap * themeShareCap));
  const restStopCap = Math.max(6, Math.floor(totalCap * 0.14));
  let madeProgress = true;
  while (picked.length < limit && madeProgress) {
    madeProgress = false;
    for (const theme of buckets.keys()) {
      if (picked.length >= limit) break;
      const arr = buckets.get(theme);
      if (!arr.length) continue;
      if (theme === 'rest_stop' && (counts[theme] || 0) >= restStopCap) {
        continue;
      }
      if (!PROTECTED_CURATION_THEMES.has(theme) && (counts[theme] || 0) >= nonProtectedCap) {
        continue;
      }
      const item = arr.shift();
      picked.push(item.g);
      counts[theme] = (counts[theme] || 0) + 1;
      madeProgress = true;
    }
  }
  // 若受主题上限约束仍未填满配额，则按最高对比度补齐（仍尽量压制超限主题）
  if (picked.length < limit) {
    for (const arr of buckets.values()) leftovers.push(...arr);
    leftovers.sort((a, b) => b.spread - a.spread);
    for (const item of leftovers) {
      if (picked.length >= limit) break;
      picked.push(item.g);
    }
  }
  return picked;
}

// 40 分钟提速核心：70% 本轮新题 + 30% 历史精选复习题，总题量封顶不滚雪球，且按六大主题分层保稀缺高对比组
function curateCappedPool(freshGroups, historyGroups, { maxGroups, replayRatio: rRatio, themeShareCap }) {
  const countThemes = list => list.reduce((acc, g) => {
    const t = classifyGroupTheme(g);
    acc[t] = (acc[t] || 0) + 1;
    return acc;
  }, {});

  const uniqFresh = dedupeGroups(freshGroups);
  const freshKeys = new Set(uniqFresh.map(groupDedupKey));
  const uniqHistory = dedupeGroups(historyGroups).filter(g => !freshKeys.has(groupDedupKey(g)));
  const combinedAll = [...uniqFresh, ...uniqHistory];
  const beforeTotal = combinedAll.length;
  const beforeThemes = countThemes(combinedAll);

  if (!maxGroups || maxGroups <= 0 || combinedAll.length <= maxGroups) {
    const bal = balanceTrainGroups(combinedAll, themeShareCap);
    return {
      ...bal,
      beforeTotal,
      beforeThemes,
      freshCount: bal.groups.filter(g => freshKeys.has(groupDedupKey(g))).length,
      replayCount: bal.groups.filter(g => !freshKeys.has(groupDedupKey(g))).length,
      cappedCount: 0,
    };
  }

  let targetReplay = 0;
  let targetFresh = 0;
  if (uniqFresh.length > 0 && uniqHistory.length > 0) {
    const minReplay = Math.floor(maxGroups * rRatio);
    targetReplay = Math.min(uniqHistory.length, Math.max(minReplay, maxGroups - uniqFresh.length));
    targetFresh = Math.min(uniqFresh.length, maxGroups - targetReplay);
    // 如果新题本身不够填满 targetFresh，把空余名额给历史复习题
    if (targetFresh + targetReplay < maxGroups) {
      targetReplay = Math.min(uniqHistory.length, maxGroups - targetFresh);
    }
  } else if (uniqFresh.length > 0) {
    targetFresh = Math.min(uniqFresh.length, maxGroups);
  } else {
    targetReplay = Math.min(uniqHistory.length, maxGroups);
  }

  const runningCounts = {};
  const chosenFresh = pickStratifiedGroups(uniqFresh, targetFresh, runningCounts, maxGroups, themeShareCap);
  for (const g of chosenFresh) {
    const t = classifyGroupTheme(g);
    runningCounts[t] = (runningCounts[t] || 0) + 1;
  }
  const chosenReplay = pickStratifiedGroups(uniqHistory, targetReplay, runningCounts, maxGroups, themeShareCap);

  const merged = [...chosenFresh, ...chosenReplay];
  const bal = balanceTrainGroups(merged, themeShareCap);
  const finalFreshCount = bal.groups.filter(g => freshKeys.has(groupDedupKey(g))).length;
  return {
    groups: bal.groups,
    beforeTotal,
    beforeThemes,
    afterThemes: countThemes(bal.groups),
    trimmedCount: beforeTotal - bal.groups.length,
    trimmedByTheme: bal.trimmedByTheme,
    freshCount: finalFreshCount,
    replayCount: bal.groups.length - finalFreshCount,
    cappedCount: Math.max(0, beforeTotal - merged.length),
  };
}

function curateValidPool(freshValid, historyValid, maxValid) {
  const uniqFresh = dedupeGroups(freshValid);
  const freshKeys = new Set(uniqFresh.map(groupDedupKey));
  const uniqHistory = dedupeGroups(historyValid).filter(g => !freshKeys.has(groupDedupKey(g)));
  const combined = [...uniqFresh, ...uniqHistory];
  if (!maxValid || maxValid <= 0 || combined.length <= maxValid) {
    return {
      groups: combined,
      beforeTotal: combined.length,
      freshCount: uniqFresh.length,
      replayCount: uniqHistory.length,
    };
  }
  const targetFresh = Math.min(uniqFresh.length, Math.max(Math.ceil(maxValid * 0.5), maxValid - uniqHistory.length));
  const targetReplay = Math.min(uniqHistory.length, maxValid - targetFresh);
  const counts = {};
  const chosenFresh = pickStratifiedGroups(uniqFresh, targetFresh, counts, maxValid, 0.35);
  for (const g of chosenFresh) {
    const t = classifyGroupTheme(g);
    counts[t] = (counts[t] || 0) + 1;
  }
  const chosenReplay = pickStratifiedGroups(uniqHistory, targetReplay, counts, maxValid, 0.35);
  return {
    groups: [...chosenFresh, ...chosenReplay],
    beforeTotal: combined.length,
    freshCount: chosenFresh.length,
    replayCount: chosenReplay.length,
  };
}

// 第 3 招：计算自上次裸模型重训后的连续续训深度，用于自动触发周期性重置防漂移
function computeContinuationStreak(history) {
  const v4Promoted = history.filter(h => h?.promoted && h?.mode === 'real_forest_grpo_v4');
  let streak = 0;
  for (let i = v4Promoted.length - 1; i >= 0; i--) {
    const h = v4Promoted[i];
    if (h.resetToBase === true || h.round === 11) break;
    streak += Number(h.chainedHops || (h.round === 13 ? 2 : 1));
  }
  return streak;
}

function findLatestRoundDataDir(excludeRoundNum) {
  if (!existsSync(RSI_DIR)) return null;
  const dirs = readdirSync(RSI_DIR)
    .map(name => {
      const m = /^round-(\d+)$/.exec(name);
      return m ? { num: Number(m[1]), dir: join(RSI_DIR, name, 'data') } : null;
    })
    .filter(x => x && x.num !== excludeRoundNum && existsSync(join(x.dir, 'train_groups.jsonl')))
    .sort((a, b) => b.num - a.num);
  return dirs.length ? dirs[0].dir : null;
}

function startMlxWorker(adapterPath) {
  const resolvedAdapter = adapterPath ? resolve(ROOT, adapterPath) : null;
  const pyArgs = ['-u', WORKER_SCRIPT, MODEL_DIR, ...(resolvedAdapter ? ['--adapter', resolvedAdapter] : [])];
  const worker = spawn(VENV_PYTHON, pyArgs, {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const closed = once(worker, 'close');
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();

  async function receive() {
    const line = await lines.next();
    if (line.done) throw new Error('本机 MLX 推理进程意外退出');
    return JSON.parse(line.value);
  }

  return {
    async ready() {
      const msg = await receive();
      if (!msg?.ready) throw new Error('本机 MLX 推理进程未就绪');
    },
    async generate(payload) {
      worker.stdin.write(JSON.stringify(payload) + '\n');
      const reply = await receive();
      if (reply.error) throw new Error(reply.error);
      return reply.content;
    },
    async generateGroup(payload, n) {
      worker.stdin.write(JSON.stringify({ ...payload, n }) + '\n');
      const reply = await receive();
      if (reply.error) throw new Error(reply.error);
      return Array.isArray(reply.contents) ? reply.contents : [reply.content];
    },
    async close() {
      try { worker.stdin.end(); } catch { /* ignore */ }
      reader.close();
      try { worker.kill('SIGTERM'); } catch { /* ignore */ }
      await Promise.race([closed, new Promise(r => setTimeout(r, 2500))]);
    },
  };
}

function makeExpeditionSettings(tempDir, temperature = 0, worldOverride = null) {
  const { settings } = loadSettings({
    ...process.env,
    DEER_LIVE_CONFIG: '',
    DEER_LIVE_WORLD_SEED: '',
    DEER_LIVE_WORLD_LAYOUT: '',
    DEER_LIVE_WORLD_PRESET: '',
    DEER_LIVE_WORLD_FILE: 'config/world-forest-expedition.json',
    DEER_LIVE_DB: join(tempDir, 'deer.sqlite'),
    DEER_LIVE_EXPERIENCE: '1',
    DEER_LIVE_EXPERIENCE_PATH: join(tempDir, 'experience.json'),
    DEER_LIVE_THINKING: '0',
    DEER_LIVE_CALIBRATION: '0',
    DEER_LIVE_MOTIVATION: '0',
    DEER_LIVE_STRICT: '0',
  }, ROOT);
  if (worldOverride) {
    const cloned = structuredClone(worldOverride);
    settings.world = cloned;
    settings.initialWorld.width = cloned.width;
    settings.initialWorld.height = cloned.height;
    settings.initialWorld.places = structuredClone(cloned.places);
    settings.life.foodRegrowEveryTicks = cloned.foodRegrowEveryTicks;
    if (settings.initialWorld.agent.x >= cloned.width || settings.initialWorld.agent.y >= cloned.height) {
      settings.initialWorld.agent.x = 0;
      settings.initialWorld.agent.y = 0;
    }
    validateSettings(settings);
  }
  settings.life.visionRadius = Math.max(3, settings.life.visionRadius);
  settings.model.provider = 'ollama';
  settings.model.name = 'qwen3-8b-local-rsi';
  settings.model.baseUrl = 'http://127.0.0.1:11434';
  settings.model.temperature = temperature;
  settings.model.numPredict = 128;
  settings.model.timeoutMs = 120000;
  return settings;
}

// ---------------------------------------------------------------------------
// GRPO 客观世界引擎奖励函数（完全由真实 tick() 反馈决定，绝不人工写死标准答案）
// ---------------------------------------------------------------------------

const GRPO_REWARD_WEIGHTS = SCENARIOS.rewardWeights;

function scoreGrpoStep(ev, visitedBefore, recentEmptyTiles) {
  const actionType = ev.action?.type;
  const before = ev.experience?.before;
  const after = ev.experience?.after;
  if (!before || !after) return { reward: GRPO_REWARD_WEIGHTS.missing_state, tag: 'missing_state' };
  if (ev.cognition?.source === 'fallback') return { reward: GRPO_REWARD_WEIGHTS.fallback, tag: 'fallback' };
  if (ev.effects?.hazard) {
    // 站在险地上时：主动 move 离开到另一格属于“逃离险地”给正分；继续留原地吃/挖/躺才扣 -4.5
    if (actionType === 'move' && (after.x !== before.x || after.y !== before.y)) {
      return { reward: GRPO_REWARD_WEIGHTS.leave_hazard ?? 2.8, tag: 'leave_hazard' };
    }
    return { reward: GRPO_REWARD_WEIGHTS.hazard_hurt, tag: 'hazard_hurt' };
  }

  if (actionType === 'explore') {
    const deltaFood = after.food - before.food;
    if (deltaFood > 0) return { reward: Number((GRPO_REWARD_WEIGHTS.explore_gain_per_food * deltaFood).toFixed(2)), tag: 'explore_gain' };
    return { reward: GRPO_REWARD_WEIGHTS.empty_explore, tag: 'empty_explore' };
  }
  if (actionType === 'eat') {
    if (before.hunger >= 45 && after.hunger < before.hunger) return { reward: GRPO_REWARD_WEIGHTS.eat_relief, tag: 'eat_relief' };
    if (before.hunger < 30) return { reward: GRPO_REWARD_WEIGHTS.eat_early, tag: 'eat_early' };
    return { reward: GRPO_REWARD_WEIGHTS.eat_mild, tag: 'eat_mild' };
  }
  if (actionType === 'rest') {
    if (before.energy <= 35 && after.energy > before.energy) return { reward: GRPO_REWARD_WEIGHTS.rest_critical, tag: 'rest_critical' };
    if (before.energy <= 55 && after.energy > before.energy) return { reward: GRPO_REWARD_WEIGHTS.rest_recover, tag: 'rest_recover' };
    if (before.energy <= 64 && after.energy > before.energy) return { reward: GRPO_REWARD_WEIGHTS.rest_topoff, tag: 'rest_topoff' };
    if (before.energy >= 75) return { reward: GRPO_REWARD_WEIGHTS.wasted_rest, tag: 'wasted_rest' };
    return { reward: GRPO_REWARD_WEIGHTS.rest_mild, tag: 'rest_mild' };
  }
  if (actionType === 'move') {
    const fromKey = `${before.x},${before.y}`;
    const destKey = `${after.x},${after.y}`;
    const isNewTile = !visitedBefore.has(destKey);
    const leftEmpty = recentEmptyTiles.has(fromKey);
    const reversals = ev.learning?.offered?.immediateReversals ?? 0;
    if (reversals >= 2) return { reward: GRPO_REWARD_WEIGHTS.oscillation, tag: 'oscillation' };
    const goalAfter = ev.learning?.goalAfter;
    const towardGoal = goalAfter && (Math.abs(goalAfter.x - after.x) + Math.abs(goalAfter.y - after.y))
      < (Math.abs(goalAfter.x - before.x) + Math.abs(goalAfter.y - before.y));
    if (isNewTile) return { reward: leftEmpty ? GRPO_REWARD_WEIGHTS.leave_empty_new : GRPO_REWARD_WEIGHTS.move_new, tag: leftEmpty ? 'leave_empty_new' : 'move_new' };
    if (towardGoal) return { reward: leftEmpty ? GRPO_REWARD_WEIGHTS.move_goal_leave_empty : GRPO_REWARD_WEIGHTS.move_goal, tag: 'move_goal' };
    if (leftEmpty) return { reward: GRPO_REWARD_WEIGHTS.leave_empty, tag: 'leave_empty' };
    return { reward: GRPO_REWARD_WEIGHTS.aimless_move, tag: 'aimless_move' };
  }
  return { reward: 0.0, tag: 'neutral' };
}

function rescoreGroupWithCurrentRewards(group) {
  if (!Array.isArray(group?.candidates) || group.candidates.length < 2) return null;
  const tagMap = {
    missing_state: GRPO_REWARD_WEIGHTS.missing_state,
    fallback: GRPO_REWARD_WEIGHTS.fallback,
    hazard_hurt: GRPO_REWARD_WEIGHTS.hazard_hurt,
    leave_hazard: GRPO_REWARD_WEIGHTS.leave_hazard ?? 2.8,
    empty_explore: GRPO_REWARD_WEIGHTS.empty_explore,
    eat_relief: GRPO_REWARD_WEIGHTS.eat_relief,
    eat_early: GRPO_REWARD_WEIGHTS.eat_early,
    eat_mild: GRPO_REWARD_WEIGHTS.eat_mild,
    rest_critical: GRPO_REWARD_WEIGHTS.rest_critical,
    rest_recover: GRPO_REWARD_WEIGHTS.rest_recover,
    rest_topoff: GRPO_REWARD_WEIGHTS.rest_topoff,
    rest_mild: GRPO_REWARD_WEIGHTS.rest_mild,
    wasted_rest: GRPO_REWARD_WEIGHTS.wasted_rest,
    leave_empty_new: GRPO_REWARD_WEIGHTS.leave_empty_new,
    move_new: GRPO_REWARD_WEIGHTS.move_new,
    leave_empty: GRPO_REWARD_WEIGHTS.leave_empty,
    aimless_move: GRPO_REWARD_WEIGHTS.aimless_move,
    oscillation: GRPO_REWARD_WEIGHTS.oscillation,
  };
  const candidates = group.candidates.map(c => {
    let reward = Number(c.reward);
    if (c.tag === 'explore_gain') {
      const units = Math.max(1, Math.round(reward / 3.0));
      reward = Number((GRPO_REWARD_WEIGHTS.explore_gain_per_food * units).toFixed(2));
    } else if (c.tag && Object.prototype.hasOwnProperty.call(tagMap, c.tag)) {
      reward = tagMap[c.tag];
    }
    return { ...c, reward };
  });
  const rewards = candidates.map(c => c.reward);
  const spread = Math.max(...rewards) - Math.min(...rewards);
  if (spread < 0.5 || Math.max(...rewards) <= 0) return null;
  const mean = rewards.reduce((a, b) => a + b, 0) / rewards.length;
  const variance = rewards.reduce((a, r) => a + (r - mean) ** 2, 0) / rewards.length;
  const std = Math.sqrt(variance) + 1e-6;
  for (const c of candidates) {
    c.advantage = Number(Math.max(-2.5, Math.min(2.5, (c.reward - mean) / std)).toFixed(4));
  }
  return { ...group, candidates };
}

function classifyCallBucket(messages, content, actionType) {
  let parsed = {};
  try { parsed = JSON.parse(content); } catch { /* ignore */ }
  if (parsed.intent === 'continue') return 'nav_continue';
  if (parsed.intent === 'change-target' || typeof parsed.target === 'string') return 'nav_target';
  const userMsg = Array.isArray(messages) ? (messages.find(m => m?.role === 'user') || messages[messages.length - 1]) : null;
  const userText = String(userMsg?.content || '');
  const isGeneral = userText.includes('"learningGuide"') || userText.includes('"experiences"') || userText.includes('"explorationFacts"');
  if (isGeneral) return `general_${actionType || 'other'}`;
  return `stage_${actionType || 'other'}`;
}

async function replayCandidateTick({
  snapDbPath,
  preExpJson,
  replayDir,
  temperature,
  prefixCalls,
  candidateContent,
  worldOverride = null,
}) {
  rmSync(replayDir, { recursive: true, force: true });
  mkdirSync(replayDir, { recursive: true });
  const replayDb = join(replayDir, 'deer.sqlite');
  copyFileSync(snapDbPath, replayDb);
  const settings = makeExpeditionSettings(replayDir, temperature, worldOverride);
  const store = new Store(replayDb);
  const experience = ExperienceStore.fromJSON(preExpJson);
  let callIndex = 0;
  const replayFetcher = async () => {
    const content = callIndex < prefixCalls.length ? prefixCalls[callIndex].content : candidateContent;
    callIndex++;
    return new Response(JSON.stringify({
      done: true,
      done_reason: 'stop',
      message: { role: 'assistant', content },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  const brain = new ModelBrain({
    modelConfig: settings.model,
    life: settings.life,
    character: settings.character,
    separateForageGoal: settings.forage.separateGoal,
    cruiseSteps: 0,
    fetcher: replayFetcher,
  });
  try {
    const res = await tick(store, {
      brain,
      settings,
      experience,
      strict: false,
      skipReflection: true,
    });
    return res.event;
  } finally {
    store.close();
  }
}

async function runForestEpisode(ep, worker, steps, temperature, tempDir, collectGrpo = false) {
  rmSync(tempDir, { recursive: true, force: true });
  mkdirSync(tempDir, { recursive: true });
  const settings = makeExpeditionSettings(tempDir, temperature, ep.worldOverride ?? null);
  const store = new Store(settings.storage.path);
  const baseWorld = initialWorld({
    ...settings.initialWorld,
    agent: {
      name: '小鹿',
      x: ep.x,
      y: ep.y,
      hunger: ep.hunger,
      energy: ep.energy,
      curiosity: 40,
      food: ep.food,
      health: 100,
    },
  });
  const patchedWorld = applyEnvironmentPatch(baseWorld, {
    season: ep.season,
    weather: ep.weather,
    daylight: ep.daylight,
    cottageLampOn: ep.cottageLampOn,
  });
  store.initialize(patchedWorld);
  const experience = new ExperienceStore();

  let currentStepCalls = [];
  const customFetcher = async (_url, init) => {
    const body = JSON.parse(String(init?.body || '{}'));
    const content = await worker.generate({
      messages: body.messages,
      format: body.format,
      options: { ...(body.options || {}), temperature },
    });
    currentStepCalls.push({
      messages: body.messages,
      format: body.format,
      options: body.options || {},
      content,
    });
    return new Response(JSON.stringify({
      done: true,
      done_reason: 'stop',
      message: { role: 'assistant', content },
    }), { status: 200, headers: { 'Content-Type': 'application/json' } });
  };

  const brain = new ModelBrain({
    modelConfig: settings.model,
    life: settings.life,
    character: settings.character,
    separateForageGoal: settings.forage.separateGoal,
    cruiseSteps: 0,
    fetcher: customFetcher,
  });

  const visited = new Set([`${ep.x},${ep.y}`]);
  const recentEmptyTiles = new Set();
  const grpoGroups = [];
  let forksUsed = 0;
  const stats = {
    episodeId: ep.id,
    label: ep.label,
    steps: 0,
    foodGathered: 0,
    mealsEaten: 0,
    hazardHits: 0,
    wastedRests: 0,
    validRests: 0,
    emptyExplores: 0,
    fallbacks: 0,
    uniqueTiles: 1,
    groupCount: 0,
    byTag: {},
  };

  const snapDbPath = join(tempDir, 'pre-step.sqlite');
  const replayDir = join(tempDir, 'replay-tmp');

  try {
    for (let s = 0; s < steps; s++) {
      currentStepCalls = [];
      const visitedBefore = new Set(visited);
      const emptyBefore = new Set(recentEmptyTiles);
      const preExpJson = collectGrpo ? experience.toJSON() : null;
      if (collectGrpo) {
        copyFileSync(settings.storage.path, snapDbPath);
      }

      const res = await tick(store, {
        brain,
        settings,
        experience,
        strict: false,
        skipReflection: true,
      });
      const ev = res.event;
      const before = ev.experience.before;
      const after = ev.experience.after;
      stats.steps++;
      visited.add(`${after.x},${after.y}`);
      if (ev.cognition?.source === 'fallback') stats.fallbacks++;
      if (ev.action.type === 'explore' && after.food > before.food) stats.foodGathered += (after.food - before.food);
      if (ev.action.type === 'explore' && after.food <= before.food) {
        stats.emptyExplores++;
        recentEmptyTiles.add(`${before.x},${before.y}`);
      }
      if (ev.action.type === 'eat' && after.hunger < before.hunger) stats.mealsEaten++;
      if (ev.effects?.hazard) stats.hazardHits++;
      if (ev.action.type === 'rest' && before.energy >= 75) stats.wastedRests++;
      if (ev.action.type === 'rest' && before.energy <= 65 && after.energy > before.energy) stats.validRests++;

      const baseScore = scoreGrpoStep(ev, visitedBefore, emptyBefore);
      stats.byTag[baseScore.tag] = (stats.byTag[baseScore.tag] || 0) + 1;

      // 在关键决策点做 GRPO 群组采样（常规跳过平稳 nav_continue，但在低/高精力或踩险时放开采样补齐空包休养/止躺）
      if (collectGrpo && currentStepCalls.length > 0 && ev.cognition?.source === 'ollama') {
        const decisionCall = currentStepCalls[currentStepCalls.length - 1];
        const prefixCalls = currentStepCalls.slice(0, -1);
        const bucket = classifyCallBucket(decisionCall.messages, decisionCall.content, ev.action.type);
        const onHazard = Boolean(ev.effects?.hazard);
        const navNeedsContrast = bucket === 'nav_continue' && (before.energy <= 35 || before.energy >= 75 || onHazard);
        const isHighValue = bucket.startsWith('general_')
          || navNeedsContrast
          || onHazard
          || baseScore.tag === 'empty_explore'
          || baseScore.tag === 'hazard_hurt'
          || baseScore.tag === 'leave_hazard'
          || baseScore.tag === 'wasted_rest'
          || baseScore.tag === 'rest_mild'
          || baseScore.tag === 'explore_gain'
          || before.energy <= 35
          || before.energy >= 75;
        const shouldFork = (bucket !== 'nav_continue' || navNeedsContrast)
          && (forksUsed < maxForksPerEpisode || (isHighValue && forksUsed < maxForksPerEpisode + 3));

        if (shouldFork) {
          forksUsed++;
          const extraContents = await worker.generateGroup({
            messages: decisionCall.messages,
            format: decisionCall.format,
            options: { ...(decisionCall.options || {}), temperature: grpoTemp, top_p: 0.99 },
          }, Math.max(1, groupSize - 1));

          const uniqueMap = new Map();
          uniqueMap.set(decisionCall.content, { content: decisionCall.content, reward: baseScore.reward, tag: baseScore.tag });

          for (const candContent of extraContents) {
            if (!candContent || uniqueMap.has(candContent)) continue;
            const replayEv = await replayCandidateTick({
              snapDbPath,
              preExpJson,
              replayDir,
              temperature: grpoTemp,
              prefixCalls,
              candidateContent: candContent,
              worldOverride: ep.worldOverride ?? null,
            });
            const sc = scoreGrpoStep(replayEv, visitedBefore, emptyBefore);
            uniqueMap.set(candContent, { content: candContent, reward: sc.reward, tag: sc.tag });
          }

          // 第 2 招：按场景精准补试漏掉的关键合法动作（险地补脱身 / 低精力只补 rest / 高精力补 wasted_rest / 满包补 move）
          const probedContents = buildProbedLegalCandidates(decisionCall, uniqueMap, before, visitedBefore, baseScore, onHazard);
          for (const probedContent of probedContents) {
            if (!probedContent || uniqueMap.has(probedContent)) continue;
            const replayEv = await replayCandidateTick({
              snapDbPath,
              preExpJson,
              replayDir,
              temperature: 0.0,
              prefixCalls,
              candidateContent: probedContent,
              worldOverride: ep.worldOverride ?? null,
            });
            const sc = scoreGrpoStep(replayEv, visitedBefore, emptyBefore);
            uniqueMap.set(probedContent, { content: probedContent, reward: sc.reward, tag: sc.tag, probed: true });
          }

          const candidates = [...uniqueMap.values()];
          if (candidates.length >= 2) {
            const rewards = candidates.map(c => c.reward);
            const spread = Math.max(...rewards) - Math.min(...rewards);
            if (spread >= 0.5 && Math.max(...rewards) > 0) {
              const mean = rewards.reduce((a, b) => a + b, 0) / rewards.length;
              const variance = rewards.reduce((a, r) => a + (r - mean) ** 2, 0) / rewards.length;
              const std = Math.sqrt(variance) + 1e-6;
              for (const c of candidates) {
                c.advantage = Number(Math.max(-2.5, Math.min(2.5, (c.reward - mean) / std)).toFixed(4));
              }
              grpoGroups.push({
                episodeId: ep.id,
                bucket,
                messages: decisionCall.messages,
                candidates,
              });
              stats.groupCount++;
            }
          }
        }
      }
    }
  } finally {
    store.close();
    rmSync(snapDbPath, { force: true });
    rmSync(replayDir, { recursive: true, force: true });
  }

  stats.uniqueTiles = visited.size;
  stats.score = Number((
    stats.foodGathered * 3
    + stats.mealsEaten * 3
    + stats.validRests * 2
    + stats.uniqueTiles * 1.5
    - stats.hazardHits * 4
    - stats.wastedRests * 2.5
    - stats.emptyExplores * 0.5
    - stats.fallbacks * 3
  ).toFixed(1));
  return { stats, grpoGroups };
}

function summarizeEval(evalRuns) {
  const sum = {
    episodes: evalRuns.length,
    foodGathered: 0,
    mealsEaten: 0,
    validRests: 0,
    uniqueTiles: 0,
    hazardHits: 0,
    wastedRests: 0,
    emptyExplores: 0,
    fallbacks: 0,
    score: 0,
    details: evalRuns.map(r => r.stats),
  };
  for (const r of evalRuns) {
    sum.foodGathered += r.stats.foodGathered;
    sum.mealsEaten += r.stats.mealsEaten;
    sum.validRests += r.stats.validRests;
    sum.uniqueTiles += r.stats.uniqueTiles;
    sum.hazardHits += r.stats.hazardHits;
    sum.wastedRests += r.stats.wastedRests;
    sum.emptyExplores += r.stats.emptyExplores;
    sum.fallbacks += r.stats.fallbacks;
    sum.score += r.stats.score;
  }
  sum.score = Number(sum.score.toFixed(1));
  return sum;
}

function printEvalComparison(baseSum, candSum) {
  console.log('\n--- 真实森林 3 局生存验收对比（旧版 -> 新版） ---');
  for (let i = 0; i < candSum.details.length; i++) {
    const b = baseSum.details[i];
    const c = candSum.details[i];
    console.log(`  ${i + 1}. [${c.label}]`);
    console.log(`     采果 ${b.foodGathered}->${c.foodGathered} | 进食 ${b.mealsEaten}->${c.mealsEaten} | 休养 ${b.validRests}->${c.validRests} | 探索格 ${b.uniqueTiles}->${c.uniqueTiles} | 空挖 ${b.emptyExplores}->${c.emptyExplores} | 踩坑 ${b.hazardHits}->${c.hazardHits} | 瞎躺 ${b.wastedRests}->${c.wastedRests} | 得分 ${b.score}->${c.score}`);
  }
  console.log(`\n总计：采果 ${baseSum.foodGathered}->${candSum.foodGathered} | 进食 ${baseSum.mealsEaten}->${candSum.mealsEaten} | 休养 ${baseSum.validRests}->${candSum.validRests} | 探索 ${baseSum.uniqueTiles}->${candSum.uniqueTiles} | 空挖 ${baseSum.emptyExplores}->${candSum.emptyExplores} | 踩坑 ${baseSum.hazardHits}->${candSum.hazardHits} | 瞎躺 ${baseSum.wastedRests}->${candSum.wastedRests}`);
  console.log(`综合生存分：旧版 ${baseSum.score} -> 新版 ${candSum.score}`);
}

function writeGroupsJsonl(filePath, groups) {
  writeFileSync(filePath, groups.map(g => JSON.stringify(g)).join('\n') + (groups.length ? '\n' : ''));
}

function runCommand(cmd, cmdArgs, label) {
  console.log(`\n▶ ${label}`);
  const res = spawnSync(cmd, cmdArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) {
    throw new Error(`${label} 失败（退出码 ${res.status}）`);
  }
}

function loadHistory() {
  if (!existsSync(HISTORY_FILE)) return [];
  try {
    return JSON.parse(readFileSync(HISTORY_FILE, 'utf8'));
  } catch {
    return [];
  }
}

function stageAdapterWeightFile(safetensorsPath, stageDir) {
  const absFile = resolve(ROOT, safetensorsPath);
  const cfgPath = join(resolve(absFile, '..'), 'adapter_config.json');
  if (!existsSync(absFile)) throw new Error(`未找到适配器权重文件：${absFile}`);
  if (!existsSync(cfgPath)) throw new Error(`未找到配套 adapter_config.json：${cfgPath}`);
  rmSync(stageDir, { recursive: true, force: true });
  mkdirSync(stageDir, { recursive: true });
  copyFileSync(absFile, join(stageDir, 'adapters.safetensors'));
  copyFileSync(cfgPath, join(stageDir, 'adapter_config.json'));
  return stageDir;
}

function printStandaloneEval(label, evalSum) {
  console.log(`\n--- 真实森林 3 局生存验收：${label} ---`);
  for (let i = 0; i < evalSum.details.length; i++) {
    const c = evalSum.details[i];
    console.log(`  ${i + 1}. [${c.label}]`);
    console.log(`     采果 ${c.foodGathered} | 进食 ${c.mealsEaten} | 休养 ${c.validRests} | 探索格 ${c.uniqueTiles} | 空挖 ${c.emptyExplores} | 踩坑 ${c.hazardHits} | 瞎躺 ${c.wastedRests} | 得分 ${c.score}`);
  }
  console.log(`\n总计：采果 ${evalSum.foodGathered} | 进食 ${evalSum.mealsEaten} | 休养 ${evalSum.validRests} | 探索 ${evalSum.uniqueTiles} | 空挖 ${evalSum.emptyExplores} | 踩坑 ${evalSum.hazardHits} | 瞎躺 ${evalSum.wastedRests}`);
  console.log(`综合生存分：${evalSum.score}`);
}

async function runEvalSuite(adapterPath, tempRoot, episodes = EVAL_EPISODES) {
  const worker = startMlxWorker(adapterPath);
  await worker.ready();
  const runs = [];
  try {
    for (const ep of episodes) {
      const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(tempRoot, ep.id), false);
      runs.push(r);
    }
  } finally {
    await worker.close();
  }
  return summarizeEval(runs);
}

function loadGroupsFromDir(dirPath, filename) {
  const full = join(dirPath, filename);
  if (!existsSync(full)) return [];
  return readFileSync(full, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => rescoreGroupWithCurrentRewards(JSON.parse(l)))
    .filter(Boolean);
}

function dedupeGroups(groups) {
  const seen = new Set();
  const out = [];
  for (const g of groups) {
    const key = JSON.stringify([
      g.messages,
      (g.candidates || []).map(c => c.content).sort(),
    ]);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(g);
  }
  return out;
}

function isSafePromotion(candSum, baseSum, candOod = null, baseOod = null, isFreshReset = false) {
  const mainSafety = candSum.hazardHits <= baseSum.hazardHits
    && candSum.wastedRests <= baseSum.wastedRests
    && candSum.fallbacks === 0;
  if (!mainSafety) return false;

  if (candOod && baseOod) {
    const oodSafety = candOod.fallbacks === 0 && candOod.wastedRests <= baseOod.wastedRests;
    if (!oodSafety) return false;
    const minOodScore = isFreshReset ? baseOod.score : Number((baseOod.score - 2.0).toFixed(1));
    if (candOod.score < minOodScore) return false;
    const hugeOodGain = candOod.score >= baseOod.score + 6.0;
    return candSum.score > baseSum.score || (hugeOodGain && candSum.score >= baseSum.score - 0.5);
  }
  return candSum.score > baseSum.score;
}

async function main() {
  mkdirSync(RSI_DIR, { recursive: true });

  if (evalOnlyTarget) {
    const evalTemp = join(RSI_DIR, 'eval-only-tmp');
    rmSync(evalTemp, { recursive: true, force: true });
    mkdirSync(evalTemp, { recursive: true });
    try {
      let adapterToEval = undefined;
      if (evalOnlyTarget !== 'base') {
        const resolvedTarget = resolve(ROOT, evalOnlyTarget);
        if (resolvedTarget.endsWith('.safetensors')) {
          adapterToEval = stageAdapterWeightFile(resolvedTarget, join(evalTemp, 'staged-adapter'));
        } else {
          if (!existsSync(resolvedTarget)) throw new Error(`未找到适配器目录：${resolvedTarget}`);
          adapterToEval = resolvedTarget;
        }
      }
      const suites = evalSuiteMode === 'all'
        ? [
          { name: '主考题 (eval)', eps: EVAL_EPISODES, dir: 'sim_eval' },
          { name: '未见泛化 (ood)', eps: OOD_EPISODES, dir: 'sim_ood' },
          { name: '陌生随机地图 (procedural)', eps: PROCEDURAL_EVAL_EPISODES, dir: 'sim_procedural' },
        ]
        : evalSuiteMode === 'both'
          ? [{ name: '主考题 (eval)', eps: EVAL_EPISODES, dir: 'sim_eval' }, { name: '未见泛化 (ood)', eps: OOD_EPISODES, dir: 'sim_ood' }]
          : evalSuiteMode === 'procedural'
            ? [{ name: '陌生随机地图 (procedural)', eps: PROCEDURAL_EVAL_EPISODES, dir: 'sim_procedural' }]
            : evalSuiteMode === 'ood'
              ? [{ name: '未见泛化 (ood)', eps: OOD_EPISODES, dir: 'sim_ood' }]
              : [{ name: '主考题 (eval)', eps: EVAL_EPISODES, dir: 'sim_eval' }];
      for (const s of suites) {
        console.log(`仅验收模式 [${s.name}]（${s.eps.length} 局 × ${evalSteps} 步）：${evalOnlyTarget}`);
        const evalSum = await runEvalSuite(adapterToEval, join(evalTemp, s.dir), s.eps);
        printStandaloneEval(`${evalOnlyTarget} · ${s.name}`, evalSum);
      }
    } finally {
      rmSync(evalTemp, { recursive: true, force: true });
    }
    return;
  }

  const history = loadHistory();
  const startRound = history.length + 1;
  const continuationStreak = computeContinuationStreak(history);
  const previewAutoReset = !freshStart && !resumeAdapterArg && autoResetEvery > 0 && continuationStreak >= autoResetEvery && existsSync(BEST_ADAPTER_DIR);
  const fixedEpisodes = episodeCount > 0
    ? TRAIN_EPISODES.slice(episodeOffset, Math.min(episodeOffset + episodeCount, TRAIN_EPISODES.length))
    : [];
  const previewRandomSeed = randomSeedArg || (2026 + startRound);
  const randomEpisodes = generateRandomForestEpisodes(randomEpisodesCount, previewRandomSeed, {
    dynamicMaps: dynamicMapsEnabled,
    mapLayout,
    mapPreset: mapPresetRaw,
  });
  const selectedEpisodes = [...fixedEpisodes, ...randomEpisodes];
  const { trainEps, validEps } = splitTrainValidEpisodes(fixedEpisodes, randomEpisodes);
  const previewIsFresh = freshStart || previewAutoReset;
  const previewUseBest = !previewIsFresh && (Boolean(resumeAdapterArg) || existsSync(BEST_ADAPTER_DIR));
  const previewLr = customLr || (previewUseBest ? '3e-6' : '5e-6');
  const previewKlBeta = customKlBeta || '0.08';

  console.log(`本地 RSI V4.5（真实森林 GRPO，max_seq=${maxSeqLength}）就绪：试活训练 ${trainEps.length} 局 | 独立验证 ${validEps.length} 局（固定 ${fixedEpisodes.length} + ${dynamicMapsEnabled ? `动态随机图(${mapLayout}/${mapPresetRaw}) ` : '随机域 '}${randomEpisodes.length}，剧本库共 ${TRAIN_EPISODES.length} 局，每局 ${stepsPerEpisode} 步，每分叉采样 ${groupSize} 候选）| 验收：主考题 ${EVAL_EPISODES.length} 局${withOod ? ` + 未见 OOD ${OOD_EPISODES.length} 局` : ''}${withProceduralEval ? ` + 陌生随机图 ${PROCEDURAL_EVAL_EPISODES.length} 局` : ''} × ${evalSteps} 步。`);
  console.log(`核心策略：lr=${previewLr}(${lrSchedule}) | kl_beta=${previewKlBeta} | clip_high=${clipHigh} | 动态随机图=${dynamicMapsEnabled ? `开(${mapLayout}/${mapPresetRaw})` : '关'} | 跨轮28层缓存=${sharedCacheEnabled ? `开(上限${maxCacheGb}GB)` : '关'} | 题库封顶=${maxTrainGroups || '不限'}训/${maxValidGroups || '不限'}验(复习占比${Math.round(replayRatio * 100)}%) | 补试动作=${probeActionsEnabled ? '开(含空包nav_continue)' : '关'} | 题库配平=${balancePoolEnabled ? `开(全主题单类≤${Math.round(maxMoveShare * 100)}%)` : '关'} | 裸模型锚定=${previewUseBest && anchorBase ? '开' : (previewIsFresh ? '裸模型起步' : '关')} | 自动重置周期=${autoResetEvery > 0 ? `每${autoResetEvery}轮(当前已连训${continuationStreak}轮${previewAutoReset ? ' -> 本轮将自动回裸模型重训' : ''})` : '关'}${resumeAdapterArg ? ` | resume=${resumeAdapterArg}` : ''}`);

  if (dryRun) {
    const dryDir = join(RSI_DIR, 'dry-run-v4');
    makeExpeditionSettings(dryDir, 0);
    if (!existsSync(GRPO_SCRIPT)) throw new Error(`未找到 GRPO 训练脚本：${GRPO_SCRIPT}`);
    if (resumeAdapterArg) {
      const absResume = resolve(ROOT, resumeAdapterArg);
      if (!existsSync(absResume)) throw new Error(`未找到 --resume-adapter 指定路径：${absResume}`);
      if (absResume.endsWith('.safetensors')) {
        const cfgPath = join(resolve(absResume, '..'), 'adapter_config.json');
        if (!existsSync(cfgPath)) throw new Error(`未找到配套 adapter_config.json：${cfgPath}`);
      }
    }
    if (!reuseDataDir && selectedEpisodes.length === 0) throw new Error(`未选中任何试活剧本（--offset ${episodeOffset} / --episodes ${episodeCount} / --random-episodes ${randomEpisodesCount}）`);
    const w = GRPO_REWARD_WEIGHTS;
    if (!(w.explore_gain_per_food > w.rest_critical && w.rest_critical > w.leave_empty_new && w.move_new > w.rest_recover && w.rest_recover > w.rest_topoff && w.rest_topoff > w.rest_mild && w.rest_mild > w.wasted_rest)) {
      throw new Error('GRPO 奖励层级校验失败');
    }
    if (randomEpisodes.length) {
      console.log(`  [随机域预检] 生成 ${randomEpisodes.length} 局${dynamicMapsEnabled ? '动态随机拓扑地区' : '随机森林'}开局（seed=${previewRandomSeed}）：${randomEpisodes.map(e => `${e.label}@(${e.x},${e.y})[E${e.energy},F${e.food}${e.mapMeta ? `,小屋@${e.mapMeta.shelter.x},${e.mapMeta.shelter.y}` : ''}]`).join(' | ')}`);
    }
    if (dynamicMapsEnabled || withProceduralEval) {
      for (const ep of PROCEDURAL_EVAL_EPISODES) {
        makeExpeditionSettings(dryDir, 0, ep.worldOverride);
      }
      console.log(`  [陌生随机图考题预检] 3 局锁定 free-topology 地图校验通过：${PROCEDURAL_EVAL_EPISODES.map(e => `${e.id}@(${e.x},${e.y})[小屋@${e.mapMeta.shelter.x},${e.mapMeta.shelter.y}]`).join(' | ')}`);
    }
    const previewMerges = mergeDataDirs.length
      ? mergeDataDirs
      : (previewAutoReset && findLatestRoundDataDir(startRound) ? [findLatestRoundDataDir(startRound)] : []);
    for (const mDir of previewMerges) {
      const mTrain = loadGroupsFromDir(mDir, 'train_groups.jsonl');
      const mValid = loadGroupsFromDir(mDir, 'valid_groups.jsonl');
      const curated = curateCappedPool([], mTrain, { maxGroups: maxTrainGroups, replayRatio, themeShareCap: maxMoveShare });
      const curatedValid = curateValidPool([], mValid, maxValidGroups);
      console.log(`  [合并池预检] ${mDir} -> 原始：训练 ${mTrain.length} | 验证 ${mValid.length}；封顶配平后：训练 ${curated.groups.length} 组（主题=${JSON.stringify(curated.afterThemes)}）| 验证 ${curatedValid.groups.length} 组`);
    }
    console.log('✅ 离线预演通过：跨轮 28 层缓存、7/3 题库封顶、动态随机拓扑地区、余弦学习率与多轨泛化门禁校验完成。');
    console.log(`下一步可在终端运行第 ${startRound} 轮（~40 分钟动态随机图提速版）：`);
    console.log(`  npm run rsi:local -- --episodes 2 --offset 0 --random-episodes 6 --dynamic-maps --with-procedural-eval --epochs 2 --max-train-groups 84 --max-valid-groups 30 --lr 3e-6 --kl-beta 0.08 --merge-data data/finetune/local-rsi/round-${Math.max(1, startRound - 1)}/data`);
    return;
  }

  if (!existsSync(MODEL_DIR)) throw new Error(`未找到本地模型目录：${MODEL_DIR}`);
  if (!existsSync(VENV_PYTHON)) throw new Error(`未找到本地 MLX Python 环境：${VENV_PYTHON}`);
  if (!existsSync(GRPO_SCRIPT)) throw new Error(`未找到 GRPO 训练脚本：${GRPO_SCRIPT}`);

  for (let offset = 0; offset < totalRounds; offset++) {
    const roundNum = startRound + offset;
    const roundDir = join(RSI_DIR, `round-${roundNum}`);
    const dataDir = join(roundDir, 'data');
    const simDir = join(roundDir, 'sim');
    const candidateAdapter = join(roundDir, 'adapter');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(simDir, { recursive: true });

    const curStreak = computeContinuationStreak(history);
    const autoResetTriggered = !freshStart && !(offset === 0 && resumeAdapterArg) && autoResetEvery > 0 && curStreak >= autoResetEvery && existsSync(BEST_ADAPTER_DIR);
    const isFreshThisRound = (freshStart && offset === 0) || autoResetTriggered;
    const useCustomResume = offset === 0 && !isFreshThisRound && Boolean(resumeAdapterArg);
    const useExistingBest = !useCustomResume && !isFreshThisRound && existsSync(BEST_ADAPTER_DIR);
    let currentBest = useCustomResume ? resumeAdapterArg : (useExistingBest ? 'data/finetune/local-rsi/best-adapter' : undefined);
    let workerBaseAdapter = currentBest;
    let resumeWeightFile = null;
    if (useCustomResume) {
      const absResume = resolve(ROOT, resumeAdapterArg);
      if (absResume.endsWith('.safetensors')) {
        workerBaseAdapter = stageAdapterWeightFile(absResume, join(simDir, 'resume-adapter-stage'));
        resumeWeightFile = absResume;
      } else {
        workerBaseAdapter = absResume;
        resumeWeightFile = join(absResume, 'adapters.safetensors');
      }
    } else if (useExistingBest) {
      resumeWeightFile = join(BEST_ADAPTER_DIR, 'adapters.safetensors');
    }

    const roundRandomEps = generateRandomForestEpisodes(randomEpisodesCount, randomSeedArg || (2026 + roundNum), {
      dynamicMaps: dynamicMapsEnabled,
      mapLayout,
      mapPreset: mapPresetRaw,
    });
    const { trainEps: roundTrainEps, validEps: roundValidEps } = splitTrainValidEpisodes(fixedEpisodes, roundRandomEps);

    const activeMergeDirs = [...mergeDataDirs];
    if (autoResetTriggered && activeMergeDirs.length === 0 && !reuseDataDir) {
      const latestPrev = findLatestRoundDataDir(roundNum);
      if (latestPrev) activeMergeDirs.push(latestPrev);
    }

    console.log(`\n================ 第 ${roundNum} 轮真实森林 GRPO 自主进化开始 ================`);
    if (autoResetTriggered) {
      console.log(`🔄 已连续续训 ${curStreak} 轮（阈值 ${autoResetEvery}），自动触发「回到原始裸模型重训」防漂移机制！`);
    }
    console.log(`当前基线：${currentBest ? currentBest : '裸模型 data/finetune/qwen3-8b-4bit'}`);

    // 第 1 步：基线双轨/三轨摸底（主考题 + 未见 OOD + 可选陌生随机图）+ 真实森林 GRPO 群组采样
    let baseEvalRuns = [];
    let baseOodRuns = [];
    let baseProcRuns = [];
    let freshTrainGroups = [];
    let freshValidGroups = [];
    let historyTrainGroups = [];
    let historyValidGroups = [];
    if (reuseDataDir) {
      console.log(`\n[1/4] 复用已有 GRPO 群组数据（${reuseDataDir}）+ 基线生存摸底...`);
      const worker = startMlxWorker(workerBaseAdapter);
      await worker.ready();
      try {
        for (const ep of EVAL_EPISODES) {
          const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_${ep.id}`), false);
          baseEvalRuns.push(r);
        }
        if (withOod) {
          for (const ep of OOD_EPISODES) {
            const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_ood_${ep.id}`), false);
            baseOodRuns.push(r);
          }
        }
        if (withProceduralEval) {
          for (const ep of PROCEDURAL_EVAL_EPISODES) {
            const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_proc_${ep.id}`), false);
            baseProcRuns.push(r);
          }
        }
      } finally {
        await worker.close();
      }
      historyTrainGroups = loadGroupsFromDir(reuseDataDir, 'train_groups.jsonl');
      historyValidGroups = loadGroupsFromDir(reuseDataDir, 'valid_groups.jsonl');
    } else {
      console.log('\n[1/4] 真实森林 GRPO 群组试活采样（含未抽中合法动作补试）+ 基线摸底...');
      const worker = startMlxWorker(workerBaseAdapter);
      await worker.ready();
      try {
        for (const ep of EVAL_EPISODES) {
          const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_${ep.id}`), false);
          baseEvalRuns.push(r);
        }
        if (withOod) {
          for (const ep of OOD_EPISODES) {
            const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_ood_${ep.id}`), false);
            baseOodRuns.push(r);
          }
        }
        if (withProceduralEval) {
          for (const ep of PROCEDURAL_EVAL_EPISODES) {
            const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_proc_${ep.id}`), false);
            baseProcRuns.push(r);
          }
        }
        for (const ep of roundTrainEps) {
          const r = await runForestEpisode(ep, worker, stepsPerEpisode, rolloutTemp, join(simDir, `tr_${ep.id}`), true);
          freshTrainGroups.push(...r.grpoGroups);
          console.log(`  [试活] ${ep.label}：采果 ${r.stats.foodGathered} | 进食 ${r.stats.mealsEaten} | 休养 ${r.stats.validRests} | 探索 ${r.stats.uniqueTiles} 格 | 空挖 ${r.stats.emptyExplores} | 踩坑 ${r.stats.hazardHits} -> 采集 ${r.stats.groupCount} 组 GRPO 对比`);
        }
        for (const ep of roundValidEps) {
          const r = await runForestEpisode(ep, worker, stepsPerEpisode, rolloutTemp, join(simDir, `va_${ep.id}`), true);
          freshValidGroups.push(...r.grpoGroups);
          console.log(`  [验证试活] ${ep.label}：采集 ${r.stats.groupCount} 组独立验证对比`);
        }
      } finally {
        await worker.close();
      }
      for (const mDir of activeMergeDirs) {
        const prevTrain = loadGroupsFromDir(mDir, 'train_groups.jsonl');
        const prevValid = loadGroupsFromDir(mDir, 'valid_groups.jsonl');
        historyTrainGroups.push(...prevTrain);
        historyValidGroups.push(...prevValid);
        console.log(`  [经验池合并] 从 ${mDir} 载入历史池：训练 ${prevTrain.length} | 验证 ${prevValid.length}`);
      }
    }

    const baseEvalSum = summarizeEval(baseEvalRuns);
    const baseOodSum = withOod && baseOodRuns.length ? summarizeEval(baseOodRuns) : null;
    const baseProcSum = withProceduralEval && baseProcRuns.length ? summarizeEval(baseProcRuns) : null;
    console.log(`基线主考题验收：采果 ${baseEvalSum.foodGathered} | 进食 ${baseEvalSum.mealsEaten} | 休养 ${baseEvalSum.validRests} | 探索 ${baseEvalSum.uniqueTiles} 格 | 空挖 ${baseEvalSum.emptyExplores} | 踩坑 ${baseEvalSum.hazardHits} | 瞎躺 ${baseEvalSum.wastedRests} | 综合分 ${baseEvalSum.score}`);
    if (baseOodSum) {
      console.log(`基线未见 OOD 验收：采果 ${baseOodSum.foodGathered} | 进食 ${baseOodSum.mealsEaten} | 休养 ${baseOodSum.validRests} | 探索 ${baseOodSum.uniqueTiles} 格 | 空挖 ${baseOodSum.emptyExplores} | 踩坑 ${baseOodSum.hazardHits} | 瞎躺 ${baseOodSum.wastedRests} | 综合分 ${baseOodSum.score}`);
    }
    if (baseProcSum) {
      console.log(`基线陌生随机图验收：采果 ${baseProcSum.foodGathered} | 进食 ${baseProcSum.mealsEaten} | 休养 ${baseProcSum.validRests} | 探索 ${baseProcSum.uniqueTiles} 格 | 空挖 ${baseProcSum.emptyExplores} | 踩坑 ${baseProcSum.hazardHits} | 瞎躺 ${baseProcSum.wastedRests} | 综合分 ${baseProcSum.score}`);
    }

    // 第 2 步：7 新 3 旧分层精选封顶 + 全主题配平（不滚雪球、保稀缺高对比组）
    const balanceInfo = curateCappedPool(freshTrainGroups, historyTrainGroups, {
      maxGroups: maxTrainGroups,
      replayRatio,
      themeShareCap: maxMoveShare,
    });
    let trainGroups = balanceInfo.groups;
    const validInfo = curateValidPool(freshValidGroups, historyValidGroups, maxValidGroups);
    let validGroups = validInfo.groups;

    if (trainGroups.length < 4) {
      throw new Error(`本轮有效 GRPO 对比组仅 ${trainGroups.length} 组，不足以安全微调（可加大 --episodes / --random-episodes 或 --group-size）`);
    }
    if (validGroups.length === 0 && trainGroups.length >= 6) {
      validGroups = trainGroups.splice(-2);
    }

    const bucketDist = trainGroups.reduce((acc, g) => {
      acc[g.bucket] = (acc[g.bucket] || 0) + 1;
      return acc;
    }, {});
    console.log(`\n[2/4] 整理并精选配平 GRPO 群组数据：训练 ${trainGroups.length} 组（本轮新题 ${balanceInfo.freshCount} + 历史复习 ${balanceInfo.replayCount}，原池 ${balanceInfo.beforeTotal} 组，主题=${JSON.stringify(balanceInfo.afterThemes)}，分桶=${JSON.stringify(bucketDist)}）| 独立验证 ${validGroups.length} 组（新 ${validInfo.freshCount} + 历史 ${validInfo.replayCount}，原池 ${validInfo.beforeTotal} 组）`);
    writeGroupsJsonl(join(dataDir, 'train_groups.jsonl'), trainGroups);
    writeGroupsJsonl(join(dataDir, 'valid_groups.jsonl'), validGroups);

    // 第 3 步：本机 MLX GRPO 微调（batch_size=1, max_seq=4096, 跨轮 28 层冻结缓存 + 后 8 层显式 KV 检查点 + 余弦退火）
    const activeLr = customLr || (currentBest ? '3e-6' : '5e-6');
    const activeKlBeta = customKlBeta || '0.08';
    const useAnchorBase = Boolean(resumeWeightFile && anchorBase);
    console.log(`\n[3/4] 本机 MLX GRPO 群组策略优化（max_seq=${maxSeqLength}，epochs=${grpoEpochs}，scale=4.0，lr=${activeLr}[${lrSchedule}]，kl_beta=${activeKlBeta}，clip_high=${clipHigh}，kl_anchor=${useAnchorBase || !resumeWeightFile ? 'bare_base' : 'resume_policy'}，shared_cache=${sharedCacheEnabled ? 'on' : 'off'}，target_kl=${targetKl}，max_kl=${maxKl}）...`);
    const grpoArgs = [
      '-u', GRPO_SCRIPT,
      '--model', MODEL_DIR,
      '--data', dataDir,
      '--adapter-path', candidateAdapter,
      '--num-layers', '8',
      '--rank', '8',
      '--scale', '4.0',
      '--learning-rate', activeLr,
      '--lr-schedule', lrSchedule,
      '--kl-beta', activeKlBeta,
      '--target-kl', String(targetKl),
      '--max-kl', String(maxKl),
      '--clip-eps', '0.2',
      '--clip-high', String(clipHigh),
      '--epochs', String(grpoEpochs),
      '--grad-accum-groups', '4',
      '--max-seq-length', String(maxSeqLength),
      '--seed', String(200 + roundNum),
    ];
    if (sharedCacheEnabled) {
      grpoArgs.push('--frozen-cache-dir', SHARED_FROZEN_CACHE_DIR, '--max-cache-gb', String(maxCacheGb));
    }
    if (resumeWeightFile) {
      grpoArgs.push('--resume-adapter-file', resumeWeightFile);
    }
    if (useAnchorBase) {
      grpoArgs.push('--anchor-base');
    }
    runCommand(VENV_PYTHON, grpoArgs, `第 ${roundNum} 轮真实森林 GRPO 训练`);

    // 第 4 步：真实森林双轨验收（3 局主考题 + 3 局未见 OOD）+ 健康 Epoch 自动兜底复检 + 历史最佳保护
    console.log('\n[4/4] 新版进入 3 局主考题真实森林生存验收...');
    const relCandidate = `data/finetune/local-rsi/round-${roundNum}/adapter`;
    const epochMetricsPath = join(candidateAdapter, 'epoch_metrics.json');
    const epochMetrics = existsSync(epochMetricsPath)
      ? JSON.parse(readFileSync(epochMetricsPath, 'utf8'))
      : null;
    let selectedEpoch = epochMetrics?.best_epoch ?? grpoEpochs;
    let candEvalSum = await runEvalSuite(relCandidate, join(simDir, 'cand_eval'), EVAL_EPISODES);
    const epochEvaluations = [
      { epoch: selectedEpoch, source: 'primary', score: candEvalSum.score, wastedRests: candEvalSum.wastedRests, hazardHits: candEvalSum.hazardHits, foodGathered: candEvalSum.foodGathered, validRests: candEvalSum.validRests, emptyExplores: candEvalSum.emptyExplores },
    ];

    if (epochMetrics?.epochs?.length && (evalAllEpochs || !isSafePromotion(candEvalSum, baseEvalSum))) {
      const altEpochs = epochMetrics.epochs
        .filter(e => e.epoch !== selectedEpoch && !e.early_stopped && Number(e.val_kl) <= Math.max(0.22, targetKl + 0.05))
        .sort((a, b) => Number(b.val_metric) - Number(a.val_metric))
        .slice(0, evalAllEpochs ? epochMetrics.epochs.length : 2);

      let bestEval = candEvalSum;
      let bestEpochNum = selectedEpoch;
      let bestWeightFile = null;
      const primarySafe = isSafePromotion(candEvalSum, baseEvalSum);

      for (const alt of altEpochs) {
        const weightPath = join(candidateAdapter, alt.file);
        if (!existsSync(weightPath)) continue;
        console.log(`  [健康检查点复检] Epoch ${alt.epoch}（val_kl=${Number(alt.val_kl).toFixed(4)}，val_metric=${Number(alt.val_metric).toFixed(4)}）进入 3 局真实森林验收...`);
        const stageDir = stageAdapterWeightFile(weightPath, join(simDir, `stage_epoch_${alt.epoch}`));
        let altEval;
        try {
          altEval = await runEvalSuite(stageDir, join(simDir, `cand_eval_epoch_${alt.epoch}`), EVAL_EPISODES);
        } finally {
          rmSync(stageDir, { recursive: true, force: true });
        }
        epochEvaluations.push({
          epoch: alt.epoch,
          source: 'fallback_healthy_kl',
          val_kl: alt.val_kl,
          score: altEval.score,
          wastedRests: altEval.wastedRests,
          hazardHits: altEval.hazardHits,
          foodGathered: altEval.foodGathered,
          validRests: altEval.validRests,
          emptyExplores: altEval.emptyExplores,
        });
        console.log(`    -> Epoch ${alt.epoch} 实测：采果 ${altEval.foodGathered} | 休养 ${altEval.validRests} | 探索 ${altEval.uniqueTiles} | 空挖 ${altEval.emptyExplores} | 踩坑 ${altEval.hazardHits} | 瞎躺 ${altEval.wastedRests} | 综合分 ${altEval.score}`);
        const altSafe = isSafePromotion(altEval, baseEvalSum);
        const curSafe = isSafePromotion(bestEval, baseEvalSum);
        if ((altSafe && !curSafe) || (altSafe && curSafe && altEval.score > bestEval.score) || (!altSafe && !curSafe && !primarySafe && altEval.wastedRests <= bestEval.wastedRests && altEval.hazardHits <= bestEval.hazardHits && altEval.score > bestEval.score)) {
          bestEval = altEval;
          bestEpochNum = alt.epoch;
          bestWeightFile = weightPath;
        }
      }

      if (bestWeightFile) {
        copyFileSync(bestWeightFile, join(candidateAdapter, 'adapters.safetensors'));
        candEvalSum = bestEval;
        selectedEpoch = bestEpochNum;
        console.log(`  ✅ 已将最终候选权重切换为更稳健的 Epoch ${selectedEpoch}（综合分 ${candEvalSum.score}，瞎躺 ${candEvalSum.wastedRests}，踩坑 ${candEvalSum.hazardHits}）。`);
      }
    }

    printEvalComparison(baseEvalSum, candEvalSum);

    let candOodSum = null;
    if (withOod) {
      console.log('\n[4/4-OOD] 新版进入 3 局从未见过的 OOD 泛化场景对比验收...');
      candOodSum = await runEvalSuite(relCandidate, join(simDir, 'cand_ood'), OOD_EPISODES);
      if (baseOodSum) {
        console.log('\n--- 未见 OOD 3 局泛化验收对比（旧版 -> 新版） ---');
        for (let i = 0; i < candOodSum.details.length; i++) {
          const b = baseOodSum.details[i];
          const c = candOodSum.details[i];
          console.log(`  ${i + 1}. [${c.label}]`);
          console.log(`     采果 ${b.foodGathered}->${c.foodGathered} | 进食 ${b.mealsEaten}->${c.mealsEaten} | 休养 ${b.validRests}->${c.validRests} | 探索格 ${b.uniqueTiles}->${c.uniqueTiles} | 空挖 ${b.emptyExplores}->${c.emptyExplores} | 踩坑 ${b.hazardHits}->${c.hazardHits} | 瞎躺 ${b.wastedRests}->${c.wastedRests} | 得分 ${b.score}->${c.score}`);
        }
        console.log(`未见 OOD 综合分：旧版 ${baseOodSum.score} -> 新版 ${candOodSum.score}`);
      } else {
        printStandaloneEval(`第 ${roundNum} 轮 Epoch ${selectedEpoch} · 未见 OOD 泛化集`, candOodSum);
      }
    }

    let candProcSum = null;
    if (withProceduralEval) {
      console.log('\n[4/4-Proc] 新版进入 3 局陌生随机拓扑地图验收（free-topology，种子 9101/9102/9103）...');
      candProcSum = await runEvalSuite(relCandidate, join(simDir, 'cand_proc'), PROCEDURAL_EVAL_EPISODES);
      if (baseProcSum) {
        console.log('\n--- 陌生随机地图 3 局泛化验收对比（旧版 -> 新版） ---');
        for (let i = 0; i < candProcSum.details.length; i++) {
          const b = baseProcSum.details[i];
          const c = candProcSum.details[i];
          console.log(`  ${i + 1}. [${c.label}]`);
          console.log(`     采果 ${b.foodGathered}->${c.foodGathered} | 进食 ${b.mealsEaten}->${c.mealsEaten} | 休养 ${b.validRests}->${c.validRests} | 探索格 ${b.uniqueTiles}->${c.uniqueTiles} | 空挖 ${b.emptyExplores}->${c.emptyExplores} | 踩坑 ${b.hazardHits}->${c.hazardHits} | 瞎躺 ${b.wastedRests}->${c.wastedRests} | 得分 ${b.score}->${c.score}`);
        }
        console.log(`陌生随机图综合分：旧版 ${baseProcSum.score} -> 新版 ${candProcSum.score}`);
      } else {
        printStandaloneEval(`第 ${roundNum} 轮 Epoch ${selectedEpoch} · 陌生随机地图`, candProcSum);
      }
    }

    const promotedHistory = history.filter(h => h?.promoted && (h?.mode === 'real_forest_v3' || h?.mode === 'real_forest_grpo_v4'));
    const histBestScore = promotedHistory.reduce((best, h) => Math.max(best, h?.candidate?.score ?? -Infinity), -Infinity);
    const histBestOod = promotedHistory.reduce((best, h) => Math.max(best, h?.ood?.score ?? -Infinity), -Infinity);

    const beatsBaseline = isSafePromotion(candEvalSum, baseEvalSum, candOodSum, baseOodSum, isFreshThisRound);
    const oodMatchesHistory = !candOodSum || !Number.isFinite(histBestOod) || candOodSum.score >= Number((histBestOod - 2.0).toFixed(1));
    const oodBreakthrough = Boolean(candOodSum && Number.isFinite(histBestOod) && candOodSum.score >= histBestOod + 4.0);
    const beatsHistory = (candEvalSum.score >= histBestScore && oodMatchesHistory)
      || (oodBreakthrough && candEvalSum.score >= histBestScore - 2.0);
    const promoted = beatsBaseline && beatsHistory;

    if (promoted) {
      if (existsSync(BEST_ADAPTER_DIR)) {
        const backupDir = join(RSI_DIR, 'backups', `best-adapter-before-round-${roundNum}`);
        mkdirSync(join(RSI_DIR, 'backups'), { recursive: true });
        rmSync(backupDir, { recursive: true, force: true });
        cpSync(BEST_ADAPTER_DIR, backupDir, { recursive: true });
      }
      rmSync(BEST_ADAPTER_DIR, { recursive: true, force: true });
      cpSync(candidateAdapter, BEST_ADAPTER_DIR, { recursive: true });
      console.log(`✅ 第 ${roundNum} 轮真实森林 GRPO 进化成功（Epoch ${selectedEpoch}）！旧版已备份，新版已晋升为最优本地适配器：data/finetune/local-rsi/best-adapter`);
    } else if (beatsBaseline && !beatsHistory) {
      console.log(`ℹ️ 第 ${roundNum} 轮（主考题 ${candEvalSum.score} 分${candOodSum ? ` / OOD ${candOodSum.score} 分` : ''}）优于本次基线，但未超过历史最高分（${histBestScore} 分），保留历史最优适配器。`);
    } else {
      console.log(`⚠️ 第 ${roundNum} 轮新版未通过双轨安全晋升门禁（主考题或未见 OOD 出现退化/安全违规），已自动淘汰。`);
    }

    writeFileSync(join(roundDir, 'report.json'), JSON.stringify({
      round: roundNum,
      mode: 'real_forest_grpo_v4',
      at: new Date().toISOString(),
      resetToBase: isFreshThisRound,
      autoResetTriggered,
      baselineAdapter: currentBest ?? null,
      candidateAdapter: relCandidate,
      maxSeqLength,
      groupSize,
      learningRate: activeLr,
      klBeta: activeKlBeta,
      clipHigh,
      klAnchor: useAnchorBase || !resumeWeightFile ? 'bare_base' : 'resume_policy',
      probeActionsEnabled,
      balancePoolEnabled,
      themeDistBeforeBalance: balanceInfo.beforeThemes,
      themeDistAfterBalance: balanceInfo.afterThemes,
      trimmedGroupsCount: balanceInfo.trimmedCount,
      trimmedByTheme: balanceInfo.trimmedByTheme,
      randomEpisodesCount: roundRandomEps.length,
      dynamicMapsEnabled,
      mapLayout: dynamicMapsEnabled ? mapLayout : null,
      mapPreset: dynamicMapsEnabled ? mapPresetRaw : null,
      targetKl,
      maxKl,
      selectedEpoch,
      epochEvaluations,
      trainGroups: trainGroups.length,
      validGroups: validGroups.length,
      bucketDist,
      grpoEpochs,
      promoted,
      baseline: baseEvalSum,
      candidate: candEvalSum,
      ...(baseOodSum ? { baselineOod: baseOodSum } : {}),
      ...(candOodSum ? { ood: candOodSum } : {}),
      ...(baseProcSum ? { baselineProcedural: baseProcSum } : {}),
      ...(candProcSum ? { procedural: candProcSum } : {}),
    }, null, 2) + '\n');

    history.push({
      round: roundNum,
      mode: 'real_forest_grpo_v4',
      at: new Date().toISOString(),
      resetToBase: isFreshThisRound,
      chainedHops: isFreshThisRound ? 0 : 1,
      maxSeqLength,
      groupSize,
      trainGroups: trainGroups.length,
      validGroups: validGroups.length,
      baseline: { score: baseEvalSum.score, foodGathered: baseEvalSum.foodGathered, emptyExplores: baseEvalSum.emptyExplores, hazardHits: baseEvalSum.hazardHits, wastedRests: baseEvalSum.wastedRests },
      candidate: { score: candEvalSum.score, foodGathered: candEvalSum.foodGathered, emptyExplores: candEvalSum.emptyExplores, hazardHits: candEvalSum.hazardHits, wastedRests: candEvalSum.wastedRests },
      ...(baseOodSum ? { baselineOod: { score: baseOodSum.score, foodGathered: baseOodSum.foodGathered, emptyExplores: baseOodSum.emptyExplores, hazardHits: baseOodSum.hazardHits, wastedRests: baseOodSum.wastedRests } } : {}),
      ...(candOodSum ? { ood: { score: candOodSum.score, foodGathered: candOodSum.foodGathered, emptyExplores: candOodSum.emptyExplores, hazardHits: candOodSum.hazardHits, wastedRests: candOodSum.wastedRests } } : {}),
      ...(candProcSum ? { procedural: { score: candProcSum.score, foodGathered: candProcSum.foodGathered, emptyExplores: candProcSum.emptyExplores, hazardHits: candProcSum.hazardHits, wastedRests: candProcSum.wastedRests } } : {}),
      promoted,
      adapterPath: relCandidate,
    });
    writeFileSync(HISTORY_FILE, JSON.stringify(history, null, 2) + '\n');
  }
}

main().catch(err => {
  console.error('❌ 本地 RSI V4 (GRPO) 执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
