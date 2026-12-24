import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { generateProceduralForest } from '../src/world/procedural-forest.ts';
import {
  advanceFrontierFaunaPulse,
  advanceSquirrels,
  BEAR_STRIKE_ENERGY,
  BEAR_STRIKE_HEALTH,
  BOAR_STRIKE_ENERGY,
  BOAR_STRIKE_HEALTH,
  buildFrontierEncounterViews,
  buildFrontierRefugeViews,
  coreFrontierFaunaSites,
  CROCODILE_STRIKE_ENERGY,
  CROCODILE_STRIKE_HEALTH,
  expandToFrontierWorld,
  FRONTIER_MAX_COORD,
  FRONTIER_MIN_COORD,
  FRONTIER_REGIONS,
  frontierRegionAt,
  isConcealedInRefugeAt,
  isPitOnCooldown,
  LEOPARD_STRIKE_ENERGY,
  LEOPARD_STRIKE_HEALTH,
  OUTER_DEEP_THRESHOLD,
  OUTER_FORAGE_RECOVERY_TICKS,
  OUTER_FORD_THRESHOLD,
  outerElevation,
  outerElevationMeters,
  outerEncounterSiteForSector,
  outerFooting,
  outerPlaceAt,
  outerRefugeForSector,
  outerSanctuaryAt,
  outerTigerSite,
  TIGER_STRIKE_ENERGY,
  TIGER_STRIKE_HEALTH,
  WOLF_STRIKE_ENERGY,
  WOLF_STRIKE_HEALTH,
} from '../src/world/frontier.ts';
import { footing } from '../src/world/passage.ts';
import {
  advance,
  advanceWorldTime,
  choices,
  ensureWorldClock,
  hazardKind,
  initialWorld,
  perceive,
  validateWorld,
  type World,
} from '../src/world/world.ts';
import { DEFAULT_SETTINGS, loadSettings } from '../src/config/settings.ts';
import { Store } from '../src/storage/store.ts';
import { webLaunch } from '../src/web/launch.ts';
import { WorldController } from '../src/web/controller.ts';
import { summarizeTerritory } from '../src/experience/territory.ts';

function makeFrontierWorld(seed = 2043): World {
  const base = generateProceduralForest({ seed, layout: 'valley-anchored', preset: 'balanced' });
  const expanded = expandToFrontierWorld(base);
  const w = initialWorld({
    width: expanded.world.width,
    height: expanded.world.height,
    places: expanded.world.places,
    agent: {
      name: '小鹿',
      x: expanded.spawn.x,
      y: expanded.spawn.y,
      hunger: 30,
      energy: 90,
      curiosity: 40,
      food: 0,
      health: 100,
    },
    frontier: expanded.frontier,
    squirrels: expanded.squirrels,
  });
  return ensureWorldClock(w, DEFAULT_SETTINGS.clock, { syncEnvironment: true });
}

test('V5.0 40×20 扩编完整保留原 22×9 谷地、生成南湾渡口、6 处无粮紧凑庇护与 4 只松鼠', () => {
  const base = generateProceduralForest({ seed: 2043, layout: 'valley-anchored', preset: 'balanced' });
  const expanded = expandToFrontierWorld(base);
  assert.equal(expanded.world.width, 40);
  assert.equal(expanded.world.height, 20);
  assert.deepEqual(expanded.world.places.slice(0, base.world.places.length), base.world.places);

  // 南湾涉水滩打通下游东西两岸
  const southFord = expanded.world.places.find(p => p.name === '南湾涉水滩');
  assert.ok(southFord, '应生成南湾涉水滩');
  assert.equal(footing(expanded.world, southFord.x, southFord.y), 'ford');

  // 外围三片区各有 2 处紧凑 radius=1 无粮庇护，且不覆盖任何食源点
  const outerSanctuaries = expanded.world.places.filter(p => p.sanctuary && (p.x >= 22 || p.y >= 9));
  assert.equal(outerSanctuaries.length, 6);
  for (const s of outerSanctuaries) {
    assert.equal(s.sanctuary?.radius, 1);
    assert.equal(s.capacity, 0);
    const overlapsFood = expanded.world.places.some(
      p => p.capacity > 0 && Math.abs(p.x - s.x) + Math.abs(p.y - s.y) <= 1,
    );
    assert.equal(overlapsFood, false, `庇护点 ${s.name} 不得覆盖食源点`);
  }

  // 完整 4,096 × 4,096 边界（[-2048, +2047]）与 4 只核心松鼠
  assert.equal(expanded.frontier.minX, FRONTIER_MIN_COORD);
  assert.equal(expanded.frontier.maxX, FRONTIER_MAX_COORD);
  assert.equal(expanded.frontier.minY, FRONTIER_MIN_COORD);
  assert.equal(expanded.frontier.maxY, FRONTIER_MAX_COORD);
  assert.equal(expanded.squirrels.length, 4);
  assert.equal(FRONTIER_REGIONS.length, 4);
});

