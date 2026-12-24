import { existsSync, readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import { MetaBeliefStore } from '../thinking/meta-store.ts';
import { buildTransitionDataset, discoverProceduralSaves } from '../world-model/dataset.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../world-model/tree-model.ts';
import { buildInitialSkillCatalog } from '../skills/catalog.ts';
import { SkillLibrary } from '../skills/library.ts';
import { DEFAULT_EVOLUTION_PATHS } from './bootstrap.ts';
import { defaultAdaptationGateSuite, OnlineAdaptationEngine } from './engine.ts';
import { exportCrossLifeBundle, saveCrossLifeBundle } from './inheritance.ts';
import type { AdaptationCycleReport, SerializedAdaptationRegistry } from './types.ts';

export type AutoEvolveResult = {
  ran: boolean;
  reason: string;
  newStepsDetected: number;
  promoted: boolean;
  previousGeneration: number;
  currentGeneration: number;
  report?: AdaptationCycleReport;
};

export type AutoEvolveOptions = {
  dataDir?: string;
  registryPath?: string;
  bundlePath?: string;
  worldModelPath?: string;
  skillLibraryPath?: string;
  metaPath?: string;
  settings?: Settings;
  minNewSteps?: number;
  gateSteps?: number;
  logger?: (line: string) => void;
};

function quickCountEventsInSqlite(sqlitePath: string): { saveId: string; count: number } | null {
  let db: DatabaseSync | null = null;
  try {
    db = new DatabaseSync(resolve(sqlitePath), { readOnly: true });
    const hasEvents = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='events' LIMIT 1`).get();
    if (!hasEvents) return null;
    const row = db.prepare('SELECT COUNT(*) AS cnt FROM events').get() as { cnt?: number } | undefined;
    const count = Number(row?.cnt ?? 0);
    let saveId = resolve(sqlitePath);
    const hasMeta = db.prepare(`SELECT 1 FROM sqlite_master WHERE type='table' AND name='metadata' LIMIT 1`).get();
    if (hasMeta) {
      const m = db.prepare(`SELECT value FROM metadata WHERE key='save_id'`).get() as { value?: string } | undefined;
      if (m?.value) saveId = m.value;
    }
    return { saveId, count };
  } catch {
    return null;
  } finally {
    db?.close();
  }
}

function discoverAllSaves(dataDir: string): string[] {
  const abs = resolve(dataDir);
  const paths = discoverProceduralSaves(abs);
  for (const extra of ['deer-live.sqlite', 'forest-expedition/deer.sqlite']) {
    const p = resolve(abs, extra);
    if (existsSync(p) && !paths.includes(p)) paths.push(p);
  }
  return paths;
}

function readProcessedCounts(registryPath: string): { counts: Record<string, number>; generation: number } {
  if (!existsSync(registryPath)) return { counts: {}, generation: 0 };
  try {
    const raw = JSON.parse(readFileSync(registryPath, 'utf8')) as SerializedAdaptationRegistry;
    return {
      counts: raw.processedSaveCounts ?? {},
      generation: raw.generation ?? 0,
    };
  } catch {
    return { counts: {}, generation: 0 };
  }
}

function writeProcessedCounts(registryPath: string, counts: Record<string, number>): void {
  if (!existsSync(registryPath)) return;
  try {
    const raw = JSON.parse(readFileSync(registryPath, 'utf8')) as SerializedAdaptationRegistry;
    raw.processedSaveCounts = counts;
    mkdirSync(dirname(registryPath), { recursive: true });
    writeFileSync(registryPath, JSON.stringify(raw, null, 2) + '\n', 'utf8');
  } catch {
    // 忽略次要标记写失败，不阻断启动
  }
}

// 切种子/重开前零命令自动进化钩子：
// 1) 毫秒级扫描 data/ 下各存档新增步数；若不足 minNewSteps（默认 20 步）直接跳过，零延迟；
// 2) 若检测到新存档数据，自动在隔离环境中重训世界模型/自我模型、跑完 §9 八项门禁并升级传承包；
// 3) 无论成功与否均记录已扫描计数，绝不重复卡顿或阻断用户正常启动。
export async function autoEvolveFromNewSavesIfNeeded(options: AutoEvolveOptions = {}): Promise<AutoEvolveResult> {
  const dataDir = resolve(options.dataDir ?? 'data');
  const registryPath = resolve(options.registryPath ?? 'data/adaptation/registry.json');
  const bundlePath = resolve(options.bundlePath ?? DEFAULT_EVOLUTION_PATHS.bundlePath);
  const worldModelPath = resolve(options.worldModelPath ?? DEFAULT_EVOLUTION_PATHS.worldModelPath);
  const skillLibraryPath = resolve(options.skillLibraryPath ?? DEFAULT_EVOLUTION_PATHS.skillLibraryPath);
  const metaPath = resolve(options.metaPath ?? 'data/mind-rsi/best-mind.json');
  const settings = options.settings ?? DEFAULT_SETTINGS;
  const minNewSteps = Math.max(1, options.minNewSteps ?? 20);
  const gateSteps = Math.max(8, options.gateSteps ?? 14);
  const log = options.logger ?? ((line: string) => console.log(line));

  const savePaths = discoverAllSaves(dataDir);
  if (!savePaths.length) {
    return { ran: false, reason: 'no_saves', newStepsDetected: 0, promoted: false, previousGeneration: 0, currentGeneration: 0 };
  }

  const { counts: prevCounts, generation: prevGenHint } = readProcessedCounts(registryPath);
  const currentCounts: Record<string, number> = {};
  let newStepsDetected = 0;

  for (const sp of savePaths) {
    const info = quickCountEventsInSqlite(sp);
    if (!info || info.count <= 0) continue;
    currentCounts[info.saveId] = info.count;
    const prev = prevCounts[info.saveId] ?? 0;
    if (info.count > prev) {
      newStepsDetected += info.count - prev;
    }
  }

  const hasRegistry = existsSync(registryPath);
  if (hasRegistry && newStepsDetected < minNewSteps) {
    return {
      ran: false,
      reason: 'below_threshold',
      newStepsDetected,
      promoted: false,
      previousGeneration: prevGenHint,
      currentGeneration: prevGenHint,
    };
  }
  if (!hasRegistry && Object.values(currentCounts).reduce((a, b) => a + b, 0) < minNewSteps) {
    return {
      ran: false,
      reason: 'insufficient_initial_data',
      newStepsDetected,
      promoted: false,
      previousGeneration: 0,
      currentGeneration: 0,
    };
  }

  const dataset = buildTransitionDataset(savePaths, { rootDir: process.cwd() });
  if (dataset.transitions.length < minNewSteps) {
    return {
      ran: false,
      reason: 'insufficient_transitions',
      newStepsDetected,
      promoted: false,
      previousGeneration: prevGenHint,
      currentGeneration: prevGenHint,
    };
  }

  const metaBeliefs = existsSync(metaPath) ? MetaBeliefStore.load(metaPath).beliefs('active') : [];
  let engine = OnlineAdaptationEngine.load(registryPath, {
    baseSettings: settings,
    bundleOutputPath: bundlePath,
  });

  if (!engine) {
    const existingWm = existsSync(worldModelPath)
      ? EnsembleTreeWorldModel.fromJSON(JSON.parse(readFileSync(worldModelPath, 'utf8')) as SerializedEnsembleTreeModel)
      : null;
    const gen1 = exportCrossLifeBundle({
      generation: 1,
      note: '自动初始化 Gen 1 基线',
      worldModel: existingWm,
    });
    engine = new OnlineAdaptationEngine({
      initialChampion: gen1,
      baseSettings: settings,
      registryPath,
      bundleOutputPath: bundlePath,
    });
  }

  const existingSkills = existsSync(skillLibraryPath)
    ? SkillLibrary.load(skillLibraryPath).list('active')
    : [];
  const candidateSkills = existingSkills.length
    ? existingSkills.map(s => ({ ...structuredClone(s), status: 'candidate' as const }))
    : buildInitialSkillCatalog({ initialStatus: 'candidate' });

  const prevGen = engine.currentGeneration();
  const knownSaveIds = new Set(engine.championBundle().sourceSaveIds);
  const deltaTransitions = dataset.transitions.filter(t => !knownSaveIds.has(t.saveId) || (currentCounts[t.saveId] ?? 0) > (prevCounts[t.saveId] ?? 0));

  const report = await engine.runCycle({
    trigger: 'batch_data',
    note: `启动切种子自动吸收 +${newStepsDetected} 步新经历（累计 ${dataset.summary.totalSaves} 份存档 / ${dataset.transitions.length} 条转移）`,
    newTransitions: deltaTransitions.length ? deltaTransitions : dataset.transitions,
    historicalTransitions: dataset.transitions,
    candidateSkills,
    metaBeliefs,
    sourceSaveIds: dataset.summary.saves.map(s => s.saveId),
    holdoutSpecs: defaultAdaptationGateSuite(gateSteps),
    minNewTransitionsForWorldModel: minNewSteps,
  });

  saveCrossLifeBundle(engine.championBundle(), bundlePath);
  writeProcessedCounts(registryPath, currentCounts);

  if (report.promoted) {
    log(
      `[林栖自进化] 自动吸收 +${newStepsDetected} 步新经历，通过 §9 八项门禁晋升至第 ${report.newGeneration} 代（OOD 得分 ${report.gate.championMetrics.meanScore} → ${report.gate.candidateMetrics.meanScore}，存活率 ${Math.round(report.gate.candidateMetrics.survivalRate * 100)}%），本次新种子已自动承袭最新传承包！`,
    );
  } else {
    log(
      `[林栖自进化] 已检查 +${newStepsDetected} 步新经历，门禁未优于当前冠军，已稳妥保留第 ${report.newGeneration} 代传承包（零退化）。`,
    );
  }

  return {
    ran: true,
    reason: report.promoted ? 'promoted' : 'gate_kept_champion',
    newStepsDetected,
    promoted: report.promoted,
    previousGeneration: prevGen,
    currentGeneration: report.newGeneration,
    report,
  };
}
