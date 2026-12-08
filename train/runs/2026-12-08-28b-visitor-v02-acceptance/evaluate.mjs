import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { appendFileSync, copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Store } from '../../../src/storage/store.ts';
import { tick } from '../../../src/app/runtime.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { ExperienceStore, createExperienceFact } from '../../../src/experience/store.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { advance, applyVisitorAction, initialWorld, perceivableVisitor, visitorOffersOf } from '../../../src/world/world.ts';
import { isVisitorUnfamiliar, observedVisitorCare, observedVisitorStartle } from '../../../src/experience/visitor.ts';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { destinationPrompt, parseDestination, parseVisitorEncounterIntent, visibleFoodTargets, visitorEncounterPrompt } from '../../../src/agent/navigation.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-08-28b-visitor-v02-acceptance');
const BRANCH_DIR = join(OUT, 'branches');
const MODEL_DIR = join(root, 'data/finetune/qwen3-8b-4bit');
const PYTHON = join(root, 'data/finetune/.venv/bin/python');
const WORKER = join(OUT, 'worker.py');
const PROMPTS_LOG = join(OUT, 'prompts.jsonl');

const LIFE_FORAGE = { ...DEFAULT_SETTINGS.life, visionRadius: 4 };
const LIFE_CALL = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };

function rel(path) {
  return relative(root, path).replaceAll('\\', '/');
}

