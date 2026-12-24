import type {
  LearnedWorldModel,
  ObservableTerrainClass,
  TransitionRecord,
  TransitionStateFeatures,
  WorldModelPrediction,
} from './types.ts';

const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const round4 = (v: number) => Math.round(v * 10000) / 10000;

const ACTION_TYPES = ['move', 'sprint', 'rest', 'eat', 'explore', 'defend', 'gift'] as const;
const TERRAIN_CLASSES: readonly ObservableTerrainClass[] = [
  'grass', 'cottage', 'forage_patch', 'wetland_bog', 'thorn_bramble',
  'fungus_hollow', 'pit_ground', 'water_ford', 'refuge_cover', 'other_place', 'unknown',
];
const DAYLIGHTS = ['day', 'dusk', 'night', 'unknown'] as const;
const WEATHERS = ['clear', 'rain', 'snow', 'unknown'] as const;
const SEASONS = ['spring', 'summer', 'autumn', 'winter', 'unknown'] as const;

export const FEATURE_NAMES: readonly string[] = [
  'hunger', 'energy', 'curiosity', 'health', 'food',
  'energyZero', 'lowEnergy', 'hungry', 'starving', 'satiated',
  'isLocomotion', 'isNewTile', 'fromVisitsLog', 'destVisitsLog', 'onFord', 'onCottage',
  'knownHazardAtOrigin', 'knownHazardAtDest', 'seenFoodAtOrigin', 'seenEmptyAtOriginRecently', 'recentPredatorThreat',
  'clockEnabled', 'isFrontier', 'cottageLampOn',
  ...ACTION_TYPES.map(a => `act_${a}`),
  ...TERRAIN_CLASSES.map(t => `orig_${t}`),
  ...TERRAIN_CLASSES.map(t => `dest_${t}`),
  ...DAYLIGHTS.map(d => `day_${d}`),
  ...WEATHERS.map(w => `wea_${w}`),
  ...SEASONS.map(s => `sea_${s}`),
];

const CONTINUOUS_FEATURE_INDICES = [0, 1, 2, 3, 4, 12, 13] as const;

export function featurizeState(s: TransitionStateFeatures): number[] {
  const vec: number[] = [
    s.hunger,
    s.energy,
    s.curiosity,
    s.health,
    s.food,
    s.energyZero ? 1 : 0,
    s.lowEnergy ? 1 : 0,
    s.hungry ? 1 : 0,
    s.starving ? 1 : 0,
    s.satiated ? 1 : 0,
    s.isLocomotion ? 1 : 0,
    s.isNewTile ? 1 : 0,
    Math.log1p(Math.max(0, s.fromVisits)),
    Math.log1p(Math.max(0, s.destVisits)),
    s.onFord ? 1 : 0,
    s.onCottage ? 1 : 0,
    s.knownHazardAtOrigin ? 1 : 0,
    s.knownHazardAtDest ? 1 : 0,
    s.seenFoodAtOrigin ? 1 : 0,
    s.seenEmptyAtOriginRecently ? 1 : 0,
    s.recentPredatorThreat ? 1 : 0,
    s.clockEnabled ? 1 : 0,
    s.isFrontier ? 1 : 0,
    s.cottageLampOn ? 1 : 0,
  ];
  for (const a of ACTION_TYPES) vec.push(s.actionType === a ? 1 : 0);
  for (const t of TERRAIN_CLASSES) vec.push(s.originTerrainClass === t ? 1 : 0);
  for (const t of TERRAIN_CLASSES) vec.push(s.destTerrainClass === t ? 1 : 0);
  for (const d of DAYLIGHTS) vec.push(s.daylight === d ? 1 : 0);
  for (const w of WEATHERS) vec.push(s.weather === w ? 1 : 0);
  for (const se of SEASONS) vec.push(s.season === se ? 1 : 0);
  return vec;
}

// ---------------------------------------------------------------------------
// 1. 常数基线（ConstantWorldModel）：只预测训练集全局均值与全局先验概率
// ---------------------------------------------------------------------------

