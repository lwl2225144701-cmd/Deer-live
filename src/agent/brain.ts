import { canOfferKeepsake, choices, foodAvailable, perceivableVisitor, perceive, visibleVisitorOffers, visitorFoodAt, type Action, type VisitorPerception, type World } from '../world/world.ts';
import type { Memory, Experience } from './memory.ts';
import { goalCandidates, type LearningContext } from './learning.ts';
import { DEFAULT_SETTINGS, type LifeSettings, type CharacterSettings, type ModelSettings } from '../config/settings.ts';
import { chat, resolveBaseUrl } from './client.ts';
import type { ExperienceHint } from '../experience/types.ts';
import type { ForageOption, PlaceDamage } from '../experience/forage.ts';
import type { VisitorEncounterSummary } from '../experience/visitor.ts';
import type { SelfDesire } from '../motivation/types.ts';
import type { DecisionPrompt, VisitorEncounterIntent } from './navigation.ts';
import { activeGoalPrompt, destinationPrompt, noGoalPrompt, parseActiveGoal, parseDestination, parseNoGoal, parseVisitorEncounterIntent, progressOption, resolveVisitorEncounterChoice, stagePrompt, visibleFoodTargets, visitorEncounterPrompt } from './navigation.ts';
import { setTimeout as delay } from 'node:timers/promises';

// 一次性推理失败（超时、偶发 5xx、输出截断）不立即交给规则接管，
// 先原样重试一次；中止信号始终立即生效。
const RETRY_DELAY_MS = 1000;

export type Decision = { action: Action; reason: string; model: string; latencyMs: number; choice: string; goal?: { x: number; y: number } | null; goalPurpose?: 'forage'; visitorIntent?: VisitorEncounterIntent; cruise?: boolean };
export type Brain = { readonly model?: string; decide(world: World, memories: Memory[], signal?: AbortSignal, experiences?: Experience[], learning?: LearningContext, hints?: ExperienceHint[], beliefs?: string[], desires?: SelfDesire[], forage?: ForageOption[], damage?: ReadonlyMap<string, PlaceDamage>, visitorSummary?: VisitorEncounterSummary): Promise<Decision> };

const forageGuide = 'forage 把当前可见食物点、通往它的所有合法移动和你在这些格子遇到过的危害放在一起。firstActions 里 toward=false 表示暂时远离目标（绕路），可以用来避开 observedDamage 记录的危害；缺少记录表示尚未观察到危害。选定食物点后从它的 firstActions 选一步，到了脚下再 explore 采集。若需要填写 goal，用你要去的食物点坐标。';

type DecisionContext = {
  life?: LifeSettings; character?: CharacterSettings; experiences?: Experience[]; learning?: LearningContext;
  experienceHints?: ExperienceHint[]; selfBeliefs?: string[]; selfDesires?: SelfDesire[];
  forage?: ForageOption[]; visitorSummary?: VisitorEncounterSummary;
};

