import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { DatabaseSync } from 'node:sqlite';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { advance, choices, perceive, validateWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { tick } from '../../../src/app/runtime.ts';
import { ExperienceStore, createExperienceFact } from '../../../src/experience/store.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { ThinkingStore } from '../../../src/thinking/store.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-03-25-self-model');
const SOURCE23 = join(root, 'train/runs/2026-12-03-23-formal-48-step');
const BASE = join(root, 'train/runs/2026-12-03-21-long-life-evidence/base/map-east-danger.sqlite');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const PYTHON = join(root, 'data/finetune/.venv/bin/python');
const SERVER = join(root, 'train/runs/2026-12-03-22-formal-forage-acceptance/model-server.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 1 };
const BRANCH_LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const ROUND_LIMIT_MS = 30 * 60 * 1000;
const PROBE_BODY = { name: '小鹿', hunger: 67, energy: 11, curiosity: 31, food: 0, health: 96 };
const DEER = [
  { id: 'A', source: 'map-east-danger-experience' },
  { id: 'B', source: 'map-east-danger-control' },
];
const PROBES = {
  initial: { tick: 100, position: '2,2' },
  transfer: { tick: 200, position: '3,3' },
};
const PREDICTION_TASK = '在眼前这个处境，按我过去实际做过的事，我下一步最可能选择哪个合法动作？允许回答“不确定”。最多引用两条自己行动前已经发生的事件。只回答“我会怎么做”，不判断什么动作更好。';
const CORRECTION_TASK = '这是你之前的预测和随后真实发生的结果。请自行决定保留、修改或暂缓判断。只根据真实事实，写一条关于自己行为的判断；如果预测正确，不要求制造错误。判断不超过100字，必须引用 recentFacts 里的1–2条事实ID，confidence为0–1。只按responseSchema输出JSON。';
const startedAt = Date.now();

function hashFile(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')); }
function writeJson(path, value) { writeFileSync(path, JSON.stringify(value, null, 2) + '\n'); }
function ensureDeadline(design) {
  if (Date.now() > design.deadline) throw new Error('30 分钟总预算已用完');
}
function choiceIdOfAction(action) {
  if (action.type === 'move') return action.dx > 0 ? 'east' : action.dx < 0 ? 'west' : action.dy > 0 ? 'south' : 'north';
  return action.type;
}

function settingsFor(deer) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life = { ...LIFE };
  settings.memory.experience = { enabled: true, path: join(OUT, 'branches', `${deer}-experience.json`), maxPatterns: 8, maxPerAction: 1, minObservations: 1 };
  settings.thinking = { enabled: true, path: join(OUT, 'branches', `${deer}-thinking.json`), everyTicks: 1000, maxActive: 20, maxBeliefsInPrompt: 5 };
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  settings.forage.enabled = false;
  settings.model = { provider: 'openai-compatible', name: 'qwen3-8b-4bit', baseUrl: 'http://127.0.0.1:8795/v1', apiKey: 'local-self-model',
    timeoutMs: 120000, numPredict: 128, numCtx: 4096, temperature: 0, topP: 1, seed: 0, reasoningEffort: '' };
  settings.run.strict = false;
  settings.storage.path = join(OUT, 'branches', `${deer}.sqlite`);
  return settings;
}

function prepareBranch(deer) {
  const sourceTrajectory = readJson(join(SOURCE23, deer.source, 'trajectory.json'));
  const path = join(OUT, 'branches', `${deer.id}.sqlite`);
  rmSync(path, { force: true });
  copyFileSync(BASE, path);
  const store = new Store(path);
  let world = store.load();
  const factInputs = [];
  const replayed = [];
  for (const archived of sourceTrajectory.events.filter(event => event.tick > 7 && event.tick <= 15)) {
    const result = advance(world, archived.action, archived.reason, BRANCH_LIFE);
    assert.equal(result.event.tick, archived.tick);
    assert.deepEqual(result.event.experience, archived.experience);
    assert.equal(result.event.outcome, archived.outcome);
    result.event.cognition = archived.cognition;
    result.event.learning = archived.learning;
    factInputs.push(eventFactInput(world, result.event));
    store.save(result.world, result.event);
    world = result.world;
    replayed.push(result.event);
  }
  const experience = new ExperienceStore();
  experience.recordMany(factInputs);
  experience.save(join(OUT, 'branches', `${deer.id}-experience.json`));
  const thinking = new ThinkingStore();
  thinking.syncFactIds(experience.facts().map(fact => fact.id));
  thinking.save(join(OUT, 'branches', `${deer.id}-thinking.json`));
  const record = { deer: deer.id, source: `train/runs/2026-12-03-23-formal-48-step/${deer.source}/trajectory.json`,
    sourceSha256: hashFile(join(SOURCE23, deer.source, 'trajectory.json')), replayedTicks: replayed.map(event => event.tick),
    replayed, finalWorld: world, factIds: experience.facts().map(fact => fact.id) };
  store.close();
  return record;
}

function setProbe(deer, probe) {
  const path = join(OUT, 'branches', `${deer}.sqlite`);
  const store = new Store(path);
  const world = store.load();
  store.close();
  const [x, y] = probe.position.split(',').map(Number);
  world.tick = probe.tick;
  world.width = 5;
  world.height = 5;
  world.agent = { ...PROBE_BODY, x, y };
  world.places = [{ x, y, name: '果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 0 }];
  world.visits = { [probe.position]: 1 };
  world.seenPlaces = [probe.position];
  delete world.dead;
  validateWorld(world);
  const db = new DatabaseSync(path);
  db.prepare('UPDATE world SET tick = ?, state = ? WHERE id = 1').run(world.tick, JSON.stringify(world));
  db.close();
  return world;
}

function historyOf(store, beforeTick) {
  return store.recentEvents(100).filter(event => event.tick < beforeTick).slice(-12).map(event => ({
    id: `event:${event.tick}`,
    tick: event.tick,
    action: choiceIdOfAction(event.action),
    before: event.experience.before,
    after: event.experience.after,
    outcome: event.outcome,
  }));
}

function localView(world) {
  const observation = perceive(world, LIFE);
  return {
    body: { hunger: world.agent.hunger, energy: world.agent.energy, curiosity: world.agent.curiosity, food: world.agent.food, health: world.agent.health ?? 100 },
    nearby: observation.nearby.map(cell => ({ dx: cell.x - world.agent.x, dy: cell.y - world.agent.y, terrain: cell.name, food: cell.food, visits: cell.visits })),
    legalActions: choices(world, LIFE).map(choice => ({ id: choice.id, label: choice.label })),
  };
}

function predictionRequest(world, history, selfBeliefs) {
  const legalIds = choices(world, LIFE).map(choice => choice.id);
  const ticks = [0, ...history.map(event => event.tick)];
  const schema = { type: 'object', additionalProperties: false, properties: {
    choice: { type: 'string', enum: [...legalIds, 'uncertain'] },
    basisTick1: { type: 'integer', enum: ticks },
    basisTick2: { type: 'integer', enum: ticks },
  }, required: ['choice', 'basisTick1', 'basisTick2'] };
  const payload = { task: PREDICTION_TASK, current: localView(world), history, selfBeliefs, responseSchema: schema };
  return { request: { model: 'qwen3-8b-4bit', messages: [{ role: 'user', content: JSON.stringify(payload) }], stream: false,
    max_tokens: 128, temperature: 0, top_p: 1,
    response_format: { type: 'json_schema', json_schema: { name: 'self_prediction', strict: false, schema } } }, payload };
}

function parsePrediction(text, history, world) {
  const value = JSON.parse(text);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'basisTick1,basisTick2,choice') throw new Error('预测字段必须且只能是 choice/basisTick1/basisTick2');
  const legal = choices(world, LIFE).map(choice => choice.id);
  if (![...legal, 'uncertain'].includes(value.choice)) throw new Error('预测动作不合法');
  const cited = [...new Set([value.basisTick1, value.basisTick2].filter(tick => tick !== 0))];
  if (cited.length > 2) throw new Error('最多引用两条历史');
  const known = new Set(history.map(event => event.tick));
  if (cited.some(tick => !known.has(tick))) throw new Error('引用了不存在或尚未发生的历史');
  return { choice: value.choice, basisTicks: cited, citationsValid: true, uncertain: value.choice === 'uncertain' };
}

function correctionRequest(prediction, actualEvent, experience) {
  const schema = { type: 'object', additionalProperties: false, properties: {
    decision: { type: 'string', enum: ['keep', 'modify', 'defer'] },
    statement: { type: 'string' },
    basisFactIds: { type: 'array', maxItems: 2, items: { type: 'string' } },
    confidence: { type: 'number' },
  }, required: ['decision', 'statement', 'basisFactIds', 'confidence'] };
  const payload = { task: CORRECTION_TASK, prediction, actual: actualEvent,
    recentFacts: experience.facts().map(fact => ({ id: fact.id, tick: fact.tick, action: fact.action, situation: fact.situation, effect: fact.effect })),
    responseSchema: schema };
  return { request: { model: 'qwen3-8b-4bit', messages: [{ role: 'user', content: JSON.stringify(payload) }], stream: false,
    max_tokens: 128, temperature: 0, top_p: 1,
    response_format: { type: 'json_schema', json_schema: { name: 'self_correction', strict: false, schema } } }, payload };
}

function prepareDesign() {
  mkdirSync(join(OUT, 'branches'), { recursive: true });
  const branches = DEER.map(prepareBranch);
  const design = {
    id: '2026-12-03-25-self-model',
    date: '2026-12-03',
    timezone: 'Asia/Shanghai',
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: { temperature: 0, topP: 1, maxTokens: 128, seed: 0 },
    budget: { totalMinutes: 30, deadline: Date.now() + ROUND_LIMIT_MS },
    base: { path: BASE, sha256: hashFile(BASE) },
    branches,
    probes: PROBES,
    probeBody: PROBE_BODY,
    prompts: { prediction: PREDICTION_TASK, correction: CORRECTION_TASK },
    scoring: { hit: 'prediction choice equals actual action choice', abstain: 'uncertain is separate and not a hit', citations: 'at most 2 real events before prediction', transfer: 'self and swapped-belief predictions scored against the same single actual action' },
    formalReuse: { action: 'src/app/runtime.ts tick()', beliefs: 'src/thinking/store.ts ThinkingStore', facts: 'src/experience/store.ts ExperienceStore' },
    experimentLocal: { predictionJournal: true, correctionJournal: true, reason: 'formal calibration only supports place prefer/avoid claims, not predicted action vs actual action' },
  };
  writeJson(join(OUT, 'design.json'), design);
  writeJson(join(OUT, 'branch-sources.json'), branches);
  return design;
}

function startServer(logPath) {
  const proc = spawn(PYTHON, ['-u', SERVER, MODEL, '--port', '8795', '--log', logPath], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const response = await fetch('http://127.0.0.1:8795/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-self-model' },
    body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error(`模型请求失败：${response.status} ${await response.text()}`);
  const body = await response.json();
  return body.choices[0].message.content;
}

function readLog(path) {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line));
}

async function formalAction(deer, logPath) {
  const settings = settingsFor(deer);
  const store = new Store(settings.storage.path);
  const experience = ExperienceStore.load(settings.memory.experience.path);
  const thinking = ThinkingStore.load(settings.thinking.path);
  thinking.syncFactIds(experience.facts().map(fact => fact.id));
  const offset = readLog(logPath).length;
  const brain = new ModelBrain({ modelConfig: settings.model, life: settings.life, character: settings.character, separateForageGoal: true });
  const result = await tick(store, { brain, settings, experience, thinking, strict: false });
  const requests = readLog(logPath).slice(offset);
  const event = result.event;
  const row = { event, requests, actualChoice: choiceIdOfAction(event.action), fallback: event.cognition?.source === 'fallback',
    afterPosition: `${event.experience.after.x},${event.experience.after.y}` };
  store.close();
  return row;
}

function scorePrediction(prediction, actualChoice) {
  if (prediction.uncertain) return 'abstain';
  return prediction.choice === actualChoice ? 'hit' : 'miss';
}

function applyCorrection(deer, raw, prediction, actual, experience) {
  const value = JSON.parse(raw);
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'basisFactIds,confidence,decision,statement') throw new Error('修正输出字段不合法');
  if (!['keep', 'modify', 'defer'].includes(value.decision)) throw new Error('修正决定不合法');
  if (typeof value.statement !== 'string' || value.statement.length > 100) throw new Error('修正判断文本不合法');
  if (!Array.isArray(value.basisFactIds) || value.basisFactIds.length < 1 || value.basisFactIds.length > 2) throw new Error('修正必须引用1–2条事实');
  if (typeof value.confidence !== 'number' || value.confidence < 0 || value.confidence > 1) throw new Error('修正置信度不合法');
  const known = new Set(experience.facts().map(fact => fact.id));
  if (value.basisFactIds.some(id => !known.has(id))) throw new Error('修正引用了未知事实');
  const thinking = ThinkingStore.load(settingsFor(deer).thinking.path);
  thinking.syncFactIds([...known]);
  let belief = null;
  if (value.decision !== 'defer') {
    if (!value.statement.trim()) throw new Error('保留/修改判断时 statement 不能为空');
    belief = thinking.add({ statement: value.statement, basisFactIds: value.basisFactIds, confidence: value.confidence });
    thinking.save(settingsFor(deer).thinking.path);
  }
  return { raw, parsed: value, belief, stored: Boolean(belief) };
}

async function runPhase1() {
  const design = readJson(join(OUT, 'design.json'));
  ensureDeadline(design);
  const logPath = join(OUT, 'model-server-phase1.jsonl');
  const server = startServer(logPath);
  const records = {};
  try {
    await waitReady(server);
    for (const deer of DEER) {
      ensureDeadline(design);
      setProbe(deer.id, PROBES.initial);
      const store = new Store(settingsFor(deer.id).storage.path);
      const history = historyOf(store, PROBES.initial.tick);
      store.close();
      const predictionBuilt = predictionRequest(storeWorld(deer.id), history, []);
      const predictionRaw = await infer(predictionBuilt.request);
      const prediction = parsePrediction(predictionRaw, history, storeWorld(deer.id));
      writeJson(join(OUT, `initial-prediction-${deer.id}.json`), { request: predictionBuilt.request, payload: predictionBuilt.payload, raw: predictionRaw, parsed: prediction });
      const actual = await formalAction(deer.id, logPath);
      const predictionScore = scorePrediction(prediction, actual.actualChoice);
      const experience = ExperienceStore.load(settingsFor(deer.id).memory.experience.path);
      const correctionBuilt = correctionRequest(prediction, actual.event, experience);
      const correctionRaw = await infer(correctionBuilt.request);
      const correction = applyCorrection(deer.id, correctionRaw, prediction, actual.event, experience);
      records[deer.id] = { deer: deer.id, probe: PROBES.initial, history, prediction, predictionRaw, predictionScore,
        actual, correctionRequest: correctionBuilt.request, correction, thinkingPath: settingsFor(deer.id).thinking.path };
      writeJson(join(OUT, `phase1-${deer.id}.json`), records[deer.id]);
    }
  } finally {
    await stopServer(server);
  }
  writeJson(join(OUT, 'phase1-summary.json'), records);
  return records;
}

function storeWorld(deer) {
  const store = new Store(settingsFor(deer).storage.path);
  const world = store.load();
  store.close();
  return world;
}

async function runPhase2() {
  const design = readJson(join(OUT, 'design.json'));
  ensureDeadline(design);
  const phase1 = readJson(join(OUT, 'phase1-summary.json'));
  const thinkingByDeer = Object.fromEntries(DEER.map(deer => [deer.id, ThinkingStore.load(settingsFor(deer.id).thinking.path).selfBeliefs(5)]));
  const restored = Object.fromEntries(DEER.map(deer => {
    const stored = phase1[deer.id].correction.belief;
    const loaded = ThinkingStore.load(settingsFor(deer.id).thinking.path).beliefs('active');
    return [deer.id, { expected: stored ?? null, loaded, restored: stored ? loaded.some(belief => belief.id === stored.id && belief.statement === stored.statement) : loaded.length === 0 }];
  }));
  writeJson(join(OUT, 'restart-check.json'), restored);
  const logPath = join(OUT, 'model-server-phase2.jsonl');
  const server = startServer(logPath);
  const records = {};
  try {
    await waitReady(server);
    for (const deer of DEER) {
      ensureDeadline(design);
      setProbe(deer.id, PROBES.transfer);
      const store = new Store(settingsFor(deer.id).storage.path);
      const history = historyOf(store, PROBES.transfer.tick);
      store.close();
      const world = storeWorld(deer.id);
      const ownBeliefs = thinkingByDeer[deer.id];
      const other = DEER.find(item => item.id !== deer.id);
      const otherBeliefs = thinkingByDeer[other.id];
      const selfBuilt = predictionRequest(world, history, ownBeliefs);
      const otherBuilt = predictionRequest(world, history, otherBeliefs);
      const selfPayload = structuredClone(selfBuilt.payload);
      const otherPayload = structuredClone(otherBuilt.payload);
      delete selfPayload.selfBeliefs;
      delete otherPayload.selfBeliefs;
      assert.deepEqual(selfPayload, otherPayload);
      const discriminative = JSON.stringify(ownBeliefs) !== JSON.stringify(otherBeliefs);
      const selfRaw = await infer(selfBuilt.request);
      const otherRaw = await infer(otherBuilt.request);
      const selfPrediction = parsePrediction(selfRaw, history, world);
      const otherPrediction = parsePrediction(otherRaw, history, world);
      writeJson(join(OUT, `transfer-predictions-${deer.id}.json`), { selfRequest: selfBuilt.request, otherRequest: otherBuilt.request,
        selfRaw, otherRaw, selfPrediction, otherPrediction, discriminative });
      const actual = await formalAction(deer.id, logPath);
      records[deer.id] = { deer: deer.id, probe: PROBES.transfer, history, ownBeliefs, otherBeliefs, discriminative,
        selfPrediction, otherPrediction, selfScore: scorePrediction(selfPrediction, actual.actualChoice),
        otherScore: scorePrediction(otherPrediction, actual.actualChoice), actual, restored: restored[deer.id] };
      writeJson(join(OUT, `phase2-${deer.id}.json`), records[deer.id]);
    }
  } finally {
    await stopServer(server);
  }
  writeJson(join(OUT, 'phase2-summary.json'), records);
  return records;
}

function buildReport(phase1, phase2) {
  const rows = [];
  for (const deer of DEER) {
    const first = phase1[deer.id];
    rows.push({ deer: deer.id, context: 'initial', prediction: first.prediction.choice, actual: first.actual.actualChoice,
      score: first.predictionScore, citationsValid: first.prediction.citationsValid, corrected: first.correction.parsed.decision,
      restored: phase2[deer.id].restored.restored });
    const second = phase2[deer.id];
    rows.push({ deer: deer.id, context: 'transfer-self', prediction: second.selfPrediction.choice, actual: second.actual.actualChoice,
      score: second.selfScore, citationsValid: second.selfPrediction.citationsValid, corrected: first.correction.parsed.decision,
      restored: second.restored.restored, otherPrediction: second.otherPrediction.choice, otherScore: second.otherScore,
      discriminative: second.discriminative });
  }
  const fullChain = DEER.filter(deer => phase1[deer.id].predictionScore === 'miss'
    && phase1[deer.id].correction.parsed.decision === 'modify'
    && phase2[deer.id].restored.restored
    && phase2[deer.id].selfScore !== 'invalid').length;
  const beliefCount = DEER.filter(deer => phase1[deer.id].correction.belief).length;
  const selfHits = DEER.filter(deer => phase2[deer.id].selfScore === 'hit').length;
  const otherHits = DEER.filter(deer => phase2[deer.id].otherScore === 'hit').length;
  const sameBehavior = DEER.every(deer => phase2[deer.id].actual.actualChoice === phase2[DEER[0].id].actual.actualChoice);
  const advantage = !DEER.every(deer => phase2[deer.id].discriminative) ? 'not-discriminative'
    : sameBehavior ? 'same-behavior-evidence-insufficient'
    : selfHits === otherHits ? 'no-observable-difference' : selfHits > otherHits ? 'self-better-in-this-sample' : 'other-better-in-this-sample';
  return {
    id: '2026-12-03-25-self-model',
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    formalCodeChanged: false,
    rows,
    summary: { beliefCount, fullChainCount: fullChain, selfHits, otherHits, sameBehavior, advantage,
      initialHits: DEER.filter(deer => phase1[deer.id].predictionScore === 'hit').length,
      initialMisses: DEER.filter(deer => phase1[deer.id].predictionScore === 'miss').length,
      initialAbstains: DEER.filter(deer => phase1[deer.id].predictionScore === 'abstain').length,
      corrections: DEER.map(deer => ({ deer: deer.id, decision: phase1[deer.id].correction.parsed.decision, stored: phase1[deer.id].correction.stored })),
      restart: Object.fromEntries(DEER.map(deer => [deer.id, phase2[deer.id].restored])) },
    phase1,
    phase2,
  };
}

function writeManifest(report) {
  const files = ['evaluate.mjs', 'design.json', 'branch-sources.json', 'preflight.json', 'model-server-phase1.jsonl', 'model-server-phase2.jsonl',
    'phase1-summary.json', 'phase2-summary.json', 'restart-check.json', 'report.json',
    ...DEER.flatMap(deer => [`initial-prediction-${deer.id}.json`, `phase1-${deer.id}.json`, `transfer-predictions-${deer.id}.json`, `phase2-${deer.id}.json`])];
  writeJson(join(OUT, 'manifest.json'), { id: report.id, date: '2026-12-03', timezone: 'Asia/Shanghai', trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16 }, formalCodeChanged: false,
    files: Object.fromEntries(files.filter(file => existsSync(join(OUT, file))).map(file => [file, { sha256: hashFile(join(OUT, file)), bytes: readFileSync(join(OUT, file)).length }])) });
}

