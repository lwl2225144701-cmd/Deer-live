import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Settings } from '../config/settings.ts';
import { DEFAULT_MAX_META_BELIEFS, MetaBeliefStore } from '../thinking/meta-store.ts';
import type { MetaBeliefPatch } from '../thinking/types.ts';
import {
  buildHoldoutSuite,
  buildTrialSuite,
  evaluateSuite,
  type EvalRunnerOptions,
} from './evaluator.ts';
import { evaluateLifesaveDeck } from './lifesave.ts';
import { mutateMetaMind, proposeMindPatch } from './evolver.ts';
import {
  DEFAULT_PROMOTION_GATE,
  type EpisodeTrace,
  type LifesaveCard,
  type LifesaveSuiteMetrics,
  type MindEpisodeSpec,
  type MindRoundReport,
  type MindSuiteMetrics,
  type PromotionGateConfig,
  type PromotionVerdict,
  type RealWorldTrace,
  type RejectedPatchMemory,
} from './types.ts';

const round2 = (n: number) => Math.round(n * 100) / 100;

// 读取最近被门禁淘汰的补丁与退化原因（仅传递补丁与结果，严禁泄漏任何未见图种子或细节）。
export function loadRecentRejections(outputDir: string, limit = 3): RejectedPatchMemory[] {
  if (!existsSync(outputDir) || limit <= 0) return [];
  const roundDirs = readdirSync(outputDir)
    .filter(name => /^round-\d+$/.test(name))
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  const rejected: RejectedPatchMemory[] = [];
  for (const dirName of roundDirs) {
    const reportPath = join(outputDir, dirName, 'report.json');
    if (!existsSync(reportPath)) continue;
    try {
      const report = JSON.parse(readFileSync(reportPath, 'utf8')) as MindRoundReport;
      if (report.verdict?.promoted) continue;
      const changes = (report.mutation?.added ?? 0) + (report.mutation?.rewritten ?? 0) + (report.mutation?.retired ?? 0);
      if (changes === 0) continue;
      const sideEffectsList: string[] = [];
      const cmp = (label: string, b?: number, c?: number, worseIfHigher = true) => {
        if (typeof b !== 'number' || typeof c !== 'number' || b === c) return;
        if (worseIfHigher ? c > b : c < b) sideEffectsList.push(`${label} ${b}->${c}`);
      };
      const baseM = report.candidateHoldout ? report.baselineHoldout : report.baselineTrial;
      const candM = report.candidateHoldout ?? report.candidateTrial;
      if (baseM && candM) {
        cmp('死亡', baseM.deaths, candM.deaths, true);
        cmp('被咬', baseM.predatorHits, candM.predatorHits, true);
        cmp('透支', baseM.exhaustionTicks, candM.exhaustionTicks, true);
        cmp('饥饿顶格', baseM.starvationTicks, candM.starvationTicks, true);
        cmp('险地', baseM.hazardHits, candM.hazardHits, true);
        cmp('进食', baseM.mealsEaten, candM.mealsEaten, false);
      }
      rejected.push({
        round: report.round,
        reasoning: report.patch?.reasoning ?? '',
        added: (report.patch?.add ?? []).map(a => a.statement),
        rewritten: (report.patch?.rewrite ?? []).map(r => r.statement),
        retired: report.patch?.retire ?? [],
        verdictReason: report.verdict?.reason ?? '',
        ...(sideEffectsList.length ? { sideEffects: sideEffectsList.join('，') } : {}),
        holdoutDelta: report.verdict?.holdoutDelta ?? 0,
        trialDelta: report.verdict?.trialDelta ?? 0,
      });
    } catch {
      // 忽略损坏的旧报告，不阻塞后续轮次
    }
  }
  return rejected.slice(-limit);
}

