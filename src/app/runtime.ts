import { advance, canOfferKeepsake, choices, decide, environmentOf, FREEZING_TEMP_C, keepsakesOf, perceive, reachableKnownPlaceNames, visibleVisitorOffers, visitorFoodAt, visitorLandmarksOf, visitorOffersOf, worldClockOf, type Action, type Cognition, type World, type WorldClockSettings } from '../world/world.ts';
import { isEarlyWildlifeAlert, isUrgentWildlifeThreat, lynxSenses } from '../world/predators.ts';
import { isFrontierFaunaThreat } from '../world/frontier.ts';
import type { PlaceDamage } from '../experience/forage.ts';
import type { TerritorySummary } from '../experience/territory.ts';
import { isVisitorUnfamiliar } from '../experience/visitor.ts';
import { Store } from '../storage/store.ts';
import type { Brain } from '../agent/brain.ts';
import { buildTransitionRecord, type SylvaAgent } from '../agent/sylva-agent.ts';
import { updateGoal, goalCandidates } from '../agent/learning.ts';
import { DEFAULT_SETTINGS, type LifeSettings, type Settings } from '../config/settings.ts';
import { eventFactInput, retrieveHints, candidateActionIds } from '../experience/facts.ts';
import { forageOptions } from '../experience/forage.ts';
import { createExperienceFact, type ExperienceStore } from '../experience/store.ts';
import { reviewThinking } from '../thinking/generate.ts';
import type { ThinkingStore } from '../thinking/store.ts';
import type { MetaBeliefStore } from '../thinking/meta-store.ts';
import type { BeliefQueryContext } from '../thinking/types.ts';
import { CalibrationStore } from '../calibration/store.ts';
import { auditDesires } from '../calibration/desire-audit.ts';
import { reviewMotivation } from '../motivation/generate.ts';
import type { MotivationStore } from '../motivation/store.ts';
import { resolve } from 'node:path';

export const BACKGROUND_REFLECTION_TIMEOUT_MS = 25_000;

function driftedDuringInference(before: World, after: World): boolean {
  if (before.tick !== after.tick) return true;
  if ((before.clockEcoTicks ?? before.tick) !== (after.clockEcoTicks ?? after.tick)) return true;
  if (before.agent.energy !== after.agent.energy || (before.agent.health ?? 100) !== (after.agent.health ?? 100)) {
    return true;
  }
  const p0 = before.predators?.[0];
  const p1 = after.predators?.[0];
  if (Boolean(p0) !== Boolean(p1)) return true;
  return Boolean(p0 && p1 && (p0.x !== p1.x || p0.y !== p1.y));
}

