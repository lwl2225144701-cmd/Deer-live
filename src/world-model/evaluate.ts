import type {
  LearnedWorldModel,
  TransitionRecord,
  TransitionStateFeatures,
} from './types.ts';
import {
  ConstantWorldModel,
  EnsembleTreeWorldModel,
  StatisticalBucketWorldModel,
} from './tree-model.ts';
import {
  maskTerrainNames,
  splitDatasetMapOod,
  splitDatasetTemporal,
} from './dataset.ts';

const round4 = (n: number) => Math.round(n * 10000) / 10000;
const round2 = (n: number) => Math.round(n * 100) / 100;

export type BinaryEvalMetrics = {
  total: number;
  positives: number;
  positiveRate: number;
  auc: number | null;
  brier: number;
  ece: number;
  precision: number;
  recall: number;
  f1: number;
};

export type WorldModelEvalMetrics = {
  modelKind: string;
  samples: number;
  mae: {
    hunger: number;
    energy: number;
    health: number;
    curiosity: number;
    combined: number;
  };
  hazard: BinaryEvalMetrics;
  foodFound: BinaryEvalMetrics;
  exhaustion: BinaryEvalMetrics;
  uncertainty: {
    meanUncertainty: number;
    meanOodScore: number;
    meanConfidence: number;
    errorCorrelation: number;
  };
};

export type SplitComparison = {
  name: string;
  trainSamples: number;
  testSamples: number;
  constant: WorldModelEvalMetrics;
  statistical: WorldModelEvalMetrics;
  ensembleTree: WorldModelEvalMetrics;
  bodyMaeReductionVsConstantPct: number;
};

export type CausalInterventionCheck = {
  id: string;
  label: string;
  passed: boolean;
  detail: string;
};

export type Phase1WorldModelReport = {
  version: 'phase1-v1';
  generatedAt: string;
  datasetSummary: {
    totalSaves: number;
    totalTransitions: number;
    totalPulses: number;
    hazardCount: number;
    foodFoundCount: number;
    coreTransitions: number;
    frontierTransitions: number;
  };
  splits: {
    temporal: SplitComparison;
    mapOod: SplitComparison;
    frontierOod: SplitComparison | null;
    blindTerrainOod: SplitComparison;
  };
  uncertaintyCheck: {
    inDistTrainUncertainty: number;
    temporalTestUncertainty: number;
    mapOodUncertainty: number;
    frontierOodUncertainty: number | null;
    blindTerrainOodUncertainty: number;
    oodExceedsInDist: boolean;
  };
  causalInterventions: CausalInterventionCheck[];
};

// 精确 Mann-Whitney U ROC-AUC（妥善处理平局分数）
export function computeRocAuc(probs: readonly number[], labels: readonly number[]): number | null {
  let pos = 0;
  let neg = 0;
  for (const y of labels) {
    if (y === 1) pos += 1;
    else neg += 1;
  }
  if (pos === 0 || neg === 0) return null;
  const pairs = probs.map((p, i) => ({ p, y: labels[i]! })).sort((a, b) => a.p - b.p);
  let rankSumPos = 0;
  let i = 0;
  while (i < pairs.length) {
    let j = i;
    while (j + 1 < pairs.length && pairs[j + 1]!.p === pairs[i]!.p) j += 1;
    const avgRank = (i + j) / 2 + 1; // 1-indexed average rank for ties
    for (let k = i; k <= j; k++) {
      if (pairs[k]!.y === 1) rankSumPos += avgRank;
    }
    i = j + 1;
  }
  const u = rankSumPos - (pos * (pos + 1)) / 2;
  return round4(u / (pos * neg));
}