test('V5.0 支持有符号负坐标走出原谷进入 4,096×4,096 流式外林，且 SQLite 存取与外林果丛采摘再生正常', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-v5-outer-'));
  try {
    let world = makeFrontierWorld(2043);
    const life = { ...DEFAULT_SETTINGS.life, predators: 0 as const, maxCarryFood: 0, visionRadius: 3 };
    world.environment = { daylight: 'day', weather: 'clear', season: 'summer', wind: 'west', cottageLampOn: false, manualOverride: true };

    // 1) 从原谷西北边 (0, 2) 直接向西迈出到负坐标 (-1, 2)
    world.agent.x = 0;
    world.agent.y = 2;
    const westChoice = choices(world, life).find(c => c.id === 'west');
    assert.ok(westChoice, '开放大世界在 x=0 处应允许向西迈入负坐标外林');
    const step1 = advance(world, westChoice.action, '探索西境流式外林', life, { advanceClockMinutes: 0 });
    world = step1.world;
    assert.equal(world.agent.x, -1);
    assert.equal(world.agent.y, 2);
    validateWorld(world);
    const outerRegion = frontierRegionAt(world, world.agent.x, world.agent.y);
    assert.ok(outerRegion?.outsideCore && outerRegion.name.includes('西'));

    // 2) 在遥远外林（含负坐标）检索一处确定性外林食源点，完成就地进食与 36 生态步再生验证
    let outerFoodCell: { x: number; y: number } | null = null;
    for (let y = -60; y <= -10 && !outerFoodCell; y++) {
      for (let x = -60; x <= -10 && !outerFoodCell; x++) {
        const p = outerPlaceAt(world, x, y, 0);
        if (p && p.capacity > 0 && p.food > 0 && p.foodKind === 'summer_berry') {
          outerFoodCell = { x, y };
        }
      }
    }
    assert.ok(outerFoodCell, '外林负坐标区域应流式涌现夏季野莓食源点');
    world.agent.x = outerFoodCell.x;
    world.agent.y = outerFoodCell.y;
    world.agent.hunger = 65;
    const perceived = perceive(world, life);
    const hereCell = perceived.nearby.find(c => c.x === outerFoodCell!.x && c.y === outerFoodCell!.y);
    assert.ok(hereCell && hereCell.food > 0, '外林食源点应对小鹿可见');
    const basePlacesLen = world.places.length;
    const ate = advance(world, { type: 'eat' }, '吃外林野莓', life, { advanceClockMinutes: 0 });
    world = ate.world;
    assert.equal(world.places.length, basePlacesLen, '外林采摘不得向 world.places 塞入海量外林格子');
    assert.ok(world.frontier?.harvested?.[`${outerFoodCell.x},${outerFoodCell.y}`], '外林采摘应写入稀疏 harvested 冷却表');
    const afterEatOuter = outerPlaceAt(world, outerFoodCell.x, outerFoodCell.y, world.clockEcoTicks ?? world.tick);
    assert.equal(afterEatOuter?.food, 0, '采摘后进入 36 生态步休养期');
    const afterRegrowOuter = outerPlaceAt(world, outerFoodCell.x, outerFoodCell.y, (world.clockEcoTicks ?? world.tick) + OUTER_FORAGE_RECOVERY_TICKS + 1);
    assert.equal(afterRegrowOuter?.food, 2, '满 36 生态步后外林果丛自动恢复');

    // 冬季非冬芽外林果丛休眠无果
    world.environment = { ...world.environment!, season: 'winter' };
    const inWinter = outerPlaceAt(world, outerFoodCell.x, outerFoodCell.y, (world.clockEcoTicks ?? world.tick) + OUTER_FORAGE_RECOVERY_TICKS + 1);
    assert.equal(inWinter?.food, 0, '冬季夏季莓丛外林点应休眠无果');

    // 3) 写入 SQLite 并重新加载验证有符号负坐标与稀疏冷却表无损持久化
    const store = new Store(join(dir, 'deer.sqlite'));
    store.initialize(world);
    const reloaded = store.load()!;
    assert.equal(reloaded.agent.x, outerFoodCell.x);
    assert.equal(reloaded.agent.y, outerFoodCell.y);
    assert.deepEqual(reloaded.frontier?.harvested, world.frontier?.harvested);

    // 4) 外林存在确定性避风洼地
    let foundOuterSanctuary = false;
    for (let y = 25; y <= 60 && !foundOuterSanctuary; y++) {
      for (let x = 45; x <= 80 && !foundOuterSanctuary; x++) {
        if (outerSanctuaryAt(world, x, y)) foundOuterSanctuary = true;
      }
    }
    assert.equal(foundOuterSanctuary, true, '外林 48m 区块应按需提供紧凑天然避风洼地');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V5.0 鳄鱼群冬季休眠停攻，非冬季预警→短扑(-16E,-8HP)且可致死；野猪一家预警绕行零伤、硬闯顶撞(-12E,-5HP)', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 1 as const, maxCarryFood: 0, visionRadius: 3 };
  let world = makeFrontierWorld(2043);
  world.predators = []; // 隔离旧谷山猫，专注测试鳄鱼与野猪
  const coreSites = coreFrontierFaunaSites(world);
  const croc = coreSites.find(s => s.kind === 'crocodile');
  const boar = coreSites.find(s => s.kind === 'boar');
  assert.ok(croc, '下游河湾应生成权威鳄鱼栖息点');
  assert.ok(boar, '风口山脊/背阴松林应生成权威野猪一家栖息点');

  // 1) 冬季鳄鱼休眠：紧挨鳄鱼零预警、零攻击
  world.environment = { daylight: 'day', weather: 'snow', season: 'winter', wind: 'west', cottageLampOn: false, manualOverride: true };
  world.agent.x = croc.x;
  world.agent.y = croc.y;
  const winterPerceive = perceive(world, life);
  assert.equal((winterPerceive.wildlife ?? []).some(w => w.includes('鳄鱼')), false, '冬季鳄鱼应完全静默休眠');
  const winterStep = advance(world, { type: 'rest' }, '冬季测试', life, { advanceClockMinutes: 0 });
  assert.equal(winterStep.event.effects?.frontierFauna, undefined, '冬季鳄鱼不得发动攻击');

  // 2) 夏季鳄鱼预警 → 停留/贴近触发短扑 (-16E, -8HP) 并写入领地危险区
  world = makeFrontierWorld(2043);
  world.predators = [];
  world.environment = { daylight: 'day', weather: 'clear', season: 'summer', wind: 'west', cottageLampOn: false, manualOverride: true };
  const crocStand = { x: croc.x + 1, y: croc.y };
  world.agent.x = crocStand.x;
  world.agent.y = crocStand.y;
  const summerCues = perceive(world, life).wildlife ?? [];
  assert.ok(summerCues.some(c => c.includes('鳄鱼')), '非冬季距鳄鱼 1 格应发出纯感官预警');
  assert.equal(summerCues.some(c => c.includes(`${croc.x},${croc.y}`)), false, '野生预警严禁泄漏精确坐标');
  // 第 1 步进入戒备，第 2 步仍逗留 1 格触发短扑
  const alertStep = advance(world, { type: 'rest' }, '原地逗留', life, { advanceClockMinutes: 0 });
  assert.equal(alertStep.event.effects?.frontierFauna, undefined, '首次进入警戒圈先给 1 步预警机会');
  const energyBefore = alertStep.world.agent.energy;
  const hpBefore = alertStep.world.agent.health ?? 100;
  const strikeStep = advance(alertStep.world, { type: 'rest' }, '继续原地逗留', life, { advanceClockMinutes: 0 });
  assert.equal(strikeStep.event.effects?.frontierFauna?.kind, 'crocodile');
  assert.equal(strikeStep.event.effects?.frontierFauna?.energyLoss, Math.min(energyBefore, CROCODILE_STRIKE_ENERGY));
  assert.equal(strikeStep.event.effects?.frontierFauna?.healthLoss, Math.min(hpBefore, CROCODILE_STRIKE_HEALTH));
  const territory = summarizeTerritory(strikeStep.world, [alertStep.event, strikeStep.event]);
  assert.ok(territory.predatorHotspots.length > 0, '鳄鱼扑咬后应自然进入小鹿领地高危区记忆');

  // 3) 野猪一家：距 2 格戒备，主动撤离至 3 格零伤；若硬闯则遭顶撞 (-12E, -5HP)
  world = makeFrontierWorld(2043);
  world.predators = [];
  world.environment = { daylight: 'day', weather: 'clear', season: 'autumn', wind: 'west', cottageLampOn: false, manualOverride: true };
  world.agent.x = boar.x + 2;
  world.agent.y = boar.y;
  const boarCues = perceive(world, life).wildlife ?? [];
  assert.ok(boarCues.some(c => c.includes('野猪')), '距野猪 2 格应发出护幼戒备感官信号');
  const boarAlert = advance(world, { type: 'rest' }, '观察野猪', life, { advanceClockMinutes: 0 });
  assert.ok(boarAlert.world.frontier?.activeEncounters?.some(e => e.id === boar.id && e.state === 'alert'));
  // 主动远离至 3 格，安全脱身零伤
  const boarRetreat = advance(boarAlert.world, { type: 'move', dx: 1, dy: 0 }, '绕行远离野猪', life, { advanceClockMinutes: 0 });
  assert.equal(boarRetreat.event.effects?.frontierFauna, undefined, '绕行退开应零伤');
  assert.equal(Boolean(boarRetreat.world.frontier?.activeEncounters?.some(e => e.id === boar.id)), false);
  // 若直接逼近到 1 格内则遭顶撞
  const boarCharge = advance(boarAlert.world, { type: 'move', dx: -1, dy: 0 }, '硬闯野猪护幼区', life, { advanceClockMinutes: 0 });
  assert.equal(boarCharge.event.effects?.frontierFauna?.kind, 'boar');
  assert.equal(boarCharge.event.effects?.frontierFauna?.energyLoss, BOAR_STRIKE_ENERGY);
  assert.equal(boarCharge.event.effects?.frontierFauna?.healthLoss, BOAR_STRIKE_HEALTH);
});

