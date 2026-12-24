import { channel } from '../world/passage.ts';
import { resolve } from 'node:path';
import { terrainFromPlaces } from "../world/procedural-forest.ts";
import { advancePredatorAmbientPatrol, advancePredatorPulse, isUrgentWildlifeThreat, lynxSenses, MAX_PULSES_PER_TICK, withWildlife } from '../world/predators.ts';
import {
  advanceFrontierFaunaPulse,
  buildFrontierEncounterViews,
  buildFrontierRefugeViews,
  FRONTIER_REGIONS,
  frontierFaunaLabel,
  frontierRegionAt,
  isConcealedInRefugeAt,
  isFrontierFaunaThreat,
  resolvePlaceAt,
  worldBoundsOf,
} from '../world/frontier.ts';
import { advanceWorldTime, applyEnvironmentPatch, applyVisitorAction, describeAnnualCycle, describeSensoryEnvironment, describeTimeRhythm, ecoTickOf, effectiveRegrowCadence, emergentMeetingSpot, ensureWorldClock, environmentOf, familiarNestsOf, familiarTrailsOf, growthProgressOf, growthStageOf, hazardKind, initialWorld, isSanctuaryAt, keepsakesOf, LIGHT_SLEEP_TIME_MULTIPLIER, MAX_KEEPSAKES, MAX_VISITOR_OFFER_SPOTS, MAX_VISITOR_OFFERED_FOOD, MINUTES_PER_DAY, perceive, plantView, SEASON_REGROW_MULTIPLIER, shelterKindAt, STARVATION_WARN_AT, visitorFoodAt, visitorOffersOf, worldClockOf, type EnvironmentPatch, type Event, type SleepMode, type VisitorActionInput, type World, type WorldClockSettings } from '../world/world.ts';
import { createIdleOnlineRsiView, runNocturnalOnlineRsi, type OnlineRsiTrigger, type OnlineRsiView } from '../mind-rsi/online-rsi.ts';
import { eventHazardDamage } from '../calibration/hazard.ts';
import { collectedVisitorFood, observedVisitorCare, observedVisitorStartle, quietNearVisitor } from '../experience/visitor.ts';
import { tick } from '../app/runtime.ts';
import { Store, type PulseInjury } from '../storage/store.ts';
import type { Brain } from '../agent/brain.ts';
import { DefaultSylvaAgent, type SylvaAgent } from '../agent/sylva-agent.ts';
import type { Settings } from '../config/settings.ts';
import { createExperienceFact, type ExperienceStore } from '../experience/store.ts';
import { pulseFactInput } from '../experience/facts.ts';
import type { ThinkingStore } from '../thinking/store.ts';
import type { MetaBeliefStore } from '../thinking/meta-store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import type { MotivationStore } from '../motivation/store.ts';

// 页面只读投影：世界规则、危害解析、感知范围都在服务端算好，前端不重复实现。
const ACTION_LABELS: Record<string, string> = { move: '移动', sprint: '疾奔', explore: '探索', rest: '休息', eat: '进食', gift: '回赠', defend: '顶角自卫' };
const HAZARD_NOTE = /（[^（）]*危险在消耗身体[^（）]*）\s*$/;
const VISITOR_STARTLE_NOTE = /（(?:[^（）]*，)?受访客惊动消耗身体：精力-\d+）/;
const VISITOR_QUIET_NOTE = /（访客在近旁安静停留，未受伤害）/;
const VISITOR_GUIDE_NOTE = /（受伤后顺着访客轻唤离开危险处(?:：精力\+\d+)?，未受伤害）/;
const VISITOR_CARE_FEED_NOTE = /（受伤时获访客照料(?:：精力\+\d+)?）/;

function positionOf(a: { x: number; y: number } | undefined | null) {
  return a ? `${a.x},${a.y}` : null;
}

