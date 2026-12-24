import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  choices,
  environmentOf,
  growthStageOf,
  isLocomotionAction,
  type Action,
  type GrowthStage,
  type World,
  type WorldClockSettings,
} from '../world/world.ts';
import { isEarlyWildlifeAlert, isUrgentWildlifeThreat } from '../world/predators.ts';
import { isFrontierFaunaThreat, outerFooting, resolvePlaceAt } from '../world/frontier.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';
import type {
  SylvaActionSelfAssessment,
  SylvaDecisionContext,
  SylvaMetacognitiveDigest,
  SylvaSelfModelAdvisory,
  SylvaSelfModelSlot,
  SylvaTransitionRecord,
} from '../agent/sylva-agent.ts';
import { actionDestination, classifyObservableTerrain } from '../world-model/features.ts';
import type { ObservableTerrainClass, TransitionRecord } from '../world-model/types.ts';
import type {
  CapabilityStats,
  EnergyBand,
  FailureModeSummary,
  OverconfidentGap,
  SelfModelTelemetryView,
  SelfPredictionSurprise,
  SerializedSelfModel,
  WeatherBand,
} from './types.ts';

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const round4 = (v: number) => Math.round(v * 10000) / 10000;
const round2 = (v: number) => Math.round(v * 100) / 100;

function emptyStats(): CapabilityStats {
  return {
    attempts: 0,
    successes: 0,
    failures: 0,
    hazardHits: 0,
    exhaustionHits: 0,
    predatorHits: 0,
    sumEnergyCost: 0,
    sumHealthLoss: 0,
    sumHungerDelta: 0,
    lastUpdatedTick: 0,
  };
}

function energyBandOf(energy: number, tiredAt: number): EnergyBand {
  if (energy <= 0) return 'zero';
  if (energy <= tiredAt) return 'low';
  return 'adequate';
}

function weatherBandOf(weather: string, daylight: string): WeatherBand {
  return weather === 'rain' || weather === 'snow' || daylight === 'night' ? 'harsh' : 'clear';
}

function isActionOutcomeSuccess(params: {
  actionType: Action['type'];
  beforeEnergy: number;
  afterEnergy: number;
  beforeHunger: number;
  afterHunger: number;
  beforeHealth: number;
  afterHealth: number;
  hazardTriggered: boolean;
  exhaustionTriggered: boolean;
  predatorHit: boolean;
  foodFound: boolean;
  visitorStartled: boolean;
}): boolean {
  if (params.afterHealth <= 0) return false;
  if (params.hazardTriggered || params.exhaustionTriggered || params.predatorHit || params.visitorStartled) {
    return false;
  }
  if (params.actionType === 'rest') {
    return params.afterEnergy > params.beforeEnergy || params.beforeEnergy >= 98;
  }
  if (params.actionType === 'eat') {
    return params.afterHunger < params.beforeHunger || params.beforeHunger < 10;
  }
  if (params.actionType === 'explore') {
    // 探索只要未触发危害/透支/被咬即视为安全完成，发现食物更有正反馈；空探索记作部分失利以区分有效嗅闻
    return params.foodFound || params.beforeHunger < 55;
  }
  return true;
}

export type PredictiveSelfModelOptions = {
  life?: LifeSettings;
  clock?: Partial<WorldClockSettings>;
  errorElevationMaeThreshold?: number;
  errorElevationBrierThreshold?: number;
  maxCuriosityBonus?: number;
  curiosityRiskCeiling?: number;
};

// Phase 4 预测性自我模型（实现 SylvaSelfModelSlot）：
// - 动态能力表（按动作 × 精力段 × 地形类 × 天气昼夜分层经验贝叶斯估计成功率、能量成本与失败风险）；
// - 元认知预测误差监控（追踪世界模型误差 + 自我过度自信缺口“我以为我会，但我实际不会”）；
// - 安全门控下的不确定性好奇心（健康低危时激励安全探索，高危/高误差时自动归零，绝不因好奇送死）。
export class PredictiveSelfModel implements SylvaSelfModelSlot {
  readonly version = 'self-model-v1';
  private readonly life: LifeSettings;
  private readonly clock?: Partial<WorldClockSettings>;
  private readonly errorElevationMaeThreshold: number;
  private readonly errorElevationBrierThreshold: number;
  private readonly maxCuriosityBonus: number;
  private readonly curiosityRiskCeiling: number;

