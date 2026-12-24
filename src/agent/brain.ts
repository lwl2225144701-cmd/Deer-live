import { canOfferKeepsake, choices, describeBodyState, describeTimeRhythm, DUSK_START_TICK, ecoTickOf, environmentOf, foodAvailable, foodRoutingHungerThreshold, isSanctuaryAt, LATE_AFTERNOON_START_TICK, NIGHT_START_TICK, perceivableVisitor, perceive, STARVATION_WARN_AT, visibleVisitorOffers, visitorFoodAt, worldClockOf, type Action, type TimePhase, type VisitorPerception, type World } from '../world/world.ts';
import { isUrgentWildlifeThreat, lynxSenses } from '../world/predators.ts';
import { isFrontierFaunaThreat } from '../world/frontier.ts';
import type { Memory, Experience } from './memory.ts';
import { goalCandidates, type LearningContext } from './learning.ts';
import { DEFAULT_SETTINGS, type LifeSettings, type CharacterSettings, type ModelSettings } from '../config/settings.ts';
import { chat, resolveBaseUrl } from './client.ts';
import type { ExperienceHint } from '../experience/types.ts';
import type { ForageOption, PlaceDamage } from '../experience/forage.ts';
import { formatHazardSummary } from '../calibration/hazard.ts';
import type { VisitorEncounterSummary } from '../experience/visitor.ts';
import { formatTerritoryPrompt, type TerritorySummary } from '../experience/territory.ts';
import type { SelfDesire } from '../motivation/types.ts';
import type { DecisionPrompt, VisitorEncounterIntent } from './navigation.ts';
import { activeGoalPrompt, destinationPrompt, noGoalPrompt, parseActiveGoal, parseDestination, parseNoGoal, parseVisitorEncounterIntent, progressOption, resolveVisitorEncounterChoice, stagePrompt, visibleFoodTargets, visitorEncounterPrompt } from './navigation.ts';
import { setTimeout as delay } from 'node:timers/promises';

// 一次性推理失败（超时、偶发 5xx、输出截断）不立即交给规则接管，
// 先原样重试一次；中止信号始终立即生效。
const RETRY_DELAY_MS = 1000;

export type PromptWorldModelPlanOption = {
  choice: string;
  score: number;
  expected: {
    hungerDelta: number;
    energyDelta: number;
    healthDelta: number;
    hazardProb: number;
    foodFoundProb?: number;
  };
  confidence: number;
  nextBest?: string;
  notes?: string[];
};
export type PromptWorldModelPlan = {
  note: string;
  horizon: number;
  recommended: string;
  meanUncertainty: number;
  topOptions: PromptWorldModelPlanOption[];
  avoidOptions?: Array<{ choice: string; hazardProb: number; reason: string }>;
};
export type PromptSkillSuggestion = {
  note: string;
  skillId: string;
  skillName: string;
  category: string;
  choice: string;
  reason: string;
  confidence: number;
  successRate: number;
};
export type PromptSelfModelAdvice = {
  note: string;
  bodyReadiness: 'thriving' | 'cautious' | 'strained' | 'critical';
  recommendedStance: 'explore_safely' | 'forage_focus' | 'conserve_and_rest' | 'retreat_cautiously';
  predictionErrorElevated: boolean;
  riskyChoices?: Array<{ choice: string; failureRisk: number; reason: string }>;
  curiosityTarget?: string;
  overconfidentGaps?: string[];
};
export type Decision = { action: Action; reason: string; model: string; latencyMs: number; choice: string; goal?: { x: number; y: number } | null; goalPurpose?: 'forage'; visitorIntent?: VisitorEncounterIntent; cruise?: boolean };
export type BrainExtras = { territorySummary?: TerritorySummary; worldModelPlan?: PromptWorldModelPlan; skillSuggestion?: PromptSkillSuggestion; selfModelAdvice?: PromptSelfModelAdvice };
export type Brain = { readonly model?: string; decide(world: World, memories: Memory[], signal?: AbortSignal, experiences?: Experience[], learning?: LearningContext, hints?: ExperienceHint[], beliefs?: string[], desires?: SelfDesire[], forage?: ForageOption[], damage?: ReadonlyMap<string, PlaceDamage>, visitorSummary?: VisitorEncounterSummary, extras?: BrainExtras): Promise<Decision> };

const SLOW_DECISION_LOG_MS = 8000;
const MAX_MEMORIES_IN_PROMPT = 4;
const MAX_EXPERIENCES_IN_PROMPT = 3;
const MAX_HINTS_IN_PROMPT = 4;
const MAX_BELIEFS_IN_PROMPT = 4;
const MAX_LEARNING_FACTS_IN_PROMPT = 12;

const feedingGuide = (capacity: number) => capacity === 0
  ? '食物不能携带。eat 在当前位置就地吃一份成熟食物或访客留果，explore 只嗅闻。'
  : 'food是随身食物数量，随身食物已满时继续采集无法再装入。';

