import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import {
  advance,
  advanceWorldTime,
  AWAKE_HUNGER_INTERVAL_MINUTES,
  choices,
  DEFAULT_START_MINUTE,
  DEFAULT_WORLD_CLOCK_SETTINGS,
  describeBodyState,
  ensureWorldClock,
  EXERTION_EXTRA_HUNGER,
  FOOD_PROFILES,
  foodRoutingHungerThreshold,
  growthMilestones,
  growthProgressOf,
  growthRateForBody,
  growthStageOf,
  initialWorld,
  MINUTES_PER_DAY,
  NEW_TILE_CURIOSITY_RELIEF,
  perceive,
  SATIATED_HUNGER_BELOW,
  worldClockOf,
} from '../src/world/world.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import {
  buildOnlineGateDeck,
  extractLivePainTrace,
  runNocturnalOnlineRsi,
} from '../src/mind-rsi/online-rsi.ts';
import { judgeLifesaveAction } from '../src/mind-rsi/lifesave.ts';
import { Store } from '../src/storage/store.ts';
import { WorldController } from '../src/web/controller.ts';
import { compactDecisionRequest, decisionRequest, type Brain } from '../src/agent/brain.ts';
import { goalCandidates } from '../src/agent/learning.ts';
import { eventFactInput } from '../src/experience/facts.ts';
import { describePattern, ExperienceStore } from '../src/experience/store.ts';

test('V5.1 时钟驱动饥饿代谢与模型速度解耦：快慢模型每日总消耗一致，约 3 顿饭即可饱腹玩耍', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const, visionRadius: 3 };
  const makeDayWorld = () => {
    const base = initialWorld({
      width: 14,
      height: 7,
      places: [
        { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
        { x: 4, y: 2, name: '林间浆果丛', food: 4, capacity: 4, foodKind: 'summer_berry' },
      ],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 10, energy: 90, curiosity: 20, food: 0, health: 100 },
    });
    return ensureWorldClock(base, DEFAULT_SETTINGS.clock, { syncEnvironment: true });
  };

  // 对比慢模型（白天 20 步）与快模型（白天 100 步）经过完全相同的 13h 白昼 + 11h 安全区安眠
  const runDayWithSteps = (daySteps: number) => {
    let w = makeDayWorld();
    const minutesPerStep = (13 * 60) / daySteps;
    for (let i = 0; i < daySteps; i++) {
      const moved = advance(w, { type: 'move', dx: i % 2 === 0 ? 1 : -1, dy: 0 }, '自由玩耍', life, {
        clock: DEFAULT_SETTINGS.clock,
        advanceClockMinutes: 0,
      });
      w = advanceWorldTime(moved.world, minutesPerStep, life, DEFAULT_SETTINGS.clock, { sleepMode: 'none' }).world;
      w.agent.energy = 80; // 排除精力耗尽透支
    }
    const duskHunger = w.agent.hunger;
    // 夜间 11 小时安全区反刍安眠
    w = advanceWorldTime(w, 11 * 60, life, DEFAULT_SETTINGS.clock, { sleepMode: 'sanctuary' }).world;
    return { duskHunger, endHunger: w.agent.hunger };
  };

  const slowModel = runDayWithSteps(20);
  const fastModel = runDayWithSteps(100);
  assert.equal(slowModel.duskHunger, fastModel.duskHunger, '清醒白天基础饥饿消耗必须与动作步数完全解耦');
  assert.equal(slowModel.endHunger, fastModel.endHunger, '24 小时总饥饿消耗必须与模型快慢无关');
  const total24hGain = fastModel.endHunger - 10;
  assert.ok(total24hGain >= 42 && total24hGain <= 52, `24 小时纯基础代谢应约 46 点（实际 ${total24hGain}）`);
  assert.equal(Math.floor((13 * 60) / AWAKE_HUNGER_INTERVAL_MINUTES), 39);

  // 普通移动 +0 饥饿，剧烈疾奔额外 +1 饥饿
  let wSprint = makeDayWorld();
  wSprint.agent.x = 4;
  wSprint.agent.hunger = 30;
  wSprint.startledUntilTick = 5;
  const normalMove = advance(wSprint, { type: 'move', dx: 1, dy: 0 }, '散步', life, { advanceClockMinutes: 0 });
  assert.equal(normalMove.world.agent.hunger, 30, '时钟模式下普通散步不应额外增加饥饿');
  const sprintMove = advance(wSprint, { type: 'sprint', dx: 1, dy: 0 }, '疾奔', life, { advanceClockMinutes: 0 });
  assert.equal(sprintMove.world.agent.hunger, 30 + EXERTION_EXTRA_HUNGER, '疾奔应产生额外剧烈发力饥饿 +1');

  // 单顿浆果回复 28 饥饿，一天 2~3 顿即可轻松覆盖 24 小时需求
  assert.equal(FOOD_PROFILES.summer_berry.hungerRelief, 28);
  assert.equal(FOOD_PROFILES.autumn_nut.hungerRelief, 34);

  // 无 worldTimeMinutes 的传统世界 100% 保留旧 hungerPerTick 语义
  const legacy = initialWorld({
    width: 6,
    height: 6,
    places: [{ x: 2, y: 2, name: '小屋', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
  });
  const legacyMove = advance(legacy, { type: 'move', dx: 1, dy: 0 }, '旧世界一步', life);
  assert.equal(legacyMove.world.agent.hunger, 20 + life.hungerPerTick);
});

