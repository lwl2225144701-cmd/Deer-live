import {test} from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {advance,choices,decide,initialWorld,perceive,restoreWorld} from '../src/world/world.ts';
import {channel,clearLine,footing} from '../src/world/passage.ts';
import {progressOption} from '../src/agent/navigation.ts';
import {DEFAULT_SETTINGS} from '../src/config/settings.ts';
import {ExperienceStore,describePattern} from '../src/experience/store.ts';
import {eventFactInput,situationFromWorld} from '../src/experience/facts.ts';

const valley = JSON.parse(readFileSync('config/world-forest-expedition.json','utf8'));
const life = {...DEFAULT_SETTINGS.life,predators:0,visionRadius:3};
const east = {type:'move',dx:1,dy:0} as const;
const rest = {type:'rest'} as const;
function valleyAt(x:number,y:number) {
  return initialWorld({...valley,agent:{...initialWorld().agent,x,y,energy:80,hunger:15}});
}

test('岸边、桥面与浅水使用相同的候选、执行和局部寻路规则，旧档可上岸',()=>{
  const bank=valleyAt(4,1);
  assert.deepEqual(channel(bank),{x:5,bridge:3,ford:2});
  assert.equal(footing(bank,5,1),'deep');
  assert.equal(footing(bank,5,5),'deep');
  assert.ok(!choices(bank,life).some(c=>c.id==='east'));
  assert.throws(()=>advance(bank,east,'',life),/非法移动/);
  const hungry=structuredClone(bank);
  hungry.agent.hunger=85;
  hungry.agent.food=0;
  hungry.places.forEach(p=>{if (p.x<6) p.food=0;});
  assert.doesNotThrow(()=>advance(hungry,decide(hungry,life).action,'',life));
  const plan=progressOption(bank,life,new Map(),'6,1');
  assert.equal(plan.suggestedFirstStep,'south');
  assert.equal(plan.currentRemainingDistance,4);
  const ford=advance(valleyAt(4,2),east,'',life);
  const bridge=advance(valleyAt(4,3),east,'',life);
  assert.equal(bridge.world.agent.energy,80-life.moveEnergyCost);
  assert.equal(ford.world.agent.energy,bridge.world.agent.energy-2);
  assert.ok(!choices(ford.world,life).some(c=>c.id==='south'));
  const old=restoreWorld(JSON.parse(JSON.stringify(valleyAt(5,1))));
  assert.equal(advance(old,east,'',life).world.agent.x,6);
});

function encounter() {
  const w=valleyAt(9,3);
  w.places=[];
  w.predators=[{x:10,y:3,mode:'stalk',waypoint:0,cooldown:0}];
  return w;
}

test('遮挡打断直扑，丢失目标只搜索旧位置，追猎体力与耐心不能被锁定绕过',()=>{
  const w=encounter();
  w.places=[{x:9,y:3,name:'古橡树',food:0,capacity:0}];
  assert.equal(clearLine(w,w.predators![0],w.agent,true),false);
  assert.equal(advance(w,rest,'').event.effects?.predator,undefined);
  const p=w.predators![0];
  p.x=11;
  p.lastSeen={x:11,y:2,tick:0};
  assert.deepEqual(advance(w,rest,'').world.predators![0].y,2);
  const clear=encounter();
  clear.agent.health=15;
  clear.agent.energy=8;
  for (const exhausted of [{stamina:22},{chase:8}]) {
    const tired=structuredClone(clear);
    Object.assign(tired.predators![0],{lockTicks:12,...exhausted});
    const r=advance(tired,rest,'');
    assert.equal(r.event.effects?.predator,undefined);
    assert.equal(r.world.predators![0].mode,'retreat');
    assert.equal(r.world.predators![0].lockTicks,undefined);
    assert.equal(r.world.predators![0].lastSeen,undefined);
  }
  assert.throws(()=>restoreWorld({...w,predators:[{...p,stamina:-1}]}));
  assert.throws(()=>restoreWorld({...w,predators:[{...p,lastSeen:{x:3,y:3,tick:3}}]}));
});

test('同一位置的扑空、命中与日常经历分开检索，不向模型暴露山猫内部数值',()=>{
  const w=encounter();
  const store=new ExperienceStore();
  const hit=advance(w,rest,'');
  const missed=advance(w,{type:'move',dx:0,dy:1},'');
  assert.match(perceive(w).wildlife![0],/即将扑/);
  assert.equal(missed.world.startledUntilTick,undefined);
  assert.equal(missed.world.agent.health,100);
  assert.deepEqual(advance(restoreWorld(JSON.parse(JSON.stringify(missed.world))),rest,''),advance(missed.world,rest,''));
  for (const r of [hit,missed]) store.record(eventFactInput(w,r.event));
  const notes=store.retrieve(situationFromWorld(w)).map(m=>describePattern(m.pattern)).join();
  assert.match(notes,/山猫扑空/);
  assert.match(notes,/遭山猫扑咬/);
  assert.doesNotMatch(notes,/stamina|lastSeen/);
  delete w.predators;
  assert.equal(store.retrieve(situationFromWorld(w)).length,0);
});

test('山猫绕过深水到达对岸，不能平移穿过水道或跳格',()=>{
  let w=valleyAt(20,8);
  w.predators=[{x:4,y:1,mode:'retreat',waypoint:0,cooldown:6}];
  w.places=w.places.filter(p=>!p.name.endsWith('小屋'));
  for (let i=0;i<6;i++) {
    const p=w.predators![0];
    w=advance(w,rest,'').world;
    const q=w.predators![0];
    assert.ok(Math.abs(p.x-q.x)+Math.abs(p.y-q.y)<=1);
    assert.notEqual(footing(w,q.x,q.y),'deep');
  }
  assert.ok(w.predators![0].x>5);
});
