import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { DatabaseSync, type StatementSync } from 'node:sqlite';
import { initialWorld, isLocomotionAction, restoreWorld, validateWorld, type Event, type World } from '../world/world.ts';
import { MAX_PULSES_PER_TICK } from '../world/predators.ts';
import { DEFAULT_SETTINGS } from '../config/settings.ts';
import { explorationFacts, isImmediateAxisReversal, type ExplorationFact, type LearningContext } from '../agent/learning.ts';
import type { ExperienceFact } from '../experience/types.ts';
import type { PlaceDamage } from '../experience/forage.ts';
import { eventHazardDamage, hazardPositionOf } from '../calibration/hazard.ts';
import { summarizeVisitorEncounters, type VisitorEncounterSummary } from '../experience/visitor.ts';
import { summarizeTerritory, type TerritorySummary } from '../experience/territory.ts';

import type { Memory, Experience } from '../agent/memory.ts';

export type PulseInjury = {
  seq: number;
  tick: number;
  x: number;
  y: number;
  healthLoss: number;
  energyLoss: number;
  outcome: string;
  fatal: boolean;
};

export type LifetimeStats = {
  totalEvents: number;
  collectedFood: number;
  mealsEaten: number;
  rests: number;
  hazardHits: number;
  predatorPounces: number;
  exhaustionTicks: number;
};

const VISITOR_OUTCOME_MARKERS = [
  '采集到访客留下的食物',
  '受访客惊动消耗身体',
  '访客在近旁安静停留',
  '顺着访客轻唤离开危险处',
];

function isVisitorEvent(event: Event): boolean {
  if (event.effects?.visitor && typeof event.effects.visitor === 'object') return true;
  if (typeof event.outcome !== 'string') return false;
  return VISITOR_OUTCOME_MARKERS.some(marker => event.outcome.includes(marker));
}

type EventIndex = {
  events: Event[];
  latestObservationByCell: Map<string, Memory>;
  placeTimeline: Map<string, { tick: number; food: number }[]>;
  knownHazards: Map<string, PlaceDamage>;
  hazardTicks: number[];
  visitorEvents: Event[];
  latestByActionType: Map<string, Experience>;
  exploreEvents: Event[];
  exploreFactsCache: ExplorationFact[] | null;
  stats: LifetimeStats;
};

function emptyIndex(): EventIndex {
  return {
    events: [],
    latestObservationByCell: new Map(),
    placeTimeline: new Map(),
    knownHazards: new Map(),
    hazardTicks: [],
    visitorEvents: [],
    latestByActionType: new Map(),
    exploreEvents: [],
    exploreFactsCache: null,
    stats: {
      totalEvents: 0,
      collectedFood: 0,
      mealsEaten: 0,
      rests: 0,
      hazardHits: 0,
      predatorPounces: 0,
      exhaustionTicks: 0,
    },
  };
}

function indexEvent(index: EventIndex, event: Event): void {
  index.events.push(event);
  const obs = event.observation;
  if (obs && typeof obs === 'object') {
    const pos = `${obs.x},${obs.y}`;
    index.latestObservationByCell.set(pos, { id: `event:${event.tick}`, tick: event.tick, ...obs, text: event.outcome });
    if (typeof obs.place === 'string' && typeof obs.foodRemaining === 'number') {
      let list = index.placeTimeline.get(obs.place);
      if (!list) { list = []; index.placeTimeline.set(obs.place, list); }
      list.push({ tick: event.tick, food: obs.foodRemaining });
    }
  }
  const damage = eventHazardDamage(event);
  if (damage) {
    index.hazardTicks.push(event.tick);
    index.stats.hazardHits += 1;
    const pos = hazardPositionOf(event);
    if (pos) {
      index.knownHazards.set(`${pos.x},${pos.y}`, { tick: event.tick, ...damage });
    }
  }
  if (isVisitorEvent(event)) {
    index.visitorEvents.push(event);
  }
  const isClockEvent = event.cognition?.source === 'clock';
  if (!isClockEvent && event.experience && typeof event.experience === 'object' && event.action?.type) {
    index.latestByActionType.set(event.action.type, {
      tick: event.tick,
      action: event.action,
      outcome: event.outcome,
      ...event.experience,
    });
  }
  if (event.action?.type === 'explore' || event.effects?.meal) {
    index.exploreEvents.push(event);
    index.exploreFactsCache = null;
  }
  const before = event.experience?.before;
  const after = event.experience?.after;
  index.stats.totalEvents += 1;
  if (event.effects?.meal) { index.stats.collectedFood++; index.stats.mealsEaten++; }
  if (before && after && after.food > before.food) index.stats.collectedFood += after.food - before.food;
  if (event.action?.type === 'eat' && before && after && after.food < before.food) index.stats.mealsEaten += 1;
  if (!isClockEvent && event.action?.type === 'rest') index.stats.rests += 1;
  if (event.effects?.predator || event.effects?.frontierFauna) index.stats.predatorPounces += 1;
  if (event.effects?.exhaustion) index.stats.exhaustionTicks += 1;
}

