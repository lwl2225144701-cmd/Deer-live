#!/usr/bin/env node
/**
 * Mind-RSI V1.1：心智层（跨地图通用生存法则库）自主进化闭环
 *
 * 与权重级 GRPO 互补，不训练神经网络参数，而是通过：
 * 1. 多高难复杂随机图无头并发试活（重伤山猫伏击 / 寒雪极夜低精力 / 险地极饿 / 残精遇袭 / 长程饥寒续航）
 * 2. 携带历史负反馈的失败复盘与受控变异（add / rewrite / retire，防坐标记忆、防过度泛化）
 * 3. 试活早停预筛 + 5 张锁定未见陌生图双轨 A/B 晋升门禁，只有真变强才原子写入 best-mind.json
 *
 * 用法：
 *   npm run rsi:mind -- --dry-run                             # 离线校验架构、随机图剧本与门禁（零 API 消耗）
 *   npm run rsi:mind -- --rounds 3 --steps 20                 # 连续跑 3 轮高难心智层自主进化
 *   npm run rsi:mind -- --eval-only                           # 在陌生随机图上对比“无通用法则 vs 当前 best-mind”
 */

import { existsSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadSettings } from '../src/config/settings.ts';
import { assertModelReady, describeModel } from '../src/agent/client.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import { buildHoldoutSuite, buildTrialSuite, evaluateSuite } from '../src/mind-rsi/evaluator.ts';
import { buildCanonicalLifesaveDeck, evaluateLifesaveDeck, extractLifesaveCardsFromSave } from '../src/mind-rsi/lifesave.ts';
import { extractSaveTrace } from '../src/mind-rsi/archive.ts';
import { runMindRsiRound } from '../src/mind-rsi/loop.ts';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const args = process.argv.slice(2);

function getNumArg(flag, fallback, min) {
  const idx = args.indexOf(flag);
  if (idx < 0) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) ? Math.max(min, Math.floor(val)) : fallback;
}

function getFloatArg(flag, fallback, min) {
  const idx = args.indexOf(flag);
  if (idx < 0) return fallback;
  const val = Number(args[idx + 1]);
  return Number.isFinite(val) ? Math.max(min, val) : fallback;
}

function getStrArg(flag) {
  const idx = args.indexOf(flag);
  return idx >= 0 && args[idx + 1] ? args[idx + 1].trim() : null;
}

function getStrListArgs(flag) {
  const values = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === flag && args[i + 1]) {
      for (const part of args[i + 1].split(',')) {
        const trimmed = part.trim();
        if (trimmed) values.push(trimmed);
      }
      i++;
    } else if (args[i].startsWith(`${flag}=`)) {
      for (const part of args[i].slice(flag.length + 1).split(',')) {
        const trimmed = part.trim();
        if (trimmed) values.push(trimmed);
      }
    }
  }
  return values;
}

const dryRun = args.includes('--dry-run');
const evalOnly = args.includes('--eval-only');
const aaCheck = args.includes('--aa-check');
const lifesaveOnly = args.includes('--lifesave-only');
const noLifesave = args.includes('--no-lifesave');
const fresh = args.includes('--fresh');
const rounds = getNumArg('--rounds', 1, 1);
const steps = getNumArg('--steps', 20, 6);
const trialEpisodes = getNumArg('--trial-episodes', 3, 1);
const holdoutEpisodes = getNumArg('--holdout-episodes', 4, 1);
const holdoutRepeats = getNumArg('--holdout-repeats', 1, 1);
const concurrency = getNumArg('--concurrency', 2, 1);
const maxActive = getNumArg('--max-active', 10, 3);
const minHoldoutGain = getFloatArg('--min-gain', 2.0, 0);
const evolverReasoningArg = getStrArg('--evolver-reasoning');
const outputDir = resolve(ROOT, getStrArg('--mind-dir') || 'data/mind-rsi');
const bestMindPath = join(outputDir, 'best-mind.json');
const fromSaves = getStrListArgs('--from-save').map(p => resolve(ROOT, p));

function nextRoundNumber(dir) {
  if (!existsSync(dir)) return 1;
  let max = 0;
  for (const name of readdirSync(dir)) {
    const match = /^round-(\d+)$/.exec(name);
    if (match) max = Math.max(max, Number(match[1]));
  }
  return max + 1;
}