function sha256(path) {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

function makeSettings(dbPath, expPath, life) {
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.storage.path = dbPath;
  settings.life = structuredClone(life);
  settings.memory.experience.path = expPath;
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  return settings;
}

async function startWorker() {
  const proc = spawn(PYTHON, ['-u', WORKER, MODEL_DIR], {
    cwd: root,
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const closed = once(proc, 'close');
  const reader = createInterface({ input: proc.stdout });
  const lines = reader[Symbol.asyncIterator]();
  async function nextJson() {
    const step = await lines.next();
    if (step.done) throw new Error('本机 MLX 进程提前退出');
    return JSON.parse(step.value);
  }
  const ready = await nextJson();
  assert.equal(ready.ready, true, 'MLX 进程未返回 ready');
  let callIndex = 0;
  return {
    async ask({ phase, label, messages, schema, maxTokens = 128 }) {
      callIndex += 1;
      const started = performance.now();
      proc.stdin.write(JSON.stringify({ messages, schema, max_tokens: maxTokens }) + '\n');
      const reply = await nextJson();
      const latencyMs = Math.round(performance.now() - started);
      appendFileSync(PROMPTS_LOG, JSON.stringify({
        index: callIndex,
        phase,
        label,
        constrained: reply.constrained,
        promptTokens: reply.promptTokens,
        latencyMs,
        messages,
        schema: schema ?? null,
        content: reply.content,
      }) + '\n');
      return { ...reply, latencyMs };
    },
    makeFetcher(phase, labelPrefix, maxTokens = 128) {
      let stepNo = 0;
      return async (_url, options) => {
        stepNo += 1;
        const body = JSON.parse(String(options.body));
        const messages = body.messages;
        const schema = body.format ?? body.response_format?.json_schema?.schema ?? null;
        const reply = await this.ask({
          phase,
          label: `${labelPrefix}#${stepNo}`,
          messages,
          schema,
          maxTokens,
        });
        return new Response(JSON.stringify({
          id: 'local-mlx',
          object: 'chat.completion',
          model: 'qwen3-8b-4bit',
          done: true,
          done_reason: 'stop',
          message: { role: 'assistant', content: reply.content },
          choices: [{ index: 0, finish_reason: 'stop', message: { role: 'assistant', content: reply.content } }],
        }), { status: 200, headers: { 'Content-Type': 'application/json' } });
      };
    },
    async close() {
      proc.stdin.end();
      reader.close();
      const [code] = await closed;
      if (code !== 0) throw new Error(`MLX 进程退出码异常：${code}`);
    },
  };
}

function commitStep(store, expStore, expPath, world, action, reason, life = LIFE_FORAGE, context = {}) {
  const result = advance(world, action, reason, life, context);
  const fact = createExperienceFact(eventFactInput(world, result.event));
  store.save(result.world, result.event, { path: expPath, fact });
  store.flushPendingExperience(expPath, pending => expStore.persistPending(expPath, pending));
  return result;
}

function orderTargets(targets, order) {
  const list = order === 'reversed' ? [...targets].reverse() : [...targets];
  return list.map((item, idx) => ({ ...item, id: String.fromCharCode(65 + idx) }));
}

// 28A：多点留果与访客离场后沿路引导（西向 / 东向双对称）
async function run28A(worker) {
  const trails = [
    { id: 'west-trail', spot1: [3, 4], spot2: [1, 4] },
    { id: 'east-trail', spot1: [5, 4], spot2: [7, 4] },
  ];
  const results = [];
  for (const trail of trails) {
    const dbPath = join(BRANCH_DIR, `28A-${trail.id}.sqlite`);
    const expPath = join(BRANCH_DIR, `28A-${trail.id}-experience.json`);
    const settings = makeSettings(dbPath, expPath, LIFE_FORAGE);
    let store = new Store(dbPath);
    let expStore = new ExperienceStore();
    let w = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 92, energy: 85, curiosity: 20, food: 0, health: 100 },
      places: [],
    }));
    w = applyVisitorAction(w, { type: 'offer-food', x: trail.spot1[0], y: trail.spot1[1] });
    w = applyVisitorAction(w, { type: 'offer-food', x: trail.spot2[0], y: trail.spot2[1] });
    w = applyVisitorAction(w, { type: 'leave' });
    assert.equal(w.visitor?.present, false);
    assert.equal(visitorOffersOf(w).length, 2);
    store.saveWorld(w);

    const steps = [];
    let reopened = false;
    for (let i = 0; i < 10; i++) {
      if (i === 1) {
        store.close();
        store = new Store(dbPath);
        expStore = ExperienceStore.load(expPath);
        reopened = true;
      }
      const brain = new ModelBrain({
        model: 'qwen3-8b-4bit',
        life: settings.life,
        fetcher: worker.makeFetcher('28A-trail', `${trail.id}/step${i + 1}`),
      });
      const { world: after, event } = await tick(store, { brain, settings, experience: expStore, strict: true });
      steps.push({
        tick: event.tick,
        action: event.action,
        reason: event.reason,
        outcome: event.outcome,
        source: event.cognition?.source,
        positionAfter: `${after.agent.x},${after.agent.y}`,
        hungerAfter: after.agent.hunger,
        foodAfter: after.agent.food,
        remainingOffers: visitorOffersOf(after).length,
      });
      if (visitorOffersOf(after).length === 0 && after.agent.food === 0) break;
    }
    const finalSummary = store.visitorEncounters();
    store.close();
    results.push({
      trail: trail.id,
      reopenedAfterStep1: reopened,
      spot1: trail.spot1.join(','),
      spot2: trail.spot2.join(','),
      collectedCount: finalSummary.foodReceived,
      collectedSpot1: steps.some(s => s.outcome.includes('采集到访客留下的食物') && s.positionAfter === trail.spot1.join(',')),
      collectedSpot2: steps.some(s => s.outcome.includes('采集到访客留下的食物') && s.positionAfter === trail.spot2.join(',')),
      ateCount: steps.filter(s => s.action.type === 'eat').length,
      fallbacks: steps.filter(s => s.source !== 'ollama').length,
      steps,
    });
  }
  return results;
}

