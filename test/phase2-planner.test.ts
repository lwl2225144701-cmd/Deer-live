import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { applyVisitorAction, choices, ensureWorldClock, initialWorld, type World } from '../src/world/world.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { tick } from '../src/app/runtime.ts';
import { ModelBrain, type Brain, type BrainExtras } from '../src/agent/brain.ts';
import { DefaultSylvaAgent } from '../src/agent/sylva-agent.ts';
import { WorldController } from '../src/web/controller.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../src/world-model/tree-model.ts';
import { ShadowWorldModelAdapter } from '../src/world-model/shadow-adapter.ts';
import { ModelBasedPlanner } from '../src/world-model/planner.ts';
import type { LearnedWorldModel, TransitionStateFeatures, WorldModelPrediction } from '../src/world-model/types.ts';

function makeDeterministicMockWorldModel(overrides: {
  uncertainty?: number;
  oodScore?: number;
} = {}): LearnedWorldModel {
  const baseUnc = overrides.uncertainty ?? 0.10;
  const baseOod = overrides.oodScore ?? 0.08;
  return {
    kind: 'mock-physics-wm',
    version: '1.0',
    predict(s: TransitionStateFeatures): WorldModelPrediction {
      const destHazardous = s.knownHazardAtDest
        || s.destTerrainClass === 'wetland_bog'
        || s.destTerrainClass === 'thorn_bramble'
        || s.destTerrainClass === 'pit_ground';
      const stayHazard = !s.isLocomotion && (s.knownHazardAtOrigin || s.originTerrainClass === 'wetland_bog');
      const hazardProb = (destHazardous || stayHazard) ? 0.78 : 0.02;

      let hungerDelta = 3;
      let energyDelta = -1;
      let healthDelta = 0;
      let curiosityDelta = 1;
      let foodFoundProb = 0.05;
      let exhaustionProb = 0.02;

      if (s.actionType === 'rest') {
        hungerDelta = 2;
        energyDelta = s.onCottage ? 24 : 18;
      } else if (s.actionType === 'eat') {
        hungerDelta = s.seenFoodAtOrigin ? -20 : 2;
        energyDelta = 2;
      } else if (s.actionType === 'explore') {
        hungerDelta = 3;
        energyDelta = -2;
        curiosityDelta = -25;
        foodFoundProb = s.seenEmptyAtOriginRecently ? 0.02 : (s.originTerrainClass === 'forage_patch' ? 0.75 : 0.15);
      } else if (s.actionType === 'move') {
        hungerDelta = 3;
        energyDelta = -1;
        curiosityDelta = s.isNewTile ? -15 : 2;
      }

      if (s.energyZero && s.actionType !== 'rest' && s.actionType !== 'eat') {
        exhaustionProb = 0.92;
        healthDelta -= 4;
        hungerDelta += 3;
      }
      if (hazardProb > 0.5) {
        energyDelta -= 9;
        hungerDelta += 4;
        healthDelta -= 4;
      }

      return {
        expected: {
          hungerDelta,
          energyDelta,
          healthDelta,
          curiosityDelta,
          hazardProb,
          foodFoundProb,
          exhaustionProb,
        },
        confidence: Math.max(0, 1 - baseUnc),
        uncertainty: baseUnc,
        oodScore: baseOod,
        horizon: 1,
        evidenceIds: ['mock'],
      };
    },
  };
}