// 稳定 system 前缀：只依赖角色设定与携带规则，跨步字节级一致，同时命中云端 Prefix Cache 与本地 MLX LCP KV-cache。
export function decisionSystemPrompt(character: CharacterSettings, maxCarryFood: number): string {
  const localGrazing = maxCarryFood === 0;
  return [
    `你是${character.name}（${character.species}，${character.lifeStage}）。${character.description} 动机：${character.motivation}`,
    feedingGuide(maxCarryFood),
    '生存原则：依据眼前 observation、bodyState（疲惫、饱腹与行动代价）、地点记忆和真实经历自主决定下一步。hunger 越高越饿（≥85 开始虚弱损健康，顶格 100 剧烈损健康，健康归零死亡），energy 越低越累，curiosity（好奇心）身处熟悉旧地自然上升、踏上未访新地或探索时自然下降；精力归零后勉强移动或探索会透支身体（损健康并加重饥饿），吃饱后不必急着进食或觅食。explore 只检查脚下不移动，脚下无食物且已探索过时去别处；历史无食物不代表永久无食物，资源会随时间恢复。',
    '字段说明：',
    '- observedDamage（若有）：你此前在该格亲历过的真实地形危害（如泥沼、荆棘、毒菌、覆叶陷坑）；再次踏入、途经或原地停留都会再次承受该损耗，未曾踩过的格子不会提前显示。',
    '- memories：过往地点记忆（可能过期），nextAction 为前往有粮记忆点的第一步。',
    '- experiences：最近真实行动的身体变化与结果，不得虚构未发生的经历。',
    '- experienceHints（若有）：按当前状态和候选动作检索的过往事实摘要，仅供参考，不限制你的选择。',
    '- selfBeliefs / selfDesires（若有）：你此前写下的自我判断与心愿，可被新经历修正；先顾身体还是追心愿由你自主权衡。',
    '- forage（若有）：可见食物点与通往它的首步及 observedDamage 危害记录（toward=false 为绕路），到脚下后' + (localGrazing ? '用 eat 就地取食。' : '用 explore 采集。'),
    '- learning / explorationFacts（若有）：累计探索统计、recentMoves、immediateReversals（近 6 步原路折返）与 recentArea（近 12 步活动格数与跨度）；有 goal 时先顾身体再前往并探索（到达不算完成），需填 goal 时从 goalCandidates 选坐标或 none。',
    '- observation.sightByDir（若有）：眼前视野半径内东/南/西/北四个方向可见的未踏足林地与地标摘要。',
    '- observation.environment（若有）：天色、纯感官光影与体感温度（sensory，含视觉光线、当前体感温度与自然冷暖/天色趋势，无数字钟表或倒计时）、天气、季节、林间风向（wind，下风口更易远距闻到捕食者气味）与小屋暖灯；不同季节的嫩芽/浆果/秋实坚果/耐寒冬芽营养与再生节律不同，白昼透亮视野宽适合觅食，午后日斜光线转暗空气转凉时可留意天黑前向安全处收拢，夜晚在安全处静卧反刍休息更暖和省力且养伤更快，严寒、雨雪或暗夜露天游荡则消耗加重且山猫更活跃。',
    '- territorySummary（若有）：由你自身亲历统计出的领地印象（verifiedSafe 是多次安稳歇脚且零遇猫的自认安全栖息区，含返巢方向提示；predatorHotspots 是曾遇猫或遇袭的高危猎场），可随新经历自行修正，午后日斜、入夜或残血时可自行权衡是否向安全区收拢。',
    '- observation.wildlife（若有）：视觉目击、听觉声响、嗅觉气味、爪印、受惊余悸及近处地貌掩体等实时感官信号；不同野兽的习性、威胁边界与掩体作用均由你在真实林间经历后自行归纳。精力充足且路线畅通时，遇险、受惊或危急伤势下可选 sprint_* 疾奔 2 格（能耗高于普通移动）；长出鹿角（成长/成熟期）且近身遇袭、精力充足时，亦可选 defend 顶角自卫。',
    '- observation.visitor / visitorOffers / meetingSpot / gift（若有）：森林访客、留果与常遇地标及过往客观记录 visitorEvidence，靠近、取果、观望、远离或顺路 gift 均由你自主决定。',
    '输出要求：简短思考，直接按 schema 输出紧凑 JSON（如 {"choice":"rest"} 或 {"choice":"west","goal":"none"}），不解释、不输出多余字段。',
  ].join('\n');
}

type DecisionContext = {
  life?: LifeSettings; character?: CharacterSettings; experiences?: Experience[]; learning?: LearningContext;
  experienceHints?: ExperienceHint[]; selfBeliefs?: string[]; selfDesires?: SelfDesire[];
  forage?: ForageOption[]; damage?: ReadonlyMap<string, PlaceDamage>; visitorSummary?: VisitorEncounterSummary;
  territorySummary?: TerritorySummary; worldModelPlan?: PromptWorldModelPlan; skillSuggestion?: PromptSkillSuggestion;
  selfModelAdvice?: PromptSelfModelAdvice;
};

function trimLearning(learning: LearningContext | undefined, damage?: ReadonlyMap<string, PlaceDamage>): LearningContext | undefined {
  if (!learning) return undefined;
  const facts = learning.facts.length <= MAX_LEARNING_FACTS_IN_PROMPT
    ? learning.facts
    : [...learning.facts].sort((a, b) => b.lastTick - a.lastTick).slice(0, MAX_LEARNING_FACTS_IN_PROMPT);
  const goalDamage = learning.goal ? damage?.get(`${learning.goal.x},${learning.goal.y}`) : undefined;
  const goal = learning.goal && goalDamage
    ? { ...learning.goal, observedDamage: formatHazardSummary(goalDamage) }
    : learning.goal;
  if (facts === learning.facts && goal === learning.goal) return learning;
  return { ...learning, facts, goal };
}

