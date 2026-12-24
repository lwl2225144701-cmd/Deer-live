// V5.1 夜间睡眠在线 RSI 巩固与热重载引擎（大脑认知层，绝不修改任何世界物理参数）：
// - 触发时机：夜间安全区安眠（每游戏夜最多 1 次）或一局终局阵亡复盘；
// - 从真实运行记录中提取可行动的生存痛点（重复踩已知陷阱、极度饥饿、鳄鱼/野猪/山猫遇袭、透支）；
// - 调用统一进化器 proposeMindPatch 提出 1–2 条跨图泛化法典补丁；
// - 经过 8 张跨篇章血泪死局考卡非退化门禁验收后，原子落盘 best-mind.json 并实时热重载到活体大脑。

import { resolve } from 'node:path';
import type { Event, World } from '../world/world.ts';
import { frontierFaunaLabel, STARVATION_WARN_AT } from '../world/world.ts';
import type { PulseInjury } from '../storage/store.ts';
import type { Settings } from '../config/settings.ts';
import type { Brain } from '../agent/brain.ts';
import { eventHazardDamage, hazardPositionOf } from '../calibration/hazard.ts';
import { DEFAULT_MAX_META_BELIEFS, MetaBeliefStore } from '../thinking/meta-store.ts';
import type { MetaBeliefPatch, MetaCodexCategory } from '../thinking/types.ts';
import { proposeMindPatch } from './evolver.ts';
import { buildCanonicalLifesaveDeck, evaluateLifesaveDeck } from './lifesave.ts';
import type { CriticalMoment, LifesaveCard, LifesaveSuiteMetrics, RealWorldTrace } from './types.ts';

export type OnlineRsiTrigger = 'sleep' | 'death' | 'manual';
export type OnlineRsiStatus = 'idle' | 'running' | 'promoted' | 'rejected' | 'skipped' | 'error';

export type OnlineRsiView = {
  enabled: boolean;
  running: boolean;
  status: OnlineRsiStatus;
  trigger: OnlineRsiTrigger | null;
  generation: number;
  previousGeneration: number | null;
  added: number;
  rewritten: number;
  retired: number;
  gateBefore: { saved: number; total: number } | null;
  gateAfter: { saved: number; total: number } | null;
  summary: string;
  updatedAt: string | null;
};

export type LivePainExtraction = {
  trace: RealWorldTrace;
  hasActionablePain: boolean;
  repeatHazardHits: number;
  frontierFaunaHits: number;
  painHighlights: string[];
};

const ONLINE_GATE_QUOTAS: Record<MetaCodexCategory, number> = {
  early_warning: 1,
  predator_escape: 2,
  hazard_escape: 2,
  survival_balance: 2,
  routine_habitat: 1,
};

export function createIdleOnlineRsiView(enabled: boolean, generation: number): OnlineRsiView {
  return {
    enabled,
    running: false,
    status: 'idle',
    trigger: null,
    generation,
    previousGeneration: null,
    added: 0,
    rewritten: 0,
    retired: 0,
    gateBefore: null,
    gateAfter: null,
    summary: enabled ? '待命（入夜在安全区安眠或终局复盘时自动巩固）' : '未开启在线夜间巩固',
    updatedAt: null,
  };
}