  private totalObservations = 0;
  private byAction = new Map<string, CapabilityStats>();
  private byActionEnergy = new Map<string, CapabilityStats>();
  private byActionTerrain = new Map<string, CapabilityStats>();
  private byActionFull = new Map<string, CapabilityStats>();
  private byGrowthDefend: Record<GrowthStage, { attempts: number; successes: number }> = {
    fawn: { attempts: 0, successes: 0 },
    yearling: { attempts: 0, successes: 0 },
    stag: { attempts: 0, successes: 0 },
  };

  // 元认知在线预测误差与过度自信追踪（跨步滑窗，重启时清零瞬态缓冲）
  private rollingBrier: number[] = [];
  private rollingBodyMae: number[] = [];
  private recentSurprises: SelfPredictionSurprise[] = [];
  private overconfidentMap = new Map<string, { sumPred: number; sumActual: number; count: number }>();

  constructor(options: PredictiveSelfModelOptions = {}) {
    this.life = options.life ? structuredClone(options.life) : structuredClone(DEFAULT_SETTINGS.life);
    this.clock = options.clock ? structuredClone(options.clock) : undefined;
    this.errorElevationMaeThreshold = options.errorElevationMaeThreshold ?? 4.5;
    this.errorElevationBrierThreshold = options.errorElevationBrierThreshold ?? 0.24;
    this.maxCuriosityBonus = options.maxCuriosityBonus ?? 3.2;
    this.curiosityRiskCeiling = options.curiosityRiskCeiling ?? 0.12;
  }

  private updateBucket(
    map: Map<string, CapabilityStats>,
    key: string,
    obs: {
      succeeded: boolean;
      hazard: boolean;
      exhaustion: boolean;
      predator: boolean;
      energyCost: number;
      healthLoss: number;
      hungerDelta: number;
      tick: number;
    },
  ): void {
    let b = map.get(key);
    if (!b) {
      b = emptyStats();
      map.set(key, b);
    }
    b.attempts += 1;
    if (obs.succeeded) b.successes += 1;
    else b.failures += 1;
    if (obs.hazard) b.hazardHits += 1;
    if (obs.exhaustion) b.exhaustionHits += 1;
    if (obs.predator) b.predatorHits += 1;
    b.sumEnergyCost += obs.energyCost;
    b.sumHealthLoss += obs.healthLoss;
    b.sumHungerDelta += obs.hungerDelta;
    b.lastUpdatedTick = obs.tick;
  }

  private priorForAction(actionType: Action['type'], eBand: EnergyBand, terrain: ObservableTerrainClass): {
    success: number;
    failureRisk: number;
    energyCost: number;
    healthLoss: number;
  } {
    // 温和、无泄漏的基础生理先验（所有估计都会随真实观测快速向实证统计收敛）
    if (eBand === 'zero' && actionType !== 'rest' && actionType !== 'eat') {
      return { success: 0.20, failureRisk: 0.75, energyCost: 2, healthLoss: 3 };
    }
    if (actionType === 'rest') {
      return { success: 0.88, failureRisk: 0.08, energyCost: 0, healthLoss: 0 };
    }
    if (actionType === 'eat') {
      return { success: 0.85, failureRisk: 0.10, energyCost: 0, healthLoss: 0 };
    }
    if (actionType === 'sprint') {
      return { success: 0.78, failureRisk: 0.16, energyCost: 5, healthLoss: 0.2 };
    }
    if (actionType === 'defend') {
      return { success: 0.65, failureRisk: 0.28, energyCost: 9, healthLoss: 1.5 };
    }
    const riskyTerrain = terrain === 'wetland_bog' || terrain === 'thorn_bramble' || terrain === 'fungus_hollow' || terrain === 'pit_ground';
    return {
      success: riskyTerrain ? 0.55 : 0.90,
      failureRisk: riskyTerrain ? 0.35 : 0.05,
      energyCost: actionType === 'explore' ? 2 : 1,
      healthLoss: riskyTerrain ? 1.5 : 0,
    };
  }

  private blendMetric(
    stats: CapabilityStats | undefined,
    parentVal: number,
    extractor: (s: CapabilityStats) => number,
    priorStrength: number,
  ): number {
    if (!stats || stats.attempts === 0) return parentVal;
    const raw = extractor(stats);
    return (raw * stats.attempts + priorStrength * parentVal) / (stats.attempts + priorStrength);
  }

