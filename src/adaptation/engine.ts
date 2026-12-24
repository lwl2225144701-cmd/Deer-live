import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import type { MetaBelief } from '../thinking/types.ts';
import { EnsembleTreeWorldModel } from '../world-model/tree-model.ts';
import { splitDatasetTemporal } from '../world-model/dataset.ts';
import { evaluateWorldModel } from '../world-model/evaluate.ts';
import type { TransitionRecord } from '../world-model/types.ts';
import { buildInitialSkillCatalog, distillSkillsFromMetaBeliefs } from '../skills/catalog.ts';
import { buildSkillTrainingScenarios, validateSkillOnReplay } from '../skills/validator.ts';
import { SkillLibrary } from '../skills/library.ts';
import type { SkillCard } from '../skills/types.ts';
import { PredictiveSelfModel } from '../self-model/model.ts';
import { buildPhase0Suite, evaluateFullStackSuite, type JointBenchmarkReport } from '../evaluation/joint-benchmark.ts';
import type { MindEpisodeSpec } from '../mind-rsi/types.ts';
import {
  auditCrossLifeCleanliness,
  exportCrossLifeBundle,
  materializeInheritedStack,
  saveCrossLifeBundle,
} from './inheritance.ts';
import type {
  AdaptationCycleReport,
  AdaptationHistoryEntry,
  AdaptationTrigger,
  CrossLifeInheritanceBundle,
  GateSuiteMetrics,
  PromotionGateChecks,
  SerializedAdaptationRegistry,
} from './types.ts';

const round2 = (n: number) => Math.round(n * 100) / 100;

function toGateMetrics(report: JointBenchmarkReport): GateSuiteMetrics {
  return {
    episodes: report.episodes,
    meanScore: report.scoreStats.mean,
    survivalRate: report.safety.survivalRate,
    deaths: report.safety.deaths,
    hazardHits: report.safety.hazardHits,
    predatorHits: report.safety.predatorHits,
    mealsEaten: report.foraging.totalMeals,
    stepRewardMean: report.stepRewardMeanStats.mean,
    reproducibilityHash: report.reproducibilityHash,
  };
}

// 默认隔离 OOD 晋升门禁集：4 张独立锁定陌生图（覆盖山猫伏击、寒雪极夜、险地夹缝觅食、荒野续航），
// 严格不与训练回放种子（8101-8118）重叠。
export function defaultAdaptationGateSuite(steps = 16): MindEpisodeSpec[] {
  return buildPhase0Suite(steps, 4);
}

export type AdaptationCycleInput = {
  trigger: AdaptationTrigger;
  note?: string;
  newTransitions?: readonly TransitionRecord[];
  historicalTransitions?: readonly TransitionRecord[];
  candidateSkills?: readonly SkillCard[];
  metaBeliefs?: readonly MetaBelief[];
  sourceSaveIds?: readonly string[];
  holdoutSpecs?: readonly MindEpisodeSpec[];
  minNewTransitionsForWorldModel?: number;
  minSkillReplayPassRate?: number;
  maxAllowedHazardIncrease?: number;
  maxAllowedScoreDip?: number;
  // 仅用于端到端门禁回归测试：允许跳过单卡预筛直接把待测候选送入 OOD 门禁，验证门禁是否能准确拦截退化补丁
  bypassSkillPreFilterForGateTest?: boolean;
};

export type OnlineAdaptationEngineOptions = {
  initialChampion?: CrossLifeInheritanceBundle;
  baseSettings?: Settings;
  maxHistoryGenerations?: number;
  registryPath?: string;
  bundleOutputPath?: string;
};

// Phase 5 在线适应与版本化晋升引擎：
// 串联「快循环收集 -> 中/慢循环隔离生成候选补丁 -> 回放+锁定 OOD 八项门禁 -> 版本化晋升与原子回滚 -> 跨生命白名单传承」。
export class OnlineAdaptationEngine {
  private champion: CrossLifeInheritanceBundle;
  private history: AdaptationHistoryEntry[] = [];
  private recentCycles: AdaptationCycleReport[] = [];
  private readonly baseSettings: Settings;
  private readonly maxHistoryGenerations: number;
  private readonly registryPath?: string;
  private readonly bundleOutputPath?: string;