export class ConstantWorldModel implements LearnedWorldModel {
  readonly kind = 'constant';
  readonly version = '1.0';
  private meanHunger = 0;
  private meanEnergy = 0;
  private meanHealth = 0;
  private meanCuriosity = 0;
  private priorHazard = 0;
  private priorFood = 0;
  private priorExhaustion = 0;

  fit(records: readonly TransitionRecord[]): this {
    const n = Math.max(1, records.length);
    this.meanHunger = records.reduce((a, r) => a + r.targets.hungerDelta, 0) / n;
    this.meanEnergy = records.reduce((a, r) => a + r.targets.energyDelta, 0) / n;
    this.meanHealth = records.reduce((a, r) => a + r.targets.healthDelta, 0) / n;
    this.meanCuriosity = records.reduce((a, r) => a + r.targets.curiosityDelta, 0) / n;
    this.priorHazard = records.reduce((a, r) => a + (r.targets.hazardTriggered ? 1 : 0), 0) / n;
    this.priorFood = records.reduce((a, r) => a + (r.targets.foodFound ? 1 : 0), 0) / n;
    this.priorExhaustion = records.reduce((a, r) => a + (r.targets.exhaustionTriggered ? 1 : 0), 0) / n;
    return this;
  }

  predict(_state: TransitionStateFeatures): WorldModelPrediction {
    return {
      expected: {
        hungerDelta: round4(this.meanHunger),
        energyDelta: round4(this.meanEnergy),
        healthDelta: round4(this.meanHealth),
        curiosityDelta: round4(this.meanCuriosity),
        hazardProb: round4(this.priorHazard),
        foodFoundProb: round4(this.priorFood),
        exhaustionProb: round4(this.priorExhaustion),
      },
      confidence: 0.2,
      uncertainty: 0.8,
      oodScore: 0.5,
      horizon: 1,
      evidenceIds: ['prior'],
    };
  }
}

// ---------------------------------------------------------------------------
// 2. 分层条件统计基线（StatisticalBucketWorldModel）：经验贝叶斯回退平滑
// ---------------------------------------------------------------------------

type BucketStats = {
  count: number;
  sumHunger: number;
  sumEnergy: number;
  sumHealth: number;
  sumCuriosity: number;
  sumHazard: number;
  sumFood: number;
  sumExhaustion: number;
  sumEnergySq: number;
};

function emptyBucket(): BucketStats {
  return {
    count: 0,
    sumHunger: 0,
    sumEnergy: 0,
    sumHealth: 0,
    sumCuriosity: 0,
    sumHazard: 0,
    sumFood: 0,
    sumExhaustion: 0,
    sumEnergySq: 0,
  };
}

function addRecordToBucket(b: BucketStats, r: TransitionRecord): void {
  b.count += 1;
  b.sumHunger += r.targets.hungerDelta;
  b.sumEnergy += r.targets.energyDelta;
  b.sumHealth += r.targets.healthDelta;
  b.sumCuriosity += r.targets.curiosityDelta;
  b.sumHazard += r.targets.hazardTriggered ? 1 : 0;
  b.sumFood += r.targets.foodFound ? 1 : 0;
  b.sumExhaustion += r.targets.exhaustionTriggered ? 1 : 0;
  b.sumEnergySq += r.targets.energyDelta * r.targets.energyDelta;
}

function bucketKeys(s: TransitionStateFeatures): [string, string, string] {
  const eBin = s.energyZero ? '0' : s.energy <= 30 ? 'low' : s.energy >= 80 ? 'hi' : 'mid';
  const hBin = s.starving ? 'st' : s.hungry ? 'hu' : s.satiated ? 'sat' : 'ok';
  const k1 = `act=${s.actionType}`;
  const k2 = `${k1}|clk=${s.clockEnabled ? 1 : 0}|hO=${s.knownHazardAtOrigin ? 1 : 0}|hD=${s.knownHazardAtDest ? 1 : 0}|e=${eBin}`;
  const k3 = `${k2}|oT=${s.originTerrainClass}|dT=${s.destTerrainClass}|h=${hBin}|new=${s.isNewTile ? 1 : 0}|sf=${s.seenFoodAtOrigin ? 1 : 0}|fr=${s.isFrontier ? 1 : 0}`;
  return [k1, k2, k3];
}

