import { initialWorld, type World } from '../world/world.ts';
import { computeEce, computeRocAuc } from '../world-model/evaluate.ts';
import type { TransitionRecord } from '../world-model/types.ts';
import { PredictiveSelfModel } from './model.ts';

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export type SelfModelCalibrationMetrics = {
  samples: number;
  actualSuccessRate: number;
  naiveBrier: number;
  selfModelBrier: number;
  brierReductionPct: number;
  naiveEce: number;
  selfModelEce: number;
  failureRiskAuc: number | null;
  capabilityPearsonR: number;
  naivePearsonR: number;
  groupCalibration: Array<{
    group: string;
    samples: number;
    predictedSuccess: number;
    actualSuccess: number;
  }>;
};

function pearson(xs: readonly number[], ys: readonly number[]): number {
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

function transitionSucceeded(r: TransitionRecord): boolean {
  if (r.nextState.health <= 0) return false;
  if (r.targets.hazardTriggered || r.targets.exhaustionTriggered || r.targets.predatorHit) return false;
  if (r.effects?.visitor?.kind === 'startle') return false;
  if (r.action.type === 'rest') return r.nextState.energy > r.state.energy || r.state.energy >= 98;
  if (r.action.type === 'eat') return r.nextState.hunger < r.state.hunger || r.state.hunger < 10;
  if (r.action.type === 'explore') return r.targets.foodFound || r.state.hunger < 55;
  return true;
}

function synthProbeWorldForRecord(r: TransitionRecord): World {
  const terrainNameMap: Record<string, string> = {
    grass: '草地',
    cottage: '林间小屋',
    forage_patch: '林间浆果丛',
    wetland_bog: '低地泥沼',
    thorn_bramble: '棘刺灌丛',
    fungus_hollow: '阴湿蘑菇圈',
    pit_ground: '覆叶陷坑',
    refuge_cover: '树洞密丛',
    other_place: '林间坡地',
    unknown: '',
    water_ford: '浅水滩',
  };
  const origName = terrainNameMap[r.state.originTerrainClass] ?? '草地';
  const destName = terrainNameMap[r.state.destTerrainClass] ?? '草地';
  const ax = 4;
  const ay = 4;
  const dx = r.action.type === 'move' ? r.action.dx : r.action.type === 'sprint' ? r.action.dx * 2 : 0;
  const dy = r.action.type === 'move' ? r.action.dy : r.action.type === 'sprint' ? r.action.dy * 2 : 0;
  const places: Array<{ x: number; y: number; name: string; food: number; capacity: number }> = [];
  if (origName && origName !== '草地') {
    places.push({ x: ax, y: ay, name: origName, food: r.state.seenFoodAtOrigin ? 1 : 0, capacity: 1 });
  }
  if ((dx !== 0 || dy !== 0) && destName && destName !== '草地') {
    places.push({ x: ax + dx, y: ay + dy, name: destName, food: 0, capacity: 0 });
  }
  const w = initialWorld({
    width: 11,
    height: 11,
    places,
    agent: {
      name: '小鹿',
      x: ax,
      y: ay,
      hunger: r.state.hunger,
      energy: r.state.energy,
      curiosity: r.state.curiosity,
      food: r.state.food,
      health: r.state.health,
    },
  });
  w.environment = {
    daylight: r.state.daylight === 'unknown' ? 'day' : r.state.daylight,
    weather: r.state.weather === 'unknown' ? 'clear' : r.state.weather,
    season: r.state.season === 'unknown' ? 'spring' : r.state.season,
    wind: 'west',
    cottageLampOn: r.state.cottageLampOn,
    manualOverride: true,
  };
  return w;
}

// 评估预测性自我模型在留出未见轨迹上的能力校准、失败风险 AUC 与「自我判断 vs 实际能力」相关性（Phase 4 核心验收）。
export function evaluateSelfModelCalibration(
  trainRecords: readonly TransitionRecord[],
  testRecords: readonly TransitionRecord[],
): { metrics: SelfModelCalibrationMetrics; model: PredictiveSelfModel } {
  const model = new PredictiveSelfModel().fitFromTransitions(trainRecords);
  const trainPriorSuccess = trainRecords.length
    ? trainRecords.filter(transitionSucceeded).length / trainRecords.length
    : 0.8;

  const naiveProbs: number[] = [];
  const smProbs: number[] = [];
  const smFailRisks: number[] = [];
  const actualLabels: number[] = [];
  const failLabels: number[] = [];
  const groups = new Map<string, { sumPred: number; sumAct: number; n: number }>();

  let naiveBrierSum = 0;
  let smBrierSum = 0;

  for (const r of testRecords) {
    const w = synthProbeWorldForRecord(r);
    const assessed = model.assessAction(w, r.action, {
      knownHazardAtOrigin: r.state.knownHazardAtOrigin,
      knownHazardAtDest: r.state.knownHazardAtDest,
      isNewTile: r.state.isNewTile,
      wildlifeThreat: r.state.recentPredatorThreat,
    });
    const y = transitionSucceeded(r) ? 1 : 0;
    const isRiskFail = (r.targets.hazardTriggered || r.targets.exhaustionTriggered || r.targets.predatorHit) ? 1 : 0;

    naiveProbs.push(trainPriorSuccess);
    smProbs.push(assessed.predictedSuccessProb);
    smFailRisks.push(assessed.predictedFailureRisk);
    actualLabels.push(y);
    failLabels.push(isRiskFail);

    naiveBrierSum += (trainPriorSuccess - y) ** 2;
    smBrierSum += (assessed.predictedSuccessProb - y) ** 2;

    const eTag = r.state.energyZero ? 'e0' : r.state.lowEnergy ? 'elow' : 'eok';
    const tTag = r.state.isLocomotion ? r.state.destTerrainClass : r.state.originTerrainClass;
    const gKey = `${r.action.type}|${eTag}|${tTag}`;
    const g = groups.get(gKey) ?? { sumPred: 0, sumAct: 0, n: 0 };
    g.sumPred += assessed.predictedSuccessProb;
    g.sumAct += y;
    g.n += 1;
    groups.set(gKey, g);
  }

  const n = Math.max(1, testRecords.length);
  const naiveBrier = naiveBrierSum / n;
  const selfModelBrier = smBrierSum / n;

  const groupCalibration = [...groups.entries()]
    .filter(([, g]) => g.n >= 3)
    .map(([group, g]) => ({
      group,
      samples: g.n,
      predictedSuccess: round4(g.sumPred / g.n),
      actualSuccess: round4(g.sumAct / g.n),
    }))
    .sort((a, b) => b.samples - a.samples);

  // 分桶层面相关性（自我估计能力画像 vs 各场景真实成功率）与逐样本点双列相关性
  const capabilityPearsonR = groupCalibration.length >= 3
    ? pearson(groupCalibration.map(g => g.predictedSuccess), groupCalibration.map(g => g.actualSuccess))
    : pearson(smProbs, actualLabels);
  const naivePearsonR = pearson(naiveProbs, actualLabels);

  return {
    model,
    metrics: {
      samples: testRecords.length,
      actualSuccessRate: round4(actualLabels.reduce((a, b) => a + b, 0) / n),
      naiveBrier: round4(naiveBrier),
      selfModelBrier: round4(selfModelBrier),
      brierReductionPct: naiveBrier > 0 ? round4(((naiveBrier - selfModelBrier) / naiveBrier) * 100) : 0,
      naiveEce: computeEce(naiveProbs, actualLabels),
      selfModelEce: computeEce(smProbs, actualLabels),
      failureRiskAuc: computeRocAuc(smFailRisks, failLabels),
      capabilityPearsonR,
      naivePearsonR,
      groupCalibration: groupCalibration.slice(0, 12),
    },
  };
}