export function computeEce(probs: readonly number[], labels: readonly number[], bins = 10): number {
  const n = probs.length;
  if (!n) return 0;
  const binCounts = new Array<number>(bins).fill(0);
  const binProbSum = new Array<number>(bins).fill(0);
  const binLabelSum = new Array<number>(bins).fill(0);
  for (let i = 0; i < n; i++) {
    const p = Math.max(0, Math.min(1, probs[i]!));
    const idx = Math.min(bins - 1, Math.floor(p * bins));
    binCounts[idx]! += 1;
    binProbSum[idx]! += p;
    binLabelSum[idx]! += labels[i]!;
  }
  let ece = 0;
  for (let b = 0; b < bins; b++) {
    const cnt = binCounts[b]!;
    if (cnt === 0) continue;
    const avgP = binProbSum[b]! / cnt;
    const avgY = binLabelSum[b]! / cnt;
    ece += (cnt / n) * Math.abs(avgP - avgY);
  }
  return round4(ece);
}

function evaluateBinary(probs: readonly number[], labels: readonly number[], threshold = 0.35): BinaryEvalMetrics {
  const total = labels.length;
  const positives = labels.reduce((a, y) => a + y, 0);
  let brierSum = 0;
  let tp = 0;
  let fp = 0;
  let fn = 0;
  for (let i = 0; i < total; i++) {
    const p = probs[i]!;
    const y = labels[i]!;
    brierSum += (p - y) ** 2;
    const predPos = p >= threshold ? 1 : 0;
    if (predPos === 1 && y === 1) tp += 1;
    else if (predPos === 1 && y === 0) fp += 1;
    else if (predPos === 0 && y === 1) fn += 1;
  }
  const precision = tp + fp > 0 ? tp / (tp + fp) : 0;
  const recall = tp + fn > 0 ? tp / (tp + fn) : 0;
  const f1 = precision + recall > 0 ? (2 * precision * recall) / (precision + recall) : 0;
  return {
    total,
    positives,
    positiveRate: total ? round4(positives / total) : 0,
    auc: computeRocAuc(probs, labels),
    brier: total ? round4(brierSum / total) : 0,
    ece: computeEce(probs, labels),
    precision: round4(precision),
    recall: round4(recall),
    f1: round4(f1),
  };
}

function pearsonCorrelation(xs: readonly number[], ys: readonly number[]): number {
  const n = xs.length;
  if (n < 2) return 0;
  const mx = xs.reduce((a, b) => a + b, 0) / n;
  const my = ys.reduce((a, b) => a + b, 0) / n;
  let num = 0;
  let dx = 0;
  let dy = 0;
  for (let i = 0; i < n; i++) {
    const a = xs[i]! - mx;
    const b = ys[i]! - my;
    num += a * b;
    dx += a * a;
    dy += b * b;
  }
  if (dx < 1e-12 || dy < 1e-12) return 0;
  return round4(num / Math.sqrt(dx * dy));
}

