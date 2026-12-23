import { test } from 'node:test';
import assert from 'node:assert/strict';
import { advance, foodAvailable, initialWorld, perceive, restoreWorld, SEVERE_HUNGER_HEALTH_LOSS, STARVATION_HEALTH_LOSS, STARVATION_WARN_AT, step } from '../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';

test('自动行为保持在合法范围；纯反射策略在默认世界终有一死', () => {
  let world = initialWorld();
  const seen = new Set<string>();
  for (let i = 0; i < 100000 && !world.dead; i++) {
    const result = step(world);
    seen.add(result.event.action.type);
    world = result.world;
    assert.ok(world.agent.x >= 0 && world.agent.x < world.width);
    assert.ok(world.agent.y >= 0 && world.agent.y < world.height);
    assert.ok([world.agent.hunger, world.agent.energy, world.agent.curiosity].every(n => n >= 0 && n <= 100));
    assert.ok(world.agent.food >= 0);
    assert.ok((world.agent.health ?? 100) >= 0);
  }
  // 死亡 enabled 后，只靠反射不囤粮的规则鹿在收紧后的饥饿节奏下会真实饿死（实测 ~83 步）；
  // 能活着多久成为衡量心智价值的指标。
  assert.equal(world.dead, true);
  assert.ok(world.tick >= 40 && world.tick <= 10000, `反射鹿死亡时间应在合理区间，实际 ${world.tick}`);
  assert.deepEqual(seen, new Set(['move', 'explore', 'rest', 'eat']));
});

test('非法行动失败且不修改原状态', () => {
  const world = initialWorld();
  const before = structuredClone(world);
  assert.throws(() => advance(world, { type: 'move', dx: 3, dy: 0 }, 'test'), /非法移动/);
  assert.throws(() => advance({ ...world, agent: { ...world.agent, x: 0 } }, { type: 'move', dx: -1, dy: 0 }, 'test'), /非法移动/);
  assert.throws(() => advance({ ...world, agent: { ...world.agent, food: 0 } }, { type: 'eat' }, 'test'), /没有食物/);
  assert.deepEqual(world, before);
});

test('相同初始状态生成可重复的行动序列', () => {
  let a = initialWorld(); let b = initialWorld();
  for (let i = 0; i < 100 && !a.dead; i++) {
    const x = step(a); const y = step(b);
    assert.deepEqual(x, y);
    a = x.world; b = y.world;
  }
});

test('每个地点可以有独立再生节奏：0 永不再生，未声明沿用世界级节奏', () => {
  let world = initialWorld({ width: 3, height: 3, places: [
    { x: 0, y: 0, name: '浆果丛', food: 0, capacity: 2, foodRegrowEveryTicks: 2 },
    { x: 1, y: 0, name: '蘑菇圈', food: 1, capacity: 1, foodRegrowEveryTicks: 0 },
    { x: 2, y: 0, name: '果园', food: 0, capacity: 1 },
  ], agent: { name: '小鹿', x: 2, y: 2, hunger: 20, energy: 80, curiosity: 0, food: 0 } });
  const life = { ...DEFAULT_SETTINGS.life, foodRegrowEveryTicks: 3 };
  // t1: 无再生；t2: 浆果丛 +1（自己的节奏 2）；t3: 果园 +1（世界节奏 3），蘑菇圈不再生；t4: 浆果丛再次 +1
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.deepEqual(world.places.map(p => p.food), [0, 1, 0]);
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.deepEqual(world.places.map(p => p.food), [1, 1, 0]);
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.deepEqual(world.places.map(p => p.food), [1, 1, 1]);
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.deepEqual(world.places.map(p => p.food), [2, 1, 1]);
  // 非法节奏被拒绝
  assert.throws(() => initialWorld({ width: 1, height: 1, places: [{ x: 0, y: 0, name: 'x', food: 0, capacity: 1, foodRegrowEveryTicks: -1 }], agent: { name: '小鹿', x: 0, y: 0, hunger: 0, energy: 0, curiosity: 0, food: 0 } }), /无效的地点或资源状态/);
});

