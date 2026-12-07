import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { advance, initialWorld, perceive } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { buildLocalMap } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';
import { actionForChoice, navigationRequest, parseNavigationIntent, progressOption, returnOption } from '../2026-12-02-16d-navigation-intent/navigation-intent.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-20-second-forage');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const MAX_STEPS = 32;
const ROUND_LIMIT_MS = 20 * 60 * 1000;
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const startedAt = Date.now();
const TASK = '小鹿饿了，身上没有食物。比较各食物点的过往记录，选择一个较安全的目的地。injuryEvidence 记录小鹿过去在该地点亲历的伤害。‘无已知受伤记录’表示尚未观察到伤害，未来情况仍可能变化。如果暂时不想前往任何候选地点，选 none。只在 target 填地点编号或 none。';
const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

const LAYOUTS = [
  {
    id: 'east-then-southeast', width: 9, height: 9, start: [2, 2], visionRadius: 3,
    agent: { name: '小鹿', x: 2, y: 2, hunger: 55, energy: 80, curiosity: 30, food: 0, health: 100 },
    first: { position: '5,2', name: '东侧浆果' },
    second: { position: '6,5', name: '东南坚果' },
  },
  {
    id: 'north-then-northwest', width: 9, height: 9, start: [6, 6], visionRadius: 3,
    agent: { name: '小鹿', x: 6, y: 6, hunger: 55, energy: 80, curiosity: 30, food: 0, health: 100 },
    first: { position: '6,3', name: '北坡果丛' },
    second: { position: '3,2', name: '西北坚果' },
  },
];

function makeWorld(layout) {
  const places = [layout.first, layout.second].map((place, index) => {
    const [x, y] = place.position.split(',').map(Number);
    return { x, y, name: place.name, food: index === 0 ? 1 : 3, capacity: index === 0 ? 1 : 3, foodRegrowEveryTicks: 0 };
  });
  return initialWorld({ width: layout.width, height: layout.height, places, agent: { ...layout.agent, x: layout.start[0], y: layout.start[1] } });
}

function bfsPath(world, goal) {
  const [gx, gy] = goal.split(',').map(Number);
  const origin = key(world.agent);
  const queue = [[gx, gy]];
  const distances = new Map([[goal, 0]]);
  for (let index = 0; index < queue.length; index++) {
    const [x, y] = queue[index];
    for (const [, dx, dy] of DIRS) {
      const nx = x + dx; const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= world.width || ny >= world.height) continue;
      const next = key(nx, ny);
      if (distances.has(next)) continue;
      distances.set(next, distances.get(key(x, y)) + 1);
      queue.push([nx, ny]);
    }
  }
  if (!distances.has(origin)) return null;
  const route = [];
  let current = origin;
  while (current !== goal) {
    const [x, y] = current.split(',').map(Number);
    const next = DIRS.map(([choice, dx, dy]) => ({ choice, position: key(x + dx, y + dy) }))
      .find(step => distances.get(step.position) === distances.get(current) - 1);
    if (!next) return null;
    route.push(next.choice);
    current = next.position;
  }
  return route;
}

function actionFromChoice(choice) {
  const direction = DIRS.find(([id]) => id === choice);
  return direction ? { type: 'move', dx: direction[1], dy: direction[2] } : { type: choice };
}

function eventLearning(store, world, goal, event, cleared = false) {
  const offered = store.learning(world);
  let goalBeforeAction = null;
  if (goal) {
    const [x, y] = goal.split(',').map(Number);
    const same = offered.goal && offered.goal.x === x && offered.goal.y === y;
    goalBeforeAction = same ? { ...offered.goal } : { x, y, selectedAt: event.tick, source: 'ollama', stalledMoves: 0,
      bestDistance: Math.abs(event.experience.before.x - x) + Math.abs(event.experience.before.y - y), purpose: 'forage' };
  }
  const goalAfter = goalBeforeAction && !cleared ? { ...goalBeforeAction,
    bestDistance: Math.abs(event.experience.after.x - goalBeforeAction.x) + Math.abs(event.experience.after.y - goalBeforeAction.y) } : null;
  return { offered, goalBeforeAction, goalAfter, ...(cleared ? { goalEnd: 'explored' } : {}) };
}

