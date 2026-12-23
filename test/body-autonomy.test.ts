import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  applyEnvironmentPatch,
  choices,
  describeBodyState,
  DISTURBED_REST_ENERGY_GAIN,
  EXHAUSTION_EXTRA_HUNGER,
  EXHAUSTION_HEALTH_LOSS,
  initialWorld,
  perceive,
  SAFE_MEAL_ENERGY_GAIN,
  SATIATED_HUNGER_BELOW,
  SNOW_NIGHT_EXTRA_ENERGY_COST,
  SNOW_NIGHT_OUTDOOR_REST_PENALTY,
} from '../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advancePredatorPulse, POUNCE_ENERGY_LOSS } from '../src/world/predators.ts';
import { decisionRequest, compactDecisionRequest, ModelBrain } from '../src/agent/brain.ts';
import { eventHazardDamage, observedHazardDamage } from '../src/calibration/hazard.ts';
import { Store } from '../src/storage/store.ts';
import { WorldController } from '../src/web/controller.ts';

test('精力归零后勉强移动/探索产生真实生理透支且不与危险伤害解析冲突；休息无透支并恢复体力', () => {
  const life = { ...DEFAULT_SETTINGS.life, wildlife: false };
  const base = initialWorld({
    width: 5,
    height: 5,
    places: [
      { x: 2, y: 2, name: '险地荆棘', food: 0, capacity: 0, hazard: { hunger: 4, energy: 3 } },
    ],
    agent: { name: '小鹿', x: 1, y: 2, hunger: 10, energy: 0, curiosity: 10, food: 0, health: 90 },
  });

  // 精力为 0 时仍允许自主踏入险地，同时产生透支与地形危害，且抑制同一步的被动体力回升
  const moved = advance(base, { type: 'move', dx: 1, dy: 0 }, '勉强向前走', life);
  assert.equal(moved.world.agent.x, 2);
  assert.equal(moved.world.agent.health, 90 - EXHAUSTION_HEALTH_LOSS - 2);
  assert.equal(
    moved.world.agent.hunger,
    10 + life.hungerPerTick + EXHAUSTION_EXTRA_HUNGER + 4,
    '同时发生透支与地形危害时两者饥饿代价都生效',
  );
  assert.deepEqual(moved.event.effects?.exhaustion, {
    healthLoss: EXHAUSTION_HEALTH_LOSS,
    extraHunger: EXHAUSTION_EXTRA_HUNGER,
  });
  assert.match(moved.event.outcome, /精力耗尽仍勉强行动，透支身体/);
  // 确保结构化与 legacy 文本末尾正则都能准确解析地形危害，不被 exhaustionNote 截断
  assert.deepEqual(eventHazardDamage(moved.event), { extraHunger: 4, energyLoss: 0, healthLoss: 2 });
  assert.deepEqual(observedHazardDamage(moved.event.outcome), { extraHunger: 4, energyLoss: 0, healthLoss: 2 });

  // 精力为 0 时选择探索同样触发透支，但不阻断动作执行
  const safeBase = initialWorld({
    width: 5,
    height: 5,
    places: [{ x: 1, y: 2, name: '平静林地', food: 1, capacity: 1 }],
    agent: { name: '小鹿', x: 1, y: 2, hunger: 10, energy: 0, curiosity: 10, food: 0, health: 90 },
  });
  const explored = advance(safeBase, { type: 'explore' }, '勉强采果', life);
  assert.equal(explored.world.agent.food, 1);
  assert.equal(explored.world.agent.health, 90 - EXHAUSTION_HEALTH_LOSS);
  assert.deepEqual(explored.event.effects?.exhaustion, {
    healthLoss: EXHAUSTION_HEALTH_LOSS,
    extraHunger: EXHAUSTION_EXTRA_HUNGER,
  });

  // 精力为 0 时选择休息：无透支，恢复精力，且因为安稳休息+不饥饿+精力回到 >0，健康可温和回升 +1
  const rested = advance(safeBase, { type: 'rest' }, '停下来喘口气', life);
  assert.equal(rested.event.effects?.exhaustion, undefined);
  assert.equal(rested.world.agent.energy, life.restEnergyGain);
  assert.equal(rested.world.agent.health, 91);

  // 但在野外受伤后继续赶路（move）不会边走边自动回血！
  const woundedWalk = initialWorld({
    width: 5,
    height: 5,
    places: [],
    agent: { name: '小鹿', x: 1, y: 2, hunger: 10, energy: 60, curiosity: 10, food: 0, health: 80 },
  });
  const walked = advance(woundedWalk, { type: 'move', dx: 1, dy: 0 }, '带伤赶路', life);
  assert.equal(walked.world.agent.health, 80, '带伤赶路不应自动回血');
});

