import test from 'node:test';
import assert from 'node:assert/strict';
import { advance, choices, initialWorld, perceive, restoreWorld } from '../src/world/world.ts';
import { lynxSenses } from '../src/world/predators.ts';
import { webLaunch } from '../src/web/launch.ts';
import { WorldController } from '../src/web/controller.ts';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { decisionRequest } from '../src/agent/brain.ts';
import { stagePrompt } from '../src/agent/navigation.ts';
import { eventFactInput } from '../src/experience/facts.ts';
import { createExperienceFact } from '../src/experience/store.ts';

const {settings} = webLaunch(['--seed=2029'],{},process.cwd());
const life = settings.life;
function clearing() {
  const w = initialWorld();
  w.width=22;
  w.height=9;
  w.agent={...w.agent,x:8,y:3,hunger:80,energy:68,food:0};
  w.places=[{x:8,y:3,name:'野莓丛',capacity:2,food:1,foodRegrowEveryTicks:0}];
  w.environment={season:'summer',daylight:'day',weather:'clear',manualOverride:true,cottageLampOn:false};
  w.predators=[];
  return w;
}

test('正式启动和旧档续接，观察不写档，就地吃一份只记一次进食与收获',async()=>{
  assert.equal(life.maxCarryFood,0);
  const store=new Store(':memory:');
  const w=clearing();
  w.agent.food=3;
  store.initialize(w);
  const controller=new WorldController(store,settings,{async decide(){throw Error('unexpected model call')}});
  try {
    const before=controller.snapshot();
    assert.equal(before.world.agent.food,0);
    assert.equal(store.load()!.agent.food,3);
    assert.equal(store.load()!.tick,0);
    await tick(store,{settings});
    const view=controller.snapshot();
    assert.equal(view.world.agent.food,0);
    assert.equal(view.world.places[0].food,0);
    assert.ok(view.world.places[0].restUntilTick!>1);
    assert.equal(view.world.agent.hunger,80-life.eatHungerRelief+life.hungerPerTick);
    assert.equal(view.eventViews[0].meal?.source,'wild');
    assert.equal(view.eventViews[0].collectedAmount,1);
    assert.match(view.eventViews[0].summary,/就地吃/);
    assert.equal(store.lifetimeStats().mealsEaten,1);
    assert.equal(store.lifetimeStats().collectedFood,1);
    assert.equal(store.learning(view.world).facts[0].foodCollected,1);
    assert.equal(view.events[0].experience!.before.food,0);
    assert.throws(()=>advance(view.world,{type:'eat'},'',life),/脚下/);
  } finally {store.close()}
});

test('嗅闻不摘果，留果优先，离开、休养及闭窗时不能凭空吃',()=>{
  const w=clearing();
  w.visitorOffers=[{x:8,y:3,food:1,placedAtTick:0}];
  const sniff=advance(w,{type:'explore'},'',life);
  assert.equal(sniff.world.places[0].food,1);
  assert.equal(sniff.world.agent.food,0);
  assert.equal(sniff.event.observation?.foodRemaining,2);
  const ate=advance(sniff.world,{type:'eat'},'',life);
  assert.equal(ate.world.places[0].food,1);
  assert.equal(ate.world.visitorOffers!.length,0);
  assert.equal(ate.event.effects?.meal?.source,'visitor');
  assert.equal(createExperienceFact(eventFactInput(sniff.world,ate.event,life)).effect.meal,'visitor');
  for (const prompt of [stagePrompt(ate.world,life,'at-food'),decisionRequest(ate.world,[],{life})]) {
    assert.match(prompt.messages[0].content,/就地/);
    assert.doesNotMatch(prompt.messages[0].content,/随身|入袋|explore 采集/);
  }
  for (const reason of ['away','rest','closed']) {
    const copy=structuredClone(ate.world);
    if (reason==='away') copy.agent.x++;
    if (reason==='rest') copy.places[0].restUntilTick=9;
    if (reason==='closed') copy.places[0].foodCycle={period:5,open:1};
    assert.ok(!choices(copy,life).some(c=>c.id==='eat'));
    assert.throws(()=>advance(copy,{type:'eat'},'',life),/脚下/);
  }
});

test('隔树只能听见方向，停步消声，目击与耳闻分开记忆',()=>{
  const w=clearing();
  w.places=[{x:9,y:3,name:'大橡树',capacity:0,food:0}];
  w.predators=[{x:10,y:3,mode:'stalk',waypoint:0,cooldown:0,steppedAtTick:0}];
  const heard=perceive(w,life).wildlife!;
  assert.match(heard[0],/听见.*东.*草叶/);
  assert.doesNotMatch(JSON.stringify(heard),/山猫|10,3|伏身/);
  const still=advance(w,{type:'rest'},'',life);
  assert.equal(createExperienceFact(eventFactInput(w,still.event,life)).situation.lynxWarning,'rustle');
  w.tick++;
  assert.equal(lynxSenses(w,life),null);
  w.places=[];
  assert.match(perceive(w,life).wildlife![0],/目击.*山猫/);
  assert.equal(lynxSenses(w,life)?.heard,false);
  w.predators[0].steppedAtTick=w.tick;
  assert.equal(perceive(w,life).wildlife!.length,2);
  assert.equal(lynxSenses(w,{...life,predators:0}),null);
  assert.throws(()=>restoreWorld({...w,predators:[{...w.predators![0],steppedAtTick:3}]}));
});

test('真实足步在雨中衰减，夜间失去视野，能听见却看不见',()=>{
  const w=clearing();
  w.places=[];
  w.predators=[{x:13,y:3,mode:'watch',waypoint:0,cooldown:0}];
  const moved=advance(w,{type:'rest'},'',life).world;
  assert.equal(moved.predators![0].steppedAtTick,moved.tick);
  assert.equal(lynxSenses(moved,life)?.heard,true);
  moved.environment!.weather='rain';
  assert.equal(lynxSenses(moved,life),null);
  moved.environment!.weather='clear';
  moved.predators![0].x=11;
  assert.equal(lynxSenses(moved,life)?.seen,true);
  moved.environment!.daylight='night';
  assert.equal(lynxSenses(moved,life)?.seen,false);
  assert.equal(lynxSenses(moved,life)?.heard,true);
});
