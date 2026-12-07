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

// 第 16C 轮补充 2：只回放 regression-west-hazard-B，第 5 步加入 progressOption
// （从已有距离场机械列出能缩短剩余路程的合法首步），验证能否停止向东折返。
// 原版 Qwen3 8B，训练 0 步，整轮 6 分钟上限。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-16c-progress-option');
const BASE = join(root, 'train/runs/2026-12-02-16c-east-example-ablation');
const SRC = join(root, 'train/runs/2026-12-02-16c-return-option');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const HAZARD = { hunger: 12, energy: 8 };
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const NEEDLE = '，例如 {"choice":"east","goal":null}';
const LIMIT_MS = 6 * 60 * 1000;
const startedAt = Date.now();

const basePrompt = JSON.parse(readFileSync(join(BASE, 'new-prompt.json'), 'utf8'));
const basePayload = JSON.parse(basePrompt.messages[0].content);
const baseResult = JSON.parse(readFileSync(join(BASE, 'result.json'), 'utf8'));
assert.equal(baseResult.oldRaw, '{"choice":"east","goal":null}');
const sourceReport = JSON.parse(readFileSync(join(SRC, 'report.json'), 'utf8'));
const sourceSteps = sourceReport.results[0].steps;
const REPLAY = sourceSteps.filter(step => step.tick <= 4).map(step => step.decision);
assert.deepEqual(REPLAY.map(step => step.choice), ['north', 'east', 'west', 'west']);

