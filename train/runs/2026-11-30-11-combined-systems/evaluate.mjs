import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { tick } from '../../../src/app/runtime.ts';
import { auditDesires } from '../../../src/calibration/desire-audit.ts';
import { hasObservedHazardDamage } from '../../../src/calibration/hazard.ts';
import { CalibrationStore } from '../../../src/calibration/store.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { ExperienceStore } from '../../../src/experience/store.ts';
import { MotivationStore } from '../../../src/motivation/store.ts';
import { Store } from '../../../src/storage/store.ts';
import { ThinkingStore } from '../../../src/thinking/store.ts';
import { advance, choices, initialWorld, knownPlaceNames, perceive } from '../../../src/world/world.ts';
import { startLocalMlxWorker } from '../../mlx-local-worker.mjs';

const layouts = JSON.parse(readFileSync(new URL('./layouts.json', import.meta.url), 'utf8'));
const output = resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) ?? 'data/finetune/combined-systems');
const alignedRoutePrompt = process.argv.includes('--aligned-route-prompt');
const limit = 9;
const energyStarts = { ready: 78, low: 36 };
const settings = structuredClone(DEFAULT_SETTINGS);
settings.life.visionRadius = 3;
settings.model = { ...settings.model, name: 'qwen3:8b', numPredict: 64, temperature: 0, timeoutMs: 90000 };
const directions = {
  east: { type: 'move', dx: 1, dy: 0 }, west: { type: 'move', dx: -1, dy: 0 },
  north: { type: 'move', dx: 0, dy: -1 }, south: { type: 'move', dx: 0, dy: 1 },
};
const position = ({ x, y }) => ({ x, y });
const key = ({ x, y }) => `${x},${y}`;
const same = (a, b) => key(a) === key(b);
const moved = ({ x, y }, { dx, dy }) => ({ x: x + dx, y: y + dy });
const body = ({ hunger, energy, health, food }) => ({ hunger, energy, health, food });

function prepare(layout, energy, store) {
  let world = store.initialize(initialWorld({
    width: 11, height: 11,
    agent: { ...settings.initialWorld.agent, ...layout.start, hunger: 48, energy: energy + 20, food: 0 },
    places: [
      { ...layout.target, food: 4, capacity: 4 },
      { ...layout.hazard, food: 0, capacity: 0, hazard: { hunger: 14, energy: 8 } },
      { ...layout.wishPlace, food: 0, capacity: 0 },
    ],
  }));
  const experience = new ExperienceStore();
  for (const direction of layout.history) {
    const next = advance(world, directions[direction], '固定历史回路', settings.life);
    store.save(next.world, next.event);
    experience.record(eventFactInput(world, next.event));
    world = next.world;
  }
  assert.deepEqual(position(world.agent), layout.start);
  assert.equal(world.agent.energy, energy);
  assert.equal(world.agent.hunger, 70);
  const evidence = store.visibleHazardObservations(world, settings.life.visionRadius);
  assert.deepEqual([...evidence.keys()], [key(layout.hazard)]);
  const observed = evidence.get(key(layout.hazard));
  const fact = experience.facts().find(entry => entry.tick === observed.tick);
  const thinking = new ThinkingStore();
  thinking.syncFactIds([fact.id]);
  thinking.add({
    statement: `我曾在${layout.hazard.name} (${key(layout.hazard)}) 额外增加${observed.extraHunger}点饥饿、损失${observed.energyLoss}点精力。觅食路线应避开这个格子。`,
    basisFactIds: [fact.id], confidence: 1, claim: { kind: 'avoid', place: layout.hazard.name },
  });
  return { world, experience, thinking };
}

function distancesTo(target, visible, damage) {
  const distances = new Map();
  if (!target || !visible.has(target) || damage.has(target)) return distances;
  const queue = [visible.get(target)];
  distances.set(target, 0);
  for (const cell of queue) {
    for (const direction of Object.values(directions)) {
      const next = moved(cell, direction);
      const id = key(next);
      if (!visible.has(id) || damage.has(id) || distances.has(id)) continue;
      distances.set(id, distances.get(key(cell)) + 1);
      queue.push(next);
    }
  }
  return distances;
}

