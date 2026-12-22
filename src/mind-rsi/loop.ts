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
import { mutateMetaMind, proposeMindPatch } from './evolver.ts';
import {
  DEFAULT_PROMOTION_GATE,
  type EpisodeTrace,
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
): PromotionVerdict {
  const holdoutDelta = round2(candidateHoldout.meanScore - baselineHoldout.meanScore);
  const trialDelta = round2(candidateTrial.meanScore - baselineTrial.meanScore);

  if (candidateHoldout.deaths > baselineHoldout.deaths + gate.allowExtraDeaths) {
    return {
      promoted: false,
      reason: `未见随机图死亡次数退化（${baselineHoldout.deaths} -> ${candidateHoldout.deaths}）`,
      holdoutDelta,
      trialDelta,
    };
  }
  if (candidateHoldout.predatorHits > baselineHoldout.predatorHits + gate.allowExtraPredatorHits) {
    return {
      promoted: false,
      reason: `未见随机图被扑咬次数明显退化（${baselineHoldout.predatorHits} -> ${candidateHoldout.predatorHits}）`,
      holdoutDelta,
      trialDelta,
    };
  }
  if (trialDelta < -gate.maxTrialRegression) {
    return {
      promoted: false,
      reason: `试活随机图均分退化超限（${trialDelta >= 0 ? '+' : ''}${trialDelta} < -${gate.maxTrialRegression}）`,
      holdoutDelta,
      trialDelta,
    };
  }
  if (holdoutDelta < gate.minHoldoutGain) {
    return {
      promoted: false,
      reason: `未见随机图均分增益未达晋升阈值（${holdoutDelta >= 0 ? '+' : ''}${holdoutDelta} < +${gate.minHoldoutGain}）`,
      holdoutDelta,
      trialDelta,
    };
  }
  return {
    promoted: true,
    reason: `双轨门禁通过：未见随机图均分 ${holdoutDelta >= 0 ? '+' : ''}${holdoutDelta}，试活均分 ${trialDelta >= 0 ? '+' : ''}${trialDelta}，死亡 ${baselineHoldout.deaths}->${candidateHoldout.deaths}`,
    holdoutDelta,
    trialDelta,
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
  cachedHoldoutBaseline?: { traces: EpisodeTrace[]; metrics: MindSuiteMetrics };
  recentRejections?: RejectedPatchMemory[];
  brainFactory?: EvalRunnerOptions['brainFactory'];
  patchProposer?: (
    currentMind: MetaBeliefStore,
    trialTraces: readonly EpisodeTrace[],
    recentRejections: readonly RejectedPatchMemory[],
    realWorldTraces: readonly RealWorldTrace[],
  ) => Promise<MetaBeliefPatch>;
  fetcher?: typeof fetch;
  signal?: AbortSignal;
  onProgress?: (message: string) => void;
};

export async function runMindRsiRound(options: MindRsiRoundOptions): Promise<{
  report: MindRoundReport;
  bestMind: MetaBeliefStore;
  holdoutCache: { traces: EpisodeTrace[]; metrics: MindSuiteMetrics } | null;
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
  log(`[1/4] 试活采样（${trialSpecs.length} 张高难随机图 × ${steps} 步，并发=${concurrency}）...`);
  const baselineTrialRun = await evaluateSuite(trialSpecs, {
    baseSettings: options.settings,
    metaMind: baselineMind,
    brainFactory: options.brainFactory,
    concurrency,
    signal: options.signal,
    onEpisodeDone: logEpisode('基线试活'),
  });

  log(`[2/4] 失败复盘与法则变异（基线试活均分 ${baselineTrialRun.metrics.meanScore}，死亡 ${baselineTrialRun.metrics.deaths}，被咬 ${baselineTrialRun.metrics.predatorHits}，险地 ${baselineTrialRun.metrics.hazardHits}，透支 ${baselineTrialRun.metrics.exhaustionTicks}，饥饿顶格 ${baselineTrialRun.metrics.starvationTicks}${realWorldTraces.length ? `；联合真实存档 ${realWorldTraces.length} 份` : ''}）...`);
  const patch = options.patchProposer
    ? await options.patchProposer(baselineMind, baselineTrialRun.traces, recentRejections, realWorldTraces)
    : await proposeMindPatch(options.settings.model, {
      currentMind: baselineMind,
      trialTraces: baselineTrialRun.traces,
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
    return { report, bestMind: baselineMind, holdoutCache: options.cachedHoldoutBaseline ?? null };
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
    const verdict: PromotionVerdict = { promoted: false, reason, holdoutDelta: 0, trialDelta };
    const report: MindRoundReport = {
      round: options.round,
      timestamp: new Date().toISOString(),
      baselineGeneration: baselineMind.generation(),
      candidateGeneration,
      ...(realWorldSources ? { realWorldSources } : {}),
      patch,
      mutation,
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
    return { report, bestMind: baselineMind, holdoutCache: options.cachedHoldoutBaseline ?? null };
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
  );

  let nextBest = baselineMind;
  let nextHoldoutCache = baselineHoldoutRun;
  if (verdict.promoted) {
    const promotedAt = new Date().toISOString();
    candidate.setMetadata({
      generation: candidateGeneration,
      promotedAt,
      summary: {
        round: options.round,
        holdoutMeanScore: candidateHoldoutRun.metrics.meanScore,
        holdoutDelta: verdict.holdoutDelta,
        holdoutSurvivalRate: candidateHoldoutRun.metrics.survivalRate,
        activeRules: candidate.beliefs('active').length,
      },
    });
    if (existsSync(bestMindPath)) {
      copyFileSync(bestMindPath, bestMindPath.replace(/\.json$/, '.prev.json'));
    }
    candidate.save(bestMindPath);
    nextBest = candidate;
    nextHoldoutCache = candidateHoldoutRun;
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
  return { report, bestMind: nextBest, holdoutCache: nextHoldoutCache };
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
