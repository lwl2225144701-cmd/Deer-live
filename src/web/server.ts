import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import { resolve, extname, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { pathToFileURL } from 'node:url';
import { loadSettings } from '../config/settings.ts';
import { createLifeSession } from '../app/session.ts';
import { WorldController } from './controller.ts';

const webRoot = fileURLToPath(new URL('../../web/', import.meta.url));
const types: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.json': 'application/json; charset=utf-8', '.ico': 'image/x-icon' };
function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data));
}
export function createWebServer(controller: WorldController) {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // Local-only UI: block DNS rebinding and cross-site state-changing calls.
      const host = req.headers.host;
      if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { json(res, 403, { error: '仅支持本机访问' }); return; }
      const url = new URL(req.url || '/', `http://${host}`);
      if (url.pathname === '/api/health' && req.method === 'GET') {
        const snap = controller.snapshot();
        json(res, 200, { ok: true, protocol: 1, scene: snap.scene ?? 'default', tick: snap.world.tick, model: snap.simulation.model });
        return;
      }
      if (url.pathname === '/api/state' && req.method === 'GET') { json(res, 200, controller.snapshot()); return; }
      if (url.pathname === '/api/events' && req.method === 'GET') {
        // 长连接 SSE 禁用 Node 默认请求超时，并开启 TCP Keep-Alive 防止本机客户端长静默断流
        req.setTimeout(0);
        res.setTimeout(0);
        req.socket?.setKeepAlive(true, 10000);
        res.writeHead(200, {
          'Content-Type': 'text/event-stream; charset=utf-8',
          'Cache-Control': 'no-cache, no-transform',
          'Connection': 'keep-alive',
          'X-Accel-Buffering': 'no',
        });
        const send = (type: string, data: unknown) => {
          if (res.writableEnded) return;
          res.write(`event: ${type}\ndata: ${JSON.stringify(data)}\n\n`);
        };
        send('snapshot', controller.snapshot());
        const unsubscribe = controller.subscribe(ev => send(ev.type, ev.snapshot));
        const ping = setInterval(() => { if (!res.writableEnded) res.write(': ping\n\n'); }, 15000);
        ping.unref();
        const cleanup = () => { clearInterval(ping); unsubscribe(); };
        req.once('close', cleanup);
        res.once('close', cleanup);
        return;
      }
      if (url.pathname === '/api/control' && req.method === 'POST') {
        if ((req.headers.origin && req.headers.origin !== url.origin) || req.headers['sec-fetch-site'] === 'cross-site' || !req.headers['content-type']?.startsWith('application/json')) { json(res, 403, { error: '请求来源无效' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk.toString(); if (body.length > 1024) { json(res, 413, { error: '请求过大' }); return; } }
        const action = JSON.parse(body).action;
        if (action === 'pause') controller.pause();
        else if (action === 'run') controller.start();
        else if (action === 'step') void controller.step();
        else { json(res, 400, { error: '未知操作' }); return; }
        json(res, 200, controller.snapshot()); return;
      }
      if (url.pathname === '/api/visitor' && req.method === 'POST') {
        if ((req.headers.origin && req.headers.origin !== url.origin) || req.headers['sec-fetch-site'] === 'cross-site' || !req.headers['content-type']?.startsWith('application/json')) { json(res, 403, { error: '请求来源无效' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk.toString(); if (body.length > 1024) { json(res, 413, { error: '请求过大' }); return; } }
        const parsed = JSON.parse(body) as { type?: unknown; x?: unknown; y?: unknown; on?: unknown };
        if (parsed?.type === 'leave') {
          json(res, 200, controller.actAsVisitor({ type: 'leave' })); return;
        }
        if (parsed?.type === 'toggle-lamp') {
          json(res, 200, controller.actAsVisitor({ type: 'toggle-lamp' })); return;
        }
        if (parsed?.type === 'set-lamp' && typeof parsed.on === 'boolean') {
          json(res, 200, controller.actAsVisitor({ type: 'set-lamp', on: parsed.on })); return;
        }
        if (typeof parsed?.type === 'string' && ['offer-food', 'call', 'startle', 'quiet'].includes(parsed.type)
          && typeof parsed.x === 'number' && typeof parsed.y === 'number') {
          json(res, 200, controller.actAsVisitor({ type: parsed.type as 'offer-food' | 'call' | 'startle' | 'quiet', x: parsed.x, y: parsed.y })); return;
        }
        json(res, 400, { error: '无效的访客动作或坐标' }); return;
      }
      if (url.pathname === '/api/environment' && req.method === 'POST') {
        if ((req.headers.origin && req.headers.origin !== url.origin) || req.headers['sec-fetch-site'] === 'cross-site' || !req.headers['content-type']?.startsWith('application/json')) { json(res, 403, { error: '请求来源无效' }); return; }
        let body = '';
        for await (const chunk of req) { body += chunk.toString(); if (body.length > 1024) { json(res, 413, { error: '请求过大' }); return; } }
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { json(res, 400, { error: '无效的环境参数' }); return; }
        const allowed = ['daylight', 'weather', 'season', 'cottageLampOn', 'manualOverride'];
        if (Object.keys(parsed).some(k => !allowed.includes(k))) { json(res, 400, { error: '包含未知的环境字段' }); return; }
        json(res, 200, controller.setEnvironment(parsed)); return;
      }
      if (url.pathname.startsWith('/api/')) { json(res, 404, { error: '接口不存在' }); return; }
      if (!['GET', 'HEAD'].includes(req.method || '')) { res.writeHead(405); res.end(); return; }
      const file = resolve(webRoot, '.' + decodeURIComponent(url.pathname === '/' ? '/index.html' : url.pathname));
      if (!file.startsWith(webRoot)) { res.writeHead(403); res.end(); return; }
      let actual: string;
      try { actual = realpathSync(file); } catch { res.writeHead(404); res.end('Not found'); return; }
      if (!actual.startsWith(resolve(webRoot) + sep)) { res.writeHead(403); res.end(); return; }
      const data = await readFile(actual);
      res.writeHead(200, { 'Content-Type': types[extname(actual)] || 'application/octet-stream', 'Cache-Control': 'no-cache', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; script-src 'self'; object-src 'none'; frame-ancestors 'none'" });
      res.end(req.method === 'HEAD' ? undefined : data);
    } catch (error) { json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
  });
}

function readCliValue(prefix: string): string | undefined {
  const found = process.argv.find(a => a.startsWith(prefix));
  return found ? found.slice(prefix.length).trim() : undefined;
}

async function main() {
  const rawSeed = readCliValue('--seed=') ?? process.env.DEER_LIVE_WORLD_SEED;
  const resolvedSeed = rawSeed
    ? (rawSeed.toLowerCase() === 'random' ? String(1 + Math.floor(Math.random() * 999999)) : rawSeed)
    : undefined;
  const rawLayout = readCliValue('--layout=') ?? process.env.DEER_LIVE_WORLD_LAYOUT;
  const rawPreset = readCliValue('--preset=') ?? process.env.DEER_LIVE_WORLD_PRESET;

  const scene = resolvedSeed ? 'expedition'
    : process.argv.includes('--expedition') ? 'expedition'
      : process.argv.includes('--riverside') ? 'riverside' : undefined;
  const dataPath = resolvedSeed
    ? `data/procedural-seed-${resolvedSeed}`
    : (scene === 'expedition' ? 'data/forest-expedition' : 'data/riverside');
  const env = (scene || resolvedSeed) ? {
    ...process.env,
    ...(resolvedSeed
      ? {
        DEER_LIVE_WORLD_SEED: resolvedSeed,
        ...(rawLayout ? { DEER_LIVE_WORLD_LAYOUT: rawLayout } : {}),
        ...(rawPreset ? { DEER_LIVE_WORLD_PRESET: rawPreset } : {}),
      }
      : {
        DEER_LIVE_WORLD_FILE: scene === 'expedition' ? 'config/world-forest-expedition.json' : 'config/world-riverside.json',
      }),
    DEER_LIVE_DB: process.env.DEER_LIVE_DB ?? `${dataPath}/deer.sqlite`,
    DEER_LIVE_EXPERIENCE_PATH: process.env.DEER_LIVE_EXPERIENCE_PATH ?? `${dataPath}/experience.json`,
    DEER_LIVE_THINKING_PATH: process.env.DEER_LIVE_THINKING_PATH ?? `${dataPath}/thinking.json`,
    DEER_LIVE_CALIBRATION_PATH: process.env.DEER_LIVE_CALIBRATION_PATH ?? `${dataPath}/calibration.json`,
    DEER_LIVE_MOTIVATION_PATH: process.env.DEER_LIVE_MOTIVATION_PATH ?? `${dataPath}/motivation.json`,
    DEER_LIVE_STRICT: '1',
  } : process.env;
  const { settings, procedural } = loadSettings(env);
  if (scene) settings.life.visionRadius = Math.max(3, settings.life.visionRadius);
  const port = Number(process.env.DEER_LIVE_PORT || 4317);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('DEER_LIVE_PORT 必须是 1–65535 的整数');
  // 实时观察（森林场景）默认最多连续巡航 4 格；DEER_LIVE_CRUISE_STEPS=0 可关闭，回到逐格模型决策。
  const cruiseEnv = Number(process.env.DEER_LIVE_CRUISE_STEPS ?? (scene ? 4 : 0));
  const session = createLifeSession(settings, { withBrain: true, cruiseSteps: Number.isFinite(cruiseEnv) ? cruiseEnv : 0 });
  const { dbPath: path, store, brain, experience, thinking, calibration, motivation } = session;
  const controller = new WorldController(store, settings, brain!, experience, thinking, calibration, motivation, scene);
  const server = createWebServer(controller);
  const stop = async () => { await controller.close(); server.close(() => { session.close(); process.exit(0); }); server.closeIdleConnections(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.on('error', async error => { console.error(error.message); await controller.close(); session.close(); process.exitCode = 1; });
  server.listen(port, '127.0.0.1', () => console.log(`DeerLive 2D：http://127.0.0.1:${port}${procedural ? `\n动态地区：seed=${procedural.seed} | layout=${procedural.layout} | preset=${procedural.preset} | 小屋 ${procedural.shelter.name}@(${procedural.shelter.x},${procedural.shelter.y}) | 食物点 ${procedural.stats.foodPlaceCount} | 险地 ${procedural.stats.hazardCount}` : ''}\n存档：${path}${experience ? `\n经验库：${resolve(settings.memory.experience.path)}（事实 ${experience.facts().length} 条）` : '\n经验系统未启用'}${thinking ? `\n思考库：${resolve(settings.thinking.path)}（自我判断 ${thinking.beliefs('active').length} 条）` : ''}\n当前已暂停；在页面点击“开始生活”后才会推进。`));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main().catch(error => { console.error(error.message); process.exitCode = 1; });
