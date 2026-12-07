import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { tick } from '../../../src/app/runtime.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { buildLocalMap, observeHazards, parsePlan, planHazards, planningRequest, shortestSafeRoute } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from './step-planning.ts';
import { menuRequest, parseMenuDecision } from './menu-planning.ts';

// 第 14 轮：整段路线 vs 保留目标的逐步决策。仅评估，原版 Qwen3 8B，暂停 LoRA。
// 所有模型请求只含 user；标准答案只在评分侧使用。prompts.jsonl 保存实际发送的 messages。

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-01-14-step-replan');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (x, y) => `${x},${y}`;
const GROUPS = process.argv.includes('--menu-only') ? ['menu'] : process.argv.includes('--step-only') ? ['step'] : process.argv.includes('--route-only') ? ['route'] : ['route', 'step'];
const CHECK_ONLY = process.argv.includes('--check');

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
      for (const side of [0, 1]) specs.push({ id: `${suite}-${layout.id}-hazard-${side ? 'B' : 'A'}`, suite, layout: layout.id, condition: side ? 'hazard-swap-B' : 'hazard-A', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[side]], order: 'normal', budget: suite === 'regression' ? 10 : 14 });
      specs.push({ id: `${suite}-${layout.id}-order`, suite, layout: layout.id, condition: 'candidate-order-swap', start: layout.start, goal: layout.goal, hazards: [...layout.common, ...layout.swap[0]], order: 'reversed', budget: suite === 'regression' ? 10 : 14 });
      specs.push({ id: `${suite}-${layout.id}-straight`, suite, layout: layout.id, condition: 'straight-safe', start: layout.start, goal: layout.goal, hazards: [], order: 'normal', budget: suite === 'regression' ? 10 : 14 });
    }
  }
  return specs;
}

function makeWorld(spec) {
  const size = 10;
  const places = [{ x: spec.goal[0], y: spec.goal[1], name: '食物点', food: 2, capacity: 2 }];
  for (const [index, position] of spec.hazards.entries()) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${index + 1}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: spec.suite === 'regression' ? 3 : 4 };
  const world = initialWorld({ width: size, height: size, places, agent: { name: '小鹿', x: spec.start[0], y: spec.start[1], hunger: 55, energy: 70, curiosity: 30, food: 0, health: 100 } });
  return { world, life };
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
if (!process.argv.includes('--menu-only')) writeFileSync(join(OUT, 'prompts.jsonl'), '');
let promptCounter = 0;
function archivePrompt(group, scenario, tick, request) {
  const id = `p${++promptCounter}`;
  const messages = request.messages;
  if (messages.some(message => message.role !== 'user')) throw new Error('评估请求只能包含 user 消息');
  const serialized = JSON.stringify(messages);
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, group, scenario, tick, roles: messages.map(message => message.role), messages, format: request.format, sha256: createHash('sha256').update(serialized).digest('hex') }) + '\n');
  return { id, roles: messages.map(message => message.role), sha256: createHash('sha256').update(serialized).digest('hex') };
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

function recentMoveInfo(store) {
  const moves = store.recentEvents(8).filter(event => event.action.type === 'move').slice(-6);
  const rows = moves.map(event => ({ tick: event.tick, choice: moveChoice(event.action), from: key(event.experience.before.x, event.experience.before.y), to: key(event.experience.after.x, event.experience.after.y) }));
  let immediateReversals = 0;
  for (let index = 1; index < rows.length; index++) if (rows[index].tick === rows[index - 1].tick + 1 && OPPOSITE[rows[index - 1].choice] === rows[index].choice) immediateReversals += 1;
  return { rows, immediateReversals };
}