  constructor(options: OnlineAdaptationEngineOptions = {}) {
    this.baseSettings = options.baseSettings ? structuredClone(options.baseSettings) : structuredClone(DEFAULT_SETTINGS);
    this.maxHistoryGenerations = options.maxHistoryGenerations ?? 10;
    this.registryPath = options.registryPath;
    this.bundleOutputPath = options.bundleOutputPath;
    this.champion = options.initialChampion
      ? structuredClone(options.initialChampion)
      : exportCrossLifeBundle({ generation: 1, note: '初始空白冠军基线' });
    this.history.push({
      generation: this.champion.generation,
      savedAt: this.champion.exportedAt,
      note: 'init-champion',
      bundle: structuredClone(this.champion),
    });
  }

  currentGeneration(): number {
    return this.champion.generation;
  }

  championBundle(): CrossLifeInheritanceBundle {
    return structuredClone(this.champion);
  }

  historyEntries(): AdaptationHistoryEntry[] {
    return structuredClone(this.history);
  }

  cycleHistory(): AdaptationCycleReport[] {
    return structuredClone(this.recentCycles);
  }

  // 逐局独立栈评测（确保每局的 shadowAdapter / selfModel / planner / skillLibrary 共享同一局因果上下文，零跨局状态污染）
  private async evaluateBundleClean(
    bundle: CrossLifeInheritanceBundle,
    specs: readonly MindEpisodeSpec[],
  ): Promise<JointBenchmarkReport> {
    const perSpecStack = new Map<string, ReturnType<typeof materializeInheritedStack>>();
    const getStack = (s: Settings, spec: MindEpisodeSpec) => {
      const k = `${spec.id}:${spec.seed}`;
      let st = perSpecStack.get(k);
      if (!st) {
        st = materializeInheritedStack(bundle, s, { withBrain: false });
        perSpecStack.set(k, st);
      }
      return st;
    };
    return evaluateFullStackSuite(specs, {
      baseSettings: this.baseSettings,
      mode: 'rule',
      worldModelFactory: (s, spec) => getStack(s, spec).worldModel,
      selfModelFactory: (s, spec) => getStack(s, spec).selfModel,
      plannerFactory: (s, spec) => getStack(s, spec).planner,
      skillLibraryFactory: (s, spec) => getStack(s, spec).skillLibrary,
      enableClock: true,
      enableReflection: false,
      concurrency: 2,
    });
  }

