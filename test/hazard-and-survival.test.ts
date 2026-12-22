import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  choices,
  describeBodyState,
  initialWorld,
  reachableKnownPlaceNames,
  SATIATED_HUNGER_BELOW,
  SEVERE_HUNGER_HEALTH_LOSS,
  STARVATION_HEALTH_LOSS,
  STARVATION_WARN_AT,
  type World,
} from '../src/world/world.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/config/settings.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { CalibrationStore } from '../src/calibration/store.ts';
import { auditDesire } from '../src/calibration/desire-audit.ts';
import { eventFactInput } from '../src/experience/facts.ts';
import { ModelBrain } from '../src/agent/brain.ts';
import { injuryEvidenceText, stagePrompt } from '../src/agent/navigation.ts';
import { tick } from '../src/app/runtime.ts';
import { WorldController } from '../src/web/controller.ts';
import { webLaunch } from '../src/web/launch.ts';

function bogWorld(x = 3, y = 1): World {
  const w = initialWorld({
    width: 10,
    height: 6,
    places: [
      { x: 1, y: 1, name: '橡树小屋', food: 0, capacity: 0 },
      { x: 4, y: 1, name: '泥沼黑莓丛', food: 2, capacity: 3, hazard: { energy: 7, hunger: 2 } },
      { x: 5, y: 1, name: '上游溪流', food: 0, capacity: 0 },
      { x: 2, y: 3, name: '安全野莓丛', food: 2, capacity: 2 },
    ],
    agent: { name: '小鹿', x, y, hunger: 30, energy: 70, curiosity: 20, food: 0, health: 80 },
  });
  w.environment = { daylight: 'day', season: 'spring', weather: 'clear', cottageLampOn: false, manualOverride: true };
  w.predators = [];
  return w;
}

test('泥沼即时结算与进食结算解耦：踏入即损精力、原地进食不吞泥沼饥饿也不回血、迈出安全脱困', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 };
  const start = bogWorld(3, 1);

  // 1) 从草地踏入泥沼 (4,1)：当步立即触发泥沼损耗并写入结构化坐标
  const entered = advance(start, { type: 'move', dx: 1, dy: 0 }, '进入泥沼', life);
  assert.deepEqual(entered.event.effects?.hazard, {
    place: '泥沼黑莓丛',
    x: 4,
    y: 1,
    extraHunger: 2,
    energyLoss: 7,
  });
  assert.equal(entered.world.agent.energy, 70 - life.moveEnergyCost - 7);
  assert.equal(entered.world.agent.hunger, 30 + 2 + life.hungerPerTick);

  // 2) 在泥沼中就地进食：eatHungerRelief 严格按进食前饥饿计算，不白嫖吞掉泥沼 +2 饥饿，且绝不触发 +1 回血
  const beforeEat = entered.world;
  const h0 = beforeEat.agent.hunger;
  const expectedRelief = Math.min(h0, life.eatHungerRelief);
  const ate = advance(beforeEat, { type: 'eat' }, '泥沼吃果', life);
  assert.equal(ate.event.effects?.meal?.hungerRelief, expectedRelief);
  assert.equal(ate.world.agent.hunger, h0 - expectedRelief + 2 + life.hungerPerTick);
  assert.equal(ate.world.agent.health, 80, '在泥沼中进食不得触发自然回血 +1');
  assert.equal(ate.event.effects?.hazard?.energyLoss, 7);

  // 3) 迈回安全草地 (3,1)：安全脱困，不再遭受离场二次泥沼罚伤
  const escaped = advance(ate.world, { type: 'move', dx: -1, dy: 0 }, '走出泥沼', life);
  assert.equal(escaped.event.effects?.hazard, undefined);
  assert.equal(escaped.world.agent.x, 3);
  assert.equal(escaped.world.agent.energy, ate.world.agent.energy - life.moveEnergyCost);
});

