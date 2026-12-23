import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  advanceWorldClock,
  applyEnvironmentPatch,
  choices,
  DAY_CYCLE_TICKS,
  describeAnnualCycle,
  describeTimeRhythm,
  DUSK_START_TICK,
  effectiveRegrowCadence,
  initialWorld,
  LATE_AFTERNOON_START_TICK,
  NIGHT_SANCTUARY_REST_HUNGER_PER_TICK,
  NIGHT_START_TICK,
  perceive,
  plantView,
  TICKS_PER_YEAR,
} from '../src/world/world.ts';
import { estimateSeasonSafeHungerOutput, FOOD_PROFILES } from '../src/world/ecology.ts';
import { advancePredatorPulse } from '../src/world/predators.ts';
import { generateProceduralForest } from '../src/world/procedural-forest.ts';
import { summarizeTerritory } from '../src/experience/territory.ts';
import { Store } from '../src/storage/store.ts';
import { decisionRequest, ModelBrain, type Brain } from '../src/agent/brain.ts';
import { beliefQueryContext } from '../src/app/runtime.ts';
import { ThinkingStore, inferBeliefScope } from '../src/thinking/store.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import { buildCanonicalLifesaveDeck, evaluateLifesaveDeck, judgeLifesaveAction } from '../src/mind-rsi/lifesave.ts';
import { WorldController } from '../src/web/controller.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';

test('V3.0 天然安全区：山猫回合与脉冲均禁入、绝不向 perceive() 泄密，且寒夜安全区歇息免受寒并双倍回血', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1, visionRadius: 3 };
  let w = initialWorld({
    width: 18,
    height: 9,
    places: [
      { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
      { x: 8, y: 4, name: '避风石凹', food: 0, capacity: 0, sanctuary: { radius: 1, kind: 'hollow' } },
      { x: 15, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 8, y: 4, hunger: 30, energy: 40, curiosity: 20, food: 0, health: 60 },
  });
  w = applyEnvironmentPatch(w, { season: 'winter', daylight: 'night', weather: 'snow', cottageLampOn: false, manualOverride: true });
  w.predators = [{ x: 10, y: 4, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 80 }];

  // 1) 零剧透：perceive() 绝不泄漏 sanctuary 字段
  const seen = JSON.stringify(perceive(w, life));
  assert.ok(!seen.includes('sanctuary') && !seen.includes('hollow'), '未验证的天然安全区绝不能提前暴露给小鹿');

  // 2) 山猫脉冲无法踏入天然安全区扑咬小鹿
  const pulse = advancePredatorPulse(w, life);
  assert.equal(pulse.hit, undefined, '山猫脉冲不得闯入天然安全区扑咬');

  // 3) 寒冬雪夜在天然安全区安稳休息：不受露天寒雪惩罚，且自然回血 +2
  const rested = advance(w, { type: 'rest' }, '在避风石凹歇脚', life);
  assert.equal(rested.event.effects?.predator, undefined, '山猫回合行动不得闯入天然安全区扑咬');
  assert.equal(rested.world.agent.energy, 40 + life.restEnergyGain);
  assert.equal(rested.world.agent.health, 62, '夜间在安全区安稳休息应回血 +2');
  assert.doesNotMatch(rested.event.outcome, /露天休息受寒/);
});