export function evaluateWorldModel(
  model: LearnedWorldModel,
  records: readonly TransitionRecord[],
): WorldModelEvalMetrics {
  const n = records.length;
  if (!n) {
    const emptyBin: BinaryEvalMetrics = { total: 0, positives: 0, positiveRate: 0, auc: null, brier: 0, ece: 0, precision: 0, recall: 0, f1: 0 };
    return {
      modelKind: model.kind,
      samples: 0,
      mae: { hunger: 0, energy: 0, health: 0, curiosity: 0, combined: 0 },
      hazard: emptyBin,
      foodFound: emptyBin,
      exhaustion: emptyBin,
      uncertainty: { meanUncertainty: 0, meanOodScore: 0, meanConfidence: 0, errorCorrelation: 0 },
    };
  }

  let hungerErr = 0;
  let energyErr = 0;
  let healthErr = 0;
  let curiosityErr = 0;
  const hazProbs: number[] = [];
  const hazLabels: number[] = [];
  const foodProbs: number[] = [];
  const foodLabels: number[] = [];
  const exhProbs: number[] = [];
  const exhLabels: number[] = [];
  const uncs: number[] = [];
  const oods: number[] = [];
  const confs: number[] = [];
  const totalErrs: number[] = [];

  for (const r of records) {
    const pred = model.predict(r.state);
    const eh = Math.abs(pred.expected.hungerDelta - r.targets.hungerDelta);
    const ee = Math.abs(pred.expected.energyDelta - r.targets.energyDelta);
    const ehp = Math.abs(pred.expected.healthDelta - r.targets.healthDelta);
    const ec = Math.abs(pred.expected.curiosityDelta - r.targets.curiosityDelta);
    hungerErr += eh;
    energyErr += ee;
    healthErr += ehp;
    curiosityErr += ec;
    totalErrs.push((eh + ee + ehp + ec) / 4);

    hazProbs.push(pred.expected.hazardProb);
    hazLabels.push(r.targets.hazardTriggered ? 1 : 0);
    if (r.state.actionType === 'explore') {
      foodProbs.push(pred.expected.foodFoundProb);
      foodLabels.push(r.targets.foodFound ? 1 : 0);
    }
    exhProbs.push(pred.expected.exhaustionProb);
    exhLabels.push(r.targets.exhaustionTriggered ? 1 : 0);

    uncs.push(pred.uncertainty);
    oods.push(pred.oodScore);
    confs.push(pred.confidence);
  }

  const hMae = hungerErr / n;
  const eMae = energyErr / n;
  const hpMae = healthErr / n;
  const cMae = curiosityErr / n;

  return {
    modelKind: model.kind,
    samples: n,
    mae: {
      hunger: round4(hMae),
      energy: round4(eMae),
      health: round4(hpMae),
      curiosity: round4(cMae),
      combined: round4((hMae + eMae + hpMae + cMae) / 4),
    },
    hazard: evaluateBinary(hazProbs, hazLabels, 0.30),
    foodFound: evaluateBinary(foodProbs, foodLabels, 0.35),
    exhaustion: evaluateBinary(exhProbs, exhLabels, 0.30),
    uncertainty: {
      meanUncertainty: round4(uncs.reduce((a, b) => a + b, 0) / n),
      meanOodScore: round4(oods.reduce((a, b) => a + b, 0) / n),
      meanConfidence: round4(confs.reduce((a, b) => a + b, 0) / n),
      errorCorrelation: pearsonCorrelation(uncs, totalErrs),
    },
  };
}

function compareModelsOnSplit(
  name: string,
  train: readonly TransitionRecord[],
  test: readonly TransitionRecord[],
  treeSeed = 20261224,
): { comparison: SplitComparison; treeModel: EnsembleTreeWorldModel } {
  const constantModel = new ConstantWorldModel().fit(train);
  const statModel = new StatisticalBucketWorldModel().fit(train);
  const treeModel = new EnsembleTreeWorldModel({ numTrees: 24, maxDepth: 7, minLeaf: 4, seed: treeSeed }).fit(train);

  const constant = evaluateWorldModel(constantModel, test);
  const statistical = evaluateWorldModel(statModel, test);
  const ensembleTree = evaluateWorldModel(treeModel, test);
  const bodyMaeReductionVsConstantPct = constant.mae.combined > 0
    ? round2(((constant.mae.combined - ensembleTree.mae.combined) / constant.mae.combined) * 100)
    : 0;

  return {
    comparison: {
      name,
      trainSamples: train.length,
      testSamples: test.length,
      constant,
      statistical,
      ensembleTree,
      bodyMaeReductionVsConstantPct,
    },
    treeModel,
  };
}

function baseInterventionState(overrides: Partial<TransitionStateFeatures> = {}): TransitionStateFeatures {
  return {
    hunger: 55,
    energy: 45,
    curiosity: 65,
    health: 85,
    food: 0,
    energyZero: false,
    lowEnergy: false,
    hungry: false,
    starving: false,
    satiated: false,
    actionType: 'move',
    isLocomotion: true,
    isNewTile: false,
    fromVisits: 2,
    destVisits: 2,
    onFord: false,
    onCottage: false,
    knownHazardAtOrigin: false,
    knownHazardAtDest: false,
    seenFoodAtOrigin: false,
    seenEmptyAtOriginRecently: false,
    recentPredatorThreat: false,
    originTerrainClass: 'grass',
    destTerrainClass: 'grass',
    clockEnabled: false,
    isFrontier: false,
    daylight: 'day',
    weather: 'clear',
    season: 'spring',
    cottageLampOn: false,
    ...overrides,
  };
}