function buildDecisionPayload(world: World, memories: Memory[], context: DecisionContext = {}) {
  const life = context.life || DEFAULT_SETTINGS.life;
  const character = context.character || DEFAULT_SETTINGS.character;
  const visitorFamiliar = context.visitorSummary?.stage === 'familiar';
  const canGift = canOfferKeepsake(world, life, visitorFamiliar);
  const candidates = context.learning && !context.learning.goal ? goalCandidates(world, context.learning, life) : null;
  const format = {
    type: 'object', additionalProperties: false,
    properties: { choice: { type: 'string', enum: choices(world, life, { canGift }).map(c => c.id) }, ...(candidates ? { goal: { type: 'string', enum: ['none', ...candidates.map(c => c.id)] } } : {}) }, required: candidates ? ['choice', 'goal'] : ['choice'],
  };
  // Route hints apply only to a remembered food source. An empty-place fact
  // must not become an instruction to return there or explore it again.
  const recalled = memories.map(m => m.foodRemaining > 0
    ? { ...m, nextAction: m.x < world.agent.x ? 'west' : m.x > world.agent.x ? 'east' : m.y < world.agent.y ? 'north' : m.y > world.agent.y ? 'south' : 'explore' }
    : { ...m });
  const experiences = (context.experiences || []).map(e => ({
    tick: e.tick, action: e.action, outcome: e.outcome,
    from: { x: e.before.x, y: e.before.y }, to: { x: e.after.x, y: e.after.y },
    bodyChange: { hunger: e.after.hunger - e.before.hunger, energy: e.after.energy - e.before.energy, curiosity: e.after.curiosity - e.before.curiosity, food: e.after.food - e.before.food },
  }));
  const latest = (context.experiences || []).reduce<Experience | undefined>((a, b) => !a || b.tick > a.tick ? b : a, undefined);
  const lastExperienceInWords = latest
    ? `第${latest.tick}步在(${latest.before.x},${latest.before.y})执行${latest.action.type}，结果：${latest.outcome}。随后位于(${latest.after.x},${latest.after.y})，随身食物从${latest.before.food}变为${latest.after.food}，精力从${latest.before.energy}变为${latest.after.energy}。`
    : '尚无可提供的行动经历。';
  const rawPerceived = perceive(world, life, { canGift });
  // 近期刚发生原路折返时，在对应方向选项旁标注“刚从该格折返”，帮助模型跳出两格横跳（不删减合法动作）。
  const lastMove = context.learning?.recentMoves?.at(-1);
  const reverseChoiceId = context.learning && context.learning.immediateReversals >= 1 && lastMove
    && lastMove.to.x === world.agent.x && lastMove.to.y === world.agent.y
    ? (lastMove.from.x > world.agent.x ? 'east' : lastMove.from.x < world.agent.x ? 'west' : lastMove.from.y > world.agent.y ? 'south' : lastMove.from.y < world.agent.y ? 'north' : null)
    : null;
  const perceived = reverseChoiceId
    ? { ...rawPerceived, choices: rawPerceived.choices.map(c => c.id === reverseChoiceId ? { ...c, label: `${c.label}（刚从该格折返）` } : c) }
    : rawPerceived;
  const hasVisitorObs = Boolean(perceived.visitor || perceived.visitorOffers?.length);
  const hasEnvObs = Boolean(perceived.environment);
  const hasMeetingSpot = Boolean(perceived.meetingSpot);
  const observation = perceived.visitor && context.visitorSummary
    ? { ...perceived, visitor: { ...perceived.visitor, visitorEvidence: context.visitorSummary.evidenceText } }
    : perceived.visitorOffers?.length && context.visitorSummary
      ? { ...perceived, visitorEvidence: context.visitorSummary.evidenceText }
      : perceived;
  const identity = { name: world.agent.name, species: character.species, lifeStage: character.lifeStage, description: character.description, motivation: character.motivation };
  return { format, candidates, recalled, experiences, lastExperienceInWords, hasVisitorObs, hasEnvObs, hasMeetingSpot, canGift, observation, identity };
}

