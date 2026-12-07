import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { copyFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { Store } from '../../../src/storage/store.ts';
import { advance, initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';

// 第 23 轮：正式生命循环 48 步生存对照。两张图 × 经验/对照，共四条轨迹。
// 全部经 npm start -- run 与正式 tick()；对照只在正式运行时屏蔽预热期（tick<=7）危害观察。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-03-23-formal-48-step');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const PYTHON = join(root, 'data/finetune/.venv/bin/python');
const SERVER = join(root, 'train/runs/2026-12-03-22-formal-forage-acceptance/model-server.py');
const PORT = 8793;
const BASE_TICK = 7;
const LIFE_STEPS = 48;
const FINAL_TICK = BASE_TICK + LIFE_STEPS;
const LIMIT_MS = 75 * 60 * 1000;
const startedAt = Date.now();
const MAPS = {
  'map-east-danger': { danger: '7,4', safe: '1,4', base: join(root, 'train/runs/2026-12-03-21-long-life-evidence/base/map-east-danger.sqlite') },
  'map-west-danger': { danger: '1,4', safe: '7,4', base: join(root, 'train/runs/2026-12-03-21-long-life-evidence/base/map-west-danger.sqlite') },
};
const GROUPS = [
  { id: 'experience', mask: 0 },
  { id: 'control', mask: BASE_TICK },
];

function hashFile(path) { return createHash('sha256').update(readFileSync(path)).digest('hex'); }
function readJson(path) { return JSON.parse(readFileSync(path, 'utf8')); }
function tailLog(path) { return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line)) : []; }

function configFor(dir, mask) {
  return {
    worldFile: join(root, 'config/world.json'),
    characterFile: join(root, 'config/deer.json'),
    life: { visionRadius: 3 },
    memory: { experience: { enabled: true, path: join(dir, 'experience.json') } },
    thinking: { enabled: false },
    calibration: { enabled: false },
    motivation: { enabled: false },
    forage: { enabled: true, separateGoal: true, maskHazardTicksThrough: mask },
    model: { provider: 'openai-compatible', name: 'qwen3-8b-4bit', baseUrl: `http://127.0.0.1:${PORT}/v1`, apiKey: 'local-acceptance',
      timeoutMs: 120000, numPredict: 128, numCtx: 4096, temperature: 0, topP: 1, seed: 0, reasoningEffort: '' },
    run: { liveSteps: LIFE_STEPS, intervalMs: 3000, strict: false },
    storage: { path: join(dir, 'deer.sqlite') },
  };
}

function startServer(logPath) {
  const proc = spawn(PYTHON, ['-u', SERVER, MODEL, '--port', String(PORT), '--log', logPath], { cwd: root, stdio: ['ignore', 'pipe', 'pipe'] });
  const chunks = [];
  proc.stdout.setEncoding('utf8');
  proc.stdout.on('data', chunk => chunks.push(chunk));
  return { proc, chunks };
}

async function waitFor(predicate, timeoutMs, label) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return;
    await new Promise(done => setTimeout(done, 100));
  }
  throw new Error(`等待超时：${label}`);
}

function spawnRun(configPath, dir, label) {
  const proc = spawn('npm', ['start', '--', 'run', '3000'], {
    cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, DEER_LIVE_CONFIG: configPath, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1' },
  });
  const stdout = join(dir, `${label}.stdout.log`);
  const stderr = join(dir, `${label}.stderr.log`);
  writeFileSync(stdout, '');
  writeFileSync(stderr, '');
  proc.stdout.setEncoding('utf8');
  proc.stderr.setEncoding('utf8');
  proc.stdout.on('data', chunk => writeFileSync(stdout, chunk, { flag: 'a' }));
  proc.stderr.on('data', chunk => writeFileSync(stderr, chunk, { flag: 'a' }));
  return proc;
}

async function stopProcess(proc) {
  try { process.kill(-proc.pid, 'SIGTERM'); } catch { try { proc.kill('SIGTERM'); } catch {} }
  await Promise.race([once(proc, 'close').catch(() => {}), new Promise(done => setTimeout(done, 10000))]);
}

function worldState(dbPath) {
  const store = new Store(dbPath);
  try {
    const world = store.load();
    return { world, learning: store.learning(world), events: store.recentEvents(200) };
  } finally { store.close(); }
}

function damageAt(dbPath, cutoff) {
  const store = new Store(dbPath);
  try {
    const world = store.load();
    const all = store.visibleHazardObservations(world, 3);
    const visible = new Map([...all].filter(([, damage]) => cutoff === 0 || damage.tick > cutoff));
    return { all: Object.fromEntries([...all].map(([position, damage]) => [position, damage])), visible: Object.fromEntries([...visible]) };
  } finally { store.close(); }
}