export class StatisticalBucketWorldModel implements LearnedWorldModel {
  readonly kind = 'statistical-bucket';
  readonly version = '1.0';
  private global = emptyBucket();
  private l1 = new Map<string, BucketStats>();
  private l2 = new Map<string, BucketStats>();
  private l3 = new Map<string, BucketStats>();

  fit(records: readonly TransitionRecord[]): this {
    this.global = emptyBucket();
    this.l1.clear();
    this.l2.clear();
    this.l3.clear();
    const put = (map: Map<string, BucketStats>, k: string, r: TransitionRecord) => {
      let b = map.get(k);
      if (!b) { b = emptyBucket(); map.set(k, b); }
      addRecordToBucket(b, r);
    };
    for (const r of records) {
      addRecordToBucket(this.global, r);
      const [k1, k2, k3] = bucketKeys(r.state);
      put(this.l1, k1, r);
      put(this.l2, k2, r);
      put(this.l3, k3, r);
    }
    return this;
  }

  private blend(child: BucketStats | undefined, parentVal: number, field: keyof Omit<BucketStats, 'count' | 'sumEnergySq'>, priorStrength: number): number {
    if (!child || child.count === 0) return parentVal;
    return (child[field] + priorStrength * parentVal) / (child.count + priorStrength);
  }

  predict(state: TransitionStateFeatures): WorldModelPrediction {
    const [k1, k2, k3] = bucketKeys(state);
    const b1 = this.l1.get(k1);
    const b2 = this.l2.get(k2);
    const b3 = this.l3.get(k3);
    const gn = Math.max(1, this.global.count);

    const resolveField = (field: keyof Omit<BucketStats, 'count' | 'sumEnergySq'>) => {
      const p0 = this.global[field] / gn;
      const p1 = this.blend(b1, p0, field, 3);
      const p2 = this.blend(b2, p1, field, 4);
      return this.blend(b3, p2, field, 5);
    };

    const support3 = b3?.count ?? 0;
    const support2 = b2?.count ?? 0;
    const support1 = b1?.count ?? 0;
    const oodScore = clamp01(
      (support1 === 0 ? 0.45 : 0)
      + (support2 === 0 ? 0.30 : 0.15 / Math.sqrt(support2 + 1))
      + (support3 === 0 ? 0.25 : 0.15 / Math.sqrt(support3 + 1)),
    );
    const uncertainty = clamp01(0.15 + 0.85 * oodScore);
    return {
      expected: {
        hungerDelta: round4(resolveField('sumHunger')),
        energyDelta: round4(resolveField('sumEnergy')),
        healthDelta: round4(resolveField('sumHealth')),
        curiosityDelta: round4(resolveField('sumCuriosity')),
        hazardProb: round4(clamp01(resolveField('sumHazard'))),
        foodFoundProb: round4(clamp01(resolveField('sumFood'))),
        exhaustionProb: round4(clamp01(resolveField('sumExhaustion'))),
      },
      confidence: round4(1 - uncertainty),
      uncertainty: round4(uncertainty),
      oodScore: round4(oodScore),
      horizon: 1,
      evidenceIds: [support3 > 0 ? `b3:${support3}` : support2 > 0 ? `b2:${support2}` : `b1:${support1}`],
    };
  }
}

// ---------------------------------------------------------------------------
// 3. 随机森林 / 装袋 CART 决策树集成（EnsembleTreeWorldModel）
//    兼顾非线性交互、可解释性、确定性可序列化，以及原理化的 OOD 与不确定性估计
// ---------------------------------------------------------------------------

type CartLeaf = {
  leaf: true;
  value: number;
  count: number;
  variance: number;
};

type CartSplit = {
  leaf: false;
  feature: number;
  threshold: number;
  left: CartNode;
  right: CartNode;
};

