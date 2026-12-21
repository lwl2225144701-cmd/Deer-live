#!/usr/bin/env node
/**
 * 用本机进化后的 Qwen3-8B + best-adapter 直接驱动 3D 小鹿试跑（完全隔离云端配置与正式存档）
 *
 * 用法：
 *   npm run play:local-rsi                     # 加载 best-adapter 启动 3D 森林
 *   npm run play:local-rsi -- --base           # 不挂适配器，对比裸模型表现
 *   npm run play:local-rsi -- --seed=2026      # 在动态生成的 3D 随机森林地区试跑（支持 --seed=random）
 *   npm run play:local-rsi -- --quality=fine   # 恢复绘本精致档，默认使用轻盈档与本机模型共享 GPU
 *   npm run play:local-rsi -- --riverside      # 在溪畔初始林试跑
 *   npm run play:local-rsi -- --fresh-save     # 清空本地试跑存档，从头观察
 *   npm run play:local-rsi -- --check          # 仅离线校验路径与配置（不启动模型和 Godot）
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { webLaunch } from '../src/web/launch.ts';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const MODEL_DIR = join(ROOT, 'data/finetune/qwen3-8b-4bit');
const VENV_PYTHON = join(ROOT, 'data/finetune/.venv/bin/python');
const WORKER_SCRIPT = join(ROOT, 'train/mlx-live-worker.py');
const DEFAULT_ADAPTER = 'data/finetune/local-rsi/best-adapter';

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const useBase = args.includes('--base');
const riverside = args.includes('--riverside');
const freshSave = args.includes('--fresh-save');
const withReflection = args.includes('--with-reflection');
const fullGpu = args.includes('--full-gpu');

function getFlagValue(prefix, fallback) {
  const found = args.find(a => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const adapterRel = useBase ? '' : getFlagValue('--adapter=', DEFAULT_ADAPTER);
const adapterAbs = adapterRel ? resolve(ROOT, adapterRel) : '';
const corePort = Number(getFlagValue('--port=', '4318'));
const mlxPort = Number(getFlagValue('--mlx-port=', '4321'));
const requestedFps = Number(getFlagValue('--fps=', ''));
const maxFps = Number.isFinite(requestedFps) && requestedFps >= 15
  ? Math.min(120, Math.floor(requestedFps)) : (fullGpu ? 60 : 30);
const lightQuality = getFlagValue('--quality=', fullGpu ? 'fine' : 'light') === 'light';
const stepIntervalMs = Number(getFlagValue('--interval=', '2800'));
const rawWorldSeed = getFlagValue('--seed=', '').trim();
const worldSeed = rawWorldSeed
  ? (rawWorldSeed.toLowerCase() === 'random' ? String(1 + Math.floor(Math.random() * 999999)) : rawWorldSeed)
  : '';
const worldLayout = getFlagValue('--layout=', '');
const worldPreset = getFlagValue('--preset=', '');
const smoke = !checkOnly && args.some(arg => /^--smoke-seconds=\d+$/.test(arg));
const saveSubdir = smoke ? mkdtempSync(join(tmpdir(), 'deer-rsi-smoke-')) : worldSeed ? `data/local-rsi-play-seed-${worldSeed}` : 'data/local-rsi-play';
const ACTIVE_PLAY_DIR = resolve(ROOT, saveSubdir);
const ACTIVE_CONFIG_PATH = join(ACTIVE_PLAY_DIR, 'runtime-config.json');

function buildRuntimeConfig() {
  const modelLabel = adapterRel ? 'qwen3-8b-local-rsi' : 'qwen3-8b-local-base';
  return {
    memory: {
      experience: {
        enabled: true,
        path: `${saveSubdir}/experience.json`,
      },
    },
    thinking: {
      enabled: withReflection,
      path: `${saveSubdir}/thinking.json`,
    },
    calibration: {
      enabled: withReflection,
      path: `${saveSubdir}/calibration.json`,
    },
    motivation: {
      enabled: withReflection,
      path: `${saveSubdir}/motivation.json`,
    },
    model: {
      provider: 'ollama',
      name: modelLabel,
      baseUrl: `http://127.0.0.1:${mlxPort}`,
      apiKey: '',
      timeoutMs: 120000,
      numPredict: 256,
      numCtx: 4096,
      temperature: 0,
      topP: 1,
      seed: 42,
      reasoningEffort: '',
    },
    run: {
      intervalMs: Number.isFinite(stepIntervalMs) && stepIntervalMs >= 500 ? Math.floor(stepIntervalMs) : 2800,
      strict: true,
    },
    storage: {
      path: `${saveSubdir}/deer.sqlite`,
    },
  };
}

function startLiveMlxWorker() {
  const pyArgs = [
    '-u', WORKER_SCRIPT, MODEL_DIR,
    ...(adapterAbs ? ['--adapter', adapterAbs] : []),
    ...(!fullGpu ? ['--coexist-3d'] : []),
  ];
  const worker = spawn(VENV_PYTHON, pyArgs, {
    cwd: ROOT,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const closed = once(worker, 'close');
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();

  async function receive() {
    const line = await lines.next();
    if (line.done) throw new Error('本机 MLX 推理进程意外退出');
    return JSON.parse(line.value);
  }

  let queue = Promise.resolve();
  return {
    async ready() {
      const msg = await receive();
      if (!msg?.ready) throw new Error('本机 MLX 模型初始化失败');
    },
    generate(payload) {
      const task = queue.then(async () => {
        worker.stdin.write(JSON.stringify(payload) + '\n');
        const reply = await receive();
        if (reply.error) throw new Error(reply.error);
        return reply.content;
      });
      queue = task.catch(() => {});
      return task;
    },
    async close() {
      try { worker.stdin.end(); } catch { /* ignore */ }
      reader.close();
      try { worker.kill('SIGTERM'); } catch { /* ignore */ }
      await Promise.race([closed, new Promise(r => setTimeout(r, 2500))]);
    },
  };
}

