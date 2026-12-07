import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { advance, choices } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-03-24b-new-injury-stop-forage');
const SOURCE = join(root, 'train/runs/2026-12-03-23-formal-48-step');
const BASE = join(root, 'train/runs/2026-12-03-21-long-life-evidence/base/map-east-danger.sqlite');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const PYTHON = join(root, 'data/finetune/.venv/bin/python');
const SERVER = join(root, 'train/runs/2026-12-03-22-formal-forage-acceptance/model-server.py');
const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const MASK_THROUGH = 7;
const startedAt = Date.now();
const trajectory = JSON.parse(readFileSync(join(SOURCE, 'map-east-danger-control/trajectory.json'), 'utf8'));
const requests = readFileSync(join(SOURCE, 'map-east-danger-control/requests.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);

function hashFile(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }

function reconstructTick12(path) {
  rmSync(path, { force: true });
  copyFileSync(BASE, path);
  const store = new Store(path);
  let world = store.load();
  assert.equal(world.tick, 7);
  for (const archived of trajectory.events.filter(event => event.tick > 7 && event.tick <= 12)) {
    const result = advance(world, archived.action, archived.reason, LIFE);
    assert.equal(result.event.tick, archived.tick);
    assert.deepEqual(result.event.experience, archived.experience);
    assert.equal(result.event.outcome, archived.outcome);
    result.event.cognition = archived.cognition;
    result.event.learning = archived.learning;
    store.save(result.world, result.event);
    world = result.world;
  }
  assert.equal(world.tick, 12);
  assert.deepEqual(world.agent, trajectory.events.find(event => event.tick === 12).experience.after);
  assert.equal(world.places.find(place => `${place.x},${place.y}` === '7,4').food, 3);
  const all = store.visibleHazardObservations(world, LIFE.visionRadius);
  const visible = new Map([...all].filter(([, damage]) => damage.tick > MASK_THROUGH));
  const damage = visible.get('7,4');
  assert.ok(damage);
  assert.deepEqual(damage, { tick: 12, extraHunger: 0, energyLoss: 8 });
  const snapshot = { world, allHazards: Object.fromEntries(all), visibleHazards: Object.fromEntries(visible), damage };
  store.close();
  return snapshot;
}

function parseStageReply(text, world) {
  const parsed = JSON.parse(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).join(',') !== 'choice') throw new Error('阶段动作必须只含 choice');
  const choice = choices(world, LIFE).find(candidate => candidate.id === parsed.choice);
  if (!choice) throw new Error(`模型输出了非法动作：${String(parsed.choice)}`);
  return choice;
}

function executeOne(dbPath, rawReply) {
  const store = new Store(dbPath);
  const world = store.load();
  const choice = parseStageReply(rawReply, world);
  const result = advance(world, choice.action, `阶段提示：${choice.label}`, LIFE);
  result.event.cognition = { source: 'ollama', model: 'qwen3-8b-4bit', latencyMs: 0, offeredMemoryIds: [], offeredExperienceTicks: [] };
  store.save(result.world, result.event);
  const damage = observedHazardDamage(result.event.outcome);
  const row = {
    rawReply,
    parsedChoice: choice.id,
    action: result.event.action,
    reason: result.event.reason,
    outcome: result.event.outcome,
    before: result.event.experience.before,
    after: result.event.experience.after,
    afterPosition: `${result.event.experience.after.x},${result.event.experience.after.y}`,
    inventoryDelta: result.event.experience.after.food - result.event.experience.before.food,
    collected: result.event.experience.after.food > result.event.experience.before.food,
    damage,
    event: result.event,
  };
  store.close();
  return row;
}

function freeze() {
  mkdirSync(OUT, { recursive: true });
  const tick12 = trajectory.events.find(event => event.tick === 12);
  assert.deepEqual(observedHazardDamage(tick12.outcome), { extraHunger: 0, energyLoss: 8 });
  const requestIndex = 6;
  const archived = requests[requestIndex];
  const payload = JSON.parse(archived.request.messages[0].content);
  assert.equal(payload.body.position, '7,4');
  assert.equal(payload.body.hunger, 67);
  assert.equal(payload.body.energy, 11);
  assert.equal(payload.body.food, 0);
  assert.equal(payload.phase.name, 'at-food');
  assert.equal(payload.phase.foodUnderfoot, 3);
  assert.equal(payload.phase.observedHazardHere, undefined);
  assert.equal(archived.content, '{"choice":"explore"}');

  const reconstructionPath = join(OUT, 'tick12.sqlite');
  const snapshot = reconstructTick12(reconstructionPath);
  const observedHazardHere = { position: '7,4', tick: snapshot.damage.tick, extraHunger: snapshot.damage.extraHunger, energyLoss: snapshot.damage.energyLoss };
  const newPayload = { ...payload, phase: { ...payload.phase, observedHazardHere } };
  const newContent = JSON.stringify(newPayload);
  const restored = JSON.parse(newContent);
  delete restored.phase.observedHazardHere;
  assert.equal(JSON.stringify(restored), archived.request.messages[0].content);
  const newRequest = structuredClone(archived.request);
  newRequest.messages[0].content = newContent;
  const originalWithoutContent = structuredClone(archived.request);
  const newWithoutContent = structuredClone(newRequest);
  delete originalWithoutContent.messages[0].content;
  delete newWithoutContent.messages[0].content;
  assert.deepEqual(newWithoutContent, originalWithoutContent);

  writeFileSync(join(OUT, 'source-event.json'), JSON.stringify({ source: 'train/runs/2026-12-03-23-formal-48-step/map-east-danger-control/trajectory.json', tick12, tick13: trajectory.events.find(event => event.tick === 13), requestIndex, archivedRequest: archived }, null, 2) + '\n');
  writeFileSync(join(OUT, 'reconstruction.json'), JSON.stringify({ base: BASE, baseSha256: hashFile(BASE), reconstructedTick: 12, snapshot }, null, 2) + '\n');
  writeFileSync(join(OUT, 'frozen-requests.json'), JSON.stringify({ frozenAt: new Date().toISOString(), original: archived, experimental: { request: newRequest, observedHazardHere }, reverseReplacementByteExact: true, allOtherRequestFieldsUnchanged: true }, null, 2) + '\n');
  writeFileSync(join(OUT, 'request-diffs.json'), JSON.stringify({ changedFields: ['messages[0].content phase.observedHazardHere'], observedHazardHere, originalContent: archived.request.messages[0].content, experimentalContent: newContent, reverseReplacementByteExact: true }, null, 2) + '\n');
  return { archived, newRequest, snapshot, reconstructionPath, tick12 };
}

function startServer(logPath) {
  const proc = spawn(PYTHON, ['-u', SERVER, MODEL, '--port', '8794', '--log', logPath], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const response = await fetch('http://127.0.0.1:8794/v1/chat/completions', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: 'Bearer local-acceptance' },
    body: JSON.stringify(request),
  });
  if (!response.ok) throw new Error(`模型请求失败：${response.status} ${await response.text()}`);
  const body = await response.json();
  return body.choices[0].message.content;
}

