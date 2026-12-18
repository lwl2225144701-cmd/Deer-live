import { DEFAULT_SETTINGS, type InitialWorldSettings, type LifeSettings } from '../config/settings.ts';
import type { LearningRecord } from '../agent/learning.ts';

export type Action =
  | { type: 'move'; dx: number; dy: number }
  | { type: 'rest' | 'eat' | 'explore' | 'gift' };
export type Agent = { name: string; x: number; y: number; hunger: number; energy: number; curiosity: number; food: number; health?: number };
// foodRegrowEveryTicks 缺省时沿用世界级节奏；0 表示该地点永不再生（一次性资源）。
// hazard 是隐形危害：视野和观察里看不到，只有身在其中行动时才承受损失——
// 这是“经验才有用”的机制来源：不记得上次结果就会重复吃亏。
export type PlaceHazard = { hunger?: number; energy?: number };
export type PlaceEcologyStage = 'barren' | 'dormant' | 'recovering' | 'normal' | 'lush';
export type Place = { x: number; y: number; name: string; food: number; capacity: number; foodRegrowEveryTicks?: number; hazard?: PlaceHazard; foodCycle?: { period: number; open: number; phase?: number }; restUntilTick?: number };
export type VisitorPosture = 'quiet' | 'offer-food' | 'call' | 'startle';
export type VisitorState = { present: boolean; x: number; y: number; posture: VisitorPosture; offeredFood: number; updatedAtTick: number };
export type VisitorFoodOffer = { x: number; y: number; food: number; placedAtTick: number };
export type DaylightPhase = 'day' | 'dusk' | 'night';
export type WeatherKind = 'clear' | 'rain' | 'snow';
export type SeasonKind = 'spring' | 'summer' | 'autumn' | 'winter';
export type WorldEnvironment = {
  daylight: DaylightPhase;
  weather: WeatherKind;
  season: SeasonKind;
  cottageLampOn: boolean;
  manualOverride?: boolean;
};
export type EnvironmentPatch = Partial<WorldEnvironment>;
export type VisitorActionInput =
  | { type: 'offer-food' | 'call' | 'startle' | 'quiet'; x: number; y: number }
  | { type: 'leave' }
  | { type: 'toggle-lamp' }
  | { type: 'set-lamp'; on: boolean };
export type VisitorPerception = { present: boolean; x: number; y: number; posture: VisitorPosture; offeredFood: number; distance: number };
export type KeepsakeKind = 'wildflower' | 'pinecone' | 'pebble';
export type Keepsake = {
  id: string;
  kind: KeepsakeKind;
  name: string;
  fromPlace: string;
  dropPlace: string;
  x: number;
  y: number;
  placedAtTick: number;
};
export type MeetingSpot = { x: number; y: number; name: string; count: number };
export type AdvanceContext = { visitorUnfamiliar?: boolean; visitorFamiliar?: boolean; recentlyInjured?: boolean };
export const STARTLE_ENERGY_LOSS = 8;
export const VISITOR_HEARING_RADIUS = 5;
export const VISITOR_QUIET_RADIUS = 3;
export const VISITOR_CARE_ENERGY_GAIN = 6;
export const VISITOR_CARE_HEALTH_GAIN = 2;
export const VISITOR_GUIDE_ENERGY_GAIN = 4;
export const VISITOR_LAMP_REST_BONUS = 5;
export const HARSH_WEATHER_EXTRA_ENERGY_COST = 1;
export const DAY_CYCLE_TICKS = 24;
export const WEATHER_CYCLE_TICKS = 36;
export const SEASON_CYCLE_TICKS = 96;
export const MAX_VISITOR_OFFERED_FOOD = 2;
export const MAX_VISITOR_OFFER_SPOTS = 6;
export const MEETING_SPOT_MIN_COUNT = 3;
export const MAX_KEEPSAKES = 4;
export const KEEPSAKE_COOLDOWN_TICKS = 10;
export const SEASON_REGROW_MULTIPLIER: Record<SeasonKind, number> = { spring: 1.0, summer: 0.75, autumn: 0.65, winter: 2.0 };
export const PLACE_RECOVERY_TICKS = 6;
export const WINTER_PLACE_RECOVERY_TICKS = 10;
export const FAMILIAR_NEST_MIN_RESTS = 3;
export const FAMILIAR_NEST_REST_BONUS = 2;
export const FAMILIAR_TRAIL_MIN_VISITS = 5;

export function effectiveRegrowCadence(place: Place, life: LifeSettings = DEFAULT_SETTINGS.life, season?: SeasonKind): number {
  const base = place.foodRegrowEveryTicks ?? life.foodRegrowEveryTicks;
  if (base <= 0) return 0;
  if (!season) return base;
  return Math.max(1, Math.round(base * SEASON_REGROW_MULTIPLIER[season]));
}

export function placeEcologyState(place: Place, tick: number, season?: SeasonKind): PlaceEcologyStage {
  if (place.capacity <= 0) return 'barren';
  if (!foodAvailable(place, tick)) return 'dormant';
  if (place.restUntilTick !== undefined && tick < place.restUntilTick) return 'recovering';
  if (place.food === 0 && season === 'winter') return 'dormant';
  if (place.food >= place.capacity && (!season || season === 'summer' || season === 'autumn')) return 'lush';
  return 'normal';
}