test('V5.1 6 天一季与营养门控月龄成长：健康饱腹按 10/18 月龄正常长角，极饿重伤期间发育停滞', () => {
  assert.equal(DEFAULT_WORLD_CLOCK_SETTINGS.daysPerSeason, 6);
  const ms = growthMilestones(DEFAULT_SETTINGS.clock);
  assert.equal(ms.daysPerYear, 24);
  assert.equal(ms.yearlingDays, 20);
  assert.equal(ms.stagDays, 36);

  assert.equal(growthRateForBody(30, 100), 1);
  assert.equal(growthRateForBody(70, 80), 0.5);
  assert.equal(growthRateForBody(88, 90), 0);
  assert.equal(growthRateForBody(20, 35), 0);

  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const };
  let healthy = ensureWorldClock(initialWorld({
    width: 8,
    height: 6,
    places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 20, energy: 90, curiosity: 10, food: 0, health: 100 },
  }), DEFAULT_SETTINGS.clock, { syncEnvironment: true });

  // 1) 严重饥饿（hunger=90）度过 10 天：发育停滞（growthDays 仍为 0，保持幼鹿）
  let starved = structuredClone(healthy);
  starved.agent.hunger = 90;
  for (let d = 0; d < 10; d++) {
    starved = advanceWorldTime(starved, MINUTES_PER_DAY, life, DEFAULT_SETTINGS.clock, { sleepMode: 'none' }).world;
    starved.agent.hunger = 90;
  }
  assert.equal(starved.growthDays, 0, '长期极度饥饿应停滞发育，不得白嫖长大');
  assert.equal(growthStageOf(starved, DEFAULT_SETTINGS.clock), 'fawn');
  assert.equal(growthProgressOf(starved, DEFAULT_SETTINGS.clock).nutritionStatus, 'stunted');

  // 2) 营养充沛度过 20 天（10 月龄）-> 自动晋升一岁成长鹿 yearling；再过 16 天（满 36 天 / 18 月龄）-> 成熟公鹿 stag
  for (let d = 0; d < 20; d++) {
    healthy.agent.hunger = 20;
    healthy = advanceWorldTime(healthy, MINUTES_PER_DAY, life, DEFAULT_SETTINGS.clock, { sleepMode: 'sanctuary' }).world;
  }
  assert.ok((healthy.growthDays ?? 0) >= 20);
  assert.equal(growthStageOf(healthy, DEFAULT_SETTINGS.clock), 'yearling');

  for (let d = 0; d < 16; d++) {
    healthy.agent.hunger = 20;
    healthy = advanceWorldTime(healthy, MINUTES_PER_DAY, life, DEFAULT_SETTINGS.clock, { sleepMode: 'sanctuary' }).world;
  }
  assert.ok((healthy.growthDays ?? 0) >= 36);
  assert.equal(growthStageOf(healthy, DEFAULT_SETTINGS.clock), 'stag');
  assert.equal(growthProgressOf(healthy, DEFAULT_SETTINGS.clock).progressPct, 100);

  // 精度校验：1000 次 1 秒实时心跳（每次 +2.4 游戏分钟 = 共 1.6667 天）零向上舍入漂移
  let precise = ensureWorldClock(initialWorld({
    width: 10,
    height: 6,
    places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 10, energy: 90, curiosity: 20, food: 0, health: 100 },
  }), DEFAULT_SETTINGS.clock, { syncEnvironment: true });
  for (let i = 0; i < 1000; i++) {
    precise.agent.hunger = 10;
    precise = advanceWorldTime(precise, 2.4, life, DEFAULT_SETTINGS.clock).world;
  }
  const expectedDays = (1000 * 2.4) / MINUTES_PER_DAY;
  assert.ok(Math.abs((precise.growthDays ?? 0) - expectedDays) < 0.002, `1000 次心跳成长日应精准等于 ${expectedDays.toFixed(4)}，实得 ${precise.growthDays}`);
});

