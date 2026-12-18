import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  advance,
  applyEnvironmentPatch,
  effectiveRegrowCadence,
  FAMILIAR_NEST_MIN_RESTS,
  FAMILIAR_NEST_REST_BONUS,
  FAMILIAR_TRAIL_MIN_VISITS,
  familiarNestsOf,
  familiarTrailsOf,
  initialWorld,
  perceive,
  PLACE_RECOVERY_TICKS,
  placeEcologyState,
  restoreWorld,
  WINTER_PLACE_RECOVERY_TICKS,
} from '../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { eventFactInput, retrieveHints } from '../src/experience/facts.ts';
import { Store } from '../src/storage/store.ts';
import { WorldController } from '../src/web/controller.ts';
import { ModelBrain } from '../src/agent/brain.ts';

test('第五阶段 5A：季节调节植物再生节奏，采空多果植株进入自然休养期', () => {
  const life = { ...DEFAULT_SETTINGS.life, foodRegrowEveryTicks: 20 };
  const bush = { x: 1, y: 1, name: '浆果丛', food: 1, capacity: 2 };

  // 1. 季节再生节奏：秋实最快、夏季偏快、春季基准、冬季放缓为 2 倍
  assert.equal(effectiveRegrowCadence(bush, life), 20);
  assert.equal(effectiveRegrowCadence(bush, life, 'spring'), 20);
  assert.equal(effectiveRegrowCadence(bush, life, 'summer'), 15);
  assert.equal(effectiveRegrowCadence(bush, life, 'autumn'), 13);
  assert.equal(effectiveRegrowCadence(bush, life, 'winter'), 40);

  // 2. 开启环境后将 capacity>=2 的果丛采空，进入休养期（休养期间不再生，到期恢复）
  const base = initialWorld({
    width: 4,
    height: 4,
    places: [{ x: 1, y: 1, name: '浆果丛', food: 1, capacity: 2, foodRegrowEveryTicks: 3 }],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 20, energy: 80, curiosity: 20, food: 0 },
  });
  let autumn = applyEnvironmentPatch(base, { season: 'autumn', weather: 'clear', daylight: 'day' });
  const picked = advance(autumn, { type: 'explore' }, '采摘最后一份果子', life);
  autumn = picked.world;
  assert.equal(autumn.places[0].food, 0);
  assert.equal(autumn.places[0].restUntilTick, 1 + PLACE_RECOVERY_TICKS);
  assert.match(picked.event.outcome, /需要休养一阵/);
  assert.equal(placeEcologyState(autumn.places[0], autumn.tick, 'autumn'), 'recovering');

  // 休养期内即使到达再生周期也不会长出新果
  for (let i = 0; i < PLACE_RECOVERY_TICKS - 1; i++) {
    autumn = advance(autumn, { type: 'rest' }, '等待休养', life).world;
    assert.equal(autumn.places[0].food, 0);
  }
  // 休养期满后解除 restUntilTick 并在下一再生节拍长出新果
  autumn = advance(autumn, { type: 'rest' }, '休养结束', life).world;
  assert.equal(autumn.places[0].restUntilTick, undefined);
  autumn = advance(autumn, { type: 'rest' }, '恢复再生', life).world;
  assert.ok(autumn.places[0].food >= 1);

  // 3. 冬季采空休养期更长（WINTER_PLACE_RECOVERY_TICKS）
  const winter = applyEnvironmentPatch(base, { season: 'winter', weather: 'snow', daylight: 'day' });
  const winterPicked = advance(winter, { type: 'explore' }, '冬日采果', life).world;
  assert.equal(winterPicked.places[0].restUntilTick, 1 + WINTER_PLACE_RECOVERY_TICKS);
});

test('第五阶段 5A/5B：常歇安全格自然形成熟悉草窝，常走格形成熟悉小径，危害格不会成窝', () => {
  const base = initialWorld({
    width: 4,
    height: 4,
    places: [
      { x: 1, y: 1, name: '向阳草坡', food: 0, capacity: 0 },
      { x: 2, y: 1, name: '雾泽', food: 0, capacity: 0, hazard: { energy: 4 } },
    ],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 10, energy: 40, curiosity: 10, food: 0 },
  });
  let world = base;

  // 前 FAMILIAR_NEST_MIN_RESTS 次休息只累积熟悉度，尚未触发加成
  for (let i = 0; i < FAMILIAR_NEST_MIN_RESTS; i++) {
    world.agent.energy = 40;
    const res = advance(world, { type: 'rest' }, '歇脚');
    assert.equal(res.world.agent.energy, 40 + DEFAULT_SETTINGS.life.restEnergyGain);
    world = res.world;
  }

  // 达到阈值后形成熟悉草窝：perceive 出现 familiarNest，再休息获得额外精力恢复
  assert.equal(familiarNestsOf(world).length, 1);
  assert.equal(familiarNestsOf(world)[0].name, '向阳草坡');
  assert.equal(perceive(world).familiarNest, true);
  world.agent.energy = 40;
  const cozy = advance(world, { type: 'rest' }, '在熟悉草窝休息');
  assert.equal(cozy.world.agent.energy, 40 + DEFAULT_SETTINGS.life.restEnergyGain + FAMILIAR_NEST_REST_BONUS);
  assert.match(cozy.event.outcome, /熟悉草窝/);

  // 危害格即使多次休息也不会记录为熟悉草窝
  let hazardWorld = structuredClone(base);
  hazardWorld.agent.x = 2;
  hazardWorld.agent.y = 1;
  for (let i = 0; i < FAMILIAR_NEST_MIN_RESTS + 1; i++) {
    hazardWorld.agent.energy = 50;
    hazardWorld = advance(hazardWorld, { type: 'rest' }, '在雾泽休息').world;
  }
  assert.equal(familiarNestsOf(hazardWorld).length, 0);

  // 高频到访格自动识别为熟悉小径
  world.visits['1,1'] = FAMILIAR_TRAIL_MIN_VISITS;
  assert.equal(familiarTrailsOf(world).length, 1);
  assert.deepEqual(familiarTrailsOf(world)[0], { x: 1, y: 1, visits: FAMILIAR_TRAIL_MIN_VISITS });
});

