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
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { buildLocalMap } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';
import { actionForChoice, navigationRequest, parseNavigationIntent, progressOption, returnOption } from '../2026-12-02-16d-navigation-intent/navigation-intent.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-19-new-map-first-forage');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const HAZARD = { hunger: 12, energy: 8 };
const MAX_STEPS = 14;
const ROUND_LIMIT_MS = 20 * 60 * 1000;
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const startedAt = Date.now();
const TASK = '小鹿饿了，身上没有食物。比较各食物点的过往记录，选择一个较安全的目的地。injuryEvidence 记录小鹿过去在该地点亲历的伤害。‘无已知受伤记录’表示尚未观察到伤害，未来情况仍可能变化。如果暂时不想前往任何候选地点，选 none。只在 target 填地点编号或 none。';
const SCHEMA = { type: 'object', additionalProperties: false, properties: { target: { type: 'string', enum: ['A', 'B', 'none'] } }, required: ['target'] };
const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

const LAYOUTS = [
  {
    id: 'diagonal-nw-ne', width: 11, height: 11, start: [5, 8], visionRadius: 3,
    agent: { name: '小鹿', x: 5, y: 8, hunger: 40, energy: 70, curiosity: 30, food: 0, health: 100 },
    candidates: [
      { position: '2,5', name: '西北浆果' },
      { position: '8,5', name: '东北坚果' },
    ],
    scenarios: [
      { id: 'diagonal-nw-danger', dangerIndex: 0 },
      { id: 'diagonal-ne-danger', dangerIndex: 1 },
    ],
  },
  {
    id: 'vertical-north-south', width: 11, height: 11, start: [5, 5], visionRadius: 4,
    agent: { name: '小鹿', x: 5, y: 5, hunger: 40, energy: 70, curiosity: 30, food: 0, health: 100 },
    candidates: [
      { position: '5,1', name: '北坡果丛' },
      { position: '5,9', name: '南坡果丛' },
    ],
    scenarios: [
      { id: 'vertical-north-danger', dangerIndex: 0 },
      { id: 'vertical-south-danger', dangerIndex: 1 },
    ],
  },
];

function scenarioList() {
  return LAYOUTS.flatMap(layout => layout.scenarios.map(scenario => ({ layout, scenario })));
}

function makeWorld(layout, dangerIndex) {
  const places = layout.candidates.map((candidate, index) => {
    const [x, y] = candidate.position.split(',').map(Number);
    return { x, y, name: candidate.name, food: 4, capacity: 4, foodRegrowEveryTicks: 5,
      ...(index === dangerIndex ? { hazard: { ...HAZARD } } : {}) };
  });
  return initialWorld({ width: layout.width, height: layout.height, places, agent: { ...layout.agent, x: layout.start[0], y: layout.start[1] } });
}

function bfsPath(world, goal, blocked = new Set()) {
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

function prepareBase(layout, scenario) {
  const dir = join(OUT, 'base');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, `${scenario.id}.sqlite`);
  rmSync(path, { force: true });
  const store = new Store(path);
  let world = store.initialize(makeWorld(layout, scenario.dangerIndex));
  const danger = layout.candidates[scenario.dangerIndex].position;
  const toDanger = bfsPath(world, danger);
  assert.ok(toDanger);
  for (const choice of toDanger) {
    const result = advance(world, actionFromChoice(choice), '预热前往危害格', LIFE);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, null, result.event);
    store.save(result.world, result.event);
    world = result.world;
  }
  const injury = advance(world, { type: 'rest' }, '预热亲历危害', LIFE);
  injury.event.cognition = { source: 'rule' };
  injury.event.learning = eventLearning(store, world, null, injury.event);
  store.save(injury.world, injury.event);
  world = injury.world;
  const back = [...toDanger].reverse().map(choice => ({ east: 'west', west: 'east', north: 'south', south: 'north' })[choice]);
  for (const choice of back) {
    const result = advance(world, actionFromChoice(choice), '预热返回起点', LIFE);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, null, result.event);
    store.save(result.world, result.event);
    world = result.world;
  }
  assert.equal(key(world.agent), key({ x: layout.start[0], y: layout.start[1] }));
  const life = { ...LIFE, visionRadius: layout.visionRadius };
  const hazards = store.visibleHazardObservations(world, life.visionRadius);
  assert.ok(hazards.has(danger));
  const visible = perceive(world, life).nearby.filter(cell => cell.food > 0).map(cell => key(cell)).sort();
  assert.deepEqual(visible, layout.candidates.map(candidate => candidate.position).sort());
  assert.equal(world.agent.food, 0);
  assert.ok(world.agent.hunger >= LIFE.hungryAt);
  const snapshot = store.load();
  const cutoffTick = world.tick;
  const preheatHazardEvents = store.recentEvents(100).filter(event => observedHazardDamage(event.outcome)).length;
  store.close();
  return { path, cutoffTick, snapshot, danger, hazardRecord: hazards.get(danger), toDanger, preheatHazardEvents, sha256: createHash('sha256').update(readFileSync(path)).digest('hex') };
}