  private estimateCapability(
    actionType: Action['type'],
    eBand: EnergyBand,
    terrain: ObservableTerrainClass,
    wBand: WeatherBand,
  ): {
    successProb: number;
    failureRisk: number;
    energyCost: number;
    healthRisk: number;
    confidence: number;
    effectiveSamples: number;
    contextKey: string;
  } {
    const kAct = actionType;
    const kAE = `${actionType}|e=${eBand}`;
    const kAT = `${actionType}|t=${terrain}`;
    const kFull = `${actionType}|e=${eBand}|t=${terrain}|w=${wBand}`;

    const sAct = this.byAction.get(kAct);
    const sAE = this.byActionEnergy.get(kAE);
    const sAT = this.byActionTerrain.get(kAT);
    const sFull = this.byActionFull.get(kFull);

    const prior = this.priorForAction(actionType, eBand, terrain);

    const resolveRate = (
      p0: number,
      ext: (s: CapabilityStats) => number,
    ) => {
      const r1 = this.blendMetric(sAct, p0, ext, 3);
      const r2e = this.blendMetric(sAE, r1, ext, 3);
      const r2t = this.blendMetric(sAT, r1, ext, 3);
      // 能量维与地形维融合：失败与成本按保守/综合加权
      const r2 = (r2e + r2t) * 0.5;
      return this.blendMetric(sFull, r2, ext, 4);
    };

    const successProb = clamp01(resolveRate(prior.success, s => s.successes / s.attempts));
    const failureRisk = clamp01(resolveRate(
      prior.failureRisk,
      s => Math.min(1, (s.hazardHits + s.exhaustionHits + s.predatorHits) / s.attempts),
    ));
    const energyCost = Math.max(0, resolveRate(prior.energyCost, s => s.sumEnergyCost / s.attempts));
    const healthRisk = Math.max(0, resolveRate(prior.healthLoss, s => s.sumHealthLoss / s.attempts));

    const effectiveSamples = (sFull?.attempts ?? 0)
      + 0.5 * ((sAE?.attempts ?? 0) + (sAT?.attempts ?? 0))
      + 0.2 * (sAct?.attempts ?? 0);
    const confidence = clamp01(1 - 1 / Math.sqrt(effectiveSamples + 1.5));

    return {
      successProb: round4(successProb),
      failureRisk: round4(failureRisk),
      energyCost: round4(energyCost),
      healthRisk: round4(healthRisk),
      confidence: round4(confidence),
      effectiveSamples: round2(effectiveSamples),
      contextKey: kFull,
    };
  }

  // 从历史零泄漏 TransitionRecord 批量预热能力画像（不污染在线元认知误差窗口）
  fitFromTransitions(records: readonly TransitionRecord[]): this {
    for (const r of records) {
      const s = r.state;
      const eBand = energyBandOf(s.energy, this.life.tiredAt);
      const terrain = isLocomotionAction(r.action) ? s.destTerrainClass : s.originTerrainClass;
      const wBand = weatherBandOf(s.weather, s.daylight);
      const energyCost = Math.max(0, -r.targets.energyDelta);
      const healthLoss = Math.max(0, -r.targets.healthDelta);
      const succeeded = isActionOutcomeSuccess({
        actionType: r.action.type,
        beforeEnergy: s.energy,
        afterEnergy: r.nextState.energy,
        beforeHunger: s.hunger,
        afterHunger: r.nextState.hunger,
        beforeHealth: s.health,
        afterHealth: r.nextState.health,
        hazardTriggered: r.targets.hazardTriggered,
        exhaustionTriggered: r.targets.exhaustionTriggered,
        predatorHit: r.targets.predatorHit,
        foodFound: r.targets.foodFound,
        visitorStartled: r.effects?.visitor?.kind === 'startle',
      });
      const obs = {
        succeeded,
        hazard: r.targets.hazardTriggered,
        exhaustion: r.targets.exhaustionTriggered,
        predator: r.targets.predatorHit,
        energyCost,
        healthLoss,
        hungerDelta: r.targets.hungerDelta,
        tick: r.tick,
      };
      this.totalObservations += 1;
      this.updateBucket(this.byAction, r.action.type, obs);
      this.updateBucket(this.byActionEnergy, `${r.action.type}|e=${eBand}`, obs);
      this.updateBucket(this.byActionTerrain, `${r.action.type}|t=${terrain}`, obs);
      this.updateBucket(this.byActionFull, `${r.action.type}|e=${eBand}|t=${terrain}|w=${wBand}`, obs);
    }
    return this;
  }