test('饱腹进食给出客观收益反馈，且 choices 与 bodyState 如实标注精力代价与饱腹状态', () => {
  const life = { ...DEFAULT_SETTINGS.life, wildlife: false };
  const veryFull = initialWorld({
    width: 4,
    height: 4,
    places: [],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 0, energy: 0, curiosity: 10, food: 2, health: 100 },
  });
  const body = describeBodyState(veryFull, life);
  assert.equal(body.fatigue, 'exhausted');
  assert.equal(body.satiation, 'full');
  assert.deepEqual(body.exhaustionPenalty, {
    healthLoss: EXHAUSTION_HEALTH_LOSS,
    extraHunger: EXHAUSTION_EXTRA_HUNGER,
  });
  assert.equal(body.actionCosts.eatHungerRelief, 0);

  const list = choices(veryFull, life);
  const eatChoice = list.find(c => c.id === 'eat');
  const eastChoice = list.find(c => c.id === 'east');
  const restChoice = list.find(c => c.id === 'rest');
  assert.ok(eatChoice && /进食收益很小/.test(eatChoice.label));
  assert.ok(eastChoice && /精力已耗尽会透支体力/.test(eastChoice.label));
  assert.ok(restChoice && /当前精力已耗尽/.test(restChoice.label));

  const ateAtZero = advance(veryFull, { type: 'eat' }, '饱着再吃', life);
  assert.match(ateAtZero.event.outcome, /肚子已经很饱，没再减轻饥饿/);

  const mildFull = initialWorld({
    width: 4,
    height: 4,
    places: [],
    agent: { name: '小鹿', x: 1, y: 1, hunger: Math.min(8, SATIATED_HUNGER_BELOW - 1), energy: 50, curiosity: 10, food: 1, health: 100 },
  });
  const ateMild = advance(mildFull, { type: 'eat' }, '微微饱再吃', life);
  assert.match(ateMild.event.outcome, /原本已较饱，仅减轻饥饿/);

  // 确认通用决策请求与精简请求均携带 bodyState
  const req = JSON.parse(decisionRequest(veryFull, [], { life }).messages[1].content);
  const compactReq = JSON.parse(compactDecisionRequest(veryFull, [], { life }).messages[1].content);
  assert.equal(req.bodyState.fatigue, 'exhausted');
  assert.equal(req.bodyState.satiation, 'full');
  assert.equal(compactReq.bodyState.fatigue, 'exhausted');
  assert.equal(compactReq.bodyState.satiation, 'full');
});

