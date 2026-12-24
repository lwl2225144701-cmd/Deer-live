import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, ensureWorldClock, initialWorld } from '../src/world/world.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { tick } from '../src/app/runtime.ts';
import { DefaultSylvaAgent } from '../src/agent/sylva-agent.ts';
import {
  buildTransitionDataset,
  exportTransitionsFromSqlite,
  maskTerrainNames,
  splitDatasetMapOod,
  splitDatasetTemporal,
} from '../src/world-model/dataset.ts';
import {
  ConstantWorldModel,
  EnsembleTreeWorldModel,
  StatisticalBucketWorldModel,
} from '../src/world-model/tree-model.ts';
import {
  computeEce,
  computeRocAuc,
  evaluateWorldModel,
  runPhase1EvaluationSuite,
} from '../src/world-model/evaluate.ts';
import { ShadowWorldModelAdapter } from '../src/world-model/shadow-adapter.ts';

function generateSyntheticSave(dbPath: string, seedIdx: number, clockMode: boolean): void {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const };
  const base = initialWorld({
    width: 10,
    height: 8,
    places: [
      { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
      { x: 4, y: 2, name: '低地泥沼', food: 0, capacity: 0, hazard: { energy: 10, hunger: 3, health: 4 } },
      { x: 3, y: 3, name: '林间野莓丛', food: 3, capacity: 3, foodKind: 'summer_berry' },
      { x: 5, y: 3, name: '空草坡', food: 0, capacity: 1 },
    ],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 55, energy: 70, curiosity: 50, food: 0, health: 100 },
  });
  let w = clockMode ? ensureWorldClock(base, DEFAULT_SETTINGS.clock, { syncEnvironment: true }) : base;
  const store = new Store(dbPath, { saveId: `synth_save_${seedIdx}` });
  store.initialize(w);

  const script: Array<{ type: 'move'; dx: number; dy: number } | { type: 'rest' | 'explore' | 'eat' }> = [
    { type: 'move', dx: 1, dy: 0 }, // -> (3,2)
    { type: 'move', dx: 1, dy: 0 }, // -> (4,2) 泥沼（首次未知）
    { type: 'rest' },               // (4,2) 泥沼停留触发危害（此时应记为 knownHazard）
    { type: 'rest' },               // (4,2) 再次触发危害（knownHazardAtOrigin=true）
    { type: 'move', dx: -1, dy: 0 }, // -> (3,2) 脱离泥沼
    { type: 'move', dx: 0, dy: 1 },  // -> (3,3) 野莓丛
    { type: 'explore' },             // 嗅到野莓（foodFound=true）
    { type: 'eat' },                 // 吃野莓减饥饿
    { type: 'move', dx: 1, dy: 0 },  // -> (4,3)
    { type: 'move', dx: 1, dy: 0 },  // -> (5,3) 空草坡
    { type: 'explore' },             // 空探索（foodFound=false）
    { type: 'rest' },                // 安全草坡休息回精力
    { type: 'move', dx: -1, dy: 0 }, // -> (4,3)
    { type: 'move', dx: 0, dy: -1 }, // -> (4,2) 再次踏入已知泥沼（knownHazardAtDest=true）
    { type: 'move', dx: -1, dy: 0 }, // -> (3,2) 离开泥沼
    { type: 'move', dx: -1, dy: 0 }, // -> (2,2) 小屋
    { type: 'rest' },                // 小屋休息
    { type: 'move', dx: 1, dy: 0 },  // -> (3,2)
  ];

  for (let i = 0; i < script.length; i++) {
    const act = script[(i + seedIdx) % script.length]!;
    if (act.type === 'eat' && w.agent.x !== 3) {
      const r = advance(w, { type: 'rest' }, '休息', life);
      store.save(r.world, r.event);
      w = r.world;
      continue;
    }
    try {
      const r = advance(w, act, '合成轨迹', life);
      store.save(r.world, r.event);
      w = r.world;
    } catch {
      const r = advance(w, { type: 'rest' }, '回退休息', life);
      store.save(r.world, r.event);
      w = r.world;
    }
    if (w.dead) break;
  }
  store.close();
}

