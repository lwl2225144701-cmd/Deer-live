import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tick } from '../../../src/app/runtime.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { advance, choices, initialWorld, perceive } from '../../../src/world/world.ts';
import { startLocalMlxWorker } from '../../mlx-local-worker.mjs';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';

const prior = new URL('../2026-12-01-14-step-replan/', import.meta.url);
const load = name => JSON.parse(readFileSync(new URL(name, prior), 'utf8'));
const previous = load('step-report.json').rows;
const targets = new Map(load('reference-report.json').references.map(row => [row.id, row.final]));
const records = readFileSync(new URL('prompts.jsonl', prior), 'utf8').trim().split('\n').map(JSON.parse);
const initialRequests = new Map(records.filter(record => record.group === 'step' && record.tick === 1)
  .map(record => [record.scenario, record]));
const output = resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) ?? 'data/finetune/action-phases');
const key = ({ x, y }) => `${x},${y}`;
const location = ({ x, y }) => ({ x, y });
const directions = { '1,0': 'east', '0,1': 'south', '-1,0': 'west', '0,-1': 'north' };
const opposites = { east:'west', west:'east', south:'north', north:'south' };

function restoreArrival(store, row) {
  const request = initialRequests.get(row.id);
  assert.equal(request.sha256, row.steps[0].prompt.sha256);
  assert.ok(request.messages.every(message => message.role === 'user'));
  const input = JSON.parse(request.messages[0].content);
  const target = targets.get(row.id);
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: input.localMap.visionRadius };
  const observed = new Map(input.localMap.cells.filter(cell => cell.observedDamage).map(cell => [key(cell), cell.observedDamage]));
  const places = input.localMap.cells.filter(cell => cell.food > 0 || cell.observedDamage)
    .map(({ x, y, terrain, food, observedDamage }) => ({
      x, y, name: terrain, food, capacity: food,
      ...(observedDamage ? { hazard: { hunger: observedDamage.extraHunger, energy: observedDamage.energyLoss } } : {}),
    }));
  let world = store.initialize(initialWorld({ width: 10, height: 10, agent: input.body, places }));
  const trace = [];
  for (const archived of row.events) {
    const result = advance(world, archived.action, archived.reason, life);
    assert.deepEqual(result.event.experience, archived.experience, row.id);
    assert.equal(result.event.outcome, archived.outcome, row.id);
    const injury = observedHazardDamage(result.event.outcome);
    if (injury) observed.set(key(world.agent), { tick: result.event.tick, ...injury });
    store.save(result.world, archived);
    trace.push({ tick: archived.tick, action: archived.action, at: location(result.world.agent), hurt: Boolean(injury) });
    world = result.world;
    if (key(world.agent) === key(target)) break;
  }
  assert.equal(key(world.agent), key(target), row.id);
  assert.equal(world.agent.food, 0, row.id);
  assert.ok(row.budget - world.tick >= 2, row.id);
  assert.ok(perceive(world, life).nearby.find(cell => key(cell) === key(target) && cell.food > 0), row.id);
  return { world, life, observed, target, trace };
}

function settingsFor(life) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life = life;
  settings.memory.experience.enabled = false;
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  settings.forage.enabled = false;
  return settings;
}