type CartNode = CartLeaf | CartSplit;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function buildCartTree(
  X: readonly number[][],
  y: readonly number[],
  indices: number[],
  opts: { maxDepth: number; minLeaf: number; mtry: number; prior: number; laplaceAlpha: number },
  rand: () => number,
  depth = 0,
): CartNode {
  const n = indices.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += y[indices[i]!]!;
  const rawMean = n > 0 ? sum / n : opts.prior;
  let sse = 0;
  for (let i = 0; i < n; i++) {
    const d = y[indices[i]!]! - rawMean;
    sse += d * d;
  }
  const variance = n > 0 ? sse / n : 0;
  const smoothedValue = opts.laplaceAlpha > 0
    ? (sum + opts.laplaceAlpha * opts.prior) / (n + opts.laplaceAlpha)
    : rawMean;

  if (depth >= opts.maxDepth || n < opts.minLeaf * 2 || variance < 1e-7) {
    return { leaf: true, value: smoothedValue, count: n, variance };
  }

  const numFeatures = X[0]!.length;
  // 随机抽取 mtry 个候选特征（无放回）
  const featPool = Array.from({ length: numFeatures }, (_, i) => i);
  const k = Math.min(opts.mtry, numFeatures);
  for (let i = 0; i < k; i++) {
    const j = i + Math.floor(rand() * (numFeatures - i));
    const tmp = featPool[i]!;
    featPool[i] = featPool[j]!;
    featPool[j] = tmp;
  }

  let bestFeature = -1;
  let bestThreshold = 0;
  let bestGain = 1e-6;
  let bestLeft: number[] = [];
  let bestRight: number[] = [];

  for (let fi = 0; fi < k; fi++) {
    const f = featPool[fi]!;
    // 收集当前节点下该特征的有序唯一值（最多采样 16 个切分点，加速连续特征分裂）
    const vals = new Array<number>(n);
    for (let i = 0; i < n; i++) vals[i] = X[indices[i]!]![f]!;
    const uniq = [...new Set(vals)].sort((a, b) => a - b);
    if (uniq.length <= 1) continue;

    const thresholds: number[] = [];
    if (uniq.length <= 16) {
      for (let i = 0; i < uniq.length - 1; i++) {
        thresholds.push((uniq[i]! + uniq[i + 1]!) * 0.5);
      }
    } else {
      for (let q = 1; q <= 12; q++) {
        const idx = Math.floor((q * uniq.length) / 13);
        const nextIdx = Math.min(uniq.length - 1, idx + 1);
        thresholds.push((uniq[idx]! + uniq[nextIdx]!) * 0.5);
      }
    }

    for (const thr of thresholds) {
      let lSum = 0;
      let lCnt = 0;
      let rSum = 0;
      let rCnt = 0;
      for (let i = 0; i < n; i++) {
        const idx = indices[i]!;
        const v = X[idx]![f]!;
        const target = y[idx]!;
        if (v <= thr) {
          lSum += target;
          lCnt += 1;
        } else {
          rSum += target;
          rCnt += 1;
        }
      }
      if (lCnt < opts.minLeaf || rCnt < opts.minLeaf) continue;
      // 最小化 SSE 等价于最大化 (lSum^2 / lCnt + rSum^2 / rCnt - sum^2 / n)
      const gain = (lSum * lSum) / lCnt + (rSum * rSum) / rCnt - (sum * sum) / n;
      if (gain > bestGain) {
        bestGain = gain;
        bestFeature = f;
        bestThreshold = thr;
      }
    }
  }

  if (bestFeature < 0) {
    return { leaf: true, value: smoothedValue, count: n, variance };
  }

  bestLeft = [];
  bestRight = [];
  for (let i = 0; i < n; i++) {
    const idx = indices[i]!;
    if (X[idx]![bestFeature]! <= bestThreshold) bestLeft.push(idx);
    else bestRight.push(idx);
  }
  if (bestLeft.length < opts.minLeaf || bestRight.length < opts.minLeaf) {
    return { leaf: true, value: smoothedValue, count: n, variance };
  }

  return {
    leaf: false,
    feature: bestFeature,
    threshold: bestThreshold,
    left: buildCartTree(X, y, bestLeft, opts, rand, depth + 1),
    right: buildCartTree(X, y, bestRight, opts, rand, depth + 1),
  };
}

function queryCartTree(node: CartNode, x: readonly number[]): CartLeaf {
  let cur = node;
  while (!cur.leaf) {
    cur = x[cur.feature]! <= cur.threshold ? cur.left : cur.right;
  }
  return cur;
}