function eventView(event: Event, model: string) {
  const before = event.experience?.before ?? null;
  const after = event.experience?.after ?? null;
  const outcome = typeof event.outcome === 'string' ? event.outcome : '未记录';
  const damage = eventHazardDamage(event);
  const place = event.effects?.hazard?.place ?? outcome.match(/（([^（）]+)的危险在消耗身体/)?.[1];
  const risk = damage && place ? hazardKind(place) : null;
  const cause = risk === 'pit' ? '踩塌覆叶陷坑'
    : risk === 'bog' ? '陷入泥沼'
      : risk === 'spores' ? '吸入毒菌孢子'
        : risk === 'thorn' ? '被荆棘划伤'
          : '受到环境伤害';
  const losses = damage ? [
    damage.healthLoss && `健康-${damage.healthLoss}`,
    damage.energyLoss && `精力-${damage.energyLoss}`,
    damage.extraHunger && `饥饿+${damage.extraHunger}`,
  ].filter(Boolean).join('，') : '';
  const injury = damage ? `${place ? place + ' · ' : ''}${cause}（${losses}）` : null;
  const structuredVisitor = event.effects?.visitor;
  const visitorStartle = structuredVisitor?.kind === 'startle'
    ? { energyLoss: Math.max(0, -structuredVisitor.energyDelta) }
    : observedVisitorStartle(outcome);
  const visitorCare = structuredVisitor?.kind === 'care-feed'
    ? { type: 'feed' as const, energyGain: Math.max(0, structuredVisitor.energyDelta) }
    : structuredVisitor?.kind === 'care-guide'
      ? { type: 'guide' as const, energyGain: Math.max(0, structuredVisitor.energyDelta) }
      : observedVisitorCare(outcome);
  const visitorFood = structuredVisitor?.kind === 'food'
    || structuredVisitor?.kind === 'care-feed'
    || collectedVisitorFood(outcome);
  const visitorQuiet = structuredVisitor
    ? structuredVisitor.kind === 'quiet'
    : quietNearVisitor(outcome);
  const visitorIntent = event.effects?.visitorIntent
    ?? (event.reason?.includes('访客回应：approach-visitor')
      ? 'approach-visitor'
      : event.reason?.includes('访客回应：keep-distance')
        ? 'keep-distance'
        : event.reason?.includes('访客回应：rest')
          ? 'rest'
          : null);
  const structuredEnv = event.effects?.environment;
  const lampShelter = structuredEnv?.kind === 'lamp-shelter'
    ? { energyGain: Math.max(0, structuredEnv.energyDelta), place: structuredEnv.place ?? '林间小屋' }
    : (outcome.includes('暖灯亮起的') ? { energyGain: 0, place: '林间小屋' } : null);
  const weatherDrain = structuredEnv?.kind === 'weather-drain'
    ? { energyLoss: Math.max(0, -structuredEnv.energyDelta), weather: structuredEnv.weather, daylight: structuredEnv.daylight }
    : null;
  const keepsake = event.effects?.keepsake ?? null;
  const exhaustion = event.effects?.exhaustion ?? null;
  const meal = event.effects?.meal;
  const collected = Boolean(meal || before && after && after.food > before.food);
  const collectedAmount = meal ? 1 : before && after ? Math.max(0, after.food - before.food) : 0;
  const actionType = event.action?.type ?? 'unknown';
  const source = event.cognition?.source ?? 'history';
  const actionLabel = source === 'clock' ? '林间时光' : (ACTION_LABELS[actionType] ?? '行动');
  let summary = outcome;
  if (meal) summary = outcome.replace(HAZARD_NOTE, '');
  else if (keepsake) {
    summary = `从${keepsake.fromPlace}衔回${keepsake.name}，放在${keepsake.dropPlace}旁`;
  } else if (lampShelter) {
    summary = `在暖灯亮起的${lampShelter.place}旁避风休息${lampShelter.energyGain > 0 ? `（额外精力+${lampShelter.energyGain}）` : ''}`;
  } else if (visitorCare?.type === 'feed') {
    summary = `受伤时获访客留果照料${visitorCare.energyGain > 0 ? `（精力+${visitorCare.energyGain}）` : ''}`;
  } else if (visitorCare?.type === 'guide') {
    summary = `${outcome.replace(VISITOR_GUIDE_NOTE, '').replace(HAZARD_NOTE, '')} · 顺着访客轻唤离开危险处${visitorCare.energyGain > 0 ? `（精力+${visitorCare.energyGain}）` : ''}`;
  } else if (visitorFood && visitorStartle) summary = `采到访客留下的食物 · 受访客惊动`;
  else if (visitorFood) summary = `采到访客留下的食物`;
  else if (collected && damage) summary = `采到 ${collectedAmount} 份食物`;
  else if (collected) summary = `采到 ${collectedAmount} 份食物 · ${outcome.replace(/^在[^，]*找到一份食物，?/, '').replace(/^，/, '') || '已入袋'}`;
  else if (damage) summary = outcome.replace(HAZARD_NOTE, '');
  else if (visitorStartle) summary = `${outcome.replace(VISITOR_STARTLE_NOTE, '')} · 受访客惊动（精力-${visitorStartle.energyLoss}）`;
  else if (visitorQuiet) summary = `${outcome.replace(VISITOR_QUIET_NOTE, '')} · 访客在旁安静停留`;
  const predator = event.effects?.predator ?? null;
  const frontierFauna = event.effects?.frontierFauna ?? null;
  const predatorInjury = predator
    ? `遭山猫扑咬（${[predator.healthLoss && `健康-${predator.healthLoss}`, predator.energyLoss && `精力-${predator.energyLoss}`].filter(Boolean).join('，')}）`
    : frontierFauna
      ? `遭${frontierFaunaLabel(frontierFauna.kind)}袭击（${[frontierFauna.healthLoss && `健康-${frontierFauna.healthLoss}`, frontierFauna.energyLoss && `精力-${frontierFauna.energyLoss}`].filter(Boolean).join('，')}）`
      : null;
  if (event.effects?.predatorMiss && !summary.includes('扑空')) summary += ' · 山猫扑空';
  if (injury) summary += ' · ' + injury;
  if (predatorInjury && !summary.includes('山猫扑') && !summary.includes('鳄鱼') && !summary.includes('野猪') && !summary.includes('灰狼') && !summary.includes('黑熊') && !summary.includes('黑豹') && !summary.includes('猛虎')) {
    summary += ' · ' + predatorInjury;
  }
  if (exhaustion && !summary.includes('透支')) {
    summary += ` · 精力透支（体力-${exhaustion.healthLoss}）`;
  }
  const finalInjury = predatorInjury ?? injury;
  const finalCause = predator
    ? '遭山猫扑咬'
    : frontierFauna
      ? `遭${frontierFaunaLabel(frontierFauna.kind)}袭击`
      : cause;
  const sourceLabel = source === 'ollama' ? (event.cognition?.model || model)
    : source === 'clock' ? '自然时钟'
      : source === 'fallback' ? '规则接管'
        : source === 'rule'
          ? (event.reason?.includes('静卧反刍') ? '夜间安眠' : event.reason?.includes('巡航') ? '沿目标巡航' : '规则行动')
          : '历史事件';
  return {
    tick: event.tick,
    actionType,
    actionLabel,
    summary: summary.replace(VISITOR_CARE_FEED_NOTE, ''),
    outcome,
    collected,
    collectedAmount, meal,
    damage: damage ?? null,
    ...(finalInjury ? { injury: finalInjury, cause: finalCause, ...(risk ? { risk } : {}) } : {}),
    ...(exhaustion ? { exhaustion } : {}),
    ...(predator ? { predator } : {}),
    ...(frontierFauna ? { frontierFauna } : {}),
    visitorFood,
    visitorCare: visitorCare ?? null,
    visitorStartle: visitorStartle ?? null,
    visitorQuiet,
    visitorIntent,
    lampShelter,
    weatherDrain,
    keepsake,
    source,
    sourceLabel,
    model: event.cognition?.model ?? (source === 'ollama' ? model : null),
    latencyMs: event.cognition?.latencyMs ?? null,
    error: event.cognition?.error ?? null,
    before: before ? { x: before.x, y: before.y, hunger: before.hunger, energy: before.energy, food: before.food, health: before.health ?? null } : null,
    after: after ? { x: after.x, y: after.y, hunger: after.hunger, energy: after.energy, food: after.food, health: after.health ?? null } : null,
    goalBefore: event.learning?.goalBeforeAction ? { x: event.learning.goalBeforeAction.x, y: event.learning.goalBeforeAction.y } : null,
    goalAfter: event.learning?.goalAfter ? { x: event.learning.goalAfter.x, y: event.learning.goalAfter.y } : null,
    goalEnd: event.learning?.goalEnd ?? null,
  };
}

function goalView(world: World, events: Event[], learning: ReturnType<Store['learning']>) {
  const active = learning.goal ?? null;
  const lastGoalEvent = [...events].reverse().find(event => event.learning?.goalBeforeAction);
  const goal = active ?? lastGoalEvent?.learning?.goalBeforeAction ?? null;
  const lastEnd = [...events].reverse().find(event => event.learning?.goalEnd)?.learning?.goalEnd ?? null;
  if (!goal) {
    return { active: false, status: 'none', label: '还没选点', placeName: null, position: null, selectedAt: null,
      distance: null, timeline: null, lastEnd };
  }
  const place = world.places.find(candidate => candidate.x === goal.x && candidate.y === goal.y) ?? null;
  const visitorFoodHere = visitorFoodAt(world, goal.x, goal.y) > 0;
  const position = `${goal.x},${goal.y}`;
  const distance = Math.abs(world.agent.x - goal.x) + Math.abs(world.agent.y - goal.y);
  const selectedAt = goal.selectedAt ?? null;
  const timelineEvents = selectedAt === null ? [] : events.filter(event => event.tick >= selectedAt);
  const arrivedAt = timelineEvents.find(event => positionOf(event.experience?.after) === position && positionOf(event.experience?.before) !== position)?.tick ?? null;
  const collectedAt = timelineEvents.find(event => positionOf(event.experience?.after) === position
    && (event.effects?.meal || event.experience && event.experience.after.food > event.experience.before.food))?.tick ?? null;
  const ateAt = timelineEvents.find(event => event.action?.type === 'eat' && positionOf(event.experience?.after) === position)?.tick ?? null;
  const status = active
    ? distance > 0 ? 'traveling' : ((place && place.food > 0) || visitorFoodHere ? 'arrived' : 'depleted')
    : lastEnd === 'explored' ? 'completed' : 'ended';
  return {
    active: Boolean(active), status,
    label: `前往${place?.name ?? (visitorFoodHere ? '访客留下的果子' : '食物点')}觅食`,
    placeName: place?.name ?? (visitorFoodHere ? '访客留下的果子' : null), position, selectedAt, distance,
    purpose: goal.purpose ?? null,
    timeline: { selectedAt, arrivedAt, collectedAt, ateAt, lastEnd },
    lastEnd,
  };
}

