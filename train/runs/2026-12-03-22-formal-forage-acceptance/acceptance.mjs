import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Store } from '../../../src/storage/store.ts';

// 第 22 轮：正式启动链路的真实验收。选点、导航、采集、进食全部经 npm start 的正式 tick()。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-03-22-formal-forage-acceptance');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const PYTHON = join(root, 'data/finetune/.venv/bin/python');
const PORT = 8791;
const BASE = {
  'map-east-danger': { danger: '7,4', safe: '1,4', base: join(root, 'train/runs/2026-12-03-21-long-life-evidence/base/map-east-danger.sqlite') },
  'map-west-danger': { danger: '1,4', safe: '7,4', base: join(root, 'train/runs/2026-12-03-21-long-life-evidence/base/map-west-danger.sqlite') },
};
const startedAt = new Date().toISOString();

function hash(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }

function configFor(mapId, dir) {
  return {
    worldFile: join(root, 'config/world.json'),
    characterFile: join(root, 'config/deer.json'),
    life: { visionRadius: 3 },
    memory: { experience: { enabled: true, path: join(dir, 'experience.json') } },
    thinking: { enabled: false },
    calibration: { enabled: false },
    motivation: { enabled: false },
    forage: { enabled: true, separateGoal: true },
    model: { provider: 'openai-compatible', name: 'qwen3-8b-4bit', baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'local-acceptance',
      timeoutMs: 120000, numPredict: 128, numCtx: 4096, temperature: 0, topP: 1, seed: 0, reasoningEffort: '' },
    run: { liveSteps: 20, intervalMs: 250, strict: false },
    storage: { path: join(dir, 'deer.sqlite') },
  };
}

function startServer(logPath) {
  const proc = spawn(PYTHON, ['-u', join(OUT, 'model-server.py'), MODEL, '--port', String(PORT), '--log', logPath], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
  });
  const lines = [];
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => lines.push(chunk));
  return { proc, lines };
}

async function waitFor(predicate, timeoutMs, label) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    if (predicate()) return;
    await new Promise(resolveDelay => setTimeout(resolveDelay, 100));
  }
  throw new Error(`等待超时：${label}`);
}

function spawnCli(configPath, dir, label) {
  const proc = spawn('npm', ['start', '--', 'run', '250'], {
    cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DEER_LIVE_CONFIG: configPath, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
  });
  const out = [];
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', chunk => out.push(chunk));
  proc.stderr.on('data', chunk => out.push(chunk));
  writeFileSync(join(dir, `${label}.stdout.log`), '');
  writeFileSync(join(dir, `${label}.stderr.log`), '');
  proc.stdout.on('data', chunk => writeFileSync(join(dir, `${label}.stdout.log`), chunk, { flag: 'a' }));
  proc.stderr.on('data', chunk => writeFileSync(join(dir, `${label}.stderr.log`), chunk, { flag: 'a' }));
  return { proc, out };
}

async function stop(proc) {
  try { process.kill(-proc.pid, 'SIGTERM'); } catch { try { proc.kill('SIGTERM'); } catch {} }
  const closed = once(proc, 'close').catch(() => {});
  await Promise.race([closed, new Promise(resolveDelay => setTimeout(resolveDelay, 8000))]);
}

function loadState(dbPath) {
  const store = new Store(dbPath);
  try {
    const world = store.load();
    return { world, learning: store.learning(world), hazards: store.visibleHazardObservations(world, 3), events: store.recentEvents(100) };
  } finally { store.close(); }
}

function serverRequests(logPath, offset = 0) {
  if (!existsSync(logPath)) return [];
  const lines = readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean);
  return lines.slice(offset).map(line => JSON.parse(line));
}
function serverLineCount(logPath) {
  if (!existsSync(logPath)) return 0;
  return readFileSync(logPath, 'utf8').trim().split('\n').filter(Boolean).length;
}