// 食物季节性：周期内前 open 步可见可采，其余步隐藏（迁移/枯竭期）。
// 对鹿完全隐形——只能靠亲身经历或经验线索知道“这里现在没 food 但过阵子有”。
export function foodAvailable(place: Place, tick: number): boolean {
  const cycle = place.foodCycle;
  if (!cycle || !Number.isInteger(cycle.period) || cycle.period < 1) return true;
  const open = Math.max(0, Math.min(cycle.period, cycle.open));
  const phase = cycle.phase ?? 0;
  return ((tick + phase) % cycle.period) < open;
}
// dead：体力耗尽后的世界终态；health：0–100，饥饿顶格时持续流失，进食恢复。
export type World = {
  version: 2;
  tick: number;
  width: number;
  height: number;
  agent: Agent;
  places: Place[];
  visits: Record<string, number>;
  restSpots?: Record<string, number>;
  seenPlaces?: string[];
  visitor?: VisitorState;
  visitorOffers?: VisitorFoodOffer[];
  visitorLandmarks?: Record<string, number>;
  keepsakes?: Keepsake[];
  environment?: WorldEnvironment;
  dead?: boolean;
};
export type Cognition = { source: 'rule' | 'ollama' | 'fallback'; model?: string; latencyMs?: number; offeredMemoryIds?: string[]; offeredExperienceTicks?: number[]; offeredExperienceHints?: string[]; offeredSelfBeliefs?: number; offeredDesires?: number; error?: string };
export type EventHazardEffect = { place: string; extraHunger: number; energyLoss: number };
export type EventVisitorEffect = {
  kind: 'food' | 'care-feed' | 'care-guide' | 'startle' | 'quiet';
  energyDelta: number;
  natural?: boolean;
};
export type EventEnvironmentEffect = {
  kind: 'lamp-shelter' | 'weather-drain';
  energyDelta: number;
  weather: WeatherKind;
  daylight: DaylightPhase;
  place?: string;
};
export type EventKeepsakeEffect = {
  id: string;
  kind: KeepsakeKind;
  name: string;
  fromPlace: string;
  dropPlace: string;
  x: number;
  y: number;
};
export type EventEffects = {
  hazard?: EventHazardEffect;
  visitor?: EventVisitorEffect;
  visitorIntent?: 'approach-visitor' | 'keep-distance' | 'rest';
  environment?: EventEnvironmentEffect;
  keepsake?: EventKeepsakeEffect;
};
export type Event = { tick: number; action: Action; reason: string; outcome: string; observation?: { x: number; y: number; place: string; foodRemaining: number }; experience?: { before: Agent; after: Agent }; cognition?: Cognition; learning?: LearningRecord; effects?: EventEffects };
export type Choice = { id: string; label: string; action: Action };
const clamp = (n: number) => Math.max(0, Math.min(100, n));
const key = (x: number, y: number) => `${x},${y}`;
const integer = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

function places(width: number, height: number): Place[] {
  return structuredClone(DEFAULT_SETTINGS.initialWorld.places).filter(p => p.x < width && p.y < height);
}
export function initialWorld(initial: InitialWorldSettings = DEFAULT_SETTINGS.initialWorld): World {
  const seed = structuredClone(initial);
  const world: World = { ...seed, version: 2, tick: 0, agent: { ...seed.agent, health: seed.agent.health ?? 100 }, visits: { [key(seed.agent.x, seed.agent.y)]: 1 } };
  validateWorld(world);
  return world;
}
export function validateWorld(value: unknown): asserts value is World {
  const w = value as World;
  if (w && w.dead !== undefined && typeof w.dead !== 'boolean') throw new Error('无效的死亡状态');
  const a = w?.agent;
  if (!w || w.version !== 2 || !integer(w.tick) || w.tick < 0 || !integer(w.width) || w.width < 1 || !integer(w.height) || w.height < 1 || !a || typeof a.name !== 'string' || !a.name.trim() || !integer(a.x) || a.x < 0 || a.x >= w.width || !integer(a.y) || a.y < 0 || a.y >= w.height || !integer(a.food) || a.food < 0 || (a.health !== undefined && (!integer(a.health) || a.health < 0 || a.health > 100)) || ![a.hunger, a.energy, a.curiosity].every(n => integer(n) && n >= 0 && n <= 100)) throw new Error('无效的世界状态，无法继续运行');
  if (!Array.isArray(w.places) || w.places.some(p => !p || !integer(p.x) || !integer(p.y) || p.x < 0 || p.x >= w.width || p.y < 0 || p.y >= w.height || typeof p.name !== 'string' || !p.name.trim() || !integer(p.food) || !integer(p.capacity) || p.food < 0 || p.food > p.capacity || (p.foodRegrowEveryTicks !== undefined && (!integer(p.foodRegrowEveryTicks) || p.foodRegrowEveryTicks < 0 || p.foodRegrowEveryTicks > 1000000)) || (p.hazard !== undefined && (!p.hazard || typeof p.hazard !== 'object' || [p.hazard.hunger, p.hazard.energy].some(v => v !== undefined && (!integer(v) || v < 0 || v > 100)))) || (p.foodCycle !== undefined && (!p.foodCycle || typeof p.foodCycle !== 'object' || !integer(p.foodCycle.period) || p.foodCycle.period < 1 || !integer(p.foodCycle.open) || p.foodCycle.open < 0 || (p.foodCycle.phase !== undefined && (!integer(p.foodCycle.phase) || p.foodCycle.phase < 0)))) || (p.restUntilTick !== undefined && (!integer(p.restUntilTick) || p.restUntilTick < 0 || p.restUntilTick > 1000000000))) || new Set(w.places.map(p => key(p.x, p.y))).size !== w.places.length) throw new Error('无效的地点或资源状态');
  if (!w.visits || typeof w.visits !== 'object' || Array.isArray(w.visits) || Object.entries(w.visits).some(([position, count]) => {
    const match = /^(\d+),(\d+)$/.exec(position);
    return !match || Number(match[1]) >= w.width || Number(match[2]) >= w.height || !integer(count) || count < 1;
  })) throw new Error('无效的探索记录');
  if (w.seenPlaces !== undefined) {
    const positions = new Set(w.places.map(p => key(p.x, p.y)));
    if (!Array.isArray(w.seenPlaces) || w.seenPlaces.some(position => !positions.has(position))) throw new Error('无效的地点观察记录');
  }
  if (w.visitor !== undefined) {
    const v = w.visitor;
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['present', 'x', 'y', 'posture', 'offeredFood', 'updatedAtTick'].includes(k))
      || typeof v.present !== 'boolean' || !integer(v.x) || v.x < 0 || v.x >= w.width || !integer(v.y) || v.y < 0 || v.y >= w.height
      || !['quiet', 'offer-food', 'call', 'startle'].includes(v.posture) || !integer(v.offeredFood) || v.offeredFood < 0 || v.offeredFood > MAX_VISITOR_OFFERED_FOOD
      || !integer(v.updatedAtTick) || v.updatedAtTick < 0) throw new Error('无效的访客状态');
  }
  if (w.visitorOffers !== undefined) {
    if (!Array.isArray(w.visitorOffers) || w.visitorOffers.length > MAX_VISITOR_OFFER_SPOTS) throw new Error('无效的访客留果状态');
    const seenOffers = new Set<string>();
    for (const offer of w.visitorOffers) {
      if (!offer || typeof offer !== 'object' || Array.isArray(offer)
        || Object.keys(offer).some(k => !['x', 'y', 'food', 'placedAtTick'].includes(k))
        || !integer(offer.x) || offer.x < 0 || offer.x >= w.width
        || !integer(offer.y) || offer.y < 0 || offer.y >= w.height
        || !integer(offer.food) || offer.food < 1 || offer.food > MAX_VISITOR_OFFERED_FOOD
        || !integer(offer.placedAtTick) || offer.placedAtTick < 0) {
        throw new Error('无效的访客留果状态');
      }
      const pos = key(offer.x, offer.y);
      if (seenOffers.has(pos)) throw new Error('无效的访客留果状态');
      seenOffers.add(pos);
    }
  }
  if (w.environment !== undefined) {
    const env = w.environment;
    if (!env || typeof env !== 'object' || Array.isArray(env)
      || Object.keys(env).some(k => !['daylight', 'weather', 'season', 'cottageLampOn', 'manualOverride'].includes(k))
      || !['day', 'dusk', 'night'].includes(env.daylight)
      || !['clear', 'rain', 'snow'].includes(env.weather)
      || !['spring', 'summer', 'autumn', 'winter'].includes(env.season)
      || typeof env.cottageLampOn !== 'boolean'
      || (env.manualOverride !== undefined && typeof env.manualOverride !== 'boolean')) {
      throw new Error('无效的环境状态');
    }
  }
  if (w.visitorLandmarks !== undefined) {
    if (!w.visitorLandmarks || typeof w.visitorLandmarks !== 'object' || Array.isArray(w.visitorLandmarks)
      || Object.entries(w.visitorLandmarks).some(([position, count]) => {
        const match = /^(\d+),(\d+)$/.exec(position);
        return !match || Number(match[1]) >= w.width || Number(match[2]) >= w.height || !integer(count) || count < 1;
      })) {
      throw new Error('无效的常遇地标记录');
    }
  }
  if (w.keepsakes !== undefined) {
    if (!Array.isArray(w.keepsakes) || w.keepsakes.length > MAX_KEEPSAKES) throw new Error('无效的回赠小物状态');
    const seenIds = new Set<string>();
    for (const ks of w.keepsakes) {
      if (!ks || typeof ks !== 'object' || Array.isArray(ks)
        || Object.keys(ks).some(k => !['id', 'kind', 'name', 'fromPlace', 'dropPlace', 'x', 'y', 'placedAtTick'].includes(k))
        || typeof ks.id !== 'string' || !ks.id.trim() || seenIds.has(ks.id)
        || !['wildflower', 'pinecone', 'pebble'].includes(ks.kind)
        || typeof ks.name !== 'string' || !ks.name.trim()
        || typeof ks.fromPlace !== 'string' || !ks.fromPlace.trim()
        || typeof ks.dropPlace !== 'string' || !ks.dropPlace.trim()
        || !integer(ks.x) || ks.x < 0 || ks.x >= w.width
        || !integer(ks.y) || ks.y < 0 || ks.y >= w.height
        || !integer(ks.placedAtTick) || ks.placedAtTick < 0) {
        throw new Error('无效的回赠小物状态');
      }
      seenIds.add(ks.id);
    }
  }
  if (w.restSpots !== undefined) {
    if (!w.restSpots || typeof w.restSpots !== 'object' || Array.isArray(w.restSpots)
      || Object.entries(w.restSpots).some(([position, count]) => {
        const match = /^(\d+),(\d+)$/.exec(position);
        return !match || Number(match[1]) >= w.width || Number(match[2]) >= w.height || !integer(count) || count < 1;
      })) {
      throw new Error('无效的休息草窝记录');
    }
  }
}
// Old M0 snapshots keep all existing agent attributes and simulation time.
export function restoreWorld(value: unknown): World {
  if (value && typeof value === 'object' && 'version' in value && value.version === 1) {
    const old = value as Omit<World, 'version' | 'places' | 'visits'>;
    value = { ...old, version: 2, places: places(old.width, old.height), visits: { [key(old.agent?.x, old.agent?.y)]: 1 }, agent: { ...old.agent, health: old.agent?.health ?? 100 } };
  }
  // 兼容 V0.1 存档：将单点 visitor.offeredFood 迁移为独立 visitorOffers 列表。
  if (value && typeof value === 'object' && 'visitor' in value && !('visitorOffers' in value)) {
    const candidate = value as World;
    if (candidate.visitor && typeof candidate.visitor.offeredFood === 'number' && candidate.visitor.offeredFood > 0) {
      value = {
        ...candidate,
        visitorOffers: [{
          x: candidate.visitor.x,
          y: candidate.visitor.y,
          food: candidate.visitor.offeredFood,
          placedAtTick: candidate.visitor.updatedAtTick,
        }],
      };
    }
  }
  validateWorld(value);
  return value;
}
export function isShelterPlace(place: Place | undefined): boolean {
  return Boolean(place && /小屋$|木屋$|住所$/.test(place.name));
}

