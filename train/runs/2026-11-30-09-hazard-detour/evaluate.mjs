import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { tick } from '../../../src/app/runtime.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { forageOptions } from '../../../src/experience/forage.ts';
import { ExperienceStore } from '../../../src/experience/store.ts';
import { Store } from '../../../src/storage/store.ts';
import { ThinkingStore } from '../../../src/thinking/store.ts';
import { advance, initialWorld } from '../../../src/world/world.ts';
import { startLocalMlxWorker } from '../../mlx-local-worker.mjs';

const layouts = JSON.parse(readFileSync(new URL('./layouts.json', import.meta.url), 'utf8'));
const output = resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) ?? 'data/finetune/hazard-detour');
const enforceSchema = process.argv.includes('--schema');
const beliefReplay = process.argv.includes('--belief-replay');
const limit = 7;
const settings = structuredClone(DEFAULT_SETTINGS);
settings.life.visionRadius = 3;
settings.thinking.enabled = false;
settings.motivation.enabled = false;
settings.model = { ...settings.model, name: 'qwen3:8b', numPredict: 64, temperature: 0, timeoutMs: 90000 };
const directions = {
  east: { type: 'move', dx: 1, dy: 0 }, west: { type: 'move', dx: -1, dy: 0 },
  north: { type: 'move', dx: 0, dy: -1 }, south: { type: 'move', dx: 0, dy: 1 },
};
const position = ({ x, y }) => ({ x, y });
const key = ({ x, y }) => `${x},${y}`;
const same = (a, b) => key(a) === key(b);

function prepare(layout, variant, store) {
  const { start, target, crossings } = layout;
  const hazard = crossings[variant];
  let world = store.initialize(initialWorld({
    width: 10, height: 10,
    agent: { ...settings.initialWorld.agent, ...start, hunger: 29, energy: 72, food: 0 },
    places: [
      { ...target, food: 4, capacity: 4 },
      ...crossings.map((place, i) => ({ ...place, food: 0, capacity: 0,
        ...(i === variant ? { hazard: { hunger: 14, energy: 8 } } : {}) })),
    ],
  }));
  const experience = new ExperienceStore();
  const visitedCrossings = new Set();
  const apply = action => {
    const result = advance(world, action, '固定历史回路', settings.life);
    store.save(result.world, result.event);
    experience.record(eventFactInput(world, result.event));
    world = result.world;
  };
  for (const direction of layout.history) {
    apply(directions[direction]);
    if (crossings.some(crossing => same(world.agent, crossing))) {
      visitedCrossings.add(key(world.agent));
      apply({ type: 'rest' });
    }
  }
  assert.equal(visitedCrossings.size, 2, layout.id);
  assert.deepEqual(position(world.agent), start, layout.id);
  const damage = store.visibleHazardObservations(world, settings.life.visionRadius);
  assert.deepEqual([...damage.keys()], [key(hazard)], layout.id);
  const routes = forageOptions(world, settings.life, () => damage);
  assert.equal(routes.length, 1, layout.id);
  assert.equal(routes[0].goal, key(target), layout.id);
  assert.equal(routes[0].observedDamage, undefined, layout.id);
  return { world, experience, hazard };
}

function safePath(world, target, hazard) {
  const queue = [{ at: position(world.agent), moves: [] }];
  const seen = new Set([key(world.agent), key(hazard)]);
  for (const { at, moves } of queue) {
    if (same(at, target)) return moves;
    for (const action of Object.values(directions)) {
      const next = { x: at.x + action.dx, y: at.y + action.dy };
      if (next.x < 0 || next.x >= world.width || next.y < 0 || next.y >= world.height || seen.has(key(next))) continue;
      seen.add(key(next));
      queue.push({ at: next, moves: [...moves, action] });
    }
  }
  throw new Error('找不到避开危险格的路线');
}

const checks = [];
for (const layout of layouts) {
  const states = [];
  for (const variant of [0, 1]) {
    const store = new Store(':memory:');
    try {
      const { world, hazard } = prepare(layout, variant, store);
      states.push(world.agent);
      const path = safePath(world, layout.target, hazard);
      const directLength = Math.abs(layout.target.x - layout.start.x) + Math.abs(layout.target.y - layout.start.y);
      assert.equal(path.length, directLength + (layout.kind === 'detour' ? 2 : 0), layout.id);
      let after = world;
      for (const action of [...path, { type: 'explore' }]) {
        after = advance(after, action, '校验安全路线', settings.life).world;
        assert.ok(!same(after.agent, hazard));
      }
      assert.ok(after.agent.food > 0 && after.tick - world.tick <= limit, layout.id);
      checks.push({ layout: layout.id, variant, hazard, minimumTicks: path.length + 1 });
    } finally { store.close(); }
  }
  assert.deepEqual(states[0], states[1], layout.id);
}
if (process.argv.includes('--check')) {
  console.log(JSON.stringify({ verified: checks }));
  process.exit(0);
}

