import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_SETTINGS, validateSettings } from '../src/config/settings.ts';
import {
  advance,
  advanceWorldTime,
  applyEnvironmentPatch,
  choices,
  DEFAULT_START_MINUTE,
  describeBodyState,
  describeWorldClock,
  ECO_STEP_MINUTES,
  ensureWorldClock,
  FREEZING_TEMP_C,
  growthStageOf,
  initialWorld,
  LIGHT_SLEEP_TIME_MULTIPLIER,
  MINUTES_PER_DAY,
  perceive,
  worldClockOf,
} from '../src/world/world.ts';
import { generateProceduralForest } from '../src/world/procedural-forest.ts';
import { advancePredatorAmbientPatrol, advanceWildlife } from '../src/world/predators.ts';
import { Store } from '../src/storage/store.ts';
import { WorldController } from '../src/web/controller.ts';
import { beliefQueryContext } from '../src/app/runtime.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import type { Brain } from '../src/agent/brain.ts';

test('V4.0/V5.1 独立历法时钟：24天压缩年（6天/季）与365天真实年、24节气、四季昼长与太阳高度角连续变化', () => {
  // 1) 默认压缩历法（V5.1 daysPerSeason=6 -> 24天/年，映射 365 日与 24 节气）
  const springStart = describeWorldClock(DEFAULT_START_MINUTE); // 第1年 春季第1天 06:30
  assert.equal(springStart.year, 1);
  assert.equal(springStart.season, 'spring');
  assert.equal(springStart.solarTerm, '立春');
  assert.equal(springStart.calendarDay365, 1);
  assert.equal(springStart.timeText, '06:30');
  assert.equal(springStart.daylight, 'day');
  assert.ok(springStart.ambientTempC > FREEZING_TEMP_C, `立春清晨不应误判严寒（实际 ${springStart.ambientTempC}°C）`);

  // 夏至正午：昼长更长、太阳高度角最高、气温最暖
  const summerNoon = describeWorldClock((6 + 3) * MINUTES_PER_DAY + 13 * 60);
  assert.equal(summerNoon.season, 'summer');
  assert.equal(summerNoon.sunriseHour, 5.0);
  assert.equal(summerNoon.sunsetHour, 19.5);
  assert.ok(summerNoon.solarElevation > 0.9, `盛夏正午太阳高度应接近顶点（实际 ${summerNoon.solarElevation}）`);
  assert.ok(summerNoon.ambientTempC >= 24, `盛夏午后应温暖（实际 ${summerNoon.ambientTempC}°C）`);

  // 冬至寒夜：昼短夜长、太阳沉到地平线下、气温零下
  const winterMidnight = describeWorldClock((18 + 3) * MINUTES_PER_DAY + 23 * 60, { weather: 'snow' });
  assert.equal(winterMidnight.season, 'winter');
  assert.equal(winterMidnight.sunriseHour, 7.5);
  assert.equal(winterMidnight.sunsetHour, 17.0);
  assert.ok(winterMidnight.solarElevation < -0.5, `寒冬深夜太阳应在地平线下（实际 ${winterMidnight.solarElevation}）`);
  assert.ok(winterMidnight.ambientTempC <= -6, `寒冬雪夜应刺骨零下（实际 ${winterMidnight.ambientTempC}°C）`);

  // 跨年：24 天后进入第 2 年春季
  const year2 = describeWorldClock(24 * MINUTES_PER_DAY + 10 * 60);
  assert.equal(year2.year, 2);
  assert.equal(year2.season, 'spring');
  assert.equal(year2.dayOfYear, 1);

  // 2) 真实 365 天配置（daysPerSeason=91）同样精准映射 24 节气与年历
  const realAutumn = describeWorldClock(182 * MINUTES_PER_DAY + 15 * 60 + 30, { clock: { daysPerSeason: 91 } });
  assert.equal(realAutumn.year, 1);
  assert.equal(realAutumn.season, 'autumn');
  assert.equal(realAutumn.solarTerm, '立秋');
  assert.equal(realAutumn.phase, 'late_afternoon');
  assert.equal(realAutumn.approachingNight, true);

  // 3) settings.clock 校验生效
  const bad = structuredClone(DEFAULT_SETTINGS);
  bad.clock.realSecondsPerGameDay = 5;
  assert.throws(() => validateSettings(bad), /clock\.realSecondsPerGameDay/);
});

