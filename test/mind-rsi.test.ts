import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { choices, initialWorld, type World } from '../src/world/world.ts';
import { isUrgentWildlifeThreat } from '../src/world/predators.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import { reviewThinking } from '../src/thinking/generate.ts';
import { CalibrationStore } from '../src/calibration/store.ts';
import { MotivationStore } from '../src/motivation/store.ts';
import { tick } from '../src/app/runtime.ts';
import { WorldController } from '../src/web/controller.ts';
import type { Brain } from '../src/agent/brain.ts';
import { buildEpisodeWorld, buildHoldoutSuite, buildTrialSuite, evaluateSuite, LOCKED_MIND_HOLDOUT_SEEDS, runEpisode } from '../src/mind-rsi/evaluator.ts';
import { decidePromotion, loadRecentRejections, runMindRsiRound } from '../src/mind-rsi/loop.ts';
import { proposeMindPatch } from '../src/mind-rsi/evolver.ts';
import { extractSaveTrace } from '../src/mind-rsi/archive.ts';
import { activeGoalPrompt, destinationPrompt, noGoalPrompt, stagePrompt } from '../src/agent/navigation.ts';
import type { MindSuiteMetrics } from '../src/mind-rsi/types.ts';

test('修通 calibration -> thinking 反馈断线：活跃信念超 6 条时，带 violated/consistent 对账记录的旧信念会进入复核队列', async () => {
  const experience = new ExperienceStore();
  const f0 = experience.record({
    tick: 1,
    action: 'explore',
    situation: { hunger: 40, energy: 60, condition: 'can_move', place: '毒菇洼地' },
    effect: { hungerDelta: 6, energyDelta: -8, foodDelta: 0, conditionAfter: 'can_move', outcome: '毒菇洼地的危险在消耗身体：饥饿+4，精力-6' },
  });
  const thinking = new ThinkingStore();
  thinking.syncFactIds([f0.id]);
  const oldViolated = thinking.add({
    statement: '毒菇洼地值得优先去采集',
    basisFactIds: [f0.id],
    confidence: 0.85,
    claim: { kind: 'prefer', place: '毒菇洼地' },
  });

  // 建立基线后记录一次空手/受伤事实，使 calibration.status 变为 violated
  const calibration = new CalibrationStore();
  calibration.update(thinking, experience, 1, { placeNames: ['毒菇洼地'] });
  experience.record({
    tick: 2,
    action: 'explore',
    situation: { hunger: 45, energy: 50, condition: 'can_move', place: '毒菇洼地' },
    effect: { hungerDelta: 6, energyDelta: -8, foodDelta: 0, conditionAfter: 'can_move', outcome: '探索毒菇洼地，没有找到食物' },
  });
  calibration.update(thinking, experience, 2, { placeNames: ['毒菇洼地'] });
  assert.equal(calibration.summaries()[0].status, 'violated');

  // 再插入 7 条更新的普通信念，把 oldViolated 挤出“最近 6 条”窗口
  for (let i = 0; i < 7; i++) {
    thinking.add({ statement: `近期普通记录-${i}`, basisFactIds: [f0.id], confidence: 0.6 });
  }

  const payloads: Array<{ currentBeliefs: Array<{ id: string; calibration?: { status: string } }> }> = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    payloads.push(JSON.parse(body.messages[1].content));
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ beliefs: [], review: [] }) } }],
    }));
  }) as typeof fetch;
  const model = { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible' as const, baseUrl: 'https://api.example.com', apiKey: 'test' };
  await reviewThinking(model, { experience, thinking, calibration, fetcher, timeoutMs: 5000 });

  const reviewed = payloads[0].currentBeliefs.find(b => b.id === oldViolated.id);
  assert.ok(reviewed, '带 violated 对账状态的旧信念必须被召回进入思考复核');
  assert.equal(reviewed.calibration?.status, 'violated');
});

