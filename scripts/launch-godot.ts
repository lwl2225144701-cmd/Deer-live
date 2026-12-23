// DeerLive single-entry launcher for Core + Godot (`npm run play`).
// Probes existing Core on 127.0.0.1:<port>, starts one if needed, launches Godot with --no-auto-core,
// and gracefully shuts down the managed Core via SIGTERM when the Godot window closes or on Ctrl+C.

import { webLaunch } from '../src/web/launch.ts';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');
const godotProjectDir = resolve(repoRoot, 'godot');
const serverScript = resolve(repoRoot, 'src/web/server.ts');

const rawArgs = process.argv.slice(2);
let port = Number(process.env.PORT || 4317);
let riverside = false;
let valleyOnly = false;
let forceFrontier = false;
let worldSeed = '';
let worldLayout = '';
let worldPreset = '';
const godotExtraArgs: string[] = [];

for (const arg of rawArgs) {
  if (arg.startsWith('--port=')) {
    const parsed = Number(arg.slice(7));
    if (Number.isInteger(parsed) && parsed > 0 && parsed < 65536) port = parsed;
  } else if (arg === '--riverside') {
    riverside = true;
  } else if (arg === '--expedition') {
    riverside = false;
  } else if (arg === '--valley') {
    valleyOnly = true;
  } else if (arg === '--frontier') {
    forceFrontier = true;
  } else if (arg.startsWith('--seed=')) {
    worldSeed = arg.slice(7).trim();
  } else if (arg.startsWith('--layout=')) {
    worldLayout = arg.slice(9).trim();
  } else if (arg.startsWith('--preset=')) {
    worldPreset = arg.slice(9).trim();
  } else {
    godotExtraArgs.push(arg);
  }
}

