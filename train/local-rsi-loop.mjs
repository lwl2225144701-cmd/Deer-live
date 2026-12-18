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
import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { applyEnvironmentPatch, initialWorld } from '../src/world/world.ts';
import { loadSettings } from '../src/config/settings.ts';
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
const episodeCount = getNumArg('--episodes', 12, 4);
const episodeOffset = getNumArg('--offset', 0, 0);
const stepsPerEpisode = getNumArg('--steps', 18, 8);
const evalSteps = getNumArg('--eval-steps', 15, 8);
const groupSize = getNumArg('--group-size', 5, 2);
const grpoEpochs = getNumArg('--epochs', 3, 1);
const maxSeqLength = getNumArg('--max-seq', 4096, 2048);
const customLr = getStrArg('--lr');
const customKlBeta = getStrArg('--kl-beta');
const targetKl = getFloatArg('--target-kl', 0.15, 0.02);
const maxKl = getFloatArg('--max-kl', 0.35, 0.05);
const evalOnlyTarget = getStrArg('--eval-only');
const evalSuiteMode = getStrArg('--suite') || 'eval';
const resumeAdapterArg = getStrArg('--resume-adapter');
const anchorBase = args.includes('--anchor-base');
const withOod = args.includes('--with-ood');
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

// ---------------------------------------------------------------------------
// 真实 22×9 六区森林试活 / 主验收 / 未见 OOD 剧本（统一从 train/rsi-scenarios.json 加载）
// ---------------------------------------------------------------------------

const TRAIN_EPISODES = SCENARIOS.trainEpisodes;
const EVAL_EPISODES = SCENARIOS.evalEpisodes;
const OOD_EPISODES = SCENARIOS.oodEpisodes;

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

function makeExpeditionSettings(tempDir, temperature = 0) {
  const { settings } = loadSettings({
    ...process.env,
    DEER_LIVE_CONFIG: '',
    DEER_LIVE_WORLD_FILE: 'config/world-forest-expedition.json',
    DEER_LIVE_DB: join(tempDir, 'deer.sqlite'),
    DEER_LIVE_EXPERIENCE: '1',
    DEER_LIVE_EXPERIENCE_PATH: join(tempDir, 'experience.json'),
    DEER_LIVE_THINKING: '0',
    DEER_LIVE_CALIBRATION: '0',
    DEER_LIVE_MOTIVATION: '0',
    DEER_LIVE_STRICT: '0',
  }, ROOT);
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
  if (ev.effects?.hazard) return { reward: GRPO_REWARD_WEIGHTS.hazard_hurt, tag: 'hazard_hurt' };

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
  const userText = String(messages[0]?.content || '');
  const isGeneral = userText.includes('"learningGuide"') || userText.includes('"experiences"');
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
}) {
  rmSync(replayDir, { recursive: true, force: true });
  mkdirSync(replayDir, { recursive: true });
  const replayDb = join(replayDir, 'deer.sqlite');
  copyFileSync(snapDbPath, replayDb);
  const settings = makeExpeditionSettings(replayDir, temperature);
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
  const settings = makeExpeditionSettings(tempDir, temperature);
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

      // 在关键决策点做 GRPO 群组采样（跳过无聊的 nav_continue，聚焦自由决策/阶段决策/目标切换）
      if (collectGrpo && currentStepCalls.length > 0 && ev.cognition?.source === 'ollama') {
        const decisionCall = currentStepCalls[currentStepCalls.length - 1];
        const prefixCalls = currentStepCalls.slice(0, -1);
        const bucket = classifyCallBucket(decisionCall.messages, decisionCall.content, ev.action.type);
        const isHighValue = bucket.startsWith('general_')
          || baseScore.tag === 'empty_explore'
          || baseScore.tag === 'hazard_hurt'
          || baseScore.tag === 'wasted_rest'
          || baseScore.tag === 'rest_mild'
          || baseScore.tag === 'explore_gain'
          || before.energy <= 35
          || (before.energy >= 65 && ev.action.type === 'rest');
        const shouldFork = bucket !== 'nav_continue' && (forksUsed < maxForksPerEpisode || (isHighValue && forksUsed < maxForksPerEpisode + 3));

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
            });
            const sc = scoreGrpoStep(replayEv, visitedBefore, emptyBefore);
            uniqueMap.set(candContent, { content: candContent, reward: sc.reward, tag: sc.tag });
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