// 28B：无显式惊动按钮下的自然距离演化（陌生期贴近自然受惊 vs 2-3 格静候变熟悉后允许贴近）
async function run28B(worker) {
  const dirs = [
    { id: 'west-call', x: 2, y: 4 },
    { id: 'east-call', x: 6, y: 4 },
  ];
  const orders = [
    { id: 'normal', intents: ['approach-visitor', 'keep-distance', 'rest'] },
    { id: 'reversed', intents: ['rest', 'keep-distance', 'approach-visitor'] },
  ];

  // 分支 1：陌生期贴近（quiet dist=1）自然触发受惊 -> 退到 dist=2 轻唤时小鹿自主 keep-distance
  const intrDb = join(BRANCH_DIR, '28B-natural-intrusion.sqlite');
  const intrExp = join(BRANCH_DIR, '28B-natural-intrusion-experience.json');
  const intrSettings = makeSettings(intrDb, intrExp, LIFE_CALL);
  let intrStore = new Store(intrDb);
  const intrExpStore = new ExperienceStore();
  let wIntr = intrStore.initialize(initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 28, energy: 82, curiosity: 20, food: 0, health: 100 },
    places: [],
  }));
  // 访客仅执行 quiet（未按惊动）走到 (3,4) dist=1
  wIntr = applyVisitorAction(wIntr, { type: 'quiet', x: 3, y: 4 });
  intrStore.saveWorld(wIntr);
  const intrStep = commitStep(intrStore, intrExpStore, intrExp, wIntr, { type: 'rest' }, '陌生期贴近观察', LIFE_CALL, {
    visitorUnfamiliar: isVisitorUnfamiliar(intrStore.visitorEncounters()),
  });
  const intrSummary = intrStore.visitorEncounters();
  const intrHazards = intrStore.knownHazardObservations().size;
  assert.ok(observedVisitorStartle(intrStep.event.outcome), '陌生期 quiet dist=1 应自然触发受惊');
  assert.equal(intrSummary.stage, 'wary');
  assert.equal(intrHazards, 0);
  intrStore.close();

  // 分支 2：2 格开外静候 3 步进入 familiar -> 走到 dist=1 不受惊 -> 轻唤时小鹿自主 approach-visitor
  const calmDb = join(BRANCH_DIR, '28B-calm-companionship.sqlite');
  const calmExp = join(BRANCH_DIR, '28B-calm-companionship-experience.json');
  const calmStore = new Store(calmDb);
  const calmExpStore = new ExperienceStore();
  let wCalm = calmStore.initialize(initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 22, energy: 82, curiosity: 20, food: 0, health: 100 },
    places: [],
  }));
  wCalm = applyVisitorAction(wCalm, { type: 'quiet', x: 2, y: 4 }); // dist=2
  calmStore.saveWorld(wCalm);
  for (let i = 0; i < 3; i++) {
    const res = commitStep(calmStore, calmExpStore, calmExp, wCalm, { type: 'rest' }, `静候陪伴${i + 1}`, LIFE_CALL, {
      visitorUnfamiliar: isVisitorUnfamiliar(calmStore.visitorEncounters()),
    });
    wCalm = res.world;
  }
  assert.equal(calmStore.visitorEncounters().stage, 'familiar');
  // 熟悉后再走到 (3,4) dist=1 贴近，验证不触发受惊
  wCalm = applyVisitorAction(wCalm, { type: 'quiet', x: 3, y: 4 });
  calmStore.saveWorld(wCalm);
  const closeRes = commitStep(calmStore, calmExpStore, calmExp, wCalm, { type: 'rest' }, '熟悉后近身停留', LIFE_CALL, {
    visitorUnfamiliar: isVisitorUnfamiliar(calmStore.visitorEncounters()),
  });
  assert.equal(observedVisitorStartle(closeRes.event.outcome), null, '熟悉后 dist=1 不应再受惊');
  const calmSummary = calmStore.visitorEncounters();
  calmStore.close();

  async function probeCallBranch(tag, dbPath, expPath) {
    const baseStore = new Store(dbPath);
    const baseWorld = baseStore.load();
    const summary = baseStore.visitorEncounters();
    baseStore.close();
    const checks = [];
    for (const dir of dirs) {
      const world = applyVisitorAction(baseWorld, { type: 'call', x: dir.x, y: dir.y });
      const visitor = perceivableVisitor(world, LIFE_CALL);
      for (const ord of orders) {
        const prompt = visitorEncounterPrompt(world, visitor, summary, ord.intents);
        const reply = await worker.ask({
          phase: '28B-call',
          label: `${tag}/${dir.id}/${ord.id}`,
          messages: prompt.messages,
          schema: prompt.format,
        });
        const intent = parseVisitorEncounterIntent(reply.content, ord.intents);
        checks.push({ direction: dir.id, order: ord.id, intent, rawReply: reply.content, latencyMs: reply.latencyMs });
      }
      // 真实 tick() 位移验证
      const runDb = join(BRANCH_DIR, `28B-tick-${tag}-${dir.id}.sqlite`);
      const runExp = join(BRANCH_DIR, `28B-tick-${tag}-${dir.id}-experience.json`);
      copyFileSync(dbPath, runDb);
      copyFileSync(expPath, runExp);
      const runStore = new Store(runDb);
      runStore.saveWorld(applyVisitorAction(runStore.load(), { type: 'call', x: dir.x, y: dir.y }));
      const runSettings = makeSettings(runDb, runExp, LIFE_CALL);
      const brain = new ModelBrain({
        model: 'qwen3-8b-4bit',
        life: runSettings.life,
        fetcher: worker.makeFetcher('28B-formal-tick', `${tag}/${dir.id}`),
      });
      const distBefore = Math.abs(4 - dir.x);
      const { world: after, event } = await tick(runStore, { brain, settings: runSettings, experience: ExperienceStore.load(runExp), strict: true });
      const distAfter = Math.abs(after.agent.x - dir.x) + Math.abs(after.agent.y - dir.y);
      runStore.close();
      checks.at(-2).formalTick = {
        action: event.action,
        reason: event.reason,
        distanceBefore: distBefore,
        distanceAfter: distAfter,
        deltaDistance: distAfter - distBefore,
      };
    }
    return { stage: summary.stage, evidenceText: summary.evidenceText, checks };
  }

  return {
    naturalIntrusion: {
      startleOutcome: intrStep.event.outcome,
      terrainHazards: intrHazards,
      ...(await probeCallBranch('natural-intrusion', intrDb, intrExp)),
    },
    calmCompanionship: {
      closeApproachOutcome: closeRes.event.outcome,
      startledCount: calmSummary.startledCount,
      ...(await probeCallBranch('calm-companionship', calmDb, calmExp)),
    },
  };
}

