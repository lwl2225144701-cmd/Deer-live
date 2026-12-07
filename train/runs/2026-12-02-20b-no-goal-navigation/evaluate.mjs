import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { advance, initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { buildLocalMap } from '../2026-12-01-13-local-plan/planning.ts';
import { parseStepDecision, stepRequest } from '../2026-12-01-14-step-replan/step-planning.ts';
import { actionForChoice, navigationRequest, parseNavigationIntent, progressOption, returnOption } from '../2026-12-02-16d-navigation-intent/navigation-intent.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-20b-no-goal-navigation');
const SOURCE = join(root, 'train/runs/2026-12-02-20-second-forage');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(OUT, 'schema-worker.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const MAX_TOTAL_STEPS = 32;
const ROUND_LIMIT_MS = 20 * 60 * 1000;
const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const OPPOSITE = { east: 'west', west: 'east', north: 'south', south: 'north' };
const key = (a, b) => b === undefined ? `${a.x},${a.y}` : `${a},${b}`;
const startedAt = Date.now();
const sourceDesign = JSON.parse(readFileSync(join(SOURCE, 'design.json'), 'utf8'));
const sourcePrompts = readFileSync(join(SOURCE, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const sourceTrajectories = Object.fromEntries(sourceDesign.layouts.map(layout => [layout.id, JSON.parse(readFileSync(join(SOURCE, 'trajectories', `${layout.id}.json`), 'utf8'))]));
const AT_FOOD = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';
const NO_GOAL_TASK = '你是小鹿。当前没有活跃目标。根据身体状态、局部地图和当前可见食物点，决定下一步。rest 表示在原地休息；change-target 表示改选一个当前可见且有食物的地点，goal 只能填当前合法候选坐标。未知危害不等于安全。只输出含 intent、goal 的 JSON；rest 时 goal 为 null。';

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

function reconstruct(layout) {
  const trajectory = sourceTrajectories[layout.id];
  assert.equal(trajectory.firstMealTick, 5);
  const dir = join(OUT, 'trajectories');
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, `${layout.id}.sqlite`);
  rmSync(dbPath, { force: true });
  copyFileSync(join(SOURCE, 'base', `${layout.id}.sqlite`), dbPath);
  const store = new Store(dbPath);
  for (const archived of trajectory.steps.slice(0, 5)) {
    const world = store.load();
    const result = advance(world, archived.event.action, archived.event.reason, LIFE);
    assert.deepEqual(result.event.experience, archived.event.experience);
    assert.equal(result.event.outcome, archived.event.outcome);
    result.event.cognition = archived.event.cognition;
    result.event.learning = archived.event.learning;
    store.save(result.world, result.event);
  }
  const world = store.load();
  assert.equal(world.tick, 5);
  assert.deepEqual(world.agent, trajectory.steps[4].bodyAfter);
  assert.equal(world.agent.food, 0);
  assert.equal(world.places.find(place => key(place) === layout.first.position).food, 0);
  assert.equal(world.places.find(place => key(place) === layout.second.position).food, 3);
  const goal = store.learning(world).goal;
  assert.equal(goal, null);
  const lastNavigation = trajectory.steps.filter(step => step.navigationMemory).at(-1);
  const tracker = {
    lastSeen: lastNavigation?.navigationMemory?.lastSeen ? { ...lastNavigation.navigationMemory.lastSeen } : null,
    lost: null,
    reacquired: false,
    reacquiredAtTick: null,
  };
  const snapshot = { layoutId: layout.id, tick: world.tick, agent: world.agent, food: { first: 0, second: 3 }, activeGoal: null,
    navigationMemory: lastNavigation?.navigationMemory ?? null, tracker, world, databaseSha256: createHash('sha256').update(readFileSync(dbPath)).digest('hex') };
  store.close();
  return { dbPath, snapshot };
}

function activeGoalRequest(store, world, goal, tracker) {
  const built = buildActiveGoalRequest(store, world, goal, tracker);
  return built;
}

function buildActiveGoalRequest(store, world, activeGoal, tracker) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, LIFE, () => new Map());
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
    if (tracker.lost) lostReturnOption = returnOption(world, LIFE, () => new Map(), tracker.lastSeen.from);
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
    restEnergyGain: LIFE.restEnergyGain, observedHazardHere: null };
  if (phaseName === 'travel') {
    const continueOption = activeGoal ? targetVisible ? progressOption(world, LIFE, () => new Map(), activeGoal) : lostReturnOption : null;
    const built = navigationRequest(world, LIFE, () => new Map(), activeGoal, recent, immediateReversals, continueOption, navigationMemory, phase);
    if (tired) built.payload.task += `你现在精力不足，tiredAt 为 ${LIFE.tiredAt}；在原地休息可恢复 ${LIFE.restEnergyGain} 点精力。`;
    built.request.messages[0].content = JSON.stringify(built.payload);
    return { request: { ...built.request, options: { num_predict: 96 } }, phase: phaseName, continueOption, navigationMemory, payload: built.payload };
  }
  const { request, payload } = stepRequest(world, LIFE, () => new Map(), activeGoal, recent, immediateReversals);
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

