import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { webLaunch } from './launch.ts';
import { createLifeSession } from '../app/session.ts';
import { ensureWorldClock } from '../world/world.ts';
import { autoEvolveFromNewSavesIfNeeded } from '../adaptation/auto-evolve.ts';
import { WorldController } from './controller.ts';

function json(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' }); res.end(JSON.stringify(data));
}
async function readLocalJson(req: IncomingMessage, res: ServerResponse, url: URL): Promise<unknown | undefined> {
  if ((req.headers.origin && req.headers.origin !== url.origin) || req.headers['sec-fetch-site'] === 'cross-site' || !req.headers['content-type']?.startsWith('application/json')) {
    json(res, 403, { error: '请求来源无效' }); return undefined;
  }
  let body = '';
  for await (const chunk of req) {
    body += chunk.toString();
    if (body.length > 1024) { json(res, 413, { error: '请求过大' }); return undefined; }
  }
  return JSON.parse(body);
}
export function createWebServer(controller: WorldController, sessionId?: string) {
  return createServer(async (req: IncomingMessage, res: ServerResponse) => {
    try {
      // Local-only UI: block DNS rebinding and cross-site state-changing calls.
      const host = req.headers.host;
      if (!host || !/^(127\.0\.0\.1|localhost)(:\d+)?$/.test(host)) { json(res, 403, { error: '仅支持本机访问' }); return; }
      const url = new URL(req.url || '/', `http://${host}`);
      if (url.pathname === '/api/health' && req.method === 'GET') {
        const snap = controller.snapshot();
        json(res, 200, { ok: true, protocol: 1, sessionId, scene: snap.scene ?? 'default', tick: snap.world.tick, model: snap.simulation.model });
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
        const parsed = await readLocalJson(req, res, url) as { action?: unknown } | undefined;
        if (parsed === undefined) return;
        const action = parsed?.action;
        if (action === 'pause') controller.pause();
        else if (action === 'run') controller.start();
        else if (action === 'step') void controller.step();
        else if (action === 'restart') { json(res, 200, await controller.restart()); return; }
        else { json(res, 400, { error: '未知操作' }); return; }
        json(res, 200, controller.snapshot()); return;
      }
      if (url.pathname === '/api/visitor' && req.method === 'POST') {
        const parsed = await readLocalJson(req, res, url) as { type?: unknown; x?: unknown; y?: unknown; on?: unknown } | undefined;
        if (parsed === undefined) return;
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
        const parsed = await readLocalJson(req, res, url) as Record<string, unknown> | undefined;
        if (parsed === undefined) return;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) { json(res, 400, { error: '无效的环境参数' }); return; }
        const allowed = ['daylight', 'weather', 'season', 'wind', 'cottageLampOn', 'manualOverride'];
        if (Object.keys(parsed).some(k => !allowed.includes(k))) { json(res, 400, { error: '包含未知的环境字段' }); return; }
        json(res, 200, controller.setEnvironment(parsed)); return;
      }
      if (url.pathname.startsWith('/api/')) { json(res, 404, { error: '接口不存在' }); return; }
      json(res, 404, { error: 'DeerLive 已切换为纯 3D 客户端，请运行 npm run play（本端口仅开放 /api/* 森林内核接口）' }); return;
    } catch (error) { json(res, 400, { error: error instanceof Error ? error.message : String(error) }); }
  });
}

async function main() {
  const { scene, settings, procedural, sessionId } = webLaunch(process.argv.slice(2), process.env, process.cwd());
  const port = Number(process.env.DEER_LIVE_PORT || 4317);
  if (!Number.isSafeInteger(port) || port < 1 || port > 65535) throw new Error('DEER_LIVE_PORT 必须是 1–65535 的整数');
  // 实时观察（森林场景）默认最多连续巡航 4 格；DEER_LIVE_CRUISE_STEPS=0 可关闭，回到逐格模型决策。
  const cruiseEnv = Number(process.env.DEER_LIVE_CRUISE_STEPS ?? (scene ? 4 : 0));
  // 切种子/重开前零命令自动检查：若上一批存档有新增经历（>=20步），静默过门禁升级传承包后再装配新一生；无新数据耗时 <5ms。
  if (process.env.DEER_LIVE_AUTO_EVOLVE !== '0' && process.env.DEER_LIVE_SYLVA_STACK !== '0') {
    try {
      await autoEvolveFromNewSavesIfNeeded({ settings });
    } catch (error) {
      console.log(`[林栖自进化] 启动前检查已跳过：${error instanceof Error ? error.message : String(error)}`);
    }
  }
  const session = createLifeSession(settings, { withBrain: true, cruiseSteps: Number.isFinite(cruiseEnv) ? cruiseEnv : 0 });
  const { dbPath: path, store, brain, experience, thinking, metaMind, calibration, motivation } = session;
  // 实时森林场景自动初始化 V4.0 独立历法时钟与自然昼夜/天气/季节环境（兼容旧存档平滑迁移）。
  const initialLoaded = store.load();
  if (scene && initialLoaded && (!initialLoaded.environment || initialLoaded.worldTimeMinutes === undefined)) {
    store.saveWorld(ensureWorldClock(initialLoaded, settings.clock, { syncEnvironment: !initialLoaded.environment }));
  }
  const controller = new WorldController(store, settings, brain!, experience, thinking, calibration, motivation, scene, metaMind, { agent: session.agent });
  const server = createWebServer(controller, sessionId);
  const stop = async () => { await controller.close(); server.close(() => { session.close(); process.exit(0); }); server.closeIdleConnections(); };
  process.once('SIGINT', stop); process.once('SIGTERM', stop);
  server.on('error', async error => { console.error(error.message); await controller.close(); session.close(); process.exitCode = 1; });
  const metaCount = metaMind?.beliefs('active').length ?? 0;
  const stack = session.evolutionStack;
  const stackSummary = stack && stack.source !== 'none'
    ? `\n林栖 SylvaAgent 演进全栈：第 ${stack.generation} 代（来源 ${stack.source}｜世界模型 ${stack.worldModel ? '✓' : '×'}｜短程规划 ${stack.planner ? '✓' : '×'}｜技能 ${stack.skillLibrary?.activeCount() ?? 0} 项｜自我模型 ${stack.selfModel ? '✓' : '×'}）`
    : '';
  server.listen(port, '127.0.0.1', () => console.log(`DeerLive 森林内核：http://127.0.0.1:${port}/api/health${procedural ? `\n动态地区：seed=${procedural.seed} | layout=${procedural.layout} | preset=${procedural.preset} | 小屋 ${procedural.shelter.name}@(${procedural.shelter.x},${procedural.shelter.y}) | 食物点 ${procedural.stats.foodPlaceCount} | 险地 ${procedural.stats.hazardCount}` : ''}\n存档：${path}（第 ${store.load()!.tick} 步）${experience ? `\n经验库：${resolve(settings.memory.experience.path)}（事实 ${experience.facts().length} 条）` : '\n经验系统未启用'}${thinking ? `\n思考库：${resolve(settings.thinking.path)}（自我判断 ${thinking.beliefs('active').length} 条）` : ''}${metaCount ? `\n跨局通用法则：第 ${metaMind!.generation()} 代（生效 ${metaCount} 条）` : ''}${stackSummary}\n当前已暂停；在 3D 窗口点击“开始生活”后才会推进。`));
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) await main().catch(error => { console.error(error.message); process.exitCode = 1; });