test('Phase 1 SQLite 导出严格因果零泄漏：首次踩险前 knownHazard=false，踩险之后才为 true，且与脉冲伤害分离', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase1-export-'));
  try {
    const dbPath = join(dir, 'procedural-seed-9901.sqlite');
    generateSyntheticSave(dbPath, 0, false);

    const exported = exportTransitionsFromSqlite(dbPath, { rootDir: dir });
    assert.equal(exported.saveId, 'synth_save_0');
    assert.equal(exported.seed, 9901);
    assert.ok(exported.transitions.length >= 16);

    // t=3 是在 (4,2) 首次受泥沼伤害（tick 2 移入时按起点(3,2)结算无伤，tick 3 原地 rest 首次受伤）
    const firstHurt = exported.transitions.find(t => t.targets.hazardTriggered);
    assert.ok(firstHurt, '应导出首次险地触发记录');
    assert.equal(firstHurt.state.knownHazardAtOrigin, false, '首次受险地伤害前绝不可提前泄漏 knownHazardAtOrigin=true');

    // 紧随其后的下一次在 (4,2) 行动（t=4）才允许知道 knownHazardAtOrigin=true
    const secondHurt = exported.transitions.find(t => t.tick > firstHurt.tick && t.targets.hazardTriggered);
    assert.ok(secondHurt);
    assert.equal(secondHurt.state.knownHazardAtOrigin, true, '亲历险地之后后续步必须因果记住 knownHazardAtOrigin=true');

    // foodFound 仅统计 explore 中的真实发现，不把 eat 混入
    const eatRecs = exported.transitions.filter(t => t.state.actionType === 'eat');
    assert.ok(eatRecs.length > 0);
    assert.equal(eatRecs.every(t => t.targets.foodFound === false), true, 'eat 不应混入 explore 食物发现标签');
    assert.ok(exported.transitions.some(t => t.state.actionType === 'explore' && t.targets.foodFound === true));
    assert.ok(exported.transitions.some(t => t.state.actionType === 'explore' && t.targets.foodFound === false));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 1 世界模型基线（统计 + 装袋决策树）显著优于常数基线、陌生图具备危害区分度、OOD 不确定性抬升且可序列化', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase1-model-'));
  try {
    const paths: string[] = [];
    for (let i = 0; i < 6; i++) {
      const p = join(dir, `procedural-seed-${9910 + i}.sqlite`);
      generateSyntheticSave(p, i, i >= 4); // 4 份旧步进 + 2 份时钟模式
      paths.push(p);
    }
    const dataset = buildTransitionDataset(paths, { rootDir: dir });
    assert.equal(dataset.summary.totalSaves, 6);
    assert.ok(dataset.transitions.length >= 90);

    // 切分严格无重叠
    const temp = splitDatasetTemporal(dataset.transitions, 0.75);
    assert.ok(temp.train.length > 0 && temp.test.length > 0);
    const holdout = new Set(['synth_save_4', 'synth_save_5']);
    const ood = splitDatasetMapOod(dataset.transitions, holdout);
    assert.equal(ood.train.some(r => holdout.has(r.saveId)), false);
    assert.equal(ood.test.every(r => holdout.has(r.saveId)), true);

    // ROC-AUC & ECE 工具精确性校验
    assert.equal(computeRocAuc([0.1, 0.4, 0.8, 0.9], [0, 0, 1, 1]), 1);
    assert.equal(computeRocAuc([0.9, 0.8, 0.4, 0.1], [0, 0, 1, 1]), 0);
    assert.ok(computeEce([0.0, 1.0], [0, 1]) === 0);

    const { report, trainedFullModel } = runPhase1EvaluationSuite(
      dataset.transitions,
      { totalSaves: dataset.summary.totalSaves, totalPulses: 0 },
      { holdoutSaveIds: holdout },
    );

    // 1) 身体 delta MAE 显著优于常数基线
    assert.ok(
      report.splits.temporal.ensembleTree.mae.combined < report.splits.temporal.constant.mae.combined * 0.7,
      `时间切分综合 MAE(${report.splits.temporal.ensembleTree.mae.combined}) 应显著优于常数基线(${report.splits.temporal.constant.mae.combined})`,
    );
    assert.ok(
      report.splits.mapOod.ensembleTree.mae.combined < report.splits.mapOod.constant.mae.combined * 0.75,
      `陌生图 OOD 综合 MAE(${report.splits.mapOod.ensembleTree.mae.combined}) 应显著优于常数基线(${report.splits.mapOod.constant.mae.combined})`,
    );

    // 2) 陌生地图危害预测具备明确区分度（AUC > 0.7）
    assert.ok((report.splits.mapOod.ensembleTree.hazard.auc ?? 0) > 0.7, `陌生图危害 AUC 应 > 0.7，实得 ${report.splits.mapOod.ensembleTree.hazard.auc}`);

    // 3) 不确定性在 OOD / 地名盲化场景高于 ID 训练集
    assert.ok(report.uncertaintyCheck.mapOodUncertainty > report.uncertaintyCheck.inDistTrainUncertainty);
    assert.ok(report.uncertaintyCheck.blindTerrainOodUncertainty > report.uncertaintyCheck.inDistTrainUncertainty);

    // 4) 地名盲化不崩盘
    const blind = maskTerrainNames(ood.test);
    assert.equal(blind.every(r => r.state.originTerrainClass === 'unknown'), true);
    const constEval = evaluateWorldModel(new ConstantWorldModel().fit(ood.train), blind);
    const statEval = evaluateWorldModel(new StatisticalBucketWorldModel().fit(ood.train), blind);
    const treeEval = evaluateWorldModel(new EnsembleTreeWorldModel({ numTrees: 16, seed: 7 }).fit(ood.train), blind);
    assert.ok(treeEval.mae.combined < constEval.mae.combined);
    assert.ok(statEval.mae.combined < constEval.mae.combined);

    // 5) 序列化往返预测完全一致
    const reloaded = EnsembleTreeWorldModel.fromJSON(trainedFullModel.toJSON());
    const sampleState = dataset.transitions[0]!.state;
    assert.deepEqual(reloaded.predict(sampleState), trainedFullModel.predict(sampleState));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 1 Shadow Mode 接入林栖 SylvaAgent：行为零干扰、实时输出预测误差与 worldModelView', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase1-shadow-'));
  try {
    const dbPath = join(dir, 'procedural-seed-9920.sqlite');
    generateSyntheticSave(dbPath, 0, true);
    const dataset = buildTransitionDataset([dbPath], { rootDir: dir });
    const model = new EnsembleTreeWorldModel({ numTrees: 12, maxDepth: 6, minLeaf: 2, seed: 42 }).fit(dataset.transitions);
    const shadow = new ShadowWorldModelAdapter(model);

    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.life.predators = 0;
    const seed = ensureWorldClock(initialWorld(settings.initialWorld), settings.clock, { syncEnvironment: true });

    const storeBase = new Store(':memory:', { saveId: 'shadow-test' });
    const storeShadow = new Store(':memory:', { saveId: 'shadow-test' });
    storeBase.initialize(seed);
    storeShadow.initialize(seed);
    const expBase = new ExperienceStore();
    const expShadow = new ExperienceStore();

    const agentBase = new DefaultSylvaAgent({ id: 'sylva:base', settings, experience: expBase });
    const agentShadow = new DefaultSylvaAgent({ id: 'sylva:shadow', settings, experience: expShadow, worldModel: shadow });

    for (let i = 0; i < 6; i++) {
      const r1 = await tick(storeBase, { agent: agentBase, settings, experience: expBase, skipReflection: true });
      const r2 = await tick(storeShadow, { agent: agentShadow, settings, experience: expShadow, skipReflection: true });
      assert.deepEqual(r2.world, r1.world, `第 ${i + 1} 步 Shadow Mode 绝不能改变世界状态或动作`);
      assert.deepEqual(r2.event.action, r1.event.action);
    }

    const snap = agentShadow.snapshot();
    assert.ok(snap.worldModelView);
    assert.equal(snap.worldModelView.mode, 'shadow');
    assert.equal(snap.worldModelView.observations, 6);
    assert.equal(typeof snap.worldModelView.hazardBrier, 'number');
    assert.equal(typeof snap.worldModelView.meanUncertainty, 'number');
    assert.ok(Array.isArray(snap.worldModelView.recentErrors) && snap.worldModelView.recentErrors.length === 6);

    storeBase.close();
    storeShadow.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