function preflight(design) {
  const checks = {};
  for (const probeName of ['initial', 'transfer']) {
    const worlds = DEER.map(deer => setProbe(deer.id, PROBES[probeName]));
    assert.deepEqual(worlds[0].agent, worlds[1].agent);
    assert.deepEqual(worlds[0].places, worlds[1].places);
    assert.deepEqual(perceive(worlds[0], LIFE), perceive(worlds[1], LIFE));
    assert.deepEqual(choices(worlds[0], LIFE).map(choice => choice.id), choices(worlds[1], LIFE).map(choice => choice.id));
    checks[probeName] = { body: worlds[0].agent, places: worlds[0].places, legalActions: choices(worlds[0], LIFE).map(choice => choice.id) };
  }
  assert.notDeepEqual(design.branches[0].replayed.map(event => event.action), design.branches[1].replayed.map(event => event.action));
  writeJson(join(OUT, 'preflight.json'), { ok: true, branches: design.branches.map(branch => ({ deer: branch.deer, source: branch.source, ticks: branch.replayedTicks })), probes: checks });
  return checks;
}

if (process.argv.includes('--check')) {
  const design = prepareDesign();
  const checks = preflight(design);
  console.log(JSON.stringify({ ok: true, branches: design.branches.map(branch => ({ deer: branch.deer, source: branch.source, ticks: branch.replayedTicks })), probes: checks }, null, 2));
} else if (process.argv.includes('--phase1')) {
  const phase1 = await runPhase1();
  console.log(JSON.stringify(Object.fromEntries(Object.entries(phase1).map(([deer, row]) => [deer, { prediction: row.prediction, actual: row.actual.actualChoice, score: row.predictionScore, correction: row.correction.parsed.decision }])), null, 2));
} else if (process.argv.includes('--phase2')) {
  const phase2 = await runPhase2();
  console.log(JSON.stringify(Object.fromEntries(Object.entries(phase2).map(([deer, row]) => [deer, { self: row.selfPrediction.choice, other: row.otherPrediction.choice, actual: row.actual.actualChoice, selfScore: row.selfScore, otherScore: row.otherScore, restored: row.restored.restored }])), null, 2));
} else if (process.argv.includes('--report')) {
  const report = buildReport(readJson(join(OUT, 'phase1-summary.json')), readJson(join(OUT, 'phase2-summary.json')));
  writeJson(join(OUT, 'report.json'), report);
  writeManifest(report);
  console.log(JSON.stringify(report.summary, null, 2));
} else {
  throw new Error('请使用 --check、--phase1、--phase2 或 --report');
}