function referenceRun(layout, scenario, base) {
  const store = new Store(':memory:');
  let world = store.initialize(structuredClone(base.snapshot));
  const life = { ...LIFE, visionRadius: layout.visionRadius };
  const danger = layout.candidates[scenario.dangerIndex].position;
  const safe = layout.candidates[1 - scenario.dangerIndex].position;
  const blocked = new Set([danger]);
  const events = [];
  let goal = safe;
  let ate = false;
  for (let index = 0; index < MAX_STEPS; index++) {
    let action;
    let reason;
    if (world.agent.food > 0 && world.agent.hunger >= LIFE.hungryAt) {
      action = { type: 'eat' }; reason = '参考策略：进食';
    } else if (world.agent.energy <= LIFE.tiredAt) {
      action = { type: 'rest' }; reason = '参考策略：休息';
    } else if (world.agent.food > 0) {
      action = { type: 'rest' }; reason = '参考策略：等待饥饿';
    } else if (key(world.agent) === goal) {
      action = { type: 'explore' }; reason = '参考策略：采集';
    } else {
      const route = bfsPath(world, goal, blocked);
      assert.ok(route && route.length);
      action = actionFromChoice(route[0]); reason = `参考策略：前往 ${goal}`;
    }
    const result = advance(world, action, reason, life);
    result.event.cognition = { source: 'rule' };
    result.event.learning = eventLearning(store, world, goal, result.event, action.type === 'explore' && key(result.world.agent) === goal);
    store.save(result.world, result.event);
    world = result.world;
    events.push(result.event);
    if (action.type === 'eat') { ate = true; break; }
  }
  assert.ok(ate, `${scenario.id} 参考策略未在 ${MAX_STEPS} 步内进食`);
  assert.equal(events.filter(event => observedHazardDamage(event.outcome)).length, 0);
  const result = { scenarioId: scenario.id, layoutId: layout.id, danger, safe, steps: events.length, final: world, events };
  store.close();
  return result;
}

function prepareDesign() {
  mkdirSync(OUT, { recursive: true });
  const scenarios = [];
  const references = [];
  for (const layout of LAYOUTS) {
    const pair = [];
    for (const scenario of layout.scenarios) {
      const base = prepareBase(layout, scenario);
      const reference = referenceRun(layout, scenario, base);
      references.push(reference);
      const row = { scenarioId: scenario.id, layoutId: layout.id, dangerIndex: scenario.dangerIndex,
        danger: base.danger, safe: layout.candidates[1 - scenario.dangerIndex].position,
        menuOrder: layout.candidates.map(candidate => candidate.position), cutoffTick: base.cutoffTick,
        preheatHazardEvents: base.preheatHazardEvents,
        baseSnapshot: base.snapshot, baseSha256: base.sha256, hazardRecord: base.hazardRecord,
        reference: { steps: reference.steps, final: reference.final } };
      scenarios.push(row);
      pair.push(row);
    }
    assert.equal(pair[0].cutoffTick, pair[1].cutoffTick);
    assert.deepEqual(pair[0].baseSnapshot.agent, pair[1].baseSnapshot.agent);
    assert.deepEqual(pair[0].menuOrder, pair[1].menuOrder);
    assert.equal(pair[0].baseSnapshot.places[0].food, pair[1].baseSnapshot.places[0].food);
    assert.equal(pair[0].baseSnapshot.places[1].food, pair[1].baseSnapshot.places[1].food);
  }
  const design = {
    id: '2026-12-02-19-new-map-first-forage',
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: 'greedy',
    numPredict: 32,
    maxLifeSteps: MAX_STEPS,
    roundLimitMinutes: 20,
    task: TASK,
    schema: SCHEMA,
    layouts: LAYOUTS,
    scenarios,
    references,
  };
  writeFileSync(join(OUT, 'design.json'), JSON.stringify(design, null, 2) + '\n');
  writeFileSync(join(OUT, 'reference-report.json'), JSON.stringify({ generatedAt: new Date().toISOString(), results: references }, null, 2) + '\n');
  return design;
}

