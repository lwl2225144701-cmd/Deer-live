import {
  decide as ruleDecide,
  describeBodyState,
  perceive,
  worldClockOf,
  type Action,
  type BodyStateSummary,
  type Event,
  type EventActionSource,
  type EventEffects,
  type World,
} from '../world/world.ts';
import type { WorldClockSnapshot } from '../world/clock.ts';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import type { Brain, BrainExtras, Decision, PromptSelfModelAdvice, PromptSkillSuggestion, PromptWorldModelPlan } from './brain.ts';
import type { Experience, Memory } from './memory.ts';
import type { LearningContext } from './learning.ts';
import type { ExperienceFact, ExperienceHint } from '../experience/types.ts';
import type { ExperienceStore } from '../experience/store.ts';
import { eventFactInput } from '../experience/facts.ts';
import { createExperienceFact } from '../experience/store.ts';
import type { ForageOption, PlaceDamage } from '../experience/forage.ts';
import type { VisitorEncounterSummary } from '../experience/visitor.ts';
import type { TerritorySummary } from '../experience/territory.ts';
import type { ThinkingStore } from '../thinking/store.ts';
import type { MetaBeliefStore } from '../thinking/meta-store.ts';
import type { CalibrationStore } from '../calibration/store.ts';
import type { MotivationStore } from '../motivation/store.ts';
import type { SelfDesire } from '../motivation/types.ts';
import { reviewThinking, type ThinkingReviewResult } from '../thinking/generate.ts';
import { reviewMotivation, type MotivationReviewResult } from '../motivation/generate.ts';
import { runNocturnalOnlineRsi, type OnlineRsiTrigger, type OnlineRsiView } from '../mind-rsi/online-rsi.ts';

// 林栖（SylvaAgent）：DeerLive 数字生命的显式本体 facade。
// 命名取自古语“林栖而谷饮”与拉丁语 Sylva（森林之灵）。
// Phase 0 先零行为变化地包装现有 ModelBrain + 四层心智库 + Mind-RSI，
// 并为 Phase 1-5 的世界模型、技能库、预测性自我模型和在线适应预留标准插槽。

export type SylvaObservation = {
  perceived: ReturnType<typeof perceive>;
  bodyState: BodyStateSummary;
  clock: WorldClockSnapshot;
  territory?: TerritorySummary;
};

export type SylvaTransitionRecord = {
  id: string;
  saveId: string;
  worldVersion: number;
  tick: number;
  worldTimeMinutes?: number;
  before: World['agent'];
  after: World['agent'];
  action: Action;
  actionSource: EventActionSource;
  effects?: EventEffects;
  outcome: string;
  prediction?: SylvaPredictionRecord;
};

export type SylvaPredictionRecord = {
  expectedHungerDelta?: number;
  expectedEnergyDelta?: number;
  expectedHealthDelta?: number;
  expectedHazardProb?: number;
  confidence: number;
  uncertainty: number;
  horizon: number;
  evidenceIds?: string[];
};

export type SylvaDecisionContext = {
  world: World;
  memories: Memory[];
  signal?: AbortSignal;
  experiences?: Experience[];
  learning?: LearningContext;
  hints?: ExperienceHint[];
  beliefs?: string[];
  desires?: SelfDesire[];
  forage?: ForageOption[];
  damage?: ReadonlyMap<string, PlaceDamage>;
  visitorSummary?: VisitorEncounterSummary;
  extras?: BrainExtras;
};

export type SylvaPlanCandidateSummary = {
  choice: string;
  action: Action;
  score: number;
  step1: {
    hungerDelta: number;
    energyDelta: number;
    healthDelta: number;
    hazardProb: number;
    foodFoundProb: number;
    exhaustionProb: number;
    uncertainty: number;
    oodScore: number;
  };
  step2BestValue?: number;
  step2BestChoice?: string;
  notes: string[];
  disqualified?: boolean;
};

export type SylvaPlanSummary = {
  active: boolean;
  fallbackToBaseline: boolean;
  gateReason: string | null;
  horizon: number;
  recommendedChoice: string | null;
  recommendedAction: Action | null;
  recommendedReason: string | null;
  meanUncertainty: number;
  maxOodScore: number;
  candidates: SylvaPlanCandidateSummary[];
};

