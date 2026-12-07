import { test } from 'node:test';
import { request } from 'node:http';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, initialWorld } from '../src/world/world.ts';
import { WorldController } from '../src/web/controller.ts';
import type { Brain } from '../src/agent/brain.ts';
import { createWebServer } from '../src/web/server.ts';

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

test('2D HTTP只允许本机同源控制，静态资源不泄漏源码和存档', async () => {
  const f = fixture({ decide: async () => decision });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const address = server.address() as { port: number };
  const url = `http://127.0.0.1:${address.port}`;
  try {
    assert.equal((await fetch(url + '/')).status, 200);
    assert.match(await (await fetch(url + '/')).text(), /小鹿的森林/);
    assert.equal((await fetch(url + '/assets/deer.png')).headers.get('content-type'), 'image/png');
    const first = await (await fetch(url + '/api/state')).json() as any;
    assert.equal(first.world.tick, 0);
    const blocked = await fetch(url + '/api/control', { method: 'POST', headers: { 'Content-Type': 'application/json', Origin: 'https://example.com' }, body: '{"action":"run"}' });
    assert.equal(blocked.status, 403);
    const badHost = await new Promise<number>(resolve => {
      const req = request(url + '/api/state', { headers: { Host: 'attacker.example' } }, res => { res.resume(); resolve(res.statusCode!); }); req.end();
    });
    assert.equal(badHost, 403);
    for (const path of ['/data/newborn.sqlite', '/src/web/server.ts', '/%2e%2e%2fpackage.json']) assert.notEqual((await fetch(url + path)).status, 200);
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
    assert.deepEqual(view.damage, { extraHunger: 12, energyLoss: 8 });
    assert.match(view.summary, /采到 1 份食物/);
    assert.match(view.summary, /受到环境伤害/);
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

test('2D 页面包含健康、视野/旧伤图层和可展开日记入口', async () => {
  const f = fixture({ decide: async () => decision });
  const server = createWebServer(f.controller);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  const port = (server.address() as { port: number }).port;
  try {
    const html = await (await fetch(`http://127.0.0.1:${port}/`)).text();
    assert.match(html, /健康/);
    assert.match(html, /视野/);
    assert.match(html, /旧伤/);
    assert.match(html, /森林日记/);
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