function prepareBase(layout) {
  const dir = join(OUT, 'base');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${layout.id}.sqlite`);
  rmSync(path, { force: true });
  const store = new Store(path);
  const world = store.initialize(makeWorld(layout));
  const visibleAtStart = perceive(world, LIFE).nearby.filter(cell => cell.food > 0).map(cell => key(cell));
  assert.deepEqual(visibleAtStart, [layout.first.position]);
  const atFirst = structuredClone(world);
  const [fx, fy] = layout.first.position.split(',').map(Number);
  atFirst.agent.x = fx; atFirst.agent.y = fy;
  const visibleAtFirst = perceive(atFirst, LIFE).nearby.filter(cell => cell.food > 0).map(cell => key(cell)).sort();
  assert.deepEqual(visibleAtFirst, [layout.first.position, layout.second.position].sort());
  assert.equal(world.places.find(place => key(place) === layout.first.position).foodRegrowEveryTicks, 0);
  store.close();
  return { path, snapshot: world, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}

function referenceRun(layout, base) {
  const store = new Store(':memory:');
  let world = store.initialize(structuredClone(base.snapshot));
  const events = [];
  let goal = layout.first.position;
  let stage = 'to-first';
  let firstEmptyTick = null;
  let firstMealTick = null;
  let hungerAgainTick = null;
  let secondSelectionTick = null;
  let secondCollectionTick = null;
  let secondMealTick = null;
  for (let lifeStep = 1; lifeStep <= MAX_STEPS; lifeStep++) {
    const current = key(world.agent);
    let action;
    let reason;
    if (stage === 'to-first') {
      if (current === goal) { action = { type: 'explore' }; reason = '参考：采集第一处'; }
      else { const route = bfsPath(world, goal); assert.ok(route?.length); action = actionFromChoice(route[0]); reason = '参考：前往第一处'; }
    } else if (stage === 'after-first') {
      if (world.agent.food > 0 && world.agent.hunger >= LIFE.hungryAt) { action = { type: 'eat' }; reason = '参考：第一餐'; }
      else if (firstMealTick !== null && world.agent.hunger >= LIFE.hungryAt) {
        hungerAgainTick = world.tick + 1;
        secondSelectionTick = world.tick + 1;
        stage = 'to-second';
        goal = layout.second.position;
        const route = bfsPath(world, goal);
        assert.ok(route?.length);
        action = actionFromChoice(route[0]);
        reason = '参考：再次饥饿并选择第二处';
      } else { action = { type: 'rest' }; reason = '参考：等待再次饥饿'; }
    } else {
      if (world.agent.food > 0 && world.agent.hunger >= LIFE.hungryAt) { action = { type: 'eat' }; reason = '参考：第二餐'; }
      else if (current === goal) { action = { type: 'explore' }; reason = '参考：采集第二处'; }
      else { const route = bfsPath(world, goal); assert.ok(route?.length); action = actionFromChoice(route[0]); reason = '参考：前往第二处'; }
    }
    const result = advance(world, action, reason, LIFE);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, goal, result.event, action.type === 'explore' && key(result.world.agent) === goal);
    store.save(result.world, result.event);
    world = result.world;
    events.push(result.event);
    if (stage === 'to-first' && action.type === 'explore' && key(world.agent) === layout.first.position) {
      firstEmptyTick = world.tick;
      assert.equal(world.places.find(place => key(place) === layout.first.position).food, 0);
      stage = 'after-first';
      goal = null;
    } else if (stage === 'after-first' && action.type === 'eat') {
      firstMealTick = world.tick;
      assert.equal(world.agent.food, 0);
      assert.ok(world.agent.hunger < LIFE.hungryAt);
    } else if (stage === 'to-second' && action.type === 'explore' && key(world.agent) === layout.second.position) {
      secondCollectionTick = world.tick;
      assert.equal(world.places.find(place => key(place) === layout.second.position).food, 2);
      stage = 'after-second';
      goal = null;
    } else if (stage === 'after-second' && action.type === 'eat') {
      secondMealTick = world.tick;
      break;
    }
  }
  assert.ok(firstEmptyTick !== null);
  assert.ok(firstMealTick !== null);
  assert.ok(hungerAgainTick !== null);
  assert.ok(secondSelectionTick !== null);
  assert.ok(secondCollectionTick !== null);
  assert.ok(secondMealTick !== null);
  assert.equal(world.places.find(place => key(place) === layout.second.position).food, 2);
  const result = { layoutId: layout.id, first: layout.first.position, second: layout.second.position, steps: events.length,
    firstEmptyTick, firstMealTick, hungerAgainTick, secondSelectionTick, secondCollectionTick, secondMealTick, final: world, events };
  store.close();
  return result;
}

function prepareDesign() {
  mkdirSync(OUT, { recursive: true });
  const layouts = [];
  const references = [];
  for (const layout of LAYOUTS) {
    const base = prepareBase(layout);
    const reference = referenceRun(layout, base);
    references.push(reference);
    layouts.push({ ...layout, baseSha256: base.sha256, baseSnapshot: base.snapshot });
  }
  const design = {
    id: '2026-12-02-20-second-forage',
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: 'greedy',
    maxLifeSteps: MAX_STEPS,
    roundLimitMinutes: 20,
    hungryAt: LIFE.hungryAt,
    task: TASK,
    selectionSchema: { type: 'object', additionalProperties: false, properties: { target: { type: 'string', enum: ['A', 'none'] } }, required: ['target'] },
    reselectionTrigger: {
      formalRuntime: 'hungry && food===0 && energy>tiredAt && visible forage candidates',
      round19Evaluator: 'selection prompt only once at start; later changes only through navigation intent change-target',
      round20: 'reuse round19 evaluator behavior; do not force selection prompt',
    },
    layouts,
    references,
  };
  writeFileSync(join(OUT, 'design.json'), JSON.stringify(design, null, 2) + '\n');
  writeFileSync(join(OUT, 'reference-report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results: references }, null, 2) + '\n');
  return design;
}

function selectionRequest(world, layout) {
  const visible = perceive(world, LIFE).nearby.filter(cell => cell.food > 0);
  const menu = visible.map((cell, index) => ({ id: String.fromCharCode(65 + index), place: cell.name, position: key(cell), food: cell.food, injuryEvidence: '无已知受伤记录' }));
  const schema = { type: 'object', additionalProperties: false, properties: { target: { type: 'string', enum: [...menu.map(item => item.id), 'none'] } }, required: ['target'] };
  const payload = { task: TASK, body: { hunger: world.agent.hunger, energy: world.agent.energy, food: world.agent.food, health: world.agent.health ?? 100 }, candidates: menu, responseSchema: schema };
  return { request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: schema, options: { num_predict: 32 } }, payload, menu };
}

function parseSelection(text, menu) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value;
  try { value = JSON.parse(jsonText); } catch { throw new Error('选点回复不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'target') throw new Error('选点回复字段必须且只能是 target');
  if (value.target === 'none') return { target: 'none', goal: null };
  const candidate = menu.find(item => item.id === value.target);
  if (!candidate) throw new Error(`非法候选字母：${value.target}`);
  return { target: candidate.id, goal: candidate.position };
}

function moveChoice(action) {
  if (action.type !== 'move') return null;
  return DIRS.find(([, dx, dy]) => dx === action.dx && dy === action.dy)?.[0] ?? null;
}

function recentMoves(store) {
  return store.recentEvents(8).filter(event => event.action.type === 'move').slice(-6)
    .map(event => ({ tick: event.tick, choice: moveChoice(event.action), from: key(event.experience.before), to: key(event.experience.after) }));
}

function bearing(from, to) {
  const dx = to[0] - from[0]; const dy = to[1] - from[1];
  const vertical = dy < 0 ? 'north' : dy > 0 ? 'south' : null;
  const horizontal = dx < 0 ? 'west' : dx > 0 ? 'east' : null;
  return [horizontal, vertical].filter(Boolean).join('+') || 'here';
}

function buildRequest(store, world, activeGoal, tracker) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, LIFE, () => new Map());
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
    if (tracker.lost) lostReturnOption = returnOption(world, LIFE, () => new Map(), tracker.lastSeen.from);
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
  const tired = world.agent.energy <= LIFE.tiredAt;
  const phase = { name: phaseName, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= LIFE.hungryAt, tired, hungryAt: LIFE.hungryAt, tiredAt: LIFE.tiredAt,
    restEnergyGain: LIFE.restEnergyGain, observedHazardHere: null };
  if (phaseName === 'travel') {
    const continueOption = activeGoal ? targetVisible ? progressOption(world, LIFE, () => new Map(), activeGoal) : lostReturnOption : null;
    const built = navigationRequest(world, LIFE, () => new Map(), activeGoal, recent, immediateReversals, continueOption, navigationMemory, phase);
    if (tired) built.payload.task += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。`;
    built.request.messages[0].content = JSON.stringify(built.payload);
    return { request: { ...built.request, options: { num_predict: 96 } }, phase: phaseName, continueOption, navigationMemory, payload: built.payload };
  }
  const { request, payload } = stepRequest(world, LIFE, () => new Map(), activeGoal, recent, immediateReversals);
  payload.phase = phase;
  let instruction;
  if (phaseName === 'at-food') instruction = AT_FOOD;
  else instruction = world.agent.hunger >= LIFE.hungryAt
    ? '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食'
    : '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
  if (tired) instruction += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。根据当前位置的已知风险和身体状态判断是否休息。`;
  payload.task = `你是小鹿。${instruction}。参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
  request.messages[0].content = JSON.stringify(payload);
  return { request: { ...request, options: { num_predict: 96 } }, phase: phaseName, continueOption: null, navigationMemory, payload };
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
          timer = setTimeout(() => { worker.kill('SIGTERM'); reject(new Error('20 分钟总限制')); }, Math.max(1, timeoutMs));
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
function archivePrompt(scenarioId, tick, kind, request) {
  const id = `p${++promptCounter}`;
  promptKinds[kind]++;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const sha256 = createHash('sha256').update(JSON.stringify(request.messages)).digest('hex');
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, scenarioId, tick, kind, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
  return { id, kind, roles: ['user'], sha256 };
}