function findGodotBinary(): string | null {
  const fromEnv = process.env.DEER_LIVE_GODOT_BIN?.trim();
  if (fromEnv && existsSync(fromEnv)) return fromEnv;
  const whichCmd = process.platform === 'win32' ? 'where' : 'which';
  const probe = spawnSync(whichCmd, ['godot'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) {
    const first = probe.stdout.trim().split(/\r?\n/)[0];
    if (first && existsSync(first)) return first;
  }
  const macCandidates = [
    '/Applications/Godot.app/Contents/MacOS/Godot',
    '/Applications/Godot_mono.app/Contents/MacOS/Godot',
    '/opt/homebrew/bin/godot',
    '/usr/local/bin/godot',
  ];
  for (const candidate of macCandidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function isCoreHealthy(targetPort: number, expected: string): Promise<boolean> {
  let data: { ok?: boolean; sessionId?: string };
  try {
    const res = await fetch(`http://127.0.0.1:${targetPort}/api/health`, {
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return false;
    data = await res.json();
  } catch {
    return false;
  }
  if (!data?.ok) return false;
  if (data.sessionId !== expected) {
    throw new Error(`端口 ${targetPort} 的内核与本次存档或模型配置不匹配，或版本过旧无法核对。已保留原进程，请关闭旧窗口或用 --port= 指定空闲端口。`);
  }
  return true;
}

async function waitForCore(targetPort: number, coreProc: ChildProcess, expected: string, timeoutMs = 15000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (coreProc.exitCode !== null) {
      throw new Error(`森林内核启动后提前退出（退出码 ${coreProc.exitCode}）`);
    }
    if (await isCoreHealthy(targetPort, expected)) return;
    await delay(200);
  }
  throw new Error(`等待森林内核就绪超时（127.0.0.1:${targetPort}/api/health）`);
}

async function stopChildGracefully(child: ChildProcess | null, label: string): Promise<void> {
  if (!child || child.exitCode !== null || child.killed) return;
  await new Promise<void>(resolveStop => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      resolveStop();
    };
    child.once('exit', finish);
    try {
      child.kill('SIGTERM');
    } catch {
      finish();
      return;
    }
    const killTimer = setTimeout(() => {
      if (child.exitCode === null) {
        console.warn(`[play] ${label}未在限定时间内退出，发送 SIGKILL`);
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
      }
      finish();
    }, 4500);
  });
}

async function main(): Promise<void> {
  const godotBin = findGodotBinary();
  if (!godotBin) {
    console.error('[play] 未找到 Godot 4 可执行文件。请安装 Godot 4 或设置 DEER_LIVE_GODOT_BIN。');
    process.exit(1);
  }

  let managedCore: ChildProcess | null = null;
  let godotProc: ChildProcess | null = null;
  let shuttingDown = false;

  const cleanup = async (exitCode: number) => {
    if (shuttingDown) return;
    shuttingDown = true;
    await stopChildGracefully(godotProc, 'Godot');
    if (managedCore) {
      console.log('[play] 正在优雅关闭托管的森林内核并落盘…');
      await stopChildGracefully(managedCore, '森林内核');
    }
    process.exit(exitCode);
  };

  process.once('SIGINT', () => { void cleanup(0); });
  process.once('SIGTERM', () => { void cleanup(0); });

  // Keep the legacy riverside entry on its original config and storage.
  const coreArgs = [
    ...(worldSeed ? [`--seed=${worldSeed}`] : (riverside ? [] : ['--expedition'])),
    ...(valleyOnly ? ['--valley'] : []),
    ...(forceFrontier ? ['--frontier'] : []),
    ...(worldLayout ? [`--layout=${worldLayout}`] : []),
    ...(worldPreset ? [`--preset=${worldPreset}`] : []),
  ];
  const { sessionId, resolvedSeed, settings } = webLaunch(coreArgs, process.env, repoRoot);
  // Forward the same random seed rather than rolling again in the child.
  if (resolvedSeed) {
    if (worldSeed) coreArgs.shift();
    worldSeed = resolvedSeed;
    coreArgs.unshift(`--seed=${worldSeed}`);
  }
  const alreadyRunning = await isCoreHealthy(port, sessionId);
  if (alreadyRunning) {
    console.log(`[play] 已核对 127.0.0.1:${port} 的存档与模型配置，复用该内核（关闭窗口时不会结束外部内核）。`);
  } else {
    const frontierMode = Boolean(settings.initialWorld.frontier);
    const sceneLabel = worldSeed
      ? `${frontierMode ? '旧林之外 151km² 流式大世界' : '动态随机地区'} seed=${worldSeed}${worldLayout ? ` / ${worldLayout}` : ''}${worldPreset ? ` / ${worldPreset}` : ''}`
      : (riverside ? '溪畔初始林' : '22×9 六区森林');
    console.log(`[play] 正在启动本地森林内核（127.0.0.1:${port}，${sceneLabel}）…`);
    managedCore = spawn(process.execPath, [serverScript, ...coreArgs], {
      cwd: repoRoot,
      env: { ...process.env, PORT: String(port), DEER_LIVE_PORT: String(port) },
      stdio: 'inherit',
    });
    try {
      await waitForCore(port, managedCore, sessionId);
    } catch (error) {
      await stopChildGracefully(managedCore, '森林内核');
      throw error;
    }
    console.log(`[play] 森林内核已就绪，正在打开 Godot 窗口…`);
  }

  const godotArgs = ['--path', godotProjectDir, '--', `--port=${port}`, '--no-auto-core', ...godotExtraArgs];
  godotProc = spawn(godotBin, godotArgs, {
    cwd: repoRoot,
    stdio: 'inherit',
  });

  const code = await new Promise<number>(resolveExit => {
    godotProc!.once('exit', exitCode => resolveExit(exitCode ?? 0));
    godotProc!.once('error', err => {
      console.error('[play] 启动 Godot 失败：', err.message);
      resolveExit(1);
    });
  });

  await cleanup(code);
}

main().catch(err => {
  console.error('[play] 启动失败：', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