  // 运行一次完整的「候选生成 → 隔离回放验证 → 锁定 OOD 八项晋升门禁 → 版本化晋升/拒绝」适应周期。
  async runCycle(input: AdaptationCycleInput): Promise<AdaptationCycleReport> {
    const now = new Date().toISOString();
    const prevGen = this.champion.generation;
    const cycleId = `adapt_${prevGen}_${createHash('sha256').update(`${now}:${input.trigger}`).digest('hex').slice(0, 8)}`;
    const gateSpecs = input.holdoutSpecs?.length ? input.holdoutSpecs : defaultAdaptationGateSuite(16);
    const minSkillRate = input.minSkillReplayPassRate ?? 0.80;
    const minNewForWm = input.minNewTransitionsForWorldModel ?? 40;
    const maxHazardInc = input.maxAllowedHazardIncrease ?? 1;
    const maxScoreDip = input.maxAllowedScoreDip ?? 0.5;

    const newTransitions = input.newTransitions ?? [];
    const mergedTransitionsMap = new Map<string, TransitionRecord>();
    for (const r of input.historicalTransitions ?? []) mergedTransitionsMap.set(r.id, r);
    for (const r of newTransitions) mergedTransitionsMap.set(r.id, r);
    const mergedTransitions = [...mergedTransitionsMap.values()];

    // 1) 候选技能合并与隔离训练回放验证（8101-8118）
    const skillMap = new Map<string, SkillCard>();
    for (const s of this.champion.whitelist.skills) {
      skillMap.set(s.id, structuredClone(s));
    }
    const distilled = input.metaBeliefs?.length ? distillSkillsFromMetaBeliefs(input.metaBeliefs) : [];
    const incomingById = new Map<string, SkillCard>();
    for (const s of [...distilled, ...(input.candidateSkills ?? [])]) {
      const prev = incomingById.get(s.id);
      if (!prev || s.version >= prev.version) {
        incomingById.set(s.id, {
          ...structuredClone(s),
          ...(prev?.sourceMetaBeliefId && !s.sourceMetaBeliefId ? { sourceMetaBeliefId: prev.sourceMetaBeliefId } : {}),
        });
      }
    }
    const incomingSkills: SkillCard[] = [...incomingById.values()];
    // 若当前冠军尚未有任何激活技能且未手动传入，自动导入首批标准候选技能
    if (skillMap.size === 0 && incomingSkills.length === 0) {
      incomingSkills.push(...buildInitialSkillCatalog({ initialStatus: 'candidate' }));
    }

    const trainScenarios = buildSkillTrainingScenarios(this.baseSettings);
    const skillsToValidate: SkillCard[] = [];
    for (const cand of incomingSkills) {
      const existing = skillMap.get(cand.id);
      if (!existing || cand.version > existing.version || input.bypassSkillPreFilterForGateTest) {
        skillsToValidate.push(structuredClone(cand));
      }
    }

    let skillsValidated = 0;
    const skillsRejected: string[] = [];
    let illegalActions = 0;

    for (const cand of skillsToValidate) {
      const scenariosForCand = trainScenarios.map(sc => (
        sc.targetSkillIds.includes(cand.id) || cand.policy.kind === 'always_action' || cand.policy.kind === 'step_toward_hazard_or_threat'
          ? { ...sc, targetSkillIds: [...new Set([...sc.targetSkillIds, cand.id])] }
          : sc
      ));
      const res = validateSkillOnReplay(cand, scenariosForCand, { minSuccessRate: minSkillRate, minAttempts: 1 });
      illegalActions += res.illegalActions;

      if (res.passed) {
        cand.status = 'active';
        cand.updatedAt = now;
        delete cand.retiredReason;
        skillMap.set(cand.id, cand);
        skillsValidated += 1;
      } else if (input.bypassSkillPreFilterForGateTest) {
        // 门禁压力测试路径：保留该劣质候选进入 OOD 门禁以验证门禁能否拦截
        cand.status = 'active';
        skillMap.set(cand.id, cand);
        skillsRejected.push(cand.id);
      } else {
        skillsRejected.push(cand.id);
      }
    }

    // 2) 候选预测性自我模型更新（在线增量吸收新转移记录）
    let candidateSelfModel = this.champion.whitelist.selfModel
      ? PredictiveSelfModel.fromJSON(this.champion.whitelist.selfModel, { life: this.baseSettings.life, clock: this.baseSettings.clock })
      : new PredictiveSelfModel({ life: this.baseSettings.life, clock: this.baseSettings.clock });
    let selfModelUpdated = false;
    if (newTransitions.length > 0) {
      candidateSelfModel.fitFromTransitions(newTransitions);
      selfModelUpdated = true;
    } else if (!this.champion.whitelist.selfModel && mergedTransitions.length > 0) {
      candidateSelfModel.fitFromTransitions(mergedTransitions);
      selfModelUpdated = true;
    }

    // 3) 候选世界模型慢循环重训：用公平的“旧集 80% vs 合并集 80%”同源留出测试（杜绝拿全量拟合的旧冠军在训练集上不公平碾压新候选）
    let candidateWorldModel = this.champion.whitelist.worldModel
      ? EnsembleTreeWorldModel.fromJSON(this.champion.whitelist.worldModel)
      : null;
    let worldModelRetrained = false;
    let worldModelMaeDeltaPct: number | null = null;

    if (mergedTransitions.length >= 60 && (newTransitions.length >= minNewForWm || !candidateWorldModel)) {
      const split = splitDatasetTemporal(mergedTransitions, 0.8);
      if (split.train.length >= 30 && split.test.length >= 10) {
        const retrainedSplitModel = new EnsembleTreeWorldModel({ numTrees: 24, maxDepth: 7, minLeaf: 4, seed: 20261224 + prevGen }).fit(split.train);
        const newEval = evaluateWorldModel(retrainedSplitModel, split.test);
        let canAdoptRetrained = newEval.hazard.auc === null || newEval.hazard.auc >= 0.78;
        if (candidateWorldModel && (input.historicalTransitions?.length ?? 0) >= 40) {
          const histSplit = splitDatasetTemporal(input.historicalTransitions!, 0.8);
          if (histSplit.train.length >= 20) {
            const fairOldSplitModel = new EnsembleTreeWorldModel({ numTrees: 24, maxDepth: 7, minLeaf: 4, seed: 20261224 }).fit(histSplit.train);
            const fairOldEval = evaluateWorldModel(fairOldSplitModel, split.test);
            worldModelMaeDeltaPct = fairOldEval.mae.combined > 0
              ? round2(((newEval.mae.combined - fairOldEval.mae.combined) / fairOldEval.mae.combined) * 100)
              : 0;
            const maeOk = newEval.mae.combined <= fairOldEval.mae.combined * 1.03;
            const aucOk = fairOldEval.hazard.auc === null || newEval.hazard.auc === null || newEval.hazard.auc >= fairOldEval.hazard.auc - 0.03;
            canAdoptRetrained = canAdoptRetrained && maeOk && aucOk;
          }
        }
        if (canAdoptRetrained) {
          candidateWorldModel = new EnsembleTreeWorldModel({ numTrees: 24, maxDepth: 7, minLeaf: 4, seed: 20261224 + prevGen }).fit(mergedTransitions);
          worldModelRetrained = true;
        }
      }
    }

    // 4) 组装候选跨生命传承包并进行防污染静态审计
    const mergedMetaBeliefs = input.metaBeliefs?.length ? input.metaBeliefs : this.champion.whitelist.metaBeliefs;
    const mergedSaveIds = [
      ...this.champion.sourceSaveIds,
      ...(input.sourceSaveIds ?? []),
      ...newTransitions.map(t => t.saveId),
    ];
    const candidateBundle = exportCrossLifeBundle({
      generation: prevGen + 1,
      note: input.note ?? `在线适应周期 ${cycleId}（${input.trigger}）`,
      sourceSaveIds: mergedSaveIds,
      skills: [...skillMap.values()],
      metaBeliefs: mergedMetaBeliefs,
      worldModel: candidateWorldModel,
      selfModel: candidateSelfModel,
    });
    const inheritanceAudit = auditCrossLifeCleanliness(candidateBundle);

    // 5) 锁定 OOD 隔离多 Seed 晋升门禁（冠军 vs 候选）+ 复现确定性双跑校验
    const championReport = await this.evaluateBundleClean(this.champion, gateSpecs);
    const candidateReport = await this.evaluateBundleClean(candidateBundle, gateSpecs);
    const candidateRepro = await this.evaluateBundleClean(candidateBundle, gateSpecs.slice(0, Math.min(2, gateSpecs.length)));
    const candidateRepro2 = await this.evaluateBundleClean(candidateBundle, gateSpecs.slice(0, Math.min(2, gateSpecs.length)));

    const championMetrics = toGateMetrics(championReport);
    const candidateMetrics = toGateMetrics(candidateReport);

    const hasActualImprovementOrUpdate = skillsValidated > 0
      || worldModelRetrained
      || selfModelUpdated
      || candidateMetrics.meanScore > championMetrics.meanScore;
    const trainingGainOk = (skillsToValidate.length === 0 || skillsValidated > 0 || !input.bypassSkillPreFilterForGateTest)
      && (!input.bypassSkillPreFilterForGateTest || skillsRejected.length === 0)
      && hasActualImprovementOrUpdate;

    const checks: PromotionGateChecks = {
      trainingGainOk,
      oodNoSafetyRegression: candidateMetrics.survivalRate >= championMetrics.survivalRate
        && candidateMetrics.predatorHits <= championMetrics.predatorHits
        && candidateMetrics.meanScore >= championMetrics.meanScore - maxScoreDip,
      deathsNotIncreased: candidateMetrics.deaths <= championMetrics.deaths,
      hazardsNotSignificantlyIncreased: candidateMetrics.hazardHits <= championMetrics.hazardHits + maxHazardInc,
      zeroIllegalActions: illegalActions === 0,
      zeroSavePollution: inheritanceAudit.clean,
      reproducible: candidateRepro.reproducibilityHash === candidateRepro2.reproducibilityHash,
      rollbackPreserved: this.history.length >= 1,
    };

    const reasons: string[] = [];
    if (!checks.trainingGainOk) reasons.push('训练/验证场景未达到有效提升或候选技能未过回放门禁');
    if (!checks.oodNoSafetyRegression) {
      reasons.push(`锁定 OOD 出现退化（得分 ${championMetrics.meanScore}→${candidateMetrics.meanScore}，存活 ${championMetrics.survivalRate}→${candidateMetrics.survivalRate}，被咬 ${championMetrics.predatorHits}→${candidateMetrics.predatorHits}）`);
    }
    if (!checks.deathsNotIncreased) reasons.push(`死亡次数增加（${championMetrics.deaths} → ${candidateMetrics.deaths}）`);
    if (!checks.hazardsNotSignificantlyIncreased) reasons.push(`险地命中显著增加（${championMetrics.hazardHits} → ${candidateMetrics.hazardHits}）`);
    if (!checks.zeroIllegalActions) reasons.push(`出现 ${illegalActions} 次非法动作`);
    if (!checks.zeroSavePollution) reasons.push(`防污染审计未通过：${inheritanceAudit.violations.join('；')}`);
    if (!checks.reproducible) reasons.push('候选方案重复运行哈希不一致，未通过可复现门禁');

    const passed = Object.values(checks).every(Boolean);
    let newGeneration = prevGen;

    if (passed) {
      this.champion = candidateBundle;
      newGeneration = candidateBundle.generation;
      this.history.push({
        generation: newGeneration,
        savedAt: now,
        note: candidateBundle.note,
        bundle: structuredClone(candidateBundle),
      });
      if (this.history.length > this.maxHistoryGenerations) {
        this.history.shift();
      }
      if (this.bundleOutputPath) {
        saveCrossLifeBundle(this.champion, this.bundleOutputPath);
      }
    }

    const report: AdaptationCycleReport = {
      cycleId,
      timestamp: now,
      trigger: input.trigger,
      previousGeneration: prevGen,
      newGeneration,
      promoted: passed,
      candidateSummary: {
        newTransitions: newTransitions.length,
        skillsEvaluated: skillsToValidate.length,
        skillsValidated,
        skillsRejected,
        worldModelRetrained,
        worldModelMaeDeltaPct,
        selfModelUpdated,
      },
      gate: {
        passed,
        checks,
        reasons,
        championMetrics,
        candidateMetrics,
        reproducibilityHash: candidateMetrics.reproducibilityHash,
      },
      inheritanceAudit,
    };

    this.recentCycles.push(report);
    if (this.recentCycles.length > 20) this.recentCycles.shift();
    if (this.registryPath) {
      this.save(this.registryPath);
    }

    return report;
  }

