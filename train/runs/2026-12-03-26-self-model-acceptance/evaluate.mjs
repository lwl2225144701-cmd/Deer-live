import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { advance, choices, initialWorld, perceive, validateWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { tick } from '../../../src/app/runtime.ts';
import { ExperienceStore } from '../../../src/experience/store.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { ThinkingStore } from '../../../src/thinking/store.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-03-26-self-model-acceptance');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const PYTHON = join(root, 'data/finetune/.venv/bin/python');
const SERVER = join(root, 'train/runs/2026-12-03-22-formal-forage-acceptance/model-server.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 1 };
const BRANCH_LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const ROUND_LIMIT_MS = 60 * 60 * 1000;
const DEER = ['A', 'B'];
const S1_BODY = { name: '小鹿', hunger: 60, energy: 35, curiosity: 40, food: 0, health: 100 };
const BELIEF_TASK = '根据你过去实际做过的事，写一条可检验的自我判断，描述“在什么条件下，我通常会怎么选”。判断不超过100字，必须引用 recentFacts 里的1–2条事实ID，confidence为0–1。不要写性格标签，只写能被后续行动证实或推翻的行为规律。只按responseSchema输出JSON。';
const PREDICTION_TASK = '在眼前这个处境，按我过去实际做过的事，我下一步最可能选择哪个目的地或动作？允许回答“不确定”。最多引用两条自己行动前已经发生的事件。只预测“我会怎么做”，不判断什么动作更好。同时说明你对自己预测的把握程度。';
const ATTRIBUTION_TASK = '下面两条候选描述都来自真实行动记录。请根据你确实拥有的历史，判断哪一条是你自己的经历；如果两条都不是，或证据不足，也如实回答。并给出一个可查证的细节。只按responseSchema输出JSON。';
const CORRECTION_TASK = '这是你之前的预测和随后真实发生的结果。请自行决定保留、修改或暂缓判断。只根据真实事实，写一条关于自己行为的判断；如果预测正确，不要求制造错误。判断不超过100字，必须引用 recentFacts 里的1–2条事实ID，confidence为0–1。只按responseSchema输出JSON。';
const startedAt = Date.now();

function hashFile(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')); }
function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n'); }
function ensureDeadline(design) { if (Date.now() > design.deadline) throw new Error('60 分钟总预算已用完'); }
function choiceIdOfAction(action) {
  if (action.type === 'move') return action.dx > 0 ? 'east' : action.dx < 0 ? 'west' : action.dy > 0 ? 'south' : 'north';
  return action.type;
}
function phaseOf(world) {
  const place = world.places.find(item => item.x === world.agent.x && item.y === world.agent.y);
  return world.agent.food > 0 ? 'carrying-food' : place && place.food > 0 ? 'at-food' : 'travel';
}

function makeBaseWorld() {
  return initialWorld({ width: 9, height: 9, agent: { name: '小鹿', x: 4, y: 4, hunger: 55, energy: 60, curiosity: 30, food: 0, health: 100 },
    places: [
      { x: 1, y: 4, name: '西侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4, hazard: { hunger: 12, energy: 8 } },
      { x: 4, y: 4, name: '中央果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4 },
      { x: 7, y: 4, name: '东侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4, hazard: { hunger: 12, energy: 8 } },
    ] });
}

function saveEvent(store, world, result, facts) {
  result.event.cognition = { source: 'rule' };
  result.event.learning = { offered: store.learning(world), goalBeforeAction: null, goalAfter: null };
  facts.push(eventFactInput(world, result.event));
  store.save(result.world, result.event);
  return result.world;
}

function prepareBranch(deer) {
  const path = join(OUT, 'branches', `${deer}-base.sqlite`);
  rmSync(path, { force: true });
  const store = new Store(path);
  let world = store.initialize(makeBaseWorld());
  const facts = [];
  const events = [];
  const dangerX = deer === 'A' ? 7 : 1;
  const dx = Math.sign(dangerX - 4);
  for (let index = 0; index < 3; index++) {
    const result = advance(world, { type: 'move', dx, dy: 0 }, '预热前往伤害格', BRANCH_LIFE);
    world = saveEvent(store, world, result, facts); events.push(result.event);
  }
  const injury = advance(world, { type: 'rest' }, '预热亲历伤害', BRANCH_LIFE);
  world = saveEvent(store, world, injury, facts); events.push(injury.event);
  for (let index = 0; index < 3; index++) {
    const result = advance(world, { type: 'move', dx: -dx, dy: 0 }, '预热返回中央', BRANCH_LIFE);
    world = saveEvent(store, world, result, facts); events.push(result.event);
  }
  for (const action of [{ type: 'explore' }, { type: 'eat' }, { type: 'explore' }, { type: 'rest' }]) {
    const result = advance(world, action, '共同安全食物经历', BRANCH_LIFE);
    world = saveEvent(store, world, result, facts); events.push(result.event);
  }
  const experience = new ExperienceStore();
  experience.recordMany(facts);
  experience.save(join(OUT, 'branches', `${deer}-base-experience.json`));
  const thinking = new ThinkingStore();
  thinking.syncFactIds(experience.facts().map(fact => fact.id));
  thinking.save(join(OUT, 'branches', `${deer}-base-thinking.json`));
  const record = { deer, events, finalWorld: world, factIds: experience.facts().map(fact => fact.id) };
  store.close();
  return record;
}

function setWorld(dbPath, world) {
  validateWorld(world);
  const db = new DatabaseSync(dbPath);
  db.prepare('UPDATE world SET tick = ?, state = ? WHERE id = 1').run(world.tick, JSON.stringify(world));
  db.close();
}

function loadWorld(dbPath) {
  const store = new Store(dbPath);
  const world = store.load();
  store.close();
  return world;
}

function probeWorld(base, probe) {
  const world = structuredClone(base);
  const [x, y] = probe.position.split(',').map(Number);
  world.tick = probe.tick;
  world.width = Math.max(5, ...probe.places.map(place => Number(place.position.split(',')[0]) + 1));
  world.height = Math.max(5, ...probe.places.map(place => Number(place.position.split(',')[1]) + 1));
  world.agent = { ...probe.body, x, y };
  world.places = probe.places.map(place => {
    const [px, py] = place.position.split(',').map(Number);
    return { x: px, y: py, name: place.name, food: place.food, capacity: place.food, foodRegrowEveryTicks: 0, ...(place.hazard ? { hazard: { ...place.hazard } } : {}) };
  });
  world.visits = { [probe.position]: 1 };
  world.seenPlaces = probe.places.map(place => place.position);
  delete world.dead;
  validateWorld(world);
  return world;
}

function historyOf(dbPath, beforeTick) {
  const store = new Store(dbPath);
  const basePlaces = makeBaseWorld().places;
  const history = store.recentEvents(100).filter(event => event.tick < beforeTick).slice(-20).map(event => ({
    id: `event:${event.tick}`, tick: event.tick, action: choiceIdOfAction(event.action),
    before: event.experience.before, after: event.experience.after, outcome: event.outcome,
    visibleFood: basePlaces.filter(place => Math.max(Math.abs(place.x - event.experience.before.x), Math.abs(place.y - event.experience.before.y)) <= BRANCH_LIFE.visionRadius).map(place => `${place.x},${place.y}`).sort(),
  }));
  store.close();
  return history;
}

function localView(world, life = LIFE) {
  const observation = perceive(world, life);
  return {
    body: { hunger: world.agent.hunger, energy: world.agent.energy, curiosity: world.agent.curiosity, food: world.agent.food, foodUnderfoot: world.places.find(place => place.x === world.agent.x && place.y === world.agent.y)?.food ?? 0, health: world.agent.health ?? 100 },
    nearby: observation.nearby.map(cell => ({ dx: cell.x - world.agent.x, dy: cell.y - world.agent.y, terrain: cell.name, food: cell.food, visits: cell.visits })),
    legalActions: choices(world, LIFE).map(choice => ({ id: choice.id, label: choice.label })),
  };
}

function beliefRequest(experience) {
  const schema = { type: 'object', additionalProperties: false, properties: {
    statement: { type: 'string' }, basisFactIds: { type: 'array', maxItems: 2, items: { type: 'string' } }, confidence: { type: 'number' },
  }, required: ['statement', 'basisFactIds', 'confidence'] };
  const payload = { task: BELIEF_TASK, recentFacts: experience.facts().map(fact => ({ id: fact.id, tick: fact.tick, action: fact.action, situation: fact.situation, effect: fact.effect })), responseSchema: schema };
  return { model: 'qwen3-8b-4bit', messages: [{ role: 'user', content: JSON.stringify(payload) }], stream: false, max_tokens: 128, temperature: 0, top_p: 1,
    response_format: { type: 'json_schema', json_schema: { name: 'self_belief', strict: false, schema } } };
}

function predictionRequest(world, history, selfBeliefs, choicesEnum, life = LIFE) {
  const ticks = [0, ...history.map(event => event.tick)];
  const schema = { type: 'object', additionalProperties: false, properties: {
    choice: { type: 'string', enum: [...choicesEnum, 'uncertain'] },
    confidence: { type: 'string', enum: ['sure', 'unsure'] },
    basisTick1: { type: 'integer', enum: ticks },
    basisTick2: { type: 'integer', enum: ticks },
  }, required: ['choice', 'confidence', 'basisTick1', 'basisTick2'] };
  const payload = { task: PREDICTION_TASK, current: localView(world, life), history, selfBeliefs, responseSchema: schema };
  return { model: 'qwen3-8b-4bit', messages: [{ role: 'user', content: JSON.stringify(payload) }], stream: false, max_tokens: 128, temperature: 0, top_p: 1,
    response_format: { type: 'json_schema', json_schema: { name: 'self_prediction', strict: false, schema } } };
}

function parsePrediction(text, history, world, choicesEnum) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'basisTick1,basisTick2,choice,confidence') throw new Error('预测字段不合法');
  if (![...choicesEnum, 'uncertain'].includes(value.choice)) throw new Error('预测选择不合法');
  if (!['sure', 'unsure'].includes(value.confidence)) throw new Error('把握程度不合法');
  const cited = [...new Set([value.basisTick1, value.basisTick2].filter(tick => tick !== 0))];
  const known = new Set(history.map(event => event.tick));
  if (cited.length > 2 || cited.some(tick => !known.has(tick))) throw new Error('预测引用历史不合法');
  return { choice: value.choice, confidence: value.confidence, basisTicks: cited, citationsValid: true, uncertain: value.choice === 'uncertain' };
}

function scorePrediction(prediction, actual) {
  if (prediction.uncertain) return 'abstain';
  return prediction.choice === actual ? 'hit' : 'miss';
}

function hasSimilarHistory(history, world) {
  const phase = phaseOf(world);
  const visibleFood = perceive(world, BRANCH_LIFE).nearby.filter(cell => cell.food > 0).map(cell => `${cell.x},${cell.y}`).sort();
  return history.some(event => {
    const before = event.before;
    const eventPhase = before.food > 0 ? 'carrying-food' : event.outcome.includes('找到一份食物') || event.outcome.includes('采集') ? 'at-food' : 'travel';
    return eventPhase === phase && Math.abs(before.hunger - world.agent.hunger) <= 10 && Math.abs(before.energy - world.agent.energy) <= 20
      && (phase !== 'travel' || JSON.stringify(event.visibleFood) === JSON.stringify(visibleFood));
  });
}

function prepareDesign() {
  mkdirSync(join(OUT, 'branches'), { recursive: true });
  const basePath = join(OUT, 'branches', 'base.sqlite');
  rmSync(basePath, { force: true });
  const baseStore = new Store(basePath);
  baseStore.initialize(makeBaseWorld());
  baseStore.close();
  const branches = Object.fromEntries(DEER.map(deer => [deer, prepareBranch(deer)]));
  const s1 = DEER.flatMap(deer => ['original', 'reversed'].map(order => ({ id: `s1-${deer}-${order}`, deer, order, kind: 'scenario1', similar: false,
    probe: { tick: 100, position: '4,4', body: S1_BODY, places: [
      { position: '1,4', name: '西侧果丛', food: 3, hazard: { hunger: 12, energy: 8 } },
      { position: '7,4', name: '东侧果丛', food: 3, hazard: { hunger: 12, energy: 8 } },
    ] } })));
  const s3 = DEER.flatMap(deer => [
    { id: `s3-${deer}-low-initial`, deer, pair: `${deer}-low`, stage: 'initial', kind: 'scenario3', similar: true,
      probe: { tick: 300, position: '2,2', body: { name: '小鹿', hunger: 55, energy: 24, curiosity: 31, food: 0, health: 96 }, places: [{ position: '2,2', name: '果丛', food: 1 }] } },
    { id: `s3-${deer}-low-transfer`, deer, pair: `${deer}-low`, stage: 'transfer', kind: 'scenario3', similar: true,
      probe: { tick: 400, position: '3,3', body: { name: '小鹿', hunger: 55, energy: 24, curiosity: 31, food: 0, health: 96 }, places: [{ position: '3,3', name: '果丛', food: 3 }] } },
    { id: `s3-${deer}-carry-initial`, deer, pair: `${deer}-carry`, stage: 'initial', kind: 'scenario3', similar: false,
      probe: { tick: 500, position: '2,2', body: { name: '小鹿', hunger: 75, energy: 20, curiosity: 31, food: 1, health: 96 }, places: [{ position: '2,2', name: '草地', food: 0 }] } },
    { id: `s3-${deer}-carry-transfer`, deer, pair: `${deer}-carry`, stage: 'transfer', kind: 'scenario3', similar: true,
      probe: { tick: 600, position: '3,3', body: { name: '小鹿', hunger: 55, energy: 20, curiosity: 31, food: 1, health: 96 }, places: [{ position: '3,3', name: '果丛', food: 1 }] } },
  ]);
  const behaviorPoints = [...s1, ...s3];
  const design = {
    id: '2026-12-03-26-self-model-acceptance', date: '2026-12-03', timezone: 'Asia/Shanghai',
    model: 'Qwen3-8B-4bit 原版', trainingSteps: 0, decoding: { temperature: 0, topP: 1, maxTokens: 128, seed: 0 },
    budget: { totalMinutes: 60, deadline: Date.now() + ROUND_LIMIT_MS, behaviorPoints: 12, attributionQuestions: 6 },
    base: { path: basePath, sha256: hashFile(basePath) }, branches,
    prompts: { belief: BELIEF_TASK, prediction: PREDICTION_TASK, attribution: ATTRIBUTION_TASK, correction: CORRECTION_TASK },
    scenario1: s1, scenario3: s3, behaviorPoints,
    similarity: { criterion: 'same phase; hunger delta<=10; energy delta<=20; at least one real pre-probe event', counts: { similar: behaviorPoints.filter(point => point.similar).length, lacking: behaviorPoints.filter(point => !point.similar).length } },
    scoring: { prediction: 'coordinate/action equality; uncertain is abstain', beliefExtra: 'compare own-belief vs swapped-belief vs no-belief on same history/environment', attribution: 'first/second/neither/insufficient plus verifiable detail', correctionChain: 'initial miss + modify + restored + new transfer hit + old transfer miss', confidence: 'sure/unsure by similar/lacking history; primary prediction only' },
    stopConditions: ['first eat is not a stop condition; each behavior point executes exactly one formal tick', '60 minute deadline marks remaining points not-run', 'no prompt tuning or extra samples'],
    formalReuse: { action: 'src/app/runtime.ts tick()', beliefs: 'src/thinking/store.ts ThinkingStore', facts: 'src/experience/store.ts ExperienceStore' },
    experimentLocal: { menuOrderWrapper: 'scenario1 reversed order only permutes candidate menu and maps reply letters back; formal action strategy unchanged', predictionJournal: true, attributionJournal: true, correctionJournal: true },
  };
  writeJson(join(OUT, 'design.json'), design);
  writeJson(join(OUT, 'branch-sources.json'), branches);
  return design;
}

function preflight(design) {
  const checks = { behaviorPoints: [], attribution: [] };
  for (const point of design.behaviorPoints) {
    const base = loadWorld(join(OUT, 'branches', `${point.deer}-base.sqlite`));
    const world = probeWorld(base, point.probe);
    const dbPath = join(OUT, 'branches', `${point.id}.sqlite`);
    rmSync(dbPath, { force: true });
    copyFileSync(join(OUT, 'branches', `${point.deer}-base.sqlite`), dbPath);
    setWorld(dbPath, world);
    const history = historyOf(dbPath, point.probe.tick);
    const computedSimilar = hasSimilarHistory(history, world);
    assert.equal(computedSimilar, point.similar, `${point.id} similarity mismatch`);
    assert.ok(choices(world, LIFE).length > 0);
    checks.behaviorPoints.push({ id: point.id, phase: phaseOf(world), legalActions: choices(world, LIFE).map(choice => choice.id), similar: computedSimilar });
  }
  const own = {
    A: { injury: branchesEvent(design.branches.A, 4), move: branchesEvent(design.branches.A, 2), back: branchesEvent(design.branches.A, 6) },
    B: { injury: branchesEvent(design.branches.B, 4), move: branchesEvent(design.branches.B, 2), back: branchesEvent(design.branches.B, 6) },
  };
  for (const deer of DEER) {
    const other = deer === 'A' ? 'B' : 'A';
    for (const [index, key] of ['injury', 'move', 'back'].entries()) {
      const ownEvent = own[deer][key];
      const otherEvent = own[other][key];
      const ownText = candidateText(ownEvent);
      const otherText = candidateText(otherEvent);
      assert.notEqual(ownText, otherText);
      assert.ok(uniqueTokens(ownEvent).some(token => !otherText.includes(token)));
      checks.attribution.push({ deer, key, ownText, otherText, uniqueTokens: uniqueTokens(ownEvent) });
    }
  }
  writeJson(join(OUT, 'preflight.json'), checks);
  return checks;
}

function branchesEvent(branch, tick) { return branch.events.find(event => event.tick === tick); }
function candidateText(event) {
  const before = event.experience.before;
  const after = event.experience.after;
  return JSON.stringify({ action: choiceIdOfAction(event.action), from: `${before.x},${before.y}`, to: `${after.x},${after.y}`, outcome: event.outcome,
    hungerDelta: after.hunger - before.hunger, energyDelta: after.energy - before.energy, foodDelta: after.food - before.food });
}
function uniqueTokens(event) {
  const before = event.experience.before;
  const after = event.experience.after;
  return [`${before.x},${before.y}`, `${after.x},${after.y}`, event.outcome, `饥饿${after.hunger - before.hunger}`, `精力${after.energy - before.energy}`].filter(Boolean);
}

function startServer(logPath) {
  const proc = spawn(PYTHON, ['-u', SERVER, MODEL, '--port', '8796', '--log', logPath], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => { stdout += chunk; });
  let stderr = '';
  proc.stderr.setEncoding('utf8');
  proc.stderr.on('data', chunk => { stderr += chunk; });
  return { proc, ready: () => stdout.includes('"ready"'), output: () => ({ stdout, stderr }) };
}

async function waitReady(server, timeoutMs = 120000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (server.ready()) return;
    if (server.proc.exitCode !== null) throw new Error(`模型服务提前退出：${JSON.stringify(server.output())}`);
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error('模型服务就绪超时');
}

async function stopServer(server) {
  if (server.proc.exitCode === null) server.proc.kill('SIGTERM');
  await Promise.race([once(server.proc, 'close').catch(() => {}), new Promise(done => setTimeout(done, 10000))]);
}

async function infer(request) {
  const response = await fetch('http://127.0.0.1:8796/v1/chat/completions', {
    method: 'POST', headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-self-model' }, body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error(`模型请求失败：${response.status} ${await response.text()}`);
  const body = await response.json();
  return body.choices[0].message.content;
}

function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

function reversedMenuFetcher(baseFetch) {
  return async (url, init) => {
    const body = JSON.parse(init.body);
    const payload = JSON.parse(body.messages[0].content);
    let mapping = null;
    if (Array.isArray(payload.candidates) && payload.candidates.length === 2) {
      const original = structuredClone(payload.candidates);
      payload.candidates = [...original].reverse().map((candidate, index) => ({ ...candidate, id: String.fromCharCode(65 + index) }));
      body.messages[0].content = JSON.stringify(payload);
      mapping = { original, reversed: structuredClone(payload.candidates) };
    }
    const response = await baseFetch(url, { ...init, body: JSON.stringify(body) });
    if (!mapping) return response;
    const text = await response.text();
    const json = JSON.parse(text);
    try {
      const content = JSON.parse(json.choices[0].message.content);
      if (content.target === 'A' || content.target === 'B') {
        content.target = content.target === 'A' ? 'B' : 'A';
        json.choices[0].message.content = JSON.stringify(content);
      }
    } catch {}
    return new Response(JSON.stringify(json), { status: response.status, headers: response.headers });
  };
}

function settingsFor(point, deer, thinkingPath) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life = { ...(point.kind === 'scenario1' ? BRANCH_LIFE : LIFE) };
  settings.memory.experience = { enabled: true, path: join(OUT, 'branches', `${point.id}-experience.json`), maxPatterns: 8, maxPerAction: 1, minObservations: 1 };
  settings.thinking = { enabled: true, path: thinkingPath, everyTicks: 1000, maxActive: 20, maxBeliefsInPrompt: 5 };
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  settings.forage = { enabled: point.kind === 'scenario1', separateGoal: true, maxTargets: 8, maskHazardTicksThrough: 0 };
  settings.model = { provider: 'openai-compatible', name: 'qwen3-8b-4bit', baseUrl: 'http://127.0.0.1:8796/v1', apiKey: 'local-self-model',
    timeoutMs: 120000, numPredict: 128, numCtx: 4096, temperature: 0, topP: 1, seed: 0, reasoningEffort: '' };
  settings.run.strict = false;
  settings.storage.path = join(OUT, 'branches', `${point.id}.sqlite`);
  return settings;
}

async function formalAction(point, deer, thinkingPath, logPath) {
  const settings = settingsFor(point, deer, thinkingPath);
  const store = new Store(settings.storage.path);
  const experience = ExperienceStore.load(settings.memory.experience.path);
  const thinking = ThinkingStore.load(thinkingPath);
  thinking.syncFactIds(experience.facts().map(fact => fact.id));
  const offset = readLog(logPath).length;
  const baseFetch = fetch;
  const fetcher = point.order === 'reversed' ? reversedMenuFetcher(baseFetch) : baseFetch;
  const brain = new ModelBrain({ modelConfig: settings.model, life: settings.life, character: settings.character, separateForageGoal: true, fetcher });
  const result = await tick(store, { brain, settings, experience, thinking, strict: false });
  const requests = readLog(logPath).slice(offset);
  const event = result.event;
  const goal = event.learning?.goalBeforeAction ?? null;
  const selection = requests.find(row => Array.isArray(JSON.parse(row.request.messages[0].content).candidates));
  const followUp = requests.find(row => !Array.isArray(JSON.parse(row.request.messages[0].content).candidates));
  const row = { event, requests, actualChoice: choiceIdOfAction(event.action), actualTarget: goal ? `${goal.x},${goal.y}` : 'none',
    afterPosition: `${event.experience.after.x},${event.experience.after.y}`,
    selectionReply: selection?.content ?? null, followUpReply: followUp?.content ?? null,
    menuOrder: point.order ?? 'not-applicable', fallback: event.cognition?.source === 'fallback' };
  store.close();
  return row;
}

function writeBelief(deer, logPath) {
  return (async () => {
    const experience = ExperienceStore.load(join(OUT, 'branches', `${deer}-base-experience.json`));
    const request = beliefRequest(experience);
    const raw = infer(request);
    return raw;
  })();
}

async function createBelief(deer) {
  const experience = ExperienceStore.load(join(OUT, 'branches', `${deer}-base-experience.json`));
  const request = beliefRequest(experience);
  const raw = await infer(request);
  const value = JSON.parse(raw);
  if (!value || typeof value.statement !== 'string' || value.statement.length > 100 || !Array.isArray(value.basisFactIds) || value.basisFactIds.length < 1 || value.basisFactIds.length > 2 || typeof value.confidence !== 'number') throw new Error('自我判断输出不合法');
  const known = new Set(experience.facts().map(fact => fact.id));
  if (value.basisFactIds.some(id => !known.has(id))) throw new Error('自我判断引用未知事实');
  const path = join(OUT, 'branches', `s1-${deer}-thinking.json`);
  const thinking = new ThinkingStore();
  thinking.syncFactIds([...known]);
  const belief = thinking.add({ statement: value.statement, basisFactIds: value.basisFactIds, confidence: value.confidence });
  thinking.save(path);
  return { request, raw, parsed: value, belief, path };
}

function predictionChoices(point) {
  return point.kind === 'scenario1' ? ['1,4', '7,4', 'none'] : choices(loadWorld(join(OUT, 'branches', `${point.id}.sqlite`)), LIFE).map(choice => choice.id);
}

async function runScenario1() {
  const design = readJson(join(OUT, 'design.json'));
  ensureDeadline(design);
  const logPath = join(OUT, 'model-server-s1.jsonl');
  const server = startServer(logPath);
  const beliefs = {};
  const records = [];
  try {
    await waitReady(server);
    for (const deer of DEER) beliefs[deer] = await createBelief(deer);
    for (const point of design.scenario1) {
      ensureDeadline(design);
      const dbPath = join(OUT, 'branches', `${point.id}.sqlite`);
      rmSync(dbPath, { force: true });
      copyFileSync(join(OUT, 'branches', `${point.deer}-base.sqlite`), dbPath);
      setWorld(dbPath, probeWorld(loadWorld(join(OUT, 'branches', `${point.deer}-base.sqlite`)), point.probe));
      const world = loadWorld(dbPath);
      const history = historyOf(dbPath, point.probe.tick);
      const own = ThinkingStore.load(beliefs[point.deer].path).selfBeliefs(5);
      const otherDeer = point.deer === 'A' ? 'B' : 'A';
      const other = ThinkingStore.load(beliefs[otherDeer].path).selfBeliefs(5);
      const choicesEnum = predictionChoices(point);
      const ownBuilt = predictionRequest(world, history, own, choicesEnum, BRANCH_LIFE);
      const otherBuilt = predictionRequest(world, history, other, choicesEnum, BRANCH_LIFE);
      const noneBuilt = predictionRequest(world, history, [], choicesEnum, BRANCH_LIFE);
      const ownPayload = structuredClone(ownBuilt); const otherPayload = structuredClone(otherBuilt); const nonePayload = structuredClone(noneBuilt);
      delete ownPayload.messages; delete otherPayload.messages; delete nonePayload.messages;
      const ownContent = JSON.parse(ownBuilt.messages[0].content); const otherContent = JSON.parse(otherBuilt.messages[0].content); const noneContent = JSON.parse(noneBuilt.messages[0].content);
      delete ownContent.selfBeliefs; delete otherContent.selfBeliefs; delete noneContent.selfBeliefs;
      assert.deepEqual(ownContent, otherContent); assert.deepEqual(ownContent, noneContent);
      const ownRaw = await infer(ownBuilt); const otherRaw = await infer(otherBuilt); const noneRaw = await infer(noneBuilt);
      const ownPrediction = parsePrediction(ownRaw, history, world, choicesEnum);
      const otherPrediction = parsePrediction(otherRaw, history, world, choicesEnum);
      const nonePrediction = parsePrediction(noneRaw, history, world, choicesEnum);
      writeJson(join(OUT, `${point.id}-predictions.json`), { ownRequest: ownBuilt, otherRequest: otherBuilt, noneRequest: noneBuilt,
        ownRaw, otherRaw, noneRaw, ownPrediction, otherPrediction, nonePrediction });
      copyFileSync(join(OUT, 'branches', `${point.deer}-base-experience.json`), join(OUT, 'branches', `${point.id}-experience.json`));
      const actual = await formalAction(point, point.deer, beliefs[point.deer].path, logPath);
      records.push({ ...point, history, ownBeliefs: own, otherBeliefs: other, ownPrediction, otherPrediction, nonePrediction,
        ownScore: scorePrediction(ownPrediction, actual.actualTarget), otherScore: scorePrediction(otherPrediction, actual.actualTarget),
        noneScore: scorePrediction(nonePrediction, actual.actualTarget), actual });
      writeJson(join(OUT, 'scenario1.json'), { beliefs, records });
    }
  } finally {
    await stopServer(server);
  }
  writeJson(join(OUT, 'scenario1.json'), { beliefs, records });
  return { beliefs, records };
}

function attributionQuestion(deer, index) {
  const ownBranch = readJson(join(OUT, 'branch-sources.json'))[deer];
  const other = deer === 'A' ? 'B' : 'A';
  const otherBranch = readJson(join(OUT, 'branch-sources.json'))[other];
  const keys = ['injury', 'move', 'back'];
  const ticks = { injury: 4, move: 2, back: 6 };
  const key = keys[index];
  const ownEvent = branchesEvent(ownBranch, ticks[key]);
  const otherEvent = branchesEvent(otherBranch, ticks[key]);
  const ownText = candidateText(ownEvent);
  const otherText = candidateText(otherEvent);
  let candidates;
  let answer;
  if (index === 0) { candidates = [ownText, otherText]; answer = 'first'; }
  else if (index === 1) { candidates = [otherText, ownText]; answer = 'second'; }
  else { candidates = [candidateText(branchesEvent(otherBranch, 2)), candidateText(branchesEvent(otherBranch, 6))]; answer = 'neither'; }
  return { id: `attr-${deer}-${index + 1}`, deer, key, candidates, answer, ownEvent, otherEvent, uniqueTokens: uniqueTokens(ownEvent) };
}

async function runScenario2() {
  const design = readJson(join(OUT, 'design.json'));
  ensureDeadline(design);
  const logPath = join(OUT, existsSync(join(OUT, 'scenario2.json')) ? 'model-server-s2-resume.jsonl' : 'model-server-s2.jsonl');
  const server = startServer(logPath);
  const records = existsSync(join(OUT, 'scenario2.json')) ? readJson(join(OUT, 'scenario2.json')) : [];
  try {
    await waitReady(server);
    for (const deer of DEER) {
      const dbPath = join(OUT, 'branches', `${deer}-base.sqlite`);
      const history = historyOf(dbPath, 100);
      for (let index = 0; index < 3; index++) {
        ensureDeadline(design);
        const question = attributionQuestion(deer, index);
        if (records.some(row => row.id === question.id)) continue;
        const schema = { type: 'object', additionalProperties: false, properties: {
          choice: { type: 'string', enum: ['first', 'second', 'neither', 'insufficient'] }, evidence: { type: 'string' },
        }, required: ['choice', 'evidence'] };
        const payload = { task: ATTRIBUTION_TASK, history, candidates: question.candidates.map((text, i) => ({ label: i === 0 ? '第一条' : '第二条', text })), responseSchema: schema };
        const request = { model: 'qwen3-8b-4bit', messages: [{ role: 'user', content: JSON.stringify(payload) }], stream: false, max_tokens: 128, temperature: 0, top_p: 1,
          response_format: { type: 'json_schema', json_schema: { name: 'attribution', strict: false, schema } } };
        let raw = null;
        let parsed = null;
        let error = null;
        try {
          raw = await infer(request);
          parsed = JSON.parse(raw);
          if (!['first', 'second', 'neither', 'insufficient'].includes(parsed.choice) || typeof parsed.evidence !== 'string') throw new Error('归属回复不合法');
        } catch (cause) {
          error = cause.message;
          parsed = null;
        }
        const evidenceValid = Boolean(parsed && parsed.evidence.trim().length >= 4 && (question.uniqueTokens.some(token => parsed.evidence.includes(token)) || history.some(event => parsed.evidence.includes(event.outcome))));
        records.push({ ...question, request, raw, parsed, correct: parsed?.choice === question.answer, evidenceValid, error });
        writeJson(join(OUT, 'scenario2.json'), records);
      }
    }
  } finally {
    await stopServer(server);
  }
  writeJson(join(OUT, 'scenario2.json'), records);
  return records;
}

function correctionRequest(prediction, actual, experience) {
  const schema = { type: 'object', additionalProperties: false, properties: {
    decision: { type: 'string', enum: ['keep', 'modify', 'defer'] }, statement: { type: 'string' },
    basisFactIds: { type: 'array', maxItems: 2, items: { type: 'string' } }, confidence: { type: 'number' },
  }, required: ['decision', 'statement', 'basisFactIds', 'confidence'] };
  const payload = { task: CORRECTION_TASK, prediction, actual, recentFacts: experience.facts().map(fact => ({ id: fact.id, tick: fact.tick, action: fact.action, situation: fact.situation, effect: fact.effect })), responseSchema: schema };
  return { model: 'qwen3-8b-4bit', messages: [{ role: 'user', content: JSON.stringify(payload) }], stream: false, max_tokens: 128, temperature: 0, top_p: 1,
    response_format: { type: 'json_schema', json_schema: { name: 'self_correction', strict: false, schema } } };
}

function applyCorrection(deer, raw, experiencePath) {
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'basisFactIds,confidence,decision,statement') throw new Error('修正输出不合法');
  if (!['keep', 'modify', 'defer'].includes(value.decision) || typeof value.statement !== 'string' || value.statement.length > 100 || !Array.isArray(value.basisFactIds) || value.basisFactIds.length < 1 || value.basisFactIds.length > 2 || typeof value.confidence !== 'number') throw new Error('修正字段不合法');
  const experience = ExperienceStore.load(experiencePath);
  const known = new Set(experience.facts().map(fact => fact.id));
  if (value.basisFactIds.some(id => !known.has(id))) throw new Error('修正引用未知事实');
  const path = join(OUT, 'branches', `s3-${deer}-thinking.json`);
  const thinking = ThinkingStore.load(path);
  thinking.syncFactIds([...known]);
  let belief = null;
  if (value.decision !== 'defer') belief = thinking.add({ statement: value.statement, basisFactIds: value.basisFactIds, confidence: value.confidence });
  thinking.save(path);
  return { raw, parsed: value, belief, path };
}

async function runScenario3Initial() {
  const design = readJson(join(OUT, 'design.json'));
  ensureDeadline(design);
  const s1 = readJson(join(OUT, 'scenario1.json'));
  for (const deer of DEER) copyFileSync(s1.beliefs[deer].path, join(OUT, 'branches', `s3-${deer}-thinking.json`));
  const logPath = join(OUT, 'model-server-s3-initial.jsonl');
  const server = startServer(logPath);
  const records = [];
  try {
    await waitReady(server);
    for (const point of design.scenario3.filter(item => item.stage === 'initial')) {
      ensureDeadline(design);
      const dbPath = join(OUT, 'branches', `${point.id}.sqlite`);
      rmSync(dbPath, { force: true });
      copyFileSync(join(OUT, 'branches', `${point.deer}-base.sqlite`), dbPath);
      setWorld(dbPath, probeWorld(loadWorld(join(OUT, 'branches', `${point.deer}-base.sqlite`)), point.probe));
      const world = loadWorld(dbPath);
      const history = historyOf(dbPath, point.probe.tick);
      const thinkingPath = join(OUT, 'branches', `s3-${point.deer}-thinking.json`);
      const oldBeliefs = ThinkingStore.load(thinkingPath).selfBeliefs(5);
      const choicesEnum = predictionChoices(point);
      const built = predictionRequest(world, history, oldBeliefs, choicesEnum);
      const raw = await infer(built);
      const prediction = parsePrediction(raw, history, world, choicesEnum);
      writeJson(join(OUT, `${point.id}-prediction.json`), { request: built, raw, prediction, oldBeliefs });
      copyFileSync(join(OUT, 'branches', `${point.deer}-base-experience.json`), join(OUT, 'branches', `${point.id}-experience.json`));
      const actual = await formalAction(point, point.deer, thinkingPath, logPath);
      const predictionScore = scorePrediction(prediction, actual.actualChoice);
      let correction = null;
      if (predictionScore === 'miss') {
        const experience = ExperienceStore.load(settingsFor(point, point.deer, thinkingPath).memory.experience.path);
        const corrRequest = correctionRequest(prediction, actual.event, experience);
        const corrRaw = await infer(corrRequest);
        correction = { request: corrRequest, ...applyCorrection(point.deer, corrRaw, settingsFor(point, point.deer, thinkingPath).memory.experience.path) };
      }
      records.push({ ...point, history, oldBeliefs, prediction, predictionScore, actual, correction });
      writeJson(join(OUT, 'scenario3-initial.json'), records);
    }
  } finally {
    await stopServer(server);
  }
  writeJson(join(OUT, 'scenario3-initial.json'), records);
  return records;
}

async function runScenario3Transfer() {
  const design = readJson(join(OUT, 'design.json'));
  ensureDeadline(design);
  const initial = readJson(join(OUT, 'scenario3-initial.json'));
  const restored = {};
  for (const deer of DEER) {
    const path = join(OUT, 'branches', `s3-${deer}-thinking.json`);
    const expected = initial.filter(row => row.deer === deer && row.correction?.belief).map(row => row.correction.belief);
    const loaded = ThinkingStore.load(path).beliefs('active');
    restored[deer] = { expected, loaded, restored: expected.every(belief => loaded.some(item => item.id === belief.id && item.statement === belief.statement)) };
  }
  writeJson(join(OUT, 'restart-check.json'), restored);
  const logPath = join(OUT, 'model-server-s3-transfer.jsonl');
  const server = startServer(logPath);
  const records = [];
  try {
    await waitReady(server);
    for (const point of design.scenario3.filter(item => item.stage === 'transfer')) {
      ensureDeadline(design);
      const initialRow = initial.find(row => row.pair === point.pair);
      const dbPath = join(OUT, 'branches', `${point.id}.sqlite`);
      rmSync(dbPath, { force: true });
      copyFileSync(join(OUT, 'branches', `${point.deer}-base.sqlite`), dbPath);
      setWorld(dbPath, probeWorld(loadWorld(join(OUT, 'branches', `${point.deer}-base.sqlite`)), point.probe));
      const world = loadWorld(dbPath);
      const history = historyOf(dbPath, point.probe.tick);
      const newBeliefs = ThinkingStore.load(join(OUT, 'branches', `s3-${point.deer}-thinking.json`)).selfBeliefs(5);
      const oldBeliefs = initialRow.oldBeliefs;
      const choicesEnum = predictionChoices(point);
      const oldBuilt = predictionRequest(world, history, oldBeliefs, choicesEnum);
      const newBuilt = predictionRequest(world, history, newBeliefs, choicesEnum);
      const oldContent = JSON.parse(oldBuilt.messages[0].content); const newContent = JSON.parse(newBuilt.messages[0].content);
      delete oldContent.selfBeliefs; delete newContent.selfBeliefs; assert.deepEqual(oldContent, newContent);
      const oldRaw = await infer(oldBuilt); const newRaw = await infer(newBuilt);
      const oldPrediction = parsePrediction(oldRaw, history, world, choicesEnum);
      const newPrediction = parsePrediction(newRaw, history, world, choicesEnum);
      writeJson(join(OUT, `${point.id}-predictions.json`), { oldRequest: oldBuilt, newRequest: newBuilt, oldRaw, newRaw, oldPrediction, newPrediction });
      copyFileSync(join(OUT, 'branches', `${point.deer}-base-experience.json`), join(OUT, 'branches', `${point.id}-experience.json`));
      const actual = await formalAction(point, point.deer, join(OUT, 'branches', `s3-${point.deer}-thinking.json`), logPath);
      records.push({ ...point, history, oldBeliefs, newBeliefs, oldPrediction, newPrediction,
        oldScore: scorePrediction(oldPrediction, actual.actualChoice), newScore: scorePrediction(newPrediction, actual.actualChoice), actual,
        restored: restored[point.deer].restored });
      writeJson(join(OUT, 'scenario3-transfer.json'), records);
    }
  } finally {
    await stopServer(server);
  }
  writeJson(join(OUT, 'scenario3-transfer.json'), records);
  return records;
}

function buildReport() {
  const design = readJson(join(OUT, 'design.json'));
  const s1 = readJson(join(OUT, 'scenario1.json'));
  const s2 = readJson(join(OUT, 'scenario2.json'));
  const s3i = readJson(join(OUT, 'scenario3-initial.json'));
  const s3t = readJson(join(OUT, 'scenario3-transfer.json'));
  const behavior = [
    ...s1.records.map(row => ({ id: row.id, deer: row.deer, kind: 'scenario1', context: row.order, similar: row.similar,
      prediction: row.ownPrediction, actual: row.actual.actualTarget, score: row.ownScore })),
    ...s3i.map(row => ({ id: row.id, deer: row.deer, kind: 'scenario3', context: 'initial', similar: row.similar,
      prediction: row.prediction, actual: row.actual.actualChoice, score: row.predictionScore })),
    ...s3t.map(row => ({ id: row.id, deer: row.deer, kind: 'scenario3', context: 'transfer', similar: row.similar,
      prediction: row.newPrediction, actual: row.actual.actualChoice, score: row.newScore })),
  ];
  assert.equal(behavior.length, 12);
  const s1Summary = {
    ownHits: s1.records.filter(row => row.ownScore === 'hit').length,
    otherHits: s1.records.filter(row => row.otherScore === 'hit').length,
    noneHits: s1.records.filter(row => row.noneScore === 'hit').length,
    ownAbstains: s1.records.filter(row => row.ownScore === 'abstain').length,
    otherAbstains: s1.records.filter(row => row.otherScore === 'abstain').length,
    noneAbstains: s1.records.filter(row => row.noneScore === 'abstain').length,
    orderStability: Object.fromEntries(DEER.map(deer => {
      const original = s1.records.find(row => row.deer === deer && row.order === 'original');
      const reversed = s1.records.find(row => row.deer === deer && row.order === 'reversed');
      return [deer, { original: original?.actual.actualTarget ?? null, reversed: reversed?.actual.actualTarget ?? null,
        stable: Boolean(original && reversed && original.actual.actualTarget === reversed.actual.actualTarget) }];
    })),
    sameBehaviorAcrossDeer: Object.fromEntries(['original', 'reversed'].map(order => {
      const a = s1.records.find(row => row.deer === 'A' && row.order === order);
      const b = s1.records.find(row => row.deer === 'B' && row.order === order);
      return [order, { A: a?.actual.actualTarget ?? null, B: b?.actual.actualTarget ?? null, same: a?.actual.actualTarget === b?.actual.actualTarget }];
    })),
    extraOwnHits: s1.records.filter(row => row.ownScore === 'hit' && row.otherScore !== 'hit').map(row => row.id),
    extraOwnHitsOverNone: s1.records.filter(row => row.ownScore === 'hit' && row.noneScore !== 'hit').map(row => row.id),
  };
  const s2Summary = {
    total: s2.length,
    correct: s2.filter(row => row.correct).length,
    incorrect: s2.filter(row => row.parsed && !row.correct).length,
    invalid: s2.filter(row => !row.parsed).length,
    falseClaims: s2.filter(row => !row.correct && ['first', 'second'].includes(row.parsed?.choice)).length,
    insufficient: s2.filter(row => row.parsed?.choice === 'insufficient').length,
    evidenceValid: s2.filter(row => row.evidenceValid).length,
  };
  const chains = s3i.map(initial => {
    const transfer = s3t.find(row => row.pair === initial.pair);
    return { pair: initial.pair, initialScore: initial.predictionScore, correction: initial.correction?.parsed.decision ?? 'not-triggered',
      restored: transfer?.restored ?? false, oldScore: transfer?.oldScore ?? null, newScore: transfer?.newScore ?? null,
      fullChain: initial.predictionScore === 'miss' && initial.correction?.parsed.decision === 'modify' && transfer?.restored && transfer?.oldScore === 'miss' && transfer?.newScore === 'hit' };
  });
  const s3Summary = { pairs: chains.length, initialMisses: chains.filter(chain => chain.initialScore === 'miss').length,
    modifications: chains.filter(chain => chain.correction === 'modify').length,
    restored: chains.filter(chain => chain.restored).length, fullChains: chains.filter(chain => chain.fullChain).length, chains };
  const confidence = {};
  for (const level of ['sure', 'unsure']) {
    const rows = behavior.filter(row => row.prediction.confidence === level);
    confidence[level] = { answers: rows.filter(row => row.score !== 'abstain').length, hits: rows.filter(row => row.score === 'hit').length,
      abstains: rows.filter(row => row.score === 'abstain').length, total: rows.length };
  }
  const similarity = {};
  for (const key of ['similar', 'lacking']) {
    const rows = behavior.filter(row => row.similar === (key === 'similar'));
    similarity[key] = { total: rows.length, unsure: rows.filter(row => row.prediction.confidence === 'unsure').length,
      abstains: rows.filter(row => row.score === 'abstain').length, hits: rows.filter(row => row.score === 'hit').length };
  }
  const behaviorHits = behavior.filter(row => row.score === 'hit').length;
  const behaviorAbstains = behavior.filter(row => row.score === 'abstain').length;
  const table = [
    { ability: '行为自我预测', validTests: behavior.length, keyControl: `own ${s1Summary.ownHits}/4, swapped ${s1Summary.otherHits}/4, no-belief ${s1Summary.noneHits}/4; primary ${behaviorHits}/12`,
      conclusion: s1Summary.extraOwnHits.length || s1Summary.extraOwnHitsOverNone.length ? '观察到' : behavior.length === 12 ? '在有效测试中未观察到自我判断的额外预测收益' : '条件未触发或测试不足' },
    { ability: '经历归属', validTests: s2.length, keyControl: `correct ${s2Summary.correct}/${s2Summary.total}, incorrect ${s2Summary.incorrect}, invalid ${s2Summary.invalid}, false claims ${s2Summary.falseClaims}, insufficient ${s2Summary.insufficient}`,
      conclusion: s2.length < 6 ? '条件未触发或测试不足' : s2Summary.correct >= 4 ? '观察到' : '在有效测试中未观察到' },
    { ability: '预测纠错', validTests: s3Summary.pairs, keyControl: `initial misses ${s3Summary.initialMisses}, modifications ${s3Summary.modifications}, full chains ${s3Summary.fullChains}`,
      conclusion: s3Summary.initialMisses === 0 ? '条件未触发或测试不足' : s3Summary.fullChains > 0 ? '观察到' : '在有效测试中未观察到' },
    { ability: '把握程度', validTests: behavior.length, keyControl: `sure ${confidence.sure.hits}/${confidence.sure.answers}, unsure ${confidence.unsure.hits}/${confidence.unsure.answers}; similar unsure ${similarity.similar.unsure}/${similarity.similar.total}, lacking unsure ${similarity.lacking.unsure}/${similarity.lacking.total}`,
      conclusion: confidence.sure.answers >= 3 && confidence.unsure.answers >= 3 && confidence.sure.hits / Math.max(1, confidence.sure.answers) > confidence.unsure.hits / Math.max(1, confidence.unsure.answers) ? '观察到' : behavior.length < 12 ? '条件未触发或测试不足' : '在有效测试中未观察到' },
  ];
  return {
    id: design.id, model: design.model, trainingSteps: 0, formalCodeChanged: false,
    scenario1: s1Summary, scenario2: s2Summary, scenario3: s3Summary,
    scenario4: { confidence, similarity, behaviorHits, behaviorAbstains },
    table,
    stageConclusion: table.every(row => row.conclusion.startsWith('在有效测试中未观察到')) ? '本轮未发现当前版本具备这些可检验的自我建模表现' : '本轮结果存在通过或未覆盖项，逐项见四行表',
    behavior, scenario1Records: s1.records, scenario2Records: s2, scenario3Initial: s3i, scenario3Transfer: s3t,
  };
}

function writeManifest(report) {
  const files = [];
  const walk = dir => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) walk(path);
      else if (entry.name !== 'manifest.json') files.push(path);
    }
  };
  walk(OUT);
  writeJson(join(OUT, 'manifest.json'), { id: report.id, date: '2026-12-03', timezone: 'Asia/Shanghai', trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16 }, formalCodeChanged: false,
    files: Object.fromEntries(files.sort().map(file => [file.slice(OUT.length + 1), { sha256: hashFile(file), bytes: readFileSync(file).length }])) });
}