test('吃饱且空包、无活跃觅食目标时，分步模式回到自由生活决策并保留模型自主选择权', async () => {
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 4, wildlife: false };
  const world = initialWorld({
    width: 6,
    height: 6,
    places: [{ x: 4, y: 2, name: '野莓丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 4, energy: 0, curiosity: 10, food: 0, health: 100 },
  });
  const seenPayloads: Array<Record<string, unknown>> = [];

  // 验证 1：模型可自主选择 rest（进入的是 generalDecision，而非被迫在休息/选食物点之间二选一）
  const fetcherRest = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    seenPayloads.push(JSON.parse(body.messages[body.messages.length - 1].content));
    return new Response(JSON.stringify({
      done: true,
      done_reason: 'stop',
      message: { content: '{"choice":"rest","goal":"none"}' },
    }));
  }) as typeof fetch;

  const brainRest = new ModelBrain({ life, fetcher: fetcherRest, separateForageGoal: true });
  const dRest = await brainRest.decide(world, [], undefined, [], { facts: [], recentMoves: [], immediateReversals: 0, goal: null });
  assert.equal(dRest.action.type, 'rest');
  assert.equal(seenPayloads.length, 1);
  assert.ok('observation' in seenPayloads[0], '吃饱空包应进入通用自由生活决策（含完整 observation 与 choices）');
  assert.ok(!('targets' in seenPayloads[0]), '吃饱且无活跃觅食目标时不应被强行塞进 noGoalPrompt 选食物点');
  const bodyState = seenPayloads[0].bodyState as { fatigue: string; satiation: string };
  assert.equal(bodyState.fatigue, 'exhausted');
  assert.equal(bodyState.satiation, 'full');

  // 验证 2：仍保留自主性——哪怕精力为 0，若模型坚持选择向东探索，不写死强迫休息
  const fetcherEast = (async () => new Response(JSON.stringify({
    done: true,
    done_reason: 'stop',
    message: { content: '{"choice":"east","goal":"none"}' },
  }))) as typeof fetch;
  const brainEast = new ModelBrain({ life, fetcher: fetcherEast, separateForageGoal: true });
  const dEast = await brainEast.decide(world, [], undefined, [], { facts: [], recentMoves: [], immediateReversals: 0, goal: null });
  assert.deepEqual(dEast.action, { type: 'move', dx: 1, dy: 0 });
});

test('饥饿空包或延续活跃觅食目标仍走分步觅食导航，并向模型传递 bodyState', async () => {
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 4, wildlife: false };
  const hungryWorld = initialWorld({
    width: 6,
    height: 6,
    places: [{ x: 4, y: 2, name: '野莓丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: life.hungryAt + 5, energy: 0, curiosity: 10, food: 0, health: 100 },
  });

  const payloads: Array<Record<string, unknown>> = [];
  const fetcherNoGoal = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    payloads.push(JSON.parse(body.messages[0].content));
    return new Response(JSON.stringify({
      done: true,
      done_reason: 'stop',
      message: { content: '{"intent":"rest","goal":null}' },
    }));
  }) as typeof fetch;

  const brainNoGoal = new ModelBrain({ life, fetcher: fetcherNoGoal, separateForageGoal: true });
  // 饥饿空包无目标（不传 forage 列表时直接走 noGoalPrompt）：进入分步导航且携带 bodyState
  const dHungry = await brainNoGoal.decide(hungryWorld, [], undefined, [], { facts: [], recentMoves: [], immediateReversals: 0, goal: null });
  assert.equal(dHungry.action.type, 'rest');
  assert.ok('targets' in payloads[0], '饥饿空包应继续进入分步觅食导航');
  assert.equal((payloads[0].bodyState as { fatigue: string }).fatigue, 'exhausted');

  // 吃饱但已有活跃觅食目标：进入 activeGoalPrompt 并携带 bodyState
  const fetcherActiveGoal = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    payloads.push(JSON.parse(body.messages[0].content));
    return new Response(JSON.stringify({
      done: true,
      done_reason: 'stop',
      message: { content: '{"intent":"rest"}' },
    }));
  }) as typeof fetch;
  const brainActiveGoal = new ModelBrain({ life, fetcher: fetcherActiveGoal, separateForageGoal: true });
  const activeGoalWorld = initialWorld({
    width: 6,
    height: 6,
    places: [{ x: 4, y: 2, name: '野莓丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 10, energy: 0, curiosity: 10, food: 0, health: 100 },
  });
  const activeGoal = { x: 4, y: 2, selectedAt: 0, source: 'ollama' as const, stalledMoves: 0, bestDistance: 2, purpose: 'forage' as const };
  const dActive = await brainActiveGoal.decide(activeGoalWorld, [], undefined, [], { facts: [], recentMoves: [], immediateReversals: 0, goal: activeGoal });
  assert.equal(dActive.action.type, 'rest');
  assert.ok('activeGoal' in payloads[1]);
  assert.equal((payloads[1].bodyState as { fatigue: string }).fatigue, 'exhausted');
});