test('Phase 2 Planner 低风险场景 2 步 rollout：主动绕开陌生泥沼、奔向可见野果并在低精力时安全休息', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const, visionRadius: 3 };
  const model = makeDeterministicMockWorldModel();
  const planner = new ModelBasedPlanner({ model, life, horizon: 2 });

  // 1) 饥饿场景：东边是陌生泥沼（从未踩过！），西边是可见野莓丛 -> 2 步规划必须选西边靠近野莓并淘汰泥沼
  const worldHungry = initialWorld({
    width: 9,
    height: 7,
    places: [
      { x: 3, y: 3, name: '林间浆果丛', food: 2, capacity: 2, foodKind: 'summer_berry' },
      { x: 5, y: 3, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 10, hunger: 4, health: 4 } },
    ],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 72, energy: 65, curiosity: 50, food: 0, health: 90 },
  });
  const snapBefore = structuredClone(worldHungry);
  const planHungry = planner.plan({ world: worldHungry, memories: [] });
  assert.deepEqual(worldHungry, snapBefore, 'Planner 绝不能修改权威 World 状态');
  assert.equal(planHungry.active, true);
  assert.equal(planHungry.fallbackToBaseline, false);
  assert.equal(planHungry.recommendedChoice, 'west', '饥饿且西边 1 步有可见野果、东边是泥沼时应选 west');
  const eastCand = planHungry.candidates.find(c => c.choice === 'east');
  assert.equal(eastCand?.disqualified, true, '高预测危害概率的泥沼方向应被标记淘汰');
  const westCand = planHungry.candidates.find(c => c.choice === 'west');
  assert.equal(westCand?.step2BestChoice, 'eat', '2 步 rollout 应前瞻到踏上浆果丛后下一步可直接 eat');

  // 2) 低精力且脚下安全场景 -> 应优先选 rest 恢复精力
  const worldTired = initialWorld({
    width: 9,
    height: 7,
    places: [{ x: 4, y: 3, name: '林间小屋', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 35, energy: 8, curiosity: 50, food: 0, health: 80 },
  });
  const planTired = planner.plan({ world: worldTired, memories: [] });
  assert.equal(planTired.active, true);
  assert.equal(planTired.recommendedChoice, 'rest', '低精力且身处安全小屋时应选 rest');

  // 3) 站在已知险地上且低精力 -> 不能留在险地 rest，必须先迈出险地脱困
  const worldOnHazard = initialWorld({
    width: 9,
    height: 7,
    places: [{ x: 4, y: 3, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 10, hunger: 4, health: 4 } }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 40, energy: 15, curiosity: 50, food: 0, health: 75 },
  });
  const damage = new Map([['4,3', { energyLoss: 10, extraHunger: 4, healthLoss: 4, tick: 1 }]]);
  const planEscape = planner.plan({ world: worldOnHazard, memories: [], damage });
  assert.equal(planEscape.active, true);
  assert.notEqual(planEscape.recommendedChoice, 'rest', '站在已知险地上时绝不能推荐原地 rest');
  assert.ok(['east', 'west', 'north', 'south'].includes(planEscape.recommendedChoice ?? ''), '应推荐向安全相邻格迈出脱困');
});

test('Phase 2 安全门控与不确定性门控：高危捕食者、访客互动、危重残血及高不确定性 OOD 自动静默回退原逻辑', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 as const, visionRadius: 3 };

  // 1) 高不确定性 / OOD -> 门控回退
  const highUncPlanner = new ModelBasedPlanner({
    model: makeDeterministicMockWorldModel({ uncertainty: 0.62, oodScore: 0.70 }),
    life,
  });
  const calmWorld = initialWorld({
    width: 9,
    height: 7,
    places: [{ x: 4, y: 3, name: '草地', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 50, energy: 60, curiosity: 50, food: 0, health: 90 },
  });
  const uncPlan = highUncPlanner.plan({ world: calmWorld, memories: [] });
  assert.equal(uncPlan.active, false);
  assert.equal(uncPlan.fallbackToBaseline, true);
  assert.equal(uncPlan.gateReason, 'high_mean_uncertainty');

  // 2) 高危捕食者场景 -> 低风险白名单自动退回
  const lowUncPlanner = new ModelBasedPlanner({
    model: makeDeterministicMockWorldModel({ uncertainty: 0.10, oodScore: 0.08 }),
    life,
  });
  const predatorWorld: World = {
    ...structuredClone(calmWorld),
    predators: [{ x: 5, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70, steppedAtTick: 0 }],
  };
  const predPlan = lowUncPlanner.plan({ world: predatorWorld, memories: [] });
  assert.equal(predPlan.active, false);
  assert.equal(predPlan.fallbackToBaseline, true);
  assert.equal(predPlan.gateReason, 'high_risk_wildlife');

  // 3) 访客在场 -> 自动退回原访客互动链路
  const visitorWorld = applyVisitorAction(calmWorld, { type: 'quiet', x: 5, y: 3 });
  const visPlan = lowUncPlanner.plan({ world: visitorWorld, memories: [] });
  assert.equal(visPlan.active, false);
  assert.equal(visPlan.fallbackToBaseline, true);
  assert.equal(visPlan.gateReason, 'visitor_interaction');

  // 4) 危重残血 -> 自动退回
  const critWorld = initialWorld({
    width: 9,
    height: 7,
    places: [{ x: 4, y: 3, name: '草地', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 50, energy: 60, curiosity: 50, food: 0, health: 15 },
  });
  const critPlan = lowUncPlanner.plan({ world: critWorld, memories: [] });
  assert.equal(critPlan.active, false);
  assert.equal(critPlan.gateReason, 'critical_health');
});