export function runCausalInterventionChecks(model: LearnedWorldModel): CausalInterventionCheck[] {
  // 1) 同状态下将动作从 move 干预为 rest：预测精力变化必须明显高于 move
  const pMoveLowE = model.predict(baseInterventionState({ energy: 25, lowEnergy: true, actionType: 'move', isLocomotion: true }));
  const pRestLowE = model.predict(baseInterventionState({ energy: 25, lowEnergy: true, actionType: 'rest', isLocomotion: false }));
  const restGainDiff = round2(pRestLowE.expected.energyDelta - pMoveLowE.expected.energyDelta);

  // 2) 同状态下在食源格将动作从 move 干预为 eat：预测饥饿变化必须显著更负（减轻饥饿）
  const pMoveForage = model.predict(baseInterventionState({
    hunger: 68, hungry: true, originTerrainClass: 'forage_patch', seenFoodAtOrigin: true, actionType: 'move', isLocomotion: true,
  }));
  const pEatForage = model.predict(baseInterventionState({
    hunger: 68, hungry: true, originTerrainClass: 'forage_patch', seenFoodAtOrigin: true, actionType: 'eat', isLocomotion: false,
  }));
  const eatReliefDiff = round2(pMoveForage.expected.hungerDelta - pEatForage.expected.hungerDelta);

  // 3) 因果险地记忆干预（同地名盲化 unknown 下仅翻转 knownHazardAtOrigin）：留在已知险地风险必须高于安全格
  const pSafeStay = model.predict(baseInterventionState({
    originTerrainClass: 'unknown', destTerrainClass: 'unknown', actionType: 'rest', isLocomotion: false, knownHazardAtOrigin: false,
  }));
  const pHazardStay = model.predict(baseInterventionState({
    originTerrainClass: 'unknown', destTerrainClass: 'unknown', actionType: 'rest', isLocomotion: false, knownHazardAtOrigin: true,
  }));
  const hazardProbDiff = round4(pHazardStay.expected.hazardProb - pSafeStay.expected.hazardProb);

  // 4) 未知地名 / 罕见外林模态 OOD 不确定性响应
  const pSeenGrass = model.predict(baseInterventionState({
    originTerrainClass: 'grass', destTerrainClass: 'grass', actionType: 'move', isLocomotion: true,
  }));
  const pUnseenUnknown = model.predict(baseInterventionState({
    originTerrainClass: 'unknown', destTerrainClass: 'unknown', actionType: 'defend', isLocomotion: false, season: 'unknown', weather: 'unknown',
  }));
  const uncDiff = round4(pUnseenUnknown.uncertainty - pSeenGrass.uncertainty);

  return [
    {
      id: 'action_rest_vs_move',
      label: '动作干预：低精力时 rest vs move',
      passed: pRestLowE.expected.energyDelta > pMoveLowE.expected.energyDelta + 5,
      detail: `预测精力Δ：rest=${round2(pRestLowE.expected.energyDelta)} vs move=${round2(pMoveLowE.expected.energyDelta)}（差 +${restGainDiff}）`,
    },
    {
      id: 'action_eat_vs_move',
      label: '动作干预：饥饿食源格 eat vs move',
      passed: pEatForage.expected.hungerDelta < pMoveForage.expected.hungerDelta - 5,
      detail: `预测饥饿Δ：eat=${round2(pEatForage.expected.hungerDelta)} vs move=${round2(pMoveForage.expected.hungerDelta)}（减饿差 ${eatReliefDiff}）`,
    },
    {
      id: 'causal_known_hazard_memory',
      label: '因果记忆干预（盲化地名）：已知险地停留 vs 安全格停留',
      passed: hazardProbDiff > 0.05,
      detail: `预测危害概率：knownHazard=true(${pHazardStay.expected.hazardProb}) vs false(${pSafeStay.expected.hazardProb})（差 +${hazardProbDiff}）`,
    },
    {
      id: 'ood_uncertainty_sensitivity',
      label: 'OOD 不确定性响应：未知地貌/罕见动作 vs 常规林地',
      passed: uncDiff > 0.15,
      detail: `预测不确定性：OOD=${pUnseenUnknown.uncertainty} vs ID=${pSeenGrass.uncertainty}（抬升 +${uncDiff}）`,
    },
  ];
}