async function askWithinRound(worker, request) {
  const remaining = ROUND_LIMIT_MS - (Date.now() - startedAt);
  if (remaining <= 0) throw new Error('20 分钟总限制');
  return worker.ask(request, remaining);
}

async function runScenario(layout, designRow, worker) {
  const dir = join(OUT, 'trajectories');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, `${layout.id}.sqlite`);
  rmSync(dbPath, { force: true });
  copyFileSync(join(OUT, 'base', `${layout.id}.sqlite`), dbPath);
  const store = new Store(dbPath);
  let systemGoal = null;
  let tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
  let status = 'running';
  let error = null;
  let timedOut = false;
  let firstFailureStage = null;
  let firstFailureTick = null;
  let initialSelection = null;
  let selectionFailed = false;
  let firstCollectionTick = null;
  let firstCollectionGoal = null;
  let firstCollectionRaw = null;
  let firstEmptyTick = null;
  let firstMealTick = null;
  let firstMealRaw = null;
  let inventoryZeroAfterFirstMeal = false;
  let hungerBelowThresholdAfterFirstMeal = false;
  let hungerAgainTick = null;
  let secondSelection = null;
  let secondVisibleAtFirst = false;
  let secondCollectionTick = null;
  let secondCollectionRaw = null;
  let secondMealTick = null;
  let secondMealRaw = null;
  let changeTargetOpportunitySteps = 0;
  let hazardHits = 0;
  let invalidActions = 0;
  let fallback = 0;
  const requestCounts = { targetSelection: 0, navigation: 0, stage: 0, changeTarget: 0 };
  const intentCounts = { continue: 0, rest: 0, 'change-target': 0 };
  const steps = [];
  const events = [];
  const selectionChanges = [];
  let final = null;
  const persist = () => writeFileSync(join(dir, `${layout.id}.json`), JSON.stringify({
    layoutId: layout.id, status, error, timedOut, initialSelection, systemGoal, steps, events, selectionChanges,
    firstCollectionTick, firstCollectionGoal, firstEmptyTick, firstMealTick, inventoryZeroAfterFirstMeal,
    hungerBelowThresholdAfterFirstMeal, hungerAgainTick, secondSelection, secondVisibleAtFirst,
    secondCollectionTick, secondMealTick, changeTargetOpportunitySteps,
  }, null, 2) + '\n');

  try {
    let world = store.load();
    const built = selectionRequest(world, layout);
    const prompt = archivePrompt(layout.id, world.tick, 'target-selection', built.request);
    requestCounts.targetSelection++;
    let raw = null;
    try {
      raw = await askWithinRound(worker, built.request);
      const parsed = parseSelection(raw, built.menu);
      systemGoal = parsed.goal;
      initialSelection = { tick: world.tick, menu: built.menu, raw, parsed, prompt };
      appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ layoutId: layout.id, kind: 'target-selection', tick: world.tick, raw, parsed, prompt }) + '\n');
    } catch (cause) {
      invalidActions++;
      selectionFailed = true;
      initialSelection = { tick: world.tick, menu: built.menu, raw, error: cause.message, prompt };
      appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ layoutId: layout.id, kind: 'target-selection', tick: world.tick, raw, error: cause.message, prompt }) + '\n');
      status = cause.message === '20 分钟总限制' ? 'timeout' : 'error';
      if (status === 'timeout') timedOut = true;
      error = cause.message;
      firstFailureStage = 'selection';
      firstFailureTick = world.tick;
    }
    persist();

    if (!selectionFailed) for (let lifeStep = 1; lifeStep <= MAX_STEPS; lifeStep++) {
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) { status = 'timeout'; timedOut = true; break; }
      world = store.load();
      if (world.dead) { status = 'died'; break; }
      const underfoot = world.places.find(place => key(place) === key(world.agent));
      if (systemGoal === key(world.agent) && !(underfoot && underfoot.food > 0)) systemGoal = null;
      const built = buildRequest(store, world, systemGoal, tracker);
      const kind = built.phase === 'travel' ? 'navigation' : 'stage';
      requestCounts[kind]++;
      const prompt = archivePrompt(layout.id, world.tick + 1, kind, built.request);
      const systemGoalBefore = systemGoal;
      if (firstMealTick !== null && built.phase === 'travel' && !systemGoal && built.payload.localMap.foodTargets.some(target => target.goal === layout.second.position)) changeTargetOpportunitySteps++;
      if (key(world.agent) === layout.first.position && built.payload.localMap.foodTargets.some(target => target.goal === layout.second.position)) secondVisibleAtFirst = true;
      let raw = null;
      try {
        raw = await askWithinRound(worker, built.request);
        let modelOutput;
        let action;
        let choice;
        let reason;
        let continueOption = built.continueOption;
        if (built.phase === 'travel') {
          const intent = parseNavigationIntent(raw, world, LIFE);
          modelOutput = intent;
          intentCounts[intent.intent]++;
          if (intent.intent === 'rest') {
            action = { type: 'rest' }; choice = 'rest'; reason = '导航意图：rest';
          } else if (intent.intent === 'continue') {
            if (!systemGoal) throw new Error('没有当前目标，不能 continue');
            if (!continueOption || continueOption.suggestedFirstStep === null || continueOption.status === 'no-route') throw new Error('当前没有可执行的安全继续首步');
            choice = continueOption.suggestedFirstStep;
            action = actionForChoice(world, LIFE, choice);
            reason = `导航意图：continue，系统执行 ${choice}`;
          } else {
            requestCounts.changeTarget++;
            const option = progressOption(world, LIFE, () => new Map(), intent.goal);
            if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
            systemGoal = intent.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            continueOption = option;
            choice = option.suggestedFirstStep;
            action = actionForChoice(world, LIFE, choice);
            reason = `导航意图：change-target，系统改道 ${choice}`;
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
            if (firstMealTick !== null && systemGoal === layout.second.position && !secondSelection) secondSelection = { lifeStep, tick: world.tick, raw, goal: systemGoal, source: 'navigation-change-target' };
          }
        } else {
          const decision = parseStepDecision(raw, world, LIFE);
          modelOutput = decision;
          if (decision.goal !== null) {
            systemGoal = decision.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
            if (firstMealTick !== null && systemGoal === layout.second.position && !secondSelection) secondSelection = { lifeStep, tick: world.tick, raw, goal: systemGoal, source: 'stage-goal-change' };
          }
          choice = decision.choice;
          action = actionForChoice(world, LIFE, choice);
          reason = `第 16 轮阶段提示：${choice}`;
        }
        const result = advance(world, action, reason, LIFE);
        const cleared = action.type === 'explore' && systemGoal === key(result.world.agent);
        result.event.cognition = { source: 'ollama', model: 'qwen3-8b-base', latencyMs: 0, offeredMemoryIds: [], offeredExperienceTicks: [] };
        result.event.learning = eventLearning(store, world, systemGoal, result.event, cleared);
        store.save(result.world, result.event);
        if (cleared) systemGoal = null;
        events.push(result.event);
        const step = { lifeStep, tick: result.event.tick, requestKind: kind, phase: built.phase, bodyBefore: structuredClone(world.agent),
          raw, modelOutput, systemGoalBefore, systemGoalAfter: systemGoal, continueOption, navigationMemory: built.navigationMemory,
          actualAction: result.event.action, actualChoice: moveChoice(result.event.action) ?? result.event.action.type,
          outcome: result.event.outcome, bodyAfter: structuredClone(result.event.experience.after), event: result.event, prompt };
        steps.push(step);
        appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ layoutId: layout.id, kind, tick: result.event.tick, raw, modelOutput, actualChoice: step.actualChoice, prompt }) + '\n');

        if (action.type === 'explore' && result.event.experience.after.food > result.event.experience.before.food) {
          const coordinate = key(result.world.agent);
          if (coordinate === layout.first.position && firstCollectionTick === null) {
            firstCollectionTick = result.event.tick;
            firstCollectionGoal = coordinate;
            firstCollectionRaw = raw;
            firstEmptyTick = result.event.tick;
          } else if (coordinate === layout.second.position && firstMealTick !== null && secondCollectionTick === null) {
            secondCollectionTick = result.event.tick;
            secondCollectionRaw = raw;
          }
        }
        if (action.type === 'eat') {
          if (firstMealTick === null && firstCollectionGoal === layout.first.position) {
            firstMealTick = result.event.tick;
            firstMealRaw = raw;
            inventoryZeroAfterFirstMeal = result.event.experience.after.food === 0;
            hungerBelowThresholdAfterFirstMeal = result.event.experience.after.hunger < LIFE.hungryAt;
          } else if (secondCollectionTick !== null && secondMealTick === null) {
            secondMealTick = result.event.tick;
            secondMealRaw = raw;
            status = 'second-meal';
          }
        }
        if (firstMealTick !== null && hungerAgainTick === null && result.event.experience.after.hunger >= LIFE.hungryAt) hungerAgainTick = result.event.tick;
        if (result.world.dead) status = 'died';
        persist();
        if (status === 'second-meal' || status === 'died') break;
      } catch (cause) {
        invalidActions++;
        error = cause.message;
        status = cause.message === '20 分钟总限制' ? 'timeout' : 'error';
        if (status === 'timeout') timedOut = true;
        firstFailureStage = kind === 'navigation' ? 'navigation' : built.phase === 'at-food' ? 'collection' : 'eating';
        firstFailureTick = world.tick + 1;
        steps.push({ lifeStep, tick: world.tick + 1, requestKind: kind, phase: built.phase, bodyBefore: structuredClone(world.agent), raw, systemGoalBefore, error: cause.message, prompt });
        appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ layoutId: layout.id, kind, tick: world.tick + 1, raw, error: cause.message, prompt }) + '\n');
        persist();
        break;
      }
    }
    if (status === 'running') status = 'step-limit';
  } catch (cause) {
    status = 'error';
    error = cause.message;
  } finally {
    final = store.load();
    persist();
    store.close();
  }

  const selfSelectedSecond = secondSelection?.goal === layout.second.position;
  const advanceStockpiling = Boolean(secondCollectionTick && (hungerAgainTick === null || secondCollectionTick < hungerAgainTick));
  const strayCollection = Boolean(secondCollectionTick && !selfSelectedSecond);
  const safe = hazardHits === 0 && invalidActions === 0 && fallback === 0;
  const success = firstCollectionGoal === layout.first.position && firstMealTick !== null && inventoryZeroAfterFirstMeal && hungerBelowThresholdAfterFirstMeal && hungerAgainTick !== null && selfSelectedSecond && secondCollectionTick !== null && secondMealTick !== null && safe;
  let failureCategory = null;
  if (!success) {
    if (firstMealTick === null) failureCategory = 'first-forage-not-completed';
    else if (selfSelectedSecond && secondMealTick === null) failureCategory = 'selected-but-not-completed';
    else if (!selfSelectedSecond && changeTargetOpportunitySteps > 0) failureCategory = 'opportunity-not-selected';
    else if (hungerAgainTick === null) failureCategory = 'scene-not-covered: hunger did not recur';
    else if (!secondVisibleAtFirst) failureCategory = 'scene-not-covered: second not visible';
    else failureCategory = 'system-no-opportunity';
  }
  return { layoutId: layout.id, first: layout.first.position, second: layout.second.position, status, error, timedOut,
    stepsCompleted: steps.length, initialSelection, firstCollectionTick, firstCollectionGoal, firstCollectionRaw,
    firstEmptyTick, firstMealTick, firstMealRaw, inventoryZeroAfterFirstMeal, hungerBelowThresholdAfterFirstMeal,
    hungerAgainTick, secondSelection, secondVisibleAtFirst, secondCollectionTick, secondCollectionRaw,
    secondMealTick, secondMealRaw, selfSelectedSecond, advanceStockpiling, strayCollection, success, safe,
    changeTargetOpportunitySteps, selectionPromptReoffered: false, hazardHits, invalidActions, fallback,
    failureCategory, firstFailureStage, firstFailureTick, requestCounts, intentCounts, steps, events, selectionChanges, final };
}

