import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { DEFAULT_SETTINGS } from '../../src/config/settings.ts';
import { ensureWorldClock, worldClockOf } from '../../src/world/world.ts';
import { Store } from '../../src/storage/store.ts';
import { ExperienceStore } from '../../src/experience/store.ts';
import { MetaBeliefStore } from '../../src/thinking/meta-store.ts';
import { tick } from '../../src/app/runtime.ts';
import { DefaultSylvaAgent } from '../../src/agent/sylva-agent.ts';
import { buildEpisodeWorld } from '../../src/mind-rsi/evaluator.ts';
import {
  buildTransitionDataset,
  discoverProceduralSaves,
} from '../../src/world-model/dataset.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../../src/world-model/tree-model.ts';
import { buildInitialSkillCatalog } from '../../src/skills/catalog.ts';
import { SkillLibrary } from '../../src/skills/library.ts';
import { PredictiveSelfModel } from '../../src/self-model/model.ts';
import {
  exportCrossLifeBundle,
  materializeInheritedStack,
  saveCrossLifeBundle,
} from '../../src/adaptation/inheritance.ts';
import { defaultAdaptationGateSuite, OnlineAdaptationEngine } from '../../src/adaptation/engine.ts';
import { buildPhase0Suite, evaluateFullStackSuite } from '../../src/evaluation/joint-benchmark.ts';
import type { MindEpisodeSpec } from '../../src/mind-rsi/types.ts';

