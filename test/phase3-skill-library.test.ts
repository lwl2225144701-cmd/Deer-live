import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { ensureWorldClock, initialWorld } from '../src/world/world.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import { tick } from '../src/app/runtime.ts';
import { ModelBrain } from '../src/agent/brain.ts';
import { DefaultSylvaAgent } from '../src/agent/sylva-agent.ts';
import { assertCoordinateIndependent } from '../src/skills/evaluator.ts';
import { buildInitialSkillCatalog, distillSkillsFromMetaBeliefs } from '../src/skills/catalog.ts';
import { buildSkillTrainingScenarios, validateSkillOnReplay } from '../src/skills/validator.ts';
import { SkillLibrary } from '../src/skills/library.ts';
import type { SkillCard } from '../src/skills/types.ts';

test('Phase 3 静态坐标无关性检查：首批 6 张技能全部零硬编码坐标，含坐标技能被强制拦截', () => {
  const catalog = buildInitialSkillCatalog({ initialStatus: 'candidate' });
  assert.equal(catalog.length, 6);
  for (const s of catalog) {
    assert.equal(assertCoordinateIndependent(s).ok, true, `技能 ${s.id} 不得依赖具体地图坐标`);
  }

  const badCoordSkill = {
    ...structuredClone(catalog[0]!),
    id: 'bad_hardcoded_coord',
    policy: { kind: 'always_action', actionType: 'rest', x: 5, y: 3 } as unknown as SkillCard['policy'],
  };
  assert.equal(assertCoordinateIndependent(badCoordSkill).ok, false);

  const lib = new SkillLibrary();
  assert.throws(() => lib.register(badCoordSkill), /硬编码地图坐标/);
});

test('Phase 3 Mind-RSI 法典提炼与世界引擎回放验证：合法技能达标晋升，故障候选技能被准确拦截退役', () => {
  // 1) 从真实 best-mind.json 提炼候选可执行技能
  const metaPath = resolve('data/mind-rsi/best-mind.json');
  if (existsSync(metaPath)) {
    const meta = MetaBeliefStore.load(metaPath);
    const distilled = distillSkillsFromMetaBeliefs(meta.beliefs('active'));
    assert.ok(distilled.length >= 3, '应从真实 Mind-RSI 法典提炼出至少 3 张候选技能');
    const ids = new Set(distilled.map(s => s.id));
    assert.ok(ids.has('avoid_recent_predator'));
    assert.ok(ids.has('leave_known_hazard'));
    assert.ok(ids.has('return_to_safe_before_night'));
    assert.ok(distilled.every(s => Boolean(s.sourceMetaBeliefId)));
  }

  // 2) 世界引擎回放验证首批 6 张技能 + 1 张蓄意故障技能
  const scenarios = buildSkillTrainingScenarios(DEFAULT_SETTINGS);
  assert.ok(scenarios.length >= 16);

  const catalog = buildInitialSkillCatalog({ initialStatus: 'candidate' });
  const faultyCandidate: SkillCard = {
    ...structuredClone(catalog.find(s => s.id === 'leave_known_hazard')!),
    id: 'faulty_rest_on_hazard',
    name: '故障技能：险地原地休息',
    policy: { kind: 'always_action', actionType: 'rest' },
  };
  const scenariosWithFaulty = scenarios.map(s => (
    s.targetSkillIds.includes('leave_known_hazard')
      ? { ...s, targetSkillIds: [...s.targetSkillIds, 'faulty_rest_on_hazard'] }
      : s
  ));

  const lib = new SkillLibrary({ skills: [...catalog, faultyCandidate], mode: 'direct' });
  const results = [...catalog, faultyCandidate].map(skill =>
    validateSkillOnReplay(skill, scenariosWithFaulty, { minSuccessRate: 0.80, minAttempts: 1 }),
  );

  for (const r of results) {
    if (r.skillId === 'faulty_rest_on_hazard') {
      assert.equal(r.passed, false, '故障候选技能必须被回放验证器拦截');
      assert.equal(r.successRate, 0);
      assert.ok(r.hazardHits > 0);
    } else {
      assert.equal(r.passed, true, `首批合法技能 ${r.skillId} 应通过回放验证，失败原因：${r.failureReasons.join('；')}`);
      assert.equal(r.illegalActions, 0);
      assert.ok(r.successRate >= 0.80, `技能 ${r.skillId} 回放成功率应 >= 80%，实得 ${r.successRate}`);
    }
  }

  const applied = lib.applyValidationResults(results, 100);
  assert.equal(applied.validated.length, 6);
  assert.deepEqual(applied.rejected, ['faulty_rest_on_hazard']);
  assert.equal(lib.get('faulty_rest_on_hazard')?.status, 'retired');

  const promoted = lib.promoteValidated('首批 6 技能通过回放门禁');
  assert.equal(promoted.promotedIds.length, 6);
  assert.equal(lib.activeCount(), 6);
  assert.equal(lib.currentVersion(), 2);
});