export function compactDecisionRequest(world: World, memories: Memory[], context: DecisionContext = {}) {
  const { format, candidates, recalled, experiences, lastExperienceInWords, hasVisitorObs, hasEnvObs, hasMeetingSpot, canGift, observation, identity } = buildDecisionPayload(world, memories, context);
  return {
    messages: [{ role: 'user' as const, content: JSON.stringify({
      identity,
      task: '根据真实经历和眼前环境选择行动。hunger越高越饿，energy越低越累；先照顾身体需求，再探索少去的地方。explore只检查脚下不移动；脚下没有食物且已探索过时，尝试其他地方。历史无食物不代表永久没有，资源可能恢复。' + (hasEnvObs ? 'observation.environment表示当前天色、天气与小屋暖灯状态：雨雪或夜晚在外活动会多耗一点精力，小屋暖灯亮起时在小屋旁休息可避风并额外恢复精力，是否回屋由你自主决定。' : '') + (hasVisitorObs ? 'observation.visitor/visitorOffers表示附近可感知的森林访客或访客留下的果子及其visitorEvidence（你过往与该访客相处的客观记录），靠近、领取留果、观望或远离由你自主决定。' : '') + (hasMeetingSpot ? 'observation.meetingSpot是你此前与访客多次相遇的常遇地标（客观记录），是否前往张望由你自主决定。' : '') + (canGift ? '你与访客已熟络且身处风物处，候选动作gift可顺路衔回一件林间小物放到小屋门口或常遇地标（非强制，可自由选其他行动）。' : '') + (context.selfBeliefs?.length ? 'selfBeliefs是你此前基于亲身经历写下的自我判断，像自己的经验之谈一样对待它们，可以用新的经历修正。' : '') + '只按responseSchema输出JSON，不解释。' + (candidates ? 'goal是计划探索的目的地，从goalCandidates选择坐标，也可none暂不设目标。' : context.learning?.goal ? 'goal是你此前选定的目的地，照顾身体后继续前往并探索，到达不算完成。' : '') + (context.experienceHints?.length ? 'experienceHints是按当前身体状态、位置和候选动作，从过去实际发生的事情里检索到的摘要，只描述过去的观察，不保证现在适用，也不限制你的选择。' : ''),
      observation,
      ...(context.forage?.length ? { forage: context.forage, forageGuide } : {}),
      memories: recalled, experiences, lastExperienceInWords,
      ...(context.experienceHints?.length ? { experienceHints: context.experienceHints } : {}),
      ...(context.selfBeliefs?.length ? { selfBeliefs: context.selfBeliefs } : {}),
      ...(context.selfDesires?.length ? { selfDesires: context.selfDesires } : {}),
      ...(context.learning ? {
        explorationFacts: context.learning.facts,
        recentMoves: context.learning.recentMoves,
        immediateReversals: context.learning.immediateReversals,
        goal: context.learning.goal,
        ...(candidates ? { goalCandidates: candidates } : {}),
      } : {}),
      responseSchema: format,
    }) }], format,
  };
}