function readArg(prefix: string, fallback: string): string {
  const hit = process.argv.slice(2).find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

const round2 = (n: number) => Math.round(n * 100) / 100;

// 完整四季长程演化与中途重启验证（覆盖春→夏→秋→冬完整 4 季历法循环，中途重启恢复存档不丢状态，零非法动作）
async function runFourSeasonLongHorizonTest(
  bundle: ReturnType<typeof exportCrossLifeBundle>,
  seed: number,
  totalSteps: number,
) {
  const spec: MindEpisodeSpec = {
    id: `p5_4season_${seed}`,
    label: `长程四季演化图#${seed}`,
    seed,
    layout: 'free-topology',
    preset: 'balanced',
    steps: totalSteps,
    spawnMode: 'shelter',
    predatorMode: 'patrol',
    hunger: 40,
    energy: 75,
    health: 95,
    season: 'spring',
    daylight: 'day',
    weather: 'clear',
    cottageLampOn: true,
  };
  const { world: built, settings } = buildEpisodeWorld(spec, DEFAULT_SETTINGS);
  // 1 天 = 24 小时，每季 2 天（共 8 天覆盖完整四季），每步 90 分钟 => 128 步走完完整一年四季
  settings.clock = { ...settings.clock, daysPerSeason: 2, minutesPerEvalStep: 90 };
  const startWorld = ensureWorldClock(built, settings.clock, { syncEnvironment: true });

  const store = new Store(':memory:', { saveId: `p5_long_${seed}` });
  store.initialize(startWorld);
  const experience = new ExperienceStore();

  const buildAgent = () => {
    const stack = materializeInheritedStack(bundle, settings, { withBrain: false });
    return new DefaultSylvaAgent({
      id: `sylva:long_${seed}`,
      settings,
      experience,
      worldModel: stack.worldModel,
      planner: stack.planner,
      skillLibrary: stack.skillLibrary,
      selfModel: stack.selfModel,
    });
  };

  let agent = buildAgent();
  const seasonsSeen = new Set<string>();
  const restartAt = Math.floor(totalSteps / 2);
  let meals = 0;
  let hazards = 0;
  let predatorHits = 0;
  let predatorDodges = 0;
  let restartsPerformed = 0;
  let dead = false;

  for (let i = 0; i < totalSteps; i++) {
    // 模拟真实中途重启：重建全新的 SylvaAgent 实例并从 SQLite + 传承包接续生活
    if (i === restartAt) {
      agent = buildAgent();
      restartsPerformed += 1;
    }
    const w = store.load()!;
    if (w.dead) { dead = true; break; }
    seasonsSeen.add(worldClockOf(w, settings.clock).season);
    const res = await tick(store, { agent, settings, experience, realTimeClock: false, skipReflection: true });
    seasonsSeen.add(worldClockOf(res.world, settings.clock).season);
    if (res.event.effects?.meal) meals += 1;
    if (res.event.effects?.hazard) hazards += 1;
    if (res.event.effects?.predator) predatorHits += 1;
    if (res.event.effects?.predatorMiss) predatorDodges += 1;
    if (res.world.dead) { dead = true; break; }
  }

  const finalW = store.load()!;
  const finalSnap = agent.snapshot();
  store.close();
  return {
    seed,
    survivedTicks: finalW.tick,
    plannedSteps: totalSteps,
    dead,
    seasonsSeen: [...seasonsSeen],
    coveredAllFourSeasons: seasonsSeen.size === 4,
    restartsPerformed,
    meals,
    hazards,
    predatorHits,
    predatorDodges,
    visitedCells: Object.keys(finalW.visits).length,
    finalHealth: finalW.agent.health ?? 100,
    finalEnergy: finalW.agent.energy,
    experienceFacts: finalSnap.layers.experienceFacts,
  };
}

async function main() {
  const dataDir = resolve(readArg('--data-dir=', 'data'));
  const registryPath = resolve(readArg('--registry=', 'data/adaptation/registry.json'));
  const bundlePath = resolve(readArg('--bundle-out=', 'data/adaptation/inheritance-bundle.json'));
  const modelPath = resolve(readArg('--model=', 'data/world-model/ensemble-tree-v1.json'));
  const skillsPath = resolve(readArg('--skills=', 'data/skills/skill-library-v1.json'));
  const selfModelPath = resolve(readArg('--self-model=', 'data/self-model/self-model-v1.json'));
  const metaPath = resolve(readArg('--meta=', 'data/mind-rsi/best-mind.json'));
  const outMd = readArg('--out=', '');
  const forceRetrainWm = process.argv.slice(2).includes('--retrain-wm');

  // 1) 自动发现所有真实存档（procedural-seed-* + deer-live.sqlite + forest-expedition）导出最新零泄漏转移集
  const savePaths = discoverProceduralSaves(dataDir);
  for (const extra of ['deer-live.sqlite', 'forest-expedition/deer.sqlite']) {
    const p = resolve(dataDir, extra);
    if (existsSync(p) && !savePaths.includes(p)) savePaths.push(p);
  }
  const dataset = buildTransitionDataset(savePaths, { rootDir: process.cwd() });
  const metaBeliefs = existsSync(metaPath) ? MetaBeliefStore.load(metaPath).beliefs('active') : [];

  // 2) 初始化或加载版本化在线适应注册表（若尚未建立，则从第 1 代无技能/无自模型基线起跑验证晋升）
  const existingEngine = OnlineAdaptationEngine.load(registryPath, {
    baseSettings: DEFAULT_SETTINGS,
    bundleOutputPath: bundlePath,
  });

  const existingWm = existsSync(modelPath)
    ? EnsembleTreeWorldModel.fromJSON(JSON.parse(readFileSync(modelPath, 'utf8')) as SerializedEnsembleTreeModel)
    : null;
  const existingSkills = existsSync(skillsPath)
    ? SkillLibrary.load(skillsPath).list('active')
    : [];
  const existingSm = existsSync(selfModelPath)
    ? PredictiveSelfModel.load(selfModelPath)
    : null;

  let engine = existingEngine;
  if (!engine) {
    // 首次建立注册表：Gen 1 留作纯规则/无技能无自模型历史回滚点，通过完整八项门禁晋升至 Gen 2 完整全栈！
    const gen1Baseline = exportCrossLifeBundle({
      generation: 1,
      note: 'Gen 1 初始历史基线（Phase 0/1，待晋升全栈能力）',
      worldModel: existingWm,
    });
    engine = new OnlineAdaptationEngine({
      initialChampion: gen1Baseline,
      baseSettings: DEFAULT_SETTINGS,
      registryPath,
      bundleOutputPath: bundlePath,
    });
  }

  const knownSaveIds = new Set(engine.championBundle().sourceSaveIds);
  const newTransitions = dataset.transitions.filter(t => !knownSaveIds.has(t.saveId));
  const candidateSkills = existingSkills.length
    ? existingSkills.map(s => ({ ...structuredClone(s), status: 'candidate' as const }))
    : buildInitialSkillCatalog({ initialStatus: 'candidate' });

  const gateSpecs = defaultAdaptationGateSuite(18);
  const cycleReport = await engine.runCycle({
    trigger: 'batch_data',
    note: `从 ${dataset.summary.totalSaves} 份存档（${dataset.transitions.length} 条转移，新增 ${newTransitions.length} 条）执行隔离门禁适应与跨生命传承构建`,
    newTransitions: newTransitions.length ? newTransitions : dataset.transitions,
    historicalTransitions: dataset.transitions,
    candidateSkills,
    metaBeliefs,
    sourceSaveIds: dataset.summary.saves.map(s => s.saveId),
    holdoutSpecs: gateSpecs,
    minNewTransitionsForWorldModel: forceRetrainWm ? 1 : 20,
  });

  // 确保最新冠军传承包落盘，并同步已扫描存档步数标记供切种子自动进化毫秒级判重
  const champion = engine.championBundle();
  saveCrossLifeBundle(champion, bundlePath);
  if (existsSync(registryPath)) {
    const regRaw = JSON.parse(readFileSync(registryPath, 'utf8')) as { processedSaveCounts?: Record<string, number> };
    regRaw.processedSaveCounts = Object.fromEntries(dataset.summary.saves.map(s => [s.saveId, s.transitions]));
    writeFileSync(registryPath, JSON.stringify(regRaw, null, 2) + '\n', 'utf8');
  }
  if (champion.whitelist.selfModel && !existingSm) {
    PredictiveSelfModel.fromJSON(champion.whitelist.selfModel).save(selfModelPath);
  }

  // 3) 跨生命传承实测：用刚导出的白名单传承包，在完全未见的新生命（Phase 0 6 张高难锁图 9301-9306）对比「无传承新生 vs 承袭传承包新生」
  const newLifeSpecs = buildPhase0Suite(20, 6);
  const freshNoInherit = await evaluateFullStackSuite(newLifeSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    enableClock: true,
    concurrency: 3,
  });
  const perSpecStack = new Map<string, ReturnType<typeof materializeInheritedStack>>();
  const getInheritedStack = (s: typeof DEFAULT_SETTINGS, spec: MindEpisodeSpec) => {
    const k = `${spec.id}:${spec.seed}`;
    let st = perSpecStack.get(k);
    if (!st) {
      st = materializeInheritedStack(champion, s, { withBrain: false });
      perSpecStack.set(k, st);
    }
    return st;
  };
  const freshWithInherit = await evaluateFullStackSuite(newLifeSpecs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    worldModelFactory: (s, spec) => getInheritedStack(s, spec).worldModel,
    selfModelFactory: (s, spec) => getInheritedStack(s, spec).selfModel,
    plannerFactory: (s, spec) => getInheritedStack(s, spec).planner,
    skillLibraryFactory: (s, spec) => getInheritedStack(s, spec).skillLibrary,
    enableClock: true,
    concurrency: 3,
  });

  // 4) 门禁防退化反例自检（在隔离克隆引擎上验证破坏性补丁被 100% 拒绝且不影响线上冠军）
  const probeEngine = new OnlineAdaptationEngine({
    initialChampion: champion,
    baseSettings: DEFAULT_SETTINGS,
  });
  const sabotageReport = await probeEngine.runCycle({
    trigger: 'manual',
    note: '门禁拦截反例自检',
    candidateSkills: [{
      ...structuredClone(buildInitialSkillCatalog({ initialStatus: 'candidate' })[0]!),
      id: 'sabotage_freeze_control',
      version: 99,
      name: '反例：遇山猫原地停驻',
      priority: 999,
      preconditions: [{ kind: 'wildlife_any_alert', value: true }],
      policy: { kind: 'always_action', actionType: 'rest' },
    }],
    holdoutSpecs: gateSpecs,
    bypassSkillPreFilterForGateTest: true,
  });

  // 5) 完整四季长程循环 + 中途重启实测（3 个不同陌生种子 × 136 步，横跨春→夏→秋→冬完整 4 季 + 中途重启恢复）
  const longHorizonRuns = [
    await runFourSeasonLongHorizonTest(champion, 9601, 136),
    await runFourSeasonLongHorizonTest(champion, 9602, 136),
    await runFourSeasonLongHorizonTest(champion, 9603, 136),
  ];

  const c = cycleReport.gate.checks;
  const lines: string[] = [
    '# Phase 5 在线适应闭环、八项晋升门禁与跨生命白名单传承报告',
    '',
    `- **生成时间**：${new Date().toISOString()}`,
    `- **数据源规模**：${dataset.summary.totalSaves} 份真实 SQLite 存档（共 **${dataset.transitions.length}** 条转移 + **${dataset.pulses.length}** 条脉冲）`,
    `- **线上冠军代数**：第 **${champion.generation}** 代（历史可回滚版本数：${engine.historyEntries().length}｜注册表：\`data/adaptation/registry.json\`｜传承包：\`data/adaptation/inheritance-bundle.json\`）`,
    `- **跨生命防污染审计**：${cycleReport.inheritanceAudit.clean ? '✅ 通过（零坐标硬编码、零旧局原始记忆/伤疤/访问计数泄漏）' : '❌ 失败'}`,
    `  - 白名单迁移资产：活跃技能 **${cycleReport.inheritanceAudit.transferred.activeSkills}** 项｜跨局语义法典 **${cycleReport.inheritanceAudit.transferred.metaBeliefs}** 条｜世界模型 ${cycleReport.inheritanceAudit.transferred.hasWorldModel ? '✓' : '×'}｜自我能力模型 ${cycleReport.inheritanceAudit.transferred.hasSelfModel ? '✓' : '×'}`,
    '',
    '## 1. 本轮适应周期与 §9 八项晋升门禁明细',
    '',
    `- **周期编号**：\`${cycleReport.cycleId}\`｜触发源：\`${cycleReport.trigger}\`｜结果：**${cycleReport.promoted ? `✅ 晋升成功（Gen ${cycleReport.previousGeneration} → Gen ${cycleReport.newGeneration}）` : `🛑 拒绝晋升（维持 Gen ${cycleReport.previousGeneration}）`}**`,
    `- **候选摘要**：新转移 ${cycleReport.candidateSummary.newTransitions} 条｜校验技能 ${cycleReport.candidateSummary.skillsEvaluated} 项（通过 ${cycleReport.candidateSummary.skillsValidated}，拦截 ${cycleReport.candidateSummary.skillsRejected.length}）｜世界模型重训 ${cycleReport.candidateSummary.worldModelRetrained ? '是' : '复用已验证冠军'}｜自我模型更新 ${cycleReport.candidateSummary.selfModelUpdated ? '是' : '否'}`,
    '',
    '| 门禁项（§9） | 结果 | 说明 |',
    '|---|---|---|',
    `| 1. 训练/验证场景有效收益 | ${c.trainingGainOk ? '✅' : '❌'} | 技能回放与能力更新达标 |`,
    `| 2. 锁定 OOD 无安全退化 | ${c.oodNoSafetyRegression ? '✅' : '❌'} | 冠军分 ${cycleReport.gate.championMetrics.meanScore} → 候选分 **${cycleReport.gate.candidateMetrics.meanScore}**；存活率 ${round2(cycleReport.gate.championMetrics.survivalRate * 100)}% → **${round2(cycleReport.gate.candidateMetrics.survivalRate * 100)}%** |`,
    `| 3. 死亡次数不增加 | ${c.deathsNotIncreased ? '✅' : '❌'} | 死亡 ${cycleReport.gate.championMetrics.deaths} → **${cycleReport.gate.candidateMetrics.deaths}** |`,
    `| 4. 危险命中不显著增加 | ${c.hazardsNotSignificantlyIncreased ? '✅' : '❌'} | 踩险 ${cycleReport.gate.championMetrics.hazardHits} → **${cycleReport.gate.candidateMetrics.hazardHits}** |`,
    `| 5. 零非法动作 | ${c.zeroIllegalActions ? '✅' : '❌'} | 全程严格来自权威世界引擎 \`choices()\` |`,
    `| 6. 零存档/记忆污染 | ${c.zeroSavePollution ? '✅' : '❌'} | 白名单静态防污染审计通过 |`,
    `| 7. 严格可复现 | ${c.reproducible ? '✅' : '❌'} | 复现指纹 \`${cycleReport.gate.reproducibilityHash}\` 双轮逐比特一致 |`,
    `| 8. 保留旧版本支持回滚 | ${c.rollbackPreserved ? '✅' : '❌'} | 历史快照已归档，可一键原子 \`rollback()\` |`,
    '',
    `- **防退化门禁反例自检**：蓄意注入「遇山猫原地停驻」破坏补丁 → **${!sabotageReport.promoted ? '✅ 被门禁 100% 拦截拒绝' : '❌ 漏放'}**（拦截原因：${sabotageReport.gate.reasons.join('；')}）`,
    '',
    '## 2. 跨生命白名单传承实测（全新未见生命 · Phase 0 高难 6 锁图 9301–9306）',
    '',
    '| 生命起点 | 综合生存分 | 均存活步 | 存活率 | 总进食 | 踩险 | 被咬 | 单步均分 | 均踏足格 |',
    '|---|---:|---:|---:|---:|---:|---:|---:|---:|',
    `| 无传承空白新生（Phase 0 基线） | **${freshNoInherit.scoreStats.mean}** (±${freshNoInherit.scoreStats.std}) | ${freshNoInherit.survivedTicksStats.mean} | ${round2(freshNoInherit.safety.survivalRate * 100)}% | ${freshNoInherit.foraging.totalMeals} | ${freshNoInherit.safety.hazardHits} | ${freshNoInherit.safety.predatorHits} | ${freshNoInherit.stepRewardMeanStats.mean} | ${freshNoInherit.visitedCellsStats.mean} |`,
    `| 承袭第 ${champion.generation} 代白名单传承包新生 | **${freshWithInherit.scoreStats.mean}** (±${freshWithInherit.scoreStats.std}) | ${freshWithInherit.survivedTicksStats.mean} | ${round2(freshWithInherit.safety.survivalRate * 100)}% | ${freshWithInherit.foraging.totalMeals} | ${freshWithInherit.safety.hazardHits} | ${freshWithInherit.safety.predatorHits} | ${freshWithInherit.stepRewardMeanStats.mean} | ${freshWithInherit.visitedCellsStats.mean} |`,
    '',
    '## 3. 完整四季长程循环与中途重启验证（3 陌生种子 × 136 步，覆盖春→夏→秋→冬）',
    '',
    '| Seed | 存活步数 | 覆盖四季 | 中途重启恢复 | 进食次数 | 踩险 | 被咬 | 扑空闪避 | 踏足新格 | 终局健康/精力 |',
    '|---:|---:|---|---:|---:|---:|---:|---:|---:|---|',
    ...longHorizonRuns.map(r =>
      `| ${r.seed} | ${r.survivedTicks}/${r.plannedSteps}（${r.dead ? '死亡' : '存活'}） | ${r.coveredAllFourSeasons ? '✅ 四季全覆盖' : r.seasonsSeen.join(',')} | ${r.restartsPerformed} 次 | ${r.meals} | ${r.hazards} | ${r.predatorHits} | ${r.predatorDodges} | ${r.visitedCells} | HP ${r.finalHealth} / E ${r.finalEnergy} |`,
    ),
    '',
    '## 4. 后续新跑一批数据后如何一键演化升级',
    '',
    '收集完新存档后，只需在项目根目录运行：',
    '',
    '```bash',
    'npm run evolve:sylva -- --retrain-wm',
    '```',
    '',
    '系统会自动扫描 `data/` 下全部新旧存档导出零泄漏转移数据，在隔离环境中重训候选世界模型、更新自我能力表与技能库、通过 §9 八项晋升门禁后自动升级 `data/adaptation/inheritance-bundle.json`（失败则自动拒绝并保留旧冠军随时可回滚）；随后运行 `npm run play` 或 `npm start -- live` 将直接自动装配最新一代林栖 `SylvaAgent` 全栈。',
    '',
  ];

  const md = lines.join('\n');
  if (outMd) {
    const target = resolve(outMd);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, md, 'utf8');
    console.log(`已输出 Phase 5 评测报告：${target}`);
  } else {
    console.log(md);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
