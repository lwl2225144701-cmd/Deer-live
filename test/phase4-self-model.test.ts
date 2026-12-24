import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, ensureWorldClock, initialWorld } from '../src/world/world.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { eventFactInput } from '../src/experience/facts.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { ModelBrain } from '../src/agent/brain.ts';
import { DefaultSylvaAgent, type SylvaTransitionRecord } from '../src/agent/sylva-agent.ts';
import { splitDatasetMapOod, splitDatasetTemporal } from '../src/world-model/dataset.ts';
import type { TransitionDataset } from '../src/world-model/types.ts';
import { PredictiveSelfModel } from '../src/self-model/model.ts';
import { evaluateSelfModelCalibration } from '../src/self-model/evaluate.ts';

test('Phase 4 预测性自我模型：识别零精力透支、幼鹿防御边界与安全门控好奇心（绝不因好奇送死）', () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.visionRadius = 3;
  const sm = new PredictiveSelfModel({ life: settings.life, clock: settings.clock });

  // 1) 零精力时 move/explore 被识别为身体不可支撑且高失败风险
  const zeroEnergyWorld = initialWorld({
    width: 9,
    height: 7,
    places: [{ x: 4, y: 3, name: '草地', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 45, energy: 0, curiosity: 80, food: 0, health: 75 },
  });
  const zeroMove = sm.assessAction(zeroEnergyWorld, { type: 'move', dx: 1, dy: 0 }, { isNewTile: true });
  const zeroRest = sm.assessAction(zeroEnergyWorld, { type: 'rest' });
  assert.equal(zeroMove.supportedByBody, false);
  assert.ok(zeroMove.predictedFailureRisk >= 0.80);
  assert.equal(zeroMove.epistemicCuriosityBonus, 0, '零精力时好奇心奖励必须归零');
  assert.equal(zeroRest.supportedByBody, true);
  assert.ok(zeroRest.predictedSuccessProb > zeroMove.predictedSuccessProb);

  // 2) 幼鹿 vs 成年鹿顶角自卫边界
  const fawnDefend = sm.assessAction({ ...zeroEnergyWorld, tick: 10, agent: { ...zeroEnergyWorld.agent, energy: 60 } }, { type: 'defend' });
  assert.equal(fawnDefend.supportedByBody, false);
  assert.ok(fawnDefend.predictedFailureRisk >= 0.85);

  const stagWorld = {
    ...zeroEnergyWorld,
    worldTimeMinutes: 1000 * 1440,
    growthDays: 40,
    agent: { ...zeroEnergyWorld.agent, energy: 60 },
  };
  const stagDefend = sm.assessAction(stagWorld, { type: 'defend' });
  assert.equal(stagDefend.supportedByBody, true);

  // 3) 安全门控不确定性好奇心：健康+安全新地获正向激励，危险泥沼/低血/威胁/已知险地一律归零
  const healthyWorld = initialWorld({
    width: 9,
    height: 7,
    places: [
      { x: 5, y: 3, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 10, hunger: 4, health: 4 } },
    ],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 35, energy: 75, curiosity: 82, food: 0, health: 92 },
  });
  const safeNewMove = sm.assessAction(healthyWorld, { type: 'move', dx: -1, dy: 0 }, { isNewTile: true, wmHazardProb: 0.02, wmUncertainty: 0.22 });
  const hazardMove = sm.assessAction(healthyWorld, { type: 'move', dx: 1, dy: 0 }, { isNewTile: true, wmHazardProb: 0.52, wmUncertainty: 0.30 });
  const threatMove = sm.assessAction(healthyWorld, { type: 'move', dx: -1, dy: 0 }, { isNewTile: true, wmHazardProb: 0.02, wmUncertainty: 0.22, wildlifeThreat: true });
  const lowHealthMove = sm.assessAction(
    { ...healthyWorld, agent: { ...healthyWorld.agent, health: 30 } },
    { type: 'move', dx: -1, dy: 0 },
    { isNewTile: true, wmHazardProb: 0.02, wmUncertainty: 0.22 },
  );

  assert.ok(safeNewMove.epistemicCuriosityBonus > 0.5, `健康且低危新地应获得正向安全好奇心，实得 ${safeNewMove.epistemicCuriosityBonus}`);
  assert.equal(hazardMove.epistemicCuriosityBonus, 0, '高风险泥沼方向的好奇心必须严格归零，绝不因好奇送死');
  assert.equal(threatMove.epistemicCuriosityBonus, 0, '捕食者威胁下好奇心必须归零');
  assert.equal(lowHealthMove.epistemicCuriosityBonus, 0, '低健康状态下好奇心必须归零');
});