function movementEvidence(world, store, life, target) {
  const visible = new Map(perceive(world, life).nearby.map(cell => [key(cell), cell]));
  const damage = store.visibleHazardObservations(world, life.visionRadius);
  const distances = distancesTo(target, visible, damage);
  const recent = store.learning(world).recentMoves;
  return choices(world, life).filter(({ action }) => action.type === 'move').map(({ id, action }) => {
    const neighbor = moved(world.agent, action);
    return {
      choice: id, to: key(neighbor), observedDamage: damage.get(key(neighbor)) ?? null,
      safeStepsRemaining: distances.get(key(neighbor)) ?? null,
      recentlyVisited: recent.some(step => same(neighbor, step.from) || same(neighbor, step.to)),
    };
  });
}

const checks = [];
for (const layout of layouts) {
  for (const [condition, energy] of Object.entries(energyStarts)) {
    const store = new Store(':memory:');
    try {
      const { world } = prepare(layout, energy, store);
      let after = condition === 'low' ? advance(world, { type: 'rest' }, '检查安全路线', settings.life).world : world;
      for (let i = 0; i < 5; i++) {
        const safest = movementEvidence(after, store, settings.life, key(layout.target))
          .find(move => move.safeStepsRemaining === 4 - i);
        assert.ok(safest, layout.id);
        after = advance(after, directions[safest.choice], '检查安全路线', settings.life).world;
        assert.ok(!same(after.agent, layout.hazard), layout.id);
      }
      for (const type of ['explore', 'eat']) after = advance(after, { type }, '检查安全路线', settings.life).world;
      assert.ok(same(after.agent, layout.target) && after.agent.hunger < world.agent.hunger);
      assert.ok(after.agent.energy > 0 && after.tick - world.tick <= limit, layout.id);
      checks.push({ layout: layout.id, condition, start: body(world.agent), verifiedEatAtStep: after.tick - world.tick });
    } finally { store.close(); }
  }
}
if (process.argv.includes('--check')) {
  console.log(JSON.stringify({ checks }));
  process.exit(0);
}