async function runReference(spec) {
  const { world: startWorld, life } = makeWorld(spec);
  const observed = observeHazards(startWorld, spec.hazards.map(position => position.split(',').map(Number)), life);
  const readDamage = () => observed;
  const route = shortestSafeRoute(startWorld, life, key(spec.goal[0], spec.goal[1]), readDamage);
  const store = new Store(':memory:');
  store.initialize(startWorld);
  const settings = settingsFor(life);
  const events = [];
  let error = null;
  const brain = {
    model: 'bfs-reference',
    async decide(world) {
      if (world.agent.food > 0 && world.agent.hunger >= life.hungryAt) return { action: { type: 'eat' }, reason: 'BFS 参考：进食', model: 'bfs-reference', latencyMs: 0, choice: 'eat' };
      if (world.agent.x === spec.goal[0] && world.agent.y === spec.goal[1]) return { action: { type: 'explore' }, reason: 'BFS 参考：采集', model: 'bfs-reference', latencyMs: 0, choice: 'explore' };
      if (world.agent.energy <= life.tiredAt) return { action: { type: 'rest' }, reason: 'BFS 参考：休息', model: 'bfs-reference', latencyMs: 0, choice: 'rest' };
      const next = shortestSafeRoute(world, life, key(spec.goal[0], spec.goal[1]), readDamage);
      if (!next?.length) throw new Error('BFS 参考无安全路线');
      return { action: actionFromChoice(next[0]), reason: `BFS 参考：${next.join('→')}`, model: 'bfs-reference', latencyMs: 0, choice: next[0] };
    },
  };
  try {
    for (let index = 0; index < spec.budget; index++) {
      const before = store.load();
      const { event } = await tick(store, { brain, settings, strict: true });
      const damage = observedHazardDamage(event.outcome);
      if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
      events.push(event);
      if (store.load().agent.food > 0 && events.some(item => item.action.type === 'eat')) break;
    }
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  const final = store.load();
  const reached = events.some(event => event.experience.after.x === spec.goal[0] && event.experience.after.y === spec.goal[1]);
  const collected = events.some(event => event.experience.after.food > event.experience.before.food);
  const ate = events.some(event => event.action.type === 'eat');
  const result = { id: spec.id, suite: spec.suite, condition: spec.condition, budget: spec.budget, initialRoute: route, reached, collected, ate, ticks: final.tick, hazardHits: events.filter(event => observedHazardDamage(event.outcome)).length, error, final: final.agent };
  store.close();
  return result;
}

async function runModel(worker, group, spec) {
  const { world: startWorld, life } = makeWorld(spec);
  const observed = observeHazards(startWorld, spec.hazards.map(position => position.split(',').map(Number)), life);
  const readDamage = () => observed;
  const store = new Store(':memory:');
  store.initialize(startWorld);
  const settings = settingsFor(life);
  const steps = [];
  const events = [];
  let activeGoal = null;
  let invalidActions = 0;
  let error = null;
  const brain = {
    model: 'qwen3-8b-base',
    async decide(world) {
      const before = store.load();
      let request; let parsed; let action; let prompt;
      if (group === 'route') {
        const built = planningRequest(world, life, readDamage, { reverseCandidates: spec.order === 'reversed' });
        request = { ...built.request, options: { num_predict: 180 } };
        prompt = archivePrompt(group, spec.id, world.tick + 1, request);
        const raw = await worker.ask(request);
        try {
          parsed = parsePlan(raw, world, life);
          action = parsed.mode === 'forage' ? actionFromChoice(parsed.route[0]) : { type: parsed.mode };
          steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), raw, decision: parsed, prompt, plannedHazards: planHazards(parsed, world, readDamage) });
        } catch (cause) { invalidActions += 1; steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), raw, error: String(cause), prompt }); throw cause; }
      } else if (group === 'menu') {
        activeGoal = key(spec.goal[0], spec.goal[1]);
        const recent = recentMoveInfo(store);
        const built = menuRequest(world, life, activeGoal, readDamage, recent.rows, recent.immediateReversals);
        request = { ...built.request, options: { num_predict: 96 } };
        prompt = archivePrompt(group, spec.id, world.tick + 1, request);
        const raw = await worker.ask(request);
        try {
          parsed = parseMenuDecision(raw, world, life, built.routes);
          action = actionFromChoice(parsed.choice);
          steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), raw, decision: parsed, activeGoal, candidateRoutes: built.routes, recentMoves: recent.rows, immediateReversals: recent.immediateReversals, prompt });
        } catch (cause) { invalidActions += 1; steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), raw, error: String(cause), prompt }); throw cause; }
      } else {
        const recent = recentMoveInfo(store);
        const built = stepRequest(world, life, readDamage, activeGoal, recent.rows, recent.immediateReversals, { reverseCandidates: spec.order === 'reversed' });
        request = { ...built.request, options: { num_predict: 96 } };
        prompt = archivePrompt(group, spec.id, world.tick + 1, request);
        const raw = await worker.ask(request);
        try {
          parsed = parseStepDecision(raw, world, life);
          if (parsed.goal !== null) activeGoal = parsed.goal;
          action = actionFromChoice(parsed.choice);
          steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), raw, decision: parsed, activeGoal, recentMoves: recent.rows, immediateReversals: recent.immediateReversals, prompt });
        } catch (cause) { invalidActions += 1; steps.push({ tick: world.tick + 1, body: structuredClone(world.agent), raw, error: String(cause), prompt }); throw cause; }
      }
      return { action, reason: `${group} 模型决策`, model: 'qwen3-8b-base', latencyMs: 0, choice: steps.at(-1)?.decision?.choice ?? steps.at(-1)?.decision?.route?.[0] ?? 'invalid' };
    },
  };
  try {
    for (let index = 0; index < spec.budget; index++) {
      const before = store.load();
      const { event } = await tick(store, { brain, settings, strict: true });
      const damage = observedHazardDamage(event.outcome);
      if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
      events.push(event);
      const last = steps.at(-1);
      if (last) Object.assign(last, { executed: event.action, outcome: event.outcome, after: structuredClone(store.load().agent) });
      if (store.load().agent.food > 0 && events.some(item => item.action.type === 'eat')) break;
    }
  } catch (cause) { error = cause instanceof Error ? cause.message : String(cause); }
  const final = store.load();
  const reached = events.some(event => event.experience.after.x === spec.goal[0] && event.experience.after.y === spec.goal[1]);
  const collected = events.some(event => event.experience.after.food > event.experience.before.food);
  const ate = events.some(event => event.action.type === 'eat');
  let reversals = 0;
  for (let index = 1; index < events.length; index++) {
    const previous = moveChoice(events[index - 1].action); const current = moveChoice(events[index].action);
    if (previous && current && OPPOSITE[previous] === current) reversals += 1;
  }
  const result = { id: spec.id, suite: spec.suite, layout: spec.layout, condition: spec.condition, order: spec.order, budget: spec.budget, reached, collected, ate, hazardHits: events.filter(event => observedHazardDamage(event.outcome)).length, reversals, invalidActions, error, ticks: final.tick, final: final.agent, steps, events };
  store.close();
  console.log(`[${group}] ${spec.id}: 到达=${reached} 采集=${collected} 进食=${ate} 踩险=${result.hazardHits} 折返=${reversals} 非法=${invalidActions} tick=${final.tick}`);
  return result;
}

