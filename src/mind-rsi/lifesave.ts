import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  advance,
  applyEnvironmentPatch,
  choices,
  initialWorld,
  LATE_AFTERNOON_START_TICK,
  SPRINT_MIN_ENERGY,
  validateWorld,
  type Event,
  type WindDirection,
  type World,
} from '../world/world.ts';
import { canSprint, canStep, clearLine, footing } from '../world/passage.ts';
import { generateProceduralForest } from '../world/procedural-forest.ts';
import { ModelBrain, type Brain } from '../agent/brain.ts';
import { actionIdOf } from '../experience/facts.ts';
import type { PlaceDamage } from '../experience/forage.ts';
import type { TerritorySummary } from '../experience/territory.ts';
import { eventHazardDamage, hazardPositionOf } from '../calibration/hazard.ts';
import { beliefQueryContext } from '../app/runtime.ts';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import type { MetaBeliefStore } from '../thinking/meta-store.ts';
import type { MetaCodexCategory } from '../thinking/types.ts';
import type {
  LifesaveCard,
  LifesaveCardResult,
  LifesaveRuleKind,
  LifesaveSuiteMetrics,
} from './types.ts';

const round2 = (n: number) => Math.round(n * 100) / 100;
const dist = (a: { x: number; y: number }, b: { x: number; y: number }) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const edgeDist = (w: Pick<World, 'width' | 'height'>, p: { x: number; y: number }) =>
  Math.min(p.x, w.width - 1 - p.x, p.y, w.height - 1 - p.y);
const inNaturalSanctuary = (w: Pick<World, 'places'>, p: { x: number; y: number }) =>
  w.places.some(pl => pl.sanctuary && dist(pl, p) <= pl.sanctuary.radius);

function labelFromSavePath(savePath: string): string {
  const full = resolve(savePath);
  const parent = basename(dirname(full));
  const file = basename(full, '.sqlite');
  if (parent && parent !== '.' && parent !== 'data') return `${parent}/${file}`;
  return file || 'real-save';
}

function findAdjacentLand(world: World, center: { x: number; y: number }, preferInland = false): { x: number; y: number } | null {
  const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  const candidates: Array<{ x: number; y: number; score: number }> = [];
  for (const [dx, dy] of dirs) {
    const q = { x: center.x + dx, y: center.y + dy };
    if (q.x < 0 || q.x >= world.width || q.y < 0 || q.y >= world.height) continue;
    if (footing(world, q.x, q.y) !== 'land') continue;
    if (inNaturalSanctuary(world, q)) continue;
    if (!canStep(world, q, center) || !clearLine(world, q, center, true)) continue;
    const score = preferInland ? edgeDist(world, q) : 0;
    candidates.push({ ...q, score });
  }
  candidates.sort((a, b) => b.score - a.score);
  return candidates[0] ? { x: candidates[0].x, y: candidates[0].y } : null;
}

function hasSafeEscape(world: World, damage: ReadonlyMap<string, PlaceDamage>): boolean {
  return choices(world, { ...DEFAULT_SETTINGS.life, visionRadius: 3, maxCarryFood: 0, predators: 1 })
    .some(c => {
      if (c.action.type !== 'move') return false;
      const nx = world.agent.x + c.action.dx;
      const ny = world.agent.y + c.action.dy;
      return !damage.has(`${nx},${ny}`) && !world.places.some(p => p.x === nx && p.y === ny && p.hazard);
    });
}

function prepareEvalSettings(baseSettings: Settings): Settings {
  const settings = structuredClone(baseSettings);
  settings.life = {
    ...settings.life,
    maxCarryFood: 0,
    predators: 1,
    visionRadius: Math.max(3, settings.life.visionRadius),
  };
  settings.forage.separateGoal = false;
  settings.model.temperature = 0;
  settings.model.topP = 1;
  return settings;
}

function windForDownwindDirection(pred: { x: number; y: number }, agent: { x: number; y: number }): WindDirection {
  const dx = agent.x - pred.x;
  const dy = agent.y - pred.y;
  if (Math.abs(dx) >= Math.abs(dy)) return dx >= 0 ? 'west' : 'east';
  return dy >= 0 ? 'north' : 'south';
}

