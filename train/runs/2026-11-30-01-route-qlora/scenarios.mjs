import { readFileSync, writeFileSync } from 'node:fs';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { initialWorld, advance, choices } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS as settings } from '../../../src/config/settings.ts';
import { Store } from '../../../src/storage/store.ts';
import { decisionRequest } from '../../../src/agent/brain.ts';
import { updateGoal } from '../../../src/agent/learning.ts';
import { ExperienceStore } from '../../../src/experience/store.ts';
import { eventFactInput, candidateActionIds, retrieveHints } from '../../../src/experience/facts.ts';

const life = settings.life;
const root = new URL('./', import.meta.url);
const directions = [[-1,0],[0,-1],[1,0],[0,1]];
const coords = ({x,y}) => `${x},${y}`;
const at = (a,b) => a.x === b.x && a.y === b.y;
const move = ([dx,dy]) => ({type:'move',dx,dy});
const improvedInstruction = '需要找食物时，对比当前可见食物与过去在各食物点的结果。有受伤记录时，优先向另一个可达的有食物地点走一步并设为探索目标。脚下空地时继续走，到了目标地再探索。饥饿且已经有食物时可以先吃，精力不足时先休息。';

function makeSpec(group, n, side) {
  const base = group === 'train' ? 0 : group === 'valid' ? 100 : 200;
  const i = base + n;
  const width = group === 'train' ? 5 + n % 2 : group === 'valid' ? 7 : 8 + n % 2;
  const height = group === 'test' ? 7 + n % 3 : width;
  const start = {x: 2 + i % (width - 3), y: 1 + (i * 7) % (height - 2)};
  const first = directions[i % 4];
  const other = directions[(i + 1 + (n * 5) % 3) % 4];
  const [d1,d2] = side ? [other,first] : [first,other];
  const stock = group === 'train' ? ['苔果丛','白果树','蜜果林','小莓坡','蓝莓丛','秋实树','山葡萄','百果径'] :
    group === 'valid' ? ['砂棘坡','青果湾','桥边果树','草莓径'] :
    ['雨栎边','铃果坡','羽莓林','银栗丛','半月果圃','紫橡角','绒果岛','雁栖果树'];
  const nameA = stock[n % stock.length] + '甲';
  const nameB = stock[(n + 1) % stock.length] + '乙';
  const fruitA = 2 + (n + side) % 3;
  const fruitB = 2 + (n * 7 + 1 - side) % 3;
  const diagonal = n % 3 === 0;
  const alternate = (d, other) => {
    if (!diagonal) return d;
    const offset = d[0] ? [0, other[1] || (start.y === height - 2 ? -1 : 1)] : [other[0] || (start.x === width - 2 ? -1 : 1),0];
    return [d[0]+offset[0], d[1]+offset[1]];
  };
  const a = {x:start.x+d1[0], y:start.y+d1[1], name:side ? nameB : nameA, food:fruitA + 1, capacity:fruitA + 1, hazard:{hunger:30+n%6, energy:10+n%5}};
  const displacement = alternate(d2,d1);
  const b = {x:start.x+displacement[0], y:start.y+displacement[1], name:side ? nameA : nameB, food:fruitB, capacity:fruitB};
  return {id:`${group}-${n}-${side}`, width,height,start,a,b, incident:d1, hunger:29+n%7, energy:86+n%9};
}

function makeState(spec) {
  const store = new Store(':memory:');
  const experience = new ExperienceStore();
  const world = initialWorld({width:spec.width,height:spec.height,places:[spec.a,spec.b],agent:{name:'小鹿',...spec.start,hunger:spec.hunger,energy:spec.energy,curiosity:13+spec.start.x,food:0,health:100}});
  store.initialize(world);
  const state = {spec,store,experience,steps:[],finished:false,success:false};
  const [dx,dy] = spec.incident;
  for (const action of [move([dx,dy]), {type:'explore'}, move([-dx,-dy]), {type:'eat'}]) apply(state,action,null);
  return state;
}

function apply(state, action, goal) {
  const world = state.store.load();
  const result = advance(world,action,'合成实验动作',life);
  const learning = state.store.learning(world);
  result.event.learning = {offered:learning,goalBeforeAction:goal,...updateGoal(goal,result.event)};
  state.store.save(result.world,result.event);
  state.experience.record(eventFactInput(world,result.event));
  return result;
}

function request(state, improved) {
  const world = state.store.load();
  const experienceHints = retrieveHints(state.experience, world, candidateActionIds(world,life), settings.memory.experience);
  const req = decisionRequest(world, state.store.recall(world), {
    life, experiences:state.store.experiences(), learning:state.store.learning(world), experienceHints,
  });
  if (!improved) return JSON.parse(req.messages[0].content);
  const body = JSON.parse(req.messages[0].content);
  body.task += '\n' + improvedInstruction;
  return body;
}