test('第五阶段 5A：经验系统感知季节，同季经验优先召回且兼容旧版无季节事实', () => {
  const base = initialWorld({
    width: 4,
    height: 4,
    places: [{ x: 1, y: 1, name: '浆果丛', food: 1, capacity: 2 }],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 30, energy: 70, curiosity: 10, food: 0 },
  });
  const exp = new ExperienceStore();

  // 秋季在浆果丛采到果子
  const autumn = applyEnvironmentPatch(base, { season: 'autumn', weather: 'clear', daylight: 'day' });
  const autumnRes = advance(autumn, { type: 'explore' }, '秋季采果');
  exp.record(eventFactInput(autumn, autumnRes.event));

  // 冬季在空浆果丛空手而归
  const winter = applyEnvironmentPatch({ ...base, places: [{ x: 1, y: 1, name: '浆果丛', food: 0, capacity: 2 }] }, { season: 'winter', weather: 'snow', daylight: 'day' });
  const winterRes = advance(winter, { type: 'explore' }, '冬季探查');
  exp.record(eventFactInput(winter, winterRes.event));

  // 冬季检索时，冬季模式排在秋季模式之前，且提示文本带季节标注
  const winterHints = retrieveHints(exp, winter, ['explore'], { maxPatterns: 4, maxPerAction: 2, minObservations: 1 });
  assert.equal(winterHints.length, 2);
  assert.match(winterHints[0].text, /冬季/);
  assert.match(winterHints[1].text, /秋季/);

  // 秋季检索时，秋季模式排第一
  const autumnHints = retrieveHints(exp, autumn, ['explore'], { maxPatterns: 4, maxPerAction: 2, minObservations: 1 });
  assert.match(autumnHints[0].text, /秋季/);
});

test('第五阶段 5A：ecologyView 投影与 SQLite 跨重启持久化（含 restSpots 与 restUntilTick）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-stage5-'));
  try {
    const dbPath = join(dir, 'deer.sqlite');
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.initialWorld = {
      width: 4,
      height: 4,
      places: [{ x: 1, y: 1, name: '浆果丛', food: 1, capacity: 2, foodRegrowEveryTicks: 4 }],
      agent: { name: '小鹿', x: 1, y: 1, hunger: 15, energy: 60, curiosity: 10, food: 0 },
    };

    const store1 = new Store(dbPath);
    let w = applyEnvironmentPatch(initialWorld(settings.initialWorld), { season: 'winter', weather: 'clear', daylight: 'day' });
    w = advance(w, { type: 'explore' }, '采空果丛', settings.life).world;
    for (let i = 0; i < FAMILIAR_NEST_MIN_RESTS; i++) {
      w = advance(w, { type: 'rest' }, '反复歇息', settings.life).world;
    }
    w.visits['1,1'] = FAMILIAR_TRAIL_MIN_VISITS;
    store1.initialize(w);
    store1.saveWorld(w);
    store1.close();

    // 重启恢复并验证 WorldController.snapshot().ecologyView
    const store2 = new Store(dbPath);
    const reloaded = restoreWorld(store2.load()!);
    assert.ok(reloaded.places[0].restUntilTick !== undefined);
    assert.equal(familiarNestsOf(reloaded).length, 1);

    const mockBrain = new ModelBrain({ model: 'mock-s5', fetcher: async () => new Response('{}', { status: 200 }) });
    const controller = new WorldController(store2, settings, mockBrain);
    const snap = controller.snapshot();
    assert.equal(snap.ecologyView.season, 'winter');
    assert.equal(snap.ecologyView.regrowMultiplier, 2.0);
    assert.equal(snap.ecologyView.places[0].stage, 'recovering');
    assert.equal(snap.ecologyView.places[0].effectiveRegrowCadence, 8);
    assert.equal(snap.ecologyView.familiarNests.length, 1);
    assert.equal(snap.ecologyView.familiarTrails.length, 1);
    await controller.close();
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