test('WorldController 将精力透支投影到 eventViews 且不重复拼接文案', async () => {
  const store = new Store(':memory:');
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.wildlife = false;
  const world = initialWorld({
    width: 5,
    height: 5,
    places: [{ x: 1, y: 1, name: '果丛', food: 1, capacity: 1 }],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 5, energy: 0, curiosity: 10, food: 0, health: 100 },
  });
  store.initialize(world);

  const brain = {
    model: 'test-model',
    decide: async () => ({
      action: { type: 'explore' as const },
      choice: 'explore',
      model: 'test-model',
      latencyMs: 1,
      reason: '勉强采摘',
    }),
  };
  const controller = new WorldController(store, settings, brain);
  try {
    await controller.step();
    const snap = controller.snapshot();
    const latestView = snap.eventViews[snap.eventViews.length - 1];
    assert.deepEqual(latestView.exhaustion, {
      healthLoss: EXHAUSTION_HEALTH_LOSS,
      extraHunger: EXHAUSTION_EXTRA_HUNGER,
    });
    assert.match(latestView.summary, /透支/);
    assert.equal((latestView.summary.match(/透支/g) ?? []).length, 1, '透支文案不应重复出现');
    assert.equal(snap.world.agent.health, 100 - EXHAUSTION_HEALTH_LOSS);
  } finally {
    await controller.close();
    store.close();
  }
});

test('随身食物已满时 bodyState、thresholds 与 explore 选项标签如实告知无法继续采收', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 3, predators: 0 };
  const world = initialWorld({
    width: 5,
    height: 5,
    places: [{ x: 2, y: 2, name: '林深野莓丛', food: 2, capacity: 3 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 25, energy: 40, curiosity: 10, food: 3, health: 100 },
  });
  const body = describeBodyState(world, life);
  assert.deepEqual(body.carry, { food: 3, maxCarryFood: 3, full: true });
  assert.match(body.summary, /随身食物已满\(3\/3\)/);

  const obs = perceive(world, life);
  assert.equal(obs.thresholds.maxCarryFood, 3);
  const exploreChoice = choices(world, life).find(c => c.id === 'explore');
  assert.ok(exploreChoice);
  assert.match(exploreChoice.label, /随身食物已满 3\/3，不会再采收食物/);
  assert.doesNotMatch(exploreChoice.label, /有食物时采集一份/);
});