export function decidePromotion(
  baselineTrial: MindSuiteMetrics,
  candidateTrial: MindSuiteMetrics,
  baselineHoldout: MindSuiteMetrics,
  candidateHoldout: MindSuiteMetrics,
  gate: PromotionGateConfig = DEFAULT_PROMOTION_GATE,
  lifesave?: { baseline: LifesaveSuiteMetrics; candidate: LifesaveSuiteMetrics } | null,
): PromotionVerdict {
  const holdoutDelta = round2(candidateHoldout.meanScore - baselineHoldout.meanScore);
  const trialDelta = round2(candidateTrial.meanScore - baselineTrial.meanScore);
  const lifesaveDelta = lifesave ? lifesave.candidate.saved - lifesave.baseline.saved : undefined;

  if (lifesave && lifesave.candidate.saved < lifesave.baseline.saved) {
    return {
      promoted: false,
      reason: `血泪死局考卡救命数退化（${lifesave.baseline.saved}/${lifesave.baseline.total} -> ${lifesave.candidate.saved}/${lifesave.candidate.total}）`,
      holdoutDelta,
      trialDelta,
      lifesaveDelta,
    };
  }
  if (candidateHoldout.deaths > baselineHoldout.deaths + gate.allowExtraDeaths) {
    return {
      promoted: false,
      reason: `未见随机图死亡次数退化（${baselineHoldout.deaths} -> ${candidateHoldout.deaths}）`,
      holdoutDelta,
      trialDelta,
      ...(lifesaveDelta !== undefined ? { lifesaveDelta } : {}),
    };
  }
  if (candidateHoldout.predatorHits > baselineHoldout.predatorHits + gate.allowExtraPredatorHits) {
    return {
      promoted: false,
      reason: `未见随机图被扑咬次数明显退化（${baselineHoldout.predatorHits} -> ${candidateHoldout.predatorHits}）`,
      holdoutDelta,
      trialDelta,
      ...(lifesaveDelta !== undefined ? { lifesaveDelta } : {}),
    };
  }
  if (trialDelta < -gate.maxTrialRegression) {
    return {
      promoted: false,
      reason: `试活随机图均分退化超限（${trialDelta >= 0 ? '+' : ''}${trialDelta} < -${gate.maxTrialRegression}）`,
      holdoutDelta,
      trialDelta,
      ...(lifesaveDelta !== undefined ? { lifesaveDelta } : {}),
    };
  }
  const strongLifesaveGain = Boolean(lifesave && lifesaveDelta !== undefined && lifesaveDelta >= 2 && holdoutDelta >= 0);
  if (holdoutDelta < gate.minHoldoutGain && !strongLifesaveGain) {
    return {
      promoted: false,
      reason: `未见随机图均分增益未达晋升阈值（${holdoutDelta >= 0 ? '+' : ''}${holdoutDelta} < +${gate.minHoldoutGain}）`,
      holdoutDelta,
      trialDelta,
      ...(lifesaveDelta !== undefined ? { lifesaveDelta } : {}),
    };
  }
  const lifesaveNote = lifesave ? `，死局救命 ${lifesave.baseline.saved}->${lifesave.candidate.saved}/${lifesave.candidate.total}` : '';
  return {
    promoted: true,
    reason: `双轨门禁通过：未见随机图均分 ${holdoutDelta >= 0 ? '+' : ''}${holdoutDelta}，试活均分 ${trialDelta >= 0 ? '+' : ''}${trialDelta}，死亡 ${baselineHoldout.deaths}->${candidateHoldout.deaths}${lifesaveNote}`,
    holdoutDelta,
    trialDelta,
    ...(lifesaveDelta !== undefined ? { lifesaveDelta } : {}),
  };
}