test('隐形危害：踏入或滞留危害地点时即时结算并写进结果，离开险地脱困免罚，视野里看不到', () => {
  const makeWorld = (x = 1, y = 1) => initialWorld({ width: 3, height: 3, places: [
    { x: 1, y: 1, name: '雾泽', food: 0, capacity: 0, hazard: { hunger: 10, energy: 6 } },
    { x: 2, y: 1, name: '蜜树', food: 1, capacity: 1 },
  ], agent: { name: '小鹿', x, y, hunger: 20, energy: 80, curiosity: 0, food: 1 } });
  let world = makeWorld(1, 1);
  // 视野里看不到危害
  const seen = JSON.stringify(perceive(world));
  assert.ok(!seen.includes('hazard') && !seen.includes('危险'));
  // 在危害地点 explore：额外损失写进 outcome、结构化坐标与前后状态
  const result = advance(world, { type: 'explore' }, 't');
  assert.equal(result.world.agent.hunger, 20 + 10 + DEFAULT_SETTINGS.life.hungerPerTick);
  assert.equal(result.world.agent.energy, 80 - DEFAULT_SETTINGS.life.exploreEnergyCost - 6);
  assert.deepEqual(result.event.effects?.hazard, { place: '雾泽', x: 1, y: 1, extraHunger: 10, energyLoss: 6 });
  assert.match(result.event.outcome, /雾泽的危险在消耗身体：饥饿\+10，精力-6/);
  // 从安全格踏入危害地点：踏入当步即刻触发危害并记录危害格坐标
  const entered = advance(makeWorld(0, 1), { type: 'move', dx: 1, dy: 0 }, 't');
  assert.equal(entered.world.agent.hunger, 20 + 10 + DEFAULT_SETTINGS.life.hungerPerTick);
  assert.equal(entered.world.agent.energy, 80 - DEFAULT_SETTINGS.life.moveEnergyCost - 6);
  assert.equal(entered.event.effects?.hazard?.x, 1);
  assert.equal(entered.event.effects?.hazard?.y, 1);
  assert.match(entered.event.outcome, /雾泽的危险/);
  // 从危害地点迈入安全地点：脱困不再重复吃险地惩罚
  world = makeWorld(1, 1);
  const escaped = advance(world, { type: 'move', dx: 1, dy: 0 }, 't');
  assert.equal(escaped.world.agent.hunger, 20 + DEFAULT_SETTINGS.life.hungerPerTick);
  assert.equal(escaped.event.effects?.hazard, undefined);
  assert.ok(!escaped.event.outcome.includes('危险'));
  // 安全地点无额外损失
  const safe = advance(initialWorld(), { type: 'rest' }, 't');
  assert.ok(!safe.event.outcome.includes('危险'));
  // 非法危害被拒绝
  assert.throws(() => initialWorld({ width: 1, height: 1, places: [{ x: 0, y: 0, name: 'x', food: 0, capacity: 0, hazard: { hunger: 101 } }], agent: { name: '小鹿', x: 0, y: 0, hunger: 0, energy: 0, curiosity: 0, food: 0 } }), /无效的地点或资源状态/);
});