test('山猫仅在实际接触时命中，扑空消耗体能，庇护边界与持续追击均有上限', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 1 };
  let world = initialWorld({
    width: 22,
    height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
  });
  world = applyEnvironmentPatch(world, { daylight: 'night', weather: 'clear', season: 'spring', cottageLampOn: false, manualOverride: true });
  world.predators = [{ x: 15, y: 3, mode: 'watch', waypoint: 0, cooldown: 0 }]; // 距小鹿 6 格

  // 夜间每步应主动向小鹿方向逼近 1 格
  const step1 = advance(world, { type: 'rest' }, '原地休息', life).world;
  assert.equal(step1.predators![0].x, 14, '夜间 6 格内山猫应主动向小鹿逼近');

  // 到达 5 格内时感知出现 wildlife 且通用决策提示词包含山猫客观说明
  const decisionReq = decisionRequest(step1, [], { life });
  const req = JSON.parse(decisionReq.messages[1].content);
  assert.ok(Array.isArray(req.observation.wildlife) && req.observation.wildlife.length > 0);
  assert.match(decisionReq.messages[0].content, /observation\.wildlife/);

  // 已进入 stalk 状态在 (10,3)：若小鹿向西逃跑 (9,3)->(8,3)，本步躲开扑咬但山猫立即追进 (9,3) 紧咬不放
  const stalkWorld = structuredClone(step1);
  stalkWorld.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0 }];
  const restLabel = choices(stalkWorld, life).find(c => c.id === 'rest')?.label ?? '';
  assert.match(restLabel, /山猫就在身旁潜伏/);

  const chased = advance(stalkWorld, { type: 'move', dx: -1, dy: 0 }, '向西逃跑', life);
  assert.equal(chased.event.effects?.predator, undefined);
  assert.deepEqual(chased.event.effects?.predatorMiss, {x:9,y:3});
  assert.equal(chased.world.predators![0].mode, 'miss');
  assert.equal(chased.world.predators![0].stamina, 78);
  assert.equal(chased.world.predators![0].cooldown, 2);
  assert.equal(chased.world.predators![0].lockTicks, undefined);
  for (const [health,energy] of [[42,60],[100,18],[100,80]]) {
    const fleeing = structuredClone(stalkWorld);
    Object.assign(fleeing.agent,{health,energy});
    Object.assign(fleeing.predators![0],{chase:2,hunger:80});
    const free = advance(fleeing,{type:'move',dx:0,dy:-1},'侧身避让',life);
    assert.equal(free.world.agent.health,health);
    assert.match(free.event.outcome,/扑空/);
    assert.equal(free.event.effects?.predator,undefined);
    assert.equal(free.world.predators![0].lastSeen?.y,3);
  }
  const patrol = structuredClone(stalkWorld);
  patrol.predators![0].mode='patrol';
  const warned=advance(patrol,{type:'rest'},'',life);
  assert.equal(warned.event.effects?.predator,undefined);
  assert.match(perceive(warned.world,life).wildlife![0],/即将扑/);

  // 当着 1 格开外山猫的面原地休息：无法安眠（仅恢复 +3 而非完整休息），且直接遭暴露要害重扑扣 22 点健康
  const sleptExposed = advance(stalkWorld, { type: 'rest' }, '当面睡觉', life);
  assert.equal(sleptExposed.event.effects?.predator?.healthLoss, 22);
  assert.equal(sleptExposed.world.agent.health, 78);
  assert.equal(sleptExposed.world.agent.energy, Math.min(100, stalkWorld.agent.energy + DISTURBED_REST_ENERGY_GAIN) - POUNCE_ENERGY_LOSS);
  assert.match(sleptExposed.event.outcome, /不敢合眼/);

  assert.equal(sleptExposed.world.predators![0].lockTicks,12);
  assert.equal(sleptExposed.world.predators![0].cooldown,2);
  assert.ok(!choices(stalkWorld,life).some(c=>c.id==='east'));
  assert.throws(()=>advance(stalkWorld,{type:'move',dx:1,dy:0},'',life),/非法移动/);
  let cd1 = advance(sleptExposed.world,{type:'rest'},'',life);
  assert.equal(cd1.world.predators![0].cooldown,1);
  assert.equal(cd1.event.effects?.predator,undefined);
  cd1 = advance(cd1.world,{type:'rest'},'',life);
  assert.equal(cd1.world.predators![0].cooldown,0);
  assert.equal(cd1.event.effects?.predator,undefined);
  assert.equal(cd1.world.agent.health,78);

  // 重伤且处于受惊期（health=10）仍不逃跑：二次扑咬直接致死（不再锁血 1 点）
  const lowHp = structuredClone(cd1.world);
  lowHp.agent.health = 10;
  const lethal = advance(lowHp, { type: 'rest' }, '重伤仍躺平', life);
  assert.equal(lethal.event.effects?.predator?.healthLoss, 10);
  assert.equal(lethal.world.agent.health, 0);
  assert.equal(lethal.world.dead, true);
  assert.match(lethal.event.outcome, /被山猫咬中要害/);

  // 见血锁定后的林缘盯梢与自主解除：受伤小鹿逃回未点灯的小屋安全区，山猫先在边界外死盯数步，不需玩家干预即自然退开
  let shelterWatch = structuredClone(world);
  shelterWatch = applyEnvironmentPatch(shelterWatch, { daylight: 'day', weather: 'clear', season: 'spring', cottageLampOn: false, manualOverride: true });
  shelterWatch.agent = { name: '小鹿', x: 3, y: 3, hunger: 20, energy: 40, curiosity: 10, food: 0, health: 40 }; // 距小屋(2,3) 1格（安全区）
  shelterWatch.predators = [{ x: 5, y: 3, mode: 'pounce', waypoint: 0, cooldown: 1, hunger: 70, lockTicks: 9 }]; // 距小屋 3格（边界外1格）
  const watch1 = advance(shelterWatch, { type: 'rest' }, '小屋休养1', life);
  assert.equal(watch1.event.effects?.predator, undefined, '小屋安全区内山猫不能越界扑咬');
  assert.equal(watch1.world.predators![0].mode, 'stalk', '咬伤后山猫应在安全边界外压低身子死盯，而不是扭头就忘');
  assert.equal(watch1.world.predators![0].x, 5);
  assert.equal(watch1.world.predators![0].lockTicks, 6);
  const watchCue = JSON.parse(decisionRequest(watch1.world, [], { life }).messages[1].content).observation.wildlife?.[0] ?? '';
  assert.match(watchCue, /安全边界外伏身死盯/);
  // 小鹿安稳待在小屋继续休养 2 步后，无需玩家开灯或轻唤，山猫锁定自然耗尽并退开
  const watch2 = advance(watch1.world, { type: 'rest' }, '小屋休养2', life);
  assert.equal(watch2.world.predators![0].mode, 'stalk');
  const watch3 = advance(watch2.world, { type: 'rest' }, '小屋休养3', life);
  assert.equal(watch3.world.predators![0].lockTicks, undefined, '安全区内耐心耗尽后应自动解除血迹锁定');
  assert.notEqual(watch3.world.predators![0].mode, 'stalk', '锁定自然解除后应停止死盯并回到自主巡游');

  const diagonal=structuredClone(stalkWorld);
  Object.assign(diagonal.predators![0], {y:4,chase:2,hunger:90});
  diagonal.agent.energy=18;
  const escape=advance(diagonal,{type:'move',dx:-1,dy:0},'',life);
  assert.equal(escape.event.effects?.predator,undefined);
  assert.equal(escape.world.agent.health,100);

  // 阶段二分级闪避：精力耗竭（<=10）时哪怕迈步外逃，也会被蓄力直扑咬中
  const exhaustedFlee = structuredClone(stalkWorld);
  exhaustedFlee.agent.energy = 8;
  const caught = advance(exhaustedFlee, { type: 'move', dx: -1, dy: 0 }, '力竭踉跄逃跑', life);
  assert.equal(caught.event.effects?.predator?.kind, 'pounce');
  assert.equal(caught.world.agent.health, 82);

  // 阶段二冷却期允许潜行逼近：扑咬后若小鹿拉开距离，山猫在冷却期内仍保持逼近压迫（但不重复直扑）
  const afterHit = structuredClone(sleptExposed.world);
  afterHit.agent.x = 7;
  afterHit.predators![0].lastSeen = { x: 7, y: 3, tick: afterHit.tick };
  const cdChase = advance(afterHit, { type: 'rest' }, '喘息', life);
  assert.equal(cdChase.world.predators![0].mode, 'stalk');
  assert.equal(cdChase.world.predators![0].x, 9, '冷却期内小鹿拉开距离后，山猫应继续潜行逼近而非原地定身');
  assert.equal(cdChase.event.effects?.predator, undefined, '冷却期内不得立即再次扑咬');

  // 精力充沛且提前拉开真正 3 格身位（chebyshev >= 3）的小鹿连续全力摆脱 8 步，山猫爆发体力耗尽后放弃追击退避
  let sprintWorld = structuredClone(stalkWorld);
  sprintWorld.agent = { name: '小鹿', x: 8, y: 0, hunger: 20, energy: 95, curiosity: 10, food: 0, health: 100 };
  sprintWorld.predators = [{ x: 5, y: 1, mode: 'stalk', waypoint: 0, cooldown: 0, chase: 0, hunger: 55 }];
  for (let i = 0; i < 8; i++) {
    sprintWorld = advance(sprintWorld, { type: 'move', dx: 1, dy: 0 }, `全力甩开 ${i + 1}`, life).world;
  }
  assert.equal(sprintWorld.predators![0].mode, 'retreat', '连续追击 8 步未抓到精力充沛的猎物，山猫应放弃追击退回领地');
  assert.ok(sprintWorld.predators![0].cooldown >= 5);
  const afterGiveUp = advance(sprintWorld, { type: 'move', dx: 1, dy: 0 }, '拉开距离', life).world;
  assert.equal(afterGiveUp.predators![0].mode, 'retreat', '放弃追击冷却期间应继续撤离，不立即回头死咬');
});

