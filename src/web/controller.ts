import { applyEnvironmentPatch, applyVisitorAction, effectiveRegrowCadence, emergentMeetingSpot, environmentOf, familiarNestsOf, familiarTrailsOf, initialWorld, keepsakesOf, MAX_KEEPSAKES, MAX_VISITOR_OFFER_SPOTS, MAX_VISITOR_OFFERED_FOOD, perceive, placeEcologyState, SEASON_REGROW_MULTIPLIER, visitorFoodAt, visitorOffersOf, type EnvironmentPatch, type Event, type VisitorActionInput, type World } from '../world/world.ts';
import { eventHazardDamage } from '../calibration/hazard.ts';
import { collectedVisitorFood, observedVisitorCare, observedVisitorStartle, quietNearVisitor } from '../experience/visitor.ts';
import { tick } from '../app/runtime.ts';
import { Store } from '../storage/store.ts';
import type { Brain } from '../agent/brain.ts';
import type { Settings } from '../config/settings.ts';
import type { ExperienceStore } from '../experience/store.ts';
import type { ThinkingStore } from '../thinking/store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import type { MotivationStore } from '../motivation/store.ts';

// 页面只读投影：世界规则、危害解析、感知范围都在服务端算好，前端不重复实现。
const ACTION_LABELS: Record<string, string> = { move: '移动', explore: '采集', rest: '休息', eat: '进食', gift: '回赠' };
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
  const collected = Boolean(before && after && after.food > before.food);
  const collectedAmount = before && after ? Math.max(0, after.food - before.food) : 0;
  const actionType = event.action?.type ?? 'unknown';
  const actionLabel = ACTION_LABELS[actionType] ?? '行动';
  let summary = outcome;
  if (keepsake) {
    summary = `从${keepsake.fromPlace}衔回${keepsake.name}，放在${keepsake.dropPlace}旁`;
  } else if (lampShelter) {
    summary = `在暖灯亮起的${lampShelter.place}旁避风休息${lampShelter.energyGain > 0 ? `（额外精力+${lampShelter.energyGain}）` : ''}`;
  } else if (visitorCare?.type === 'feed') {
    summary = `受伤时获访客留果照料${visitorCare.energyGain > 0 ? `（精力+${visitorCare.energyGain}）` : ''}`;
  } else if (visitorCare?.type === 'guide') {
    summary = `${outcome.replace(VISITOR_GUIDE_NOTE, '').replace(HAZARD_NOTE, '')} · 顺着访客轻唤离开危险处${visitorCare.energyGain > 0 ? `（精力+${visitorCare.energyGain}）` : ''}`;
  } else if (visitorFood && damage) summary = `采到访客留下的食物 · 受到环境伤害`;
  else if (visitorFood && visitorStartle) summary = `采到访客留下的食物 · 受访客惊动`;
  else if (visitorFood) summary = `采到访客留下的食物`;
  else if (collected && damage) summary = `采到 ${collectedAmount} 份食物 · 受到环境伤害`;
  else if (collected) summary = `采到 ${collectedAmount} 份食物 · ${outcome.replace(/^在[^，]*找到一份食物，?/, '').replace(/^，/, '') || '已入袋'}`;
  else if (damage) summary = `${outcome.replace(HAZARD_NOTE, '')} · 受到环境伤害`;
  else if (visitorStartle) summary = `${outcome.replace(VISITOR_STARTLE_NOTE, '')} · 受访客惊动（精力-${visitorStartle.energyLoss}）`;
  else if (visitorQuiet) summary = `${outcome.replace(VISITOR_QUIET_NOTE, '')} · 访客在旁安静停留`;
  const source = event.cognition?.source ?? 'history';
  const sourceLabel = source === 'ollama' ? (event.cognition?.model || model)
    : source === 'fallback' ? '规则接管'
      : source === 'rule' ? (event.reason?.includes('巡航') ? '沿目标巡航' : '规则行动') : '历史事件';
  return {
    tick: event.tick,
    actionType,
    actionLabel,
    summary: summary.replace(VISITOR_CARE_FEED_NOTE, ''),
    outcome,
    collected,
    collectedAmount,
    damage: damage ?? null,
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
  const collectedAt = timelineEvents.find(event => event.action?.type === 'explore' && positionOf(event.experience?.after) === position
    && event.experience && event.experience.after.food > event.experience.before.food)?.tick ?? null;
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
function applyQueued(world: World, input: QueuedWorldInput): World {
  return input.type === 'environment' ? applyEnvironmentPatch(world, input.patch) : applyVisitorAction(world, input);
}

function isTransientModelError(error: unknown): boolean {
  const msg = error instanceof Error ? error.message : String(error ?? '');
  const name = error instanceof Error ? error.name : '';
  if (name === 'TimeoutError' || name === 'LengthTruncatedError') return true;
  return /超时|timeout|不完整|length|HTTP 5\d\d|ECONNRESET|fetch failed|网络|temporarily/i.test(msg);
}

export class WorldController {
  private running = false;
  private busy = false;
  private error: string | null = null;
  private consecutiveErrors = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private inference?: AbortController;
  private pending?: Promise<void>;
  private reflection?: Promise<void>;
  private reflectionAbort?: AbortController;
  private queuedVisitorActions: QueuedWorldInput[] = [];
  private listeners = new Set<(event: ControllerStreamEvent) => void>();
  private store: Store;
  private settings: Settings;
  private brain: Brain;
  private experience?: ExperienceStore;
  private thinking?: ThinkingStore;
  private calibration?: CalibrationStore;
  private motivation?: MotivationStore;
  private readonly scene?: 'riverside' | 'expedition';
  constructor(store: Store, settings: Settings, brain: Brain, experience?: ExperienceStore, thinking?: ThinkingStore, calibration?: CalibrationStore, motivation?: MotivationStore, scene?: 'riverside' | 'expedition') {
    this.store = store; this.settings = settings; this.brain = brain; this.experience = experience; this.thinking = thinking; this.calibration = calibration; this.motivation = motivation;
    store.initialize(initialWorld(settings.initialWorld));
    this.scene = scene;
  }
  snapshot() {
    const world = this.store.load()!;
    const events = this.store.recentEvents(50);
    const learning = this.store.learning(world);
    const model = this.brain.model || this.settings.model.name;
    const hazards = this.store.knownHazardObservations();
    const perception = perceive(world, this.settings.life);
    let effectiveWorld = world;
    if (this.queuedVisitorActions.length && !world.dead) {
      let preview = world;
      for (const action of this.queuedVisitorActions) preview = applyQueued(preview, action);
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
    const facts = this.experience?.facts() ?? [];
    const beliefs = this.thinking?.beliefs('active') ?? [];
    const records = this.calibration?.records() ?? [];
    const desires = this.motivation?.desires('active') ?? [];
    const byStatus = records.reduce<Record<string, number>>((acc, record) => { acc[record.status] = (acc[record.status] ?? 0) + 1; return acc; }, {});
    return {
      world,
      events,
      eventViews: events.map(event => eventView(event, model)),
      ...(this.scene ? { scene: this.scene } : {}),
      goalView: goalView(world, events, learning),
      perception: { visionRadius: this.settings.life.visionRadius, cells: perception.nearby },
      hazards: [...hazards].map(([position, damage]) => ({ position, ...damage })),
      environmentView: environmentOf(effectiveWorld),
      ecologyView: (() => {
        const env = environmentOf(effectiveWorld);
        return {
          season: env.season,
          regrowMultiplier: SEASON_REGROW_MULTIPLIER[env.season],
          places: effectiveWorld.places.map(place => ({
            x: place.x,
            y: place.y,
            name: place.name,
            food: place.food,
            capacity: place.capacity,
            stage: placeEcologyState(place, effectiveWorld.tick, env.season),
            effectiveRegrowCadence: effectiveRegrowCadence(place, this.settings.life, env.season),
            recoveringUntilTick: place.restUntilTick ?? null,
          })),
          familiarNests: familiarNestsOf(effectiveWorld),
          familiarTrails: familiarTrailsOf(effectiveWorld),
        };
      })(),
      visitorView,
      relationshipView,
      meetingSpot,
      keepsakes,
      memories: this.store.recall(world, this.settings.memory.maxRecall, this.settings.life.hungryAt),
      learning,
      life: { steps: world.tick, lastEventTick: events.at(-1)?.tick ?? null },
      ...(this.experience ? { experience: {
        enabled: this.settings.memory.experience.enabled,
        facts: facts.length, patterns: this.experience.patterns().length,
        recent: facts.slice(-6).map(fact => ({ tick: fact.tick, action: fact.action, outcome: fact.effect.outcome })),
      } } : {}),
      ...(this.thinking ? { thinking: { enabled: this.settings.thinking.enabled, active: beliefs.map(belief => ({ statement: belief.statement, confidence: belief.confidence })) } } : {}),
      ...(this.calibration ? { calibration: { enabled: this.settings.calibration.enabled, total: records.length, byStatus,
        recent: records.slice(-6).map(record => ({ statement: record.statement, status: record.status, sinceTick: record.sinceTick })) } } : {}),
      ...(this.motivation ? { motivation: { enabled: this.settings.motivation.enabled,
        active: desires.map(desire => ({ statement: desire.statement, priority: desire.priority, progress: desire.progress })) } } : {}),
      simulation: { running: this.running, busy: this.busy, error: this.error, model, strict: this.settings.run.strict },
      thresholds: { hungryAt: this.settings.life.hungryAt, tiredAt: this.settings.life.tiredAt },
    };
  }
  subscribe(listener: (event: ControllerStreamEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }
  private emit(type: ControllerStreamEventType) {
    if (!this.listeners.size) return;
    const payload: ControllerStreamEvent = { type, snapshot: this.snapshot() };
    for (const listener of this.listeners) {
      try { listener(payload); } catch { /* 单个订阅端异常不影响内核运行 */ }
    }
  }
  private applyExternal(input: QueuedWorldInput, eventType: ControllerStreamEventType) {
    const world = this.store.load()!;
    if (this.busy) {
      // 校验参数合法性（不落盘），待本步思考结束后立即顺序写入，避免连续运行时按钮长期不可点。
      let preview = world;
      for (const queued of this.queuedVisitorActions) preview = applyQueued(preview, queued);
      applyQueued(preview, input);
      this.queuedVisitorActions.push(input);
      if (this.queuedVisitorActions.length > 16) this.queuedVisitorActions.shift();
    } else {
      this.store.saveWorld(applyQueued(world, input));
    }
    const snap = this.snapshot();
    this.emit(eventType);
    return snap;
  }
  actAsVisitor(input: VisitorActionInput) {
    return this.applyExternal(input, input.type === 'toggle-lamp' || input.type === 'set-lamp' ? 'environment' : 'visitor');
  }
  setEnvironment(patch: EnvironmentPatch) {
    return this.applyExternal({ type: 'environment', patch: { ...patch } }, 'environment');
  }
  step() {
    if (this.busy || this.running) throw new Error('小鹿正在行动，请先暂停并等待当前行动结束');
    return this.perform();
  }
  start() {
    if (this.running) return;
    if (this.busy) throw new Error('请等待当前行动结束');
    this.running = true;
    this.consecutiveErrors = 0;
    this.error = null;
    this.emit('control');
    void this.cycle();
  }
  pause() {
    this.running = false;
    this.consecutiveErrors = 0;
    if (this.timer) clearTimeout(this.timer);
    this.inference?.abort();
    this.emit('control');
  }
  private async cycle() {
    if (!this.running) return;
    await this.perform();
    if (this.running) {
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
        await tick(this.store, {
          brain: this.brain, settings: this.settings, strict: this.settings.run.strict, signal: inference.signal,
          experience: this.experience, thinking: this.thinking, calibration: this.calibration, motivation: this.motivation,
          backgroundReflection: true,
          skipReflection: Boolean(this.reflection),
          reflectionSignal: reflectionAbort.signal,
          onBackgroundTask: task => {
            const tracked = task.finally(() => {
              if (this.reflection === tracked) this.reflection = undefined;
              this.emit('snapshot');
            });
            this.reflection = tracked;
          },
        });
        this.consecutiveErrors = 0;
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
              for (const action of actions) latest = applyQueued(latest, action);
              this.store.saveWorld(latest);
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
    await this.pending;
    await this.reflection;
  }
}