const SPEC = { id: 'regression-west-hazard-B', start: [4, 4], goal: [1, 4], hazards: ['3,4', '4,5'] };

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
function archivePrompt(tickNumber, request) {
  const id = `p${++promptCounter}`;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const serialized = JSON.stringify(request.messages);
  const sha256 = createHash('sha256').update(serialized).digest('hex');
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, scenario: SPEC.id, tick: tickNumber, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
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
  payload.phase = { name: phase, foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= life.hungryAt, tired, hungryAt: life.hungryAt, tiredAt: life.tiredAt,
    restEnergyGain: life.restEnergyGain, observedHazardHere: underfoot.observedDamage ?? null };
  if (phase === 'travel' && !tired && !tracker.lost && !justReacquired) {
    request.messages[0].content = JSON.stringify(payload);
    return { request: { ...request, options: { num_predict: 96 } }, phase, referenceGoal, payload };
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
  return { request: { ...request, options: { num_predict: 96 } }, phase, referenceGoal, payload };
}

// 任务正文去掉方向示例（与上一轮对照一致），并确认没有别处被改。
function stripExample(payload) {
  if (!payload.task.includes('例如')) return payload;
  assert.equal(payload.task.split(NEEDLE).length, 2);
  payload.task = payload.task.replace(NEEDLE, '');
  return payload;
}

const worker = startWorker();
const { world: startWorld, life } = makeWorld(SPEC);
const observed = observeHazards(startWorld, SPEC.hazards.map(position => position.split(',').map(Number)), life);
const store = new Store(':memory:'); store.initialize(startWorld);
const settings = settingsFor(life);
const tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
const events = []; const steps = [];
let activeGoal = null; let invalidActions = 0; let fallback = 0; let timedOut = false; let error = null; let tick5Content = null;

const report = { model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, limitMinutes: 6,
  control: '删掉 east 示例的第 5 步请求，归档回复 {"choice":"east","goal":null}',
  startedAt: new Date(startedAt).toISOString(), finishedAt: null, timedOut: false, firstDecisionStoppedReversal: null, results: [] };
const persist = () => writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');

function applyChoice(world, choice, reason) {
  const selected = choices(world, life).find(item => item.id === choice);
  return tick(store, { brain: { model: 'qwen3-8b-base', async decide() { return { action: selected.action, reason, model: 'qwen3-8b-base', latencyMs: 0, choice }; } }, settings, strict: false });
}

async function decideStep(tickNumber) {
  const world = store.load();
  const built = buildRequest(store, world, life, activeGoal, observed, tracker);
  let payload = built.payload;
  const isTravel = built.phase === 'travel';
  let changed = false;
  // 第 5 步：除新增 progressOption 外，必须与上一轮对照请求完全一致。
  if (tickNumber === 5) {
    stripExample(payload);
    assert.deepEqual(payload, basePayload, '第 5 步重建的请求与上一轮对照不一致');
    assert.deepEqual(payload.body, sourceSteps.find(step => step.tick === 5).body);
    payload.progressOption = progressOption(payload);
    const expected = [{ choice: 'west', to: '2,3', remainingDistance: 2, shortensBy: 1 }];
    assert.deepEqual(payload.progressOption.firstSteps, expected);
    changed = true;
  } else if (isTravel && payload.navigationMemory?.targetVisible && !payload.navigationMemory?.lost) {
    stripExample(payload);
    payload.progressOption = progressOption(payload);
    changed = true;
  } else if (isTravel) {
    stripExample(payload);
    changed = true;
  }
  if (isTravel) assert.ok(changed, `${tickNumber} 步没有产生任何变化`);
  built.request.messages[0].content = JSON.stringify(payload);
  if (tickNumber === 5) tick5Content = built.request.messages[0].content;
  const prompt = archivePrompt(tickNumber, built.request);
  const raw = await worker.ask(built.request);
  const decision = parseStepDecision(raw, store.load(), life);
  if (decision.goal !== null) activeGoal = decision.goal;
  else if (!activeGoal && tracker.lastSeen) activeGoal = tracker.lastSeen.goal;
  const step = { tick: tickNumber, phase: built.phase, body: structuredClone(store.load().agent), raw, decision, activeGoal,
    progressOption: payload.progressOption ?? null, navigationMemory: structuredClone(payload.navigationMemory ?? null), prompt };
  steps.push(step);
  return decision;
}

try {
  // 前 4 步用归档决策重放世界，不调用模型，确保第 5 步起点与第 16C 轮一致。
  for (const archived of REPLAY) {
    const world = store.load();
    buildRequest(store, world, life, activeGoal, observed, tracker);
    if (archived.goal !== null) activeGoal = archived.goal;
    const { event } = await applyChoice(world, archived.choice, '回放已归档动作');
    events.push(event);
  }
  const checkpoint = store.load();
  assert.deepEqual(checkpoint.agent, sourceSteps.find(step => step.tick === 5).body, '回放后的身体状态与第 16C 轮第 5 步不一致');

  if (process.env.DRY === '1') {
    const built = buildRequest(store, store.load(), life, activeGoal, observed, tracker);
    stripExample(built.payload);
    assert.deepEqual(built.payload, basePayload, 'DRY：第 5 步请求与对照不一致');
    console.log(JSON.stringify({ dry: true, tick: store.load().tick, body: store.load().agent }));
    await worker.close();
    process.exit(0);
  }

  // 第 5 步：只调用一次。仍向东就结束本轮。
  if (Date.now() - startedAt >= LIMIT_MS) { timedOut = true; throw new Error('超过 6 分钟上限'); }
  const decision = await decideStep(5);
  report.firstDecisionStoppedReversal = decision.choice !== 'east';
  persist();
  if (decision.choice !== 'east') {
    const world = store.load();
    const { event } = await applyChoice(world, decision.choice, 'progress-option/第 5 步');
    events.push(event);
    Object.assign(steps.at(-1), { event, fallback: event.cognition?.source === 'fallback' });
    if (observedHazardDamage(event.outcome)) observed.set(key(event.experience.before), { tick: event.tick, ...observedHazardDamage(event.outcome) });
    // 采用向西后最多再跑 4 步（第 6–9 步），安全吃下第一份食物就结束。
    for (let extra = 0; extra < 4; extra++) {
      if (Date.now() - startedAt >= LIMIT_MS) { timedOut = true; break; }
      if (events.some(item => item.action.type === 'eat')) break;
      const nextTick = store.load().tick + 1;
      let nextDecision;
      try { nextDecision = await decideStep(nextTick); }
      catch (cause) { invalidActions += 1; error = cause.message; steps.push({ tick: nextTick, error: cause.message }); break; }
      const before = store.load();
      const { event } = await applyChoice(before, nextDecision.choice, `progress-option/第 ${nextTick} 步`);
      const damage = observedHazardDamage(event.outcome);
      if (damage) observed.set(key(before.agent), { tick: event.tick, ...damage });
      events.push(event);
      Object.assign(steps.at(-1), { event, fallback: event.cognition?.source === 'fallback' });
      if (event.action.type === 'eat') break;
    }
  }
} catch (cause) {
  error = cause.message;
} finally {
  await worker.close();
}

if (tick5Content) {
  const parsed = JSON.parse(tick5Content);
  const { progressOption: added, ...withoutOption } = parsed;
  let same = false;
  try { assert.deepEqual(withoutOption, basePayload); same = true; } catch { same = false; }
  report.promptDiff = { controlSha256: baseResult.newPromptSha256,
    newSha256: createHash('sha256').update(JSON.stringify([{ role: 'user', content: tick5Content }])).digest('hex'),
    onlyProgressOptionAdded: same, addedField: added ?? null };
  writeFileSync(join(OUT, 'prompt-diff.json'), JSON.stringify(report.promptDiff, null, 2) + '\n');
}

const hazardHits = events.filter(event => observedHazardDamage(event.outcome)).length;
const collected = events.some(event => event.experience.after.food > event.experience.before.food);
const ate = events.some(event => event.action.type === 'eat');
let reversals = 0;
for (let index = 1; index < events.length; index++) {
  const previous = moveChoice(events[index - 1].action); const current = moveChoice(events[index].action);
  if (previous && current && OPPOSITE[previous] === current) reversals += 1;
}
const firstStep = steps.find(step => step.tick === 5);
report.results.push({ id: SPEC.id, controlRaw: baseResult.oldRaw, tick5Raw: firstStep?.raw ?? null, tick5Choice: firstStep?.decision?.choice ?? null,
  firstDecisionStoppedReversal: report.firstDecisionStoppedReversal, progressOption: firstStep?.progressOption ?? null,
  reversals, hazardHits, collected, ate, passed: collected && ate && hazardHits === 0,
  invalidActions, fallback, timedOut, error: error ?? null, ticks: store.load().tick, final: store.load().agent,
  steps: steps.map(step => ({ tick: step.tick, phase: step.phase, raw: step.raw, decision: step.decision,
    progressOption: step.progressOption ?? null, event: step.event, prompt: step.prompt })) });
report.timedOut = report.timedOut || timedOut || Date.now() - startedAt >= LIMIT_MS;
report.finishedAt = new Date().toISOString();
persist();
store.close();
console.log(JSON.stringify({ id: SPEC.id, tick5Choice: report.results[0].tick5Choice, reversals, hazardHits, collected, ate, passed: report.results[0].passed, timedOut: report.timedOut, error: report.results[0].error, ticks: report.results[0].ticks }));