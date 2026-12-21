import { test } from 'node:test';
import { request } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, initialWorld } from '../src/world/world.ts';
import { WorldController } from '../src/web/controller.ts';
import type { Brain } from '../src/agent/brain.ts';
import { createWebServer } from '../src/web/server.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { CalibrationStore } from '../src/calibration/store.ts';
import { MotivationStore } from '../src/motivation/store.ts';

const decision = { action: { type: 'rest' as const }, choice: 'rest', model: 'test', latencyMs: 1, reason: 'test choice' };
function fixture(brain: Brain) {
  const store = new Store(':memory:');
  const settings = structuredClone(DEFAULT_SETTINGS); settings.run.intervalMs = 5;
  return { store, settings, controller: new WorldController(store, settings, brain) };
}

test('2D观察不推进存档；模型单步仍经现有循环原子保存', async () => {
  const f = fixture({ decide: async () => decision });
  try {
    assert.equal(f.controller.snapshot().world.tick, 0);
    assert.equal(f.controller.snapshot().simulation.running, false);
    await f.controller.step();
    assert.equal(f.controller.snapshot().world.tick, 1);
    assert.equal(f.controller.snapshot().events[0].cognition?.source, 'ollama');
  } finally { await f.controller.close(); f.store.close(); }
});

test('2D连续运行串行推理，拒绝并发单步，暂停取消推理且不提交', async () => {
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  let concurrent = 0, maxConcurrent = 0;
  const f = fixture({ decide: async (_w, _m, signal) => {
    concurrent++; maxConcurrent = Math.max(maxConcurrent, concurrent); entered();
    try { return await new Promise((_resolve, reject) => signal!.addEventListener('abort', () => reject(signal!.reason), { once: true })); }
    finally { concurrent--; }
  } });
  try {
    f.controller.start(); await started;
    assert.throws(() => f.controller.step(), /正在行动/);
    f.controller.start();
    f.controller.pause(); await f.controller.close();
    assert.equal(f.controller.snapshot().world.tick, 0);
    assert.equal(f.controller.snapshot().simulation.busy, false);
    assert.equal(f.controller.snapshot().simulation.running, false);
    assert.equal(maxConcurrent, 1);
  } finally { await f.controller.close(); f.store.close(); }
});

test('2D保留严格模式与规则接管边界，异常后可以重新操作', async () => {
  const f = fixture({ model: 'broken', decide: async () => { throw new Error('测试推理失败'); } });
  try {
    f.settings.run.strict = true;
    await f.controller.step();
    assert.equal(f.controller.snapshot().world.tick, 0);
    assert.equal(f.controller.snapshot().simulation.error, '测试推理失败');
    f.settings.run.strict = false;
    await f.controller.step();
    assert.equal(f.controller.snapshot().world.tick, 1);
    assert.equal(f.controller.snapshot().events[0].cognition?.source, 'fallback');
    assert.equal(f.controller.snapshot().simulation.busy, false);
  } finally { await f.controller.close(); f.store.close(); }
});

test('内核 HTTP 只允许本机同源控制，纯 API 模式不托管 2D 页面且不泄漏源码和存档', async () => {
  const f = fixture({ decide: async () => decision });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  try {
    const rootRes = await fetch(url + '/');
    assert.equal(rootRes.status, 404);
    assert.match(((await rootRes.json()) as { error: string }).error, /3D/);
    const first = await (await fetch(url + '/api/state')).json() as any;
    assert.equal(first.world.tick, 0);
    const blocked = await fetch(url + '/api/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' }, body: '{"action":"run"}' });
    assert.equal(blocked.status, 403);
    const badHost = await new Promise<number>(resolve => {
      const req = request(url + '/api/state', { headers: { Host: 'attacker.example' } }, res => { res.resume(); resolve(res.statusCode!); }); req.end();
    });
    assert.equal(badHost, 403);
    for (const path of ['/data/newborn.sqlite', '/src/web/server.ts', '/%2e%2e%2fpackage.json']) assert.equal((await fetch(url + path)).status, 404);
    const step = await fetch(url + '/api/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url }, body: '{"action":"step"}' });
    assert.equal(step.status, 200); await f.controller.close();
    assert.equal(f.controller.snapshot().world.tick, 1);
  } finally { await f.controller.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); f.store.close(); }
});