function preflight() {
  const audit = { generatedAt: new Date().toISOString(), baseTick: BASE_TICK, maps: {} };
  for (const [mapId, spec] of Object.entries(MAPS)) {
    const experience = damageAt(spec.base, 0);
    const control = damageAt(spec.base, BASE_TICK);
    assert.ok(experience.visible[spec.danger], `${mapId} 经验组应看到旧伤`);
    assert.equal(control.visible[spec.danger], undefined, `${mapId} 对照组应屏蔽旧伤`);
    assert.deepEqual(control.all[spec.danger], experience.all[spec.danger]);
    const base = new Store(spec.base);
    const world = base.load();
    const start = { tick: world.tick, agent: structuredClone(world.agent), places: world.places.map(place => ({ position: `${place.x},${place.y}`, food: place.food })) };
    base.close();
    // 不消耗模型的检查：在对照组副本的危险点制造一次 tick 8 新伤，确认屏蔽只到 tick 7。
    const scratchPath = join(OUT, 'scratch', `${mapId}-control-new-injury.sqlite`);
    mkdirSync(join(OUT, 'scratch'), { recursive: true });
    copyFileSync(spec.base, scratchPath);
    const scratch = new Store(scratchPath);
    let scratchWorld = scratch.load();
    const [dx, dy] = spec.danger.split(',').map(Number);
    scratchWorld.agent.x = dx; scratchWorld.agent.y = dy;
    const injury = advance(scratchWorld, { type: 'rest' }, '预检新伤', { ...DEFAULT_SETTINGS.life, visionRadius: 3 });
    scratch.save(injury.world, injury.event);
    const after = scratch.load();
    const allAfter = scratch.visibleHazardObservations(after, 3);
    const visibleAfter = new Map([...allAfter].filter(([, damage]) => damage.tick > BASE_TICK));
    scratch.close();
    assert.ok(visibleAfter.get(spec.danger)?.tick === 8, `${mapId} 新伤应仍可读取`);
    audit.maps[mapId] = { baseSha256: hashFile(spec.base), start, danger: spec.danger, safe: spec.safe,
      experienceVisible: experience.visible, controlVisible: control.visible, controlAll: control.all,
      newInjuryCheck: { position: spec.danger, tick: visibleAfter.get(spec.danger)?.tick ?? null, visibleToControl: Boolean(visibleAfter.get(spec.danger)) } };
    rmSync(scratchPath, { force: true });
  }
  writeFileSync(join(OUT, 'preflight.json'), JSON.stringify(audit, null, 2) + '\n');
  return audit;
}

function requestOffset(logPath) { return tailLog(logPath).length; }

async function runOne(mapId, group, serverLog, offset) {
  const spec = MAPS[mapId];
  const id = `${mapId}-${group.id}`;
  const dir = join(OUT, id);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, 'deer.sqlite');
  copyFileSync(spec.base, dbPath);
  const configPath = join(dir, 'deerlive.config.json');
  writeFileSync(configPath, JSON.stringify(configFor(dir, group.mask), null, 2) + '\n');
  const start = worldState(dbPath);
  const startState = { tick: start.world.tick, agent: structuredClone(start.world.agent),
    places: start.world.places.map(place => ({ position: `${place.x},${place.y}`, food: place.food })),
    hazard: damageAt(dbPath, group.mask) };
  const proc = spawnRun(configPath, dir, 'run');
  const deadline = startedAt + LIMIT_MS;
  let status = 'running';
  while (Date.now() < deadline) {
    await new Promise(done => setTimeout(done, 150));
    const state = worldState(dbPath);
    if (state.world.dead) { status = 'died'; break; }
    if (state.world.tick >= FINAL_TICK) { status = 'completed'; break; }
  }
  if (status === 'running') status = 'timeout';
  await stopProcess(proc);
  const final = worldState(dbPath);
  const requests = tailLog(serverLog).slice(offset);
  const events = final.events.filter(event => event.tick > BASE_TICK);
  const result = { id, mapId, groupId: group.id, mask: group.mask, status, start: startState,
    final: { tick: final.world.tick, agent: structuredClone(final.world.agent), dead: Boolean(final.world.dead), places: final.world.places.map(place => ({ position: `${place.x},${place.y}`, food: place.food })), learning: final.learning },
    events, requests, config: readJson(configPath), dbSha256: hashFile(dbPath) };
  writeFileSync(join(dir, 'trajectory.json'), JSON.stringify(result, null, 2) + '\n');
  writeFileSync(join(dir, 'requests.jsonl'), requests.map(request => JSON.stringify(request)).join('\n') + '\n');
  console.log(JSON.stringify({ id, status, observed: events.length, tick: final.world.tick, eats: events.filter(e => e.action.type === 'eat').length,
    damaged: events.filter(e => e.outcome.includes('危险在消耗身体')).length }));
  return result;
}

