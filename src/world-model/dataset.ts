import { createHash } from 'node:crypto';
import { existsSync, readdirSync, statSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  isLocomotionAction,
  naturalDaylight,
  naturalSeason,
  naturalWeather,
  type DaylightPhase,
  type Event,
  type EventActionSource,
  type SeasonKind,
  type WeatherKind,
  type World,
} from '../world/world.ts';
import { resolvePlaceAt } from '../world/frontier.ts';
import { eventHazardDamage, hazardPositionOf } from '../calibration/hazard.ts';
import {
  EmptyTileTracker,
  isValidFoodSniff,
  scoreStepEvent,
} from '../evaluation/step-scorer.ts';
import { classifyObservableTerrain } from './features.ts';
import type {
  DatasetSummary,
  PulseTransitionRecord,
  TransitionDataset,
  TransitionRecord,
  TransitionStateFeatures,
} from './types.ts';

export { classifyObservableTerrain };

function parseSeedFromPath(filePath: string, world: World): number | null {
  if (typeof world.frontier?.seed === 'number' && Number.isFinite(world.frontier.seed)) {
    return world.frontier.seed;
  }
  const match = /seed-(\d+)/i.exec(filePath);
  return match ? Number(match[1]) : null;
}

function safeTableExists(db: DatabaseSync, tableName: string): boolean {
  const row = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name = ? LIMIT 1`).get(tableName);
  return Boolean(row);
}

function resolveSaveIdFromDb(db: DatabaseSync, sqlitePath: string): string {
  if (safeTableExists(db, 'metadata')) {
    const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get('save_id') as { value?: string } | undefined;
    if (row?.value) return row.value;
  }
  return `save_${createHash('sha256').update(`path:${resolve(sqlitePath)}`).digest('hex').slice(0, 12)}`;
}

function inferStepEnvironment(
  world: World,
  event: Event,
  lastEnv: { daylight: DaylightPhase; weather: WeatherKind; season: SeasonKind },
): { daylight: DaylightPhase; weather: WeatherKind; season: SeasonKind } {
  // 优先使用事件 effects.environment 中真实记录的当下天气与昼夜，否则按世界当前环境或自然节律回退。
  const eff = event.effects?.environment;
  if (eff) {
    return {
      daylight: eff.daylight,
      weather: eff.weather,
      season: world.environment?.season ?? lastEnv.season,
    };
  }
  if (world.worldTimeMinutes !== undefined && world.environment) {
    return {
      daylight: world.environment.daylight,
      weather: world.environment.weather,
      season: world.environment.season,
    };
  }
  const season = naturalSeason(event.tick);
  return {
    daylight: naturalDaylight(event.tick),
    weather: naturalWeather(event.tick, season),
    season,
  };
}

export type ExportOptions = {
  rootDir?: string;
  includeClockEvents?: boolean;
};

// 从单个 SQLite 存档无损、只读导出因果零泄漏的 TransitionRecord 与独立脉冲伤害记录。
export function exportTransitionsFromSqlite(
  sqlitePath: string,
  options: ExportOptions = {},
): {
  saveId: string;
  sourceLabel: string;
  seed: number | null;
  isFrontier: boolean;
  clockEnabled: boolean;
  transitions: TransitionRecord[];
  pulses: PulseTransitionRecord[];
} {
  const absPath = resolve(sqlitePath);
  const rootDir = options.rootDir ? resolve(options.rootDir) : process.cwd();
  const sourceLabel = relative(rootDir, absPath) || `${basename(dirname(absPath))}/${basename(absPath)}`;
  const db = new DatabaseSync(absPath, { readOnly: true });
  try {
    if (!safeTableExists(db, 'world') || !safeTableExists(db, 'events')) {
      return {
        saveId: resolveSaveIdFromDb(db, absPath),
        sourceLabel,
        seed: null,
        isFrontier: false,
        clockEnabled: false,
        transitions: [],
        pulses: [],
      };
    }
    const wRow = db.prepare('SELECT tick, state FROM world WHERE id = 1').get() as { tick: number; state: string } | undefined;
    if (!wRow?.state) {
      return {
        saveId: resolveSaveIdFromDb(db, absPath),
        sourceLabel,
        seed: null,
        isFrontier: false,
        clockEnabled: false,
        transitions: [],
        pulses: [],
      };
    }

    const world = JSON.parse(wRow.state) as World;
    const saveId = resolveSaveIdFromDb(db, absPath);
    const seed = parseSeedFromPath(absPath, world);
    const isFrontier = Boolean(world.frontier);
    const clockEnabled = world.worldTimeMinutes !== undefined;

    const eventRows = db.prepare('SELECT data FROM events ORDER BY tick ASC').all() as Array<{ data: string }>;
    const events: Event[] = [];
    for (const r of eventRows) {
      try {
        events.push(JSON.parse(r.data) as Event);
      } catch {
        // 跳过损坏行
      }
    }

    const pulses: PulseTransitionRecord[] = [];
    const pulseTicks = new Set<number>();
    if (safeTableExists(db, 'predator_pulses')) {
      const pRows = db.prepare('SELECT seq, tick, injury FROM predator_pulses WHERE injury IS NOT NULL ORDER BY seq ASC').all() as Array<{ seq: number; tick: number; injury: string }>;
      for (const pr of pRows) {
        try {
          const inj = JSON.parse(pr.injury) as {
            x: number; y: number; energyLoss: number; healthLoss: number; fatal: boolean; outcome: string;
          };
          pulseTicks.add(pr.tick);
          pulses.push({
            id: `${saveId}:pulse:${pr.seq}`,
            saveId,
            sourceLabel,
            seed,
            tick: pr.tick,
            seq: pr.seq,
            isPulse: true,
            x: inj.x,
            y: inj.y,
            energyLoss: inj.energyLoss ?? 0,
            healthLoss: inj.healthLoss ?? 0,
            fatal: Boolean(inj.fatal),
            outcome: inj.outcome ?? '',
          });
        } catch {
          // ignore
        }
      }
    }

    // 严格按时间顺序维护因果记忆（仅使用 < t 时刻的亲历信息）
    const visitCounts = new Map<string, number>();
    const knownHazards = new Set<string>();
    const seenFoodCells = new Set<string>();
    const emptyTracker = new EmptyTileTracker();
    let lastPredatorTick = -999;
    let lastEnv: { daylight: DaylightPhase; weather: WeatherKind; season: SeasonKind } = {
      daylight: world.environment?.daylight ?? 'day',
      weather: world.environment?.weather ?? 'clear',
      season: world.environment?.season ?? 'spring',
    };

    const transitions: TransitionRecord[] = [];
    const firstBefore = events[0]?.experience?.before;
    if (firstBefore) {
      visitCounts.set(`${firstBefore.x},${firstBefore.y}`, 1);
    }

    for (const ev of events) {
      const src: EventActionSource = ev.actionSource ?? ev.cognition?.source ?? 'rule';
      if (src === 'clock' && !options.includeClockEvents) continue;
      const before = ev.experience?.before;
      const after = ev.experience?.after;
      if (!before || !after || !ev.action?.type) continue;

      const fromKey = `${before.x},${before.y}`;
      const destKey = `${after.x},${after.y}`;
      const fromVisits = visitCounts.get(fromKey) ?? 0;
      const destVisits = visitCounts.get(destKey) ?? 0;
      const isNewTile = isLocomotionAction(ev.action) && destVisits === 0;

      const originPlace = resolvePlaceAt(world, before.x, before.y);
      const destPlace = resolvePlaceAt(world, after.x, after.y);
      const onFord = typeof ev.outcome === 'string' && ev.outcome.includes('涉过浅水');
      const originTerrainClass = classifyObservableTerrain(originPlace?.name, false);
      const destTerrainClass = classifyObservableTerrain(destPlace?.name, onFord);

      const env = inferStepEnvironment(world, ev, lastEnv);
      lastEnv = env;

      const recentPredatorThreat = (ev.tick - lastPredatorTick <= 3)
        || pulseTicks.has(ev.tick)
        || pulseTicks.has(ev.tick - 1);

      const state: TransitionStateFeatures = {
        hunger: before.hunger,
        energy: before.energy,
        curiosity: before.curiosity,
        health: before.health ?? 100,
        food: before.food,
        energyZero: before.energy <= 0,
        lowEnergy: before.energy <= 30,
        hungry: before.hunger >= 60,
        starving: before.hunger >= 85,
        satiated: before.hunger < 20,
        actionType: ev.action.type,
        isLocomotion: isLocomotionAction(ev.action),
        isNewTile,
        fromVisits,
        destVisits,
        onFord,
        onCottage: originTerrainClass === 'cottage',
        knownHazardAtOrigin: knownHazards.has(fromKey),
        knownHazardAtDest: knownHazards.has(destKey),
        seenFoodAtOrigin: seenFoodCells.has(fromKey),
        seenEmptyAtOriginRecently: emptyTracker.has(fromKey, ev.tick),
        recentPredatorThreat,
        originTerrainClass,
        destTerrainClass,
        clockEnabled,
        isFrontier,
        daylight: env.daylight,
        weather: env.weather,
        season: env.season,
        cottageLampOn: Boolean(world.environment?.cottageLampOn),
      };

      const hazardDamage = eventHazardDamage(ev);
      const hazardTriggered = Boolean(hazardDamage);
      const foodDelta = after.food - before.food;
      // 严格仅统计 explore（嗅闻/采集）中的真实食物发现，避免把已站在食物上必成的 eat 混入导致 AUC 虚高。
      const foodFound = Boolean(
        ev.action.type === 'explore'
        && (isValidFoodSniff(ev) || foodDelta > 0 || (ev.observation?.foodRemaining ?? 0) > 0),
      );
      const predatorHit = Boolean(ev.effects?.predator || ev.effects?.frontierFauna);
      const exhaustionTriggered = Boolean(ev.effects?.exhaustion);

      const visitedBefore = new Set(visitCounts.keys());
      const emptyBefore = emptyTracker.activeKeys(ev.tick);
      const scored = scoreStepEvent(ev, visitedBefore, emptyBefore);

      transitions.push({
        id: `${saveId}:${ev.tick}`,
        saveId,
        sourceLabel,
        seed,
        worldVersion: ev.worldVersion ?? world.version ?? 2,
        tick: ev.tick,
        isFrontier,
        isPulse: false,
        cognitionSource: src,
        action: structuredClone(ev.action),
        state,
        nextState: {
          x: after.x,
          y: after.y,
          hunger: after.hunger,
          energy: after.energy,
          curiosity: after.curiosity,
          health: after.health ?? 100,
          food: after.food,
        },
        targets: {
          hungerDelta: after.hunger - before.hunger,
          energyDelta: after.energy - before.energy,
          healthDelta: (after.health ?? 100) - (before.health ?? 100),
          curiosityDelta: after.curiosity - before.curiosity,
          foodDelta,
          hazardTriggered,
          foodFound,
          predatorHit,
          exhaustionTriggered,
        },
        ...(ev.effects ? { effects: structuredClone(ev.effects) } : {}),
        outcome: ev.outcome,
        reward: {
          total: scored.reward,
          tag: scored.tag,
          category: scored.category,
        },
      });

      // 更新严格因果记忆（供下一步 tick > t 使用）
      visitCounts.set(destKey, (visitCounts.get(destKey) ?? 0) + 1);
      if (hazardDamage) {
        const hpos = hazardPositionOf(ev);
        if (hpos) knownHazards.add(`${hpos.x},${hpos.y}`);
        else knownHazards.add(fromKey);
      }
      if (ev.observation) {
        const oKey = `${ev.observation.x},${ev.observation.y}`;
        if (ev.observation.foodRemaining > 0) seenFoodCells.add(oKey);
        else seenFoodCells.delete(oKey);
      } else if (ev.effects?.meal) {
        // 刚吃完一份若提示采空则从 seenFood 移除
        if (typeof ev.outcome === 'string' && ev.outcome.includes('还剩 0 份')) {
          seenFoodCells.delete(fromKey);
        } else {
          seenFoodCells.add(fromKey);
        }
      }
      emptyTracker.observeEvent(ev);
      if (predatorHit || ev.effects?.predatorMiss) {
        lastPredatorTick = ev.tick;
      }
    }

    return {
      saveId,
      sourceLabel,
      seed,
      isFrontier,
      clockEnabled,
      transitions,
      pulses,
    };
  } finally {
    db.close();
  }
}

export function discoverProceduralSaves(dataDir: string): string[] {
  const abs = resolve(dataDir);
  if (!existsSync(abs)) return [];
  const out: string[] = [];
  for (const name of readdirSync(abs).sort()) {
    if (!name.startsWith('procedural-seed-')) continue;
    const candidate = join(abs, name, 'deer.sqlite');
    if (existsSync(candidate) && statSync(candidate).isFile()) {
      out.push(candidate);
    }
  }
  return out;
}

export function buildTransitionDataset(
  sqlitePaths: readonly string[],
  options: ExportOptions = {},
): TransitionDataset {
  const allTransitions: TransitionRecord[] = [];
  const allPulses: PulseTransitionRecord[] = [];
  const bySource: Record<string, number> = {};
  const byAction: Record<string, number> = {};
  const saves: DatasetSummary['saves'] = [];

  for (const path of sqlitePaths) {
    const exported = exportTransitionsFromSqlite(path, options);
    if (!exported.transitions.length && !exported.pulses.length) continue;
    allTransitions.push(...exported.transitions);
    allPulses.push(...exported.pulses);
    let hazards = 0;
    let foodFound = 0;
    for (const t of exported.transitions) {
      bySource[t.cognitionSource] = (bySource[t.cognitionSource] || 0) + 1;
      byAction[t.action.type] = (byAction[t.action.type] || 0) + 1;
      if (t.targets.hazardTriggered) hazards += 1;
      if (t.targets.foodFound) foodFound += 1;
    }
    saves.push({
      saveId: exported.saveId,
      sourceLabel: exported.sourceLabel,
      seed: exported.seed,
      isFrontier: exported.isFrontier,
      clockEnabled: exported.clockEnabled,
      transitions: exported.transitions.length,
      pulses: exported.pulses.length,
      hazards,
      foodFound,
    });
  }

  const summary: DatasetSummary = {
    totalSaves: saves.length,
    totalTransitions: allTransitions.length,
    totalPulses: allPulses.length,
    bySource,
    byAction,
    hazardCount: allTransitions.filter(t => t.targets.hazardTriggered).length,
    foodFoundCount: allTransitions.filter(t => t.targets.foodFound).length,
    predatorTurnHitCount: allTransitions.filter(t => t.targets.predatorHit).length,
    exhaustionCount: allTransitions.filter(t => t.targets.exhaustionTriggered).length,
    frontierTransitions: allTransitions.filter(t => t.isFrontier).length,
    coreTransitions: allTransitions.filter(t => !t.isFrontier).length,
    saves,
  };

  return {
    version: 'phase1-v1',
    exportedAt: new Date().toISOString(),
    transitions: allTransitions,
    pulses: allPulses,
    summary,
  };
}

// 时间切分：同一存档内按 tick 升序切分，前 trainRatio 为训练集，后段为未来时间测试集（零未来泄漏）。
export function splitDatasetTemporal(
  records: readonly TransitionRecord[],
  trainRatio = 0.75,
): { train: TransitionRecord[]; test: TransitionRecord[] } {
  const bySave = new Map<string, TransitionRecord[]>();
  for (const r of records) {
    let list = bySave.get(r.saveId);
    if (!list) { list = []; bySave.set(r.saveId, list); }
    list.push(r);
  }
  const train: TransitionRecord[] = [];
  const test: TransitionRecord[] = [];
  for (const list of bySave.values()) {
    list.sort((a, b) => a.tick - b.tick);
    if (list.length < 4) {
      train.push(...list);
      continue;
    }
    const cut = Math.max(1, Math.min(list.length - 1, Math.floor(list.length * trainRatio)));
    train.push(...list.slice(0, cut));
    test.push(...list.slice(cut));
  }
  return { train, test };
}

// 地图 / 种子 OOD 切分：按 saveId 整局隔离，测试集全为训练集从未见过的陌生地图与种子。
export function splitDatasetMapOod(
  records: readonly TransitionRecord[],
  holdoutSaveIds: ReadonlySet<string>,
): { train: TransitionRecord[]; test: TransitionRecord[] } {
  const train: TransitionRecord[] = [];
  const test: TransitionRecord[] = [];
  for (const r of records) {
    if (holdoutSaveIds.has(r.saveId)) test.push(r);
    else train.push(r);
  }
  return { train, test };
}

// 反伪相关地名盲化消融（§10）：把可见地形名称类全部置为 unknown，检验模型是否仅靠地名记忆蒙混。
export function maskTerrainNames(records: readonly TransitionRecord[]): TransitionRecord[] {
  return records.map(r => ({
    ...r,
    state: {
      ...r.state,
      originTerrainClass: 'unknown',
      destTerrainClass: 'unknown',
      onCottage: false,
    },
  }));
}