test('V5.0 覆叶陷坑触发 -11E/-3HP 后塌陷进入冷却，四区松鼠跨秋冬春藏果并次春发芽', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 0 as const, maxCarryFood: 0 };
  let world = makeFrontierWorld(2043);
  const pit = world.places.find(p => p.hazardKind === 'pit');
  assert.ok(pit, '核心外区应包含覆叶陷坑');
  assert.equal(hazardKind(pit.name, pit.hazardKind), 'pit');

  // 踩中覆叶陷坑
  world.agent.x = pit.x;
  world.agent.y = pit.y;
  const hit1 = advance(world, { type: 'rest' }, '触发陷坑', life, { advanceClockMinutes: 0 });
  assert.equal(hit1.event.effects?.hazard?.energyLoss, 11);
  assert.equal(hit1.event.effects?.hazard?.healthLoss, 3);
  assert.equal(isPitOnCooldown(hit1.world, pit.x, pit.y), true, '踩塌后的陷坑应进入 45 步冷却');
  // 冷却期内不再重复触发
  const hit2 = advance(hit1.world, { type: 'rest' }, '冷却期内停留', life, { advanceClockMinutes: 0 });
  assert.equal(hit2.event.effects?.hazard, undefined, '塌陷冷却期内不得重复扣血');

  // 4 只松鼠：秋季藏果 → 冬季过冬 → 次春发芽
  const sqWorld = makeFrontierWorld(2043);
  for (let t = 1; t <= 120; t++) {
    advanceSquirrels(sqWorld, t, 'autumn', 'rain');
  }
  const totalStashed = (sqWorld.squirrels ?? []).reduce((acc, s) => acc + s.stashed, 0);
  assert.ok(totalStashed > 0, `秋季松鼠应采集并埋藏坚果（实际 stashed=${totalStashed}）`);
  for (let t = 121; t <= 150; t++) {
    advanceSquirrels(sqWorld, t, 'winter', 'snow');
  }
  for (let t = 151; t <= 180; t++) {
    advanceSquirrels(sqWorld, t, 'spring', 'rain');
  }
  const totalSeedlings = (sqWorld.squirrels ?? []).reduce((acc, s) => acc + s.seedlings, 0);
  assert.ok(totalSeedlings > 0, `次春湿润后松鼠遗留的坚果应萌发为幼苗（实际 seedlings=${totalSeedlings}）`);
});