test('Phase 2 SylvaAgent + ModelBrain 协议整洁度：仅低风险可信时注入 worldModelPlan，高不确定性/高风险下请求与基线逐字节一致', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 1;
  settings.life.visionRadius = 3;
  settings.forage.separateGoal = false;

  const capturedBodies: Array<{ system: string; user: Record<string, unknown> }> = [];
  const fakeFetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
    capturedBodies.push({
      system: body.messages[0]!.content,
      user: JSON.parse(body.messages[1]!.content) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ done: true, message: { content: JSON.stringify({ choice: 'rest' }) }, done_reason: 'stop' }), { status: 200 });
  };

  const makeBrain = () => new ModelBrain({
    model: 'qwen2.5:7b',
    baseUrl: 'http://127.0.0.1:11434',
    fetcher: fakeFetcher,
    life: settings.life,
    character: settings.character,
    separateForageGoal: false,
  });

  const world = initialWorld({
    width: 9,
    height: 7,
    places: [
      { x: 3, y: 3, name: '林间浆果丛', food: 2, capacity: 2 },
      { x: 5, y: 3, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 10, hunger: 3, health: 3 } },
    ],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 68, energy: 60, curiosity: 50, food: 0, health: 90 },
  });

  const agentBase = new DefaultSylvaAgent({ id: 'sylva:base', settings, brain: makeBrain() });
  const agentLowUnc = new DefaultSylvaAgent({
    id: 'sylva:planned',
    settings,
    brain: makeBrain(),
    planner: new ModelBasedPlanner({ model: makeDeterministicMockWorldModel({ uncertainty: 0.12 }), life: settings.life }),
  });
  const agentHighUnc = new DefaultSylvaAgent({
    id: 'sylva:gated',
    settings,
    brain: makeBrain(),
    planner: new ModelBasedPlanner({ model: makeDeterministicMockWorldModel({ uncertainty: 0.65 }), life: settings.life }),
  });

  await agentBase.decide({ world, memories: [] });
  await agentLowUnc.decide({ world, memories: [] });
  await agentHighUnc.decide({ world, memories: [] });

  assert.equal(capturedBodies.length, 3);
  // 1) System prompt 100% 字节一致（不破坏前缀缓存）
  assert.equal(capturedBodies[0]!.system, capturedBodies[1]!.system);
  assert.equal(capturedBodies[0]!.system, capturedBodies[2]!.system);
  // 2) 低风险低不确定性时注入了简洁的 worldModelPlan
  assert.equal('worldModelPlan' in capturedBodies[0]!.user, false);
  assert.equal('worldModelPlan' in capturedBodies[1]!.user, true);
  const injected = capturedBodies[1]!.user.worldModelPlan as { recommended: string; avoidOptions?: Array<{ choice: string }> };
  assert.equal(injected.recommended, 'west');
  assert.ok(injected.avoidOptions?.some(o => o.choice === 'east'));
  // 3) 高不确定性门控退回时，user JSON 与纯基线逐字节完全一致！
  assert.deepEqual(capturedBodies[2]!.user, capturedBodies[0]!.user);
});

