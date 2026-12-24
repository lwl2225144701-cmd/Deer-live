import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_SETTINGS, loadSettings, type Settings } from '../../src/config/settings.ts';
import { MetaBeliefStore } from '../../src/thinking/meta-store.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../../src/world-model/tree-model.ts';
import { ShadowWorldModelAdapter } from '../../src/world-model/shadow-adapter.ts';
import { ModelBasedPlanner } from '../../src/world-model/planner.ts';
import { buildInitialSkillCatalog, distillSkillsFromMetaBeliefs } from '../../src/skills/catalog.ts';
import { buildSkillTrainingScenarios, validateSkillOnReplay } from '../../src/skills/validator.ts';
import { SkillLibrary, type SkillLibraryMode, type SkillLibraryView } from '../../src/skills/library.ts';
import type { SkillCard } from '../../src/skills/types.ts';
import {
  buildPhase0Suite,
  evaluateFullStackSuite,
  type JointBenchmarkReport,
} from '../../src/evaluation/joint-benchmark.ts';
import { buildPhase2LowRiskSuite } from './run-phase2-planner.ts';
import type { MindEpisodeSpec } from '../../src/mind-rsi/types.ts';

function readArg(prefix: string, fallback: string): string {
  const hit = process.argv.slice(2).find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

type SkillTelemetrySummary = {
  totalTriggers: number;
  totalDirectExecutions: number;
  totalSuccesses: number;
  totalFailures: number;
  liveSuccessRate: number;
  autoRetiredIds: string[];
};

function aggregateSkillViews(views: readonly SkillLibraryView[]): SkillTelemetrySummary {
  let totalTriggers = 0;
  let totalDirectExecutions = 0;
  let totalSuccesses = 0;
  let totalFailures = 0;
  const retired = new Set<string>();
  for (const v of views) {
    totalTriggers += v.totalTriggers;
    totalDirectExecutions += v.totalDirectExecutions;
    totalSuccesses += v.totalSuccesses;
    totalFailures += v.totalFailures;
    for (const id of v.autoRetiredIds) retired.add(id);
  }
  const evalN = totalSuccesses + totalFailures;
  return {
    totalTriggers,
    totalDirectExecutions,
    totalSuccesses,
    totalFailures,
    liveSuccessRate: evalN > 0 ? round4(totalSuccesses / evalN) : 0,
    autoRetiredIds: [...retired],
  };
}

function formatRow(label: string, r: JointBenchmarkReport, tel?: SkillTelemetrySummary): string {
  const trig = tel ? `${tel.totalTriggers} (直执 ${tel.totalDirectExecutions})` : '0';
  const rate = tel && (tel.totalSuccesses + tel.totalFailures) > 0
    ? `${round2(tel.liveSuccessRate * 100)}% (${tel.totalSuccesses}/${tel.totalSuccesses + tel.totalFailures})`
    : '-';
  return `| ${label} | **${r.scoreStats.mean}** (±${r.scoreStats.std}) | ${r.survivedTicksStats.mean} | ${round2(r.safety.survivalRate * 100)}% | ${r.foraging.totalMeals} | ${r.safety.hazardHits} | ${r.safety.predatorHits} | ${r.safety.predatorDodges} | ${r.safety.exhaustionTicks} | ${r.stepRewardMeanStats.mean} | ${trig} | ${rate} |`;
}

async function runSuiteWithSkills(
  specs: readonly MindEpisodeSpec[],
  baseSettings: Settings,
  validatedSkills: readonly SkillCard[],
  worldModel: EnsembleTreeWorldModel | null,
  options: {
    mode: 'rule' | 'model';
    skillMode: SkillLibraryMode;
    usePlanner: boolean;
    metaMind?: MetaBeliefStore;
    concurrency: number;
    tag?: string;
  },
) {
  const libs: SkillLibrary[] = [];
  const report = await evaluateFullStackSuite(specs, {
    baseSettings,
    mode: options.mode,
    metaMind: options.metaMind,
    worldModelFactory: worldModel ? () => new ShadowWorldModelAdapter(worldModel) : undefined,
    plannerFactory: (worldModel && options.usePlanner)
      ? (s, _sp, wm) => new ModelBasedPlanner({
          model: worldModel,
          shadowAdapter: wm as ShadowWorldModelAdapter | undefined,
          life: s.life,
          clock: s.clock,
          mode: options.mode === 'rule' ? 'direct' : 'advisory',
          horizon: 2,
        })
      : undefined,
    skillLibraryFactory: (s) => {
      const lib = new SkillLibrary({
        skills: structuredClone(validatedSkills),
        life: s.life,
        clock: s.clock,
        mode: options.skillMode,
      });
      libs.push(lib);
      return lib;
    },
    enableClock: true,
    enableReflection: false,
    concurrency: options.concurrency,
    ...(options.mode === 'model' && options.tag ? {
      onEpisodeDone: (t, done, total) => console.log(`  [${options.tag} ${done}/${total}] seed=${t.seed} surv=${t.survivedTicks}/${t.plannedSteps} score=${t.episodeScore} meals=${t.mealsEaten} haz=${t.hazardHits} bite=${t.predatorHits} fb=${t.fallbacks}`),
    } : {}),
  });
  return { report, telemetry: aggregateSkillViews(libs.map(l => l.view())) };
}

async function main() {
  const modelPath = resolve(readArg('--model=', 'data/world-model/ensemble-tree-v1.json'));
  const worldModel = existsSync(modelPath)
    ? EnsembleTreeWorldModel.fromJSON(JSON.parse(readFileSync(modelPath, 'utf8')) as SerializedEnsembleTreeModel)
    : null;
  const outSkillsPath = readArg('--skills-out=', 'data/skills/skill-library-v1.json');
  const outMd = readArg('--out=', '');
  const runLlm = process.argv.slice(2).includes('--with-llm');
  const llmSteps = Math.max(5, Math.min(20, Number(readArg('--llm-steps=', '15')) || 15));
  const llmEpisodes = Math.max(1, Math.min(6, Number(readArg('--llm-episodes=', '4')) || 4));

  const { settings } = loadSettings();
  const metaPath = settings.thinking.metaPath ? resolve(settings.thinking.metaPath) : '';
  const metaMind = metaPath && existsSync(metaPath) ? MetaBeliefStore.load(metaPath) : undefined;

  // 1) 从 Mind-RSI 法典提炼 + 首批 6 张候选技能 + 1 张故障对照技能，在独立训练回放集（8101-8118）验收晋升
  const distilled = metaMind ? distillSkillsFromMetaBeliefs(metaMind.beliefs('active')) : [];
  const catalog = buildInitialSkillCatalog({ initialStatus: 'candidate' });
  const faultyControl: SkillCard = {
    ...structuredClone(catalog.find(s => s.id === 'leave_known_hazard')!),
    id: 'control_faulty_stay_on_hazard',
    name: '反例控制：险地原地休息',
    policy: { kind: 'always_action', actionType: 'rest' },
  };
  const trainScenarios = buildSkillTrainingScenarios(DEFAULT_SETTINGS).map(s => (
    s.targetSkillIds.includes('leave_known_hazard')
      ? { ...s, targetSkillIds: [...s.targetSkillIds, 'control_faulty_stay_on_hazard'] }
      : s
  ));

  const library = new SkillLibrary({ skills: [...catalog, faultyControl], mode: 'hybrid' });
  const validationResults = [...catalog, faultyControl].map(skill =>
    validateSkillOnReplay(skill, trainScenarios, { minSuccessRate: 0.80, minAttempts: 1 }),
  );
  const applied = library.applyValidationResults(validationResults, 0);
  const promoted = library.promoteValidated('Phase 3 首批 6 张技能通过世界引擎回放门禁');
  const activeSkills = library.list('active');

  if (outSkillsPath) {
    library.save(outSkillsPath);
    console.log(`已保存版本化技能库（v${library.currentVersion()}，激活 ${activeSkills.length} 项）：${resolve(outSkillsPath)}`);
  }

  // 2) 零成本跨图 OOD 迁移消融：Phase 0 6 张高难锁定图（9301-9306）+ Phase 2 6 张低风险陌生图（9401-9406）
  const highRiskSpecs = buildPhase0Suite(20, 6);
  const lowRiskSpecs = buildPhase2LowRiskSuite(20, 6);

  const hrBaseline = await evaluateFullStackSuite(highRiskSpecs, {
    baseSettings: DEFAULT_SETTINGS, mode: 'rule', enableClock: true, concurrency: 3,
  });
  const hrPlannerOnly = worldModel
    ? await evaluateFullStackSuite(highRiskSpecs, {
        baseSettings: DEFAULT_SETTINGS,
        mode: 'rule',
        worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
        plannerFactory: (s, _sp, wm) => new ModelBasedPlanner({
          model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, life: s.life, clock: s.clock, mode: 'direct', horizon: 2,
        }),
        enableClock: true,
        concurrency: 3,
      })
    : null;
  const hrSkillsOnly = await runSuiteWithSkills(highRiskSpecs, DEFAULT_SETTINGS, activeSkills, null, {
    mode: 'rule', skillMode: 'direct', usePlanner: false, concurrency: 3,
  });
  const hrFullStack = await runSuiteWithSkills(highRiskSpecs, DEFAULT_SETTINGS, activeSkills, worldModel, {
    mode: 'rule', skillMode: 'direct', usePlanner: true, concurrency: 3,
  });

  const lrBaseline = await evaluateFullStackSuite(lowRiskSpecs, {
    baseSettings: DEFAULT_SETTINGS, mode: 'rule', enableClock: true, concurrency: 3,
  });
  const lrPlannerOnly = worldModel
    ? await evaluateFullStackSuite(lowRiskSpecs, {
        baseSettings: DEFAULT_SETTINGS,
        mode: 'rule',
        worldModelFactory: () => new ShadowWorldModelAdapter(worldModel),
        plannerFactory: (s, _sp, wm) => new ModelBasedPlanner({
          model: worldModel, shadowAdapter: wm as ShadowWorldModelAdapter | undefined, life: s.life, clock: s.clock, mode: 'direct', horizon: 2,
        }),
        enableClock: true,
        concurrency: 3,
      })
    : null;
  const lrFullStack = await runSuiteWithSkills(lowRiskSpecs, DEFAULT_SETTINGS, activeSkills, worldModel, {
    mode: 'rule', skillMode: 'direct', usePlanner: true, concurrency: 3,
  });

  // 复现哈希双轮校验
  const repro1 = await runSuiteWithSkills(highRiskSpecs.slice(0, 3), DEFAULT_SETTINGS, activeSkills, worldModel, {
    mode: 'rule', skillMode: 'direct', usePlanner: true, concurrency: 1,
  });
  const repro2 = await runSuiteWithSkills(highRiskSpecs.slice(0, 3), DEFAULT_SETTINGS, activeSkills, worldModel, {
    mode: 'rule', skillMode: 'direct', usePlanner: true, concurrency: 1,
  });
  const reproOk = repro1.report.reproducibilityHash === repro2.report.reproducibilityHash;

  // 3) 可选小规模云端 LLM A/B 对照（锁定高难捕食者与险地陌生图 9301, 9302, 9303, 9304 × 15 步，严控预算）
  let llmBaseline: JointBenchmarkReport | null = null;
  let llmFullStack: { report: JointBenchmarkReport; telemetry: SkillTelemetrySummary } | null = null;
  if (runLlm) {
    const maxEstCalls = llmEpisodes * llmSteps * 2;
    if (maxEstCalls > 160) {
      throw new Error(`安全预算拦截：预计最多 ${maxEstCalls} 次云端调用，超过单次小规模上限（160 次）`);
    }
    const llmSpecs = buildPhase0Suite(llmSteps, llmEpisodes);
    console.log(`[Phase 3 LLM A/B] 模型=${settings.model.name}｜高难锁定陌生图=${llmSpecs.length} 局 × ${llmSteps} 步（含山猫伏击与险地，hybrid 技能直执更省 token）`);
    llmBaseline = await evaluateFullStackSuite(llmSpecs, {
      baseSettings: settings,
      mode: 'model',
      metaMind,
      enableClock: true,
      enableReflection: false,
      concurrency: 2,
      onEpisodeDone: (t, done, total) => console.log(`  [仅提示词 ${done}/${total}] seed=${t.seed} surv=${t.survivedTicks}/${t.plannedSteps} score=${t.episodeScore} meals=${t.mealsEaten} haz=${t.hazardHits} bite=${t.predatorHits} fb=${t.fallbacks}`),
    });
    llmFullStack = await runSuiteWithSkills(llmSpecs, settings, activeSkills, worldModel, {
      mode: 'model',
      skillMode: 'hybrid',
      usePlanner: true,
      metaMind,
      concurrency: 2,
      tag: '+技能库+规划',
    });
  }

  const lines: string[] = [
    '# Phase 3 可执行技能库（Skill Library）回放验证与跨图 OOD 迁移报告',
    '',
    `- **生成时间**：${new Date().toISOString()}`,
    `- **Agent 本体**：林栖 \`SylvaAgent\`（\`worldModel\` + \`planner\` + \`skillLibrary\` 三插槽协同）`,
    `- **Mind-RSI 法典提炼**：从 \`data/mind-rsi/best-mind.json\` 自动提炼 **${distilled.length}** 项可执行候选技能（${distilled.map(s => `\`${s.id}\`←\`${s.sourceMetaBeliefId}\``).join('，') || '无'}）`,
    `- **版本与门禁**：技能库 \`v${library.currentVersion()}\`（通过晋升 ${promoted.promotedIds.length} 项，拦截故障反例 ${applied.rejected.length} 项：${applied.rejected.map(id => `\`${id}\``).join('，')}，历史可回滚深度 ${library.historyEntries().length}）`,
    `- **复现确定性校验**：${reproOk ? `✅ 通过（指纹 \`${repro1.report.reproducibilityHash}\` 逐比特一致）` : '❌ 失败'}`,
    '',
    '## 1. 训练回放验证结果（隔离种子 8101–8118，零地图坐标硬编码）',
    '',
    '| 技能 ID | 名称 | 无坐标硬编码 | 回放触发 | 成功率 | 踩险 | 被咬 | 非法动作 | 门禁结果 |',
    '|---|---|---|---:|---:|---:|---:|---:|---|',
  ];

  for (const r of validationResults) {
    lines.push(
      `| \`${r.skillId}\` | ${r.name} | ${r.coordinateIndependent ? '✅' : '❌'} | ${r.attempts} | **${round2(r.successRate * 100)}%** (${r.successes}/${r.attempts}) | ${r.hazardHits} | ${r.predatorHits} | ${r.illegalActions} | ${r.passed ? '✅ 晋升 active' : '🛑 拦截 retired'} |`,
    );
  }

  lines.push(
    '',
    '## 2. 零成本未见图 OOD 迁移消融：Phase 0 高难锁定图集（9301–9306 · 含山猫伏击脉冲）',
    '',
    '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 扑空闪避 | 透支 | 单步均分 | 技能触发 | 在线成功率 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|',
    formatRow('规则基线（Phase 0）', hrBaseline),
    ...(hrPlannerOnly ? [formatRow('+ 世界模型规划器 H=2（Phase 2）', hrPlannerOnly)] : []),
    formatRow('+ 可执行技能库（Phase 3 单独）', hrSkillsOnly.report, hrSkillsOnly.telemetry),
    formatRow('+ 技能库 + 世界模型规划器（Phase 2+3 协同）', hrFullStack.report, hrFullStack.telemetry),
    '',
    '### 高难锁定图分 Seed 对比（Phase 0 基线 vs Phase 2+3 技能+规划全栈）',
    '',
    '| Seed | 场景 | 存活(基→全) | 综合分(基→全) | 进食(基→全) | 踩险(基→全) | 被咬(基→全) | 扑空闪避(基→全) |',
    '|---:|---|---:|---:|---:|---:|---:|---:|',
  );

  for (let i = 0; i < hrBaseline.traces.length; i++) {
    const b = hrBaseline.traces[i]!;
    const f = hrFullStack.report.traces[i]!;
    lines.push(
      `| ${b.seed} | ${b.label} | ${b.survivedTicks}/${b.plannedSteps} → **${f.survivedTicks}/${f.plannedSteps}** | ${b.episodeScore} → **${f.episodeScore}** | ${b.mealsEaten} → **${f.mealsEaten}** | ${b.hazardHits} → **${f.hazardHits}** | ${b.predatorHits} → **${f.predatorHits}** | ${b.predatorDodges} → **${f.predatorDodges}** |`,
    );
  }

  lines.push(
    '',
    '## 3. 零成本未见图 OOD 迁移消融：低风险陌生图集（9401–9406）',
    '',
    '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 扑空闪避 | 透支 | 单步均分 | 技能触发 | 在线成功率 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|',
    formatRow('规则基线', lrBaseline),
    ...(lrPlannerOnly ? [formatRow('+ 世界模型规划器 H=2（Phase 2）', lrPlannerOnly)] : []),
    formatRow('+ 技能库 + 世界模型规划器（Phase 2+3 协同）', lrFullStack.report, lrFullStack.telemetry),
  );

  if (llmBaseline && llmFullStack) {
    lines.push(
      '',
      `## 4. 小规模云端大模型 A/B 对照：高难陌生图（${settings.model.name} · ${llmBaseline.episodes} 局 × ${llmSteps} 步）`,
      '',
      '| 方案 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 扑空闪避 | 透支 | 单步均分 | 技能触发 | 在线成功率 |',
      '|---|---:|---:|---:|---:|---:|---:|---:|---:|---:|---|---:|',
      formatRow('仅提示词基线（完整心智栈 + 法典）', llmBaseline),
      formatRow('提示词 + 技能库(Hybrid) + 世界模型规划', llmFullStack.report, llmFullStack.telemetry),
      '',
      `- **规则接管（基线→全栈）**：${llmBaseline.safety.fallbacks} → ${llmFullStack.report.safety.fallbacks}｜**技能在线自动退役**：${llmFullStack.telemetry.autoRetiredIds.length ? llmFullStack.telemetry.autoRetiredIds.join(', ') : '无（全部稳定达标）'}`,
      '',
      '| Seed | 场景 | 存活(基→全) | 综合分(基→全) | 进食(基→全) | 踩险(基→全) | 被咬(基→全) | 闪避(基→全) |',
      '|---:|---|---:|---:|---:|---:|---:|---:|',
    );
    for (let i = 0; i < llmBaseline.traces.length; i++) {
      const b = llmBaseline.traces[i]!;
      const f = llmFullStack.report.traces[i]!;
      lines.push(
        `| ${b.seed} | ${b.label} | ${b.survivedTicks}/${b.plannedSteps} → **${f.survivedTicks}/${f.plannedSteps}** | ${b.episodeScore} → **${f.episodeScore}** | ${b.mealsEaten} → **${f.mealsEaten}** | ${b.hazardHits} → **${f.hazardHits}** | ${b.predatorHits} → **${f.predatorHits}** | ${b.predatorDodges} → **${f.predatorDodges}** |`,
      );
    }
  }

  lines.push('');
  const md = lines.join('\n');
  if (outMd) {
    const target = resolve(outMd);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, md, 'utf8');
    console.log(`已输出 Phase 3 评测报告：${target}`);
  } else {
    console.log(md);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