export type ControllerStreamEventType = 'snapshot' | 'thinking' | 'tick' | 'visitor' | 'environment' | 'control' | 'error';
export type ControllerStreamEvent = { type: ControllerStreamEventType; snapshot: ReturnType<WorldController['snapshot']> };

// 思考期间排队的外部输入：访客动作或环境调整，本步结束后按顺序写回。
type QueuedWorldInput = VisitorActionInput | { type: 'environment'; patch: EnvironmentPatch };
function applyQueued(world: World, input: QueuedWorldInput, clock?: Partial<WorldClockSettings>): World {
  return input.type === 'environment' ? applyEnvironmentPatch(world, input.patch, clock) : applyVisitorAction(world, input);
}

function isTransientModelError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'LengthTruncatedError') return true;
  return /超时|timeout|不完整|length|HTTP 5\d\d|ECONNRESET|fetch failed|网络|temporarily/i.test(msg);
}

export type GameOverCauseKey = 'predator' | 'hazard' | 'exhaustion' | 'cold' | 'starvation' | 'unknown';
export type GameOverView = {
  dead: true;
  survivedTicks: number;
  cause: string;
  causeKey: GameOverCauseKey;
  fatalOutcome: string;
  finalPosition: { x: number; y: number };
  finalPlace: string | null;
  stats: {
    visitedCells: number;
    collectedFood: number;
    mealsEaten: number;
    rests: number;
    predatorPounces: number;
    hazardHits: number;
    exhaustionTicks: number;
    finalHunger: number;
    finalEnergy: number;
    finalFood: number;
  };
};

function buildGameOverView(world: World, events: Event[], store: Store, lastHit?: PulseInjury): GameOverView | null {
  if (!world.dead) return null;
  const fatalEvent = events.at(-1);
  const fatalPulse = lastHit?.fatal && lastHit.tick === world.tick;
  const outcome = fatalPulse ? lastHit.outcome : typeof fatalEvent?.outcome === 'string' && fatalEvent.outcome.trim()
    ? fatalEvent.outcome.trim()
    : '这一生在林间画上了句号。';
  const placeHere = resolvePlaceAt(world, world.agent.x, world.agent.y)?.name ?? null;
  let causeKey: GameOverCauseKey = 'unknown';
  let cause = '健康耗尽，倒在林间草地上';
  const hazardDamage = fatalEvent ? eventHazardDamage(fatalEvent) : null;
  if (fatalPulse) {
    causeKey = 'predator';
    cause = '遭山猫连招扑咬，伤重倒在林间';
  } else if (fatalEvent?.effects?.predator) {
    causeKey = 'predator';
    cause = '遭山猫扑咬，伤重倒在林间';
  } else if (fatalEvent?.effects?.frontierFauna) {
    causeKey = 'predator';
    cause = `遭${frontierFaunaLabel(fatalEvent.effects.frontierFauna.kind)}袭击，伤重倒下`;
  } else if (world.predators?.[0]?.mode === 'pounce') {
    causeKey = 'predator';
    cause = '遭山猫连招扑咬，伤重倒在林间';
  } else if ((fatalEvent?.effects?.hazard?.healthLoss ?? 0) > 0 || (hazardDamage?.healthLoss ?? 0) > 0) {
    const hazardPlace = fatalEvent?.effects?.hazard?.place ?? placeHere;
    causeKey = 'hazard';
    cause = hazardPlace ? `在${hazardPlace}受险地重创，伤势过重` : '受险地重创，伤势过重';
  } else if ((fatalEvent?.effects?.exhaustion?.healthLoss ?? 0) > 0) {
    causeKey = 'exhaustion';
    cause = '精力耗尽仍强行奔波，透支倒下';
  } else if (fatalEvent?.effects?.environment?.kind === 'weather-drain' && /寒雪|严寒|冻/.test(outcome)) {
    causeKey = 'cold';
    cause = '寒雪夜露宿失温，体力耗尽';
  } else if (world.agent.hunger >= STARVATION_WARN_AT) {
    causeKey = 'starvation';
    cause = '极度饥饿，最终耗尽体力';
  }
  const life = store.lifetimeStats();
  return {
    dead: true,
    survivedTicks: world.tick,
    cause,
    causeKey,
    fatalOutcome: outcome,
    finalPosition: { x: world.agent.x, y: world.agent.y },
    finalPlace: placeHere,
    stats: {
      visitedCells: Object.keys(world.visits).length,
      collectedFood: life.collectedFood,
      mealsEaten: life.mealsEaten,
      rests: life.rests,
      predatorPounces: life.predatorPounces,
      hazardHits: life.hazardHits,
      exhaustionTicks: life.exhaustionTicks,
      finalHunger: world.agent.hunger,
      finalEnergy: world.agent.energy,
      finalFood: world.agent.food,
    },
  };
}

// V4.0 独立连续世界历法时钟默认刷新节拍（1000ms 真实秒表心跳，纯内存/状态推进，零伪造日记事件）。
export const DEFAULT_WORLD_CLOCK_INTERVAL_MS = 1_000;