export function cottageOf(world: World): Place | null {
  return world.places.find(p => isShelterPlace(p)) ?? null;
}

export function keepsakesOf(world: World): Keepsake[] {
  return world.keepsakes ? structuredClone(world.keepsakes) : [];
}

export function visitorLandmarksOf(world: World): Record<string, number> {
  return world.visitorLandmarks ? { ...world.visitorLandmarks } : {};
}

export function familiarNestsOf(world: World): { x: number; y: number; count: number; name: string }[] {
  const spots = world.restSpots;
  if (!spots) return [];
  const result: { x: number; y: number; count: number; name: string }[] = [];
  for (const [posKey, count] of Object.entries(spots)) {
    if (count < FAMILIAR_NEST_MIN_RESTS) continue;
    const match = /^(\d+),(\d+)$/.exec(posKey);
    if (!match) continue;
    const x = Number(match[1]);
    const y = Number(match[2]);
    const place = world.places.find(p => p.x === x && p.y === y);
    if (place?.hazard) continue;
    result.push({ x, y, count, name: place?.name ?? '林间草窝' });
  }
  return result.sort((a, b) => b.count - a.count || a.x - b.x || a.y - b.y);
}

export function isFamiliarNestAt(world: World, x: number, y: number): boolean {
  const count = world.restSpots?.[key(x, y)] ?? 0;
  if (count < FAMILIAR_NEST_MIN_RESTS) return false;
  return !world.places.some(p => p.x === x && p.y === y && p.hazard);
}

export function familiarTrailsOf(world: World): { x: number; y: number; visits: number }[] {
  const result: { x: number; y: number; visits: number }[] = [];
  for (const [posKey, visits] of Object.entries(world.visits)) {
    if (visits < FAMILIAR_TRAIL_MIN_VISITS) continue;
    const match = /^(\d+),(\d+)$/.exec(posKey);
    if (!match) continue;
    result.push({ x: Number(match[1]), y: Number(match[2]), visits });
  }
  return result.sort((a, b) => b.visits - a.visits || a.x - b.x || a.y - b.y);
}

