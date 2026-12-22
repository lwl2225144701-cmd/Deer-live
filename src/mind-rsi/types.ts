import type { DaylightPhase, SeasonKind, WeatherKind } from '../world/world.ts';
import type { ProceduralLayout, ProceduralPreset } from '../world/procedural-forest.ts';
import type { MetaBeliefPatch } from '../thinking/types.ts';

export type EpisodeSpawnMode = 'shelter' | 'near_hazard' | 'open_field' | 'edge_ambush';
export type EpisodePredatorMode = 'nearby_stalk' | 'patrol' | 'none';

export type MindEpisodeSpec = {
  id: string;
  label: string;
  seed: number;
  layout: ProceduralLayout;
  preset: ProceduralPreset;
  steps: number;
  spawnMode: EpisodeSpawnMode;
  predatorMode: EpisodePredatorMode;
  pulseEveryTicks?: number;
  hunger: number;
  energy: number;
  health: number;
  season: SeasonKind;
  daylight: DaylightPhase;
  weather: WeatherKind;
  cottageLampOn: boolean;
};

export type CriticalMomentTag =
  | 'predator_hit'
  | 'pulse_bite'
  | 'predator_dodge'
  | 'disturbed_rest'
  | 'hazard'
  | 'exhaustion'
  | 'starvation'
  | 'low_health'
  | 'death';

export type CriticalMoment = {
  tick: number;
  action: string;
  outcome: string;
  healthBefore: number;
  healthAfter: number;
  energyBefore: number;
  energyAfter: number;
  hungerAfter: number;
  wildlifeCues: string[];
  latencyMs?: number;
  note?: string;
  tag: CriticalMomentTag;
};

export type RealWorldTrace = {
  sourceLabel: string;
  survivedTicks: number;
  dead: boolean;
  deathCause: string | null;
  finalHealth: number;
  finalEnergy: number;
  finalHunger: number;
  mealsEaten: number;
  rests: number;
  sprints: number;
  predatorHits: number;
  turnBites: number;
  pulseBites: number;
  predatorDodges: number;
  disturbedRests: number;
  hazardHits: number;
  exhaustionTicks: number;
  starvationTicks: number;
  visitedCells: number;
  slowestDecisionMs: number;
  tacticalFindings: string[];
  criticalMoments: CriticalMoment[];
};

export type EpisodeTrace = {
  specId: string;
  label: string;
  seed: number;
  survivedTicks: number;
  plannedSteps: number;
  dead: boolean;
  deathCause: string | null;
  finalHealth: number;
  finalEnergy: number;
  finalHunger: number;
  mealsEaten: number;
  rests: number;
  sprints: number;
  predatorHits: number;
  predatorDodges: number;
  hazardHits: number;
  exhaustionTicks: number;
  starvationTicks: number;
  visitedCells: number;
  score: number;
  criticalMoments: CriticalMoment[];
};

export type MindSuiteMetrics = {
  episodes: number;
  totalScore: number;
  meanScore: number;
  survivalRate: number;
  deaths: number;
  predatorHits: number;
  predatorDodges: number;
  hazardHits: number;
  exhaustionTicks: number;
  starvationTicks: number;
  mealsEaten: number;
  sprints: number;
  meanVisitedCells: number;
};

export type RejectedPatchMemory = {
  round: number;
  reasoning: string;
  added: string[];
  rewritten: string[];
  retired: string[];
  verdictReason: string;
  sideEffects?: string;
  holdoutDelta: number;
  trialDelta: number;
};

export type PromotionGateConfig = {
  minHoldoutGain: number;
  maxTrialRegression: number;
  allowExtraDeaths: number;
  allowExtraPredatorHits: number;
};

export const DEFAULT_PROMOTION_GATE: PromotionGateConfig = {
  minHoldoutGain: 2.0,
  maxTrialRegression: 3.0,
  allowExtraDeaths: 0,
  allowExtraPredatorHits: 1,
};

export type PromotionVerdict = {
  promoted: boolean;
  reason: string;
  holdoutDelta: number;
  trialDelta: number;
};

export type MindRoundReport = {
  round: number;
  timestamp: string;
  baselineGeneration: number;
  candidateGeneration: number;
  realWorldSources?: string[];
  patch: MetaBeliefPatch;
  mutation: { added: number; rewritten: number; retired: number; skipped: number };
  baselineTrial: MindSuiteMetrics;
  candidateTrial: MindSuiteMetrics | null;
  baselineHoldout: MindSuiteMetrics | null;
  candidateHoldout: MindSuiteMetrics | null;
  verdict: PromotionVerdict;
  trialEpisodes: Array<{ specId: string; label: string; seed: number; baselineScore: number; candidateScore: number | null }>;
  holdoutEpisodes: Array<{ specId: string; label: string; seed: number; baselineScore: number; candidateScore: number }>;
};
