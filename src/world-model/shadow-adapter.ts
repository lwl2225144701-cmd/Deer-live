import {
  isLocomotionAction,
  type Action,
  type World,
} from '../world/world.ts';
import type {
  SylvaPredictionRecord,
  SylvaTransitionRecord,
  SylvaWorldModelSlot,
} from '../agent/sylva-agent.ts';
import {
  extractStateFeatures,
  type CausalMemoryView,
} from './features.ts';
import type {
  LearnedWorldModel,
  TransitionStateFeatures,
  WorldModelPrediction,
} from './types.ts';

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export type ShadowPredictionError = {
  tick: number;
  actionType: Action['type'];
  hungerAbsErr: number;
  energyAbsErr: number;
  healthAbsErr: number;
  curiosityAbsErr: number;
  hazardBrier: number;
  uncertainty: number;
  oodScore: number;
};

export type ShadowWorldModelView = {
  mode: 'shadow';
  modelKind: string;
  modelVersion: string;
  observations: number;
  mae: {
    hunger: number;
    energy: number;
    health: number;
    curiosity: number;
  };
  hazardBrier: number;
  meanUncertainty: number;
  meanOodScore: number;
  lastPrediction: WorldModelPrediction | null;
  recentErrors: ShadowPredictionError[];
};

// Phase 1 Shadow Mode 适配器：实现 SylvaAgent 的 SylvaWorldModelSlot 插槽。
// 只在后台静默做“动作前预测 → 行动后与世界引擎真相核对误差”，绝不修改动作或干预决策。
export class ShadowWorldModelAdapter implements SylvaWorldModelSlot {
  readonly version: string;
  private readonly model: LearnedWorldModel;
  private readonly knownHazards = new Set<string>();
  private readonly seenFood = new Set<string>();
  private readonly recentEmptyAt = new Map<string, number>();
  private lastPredatorTick = -999;

  private pendingPrediction: { tick: number; actionType: Action['type']; pred: WorldModelPrediction } | null = null;
  private lastPrediction: WorldModelPrediction | null = null;
  private observations = 0;
  private sumHungerErr = 0;
  private sumEnergyErr = 0;
  private sumHealthErr = 0;
  private sumCuriosityErr = 0;
  private sumHazardBrier = 0;
  private sumUncertainty = 0;
  private sumOodScore = 0;
  private readonly recentErrors: ShadowPredictionError[] = [];

  constructor(model: LearnedWorldModel) {
    this.model = model;
    this.version = `${model.kind}@${model.version}`;
  }

  memoryView(): CausalMemoryView {
    return {
      knownHazards: this.knownHazards,
      seenFood: this.seenFood,
      recentEmptyAt: this.recentEmptyAt,
      lastPredatorTick: this.lastPredatorTick,
      emptyWindowTicks: 12,
    };
  }

  // 纯只读预测：绝不修改 pendingPrediction 或观测统计，可安全供 Planner 对多个候选动作并发/循环推演。
  predictReadOnly(world: World, action: Action, memoryOverride?: CausalMemoryView): WorldModelPrediction {
    const features = extractStateFeatures(world, action, memoryOverride ?? this.memoryView());
    return this.model.predict(features);
  }

  predictDetailed(world: World, action: Action): WorldModelPrediction {
    const pred = this.predictReadOnly(world, action);
    this.pendingPrediction = { tick: world.tick + 1, actionType: action.type, pred };
    this.lastPrediction = pred;
    return pred;
  }

  reset(): void {
    this.knownHazards.clear();
    this.seenFood.clear();
    this.recentEmptyAt.clear();
    this.lastPredatorTick = -999;
    this.pendingPrediction = null;
    this.lastPrediction = null;
    this.observations = 0;
    this.sumHungerErr = 0;
    this.sumEnergyErr = 0;
    this.sumHealthErr = 0;
    this.sumCuriosityErr = 0;
    this.sumHazardBrier = 0;
    this.sumUncertainty = 0;
    this.sumOodScore = 0;
    this.recentErrors.length = 0;
  }

  predict(world: World, action: Action): SylvaPredictionRecord {
    const pred = this.predictDetailed(world, action);
    return {
      expectedHungerDelta: pred.expected.hungerDelta,
      expectedEnergyDelta: pred.expected.energyDelta,
      expectedHealthDelta: pred.expected.healthDelta,
      expectedHazardProb: pred.expected.hazardProb,
      confidence: pred.confidence,
      uncertainty: pred.uncertainty,
      horizon: pred.horizon,
      evidenceIds: pred.evidenceIds,
    };
  }