test('页面状态把同一步的采集与环境伤害同时投影出来', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const store = new Store(':memory:');
  try {
    const world = store.initialize(initialWorld({ width: 3, height: 3,
      agent: { name: '小鹿', x: 1, y: 1, hunger: 70, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 1, y: 1, name: '危险果丛', food: 2, capacity: 2, hazard: { hunger: 12, energy: 8 } }] }));
    const result = advance(world, { type: 'explore' }, '测试采集并受伤', settings.life);
    store.save(result.world, result.event);
    const controller = new WorldController(store, settings, { decide: async () => decision });
    const view = controller.snapshot().eventViews.at(-1)!;
    assert.equal(view.collected, true);
    assert.deepEqual(view.damage, { extraHunger: 12, energyLoss: 8, healthLoss: 2 });
    assert.match(view.summary, /采到 1 份食物/);
    assert.match(view.summary, /危险果丛 · 被荆棘划伤（健康-2，精力-8，饥饿\+12）/);
    assert.equal(view.before?.food, 0);
    assert.equal(view.after?.food, 1);
    assert.ok(controller.snapshot().hazards.some(hazard => hazard.position === '1,1' && hazard.extraHunger === 12));
  } finally { store.close(); }
});

test('旧事件缺少经验、结果或认知字段时仍能展示且不抛错', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const store = new Store(':memory:');
  try {
    const world = store.initialize(initialWorld());
    const result = advance(world, { type: 'rest' }, '测试缺字段', settings.life);
    const legacy = { tick: result.event.tick, action: { type: 'rest' } } as any;
    store.save(result.world, legacy);
    const controller = new WorldController(store, settings, { decide: async () => decision });
    const snapshot = controller.snapshot();
    const view = snapshot.eventViews[0];
    assert.equal(view.summary, '未记录');
    assert.equal(view.before, null);
    assert.equal(view.after, null);
    assert.equal(view.sourceLabel, '历史事件');
    assert.equal(snapshot.goalView.status, 'none');
  } finally { store.close(); }
});

test('内核 /api/state 包含视野、旧伤、事件视图与目标投影', async () => {
  const f = fixture({ decide: async () => decision });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  try {
    const state = await (await fetch(`http://127.0.0.1:${port}/api/state`)).json() as any;
    assert.ok(state.perception);
    assert.ok(Array.isArray(state.hazards));
    assert.ok(Array.isArray(state.eventViews));
    assert.ok(state.goalView);
  } finally { await f.controller.close(); server.closeAllConnections(); await new Promise<void>(resolve => server.close(() => resolve())); f.store.close(); }
});

test('生活档案原样透传信念、校准与心愿文本，并区分空记录', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const store = new Store(':memory:');
  try {
    store.initialize(initialWorld());
    const experience = { facts: () => [], patterns: () => [] } as any;
    const thinking = { beliefs: () => [{ statement: '东侧果丛有危险，受伤后应先去西侧', confidence: 0.8 }] } as any;
    const calibration = { records: () => [{ statement: '东侧果丛有危险，受伤后应先去西侧', status: 'consistent', sinceTick: 3 }] } as any;
    const motivation = { desires: () => [{ statement: '先在西侧果丛吃饱再探索', priority: 2, progress: 40 }] } as any;
    const controller = new WorldController(store, settings, { decide: async () => decision }, experience, thinking, calibration, motivation);
    const snapshot = controller.snapshot();
    assert.equal(snapshot.thinking.active[0].statement, '东侧果丛有危险，受伤后应先去西侧');
    assert.equal(snapshot.calibration.recent[0].statement, '东侧果丛有危险，受伤后应先去西侧');
    assert.equal(snapshot.motivation.active[0].statement, '先在西侧果丛吃饱再探索');
    assert.equal(snapshot.experience.facts, 0);
  } finally { store.close(); }
});

