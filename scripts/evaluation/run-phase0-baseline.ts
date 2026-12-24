import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { loadSettings } from '../../src/config/settings.ts';
import { MetaBeliefStore } from '../../src/thinking/meta-store.ts';
import {
  buildPhase0Suite,
  evaluateFullStackSuite,
  formatBaselineMarkdown,
} from '../../src/evaluation/joint-benchmark.ts';

function readArg(prefix: string, fallback: string): string {
  const hit = process.argv.slice(2).find(a => a.startsWith(prefix));
  return hit ? hit.slice(prefix.length).trim() : fallback;
}

const modeRaw = readArg('--mode=', 'rule');
const mode = modeRaw === 'model' ? 'model' : 'rule';
const steps = Math.max(1, Number(readArg('--steps=', '20')) || 20);
const count = Math.max(1, Math.min(6, Number(readArg('--episodes=', '6')) || 6));
const concurrency = Math.max(1, Math.min(4, Number(readArg('--concurrency=', '3')) || 3));
const enableReflection = process.argv.slice(2).includes('--reflect');
const outMd = readArg('--out=', '');
const outJson = readArg('--json=', '');
const verifyRepeat = process.argv.slice(2).includes('--verify-repro');

const { settings } = loadSettings();
const metaMind = settings.thinking.metaPath ? MetaBeliefStore.load(resolve(settings.thinking.metaPath)) : undefined;
const specs = buildPhase0Suite(steps, count);

const report = await evaluateFullStackSuite(specs, {
  baseSettings: settings,
  mode,
  metaMind,
  enableClock: true,
  enableReflection,
  concurrency,
});

if (verifyRepeat) {
  const second = await evaluateFullStackSuite(specs, {
    baseSettings: settings,
    mode,
    metaMind,
    enableClock: true,
    enableReflection,
    concurrency,
  });
  if (report.reproducibilityHash !== second.reproducibilityHash) {
    throw new Error(`复现校验失败：${report.reproducibilityHash} !== ${second.reproducibilityHash}`);
  }
  console.log(`[复现校验通过] 连续两轮哈希完全一致：${report.reproducibilityHash}`);
}

const md = formatBaselineMarkdown(report);
if (outMd) {
  const target = resolve(outMd);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, md, 'utf8');
  console.log(`已输出 Markdown 基线报告：${target}`);
}
if (outJson) {
  const target = resolve(outJson);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(report, null, 2) + '\n', 'utf8');
  console.log(`已输出 JSON 基线报告：${target}`);
}
if (!outMd && !outJson) {
  console.log(md);
}