export function resolveLandmarkSpot(world: World, x: number, y: number): { key: string; x: number; y: number; name: string } {
  const exact = world.places.find(p => p.x === x && p.y === y);
  if (exact) return { key: key(exact.x, exact.y), x: exact.x, y: exact.y, name: exact.name };

  // 六区森林木桥区域（溪畔木桥头）优先聚合成自然地标
  if (world.width >= 14 && x >= 4 && x <= 6 && y >= 3 && y <= 5) {
    const bridgeSpot = world.places.find(p => p.x === 5 && p.y === 3);
    if (y === 4 || !bridgeSpot) {
      return { key: key(5, 4), x: 5, y: 4, name: '溪畔木桥头' };
    }
  }

  let nearest: { place: Place; dist: number } | null = null;
  for (const place of world.places) {
    const dist = Math.abs(place.x - x) + Math.abs(place.y - y);
    if (dist <= 2 && (!nearest || dist < nearest.dist)) {
      nearest = { place, dist };
    }
  }
  if (nearest) {
    return { key: key(nearest.place.x, nearest.place.y), x: nearest.place.x, y: nearest.place.y, name: nearest.place.name };
  }
  return { key: key(x, y), x, y, name: '林间草地' };
}

function landmarkNameAt(world: World, x: number, y: number): string {
  const exact = world.places.find(p => p.x === x && p.y === y);
  if (exact) return exact.name;
  if (world.width >= 14 && x === 5 && y === 4) return '溪畔木桥头';
  return '林间草地';
}

export function emergentMeetingSpot(world: World): MeetingSpot | null {
  const counts = world.visitorLandmarks;
  if (!counts) return null;
  let best: MeetingSpot | null = null;
  for (const [posKey, count] of Object.entries(counts)) {
    if (count < MEETING_SPOT_MIN_COUNT) continue;
    const match = /^(\d+),(\d+)$/.exec(posKey);
    if (!match) continue;
    const x = Number(match[1]);
    const y = Number(match[2]);
    const candidate: MeetingSpot = { x, y, name: landmarkNameAt(world, x, y), count };
    if (!best || candidate.count > best.count || (candidate.count === best.count && posKey < key(best.x, best.y))) {
      best = candidate;
    }
  }
  return best;
}

export function keepsakeForCurrentLocation(world: World): { kind: KeepsakeKind; name: string; fromPlace: string } | null {
  const a = world.agent;
  const here = world.places.find(p => p.x === a.x && p.y === a.y);
  if (isShelterPlace(here)) return null;
  const pname = here?.name ?? '';

  if (/花甸|草莓|向阳/.test(pname) || (world.width >= 14 && a.x >= 18)) {
    return { kind: 'wildflower', name: '高地野花', fromPlace: pname || '高地花甸' };
  }
  if (/松林|松根|倒木/.test(pname) || (world.width >= 14 && a.x >= 12 && a.x <= 15)) {
    return { kind: 'pinecone', name: '松林松果', fromPlace: pname || '针叶松林' };
  }
  if (/溪|浅滩|池塘|湿地|苔岩/.test(pname) || (world.width >= 14 && a.x >= 4 && a.x <= 6)) {
    return { kind: 'pebble', name: '溪畔鹅卵石', fromPlace: pname || '溪边浅滩' };
  }
  if (here && !here.hazard) {
    return { kind: 'wildflower', name: '林间野花', fromPlace: here.name };
  }
  return null;
}

export function canOfferKeepsake(world: World, life: LifeSettings = DEFAULT_SETTINGS.life, visitorFamiliar = false): boolean {
  if (!visitorFamiliar || world.dead) return false;
  if (world.agent.hunger >= life.hungryAt || world.agent.energy <= life.tiredAt) return false;
  const current = keepsakesOf(world);
  if (current.length >= MAX_KEEPSAKES) return false;
  const lastTick = current.reduce((maxT, item) => Math.max(maxT, item.placedAtTick), -KEEPSAKE_COOLDOWN_TICKS);
  if (world.tick - lastTick < KEEPSAKE_COOLDOWN_TICKS) return false;
  return keepsakeForCurrentLocation(world) !== null;
}

export function choices(world: World, life: LifeSettings = DEFAULT_SETTINGS.life, options: { canGift?: boolean } = {}): Choice[] {
  const { agent: a } = world;
  const result: Choice[] = [{ id: 'explore', label: '仔细探索脚下的位置，有食物时采集一份', action: { type: 'explore' } }, { id: 'rest', label: `休息恢复精力 +${life.restEnergyGain}`, action: { type: 'rest' } }];
  if (a.food > 0) result.push({ id: 'eat', label: `吃一份随身食物，饥饿 -${life.eatHungerRelief}`, action: { type: 'eat' } });
  if (options.canGift) {
    const ks = keepsakeForCurrentLocation(world);
    if (ks) {
      result.push({ id: 'gift', label: `顺路衔回一件${ks.name}放到小屋门口或常遇地标（非强制）`, action: { type: 'gift' } });
    }
  }
  for (const [id, dx, dy] of [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]] as const) {
    if (a.x + dx >= 0 && a.x + dx < world.width && a.y + dy >= 0 && a.y + dy < world.height) result.push({ id, label: `移动到 (${a.x + dx},${a.y + dy})，到访 ${world.visits[key(a.x + dx, a.y + dy)] || 0} 次`, action: { type: 'move', dx, dy } });
  }
  return result;
}
export function visitorOffersOf(world: World): VisitorFoodOffer[] {
  if (world.visitorOffers !== undefined) return world.visitorOffers;
  if (world.visitor && world.visitor.offeredFood > 0) {
    return [{ x: world.visitor.x, y: world.visitor.y, food: world.visitor.offeredFood, placedAtTick: world.visitor.updatedAtTick }];
  }
  return [];
}

export function visitorFoodAt(world: World, x: number, y: number): number {
  return visitorOffersOf(world).find(offer => offer.x === x && offer.y === y)?.food ?? 0;
}

export function visibleVisitorOffers(world: World, life: LifeSettings = DEFAULT_SETTINGS.life): (VisitorFoodOffer & { distance: number })[] {
  const a = world.agent;
  return visitorOffersOf(world)
    .filter(offer => offer.food > 0 && Math.max(Math.abs(offer.x - a.x), Math.abs(offer.y - a.y)) <= life.visionRadius)
    .map(offer => ({ ...offer, distance: Math.abs(offer.x - a.x) + Math.abs(offer.y - a.y) }))
    .sort((x, y) => x.distance - y.distance);
}