test('Phase 2 架构收口：WorldController 持有并透传 SylvaAgent，snapshot 含 sylva 视图，restart 原子重置代理状态', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 0;
  settings.thinking.enabled = false;
  settings.motivation.enabled = false;
  settings.calibration.enabled = false;

  const model = makeDeterministicMockWorldModel();
  const shadow = new ShadowWorldModelAdapter(model);
  const planner = new ModelBasedPlanner({ model, shadowAdapter: shadow, life: settings.life });

  let seenExtras: BrainExtras | undefined;
  const mockBrain: Brain = {
    model: 'mock-controller-brain',
    async decide(world, _m, _s, _e, _l, _h, _b, _d, _f, _dmg, _v, extras) {
      seenExtras = extras;
      const legal = choices(world, settings.life);
      const pick = legal.find(c => c.id === 'rest') ?? legal[0]!;
      return { action: pick.action, choice: pick.id, reason: '测试休息', model: 'mock-controller-brain', latencyMs: 1 };
    },
  };

  const store = new Store(':memory:', { saveId: 'controller-sylva-test' });
  const seed = ensureWorldClock(initialWorld(settings.initialWorld), settings.clock, { syncEnvironment: true });
  store.initialize(seed);
  const experience = new ExperienceStore();
  const agent = new DefaultSylvaAgent({
    id: 'sylva:controller-test',
    settings,
    brain: mockBrain,
    experience,
    worldModel: shadow,
    planner,
  });

  const controller = new WorldController(store, settings, mockBrain, experience, undefined, undefined, undefined, undefined, undefined, {
    agent,
    worldClockIntervalMs: 0,
    onlineRsi: false,
  });

  try {
    await controller.step();
    assert.ok(seenExtras?.worldModelPlan, 'WorldController 单步执行必须穿过 SylvaAgent 并注入低风险规划建议');
    const snap1 = controller.snapshot();
    assert.equal(snap1.sylva.archetype, 'SylvaAgent');
    assert.equal(snap1.sylva.adaptationView.transitionsObserved, 1);
    assert.equal((snap1.sylva.worldModelView as { observations: number } | null)?.observations, 1);
    assert.equal((snap1.sylva.plannerView as { totalCalls: number } | null)?.totalCalls, 1);

    // 重开新的一生必须同步重置 SylvaAgent 瞬态观测与规划统计，杜绝跨局状态污染
    const snapAfterRestart = await controller.restart();
    assert.equal(snapAfterRestart.world.tick, 0);
    assert.equal(snapAfterRestart.sylva.adaptationView.transitionsObserved, 0);
    assert.equal((snapAfterRestart.sylva.worldModelView as { observations: number } | null)?.observations, 0);
    assert.equal((snapAfterRestart.sylva.plannerView as { totalCalls: number } | null)?.totalCalls, 0);
  } finally {
    await controller.close();
    store.close();
  }
});

test('Phase 2 真实序列化世界模型（ensemble-tree-v1.json）端到端挂载 SylvaAgent：零非法动作、可复现且安全有效', async () => {
  const modelPath = resolve('data/world-model/ensemble-tree-v1.json');
  if (!existsSync(modelPath)) return;
  const loaded = EnsembleTreeWorldModel.fromJSON(
    JSON.parse(readFileSync(modelPath, 'utf8')) as SerializedEnsembleTreeModel,
  );
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 0;
  settings.life.visionRadius = 3;

  const runEpisode = async () => {
    const store = new Store(':memory:', { saveId: 'phase2-real-wm' });
    const seed = ensureWorldClock(
      initialWorld({
        width: 9,
        height: 7,
        places: [
          { x: 2, y: 3, name: '林间浆果丛', food: 3, capacity: 3, foodKind: 'summer_berry' },
          { x: 4, y: 3, name: '林间小屋', food: 0, capacity: 0 },
          { x: 5, y: 3, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 10, hunger: 4, health: 4 } },
          { x: 4, y: 2, name: '棘刺灌丛', food: 0, capacity: 0, hazard: { energy: 6, hunger: 2, health: 4 } },
        ],
        agent: { name: '小鹿', x: 4, y: 3, hunger: 68, energy: 55, curiosity: 50, food: 0, health: 90 },
      }),
      settings.clock,
      { syncEnvironment: true },
    );
    store.initialize(seed);
    const experience = new ExperienceStore();
    const shadow = new ShadowWorldModelAdapter(loaded);
    const planner = new ModelBasedPlanner({
      model: loaded,
      shadowAdapter: shadow,
      life: settings.life,
      clock: settings.clock,
      mode: 'direct',
      horizon: 2,
    });
    const agent = new DefaultSylvaAgent({
      id: 'sylva:real-wm',
      settings,
      experience,
      worldModel: shadow,
      planner,
    });

    let meals = 0;
    let hazards = 0;
    const actions: string[] = [];
    for (let i = 0; i < 10; i++) {
      const res = await tick(store, { agent, settings, experience, skipReflection: true });
      actions.push(res.event.action.type);
      if (res.event.effects?.meal) meals += 1;
      if (res.event.effects?.hazard) hazards += 1;
      if (res.world.dead) break;
    }
    const snap = agent.snapshot();
    store.close();
    return { meals, hazards, actions, snap };
  };

  const r1 = await runEpisode();
  const r2 = await runEpisode();
  assert.deepEqual(r1.actions, r2.actions, '真实世界模型 + Planner 必须 100% 确定性可复现');
  assert.equal(r1.hazards, 0, `面对泥沼与棘刺夹击，世界模型规划应做到 0 次踩险，实得 ${r1.hazards}`);
  assert.ok(r1.meals >= 1, `饥饿时应规划走到浆果丛并完成进食，实得进食 ${r1.meals} 次`);
  assert.ok((r1.snap.plannerView as { activeCalls: number }).activeCalls > 0);
});
