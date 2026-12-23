import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Store } from '../src/storage/store.ts';
import { WorldController } from '../src/web/controller.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, initialWorld, SPRINT_MIN_ENERGY } from '../src/world/world.ts';
import { advancePredatorPulse, PULSE_ENERGY_LOSS } from '../src/world/predators.ts';
import { createExperienceFact, ExperienceStore } from '../src/experience/store.ts';
import { candidateActionIds, retrieveHints } from '../src/experience/facts.ts';
import type { Brain } from '../src/agent/brain.ts';

const decision = { action: { type: 'rest' as const }, choice: 'rest', model: 'mock', latencyMs: 1, reason: '歇脚' };
function setup(t: TestContext, catX = 10) {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'deer-pulse-'));
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 1;
  settings.memory.experience.enabled = true;
  settings.memory.experience.path = join(dir, 'experience.json');
  settings.initialWorld = {
    width: 22, height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
  };
  const seed = initialWorld(settings.initialWorld);
  seed.predators = [{ x: catX, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  const db = join(dir, 'world.sqlite');
  let release!: () => void;
  const brain: Brain = {
    decide: async (_w, _m, signal) => {
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
      return decision;
    },
  };
  function open() {
    const store = new Store(db);
    store.initialize(seed);
    const exp = ExperienceStore.load(settings.memory.experience.path);
    const controller = new WorldController(store, settings, brain, exp);
    return { store, exp, controller };
  }
  const f = open();
  async function close() { await f.controller.close(); f.store.close(); }
  t.after(async () => { await close(); rmSync(dir, { recursive: true, force: true }); });
  return Object.assign(f, {
    settings, seed,
    async reopen() { await close(); Object.assign(f, open()); },
    async finish() { release(); await new Promise<void>(resolve => setImmediate(resolve)); },
    pulse() { t.mock.timers.tick(1400); },
  });
}

test('思考期间追近和扑咬，暂停与重新打开存档均不重复伤害，同步恢复经验与脉冲上限', async t => {
  const f = setup(t, 11);
  f.controller.start();
  t.mock.timers.tick(1399);
  assert.equal(f.controller.snapshot().predatorPulse, null);
  t.mock.timers.tick(1);
  const near = f.controller.snapshot().world;
  assert.equal(near.predators![0].x, 10);
  assert.equal(f.exp.factCount(), 0);
  f.pulse();
  const hit = f.controller.snapshot();
  assert.equal(hit.world.tick, 0);
  assert.equal(hit.world.agent.health, 86);
  assert.equal(hit.world.agent.energy, 80 - PULSE_ENERGY_LOSS);
  assert.equal(hit.predatorPulse?.seq, 2);
  assert.equal(hit.events.length, 0);
  assert.equal(hit.eventViews.length, 0);
  assert.equal(hit.journalViews.length, 1);
  assert.match(hit.journalViews[0].summary, new RegExp(`精力-${PULSE_ENERGY_LOSS}，健康-14`));
  assert.equal(f.store.lifetimeStats().totalEvents, 0);
  assert.equal(f.store.lifetimeStats().predatorPounces, 1);
  await f.reopen();
  assert.deepEqual(f.controller.snapshot().journalViews, hit.journalViews);
  assert.equal(f.controller.snapshot().predatorPulse, null);
  assert.equal(f.exp.factCount(), 1);
  const fact = f.exp.facts()[0];
  assert.equal(fact.effect.strike, 'hit');
  assert.equal(fact.effect.healthDelta, -14);
  assert.equal(fact.situation.lynxWarning, 'windup');
  const ids = candidateActionIds(near, f.settings.life);
  assert.ok(!ids.includes(fact.action));
  const hints = retrieveHints(f.exp, near, ids, {maxPatterns: 4, maxPerAction: 1, minObservations: 1}, f.settings.life);
  assert.match(hints[0].text, /遭山猫扑咬/);
  const quiet = structuredClone(near);
  quiet.predators = [];
  assert.deepEqual(retrieveHints(f.exp, quiet, ids, {maxPatterns: 4, maxPerAction: 1, minObservations: 1}, f.settings.life), []);
  f.controller.start();
  f.pulse();
  assert.deepEqual(f.controller.snapshot().world, hit.world);
  f.controller.pause();
  f.pulse();
  assert.equal(f.store.lifetimeStats().predatorPounces, 1);
});

test('延迟决策从最新伤情起算，行动和步间受击分开记录，暂停时不再追击', async t => {
  const f = setup(t);
  f.controller.start();
  f.pulse();
  await f.finish();
  const snap = f.controller.snapshot();
  assert.equal(snap.simulation.error, null);
  assert.equal(snap.world.tick, 1);
  assert.equal(snap.events[0].experience!.before.health, 86);
  assert.equal(snap.events[0].experience!.before.energy, 80 - PULSE_ENERGY_LOSS);
  assert.equal(snap.journalViews.length, 2);
  assert.equal(snap.journalViews[1].actionLabel, '休息');
  assert.equal(f.exp.factCount(), 2);
  assert.equal(f.store.lifetimeStats().rests, 1);
  f.controller.pause();
  f.pulse();
  assert.deepEqual(f.controller.snapshot().world, snap.world);
});

test('致命扑咬中止决策，经验文件写入中断后重启补写一次，重开新生清空记录', async t => {
  const f = setup(t);
  const world = f.store.load()!;
  world.agent.health = 9;
  world.startledUntilTick = 4;
  f.store.saveWorld(world);
  const original = f.exp.persistPending.bind(f.exp);
  f.exp.persistPending = (path, facts) => { original(path, facts); throw Error('模拟写盘后中断'); };
  f.controller.start();
  f.pulse();
  const dead = f.controller.snapshot();
  assert.equal(dead.simulation.running, false);
  assert.match(dead.simulation.error!, /待补写/);
  assert.equal(dead.gameOverView?.causeKey, 'predator');
  assert.match(dead.gameOverView!.fatalOutcome, /健康-9.*倒在林间/);
  assert.equal(dead.gameOverView?.stats.predatorPounces, 1);
  await f.reopen();
  assert.deepEqual(f.controller.snapshot().gameOverView, dead.gameOverView);
  assert.equal(f.exp.factCount(), 1);
  assert.equal(f.exp.facts()[0].effect.conditionAfter, 'cannot_move');
  assert.equal(f.store.recentEvents().length, 0);
  assert.throws(() => f.controller.start(), /结束/);
  const fresh = await f.controller.restart();
  assert.equal(fresh.journalViews.length, 0);
  assert.equal(f.store.lifetimeStats().predatorPounces, 0);
  assert.equal(f.exp.factCount(), 0);
  assert.deepEqual(f.store.pulseClock(0), {seq: 0, count: 0});
});

test('小屋庇护时脉冲不推进追击、不写入受伤经历', async t => {
  const f = setup(t);
  const world = f.store.load()!;
  world.agent.x = 2;
  world.predators![0].x = 3;
  f.store.saveWorld(world);
  f.controller.start();
  f.pulse();
  f.pulse();
  assert.equal(f.controller.snapshot().predatorPulse, null);
  assert.equal(f.exp.factCount(), 0);
  assert.equal(f.store.lifetimeStats().predatorPounces, 0);
});

test('旧库同一步的休息记录和待写事实与后来的扑咬共存，重复序号回滚整次写入', t => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-pulse-legacy-'));
  const db = join(dir, 'legacy.sqlite');
  const path = join(dir, 'experience.json');
  const w = initialWorld();
  w.tick = 7;
  const old = new DatabaseSync(db);
  old.exec(`CREATE TABLE world (id INTEGER PRIMARY KEY, tick INTEGER NOT NULL, state TEXT NOT NULL);
    CREATE TABLE events (tick INTEGER PRIMARY KEY, data TEXT NOT NULL);
    CREATE TABLE pending_experience (tick INTEGER PRIMARY KEY, path TEXT NOT NULL, data TEXT NOT NULL);`);
  const rest = createExperienceFact({
    tick: 7, action: 'rest', situation: { hunger: 10, energy: 50, condition: 'can_move' },
    effect: { hungerDelta: 2, energyDelta: 15, foodDelta: 0, conditionAfter: 'can_move', outcome: '休息' },
  });
  old.prepare('INSERT INTO world VALUES (1,7,?)').run(JSON.stringify(w));
  old.prepare('INSERT INTO events VALUES (7,?)').run(JSON.stringify({tick: 7, action: {type: 'rest'}, outcome: '休息'}));
  old.prepare('INSERT INTO pending_experience VALUES (7,?,?)').run(path, JSON.stringify(rest));
  old.close();
  const store = new Store(db);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const next = store.load()!;
  next.agent.health = 86;
  const injury = {seq: 1, tick: 7, x: next.agent.x, y: next.agent.y, energyLoss: 0, healthLoss: 14, fatal: false, outcome: '山猫扑咬'};
  const fact = createExperienceFact({
    tick: 7, action: '遭遇扑咬', situation: rest.situation,
    effect: { hungerDelta: 0, energyDelta: 0, foodDelta: 0, healthDelta: -14, strike: 'hit', conditionAfter: 'can_move', outcome: injury.outcome },
  });
  store.saveWorld(next, {seq: 1, injury, experience: {path, fact}});
  assert.throws(() => store.saveWorld(w, {seq: 1, injury}), /UNIQUE/);
  assert.equal(store.load()!.agent.health, 86);
  for (let seq = 2; seq <= 5; seq++) {
    store.saveWorld(next, {seq});
    if (seq % 2 === 0) {
      next.tick++;
      store.save(next, {tick: next.tick, action: {type: 'rest'}, reason: '测试', outcome: '休息'});
    }
  }
  assert.deepEqual(store.pulseClock(next.tick), {seq: 5, count: 1});
  assert.deepEqual(store.recentPulseInjuries(), [injury]);
  assert.equal(store.recentEvents()[0].outcome, '休息');
  assert.equal(store.lifetimeStats().predatorPounces, 1);
  const exp = new ExperienceStore();
  store.flushPendingExperience(path, pending => exp.persistPending(path, pending));
  assert.deepEqual(exp.facts().map(f => f.id), [rest.id, fact.id]);
  store.flushPendingExperience(path, () => assert.fail('重复写入'));
});