export function perceivableVisitor(world: World, life: LifeSettings = DEFAULT_SETTINGS.life): VisitorPerception | null {
  const v = world.visitor;
  if (!v) return null;
  const a = world.agent;
  const chebyshev = Math.max(Math.abs(v.x - a.x), Math.abs(v.y - a.y));
  const hearingRadius = Math.max(life.visionRadius, VISITOR_HEARING_RADIUS);
  const presencePerceived = v.present && chebyshev <= (v.posture === 'call' ? hearingRadius : life.visionRadius);
  const foodHere = visitorFoodAt(world, v.x, v.y);
  const foodVisible = foodHere > 0 && chebyshev <= life.visionRadius;
  if (!presencePerceived && !foodVisible) return null;
  return {
    present: presencePerceived,
    x: v.x,
    y: v.y,
    posture: presencePerceived ? v.posture : 'quiet',
    offeredFood: foodVisible || (presencePerceived && foodHere > 0) ? foodHere : 0,
    distance: Math.abs(v.x - a.x) + Math.abs(v.y - a.y),
  };
}

export function naturalDaylight(tick: number): DaylightPhase {
  const step = ((tick % DAY_CYCLE_TICKS) + DAY_CYCLE_TICKS) % DAY_CYCLE_TICKS;
  if (step < 14) return 'day';
  if (step < 18) return 'dusk';
  return 'night';
}

const SEASON_ORDER: readonly SeasonKind[] = ['spring', 'summer', 'autumn', 'winter'];

export function naturalSeason(tick: number): SeasonKind {
  const yearTicks = SEASON_CYCLE_TICKS * SEASON_ORDER.length;
  const step = ((tick % yearTicks) + yearTicks) % yearTicks;
  return SEASON_ORDER[Math.floor(step / SEASON_CYCLE_TICKS)];
}

export function naturalWeather(tick: number, season: SeasonKind = 'spring'): WeatherKind {
  const step = ((tick % WEATHER_CYCLE_TICKS) + WEATHER_CYCLE_TICKS) % WEATHER_CYCLE_TICKS;
  if (step < 26) return 'clear';
  return season === 'winter' ? 'snow' : 'rain';
}

export function environmentOf(world: World): WorldEnvironment {
  if (world.environment) return structuredClone(world.environment);
  const season = naturalSeason(world.tick);
  return {
    daylight: naturalDaylight(world.tick),
    weather: naturalWeather(world.tick, season),
    season,
    cottageLampOn: false,
  };
}

export function applyEnvironmentPatch(world: World, patch: EnvironmentPatch): World {
  validateWorld(world);
  if (world.dead) throw new Error('小鹿已倒下，世界进入终局');
  const next: World = structuredClone(world);
  const current = environmentOf(next);
  const manualTouched = patch.daylight !== undefined || patch.weather !== undefined || patch.season !== undefined;
  const manualOverride = patch.manualOverride !== undefined
    ? patch.manualOverride
    : (manualTouched ? true : current.manualOverride);
  const season = manualOverride === false ? (patch.season ?? naturalSeason(next.tick)) : (patch.season ?? current.season);
  next.environment = {
    daylight: manualOverride === false ? naturalDaylight(next.tick) : (patch.daylight ?? current.daylight),
    weather: manualOverride === false ? naturalWeather(next.tick, season) : (patch.weather ?? current.weather),
    season,
    cottageLampOn: patch.cottageLampOn ?? current.cottageLampOn,
    ...(manualOverride ? { manualOverride: true } : {}),
  };
  validateWorld(next);
  return next;
}

export function applyVisitorAction(world: World, input: VisitorActionInput): World {
  validateWorld(world);
  if (world.dead) throw new Error('小鹿已倒下，世界进入终局');
  if (input.type === 'toggle-lamp') {
    const current = environmentOf(world);
    return applyEnvironmentPatch(world, { cottageLampOn: !current.cottageLampOn });
  }
  if (input.type === 'set-lamp') {
    return applyEnvironmentPatch(world, { cottageLampOn: Boolean(input.on) });
  }
  const next: World = structuredClone(world);
  const offers = structuredClone(visitorOffersOf(next));
  if (input.type === 'leave') {
    if (next.visitor) {
      const foodHere = offers.find(o => o.x === next.visitor!.x && o.y === next.visitor!.y)?.food ?? 0;
      next.visitor = { ...next.visitor, present: false, posture: 'quiet', offeredFood: foodHere, updatedAtTick: next.tick };
    }
    if (offers.length > 0 || next.visitorOffers !== undefined) next.visitorOffers = offers;
    validateWorld(next);
    return next;
  }
  if (!integer(input.x) || !integer(input.y) || input.x < 0 || input.x >= next.width || input.y < 0 || input.y >= next.height) {
    throw new Error('访客位置超出地图范围');
  }
  if (input.type === 'offer-food') {
    const existing = offers.find(o => o.x === input.x && o.y === input.y);
    if (existing) {
      existing.food = Math.min(MAX_VISITOR_OFFERED_FOOD, existing.food + 1);
      existing.placedAtTick = next.tick;
    } else {
      if (offers.length >= MAX_VISITOR_OFFER_SPOTS) {
        let oldestIndex = 0;
        for (let i = 1; i < offers.length; i++) {
          if (offers[i].placedAtTick < offers[oldestIndex].placedAtTick) oldestIndex = i;
        }
        offers.splice(oldestIndex, 1);
      }
      offers.push({ x: input.x, y: input.y, food: 1, placedAtTick: next.tick });
    }
    next.visitorOffers = offers;
  } else if (offers.length > 0 || next.visitorOffers !== undefined) {
    next.visitorOffers = offers;
  }
  const offeredFood = offers.find(o => o.x === input.x && o.y === input.y)?.food ?? 0;
  next.visitor = {
    present: true,
    x: input.x,
    y: input.y,
    posture: input.type,
    offeredFood,
    updatedAtTick: next.tick,
  };
  // 统计访客在主要地标的真实陪伴/留果频次，自然涌现常遇地标（惊动不计入）
  if (input.type === 'quiet' || input.type === 'offer-food' || input.type === 'call') {
    const spot = resolveLandmarkSpot(next, input.x, input.y);
    const landmarks = visitorLandmarksOf(next);
    landmarks[spot.key] = (landmarks[spot.key] || 0) + 1;
    next.visitorLandmarks = landmarks;
  }
  validateWorld(next);
  return next;
}