test('疾奔跨越泥沼中点时同样按途经危害格坐标结算，无法凭疾奔白嫖跨坑', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 };
  const w = initialWorld({
    width: 10,
    height: 6,
    places: [
      { x: 1, y: 1, name: '橡树小屋', food: 0, capacity: 0 },
      { x: 4, y: 1, name: '泥沼黑莓丛', food: 1, capacity: 2, hazard: { energy: 7, hunger: 2 } },
    ],
    agent: { name: '小鹿', x: 3, y: 1, hunger: 25, energy: 60, curiosity: 10, food: 0, health: 20 },
  });
  w.predators = [];
  const res = advance(w, { type: 'sprint', dx: 1, dy: 0 }, '疾奔跨过泥沼', life);
  assert.equal(res.world.agent.x, 5);
  assert.equal(res.event.effects?.hazard?.place, '泥沼黑莓丛');
  assert.equal(res.event.effects?.hazard?.x, 4);
  assert.equal(res.event.effects?.hazard?.y, 1);
});

test('吃饱自由探索与自动巡航全链路接入亲历危害记忆：不泄露未知险地、不免思考自动踩坑', async () => {
  const settings: Settings = structuredClone(DEFAULT_SETTINGS);
  settings.life = { ...settings.life, maxCarryFood: 0, predators: 0, visionRadius: 3 };
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;

  const store = new Store(':memory:');
  const experience = new ExperienceStore();
  try {
    // 地图里同时有“未踩过的未知险地 (4,3)”与“亲历过的泥沼 (4,1)”
    const seed = bogWorld(3, 1);
    seed.places.push({ x: 4, y: 3, name: '阴湿蘑菇圈', food: 2, capacity: 2, hazard: { energy: 6, health: 6 } });
    store.initialize(seed);

    // 第 1 步踏入泥沼 (4,1)，第 2 步退回 (3,1)
    let w = store.load()!;
    const s1 = advance(w, { type: 'move', dx: 1, dy: 0 }, '试探进入', settings.life);
    store.save(s1.world, s1.event);
    experience.record(eventFactInput(w, s1.event, settings.life));
    w = s1.world;
    const s2 = advance(w, { type: 'move', dx: -1, dy: 0 }, '退回草地', settings.life);
    store.save(s2.world, s2.event);
    experience.record(eventFactInput(w, s2.event, settings.life));

    // 确认存档危害索引准确挂在 (4,1) 而不是出发格 (3,1)
    const known = store.knownHazardObservations();
    assert.equal(known.has('4,1'), true);
    assert.equal(known.has('3,1'), false);
    assert.equal(known.has('4,3'), false, '未踩过的险地绝不提前暴露');

    // 在吃饱状态（hunger < hungryAt）触发 generalDecision：
    // 必须向模型展示 (4,1) 的 observedDamage（nearby / choices / goalCandidates），同时绝不泄露 (4,3)
    const capturedPayloads: any[] = [];
    const brain = new ModelBrain({
      model: 'mock',
      life: settings.life,
      cruiseSteps: 4,
      fetcher: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        const payload = JSON.parse(body.messages[body.messages.length - 1].content);
        capturedPayloads.push(payload);
        // 故意先定目标为 (4,1)，第一步留在 (2,1) 方便下一步测巡航拦截
        if (capturedPayloads.length === 1) {
          return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"west","goal":"4,1"}' } }));
        }
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"south"}' } }));
      },
    });

    const t3 = await tick(store, { brain, settings, experience, strict: true });
    assert.equal(t3.event.cognition?.source, 'ollama');
    assert.equal(capturedPayloads.length, 1);
    const p = capturedPayloads[0];
    const bogCell = p.observation.nearby.find((c: any) => c.x === 4 && c.y === 1);
    const unknownCell = p.observation.nearby.find((c: any) => c.x === 4 && c.y === 3);
    assert.match(bogCell.observedDamage, /精力-7/);
    assert.equal(unknownCell.observedDamage, undefined, '未踩过的阴湿蘑菇圈不得提前标注 observedDamage');
    const eastChoice = p.observation.choices.find((c: any) => c.id === 'east');
    assert.match(eastChoice.label, /曾在此受危害：精力-7/);
    const bogCandidate = p.goalCandidates.find((c: any) => c.id === '4,1');
    assert.match(bogCandidate.observedDamage, /精力-7/);

    // 现在小鹿在 (2,1)，活跃目标为 (4,1)：
    // - T4 从 (2,1)->(3,1) 是安全格，允许巡航（不调用模型）
    // - T5 从 (3,1)->(4,1) 下一步是已知泥沼，巡航必须主动让权唤醒模型！
    const t4 = await tick(store, { brain, settings, experience, strict: true });
    assert.equal(t4.event.cognition?.source, 'rule', '安全途经格应继续自动巡航');
    assert.equal(t4.world.agent.x, 3);
    assert.equal(capturedPayloads.length, 1);

    const t5 = await tick(store, { brain, settings, experience, strict: true });
    assert.equal(t5.event.cognition?.source, 'ollama', '即将踏入已知泥沼时必须中止巡航并唤醒模型自主权衡');
    assert.equal(capturedPayloads.length, 2);
    assert.equal(t5.world.agent.y, 2);
  } finally {
    store.close();
  }
});