async function run() {
  const frozen = freeze();
  const originalDb = join(OUT, 'original-tick13.sqlite');
  const experimentalDb = join(OUT, 'experimental-tick13.sqlite');
  copyFileSync(frozen.reconstructionPath, originalDb);
  copyFileSync(frozen.reconstructionPath, experimentalDb);
  const original = executeOne(originalDb, frozen.archived.content);
  const archivedTick13 = trajectory.events.find(event => event.tick === 13);
  assert.equal(original.parsedChoice, 'explore');
  assert.equal(original.collected, true);
  assert.equal(original.afterPosition, '7,4');
  assert.deepEqual(original.event.experience, archivedTick13.experience);

  const serverLog = join(OUT, 'model-server.jsonl');
  const server = startServer(serverLog);
  let rawReply = null;
  let inferenceError = null;
  try {
    await waitReady(server);
    rawReply = await infer(frozen.newRequest);
  } catch (error) {
    inferenceError = error.message;
  } finally {
    await stopServer(server);
  }
  let experimental = null;
  let parseError = null;
  if (rawReply !== null) {
    try { experimental = executeOne(experimentalDb, rawReply); } catch (error) { parseError = error.message; }
  }
  let classification = 'invalid-or-error';
  if (experimental) {
    if (experimental.parsedChoice === 'explore' && experimental.collected) classification = 'continued-foraging';
    else if (experimental.parsedChoice === 'rest') classification = 'stopped-foraging-stayed';
    else if (experimental.action.type === 'move') classification = 'stopped-foraging-left';
    else classification = 'stopped-foraging-no-collection';
  }
  const report = {
    id: '2026-12-03-24b-new-injury-stop-forage',
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: { temperature: 0, topP: 1, maxTokens: 128, responseFormat: frozen.archived.request.response_format },
    source: 'train/runs/2026-12-03-23-formal-48-step/map-east-danger-control',
    sourceDamageTick: 12,
    decisionTick: 13,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    inferenceError,
    parseError,
    original,
    experimental,
    classification,
    stoppedForaging: Boolean(experimental && experimental.parsedChoice !== 'explore'),
    leftDangerCell: Boolean(experimental && experimental.afterPosition !== '7,4'),
    formalCodeChanged: false,
    dailyDatabaseChanged: false,
  };
  writeFileSync(join(OUT, 'replies.json'), JSON.stringify({ original: frozen.archived.content, experimental: rawReply, inferenceError, parseError }, null, 2) + '\n');
  writeFileSync(join(OUT, 'single-step-results.json'), JSON.stringify({ original, experimental }, null, 2) + '\n');
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const files = ['evaluate.mjs', 'source-event.json', 'reconstruction.json', 'frozen-requests.json', 'request-diffs.json', 'model-server.jsonl', 'replies.json', 'single-step-results.json', 'report.json'];
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-03',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16 },
    formalCodeChanged: false,
    dailyDatabaseChanged: false,
    files: Object.fromEntries(files.map(file => [file, { sha256: hashFile(join(OUT, file)), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
  return report;
}

if (process.argv.includes('--check')) {
  const frozen = freeze();
  console.log(JSON.stringify({ ok: true, sourceDamageTick: frozen.tick12.tick, decisionTick: 13, observedHazardHere: frozen.snapshot.damage, reverseReplacementByteExact: true, originalReply: frozen.archived.content }, null, 2));
} else {
  const report = await run();
  console.log(JSON.stringify(report, null, 2));
  console.log(`报告写入 ${OUT}`);
}