test('V5.0 默认 --seed 启动进入 151km² 流式大世界，--valley 保留 22×9，Controller 投影完整 frontierView', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-v5-launch-'));
  try {
    const frontierLaunch = webLaunch(['--seed=2043'], {
      DEER_LIVE_DB: join(dir, 'frontier.sqlite'),
      DEER_LIVE_EXPERIENCE: '0',
      DEER_LIVE_THINKING: '0',
      DEER_LIVE_CALIBRATION: '0',
      DEER_LIVE_MOTIVATION: '0',
    }, process.cwd());
    assert.equal(frontierLaunch.settings.initialWorld.width, 40);
    assert.equal(frontierLaunch.settings.initialWorld.height, 20);
    assert.equal(frontierLaunch.settings.initialWorld.frontier?.minX, -2048);
    assert.equal(frontierLaunch.settings.initialWorld.frontier?.maxX, 2047);
    assert.equal(frontierLaunch.settings.initialWorld.squirrels?.length, 4);

    const valleyLaunch = webLaunch(['--seed=2043', '--valley'], {
      DEER_LIVE_DB: join(dir, 'valley.sqlite'),
      DEER_LIVE_EXPERIENCE: '0',
      DEER_LIVE_THINKING: '0',
      DEER_LIVE_CALIBRATION: '0',
      DEER_LIVE_MOTIVATION: '0',
    }, process.cwd());
    assert.equal(valleyLaunch.settings.initialWorld.width, 22);
    assert.equal(valleyLaunch.settings.initialWorld.height, 9);
    assert.equal(valleyLaunch.settings.initialWorld.frontier, undefined);

    const store = new Store(join(dir, 'ctrl.sqlite'));
    const brain = { model: 'test', async decide() { return { action: { type: 'rest' as const }, reason: 'ok', model: 'test', latencyMs: 1, choice: 'rest' }; } };
    const ctrl = new WorldController(store, frontierLaunch.settings, brain, undefined, undefined, undefined, undefined, 'expedition', undefined, { worldClockIntervalMs: 0 });
    const snap = ctrl.snapshot();
    assert.equal(snap.frontierView?.enabled, true);
    assert.equal(snap.frontierView?.regions.length, 4);
    assert.equal(snap.frontierView?.squirrels.length, 4);
    assert.ok((snap.frontierView?.nearbyEncounters.length ?? 0) > 0, 'snapshot.frontierView 应投影近区鳄鱼/野猪/陷坑');
    assert.equal(snap.frontierView?.bounds.minX, -2048);
    assert.equal(snap.frontierView?.bounds.maxX, 2047);

    // 验证 buildFrontierEncounterViews 在负坐标外林也能按需投影遭遇
    const outerViews = buildFrontierEncounterViews(snap.world, -48, -48, 2);
    assert.ok(outerViews.length > 0, '外林负坐标流式区块应按需投影野生遭遇');

    // 验证 advanceWorldTime 推进生态步时联动推进 4 只松鼠
    const advanced = advanceWorldTime(snap.world, 120, frontierLaunch.settings.life, frontierLaunch.settings.clock);
    assert.ok(advanced.ecoStepsAdvanced >= 1);
    assert.equal(advanced.world.squirrels?.length, 4);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V5.1 外林高程与涉水规则跨引擎单一事实源：TS 与 Godot 逐比特对齐，杜绝外林穿水/卡死', () => {
  const frontier = { seed: 2044, minX: FRONTIER_MIN_COORD, maxX: FRONTIER_MAX_COORD, minY: FRONTIER_MIN_COORD, maxY: FRONTIER_MAX_COORD };
  // 锁定与 godot/tests/frontier_live_integration.gd 完全一致的跨引擎基准采样点
  assert.ok(Math.abs(outerElevationMeters(2044, 58.5, 100.5) - 2.2526973696) < 1e-6);
  assert.ok(Math.abs(outerElevationMeters(2044, -52.5, -43.5) - 3.1105530214) < 1e-6);
  assert.ok(Math.abs(outerElevationMeters(2044, 193.5, 43.5) - 4.3959046623) < 1e-6);
  assert.equal(outerFooting(frontier, 19, 33), 'land');
  assert.equal(outerFooting(frontier, -18, -15), 'land');
  assert.equal(outerFooting(frontier, 5, 50), 'ford');
  assert.equal(outerFooting(frontier, 5, 55), 'deep');

  // 校验涉水判定严格遵守统一水深阈值（无虚假渡口覆写导致 TS 与 Godot 3D 阻挡线冲突）
  let fords = 0;
  let deeps = 0;
  for (let y = 25; y <= 75; y++) {
    for (let x = -15; x <= 25; x++) {
      const h = outerElevation(2044, x, y);
      const foot = outerFooting(frontier, x, y);
      if (foot === 'deep') {
        assert.ok(h < OUTER_DEEP_THRESHOLD, `deep 格 (${x},${y}) 高程必须 < ${OUTER_DEEP_THRESHOLD}`);
        deeps++;
      } else if (foot === 'ford') {
        assert.ok(h >= OUTER_DEEP_THRESHOLD && h < OUTER_FORD_THRESHOLD, `ford 格 (${x},${y}) 高程必须在涉水带内`);
        fords++;
      } else {
        assert.ok(h >= OUTER_FORD_THRESHOLD, `land 格 (${x},${y}) 高程必须 >= ${OUTER_FORD_THRESHOLD}`);
      }
    }
  }
  assert.ok(fords > 0 && deeps > 0, `外林河道应同时存在自然浅滩渡口(${fords})与深水河槽(${deeps})`);
});