type ForestTargetKey =
  | 'hungerDelta'
  | 'energyDelta'
  | 'healthDelta'
  | 'curiosityDelta'
  | 'hazardProb'
  | 'foodFoundProb'
  | 'exhaustionProb';

type TrainingDistributionStats = {
  totalSamples: number;
  continuousMeans: number[];
  continuousStds: number[];
  seenFrontiers: number[];
  seenClocks: number[];
  seenOriginTerrains: Record<string, number>;
  seenDestTerrains: Record<string, number>;
  seenActionTerrainPairs: Record<string, number>;
  seenRegimes: Record<string, number>;
  targetScales: Record<ForestTargetKey, number>;
};

export type EnsembleTreeModelOptions = {
  numTrees?: number;
  maxDepth?: number;
  minLeaf?: number;
  seed?: number;
};

export type SerializedEnsembleTreeModel = {
  kind: 'ensemble-tree';
  version: string;
  options: Required<EnsembleTreeModelOptions>;
  forests: Record<ForestTargetKey, CartNode[]>;
  stats: TrainingDistributionStats;
};

export class EnsembleTreeWorldModel implements LearnedWorldModel {
  readonly kind = 'ensemble-tree';
  readonly version = '1.0';
  private readonly options: Required<EnsembleTreeModelOptions>;
  private forests: Record<ForestTargetKey, CartNode[]> = {
    hungerDelta: [],
    energyDelta: [],
    healthDelta: [],
    curiosityDelta: [],
    hazardProb: [],
    foodFoundProb: [],
    exhaustionProb: [],
  };
  private stats: TrainingDistributionStats | null = null;

  constructor(options: EnsembleTreeModelOptions = {}) {
    this.options = {
      numTrees: options.numTrees ?? 24,
      maxDepth: options.maxDepth ?? 7,
      minLeaf: options.minLeaf ?? 4,
      seed: options.seed ?? 20261224,
    };
  }

