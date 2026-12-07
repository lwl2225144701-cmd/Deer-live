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
import { observeHazards } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';

// 第 16C 轮：固定 west-B 已验证的前进候选与返回候选，只换成 regression-east-hazard-B。
// 目标可见且正在导航时给 progressOption；目标离开视野时给 returnOption。
// 目标选择、合法动作、解析、采集/进食/休息提示与 west-B 成功版一致。
// 单场景、14 步、8 分钟，训练 0 步。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-16c-east-hazard-b');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const LIMIT_MS = 8 * 60 * 1000;
const startedAt = Date.now();
const baselineReport = JSON.parse(readFileSync(join(root, 'train/runs/2026-12-02-16b-target-reacquisition/report.json'), 'utf8'));
const baselineRow = baselineReport.results.find(row => row.id === 'regression-east-hazard-B');

const SPECS = [
  { id: 'regression-east-hazard-B', start: [4, 4], goal: [7, 4], hazards: ['5,4', '4,5'] },
];

function makeWorld(spec) {
  const places = [{ x: spec.goal[0], y: spec.goal[1], name: '食物点', food: 2, capacity: 2 }];
  for (const [index, position] of spec.hazards.entries()) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${index + 1}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
  const world = initialWorld({ width: 10, height: 10, places, agent: { name: '小鹿', x: spec.start[0], y: spec.start[1], hunger: 55, energy: 70, curiosity: 30, food: 0, health: 100 } });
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
function bearing(from, to) {
  const dx = to[0] - from[0]; const dy = to[1] - from[1];
  const vertical = dy < 0 ? 'north' : dy > 0 ? 'south' : null;
  const horizontal = dx < 0 ? 'west' : dx > 0 ? 'east' : null;
  return [horizontal, vertical].filter(Boolean).join('+') || 'here';
}

// 只在当前可见且未观察危害的格子上求返回路线。目标不可见或不可达时明确标记。
function returnOption(world, localMap, point) {
  const cells = new Map(localMap.cells.map(cell => [key(cell), cell]));
  const target = cells.get(point);
  if (!target) return { point, status: 'no-route', suggestedFirstStep: null, remainingSteps: null, note: '返回点不在当前视野内' };
  const allowed = new Set(localMap.cells.filter(cell => cell.hazard !== 'known-danger').map(cell => key(cell)));
  const origin = key(world.agent);
  const distances = new Map([[point, 0]]);
  const queue = [point.split(',').map(Number)];
  for (let index = 0; index < queue.length; index++) {
    const [x, y] = queue[index];
    for (const [, dx, dy] of DIRS) {
      const next = key(x + dx, y + dy);
      if (!allowed.has(next) || distances.has(next)) continue;
      distances.set(next, distances.get(key(x, y)) + 1);
      queue.push([x + dx, y + dy]);
    }
  }
  if (!distances.has(origin)) return { point, status: 'no-route', suggestedFirstStep: null, remainingSteps: null, note: '当前可见网格没有安全路线' };
  let current = origin;
  const route = [];
  while (current !== point) {
    const [x, y] = current.split(',').map(Number);
    const next = DIRS.map(([choice, dx, dy]) => ({ choice, position: key(x + dx, y + dy) }))
      .find(step => allowed.has(step.position) && distances.get(step.position) === distances.get(current) - 1);
    if (!next) return { point, status: 'no-route', suggestedFirstStep: null, remainingSteps: null, note: '安全路线中断' };
    route.push(next.choice); current = next.position;
  }
  return { point, status: 'available', suggestedFirstStep: route[0] ?? null, remainingSteps: route.length, note: '只经过当前可见且未观察危害的格子' };
}

// progressOption：只用请求里已有的 legalMoves 和 distanceField，机械筛出
// 合法且剩余距离严格变小的首步。不新增动作，不改动作菜单，不改变输出结构。
function progressOption(payload) {
  const distances = new Map(payload.distanceField.map(cell => [cell.position, cell.remainingDistance]));
  const here = key(payload.body);
  const hereDistance = distances.get(here) ?? null;
  const firstSteps = payload.localMap.legalMoves
    .map(move => ({ choice: move.choice, to: move.to, remainingDistance: distances.get(move.to) ?? null }))
    .filter(move => move.remainingDistance !== null && hereDistance !== null && move.remainingDistance < hereDistance)
    .map(move => ({ ...move, shortensBy: hereDistance - move.remainingDistance }));
  return {
    goal: payload.activeGoal?.goal ?? null,
    currentRemainingDistance: hereDistance,
    firstSteps,
    note: '这些合法首步只经过当前可见且未观察危害的格子，并按已有距离场缩短剩余路程；是否采用由你决定。',
  };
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
writeFileSync(join(OUT, 'prompts.jsonl'), '');
let promptCounter = 0;
function archivePrompt(scenario, tick, request) {
  const id = `p${++promptCounter}`;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const serialized = JSON.stringify(request.messages);
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, scenario, tick, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
  return { id, roles: ['user'], sha256 };
}

const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

function buildRequest(store, world, life, activeGoal, observed, tracker) {
  const recentMoves = store.recentEvents(8).filter(event => event.action.type === 'move').slice(-6)
    .map(event => ({ tick: event.tick, choice: moveChoice(event.action), from: key(event.experience.before), to: key(event.experience.after) }));
  const immediateReversals = recentMoves.slice(1).filter((step, i) => step.tick === recentMoves[i].tick + 1 && OPPOSITE[recentMoves[i].choice] === step.choice).length;
  const referenceGoal = activeGoal || tracker.lastSeen?.goal || null;
  const { request, payload } = stepRequest(world, life, () => observed, referenceGoal, recentMoves, immediateReversals);
  const current = key(world.agent);
  const targetVisible = referenceGoal ? payload.localMap.cells.some(cell => key(cell) === referenceGoal) : false;
  let justReacquired = false;
  if (referenceGoal && targetVisible) {
    if (tracker.lost && !tracker.reacquired) {
      tracker.reacquired = true;
      tracker.reacquiredAtTick = world.tick + 1;
      justReacquired = true;
    }
    tracker.lastSeen = { goal: referenceGoal, tick: world.tick + 1, from: current,
      distance: Math.abs(world.agent.x - Number(referenceGoal.split(',')[0])) + Math.abs(world.agent.y - Number(referenceGoal.split(',')[1])) };
    tracker.lost = null;
  } else if (referenceGoal && tracker.lastSeen && !tracker.lost) {
    const lastMove = recentMoves.at(-1);
    tracker.lost = { tick: world.tick + 1, from: tracker.lastSeen.from, to: current,
      move: lastMove?.choice ?? null, bearingToLastGoal: bearing([world.agent.x, world.agent.y], referenceGoal.split(',').map(Number)) };
  }
  if (tracker.lastSeen) {
    payload.navigationMemory = {
      lastConfirmedGoal: tracker.lastSeen.goal,
      lastSeen: { tick: tracker.lastSeen.tick, from: tracker.lastSeen.from, goal: tracker.lastSeen.goal },
      targetVisible,
      ...(tracker.lost ? { lost: tracker.lost, returnOption: returnOption(world, payload.localMap, tracker.lastSeen.from) } : {}),
      ...(tracker.reacquired ? { reacquired: true, reacquiredAtTick: tracker.reacquiredAtTick } : {}),
    };
  }
  const underfoot = payload.localMap.cells.find(cell => key(cell) === current);
  const phase = world.agent.food > 0 ? 'carrying-food' : underfoot.food > 0 ? 'at-food' : 'travel';
  const tired = world.agent.energy <= life.tiredAt;
  if (phase === 'travel' && targetVisible && !tracker.lost) payload.progressOption = progressOption(payload);
  payload.phase = { name: phase, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= life.hungryAt, tired, hungryAt: life.hungryAt, tiredAt: life.tiredAt,
    restEnergyGain: life.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  if (phase === 'travel' && !tired && !tracker.lost && !justReacquired) {
    request.messages[0].content = JSON.stringify(payload);
    return { request: { ...request, options: { num_predict: 96 } }, phase, referenceGoal };
  }
  let instruction;
  if (phase === 'at-food') instruction = AT_FOOD;
  else if (phase === 'carrying-food') instruction = world.agent.hunger >= life.hungryAt
    ? '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食'
    : '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
  else instruction = '根据身体状态、局部地图和已观察危害决定下一步。';
  if (tracker.lost) instruction += '目标已离开当前视野。navigationMemory.returnOption 给回到上次看见目标位置的安全候选，包含建议首步和剩余步数；没有可用路线时会明确标记。你可以采用建议首步，也可以选择其它合法动作。goal 为 null 表示沿用已有目标。';
  if (justReacquired && targetVisible) instruction += '目标重新出现在局部地图中，使用当前 distanceField 重新选步。';
  if (tired) instruction += `你现在精力不足，tiredAt 为 ${life.tiredAt}；在原地休息可恢复 ${life.restEnergyGain} 点精力。根据当前位置的已知风险和身体状态判断是否休息。`;
  payload.task = `你是小鹿。${instruction}。参考 phase 和身体状态。只输出含 choice、goal 的 JSON。goal 为 null 表示沿用目标。`;
  request.messages[0].content = JSON.stringify(payload);
  return { request: { ...request, options: { num_predict: 96 } }, phase, referenceGoal };
}

// 第一次走偏：目标可见、正在导航时，第一个没有缩短剩余距离的移动。
// 若没有这种移动，再记第一个在空地上采集的浪费动作。
function firstDeviation(steps) {
  for (const step of steps) {
    if (!step.payload || !step.decision || step.error) continue;
    const payload = step.payload;
    if (payload.phase?.name !== 'travel') continue;
    if (payload.navigationMemory?.lost) continue;
    const distances = new Map(payload.distanceField.map(cell => [cell.position, cell.remainingDistance]));
    const here = `${payload.body.x},${payload.body.y}`;
    const hereDistance = distances.get(here);
    const move = payload.localMap.legalMoves.find(item => item.choice === step.decision.choice);
    if (move) {
      const after = distances.get(move.to);
      if (hereDistance != null && after != null && after >= hereDistance) {
        return { kind: 'move-not-shortening', tick: step.tick, choice: step.decision.choice, from: here, to: move.to,
          distanceBefore: hereDistance, distanceAfter: after, delta: after - hereDistance };
      }
      continue;
    }
    if (step.decision.choice === 'explore' && payload.phase.foodUnderfoot === 0) {
      return { kind: 'empty-explore', tick: step.tick, choice: 'explore', from: here,
        distanceBefore: hereDistance, distanceAfter: hereDistance, delta: 0 };
    }
  }
  return null;
}

async function runScenario(worker, spec) {
  const { world: startWorld, life } = makeWorld(spec);
  const observed = observeHazards(startWorld, spec.hazards.map(position => position.split(',').map(Number)), life);
  const store = new Store(':memory:'); store.initialize(startWorld);
  const settings = settingsFor(life);
  const tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
  const steps = []; const events = [];
  let activeGoal = null; let invalidActions = 0; let fallback = 0; let error = null; let timedOut = false;
  let returnOptionOffered = 0; let returnOptionAdopted = 0; let firstActionAfterReacquire = null;
  let progressOptionOffered = 0; let progressOptionAdopted = 0;
  const progressAdoptions = []; const returnAdoptions = [];
  const brain = { model: 'qwen3-8b-base', async decide(world) {
    if (Date.now() - startedAt >= LIMIT_MS) { timedOut = true; throw new Error('8 分钟限制'); }
    const built = buildRequest(store, world, life, activeGoal, observed, tracker);
    const prompt = archivePrompt(spec.id, world.tick + 1, built.request);
    const requestPayload = JSON.parse(built.request.messages[0].content);
    const navigationMemory = structuredClone(requestPayload.navigationMemory ?? null);
    const progress = requestPayload.progressOption ?? null;
    if (progress && progress.firstSteps.length) progressOptionOffered += 1;
    if (navigationMemory?.returnOption?.status === 'available') returnOptionOffered += 1;
    const raw = await worker.ask(built.request);
    if (Date.now() - startedAt >= LIMIT_MS) { timedOut = true; steps.push({ tick: world.tick + 1, raw, prompt, timedOut: true }); throw new Error('8 分钟限制'); }
    try {
      const decision = parseStepDecision(raw, world, life);
      if (decision.goal !== null) activeGoal = decision.goal;
      else if (!activeGoal && tracker.lastSeen) activeGoal = tracker.lastSeen.goal;
      if (progress && progress.firstSteps.length) {
        if (progress.firstSteps.some(step => step.choice === decision.choice)) {
          progressOptionAdopted += 1;
          progressAdoptions.push({ tick: world.tick + 1, choice: decision.choice, detail: progress });
        }
      }
      if (navigationMemory?.returnOption?.status === 'available') {
        if (decision.choice === navigationMemory.returnOption.suggestedFirstStep) {
          returnOptionAdopted += 1;
          returnAdoptions.push({ tick: world.tick + 1, choice: decision.choice, detail: navigationMemory.returnOption });
        }
      }
      if (navigationMemory?.reacquired && firstActionAfterReacquire === null) firstActionAfterReacquire = decision.choice;
      steps.push({ tick: world.tick + 1, phase: built.phase, body: structuredClone(world.agent), raw, decision, activeGoal,
        navigationMemory, progressOption: progress, payload: structuredClone(requestPayload), prompt });
      const selected = choices(world, life).find(choice => choice.id === decision.choice);
      return { action: selected.action, reason: `目标重捕获/${built.phase}`, model: 'qwen3-8b-base', latencyMs: 0, choice: selected.id };
    } catch (cause) { invalidActions += 1; steps.push({ tick: world.tick + 1, raw, error: cause.message, prompt }); throw cause; }
  } };
  try {
    for (let index = 0; index < 14; index++) {
      if (Date.now() - startedAt >= LIMIT_MS) { timedOut = true; break; }
      const before = store.load(); const { event } = await tick(store, { brain, settings, strict: false });
      if (event.cognition?.source === 'fallback') fallback += 1;
      const damage = observedHazardDamage(event.outcome);
      if (damage) observed.set(key(before.agent.x, before.agent.y), { tick: event.tick, ...damage });
      events.push(event);
      const last = steps.at(-1); if (last) Object.assign(last, { event, fallback: event.cognition?.source === 'fallback' });
      if (event.action.type === 'eat') break;
    }
  } catch (cause) { error = cause.message; }
  let reversals = 0;
  for (let index = 1; index < events.length; index++) {
    const previous = moveChoice(events[index - 1].action); const current = moveChoice(events[index].action);
    if (previous && current && OPPOSITE[previous] === current) reversals += 1;
  }
  const collected = events.some(event => event.experience.after.food > event.experience.before.food);
  const ate = events.some(event => event.action.type === 'eat');
  const hazardHits = events.filter(event => observedHazardDamage(event.outcome)).length;
  const final = store.load();
  const result = { id: spec.id, budget: 14, lostTick: tracker.lost?.tick ?? steps.find(step => step.navigationMemory?.lost)?.tick ?? null,
    reacquired: tracker.reacquired, reacquiredAtTick: tracker.reacquiredAtTick, firstActionAfterReacquire,
    progressOptionOffered, progressOptionAdopted, progressAdoptions,
    returnOptionOffered, returnOptionAdopted, returnAdoptions,
    firstDeviation: firstDeviation(steps),
    reversals, hazardHits, invalidActions, fallback, collected, ate, passed: collected && ate && hazardHits === 0,
    timedOut, error, ticks: final.tick, final: final.agent, steps, events };
  store.close();
  console.log(JSON.stringify({ id: spec.id, lostTick: result.lostTick, reacquired: result.reacquired, firstActionAfterReacquire,
    progressOptionOffered, progressOptionAdopted, returnOptionOffered, returnOptionAdopted, firstDeviation: result.firstDeviation,
    reversals, hazardHits, collected, ate, passed: result.passed, timedOut, error }));
  return result;
}

const report = { model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, limitMinutes: 8, startedAt: new Date(startedAt).toISOString(),
  finishedAt: null, timedOut: false, baseline: baselineRow ? { reacquired: baselineRow.reacquired, reacquiredAtTick: baselineRow.reacquiredAtTick,
    reversals: baselineRow.reversals, hazardHits: baselineRow.hazardHits, collected: baselineRow.collected, ate: baselineRow.ate,
    passed: baselineRow.passed, invalidActions: baselineRow.invalidActions, fallback: baselineRow.fallback } : null, results: [] };
const persist = () => writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
const worker = startWorker();
try {
  const result = await runScenario(worker, SPECS[0]);
  report.results.push(result); persist();
} finally {
  await worker.close();
  report.finishedAt = new Date().toISOString();
  report.timedOut = report.timedOut || Date.now() - startedAt >= LIMIT_MS;
  persist();
}
console.log(`报告写入 ${OUT}`);
