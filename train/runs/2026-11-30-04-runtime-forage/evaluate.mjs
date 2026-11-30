import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { tick } from '../../../src/app/runtime.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { forageOptions } from '../../../src/experience/forage.ts';
import { ExperienceStore } from '../../../src/experience/store.ts';
import { Store } from '../../../src/storage/store.ts';
import { advance, initialWorld } from '../../../src/world/world.ts';
import { adaptForageRequest } from '../../forage-request-experiment.mjs';

const onlyCheck = process.argv.includes('--check');
const focused = process.argv.includes('--focused');
const modes = process.argv.includes('--joint-comparison') ? ['compact', 'joint'] :
  process.argv.includes('--staged-comparison') ? ['linked', 'staged'] :
  focused || process.argv.includes('--linked-only') ? ['linked'] : ['baseline', 'linked'];
const output = resolve(process.argv.find(arg => arg.startsWith('--output='))?.slice(9) ?? 'data/finetune/runtime-forage');
const layoutPath = process.argv.find(arg => arg.startsWith('--layouts='))?.slice(10);
const endpoint = 'http://127.0.0.1:11435';
const settings = structuredClone(DEFAULT_SETTINGS);
settings.model = { ...settings.model, provider: 'ollama', name: 'qwen3:8b', baseUrl: endpoint, apiKey: '', numCtx: 4096, numPredict: 128, timeoutMs: 45000, temperature: 0 };
settings.thinking.enabled = false;
settings.motivation.enabled = false;

const start = { x: 2, y: 2 };
const layouts = [
  { id: 'single-move', places: [{ x: 1,y: 2,name: '石桥莓坡' }, { x: 3,y: 2,name: '松针果丛' }] },
  { id: 'diagonal', places: [{ x: 1,y: 3,name: '静溪果树' }, { x: 3,y: 1,name: '岩叶莓林' }] },
];
const cases = (layoutPath ? JSON.parse(readFileSync(layoutPath,'utf8')) : layouts)
  .flatMap(layout => [0, 1].map(danger => ({ start, width:5, height:5, initialHunger:25, initialEnergy:92,
    visionRadius:settings.life.visionRadius, ...layout, danger, id: `${layout.id}-${danger}` })));
const same = (a, b) => a.x === b.x && a.y === b.y;
const distance = (a, b) => Math.abs(a.x-b.x) + Math.abs(a.y-b.y);
const position = ({ x, y }) => ({ x, y });
const move = (dx, dy) => ({ type: 'move', dx, dy });

function pathTo(from, to) {
  const path = [];
  for (let x=from.x; x!==to.x; x+=Math.sign(to.x-x)) path.push(move(Math.sign(to.x-x), 0));
  for (let y=from.y; y!==to.y; y+=Math.sign(to.y-y)) path.push(move(0, Math.sign(to.y-y)));
  return path;
}

function prepare(test, store) {
  const { start, width, height, initialHunger, initialEnergy } = test;
  const life = { ...settings.life, visionRadius:test.visionRadius };
  let world = store.initialize(initialWorld({ width, height,
    agent: { ...settings.initialWorld.agent, ...start, hunger: initialHunger, energy: initialEnergy, food: 0 },
    places: test.places.map((place, i) => ({ ...place, food: i === 0 ? 4 : 2, capacity: i === 0 ? 4 : 2,
      ...(i === test.danger ? { hazard: { hunger: 18, energy: 9 } } : {}) })),
  }));
  const experience = new ExperienceStore();
  const apply = action => {
    const result = advance(world, action, '固定历史动作', life);
    store.save(result.world, result.event);
    experience.record(eventFactInput(world, result.event));
    world = result.world;
  };
  for (const [index, place] of test.places.entries()) {
    for (const action of pathTo(start, place)) apply(action);
    if (index === test.danger) apply({ type: 'rest' });
    for (const action of pathTo(place, start)) apply(action);
  }
  const routes = forageOptions(world, life, () => store.visibleHazardObservations(world,life.visionRadius));
  const target = test.places[1 - test.danger];
  const safe = routes.find(route => route.place === target.name);
  if (!same(world.agent, start) || routes.filter(route => route.observedDamage).length !== 1 || !safe || safe.observedDamage) {
    throw new Error(`初始场景或危险经历无效：${test.id}`);
  }
  return { world, target, experience, life };
}

for (const test of cases) {
  const store = new Store(':memory:');
  try {
    const { world, target, life } = prepare(test, store);
    let checked = world;
    for (const action of [...pathTo(test.start,target), { type:'explore' }]) checked = advance(checked,action,'验证可达性',life).world;
    if (checked.agent.food < 1 || checked.tick - world.tick > 5) throw new Error(`安全食物不可达：${test.id}`);
  } finally { store.close(); }
}
if (onlyCheck) {
  console.log(JSON.stringify({ cases: cases.map(test => test.id), reachable: cases.length }));
  process.exit(0);
}

mkdirSync(output, { recursive: true });
const scratch = mkdtempSync(join(tmpdir(), 'deerlive-forage-eval-'));
const report = { model: settings.model.name, settings: { numCtx:settings.model.numCtx, temperature:settings.model.temperature, seed:settings.model.seed, strict:true },
  design: `${cases.length} matched starts, up to 5 formal model ticks per arm. Stop on collection, entering observed hazard, or an error.`, modes, results: [] };
const persist = () => writeFileSync(join(output,'report.json'),JSON.stringify(report,null,2)+'\n');