export function perceive(world: World, life: LifeSettings = DEFAULT_SETTINGS.life, options: { canGift?: boolean } = {}) {
  const a = world.agent;
  const nearby = [];
  for (let y = Math.max(0, a.y - life.visionRadius); y <= Math.min(world.height - 1, a.y + life.visionRadius); y++) {
    for (let x = Math.max(0, a.x - life.visionRadius); x <= Math.min(world.width - 1, a.x + life.visionRadius); x++) {
      const p = world.places.find(p => p.x === x && p.y === y);
      nearby.push({ x, y, name: p?.name || '草地', food: p && foodAvailable(p, world.tick) ? p.food : 0, visits: world.visits[key(x, y)] || 0 });
    }
  }
  const visitor = perceivableVisitor(world, life);
  const offers = visibleVisitorOffers(world, life);
  const cottage = cottageOf(world);
  const envView = world.environment
    ? {
        daylight: world.environment.daylight,
        weather: world.environment.weather,
        season: world.environment.season,
        cottageLampOn: world.environment.cottageLampOn,
        ...(cottage ? { cottage: { name: cottage.name, x: cottage.x, y: cottage.y, distance: Math.abs(cottage.x - a.x) + Math.abs(cottage.y - a.y) } } : {}),
      }
    : null;
  const meetingSpot = emergentMeetingSpot(world);
  const meetingView = meetingSpot
    ? { ...meetingSpot, distance: Math.abs(meetingSpot.x - a.x) + Math.abs(meetingSpot.y - a.y) }
    : null;
  return {
    tick: world.tick,
    self: { ...a },
    thresholds: { hungryAt: life.hungryAt, tiredAt: life.tiredAt, curiousAt: life.curiousAt },
    nearby,
    ...(visitor ? { visitor } : {}),
    ...(offers.length ? { visitorOffers: offers.map(({ x, y, food, distance }) => ({ x, y, food, distance })) } : {}),
    ...(envView ? { environment: envView } : {}),
    ...(meetingView ? { meetingSpot: meetingView } : {}),
    ...(isFamiliarNestAt(world, a.x, a.y) ? { familiarNest: true } : {}),
    choices: choices(world, life, { canGift: options.canGift }).map(({ id, label }) => ({ id, label })),
  };
}
function visiblePlacePositions(world: World, life: LifeSettings): string[] {
  const { x, y } = world.agent;
  return world.places.filter(place => Math.max(Math.abs(place.x - x), Math.abs(place.y - y)) <= life.visionRadius)
    .map(place => key(place.x, place.y));
}

export function knownPlaceNames(world: World, life: LifeSettings = DEFAULT_SETTINGS.life): Set<string> {
  const seen = new Set([...(world.seenPlaces ?? []), ...visiblePlacePositions(world, life)]);
  return new Set(world.places.filter(place => {
    const position = key(place.x, place.y);
    return world.visits[position] > 0 || seen.has(position);
  }).map(place => place.name));
}