test('V3.0 经验涌现领地记忆：只凭亲身安稳休息与遇猫履历认定安全区/高频区，且支持遇袭后自我纠错', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1, visionRadius: 3 };
  const store = new Store(':memory:');
  try {
    const seed = initialWorld({
      width: 18,
      height: 9,
      places: [
        { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
        { x: 8, y: 4, name: '避风石凹', food: 0, capacity: 0, sanctuary: { radius: 1, kind: 'hollow' } },
        { x: 15, y: 3, name: '岩洞口', food: 0, capacity: 0 },
      ],
      agent: { name: '小鹿', x: 8, y: 4, hunger: 25, energy: 50, curiosity: 20, food: 0, health: 90 },
    });
    store.initialize(seed);

    // 初始零经历：即使站在天然安全区上，verifiedSafe 也必须为空（绝不预知）
    const t0 = store.territory(store.load()!);
    assert.equal(t0.verifiedSafe.length, 0);
    assert.equal(t0.inVerifiedSafe, false);

    // 亲身在避风石凹安稳休息 2 次后，自然涌现为自认安全区
    for (let i = 0; i < 2; i++) {
      const res = advance(store.load()!, { type: 'rest' }, '安稳歇脚', life);
      store.save(res.world, res.event);
    }
    const wSafe = store.load()!;
    const tSafe = store.territory(wSafe);
    assert.equal(tSafe.inVerifiedSafe, true);
    assert.ok(tSafe.verifiedSafe.some(v => v.place === '避风石凹' && v.safeRests >= 2));

    // 注入决策提示词，验证 territorySummary 如实透传且不泄露隐藏字段
    const req = JSON.parse(decisionRequest(wSafe, [], { life, territorySummary: tSafe }).messages[1].content);
    assert.equal(req.territorySummary.inVerifiedSafe, true);
    assert.ok(req.territorySummary.verifiedSafe[0].includes('避风石凹'));

    // 自我纠错测试：如果某“曾以为安全”的普通草窝后来真遭山猫 2 次遇袭，必须从 verifiedSafe 降级为 predatorHotspots
    const fakeEvents = [
      { tick: 1, action: { type: 'rest' as const }, reason: '', outcome: '休息并恢复精力', experience: { before: { ...seed.agent, x: 12, y: 4 }, after: { ...seed.agent, x: 12, y: 4 } } },
      { tick: 2, action: { type: 'rest' as const }, reason: '', outcome: '休息并恢复精力', experience: { before: { ...seed.agent, x: 12, y: 4 }, after: { ...seed.agent, x: 12, y: 4 } } },
      { tick: 10, action: { type: 'move' as const, dx: 1, dy: 0 }, reason: '', outcome: '被扑咬', experience: { before: { ...seed.agent, x: 12, y: 4 }, after: { ...seed.agent, x: 13, y: 4 } }, effects: { predator: { kind: 'pounce' as const, healthLoss: 18, energyLoss: 5 } } },
      { tick: 14, action: { type: 'move' as const, dx: -1, dy: 0 }, reason: '', outcome: '被扑咬', experience: { before: { ...seed.agent, x: 13, y: 4 }, after: { ...seed.agent, x: 12, y: 4 } }, effects: { predator: { kind: 'pounce' as const, healthLoss: 18, energyLoss: 5 } } },
    ];
    const corrected = summarizeTerritory({ ...wSafe, agent: { ...wSafe.agent, x: 12, y: 4 } }, fakeEvents);
    assert.ok(!corrected.verifiedSafe.some(v => v.x === 12 && v.y === 4), '遭山猫袭击后不得继续留在自认安全区');
    assert.ok(corrected.predatorHotspots.some(v => v.x === 12 && v.y === 4), '多次遇袭后应自动转为山猫高频区');
    assert.equal(corrected.nearPredatorHotspot, true);
  } finally {
    store.close();
  }
});

