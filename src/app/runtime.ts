import { advance, decide, keepsakesOf, knownPlaceNames, perceive, visibleVisitorOffers, visitorFoodAt, visitorLandmarksOf, visitorOffersOf, type Cognition, type World } from '../world/world.ts';
import { isVisitorUnfamiliar } from '../experience/visitor.ts';
import { Store } from '../storage/store.ts';
import type { Brain } from '../agent/brain.ts';
import { updateGoal, goalCandidates } from '../agent/learning.ts';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import { eventFactInput, retrieveHints, candidateActionIds } from '../experience/facts.ts';
import { forageOptions } from '../experience/forage.ts';
import { createExperienceFact, type ExperienceStore } from '../experience/store.ts';
import { reviewThinking } from '../thinking/generate.ts';
import type { ThinkingStore } from '../thinking/store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import { auditDesires } from '../calibration/desire-audit.ts';
import { reviewMotivation } from '../motivation/generate.ts';
import type { MotivationStore } from '../motivation/store.ts';
import { resolve } from 'node:path';

// 心愿的 visit 度量按地点名对账：把世界到访计数转成 { 地点名: 次数 }
function placeVisits(world: World): Record<string, number> {
  const visits = new Map<string, number>();
  for (const place of world.places) {
    visits.set(place.name, (visits.get(place.name) ?? 0) + (world.visits[`${place.x},${place.y}`] ?? 0));
  }
  return Object.fromEntries(visits);
}

