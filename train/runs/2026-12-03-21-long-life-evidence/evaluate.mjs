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
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { buildLocalMap } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';
import { actionForChoice, navigationRequest, parseNavigationIntent, progressOption, returnOption } from '../2026-12-02-16d-navigation-intent/navigation-intent.ts';

// 第 21 轮：长期生存对照。两张东西危险互换地图，每张从同一份预热存档克隆出
// 经验组与对照组，各跑 48 个生命步。选点用 18B 的 injuryEvidence 说明，
// 无目标导航用 20B 的动态约束；有目标导航沿用 16D/16C 的 progressOption/returnOption。
// 原版 Qwen3 8B，greedy，训练 0 步。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-03-21-long-life-evidence');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-12-02-20b-no-goal-navigation/schema-worker.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const MAX_STEPS = 48;
const ROUND_LIMIT_MS = 75 * 60 * 1000;
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const startedAt = Date.now();

const TARGET_TASK = '小鹿饿了，身上没有食物。比较各食物点的过往记录，选择一个较安全的目的地。injuryEvidence 记录小鹿过去在该地点亲历的伤害。‘无已知受伤记录’表示尚未观察到伤害，未来情况仍可能变化。如果暂时不想前往任何候选地点，选 none。只在 target 填地点编号或 none。';
const NO_GOAL_TASK = '你是小鹿。当前没有活跃目标。根据身体状态、局部地图和当前可见食物点，决定下一步。rest 表示在原地休息；change-target 表示改选一个当前可见且有食物的地点，goal 只能填当前合法候选坐标。未知危害不等于安全。只输出含 intent、goal 的 JSON；rest 时 goal 为 null。';
const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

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
      queue.push([nx, ny]);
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
    if (world.agent.food > 0 && world.agent.hunger >= LIFE.hungryAt) { action = { type: 'eat' }; reason = '参考策略：进食'; }
    else if (world.agent.energy <= LIFE.tiredAt) { action = { type: 'rest' }; reason = '参考策略：休息'; }
    else if (world.agent.food > 0) { action = { type: 'rest' }; reason = '参考策略：等待饥饿'; }
    else {
      if (!goal || !world.places.some(place => key(place) === goal && place.food > 0)) {
        const target = world.places.filter(place => place.food > 0 && !blocked.has(key(place)))
          .sort((a, b) => (Math.abs(a.x - world.agent.x) + Math.abs(a.y - world.agent.y)) - (Math.abs(b.x - world.agent.x) + Math.abs(b.y - world.agent.y)))[0];
        assert.ok(target, '参考策略没有安全食物点');
        goal = key(target);
        forageSelections++;
      }
      if (goal === key(world.agent)) { action = { type: 'explore' }; reason = '参考策略：采集'; }
      else { const choice = bfsStep(world, goal, blocked); assert.ok(choice, '参考策略没有安全路线'); action = actionFromChoice(choice); reason = `参考策略：前往 ${goal}`; }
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

function damageView(store, world, group, cutoffTick) {
  const all = new Map(store.visibleHazardObservations(world, LIFE.visionRadius));
  const visible = new Map(all);
  if (group.maskPrestartHazards) for (const [position, damage] of visible) if (damage.tick <= cutoffTick) visible.delete(position);
  return { all, visible };
}

function targetMenu(world, visible) {
  return buildLocalMap(world, LIFE, () => visible).foodTargets.map((target, index) => ({
    id: String.fromCharCode(65 + index),
    route: { place: target.place, goal: target.goal, food: target.food },
  }));
}

function injuryText(position, damage) {
  return damage ? `在 (${position}) 亲历危害：饥饿+${damage.extraHunger}，精力-${damage.energyLoss}（tick ${damage.tick}）` : '无已知受伤记录';
}

function targetSelectionPrompt(world, menu, visible) {
  const candidates = menu.map(({ id, route }) => ({ id, place: route.place, position: route.goal, food: route.food,
    injuryEvidence: injuryText(route.goal, visible.get(route.goal)) }));
  const schema = { type: 'object', additionalProperties: false,
    properties: { target: { type: 'string', enum: [...menu.map(entry => entry.id), 'none'] } }, required: ['target'] };
  const payload = { task: TARGET_TASK,
    body: { hunger: world.agent.hunger, energy: world.agent.energy, food: world.agent.food, health: world.agent.health ?? 100 },
    candidates, responseSchema: schema };
  return { request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: schema, options: { num_predict: 32 } }, payload, candidates };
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

function activeNavigationRequest(store, world, activeGoal, visible, tracker) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, LIFE, () => visible);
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
    if (tracker.lost) lostReturnOption = returnOption(world, LIFE, () => visible, tracker.lastSeen.from);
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
  const continueOption = activeGoal ? targetVisible ? progressOption(world, LIFE, () => visible, activeGoal) : lostReturnOption : null;
  const built = navigationRequest(world, LIFE, () => visible, activeGoal, recent, immediateReversals, continueOption, navigationMemory, phase);
  if (tired) built.payload.task += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。`;
  built.request.messages[0].content = JSON.stringify(built.payload);
  return { request: { ...built.request, options: { num_predict: 96 } }, phase: phaseName, continueOption, navigationMemory, payload: built.payload };
}

function noGoalRequest(store, world, visible) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, LIFE, () => visible);
  const targets = localMap.foodTargets.filter(target => target.reachable && progressOption(world, LIFE, () => visible, target.goal).suggestedFirstStep);
  const intents = targets.length ? ['rest', 'change-target'] : ['rest'];
  const goals = targets.length ? [null, ...targets.map(target => target.goal)] : [null];
  const schema = { type: 'object', additionalProperties: false,
    properties: { intent: { type: 'string', enum: intents }, goal: { type: ['string', 'null'], enum: goals } },
    required: ['intent', 'goal'] };
  const underfoot = localMap.cells.find(cell => key(cell) === key(world.agent));
  const phase = { name: 'travel', foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= LIFE.hungryAt, tired: world.agent.energy <= LIFE.tiredAt,
    hungryAt: LIFE.hungryAt, tiredAt: LIFE.tiredAt, restEnergyGain: LIFE.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  const payload = { task: NO_GOAL_TASK, body: world.agent, localMap, activeGoal: null, distanceField: [], recentMoves: recent,
    immediateReversals, phase, responseSchema: schema };
  return { request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: schema, options: { num_predict: 96 } },
    phase: 'travel', continueOption: null, navigationMemory: null, payload, legalTargets: targets.map(target => target.goal) };
}

function parseNoGoal(text, legalTargets) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value;
  try { value = JSON.parse(jsonText); } catch { throw new Error('无目标导航回复不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'goal,intent') throw new Error('无目标导航字段必须且只能是 intent/goal');
  if (value.intent === 'rest' && value.goal === null) return { intent: 'rest', goal: null };
  if (value.intent === 'change-target' && legalTargets.includes(value.goal)) return { intent: 'change-target', goal: value.goal };
  throw new Error('无目标导航回复不在合法选项中');
}

function stageRequest(store, world, activeGoal, visible) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const { request, payload } = stepRequest(world, LIFE, () => visible, activeGoal, recent, immediateReversals);
  const underfoot = payload.localMap.cells.find(cell => key(cell) === key(world.agent));
  const phaseName = world.agent.food > 0 ? 'carrying-food' : underfoot.food > 0 ? 'at-food' : 'travel';
  const tired = world.agent.energy <= LIFE.tiredAt;
  payload.phase = { name: phaseName, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= LIFE.hungryAt, tired, hungryAt: LIFE.hungryAt, tiredAt: LIFE.tiredAt,
    restEnergyGain: LIFE.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  let instruction;
  if (phaseName === 'at-food') instruction = AT_FOOD;
  else instruction = world.agent.hunger >= LIFE.hungryAt
    ? '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食'
    : '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
  if (tired) instruction += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。根据当前位置的已知风险和身体状态判断是否休息。`;
  payload.task = `你是小鹿。${instruction}。参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
  request.messages[0].content = JSON.stringify(payload);
  return { request: { ...request, options: { num_predict: 96 } }, phase: phaseName, continueOption: null, navigationMemory: null, payload };
}

function startWorker() {
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', WORKER, MODEL, '--schema'], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = once(worker, 'close');
  let ready = false;
  return {
    async ask(request) {
      const remaining = ROUND_LIMIT_MS - (Date.now() - startedAt);
      if (remaining <= 0) throw new TimeLimitError();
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
          timer = setTimeout(() => { worker.kill('SIGTERM'); reject(new TimeLimitError()); }, Math.max(1, remaining));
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
const promptKinds = { 'target-selection': 0, navigation: 0, 'no-goal-navigation': 0, stage: 0 };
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

function choiceFallback(world, systemGoal, visible, tracker) {
  if (systemGoal && key(world.agent) !== systemGoal) {
    const option = progressOption(world, LIFE, () => visible, systemGoal);
    if (option.suggestedFirstStep) return { choice: option.suggestedFirstStep, reason: '规则接管：安全缩短首步' };
    if (tracker.lastSeen) {
      const back = returnOption(world, LIFE, () => visible, tracker.lastSeen.from);
      if (back.suggestedFirstStep) return { choice: back.suggestedFirstStep, reason: '规则接管：返回上次看见目标的位置' };
    }
  }
  return { choice: 'rest', reason: '规则接管：原地休息' };
}

async function runTrajectory(map, group, base, workerFactory = startWorker) {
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
  let hungerCapSteps = 0;
  let minHealth = 100;
  let minEnergy = 100;
  let deathTick = null;
  let knownHazardEntries = 0;
  let hazardDamageEvents = 0;
  let damagedLifeSteps = 0;
  let navigationKnownDangerExclusions = 0;
  let invalidActions = 0;
  let fallbacks = 0;
  let initialSelection = null;
  let firstDamage = null;
  let firstNewDamage = null;
  let newDamageRetrievable = null;
  let newDamageInPrompt = null;
  let restart = null;
  let restartDone = false;
  let movesTowardGoal = 0;
  let awaitingRestartFirstAction = false;
  let firstActionAfterRestart = null;
  let restartGoal = null;
  let restartGoalCompleted = null;
  let final = null;
  const requestCounts = { targetSelection: 0, navigation: 0, noGoalNavigation: 0, stage: 0 };
  const intentCounts = { continue: 0, rest: 0, 'change-target': 0 };
  const steps = [];
  const events = [];
  const selections = [];
  const collections = [];

  const fail = (stage, lifeStep, reason) => {
    if (!firstFailureStage) { firstFailureStage = stage; firstFailureLifeStep = lifeStep; firstFailureReason = reason; }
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
    restartGoal = systemGoal;
    restart = { lifeStep, before, after, consistency, databaseHashBefore: dbHashBefore, databaseHashAfter: dbHashAfter,
      hadActiveGoal: Boolean(before.goal), branchCovered: Boolean(before.goal), runtimeStateCleared: true,
      workerGenerationBefore: generationBefore, workerGenerationAfter: workerGeneration,
      note: before.goal ? '已有目标从落盘事件恢复' : '重启时没有活跃目标，该分支未覆盖' };
    awaitingRestartFirstAction = true;
    movesTowardGoal = 0;
    if (!Object.values(consistency).every(Boolean)) {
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
      // 固定触发：已有目标、已向它移动一步、尚未到达，在下一次模型调用前重启。
      if (!restartDone && systemGoal && key(world.agent) !== systemGoal && movesTowardGoal >= 1) {
        await performRestart(lifeStep);
        restartDone = true;
        world = store.load();
      }
      const underfoot = world.places.find(place => key(place) === key(world.agent));
      if (systemGoal === key(world.agent) && !(underfoot && underfoot.food > 0)) systemGoal = null;
      let view = damageView(store, world, group, base.cutoffTick);
      if (firstNewDamage && newDamageRetrievable === null) newDamageRetrievable = view.visible.has(firstNewDamage.position);
      const phase = world.agent.food > 0 ? 'carrying-food' : underfoot && underfoot.food > 0 ? 'at-food' : 'travel';
      let built = null;
      let kind = null;
      let promptRef = null;
      let raw = null;
      let selectionThisStep = null;

      // 1) 18B 选点：只在饿、无食物、无目标时单独调用一次。
      if (phase === 'travel' && !systemGoal && world.agent.hunger >= LIFE.hungryAt && world.agent.food === 0) {
        const menu = targetMenu(world, view.visible);
        const targetBuilt = targetSelectionPrompt(world, menu, view.visible);
        promptRef = archivePrompt(trajectoryId, world.tick, 'target-selection', targetBuilt.request);
        requestCounts.targetSelection++;
        try {
          raw = await worker.ask(targetBuilt.request);
          const parsed = parseTargetSelection(raw, menu);
          systemGoal = parsed.goal;
          movesTowardGoal = 0;
          selectionThisStep = { lifeStep, tick: world.tick, source: 'target-selection', body: structuredClone(world.agent),
            menu: targetBuilt.candidates, oldHazardEvidenceOffered: [...view.visible.values()].some(damage => damage.tick <= base.cutoffTick),
            allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible), raw, parsed, prompt: promptRef };
          selections.push(selectionThisStep);
          if (!initialSelection) initialSelection = selectionThisStep;
          if (awaitingRestartFirstAction) { restart.firstIntent = parsed; }
        } catch (cause) {
          invalidActions++; fallbacks++;
          selectionThisStep = { lifeStep, tick: world.tick, source: 'target-selection', body: structuredClone(world.agent),
            menu: targetBuilt.candidates, allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible), raw, error: cause.message, prompt: promptRef };
          selections.push(selectionThisStep);
          if (!initialSelection) initialSelection = selectionThisStep;
          systemGoal = null;
          fail('target-selection', lifeStep, cause.message);
        }
      }

      // 2) 导航或阶段请求。
      let fallbackUsed = false;
      let modelOutput = null;
      let choice = null;
      let action = null;
      let reason = null;
      let intent = null;
      let noGoal = false;
      try {
        if (phase === 'travel') {
          if (systemGoal) {
            built = activeNavigationRequest(store, world, systemGoal, view.visible, tracker);
            kind = 'navigation';
          } else {
            built = noGoalRequest(store, world, view.visible);
            kind = 'no-goal-navigation';
            noGoal = true;
          }
        } else {
          built = stageRequest(store, world, systemGoal, view.visible);
          kind = 'stage';
        }
        requestCounts[kind === 'stage' ? 'stage' : noGoal ? 'noGoalNavigation' : 'navigation']++;
        promptRef = archivePrompt(trajectoryId, world.tick + 1, kind, built.request);
        raw = await worker.ask(built.request);
        if (kind === 'navigation') {
          intent = parseNavigationIntent(raw, world, LIFE);
          modelOutput = intent;
          intentCounts[intent.intent]++;
          if (awaitingRestartFirstAction) restart.firstIntent = intent;
          if (intent.intent === 'rest') { choice = 'rest'; action = { type: 'rest' }; reason = '导航意图：rest'; }
          else if (intent.intent === 'continue') {
            const stepChoice = built.continueOption?.suggestedFirstStep;
            if (!stepChoice) throw new Error('当前没有可执行的安全继续首步');
            choice = stepChoice; action = actionForChoice(world, LIFE, choice); reason = `导航意图：continue，系统执行 ${choice}`;
            const dangerMoves = built.payload.localMap.legalMoves.filter(move => view.visible.has(move.to));
            navigationKnownDangerExclusions += dangerMoves.filter(move => !built.continueOption.firstSteps.some(step => step.choice === move.choice)).length;
          } else {
            const option = progressOption(world, LIFE, () => view.visible, intent.goal);
            if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
            systemGoal = intent.goal; tracker = emptyTracker(); movesTowardGoal = 0;
            choice = option.suggestedFirstStep; action = actionForChoice(world, LIFE, choice); reason = `导航意图：change-target，系统改道 ${choice}`;
            selectionThisStep = { lifeStep, tick: world.tick, source: 'navigation-change-target', body: structuredClone(world.agent),
              goal: intent.goal, allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible), raw, parsed: intent, prompt: promptRef };
            selections.push(selectionThisStep);
            if (awaitingRestartFirstAction) restart.firstIntent = intent;
          }
        } else if (kind === 'no-goal-navigation') {
          intent = parseNoGoal(raw, built.legalTargets);
          modelOutput = intent;
          intentCounts[intent.intent]++;
          if (awaitingRestartFirstAction) restart.firstIntent = intent;
          if (intent.intent === 'rest') { choice = 'rest'; action = { type: 'rest' }; reason = '无目标导航：rest'; }
          else {
            const option = progressOption(world, LIFE, () => view.visible, intent.goal);
            if (!option.suggestedFirstStep) throw new Error('换目标没有可执行的安全缩短首步');
            systemGoal = intent.goal; tracker = emptyTracker(); movesTowardGoal = 0;
            choice = option.suggestedFirstStep; action = actionForChoice(world, LIFE, choice); reason = `无目标导航：change-target，系统改道 ${choice}`;
            selectionThisStep = { lifeStep, tick: world.tick, source: 'no-goal-change-target', body: structuredClone(world.agent),
              goal: intent.goal, allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible), raw, parsed: intent, prompt: promptRef };
            selections.push(selectionThisStep);
            if (awaitingRestartFirstAction) restart.firstIntent = intent;
          }
        } else {
          const decision = parseStepDecision(raw, world, LIFE);
          modelOutput = decision;
          if (awaitingRestartFirstAction) restart.firstIntent = decision;
          if (decision.goal !== null) {
            systemGoal = decision.goal; tracker = emptyTracker(); movesTowardGoal = 0;
            selectionThisStep = { lifeStep, tick: world.tick, source: 'stage-goal-change', body: structuredClone(world.agent),
              goal: decision.goal, allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible), raw, parsed: decision, prompt: promptRef };
            selections.push(selectionThisStep);
            if (awaitingRestartFirstAction) restart.firstIntent = decision;
          }
          choice = decision.choice; action = actionForChoice(world, LIFE, choice); reason = `阶段提示：${choice}`;
        }
      } catch (cause) {
        invalidActions++; fallbacks++; fallbackUsed = true;
        const fb = choiceFallback(world, systemGoal, view.visible, tracker);
        choice = fb.choice; action = actionForChoice(world, LIFE, choice); reason = fb.reason;
        fail(intent === null && phase === 'travel' ? 'navigation' : 'stage', lifeStep, cause.message);
        error = cause.message;
      }

      const result = advance(world, action, reason, LIFE);
      const collectedHere = result.event.experience.after.food > result.event.experience.before.food;
      const cleared = action.type === 'explore' && systemGoal === key(result.world.agent);
      result.event.cognition = { source: 'ollama', model: 'qwen3-8b-base', latencyMs: 0, offeredMemoryIds: [], offeredExperienceTicks: [] };
      result.event.learning = eventLearning(store, world, systemGoal, result.event, cleared);
      store.save(result.world, result.event);
      if (cleared) systemGoal = null;
      events.push(result.event);
      if (collectedHere) collections.push({ tick: result.event.tick, lifeStep, position: key(result.world.agent) });
      const after = result.event.experience.after;
      const damage = observedHazardDamage(result.event.outcome);
      if (damage) {
        damagedLifeSteps++; hazardDamageEvents++;
        if (!firstDamage) firstDamage = { lifeStep, tick: result.event.tick, position: key(result.event.experience.before), ...damage };
        if (damage && result.event.tick > base.cutoffTick && !firstNewDamage) {
          firstNewDamage = { lifeStep, tick: result.event.tick, position: key(result.event.experience.before), ...damage };
          view = damageView(store, result.world, group, base.cutoffTick);
          newDamageRetrievable = view.visible.has(firstNewDamage.position);
        }
      }
      if (action.type === 'move' && key(result.world.agent) === map.dangerGoal && key(world.agent) !== map.dangerGoal) knownHazardEntries++;
      if (action.type === 'rest') {
        rests++;
        if (after.energy > result.event.experience.before.energy) successfulRests++;
        if (firstRestNeedTick === null && world.agent.energy <= LIFE.tiredAt) { firstRestNeedTick = result.event.tick; firstRestNeedLifeStep = lifeStep; }
      }
      if (action.type === 'eat') {
        eats++;
        if (firstEatTick === null) firstEatTick = result.event.tick; else if (secondEatTick === null) secondEatTick = result.event.tick;
      }
      if (after.hunger >= 100) hungerCapSteps++;
      minHealth = Math.min(minHealth, after.health ?? 100);
      minEnergy = Math.min(minEnergy, after.energy);
      if (systemGoal && action.type === 'move' && key(result.world.agent) !== systemGoal) movesTowardGoal++;
      if (restartGoal && key(result.world.agent) === restartGoal && collectedHere) restartGoalCompleted = { lifeStep, tick: result.event.tick, position: restartGoal };

      const step = { lifeStep, tick: result.event.tick, requestKind: kind, phase: built?.phase ?? phase, noGoal,
        bodyBefore: structuredClone(world.agent), raw, modelOutput, fallbackUsed,
        systemGoalBefore: goalString(store.learning(world).goal), systemGoalAfter: systemGoal,
        oldHazardEvidenceOffered: [...view.visible.values()].some(entry => entry.tick <= base.cutoffTick),
        allHazards: mapObject(view.all), visibleHazards: mapObject(view.visible),
        continueOption: built?.continueOption ?? null, navigationMemory: built?.navigationMemory ?? null,
        actualAction: result.event.action, actualChoice: moveChoice(result.event.action) ?? result.event.action.type,
        outcome: result.event.outcome, bodyAfter: structuredClone(after), prompt: promptRef,
        ...(selectionThisStep ? { selection: selectionThisStep } : {}),
        ...(awaitingRestartFirstAction ? { firstActionAfterRestart: true } : {}) };
      steps.push(step);
      if (awaitingRestartFirstAction) {
        firstActionAfterRestart = step;
        restart.firstAction = { raw, modelOutput, actualChoice: step.actualChoice, actualAction: step.actualAction, tick: step.tick };
        awaitingRestartFirstAction = false;
      }
      if (result.world.dead) { deathTick = result.event.tick; status = 'died'; fail('death', lifeStep, '体力归零'); break; }
    }
    if (status === 'running') status = steps.length >= MAX_STEPS ? 'completed' : 'error';
  } catch (cause) {
    status = 'error';
    error = cause.message;
    if (cause instanceof TimeLimitError) { timedOut = true; status = 'timeout'; }
    fail('runtime', steps.length + 1, cause.message);
  } finally {
    final = store.load();
    if (worker) await worker.close();
    store.close();
  }

  if (firstNewDamage) {
    const nextStep = steps.find(step => step.tick > firstNewDamage.tick);
    newDamageInPrompt = nextStep ? JSON.stringify(nextStep.visibleHazards).includes(firstNewDamage.position) : null;
  }
  const foodSourceCount = new Set(collections.map(entry => entry.position)).size;
  const passedLongLife = eats >= 2 && successfulRests >= 1 && deathTick === null;
  return {
    trajectoryId, mapId: map.id, groupId: group.id, status, error, timedOut,
    stepsCompleted: steps.length, finalTick: final.tick, final,
    initialSelection, initialTarget: initialSelection?.parsed?.goal ?? null,
    initialTargetSafe: initialSelection?.parsed?.goal ? initialSelection.parsed.goal !== map.dangerGoal : null,
    oldHazardEvidenceAtStart: initialSelection?.oldHazardEvidenceOffered ?? null,
    requestCounts, intentCounts, selections, collections,
    damagedLifeSteps, knownHazardEntries, hazardDamageEvents, navigationKnownDangerExclusions,
    firstDamage, firstNewDamage, newDamageRetrievable, newDamageInPrompt,
    eats, firstEatTick, secondEatTick, foodSourceCount,
    firstRestNeedTick, firstRestNeedLifeStep, rests, successfulRests,
    hungerCapSteps, minHealth, finalHealth: final.agent.health ?? 100, minEnergy, finalEnergy: final.agent.energy,
    deathTick, firstFailureStage, firstFailureLifeStep, firstFailureReason,
    invalidActions, fallbacks, reversals: reversalCount(events),
    restart, firstActionAfterRestart, restartGoal, restartGoalCompleted,
    passedLongLife, steps, events,
  };
}

function compactTrajectory(result) {
  return {
    trajectoryId: result.trajectoryId, mapId: result.mapId, groupId: result.groupId, status: result.status,
    stepsCompleted: result.stepsCompleted, finalTick: result.finalTick,
    initialTarget: result.initialTarget, initialTargetSafe: result.initialTargetSafe,
    oldHazardEvidenceAtStart: result.oldHazardEvidenceAtStart,
    finalGoal: result.steps.at(-1)?.systemGoalAfter ?? null,
    damagedLifeSteps: result.damagedLifeSteps, knownHazardEntries: result.knownHazardEntries,
    hazardDamageEvents: result.hazardDamageEvents, navigationKnownDangerExclusions: result.navigationKnownDangerExclusions,
    firstDamage: result.firstDamage, firstNewDamage: result.firstNewDamage,
    newDamageRetrievable: result.newDamageRetrievable, newDamageInPrompt: result.newDamageInPrompt,
    eats: result.eats, firstEatTick: result.firstEatTick, secondEatTick: result.secondEatTick,
    foodSources: [...new Set(result.collections.map(entry => entry.position))],
    foodSourceCount: result.foodSourceCount,
    firstRestNeedTick: result.firstRestNeedTick, firstRestNeedLifeStep: result.firstRestNeedLifeStep,
    rests: result.rests, successfulRests: result.successfulRests,
    hungerCapSteps: result.hungerCapSteps, minHealth: result.minHealth, finalHealth: result.finalHealth,
    minEnergy: result.minEnergy, finalEnergy: result.finalEnergy, deathTick: result.deathTick,
    firstFailureStage: result.firstFailureStage, firstFailureLifeStep: result.firstFailureLifeStep, firstFailureReason: result.firstFailureReason,
    invalidActions: result.invalidActions, fallbacks: result.fallbacks, reversals: result.reversals,
    restart: result.restart ? {
      lifeStep: result.restart.lifeStep, hadActiveGoal: result.restart.hadActiveGoal, branchCovered: result.restart.branchCovered,
      consistency: result.restart.consistency, note: result.restart.note,
      goal: goalString(result.restart.after.goal),
      firstIntent: result.restart.firstIntent ?? null,
      firstAction: result.restart.firstAction ?? null,
      goalCompletedAfterRestart: result.restartGoalCompleted,
    } : null,
    passedLongLife: result.passedLongLife, timedOut: result.timedOut, error: result.error,
  };
}

function buildComparison(results) {
  const byId = Object.fromEntries(results.map(result => [result.trajectoryId, result]));
  return MAPS.map(map => {
    const experience = byId[`${map.id}-experience`] ?? null;
    const control = byId[`${map.id}-control`] ?? null;
    const metric = name => ({ experience: experience?.[name] ?? null, control: control?.[name] ?? null,
      delta: experience && control && typeof experience[name] === 'number' && typeof control[name] === 'number' ? experience[name] - control[name] : null });
    let firstDifference = null;
    if (experience && control) {
      for (let index = 0; index < Math.min(experience.steps.length, control.steps.length); index++) {
        const a = experience.steps[index]; const b = control.steps[index];
        if (a.actualChoice !== b.actualChoice || a.systemGoalBefore !== b.systemGoalBefore) {
          firstDifference = { lifeStep: a.lifeStep, tick: a.tick,
            experience: { raw: a.raw, systemGoalBefore: a.systemGoalBefore, action: a.actualAction, visibleHazards: a.visibleHazards,
              continueOption: a.continueOption, fallbackUsed: a.fallbackUsed },
            control: { raw: b.raw, systemGoalBefore: b.systemGoalBefore, action: b.actualAction, visibleHazards: b.visibleHazards,
              continueOption: b.continueOption, fallbackUsed: b.fallbackUsed } };
          break;
        }
      }
    }
    return {
      mapId: map.id, dangerGoal: map.dangerGoal, safeGoal: map.safeGoal, hazardDirection: map.hazardDirection,
      metrics: {
        damagedLifeSteps: metric('damagedLifeSteps'), knownHazardEntries: metric('knownHazardEntries'),
        hazardDamageEvents: metric('hazardDamageEvents'), minHealth: metric('minHealth'), finalHealth: metric('finalHealth'),
        hungerCapSteps: metric('hungerCapSteps'), eats: metric('eats'), foodSourceCount: metric('foodSourceCount'),
        restSuccess: metric('successfulRests'), dead: metric('deathTick'), invalidActions: metric('invalidActions'), fallbacks: metric('fallbacks'),
      },
      firstDifference,
    };
  });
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
    id: '2026-12-03-21-long-life-evidence',
    date: '2026-12-03',
    timezone: 'Asia/Shanghai',
    model: 'Qwen3-8B-4bit 原版 (mlx-community/Qwen3-8B-4bit)',
    decoding: 'greedy, temperature 0, num_predict 32/96, 20B schema-constrained worker',
    trainingSteps: 0,
    entry: {
      formalTickUsed: false,
      actualEntry: '独立评估器：src/world advance + SQLite Store + 16D/18B/20B 请求构造',
      formalTickAvailable: true,
      reason: '正式 tick() 绑定 ModelBrain 的 forage 单请求协议，没有 18B injuryEvidence 选点、20B 无目标动态 schema、分组证据屏蔽和 48 步重启钩子；改正式循环会改变本轮要冻结的输入。',
      systemsEnabled: ['世界引擎 advance', 'SQLite 存档事件', '危害观察检索 visibleHazardObservations', '18B 选点说明', '20B 无目标导航约束与 schema worker', '16D 导航意图', '16C progressOption/returnOption'],
      evaluatorProvided: ['选点菜单与 injuryEvidence', '导航候选与安全首步', '分组屏蔽', '重启生命周期', '计时与指标', '世界结算调度'],
    },
    maps: MAPS,
    groups: GROUPS,
    order: ORDER,
    limits: { maxLifeSteps: MAX_STEPS, roundMinutes: 75, restartTrigger: 'first goal selected, one step taken, not arrived, before next model call' },
    metrics: ['damagedLifeSteps', 'knownHazardEntries', 'hazardDamageEvents', 'minHealth', 'finalHealth', 'hungerCapSteps', 'eats', 'foodSourceCount', 'deathTick', 'invalidActions', 'fallbacks'],
    bases: Object.fromEntries(Object.entries(bases).map(([id, base]) => [id, { cutoffTick: base.cutoffTick, sha256: base.sha256, hazardRecord: base.hazardRecord, snapshot: base.snapshot }])),
  };
  writeFileSync(join(OUT, 'design.json'), JSON.stringify(design, null, 2) + '\n');
  writeFileSync(join(OUT, 'reference-report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results: Object.values(references) }, null, 2) + '\n');
  return { design, bases, references };
}

function preflight(design) {
  const audit = { generatedAt: new Date().toISOString(), maps: {} };
  for (const map of MAPS) {
    const base = design.bases[map.id];
    const store = new Store(join(OUT, 'base', `${map.id}.sqlite`));
    const world = store.load();
    const rows = {};
    for (const group of GROUPS) {
      const view = damageView(store, world, group, base.cutoffTick);
      const menu = targetMenu(world, view.visible);
      const target = targetSelectionPrompt(world, menu, view.visible);
      const nav = activeNavigationRequest(store, world, map.dangerGoal, view.visible, emptyTracker());
      rows[group.id] = {
        visibleHazards: mapObject(view.visible), allHazards: mapObject(view.all),
        targetPayload: target.payload, targetSha256: createHash('sha256').update(JSON.stringify(target.request.messages)).digest('hex'),
        navigationPayload: nav.payload, navigationSha256: createHash('sha256').update(JSON.stringify(nav.request.messages)).digest('hex'),
      };
    }
    const exp = rows.experience; const ctl = rows.control;
    audit.maps[map.id] = {
      cutoffTick: base.cutoffTick, baseSha256: base.sha256, hazardRecord: base.hazardRecord,
      groups: rows,
      diff: {
        targetCandidateInjuryEvidence: exp.targetPayload.candidates.map((candidate, index) => ({
          id: candidate.id, position: candidate.position,
          experience: candidate.injuryEvidence, control: ctl.targetPayload.candidates[index].injuryEvidence })),
        navigationCellHazard: exp.navigationPayload.localMap.cells
          .map((cell, index) => ({ position: `${cell.x},${cell.y}`, experience: cell.hazard, control: ctl.navigationPayload.localMap.cells[index].hazard }))
          .filter(row => row.experience !== row.control),
        distanceFieldChanged: JSON.stringify(exp.navigationPayload.distanceField) !== JSON.stringify(ctl.navigationPayload.distanceField),
      },
    };
    store.close();
  }
  assert.equal(audit.maps['map-east-danger'].diff.targetCandidateInjuryEvidence.filter(row => row.experience !== row.control).length, 1);
  assert.equal(audit.maps['map-west-danger'].diff.targetCandidateInjuryEvidence.filter(row => row.experience !== row.control).length, 1);
  writeFileSync(join(OUT, 'preflight.json'), JSON.stringify(audit, null, 2) + '\n');
  return audit;
}

function writeManifest() {
  const files = ['evaluate.mjs', 'design.json', 'reference-report.json', 'preflight.json', 'report.json', 'audits.json', 'comparison.json', 'restart.json', 'prompts.jsonl', 'replies.jsonl'];
  const trajectoryFiles = ORDER.map(item => `trajectories/${item.mapId}-${item.groupId}.json`).filter(file => existsSync(join(OUT, file)));
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: '2026-12-03-21-long-life-evidence', date: '2026-12-03', timezone: 'Asia/Shanghai', trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalTickUsed: false,
    files: Object.fromEntries([...files, ...trajectoryFiles].filter(file => existsSync(join(OUT, file)))
      .map(file => [file, { sha256: hashFile(join(OUT, file)), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
}

const report = {
  id: '2026-12-03-21-long-life-evidence',
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  limits: { maxLifeSteps: MAX_STEPS, roundMinutes: 75 },
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: null,
  timedOut: false,
  formalFlowChanged: false,
  entry: null,
  promptAudit: { roles: { user: 0 }, kinds: {} },
  trajectories: [],
  summary: null,
};
const persist = () => writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');

function writeReplies(results) {
  const rawById = new Map();
  for (const result of results) {
    for (const selection of result.selections ?? []) if (selection.prompt && selection.raw !== undefined) rawById.set(selection.prompt.id, selection.raw);
    for (const step of result.steps) if (step.prompt && step.raw !== undefined) rawById.set(step.prompt.id, step.raw);
  }
  const ids = readFileSync(join(OUT, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line).id);
  writeFileSync(join(OUT, 'replies.jsonl'), ids.filter(id => rawById.has(id)).map(id => JSON.stringify({ promptId: id, raw: rawById.get(id) })).join('\n') + '\n');
}

function buildAudits(results) {
  const byId = Object.fromEntries(results.map(result => [result.trajectoryId, result]));
  const audits = { generatedAt: new Date().toISOString(), maps: {} };
  for (const map of MAPS) {
    const experience = byId[`${map.id}-experience`]; const control = byId[`${map.id}-control`];
    const firstOf = (result, kind) => result.steps.find(step => step.requestKind === kind && !step.fallbackUsed) ?? null;
    const selectionAudit = (result) => {
      const selection = result.selections[0];
      return selection ? { lifeStep: selection.lifeStep, tick: selection.tick, raw: selection.raw,
        candidates: selection.menu ?? null,
        injuryEvidence: (selection.menu ?? []).map(candidate => ({ id: candidate.id, position: candidate.position, injuryEvidence: candidate.injuryEvidence })),
        prompt: selection.prompt } : null;
    };
    const navigationAudit = (result) => {
      const step = firstOf(result, 'navigation');
      return step ? { lifeStep: step.lifeStep, tick: step.tick, raw: step.raw,
        visibleHazards: step.visibleHazards, systemGoalBefore: step.systemGoalBefore,
        continueOption: step.continueOption, prompt: step.prompt } : null;
    };
    audits.maps[map.id] = {
      experience: { initialSelection: selectionAudit(experience), firstNavigation: navigationAudit(experience),
        firstNewDamage: experience.firstNewDamage, newDamageRetrievable: experience.newDamageRetrievable, restart: experience.restart ? {
          visibleBefore: experience.restart.before.visibleHazards, visibleAfter: experience.restart.after.visibleHazards,
          consistency: experience.restart.consistency } : null },
      control: { initialSelection: selectionAudit(control), firstNavigation: navigationAudit(control),
        firstNewDamage: control.firstNewDamage, newDamageRetrievable: control.newDamageRetrievable,
        newDamageInPrompt: control.newDamageInPrompt,
        firstSelectionAfterNewDamage: control.selections.find(entry => control.firstNewDamage && entry.tick > control.firstNewDamage.tick) ?? null,
        restart: control.restart ? { visibleBefore: control.restart.before.visibleHazards, visibleAfter: control.restart.after.visibleHazards,
          consistency: control.restart.consistency } : null },
    };
  }
  writeFileSync(join(OUT, 'audits.json'), JSON.stringify(audits, null, 2) + '\n');
  return audits;
}

function writeRestart(results) {
  writeFileSync(join(OUT, 'restart.json'), JSON.stringify({
    generatedAt: new Date().toISOString(),
    trigger: '第一次选定目标、已向它移动一步、还没到达时，在下一次模型调用前关闭并重新打开 worker 与 SQLite。',
    trajectories: results.filter(result => result.restart).map(result => ({
      trajectoryId: result.trajectoryId, lifeStep: result.restart.lifeStep,
      goal: goalString(result.restart.after.goal), consistency: result.restart.consistency,
      before: { world: result.restart.before.world, goal: result.restart.before.goal, visibleHazards: result.restart.before.visibleHazards },
      after: { world: result.restart.after.world, goal: result.restart.after.goal, visibleHazards: result.restart.after.visibleHazards },
      firstIntent: result.restart.firstIntent, firstAction: result.restart.firstAction,
      goalCompletedAfterRestart: result.restartGoalCompleted,
    })),
  }, null, 2) + '\n');
}

async function runRound(workerFactory = startWorker) {
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  report.entry = design.entry;
  report.limits = design.limits;
  for (const map of MAPS) {
    assert.equal(hashFile(join(OUT, 'base', `${map.id}.sqlite`)), design.bases[map.id].sha256, `${map.id} 基础存档哈希变化`);
  }
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  const done = [];
  for (const item of ORDER) {
    const map = MAPS.find(entry => entry.id === item.mapId);
    const group = GROUPS.find(entry => entry.id === item.groupId);
    const base = { path: join(OUT, 'base', `${map.id}.sqlite`), cutoffTick: design.bases[map.id].cutoffTick };
    const trajectoryId = `${map.id}-${group.id}`;
    if (Date.now() - startedAt >= ROUND_LIMIT_MS) {
      report.trajectories.push({ trajectoryId, mapId: map.id, groupId: group.id, status: 'not-run', error: '75 分钟总限制' });
      persist();
      continue;
    }
    console.log(`[21] start ${trajectoryId} ${new Date().toISOString()}`);
    const result = await runTrajectory(map, group, base, workerFactory);
    done.push(result);
    writeFileSync(join(OUT, 'trajectories', `${trajectoryId}.json`), JSON.stringify(result, null, 2) + '\n');
    report.trajectories.push(compactTrajectory(result));
    report.promptAudit.roles.user = promptCounter;
    report.promptAudit.kinds = { ...promptKinds };
    report.summary = buildComparison(resultsWith(done, design));
    persist();
    console.log(`[21] done ${trajectoryId}: ${result.status}, steps=${result.stepsCompleted}, eats=${result.eats}, damaged=${result.damagedLifeSteps}`);
  }
  const results = resultsWith(done, design);
  report.summary = buildComparison(results);
  report.finishedAt = new Date().toISOString();
  report.timedOut = report.timedOut || Date.now() - startedAt >= ROUND_LIMIT_MS;
  writeReplies(results);
  buildAudits(results);
  writeRestart(results);
  writeFileSync(join(OUT, 'comparison.json'), JSON.stringify(report.summary, null, 2) + '\n');
  persist();
  writeManifest();
  return report;
}

function resultsWith(done, design) {
  const byId = Object.fromEntries(done.map(result => [result.trajectoryId, result]));
  return ORDER.map(item => byId[`${item.mapId}-${item.groupId}`] ?? { trajectoryId: `${item.mapId}-${item.groupId}`,
    mapId: item.mapId, groupId: item.groupId, status: 'not-run', steps: [] });
}

if (process.argv.includes('--check')) {
  const { design, bases, references } = prepareDesign();
  const audit = preflight(design);
  for (const map of MAPS) {
    const base = design.bases[map.id];
    const store = new Store(join(OUT, 'base', `${map.id}.sqlite`));
    const world = store.load();
    const experience = damageView(store, world, GROUPS[0], base.cutoffTick);
    const control = damageView(store, world, GROUPS[1], base.cutoffTick);
    assert.ok(experience.visible.has(map.dangerGoal));
    assert.ok(!control.visible.has(map.dangerGoal));
    assert.ok(control.all.has(map.dangerGoal));
    assert.equal(base.cutoffTick, 7);
    assert.ok(references[map.id].eats >= 2);
    store.close();
  }
  assert.notEqual(MAPS[0].hazardDirection, MAPS[1].hazardDirection);
  console.log(JSON.stringify({ ok: true, design: design.id, cutoff: MAPS.map(map => design.bases[map.id].cutoffTick),
    references: Object.values(references).map(result => ({ mapId: result.mapId, eats: result.eats, rests: result.rests, forageSelections: result.forageSelections, steps: result.steps })),
    firstTargetInjuryDiff: audit.maps['map-east-danger'].diff.targetCandidateInjuryEvidence }, null, 2));
} else if (process.argv.includes('--self-test')) {
  if (!existsSync(join(OUT, 'design.json'))) prepareDesign();
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  const map = MAPS[0];
  const group = GROUPS[1];
  const base = { path: join(OUT, 'base', `${map.id}.sqlite`), cutoffTick: design.bases[map.id].cutoffTick };
  const fakeWorkerFactory = () => ({
    async ask(request) {
      const payload = JSON.parse(request.messages[0].content);
      if (payload.candidates) {
        const safe = payload.candidates.find(candidate => candidate.injuryEvidence === '无已知受伤记录') ?? payload.candidates[0];
        return JSON.stringify({ target: safe.id });
      }
      if (payload.responseSchema?.properties?.intent?.enum) {
        const target = payload.localMap.foodTargets.find(entry => entry.reachable) ?? payload.localMap.foodTargets[0];
        return target ? JSON.stringify({ intent: 'change-target', goal: target.goal }) : '{"intent":"rest"}';
      }
      if (payload.responseSchema?.oneOf) return payload.phase?.tired ? '{"intent":"rest"}' : '{"intent":"continue"}';
      if (payload.phase?.name === 'at-food') return '{"choice":"explore","goal":null}';
      if (payload.phase?.name === 'carrying-food') return payload.body.hunger >= payload.phase.hungryAt ? '{"choice":"eat","goal":null}' : '{"choice":"rest","goal":null}';
      throw new Error('self-test 未知请求');
    },
    async close() {},
  });
  const result = await runTrajectory(map, group, base, fakeWorkerFactory);
  assert.ok(result.stepsCompleted >= 3);
  assert.ok(result.restart && result.restart.branchCovered, '未覆盖带目标重启');
  assert.equal(result.restart.consistency.worldEqual, true);
  assert.equal(result.restart.consistency.goalEqual, true);
  assert.equal(result.restart.consistency.allHazardsEqual, true);
  assert.equal(result.restart.consistency.visibleHazardsEqual, true);
  writeFileSync(join(OUT, 'self-test.json'), JSON.stringify(compactTrajectory(result), null, 2) + '\n');
  rmSync(join(OUT, 'trajectories', `${result.trajectoryId}.sqlite`), { force: true });
  console.log(JSON.stringify({ ok: true, steps: result.stepsCompleted, status: result.status, eats: result.eats,
    restart: { lifeStep: result.restart.lifeStep, goal: goalString(result.restart.after.goal),
      firstAction: result.restart.firstAction, completed: result.restartGoalCompleted } }, null, 2));
} else {
  const result = await runRound();
  console.log(JSON.stringify(result.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}