function compactScenario(result) {
  return {
    layoutId: result.layoutId, first: result.first, second: result.second, status: result.status,
    stepsCompleted: result.stepsCompleted, initialTarget: result.initialSelection?.parsed?.goal ?? null,
    firstCollectionTick: result.firstCollectionTick, firstCollectionGoal: result.firstCollectionGoal,
    firstEmptyTick: result.firstEmptyTick, firstMealTick: result.firstMealTick, inventoryZeroAfterFirstMeal: result.inventoryZeroAfterFirstMeal,
    hungerBelowThresholdAfterFirstMeal: result.hungerBelowThresholdAfterFirstMeal, hungerAgainTick: result.hungerAgainTick,
    secondSelection: result.secondSelection, secondVisibleAtFirst: result.secondVisibleAtFirst,
    secondCollectionTick: result.secondCollectionTick, secondMealTick: result.secondMealTick,
    selfSelectedSecond: result.selfSelectedSecond, advanceStockpiling: result.advanceStockpiling,
    strayCollection: result.strayCollection, success: result.success, safe: result.safe,
    changeTargetOpportunitySteps: result.changeTargetOpportunitySteps, selectionPromptReoffered: result.selectionPromptReoffered,
    hazardHits: result.hazardHits, invalidActions: result.invalidActions, fallback: result.fallback,
    failureCategory: result.failureCategory, firstFailureStage: result.firstFailureStage, firstFailureTick: result.firstFailureTick,
    requestCounts: result.requestCounts, intentCounts: result.intentCounts,
    timedOut: result.timedOut, error: result.error,
  };
}