test('MetaBeliefStore：防坐标记忆、防过时存粮规则、情境触发召回、补丁封顶与持久化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-meta-store-'));
  try {
    const store = new MetaBeliefStore();
    assert.throws(() => store.add({ statement: '不要去 (9, 3) 那个地方', triggers: ['hazard'], confidence: 0.8 }), /不得包含具体地图坐标/);
    assert.throws(() => store.add({ statement: '多囤随身食物到 3 份', triggers: ['hungry'], confidence: 0.8 }, { canCarry: false }), /存粮/);

    const r1 = store.add({ statement: '目击山猫逼近且精力充足时，优先沿开阔直线疾奔拉开距离', triggers: ['wildlife'], confidence: 0.84 }, { generation: 1, canCarry: false });
    const r2 = store.add({ statement: '精力偏低时先寻找安全草地休息，避免精力归零透支', triggers: ['low_energy'], confidence: 0.90 }, { generation: 1, canCarry: false });
    const r3 = store.add({ statement: '体力危急时停止冒险觅食，向庇护所撤退休养', triggers: ['low_health'], confidence: 0.82 }, { generation: 1, canCarry: false });

    // 遇山猫且重伤时，wildlife 与 low_health 法则反超更高静态置信度的 low_energy 法则
    const selected = store.select(2, { canCarry: false, wildlifeActive: true, lowHealth: true, lowEnergy: false });
    assert.deepEqual(selected.map(b => b.statement), [r1.statement, r3.statement]);

    // 平静健康回合严格门控：未命中任何 trigger 时，wildlife / low_health / low_energy 专项法则绝不误注入
    const calmSelected = store.select(3, { canCarry: false, wildlifeActive: false, lowHealth: false, lowEnergy: false });
    assert.deepEqual(calmSelected, [], '无对应情境触发时专项法则不得误注入提示词');

    // 补丁改写、淘汰与 maxActive 封顶
    const res = store.applyPatch({
      reasoning: '收敛法则库',
      add: [
        { statement: '在陌生险地受伤后立即绕开同类地形', triggers: ['hazard'], confidence: 0.88 },
        { statement: '雨雪夜晚尽量靠近暖灯庇护所减少体能流失', triggers: ['weather'], confidence: 0.70 },
      ],
      rewrite: [{ id: r1.id, statement: '山猫贴身蓄势且精力不低于10时果断疾奔2格脱离扑击线', triggers: ['wildlife'], confidence: 0.92 }],
      retire: [r2.id],
    }, { generation: 2, maxActive: 3, canCarry: false });
    assert.equal(res.added, 2);
    assert.equal(res.rewritten, 1);
    assert.equal(res.retired, 2, '显式淘汰 1 条 + 超过 maxActive=3 自动裁剪最低置信度 1 条');
    assert.equal(store.beliefs('active').length, 3);
    assert.equal(store.generation(), 2);

    // 一字未改的空改写与重复新增必须记为 skipped，绝不冒充有效变更浪费整轮评估
    const activeFirst = store.beliefs('active')[0];
    const noopRes = store.applyPatch({
      reasoning: '空改写测试',
      add: [{ statement: activeFirst.statement, triggers: activeFirst.triggers, confidence: activeFirst.confidence }],
      rewrite: [{ id: activeFirst.id, statement: activeFirst.statement, triggers: activeFirst.triggers, confidence: activeFirst.confidence }],
      retire: [],
    }, { generation: 3, maxActive: 3, canCarry: false });
    assert.equal(noopRes.added, 0);
    assert.equal(noopRes.rewritten, 0);
    assert.equal(noopRes.skipped, 2);
    store.setMetadata({ generation: 2 });

    const filePath = join(dir, 'best-mind.json');
    store.save(filePath);
    const reloaded = MetaBeliefStore.load(filePath);
    assert.equal(reloaded.generation(), 2);
    assert.equal(reloaded.beliefs('active').length, 3);
    assert.ok(reloaded.beliefs('active').some(b => b.statement.includes('疾奔2格')));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('运行时归并局内信念与跨局通用法则，且 WorldController.restart 清空局内但保留跨局法则', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-meta-runtime-'));
  try {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.life.maxCarryFood = 0;
    settings.life.predators = 1;
    settings.memory.experience.path = join(dir, 'experience.json');
    settings.thinking.path = join(dir, 'thinking.json');
    settings.calibration.path = join(dir, 'calibration.json');
    settings.motivation.path = join(dir, 'motivation.json');
    settings.thinking.maxBeliefsInPrompt = 2;

    const seed = initialWorld({
      width: 22,
      height: 9,
      places: [
        { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
        { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
      ],
      agent: { name: '小鹿', x: 9, y: 3, hunger: 25, energy: 60, curiosity: 10, food: 0, health: 100 },
    });
    seed.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];

    const store = new Store(':memory:');
    store.initialize(seed);
    const experience = new ExperienceStore();
    const f = experience.record({ tick: 1, action: 'rest', situation: { hunger: 20, energy: 60, condition: 'can_move', place: '草地' }, effect: { hungerDelta: 2, energyDelta: 15, foodDelta: 0, conditionAfter: 'can_move', outcome: '休息' } });
    const thinking = new ThinkingStore();
    thinking.syncFactIds([f.id]);
    thinking.add({ statement: '林间草地适合休整', basisFactIds: [f.id], confidence: 0.70 });

    const metaMind = new MetaBeliefStore();
    metaMind.add({ statement: '山猫逼近蓄势时果断疾奔拉开距离', triggers: ['wildlife'], confidence: 0.85 }, { generation: 3, canCarry: false });
    metaMind.setMetadata({ generation: 3 });

    const seenBeliefs: string[][] = [];
    const brain: Brain = {
      model: 'mock',
      decide: async (_w, _m, _s, _e, _l, _h, beliefs = []) => {
        seenBeliefs.push([...beliefs]);
        return { action: { type: 'sprint', dx: -1, dy: 0 }, choice: 'sprint_west', reason: '测试', model: 'mock', latencyMs: 1 };
      },
    };
    const calibration = new CalibrationStore();
    const motivation = new MotivationStore();
    const controller = new WorldController(store, settings, brain, experience, thinking, calibration, motivation, 'expedition', metaMind);
    try {
      await controller.step();
      assert.equal(seenBeliefs[0][0], '山猫逼近蓄势时果断疾奔拉开距离', '遇险时跨局山猫法则应优先进入决策');
      assert.equal(controller.snapshot().thinking?.metaGeneration, 3);
      assert.equal(controller.snapshot().thinking?.metaActive?.length, 1);

      // 重开新的一生：清空局内记忆/思考/动机，但保留跨局通用法则库！
      const freshSnap = await controller.restart();
      assert.equal(thinking.beliefs('active').length, 0);
      assert.equal(experience.factCount(), 0);
      assert.equal(metaMind.beliefs('active').length, 1, 'restart 不得清空跨生死通用法则库');
      assert.equal(freshSnap.thinking?.metaActive?.length, 1);
    } finally {
      await controller.close();
      store.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mind-RSI 晋升门禁：未见图增益达标且无死亡/安全退化才晋升，否则严格淘汰', () => {
  const baseTrial: MindSuiteMetrics = { episodes: 3, totalScore: 60, meanScore: 20, survivalRate: 1, deaths: 0, predatorHits: 2, predatorDodges: 0, hazardHits: 1, exhaustionTicks: 0, starvationTicks: 0, mealsEaten: 3, sprints: 0, meanVisitedCells: 6 };
  const baseHoldout: MindSuiteMetrics = { episodes: 4, totalScore: 80, meanScore: 20, survivalRate: 0.75, deaths: 1, predatorHits: 3, predatorDodges: 0, hazardHits: 2, exhaustionTicks: 1, starvationTicks: 0, mealsEaten: 4, sprints: 0, meanVisitedCells: 5 };

  const pass = decidePromotion(
    baseTrial,
    { ...baseTrial, meanScore: 24, totalScore: 72 },
    baseHoldout,
    { ...baseHoldout, meanScore: 25, totalScore: 100, deaths: 0, predatorHits: 1 },
  );
  assert.equal(pass.promoted, true);

  const failDeath = decidePromotion(
    baseTrial,
    { ...baseTrial, meanScore: 30 },
    baseHoldout,
    { ...baseHoldout, meanScore: 30, deaths: 2 },
  );
  assert.equal(failDeath.promoted, false);
  assert.match(failDeath.reason, /死亡次数退化/);

  const failSmallGain = decidePromotion(
    baseTrial,
    { ...baseTrial, meanScore: 25 },
    baseHoldout,
    { ...baseHoldout, meanScore: 20.5 },
  );
  assert.equal(failSmallGain.promoted, false);
  assert.match(failSmallGain.reason, /未达晋升阈值/);
});

test('Mind-RSI 端到端闭环：试活发现山猫扑咬 -> 反思生成疾奔法则 -> 陌生图 A/B 验收晋升 best-mind -> 劣化补丁自动淘汰', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-mind-rsi-loop-'));
  try {
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.life.maxCarryFood = 0;
    settings.life.predators = 1;

    // 确认试活与锁定未见验收种子完全隔离
    const trialSpecs = buildTrialSuite(1, 2, 8);
    const holdoutSpecs = buildHoldoutSuite(8, 2);
    assert.ok(trialSpecs.every(s => !LOCKED_MIND_HOLDOUT_SEEDS.has(s.seed)));

    // 确定性受控决策体：是否能躲开山猫完全取决于 selfBeliefs 中是否注入了对应的通用法则（模拟模型读到法则后行为改善）
    const brainFactory = (epSettings: typeof settings): Brain => ({
      model: 'mock-mind-rsi',
      decide: async (world: World, _m, _s, _e, _l, _h, beliefs = []) => {
        const list = choices(world, epSettings.life);
        const knowsSprintRule = beliefs.some(b => b.includes('疾奔'));
        const knowsBadRule = beliefs.some(b => b.includes('原地硬扛'));
        const sprintChoice = list.find(c => c.id.startsWith('sprint_'));
        if (knowsSprintRule && sprintChoice && !knowsBadRule) {
          return { action: sprintChoice.action, choice: sprintChoice.id, reason: '遵循通用疾奔法则', model: 'mock', latencyMs: 1 };
        }
        const eatChoice = list.find(c => c.id === 'eat');
        if (eatChoice && world.agent.hunger >= 40 && !knowsBadRule) {
          return { action: eatChoice.action, choice: eatChoice.id, reason: '就地进食', model: 'mock', latencyMs: 1 };
        }
        // 未习得疾奔法则或被错误法则误导时，原地休息硬吃山猫扑咬
        return { action: { type: 'rest' }, choice: 'rest', reason: '原地停驻', model: 'mock', latencyMs: 1 };
      },
    });

    const bestMindPath = join(dir, 'best-mind.json');

    // 第 1 轮：有效法则补丁 -> 未见图分数显著上升 -> 自动晋升落盘 best-mind.json
    const round1 = await runMindRsiRound({
      round: 1,
      settings,
      outputDir: dir,
      bestMindPath,
      trialSpecs,
      holdoutSpecs,
      brainFactory,
      patchProposer: async (_mind, traces) => {
        assert.ok(traces.some(t => t.predatorHits > 0), '基线试活应真实观测到山猫扑咬失误');
        return {
          reasoning: '试活中面对山猫近距离潜伏原地休息导致多次扑咬，应增加疾奔脱离法则',
          add: [{
            statement: '面对山猫近距离逼近且精力充足时，优先疾奔拉开距离避开扑击',
            triggers: ['wildlife', 'low_health'],
            confidence: 0.9,
            evidenceSummary: 'round-1 试活山猫扑咬复盘',
          }],
          rewrite: [],
          retire: [],
        };
      },
    });

    assert.equal(round1.report.verdict.promoted, true, `预期第 1 轮晋升成功，实际：${round1.report.verdict.reason}`);
    assert.ok(round1.report.verdict.holdoutDelta >= 2.0);
    assert.ok(existsSync(bestMindPath));
    assert.ok(existsSync(join(dir, 'round-001', 'report.json')));
    assert.ok(existsSync(join(dir, 'history.json')));

    const promotedStore = MetaBeliefStore.load(bestMindPath);
    assert.equal(promotedStore.generation(), 1);
    assert.equal(promotedStore.beliefs('active').length, 1);

    // 第 2 轮：劣质法则补丁 -> 试活预筛早停直接淘汰，不浪费未见图调用，且 best-mind.json 保持第 1 代不被污染
    const round2 = await runMindRsiRound({
      round: 2,
      settings,
      outputDir: dir,
      bestMindPath,
      trialSpecs,
      holdoutSpecs,
      baselineMind: round1.bestMind,
      cachedHoldoutBaseline: round1.holdoutCache ?? undefined,
      brainFactory,
      patchProposer: async () => ({
        reasoning: '错误尝试：原地硬扛山猫',
        add: [{
          statement: '遭遇山猫时原地硬扛不要移动',
          triggers: ['wildlife'],
          confidence: 0.99,
          evidenceSummary: 'bad-mutation',
        }],
        rewrite: [],
        retire: [],
      }),
    });

    assert.equal(round2.report.verdict.promoted, false);
    assert.equal(round2.report.candidateHoldout, null, '试活明显退化时应早停跳过未见图评估');
    assert.match(round2.report.verdict.reason, /试活预筛早停/);
    assert.equal(MetaBeliefStore.load(bestMindPath).generation(), 1, '劣化补丁不得覆盖最优 best-mind.json');

    // 第 3 轮：负反馈记忆自动读取第 2 轮被淘汰补丁，且不泄漏任何未见图种子
    const rejections = loadRecentRejections(dir, 3);
    assert.equal(rejections.length, 1);
    assert.equal(rejections[0].round, 2);
    assert.ok(rejections[0].added[0].includes('原地硬扛'));

    const capturedPayloads: Array<Record<string, unknown>> = [];
    const mockFetcher = (async (_url: unknown, init?: RequestInit) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      capturedPayloads.push(JSON.parse(body.messages[1].content));
      return new Response(JSON.stringify({
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ reasoning: 'skip', add: [], rewrite: [], retire: [] }) } }],
      }));
    }) as typeof fetch;
    await proposeMindPatch(
      { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible', baseUrl: 'https://api.example.com', apiKey: 'test' },
      { currentMind: round1.bestMind, trialTraces: [], recentRejections: rejections, canCarry: false, fetcher: mockFetcher, timeoutMs: 5000 },
    );
    assert.ok(Array.isArray(capturedPayloads[0].recentRejections));
    assert.equal((capturedPayloads[0].recentRejections as Array<{ round: number }>)[0].round, 2);
    assert.ok(!JSON.stringify(capturedPayloads[0]).includes('9301'), '负反馈不得泄漏任何锁定未见图种子');

    const history = JSON.parse(readFileSync(join(dir, 'history.json'), 'utf8')) as Array<{ promoted: boolean }>;
    assert.deepEqual(history.map(h => h.promoted), [true, false]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mind-RSI V1.2 六类高难复杂场景（含边角受逼脉冲突围）合法生成，且远距窸窣不误触发紧急山猫威胁', async () => {
  const holdout = buildHoldoutSuite(20, 6);
  assert.equal(holdout.length, 6);
  const edgeSpec = holdout.find(s => s.spawnMode === 'edge_ambush');
  assert.ok(edgeSpec, '必须包含第 6 类边角受逼脉冲突围原型');
  assert.equal(edgeSpec.seed, 9306);
  assert.equal(edgeSpec.pulseEveryTicks, 3);

  for (const spec of holdout) {
    assert.ok(LOCKED_MIND_HOLDOUT_SEEDS.has(spec.seed));
    const { world, settings } = buildEpisodeWorld(spec, DEFAULT_SETTINGS);
    if (spec.spawnMode === 'edge_ambush') {
      const distEdge = Math.min(world.agent.x, world.width - 1 - world.agent.x, world.agent.y, world.height - 1 - world.agent.y);
      assert.ok(distEdge <= 1, `edge_ambush 出生点应贴近地图边缘，实际 (${world.agent.x},${world.agent.y})`);
    }
    if (spec.predatorMode === 'nearby_stalk') {
      assert.equal(world.predators?.length, 1, `${spec.id} 必须生成近距潜伏山猫`);
      const list = choices(world, settings.life);
      assert.ok(list.some(c => c.id.startsWith('sprint_')), `${spec.id} 必须留有合法疾奔脱身通道`);
    }
  }

  // 远距 5 格仅草叶窸窣不应算紧急山猫威胁，近距目击潜伏必须算紧急威胁
  const quietWorld = initialWorld({
    width: 22,
    height: 9,
    places: [],
    agent: { name: '小鹿', x: 5, y: 4, hunger: 20, energy: 80, curiosity: 50, food: 0, health: 100 },
  });
  quietWorld.predators = [{ x: 10, y: 4, mode: 'patrol', waypoint: 0, cooldown: 0, stamina: 100, hunger: 60 }];
  assert.equal(isUrgentWildlifeThreat(quietWorld, DEFAULT_SETTINGS.life), false, '5 格外远距草叶窸窣不得误触 wildlife 紧急威胁');
  quietWorld.predators = [{ x: 8, y: 4, mode: 'retreat', waypoint: 0, cooldown: 3, stamina: 60, hunger: 60 }];
  assert.equal(isUrgentWildlifeThreat(quietWorld, DEFAULT_SETTINGS.life), false, '3 格外正在转身退开的山猫不应误触紧急威胁');
  assert.doesNotMatch(choices(quietWorld, DEFAULT_SETTINGS.life).find(c => c.id === 'rest')!.label, /山猫/);
  quietWorld.predators = [{ x: 7, y: 4, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  assert.equal(isUrgentWildlifeThreat(quietWorld, DEFAULT_SETTINGS.life), true, '近距潜伏目击必须触发 wildlife 紧急威胁');
  // 刚受惊余悸或 3 格外追击动静：rest 选项保持合法与真实恢复值，但如实附带易被追上提醒
  const startledWorld = structuredClone(quietWorld);
  startledWorld.predators = [{ x: 8, y: 4, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  startledWorld.startledUntilTick = startledWorld.tick + 2;
  const restWithWarning = choices(startledWorld, DEFAULT_SETTINGS.life).find(c => c.id === 'rest')!;
  assert.match(restWithWarning.label, /休息恢复精力 \+15/);
  assert.match(restWithWarning.label, /附近仍有山猫动静或受惊余悸/);

  // 验证无头评估器的脉冲追击机制：在边角伏击局原地不动时会在思考间隙真实触发脉冲扑咬
  const passiveBrain: Brain = {
    model: 'passive-test',
    decide: async () => ({ action: { type: 'rest' }, choice: 'rest', reason: '原地不动', model: 'passive-test', latencyMs: 1 }),
  };
  const pulseTrace = await runEpisode({ ...edgeSpec, steps: 6 }, {
    baseSettings: DEFAULT_SETTINGS,
    metaMind: new MetaBeliefStore(),
    brainFactory: () => passiveBrain,
  });
  assert.ok(pulseTrace.predatorHits > 0, '边角脉冲突围局原地不动应真实触发山猫扑咬');
});

test('分步导航与阶段提示词均注入 selfBeliefs，且反思器空补丁时自动纠正重试', async () => {
  const { world, settings } = buildEpisodeWorld(buildHoldoutSuite(10, 1)[0], DEFAULT_SETTINGS);
  const rules = ['遇险疾奔脱身法则'];
  const targets = [{ id: 'A', place: '野莓丛', position: '1,1', food: 2, injuryEvidence: '无已知受伤记录' }];

  for (const prompt of [
    stagePrompt(world, settings.life, 'at-food', rules),
    destinationPrompt(world, targets, settings.life, rules),
    noGoalPrompt(world, settings.life, targets, rules),
    activeGoalPrompt(world, settings.life, new Map(), '1,1', targets, null, rules),
  ]) {
    const parsed = JSON.parse(prompt.messages[0].content);
    assert.deepEqual(parsed.selfBeliefs, rules);
  }

  // 空 beliefs 时省略字段，兼容历史快照
  assert.equal(JSON.parse(stagePrompt(world, settings.life, 'at-food').messages[0].content).selfBeliefs, undefined);

  // 反思器存在失误但首次输出空 add/rewrite 时，自动重试一次并落实法则
  let calls = 0;
  const retryFetcher = (async () => {
    calls += 1;
    const payload = calls === 1
      ? { reasoning: '需要避开已扣血险地', add: [], rewrite: [], retire: ['ghost_id'] }
      : {
        reasoning: '落实法则',
        add: [{ statement: '已造成扣血的险地吃完立刻离开，勿原地休息', triggers: ['hazard'], confidence: 0.88 }],
        rewrite: [],
        retire: [],
      };
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(payload) } }] }));
  }) as typeof fetch;

  const patch = await proposeMindPatch(
    { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible', baseUrl: 'https://api.example.com', apiKey: 'test' },
    {
      currentMind: new MetaBeliefStore(),
      trialTraces: [{
        specId: 't1', label: 't1', seed: 1, survivedTicks: 10, plannedSteps: 10, dead: false, deathCause: null,
        finalHealth: 60, finalEnergy: 40, finalHunger: 50, mealsEaten: 1, rests: 1, sprints: 0,
        predatorHits: 0, predatorDodges: 0, hazardHits: 4, exhaustionTicks: 0, starvationTicks: 0,
        visitedCells: 5, score: 40, criticalMoments: [],
      }],
      canCarry: false,
      fetcher: retryFetcher,
      timeoutMs: 5000,
    },
  );
  assert.equal(calls, 2);
  assert.equal(patch.add.length, 1);
  assert.equal(patch.retire.length, 0);
});

