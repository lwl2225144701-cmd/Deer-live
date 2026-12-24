import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { DEFAULT_SETTINGS } from '../../src/config/settings.ts';
import {
  buildTransitionDataset,
  discoverProceduralSaves,
} from '../../src/world-model/dataset.ts';
import {
  formatPhase1Markdown,
  runPhase1EvaluationSuite,
} from '../../src/world-model/evaluate.ts';
import { ShadowWorldModelAdapter } from '../../src/world-model/shadow-adapter.ts';
import { buildPhase0Suite, evaluateFullStackSuite } from '../../src/evaluation/joint-benchmark.ts';
import { DefaultSylvaAgent } from '../../src/agent/sylva-agent.ts';
import { Store } from '../../src/storage/store.ts';
import { ExperienceStore } from '../../src/experience/store.ts';
import { tick } from '../../src/app/runtime.ts';
import { buildEpisodeWorld } from '../../src/mind-rsi/evaluator.ts';
import { ensureWorldClock } from '../../src/world/world.ts';

function readArg(prefix: string, fallback: string): string {
  const hit = process.argv.slice(2).find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

const dataDir = readArg('--data-dir=', 'data');
const outDataset = readArg('--dataset-out=', 'data/world-model/transitions.json');
const outModel = readArg('--model-out=', 'data/world-model/ensemble-tree-v1.json');
const outMd = readArg('--out=', '');

const savePaths = discoverProceduralSaves(dataDir);
if (!savePaths.length) {
  throw new Error(`在 ${resolve(dataDir)} 下未找到 procedural-seed-*/deer.sqlite 存档`);
}

const dataset = buildTransitionDataset(savePaths, { rootDir: process.cwd() });
const { report, trainedFullModel } = runPhase1EvaluationSuite(dataset.transitions, {
  totalSaves: dataset.summary.totalSaves,
  totalPulses: dataset.summary.totalPulses,
});

// 离线 Shadow Mode 实测：对比挂与不挂 ShadowWorldModelAdapter 的行为零漂移，并统计实时 shadow MAE
const specs = buildPhase0Suite(15, 3);
const baseline = await evaluateFullStackSuite(specs, { baseSettings: DEFAULT_SETTINGS, mode: 'rule', enableClock: true, concurrency: 1 });
const shadow = new ShadowWorldModelAdapter(trainedFullModel);
let shadowHashMatch = true;
for (let i = 0; i < specs.length; i++) {
  const spec = specs[i]!;
  const { world: built, settings } = buildEpisodeWorld(spec, DEFAULT_SETTINGS);
  const seedWorld = ensureWorldClock(built, settings.clock, { syncEnvironment: false });
  const store = new Store(':memory:', { saveId: `joint_${spec.id}_s${spec.seed}` });
  store.initialize(seedWorld);
  const experience = new ExperienceStore();
  const agent = new DefaultSylvaAgent({
    id: `sylva:${store.saveId()}`,
    settings,
    experience,
    worldModel: shadow,
  });
  for (let s = 0; s < spec.steps; s++) {
    if (store.load()!.dead) break;
    await tick(store, { agent, settings, experience, realTimeClock: false, skipReflection: true, strict: false });
  }
  const finalW = store.load()!;
  if (finalW.tick !== baseline.traces[i]!.survivedTicks || finalW.agent.health !== baseline.traces[i]!.finalHealth) {
    shadowHashMatch = false;
  }
  store.close();
}

const shadowView = shadow.view();
const md = formatPhase1Markdown(report, {
  episodes: specs.length,
  observations: shadowView.observations,
  hashEqual: shadowHashMatch,
  mae: shadowView.mae,
  hazardBrier: shadowView.hazardBrier,
  meanUncertainty: shadowView.meanUncertainty,
});

if (outDataset) {
  const target = resolve(outDataset);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(dataset, null, 2) + '\n', 'utf8');
  console.log(`已导出 Transition Dataset（${dataset.transitions.length} 条转移 + ${dataset.pulses.length} 条脉冲）：${target}`);
}
if (outModel) {
  const target = resolve(outModel);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(trainedFullModel.toJSON(), null, 2) + '\n', 'utf8');
  console.log(`已保存世界模型基线（Shadow Mode）：${target}`);
}
if (outMd) {
  const target = resolve(outMd);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, md, 'utf8');
  console.log(`已输出 Phase 1 评测报告：${target}`);
} else {
  console.log(md);
}
