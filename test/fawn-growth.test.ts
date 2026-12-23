import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/storage/store.ts';
import { WorldController } from '../src/web/controller.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, choices, growthStage, initialWorld, perceive, validateWorld } from '../src/world/world.ts';
import { advancePredatorPulse, PULSE_ENERGY_LOSS } from '../src/world/predators.ts';

const life = { ...DEFAULT_SETTINGS.life, predators: 1 as const };
function encounter(tick: number) {
  const w = initialWorld({
    width: 22, height: 9,
    agent: {name:'小鹿', x:9, y:3, energy:80, health:100, hunger:20, curiosity:10, food:0},
    places: [
      {name:'林间小屋', x:2, y:3, food:0, capacity:0},
      {name:'岩洞口', x:17, y:2, food:0, capacity:0},
    ],
  });
  w.tick = tick;
  w.predators = [{x:10,y:3,stamina:100,hunger:70,mode:'stalk',cooldown:0,waypoint:0,lockTicks:2}];
  return w;
}

test('成长由小鹿已走过的步数决定，读档和实时脉冲不增加年龄', () => {
  assert.deepEqual([0,383,384,767,768,4000].map(growthStage), ['fawn','fawn','yearling','yearling','stag','stag']);
  const w = encounter(383);
  const restored = JSON.parse(JSON.stringify(w));
  validateWorld(restored);
  assert.equal(growthStage(advancePredatorPulse(restored,life).world.tick), 'fawn');
  assert.ok(!choices(w, life).some(c => c.id === 'defend'));
  assert.throws(() => advance(w, {type:'defend'}, '', life), /无法顶角/);
  const hit = advance(w,{type:'rest'},'',life);
  assert.ok(hit.event.effects?.predator);
  assert.equal(growthStage(hit.world.tick), 'yearling');
});

for (const [tick,stage,cost,retreat] of [[384,'yearling',10,1],[768,'stag',8,3]] as const) {
  test(stage + ' 顶角自卫是可选动作，打断扑击与连击，原地消耗精力', () => {
    const w = encounter(tick);
    const options = perceive(w, life).choices;
    assert.ok(options.some(c => c.id === 'defend'));
    assert.ok(options.some(c => c.id.startsWith('sprint_')));
    assert.ok(advance(w,{type:'rest'},'',life).event.effects?.predator);
    const defended = advance(w,{type:'defend'},'',life);
    const cat = defended.world.predators![0];
    assert.deepEqual(defended.event.effects?.defense, {stage, x:10,y:3,energyCost:cost,retreatTicks:retreat});
    assert.equal(defended.event.effects?.predator, undefined);
    assert.equal(defended.world.agent.energy, 80-cost);
    assert.equal(defended.world.agent.health, 100);
    assert.deepEqual([defended.world.agent.x,defended.world.agent.y],[9,3]);
    assert.deepEqual([cat.mode, cat.cooldown, cat.lockTicks, cat.lastSeen],['retreat',retreat,undefined,undefined]);
    assert.equal(advancePredatorPulse(defended.world,life).changed,false);
    assert.ok(!choices(defended.world,life).some(c => c.id === 'defend'));
    const hit = advancePredatorPulse(w,life).world;
    const response = advance(hit,{type:'defend'},'',life);
    assert.equal(response.world.agent.health, hit.agent.health);
    assert.equal(response.world.predators![0].mode, 'retreat');
  });
}

test('精力不足、未目击、被遮挡、距离过远、非进攻状态和关闭山猫时不能顶角', () => {
  const w = encounter(768);
  const available = () => choices(w,life).some(c => c.id === 'defend');
  assert.ok(!choices(w,{...life,visionRadius:0}).some(c => c.id === 'defend'));
  assert.ok(!choices(w,{...life,predators:0}).some(c => c.id === 'defend'));
  w.agent.energy = 7;
  assert.ok(!available());
  w.agent.energy = 8;
  assert.ok(available());
  const cat = w.predators![0];
  cat.x++;
  assert.ok(!available());
  cat.x--;
  cat.mode = 'patrol';
  assert.ok(!available());
  cat.mode = 'stalk';
  w.places.push({x:10,y:3,name:'巨岩石',food:0,capacity:0});
  assert.ok(!available());
  assert.throws(() => advance(w, {type:'defend'}, '', life), /无法顶角/);
});

for (const energy of [80, 10]) {
  test('思考时先被扑咬，按最新精力结算顶角 · ' + energy, async () => {
    const store = new Store(':memory:');
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.life.predators = 1;
    const seed = encounter(768);
    seed.agent.energy = energy;
    store.initialize(seed);
    const controller = new WorldController(store, settings, {
      model: 'fixture',
      async decide(world) {
        const defense = choices(world, settings.life).find(c => c.id === 'defend');
        assert.ok(defense);
        const pulse = advancePredatorPulse(world, settings.life);
        store.saveWorld(pulse.world);
        return {action: defense.action, choice: defense.id, model:'fixture', reason:'护住身前', latencyMs:1};
      },
    });
    try {
      assert.equal(controller.snapshot().growthStage, 'stag');
      await controller.step();
      const snap = controller.snapshot();
      assert.equal(snap.simulation.error, null);
      assert.equal(snap.world.tick, 769);
      assert.equal(snap.events[0].experience?.before.health, 86);
      assert.equal(snap.events[0].experience?.before.energy, energy - PULSE_ENERGY_LOSS);
      assert.equal(snap.events[0].action.type, energy === 80 ? 'defend' : 'rest');
      assert.equal(snap.eventViews[0].actionLabel, energy === 80 ? '顶角自卫' : '休息');
      assert.equal(Boolean(snap.events[0].effects?.defense), energy === 80);
    } finally {
      await controller.close();
      store.close();
    }
  });
}
