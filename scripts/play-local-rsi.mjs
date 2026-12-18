#!/usr/bin/env node
/**
 * 用本机进化后的 Qwen3-8B + best-adapter 直接驱动 3D 小鹿试跑（完全隔离云端配置与正式存档）
 *
 * 用法：
 *   npm run play:local-rsi                     # 加载 best-adapter 启动 3D 森林
 *   npm run play:local-rsi -- --base           # 不挂适配器，对比裸模型表现
 *   npm run play:local-rsi -- --riverside      # 在溪畔初始林试跑
 *   npm run play:local-rsi -- --fresh-save     # 清空本地试跑存档，从头观察
 *   npm run play:local-rsi -- --check          # 仅离线校验路径与配置（不启动模型和 Godot）
 */

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { loadSettings } from '../src/config/settings.ts';

const ROOT = resolve(fileURLToPath(new URL('../', import.meta.url)));
const MODEL_DIR = join(ROOT, 'data/finetune/qwen3-8b-4bit');
const VENV_PYTHON = join(ROOT, 'data/finetune/.venv/bin/python');
const WORKER_SCRIPT = join(ROOT, 'train/mlx-live-worker.py');
const DEFAULT_ADAPTER = 'data/finetune/local-rsi/best-adapter';
const PLAY_DATA_DIR = join(ROOT, 'data/local-rsi-play');
const RUNTIME_CONFIG_PATH = join(PLAY_DATA_DIR, 'runtime-config.json');

const args = process.argv.slice(2);
const checkOnly = args.includes('--check');
const useBase = args.includes('--base');
const riverside = args.includes('--riverside');
const freshSave = args.includes('--fresh-save');
const withReflection = args.includes('--with-reflection');

function getFlagValue(prefix, fallback) {
  const found = args.find(a => a.startsWith(prefix));
  return found ? found.slice(prefix.length) : fallback;
}

const adapterRel = useBase ? '' : getFlagValue('--adapter=', DEFAULT_ADAPTER);
const adapterAbs = adapterRel ? resolve(ROOT, adapterRel) : '';
const corePort = Number(getFlagValue('--port=', '4318'));
const mlxPort = Number(getFlagValue('--mlx-port=', '4321'));

function buildRuntimeConfig() {
  const modelLabel = adapterRel ? 'qwen3-8b-local-rsi' : 'qwen3-8b-local-base';
  return {
    memory: {
      experience: {
        enabled: true,
        path: 'data/local-rsi-play/experience.json',
      },
    },
    thinking: {
      enabled: withReflection,
      path: 'data/local-rsi-play/thinking.json',
    },
    calibration: {
      enabled: withReflection,
      path: 'data/local-rsi-play/calibration.json',
    },
    motivation: {
      enabled: withReflection,
      path: 'data/local-rsi-play/motivation.json',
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
      intervalMs: 1500,
      strict: true,
    },
    storage: {
      path: 'data/local-rsi-play/deer.sqlite',
    },
  };
}

function startLiveMlxWorker() {
  const pyArgs = ['-u', WORKER_SCRIPT, MODEL_DIR, ...(adapterAbs ? ['--adapter', adapterAbs] : [])];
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

  if (freshSave && existsSync(PLAY_DATA_DIR)) {
    rmSync(PLAY_DATA_DIR, { recursive: true, force: true });
  }
  mkdirSync(PLAY_DATA_DIR, { recursive: true });
  writeFileSync(RUNTIME_CONFIG_PATH, JSON.stringify(buildRuntimeConfig(), null, 2) + '\n');

  // 用项目自身的 settings 校验器做一次离线验证，确保配置完全合法
  const { settings } = loadSettings({
    ...process.env,
    DEER_LIVE_CONFIG: RUNTIME_CONFIG_PATH,
    DEER_LIVE_WORLD_FILE: riverside ? 'config/world-riverside.json' : 'config/world-forest-expedition.json',
  }, ROOT);

  if (checkOnly) {
    console.log(`✅ 本地 3D 试跑预检通过`);
    console.log(`   模型底座：data/finetune/qwen3-8b-4bit`);
    console.log(`   适配器：${adapterRel || '无（裸模型）'}`);
    console.log(`   场景：${riverside ? '溪畔初始林' : '22×9 六区森林'} | 端口：Core=${corePort}, MLX=${mlxPort}`);
    console.log(`   独立存档：${settings.storage.path}（不影响 deerlive.config.json 与正式存档）`);
    return;
  }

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

  console.log(`[local-rsi] 正在打开 3D 小鹿窗口（独立存档：data/local-rsi-play/deer.sqlite，不影响你的正式存档和云端配置）...`);
  const playEnv = {
    ...process.env,
    PORT: String(corePort),
    DEER_LIVE_PORT: String(corePort),
    DEER_LIVE_CONFIG: RUNTIME_CONFIG_PATH,
    DEER_LIVE_DB: 'data/local-rsi-play/deer.sqlite',
    DEER_LIVE_EXPERIENCE_PATH: 'data/local-rsi-play/experience.json',
    DEER_LIVE_THINKING_PATH: 'data/local-rsi-play/thinking.json',
    DEER_LIVE_CALIBRATION_PATH: 'data/local-rsi-play/calibration.json',
    DEER_LIVE_MOTIVATION_PATH: 'data/local-rsi-play/motivation.json',
  };
  const playArgs = [
    join(ROOT, 'scripts/launch-godot.ts'),
    `--port=${corePort}`,
    riverside ? '--riverside' : '--expedition',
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