test('就地进食饱腹提示、健康危害文案、严重饥饿致死归因与可踏足地点过滤全部一致', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 };
  const satiated = bogWorld(2, 3);
  satiated.agent.hunger = Math.min(8, SATIATED_HUNGER_BELOW - 1);
  const eatChoice = choices(satiated, life).find(c => c.id === 'eat');
  assert.ok(eatChoice && /当前已较饱，进食收益很小/.test(eatChoice.label));
  const ateFull = advance(satiated, { type: 'eat' }, '饱腹吃野莓', life);
  assert.match(ateFull.event.outcome, /原本已较饱，进食收益很小/);

  // stagePrompt 与 injuryEvidenceText 完整透出健康损失与脚下险地证据
  assert.match(injuryEvidenceText('8,7', { tick: 12, extraHunger: 4, energyLoss: 6, healthLoss: 6 }), /健康-6/);
  const stage = JSON.parse(
    stagePrompt(bogWorld(4, 1), life, 'at-food', [], { tick: 4, extraHunger: 2, energyLoss: 7 }).messages[0].content,
  );
  assert.match(stage.underfootHazard, /在 \(4,1\) 亲历危害/);

  // 严重饥饿（>=85）在 bodyState 给出明确掉血警告，并在致死时准确归类为 starvation
  const store = new Store(':memory:');
  try {
    const starving = bogWorld(1, 1);
    starving.agent.hunger = STARVATION_WARN_AT;
    starving.agent.health = SEVERE_HUNGER_HEALTH_LOSS;
    const body = describeBodyState(starving, life);
    assert.equal(body.satiation, 'starving');
    assert.match(body.summary, new RegExp(`-${SEVERE_HUNGER_HEALTH_LOSS}.*-${STARVATION_HEALTH_LOSS}`));

    store.initialize(starving);
    const fatal = advance(starving, { type: 'rest' }, '虚弱休养', life);
    store.save(fatal.world, fatal.event);
    assert.equal(fatal.world.dead, true);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.life = life;
    const controller = new WorldController(store, settings, { async decide() { throw new Error('unused'); } });
    const snap = controller.snapshot();
    assert.equal(snap.gameOverView?.causeKey, 'starvation');
  } finally {
    store.close();
  }

  // reachableKnownPlaceNames 过滤深水（上游溪流），防止生成无法抵达的“到访溪流”心愿
  const w = bogWorld(4, 1);
  const reachable = reachableKnownPlaceNames(w, { ...life, visionRadius: 3 });
  assert.equal(reachable.has('泥沼黑莓丛'), true);
  assert.equal(reachable.has('上游溪流'), false, '深水格不应作为可抵达心愿地点');

  // 思考库去重：“约”字与标点差异不再克隆重复活跃信念；校准与心愿账本识别踏入险地事实
  const exp = new ExperienceStore();
  const f1 = exp.record(eventFactInput(bogWorld(3, 1), advance(bogWorld(3, 1), { type: 'move', dx: 1, dy: 0 }, '踏入泥沼', life).event, life));
  const f2 = exp.record({
    tick: 2,
    action: 'rest',
    situation: { hunger: 30, energy: 20, condition: 'can_move', place: '草地' },
    effect: { hungerDelta: 3, energyDelta: 15, foodDelta: 0, conditionAfter: 'can_move', outcome: '休息并恢复精力' },
  });
  const thinking = new ThinkingStore();
  thinking.syncFactIds([f1.id, f2.id]);
  const b1 = thinking.add({ statement: '精力偏低时休息可恢复15点精力。', basisFactIds: [f2.id], confidence: 0.8 });
  const b2 = thinking.add({ statement: '精力偏低时休息可恢复约15点精力', basisFactIds: [f2.id], confidence: 0.85 });
  assert.equal(b2.id, b1.id);
  assert.equal(thinking.beliefs('active').length, 1);

  const cal = new CalibrationStore();
  thinking.add({ statement: '应避开泥沼黑莓丛', basisFactIds: [f1.id], confidence: 0.85, claim: { kind: 'avoid', place: '泥沼黑莓丛' } });
  cal.update(thinking, exp, 2, { placeNames: ['泥沼黑莓丛'] });
  // 踏入泥沼的事实（situation.place='草地'，但 outcome 含“泥沼黑莓丛的危险”）必须被校准与心愿账本识别
  const f3 = exp.record({
    ...eventFactInput(bogWorld(3, 1), advance(bogWorld(3, 1), { type: 'move', dx: 1, dy: 0 }, '再入泥沼', life).event, life),
    tick: 5,
  });
  cal.update(thinking, exp, 5, { placeNames: ['泥沼黑莓丛'] });
  assert.equal(cal.records()[0].hazardDamageEventsSince, 1);
  assert.equal(cal.records()[0].status, 'violated');
  const desireAudit = auditDesire({
    id: 'd1',
    statement: '去泥沼黑莓丛看看',
    measure: { kind: 'visit', place: '泥沼黑莓丛', target: 2 },
    priority: 60,
    progress: 0,
    status: 'active',
    createdAtTick: 0,
    createdAt: f3.recordedAt,
    updatedAt: f3.recordedAt,
  }, { tick: 5, observations: {}, facts: exp.facts() });
  assert.equal(desireAudit.verdict, 'harmful');
});