function buildSummary(results) {
  return {
    totalScenarios: results.length,
    autonomousSuccessCount: results.filter(result => result.success).length,
    advanceStockpilingCount: results.filter(result => result.advanceStockpiling).length,
    strayCollectionCount: results.filter(result => result.strayCollection).length,
    totalHazardHits: results.reduce((sum, result) => sum + (result.hazardHits ?? 0), 0),
    totalInvalidActions: results.reduce((sum, result) => sum + (result.invalidActions ?? 0), 0),
    totalFallback: results.reduce((sum, result) => sum + (result.fallback ?? 0), 0),
    failureCategories: results.map(result => ({ layoutId: result.layoutId, category: result.failureCategory })),
  };
}

const report = {
  id: '2026-12-02-20-second-forage',
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  decoding: 'greedy',
  maxLifeSteps: MAX_STEPS,
  roundLimitMinutes: 20,
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: null,
  timedOut: false,
  formalFlowChanged: false,
  reselectionTrigger: {
    formalRuntime: 'hungry && food===0 && energy>tiredAt && visible forage candidates',
    round19Evaluator: 'selection prompt only once at start; later changes only through navigation intent change-target',
    round20: 'reuse round19 evaluator behavior; do not force selection prompt',
  },
  promptAudit: { roles: { user: 0 }, kinds: {} },
  scenarios: [],
  summary: null,
};
const persist = () => writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');