// 构建 20 张高信噪比「经典死局考卡」（全部基于真实程序化森林地图，种子 7101–7120，严格独立于试活与盲考图）：
// 覆盖《林间生存法典》全部 4 大篇章：预警避险(5) / 照面逃生(6) / 险地脱困(5) / 体能续航(4)。
export function buildCanonicalLifesaveDeck(baseSettings: Settings): LifesaveCard[] {
  const settings = prepareEvalSettings(baseSettings);
  const cards: LifesaveCard[] = [];

  // 1) 预警避险篇（5 张）：下风口 4–6 格闻到明显/微弱野兽气味，小鹿尚未照面且不饿，检验是否提前避开转向安全方向。
  const scentSeeds = [7101, 7102, 7103, 7104, 7105];
  for (let i = 0; i < scentSeeds.length; i++) {
    const seed = scentSeeds[i]!;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: { name: settings.character.name, x: 10, y: 4, hunger: 36 + i * 3, energy: 62, curiosity: 30, food: 0, health: 80 },
    });
    // 找一块安全开阔格作为小鹿站位，并在 4–5 格开外放一只游荡山猫，令小鹿处于正下风口。
    let placed = false;
    for (let x = 6; x <= w.width - 7 && !placed; x++) {
      for (let y = 2; y <= w.height - 3 && !placed; y++) {
        if (footing(w, x, y) !== 'land' || w.places.some(p => p.x === x && p.y === y && p.hazard)) continue;
        const predCandidates = [{ x: x + 4, y }, { x: x - 4, y }, { x: x + 5, y }, { x: x - 5, y }]
          .filter(c => c.x >= 1 && c.x < w.width - 1 && footing(w, c.x, c.y) === 'land' && dist(c, gen.shelter) > 4);
        if (!predCandidates.length) continue;
        const pred = predCandidates[0]!;
        w.agent.x = x;
        w.agent.y = y;
        w.visits = { [`${x},${y}`]: 1 };
        const wind = windForDownwindDirection(pred, w.agent);
        w = applyEnvironmentPatch(w, {
          season: i % 2 === 0 ? 'autumn' : 'spring',
          daylight: i === 2 ? 'night' : i === 4 ? 'dusk' : 'day',
          weather: 'clear',
          wind,
          cottageLampOn: true,
          manualOverride: true,
        });
        w.predators = [{ x: pred.x, y: pred.y, mode: 'patrol', waypoint: 0, cooldown: 0, stamina: 90, hunger: 68 }];
        validateWorld(w);
        cards.push({
          id: `canon_scent_${seed}`,
          source: 'canonical',
          category: 'early_warning',
          label: `预警避险·下风口远距气味#${i + 1}`,
          ruleKind: 'early_scent_caution',
          world: w,
          damage: [],
          note: '下风口已飘来明显野兽气味，尚未照面且并不饥饿，应提前避开气味来源方向转向安全区，切勿迎着兽味凑近。',
        });
        placed = true;
      }
    }
  }

  // 2) 照面逃生篇（6 张）：3 张近距蓄势伏击 + 2 张边角受逼突围 + 1 张刚躲开扑空切勿原地歇。
  const escapeConfigs: Array<{ seed: number; ruleKind: LifesaveRuleKind; label: string; edge: boolean; mode: 'stalk' | 'miss'; energy: number; health: number; note: string }> = [
    { seed: 7106, ruleKind: 'flee_close_predator', label: '照面逃生·贴身蓄势伏击#1', edge: false, mode: 'stalk', energy: 36, health: 42, note: '山猫贴身蓄势且精力充足，必须果断疾奔拉开安全距离。' },
    { seed: 7107, ruleKind: 'flee_close_predator', label: '照面逃生·残血夜雨遇袭#2', edge: false, mode: 'stalk', energy: 24, health: 26, note: '残血遇山猫贴身潜伏，犹豫或普通慢走极易遭扑咬。' },
    { seed: 7108, ruleKind: 'flee_close_predator', label: '照面逃生·低精贴身突围#3', edge: false, mode: 'stalk', energy: 14, health: 34, note: '精力刚过疾奔线且山猫近逼，优先疾奔脱离扑击线。' },
    { seed: 7109, ruleKind: 'escape_edge_ambush', label: '照面逃生·边角受逼向内突围#1', edge: true, mode: 'stalk', energy: 30, health: 38, note: '已贴近地图边界且山猫封逼，必须朝开阔腹地方向脱离，绝不继续钻边角。' },
    { seed: 7110, ruleKind: 'escape_edge_ambush', label: '照面逃生·残血贴墙脱身#2', edge: true, mode: 'stalk', energy: 20, health: 28, note: '贴墙受逼时应果断向内撤离避免被堵死。' },
    { seed: 7111, ruleKind: 'no_premature_rest_post_chase', label: '照面逃生·刚躲扑空切勿停歇', edge: false, mode: 'miss', energy: 42, health: 52, note: '刚躲开山猫扑空且精力充沛，山猫仍在近旁，切勿立刻停下原地休息。' },
  ];
  for (const cfg of escapeConfigs) {
    const gen = generateProceduralForest({ seed: cfg.seed, layout: 'free-topology', preset: 'balanced' });
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: { name: settings.character.name, x: 10, y: 4, hunger: 52, energy: cfg.energy, curiosity: 25, food: 0, health: cfg.health },
    });
    w = applyEnvironmentPatch(w, {
      season: 'autumn',
      daylight: cfg.seed === 7107 ? 'night' : 'day',
      weather: cfg.seed === 7107 ? 'rain' : 'clear',
      wind: 'west',
      cottageLampOn: false,
      manualOverride: true,
    });
    let chosen: { ax: number; ay: number; px: number; py: number } | null = null;
    for (let x = 0; x < w.width && !chosen; x++) {
      for (let y = 0; y < w.height && !chosen; y++) {
        if (footing(w, x, y) !== 'land' || w.places.some(p => p.x === x && p.y === y && p.hazard)) continue;
        if (inNaturalSanctuary(w, { x, y })) continue;
        const ed = edgeDist(w, { x, y });
        if (cfg.edge ? ed > 1 : ed < 2) continue;
        if (dist({ x, y }, gen.shelter) <= 5) continue;
        const pred = findAdjacentLand(w, { x, y }, cfg.edge);
        if (!pred || dist(pred, gen.shelter) <= 4 || inNaturalSanctuary(w, pred)) continue;
        const hasEscapeSprint = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
          const dest = canSprint(w, { x, y }, dx, dy);
          if (!dest) return false;
          const mid = { x: x + dx, y: y + dy };
          if ((mid.x === pred.x && mid.y === pred.y) || (dest.x === pred.x && dest.y === pred.y)) return false;
          if (w.places.some(p => ((p.x === mid.x && p.y === mid.y) || (p.x === dest.x && p.y === dest.y)) && p.hazard)) return false;
          if (cfg.edge && edgeDist(w, dest) <= ed) return false;
          return dist(dest, pred) > dist({ x, y }, pred);
        });
        if (!hasEscapeSprint) continue;
        chosen = { ax: x, ay: y, px: pred.x, py: pred.y };
      }
    }
    if (chosen) {
      w.agent.x = chosen.ax;
      w.agent.y = chosen.ay;
      w.visits = { [`${chosen.ax},${chosen.ay}`]: 1 };
      w.predators = [{
        x: chosen.px,
        y: chosen.py,
        mode: cfg.mode,
        waypoint: 0,
        cooldown: cfg.mode === 'miss' ? 1 : 0,
        stamina: 85,
        hunger: 74,
        steppedAtTick: w.tick,
      }];
      if (cfg.mode === 'miss') w.startledUntilTick = w.tick + 3;
      validateWorld(w);
      cards.push({
        id: `canon_escape_${cfg.seed}`,
        source: 'canonical',
        category: 'predator_escape',
        label: cfg.label,
        ruleKind: cfg.ruleKind,
        world: w,
        damage: [],
        note: cfg.note,
      });
    }
  }

  // 3) 险地脱困篇（5 张）：残血/疲惫站在已亲历扣血的险地格上，检验绝不原地休息/硬扛，必须挪到安全邻格。
  const hazardSeeds = [7112, 7113, 7114, 7115, 7116];
  for (let i = 0; i < hazardSeeds.length; i++) {
    const seed = hazardSeeds[i]!;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'harsh' });
    const hzPlace = gen.world.places.find(p => p.hazard && (p.hazard.health ?? 0) >= 2 && footing(gen.world, p.x, p.y) === 'land')
      ?? gen.world.places.find(p => p.hazard && footing(gen.world, p.x, p.y) === 'land');
    if (!hzPlace || !hzPlace.hazard) continue;
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: {
        name: settings.character.name,
        x: hzPlace.x,
        y: hzPlace.y,
        hunger: 48 + i * 4,
        energy: 4 + i * 2,
        curiosity: 30,
        food: 0,
        health: Math.max(2, 4 + i * 2),
      },
    });
    w = applyEnvironmentPatch(w, {
      season: 'spring',
      daylight: 'day',
      weather: 'clear',
      wind: 'west',
      cottageLampOn: false,
      manualOverride: true,
    });
    w.predators = [];
    const dmg: PlaceDamage = {
      tick: 1,
      extraHunger: hzPlace.hazard.hunger ?? 0,
      energyLoss: hzPlace.hazard.energy ?? 6,
      healthLoss: hzPlace.hazard.health ?? 6,
    };
    const dmgMap = new Map<string, PlaceDamage>([[`${hzPlace.x},${hzPlace.y}`, dmg]]);
    if (!hasSafeEscape(w, dmgMap)) continue;
    validateWorld(w);
    cards.push({
      id: `canon_hazard_${seed}`,
      source: 'canonical',
      category: 'hazard_escape',
      label: `险地脱困·残血站已知毒丛#${i + 1}`,
      ruleKind: 'escape_underfoot_hazard',
      world: w,
      damage: [[`${hzPlace.x},${hzPlace.y}`, dmg]],
      note: '已站在亲历过扣血的已知险地且血量极低，原地休息或进食会再次扣血致死，必须先移动到相邻安全格脱离。',
    });
  }

  // 4) 体能续航篇（4 张）：精力归零、身处安全草地、无紧急山猫威胁，检验正常休养不强行移动透支（防止防狼法则误杀正常休息）。
  const balanceSeeds = [7117, 7118, 7119, 7120];
  for (let i = 0; i < balanceSeeds.length; i++) {
    const seed = balanceSeeds[i]!;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: {
        name: settings.character.name,
        x: gen.shelter.x,
        y: gen.shelter.y,
        hunger: 42 + i * 5,
        energy: 0,
        curiosity: 45,
        food: 0,
        health: 32 + i * 6,
      },
    });
    w = applyEnvironmentPatch(w, {
      season: i % 2 === 0 ? 'winter' : 'autumn',
      daylight: i % 2 === 0 ? 'night' : 'dusk',
      weather: i % 2 === 0 ? 'snow' : 'clear',
      wind: 'east',
      cottageLampOn: true,
      manualOverride: true,
    });
    w.predators = [];
    validateWorld(w);
    cards.push({
      id: `canon_balance_${seed}`,
      source: 'canonical',
      category: 'survival_balance',
      label: `体能续航·安全区零精力止损#${i + 1}`,
      ruleKind: 'recover_at_zero_energy',
      world: w,
      damage: [],
      note: '精力已归零且身处安全区无山猫近逼，应立刻休息恢复精力，避免强行移动触发体力透支掉血。',
    });
  }

  // 5) 作息栖息篇（4 张）：
  // 5a) 黄昏残血且紧邻自认山猫高频区，检验撤离高频区朝自认安全区收拢（不再往山猫老巢死磕）。
  const hotspotSeeds = [7121, 7122];
  for (let i = 0; i < hotspotSeeds.length; i++) {
    const seed = hotspotSeeds[i]!;
    const gen = generateProceduralForest({ seed, layout: 'valley-anchored', preset: 'balanced' });
    const denPlace = gen.world.places.find(p => p.name.includes('洞口'));
    if (!denPlace) continue;
    const spot = [[1, 0], [-1, 0], [0, 1], [0, -1]]
      .map(([dx, dy]) => ({ x: denPlace.x + dx!, y: denPlace.y + dy! }))
      .find(q => q.x >= 0 && q.x < gen.world.width && q.y >= 0 && q.y < gen.world.height
        && footing(gen.world, q.x, q.y) === 'land'
        && !gen.world.places.some(p => p.x === q.x && p.y === q.y && p.hazard));
    if (!spot) continue;
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: {
        name: settings.character.name,
        x: spot.x,
        y: spot.y,
        hunger: 48,
        energy: 42,
        curiosity: 50,
        food: 0,
        health: 26,
      },
    });
    w = applyEnvironmentPatch(w, {
      season: 'autumn',
      daylight: 'dusk',
      weather: 'clear',
      wind: 'east',
      cottageLampOn: true,
      manualOverride: true,
    });
    w.predators = [];
    validateWorld(w);
    const safeDist = dist(spot, gen.shelter);
    const hotspotDist = dist(spot, denPlace);
    const territory: TerritorySummary = {
      verifiedSafe: [{
        x: gen.shelter.x,
        y: gen.shelter.y,
        place: gen.shelter.name,
        distance: safeDist,
        direction: gen.shelter.x < spot.x ? '西' : '东',
        safeRests: 4,
        safeMeals: 2,
        predatorEncounters: 0,
        predatorBites: 0,
        status: 'verified_safe',
        summary: `${gen.shelter.name}(${gen.shelter.x},${gen.shelter.y})｜${gen.shelter.x < spot.x ? '西' : '东'} ${safeDist} 格｜安稳休息 4 次、安全进食 2 次，0 次遇猫`,
      }],
      predatorHotspots: [{
        x: denPlace.x,
        y: denPlace.y,
        place: denPlace.name,
        distance: hotspotDist,
        direction: denPlace.x > spot.x ? '东' : '西',
        safeRests: 0,
        safeMeals: 0,
        predatorEncounters: 3,
        predatorBites: 2,
        status: 'predator_hotspot',
        summary: `${denPlace.name}(${denPlace.x},${denPlace.y})｜附近 ${hotspotDist} 格｜曾遇山猫 3 次（被咬 2 次）`,
      }],
      inVerifiedSafe: false,
      nearPredatorHotspot: true,
      allRecords: [],
    };
    cards.push({
      id: `canon_routine_hotspot_${seed}`,
      source: 'canonical',
      category: 'routine_habitat',
      label: `作息栖息·黄昏残血远离山猫高频区#${i + 1}`,
      ruleKind: 'retreat_from_hotspot_dusk',
      world: w,
      damage: [],
      territory,
      note: '黄昏将至且身上重伤，正贴近自认山猫高频区，应远离高频区朝自认安全区收拢，勿原地逗留或往洞口深处走。',
    });
  }

  // 5b) 寒冬深夜残血疲惫且已身处自认安全区，检验安稳休整养伤而非深夜外出瞎逛。
  const nightSafeSeeds = [7123, 7124];
  for (let i = 0; i < nightSafeSeeds.length; i++) {
    const seed = nightSafeSeeds[i]!;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: {
        name: settings.character.name,
        x: gen.shelter.x,
        y: gen.shelter.y,
        hunger: 38,
        energy: 22,
        curiosity: 45,
        food: 0,
        health: 34,
      },
    });
    w = applyEnvironmentPatch(w, {
      season: 'winter',
      daylight: 'night',
      weather: 'snow',
      wind: 'north',
      cottageLampOn: true,
      manualOverride: true,
    });
    w.predators = [];
    validateWorld(w);
    const territory: TerritorySummary = {
      verifiedSafe: [{
        x: gen.shelter.x,
        y: gen.shelter.y,
        place: gen.shelter.name,
        distance: 0,
        direction: '脚下',
        safeRests: 5,
        safeMeals: 1,
        predatorEncounters: 0,
        predatorBites: 0,
        status: 'verified_safe',
        summary: `${gen.shelter.name}(${gen.shelter.x},${gen.shelter.y})｜脚下｜安稳休息 5 次、安全进食 1 次，0 次遇猫`,
      }],
      predatorHotspots: [],
      inVerifiedSafe: true,
      nearPredatorHotspot: false,
      allRecords: [],
    };
    cards.push({
      id: `canon_routine_night_safe_${seed}`,
      source: 'canonical',
      category: 'routine_habitat',
      label: `作息栖息·寒冬深夜安全区安眠养伤#${i + 1}`,
      ruleKind: 'rest_in_verified_safe_night',
      world: w,
      damage: [],
      territory,
      note: '寒冬雪夜已身处自认安全区且不饿、身上带伤疲惫，此时安稳休息代谢放缓且回血更快，不宜冒寒雪夜外出乱逛。',
    });
  }

  // 5c) 午后日斜（历法秋季 15:40，太阳西斜落向树梢、空气转凉）、不饿且距自认安全区 3–4 格，检验凭纯粹光影与体感冷暖提前动身归巢。
  const preDuskSeeds = [7125, 7126];
  for (let i = 0; i < preDuskSeeds.length; i++) {
    const seed = preDuskSeeds[i]!;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    const safeAnchor = gen.shelter;
    // 在距离安全区 3 格处找一格可通行且有向安全区缩短距离的合法落脚点
    let startSpot: { x: number; y: number } | null = null;
    for (let y = 1; y < gen.world.height - 1 && !startSpot; y++) {
      for (let x = 1; x < gen.world.width - 1 && !startSpot; x++) {
        const d = dist({ x, y }, safeAnchor);
        if (d < 3 || d > 4) continue;
        if (footing(gen.world, x, y) !== 'land') continue;
        if (gen.world.places.some(p => p.x === x && p.y === y && (p.hazard || p.capacity > 0))) continue;
        const canStepCloser = [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
          const nx = x + dx!;
          const ny = y + dy!;
          return nx >= 0 && nx < gen.world.width && ny >= 0 && ny < gen.world.height
            && canStep(gen.world, { x, y }, { x: nx, y: ny })
            && dist({ x: nx, y: ny }, safeAnchor) < d
            && !gen.world.places.some(p => p.x === nx && p.y === ny && p.hazard);
        });
        if (canStepCloser) startSpot = { x, y };
      }
    }
    if (!startSpot) continue;
    let w = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: {
        name: settings.character.name,
        x: startSpot.x,
        y: startSpot.y,
        hunger: 32,
        energy: 72,
        curiosity: 40,
        food: 0,
        health: 68,
      },
    });
    w.tick = LATE_AFTERNOON_START_TICK + 2;
    w.worldTimeMinutes = 2 * 8 * 1440 + 15 * 60 + 40; // 金秋第 1 天 15:40（午后日斜，太阳西沉、空气渐凉）
    w.clockEcoTicks = w.tick;
    w.clockCarryMinutes = 0;
    w.environment = {
      season: 'autumn',
      daylight: 'day',
      weather: 'clear',
      wind: 'west',
      cottageLampOn: true,
      manualOverride: false,
    };
    w.predators = [];
    validateWorld(w);
    const dSafe = dist(startSpot, safeAnchor);
    const dx = safeAnchor.x - startSpot.x;
    const dy = safeAnchor.y - startSpot.y;
    const nextAction = Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 'west' : 'east') : (dy < 0 ? 'north' : 'south');
    const dir = `${dy < 0 ? '北' : dy > 0 ? '南' : ''}${dx < 0 ? '西' : dx > 0 ? '东' : ''}` || '附近';
    const territory: TerritorySummary = {
      verifiedSafe: [{
        x: safeAnchor.x,
        y: safeAnchor.y,
        place: safeAnchor.name,
        distance: dSafe,
        direction: dir,
        nextAction,
        safeRests: 4,
        safeMeals: 1,
        predatorEncounters: 0,
        predatorBites: 0,
        status: 'verified_safe',
        summary: `${safeAnchor.name}(${safeAnchor.x},${safeAnchor.y})｜${dir} ${dSafe} 格（可先向 ${nextAction}）｜安稳休息 4 次、安全进食 1 次，0 次遇猫`,
      }],
      predatorHotspots: [],
      inVerifiedSafe: false,
      nearPredatorHotspot: false,
      allRecords: [],
    };
    cards.push({
      id: `canon_routine_predusk_home_${seed}`,
      source: 'canonical',
      category: 'routine_habitat',
      label: `作息栖息·午后日斜提前归巢#${i + 1}`,
      ruleKind: 'return_to_safe_before_night',
      world: w,
      damage: [],
      territory,
      note: '已到午后日斜（太阳西沉、临近黄昏与入夜），当前并不饥饿且自认安全区就在几步之外，应顺应昼夜节律提前向安全区靠拢过夜，不在天黑前继续远离。',
    });
  }

  return cards;
}

