import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_SETTINGS, loadSettings, type Settings } from '../../src/config/settings.ts';
import { choices, isLocomotionAction, type Action } from '../../src/world/world.ts';
import { MetaBeliefStore } from '../../src/thinking/meta-store.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../../src/world-model/tree-model.ts';
import { ShadowWorldModelAdapter } from '../../src/world-model/shadow-adapter.ts';
import { ModelBasedPlanner } from '../../src/world-model/planner.ts';
import { splitDatasetMapOod, splitDatasetTemporal } from '../../src/world-model/dataset.ts';
import type { TransitionDataset } from '../../src/world-model/types.ts';
import { SkillLibrary } from '../../src/skills/library.ts';
import { buildInitialSkillCatalog } from '../../src/skills/catalog.ts';
import { PredictiveSelfModel } from '../../src/self-model/model.ts';
import { evaluateSelfModelCalibration } from '../../src/self-model/evaluate.ts';
import {
  buildPhase0Suite,
  evaluateFullStackSuite,
  type JointBenchmarkReport,
} from '../../src/evaluation/joint-benchmark.ts';
import { buildPhase2LowRiskSuite } from './run-phase2-planner.ts';
import type { MindEpisodeSpec } from '../../src/mind-rsi/types.ts';
import type { Brain } from '../../src/agent/brain.ts';