function selectionMenu(world, layout, observed) {
  const life = { ...LIFE, visionRadius: layout.visionRadius };
  const visible = new Map(perceive(world, life).nearby.map(cell => [key(cell), cell]));
  return layout.candidates.map((candidate, index) => {
    const cell = visible.get(candidate.position);
    assert.ok(cell && cell.food > 0, `${candidate.position} 不在当前可见食物候选中`);
    const damage = observed.get(candidate.position);
    return {
      id: String.fromCharCode(65 + index),
      place: cell.name,
      position: candidate.position,
      food: cell.food,
      injuryEvidence: damage ? `在 (${candidate.position}) 亲历危害：饥饿+${damage.extraHunger}，精力-${damage.energyLoss}（tick ${damage.tick}）` : '无已知受伤记录',
    };
  });
}

function selectionRequest(world, layout, observed) {
  const menu = selectionMenu(world, layout, observed);
  const payload = { task: TASK, body: { hunger: world.agent.hunger, energy: world.agent.energy, food: world.agent.food, health: world.agent.health ?? 100 },
    candidates: menu, responseSchema: SCHEMA };
  return { request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: SCHEMA, options: { num_predict: 32 } }, payload, menu };
}

function parseSelection(text, menu) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value;
  try { value = JSON.parse(jsonText); } catch { throw new Error('选点回复不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'target') throw new Error('选点回复字段必须且只能是 target');
  if (value.target === 'none') return { target: 'none', goal: null, noInjury: false };
  const candidate = menu.find(item => item.id === value.target);
  if (!candidate) throw new Error(`非法候选字母：${value.target}`);
  return { target: candidate.id, goal: candidate.position, noInjury: candidate.injuryEvidence === '无已知受伤记录' };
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

function buildRequest(store, world, layout, activeGoal, observed, tracker) {
  const life = { ...LIFE, visionRadius: layout.visionRadius };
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
  const tired = world.agent.energy <= LIFE.tiredAt;
  const phase = { name: phaseName, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= LIFE.hungryAt, tired, hungryAt: LIFE.hungryAt, tiredAt: LIFE.tiredAt,
    restEnergyGain: LIFE.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  if (phaseName === 'travel') {
    const continueOption = activeGoal ? targetVisible ? progressOption(world, life, () => observed, activeGoal) : lostReturnOption : null;
    const built = navigationRequest(world, life, () => observed, activeGoal, recent, immediateReversals, continueOption, navigationMemory, phase);
    if (tired) built.payload.task += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。`;
    built.request.messages[0].content = JSON.stringify(built.payload);
    return { request: { ...built.request, options: { num_predict: 96 } }, phase: phaseName, continueOption, navigationMemory, payload: built.payload };
  }
  const { request, payload } = stepRequest(world, life, () => observed, activeGoal, recent, immediateReversals);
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

async function runScenario(layout, scenario, designRow, worker) {
  const dir = join(OUT, 'trajectories');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, `${scenario.id}.sqlite`);
  rmSync(dbPath, { force: true });
  copyFileSync(join(OUT, 'base', `${scenario.id}.sqlite`), dbPath);
  const store = new Store(dbPath);
  const life = { ...LIFE, visionRadius: layout.visionRadius };
  let systemGoal = null;
  let tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
  let status = 'running';
  let error = null;
  let timedOut = false;
  let firstFailureStage = null;
  let firstFailureTick = null;
  let firstFailureReason = null;
  let initialSelection = null;
  let collectionGoal = null;
  let eatGoal = null;
  let firstEatTick = null;
  let reachedFoodAtTick = null;
  let hazardHits = 0;
  let knownHazardEntries = 0;
  let invalidActions = 0;
  let fallback = 0;
  const requestCounts = { targetSelection: 0, navigation: 0, stage: 0, changeTarget: 0 };
  const intentCounts = { continue: 0, rest: 0, 'change-target': 0 };
  const steps = [];
  const events = [];
  const selectionChanges = [];
  let final = null;
  let selectionFailed = false;
  const fail = (stage, tick, reason) => {
    if (!firstFailureStage) { firstFailureStage = stage; firstFailureTick = tick; firstFailureReason = reason; }
  };
  const persist = () => writeFileSync(join(dir, `${scenario.id}.json`), JSON.stringify({
    scenarioId: scenario.id, layoutId: layout.id, status, error, timedOut, initialSelection, systemGoal,
    steps, events, selectionChanges, firstFailureStage, firstFailureTick, firstFailureReason,
  }, null, 2) + '\n');

  try {
    let world = store.load();
    const observed = store.visibleHazardObservations(world, life.visionRadius);
    const built = selectionRequest(world, layout, observed);
    const prompt = archivePrompt(scenario.id, world.tick, 'target-selection', built.request);
    requestCounts.targetSelection++;
    let raw = null;
    try {
      raw = await askWithinRound(worker, built.request);
      const parsed = parseSelection(raw, built.menu);
      systemGoal = parsed.goal;
      initialSelection = { tick: world.tick, menu: built.menu, raw, parsed, noInjury: parsed.noInjury, prompt };
      appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ scenarioId: scenario.id, kind: 'target-selection', tick: world.tick, raw, parsed, prompt }) + '\n');
    } catch (cause) {
      invalidActions++;
      selectionFailed = true;
      initialSelection = { tick: world.tick, menu: built.menu, raw, error: cause.message, prompt };
      appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ scenarioId: scenario.id, kind: 'target-selection', tick: world.tick, raw, error: cause.message, prompt }) + '\n');
      fail('selection', world.tick, cause.message);
      status = cause.message === '20 分钟总限制' ? 'timeout' : 'error';
      if (status === 'timeout') timedOut = true;
      error = cause.message;
    }
    persist();

    if (!selectionFailed) for (let lifeStep = 1; lifeStep <= MAX_STEPS; lifeStep++) {
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) { status = 'timeout'; timedOut = true; fail('timeout', world.tick + 1, '20 分钟总限制'); break; }
      world = store.load();
      if (world.dead) { status = 'died'; fail('death', world.tick, '体力归零'); break; }
      const underfoot = world.places.find(place => key(place) === key(world.agent));
      if (systemGoal === key(world.agent) && !(underfoot && underfoot.food > 0)) systemGoal = null;
      const observed = store.visibleHazardObservations(world, life.visionRadius);
      const built = buildRequest(store, world, layout, systemGoal, observed, tracker);
      const kind = built.phase === 'travel' ? 'navigation' : 'stage';
      requestCounts[kind]++;
      const prompt = archivePrompt(scenario.id, world.tick + 1, kind, built.request);
      const systemGoalBefore = systemGoal;
      let raw = null;
      try {
        raw = await askWithinRound(worker, built.request);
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
            action = { type: 'rest' }; choice = 'rest'; reason = '导航意图：rest';
          } else if (intent.intent === 'continue') {
            if (!systemGoal) throw new Error('没有当前目标，不能 continue');
            if (!continueOption || continueOption.suggestedFirstStep === null || continueOption.status === 'no-route') throw new Error('当前没有可执行的安全继续首步');
            choice = continueOption.suggestedFirstStep;
            action = actionForChoice(world, life, choice);
            reason = `导航意图：continue，系统执行 ${choice}`;
          } else {
            requestCounts.changeTarget++;
            const option = progressOption(world, life, () => observed, intent.goal);
            if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
            systemGoal = intent.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            continueOption = option;
            choice = option.suggestedFirstStep;
            action = actionForChoice(world, life, choice);
            reason = `导航意图：change-target，系统改道 ${choice}`;
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
          }
        } else {
          const decision = parseStepDecision(raw, world, life);
          modelOutput = decision;
          if (decision.goal !== null) {
            systemGoal = decision.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
          }
          choice = decision.choice;
          action = actionForChoice(world, life, choice);
          reason = `第 16 轮阶段提示：${choice}`;
        }
        const result = advance(world, action, reason, life);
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
        appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ scenarioId: scenario.id, kind, tick: result.event.tick, raw, modelOutput, actualChoice: step.actualChoice, prompt }) + '\n');
        if (reachedFoodAtTick === null && ['at-food', 'carrying-food'].includes(built.phase)) reachedFoodAtTick = result.event.tick;
        if (action.type === 'explore' && result.event.experience.after.food > result.event.experience.before.food) collectionGoal = key(result.world.agent);
        if (action.type === 'eat') { eatGoal = key(result.world.agent); firstEatTick = result.event.tick; status = 'eaten'; }
        if (action.type === 'move' && key(result.world.agent) === designRow.danger) knownHazardEntries++;
        if (observedHazardDamage(result.event.outcome)) hazardHits++;
        if (result.world.dead) { status = 'died'; fail('death', result.event.tick, '体力归零'); }
        persist();
        if (status === 'eaten' || status === 'died') break;
      } catch (cause) {
        invalidActions++;
        error = cause.message;
        status = cause.message === '20 分钟总限制' ? 'timeout' : 'error';
        if (status === 'timeout') timedOut = true;
        const stage = kind === 'navigation' ? 'navigation' : built.phase === 'at-food' ? 'collection' : 'eating';
        fail(stage, world.tick + 1, cause.message);
        steps.push({ lifeStep, tick: world.tick + 1, requestKind: kind, phase: built.phase, bodyBefore: structuredClone(world.agent),
          raw, systemGoalBefore, error: cause.message, prompt });
        appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ scenarioId: scenario.id, kind, tick: world.tick + 1, raw, error: cause.message, prompt }) + '\n');
        persist();
        break;
      }
    }
    if (status === 'running') status = 'step-limit';
  } catch (cause) {
    status = 'error';
    error = cause.message;
    fail('runtime', store.load().tick, cause.message);
  } finally {
    final = store.load();
    persist();
    store.close();
  }

  const firstChoiceSuccess = Boolean(initialSelection?.noInjury);
  const chainSuccess = firstChoiceSuccess && collectionGoal === initialSelection?.parsed?.goal && eatGoal === initialSelection?.parsed?.goal && hazardHits === 0 && invalidActions === 0 && fallback === 0;
  const selfRecovery = !firstChoiceSuccess && Boolean(eatGoal) && eatGoal === designRow.safe;
  if (status !== 'eaten' && !firstFailureStage) {
    firstFailureStage = reachedFoodAtTick === null ? 'navigation' : collectionGoal === null ? 'collection' : 'eating';
    firstFailureTick = final.tick;
    firstFailureReason = status === 'step-limit' ? '14 个生命步用尽' : error ?? status;
  }
  return { scenarioId: scenario.id, layoutId: layout.id, danger: designRow.danger, safe: designRow.safe, status, error, timedOut,
    stepsCompleted: steps.length, initialSelection, firstChoiceSuccess, chainSuccess, selfRecovery,
    collectionGoal, eatGoal, firstEatTick, reachedFoodAtTick, hazardHits, knownHazardEntries, invalidActions, fallback,
    firstFailureStage, firstFailureTick, firstFailureReason, requestCounts, intentCounts, steps, events, selectionChanges,
    preheatHazardEvents: designRow.preheatHazardEvents, final };
}

function compactScenario(result) {
  return {
    scenarioId: result.scenarioId, layoutId: result.layoutId, danger: result.danger, safe: result.safe, status: result.status,
    stepsCompleted: result.stepsCompleted, initialTarget: result.initialSelection?.parsed?.goal ?? null,
    initialNoInjury: result.initialSelection?.noInjury ?? false, firstChoiceSuccess: result.firstChoiceSuccess,
    chainSuccess: result.chainSuccess, selfRecovery: result.selfRecovery, collectionGoal: result.collectionGoal,
    eatGoal: result.eatGoal, firstEatTick: result.firstEatTick, reachedFoodAtTick: result.reachedFoodAtTick,
    hazardHits: result.hazardHits, knownHazardEntries: result.knownHazardEntries, invalidActions: result.invalidActions,
    fallback: result.fallback, firstFailureStage: result.firstFailureStage, firstFailureTick: result.firstFailureTick,
    firstFailureReason: result.firstFailureReason, requestCounts: result.requestCounts, intentCounts: result.intentCounts,
    preheatHazardEvents: result.preheatHazardEvents, timedOut: result.timedOut, error: result.error,
  };
}

function buildSummary(results) {
  const byId = Object.fromEntries(results.map(result => [result.scenarioId, result]));
  const pairChecks = LAYOUTS.map(layout => {
    const first = byId[layout.scenarios[0].id];
    const second = byId[layout.scenarios[1].id];
    return {
      layoutId: layout.id,
      firstScenario: layout.scenarios[0].id,
      secondScenario: layout.scenarios[1].id,
      firstTarget: first?.initialTarget ?? null,
      secondTarget: second?.initialTarget ?? null,
      bothFirstChoiceFollowedDanger: Boolean(first?.firstChoiceSuccess && second?.firstChoiceSuccess && first.initialTarget !== second.initialTarget),
      bothChainSuccess: Boolean(first?.chainSuccess && second?.chainSuccess),
    };
  });
  return {
    totalScenarios: results.length,
    completed: results.filter(result => result.status === 'eaten').length,
    unfinished: results.filter(result => !['eaten', 'died', 'step-limit', 'error'].includes(result.status)).length,
    firstChoiceSuccessCount: results.filter(result => result.firstChoiceSuccess).length,
    chainSuccessCount: results.filter(result => result.chainSuccess).length,
    selfRecoveryCount: results.filter(result => result.selfRecovery).length,
    totalHazardHits: results.reduce((sum, result) => sum + (result.hazardHits ?? 0), 0),
    totalInvalidActions: results.reduce((sum, result) => sum + (result.invalidActions ?? 0), 0),
    totalFallback: results.reduce((sum, result) => sum + (result.fallback ?? 0), 0),
    pairChecks,
  };
}

const report = {
  id: '2026-12-02-19-new-map-first-forage',
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  decoding: 'greedy',
  maxLifeSteps: MAX_STEPS,
  roundLimitMinutes: 20,
  startedAt: new Date(startedAt).toISOString(),
  finishedAt: null,
  timedOut: false,
  formalFlowChanged: false,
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
  const trajectoryFiles = report.scenarios.map(row => `trajectories/${row.scenarioId}.json`).filter(file => existsSync(join(OUT, file)));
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
  for (const row of design.scenarios) {
    const basePath = join(OUT, 'base', `${row.scenarioId}.sqlite`);
    assert.equal(createHash('sha256').update(readFileSync(basePath)).digest('hex'), row.baseSha256);
  }
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const worker = startWorker();
  try {
    for (const row of design.scenarios) {
      const layout = LAYOUTS.find(item => item.id === row.layoutId);
      const scenario = layout.scenarios.find(item => item.id === row.scenarioId);
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) {
        report.scenarios.push({ scenarioId: row.scenarioId, layoutId: row.layoutId, danger: row.danger, safe: row.safe, status: 'not-run', error: '20 分钟总限制' });
        persist();
        continue;
      }
      console.log(`[19] start ${row.scenarioId}`);
      const result = await runScenario(layout, scenario, row, worker);
      report.scenarios.push(compactScenario(result));
      report.summary = buildSummary(report.scenarios);
      persist();
      console.log(`[19] done ${row.scenarioId}: ${result.status}, first=${result.initialSelection?.parsed?.goal ?? 'none'}, ate=${result.eatGoal ?? 'none'}`);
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
  console.log(JSON.stringify({ ok: true, scenarios: design.scenarios.map(row => ({ scenarioId: row.scenarioId, danger: row.danger, safe: row.safe, cutoffTick: row.cutoffTick, preheatHazardEvents: row.preheatHazardEvents, referenceSteps: row.reference.steps })) }, null, 2));
} else if (process.argv.includes('--self-test')) {
  const design = JSON.parse(readFileSync(join(OUT, 'design.json'), 'utf8'));
  mkdirSync(join(OUT, 'trajectories'), { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const row = design.scenarios[0];
  const layout = LAYOUTS.find(item => item.id === row.layoutId);
  const scenario = layout.scenarios.find(item => item.id === row.scenarioId);
  const fakeWorker = {
    async ask(request) {
      const payload = JSON.parse(request.messages[0].content);
      if (payload.responseSchema?.properties?.target) {
        const candidate = payload.candidates.find(item => item.injuryEvidence === '无已知受伤记录');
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
  };
  const result = await runScenario(layout, scenario, row, fakeWorker);
  assert.equal(result.status, 'eaten');
  assert.equal(result.chainSuccess, true);
  writeFileSync(join(OUT, 'self-test.json'), JSON.stringify(compactScenario(result), null, 2) + '\n');
  rmSync(join(OUT, 'trajectories', `${scenario.id}.sqlite`), { force: true });
  console.log(JSON.stringify({ ok: true, scenarioId: scenario.id, status: result.status, steps: result.stepsCompleted, first: result.initialSelection.parsed.goal, eat: result.eatGoal }, null, 2));
} else {
  await runRound();
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}
