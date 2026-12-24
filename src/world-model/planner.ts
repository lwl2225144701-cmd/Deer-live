import {
  canOfferKeepsake,
  choices,
  environmentOf,
  isLocomotionAction,
  perceivableVisitor,
  perceive,
  visibleVisitorOffers,
  type Action,
  type Choice,
  type World,
  type WorldClockSettings,
} from '../world/world.ts';
import { isEarlyWildlifeAlert, isUrgentWildlifeThreat } from '../world/predators.ts';
import { isFrontierFaunaThreat } from '../world/frontier.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';
import type {
  SylvaDecisionContext,
  SylvaPlanCandidateSummary,
  SylvaPlannerSlot,
  SylvaPlanSummary,
  SylvaSelfModelSlot,
} from '../agent/sylva-agent.ts';
import {
  actionDestination,
  extractStateFeatures,
  projectHypotheticalWorld,
  type CausalMemoryView,
} from './features.ts';
import type { ShadowWorldModelAdapter } from './shadow-adapter.ts';
import type {
  LearnedWorldModel,
  TransitionStateFeatures,
  WorldModelPrediction,
} from './types.ts';

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const round2 = (n: number) => Math.round(n * 100) / 100;
const clampBody = (v: number) => Math.max(0, Math.min(100, v));

export type ModelBasedPlannerOptions = {
  model: LearnedWorldModel;
  shadowAdapter?: ShadowWorldModelAdapter;
  selfModel?: SylvaSelfModelSlot;
  life?: LifeSettings;
  clock?: Partial<WorldClockSettings>;
  mode?: 'advisory' | 'direct';
  horizon?: 1 | 2;
  discount?: number;
  maxMeanUncertainty?: number;
  maxBestUncertainty?: number;
  maxBestOodScore?: number;
  maxCandidateHazardProb?: number;
  minHealthForPlanning?: number;
  disableInPredatorThreat?: boolean;
  disableInVisitorPresence?: boolean;
};

export type PlannerTelemetryView = {
  version: string;
  mode: 'advisory' | 'direct';
  horizon: 1 | 2;
  totalCalls: number;
  activeCalls: number;
  fallbackCalls: number;
  agreementCount: number;
  agreementRate: number;
  gateReasonCounts: Record<string, number>;
  meanUncertainty: number;
  lastPlan: {
    active: boolean;
    fallbackToBaseline: boolean;
    gateReason: string | null;
    recommendedChoice: string | null;
    meanUncertainty: number;
    maxOodScore: number;
    topChoices: Array<{ choice: string; score: number; hazardProb: number; uncertainty: number }>;
  } | null;
};

type ObservablePlanningContext = {
  visibleFoodKeys: Set<string>;
  visibleFoodAmountByKey: Map<string, number>;
  safeVisibleFoodPositions: Array<{ x: number; y: number }>;
  safeRememberedFoodPositions: Array<{ x: number; y: number }>;
  visibleCellKeys: Set<string>;
  visiblePlaceNameByKey: Map<string, string>;
  reversalChoiceIds: Set<string>;
  immediateReversals: number;
  desirePlaceNames: Set<string>;
  hasLegalEatAtOrigin: boolean;
};

function resolveReversals(world: World, context: SylvaDecisionContext): { ids: Set<string>; count: number } {
  const learning = context.learning;
  const lastMove = learning?.recentMoves?.at(-1);
  if (!lastMove || lastMove.to.x !== world.agent.x || lastMove.to.y !== world.agent.y) {
    return { ids: new Set(), count: 0 };
  }
  const dir = lastMove.from.x > world.agent.x ? 'east'
    : lastMove.from.x < world.agent.x ? 'west'
      : lastMove.from.y > world.agent.y ? 'south'
        : lastMove.from.y < world.agent.y ? 'north'
          : null;
  if (!dir) return { ids: new Set(), count: 0 };
  return {
    ids: new Set([dir, `sprint_${dir}`]),
    count: Math.max(1, learning?.immediateReversals ?? 1),
  };
}