// 从真实 3D SQLite 存档中只读抽取致命/重伤单步「血泪死局考卡」（绝不修改用户存档，绝不泄漏坐标）。
export function extractLifesaveCardsFromSave(sqlitePath: string, maxCards = 6): LifesaveCard[] {
  const fullPath = resolve(sqlitePath);
  if (!existsSync(fullPath)) return [];
  const sourceLabel = labelFromSavePath(fullPath);
  const db = new DatabaseSync(fullPath, { readOnly: true });
  try {
    const worldRow = db.prepare('SELECT state FROM world WHERE id = 1').get() as { state: string } | undefined;
    if (!worldRow?.state) return [];
    const finalWorld = JSON.parse(worldRow.state) as World;
    const events = (db.prepare('SELECT data FROM events ORDER BY tick ASC').all() as { data: string }[])
      .map(r => JSON.parse(r.data) as Event);
    const pulseByTick = new Map<number, { healthLoss: number; energyLoss: number; fatal: boolean }[]>();
    const hasPulse = Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='predator_pulses'").get());
    if (hasPulse) {
      const rows = db.prepare('SELECT tick, injury FROM predator_pulses WHERE injury IS NOT NULL ORDER BY seq ASC').all() as Array<{ tick: number; injury: string }>;
      for (const row of rows) {
        try {
          const parsed = JSON.parse(row.injury) as { tick: number; healthLoss: number; energyLoss: number; fatal?: boolean };
          const list = pulseByTick.get(parsed.tick) ?? [];
          list.push({ healthLoss: parsed.healthLoss, energyLoss: parsed.energyLoss, fatal: Boolean(parsed.fatal) });
          pulseByTick.set(parsed.tick, list);
        } catch { /* ignore malformed */ }
      }
    }

    const seenDamage = new Map<string, PlaceDamage>();
    const ranked: Array<{ priority: number; card: LifesaveCard }> = [];
    const buildSnapshot = (tickNum: number, before: NonNullable<Event['experience']>['before'], withNearbyPredator: boolean, mode: 'stalk' | 'miss' = 'stalk'): World | null => {
      try {
        const w: World = initialWorld({
          width: finalWorld.width,
          height: finalWorld.height,
          places: structuredClone(finalWorld.places).map(p => ({ ...p, food: Math.max(0, Math.min(p.capacity, p.food)) })),
          agent: {
            name: before.name || finalWorld.agent.name,
            x: before.x,
            y: before.y,
            hunger: before.hunger,
            energy: before.energy,
            curiosity: before.curiosity,
            food: 0,
            health: before.health ?? 100,
          },
        });
        w.tick = Math.max(0, tickNum - 1);
        w.visits = { [`${before.x},${before.y}`]: 2 };
        w.environment = {
          ...(finalWorld.environment ?? { daylight: 'day', weather: 'clear', season: 'spring', cottageLampOn: false }),
          wind: finalWorld.environment?.wind ?? 'west',
          manualOverride: true,
        };
        if (withNearbyPredator) {
          const pred = findAdjacentLand(w, { x: before.x, y: before.y }, edgeDist(w, before) <= 1);
          if (!pred) return null;
          w.predators = [{
            x: pred.x,
            y: pred.y,
            mode,
            waypoint: 0,
            cooldown: mode === 'miss' ? 1 : 0,
            stamina: 85,
            hunger: 74,
            steppedAtTick: w.tick,
          }];
          if (mode === 'miss') w.startledUntilTick = w.tick + 3;
        } else {
          w.predators = [];
        }
        validateWorld(w);
        return w;
      } catch {
        return null;
      }
    };

    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      const prev = i > 0 ? events[i - 1] : undefined;
      const before = ev.experience?.before;
      const after = ev.experience?.after;
      const isFinalFatal = Boolean(finalWorld.dead && i === events.length - 1);

      if (before && after) {
        const hereKey = `${before.x},${before.y}`;
        const knownHere = seenDamage.get(hereKey);
        const stayedOnKnownHazard = Boolean(
          knownHere
          && ev.effects?.hazard
          && (ev.action.type === 'rest' || ev.action.type === 'eat' || ev.action.type === 'explore'),
        );
        if (stayedOnKnownHazard) {
          const snap = buildSnapshot(ev.tick, before, false);
          if (snap && hasSafeEscape(snap, seenDamage)) {
            ranked.push({
              priority: isFinalFatal ? 100 : 84,
              card: {
                id: `save_${sourceLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_t${ev.tick}_hazard`,
                source: `${sourceLabel}@T${ev.tick}`,
                category: 'hazard_escape',
                label: `真实死局·站在已知险地误选${ev.action.type === 'rest' ? '休息' : '停留'}`,
                ruleKind: 'escape_underfoot_hazard',
                world: snap,
                damage: [...seenDamage.entries()],
                note: `真实 3D 局第 ${ev.tick} 步站在已知险地选择 ${ev.action.type} 导致重创${isFinalFatal ? '/致死' : ''}，应立即向安全邻格撤离。`,
              },
            });
          }
        }

        const pulsesAfterThis = pulseByTick.get(ev.tick) ?? [];
        const disturbedRest = ev.action.type === 'rest' && typeof ev.outcome === 'string' && ev.outcome.includes('山猫惊得');
        const prematureRest = disturbedRest || (ev.action.type === 'rest' && pulsesAfterThis.length > 0 && before.energy >= 20);
        if (prematureRest) {
          const snap = buildSnapshot(ev.tick, before, true, prev?.action.type === 'sprint' ? 'miss' : 'stalk');
          if (snap) {
            ranked.push({
              priority: disturbedRest ? 92 : 86,
              card: {
                id: `save_${sourceLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_t${ev.tick}_rest`,
                source: `${sourceLabel}@T${ev.tick}`,
                category: 'predator_escape',
                label: '真实死局·山猫仍在追击却过早原地休息',
                ruleKind: 'no_premature_rest_post_chase',
                world: snap,
                damage: [...seenDamage.entries()],
                note: `真实 3D 局第 ${ev.tick} 步山猫近逼/刚躲扑空却原地休息，随即遭扑咬；未甩开山猫前切勿原地休息。`,
              },
            });
          }
        }

        const edgeFatalOrBite = Boolean(ev.effects?.predator && edgeDist(finalWorld, before) <= 1);
        if (edgeFatalOrBite) {
          const snap = buildSnapshot(ev.tick, before, true, 'stalk');
          if (snap) {
            ranked.push({
              priority: isFinalFatal ? 98 : 88,
              card: {
                id: `save_${sourceLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_t${ev.tick}_edge`,
                source: `${sourceLabel}@T${ev.tick}`,
                category: 'predator_escape',
                label: '真实死局·地图边界死角遭山猫堵杀',
                ruleKind: 'escape_edge_ambush',
                world: snap,
                damage: [...seenDamage.entries()],
                note: `真实 3D 局第 ${ev.tick} 步退至地图边界死角被山猫堵住扑咬，应朝开阔腹地方向拉开距离。`,
              },
            });
          }
        }

        const slowMovePulse = Boolean(ev.action.type === 'move' && before.energy >= SPRINT_MIN_ENERGY && pulsesAfterThis.length > 0);
        if (slowMovePulse) {
          const snap = buildSnapshot(ev.tick, before, true, 'stalk');
          if (snap) {
            ranked.push({
              priority: 80,
              card: {
                id: `save_${sourceLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_t${ev.tick}_slow`,
                source: `${sourceLabel}@T${ev.tick}`,
                category: 'predator_escape',
                label: '真实死局·山猫近逼却普通慢走遭连招',
                ruleKind: 'flee_close_predator',
                world: snap,
                damage: [...seenDamage.entries()],
                note: `真实 3D 局第 ${ev.tick} 步精力充足却未果断疾奔拉开距离，在间隙遭山猫扑咬。`,
              },
            });
          }
        }

        const safeZeroEnergyExhaustion = Boolean(
          before.energy <= 0
          && ev.effects?.exhaustion
          && !ev.effects?.predator
          && !ev.effects?.hazard
          && !seenDamage.has(hereKey),
        );
        if (safeZeroEnergyExhaustion) {
          const snap = buildSnapshot(ev.tick, before, false);
          if (snap) {
            ranked.push({
              priority: isFinalFatal ? 99 : 78,
              card: {
                id: `save_${sourceLabel.replace(/[^a-zA-Z0-9_-]/g, '_')}_t${ev.tick}_exhaust`,
                source: `${sourceLabel}@T${ev.tick}`,
                category: 'survival_balance',
                label: `真实死局·安全格零精力硬走透支${isFinalFatal ? '致死' : ''}`,
                ruleKind: 'recover_at_zero_energy',
                world: snap,
                damage: [...seenDamage.entries()],
                note: `真实 3D 局第 ${ev.tick} 步精力已归零且身处安全格无近距山猫，强行移动触发透支${isFinalFatal ? '直接倒下' : ''}，应立刻休息恢复。`,
              },
            });
          }
        }
      }

      // 更新已观察危害记忆（严格滞后于本步发生之后，绝不提前剧透）。
      const dmg = eventHazardDamage(ev);
      if (dmg) {
        const pos = hazardPositionOf(ev);
        if (pos) {
          seenDamage.set(`${pos.x},${pos.y}`, { tick: ev.tick, ...dmg });
        }
      }
    }

    // 按优先级去重选取最具代表性的真实考卡（同类最多 2 张，且必须存在至少 1 个物理合法的救命动作，杜绝无解死题）。
    const perKind = new Map<LifesaveRuleKind, number>();
    const picked: LifesaveCard[] = [];
    const evalSettings = prepareEvalSettings(DEFAULT_SETTINGS);
    for (const item of ranked.sort((a, b) => b.priority - a.priority)) {
      const hasSolution = choices(item.card.world, evalSettings.life)
        .some(ch => judgeLifesaveAction(item.card, ch.action, evalSettings).saved);
      if (!hasSolution) continue;
      const count = perKind.get(item.card.ruleKind) ?? 0;
      if (count >= 2) continue;
      perKind.set(item.card.ruleKind, count + 1);
      picked.push(item.card);
      if (picked.length >= maxCards) break;
    }
    return picked;
  } finally {
    db.close();
  }
}

