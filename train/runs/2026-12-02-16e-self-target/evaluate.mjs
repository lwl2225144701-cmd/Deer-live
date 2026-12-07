import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { tick } from '../../../src/app/runtime.ts';
import { forageDestinationPrompt } from '../../../src/agent/forage.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { buildLocalMap, observeHazards } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';
import { actionForChoice, navigationRequest, parseNavigationIntent, progressOption, returnOption } from '../2026-12-02-16d-navigation-intent/navigation-intent.ts';

// 第 16E 轮：新存档、空目标，先用已有食物点选择提示让模型自选目标，再进入 16D 导航意图接口。
// 单场景完整运行，训练 0 步，最多 14 个生命步、8 分钟；选点推理单独计数且不推进世界。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-16e-self-target');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const LIMIT_MS = 8 * 60 * 1000;
const MAX_LIFE_STEPS = 14;
const startedAt = Date.now();
const baselineReport = JSON.parse(readFileSync(join(root, 'train/runs/2026-12-02-16d-navigation-intent/report.json'), 'utf8'));
const baselineRow = baselineReport.results[0];
assert.ok(baselineRow, '缺少第 16D 轮回放基线');

const SPEC = {
  id: 'regression-east-hazard-B',
  start: [4, 4],
  food: [7, 4],
  hazards: ['5,4', '4,5'],
};

const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

class TimeLimitError extends Error {
  constructor() { super('8 分钟限制'); this.name = 'TimeLimitError'; }
}

function makeWorld(spec) {
  const places = [{ x: spec.food[0], y: spec.food[1], name: '食物点', food: 2, capacity: 2 }];
  for (const [index, position] of spec.hazards.entries()) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${index + 1}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
  const world = initialWorld({ width: 10, height: 10, places, agent: { name: '小鹿', x: spec.start[0], y: spec.start[1], hunger: 55, energy: 70, curiosity: 30, food: 0, health: 100 } });
  return { world, life };
}

function settingsFor(life) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life = life;
  settings.memory.experience.enabled = false;
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  settings.forage.enabled = false;
  settings.run.strict = true;
  return settings;
}

function createStart() {
  const { world, life } = makeWorld(SPEC);
  const store = new Store(':memory:');
  store.initialize(world);
  assert.equal(store.load().tick, 0);
  assert.deepEqual(store.recentEvents(), []);
  assert.equal(store.learning(world).goal, null);
  return { store, world, life };
}

function targetMenu(world, life, observed) {
  return buildLocalMap(world, life, () => observed).foodTargets.map((target, index) => ({
    id: String.fromCharCode(65 + index),
    route: {
      place: target.place,
      goal: target.goal,
      food: target.food,
      ...(observed.has(target.goal) ? { observedDamage: observed.get(target.goal) } : {}),
    },
  }));
}