test('Phase 4 元认知预测误差闭环：捕捉“我以为我会但实际不会”缺口，抬升误差标志并喂给思考反思模块', async () => {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  const sm = new PredictiveSelfModel({ life: settings.life, clock: settings.clock });
  const baseWorld = ensureWorldClock(
    initialWorld({
      width: 9,
      height: 7,
      places: [{ x: 5, y: 3, name: '林间坡地', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 4, y: 3, hunger: 45, energy: 70, curiosity: 50, food: 0, health: 90 },
    }),
    settings.clock,
    { syncEnvironment: true },
  );

  // 连续遭遇 4 次“原以为安全成功，结果踩险且世界模型预测大幅失准”的意外失败
  for (let t = 1; t <= 4; t++) {
    const tr: SylvaTransitionRecord = {
      id: `meta:${t}`,
      saveId: 'meta-test',
      worldVersion: 2,
      tick: t,
      before: { ...baseWorld.agent },
      after: { ...baseWorld.agent, x: 5, energy: 58, hunger: 51, health: 84 },
      action: { type: 'move', dx: 1, dy: 0 },
      actionSource: 'ollama',
      effects: { hazard: { place: '林间坡地', x: 5, y: 3, extraHunger: 3, energyLoss: 11, healthLoss: 6 } },
      outcome: '向东移动到林间坡地（隐形险地损耗）',
      prediction: {
        expectedHungerDelta: 1,
        expectedEnergyDelta: -1,
        expectedHealthDelta: 0,
        expectedHazardProb: 0.02,
        confidence: 0.9,
        uncertainty: 0.1,
        horizon: 1,
      },
    };
    sm.observeTransition(tr, baseWorld);
  }

  const view = sm.view();
  assert.equal(view.predictionErrorElevated, true, '连续大误差后必须抬升 predictionErrorElevated');
  assert.ok(view.overconfidentGaps.length >= 1, '必须识别出“我以为我会但实际不会”的过度自信缺口');
  assert.ok(view.recentSurprises.length >= 1);

  // 误差抬升期间，安全好奇心自动收敛归零（优先保守观察/休整）
  const cautiousAssess = sm.assessAction(baseWorld, { type: 'move', dx: -1, dy: 0 }, { isNewTile: true, wmHazardProb: 0.01, wmUncertainty: 0.15 });
  assert.equal(cautiousAssess.epistemicCuriosityBonus, 0, '预测误差显著升高时应自动收敛好奇心');

  // 验证 SylvaAgent.reflect() 把 metacognition 传给思考复核模型
  const experience = new ExperienceStore();
  const realStep = advance(baseWorld, { type: 'move', dx: 1, dy: 0 }, '向东移动', settings.life);
  experience.record(eventFactInput(baseWorld, realStep.event, settings.life));
  const thinking = new ThinkingStore();
  const capturedPayloads: Array<Record<string, unknown>> = [];
  const fakeFetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
    capturedPayloads.push(JSON.parse(body.messages[1]!.content) as Record<string, unknown>);
    return new Response(JSON.stringify({ done: true, message: { content: JSON.stringify({ beliefs: [], review: [] }) }, done_reason: 'stop' }), { status: 200 });
  };

  const agent = new DefaultSylvaAgent({
    id: 'sylva:meta',
    settings,
    experience,
    thinking,
    selfModel: sm,
  });
  await agent.reflect({ tick: 4, world: baseWorld, runThinking: true, fetcher: fakeFetcher });
  assert.equal(capturedPayloads.length, 1);
  assert.ok('metacognition' in capturedPayloads[0]!, '思考反思 payload 必须包含预测误差与能力缺口 metacognition 字段');
  const mc = capturedPayloads[0]!.metacognition as { predictionErrorElevated: boolean; overconfidentGaps: unknown[] };
  assert.equal(mc.predictionErrorElevated, true);
  assert.ok(mc.overconfidentGaps.length >= 1);
});