  observeTransition(transition: SylvaTransitionRecord): void {
    const before = transition.before;
    const after = transition.after;
    const fromKey = `${before.x},${before.y}`;
    const destKey = `${after.x},${after.y}`;

    // 若动作前尚未手动触发 predict()，使用最小因果状态即时补算一次 shadow 预测以便闭环统计误差。
    let pred = this.pendingPrediction && this.pendingPrediction.tick === transition.tick
      ? this.pendingPrediction.pred
      : null;
    if (!pred) {
      const emptyTick = this.recentEmptyAt.get(fromKey);
      const fallbackFeatures: TransitionStateFeatures = {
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
        actionType: transition.action.type,
        isLocomotion: isLocomotionAction(transition.action),
        isNewTile: false,
        fromVisits: 1,
        destVisits: 1,
        onFord: transition.outcome.includes('涉过浅水'),
        onCottage: false,
        knownHazardAtOrigin: this.knownHazards.has(fromKey),
        knownHazardAtDest: this.knownHazards.has(destKey),
        seenFoodAtOrigin: this.seenFood.has(fromKey),
        seenEmptyAtOriginRecently: emptyTick !== undefined && (transition.tick - emptyTick <= 12),
        recentPredatorThreat: transition.tick - this.lastPredatorTick <= 3,
        originTerrainClass: 'unknown',
        destTerrainClass: 'unknown',
        clockEnabled: transition.worldTimeMinutes !== undefined,
        isFrontier: false,
        daylight: 'unknown',
        weather: 'unknown',
        season: 'unknown',
        cottageLampOn: false,
      };
      pred = this.model.predict(fallbackFeatures);
      this.lastPrediction = pred;
    }
    this.pendingPrediction = null;

    const actualHungerDelta = after.hunger - before.hunger;
    const actualEnergyDelta = after.energy - before.energy;
    const actualHealthDelta = (after.health ?? 100) - (before.health ?? 100);
    const actualCuriosityDelta = after.curiosity - before.curiosity;
    const actualHazard = transition.effects?.hazard ? 1 : 0;

    const err: ShadowPredictionError = {
      tick: transition.tick,
      actionType: transition.action.type,
      hungerAbsErr: round4(Math.abs(pred.expected.hungerDelta - actualHungerDelta)),
      energyAbsErr: round4(Math.abs(pred.expected.energyDelta - actualEnergyDelta)),
      healthAbsErr: round4(Math.abs(pred.expected.healthDelta - actualHealthDelta)),
      curiosityAbsErr: round4(Math.abs(pred.expected.curiosityDelta - actualCuriosityDelta)),
      hazardBrier: round4((pred.expected.hazardProb - actualHazard) ** 2),
      uncertainty: pred.uncertainty,
      oodScore: pred.oodScore,
    };

    this.observations += 1;
    this.sumHungerErr += err.hungerAbsErr;
    this.sumEnergyErr += err.energyAbsErr;
    this.sumHealthErr += err.healthAbsErr;
    this.sumCuriosityErr += err.curiosityAbsErr;
    this.sumHazardBrier += err.hazardBrier;
    this.sumUncertainty += err.uncertainty;
    this.sumOodScore += err.oodScore;
    this.recentErrors.push(err);
    if (this.recentErrors.length > 10) this.recentErrors.shift();

    // 更新严格因果内部记忆（供后续 tick > t 使用）
    if (transition.effects?.hazard) {
      const hx = transition.effects.hazard.x ?? before.x;
      const hy = transition.effects.hazard.y ?? before.y;
      this.knownHazards.add(`${hx},${hy}`);
    }
    if (transition.effects?.meal) {
      this.recentEmptyAt.delete(fromKey);
      if (transition.outcome.includes('还剩 0 份')) this.seenFood.delete(fromKey);
      else this.seenFood.add(fromKey);
    } else if (transition.action.type === 'explore') {
      if (transition.outcome.includes('发现') || after.food > before.food) {
        this.seenFood.add(fromKey);
        this.recentEmptyAt.delete(fromKey);
      } else {
        this.seenFood.delete(fromKey);
        this.recentEmptyAt.set(fromKey, transition.tick);
      }
    }
    if (transition.effects?.predator || transition.effects?.frontierFauna || transition.effects?.predatorMiss) {
      this.lastPredatorTick = transition.tick;
    }
  }

  view(): ShadowWorldModelView {
    const n = Math.max(1, this.observations);
    return {
      mode: 'shadow',
      modelKind: this.model.kind,
      modelVersion: this.model.version,
      observations: this.observations,
      mae: {
        hunger: this.observations ? round4(this.sumHungerErr / n) : 0,
        energy: this.observations ? round4(this.sumEnergyErr / n) : 0,
        health: this.observations ? round4(this.sumHealthErr / n) : 0,
        curiosity: this.observations ? round4(this.sumCuriosityErr / n) : 0,
      },
      hazardBrier: this.observations ? round4(this.sumHazardBrier / n) : 0,
      meanUncertainty: this.observations ? round4(this.sumUncertainty / n) : 0,
      meanOodScore: this.observations ? round4(this.sumOodScore / n) : 0,
      lastPrediction: this.lastPrediction,
      recentErrors: [...this.recentErrors],
    };
  }
}