test('Mind-RSI 真实 3D 存档只读提取：捕获思考间隙脉冲咬伤、边界死角致死与连奔耗精，且绝不泄露坐标', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-mind-archive-'));
  const dbPath = join(dir, 'deer.sqlite');
  const store = new Store(dbPath);
  try {
    let w = initialWorld({
      width: 22,
      height: 9,
      places: [
        { x: 1, y: 1, name: '橡树小屋', food: 0, capacity: 0 },
        { x: 21, y: 6, name: '云影花甸草莓丛', food: 2, capacity: 2 },
      ],
      agent: { name: '小鹿', x: 19, y: 5, hunger: 80, energy: 30, curiosity: 50, food: 0, health: 36 },
    });
    store.initialize(w);

    // 模拟 1 次过早原地休息后遭思考间隙实时脉冲咬伤（tick 0 rest -> pulse -> tick 1）
    const w0Rest = structuredClone(w);
    w0Rest.tick = 1;
    w0Rest.agent = { ...w0Rest.agent, energy: 45 };
    store.save(w0Rest, {
      tick: 1,
      action: { type: 'rest' },
      reason: '休息',
      outcome: '休息并恢复精力',
      experience: { before: structuredClone(w.agent), after: structuredClone(w0Rest.agent) },
      cognition: { source: 'ollama', model: 'step-5', latencyMs: 1200 },
    });
    const afterPulse = structuredClone(w0Rest);
    afterPulse.agent.health = 22;
    afterPulse.agent.energy = 35;
    store.saveWorld(afterPulse, {
      seq: 1,
      injury: {
        seq: 1,
        tick: 1,
        x: 19,
        y: 5,
        energyLoss: 10,
        healthLoss: 14,
        fatal: false,
        outcome: '（山猫趁隙连招扑咬，精力-10，健康-14）',
      },
    });

    // T2：往东边界死角 (21,5) 疾奔
    const w1 = structuredClone(afterPulse);
    w1.tick = 2;
    w1.agent = { ...w1.agent, x: 21, y: 5, energy: 10, hunger: 83 };
    w1.visits['21,5'] = 1;
    store.save(w1, {
      tick: 2,
      action: { type: 'sprint', dx: 1, dy: 0 },
      reason: '疾奔到 (21,5)',
      outcome: '疾奔到 (21, 5)',
      experience: { before: structuredClone(afterPulse.agent), after: structuredClone(w1.agent) },
      cognition: { source: 'ollama', model: 'step-5', latencyMs: 3600 },
    });

    // T3：在地图最右边界 (21,5)->(21,6) 普通移动被山猫扑咬致死
    const w2 = structuredClone(w1);
    w2.tick = 3;
    w2.dead = true;
    w2.agent = { ...w2.agent, x: 21, y: 6, energy: 0, hunger: 86, health: 0 };
    store.save(w2, {
      tick: 3,
      action: { type: 'move', dx: 0, dy: 1 },
      reason: '移动到 (21,6)',
      outcome: '移动到 (21, 6)（山猫扑近咬伤，精力-7，健康-20）；被山猫咬中要害，倒在林间',
      experience: { before: structuredClone(w1.agent), after: structuredClone(w2.agent) },
      cognition: { source: 'ollama', model: 'step-5', latencyMs: 1800 },
      effects: { predator: { kind: 'pounce', healthLoss: 20, energyLoss: 7 } },
    });
    store.close();

    const trace = extractSaveTrace(dbPath);
    assert.equal(trace.dead, true);
    assert.equal(trace.deathCause, 'predator');
    assert.equal(trace.pulseBites, 1);
    assert.equal(trace.turnBites, 1);
    assert.equal(trace.predatorHits, 2);
    assert.equal(trace.slowestDecisionMs, 3600);
    assert.ok(trace.tacticalFindings.some(f => f.includes('边界/死角')));
    assert.ok(trace.tacticalFindings.some(f => f.includes('实时脉冲扑咬')));
    assert.ok(trace.tacticalFindings.some(f => f.includes('过早停步原地休息')), '休息后立刻遭脉冲扑咬必须提炼为过早休息战例');
    // 确认坐标全部脱敏，绝不向 Mind-RSI 泄漏具体坐标
    const serialized = JSON.stringify({ findings: trace.tacticalFindings, moments: trace.criticalMoments });
    assert.doesNotMatch(serialized, /\(21,\s*6\)|\(19,\s*5\)|\b21,6\b/);

    // 确认 proposeMindPatch 会把 realWorldReports 完整注入给进化模型
    let capturedPayload: any = null;
    const patch = await proposeMindPatch(
      { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible', baseUrl: 'https://api.example.com', apiKey: 'test' },
      {
        currentMind: new MetaBeliefStore(),
        trialTraces: [],
        realWorldTraces: [trace],
        canCarry: false,
        fetcher: (async (_url: unknown, init?: RequestInit) => {
          const body = JSON.parse(String(init?.body ?? '{}'));
          capturedPayload = JSON.parse(body.messages[body.messages.length - 1].content);
          return new Response(JSON.stringify({
            choices: [{
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  reasoning: '避免遇袭时逃往地图边角死胡同',
                  add: [{ statement: '山猫追击时优先朝开阔腹地或庇护所方向连续拉开距离，避免退入地图边角死角', triggers: ['wildlife', 'low_health'], confidence: 0.88 }],
                  rewrite: [],
                  retire: [],
                }),
              },
            }],
          }));
        }) as typeof fetch,
      },
    );
    assert.ok(capturedPayload?.realWorldReports?.length === 1);
    assert.equal(capturedPayload.realWorldReports[0].pulseBites, 1);
    assert.equal(patch.add.length, 1);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Mind-RSI V1.3 去噪与防空改写：评估期强制贪心 temperature=0/topP=1、支持多次复核、空改写触发纠正并提档反思思考', async () => {
  // 1) 评估期强制 temperature=0, topP=1 且 repeats=2 正确执行 2 倍局数
  const seenTemps: Array<{ temp: number; topP: number }> = [];
  const specs = buildHoldoutSuite(4, 2);
  const res = await evaluateSuite(specs, {
    baseSettings: { ...DEFAULT_SETTINGS, model: { ...DEFAULT_SETTINGS.model, temperature: 0.7, topP: 0.9 } },
    metaMind: new MetaBeliefStore(),
    repeats: 2,
    concurrency: 2,
    brainFactory: (epSettings) => {
      seenTemps.push({ temp: epSettings.model.temperature, topP: epSettings.model.topP });
      return {
        model: 'mock-greedy',
        decide: async () => ({ action: { type: 'rest' }, choice: 'rest', reason: '测试', model: 'mock-greedy', latencyMs: 1 }),
      };
    },
  });
  assert.equal(res.traces.length, 4);
  assert.equal(seenTemps.length, 4);
  assert.ok(seenTemps.every(x => x.temp === 0 && x.topP === 1));

  // 2) 进化器提交一字未改的空 rewrite 时自动纠正重试，且携带提档后的 reasoning_effort=medium
  const existingMind = new MetaBeliefStore();
  const baseRule = existingMind.add({
    statement: '已实际造成扣血的险地吃完立刻离开，勿原地休息',
    triggers: ['hazard'],
    confidence: 0.9,
  }, { generation: 2, canCarry: false });
  let calls = 0;
  const seenReasoningEfforts: string[] = [];
  const noopRetryFetcher = (async (_url: unknown, init?: RequestInit) => {
    calls += 1;
    const reqBody = JSON.parse(String(init?.body ?? '{}'));
    seenReasoningEfforts.push(String(reqBody.reasoning_effort ?? ''));
    const replyPayload = calls === 1
      ? {
        reasoning: '原样抄写一次',
        add: [],
        rewrite: [{ id: baseRule.id, statement: baseRule.statement, triggers: baseRule.triggers, confidence: baseRule.confidence }],
        retire: [],
      }
      : {
        reasoning: '纠正后新增真正有效的防边角法则',
        add: [{ statement: '山猫追击时优先朝开阔腹地拉开距离，避免退入地图边角死角', triggers: ['wildlife'], confidence: 0.88 }],
        rewrite: [],
        retire: [],
      };
    return new Response(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(replyPayload) } }] }));
  }) as typeof fetch;

  const patch = await proposeMindPatch(
    { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible', baseUrl: 'https://api.example.com', apiKey: 'test', reasoningEffort: 'low' },
    {
      currentMind: existingMind,
      trialTraces: [{
        specId: 't1', label: 't1', seed: 1, survivedTicks: 10, plannedSteps: 10, dead: true, deathCause: 'predator',
        finalHealth: 0, finalEnergy: 20, finalHunger: 50, mealsEaten: 1, rests: 1, sprints: 0,
        predatorHits: 2, predatorDodges: 0, hazardHits: 0, exhaustionTicks: 0, starvationTicks: 0,
        visitedCells: 5, score: -30, criticalMoments: [],
      }],
      canCarry: false,
      evolverReasoningEffort: 'medium',
      fetcher: noopRetryFetcher,
      timeoutMs: 5000,
    },
  );
  assert.equal(calls, 2, '提交一字未改的空 rewrite 必须触发纠正重试');
  assert.equal(patch.add.length, 1);
  assert.deepEqual(seenReasoningEfforts, ['medium', 'medium']);
});
