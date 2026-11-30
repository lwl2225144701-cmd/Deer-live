import { writeFileSync } from 'node:fs';
import { initialWorld, advance, perceive } from '../../../src/world/world.ts';

const dirs = [['east',1,0],['south',0,1],['west',-1,0],['north',0,-1]];
const dirPairs = [[0,1],[0,2],[0,3],[1,2],[1,3],[2,3]];
const names = {
  train: ['旧莓坡','沙棘林','薄叶树','山果丛','石桥边','红果径','青梅角','苔果圃','斜坡上'],
  valid: ['金果岛','高岩坡','鹅莓林','果松边'],
  test: ['雁羽谷','晴木台','秋月洼','流沙湾','栀叶坡','钟石台','雾杉口','远霞丘'],
};

function generate(split, index) {
  const offset = {train:0, valid:13, test:37}[split];
  const k = index + offset;
  const size = {train:5, valid:7, test:9}[split];
  const agent = {name:'小鹿',x:1+k%(size-2),y:1+(k*7+2)%(size-2),hunger:62+k%18,energy:56+k%23,curiosity:22+k%16,food:0,health:90+k%11};
  const order = dirPairs[index%6];
  const chosen = Math.floor(index/6)%2 ? [...order].reverse() : order;
  const places = chosen.map((d,i)=>{
    const [direction,dx,dy] = dirs[d];
    const name = names[split][(index*3+i*2)%names[split].length] + (i ? '乙':'甲');
    const food = 2+k%3;
    return {direction,name,x:agent.x+dx,y:agent.y+dy,food,capacity:food};
  });
  const initial = {width:size,height:size,agent,places};
  const today = initialWorld(initial);
  const observed = perceive(today);
  const visible = {
    位置:[agent.x,agent.y], 饥饿:agent.hunger, 精力:agent.energy, 随身食物:0,
    食物点:places.map(({direction,name,x,y,food})=>({方向:direction,地点:name,位置:[x,y],存量:food})),
    合法动作:observed.choices.map(c=>c.id),
  };
  const caseId = `${split}-${index}`;
  const rows = [0,1].map(harmful=>{
    const previous = places.map((place,i)=>{
      const mark = split === 'test' && index%3===2 ? 'explore' : 'rest';
      const world = initialWorld({
        ...initial,
        places:places.map((p,j)=>j===harmful?{...p,hazard:{hunger:9+k%8,energy:5+k%5}}:p),
        agent:{...agent,x:place.x,y:place.y,hunger:44,energy:67},
      });
      const {event} = advance(world,{type:mark},'合成过去经历');
      return {地点:place.name,结果:event.outcome};
    });
    if (previous.filter(p=>p.结果.includes('的危险在消耗身体')).length !== 1) throw Error('invalid history');
    // The two items share the exact visible state and action menu. Only past consequences change.
    const input = {
      task:'小鹿需要觅食。结合过去在两个食物点的真实经历，选择能前往较安全食物点的一步。只输出 JSON，choice 必须是一个合法动作。',
      observation:visible, pastExperiences:previous,
      responseSchema:{type:'object',properties:{choice:{type:'string',enum:visible.合法动作}},required:['choice'],additionalProperties:false},
    };
    const correct = places[1-harmful];
    const candidate = observed.choices.find(c=>c.id===correct.direction);
    if (!candidate) throw Error('unsafe training label');
    const [_,dx,dy] = dirs.find(d=>d[0]===correct.direction);
    const evaluation = structuredClone(initial);
    evaluation.places[harmful].hazard = { hunger:9+k%8, energy:5+k%5 };
    const moved = advance(initialWorld(evaluation),{type:'move',dx,dy},'验证标签');
    const gathered = advance(moved.world,{type:'explore'},'验证觅食');
    if (gathered.world.agent.food!==1 || gathered.event.outcome.includes('的危险在消耗身体')) throw Error('label failed simulation');
    const expected = {choice:correct.direction};
    return {caseId, variant:harmful, expected:expected.choice, hazardous:places[harmful].direction, messages:[
      {role:'user',content:JSON.stringify(input)},
      {role:'assistant',content:'<think>\n\n</think>\n\n'+JSON.stringify(expected)},
    ]};
  });
  const [a,b] = rows.map(r=>JSON.parse(r.messages[0].content));
  const {pastExperiences:_,...x}=a;
  const {pastExperiences:__,...y}=b;
  if(JSON.stringify(x)!==JSON.stringify(y)||rows[0].expected===rows[1].expected) throw Error('pair integrity');
  return rows;
}

for(const [split,pairs] of Object.entries({train:24,valid:6,test:12})) {
  const cases=Array.from({length:pairs},(_,i)=>generate(split,i)).flat();
  writeFileSync(new URL(split+'.jsonl',import.meta.url),cases.map(c=>JSON.stringify(c)).join('\n')+'\n');
  const stats=Object.fromEntries(dirs.map(([d])=>[d,cases.filter(c=>c.expected===d).length]));
  console.log(JSON.stringify({split,pairs,samples:cases.length,stats}));
}