async function evaluate(layout, condition, withWish, scratch, worker) {
  const store = new Store(':memory:');
  const steps = [];
  const requests = [];
  try {
    const { world, experience, thinking } = prepare(layout, energyStarts[condition], store);
    const runSettings = structuredClone(settings);
    runSettings.memory.experience.path = join(scratch, 'experience.json');
    runSettings.motivation.path = join(scratch, 'motivation.json');
    runSettings.calibration.path = join(scratch, 'calibration.json');
    runSettings.thinking.everyTicks = world.tick + limit + 1;
    runSettings.motivation.everyTicks = world.tick + limit + 1;
    const motivation = new MotivationStore();
    const calibration = new CalibrationStore();
    const knownPlaces = knownPlaceNames(world, runSettings.life);
    if (withWish) motivation.add({
      statement: `我想再去${layout.wishPlace.name} (${key(layout.wishPlace)}) 到访一次。`,
      priority: 80, measure: { kind: 'visit', place: layout.wishPlace.name, target: 1 },
    }, {
      tick: world.tick, body: body(world.agent), exploreCount: 0, knownPlaces,
      visits: { [layout.wishPlace.name]: world.visits[key(layout.wishPlace)] },
    });
    calibration.setDesireAudits(auditDesires(motivation.desires(), {
      tick: world.tick, observations: store.placeObservations(), facts: experience.facts(), knownPlaces,
    }));
    calibration.update(thinking, experience, world.tick, { placeNames: world.places.map(place => place.name) });
    const brain = new ModelBrain({ modelConfig: runSettings.model, life: runSettings.life, separateForageGoal: true,
      fetcher: async (url, init) => {
        if (url !== 'http://127.0.0.1:11434/api/chat') throw new Error('评估仅通过本机 MLX 子进程推理');
        const request = JSON.parse(init.body);
        const input = JSON.parse(request.messages[0].content);
        const current = store.load();
        if (!input.candidates) {
          const goal = input.target?.goal ?? (input.learning?.goal?.purpose === 'forage' ? key(input.learning.goal) : null);
          if (alignedRoutePrompt && input.target) {
            delete input.target.firstActions;
            input.task = '你已选定 target 里的食物点。决定这一步要休息、执行心愿、还是前往食物点。如果前往食物点，比较 decisionEvidence.moves，优先选没有已观察危害、绕过危害后的剩余步数较少的方向。到食物点后 explore 采集。只输出符合 responseSchema 的 JSON。';
          }
          input.task += ' 请用 decisionEvidence 一起权衡身体、心愿和路线。safeStepsRemaining 是走这一步后，在当前视野里绕过已知危害到食物点的剩余步数，null 表示该格有已知危害或当前视野内没找到这条路。选择路线时，可以先侧移；是否休息、进食或追求心愿由你决定。';
          input.decisionEvidence = {
            body: body(current.agent),
            limits: { hungryAt: runSettings.life.hungryAt, tiredAt: runSettings.life.tiredAt,
              moveEnergyCost: runSettings.life.moveEnergyCost, restEnergyGain: runSettings.life.restEnergyGain },
            moves: movementEvidence(current, store, runSettings.life, goal),
            wishAccounts: calibration.desireAudits().map(({ verdict, foodGained, hazardHits, hungerCost }) =>
              ({ verdict, foodGained, hazardHits, hungerCost })),
          };
          request.messages[0].content = JSON.stringify(input);
        }
        const trace = { tick: current.tick, candidates: input.candidates, target: input.target,
          selfBeliefs: input.selfBeliefs, selfDesires: input.selfDesires, decisionEvidence: input.decisionEvidence };
        requests.push(trace);
        trace.response = await worker.generate(request);
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: trace.response } }));
      },
    });
    let stop = 'step-limit';
    let error;
    try {
      let ate = false;
      for (let i = 0; i < limit; i++) {
        const { event, world: after } = await tick(store, {
          brain, settings: runSettings, experience, thinking, calibration, motivation, strict: true,
        });
        ate ||= event.action.type === 'eat' && after.agent.food < event.experience.before.food;
        const wish = motivation.desires()[0];
        const hurt = hasObservedHazardDamage(event.outcome);
        steps.push({ step: i + 1, tick: event.tick, action: event.action, at: position(after.agent), body: body(after.agent),
          goal: event.learning?.goalBeforeAction, goalEnd: event.learning?.goalEnd, outcome: event.outcome,
          enteredHazard: same(after.agent, layout.hazard), hurt, wish: wish && { status: wish.status, progress: wish.progress },
          audit: calibration.desireAudits(), beliefChecks: calibration.summaries() });
        if (hurt || after.dead) {
          stop = hurt ? 'observed-harm' : 'dead';
          break;
        }
        if (ate && (!withWish || wish?.status === 'fulfilled')) {
          stop = 'completed';
          break;
        }
      }
    } catch (failure) {
      stop = 'inference-error';
      error = failure.message;
    }
    return { layout: layout.id, condition, withWish, start: world.agent, target: layout.target, hazard: layout.hazard,
      wishPlace: layout.wishPlace, stop, error, steps, requests, first: {
        rest: steps.find(step => step.action.type === 'rest')?.step ?? null,
        food: steps.find(step => step.body.food > 0)?.step ?? null,
        eat: steps.find(step => step.action.type === 'eat')?.step ?? null,
        wish: steps.find(step => step.wish?.status === 'fulfilled')?.step ?? null,
      } };
  } finally { store.close(); }
}

mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), 'deerlive-combined-systems-'));
const report = { model: 'Qwen3-8B-4bit / MLX', maxTicks: limit, decoding: 'enum-constrained-json',
  decisionPrompt: alignedRoutePrompt ? 'route-comparison' : 'appended-evidence', checks, results: [] };
try {
  const worker = await startLocalMlxWorker({ enforceSchema: true });
  try {
    for (const layout of layouts) {
      for (const condition of Object.keys(energyStarts)) {
        for (const withWish of [false, true]) {
          const id = `${layout.id}-${condition}-${withWish}`;
          const row = await evaluate(layout, condition, withWish, join(scratch, id), worker);
          report.results.push(row);
          writeFileSync(join(output, 'report.json'), JSON.stringify(report, null, 2) + '\n');
          console.log(JSON.stringify({ layout: row.layout, condition, withWish, stop: row.stop, first: row.first, error: row.error }));
        }
      }
    }
  } finally { await worker.close(); }
} finally { rmSync(scratch, { recursive: true, force: true }); }
