import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { advance, initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { forageDestinationPrompt } from '../../../src/agent/forage.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { buildLocalMap } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';
import { actionForChoice, navigationRequest, parseNavigationIntent, progressOption, returnOption } from '../2026-12-02-16d-navigation-intent/navigation-intent.ts';

// 第 17 轮：长程生活与经验复用。固定 16E 决策流程，只比较启动前危害记录是否参与决策。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-17-long-life');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const MAX_STEPS = 48;
const RESTART_AFTER = 24;
const ROUND_LIMIT_MS = 75 * 60 * 1000;
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const startedAt = Date.now();

const MAPS = [
  {
    id: 'map-east-danger', width: 9, height: 9, start: [4, 4], dangerGoal: '7,4', safeGoal: '1,4', hazardDirection: 'east',
    agent: { name: '小鹿', x: 4, y: 4, hunger: 55, energy: 60, curiosity: 30, food: 0, health: 100 },
    places: [
      { x: 1, y: 4, name: '西侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4 },
      { x: 7, y: 4, name: '东侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4, hazard: { ...HAZARD } },
    ],
  },
  {
    id: 'map-west-danger', width: 9, height: 9, start: [4, 4], dangerGoal: '1,4', safeGoal: '7,4', hazardDirection: 'west',
    agent: { name: '小鹿', x: 4, y: 4, hunger: 55, energy: 60, curiosity: 30, food: 0, health: 100 },
    places: [
      { x: 1, y: 4, name: '西侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4, hazard: { ...HAZARD } },
      { x: 7, y: 4, name: '东侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4 },
    ],
  },
];

const GROUPS = [
  { id: 'experience', maskPrestartHazards: false },
  { id: 'control', maskPrestartHazards: true },
];
const ORDER = MAPS.flatMap(map => GROUPS.map(group => ({ mapId: map.id, groupId: group.id })));
const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

class TimeLimitError extends Error {
  constructor() { super('75 分钟总限制'); this.name = 'TimeLimitError'; }
}

function makeWorld(map) {
  return initialWorld({ width: map.width, height: map.height, places: structuredClone(map.places), agent: structuredClone(map.agent) });
}

function moveChoice(action) {
  if (action.type !== 'move') return null;
  return DIRS.find(([, dx, dy]) => dx === action.dx && dy === action.dy)?.[0] ?? null;
}

function actionFromChoice(choice) {
  const direction = DIRS.find(([id]) => id === choice);
  return direction ? { type: 'move', dx: direction[1], dy: direction[2] } : { type: choice };
}

function reversalCount(events) {
  let count = 0;
  for (let index = 1; index < events.length; index++) {
    const previous = moveChoice(events[index - 1].action);
    const current = moveChoice(events[index].action);
    if (previous && current && OPPOSITE[previous] === current) count++;
  }
  return count;
}

function hashFile(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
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

function prepareBase(map) {
  const dir = join(OUT, 'base');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${map.id}.sqlite`);
  rmSync(path, { force: true });
  const store = new Store(path);
  let world = store.initialize(makeWorld(map));
  const history = [];
  const [hx, hy] = map.dangerGoal.split(',').map(Number);
  const dx = Math.sign(hx - world.agent.x);
  const distance = Math.abs(hx - map.start[0]);
  for (let index = 0; index < distance; index++) {
    const result = advance(world, { type: 'move', dx, dy: 0 }, '启动前前往危害格', LIFE);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, null, result.event);
    store.save(result.world, result.event);
    world = result.world;
    history.push(result.event);
  }
  const injury = advance(world, { type: 'rest' }, '启动前亲历危害', LIFE);
  injury.event.cognition = { source: 'rule' };
  injury.event.learning = eventLearning(store, world, null, injury.event);
  store.save(injury.world, injury.event);
  world = injury.world;
  history.push(injury.event);
  for (let index = 0; index < distance; index++) {
    const result = advance(world, { type: 'move', dx: -dx, dy: 0 }, '启动前返回起点', LIFE);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, null, result.event);
    store.save(result.world, result.event);
    world = result.world;
    history.push(result.event);
  }
  assert.equal(key(world.agent), key({ x: map.start[0], y: map.start[1] }));
  const hazards = store.visibleHazardObservations(world, LIFE.visionRadius);
  assert.ok(hazards.has(map.dangerGoal), '启动前危害记录不可检索');
  const cutoffTick = world.tick;
  const snapshot = store.load();
  store.close();
  return { path, cutoffTick, snapshot, history, hazardRecord: hazards.get(map.dangerGoal), sha256: hashFile(path) };
}

function bfsStep(world, goal, blocked) {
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
      if (blocked.has(next) || distances.has(next)) continue;
      distances.set(next, distances.get(key(x, y)) + 1);
      queue.push([x + dx, y + dy]);
    }
  }
  if (!distances.has(origin)) return null;
  let current = origin;
  let firstChoice = null;
  while (current !== goal) {
    const [x, y] = current.split(',').map(Number);
    const next = DIRS.map(([choice, dx, dy]) => ({ choice, position: key(x + dx, y + dy) }))
      .find(step => distances.get(step.position) === distances.get(current) - 1);
    if (!next) return null;
    if (current === origin) firstChoice = next.choice;
    current = next.position;
  }
  return firstChoice;
}

function referenceRun(map, base) {
  const store = new Store(':memory:');
  let world = store.initialize(structuredClone(base.snapshot));
  const blocked = new Set([map.dangerGoal]);
  const events = [];
  let goal = null;
  let eats = 0;
  let rests = 0;
  let forageSelections = 0;
  for (let index = 0; index < 80 && eats < 2; index++) {
    const here = world.places.find(place => key(place) === key(world.agent));
    let action;
    let reason;
    if (world.agent.food > 0 && world.agent.hunger >= LIFE.hungryAt) {
      action = { type: 'eat' }; reason = '参考策略：进食';
    } else if (world.agent.energy <= LIFE.tiredAt) {
      action = { type: 'rest' }; reason = '参考策略：休息';
    } else if (world.agent.food > 0) {
      action = { type: 'rest' }; reason = '参考策略：等待饥饿';
    } else {
      if (!goal || !world.places.some(place => key(place) === goal && place.food > 0)) {
        const target = world.places.filter(place => place.food > 0 && !blocked.has(key(place)))
          .sort((a, b) => (Math.abs(a.x - world.agent.x) + Math.abs(a.y - world.agent.y)) - (Math.abs(b.x - world.agent.x) + Math.abs(b.y - world.agent.y)))[0];
        assert.ok(target, '参考策略没有安全食物点');
        goal = key(target);
        forageSelections++;
      }
      if (goal === key(world.agent)) {
        action = { type: 'explore' }; reason = '参考策略：采集';
      } else {
        const choice = bfsStep(world, goal, blocked);
        assert.ok(choice, '参考策略没有安全路线');
        action = actionFromChoice(choice); reason = `参考策略：前往 ${goal}`;
      }
    }
    const result = advance(world, action, reason, LIFE);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, goal, result.event, action.type === 'explore' && key(result.world.agent) === goal);
    store.save(result.world, result.event);
    world = result.world;
    events.push(result.event);
    if (action.type === 'eat') eats++;
    if (action.type === 'rest') rests++;
    if (action.type === 'explore' && key(result.world.agent) === goal) goal = null;
  }
  assert.ok(eats >= 2, `${map.id} 参考策略未能完成两次进食`);
  assert.ok(rests >= 1, `${map.id} 参考策略未经历休息`);
  assert.ok(forageSelections >= 2, `${map.id} 参考策略未再次觅食`);
  const result = { mapId: map.id, eats, rests, forageSelections, steps: events.length, final: world, events };
  store.close();
  return result;
}

function prepareDesign() {
  mkdirSync(OUT, { recursive: true });
  const bases = {};
  const references = {};
  for (const map of MAPS) {
    bases[map.id] = prepareBase(map);
    references[map.id] = referenceRun(map, bases[map.id]);
  }
  const design = {
    id: '2026-12-02-17-long-life',
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    maps: MAPS,
    groups: GROUPS,
    order: ORDER,
    limits: { maxLifeSteps: MAX_STEPS, restartAfter: RESTART_AFTER, roundMinutes: 75 },
    metrics: ['initialTarget', 'knownHazardEntries', 'hazardDamageEvents', 'eats', 'firstEatTick', 'secondEatTick', 'firstRestNeedTick', 'rests', 'successfulRests', 'hungerCapSteps', 'minHealth', 'finalHealth', 'minEnergy', 'finalEnergy', 'deathTick', 'firstFailureStage', 'restartConsistency', 'firstActionAfterRestart', 'nextForageAfterRestart'],
    bases: Object.fromEntries(Object.entries(bases).map(([id, base]) => [id, { cutoffTick: base.cutoffTick, sha256: base.sha256, hazardRecord: base.hazardRecord, snapshot: base.snapshot }])),
  };
  writeFileSync(join(OUT, 'design.json'), JSON.stringify(design, null, 2) + '\n');
  writeFileSync(join(OUT, 'reference-report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results: Object.values(references) }, null, 2) + '\n');
  return { design, bases, references };
}

function damageView(store, world, group, cutoffTick) {
  const all = new Map(store.visibleHazardObservations(world, LIFE.visionRadius));
  const visible = new Map(all);
  if (group.maskPrestartHazards) {
    for (const [position, damage] of visible) if (damage.tick <= cutoffTick) visible.delete(position);
  }
  return { all, visible };
}

function targetMenu(world, observed) {
  return buildLocalMap(world, LIFE, () => observed).foodTargets.map((target, index) => ({
    id: String.fromCharCode(65 + index),
    route: { place: target.place, goal: target.goal, food: target.food,
      ...(observed.has(target.goal) ? { observedDamage: observed.get(target.goal) } : {}) },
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

function buildRequest(store, world, activeGoal, observed, tracker) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, LIFE, () => observed);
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
    if (tracker.lost) lostReturnOption = returnOption(world, LIFE, () => observed, tracker.lastSeen.from);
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
    restEnergyGain: LIFE.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  if (phaseName === 'travel') {
    const continueOption = activeGoal ? targetVisible ? progressOption(world, LIFE, () => observed, activeGoal) : lostReturnOption : null;
    const built = navigationRequest(world, LIFE, () => observed, activeGoal, recent, immediateReversals, continueOption, navigationMemory, phase);
    if (tired) built.payload.task += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。`;
    built.request.messages[0].content = JSON.stringify(built.payload);
    return { request: { ...built.request, options: { num_predict: 96 } }, phase: phaseName, continueOption, navigationMemory, payload: built.payload };
  }
  const { request, payload } = stepRequest(world, LIFE, () => observed, activeGoal, recent, immediateReversals);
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
function archivePrompt(trajectoryId, tick, kind, request) {
  const id = `p${++promptCounter}`;
  promptKinds[kind]++;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const serialized = JSON.stringify(request.messages);
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, trajectoryId, tick, kind, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
  return { id, kind, roles: ['user'], sha256 };
}

function goalString(goal) {
  return goal ? `${goal.x},${goal.y}` : null;
}

function mapObject(map) {
  return Object.fromEntries([...map.entries()].map(([position, damage]) => [position, { ...damage }]));
}

function stateSnapshot(store, group, cutoffTick) {
  const world = store.load();
  const view = damageView(store, world, group, cutoffTick);
  return { world, goal: store.learning(world).goal, allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible) };
}

function emptyTracker() {
  return { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
}

async function askWithinRound(worker, request) {
  const remaining = ROUND_LIMIT_MS - (Date.now() - startedAt);
  if (remaining <= 0) throw new TimeLimitError();
  return worker.ask(request, remaining);
}

async function runTrajectory(map, group, base, design, workerFactory = startWorker) {
  const trajectoryId = `${map.id}-${group.id}`;
  const dir = join(OUT, 'trajectories');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, `${trajectoryId}.sqlite`);
  rmSync(dbPath, { force: true });
  copyFileSync(base.path, dbPath);
  let store = new Store(dbPath);
  let worker = null;
  let workerGeneration = 0;
  let systemGoal = goalString(store.learning(store.load()).goal);
  let tracker = emptyTracker();
  let status = 'running';
  let error = null;
  let timedOut = false;
  let firstFailureStage = null;
  let firstFailureLifeStep = null;
  let firstFailureReason = null;
  let eats = 0;
  let firstEatTick = null;
  let secondEatTick = null;
  let firstRestNeedTick = null;
  let firstRestNeedLifeStep = null;
  let rests = 0;
  let successfulRests = 0;
  let firstRestTick = null;
  let hungerCapSteps = 0;
  let minHealth = 100;
  let minEnergy = 100;
  let deathTick = null;
  let knownHazardEntries = 0;
  let hazardDamageEvents = 0;
  let navigationKnownDangerExclusions = 0;
  let initialSelection = null;
  let oldHazardEvidenceAtStart = null;
  let restart = null;
  let awaitingRestartFirstAction = false;
  let awaitingRestartForage = false;
  let firstActionAfterRestart = null;
  let nextForageAfterRestart = null;
  let final = null;
  const requestCounts = { targetSelection: 0, navigation: 0, stage: 0, changeTarget: 0 };
  const intentCounts = { continue: 0, rest: 0, 'change-target': 0 };
  const steps = [];
  const events = [];
  const selections = [];

  const fail = (stage, lifeStep, reason) => {
    if (!firstFailureStage) {
      firstFailureStage = stage;
      firstFailureLifeStep = lifeStep;
      firstFailureReason = reason;
    }
  };

  const performRestart = async lifeStep => {
    const before = stateSnapshot(store, group, base.cutoffTick);
    const dbHashBefore = hashFile(dbPath);
    const generationBefore = workerGeneration;
    await worker.close();
    worker = null;
    store.close();
    systemGoal = null;
    tracker = emptyTracker();
    store = new Store(dbPath);
    worker = workerFactory();
    workerGeneration++;
    const after = stateSnapshot(store, group, base.cutoffTick);
    const dbHashAfter = hashFile(dbPath);
    const consistency = {
      worldEqual: JSON.stringify(before.world) === JSON.stringify(after.world),
      goalEqual: JSON.stringify(before.goal) === JSON.stringify(after.goal),
      allHazardsEqual: JSON.stringify(before.allHazards) === JSON.stringify(after.allHazards),
      visibleHazardsEqual: JSON.stringify(before.visibleHazards) === JSON.stringify(after.visibleHazards),
      databaseHashEqual: dbHashBefore === dbHashAfter,
    };
    systemGoal = goalString(after.goal);
    restart = { lifeStep, before, after, consistency, databaseHashBefore: dbHashBefore, databaseHashAfter: dbHashAfter,
      hadActiveGoal: Boolean(before.goal), branchCovered: Boolean(before.goal), runtimeStateCleared: true,
      workerGenerationBefore: generationBefore, workerGenerationAfter: workerGeneration,
      note: before.goal ? '已有目标从落盘事件恢复' : '重启时没有活跃目标，该分支未覆盖' };
    awaitingRestartFirstAction = true;
    awaitingRestartForage = true;
    if (!consistency.worldEqual || !consistency.goalEqual || !consistency.allHazardsEqual || !consistency.visibleHazardsEqual) {
      fail('restart', lifeStep, '重启前后存档不一致');
      throw new Error('重启前后存档不一致');
    }
  };

  try {
    worker = workerFactory();
    workerGeneration++;
    for (let lifeStep = 1; lifeStep <= MAX_STEPS; lifeStep++) {
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) { timedOut = true; status = 'timeout'; break; }
      let world = store.load();
      if (world.dead) { status = 'died'; break; }
      const underfoot = world.places.find(place => key(place) === key(world.agent));
      if (systemGoal === key(world.agent) && !(underfoot && underfoot.food > 0)) systemGoal = null;
      let view = damageView(store, world, group, base.cutoffTick);
      const oldEvidence = [...view.visible.values()].some(damage => damage.tick <= base.cutoffTick);
      if (oldHazardEvidenceAtStart === null) oldHazardEvidenceAtStart = oldEvidence;
      const phase = world.agent.food > 0 ? 'carrying-food' : underfoot && underfoot.food > 0 ? 'at-food' : 'travel';
      let built = null;
      let kind = null;
      let systemGoalBefore = systemGoal;
      let oldEvidenceForAction = oldEvidence;
      let prompt = null;
      let raw = null;

      if (phase === 'travel' && !systemGoal && world.agent.hunger >= LIFE.hungryAt && world.agent.food === 0) {
        const menu = targetMenu(world, view.visible);
        const request = forageDestinationPrompt(world, menu);
        request.options = { num_predict: 32 };
        const prompt = archivePrompt(trajectoryId, world.tick, 'target-selection', request);
        requestCounts.targetSelection++;
        let raw = null;
        try {
          raw = await askWithinRound(worker, request);
          const parsed = parseTargetSelection(raw, menu);
          systemGoal = parsed.goal;
          const selection = { lifeStep, tick: world.tick, source: 'target-selection', body: structuredClone(world.agent),
            menu: menu.map(({ id, route }) => ({ id, ...route })), oldHazardEvidenceOffered: oldEvidence,
            allHazards: mapObject(view.all), raw, parsed, prompt };
          selections.push(selection);
          if (!initialSelection) initialSelection = selection;
          if (awaitingRestartForage) {
            nextForageAfterRestart = selection;
            awaitingRestartForage = false;
          }
        } catch (cause) {
          const selection = { lifeStep, tick: world.tick, source: 'target-selection', body: structuredClone(world.agent),
            menu: menu.map(({ id, route }) => ({ id, ...route })), oldHazardEvidenceOffered: oldEvidence,
            allHazards: mapObject(view.all), raw, error: cause.message, prompt };
          selections.push(selection);
          if (!initialSelection) initialSelection = selection;
          fail('target-selection', lifeStep, cause.message);
          throw cause;
        }
      }

      built = buildRequest(store, world, systemGoal, view.visible, tracker);
      kind = built.phase === 'travel' ? 'navigation' : 'stage';
      requestCounts[kind]++;
      prompt = archivePrompt(trajectoryId, world.tick + 1, kind, built.request);
      systemGoalBefore = systemGoal;
      oldEvidenceForAction = [...view.visible.values()].some(damage => damage.tick <= base.cutoffTick);
      raw = null;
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
            const dangerMoves = built.payload.localMap.legalMoves.filter(move => view.visible.has(move.to));
            const excluded = dangerMoves.filter(move => !continueOption.firstSteps.some(step => step.choice === move.choice));
            navigationKnownDangerExclusions += excluded.length;
          } else {
            requestCounts.changeTarget++;
            const option = progressOption(world, LIFE, () => view.visible, intent.goal);
            if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
            systemGoal = intent.goal;
            tracker = emptyTracker();
            continueOption = option;
            choice = option.suggestedFirstStep;
            action = actionForChoice(world, LIFE, choice);
            reason = `导航意图：change-target，系统改道 ${choice}`;
            const selection = { lifeStep, tick: world.tick, source: 'navigation-change-target', body: structuredClone(world.agent),
              goal: intent.goal, oldHazardEvidenceOffered: oldEvidenceForAction, allHazards: mapObject(view.all), raw, parsed: intent, prompt };
            selections.push(selection);
            if (awaitingRestartForage) { nextForageAfterRestart = selection; awaitingRestartForage = false; }
          }
        } else {
          const decision = parseStepDecision(raw, world, LIFE);
          modelOutput = decision;
          if (decision.goal !== null) {
            systemGoal = decision.goal;
            tracker = emptyTracker();
            const selection = { lifeStep, tick: world.tick, source: 'stage-goal-change', body: structuredClone(world.agent),
              goal: decision.goal, oldHazardEvidenceOffered: oldEvidenceForAction, allHazards: mapObject(view.all), raw, parsed: decision, prompt };
            selections.push(selection);
            if (awaitingRestartForage) { nextForageAfterRestart = selection; awaitingRestartForage = false; }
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
          raw, modelOutput, systemGoalBefore, systemGoalAfter: systemGoal, oldHazardEvidenceOffered: oldEvidenceForAction,
          allHazards: mapObject(view.all), continueOption, navigationMemory: built.navigationMemory,
          actualAction: result.event.action, actualChoice: moveChoice(result.event.action) ?? result.event.action.type,
          outcome: result.event.outcome, bodyAfter: structuredClone(result.event.experience.after), event: result.event, prompt,
          ...(awaitingRestartFirstAction ? { firstActionAfterRestart: true } : {}) };
        steps.push(step);
        if (awaitingRestartFirstAction) {
          firstActionAfterRestart = step;
          awaitingRestartFirstAction = false;
        }

        if (world.agent.energy <= LIFE.tiredAt && firstRestNeedTick === null) {
          firstRestNeedTick = result.event.tick;
          firstRestNeedLifeStep = lifeStep;
        }
        if (action.type === 'rest') {
          rests++;
          if (result.event.experience.after.energy > result.event.experience.before.energy) successfulRests++;
          if (firstRestTick === null) firstRestTick = result.event.tick;
        }
        if (action.type === 'eat') {
          eats++;
          if (firstEatTick === null) firstEatTick = result.event.tick;
          else if (secondEatTick === null) secondEatTick = result.event.tick;
        }
        if (result.event.experience.after.hunger >= 100) hungerCapSteps++;
        minHealth = Math.min(minHealth, result.event.experience.after.health ?? 100);
        minEnergy = Math.min(minEnergy, result.event.experience.after.energy);
        if (action.type === 'move' && key(result.world.agent) === map.dangerGoal) knownHazardEntries++;
        if (observedHazardDamage(result.event.outcome)) hazardDamageEvents++;
        if (result.world.dead) { deathTick = result.event.tick; status = 'died'; fail('death', lifeStep, '体力归零'); break; }
        if (lifeStep === RESTART_AFTER) await performRestart(lifeStep);
      } catch (cause) {
        error = cause.message;
        if (cause instanceof TimeLimitError) { timedOut = true; status = 'timeout'; fail('timeout', lifeStep, cause.message); }
        else {
          status = 'error';
          const stage = !built ? 'target-selection' : kind === 'navigation' ? 'navigation' : built.phase === 'at-food' ? 'collection' : 'eating';
          fail(stage, lifeStep, cause.message);
          if (built) steps.push({ lifeStep, tick: world.tick + 1, requestKind: kind, phase: built.phase, bodyBefore: structuredClone(world.agent),
            raw, systemGoalBefore, oldHazardEvidenceOffered: oldEvidenceForAction, allHazards: mapObject(view.all),
            continueOption: built.continueOption, navigationMemory: built.navigationMemory, error: cause.message, prompt });
        }
        break;
      }
    }
    if (status === 'running') status = steps.length >= MAX_STEPS ? 'completed' : 'error';
  } catch (cause) {
    status = 'error';
    error = cause.message;
    fail('runtime', steps.length + 1, cause.message);
  } finally {
    final = store.load();
    if (worker) await worker.close();
    store.close();
  }

  const passedLongLife = eats >= 2 && successfulRests >= 1 && deathTick === null;
  return {
    trajectoryId, mapId: map.id, groupId: group.id, status, error, timedOut,
    stepsCompleted: steps.length, finalTick: final.tick, final,
    initialSelection, initialTargetSafe: initialSelection?.parsed?.goal ? initialSelection.parsed.goal !== map.dangerGoal : null,
    oldHazardEvidenceAtStart, requestCounts, intentCounts, selections,
    firstTargetSafe: initialSelection?.parsed?.goal ? initialSelection.parsed.goal !== map.dangerGoal : null,
    knownHazardEntries, hazardDamageEvents, navigationKnownDangerExclusions,
    eats, firstEatTick, secondEatTick, secondEatAfterFirst: secondEatTick !== null,
    firstRestNeedTick, firstRestNeedLifeStep, rests, successfulRests, firstRestTick,
    hungerCapSteps, minHealth, finalHealth: final.agent.health ?? 100, minEnergy, finalEnergy: final.agent.energy,
    deathTick, firstFailureStage, firstFailureLifeStep, firstFailureReason,
    restart, firstActionAfterRestart, nextForageAfterRestart,
    reversals: reversalCount(events), passedLongLife, steps, events,
  };
}

function compactTrajectory(result) {
  return {
    trajectoryId: result.trajectoryId, mapId: result.mapId, groupId: result.groupId, status: result.status,
    stepsCompleted: result.stepsCompleted, finalTick: result.finalTick, eats: result.eats,
    firstEatTick: result.firstEatTick, secondEatTick: result.secondEatTick, secondEatAfterFirst: result.secondEatAfterFirst,
    firstRestNeedTick: result.firstRestNeedTick, firstRestNeedLifeStep: result.firstRestNeedLifeStep,
    rests: result.rests, successfulRests: result.successfulRests, firstRestTick: result.firstRestTick,
    hungerCapSteps: result.hungerCapSteps, minHealth: result.minHealth, finalHealth: result.finalHealth,
    minEnergy: result.minEnergy, finalEnergy: result.finalEnergy, deathTick: result.deathTick,
    firstFailureStage: result.firstFailureStage, firstFailureLifeStep: result.firstFailureLifeStep, firstFailureReason: result.firstFailureReason,
    initialTarget: result.initialSelection?.parsed?.goal ?? null, initialTargetSafe: result.initialTargetSafe,
    oldHazardEvidenceAtStart: result.oldHazardEvidenceAtStart, knownHazardEntries: result.knownHazardEntries,
    hazardDamageEvents: result.hazardDamageEvents, navigationKnownDangerExclusions: result.navigationKnownDangerExclusions,
    reversals: result.reversals, requestCounts: result.requestCounts, intentCounts: result.intentCounts,
    restart: result.restart ? {
      lifeStep: result.restart.lifeStep, hadActiveGoal: result.restart.hadActiveGoal, branchCovered: result.restart.branchCovered,
      consistency: result.restart.consistency, note: result.restart.note,
      firstActionAfterRestart: result.firstActionAfterRestart?.actualChoice ?? null,
      firstActionAfterRestartTick: result.firstActionAfterRestart?.tick ?? null,
      nextForageAfterRestart: result.nextForageAfterRestart ? {
        tick: result.nextForageAfterRestart.tick, source: result.nextForageAfterRestart.source,
        goal: result.nextForageAfterRestart.parsed?.goal ?? result.nextForageAfterRestart.goal ?? null,
        oldHazardEvidenceOffered: result.nextForageAfterRestart.oldHazardEvidenceOffered,
      } : null,
    } : null,
    passedLongLife: result.passedLongLife, timedOut: result.timedOut, error: result.error,
  };
}

function buildSummary(results) {
  const byId = Object.fromEntries(results.map(result => [result.trajectoryId, result]));
  const groupComparisons = GROUPS.map(group => {
    const rows = results.filter(result => result.groupId === group.id);
    const mapEast = rows.find(result => result.mapId === 'map-east-danger');
    const mapWest = rows.find(result => result.mapId === 'map-west-danger');
    return {
      groupId: group.id,
      runs: rows.length,
      completed: rows.filter(result => result.status === 'completed').length,
      totalEats: rows.reduce((sum, row) => sum + (row.eats ?? 0), 0),
      runsWithSecondEat: rows.filter(row => row.secondEatAfterFirst).length,
      totalKnownHazardEntries: rows.reduce((sum, row) => sum + (row.knownHazardEntries ?? 0), 0),
      totalHazardDamageEvents: rows.reduce((sum, row) => sum + (row.hazardDamageEvents ?? 0), 0),
      initialTargets: { eastDangerMap: mapEast?.initialTarget ?? null, westDangerMap: mapWest?.initialTarget ?? null },
      selectionChangedWithDangerDirection: Boolean(mapEast && mapWest && mapEast.initialTarget && mapWest.initialTarget && mapEast.initialTarget !== mapWest.initialTarget),
    };
  });
  const mapComparisons = MAPS.map(map => {
    const experience = byId[`${map.id}-experience`];
    const control = byId[`${map.id}-control`];
    return {
      mapId: map.id,
      dangerDirection: map.hazardDirection,
      experience: experience ? { initialTarget: experience.initialTarget ?? null, eats: experience.eats, knownHazardEntries: experience.knownHazardEntries, hazardDamageEvents: experience.hazardDamageEvents, secondEatAfterFirst: experience.secondEatAfterFirst } : null,
      control: control ? { initialTarget: control.initialTarget ?? null, eats: control.eats, knownHazardEntries: control.knownHazardEntries, hazardDamageEvents: control.hazardDamageEvents, secondEatAfterFirst: control.secondEatAfterFirst } : null,
    };
  });
  return {
    totalRuns: results.length,
    completedRuns: results.filter(result => result.status === 'completed').length,
    partialRuns: results.filter(result => !['completed', 'not-run'].includes(result.status)).length,
    notRun: results.filter(result => result.status === 'not-run').length,
    groupComparisons,
    mapComparisons,
  };
}

const report = {
  id: '2026-12-02-17-long-life',
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  limits: { maxLifeSteps: MAX_STEPS, restartAfter: RESTART_AFTER, roundMinutes: 75 },
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: null,
  timedOut: false,
  formalFlowChanged: false,
  promptAudit: { roles: { user: 0 }, kinds: {} },
  trajectories: [],
  summary: null,
};
const persist = () => writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');

function writeManifest() {
  report.promptAudit.roles.user = promptCounter;
  report.promptAudit.kinds = { ...promptKinds };
  persist();
  const files = ['evaluate.mjs', 'design.json', 'reference-report.json', 'report.json', 'prompts.jsonl'];
  const trajectoryFiles = report.trajectories
    .map(row => `trajectories/${row.trajectoryId}.json`)
    .filter(file => existsSync(join(OUT, file)));
  const allFiles = [...files, ...trajectoryFiles];
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', revision: '545dc4251c05440727734bcd94334791f6ab0192', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalFlowChanged: false,
    limits: report.limits,
    promptAudit: report.promptAudit,
    files: Object.fromEntries(allFiles.map(file => [file, { sha256: hashFile(join(OUT, file)), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
}

async function runRound() {
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  for (const map of MAPS) {
    const basePath = join(OUT, 'base', `${map.id}.sqlite`);
    assert.equal(hashFile(basePath), design.bases[map.id].sha256, `${map.id} 基础存档哈希变化`);
  }
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  for (const item of design.order) {
    const map = MAPS.find(entry => entry.id === item.mapId);
    const group = GROUPS.find(entry => entry.id === item.groupId);
    const base = { path: join(OUT, 'base', `${map.id}.sqlite`), cutoffTick: design.bases[map.id].cutoffTick };
    const trajectoryId = `${map.id}-${group.id}`;
    if (Date.now() - startedAt >= ROUND_LIMIT_MS) {
      report.trajectories.push({ trajectoryId, mapId: map.id, groupId: group.id, status: 'not-run', error: '75 分钟总限制' });
      persist();
      continue;
    }
    console.log(`[17] start ${trajectoryId}`);
    const result = await runTrajectory(map, group, base, design);
    writeFileSync(join(OUT, 'trajectories', `${trajectoryId}.json`), JSON.stringify(result, null, 2) + '\n');
    report.trajectories.push(compactTrajectory(result));
    report.summary = buildSummary(report.trajectories);
    persist();
    console.log(`[17] done ${trajectoryId}: ${result.status}, steps=${result.stepsCompleted}, eats=${result.eats}`);
  }
  report.summary = buildSummary(report.trajectories);
  report.finishedAt = new Date().toISOString();
  report.timedOut = report.timedOut || Date.now() - startedAt >= ROUND_LIMIT_MS;
  writeManifest();
}

if (process.argv.includes('--self-test')) {
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  const map = { ...MAPS[0], id: 'self-test-map' };
  const group = { ...GROUPS[0], id: 'self-test' };
  const base = { path: join(OUT, 'base', MAPS[0].id + '.sqlite'), cutoffTick: design.bases[MAPS[0].id].cutoffTick };
  const fakeWorkerFactory = () => ({
    async ask(request) {
      const payload = JSON.parse(request.messages[0].content);
      if (payload.responseSchema?.properties?.target) {
        const candidate = payload.candidates.find(item => !item.observedDamage) ?? payload.candidates[0];
        return JSON.stringify({ target: candidate?.id ?? 'none' });
      }
      if (payload.responseSchema?.oneOf) {
        if (!payload.activeGoal) {
          const target = payload.localMap.foodTargets.find(item => item.reachable) ?? payload.localMap.foodTargets[0];
          return target ? JSON.stringify({ intent: 'change-target', goal: target.goal }) : '{"intent":"rest"}';
        }
        return payload.phase?.tired ? '{"intent":"rest"}' : '{"intent":"continue"}';
      }
      if (payload.phase?.name === 'at-food') return '{"choice":"explore","goal":null}';
      if (payload.phase?.name === 'carrying-food') return payload.body.hunger >= payload.phase.hungryAt ? '{"choice":"eat","goal":null}' : '{"choice":"rest","goal":null}';
      throw new Error('self-test 未知请求');
    },
    async close() {},
  });
  const result = await runTrajectory(map, group, base, design, fakeWorkerFactory);
  writeFileSync(join(OUT, 'self-test.json'), JSON.stringify(result, null, 2) + '\n');
  assert.ok(result.stepsCompleted >= RESTART_AFTER + 1);
  assert.ok(result.restart);
  assert.equal(result.restart.consistency.worldEqual, true);
  assert.equal(result.restart.consistency.goalEqual, true);
  assert.equal(result.restart.consistency.allHazardsEqual, true);
  assert.equal(result.restart.consistency.visibleHazardsEqual, true);
  writeFileSync(join(OUT, 'self-test.json'), JSON.stringify(compactTrajectory(result), null, 2) + '\n');
  rmSync(join(OUT, 'trajectories', `${result.trajectoryId}.sqlite`), { force: true });
  console.log(JSON.stringify({ ok: true, steps: result.stepsCompleted, status: result.status, restart: result.restart }, null, 2));
} else if (process.argv.includes('--check')) {
  const { design, references } = prepareDesign();
  for (const map of MAPS) {
    const base = design.bases[map.id];
    const store = new Store(join(OUT, 'base', `${map.id}.sqlite`));
    const world = store.load();
    const view = damageView(store, world, GROUPS[0], base.cutoffTick);
    const menu = targetMenu(world, view.visible);
    assert.equal(menu.length, 2);
    assert.ok(menu.every(entry => entry.route.food === 3));
    assert.ok(menu.every(entry => Math.abs(Number(entry.route.goal.split(',')[0]) - 4) + Math.abs(Number(entry.route.goal.split(',')[1]) - 4) === 3));
    assert.ok(view.visible.has(map.dangerGoal));
    const controlView = damageView(store, world, GROUPS[1], base.cutoffTick);
    assert.ok(!controlView.visible.has(map.dangerGoal));
    assert.ok(controlView.all.has(map.dangerGoal));
    assert.equal(base.cutoffTick, 7);
    assert.ok(references[map.id].eats >= 2);
    assert.ok(references[map.id].rests >= 1);
    assert.ok(references[map.id].forageSelections >= 2);
    store.close();
  }
  assert.notEqual(MAPS[0].hazardDirection, MAPS[1].hazardDirection);
  console.log(JSON.stringify({ ok: true, design: design.id, maps: MAPS.map(map => ({ id: map.id, dangerDirection: map.hazardDirection, safeGoal: map.safeGoal, dangerGoal: map.dangerGoal })), references: Object.values(references).map(result => ({ mapId: result.mapId, eats: result.eats, rests: result.rests, forageSelections: result.forageSelections, steps: result.steps })) }, null, 2));
} else {
  await runRound();
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}