async function runOne(mapId, serverLog) {
  const spec = BASE[mapId];
  const dir = join(OUT, mapId);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'deer.sqlite');
  copyFileSync(spec.base, dbPath);
  const baseHash = hash(dbPath);
  const configPath = join(dir, 'deerlive.config.json');
  writeFileSync(configPath, JSON.stringify(configFor(mapId, dir), null, 2) + '\n');
  const requestOffset = serverLineCount(serverLog);

  const first = spawnCli(configPath, dir, 'first');
  await waitFor(() => first.out.join('').includes('[8]['), 180000, `${mapId} 第一个生命步`);
  await stop(first.proc);
  const before = loadState(dbPath);
  const beforeTick = before.world.tick;
  assert.ok(beforeTick >= 8 && beforeTick <= 9, `第一步后 tick=${beforeTick}`);
  const beforeStep = before.events.find(event => event.tick === beforeTick);
  assert.ok(beforeStep, '第一步事件');
  const goalBefore = before.learning.goal;

  const second = spawnCli(configPath, dir, 'restart');
  await waitFor(() => second.out.join('').includes('吃掉一份食物'), 180000, `${mapId} 第一次进食`);
  await stop(second.proc);
  const after = loadState(dbPath);
  const afterStep = after.events.find(event => event.tick === beforeTick + 1);
  assert.ok(afterStep, '重启后第一步事件');

  const requests = serverRequests(serverLog, requestOffset);
  const selection = requests.find(entry => {
    const payload = JSON.parse(entry.request.messages[0].content);
    return Array.isArray(payload.candidates);
  });
  assert.ok(selection, '选点请求');
  const selectionPayload = JSON.parse(selection.request.messages[0].content);
  const selectionReply = JSON.parse(selection.content);
  const expectedGoal = spec.safe;
  assert.ok(goalBefore, '第一步后应有活跃目标');
  assert.equal(`${goalBefore.x},${goalBefore.y}`, expectedGoal, '首选目标应为安全点');

  const allEvents = after.events;
  const newEvents = allEvents.filter(event => event.tick > 7);
  const eaten = newEvents.find(event => event.action.type === 'eat');
  const collected = newEvents.find(event => event.experience.after.food > event.experience.before.food);
  const damage = newEvents.filter(event => event.outcome.includes('危险在消耗身体'));
  const fallback = newEvents.filter(event => event.cognition?.source === 'fallback');
  const firstMoveAfterRestart = afterStep;
  const hazardsBefore = [...before.hazards.keys()];
  const hazardsAfter = [...after.hazards.keys()];
  const checks = {
    mapId, baseSha256: baseHash, expectedGoal,
    selection: {
      candidates: selectionPayload.candidates.map(candidate => ({ id: candidate.id, position: candidate.position, injuryEvidence: candidate.injuryEvidence })),
      reply: selectionReply,
      visibleCandidateCount: selectionPayload.candidates.length,
      dangerEvidence: selectionPayload.candidates.find(candidate => candidate.position === spec.danger)?.injuryEvidence,
      safeEvidence: selectionPayload.candidates.find(candidate => candidate.position === spec.safe)?.injuryEvidence,
    },
    restart: {
      beforeTick, afterTickAtRestart: before.world.tick, position: `${before.world.agent.x},${before.world.agent.y}`,
      body: before.world.agent, inventory: { food: before.world.agent.food, places: before.world.places.map(place => ({ position: `${place.x},${place.y}`, food: place.food })) },
      goalBefore: `${goalBefore.x},${goalBefore.y}`, hazardsBefore,
      firstAction: { tick: firstMoveAfterRestart.tick, action: firstMoveAfterRestart.action, choice: firstMoveAfterRestart.reason, outcome: firstMoveAfterRestart.outcome, cognition: firstMoveAfterRestart.cognition?.source },
      goalAfterRestart: `${firstMoveAfterRestart.learning?.offered?.goal?.x ?? ''},${firstMoveAfterRestart.learning?.offered?.goal?.y ?? ''}`,
    },
    events: newEvents.map(event => ({ tick: event.tick, action: event.action, outcome: event.outcome, cognition: event.cognition?.source, goalAfter: event.learning?.goalAfter })),
    collectedAt: collected ? `${collected.experience.after.x},${collected.experience.after.y}` : null,
    ateAtTick: eaten?.tick ?? null,
    ateOutcome: eaten?.outcome ?? null,
    damageCount: damage.length,
    fallbackCount: fallback.length,
    steps: newEvents.length,
  };
  assert.equal(collected ? `${collected.experience.after.x},${collected.experience.after.y}` : null, expectedGoal, '采集应在目标点');
  assert.ok(eaten, '应进食');
  assert.equal(damage.length, 0, '不得踩险');
  assert.equal(fallback.length, 0, '不得规则接管');
  assert.equal(checks.restart.goalBefore, checks.restart.goalAfterRestart, '重启前后目标一致');
  assert.equal(firstMoveAfterRestart.cognition?.source, 'ollama', '重启后第一步应来自模型');
  writeFileSync(join(dir, 'state.json'), JSON.stringify(checks, null, 2) + '\n');
  return checks;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const serverLog = join(OUT, 'model-requests-all.jsonl');
  const server = startServer(serverLog);
  const report = { id: '2026-12-03-22-formal-forage-acceptance', startedAt, model: 'Qwen3-8B-4bit 原版', trainingSteps: 0,
    entry: 'npm start -- run（正式 src/app/cli.ts → src/app/runtime.ts tick()）', port: PORT, runs: [], regression: null };
  try {
    await waitFor(() => server.lines.join('').includes('"ready": true'), 180000, '模型服务就绪');
    for (const mapId of Object.keys(BASE)) {
      console.log(`[22] start ${mapId}`);
      report.runs.push(await runOne(mapId, serverLog));
      writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
      console.log(`[22] done ${mapId}`);
    }
  } finally {
    try { server.proc.kill('SIGTERM'); } catch {}
    await Promise.race([once(server.proc, 'close').catch(() => {}), new Promise(resolveDelay => setTimeout(resolveDelay, 5000))]);
  }
  const regression = spawn('node', ['--test', 'test/navigation.test.ts'], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  regression.stdout.on('data', chunk => chunks.push(chunk));
  regression.stderr.on('data', chunk => chunks.push(chunk));
  await once(regression, 'close');
  report.regression = { command: 'node --test test/navigation.test.ts', output: Buffer.concat(chunks).toString('utf8').slice(-4000) };
  report.finishedAt = new Date().toISOString();
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(report.runs.map(run => ({ mapId: run.mapId, goal: run.expectedGoal, collectedAt: run.collectedAt, ateAtTick: run.ateAtTick, damage: run.damageCount, fallback: run.fallbackCount, steps: run.steps })), null, 2));
}

await main();