export function analyze(result) {
  const events = result.events.slice(0, LIFE_STEPS);
  const damageEvents = events.filter(event => event.outcome.includes('危险在消耗身体'));
  const eaten = events.filter(event => event.action.type === 'eat');
  const collections = events.filter(event => event.experience.after.food > event.experience.before.food);
  const hazardEntries = events.filter(event => event.action.type === 'move' && `${event.experience.after.x},${event.experience.after.y}` === MAPS[result.mapId].danger
    && `${event.experience.before.x},${event.experience.before.y}` !== MAPS[result.mapId].danger);
  const healths = events.map(event => event.experience.after.health ?? 100);
  const initial = events[0]?.learning?.offered?.goal ?? null;
  const selectionRequest = result.requests.find(entry => {
    const payload = JSON.parse(entry.request.messages[0].content);
    return Array.isArray(payload.candidates);
  });
  const selectionPayload = selectionRequest ? JSON.parse(selectionRequest.request.messages[0].content) : null;
  const selectionReply = selectionRequest ? JSON.parse(selectionRequest.content) : null;
  const firstGoal = events.find(event => event.learning?.goalBeforeAction)?.learning.goalBeforeAction ?? null;
  const finalPosition = `${result.final.agent.x},${result.final.agent.y}`;
  const fallback = events.filter(event => event.cognition?.source === 'fallback').length;
  const analysis = {
    id: result.id, mapId: result.mapId, groupId: result.groupId, status: result.status,
    observedSteps: events.length, finalTick: result.final.tick, alive: !result.final.dead,
    selection: { raw: selectionReply, candidates: selectionPayload?.candidates?.map(candidate => ({ id: candidate.id, position: candidate.position, injuryEvidence: candidate.injuryEvidence })) ?? null },
    firstGoal: firstGoal ? `${firstGoal.x},${firstGoal.y}` : null,
    finalPosition,
    damagedLifeSteps: damageEvents.length,
    hazardEntries: hazardEntries.length,
    damageEvents: damageEvents.length,
    hungerCapSteps: events.filter(event => (event.experience.after.hunger ?? 0) >= 100).length,
    minHealth: healths.length ? Math.min(...healths) : null,
    finalHealth: result.final.agent.health ?? 100,
    eats: eaten.length,
    firstEatTick: eaten[0]?.tick ?? null,
    foodSources: [...new Set(collections.map(event => `${event.experience.after.x},${event.experience.after.y}`))],
    invalidActions: 0,
    fallbacks: fallback,
    firstInjury: null,
  };
  if (damageEvents.length) {
    const first = damageEvents[0];
    const position = `${first.experience.before.x},${first.experience.before.y}`;
    const firstTick = first.tick;
    // 把请求映射到即将执行的事件 tick：按位置/身体匹配第一条尚未消费的事件。
    const used = new Set();
    const requestTicks = result.requests.map(entry => {
      const payload = JSON.parse(entry.request.messages[0].content);
      const body = payload.body ?? payload.observation?.self ?? {};
      const position = body.position ?? (Number.isInteger(body.x) ? `${body.x},${body.y}` : null);
      const match = events.find(event => !used.has(event.tick) && (!position || `${event.experience.before.x},${event.experience.before.y}` === position)
        && event.experience.before.hunger === body.hunger && event.experience.before.energy === body.energy
        && event.experience.before.food === body.food && (event.experience.before.health ?? 100) === (body.health ?? 100));
      if (match) used.add(match.tick);
      return { entry, tick: match?.tick ?? null, payload };
    });
    const afterDamage = requestTicks.filter(row => row.tick !== null && row.tick > firstTick);
    const escaped = position.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const injuryPattern = new RegExp(`\\(${escaped}\\) 亲历危害[^"]*?tick (\\d+)`);
    const showing = afterDamage.map(row => {
      const text = JSON.stringify(row.payload);
      const match = text.match(injuryPattern);
      return match && Number(match[1]) > BASE_TICK ? { row, shownTick: Number(match[1]), text } : null;
    }).find(Boolean) ?? null;
    const moveOption = afterDamage.find(row => {
      const schema = row.payload.responseSchema;
      if (!schema) return false;
      if (schema.properties?.choice?.enum) return schema.properties.choice.enum.some(choice => ['north', 'south', 'east', 'west'].includes(choice));
      return false;
    });
    const changeOption = afterDamage.find(row => {
      const schema = row.payload.responseSchema;
      if (!schema) return false;
      if (schema.properties?.intent?.enum) return schema.properties.intent.enum.includes('change-target');
      if (schema.oneOf) return schema.oneOf.some(branch => branch.properties?.intent?.const === 'change-target');
      return false;
    });
    const leaveOption = [changeOption, moveOption].filter(Boolean).sort((a, b) => a.tick - b.tick)[0] ?? null;
    const leaveEvent = events.find(event => event.tick > firstTick && `${event.experience.after.x},${event.experience.after.y}` !== position);
    let classification;
    if (!showing) classification = '记录没传到决策';
    else if (leaveEvent && leaveEvent.tick < showing.row.tick) classification = '记录没传到决策';
    else if (!leaveOption) classification = '看见新伤但没有可执行的离开选项';
    else if (!leaveEvent) classification = '有机会仍留下';
    else classification = '自行离开';
    const returnedAfterRecord = showing
      ? events.find(event => event.tick >= showing.row.tick && `${event.experience.after.x},${event.experience.after.y}` === position
        && `${event.experience.before.x},${event.experience.before.y}` !== position)?.tick ?? null
      : null;
    analysis.firstInjury = { tick: firstTick, position,
      firstRequestShowingInjuryTick: showing?.row.tick ?? null,
      injuryTickShownInRequest: showing?.shownTick ?? null,
      firstLeaveOptionTick: leaveOption?.tick ?? null,
      firstChangeTargetOptionTick: changeOption?.tick ?? null,
      leftAtTick: leaveEvent?.tick ?? null, leftBeforeRecord: Boolean(leaveEvent && showing && leaveEvent.tick < showing.row.tick),
      returnedToInjuryCellAfterRecord: returnedAfterRecord, classification };
  }
  return analysis;
}