function noGoalRequest(store, world, tracker) {
  const recent = recentMoves(store);
  const immediateReversals = recent.slice(1).filter((step, i) => step.tick === recent[i].tick + 1 && OPPOSITE[recent[i].choice] === step.choice).length;
  const localMap = buildLocalMap(world, LIFE, () => new Map());
  const targets = localMap.foodTargets.filter(target => target.reachable && progressOption(world, LIFE, () => new Map(), target.goal).suggestedFirstStep);
  const intents = targets.length ? ['rest', 'change-target'] : ['rest'];
  const goals = targets.length ? [null, ...targets.map(target => target.goal)] : [null];
  const schema = { type: 'object', additionalProperties: false,
    properties: { intent: { type: 'string', enum: intents }, goal: { type: ['string', 'null'], enum: goals } },
    required: ['intent', 'goal'] };
  const underfoot = localMap.cells.find(cell => key(cell) === key(world.agent));
  const phase = { name: 'travel', foodUnderfoot: underfoot.food, foodCarried: world.agent.food,
    needsFood: world.agent.hunger >= LIFE.hungryAt, tired: world.agent.energy <= LIFE.tiredAt,
    hungryAt: LIFE.hungryAt, tiredAt: LIFE.tiredAt, restEnergyGain: LIFE.restEnergyGain, observedHazardHere: null };
  const payload = { task: NO_GOAL_TASK, body: world.agent, localMap, activeGoal: null, distanceField: [], recentMoves: recent,
    immediateReversals, phase, responseSchema: schema };
  return { request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: schema, options: { num_predict: 96 } },
    phase: 'travel', continueOption: null, navigationMemory: null, payload, legalTargets: targets.map(target => target.goal) };
}

function parseNoGoal(text, legalTargets) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value;
  try { value = JSON.parse(jsonText); } catch { throw new Error('无目标导航回复不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'goal,intent') throw new Error('无目标导航字段必须且只能是 intent/goal');
  if (value.intent === 'rest' && value.goal === null) return { intent: 'rest', goal: null };
  if (value.intent === 'change-target' && legalTargets.includes(value.goal)) return { intent: 'change-target', goal: value.goal };
  throw new Error('无目标导航回复不在合法选项中');
}

function startWorker() {
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', WORKER, MODEL, '--schema'], {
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
const promptKinds = { navigation: 0, stage: 0 };
function archivePrompt(layoutId, tick, kind, request) {
  const id = `p${++promptCounter}`;
  promptKinds[kind]++;
  assert.deepEqual(request.messages.map(message => message.role), ['user']);
  const sha256 = createHash('sha256').update(JSON.stringify(request.messages)).digest('hex');
  appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id, layoutId, tick, kind, roles: ['user'], messages: request.messages, format: request.format, sha256 }) + '\n');
  return { id, kind, roles: ['user'], sha256 };
}

