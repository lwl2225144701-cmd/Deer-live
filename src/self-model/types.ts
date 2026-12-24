import type { Action, GrowthStage } from '../world/world.ts';
import type { ObservableTerrainClass } from '../world-model/types.ts';

export type EnergyBand = 'zero' | 'low' | 'adequate';
export type WeatherBand = 'clear' | 'harsh';

export type CapabilityStats = {
  attempts: number;
  successes: number;
  failures: number;
  hazardHits: number;
  exhaustionHits: number;
  predatorHits: number;
  sumEnergyCost: number;
  sumHealthLoss: number;
  sumHungerDelta: number;
  lastUpdatedTick: number;
};

export type SelfPredictionSurprise = {
  tick: number;
  actionType: Action['type'];
  contextKey: string;
  predictedSuccess: number;
  actualSuccess: boolean;
  worldModelBodyMae: number | null;
  detail: string;
};

export type OverconfidentGap = {
  context: string;
  predictedSuccess: number;
  actualSuccess: number;
  count: number;
  note: string;
};

export type FailureModeSummary = {
  pattern: string;
  failureRate: number;
  attempts: number;
  avgEnergyCost: number;
  avgHealthLoss: number;
};

export type SelfModelTelemetryView = {
  version: string;
  totalObservations: number;
  selfBrier: number;
  rollingBodyMae: number;
  predictionErrorElevated: boolean;
  capabilityBuckets: number;
  growthDefenseProfile: Record<GrowthStage, { canAntlerDefend: boolean; attempts: number; successRate: number }>;
  overconfidentGaps: OverconfidentGap[];
  topFailureModes: FailureModeSummary[];
  recentSurprises: SelfPredictionSurprise[];
};

export type SerializedSelfModel = {
  schemaVersion: 1;
  version: string;
  updatedAt: string;
  totalObservations: number;
  byAction: Record<string, CapabilityStats>;
  byActionEnergy: Record<string, CapabilityStats>;
  byActionTerrain: Record<string, CapabilityStats>;
  byActionFull: Record<string, CapabilityStats>;
  byGrowthDefend: Record<GrowthStage, { attempts: number; successes: number }>;
};