test('V3.0 四季多样化食源与跨冬生态数学可持续性：20 张随机图冬季安全产出均 ≥ 1.25× 消耗需求', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 };

  // 1) 单点差异化食源营养效果：秋实坚果(-26/+6)、耐寒冬食(-15/+3 且冬季加速)、春芽春季回血(+1)
  const makeFoodWorld = (foodKind: 'spring_sprout' | 'autumn_nut' | 'winter_forage', season: 'spring' | 'autumn' | 'winter') => {
    let w = initialWorld({
      width: 6,
      height: 5,
      places: [{ x: 2, y: 2, name: '测试食源', food: 2, capacity: 2, foodKind, foodRegrowEveryTicks: 40 }],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 50, energy: 40, curiosity: 20, food: 0, health: 70 },
    });
    w = applyEnvironmentPatch(w, { season, daylight: 'day', weather: 'clear', cottageLampOn: false, manualOverride: true });
    return w;
  };

  const nutW = makeFoodWorld('autumn_nut', 'autumn');
  assert.match(choices(nutW, life).find(c => c.id === 'eat')!.label, new RegExp(`减轻饥饿 ${FOOD_PROFILES.autumn_nut.hungerRelief}`));
  const ateNut = advance(nutW, { type: 'eat' }, '吃秋实', life);
  assert.equal(ateNut.event.effects?.meal?.hungerRelief, FOOD_PROFILES.autumn_nut.hungerRelief);
  assert.equal(ateNut.world.agent.energy, 40 + FOOD_PROFILES.autumn_nut.safeEnergyGain);

  const winterW = makeFoodWorld('winter_forage', 'winter');
  assert.equal(effectiveRegrowCadence(winterW.places[0], life, 'winter'), Math.round(40 * FOOD_PROFILES.winter_forage.seasonMultiplier.winter));
  const ateWinter = advance(winterW, { type: 'eat' }, '吃冬芽', life);
  assert.equal(ateWinter.event.effects?.meal?.hungerRelief, FOOD_PROFILES.winter_forage.hungerRelief);
  assert.equal(ateWinter.world.agent.energy, 40 + FOOD_PROFILES.winter_forage.safeEnergyGain);
  assert.equal(plantView(winterW.places[0], 0, 'winter').foodKind, 'winter_forage');

  const springW = makeFoodWorld('spring_sprout', 'spring');
  const ateSpring = advance(springW, { type: 'eat' }, '吃春芽', life);
  assert.equal(ateSpring.world.agent.health, 72, '春季吃春芽应基础回血+1叠加春芽温和回血+1');

  // 2) 连续 20 张随机 balanced 森林图：每张都有天然安全区、4 类安全食源，且寒冬 96 步安全产出 >= 360（消耗需求 288 的 1.25×）
  const demandPerSeason = 96 * DEFAULT_SETTINGS.life.hungerPerTick; // 288
  for (let seed = 3001; seed <= 3020; seed++) {
    const gen = generateProceduralForest({ seed, layout: seed % 2 === 0 ? 'free-topology' : 'valley-anchored', preset: 'balanced' });
    const winterOut = estimateSeasonSafeHungerOutput(
      gen.world.places,
      'winter',
      gen.world.foodRegrowEveryTicks,
      DEFAULT_SETTINGS.life.eatHungerRelief,
      96,
    );
    assert.ok(winterOut >= Math.round(demandPerSeason * 1.25), `seed=${seed} 寒冬安全产出 ${winterOut} 不足 1.25× 需求`);
    const kinds = new Set(gen.world.places.filter(p => p.capacity > 0 && !p.hazard).map(p => p.foodKind));
    assert.ok(kinds.has('winter_forage'), `seed=${seed} 缺少耐寒冬食`);
    assert.ok(kinds.has('autumn_nut'), `seed=${seed} 缺少秋实坚果`);
    assert.ok(kinds.has('spring_sprout'), `seed=${seed} 缺少春芽早果`);
    const sanctuaries = gen.world.places.filter(p => Boolean(p.sanctuary));
    assert.ok(sanctuaries.length >= 2, `seed=${seed} 大地图应包含 2 处天然安全区（实际 ${sanctuaries.length}）`);
    assert.ok(sanctuaries.some(p => Math.abs(p.x - gen.shelter.x) >= 6), `seed=${seed} 缺少远离小屋的天然安全中继点`);
  }
});

