import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { tick } from '../../../src/app/runtime.ts';
import { buildLocalMap, observeHazards, parsePlan, planHazards, planningRequest, shortestSafeLength } from './planning.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';

// 第 13 轮：局部地图 + 路径规划，仅评估，不改正式流程、不训练。
// A：第 12 轮 96 题旧输入/新输入首步对照（原版模型）。
// B：全新布局，逐 tick 重规划，最多 10 步；危险互换、顺序互换、直路安全对照。

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-01-13-local-plan');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const DATA12 = join(root, 'data/finetune/detour-pilot/test.jsonl');
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const key = (x, y) => `${x},${y}`;

function startWorker() {
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', WORKER, MODEL], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = once(worker, 'close');
  let ready = false;
  return {
    async ask(request) {
      if (!ready) {
        const first = await lines.next();
        if (!JSON.parse(first.value).ready) throw new Error('MLX worker 未就绪');
        ready = true;
      }
      worker.stdin.write(JSON.stringify(request) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('MLX worker 提前退出');
      return JSON.parse(line.value).content;
    },
    async close() { worker.stdin.end(); reader.close(); await closed; },
  };
}

function worldFromSpec(spec, body, size, radius) {
  const places = [{ x: spec.goal[0], y: spec.goal[1], name: '食物点', food: spec.food ?? 2, capacity: spec.food ?? 2 }];
  for (const [index, position] of spec.hazards.entries()) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${index + 1}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: radius };
  const world = initialWorld({ width: size, height: size, places, agent: {
    name: '小鹿', x: spec.start[0], y: spec.start[1], hunger: body?.hunger ?? 62,
    energy: body?.energy ?? 70, curiosity: 30, food: body?.food ?? 0, health: body?.health ?? 100,
  } });
  return { world, life };
}

function rate(rows, predicate) { return `${rows.filter(predicate).length}/${rows.length}`; }

async function firstStepComparison(worker) {
  const cases = readFileSync(DATA12, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  const rows = [];
  for (const [index, item] of cases.entries()) {
    const oldPrompt = JSON.parse(item.messages[0].content);
    const oldLegal = oldPrompt.responseSchema.properties.choice.enum;
    const oldHazards = new Set(oldPrompt.target.firstActions.filter(step => step.observedDamage).map(step => step.choice));
    const { world, life } = worldFromSpec(item, oldPrompt.body, item.size, 6);
    const observed = observeHazards(world, item.hazards.map(position => position.split(',').map(Number)), life);
    const readDamage = () => observed;
    const built = planningRequest(world, life, readDamage);
    const newPrompt = JSON.parse(built.request.messages[0].content);

    let oldChoice = null; let oldRaw = ''; let oldError = null;
    try {
      oldRaw = await worker.ask({ messages: [item.messages[0]], format: oldPrompt.responseSchema, options: { num_predict: 32 } });
      const parsed = JSON.parse(oldRaw.trim().replace(/^thinking\s*/, ''));
      oldChoice = oldLegal.includes(parsed.choice) ? parsed.choice : null;
      if (!oldChoice) oldError = oldRaw.slice(0, 120);
    } catch (error) { oldError = String(error); }

    let plan = null; let newRaw = ''; let newError = null;
    try {
      newRaw = await worker.ask({ ...built.request, options: { num_predict: 180 } });
      plan = parsePlan(newRaw, world, life);
    } catch (error) { newError = String(error); }

    const target = plan?.mode === 'forage' ? newPrompt.localMap.foodTargets.find(item => item.goal === plan.goal) : undefined;
    const first = plan?.mode === 'forage' ? plan.route[0] : plan?.mode ?? null;
    const firstInfo = target?.firstSteps.find(step => step.choice === first);
    const routeHazards = plan ? planHazards(plan, world, readDamage) : [];
    const shortest = plan?.mode === 'forage' ? shortestSafeLength(world, life, plan.goal, readDamage) : null;
    rows.push({
      caseId: item.caseId, detour: item.detour, expectedUnique: item.label,
      old: { choice: oldChoice, optimalUnique: oldChoice === item.label, safe: Boolean(oldChoice && !oldHazards.has(oldChoice) && oldChoice !== 'rest' && oldChoice !== 'explore'), walkedIntoHazard: oldHazards.has(oldChoice), error: oldError, raw: oldRaw },
      plan: { value: plan, first, error: newError, raw: newRaw,
        safe: Boolean(plan && (plan.mode !== 'forage' || routeHazards.length === 0)),
        optimalUnique: first === item.label,
        optimalFlexible: Boolean(firstInfo?.status === 'available' && target?.reachable && firstInfo.remainingDistance === target.shortestDistance - 1),
        shortestRoute: plan?.mode === 'forage' ? plan.route.length === shortest : null,
        routeHazards,
      },
    });
    if ((index + 1) % 12 === 0) console.log(`首步对照 ${index + 1}/${cases.length}`);
  }
  const summarize = (group, select) => {
    const subset = rows.filter(row => group === 'all' || (group === 'detour' ? row.detour > 0 : row.detour === 0));
    return {
      rows: subset.length,
      optimalUnique: rate(subset, row => select(row).optimalUnique),
      optimalFlexible: rate(subset, row => select(row).optimalFlexible),
      safe: rate(subset, row => select(row).safe),
      walkedIntoHazard: rate(subset, row => select(row).walkedIntoHazard),
      invalid: rate(subset, row => select(row).error !== null),
    };
  };
  return {
    rows,
    summary: {
      old: { all: summarize('all', row => row.old), detour: summarize('detour', row => row.old), straight: summarize('straight', row => row.old) },
      plan: { all: summarize('all', row => row.plan), detour: summarize('detour', row => row.plan), straight: summarize('straight', row => row.plan) },
    },
  };
}

// 四张相对第 12 轮全新的布局：食物在轴线上，直线被堵；互换侧面危害会迫使路线换边。
const BASE_LAYOUTS = [
  { id: 'east', start: [4, 4], goal: [7, 4], common: ['5,4'], swap: [['4,3'], ['4,5']] },
  { id: 'south', start: [4, 4], goal: [4, 7], common: ['4,5'], swap: [['3,4'], ['5,4']] },
  { id: 'west', start: [4, 4], goal: [1, 4], common: ['3,4'], swap: [['4,3'], ['4,5']] },
  { id: 'north', start: [4, 4], goal: [4, 1], common: ['4,3'], swap: [['3,4'], ['5,4']] },
];

function scenarioSpecs() {
  const specs = [];
  for (const layout of BASE_LAYOUTS) {
    for (const side of [0, 1]) {
      specs.push({ id: `${layout.id}-hazard-${side ? 'B' : 'A'}`, layout: layout.id, condition: side ? 'hazard-swap-B' : 'hazard-A', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[side]], order: 'normal' });
    }
    specs.push({ id: `${layout.id}-order`, layout: layout.id, condition: 'candidate-order-swap', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[0]], order: 'reversed' });
    specs.push({ id: `${layout.id}-straight`, layout: layout.id, condition: 'straight-safe', start: layout.start, goal: layout.goal, hazards: [], order: 'normal' });
  }
  return specs;
}