// 统一计算原路折返方向集合：同时覆盖单格 move 与 2 格 sprint，避免疾奔时忽略折返提示导致原地来回空耗。
function resolveReversalChoiceIds(world: World, learning: LearningContext | undefined): { ids: Set<string>; reversals: number } {
  const empty = { ids: new Set<string>(), reversals: 0 };
  if (!learning || learning.immediateReversals < 1) return empty;
  const lastMove = learning.recentMoves?.at(-1);
  if (!lastMove || lastMove.to.x !== world.agent.x || lastMove.to.y !== world.agent.y) return empty;
  const dir = lastMove.from.x > world.agent.x ? 'east'
    : lastMove.from.x < world.agent.x ? 'west'
      : lastMove.from.y > world.agent.y ? 'south'
        : lastMove.from.y < world.agent.y ? 'north'
          : null;
  if (!dir) return empty;
  return { ids: new Set([dir, `sprint_${dir}`]), reversals: learning.immediateReversals };
}

function buildDecisionPayload(world: World, memories: Memory[], context: DecisionContext = {}) {
  const life = context.life || DEFAULT_SETTINGS.life;
  const character = context.character || DEFAULT_SETTINGS.character;
  const visitorFamiliar = context.visitorSummary?.stage === 'familiar';
  const canGift = canOfferKeepsake(world, life, visitorFamiliar);
  const damage = context.damage;
  const legalChoices = choices(world, life, { canGift });
  const rawCandidates = context.learning && !context.learning.goal ? goalCandidates(world, context.learning, life) : null;
  const candidates = rawCandidates
    ? rawCandidates.map(c => {
      const d = damage?.get(c.id);
      return d ? { ...c, observedDamage: formatHazardSummary(d) } : c;
    })
    : null;
  const format = {
    type: 'object', additionalProperties: false,
    properties: { choice: { type: 'string', enum: legalChoices.map(c => c.id) }, ...(candidates ? { goal: { type: 'string', enum: ['none', ...candidates.map(c => c.id)] } } : {}) }, required: candidates ? ['choice', 'goal'] : ['choice'],
  };
  // Route hints apply only to a remembered food source when the deer is not already full.
  // An empty-place fact or a satiated state must not magnetically pull the deer back in circles.
  const boundedMemories = memories.slice(0, MAX_MEMORIES_IN_PROMPT);
  const wantFoodRoute = world.agent.hunger >= foodRoutingHungerThreshold(world, life);
  const recalled = boundedMemories.map(m => {
    const d = damage?.get(`${m.x},${m.y}`);
    const base = m.foodRemaining > 0 && wantFoodRoute
      ? { ...m, nextAction: m.x < world.agent.x ? 'west' : m.x > world.agent.x ? 'east' : m.y < world.agent.y ? 'north' : m.y > world.agent.y ? 'south' : life.maxCarryFood === 0 && legalChoices.some(c=>c.id==='eat') ? 'eat' : 'explore' }
      : { ...m };
    return d ? { ...base, observedDamage: formatHazardSummary(d) } : base;
  });
  const boundedRawExperiences = (context.experiences || []).slice(-MAX_EXPERIENCES_IN_PROMPT);
  const experiences = boundedRawExperiences.map(e => ({
    tick: e.tick, action: e.action, outcome: e.outcome,
    from: { x: e.before.x, y: e.before.y }, to: { x: e.after.x, y: e.after.y },
    bodyChange: { hunger: e.after.hunger - e.before.hunger, energy: e.after.energy - e.before.energy, curiosity: e.after.curiosity - e.before.curiosity, food: e.after.food - e.before.food },
  }));
  const latest = (context.experiences || []).reduce<Experience | undefined>((a, b) => !a || b.tick > a.tick ? b : a, undefined);
  const lastExperienceInWords = latest
    ? `第${latest.tick}步在(${latest.before.x},${latest.before.y})执行${latest.action.type}，结果：${latest.outcome}。随后位于(${latest.after.x},${latest.after.y})，${life.maxCarryFood === 0 ? `饥饿从${latest.before.hunger}变为${latest.after.hunger}` : `随身食物从${latest.before.food}变为${latest.after.food}`}，精力从${latest.before.energy}变为${latest.after.energy}。`
    : '尚无可提供的行动经历。';
  const rawPerceived = perceive(world, life, { canGift });
  // 近期刚发生原路折返时，在对应方向（含单格 move 与 2 格 sprint）旁标注折返提醒；同时对已知亲历危害格给出客观标注（不删减任何合法动作）。
  const reversal = resolveReversalChoiceIds(world, context.learning);
  const choiceById = new Map(legalChoices.map(c => [c.id, c]));
  const underfootDamage = damage?.get(`${world.agent.x},${world.agent.y}`);
  const hazardForChoice = (id: string): { damage: PlaceDamage; kind: 'stay' | 'move' | 'sprint' } | undefined => {
    if (!damage?.size) return undefined;
    const action = choiceById.get(id)?.action;
    if (!action) return undefined;
    if (action.type === 'move') {
      const d = damage.get(`${world.agent.x + action.dx},${world.agent.y + action.dy}`);
      return d ? { damage: d, kind: 'move' } : undefined;
    }
    if (action.type === 'sprint') {
      const d = damage.get(`${world.agent.x + action.dx * 2},${world.agent.y + action.dy * 2}`)
        ?? damage.get(`${world.agent.x + action.dx},${world.agent.y + action.dy}`);
      return d ? { damage: d, kind: 'sprint' } : undefined;
    }
    return underfootDamage ? { damage: underfootDamage, kind: 'stay' } : undefined;
  };
  const annotatedNearby = damage?.size
    ? rawPerceived.nearby.map(cell => {
      const d = damage.get(`${cell.x},${cell.y}`);
      return d ? { ...cell, observedDamage: formatHazardSummary(d) } : cell;
    })
    : rawPerceived.nearby;
  const annotatedChoices = rawPerceived.choices.map(c => {
    let label = c.label;
    if (reversal.ids.has(c.id)) {
      label += reversal.reversals >= 2
        ? `（已连续折返 ${reversal.reversals} 次，刚从该格折返，避免来回空耗）`
        : '（刚从该格折返）';
    }
    const hd = hazardForChoice(c.id);
    if (hd) {
      label += hd.kind === 'stay'
        ? `（原地停留将再次受脚下险地危害：${formatHazardSummary(hd.damage)}）`
        : hd.kind === 'sprint'
          ? `（曾在此受危害：${formatHazardSummary(hd.damage)}，途经或落脚将再次受损）`
          : `（曾在此受危害：${formatHazardSummary(hd.damage)}，再入将再次受损）`;
    }
    return label === c.label ? c : { ...c, label };
  });
  const underfootHazard = underfootDamage
    ? `脚下当前位置曾造成真实危害（${formatHazardSummary(underfootDamage)}）；原地休息/进食/探索会再次承受损耗，向相邻安全格移动可脱离`
    : undefined;
  const perceived = {
    ...rawPerceived,
    ...(underfootHazard ? { underfootHazard } : {}),
    nearby: annotatedNearby,
    choices: annotatedChoices,
  };
  const observation = perceived.visitor && context.visitorSummary
    ? { ...perceived, visitor: { ...perceived.visitor, visitorEvidence: context.visitorSummary.evidenceText } }
    : perceived.visitorOffers?.length && context.visitorSummary
      ? { ...perceived, visitorEvidence: context.visitorSummary.evidenceText }
      : perceived;
  const bodyState = describeBodyState(world, life);
  const system = decisionSystemPrompt({ ...character, name: world.agent.name }, bodyState.carry.maxCarryFood);
  const experienceHints = context.experienceHints?.length ? context.experienceHints.slice(0, MAX_HINTS_IN_PROMPT) : undefined;
  const selfBeliefs = context.selfBeliefs?.length ? context.selfBeliefs.slice(0, MAX_BELIEFS_IN_PROMPT) : undefined;
  const learning = trimLearning(context.learning, damage);
  const territorySummary = formatTerritoryPrompt(context.territorySummary);
  return { format, candidates, recalled, experiences, lastExperienceInWords, observation, bodyState, system, experienceHints, selfBeliefs, learning, territorySummary };
}