test('V5.1 夜间在线 RSI 巩固：精准提取重复踩坑痛点、8 卡非退化门禁晋升并实时热重载，退化严格拒收', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-v5-1-orsi-'));
  try {
    const metaPath = join(dir, 'best-mind.json');
    const initialMind = new MetaBeliefStore();
    initialMind.save(metaPath);

    const world = ensureWorldClock(initialWorld({
      width: 14,
      height: 7,
      places: [
        { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
        { x: 5, y: 2, name: '低地泥沼', food: 2, capacity: 2, hazard: { energy: 12, hunger: 3 } },
      ],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 35, energy: 70, curiosity: 20, food: 0, health: 80 },
    }), DEFAULT_SETTINGS.clock, { syncEnvironment: true });
    world.tick = 12;

    // 构造重复踩进同一已知泥沼 3 次的真实痛点事件
    const repeatEvents = [1, 2, 3].map(t => ({
      tick: t,
      action: { type: 'move' as const, dx: 1, dy: 0 },
      reason: '试探',
      outcome: '移动到 (5, 2)（低地泥沼的危险在消耗身体：饥饿+3，精力-12）',
      experience: {
        before: { name: '小鹿', x: 4, y: 2, hunger: 40, energy: 70, curiosity: 20, food: 0, health: 80 },
        after: { name: '小鹿', x: 5, y: 2, hunger: 43, energy: 58, curiosity: 20, food: 0, health: 80 },
      },
      effects: { hazard: { place: '低地泥沼', x: 5, y: 2, extraHunger: 3, energyLoss: 12 } },
    }));

    const extracted = extractLivePainTrace(world, repeatEvents, []);
    assert.equal(extracted.hasActionablePain, true);
    assert.equal(extracted.repeatHazardHits, 2);
    assert.ok(extracted.trace.tacticalFindings.some(f => f.includes('重复踏入')));

    // 1) 无痛点直接跳过，零开销
    const calmResult = await runNocturnalOnlineRsi({
      trigger: 'sleep',
      world,
      events: [],
      settings: DEFAULT_SETTINGS,
      metaMind: initialMind,
      metaPath,
    });
    assert.equal(calmResult.status, 'skipped');
    assert.equal(initialMind.generation(), 0);

    // 准备 2 张轻量考卡以快速验证晋升与拒收两条分支
    const deck = buildOnlineGateDeck(DEFAULT_SETTINGS).slice(0, 2);
    assert.equal(deck.length, 2);

    // 2) 门禁通过：写入磁盘并热重载到 live metaMind
    const promoted = await runNocturnalOnlineRsi({
      trigger: 'sleep',
      world,
      events: repeatEvents,
      settings: DEFAULT_SETTINGS,
      metaMind: initialMind,
      metaPath,
      gateDeck: deck,
      patchProposer: async () => ({
        reasoning: '针对反复踩进已知泥沼补充跨图避险条款',
        add: [{
          statement: '对已亲历造成精力或健康损失的险地绝不反复踏入或贪食诱饵果，应绕行寻找安全食源',
          triggers: ['hazard', 'underfoot_hazard'],
          category: 'hazard_escape',
          confidence: 0.92,
        }],
        rewrite: [],
        retire: [],
      }),
      brainFactory: (_s, card) => ({
        model: 'mock-gate-pass',
        async decide(wCard) {
          const legal = choices(wCard, DEFAULT_SETTINGS.life);
          const pick = legal.find(c => judgeLifesaveAction(card, c.action, DEFAULT_SETTINGS).saved) ?? legal[0];
          return { action: pick.action, choice: pick.id, reason: 'gate', model: 'mock-gate-pass', latencyMs: 1 };
        },
      }),
    });
    assert.equal(promoted.status, 'promoted');
    assert.equal(promoted.generation, 1);
    assert.equal(initialMind.generation(), 1, '活体 metaMind 必须已实时热重载到第 1 代');
    assert.equal(initialMind.beliefs('active').length, 1);
    assert.equal(MetaBeliefStore.load(metaPath).generation(), 1, '磁盘 best-mind.json 必须原子落盘');

    // 3) 门禁退化拦截：候选得分低于基线 -> 严格拒收，绝不覆盖原法典
    let callIdx = 0;
    const rejected = await runNocturnalOnlineRsi({
      trigger: 'sleep',
      world,
      events: repeatEvents,
      settings: DEFAULT_SETTINGS,
      metaMind: initialMind,
      metaPath,
      gateDeck: deck,
      patchProposer: async () => ({
        reasoning: '测试退化补丁',
        add: [{
          statement: '遇到任何危险都原地休息不动',
          triggers: ['wildlife'],
          category: 'predator_escape',
          confidence: 0.8,
        }],
        rewrite: [],
        retire: [],
      }),
      brainFactory: (_s, card) => ({
        model: 'mock-gate-regress',
        async decide(wCard) {
          callIdx += 1;
          const legal = choices(wCard, DEFAULT_SETTINGS.life);
          // 前 N 次（基线）给出救命合法动作，后 N 次（候选）故意给出不救命的合法动作制造退化
          const isBaseline = callIdx <= deck.length;
          const pick = isBaseline
            ? (legal.find(c => judgeLifesaveAction(card, c.action, DEFAULT_SETTINGS).saved) ?? legal[0])
            : (legal.find(c => !judgeLifesaveAction(card, c.action, DEFAULT_SETTINGS).saved) ?? legal[0]);
          return { action: pick.action, choice: pick.id, reason: isBaseline ? 'base' : 'bad', model: 'mock', latencyMs: 1 };
        },
      }),
    });
    assert.equal(rejected.status, 'rejected');
    assert.equal(initialMind.generation(), 1, '退化补丁被拒后活体法典必须保持第 1 代不变');
    assert.equal(MetaBeliefStore.load(metaPath).generation(), 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V5.1 WorldController 端到端：安全区入夜自动触发梦境 RSI 巩固并投影 growthView 与 onlineRsiView', async () => {
  const store = new Store(':memory:');
  try {
    let w = initialWorld({
      width: 10,
      height: 6,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 25, energy: 70, curiosity: 10, food: 0, health: 90 },
    });
    w.tick = 10;
    w.worldTimeMinutes = 22 * 60; // 夜晚 22:00
    w.clockCarryMinutes = 0;
    w.clockEcoTicks = 10;
    w.growthDays = 2.5;
    w.environment = { season: 'spring', daylight: 'night', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
    store.initialize(w);

    const metaMind = new MetaBeliefStore();
    const cfg = structuredClone(DEFAULT_SETTINGS);
    cfg.life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 };
    cfg.clock.realSecondsPerGameDay = 600;
    cfg.run.intervalMs = 40;

    let triggeredWith: string | null = null;
    const mockBrain: Brain = {
      model: 'mock-night',
      async decide() {
        return { action: { type: 'rest' }, choice: 'rest', reason: '入夜在小屋安眠', model: 'mock-night', latencyMs: 1 };
      },
    };
    const ctrl = new WorldController(
      store,
      cfg,
      mockBrain,
      undefined,
      undefined,
      undefined,
      undefined,
      'expedition',
      metaMind,
      {
        worldClockIntervalMs: 50,
        onlineRsi: true,
        onlineRsiRunner: async (opts) => {
          triggeredWith = opts.trigger;
          opts.metaMind.add({
            statement: '避开已知有害险地，不要反复踏入同一泥沼',
            triggers: ['hazard'],
            category: 'hazard_escape',
            confidence: 0.9,
          }, { generation: 1, canCarry: false });
          opts.metaMind.setMetadata({ generation: 1 });
          return {
            enabled: true,
            running: false,
            status: 'promoted',
            trigger: opts.trigger,
            generation: 1,
            previousGeneration: 0,
            added: 1,
            rewritten: 0,
            retired: 0,
            gateBefore: { saved: 8, total: 8 },
            gateAfter: { saved: 8, total: 8 },
            summary: '夜间梦境巩固晋升至第 1 代',
            updatedAt: new Date().toISOString(),
          };
        },
      },
    );

    ctrl.start();
    await new Promise(r => setTimeout(r, 250));
    await ctrl.close();

    assert.equal(triggeredWith, 'sleep', '安全区入夜安眠应自动触发夜间梦境 RSI 巩固');
    const snap = ctrl.snapshot();
    assert.equal(snap.onlineRsiView.status, 'promoted');
    assert.equal(snap.onlineRsiView.generation, 1);
    assert.equal(metaMind.generation(), 1, '热重载后活体 metaMind 应立即升至第 1 代');
    assert.equal(snap.growthView.stage, 'fawn');
    assert.ok(snap.growthView.growthDays >= 2.5);
    assert.equal(snap.growthView.nutritionStatus, 'thriving');
  } finally {
    store.close();
  }
});