async function main() {
  if (!existsSync(MODEL_DIR)) throw new Error(`未找到本地模型目录：${MODEL_DIR}`);
  if (!checkOnly && !existsSync(VENV_PYTHON)) throw new Error(`未找到本地 MLX Python 环境：${VENV_PYTHON}`);
  if (!existsSync(WORKER_SCRIPT)) throw new Error(`未找到推理脚本：${WORKER_SCRIPT}`);
  if (adapterAbs && !existsSync(adapterAbs)) {
    throw new Error(`未找到本地适配器：${adapterRel}（可先运行 npm run rsi:local，或加 --base 用裸模型试跑）`);
  }

  if (worldSeed && !/^\d+$/.test(worldSeed)) throw new Error('种子必须是正整数或 random');
  const sceneArgs = [
    ...(worldSeed ? [`--seed=${worldSeed}`] : riverside ? [] : ['--expedition']),
    ...(worldLayout ? [`--layout=${worldLayout}`] : []),
    ...(worldPreset ? [`--preset=${worldPreset}`] : []),
  ];
  const runtime = buildRuntimeConfig();
  const configText = JSON.stringify(runtime, null, 2) + '\n';
  const playEnv = {
    ...process.env,
    PORT: String(corePort),
    DEER_LIVE_PORT: String(corePort),
    DEER_LIVE_CONFIG: ACTIVE_CONFIG_PATH,
    DEER_LIVE_DB: runtime.storage.path,
    DEER_LIVE_EXPERIENCE_PATH: runtime.memory.experience.path,
    DEER_LIVE_THINKING_PATH: runtime.thinking.path,
    DEER_LIVE_CALIBRATION_PATH: runtime.calibration.path,
    DEER_LIVE_MOTIVATION_PATH: runtime.motivation.path,
  };
  // Validate before touching any existing save, including when --fresh-save is present.
  const staging = mkdtempSync(join(tmpdir(), 'deer-rsi-check-'));
  let launch;
  try {
    const path = join(staging, 'runtime-config.json');
    writeFileSync(path, configText);
    launch = webLaunch(sceneArgs, { ...playEnv, DEER_LIVE_CONFIG: path }, ROOT);
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
  const { settings, procedural } = launch;
  console.log(`[local-rsi] ${lightQuality ? '轻盈流畅' : '绘本精致'} · 目标上限 ${maxFps} FPS`);
  if (checkOnly) {
    console.log(`✅ 本地 3D 试跑预检通过`);
    console.log(`   模型底座：data/finetune/qwen3-8b-4bit`);
    console.log(`   适配器：${adapterRel || '无（裸模型）'}`);
    console.log(`   场景：${procedural ? `动态地区 seed=${procedural.seed} (${procedural.layout}/${procedural.preset}, 食物点 ${procedural.stats.foodPlaceCount}, 险地 ${procedural.stats.hazardCount})` : (riverside ? '溪畔初始林' : '22×9 六区森林')} | 端口：Core=${corePort}, MLX=${mlxPort}`);
    console.log(`   独立存档：${settings.storage.path}（不影响 deerlive.config.json 与正式存档）`);
    return;
  }

  if (freshSave && existsSync(ACTIVE_PLAY_DIR)) {
    rmSync(ACTIVE_PLAY_DIR, { recursive: true, force: true });
  }
  mkdirSync(ACTIVE_PLAY_DIR, { recursive: true });
  writeFileSync(ACTIVE_CONFIG_PATH, configText);
  console.log(`[local-rsi] 正在加载本机 Qwen3-8B${adapterRel ? ` + ${adapterRel}` : '（裸模型）'}...`);
  const mlxWorker = startLiveMlxWorker();
  await mlxWorker.ready();
  console.log(`[local-rsi] 本地模型已就绪，正在启动本机推理桥接（127.0.0.1:${mlxPort}）...`);

  const bridge = createServer(async (req, res) => {
    try {
      if (req.method === 'POST' && req.url === '/api/chat') {
        let raw = '';
        for await (const chunk of req) raw += chunk.toString();
        const body = JSON.parse(raw);
        const content = await mlxWorker.generate({
          messages: body.messages,
          format: body.format,
          options: body.options || { num_predict: 256 },
        });
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          model: body.model || settings.model.name,
          done: true,
          done_reason: 'stop',
          message: { role: 'assistant', content },
        }));
        return;
      }
      if (req.method === 'GET' && req.url === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: true, adapter: adapterRel || null }));
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'not found' }));
    } catch (err) {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err instanceof Error ? err.message : String(err) }));
    }
  });

  await new Promise((resolveListen, rejectListen) => {
    bridge.once('error', rejectListen);
    bridge.listen(mlxPort, '127.0.0.1', resolveListen);
  });

  console.log(`[local-rsi] 正在打开 3D 小鹿窗口（独立存档：${saveSubdir}/deer.sqlite，不影响你的正式存档和云端配置）...`);
  const playArgs = [
    join(ROOT, 'scripts/launch-godot.ts'),
    `--port=${corePort}`,
    ...(riverside && !worldSeed ? ['--riverside'] : []),
    ...sceneArgs,
    `--max-fps=${maxFps}`,
    ...(smoke && args.includes('--smoke-live-test') ? ['--smoke-live-test'] : []),
    ...(lightQuality ? ['--quality=light'] : []),
    ...args.filter(arg => /^--smoke-seconds=\d+$/.test(arg)),
  ];
  const playProc = spawn(process.execPath, playArgs, {
    cwd: ROOT,
    env: playEnv,
    stdio: 'inherit',
  });

  let stopping = false;
  const shutdown = async (code = 0) => {
    if (stopping) return;
    stopping = true;
    try { playProc.kill('SIGTERM'); } catch { /* ignore */ }
    await new Promise(r => bridge.close(r));
    await mlxWorker.close();
    process.exit(code);
  };

  process.once('SIGINT', () => { void shutdown(0); });
  process.once('SIGTERM', () => { void shutdown(0); });

  playProc.once('exit', code => { void shutdown(code ?? 0); });
}

main().catch(err => {
  console.error('❌ 本地 3D 试跑失败:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