test('V4.0 体感温度微气候、纯感官感知（零数字倒计时泄漏）与 freezing_cold 信念触发', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0, visionRadius: 3 };
  let w = initialWorld({
    width: 14,
    height: 7,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 9, y: 3, name: '背风林坞', food: 0, capacity: 0, sanctuary: { radius: 1, kind: 'glade' } },
    ],
    agent: { name: '小鹿', x: 6, y: 3, hunger: 30, energy: 70, curiosity: 20, food: 0, health: 80 },
  });
  // 设定为寒冬第 5 天 22:00 暴雪夜
  w.worldTimeMinutes = 28 * MINUTES_PER_DAY + 22 * 60;
  w.clockEcoTicks = 0;
  w.clockCarryMinutes = 0;
  w = applyEnvironmentPatch(w, { season: 'winter', daylight: 'night', weather: 'snow', cottageLampOn: true, manualOverride: true });

  // 露天极寒 vs 天然安全区(+5°C) vs 暖灯小屋(+9°C)
  const outdoorClk = worldClockOf(w);
  assert.ok(outdoorClk.feltTempC <= -6, `寒冬雪夜露天体感应显著低于 0°C（实际 ${outdoorClk.feltTempC}°C）`);
  const naturalW = structuredClone(w);
  naturalW.agent.x = 9;
  const naturalClk = worldClockOf(naturalW);
  assert.equal(naturalClk.feltTempC - outdoorClk.feltTempC, 5, '天然避风安全区应比露天暖和 +5°C');

  const cottageW = structuredClone(w);
  cottageW.agent.x = 2;
  const cottageClk = worldClockOf(cottageW);
  assert.equal(cottageClk.feltTempC - outdoorClk.feltTempC, 9, '亮起暖灯的小屋旁应比露天暖和 +9°C');

  // 严寒露天触发 freezing_cold 法典检索
  const outdoorCtx = beliefQueryContext(w, life);
  assert.equal(outdoorCtx.freezingCold, true);
  const codex = new MetaBeliefStore();
  codex.add({ statement: '空气刺骨严寒时应减少露天长途奔波，优先靠近避风安全处或暖灯小屋', triggers: ['freezing_cold'], confidence: 0.9 }, { generation: 4, canCarry: false });
  assert.equal(codex.select(2, outdoorCtx).length, 1);

  // 绝不向小鹿泄露数字钟表时间、天数或步数倒计时
  const autumnLate = structuredClone(w);
  autumnLate.worldTimeMinutes = 16 * MINUTES_PER_DAY + 15 * 60 + 40;
  autumnLate.environment = { season: 'autumn', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
  const perceived = perceive(autumnLate, life);
  const envJson = JSON.stringify(perceived.environment ?? {});
  assert.ok(!envJson.includes('ticksUntil'), 'perceive().environment 严禁泄露 ticksUntil 倒计时');
  assert.ok(!envJson.includes('stepInDay'), 'perceive().environment 严禁泄露 stepInDay');
  assert.ok(!envJson.includes('dayNumber'), 'perceive().environment 严禁泄露 dayNumber');
  assert.ok(!envJson.includes('15:40'), 'perceive().environment 严禁泄露人类数字时钟 15:40');
  assert.ok(perceived.environment?.sensory?.light.includes('太阳已西斜'));
  assert.equal(typeof perceived.environment?.sensory?.temperatureC, 'number');

  const body = describeBodyState(autumnLate, life);
  assert.ok(!/距黄昏 \d+ 步|距天黑 \d+ 步|第 \d+ 天/.test(body.summary), `bodyState.summary 不得包含数字倒计时或天数（实际：${body.summary}）`);
  assert.match(body.summary, /太阳已西斜|空气/);
});