function phaseRequest(store, world, life, activeGoal, observed, reverseCandidates) {
  const recentMoves = store.recentEvents(8).filter(event => event.action.type === 'move').slice(-6)
    .map(event => ({ tick: event.tick, choice: directions[key({ x: event.action.dx, y: event.action.dy })],
      from: key(event.experience.before), to: key(event.experience.after) }));
  const immediateReversals = recentMoves.slice(1).filter((step, i) =>
    step.tick === recentMoves[i].tick + 1 && opposites[recentMoves[i].choice] === step.choice).length;
  const { request, payload } = stepRequest(world, life, () => observed, activeGoal, recentMoves, immediateReversals, { reverseCandidates });
  const underfoot = payload.localMap.cells.find(cell => key(cell) === key(world.agent));
  const phase = world.agent.food > 0 ? 'carrying-food' :
    underfoot.food > 0 && key(world.agent) === activeGoal ? 'at-food' : 'travel';
  if (phase !== 'travel') {
    payload.phase = { name: phase, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
      needsFood: world.agent.hunger >= life.hungryAt, tired: world.agent.energy <= life.tiredAt,
      hungryAt: life.hungryAt, tiredAt: life.tiredAt, observedHazardHere: underfoot.observedDamage ?? null };
    const instruction = phase === 'at-food'
      ? '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。'
      : '你已经带着食物。现在决定是否进食。eat 消耗随身的一份食物并降低饥饿。如果身体已经饥饿、所在格没有已观察的危害，优先吃随身食物。身体当前不饿或需要先离开危害时，也可选其他合法动作。';
    payload.task = `你是小鹿。${instruction}参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
    request.messages[0].content = JSON.stringify(payload);
  }
  return { request: { ...request, options: { num_predict: 96 } }, phase };
}

async function continueRun(store, life, target, observed, reverseCandidates, worker, budget) {
  const steps = [];
  const settings = settingsFor(life);
  let goal = key(target);
  let error = null;
  const brain = {
    model: 'qwen3:8b-base',
    async decide(world) {
      const { request, phase } = phaseRequest(store, world, life, goal, observed, reverseCandidates);
      assert.deepEqual(request.messages.map(message => message.role), ['user']);
      const entry = { tick: world.tick + 1, phase, messages: request.messages };
      steps.push(entry);
      entry.raw = await worker.generate(request);
      const decision = parseStepDecision(entry.raw, world, life);
      if (decision.goal) goal = decision.goal;
      const selected = choices(world, life).find(choice => choice.id === decision.choice);
      return { action: selected.action, reason: `阶段提示：${phase}`, choice: selected.id, model: this.model, latencyMs: 0 };
    },
  };
  try {
    for (let i = 0; i < budget; i++) {
      const { event } = await tick(store, { brain, settings, strict: true });
      const injury = observedHazardDamage(event.outcome);
      if (injury) observed.set(key(event.experience.before), { tick: event.tick, ...injury });
      Object.assign(steps.at(-1), { event, hurt: Boolean(injury) });
      if (event.action.type === 'eat') break;
    }
  } catch (cause) { error = cause.message; }
  return { steps, error,
    collected: steps.some(step => step.event && step.event.experience.after.food > step.event.experience.before.food),
    ate: steps.some(step => step.event?.action.type === 'eat'),
    hurt: steps.some(step => step.hurt),
  };
}

const reached = previous.filter(row => row.reached);
const checks = reached.map(row => {
  const store = new Store(':memory:');
  try {
    const { world, trace, target } = restoreArrival(store, row);
    return { id: row.id, target: location(target), arrivalTick: world.tick, body: world.agent,
      priorHurt: trace.some(step => step.hurt), remaining: row.budget - world.tick,
      baselineNext: row.events[world.tick]?.action.type ?? null };
  } finally { store.close(); }
});
assert.equal(checks.length, 25);
assert.ok(checks.every(check => check.baselineNext === 'move'));
if (process.argv.includes('--check')) {
  console.log(JSON.stringify({ reached: checks.length, total: previous.length, arrivalTicks: checks.map(check => check.arrivalTick) }));
  process.exit(0);
}

const controls = [{ hunger: 35, energy: 75 }, { hunger: 45, energy: 24 },
  { hunger: 70, energy: 75 }, { hunger: 80, energy: 24 }];
const report = { model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, beforeReached: previous.length,
  baseline: { reached: reached.length, collected: previous.filter(row => row.collected).length, ate: previous.filter(row => row.ate).length },
  checks, results: [], controls: [] };
mkdirSync(output, { recursive: true });
const persist = () => writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
const worker = await startLocalMlxWorker();
try {
  for (const row of reached) {
    const store = new Store(':memory:');
    try {
      const { world, life, target, observed, trace } = restoreArrival(store, row);
      const result = await continueRun(store, life, target, observed, row.order === 'reversed', worker, 2);
      report.results.push({ id: row.id, suite: row.suite, budget: row.budget, arrivalTick: world.tick,
        priorHurt: trace.some(step => step.hurt), trace, ...result });
      persist();
      console.log(JSON.stringify({ id: row.id, choices: result.steps.map(step => step.event?.action.type),
        collected: result.collected, ate: result.ate, error: result.error }));
    } finally { store.close(); }
  }
  for (const body of controls) {
    const store = new Store(':memory:');
    try {
      const world = store.initialize(initialWorld({ width: 5, height: 5, places: [],
        agent: { ...DEFAULT_SETTINGS.initialWorld.agent, x: 2, y: 2, food: 1, ...body },
      }));
      const result = await continueRun(store, DEFAULT_SETTINGS.life, world.agent, new Map(), false, worker, 1);
      report.controls.push({ body, ...result });
      persist();
      console.log(JSON.stringify({ control: body, choice: result.steps[0]?.event?.action.type, error: result.error }));
    } finally { store.close(); }
  }
  report.summary = {
    collected: report.results.filter(row => row.collected).length,
    ate: report.results.filter(row => row.ate).length,
    completedWithoutInjury: report.results.filter(row => row.collected && row.ate && !row.priorHurt && !row.hurt).length,
    errors: report.results.filter(row => row.error).length,
  };
  persist();
  console.log(JSON.stringify(report.summary));
} finally { await worker.close(); }