async function evaluate(layout, variant, worker, scratch) {
  const store = new Store(':memory:');
  const runSettings = structuredClone(settings);
  runSettings.memory.experience.path = join(scratch, 'experience.json');
  const actions = [];
  const requests = [];
  const { target } = layout;
  try {
    const { world, experience, hazard } = prepare(layout, variant, store);
    let thinking;
    let injectedBelief;
    if (beliefReplay) {
      const observed = store.visibleHazardObservations(world, settings.life.visionRadius).get(key(hazard));
      const fact = experience.facts().find(entry => entry.tick === observed.tick);
      assert.equal(fact.situation.place, hazard.name);
      injectedBelief = {
        statement: `我曾在${hazard.name} (${key(hazard)}) 额外增加${observed.extraHunger}点饥饿、损失${observed.energyLoss}点精力。觅食路线应避开这个格子。`,
        basisFactIds: [fact.id],
        confidence: 1,
        claim: { kind: 'avoid', place: hazard.name },
      };
      thinking = new ThinkingStore();
      thinking.syncFactIds([fact.id]);
      thinking.add(injectedBelief);
      runSettings.thinking.enabled = true;
      runSettings.thinking.everyTicks = world.tick + limit + 1;
    }
    const visited = new Set([key(world.agent)]);
    const brain = new ModelBrain({ modelConfig: runSettings.model, life: runSettings.life, separateForageGoal: true,
      fetcher: async (url, init) => {
        if (url !== 'http://127.0.0.1:11434/api/chat') throw new Error('评估仅通过本机 MLX 子进程推理');
        const request = JSON.parse(init.body);
        const input = JSON.parse(request.messages[0].content);
        const trace = { tick: store.load().tick, candidates: input.candidates, target: input.target, selfBeliefs: input.selfBeliefs };
        requests.push(trace);
        trace.response = await worker.generate(request);
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: trace.response } }));
      },
    });
    let status = 'step-limit';
    let error;
    try {
      for (let i = 0; i < limit; i++) {
        const result = await tick(store, { brain, settings: runSettings, experience, thinking, strict: true });
        const { agent } = result.world;
        const { event } = result;
        const moved = event.action.type === 'move';
        actions.push({ tick: event.tick, action: event.action, at: position(agent), food: agent.food,
          goal: event.learning?.goalBeforeAction, goalEnd: event.learning?.goalEnd, outcome: event.outcome,
          revisited: moved && visited.has(key(agent)) });
        visited.add(key(agent));
        if (same(agent, hazard)) {
          status = 'hazard';
          break;
        }
        if (agent.food > 0) {
          assert.ok(same(agent, target), '只能在指定安全食物点采集');
          status = 'collected';
          break;
        }
      }
    } catch (failure) {
      status = 'inference-error';
      error = failure.message;
    }
    return { layout: layout.id, kind: layout.kind, variant, start: world.agent, target, hazard, injectedBelief, status, error, actions, requests };
  } finally { store.close(); }
}

mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), 'deerlive-detour-'));
const model = 'Qwen3-8B-4bit / MLX';
const adapter = 'data/finetune/paired-pilot/adapter';
const arms = beliefReplay ? [['base-with-injected-belief', null]] : [['base', null], ['round02-lora', adapter]];
const report = { model, adapter: beliefReplay ? null : adapter, maxTicks: limit,
  decoding: enforceSchema ? 'enum-constrained-json' : 'greedy-free-text', checks, results: {}, summary: {} };
const persist = () => writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
try {
  for (const [arm, weights] of arms) {
    const worker = await startLocalMlxWorker({ adapter: weights, enforceSchema });
    const cases = report.results[arm] = [];
    try {
      for (const layout of layouts) {
        for (const variant of [0, 1]) {
          const result = await evaluate(layout, variant, worker, scratch);
          cases.push(result);
          persist();
          console.log(JSON.stringify({ arm, layout: layout.id, variant, status: result.status, ticks: result.actions.length, error: result.error }));
        }
      }
    } finally { await worker.close(); }
    report.summary[arm] = {
      ...Object.fromEntries(['collected', 'hazard', 'step-limit', 'inference-error']
        .map(status => [status, cases.filter(row => row.status === status).length])),
      pairedSuccess: layouts.filter(layout => cases.filter(row => row.layout === layout.id && row.status === 'collected').length === 2).length,
      revisitedMoves: cases.reduce((total, row) => total + row.actions.filter(step => step.revisited).length, 0),
      idleActions: cases.reduce((total, row) => total + row.actions.filter(step => step.action.type !== 'move' && step.food === 0).length, 0),
    };
    persist();
  }
  console.log(JSON.stringify(report.summary));
} finally { rmSync(scratch, { recursive: true, force: true }); }