// Phase 1-4 预留扩展插槽（缺省为空时不改变既有决策行为）。
export interface SylvaWorldModelSlot {
  readonly version: string;
  predict?(world: World, action: Action): SylvaPredictionRecord | null;
  observeTransition?(transition: SylvaTransitionRecord): void;
  reset?(): void;
  view?(): Record<string, unknown>;
}

export interface SylvaPlannerSlot {
  readonly version: string;
  readonly mode?: 'advisory' | 'direct';
  plan(context: SylvaDecisionContext): SylvaPlanSummary;
  observeOutcome?(tick: number, chosenChoice: string, plan: SylvaPlanSummary): void;
  reset?(): void;
  view?(): Record<string, unknown>;
}

export type SylvaSkillMatch = {
  skillId: string;
  skillVersion: number;
  skillName: string;
  category: 'forage' | 'escape' | 'rest' | 'visitor' | 'explore' | 'social';
  action: Action;
  choice: string;
  reason: string;
  confidence: number;
  successRate: number;
  directExecute: boolean;
};

export interface SylvaSkillLibrarySlot {
  readonly version: string;
  activeCount(): number;
  selectSkill?(context: SylvaDecisionContext): SylvaSkillMatch | null;
  observeTransition?(worldBefore: World, event: Event, transition?: SylvaTransitionRecord): void;
  reset?(): void;
  view?(): Record<string, unknown>;
}

export type SylvaActionSelfAssessment = {
  choice: string;
  predictedSuccessProb: number;
  predictedFailureRisk: number;
  expectedEnergyCost: number;
  expectedHealthRisk: number;
  epistemicCuriosityBonus: number;
  supportedByBody: boolean;
  confidence: number;
  warnings: string[];
};

export type SylvaSelfModelAdvisory = {
  bodyReadiness: 'thriving' | 'cautious' | 'strained' | 'critical';
  predictionErrorElevated: boolean;
  recentErrorRate: number;
  recommendedStance: 'explore_safely' | 'forage_focus' | 'conserve_and_rest' | 'retreat_cautiously';
  riskyChoices: Array<{ choice: string; failureRisk: number; reason: string }>;
  curiosityTargetChoice?: string;
  overconfidentGaps: string[];
};

export type SylvaMetacognitiveDigest = {
  predictionErrorElevated: boolean;
  rollingBodyMae: number;
  selfBrier: number;
  overconfidentGaps: Array<{ context: string; predictedSuccess: number; actualSuccess: number; count: number; note: string }>;
  topFailureModes: Array<{ pattern: string; failureRate: number; attempts: number }>;
  recentSurprises: Array<{ tick: number; action: string; expected: string; actual: string }>;
};

export interface SylvaSelfModelSlot {
  readonly version: string;
  assessAction?(world: World, action: Action, context?: {
    knownHazardAtOrigin?: boolean;
    knownHazardAtDest?: boolean;
    wmHazardProb?: number;
    wmUncertainty?: number;
    wmExhaustionProb?: number;
    isNewTile?: boolean;
    wildlifeThreat?: boolean;
  }): SylvaActionSelfAssessment;
  buildAdvisory?(context: SylvaDecisionContext): SylvaSelfModelAdvisory | null;
  buildMetacognitiveDigest?(): SylvaMetacognitiveDigest | null;
  observeTransition?(transition: SylvaTransitionRecord, worldBefore?: World): void;
  reset?(): void;
  view?(): Record<string, unknown>;
}

export type SylvaReflectOptions = {
  tick: number;
  world: World;
  knownPlaces?: ReadonlySet<string>;
  placeVisits?: Record<string, number>;
  runThinking?: boolean;
  runMotivation?: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  fetcher?: typeof fetch;
};

export type SylvaReflectResult = {
  thinking?: ThinkingReviewResult;
  motivation?: MotivationReviewResult;
};

export type SylvaEvolveOptions = {
  trigger: OnlineRsiTrigger;
  world: World;
  events: readonly Event[];
  metaPath: string;
  signal?: AbortSignal;
};