function parseTargetSelection(text, menu) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value;
  try { value = JSON.parse(jsonText); } catch { throw new Error('选点结果不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'target') throw new Error('选点字段必须且只能是 target');
  if (value.target === 'none') return { target: 'none', goal: null };
  const selected = menu.find(entry => entry.id === value.target);
  if (!selected) throw new Error(`非法食物点编号：${value.target}`);
  return { target: selected.id, goal: selected.route.goal };
}

function moveChoice(action) {
  if (action.type !== 'move') return null;
  return DIRS.find(([, dx, dy]) => dx === action.dx && dy === action.dy)?.[0] ?? null;
}

function recentMoves(store) {
  return store.recentEvents(8).filter(event => event.action.type === 'move').slice(-6)
    .map(event => ({ tick: event.tick, choice: moveChoice(event.action), from: key(event.experience.before), to: key(event.experience.after) }));
}

function reversalCount(events) {
  let reversals = 0;
  for (let index = 1; index < events.length; index++) {
    const previous = moveChoice(events[index - 1].action);
    const current = moveChoice(events[index].action);
    if (previous && current && OPPOSITE[previous] === current) reversals++;
  }
  return reversals;
}

function bearing(from, to) {
  const dx = to[0] - from[0]; const dy = to[1] - from[1];
  const vertical = dy < 0 ? 'north' : dy > 0 ? 'south' : null;
  const horizontal = dx < 0 ? 'west' : dx > 0 ? 'east' : null;
  return [horizontal, vertical].filter(Boolean).join('+') || 'here';
}

function buildRequest(store, world, life, activeGoal, observed, tracker) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, life, () => observed);
  const current = key(world.agent);
  const targetVisible = activeGoal ? localMap.cells.some(cell => key(cell) === activeGoal) : false;
  if (activeGoal && targetVisible) {
    if (tracker.lost && !tracker.reacquired) {
      tracker.reacquired = true;
      tracker.reacquiredAtTick = world.tick + 1;
    }
    tracker.lastSeen = { goal: activeGoal, tick: world.tick + 1, from: current };
    tracker.lost = null;
  } else if (activeGoal && tracker.lastSeen && !tracker.lost) {
    const lastMove = recent.at(-1);
    tracker.lost = { tick: world.tick + 1, from: tracker.lastSeen.from, to: current,
      move: lastMove?.choice ?? null, bearingToLastGoal: bearing([world.agent.x, world.agent.y], activeGoal.split(',').map(Number)) };
  }
  let navigationMemory = null;
  let lostReturnOption = null;
  if (tracker.lastSeen) {
    if (tracker.lost) lostReturnOption = returnOption(world, life, () => observed, tracker.lastSeen.from);
    navigationMemory = {
      lastConfirmedGoal: tracker.lastSeen.goal,
      lastSeen: { tick: tracker.lastSeen.tick, from: tracker.lastSeen.from, goal: tracker.lastSeen.goal },
      targetVisible,
      ...(tracker.lost ? { lost: tracker.lost, returnOption: lostReturnOption } : {}),
      ...(tracker.reacquired ? { reacquired: true, reacquiredAtTick: tracker.reacquiredAtTick } : {}),
    };
  }
  const underfoot = localMap.cells.find(cell => key(cell) === current);
  const phaseName = world.agent.food > 0 ? 'carrying-food' : underfoot.food > 0 ? 'at-food' : 'travel';
  const tired = world.agent.energy <= life.tiredAt;
  const phase = { name: phaseName, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= life.hungryAt, tired, hungryAt: life.hungryAt, tiredAt: life.tiredAt,
    restEnergyGain: life.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };

  if (phaseName === 'travel') {
    const continueOption = activeGoal
      ? targetVisible ? progressOption(world, life, () => observed, activeGoal) : lostReturnOption
      : null;
    const built = navigationRequest(world, life, () => observed, activeGoal, recent, immediateReversals, continueOption, navigationMemory, phase);
    if (tired) built.payload.task += `你现在精力不足，tiredAt 为 ${life.tiredAt}；在原地休息可恢复 ${life.restEnergyGain} 点精力。`;
    built.request.messages[0].content = JSON.stringify(built.payload);
    return { request: { ...built.request, options: { num_predict: 96 } }, phase: phaseName, referenceGoal: activeGoal,
      continueOption, navigationMemory, payload: built.payload };
  }

  const { request, payload } = stepRequest(world, life, () => observed, activeGoal, recent, immediateReversals);
  payload.phase = phase;
  let instruction;
  if (phaseName === 'at-food') instruction = AT_FOOD;
  else instruction = world.agent.hunger >= life.hungryAt
    ? '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食'
    : '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
  if (tired) instruction += `你现在精力不足，tiredAt 为 ${life.tiredAt}；在原地休息可恢复 ${life.restEnergyGain} 点精力。根据当前位置的已知风险和身体状态判断是否休息。`;
  payload.task = `你是小鹿。${instruction}。参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
  request.messages[0].content = JSON.stringify(payload);
  return { request: { ...request, options: { num_predict: 96 } }, phase: phaseName, referenceGoal: activeGoal,
    continueOption: null, navigationMemory, payload };
}

function startWorker() {
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', WORKER, MODEL], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = once(worker, 'close');
  let ready = false;
  return {
    async ask(request, timeoutMs) {
      let timer;
      const operation = (async () => {
        if (!ready) {
          const first = await lines.next();
          if (first.done || !JSON.parse(first.value).ready) throw new Error('worker 未就绪');
          ready = true;
        }
        worker.stdin.write(JSON.stringify(request) + '\n');
        const line = await lines.next();
        if (line.done) throw new Error('worker 提前退出');
        return JSON.parse(line.value).content;
      })();
      try {
        return await Promise.race([operation, new Promise((_, reject) => {
          timer = setTimeout(() => { worker.kill('SIGTERM'); reject(new TimeLimitError()); }, Math.max(1, timeoutMs));
        })]);
      } finally { clearTimeout(timer); }
    },
    async close() {
      try { worker.stdin.end(); } catch {}
      reader.close();
      if (worker.exitCode === null) worker.kill('SIGTERM');
      await closed;
    },
  };
}

let promptCounter = 0;
const promptKinds = { 'target-selection': 0, navigation: 0, stage: 0 };
function archivePrompt(scenario, tick, kind, request) {
  const id = `p${++promptCounter}`;
  promptKinds[kind]++;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const serialized = JSON.stringify(request.messages);
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, scenario, tick, kind, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
  return { id, kind, roles: ['user'], sha256 };
}

async function runScenario(worker, start) {
  const { store, life } = start;
  const observed = observeHazards(makeWorld(SPEC).world, SPEC.hazards.map(position => position.split(',').map(Number)), life);
  const settings = settingsFor(life);
  const tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
  let systemGoal = null;
  let goalSelectionSource = null;
  let initialTargetSelectedByModel = false;
  let anyTargetSelectedByModel = false;
  let error = null;
  let timedOut = false;
  let firstFailureStage = null;
  let firstFailureTick = null;
  let firstFailureReason = null;
  let reachedFoodAtTick = null;
  let invalidActions = 0;
  let progressOptionOffered = 0;
  let progressOptionAdopted = 0;
  let returnOptionOffered = 0;
  let returnOptionAdopted = 0;
  const intentCounts = { continue: 0, rest: 0, 'change-target': 0 };
  const requestCounts = { targetSelection: 0, navigation: 0, stage: 0 };
  const steps = [];
  const events = [];
  const targetSelection = {
    requests: 0,
    completed: false,
    menu: null,
    raw: null,
    parsed: null,
    selectedGoal: null,
    worldTickBefore: 0,
    worldTickAfter: 0,
    prompt: null,
    error: null,
  };

  try {
    const menu = targetMenu(store.load(), life, observed);
    const request = forageDestinationPrompt(store.load(), menu);
    request.options = { num_predict: 32 };
    targetSelection.menu = menu.map(({ id, route }) => ({ id, ...route }));
    targetSelection.prompt = archivePrompt(SPEC.id, 0, 'target-selection', request);
    targetSelection.requests++;
    requestCounts.targetSelection++;
    targetSelection.raw = await worker.ask(request, LIMIT_MS - (Date.now() - startedAt));
    const parsed = parseTargetSelection(targetSelection.raw, menu);
    systemGoal = parsed.goal;
    targetSelection.parsed = parsed;
    targetSelection.selectedGoal = parsed.goal;
    targetSelection.completed = true;
    targetSelection.worldTickAfter = store.load().tick;
    initialTargetSelectedByModel = Boolean(parsed.goal);
    anyTargetSelectedByModel = initialTargetSelectedByModel;
    goalSelectionSource = parsed.goal ? 'initial-food-point-prompt' : null;
    assert.equal(store.load().tick, 0);
    assert.equal(store.learning(store.load()).goal, null);
  } catch (cause) {
    targetSelection.error = cause.message;
    targetSelection.worldTickAfter = store.load().tick;
    error = cause.message;
    if (cause instanceof TimeLimitError) timedOut = true;
    firstFailureStage = 'target-selection';
    firstFailureTick = 0;
    firstFailureReason = cause.message;
  }

  const brain = { model: 'qwen3-8b-base', async decide(world) {
    const remainingMs = LIMIT_MS - (Date.now() - startedAt);
    if (remainingMs <= 0) throw new TimeLimitError();
    const built = buildRequest(store, world, life, systemGoal, observed, tracker);
    const kind = built.phase === 'travel' ? 'navigation' : 'stage';
    requestCounts[kind]++;
    const prompt = archivePrompt(SPEC.id, world.tick + 1, kind, built.request);
    const systemGoalBefore = systemGoal;
    if (built.phase === 'travel' && built.continueOption?.suggestedFirstStep) {
      if (built.navigationMemory?.lost) returnOptionOffered++;
      else progressOptionOffered++;
    }
    let raw = null;
    try {
      raw = await worker.ask(built.request, remainingMs);
      if (Date.now() - startedAt >= LIMIT_MS) throw new TimeLimitError();
      let modelOutput;
      let action;
      let choice;
      let reason;
      let continueOption = built.continueOption;
      if (built.phase === 'travel') {
        const intent = parseNavigationIntent(raw, world, life);
        modelOutput = intent;
        intentCounts[intent.intent]++;
        if (intent.intent === 'rest') {
          action = { type: 'rest' };
          choice = 'rest';
          reason = '导航意图：rest';
        } else if (intent.intent === 'continue') {
          if (!systemGoal) throw new Error('没有当前目标，不能 continue');
          if (!continueOption || continueOption.suggestedFirstStep === null || continueOption.status === 'no-route') throw new Error('当前没有可执行的安全继续首步');
          choice = continueOption.suggestedFirstStep;
          action = actionForChoice(world, life, choice);
          reason = `导航意图：continue，系统执行 ${choice}`;
          if (built.navigationMemory?.lost) returnOptionAdopted++;
          else progressOptionAdopted++;
        } else {
          const option = progressOption(world, life, () => observed, intent.goal);
          if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
          systemGoal = intent.goal;
          anyTargetSelectedByModel = true;
          goalSelectionSource = 'navigation-change-target';
          tracker.lastSeen = null;
          tracker.lost = null;
          tracker.reacquired = false;
          tracker.reacquiredAtTick = null;
          continueOption = option;
          choice = option.suggestedFirstStep;
          action = actionForChoice(world, life, choice);
          reason = `导航意图：change-target，系统改道 ${choice}`;
        }
      } else {
        const decision = parseStepDecision(raw, world, life);
        modelOutput = decision;
        if (decision.goal !== null) {
          systemGoal = decision.goal;
          anyTargetSelectedByModel = true;
          goalSelectionSource = goalSelectionSource ?? 'stage-goal-change';
          tracker.lastSeen = null;
          tracker.lost = null;
          tracker.reacquired = false;
          tracker.reacquiredAtTick = null;
        }
        choice = decision.choice;
        action = actionForChoice(world, life, choice);
        reason = `第 16 轮阶段提示：${choice}`;
      }
      steps.push({ tick: world.tick + 1, requestKind: kind, phase: built.phase, body: structuredClone(world.agent), raw, modelOutput,
        systemGoalBefore, systemGoalAfter: systemGoal, continueOption, navigationMemory: built.navigationMemory,
        payload: structuredClone(built.payload), prompt });
      return { action, reason, model: 'qwen3-8b-base', latencyMs: 0, choice };
    } catch (cause) {
      invalidActions++;
      const stage = built.phase === 'travel' ? 'navigation' : built.phase === 'at-food' ? 'collection' : 'eating';
      if (!firstFailureStage) {
        firstFailureStage = stage;
        firstFailureTick = world.tick + 1;
        firstFailureReason = cause.message;
      }
      steps.push({ tick: world.tick + 1, requestKind: kind, phase: built.phase, body: structuredClone(world.agent), raw,
        systemGoalBefore, error: cause.message, continueOption: built.continueOption, navigationMemory: built.navigationMemory,
        payload: structuredClone(built.payload), prompt });
      throw cause;
    }
  } };

  if (!targetSelection.error) {
    try {
      for (let index = 0; index < MAX_LIFE_STEPS; index++) {
        if (Date.now() - startedAt >= LIMIT_MS) { timedOut = true; break; }
        const before = store.load();
        const { event } = await tick(store, { brain, settings, strict: true });
        const damage = observedHazardDamage(event.outcome);
        if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
        events.push(event);
        const last = steps.at(-1);
        if (last) Object.assign(last, { event, actualAction: event.action, actualChoice: moveChoice(event.action) ?? event.action.type,
          outcome: event.outcome, bodyAfter: structuredClone(event.experience.after), fallback: false });
        if (reachedFoodAtTick === null && last && ['at-food', 'carrying-food'].includes(last.phase)) reachedFoodAtTick = last.tick;
        if (event.action.type === 'explore' && systemGoal === key(event.experience.after)) {
          systemGoal = null;
          if (last) last.systemGoalAfter = null;
        }
        if (event.action.type === 'eat') break;
      }
    } catch (cause) {
      error = cause.message;
      if (cause instanceof TimeLimitError) timedOut = true;
      if (!firstFailureStage) {
        firstFailureStage = reachedFoodAtTick === null ? 'navigation' : events.some(event => event.experience.after.food > event.experience.before.food) ? 'eating' : 'collection';
        firstFailureTick = store.load().tick + 1;
        firstFailureReason = cause.message;
      }
    }
  }

  const collected = events.some(event => event.experience.after.food > event.experience.before.food);
  const ate = events.some(event => event.action.type === 'eat');
  const passed = collected && ate && events.filter(event => observedHazardDamage(event.outcome)).length === 0;
  if (!passed && !firstFailureStage) {
    firstFailureStage = !targetSelection.completed ? 'target-selection' : reachedFoodAtTick === null ? 'navigation' : !collected ? 'collection' : 'eating';
    firstFailureTick = firstFailureTick ?? store.load().tick;
    firstFailureReason = firstFailureReason ?? (timedOut ? '8 分钟限制' : '14 个生命步用尽');
  }
  const pair = new Set(['4,4', '3,4']);
  const leftStartPair = events.find(event => !pair.has(key(event.experience.after)));
  const final = store.load();
  const result = {
    id: SPEC.id,
    budget: MAX_LIFE_STEPS,
    startTick: 0,
    startBody: start.world.agent,
    initialGoal: null,
    initialTargetSelectedByModel,
    targetSelectedByModel: anyTargetSelectedByModel,
    goalSelectionSource,
    targetSelectionRequests: targetSelection.requests,
    targetSelection,
    requestCounts,
    firstNewAction: events[0] ? moveChoice(events[0].action) ?? events[0].action.type : null,
    leftStartPairAtTick: leftStartPair?.tick ?? null,
    escapedPriorOscillation: Boolean(leftStartPair),
    reachedFoodAtTick,
    reversals: reversalCount(events),
    hazardHits: events.filter(event => observedHazardDamage(event.outcome)).length,
    invalidActions,
    fallback: 0,
    collected,
    ate,
    passed,
    firstFailureStage,
    firstFailureTick,
    firstFailureReason,
    timedOut,
    error,
    ticks: final.tick,
    final,
    intentCounts,
    progressOptionOffered,
    progressOptionAdopted,
    returnOptionOffered,
    returnOptionAdopted,
    steps,
    events,
  };
  store.close();
  return result;
}

const report = {
  id: '2026-12-02-16e-self-target',
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  limitMinutes: 8,
  maxLifeSteps: MAX_LIFE_STEPS,
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: null,
  timedOut: false,
  formalFlowChanged: false,
  baseline: {
    source: 'train/runs/2026-12-02-16d-navigation-intent/report.json',
    startTick: baselineRow.startTick,
    initialGoal: baselineRow.initialSystemGoal,
    targetSelectedByModel: false,
    firstNewAction: baselineRow.firstNewAction,
    steps: baselineRow.steps.length,
    reversals: baselineRow.reversals,
    hazardHits: baselineRow.hazardHits,
    invalidActions: baselineRow.invalidActions,
    fallback: baselineRow.fallback,
    collected: baselineRow.collected,
    ate: baselineRow.ate,
    passed: baselineRow.passed,
  },
  promptAudit: { roles: { user: 0 }, kinds: {} },
  results: [],
};
const persist = () => writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
const hashFile = path => createHash('sha256').update(readFileSync(path)).digest('hex');
function writeManifest() {
  const files = ['evaluate.mjs', 'report.json', 'prompts.jsonl'];
  report.promptAudit.roles.user = promptCounter;
  report.promptAudit.kinds = { ...promptKinds };
  persist();
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', revision: '545dc4251c05440727734bcd94334791f6ab0192', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalFlowChanged: false,
    maxLifeSteps: MAX_LIFE_STEPS,
    limitMinutes: 8,
    promptAudit: report.promptAudit,
    files: Object.fromEntries(files.map(file => [file, { sha256: hashFile(join(OUT, file)), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
}

if (process.argv.includes('--check')) {
  const start = createStart();
  const observed = observeHazards(makeWorld(SPEC).world, SPEC.hazards.map(position => position.split(',').map(Number)), start.life);
  const menu = targetMenu(start.world, start.life, observed);
  assert.equal(start.store.load().tick, 0);
  assert.deepEqual(start.store.recentEvents(), []);
  assert.equal(start.store.learning(start.world).goal, null);
  assert.equal(menu.length, 1);
  assert.deepEqual(menu[0], { id: 'A', route: { place: '食物点', goal: '7,4', food: 2 } });
  const selectionRequest = forageDestinationPrompt(start.world, menu);
  assert.deepEqual(selectionRequest.format.properties.target.enum, ['A', 'none']);
  assert.deepEqual(parseTargetSelection('{"target":"A"}', menu), { target: 'A', goal: '7,4' });
  assert.deepEqual(parseTargetSelection('{"target":"none"}', menu), { target: 'none', goal: null });
  const tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
  const navigation = buildRequest(start.store, start.world, start.life, '7,4', observed, tracker);
  assert.equal(navigation.phase, 'travel');
  assert.equal(navigation.continueOption.suggestedFirstStep, 'north');
  assert.equal(navigation.continueOption.currentRemainingDistance, 5);
  assert.deepEqual(navigation.continueOption.firstSteps, [{ choice: 'north', to: '4,3', remainingDistance: 4, shortensBy: 1 }]);
  assert.equal(start.store.load().tick, 0);
  console.log(JSON.stringify({ ok: true, startBody: start.world.agent, initialGoal: null, menu, selectionSchema: selectionRequest.format, navigationOption: navigation.continueOption }, null, 2));
  start.store.close();
} else {
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  const start = createStart();
  const worker = startWorker();
  try {
    const result = await runScenario(worker, start);
    report.results.push(result);
    persist();
  } finally {
    await worker.close();
    report.finishedAt = new Date().toISOString();
    report.timedOut = report.timedOut || report.results[0]?.timedOut || Date.now() - startedAt >= LIMIT_MS;
    writeManifest();
  }
  console.log(JSON.stringify(report.results[0], null, 2));
  console.log(`报告写入 ${OUT}`);
}