test('V3.0 山猫昼伏夜出节律、作息信念长期保护、第五法典篇、年轮投影与 HUD 快照联调', async () => {
  // 1) 山猫昼夜节律：洞口饥饿 42 时白天继续伏卧(watch)，夜晚立刻苏醒出猎(patrol/stalk)
  const makeDenWorld = (daylight: 'day' | 'night') => {
    let w = initialWorld({
      width: 22,
      height: 9,
      places: [
        { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
        { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
      ],
      agent: { name: '小鹿', x: 6, y: 3, hunger: 20, energy: 80, curiosity: 20, food: 0, health: 100 },
    });
    w = applyEnvironmentPatch(w, { season: 'autumn', daylight, weather: 'clear', cottageLampOn: false, manualOverride: true });
    w.predators = [{ x: 16, y: 2, mode: 'watch', waypoint: 0, cooldown: 0, hunger: 42 }];
    return w;
  };
  const dayRes = advance(makeDenWorld('day'), { type: 'rest' }, '');
  const nightRes = advance(makeDenWorld('night'), { type: 'rest' }, '');
  assert.equal(dayRes.world.predators![0].mode, 'watch', '白天中等饥饿(42)山猫应在洞口继续伏卧');
  assert.notEqual(nightRes.world.predators![0].mode, 'watch', '夜晚同等饥饿(42)山猫应苏醒出巢巡猎');

  // 1b) 实时脉冲在洞口伏卧（mode=watch）与开局 tick=0 默认态下同样遵循昼夜苏醒阈值，绝不抛错
  const denPulseDay = makeDenWorld('day');
  denPulseDay.agent.x = 13;
  denPulseDay.agent.y = 2;
  const pulseDayRes = advancePredatorPulse(denPulseDay, DEFAULT_SETTINGS.life);
  assert.equal(pulseDayRes.changed, false, '白天洞口伏卧且饥饿 42 < 50 时，脉冲不得提前苏醒扑击');

  const denPulseNight = makeDenWorld('night');
  denPulseNight.agent.x = 13;
  denPulseNight.agent.y = 2;
  const pulseNightRes = advancePredatorPulse(denPulseNight, DEFAULT_SETTINGS.life);
  assert.equal(pulseNightRes.changed, true, '夜晚洞口伏卧且饥饿 42 >= 28 时，脉冲应苏醒逼近可见猎物');
  assert.equal(pulseNightRes.world.predators![0].mode, 'stalk');

  // 2) ThinkingStore 自动识别 routine 作用域并兼容旧 JSON，结合领地/季节情境精准加权
  const thinking = new ThinkingStore();
  thinking.syncFactIds(['f1', 'f2']);
  const rBelief = thinking.add({ statement: '黄昏前吃饱退回自认安全区过夜更稳妥', basisFactIds: ['f1'], confidence: 0.85 });
  const eBelief = thinking.add({ statement: '这处草地走一步消耗 1 点精力', basisFactIds: ['f2'], confidence: 0.85 });
  assert.equal(rBelief.scope, 'routine');
  assert.equal(eBelief.scope, 'episodic');
  assert.equal(inferBeliefScope('入冬后优先去松根苔藓寻找耐寒冬芽'), 'routine');
  const legacyLoaded = ThinkingStore.fromJSON({
    version: 1,
    beliefs: [{
      id: 'legacy_1',
      statement: '寒冬雪夜留在暖灯小屋休息不掉精力',
      basisFactIds: ['f1'],
      confidence: 0.8,
      status: 'active',
      source: 'model',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      reviewCount: 0,
    }],
  });
  assert.equal(legacyLoaded.beliefs('active')[0].scope, 'routine', '旧版无 scope 字段的思考文件应自动识别作息作用域');

  // 3) MetaBeliefStore 支持第 5 篇章 routine_habitat 与 5 个新触发器 + 经典死局考卡新增 4 张作息考卡（全可解）
  const codex = new MetaBeliefStore();
  const added = codex.add({
    statement: '黄昏残血靠近山猫高频区时主动向自认安全区收拢，寒冬深夜在安全区安稳休整',
    triggers: ['dusk_approaching', 'near_predator_hotspot', 'in_verified_safe', 'winter_season'],
    confidence: 0.9,
  }, { generation: 3, canCarry: false });
  assert.equal(added.category, 'routine_habitat');
  const picked = codex.select(4, { daylight: 'dusk', nearPredatorHotspot: true, canCarry: false });
  assert.equal(picked.length, 1);

  const deck = buildCanonicalLifesaveDeck(DEFAULT_SETTINGS);
  const routineCards = deck.filter(c => c.category === 'routine_habitat');
  assert.equal(routineCards.length, 6);
  for (const card of routineCards) {
    const solvable = choices(card.world, { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 })
      .some(ch => judgeLifesaveAction(card, ch.action, { ...DEFAULT_SETTINGS, life: { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 } }).saved);
    assert.ok(solvable, `作息考卡 ${card.id} 必须存在物理合法救命解`);
  }

  // 验证 evaluateLifesaveDeck 会把 card.territory 透传到 beliefQueryContext 与 brain.decide
  let sawTerritoryInBrain = false;
  const mockBrainFactory = (_s: typeof DEFAULT_SETTINGS): Brain => ({
    model: 'mock-v3',
    decide: async (world, _m, _sig, _e, _l, _h, _b, _d, _f, _dmg, _vis, extras) => {
      if (extras?.territorySummary) sawTerritoryInBrain = true;
      const c = choices(world, { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 });
      const act = c.find(x => x.id === 'rest') ?? c[0]!;
      return { action: act.action, choice: act.id, reason: 'mock', model: 'mock-v3', latencyMs: 1 };
    },
  });
  const lsMetrics = await evaluateLifesaveDeck(routineCards, {
    baseSettings: DEFAULT_SETTINGS,
    metaMind: codex,
    brainFactory: mockBrainFactory,
  });
  assert.equal(sawTerritoryInBrain, true);
  assert.equal(lsMetrics.byCategory.routine_habitat.total, 6);

  // 4) 生命年轮与 WorldController snapshot 投影
  assert.equal(describeAnnualCycle(0).year, 1);
  assert.equal(describeAnnualCycle(0).ageStage, 'fawn');
  assert.equal(describeAnnualCycle(TICKS_PER_YEAR).year, 2);
  assert.equal(describeAnnualCycle(TICKS_PER_YEAR).ageStage, 'yearling');
  assert.equal(describeAnnualCycle(TICKS_PER_YEAR * 2).year, 3);
  assert.equal(describeAnnualCycle(TICKS_PER_YEAR * 2).ageStage, 'adult');

  const store = new Store(':memory:');
  try {
    const w = initialWorld();
    w.tick = TICKS_PER_YEAR + LATE_AFTERNOON_START_TICK + 2;
    store.initialize(w);
    const controller = new WorldController(store, DEFAULT_SETTINGS, {
      async decide() { throw new Error('unused'); },
    });
    const snap = controller.snapshot();
    assert.equal(snap.annualView.year, 2);
    assert.equal(snap.annualView.ageStage, 'yearling');
    assert.equal(snap.timeRhythmView.phase, 'late_afternoon');
    assert.equal(snap.timeRhythmView.approachingNight, true);
    assert.ok(Array.isArray(snap.territoryView.verifiedSafe));
    assert.ok(Array.isArray(snap.territoryView.predatorHotspots));
    assert.equal(typeof beliefQueryContext(w, DEFAULT_SETTINGS.life).inVerifiedSafe, 'boolean');
  } finally {
    store.close();
  }
});

test('V3.1 昼夜时间流逝感知、夜间安全区静卧反刍生理、领地精准归因与巡航安全唤醒', async () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0, visionRadius: 3 };

  // 1) 6 段昼夜时间流逝（48 步/天，26 步自由白天）+ 换季临近感知 + 手动锁定诚实展示
  assert.equal(DAY_CYCLE_TICKS, 48);
  assert.equal(describeTimeRhythm(1, { daylight: 'day', season: 'spring' }).phase, 'dawn');
  assert.equal(describeTimeRhythm(12, { daylight: 'day', season: 'spring' }).phase, 'morning');
  const late = describeTimeRhythm(LATE_AFTERNOON_START_TICK + 2, { daylight: 'day', season: 'autumn' });
  assert.equal(late.phase, 'late_afternoon');
  assert.equal(late.approachingNight, true);
  assert.equal(late.ticksUntilDusk, DUSK_START_TICK - (LATE_AFTERNOON_START_TICK + 2));
  assert.equal(late.ticksUntilNight, NIGHT_START_TICK - (LATE_AFTERNOON_START_TICK + 2));
  const lateAutumn = describeTimeRhythm(280, { daylight: 'night', season: 'autumn' });
  assert.match(lateAutumn.cue, /临近寒冬/);
  const frozen = describeTimeRhythm(LATE_AFTERNOON_START_TICK, { daylight: 'dusk', season: 'spring', manualOverride: true });
  assert.equal(frozen.ticksUntilNight, null);
  assert.equal(frozen.approachingNight, true);

  // 2) 夜间安全区静卧反刍：基础代谢饥饿仅 +1、重伤(<=40)深度回血 +3；露天或白天则保持常规 +3 饥饿
  let sanctuaryW = initialWorld({
    width: 14,
    height: 7,
    places: [
      { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
      { x: 9, y: 4, name: '背风林坞', food: 0, capacity: 0, sanctuary: { radius: 1, kind: 'glade' } },
    ],
    agent: { name: '小鹿', x: 9, y: 4, hunger: 30, energy: 40, curiosity: 20, food: 0, health: 24 },
  });
  sanctuaryW = applyEnvironmentPatch(sanctuaryW, { season: 'autumn', daylight: 'night', weather: 'clear', cottageLampOn: false, manualOverride: true });
  const bedded = advance(sanctuaryW, { type: 'rest' }, '夜间安全区反刍', life);
  assert.equal(bedded.world.agent.hunger, 30 + NIGHT_SANCTUARY_REST_HUNGER_PER_TICK, '夜间安全区静卧反刍应将饥饿增长降至 +1');
  assert.equal(bedded.world.agent.health, 27, '重伤(24<=40)在安全区过夜应深度回血 +3');
  assert.match(bedded.event.outcome, /静卧反刍过夜/);

  const dayRest = advance(applyEnvironmentPatch(sanctuaryW, { daylight: 'day', manualOverride: true }), { type: 'rest' }, '白天休息', life);
  assert.equal(dayRest.world.agent.hunger, 30 + life.hungerPerTick, '白天在安全区休息保持常规饥饿增长');

  const outdoorW = structuredClone(sanctuaryW);
  outdoorW.agent.x = 5;
  outdoorW.agent.y = 4;
  const outdoorRest = advance(outdoorW, { type: 'rest' }, '夜间露天休息', life);
  assert.equal(outdoorRest.world.agent.hunger, 30 + life.hungerPerTick, '夜间露天休息不享受反刍减饿');

  // 3) 午后日斜即可提前激活《法典·作息栖息篇》的 dusk_approaching 触发器，并写入纯感官 perceive().environment.sensory（无数字倒计时）
  const lateW = initialWorld({
    width: 12,
    height: 7,
    places: [{ x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 6, y: 3, hunger: 30, energy: 70, curiosity: 20, food: 0, health: 80 },
  });
  lateW.tick = LATE_AFTERNOON_START_TICK + 2;
  lateW.environment = { season: 'autumn', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
  const perc = perceive(lateW, life);
  assert.ok(perc.environment?.sensory, 'V4.0 perceive().environment 应包含纯感官 sensory 字段');
  assert.match(perc.environment!.sensory.light, /太阳已西斜|树影/);
  assert.match(perc.environment!.sensory.trend, /天黑不远|转凉/);
  assert.equal((perc.environment as Record<string, unknown>).timeRhythm, undefined, 'V4.0 绝不向小鹿暴露数字倒计时 timeRhythm');
  const ctx = beliefQueryContext(lateW, life);
  assert.equal(ctx.approachingNight, true);
  const codex = new MetaBeliefStore();
  codex.add({ statement: '午后日斜不饿时提前向自认安全区靠拢过夜', triggers: ['dusk_approaching'], confidence: 0.9 }, { generation: 3, canCarry: false });
  assert.equal(codex.select(2, ctx).length, 1);

  // 4) TerritoryMemory 精准归因：未到访地标不被 3 格外扑空误标红，高安稳休息点不被单次路过扑空误标红，verifiedSafe 附带 nextAction
  const terrW = initialWorld({
    width: 16,
    height: 8,
    places: [
      { x: 2, y: 3, name: '风铃小屋', food: 0, capacity: 0 },
      { x: 9, y: 3, name: '未访苔岩', food: 0, capacity: 0 },
      { x: 10, y: 5, name: '暖坡浆果丛', food: 2, capacity: 2 },
    ],
    agent: { name: '小鹿', x: 6, y: 3, hunger: 30, energy: 70, curiosity: 20, food: 0, health: 80 },
  });
  terrW.visits['2,3'] = 3;
  terrW.visits['10,5'] = 8;
  const terrEvents = [
    ...Array.from({ length: 3 }, (_, i) => ({
      tick: i + 1,
      action: { type: 'rest' as const },
      reason: '',
      outcome: '休息并恢复精力',
      experience: { before: { ...terrW.agent, x: 2, y: 3 }, after: { ...terrW.agent, x: 2, y: 3 } },
    })),
    ...Array.from({ length: 6 }, (_, i) => ({
      tick: 10 + i,
      action: { type: 'rest' as const },
      reason: '',
      outcome: '休息并恢复精力',
      experience: { before: { ...terrW.agent, x: 10, y: 5 }, after: { ...terrW.agent, x: 10, y: 5 } },
    })),
    // 在 (10,5) 紧邻躲过一次扑空（0 咬伤），距未访苔岩(9,3) 3 格
    {
      tick: 25,
      action: { type: 'sprint' as const, dx: 0, dy: 1 },
      reason: '',
      outcome: '疾奔（山猫扑向刚才的落脚处，扑空了）',
      experience: { before: { ...terrW.agent, x: 10, y: 5 }, after: { ...terrW.agent, x: 10, y: 7 } },
      effects: { predatorMiss: { x: 10, y: 5 } },
    },
  ];
  const terr = summarizeTerritory(terrW, terrEvents);
  assert.ok(terr.verifiedSafe.some(v => v.place === '风铃小屋' && v.nextAction === 'west'), '自认安全区应附带返巢首步方向 nextAction');
  assert.ok(!terr.allRecords.some(r => r.place === '未访苔岩'), '未到访地标不得因远处扑空被误标为高频区');
  assert.ok(!terr.predatorHotspots.some(h => h.place === '暖坡浆果丛'), '高安稳休息且 0 咬伤地点不得因单次扑空被误标为高频区');

  // 5) 巡航安全唤醒：残血(<=35)、时间转折步(stepInDay=10 午后日斜)或迈入高频区邻域时，必须交还模型而非盲目巡航
  let calls = 0;
  const fakeFetcher = (async () => {
    calls++;
    return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"east"}' } }));
  }) as typeof fetch;
  const brain = new ModelBrain({ life, fetcher: fakeFetcher, cruiseSteps: 4, separateForageGoal: false });
  const cruiseBase = initialWorld({
    width: 14,
    height: 6,
    places: [{ x: 10, y: 3, name: '远处果丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 25, energy: 80, curiosity: 20, food: 0, health: 90 },
  });
  cruiseBase.tick = LATE_AFTERNOON_START_TICK; // 刚跨入午后日斜
  cruiseBase.environment = { season: 'autumn', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
  const learning = { facts: [], recentMoves: [], immediateReversals: 0, goal: { x: 10, y: 3, selectedAt: 5, source: 'ollama' as const, stalledMoves: 0, bestDistance: 6 } };
  const wakeAtLateAfternoon = await brain.decide(cruiseBase, [], undefined, [], learning, [], [], [], [], new Map());
  assert.equal(calls, 1, '跨入午后日斜转折步时应唤醒模型而非盲目巡航');
  assert.ok(!wakeAtLateAfternoon.cruise);

  const woundedCruise = structuredClone(cruiseBase);
  woundedCruise.tick = 6;
  woundedCruise.agent.health = 30;
  const wakeWounded = await brain.decide(woundedCruise, [], undefined, [], learning, [], [], [], [], new Map());
  assert.equal(calls, 2, '残血(HP<=35)时禁止无脑巡航，必须唤醒模型');
  assert.ok(!wakeWounded.cruise);
});

test('V3.2 方案B 独立实时世界时钟、思考漂移对齐、后台非阻塞反思与夜间安眠续睡', async () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0, visionRadius: 3 };

  // 1) advanceWorldClock 纯规则校验：时间/昼夜/植物推进，+1 温和代谢、0 免费精力、不重复扣脚下泥潭/饿伤、不污染 rests/verifiedSafe
  const w0 = initialWorld({
    width: 10,
    height: 6,
    places: [
      { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
      { x: 6, y: 2, name: '浆果丛', food: 0, capacity: 2, foodRegrowEveryTicks: 1 },
      { x: 5, y: 2, name: '泥沼黑莓丛', food: 1, capacity: 2, hazard: { energy: 4, hunger: 4 } },
    ],
    agent: { name: '小鹿', x: 5, y: 2, hunger: 20, energy: 40, curiosity: 10, food: 0, health: 100 },
  });
  w0.tick = NIGHT_START_TICK - 1; // 黄昏最后一刻 -> 下一步自然入夜
  w0.environment = { season: 'spring', daylight: 'dusk', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
  const clockStep = advanceWorldClock(w0, life);
  assert.equal(clockStep.world.tick, NIGHT_START_TICK);
  assert.equal(clockStep.world.environment?.daylight, 'night', '独立世界时钟应推动昼夜自然演进');
  assert.equal(clockStep.world.places[1]!.food, 1, '独立世界时钟应推动植物自然再生');
  assert.equal(clockStep.world.agent.hunger, 21, '驻足等待代谢应温和增长 +1');
  assert.equal(clockStep.world.agent.energy, 40, '独立世界时钟绝不白送精力，且不在思考等待时重复扣脚下泥潭伤害');
  assert.equal(clockStep.event.effects?.hazard, undefined, '思考等待时的独立世界时钟不得重复结算脚下地形险地');
  assert.equal(clockStep.event.cognition?.source, 'clock');

  // 极饿(100)在食源脚下思考时，独立时钟亦不额外扣饿伤导致莫名暴毙
  const starvingWait = structuredClone(w0);
  starvingWait.agent.hunger = 100;
  starvingWait.agent.health = 50;
  const starvingClock = advanceWorldClock(starvingWait, life);
  assert.equal(starvingClock.world.agent.health, 50, '独立时钟不得在模型思考间隙额外扣顶格饥饿掉血');

  const clockStore = new Store(':memory:');
  try {
    clockStore.initialize(w0);
    clockStore.save(clockStep.world, clockStep.event);
    const clk2 = advanceWorldClock(clockStep.world, life);
    clockStore.save(clk2.world, clk2.event);
    assert.equal(clockStore.lifetimeStats().rests, 0, '自然时钟事件不得误计入安稳休息次数');
    assert.equal(clockStore.territory(clk2.world).verifiedSafe.length, 0, '原地等待触发的自然时钟不得把草地误标成自认安全区');
  } finally {
    clockStore.close();
  }

  // 2) WorldController 独立实时世界时钟（V4.0）：模型慢思考 260ms 期间历法时钟(60ms)连续推进 worldTimeMinutes，零伪造 clock 日记事件，模型返回后无缝落盘无报错
  const liveStore = new Store(':memory:');
  try {
    const startW = initialWorld({
      width: 10,
      height: 6,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 4, y: 2, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
    });
    startW.worldTimeMinutes = 390; // 06:30 清晨
    startW.clockCarryMinutes = 0;
    startW.clockEcoTicks = 0;
    startW.environment = { season: 'spring', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
    liveStore.initialize(startW);
    const liveSettings = structuredClone(DEFAULT_SETTINGS);
    liveSettings.life = life;
    liveSettings.clock.realSecondsPerGameDay = 60;
    liveSettings.run.intervalMs = 50;
    let decideCalls = 0;
    const slowBrain: Brain = {
      model: 'mock-slow',
      async decide() {
        decideCalls += 1;
        await new Promise(r => setTimeout(r, 240));
        return { action: { type: 'move', dx: 1, dy: 0 }, choice: 'east', reason: '慢思考后向东走', model: 'mock-slow', latencyMs: 240 };
      },
    };
    const controller = new WorldController(
      liveStore,
      liveSettings,
      slowBrain,
      undefined,
      undefined,
      undefined,
      undefined,
      'expedition',
      undefined,
      { worldClockIntervalMs: 60 },
    );
    controller.start();
    await new Promise(r => setTimeout(r, 340));
    await controller.close();
    const snap = controller.snapshot();
    assert.equal(snap.simulation.error, null, '思考期间独立世界时钟推进与模型返回对齐不得报错');
    assert.ok((snap.world.worldTimeMinutes ?? 0) > 394, `慢思考期间独立世界时钟应连续推进 worldTimeMinutes（实际=${snap.world.worldTimeMinutes}）`);
    assert.equal(snap.world.tick, 1, '独立世界时钟推进不得虚增小鹿动作步数 tick');
    assert.equal(snap.events.some(e => e.cognition?.source === 'clock'), false, 'V4.0 不应再向日记写入任何伪造 clock 事件');
    assert.ok(snap.events.some(e => e.cognition?.source === 'ollama'), '慢思考返回的模型决策应成功落盘');
    assert.ok(decideCalls >= 1);
  } finally {
    liveStore.close();
  }

  // 3) 夜间安全区自主入睡后的安眠续睡巡航：黑夜 0ms 续睡，天一亮(daylight=day)立刻唤醒模型出门觅食
  let sleepCalls = 0;
  const sleepBrain = new ModelBrain({
    life,
    cruiseSteps: 4,
    separateForageGoal: false,
    fetcher: (async () => {
      sleepCalls += 1;
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"east"}' } }));
    }) as typeof fetch,
  });
  const nightW = initialWorld({
    width: 10,
    height: 6,
    places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 28, energy: 100, curiosity: 30, food: 0, health: 90 },
  });
  nightW.tick = NIGHT_START_TICK + 2;
  nightW.environment = { season: 'spring', daylight: 'night', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
  const prevRestExp = [{
    tick: NIGHT_START_TICK + 2,
    action: { type: 'rest' as const },
    outcome: '休息并恢复精力（在安全处静卧反刍过夜：代谢放缓，饥饿仅+1）',
    before: { ...nightW.agent },
    after: { ...nightW.agent },
  }];
  const asleep = await sleepBrain.decide(nightW, [], undefined, prevRestExp, undefined, [], [], [], [], new Map());
  assert.equal(sleepCalls, 0, '夜间在安全区已自主入睡且安全不饿时应零延迟安眠续睡');
  assert.equal(asleep.action.type, 'rest');
  assert.equal(asleep.cruise, true);

  const dawnW = structuredClone(nightW);
  dawnW.tick = DAY_CYCLE_TICKS;
  dawnW.environment = { season: 'spring', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
  const wokeAtDawn = await sleepBrain.decide(dawnW, [], undefined, [{ ...prevRestExp[0]!, tick: DAY_CYCLE_TICKS }], undefined, [], [], [], [], new Map());
  assert.equal(sleepCalls, 1, '清晨天亮(daylight=day)必须立即唤醒模型出门觅食');
  assert.ok(!wokeAtDawn.cruise);
});