  fit(records: readonly TransitionRecord[]): this {
    if (!records.length) throw new Error('训练 TransitionRecord 不能为空');
    const X = records.map(r => featurizeState(r.state));
    const n = records.length;
    const d = X[0]!.length;
    const mtry = Math.max(6, Math.round(Math.sqrt(d) * 1.6));

    const continuousMeans: number[] = [];
    const continuousStds: number[] = [];
    for (const idx of CONTINUOUS_FEATURE_INDICES) {
      let mean = 0;
      for (let i = 0; i < n; i++) mean += X[i]![idx]!;
      mean /= n;
      let v = 0;
      for (let i = 0; i < n; i++) {
        const diff = X[i]![idx]! - mean;
        v += diff * diff;
      }
      continuousMeans.push(mean);
      continuousStds.push(Math.sqrt(v / n) + 1e-3);
    }

    const seenFrontiersSet = new Set<number>();
    const seenClocksSet = new Set<number>();
    const seenOriginTerrains: Record<string, number> = {};
    const seenDestTerrains: Record<string, number> = {};
    const seenActionTerrainPairs: Record<string, number> = {};
    const seenRegimes: Record<string, number> = {};

    for (const r of records) {
      const s = r.state;
      seenFrontiersSet.add(s.isFrontier ? 1 : 0);
      seenClocksSet.add(s.clockEnabled ? 1 : 0);
      seenOriginTerrains[s.originTerrainClass] = (seenOriginTerrains[s.originTerrainClass] || 0) + 1;
      seenDestTerrains[s.destTerrainClass] = (seenDestTerrains[s.destTerrainClass] || 0) + 1;
      const atKey = `${s.actionType}|${s.originTerrainClass}|${s.destTerrainClass}`;
      seenActionTerrainPairs[atKey] = (seenActionTerrainPairs[atKey] || 0) + 1;
      const regKey = `${s.actionType}|${s.clockEnabled ? 1 : 0}|${s.isFrontier ? 1 : 0}|${s.season}|${s.weather}`;
      seenRegimes[regKey] = (seenRegimes[regKey] || 0) + 1;
    }

    const targetsMap: Record<ForestTargetKey, { values: number[]; isBinary: boolean }> = {
      hungerDelta: { values: records.map(r => r.targets.hungerDelta), isBinary: false },
      energyDelta: { values: records.map(r => r.targets.energyDelta), isBinary: false },
      healthDelta: { values: records.map(r => r.targets.healthDelta), isBinary: false },
      curiosityDelta: { values: records.map(r => r.targets.curiosityDelta), isBinary: false },
      hazardProb: { values: records.map(r => (r.targets.hazardTriggered ? 1 : 0)), isBinary: true },
      foodFoundProb: { values: records.map(r => (r.targets.foodFound ? 1 : 0)), isBinary: true },
      exhaustionProb: { values: records.map(r => (r.targets.exhaustionTriggered ? 1 : 0)), isBinary: true },
    };

    const targetScales = {} as Record<ForestTargetKey, number>;
    const rand = mulberry32(this.options.seed);

    for (const [key, spec] of Object.entries(targetsMap) as Array<[ForestTargetKey, { values: number[]; isBinary: boolean }]>) {
      const y = spec.values;
      const prior = y.reduce((a, b) => a + b, 0) / n;
      let variance = 0;
      for (let i = 0; i < n; i++) {
        const diff = y[i]! - prior;
        variance += diff * diff;
      }
      targetScales[key] = Math.max(spec.isBinary ? 0.25 : 1.0, Math.sqrt(variance / n));

      const trees: CartNode[] = [];
      for (let t = 0; t < this.options.numTrees; t++) {
        const sampleIdx = new Array<number>(n);
        for (let i = 0; i < n; i++) {
          sampleIdx[i] = Math.floor(rand() * n);
        }
        trees.push(buildCartTree(
          X,
          y,
          sampleIdx,
          {
            maxDepth: this.options.maxDepth,
            minLeaf: this.options.minLeaf,
            mtry,
            prior,
            laplaceAlpha: spec.isBinary ? 2.0 : 0,
          },
          rand,
        ));
      }
      this.forests[key] = trees;
    }

    this.stats = {
      totalSamples: n,
      continuousMeans,
      continuousStds,
      seenFrontiers: [...seenFrontiersSet].sort(),
      seenClocks: [...seenClocksSet].sort(),
      seenOriginTerrains,
      seenDestTerrains,
      seenActionTerrainPairs,
      seenRegimes,
      targetScales,
    };
    return this;
  }

  private computeOodScore(state: TransitionStateFeatures, x: readonly number[]): number {
    const st = this.stats;
    if (!st) return 1;
    let novelty = 0;
    // 1) 未见世界模态（核心谷 vs 外林大世界，旧步进 vs 独立时钟）
    if (!st.seenFrontiers.includes(state.isFrontier ? 1 : 0)) novelty += 0.34;
    if (!st.seenClocks.includes(state.clockEnabled ? 1 : 0)) novelty += 0.28;
    // 2) 未见或极稀疏地形类别 / 动作-地形组合 / 季节天气组合
    const origCnt = st.seenOriginTerrains[state.originTerrainClass] ?? 0;
    const destCnt = st.seenDestTerrains[state.destTerrainClass] ?? 0;
    if (state.originTerrainClass === 'unknown' || origCnt === 0) novelty += 0.24;
    else novelty += 0.08 / Math.sqrt(origCnt + 1);
    if (state.destTerrainClass === 'unknown' || destCnt === 0) novelty += 0.16;
    else novelty += 0.05 / Math.sqrt(destCnt + 1);

    const atKey = `${state.actionType}|${state.originTerrainClass}|${state.destTerrainClass}`;
    const atCnt = st.seenActionTerrainPairs[atKey] ?? 0;
    if (atCnt === 0) novelty += 0.22;
    else novelty += 0.10 / Math.sqrt(atCnt + 1);

    const regKey = `${state.actionType}|${state.clockEnabled ? 1 : 0}|${state.isFrontier ? 1 : 0}|${state.season}|${state.weather}`;
    const regCnt = st.seenRegimes[regKey] ?? 0;
    if (regCnt === 0) novelty += 0.18;
    else novelty += 0.08 / Math.sqrt(regCnt + 1);

    // 3) 连续状态特征相对训练分布的归一化偏离度（z-score）
    let zSum = 0;
    for (let i = 0; i < CONTINUOUS_FEATURE_INDICES.length; i++) {
      const fIdx = CONTINUOUS_FEATURE_INDICES[i]!;
      const z = Math.abs(x[fIdx]! - st.continuousMeans[i]!) / st.continuousStds[i]!;
      zSum += Math.min(4, z);
    }
    const avgZ = zSum / CONTINUOUS_FEATURE_INDICES.length;
    novelty += Math.max(0, (avgZ - 1.1) * 0.12);

    return clamp01(novelty);
  }