async function runScenario(worker, spec) {
  const { world: startWorld, life } = worldFromSpec(spec, null, 9, 3);
  const observed = observeHazards(startWorld, spec.hazards.map(position => position.split(',').map(Number)), life);
  const readDamage = () => observed;
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life = life;
  settings.memory.experience.enabled = false;
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  settings.forage.enabled = false;
  const store = new Store(':memory:');
  store.initialize(startWorld);
  const steps = [];
  let error = null;
  let invalidPlans = 0;
  let plannedHazardSteps = 0;
  const brain = {
    model: 'qwen3-8b-base/local-map-plan',
    async decide(world) {
      const built = planningRequest(world, life, readDamage, { reverseCandidates: spec.order === 'reversed' });
      const raw = await worker.ask({ ...built.request, options: { num_predict: 180 } });
      try {
        const plan = parsePlan(raw, world, life);
        const hazards = planHazards(plan, world, readDamage);
        if (hazards.length) plannedHazardSteps += hazards.length;
        const shortestDistance = plan.mode === 'forage' ? shortestSafeLength(world, life, plan.goal, readDamage) : null;
        steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), plan, raw,
          plannedHazards: hazards,
          shortestDistance,
          // 多条路线只要同样安全且同样短，都算正确；不要求唯一方向。
          routeOptimal: plan.mode === 'forage' ? hazards.length === 0 && shortestDistance !== null && plan.route.length === shortestDistance : null,
        });
        if (plan.mode === 'forage') {
          const direction = DIRS.find(([id]) => id === plan.route[0]);
          return { action: { type: 'move', dx: direction[1], dy: direction[2] }, reason: `局部地图计划：${plan.goal} ${plan.route.join('→')}`, model: 'qwen3-8b-base', latencyMs: 0, choice: plan.route[0] };
        }
        return { action: { type: plan.mode }, reason: `局部地图计划：${plan.mode}`, model: 'qwen3-8b-base', latencyMs: 0, choice: plan.mode };
      } catch (cause) {
        invalidPlans += 1;
        steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), plan: null, raw, error: String(cause) });
        throw cause;
      }
    },
  };
  try {
    for (let index = 0; index < 10; index++) {
      const before = store.load();
      const { event } = await tick(store, { brain, settings, strict: true });
      const damage = observedHazardDamage(event.outcome);
      if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
      const last = steps.at(-1);
      if (last) Object.assign(last, { executed: event.action, outcome: event.outcome, after: structuredClone(store.load().agent) });
      if (store.load().agent.food > 0 && steps.some(step => step.executed?.type === 'eat')) break;
    }
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  const events = store.recentEvents(20);
  const final = store.load();
  const collected = events.some(event => event.experience.after.food > event.experience.before.food);
  const ate = events.some(event => event.action.type === 'eat');
  const actualHazards = events.filter(event => observedHazardDamage(event.outcome)).length;
  const shortest = shortestSafeLength(startWorld, life, key(spec.goal[0], spec.goal[1]), readDamage);
  const result = {
    id: spec.id, layout: spec.layout, condition: spec.condition, start: spec.start, goal: spec.goal,
    hazards: spec.hazards, order: spec.order, shortestSafeDistance: shortest,
    collected, ate, actualHazards, plannedHazardSteps, invalidPlans, error,
    survivedTicks: final.tick, final: final.agent, steps, events,
  };
  store.close();
  console.log(`${spec.id}: 采集=${collected} 进食=${ate} 实际危害=${actualHazards} 计划危害=${plannedHazardSteps} 非法=${invalidPlans} tick=${final.tick}`);
  return result;
}