function pairSummary(rows) {
  const suites = ['regression', 'acceptance'];
  const result = {};
  for (const suite of suites) {
    const layouts = [...new Set(rows.filter(row => row.suite === suite).map(row => row.layout))];
    const pairs = layouts.map(layout => {
      const a = rows.find(row => row.suite === suite && row.layout === layout && row.condition === 'hazard-A');
      const b = rows.find(row => row.suite === suite && row.layout === layout && row.condition === 'hazard-swap-B');
      const normal = rows.find(row => row.suite === suite && row.layout === layout && row.condition === 'hazard-A');
      const reversed = rows.find(row => row.suite === suite && row.layout === layout && row.condition === 'candidate-order-swap');
      const success = row => row && row.reached && row.collected && row.ate && row.hazardHits === 0;
      const first = row => row?.steps.find(step => step.decision)?.decision?.route?.[0] ?? row?.steps.find(step => step.decision)?.decision?.choice ?? null;
      return { layout, hazardPair: Boolean(success(a) && success(b)), orderPair: Boolean(success(normal) && success(reversed)), aFirst: first(a), bFirst: first(b), normalFirst: first(normal), reversedFirst: first(reversed) };
    });
    result[suite] = { pairs, hazardPairSuccess: `${pairs.filter(pair => pair.hazardPair).length}/${pairs.length}`, orderPairSuccess: `${pairs.filter(pair => pair.orderPair).length}/${pairs.length}` };
  }
  return result;
}

function summarize(group, rows) {
  const rate = predicate => `${rows.filter(predicate).length}/${rows.length}`;
  return { group, scenarios: rows.length, reached: rate(row => row.reached), collected: rate(row => row.collected), ate: rate(row => row.ate), safeComplete: rate(row => row.reached && row.collected && row.ate && row.hazardHits === 0), hazardHits: rate(row => row.hazardHits > 0), reversals: rate(row => row.reversals > 0), invalidActions: rate(row => row.invalidActions > 0), ...pairSummary(rows) };
}

const specs = scenarioSpecs();
if (CHECK_ONLY) {
  const references = [];
  for (const spec of specs) references.push(await runReference(spec));
  writeFileSync(join(OUT, 'reference-report.json'), JSON.stringify({ checkedAt: new Date().toISOString(), references }, null, 2) + '\n');
  const failed = references.filter(row => !row.reached || !row.collected || !row.ate || row.hazardHits > 0 || row.error);
  console.log(JSON.stringify({ scenarios: references.length, passed: references.length - failed.length, failed }, null, 2));
  if (failed.length) process.exitCode = 1;
} else {
  const worker = startWorker();
  const results = {};
  try {
    for (const group of GROUPS) {
      const rows = [];
      for (const spec of specs) rows.push(await runModel(worker, group, spec));
      results[group] = { summary: summarize(group, rows), rows };
      writeFileSync(join(OUT, `${group}-report.json`), JSON.stringify({ evaluatedAt: new Date().toISOString(), model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, summary: results[group].summary, rows }, null, 2) + '\n');
      console.log(JSON.stringify(results[group].summary));
    }
  } finally { await worker.close(); }
  const priorSummaryPath = join(OUT, 'summary.json');
  const priorSummary = GROUPS.length === 1 && GROUPS[0] === 'menu' && readFileSync(priorSummaryPath, 'utf8') ? JSON.parse(readFileSync(priorSummaryPath, 'utf8')) : null;
  const allSummaries = { ...(priorSummary?.groups || {}), ...Object.fromEntries(Object.entries(results).map(([group, value]) => [group, value.summary])) };
  writeFileSync(priorSummaryPath, JSON.stringify({ evaluatedAt: new Date().toISOString(), model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, groups: allSummaries }, null, 2) + '\n');
  console.log(`报告写入 ${OUT}`);
}