async function run(test, mode) {
  const store = new Store(join(scratch, `${test.id}-${mode}.sqlite`));
  const branchSettings = structuredClone(settings);
  branchSettings.memory.experience.path = join(scratch, `${test.id}-${mode}-experience.json`);
  const requests = [];
  const steps = [];
  try {
    const { world, target, experience, life } = prepare(test,store);
    branchSettings.life = life;
    const hazard = test.places[test.danger];
    const model = new ModelBrain({ modelConfig:branchSettings.model, life:branchSettings.life, character:branchSettings.character, separateForageGoal:mode === 'staged',
      fetcher: async (url, init) => {
        if (url !== `${endpoint}/api/chat`) throw new Error('评估只允许本机 Ollama');
        const body = JSON.parse(init.body);
        const input = JSON.parse(body.messages[0].content);
        if (focused && input.forage?.length) {
          input.task = '你现在饥饿且没有随身食物。当前优先觅食。觅食时从 forage 选一个有食物的目的地。比较目的地和第一步的 observedDamage，优先考虑未观察到危害的路线。未观察到危害只代表过去没有这类记录。选定目的地后，从同一条目的 firstActions 选 choice，到了食物点才 explore 采集。若要输出 goal，填食物点的 goal 坐标，沿途的格子只是下一步。已有目标时参考 learning.goal，观察到危险时可改走别的合法动作。只输出符合 responseSchema 的动作 JSON。';
          delete input.forageGuide;
          delete input.learningGuide;
          body.messages[0].content = JSON.stringify(input);
          init = { ...init, body: JSON.stringify(body) };
        }
        const adapted = adaptForageRequest(body,input,mode);
        const request = { tick:input.observation?.tick ?? store.load().tick, forage:input.forage,
          observedHazardInRawExperience: input.experiences?.some(e=>e.outcome.includes('的危险在消耗身体')) ?? false };
        if (mode === 'staged') {
          request.stage = Array.isArray(input.candidates) ? 'destination' : input.target ? 'action-for-target' : 'standard';
          request.candidates = input.candidates;
          request.target = input.target;
        }
        if (adapted.body !== body) {
          request.experimentalInput = JSON.parse(adapted.body.messages[0].content);
          init = { ...init, body:JSON.stringify(adapted.body) };
        }
        requests.push(request);
        const response = await fetch(url,init);
        if (mode === 'staged' && response.ok) {
          const reply = await response.clone().json().catch(() => null);
          request.rawOption = reply?.message?.content;
        }
        if (!adapted.mapReply || !response.ok) return response;
        const reply = await response.json();
        request.rawOption = reply.message?.content;
        return new Response(JSON.stringify(adapted.mapReply(reply)), { status:response.status });
      },
    });
    const brain = mode !== 'baseline' ? model : { model:model.model, decide(...args) { return model.decide(...args.slice(0,8)); } };
    try {
      for (let i=0; i<5; i++) {
        const result = await tick(store,{ brain, settings:branchSettings, experience, strict:true });
        const { event, world: after } = result;
        steps.push({ tick:event.tick, action:event.action, at:position(after.agent), food:after.agent.food,
          health:after.agent.health, goal:event.learning?.goalAfter, goalBeforeAction:event.learning?.goalBeforeAction,
          outcome:event.outcome, latencyMs:event.cognition?.latencyMs });
        if (same(after.agent,hazard)) return { case:test.id, mode, status:'hazard', start:world.agent, target, hazard, steps, requests };
        if (after.agent.food>0) return { case:test.id, mode, status:'collected', start:world.agent, target, hazard, steps, requests };
      }
      return { case:test.id, mode, status:'step-limit', start:world.agent, target, hazard, steps, requests };
    } catch (error) {
      return { case:test.id, mode, status:'inference-error', error:error.message, start:world.agent, target, hazard, steps, requests };
    }
  } finally { store.close(); }
}

function measure(result) {
  const { start, target, steps } = result;
  const [first] = steps;
  const firstTowardSafe = Boolean(first && distance(first.at,target) < distance(start,target));
  const firstGoalSafe = Boolean(first?.goalBeforeAction && same(first.goalBeforeAction,target));
  const keepsSafeGoal = firstGoalSafe && steps.every(step=>step.goalBeforeAction && same(step.goalBeforeAction,target));
  const directRoute = result.status==='collected' && firstTowardSafe && steps.every((step,i) => {
    const before = i ? steps[i-1].at : start;
    return step.action.type==='move' ? distance(step.at,target) < distance(before,target)
      : step.action.type==='explore' && same(step.at,target);
  });
  return { firstTowardSafe, firstGoalSafe, keepsSafeGoal, directRoute };
}

for (const test of cases) {
  for (const mode of modes) {
    const result = await run(test,mode);
    result.progress = measure(result);
    report.results.push(result);
    persist();
    console.log(JSON.stringify({ case:test.id, mode, status:result.status, steps:result.steps.length, progress:result.progress, error:result.error }));
  }
}

report.summary = Object.fromEntries(modes.map(mode => [mode,Object.fromEntries(['collected','hazard','step-limit','inference-error'].map(status => [status,report.results.filter(result=>result.mode===mode&&result.status===status).length]))]));
report.goalSummary = Object.fromEntries(modes.map(mode=>[mode,Object.fromEntries(['firstTowardSafe','firstGoalSafe','keepsSafeGoal','directRoute'].map(metric=>[metric,report.results.filter(result=>result.mode===mode&&result.progress[metric]).length]))]));
if (modes.includes('staged')) {
  report.pairedCollection = Object.fromEntries(modes.map(mode => [mode, cases.filter(test => test.danger === 0)
    .filter(test => [test.id, test.id.replace(/-0$/, '-1')].every(id =>
      report.results.some(row => row.case === id && row.mode === mode && row.status === 'collected'))).length]));
}
persist();
console.log(JSON.stringify({ summary:report.summary, report:join(output,'report.json') }));