test('严重饥饿开始虚弱掉血，顶格剧烈耗体力并归零死亡；安全进食恢复体力；旧存档默认满体力', () => {
  const life = { ...DEFAULT_SETTINGS.life, hungerPerTick: 30 };
  let world = initialWorld();
  // 达到严重饥饿警戒线（>=85 且 <100）时先开始缓慢虚弱损体力
  world.agent.hunger = STARVATION_WARN_AT; world.agent.health = 100;
  const warned = advance(world, { type: 'rest' }, 't', { ...DEFAULT_SETTINGS.life, hungerPerTick: 2 }).world;
  assert.equal(warned.agent.hunger, STARVATION_WARN_AT + 2);
  assert.equal(warned.agent.health, 100 - SEVERE_HUNGER_HEALTH_LOSS);

  world = initialWorld();
  world.agent.hunger = 70; world.agent.health = 100;
  // 第 1 步饥饿到顶 100，立刻按 STARVATION_HEALTH_LOSS 流失
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.equal(world.agent.hunger, 100);
  assert.equal(world.agent.health, 100 - STARVATION_HEALTH_LOSS);
  world = advance(world, { type: 'rest' }, 't', life).world;
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.equal(world.agent.health, 100 - STARVATION_HEALTH_LOSS * 3);
  assert.ok(!world.dead);
  // 归零 → 死亡，世界进入终态
  world.agent.health = STARVATION_HEALTH_LOSS * 2;
  world = advance(world, { type: 'rest' }, 't', life).world;
  world = advance(world, { type: 'rest' }, 't', life).world;
  assert.equal(world.agent.health, 0);
  assert.equal(world.dead, true);
  // 死亡后不可再行动
  assert.throws(() => advance(world, { type: 'rest' }, 't', life), /终局/);
  // 安全进食且饥饿低于 60 → 体力回升
  const healed = initialWorld();
  healed.agent.hunger = 30; healed.agent.health = 50; healed.agent.food = 1;
  const after = advance(healed, { type: 'eat' }, 't', life).world;
  assert.equal(after.agent.health, 51);
});

test('旧存档无 health 字段恢复为满；季节性食物对鹿隐形', () => {
  const old = { version: 1, tick: 3, width: 3, height: 3, agent: { name: '小鹿', x: 1, y: 1, hunger: 20, energy: 80, curiosity: 10, food: 0 } };
  assert.equal(restoreWorld(old).agent.health, 100);
  // 季节性食物：phase=1, period=4, open=2
  const world = initialWorld({ width: 3, height: 3, places: [{ x: 0, y: 0, name: '果丛', food: 2, capacity: 2, foodCycle: { period: 4, open: 2, phase: 1 } }], agent: { name: '小鹿', x: 0, y: 0, hunger: 20, energy: 80, curiosity: 0, food: 0 } });
  const place = world.places[0];
  // t3 → (3+1)%4=0 <2 可采；t4 → 1<2 可采；t5 → 2 不可采
  assert.equal(foodAvailable(place, 3), true);
  assert.equal(foodAvailable(place, 4), true);
  assert.equal(foodAvailable(place, 5), false);
  // perception 在关闭期显示 0
  assert.equal(perceive(world).nearby[0].food, 2);
  world.tick = 5;
  assert.equal(perceive(world).nearby[0].food, 0);
  // 关闭期 explore 不产出，观察也显示 0
  const closed = advance(world, { type: 'explore' }, 't', DEFAULT_SETTINGS.life);
  assert.equal(closed.event.observation!.foodRemaining, 0);
  assert.equal(closed.world.agent.food, 0);
  assert.equal(closed.world.places[0].food, 2); // 季节外的存量保留在地下
});