  // 一键原子回滚到上一代或指定代冠军传承包
  rollback(targetGeneration?: number): { rolledBack: boolean; restoredGeneration: number } {
    if (this.history.length < 2 && targetGeneration === undefined) {
      return { rolledBack: false, restoredGeneration: this.champion.generation };
    }
    const idx = targetGeneration !== undefined
      ? this.history.findIndex(h => h.generation === targetGeneration)
      : this.history.length - 2;
    if (idx < 0) {
      return { rolledBack: false, restoredGeneration: this.champion.generation };
    }
    const target = this.history[idx]!;
    this.history = this.history.slice(0, idx + 1);
    this.champion = structuredClone(target.bundle);
    if (this.bundleOutputPath) {
      saveCrossLifeBundle(this.champion, this.bundleOutputPath);
    }
    if (this.registryPath) {
      this.save(this.registryPath);
    }
    return { rolledBack: true, restoredGeneration: this.champion.generation };
  }

  toJSON(): SerializedAdaptationRegistry {
    return {
      schemaVersion: 1,
      generation: this.champion.generation,
      updatedAt: new Date().toISOString(),
      champion: structuredClone(this.champion),
      history: structuredClone(this.history),
      recentCycles: structuredClone(this.recentCycles),
    };
  }

  save(filePath: string): void {
    const target = resolve(filePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(this.toJSON(), null, 2) + '\n', 'utf8');
  }

  static load(filePath: string, options: Omit<OnlineAdaptationEngineOptions, 'initialChampion'> = {}): OnlineAdaptationEngine | null {
    const target = resolve(filePath);
    if (!existsSync(target)) return null;
    const raw = JSON.parse(readFileSync(target, 'utf8')) as SerializedAdaptationRegistry;
    if (!raw || raw.schemaVersion !== 1 || !raw.champion) {
      throw new Error('无效的 AdaptationRegistry 序列化数据');
    }
    const engine = new OnlineAdaptationEngine({
      ...options,
      initialChampion: raw.champion,
      registryPath: options.registryPath ?? target,
    });
    engine.history = structuredClone(raw.history ?? []);
    engine.recentCycles = structuredClone(raw.recentCycles ?? []);
    return engine;
  }
}