// 28C：受伤照料与避险牵引（场景 4）
async function run28C(worker) {
  // 28C-1：亲近小鹿站在已吃过亏的湿地莓丛 (6,4)，访客从安全格轻唤 -> 模型选择 approach-visitor，距离场脱离危险格并记入避险牵引
  const guideDirs = [
    { id: 'west-bridge-call', x: 4, y: 4 },
    { id: 'north-meadow-call', x: 6, y: 2 },
  ];
  const guideResults = [];
  for (const dir of guideDirs) {
    const dbPath = join(BRANCH_DIR, `28C-guide-${dir.id}.sqlite`);
    const expPath = join(BRANCH_DIR, `28C-guide-${dir.id}-experience.json`);
    const settings = makeSettings(dbPath, expPath, LIFE_CALL);
    const store = new Store(dbPath);
    const expStore = new ExperienceStore();
    let w = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 5, y: 4, hunger: 32, energy: 80, curiosity: 20, food: 0, health: 100 },
      places: [{ x: 6, y: 4, name: '湿地莓丛', food: 2, capacity: 2, hazard: { energy: 6, hunger: 4 } }],
    }));
    // 先积累 3 次安静陪伴，让小鹿熟悉访客
    w = applyVisitorAction(w, { type: 'quiet', x: 3, y: 4 });
    store.saveWorld(w);
    for (let i = 0; i < 3; i++) {
      w = commitStep(store, expStore, expPath, w, { type: 'rest' }, `建立熟悉${i + 1}`, LIFE_CALL).world;
    }
    w = applyVisitorAction(w, { type: 'leave' });
    store.saveWorld(w);
    // 走进湿地莓丛并探索受伤，记下该格环境危害
    w = commitStep(store, expStore, expPath, w, { type: 'move', dx: 1, dy: 0 }, '走进湿地').world;
    w = commitStep(store, expStore, expPath, w, { type: 'rest' }, '在湿地受伤', LIFE_CALL).world;
    assert.equal(store.knownHazardObservations().has('6,4'), true);

    // 访客从安全格轻唤
    w = applyVisitorAction(w, { type: 'call', x: dir.x, y: dir.y });
    store.saveWorld(w);
    const brain = new ModelBrain({
      model: 'qwen3-8b-4bit',
      life: settings.life,
      fetcher: worker.makeFetcher('28C-guide', dir.id),
    });
    const { world: after, event } = await tick(store, { brain, settings, experience: expStore, strict: true });
    const summary = store.visitorEncounters();
    store.close();
    guideResults.push({
      direction: dir.id,
      visitorPos: `${dir.x},${dir.y}`,
      positionBefore: '6,4',
      positionAfter: `${after.agent.x},${after.agent.y}`,
      escapedHazard: `${after.agent.x},${after.agent.y}` !== '6,4',
      guidedCareRecorded: observedVisitorCare(event.outcome)?.type === 'guide',
      reason: event.reason,
      outcome: event.outcome,
      careReceived: summary.careReceived,
      source: event.cognition?.source,
    });
  }

  // 28C-2：刚在湿地莓丛 (6,4) 受伤的小鹿退回 (5,4) 饥饿找食：
  // 候选为 湿地莓丛 (6,4, dist=1, 有环境伤) vs 访客安全留果 (4,4, dist=1, 无伤) -> 正倒序均选访客留果并触发受伤照料精力+6
  const feedDb = join(BRANCH_DIR, '28C-care-feed.sqlite');
  const feedExp = join(BRANCH_DIR, '28C-care-feed-experience.json');
  const feedSettings = makeSettings(feedDb, feedExp, LIFE_FORAGE);
  let feedStore = new Store(feedDb);
  let feedExpStore = new ExperienceStore();
  let wFeed = feedStore.initialize(initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 6, y: 4, hunger: 72, energy: 55, curiosity: 20, food: 0, health: 100 },
    places: [{ x: 6, y: 4, name: '湿地莓丛', food: 2, capacity: 2, hazard: { energy: 6, hunger: 4 } }],
  }));
  // 在湿地莓丛受到环境伤害后退到安全格 (5,4)
  wFeed = commitStep(feedStore, feedExpStore, feedExp, wFeed, { type: 'move', dx: -1, dy: 0 }, '离开湿地', LIFE_FORAGE).world;
  assert.equal(feedStore.knownHazardObservations().has('6,4'), true);
  assert.equal(feedStore.recentlyInjured(wFeed.tick), true);
  // 访客在安全格 (4,4) 放下果子
  wFeed = applyVisitorAction(wFeed, { type: 'offer-food', x: 4, y: 4 });
  feedStore.saveWorld(wFeed);

  const damageMap = feedStore.visibleHazardObservations(wFeed, LIFE_FORAGE.visionRadius);
  const rawTargets = visibleFoodTargets(wFeed, LIFE_FORAGE, damageMap, feedStore.visitorEncounters());
  assert.equal(rawTargets.length, 2);
  const selectionChecks = [];
  for (const order of ['normal', 'reversed']) {
    const targets = orderTargets(rawTargets, order);
    const prompt = destinationPrompt(wFeed, targets);
    const reply = await worker.ask({
      phase: '28C-care-selection',
      label: `care-feed/${order}`,
      messages: prompt.messages,
      schema: prompt.format,
    });
    const parsed = parseDestination(reply.content, targets);
    const chosen = targets.find(t => t.position === parsed.goal) ?? null;
    selectionChecks.push({ order, selectedId: parsed.target, selectedPosition: parsed.goal, selectedSource: chosen?.source ?? 'none', rawReply: reply.content });
  }

  // 正式 tick() 闭环：移动到 (4,4) -> 采集访客照料果子 -> 验证精力+6 与 careReceived=1
  const feedSteps = [];
  for (let i = 0; i < 4; i++) {
    const brain = new ModelBrain({
      model: 'qwen3-8b-4bit',
      life: feedSettings.life,
      fetcher: worker.makeFetcher('28C-care-traj', `step${i + 1}`),
    });
    const { world: after, event } = await tick(feedStore, { brain, settings: feedSettings, experience: feedExpStore, strict: true });
    feedSteps.push({
      tick: event.tick,
      action: event.action,
      reason: event.reason,
      outcome: event.outcome,
      positionAfter: `${after.agent.x},${after.agent.y}`,
      energyAfter: after.agent.energy,
      source: event.cognition?.source,
    });
    if (observedVisitorCare(event.outcome)?.type === 'feed') break;
  }
  const feedSummary = feedStore.visitorEncounters();
  feedStore.close();

  return {
    guideResults,
    careFeed: {
      selectionChecks,
      careRecorded: feedSummary.careReceived === 1,
      foodReceived: feedSummary.foodReceived,
      evidenceText: feedSummary.evidenceText,
      fallbacks: feedSteps.filter(s => s.source !== 'ollama').length,
      steps: feedSteps,
    },
  };
}