test('目标卡区分未选点、到达未采集和地点已采空', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  const make = (food: number) => {
    const store = new Store(':memory:');
    const world = store.initialize(initialWorld({ width: 5, height: 5,
      agent: { name: '小鹿', x: 0, y: 2, hunger: 70, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 0, y: 2, name: '果丛', food, capacity: 2 }] }));
    if (food > 0 || food === 0) {
      const result = advance(world, { type: 'rest' }, '测试目标', settings.life);
      result.event.learning = { offered: store.learning(world),
        goalBeforeAction: { x: 0, y: 2, selectedAt: 1, source: 'ollama', stalledMoves: 0, bestDistance: 0, purpose: 'forage' },
        goalAfter: { x: 0, y: 2, selectedAt: 1, source: 'ollama', stalledMoves: 0, bestDistance: 0, purpose: 'forage' } };
      store.save(result.world, result.event);
    }
    return store;
  };
  const none = new Store(':memory:');
  try {
    none.initialize(initialWorld());
    const controller = new WorldController(none, settings, { decide: async () => decision });
    assert.equal(controller.snapshot().goalView.status, 'none');
    const arrived = make(2);
    assert.equal(new WorldController(arrived, settings, { decide: async () => decision }).snapshot().goalView.status, 'arrived');
    const depleted = make(0);
    assert.equal(new WorldController(depleted, settings, { decide: async () => decision }).snapshot().goalView.status, 'depleted');
    arrived.close(); depleted.close();
  } finally { none.close(); }
});

test('/api/visitor 受同源保护，支持放果子/轻唤/惊动/离开并投影访客记忆（不污染地形旧伤）', async () => {
  let stepCall = 0;
  const f = fixture({
    decide: async () => {
      stepCall += 1;
      return stepCall === 1
        ? { action: { type: 'explore' as const }, choice: 'explore', model: 'test', latencyMs: 1, reason: '采集访客留果' }
        : { action: { type: 'rest' as const }, choice: 'rest', model: 'test', latencyMs: 1, reason: '休息' };
    },
  });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  try {
    // 跨站被拒
    const blocked = await fetch(`${url}/api/visitor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: 'https://evil.example' },
      body: JSON.stringify({ type: 'offer-food', x: 2, y: 2 }),
    });
    assert.equal(blocked.status, 403);

    // 越界参数被拒
    const invalid = await fetch(`${url}/api/visitor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'offer-food', x: 99, y: 99 }),
    });
    assert.equal(invalid.status, 400);

    // 同源放果子不推进 tick
    const offer = await fetch(`${url}/api/visitor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'offer-food', x: 2, y: 2 }),
    });
    assert.equal(offer.status, 200);
    const offeredState = await offer.json() as any;
    assert.equal(offeredState.world.tick, 0);
    assert.equal(offeredState.visitorView.present, true);
    assert.equal(offeredState.visitorView.offeredFood, 1);

    // 执行一步采集 -> 关系记忆记录获得访客食物
    await f.controller.step();
    const afterFood = f.controller.snapshot();
    assert.equal(afterFood.relationshipView.foodReceived, 1);
    assert.equal(afterFood.eventViews.at(-1)?.visitorFood, true);

    // 访客惊动 -> 关系记忆记录受惊，但地形 hazards 保持为空
    const startle = await fetch(`${url}/api/visitor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'startle', x: 2, y: 1 }),
    });
    assert.equal(startle.status, 200);
    await f.controller.step();
    const afterStartle = f.controller.snapshot();
    assert.equal(afterStartle.relationshipView.startledCount, 1);
    assert.equal(afterStartle.eventViews.at(-1)?.visitorStartle?.energyLoss, 8);
    assert.equal(afterStartle.hazards.length, 0);

    // 访客离开
    const leave = await fetch(`${url}/api/visitor`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'leave' }),
    });
    assert.equal(leave.status, 200);
    assert.equal((await leave.json() as any).visitorView.present, false);
  } finally {
    await f.controller.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.store.close();
  }
});