export type SylvaAgentSnapshot = {
  id: string;
  name: string;
  archetype: 'SylvaAgent';
  model: string | null;
  layers: {
    experienceFacts: number;
    experiencePatterns: number;
    activeBeliefs: number;
    metaGeneration: number;
    metaActiveRules: number;
    calibrationRecords: number;
    calibrationViolations: number;
    activeDesires: number;
  };
  worldModelView: Record<string, unknown> | null;
  plannerView: Record<string, unknown> | null;
  skillView: Record<string, unknown> | null;
  selfModelView: Record<string, unknown> | null;
  adaptationView: {
    lastTransitionTick: number | null;
    transitionsObserved: number;
  };
};

export interface SylvaAgent {
  readonly id: string;
  readonly name: string;
  readonly brain?: Brain;
  readonly experience?: ExperienceStore;
  readonly thinking?: ThinkingStore;
  readonly metaMind?: MetaBeliefStore;
  readonly calibration?: CalibrationStore;
  readonly motivation?: MotivationStore;
  readonly worldModel?: SylvaWorldModelSlot;
  readonly planner?: SylvaPlannerSlot;
  readonly skillLibrary?: SylvaSkillLibrarySlot;
  readonly selfModel?: SylvaSelfModelSlot;
  observe(world: World, options?: { canGift?: boolean; territory?: TerritorySummary }): SylvaObservation;
  decide(context: SylvaDecisionContext): Promise<Decision>;
  proposeAction(decision: Pick<Decision, 'action'>): Action;
  learn(worldBefore: World, event: Event, transition?: SylvaTransitionRecord): ExperienceFact | null;
  reflect(options: SylvaReflectOptions): Promise<SylvaReflectResult>;
  evolve(options: SylvaEvolveOptions): Promise<OnlineRsiView | null>;
  reset(): void;
  snapshot(): SylvaAgentSnapshot;
}

export type DefaultSylvaAgentDeps = {
  id?: string;
  settings?: Settings;
  brain?: Brain;
  experience?: ExperienceStore;
  thinking?: ThinkingStore;
  metaMind?: MetaBeliefStore;
  calibration?: CalibrationStore;
  motivation?: MotivationStore;
  worldModel?: SylvaWorldModelSlot;
  planner?: SylvaPlannerSlot;
  skillLibrary?: SylvaSkillLibrarySlot;
  selfModel?: SylvaSelfModelSlot;
};

function toPromptWorldModelPlan(plan: SylvaPlanSummary): PromptWorldModelPlan | undefined {
  if (!plan.active || plan.fallbackToBaseline || !plan.recommendedChoice) return undefined;
  const round2 = (n: number) => Math.round(n * 100) / 100;
  const eligible = plan.candidates.filter(c => !c.disqualified).slice(0, 3);
  if (!eligible.length) return undefined;
  const avoid = plan.candidates
    .filter(c => c.disqualified || c.step1.hazardProb >= 0.18)
    .slice(0, 3)
    .map(c => ({
      choice: c.choice,
      hazardProb: round2(c.step1.hazardProb),
      reason: c.notes.join('；') || '世界模型预测该方向受损风险较高，建议避开',
    }));
  return {
    note: '低风险短程世界模型预演（基于过往经历与可观察地貌，避免盲踏预测高风险湿地/菌圈/险地；高危或陌生场景自动静默关闭）',
    horizon: plan.horizon,
    recommended: plan.recommendedChoice,
    meanUncertainty: round2(plan.meanUncertainty),
    topOptions: eligible.map(c => ({
      choice: c.choice,
      score: round2(c.score),
      expected: {
        hungerDelta: round2(c.step1.hungerDelta),
        energyDelta: round2(c.step1.energyDelta),
        healthDelta: round2(c.step1.healthDelta),
        hazardProb: round2(c.step1.hazardProb),
        ...(c.action.type === 'explore' ? { foodFoundProb: round2(c.step1.foodFoundProb) } : {}),
      },
      confidence: round2(Math.max(0, Math.min(1, 1 - c.step1.uncertainty))),
      ...(c.step2BestChoice ? { nextBest: c.step2BestChoice } : {}),
      ...(c.notes.length ? { notes: c.notes.slice(0, 2) } : {}),
    })),
    ...(avoid.length ? { avoidOptions: avoid } : {}),
  };
}