export async function tick(store: Store, options: { brain?: Brain; strict?: boolean; signal?: AbortSignal; settings?: Settings; experience?: ExperienceStore; thinking?: ThinkingStore; calibration?: CalibrationStore; motivation?: MotivationStore; fetcher?: typeof fetch; backgroundReflection?: boolean; skipReflection?: boolean; reflectionSignal?: AbortSignal; onBackgroundTask?: (task: Promise<void>) => void; deferReflection?: (runner: () => Promise<void>) => void } = {}) {
  const world = store.load();
  if (!world) throw new Error('请先初始化世界');
  const settings = options.settings || DEFAULT_SETTINGS;
  if (settings.life.maxCarryFood === 0) world.agent.food = 0;
  const experience = settings.memory.experience.enabled ? options.experience : undefined;
  const experiencePath = resolve(settings.memory.experience.path);
  // 先补齐已提交行动的经验，让重启后的第一步也能用到它。
  if (experience) store.flushPendingExperience(experiencePath, pending => experience.persistPending(experiencePath, pending));
  const memories = options.brain ? store.recall(world, settings.memory.maxRecall, settings.life.hungryAt) : [];
  const experiences = options.brain ? store.experiences(settings.memory.maxExperiences) : [];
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
  const thinkingEnabled = Boolean(experienceEnabled && options.thinking && settings.thinking.enabled);
  const calibrationEnabled = Boolean(thinkingEnabled && options.calibration && settings.calibration.enabled);
  const canCarry = settings.life.maxCarryFood > 0;
  const motivationEnabled = Boolean(experienceEnabled && options.motivation && settings.motivation.enabled);
  const desireCalibrationEnabled = Boolean(motivationEnabled && options.calibration && settings.calibration.enabled);
  const desires = motivationEnabled && options.brain
    ? options.motivation!.selfDesires(settings.motivation.maxInPrompt, knownPlaceNames(world, settings.life), canCarry)
    : [];
  const beliefs = thinkingEnabled && options.brain
    ? options.thinking!.selfBeliefs(settings.thinking.maxBeliefsInPrompt).map(b => b.statement)
    : [];
  const hints = experienceEnabled && options.brain
    ? retrieveHints(options.experience!, world, candidateActionIds(world, settings.life), settings.memory.experience, settings.life)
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
  if (options.brain) {
    const started = performance.now();
    try {
      const observedDamage = experienceEnabled
        ? store.visibleHazardObservations(world, settings.life.visionRadius)
        : new Map();
      // 对照实验开关：只屏蔽预热截止 tick 及更早的危害观察，之后的新伤照常进入。
      const maskThrough = settings.forage.maskHazardTicksThrough;
      const damage = maskThrough > 0
        ? new Map([...observedDamage].filter(([, damage]) => damage.tick > maskThrough))
        : observedDamage;
      const forage = experienceEnabled && settings.forage.enabled
        ? forageOptions(world, settings.life, () => damage, settings.forage.maxTargets, visitorSummary?.evidenceText)
        : [];
      const decision = await options.brain.decide(world, memories, options.signal, experiences, learning, hints, beliefs, desires, forage, damage, visitorSummary);
      if (decision.goal && (!goal || decision.goalPurpose === 'forage')) {
        const { x, y } = decision.goal;
        const perceived = perceive(world, settings.life);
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
      // 巡航步没有调用模型：如实记为规则行动（沿模型此前选定的目标），不冒充模型推理。
      cognition = decision.cruise
        ? { source: 'rule', model: decision.model, latencyMs: 0 }
        : { source: 'ollama', model: decision.model, latencyMs: decision.latencyMs,
        offeredMemoryIds: usedForagePrompt ? [] : memories.map(m => m.id),
        offeredExperienceTicks: usedForagePrompt ? [] : experiences.map(e => e.tick),
        ...(experienceEnabled ? { offeredExperienceHints: usedForagePrompt ? [] : hints.map(h => h.action) } : {}),
        ...(thinkingEnabled ? { offeredSelfBeliefs: beliefs.length } : {}), ...(motivationEnabled ? { offeredDesires: desires.length } : {}) };
    } catch (error) {
      if (options.strict || options.signal?.aborted) throw error;
      selected = decide(world, settings.life);
      cognition = { source: 'fallback', model: options.brain.model, latencyMs: Math.round(performance.now() - started), offeredMemoryIds: memories.map(m => m.id), offeredExperienceTicks: experiences.map(e => e.tick), ...(experienceEnabled ? { offeredExperienceHints: hints.map(h => h.action) } : {}), ...(thinkingEnabled ? { offeredSelfBeliefs: beliefs.length } : {}), ...(motivationEnabled ? { offeredDesires: desires.length } : {}), error: error instanceof Error ? error.message : String(error) };
    }
  } else {
    selected = decide(world, settings.life);
    cognition = { source: 'rule' };
  }
  // A failed or aborted inference must never commit a partially selected action.
  options.signal?.throwIfAborted();
  // 合并思考期间独立山猫脉冲写回的实时位置与伤情，防止旧快照覆盖实时追击结果。
  const latest = store.load();
  const baseWorld = latest && latest.tick === world.tick ? latest : world;
  if (baseWorld.dead) {
    throw new Error('小鹿在思考间隙已被山猫击倒');
  }
  const result = advance(baseWorld, selected.action, selected.reason, settings.life, {
    visitorUnfamiliar: hasVisitorContext ? isVisitorUnfamiliar(visitorSummary) : false,
    visitorFamiliar: hasVisitorContext ? visitorSummary?.stage === 'familiar' : false,
    recentlyInjured: store.recentlyInjured(baseWorld.tick),
  });
  if ('visitorIntent' in selected && selected.visitorIntent) {
    result.event.effects = { ...(result.event.effects ?? {}), visitorIntent: selected.visitorIntent };
  }
  result.event.cognition = cognition;
  result.event.learning = { offered: learning, goalBeforeAction: goal, ...updateGoal(goal, result.event) };
  const fact = experience ? createExperienceFact(eventFactInput(baseWorld, result.event, settings.life)) : undefined;
  store.save(result.world, result.event, fact ? { path: experiencePath, fact } : undefined);
  if (experience) {
    try {
      store.flushPendingExperience(experiencePath, pending => experience.persistPending(experiencePath, pending));
    } catch (error) {
      throw new Error(`第 ${result.event.tick} 步已保存，经验待补写：${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }
  const knownPlaces = motivationEnabled ? knownPlaceNames(result.world, settings.life) : undefined;
  // 动机核算：心愿写下之后现实里发生了什么（囤粮、到访、探索），机械计算，不经模型。
  if (motivationEnabled) {
    try {
      options.motivation!.update({
        canCarry,
        tick: result.event.tick,
        body: { hunger: result.world.agent.hunger, energy: result.world.agent.energy, food: result.world.agent.food, health: result.world.agent.health ?? 100 },
        visits: placeVisits(result.world),
        exploreCount: options.experience!.facts().filter(f => f.action === 'explore').length,
        knownPlaces,
      });
      options.motivation!.save(resolve(settings.motivation.path));
    } catch (error) {
      console.log(`[动机] 第 ${result.event.tick} 步核算失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 心愿账本：按当前世界状态重算每条心愿的判定（结构/此刻/节律），零模型调用。
  // 判定会随世界变化翻转——枯竭的地点恢复后，depleted-now 会变回可行。
  if (desireCalibrationEnabled) {
    try {
      const audits = auditDesires(options.motivation!.desires(undefined, undefined, canCarry), {
        tick: result.event.tick,
        observations: store.placeObservations(),
        facts: options.experience!.facts(),
        knownPlaces,
      });
      options.calibration!.setDesireAudits(audits);
      options.calibration!.save(resolve(settings.calibration.path));
    } catch (error) {
      console.log(`[校准] 第 ${result.event.tick} 步心愿账本失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 校准对账：判断写下之后的实际遭遇，机械比对，不经模型。失败不阻塞生存。
  if (calibrationEnabled) {
    try {
      options.calibration!.update(options.thinking!, options.experience!, result.event.tick, { placeNames: result.world.places.map(p => p.name) });
      options.calibration!.save(resolve(settings.calibration.path));
    } catch (error) {
      console.log(`[校准] 第 ${result.event.tick} 步对账失败：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  // 思考与动机复核：实时 2D/Godot 观察模式下允许后台异步运行，避免长推理复核把小鹿动作冻住数分钟；
  // CLI 与测试默认同步执行以保持确定性。
  const needThinkingReview = Boolean(!options.skipReflection && options.brain && thinkingEnabled && result.event.tick % settings.thinking.everyTicks === 0);
  const needMotivationReview = Boolean(!options.skipReflection && options.brain && motivationEnabled && result.event.tick % settings.motivation.everyTicks === 0);
  if (needThinkingReview || needMotivationReview) {
    const reflectSignal = options.backgroundReflection ? options.reflectionSignal : options.signal;
    const runReflections = async () => {
      if (needThinkingReview) {
        try {
          const review = await reviewThinking(settings.model, {
            experience: options.experience!,
            thinking: options.thinking!,
            maxActive: settings.thinking.maxActive,
            signal: reflectSignal,
            ...(options.calibration && settings.calibration.enabled ? { calibration: options.calibration } : {}),
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          console.log(`[思考] 第 ${result.event.tick} 步复核：新增 ${review.added.length}，保留 ${review.kept}，放弃 ${review.dropped}，未处理 ${review.skipped}${review.unknownIds.length ? `，未知ID ${review.unknownIds.length}` : ''}`);
          for (const belief of review.added) console.log(`[思考] 新判断：${belief.statement}（置信度 ${belief.confidence}）`);
          options.thinking!.save(resolve(settings.thinking.path));
          if (calibrationEnabled && review.added.length) {
            options.calibration!.update(options.thinking!, options.experience!, result.event.tick, { placeNames: result.world.places.map(p => p.name) });
            options.calibration!.save(resolve(settings.calibration.path));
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
            experience: options.experience!,
            motivation: options.motivation!,
            body: { hunger: result.world.agent.hunger, energy: result.world.agent.energy, food: result.world.agent.food, health: result.world.agent.health ?? 100 },
            visits: placeVisits(result.world),
            exploreCount: options.experience!.facts().filter(f => f.action === 'explore').length,
            knownPlaces,
            tick: result.event.tick,
            maxActive: settings.motivation.maxActive,
            ...(desireCalibrationEnabled ? { audits: options.calibration!.desireAudits() } : {}),
            signal: reflectSignal,
            ...(options.fetcher ? { fetcher: options.fetcher } : {}),
          });
          console.log(`[动机] 第 ${result.event.tick} 步复核：新增 ${review.added}，保留 ${review.kept}，调整 ${review.adjusted}，放弃 ${review.dropped}，未处理 ${review.skipped}`);
          for (const desire of options.motivation!.desires('active', knownPlaces, canCarry)) console.log(`[动机] 心愿：${desire.statement}（优先级 ${desire.priority}，进度 ${desire.progress}%）`);
          options.motivation!.save(resolve(settings.motivation.path));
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