test('世界环境：昼夜、天气与四季按步自然轮转，手动覆盖后保持不变', async () => {
  const { naturalDaylight, naturalWeather, naturalSeason, environmentOf, applyEnvironmentPatch, DAY_CYCLE_TICKS, DUSK_START_TICK, NIGHT_START_TICK, SEASON_CYCLE_TICKS } = await import('../src/world/world.ts');
  assert.equal(naturalDaylight(0), 'day');
  assert.equal(naturalDaylight(DUSK_START_TICK), 'dusk');
  assert.equal(naturalDaylight(NIGHT_START_TICK), 'night');
  assert.equal(naturalDaylight(DAY_CYCLE_TICKS), 'day');
  assert.equal(naturalSeason(0), 'spring');
  assert.equal(naturalSeason(SEASON_CYCLE_TICKS), 'summer');
  assert.equal(naturalSeason(SEASON_CYCLE_TICKS * 2), 'autumn');
  assert.equal(naturalSeason(SEASON_CYCLE_TICKS * 3), 'winter');
  assert.equal(naturalSeason(SEASON_CYCLE_TICKS * 4), 'spring');
  assert.equal(naturalWeather(0), 'clear');
  assert.equal(naturalWeather(30, 'spring'), 'rain');
  assert.equal(naturalWeather(30, 'summer'), 'rain');
  assert.equal(naturalWeather(30, 'winter'), 'snow');
  let world = initialWorld();
  assert.deepEqual(environmentOf(world), { daylight: 'day', weather: 'clear', season: 'spring', wind: 'west', cottageLampOn: false });
  // 只开灯不算手动覆盖：昼夜与季节仍随步数推进
  world = applyEnvironmentPatch(world, { cottageLampOn: true });
  assert.equal(world.environment?.manualOverride, undefined);
  for (let i = 0; i < DUSK_START_TICK; i++) world = advance(world, { type: 'rest' }, 'test').world;
  assert.equal(environmentOf(world).daylight, 'dusk');
  assert.equal(environmentOf(world).cottageLampOn, true);
  // 跨过四季周期后自动轮转到夏季
  world.tick = SEASON_CYCLE_TICKS - 1;
  world = advance(world, { type: 'rest' }, 'test').world;
  assert.equal(environmentOf(world).season, 'summer');
  // 手动指定天气/季节即进入覆盖，推进后不再改变；manualOverride:false 回到自然节律
  world = applyEnvironmentPatch(world, { weather: 'snow', daylight: 'night', season: 'winter' });
  assert.equal(world.environment?.manualOverride, true);
  world = advance(world, { type: 'rest' }, 'test').world;
  assert.equal(environmentOf(world).weather, 'snow');
  assert.equal(environmentOf(world).daylight, 'night');
  assert.equal(environmentOf(world).season, 'winter');
  world = applyEnvironmentPatch(world, { manualOverride: false });
  assert.equal(environmentOf(world).daylight, naturalDaylight(world.tick));
  assert.equal(environmentOf(world).season, naturalSeason(world.tick));
  assert.throws(() => applyEnvironmentPatch(world, { weather: 'storm' as never }), /无效的环境状态/);
  assert.equal(restoreWorld(JSON.parse(JSON.stringify(world))).environment?.season, 'summer');
});

test('小屋暖灯：夜晚/雨雪在小屋休息额外恢复，白天晴朗或灯灭则无加成', async () => {
  const { applyEnvironmentPatch, applyVisitorAction, VISITOR_LAMP_REST_BONUS } = await import('../src/world/world.ts');
  const base = initialWorld({ width: 3, height: 3, places: [{ x: 1, y: 1, name: '林边小屋', food: 0, capacity: 0 }], agent: { name: '小鹿', x: 1, y: 1, hunger: 10, energy: 40, curiosity: 0, food: 0 } });
  const gain = DEFAULT_SETTINGS.life.restEnergyGain;
  const rest = (w: ReturnType<typeof initialWorld>) => advance(w, { type: 'rest' }, 'test');
  const night = applyEnvironmentPatch(base, { daylight: 'night', cottageLampOn: true });
  const lit = rest(night);
  assert.equal(lit.world.agent.energy, 40 + gain + VISITOR_LAMP_REST_BONUS);
  assert.match(lit.event.outcome, /暖灯/);
  const rainyDay = rest(applyEnvironmentPatch(base, { daylight: 'day', weather: 'rain', cottageLampOn: true }));
  assert.equal(rainyDay.world.agent.energy, 40 + gain + VISITOR_LAMP_REST_BONUS);
  assert.equal(rest(applyEnvironmentPatch(base, { daylight: 'day', weather: 'clear', cottageLampOn: true })).world.agent.energy, 40 + gain);
  const unlit = applyVisitorAction(night, { type: 'toggle-lamp' });
  assert.equal(unlit.environment?.cottageLampOn, false);
  assert.equal(rest(unlit).world.agent.energy, 40 + gain);
  assert.equal(applyVisitorAction(unlit, { type: 'set-lamp', on: true }).environment?.cottageLampOn, true);
  // 不在小屋的格子休息没有加成
  const away = structuredClone(night); away.agent.x = 0;
  assert.equal(rest(away).world.agent.energy, 40 + gain);
});