export function compactDecisionRequest(world: World, memories: Memory[], context: DecisionContext = {}) {
  const { format, candidates, recalled, experiences, lastExperienceInWords, observation, bodyState, system, experienceHints, selfBeliefs, learning, territorySummary } = buildDecisionPayload(world, memories, context);
  return {
    messages: [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: JSON.stringify({
        bodyState,
        observation,
        ...(territorySummary ? { territorySummary } : {}),
        ...(context.worldModelPlan ? { worldModelPlan: context.worldModelPlan } : {}),
        ...(context.skillSuggestion ? { activeSkill: context.skillSuggestion } : {}),
        ...(context.selfModelAdvice ? { selfModel: context.selfModelAdvice } : {}),
        ...(context.forage?.length ? { forage: context.forage } : {}),
        memories: recalled, experiences, lastExperienceInWords,
        ...(experienceHints ? { experienceHints } : {}),
        ...(selfBeliefs ? { selfBeliefs } : {}),
        ...(context.selfDesires?.length ? { selfDesires: context.selfDesires } : {}),
        ...(learning ? {
          explorationFacts: learning.facts,
          recentMoves: learning.recentMoves,
          immediateReversals: learning.immediateReversals,
          ...(learning.recentArea ? { recentArea: learning.recentArea } : {}),
          goal: learning.goal,
          ...(candidates ? { goalCandidates: candidates } : {}),
        } : {}),
      }) },
    ],
    format,
  };
}

// 默认自由探索提示词（云端 API 与本地 MLX / GRPO 共用的唯一模板源）。
export function decisionRequest(world: World, memories: Memory[], context: DecisionContext = {}) {
  const { format, candidates, recalled, experiences, observation, bodyState, system, experienceHints, selfBeliefs, learning, territorySummary } = buildDecisionPayload(world, memories, context);
  const hasDesires = Boolean(context.selfDesires?.length);
  return {
    messages: [
      { role: 'system' as const, content: system },
      { role: 'user' as const, content: JSON.stringify({
        bodyState,
        ...(territorySummary ? { territorySummary } : {}),
        ...(context.worldModelPlan ? { worldModelPlan: context.worldModelPlan } : {}),
        ...(context.skillSuggestion ? { activeSkill: context.skillSuggestion } : {}),
        ...(context.selfModelAdvice ? { selfModel: context.selfModelAdvice } : {}),
        ...(context.forage?.length ? { forage: context.forage } : {}),
        observation, memories: recalled, experiences,
        ...(hasDesires ? { selfDesires: context.selfDesires, bodySignals: { hunger: observation.self.hunger, energy: observation.self.energy, food: observation.self.food } } : {}),
        ...(experienceHints ? { experienceHints } : {}),
        ...(selfBeliefs ? { selfBeliefs } : {}),
        ...(learning ? { learning } : {}),
        ...(candidates ? { goalCandidates: candidates } : {}),
      }) },
    ],
    format,
  };
}