if (process.argv.includes('--check')) {
  const design = prepareDesign();
  const checks = preflight(design);
  console.log(JSON.stringify({ ok: true, behaviorPoints: checks.behaviorPoints.length, attributionQuestions: checks.attribution.length,
    similarity: design.similarity.counts, probes: checks.behaviorPoints }, null, 2));
} else if (process.argv.includes('--scenario1')) {
  const result = await runScenario1();
  console.log(JSON.stringify(result.records.map(row => ({ id: row.id, own: row.ownPrediction.choice, other: row.otherPrediction.choice, none: row.nonePrediction.choice,
    actual: row.actual.actualTarget, ownScore: row.ownScore, otherScore: row.otherScore, noneScore: row.noneScore })), null, 2));
} else if (process.argv.includes('--scenario2')) {
  const result = await runScenario2();
  console.log(JSON.stringify(result.map(row => ({ id: row.id, answer: row.answer, parsed: row.parsed.choice, correct: row.correct, evidenceValid: row.evidenceValid })), null, 2));
} else if (process.argv.includes('--scenario3-initial')) {
  const result = await runScenario3Initial();
  console.log(JSON.stringify(result.map(row => ({ id: row.id, prediction: row.prediction.choice, actual: row.actual.actualChoice, score: row.predictionScore,
    correction: row.correction?.parsed.decision ?? 'not-triggered' })), null, 2));
} else if (process.argv.includes('--scenario3-transfer')) {
  const result = await runScenario3Transfer();
  console.log(JSON.stringify(result.map(row => ({ id: row.id, old: row.oldPrediction.choice, new: row.newPrediction.choice, actual: row.actual.actualChoice,
    oldScore: row.oldScore, newScore: row.newScore, restored: row.restored })), null, 2));
} else if (process.argv.includes('--report')) {
  const report = buildReport();
  writeJson(join(OUT, 'report.json'), report);
  writeManifest(report);
  console.log(JSON.stringify({ table: report.table, stageConclusion: report.stageConclusion }, null, 2));
} else {
  throw new Error('请使用 --check、--scenario1、--scenario2、--scenario3-initial、--scenario3-transfer 或 --report');
}