test('V5.2 午后日斜（16:17）满精力安全歇息自动切入静卧安眠，杜绝原地空刷 LLM', async () => {
  const store = new Store(':memory:');
  try {
    let w = initialWorld({
      width: 10,
      height: 6,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 12, energy: 96, curiosity: 40, food: 0, health: 100 },
    });
    w.tick = 10;
    w.worldTimeMinutes = 16 * 60 + 20; // 午后 16:20（approachingNight=true, daylight='day'）
    w.clockCarryMinutes = 0;
    w.clockEcoTicks = 10;
    w.environment = { season: 'spring', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
    store.initialize(w);

    const cfg = structuredClone(DEFAULT_SETTINGS);
    cfg.life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 };
    cfg.clock.realSecondsPerGameDay = 600;
    cfg.run.intervalMs = 30;

    let decideCalls = 0;
    const mockBrain: Brain = {
      model: 'mock-afternoon',
      async decide() {
        decideCalls += 1;
        return { action: { type: 'rest' }, choice: 'rest', reason: '午后归巢歇脚', model: 'mock-afternoon', latencyMs: 1 };
      },
    };
    const ctrl = new WorldController(
      store, cfg, mockBrain,
      undefined, undefined, undefined, undefined, 'expedition', undefined,
      { worldClockIntervalMs: 40, onlineRsi: false },
    );
    ctrl.start();
    await new Promise(r => setTimeout(r, 220));
    const midSnap = ctrl.snapshot();
    await ctrl.close();

    assert.equal(decideCalls, 1, `午后满精力歇脚后应直接切入静卧安眠，只调用 1 次模型（实调 ${decideCalls} 次）`);
    assert.equal(midSnap.clockView.sleeping, true);
    assert.equal(midSnap.clockView.sleepMode, 'sanctuary');
  } finally {
    store.close();
  }
});