test('V4.0 advanceWorldTime：时间独立于步数推进植物再生与昼夜，且支持安全区 4x 安眠快进日出自动苏醒', async () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0, visionRadius: 3 };

  // 1) 零 tick 递增下的生态再生与昼夜过渡
  let w = initialWorld({
    width: 10,
    height: 6,
    places: [
      { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
      { x: 5, y: 2, name: '浆果丛', food: 0, capacity: 2, foodRegrowEveryTicks: 1 },
    ],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 20, energy: 40, curiosity: 10, food: 0, health: 35 },
  });
  w = ensureWorldClock(w, DEFAULT_SETTINGS.clock, { syncEnvironment: true });
  // 设到春季夜晚 22:00
  w.worldTimeMinutes = 22 * 60;
  w.environment = { season: 'spring', daylight: 'night', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };

  // 模拟安全区安眠度过 9 个游戏小时（22:00 -> 次日 07:00 日出后），步数 tick 始终保持 0！
  let cur = w;
  let woke = false;
  for (let i = 0; i < 18; i++) {
    const res = advanceWorldTime(cur, ECO_STEP_MINUTES, life, DEFAULT_SETTINGS.clock, { sleepingInSanctuary: true });
    cur = res.world;
    if (res.wokeAtDawn) {
      woke = true;
      break;
    }
  }
  assert.equal(woke, true, '安全区安眠跨越清晨日出时应触发 wokeAtDawn');
  assert.equal(cur.tick, 0, '独立世界时钟推进绝不篡改小鹿动作步数 tick');
  assert.equal(cur.environment?.daylight, 'day');
  assert.ok((cur.clockEcoTicks ?? 0) >= 15, '生态刻度应随世界时间正常递增');
  assert.equal(cur.places[1]!.food, 2, '小鹿安眠期间林间果丛应随世界时间自然长满');
  assert.equal(cur.agent.energy, 100, '一整夜安全区安眠应将精力恢复满格');
  assert.ok(cur.agent.hunger < 35, `安全区安眠一整夜代谢应极缓（实际饥饿 ${cur.agent.hunger}）`);
  assert.ok((cur.agent.health ?? 0) > 45, `重伤安全区安眠应持续回血（实际健康 ${cur.agent.health}）`);

  // 2) 实机动作传 advanceClockMinutes=0 不跳变太阳；离线评估传默认 minutesPerEvalStep=30 正常推进时钟
  const liveStep = advance(cur, { type: 'rest' }, '实机一步', life, { clock: DEFAULT_SETTINGS.clock, advanceClockMinutes: 0 });
  assert.equal(liveStep.world.worldTimeMinutes, cur.worldTimeMinutes, '实机模式下小鹿行动不得跳变世界时钟');
  assert.equal(liveStep.world.tick, 1);
  const evalStep = advance(cur, { type: 'rest' }, '离线一步', life, { clock: DEFAULT_SETTINGS.clock });
  assert.equal(evalStep.world.worldTimeMinutes, cur.worldTimeMinutes! + DEFAULT_SETTINGS.clock.minutesPerEvalStep, '离线评估应按 minutesPerEvalStep 确定性推进时钟');

  // 3) WorldController 端到端验证：安全区入夜选 rest -> 自动 4x 安眠快进暂停模型调用 -> 日出自动苏醒重启模型
  const store = new Store(':memory:');
  try {
    let sleepWorld = initialWorld({
      width: 10,
      height: 6,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 20, energy: 50, curiosity: 10, food: 0, health: 80 },
    });
    // 设在春季凌晨 04:45（离日出 06:30 仅 105 游戏分钟），方便短时间实测日出自动苏醒！
    sleepWorld.worldTimeMinutes = 4 * 60 + 45;
    sleepWorld.clockCarryMinutes = 0;
    sleepWorld.clockEcoTicks = 0;
    sleepWorld.environment = { season: 'spring', daylight: 'night', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
    store.initialize(sleepWorld);

    const cfg = structuredClone(DEFAULT_SETTINGS);
    cfg.life = life;
    cfg.clock.realSecondsPerGameDay = 10; // 10s = 1440min -> 1s = 144min -> 4x = 576min/s -> 105min 仅需 ~0.2s！
    cfg.clock.sleepTimeMultiplier = 4;
    cfg.run.intervalMs = 40;

    let nightRestCalls = 0;
    let morningWakeCalls = 0;
    let sawSleepingFlag = false;
    const sleepTestBrain: Brain = {
      model: 'mock-sleep',
      async decide(wNow) {
        const clk = worldClockOf(wNow, cfg.clock);
        if (clk.daylight !== 'day') {
          nightRestCalls += 1;
          return { action: { type: 'rest' }, choice: 'rest', reason: '天黑在小屋安眠', model: 'mock-sleep', latencyMs: 1 };
        }
        morningWakeCalls += 1;
        return { action: { type: 'move', dx: 1, dy: 0 }, choice: 'east', reason: '天亮出门觅食', model: 'mock-sleep', latencyMs: 1 };
      },
    };
    const controller = new WorldController(
      store,
      cfg,
      sleepTestBrain,
      undefined,
      undefined,
      undefined,
      undefined,
      'expedition',
      undefined,
      { worldClockIntervalMs: 40 },
    );
    controller.subscribe(ev => {
      if (ev.snapshot.clockView.sleeping) sawSleepingFlag = true;
    });
    controller.start();
    await new Promise(r => setTimeout(r, 420));
    await controller.close();
    const finalSnap = controller.snapshot();
    assert.equal(finalSnap.simulation.error, null);
    assert.equal(nightRestCalls, 1, '入夜在安全区自主选择 rest 后应立即进入安眠快进，黑夜期间不应反复刷模型调用');
    assert.equal(sawSleepingFlag, true, '安眠快进期间 clockView.sleeping 应广播为 true');
    assert.ok(morningWakeCalls >= 1, '天亮后必须自动结束安眠快进并唤醒模型出门觅食');
    assert.equal(finalSnap.clockView.daylight, 'day');
    assert.equal(finalSnap.clockView.sleeping, false);
    assert.equal(finalSnap.events.some(e => e.cognition?.source === 'clock'), false, '全程零伪造 clock 日记事件');
  } finally {
    store.close();
  }
});