test('Phase 4 真实转移数据校准验收：自我判断与实际能力显著正相关、Brier 优于基线、支持持久化往返且保持 system 前缀稳定', async () => {
  const datasetPath = resolve('data/world-model/transitions.json');
  if (!existsSync(datasetPath)) return;
  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as TransitionDataset;
  const temp = splitDatasetTemporal(dataset.transitions, 0.75);
  const { metrics: tempMetrics, model } = evaluateSelfModelCalibration(temp.train, temp.test);

  assert.ok(tempMetrics.selfModelBrier < tempMetrics.naiveBrier, `自我模型 Brier(${tempMetrics.selfModelBrier}) 应优于朴素基线(${tempMetrics.naiveBrier})`);
  assert.ok((tempMetrics.failureRiskAuc ?? 0) > 0.75, `失败风险识别 AUC 应 > 0.75，实得 ${tempMetrics.failureRiskAuc}`);
  assert.ok(tempMetrics.capabilityPearsonR > 0.55, `自我判断与实际能力相关性应显著提升（>0.55），实得 ${tempMetrics.capabilityPearsonR}`);

  // 地图 OOD 切分同样保持校准与高风险识别能力
  const saveIds = [...new Set(dataset.transitions.map(r => r.saveId))];
  const holdout = new Set(saveIds.slice(-4));
  const ood = splitDatasetMapOod(dataset.transitions, holdout);
  const { metrics: oodMetrics } = evaluateSelfModelCalibration(ood.train, ood.test);
  assert.ok(oodMetrics.selfModelBrier < oodMetrics.naiveBrier);
  assert.ok((oodMetrics.failureRiskAuc ?? 0) > 0.70);

  // 持久化序列化往返一致
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase4-sm-'));
  try {
    const savePath = join(dir, 'self-model.json');
    model.save(savePath);
    const reloaded = PredictiveSelfModel.load(savePath);
    const probeW = initialWorld({
      width: 9,
      height: 7,
      places: [{ x: 5, y: 3, name: '低地泥沼', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 4, y: 3, hunger: 55, energy: 50, curiosity: 50, food: 0, health: 80 },
    });
    assert.deepEqual(
      reloaded.assessAction(probeW, { type: 'move', dx: 1, dy: 0 }),
      model.assessAction(probeW, { type: 'move', dx: 1, dy: 0 }),
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // SylvaAgent + ModelBrain system 前缀字节稳定校验
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.forage.separateGoal = false;
  const systems: string[] = [];
  const users: Array<Record<string, unknown>> = [];
  const fakeFetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}')) as { messages: Array<{ role: string; content: string }> };
    systems.push(body.messages[0]!.content);
    users.push(JSON.parse(body.messages[1]!.content) as Record<string, unknown>);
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
    places: [{ x: 5, y: 3, name: '低地泥沼', food: 0, capacity: 0 }],
    agent: { name: '小鹿', x: 4, y: 3, hunger: 55, energy: 0, curiosity: 50, food: 0, health: 80 },
  });
  const baseAgent = new DefaultSylvaAgent({ id: 'sylva:b', settings, brain: makeBrain() });
  const smAgent = new DefaultSylvaAgent({ id: 'sylva:sm', settings, brain: makeBrain(), selfModel: model });
  await baseAgent.decide({ world, memories: [] });
  await smAgent.decide({ world, memories: [] });
  assert.equal(systems[0], systems[1], '挂载 SelfModel 不得破坏 system 前缀缓存稳定性');
  assert.equal('selfModel' in users[0]!, false);
  assert.equal('selfModel' in users[1]!, true);
});