export function decide(world: World, life: LifeSettings = DEFAULT_SETTINGS.life): { action: Action; reason: string } {
  const a = world.agent;
  if (a.hunger >= life.hungryAt && a.food > 0) return { action: { type: 'eat' }, reason: '饥饿，需要补充食物' };
  if (a.energy <= life.tiredAt) return { action: { type: 'rest' }, reason: '精力不足，需要休息' };
  const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  const here = world.places.find(p => p.x === a.x && p.y === a.y);
  if ((a.hunger >= life.hungryAt && a.food < maxCarryFood && ((here && here.food > 0 && foodAvailable(here, world.tick)) || visitorFoodAt(world, a.x, a.y) > 0)) || a.curiosity >= life.curiousAt) return { action: { type: 'explore' }, reason: '探索当前位置并寻找食物' };
  // 饥饿且脚下无可用食物：向最近的有食物且在季内的地点走一步
  if (a.hunger >= life.hungryAt) {
    const target = world.places
      .filter(p => p.food > 0 && foodAvailable(p, world.tick))
      .map(p => ({ p, distance: Math.abs(p.x - a.x) + Math.abs(p.y - a.y) }))
      .filter(({ distance }) => distance > 0)
      .sort((x, y) => x.distance - y.distance)[0];
    if (target) {
      const dx = Math.sign(target.p.x - a.x);
      const dy = Math.sign(target.p.y - a.y);
      const action: Action = dx !== 0 ? { type: 'move', dx, dy: 0 } : { type: 'move', dx: 0, dy };
      return { action, reason: `饥饿，前往${target.p.name}` };
    }
  }
  const moves = choices(world, life).filter(c => c.action.type === 'move');
  moves.sort((aChoice, bChoice) => {
    const aMove = aChoice.action as Extract<Action, { type: 'move' }>; const bMove = bChoice.action as Extract<Action, { type: 'move' }>;
    return (world.visits[key(a.x + aMove.dx, a.y + aMove.dy)] || 0) - (world.visits[key(a.x + bMove.dx, a.y + bMove.dy)] || 0);
  });
  return moves.length ? { action: moves[0].action, reason: '前往较少到访的地方' } : { action: { type: 'rest' }, reason: '当前位置无法移动' };
}
export function advance(world: World, action: Action, reason: string, life: LifeSettings = DEFAULT_SETTINGS.life, context: AdvanceContext = {}): { world: World; event: Event } {
  validateWorld(world);
  if (world.dead) throw new Error('小鹿已倒下，世界进入终局');
  const next: World = structuredClone(world);
  const a = next.agent;
  const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  const effects: EventEffects = {};
  // 隐形危害：本轮行动发生在危害地点上，身体承受损失并同时写入结构化效果与结果文本。
  const hazardPlace = world.places.find(p => p.x === a.x && p.y === a.y && p.hazard);
  let hazardNote = '';
  if (hazardPlace?.hazard) {
    const hungerBeforeHazard = a.hunger;
    const energyBeforeHazard = a.energy;
    a.hunger = clamp(a.hunger + (hazardPlace.hazard.hunger || 0));
    a.energy = clamp(a.energy - (hazardPlace.hazard.energy || 0));
    const extraHunger = a.hunger - hungerBeforeHazard;
    const energyLoss = energyBeforeHazard - a.energy;
    if (extraHunger > 0 || energyLoss > 0) {
      effects.hazard = { place: hazardPlace.name, extraHunger, energyLoss };
      hazardNote = `（${hazardPlace.name}的危险在消耗身体：饥饿+${extraHunger}，精力-${energyLoss}）`;
    }
  }
  // 每个地点可声明独立的再生节奏（0 = 永不再生）；开启环境系统时叠加季节再生系数与过采休养期。
  for (const p of next.places) {
    if (p.restUntilTick !== undefined && next.tick + 1 >= p.restUntilTick) {
      delete p.restUntilTick;
    }
    if (p.restUntilTick !== undefined && next.tick + 1 < p.restUntilTick) continue;
    const cadence = effectiveRegrowCadence(p, life, next.environment?.season);
    if (cadence >= 1 && (next.tick + 1) % cadence === 0) p.food = Math.min(p.capacity, p.food + 1);
  }
  let outcome: string;
  let observation: Event['observation'];
  let collectedFromVisitor = false;
  let envNote = '';
  switch (action?.type) {
    case 'move':
      if (!Number.isInteger(action.dx) || !Number.isInteger(action.dy) || Math.abs(action.dx) + Math.abs(action.dy) !== 1 || a.x + action.dx < 0 || a.x + action.dx >= next.width || a.y + action.dy < 0 || a.y + action.dy >= next.height) throw new Error('非法移动');
      a.x += action.dx; a.y += action.dy; a.energy = clamp(a.energy - life.moveEnergyCost);
      next.visits[key(a.x, a.y)] = (next.visits[key(a.x, a.y)] || 0) + 1;
      outcome = `移动到 (${a.x}, ${a.y})`; break;
    case 'rest': {
      a.energy = clamp(a.energy + life.restEnergyGain);
      outcome = '休息并恢复精力';
      const posKey = key(a.x, a.y);
      const priorRests = next.restSpots?.[posKey] ?? 0;
      if (!hazardPlace?.hazard) {
        next.restSpots = { ...(next.restSpots ?? {}), [posKey]: priorRests + 1 };
        if (priorRests >= FAMILIAR_NEST_MIN_RESTS) {
          const beforeNest = a.energy;
          a.energy = clamp(a.energy + FAMILIAR_NEST_REST_BONUS);
          const nestBonus = a.energy - beforeNest;
          if (nestBonus > 0) outcome += `（在常歇的熟悉草窝休息：额外精力+${nestBonus}）`;
        }
      }
      const shelter = next.places.find(p => p.x === a.x && p.y === a.y && isShelterPlace(p));
      const env = next.environment;
      if (shelter && env?.cottageLampOn && (env.daylight !== 'day' || env.weather !== 'clear')) {
        const beforeBonus = a.energy;
        a.energy = clamp(a.energy + VISITOR_LAMP_REST_BONUS);
        const bonus = a.energy - beforeBonus;
        effects.environment = { kind: 'lamp-shelter', energyDelta: bonus, weather: env.weather, daylight: env.daylight, place: shelter.name };
        if (bonus > 0) outcome += `（在暖灯亮起的${shelter.name}旁避风休息：额外精力+${bonus}）`;
        else outcome += `（在暖灯亮起的${shelter.name}旁安心避风休息）`;
      }
      break;
    }
    case 'eat':
      if (a.food < 1) throw new Error('没有食物');
      a.food--; a.hunger = clamp(a.hunger - life.eatHungerRelief); outcome = '吃掉一份食物'; break;
    case 'gift': {
      if (!context.visitorFamiliar) throw new Error('小鹿尚未熟络，不会主动回赠小物');
      const spec = keepsakeForCurrentLocation(next);
      if (!spec) throw new Error('当前位置没有可衔回的林间风物');
      const currentKeepsakes = keepsakesOf(next);
      if (currentKeepsakes.length >= MAX_KEEPSAKES) throw new Error('小屋旁的回赠小物已放满');
      const cottage = cottageOf(next);
      const meeting = emergentMeetingSpot(next);
      let dropX = cottage ? cottage.x : (meeting ? meeting.x : a.x);
      let dropY = cottage ? cottage.y : (meeting ? meeting.y : a.y);
      let dropPlace = cottage ? cottage.name : (meeting ? meeting.name : '林间草地');
      // 若既有林间小屋又有独立的常遇地标，且小屋门口已有小物，则交替放到常遇地标旁
      if (cottage && meeting && (meeting.x !== cottage.x || meeting.y !== cottage.y)) {
        const atCottage = currentKeepsakes.filter(k => k.x === cottage.x && k.y === cottage.y).length;
        const atMeeting = currentKeepsakes.filter(k => k.x === meeting.x && k.y === meeting.y).length;
        if (atCottage > atMeeting) {
          dropX = meeting.x;
          dropY = meeting.y;
          dropPlace = meeting.name;
        }
      }
      a.energy = clamp(a.energy - life.moveEnergyCost);
      const ks: Keepsake = {
        id: `ks_${next.tick + 1}_${spec.kind}`,
        kind: spec.kind,
        name: spec.name,
        fromPlace: spec.fromPlace,
        dropPlace,
        x: dropX,
        y: dropY,
        placedAtTick: next.tick + 1,
      };
      currentKeepsakes.push(ks);
      next.keepsakes = currentKeepsakes;
      effects.keepsake = { id: ks.id, kind: ks.kind, name: ks.name, fromPlace: ks.fromPlace, dropPlace: ks.dropPlace, x: ks.x, y: ks.y };
      outcome = `从${ks.fromPlace}衔回一件${ks.name}，轻轻放在${ks.dropPlace}旁`;
      break;
    }
    case 'explore': {
      a.curiosity = clamp(a.curiosity - life.exploreCuriosityRelief); a.energy = clamp(a.energy - life.exploreEnergyCost);
      const p = next.places.find(p => p.x === a.x && p.y === a.y);
      const offers = structuredClone(visitorOffersOf(next));
      const offerIndex = offers.findIndex(o => o.x === a.x && o.y === a.y && o.food > 0);
      const wildRemainingNow = p && foodAvailable(p, next.tick) ? p.food : 0;
      const offerRemainingNow = offerIndex >= 0 ? offers[offerIndex].food : 0;
      if (a.food >= maxCarryFood && (offerRemainingNow > 0 || wildRemainingNow > 0)) {
        outcome = `随身食物已满（最多携带 ${maxCarryFood} 份），暂未继续采集`;
        observation = { x: a.x, y: a.y, place: p?.name || '草地', foodRemaining: wildRemainingNow + offerRemainingNow };
        break;
      }
      if (offerIndex >= 0) {
        offers[offerIndex].food--;
        const remainingHere = offers[offerIndex].food;
        if (remainingHere <= 0) offers.splice(offerIndex, 1);
        next.visitorOffers = offers;
        if (next.visitor && next.visitor.x === a.x && next.visitor.y === a.y) {
          next.visitor.offeredFood = remainingHere;
        }
        a.food++;
        collectedFromVisitor = true;
        const needsCare = !hazardPlace?.hazard && Boolean(context.recentlyInjured || world.agent.energy <= life.tiredAt || (world.agent.health ?? 100) < 90);
        let careNote = '';
        if (needsCare) {
          const beforeCareEnergy = a.energy;
          a.energy = clamp(a.energy + VISITOR_CARE_ENERGY_GAIN);
          const gain = a.energy - beforeCareEnergy;
          if ((a.health ?? 100) < 100) a.health = clamp((a.health ?? 100) + VISITOR_CARE_HEALTH_GAIN);
          effects.visitor = { kind: 'care-feed', energyDelta: gain };
          careNote = gain > 0 ? `（受伤时获访客照料：精力+${gain}）` : '（受伤时获访客照料）';
        } else {
          effects.visitor = { kind: 'food', energyDelta: 0 };
        }
        outcome = (remainingHere > 0 ? `采集到访客留下的食物，还剩 ${remainingHere} 份` : '采集到访客留下的食物') + careNote;
        observation = { x: a.x, y: a.y, place: p?.name || '草地', foodRemaining: wildRemainingNow + remainingHere };
        break;
      }
      const found = p && p.food > 0 && foodAvailable(p, next.tick);
      let recoveryNote = '';
      if (found) {
        p.food--;
        a.food++;
        if (p.food === 0 && p.capacity >= 2 && next.environment) {
          const restTicks = next.environment.season === 'winter' ? WINTER_PLACE_RECOVERY_TICKS : PLACE_RECOVERY_TICKS;
          p.restUntilTick = next.tick + 1 + restTicks;
          recoveryNote = '（这处植株刚被采空，需要休养一阵再结新果）';
        }
      }
      outcome = found ? `在${p.name}找到一份食物，还剩 ${p.food} 份${recoveryNote}` : `探索${p?.name || '草地'}，没有找到食物`;
      observation = { x: a.x, y: a.y, place: p?.name || '草地', foodRemaining: p && foodAvailable(p, next.tick) ? p.food : 0 }; break;
    }
    default: throw new Error('未知行动');
  }
  // 场景 5：雨雪或夜晚在外移动/探索会带来轻微的额外精力消耗，记录为客观环境经历（在亮灯小屋旁不受此消耗）。
  if (next.environment && (action.type === 'move' || action.type === 'explore')) {
    const env = next.environment;
    const atLitShelter = Boolean(
      env.cottageLampOn
      && next.places.some(p => p.x === a.x && p.y === a.y && isShelterPlace(p)),
    );
    const harshOutdoor = env.weather === 'rain' || env.weather === 'snow' || env.daylight === 'night';
    if (harshOutdoor && !atLitShelter) {
      const beforeDrain = a.energy;
      a.energy = clamp(a.energy - HARSH_WEATHER_EXTRA_ENERGY_COST);
      const loss = beforeDrain - a.energy;
      if (loss > 0) {
        effects.environment = { kind: 'weather-drain', energyDelta: -loss, weather: env.weather, daylight: env.daylight };
        const reasonText = env.weather === 'snow'
          ? '雪天在外奔波有些受寒'
          : env.weather === 'rain'
            ? '雨天在外奔波有些受凉'
            : '夜里在外奔波更耗精力';
        envNote = `（${reasonText}：额外精力-${loss}）`;
      }
    }
  }
  let visitorNote = '';
  if (next.visitor?.present) {
    const distBefore = Math.abs(world.agent.x - next.visitor.x) + Math.abs(world.agent.y - next.visitor.y);
    const distAfter = Math.abs(a.x - next.visitor.x) + Math.abs(a.y - next.visitor.y);
    const explicitStartle = next.visitor.posture === 'startle' && (distBefore <= 1 || distAfter <= 1);
    const nextHazardPlace = next.places.find(p => p.x === a.x && p.y === a.y && p.hazard);
    const guidedOffHazard = Boolean(
      action.type === 'move'
      && hazardPlace?.hazard
      && !nextHazardPlace?.hazard
      && next.visitor.posture === 'call'
      && distAfter < distBefore,
    );
    const naturalStartle = Boolean(
      !guidedOffHazard
      && context.visitorUnfamiliar
      && (next.visitor.posture === 'quiet' || next.visitor.posture === 'call')
      && next.visitor.updatedAtTick === world.tick
      && distBefore <= 1,
    );
    if (explicitStartle || naturalStartle) {
      const beforeStartle = a.energy;
      a.energy = clamp(a.energy - STARTLE_ENERGY_LOSS);
      const loss = beforeStartle - a.energy;
      if (loss > 0) {
        effects.visitor = { kind: 'startle', energyDelta: -loss, ...(naturalStartle ? { natural: true } : {}) };
        visitorNote = naturalStartle
          ? `（访客靠得太近，受访客惊动消耗身体：精力-${loss}）`
          : `（受访客惊动消耗身体：精力-${loss}）`;
      }
      next.visitor.posture = 'quiet';
    } else if (guidedOffHazard) {
      const beforeGuide = a.energy;
      a.energy = clamp(a.energy + VISITOR_GUIDE_ENERGY_GAIN);
      const gain = a.energy - beforeGuide;
      effects.visitor = { kind: 'care-guide', energyDelta: gain };
      visitorNote = gain > 0
        ? `（受伤后顺着访客轻唤离开危险处：精力+${gain}，未受伤害）`
        : '（受伤后顺着访客轻唤离开危险处，未受伤害）';
    } else if (!collectedFromVisitor && distAfter <= VISITOR_QUIET_RADIUS && distAfter <= distBefore) {
      effects.visitor = { kind: 'quiet', energyDelta: 0 };
      visitorNote = '（访客在近旁安静停留，未受伤害）';
    }
    if (next.visitor.posture === 'call' && (distAfter <= 1 || next.tick + 1 - next.visitor.updatedAtTick >= 3)) {
      next.visitor.posture = 'quiet';
    }
  }
  next.seenPlaces = [...new Set([...(world.seenPlaces ?? []), ...visiblePlacePositions(world, life), ...visiblePlacePositions(next, life)])];
  a.hunger = clamp(a.hunger + life.hungerPerTick); a.curiosity = clamp(a.curiosity + life.curiosityPerTick); next.tick++;
  if (next.environment && !next.environment.manualOverride) {
    const season = naturalSeason(next.tick);
    next.environment = {
      ...next.environment,
      daylight: naturalDaylight(next.tick),
      season,
      weather: naturalWeather(next.tick, season),
    };
  }
  // 体力：饥饿顶格（100）时每步流失，进食后回升；归零即死亡，世界进入终态。
  const health = a.health ?? 100;
  if (a.hunger >= 100) a.health = clamp(health - 4);
  else if (a.hunger < 60 && health < 100) a.health = clamp(health + 1);
  if ((a.health ?? 100) <= 0) {
    next.dead = true;
    outcome += '；体力耗尽，倒下了';
  }
  validateWorld(next);
  const hasEffects = Object.keys(effects).length > 0;
  return { world: next, event: { tick: next.tick, action: structuredClone(action), reason, outcome: outcome + envNote + visitorNote + hazardNote, experience: { before: structuredClone(world.agent), after: structuredClone(a) }, ...(observation ? { observation } : {}), ...(hasEffects ? { effects } : {}) } };
}
export function step(world: World, life: LifeSettings = DEFAULT_SETTINGS.life) { const { action, reason } = decide(world, life); return advance(world, action, reason, life); }