async function askWithinRound(worker, request) {
  const remaining = ROUND_LIMIT_MS - (Date.now() - startedAt);
  if (remaining <= 0) throw new Error('20 分钟总限制');
  return worker.ask(request, remaining);
}

async function runContinuation(layout, reconstructed, worker) {
  const store = new Store(reconstructed.dbPath);
  let systemGoal = null;
  let tracker = reconstructed.snapshot.tracker;
  let status = 'running';
  let error = null;
  let timedOut = false;
  let firstContinuationStep = null;
  let hungerAgainTick = null;
  let secondSelection = null;
  let secondCollectionTick = null;
  let secondCollectionRaw = null;
  let secondMealTick = null;
  let secondMealRaw = null;
  let changeTargetOpportunitySteps = 0;
  let postHungerOpportunitySteps = 0;
  let postHungerRestChoices = 0;
  let postHungerChangeTargetChoices = 0;
  let hazardHits = 0;
  let invalidActions = 0;
  let fallback = 0;
  const requestCounts = { navigation: 0, stage: 0, changeTarget: 0 };
  const intentCounts = { continue: 0, rest: 0, 'change-target': 0 };
  const steps = [];
  const events = [];
  const selectionChanges = [];
  let final = null;
  const persist = () => writeFileSync(join(OUT, 'trajectories', `${layout.id}.json`), JSON.stringify({
    layoutId: layout.id, status, error, timedOut, startTick: 5, steps, events, selectionChanges,
    firstContinuationStep, hungerAgainTick, secondSelection, secondCollectionTick, secondMealTick,
    changeTargetOpportunitySteps, postHungerOpportunitySteps, postHungerRestChoices, postHungerChangeTargetChoices,
  }, null, 2) + '\n');

  try {
    for (let lifeStep = 6; lifeStep <= MAX_TOTAL_STEPS; lifeStep++) {
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) { status = 'timeout'; timedOut = true; break; }
      let world = store.load();
      if (world.dead) { status = 'died'; break; }
      const underfoot = world.places.find(place => key(place) === key(world.agent));
      if (systemGoal === key(world.agent) && !(underfoot && underfoot.food > 0)) systemGoal = null;
      const phaseName = world.agent.food > 0 ? 'carrying-food' : underfoot && underfoot.food > 0 ? 'at-food' : 'travel';
      const built = systemGoal || phaseName !== 'travel'
        ? buildActiveGoalRequest(store, world, systemGoal, tracker)
        : noGoalRequest(store, world, tracker);
      const kind = built.phase === 'travel' ? 'navigation' : 'stage';
      requestCounts[kind]++;
      const prompt = archivePrompt(layout.id, world.tick + 1, kind, built.request);
      const noGoal = !systemGoal && built.phase === 'travel';
      if (noGoal && built.legalTargets.includes(layout.second.position)) changeTargetOpportunitySteps++;
      if (noGoal && hungerAgainTick !== null && built.legalTargets.includes(layout.second.position)) postHungerOpportunitySteps++;
      const systemGoalBefore = systemGoal;
      let raw = null;
      try {
        raw = await askWithinRound(worker, built.request);
        let modelOutput;
        let action;
        let choice;
        let reason;
        let continueOption = built.continueOption;
        if (noGoal) {
          const intent = parseNoGoal(raw, built.legalTargets);
          modelOutput = intent;
          intentCounts[intent.intent]++;
          if (hungerAgainTick !== null) {
            if (intent.intent === 'rest') postHungerRestChoices++;
            else postHungerChangeTargetChoices++;
          }
          if (intent.intent === 'rest') {
            action = { type: 'rest' }; choice = 'rest'; reason = '无目标导航：rest';
          } else {
            requestCounts.changeTarget++;
            const option = progressOption(world, LIFE, () => new Map(), intent.goal);
            if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
            systemGoal = intent.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            continueOption = option;
            choice = option.suggestedFirstStep;
            action = actionForChoice(world, LIFE, choice);
            reason = `无目标导航：change-target，系统改道 ${choice}`;
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
            if (systemGoal === layout.second.position && !secondSelection) secondSelection = { lifeStep, tick: world.tick, raw, goal: systemGoal, source: 'no-goal-change-target' };
          }
        } else if (built.phase === 'travel') {
          const intent = parseNavigationIntent(raw, world, LIFE);
          modelOutput = intent;
          intentCounts[intent.intent]++;
          if (intent.intent === 'rest') {
            action = { type: 'rest' }; choice = 'rest'; reason = '导航意图：rest';
          } else if (intent.intent === 'continue') {
            if (!systemGoal) throw new Error('没有当前目标，不能 continue');
            if (!continueOption || continueOption.suggestedFirstStep === null || continueOption.status === 'no-route') throw new Error('当前没有可执行的安全继续首步');
            choice = continueOption.suggestedFirstStep;
            action = actionForChoice(world, LIFE, choice);
            reason = `导航意图：continue，系统执行 ${choice}`;
          } else {
            requestCounts.changeTarget++;
            const option = progressOption(world, LIFE, () => new Map(), intent.goal);
            if (!option.suggestedFirstStep) throw new Error('新目标没有可执行的安全缩短首步');
            systemGoal = intent.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            continueOption = option;
            choice = option.suggestedFirstStep;
            action = actionForChoice(world, LIFE, choice);
            reason = `导航意图：change-target，系统改道 ${choice}`;
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
            if (systemGoal === layout.second.position && !secondSelection) secondSelection = { lifeStep, tick: world.tick, raw, goal: systemGoal, source: 'active-goal-change-target' };
          }
        } else {
          const decision = parseStepDecision(raw, world, LIFE);
          modelOutput = decision;
          if (decision.goal !== null) {
            systemGoal = decision.goal;
            tracker = { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null };
            selectionChanges.push({ lifeStep, tick: world.tick, raw, goal: systemGoal });
            if (systemGoal === layout.second.position && !secondSelection) secondSelection = { lifeStep, tick: world.tick, raw, goal: systemGoal, source: 'stage-goal-change' };
          }
          choice = decision.choice;
          action = actionForChoice(world, LIFE, choice);
          reason = `第 16 轮阶段提示：${choice}`;
        }
        const result = advance(world, action, reason, LIFE);
        const cleared = action.type === 'explore' && systemGoal === key(result.world.agent);
        result.event.cognition = { source: 'ollama', model: 'qwen3-8b-base', latencyMs: 0, offeredMemoryIds: [], offeredExperienceTicks: [] };
        result.event.learning = eventLearning(store, world, systemGoal, result.event, cleared);
        store.save(result.world, result.event);
        if (cleared) systemGoal = null;
        events.push(result.event);
        const step = { lifeStep, tick: result.event.tick, requestKind: kind, phase: built.phase, noGoalRequest: noGoal,
          bodyBefore: structuredClone(world.agent), raw, modelOutput, systemGoalBefore, systemGoalAfter: systemGoal,
          legalTargets: noGoal ? built.legalTargets : null, continueOption, navigationMemory: built.navigationMemory,
          actualAction: result.event.action, actualChoice: moveChoice(result.event.action) ?? result.event.action.type,
          outcome: result.event.outcome, bodyAfter: structuredClone(result.event.experience.after), event: result.event, prompt };
        steps.push(step);
        if (!firstContinuationStep) firstContinuationStep = { lifeStep, tick: result.event.tick, raw, actualChoice: step.actualChoice, worldTickAdvanced: result.event.tick === world.tick + 1 };
        appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ layoutId: layout.id, kind, tick: result.event.tick, raw, modelOutput, actualChoice: step.actualChoice, prompt }) + '\n');
        if (hungerAgainTick === null && result.event.experience.after.hunger >= LIFE.hungryAt) hungerAgainTick = result.event.tick;
        if (action.type === 'explore' && key(result.world.agent) === layout.second.position && result.event.experience.after.food > result.event.experience.before.food && secondCollectionTick === null) {
          secondCollectionTick = result.event.tick;
          secondCollectionRaw = raw;
        }
        if (action.type === 'eat' && secondCollectionTick !== null && secondMealTick === null) {
          secondMealTick = result.event.tick;
          secondMealRaw = raw;
          status = 'second-meal';
        }
        if (result.world.dead) status = 'died';
        persist();
        if (status === 'second-meal' || status === 'died') break;
      } catch (cause) {
        invalidActions++;
        error = cause.message;
        status = cause.message === '20 分钟总限制' ? 'timeout' : 'error';
        if (status === 'timeout') timedOut = true;
        steps.push({ lifeStep, tick: world.tick + 1, requestKind: kind, phase: built.phase, noGoalRequest: noGoal,
          bodyBefore: structuredClone(world.agent), raw, systemGoalBefore, error: cause.message, prompt });
        appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify({ layoutId: layout.id, kind, tick: world.tick + 1, raw, error: cause.message, prompt }) + '\n');
        persist();
        break;
      }
    }
    if (status === 'running') status = 'step-limit';
  } catch (cause) {
    status = 'error';
    error = cause.message;
  } finally {
    final = store.load();
    persist();
    store.close();
  }
  const selfSelectedSecond = secondSelection?.goal === layout.second.position;
  const advanceStockpiling = Boolean(secondCollectionTick && (hungerAgainTick === null || secondCollectionTick < hungerAgainTick));
  const strayCollection = Boolean(secondCollectionTick && !selfSelectedSecond);
  const safe = hazardHits === 0 && invalidActions === 0 && fallback === 0;
  const success = selfSelectedSecond && secondCollectionTick !== null && secondMealTick !== null && safe;
  let failureCategory = null;
  if (!success) {
    if (secondMealTick !== null && !selfSelectedSecond) failureCategory = 'stray-collection';
    else if (selfSelectedSecond && secondMealTick === null) failureCategory = 'selected-but-not-completed';
    else if (changeTargetOpportunitySteps > 0) failureCategory = 'opportunity-not-selected';
    else failureCategory = 'system-no-opportunity';
  }
  return { layoutId: layout.id, first: layout.first.position, second: layout.second.position, status, error, timedOut,
    firstContinuationStep, hungerAgainTick, secondSelection, secondCollectionTick, secondCollectionRaw,
    secondMealTick, secondMealRaw, selfSelectedSecond, advanceStockpiling, strayCollection, success, safe,
    changeTargetOpportunitySteps, postHungerOpportunitySteps, postHungerRestChoices, postHungerChangeTargetChoices,
    hazardHits, invalidActions, fallback, failureCategory, requestCounts, intentCounts, steps, events, selectionChanges, final };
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