  private rollingStats(): { bodyMae: number; brier: number; elevated: boolean } {
    const bodyMae = this.rollingBodyMae.length
      ? this.rollingBodyMae.reduce((a, b) => a + b, 0) / this.rollingBodyMae.length
      : 0;
    const brier = this.rollingBrier.length
      ? this.rollingBrier.reduce((a, b) => a + b, 0) / this.rollingBrier.length
      : 0;
    const elevated = (this.rollingBodyMae.length >= 3 && bodyMae >= this.errorElevationMaeThreshold)
      || (this.rollingBrier.length >= 3 && brier >= this.errorElevationBrierThreshold);
    return { bodyMae: round4(bodyMae), brier: round4(brier), elevated };
  }

  // 核心自我评估：给定当前世界与候选动作，评估身体支撑度、成功概率、失败风险与安全门控好奇心奖励。
  assessAction(
    world: World,
    action: Action,
    context: {
      knownHazardAtOrigin?: boolean;
      knownHazardAtDest?: boolean;
      wmHazardProb?: number;
      wmUncertainty?: number;
      wmExhaustionProb?: number;
      isNewTile?: boolean;
      wildlifeThreat?: boolean;
    } = {},
  ): SylvaActionSelfAssessment {
    const a = world.agent;
    const dest = actionDestination(world, action);
    const onFord = Boolean(world.frontier && outerFooting(world.frontier, dest.x, dest.y) === 'ford');
    const destPlace = resolvePlaceAt(world, dest.x, dest.y);
    const originPlace = resolvePlaceAt(world, a.x, a.y);
    const terrain = isLocomotionAction(action)
      ? classifyObservableTerrain(destPlace?.name, onFord)
      : classifyObservableTerrain(originPlace?.name, false);
    const env = environmentOf(world, this.clock);
    const eBand = energyBandOf(a.energy, this.life.tiredAt);
    const wBand = weatherBandOf(env.weather, env.daylight);

    const est = this.estimateCapability(action.type, eBand, terrain, wBand);
    const stage = growthStageOf(world, this.clock);
    const warnings: string[] = [];

    let failureRisk = est.failureRisk;
    let successProb = est.successProb;
    let supportedByBody = true;

    // 1) 结合身体储备与成长阶段能力边界
    if (a.energy <= 0 && action.type !== 'rest' && action.type !== 'eat') {
      supportedByBody = false;
      failureRisk = Math.max(failureRisk, 0.85);
      successProb = Math.min(successProb, 0.15);
      warnings.push('零精力执行移动/探索必然透支身体');
    } else if (action.type === 'sprint' && a.energy < 8) {
      supportedByBody = false;
      failureRisk = Math.max(failureRisk, 0.65);
      warnings.push('剩余精力不足以安全疾奔');
    } else if (action.type === 'defend' && stage === 'fawn') {
      supportedByBody = false;
      failureRisk = Math.max(failureRisk, 0.90);
      successProb = Math.min(successProb, 0.10);
      warnings.push('幼鹿尚未长出鹿角，无法顶角自卫');
    }

    // 2) 融合已知险地记忆与世界模型即时风险信号（不重复堆叠，取更审慎估计）
    if (context.knownHazardAtDest) {
      failureRisk = Math.max(failureRisk, 0.85);
      successProb = Math.min(successProb, 0.15);
      warnings.push('目标格为已知险地，重入易再次受损');
    }
    if (!isLocomotionAction(action) && context.knownHazardAtOrigin) {
      failureRisk = Math.max(failureRisk, 0.82);
      successProb = Math.min(successProb, 0.18);
      warnings.push('脚下为已知险地，原地停留将继续受损');
    }
    if (context.wmHazardProb !== undefined) {
      failureRisk = Math.max(failureRisk, context.wmHazardProb);
      if (context.wmHazardProb >= 0.22) {
        successProb = Math.min(successProb, clamp01(1 - context.wmHazardProb));
        warnings.push(`陌生地形(${terrain})预测险地风险偏高(${Math.round(context.wmHazardProb * 100)}%)`);
      }
    }
    if (context.wmExhaustionProb !== undefined && context.wmExhaustionProb >= 0.35) {
      failureRisk = Math.max(failureRisk, context.wmExhaustionProb);
      warnings.push('当前体能易触发透支');
    }
    if (wBand === 'harsh' && isLocomotionAction(action) && a.energy <= this.life.tiredAt) {
      warnings.push('雨雪/暗夜且低精力下奔波耗力加重');
    }

    // 3) 安全门控下的不确定性好奇心（Phase 4 核心验收：探索新安全地、绝不因好奇送死！）
    const meta = this.rollingStats();
    let epistemicCuriosityBonus = 0;
    const isRiskyTerrain = terrain === 'wetland_bog' || terrain === 'thorn_bramble' || terrain === 'fungus_hollow' || terrain === 'pit_ground';
    const safeToBeCurious = isLocomotionAction(action)
      && supportedByBody
      && !isRiskyTerrain
      && !context.wildlifeThreat
      && !context.knownHazardAtDest
      && !meta.elevated
      && (a.health ?? 100) >= 50
      && a.energy > this.life.tiredAt
      && a.hunger < this.life.hungryAt
      && failureRisk < this.curiosityRiskCeiling
      && (context.wmHazardProb ?? 0) < this.curiosityRiskCeiling;

    if (safeToBeCurious) {
      const isNew = context.isNewTile ?? ((world.visits[`${dest.x},${dest.y}`] ?? 0) === 0);
      const wmUnc = context.wmUncertainty ?? (1 - est.confidence);
      // 仅对“适度不确定但低危（信息增益高且可控）”的新格给正向好奇心奖励；极高 OOD (>0.45) 反而收敛不盲冲
      if (isNew && wmUnc <= 0.40) {
        const curiosityNeed = clamp01(a.curiosity / 100);
        const infoGain = clamp01(0.45 + wmUnc * 1.4);
        const safetyFactor = clamp01(1 - failureRisk / this.curiosityRiskCeiling);
        epistemicCuriosityBonus = round4(this.maxCuriosityBonus * (0.4 + 0.6 * curiosityNeed) * infoGain * safetyFactor);
      }
    }

    const choiceId = action.type === 'move'
      ? (action.dx === 1 ? 'east' : action.dx === -1 ? 'west' : action.dy === 1 ? 'south' : 'north')
      : action.type === 'sprint'
        ? (action.dx === 1 ? 'sprint_east' : action.dx === -1 ? 'sprint_west' : action.dy === 1 ? 'sprint_south' : 'sprint_north')
        : action.type;

    return {
      choice: choiceId,
      predictedSuccessProb: round4(clamp01(successProb)),
      predictedFailureRisk: round4(clamp01(failureRisk)),
      expectedEnergyCost: est.energyCost,
      expectedHealthRisk: est.healthRisk,
      epistemicCuriosityBonus,
      supportedByBody,
      confidence: est.confidence,
      warnings,
    };
  }

