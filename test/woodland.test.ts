import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, initialWorld, perceive, plantView } from '../src/world/world.ts';
import { POUNCE_ENERGY_LOSS } from '../src/world/predators.ts';

test('采摘与闭窗投影一致，观察者可辨类别，鹿看不到隐藏危害', () => {
  const world = initialWorld();
  const place = { x: world.agent.x, y: world.agent.y, name: '暗隙菌菇圈', capacity: 2, food: 1,
    hazard: { energy: 4 }, foodCycle: { period: 4, open: 2 }, foodRegrowEveryTicks: 0 };
  world.places = [place];
  assert.equal(plantView(place, 0).species, 'fungus');
  assert.equal(plantView({...place, name:'向阳花甸莓丛'},0).species,'strawberry');
  assert.equal(plantView({...place, name:'湿地莓丛'},0).risk,'bog');
  assert.equal(plantView(place, 0).harvestable, 1);
  assert.equal(plantView(place, 2).harvestable, 0);
  const safe = structuredClone(world);
  delete safe.places[0].hazard;
  assert.deepEqual(perceive(world), perceive(safe));
  const picked = advance(world, {type:'explore'}, '');
  assert.equal(picked.event.effects?.hazard?.energyLoss, 4);
  assert.equal(picked.world.agent.food, world.agent.food + 1);
  const empty = advance(picked.world, {type:'explore'}, '');
  assert.equal(empty.world.agent.food, picked.world.agent.food);
  assert.equal(empty.event.observation?.foodRemaining, 0);
  world.tick = 2;
  const closed = advance(world, {type:'explore'}, '');
  assert.equal(closed.world.places[0].food, 1);
  assert.equal(closed.world.agent.food, world.agent.food);
});

import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { restoreWorld, type World } from '../src/world/world.ts';
import { eventFactInput } from '../src/experience/facts.ts';
import { withWildlife } from '../src/world/predators.ts';

function valley(): World {
  const w = initialWorld();
  w.width = 22;
  w.height = 9;
  w.places = [{name:'林间小屋', x:2, y:3, capacity:0, food:0}, {name:'岩洞口',x:17,y:2,capacity:0,food:0}];
  w.agent = {...w.agent,x:9,y:3,hunger:25,energy:80};
  w.environment = { daylight:'night', season:'winter', weather:'snow', cottageLampOn:false, manualOverride:true };
  return w;
}
const life = DEFAULT_SETTINGS.life;
const wait = (w:World) => advance(w,{type:'explore'},'');
test('旧世界惰性生成、可关闭、巡游每步不跨格、雪地爪印限时且可重放', () => {
  const old = restoreWorld(JSON.parse(JSON.stringify(valley())));
  assert.equal(old.predators, undefined);
  let w = withWildlife(old,life);
  assert.equal(w.predators?.length,1);
  assert.equal(advance(w,{type:'rest'},'',{...life,predators:0}).world.predators,undefined);
  assert.equal(perceive(w).wildlife, undefined);
  let moves=0;
  for (let i=0;i<30 && !w.dead;i++){
    const p=w.predators![0];
    const r=wait(w);
    assert.deepEqual(wait(restoreWorld(JSON.parse(JSON.stringify(w)))),r);
    w=r.world;
    const q=w.predators![0];
    const dist=Math.abs(p.x-q.x)+Math.abs(p.y-q.y);
    assert.ok(dist<=1);
    moves+=dist;
    assert.ok(Math.abs(q.x-2)+Math.abs(q.y-3)>2);
    assert.ok(w.predatorTrails!.every(t=>w.tick-t.tick<8));
  }
  assert.ok(moves>5);
  assert.throws(()=>restoreWorld({...w,predators:[{...w.predators![0],x:-1}]}));
});
test('方向预警、试探、停留后扑击、冷却及经验记录，不替鹿选方向',()=>{
  const w=valley();
  w.predators=[{x:14,y:3,mode:'watch',waypoint:0,cooldown:0}];
  assert.equal(perceive(w).wildlife, undefined);
  w.predators[0].steppedAtTick=w.tick;
  assert.match(perceive(w).wildlife![0],/东.*枯枝/);
  assert.ok(!JSON.stringify(perceive(w).wildlife).includes('14'));
  w.predators[0].x=11;
  const warned=wait(w);
  assert.equal(warned.event.effects?.predator,undefined);
  assert.equal(warned.world.predators![0].mode,'stalk');
  const free=advance(warned.world,{type:'move',dx:-1,dy:0},'');
  assert.equal(free.world.agent.x,8);
  assert.equal(free.event.effects?.predator,undefined);
  warned.world.agent.health=2;
  const hit=wait(warned.world);
  assert.equal(hit.event.effects?.predator?.energyLoss, POUNCE_ENERGY_LOSS);
  assert.equal(hit.world.agent.health,1);
  assert.match(eventFactInput(warned.world,hit.event).effect.outcome,/扑近/);
  assert.equal(wait(hit.world).event.effects?.predator,undefined);
  assert.equal(hit.world.agent.x,9);
});
test('暖灯、安静访客、轻唤形成威慑，已在范围内也会逐步退出',()=>{
  for (const mode of ['quiet','call','lamp'] as const){
    const w=valley();
    w.agent.x=5;
    w.predators=[{x:6,y:3,mode:'stalk',waypoint:0,cooldown:0}];
    if(mode==='lamp') w.environment!.cottageLampOn=true;
    else w.visitor={x:5,y:3,present:true,posture:mode,offeredFood:0,updatedAtTick:0};
    const r=wait(w);
    assert.equal(r.event.effects?.predator,undefined);
    assert.equal(r.world.predators![0].mode,'retreat');
    assert.ok(r.world.predators![0].x>6);
  }
});