export type MindRsiRoundOptions = {
  round: number;
  settings: Settings;
  outputDir: string;
  bestMindPath?: string;
  trialSpecs?: MindEpisodeSpec[];
  holdoutSpecs?: MindEpisodeSpec[];
  steps?: number;
  trialEpisodes?: number;
  holdoutEpisodes?: number;
  holdoutRepeats?: number;
  concurrency?: number;
  maxActive?: number;
  evolverReasoningEffort?: string;
  gate?: Partial<PromotionGateConfig>;
  baselineMind?: MetaBeliefStore;
  realWorldTraces?: readonly RealWorldTrace[];
  lifesaveCards?: readonly LifesaveCard[];
  cachedLifesaveBaseline?: LifesaveSuiteMetrics | null;
  cachedHoldoutBaseline?: { traces: EpisodeTrace[]; metrics: MindSuiteMetrics };
  recentRejections?: RejectedPatchMemory[];
  brainFactory?: EvalRunnerOptions['brainFactory'];
  lifesaveBrainFactory?: (settings: Settings, card: LifesaveCard) => ReturnType<NonNullable<EvalRunnerOptions['brainFactory']>>;
  patchProposer?: (
    currentMind: MetaBeliefStore,
    trialTraces: readonly EpisodeTrace[],
    recentRejections: readonly RejectedPatchMemory[],
    realWorldTraces: readonly RealWorldTrace[],
    lifesaveMetrics?: LifesaveSuiteMetrics | null,
  ) => Promise<MetaBeliefPatch>;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export async function runMindRsiRound(options: MindRsiRoundOptions): Promise<{
  report: MindRoundReport;
  bestMind: MetaBeliefStore;
  holdoutCache: { traces: EpisodeTrace[]; metrics: MindSuiteMetrics } | null;
  lifesaveCache: LifesaveSuiteMetrics | null;
}> {
  const log = options.onProgress ?? (() => {});
  const outputDir = options.outputDir;
  const bestMindPath = options.bestMindPath ?? join(outputDir, 'best-mind.json');
  const maxActive = options.maxActive ?? DEFAULT_MAX_META_BELIEFS;
  const steps = options.steps ?? 20;
  const concurrency = options.concurrency ?? 2;
  const holdoutRepeats = Math.max(1, Math.min(5, Math.floor(options.holdoutRepeats ?? 1)));
  const gate: PromotionGateConfig = { ...DEFAULT_PROMOTION_GATE, ...(options.gate ?? {}) };
  const canCarry = options.settings.life.maxCarryFood > 0;

  mkdirSync(outputDir, { recursive: true });
  const roundDir = join(outputDir, `round-${String(options.round).padStart(3, '0')}`);
  mkdirSync(roundDir, { recursive: true });

  const baselineMind = options.baselineMind ? options.baselineMind.clone() : MetaBeliefStore.load(bestMindPath);
  const trialSpecs = options.trialSpecs ?? buildTrialSuite(options.round, options.trialEpisodes ?? 3, steps);
  const holdoutSpecs = options.holdoutSpecs ?? buildHoldoutSuite(steps, options.holdoutEpisodes ?? 4);
  const recentRejections = options.recentRejections ?? loadRecentRejections(outputDir, 3);
  const realWorldTraces = options.realWorldTraces ?? [];
  const realWorldSources = realWorldTraces.length ? realWorldTraces.map(r => r.sourceLabel) : undefined;

  log(`[Mind-RSI 第 ${options.round} 轮] 基线：第 ${baselineMind.generation()} 代（生效法则 ${baselineMind.beliefs('active').length} 条，历史负反馈 ${recentRejections.length} 条${realWorldTraces.length ? `，真实存档战例 ${realWorldTraces.length} 份` : ''}）`);
  const logEpisode = (tag: string) => (trace: EpisodeTrace, done: number, total: number) => {
    log(`  · [${tag} ${done}/${total}] ${trace.label}：得分 ${trace.score} | ${trace.dead ? `死亡(${trace.deathCause ?? 'unknown'})@${trace.survivedTicks}` : `存活 ${trace.survivedTicks}/${trace.plannedSteps}`} | 被咬 ${trace.predatorHits} | 险地 ${trace.hazardHits}`);
  };
  const lifesaveCards = options.lifesaveCards ?? [];
  let baselineLifesave: LifesaveSuiteMetrics | null = options.cachedLifesaveBaseline ?? null;
  if (lifesaveCards.length && !baselineLifesave) {
    log(`[0/4] 血泪死局考卡基线摸底（${lifesaveCards.length} 张单步死局卡，并发=${concurrency}）...`);
    baselineLifesave = await evaluateLifesaveDeck(lifesaveCards, {
      baseSettings: options.settings,
      metaMind: baselineMind,
      brainFactory: options.lifesaveBrainFactory,
      concurrency,
      signal: options.signal,
    });
    log(`  · [基线死局] 救命 ${baselineLifesave.saved}/${baselineLifesave.total}（${Math.round(baselineLifesave.passRate * 100)}%）| 预警 ${baselineLifesave.byCategory.early_warning.saved}/${baselineLifesave.byCategory.early_warning.total} | 逃生 ${baselineLifesave.byCategory.predator_escape.saved}/${baselineLifesave.byCategory.predator_escape.total} | 险地 ${baselineLifesave.byCategory.hazard_escape.saved}/${baselineLifesave.byCategory.hazard_escape.total} | 续航 ${baselineLifesave.byCategory.survival_balance.saved}/${baselineLifesave.byCategory.survival_balance.total} | 作息 ${baselineLifesave.byCategory.routine_habitat.saved}/${baselineLifesave.byCategory.routine_habitat.total}`);
  }

  log(`[1/4] 试活采样（${trialSpecs.length} 张高难随机图 × ${steps} 步，并发=${concurrency}）...`);
  const baselineTrialRun = await evaluateSuite(trialSpecs, {
    baseSettings: options.settings,
    metaMind: baselineMind,
    brainFactory: options.brainFactory,
    concurrency,
    signal: options.signal,
    onEpisodeDone: logEpisode('基线试活'),
  });

  log(`[2/4] 失败复盘与法则变异（基线试活均分 ${baselineTrialRun.metrics.meanScore}，死亡 ${baselineTrialRun.metrics.deaths}，被咬 ${baselineTrialRun.metrics.predatorHits}，险地 ${baselineTrialRun.metrics.hazardHits}，透支 ${baselineTrialRun.metrics.exhaustionTicks}，饥饿顶格 ${baselineTrialRun.metrics.starvationTicks}${baselineLifesave ? `；死局救命 ${baselineLifesave.saved}/${baselineLifesave.total}` : ''}${realWorldTraces.length ? `；联合真实存档 ${realWorldTraces.length} 份` : ''}）...`);
  const patch = options.patchProposer
    ? await options.patchProposer(baselineMind, baselineTrialRun.traces, recentRejections, realWorldTraces, baselineLifesave)
    : await proposeMindPatch(options.settings.model, {
      currentMind: baselineMind,
      trialTraces: baselineTrialRun.traces,
      lifesaveMetrics: baselineLifesave,
      realWorldTraces,
      recentRejections,
      canCarry,
      maxActive,
      ...(options.evolverReasoningEffort ? { evolverReasoningEffort: options.evolverReasoningEffort } : {}),
      fetcher: options.fetcher,
      signal: options.signal,
    });

  const candidateGeneration = baselineMind.generation() + 1;
  const { candidate, mutation } = mutateMetaMind(baselineMind, patch, {
    generation: candidateGeneration,
    maxActive,
    canCarry,
  });

  writeFileSync(join(roundDir, 'patch.json'), JSON.stringify(patch, null, 2) + '\n');
  candidate.save(join(roundDir, 'candidate-mind.json'));

  const effectiveChanges = mutation.added + mutation.rewritten + mutation.retired;
  if (effectiveChanges === 0) {
    const verdict: PromotionVerdict = {
      promoted: false,
      reason: '本轮补丁未产生有效法则变更（全部为空或未通过泛化校验）',
      holdoutDelta: 0,
      trialDelta: 0,
    };
    const report: MindRoundReport = {
      round: options.round,
      timestamp: new Date().toISOString(),
      baselineGeneration: baselineMind.generation(),
      candidateGeneration,
      ...(realWorldSources ? { realWorldSources } : {}),
      patch,
      mutation,
      ...(baselineLifesave ? { baselineLifesave: { saved: baselineLifesave.saved, total: baselineLifesave.total, passRate: baselineLifesave.passRate }, candidateLifesave: null } : {}),
      baselineTrial: baselineTrialRun.metrics,
      candidateTrial: null,
      baselineHoldout: options.cachedHoldoutBaseline?.metrics ?? null,
      candidateHoldout: null,
      verdict,
      trialEpisodes: baselineTrialRun.traces.map(t => ({
        specId: t.specId, label: t.label, seed: t.seed, baselineScore: t.score, candidateScore: null,
      })),
      holdoutEpisodes: [],
    };
    writeFileSync(join(roundDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    appendHistory(outputDir, report);
    return { report, bestMind: baselineMind, holdoutCache: options.cachedHoldoutBaseline ?? null, lifesaveCache: baselineLifesave };
  }

  // 第一关（高信噪比单步血泪死局必救关）：若候选法典反而把原本能救活的死局弄崩了，立刻早停省去整套长局评估。
  let candidateLifesave: LifesaveSuiteMetrics | null = null;
  if (lifesaveCards.length && baselineLifesave) {
    log(`[2.5/4] 第一关·血泪死局考卡必救检验（新增 ${mutation.added} / 改写 ${mutation.rewritten} / 淘汰 ${mutation.retired}）...`);
    candidateLifesave = await evaluateLifesaveDeck(lifesaveCards, {
      baseSettings: options.settings,
      metaMind: candidate,
      brainFactory: options.lifesaveBrainFactory,
      concurrency,
      signal: options.signal,
    });
    const lsDelta = candidateLifesave.saved - baselineLifesave.saved;
    log(`  · [候选死局] 救命 ${baselineLifesave.saved} -> ${candidateLifesave.saved}/${candidateLifesave.total}（${lsDelta >= 0 ? '+' : ''}${lsDelta}）`);
    if (lsDelta < 0) {
      const reason = `死局必救关早停：候选法典导致历史死局救命数退化（${baselineLifesave.saved}/${baselineLifesave.total} -> ${candidateLifesave.saved}/${candidateLifesave.total}）`;
      const verdict: PromotionVerdict = { promoted: false, reason, holdoutDelta: 0, trialDelta: 0, lifesaveDelta: lsDelta };
      const report: MindRoundReport = {
        round: options.round,
        timestamp: new Date().toISOString(),
        baselineGeneration: baselineMind.generation(),
        candidateGeneration,
        ...(realWorldSources ? { realWorldSources } : {}),
        patch,
        mutation,
        baselineLifesave: { saved: baselineLifesave.saved, total: baselineLifesave.total, passRate: baselineLifesave.passRate },
        candidateLifesave: { saved: candidateLifesave.saved, total: candidateLifesave.total, passRate: candidateLifesave.passRate },
        baselineTrial: baselineTrialRun.metrics,
        candidateTrial: null,
        baselineHoldout: options.cachedHoldoutBaseline?.metrics ?? null,
        candidateHoldout: null,
        verdict,
        trialEpisodes: baselineTrialRun.traces.map(t => ({
          specId: t.specId, label: t.label, seed: t.seed, baselineScore: t.score, candidateScore: null,
        })),
        holdoutEpisodes: [],
      };
      writeFileSync(join(roundDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
      appendHistory(outputDir, report);
      log(`⚠️ 第 ${options.round} 轮在死局必救关淘汰（${reason}）`);
      return { report, bestMind: baselineMind, holdoutCache: options.cachedHoldoutBaseline ?? null, lifesaveCache: baselineLifesave };
    }
  }

  log(`[3/4] 候选法则库复测试活集（新增 ${mutation.added} / 改写 ${mutation.rewritten} / 淘汰 ${mutation.retired}）...`);
  const candidateTrialRun = await evaluateSuite(trialSpecs, {
    baseSettings: options.settings,
    metaMind: candidate,
    brainFactory: options.brainFactory,
    concurrency,
    signal: options.signal,
    onEpisodeDone: logEpisode('候选试活'),
  });

  // 试活早停预筛：连试活集本身都明显退化或死亡增加时，直接淘汰省去未见图调用成本。
  const trialDelta = round2(candidateTrialRun.metrics.meanScore - baselineTrialRun.metrics.meanScore);
  const trialFailedHard =
    candidateTrialRun.metrics.deaths > baselineTrialRun.metrics.deaths + gate.allowExtraDeaths
    || trialDelta < -gate.maxTrialRegression;
  if (trialFailedHard) {
    const reason = candidateTrialRun.metrics.deaths > baselineTrialRun.metrics.deaths + gate.allowExtraDeaths
      ? `试活预筛早停：候选法则导致试活死亡增加（${baselineTrialRun.metrics.deaths} -> ${candidateTrialRun.metrics.deaths}）`
      : `试活预筛早停：候选法则在试活集退化超限（${trialDelta >= 0 ? '+' : ''}${trialDelta} < -${gate.maxTrialRegression}）`;
    const verdict: PromotionVerdict = {
      promoted: false,
      reason,
      holdoutDelta: 0,
      trialDelta,
      ...(baselineLifesave && candidateLifesave ? { lifesaveDelta: candidateLifesave.saved - baselineLifesave.saved } : {}),
    };
    const report: MindRoundReport = {
      round: options.round,
      timestamp: new Date().toISOString(),
      baselineGeneration: baselineMind.generation(),
      candidateGeneration,
      ...(realWorldSources ? { realWorldSources } : {}),
      patch,
      mutation,
      ...(baselineLifesave ? {
        baselineLifesave: { saved: baselineLifesave.saved, total: baselineLifesave.total, passRate: baselineLifesave.passRate },
        candidateLifesave: candidateLifesave ? { saved: candidateLifesave.saved, total: candidateLifesave.total, passRate: candidateLifesave.passRate } : null,
      } : {}),
      baselineTrial: baselineTrialRun.metrics,
      candidateTrial: candidateTrialRun.metrics,
      baselineHoldout: options.cachedHoldoutBaseline?.metrics ?? null,
      candidateHoldout: null,
      verdict,
      trialEpisodes: baselineTrialRun.traces.map((t, idx) => ({
        specId: t.specId,
        label: t.label,
        seed: t.seed,
        baselineScore: t.score,
        candidateScore: candidateTrialRun.traces[idx]?.score ?? null,
      })),
      holdoutEpisodes: [],
    };
    writeFileSync(join(roundDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
    appendHistory(outputDir, report);
    log(`⚠️ 第 ${options.round} 轮在试活预筛阶段淘汰（${reason}）`);
    return { report, bestMind: baselineMind, holdoutCache: options.cachedHoldoutBaseline ?? null, lifesaveCache: baselineLifesave };
  }

  log(`[4/4] 未见随机图 A/B 门禁验收（${holdoutSpecs.length} 张锁定高难陌生图${holdoutRepeats > 1 ? ` × ${holdoutRepeats} 次复核` : ''}，试活增益 ${trialDelta >= 0 ? '+' : ''}${trialDelta}）...`);
  const baselineHoldoutRun = options.cachedHoldoutBaseline ?? await evaluateSuite(holdoutSpecs, {
    baseSettings: options.settings,
    metaMind: baselineMind,
    brainFactory: options.brainFactory,
    concurrency,
    repeats: holdoutRepeats,
    signal: options.signal,
    onEpisodeDone: logEpisode('基线盲考'),
  });
  const candidateHoldoutRun = await evaluateSuite(holdoutSpecs, {
    baseSettings: options.settings,
    metaMind: candidate,
    brainFactory: options.brainFactory,
    concurrency,
    repeats: holdoutRepeats,
    signal: options.signal,
    onEpisodeDone: logEpisode('候选盲考'),
  });

  const verdict = decidePromotion(
    baselineTrialRun.metrics,
    candidateTrialRun.metrics,
    baselineHoldoutRun.metrics,
    candidateHoldoutRun.metrics,
    gate,
    baselineLifesave && candidateLifesave ? { baseline: baselineLifesave, candidate: candidateLifesave } : null,
  );

  let nextBest = baselineMind;
  let nextHoldoutCache = baselineHoldoutRun;
  let nextLifesaveCache = baselineLifesave;
  if (verdict.promoted) {
    const promotedAt = new Date().toISOString();
    if (candidateLifesave) {
      candidate.recordLifesaveResult({ saved: candidateLifesave.saved, total: candidateLifesave.total });
    }
    candidate.setMetadata({
      generation: candidateGeneration,
      promotedAt,
      summary: {
        round: options.round,
        holdoutMeanScore: candidateHoldoutRun.metrics.meanScore,
        holdoutDelta: verdict.holdoutDelta,
        holdoutSurvivalRate: candidateHoldoutRun.metrics.survivalRate,
        ...(candidateLifesave ? { lifesaveSaved: candidateLifesave.saved, lifesaveTotal: candidateLifesave.total, lifesavePassRate: candidateLifesave.passRate } : {}),
        activeRules: candidate.beliefs('active').length,
      },
    });
    if (existsSync(bestMindPath)) {
      copyFileSync(bestMindPath, bestMindPath.replace(/\.json$/, '.prev.json'));
    }
    candidate.save(bestMindPath);
    nextBest = candidate;
    nextHoldoutCache = candidateHoldoutRun;
    nextLifesaveCache = candidateLifesave;
    log(`✅ 第 ${options.round} 轮晋升成功 -> ${bestMindPath}（${verdict.reason}）`);
  } else {
    log(`⚠️ 第 ${options.round} 轮未通过门禁，已自动淘汰（${verdict.reason}）`);
  }

  const report: MindRoundReport = {
    round: options.round,
    timestamp: new Date().toISOString(),
    baselineGeneration: baselineMind.generation(),
    candidateGeneration,
    ...(realWorldSources ? { realWorldSources } : {}),
    patch,
    mutation,
    ...(baselineLifesave ? {
      baselineLifesave: { saved: baselineLifesave.saved, total: baselineLifesave.total, passRate: baselineLifesave.passRate },
      candidateLifesave: candidateLifesave ? { saved: candidateLifesave.saved, total: candidateLifesave.total, passRate: candidateLifesave.passRate } : null,
    } : {}),
    baselineTrial: baselineTrialRun.metrics,
    candidateTrial: candidateTrialRun.metrics,
    baselineHoldout: baselineHoldoutRun.metrics,
    candidateHoldout: candidateHoldoutRun.metrics,
    verdict,
    trialEpisodes: baselineTrialRun.traces.map((t, idx) => ({
      specId: t.specId,
      label: t.label,
      seed: t.seed,
      baselineScore: t.score,
      candidateScore: candidateTrialRun.traces[idx]?.score ?? null,
    })),
    holdoutEpisodes: holdoutSpecs.map(spec => {
      const baseScores = baselineHoldoutRun.traces.filter(t => t.specId === spec.id).map(t => t.score);
      const candScores = candidateHoldoutRun.traces.filter(t => t.specId === spec.id).map(t => t.score);
      const mean = (arr: number[]) => arr.length ? round2(arr.reduce((s, n) => s + n, 0) / arr.length) : 0;
      return {
        specId: spec.id,
        label: spec.label,
        seed: spec.seed,
        baselineScore: mean(baseScores),
        candidateScore: candScores.length ? mean(candScores) : mean(baseScores),
      };
    }),
  };

  writeFileSync(join(roundDir, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  appendHistory(outputDir, report);
  return { report, bestMind: nextBest, holdoutCache: nextHoldoutCache, lifesaveCache: nextLifesaveCache };
}

function appendHistory(outputDir: string, report: MindRoundReport): void {
  const historyPath = join(outputDir, 'history.json');
  let entries: unknown[] = [];
  if (existsSync(historyPath)) {
    try {
      const raw = JSON.parse(readFileSync(historyPath, 'utf8'));
      if (Array.isArray(raw)) entries = raw;
    } catch {
      entries = [];
    }
  }
  entries.push({
    round: report.round,
    timestamp: report.timestamp,
    baselineGeneration: report.baselineGeneration,
    candidateGeneration: report.candidateGeneration,
    promoted: report.verdict.promoted,
    reason: report.verdict.reason,
    holdoutDelta: report.verdict.holdoutDelta,
    trialDelta: report.verdict.trialDelta,
    baselineHoldoutMean: report.baselineHoldout?.meanScore ?? null,
    candidateHoldoutMean: report.candidateHoldout?.meanScore ?? null,
    mutation: report.mutation,
  });
  writeFileSync(historyPath, JSON.stringify(entries, null, 2) + '\n');
}