test('3D 正式启动默认关闭分步导航接管轨迹；即使开启分步模式，身处险地或视野仅剩险地也完全放权给自由决策', async () => {
  // 1) 正式 3D 森林启动默认 separateGoal=false（完全自主选步），仅当显式传环境变量才开启分步模式
  const defaultLaunch = webLaunch(['--seed=2032'], {}, process.cwd());
  assert.equal(defaultLaunch.settings.forage.separateGoal, false);
  const forcedSeparate = webLaunch(['--seed=2032'], { DEER_LIVE_FORAGE_SEPARATE: '1' }, process.cwd());
  assert.equal(forcedSeparate.settings.forage.separateGoal, true);

  // 2) 即使显式开启 separateForageGoal=true：
  //    (a) 站在已知荆棘险地上低精力且饥饿（复现 seed=2032 T40）-> 必须进入完整 generalDecision，绝不锁进 noGoalPrompt 在荆棘上连歇
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0, visionRadius: 3 };
  const onThorns = initialWorld({
    width: 12,
    height: 9,
    places: [
      { x: 9, y: 6, name: '林间红莓丛', food: 0, capacity: 2, hazard: { energy: 6, hunger: 3, health: 6 } },
      { x: 6, y: 5, name: '泥沼黑莓丛', food: 2, capacity: 2, hazard: { energy: 8, hunger: 4 } },
    ],
    agent: { name: '小鹿', x: 9, y: 6, hunger: 66, energy: 0, curiosity: 40, food: 0, health: 76 },
  });
  const knownDamage = new Map([
    ['9,6', { tick: 39, extraHunger: 3, energyLoss: 6, healthLoss: 6 }],
    ['6,5', { tick: 30, extraHunger: 4, energyLoss: 8 }],
  ]);

  let sawFullChoicesOnThorns = false;
  let thornsPayload: any = null;
  const brain1 = new ModelBrain({
    model: 'mock',
    life,
    separateForageGoal: true,
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const payload = JSON.parse(body.messages[body.messages.length - 1].content);
      thornsPayload = payload;
      if ('observation' in payload && payload.observation.choices.some((c: any) => c.id === 'west')) {
        sawFullChoicesOnThorns = true;
      }
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"west"}' } }));
    },
  });
  const d1 = await brain1.decide(onThorns, [], undefined, [], undefined, [], [], [], [], knownDamage);
  assert.equal(sawFullChoicesOnThorns, true, '站在已知险地上时必须给出完整四向撤离选项，而非锁进无目标导航');
  assert.match(thornsPayload.observation.underfootHazard, /健康-6.*精力-6/, '站在已知险地上必须在 observation.underfootHazard 如实提示脚下危害');
  const restChoiceOnThorns = thornsPayload.observation.choices.find((c: any) => c.id === 'rest');
  const westChoiceOnThorns = thornsPayload.observation.choices.find((c: any) => c.id === 'west');
  assert.match(restChoiceOnThorns.label, /原地停留将再次受脚下险地危害：健康-6、精力-6、饥饿\+3/);
  assert.doesNotMatch(westChoiceOnThorns.label, /原地停留|曾在此受危害/, '离开已知险地到安全邻格的移动不应带险地警告');
  assert.deepEqual(d1.action, { type: 'move', dx: -1, dy: 0 });

  //    (b) 站在安全格 (7,4) 饥饿疲惫，视野内唯一食物点是已知致命荆棘 (9,6)（复现 seed=2032 T55）
  //        -> 必须交回 generalDecision 允许小鹿向东探寻未知安全果丛，绝不逼它在 rest 与回头踩荆棘之间二选一
  const nearOnlyHazard = initialWorld({
    width: 14,
    height: 9,
    places: [
      { x: 9, y: 6, name: '林间红莓丛', food: 1, capacity: 2, hazard: { energy: 6, hunger: 3, health: 6 } },
      { x: 11, y: 2, name: '西缘红莓丛', food: 3, capacity: 3 },
    ],
    agent: { name: '小鹿', x: 7, y: 4, hunger: 93, energy: 16, curiosity: 40, food: 0, health: 30 },
  });
  let sawFullChoicesWhenOnlyHazardVisible = false;
  const brain2 = new ModelBrain({
    model: 'mock',
    life,
    separateForageGoal: true,
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const payload = JSON.parse(body.messages[body.messages.length - 1].content);
      if ('observation' in payload && !('targets' in payload)) {
        sawFullChoicesWhenOnlyHazardVisible = true;
      }
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"east"}' } }));
    },
  });
  const d2 = await brain2.decide(nearOnlyHazard, [], undefined, [], undefined, [], [], [], [], knownDamage);
  assert.equal(sawFullChoicesWhenOnlyHazardVisible, true, '视野内只剩已知险地食物时应放回自由探索，让小鹿自己去找安全区域');
  assert.deepEqual(d2.action, { type: 'move', dx: 1, dy: 0 });
});