test('重度险地显式 health 伤害与暴雪寒夜额外消耗生效，小屋避风不受露天受寒影响', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 0 };
  let world = initialWorld({
    width: 6,
    height: 4,
    places: [
      { x: 1, y: 1, name: '林间小屋', food: 0, capacity: 0 },
      { x: 3, y: 1, name: '深林野莓丛', food: 2, capacity: 2, hazard: { energy: 7, hunger: 3, health: 4 } },
    ],
    agent: { name: '小鹿', x: 2, y: 1, hunger: 20, energy: 60, curiosity: 10, food: 0, health: 100 },
  });
  world = applyEnvironmentPatch(world, { daylight: 'night', weather: 'snow', season: 'winter', cottageLampOn: true, manualOverride: true });
  world.restSpots = { '3,1': 4, '4,1': 4 };

  // 踏入重度险地显式 hazard.health=4 + 暴雪寒夜外出移动额外消耗 3 点精力
  const moved = advance(world, { type: 'move', dx: 1, dy: 0 }, '踏雪进入险地', life);
  assert.equal(moved.event.effects?.hazard?.healthLoss, 4);
  assert.equal(moved.world.agent.health, 96);
  assert.equal(moved.world.agent.energy, 60 - 7 - life.moveEnergyCost - SNOW_NIGHT_EXTRA_ENERGY_COST);
  assert.equal(moved.event.effects?.environment?.energyDelta, -SNOW_NIGHT_EXTRA_ENERGY_COST);

  // 离开险地到露天 (4,1) 再休息：暴雪寒夜不给草窝额外加成，且承受受寒减益 -4
  const escaped = advance(moved.world, { type: 'move', dx: 1, dy: 0 }, '离开险地', life);
  assert.equal(escaped.event.effects?.hazard, undefined);
  const outdoorRest = advance(escaped.world, { type: 'rest' }, '雪夜露天休息', life);
  assert.equal(
    outdoorRest.world.agent.energy,
    escaped.world.agent.energy + life.restEnergyGain - SNOW_NIGHT_OUTDOOR_REST_PENALTY,
  );
  assert.match(outdoorRest.event.outcome, /寒雪夜露天休息受寒/);
});

