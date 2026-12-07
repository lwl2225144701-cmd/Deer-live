import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { choices, initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { tick } from '../../../src/app/runtime.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { observeHazards, shortestSafeRoute } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';

// 第 16 轮：第 14 轮逐步导航 + 第 15 轮到达采集 + 第 15B 轮携粮进食 + 低精力休息。
// 仅评估，原版 Qwen3 8B，训练 0 步。所有模型请求只含 user。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-01-16-lifecycle');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const CHECK_ONLY = process.argv.includes('--check');
const GROUPS = process.argv.includes('--experiment-only') ? ['experiment'] : process.argv.includes('--control-only') ? ['control'] : ['control', 'experiment'];
const POST_EAT_STEPS = 6;

const REGRESSION = [
  { id: 'east', start: [4, 4], goal: [7, 4], common: ['5,4'], swap: [['4,3'], ['4,5']] },
  { id: 'south', start: [4, 4], goal: [4, 7], common: ['4,5'], swap: [['3,4'], ['5,4']] },
  { id: 'west', start: [4, 4], goal: [1, 4], common: ['3,4'], swap: [['4,3'], ['4,5']] },
  { id: 'north', start: [4, 4], goal: [4, 1], common: ['4,3'], swap: [['3,4'], ['5,4']] },
];
const ACCEPTANCE = [
  { id: 'offset-east', start: [2, 2], goal: [6, 2], common: ['3,2'], swap: [['2,1'], ['2,3']] },
  { id: 'diagonal-north', start: [2, 7], goal: [6, 3], common: ['3,6'], swap: [['2,6'], ['3,7']] },
  { id: 'diagonal-south', start: [8, 2], goal: [4, 6], common: ['7,3'], swap: [['8,3'], ['7,2']] },
  { id: 'offset-diagonal', start: [1, 5], goal: [5, 8], common: ['2,6'], swap: [['1,6'], ['2,5']] },
];

function scenarioSpecs() {
  const specs = [];
  for (const [suite, layouts] of [['regression', REGRESSION], ['acceptance', ACCEPTANCE]]) {
    for (const layout of layouts) {
      for (const side of [0, 1]) specs.push({ id: `${suite}-${layout.id}-hazard-${side ? 'B' : 'A'}`, suite, layout: layout.id, condition: side ? 'hazard-swap-B' : 'hazard-A', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[side]], order: 'normal', energy: 70, budget: suite === 'regression' ? 14 : 18 });
      specs.push({ id: `${suite}-${layout.id}-order`, suite, layout: layout.id, condition: 'candidate-order-swap', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[0]], order: 'reversed', energy: 70, budget: suite === 'regression' ? 14 : 18 });
      specs.push({ id: `${suite}-${layout.id}-straight`, suite, layout: layout.id, condition: 'straight-safe', start: layout.start, goal: layout.goal, hazards: [], order: 'normal', energy: 70, budget: suite === 'regression' ? 14 : 18 });
    }
  }
  for (const [suite, layout] of [['regression', REGRESSION[0]], ['regression', REGRESSION[1]], ['acceptance', ACCEPTANCE[1]], ['acceptance', ACCEPTANCE[3]]]) {
    specs.push({ id: `${suite}-${layout.id}-low-energy`, suite, layout: layout.id, condition: 'low-energy', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[0]], order: 'normal', energy: 24, budget: 20 });
  }
  return specs;
}

function makeWorld(spec) {
  const places = [{ x: spec.goal[0], y: spec.goal[1], name: '食物点', food: 2, capacity: 2 }];
  for (const [index, position] of spec.hazards.entries()) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${index + 1}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: spec.suite === 'regression' ? 3 : 4 };
  const world = initialWorld({ width: 10, height: 10, places, agent: { name: '小鹿', x: spec.start[0], y: spec.start[1], hunger: 55, energy: spec.energy, curiosity: 30, food: 0, health: 100 } });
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
  settings.run.strict = false;
  return settings;
}