async function main() {
  const { settings } = loadSettings(process.env, ROOT);
  const currentMind = fresh ? new MetaBeliefStore() : MetaBeliefStore.load(bestMindPath);
  const realWorldTraces = fromSaves.map(savePath => extractSaveTrace(savePath));
  const lifesaveCards = noLifesave
    ? []
    : [
      ...buildCanonicalLifesaveDeck(settings),
      ...fromSaves.flatMap(savePath => extractLifesaveCardsFromSave(savePath, 6)),
    ];
  // 行动期保持低思考提速，反思变异期每轮仅调 1 次，默认将 low 自动提档到 medium（可用 --evolver-reasoning 覆盖）。
  const evolverReasoningEffort = evolverReasoningArg === 'inherit'
    ? undefined
    : (evolverReasoningArg
      || (settings.model.provider === 'openai-compatible' && settings.model.reasoningEffort === 'low' ? 'medium' : undefined));

  console.log(`Mind-RSI V3.0 就绪 | 模型：${describeModel(settings.model)} | 评估温度：0(贪心) | 死局考卡：${lifesaveCards.length} 张 | 盲考复核：${holdoutRepeats}x | 反思思考档位：${evolverReasoningEffort || settings.model.reasoningEffort || '默认'} | 并发：${concurrency} | 输出目录：${outputDir}`);
  console.log(`当前最优《林间生存法典》：第 ${currentMind.generation()} 代（生效 ${currentMind.beliefs('active').length} 条）`);
  if (lifesaveCards.length) {
    const realCount = lifesaveCards.filter(c => c.source !== 'canonical').length;
    const byCat = { early_warning: 0, predator_escape: 0, hazard_escape: 0, survival_balance: 0, routine_habitat: 0 };
    for (const c of lifesaveCards) byCat[c.category] += 1;
    console.log(`血泪死局考卡库：共 ${lifesaveCards.length} 张（经典 ${lifesaveCards.length - realCount} + 真实 3D 存档 ${realCount} | 预警避险 ${byCat.early_warning} / 照面逃生 ${byCat.predator_escape} / 险地脱困 ${byCat.hazard_escape} / 体能续航 ${byCat.survival_balance} / 作息栖息 ${byCat.routine_habitat}）`);
  }
  if (realWorldTraces.length) {
    console.log(`真实世界实战战例（只读导入 ${realWorldTraces.length} 份）：`);
    for (const r of realWorldTraces) {
      console.log(`  - ${r.sourceLabel}：存活 ${r.survivedTicks} 步 | ${r.dead ? `终局(${r.deathCause})` : '存活'} | 被咬 ${r.predatorHits}（脉冲 ${r.pulseBites} / 回合 ${r.turnBites}）| 险地 ${r.hazardHits} | 透支 ${r.exhaustionTicks} | 关键片段 ${r.criticalMoments.length} 条`);
      for (const f of r.tacticalFindings) console.log(`    · ${f}`);
    }
  }

  if (dryRun) {
    const trial = buildTrialSuite(1, trialEpisodes, steps);
    const holdout = buildHoldoutSuite(steps, holdoutEpisodes);
    console.log(`[dry-run] 高难试活剧本 ${trial.length} 局（每局 ${steps} 步）：${trial.map(s => `${s.label}(seed=${s.seed})`).join(' | ')}`);
    console.log(`[dry-run] 锁定未见验收剧本 ${holdout.length} 局（复核 ${holdoutRepeats}x）：${holdout.map(s => `${s.label}(seed=${s.seed})`).join(' | ')}`);
    console.log(`[dry-run] 门禁：minHoldoutGain=+${minHoldoutGain} | maxActive=${maxActive} | concurrency=${concurrency} | evolverReasoning=${evolverReasoningEffort || 'inherit'} | bestMindPath=${bestMindPath}`);
    console.log('✅ Mind-RSI V3.0 离线自检通过（未调用模型、未写入文件）。');
    return;
  }

  assertModelReady(settings.model);

  if (aaCheck) {
    if (lifesaveCards.length) {
      console.log(`\n▶ [A/A 死局考卡校准 1/2] 同一法典（第 ${currentMind.generation()} 代）评估 ${lifesaveCards.length} 张单步死局考卡...`);
      const ls1 = await evaluateLifesaveDeck(lifesaveCards, { baseSettings: settings, metaMind: currentMind, concurrency });
      console.log(`  · 第 1 遍：救命 ${ls1.saved}/${ls1.total}（${Math.round(ls1.passRate * 100)}%）| 预警 ${ls1.byCategory.early_warning.saved}/${ls1.byCategory.early_warning.total} | 逃生 ${ls1.byCategory.predator_escape.saved}/${ls1.byCategory.predator_escape.total} | 险地 ${ls1.byCategory.hazard_escape.saved}/${ls1.byCategory.hazard_escape.total} | 续航 ${ls1.byCategory.survival_balance.saved}/${ls1.byCategory.survival_balance.total} | 作息 ${ls1.byCategory.routine_habitat.saved}/${ls1.byCategory.routine_habitat.total}`);
      console.log(`▶ [A/A 死局考卡校准 2/2] 完全相同的法典第 2 次评估...`);
      const ls2 = await evaluateLifesaveDeck(lifesaveCards, { baseSettings: settings, metaMind: currentMind, concurrency });
      const flips = ls1.results.filter((r, i) => r.saved !== ls2.results[i]?.saved).length;
      const rateDiff = Math.round((ls2.passRate - ls1.passRate) * 1000) / 10;
      console.log(`  · 第 2 遍：救命 ${ls2.saved}/${ls2.total}（${Math.round(ls2.passRate * 100)}%）`);
      console.log(`=== 单步死局考卡 A/A 校准结论：救命率差 ${rateDiff >= 0 ? '+' : ''}${rateDiff}% | 翻转题数 ${flips}/${ls1.total} ===`);
    }
    if (lifesaveOnly) return;
    const holdout = buildHoldoutSuite(steps, holdoutEpisodes);
    const logEp = (tag) => (trace, done, total) => {
      console.log(`  · [${tag} ${done}/${total}] ${trace.label}：得分 ${trace.score} | ${trace.dead ? `死亡(${trace.deathCause ?? 'unknown'})@${trace.survivedTicks}` : `存活 ${trace.survivedTicks}/${trace.plannedSteps}`} | 被咬 ${trace.predatorHits} | 险地 ${trace.hazardHits}`);
    };
    console.log(`\n▶ [A/A 噪声校准 1/2] 同一法则库（第 ${currentMind.generation()} 代）第 1 次评估 ${holdout.length} 张锁定陌生图（temperature=0, 复核 ${holdoutRepeats}x）...`);
    const run1 = await evaluateSuite(holdout, { baseSettings: settings, metaMind: currentMind, concurrency, repeats: holdoutRepeats, onEpisodeDone: logEp('A/A-1') });
    console.log(`\n▶ [A/A 噪声校准 2/2] 完全相同的法则库第 2 次评估...`);
    const run2 = await evaluateSuite(holdout, { baseSettings: settings, metaMind: currentMind, concurrency, repeats: holdoutRepeats, onEpisodeDone: logEp('A/A-2') });
    const meanDelta = Math.round((run2.metrics.meanScore - run1.metrics.meanScore) * 100) / 100;
    const perMapDiffs = holdout.map(spec => {
      const s1 = run1.traces.filter(t => t.specId === spec.id).map(t => t.score);
      const s2 = run2.traces.filter(t => t.specId === spec.id).map(t => t.score);
      const m1 = s1.reduce((a, b) => a + b, 0) / s1.length;
      const m2 = s2.reduce((a, b) => a + b, 0) / s2.length;
      return { label: spec.label, m1: Math.round(m1 * 100) / 100, m2: Math.round(m2 * 100) / 100, diff: Math.round((m2 - m1) * 100) / 100 };
    });
    const maxAbsDiff = Math.max(...perMapDiffs.map(d => Math.abs(d.diff)));
    console.log(`\n=== A/A 噪声校准结论 ===`);
    for (const d of perMapDiffs) console.log(`  - ${d.label}：${d.m1} vs ${d.m2}（差 ${d.diff >= 0 ? '+' : ''}${d.diff}）`);
    console.log(`均分：${run1.metrics.meanScore} vs ${run2.metrics.meanScore}（噪声差 ${meanDelta >= 0 ? '+' : ''}${meanDelta}）| 死亡：${run1.metrics.deaths} vs ${run2.metrics.deaths} | 单图最大波动：±${maxAbsDiff}`);
    return;
  }

  if (evalOnly) {
    if (lifesaveCards.length) {
      console.log(`\n▶ [死局考卡对照] 裸心智 vs 第 ${currentMind.generation()} 代法典（${lifesaveCards.length} 张单步死局卡）...`);
      const bareLs = await evaluateLifesaveDeck(lifesaveCards, { baseSettings: settings, metaMind: new MetaBeliefStore(), concurrency });
      const curLs = await evaluateLifesaveDeck(lifesaveCards, { baseSettings: settings, metaMind: currentMind, concurrency });
      const lsDiff = curLs.saved - bareLs.saved;
      console.log(`死局救命：裸心智 ${bareLs.saved}/${bareLs.total}（${Math.round(bareLs.passRate * 100)}%）-> 当前法典 ${curLs.saved}/${curLs.total}（${Math.round(curLs.passRate * 100)}%，${lsDiff >= 0 ? '+' : ''}${lsDiff} 张）`);
      if (lifesaveOnly) return;
    }
    const holdout = buildHoldoutSuite(steps, holdoutEpisodes);
    console.log(`\n▶ [对照 1/2] 裸心智基线（无跨局通用法则）验收 ${holdout.length} 张高难陌生随机图（并发=${concurrency}）...`);
    const bare = await evaluateSuite(holdout, { baseSettings: settings, metaMind: new MetaBeliefStore(), concurrency });
    console.log(`裸心智均分：${bare.metrics.meanScore} | 存活率：${Math.round(bare.metrics.survivalRate * 100)}% | 被咬：${bare.metrics.predatorHits} | 险地：${bare.metrics.hazardHits} | 透支：${bare.metrics.exhaustionTicks} | 饥饿顶格：${bare.metrics.starvationTicks}`);

    console.log(`\n▶ [对照 2/2] 当前最优法则库（第 ${currentMind.generation()} 代，${currentMind.beliefs('active').length} 条）验收...`);
    const evolved = await evaluateSuite(holdout, { baseSettings: settings, metaMind: currentMind, concurrency });
    const diff = evolved.metrics.meanScore - bare.metrics.meanScore;
    console.log(`最优法则均分：${evolved.metrics.meanScore}（${diff >= 0 ? '+' : ''}${diff.toFixed(2)}）| 存活率：${Math.round(evolved.metrics.survivalRate * 100)}% | 被咬：${evolved.metrics.predatorHits} | 险地：${evolved.metrics.hazardHits} | 透支：${evolved.metrics.exhaustionTicks} | 饥饿顶格：${evolved.metrics.starvationTicks}`);
    return;
  }

  let activeMind = currentMind;
  let holdoutCache = null;
  let lifesaveCache = null;
  const startRound = nextRoundNumber(outputDir);

  for (let i = 0; i < rounds; i++) {
    const round = startRound + i;
    console.log(`\n================ Mind-RSI 第 ${round} 轮自主进化 ================`);
    const result = await runMindRsiRound({
      round,
      settings,
      outputDir,
      bestMindPath,
      steps,
      trialEpisodes,
      holdoutEpisodes,
      holdoutRepeats,
      concurrency,
      maxActive,
      ...(evolverReasoningEffort ? { evolverReasoningEffort } : {}),
      gate: { minHoldoutGain },
      baselineMind: activeMind,
      ...(realWorldTraces.length ? { realWorldTraces } : {}),
      ...(lifesaveCards.length ? { lifesaveCards } : {}),
      ...(lifesaveCache ? { cachedLifesaveBaseline: lifesaveCache } : {}),
      ...(holdoutCache ? { cachedHoldoutBaseline: holdoutCache } : {}),
      onProgress: msg => console.log(msg),
    });
    activeMind = result.bestMind;
    holdoutCache = result.holdoutCache;
    lifesaveCache = result.lifesaveCache;
    if (result.report.baselineHoldout && result.report.candidateHoldout) {
      console.log(`未见随机图对比：均分 ${result.report.baselineHoldout.meanScore} -> ${result.report.candidateHoldout.meanScore} | 死亡 ${result.report.baselineHoldout.deaths} -> ${result.report.candidateHoldout.deaths} | 被咬 ${result.report.baselineHoldout.predatorHits} -> ${result.report.candidateHoldout.predatorHits} | 险地 ${result.report.baselineHoldout.hazardHits} -> ${result.report.candidateHoldout.hazardHits} | 透支 ${result.report.baselineHoldout.exhaustionTicks} -> ${result.report.candidateHoldout.exhaustionTicks}`);
    }
  }
}

await main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