test('V4.1 融合校验：真实历法年份驱动成长长角自卫、双档林间浅眠与东高地安全区覆盖', async () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 as const, visionRadius: 3 };

  // 1) 历法年份直接驱动三阶段成长（不再受 world.tick=0 束缚）与鹿角自卫
  const w = initialWorld({
    width: 22,
    height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 20, energy: 80, curiosity: 10, food: 0, health: 100 },
  });
  w.tick = 10;
  w.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70, lockTicks: 2 }];

  // 第 1 年春日 -> 幼鹿（不可顶角）
  w.worldTimeMinutes = DEFAULT_START_MINUTE;
  assert.equal(growthStageOf(w), 'fawn');
  assert.equal(choices(w, life).some(c => c.id === 'defend'), false);

  // 跨过首冬满 10 月龄（20 天后）-> 成长鹿（解锁短角前顶，耗 10 精、击退 1 步）
  w.worldTimeMinutes = 24 * MINUTES_PER_DAY + DEFAULT_START_MINUTE;
  assert.equal(growthStageOf(w), 'yearling');
  assert.equal(choices(w, life).some(c => c.id === 'defend'), true);
  const yearlingDefend = advance(w, { type: 'defend' }, '短角防卫', life);
  assert.equal(yearlingDefend.event.effects?.defense?.stage, 'yearling');
  assert.equal(yearlingDefend.event.effects?.defense?.energyCost, 10);

  // 满 18 月龄（36 天后）-> 成熟公鹿（解锁四尖挑角，耗 8 精、击退 3 步）
  w.worldTimeMinutes = 40 * MINUTES_PER_DAY + DEFAULT_START_MINUTE;
  assert.equal(growthStageOf(w), 'stag');
  const stagDefend = advance(w, { type: 'defend' }, '挑角自卫', life);
  assert.equal(stagDefend.event.effects?.defense?.stage, 'stag');
  assert.equal(stagDefend.event.effects?.defense?.energyCost, 8);
  assert.equal(stagDefend.event.effects?.defense?.retreatTicks, 3);

  // 2) 非安全区无危林间草窝的夜间 2.5× 轻眠与日出自动苏醒
  const store = new Store(':memory:');
  try {
    const camp = initialWorld({
      width: 14,
      height: 7,
      places: [{ x: 1, y: 2, name: '橡树小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 6, y: 2, hunger: 20, energy: 60, curiosity: 10, food: 0, health: 85 },
    });
    camp.worldTimeMinutes = 4 * 60 + 50; // 04:50 深夜
    camp.clockCarryMinutes = 0;
    camp.clockEcoTicks = 0;
    camp.environment = { season: 'spring', daylight: 'night', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
    store.initialize(camp);
    const cfg = structuredClone(DEFAULT_SETTINGS);
    cfg.life = { ...life, predators: 0 };
    cfg.clock.realSecondsPerGameDay = 10;
    cfg.run.intervalMs = 40;
    let sawLightSleep = false;
    let sawScale = 0;
    const controller = new WorldController(store, cfg, {
      model: 'mock-light-sleep',
      async decide(wNow) {
        const clk = worldClockOf(wNow, cfg.clock);
        if (clk.daylight !== 'day') {
          return { action: { type: 'rest' }, choice: 'rest', reason: '林间草窝歇息', model: 'mock-light-sleep', latencyMs: 1 };
        }
        return { action: { type: 'move', dx: 1, dy: 0 }, choice: 'east', reason: '天亮出发', model: 'mock-light-sleep', latencyMs: 1 };
      },
    }, undefined, undefined, undefined, undefined, 'expedition', undefined, { worldClockIntervalMs: 40 });
    controller.subscribe(ev => {
      if (ev.snapshot.clockView.sleepMode === 'light') {
        sawLightSleep = true;
        sawScale = ev.snapshot.clockView.timeScale;
      }
    });
    controller.start();
    await new Promise(r => setTimeout(r, 450));
    await controller.close();
    assert.equal(sawLightSleep, true, '非安全区无危林间草窝入夜休息应触发 light 浅眠快进');
    assert.equal(sawScale, LIGHT_SLEEP_TIME_MULTIPLIER);
    assert.equal(controller.snapshot().clockView.daylight, 'day');
  } finally {
    store.close();
  }

  // 3) 22x9 程序化大地图应生成 3 处紧凑天然安全区，且严格不包住任何食源点（防止“床头自助餐”）
  for (const seed of [2040, 2041, 2042, 2043, 2044]) {
    const gen = generateProceduralForest({ seed, layout: 'valley-anchored', preset: 'balanced', width: 22, height: 9 });
    const sanctuaries = gen.world.places.filter(p => Boolean(p.sanctuary));
    assert.ok(sanctuaries.length >= 2, `seed=${seed} 应至少有 2 处天然安全区`);
    for (const sp of sanctuaries) {
      assert.equal(sp.sanctuary!.radius, 1, `seed=${seed} 天然安全区 ${sp.name} 半径应保持紧凑 1 格`);
      const coveredFoods = gen.world.places.filter(
        p => p.capacity > 0 && Math.abs(p.x - sp.x) + Math.abs(p.y - sp.y) <= sp.sanctuary!.radius,
      );
      assert.equal(coveredFoods.length, 0, `seed=${seed} 天然安全区 ${sp.name}@(${sp.x},${sp.y}) 不得覆盖食源 ${coveredFoods.map(f => f.name).join(',')}`);
    }
  }

  // 4) 回归 seed=2041 山猫白天巡游死锁修复 + 实时领地巡游心跳 advancePredatorAmbientPatrol
  let prowler = initialWorld({
    width: 22,
    height: 9,
    places: [
      { x: 1, y: 2, name: '橡树小屋', food: 0, capacity: 0 },
      { x: 12, y: 5, name: '密林幽谷', food: 0, capacity: 0, sanctuary: { radius: 1, kind: 'glade' } },
      { x: 9, y: 2, name: '林荫浆果丛', food: 2, capacity: 2 },
      { x: 15, y: 6, name: '松林野栗丛', food: 2, capacity: 2 },
      { x: 17, y: 3, name: '山麓洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 1, y: 2, hunger: 58, energy: 80, curiosity: 10, food: 0, health: 100 },
  });
  prowler.environment = { season: 'spring', daylight: 'day', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: true };
  prowler.predators = [{ x: 17, y: 3, mode: 'watch', waypoint: 0, cooldown: 0, hunger: 70, stamina: 100 }];

  const visitedLynxCells = new Set<string>();
  for (let i = 0; i < 12; i++) {
    const next = structuredClone(prowler);
    next.tick += 1;
    advanceWildlife(prowler, next, {}, 'rest');
    prowler = next;
    visitedLynxCells.add(`${prowler.predators![0]!.x},${prowler.predators![0]!.y}`);
  }
  assert.ok(visitedLynxCells.size >= 4, `白天 (12,5) 有安全区时山猫仍应正常绕行巡视领地（实际仅踏足 ${visitedLynxCells.size} 格）`);
  assert.ok(prowler.predators![0]!.waypoint <= 12, `山猫航点不应原地死锁空转（实际 waypoint=${prowler.predators![0]!.waypoint}）`);

  // 实时领地巡游心跳：小鹿 tick 不动（思考/安全区安眠期间），山猫照常巡游且不递增 world.tick
  const beforeAmbientTick = prowler.tick;
  let ambientMoves = 0;
  for (let i = 0; i < 6; i++) {
    const res = advancePredatorAmbientPatrol(prowler, life);
    if (res.changed) {
      ambientMoves += 1;
      prowler = res.world;
    }
  }
  assert.equal(prowler.tick, beforeAmbientTick, '实时领地巡游心跳绝不递增 world.tick');
  assert.ok(ambientMoves >= 4, `小鹿静止期间山猫应持续实时巡视领地（实际移动 ${ambientMoves} 次）`);

  // 5) 安全区安眠饥饿=58 不再提前强醒死锁（可顺利 6× 快进睡至天明）
  const sleepStore = new Store(':memory:');
  try {
    let w58 = initialWorld({
      width: 14,
      height: 7,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 58, energy: 70, curiosity: 10, food: 0, health: 80 },
    });
    w58.worldTimeMinutes = 4 * 60 + 45;
    w58.clockCarryMinutes = 0;
    w58.clockEcoTicks = 0;
    w58.environment = { season: 'spring', daylight: 'night', weather: 'clear', wind: 'west', cottageLampOn: false, manualOverride: false };
    sleepStore.initialize(w58);
    const cfg58 = structuredClone(DEFAULT_SETTINGS);
    cfg58.life = { ...life, predators: 0 };
    cfg58.clock.realSecondsPerGameDay = 12;
    cfg58.clock.sleepTimeMultiplier = 6;
    cfg58.run.intervalMs = 40;
    let nightRestCalls58 = 0;
    const ctrl58 = new WorldController(sleepStore, cfg58, {
      model: 'mock-h58',
      async decide(wNow) {
        if (worldClockOf(wNow, cfg58.clock).daylight !== 'day') {
          nightRestCalls58 += 1;
          return { action: { type: 'rest' }, choice: 'rest', reason: '夜间安眠', model: 'mock-h58', latencyMs: 1 };
        }
        return { action: { type: 'move', dx: 1, dy: 0 }, choice: 'east', reason: '天亮出门', model: 'mock-h58', latencyMs: 1 };
      },
    }, undefined, undefined, undefined, undefined, 'expedition', undefined, { worldClockIntervalMs: 40 });
    ctrl58.start();
    await new Promise(r => setTimeout(r, 420));
    await ctrl58.close();
    assert.equal(nightRestCalls58, 1, '饥饿 58 在安全区入睡应一次进入 6× 安眠直到天亮，绝不在 55–60 之间反复惊醒重睡');
    assert.equal(ctrl58.snapshot().clockView.daylight, 'day');
  } finally {
    sleepStore.close();
  }
});