function minManhattan(x: number, y: number, targets: ReadonlyArray<{ x: number; y: number }>): number | null {
  if (!targets.length) return null;
  let best = Infinity;
  for (const t of targets) {
    const d = Math.abs(t.x - x) + Math.abs(t.y - y);
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : null;
}

// Phase 2 模型辅助短程规划器：实现 SylvaPlannerSlot，零副作用地对合法候选动作做 1～2 步 rollout。
// 严格遵循两大安全铁律：
// 1) 仅在低风险场景启用（捕食者威胁、访客互动、危重残血一律静默退回原有基线逻辑）；
// 2) 高不确定性 / 高 OOD 场景自动门控退回原有基线逻辑，绝不拿不可靠预测赌命。
export class ModelBasedPlanner implements SylvaPlannerSlot {
  readonly version: string;
  readonly mode: 'advisory' | 'direct';
  private readonly model: LearnedWorldModel;
  private readonly shadowAdapter?: ShadowWorldModelAdapter;
  private readonly selfModel?: SylvaSelfModelSlot;
  private readonly life: LifeSettings;
  private readonly clock?: Partial<WorldClockSettings>;
  private readonly horizon: 1 | 2;
  private readonly discount: number;
  private readonly maxMeanUncertainty: number;
  private readonly maxBestUncertainty: number;
  private readonly maxBestOodScore: number;
  private readonly maxCandidateHazardProb: number;
  private readonly minHealthForPlanning: number;
  private readonly disableInPredatorThreat: boolean;
  private readonly disableInVisitorPresence: boolean;

  private totalCalls = 0;
  private activeCalls = 0;
  private fallbackCalls = 0;
  private agreementCount = 0;
  private sumUncertainty = 0;
  private readonly gateReasonCounts: Record<string, number> = {};
  private lastPlan: PlannerTelemetryView['lastPlan'] = null;

  constructor(options: ModelBasedPlannerOptions) {
    this.model = options.model;
    this.shadowAdapter = options.shadowAdapter;
    this.selfModel = options.selfModel;
    this.life = options.life ? structuredClone(options.life) : structuredClone(DEFAULT_SETTINGS.life);
    this.clock = options.clock ? structuredClone(options.clock) : undefined;
    this.mode = options.mode ?? 'advisory';
    this.horizon = options.horizon ?? 2;
    this.discount = options.discount ?? 0.65;
    this.maxMeanUncertainty = options.maxMeanUncertainty ?? 0.42;
    this.maxBestUncertainty = options.maxBestUncertainty ?? 0.38;
    this.maxBestOodScore = options.maxBestOodScore ?? 0.50;
    this.maxCandidateHazardProb = options.maxCandidateHazardProb ?? 0.20;
    this.minHealthForPlanning = options.minHealthForPlanning ?? 20;
    this.disableInPredatorThreat = options.disableInPredatorThreat ?? true;
    this.disableInVisitorPresence = options.disableInVisitorPresence ?? true;
    this.version = `planner-v1(${options.model.kind}@${options.model.version})`;
  }

  private evaluateLowRiskGate(world: World, memory: CausalMemoryView): string | null {
    if (world.dead) return 'world_dead';
    if ((world.agent.health ?? 100) <= this.minHealthForPlanning) return 'critical_health';
    if (this.disableInPredatorThreat) {
      if (isUrgentWildlifeThreat(world, this.life) || isEarlyWildlifeAlert(world, this.life)) {
        return 'high_risk_wildlife';
      }
      const frontierThreat = isFrontierFaunaThreat(world, this.life);
      if (frontierThreat.urgent || frontierThreat.early) {
        return 'high_risk_frontier_fauna';
      }
      if ((world.startledUntilTick ?? 0) > world.tick) {
        return 'high_risk_startled';
      }
      if (memory.lastPredatorTick !== undefined && world.tick - memory.lastPredatorTick <= 2) {
        return 'high_risk_recent_predator';
      }
    }
    if (this.disableInVisitorPresence && perceivableVisitor(world, this.life)?.present) {
      return 'visitor_interaction';
    }
    return null;
  }

  private buildCausalMemory(world: World, context: SylvaDecisionContext, perceived: ReturnType<typeof perceive>): CausalMemoryView {
    const base = this.shadowAdapter?.memoryView();
    const knownHazards = new Set<string>(base?.knownHazards ?? []);
    if (context.damage) {
      for (const posKey of context.damage.keys()) knownHazards.add(posKey);
    }

    const seenFood = new Set<string>(base?.seenFood ?? []);
    for (const cell of perceived.nearby) {
      const k = `${cell.x},${cell.y}`;
      if (cell.food > 0) seenFood.add(k);
      else if (cell.x === world.agent.x && cell.y === world.agent.y) seenFood.delete(k);
    }
    for (const offer of visibleVisitorOffers(world, this.life)) {
      if (offer.food > 0) seenFood.add(`${offer.x},${offer.y}`);
    }

    const recentEmptyAt = new Map<string, number>(base?.recentEmptyAt ?? []);
    if (context.learning?.facts) {
      for (const f of context.learning.facts) {
        const k = `${f.x},${f.y}`;
        if (f.lastFood <= 0 && !seenFood.has(k) && world.tick - f.lastTick <= 12) {
          const prev = recentEmptyAt.get(k);
          if (prev === undefined || f.lastTick > prev) recentEmptyAt.set(k, f.lastTick);
        }
      }
    }

    return {
      knownHazards,
      seenFood,
      recentEmptyAt,
      lastPredatorTick: base?.lastPredatorTick ?? -999,
      emptyWindowTicks: base?.emptyWindowTicks ?? 12,
    };
  }

  // 用世界模型预估某格是否属于高风险地貌（零隐藏真相泄漏，仅使用可观察地名类别与已知险地记忆）
  private isCellPredictedRisky(
    world: World,
    x: number,
    y: number,
    memory: CausalMemoryView,
  ): boolean {
    const k = `${x},${y}`;
    if (memory.knownHazards.has(k)) return true;
    const probeWorld: World = {
      ...world,
      agent: { ...world.agent, x, y },
    };
    const fStay = extractStateFeatures(probeWorld, { type: 'rest' }, memory, this.clock);
    const fMove = extractStateFeatures(
      { ...world, agent: { ...world.agent, x: x - 1, y } },
      { type: 'move', dx: 1, dy: 0 },
      memory,
      this.clock,
    );
    const pMove = this.model.predict(fMove);
    const pStay = this.model.predict(fStay);
    return Math.max(pMove.expected.hazardProb, pStay.expected.hazardProb) >= this.maxCandidateHazardProb;
  }

  private buildObservableContext(
    world: World,
    context: SylvaDecisionContext,
    perceived: ReturnType<typeof perceive>,
    legalChoices: readonly Choice[],
    memory: CausalMemoryView,
  ): ObservablePlanningContext {
    const visibleFoodKeys = new Set<string>();
    const visibleFoodAmountByKey = new Map<string, number>();
    const safeVisibleFoodPositions: Array<{ x: number; y: number }> = [];
    const visibleCellKeys = new Set<string>();
    const visiblePlaceNameByKey = new Map<string, string>();

    for (const cell of perceived.nearby) {
      const k = `${cell.x},${cell.y}`;
      visibleCellKeys.add(k);
      if (cell.name) visiblePlaceNameByKey.set(k, cell.name);
      if (cell.food > 0) {
        visibleFoodKeys.add(k);
        visibleFoodAmountByKey.set(k, (visibleFoodAmountByKey.get(k) ?? 0) + cell.food);
        if (!this.isCellPredictedRisky(world, cell.x, cell.y, memory)) {
          safeVisibleFoodPositions.push({ x: cell.x, y: cell.y });
        }
      }
    }
    for (const offer of visibleVisitorOffers(world, this.life)) {
      if (offer.food > 0) {
        const k = `${offer.x},${offer.y}`;
        visibleFoodKeys.add(k);
        visibleFoodAmountByKey.set(k, (visibleFoodAmountByKey.get(k) ?? 0) + offer.food);
        if (!this.isCellPredictedRisky(world, offer.x, offer.y, memory)) {
          safeVisibleFoodPositions.push({ x: offer.x, y: offer.y });
        }
      }
    }

    const safeRememberedFoodPositions: Array<{ x: number; y: number }> = [];
    for (const mem of context.memories) {
      if (mem.foodRemaining > 0 && !this.isCellPredictedRisky(world, mem.x, mem.y, memory)) {
        safeRememberedFoodPositions.push({ x: mem.x, y: mem.y });
      }
    }

    const desirePlaceNames = new Set<string>();
    for (const d of context.desires ?? []) {
      const target = d.metric?.place;
      if (target) desirePlaceNames.add(target);
    }

    const reversal = resolveReversals(world, context);
    return {
      visibleFoodKeys,
      visibleFoodAmountByKey,
      safeVisibleFoodPositions,
      safeRememberedFoodPositions,
      visibleCellKeys,
      visiblePlaceNameByKey,
      reversalChoiceIds: reversal.ids,
      immediateReversals: reversal.count,
      desirePlaceNames,
      hasLegalEatAtOrigin: legalChoices.some(c => c.id === 'eat'),
    };
  }

  private scoreStep(
    world: World,
    choice: Choice,
    pred: WorldModelPrediction,
    features: TransitionStateFeatures,
    obs: ObservablePlanningContext,
    isStep2: boolean,
  ): { score: number; notes: string[] } {
    const a = world.agent;
    const hunger = a.hunger;
    const energy = a.energy;
    const health = a.health ?? 100;
    const nextHunger = clampBody(hunger + pred.expected.hungerDelta);
    const nextEnergy = clampBody(energy + pred.expected.energyDelta);
    const env = environmentOf(world, this.clock);
    const notes: string[] = [];

    let score = 0;

    // 1) 健康与风险安全项（最高权重，非对称风险厌恶）
    if (pred.expected.healthDelta < 0) {
      score += pred.expected.healthDelta * 4.5;
      if (pred.expected.healthDelta <= -1.6) {
        notes.push(`预计伤健康(${round2(pred.expected.healthDelta)})`);
      }
    } else if (pred.expected.healthDelta > 0) {
      score += pred.expected.healthDelta * 1.4;
    }

    score -= pred.expected.hazardProb * 32.0;
    if (pred.expected.hazardProb >= this.maxCandidateHazardProb) {
      notes.push(`预测险地风险较高(${Math.round(pred.expected.hazardProb * 100)}%)`);
    }
    if (features.knownHazardAtDest) {
      score -= 18.0;
      notes.push('目标格为已知险地');
    }
    if (features.knownHazardAtOrigin && !features.knownHazardAtDest && isLocomotionAction(choice.action)) {
      score += 12.0;
      notes.push('脱离脚下已知险地');
    }

    // 2) 零精力透支防范
    score -= pred.expected.exhaustionProb * 14.0;
    if (features.energyZero && choice.action.type !== 'rest' && choice.action.type !== 'eat') {
      if (!features.knownHazardAtOrigin) {
        score -= 10.0;
        notes.push('零精力勉强行动易透支');
      }
    }

    // 3) 饥饿边际效用（由世界模型预测的 hungerDelta 驱动；零携带模式下 explore 仅嗅闻不进食，不给虚高解饥分）
    const maxCarry = this.life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
    const effectiveHungerDelta = (maxCarry === 0 && choice.action.type === 'explore')
      ? Math.max(0, pred.expected.hungerDelta)
      : pred.expected.hungerDelta;
    const effectiveNextHunger = clampBody(hunger + effectiveHungerDelta);
    const wHunger = hunger >= 80
      ? 1.15
      : hunger >= this.life.hungryAt
        ? 0.85
        : hunger >= 40
          ? 0.45
          : hunger >= 25
            ? 0.15
            : 0;
    score += -effectiveHungerDelta * wHunger;
    if (choice.action.type === 'eat') {
      if (hunger < 25) {
        score -= 9.0;
        notes.push('当前已饱不必进食');
      } else if (pred.expected.hungerDelta <= -6) {
        notes.push(`预计解饥(${round2(pred.expected.hungerDelta)})`);
      }
    }
    if (effectiveNextHunger >= 85) {
      score -= (effectiveNextHunger - 84) * 1.2;
    }

    // 4) 精力边际效用（由世界模型预测的 energyDelta 驱动）
    const wEnergy = energy <= 10
      ? 0.95
      : energy <= this.life.tiredAt
        ? 0.65
        : energy <= 50
          ? 0.25
          : 0.08;
    score += pred.expected.energyDelta * wEnergy;
    if (choice.action.type === 'rest') {
      const restingForSanctuaryHeal = features.onCottage && health < 70 && hunger < this.life.hungryAt;
      if (energy >= 75 && !restingForSanctuaryHeal) {
        score -= hunger >= this.life.hungryAt ? 12.0 : 8.5;
        notes.push('精力充沛无须原地多歇');
      } else if (energy >= 58 && hunger >= this.life.hungryAt && !restingForSanctuaryHeal) {
        score -= 4.5;
        notes.push('当前偏饿且精力尚足，宜先觅食');
      } else if (energy <= this.life.tiredAt && !features.knownHazardAtOrigin && pred.expected.energyDelta >= 6) {
        notes.push(`安全恢复精力(+${round2(pred.expected.energyDelta)})`);
      }
    }
    if (nextEnergy <= 5 && choice.action.type !== 'rest') {
      score -= 5.0;
    }

    // 5) 探索、觅食与移动效率（仅使用可观察视野与记忆，零隐藏真相泄漏）
    if (choice.action.type === 'explore') {
      const foodBonus = features.seenEmptyAtOriginRecently ? 0 : pred.expected.foodFoundProb * (hunger >= 45 ? 10.0 : 5.0);
      score += foodBonus;
      if (features.seenEmptyAtOriginRecently) {
        score -= hunger >= this.life.hungryAt ? 18.0 : 10.0;
        notes.push('近期已嗅为空地');
      } else if (features.seenFoodAtOrigin && obs.hasLegalEatAtOrigin && hunger >= 40) {
        score -= 5.0;
        notes.push('脚下已有可见食物可直接进食');
      } else if (pred.expected.foodFoundProb >= 0.4) {
        notes.push(`嗅闻发现食源概率较高(${Math.round(pred.expected.foodFoundProb * 100)}%)`);
      }
    }

    if (isLocomotionAction(choice.action)) {
      const dest = actionDestination(world, choice.action);
      const destKey = `${dest.x},${dest.y}`;
      const safeMove = pred.expected.hazardProb < this.maxCandidateHazardProb && !features.knownHazardAtDest;

      if (features.isNewTile && safeMove) {
        score += a.curiosity >= 50 ? 4.2 : 2.6;
        notes.push('踏足安全新格');
      }

      // 饥饿时优先拉近与安全可见/记忆食源点的距离
      if (hunger >= 40 && safeMove) {
        const curVisDist = minManhattan(a.x, a.y, obs.safeVisibleFoodPositions);
        const nextVisDist = minManhattan(dest.x, dest.y, obs.safeVisibleFoodPositions);
        if (curVisDist !== null && nextVisDist !== null) {
          if (nextVisDist < curVisDist) {
            score += hunger >= this.life.hungryAt ? 6.2 : 4.2;
            notes.push('靠近安全可见食物');
          } else if (nextVisDist > curVisDist && hunger >= this.life.hungryAt) {
            score -= 1.6;
          }
        } else {
          const curMemDist = minManhattan(a.x, a.y, obs.safeRememberedFoodPositions);
          const nextMemDist = minManhattan(dest.x, dest.y, obs.safeRememberedFoodPositions);
          if (curMemDist !== null && nextMemDist !== null && nextMemDist < curMemDist) {
            score += 3.0;
            notes.push('靠近记忆食源');
          }
        }
      }

      // 仅对 step 1 应用原路折返与反复踩旧格惩罚
      if (!isStep2) {
        const steppingOntoFood = obs.visibleFoodKeys.has(destKey) && hunger >= 40;
        if (obs.reversalChoiceIds.has(choice.id) && !features.knownHazardAtOrigin && !steppingOntoFood) {
          score -= obs.immediateReversals >= 2 ? 7.0 : 4.5;
          notes.push('避免原路折返空耗');
        }
        if (features.destVisits >= 2 && !steppingOntoFood && !features.knownHazardAtOrigin) {
          score -= Math.min(3.0, features.destVisits * 0.6);
        }
      }

      // 轻量心愿方向加分（不覆盖安全与生存）
      if (safeMove && obs.desirePlaceNames.size > 0) {
        const destPlaceName = obs.visiblePlaceNameByKey.get(destKey);
        if (destPlaceName && obs.desirePlaceNames.has(destPlaceName)) {
          score += 1.2;
        }
      }
    }

    // 6) 保守不确定性折扣（§5.2：不确定性越高越保守）
    score -= pred.uncertainty * 6.0;

    // 7) 预测性自我模型修正与安全门控不确定性好奇心（Phase 4，仅在挂载 selfModel 时启用）
    if (this.selfModel?.assessAction) {
      const assessed = this.selfModel.assessAction(world, choice.action, {
        knownHazardAtOrigin: features.knownHazardAtOrigin,
        knownHazardAtDest: features.knownHazardAtDest,
        wmHazardProb: pred.expected.hazardProb,
        wmUncertainty: pred.uncertainty,
        wmExhaustionProb: pred.expected.exhaustionProb,
        isNewTile: features.isNewTile,
        wildlifeThreat: features.recentPredatorThreat,
      });
      if (!assessed.supportedByBody) {
        score -= 12.0;
        if (assessed.warnings[0]) notes.push(assessed.warnings[0]);
      }
      if (assessed.predictedFailureRisk >= 0.25) {
        score -= assessed.predictedFailureRisk * 14.0;
      }
      if (!isStep2 && assessed.epistemicCuriosityBonus > 0) {
        score += assessed.epistemicCuriosityBonus;
        if (assessed.epistemicCuriosityBonus >= 1.2) {
          notes.push('安全可控新地探索(好奇心)');
        }
      }
    }

    return { score: round4(score), notes };
  }

  private evaluateStep2Best(
    world: World,
    step1Choice: Choice,
    step1Pred: WorldModelPrediction,
    memory: CausalMemoryView,
    obs: ObservablePlanningContext,
  ): { bestValue: number; bestChoice: string } | null {
    if (this.horizon < 2) return null;
    const projected = projectHypotheticalWorld(world, step1Choice.action, step1Pred);
    const dest = actionDestination(world, step1Choice.action);
    const destKey = `${dest.x},${dest.y}`;
    const step2Choices: Choice[] = [
      { id: 'rest', label: 'rest', action: { type: 'rest' } },
      { id: 'explore', label: 'explore', action: { type: 'explore' } },
    ];
    // 零泄漏约束：仅当该格在 step 0 视野内已客观可见仍有剩余食物（或随身有粮）时，step 2 才允许模拟 eat！
    const maxCarry = this.life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
    const initialFoodAtDest = obs.visibleFoodAmountByKey.get(destKey) ?? 0;
    const remainingFoodAtDest = step1Choice.action.type === 'eat'
      ? Math.max(0, initialFoodAtDest - 1)
      : initialFoodAtDest;
    const canEatAtDest = (maxCarry === 0 && remainingFoodAtDest > 0)
      || (maxCarry > 0 && projected.agent.food > 0);
    if (canEatAtDest) {
      step2Choices.push({ id: 'eat', label: 'eat', action: { type: 'eat' } });
    }
    // 仅允许在 step 0 已可见格子范围内推演 step 2 的 1 步移动，杜绝偷看视野外地形。
    const legalStep2Moves = choices(projected, this.life, { clock: this.clock }).filter(c => {
      if (c.action.type !== 'move') return false;
      const nx = projected.agent.x + c.action.dx;
      const ny = projected.agent.y + c.action.dy;
      return obs.visibleCellKeys.has(`${nx},${ny}`);
    });
    step2Choices.push(...legalStep2Moves);

    // 构造 step 2 严格因果记忆（若 step 1 已吃光不重复假设仍有食源）
    const step2SeenFood = new Set(memory.seenFood);
    if (remainingFoodAtDest <= 0) {
      step2SeenFood.delete(destKey);
    }
    const step2Mem: CausalMemoryView = {
      ...memory,
      seenFood: step2SeenFood,
    };
    const step2Obs: ObservablePlanningContext = {
      ...obs,
      hasLegalEatAtOrigin: canEatAtDest,
    };

    let bestVal = -Infinity;
    let bestChoice = 'rest';
    for (const c2 of step2Choices) {
      const f2 = extractStateFeatures(projected, c2.action, step2Mem, this.clock);
      const p2 = this.model.predict(f2);
      const { score } = this.scoreStep(projected, c2, p2, f2, step2Obs, true);
      const damped = score * Math.max(0.25, 1 - p2.uncertainty);
      if (damped > bestVal) {
        bestVal = damped;
        bestChoice = c2.id;
      }
    }
    if (!Number.isFinite(bestVal)) return null;
    return { bestValue: round4(bestVal), bestChoice };
  }

  private recordGateFallback(reason: string, meanUncertainty = 0, maxOodScore = 0, candidates: SylvaPlanCandidateSummary[] = []): SylvaPlanSummary {
    this.fallbackCalls += 1;
    this.gateReasonCounts[reason] = (this.gateReasonCounts[reason] ?? 0) + 1;
    const summary: SylvaPlanSummary = {
      active: false,
      fallbackToBaseline: true,
      gateReason: reason,
      horizon: this.horizon,
      recommendedChoice: null,
      recommendedAction: null,
      recommendedReason: null,
      meanUncertainty: round4(meanUncertainty),
      maxOodScore: round4(maxOodScore),
      candidates,
    };
    this.lastPlan = {
      active: false,
      fallbackToBaseline: true,
      gateReason: reason,
      recommendedChoice: null,
      meanUncertainty: summary.meanUncertainty,
      maxOodScore: summary.maxOodScore,
      topChoices: candidates.slice(0, 3).map(c => ({
        choice: c.choice,
        score: round2(c.score),
        hazardProb: round2(c.step1.hazardProb),
        uncertainty: round2(c.step1.uncertainty),
      })),
    };
    return summary;
  }

  plan(context: SylvaDecisionContext): SylvaPlanSummary {
    this.totalCalls += 1;
    const world = context.world;
    const visitorFamiliar = context.visitorSummary?.stage === 'familiar';
    const canGift = canOfferKeepsake(world, this.life, visitorFamiliar);
    const perceived = perceive(world, this.life, { canGift, clock: this.clock });
    const memory = this.buildCausalMemory(world, context, perceived);

    // 1) 低风险场景门禁：高危捕食者、访客互动、危重残血一律静默退回原有逻辑
    const sceneGate = this.evaluateLowRiskGate(world, memory);
    if (sceneGate) {
      return this.recordGateFallback(sceneGate);
    }

    const legal = choices(world, this.life, { canGift, clock: this.clock });
    if (!legal.length) {
      return this.recordGateFallback('no_legal_choices');
    }

    const obs = this.buildObservableContext(world, context, perceived, legal, memory);
    const evaluated: SylvaPlanCandidateSummary[] = [];
    let uncSum = 0;
    let maxOod = 0;

    for (const c of legal) {
      const f1 = extractStateFeatures(world, c.action, memory, this.clock);
      const p1 = this.model.predict(f1);
      uncSum += p1.uncertainty;
      if (p1.oodScore > maxOod) maxOod = p1.oodScore;

      const s1 = this.scoreStep(world, c, p1, f1, obs, false);
      const isEscapingKnownHazard = f1.knownHazardAtOrigin && !f1.knownHazardAtDest && isLocomotionAction(c.action);
      const disqualified = !isEscapingKnownHazard && (
        p1.expected.hazardProb >= this.maxCandidateHazardProb
        || f1.knownHazardAtDest
      );

      const step2 = !disqualified ? this.evaluateStep2Best(world, c, p1, memory, obs) : null;
      const totalScore = round4(s1.score + (step2 ? this.discount * step2.bestValue : 0));

      evaluated.push({
        choice: c.id,
        action: structuredClone(c.action),
        score: totalScore,
        step1: {
          hungerDelta: p1.expected.hungerDelta,
          energyDelta: p1.expected.energyDelta,
          healthDelta: p1.expected.healthDelta,
          hazardProb: p1.expected.hazardProb,
          foodFoundProb: p1.expected.foodFoundProb,
          exhaustionProb: p1.expected.exhaustionProb,
          uncertainty: p1.uncertainty,
          oodScore: p1.oodScore,
        },
        ...(step2 ? { step2BestValue: step2.bestValue, step2BestChoice: step2.bestChoice } : {}),
        notes: s1.notes,
        ...(disqualified ? { disqualified: true } : {}),
      });
    }

    // 优先排未淘汰候选，再按总分降序、不确定性升序、choice 字典序稳定排序（确保 100% 确定性复现）
    evaluated.sort((a, b) => {
      if (Boolean(a.disqualified) !== Boolean(b.disqualified)) return a.disqualified ? 1 : -1;
      if (Math.abs(b.score - a.score) > 1e-6) return b.score - a.score;
      if (Math.abs(a.step1.uncertainty - b.step1.uncertainty) > 1e-6) return a.step1.uncertainty - b.step1.uncertainty;
      return a.choice.localeCompare(b.choice);
    });

    const meanUncertainty = uncSum / evaluated.length;
    this.sumUncertainty += meanUncertainty;

    // 2) 不确定性与 OOD 门控：陌生/不可靠区域坚决回退原有逻辑
    if (meanUncertainty > this.maxMeanUncertainty) {
      return this.recordGateFallback('high_mean_uncertainty', meanUncertainty, maxOod, evaluated);
    }

    const best = evaluated.find(c => !c.disqualified);
    if (!best) {
      return this.recordGateFallback('all_candidates_high_risk', meanUncertainty, maxOod, evaluated);
    }
    if (best.step1.uncertainty > this.maxBestUncertainty || best.step1.oodScore > this.maxBestOodScore) {
      return this.recordGateFallback('high_candidate_uncertainty', meanUncertainty, maxOod, evaluated);
    }

    this.activeCalls += 1;
    const noteSummary = best.notes.slice(0, 2).join('，');
    const recommendedReason = `世界模型${this.horizon}步规划推荐 ${best.choice}（预计饥饿${best.step1.hungerDelta >= 0 ? '+' : ''}${round2(best.step1.hungerDelta)}、精力${best.step1.energyDelta >= 0 ? '+' : ''}${round2(best.step1.energyDelta)}、险地风险${Math.round(best.step1.hazardProb * 100)}%${noteSummary ? `；${noteSummary}` : ''}）`;

    this.lastPlan = {
      active: true,
      fallbackToBaseline: false,
      gateReason: null,
      recommendedChoice: best.choice,
      meanUncertainty: round4(meanUncertainty),
      maxOodScore: round4(maxOod),
      topChoices: evaluated.slice(0, 3).map(c => ({
        choice: c.choice,
        score: round2(c.score),
        hazardProb: round2(c.step1.hazardProb),
        uncertainty: round2(c.step1.uncertainty),
      })),
    };

    return {
      active: true,
      fallbackToBaseline: false,
      gateReason: null,
      horizon: this.horizon,
      recommendedChoice: best.choice,
      recommendedAction: structuredClone(best.action),
      recommendedReason,
      meanUncertainty: round4(meanUncertainty),
      maxOodScore: round4(maxOod),
      candidates: evaluated,
    };
  }

  observeOutcome(_tick: number, chosenChoice: string, plan: SylvaPlanSummary): void {
    if (plan.active && !plan.fallbackToBaseline && plan.recommendedChoice === chosenChoice) {
      this.agreementCount += 1;
    }
  }

  reset(): void {
    this.totalCalls = 0;
    this.activeCalls = 0;
    this.fallbackCalls = 0;
    this.agreementCount = 0;
    this.sumUncertainty = 0;
    for (const k of Object.keys(this.gateReasonCounts)) delete this.gateReasonCounts[k];
    this.lastPlan = null;
  }

  view(): PlannerTelemetryView {
    return {
      version: this.version,
      mode: this.mode,
      horizon: this.horizon,
      totalCalls: this.totalCalls,
      activeCalls: this.activeCalls,
      fallbackCalls: this.fallbackCalls,
      agreementCount: this.agreementCount,
      agreementRate: this.activeCalls > 0 ? round4(this.agreementCount / this.activeCalls) : 0,
      gateReasonCounts: { ...this.gateReasonCounts },
      meanUncertainty: this.totalCalls > 0 ? round4(this.sumUncertainty / this.totalCalls) : 0,
      lastPlan: this.lastPlan ? structuredClone(this.lastPlan) : null,
    };
  }
}