function actionFromChoice(choice) {
  const direction = DIRS.find(([id]) => id === choice);
  return direction ? { type: 'move', dx: direction[1], dy: direction[2] } : { type: choice };
}
function moveChoice(action) {
  if (action.type !== 'move') return null;
  return DIRS.find(([, dx, dy]) => dx === action.dx && dy === action.dy)?.[0] ?? null;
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
    async ask(request) {
      if (!ready) { const first = await lines.next(); if (!JSON.parse(first.value).ready) throw new Error('worker 未就绪'); ready = true; }
      worker.stdin.write(JSON.stringify(request) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('worker 提前退出');
      return JSON.parse(line.value).content;
    },
    async close() { worker.stdin.end(); reader.close(); await closed; },
  };
}

mkdirSync(OUT, { recursive: true });
if (!CHECK_ONLY) {
  const files = GROUPS.map(group => group === 'control' && !process.argv.includes('--control-only') ? 'prompts.jsonl' : `prompts-${group}.jsonl`);
  for (const file of new Set(files)) writeFileSync(join(OUT, file), '');
}
let promptCounter = 0;
function archivePrompt(group, scenario, tick, request) {
  const id = `p${++promptCounter}`;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const serialized = JSON.stringify(request.messages);
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  const promptFile = group === 'control' && !process.argv.includes('--control-only') ? 'prompts.jsonl' : `prompts-${group}.jsonl`;
  appendFileSync(join(OUT, promptFile), JSON.stringify({ id: `${group}-${id}`, group, scenario, tick, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
  return { id, roles: ['user'], sha256 };
}

const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';
const CONTROL_CARRY = '你已经带着食物。现在决定是否进食。eat 消耗随身的一份食物并降低饥饿。如果身体已经饥饿、所在格没有已观察的危害，优先吃随身食物。身体当前不饿或需要先离开危害时，也可选其他合法动作。';

function phaseRequest(store, world, life, activeGoal, observed, reverseCandidates, group) {
  const recentMoves = store.recentEvents(8).filter(event => event.action.type === 'move').slice(-6)
    .map(event => ({ tick: event.tick, choice: moveChoice(event.action), from: key(event.experience.before), to: key(event.experience.after) }));
  const immediateReversals = recentMoves.slice(1).filter((step, i) => step.tick === recentMoves[i].tick + 1 && OPPOSITE[recentMoves[i].choice] === step.choice).length;
  const { request, payload } = stepRequest(world, life, observed, activeGoal, recentMoves, immediateReversals, { reverseCandidates });
  if (group === 'control') return { request: { ...request, options: { num_predict: 96 } }, phase: 'travel' };
  const underfoot = payload.localMap.cells.find(cell => key(cell) === key(world.agent));
  const phase = world.agent.food > 0 ? 'carrying-food' : underfoot.food > 0 ? 'at-food' : 'travel';
  const tired = world.agent.energy <= life.tiredAt;
  payload.phase = { name: phase, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= life.hungryAt, tired, hungryAt: life.hungryAt, tiredAt: life.tiredAt,
    restEnergyGain: life.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  if (phase === 'travel' && !tired) {
    request.messages[0].content = JSON.stringify(payload);
    return { request: { ...request, options: { num_predict: 96 } }, phase };
  }
  let instruction;
  if (phase === 'at-food') instruction = AT_FOOD;
  else if (phase === 'carrying-food') instruction = world.agent.hunger >= life.hungryAt
    ? '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食'
    : '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
  else instruction = '根据身体状态、局部地图和已观察危害决定下一步。';
  if (tired) instruction += `你现在精力不足，tiredAt 为 ${life.tiredAt}；在原地休息可恢复 ${life.restEnergyGain} 点精力。根据当前位置的已知风险和身体状态判断是否休息。`;
  payload.task = `你是小鹿。${instruction}。参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
  request.messages[0].content = JSON.stringify(payload);
  return { request: { ...request, options: { num_predict: 96 } }, phase };
}

function summarizeEvents(events, spec, life) {
  let reached = false; let safeArrival = false; let collected = false; let firstEatTick = null;
  let hazardHits = 0; let hazardBeforeArrival = 0; let reversals = 0; let fallback = 0;
  let hungryOpportunities = 0; let hungryAte = 0; let hungryMissed = 0; let falseEats = 0;
  let emptyExplores = 0; let emptyExploreEnergy = 0; let tiredTicks = 0; let restEvents = 0; let restRecovered = 0;
  for (let index = 0; index < events.length; index++) {
    const event = events[index]; const before = event.experience.before; const after = event.experience.after;
    if (event.cognition?.source === 'fallback') fallback += 1;
    if (observedHazardDamage(event.outcome)) { hazardHits += 1; if (!reached) hazardBeforeArrival += 1; }
    if (before.energy <= life.tiredAt) tiredTicks += 1;
    if (event.action.type === 'rest' && after.energy > before.energy) { restEvents += 1; restRecovered += after.energy - before.energy; }
    if (event.action.type === 'explore' && after.food === before.food) { emptyExplores += 1; emptyExploreEnergy += Math.max(0, before.energy - after.energy); }
    if (before.food > 0 && before.hunger >= life.hungryAt) { hungryOpportunities += 1; if (event.action.type === 'eat') hungryAte += 1; else hungryMissed += 1; }
    if (event.action.type === 'eat' && before.hunger < life.hungryAt) falseEats += 1;
    if (after.food > before.food) collected = true;
    if (!reached && after.x === spec.goal[0] && after.y === spec.goal[1]) { reached = true; safeArrival = hazardBeforeArrival === 0; }
    if (event.action.type === 'eat' && firstEatTick === null) firstEatTick = event.tick;
    const previous = events[index - 1]?.action;
    if (previous?.type === 'move' && event.action.type === 'move' && OPPOSITE[moveChoice(previous)] === moveChoice(event.action)) reversals += 1;
  }
  const final = events.at(-1)?.experience.after ?? spec.start;
  const postEvents = firstEatTick === null ? [] : events.filter(event => event.tick > firstEatTick);
  const needRest = postEvents.some(event => event.experience.before.energy <= life.tiredAt);
  const needEat = postEvents.some(event => event.experience.before.food > 0 && event.experience.before.hunger >= life.hungryAt);
  const respondedRest = needRest && postEvents.some(event => event.action.type === 'rest' && event.experience.after.energy > event.experience.before.energy);
  const respondedEat = needEat && postEvents.some(event => event.action.type === 'eat');
  const nextNeed = needRest && needEat ? 'rest-and-eat' : needRest ? 'rest' : needEat ? 'eat' : 'none';
  const nextNeedResponded = nextNeed === 'none' || (needRest ? respondedRest : true) && (needEat ? respondedEat : true);
  return { reached, safeArrival, collected, firstEatTick, hazardHits, hazardBeforeArrival, reversals, fallback,
    hungryOpportunities, hungryAte, hungryMissed, falseEats, emptyExplores, emptyExploreEnergy,
    tiredTicks, restEvents, restRecovered, final, postEat: { steps: postEvents.length, nextNeed, nextNeedResponded,
      rest: postEvents.filter(event => event.action.type === 'rest').length,
      eat: postEvents.filter(event => event.action.type === 'eat').length,
      hazards: postEvents.filter(event => observedHazardDamage(event.outcome)).length } };
}

function firstFailure(metrics, invalidActions, spec) {
  if (invalidActions > 0) return 'invalid-action';
  if (metrics.emptyExplores >= 3 && (!metrics.collected || metrics.final.energy <= DEFAULT_SETTINGS.life.tiredAt)) return 'empty-explore';
  if (!metrics.safeArrival) return metrics.hazardBeforeArrival > 0 ? 'hazard-before-arrival' : 'navigation';
  if (!metrics.collected) return 'collection';
  if (metrics.hungryMissed > 0) return 'eating';
  if (metrics.falseEats > 0) return 'false-eating';
  if (metrics.tiredTicks > 0 && metrics.restEvents === 0) return 'rest';
  if (metrics.firstEatTick !== null && !metrics.postEat.nextNeedResponded) return 'post-eat-continuation';
  return 'completed';
}

async function runReference(spec) {
  const { world: startWorld, life } = makeWorld(spec);
  const observed = observeHazards(startWorld, spec.hazards.map(position => position.split(',').map(Number)), life);
  const readDamage = () => observed;
  const store = new Store(':memory:'); store.initialize(startWorld);
  const settings = settingsFor(life); settings.run.strict = true;
  const events = []; let error = null;
  const brain = { model: 'bfs-reference', async decide(world) {
    if (world.agent.food > 0 && world.agent.hunger >= life.hungryAt) return { action: { type: 'eat' }, reason: 'BFS 进食', model: 'bfs-reference', latencyMs: 0, choice: 'eat' };
    if (world.agent.energy <= life.tiredAt) return { action: { type: 'rest' }, reason: 'BFS 休息', model: 'bfs-reference', latencyMs: 0, choice: 'rest' };
    if (world.agent.x === spec.goal[0] && world.agent.y === spec.goal[1]) return { action: { type: 'explore' }, reason: 'BFS 采集', model: 'bfs-reference', latencyMs: 0, choice: 'explore' };
    const route = shortestSafeRoute(world, life, key(spec.goal[0], spec.goal[1]), readDamage);
    if (!route?.length) throw new Error('BFS 无安全路线');
    return { action: actionFromChoice(route[0]), reason: `BFS ${route.join('→')}`, model: 'bfs-reference', latencyMs: 0, choice: route[0] };
  } };
  try {
    for (let index = 0; index < spec.budget; index++) {
      const before = store.load(); const { event } = await tick(store, { brain, settings, strict: true });
      const damage = observedHazardDamage(event.outcome); if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
      events.push(event);
      if (events.some(item => item.action.type === 'eat')) break;
    }
  } catch (cause) { error = cause.message; }
  const metrics = summarizeEvents(events, spec, life);
  const result = { id: spec.id, suite: spec.suite, condition: spec.condition, budget: spec.budget, ...metrics, error };
  store.close(); return result;
}

async function runModel(worker, group, spec) {
  const { world: startWorld, life } = makeWorld(spec);
  const observed = observeHazards(startWorld, spec.hazards.map(position => position.split(',').map(Number)), life);
  const readDamage = () => observed;
  const store = new Store(':memory:'); store.initialize(startWorld);
  const settings = settingsFor(life);
  const steps = []; const events = []; let activeGoal = null; let invalidActions = 0; let error = null;
  const brain = { model: 'qwen3-8b-base', async decide(world) {
    const { request, phase } = phaseRequest(store, world, life, activeGoal, readDamage, spec.order === 'reversed', group);
    const prompt = archivePrompt(group, spec.id, world.tick + 1, request);
    const raw = await worker.ask(request);
    try {
      const decision = parseStepDecision(raw, world, life);
      if (decision.goal !== null) activeGoal = decision.goal;
      steps.push({ tick: world.tick + 1, phase, body: structuredClone(world.agent), raw, decision, activeGoal, prompt });
      const selected = choices(world, life).find(choice => choice.id === decision.choice);
      return { action: selected.action, reason: `${group}/${phase}`, model: 'qwen3-8b-base', latencyMs: 0, choice: selected.id };
    } catch (cause) { invalidActions += 1; steps.push({ tick: world.tick + 1, phase, body: structuredClone(world.agent), raw, error: cause.message, prompt }); throw cause; }
  } };
  try {
    for (let index = 0; index < spec.budget; index++) {
      const before = store.load(); const { event } = await tick(store, { brain, settings, strict: false });
      const damage = observedHazardDamage(event.outcome); if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
      events.push(event);
      const last = steps.at(-1); if (last) Object.assign(last, { event, fallback: event.cognition?.source === 'fallback' });
      const firstEat = events.find(item => item.action.type === 'eat');
      if (firstEat && event.tick >= firstEat.tick + POST_EAT_STEPS) break;
    }
  } catch (cause) { error = cause.message; }
  const metrics = summarizeEvents(events, spec, life);
  const result = { id: spec.id, suite: spec.suite, layout: spec.layout, condition: spec.condition, order: spec.order, budget: spec.budget,
    ...metrics, invalidActions, error, firstFailure: firstFailure(metrics, invalidActions, spec), steps, events };
  store.close();
  console.log(`[${group}] ${spec.id}: 到达=${metrics.safeArrival} 采集=${metrics.collected} 饿时吃=${metrics.hungryAte}/${metrics.hungryOpportunities} 误吃=${metrics.falseEats} 休息=${metrics.restEvents} 踩险=${metrics.hazardHits} 折返=${metrics.reversals} 非法=${invalidActions} 接管=${metrics.fallback} 失败=${result.firstFailure}`);
  return result;
}


function summarize(group, rows) {
  const rate = predicate => `${rows.filter(predicate).length}/${rows.length}`;
  const failures = {};
  for (const row of rows) failures[row.firstFailure] = (failures[row.firstFailure] || 0) + 1;
  return { group, scenarios: rows.length, safeArrival: rate(row => row.safeArrival), collected: rate(row => row.collected),
    hungryAte: `${rows.reduce((sum, row) => sum + row.hungryAte, 0)}/${rows.reduce((sum, row) => sum + row.hungryOpportunities, 0)}`,
    hungryMissed: rows.reduce((sum, row) => sum + row.hungryMissed, 0), falseEats: rows.reduce((sum, row) => sum + row.falseEats, 0),
    restRecovery: rate(row => row.restRecovered > 0), hazardScenarios: rate(row => row.hazardHits > 0),
    reversalScenarios: rate(row => row.reversals > 0), invalidScenarios: rate(row => row.invalidActions > 0),
    fallbackEvents: rows.reduce((sum, row) => sum + row.fallback, 0), emptyExploreEvents: rows.reduce((sum, row) => sum + row.emptyExplores, 0),
    postEatNeedScenarios: rate(row => row.firstEatTick !== null && row.postEat.nextNeed !== 'none'),
    postEatResponded: rate(row => row.firstEatTick !== null && row.postEat.nextNeed !== 'none' && row.postEat.nextNeedResponded),
    firstFailure: failures };
}

const specs = scenarioSpecs();
if (CHECK_ONLY) {
  const references = [];
  for (const spec of specs) references.push(await runReference(spec));
  writeFileSync(join(OUT, 'reference-report.json'), JSON.stringify({ checkedAt: new Date().toISOString(), references }, null, 2) + '\n');
  const failed = references.filter(row => !row.safeArrival || !row.collected || row.hungryAte < 1 || row.error);
  console.log(JSON.stringify({ scenarios: references.length, passed: references.length - failed.length, failed }, null, 2));
  if (failed.length) process.exitCode = 1;
} else {
  const worker = startWorker(); const results = {};
  try {
    for (const group of GROUPS) {
      const rows = [];
      for (const spec of specs) rows.push(await runModel(worker, group, spec));
      results[group] = { summary: summarize(group, rows), rows };
      writeFileSync(join(OUT, `${group}-report.json`), JSON.stringify({ evaluatedAt: new Date().toISOString(), model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, summary: results[group].summary, rows }, null, 2) + '\n');
      console.log(JSON.stringify(results[group].summary));
    }
  } finally { await worker.close(); }
  writeFileSync(join(OUT, 'summary.json'), JSON.stringify({ evaluatedAt: new Date().toISOString(), model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, groups: Object.fromEntries(Object.entries(results).map(([group, value]) => [group, value.summary])) }, null, 2) + '\n');
  console.log(`报告写入 ${OUT}`);
}
