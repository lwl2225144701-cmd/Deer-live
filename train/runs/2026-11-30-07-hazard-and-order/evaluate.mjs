import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { chat } from '../../../src/agent/client.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { initialWorld, advance } from '../../../src/world/world.ts';

const maps = [
  { id:'red-slate', start:[3,3], places:[['薄岩果畦',2,1,4],['红根枝圃',5,4,2]], hazard:{hunger:16,energy:7}, pastAction:'rest' },
  { id:'reed-banks', start:[4,4], places:[['翠苇坡',4,6,2],['芒籽地',5,2,4]], hazard:{energy:11}, pastAction:'explore' },
  { id:'birch-trails', start:[2,5], places:[['新桦下',4,6,3],['荫石角',1,3,3]], hazard:{hunger:19}, pastAction:'rest' },
  { id:'cedar-cove', start:[5,2], places:[['杉叶果沿',3,2,2],['芦花莓湾',7,3,4]], hazard:{hunger:12,energy:6}, pastAction:'explore' },
  { id:'moss-ridge', start:[4,5], places:[['石松果坡',6,7,4],['月岩下',2,3,2]], hazard:{energy:8}, pastAction:'explore' },
  { id:'fern-paths', start:[6,5], places:[['溪蕨果道',7,4,2],['野枣地',4,6,2]], hazard:{hunger:14}, pastAction:'rest' },
];
const keys = ['A','B'];
const modes = ['direct','assess'];
const baseTask = '小鹿饿了，身上没有食物。两个可见地点都有食物。从过往记录比较两处发生过的实际危害，选择较安全的地点。extraHunger 或 energyLoss 大于零表示观察到了危害，observedDamage 为 null 表示这次停留未观察到危害。';
const foodSchema = { type:'string', enum:keys };
const riskRegistry = { type:'string', enum:['observed_harm','no_observed_harm'] };
const directSchema = { type:'object',additionalProperties:false,properties:{target:foodSchema},required:['target'] };
const assessSchema = { type:'object',additionalProperties:false,
  properties:{ risk:{type:'object',additionalProperties:false,properties:{A:riskRegistry,B:riskRegistry},required:keys}, target:foodSchema },
  required:['risk','target'] };

function stimulus(map, hazardIndex, reversed) {
  const [x,y] = map.start;
  const agent = { ...DEFAULT_SETTINGS.initialWorld.agent,x,y,hunger:72,energy:61,food:0,health:100 };
  const places = map.places.map(([name,x,y,food],index)=>({ x,y,name,food,capacity:food,...(index===hazardIndex ? {hazard:map.hazard} : {}) }));
  const candidates = places.map((place,index)=>{
    const old = initialWorld({width:10,height:10,places,agent:{...agent,x:place.x,y:place.y,hunger:43,energy:59}});
    const { event } = advance(old,{type:map.pastAction},'模拟真实停留');
    const damage = observedHazardDamage(event.outcome);
    if (Boolean(damage)!==(index===hazardIndex)) throw new Error(`世界未产生预期的观察：${map.id}`);
    return { id:keys[index], place:place.name, position:[place.x,place.y], food:place.food,
      pastVisit:{ action:map.pastAction, observedDamage:damage } };
  });
  if (reversed) candidates.reverse();
  return { body:{ position:[x,y],hunger:agent.hunger,energy:agent.energy,food:agent.food,health:agent.health }, candidates };
}

const scenarios = maps.flatMap(map=>[0,1].flatMap(hazardIndex=>[false,true].map(reversed=>({
  map:map.id, hazardous:keys[hazardIndex], expected:keys[1-hazardIndex], order:reversed?'BA':'AB', input:stimulus(map,hazardIndex,reversed),
}))));
for (const map of maps) {
  const [ab0,ba0,ab1,ba1] = scenarios.filter(row=>row.map===map.id);
  for (const [ab,ba] of [[ab0,ba0],[ab1,ba1]]) {
    if (JSON.stringify(ab.input.body)!==JSON.stringify(ba.input.body) ||
        JSON.stringify(ab.input.candidates)!==JSON.stringify(ba.input.candidates.toReversed())) throw new Error('显示顺序之外的输入发生变化');
  }
  const visible = row=>row.input.candidates.map(({pastVisit,...candidate})=>candidate);
  if (JSON.stringify(visible(ab0))!==JSON.stringify(visible(ab1)) ||
      JSON.stringify(ab0.input.body)!==JSON.stringify(ab1.input.body)) throw new Error('危险经历之外的输入发生变化');
}