test('V5.3 打破原地绕圈：新格自然释放好奇并记录经验事实、饱腹时解除旧果丛磁吸、客观呈现近 12 步活动范围', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const, visionRadius: 3 };
  let w = ensureWorldClock(initialWorld({
    width: 14,
    height: 10,
    places: [
      { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
      { x: 10, y: 8, name: '外林野莓丛', food: 2, capacity: 2, foodKind: 'summer_berry' },
    ],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 10, energy: 85, curiosity: 80, food: 0, health: 100 },
  }), DEFAULT_SETTINGS.clock, { syncEnvironment: true });
  w.visits['10,8'] = 5;

  // 1) 踏上全新未访格自然满足好奇，重返旧格则不减好奇；经验系统如实记录好奇变化，不把拓荒误判成零收益
  const expStore = new ExperienceStore();
  const bodyBefore = describeBodyState(w, life);
  assert.match(bodyBefore.summary, /好奇心旺盛\(80\/100\)/);
  const stepNew = advance(w, { type: 'move', dx: 1, dy: 0 }, '向东踏入新草地', life, { advanceClockMinutes: 0 });
  assert.equal(stepNew.world.agent.curiosity, 80 - NEW_TILE_CURIOSITY_RELIEF + life.curiosityPerTick);
  const newFact = expStore.record(eventFactInput(w, stepNew.event, life));
  assert.ok((newFact.effect.curiosityDelta ?? 0) < 0, '踏入新格应记录负的 curiosityDelta');
  const patternText = expStore.patterns().map(describePattern).join(' ');
  assert.match(patternText, /好奇-\d+/, '经验模式应客观呈现踏入新地带来的好奇满足');

  const stepBack = advance(stepNew.world, { type: 'move', dx: -1, dy: 0 }, '退回已访格', life, { advanceClockMinutes: 0 });
  assert.equal(stepBack.world.agent.curiosity, stepNew.world.agent.curiosity + life.curiosityPerTick, '重返旧格不应释放好奇');
  const oldFact = expStore.record(eventFactInput(stepNew.world, stepBack.event, life));
  assert.equal(oldFact.effect.curiosityDelta, undefined);

  // 2) V5 时钟世界下，还不饿（hunger < 0.7 * hungryAt = 42）时，回忆里的旧果丛不附带 nextAction 磁吸，视野外高频回访旧果丛也不塞进 goalCandidates
  const learning = {
    facts: [{ x: 10, y: 8, place: '外林野莓丛', lastFoodRemaining: 2, lastTick: 10, explorations: 3 }],
    recentMoves: [],
    immediateReversals: 0,
    recentArea: { moves: 8, uniqueCells: 4, spanTiles: 2 },
    goal: null,
  };
  const memories = [{ tick: 10, x: 10, y: 8, place: '外林野莓丛', foodRemaining: 2, distance: 14 }];
  const threshold = foodRoutingHungerThreshold(w, life);
  assert.equal(threshold, 42);
  w.agent.hunger = 21; // 远高于 20 但仍远未饥饿
  const fullReq = JSON.parse(decisionRequest(w, memories, { life, learning }).messages[1].content);
  const fullSys = decisionRequest(w, memories, { life, learning }).messages[0].content;
  assert.match(fullSys, /curiosity/);
  assert.match(fullSys, /sightByDir/);
  assert.match(fullSys, /recentArea/);
  assert.equal(fullReq.memories[0].nextAction, undefined, 'V5 时钟世界在饥饿 21（还不算饿）时不应附带强制指向旧果丛的 nextAction');
  assert.deepEqual(fullReq.learning.recentArea, { moves: 8, uniqueCells: 4, spanTiles: 2 });
  assert.ok(fullReq.observation.sightByDir, 'visionRadius>=2 应提供四向客观视野摘要 sightByDir');
  assert.match(fullReq.observation.sightByDir.east, /未踏足/);
  assert.equal(perceive(w, { ...life, visionRadius: 1 }).sightByDir, undefined, 'visionRadius=1 不输出 sightByDir');
  const compactReq = JSON.parse(compactDecisionRequest(w, memories, { life, learning }).messages[1].content);
  assert.deepEqual(compactReq.recentArea, { moves: 8, uniqueCells: 4, spanTiles: 2 });
  const satiatedGoals = goalCandidates(w, learning, life);
  assert.equal(satiatedGoals.some(c => c.id === '10,8'), false, '还不饿时不应把反复回访过的视野外旧果丛塞进 goalCandidates');

  // 饥饿接近进食线（>= 42）后，正常恢复果丛路由与目标候选
  w.agent.hunger = threshold;
  const hungryReq = JSON.parse(decisionRequest(w, memories, { life, learning }).messages[1].content);
  assert.equal(hungryReq.memories[0].nextAction, 'east');
  assert.equal(goalCandidates(w, learning, life).some(c => c.id === '10,8'), true);

  // 传统无时钟世界保持 SATIATED_HUNGER_BELOW(20) 门槛向后兼容
  const legacyW = initialWorld();
  assert.equal(foodRoutingHungerThreshold(legacyW, life), SATIATED_HUNGER_BELOW);

  // 3) Store.learning 客观统计近 12 步内局部活动范围（recentArea）
  const store = new Store(':memory:');
  try {
    let cur = ensureWorldClock(initialWorld({
      width: 10,
      height: 10,
      places: [{ x: 4, y: 4, name: '小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 4, y: 4, hunger: 10, energy: 90, curiosity: 50, food: 0, health: 100 },
    }), DEFAULT_SETTINGS.clock, { syncEnvironment: true });
    store.initialize(cur);
    const loopDirs = [
      { dx: 1, dy: 0 }, { dx: 0, dy: 1 }, { dx: -1, dy: 0 }, { dx: 0, dy: -1 },
      { dx: 1, dy: 0 }, { dx: 0, dy: 1 }, { dx: -1, dy: 0 }, { dx: 0, dy: -1 },
    ];
    for (const d of loopDirs) {
      const res = advance(cur, { type: 'move', dx: d.dx, dy: d.dy }, '小圈漫步', life, { advanceClockMinutes: 0 });
      store.save(res.world, res.event);
      cur = res.world;
    }
    const ctx = store.learning(cur);
    assert.deepEqual(ctx.recentArea, { moves: 8, uniqueCells: 4, spanTiles: 1 });
  } finally {
    store.close();
  }
});