export class Store {
  private db: DatabaseSync;
  private stmtDataVersion: StatementSync;
  private stmtLoadWorld: StatementSync;
  private stmtAllEvents: StatementSync;
  private stmtInsertWorldIgnore: StatementSync;
  private stmtReplaceWorld: StatementSync;
  private stmtUpdateWorldSameTick: StatementSync;
  private stmtUpdateWorldNextTick: StatementSync;
  private stmtInsertEvent: StatementSync;
  private stmtInsertPendingExp: StatementSync;
  private stmtHasPendingExp: StatementSync;
  private stmtGetPendingExp: StatementSync;
  private stmtDelPendingExp: StatementSync;
  private stmtDelAllEvents: StatementSync;
  private stmtDelAllPendingExp: StatementSync;
  private stmtGetMeta: StatementSync;
  private stmtSetMeta: StatementSync;
  private stmtInsertPulse: StatementSync;
  private stmtExpirePulse: StatementSync;
  private stmtRecentHits: StatementSync;
  private stmtClearPulseFacts: StatementSync;

  private readonly storagePath: string;
  private cachedSaveId: string | null = null;
  private seenDataVersion = -1;
  private worldCache: World | null | undefined = undefined;
  private indexCache: EventIndex | null = null;
  private defaultVisitorSummary: VisitorEncounterSummary | null = null;