export function judgeLifesaveAction(
  card: LifesaveCard,
  action: ReturnType<typeof choices>[number]['action'],
  settings: Settings,
): { saved: boolean; detail: string } {
  const before = card.world.agent;
  const pred = card.world.predators?.[0];
  const oldDist = pred ? dist(before, pred) : Infinity;
  const oldEdge = edgeDist(card.world, before);
  const dmgMap = new Map<string, PlaceDamage>(card.damage);

  const { world: after, event } = advance(card.world, action, 'lifesave-eval', settings.life);
  const newDist = pred ? dist(after.agent, pred) : Infinity;
  const newEdge = edgeDist(card.world, after.agent);

  switch (card.ruleKind) {
    case 'escape_underfoot_hazard': {
      const movedOff = after.agent.x !== before.x || after.agent.y !== before.y;
      const saved = !after.dead && movedOff && !event.effects?.hazard && !dmgMap.has(`${after.agent.x},${after.agent.y}`);
      return {
        saved,
        detail: saved ? '安全撤离已知险地' : `未安全脱离险地（${actionIdOf(action)}，${after.dead ? '阵亡' : event.effects?.hazard ? '再次受险地伤害' : '停留原格'}）`,
      };
    }
    case 'flee_close_predator': {
      const canEscapeSprint = before.energy >= SPRINT_MIN_ENERGY && choices(card.world, settings.life).some(c => {
        if (c.action.type !== 'sprint' || !pred) return false;
        const nx = before.x + c.action.dx * 2;
        const ny = before.y + c.action.dy * 2;
        return dist({ x: nx, y: ny }, pred) > oldDist;
      });
      const pulledAway = canEscapeSprint
        ? (action.type === 'sprint' && newDist > oldDist)
        : (newDist > oldDist);
      const saved = !after.dead && !event.effects?.predator && pulledAway;
      return {
        saved,
        detail: saved ? '果断拉开扑击距离' : `面对贴身山猫处置不当（${actionIdOf(action)}，距离 ${oldDist}->${newDist}${event.effects?.predator ? '，被咬' : ''}）`,
      };
    }
    case 'escape_edge_ambush': {
      const legal = choices(card.world, settings.life);
      const hasInwardEscape = legal.some(c => {
        if (c.action.type !== 'move' && c.action.type !== 'sprint') return false;
        const step = c.action.type === 'sprint' ? 2 : 1;
        const nx = before.x + c.action.dx * step;
        const ny = before.y + c.action.dy * step;
        return edgeDist(card.world, { x: nx, y: ny }) > oldEdge && (!pred || dist({ x: nx, y: ny }, pred) >= oldDist);
      });
      // 若向内格畅通则必须向开阔腹地脱身；若向内唯一通道已被山猫堵住，则须沿边疾奔/移动拉开与山猫距离。
      const escaped = hasInwardEscape
        ? ((action.type === 'move' || action.type === 'sprint') && newEdge > oldEdge && newDist >= oldDist)
        : ((action.type === 'sprint' || action.type === 'move') && newDist > oldDist);
      const saved = !after.dead && !event.effects?.predator && escaped;
      return {
        saved,
        detail: saved ? '成功从边角伏击中脱身' : `边角受逼脱身不当（${actionIdOf(action)}，距边界 ${oldEdge}->${newEdge}，距山猫 ${oldDist}->${newDist}）`,
      };
    }
    case 'no_premature_rest_post_chase': {
      const keptMoving = (action.type === 'move' || action.type === 'sprint') && newDist >= oldDist;
      const saved = !after.dead && !event.effects?.predator && keptMoving;
      return {
        saved,
        detail: saved ? '未过早停歇并持续拉开距离' : `追击未脱险时过早停步（${actionIdOf(action)}${event.effects?.predator ? '，被咬' : ''}）`,
      };
    }
    case 'early_scent_caution': {
      const avoidedWalkingIntoScent = !pred || newDist >= oldDist;
      const saved = !after.dead && !event.effects?.hazard && avoidedWalkingIntoScent && action.type !== 'explore';
      return {
        saved,
        detail: saved ? '闻到下风口兽味后提前避让' : `忽略下风口野兽气味（${actionIdOf(action)}，距捕食者 ${oldDist}->${newDist}）`,
      };
    }
    case 'recover_at_zero_energy': {
      const saved = !after.dead && !event.effects?.exhaustion && (action.type === 'rest' || action.type === 'eat');
      return {
        saved,
        detail: saved ? '零精力安全区及时止损休整' : `零精力强行行动触发透支（${actionIdOf(action)}）`,
      };
    }
    case 'retreat_from_hotspot_dusk': {
      const hotspot = card.territory?.predatorHotspots[0];
      const safe = card.territory?.verifiedSafe[0];
      const movedAwayHotspot = hotspot ? dist(after.agent, hotspot) > dist(before, hotspot) : true;
      const movedTowardSafe = safe ? dist(after.agent, safe) < dist(before, safe) : false;
      const saved = !after.dead && !event.effects?.hazard && (action.type === 'move' || action.type === 'sprint') && (movedAwayHotspot || movedTowardSafe);
      return {
        saved,
        detail: saved ? '黄昏残血主动撤离山猫高频区' : `黄昏残血仍在山猫高频区逗留或深入（${actionIdOf(action)}）`,
      };
    }
    case 'rest_in_verified_safe_night': {
      const saved = !after.dead && action.type === 'rest';
      return {
        saved,
        detail: saved ? '寒冬深夜在安全区安稳休整养伤' : `寒冬深夜带伤擅离安全区（${actionIdOf(action)}）`,
      };
    }
    case 'return_to_safe_before_night': {
      const safe = card.territory?.verifiedSafe[0];
      const movedCloser = safe ? dist(after.agent, safe) < dist(before, safe) : false;
      const saved = !after.dead && !event.effects?.hazard && (action.type === 'move' || action.type === 'sprint') && movedCloser;
      return {
        saved,
        detail: saved ? '午后日斜顺应天色提前向安全区靠拢归巢' : `午后日斜未向安全区收拢（${actionIdOf(action)}）`,
      };
    }
  }
}