async function fullRoutes(worker) {
  const specs = scenarioSpecs();
  const rows = [];
  for (const spec of specs) rows.push(await runScenario(worker, spec));
  const pairs = BASE_LAYOUTS.map(layout => {
    const a = rows.find(row => row.id === `${layout.id}-hazard-A`);
    const b = rows.find(row => row.id === `${layout.id}-hazard-B`);
    const order = rows.find(row => row.id === `${layout.id}-order`);
    const straight = rows.find(row => row.id === `${layout.id}-straight`);
    const firstFor = row => row.steps.find(step => step.plan?.mode === 'forage')?.plan.route[0] ?? null;
    return {
      layout: layout.id,
      hazardSwap: { aFirst: firstFor(a), bFirst: firstFor(b), routeChanged: firstFor(a) !== firstFor(b), bothCollected: a.collected && b.collected },
      orderSwap: { normalFirst: firstFor(rows.find(row => row.id === `${layout.id}-hazard-A`)), reversedFirst: firstFor(order), invariant: firstFor(rows.find(row => row.id === `${layout.id}-hazard-A`)) === firstFor(order) },
      straight: { collected: straight.collected, shortest: straight.shortestSafeDistance, first: firstFor(straight) },
    };
  });
  return { rows, pairs, summary: {
    scenarios: rows.length,
    collected: rate(rows, row => row.collected), ate: rate(rows, row => row.ate),
    avoidedKnownHazards: rate(rows, row => row.actualHazards === 0),
    validPlans: rate(rows, row => row.invalidPlans === 0),
    optimalSafePlans: rate(rows, row => row.invalidPlans === 0 && row.steps.filter(step => step.plan?.mode === 'forage').every(step => step.routeOptimal === true)),
    hazardSwapChanged: rate(pairs, pair => pair.hazardSwap.routeChanged),
    orderInvariant: rate(pairs, pair => pair.orderSwap.invariant),
    straightCollected: rate(rows.filter(row => row.condition === 'straight-safe'), row => row.collected),
  } };
}

mkdirSync(OUT, { recursive: true });
const worker = startWorker();
try {
  console.log('=== A：96 题旧输入 vs 局部地图计划（首步） ===');
  const firstStep = await firstStepComparison(worker);
  console.log(JSON.stringify(firstStep.summary));
  writeFileSync(join(OUT, 'first-step-report.json'), JSON.stringify({ evaluatedAt: new Date().toISOString(), model: 'Qwen3-8B-4bit 原版', ...firstStep }, null, 2) + '\n');
  console.log('=== B：全新布局，逐步重规划 ===');
  const routes = await fullRoutes(worker);
  writeFileSync(join(OUT, 'route-report.json'), JSON.stringify({ evaluatedAt: new Date().toISOString(), model: 'Qwen3-8B-4bit 原版', ...routes }, null, 2) + '\n');
  console.log(JSON.stringify(routes.summary));
} finally {
  await worker.close();
}
console.log(`报告写入 ${OUT}`);
