import type { Action } from '../world/world.ts';

export type SkillCategory = 'forage' | 'escape' | 'rest' | 'visitor' | 'explore' | 'social';

export type SkillStatus = 'candidate' | 'validated' | 'active' | 'retired';

// 声明式前置条件：绝不允许硬编码具体地图 (x, y) 坐标，全部基于相对感知、生理与因果记忆谓词。
export type SkillCondition =
  | { kind: 'underfoot_known_hazard'; value: boolean }
  | { kind: 'has_safe_escape_move'; value: boolean }
  | { kind: 'wildlife_urgent_threat'; value: boolean }
  | { kind: 'wildlife_any_alert'; value: boolean }
  | { kind: 'energy_lte'; threshold: number }
  | { kind: 'energy_gte'; threshold: number }
  | { kind: 'hunger_gte'; threshold: number }
  | { kind: 'hunger_lt'; threshold: number }
  | { kind: 'health_lte'; threshold: number }
  | { kind: 'visible_safe_food'; value: boolean }
  | { kind: 'standing_on_food'; value: boolean }
  | { kind: 'not_starving_on_food'; value: boolean }
  | { kind: 'approaching_or_in_night'; value: boolean }
  | { kind: 'has_known_safe_haven'; value: boolean }
  | { kind: 'visitor_present'; value: boolean };

// 声明式动作策略：运行时严格只从权威世界引擎 choices() 中筛选合法动作，绝不篡改世界状态。
export type SkillActionPolicy =
  | {
      kind: 'escape_underfoot_hazard';
      avoidRiskyTerrain?: boolean;
    }
  | {
      kind: 'evade_predator';
      preferSprintWhenUrgent?: boolean;
      avoidMapEdge?: boolean;
      allowAntlerDefendWhenCornered?: boolean;
    }
  | {
      kind: 'safe_rest';
    }
  | {
      kind: 'forage_visible_safe_food';
      avoidRiskyTerrain?: boolean;
    }
  | {
      kind: 'return_to_safe_haven';
      restWhenArrivedAtNight?: boolean;
    }
  | {
      kind: 'respond_to_visitor_by_stage';
    }
  // 用于测试/故障验证的显式反面策略（供验证器与自动退役机制做端到端回归测试）
  | {
      kind: 'always_action';
      actionType: 'rest' | 'explore';
    }
  | {
      kind: 'step_toward_hazard_or_threat';
    };

export type SkillExpectedEffects = {
  hazardTriggered?: boolean;
  predatorHit?: boolean;
  exhaustionTriggered?: boolean;
  energyDeltaPositive?: boolean;
  hungerDeltaNegative?: boolean;
  moved?: boolean;
};

export type SkillSuccessCriterion =
  | 'not_dead'
  | 'moved_position'
  | 'no_hazard_triggered'
  | 'no_predator_hit'
  | 'no_exhaustion'
  | 'energy_increased'
  | 'hunger_reduced_or_closer_to_food'
  | 'in_safe_haven_or_closer_to_safe'
  | 'no_visitor_startle';

export type SkillStats = {
  attempts: number;
  successes: number;
  failures: number;
  consecutiveFailures: number;
  avgCost: number;
  lastValidatedTick: number;
};

export type SkillCard = {
  id: string;
  version: number;
  name: string;
  description: string;
  category: SkillCategory;
  priority: number;
  directEligible?: boolean;
  preconditions: SkillCondition[];
  policy: SkillActionPolicy;
  expectedEffects: SkillExpectedEffects;
  successCriteria: SkillSuccessCriterion[];
  evidenceFactIds: string[];
  sourceMetaBeliefId?: string;
  stats: SkillStats;
  generalizationTags: string[];
  status: SkillStatus;
  retiredReason?: string;
  createdAt: string;
  updatedAt: string;
};

export type SkillSelection = {
  skill: SkillCard;
  action: Action;
  choice: string;
  reason: string;
  confidence: number;
  successRate: number;
  directExecute: boolean;
  meta?: {
    targetFoodDistBefore?: number;
    targetSafeDistBefore?: number;
  };
};

export type SkillExecutionOutcome = {
  skillId: string;
  skillVersion: number;
  tick: number;
  choice: string;
  succeeded: boolean;
  failedCriteria: SkillSuccessCriterion[];
  cost: number;
};

export type SkillValidationResult = {
  skillId: string;
  skillVersion: number;
  name: string;
  passed: boolean;
  coordinateIndependent: boolean;
  attempts: number;
  successes: number;
  failures: number;
  successRate: number;
  hazardHits: number;
  predatorHits: number;
  illegalActions: number;
  failureReasons: string[];
};

export type SkillLibraryVersionEntry = {
  libraryVersion: number;
  savedAt: string;
  note: string;
  skills: SkillCard[];
};

export type SerializedSkillLibrary = {
  schemaVersion: 1;
  libraryVersion: number;
  updatedAt: string;
  skills: SkillCard[];
  history: SkillLibraryVersionEntry[];
};