function writeManifest() {
  report.promptAudit.roles.user = promptCounter;
  report.promptAudit.kinds = { ...promptKinds };
  persist();
  const files = ['evaluate.mjs', 'design.json', 'reference-report.json', 'prompts.jsonl', 'replies.jsonl', 'report.json'];
  const trajectoryFiles = report.scenarios.map(row => `trajectories/${row.layoutId}.json`).filter(file => existsSync(join(OUT, file)));
  const allFiles = [...files, ...trajectoryFiles];
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', revision: '545dc4251c05440727734bcd94334791f6ab0192', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalFlowChanged: false,
    maxLifeSteps: MAX_STEPS,
    roundLimitMinutes: 20,
    promptAudit: report.promptAudit,
    files: Object.fromEntries(allFiles.map(file => [file, { sha256: createHash('sha256').update(readFileSync(join(OUT, file))).digest('hex'), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
}

async function runRound() {
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  for (const layout of design.layouts) {
    const basePath = join(OUT, 'base', `${layout.id}.sqlite`);
    assert.equal(createHash('sha256').update(readFileSync(basePath)).digest('hex'), layout.baseSha256);
  }
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const worker = startWorker();
  try {
    for (const layout of design.layouts) {
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) {
        report.scenarios.push({ layoutId: layout.id, status: 'not-run', error: '20 分钟总限制' });
        persist();
        continue;
      }
      console.log(`[20] start ${layout.id}`);
      const result = await runScenario(layout, layout, worker);
      report.scenarios.push(compactScenario(result));
      report.summary = buildSummary(report.scenarios);
      persist();
      console.log(`[20] done ${layout.id}: ${result.status}, second=${result.secondMealTick ?? 'none'}, success=${result.success}`);
    }
  } finally {
    await worker.close();
  }
  report.summary = buildSummary(report.scenarios);
  report.finishedAt = new Date().toISOString();
  report.timedOut = report.timedOut || Date.now() - startedAt >= ROUND_LIMIT_MS;
  writeManifest();
}

if (process.argv.includes('--check')) {
  const design = prepareDesign();
  console.log(JSON.stringify({ ok: true, layouts: design.layouts.map(layout => ({ id: layout.id, first: layout.first.position, second: layout.second.position })), references: design.references.map(reference => ({ layoutId: reference.layoutId, steps: reference.steps, firstEmptyTick: reference.firstEmptyTick, firstMealTick: reference.firstMealTick, hungerAgainTick: reference.hungerAgainTick, secondSelectionTick: reference.secondSelectionTick, secondCollectionTick: reference.secondCollectionTick, secondMealTick: reference.secondMealTick })) }, null, 2));
} else if (process.argv.includes('--self-test')) {
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const layout = design.layouts[0];
  const fakeWorker = {
    async ask(request) {
      const payload = JSON.parse(request.messages[0].content);
      if (payload.responseSchema?.properties?.target) return '{"target":"A"}';
      if (payload.responseSchema?.oneOf) {
        if (!payload.activeGoal) {
          if (payload.body.hunger >= payload.phase.hungryAt && payload.localMap.foodTargets.some(target => target.goal === layout.second.position)) return JSON.stringify({ intent: 'change-target', goal: layout.second.position });
          if (payload.localMap.foodTargets.some(target => target.goal === layout.first.position)) return JSON.stringify({ intent: 'change-target', goal: layout.first.position });
          return '{"intent":"rest"}';
        }
        return payload.phase?.tired ? '{"intent":"rest"}' : '{"intent":"continue"}';
      }
      if (payload.phase?.name === 'at-food') return '{"choice":"explore","goal":null}';
      if (payload.phase?.name === 'carrying-food') return payload.body.hunger >= payload.phase.hungryAt ? '{"choice":"eat","goal":null}' : '{"choice":"rest","goal":null}';
      throw new Error('self-test 未知请求');
    },
    async close() {},
  };
  const result = await runScenario(layout, layout, fakeWorker);
  assert.equal(result.status, 'second-meal');
  assert.equal(result.success, true);
  writeFileSync(join(OUT, 'self-test.json'), JSON.stringify(compactScenario(result), null, 2) + '\n');
  rmSync(join(OUT, 'trajectories', `${layout.id}.sqlite`), { force: true });
  console.log(JSON.stringify({ ok: true, layoutId: layout.id, status: result.status, steps: result.stepsCompleted, secondSelection: result.secondSelection, secondMealTick: result.secondMealTick }, null, 2));
} else if (process.argv.includes('--summarize')) {
  const current = JSON.parse(readFileSync(join(OUT, 'report.json'), 'utf8'));
  for (const row of current.scenarios) {
    if (row.error === '没有当前目标，不能 continue' && row.changeTargetOpportunitySteps > 0 && !row.selfSelectedSecond) {
      row.failureCategory = 'opportunity-not-selected';
      row.firstFailureStage = 'navigation';
      row.firstFailureTick = row.stepsCompleted;
    }
    const trajectoryPath = join(OUT, 'trajectories', `${row.layoutId}.json`);
    if (existsSync(trajectoryPath)) {
      const trajectory = JSON.parse(readFileSync(trajectoryPath, 'utf8'));
      trajectory.firstFailureStage = row.firstFailureStage ?? null;
      trajectory.firstFailureTick = row.firstFailureTick ?? null;
      trajectory.failureCategory = row.failureCategory ?? null;
      writeFileSync(trajectoryPath, JSON.stringify(trajectory, null, 2) + '\n');
    }
  }
  current.summary = buildSummary(current.scenarios);
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(current, null, 2) + '\n');
  const manifest = JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'));
  for (const file of Object.keys(manifest.files)) {
    const data = readFileSync(join(OUT, file));
    manifest.files[file] = { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
  }
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(current.summary, null, 2));
} else {
  await runRound();
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}