test('思考期间山猫脉冲耗掉精力或堵住疾奔路线时，优雅降级执行而不抛非法疾奔中断世界', async t => {
  // 场景 A：思考前精力足以向西疾奔，思考期间遭脉冲扑咬精力跌破 SPRINT_MIN_ENERGY，优雅降级为同向普通移动而非红条报错暂停
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const dir = mkdtempSync(join(tmpdir(), 'deer-pulse-sprint-'));
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 1;
  settings.memory.experience.enabled = true;
  settings.memory.experience.path = join(dir, 'experience.json');
  const startEnergy = SPRINT_MIN_ENERGY + PULSE_ENERGY_LOSS - 1;
  settings.initialWorld = {
    width: 22, height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 20, energy: startEnergy, curiosity: 10, food: 0, health: 100 },
  };
  const seed = initialWorld(settings.initialWorld);
  seed.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  const store = new Store(join(dir, 'world.sqlite'));
  store.initialize(seed);
  const exp = ExperienceStore.load(settings.memory.experience.path);
  let release!: () => void;
  const brain: Brain = {
    model: 'mock',
    decide: async (_w, _m, signal) => {
      await new Promise<void>((resolve, reject) => {
        release = resolve;
        signal!.addEventListener('abort', () => reject(signal!.reason), { once: true });
      });
      return { action: { type: 'sprint' as const, dx: -1, dy: 0 }, choice: 'sprint_west', model: 'mock', latencyMs: 1, reason: '向西疾奔' };
    },
  };
  const controller = new WorldController(store, settings, brain, exp);
  t.after(async () => { await controller.close(); store.close(); rmSync(dir, { recursive: true, force: true }); });

  controller.start();
  t.mock.timers.tick(1400); // 山猫脉冲扑咬：精力跌破 SPRINT_MIN_ENERGY
  assert.equal(controller.snapshot().world.agent.energy, SPRINT_MIN_ENERGY - 1);
  release();
  await new Promise<void>(resolve => setImmediate(resolve));

  const snap = controller.snapshot();
  assert.equal(snap.simulation.error, null, '并发脉冲导致精力不足时不得抛非法疾奔错误');
  assert.equal(snap.simulation.running, true, '世界应保持连续运行，不得意外暂停');
  assert.equal(snap.world.tick, 1);
  assert.equal(snap.world.agent.x, 8, '同向疾奔应优雅降级为同向移动 1 格');
  assert.equal(snap.events[0].action.type, 'move');
  assert.match(snap.events[0].reason, /疾奔受阻改为同向快步/);
});