  // 生成面向决策层/LLM 的紧凑自我能力边界摘要
  buildAdvisory(context: SylvaDecisionContext): SylvaSelfModelAdvisory | null {
    const world = context.world;
    const a = world.agent;
    const health = a.health ?? 100;
    const meta = this.rollingStats();
    const wildlifeThreat = isUrgentWildlifeThreat(world, this.life)
      || isEarlyWildlifeAlert(world, this.life)
      || isFrontierFaunaThreat(world, this.life).urgent;

    const bodyReadiness: SylvaSelfModelAdvisory['bodyReadiness'] = health <= 25 || a.energy <= 0 || a.hunger >= 90
      ? 'critical'
      : health <= 50 || a.energy <= this.life.tiredAt || a.hunger >= 75
        ? 'strained'
        : meta.elevated || wildlifeThreat
          ? 'cautious'
          : 'thriving';

    const recommendedStance: SylvaSelfModelAdvisory['recommendedStance'] = wildlifeThreat || bodyReadiness === 'critical'
      ? 'retreat_cautiously'
      : a.energy <= this.life.tiredAt || meta.elevated
        ? 'conserve_and_rest'
        : a.hunger >= this.life.hungryAt
          ? 'forage_focus'
          : 'explore_safely';

    const legal = choices(world, this.life, { clock: this.clock });
    const knownHazards = new Set(context.damage ? context.damage.keys() : []);
    const hereKey = `${a.x},${a.y}`;
    const riskyChoices: Array<{ choice: string; failureRisk: number; reason: string }> = [];
    let bestCuriosity: { choice: string; bonus: number } | null = null;

    for (const c of legal) {
      const d = actionDestination(world, c.action);
      const dk = `${d.x},${d.y}`;
      const assessed = this.assessAction(world, c.action, {
        knownHazardAtOrigin: knownHazards.has(hereKey),
        knownHazardAtDest: knownHazards.has(dk),
        isNewTile: isLocomotionAction(c.action) && (world.visits[dk] ?? 0) === 0,
        wildlifeThreat,
      });
      if (!assessed.supportedByBody || assessed.predictedFailureRisk >= 0.28) {
        riskyChoices.push({
          choice: c.id,
          failureRisk: round2(assessed.predictedFailureRisk),
          reason: assessed.warnings[0] ?? '历史失败风险偏高',
        });
      }
      if (assessed.epistemicCuriosityBonus > 0.5 && (!bestCuriosity || assessed.epistemicCuriosityBonus > bestCuriosity.bonus)) {
        bestCuriosity = { choice: c.id, bonus: assessed.epistemicCuriosityBonus };
      }
    }

    const gaps = this.computeOverconfidentGaps().slice(0, 2).map(g => g.note);
    const curiosityTargetChoice = a.hunger < this.life.hungryAt ? bestCuriosity?.choice : undefined;
    // 仅在存在明确能力边界预警、预测误差抬升、过度自信缺口或饱腹安全探索线索时注入提示词，避免日常状态噪音干扰觅食
    if (!riskyChoices.length && !meta.elevated && !curiosityTargetChoice && !gaps.length) {
      return null;
    }

    return {
      bodyReadiness,
      predictionErrorElevated: meta.elevated,
      recentErrorRate: meta.brier,
      recommendedStance,
      riskyChoices: riskyChoices.sort((u, v) => v.failureRisk - u.failureRisk).slice(0, 3),
      ...(curiosityTargetChoice ? { curiosityTargetChoice } : {}),
      overconfidentGaps: gaps,
    };
  }