function toPromptSkillSuggestion(match: SylvaSkillMatch): PromptSkillSuggestion {
  const round2 = (n: number) => Math.round(n * 100) / 100;
  return {
    note: '已通过世界引擎回放验证的可执行技能建议（供优先参考，你仍可结合当前局面自主权衡）',
    skillId: match.skillId,
    skillName: match.skillName,
    category: match.category,
    choice: match.choice,
    reason: match.reason,
    confidence: round2(match.confidence),
    successRate: round2(match.successRate),
  };
}

function toPromptSelfModelAdvice(adv: SylvaSelfModelAdvisory): PromptSelfModelAdvice {
  return {
    note: '基于自身历史能力边界与预测误差的自我能力评估（高风险动作宜避开；预测误差偏高时优先保守休息或观察）',
    bodyReadiness: adv.bodyReadiness,
    recommendedStance: adv.recommendedStance,
    predictionErrorElevated: adv.predictionErrorElevated,
    ...(adv.riskyChoices.length ? { riskyChoices: adv.riskyChoices } : {}),
    ...(adv.curiosityTargetChoice ? { curiosityTarget: adv.curiosityTargetChoice } : {}),
    ...(adv.overconfidentGaps.length ? { overconfidentGaps: adv.overconfidentGaps } : {}),
  };
}

export class DefaultSylvaAgent implements SylvaAgent {
  readonly id: string;
  readonly name: string;
  readonly brain?: Brain;
  readonly settings: Settings;
  readonly experience?: ExperienceStore;
  readonly thinking?: ThinkingStore;
  readonly metaMind?: MetaBeliefStore;
  readonly calibration?: CalibrationStore;
  readonly motivation?: MotivationStore;
  readonly worldModel?: SylvaWorldModelSlot;
  readonly planner?: SylvaPlannerSlot;
  readonly skillLibrary?: SylvaSkillLibrarySlot;
  readonly selfModel?: SylvaSelfModelSlot;

  private lastTransitionTick: number | null = null;
  private transitionsObserved = 0;

  constructor(deps: DefaultSylvaAgentDeps = {}) {
    this.settings = deps.settings ?? DEFAULT_SETTINGS;
    this.id = deps.id ?? 'sylva-default';
    this.name = this.settings.character.name;
    this.brain = deps.brain;
    this.experience = deps.experience;
    this.thinking = deps.thinking;
    this.metaMind = deps.metaMind;
    this.calibration = deps.calibration;
    this.motivation = deps.motivation;
    this.worldModel = deps.worldModel;
    this.planner = deps.planner;
    this.skillLibrary = deps.skillLibrary;
    this.selfModel = deps.selfModel;
    if (deps.experience) {
      const hasFast = typeof deps.experience.factCount === 'function';
      const restoredCount = hasFast ? deps.experience.factCount() : deps.experience.facts().length;
      if (restoredCount > 0) {
        this.transitionsObserved = restoredCount;
        const lastFact = hasFast && typeof deps.experience.recentFacts === 'function'
          ? deps.experience.recentFacts(1).at(-1)
          : deps.experience.facts().at(-1);
        this.lastTransitionTick = lastFact?.tick ?? null;
      }
    }
  }

  observe(world: World, options: { canGift?: boolean; territory?: TerritorySummary } = {}): SylvaObservation {
    const perceived = perceive(world, this.settings.life, {
      canGift: options.canGift,
      clock: this.settings.clock,
    });
    const bodyState = describeBodyState(world, this.settings.life, this.settings.clock);
    const clock = worldClockOf(world, this.settings.clock);
    return {
      perceived,
      bodyState,
      clock,
      ...(options.territory ? { territory: options.territory } : {}),
    };
  }