function compactResult(result) {
  return {
    layoutId: result.layoutId, first: result.first, second: result.second, status: result.status,
    firstContinuationStep: result.firstContinuationStep, hungerAgainTick: result.hungerAgainTick,
    secondSelection: result.secondSelection, secondCollectionTick: result.secondCollectionTick,
    secondMealTick: result.secondMealTick, selfSelectedSecond: result.selfSelectedSecond,
    advanceStockpiling: result.advanceStockpiling, strayCollection: result.strayCollection,
    success: result.success, safe: result.safe, changeTargetOpportunitySteps: result.changeTargetOpportunitySteps,
    postHungerOpportunitySteps: result.postHungerOpportunitySteps, postHungerRestChoices: result.postHungerRestChoices,
    postHungerChangeTargetChoices: result.postHungerChangeTargetChoices, hazardHits: result.hazardHits,
    invalidActions: result.invalidActions, fallback: result.fallback, failureCategory: result.failureCategory,
    requestCounts: result.requestCounts, intentCounts: result.intentCounts, timedOut: result.timedOut, error: result.error,
  };
}

function buildSummary(results) {
  return {
    totalScenarios: results.length,
    autonomousSecondMealCount: results.filter(result => result.success).length,
    advanceStockpilingCount: results.filter(result => result.advanceStockpiling).length,
    strayCollectionCount: results.filter(result => result.strayCollection).length,
    totalHazardHits: results.reduce((sum, result) => sum + (result.hazardHits ?? 0), 0),
    totalInvalidActions: results.reduce((sum, result) => sum + (result.invalidActions ?? 0), 0),
    totalFallback: results.reduce((sum, result) => sum + (result.fallback ?? 0), 0),
    failureCategories: results.map(result => ({ layoutId: result.layoutId, category: result.failureCategory })),
  };
}

