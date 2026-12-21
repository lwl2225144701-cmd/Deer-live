#!/usr/bin/env node
/**
 * 本地小鹿 RSI V4/V4.5 训练体系统一审计与治理 CLI
 *
 * 子命令：
 *   data [dataDir] [--all]                    零 GPU 审计 GRPO 经验池（样本量、分桶、标签均衡、盲区告警）
 *   kl [--adapter <p> ...] [--valid <file>]   相对裸模型计算累计 total_kl、验证胜率与 LoRA 范数
 *   eval [--adapter <p>] [--suite eval|ood|both] [--compare-bare]
 *                                             在固定主考题与未见 OOD 泛化集上跑真机生存验收
 *   promote --from <dirOrFile> [--dry-run]    带自动备份的安全晋升 / 回滚 best-adapter
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  describeProceduralForest,
  generateProceduralForest,
  parseProceduralLayout,
  parseProceduralPreset,
} from '../src/world/procedural-forest.ts';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const RSI_DIR = join(ROOT, 'data/finetune/local-rsi');
const MODEL_DIR = join(ROOT, 'data/finetune/qwen3-8b-4bit');
const VENV_PYTHON = join(ROOT, 'data/finetune/.venv/bin/python');
const BEST_ADAPTER_DIR = join(RSI_DIR, 'best-adapter');
const KL_AUDIT_SCRIPT = join(ROOT, 'train/mlx-kl-audit.py');
const LORA_SOUP_SCRIPT = join(ROOT, 'train/mlx-lora-soup.py');
const LOOP_SCRIPT = join(ROOT, 'train/local-rsi-loop.mjs');
const SCENARIOS_FILE = join(ROOT, 'train/rsi-scenarios.json');

const argv = process.argv.slice(2);
const cmd = argv[0];
const rest = argv.slice(1);

function getArgValues(list, flag) {
  const out = [];
  for (let i = 0; i < list.length; i++) {
    if (list[i] === flag && list[i + 1]) out.push(list[i + 1].trim());
  }
  return out;
}

function getArgValue(list, flag, fallback = null) {
  const vals = getArgValues(list, flag);
  return vals.length ? vals[vals.length - 1] : fallback;
}

function findLatestRoundDataDir() {
  if (!existsSync(RSI_DIR)) return null;
  const rounds = readdirSync(RSI_DIR)
    .map(name => {
      const m = /^round-(\d+)$/.exec(name);
      return m ? { num: Number(m[1]), dir: join(RSI_DIR, name, 'data') } : null;
    })
    .filter(x => x && existsSync(join(x.dir, 'train_groups.jsonl')))
    .sort((a, b) => b.num - a.num);
  return rounds.length ? rounds[0].dir : null;
}

function listAllRoundDataDirs() {
  if (!existsSync(RSI_DIR)) return [];
  return readdirSync(RSI_DIR)
    .map(name => {
      const m = /^round-(\d+)$/.exec(name);
      return m ? { num: Number(m[1]), label: name, dir: join(RSI_DIR, name, 'data') } : null;
    })
    .filter(x => x && existsSync(join(x.dir, 'train_groups.jsonl')))
    .sort((a, b) => a.num - b.num);
}

function readJsonl(filePath) {
  if (!existsSync(filePath)) return [];
  return readFileSync(filePath, 'utf8')
    .trim()
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l));
}

function classifyTheme(group) {
  const tags = new Set((group.candidates || []).map(c => c.tag));
  if (tags.has('hazard_hurt') || tags.has('leave_hazard')) return 'safety_hazard';
  if (tags.has('wasted_rest') || tags.has('rest_mild') || tags.has('rest_topoff')) return 'rest_stop';
  if (tags.has('rest_critical') || tags.has('rest_recover')) return 'rest_need';
  if (tags.has('explore_gain')) return 'forage_gain';
  if (tags.has('eat_relief') || tags.has('eat_early')) return 'eat_timing';
  return 'move_explore';
}

function auditSplit(name, groups) {
  const buckets = {};
  const tags = {};
  const themes = {};
  const episodes = {};
  let totalCands = 0;
  let probedCands = 0;
  for (const g of groups) {
    buckets[g.bucket || 'unknown'] = (buckets[g.bucket || 'unknown'] || 0) + 1;
    episodes[g.episodeId || 'unknown'] = (episodes[g.episodeId || 'unknown'] || 0) + 1;
    const th = classifyTheme(g);
    themes[th] = (themes[th] || 0) + 1;
    for (const c of g.candidates || []) {
      totalCands++;
      if (c.probed) probedCands++;
      const t = c.tag || 'untagged';
      tags[t] = (tags[t] || 0) + 1;
    }
  }
  console.log(`  [${name}] ${groups.length} 组 | ${totalCands} 条候选${probedCands ? `（含补试合法动作 ${probedCands} 条）` : ''} | 覆盖 ${Object.keys(episodes).length} 个剧本`);
  console.log(`    主题：${JSON.stringify(themes)}`);
  console.log(`    分桶：${JSON.stringify(buckets)}`);
  console.log(`    标签：${JSON.stringify(tags)}`);
  return { groups: groups.length, totalCands, probedCands, buckets, tags, themes, episodes };
}

function runDataAudit() {
  const showAll = rest.includes('--all');
  const positional = rest.find(a => !a.startsWith('--'));
  const targets = showAll
    ? listAllRoundDataDirs()
    : [{ label: positional || 'latest', dir: positional ? resolve(ROOT, positional) : findLatestRoundDataDir() }];

  if (!targets.length || !targets[0].dir || !existsSync(targets[0].dir)) {
    throw new Error('未找到可审计的 GRPO 数据目录（请传入目录路径或先跑一轮 rsi:local）');
  }

  const scenarios = JSON.parse(readFileSync(SCENARIOS_FILE, 'utf8'));
  const evalIds = new Set([
    ...scenarios.evalEpisodes.map(e => e.id),
    ...scenarios.oodEpisodes.map(e => e.id),
    'proc_eval_9101_daily',
    'proc_eval_9102_hazard',
    'proc_eval_9103_winter_rest',
  ]);

  for (const t of targets) {
    console.log(`\n=== GRPO 数据池体检：${t.label} (${t.dir}) ===`);
    const train = readJsonl(join(t.dir, 'train_groups.jsonl'));
    const valid = readJsonl(join(t.dir, 'valid_groups.jsonl'));
    const tr = auditSplit('train', train);
    const va = auditSplit('valid', valid);

    // 盲区与泄漏自动告警
    const warnings = [];
    const leaked = [...Object.keys(tr.episodes), ...Object.keys(va.episodes)].filter(id => evalIds.has(id));
    if (leaked.length) warnings.push(`🚨 检测到考题/OOD 剧本泄漏进入数据池：${leaked.join(', ')}`);

    const movePos = (tr.tags.move_new || 0) + (tr.tags.leave_empty_new || 0) + (tr.tags.move_goal || 0);
    const totalPos = movePos + (tr.tags.explore_gain || 0) + (tr.tags.eat_relief || 0) + (tr.tags.eat_mild || 0) + (tr.tags.rest_critical || 0) + (tr.tags.rest_recover || 0);
    if (totalPos > 0 && movePos / totalPos > 0.62) {
      warnings.push(`⚠️ 移动正样本占比偏高（${((movePos / totalPos) * 100).toFixed(1)}%），容易让策略偏好盲走而忽视休养/采果`);
    }
    if ((tr.tags.explore_gain || 0) < Math.max(4, Math.floor(tr.groups * 0.15))) {
      warnings.push(`⚠️ explore_gain 偏少（仅 ${tr.tags.explore_gain || 0} 条，对比 empty_explore=${tr.tags.empty_explore || 0} 条）`);
    }
    if ((tr.tags.rest_critical || 0) + (tr.tags.rest_recover || 0) < 6) {
      warnings.push(`⚠️ 低精力有效休养样本偏少（rest_critical=${tr.tags.rest_critical || 0}, rest_recover=${tr.tags.rest_recover || 0}）`);
    }
    if ((tr.tags.wasted_rest || 0) === 0 && (tr.tags.rest_mild || 0) === 0) {
      warnings.push('⚠️ 训练集缺少高精力止躺负样本（wasted_rest=0, rest_mild=0），学会休养后易出现恋躺过冲');
    }
    if ((tr.tags.hazard_hurt || 0) === 0 && (tr.tags.leave_hazard || 0) === 0) {
      warnings.push('⚠️ 训练集缺少险地逃离对比组（hazard_hurt=0, leave_hazard=0），踩坑脱身信号偏弱');
    }
    for (const [theme, cnt] of Object.entries(tr.themes || {})) {
      if (tr.groups >= 15 && cnt / tr.groups > 0.45) {
        warnings.push(`⚠️ 单一主题 ${theme} 占比偏高（${cnt}/${tr.groups}=${((cnt / tr.groups) * 100).toFixed(1)}%），建议经配平后再训`);
      }
    }
    if (va.groups < 10) {
      warnings.push(`⚠️ 独立验证集规模偏小（${va.groups} 组），KL 与胜率波动可能偏大`);
    }

    if (warnings.length) {
      console.log('  诊断告警：');
      for (const w of warnings) console.log(`    ${w}`);
    } else {
      console.log('  ✅ 数据分布均衡，未发现明显盲区或泄漏。');
    }
  }
}

function runKlAudit() {
  const dryRun = rest.includes('--dry-run');
  const adapters = getArgValues(rest, '--adapter');
  const targetAdapters = adapters.length ? adapters : ['data/finetune/local-rsi/best-adapter'];
  const validArg = getArgValue(rest, '--valid');
  const latestData = findLatestRoundDataDir();
  const validPath = validArg ? resolve(ROOT, validArg) : (latestData ? join(latestData, 'valid_groups.jsonl') : null);
  const jsonOut = getArgValue(rest, '--json-out');

  if (!validPath || !existsSync(validPath)) {
    throw new Error(`未找到独立验证集文件：${validPath || '(空)'}`);
  }
  const pyArgs = ['-u', KL_AUDIT_SCRIPT, '--model', MODEL_DIR, '--valid', validPath];
  for (const a of targetAdapters) {
    const abs = resolve(ROOT, a);
    if (!existsSync(abs)) throw new Error(`未找到适配器路径：${abs}`);
    pyArgs.push('--adapter', abs);
  }
  if (jsonOut) pyArgs.push('--json-out', resolve(ROOT, jsonOut));

  if (dryRun) {
    console.log(`✅ KL 审计预检通过：valid=${validPath} | adapters=${targetAdapters.join(', ')}`);
    return;
  }
  const res = spawnSync(VENV_PYTHON, pyArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function runEvalAudit() {
  const dryRun = rest.includes('--dry-run');
  const adapter = getArgValue(rest, '--adapter', 'data/finetune/local-rsi/best-adapter');
  const suite = getArgValue(rest, '--suite', 'both');
  const compareBare = rest.includes('--compare-bare');

  if (!['eval', 'ood', 'both', 'procedural', 'all'].includes(suite)) {
    throw new Error(`非法 --suite 参数：${suite}（仅支持 eval / ood / both / procedural / all）`);
  }
  if (adapter !== 'base' && !existsSync(resolve(ROOT, adapter))) {
    throw new Error(`未找到待验收适配器：${adapter}`);
  }
  if (dryRun) {
    console.log(`✅ 验收预检通过：adapter=${adapter} | suite=${suite} | compareBare=${compareBare}`);
    return;
  }

  if (compareBare && adapter !== 'base') {
    console.log('\n▶ [对照 1/2] 裸模型基线验收...');
    const r0 = spawnSync(process.execPath, [LOOP_SCRIPT, '--eval-only', 'base', '--suite', suite], { cwd: ROOT, stdio: 'inherit' });
    if (r0.status !== 0) process.exit(r0.status ?? 1);
    console.log(`\n▶ [对照 2/2] 目标适配器验收（${adapter}）...`);
  }
  const r1 = spawnSync(process.execPath, [LOOP_SCRIPT, '--eval-only', adapter, '--suite', suite], { cwd: ROOT, stdio: 'inherit' });
  if (r1.status !== 0) process.exit(r1.status ?? 1);
}

function runPromote() {
  const fromArg = getArgValue(rest, '--from');
  const dryRun = rest.includes('--dry-run');
  if (!fromArg) throw new Error('请通过 --from <适配器目录或 .safetensors 文件> 指定要切换的版本');
  const src = resolve(ROOT, fromArg);
  if (!existsSync(src)) throw new Error(`未找到源路径：${src}`);

  const isWeightFile = src.endsWith('.safetensors');
  const cfgPath = isWeightFile ? join(dirname(src), 'adapter_config.json') : join(src, 'adapter_config.json');
  const weightPath = isWeightFile ? src : join(src, 'adapters.safetensors');
  if (!existsSync(weightPath)) throw new Error(`缺少权重文件：${weightPath}`);
  if (!existsSync(cfgPath)) throw new Error(`缺少配置文件：${cfgPath}`);

  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  const backupDir = join(RSI_DIR, 'backups', `best-adapter-${stamp}`);
  if (dryRun) {
    console.log(`✅ 晋升/回滚预演通过：`);
    console.log(`  源权重：${weightPath}`);
    console.log(`  源配置：${cfgPath}`);
    console.log(`  旧版备份目标：${backupDir}`);
    console.log(`  正式目标：${BEST_ADAPTER_DIR}`);
    return;
  }

  if (existsSync(BEST_ADAPTER_DIR)) {
    mkdirSync(dirname(backupDir), { recursive: true });
    cpSync(BEST_ADAPTER_DIR, backupDir, { recursive: true });
    console.log(`已自动备份原 best-adapter 至：${backupDir}`);
  }
  rmSync(BEST_ADAPTER_DIR, { recursive: true, force: true });
  mkdirSync(BEST_ADAPTER_DIR, { recursive: true });
  if (isWeightFile) {
    copyFileSync(weightPath, join(BEST_ADAPTER_DIR, 'adapters.safetensors'));
    copyFileSync(cfgPath, join(BEST_ADAPTER_DIR, 'adapter_config.json'));
  } else {
    cpSync(src, BEST_ADAPTER_DIR, { recursive: true });
  }
  console.log(`✅ 已成功将 best-adapter 切换为：${fromArg}`);
}

function runMapPreview() {
  const showEvalMaps = rest.includes('--eval-maps');
  const layout = parseProceduralLayout(getArgValue(rest, '--layout', showEvalMaps ? 'free-topology' : 'valley-anchored'), 'valley-anchored');
  const preset = parseProceduralPreset(getArgValue(rest, '--preset', 'balanced'), 'balanced');
  const width = Number(getArgValue(rest, '--width', '22'));
  const height = Number(getArgValue(rest, '--height', '9'));

  if (showEvalMaps) {
    const specs = [
      { seed: 9101, preset: 'balanced', title: '陌生随机图考题 #1 · 日常开荒' },
      { seed: 9102, preset: 'harsh', title: '陌生随机图考题 #2 · 险地觅食' },
      { seed: 9103, preset: 'balanced', title: '陌生随机图考题 #3 · 寒夜休养' },
    ];
    for (const s of specs) {
      const proc = generateProceduralForest({ seed: s.seed, layout: 'free-topology', preset: s.preset, width, height });
      console.log(`\n=== ${s.title} ===`);
      console.log(describeProceduralForest(proc));
    }
    return;
  }

  const rawSeed = getArgValue(rest, '--seed', '2026');
  const baseSeed = rawSeed === 'random' ? 1 + Math.floor(Math.random() * 999999) : Number(rawSeed);
  if (!Number.isSafeInteger(baseSeed) || baseSeed < 1) {
    throw new Error(`非法 --seed 参数：${rawSeed}（需为正整数或 random）`);
  }
  const count = Math.max(1, Math.min(10, Number(getArgValue(rest, '--count', '1')) || 1));
  for (let i = 0; i < count; i++) {
    const proc = generateProceduralForest({ seed: baseSeed + i, layout, preset, width, height });
    if (i > 0) console.log('');
    console.log(describeProceduralForest(proc));
  }
}

function runSoup() {
  const dryRun = rest.includes('--dry-run');
  const sourceA = getArgValue(rest, '--a', 'data/finetune/local-rsi/best-adapter');
  const sourceB = getArgValue(rest, '--b', 'bare');
  const alpha = getArgValue(rest, '--alpha', '0.8');
  const outArg = getArgValue(rest, '--out');
  const defaultName = `soup-${sourceB === 'bare' ? 'bare' : 'blend'}-a${String(alpha).replace('.', '')}`;
  const outPath = resolve(ROOT, outArg || join('data/finetune/local-rsi', defaultName));

  const absA = resolve(ROOT, sourceA);
  if (!existsSync(absA)) throw new Error(`未找到主适配器路径：${absA}`);
  const absB = sourceB === 'bare' ? 'bare' : resolve(ROOT, sourceB);
  if (absB !== 'bare' && !existsSync(absB)) throw new Error(`未找到副适配器路径：${absB}`);

  if (dryRun) {
    console.log(`✅ 权重轻混预检通过：A=${absA} | B=${absB} | alpha=${alpha} -> out=${outPath}`);
    return;
  }
  const pyArgs = ['-u', LORA_SOUP_SCRIPT, '--a', absA, '--b', absB, '--alpha', String(alpha), '--out', outPath];
  const res = spawnSync(VENV_PYTHON, pyArgs, { cwd: ROOT, stdio: 'inherit' });
  if (res.status !== 0) process.exit(res.status ?? 1);
}

function printHelp() {
  console.log(`DeerLive 本地小鹿 GRPO 训练审计 CLI

用法：
  node train/rsi-audit.mjs data [dataDir] [--all]
  node train/rsi-audit.mjs kl [--adapter <dirOrFile> ...] [--valid <valid_groups.jsonl>] [--dry-run]
  node train/rsi-audit.mjs eval [--adapter <dirOrFile|base>] [--suite eval|ood|both|procedural|all] [--compare-bare] [--dry-run]
  node train/rsi-audit.mjs map [--seed <N|random>] [--layout valley-anchored|free-topology] [--preset balanced|lush|harsh] [--count 1] [--eval-maps]
  node train/rsi-audit.mjs soup [--a <dirOrFile>] [--b bare|<dirOrFile>] [--alpha 0.8] [--out <dir>] [--dry-run]
  node train/rsi-audit.mjs promote --from <dirOrFile> [--dry-run]
`);
}

try {
  if (!cmd || cmd === '--help' || cmd === '-h') {
    printHelp();
  } else if (cmd === 'data') {
    runDataAudit();
  } else if (cmd === 'kl') {
    runKlAudit();
  } else if (cmd === 'eval') {
    runEvalAudit();
  } else if (cmd === 'map') {
    runMapPreview();
  } else if (cmd === 'soup') {
    runSoup();
  } else if (cmd === 'promote') {
    runPromote();
  } else {
    throw new Error(`未知子命令：${cmd}`);
  }
} catch (err) {
  console.error('❌ RSI 审计命令执行失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
}