test('山猫生态饥饿节律：饱餐回洞歇息不乱追，饥饿回升后自然苏醒巡猎，扑咬可果腹', () => {
  const w = valley();
  // 饱餐状态且离洞穴 2 格：自动朝岩洞口(17,2)返回歇息，不追 4 格外的小鹿
  w.agent = { ...w.agent, x: 11, y: 2, hunger: 20, energy: 80, health: 100 };
  w.predators = [{ x: 15, y: 2, mode: 'patrol', waypoint: 0, cooldown: 0, hunger: 12 }];
  const r1 = advance(w, { type: 'rest' }, '');
  assert.equal(r1.world.predators![0].x, 16);
  // 回到洞口旁（dist <= 1）：保持 watch 歇息直到饥饿回升到苏醒线
  const r2 = advance(r1.world, { type: 'rest' }, '');
  assert.equal(r2.world.predators![0].mode, 'watch');
  assert.equal(r2.world.predators![0].x, 16);
  // 近旁感知如实提示山猫蜷卧歇息而非扑击预警
  const nearDen = { ...r2.world, agent: { ...r2.world.agent, x: 15, y: 2 } };
  assert.match(perceive(nearDen).wildlife![0], /蜷卧/);

  // 饥饿升到苏醒线以上后恢复出巢追踪
  const waking = { ...r2.world, predators: [{ ...r2.world.predators![0], hunger: 55 }] };
  const r3 = advance(waking, { type: 'rest' }, '');
  assert.ok(r3.world.predators![0].x < 16);

  // 扑咬成功后山猫饥饿下降；非法饥饿值被校验拒绝
  const pounceWorld = valley();
  pounceWorld.agent = { ...pounceWorld.agent, x: 10, y: 3, hunger: 20, energy: 40, health: 80 };
  pounceWorld.predators = [{ x: 11, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, hunger: 70 }];
  const pounced = advance(pounceWorld, { type: 'explore' }, '');
  assert.ok(pounced.event.effects?.predator);
  assert.ok((pounced.world.predators![0].hunger ?? 100) < 70);
  assert.throws(() => restoreWorld({ ...pounceWorld, predators: [{ ...pounceWorld.predators![0], hunger: 150 }] }));
});

import { generateProceduralForest, terrainFromPlaces } from '../src/world/procedural-forest.ts';
import { readFileSync } from 'node:fs';

test('地形由真实地标确定，采摘、地点顺序和时间不影响布局，固定地图沿用原地形', () => {
  const classic = JSON.parse(readFileSync('config/world-forest-expedition.json', 'utf8'));
  assert.equal(terrainFromPlaces(classic), null);
  const layouts = new Set<number>();
  const rivers = new Set<number>();
  for (const layout of ['valley-anchored', 'free-topology'] as const) {
    for (const seed of [1, 5, 192, 2026, 688]) {
      const { world } = generateProceduralForest({seed, layout});
      const view = terrainFromPlaces(world);
      assert.ok(view);
      layouts.add(view.variation);
      rivers.add(view.stream.x);
      for (const point of [view.home, view.stream, view.crossing, view.pond, view.pine, view.cave, view.meadow]) {
        assert.ok(world.places.some(p => p.x === point.x && p.y === point.y));
      }
      world.places.reverse().forEach(p => { p.food = 0; });
      assert.deepEqual(terrainFromPlaces(world), view);
    }
  }
  assert.ok(rivers.size > 1);
  assert.equal(layouts.size, 10);
});

test('险地按行动起点结算，记录实际损耗，旧档与空危害不产生虚构伤势', () => {
  const world = initialWorld();
  const { x, y } = world.agent;
  world.agent = { ...world.agent, health: 100, hunger: 10, energy: 2, food: 1 };
  const step = (name: string, energy = 6) => {
    world.places = [{ x, y, name, capacity: 1, food: 0, hazard: { energy } }];
    return advance(world, { type: 'eat' }, '');
  };
  const mud = step('湿地莓丛');
  assert.equal(mud.world.agent.health, 100);
  assert.equal(mud.event.effects?.hazard?.energyLoss, 2);
  assert.equal(step('荆棘丛', 0).event.effects?.hazard, undefined);
  for (const name of ['暗隙菌菇圈', '荆棘果丛']) {
    world.agent.energy = 80;
    const injured = step(name);
    assert.equal(injured.world.agent.health, 98);
    assert.equal(injured.event.effects?.hazard?.healthLoss, 2);
    assert.equal(advance({...injured.world, places: [], seenPlaces: []}, { type: 'rest' }, '').world.agent.health, 99);
  }
  world.agent.health = 1;
  const last = step('阴湿蘑菇圈');
  assert.equal(last.event.effects?.hazard?.healthLoss, 1);
  assert.equal(last.world.dead, true);
});