test('雨雪天脉冲叠加回合追击时爪印按 8 条滚动截断，不再触发无效爪印报错', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 1 };
  const w = initialWorld({
    width: 22,
    height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
  });
  w.tick = 32;
  w.environment = { daylight: 'day', season: 'spring', weather: 'rain', cottageLampOn: false, manualOverride: true };
  w.predators = [{ x: 13, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 75 }];
  // 模拟雨天脉冲已攒满 8 条仍在有效期内的爪印
  w.predatorTrails = Array.from({ length: 8 }, (_, idx) => ({
    x: 13 + (idx % 2),
    y: 3,
    dx: -1,
    dy: 0,
    tick: 31 + (idx >= 4 ? 1 : 0),
    ground: 'mud' as const,
  }));

  const pulsed = advancePredatorPulse(w, life);
  assert.equal(pulsed.changed, true);
  assert.equal(pulsed.world.predatorTrails?.length, 8);
  assert.equal(pulsed.world.predatorTrails!.at(-1)!.tick, 32);

  // 紧接着推进正常回合：山猫再留新爪印应滚动丢弃最旧一条，保持 <= 8 且通过 validateWorld
  const stepped = advance(pulsed.world, { type: 'rest' }, '雨中观望', life);
  assert.equal(stepped.world.predatorTrails?.length, 8);
  assert.equal(stepped.world.predatorTrails!.at(-1)!.tick, 33);
});
