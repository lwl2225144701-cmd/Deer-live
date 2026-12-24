import { canSprint, canStep, clearLine, footing } from './passage.ts';
import { advanceWildlife, cardinalBearing, isUrgentWildlifeThreat, lynxSenses, predatorThreatDistance, validateWildlife, wildlifeCues, withWildlife, type PredatorState, type PredatorTrail } from './predators.ts';
import {
  advanceFrontierFauna,
  advanceSquirrels,
  frontierWildlifeCues,
  inWorldBounds,
  isFrontierFaunaThreat,
  isPitOnCooldown,
  markFrontierPitTriggered,
  markOuterForageHarvested,
  outerPlaceAt,
  outerSanctuaryAt,
  resolvePlaceAt,
  validateFrontier,
  worldBoundsOf,
  type FrontierFaunaStrike,
  type FrontierHazardKind,
  type FrontierState,
  type SquirrelState,
} from './frontier.ts';
export type { PredatorState, PredatorTrail } from './predators.ts';
export type { FrontierFaunaKind, FrontierFaunaStrike, FrontierHazardKind, FrontierHunterKind, FrontierPulseResult, FrontierRefugeKind, FrontierRefugeView, FrontierState, SquirrelState } from './frontier.ts';
export {
  advanceFrontierFaunaPulse,
  BEAR_STRIKE_ENERGY,
  BEAR_STRIKE_HEALTH,
  buildFrontierRefugeViews,
  frontierFaunaLabel,
  isConcealedInRefugeAt,
  isFrontierFaunaKind,
  isFrontierHunterKind,
  LEOPARD_STRIKE_ENERGY,
  LEOPARD_STRIKE_HEALTH,
  outerRefugeAt,
  outerRefugeForSector,
  outerTigerSite,
  TIGER_STRIKE_ENERGY,
  TIGER_STRIKE_HEALTH,
  WOLF_STRIKE_ENERGY,
  WOLF_STRIKE_HEALTH,
} from './frontier.ts';
import {
  DAWN_END_TICK,
  DAY_CYCLE_TICKS,
  describeAnnualCycle,
  describeTimeRhythm,
  DUSK_START_TICK,
  explicitFoodProfile,
  FOOD_PROFILES,
  inferFoodKind,
  isValidFoodKind,
  isValidSanctuary,
  LATE_AFTERNOON_START_TICK,
  NIGHT_START_TICK,
  PRE_DAWN_START_TICK,
  SEASON_CYCLE_TICKS,
  TICKS_PER_YEAR,
  type AgeStage,
  type AnnualSnapshot,
  type FoodKind,
  type PlaceSanctuary,
  type PlaceSanctuaryKind,
  type TimePhase,
  type TimeRhythmSnapshot,
} from './ecology.ts';
export {
  DAWN_END_TICK,
  DAY_CYCLE_TICKS,
  describeAnnualCycle,
  describeTimeRhythm,
  DUSK_START_TICK,
  explicitFoodProfile,
  FOOD_PROFILES,
  inferFoodKind,
  LATE_AFTERNOON_START_TICK,
  NIGHT_START_TICK,
  PRE_DAWN_START_TICK,
  SEASON_CYCLE_TICKS,
  TICKS_PER_YEAR,
  type AgeStage,
  type AnnualSnapshot,
  type FoodKind,
  type PlaceSanctuary,
  type PlaceSanctuaryKind,
  type TimePhase,
  type TimeRhythmSnapshot,
} from './ecology.ts';
import {
  AWAKE_HUNGER_INTERVAL_MINUTES,
  clockDaylightAt,
  clockSeasonAt,
  clockWeatherAt,
  clockWindAt,
  computeTemperatureC,
  DEFAULT_START_MINUTE,
  DEFAULT_WORLD_CLOCK_SETTINGS,
  describeGrowthProgress,
  describeSensoryEnvironment,
  describeWorldClock,
  ECO_STEP_MINUTES,
  EXERTION_EXTRA_HUNGER,
  FREEZING_TEMP_C,
  growthMilestones,
  growthRateForBody,
  growthStageFromDays,
  LIGHT_SLEEP_HUNGER_INTERVAL_MINUTES,
  LIGHT_SLEEP_TIME_MULTIPLIER,
  MINUTES_PER_DAY,
  MINUTES_PER_HOUR,
  normalizeWorldMinutes,
  SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES,
  sanitizeClockSettings,
  solarElevationAt,
  type GrowthProgressSnapshot,
  type SensoryEnvironmentCues,
  type WorldClockSettings,
  type WorldClockSnapshot,
} from './clock.ts';
export {
  AWAKE_HUNGER_INTERVAL_MINUTES,
  clockDaylightAt,
  clockSeasonAt,
  clockWeatherAt,
  clockWindAt,
  computeTemperatureC,
  DEFAULT_START_MINUTE,
  DEFAULT_WORLD_CLOCK_SETTINGS,
  describeGrowthProgress,
  describeSensoryEnvironment,
  describeWorldClock,
  ECO_STEP_MINUTES,
  EXERTION_EXTRA_HUNGER,
  FREEZING_TEMP_C,
  growthMilestones,
  growthRateForBody,
  growthStageFromDays,
  LIGHT_SLEEP_HUNGER_INTERVAL_MINUTES,
  LIGHT_SLEEP_TIME_MULTIPLIER,
  MINUTES_PER_DAY,
  MINUTES_PER_HOUR,
  normalizeWorldMinutes,
  SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES,
  sanitizeClockSettings,
  solarElevationAt,
  type GrowthProgressSnapshot,
  type SensoryEnvironmentCues,
  type WorldClockSettings,
  type WorldClockSnapshot,
} from './clock.ts';
import { DEFAULT_SETTINGS, type InitialWorldSettings, type LifeSettings } from '../config/settings.ts';
import type { LearningRecord } from '../agent/learning.ts';

export type Action =
  | { type: 'move'; dx: number; dy: number }
  | { type: 'sprint'; dx: number; dy: number }
  | { type: 'rest' | 'eat' | 'explore' | 'gift' | 'defend' };

export function isLocomotionAction(action: Action | { type?: string } | undefined | null): boolean {
  return action?.type === 'move' || action?.type === 'sprint';
}
export type Agent = { name: string; x: number; y: number; hunger: number; energy: number; curiosity: number; food: number; health?: number };
// foodRegrowEveryTicks 缺省时沿用世界级节奏；0 表示该地点永不再生（一次性资源）。
// hazard 是隐形危害：视野和观察里看不到，只有身在其中行动时才承受损失——
// 这是“经验才有用”的机制来源：不记得上次结果就会重复吃亏。
export type PlaceHazard = { hunger?: number; energy?: number; health?: number };
export type PlaceEcologyStage = 'barren' | 'dormant' | 'recovering' | 'normal' | 'lush';
export type Place = {
  x: number;
  y: number;
  name: string;
  food: number;
  capacity: number;
  foodRegrowEveryTicks?: number;
  hazard?: PlaceHazard;
  hazardKind?: FrontierHazardKind;
  foodCycle?: { period: number; open: number; phase?: number };
  restUntilTick?: number;
  sanctuary?: PlaceSanctuary;
  foodKind?: FoodKind;
};
export type VisitorPosture = 'quiet' | 'offer-food' | 'call' | 'startle';
export type VisitorState = { present: boolean; x: number; y: number; posture: VisitorPosture; offeredFood: number; updatedAtTick: number };
export type VisitorFoodOffer = { x: number; y: number; food: number; placedAtTick: number };
export type DaylightPhase = 'day' | 'dusk' | 'night';
export type WeatherKind = 'clear' | 'rain' | 'snow';
export type SeasonKind = 'spring' | 'summer' | 'autumn' | 'winter';
export type WindDirection = 'west' | 'north' | 'east' | 'south';
export type WorldEnvironment = {
  daylight: DaylightPhase;
  weather: WeatherKind;
  season: SeasonKind;
  cottageLampOn: boolean;
  wind?: WindDirection;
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
export type AdvanceContext = {
  visitorUnfamiliar?: boolean;
  visitorFamiliar?: boolean;
  recentlyInjured?: boolean;
  clock?: Partial<WorldClockSettings>;
  advanceClockMinutes?: number;
};
export const STARTLE_ENERGY_LOSS = 8;
export const VISITOR_HEARING_RADIUS = 5;
export const VISITOR_QUIET_RADIUS = 3;
export const VISITOR_CARE_ENERGY_GAIN = 6;
export const VISITOR_CARE_HEALTH_GAIN = 2;
export const VISITOR_GUIDE_ENERGY_GAIN = 4;
export const VISITOR_LAMP_REST_BONUS = 5;
export const HARSH_WEATHER_EXTRA_ENERGY_COST = 1;
export const SNOW_EXTRA_ENERGY_COST = 2;
export const SNOW_NIGHT_EXTRA_ENERGY_COST = 2;
export const SNOW_NIGHT_OUTDOOR_REST_PENALTY = 4;
export const DISTURBED_REST_ENERGY_GAIN = 3;
export const SAFE_MEAL_ENERGY_GAIN = 4;
export const EXHAUSTION_HEALTH_LOSS = 4;
export const EXHAUSTION_EXTRA_HUNGER = 3;
export const NEW_TILE_CURIOSITY_RELIEF = 12;
export const SATIATED_HUNGER_BELOW = 20;

// 记忆果丛自动附带路由提示与视野外高频旧果丛入候选的饥饿门槛：
// V5 独立时钟世界下（一天三顿饭，hungryAt=60），H=20~41 仍属饱腹舒缓期，不提前拉回旧果丛；
// 传统无时钟世界保持 SATIATED_HUNGER_BELOW(20) 语义不变。
export function foodRoutingHungerThreshold(
  world: Pick<World, 'worldTimeMinutes'>,
  life: Pick<LifeSettings, 'hungryAt'> = DEFAULT_SETTINGS.life,
): number {
  if (world.worldTimeMinutes === undefined) return SATIATED_HUNGER_BELOW;
  return Math.max(SATIATED_HUNGER_BELOW, Math.round(life.hungryAt * 0.7));
}
export const STARVATION_WARN_AT = 85;
export const SEVERE_HUNGER_HEALTH_LOSS = 2;
export const STARVATION_HEALTH_LOSS = 6;
export const SPRINT_MIN_ENERGY = 5;
export const SPRINT_EXTRA_ENERGY_COST = 2;
export const CRITICAL_HEALTH_AT = 25;
export const NIGHT_SANCTUARY_REST_HUNGER_PER_TICK = 1;
export const DEEP_HEAL_THRESHOLD_HP = 40;

export function starvationHealthLoss(hunger: number): number {
  if (hunger >= 100) return STARVATION_HEALTH_LOSS;
  if (hunger >= STARVATION_WARN_AT) return SEVERE_HUNGER_HEALTH_LOSS;
  return 0;
}

export function sprintEnergyCost(life: LifeSettings = DEFAULT_SETTINGS.life): number {
  return Math.max(4, life.moveEnergyCost * 2 + SPRINT_EXTRA_ENERGY_COST);
}
export const WEATHER_CYCLE_TICKS = 36;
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
  const profile = explicitFoodProfile(place);
  const mult = profile ? profile.seasonMultiplier[season] : SEASON_REGROW_MULTIPLIER[season];
  return Math.max(1, Math.round(base * mult));
}

// Only classify confirmed hazards. Never include these labels in perceive().
export function hazardKind(name: string, explicit?: FrontierHazardKind): FrontierHazardKind {
  if (explicit) return explicit;
  if (/陷坑|覆叶坑|暗坑/.test(name)) return 'pit';
  if (/菇|菌/.test(name)) return 'spores';
  return /湿|泥|沼|溪|滩|泽/.test(name) ? 'bog' : 'thorn';
}