test('小鹿思考中也可点击访客交互，思考结束后自动落盘生效', async () => {
  let release!: () => void;
  const entered = new Promise<void>(resolve => { release = resolve; });
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const f = fixture({
    decide: async () => {
      release();
      await hold;
      return decision;
    },
  });
  try {
    const stepping = f.controller.step();
    await entered;
    assert.equal(f.controller.snapshot().simulation.busy, true);
    const queued = f.controller.actAsVisitor({ type: 'offer-food', x: 2, y: 2 });
    assert.equal(queued.visitorView.present, true);
    assert.equal(queued.visitorView.offeredFood, 1);
    assert.equal(queued.visitorView.pending, true);
    finish();
    await stepping;
    const settled = f.controller.snapshot();
    assert.equal(settled.world.tick, 1);
    assert.equal(settled.visitorView.pending, false);
    assert.equal(settled.world.visitor?.offeredFood, 1);
  } finally {
    finish();
    await f.controller.close();
    f.store.close();
  }
});

test('V0.2 多点留果持久化与陌生期自然贴近受惊', async () => {
  const f = fixture({ decide: async () => decision });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  try {
    // 多处放果子后离开，两个点位仍保留在 visitorView.offers 中
    await fetch(`${url}/api/visitor`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'offer-food', x: 0, y: 0 }),
    });
    await fetch(`${url}/api/visitor`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'offer-food', x: 4, y: 4 }),
    });
    const afterLeave = await (await fetch(`${url}/api/visitor`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'leave' }),
    })).json() as any;
    assert.equal(afterLeave.visitorView.present, false);
    assert.equal(afterLeave.visitorView.offers.length, 2);

    // 陌生期直接 quiet 走到小鹿旁边 (dist=1) -> 下一步自然受惊且不污染地形旧伤
    const agent = afterLeave.world.agent;
    const adjX = agent.x > 0 ? agent.x - 1 : agent.x + 1;
    await fetch(`${url}/api/visitor`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ type: 'quiet', x: adjX, y: agent.y }),
    });
    await f.controller.step();
    const snap = f.controller.snapshot();
    assert.equal(snap.eventViews.at(-1)?.visitorStartle?.energyLoss, 8);
    assert.equal(snap.relationshipView.stage, 'wary');
    assert.equal(snap.hazards.length, 0);
  } finally {
    await f.controller.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.store.close();
  }
});

test('Godot 协议：/api/health、SSE /api/events 实时推送、/api/environment 同源保护与持久化', async () => {
  const f = fixture({ decide: async () => decision });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  const abort = new AbortController();
  try {
    const health = await (await fetch(`${url}/api/health`)).json();
    assert.deepEqual({ ok: health.ok, protocol: health.protocol, tick: health.tick }, { ok: true, protocol: 1, tick: 0 });

    const stream = await fetch(`${url}/api/events`, { signal: abort.signal });
    assert.equal(stream.status, 200);
    assert.match(stream.headers.get('content-type') ?? '', /text\/event-stream/);
    const reader = stream.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    const nextEvent = async (): Promise<{ type: string; data: any }> => {
      for (;;) {
        const boundary = buffer.indexOf('\n\n');
        if (boundary >= 0) {
          const block = buffer.slice(0, boundary); buffer = buffer.slice(boundary + 2);
          if (block.startsWith(':')) continue;
          const type = /^event: (.+)$/m.exec(block)?.[1] ?? 'message';
          const data = JSON.parse(/^data: (.+)$/m.exec(block)?.[1] ?? 'null');
          return { type, data };
        }
        const { value, done } = await reader.read();
        if (done) throw new Error('SSE 提前结束');
        buffer += decoder.decode(value, { stream: true });
      }
    };
    const first = await nextEvent();
    assert.equal(first.type, 'snapshot');
    assert.equal(first.data.environmentView.cottageLampOn, false);

    const post = (path: string, body: unknown, headers: Record<string, string> = {}) => fetch(`${url}${path}`, { method: 'POST', headers: { 'Content-Type': 'application/json', ...headers }, body: JSON.stringify(body) });
    assert.equal((await post('/api/environment', { weather: 'rain' }, { Origin: 'http://evil.example' })).status, 403);
    assert.equal((await post('/api/environment', { weather: 'rain', secret: 1 })).status, 400);
    assert.equal((await post('/api/environment', { weather: 'storm' })).status, 400);

    const envResponse = await post('/api/environment', { weather: 'rain', daylight: 'dusk' });
    assert.equal(envResponse.status, 200);
    assert.equal((await envResponse.json()).environmentView.weather, 'rain');
    const envEvent = await nextEvent();
    assert.equal(envEvent.type, 'environment');
    assert.deepEqual([envEvent.data.environmentView.weather, envEvent.data.environmentView.daylight, envEvent.data.environmentView.manualOverride], ['rain', 'dusk', true]);

    assert.equal((await post('/api/visitor', { type: 'toggle-lamp' })).status, 200);
    const lampEvent = await nextEvent();
    assert.equal(lampEvent.type, 'environment');
    assert.equal(lampEvent.data.environmentView.cottageLampOn, true);
    assert.equal(f.store.load()!.environment?.cottageLampOn, true);

    assert.equal((await post('/api/visitor', { type: 'quiet', x: 0, y: 0 })).status, 200);
    assert.equal((await nextEvent()).type, 'visitor');

    await f.controller.step();
    assert.equal((await nextEvent()).type, 'thinking');
    const tickEvent = await nextEvent();
    assert.equal(tickEvent.type, 'tick');
    assert.equal(tickEvent.data.world.tick, 1);
    assert.equal(tickEvent.data.environmentView.weather, 'rain');
  } finally {
    abort.abort();
    await f.controller.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    f.store.close();
  }
});