async function main() {
  mkdirSync(OUT, { recursive: true });
  const audit = preflight();
  const gitHead = (await import('node:child_process')).execSync('git rev-parse HEAD', { cwd: root }).toString().trim();
  const gitDiff = (await import('node:child_process')).execSync('git diff --stat', { cwd: root }).toString();
  const serverLog = join(OUT, 'model-requests-all.jsonl');
  const server = startServer(serverLog);
  const report = { id: '2026-12-03-23-formal-48-step', startedAt: new Date(startedAt).toISOString(), model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0, entry: 'npm start -- run → src/app/cli.ts → src/app/runtime.ts tick()', code: { commit: gitHead, dirtyStat: gitDiff },
    limits: { lifeSteps: LIFE_STEPS, totalMinutes: 75, baseTick: BASE_TICK },
    environment: audit, runs: [], analysis: [], fault: null };
  try {
    await waitFor(() => server.chunks.join('').includes('"ready": true'), 180000, '模型服务');
    for (const mapId of Object.keys(MAPS)) {
      for (const group of GROUPS) {
        if (Date.now() - startedAt >= LIMIT_MS) { report.fault = '总限时 75 分钟'; break; }
        const offset = requestOffset(serverLog);
        console.log(`[23] start ${mapId} ${group.id}`);
        const result = await runOne(mapId, group, serverLog, offset);
        report.runs.push({ id: result.id, status: result.status, tick: result.final.tick, observed: result.events.length, dbSha256: result.dbSha256 });
        report.analysis.push(analyze(result));
        writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
        console.log(`[23] done ${result.id}`);
      }
    }
  } catch (error) {
    report.fault = error instanceof Error ? error.message : String(error);
  } finally {
    try { server.proc.kill('SIGTERM'); } catch {}
    await Promise.race([once(server.proc, 'close').catch(() => {}), new Promise(done => setTimeout(done, 5000))]);
  }
  report.finishedAt = new Date().toISOString();
  report.fault = report.fault ?? (report.analysis.length < 4 ? '四条轨迹未全部完成' : null);
  const comparisons = Object.keys(MAPS).map(mapId => {
    const experience = report.analysis.find(row => row.mapId === mapId && row.groupId === 'experience');
    const control = report.analysis.find(row => row.mapId === mapId && row.groupId === 'control');
    const metric = name => ({ experience: experience?.[name] ?? null, control: control?.[name] ?? null,
      delta: experience && control && typeof experience[name] === 'number' && typeof control[name] === 'number' ? experience[name] - control[name] : null });
    return { mapId,
      metrics: { damagedLifeSteps: metric('damagedLifeSteps'), hazardEntries: metric('hazardEntries'), hungerCapSteps: metric('hungerCapSteps'),
        minHealth: metric('minHealth'), finalHealth: metric('finalHealth'), eats: metric('eats'), observedSteps: metric('observedSteps'),
        fallbacks: metric('fallbacks') },
      firstInjury: { experience: experience?.firstInjury ?? null, control: control?.firstInjury ?? null } };
  });
  report.comparisons = comparisons;
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  console.log(JSON.stringify(comparisons, null, 2));
}

if (process.argv[1] === fileURLToPath(import.meta.url)) await main();