  // 行动后真实结果对账：同步更新动态能力表 + 世界模型预测误差 + 自我过度自信缺口（“我以为我会，但我实际不会”）
  observeTransition(transition: SylvaTransitionRecord, worldBefore?: World): void {
    const before = transition.before;
    const after = transition.after;
    const act = transition.action;
    const eBand = energyBandOf(before.energy, this.life.tiredAt);

    let terrain: ObservableTerrainClass = 'unknown';
    let wBand: WeatherBand = 'clear';
    let stage: GrowthStage = 'fawn';
    if (worldBefore) {
      const dest = actionDestination(worldBefore, act);
      const onFord = Boolean(worldBefore.frontier && outerFooting(worldBefore.frontier, dest.x, dest.y) === 'ford');
      const place = isLocomotionAction(act)
        ? resolvePlaceAt(worldBefore, dest.x, dest.y)
        : resolvePlaceAt(worldBefore, before.x, before.y);
      terrain = classifyObservableTerrain(place?.name, isLocomotionAction(act) ? onFord : false);
      const env = environmentOf(worldBefore, this.clock);
      wBand = weatherBandOf(env.weather, env.daylight);
      stage = growthStageOf(worldBefore, this.clock);
    } else if (transition.effects?.environment) {
      wBand = weatherBandOf(transition.effects.environment.weather, transition.effects.environment.daylight);
    }

    // 1) 行动前的自我能力预测（用于计算自我预测 Brier 与过度自信缺口）
    const preEst = this.estimateCapability(act.type, eBand, terrain, wBand);

    const hazard = Boolean(transition.effects?.hazard);
    const exhaustion = Boolean(transition.effects?.exhaustion);
    const predator = Boolean(transition.effects?.predator || transition.effects?.frontierFauna);
    const visitorStartled = transition.effects?.visitor?.kind === 'startle';
    const foodFound = act.type === 'explore' && (transition.outcome.includes('发现') || after.food > before.food);

    const succeeded = isActionOutcomeSuccess({
      actionType: act.type,
      beforeEnergy: before.energy,
      afterEnergy: after.energy,
      beforeHunger: before.hunger,
      afterHunger: after.hunger,
      beforeHealth: before.health ?? 100,
      afterHealth: after.health ?? 100,
      hazardTriggered: hazard,
      exhaustionTriggered: exhaustion,
      predatorHit: predator,
      foodFound,
      visitorStartled,
    });

    // 2) 元认知对账：自我 Brier + 世界模型预测 MAE + 过度自信捕捉
    const actualY = succeeded ? 1 : 0;
    const selfBrier = (preEst.successProb - actualY) ** 2;
    this.rollingBrier.push(selfBrier);
    if (this.rollingBrier.length > 12) this.rollingBrier.shift();

    let wmMae: number | null = null;
    if (transition.prediction) {
      const p = transition.prediction;
      const errs: number[] = [];
      if (p.expectedHungerDelta !== undefined) errs.push(Math.abs(p.expectedHungerDelta - (after.hunger - before.hunger)));
      if (p.expectedEnergyDelta !== undefined) errs.push(Math.abs(p.expectedEnergyDelta - (after.energy - before.energy)));
      if (p.expectedHealthDelta !== undefined) errs.push(Math.abs(p.expectedHealthDelta - ((after.health ?? 100) - (before.health ?? 100))));
      if (errs.length) {
        wmMae = round4(errs.reduce((a, b) => a + b, 0) / errs.length);
        this.rollingBodyMae.push(wmMae);
        if (this.rollingBodyMae.length > 12) this.rollingBodyMae.shift();
      }
    }

    const gapKey = `${act.type}@${terrain}(e=${eBand})`;
    const prevGap = this.overconfidentMap.get(gapKey) ?? { sumPred: 0, sumActual: 0, count: 0 };
    prevGap.sumPred += preEst.successProb;
    prevGap.sumActual += actualY;
    prevGap.count += 1;
    this.overconfidentMap.set(gapKey, prevGap);

    if ((!succeeded && preEst.successProb >= 0.65) || (wmMae !== null && wmMae >= 6.0)) {
      const cause = hazard ? '遭遇险地损耗'
        : exhaustion ? '触发零精力透支'
          : predator ? '遭捕食者击中'
            : visitorStartled ? '受访客惊动'
              : '未达预期收益';
      this.recentSurprises.push({
        tick: transition.tick,
        actionType: act.type,
        contextKey: gapKey,
        predictedSuccess: preEst.successProb,
        actualSuccess: succeeded,
        worldModelBodyMae: wmMae,
        detail: `原预计成功把握 ${Math.round(preEst.successProb * 100)}%，实际${cause}（${transition.outcome.slice(0, 48)}）`,
      });
      if (this.recentSurprises.length > 10) this.recentSurprises.shift();
    }

    // 3) 更新动态能力表（分层统计 + 成长阶段防御能力）
    const obs = {
      succeeded,
      hazard,
      exhaustion,
      predator,
      energyCost: Math.max(0, before.energy - after.energy),
      healthLoss: Math.max(0, (before.health ?? 100) - (after.health ?? 100)),
      hungerDelta: after.hunger - before.hunger,
      tick: transition.tick,
    };
    this.totalObservations += 1;
    this.updateBucket(this.byAction, act.type, obs);
    this.updateBucket(this.byActionEnergy, `${act.type}|e=${eBand}`, obs);
    this.updateBucket(this.byActionTerrain, `${act.type}|t=${terrain}`, obs);
    this.updateBucket(this.byActionFull, `${act.type}|e=${eBand}|t=${terrain}|w=${wBand}`, obs);
    if (act.type === 'defend') {
      this.byGrowthDefend[stage].attempts += 1;
      if (succeeded) this.byGrowthDefend[stage].successes += 1;
    }
  }