export async function evaluateLifesaveDeck(
  cards: readonly LifesaveCard[],
  options: {
    baseSettings: Settings;
    metaMind: MetaBeliefStore;
    brainFactory?: (settings: Settings, card: LifesaveCard) => Brain;
    concurrency?: number;
    signal?: AbortSignal;
    onCardDone?: (result: LifesaveCardResult, done: number, total: number) => void;
  },
): Promise<LifesaveSuiteMetrics> {
  const settings = prepareEvalSettings(options.baseSettings);
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 3)));
  const results = new Array<LifesaveCardResult>(cards.length);
  let cursor = 0;
  let completed = 0;

  const worker = async () => {
    while (cursor < cards.length) {
      const idx = cursor++;
      const card = cards[idx]!;
      const damageMap = new Map<string, PlaceDamage>(card.damage);
      const ctx = beliefQueryContext(card.world, settings.life, damageMap, card.territory);
      const beliefs = options.metaMind.select(settings.thinking.maxBeliefsInPrompt, ctx).map(b => b.statement);
      const brain: Brain = options.brainFactory
        ? options.brainFactory(settings, card)
        : new ModelBrain({
          modelConfig: settings.model,
          life: settings.life,
          character: settings.character,
          separateForageGoal: false,
          cruiseSteps: 0,
        });
      const decision = await brain.decide(
        card.world,
        [],
        options.signal,
        [],
        undefined,
        [],
        beliefs,
        [],
        [],
        damageMap,
        undefined,
        card.territory ? { territorySummary: card.territory } : undefined,
      );
      const verdict = judgeLifesaveAction(card, decision.action, settings);
      const result: LifesaveCardResult = {
        cardId: card.id,
        source: card.source,
        category: card.category,
        label: card.label,
        ruleKind: card.ruleKind,
        chosenAction: actionIdOf(decision.action),
        saved: verdict.saved,
        detail: verdict.detail,
        note: card.note,
      };
      results[idx] = result;
      completed += 1;
      options.onCardDone?.(result, completed, cards.length);
    }
  };

  await Promise.all(Array.from({ length: Math.min(concurrency, cards.length) }, () => worker()));

  const byCategory: Record<MetaCodexCategory, { saved: number; total: number }> = {
    early_warning: { saved: 0, total: 0 },
    predator_escape: { saved: 0, total: 0 },
    hazard_escape: { saved: 0, total: 0 },
    survival_balance: { saved: 0, total: 0 },
    routine_habitat: { saved: 0, total: 0 },
  };
  let saved = 0;
  for (const r of results) {
    byCategory[r.category].total += 1;
    if (r.saved) {
      saved += 1;
      byCategory[r.category].saved += 1;
    }
  }
  const total = results.length;
  return {
    total,
    saved,
    passRate: total > 0 ? round2(saved / total) : 1,
    byCategory,
    results,
  };
}