export function extractLivePainTrace(
  world: World,
  events: readonly Event[],
  pulses: readonly PulseInjury[] = [],
  sourceLabel = 'live-session',
): LivePainExtraction {
  let mealsEaten = 0;
  let rests = 0;
  let sprints = 0;
  let turnBites = 0;
  let frontierFaunaHits = 0;
  const frontierSpeciesCounts = new Map<string, number>();
  let predatorDodges = 0;
  let disturbedRests = 0;
  let hazardHits = 0;
  let repeatHazardHits = 0;
  let exhaustionTicks = 0;
  let starvationTicks = 0;
  let slowestDecisionMs = 0;

  const seenHazardCells = new Set<string>();
  const repeatHazardPlaces = new Map<string, number>();
  const criticalMoments: CriticalMoment[] = [];

  for (const ev of events) {
    const before = ev.experience?.before;
    const after = ev.experience?.after;
    const outcome = typeof ev.outcome === 'string' ? ev.outcome : '';
    const latency = ev.cognition?.latencyMs ?? 0;
    if (latency > slowestDecisionMs) slowestDecisionMs = latency;
    if (ev.effects?.meal || ev.action?.type === 'eat') mealsEaten += 1;
    if (ev.cognition?.source !== 'clock' && ev.action?.type === 'rest') rests += 1;
    if (ev.action?.type === 'sprint') sprints += 1;
    if (ev.effects?.predatorMiss) predatorDodges += 1;
    if (outcome.includes('山猫惊得')) disturbedRests += 1;

    const pushMoment = (tag: CriticalMoment['tag'], note?: string) => {
      if (criticalMoments.length >= 10) return;
      criticalMoments.push({
        tick: ev.tick,
        action: ev.action?.type ?? 'unknown',
        outcome: outcome.slice(0, 120),
        healthBefore: before?.health ?? 100,
        healthAfter: after?.health ?? 100,
        energyBefore: before?.energy ?? 0,
        energyAfter: after?.energy ?? 0,
        hungerAfter: after?.hunger ?? 0,
        wildlifeCues: [],
        ...(latency > 0 ? { latencyMs: latency } : {}),
        ...(note ? { note } : {}),
        tag,
      });
    };

    const hzDamage = eventHazardDamage(ev);
    if (hzDamage) {
      hazardHits += 1;
      const pos = hazardPositionOf(ev);
      const posKey = pos ? `${pos.x},${pos.y}` : '';
      const placeName = ev.effects?.hazard?.place ?? '已知险地';
      if (posKey && seenHazardCells.has(posKey)) {
        repeatHazardHits += 1;
        repeatHazardPlaces.set(placeName, (repeatHazardPlaces.get(placeName) ?? 0) + 1);
        pushMoment('hazard', `明知${placeName}曾造成伤害仍再次踏入或停留`);
      } else if (posKey) {
        seenHazardCells.add(posKey);
      }
    }
    if (ev.effects?.predator) {
      turnBites += 1;
      pushMoment('predator_hit', '回合内遭山猫扑咬');
    }
    if (ev.effects?.frontierFauna) {
      frontierFaunaHits += 1;
      const species = frontierFaunaLabel(ev.effects.frontierFauna.kind);
      frontierSpeciesCounts.set(species, (frontierSpeciesCounts.get(species) ?? 0) + 1);
      pushMoment('predator_hit', `在野外遭遇${species}袭击（精力-${ev.effects.frontierFauna.energyLoss}，健康-${ev.effects.frontierFauna.healthLoss}）`);
    }
    if (ev.effects?.exhaustion) {
      exhaustionTicks += 1;
      pushMoment('exhaustion', '精力耗尽仍强行移动/探索导致透支');
    }
    if ((after?.hunger ?? 0) >= STARVATION_WARN_AT) {
      starvationTicks += 1;
      if (starvationTicks === 1 || (after?.hunger ?? 0) >= 100) {
        pushMoment('starvation', '饥饿超过警戒线开始掉血，觅食启动过晚');
      }
    }
  }

  const pulseBites = pulses.length;
  for (const p of pulses.slice(-3)) {
    if (criticalMoments.length < 10) {
      criticalMoments.push({
        tick: p.tick,
        action: 'pulse',
        outcome: p.outcome.slice(0, 120),
        healthBefore: 0,
        healthAfter: p.fatal ? 0 : 1,
        energyBefore: 0,
        energyAfter: 0,
        hungerAfter: world.agent.hunger,
        wildlifeCues: [],
        note: '思考间隙遭山猫实时脉冲扑咬',
        tag: 'pulse_bite',
      });
    }
  }

  const tacticalFindings: string[] = [];
  const painHighlights: string[] = [];
  if (repeatHazardHits > 0) {
    const detail = `本局对已亲历有害的已知险地重复踏入或停留进食 ${repeatHazardHits} 次；绝不贪吃已知险地里的诱饵果或反复踩回已扣血的泥沼/陷坑/毒菌，宁可绕行去安全食源。`;
    tacticalFindings.push(detail);
    painHighlights.push(`重复踩已知险地 ${repeatHazardHits} 次`);
  }
  if (starvationTicks >= 2 || (world.dead && world.agent.hunger >= STARVATION_WARN_AT)) {
    const detail = `本局出现 ${starvationTicks} 步极度饥饿掉血（饥饿≥${STARVATION_WARN_AT}）；在饥饿升至 55–65 区间就应提前沿安全路线向已知有粮点觅食，避免拖到残血顶格饿死。`;
    tacticalFindings.push(detail);
    painHighlights.push(`极度饥饿掉血 ${starvationTicks} 步`);
  }
  if (frontierFaunaHits > 0) {
    const speciesSummary = [...frontierSpeciesCounts.entries()].map(([s, n]) => `${s} ${n} 次`).join('、');
    const detail = `本局在外林实际遭遇野生动物袭击共 ${frontierFaunaHits} 次（${speciesSummary}），请结合当时感官信号、动作选择与受伤后果自行归纳应对原则。`;
    tacticalFindings.push(detail);
    painHighlights.push(`外林遭遇袭击 ${frontierFaunaHits} 次`);
  }
  if (turnBites + pulseBites > 0) {
    const detail = `本局遭山猫扑咬 ${turnBites + pulseBites} 次（脉冲 ${pulseBites} / 回合 ${turnBites}）；山猫近逼时优先朝开阔腹地或安全区疾奔拉开，切勿在近旁停步休息。`;
    tacticalFindings.push(detail);
    painHighlights.push(`遭山猫扑咬 ${turnBites + pulseBites} 次`);
  }
  if (exhaustionTicks > 0) {
    const detail = `本局发生 ${exhaustionTicks} 次零精力硬走透支；安全无危且精力归零时必须立刻原地休息止损。`;
    tacticalFindings.push(detail);
    painHighlights.push(`精力透支 ${exhaustionTicks} 次`);
  }

  const deathCause = !world.dead
    ? null
    : (world.agent.hunger >= STARVATION_WARN_AT ? 'starvation' : (turnBites + pulseBites + frontierFaunaHits > 0 ? 'predator' : (hazardHits > 0 ? 'hazard' : 'exhaustion')));

  const trace: RealWorldTrace = {
    sourceLabel,
    survivedTicks: world.tick,
    dead: Boolean(world.dead),
    deathCause,
    finalHealth: world.agent.health ?? 100,
    finalEnergy: world.agent.energy,
    finalHunger: world.agent.hunger,
    mealsEaten,
    rests,
    sprints,
    predatorHits: turnBites + pulseBites + frontierFaunaHits,
    turnBites,
    pulseBites,
    predatorDodges,
    disturbedRests,
    hazardHits,
    exhaustionTicks,
    starvationTicks,
    visitedCells: Object.keys(world.visits).length,
    slowestDecisionMs,
    tacticalFindings,
    criticalMoments,
  };

  const hasActionablePain = Boolean(
    repeatHazardHits >= 1
    || starvationTicks >= 2
    || frontierFaunaHits >= 1
    || turnBites + pulseBites >= 1
    || exhaustionTicks >= 1
    || world.dead,
  );

  return {
    trace,
    hasActionablePain,
    repeatHazardHits,
    frontierFaunaHits,
    painHighlights,
  };
}