  private computeOverconfidentGaps(): OverconfidentGap[] {
    const out: OverconfidentGap[] = [];
    for (const [context, g] of this.overconfidentMap) {
      if (g.count < 2) continue;
      const predAvg = g.sumPred / g.count;
      const actAvg = g.sumActual / g.count;
      if (predAvg - actAvg >= 0.25) {
        out.push({
          context,
          predictedSuccess: round4(predAvg),
          actualSuccess: round4(actAvg),
          count: g.count,
          note: `${context}：原以为成功率 ${Math.round(predAvg * 100)}%，实际仅 ${Math.round(actAvg * 100)}%（${g.count} 次），需降低把握并更谨慎`,
        });
      }
    }
    return out.sort((a, b) => (b.predictedSuccess - b.actualSuccess) - (a.predictedSuccess - a.actualSuccess));
  }

  private computeTopFailureModes(limit = 5): FailureModeSummary[] {
    const out: FailureModeSummary[] = [];
    for (const [pattern, s] of [...this.byActionTerrain.entries(), ...this.byActionEnergy.entries()]) {
      if (s.attempts < 2) continue;
      const failureRate = s.failures / s.attempts;
      if (failureRate < 0.25) continue;
      out.push({
        pattern,
        failureRate: round4(failureRate),
        attempts: s.attempts,
        avgEnergyCost: round2(s.sumEnergyCost / s.attempts),
        avgHealthLoss: round2(s.sumHealthLoss / s.attempts),
      });
    }
    return out
      .sort((a, b) => b.failureRate - a.failureRate || b.attempts - a.attempts)
      .slice(0, limit);
  }