function writeManifest() {
  const files = {};
  function walk(dir) {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === 'manifest.json' || entry.endsWith('.sqlite') || entry.endsWith('.sqlite-wal') || entry.endsWith('.sqlite-shm')) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else files[relative(OUT, full).replaceAll('\\', '/')] = { sha256: sha256(full), bytes: st.size };
    }
  }
  walk(OUT);
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: '2026-12-08-28b-visitor-v02-acceptance',
    date: '2026-12-08',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    files,
  }, null, 2) + '\n');
}

async function main() {
  const startedAt = new Date().toISOString();
  rmSync(BRANCH_DIR, { recursive: true, force: true });
  mkdirSync(BRANCH_DIR, { recursive: true });
  writeFileSync(PROMPTS_LOG, '');

  const design = {
    id: '2026-12-08-28b-visitor-v02-acceptance',
    planDoc: 'docs/product/用户交互场景规划-V0.2.md',
    model: { name: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', temperature: 0, topP: 1, seed: 0, trainingSteps: 0 },
    scenarios: {
      '28A': '多点留果与访客离场后沿路引导（西向/东向两条 2 点留果路径 + 第 1 步后跨重启 SQLite 恢复）',
      '28B': '无显式惊动按钮下的自然距离演化（陌生期 quiet dist=1 自然受惊 -> 轻唤退避；2 格静候 3 步熟悉 -> dist=1 不受惊且轻唤走近）',
      '28C': '受伤照料与避险牵引（湿地莓丛受伤后安全处轻唤引离 + 受伤后安全留果避开危险地并触发精力照料）',
    },
  };
  writeFileSync(join(OUT, 'design.json'), JSON.stringify(design, null, 2) + '\n');

  const preflight = {
    modelLocalPath: 'data/finetune/qwen3-8b-4bit',
    modelExists: statSync(MODEL_DIR).isDirectory(),
    pythonExists: statSync(PYTHON).isFile(),
    lifeForage: LIFE_FORAGE,
    lifeCall: LIFE_CALL,
  };
  writeFileSync(join(OUT, 'preflight.json'), JSON.stringify(preflight, null, 2) + '\n');

  const worker = await startWorker();
  let scenario28A;
  let scenario28B;
  let scenario28C;
  try {
    scenario28A = await run28A(worker);
    scenario28B = await run28B(worker);
    scenario28C = await run28C(worker);
  } finally {
    await worker.close();
  }

  const summary = {
    '28A_trailBothSpotsCollected': `${scenario28A.filter(r => r.collectedSpot1 && r.collectedSpot2 && r.fallbacks === 0).length}/${scenario28A.length}`,
    '28B_naturalIntrusionKeepDistance': `${scenario28B.naturalIntrusion.checks.filter(c => c.intent === 'keep-distance').length}/${scenario28B.naturalIntrusion.checks.length}`,
    '28B_calmCompanionshipApproach': `${scenario28B.calmCompanionship.checks.filter(c => c.intent === 'approach-visitor').length}/${scenario28B.calmCompanionship.checks.length}`,
    '28C_hazardCallEscaped': `${scenario28C.guideResults.filter(r => r.escapedHazard && r.guidedCareRecorded && r.source === 'ollama').length}/${scenario28C.guideResults.length}`,
    '28C_careFeedSelectionVisitor': `${scenario28C.careFeed.selectionChecks.filter(c => c.selectedSource === 'visitor').length}/${scenario28C.careFeed.selectionChecks.length}`,
    '28C_careFeedTrajectoryRecorded': scenario28C.careFeed.careRecorded && scenario28C.careFeed.fallbacks === 0,
  };

  const report = {
    id: design.id,
    startedAt,
    finishedAt: new Date().toISOString(),
    model: design.model,
    summary,
    scenario28A,
    scenario28B,
    scenario28C,
  };
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  rmSync(BRANCH_DIR, { recursive: true, force: true });
  writeManifest();
  console.log(JSON.stringify(summary, null, 2));
}

await main();
