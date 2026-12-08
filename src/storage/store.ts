import { DatabaseSync } from 'node:sqlite';
import { initialWorld, restoreWorld, validateWorld, type Event, type World } from '../world/world.ts';
import { DEFAULT_SETTINGS } from '../config/settings.ts';
import { explorationFacts, type LearningContext } from '../agent/learning.ts';
import type { ExperienceFact } from '../experience/types.ts';
import type { PlaceDamage } from '../experience/forage.ts';
import { eventHazardDamage } from '../calibration/hazard.ts';
import { summarizeVisitorEncounters, type VisitorEncounterSummary } from '../experience/visitor.ts';

import type { Memory, Experience } from '../agent/memory.ts';

export class Store {
  private db: DatabaseSync;
  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS world (id INTEGER PRIMARY KEY CHECK (id = 1), tick INTEGER NOT NULL, state TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (tick INTEGER PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS pending_experience (tick INTEGER PRIMARY KEY, path TEXT NOT NULL, data TEXT NOT NULL);`);
  }
  load(): World | null {
    const row = this.db.prepare('SELECT tick, state FROM world WHERE id = 1').get() as { tick: number; state: string } | undefined;
    if (!row) return null;
    const world = restoreWorld(JSON.parse(row.state));
    if (world.tick !== row.tick) throw new Error('保存的世界时间不一致');
    return world;
  }
  initialize(seed: World = initialWorld()): World {
    const existing = this.load();
    if (existing) return existing;
    validateWorld(seed);
    const world = seed;
    this.db.prepare('INSERT OR IGNORE INTO world (id, tick, state) VALUES (1, ?, ?)').run(world.tick, JSON.stringify(world));
    return this.load()!;
  }
  // 步间外部交互（如森林访客放置食物、轻唤或离开）：只更新当前 tick 的世界快照，不推进模拟步。
  saveWorld(world: World): void {
    validateWorld(world);
    this.write(() => {
      const result = this.db.prepare('UPDATE world SET state = ? WHERE id = 1 AND tick = ?').run(JSON.stringify(world), world.tick);
      if (result.changes !== 1) throw new Error('世界状态已变化，请重新加载后再试');
    });
  }
  save(world: World, event: Event, experience?: { path: string; fact: ExperienceFact }): void {
    validateWorld(world);
    if (event.tick !== world.tick || world.tick < 1 || (experience && experience.fact.tick !== event.tick)) throw new Error('事件与世界时间不一致');
    this.write(() => {
      const result = this.db.prepare('UPDATE world SET tick = ?, state = ? WHERE id = 1 AND tick = ?').run(world.tick, JSON.stringify(world), world.tick - 1);
      if (result.changes !== 1) throw new Error('世界状态已变化，请重新加载后再试');
      this.db.prepare('INSERT INTO events (tick, data) VALUES (?, ?)').run(event.tick, JSON.stringify(event));
      if (experience) {
        this.db.prepare('INSERT INTO pending_experience (tick, path, data) VALUES (?, ?, ?)').run(event.tick, experience.path, JSON.stringify(experience.fact));
      }
    });
  }
  flushPendingExperience(path: string, persist: (pending: ExperienceFact[]) => void): void {
    if (!this.db.prepare('SELECT 1 FROM pending_experience WHERE path = ? LIMIT 1').get(path)) return;
    this.write(() => {
      const rows = this.db.prepare('SELECT data FROM pending_experience WHERE path = ? ORDER BY tick').all(path) as { data: string }[];
      if (!rows.length) return;
      persist(rows.map(row => JSON.parse(row.data) as ExperienceFact));
      this.db.prepare('DELETE FROM pending_experience WHERE path = ?').run(path);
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
  recentEvents(limit = 10): Event[] {
    return (this.db.prepare('SELECT data FROM events ORDER BY tick DESC LIMIT ?').all(limit) as { data: string }[]).map(row => JSON.parse(row.data) as Event).reverse();
  }
  recall(world: World, limit = DEFAULT_SETTINGS.memory.maxRecall, hungryAt = DEFAULT_SETTINGS.life.hungryAt): Memory[] {
    // Keep only the latest observation at each location; an empty-site observation
    // supersedes an older positive discovery. No semantic/vector memory yet.
    const rows = this.db.prepare(`SELECT data FROM (
      SELECT data, ROW_NUMBER() OVER (
        PARTITION BY json_extract(data, '$.observation.x'), json_extract(data, '$.observation.y') ORDER BY tick DESC
      ) AS observation_rank FROM events WHERE json_type(data, '$.observation') = 'object'
    ) WHERE observation_rank = 1`).all() as { data: string }[];
    const latest = rows.map(({ data }) => {
      const event = JSON.parse(data) as Event;
      return { id: `event:${event.tick}`, tick: event.tick, ...event.observation!, text: event.outcome };
    });
    const a = world.agent;
    const score = (m: Memory) => (a.hunger >= hungryAt && m.foodRemaining > 0 ? 100 : 0) - Math.abs(m.x - a.x) - Math.abs(m.y - a.y) - (world.tick - m.tick) / 100;
    return latest.sort((a, b) => score(b) - score(a)).slice(0, limit);
  }
  // 每个地点的完整观察时间线：鹿自己看见过的食物量变化。
  // 心愿校准用它推断"此刻有没有食物""多久恢复一次"，不读世界配置。
  placeObservations(): Record<string, { tick: number; food: number }[]> {
    const rows = this.db.prepare(`SELECT tick, json_extract(data, '$.observation.place') AS place,
      json_extract(data, '$.observation.foodRemaining') AS food
      FROM events WHERE json_type(data, '$.observation') = 'object' ORDER BY tick`).all() as { tick: number; place: string; food: number }[];
    const timeline = new Map<string, { tick: number; food: number }[]>();
    for (const row of rows) {
      if (typeof row.place !== 'string' || typeof row.food !== 'number') continue;
      const observations = timeline.get(row.place) ?? [];
      observations.push({ tick: row.tick, food: row.food });
      timeline.set(row.place, observations);
    }
    return Object.fromEntries(timeline);
  }
  visibleHazardObservations(world: World, radius: number): ReadonlyMap<string, PlaceDamage> {
    // 危害结算发生在动作开始的格子。优先读取结构化 effects.hazard，兼容旧存档文本。
    const { x, y } = world.agent;
    const rows = this.db.prepare(`SELECT data FROM events WHERE tick <= ?
        AND json_extract(data, '$.experience.before.x') BETWEEN ? AND ?
        AND json_extract(data, '$.experience.before.y') BETWEEN ? AND ?
        AND (json_type(data, '$.effects.hazard') = 'object'
          OR instr(json_extract(data, '$.outcome'), '的危险在消耗身体') > 0)
      ORDER BY tick DESC`).all(world.tick, x - radius, x + radius, y - radius, y + radius) as { data: string }[];
    const observations = new Map<string, PlaceDamage>();
    for (const row of rows) {
      const event = JSON.parse(row.data) as Event;
      const before = event.experience?.before;
      if (!before) continue;
      const position = `${before.x},${before.y}`;
      const damage = eventHazardDamage(event);
      if (damage && !observations.has(position)) observations.set(position, { tick: event.tick, ...damage });
    }
    return observations;
  }
  // 已知受伤地点：这只鹿存档里所有亲历过的危害，不按当前视野裁剪；供只读页面图层使用。
  knownHazardObservations(): ReadonlyMap<string, PlaceDamage> {
    const rows = this.db.prepare(`SELECT data FROM events
      WHERE json_type(data, '$.effects.hazard') = 'object'
         OR instr(json_extract(data, '$.outcome'), '的危险在消耗身体') > 0
      ORDER BY tick DESC`).all() as { data: string }[];
    const observations = new Map<string, PlaceDamage>();
    for (const row of rows) {
      const event = JSON.parse(row.data) as Event;
      const before = event.experience?.before;
      if (!before) continue;
      const position = `${before.x},${before.y}`;
      const damage = eventHazardDamage(event);
      if (damage && !observations.has(position)) observations.set(position, { tick: event.tick, ...damage });
    }
    return observations;
  }
  // 访客遭遇记忆：优先读取结构化 effects.visitor，兼容旧存档文本；与地形危害严格分离。
  visitorEncounters(options: { maxTick?: number; maskThroughTick?: number; recentLimit?: number } = {}): VisitorEncounterSummary {
    const rows = this.db.prepare(`SELECT data FROM events
      WHERE json_type(data, '$.effects.visitor') = 'object'
         OR instr(json_extract(data, '$.outcome'), '采集到访客留下的食物') > 0
         OR instr(json_extract(data, '$.outcome'), '受访客惊动消耗身体') > 0
         OR instr(json_extract(data, '$.outcome'), '访客在近旁安静停留') > 0
         OR instr(json_extract(data, '$.outcome'), '顺着访客轻唤离开危险处') > 0
      ORDER BY tick ASC`).all() as { data: string }[];
    return summarizeVisitorEncounters(rows.map(row => JSON.parse(row.data) as Event), options);
  }
  // 最近是否刚经历过环境伤害（供受伤照料机制判断是否处于受伤恢复窗口）。
  recentlyInjured(worldTick: number, window = 5): boolean {
    if (worldTick <= 0) return false;
    const row = this.db.prepare(`SELECT 1 FROM events
      WHERE tick > ? AND tick <= ?
        AND (json_type(data, '$.effects.hazard') = 'object'
          OR instr(json_extract(data, '$.outcome'), '的危险在消耗身体') > 0)
      LIMIT 1`).get(Math.max(0, worldTick - window), worldTick);
    return Boolean(row);
  }
  experiences(limit = DEFAULT_SETTINGS.memory.maxExperiences): Experience[] {
    // Preserve an example of each action's effect, rather than letting repeated
    // movement displace every past feeding/resting experience from context.
    const rows = this.db.prepare(`SELECT data FROM (
      SELECT tick, data, ROW_NUMBER() OVER (PARTITION BY json_extract(data, '$.action.type') ORDER BY tick DESC) AS action_rank
      FROM events WHERE json_type(data, '$.experience') = 'object'
    ) WHERE action_rank = 1 ORDER BY tick DESC LIMIT ?`).all(limit) as { data: string }[];
    return rows.map(({ data }) => {
      const e = JSON.parse(data) as Event;
      return { tick: e.tick, action: e.action, outcome: e.outcome, ...e.experience! };
    }).reverse();
  }
  learning(world: World): LearningContext {
    const rows = this.db.prepare(`SELECT data FROM events WHERE json_extract(data, '$.action.type') = 'explore' ORDER BY tick`).all() as { data: string }[];
    const allFacts = explorationFacts(rows.map(r => JSON.parse(r.data)));
    const recent = this.recentEvents(6);
    const goal = recent.at(-1)?.learning?.goalAfter || null;
    // Bound model context; prioritize current/target sites, then nearby/recent
    // evidence. The underlying event history is retained in full.
    const priority = (f: { x: number; y: number; lastTick: number }) =>
      (f.x === world.agent.x && f.y === world.agent.y ? -1000000 : 0) +
      (goal && f.x === goal.x && f.y === goal.y ? -1000000 : 0) +
      Math.abs(f.x - world.agent.x) + Math.abs(f.y - world.agent.y) - f.lastTick / Math.max(1, world.tick);
    const facts = allFacts.sort((a, b) => priority(a) - priority(b)).slice(0, 6);
    const recentMoves = recent.filter(e => e.action.type === 'move' && e.experience).map(e => ({ tick: e.tick, from: { x: e.experience!.before.x, y: e.experience!.before.y }, to: { x: e.experience!.after.x, y: e.experience!.after.y }, source: e.cognition?.source || 'unknown' }));
    const immediateReversals = recentMoves.slice(1).filter((m, i) => {
      const p = recentMoves[i];
      return m.tick === p.tick + 1 && m.to.x === p.from.x && m.to.y === p.from.y;
    }).length;
    return { facts, recentMoves, immediateReversals, goal };
  }
  close(): void { this.db.close(); }
}