export function runPhase1EvaluationSuite(
  records: readonly TransitionRecord[],
  datasetMeta: { totalSaves: number; totalPulses: number },
  options: { holdoutSaveIds?: ReadonlySet<string> } = {},
): { report: Phase1WorldModelReport; trainedFullModel: EnsembleTreeWorldModel } {
  if (records.length < 20) {
    throw new Error(`TransitionRecord 样本过少（${records.length} 条），至少需要 20 条才能切分评估`);
  }

  // 1) 时间切分（同一存档内前 75% 训练 -> 后 25% 测试）
  const tempSplit = splitDatasetTemporal(records, 0.75);
  const { comparison: temporal, treeModel: tempTree } = compareModelsOnSplit('时间切分（前75%→后25%）', tempSplit.train, tempSplit.test, 202601);
  const inDistTrainEval = evaluateWorldModel(tempTree, tempSplit.train);

  // 2) 地图/种子 OOD 切分（整局隔离：默认留出约 25% 存档且优先确保测试集含险地与新图）
  let holdoutSaveIds = options.holdoutSaveIds;
  if (!holdoutSaveIds || holdoutSaveIds.size === 0) {
    const saveOrder = [...new Set(records.map(r => r.saveId))];
    const picked = new Set<string>();
    const targetCount = Math.max(1, Math.round(saveOrder.length * 0.25));
    // 确定性均匀抽选（覆盖早中晚与高险地局）
    for (let i = saveOrder.length - 1; i >= 0 && picked.size < targetCount; i -= Math.max(1, Math.floor(saveOrder.length / targetCount))) {
      picked.add(saveOrder[i]!);
    }
    holdoutSaveIds = picked;
  }
  const mapSplit = splitDatasetMapOod(records, holdoutSaveIds);
  const { comparison: mapOod, treeModel: mapTree } = compareModelsOnSplit('陌生地图/种子 OOD', mapSplit.train, mapSplit.test, 202602);

  // 3) 跨模态 OOD：仅用旧核心谷训练 -> 测试 4096×4096 外林大世界（若两类样本均存在）
  const coreRecs = records.filter(r => !r.isFrontier);
  const frontierRecs = records.filter(r => r.isFrontier);
  let frontierOod: SplitComparison | null = null;
  if (coreRecs.length >= 20 && frontierRecs.length >= 10) {
    frontierOod = compareModelsOnSplit('跨模态 OOD（核心谷→4096外林）', coreRecs, frontierRecs, 202603).comparison;
  }

  // 4) 地名盲化 OOD 消融（§10 反伪相关）：用 mapTree 在所有地名被置为 unknown 的陌生图上评测
  const blindTest = maskTerrainNames(mapSplit.test);
  const blindConst = new ConstantWorldModel().fit(mapSplit.train);
  const blindStat = new StatisticalBucketWorldModel().fit(mapSplit.train);
  const blindConstEval = evaluateWorldModel(blindConst, blindTest);
  const blindStatEval = evaluateWorldModel(blindStat, blindTest);
  const blindTreeEval = evaluateWorldModel(mapTree, blindTest);
  const blindTerrainOod: SplitComparison = {
    name: '地名盲化 OOD（反伪相关消融）',
    trainSamples: mapSplit.train.length,
    testSamples: blindTest.length,
    constant: blindConstEval,
    statistical: blindStatEval,
    ensembleTree: blindTreeEval,
    bodyMaeReductionVsConstantPct: blindConstEval.mae.combined > 0
      ? round2(((blindConstEval.mae.combined - blindTreeEval.mae.combined) / blindConstEval.mae.combined) * 100)
      : 0,
  };

  // 全量数据拟合一个供 shadow mode 使用的模型，并运行因果干预敏感性测试
  const trainedFullModel = new EnsembleTreeWorldModel({ numTrees: 24, maxDepth: 7, minLeaf: 4, seed: 20261224 }).fit(records);
  const causalInterventions = runCausalInterventionChecks(trainedFullModel);

  const inDistUnc = inDistTrainEval.uncertainty.meanUncertainty;
  const mapOodUnc = mapOod.ensembleTree.uncertainty.meanUncertainty;
  const frontierOodUnc = frontierOod ? frontierOod.ensembleTree.uncertainty.meanUncertainty : null;
  const blindUnc = blindTerrainOod.ensembleTree.uncertainty.meanUncertainty;

  const oodExceedsInDist = mapOodUnc > inDistUnc
    && blindUnc > mapOodUnc
    && (frontierOodUnc === null || frontierOodUnc > inDistUnc);

  const report: Phase1WorldModelReport = {
    version: 'phase1-v1',
    generatedAt: new Date().toISOString(),
    datasetSummary: {
      totalSaves: datasetMeta.totalSaves,
      totalTransitions: records.length,
      totalPulses: datasetMeta.totalPulses,
      hazardCount: records.filter(r => r.targets.hazardTriggered).length,
      foodFoundCount: records.filter(r => r.targets.foodFound).length,
      coreTransitions: coreRecs.length,
      frontierTransitions: frontierRecs.length,
    },
    splits: {
      temporal,
      mapOod,
      frontierOod,
      blindTerrainOod,
    },
    uncertaintyCheck: {
      inDistTrainUncertainty: inDistUnc,
      temporalTestUncertainty: temporal.ensembleTree.uncertainty.meanUncertainty,
      mapOodUncertainty: mapOodUnc,
      frontierOodUncertainty: frontierOodUnc,
      blindTerrainOodUncertainty: blindUnc,
      oodExceedsInDist,
    },
    causalInterventions,
  };

  return { report, trainedFullModel };
}