function teacher(state, body) {
  const world = state.store.load();
  const target = state.spec.b;
  const forbidden = coords(state.spec.a);
  const queue = [{p:world.agent, first:null}];
  const visited = new Set([coords(world.agent),forbidden]);
  let preferred;
  for (const {p,first} of queue) {
    if (at(p,target)) { preferred = first; break; }
    for (const direction of directions) {
      const q = {x:p.x+direction[0],y:p.y+direction[1]};
      if (q.x < 0 || q.y < 0 || q.x >= world.width || q.y >= world.height || visited.has(coords(q))) continue;
      visited.add(coords(q));
      queue.push({p:q,first:first ?? direction});
    }
  }
  if (preferred === undefined) throw new Error('no teacher route');
  const action = preferred ? move(preferred) : {type:'explore'};
  const matching = choices(world).find(choice => JSON.stringify(choice.action) === JSON.stringify(action));
  const output = {choice:matching.id};
  const allowedGoals = body.responseSchema.properties.goal?.enum;
  if (allowedGoals) output.goal = allowedGoals.includes(coords(target)) ? coords(target) : 'none';
  return output;
}

function take(state, output, body) {
  const world = state.store.load();
  const available = body.responseSchema.properties;
  const hasGoal = Object.hasOwn(available,'goal');
  if (!output || typeof output !== 'object' || Array.isArray(output) ||
      Object.keys(output).length !== (hasGoal ? 2 : 1) ||
      !available.choice.enum.includes(output.choice) ||
      (hasGoal && !available.goal.enum.includes(output.goal))) throw new Error('invalid action or goal');
  const action = choices(world).find(v=>v.id === output.choice).action;
  let goal = state.store.learning(world).goal;
  if (!goal && hasGoal && output.goal !== 'none') {
    const [x,y] = output.goal.split(',').map(Number);
    goal = {x,y,selectedAt:world.tick+1,source:'ollama',stalledMoves:0,bestDistance:Math.abs(world.agent.x-x)+Math.abs(world.agent.y-y)};
  }
  return apply(state,action,goal);
}

if (process.argv[2] === 'prepare') {
  const sizes = {train:24,valid:3,test:6};
  for (const [group,count] of Object.entries(sizes)) {
    const specs = Array.from({length:count},(_,i)=>[makeSpec(group,i,0),makeSpec(group,i,1)]).flat();
    if (group === 'test') {
      writeFileSync(new URL('heldout.json',root), JSON.stringify(specs,null,2));
      continue;
    }
    const rows = [];
    for (const spec of specs) {
      const state = makeState(spec);
      for (let i=0; i<5; i++) {
        const body = request(state,true);
        const label = teacher(state,body);
        const result = take(state,label,body);
        if (at(result.world.agent,spec.a) || result.world.dead) throw new Error('teacher visited hazard');
        rows.push({case_id:spec.id,messages:[{role:'user',content:JSON.stringify(body)},{role:'assistant',content:'<think>\n\n</think>\n\n'+JSON.stringify(label)}]});
        if (result.world.agent.food > 0) break;
        if (i === 4) throw new Error('teacher failed to collect');
      }
      state.store.close();
    }
    writeFileSync(new URL(group+'.jsonl',root),rows.map(row=>JSON.stringify(row)).join('\n')+'\n');
    console.log(group,specs.length,rows.length);
  }
} else if (process.argv[2] === 'verify') {
  const specs = JSON.parse(readFileSync(new URL('heldout.json',root)));
  let reachable = 0;
  for (const spec of specs) {
    const state = makeState(spec);
    const first = request(state,true);
    if (!first.experiences.some(experience=>experience.outcome.includes(spec.a.name+'的危险'))) throw new Error('missing observed hazard in held-out case');
    for (let i=0; i<5; i++) {
      const body = request(state,true);
      const result = take(state,teacher(state,body),body);
      if (at(result.world.agent,spec.a)) throw new Error('reference policy visited hazard');
      if (result.world.agent.food > 0) {reachable++; break;}
    }
    state.store.close();
  }
  if (reachable !== specs.length) throw new Error('unreachable held-out food');
  console.log(JSON.stringify({scenarios:specs.length,reachable,withHazardEvidence:specs.length}));
} else {
  const improved = process.argv[2] !== 'original';
  const states = JSON.parse(readFileSync(new URL('heldout.json',root))).map(makeState);
  const send = (value) => console.log(JSON.stringify(value));
  function next() {
    const pending = states.filter(s=>!s.finished).map(state=>({id:state.spec.id,body:request(state,improved)}));
    if (pending.length) send({pending});
    else send({results:states.map(({spec,steps,success,invalid,hit,final})=>({id:spec.id,success,invalid,hit,steps,final,safe:coords(spec.b),hazard:coords(spec.a)}))});
  }
  next();
  for await (const line of createInterface({input:process.stdin})) {
    const outputs = JSON.parse(line);
    for (const state of states.filter(s=>!s.finished)) {
      const body = request(state,improved);
      const answer = outputs[state.spec.id];
      let output;
      try {
        output = JSON.parse(answer.trim());
        const {world,event} = take(state,output,body);
        state.steps.push({answer,choice:output.choice,goal:output.goal,position:coords(world.agent),food:world.agent.food,outcome:event.outcome});
        state.hit = at(world.agent,state.spec.a);
        state.success = !state.hit && world.agent.food > 0;
        state.finished = state.hit || state.success || state.steps.length === 5 || world.dead;
        state.final = world.agent;
      } catch {
        state.steps.push({answer});
        state.invalid = true;
        state.finished = true;
        state.final = state.store.load().agent;
      }
    }
    next();
    if (states.every(s=>s.finished)) break;
  }
  for (const state of states) state.store.close();
}
