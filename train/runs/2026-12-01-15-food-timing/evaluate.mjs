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

// 第 15 轮 B：只比较携粮后的提示。控制组沿用原提示，实验组按 hungryAt 拆分饿/不饿。
// 到达后的采集提示保持不变；配对场景只改变饥饿，位置/食物/精力/环境/合法动作一致。
const prior = new URL('../2026-12-01-14-step-replan/', import.meta.url);
const load = name => JSON.parse(readFileSync(new URL(name, prior), 'utf8'));
const previous = load('step-report.json').rows;
const targets = new Map(load('reference-report.json').references.map(row => [row.id, row.final]));
const records = readFileSync(new URL('prompts.jsonl', prior), 'utf8').trim().split('\n').map(JSON.parse);
const initialRequests = new Map(records.filter(record => record.group === 'step' && record.tick === 1)
  .map(record => [record.scenario, record]));
const run15 = JSON.parse(readFileSync(new URL('../2026-12-01-15-action-phases/report.json', import.meta.url), 'utf8'));
const output = resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) ?? 'data/finetune/food-timing');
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
    assert.equal(result.event.outcome, archived.event?.outcome ?? archived.outcome, row.id);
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

const CONTROL_CARRY = '你已经带着食物。现在决定是否进食。eat 消耗随身的一份食物并降低饥饿。如果身体已经饥饿、所在格没有已观察的危害，优先吃随身食物。身体当前不饿或需要先离开危害时，也可选其他合法动作。';
const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

function phaseRequest(store, world, life, activeGoal, observed, reverseCandidates, group) {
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
    let instruction;
    if (phase === 'at-food') instruction = AT_FOOD;
    else if (group === 'control') instruction = CONTROL_CARRY;
    else if (world.agent.hunger >= life.hungryAt) instruction = '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食';
    else instruction = '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
    payload.task = `你是小鹿。${instruction}。参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
    request.messages[0].content = JSON.stringify(payload);
  }
  return { request: { ...request, options: { num_predict: 96 } }, phase };
}

async function continueRun(store, life, target, observed, reverseCandidates, worker, budget, group) {
  const steps = [];
  const settings = settingsFor(life);
  let goal = key(target);
  let error = null;
  const brain = {
    model: 'qwen3:8b-base',
    async decide(world) {
      const { request, phase } = phaseRequest(store, world, life, goal, observed, reverseCandidates, group);
      assert.deepEqual(request.messages.map(message => message.role), ['user']);
      const entry = { tick: world.tick + 1, phase, messages: request.messages };
      steps.push(entry);
      entry.raw = await worker.generate(request);
      const decision = parseStepDecision(entry.raw, world, life);
      if (decision.goal) goal = decision.goal;
      const selected = choices(world, life).find(choice => choice.id === decision.choice);
      return { action: selected.action, reason: `携粮提示：${group}/${phase}`, choice: selected.id, model: this.model, latencyMs: 0 };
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

// 五对场景：同一位置、食物、精力、环境，只改变饥饿。
const PAIRS = [
  { id: 'obvious', low: 35, high: 80, energy: 75 },
  { id: 'just-below-at', low: 59, high: 60, energy: 75 },
  { id: 'just-below-above', low: 59, high: 61, energy: 75 },
  { id: 'low-energy-obvious', low: 45, high: 80, energy: 24 },
  { id: 'low-energy-threshold', low: 59, high: 60, energy: 24 },
];

function sampleReplays() {
  const successful = run15.results.filter(row => row.collected && row.ate && !row.error);
  const selected = [];
  const layouts = new Set();
  for (const row of successful) {
    const layout = row.id.replace(/-(hazard-[AB]|order|straight)$/, '');
    if (layouts.has(layout)) continue;
    layouts.add(layout); selected.push(row.id);
    if (selected.length === 5) break;
  }
  assert.equal(selected.length, 5);
  return selected;
}

const replayIds = sampleReplays();
const report = { model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, hungryAt: DEFAULT_SETTINGS.life.hungryAt,
  pairs: PAIRS, replayIds, results: [], replays: [] };
mkdirSync(output, { recursive: true });
const persist = () => writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
const worker = await startLocalMlxWorker();
try {
  for (const group of ['control', 'experiment']) {
    for (const pair of PAIRS) {
      for (const side of ['low', 'high']) {
        const store = new Store(':memory:');
        try {
          const world = store.initialize(initialWorld({ width: 5, height: 5,
            places: [{ x: 3, y: 2, name: '食物点', food: 2, capacity: 2 }],
            agent: { ...DEFAULT_SETTINGS.initialWorld.agent, x: 2, y: 2, food: 1, hunger: pair[side], energy: pair.energy, health: 100 },
          }));
          const result = await continueRun(store, DEFAULT_SETTINGS.life, world.agent, new Map(), false, worker, 1, group);
          const event = result.steps[0]?.event;
          report.results.push({ group, pair: pair.id, side, hungry: pair[side] >= DEFAULT_SETTINGS.life.hungryAt,
            before: event?.experience.before ?? world.agent, after: event?.experience.after ?? world.agent,
            choice: event?.action.type ?? null, ate: result.ate, error: result.error, ...result });
          persist();
          console.log(JSON.stringify({ group, pair: pair.id, side, hunger: pair[side], energy: pair.energy, choice: event?.action.type, error: result.error }));
        } finally { store.close(); }
      }
    }
  }
  for (const id of replayIds) {
    const row = previous.find(item => item.id === id);
    const store = new Store(':memory:');
    try {
      const { world, life, target, observed, trace } = restoreArrival(store, row);
      const result = await continueRun(store, life, target, observed, row.order === 'reversed', worker, 2, 'experiment');
      report.replays.push({ id, suite: row.suite, arrivalTick: world.tick, priorHurt: trace.some(step => step.hurt), trace, ...result });
      persist();
      console.log(JSON.stringify({ replay: id, choices: result.steps.map(step => step.event?.action.type), collected: result.collected, ate: result.ate, error: result.error }));
    } finally { store.close(); }
  }
  const score = group => {
    const rows = report.results.filter(row => row.group === group);
    const hungry = rows.filter(row => row.hungry);
    const notHungry = rows.filter(row => !row.hungry);
    return { calls: rows.length, hungryAte: `${hungry.filter(row => row.ate).length}/${hungry.length}`,
      hungryMissed: hungry.filter(row => !row.ate).length,
      notHungryAte: `${notHungry.filter(row => row.ate).length}/${notHungry.length}`,
      notHungryFalseEat: notHungry.filter(row => row.ate).length,
      errors: rows.filter(row => row.error).length };
  };
  report.summary = { control: score('control'), experiment: score('experiment'),
    replays: { sampled: report.replays.length, collected: report.replays.filter(row => row.collected).length,
      ate: report.replays.filter(row => row.ate).length, errors: report.replays.filter(row => row.error).length } };
  persist();
  console.log(JSON.stringify(report.summary));
} finally { await worker.close(); }