test('Boss 节奏山猫独立脉冲：实时逼近、连招蓄力扑咬，逃出范围或躲入小屋后自动中止', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 1 };
  let world = initialWorld({
    width: 22,
    height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
  });
  world = applyEnvironmentPatch(world, { daylight: 'night', weather: 'clear', season: 'spring', cottageLampOn: false, manualOverride: true });
  world.predators = [{ x: 12, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];

  // 1) 距离 3 格：独立脉冲在不推进 world.tick 的前提下主动逼近 1 格
  const p1 = advancePredatorPulse(world, life);
  assert.equal(p1.changed, true);
  assert.equal(p1.world.tick, world.tick, '独立脉冲不得篡改小鹿回合 tick');
  assert.equal(p1.world.predators![0].x, 11);
  assert.equal(p1.hit, undefined);

  // 2) 贴身蓄力连招：从 (10,3) stalk+cooldown=0 直接发动连招扑咬，再经 1 次回气即可再次蓄力
  const close = structuredClone(p1.world);
  close.predators![0].x = 10;
  close.predators![0].mode = 'stalk';
  close.predators![0].cooldown = 0;
  const hit1 = advancePredatorPulse(close, life);
  assert.equal(hit1.changed, true);
  assert.equal(hit1.hit?.kind, 'pounce');
  assert.equal(hit1.hit?.healthLoss, 14);
  assert.equal(hit1.world.agent.health, 86);
  assert.equal(hit1.world.predators![0].mode, 'pounce');
  assert.equal(hit1.world.predators![0].cooldown, 1);

  const coil = advancePredatorPulse(hit1.world, life);
  assert.equal(coil.changed, true);
  assert.equal(coil.hit, undefined);
  assert.equal(coil.world.predators![0].mode, 'stalk');
  assert.equal(coil.world.predators![0].cooldown, 0);

  const hit2 = advancePredatorPulse(coil.world, life);
  assert.equal(hit2.changed, true);
  assert.equal(hit2.hit?.kind, 'pounce');
  assert.equal(hit2.hit?.healthLoss, 18, '受惊连招二次扑咬伤害更高');
  assert.equal(hit2.world.agent.health, 68);

  // 3) 逃回林间小屋安全区或彻底逃出视距后，脉冲中止
  const safeWorld = structuredClone(close);
  safeWorld.agent.x = 2;
  safeWorld.agent.y = 3;
  assert.equal(advancePredatorPulse(safeWorld, life).changed, false, '进入小屋安全区后独立脉冲应中止');

  const farWorld = structuredClone(world);
  farWorld.predators![0].x = 20;
  assert.equal(advancePredatorPulse(farWorld, life).changed, false, '脱离山猫视野且无血迹锁定时脉冲应中止');
});