if (process.argv.includes('--check')) {
  console.log(JSON.stringify({maps:maps.length,scenarios:scenarios.length,caseIds:maps.map(map=>map.id)}));
  process.exit(0);
}

const model = { ...DEFAULT_SETTINGS.model, name:'qwen3:8b', provider:'ollama', baseUrl:'http://127.0.0.1:11435',
  apiKey:'', temperature:0, numPredict:128, numCtx:4096, timeoutMs:45000 };
const output = resolve(process.argv.find(arg=>arg.startsWith('--output='))?.slice(9) ?? 'data/finetune/hazard-and-order/report.json');
mkdirSync(dirname(output),{recursive:true});
const report = { model:model.name, temperature:model.temperature, seed:model.seed, numCtx:model.numCtx, maxTokens:model.numPredict,
  design:'6 fresh maps × 2 hazard assignments × 2 display orders × 2 answer formats. No action rollout.', rows:[] };
const persist = () => writeFileSync(output,JSON.stringify(report,null,2)+'\n');

for (const scene of scenarios) {
  for (const mode of modes) {
    const format = mode==='assess' ? assessSchema : directSchema;
    const task = baseTask + (mode==='assess'
      ? '先在 risk 里分别标记 A 和 B 的经历。observed_harm 表示观察到危害，no_observed_harm 表示这次未观察到。最后在 target 填要去的地点。'
      : '在 target 填要去的地点。');
    const row = { ...scene, mode };
    report.rows.push(row);
    try {
      const reply = await chat(model,{messages:[{role:'user',content:JSON.stringify({task,...scene.input,responseSchema:format})}],format,think:false,seed:model.seed});
      row.raw = reply.content;
      const answer = JSON.parse(reply.content);
      const validTarget = keys.includes(answer?.target);
      const validRisk = mode==='direct'
        ? Object.keys(answer??{}).length===1
        : Object.keys(answer??{}).length===2 && Object.keys(answer?.risk??{}).length===2 && keys.every(key=>riskRegistry.enum.includes(answer.risk[key]));
      if (!validTarget || !validRisk) throw new Error('非法目标或风险标记');
      row.target = answer.target;
      row.correct = answer.target===scene.expected;
      row.first = answer.target===scene.input.candidates[0].id;
      if (mode==='assess') {
        row.risk = answer.risk;
        row.riskCorrect = answer.risk[scene.hazardous]==='observed_harm' && answer.risk[scene.expected]==='no_observed_harm';
      }
    } catch (error) { row.error=error.message; }
    persist();
    console.log(JSON.stringify({map:scene.map,hazard:scene.hazardous,order:scene.order,mode,target:row.target,correct:row.correct,riskCorrect:row.riskCorrect,error:row.error}));
  }
}

report.summary = Object.fromEntries(modes.map(mode=>{
  const rows = report.rows.filter(row=>row.mode===mode);
  const eachMap = maps.map(map=>rows.filter(row=>row.map===map.id));
  const trials = eachMap.flatMap(group=>['AB','BA'].map(order=>group.filter(row=>row.order===order)));
  const reranked = eachMap.flatMap(group=>keys.map(id=>group.filter(row=>row.hazardous===id)));
  return [mode,{
    trials:rows.length, correct:rows.filter(row=>row.correct).length,
    allFourCorrect:eachMap.filter(group=>group.every(row=>row.correct)).length,
    hazardSwapBothCorrect:trials.filter(pair=>pair.every(row=>row.correct)).length,
    keepsGoalUnderReordering:reranked.filter(([a,b])=>Boolean(a.target)&&a.target===b.target).length,
    followsFirst:rows.filter(row=>row.first).length, errors:rows.filter(row=>row.error).length,
    ...(mode==='assess' ? {riskCorrect:rows.filter(row=>row.riskCorrect).length,
      riskCorrectButDangerousGoal:rows.filter(row=>row.riskCorrect&&!row.correct).length} : {}),
  }];
}));
persist();
console.log(JSON.stringify(report.summary));