// Observer-only metadata. The animal sees food counts, never hidden hazard or sanctuary labels.
export function plantView(place: Place, tick: number, season?: SeasonKind) {
  const stage = placeEcologyState(place, tick, season);
  const species = /菇|菌/.test(place.name) ? 'fungus' : /草莓|花甸/.test(place.name) ? 'strawberry' : 'berry';
  const risk = place.hazard ? hazardKind(place.name, place.hazardKind) : null;
  const foodKind = place.capacity > 0 ? inferFoodKind(place) : null;
  return { species, risk, stage, foodKind, harvestable: foodAvailable(place, tick) ? place.food : 0 };
}

export function placeEcologyState(place: Place, tick: number, season?: SeasonKind): PlaceEcologyStage {
  if (place.capacity <= 0) return 'barren';
  if (place.restUntilTick !== undefined && tick < place.restUntilTick) return 'recovering';
  if (!foodAvailable(place, tick)) return 'dormant';
  if (place.food === 0 && season === 'winter') return 'dormant';
  if (place.food >= place.capacity && (!season || season === 'summer' || season === 'autumn')) return 'lush';
  return 'normal';
}

// 食物季节性：周期内前 open 步可见可采，其余步隐藏（迁移/枯竭期）。
// 对鹿完全隐形——只能靠亲身经历或经验线索知道“这里现在没 food 但过阵子有”。
export function foodAvailable(place: Place, tick: number): boolean {
  if (place.restUntilTick !== undefined && tick < place.restUntilTick) return false;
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
  worldTimeMinutes?: number;
  clockCarryMinutes?: number;
  clockEcoTicks?: number;
  clockMetabolismCarryMinutes?: number;
  growthDays?: number;
  dead?: boolean;
  predators?: PredatorState[];
  predatorTrails?: PredatorTrail[];
  startledUntilTick?: number;
  frontier?: FrontierState;
  squirrels?: SquirrelState[];
};
export type Cognition = { source: 'rule' | 'ollama' | 'fallback' | 'clock'; model?: string; latencyMs?: number; offeredMemoryIds?: string[]; offeredExperienceTicks?: number[]; offeredExperienceHints?: string[]; offeredSelfBeliefs?: number; offeredDesires?: number; error?: string };
export type EventHazardEffect = { place: string; x?: number; y?: number; extraHunger: number; energyLoss: number; healthLoss?: number };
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
export type EventExhaustionEffect = {
  healthLoss: number;
  extraHunger: number;
};
export type EventEffects = {
  defense?: { stage: 'yearling' | 'stag'; x: number; y: number; energyCost: number; retreatTicks: number };
  meal?: { source: 'wild' | 'visitor'; hungerRelief: number };
  predatorMiss?: { x: number; y: number };
  predator?: { kind: 'pounce'; healthLoss: number; energyLoss: number };
  frontierFauna?: FrontierFaunaStrike;
  hazard?: EventHazardEffect;
  exhaustion?: EventExhaustionEffect;
  visitor?: EventVisitorEffect;
  visitorIntent?: 'approach-visitor' | 'keep-distance' | 'rest';
  environment?: EventEnvironmentEffect;
  keepsake?: EventKeepsakeEffect;
};
export type BodyFatigueLevel = 'exhausted' | 'tired' | 'normal' | 'energetic';
export type BodySatiationLevel = 'full' | 'comfortable' | 'hungry' | 'starving';
export type BodyHealthLevel = 'critical' | 'wounded' | 'healthy';
export type BodyStateSummary = {
  fatigue: BodyFatigueLevel;
  satiation: BodySatiationLevel;
  healthLevel: BodyHealthLevel;
  exhaustionPenalty: { healthLoss: number; extraHunger: number } | null;
  carry: {
    food: number;
    maxCarryFood: number;
    full: boolean;
  };
  actionCosts: {
    moveEnergy: number;
    sprintEnergy: number;
    exploreEnergy: number;
    restEnergyGain: number;
    eatHungerRelief: number;
  };
  summary: string;
};
export type EventActionSource = 'rule' | 'ollama' | 'fallback' | 'clock' | 'skill';
export type Event = {
  tick: number;
  saveId?: string;
  worldVersion?: number;
  actionSource?: EventActionSource;
  action: Action;
  reason: string;
  outcome: string;
  observation?: { x: number; y: number; place: string; foodRemaining: number };
  experience?: { before: Agent; after: Agent };
  cognition?: Cognition;
  learning?: LearningRecord;
  effects?: EventEffects;
};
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
  if (!w || w.version !== 2 || !integer(w.tick) || w.tick < 0 || !integer(w.width) || w.width < 1 || !integer(w.height) || w.height < 1) throw new Error('无效的世界状态，无法继续运行');
  validateFrontier(w);
  if (!a || typeof a.name !== 'string' || !a.name.trim() || !inWorldBounds(w, a.x, a.y) || !integer(a.food) || a.food < 0 || (a.health !== undefined && (!integer(a.health) || a.health < 0 || a.health > 100)) || ![a.hunger, a.energy, a.curiosity].every(n => integer(n) && n >= 0 && n <= 100)) throw new Error('无效的世界状态，无法继续运行');
  if (!Array.isArray(w.places) || w.places.some(p => !p || !integer(p.x) || !integer(p.y) || p.x < 0 || p.x >= w.width || p.y < 0 || p.y >= w.height || typeof p.name !== 'string' || !p.name.trim() || !integer(p.food) || !integer(p.capacity) || p.food < 0 || p.food > p.capacity || (p.foodRegrowEveryTicks !== undefined && (!integer(p.foodRegrowEveryTicks) || p.foodRegrowEveryTicks < 0 || p.foodRegrowEveryTicks > 1000000)) || (p.hazard !== undefined && (!p.hazard || typeof p.hazard !== 'object' || [p.hazard.hunger, p.hazard.energy, p.hazard.health].some(v => v !== undefined && (!integer(v) || v < 0 || v > 100)))) || (p.hazardKind !== undefined && !['pit', 'thorn', 'spores', 'bog'].includes(p.hazardKind)) || (p.foodCycle !== undefined && (!p.foodCycle || typeof p.foodCycle !== 'object' || !integer(p.foodCycle.period) || p.foodCycle.period < 1 || !integer(p.foodCycle.open) || p.foodCycle.open < 0 || (p.foodCycle.phase !== undefined && (!integer(p.foodCycle.phase) || p.foodCycle.phase < 0)))) || (p.restUntilTick !== undefined && (!integer(p.restUntilTick) || p.restUntilTick < 0 || p.restUntilTick > 1000000000)) || (p.sanctuary !== undefined && !isValidSanctuary(p.sanctuary)) || (p.foodKind !== undefined && !isValidFoodKind(p.foodKind))) || new Set(w.places.map(p => key(p.x, p.y))).size !== w.places.length) throw new Error('无效的地点或资源状态');
  validateWildlife(w);
  if (!w.visits || typeof w.visits !== 'object' || Array.isArray(w.visits) || Object.entries(w.visits).some(([position, count]) => {
    const match = /^(-?\d+),(-?\d+)$/.exec(position);
    return !match || !inWorldBounds(w, Number(match[1]), Number(match[2])) || !integer(count) || count < 1;
  })) throw new Error('无效的探索记录');
  if (w.seenPlaces !== undefined) {
    const positions = new Set(w.places.map(p => key(p.x, p.y)));
    if (!Array.isArray(w.seenPlaces) || w.seenPlaces.some(position => !positions.has(position))) throw new Error('无效的地点观察记录');
  }
  if (w.visitor !== undefined) {
    const v = w.visitor;
    if (!v || typeof v !== 'object' || Array.isArray(v) || Object.keys(v).some(k => !['present', 'x', 'y', 'posture', 'offeredFood', 'updatedAtTick'].includes(k))
      || typeof v.present !== 'boolean' || !inWorldBounds(w, v.x, v.y)
      || !['quiet', 'offer-food', 'call', 'startle'].includes(v.posture) || !integer(v.offeredFood) || v.offeredFood < 0 || v.offeredFood > MAX_VISITOR_OFFERED_FOOD
      || !integer(v.updatedAtTick) || v.updatedAtTick < 0) throw new Error('无效的访客状态');
  }
  if (w.visitorOffers !== undefined) {
    if (!Array.isArray(w.visitorOffers) || w.visitorOffers.length > MAX_VISITOR_OFFER_SPOTS) throw new Error('无效的访客留果状态');
    const seenOffers = new Set<string>();
    for (const offer of w.visitorOffers) {
      if (!offer || typeof offer !== 'object' || Array.isArray(offer)
        || Object.keys(offer).some(k => !['x', 'y', 'food', 'placedAtTick'].includes(k))
        || !inWorldBounds(w, offer.x, offer.y)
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
      || Object.keys(env).some(k => !['daylight', 'weather', 'season', 'cottageLampOn', 'wind', 'manualOverride'].includes(k))
      || !['day', 'dusk', 'night'].includes(env.daylight)
      || !['clear', 'rain', 'snow'].includes(env.weather)
      || !['spring', 'summer', 'autumn', 'winter'].includes(env.season)
      || (env.wind !== undefined && !['west', 'north', 'east', 'south'].includes(env.wind))
      || typeof env.cottageLampOn !== 'boolean'
      || (env.manualOverride !== undefined && typeof env.manualOverride !== 'boolean')) {
      throw new Error('无效的环境状态');
    }
  }
  if (w.visitorLandmarks !== undefined) {
    if (!w.visitorLandmarks || typeof w.visitorLandmarks !== 'object' || Array.isArray(w.visitorLandmarks)
      || Object.entries(w.visitorLandmarks).some(([position, count]) => {
        const match = /^(-?\d+),(-?\d+)$/.exec(position);
        return !match || !inWorldBounds(w, Number(match[1]), Number(match[2])) || !integer(count) || count < 1;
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
        || !inWorldBounds(w, ks.x, ks.y)
        || !integer(ks.placedAtTick) || ks.placedAtTick < 0) {
        throw new Error('无效的回赠小物状态');
      }
      seenIds.add(ks.id);
    }
  }
  if (w.restSpots !== undefined) {
    if (!w.restSpots || typeof w.restSpots !== 'object' || Array.isArray(w.restSpots)
      || Object.entries(w.restSpots).some(([position, count]) => {
        const match = /^(-?\d+),(-?\d+)$/.exec(position);
        return !match || !inWorldBounds(w, Number(match[1]), Number(match[2])) || !integer(count) || count < 1;
      })) {
      throw new Error('无效的休息草窝记录');
    }
  }
  if (w.worldTimeMinutes !== undefined && (typeof w.worldTimeMinutes !== 'number' || !Number.isFinite(w.worldTimeMinutes) || w.worldTimeMinutes < 0)) {
    throw new Error('无效的世界历法时钟分钟数');
  }
  if (w.clockCarryMinutes !== undefined && (typeof w.clockCarryMinutes !== 'number' || !Number.isFinite(w.clockCarryMinutes) || w.clockCarryMinutes < 0)) {
    throw new Error('无效的生态时钟累计分钟数');
  }
  if (w.clockEcoTicks !== undefined && (!integer(w.clockEcoTicks) || w.clockEcoTicks < 0)) {
    throw new Error('无效的生态时钟刻度');
  }
  if (w.clockMetabolismCarryMinutes !== undefined && (typeof w.clockMetabolismCarryMinutes !== 'number' || !Number.isFinite(w.clockMetabolismCarryMinutes) || w.clockMetabolismCarryMinutes < 0)) {
    throw new Error('无效的代谢时钟累计分钟数');
  }
  if (w.growthDays !== undefined && (typeof w.growthDays !== 'number' || !Number.isFinite(w.growthDays) || w.growthDays < 0)) {
    throw new Error('无效的成长发育天数');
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

// 客观天然避敌安全区（含小屋庇护与天然避风地形）：仅供世界物理与山猫禁入使用，绝不向小鹿 perceive() 提前剧透。
export function isNaturalSanctuaryAt(world: World, x: number, y: number): boolean {
  for (const p of world.places) {
    if (p.sanctuary && Math.abs(p.x - x) + Math.abs(p.y - y) <= p.sanctuary.radius) return true;
  }
  return outerSanctuaryAt(world, x, y);
}

export function isSanctuaryAt(world: World, x: number, y: number): boolean {
  const home = cottageOf(world);
  if (home && Math.abs(home.x - x) + Math.abs(home.y - y) <= (world.environment?.cottageLampOn ? 4 : 2)) return true;
  return isNaturalSanctuaryAt(world, x, y);
}

// 仅用于当前脚下格的微气候体感温度结算，绝不向小鹿 perceive() 暴露远处安全区坐标。
export function shelterKindAt(world: World, x: number, y: number): 'none' | 'natural' | 'cottage' | 'cottage_lamp' {
  const home = cottageOf(world);
  if (home) {
    const dist = Math.abs(home.x - x) + Math.abs(home.y - y);
    if (dist <= 2) return world.environment?.cottageLampOn ? 'cottage_lamp' : 'cottage';
  }
  if (isNaturalSanctuaryAt(world, x, y)) return 'natural';
  return 'none';
}

export function ecoTickOf(world: World): number {
  return world.clockEcoTicks ?? world.tick;
}

function legacyTickToMinuteOfDay(stepInDay: number): number {
  if (stepInDay < DAWN_END_TICK) return Math.round(390 + (stepInDay / Math.max(1, DAWN_END_TICK)) * 120);
  if (stepInDay < LATE_AFTERNOON_START_TICK) {
    return Math.round(540 + ((stepInDay - DAWN_END_TICK) / Math.max(1, LATE_AFTERNOON_START_TICK - DAWN_END_TICK)) * 390);
  }
  if (stepInDay < DUSK_START_TICK) {
    return Math.round(940 + ((stepInDay - LATE_AFTERNOON_START_TICK) / Math.max(1, DUSK_START_TICK - LATE_AFTERNOON_START_TICK)) * 100);
  }
  if (stepInDay < NIGHT_START_TICK) {
    return Math.round(1060 + ((stepInDay - DUSK_START_TICK) / Math.max(1, NIGHT_START_TICK - DUSK_START_TICK)) * 80);
  }
  if (stepInDay < PRE_DAWN_START_TICK) {
    return Math.round(1170 + ((stepInDay - NIGHT_START_TICK) / Math.max(1, PRE_DAWN_START_TICK - NIGHT_START_TICK)) * 250) % MINUTES_PER_DAY;
  }
  return Math.round(305 + ((stepInDay - PRE_DAWN_START_TICK) / Math.max(1, DAY_CYCLE_TICKS - PRE_DAWN_START_TICK)) * 60);
}

export function ensureWorldClock(
  world: World,
  clock?: Partial<WorldClockSettings>,
  options: { syncEnvironment?: boolean } = {},
): World {
  const cfg = sanitizeClockSettings(clock);
  const next = structuredClone(world);
  if (next.worldTimeMinutes === undefined) {
    next.worldTimeMinutes = normalizeWorldMinutes(DEFAULT_START_MINUTE + next.tick * cfg.minutesPerEvalStep);
  }
  if (next.clockCarryMinutes === undefined) next.clockCarryMinutes = 0;
  if (next.clockEcoTicks === undefined) next.clockEcoTicks = next.tick;
  if (next.clockMetabolismCarryMinutes === undefined) next.clockMetabolismCarryMinutes = 0;
  if (next.growthDays === undefined) {
    const elapsedDays = Math.max(0, (next.worldTimeMinutes - DEFAULT_START_MINUTE) / MINUTES_PER_DAY);
    next.growthDays = Math.round(elapsedDays * 1_000_000) / 1_000_000;
  }
  if (options.syncEnvironment || (next.environment && !next.environment.manualOverride)) {
    const season = clockSeasonAt(next.worldTimeMinutes, cfg);
    next.environment = {
      daylight: clockDaylightAt(next.worldTimeMinutes, season),
      season,
      weather: clockWeatherAt(next.worldTimeMinutes, season),
      wind: clockWindAt(next.worldTimeMinutes),
      cottageLampOn: next.environment?.cottageLampOn ?? false,
      ...(next.environment?.manualOverride ? { manualOverride: true } : {}),
    };
  }
  return next;
}

export function worldClockOf(world: World, clock?: Partial<WorldClockSettings>): WorldClockSnapshot {
  const effEnv = environmentOf(world, clock);
  const shelterKind = shelterKindAt(world, world.agent.x, world.agent.y);
  if (world.worldTimeMinutes !== undefined) {
    return describeWorldClock(world.worldTimeMinutes, {
      clock,
      season: effEnv.season,
      daylight: effEnv.daylight,
      weather: effEnv.weather,
      manualOverride: Boolean(effEnv.manualOverride),
      shelterKind,
    });
  }
  // 兼容未挂载 worldTimeMinutes 的历史单测快照：把传统 tick 平滑映射至对应时刻与温度
  const dayIndex = Math.floor(Math.max(0, world.tick) / DAY_CYCLE_TICKS);
  const stepInDay = ((world.tick % DAY_CYCLE_TICKS) + DAY_CYCLE_TICKS) % DAY_CYCLE_TICKS;
  const approxMinutes = dayIndex * MINUTES_PER_DAY + legacyTickToMinuteOfDay(stepInDay);
  return describeWorldClock(approxMinutes, {
    clock,
    season: effEnv.season,
    daylight: effEnv.daylight,
    weather: effEnv.weather,
    manualOverride: Boolean(effEnv.manualOverride),
    shelterKind,
  });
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
    const match = /^(-?\d+),(-?\d+)$/.exec(posKey);
    if (!match) continue;
    const x = Number(match[1]);
    const y = Number(match[2]);
    const place = resolvePlaceAt(world, x, y);
    if (place?.hazard) continue;
    result.push({ x, y, count, name: place?.name ?? '林间草窝' });
  }
  return result.sort((a, b) => b.count - a.count || a.x - b.x || a.y - b.y);
}

export function isFamiliarNestAt(world: World, x: number, y: number): boolean {
  const count = world.restSpots?.[key(x, y)] ?? 0;
  if (count < FAMILIAR_NEST_MIN_RESTS) return false;
  return !resolvePlaceAt(world, x, y)?.hazard;
}

export function familiarTrailsOf(world: World): { x: number; y: number; visits: number }[] {
  const result: { x: number; y: number; visits: number }[] = [];
  for (const [posKey, visits] of Object.entries(world.visits)) {
    if (visits < FAMILIAR_TRAIL_MIN_VISITS) continue;
    const match = /^(-?\d+),(-?\d+)$/.exec(posKey);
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
    const match = /^(-?\d+),(-?\d+)$/.exec(posKey);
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

export function describeBodyState(world: World, life: LifeSettings = DEFAULT_SETTINGS.life, clock?: Partial<WorldClockSettings>): BodyStateSummary {
  const a = world.agent;
  const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  const carryFull = maxCarryFood > 0 && a.food >= maxCarryFood;
  const catDist = predatorThreatDistance(world,life);
  const restGain = (catDist !== null && catDist <= 2) || isFrontierFaunaThreat(world, life).urgent ? DISTURBED_REST_ENERGY_GAIN : life.restEnergyGain;
  const fatigue: BodyFatigueLevel = a.energy <= 0
    ? 'exhausted'
    : a.energy <= life.tiredAt
      ? 'tired'
      : a.energy >= 70
        ? 'energetic'
        : 'normal';
  const satiation: BodySatiationLevel = a.hunger >= STARVATION_WARN_AT
    ? 'starving'
    : a.hunger >= life.hungryAt
      ? 'hungry'
      : a.hunger < SATIATED_HUNGER_BELOW
        ? 'full'
        : 'comfortable';
  const health = a.health ?? 100;
  const healthLevel: BodyHealthLevel = health <= CRITICAL_HEALTH_AT
    ? 'critical'
    : health < 65
      ? 'wounded'
      : 'healthy';
  const exhaustionPenalty = a.energy <= 0
    ? { healthLoss: EXHAUSTION_HEALTH_LOSS, extraHunger: EXHAUSTION_EXTRA_HUNGER }
    : null;
  const effectiveEatRelief = Math.min(a.hunger, life.eatHungerRelief);
  const sprintCost = sprintEnergyCost(life);
  const parts: string[] = [];
  if (healthLevel === 'critical') {
    const shelter = cottageOf(world);
    const shelterHint = shelter
      ? (() => {
          const dist = Math.abs(shelter.x - a.x) + Math.abs(shelter.y - a.y);
          return dist === 0
            ? `，已身处庇护所「${shelter.name}」`
            : `，最近庇护所「${shelter.name}」在${cardinalBearing(a, shelter)}方向约 ${dist} 格`;
        })()
      : '';
    parts.push(`体力危急(${health}/100)，再受重击可能倒下${shelterHint}`);
  } else if (healthLevel === 'wounded') {
    parts.push(`身上有伤(健康 ${health}/100)`);
  }
  if (fatigue === 'exhausted') {
    parts.push(`精力已耗尽(0/100)，勉强移动或采集会透支身体（体力-${EXHAUSTION_HEALTH_LOSS}、额外饥饿+${EXHAUSTION_EXTRA_HUNGER}${health <= EXHAUSTION_HEALTH_LOSS ? '，会直接倒下' : ''}），原地休息可恢复精力+${restGain}`);
  } else if (fatigue === 'tired') {
    parts.push(`精力偏低(${a.energy}/100，疲惫线 ${life.tiredAt})，移动耗精力 ${life.moveEnergyCost}、采集耗 ${life.exploreEnergyCost}，休息可恢复 +${restGain}`);
  } else if (fatigue === 'energetic') {
    parts.push(`精力充沛(${a.energy}/100)`);
  } else {
    parts.push(`精力尚可(${a.energy}/100)`);
  }
  if (satiation === 'starving') {
    parts.push(
      a.hunger >= 100
        ? `饥饿顶格(100/100)，每步剧烈损体力 -${STARVATION_HEALTH_LOSS}，急需进食`
        : `极度饥饿(${a.hunger}/100，警戒线 ${STARVATION_WARN_AT})，每步已开始虚弱损体力 -${SEVERE_HUNGER_HEALTH_LOSS}，顶格 100 后每步损体力 -${STARVATION_HEALTH_LOSS}`,
    );
  } else if (satiation === 'hungry') {
    parts.push(`感到饥饿(${a.hunger}/100，饥饿线 ${life.hungryAt})`);
  } else if (satiation === 'full') {
    parts.push(`已经吃得很饱(饥饿 ${a.hunger}/100)，此时进食最多减轻饥饿 ${effectiveEatRelief}，暂不急于进食或觅食`);
  } else {
    parts.push(`还不算饿(饥饿 ${a.hunger}/100)`);
  }
  if (a.curiosity >= life.curiousAt) {
    parts.push(`好奇心旺盛(${a.curiosity}/100)`);
  }
  if (carryFull) {
    parts.push(`随身食物已满(${a.food}/${maxCarryFood})，继续采集无法装入`);
  }
  if (world.environment) {
    const effEnv = environmentOf(world, clock);
    const clk = worldClockOf(world, clock);
    const sensory = describeSensoryEnvironment(clk, effEnv.weather, shelterKindAt(world, a.x, a.y));
    if (clk.approachingNight) {
      parts.push(`${sensory.light}；${sensory.temperature}；${sensory.trend}，天黑后视野受限且山猫更活跃`);
    } else if (clk.phase === 'night' || clk.phase === 'pre_dawn') {
      parts.push(`${sensory.light}；${sensory.temperature}；${sensory.trend}`);
    } else if (clk.feltTempC <= FREEZING_TEMP_C) {
      parts.push(`${sensory.temperature}；${sensory.trend}`);
    }
  }
  return {
    fatigue,
    satiation,
    healthLevel,
    exhaustionPenalty,
    carry: {
      food: maxCarryFood ? a.food : 0,
      maxCarryFood,
      full: carryFull,
    },
    actionCosts: {
      moveEnergy: life.moveEnergyCost,
      sprintEnergy: sprintCost,
      exploreEnergy: life.exploreEnergyCost,
      restEnergyGain: restGain,
      eatHungerRelief: effectiveEatRelief,
    },
    summary: parts.join('；'),
  };
}

function openStep(world: World, life: LifeSettings, dx: number, dy: number) {
  const to = { x: world.agent.x+dx, y: world.agent.y+dy };
  return canStep(world,world.agent,to) && (life.predators === 0 || !world.predators?.some(p=>p.x===to.x && p.y===to.y));
}

function openSprint(world: World, life: LifeSettings, dx: number, dy: number) {
  if (world.agent.energy < SPRINT_MIN_ENERGY) return null;
  const dest = canSprint(world, world.agent, dx, dy);
  if (!dest) return null;
  const mid = { x: world.agent.x + dx, y: world.agent.y + dy };
  if (life.predators !== 0 && world.predators?.some(p => (p.x === mid.x && p.y === mid.y) || (p.x === dest.x && p.y === dest.y))) {
    return null;
  }
  return { mid, dest };
}

// Keep calm-turn prompts compact; expose high-energy 2-tile burst sprints when facing threat, startle or critical injury.
function shouldOfferSprint(world: World, life: LifeSettings): boolean {
  if (world.agent.energy < SPRINT_MIN_ENERGY) return false;
  const startled = (world.startledUntilTick ?? 0) > world.tick;
  const criticalHealth = (world.agent.health ?? 100) <= CRITICAL_HEALTH_AT;
  if (startled || criticalHealth || isUrgentWildlifeThreat(world, life)) return true;
  if (isFrontierFaunaThreat(world, life).urgent) return true;
  const sense = lynxSenses(world, life);
  return Boolean(sense && (sense.seen || sense.heard));
}

// Derive age from elapsed life steps (legacy tick-only fallback). Weather/season overrides and real-time pulses do not age a deer.
export function growthStage(tick: number): 'fawn' | 'yearling' | 'stag' {
  const year = SEASON_CYCLE_TICKS * SEASON_ORDER.length;
  return tick < year ? 'fawn' : tick < 2 * year ? 'yearling' : 'stag';
}

export function growthDaysOf(world: World): number {
  if (world.growthDays !== undefined && Number.isFinite(world.growthDays) && world.growthDays >= 0) {
    return world.growthDays;
  }
  if (world.worldTimeMinutes !== undefined) {
    return Math.max(0, (world.worldTimeMinutes - DEFAULT_START_MINUTE) / MINUTES_PER_DAY);
  }
  return 0;
}

// V5.1 统一成长阶段真相源：历法时钟世界按营养健康门控的真实发育月龄（growthDays）自然成长
//（0~10月幼鹿 → 10~18月一岁成长鹿初生角 → 18月+成熟公鹿分叉大角），
// 无 worldTimeMinutes 的旧单测与历史快照平滑退回步数周期 growthStage(world.tick)。
export function growthStageOf(world: World, clock?: Partial<WorldClockSettings>): 'fawn' | 'yearling' | 'stag' {
  if (world.growthDays !== undefined || world.worldTimeMinutes !== undefined) {
    return growthStageFromDays(growthDaysOf(world), clock);
  }
  return growthStage(world.tick);
}

export function growthProgressOf(world: World, clock?: Partial<WorldClockSettings>): GrowthProgressSnapshot {
  const days = world.growthDays !== undefined || world.worldTimeMinutes !== undefined
    ? growthDaysOf(world)
    : (() => {
        const { daysPerYear } = growthMilestones(clock);
        return (Math.max(0, world.tick) / Math.max(1, TICKS_PER_YEAR)) * daysPerYear;
      })();
  return describeGrowthProgress(days, world.agent.hunger, world.agent.health ?? 100, clock);
}

function antlerDefense(world: World, life: LifeSettings, clock?: Partial<WorldClockSettings>): EventEffects['defense'] {
  const stage = growthStageOf(world, clock);
  const cat = world.predators?.[0];
  if (world.dead || stage === 'fawn' || !cat || (cat.mode !== 'stalk' && cat.mode !== 'pounce')) return;
  const energyCost = stage === 'stag' ? 8 : 10;
  if (world.agent.energy < energyCost || predatorThreatDistance(world, life) !== 1
      || !canStep(world, world.agent, cat) || !clearLine(world, world.agent, cat, true)) return;
  return { stage, x: cat.x, y: cat.y, energyCost, retreatTicks: stage === 'stag' ? 3 : 1 };
}

function mealHere(world: World) {
  const {x,y} = world.agent;
  if (visitorFoodAt(world,x,y) > 0) return 'visitor';
  const ecoTick = ecoTickOf(world);
  const p = resolvePlaceAt(world, x, y, ecoTick);
  return p && p.food > 0 && foodAvailable(p, ecoTick) ? 'wild' : null;
}

export function choices(world: World, life: LifeSettings = DEFAULT_SETTINGS.life, options: { canGift?: boolean; clock?: Partial<WorldClockSettings> } = {}): Choice[] {
  const { agent: a } = world;
  const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  const carryFull = maxCarryFood > 0 && a.food >= maxCarryFood;
  const exhaustedLethal = a.energy <= 0 && (a.health ?? 100) <= EXHAUSTION_HEALTH_LOSS;
  const exhaustedTag = a.energy <= 0
    ? (exhaustedLethal
        ? `，精力已耗尽强行行动会透支致死（体力-${EXHAUSTION_HEALTH_LOSS}）`
        : `，精力已耗尽会透支体力-${EXHAUSTION_HEALTH_LOSS}`)
    : '';
  const catDist = predatorThreatDistance(world, life);
  const frontierThreat = isFrontierFaunaThreat(world, life);
  const predatorRestWarning = catDist !== null && catDist <= 2 ? '（山猫就在身旁潜伏，原地休息无法安眠且极易遭扑咬）' : '';
  const frontierRestDisturbed = !predatorRestWarning && frontierThreat.urgent;
  const urgentWildlifeRestWarning = !predatorRestWarning && (isUrgentWildlifeThreat(world, life) || frontierThreat.urgent)
    ? (frontierThreat.urgent && !isUrgentWildlifeThreat(world, life)
      ? '（近旁有野兽活动，此时难以安眠）'
      : '（附近仍有山猫动静，此时原地停留休息易被追上扑咬）')
    : '';
  const fatigueTag = a.energy <= 0 ? '（当前精力已耗尽）' : a.energy <= life.tiredAt ? '（当前感到疲惫）' : '';
  const restTag = predatorRestWarning
    ? predatorRestWarning
    : `${fatigueTag}${urgentWildlifeRestWarning}`;
  const exploreLabel = !maxCarryFood ? `低头嗅闻脚下，不取食（消耗精力 ${life.exploreEnergyCost}${exhaustedTag}）` : carryFull
    ? `查看脚下的位置（随身食物已满 ${a.food}/${maxCarryFood}，不会再采收食物，消耗精力 ${life.exploreEnergyCost}${exhaustedTag}）`
    : `仔细探索脚下的位置，有食物时采集一份（消耗精力 ${life.exploreEnergyCost}${exhaustedTag}）`;
  const result: Choice[] = [
    { id: 'explore', label: exploreLabel, action: { type: 'explore' } },
    { id: 'rest', label: `休息恢复精力 +${predatorRestWarning || frontierRestDisturbed ? DISTURBED_REST_ENERGY_GAIN : life.restEnergyGain}${restTag}`, action: { type: 'rest' } },
  ];
  const guard = antlerDefense(world, life, options.clock);
  if (guard) {
    const strike = guard.stage === 'stag' ? '用分叉鹿角上挑' : '用短角前顶';
    result.push({ id: 'defend', label: `${strike}，逼退近身山猫（原地防卫，消耗精力 ${guard.energyCost}）`, action: {type:'defend'} });
  }
  const local = !maxCarryFood && mealHere(world);
  if (local) {
    const placeHere = local === 'wild' ? resolvePlaceAt(world, a.x, a.y, ecoTickOf(world)) : undefined;
    const baseRelief = explicitFoodProfile(placeHere)?.hungerRelief ?? life.eatHungerRelief;
    const effectiveRelief = Math.min(a.hunger, baseRelief);
    const satiatedHint = a.hunger < SATIATED_HUNGER_BELOW ? '（当前已较饱，进食收益很小）' : '';
    result.push({ id:'eat', label:`就地吃一份${local === 'visitor' ? '访客留果' : '成熟食物'}，减轻饥饿 ${effectiveRelief}${satiatedHint}`, action:{type:'eat'} });
  } else if (maxCarryFood && a.food > 0) {
    const effectiveRelief = Math.min(a.hunger, life.eatHungerRelief);
    const eatLabel = a.hunger < SATIATED_HUNGER_BELOW
      ? `吃一份随身食物，饥饿 -${effectiveRelief}（当前已较饱，进食收益很小）`
      : `吃一份随身食物，饥饿 -${life.eatHungerRelief}`;
    result.push({ id: 'eat', label: eatLabel, action: { type: 'eat' } });
  }
  if (options.canGift) {
    const ks = keepsakeForCurrentLocation(world);
    if (ks) {
      result.push({ id: 'gift', label: `顺路衔回一件${ks.name}放到小屋门口或常遇地标（非强制，消耗精力 ${life.moveEnergyCost}${exhaustedTag}）`, action: { type: 'gift' } });
    }
  }
  for (const [id, dx, dy] of [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]] as const) {
    if (inWorldBounds(world, a.x + dx, a.y + dy) && openStep(world,life,dx,dy)) {
      const ford = footing(world,a.x+dx,a.y+dy) === 'ford';
      result.push({
        id,
        label: `移动到 (${a.x + dx},${a.y + dy})，到访 ${world.visits[key(a.x + dx, a.y + dy)] || 0} 次（${ford ? "涉浅水，" : ""}消耗精力 ${life.moveEnergyCost + (ford ? 2 : 0)}${exhaustedTag}）`,
        action: { type: 'move', dx, dy },
      });
    }
  }
  if (shouldOfferSprint(world, life)) {
    const sprintCost = sprintEnergyCost(life);
    for (const [id, dx, dy] of [['sprint_east', 1, 0], ['sprint_south', 0, 1], ['sprint_west', -1, 0], ['sprint_north', 0, -1]] as const) {
      const corridor = openSprint(world, life, dx, dy);
      if (corridor) {
        result.push({
          id,
          label: `疾奔 2 格到 (${corridor.dest.x},${corridor.dest.y})（快速拉开距离，消耗精力 ${sprintCost}）`,
          action: { type: 'sprint', dx, dy },
        });
      }
    }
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
  if (step < DUSK_START_TICK) return 'day';
  if (step < NIGHT_START_TICK) return 'dusk';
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

const WIND_ORDER: readonly WindDirection[] = ['west', 'north', 'east', 'south'];
const WIND_CYCLE_TICKS = 24;

export function naturalWind(tick: number): WindDirection {
  const step = Math.floor(Math.max(0, tick) / WIND_CYCLE_TICKS);
  return WIND_ORDER[((step % WIND_ORDER.length) + WIND_ORDER.length) % WIND_ORDER.length];
}

export function environmentOf(world: World, clock?: Partial<WorldClockSettings>): WorldEnvironment {
  if (world.environment) {
    if (world.worldTimeMinutes !== undefined && !world.environment.manualOverride) {
      const season = clockSeasonAt(world.worldTimeMinutes, clock);
      return {
        daylight: clockDaylightAt(world.worldTimeMinutes, season),
        weather: clockWeatherAt(world.worldTimeMinutes, season),
        season,
        wind: clockWindAt(world.worldTimeMinutes),
        cottageLampOn: world.environment.cottageLampOn,
      };
    }
    return {
      ...structuredClone(world.environment),
      wind: world.environment.wind ?? (world.worldTimeMinutes !== undefined ? clockWindAt(world.worldTimeMinutes) : naturalWind(world.tick)),
    };
  }
  if (world.worldTimeMinutes !== undefined) {
    const season = clockSeasonAt(world.worldTimeMinutes, clock);
    return {
      daylight: clockDaylightAt(world.worldTimeMinutes, season),
      weather: clockWeatherAt(world.worldTimeMinutes, season),
      season,
      wind: clockWindAt(world.worldTimeMinutes),
      cottageLampOn: false,
    };
  }
  const season = naturalSeason(world.tick);
  return {
    daylight: naturalDaylight(world.tick),
    weather: naturalWeather(world.tick, season),
    season,
    wind: naturalWind(world.tick),
    cottageLampOn: false,
  };
}

export function applyEnvironmentPatch(world: World, patch: EnvironmentPatch, clock?: Partial<WorldClockSettings>): World {
  validateWorld(world);
  if (world.dead) throw new Error('小鹿已倒下，世界进入终局');
  const next: World = structuredClone(world);
  const current = environmentOf(next, clock);
  const manualTouched = patch.daylight !== undefined || patch.weather !== undefined || patch.season !== undefined || patch.wind !== undefined;
  const manualOverride = patch.manualOverride !== undefined
    ? patch.manualOverride
    : (manualTouched ? true : current.manualOverride);
  const useClock = next.worldTimeMinutes !== undefined;
  const naturalSeasonNow = useClock ? clockSeasonAt(next.worldTimeMinutes!, clock) : naturalSeason(next.tick);
  const season = manualOverride === false ? (patch.season ?? naturalSeasonNow) : (patch.season ?? current.season);
  const naturalDaylightNow = useClock ? clockDaylightAt(next.worldTimeMinutes!, season) : naturalDaylight(next.tick);
  const naturalWeatherNow = useClock ? clockWeatherAt(next.worldTimeMinutes!, season) : naturalWeather(next.tick, season);
  const naturalWindNow = useClock ? clockWindAt(next.worldTimeMinutes!) : naturalWind(next.tick);
  next.environment = {
    daylight: manualOverride === false ? naturalDaylightNow : (patch.daylight ?? current.daylight),
    weather: manualOverride === false ? naturalWeatherNow : (patch.weather ?? current.weather),
    season,
    wind: manualOverride === false ? (patch.wind ?? naturalWindNow) : (patch.wind ?? current.wind ?? naturalWindNow),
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
  if (!inWorldBounds(next, input.x, input.y)) {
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

function summarizeSightByDir(
  agent: { x: number; y: number },
  nearby: ReadonlyArray<{ x: number; y: number; surface?: string; name: string; food: number; visits: number }>,
): Record<'east' | 'south' | 'west' | 'north', string> {
  const dirs = [
    { id: 'east' as const, dx: 1, dy: 0, inCone: (dx: number, dy: number) => dx > 0 && Math.abs(dy) <= dx },
    { id: 'south' as const, dx: 0, dy: 1, inCone: (dx: number, dy: number) => dy > 0 && Math.abs(dx) <= dy },
    { id: 'west' as const, dx: -1, dy: 0, inCone: (dx: number, dy: number) => dx < 0 && Math.abs(dy) <= -dx },
    { id: 'north' as const, dx: 0, dy: -1, inCone: (dx: number, dy: number) => dy < 0 && Math.abs(dx) <= -dy },
  ];
  const out = {} as Record<'east' | 'south' | 'west' | 'north', string>;
  for (const dir of dirs) {
    let unvisited = 0;
    let nearestUnvisited = Infinity;
    let frontDeep = false;
    const places: string[] = [];
    for (const c of nearby) {
      const dx = c.x - agent.x;
      const dy = c.y - agent.y;
      if (dx === dir.dx && dy === dir.dy && c.surface === 'deep') frontDeep = true;
      if (!dir.inCone(dx, dy)) continue;
      const dist = Math.abs(dx) + Math.abs(dy);
      if (c.surface !== 'deep' && c.visits === 0) {
        unvisited += 1;
        if (dist < nearestUnvisited) nearestUnvisited = dist;
      }
      if (c.name !== '草地' && c.name !== '深水' && c.name !== '可涉浅水') {
        places.push(`${c.name}(${c.x},${c.y}${c.food > 0 ? `,食${c.food}` : ''})`);
      }
    }
    const parts: string[] = [];
    if (frontDeep) parts.push('眼前深水阻隔');
    if (unvisited > 0) parts.push(`视野内未踏足 ${unvisited} 格（最近 ${nearestUnvisited} 格外）`);
    else parts.push('视野内均已踏足');
    if (places.length > 0) parts.push(`可见 ${places.slice(0, 3).join('、')}`);
    out[dir.id] = parts.join('；');
  }
  return out;
}

export function perceive(world: World, life: LifeSettings = DEFAULT_SETTINGS.life, options: { canGift?: boolean; clock?: Partial<WorldClockSettings> } = {}) {
  const a = world.agent;
  const ecoTick = ecoTickOf(world);
  const bounds = worldBoundsOf(world);
  const nearby = [];
  for (let y = Math.max(bounds.minY, a.y - life.visionRadius); y <= Math.min(bounds.maxY, a.y + life.visionRadius); y++) {
    for (let x = Math.max(bounds.minX, a.x - life.visionRadius); x <= Math.min(bounds.maxX, a.x + life.visionRadius); x++) {
      const p = resolvePlaceAt(world, x, y, ecoTick);
      const surface = footing(world,x,y);
      nearby.push({ x, y, ...(surface === 'land' ? {} : { surface }), name: p?.name || (surface === 'deep' ? '深水' : surface === 'ford' ? '可涉浅水' : '草地'), food: p && foodAvailable(p, ecoTick) ? p.food : 0, visits: world.visits[key(x, y)] || 0 });
    }
  }
  const sightByDir = life.visionRadius >= 2 ? summarizeSightByDir(a, nearby) : null;
  const visitor = perceivableVisitor(world, life);
  const offers = visibleVisitorOffers(world, life);
  const cottage = cottageOf(world);
  const envView = world.environment
    ? (() => {
        const effEnv = environmentOf(world, options.clock);
        const clk = worldClockOf(world, options.clock);
        const sensory = describeSensoryEnvironment(clk, effEnv.weather, shelterKindAt(world, a.x, a.y));
        return {
          daylight: effEnv.daylight,
          weather: effEnv.weather,
          season: effEnv.season,
          wind: effEnv.wind ?? (world.worldTimeMinutes !== undefined ? clockWindAt(world.worldTimeMinutes) : naturalWind(world.tick)),
          cottageLampOn: effEnv.cottageLampOn,
          sensory,
          ...(cottage ? { cottage: { name: cottage.name, x: cottage.x, y: cottage.y, distance: Math.abs(cottage.x - a.x) + Math.abs(cottage.y - a.y) } } : {}),
        };
      })()
    : null;
  const meetingSpot = emergentMeetingSpot(world);
  const sounds = [
    ...wildlifeCues(withWildlife(world, life), life),
    ...frontierWildlifeCues(world, life),
  ];
  const meetingView = meetingSpot
    ? { ...meetingSpot, distance: Math.abs(meetingSpot.x - a.x) + Math.abs(meetingSpot.y - a.y) }
    : null;
  return {
    tick: world.tick,
    self: { ...a, food: life.maxCarryFood === 0 ? 0 : a.food },
    ...(sounds.length ? { wildlife: sounds } : {}),
    thresholds: {
      hungryAt: life.hungryAt,
      tiredAt: life.tiredAt,
      curiousAt: life.curiousAt,
      maxCarryFood: life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood,
    },
    nearby,
    ...(sightByDir ? { sightByDir } : {}),
    ...(visitor ? { visitor } : {}),
    ...(offers.length ? { visitorOffers: offers.map(({ x, y, food, distance }) => ({ x, y, food, distance })) } : {}),
    ...(envView ? { environment: envView } : {}),
    ...(meetingView ? { meetingSpot: meetingView } : {}),
    ...(isFamiliarNestAt(world, a.x, a.y) ? { familiarNest: true } : {}),
    choices: choices(world, life, { canGift: options.canGift, clock: options.clock }).map(({ id, label }) => ({ id, label })),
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

// 可真实踏足的已知地点名（排除深水等无法抵达的地标，供心愿系统使用，避免生成无法完成的目标）。
export function reachableKnownPlaceNames(world: World, life: LifeSettings = DEFAULT_SETTINGS.life): Set<string> {
  const seen = new Set([...(world.seenPlaces ?? []), ...visiblePlacePositions(world, life)]);
  return new Set(world.places.filter(place => {
    const position = key(place.x, place.y);
    return (world.visits[position] > 0 || seen.has(position)) && footing(world, place.x, place.y) !== 'deep';
  }).map(place => place.name));
}

export function decide(world: World, life: LifeSettings = DEFAULT_SETTINGS.life): { action: Action; reason: string } {
  const a = world.agent;
  if (a.hunger >= life.hungryAt && (life.maxCarryFood === 0 ? mealHere(world) : a.food > 0)) return { action: { type: 'eat' }, reason: '饥饿，需要补充食物' };
  if (a.energy <= life.tiredAt) return { action: { type: 'rest' }, reason: '精力不足，需要休息' };
  const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  const ecoTick = ecoTickOf(world);
  const here = world.places.find(p => p.x === a.x && p.y === a.y);
  if ((a.hunger >= life.hungryAt && a.food < maxCarryFood && ((here && here.food > 0 && foodAvailable(here, ecoTick)) || visitorFoodAt(world, a.x, a.y) > 0)) || a.curiosity >= life.curiousAt) return { action: { type: 'explore' }, reason: '探索当前位置并寻找食物' };
  // 饥饿且脚下无可用食物：向最近的有食物且在季内的地点走一步
  if (a.hunger >= life.hungryAt) {
    const target = world.places
      .filter(p => p.food > 0 && foodAvailable(p, ecoTick))
      .map(p => ({ p, distance: Math.abs(p.x - a.x) + Math.abs(p.y - a.y) }))
      .filter(({ distance }) => distance > 0)
      .sort((x, y) => x.distance - y.distance)[0];
    if (target) {
      const dx = Math.sign(target.p.x - a.x);
      const dy = Math.sign(target.p.y - a.y);
      const action: Action = dx !== 0 ? { type: 'move', dx, dy: 0 } : { type: 'move', dx: 0, dy };
      if (openStep(world,life,action.dx,action.dy)) return { action, reason: `饥饿，前往${target.p.name}` };
    }
  }
  const moves = choices(world, life).filter(c => c.action.type === 'move');
  moves.sort((aChoice, bChoice) => {
    const aMove = aChoice.action as Extract<Action, { type: 'move' }>; const bMove = bChoice.action as Extract<Action, { type: 'move' }>;
    return (world.visits[key(a.x + aMove.dx, a.y + aMove.dy)] || 0) - (world.visits[key(a.x + bMove.dx, a.y + bMove.dy)] || 0);
  });
  return moves.length ? { action: moves[0].action, reason: '前往较少到访的地方' } : { action: { type: 'rest' }, reason: '当前位置无法移动' };
}
function regrowPlacesAtEcoTick(next: World, life: LifeSettings, targetEcoTick: number): void {
  for (const p of next.places) {
    if (p.restUntilTick !== undefined && targetEcoTick >= p.restUntilTick) {
      delete p.restUntilTick;
    }
    if (p.restUntilTick !== undefined && targetEcoTick < p.restUntilTick) continue;
    const cadence = effectiveRegrowCadence(p, life, next.environment?.season);
    if (cadence >= 1 && targetEcoTick > 0 && targetEcoTick % cadence === 0) p.food = Math.min(p.capacity, p.food + 1);
  }
}

function regrowPlacesForNextTick(next: World, life: LifeSettings): void {
  regrowPlacesAtEcoTick(next, life, next.tick + 1);
}

function advanceEnvironmentForCurrentTick(next: World, clock?: Partial<WorldClockSettings>): void {
  if (!next.environment || next.environment.manualOverride) return;
  if (next.worldTimeMinutes !== undefined) {
    const season = clockSeasonAt(next.worldTimeMinutes, clock);
    next.environment = {
      ...next.environment,
      daylight: clockDaylightAt(next.worldTimeMinutes, season),
      season,
      weather: clockWeatherAt(next.worldTimeMinutes, season),
      wind: clockWindAt(next.worldTimeMinutes),
    };
    return;
  }
  const season = naturalSeason(next.tick);
  next.environment = {
    ...next.environment,
    daylight: naturalDaylight(next.tick),
    season,
    weather: naturalWeather(next.tick, season),
    wind: naturalWind(next.tick),
  };
}

function accumulateGrowthDays(next: World, deltaMinutes: number): void {
  if (!Number.isFinite(deltaMinutes) || deltaMinutes <= 0) return;
  const baseDays = next.growthDays !== undefined
    ? next.growthDays
    : Math.max(0, ((next.worldTimeMinutes ?? DEFAULT_START_MINUTE) - DEFAULT_START_MINUTE) / MINUTES_PER_DAY);
  const rate = growthRateForBody(next.agent.hunger, next.agent.health ?? 100);
  if (rate <= 0) {
    if (next.growthDays === undefined) next.growthDays = Math.round(baseDays * 1_000_000) / 1_000_000;
    return;
  }
  // 保留 6 位小数避免 1 秒心跳（+0.001667 天）向上舍入至 0.002 造成 +10~20% 的成长日漂移。
  next.growthDays = Math.round((baseDays + (deltaMinutes / MINUTES_PER_DAY) * rate) * 1_000_000) / 1_000_000;
}

function applyAwakeClockHunger(next: World, deltaMinutes: number, capAt99: boolean): void {
  if (!Number.isFinite(deltaMinutes) || deltaMinutes <= 0) return;
  let metaCarry = (next.clockMetabolismCarryMinutes ?? 0) + deltaMinutes;
  const maxHunger = capAt99 ? 99 : 100;
  while (metaCarry >= AWAKE_HUNGER_INTERVAL_MINUTES) {
    metaCarry -= AWAKE_HUNGER_INTERVAL_MINUTES;
    if (next.agent.hunger < maxHunger) {
      next.agent.hunger = Math.min(maxHunger, clamp(next.agent.hunger + 1));
    }
  }
  next.clockMetabolismCarryMinutes = Math.round(metaCarry * 100) / 100;
}

function applyClockMinutesToWorld(
  next: World,
  deltaMinutes: number,
  life: LifeSettings,
  clock?: Partial<WorldClockSettings>,
): number {
  if (!Number.isFinite(deltaMinutes) || deltaMinutes <= 0) return 0;
  const baseMinutes = next.worldTimeMinutes ?? DEFAULT_START_MINUTE;
  next.worldTimeMinutes = normalizeWorldMinutes(baseMinutes + deltaMinutes);
  let carry = (next.clockCarryMinutes ?? 0) + deltaMinutes;
  let ecoTick = next.clockEcoTicks ?? next.tick;
  let ecoStepsAdvanced = 0;
  while (carry >= ECO_STEP_MINUTES) {
    carry -= ECO_STEP_MINUTES;
    ecoTick += 1;
    next.clockEcoTicks = ecoTick;
    regrowPlacesAtEcoTick(next, life, ecoTick);
    const effEnv = environmentOf(next, clock);
    advanceSquirrels(next, ecoTick, effEnv.season, effEnv.weather);
    ecoStepsAdvanced += 1;
  }
  next.clockCarryMinutes = Math.round(carry * 100) / 100;
  next.clockEcoTicks = ecoTick;
  advanceEnvironmentForCurrentTick(next, clock);
  return ecoStepsAdvanced;
}

export type SleepMode = 'none' | 'sanctuary' | 'light';

export type AdvanceWorldTimeOptions = {
  sleepingInSanctuary?: boolean;
  sleepMode?: SleepMode;
  applyIdleMetabolism?: boolean;
};

export type AdvanceWorldTimeResult = {
  world: World;
  clock: WorldClockSnapshot;
  ecoStepsAdvanced: number;
  wokeAtDawn: boolean;
};

// V5.1 连续真实世界历法时钟推进（零伪造日记事件，不递增小鹿动作步数 world.tick）：
// - 推进 worldTimeMinutes、太阳高度、昼夜/四季/天气/风向、植物再生与松鼠生态；
// - 统一由真实世界时间驱动饥饿基础代谢（与模型思考快慢彻底解耦）与营养门控月龄成长（growthDays）：
//   · 清醒基础代谢：每 20 游戏分钟 +1 饥饿（3 点/小时，待机上限 99 不静默致死）；
//   · 安全区夜间安眠（sleepMode='sanctuary'）：每 90 游戏分钟饥饿+1、精力+15、安全养伤+2/+3，日出自动苏醒；
//   · 林间无危浅眠（sleepMode='light'）：每 45 游戏分钟饥饿+1、精力+8、养伤+1，日出或山猫三感异动即刻惊醒。
export function advanceWorldTime(
  world: World,
  deltaMinutes: number,
  life: LifeSettings = DEFAULT_SETTINGS.life,
  clock?: Partial<WorldClockSettings>,
  options: AdvanceWorldTimeOptions = {},
): AdvanceWorldTimeResult {
  validateWorld(world);
  if (world.dead || !Number.isFinite(deltaMinutes) || deltaMinutes <= 0) {
    return {
      world: structuredClone(world),
      clock: worldClockOf(world, clock),
      ecoStepsAdvanced: 0,
      wokeAtDawn: false,
    };
  }
  const next = ensureWorldClock(world, clock);
  const prevDaylight = environmentOf(next, clock).daylight;
  const ecoStepsAdvanced = applyClockMinutesToWorld(next, deltaMinutes, life, clock);
  const nextClock = worldClockOf(next, clock);
  const a = next.agent;
  const sleepMode: SleepMode = options.sleepMode ?? (options.sleepingInSanctuary ? 'sanctuary' : 'none');

  accumulateGrowthDays(next, deltaMinutes);

  if (sleepMode === 'sanctuary') {
    let metaCarry = (next.clockMetabolismCarryMinutes ?? 0) + deltaMinutes;
    while (metaCarry >= SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES) {
      metaCarry -= SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES;
      a.hunger = clamp(a.hunger + NIGHT_SANCTUARY_REST_HUNGER_PER_TICK);
      a.energy = clamp(a.energy + 15);
      const hp = a.health ?? 100;
      if (a.hunger < 70 && hp < 100) {
        a.health = clamp(hp + (hp <= DEEP_HEAL_THRESHOLD_HP ? 3 : 2));
      }
    }
    next.clockMetabolismCarryMinutes = Math.round(metaCarry * 100) / 100;
  } else if (sleepMode === 'light') {
    let metaCarry = (next.clockMetabolismCarryMinutes ?? 0) + deltaMinutes;
    while (metaCarry >= LIGHT_SLEEP_HUNGER_INTERVAL_MINUTES) {
      metaCarry -= LIGHT_SLEEP_HUNGER_INTERVAL_MINUTES;
      a.hunger = clamp(a.hunger + 1);
      a.energy = clamp(a.energy + 8);
      const hp = a.health ?? 100;
      if (a.hunger < 70 && hp < 100) {
        a.health = clamp(hp + 1);
      }
    }
    next.clockMetabolismCarryMinutes = Math.round(metaCarry * 100) / 100;
  } else {
    const prevCarry = next.clockMetabolismCarryMinutes ?? 0;
    applyAwakeClockHunger(next, deltaMinutes, true);
    if (options.applyIdleMetabolism && Math.floor((prevCarry + deltaMinutes) / MINUTES_PER_HOUR) > Math.floor(prevCarry / MINUTES_PER_HOUR)) {
      a.curiosity = clamp(a.curiosity + 1);
    }
  }

  const wokeAtDawn = Boolean(
    sleepMode !== 'none'
    && !next.environment?.manualOverride
    && prevDaylight !== 'day'
    && nextClock.daylight === 'day',
  );
  validateWorld(next);
  return { world: next, clock: nextClock, ecoStepsAdvanced, wokeAtDawn };
}

// 兼容保留：离散时钟步进辅助（V4.0 实机已改由连续 advanceWorldTime + Store.saveWorld 驱动，不再向日记写入伪 clock 事件）。
export function advanceWorldClock(
  world: World,
  life: LifeSettings = DEFAULT_SETTINGS.life,
  clock?: Partial<WorldClockSettings>,
): { world: World; event: Event } {
  validateWorld(world);
  if (world.dead) throw new Error('小鹿已倒下，世界进入终局');
  world = withWildlife(world, life);
  if (life.maxCarryFood === 0 && world.agent.food) world = { ...world, agent: { ...world.agent, food: 0 } };
  const next: World = structuredClone(world);
  const a = next.agent;
  const effects: EventEffects = {};
  if (next.worldTimeMinutes !== undefined) {
    const cfg = sanitizeClockSettings(clock);
    applyClockMinutesToWorld(next, cfg.minutesPerEvalStep, life, cfg);
  } else {
    regrowPlacesForNextTick(next, life);
  }

  let outcome = '林间时光自然流逝，小鹿仍在原地驻足张望';
  const ambientHungerDelta = a.hunger < STARVATION_WARN_AT - 1 ? Math.min(life.hungerPerTick, 1) : 0;
  a.hunger = clamp(a.hunger + ambientHungerDelta);
  a.curiosity = clamp(a.curiosity + Math.min(life.curiosityPerTick, 1));
  next.tick++;
  advanceEnvironmentForCurrentTick(next, clock);

  outcome += advanceWildlife(world, next, effects, 'explore');
  validateWorld(next);
  const hasEffects = Object.keys(effects).length > 0;
  return {
    world: next,
    event: {
      tick: next.tick,
      action: { type: 'rest' },
      reason: '独立世界时钟自然流逝',
      outcome,
      experience: { before: structuredClone(world.agent), after: structuredClone(a) },
      cognition: { source: 'clock', latencyMs: 0 },
      ...(hasEffects ? { effects } : {}),
    },
  };
}

export function advance(world: World, action: Action, reason: string, life: LifeSettings = DEFAULT_SETTINGS.life, context: AdvanceContext = {}): { world: World; event: Event } {
  validateWorld(world);
  if (world.dead) throw new Error('小鹿已倒下，世界进入终局');
  world = withWildlife(world, life);
  if (life.maxCarryFood === 0 && world.agent.food) world = {...world, agent:{...world.agent,food:0}};
  const next: World = structuredClone(world);
  const a = next.agent;
  const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  const effects: EventEffects = {};
  const beforeHazardPlace = resolvePlaceAt(world, a.x, a.y, ecoTickOf(world));
  const beforeHazardActive = Boolean(beforeHazardPlace?.hazard);
  // 历法时钟模式（V4.0/V5.1）：实机传 advanceClockMinutes=0（时间、饥饿基础代谢、植物再生与发育由连续秒表驱动），
  // 离线评测按 minutesPerEvalStep 确定性推进时钟代谢与发育；
  // 传统无 worldTimeMinutes 世界保留按 tick 推进再生与每步 hungerPerTick，以兼容全部历史单元测试。
  let evalClockDelta = 0;
  if (next.worldTimeMinutes !== undefined) {
    const deltaClock = context.advanceClockMinutes ?? sanitizeClockSettings(context.clock).minutesPerEvalStep;
    evalClockDelta = deltaClock;
    if (deltaClock > 0) {
      applyClockMinutesToWorld(next, deltaClock, life, context.clock);
    } else {
      advanceEnvironmentForCurrentTick(next, context.clock);
    }
  } else {
    regrowPlacesForNextTick(next, life);
  }
  const currentEcoTick = ecoTickOf(next);
  const exhaustedBeforeAction = world.agent.energy <= 0;
  let outcome: string;
  let observation: Event['observation'];
  let collectedFromVisitor = false;
  let mealHungerRelief = 0;
  let mealSafeEnergyGain = SAFE_MEAL_ENERGY_GAIN;
  let mealSpringHealBonus = 0;
  let exhaustionNote = '';
  let envNote = '';
  let sprintMid: { x: number; y: number } | null = null;
  switch (action?.type) {
    case 'move': {
      if (!Number.isInteger(action.dx) || !Number.isInteger(action.dy) || Math.abs(action.dx) + Math.abs(action.dy) !== 1 || !inWorldBounds(next, a.x + action.dx, a.y + action.dy)) throw new Error('非法移动');
      if (!openStep(world,life,action.dx,action.dy)) throw new Error('非法移动：无法从这里通行');
      a.x += action.dx; a.y += action.dy;
      const ford = footing(world,a.x,a.y) === 'ford';
      a.energy = clamp(a.energy - life.moveEnergyCost - (ford ? 2 : 0));
      const destKey = key(a.x, a.y);
      const isNewGround = (next.visits[destKey] || 0) === 0;
      next.visits[destKey] = (next.visits[destKey] || 0) + 1;
      if (isNewGround) a.curiosity = clamp(a.curiosity - NEW_TILE_CURIOSITY_RELIEF);
      outcome = `移动到 (${a.x}, ${a.y})` + (ford ? '（涉过浅水）' : ''); break;
    }
    case 'defend': {
      const guard = antlerDefense(world, life, context.clock);
      if (!guard) throw new Error('无法顶角：当前体龄、精力或近身威胁条件不满足');
      a.energy -= guard.energyCost;
      effects.defense = guard;
      outcome = (guard.stage === 'stag' ? '压低头颈，用分叉鹿角上挑' : '用短角向前一顶')
        + `，逼得山猫收身退让（精力-${guard.energyCost}）`;
      break;
    }
    case 'sprint': {
      const corridor = openSprint(world, life, action.dx, action.dy);
      if (!corridor) throw new Error('非法疾奔：路线受阻或精力不足');
      sprintMid = corridor.mid;
      a.x = corridor.dest.x;
      a.y = corridor.dest.y;
      a.energy = clamp(a.energy - sprintEnergyCost(life));
      const midKey = key(corridor.mid.x, corridor.mid.y);
      const destKey = key(a.x, a.y);
      const newCount = ((next.visits[midKey] || 0) === 0 ? 1 : 0) + ((next.visits[destKey] || 0) === 0 ? 1 : 0);
      next.visits[midKey] = (next.visits[midKey] || 0) + 1;
      next.visits[destKey] = (next.visits[destKey] || 0) + 1;
      if (newCount > 0) a.curiosity = clamp(a.curiosity - NEW_TILE_CURIOSITY_RELIEF * newCount);
      outcome = `疾奔到 (${a.x}, ${a.y})`;
      break;
    }
    case 'rest': {
      const catDist = predatorThreatDistance(world, life);
      const disturbedByCat = catDist !== null && catDist <= 2;
      const disturbedByFrontier = !disturbedByCat && isFrontierFaunaThreat(world, life).urgent;
      if (disturbedByCat || disturbedByFrontier) {
        const beforeDisturbed = a.energy;
        a.energy = clamp(a.energy + DISTURBED_REST_ENERGY_GAIN);
        const gained = a.energy - beforeDisturbed;
        outcome = disturbedByCat
          ? `刚想歇下却被近处山猫惊得浑身紧绷，不敢合眼（仅恢复精力 +${gained}）`
          : `刚想歇下却被近处外林猛兽惊得浑身紧绷，不敢合眼（仅恢复精力 +${gained}）`;
        break;
      }
      a.energy = clamp(a.energy + life.restEnergyGain);
      outcome = '休息并恢复精力';
      const posKey = key(a.x, a.y);
      const priorRests = next.restSpots?.[posKey] ?? 0;
      const shelter = next.places.find(p => p.x === a.x && p.y === a.y && isShelterPlace(p));
      const inNaturalSanctuary = isNaturalSanctuaryAt(next, a.x, a.y);
      const env = next.environment;
      const outdoorWetOrSnow = Boolean(!shelter && !inNaturalSanctuary && env && (env.weather === 'rain' || env.weather === 'snow'));
      if (!beforeHazardActive) {
        next.restSpots = { ...(next.restSpots ?? {}), [posKey]: priorRests + 1 };
        if (priorRests >= FAMILIAR_NEST_MIN_RESTS && !outdoorWetOrSnow) {
          const beforeNest = a.energy;
          a.energy = clamp(a.energy + FAMILIAR_NEST_REST_BONUS);
          const nestBonus = a.energy - beforeNest;
          if (nestBonus > 0) outcome += `（在常歇的熟悉草窝休息：额外精力+${nestBonus}）`;
        }
      }
      if (shelter && env?.cottageLampOn && (env.daylight !== 'day' || env.weather !== 'clear')) {
        const beforeBonus = a.energy;
        a.energy = clamp(a.energy + VISITOR_LAMP_REST_BONUS);
        const bonus = a.energy - beforeBonus;
        effects.environment = { kind: 'lamp-shelter', energyDelta: bonus, weather: env.weather, daylight: env.daylight, place: shelter.name };
        if (bonus > 0) outcome += `（在暖灯亮起的${shelter.name}旁避风休息：额外精力+${bonus}）`;
        else outcome += `（在暖灯亮起的${shelter.name}旁安心避风休息）`;
      } else if (!shelter && !inNaturalSanctuary && env?.weather === 'snow' && env.daylight === 'night') {
        const beforeCold = a.energy;
        a.energy = clamp(a.energy - SNOW_NIGHT_OUTDOOR_REST_PENALTY);
        const coldLoss = beforeCold - a.energy;
        if (coldLoss > 0) {
          effects.environment = { kind: 'weather-drain', energyDelta: -coldLoss, weather: env.weather, daylight: env.daylight };
          outcome += `（寒雪夜露天休息受寒：精力恢复-${coldLoss}）`;
        }
      }
      break;
    }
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
    case 'eat':
    case 'explore': {
      if (action.type === 'eat' && maxCarryFood > 0) {
        if (a.food < 1) throw new Error('没有食物');
        const hungerBeforeEat = a.hunger;
        a.food--; a.hunger = clamp(a.hunger - life.eatHungerRelief);
        const actualRelief = hungerBeforeEat - a.hunger;
        mealHungerRelief = actualRelief;
        if (actualRelief === 0) outcome = '吃掉一份食物（肚子已经很饱，没再减轻饥饿）';
        else if (hungerBeforeEat < SATIATED_HUNGER_BELOW) outcome = `吃掉一份食物（原本已较饱，仅减轻饥饿 ${actualRelief}）`;
        else outcome = '吃掉一份食物';
        break;
      }
      let satiatedGrazeNote = '';
      if (action.type === 'eat') {
        // Don't eat fruit that wasn't ripe until the end of this step.
        const source = mealHere(world);
        if (!source) throw new Error('脚下没有可吃的食物');
        const placeBeforeEat = source === 'wild' ? resolvePlaceAt(world, a.x, a.y, ecoTickOf(world)) : undefined;
        const foodProfile = explicitFoodProfile(placeBeforeEat);
        const baseRelief = foodProfile?.hungerRelief ?? life.eatHungerRelief;
        const hungerBeforeEat = a.hunger;
        const hungerRelief = Math.min(a.hunger, baseRelief);
        a.hunger -= hungerRelief;
        mealHungerRelief = hungerRelief;
        if (foodProfile) {
          mealSafeEnergyGain = foodProfile.safeEnergyGain;
          mealSpringHealBonus = next.environment?.season === 'spring' ? foodProfile.springHealBonus : 0;
        }
        effects.meal = {source,hungerRelief};
        if (hungerRelief === 0) satiatedGrazeNote = '（肚子已经很饱，没再减轻饥饿）';
        else if (hungerBeforeEat < SATIATED_HUNGER_BELOW) satiatedGrazeNote = '（原本已较饱，进食收益很小）';
      } else {
        a.curiosity = clamp(a.curiosity - life.exploreCuriosityRelief);
        a.energy = clamp(a.energy - life.exploreEnergyCost);
      }
      const corePlace = next.places.find(p => p.x === a.x && p.y === a.y);
      const outerPlace = corePlace ? null : outerPlaceAt(next, a.x, a.y, currentEcoTick);
      const p = corePlace ?? outerPlace ?? undefined;
      const offers = structuredClone(visitorOffersOf(next));
      const offerIndex = offers.findIndex(o => o.x === a.x && o.y === a.y && o.food > 0);
      const wildRemainingNow = p && foodAvailable(p, currentEcoTick) ? p.food : 0;
      const offerRemainingNow = offerIndex >= 0 ? offers[offerIndex].food : 0;
      if (!maxCarryFood && action.type === 'explore') {
        const foodRemaining = wildRemainingNow + offerRemainingNow;
        const place = p?.name || '草地';
        observation = {x:a.x, y:a.y, place, foodRemaining};
        outcome = `低头嗅闻${place}，${foodRemaining ? `发现 ${foodRemaining} 份食物` : '没有找到食物'}`;
        break;
      }
      if (maxCarryFood && a.food >= maxCarryFood && (offerRemainingNow > 0 || wildRemainingNow > 0)) {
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
        if (maxCarryFood) a.food++;
        collectedFromVisitor = true;
        const needsCare = !beforeHazardActive && Boolean(context.recentlyInjured || world.agent.energy <= life.tiredAt || (world.agent.health ?? 100) < 90);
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
        outcome = effects.meal ? `就地吃下一份访客留果，减轻饥饿 ${effects.meal.hungerRelief}${satiatedGrazeNote}${careNote}` : (remainingHere > 0 ? `采集到访客留下的食物，还剩 ${remainingHere} 份` : '采集到访客留下的食物') + careNote;
        observation = { x: a.x, y: a.y, place: p?.name || '草地', foodRemaining: wildRemainingNow + remainingHere };
        break;
      }
      const found = p && p.food > 0 && foodAvailable(p, currentEcoTick);
      let recoveryNote = '';
      if (found) {
        if (corePlace) {
          corePlace.food--;
          if (maxCarryFood) a.food++;
          if (corePlace.food === 0 && corePlace.capacity >= 2 && next.environment) {
            const restTicks = next.environment.season === 'winter' ? WINTER_PLACE_RECOVERY_TICKS : PLACE_RECOVERY_TICKS;
            corePlace.restUntilTick = next.worldTimeMinutes !== undefined ? currentEcoTick + restTicks : next.tick + 1 + restTicks;
            recoveryNote = '（这处植株刚被采空，需要休养一阵再结新果）';
          }
        } else {
          p.food = 0;
          if (maxCarryFood) a.food++;
          markOuterForageHarvested(next, a.x, a.y, currentEcoTick);
          recoveryNote = '（这处外林果丛刚被采完，需要休养一阵再结新果）';
        }
      }
      outcome = found && effects.meal ? `在${p.name}就地吃下一份食物，减轻饥饿 ${effects.meal.hungerRelief}，还剩 ${p.food} 份${satiatedGrazeNote}${recoveryNote}` : found ? `在${p.name}找到一份食物，还剩 ${p.food} 份${recoveryNote}` : `探索${p?.name || '草地'}，没有找到食物`;
      observation = { x: a.x, y: a.y, place: p?.name || '草地', foodRemaining: p && foodAvailable(p, currentEcoTick) ? p.food : 0 }; break;
    }
    default: throw new Error('未知行动');
  }
  // 隐形危害按落脚格（或疾奔途经格）即时结算：踏入险地或原地逗留承受损耗，安全迈出险地即脱困免罚。
  // 放在行动主体之后结算，确保 eat 减饥饿按进食前饥饿精确计算，不会白嫖吞掉险地的额外饥饿惩罚。
  const destCandidate = resolvePlaceAt(next, a.x, a.y, currentEcoTick);
  const destHazardPlace = destCandidate?.hazard ? destCandidate : undefined;
  const midCandidate = !destHazardPlace && sprintMid
    ? resolvePlaceAt(next, sprintMid.x, sprintMid.y, currentEcoTick)
    : undefined;
  const midHazardPlace = midCandidate?.hazard ? midCandidate : undefined;
  const rawHazardPlace = destHazardPlace ?? midHazardPlace;
  const hazardPlace = rawHazardPlace && !(hazardKind(rawHazardPlace.name, rawHazardPlace.hazardKind) === 'pit' && isPitOnCooldown(next, rawHazardPlace.x, rawHazardPlace.y))
    ? rawHazardPlace
    : undefined;
  let hazardNote = '';
  if (hazardPlace?.hazard) {
    const hungerBeforeHazard = a.hunger;
    const energyBeforeHazard = a.energy;
    a.hunger = clamp(a.hunger + (hazardPlace.hazard.hunger || 0));
    a.energy = clamp(a.energy - (hazardPlace.hazard.energy || 0));
    const extraHunger = a.hunger - hungerBeforeHazard;
    const energyLoss = energyBeforeHazard - a.energy;
    // 泥沼消耗精力，刺伤、孢子与覆叶陷坑另有轻伤（可由地点 hazard.health 显式指定更强伤势，未指定时默认 2）。零强度的旧地点保留原语义。
    const contact = hazardKind(hazardPlace.name, hazardPlace.hazardKind);
    const active = hazardPlace.hazard.energy || hazardPlace.hazard.hunger || hazardPlace.hazard.health;
    const baseInjury = hazardPlace.hazard.health !== undefined ? hazardPlace.hazard.health : (contact !== 'bog' ? 2 : 0);
    const healthLoss = active && baseInjury > 0 ? Math.min(baseInjury, a.health ?? 100) : 0;
    if (healthLoss) a.health = (a.health ?? 100) - healthLoss;
    if (contact === 'pit') {
      markFrontierPitTriggered(next, hazardPlace.x, hazardPlace.y, currentEcoTick);
    }
    if (extraHunger > 0 || energyLoss > 0 || healthLoss > 0) {
      effects.hazard = {
        place: hazardPlace.name,
        x: hazardPlace.x,
        y: hazardPlace.y,
        extraHunger,
        energyLoss,
        ...(healthLoss ? { healthLoss } : {}),
      };
      const injury = healthLoss ? `，健康-${healthLoss}` : '';
      hazardNote = `（${hazardPlace.name}的危险在消耗身体：饥饿+${extraHunger}，精力-${energyLoss}${injury}）`;
    }
  }
  // 精力归零后仍勉强移动/采集/回赠：产生真实的生理透支代价（不禁止行动，让小鹿从客观结果中学会体察疲惫）。
  if (exhaustedBeforeAction && (action.type === 'move' || action.type === 'explore' || action.type === 'gift')) {
    const healthBeforeExhaust = a.health ?? 100;
    a.health = clamp(healthBeforeExhaust - EXHAUSTION_HEALTH_LOSS);
    const healthLoss = healthBeforeExhaust - a.health;
    const hungerBeforeExhaust = a.hunger;
    a.hunger = clamp(hungerBeforeExhaust + EXHAUSTION_EXTRA_HUNGER);
    const extraHunger = a.hunger - hungerBeforeExhaust;
    if (healthLoss > 0 || extraHunger > 0) {
      effects.exhaustion = { healthLoss, extraHunger };
      exhaustionNote = `（精力耗尽仍勉强行动，透支身体：体力-${healthLoss}${extraHunger > 0 ? `，额外饥饿+${extraHunger}` : ''}）`;
    }
  }
  // 场景 5 & V4.0：雨雪、夜晚或露天严寒（体感 <= 0°C）在外奔波会带来额外精力消耗，记录为客观环境经历（在安全区/亮灯小屋旁挡风避寒）。
  if (next.environment && (isLocomotionAction(action) || action.type === 'explore')) {
    const env = next.environment;
    const atLitShelter = Boolean(
      env.cottageLampOn
      && next.places.some(p => p.x === a.x && p.y === a.y && isShelterPlace(p)),
    );
    const atShelteredPlace = atLitShelter || isNaturalSanctuaryAt(next, a.x, a.y);
    const stepClock = worldClockOf(next, context.clock);
    const harshOutdoor = env.weather === 'rain' || env.weather === 'snow' || env.daylight === 'night';
    const freezingOutdoor = !harshOutdoor && stepClock.feltTempC <= FREEZING_TEMP_C;
    if ((harshOutdoor || freezingOutdoor) && !atShelteredPlace) {
      const weatherCost = env.weather === 'snow'
        ? (env.daylight === 'night' ? SNOW_NIGHT_EXTRA_ENERGY_COST : SNOW_EXTRA_ENERGY_COST)
        : HARSH_WEATHER_EXTRA_ENERGY_COST;
      const beforeDrain = a.energy;
      a.energy = clamp(a.energy - weatherCost);
      const loss = beforeDrain - a.energy;
      if (loss > 0) {
        effects.environment = { kind: 'weather-drain', energyDelta: -loss, weather: env.weather, daylight: env.daylight };
        const reasonText = env.weather === 'snow'
          ? (env.daylight === 'night' ? '寒雪夜在外奔波冻得发抖' : '雪天在外奔波有些受寒')
          : env.weather === 'rain'
            ? '雨天在外奔波有些受凉'
            : env.daylight === 'night'
              ? '夜里在外奔波更耗精力'
              : '天寒地冻在外奔波有些受冻';
        envNote = `（${reasonText}：额外精力-${loss}）`;
      }
    }
  }
  let visitorNote = '';
  if (next.visitor?.present) {
    const distBefore = Math.abs(world.agent.x - next.visitor.x) + Math.abs(world.agent.y - next.visitor.y);
    const distAfter = Math.abs(a.x - next.visitor.x) + Math.abs(a.y - next.visitor.y);
    const explicitStartle = next.visitor.posture === 'startle' && (distBefore <= 1 || distAfter <= 1);
    const nextHazardPlace = resolvePlaceAt(next, a.x, a.y, currentEcoTick);
    const guidedOffHazard = Boolean(
      isLocomotionAction(action)
      && beforeHazardActive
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
  const stepEnv = world.environment ? environmentOf(world, context.clock) : null;
  const threat = predatorThreatDistance(world, life);
  const recoveryAction = (action.type === 'rest' || action.type === 'eat') && (threat === null || threat > 2);
  // 真实鹿类夜间静卧反刍生理：黄昏/夜晚在安全区（小屋或天然安全区）不受打扰地安稳休息时，
  // 基础代谢放缓（每步饥饿仅增 NIGHT_SANCTUARY_REST_HUNGER_PER_TICK=1），并在重伤时获得更深的夜间修养回血。
  const nocturnalBedding = Boolean(
    action.type === 'rest'
    && recoveryAction
    && !beforeHazardActive
    && !effects.exhaustion
    && effects.visitor?.kind !== 'startle'
    && isSanctuaryAt(next, a.x, a.y)
    && stepEnv
    && stepEnv.daylight !== 'day',
  );
  const usesClockMetabolism = next.worldTimeMinutes !== undefined;
  const exertionHunger = action.type === 'sprint' || action.type === 'defend' ? EXERTION_EXTRA_HUNGER : 0;
  const tickHungerDelta = usesClockMetabolism
    ? exertionHunger
    : nocturnalBedding
      ? Math.min(life.hungerPerTick, NIGHT_SANCTUARY_REST_HUNGER_PER_TICK)
      : life.hungerPerTick;
  if (nocturnalBedding && (!usesClockMetabolism ? tickHungerDelta < life.hungerPerTick : true)) {
    outcome += usesClockMetabolism
      ? '（在安全处静卧反刍过夜：代谢放缓）'
      : `（在安全处静卧反刍过夜：代谢放缓，饥饿仅+${tickHungerDelta}）`;
  }
  a.hunger = clamp(a.hunger + tickHungerDelta);
  if (usesClockMetabolism && evalClockDelta > 0) {
    accumulateGrowthDays(next, evalClockDelta);
    if (!nocturnalBedding) {
      applyAwakeClockHunger(next, evalClockDelta, false);
    } else {
      // 夜间安全区反刍休息（离线评估步）：按 90 分钟/+1 缓速代谢
      let carry = (next.clockMetabolismCarryMinutes ?? 0) + evalClockDelta;
      while (carry >= SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES) {
        carry -= SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES;
        a.hunger = clamp(a.hunger + NIGHT_SANCTUARY_REST_HUNGER_PER_TICK);
      }
      next.clockMetabolismCarryMinutes = Math.round(carry * 100) / 100;
    }
  }
  a.curiosity = clamp(a.curiosity + life.curiosityPerTick); next.tick++;
  advanceEnvironmentForCurrentTick(next, context.clock);
  // 健康：严重饥饿（>=85）开始缓慢损体力，顶格（100）后剧烈损体力；
  // 只有在安全进食或安稳休息（非赶路/非采摘、未透支、未受任何险地损耗、未受惊、精力>0且不饥饿）时才缓慢回血；归零即死亡，世界进入终态。
  const health = a.health ?? 100;
  const startledNow = (next.startledUntilTick ?? 0) > next.tick;
  if (action.type === 'eat' && recoveryAction && mealHungerRelief > 0 && !effects.hazard && effects.visitor?.kind !== 'startle') {
    const beforeMealEnergy = a.energy;
    a.energy = clamp(a.energy + mealSafeEnergyGain);
    const mealEnergyGain = a.energy - beforeMealEnergy;
    if (mealEnergyGain > 0) outcome += `（饱食补充精力+${mealEnergyGain}）`;
  }
  const atShelteredRest = action.type === 'rest' && (
    effects.environment?.kind === 'lamp-shelter'
    || nocturnalBedding
  );
  const healAmount = (atShelteredRest ? (health <= DEEP_HEAL_THRESHOLD_HP ? 3 : 2) : 1) + (action.type === 'eat' ? mealSpringHealBonus : 0);
  const starveLoss = starvationHealthLoss(a.hunger);
  if (starveLoss > 0) a.health = clamp(health - starveLoss);
  else if (recoveryAction && !effects.exhaustion && !effects.hazard && !startledNow && a.hunger < 60 && a.energy > 0 && health < 100) {
    a.health = clamp(health + healAmount);
  }
  if ((a.health ?? 100) <= 0) {
    next.dead = true;
    outcome += '；体力耗尽，倒下了';
  }
  if (next.worldTimeMinutes === undefined) {
    const curEnv = environmentOf(next, context.clock);
    advanceSquirrels(next, next.tick, curEnv.season, curEnv.weather);
  }
  outcome += advanceWildlife(world, next, effects, action.type);
  outcome += advanceFrontierFauna(world, next, effects, life);
  validateWorld(next);
  const hasEffects = Object.keys(effects).length > 0;
  return { world: next, event: { tick: next.tick, action: structuredClone(action), reason, outcome: outcome + exhaustionNote + envNote + visitorNote + hazardNote, experience: { before: structuredClone(world.agent), after: structuredClone(a) }, ...(observation ? { observation } : {}), ...(hasEffects ? { effects } : {}) } };
}
export function step(world: World, life: LifeSettings = DEFAULT_SETTINGS.life) { const { action, reason } = decide(world, life); return advance(world, action, reason, life); }