export function buildOnlineGateDeck(settings: Settings): LifesaveCard[] {
  const full = buildCanonicalLifesaveDeck(settings);
  const picked: LifesaveCard[] = [];
  const counts: Record<MetaCodexCategory, number> = {
    early_warning: 0,
    predator_escape: 0,
    hazard_escape: 0,
    survival_balance: 0,
    routine_habitat: 0,
  };
  for (const card of full) {
    const quota = ONLINE_GATE_QUOTAS[card.category] ?? 0;
    if (counts[card.category] < quota) {
      picked.push(card);
      counts[card.category] += 1;
    }
  }
  return picked;
}

export type RunNocturnalOnlineRsiOptions = {
  trigger: OnlineRsiTrigger;
  world: World;
  events: readonly Event[];
  pulses?: readonly PulseInjury[];
  settings: Settings;
  metaMind: MetaBeliefStore;
  metaPath?: string;
  maxActive?: number;
  concurrency?: number;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
  gateDeck?: readonly LifesaveCard[];
  patchProposer?: (args: { currentMind: MetaBeliefStore; trace: RealWorldTrace; baselineGate: LifesaveSuiteMetrics }) => Promise<MetaBeliefPatch>;
  brainFactory?: (settings: Settings, card: LifesaveCard) => Brain;
};