  predict(state: TransitionStateFeatures): WorldModelPrediction {
    if (!this.stats) throw new Error('模型尚未拟合训练数据');
    const x = featurizeState(state);

    const evalForest = (key: ForestTargetKey, isBinary: boolean) => {
      const trees = this.forests[key];
      const preds = new Array<number>(trees.length);
      let sum = 0;
      let sparsitySum = 0;
      for (let i = 0; i < trees.length; i++) {
        const leaf = queryCartTree(trees[i]!, x);
        const val = isBinary ? clamp01(leaf.value) : leaf.value;
        preds[i] = val;
        sum += val;
        sparsitySum += 1 / Math.sqrt(leaf.count + 1);
      }
      const mean = sum / trees.length;
      let v = 0;
      for (let i = 0; i < preds.length; i++) {
        const d = preds[i]! - mean;
        v += d * d;
      }
      const std = Math.sqrt(v / trees.length);
      const scale = this.stats!.targetScales[key] || 1;
      return {
        mean,
        normDispersion: clamp01(std / scale),
        leafSparsity: clamp01(sparsitySum / trees.length),
      };
    };

    const hunger = evalForest('hungerDelta', false);
    const energy = evalForest('energyDelta', false);
    const health = evalForest('healthDelta', false);
    const curiosity = evalForest('curiosityDelta', false);
    const hazard = evalForest('hazardProb', true);
    const foodFound = evalForest('foodFoundProb', true);
    const exhaustion = evalForest('exhaustionProb', true);

    const oodScore = this.computeOodScore(state, x);
    const ensembleDisagreement = (
      hunger.normDispersion
      + energy.normDispersion
      + health.normDispersion
      + curiosity.normDispersion
      + hazard.normDispersion * 1.4
      + foodFound.normDispersion
    ) / 6.4;
    const leafSparsity = (energy.leafSparsity + hazard.leafSparsity + hunger.leafSparsity) / 3;

    const uncertainty = clamp01(0.50 * oodScore + 0.35 * ensembleDisagreement + 0.15 * leafSparsity);
    const confidence = clamp01(1 - uncertainty);

    return {
      expected: {
        hungerDelta: round4(hunger.mean),
        energyDelta: round4(energy.mean),
        healthDelta: round4(health.mean),
        curiosityDelta: round4(curiosity.mean),
        hazardProb: round4(clamp01(hazard.mean)),
        foodFoundProb: round4(clamp01(foodFound.mean)),
        exhaustionProb: round4(clamp01(exhaustion.mean)),
      },
      confidence: round4(confidence),
      uncertainty: round4(uncertainty),
      oodScore: round4(oodScore),
      horizon: 1,
      evidenceIds: [
        `forest:${this.options.numTrees}`,
        `ood:${round4(oodScore)}`,
        `disp:${round4(ensembleDisagreement)}`,
      ],
    };
  }

  toJSON(): SerializedEnsembleTreeModel {
    if (!this.stats) throw new Error('模型尚未拟合，无法序列化');
    return {
      kind: 'ensemble-tree',
      version: this.version,
      options: { ...this.options },
      forests: structuredClone(this.forests),
      stats: structuredClone(this.stats),
    };
  }

  static fromJSON(raw: SerializedEnsembleTreeModel): EnsembleTreeWorldModel {
    if (!raw || raw.kind !== 'ensemble-tree') throw new Error('无效的 EnsembleTreeWorldModel 序列化数据');
    const model = new EnsembleTreeWorldModel(raw.options);
    model.forests = structuredClone(raw.forests);
    model.stats = structuredClone(raw.stats);
    return model;
  }
}