// 思考间隙若独立世界时钟或山猫实时脉冲推进了世界（步数变化、精力耗损、山猫突进、季节食源关闭等），
// 校验并优雅对齐原定动作到最新世界快照，绝不把实时并发漂移当成非法动作中断世界。
function reconcileActionAfterDrift(
  before: World,
  after: World,
  action: Action,
  reason: string,
  life: LifeSettings,
  canGift = false,
  clock?: Partial<WorldClockSettings>,
): { action: Action; reason: string } {
  // 实时脉冲可能在位置与血量未变时改变山猫进攻姿态，因此顶角自卫始终按最新快照校验。
  if (action.type === 'defend' && !choices(after, life, { canGift, clock }).some(c => c.id === 'defend')) {
    return { action: { type: 'rest' }, reason: `${reason}（近身防卫条件已变化，收势歇息）` };
  }
  if (!driftedDuringInference(before, after)) {
    return { action, reason };
  }
  const legal = choices(after, life, { canGift, clock });
  const stillLegal = legal.some(c => {
    if (c.action.type !== action.type) return false;
    if ('dx' in action && 'dx' in c.action) {
      return c.action.dx === action.dx && c.action.dy === action.dy;
    }
    return true;
  });
  if (stillLegal) return { action, reason };

  const legalMoves = legal.filter((c): c is { id: string; label: string; action: Extract<Action, { type: 'move' }> } => c.action.type === 'move');
  if (action.type === 'sprint') {
    const sameDir = legalMoves.find(c => c.action.dx === action.dx && c.action.dy === action.dy);
    if (sameDir) {
      return {
        action: sameDir.action,
        reason: `${reason}（思考间隙遭山猫逼近或耗力，疾奔受阻改为同向快步）`,
      };
    }
  }
  if (action.type === 'sprint' || action.type === 'move') {
    const cat = after.predators?.[0];
    if (legalMoves.length) {
      const ranked = [...legalMoves].sort((a, b) => {
        if (!cat) return 0;
        const da = Math.abs(after.agent.x + a.action.dx - cat.x) + Math.abs(after.agent.y + a.action.dy - cat.y);
        const db = Math.abs(after.agent.x + b.action.dx - cat.x) + Math.abs(after.agent.y + b.action.dy - cat.y);
        return db - da;
      });
      return {
        action: ranked[0].action,
        reason: `${reason}（思考间隙山猫突进堵住原去路，改为侧身避让）`,
      };
    }
    return {
      action: { type: 'rest' },
      reason: `${reason}（思考间隙去路被山猫封死，被迫原地稳住）`,
    };
  }
  return {
    action: { type: 'rest' },
    reason: `${reason}（思考期间林间时光流逝，原定行动已不可执行，改为原地稳住）`,
  };
}

// 组装按当下情境排序的信念检索上下文（单一真相源，主循环与 Mind-RSI 死局考卡共用）：
// 严格区分“提前嗅觉/听觉警觉”与“近距紧急追击 / 刚扑空余悸 / 脚下已知险地”，精准翻开对应篇章法宝。
export function beliefQueryContext(
  world: World,
  life: LifeSettings,
  damage?: ReadonlyMap<string, PlaceDamage>,
  territory?: TerritorySummary,
  clock?: Partial<WorldClockSettings>,
): BeliefQueryContext {
  const perceived = perceive(world, life, { clock });
  const env = environmentOf(world, clock);
  const clk = worldClockOf(world, clock);
  const sense = lynxSenses(world, life);
  const nearbyPlaces = new Set(
    perceived.nearby
      .map(cell => cell.name)
      .filter(name => Boolean(name) && name !== '草地' && name !== '深水' && name !== '可涉浅水'),
  );
  const currentPlace = world.places.find(p => p.x === world.agent.x && p.y === world.agent.y)?.name;
  const p = world.predators?.[0];
  let nearKnownHazard = false;
  if (damage?.size) {
    for (const posKey of damage.keys()) {
      const [hx, hy] = posKey.split(',').map(Number);
      if (Math.abs(hx - world.agent.x) + Math.abs(hy - world.agent.y) <= Math.max(3, life.visionRadius)) {
        nearKnownHazard = true;
        break;
      }
    }
  }
  const frontierThreat = isFrontierFaunaThreat(world, life);
  return {
    canCarry: (life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood) > 0,
    wildlifeActive: isUrgentWildlifeThreat(world, life) || frontierThreat.urgent,
    earlyWildlifeAlert: isEarlyWildlifeAlert(world, life) || frontierThreat.early,
    scentWarn: Boolean(sense?.smelled),
    postChase: Boolean((world.startledUntilTick ?? 0) > world.tick || p?.mode === 'miss'),
    underfootHazard: Boolean(damage?.has(`${world.agent.x},${world.agent.y}`)),
    nearKnownHazard,
    ...(currentPlace ? { currentPlace } : {}),
    nearbyPlaces,
    daylight: clk.daylight,
    approachingNight: clk.approachingNight,
    freezingCold: clk.feltTempC <= FREEZING_TEMP_C,
    weather: env.weather,
    season: clk.season,
    lowHealth: (world.agent.health ?? 100) <= 40,
    lowEnergy: world.agent.energy <= life.tiredAt,
    hungry: world.agent.hunger >= life.hungryAt,
    inVerifiedSafe: Boolean(territory?.inVerifiedSafe),
    nearPredatorHotspot: Boolean(territory?.nearPredatorHotspot),
  };
}

