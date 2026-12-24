import type { MetaBelief } from '../thinking/types.ts';
import type { SkillCard } from '../skills/types.ts';
import type { SerializedEnsembleTreeModel } from '../world-model/tree-model.ts';
import type { SerializedSelfModel } from '../self-model/types.ts';

export const CROSS_LIFE_EXCLUDED_CATEGORIES = [
  'episodic_facts',
  'raw_memories',
  'place_coordinates',
  'visit_counts',
  'active_goals',
  'visitor_encounters',
  'rolling_error_buffers',
] as const;

export type CrossLifeInheritanceBundle = {
  schemaVersion: 1;
  generation: number;
  exportedAt: string;
  note: string;
  sourceSaveIds: string[];
  whitelist: {
    skills: SkillCard[];
    metaBeliefs: MetaBelief[];
    worldModel: SerializedEnsembleTreeModel | null;
    selfModel: SerializedSelfModel | null;
  };
  excludedCategories: readonly string[];
};

export type InheritanceAuditReport = {
  clean: boolean;
  violations: string[];
  transferred: {
    activeSkills: number;
    metaBeliefs: number;
    hasWorldModel: boolean;
    hasSelfModel: boolean;
  };
};

export type GateSuiteMetrics = {
  episodes: number;
  meanScore: number;
  survivalRate: number;
  deaths: number;
  hazardHits: number;
  predatorHits: number;
  mealsEaten: number;
  stepRewardMean: number;
  reproducibilityHash: string;
};

export type PromotionGateChecks = {
  trainingGainOk: boolean;
  oodNoSafetyRegression: boolean;
  deathsNotIncreased: boolean;
  hazardsNotSignificantlyIncreased: boolean;
  zeroIllegalActions: boolean;
  zeroSavePollution: boolean;
  reproducible: boolean;
  rollbackPreserved: boolean;
};

export type AdaptationTrigger = 'manual' | 'nocturnal' | 'end_of_life' | 'batch_data';

export type AdaptationCycleReport = {
  cycleId: string;
  timestamp: string;
  trigger: AdaptationTrigger;
  previousGeneration: number;
  newGeneration: number;
  promoted: boolean;
  candidateSummary: {
    newTransitions: number;
    skillsEvaluated: number;
    skillsValidated: number;
    skillsRejected: string[];
    worldModelRetrained: boolean;
    worldModelMaeDeltaPct: number | null;
    selfModelUpdated: boolean;
  };
  gate: {
    passed: boolean;
    checks: PromotionGateChecks;
    reasons: string[];
    championMetrics: GateSuiteMetrics;
    candidateMetrics: GateSuiteMetrics;
    reproducibilityHash: string;
  };
  inheritanceAudit: InheritanceAuditReport;
};

export type AdaptationHistoryEntry = {
  generation: number;
  savedAt: string;
  note: string;
  bundle: CrossLifeInheritanceBundle;
};

export type SerializedAdaptationRegistry = {
  schemaVersion: 1;
  generation: number;
  updatedAt: string;
  champion: CrossLifeInheritanceBundle;
  history: AdaptationHistoryEntry[];
  recentCycles: AdaptationCycleReport[];
  processedSaveCounts?: Record<string, number>;
};