test('V5.2 外林灰狼/黑熊/夜行黑豹/唯一独行虎 + 天然藏身所精准遮蔽机制', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 1 as const, maxCarryFood: 0, visionRadius: 3 };
  const baseWorld = makeFrontierWorld(2044);
  baseWorld.predators = [];

  // 1) 全图存在唯一独行虎域，且能按 O(1) 定位
  const tiger = outerTigerSite(baseWorld);
  assert.ok(tiger && tiger.kind === 'tiger', '应生成唯一独行猛虎领地');
  const tigerCheck = outerEncounterSiteForSector(baseWorld, tiger.sectorX, tiger.sectorY);
  assert.equal(tigerCheck?.id, tiger.id);

  // 2) 在外林分区中应自然分布灰狼、黑熊与夜行黑豹，并伴生天然藏身所（苔岩洞/盘根树洞/垂柳密丛）
  const foundHunters = new Map<string, ReturnType<typeof outerEncounterSiteForSector>>();
  const refugeKinds = new Set<string>();
  for (let sy = -8; sy <= 8; sy++) {
    for (let sx = -8; sx <= 8; sx++) {
      const site = outerEncounterSiteForSector(baseWorld, sx, sy);
      if (site && ['wolf', 'bear', 'leopard'].includes(site.kind) && !foundHunters.has(site.kind)) {
        foundHunters.set(site.kind, site);
      }
      const ref = outerRefugeForSector(baseWorld, sx, sy);
      if (ref) refugeKinds.add(ref.kind);
    }
  }
  assert.ok(foundHunters.has('wolf'), '外林应分布巡逻灰狼');
  assert.ok(foundHunters.has('bear'), '外林应分布亚洲黑熊');
  assert.ok(foundHunters.has('leopard'), '外林应分布夜行黑豹');
  assert.ok(refugeKinds.size >= 2, `外林应按地形分布多种天然藏身所（实得 ${[...refugeKinds].join(',')}）`);

  // 3) 黑豹昼伏夜猎：白天距 4 格伏低休眠零攻击，但贴脸到 <=2 格或入夜从 5 格即主动追扑 (-18E, -15HP)
  const leopard = foundHunters.get('leopard')!;
  let leoWorld = structuredClone(baseWorld);
  leoWorld.environment = { daylight: 'day', weather: 'clear', season: 'summer', wind: 'west', cottageLampOn: false, manualOverride: true };
  leoWorld.agent.x = leopard.x + 4;
  leoWorld.agent.y = leopard.y;
  const leoDayView = buildFrontierEncounterViews(leoWorld, leopard.x, leopard.y, 1).find(e => e.id === leopard.id);
  assert.equal(leoDayView?.state, 'dormant', '白天在 4 格外黑豹应处于伏低休眠状态');
  const leoDayStep = advance(leoWorld, { type: 'rest' }, '白天远距绕过黑豹', life, { advanceClockMinutes: 0 });
  assert.equal(leoDayStep.event.effects?.frontierFauna, undefined, '白天 4 格外黑豹不得攻击');

  // 白天直接贴脸到 <=2 格：黑豹立刻惊醒追击并发动扑咬！
  let leoCloseDay = structuredClone(baseWorld);
  leoCloseDay.environment = { daylight: 'day', weather: 'clear', season: 'summer', wind: 'west', cottageLampOn: false, manualOverride: true };
  leoCloseDay.agent.x = leopard.x + 2;
  leoCloseDay.agent.y = leopard.y;
  const leoWake = advance(leoCloseDay, { type: 'rest' }, '白天贴脸黑豹', life, { advanceClockMinutes: 0 });
  const leoActive = leoWake.world.frontier?.activeEncounters?.find(e => e.id === leopard.id);
  assert.ok(leoActive && leoActive.state === 'alert', '白天贴脸 <=2 格黑豹必须立刻惊醒并逼近追击');
  assert.ok(Math.abs(leoActive.x - leoCloseDay.agent.x) + Math.abs(leoActive.y - leoCloseDay.agent.y) <= 1, '黑豹应主动追近 1 格');

  leoWorld = structuredClone(baseWorld);
  leoWorld.environment = { daylight: 'night', weather: 'clear', season: 'summer', wind: 'west', cottageLampOn: false, manualOverride: true };
  leoWorld.agent.x = leopard.x;
  leoWorld.agent.y = leopard.y;
  const leoNightHit = advance(leoWorld, { type: 'rest' }, '夜间撞上黑豹', life, { advanceClockMinutes: 0 });
  assert.equal(leoNightHit.event.effects?.frontierFauna?.kind, 'leopard');
  assert.equal(leoNightHit.event.effects?.frontierFauna?.energyLoss, LEOPARD_STRIKE_ENERGY);
  assert.equal(leoNightHit.event.effects?.frontierFauna?.healthLoss, LEOPARD_STRIKE_HEALTH);

  // 3.5) 主动追击与思考间隙实时脉冲：灰狼在 4 格处锁定后每步/每次脉冲主动追近并在近身发动实时扑咬！
  const wolf = foundHunters.get('wolf')!;
  let wolfChase = structuredClone(baseWorld);
  wolfChase.environment = { daylight: 'day', weather: 'clear', season: 'spring', wind: 'west', cottageLampOn: false, manualOverride: true };
  wolfChase.agent.x = wolf.x + 3;
  wolfChase.agent.y = wolf.y;
  const p1 = advanceFrontierFaunaPulse(wolfChase, life);
  assert.equal(p1.changed, true, '灰狼在 3 格警戒圈内思考间隙应触发实时追近脉冲');
  assert.equal(p1.hit, undefined, '首次脉冲先逼近预警，不零预警秒咬');
  const wolfAfterP1 = p1.world.frontier?.activeEncounters?.find(e => e.id === wolf.id);
  assert.ok(wolfAfterP1 && wolfAfterP1.x === wolf.x + 1, '灰狼实时脉冲应实际向小鹿移动 1 格');
  const p2 = advanceFrontierFaunaPulse(p1.world, life);
  assert.equal(p2.changed, true);
  const p3 = advanceFrontierFaunaPulse(p2.world, life);
  assert.ok(p3.hit && p3.hit.species === 'wolf' && p3.hit.healthLoss === WOLF_STRIKE_HEALTH, '思考拖延不撤离时灰狼实时脉冲必须发动扑咬');

  // 4) 灰狼、黑熊、猛虎伤害精确对齐
  const wolfWorld = structuredClone(baseWorld);
  wolfWorld.environment = { daylight: 'day', weather: 'clear', season: 'spring', wind: 'west', cottageLampOn: false, manualOverride: true };
  wolfWorld.agent.x = wolf.x;
  wolfWorld.agent.y = wolf.y;
  const wolfHit = advance(wolfWorld, { type: 'rest' }, '灰狼领地', life, { advanceClockMinutes: 0 });
  assert.equal(wolfHit.event.effects?.frontierFauna?.kind, 'wolf');
  assert.equal(wolfHit.event.effects?.frontierFauna?.energyLoss, WOLF_STRIKE_ENERGY);
  assert.equal(wolfHit.event.effects?.frontierFauna?.healthLoss, WOLF_STRIKE_HEALTH);

  const bear = foundHunters.get('bear')!;
  const bearWorld = structuredClone(baseWorld);
  bearWorld.environment = { daylight: 'day', weather: 'clear', season: 'spring', wind: 'west', cottageLampOn: false, manualOverride: true };
  bearWorld.agent.x = bear.x;
  bearWorld.agent.y = bear.y;
  const bearHit = advance(bearWorld, { type: 'rest' }, '黑熊领地', life, { advanceClockMinutes: 0 });
  assert.equal(bearHit.event.effects?.frontierFauna?.kind, 'bear');
  assert.equal(bearHit.event.effects?.frontierFauna?.energyLoss, BEAR_STRIKE_ENERGY);
  assert.equal(bearHit.event.effects?.frontierFauna?.healthLoss, BEAR_STRIKE_HEALTH);

  const tigerWorld = structuredClone(baseWorld);
  tigerWorld.environment = { daylight: 'day', weather: 'clear', season: 'autumn', wind: 'west', cottageLampOn: false, manualOverride: true };
  tigerWorld.agent.x = tiger.x;
  tigerWorld.agent.y = tiger.y;
  const tigerHit = advance(tigerWorld, { type: 'rest' }, '独行虎域', life, { advanceClockMinutes: 0 });
  assert.equal(tigerHit.event.effects?.frontierFauna?.kind, 'tiger');
  assert.equal(tigerHit.event.effects?.frontierFauna?.energyLoss, TIGER_STRIKE_ENERGY);
  assert.equal(tigerHit.event.effects?.frontierFauna?.healthLoss, TIGER_STRIKE_HEALTH);

  // 5) 精准天然藏身所遮蔽：走入虎域旁藏身所内部格后，猛虎解除警戒且零受击；站在洞口外则仍会触发警戒
  const tigerRefuge = outerRefugeForSector(baseWorld, tiger.sectorX, tiger.sectorY);
  assert.ok(tigerRefuge, '独行虎域附近应生成可进入的天然藏身所');
  const refugeViews = buildFrontierRefugeViews(baseWorld, tiger.x, tiger.y, 1);
  assert.ok(refugeViews.some(r => r.id === tigerRefuge.id));
  const hideWorld = structuredClone(baseWorld);
  hideWorld.environment = { daylight: 'day', weather: 'clear', season: 'autumn', wind: 'west', cottageLampOn: false, manualOverride: true };
  hideWorld.agent.x = tigerRefuge.x;
  hideWorld.agent.y = tigerRefuge.y;
  assert.equal(isConcealedInRefugeAt(hideWorld, tigerRefuge.x, tigerRefuge.y).concealed, true);
  assert.equal(isConcealedInRefugeAt(hideWorld, tigerRefuge.x + 1, tigerRefuge.y).concealed, false, '站在洞外不触发遮蔽');
  const hiddenStep = advance(hideWorld, { type: 'rest' }, '伏入天然藏身所', life, { advanceClockMinutes: 0 });
  assert.equal(hiddenStep.event.effects?.frontierFauna, undefined, '藏身所内不得受到捕食者攻击');
  assert.equal(Boolean(hiddenStep.world.frontier?.activeEncounters?.some(e => e.id === tiger.id)), false, '藏身所内应解除猛虎锁定');
});