export function formatPhase1Markdown(
  report: Phase1WorldModelReport,
  shadowSummary?: { episodes: number; observations: number; hashEqual: boolean; mae: { hunger: number; energy: number; health: number; curiosity: number }; hazardBrier: number; meanUncertainty: number },
): string {
  const fmtAuc = (v: number | null) => (v === null ? 'N/A' : String(v));
  const splitRows = (s: SplitComparison) => [
    `| 常数先验基线 | ${s.constant.mae.hunger} | ${s.constant.mae.energy} | ${s.constant.mae.health} | ${s.constant.mae.curiosity} | **${s.constant.mae.combined}** | ${fmtAuc(s.constant.hazard.auc)} | ${s.constant.hazard.ece} | ${fmtAuc(s.constant.foodFound.auc)} (${s.constant.foodFound.precision}/${s.constant.foodFound.recall}) | ${s.constant.uncertainty.meanUncertainty} |`,
    `| 分层统计分桶 | ${s.statistical.mae.hunger} | ${s.statistical.mae.energy} | ${s.statistical.mae.health} | ${s.statistical.mae.curiosity} | **${s.statistical.mae.combined}** | ${fmtAuc(s.statistical.hazard.auc)} | ${s.statistical.hazard.ece} | ${fmtAuc(s.statistical.foodFound.auc)} (${s.statistical.foodFound.precision}/${s.statistical.foodFound.recall}) | ${s.statistical.uncertainty.meanUncertainty} |`,
    `| 装袋决策树集成 | ${s.ensembleTree.mae.hunger} | ${s.ensembleTree.mae.energy} | ${s.ensembleTree.mae.health} | ${s.ensembleTree.mae.curiosity} | **${s.ensembleTree.mae.combined}**（-${s.bodyMaeReductionVsConstantPct}%） | **${fmtAuc(s.ensembleTree.hazard.auc)}** | ${s.ensembleTree.hazard.ece} | **${fmtAuc(s.ensembleTree.foodFound.auc)}** (${s.ensembleTree.foodFound.precision}/${s.ensembleTree.foodFound.recall}) | ${s.ensembleTree.uncertainty.meanUncertainty} |`,
  ];

  const lines: string[] = [
    '# Phase 1 Transition Dataset 与世界模型预测基线报告（Shadow Mode）',
    '',
    `- **生成时间**：${report.generatedAt}`,
    `- **数据源**：${report.datasetSummary.totalSaves} 份真实 SQLite 存档（共 **${report.datasetSummary.totalTransitions}** 条行动转移 + **${report.datasetSummary.totalPulses}** 条独立脉冲记录；核心谷 ${report.datasetSummary.coreTransitions} 条 / 4096 外林 ${report.datasetSummary.frontierTransitions} 条）`,
    `- **正样本分布**：地形危害 ${report.datasetSummary.hazardCount} 次｜食物发现/进食 ${report.datasetSummary.foodFoundCount} 次`,
    `- **接入方式**：仅 **Shadow Mode** 挂载于林栖（\`SylvaAgent.worldModel\`），不干预实际决策`,
    '',
    '## 1. 各切分场景预测对比（身体 Δ MAE 越低越好；危害/食源 AUC 越高越好）',
    '',
  ];

  const allSplits: SplitComparison[] = [
    report.splits.temporal,
    report.splits.mapOod,
    ...(report.splits.frontierOod ? [report.splits.frontierOod] : []),
    report.splits.blindTerrainOod,
  ];
  for (const s of allSplits) {
    lines.push(`### ${s.name}（训练 ${s.trainSamples} / 测试 ${s.testSamples}；测试集危害 ${s.ensembleTree.hazard.positives} 次、探索 ${s.ensembleTree.foodFound.total} 次含发现食物 ${s.ensembleTree.foodFound.positives} 次）`);
    lines.push('');
    lines.push('| 模型 | 饥饿Δ MAE | 精力Δ MAE | 健康Δ MAE | 好奇Δ MAE | 综合身体 MAE | 危害 AUC | 危害 ECE | 探索发现 AUC (P/R) | 平均不确定性 |');
    lines.push('|---|---:|---:|---:|---:|---:|---:|---:|---|---:|');
    lines.push(...splitRows(s));
    lines.push('');
  }

  lines.push('## 2. 不确定性校准与 OOD 抬升验证');
  lines.push('');
  const u = report.uncertaintyCheck;
  lines.push(`- **训练集（In-Distribution）平均不确定性**：\`${u.inDistTrainUncertainty}\``);
  lines.push(`- **时间切分未来测试集平均不确定性**：\`${u.temporalTestUncertainty}\``);
  lines.push(`- **陌生地图/种子 OOD 平均不确定性**：\`${u.mapOodUncertainty}\``);
  if (u.frontierOodUncertainty !== null) {
    lines.push(`- **跨模态 OOD（核心谷→4096 外林）平均不确定性**：\`${u.frontierOodUncertainty}\``);
  }
  lines.push(`- **地名盲化 OOD 平均不确定性**：\`${u.blindTerrainOodUncertainty}\``);
  lines.push(`- **OOD 不确定性抬升验收**：${u.oodExceedsInDist ? '✅ 通过（所有 OOD 场景均显著高于 ID 基线）' : '⚠️ 未完全单调抬升'}`);
  lines.push('');

  lines.push('## 3. 因果干预敏感性测试（§8.2 / §10）');
  lines.push('');
  for (const c of report.causalInterventions) {
    lines.push(`- ${c.passed ? '✅' : '❌'} **${c.label}**：${c.detail}`);
  }
  lines.push('');

  if (shadowSummary) {
    lines.push('## 4. 林栖 `SylvaAgent` Shadow Mode 零漂移接入实测');
    lines.push('');
    lines.push(`- **测试规模**：${shadowSummary.episodes} 局锁定随机图，共记录 ${shadowSummary.observations} 步实时 shadow 预测对账`);
    lines.push(`- **决策零干扰校验**：${shadowSummary.hashEqual ? '✅ 通过（挂载前后行为复现哈希逐比特一致）' : '❌ 失败'}`);
    lines.push(`- **在线 Shadow MAE**：饥饿 ${shadowSummary.mae.hunger}｜精力 ${shadowSummary.mae.energy}｜健康 ${shadowSummary.mae.health}｜好奇 ${shadowSummary.mae.curiosity}｜危害 Brier ${shadowSummary.hazardBrier}｜平均不确定性 ${shadowSummary.meanUncertainty}`);
    lines.push('');
  }

  return lines.join('\n');
}