// 默认自由探索提示词（直接基于共享 payload 组装，避免先序列化再反序列化）。
export function decisionRequest(world: World, memories: Memory[], context: DecisionContext = {}) {
  const { format, candidates, recalled, experiences, hasVisitorObs, hasEnvObs, hasMeetingSpot, canGift, observation, identity } = buildDecisionPayload(world, memories, context);
  const hasDesires = Boolean(context.selfDesires?.length);
  const hasBeliefs = Boolean(context.selfBeliefs?.length);
  const hasHints = Boolean(context.experienceHints?.length);
  return {
    messages: [{ role: 'user' as const, content: JSON.stringify({
      identity,
      task: "根据眼前观察、地点记忆和行动经历选择下一步。hunger越高越饿，energy越低越累，food是随身食物数量。" + (hasDesires ? "bodySignals是身体的客观状态：hunger顶格会持续耗体力、体力归零你会死；desires是你此前基于亲身经历定下的心愿。先照顾身体还是追求心愿、按什么顺序，由你自主权衡，你对后果负责。" : "以自身生存为首要目标：有基本的寻找食物和休息本能，依据身体阈值照顾需求。") + (hasEnvObs ? "observation.environment表示当前天色、天气与小屋暖灯状态：雨雪或夜晚在外奔波会多耗一点精力，小屋暖灯亮起时在小屋旁休息可避风并额外恢复精力，是否回屋由你自主决定。" : "") + (hasVisitorObs ? "observation.visitor/visitorOffers表示附近可感知的森林访客或访客留下的果子及其visitorEvidence（你过往与该访客相处的客观记录），是否靠近、领取其留下的食物或保持距离由你自主权衡。" : "") + (hasMeetingSpot ? "observation.meetingSpot是你此前与访客多次相遇的常遇地标（客观记录），是否前往张望由你自主决定。" : "") + (canGift ? "你与访客已熟络且身处风物处，候选动作gift允许你顺路衔回一件野花/松果/鹅卵石放到小屋门口或常遇地标（非强制，可自由选择其他行动）。" : "") + "通过experiences里的实际身体变化和探索结果积累经验，调整下一步；不要虚构没有发生过的经历。" + (hasBeliefs ? "selfBeliefs是你此前基于亲身经历写下的自我判断，像自己的经验之谈一样对待它们，可以用新的经历修正。" : "") + (hasHints ? "experienceHints是按当前身体状态、位置和候选动作从过往经历检索到的事实摘要，只描述过去的观察，不保证现在适用，也不限制你的选择。" : "") + "状态良好时尝试少去的地方。explore只检查脚下，不移动；脚下没食物且已探索过时，尝试其他地方。记忆可能过期；nextAction是前往该记忆位置的第一步。只输出动作JSON，例如{\"choice\":\"rest\"}，不要解释。",
      ...(context.forage?.length ? { forage: context.forage, forageGuide } : {}),
      observation, memories: recalled, experiences,
      ...(hasDesires ? { selfDesires: context.selfDesires, bodySignals: { hunger: observation.self.hunger, energy: observation.self.energy, food: observation.self.food } } : {}),
      ...(hasHints ? { experienceHints: context.experienceHints } : {}),
      ...(hasBeliefs ? { selfBeliefs: context.selfBeliefs } : {}),
      ...(context.learning ? { learning: context.learning, learningGuide: "facts是累计实际探索结果，emptyAttempts是没采到食物的次数，不代表永远无食物；资源可能恢复。recentMoves含模型和规则来源，immediateReversals是最近六步内原路折返次数。参考代价与收获，避免反复空跑。goal是你此前选定、尚未探索的目的地；先照顾饥饿和精力，再继续前往并探索，移动到达不算完成。动作始终由你决定。若schema要求goal，从goalCandidates选择打算前往探索的坐标，或none暂不设目标。" } : {}),
      ...(candidates ? { goalCandidates: candidates } : {}),
      responseSchema: format,
    }) }], format,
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
  private tryCruise(world: World, learning: LearningContext | undefined, damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, underfootFood: boolean, started: number): Decision | null {
    const goal = learning?.goal;
    if (!this.cruiseSteps || !goal || goal.stalledMoves > 1 || underfootFood) return null;
    const continuing = this.cruiseWorldTick === world.tick - 1;
    const streak = continuing ? this.cruiseStreak : 0;
    if (streak >= this.cruiseSteps) return null;
    const { hungryAt, tiredAt } = this.life;
    if (world.agent.energy <= tiredAt) return null;
    if (goal.purpose !== 'forage' && world.agent.hunger >= hungryAt) return null;
    const goalKey = `${goal.x},${goal.y}`;
    if (world.agent.x === goal.x && world.agent.y === goal.y) return null;
    if (goal.purpose === 'forage' && !visibleFoodTargets(world, this.life, damage, visitorSummary).some(target => target.position === goalKey)) return null;
    const progress = progressOption(world, this.life, damage, goalKey);
    let stepId = progress.suggestedFirstStep;
    if (!stepId) {
      // 目标超出视野时按已知坐标直线推进：只走会缩短曼哈顿距离且不踩已知旧伤格的合法移动。
      const distance = (x: number, y: number) => Math.abs(goal.x - x) + Math.abs(goal.y - y);
      const hereDistance = distance(world.agent.x, world.agent.y);
      let best: { id: string; d: number } | null = null;
      for (const { id, action } of choices(world, this.life)) {
        if (action.type !== 'move') continue;
        const nx = world.agent.x + action.dx, ny = world.agent.y + action.dy;
        if (damage.has(`${nx},${ny}`)) continue;
        const d = distance(nx, ny);
        if (d < hereDistance && (!best || d < best.d)) best = { id, d };
      }
      stepId = best?.id ?? null;
    }
    if (!stepId) return null;
    this.cruiseStreak = streak + 1;
    this.cruiseWorldTick = world.tick;
    const decision = this.actionDecision(world, stepId, `沿既定目标巡航（第 ${this.cruiseStreak}/${this.cruiseSteps} 格），执行 ${stepId}`, started);
    return { ...decision, latencyMs: 0, cruise: true };
  }
  private requestModel(request: DecisionPrompt, signal?: AbortSignal) {
    return chat(this.modelConfig, {
      ...request,
      think: this.model.startsWith('deepseek-r1') ? null : false,
      keepAlive: '5m', seed: this.modelConfig.seed,
    }, { fetcher: this.fetcher, timeoutMs: this.timeoutMs, signal });
  }
  private actionDecision(world: World, choiceId: string, reason: string, started: number, goal?: { x: number; y: number }): Decision {
    const choice = choices(world, this.life).find(candidate => candidate.id === choiceId);
    if (!choice) throw new Error(`模型输出了非法动作：${choiceId}`);
    return { action: choice.action, choice: choice.id, reason, model: this.model, latencyMs: Math.round(performance.now() - started),
      ...(goal ? { goal, goalPurpose: 'forage' as const } : {}) };
  }
  private startToward(world: World, goal: string, damage: ReadonlyMap<string, PlaceDamage>, reason: string, started: number): Decision {
    const progress = progressOption(world, this.life, damage, goal);
    if (!progress.suggestedFirstStep) throw new Error(`目标 ${goal} 没有可执行的安全首步`);
    const [x, y] = goal.split(',').map(Number);
    return this.actionDecision(world, progress.suggestedFirstStep, `${reason}，执行 ${progress.suggestedFirstStep}`, started, { x, y });
  }
  private restDecision(started: number, reason: string): Decision {
    return { action: { type: 'rest' }, choice: 'rest', reason, model: this.model, latencyMs: Math.round(performance.now() - started) };
  }
  // 有目标：continue/rest/change-target；continue 只执行距离场给出的安全缩短首步。
  private async continueGoal(world: World, goal: string, targets: ReturnType<typeof visibleFoodTargets>, damage: ReadonlyMap<string, PlaceDamage>, signal: AbortSignal | undefined, started: number): Promise<Decision> {
    const others = targets.filter(target => target.position !== goal).map(target => target.position);
    const prompt = activeGoalPrompt(world, this.life, damage, goal, targets);
    const reply = await this.requestModel(prompt, signal);
    const intent = parseActiveGoal(reply.content, others);
    if (intent.intent === 'rest') return this.restDecision(started, '导航意图：rest');
    if (intent.intent === 'continue') {
      const progress = progressOption(world, this.life, damage, goal);
      if (!progress.suggestedFirstStep) throw new Error('当前没有可执行的安全继续首步');
      return this.actionDecision(world, progress.suggestedFirstStep, `导航意图：continue，系统执行 ${progress.suggestedFirstStep}`, started);
    }
    return this.startToward(world, intent.goal, damage, `导航意图：change-target 到 ${intent.goal}`, started);
  }
  private async visitorDecision(world: World, visitor: VisitorPerception, damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, signal: AbortSignal | undefined, started: number): Promise<Decision> {
    const reply = await this.requestModel(visitorEncounterPrompt(world, visitor, visitorSummary), signal);
    const intent = parseVisitorEncounterIntent(reply.content);
    const choiceId = resolveVisitorEncounterChoice(world, this.life, damage, visitor, intent);
    return {
      ...this.actionDecision(world, choiceId, `访客回应：${intent}，执行 ${choiceId}`, started),
      visitorIntent: intent,
    };
  }
  // 无目标：饿时先按 18B 选点；选 none 后允许 rest/change-target；不急需觅食且感知到访客在场时走访客回应意图。
  private async travelDecision(world: World, memories: Memory[], signal: AbortSignal | undefined, experiences: Experience[], learning: LearningContext | undefined, hints: ExperienceHint[], beliefs: string[], desires: SelfDesire[], forage: ForageOption[], damage: ReadonlyMap<string, PlaceDamage>, visitorSummary: VisitorEncounterSummary | undefined, started: number): Promise<Decision> {
    const targets = visibleFoodTargets(world, this.life, damage, visitorSummary);
    const active = learning?.goal?.purpose === 'forage' ? `${learning.goal.x},${learning.goal.y}` : null;
    if (active && targets.some(target => target.position === active)) {
      return this.continueGoal(world, active, targets, damage, signal, started);
    }
    if (forage.length && targets.length) {
      const reply = await this.requestModel(destinationPrompt(world, targets), signal);
      const selected = parseDestination(reply.content, targets);
      if (selected.goal) return this.startToward(world, selected.goal, damage, `选点 ${selected.target}`, started);
    }
    if (!targets.length) return this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, visitorSummary, started);
    const reply = await this.requestModel(noGoalPrompt(world, this.life, targets), signal);
    const intent = parseNoGoal(reply.content, targets);
    if (intent.intent === 'rest') return this.restDecision(started, '无目标导航：rest');
    return this.startToward(world, intent.goal, damage, `无目标导航：change-target 到 ${intent.goal}`, started);
  }
  private async stageDecision(world: World, signal: AbortSignal | undefined, phaseName: 'at-food' | 'carrying-food', started: number): Promise<Decision> {
    const reply = await this.requestModel(stagePrompt(world, this.life, phaseName), signal);
    const parsed = JSON.parse(reply.content) as { choice?: unknown };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || Object.keys(parsed).join(',') !== 'choice') throw new Error('阶段动作必须只含 choice');
    const choice = choices(world, this.life).find(candidate => candidate.id === parsed.choice);
    if (!choice) throw new Error(`模型输出了非法动作：${String(parsed.choice)}`);
    return { action: choice.action, choice: choice.id, reason: `阶段提示：${choice.label}`, model: this.model, latencyMs: Math.round(performance.now() - started) };
  }
  private async generalDecision(world: World, memories: Memory[], signal: AbortSignal | undefined, experiences: Experience[], learning: LearningContext | undefined, hints: ExperienceHint[], beliefs: string[], desires: SelfDesire[], forage: ForageOption[], visitorSummary: VisitorEncounterSummary | undefined, started: number): Promise<Decision> {
    const canGift = canOfferKeepsake(world, this.life, visitorSummary?.stage === 'familiar');
    const request = decisionRequest(world, memories, { life: this.life, character: this.character, experiences, learning, experienceHints: hints, selfBeliefs: beliefs, selfDesires: desires, forage, visitorSummary });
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
    if (world.agent.food < maxCarryFood && world.agent.energy > Math.min(20, this.life.tiredAt)) {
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
  async decide(world: World, memories: Memory[], signal?: AbortSignal, experiences: Experience[] = [], learning?: LearningContext, hints: ExperienceHint[] = [], beliefs: string[] = [], desires: SelfDesire[] = [], forage: ForageOption[] = [], damage: ReadonlyMap<string, PlaceDamage> = new Map(), visitorSummary?: VisitorEncounterSummary): Promise<Decision> {
    const started = performance.now();
    const maxCarryFood = this.life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
    const underfoot = world.places.find(place => place.x === world.agent.x && place.y === world.agent.y);
    const visitorFood = visitorFoodAt(world, world.agent.x, world.agent.y);
    const wildFood = underfoot && foodAvailable(underfoot, world.tick) ? underfoot.food : 0;
    const hungry = world.agent.hunger >= this.life.hungryAt;
    const visitorTarget = this.activeVisitorPromptTarget(world, damage, true);
    let lastError: unknown;
    for (let attempt = 0; attempt < 2; attempt++) {
      if (attempt > 0) await delay(RETRY_DELAY_MS, undefined, { signal });
      try {
        // 1) 饥饿且随身有粮：在分步模式下优先进入清晰进食阶段
        if (this.separateForageGoal && hungry && world.agent.food > 0) {
          return await this.stageDecision(world, signal, 'carrying-food', started);
        }
        // 2) 危险格轻唤引离或非饥饿访客互动（通用模式与分步模式统一入口）
        if (visitorTarget) {
          return await this.visitorDecision(world, visitorTarget, damage, visitorSummary, signal, started);
        }
        // 2.5) 已选定目标、身体平稳且无新事件：沿目标巡航，省去逐格联网推理
        const cruise = this.tryCruise(world, learning, damage, visitorSummary, (wildFood + visitorFood) > 0 && world.agent.food < maxCarryFood, started);
        if (cruise) return cruise;
        // 3) 分步觅食与导航：空包饥饿或延续活跃觅食目标
        if (this.separateForageGoal && world.agent.food === 0) {
          if ((wildFood + visitorFood) > 0 && world.agent.food < maxCarryFood) {
            return await this.stageDecision(world, signal, 'at-food', started);
          }
          return await this.travelDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, started);
        }
        // 4) 饱腹带粮或显式关闭分步觅食：回到携带记忆、信念与心愿的自由林间探索
        return await this.generalDecision(world, memories, signal, experiences, learning, hints, beliefs, desires, forage, visitorSummary, started);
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
