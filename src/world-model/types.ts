import type {
  Action,
  DaylightPhase,
  EventActionSource,
  EventEffects,
  SeasonKind,
  WeatherKind,
} from '../world/world.ts';
import type { StepScoreCategory } from '../evaluation/step-scorer.ts';

export type ObservableTerrainClass =
  | 'grass'
  | 'cottage'
  | 'forage_patch'
  | 'wetland_bog'
  | 'thorn_bramble'
  | 'fungus_hollow'
  | 'pit_ground'
  | 'water_ford'
  | 'refuge_cover'
  | 'other_place'
  | 'unknown';

// 严格零泄漏的状态特征：只包含行动发生前小鹿客观可感知或此前亲历过的记忆，
// 绝不读取世界真相里的隐形 hazard 字段、未见食物存量或未来事件。
export type TransitionStateFeatures = {
  // 行动前身体状态
  hunger: number;
  energy: number;
  curiosity: number;
  health: number;
  food: number;
  energyZero: boolean;
  lowEnergy: boolean;
  hungry: boolean;
  starving: boolean;
  satiated: boolean;
  // 行动与可观察空间上下文
  actionType: Action['type'];
  isLocomotion: boolean;
  isNewTile: boolean;
  fromVisits: number;
  destVisits: number;
  onFord: boolean;
  onCottage: boolean;
  // 严格因果记忆特征（仅基于 tick < t 的历史亲历）
  knownHazardAtOrigin: boolean;
  knownHazardAtDest: boolean;
  seenFoodAtOrigin: boolean;
  seenEmptyAtOriginRecently: boolean;
  recentPredatorThreat: boolean;
  // 仅从可见地名/地貌归类的可观察地形类别（支持在 OOD 消融中整体置为 unknown）
  originTerrainClass: ObservableTerrainClass;
  destTerrainClass: ObservableTerrainClass;
  // 可观察环境上下文
  clockEnabled: boolean;
  isFrontier: boolean;
  daylight: DaylightPhase | 'unknown';
  weather: WeatherKind | 'unknown';
  season: SeasonKind | 'unknown';
  cottageLampOn: boolean;
};

export type TransitionTargets = {
  hungerDelta: number;
  energyDelta: number;
  healthDelta: number;
  curiosityDelta: number;
  foodDelta: number;
  hazardTriggered: boolean;
  foodFound: boolean;
  predatorHit: boolean;
  exhaustionTriggered: boolean;
};

export type TransitionRecord = {
  id: string;
  saveId: string;
  sourceLabel: string;
  seed: number | null;
  worldVersion: number;
  tick: number;
  worldTimeMinutes?: number;
  isFrontier: boolean;
  isPulse: false;
  cognitionSource: EventActionSource;
  action: Action;
  state: TransitionStateFeatures;
  nextState: {
    x: number;
    y: number;
    hunger: number;
    energy: number;
    curiosity: number;
    health: number;
    food: number;
  };
  targets: TransitionTargets;
  effects?: EventEffects;
  outcome: string;
  reward: {
    total: number;
    tag: string;
    category: StepScoreCategory;
  };
};

export type PulseTransitionRecord = {
  id: string;
  saveId: string;
  sourceLabel: string;
  seed: number | null;
  tick: number;
  seq: number;
  isPulse: true;
  x: number;
  y: number;
  energyLoss: number;
  healthLoss: number;
  fatal: boolean;
  outcome: string;
};

export type DatasetSummary = {
  totalSaves: number;
  totalTransitions: number;
  totalPulses: number;
  bySource: Record<string, number>;
  byAction: Record<string, number>;
  hazardCount: number;
  foodFoundCount: number;
  predatorTurnHitCount: number;
  exhaustionCount: number;
  frontierTransitions: number;
  coreTransitions: number;
  saves: Array<{
    saveId: string;
    sourceLabel: string;
    seed: number | null;
    isFrontier: boolean;
    clockEnabled: boolean;
    transitions: number;
    pulses: number;
    hazards: number;
    foodFound: number;
  }>;
};

export type TransitionDataset = {
  version: 'phase1-v1';
  exportedAt: string;
  transitions: TransitionRecord[];
  pulses: PulseTransitionRecord[];
  summary: DatasetSummary;
};

export type WorldModelPrediction = {
  expected: {
    hungerDelta: number;
    energyDelta: number;
    healthDelta: number;
    curiosityDelta: number;
    hazardProb: number;
    foodFoundProb: number;
    exhaustionProb: number;
  };
  confidence: number;
  uncertainty: number;
  oodScore: number;
  horizon: number;
  evidenceIds: string[];
};

export interface LearnedWorldModel {
  readonly kind: string;
  readonly version: string;
  predict(state: TransitionStateFeatures): WorldModelPrediction;
}