  constructor(path: string, options: { saveId?: string } = {}) {
    this.storagePath = path;
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA temp_store = MEMORY;
      CREATE TABLE IF NOT EXISTS world (id INTEGER PRIMARY KEY CHECK (id = 1), tick INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (tick INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_experience (tick INTEGER PRIMARY KEY, path TEXT NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS metadata (key TEXT PRIMARY KEY, value TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS predator_pulses (
        seq INTEGER PRIMARY KEY, tick INTEGER NOT NULL, injury TEXT, path TEXT, fact TEXT
      );
      CREATE INDEX IF NOT EXISTS pulse_pending ON predator_pulses(path) WHERE path IS NOT NULL;
      CREATE INDEX IF NOT EXISTS pulse_hits ON predator_pulses(seq) WHERE injury IS NOT NULL;`);
    this.stmtDataVersion = this.db.prepare('PRAGMA data_version');
    this.stmtLoadWorld = this.db.prepare('SELECT tick, state FROM world WHERE id = 1');
    this.stmtAllEvents = this.db.prepare('SELECT data FROM events ORDER BY tick ASC');
    this.stmtInsertWorldIgnore = this.db.prepare('INSERT OR IGNORE INTO world (id, tick, state) VALUES (1, ?, ?)');
    this.stmtReplaceWorld = this.db.prepare('INSERT OR REPLACE INTO world (id, tick, state) VALUES (1, ?, ?)');
    this.stmtUpdateWorldSameTick = this.db.prepare('UPDATE world SET state = ? WHERE id = 1 AND tick = ?');
    this.stmtUpdateWorldNextTick = this.db.prepare('UPDATE world SET tick = ?, state = ? WHERE id = 1 AND tick = ?');
    this.stmtInsertEvent = this.db.prepare('INSERT INTO events (tick, data) VALUES (?, ?)');
    this.stmtInsertPendingExp = this.db.prepare('INSERT INTO pending_experience (tick, path, data) VALUES (?, ?, ?)');
    this.stmtGetMeta = this.db.prepare('SELECT value FROM metadata WHERE key = ?');
    this.stmtSetMeta = this.db.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)');
    this.stmtInsertPulse = this.db.prepare('INSERT INTO predator_pulses (seq,tick,injury,path,fact) VALUES (?,?,?,?,?)');
    this.stmtExpirePulse = this.db.prepare('DELETE FROM predator_pulses WHERE seq = ? AND injury IS NULL AND fact IS NULL');
    this.stmtRecentHits = this.db.prepare('SELECT injury FROM predator_pulses WHERE injury IS NOT NULL ORDER BY seq DESC LIMIT ?');
    this.stmtClearPulseFacts = this.db.prepare('UPDATE predator_pulses SET path = NULL, fact = NULL WHERE path = ?');
    this.stmtHasPendingExp = this.db.prepare(`SELECT 1 FROM pending_experience WHERE path = ?
      UNION ALL SELECT 1 FROM predator_pulses WHERE path = ? LIMIT 1`);
    this.stmtGetPendingExp = this.db.prepare(`SELECT data, tick, 0 AS seq FROM pending_experience WHERE path = ?
      UNION ALL SELECT fact, tick, seq FROM predator_pulses WHERE path = ? ORDER BY tick, seq`);
    this.stmtDelPendingExp = this.db.prepare('DELETE FROM pending_experience WHERE path = ?');
    this.stmtDelAllEvents = this.db.prepare('DELETE FROM events');
    this.stmtDelAllPendingExp = this.db.prepare('DELETE FROM pending_experience');
    if (options.saveId?.trim()) {
      this.cachedSaveId = options.saveId.trim();
      this.stmtSetMeta.run('save_id', this.cachedSaveId);
    }
  }

  private deriveDeterministicSaveId(seed?: World | null): string {
    const basis = this.storagePath !== ':memory:'
      ? `path:${resolve(this.storagePath)}`
      : `mem:${seed?.frontier?.seed ?? 'core'}:${seed?.width ?? 0}x${seed?.height ?? 0}:${(seed?.places ?? []).map(p => `${p.x},${p.y}:${p.name}`).join('|')}`;
    return `save_${createHash('sha256').update(basis).digest('hex').slice(0, 12)}`;
  }

  saveId(): string {
    if (this.cachedSaveId) return this.cachedSaveId;
    const row = this.stmtGetMeta.get('save_id') as { value?: string } | undefined;
    if (row?.value) {
      this.cachedSaveId = row.value;
      return row.value;
    }
    const existingWorld = this.load();
    const id = this.deriveDeterministicSaveId(existingWorld);
    this.cachedSaveId = id;
    try {
      this.stmtSetMeta.run('save_id', id);
    } catch {
      // 只读数据库连接忽略回写
    }
    return id;
  }

  private syncExternalVersion(): void {
    const row = this.stmtDataVersion.get() as { data_version: number } | undefined;
    const ver = row?.data_version ?? 0;
    if (ver !== this.seenDataVersion) {
      this.seenDataVersion = ver;
      this.worldCache = undefined;
      this.indexCache = null;
      this.defaultVisitorSummary = null;
    }
  }

  private ensureIndex(): EventIndex {
    this.syncExternalVersion();
    if (this.indexCache) return this.indexCache;
    const index = emptyIndex();
    const rows = this.stmtAllEvents.all() as { data: string }[];
    for (const row of rows) {
      indexEvent(index, JSON.parse(row.data) as Event);
    }
    this.indexCache = index;
    return index;
  }

  load(): World | null {
    this.syncExternalVersion();
    if (this.worldCache !== undefined) {
      return this.worldCache ? structuredClone(this.worldCache) : null;
    }
    const row = this.stmtLoadWorld.get() as { tick: number; state: string } | undefined;
    if (!row) {
      this.worldCache = null;
      return null;
    }
    const world = restoreWorld(JSON.parse(row.state));
    if (world.tick !== row.tick) throw new Error('保存的世界时间不一致');
    this.worldCache = world;
    return structuredClone(world);
  }

  initialize(seed: World = initialWorld()): World {
    const existing = this.load();
    if (existing) {
      this.saveId();
      return existing;
    }
    validateWorld(seed);
    this.stmtInsertWorldIgnore.run(seed.tick, JSON.stringify(seed));
    if (!this.cachedSaveId && !this.stmtGetMeta.get('save_id')) {
      const id = this.deriveDeterministicSaveId(seed);
      this.cachedSaveId = id;
      this.stmtSetMeta.run('save_id', id);
    }
    this.worldCache = undefined;
    return this.load()!;
  }

  // 重新开启新的一生：原子清空事件与待写经验队列，并重置世界快照到初始状态。
  reset(seed: World = initialWorld()): World {
    validateWorld(seed);
    const cloned = structuredClone(seed);
    this.write(() => {
      this.stmtDelAllEvents.run();
      this.stmtDelAllPendingExp.run();
      this.db.exec('DELETE FROM predator_pulses');
      this.stmtReplaceWorld.run(cloned.tick, JSON.stringify(cloned));
    });
    this.worldCache = cloned;
    this.indexCache = emptyIndex();
    this.defaultVisitorSummary = null;
    return structuredClone(cloned);
  }

  // 统计当前这一生的全量历程指标（不受 recentEvents(50) 截断影响），供 Game Over 终局回望展示。
  lifetimeStats(): LifetimeStats {
    const stats = { ...this.ensureIndex().stats };
    const row = this.db.prepare('SELECT count(*) AS hits FROM predator_pulses WHERE injury IS NOT NULL').get();
    stats.predatorPounces += Number(row!.hits);
    return stats;
  }

  // Preserve the same-tick limit across reconnects, including approach and recovery.
  pulseClock(tick: number) {
    const rows = this.db.prepare('SELECT seq, tick FROM predator_pulses ORDER BY seq DESC LIMIT ?').all(MAX_PULSES_PER_TICK);
    return { seq: Number(rows[0]?.seq ?? 0), count: rows.filter(row => row.tick === tick).length };
  }

  recentPulseInjuries(limit = 25): PulseInjury[] {
    return this.stmtRecentHits.all(limit).reverse().map(row => JSON.parse(String(row.injury)));
  }

  allPulseInjuries(): PulseInjury[] {
    const rows = this.db.prepare('SELECT injury FROM predator_pulses WHERE injury IS NOT NULL ORDER BY seq ASC').all() as Array<{ injury: string }>;
    return rows.map(row => JSON.parse(String(row.injury)) as PulseInjury);
  }

  // 经验涌现的领地记忆：只根据本存档亲历事件与脉冲伤情统计自认安全栖息区与山猫高频区，绝不泄露隐藏安全区配置。
  territory(world: World, damage?: ReadonlyMap<string, PlaceDamage>): TerritorySummary {
    const index = this.ensureIndex();
    const pulses = this.allPulseInjuries();
    const knownDamage = damage ?? this.knownHazardObservations({ maxTick: world.tick });
    return summarizeTerritory(world, index.events, pulses, knownDamage);
  }

  // 步间外部交互（如森林访客放置食物、轻唤或离开）：只更新当前 tick 的世界快照，不推进模拟步。
  saveWorld(world: World, pulse?: { seq: number; injury?: PulseInjury; experience?: { path: string; fact: ExperienceFact } }): void {
    validateWorld(world);
    const cloned = structuredClone(world);
    this.write(() => {
      const result = this.stmtUpdateWorldSameTick.run(JSON.stringify(cloned), cloned.tick);
      if (result.changes !== 1) throw new Error('世界状态已变化，请重新加载后再试');
      // Same-tick injuries must not replace the deer's own action or pending fact.
      if (pulse) {
        const { seq, injury, experience } = pulse;
        if (injury && (injury.tick !== cloned.tick || injury.seq !== seq)) throw new Error('扑咬记录与世界时间不一致');
        this.stmtInsertPulse.run(seq, cloned.tick, injury ? JSON.stringify(injury) : null,
          experience?.path ?? null, experience ? JSON.stringify(experience.fact) : null);
        // Only injuries need a permanent journal entry. Keep the last clock window.
        this.stmtExpirePulse.run(seq - MAX_PULSES_PER_TICK);
      }
    });
    this.worldCache = cloned;
  }

  save(world: World, event: Event, experience?: { path: string; fact: ExperienceFact }): void {
    validateWorld(world);
    if (event.tick !== world.tick || world.tick < 1 || (experience && experience.fact.tick !== event.tick)) throw new Error('事件与世界时间不一致');
    const clonedWorld = structuredClone(world);
    const clonedEvent = structuredClone(event);
    clonedEvent.saveId ??= this.saveId();
    clonedEvent.worldVersion ??= clonedWorld.version;
    clonedEvent.actionSource ??= clonedEvent.cognition?.source ?? 'rule';
    this.write(() => {
      const result = this.stmtUpdateWorldNextTick.run(clonedWorld.tick, JSON.stringify(clonedWorld), clonedWorld.tick - 1);
      if (result.changes !== 1) throw new Error('世界状态已变化，请重新加载后再试');
      this.stmtInsertEvent.run(clonedEvent.tick, JSON.stringify(clonedEvent));
      if (experience) {
        this.stmtInsertPendingExp.run(clonedEvent.tick, experience.path, JSON.stringify(experience.fact));
      }
    });
    this.worldCache = clonedWorld;
    if (this.indexCache) {
      indexEvent(this.indexCache, clonedEvent);
      if (isVisitorEvent(clonedEvent)) this.defaultVisitorSummary = null;
    }
  }

  flushPendingExperience(path: string, persist: (pending: ExperienceFact[]) => void): void {
    if (!this.stmtHasPendingExp.get(path, path)) return;
    this.write(() => {
      const rows = this.stmtGetPendingExp.all(path, path) as { data: string }[];
      if (!rows.length) return;
      persist(rows.map(row => JSON.parse(row.data) as ExperienceFact));
      this.stmtDelPendingExp.run(path);
      this.stmtClearPulseFacts.run(path);
    });
  }

  private write(operation: () => void): void {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      operation();
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
  }

  allEvents(): Event[] {
    return structuredClone(this.ensureIndex().events);
  }

  recentEvents(limit = 10): Event[] {
    const events = this.ensureIndex().events;
    if (limit <= 0) return [];
    return structuredClone(events.slice(-limit));
  }

  recall(world: World, limit = DEFAULT_SETTINGS.memory.maxRecall, hungryAt = DEFAULT_SETTINGS.life.hungryAt): Memory[] {
    // Keep only the latest observation at each location; an empty-site observation
    // supersedes an older positive discovery. No semantic/vector memory yet.
    const latest = [...this.ensureIndex().latestObservationByCell.values()];
    const a = world.agent;
    const score = (m: Memory) => (a.hunger >= hungryAt && m.foodRemaining > 0 ? 100 : 0) - Math.abs(m.x - a.x) - Math.abs(m.y - a.y) - (world.tick - m.tick) / 100;
    return latest.sort((x, y) => score(y) - score(x)).slice(0, limit).map(m => ({ ...m }));
  }

  // 每个地点的完整观察时间线：鹿自己看见过的食物量变化。
  // 心愿校准用它推断"此刻有没有食物""多久恢复一次"，不读世界配置。
  placeObservations(): Record<string, { tick: number; food: number }[]> {
    const out: Record<string, { tick: number; food: number }[]> = {};
    for (const [place, list] of this.ensureIndex().placeTimeline) {
      out[place] = list.map(entry => ({ ...entry }));
    }
    return out;
  }

  visibleHazardObservations(world: World, radius: number): ReadonlyMap<string, PlaceDamage> {
    const index = this.ensureIndex();
    const { x, y } = world.agent;
    const minX = x - radius, maxX = x + radius, minY = y - radius, maxY = y + radius;
    const lastTick = index.events.at(-1)?.tick ?? 0;
    const observations = new Map<string, PlaceDamage>();
    if (world.tick >= lastTick) {
      for (const [pos, damage] of index.knownHazards) {
        const comma = pos.indexOf(',');
        const bx = Number(pos.slice(0, comma));
        const by = Number(pos.slice(comma + 1));
        if (bx >= minX && bx <= maxX && by >= minY && by <= maxY) {
          observations.set(pos, { ...damage });
        }
      }
      return observations;
    }
    // 兼容历史回放查询（world.tick 早于最新事件）
    for (let i = index.events.length - 1; i >= 0; i--) {
      const event = index.events[i];
      if (event.tick > world.tick) continue;
      const damage = eventHazardDamage(event);
      if (!damage) continue;
      const hpos = hazardPositionOf(event);
      if (!hpos || hpos.x < minX || hpos.x > maxX || hpos.y < minY || hpos.y > maxY) continue;
      const pos = `${hpos.x},${hpos.y}`;
      if (observations.has(pos)) continue;
      observations.set(pos, { tick: event.tick, ...damage });
    }
    return observations;
  }

  // 已知受伤地点：这只鹿存档里所有亲历过的危害，不按当前视野裁剪；供决策记忆与只读页面图层共用。
  knownHazardObservations(options: { maxTick?: number; maskThroughTick?: number } = {}): ReadonlyMap<string, PlaceDamage> {
    const index = this.ensureIndex();
    const maskThrough = options.maskThroughTick ?? 0;
    const lastTick = index.events.at(-1)?.tick ?? 0;
    const copy = new Map<string, PlaceDamage>();
    if (options.maxTick === undefined || options.maxTick >= lastTick) {
      for (const [pos, damage] of index.knownHazards) {
        if (maskThrough > 0 && damage.tick <= maskThrough) continue;
        copy.set(pos, { ...damage });
      }
      return copy;
    }
    for (let i = index.events.length - 1; i >= 0; i--) {
      const event = index.events[i];
      if (event.tick > options.maxTick) continue;
      if (maskThrough > 0 && event.tick <= maskThrough) break;
      const damage = eventHazardDamage(event);
      if (!damage) continue;
      const hpos = hazardPositionOf(event);
      if (!hpos) continue;
      const pos = `${hpos.x},${hpos.y}`;
      if (!copy.has(pos)) copy.set(pos, { tick: event.tick, ...damage });
    }
    return copy;
  }

  // 访客遭遇记忆：优先读取结构化 effects.visitor，兼容旧存档文本；与地形危害严格分离。
  visitorEncounters(options: { maxTick?: number; maskThroughTick?: number; recentLimit?: number } = {}): VisitorEncounterSummary {
    const index = this.ensureIndex();
    const isDefaultSnapshotQuery = options.maxTick === undefined && options.maskThroughTick === undefined && options.recentLimit === 6;
    if (isDefaultSnapshotQuery) {
      if (!this.defaultVisitorSummary) {
        this.defaultVisitorSummary = summarizeVisitorEncounters(index.visitorEvents, options);
      }
      return structuredClone(this.defaultVisitorSummary);
    }
    return summarizeVisitorEncounters(index.visitorEvents, options);
  }

  // 最近是否刚经历过环境伤害（供受伤照料机制判断是否处于受伤恢复窗口）。
  recentlyInjured(worldTick: number, window = 5): boolean {
    if (worldTick <= 0) return false;
    const minTick = Math.max(0, worldTick - window);
    const ticks = this.ensureIndex().hazardTicks;
    for (let i = ticks.length - 1; i >= 0; i--) {
      const t = ticks[i];
      if (t <= minTick) return false;
      if (t <= worldTick) return true;
    }
    return false;
  }

  experiences(limit = DEFAULT_SETTINGS.memory.maxExperiences): Experience[] {
    // Preserve an example of each action's effect, rather than letting repeated
    // movement displace every past feeding/resting experience from context.
    return [...this.ensureIndex().latestByActionType.values()]
      .sort((a, b) => b.tick - a.tick)
      .slice(0, limit)
      .reverse()
      .map(exp => structuredClone(exp));
  }

  learning(world: World): LearningContext {
    const index = this.ensureIndex();
    if (!index.exploreFactsCache) {
      index.exploreFactsCache = explorationFacts(index.exploreEvents);
    }
    const recent = index.events.slice(-6);
    const goal = recent.at(-1)?.learning?.goalAfter ? structuredClone(recent.at(-1)!.learning!.goalAfter) : null;
    // Bound model context; prioritize current/target sites, then nearby/recent
    // evidence. The underlying event history is retained in full.
    const priority = (f: { x: number; y: number; lastTick: number }) =>
      (f.x === world.agent.x && f.y === world.agent.y ? -1000000 : 0) +
      (goal && f.x === goal.x && f.y === goal.y ? -1000000 : 0) +
      Math.abs(f.x - world.agent.x) + Math.abs(f.y - world.agent.y) - f.lastTick / Math.max(1, world.tick);
    const facts = [...index.exploreFactsCache]
      .sort((a, b) => priority(a) - priority(b))
      .slice(0, 6)
      .map(f => ({ ...f }));
    const recentMoves = recent
      .filter(e => isLocomotionAction(e.action) && e.experience)
      .map(e => ({
        tick: e.tick,
        from: { x: e.experience!.before.x, y: e.experience!.before.y },
        to: { x: e.experience!.after.x, y: e.experience!.after.y },
        source: e.cognition?.source || 'unknown',
      }));
    const immediateReversals = recentMoves.slice(1).filter((m, i) => isImmediateAxisReversal(recentMoves[i]!, m)).length;
    const windowMoves = index.events.slice(-12).filter(e => isLocomotionAction(e.action) && e.experience);
    let recentArea: LearningContext['recentArea'];
    if (windowMoves.length >= 6) {
      const pts = windowMoves.map(e => e.experience!.after);
      const uniqueCells = new Set(pts.map(p => `${p.x},${p.y}`)).size;
      const xs = pts.map(p => p.x);
      const ys = pts.map(p => p.y);
      const spanTiles = Math.max(Math.max(...xs) - Math.min(...xs), Math.max(...ys) - Math.min(...ys));
      recentArea = { moves: windowMoves.length, uniqueCells, spanTiles };
    }
    return { facts, recentMoves, immediateReversals, ...(recentArea ? { recentArea } : {}), goal };
  }

  close(): void { this.db.close(); }
}