// 统一归并「局内自我判断 + 跨局通用法则」：按情境相关度竞争有限的提示词槽位，自动去重。
function selectDecisionBeliefs(
  thinking: ThinkingStore | undefined,
  metaMind: MetaBeliefStore | undefined,
  limit: number,
  context: BeliefQueryContext,
): string[] {
  if (limit <= 0) return [];
  const episodic = thinking ? thinking.selfBeliefsScored(limit, context) : [];
  const meta = metaMind ? metaMind.selectScored(limit, context) : [];
  if (!meta.length) return episodic.map(b => b.statement);
  if (!episodic.length) return meta.map(b => b.statement);
  const byStatement = new Map<string, { statement: string; confidence: number; score: number }>();
  for (const item of [...meta, ...episodic]) {
    const prev = byStatement.get(item.statement);
    if (!prev || item.score > prev.score) byStatement.set(item.statement, item);
  }
  return [...byStatement.values()]
    .sort((a, b) => {
      const diff = b.score - a.score;
      if (Math.abs(diff) > 1e-6) return diff;
      return b.confidence - a.confidence;
    })
    .slice(0, limit)
    .map(b => b.statement);
}

// 心愿的 visit 度量按地点名对账：把世界到访计数转成 { 地点名: 次数 }
function placeVisits(world: World): Record<string, number> {
  const visits = new Map<string, number>();
  for (const place of world.places) {
    visits.set(place.name, (visits.get(place.name) ?? 0) + (world.visits[`${place.x},${place.y}`] ?? 0));
  }
  return Object.fromEntries(visits);
}