test('零精力低血量透支致死预警，以及安全进食温和回精力而险地进食不回精力', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 };
  const lethalExhausted = initialWorld({
    width: 6,
    height: 5,
    places: [
      { x: 2, y: 2, name: '向阳野莓丛', food: 2, capacity: 2 },
      { x: 3, y: 2, name: '沼泽湿莓丛', food: 2, capacity: 2, hazard: { hunger: 2, energy: 4, health: 4 } },
    ],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 55, energy: 0, curiosity: 20, food: 0, health: EXHAUSTION_HEALTH_LOSS },
  });
  const body = describeBodyState(lethalExhausted, life);
  assert.match(body.summary, /会直接倒下/);
  const list = choices(lethalExhausted, life);
  const moveChoice = list.find(c => c.id === 'west')!;
  assert.match(moveChoice.label, /强行行动会透支致死/);

  // 在安全点进食（确实减轻饥饿）：额外恢复 SAFE_MEAL_ENERGY_GAIN 点精力
  const safeAte = advance(lethalExhausted, { type: 'eat' }, '安全进食', life);
  assert.equal(safeAte.world.agent.energy, SAFE_MEAL_ENERGY_GAIN);
  assert.match(safeAte.event.outcome, new RegExp(`饱食补充精力\\+${SAFE_MEAL_ENERGY_GAIN}`));

  // 在险地进食：不触发安全进食精力恢复
  const hazardMeal = structuredClone(lethalExhausted);
  hazardMeal.agent.x = 3;
  hazardMeal.agent.energy = 20;
  hazardMeal.agent.health = 50;
  const badAte = advance(hazardMeal, { type: 'eat' }, '险地进食', life);
  assert.equal(badAte.world.agent.energy, 20 - 4);
  assert.doesNotMatch(badAte.event.outcome, /饱食补充精力/);
});