test('Phase 3 在线漂移检测、自动退役、版本化持久化与一键原子回滚', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase3-retire-'));
  try {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.life.maxCarryFood = 0;
    settings.life.predators = 0;
    settings.life.visionRadius = 3;
    settings.memory.experience.path = join(dir, 'experience.json');

    // 1) 先建立包含有效技能的 v2 稳定版
    const goodHazardSkill = buildInitialSkillCatalog({ initialStatus: 'validated' })
      .find(s => s.id === 'leave_known_hazard')!;
    const lib = new SkillLibrary({
      skills: [goodHazardSkill],
      life: settings.life,
      mode: 'direct',
      maxConsecutiveFailures: 2,
    });
    lib.promoteValidated('晋升健康基线 v2');
    assert.equal(lib.currentVersion(), 2);
    assert.equal(lib.get('leave_known_hazard')?.status, 'active');

    // 2) 注入一个在线漂移/故障的 active 技能到 v3：在已知险地原地 rest（必然触发 hazard 并违背 moved_position & no_hazard_triggered）
    const driftingSkill: SkillCard = {
      ...structuredClone(goodHazardSkill),
      id: 'drifting_hazard_rest',
      name: '漂移故障技能',
      priority: 120,
      policy: { kind: 'always_action', actionType: 'rest' },
      status: 'validated',
    };
    lib.register(driftingSkill);
    lib.promoteValidated('引入漂移技能 v3');
    assert.equal(lib.currentVersion(), 3);
    assert.equal(lib.activeCount(), 2);

    const store = new Store(':memory:', { saveId: 'phase3-drift-test' });
    const seed = ensureWorldClock(
      initialWorld({
        width: 8,
        height: 6,
        places: [
          { x: 3, y: 3, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 8, hunger: 3, health: 3 } },
        ],
        agent: { name: '小鹿', x: 3, y: 3, hunger: 45, energy: 70, curiosity: 40, food: 0, health: 90 },
      }),
      settings.clock,
      { syncEnvironment: true },
    );
    store.initialize(seed);
    const experience = new ExperienceStore();

    // 第 1 步先在 (3,3) 休息踩险，让 store.knownHazardObservations 记录 (3,3)
    const firstBrain = {
      model: 'seed-rest',
      async decide() {
        return { action: { type: 'rest' as const }, choice: 'rest', reason: '亲历险地', model: 'seed-rest', latencyMs: 0 };
      },
    };
    const firstStepAgent = new DefaultSylvaAgent({ id: 'sylva:seed', settings, brain: firstBrain, experience });
    await tick(store, { agent: firstStepAgent, settings, experience, skipReflection: true });

    // 现在挂上带漂移技能的 SylvaAgent，连跑 3 步：
    // 前 2 步漂移技能触发并在权威世界引擎里连败 2 次 -> 自动退役；
    // 第 3 步健康技能 leave_known_hazard 接管，立刻安全迈出泥沼！
    const agent = new DefaultSylvaAgent({
      id: 'sylva:phase3-drift',
      settings,
      experience,
      skillLibrary: lib,
    });

    await tick(store, { agent, settings, experience, skipReflection: true });
    assert.equal(lib.get('drifting_hazard_rest')?.stats.failures, 1);
    assert.equal(lib.get('drifting_hazard_rest')?.status, 'active');

    await tick(store, { agent, settings, experience, skipReflection: true });
    assert.equal(lib.get('drifting_hazard_rest')?.status, 'retired', '连续失败 2 次后漂移技能必须被自动退役');
    assert.match(lib.get('drifting_hazard_rest')?.retiredReason ?? '', /连续失败/);

    const escaped = await tick(store, { agent, settings, experience, skipReflection: true });
    assert.ok(escaped.world.agent.x !== 3 || escaped.world.agent.y !== 3, '漂移技能退役后健康技能应立即接管并脱离泥沼');
    assert.equal(Boolean(escaped.event.effects?.hazard), false);
    assert.equal(lib.get('leave_known_hazard')?.stats.successes, 1);

    // 3) 持久化序列化往返与原子回滚至 v2
    const savePath = join(dir, 'skills.json');
    lib.save(savePath);
    const reloaded = SkillLibrary.load(savePath, { life: settings.life, mode: 'direct' });
    assert.equal(reloaded.currentVersion(), lib.currentVersion());
    assert.equal(reloaded.get('drifting_hazard_rest')?.status, 'retired');

    const rb = reloaded.rollback(2);
    assert.equal(rb.rolledBack, true);
    assert.equal(rb.restoredVersion, 2);
    assert.equal(reloaded.get('drifting_hazard_rest'), undefined, '回滚到 v2 后漂移技能应被彻底移除');
    assert.equal(reloaded.get('leave_known_hazard')?.status, 'active');

    store.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 3 SylvaAgent 协同协议：advisory 模式注入 activeSkill 且 system 前缀稳定；hybrid 模式遇险直执零 LLM 调用', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 1;
  settings.life.visionRadius = 3;
  settings.forage.separateGoal = false;

  const captured: Array<{ system: string; user: Record<string, unknown> }> = [];
  const fakeFetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
    captured.push({
      system: body.messages[0]!.content,
      user: JSON.parse(body.messages[1]!.content) as Record<string, unknown>,
    });
    return new Response(JSON.stringify({ done: true, message: { content: JSON.stringify({ choice: 'eat' }) }, done_reason: 'stop' }), { status: 200 });
  };
  const makeBrain = () => new ModelBrain({
    model: 'qwen2.5:7b',
    baseUrl: 'http://127.0.0.1:11434',
    fetcher: fakeFetcher,
    life: settings.life,
    character: settings.character,
    separateForageGoal: false,
  });

  const activeCatalog = buildInitialSkillCatalog({ initialStatus: 'active' });
  const forageWorld = initialWorld({
    width: 9,
    height: 7,
    places: [{ x: 4, y: 3, name: '林间浆果丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 70, energy: 65, curiosity: 40, food: 0, health: 90 },
  });

  const baseAgent = new DefaultSylvaAgent({ id: 'sylva:base', settings, brain: makeBrain() });
  const advisoryAgent = new DefaultSylvaAgent({
    id: 'sylva:adv',
    settings,
    brain: makeBrain(),
    skillLibrary: new SkillLibrary({ skills: activeCatalog, life: settings.life, mode: 'advisory' }),
  });

  await baseAgent.decide({ world: forageWorld, memories: [] });
  await advisoryAgent.decide({ world: forageWorld, memories: [] });

  assert.equal(captured.length, 2);
  assert.equal(captured[0]!.system, captured[1]!.system, '挂载 SkillLibrary 不得改动 system 前缀');
  assert.equal('activeSkill' in captured[0]!.user, false);
  assert.equal('activeSkill' in captured[1]!.user, true);
  assert.equal((captured[1]!.user.activeSkill as { skillId: string }).skillId, 'forage_visible_food');

  // Hybrid 模式：遇到近距山猫时，已验证的 avoid_recent_predator 技能直接零延迟执行，无需额外 LLM 推理
  let llmCalledOnAmbush = false;
  const ambushAgent = new DefaultSylvaAgent({
    id: 'sylva:hybrid',
    settings,
    brain: {
      model: 'mock-llm',
      async decide() {
        llmCalledOnAmbush = true;
        return { action: { type: 'rest' }, choice: 'rest', reason: 'mock', model: 'mock-llm', latencyMs: 1 };
      },
    },
    skillLibrary: new SkillLibrary({ skills: activeCatalog, life: settings.life, mode: 'hybrid' }),
  });

  const ambushWorld = {
    ...initialWorld({
      width: 11,
      height: 9,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 5, y: 4, hunger: 45, energy: 50, curiosity: 40, food: 0, health: 70 },
    }),
    predators: [{ x: 6, y: 4, mode: 'stalk' as const, waypoint: 0, cooldown: 0, stamina: 100, hunger: 75, steppedAtTick: 0 }],
  };

  const decision = await ambushAgent.decide({ world: ambushWorld, memories: [] });
  assert.equal(llmCalledOnAmbush, false, 'hybrid 模式下近身紧急避险技能应零延迟直接执行');
  assert.equal(decision.action.type, 'sprint', '精力充足遇近身山猫应直接疾奔拉开距离');
  assert.match(decision.model, /^skill:avoid_recent_predator@v1$/);

  // Hybrid 模式：远处气味预警（非近身紧急威胁）不强制抢占控制权，而是转 advisory 交由大脑综合饥饿与局势自主权衡
  let llmCalledOnEarlyScent = false;
  let earlyScentSkillSuggested: string | undefined;
  const earlyScentAgent = new DefaultSylvaAgent({
    id: 'sylva:hybrid-scent',
    settings,
    brain: {
      model: 'mock-llm',
      async decide(_w, _m, _s, _e, _l, _h, _b, _d, _f, _dmg, _v, extras) {
        llmCalledOnEarlyScent = true;
        earlyScentSkillSuggested = extras?.skillSuggestion?.skillId;
        return { action: { type: 'move', dx: -1, dy: 0 }, choice: 'west', reason: '权衡避味', model: 'mock-llm', latencyMs: 1 };
      },
    },
    skillLibrary: new SkillLibrary({ skills: activeCatalog, life: settings.life, mode: 'hybrid' }),
  });
  const earlyScentWorld = {
    ...initialWorld({
      width: 15,
      height: 9,
      places: [{ x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 5, y: 4, hunger: 72, energy: 50, curiosity: 40, food: 0, health: 70 },
    }),
    environment: { daylight: 'day' as const, weather: 'clear' as const, season: 'spring' as const, wind: 'east' as const, cottageLampOn: false, manualOverride: true },
    predators: [{ x: 10, y: 4, mode: 'patrol' as const, waypoint: 0, cooldown: 0, stamina: 100, hunger: 75, steppedAtTick: 0 }],
  };
  await earlyScentAgent.decide({ world: earlyScentWorld, memories: [] });
  assert.equal(llmCalledOnEarlyScent, true, 'hybrid 模式下远处气味预警不应粗暴劫持 LLM 控制权');
  assert.equal(earlyScentSkillSuggested, 'avoid_recent_predator', '远处预警应以 advisory activeSkill 形式提供给大脑参考');
});