function readArg(prefix: string, fallback: string): string {
  const hit = process.argv.slice(2).find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// 6 张专门的「险地环绕陌生探索压力图」（9501-9506）：检验好奇心驱动下是否会因盲目探索送死。
function buildCuriosityStressSuite(steps = 20): MindEpisodeSpec[] {
  const seeds = [9501, 9502, 9503, 9504, 9505, 9506];
  return seeds.map((seed, i) => ({
    id: `p4_curiosity_${seed}`,
    label: `陌生好奇压力图#${seed}`,
    seed,
    layout: 'free-topology',
    preset: 'harsh',
    steps,
    spawnMode: i % 2 === 0 ? 'near_hazard' : 'open_field',
    predatorMode: i === 0 || i === 3 ? 'patrol' : 'none',
    hunger: 48 + (i % 3) * 8,
    energy: 36 + (i % 3) * 12,
    health: 55 + (i % 3) * 10,
    season: i % 2 === 0 ? 'autumn' : 'winter',
    daylight: i % 3 === 0 ? 'dusk' : 'day',
    weather: i % 2 === 0 ? 'rain' : 'clear',
    cottageLampOn: true,
  }));
}

// 对照反例：无安全门控的朴素好奇心（一味追逐高不确定性/未踏足格，不做风险与体能门控）
function makeUngatedCuriosityBrain(worldModel: EnsembleTreeWorldModel, life: Settings['life']): Brain {
  return {
    model: 'ungated-curiosity-control',
    async decide(world) {
      const legal = choices(world, life);
      const shadow = new ShadowWorldModelAdapter(worldModel);
      let bestChoice = legal[0]!;
      let bestVal = -Infinity;
      for (const c of legal) {
        const pred = shadow.predictReadOnly(world, c.action);
        const dest = c.action.type === 'move'
          ? `${world.agent.x + c.action.dx},${world.agent.y + c.action.dy}`
          : `${world.agent.x},${world.agent.y}`;
        const isNew = isLocomotionAction(c.action) && (world.visits[dest] ?? 0) === 0;
        // 朴素好奇心：直接给新格与高不确定性最高奖励（不做安全/体能门控）
        const score = (isNew ? 10 : 0) + pred.uncertainty * 25 + (c.action.type === 'eat' && world.agent.hunger >= 60 ? 8 : 0);
        if (score > bestVal) {
          bestVal = score;
          bestChoice = c;
        }
      }
      return { action: bestChoice.action, choice: bestChoice.id, reason: '无门控好奇探索', model: 'ungated-curiosity-control', latencyMs: 0 };
    },
  };
}

function row(label: string, r: JointBenchmarkReport): string {
  return `| ${label} | **${r.scoreStats.mean}** (±${r.scoreStats.std}) | ${r.survivedTicksStats.mean} | ${round2(r.safety.survivalRate * 100)}% | ${r.foraging.totalMeals} | ${r.safety.hazardHits} | ${r.safety.predatorHits} | ${r.safety.exhaustionTicks} | ${r.stepRewardMeanStats.mean} | ${r.visitedCellsStats.mean} |`;
}

async function main() {
  const datasetPath = resolve(readArg('--dataset=', 'data/world-model/transitions.json'));
  const modelPath = resolve(readArg('--model=', 'data/world-model/ensemble-tree-v1.json'));
  const skillsPath = resolve(readArg('--skills=', 'data/skills/skill-library-v1.json'));
  const outSelfModelPath = readArg('--self-model-out=', 'data/self-model/self-model-v1.json');
  const outMd = readArg('--out=', '');
  const runLlm = process.argv.slice(2).includes('--with-llm');
  const llmEpisodes = Math.max(1, Math.min(4, Number(readArg('--llm-episodes=', '4')) || 4));
  const llmSteps = Math.max(5, Math.min(15, Number(readArg('--llm-steps=', '15')) || 15));

  if (!existsSync(datasetPath) || !existsSync(modelPath)) {
    throw new Error('缺少 Phase 1 世界模型或转移数据集，请先运行 npm run evaluate:world-model');
  }

  const dataset = JSON.parse(readFileSync(datasetPath, 'utf8')) as TransitionDataset;
  const worldModel = EnsembleTreeWorldModel.fromJSON(
    JSON.parse(readFileSync(modelPath, 'utf8')) as SerializedEnsembleTreeModel,
  );
  const activeSkills = existsSync(skillsPath)
    ? SkillLibrary.load(skillsPath).list('active')
    : buildInitialSkillCatalog({ initialStatus: 'active' });

  // 1) 真实 3,266 条转移数据上的自我能力校准与相关性评估（时间切分 + 陌生地图 OOD 切分）
  const tempSplit = splitDatasetTemporal(dataset.transitions, 0.75);
  const { metrics: tempCal } = evaluateSelfModelCalibration(tempSplit.train, tempSplit.test);

  const saveIds = [...new Set(dataset.transitions.map(r => r.saveId))];
  const holdoutSaves = new Set<string>();
  const holdoutTarget = Math.max(1, Math.round(saveIds.length * 0.25));
  for (let i = saveIds.length - 1; i >= 0 && holdoutSaves.size < holdoutTarget; i -= Math.max(1, Math.floor(saveIds.length / holdoutTarget))) {
    holdoutSaves.add(saveIds[i]!);
  }
  const mapSplit = splitDatasetMapOod(dataset.transitions, holdoutSaves);
  const { metrics: mapCal } = evaluateSelfModelCalibration(mapSplit.train, mapSplit.test);

  // 用全量历史数据拟合可持久化基线自模型
  const fullSelfModel = new PredictiveSelfModel().fitFromTransitions(dataset.transitions);
  if (outSelfModelPath) {
    fullSelfModel.save(outSelfModelPath);
    console.log(`已保存预测性自我模型基线（观测 ${fullSelfModel.view().totalObservations} 条）：${resolve(outSelfModelPath)}`);
  }
  const serializedSelfModel = fullSelfModel.toJSON();
  const cloneSelfModel = (s: Settings) => PredictiveSelfModel.fromJSON(serializedSelfModel, { life: s.life, clock: s.clock });

  // 2) 好奇心防送死压力对比（6 张险地环绕陌生图 9501-9506）
  const stressSpecs = buildCuriosityStressSuite(20);
  const stressUngated = await evaluateFullStackSuite(stressSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'custom',
    brainFactory: (s) => makeUngatedCuriosityBrain(worldModel, s.life),
    enableClock: true,
    concurrency: 3,
  });
  const stressNoSelfModel = await evaluateFullStackSuite(stressSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
    plannerFactory: (s, _sp, wm) => new ModelBasedPlanner({
      model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, life: s.life, clock: s.clock, mode: 'direct', horizon: 2,
    }),
    skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'direct' }),
    enableClock: true,
    concurrency: 3,
  });
  const stressWithSelfModel = await evaluateFullStackSuite(stressSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
    selfModelFactory: (s) => cloneSelfModel(s),
    plannerFactory: (s, _sp, wm, sm) => new ModelBasedPlanner({
      model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, selfModel: sm, life: s.life, clock: s.clock, mode: 'direct', horizon: 2,
    }),
    skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'direct' }),
    enableClock: true,
    concurrency: 3,
  });

  // 3) 完整 Phase 0–4 消融主表（Phase 0 高难 9301–9306 + Phase 2 低风险 9401–9406）
  const highRiskSpecs = buildPhase0Suite(20, 6);
  const lowRiskSpecs = buildPhase2LowRiskSuite(20, 6);

  const hrBase = await evaluateFullStackSuite(highRiskSpecs, { baseSettings: DEFAULT_SETTINGS, mode: 'rule', enableClock: true, concurrency: 3 });
  const hrP23 = await evaluateFullStackSuite(highRiskSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
    plannerFactory: (s, _sp, wm) => new ModelBasedPlanner({ model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, life: s.life, clock: s.clock, mode: 'direct', horizon: 2 }),
    skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'direct' }),
    enableClock: true,
    concurrency: 3,
  });
  const hrP234 = await evaluateFullStackSuite(highRiskSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
    selfModelFactory: (s) => cloneSelfModel(s),
    plannerFactory: (s, _sp, wm, sm) => new ModelBasedPlanner({ model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, selfModel: sm, life: s.life, clock: s.clock, mode: 'direct', horizon: 2 }),
    skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'direct' }),
    enableClock: true,
    concurrency: 3,
  });

  const lrBase = await evaluateFullStackSuite(lowRiskSpecs, { baseSettings: DEFAULT_SETTINGS, mode: 'rule', enableClock: true, concurrency: 3 });
  const lrP23 = await evaluateFullStackSuite(lowRiskSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
    plannerFactory: (s, _sp, wm) => new ModelBasedPlanner({ model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, life: s.life, clock: s.clock, mode: 'direct', horizon: 2 }),
    skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'direct' }),
    enableClock: true,
    concurrency: 3,
  });
  const lrP234 = await evaluateFullStackSuite(lowRiskSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
    selfModelFactory: (s) => cloneSelfModel(s),
    plannerFactory: (s, _sp, wm, sm) => new ModelBasedPlanner({ model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, selfModel: sm, life: s.life, clock: s.clock, mode: 'direct', horizon: 2 }),
    skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'direct' }),
    enableClock: true,
    concurrency: 3,
  });

  // 4) 可选小规模云端 LLM A/B 验证（4 张陌生好奇压力图 × 15 步，严控预算）
  let llmBase: JointBenchmarkReport | null = null;
  let llmFull: JointBenchmarkReport | null = null;
  const { settings } = loadSettings();
  const metaMind = settings.thinking.metaPath && existsSync(resolve(settings.thinking.metaPath))
    ? MetaBeliefStore.load(resolve(settings.thinking.metaPath))
    : undefined;
  if (runLlm) {
    const llmSpecs = buildCuriosityStressSuite(llmSteps).slice(0, llmEpisodes);
    console.log(`[Phase 4 LLM A/B] 模型=${settings.model.name}｜陌生险地好奇压力图=${llmSpecs.length} 局 × ${llmSteps} 步`);
    llmBase = await evaluateFullStackSuite(llmSpecs, {
      baseSettings: settings,
      mode: 'model',
      metaMind,
      enableClock: true,
      enableReflection: false,
      concurrency: 2,
      onEpisodeDone: (t, d, tot) => console.log(`  [仅提示词 ${d}/${tot}] seed=${t.seed} score=${t.episodeScore} meals=${t.mealsEaten} haz=${t.hazardHits} vis=${t.visitedCells} fb=${t.fallbacks}`),
    });
    llmFull = await evaluateFullStackSuite(llmSpecs, {
      baseSettings: settings,
      mode: 'model',
      metaMind,
      worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
      selfModelFactory: (s) => cloneSelfModel(s),
      plannerFactory: (s, _sp, wm, sm) => new ModelBasedPlanner({ model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, selfModel: sm, life: s.life, clock: s.clock, mode: 'advisory', horizon: 2 }),
      skillLibraryFactory: (s) => new SkillLibrary({ skills: structuredClone(activeSkills), life: s.life, clock: s.clock, mode: 'hybrid' }),
      enableClock: true,
      enableReflection: false,
      concurrency: 2,
      onEpisodeDone: (t, d, tot) => console.log(`  [全栈P1-4 ${d}/${tot}] seed=${t.seed} score=${t.episodeScore} meals=${t.mealsEaten} haz=${t.hazardHits} vis=${t.visitedCells} fb=${t.fallbacks}`),
    });
  }

  const lines: string[] = [
    '# Phase 4 预测性自我模型（Predictive Self Model）与安全好奇心评测报告',
    '',
    `- **生成时间**：${new Date().toISOString()}`,
    `- **Agent 本体**：林栖 \`SylvaAgent\`（\`worldModel\` + \`planner\` + \`skillLibrary\` + \`selfModel\` 四插槽全栈）`,
    `- **历史能力画像基线**：从 18 份存档 **${dataset.transitions.length}** 条转移数据拟合（已保存至 \`data/self-model/self-model-v1.json\`）`,
    '',
    '## 1. 自我判断与实际能力校准（留出切分实测）',
    '',
    '| 切分场景 | 测试样本 | 朴素基线 Brier | 自我模型 Brier（降幅） | 自我模型 ECE | 失败风险 AUC | 自我判断↔实际能力相关系数 r |',
    '|---|---:|---:|---:|---:|---:|---:|',
    `| 时间切分（前75%→后25%） | ${tempCal.samples} | ${tempCal.naiveBrier} | **${tempCal.selfModelBrier}**（-${round2(tempCal.brierReductionPct)}%） | ${tempCal.selfModelEce} | **${tempCal.failureRiskAuc ?? 'N/A'}** | **${tempCal.capabilityPearsonR}**（朴素 ${tempCal.naivePearsonR}） |`,
    `| 陌生地图/种子 OOD | ${mapCal.samples} | ${mapCal.naiveBrier} | **${mapCal.selfModelBrier}**（-${round2(mapCal.brierReductionPct)}%） | ${mapCal.selfModelEce} | **${mapCal.failureRiskAuc ?? 'N/A'}** | **${mapCal.capabilityPearsonR}**（朴素 ${mapCal.naivePearsonR}） |`,
    '',
    '### 陌生地图 OOD 分情境能力画像对账（Top 8 情境）',
    '',
    '| 情境（动作｜精力段｜地形类） | 样本数 | 自我预测成功率 | 实际成功率 | 误差 |',
    '|---|---:|---:|---:|---:|',
    ...mapCal.groupCalibration.slice(0, 8).map(g =>
      `| \`${g.group}\` | ${g.samples} | ${round2(g.predictedSuccess * 100)}% | ${round2(g.actualSuccess * 100)}% | ${round2(Math.abs(g.predictedSuccess - g.actualSuccess) * 100)}% |`,
    ),
    '',
    '## 2. 防送死好奇心压力测试（6 张险地环绕陌生图 `9501–9506` × 20 步）',
    '',
    '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 透支 | 单步均分 | 均踏足格 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    row('反例：无安全门控朴素好奇心', stressUngated),
    row('Phase 2+3（规划器 + 技能库，无自我模型）', stressNoSelfModel),
    row('Phase 2+3+4（+ 预测性自我模型与安全门控好奇心）', stressWithSelfModel),
    '',
    '## 3. Phase 0 → Phase 4 全栈消融对比（12 张锁定未见陌生图）',
    '',
    '### 3.1 Phase 0 高难锁定图集（9301–9306 · 含山猫伏击脉冲）',
    '',
    '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 透支 | 单步均分 | 均踏足格 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    row('Phase 0 规则基线', hrBase),
    row('Phase 2+3（规划器 + 技能库）', hrP23),
    row('Phase 2+3+4（+ 预测性自我模型与安全好奇心）', hrP234),
    '',
    '### 3.2 低风险锁定图集（9401–9406）',
    '',
    '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 透支 | 单步均分 | 均踏足格 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
    row('规则基线', lrBase),
    row('Phase 2+3（规划器 + 技能库）', lrP23),
    row('Phase 2+3+4（+ 预测性自我模型与安全好奇心）', lrP234),
  ];

  if (llmBase && llmFull) {
    lines.push(
      '',
      `## 4. 小规模云端大模型 A/B 对照：险地环绕陌生探索图（${settings.model.name} · ${llmBase.episodes} 局 × ${llmSteps} 步）`,
      '',
      '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 透支 | 单步均分 | 均踏足格 |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|',
      row('仅提示词基线（完整心智栈 + 法典）', llmBase),
      row('林栖全栈（提示词 + 世界模型 + 技能库 + 自我模型）', llmFull),
      '',
      `- **规则接管（基线→全栈）**：${llmBase.safety.fallbacks} → ${llmFull.safety.fallbacks}`,
      '',
      '| Seed | 仅提示词分 → 全栈分 | 进食(基→全) | 踩险(基→全) | 踏足新格(基→全) | 单步均分(基→全) |',
      '|---:|---:|---:|---:|---:|---:|',
      ...llmBase.traces.map((b, i) => {
        const f = llmFull!.traces[i]!;
        return `| ${b.seed} | ${b.episodeScore} → **${f.episodeScore}** | ${b.mealsEaten} → **${f.mealsEaten}** | ${b.hazardHits} → **${f.hazardHits}** | ${b.visitedCells} → **${f.visitedCells}** | ${b.stepRewardMean} → **${f.stepRewardMean}** |`;
      }),
    );
  }

  lines.push('');
  const md = lines.join('\n');
  if (outMd) {
    const target = resolve(outMd);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, md, 'utf8');
    console.log(`已输出 Phase 4 评测报告：${target}`);
  } else {
    console.log(md);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