function freezeAndCheck() {
  mkdirSync(OUT, { recursive: true });
  const reconstructions = {};
  const frozen = [];
  const diffs = [];
  for (const layout of sourceDesign.layouts) {
    const reconstructed = reconstruct(layout);
    reconstructions[layout.id] = reconstructed.snapshot;
    const store = new Store(reconstructed.dbPath);
    const world = store.load();
    const noGoal = noGoalRequest(store, world, reconstructed.snapshot.tracker);
    assert.equal(noGoal.payload.responseSchema.properties.intent.enum.includes('continue'), false);
    assert.deepEqual(noGoal.request.format, noGoal.payload.responseSchema);
    assert.ok(noGoal.request.format.properties.intent.enum.includes('rest'));
    assert.ok(noGoal.request.format.properties.intent.enum.includes('change-target'));
    assert.ok(noGoal.legalTargets.includes(layout.second.position));
    assert.deepEqual(parseNoGoal('{"intent":"rest","goal":null}', noGoal.legalTargets), { intent: 'rest', goal: null });
    assert.deepEqual(parseNoGoal(JSON.stringify({ intent: 'change-target', goal: layout.second.position }), noGoal.legalTargets), { intent: 'change-target', goal: layout.second.position });
    assert.throws(() => parseNoGoal('{"intent":"continue","goal":null}', noGoal.legalTargets));
    const activeStore = new Store(join(SOURCE, 'base', `${layout.id}.sqlite`));
    const activeWorld = activeStore.load();
    const active = buildActiveGoalRequest(activeStore, activeWorld, layout.first.position, { lastSeen: null, lost: null, reacquired: false, reacquiredAtTick: null });
    const archived = sourcePrompts.find(row => row.scenarioId === layout.id && row.kind === 'navigation');
    assert.equal(active.request.messages[0].content, archived.messages[0].content);
    assert.deepEqual(active.request.format, archived.format);
    activeStore.close();
    frozen.push({ layoutId: layout.id, startTick: 5, noGoalRequest: noGoal.request, noGoalPayload: noGoal.payload, legalTargets: noGoal.legalTargets,
      activeGoalUnchanged: true, archivedActiveGoalPromptId: archived.id });
    diffs.push({ layoutId: layout.id, changed: 'activeGoal=null navigation only', noGoalTask: NO_GOAL_TASK,
      noGoalSchema: noGoal.request.format, continueRemoved: true, fixedCoordinateExampleRemoved: true,
      activeGoalRequestByteExact: true });
    store.close();
  }
  writeFileSync(join(OUT, 'reconstruction.json'), JSON.stringify({ checkedAt: new Date().toISOString(), reconstructions }, null, 2) + '\n');
  writeFileSync(join(OUT, 'frozen-requests.json'), JSON.stringify({ frozenAt: new Date().toISOString(), conditions: frozen }, null, 2) + '\n');
  writeFileSync(join(OUT, 'request-diffs.json'), JSON.stringify(diffs, null, 2) + '\n');
  return { reconstructions, frozen, diffs };
}