  // 供思考反思模块（reviewThinking）消费的预测误差与能力缺口摘要（§5.5 / §5.7）
  buildMetacognitiveDigest(): SylvaMetacognitiveDigest | null {
    const meta = this.rollingStats();
    const gaps = this.computeOverconfidentGaps().slice(0, 4);
    const failures = this.computeTopFailureModes(4);
    if (!this.recentSurprises.length && !gaps.length && !failures.length && !meta.elevated) {
      return null;
    }
    return {
      predictionErrorElevated: meta.elevated,
      rollingBodyMae: meta.bodyMae,
      selfBrier: meta.brier,
      overconfidentGaps: gaps,
      topFailureModes: failures.map(f => ({ pattern: f.pattern, failureRate: f.failureRate, attempts: f.attempts })),
      recentSurprises: this.recentSurprises.slice(-4).map(s => ({
        tick: s.tick,
        action: s.actionType,
        expected: `预计成功率 ${Math.round(s.predictedSuccess * 100)}%`,
        actual: s.detail,
      })),
    };
  }

  // 重开新的一生时清空局内瞬态误差滑窗，保留已习得的能力边界统计（跨生命自我认知）
  reset(): void {
    this.rollingBrier.length = 0;
    this.rollingBodyMae.length = 0;
    this.recentSurprises.length = 0;
    this.overconfidentMap.clear();
  }

  view(): SelfModelTelemetryView {
    const meta = this.rollingStats();
    return {
      version: this.version,
      totalObservations: this.totalObservations,
      selfBrier: meta.brier,
      rollingBodyMae: meta.bodyMae,
      predictionErrorElevated: meta.elevated,
      capabilityBuckets: this.byActionFull.size,
      growthDefenseProfile: {
        fawn: {
          canAntlerDefend: false,
          attempts: this.byGrowthDefend.fawn.attempts,
          successRate: this.byGrowthDefend.fawn.attempts ? round4(this.byGrowthDefend.fawn.successes / this.byGrowthDefend.fawn.attempts) : 0,
        },
        yearling: {
          canAntlerDefend: true,
          attempts: this.byGrowthDefend.yearling.attempts,
          successRate: this.byGrowthDefend.yearling.attempts ? round4(this.byGrowthDefend.yearling.successes / this.byGrowthDefend.yearling.attempts) : 0.7,
        },
        stag: {
          canAntlerDefend: true,
          attempts: this.byGrowthDefend.stag.attempts,
          successRate: this.byGrowthDefend.stag.attempts ? round4(this.byGrowthDefend.stag.successes / this.byGrowthDefend.stag.attempts) : 0.85,
        },
      },
      overconfidentGaps: this.computeOverconfidentGaps().slice(0, 4),
      topFailureModes: this.computeTopFailureModes(5),
      recentSurprises: [...this.recentSurprises],
    };
  }

  toJSON(): SerializedSelfModel {
    return {
      schemaVersion: 1,
      version: this.version,
      updatedAt: new Date().toISOString(),
      totalObservations: this.totalObservations,
      byAction: Object.fromEntries(this.byAction),
      byActionEnergy: Object.fromEntries(this.byActionEnergy),
      byActionTerrain: Object.fromEntries(this.byActionTerrain),
      byActionFull: Object.fromEntries(this.byActionFull),
      byGrowthDefend: structuredClone(this.byGrowthDefend),
    };
  }

  save(filePath: string): void {
    const target = resolve(filePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(this.toJSON(), null, 2) + '\n', 'utf8');
  }

  static fromJSON(raw: SerializedSelfModel, options: PredictiveSelfModelOptions = {}): PredictiveSelfModel {
    if (!raw || raw.schemaVersion !== 1) throw new Error('无效的 PredictiveSelfModel 序列化数据');
    const sm = new PredictiveSelfModel(options);
    sm.totalObservations = raw.totalObservations || 0;
    sm.byAction = new Map(Object.entries(raw.byAction ?? {}));
    sm.byActionEnergy = new Map(Object.entries(raw.byActionEnergy ?? {}));
    sm.byActionTerrain = new Map(Object.entries(raw.byActionTerrain ?? {}));
    sm.byActionFull = new Map(Object.entries(raw.byActionFull ?? {}));
    if (raw.byGrowthDefend) sm.byGrowthDefend = structuredClone(raw.byGrowthDefend);
    return sm;
  }

  static load(filePath: string, options: PredictiveSelfModelOptions = {}): PredictiveSelfModel {
    const target = resolve(filePath);
    if (!existsSync(target)) return new PredictiveSelfModel(options);
    const raw = JSON.parse(readFileSync(target, 'utf8')) as SerializedSelfModel;
    return PredictiveSelfModel.fromJSON(raw, options);
  }
}