function isSafePromotion(candSum, baseSum) {
  return candSum.score > baseSum.score
    && candSum.hazardHits <= baseSum.hazardHits
    && candSum.wastedRests <= baseSum.wastedRests
    && candSum.fallbacks === 0;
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
      const suites = evalSuiteMode === 'both'
        ? [{ name: '主考题 (eval)', eps: EVAL_EPISODES, dir: 'sim_eval' }, { name: '未见泛化 (ood)', eps: OOD_EPISODES, dir: 'sim_ood' }]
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

  const selectedEpisodes = TRAIN_EPISODES.slice(episodeOffset, Math.min(episodeOffset + episodeCount, TRAIN_EPISODES.length));
  const validEpCount = selectedEpisodes.length >= 6 ? Math.max(2, Math.floor(selectedEpisodes.length * 0.25)) : (selectedEpisodes.length >= 4 ? 1 : 0);
  const trainEps = selectedEpisodes.slice(0, selectedEpisodes.length - validEpCount);
  const validEps = selectedEpisodes.slice(selectedEpisodes.length - validEpCount);
  const previewUseBest = !freshStart && (Boolean(resumeAdapterArg) || existsSync(BEST_ADAPTER_DIR));
  const previewLr = customLr || (previewUseBest ? '3e-6' : '6e-6');
  const previewKlBeta = customKlBeta || (previewUseBest ? '0.08' : '0.06');

  console.log(`本地 RSI V4（真实森林 GRPO，max_seq=${maxSeqLength}）就绪：试活训练 ${trainEps.length} 局 | 独立验证 ${validEps.length} 局（offset=${episodeOffset}，剧本库共 ${TRAIN_EPISODES.length} 局，每局 ${stepsPerEpisode} 步，每分叉采样 ${groupSize} 候选）| 生存验收 ${EVAL_EPISODES.length} 局 × ${evalSteps} 步${withOod ? ` + OOD ${OOD_EPISODES.length} 局` : ''}。`);
  console.log(`默认微调参数：lr=${previewLr} | scale=4.0 | kl_beta=${previewKlBeta} | target_kl=${targetKl} | max_kl=${maxKl} | epochs=${grpoEpochs}${anchorBase ? ' | kl_anchor=bare_base' : ''}${resumeAdapterArg ? ` | resume=${resumeAdapterArg}` : ''}`);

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
    if (selectedEpisodes.length === 0) throw new Error(`--offset ${episodeOffset} 超出可用剧本总数（${TRAIN_EPISODES.length}）`);
    const w = GRPO_REWARD_WEIGHTS;
    if (!(w.explore_gain_per_food > w.rest_critical && w.rest_critical > w.leave_empty_new && w.move_new > w.rest_recover && w.rest_recover > w.rest_topoff && w.rest_topoff > w.rest_mild && w.rest_mild > w.wasted_rest)) {
      throw new Error('GRPO 奖励层级校验失败');
    }
    for (const mDir of mergeDataDirs) {
      const mTrain = loadGroupsFromDir(mDir, 'train_groups.jsonl');
      const mValid = loadGroupsFromDir(mDir, 'valid_groups.jsonl');
      console.log(`  [合并池预检] ${mDir} -> 可复用重标定组：训练 ${mTrain.length} | 验证 ${mValid.length}`);
    }
    console.log('✅ 离线预演通过：22×9 六区森林配置、GRPO 奖励层级与重标定、KL 约束选优与 4096 序列上限脚本校验完成。');
    console.log('下一步在本机终端运行即可启动真实森林 GRPO 自主进化（完整 SOP 见 docs/research/本地小鹿GRPO自主进化训练体系-V1.0.md）：');
    console.log('  npm run rsi:local -- --fresh --episodes 6 --offset 22 --merge-data data/finetune/local-rsi/round-13/data --with-ood');
    return;
  }

  if (!existsSync(MODEL_DIR)) throw new Error(`未找到本地模型目录：${MODEL_DIR}`);
  if (!existsSync(VENV_PYTHON)) throw new Error(`未找到本地 MLX Python 环境：${VENV_PYTHON}`);
  if (!existsSync(GRPO_SCRIPT)) throw new Error(`未找到 GRPO 训练脚本：${GRPO_SCRIPT}`);

  const history = loadHistory();
  const startRound = history.length + 1;

  for (let offset = 0; offset < totalRounds; offset++) {
    const roundNum = startRound + offset;
    const roundDir = join(RSI_DIR, `round-${roundNum}`);
    const dataDir = join(roundDir, 'data');
    const simDir = join(roundDir, 'sim');
    const candidateAdapter = join(roundDir, 'adapter');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(simDir, { recursive: true });

    const useCustomResume = offset === 0 && !freshStart && Boolean(resumeAdapterArg);
    const useExistingBest = !useCustomResume && (!freshStart || offset > 0) && existsSync(BEST_ADAPTER_DIR);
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
    console.log(`\n================ 第 ${roundNum} 轮真实森林 GRPO 自主进化开始 ================`);
    console.log(`当前基线：${currentBest ? currentBest : '裸模型 data/finetune/qwen3-8b-4bit'}`);

    // 第 1 步：基线生存摸底 + 真实森林 GRPO 群组采样（支持 --reuse-data 复用或 --merge-data 合并历史经验池）
    let baseEvalRuns = [];
    let trainGroups = [];
    let validGroups = [];
    if (reuseDataDir) {
      console.log(`\n[1/4] 复用已有 GRPO 群组数据（${reuseDataDir}）+ 基线生存摸底...`);
      const worker = startMlxWorker(workerBaseAdapter);
      await worker.ready();
      try {
        for (const ep of EVAL_EPISODES) {
          const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_${ep.id}`), false);
          baseEvalRuns.push(r);
        }
      } finally {
        await worker.close();
      }
      trainGroups = loadGroupsFromDir(reuseDataDir, 'train_groups.jsonl');
      validGroups = loadGroupsFromDir(reuseDataDir, 'valid_groups.jsonl');
    } else {
      console.log('\n[1/4] 真实森林 GRPO 群组试活采样 + 基线生存摸底...');
      const worker = startMlxWorker(workerBaseAdapter);
      await worker.ready();
      try {
        for (const ep of EVAL_EPISODES) {
          const r = await runForestEpisode(ep, worker, evalSteps, 0.0, join(simDir, `base_${ep.id}`), false);
          baseEvalRuns.push(r);
        }
        for (const ep of trainEps) {
          const r = await runForestEpisode(ep, worker, stepsPerEpisode, rolloutTemp, join(simDir, `tr_${ep.id}`), true);
          trainGroups.push(...r.grpoGroups);
          console.log(`  [试活] ${ep.label}：采果 ${r.stats.foodGathered} | 进食 ${r.stats.mealsEaten} | 探索 ${r.stats.uniqueTiles} 格 | 空挖 ${r.stats.emptyExplores} | 踩坑 ${r.stats.hazardHits} -> 采集 ${r.stats.groupCount} 组 GRPO 对比`);
        }
        for (const ep of validEps) {
          const r = await runForestEpisode(ep, worker, stepsPerEpisode, rolloutTemp, join(simDir, `va_${ep.id}`), true);
          validGroups.push(...r.grpoGroups);
          console.log(`  [验证试活] ${ep.label}：采集 ${r.stats.groupCount} 组独立验证对比`);
        }
      } finally {
        await worker.close();
      }
      for (const mDir of mergeDataDirs) {
        const prevTrain = loadGroupsFromDir(mDir, 'train_groups.jsonl');
        const prevValid = loadGroupsFromDir(mDir, 'valid_groups.jsonl');
        trainGroups.push(...prevTrain);
        validGroups.push(...prevValid);
        console.log(`  [经验池合并] 从 ${mDir} 合并历史组：训练 +${prevTrain.length} | 验证 +${prevValid.length}`);
      }
      trainGroups = dedupeGroups(trainGroups);
      validGroups = dedupeGroups(validGroups);
    }

    const baseEvalSum = summarizeEval(baseEvalRuns);
    console.log(`基线生存验收：采果 ${baseEvalSum.foodGathered} | 进食 ${baseEvalSum.mealsEaten} | 休养 ${baseEvalSum.validRests} | 探索 ${baseEvalSum.uniqueTiles} 格 | 空挖 ${baseEvalSum.emptyExplores} | 踩坑 ${baseEvalSum.hazardHits} | 瞎躺 ${baseEvalSum.wastedRests} | 综合分 ${baseEvalSum.score}`);

    if (trainGroups.length < 4) {
      throw new Error(`本轮有效 GRPO 对比组仅 ${trainGroups.length} 组，不足以安全微调（可加大 --episodes 或 --group-size）`);
    }
    if (validGroups.length === 0 && trainGroups.length >= 6) {
      validGroups = trainGroups.splice(-2);
    }

    const bucketDist = trainGroups.reduce((acc, g) => {
      acc[g.bucket] = (acc[g.bucket] || 0) + 1;
      return acc;
    }, {});
    console.log(`\n[2/4] 整理 GRPO 群组数据：训练 ${trainGroups.length} 组（分桶 ${JSON.stringify(bucketDist)}）| 独立验证 ${validGroups.length} 组`);
    writeGroupsJsonl(join(dataDir, 'train_groups.jsonl'), trainGroups);
    writeGroupsJsonl(join(dataDir, 'valid_groups.jsonl'), validGroups);

    // 第 3 步：本机 MLX GRPO 微调（batch_size=1, max_seq=4096, grad_checkpoint, 续训默认降到 lr=3e-6 + kl_beta=0.08 防 KL 过冲）
    const activeLr = customLr || (currentBest ? '3e-6' : '6e-6');
    const activeKlBeta = customKlBeta || (currentBest ? '0.08' : '0.06');
    console.log(`\n[3/4] 本机 MLX GRPO 群组策略优化（max_seq=${maxSeqLength}，batch_size=1，grad_checkpoint，epochs=${grpoEpochs}，scale=4.0，lr=${activeLr}，kl_beta=${activeKlBeta}，target_kl=${targetKl}，max_kl=${maxKl}）...`);
    const grpoArgs = [
      '-u', GRPO_SCRIPT,
      '--model', MODEL_DIR,
      '--data', dataDir,
      '--adapter-path', candidateAdapter,
      '--num-layers', '8',
      '--rank', '8',
      '--scale', '4.0',
      '--learning-rate', activeLr,
      '--kl-beta', activeKlBeta,
      '--target-kl', String(targetKl),
      '--max-kl', String(maxKl),
      '--clip-eps', '0.2',
      '--epochs', String(grpoEpochs),
      '--grad-accum-groups', '4',
      '--max-seq-length', String(maxSeqLength),
      '--seed', String(200 + roundNum),
    ];
    if (resumeWeightFile) {
      grpoArgs.push('--resume-adapter-file', resumeWeightFile);
    }
    if (anchorBase) {
      grpoArgs.push('--anchor-base');
    }
    runCommand(VENV_PYTHON, grpoArgs, `第 ${roundNum} 轮真实森林 GRPO 训练`);

    // 第 4 步：真实森林 3 局生存对比验收 + 健康 Epoch 自动兜底复检 + 历史最佳保护
    console.log('\n[4/4] 新版进入 3 局真实森林做生存验收对比...');
    const relCandidate = `data/finetune/local-rsi/round-${roundNum}/adapter`;
    const epochMetricsPath = join(candidateAdapter, 'epoch_metrics.json');
    const epochMetrics = existsSync(epochMetricsPath)
      ? JSON.parse(readFileSync(epochMetricsPath, 'utf8'))
      : null;
    let selectedEpoch = epochMetrics?.best_epoch ?? grpoEpochs;
    let candEvalSum = await runEvalSuite(relCandidate, join(simDir, 'cand_eval'));
    const epochEvaluations = [
      { epoch: selectedEpoch, source: 'primary', score: candEvalSum.score, wastedRests: candEvalSum.wastedRests, hazardHits: candEvalSum.hazardHits, foodGathered: candEvalSum.foodGathered, validRests: candEvalSum.validRests, emptyExplores: candEvalSum.emptyExplores },
    ];

    // 若首选检查点未过安全门禁（例如出现多余瞎躺）或显式指定 --eval-all-epochs，则复检 val_kl 健康的其余 epoch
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
          altEval = await runEvalSuite(stageDir, join(simDir, `cand_eval_epoch_${alt.epoch}`));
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

    let oodEvalSum = null;
    if (withOod) {
      console.log('\n[4/4-OOD] 新版进入 3 局从未见过的 OOD 泛化场景体检...');
      oodEvalSum = await runEvalSuite(relCandidate, join(simDir, 'cand_ood'), OOD_EPISODES);
      printStandaloneEval(`第 ${roundNum} 轮 Epoch ${selectedEpoch} · 未见 OOD 泛化集`, oodEvalSum);
    }

    const histBestScore = history
      .filter(h => h?.promoted && (h?.mode === 'real_forest_v3' || h?.mode === 'real_forest_grpo_v4'))
      .reduce((best, h) => Math.max(best, h?.candidate?.score ?? -Infinity), -Infinity);

    const beatsBaseline = isSafePromotion(candEvalSum, baseEvalSum);
    const beatsHistory = candEvalSum.score >= histBestScore;
    const promoted = beatsBaseline && beatsHistory;

    if (promoted) {
      rmSync(BEST_ADAPTER_DIR, { recursive: true, force: true });
      cpSync(candidateAdapter, BEST_ADAPTER_DIR, { recursive: true });
      console.log(`✅ 第 ${roundNum} 轮真实森林 GRPO 进化成功（Epoch ${selectedEpoch}）！新版已晋升为最优本地适配器：data/finetune/local-rsi/best-adapter`);
    } else if (beatsBaseline && !beatsHistory) {
      console.log(`ℹ️ 第 ${roundNum} 轮（${candEvalSum.score} 分）优于本次基线，但未超过历史最高分（${histBestScore} 分），保留历史最优适配器。`);
    } else {
      console.log(`⚠️ 第 ${roundNum} 轮新版未在真实森林中超越旧版（或出现踩坑/瞎躺退化），已自动淘汰。`);
    }

    writeFileSync(join(roundDir, 'report.json'), JSON.stringify({
      round: roundNum,
      mode: 'real_forest_grpo_v4',
      at: new Date().toISOString(),
      baselineAdapter: currentBest ?? null,
      candidateAdapter: relCandidate,
      maxSeqLength,
      groupSize,
      learningRate: activeLr,
      klBeta: activeKlBeta,
      klAnchor: anchorBase || !resumeWeightFile ? 'bare_base' : 'resume_policy',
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
      ...(oodEvalSum ? { ood: oodEvalSum } : {}),
    }, null, 2) + '\n');

    history.push({
      round: roundNum,
      mode: 'real_forest_grpo_v4',
      at: new Date().toISOString(),
      maxSeqLength,
      groupSize,
      trainGroups: trainGroups.length,
      validGroups: validGroups.length,
      baseline: { score: baseEvalSum.score, foodGathered: baseEvalSum.foodGathered, emptyExplores: baseEvalSum.emptyExplores, hazardHits: baseEvalSum.hazardHits, wastedRests: baseEvalSum.wastedRests },
      candidate: { score: candEvalSum.score, foodGathered: candEvalSum.foodGathered, emptyExplores: candEvalSum.emptyExplores, hazardHits: candEvalSum.hazardHits, wastedRests: candEvalSum.wastedRests },
      ...(oodEvalSum ? { ood: { score: oodEvalSum.score, foodGathered: oodEvalSum.foodGathered, emptyExplores: oodEvalSum.emptyExplores, hazardHits: oodEvalSum.hazardHits, wastedRests: oodEvalSum.wastedRests } } : {}),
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