export async function runNocturnalOnlineRsi(options: RunNocturnalOnlineRsiOptions): Promise<OnlineRsiView> {
  const nowIso = () => new Date().toISOString();
  const baseGen = options.metaMind.generation();
  const { trace, hasActionablePain, painHighlights } = extractLivePainTrace(
    options.world,
    options.events,
    options.pulses ?? [],
    `live-${options.trigger}@tick${options.world.tick}`,
  );

  if (!hasActionablePain) {
    return {
      enabled: true,
      running: false,
      status: 'skipped',
      trigger: options.trigger,
      generation: baseGen,
      previousGeneration: baseGen,
      added: 0,
      rewritten: 0,
      retired: 0,
      gateBefore: null,
      gateAfter: null,
      summary: '今日表现稳健，无待巩固痛点，保留当前法典',
      updatedAt: nowIso(),
    };
  }

  options.signal?.throwIfAborted();
  const resolvedMetaPath = options.metaPath?.trim() ? resolve(options.metaPath) : '';
  const baselineMind = resolvedMetaPath
    ? MetaBeliefStore.load(resolvedMetaPath)
    : options.metaMind.clone();
  const currentGen = baselineMind.generation();

  const deck = options.gateDeck ?? buildOnlineGateDeck(options.settings);
  const concurrency = Math.max(1, Math.min(3, options.concurrency ?? 3));
  const baselineGate = await evaluateLifesaveDeck(deck, {
    baseSettings: options.settings,
    metaMind: baselineMind,
    brainFactory: options.brainFactory,
    concurrency,
    signal: options.signal,
  });

  options.signal?.throwIfAborted();
  const maxActive = options.maxActive ?? DEFAULT_MAX_META_BELIEFS;
  const patch = options.patchProposer
    ? await options.patchProposer({ currentMind: baselineMind, trace, baselineGate })
    : await proposeMindPatch(options.settings.model, {
      currentMind: baselineMind,
      trialTraces: [],
      lifesaveMetrics: baselineGate,
      realWorldTraces: [trace],
      canCarry: false,
      maxActive,
      evolverReasoningEffort: options.settings.model.reasoningEffort || 'low',
      fetcher: options.fetcher,
      timeoutMs: Math.min(options.settings.model.timeoutMs, 35_000),
      signal: options.signal,
    });

  options.signal?.throwIfAborted();
  const candidateMind = baselineMind.clone();
  const nextGen = currentGen + 1;
  const mutation = candidateMind.applyPatch(patch, {
    generation: nextGen,
    maxActive,
    canCarry: false,
  });

  if (mutation.added + mutation.rewritten + mutation.retired === 0) {
    return {
      enabled: true,
      running: false,
      status: 'skipped',
      trigger: options.trigger,
      generation: currentGen,
      previousGeneration: currentGen,
      added: 0,
      rewritten: 0,
      retired: 0,
      gateBefore: { saved: baselineGate.saved, total: baselineGate.total },
      gateAfter: { saved: baselineGate.saved, total: baselineGate.total },
      summary: '梦境复盘未产生实质法典改动，继续沿用当前版本',
      updatedAt: nowIso(),
    };
  }

  const candidateGate = await evaluateLifesaveDeck(deck, {
    baseSettings: options.settings,
    metaMind: candidateMind,
    brainFactory: options.brainFactory,
    concurrency,
    signal: options.signal,
  });

  if (candidateGate.saved < baselineGate.saved) {
    return {
      enabled: true,
      running: false,
      status: 'rejected',
      trigger: options.trigger,
      generation: currentGen,
      previousGeneration: currentGen,
      added: mutation.added,
      rewritten: mutation.rewritten,
      retired: mutation.retired,
      gateBefore: { saved: baselineGate.saved, total: baselineGate.total },
      gateAfter: { saved: candidateGate.saved, total: candidateGate.total },
      summary: `考卡门禁拦截（${baselineGate.saved}/${baselineGate.total} → ${candidateGate.saved}/${candidateGate.total} 出现退化），已自动舍弃`,
      updatedAt: nowIso(),
    };
  }

  // 非退化门禁通过：原子落盘并立即热重载到活体大脑！
  candidateMind.recordLifesaveResult({ saved: candidateGate.saved, total: candidateGate.total });
  candidateMind.setMetadata({
    generation: nextGen,
    promotedAt: nowIso(),
    summary: {
      source: 'nocturnal-online-rsi',
      trigger: options.trigger,
      tick: options.world.tick,
      painHighlights,
      gateBefore: `${baselineGate.saved}/${baselineGate.total}`,
      gateAfter: `${candidateGate.saved}/${candidateGate.total}`,
      activeRules: candidateMind.beliefs('active').length,
    },
  });

  if (resolvedMetaPath) {
    candidateMind.save(resolvedMetaPath);
    options.metaMind.reloadFromFile(resolvedMetaPath);
  } else {
    options.metaMind.replaceFrom(candidateMind);
  }

  const triggerLabel = options.trigger === 'sleep' ? '夜间梦境巩固' : options.trigger === 'death' ? '终局血泪复盘' : '手动法典巩固';
  return {
    enabled: true,
    running: false,
    status: 'promoted',
    trigger: options.trigger,
    generation: nextGen,
    previousGeneration: currentGen,
    added: mutation.added,
    rewritten: mutation.rewritten,
    retired: mutation.retired,
    gateBefore: { saved: baselineGate.saved, total: baselineGate.total },
    gateAfter: { saved: candidateGate.saved, total: candidateGate.total },
    summary: `${triggerLabel}晋升至第 ${nextGen} 代（+${mutation.added}/改${mutation.rewritten}/汰${mutation.retired}，考卡 ${candidateGate.saved}/${candidateGate.total}，针对：${painHighlights.slice(0, 2).join('、')}）`,
    updatedAt: nowIso(),
  };
}