test('思考中调整环境会排队，本步结束后与访客动作按顺序写回', async () => {
  let release!: () => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = fixture({ decide: async () => { entered(); await gate; return decision; } });
  try {
    const pending = f.controller.step();
    await started;
    const snap = f.controller.setEnvironment({ season: 'winter', cottageLampOn: true });
    assert.equal(snap.environmentView.season, 'winter');
    assert.equal(snap.visitorView.pending, false);
    assert.equal(f.store.load()!.environment, undefined);
    release(); await pending;
    const env = f.store.load()!.environment;
    assert.equal(env?.season, 'winter');
    assert.equal(env?.cottageLampOn, true);
  } finally { await f.controller.close(); f.store.close(); }
});

test('Game Over：连续运行在致命步自动优雅停机，输出准确死因与统计，且 /api/control restart 可原子重开新的一生', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-gameover-'));
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.run.intervalMs = 5;
  settings.memory.experience = { ...settings.memory.experience, enabled: true, path: join(dir, 'experience.json') };
  settings.thinking = { ...settings.thinking, enabled: true, path: join(dir, 'thinking.json') };
  settings.calibration = { ...settings.calibration, enabled: true, path: join(dir, 'calibration.json') };
  settings.motivation = { ...settings.motivation, enabled: true, path: join(dir, 'motivation.json') };
  settings.initialWorld = {
    width: 5,
    height: 5,
    agent: { name: '小鹿', x: 2, y: 2, hunger: 30, energy: 0, curiosity: 20, food: 0, health: 4 },
    places: [{ x: 2, y: 2, name: '荆棘丛', food: 1, capacity: 2, hazard: { hunger: 4, energy: 4, health: 6 } }],
  };
  const store = new Store(':memory:');
  const experience = new ExperienceStore();
  const thinking = new ThinkingStore();
  const calibration = new CalibrationStore();
  const motivation = new MotivationStore();
  const controller = new WorldController(
    store,
    settings,
    { decide: async () => ({ action: { type: 'explore' as const }, choice: 'explore', model: 'test', latencyMs: 1, reason: '顶着重伤采集' }) },
    experience,
    thinking,
    calibration,
    motivation,
    'expedition',
  );
  const server = createWebServer(controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  const url = `http://127.0.0.1:${port}`;
  try {
    // 存活时 gameOverView 为 null
    assert.equal(controller.snapshot().gameOverView, null);

    // 启动连续运行：第一步即因荆棘重创倒下，应优雅停机（无错误条，不再触发下一轮异常）
    const stopped = new Promise<void>(resolve => {
      const off = controller.subscribe(ev => {
        if (ev.type === 'tick' && ev.snapshot.world.dead) {
          off();
          resolve();
        }
      });
    });
    controller.start();
    await stopped;
    // 稍作等待确认没有后续循环报错
    await new Promise(resolve => setTimeout(resolve, 40));

    const deadSnap = controller.snapshot();
    assert.equal(deadSnap.world.dead, true);
    assert.equal(deadSnap.simulation.running, false);
    assert.equal(deadSnap.simulation.busy, false);
    assert.equal(deadSnap.simulation.error, null);
    assert.ok(deadSnap.gameOverView);
    assert.equal(deadSnap.gameOverView!.dead, true);
    assert.equal(deadSnap.gameOverView!.survivedTicks, 1);
    assert.equal(deadSnap.gameOverView!.causeKey, 'hazard');
    assert.match(deadSnap.gameOverView!.cause, /荆棘丛/);
    assert.equal(deadSnap.gameOverView!.stats.hazardHits, 1);
    assert.equal(deadSnap.gameOverView!.stats.collectedFood, 1);
    assert.ok(experience.facts().length >= 1);

    // 终局后再次 run / step 均应被清晰拒绝
    const post = (action: string) => fetch(`${url}/api/control`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Origin: url },
      body: JSON.stringify({ action }),
    });
    assert.equal((await post('run')).status, 400);
    assert.equal((await post('step')).status, 400);

    // 点击 restart：重置世界至第 0 步、清空事件与经验库、保留环境并广播 snapshot
    const gotResetSnapshot = new Promise<any>(resolve => {
      const off = controller.subscribe(ev => {
        if (ev.type === 'snapshot' && ev.snapshot.world.tick === 0 && !ev.snapshot.world.dead) {
          off();
          resolve(ev.snapshot);
        }
      });
    });
    const res = await post('restart');
    assert.equal(res.status, 200);
    const freshSnap = await res.json() as any;
    const sseSnap = await gotResetSnapshot;
    assert.equal(freshSnap.world.tick, 0);
    assert.equal(freshSnap.world.dead, undefined);
    assert.equal(freshSnap.gameOverView, null);
    assert.equal(freshSnap.events.length, 0);
    assert.equal(freshSnap.experience.facts, 0);
    assert.equal(sseSnap.world.tick, 0);
    assert.equal(ExperienceStore.load(settings.memory.experience.path).facts().length, 0);

    // 重开后可正常再推进生活
    await controller.step();
    assert.equal(controller.snapshot().world.tick, 1);
  } finally {
    await controller.close();
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Game Over：山猫致命扑咬与精力透支分别输出对应死因分类', async () => {
  // 1) 山猫致命扑咬
  {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.initialWorld = {
      width: 14,
      height: 8,
      agent: { name: '小鹿', x: 10, y: 4, hunger: 30, energy: 20, curiosity: 20, food: 0, health: 10 },
      places: [{ x: 1, y: 1, name: '林间小屋', food: 0, capacity: 0 }],
    };
    const store = new Store(':memory:');
    try {
      const w = store.initialize(initialWorld(settings.initialWorld));
      // 把山猫放在紧邻处且处于追踪态，令小鹿上步受惊后原地休息触发致命扑咬
      store.saveWorld({
        ...w,
        startledUntilTick: 2,
        environment: { daylight: 'night', weather: 'clear', season: 'spring', cottageLampOn: false, manualOverride: true },
        predators: [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, chase: 0 }],
      });
      const controller = new WorldController(store, settings, { decide: async () => decision });
      await controller.step();
      const snap = controller.snapshot();
      assert.equal(snap.world.dead, true);
      assert.equal(snap.gameOverView?.causeKey, 'predator');
      assert.equal(snap.gameOverView?.stats.predatorPounces, 1);
      await controller.close();
    } finally { store.close(); }
  }
  // 2) 精力透支倒下
  {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.initialWorld = {
      width: 5,
      height: 5,
      agent: { name: '小鹿', x: 2, y: 2, hunger: 20, energy: 0, curiosity: 20, food: 0, health: 4 },
      places: [],
    };
    const store = new Store(':memory:');
    try {
      const controller = new WorldController(store, settings, {
        decide: async () => ({ action: { type: 'move' as const, dx: 1, dy: 0 }, choice: 'move:east', model: 'test', latencyMs: 1, reason: '强行赶路' }),
      });
      await controller.step();
      const snap = controller.snapshot();
      assert.equal(snap.world.dead, true);
      assert.equal(snap.gameOverView?.causeKey, 'exhaustion');
      assert.equal(snap.gameOverView?.stats.exhaustionTicks, 1);
      await controller.close();
    } finally { store.close(); }
  }
});