  async decide(context: SylvaDecisionContext): Promise<Decision> {
    // 1) 技能库优先匹配：经世界引擎验证且允许直执的技能（如遇险/脱离险地/疲惫休整）可直接零延迟执行
    const skillMatch = this.skillLibrary?.selectSkill?.(context) ?? null;
    if (skillMatch && skillMatch.directExecute) {
      return {
        action: skillMatch.action,
        reason: skillMatch.reason,
        model: `skill:${skillMatch.skillId}@v${skillMatch.skillVersion}`,
        latencyMs: 0,
        choice: skillMatch.choice,
      };
    }

    // 2) 世界模型短程规划（低风险门控 + 不确定性门控）
    const plan = this.planner?.plan(context);
    if (!this.brain) {
      if (plan && plan.active && !plan.fallbackToBaseline && plan.recommendedAction && plan.recommendedChoice) {
        this.planner?.observeOutcome?.(context.world.tick, plan.recommendedChoice, plan);
        return {
          action: plan.recommendedAction,
          reason: plan.recommendedReason ?? '世界模型短程规划选择',
          model: `planner:${this.planner!.version}`,
          latencyMs: 0,
          choice: plan.recommendedChoice,
        };
      }
      if (skillMatch) {
        return {
          action: skillMatch.action,
          reason: skillMatch.reason,
          model: `skill:${skillMatch.skillId}@v${skillMatch.skillVersion}`,
          latencyMs: 0,
          choice: skillMatch.choice,
        };
      }
      const rule = ruleDecide(context.world, this.settings.life);
      if (plan) this.planner?.observeOutcome?.(context.world.tick, rule.action.type, plan);
      return {
        action: rule.action,
        reason: rule.reason,
        model: 'rule',
        latencyMs: 0,
        choice: rule.action.type,
      };
    }

    const promptPlan = plan ? toPromptWorldModelPlan(plan) : undefined;
    const promptSkill = skillMatch ? toPromptSkillSuggestion(skillMatch) : undefined;
    const rawSelfAdv = this.selfModel?.buildAdvisory?.(context) ?? null;
    const promptSelf = rawSelfAdv ? toPromptSelfModelAdvice(rawSelfAdv) : undefined;
    const extras: BrainExtras | undefined = (promptPlan || promptSkill || promptSelf)
      ? {
          ...(context.extras ?? {}),
          ...(promptPlan ? { worldModelPlan: promptPlan } : {}),
          ...(promptSkill ? { skillSuggestion: promptSkill } : {}),
          ...(promptSelf ? { selfModelAdvice: promptSelf } : {}),
        }
      : context.extras;
    const decision = await this.brain.decide(
      context.world,
      context.memories,
      context.signal,
      context.experiences,
      context.learning,
      context.hints,
      context.beliefs,
      context.desires,
      context.forage,
      context.damage,
      context.visitorSummary,
      extras,
    );
    if (plan) this.planner?.observeOutcome?.(context.world.tick, decision.choice, plan);
    return decision;
  }

  reset(): void {
    this.lastTransitionTick = null;
    this.transitionsObserved = 0;
    this.worldModel?.reset?.();
    this.planner?.reset?.();
    this.skillLibrary?.reset?.();
    this.selfModel?.reset?.();
  }

  proposeAction(decision: Pick<Decision, 'action'>): Action {
    return decision.action;
  }

  learn(worldBefore: World, event: Event, transition?: SylvaTransitionRecord): ExperienceFact | null {
    this.lastTransitionTick = event.tick;
    this.transitionsObserved += 1;
    if (transition) {
      this.worldModel?.observeTransition?.(transition);
      this.selfModel?.observeTransition?.(transition, worldBefore);
    }
    this.skillLibrary?.observeTransition?.(worldBefore, event, transition);
    if (!this.experience || !this.settings.memory.experience.enabled || !event.experience) return null;
    return createExperienceFact(eventFactInput(worldBefore, event, this.settings.life));
  }