export class ModelBrain implements Brain {
  readonly model: string;
  private timeoutMs: number;
  private fetcher: typeof fetch;
  private modelConfig: ModelSettings;
  private life: LifeSettings;
  private character: CharacterSettings;
  private separateForageGoal: boolean;
  // 已选定目标后的途中逐格行走不再每格联网推理：0 关闭；>0 为最多连续巡航格数，达上限或任何唤醒条件都交回模型。
  private cruiseSteps: number;
  private cruiseStreak = 0;
  private cruiseWorldTick = -10;
  private lastCruisePhase: TimePhase | null = null;
  constructor(options: { model?: string; baseUrl?: string; timeoutMs?: number; fetcher?: typeof fetch; modelConfig?: ModelSettings; life?: LifeSettings; character?: CharacterSettings; separateForageGoal?: boolean; cruiseSteps?: number } = {}) {
    this.modelConfig = structuredClone(options.modelConfig || DEFAULT_SETTINGS.model);
    if (options.model) this.modelConfig.name = options.model;
    if (options.baseUrl) this.modelConfig.baseUrl = options.baseUrl;
    this.life = structuredClone(options.life || DEFAULT_SETTINGS.life);
    this.character = structuredClone(options.character || DEFAULT_SETTINGS.character);
    this.model = this.modelConfig.name;
    const baseUrl = resolveBaseUrl(this.modelConfig);
    if (this.modelConfig.provider === 'ollama') {
      const url = new URL(baseUrl);
      if (!['localhost', '127.0.0.1', '[::1]'].includes(url.hostname) || this.model.endsWith(':cloud')) throw new Error('ollama 模式仅支持本机模型');
    }
    this.timeoutMs = options.timeoutMs ?? this.modelConfig.timeoutMs;
    if (!Number.isSafeInteger(this.timeoutMs) || this.timeoutMs < 1) throw new Error('模型超时必须是正整数毫秒');
    this.fetcher = options.fetcher || fetch;
    this.separateForageGoal = options.separateForageGoal ?? true;
    this.cruiseSteps = Math.max(0, Math.min(8, Math.floor(options.cruiseSteps ?? 0)));
  }
  // 已有目标、身体平稳、没有新事件时，沿既定目标巡航一格，不调用模型。返回 null 表示需要模型重新思考。
  private tryCruise(world: World, learning: LearningContext | undefined, damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, underfootFood: boolean, started: number, territorySummary?: TerritorySummary): Decision | null {
    const goal = learning?.goal;
    if (!this.cruiseSteps || !goal || goal.stalledMoves > 1 || underfootFood) return null;
    const continuing = this.cruiseWorldTick === world.tick - 1;
    const streak = continuing ? this.cruiseStreak : 0;
    if (streak >= this.cruiseSteps) return null;
    const { hungryAt, tiredAt } = this.life;
    if (world.agent.energy <= tiredAt || world.agent.hunger >= STARVATION_WARN_AT) return null;
    if ((world.agent.health ?? 100) <= 35) return null;
    if (goal.purpose !== 'forage' && world.agent.hunger >= hungryAt) return null;
    // 自然昼夜跨入午后日斜/黄昏/入夜转折时唤醒模型，让小鹿及时凭感官光线与空气转凉决定是否提前返巢
    if (world.environment && !world.environment.manualOverride) {
      if (world.worldTimeMinutes !== undefined) {
        const phase = worldClockOf(world).phase;
        const enteredTwilight = phase !== this.lastCruisePhase
          && (phase === 'late_afternoon' || phase === 'dusk' || phase === 'night');
        this.lastCruisePhase = phase;
        if (enteredTwilight) return null;
      } else {
        const rhythm = describeTimeRhythm(world.tick, environmentOf(world));
        if (
          rhythm.stepInDay === LATE_AFTERNOON_START_TICK
          || rhythm.stepInDay === DUSK_START_TICK
          || rhythm.stepInDay === NIGHT_START_TICK
        ) return null;
      }
    }
    if (territorySummary?.nearPredatorHotspot) return null;
    const hereKey = `${world.agent.x},${world.agent.y}`;
    const goalKey = `${goal.x},${goal.y}`;
    if (damage.has(hereKey) || (damage.get(goalKey)?.healthLoss ?? 0) > 0) return null;
    if (world.agent.x === goal.x && world.agent.y === goal.y) return null;
    if (goal.purpose === 'forage' && !visibleFoodTargets(world, this.life, damage, visitorSummary).some(target => target.position === goalKey)) return null;
    const legal = choices(world, this.life);
    const progress = progressOption(world, this.life, damage, goalKey);
    let stepId = progress.suggestedFirstStep;
    if (!stepId) {
      // 目标超出视野时按已知坐标直线推进：只走会缩短曼哈顿距离且不踩已知旧伤格的合法移动。
      const distance = (x: number, y: number) => Math.abs(goal.x - x) + Math.abs(goal.y - y);
      const hereDistance = distance(world.agent.x, world.agent.y);
      let best: { id: string; d: number } | null = null;
      for (const { id, action } of legal) {
        if (action.type !== 'move') continue;
        const nx = world.agent.x + action.dx, ny = world.agent.y + action.dy;
        if (damage.has(`${nx},${ny}`)) continue;
        const d = distance(nx, ny);
        if (d < hereDistance && (!best || d < best.d)) best = { id, d };
      }
      stepId = best?.id ?? null;
    }
    if (!stepId) return null;
    // 巡航绝不免思考踏入已知危害格、山猫高频区邻域或迎着清晰兽味方向前进：交还模型自主权衡。
    const stepAction = legal.find(c => c.id === stepId)?.action;
    if (stepAction?.type === 'move') {
      const nx = world.agent.x + stepAction.dx;
      const ny = world.agent.y + stepAction.dy;
      if (damage.has(`${nx},${ny}`)) return null;
      if (territorySummary?.predatorHotspots.some(h => Math.abs(h.x - nx) + Math.abs(h.y - ny) <= 2)) return null;
      const sense = lynxSenses(world, this.life);
      if (sense && (sense.scentIntensity === 'clear' || sense.scentIntensity === 'strong')
        && (stepAction.dx * sense.dx > 0 || stepAction.dy * sense.dy > 0)) {
        return null;
      }
    }
    this.cruiseStreak = streak + 1;
    this.cruiseWorldTick = world.tick;
    const decision = this.actionDecision(world, stepId, `沿既定目标巡航（第 ${this.cruiseStreak}/${this.cruiseSteps} 格），执行 ${stepId}`, started);
    return { ...decision, latencyMs: 0, cruise: true };
  }
  // 夜间安全区安眠续睡：仅当小鹿自己在黄昏/夜晚于安全区主动选择了 rest，且当下安全、不饿、无访客打扰时，
  // 零延迟安稳续睡度过黑夜，并在天亮（清晨 day）或出现任何威胁/饥饿时立刻唤醒模型出门觅食。
  private trySleepCruise(world: World, experiences: Experience[], damage: ReadonlyMap<string, PlaceDamage>, started: number): Decision | null {
    if (!this.cruiseSteps || !world.environment || world.environment.manualOverride) return null;
    const env = environmentOf(world);
    if (env.daylight === 'day') return null;
    if ((world.startledUntilTick ?? 0) > world.tick) return null;
    if (isFrontierFaunaThreat(world, this.life).urgent) return null;
    if (world.agent.hunger >= Math.max(this.life.hungryAt + 10, 70)) return null;
    const hereKey = `${world.agent.x},${world.agent.y}`;
    if (damage.has(hereKey) || !isSanctuaryAt(world, world.agent.x, world.agent.y)) return null;
    const latest = experiences.reduce<Experience | undefined>((a, b) => !a || b.tick > a.tick ? b : a, undefined);
    if (!latest || latest.tick !== world.tick || latest.action.type !== 'rest') return null;
    return { action: { type: 'rest' }, choice: 'rest', reason: '在安全处安稳静卧反刍，静待天亮', model: this.model, latencyMs: 0, cruise: true };
  }
  private async requestModel(request: DecisionPrompt, signal?: AbortSignal) {
    const t0 = performance.now();
    const reply = await chat(this.modelConfig, {
      ...request,
      think: this.model.startsWith('deepseek-r1') ? null : false,
      keepAlive: '5m', seed: this.modelConfig.seed,
    }, { fetcher: this.fetcher, timeoutMs: this.timeoutMs, signal });
    const elapsed = Math.round(performance.now() - t0);
    if (elapsed >= SLOW_DECISION_LOG_MS) {
      const promptChars = request.messages.reduce((sum, m) => sum + m.content.length, 0);
      console.log(`[慢决策] 耗时 ${elapsed}ms | prompt ${promptChars} 字 | tokens ${reply.tokens ?? '未知'} | done=${reply.doneReason} | retries=${reply.retries ?? 0}`);
    }
    return reply;
  }
  private actionDecision(world: World, choiceId: string, reason: string, started: number, goal?: { x: number; y: number }): Decision {
    const choice = choices(world, this.life).find(candidate => candidate.id === choiceId);
    if (!choice) throw new Error(`模型输出了非法动作：${choiceId}`);
    return { action: choice.action, choice: choice.id, reason, model: this.model, latencyMs: Math.round(performance.now() - started),
      ...(goal ? { goal, goalPurpose: 'forage' as const } : {}) };
  }
  private startToward(world: World, goal: string, damage: ReadonlyMap<string, PlaceDamage>, reason: string, started: number): Decision | null {
    const progress = progressOption(world, this.life, damage, goal);
    if (!progress.suggestedFirstStep) return null;
    const [x, y] = goal.split(',').map(Number);
    return this.actionDecision(world, progress.suggestedFirstStep, `${reason}，执行 ${progress.suggestedFirstStep}`, started, { x, y });
  }
  private restDecision(started: number, reason: string): Decision {
    return { action: { type: 'rest' }, choice: 'rest', reason, model: this.model, latencyMs: Math.round(performance.now() - started) };
  }
  // 有目标：continue/rest/change-target；continue 只执行距离场给出的安全缩短首步。若目标当前已被河道/山猫/险地截断，返回 null 交回通用自主决策。
  private async continueGoal(world: World, goal: string, targets: ReturnType<typeof visibleFoodTargets>, damage: ReadonlyMap<string, PlaceDamage>, beliefs: string[], signal: AbortSignal | undefined, started: number): Promise<Decision | null> {
    const currentProgress = progressOption(world, this.life, damage, goal);
    if (!currentProgress.suggestedFirstStep) return null;
    const others = targets.filter(target => target.position !== goal).map(target => target.position);
    const prompt = activeGoalPrompt(world, this.life, damage, goal, targets, null, beliefs);
    const reply = await this.requestModel(prompt, signal);
    const intent = parseActiveGoal(reply.content, others);
    if (intent.intent === 'rest') return this.restDecision(started, '导航意图：rest');
    if (intent.intent === 'continue') {
      return this.actionDecision(world, currentProgress.suggestedFirstStep, `导航意图：continue，系统执行 ${currentProgress.suggestedFirstStep}`, started);
    }
    return this.startToward(world, intent.goal, damage, `导航意图：change-target 到 ${intent.goal}`, started);
  }
  private async visitorDecision(world: World, visitor: VisitorPerception, damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, signal: AbortSignal | undefined, started: number): Promise<Decision> {
    const reply = await this.requestModel(visitorEncounterPrompt(world, visitor, visitorSummary, undefined, this.life), signal);
    const intent = parseVisitorEncounterIntent(reply.content);
    const choiceId = resolveVisitorEncounterChoice(world, this.life, damage, visitor, intent);
    return {
      ...this.actionDecision(world, choiceId, `访客回应：${intent}，执行 ${choiceId}`, started),
      visitorIntent: intent,
    };
  }
  // 无目标：饿时先按 18B 选点（仅提供当前已知地形下确实有安全首步可达的候选）；
  // 若隔河无路、脚下正处于已知险地，或视野内只剩已知险地而无安全食物点，全部交回全自由决策（绝不剥夺小鹿自由移动权）。
  private async travelDecision(world: World, memories: Memory[], signal: AbortSignal | undefined, experiences: Experience[], learning: LearningContext | undefined, hints: ExperienceHint[], beliefs: string[], desires: SelfDesire[], forage: ForageOption[], damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, started: number, extras?: BrainExtras): Promise<Decision> {
    const underfootDamage = damage.get(`${world.agent.x},${world.agent.y}`);
    if (underfootDamage) {
      return this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
    }
    const rawTargets = visibleFoodTargets(world, this.life, damage, visitorSummary);
    const targets = rawTargets
      .filter(target => progressOption(world, this.life, damage, target.position).suggestedFirstStep !== null)
      .map((target, index) => ({ ...target, id: String.fromCharCode(65 + index) }));
    const active = learning?.goal?.purpose === 'forage' ? `${learning.goal.x},${learning.goal.y}` : null;
    if (active && targets.some(target => target.position === active)) {
      const continued = await this.continueGoal(world, active, targets, damage, beliefs, signal, started);
      if (continued) return continued;
    }
    if (forage.length && targets.length) {
      const reply = await this.requestModel(destinationPrompt(world, targets, this.life, beliefs), signal);
      const selected = parseDestination(reply.content, targets);
      if (selected.goal) {
        const startedStep = this.startToward(world, selected.goal, damage, `选点 ${selected.target}`, started);
        if (startedStep) return startedStep;
      }
    }
    // 视野内没有任何安全食物点（全是已知险地或为空）：交回全自由决策，允许小鹿自由探索新区域而非在“原地等死 / 硬闯险地”之间二选一。
    if (!targets.length || targets.every(target => damage.has(target.position))) {
      return this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
    }
    const reply = await this.requestModel(noGoalPrompt(world, this.life, targets, beliefs, underfootDamage), signal);
    const intent = parseNoGoal(reply.content, targets);
    if (intent.intent === 'rest') return this.restDecision(started, '无目标导航：rest');
    const changed = this.startToward(world, intent.goal, damage, `无目标导航：change-target 到 ${intent.goal}`, started);
    if (changed) return changed;
    return this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
  }
  private async stageDecision(world: World, signal: AbortSignal | undefined, phaseName: 'at-food' | 'carrying-food', beliefs: string[], underfootDamage: PlaceDamage | undefined, started: number): Promise<Decision> {
    const reply = await this.requestModel(stagePrompt(world, this.life, phaseName, beliefs, underfootDamage), signal);
    const parsed = JSON.parse(reply.content) as { choice?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).join(',') !== 'choice') throw new Error('阶段动作必须只含 choice');
    const choice = choices(world, this.life).find(candidate => candidate.id === parsed.choice);
    if (!choice) throw new Error(`模型输出了非法动作：${String(parsed.choice)}`);
    return { action: choice.action, choice: choice.id, reason: `阶段提示：${choice.label}`, model: this.model, latencyMs: Math.round(performance.now() - started) };
  }
  private async generalDecision(world: World, memories: Memory[], signal: AbortSignal | undefined, experiences: Experience[], learning: LearningContext | undefined, hints: ExperienceHint[], beliefs: string[], desires: SelfDesire[], forage: ForageOption[], damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, started: number, extras?: BrainExtras): Promise<Decision> {
    const canGift = canOfferKeepsake(world, this.life, visitorSummary?.stage === 'familiar');
    const request = decisionRequest(world, memories, { life: this.life, character: this.character, experiences, learning, experienceHints: hints, selfBeliefs: beliefs, selfDesires: desires, forage, damage, visitorSummary, territorySummary: extras?.territorySummary, worldModelPlan: extras?.worldModelPlan, skillSuggestion: extras?.skillSuggestion, selfModelAdvice: extras?.selfModelAdvice });
    const reply = await this.requestModel(request, signal);
    const parsed = JSON.parse(reply.content) as { choice?: unknown; goal?: unknown };
    const choice = choices(world, this.life, { canGift }).find(c => c.id === parsed?.choice);
    const candidates = learning && !learning.goal ? goalCandidates(world, learning, this.life) : null;
    const goal = candidates?.find(c => c.id === parsed?.goal);
    if (!choice || Object.keys(parsed).length !== (candidates ? 2 : 1) || (candidates && parsed.goal !== 'none' && !goal) || (!candidates && 'goal' in parsed)) throw new Error('模型输出了非法动作、目标或多余字段');
    return { action: choice.action, choice: choice.id, ...(candidates ? { goal: goal ? { x: goal.x, y: goal.y } : null } : {}), reason: `模型选择：${choice.label}`, model: this.model, latencyMs: Math.round(performance.now() - started) };
  }
  private activeVisitorPromptTarget(world: World, damage: ReadonlyMap<string, PlaceDamage>, requireFresh: boolean): VisitorPerception | null {
    const visitor = perceivableVisitor(world, this.life);
    const hereKey = `${world.agent.x},${world.agent.y}`;
    const onKnownHazard = damage.has(hereKey);
    const visitorSafeCall = Boolean(visitor?.present && visitor.posture === 'call' && onKnownHazard && !damage.has(`${visitor.x},${visitor.y}`));
    if (visitorSafeCall && visitor) return visitor;

    // 饥饿且需立即生存进食/觅食时，先照顾生存，不打断觅食/进食链路
    if (world.agent.hunger >= this.life.hungryAt) return null;

    if (visitor?.present) {
      const age = world.tick - (world.visitor?.updatedAtTick ?? world.tick);
      if (visitor.posture === 'call') {
        if (!requireFresh || age <= 3) return visitor;
      }
      if (world.agent.energy > Math.min(20, this.life.tiredAt)) {
        if (!requireFresh || age <= 2) return visitor;
      }
    }

    // 访客已走开或离开，但视野内仍有新留下的果子且口袋未满：让小鹿自主决定是否去试探取食
    const maxCarryFood = this.life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
    if ((maxCarryFood === 0 || world.agent.food < maxCarryFood) && world.agent.energy > Math.min(20, this.life.tiredAt)) {
      const freshOffer = visibleVisitorOffers(world, this.life)
        .find(offer => offer.distance === 0 || (world.tick - offer.placedAtTick <= 4));
      if (freshOffer) {
        return {
          present: false,
          x: freshOffer.x,
          y: freshOffer.y,
          posture: 'offer-food',
          offeredFood: freshOffer.food,
          distance: freshOffer.distance,
        };
      }
    }
    return null;
  }
  // 统一四态意图路由：1) 紧急进食 2) 访客互动/危险格呼唤 3) 饥饿分步觅食与导航 4) 自由林间探索
  async decide(world: World, memories: Memory[], signal?: AbortSignal, experiences: Experience[] = [], learning?: LearningContext, hints: ExperienceHint[] = [], beliefs: string[] = [], desires: SelfDesire[] = [], forage: ForageOption[] = [], damage: ReadonlyMap<string, PlaceDamage> = new Map(), visitorSummary?: VisitorEncounterSummary, extras?: BrainExtras): Promise<Decision> {
    const started = performance.now();
    const maxCarryFood = this.life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
    const underfoot = world.places.find(place => place.x === world.agent.x && place.y === world.agent.y);
    const visitorFood = visitorFoodAt(world, world.agent.x, world.agent.y);
    const wildFood = underfoot && foodAvailable(underfoot, ecoTickOf(world)) ? underfoot.food : 0;
    const hungry = world.agent.hunger >= this.life.hungryAt;
    const visitorTarget = this.activeVisitorPromptTarget(world, damage, true);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await delay(RETRY_DELAY_MS, undefined, { signal });
      try {
        const underfootDamage = damage.get(`${world.agent.x},${world.agent.y}`);
        // 目击、近旁急促声响、爪印、外林猛兽逼近或刚受扑击立即唤醒全量决策；远处微弱草叶异响不强行打断安全短距巡航。
        if (isUrgentWildlifeThreat(world, this.life) || isFrontierFaunaThreat(world, this.life).urgent) {
          return await this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
        }
        // 1) 饥饿且随身有粮：在分步模式下优先进入清晰进食阶段
        if (this.separateForageGoal && maxCarryFood > 0 && hungry && world.agent.food > 0) {
          return await this.stageDecision(world, signal, 'carrying-food', beliefs, underfootDamage, started);
        }
        // 2) 危险格轻唤引离或非饥饿访客互动（通用模式与分步模式统一入口）
        if (maxCarryFood === 0 && visitorFood > 0) {
          return await this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
        }
        if (visitorTarget) {
          return await this.visitorDecision(world, visitorTarget, damage, visitorSummary, signal, started);
        }
        // 2.4) 夜间安全区自主入睡后：安稳续睡至清晨天亮，遇威胁/饥饿/访客立即唤醒模型
        const sleepCruise = this.trySleepCruise(world, experiences, damage, started);
        if (sleepCruise) return sleepCruise;
        // 2.5) 已选定目标、身体平稳且无新事件：沿目标巡航，省去逐格联网推理
        const cruise = this.tryCruise(world, learning, damage, visitorSummary, (wildFood + visitorFood) > 0 && (maxCarryFood === 0 || world.agent.food < maxCarryFood), started, extras?.territorySummary);
        if (cruise) return cruise;
        // 3) 分步觅食与导航（仅当显式开启 separateForageGoal 且未站在已知险地上时启用）
        const hasActiveForageGoal = learning?.goal?.purpose === 'forage';
        if (this.separateForageGoal && !underfootDamage && world.agent.food === 0 && (hungry || hasActiveForageGoal)) {
          if ((wildFood + visitorFood) > 0 && (maxCarryFood === 0 || world.agent.food < maxCarryFood)) {
            return await this.stageDecision(world, signal, 'at-food', beliefs, underfootDamage, started);
          }
          return await this.travelDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
        }
        // 4) 吃饱自由生活（含空包饱腹）、带粮状态或显式关闭分步觅食：回到携带记忆、信念与心愿的自由林间生活决策
        return await this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started, extras);
      } catch (error) {
        if (signal?.aborted) throw error;
        lastError = error;
      }
    }
    throw lastError;
  }
}

// 历史名称保留给既有调用方；实现已支持本机 Ollama 和 OpenAI 兼容服务。
export const OllamaBrain = ModelBrain;