export class WorldController {
  private running = false;
  private busy = false;
  private sleepMode: SleepMode = 'none';
  private lastClockWallMs = 0;
  private lastActionWallMs = 0;
  private error: string | null = null;
  private consecutiveErrors = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private predatorTimer?: ReturnType<typeof setTimeout>;
  private ambientPatrolTimer?: ReturnType<typeof setTimeout>;
  private worldClockTimer?: ReturnType<typeof setTimeout>;
  private readonly worldClockIntervalMs: number;
  private predatorPulseSeq = 0;
  private predatorPulseEffect: { seq: number; tick: number; predator?: { kind: 'pounce'; energyLoss: number; healthLoss: number }; outcome?: string } | null = null;
  private predatorPulsesThisTick = 0;
  private predatorPulseTick = -1;
  private inference?: AbortController;
  private pending?: Promise<void>;
  private reflection?: Promise<void>;
  private pendingReflection: (() => Promise<void>) | null = null;
  private reflectionAbort?: AbortController;
  private onlineRsi?: Promise<void>;
  private onlineRsiAbort?: AbortController;
  private readonly onlineRsiEnabled: boolean;
  private readonly onlineRsiRunner: typeof runNocturnalOnlineRsi;
  private lastOnlineRsiDay = -1;
  private lastOnlineRsiTick = -1;
  private onlineRsiView: OnlineRsiView;
  private restarting?: Promise<ReturnType<WorldController['snapshot']>>;
  private queuedVisitorActions: QueuedWorldInput[] = [];
  private listeners = new Set<(event: ControllerStreamEvent) => void>();
  private terrainCacheKey = '';
  private terrainCacheValue: ReturnType<typeof terrainFromPlaces> | null = null;
  private eventViewCache = new Map<string, ReturnType<typeof eventView>>();
  private store: Store;
  private settings: Settings;
  private agent: SylvaAgent;
  private brain: Brain;
  private experience?: ExperienceStore;
  private thinking?: ThinkingStore;
  private metaMind?: MetaBeliefStore;
  private calibration?: CalibrationStore;
  private motivation?: MotivationStore;
  private readonly scene?: 'riverside' | 'expedition';
  constructor(
    store: Store,
    settings: Settings,
    brain: Brain,
    experience?: ExperienceStore,
    thinking?: ThinkingStore,
    calibration?: CalibrationStore,
    motivation?: MotivationStore,
    scene?: 'riverside' | 'expedition',
    metaMind?: MetaBeliefStore,
    options?: {
      agent?: SylvaAgent;
      worldClockIntervalMs?: number;
      onlineRsi?: boolean;
      onlineRsiRunner?: typeof runNocturnalOnlineRsi;
    },
  ) {
    this.store = store; this.settings = settings; this.brain = brain; this.experience = experience; this.thinking = thinking; this.calibration = calibration; this.motivation = motivation; this.metaMind = metaMind;
    this.agent = options?.agent ?? new DefaultSylvaAgent({
      id: `sylva:${store.saveId()}`,
      settings,
      brain,
      experience,
      thinking,
      metaMind,
      calibration,
      motivation,
    });
    let world = store.initialize(initialWorld(settings.initialWorld));
    const clockActive = Boolean(scene || world.worldTimeMinutes !== undefined || world.environment || options?.worldClockIntervalMs !== undefined);
    this.worldClockIntervalMs = options?.worldClockIntervalMs !== undefined
      ? Math.max(0, Math.floor(options.worldClockIntervalMs))
      : (clockActive ? DEFAULT_WORLD_CLOCK_INTERVAL_MS : 0);
    const envOnlineRsi = process.env.DEER_LIVE_ONLINE_RSI;
    this.onlineRsiEnabled = options?.onlineRsi !== undefined
      ? Boolean(options.onlineRsi && metaMind)
      : envOnlineRsi === '0'
        ? false
        : envOnlineRsi === '1'
          ? Boolean(metaMind)
          : Boolean(metaMind && settings.thinking.enabled && settings.thinking.metaPath.trim() && this.worldClockIntervalMs > 0);
    this.onlineRsiRunner = options?.onlineRsiRunner ?? runNocturnalOnlineRsi;
    this.onlineRsiView = createIdleOnlineRsiView(this.onlineRsiEnabled, metaMind?.generation() ?? 0);
    if (scene || world.worldTimeMinutes !== undefined) {
      const initialized = ensureWorldClock(world, settings.clock, { syncEnvironment: Boolean(scene && !world.environment) });
      if (initialized.worldTimeMinutes !== world.worldTimeMinutes || initialized.environment !== world.environment) {
        store.saveWorld(initialized);
        world = initialized;
      }
    }
    const clock = store.pulseClock(world.tick);
    this.predatorPulseSeq = clock.seq;
    this.predatorPulseTick = world.tick;
    this.predatorPulsesThisTick = clock.count;
    // A fatal hit may have no next action to retry a pending JSON write.
    try { this.flushExperience(); }
    catch { this.error = '已保存世界，经验待补写，请检查经验文件是否可写'; }
    this.scene = scene;
  }
  snapshot() {
    const world = withWildlife(this.store.load()!, this.settings.life);
    if (this.settings.life.maxCarryFood === 0) world.agent.food = 0;
    const events = this.store.recentEvents(50);
    const learning = this.store.learning(world);
    const model = this.brain.model || this.settings.model.name;
    const hazards = this.store.knownHazardObservations();
    const perception = perceive(world, this.settings.life, { clock: this.settings.clock });
    let effectiveWorld = world;
    if (this.queuedVisitorActions.length && !world.dead) {
      let preview = world;
      for (const action of this.queuedVisitorActions) preview = applyQueued(preview, action, this.settings.clock);
      effectiveWorld = preview;
    }
    const effectiveVisitor = effectiveWorld.visitor;
    const effectiveOffers = visitorOffersOf(effectiveWorld);
    const relationshipView = this.store.visitorEncounters({ recentLimit: 6 });
    const meetingSpot = emergentMeetingSpot(effectiveWorld);
    const keepsakes = keepsakesOf(effectiveWorld);
    const visitorView = {
      present: Boolean(effectiveVisitor?.present),
      x: effectiveVisitor?.x ?? null,
      y: effectiveVisitor?.y ?? null,
      posture: effectiveVisitor?.posture ?? null,
      offeredFood: effectiveVisitor ? visitorFoodAt(effectiveWorld, effectiveVisitor.x, effectiveVisitor.y) : 0,
      offers: effectiveOffers,
      maxSpots: MAX_VISITOR_OFFER_SPOTS,
      maxPerSpot: MAX_VISITOR_OFFERED_FOOD,
      updatedAtTick: effectiveVisitor?.updatedAtTick ?? null,
      pending: this.queuedVisitorActions.some(action => action.type !== 'environment'),
      meetingSpot,
      keepsakes,
      maxKeepsakes: MAX_KEEPSAKES,
    };
    const terrainKey = `${effectiveWorld.width}x${effectiveWorld.height}|${effectiveWorld.places.map(p => `${p.x},${p.y}:${p.name}`).join(';')}`;
    if (terrainKey !== this.terrainCacheKey || !this.terrainCacheValue) {
      this.terrainCacheKey = terrainKey;
      this.terrainCacheValue = terrainFromPlaces(effectiveWorld);
    }
    const eventViews = events.map(event => {
      const cacheKey = `${event.tick}|${model}|${event.outcome ?? ''}`;
      let cached = this.eventViewCache.get(cacheKey);
      if (!cached) {
        cached = eventView(event, model);
        if (this.eventViewCache.size > 128) this.eventViewCache.clear();
        this.eventViewCache.set(cacheKey, cached);
      }
      return cached;
    });
    // Keep the action stream one-to-one with world ticks for movement and learning.
    const hits = this.store.recentPulseInjuries();
    const journalViews = [
      ...eventViews.slice(-25).map(({tick, actionLabel, summary, injury}) => ({tick, actionLabel, summary, injury, seq: 0})),
      ...hits.map(({tick, seq, outcome, x, y}) => ({
        tick, seq, actionLabel: '遭遇山猫', summary: `在 (${x}, ${y}) ${outcome}`, injury: outcome,
      })),
    ].sort((a, b) => a.tick - b.tick || a.seq - b.seq).slice(-25);
    const expSummary = this.experience
      ? (() => {
        const hasFastApi = typeof this.experience.factCount === 'function';
        const recent = hasFastApi ? this.experience.recentFacts(6) : this.experience.facts().slice(-6);
        return {
          enabled: this.settings.memory.experience.enabled,
          facts: hasFastApi ? this.experience.factCount() : this.experience.facts().length,
          patterns: hasFastApi ? this.experience.patternCount() : this.experience.patterns().length,
          recent: recent.map(fact => ({ tick: fact.tick, action: fact.action, outcome: fact.effect.outcome })),
        };
      })()
      : undefined;
    const beliefs = this.thinking?.beliefs('active') ?? [];
    const metaBeliefs = this.metaMind?.beliefs('active') ?? [];
    const records = this.calibration?.records() ?? [];
    const desires = this.motivation?.desires('active', undefined, this.settings.life.maxCarryFood > 0) ?? [];
    const byStatus = records.reduce<Record<string, number>>((acc, record) => { acc[record.status] = (acc[record.status] ?? 0) + 1; return acc; }, {});
    const env = environmentOf(effectiveWorld, this.settings.clock);
    const clockSnap = worldClockOf(effectiveWorld, this.settings.clock);
    const activeTimeScale = this.sleepMode === 'sanctuary'
      ? this.settings.clock.sleepTimeMultiplier
      : this.sleepMode === 'light'
        ? Math.min(this.settings.clock.sleepTimeMultiplier, LIGHT_SLEEP_TIME_MULTIPLIER)
        : 1;
    const clockView = {
      ...clockSnap,
      sleeping: this.sleepMode !== 'none',
      sleepMode: this.sleepMode,
      timeScale: activeTimeScale,
      realSecondsPerGameDay: this.settings.clock.realSecondsPerGameDay,
    };
    const territory = this.store.territory(world, hazards);
    const growthView = growthProgressOf(effectiveWorld, this.settings.clock);
    const annualView = effectiveWorld.worldTimeMinutes !== undefined
      ? (() => {
          const year = clockSnap.year;
          const ageStage = growthView.stage === 'stag' ? 'adult' as const : growthView.stage;
          const ageLabel = growthView.stageLabel;
          const yearProgress = Math.round(((clockSnap.dayOfYear - 1) / Math.max(1, clockSnap.daysPerYear)) * 1000) / 1000;
          return {
            year,
            yearProgress,
            ageStage,
            ageLabel,
            summary: `第 ${year} 年 · ${ageLabel}（${clockSnap.seasonLabel}·${clockSnap.solarTerm}）`,
          };
        })()
      : describeAnnualCycle(effectiveWorld.tick);
    const timeRhythmView = effectiveWorld.worldTimeMinutes !== undefined
      ? (() => {
          const sensory = describeSensoryEnvironment(clockSnap, env.weather, shelterKindAt(effectiveWorld, effectiveWorld.agent.x, effectiveWorld.agent.y));
          return {
            dayNumber: clockSnap.dayOfYear,
            stepInDay: Math.floor(clockSnap.hourOfDay),
            phase: clockSnap.phase,
            phaseLabel: clockSnap.phaseLabel,
            approachingNight: clockSnap.approachingNight,
            ticksUntilDusk: null,
            ticksUntilNight: null,
            ticksUntilDawn: null,
            cue: `${sensory.light}；${sensory.trend}`,
          };
        })()
      : describeTimeRhythm(effectiveWorld.tick, env);
    const currentEcoTick = ecoTickOf(effectiveWorld);
    return {
      world,
      events,
      eventViews,
      journalViews,
      ...(this.scene ? { scene: this.scene } : {}),
      growthStage: growthView.stage,
      growthView,
      onlineRsiView: structuredClone({
        ...this.onlineRsiView,
        generation: this.metaMind?.generation() ?? this.onlineRsiView.generation,
      }),
      goalView: goalView(world, events, learning),
      perception: { lynx: lynxSenses(world,this.settings.life) ?? {}, visionRadius: this.settings.life.visionRadius, cells: perception.nearby, ...(perception.wildlife ? { wildlife: perception.wildlife } : {}) },
      hazards: [...hazards].map(([position, damage]) => ({ position, ...damage })),
      environmentView: env,
      clockView,
      timeRhythmView,
      annualView,
      territoryView: {
        inVerifiedSafe: territory.inVerifiedSafe,
        nearPredatorHotspot: territory.nearPredatorHotspot,
        verifiedSafe: territory.verifiedSafe,
        predatorHotspots: territory.predatorHotspots,
      },
      terrainView: this.terrainCacheValue,
      passageView: channel(effectiveWorld),
      ...(effectiveWorld.frontier || effectiveWorld.width >= 36 ? {
        frontierView: {
          enabled: true,
          seed: effectiveWorld.frontier?.seed ?? 2038,
          bounds: worldBoundsOf(effectiveWorld),
          regions: FRONTIER_REGIONS,
          currentRegion: frontierRegionAt(effectiveWorld, effectiveWorld.agent.x, effectiveWorld.agent.y),
          harvested: effectiveWorld.frontier?.harvested ?? {},
          nearbyEncounters: buildFrontierEncounterViews(effectiveWorld, effectiveWorld.agent.x, effectiveWorld.agent.y, 2),
          nearbyRefuges: buildFrontierRefugeViews(effectiveWorld, effectiveWorld.agent.x, effectiveWorld.agent.y, 2),
          concealedRefuge: isConcealedInRefugeAt(effectiveWorld, effectiveWorld.agent.x, effectiveWorld.agent.y),
          squirrels: effectiveWorld.squirrels ?? [],
        },
      } : {}),
      ecologyView: {
        season: env.season,
        regrowMultiplier: SEASON_REGROW_MULTIPLIER[env.season],
        places: effectiveWorld.places.map(place => ({
          x: place.x,
          y: place.y,
          name: place.name,
          food: place.food,
          capacity: place.capacity,
          ...plantView(place, currentEcoTick, env.season),
          effectiveRegrowCadence: effectiveRegrowCadence(place, this.settings.life, env.season),
          recoveringUntilTick: place.restUntilTick ?? null,
        })),
        familiarNests: familiarNestsOf(effectiveWorld),
        familiarTrails: familiarTrailsOf(effectiveWorld),
      },
      visitorView,
      relationshipView,
      meetingSpot,
      keepsakes,
      memories: this.store.recall(world, this.settings.memory.maxRecall, this.settings.life.hungryAt),
      learning,
      life: { steps: world.tick, lastEventTick: events.at(-1)?.tick ?? null },
      gameOverView: buildGameOverView(world, events, this.store, hits.at(-1)),
      ...(expSummary ? { experience: expSummary } : {}),
      ...(this.thinking || metaBeliefs.length ? {
        thinking: {
          enabled: this.settings.thinking.enabled,
          active: beliefs.map(belief => ({ statement: belief.statement, confidence: belief.confidence, scope: belief.scope ?? 'episodic' })),
          ...(metaBeliefs.length ? {
            metaGeneration: this.metaMind!.generation(),
            metaActive: metaBeliefs.map(belief => ({
              id: belief.id,
              statement: belief.statement,
              confidence: belief.confidence,
              triggers: belief.triggers,
              category: belief.category ?? 'survival_balance',
              ...(belief.sourceCases?.length ? { sourceCases: belief.sourceCases } : {}),
              ...(belief.lifesaveStats ? { lifesaveStats: belief.lifesaveStats } : {}),
            })),
          } : {}),
        },
      } : {}),
      ...(this.calibration ? { calibration: { enabled: this.settings.calibration.enabled, total: records.length, byStatus,
        recent: records.slice(-6).map(record => ({ statement: record.statement, status: record.status, sinceTick: record.sinceTick })) } } : {}),
      ...(this.motivation ? { motivation: { enabled: this.settings.motivation.enabled,
        active: desires.map(desire => ({ statement: desire.statement, priority: desire.priority, progress: desire.progress })) } } : {}),
      predatorPulse: this.predatorPulseEffect,
      sylva: this.agent.snapshot(),
      simulation: { running: this.running, busy: this.busy, reflecting: Boolean(this.reflection), error: this.error, model, strict: this.settings.run.strict },
      thresholds: { hungryAt: this.settings.life.hungryAt, tiredAt: this.settings.life.tiredAt },
    };
  }
  subscribe(listener: (event: ControllerStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private emit(type: ControllerStreamEventType, prebuilt?: ReturnType<WorldController['snapshot']>) {
    if (!this.listeners.size) return;
    const payload: ControllerStreamEvent = { type, snapshot: prebuilt ?? this.snapshot() };
    for (const listener of this.listeners) {
      try { listener(payload); } catch { /* 单个订阅端异常不影响内核运行 */ }
    }
  }
  private applyExternal(input: QueuedWorldInput, eventType: ControllerStreamEventType) {
    const world = this.store.load()!;
    if (this.busy) {
      // 校验参数合法性（不落盘），待本步思考结束后立即顺序写入，避免连续运行时按钮长期不可点。
      let preview = world;
      for (const queued of this.queuedVisitorActions) preview = applyQueued(preview, queued, this.settings.clock);
      applyQueued(preview, input, this.settings.clock);
      this.queuedVisitorActions.push(input);
      if (this.queuedVisitorActions.length > 16) this.queuedVisitorActions.shift();
    } else {
      this.store.saveWorld(applyQueued(world, input, this.settings.clock));
    }
    if (this.sleepMode !== 'none') {
      this.sleepMode = 'none';
      this.wakeCycleFromSleep();
    }
    const snap = this.snapshot();
    this.emit(eventType, snap);
    return snap;
  }
  actAsVisitor(input: VisitorActionInput) {
    return this.applyExternal(input, input.type === 'toggle-lamp' || input.type === 'set-lamp' ? 'environment' : 'visitor');
  }
  setEnvironment(patch: EnvironmentPatch) {
    return this.applyExternal({ type: 'environment', patch: { ...patch } }, 'environment');
  }
  step() {
    if (this.restarting) throw new Error('正在开启新的林间生活，请稍候');
    if (this.store.load()?.dead) throw new Error('这一生已经结束，请点击「重新开始」开启新的林间生活');
    if (this.busy || this.running) throw new Error('小鹿正在行动，请先暂停并等待当前行动结束');
    return this.perform().finally(() => {
      if (!this.running && this.pendingReflection) void this.drainReflection();
    });
  }
  start() {
    if (this.restarting) throw new Error('正在开启新的林间生活，请稍候');
    if (this.store.load()?.dead) throw new Error('这一生已经结束，请点击「重新开始」开启新的林间生活');
    if (this.running) return;
    if (this.busy) throw new Error('请等待当前行动结束');
    this.running = true;
    this.sleepMode = 'none';
    this.lastClockWallMs = Date.now();
    this.lastActionWallMs = Date.now();
    this.consecutiveErrors = 0;
    this.error = null;
    this.emit('control');
    this.schedulePredatorPulse();
    this.scheduleAmbientPatrol();
    this.scheduleWorldClock();
    void this.cycle();
  }
  pause() {
    this.running = false;
    this.sleepMode = 'none';
    this.consecutiveErrors = 0;
    if (this.timer) clearTimeout(this.timer);
    if (this.predatorTimer) clearTimeout(this.predatorTimer);
    if (this.ambientPatrolTimer) clearTimeout(this.ambientPatrolTimer);
    if (this.worldClockTimer) clearTimeout(this.worldClockTimer);
    this.inference?.abort();
    this.onlineRsiAbort?.abort();
    this.emit('control');
  }
  private triggerOnlineRsi(trigger: OnlineRsiTrigger, world: World) {
    if (!this.onlineRsiEnabled || !this.metaMind || this.onlineRsi) return;
    const clk = worldClockOf(world, this.settings.clock);
    const dayKey = clk.year * 1000 + clk.dayOfYear;
    if (trigger === 'sleep') {
      if (dayKey === this.lastOnlineRsiDay || world.tick <= this.lastOnlineRsiTick + 4) return;
      this.lastOnlineRsiDay = dayKey;
    } else if (trigger === 'death') {
      if (world.tick <= this.lastOnlineRsiTick) return;
    }
    this.lastOnlineRsiTick = world.tick;
    const abort = new AbortController();
    this.onlineRsiAbort = abort;
    const currentGen = this.metaMind.generation();
    this.onlineRsiView = {
      ...this.onlineRsiView,
      enabled: true,
      running: true,
      status: 'running',
      trigger,
      generation: currentGen,
      summary: trigger === 'sleep'
        ? '夜间梦境巩固中（复盘今日痛点与考卡门禁检验）…'
        : '终局复盘巩固中（提炼本生教训并检验法典门禁）…',
    };
    this.emit('snapshot');
    const events = this.store.recentEvents(200);
    const pulses = this.store.recentPulseInjuries(20);
    const metaMind = this.metaMind;
    const tracked = (async () => {
      try {
        const result = await this.onlineRsiRunner({
          trigger,
          world: structuredClone(world),
          events,
          pulses,
          settings: this.settings,
          metaMind,
          metaPath: this.settings.thinking.metaPath,
          signal: abort.signal,
        });
        this.onlineRsiView = result;
        if (result.status === 'promoted' || result.status === 'rejected') {
          console.log(`[夜间RSI] ${result.summary}`);
        }
      } catch (err) {
        if (!abort.signal.aborted) {
          const msg = err instanceof Error ? err.message : String(err);
          console.log(`[夜间RSI] 巩固跳过：${msg}`);
          this.onlineRsiView = {
            ...this.onlineRsiView,
            running: false,
            status: 'error',
            generation: metaMind.generation(),
            summary: `夜间巩固暂未完成（${msg.slice(0, 60)}），保留原法典`,
            updatedAt: new Date().toISOString(),
          };
        } else {
          this.onlineRsiView = {
            ...this.onlineRsiView,
            running: false,
            generation: metaMind.generation(),
          };
        }
      }
    })().finally(() => {
      if (this.onlineRsi === tracked) this.onlineRsi = undefined;
      if (this.onlineRsiAbort === abort) this.onlineRsiAbort = undefined;
      this.emit('snapshot');
    });
    this.onlineRsi = tracked;
  }
  private sleepWakeHunger(): number {
    return Math.max(this.settings.life.hungryAt + 12, 72);
  }
  // 判定黄昏/夜间（或午后日斜 16:00+ 且精力已充沛 ≥80）自主休息后的双档安眠模式：
  // - sanctuary（6×）：身处小屋或天然藏身所/安全区，深度反刍减饿养伤且隔绝捕食者；
  // - light（3×）：身处无险地且四周零捕食者异动的林间草窝，避免午后提前归巢后满精力原地反复空刷 LLM。
  private resolveSleepMode(world: World): SleepMode {
    if (!this.running || world.dead || this.worldClockIntervalMs <= 0) return 'none';
    if (!world.environment || world.environment.manualOverride) return 'none';
    const env = environmentOf(world, this.settings.clock);
    const clk = worldClockOf(world, this.settings.clock);
    if (env.daylight === 'day') {
      if (!clk.approachingNight || world.agent.energy < 80) return 'none';
    }
    if (world.places.some(p => p.x === world.agent.x && p.y === world.agent.y && p.hazard)) return 'none';
    if (world.agent.hunger >= this.sleepWakeHunger()) return 'none';
    if (world.visitor?.present) return 'none';
    const withWild = withWildlife(world, this.settings.life);
    if (isUrgentWildlifeThreat(withWild, this.settings.life) || isFrontierFaunaThreat(withWild, this.settings.life).urgent) return 'none';
    if (isSanctuaryAt(world, world.agent.x, world.agent.y)) return 'sanctuary';
    if (lynxSenses(withWild, this.settings.life) !== null) return 'none';
    return 'light';
  }
  private scheduleAmbientPatrol() {
    if (this.ambientPatrolTimer) clearTimeout(this.ambientPatrolTimer);
    if (!this.running || this.worldClockIntervalMs <= 0 || this.settings.life.predators === 0) return;
    this.ambientPatrolTimer = setTimeout(() => {
      try { this.runAmbientPatrol(); }
      catch (err) {
        this.error = err instanceof Error ? err.message : String(err);
        this.pause();
      }
    }, 2_600);
  }
  private runAmbientPatrol() {
    if (!this.running || this.worldClockIntervalMs <= 0 || this.settings.life.predators === 0) return;
    const raw = this.store.load();
    if (!raw || raw.dead) return;
    const world = withWildlife(raw, this.settings.life);
    const res = advancePredatorAmbientPatrol(world, this.settings.life);
    if (res.changed) {
      this.store.saveWorld(res.world);
      if (
        (this.sleepMode === 'light' && lynxSenses(res.world, this.settings.life) !== null)
        || (this.sleepMode !== 'none' && isUrgentWildlifeThreat(res.world, this.settings.life))
      ) {
        this.sleepMode = 'none';
        this.wakeCycleFromSleep();
      }
      this.emit('environment');
    }
    if (this.running) this.scheduleAmbientPatrol();
  }
  private wakeCycleFromSleep() {
    if (!this.running || this.busy) return;
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.cycle(), 50);
  }
  private scheduleWorldClock() {
    if (this.worldClockTimer) clearTimeout(this.worldClockTimer);
    if (!this.running || this.worldClockIntervalMs <= 0) return;
    this.worldClockTimer = setTimeout(() => {
      try { this.runWorldClockTick(); }
      catch (err) {
        this.error = err instanceof Error ? err.message : String(err);
        this.pause();
      }
    }, this.worldClockIntervalMs);
  }
  private runWorldClockTick() {
    if (!this.running) return;
    const raw = this.store.load();
    if (!raw || raw.dead) {
      this.running = false;
      this.sleepMode = 'none';
      if (this.timer) clearTimeout(this.timer);
      if (this.predatorTimer) clearTimeout(this.predatorTimer);
      if (this.ambientPatrolTimer) clearTimeout(this.ambientPatrolTimer);
      if (this.worldClockTimer) clearTimeout(this.worldClockTimer);
      return;
    }
    const now = Date.now();
    const elapsedSec = this.lastClockWallMs > 0
      ? Math.max(0.05, Math.min(30, (now - this.lastClockWallMs) / 1000))
      : this.worldClockIntervalMs / 1000;
    this.lastClockWallMs = now;

    if (this.sleepMode !== 'none') {
      const nextMode = this.resolveSleepMode(raw);
      if (nextMode === 'none') {
        this.sleepMode = 'none';
        this.wakeCycleFromSleep();
      } else {
        this.sleepMode = nextMode;
      }
    }

    const timeScale = this.sleepMode === 'sanctuary'
      ? this.settings.clock.sleepTimeMultiplier
      : this.sleepMode === 'light'
        ? Math.min(this.settings.clock.sleepTimeMultiplier, LIGHT_SLEEP_TIME_MULTIPLIER)
        : 1;
    const deltaGameMinutes = (elapsedSec / this.settings.clock.realSecondsPerGameDay) * MINUTES_PER_DAY * timeScale;
    const idleMs = this.lastActionWallMs > 0 ? now - this.lastActionWallMs : 0;
    const res = advanceWorldTime(raw, deltaGameMinutes, this.settings.life, this.settings.clock, {
      sleepMode: this.sleepMode,
      applyIdleMetabolism: this.sleepMode === 'none' && idleMs >= 12_000,
    });
    this.store.saveWorld(res.world);

    if (this.sleepMode !== 'none' && (res.wokeAtDawn || res.world.agent.hunger >= this.sleepWakeHunger() || this.resolveSleepMode(res.world) === 'none')) {
      this.sleepMode = 'none';
      this.wakeCycleFromSleep();
    }

    this.emit('environment');
    if (this.running) this.scheduleWorldClock();
  }
  private schedulePredatorPulse() {
    if (this.predatorTimer) clearTimeout(this.predatorTimer);
    if (!this.running || this.settings.life.predators === 0) return;
    this.predatorTimer = setTimeout(() => {
      try { this.runPredatorPulse(); }
      catch (err) {
        this.error = err instanceof Error ? err.message : String(err);
        this.pause();
      }
    }, 1400);
  }
  private flushExperience() {
    const experience = this.experience;
    if (!experience || !this.settings.memory.experience.enabled) return;
    const path = resolve(this.settings.memory.experience.path);
    this.store.flushPendingExperience(path, pending => experience.persistPending(path, pending));
  }
  private runPredatorPulse() {
    if (!this.running || this.settings.life.predators === 0) return;
    const raw = this.store.load();
    if (!raw || raw.dead) {
      this.running = false;
      if (this.timer) clearTimeout(this.timer);
      return;
    }
    const world = withWildlife(raw, this.settings.life);
    if (world.tick !== this.predatorPulseTick) {
      this.predatorPulseTick = world.tick;
      this.predatorPulsesThisTick = 0;
    }
    if (this.predatorPulsesThisTick < MAX_PULSES_PER_TICK) {
      const lynxRes = advancePredatorPulse(world, this.settings.life);
      const res = lynxRes.changed
        ? lynxRes
        : (world.frontier || world.width >= 36)
          ? advanceFrontierFaunaPulse(world, this.settings.life)
          : lynxRes;
      if (res.changed) {
        const seq = this.predatorPulseSeq + 1;
        const injury: PulseInjury | undefined = res.hit ? {
          seq, tick: world.tick, x: world.agent.x, y: world.agent.y,
          energyLoss: res.hit.energyLoss, healthLoss: res.hit.healthLoss,
          fatal: Boolean(res.world.dead), outcome: res.outcome ?? '遭林间猛兽扑咬',
        } : undefined;
        const experience = injury && this.experience && this.settings.memory.experience.enabled ? {
          path: resolve(this.settings.memory.experience.path),
          fact: createExperienceFact(pulseFactInput(world, injury, this.settings.life)),
        } : undefined;
        this.store.saveWorld(res.world, { seq, injury, experience });
        this.predatorPulsesThisTick += 1;
        this.predatorPulseSeq = seq;
        this.predatorPulseEffect = {
          seq: this.predatorPulseSeq,
          tick: res.world.tick,
          ...(res.hit ? { predator: res.hit } : {}),
          ...(res.outcome ? { outcome: res.outcome } : {}),
        };
        if (res.world.dead) {
          this.running = false;
          this.sleepMode = 'none';
          if (this.timer) clearTimeout(this.timer);
          if (this.predatorTimer) clearTimeout(this.predatorTimer);
          if (this.ambientPatrolTimer) clearTimeout(this.ambientPatrolTimer);
          if (this.worldClockTimer) clearTimeout(this.worldClockTimer);
          this.inference?.abort();
          this.triggerOnlineRsi('death', res.world);
        } else if (
          (this.sleepMode !== 'none' && (isUrgentWildlifeThreat(res.world, this.settings.life) || isFrontierFaunaThreat(res.world, this.settings.life).urgent))
          || (this.sleepMode === 'light' && lynxSenses(res.world, this.settings.life) !== null)
        ) {
          this.sleepMode = 'none';
          this.wakeCycleFromSleep();
        }
        if (experience) {
          try { this.flushExperience(); }
          catch {
            this.error = '扑咬和伤情已保存，经验待补写，请检查经验文件是否可写';
            this.pause();
          }
        }
        this.emit('tick');
      }
    }
    if (this.running) this.schedulePredatorPulse();
  }
  restart(): Promise<ReturnType<WorldController['snapshot']>> {
    if (this.restarting) return this.restarting;
    const task = (async () => {
      this.running = false;
      this.sleepMode = 'none';
      this.consecutiveErrors = 0;
      if (this.timer) clearTimeout(this.timer);
      if (this.predatorTimer) clearTimeout(this.predatorTimer);
      if (this.ambientPatrolTimer) clearTimeout(this.ambientPatrolTimer);
      if (this.worldClockTimer) clearTimeout(this.worldClockTimer);
      this.predatorPulseSeq = 0;
      this.predatorPulseEffect = null;
      this.predatorPulsesThisTick = 0;
      this.predatorPulseTick = -1;
      this.inference?.abort();
      this.pendingReflection = null;
      this.reflectionAbort?.abort();
      this.onlineRsiAbort?.abort();
      try { await this.pending; } catch { /* 忽略被取消的当前推演 */ }
      try { await this.reflection; } catch { /* 忽略被取消的后台反思 */ }
      try { await this.onlineRsi; } catch { /* 忽略被取消的夜间巩固 */ }
      this.reflectionAbort = undefined;
      this.onlineRsiAbort = undefined;
      this.lastOnlineRsiDay = -1;
      this.lastOnlineRsiTick = -1;
      this.onlineRsiView = createIdleOnlineRsiView(this.onlineRsiEnabled, this.metaMind?.generation() ?? 0);
      this.queuedVisitorActions = [];
      this.error = null;
      const previous = this.store.load();
      let fresh = initialWorld(this.settings.initialWorld);
      if (this.scene || previous?.worldTimeMinutes !== undefined || previous?.environment) {
        fresh = ensureWorldClock(fresh, this.settings.clock, { syncEnvironment: Boolean(this.scene || previous?.environment) });
      }
      this.store.reset(fresh);
      this.eventViewCache.clear();
      this.terrainCacheKey = '';
      this.terrainCacheValue = null;
      const mindLayers: Array<[ { clear(): void; save(p: string): void } | undefined, boolean, string ]> = [
        [this.experience, this.settings.memory.experience.enabled, this.settings.memory.experience.path],
        [this.thinking, this.settings.thinking.enabled, this.settings.thinking.path],
        [this.calibration, this.settings.calibration.enabled, this.settings.calibration.path],
        [this.motivation, this.settings.motivation.enabled, this.settings.motivation.path],
      ];
      for (const [layer, enabled, filePath] of mindLayers) {
        if (!layer) continue;
        layer.clear();
        if (enabled && filePath) layer.save(resolve(filePath));
      }
      this.agent.reset();
      const snap = this.snapshot();
      this.emit('snapshot', snap);
      return snap;
    })().finally(() => {
      if (this.restarting === task) this.restarting = undefined;
    });
    this.restarting = task;
    return task;
  }
  // 错峰队列执行反思/动机复核：在两次主决策的间隙串行执行，绝不与主决策并发争抢 API 通道。
  private drainReflection(): Promise<void> {
    if (this.reflection) return this.reflection;
    const runner = this.pendingReflection;
    if (!runner) return Promise.resolve();
    this.pendingReflection = null;
    const tracked = runner().finally(() => {
      if (this.reflection === tracked) this.reflection = undefined;
      this.emit('snapshot');
    });
    this.reflection = tracked;
    return tracked;
  }
  private async cycle() {
    if (!this.running || this.sleepMode !== 'none') return;
    await this.perform();
    // 反思/动机复核彻底后台非阻塞执行（自带 25s 独立超时与单飞防重），绝不再 await 冻住世界主循环！
    if (this.running && this.pendingReflection) {
      void this.drainReflection();
    }
    if (this.running && this.sleepMode === 'none') {
      const delayMs = this.consecutiveErrors > 0 ? Math.max(2000, this.settings.run.intervalMs) : this.settings.run.intervalMs;
      this.timer = setTimeout(() => void this.cycle(), delayMs);
    }
  }
  private perform(): Promise<void> {
    this.busy = true; this.error = null;
    this.emit('thinking');
    const inference = new AbortController(); this.inference = inference;
    this.pending = (async () => {
      let failed = false;
      try {
        const reflectionAbort = this.reflectionAbort ?? new AbortController();
        this.reflectionAbort = reflectionAbort;
        const result = await tick(this.store, {
          agent: this.agent, brain: this.brain, settings: this.settings, strict: this.settings.run.strict, signal: inference.signal,
          experience: this.experience, thinking: this.thinking, metaMind: this.metaMind, calibration: this.calibration, motivation: this.motivation,
          realTimeClock: this.running && this.worldClockIntervalMs > 0,
          backgroundReflection: true,
          skipReflection: Boolean(this.reflection || this.pendingReflection),
          reflectionSignal: reflectionAbort.signal,
          deferReflection: runner => {
            this.pendingReflection = runner;
          },
        });
        this.lastActionWallMs = Date.now();
        this.consecutiveErrors = 0;
        // 致命一步完成后立即优雅停机，避免下一轮计时器误触终局异常导致红色错误条循环弹出。
        const latestAfter = this.store.load();
        if (latestAfter?.dead) {
          this.running = false;
          this.sleepMode = 'none';
          if (this.timer) clearTimeout(this.timer);
          if (this.predatorTimer) clearTimeout(this.predatorTimer);
          if (this.ambientPatrolTimer) clearTimeout(this.ambientPatrolTimer);
          if (this.worldClockTimer) clearTimeout(this.worldClockTimer);
          this.triggerOnlineRsi('death', latestAfter);
        } else if (latestAfter && result.event.action.type === 'rest') {
          // 小鹿自主决定在黄昏/夜晚歇息：安全区切入 6× 深度安眠（并自动触发夜间梦境在线 RSI 巩固），林间无危草窝切入 3× 轻眠。
          this.sleepMode = this.resolveSleepMode(latestAfter);
          if (this.sleepMode === 'sanctuary') {
            this.triggerOnlineRsi('sleep', latestAfter);
          }
        }
      } catch (error) {
        if (!inference.signal.aborted) {
          const message = error instanceof Error ? error.message : String(error);
          // 连续运行遇到单次瞬态超时/截断时自动重试一次，避免偶发波动直接把小鹿停死。
          if (this.running && this.consecutiveErrors < 1 && isTransientModelError(error)) {
            this.consecutiveErrors += 1;
            this.error = `模型偶发波动（${message}），2 秒后自动重试…`;
            failed = true;
          } else {
            this.error = message;
            this.consecutiveErrors = 0;
            this.running = false;
            failed = true;
          }
        } else {
          this.running = false;
        }
      } finally {
        if (this.queuedVisitorActions.length) {
          const actions = this.queuedVisitorActions.splice(0);
          try {
            let latest = this.store.load();
            if (latest && !latest.dead) {
              for (const action of actions) latest = applyQueued(latest, action, this.settings.clock);
              this.store.saveWorld(latest);
              this.sleepMode = 'none';
            }
          } catch (flushError) {
            if (!this.error) this.error = flushError instanceof Error ? flushError.message : String(flushError);
            failed = true;
          }
        }
        this.busy = false; this.inference = undefined;
        this.emit(failed ? 'error' : 'tick');
      }
    })();
    return this.pending;
  }
  async close() {
    this.pause();
    this.reflectionAbort?.abort();
    this.onlineRsiAbort?.abort();
    await this.pending;
    await this.reflection;
    await this.onlineRsi;
  }
}