  async reflect(options: SylvaReflectOptions): Promise<SylvaReflectResult> {
    const out: SylvaReflectResult = {};
    const canCarry = this.settings.life.maxCarryFood > 0;
    if (options.runThinking && this.experience && this.thinking && this.settings.thinking.enabled) {
      const metacognition = this.selfModel?.buildMetacognitiveDigest?.() ?? undefined;
      out.thinking = await reviewThinking(this.settings.model, {
        experience: this.experience,
        thinking: this.thinking,
        canCarry,
        maxActive: this.settings.thinking.maxActive,
        timeoutMs: options.timeoutMs ?? this.settings.model.timeoutMs,
        signal: options.signal,
        ...(this.calibration && this.settings.calibration.enabled ? { calibration: this.calibration } : {}),
        ...(metacognition ? { metacognition } : {}),
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      });
    }
    if (options.runMotivation && this.experience && this.motivation && this.settings.motivation.enabled) {
      out.motivation = await reviewMotivation(this.settings.model, {
        canCarry,
        experience: this.experience,
        motivation: this.motivation,
        body: {
          hunger: options.world.agent.hunger,
          energy: options.world.agent.energy,
          food: options.world.agent.food,
          health: options.world.agent.health ?? 100,
        },
        visits: options.placeVisits ?? {},
        exploreCount: this.experience.facts().filter(f => f.action === 'explore').length,
        knownPlaces: options.knownPlaces,
        tick: options.tick,
        maxActive: this.settings.motivation.maxActive,
        ...(this.calibration && this.settings.calibration.enabled ? { audits: this.calibration.desireAudits() } : {}),
        timeoutMs: options.timeoutMs ?? this.settings.model.timeoutMs,
        signal: options.signal,
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      });
    }
    return out;
  }

  async evolve(options: SylvaEvolveOptions): Promise<OnlineRsiView | null> {
    if (!this.metaMind || !options.metaPath) return null;
    return runNocturnalOnlineRsi({
      trigger: options.trigger,
      world: options.world,
      events: options.events,
      settings: this.settings,
      metaMind: this.metaMind,
      metaPath: options.metaPath,
      signal: options.signal,
    });
  }

  snapshot(): SylvaAgentSnapshot {
    const records = this.calibration?.records() ?? [];
    return {
      id: this.id,
      name: this.name,
      archetype: 'SylvaAgent',
      model: this.brain?.model ?? null,
      layers: {
        experienceFacts: this.experience
          ? (typeof this.experience.factCount === 'function' ? this.experience.factCount() : this.experience.facts().length)
          : 0,
        experiencePatterns: this.experience
          ? (typeof this.experience.patternCount === 'function' ? this.experience.patternCount() : this.experience.patterns().length)
          : 0,
        activeBeliefs: this.thinking?.beliefs('active').length ?? 0,
        metaGeneration: this.metaMind?.generation() ?? 0,
        metaActiveRules: this.metaMind?.beliefs('active').length ?? 0,
        calibrationRecords: records.length,
        calibrationViolations: records.filter(r => r.status === 'violated').length,
        activeDesires: this.motivation?.desires('active').length ?? 0,
      },
      worldModelView: this.worldModel?.view?.() ?? null,
      plannerView: this.planner?.view?.() ?? null,
      skillView: this.skillLibrary?.view?.() ?? null,
      selfModelView: this.selfModel?.view?.() ?? null,
      adaptationView: {
        lastTransitionTick: this.lastTransitionTick,
        transitionsObserved: this.transitionsObserved,
      },
    };
  }
}

export function buildTransitionRecord(
  worldBefore: World,
  worldAfter: World,
  event: Event,
  saveId: string,
): SylvaTransitionRecord | null {
  if (!event.experience) return null;
  return {
    id: `${saveId}:${event.tick}`,
    saveId,
    worldVersion: event.worldVersion ?? worldAfter.version,
    tick: event.tick,
    ...(worldAfter.worldTimeMinutes !== undefined ? { worldTimeMinutes: worldAfter.worldTimeMinutes } : {}),
    before: structuredClone(event.experience.before),
    after: structuredClone(event.experience.after),
    action: structuredClone(event.action),
    actionSource: event.actionSource ?? event.cognition?.source ?? 'rule',
    ...(event.effects ? { effects: structuredClone(event.effects) } : {}),
    outcome: event.outcome,
  };
}