export async function tick(store: Store, options: { agent?: SylvaAgent; brain?: Brain; strict?: boolean; signal?: AbortSignal; settings?: Settings; experience?: ExperienceStore; thinking?: ThinkingStore; metaMind?: MetaBeliefStore; calibration?: CalibrationStore; motivation?: MotivationStore; fetcher?: typeof fetch; realTimeClock?: boolean; backgroundReflection?: boolean; skipReflection?: boolean; reflectionSignal?: AbortSignal; onBackgroundTask?: (task: Promise<void>) => void; deferReflection?: (runner: () => Promise<void>) => void } = {}) {
  const world = store.load();
  if (!world) throw new Error('请先初始化世界');
  const settings = options.settings || DEFAULT_SETTINGS;
  const activeBrain = options.brain ?? options.agent?.brain;
  const rawExperience = options.experience ?? options.agent?.experience;
  const thinkingStore = options.thinking ?? options.agent?.thinking;
  const metaMindStore = options.metaMind ?? options.agent?.metaMind;
  const calibrationStore = options.calibration ?? options.agent?.calibration;
  const motivationStore = options.motivation ?? options.agent?.motivation;
  if (settings.life.maxCarryFood === 0) world.agent.food = 0;
  const experience = settings.memory.experience.enabled ? rawExperience : undefined;
  const experiencePath = resolve(settings.memory.experience.path);
  // 先补齐已提交行动的经验，让重启后的第一步也能用到它。
  if (experience) store.flushPendingExperience(experiencePath, pending => experience.persistPending(experiencePath, pending));
  const hasActiveSkills = Boolean(options.agent?.skillLibrary && options.agent.skillLibrary.activeCount() > 0);
  const needsCognitionContext = Boolean(activeBrain || options.agent?.planner || hasActiveSkills);
  const memories = needsCognitionContext ? store.recall(world, settings.memory.maxRecall, settings.life.hungryAt) : [];
  const experiences = needsCognitionContext ? store.experiences(settings.memory.maxExperiences) : [];
  const learning = store.learning(world);
  let goal = learning.goal;
  // 存档恢复的目标按当前世界校验：觅食目标必须是仍有食物的地点（或访客留下的果子）；旧存档没有新字段也照常加载。
  if (goal?.purpose === 'forage') {
    const place = world.places.find(candidate => candidate.x === goal!.x && candidate.y === goal!.y);
    const visitorFood = visitorFoodAt(world, goal!.x, goal!.y);
    if ((!place || place.food <= 0) && visitorFood <= 0) goal = null;
  }
  learning.goal = goal;
  let selected;
  let cognition: Cognition;
  // 经验线索只在模型决策前检索；规则决策不需要，失败接管也不回退线索。
  const experienceEnabled = Boolean(experience);
  const thinkingEnabled = Boolean(experienceEnabled && thinkingStore && settings.thinking.enabled);
  const calibrationEnabled = Boolean(thinkingEnabled && calibrationStore && settings.calibration.enabled);
  const canCarry = settings.life.maxCarryFood > 0;
  const motivationEnabled = Boolean(experienceEnabled && motivationStore && settings.motivation.enabled);
  const desireCalibrationEnabled = Boolean(motivationEnabled && calibrationStore && settings.calibration.enabled);
  const desires = motivationEnabled && needsCognitionContext
    ? motivationStore!.selfDesires(settings.motivation.maxInPrompt, reachableKnownPlaceNames(world, settings.life), canCarry)
    : [];
  // 使用本存档全部亲历过的危害观察（只含小鹿自己踩过的格子，绝不泄露未知险地），
  // 让信念检索、自由探索、目标候选、记忆、巡航、规划与觅食导航全部共享同一份危害记忆。
  const damage: ReadonlyMap<string, PlaceDamage> = experienceEnabled && needsCognitionContext
    ? store.knownHazardObservations({ maxTick: world.tick, maskThroughTick: settings.forage.maskHazardTicksThrough })
    : new Map();
  const territory = experienceEnabled && needsCognitionContext
    ? store.territory(world, damage)
    : undefined;
  const beliefsActive = Boolean((thinkingEnabled || metaMindStore) && activeBrain);
  const beliefs = beliefsActive
    ? selectDecisionBeliefs(
      thinkingEnabled ? thinkingStore : undefined,
      metaMindStore,
      settings.thinking.maxBeliefsInPrompt,
      beliefQueryContext(world, settings.life, damage, territory, settings.clock),
    )
    : [];
  const hints = experienceEnabled && activeBrain
    ? retrieveHints(experience!, world, candidateActionIds(world, settings.life), settings.memory.experience, settings.life)
    : [];
  const hasVisitorContext = Boolean(
    world.visitor
    || visitorOffersOf(world).length > 0
    || Object.keys(visitorLandmarksOf(world)).length > 0
    || keepsakesOf(world).length > 0,
  );
  const visitorSummary = hasVisitorContext
    ? store.visitorEncounters({ maxTick: world.tick, maskThroughTick: settings.forage.maskVisitorTicksThrough })
    : undefined;
  if (activeBrain) {
    const started = performance.now();
    try {
      const forage = experienceEnabled && settings.forage.enabled
        ? forageOptions(world, settings.life, () => damage, settings.forage.maxTargets, visitorSummary?.evidenceText)
        : [];
      const useAgentDecide = Boolean(options.agent && (!options.brain || options.agent.brain === options.brain));
      const decision = useAgentDecide
        ? await options.agent!.decide({
          world, memories, signal: options.signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary,
          extras: territory ? { territorySummary: territory } : undefined,
        })
        : await activeBrain.decide(world, memories, options.signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary, territory ? { territorySummary: territory } : undefined);
      if (decision.goal && (!goal || decision.goalPurpose === 'forage')) {
        const { x, y } = decision.goal;
        const perceived = perceive(world, settings.life, { clock: settings.clock });
        const visibleVisitorFood = visibleVisitorOffers(world, settings.life).some(offer => offer.x === x && offer.y === y && offer.food > 0);
        const visibleFood = perceived.nearby.some(cell => cell.x === x && cell.y === y && cell.food > 0) || visibleVisitorFood;
        const eligible = decision.goalPurpose === 'forage'
          ? forage.some(route => route.goal === `${x},${y}`) || visibleFood
          : goalCandidates(world, learning, settings.life).some(candidate => candidate.x === x && candidate.y === y);
        if (!eligible) throw new Error('模型目标不在已观察的地点内');
        if (!goal || goal.x !== x || goal.y !== y || goal.purpose !== decision.goalPurpose) {
          goal = { x, y, source: 'ollama', selectedAt: world.tick + 1, stalledMoves: 0,
            bestDistance: Math.abs(x - world.agent.x) + Math.abs(y - world.agent.y), ...(decision.goalPurpose ? { purpose: decision.goalPurpose } : {}) };
        }
      }
      selected = decision;
      const usedForagePrompt = decision.goalPurpose === 'forage';
      // 巡航步或直执技能步没有调用大模型：如实记为规则/技能来源，不冒充模型推理。
      cognition = (decision.cruise || decision.model.startsWith('skill:'))
        ? { source: 'rule', model: decision.model, latencyMs: 0 }
        : { source: 'ollama', model: decision.model, latencyMs: decision.latencyMs,
        offeredMemoryIds: usedForagePrompt ? [] : memories.map(m => m.id),
        offeredExperienceTicks: usedForagePrompt ? [] : experiences.map(e => e.tick),
        ...(experienceEnabled ? { offeredExperienceHints: usedForagePrompt ? [] : hints.map(h => h.action) } : {}),
        ...(thinkingEnabled || Boolean(metaMindStore) ? { offeredSelfBeliefs: beliefs.length } : {}), ...(motivationEnabled ? { offeredDesires: desires.length } : {}) };
    } catch (error) {
      if (options.strict || options.signal?.aborted) throw error;
      selected = decide(world, settings.life);
      cognition = { source: 'fallback', model: activeBrain.model, latencyMs: Math.round(performance.now() - started), offeredMemoryIds: memories.map(m => m.id), offeredExperienceTicks: experiences.map(e => e.tick), ...(experienceEnabled ? { offeredExperienceHints: hints.map(h => h.action) } : {}), ...(thinkingEnabled || Boolean(metaMindStore) ? { offeredSelfBeliefs: beliefs.length } : {}), ...(motivationEnabled ? { offeredDesires: desires.length } : {}), error: error instanceof Error ? error.message : String(error) };
    }
  } else if (options.agent?.planner || hasActiveSkills) {
    const forage = experienceEnabled && settings.forage.enabled
      ? forageOptions(world, settings.life, () => damage, settings.forage.maxTargets, visitorSummary?.evidenceText)
      : [];
    const decision = await options.agent!.decide({
      world, memories, signal: options.signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary,
      extras: territory ? { territorySummary: territory } : undefined,
    });
    selected = decision;
    cognition = { source: 'rule', ...(decision.model && decision.model !== 'rule' ? { model: decision.model } : {}) };
  } else {
    selected = decide(world, settings.life);
    cognition = { source: 'rule' };
  }
  // A failed or aborted inference must never commit a partially selected action.
  options.signal?.throwIfAborted();
  // 合并思考期间独立世界时钟或山猫实时脉冲写回的最新状态，防止旧快照覆盖实时演进结果。
  const latest = store.load();
  const baseWorld = latest ?? world;
  if (baseWorld.dead) {
    throw new Error('小鹿在思考间隙已倒下');
  }
  const visitorFamiliar = hasVisitorContext ? visitorSummary?.stage === 'familiar' : false;
  const proposedAction = options.agent ? options.agent.proposeAction(selected) : selected.action;
  const committed = reconcileActionAfterDrift(
    world,
    baseWorld,
    proposedAction,
    selected.reason,
    settings.life,
    canOfferKeepsake(baseWorld, settings.life, visitorFamiliar),
    settings.clock,
  );
  // Phase 1 Shadow Mode：若挂载世界模型插槽，仅在世界推进前做只读预测与事后误差核对，绝不改动动作。
  const shadowPrediction = options.agent?.worldModel?.predict?.(baseWorld, committed.action) ?? undefined;
  const result = advance(baseWorld, committed.action, committed.reason, settings.life, {
    visitorUnfamiliar: hasVisitorContext ? isVisitorUnfamiliar(visitorSummary) : false,
    visitorFamiliar,
    recentlyInjured: store.recentlyInjured(baseWorld.tick),
    clock: settings.clock,
    advanceClockMinutes: options.realTimeClock ? 0 : settings.clock.minutesPerEvalStep,
  });
  if ('visitorIntent' in selected && selected.visitorIntent) {
    result.event.effects = { ...(result.event.effects ?? {}), visitorIntent: selected.visitorIntent };
  }
  const saveId = store.saveId();
  result.event.saveId = saveId;
  result.event.worldVersion = result.world.version;
  result.event.actionSource = cognition.source;
  result.event.cognition = cognition;
  result.event.learning = { offered: learning, goalBeforeAction: goal, ...updateGoal(goal, result.event) };
  const transition = buildTransitionRecord(baseWorld, result.world, result.event, saveId);
  if (transition && shadowPrediction) transition.prediction = shadowPrediction;
  const agentFact = options.agent ? options.agent.learn(baseWorld, result.event, transition ?? undefined) : null;
  const fact = agentFact ?? (experience ? createExperienceFact(eventFactInput(baseWorld, result.event, settings.life)) : undefined);
  store.save(result.world, result.event, fact ? { path: experiencePath, fact } : undefined);
  if (experience) {
    try {
      store.flushPendingExperience(experiencePath, pending => experience.persistPending(experiencePath, pending));
    } catch (error) {
      throw new Error(`第 ${result.event.tick} 步已保存，经验待补写：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const knownPlaces = motivationEnabled ? reachableKnownPlaceNames(result.world, settings.life) : undefined;
  // 动机核算：心愿写下之后现实里发生了什么（囤粮、到访、探索），机械计算，不经模型。
  if (motivationEnabled) {
    try {
      motivationStore!.update({
        canCarry,
        tick: result.event.tick,
        body: { hunger: result.world.agent.hunger, energy: result.world.agent.energy, food: result.world.agent.food, health: result.world.agent.health ?? 100 },
        visits: placeVisits(result.world),
        exploreCount: experience!.facts().filter(f => f.action === 'explore').length,
        knownPlaces,
      });
      motivationStore!.save(resolve(settings.motivation.path));
    } catch (error) {
      console.log(`[动机] 第 ${result.event.tick} 步核算失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 心愿账本：按当前世界状态重算每条心愿的判定（结构/此刻/节律），零模型调用。
  // 判定会随世界变化翻转——枯竭的地点恢复后，depleted-now 会变回可行。
  if (desireCalibrationEnabled) {
    try {
      const audits = auditDesires(motivationStore!.desires(undefined, undefined, canCarry), {
        tick: result.event.tick,
        observations: store.placeObservations(),
        facts: experience!.facts(),
        knownPlaces,
      });
      calibrationStore!.setDesireAudits(audits);
      calibrationStore!.save(resolve(settings.calibration.path));
    } catch (error) {
      console.log(`[校准] 第 ${result.event.tick} 步心愿账本失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 校准对账：判断写下之后的实际遭遇，机械比对，不经模型。失败不阻塞生存。
  if (calibrationEnabled) {
    try {
      calibrationStore!.update(thinkingStore!, experience!, result.event.tick, { placeNames: result.world.places.map(p => p.name) });
      calibrationStore!.save(resolve(settings.calibration.path));
    } catch (error) {
      console.log(`[校准] 第 ${result.event.tick} 步对账失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 思考与动机复核：实时 2D/Godot 观察模式下允许后台异步运行，避免长推理复核把小鹿动作冻住数分钟；
  // CLI 与测试默认同步执行以保持确定性。
  const needThinkingReview = Boolean(!options.skipReflection && activeBrain && thinkingEnabled && result.event.tick % settings.thinking.everyTicks === 0);
  const needMotivationReview = Boolean(!options.skipReflection && activeBrain && motivationEnabled && result.event.tick % settings.motivation.everyTicks === 0);
  if (needThinkingReview || needMotivationReview) {
    const reflectSignal = options.backgroundReflection ? options.reflectionSignal : options.signal;
    const reflectTimeoutMs = options.backgroundReflection
      ? Math.min(settings.model.timeoutMs, BACKGROUND_REFLECTION_TIMEOUT_MS)
      : settings.model.timeoutMs;
    const runReflections = async () => {
      if (needThinkingReview) {
        try {
          const metacognition = options.agent?.selfModel?.buildMetacognitiveDigest?.() ?? undefined;
          const review = await reviewThinking(settings.model, {
            experience: experience!,
            thinking: thinkingStore!,
            canCarry,
            maxActive: settings.thinking.maxActive,
            timeoutMs: reflectTimeoutMs,
            signal: reflectSignal,
            ...(calibrationStore && settings.calibration.enabled ? { calibration: calibrationStore } : {}),
            ...(metacognition ? { metacognition } : {}),
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          console.log(`[思考] 第 ${result.event.tick} 步复核：新增 ${review.added.length}，保留 ${review.kept}，放弃 ${review.dropped}，未处理 ${review.skipped}${review.unknownIds.length ? `，未知ID ${review.unknownIds.length}` : ''}`);
          for (const belief of review.added) console.log(`[思考] 新判断：${belief.statement}（置信度 ${belief.confidence}）`);
          thinkingStore!.save(resolve(settings.thinking.path));
          if (calibrationEnabled && review.added.length) {
            calibrationStore!.update(thinkingStore!, experience!, result.event.tick, { placeNames: result.world.places.map(p => p.name) });
            calibrationStore!.save(resolve(settings.calibration.path));
          }
        } catch (error) {
          if (reflectSignal?.aborted) { if (!options.backgroundReflection) throw error; return; }
          console.log(`[思考] 第 ${result.event.tick} 步复核失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
      if (needMotivationReview) {
        try {
          const review = await reviewMotivation(settings.model, {
            canCarry,
            experience: experience!,
            motivation: motivationStore!,
            body: { hunger: result.world.agent.hunger, energy: result.world.agent.energy, food: result.world.agent.food, health: result.world.agent.health ?? 100 },
            visits: placeVisits(result.world),
            exploreCount: experience!.facts().filter(f => f.action === 'explore').length,
            knownPlaces,
            tick: result.event.tick,
            maxActive: settings.motivation.maxActive,
            ...(desireCalibrationEnabled ? { audits: calibrationStore!.desireAudits() } : {}),
            timeoutMs: reflectTimeoutMs,
            signal: reflectSignal,
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          console.log(`[动机] 第 ${result.event.tick} 步复核：新增 ${review.added}，保留 ${review.kept}，调整 ${review.adjusted}，放弃 ${review.dropped}，未处理 ${review.skipped}`);
          for (const desire of motivationStore!.desires('active', knownPlaces, canCarry)) console.log(`[动机] 心愿：${desire.statement}（优先级 ${desire.priority}，进度 ${desire.progress}%）`);
          motivationStore!.save(resolve(settings.motivation.path));
        } catch (error) {
          if (reflectSignal?.aborted) { if (!options.backgroundReflection) throw error; return; }
          console.log(`[动机] 第 ${result.event.tick} 步复核失败：${error instanceof Error ? error.message : String(error)}`);
        }
      }
    };
    if (options.deferReflection) {
      options.deferReflection(runReflections);
    } else if (options.backgroundReflection) {
      const bg = runReflections();
      if (options.onBackgroundTask) options.onBackgroundTask(bg);
      else void bg;
    } else {
      await runReflections();
    }
  }
  return result;
}