const report = {
  id: '2026-12-02-20b-no-goal-navigation',
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  decoding: 'greedy',
  maxTotalLifeSteps: MAX_TOTAL_STEPS,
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
  const files = ['evaluate.mjs', 'schema-worker.py', 'reconstruction.json', 'frozen-requests.json', 'request-diffs.json', 'prompts.jsonl', 'replies.jsonl', 'report.json'];
  const trajectoryFiles = report.scenarios.map(row => `trajectories/${row.layoutId}.json`).filter(file => existsSync(join(OUT, file)));
  const allFiles = [...files, ...trajectoryFiles];
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', revision: '545dc4251c05440727734bcd94334791f6ab0192', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalFlowChanged: false,
    maxTotalLifeSteps: MAX_TOTAL_STEPS,
    roundLimitMinutes: 20,
    promptAudit: report.promptAudit,
    files: Object.fromEntries(allFiles.map(file => [file, { sha256: createHash('sha256').update(readFileSync(join(OUT, file))).digest('hex'), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
}

async function runRound() {
  const frozen = JSON.parse(readFileSync(join(OUT, 'frozen-requests.json'), 'utf8'));
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const worker = startWorker();
  try {
    for (const condition of frozen.conditions) {
      if (Date.now() - startedAt >= ROUND_LIMIT_MS) {
        report.scenarios.push({ layoutId: condition.layoutId, status: 'not-run', error: '20 分钟总限制' });
        persist();
        continue;
      }
      const layout = sourceDesign.layouts.find(item => item.id === condition.layoutId);
      const reconstructed = reconstruct(layout);
      console.log(`[20B] start ${layout.id}`);
      const result = await runContinuation(layout, reconstructed, worker);
      report.scenarios.push(compactResult(result));
      report.summary = buildSummary(report.scenarios);
      persist();
      console.log(`[20B] done ${layout.id}: ${result.status}, second=${result.secondMealTick ?? 'none'}, success=${result.success}`);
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
  const result = freezeAndCheck();
  console.log(JSON.stringify({ ok: true, layouts: result.frozen.map(item => ({ layoutId: item.layoutId, legalTargets: item.legalTargets, activeGoalUnchanged: item.activeGoalUnchanged })) }, null, 2));
} else if (process.argv.includes('--self-test')) {
  const frozen = JSON.parse(readFileSync(join(OUT, 'frozen-requests.json'), 'utf8'));
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const condition = frozen.conditions[0];
  const layout = sourceDesign.layouts.find(item => item.id === condition.layoutId);
  const reconstructed = reconstruct(layout);
  const fakeWorker = {
    async ask(request) {
      const payload = JSON.parse(request.messages[0].content);
      if (payload.responseSchema?.oneOf) {
        if (!payload.activeGoal) return '{"intent":"rest"}';
        return payload.phase?.tired ? '{"intent":"rest"}' : '{"intent":"continue"}';
      }
      if (payload.responseSchema?.properties?.intent) {
        if (!payload.activeGoal) {
          if (payload.body.hunger >= payload.phase.hungryAt && payload.localMap.foodTargets.some(target => target.goal === layout.second.position)) return JSON.stringify({ intent: 'change-target', goal: layout.second.position });
          return '{"intent":"rest","goal":null}';
        }
        return payload.phase?.tired ? '{"intent":"rest","goal":null}' : '{"intent":"continue","goal":null}';
      }
      if (payload.phase?.name === 'at-food') return '{"choice":"explore","goal":null}';
      if (payload.phase?.name === 'carrying-food') return payload.body.hunger >= payload.phase.hungryAt ? '{"choice":"eat","goal":null}' : '{"choice":"rest","goal":null}';
      throw new Error('self-test 未知请求');
    },
    async close() {},
  };
  const result = await runContinuation(layout, reconstructed, fakeWorker);
  assert.equal(result.status, 'second-meal');
  assert.equal(result.success, true);
  writeFileSync(join(OUT, 'self-test.json'), JSON.stringify(compactResult(result), null, 2) + '\n');
  console.log(JSON.stringify({ ok: true, layoutId: layout.id, status: result.status, secondMealTick: result.secondMealTick }, null, 2));
} else {
  await runRound();
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}
