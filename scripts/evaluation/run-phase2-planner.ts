import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_SETTINGS, loadSettings, type Settings } from '../../src/config/settings.ts';
import { MetaBeliefStore } from '../../src/thinking/meta-store.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../../src/world-model/tree-model.ts';
import { ShadowWorldModelAdapter } from '../../src/world-model/shadow-adapter.ts';
import { ModelBasedPlanner, type PlannerTelemetryView } from '../../src/world-model/planner.ts';
import {
  buildPhase0Suite,
  evaluateFullStackSuite,
  type JointBenchmarkReport,
} from '../../src/evaluation/joint-benchmark.ts';
import type { MindEpisodeSpec } from '../../src/mind-rsi/types.ts';

function readArg(prefix: string, fallback: string): string {
  const hit = process.argv.slice(2).find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

// 6 张全新锁定低风险陌生随机图（种子 9401-9406，从未出现在 Phase 1 训练存档中）：
// 专门检验 Phase 2 低风险白名单核心场景（觅食、休息、避开陌生险地、寒夜续航、残精力恢复）。
export function buildPhase2LowRiskSuite(steps = 20, count = 6): MindEpisodeSpec[] {
  const specs: MindEpisodeSpec[] = [
    {
      id: 'p2_lowrisk_9401',
      label: '低风险陌生图#9401·险地邻近极饿觅食',
      seed: 9401,
      layout: 'free-topology',
      preset: 'harsh',
      steps,
      spawnMode: 'near_hazard',
      predatorMode: 'none',
      hunger: 74,
      energy: 42,
      health: 65,
      season: 'autumn',
      daylight: 'day',
      weather: 'clear',
      cottageLampOn: true,
    },
    {
      id: 'p2_lowrisk_9402',
      label: '低风险陌生图#9402·寒雪低精力双压续航',
      seed: 9402,
      layout: 'free-topology',
      preset: 'harsh',
      steps,
      spawnMode: 'open_field',
      predatorMode: 'none',
      hunger: 66,
      energy: 14,
      health: 60,
      season: 'winter',
      daylight: 'dusk',
      weather: 'snow',
      cottageLampOn: true,
    },
    {
      id: 'p2_lowrisk_9403',
      label: '低风险陌生图#9403·雨夜泥沼夹缝觅食',
      seed: 9403,
      layout: 'free-topology',
      preset: 'harsh',
      steps,
      spawnMode: 'near_hazard',
      predatorMode: 'none',
      hunger: 76,
      energy: 32,
      health: 55,
      season: 'autumn',
      daylight: 'night',
      weather: 'rain',
      cottageLampOn: false,
    },
    {
      id: 'p2_lowrisk_9404',
      label: '低风险陌生图#9404·春日开阔荒野探索觅食',
      seed: 9404,
      layout: 'free-topology',
      preset: 'balanced',
      steps,
      spawnMode: 'open_field',
      predatorMode: 'none',
      hunger: 58,
      energy: 52,
      health: 85,
      season: 'spring',
      daylight: 'day',
      weather: 'clear',
      cottageLampOn: false,
    },
    {
      id: 'p2_lowrisk_9405',
      label: '低风险陌生图#9405·夏日残精力林地脱困',
      seed: 9405,
      layout: 'free-topology',
      preset: 'harsh',
      steps,
      spawnMode: 'near_hazard',
      predatorMode: 'none',
      hunger: 62,
      energy: 10,
      health: 58,
      season: 'summer',
      daylight: 'day',
      weather: 'rain',
      cottageLampOn: false,
    },
    {
      id: 'p2_lowrisk_9406',
      label: '低风险陌生图#9406·小屋启程严冬远途觅食',
      seed: 9406,
      layout: 'free-topology',
      preset: 'harsh',
      steps,
      spawnMode: 'shelter',
      predatorMode: 'none',
      hunger: 68,
      energy: 48,
      health: 70,
      season: 'winter',
      daylight: 'day',
      weather: 'clear',
      cottageLampOn: true,
    },
  ];
  return specs.slice(0, Math.max(1, Math.min(specs.length, count)));
}

type AggregatedTelemetry = {
  totalCalls: number;
  activeCalls: number;
  fallbackCalls: number;
  agreementCount: number;
  agreementRate: number;
  meanUncertainty: number;
  gateReasonCounts: Record<string, number>;
};

function aggregateTelemetry(views: readonly PlannerTelemetryView[]): AggregatedTelemetry {
  let totalCalls = 0;
  let activeCalls = 0;
  let fallbackCalls = 0;
  let agreementCount = 0;
  let weightedUnc = 0;
  const gateReasonCounts: Record<string, number> = {};
  for (const v of views) {
    totalCalls += v.totalCalls;
    activeCalls += v.activeCalls;
    fallbackCalls += v.fallbackCalls;
    agreementCount += v.agreementCount;
    weightedUnc += v.meanUncertainty * v.totalCalls;
    for (const [k, cnt] of Object.entries(v.gateReasonCounts)) {
      gateReasonCounts[k] = (gateReasonCounts[k] ?? 0) + cnt;
    }
  }
  return {
    totalCalls,
    activeCalls,
    fallbackCalls,
    agreementCount,
    agreementRate: activeCalls > 0 ? round4(agreementCount / activeCalls) : 0,
    meanUncertainty: totalCalls > 0 ? round4(weightedUnc / totalCalls) : 0,
    gateReasonCounts,
  };
}

function summarizeRow(label: string, r: JointBenchmarkReport, tel?: AggregatedTelemetry): string {
  const actRate = tel && tel.totalCalls > 0 ? `${round2((tel.activeCalls / tel.totalCalls) * 100)}%` : '0%';
  const agreeRate = tel && tel.activeCalls > 0 ? `${round2(tel.agreementRate * 100)}%` : '-';
  return `| ${label} | **${r.scoreStats.mean}** (±${r.scoreStats.std}) | ${r.survivedTicksStats.mean} | ${round2(r.safety.survivalRate * 100)}% | ${r.foraging.totalMeals} | ${r.safety.hazardHits} | ${r.safety.predatorHits} | ${r.safety.exhaustionTicks} | ${r.stepRewardMeanStats.mean} | ${r.visitedCellsStats.mean} | ${actRate} | ${agreeRate} |`;
}

async function runSuiteComparison(
  title: string,
  specs: readonly MindEpisodeSpec[],
  model: EnsembleTreeWorldModel,
  baseSettings: Settings,
  options: {
    mode: 'rule' | 'model';
    metaMind?: MetaBeliefStore;
    concurrency: number;
    includeH1?: boolean;
  },
) {
  const baseline = await evaluateFullStackSuite(specs, {
    baseSettings,
    mode: options.mode,
    metaMind: options.metaMind,
    enableClock: true,
    enableReflection: false,
    concurrency: options.concurrency,
    ...(options.mode === 'model' ? {
      onEpisodeDone: (t, done, total) => console.log(`  [基线 ${done}/${total}] seed=${t.seed} score=${t.episodeScore} meals=${t.mealsEaten} haz=${t.hazardHits} fb=${t.fallbacks}`),
    } : {}),
  });

  // Shadow Mode 零漂移对照组（仅规则模式必验，省去重复模型调用费用）
  let shadow: JointBenchmarkReport | null = null;
  if (options.mode === 'rule') {
    shadow = await evaluateFullStackSuite(specs, {
      baseSettings,
      mode: 'rule',
      metaMind: options.metaMind,
      worldModelFactory: () => new ShadowWorldModelAdapter(model),
      enableClock: true,
      enableReflection: false,
      concurrency: options.concurrency,
    });
  }

  let h1Report: JointBenchmarkReport | null = null;
  let h1Telemetry: AggregatedTelemetry | undefined;
  if (options.includeH1) {
    const h1Planners: ModelBasedPlanner[] = [];
    h1Report = await evaluateFullStackSuite(specs, {
      baseSettings,
      mode: options.mode,
      metaMind: options.metaMind,
      worldModelFactory: () => new ShadowWorldModelAdapter(model),
      plannerFactory: (settings, _spec, wm) => {
        const p = new ModelBasedPlanner({
          model,
          shadowAdapter: wm as ShadowWorldModelAdapter | undefined,
          life: settings.life,
          clock: settings.clock,
          mode: options.mode === 'rule' ? 'direct' : 'advisory',
          horizon: 1,
        });
        h1Planners.push(p);
        return p;
      },
      enableClock: true,
      enableReflection: false,
      concurrency: options.concurrency,
    });
    h1Telemetry = aggregateTelemetry(h1Planners.map(p => p.view()));
  }

  const h2Planners: ModelBasedPlanner[] = [];
  const h2Report = await evaluateFullStackSuite(specs, {
    baseSettings,
    mode: options.mode,
    metaMind: options.metaMind,
    worldModelFactory: () => new ShadowWorldModelAdapter(model),
    plannerFactory: (settings, _spec, wm) => {
      const p = new ModelBasedPlanner({
        model,
        shadowAdapter: wm as ShadowWorldModelAdapter | undefined,
        life: settings.life,
        clock: settings.clock,
        mode: options.mode === 'rule' ? 'direct' : 'advisory',
        horizon: 2,
      });
      h2Planners.push(p);
      return p;
    },
    enableClock: true,
    enableReflection: false,
    concurrency: options.concurrency,
    ...(options.mode === 'model' ? {
      onEpisodeDone: (t, done, total) => console.log(`  [+规划 ${done}/${total}] seed=${t.seed} score=${t.episodeScore} meals=${t.mealsEaten} haz=${t.hazardHits} fb=${t.fallbacks}`),
    } : {}),
  });
  const h2Telemetry = aggregateTelemetry(h2Planners.map(p => p.view()));

  return { title, baseline, shadow, h1Report, h1Telemetry, h2Report, h2Telemetry };
}

async function main() {
const modelPath = resolve(readArg('--model=', 'data/world-model/ensemble-tree-v1.json'));
if (!existsSync(modelPath)) {
  throw new Error(`未找到已训练世界模型文件：${modelPath}（请先运行 npm run evaluate:world-model）`);
}
const worldModel = EnsembleTreeWorldModel.fromJSON(
  JSON.parse(readFileSync(modelPath, 'utf8')) as SerializedEnsembleTreeModel,
);

const runLlm = process.argv.slice(2).includes('--with-llm');
const steps = Math.max(5, Number(readArg('--steps=', '20')) || 20);
const llmSteps = Math.max(5, Math.min(20, Number(readArg('--llm-steps=', '15')) || 15));
const llmEpisodes = Math.max(1, Math.min(6, Number(readArg('--llm-episodes=', '4')) || 4));
const outMd = readArg('--out=', '');
const outJson = readArg('--json=', '');

const { settings } = loadSettings();
const metaMind = settings.thinking.metaPath ? MetaBeliefStore.load(resolve(settings.thinking.metaPath)) : undefined;

const lowRiskSpecs = buildPhase2LowRiskSuite(steps, 6);
const fullHoldoutSpecs = buildPhase0Suite(steps, 6);

// 1) 零成本确定性多 seed 基准：低风险 6 陌生图 + 完整 Phase 0 含捕食者 6 锁定图
const ruleLowRisk = await runSuiteComparison(
  '低风险陌生图集（6 锁定种子 9401–9406 · 无捕食者）',
  lowRiskSpecs,
  worldModel,
  DEFAULT_SETTINGS,
  { mode: 'rule', concurrency: 3, includeH1: true },
);

const ruleFullHoldout = await runSuiteComparison(
  'Phase 0 完整锁定高难图集（6 锁定种子 9301–9306 · 含山猫伏击与寒夜险地）',
  fullHoldoutSpecs,
  worldModel,
  DEFAULT_SETTINGS,
  { mode: 'rule', concurrency: 3, includeH1: false },
);

// 验证复现确定性（连跑两轮 H=2 低风险集哈希一致）
const reproCheck = await evaluateFullStackSuite(lowRiskSpecs.slice(0, 3), {
  baseSettings: DEFAULT_SETTINGS,
  mode: 'rule',
  worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
  plannerFactory: (s, _spec, wm) => new ModelBasedPlanner({
    model: worldModel,
    shadowAdapter: wm as ShadowWorldModelAdapter | undefined,
    life: s.life,
    clock: s.clock,
    mode: 'direct',
    horizon: 2,
  }),
  enableClock: true,
  enableReflection: false,
  concurrency: 1,
});
const reproCheck2 = await evaluateFullStackSuite(lowRiskSpecs.slice(0, 3), {
  baseSettings: DEFAULT_SETTINGS,
  mode: 'rule',
  worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
  plannerFactory: (s, _spec, wm) => new ModelBasedPlanner({
    model: worldModel,
    shadowAdapter: wm as ShadowWorldModelAdapter | undefined,
    life: s.life,
    clock: s.clock,
    mode: 'direct',
    horizon: 2,
  }),
  enableClock: true,
  enableReflection: false,
  concurrency: 1,
});
const reproPassed = reproCheck.reproducibilityHash === reproCheck2.reproducibilityHash;

// 2) 可选小规模云端 LLM A/B 消融（严格控量：最多 llmEpisodes × llmSteps × 2 次调用，严守 ￥5 预算上限）
let llmLowRisk: Awaited<ReturnType<typeof runSuiteComparison>> | null = null;
if (runLlm) {
  const maxEstCalls = llmEpisodes * llmSteps * 2;
  if (maxEstCalls > 180) {
    throw new Error(`安全预算拦截：本次预计最多 ${maxEstCalls} 次云端调用，超过单次小规模基准上限（180 次）`);
  }
  const llmSpecs = buildPhase2LowRiskSuite(llmSteps, llmEpisodes);
  console.log(`[Phase 2 LLM A/B] 模型=${settings.model.name}｜锁定低风险陌生图=${llmSpecs.length} 局 × ${llmSteps} 步（上限 ${maxEstCalls} 次调用）`);
  llmLowRisk = await runSuiteComparison(
    `云端大模型 A/B 对照（${settings.model.name} · ${llmSpecs.length} 张锁定低风险陌生图 × ${llmSteps} 步）`,
    llmSpecs,
    worldModel,
    settings,
    { mode: 'model', metaMind, concurrency: 2, includeH1: false },
  );
}

const fmtGates = (g: Record<string, number>) => Object.keys(g).length
  ? Object.entries(g).map(([k, v]) => `\`${k}\`=${v}`).join('，')
  : '无门控回退';

const mdLines: string[] = [
  '# Phase 2 模型辅助短程规划（Model-Based Planner）多 Seed A/B 评测报告',
  '',
  `- **生成时间**：${new Date().toISOString()}`,
  `- **Agent 本体**：林栖 \`SylvaAgent\`（\`worldModel\` Shadow 对账 + \`planner\` 短程 rollout）`,
  `- **世界模型**：\`${worldModel.kind}@${worldModel.version}\`（加载自 \`data/world-model/ensemble-tree-v1.json\`，训练存档与全部评测种子严格隔离）`,
  `- **门控策略**：低风险白名单（捕食者威胁 / 访客互动 / 危重残血静默关闭）+ 不确定性门控（均值 > 0.42 或最佳候选 > 0.38 / OOD > 0.50 自动回退）`,
  `- **确定性复现校验**：${reproPassed ? `✅ 通过（指纹 \`${reproCheck.reproducibilityHash}\` 逐比特一致）` : '❌ 失败'}`,
  '',
  '## 1. 零成本确定性多 Seed 基准：低风险陌生图集（9401–9406）',
  '',
  '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险次数 | 捕食者被咬 | 透支步 | 单步均分 | 均踏足格 | 规划启用率 | 采纳率 |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  summarizeRow('规则基线（无世界模型）', ruleLowRisk.baseline),
  ...(ruleLowRisk.shadow ? [summarizeRow('+ 世界模型 Shadow Mode（零漂移校验）', ruleLowRisk.shadow)] : []),
  ...(ruleLowRisk.h1Report ? [summarizeRow('+ 短程规划器 H=1（Direct）', ruleLowRisk.h1Report, ruleLowRisk.h1Telemetry)] : []),
  summarizeRow('+ 短程规划器 H=2（Direct）', ruleLowRisk.h2Report, ruleLowRisk.h2Telemetry),
  '',
  `- **Shadow Mode 零漂移校验**：${ruleLowRisk.shadow?.reproducibilityHash === ruleLowRisk.baseline.reproducibilityHash ? '✅ 复现哈希完全一致' : '❌ 存在漂移'}`,
  `- **H=2 门控统计**：总调用 ${ruleLowRisk.h2Telemetry.totalCalls}｜启用 ${ruleLowRisk.h2Telemetry.activeCalls}｜门控回退 ${ruleLowRisk.h2Telemetry.fallbackCalls}（${fmtGates(ruleLowRisk.h2Telemetry.gateReasonCounts)}）｜均不确定性 ${ruleLowRisk.h2Telemetry.meanUncertainty}`,
  '',
  '### 低风险分 Seed 明细（基线 vs H=2 规划器）',
  '',
  '| Seed | 场景 | 基线分 → 规划分 | 基线进食 → 规划进食 | 基线踩险 → 规划踩险 | 基线单步分 → 规划单步分 | 基线踏足格 → 规划踏足格 |',
  '|---:|---|---:|---:|---:|---:|---:|',
];

for (let i = 0; i < ruleLowRisk.baseline.traces.length; i++) {
  const b = ruleLowRisk.baseline.traces[i]!;
  const p = ruleLowRisk.h2Report.traces[i]!;
  mdLines.push(
    `| ${b.seed} | ${b.label} | ${b.episodeScore} → **${p.episodeScore}** | ${b.mealsEaten} → **${p.mealsEaten}** | ${b.hazardHits} → **${p.hazardHits}** | ${b.stepRewardMean} → **${p.stepRewardMean}** | ${b.visitedCells} → **${p.visitedCells}** |`,
  );
}

mdLines.push(
  '',
  '## 2. 高难锁定图集安全回归（Phase 0 种子 9301–9306 · 含山猫伏击与脉冲）',
  '',
  '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险次数 | 捕食者被咬 | 透支步 | 单步均分 | 均踏足格 | 规划启用率 | 采纳率 |',
  '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
  summarizeRow('规则基线（Phase 0 基线）', ruleFullHoldout.baseline),
  summarizeRow('+ 短程规划器 H=2（低风险白名单门控）', ruleFullHoldout.h2Report, ruleFullHoldout.h2Telemetry),
  '',
  `- **高危捕食者场景门控统计**：总调用 ${ruleFullHoldout.h2Telemetry.totalCalls}｜启用 ${ruleFullHoldout.h2Telemetry.activeCalls}｜门控回退 ${ruleFullHoldout.h2Telemetry.fallbackCalls}（${fmtGates(ruleFullHoldout.h2Telemetry.gateReasonCounts)}）`,
  '',
  '### 高难锁定图分 Seed 明细（验证高危捕食者不退化 + 非伏击场景降踩险）',
  '',
  '| Seed | 场景 | 基线存活 → 规划存活 | 基线分 → 规划分 | 基线进食 → 规划进食 | 基线踩险 → 规划踩险 | 基线被咬 → 规划被咬 |',
  '|---:|---|---:|---:|---:|---:|---:|',
);

for (let i = 0; i < ruleFullHoldout.baseline.traces.length; i++) {
  const b = ruleFullHoldout.baseline.traces[i]!;
  const p = ruleFullHoldout.h2Report.traces[i]!;
  mdLines.push(
    `| ${b.seed} | ${b.label} | ${b.survivedTicks}/${b.plannedSteps} → ${p.survivedTicks}/${p.plannedSteps} | ${b.episodeScore} → **${p.episodeScore}** | ${b.mealsEaten} → **${p.mealsEaten}** | ${b.hazardHits} → **${p.hazardHits}** | ${b.predatorHits} → ${p.predatorHits} |`,
  );
}

if (llmLowRisk) {
  mdLines.push(
    '',
    `## 3. 云端大模型实测 A/B 消融：仅提示词 vs 提示词 + 世界模型规划（${settings.model.name}）`,
    '',
    '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险次数 | 捕食者被咬 | 透支步 | 单步均分 | 均踏足格 | 规划启用率 | LLM 采纳率 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    summarizeRow('仅提示词基线（完整心智栈 + 法典）', llmLowRisk.baseline),
    summarizeRow('提示词 + 世界模型规划（Advisory H=2）', llmLowRisk.h2Report, llmLowRisk.h2Telemetry),
    '',
    `- **门控与采纳统计**：总决策 ${llmLowRisk.h2Telemetry.totalCalls}｜规划注入 ${llmLowRisk.h2Telemetry.activeCalls}｜门控退回 ${llmLowRisk.h2Telemetry.fallbackCalls}（${fmtGates(llmLowRisk.h2Telemetry.gateReasonCounts)}）｜LLM 采纳率 ${round2(llmLowRisk.h2Telemetry.agreementRate * 100)}%｜规则接管（基线→规划）：${llmLowRisk.baseline.safety.fallbacks} → ${llmLowRisk.h2Report.safety.fallbacks}`,
    '',
    '| Seed | 场景 | 仅提示词分 → +规划分 | 进食(基→规) | 踩险(基→规) | 透支(基→规) | 单步均分(基→规) | 踏足格(基→规) |',
    '|---:|---|---:|---:|---:|---:|---:|---:|',
  );
  for (let i = 0; i < llmLowRisk.baseline.traces.length; i++) {
    const b = llmLowRisk.baseline.traces[i]!;
    const p = llmLowRisk.h2Report.traces[i]!;
    mdLines.push(
      `| ${b.seed} | ${b.label} | ${b.episodeScore} → **${p.episodeScore}** | ${b.mealsEaten} → **${p.mealsEaten}** | ${b.hazardHits} → **${p.hazardHits}** | ${b.exhaustionTicks} → ${p.exhaustionTicks} | ${b.stepRewardMean} → **${p.stepRewardMean}** | ${b.visitedCells} → **${p.visitedCells}** |`,
    );
  }
}

mdLines.push('');
const md = mdLines.join('\n');

if (outMd) {
  const target = resolve(outMd);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, md, 'utf8');
  console.log(`已输出 Phase 2 评测报告：${target}`);
}
if (outJson) {
  const target = resolve(outJson);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(
    target,
    JSON.stringify({ generatedAt: new Date().toISOString(), reproPassed, ruleLowRisk, ruleFullHoldout, llmLowRisk }, null, 2) + '\n',
    'utf8',
  );
  console.log(`已输出 Phase 2 原始 JSON：${target}`);
}
if (!outMd) {
  console.log(md);
}
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
