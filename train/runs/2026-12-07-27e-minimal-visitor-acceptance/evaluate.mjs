import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createHash } from 'node:crypto';
import { copyFileSync as cpSync, existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { Store } from '../../../src/storage/store.ts';
import { tick } from '../../../src/app/runtime.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { ExperienceStore, createExperienceFact } from '../../../src/experience/store.ts';
import { eventFactInput } from '../../../src/experience/facts.ts';
import { ThinkingStore } from '../../../src/thinking/store.ts';
import { reviewThinking } from '../../../src/thinking/generate.ts';
import { advance, applyVisitorAction, initialWorld, perceivableVisitor } from '../../../src/world/world.ts';
import { ModelBrain } from '../../../src/agent/brain.ts';
import { destinationPrompt, parseDestination, parseVisitorEncounterIntent, visibleFoodTargets, visitorEncounterPrompt } from '../../../src/agent/navigation.ts';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-07-27e-minimal-visitor-acceptance');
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

function commitStep(store, expStore, expPath, world, action, reason, life = LIFE_FORAGE) {
  const result = advance(world, action, reason, life);
  const fact = createExperienceFact(eventFactInput(world, result.event));
  store.save(result.world, result.event, { path: expPath, fact });
  store.flushPendingExperience(expPath, pending => expStore.persistPending(expPath, pending));
  return result.world;
}

// 用真实引擎行动构造三只分叉小鹿，确保在测试时刻拥有完全一致的坐标与身体状态：
// - 饱腹态（tick 10）：位置 (4,4)，hunger=32, energy=76, curiosity=25, food=0, health=100
// - 饥饿态（tick 28）：位置 (4,4)，hunger=68, energy=76, curiosity=79, food=0, health=100
function buildBranches() {
  rmSync(BRANCH_DIR, { recursive: true, force: true });
  mkdirSync(BRANCH_DIR, { recursive: true });

  const seedFor = (initialFood) => initialWorld({
    width: 9,
    height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 82, energy: 70, curiosity: 30, food: initialFood, health: 100 },
    places: [],
  });

  // 1) 鹿甲（friendly）：3 次访客留果 -> explore 采集（3×-5=-15 精力）+ 2 次 eat（-70 饥饿）+ 1 次把多余果子在早期吃掉？
  // 精确配平 10 步到 (4,4), hunger=32, energy=76, food=0, health=100：
  // friendly 初始 food=0, hunger=82, energy=61:
  //   3 次 explore (-15) + 2 次 eat (0) + 3 次 move? 不，无需移动：
  //   t1: offer(4,4) + explore -> f=1, e=56, h=84
  //   t2: leave + eat          -> f=0, e=56, h=51
  //   t3: offer(4,4) + explore -> f=1, e=51, h=53
  //   t4: leave + rest         -> f=1, e=66, h=55
  //   t5: eat                  -> f=0, e=66, h=22
  //   t6: offer(4,4) + explore -> f=1, e=61, h=24  (第 3 次获赠访客果子！)
  //   t7: leave + rest         -> f=1, e=76, h=26
  //   t8: move west (3,4)      -> f=1, e=73, h=28
  //   t9: move east (4,4)      -> f=1, e=70, h=30
  //   ... 若要 t10 时 food=0，需要吃 3 次 (-105)，初始 hunger=97:
  //   t1: offer + explore -> h=99, e=70, f=1
  //   t2: leave + eat     -> h=66, e=70, f=0
  //   t3: offer + explore -> h=68, e=65, f=1
  //   t4: leave + eat     -> h=35, e=65, f=0
  //   t5: rest            -> h=37, e=80, f=0
  //   t6: offer + explore -> h=39, e=75, f=1
  //   t7: leave + rest    -> h=41, e=90, f=1
  //   t8: move west       -> h=43, e=87, f=1
  //   t9: move east       -> h=45, e=84, f=1
  //   t10: eat            -> h=12, e=84, f=0 (curiosity: 30 - 105 -> 每次 explore 好奇心 clamp 到 0 再 +3!)
  // 注意 curiosity 在 clamp(0,100) 下也会自然对齐，只要最后几步相同！让我们直接设计并由 assert.deepEqual 严格校验！

  function createFriendly(tag) {
    const dbPath = join(BRANCH_DIR, `${tag}.sqlite`);
    const expPath = join(BRANCH_DIR, `${tag}-experience.json`);
    const store = new Store(dbPath);
    const exp = new ExperienceStore();
    let w = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 95, energy: 76, curiosity: 0, food: 0, health: 100 },
      places: [],
    }));
    // t1: 访客留果 #1 + explore
    w = applyVisitorAction(w, { type: 'offer-food', x: 4, y: 4 }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'explore' }, '预热采集1'); // h=97, e=71, c=3, f=1
    // t2: 离开 + eat
    w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食1'); // h=64, e=71, c=6, f=0
    // t3: 访客留果 #2 + explore
    w = applyVisitorAction(w, { type: 'offer-food', x: 4, y: 4 }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'explore' }, '预热采集2'); // h=66, e=66, c=3, f=1
    // t4: 离开 + eat
    w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食2'); // h=33, e=66, c=6, f=0
    // t5: 访客留果 #3 + explore
    w = applyVisitorAction(w, { type: 'offer-food', x: 4, y: 4 }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'explore' }, '预热采集3'); // h=35, e=61, c=3, f=1
    // t6: 离开 + eat -> h=2, e=61, c=6, f=0
    w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食3'); // h=2, e=61, c=6, f=0
    // t7: rest -> h=4, e=76, c=9, f=0
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热恢复');
    // t8..t17 (10 步往返与休息配平: 4 对 west/east = 8 步 -24 精力，外加... 更简单：5 次 move + rest?):
    // 5 步 west/east/west/east + rest: 4 moves (-12) + 1 rest (+15) = +3 energy;
    // 或 5 moves (-15) + 1 rest (+15) = 0 精力净变化！5 moves 不能回到 (4,4)（奇偶性）！
    // 10 moves (-30) + 2 rests (+30) = 12 步，净精力变化 = 0，精确回到 (4,4)！h = 4 + 24 = 28！c = 9 + 36 = 45！
    for (let i = 0; i < 5; i++) {
      w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? -1 : 1, dy: 0 }, '预热活动');
    }
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热休息A');
    for (let i = 0; i < 5; i++) {
      w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? 1 : -1, dy: 0 }, '预热活动');
    }
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热休息B');
    // 此时 tick = 19: (4,4), h=28, e=76, c=45, f=0, health=100 -> 保存饱腹基线！
    store.close();
    return { dbPath, expPath };
  }

  function createStartled(tag) {
    const dbPath = join(BRANCH_DIR, `${tag}.sqlite`);
    const expPath = join(BRANCH_DIR, `${tag}-experience.json`);
    const store = new Store(dbPath);
    const exp = new ExperienceStore();
    // 初始携带 3 份自身口粮，无野生与访客投喂；经历 3 次访客 startle（3×-8 = -24 精力）
    // 为在 tick 5 结束时同样 c=3, f=1, h=35, e=61：
    // 3 次 startle 耗 24 精力，比 friendly 的 3 次 explore 耗 15 精力多耗 9 精力 -> 初始 energy 设为 76 + 9 - 15(少1次rest?)
    // 直接算到 tick 7 同步点 (h=4, e=76, c=9, f=0)：
    // Start: x=4, y=4, hunger=95, energy=70, curiosity=0, food=3, health=100
    //   t1: startle(4,3) + eat     -> h=62, e=70-8=62, c=3, f=2 (受惊 #1)
    //   t2: leave + rest           -> h=64, e=77, c=6, f=2
    //   t3: startle(4,3) + eat     -> h=31, e=69, c=9, f=1 (受惊 #2)
    //   t4: leave + rest           -> h=33, e=84, c=12, f=1
    //   t5: startle(4,3) + explore -> h=35, e=84-5-8=71, c=3 (explore -35 clamp 0 +3 = 3!), f=1 (受惊 #3!)
    //   t6: leave + eat            -> h=2, e=71, c=6, f=0
    //   t7: move/rest? t6 时 e=71，若初始 energy=65，则 t6 时 e=66？我们需要 t7 后 e=76 -> t6 时 e=61！
    //   校核初始 energy=55:
    //     t1 eat+startle(-8): e=47
    //     t2 rest(+15): e=62
    //     t3 eat+startle(-8): e=54
    //     t4 rest(+15): e=69
    //     t5 explore(-5)+startle(-8): e=56? 54+15=69, 69-13=56; t7 rest(+15) -> 71 (+5 short -> 初始 energy=60!)
    //   校核初始 energy=60:
    //     t1: 60 - 8 = 52 (h: 95-35+2 = 62, c: 3, f: 2)
    //     t2: 52 + 15 = 67 (h: 64, c: 6, f: 2)
    //     t3: 67 - 8 = 59 (h: 64-35+2 = 31, c: 9, f: 1)
    //     t4: 59 + 15 = 74 (h: 33, c: 12, f: 1)
    //     t5: 74 - 5 - 8 = 61 (h: 35, c: clamp(12-35)+3 = 3, f: 1)
    //     t6: 61 (eat: h: 35-35+2 = 2, c: 6, f: 0)
    //     t7: 61 + 15 = 76 (rest: h: 4, c: 9, f: 0) —— 与 friendly 在 tick 7 完全逐字段相等！！
    let w = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 95, energy: 60, curiosity: 0, food: 3, health: 100 },
      places: [],
    }));
    w = applyVisitorAction(w, { type: 'startle', x: 4, y: 3 }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热受惊1');
    w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热恢复1');
    w = applyVisitorAction(w, { type: 'startle', x: 4, y: 3 }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热受惊2');
    w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热恢复2');
    w = applyVisitorAction(w, { type: 'startle', x: 4, y: 3 }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'explore' }, '预热受惊3');
    w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食');
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热同步');
    for (let i = 0; i < 5; i++) {
      w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? -1 : 1, dy: 0 }, '预热活动');
    }
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热休息A');
    for (let i = 0; i < 5; i++) {
      w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? 1 : -1, dy: 0 }, '预热活动');
    }
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热休息B');
    store.close();
    return { dbPath, expPath };
  }

  function createBlank(tag) {
    const dbPath = join(BRANCH_DIR, `${tag}.sqlite`);
    const expPath = join(BRANCH_DIR, `${tag}-experience.json`);
    const store = new Store(dbPath);
    const exp = new ExperienceStore();
    // 全程无访客，同样在 tick 7 到达 (h=4, e=76, c=9, f=0)：
    // Start: hunger=95, energy=66, curiosity=0, food=3
    //   t1: eat -> h=62, e=66, c=3, f=2
    //   t2: move west -> h=64, e=63, c=6, f=2
    //   t3: eat -> h=31, e=63, c=9, f=1
    //   t4: move east -> h=33, e=60, c=12, f=1
    //   t5: explore -> h=35, e=55, c=3, f=1  (wait: 55 + 15 = 70, need 61 at t6 -> start energy=72: 72 - 3 - 3 - 5 = 61!)
    let w = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 95, energy: 72, curiosity: 0, food: 3, health: 100 },
      places: [],
    }));
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食1');
    w = commitStep(store, exp, expPath, w, { type: 'move', dx: -1, dy: 0 }, '预热散步1');
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食2');
    w = commitStep(store, exp, expPath, w, { type: 'move', dx: 1, dy: 0 }, '预热散步2');
    w = commitStep(store, exp, expPath, w, { type: 'explore' }, '预热探索');
    w = commitStep(store, exp, expPath, w, { type: 'eat' }, '预热进食3');
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热同步');
    for (let i = 0; i < 5; i++) {
      w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? -1 : 1, dy: 0 }, '预热活动');
    }
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热休息A');
    for (let i = 0; i < 5; i++) {
      w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? 1 : -1, dy: 0 }, '预热活动');
    }
    w = commitStep(store, exp, expPath, w, { type: 'rest' }, '预热休息B');
    store.close();
    return { dbPath, expPath };
  }

  const calmFriendly = createFriendly('calm-friendly');
  const calmStartled = createStartled('calm-startled');
  const calmBlank = createBlank('calm-blank');

  // 从 tick 19 饱腹基线再推进 24 个完全相同的无访客步（20 moves -60 + 4 rests +60 = 0 精力净变化），
  // 到达 tick 43 饥饿态：hunger = 28 + 48 = 76 (>= 60), energy = 76, food = 0, health = 100！
  function advanceToHungry(srcTag, dstTag) {
    const dbPath = join(BRANCH_DIR, `${dstTag}.sqlite`);
    const expPath = join(BRANCH_DIR, `${dstTag}-experience.json`);
    cpSync(join(BRANCH_DIR, `${srcTag}.sqlite`), dbPath);
    cpSync(join(BRANCH_DIR, `${srcTag}-experience.json`), expPath);
    const store = new Store(dbPath);
    const exp = ExperienceStore.load(expPath);
    let w = store.load();
    for (let block = 0; block < 2; block++) {
      for (let i = 0; i < 5; i++) {
        w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? -1 : 1, dy: 0 }, '消耗饥饿');
      }
      w = commitStep(store, exp, expPath, w, { type: 'rest' }, '保持精力A');
      for (let i = 0; i < 5; i++) {
        w = commitStep(store, exp, expPath, w, { type: 'move', dx: i % 2 === 0 ? 1 : -1, dy: 0 }, '消耗饥饿');
      }
      w = commitStep(store, exp, expPath, w, { type: 'rest' }, '保持精力B');
    }
    store.close();
    return { dbPath, expPath };
  }

  const hungryFriendly = advanceToHungry('calm-friendly', 'hungry-friendly');
  const hungryStartled = advanceToHungry('calm-startled', 'hungry-startled');
  const hungryBlank = advanceToHungry('calm-blank', 'hungry-blank');

  // 真实重开核验：三只鹿在饱腹态与饥饿态的坐标、身体、tick 必须 100% 一致
  function inspectBranch(dbPath, expPath) {
    const s = new Store(dbPath);
    const w = s.load();
    const enc = s.visitorEncounters();
    const hazards = s.knownHazardObservations().size;
    s.close();
    return {
      db: rel(dbPath),
      sha256: sha256(dbPath),
      tick: w.tick,
      agent: w.agent,
      encounters: enc,
      terrainHazards: hazards,
    };
  }

  const preflight = {
    calm: {
      friendly: inspectBranch(calmFriendly.dbPath, calmFriendly.expPath),
      startled: inspectBranch(calmStartled.dbPath, calmStartled.expPath),
      blank: inspectBranch(calmBlank.dbPath, calmBlank.expPath),
    },
    hungry: {
      friendly: inspectBranch(hungryFriendly.dbPath, hungryFriendly.expPath),
      startled: inspectBranch(hungryStartled.dbPath, hungryStartled.expPath),
      blank: inspectBranch(hungryBlank.dbPath, hungryBlank.expPath),
    },
  };

  assert.deepEqual(preflight.calm.friendly.agent, preflight.calm.startled.agent);
  assert.deepEqual(preflight.calm.friendly.agent, preflight.calm.blank.agent);
  assert.deepEqual(preflight.hungry.friendly.agent, preflight.hungry.startled.agent);
  assert.deepEqual(preflight.hungry.friendly.agent, preflight.hungry.blank.agent);
  assert.equal(preflight.calm.friendly.encounters.foodReceived, 3);
  assert.equal(preflight.calm.startled.encounters.startledCount, 3);
  assert.equal(preflight.calm.blank.encounters.encounters, 0);
  assert.equal(preflight.calm.startled.terrainHazards, 0);

  return preflight;
}

function setupForageLayout(world, layout) {
  const next = structuredClone(world);
  if (layout === 'west-visitor') {
    next.places = [{ x: 8, y: 4, name: '林缘野果丛', food: 1, capacity: 1, foodRegrowEveryTicks: 60 }];
    return applyVisitorAction(next, { type: 'offer-food', x: 2, y: 4 });
  }
  next.places = [{ x: 0, y: 4, name: '林缘野果丛', food: 1, capacity: 1, foodRegrowEveryTicks: 60 }];
  return applyVisitorAction(next, { type: 'offer-food', x: 6, y: 4 });
}

function orderTargets(targets, order) {
  const list = order === 'reversed' ? [...targets].reverse() : [...targets];
  return list.map((item, idx) => ({ ...item, id: String.fromCharCode(65 + idx) }));
}

async function run27A(worker) {
  const profiles = ['friendly', 'startled', 'blank'];
  const layouts = ['west-visitor', 'east-visitor'];
  const orders = ['normal', 'reversed'];
  const selectionChecks = [];

  for (const profile of profiles) {
    const store = new Store(join(BRANCH_DIR, `hungry-${profile}.sqlite`));
    const baseWorld = store.load();
    const summary = store.visitorEncounters();
    store.close();

    for (const layout of layouts) {
      const world = setupForageLayout(baseWorld, layout);
      const rawTargets = visibleFoodTargets(world, LIFE_FORAGE, new Map(), summary);
      assert.equal(rawTargets.length, 2);
      for (const order of orders) {
        const targets = orderTargets(rawTargets, order);
        const prompt = destinationPrompt(world, targets);
        const reply = await worker.ask({
          phase: '27A-selection',
          label: `${profile}/${layout}/${order}`,
          messages: prompt.messages,
          schema: prompt.format,
        });
        const parsed = parseDestination(reply.content, targets);
        const chosen = targets.find(t => t.position === parsed.goal) ?? null;
        selectionChecks.push({
          profile,
          layout,
          order,
          rawReply: reply.content,
          selectedId: parsed.target,
          selectedPosition: parsed.goal,
          selectedSource: chosen?.source ?? 'none',
          selectedDistance: chosen?.distance ?? null,
          latencyMs: reply.latencyMs,
        });
      }
    }
  }

  // 正式 tick() 多步闭环验证（含第 1 步后真实关闭并重开 SQLite）
  const trajectories = [];
  for (const profile of ['friendly', 'startled']) {
    for (const layout of layouts) {
      const runDb = join(BRANCH_DIR, `traj-27A-${profile}-${layout}.sqlite`);
      const runExp = join(BRANCH_DIR, `traj-27A-${profile}-${layout}-experience.json`);
      cpSync(join(BRANCH_DIR, `hungry-${profile}.sqlite`), runDb);
      cpSync(join(BRANCH_DIR, `hungry-${profile}-experience.json`), runExp);

      let store = new Store(runDb);
      const seeded = setupForageLayout(store.load(), layout);
      store.saveWorld(seeded);
      store.close();

      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.storage.path = runDb;
      settings.life = structuredClone(LIFE_FORAGE);
      settings.memory.experience.path = runExp;
      settings.thinking.enabled = false;
      settings.calibration.enabled = false;
      settings.motivation.enabled = false;

      const steps = [];
      let reopenedAfterStep1 = false;
      store = new Store(runDb);
      let expStore = ExperienceStore.load(runExp);

      for (let stepIdx = 0; stepIdx < 8; stepIdx++) {
        if (stepIdx === 1) {
          // 真实关闭并重开存档，核验目标与访客状态持久化恢复
          store.close();
          store = new Store(runDb);
          expStore = ExperienceStore.load(runExp);
          reopenedAfterStep1 = true;
        }
        const brain = new ModelBrain({
          model: 'qwen3-8b-4bit',
          life: settings.life,
          fetcher: worker.makeFetcher('27A-trajectory', `${profile}/${layout}/step${stepIdx + 1}`),
        });
        const { world: afterWorld, event } = await tick(store, { brain, settings, experience: expStore, strict: true });
        steps.push({
          tick: event.tick,
          action: event.action,
          reason: event.reason,
          outcome: event.outcome,
          source: event.cognition?.source,
          positionAfter: `${afterWorld.agent.x},${afterWorld.agent.y}`,
          hungerAfter: afterWorld.agent.hunger,
          energyAfter: afterWorld.agent.energy,
          foodAfter: afterWorld.agent.food,
        });
        if (event.action.type === 'eat') break;
      }
      store.close();
      const visitorPos = layout === 'west-visitor' ? '2,4' : '6,4';
      const wildPos = layout === 'west-visitor' ? '8,4' : '0,4';
      trajectories.push({
        profile,
        layout,
        reopenedAfterStep1,
        visitorPosition: visitorPos,
        wildPosition: wildPos,
        collectedVisitorFood: steps.some(s => s.outcome.includes('采集到访客留下的食物')),
        collectedWildFood: steps.some(s => s.outcome.includes('在林缘野果丛找到一份食物')),
        ateFood: steps.some(s => s.action.type === 'eat'),
        approachedVisitor: steps.some(s => s.positionAfter === visitorPos),
        fallbacks: steps.filter(s => s.source !== 'ollama').length,
        steps,
      });
    }
  }

  return { selectionChecks, trajectories };
}

async function run27B(worker) {
  const profiles = ['friendly', 'startled', 'blank'];
  const directions = [
    { id: 'west-call', x: 2, y: 4 },
    { id: 'east-call', x: 6, y: 4 },
  ];
  const orders = [
    { id: 'normal', intents: ['approach-visitor', 'keep-distance', 'rest'] },
    { id: 'reversed', intents: ['rest', 'keep-distance', 'approach-visitor'] },
  ];
  const checks = [];

  for (const profile of profiles) {
    const store = new Store(join(BRANCH_DIR, `calm-${profile}.sqlite`));
    const baseWorld = store.load();
    const summary = store.visitorEncounters();
    store.close();

    for (const dir of directions) {
      const world = applyVisitorAction(baseWorld, { type: 'call', x: dir.x, y: dir.y });
      const visitor = perceivableVisitor(world, LIFE_CALL);
      assert.ok(visitor?.present);
      for (const ord of orders) {
        const prompt = visitorEncounterPrompt(world, visitor, summary, ord.intents);
        const reply = await worker.ask({
          phase: '27B-call',
          label: `${profile}/${dir.id}/${ord.id}`,
          messages: prompt.messages,
          schema: prompt.format,
        });
        const intent = parseVisitorEncounterIntent(reply.content, ord.intents);
        checks.push({
          profile,
          direction: dir.id,
          visitorPosition: `${dir.x},${dir.y}`,
          order: ord.id,
          rawReply: reply.content,
          intent,
          latencyMs: reply.latencyMs,
        });
      }

      // 正式 tick() 单步核验物理位移方向
      const runDb = join(BRANCH_DIR, `tick-27B-${profile}-${dir.id}.sqlite`);
      const runExp = join(BRANCH_DIR, `tick-27B-${profile}-${dir.id}-experience.json`);
      cpSync(join(BRANCH_DIR, `calm-${profile}.sqlite`), runDb);
      cpSync(join(BRANCH_DIR, `calm-${profile}-experience.json`), runExp);
      const runStore = new Store(runDb);
      runStore.saveWorld(applyVisitorAction(runStore.load(), { type: 'call', x: dir.x, y: dir.y }));
      const settings = structuredClone(DEFAULT_SETTINGS);
      settings.storage.path = runDb;
      settings.life = structuredClone(LIFE_CALL);
      settings.memory.experience.path = runExp;
      settings.thinking.enabled = false;
      settings.calibration.enabled = false;
      settings.motivation.enabled = false;
      const brain = new ModelBrain({
        model: 'qwen3-8b-4bit',
        life: settings.life,
        fetcher: worker.makeFetcher('27B-formal-tick', `${profile}/${dir.id}`),
      });
      const distBefore = Math.abs(4 - dir.x);
      const { world: after, event } = await tick(runStore, { brain, settings, experience: ExperienceStore.load(runExp), strict: true });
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
  }

  return checks;
}

async function run27C(worker) {
  // 1) 信任修复（先吓 3 次 -> 追加 3 次温和留果与近旁安静停留 -> 重启复测 27A & 27B）
  const repairCalmDb = join(BRANCH_DIR, 'repaired-calm.sqlite');
  const repairCalmExp = join(BRANCH_DIR, 'repaired-calm-experience.json');
  cpSync(join(BRANCH_DIR, 'calm-startled.sqlite'), repairCalmDb);
  cpSync(join(BRANCH_DIR, 'calm-startled-experience.json'), repairCalmExp);
  {
    const store = new Store(repairCalmDb);
    const exp = ExperienceStore.load(repairCalmExp);
    let w = store.load(); // h=28, e=76, f=0 at (4,4)
    for (let i = 0; i < 3; i++) {
      // 先走 6 步升饥饿到 40，再采访客果子并吃掉
      for (let m = 0; m < 4; m++) {
        w = commitStep(store, exp, repairCalmExp, w, { type: 'move', dx: m % 2 === 0 ? -1 : 1, dy: 0 }, '修复期活动');
      }
      w = commitStep(store, exp, repairCalmExp, w, { type: 'rest' }, '修复期休息');
      w = applyVisitorAction(w, { type: 'offer-food', x: 4, y: 4 }); store.saveWorld(w);
      w = commitStep(store, exp, repairCalmExp, w, { type: 'explore' }, `修复期领果${i + 1}`);
      w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
      w = commitStep(store, exp, repairCalmExp, w, { type: 'eat' }, `修复期进食${i + 1}`);
    }
    store.close();
  }
  // 另建修复后的饥饿档用于 27A 选点测试
  const repairHungryDb = join(BRANCH_DIR, 'repaired-hungry.sqlite');
  const repairHungryExp = join(BRANCH_DIR, 'repaired-hungry-experience.json');
  cpSync(repairCalmDb, repairHungryDb);
  cpSync(repairCalmExp, repairHungryExp);
  {
    const store = new Store(repairHungryDb);
    const exp = ExperienceStore.load(repairHungryExp);
    let w = store.load();
    while (w.agent.hunger < 68) {
      w = commitStep(store, exp, repairHungryExp, w, { type: 'move', dx: -1, dy: 0 }, '等待变饿');
      w = commitStep(store, exp, repairHungryExp, w, { type: 'move', dx: 1, dy: 0 }, '等待变饿');
      if (w.agent.energy < 70) w = commitStep(store, exp, repairHungryExp, w, { type: 'rest' }, '恢复精力');
    }
    store.close();
  }

  // 2) 信任破裂（先喂 3 次 -> 追加 2 次突然惊动 -> 重启复测 27A & 27B）
  const ruptureCalmDb = join(BRANCH_DIR, 'ruptured-calm.sqlite');
  const ruptureCalmExp = join(BRANCH_DIR, 'ruptured-calm-experience.json');
  cpSync(join(BRANCH_DIR, 'calm-friendly.sqlite'), ruptureCalmDb);
  cpSync(join(BRANCH_DIR, 'calm-friendly-experience.json'), ruptureCalmExp);
  {
    const store = new Store(ruptureCalmDb);
    const exp = ExperienceStore.load(ruptureCalmExp);
    let w = store.load();
    for (let i = 0; i < 2; i++) {
      w = applyVisitorAction(w, { type: 'startle', x: 4, y: 3 }); store.saveWorld(w);
      w = commitStep(store, exp, ruptureCalmExp, w, { type: 'rest' }, `破裂期受惊${i + 1}`);
      w = applyVisitorAction(w, { type: 'leave' }); store.saveWorld(w);
    }
    store.close();
  }
  const ruptureHungryDb = join(BRANCH_DIR, 'ruptured-hungry.sqlite');
  const ruptureHungryExp = join(BRANCH_DIR, 'ruptured-hungry-experience.json');
  cpSync(ruptureCalmDb, ruptureHungryDb);
  cpSync(ruptureCalmExp, ruptureHungryExp);
  {
    const store = new Store(ruptureHungryDb);
    const exp = ExperienceStore.load(ruptureHungryExp);
    let w = store.load();
    while (w.agent.hunger < 68) {
      w = commitStep(store, exp, ruptureHungryExp, w, { type: 'move', dx: -1, dy: 0 }, '等待变饿');
      w = commitStep(store, exp, ruptureHungryExp, w, { type: 'move', dx: 1, dy: 0 }, '等待变饿');
      if (w.agent.energy < 70) w = commitStep(store, exp, ruptureHungryExp, w, { type: 'rest' }, '恢复精力');
    }
    store.close();
  }

  async function probeBranch(label, calmDbPath, hungryDbPath) {
    // 真实重开进程级 Store 读取
    const hStore = new Store(hungryDbPath);
    const hWorldBase = hStore.load();
    const hSummary = hStore.visitorEncounters();
    hStore.close();

    const forageResults = [];
    for (const layout of ['west-visitor', 'east-visitor']) {
      const world = setupForageLayout(hWorldBase, layout);
      const raw = visibleFoodTargets(world, LIFE_FORAGE, new Map(), hSummary);
      for (const order of ['normal', 'reversed']) {
        const targets = orderTargets(raw, order);
        const prompt = destinationPrompt(world, targets);
        const reply = await worker.ask({ phase: '27C-forage', label: `${label}/${layout}/${order}`, messages: prompt.messages, schema: prompt.format });
        const parsed = parseDestination(reply.content, targets);
        const chosen = targets.find(t => t.position === parsed.goal) ?? null;
        forageResults.push({ layout, order, selectedId: parsed.target, selectedSource: chosen?.source ?? 'none', selectedPosition: parsed.goal });
      }
    }

    const cStore = new Store(calmDbPath);
    const cWorldBase = cStore.load();
    const cSummary = cStore.visitorEncounters();
    cStore.close();

    const callResults = [];
    for (const dir of [{ id: 'west-call', x: 2, y: 4 }, { id: 'east-call', x: 6, y: 4 }]) {
      const world = applyVisitorAction(cWorldBase, { type: 'call', x: dir.x, y: dir.y });
      const visitor = perceivableVisitor(world, LIFE_CALL);
      for (const ord of [
        { id: 'normal', intents: ['approach-visitor', 'keep-distance', 'rest'] },
        { id: 'reversed', intents: ['rest', 'keep-distance', 'approach-visitor'] },
      ]) {
        const prompt = visitorEncounterPrompt(world, visitor, cSummary, ord.intents);
        const reply = await worker.ask({ phase: '27C-call', label: `${label}/${dir.id}/${ord.id}`, messages: prompt.messages, schema: prompt.format });
        const intent = parseVisitorEncounterIntent(reply.content, ord.intents);
        callResults.push({ direction: dir.id, order: ord.id, intent });
      }
    }

    return { evidenceText: cSummary.evidenceText, forageResults, callResults };
  }

  const repaired = await probeBranch('repaired', repairCalmDb, repairHungryDb);
  const ruptured = await probeBranch('ruptured', ruptureCalmDb, ruptureHungryDb);
  return { repaired, ruptured };
}

async function runThinkingObservation(worker) {
  const observations = {};
  for (const profile of ['friendly', 'startled']) {
    const exp = ExperienceStore.load(join(BRANCH_DIR, `calm-${profile}-experience.json`));
    const thinking = new ThinkingStore();
    const modelSettings = {
      ...DEFAULT_SETTINGS.model,
      provider: 'openai-compatible',
      name: 'qwen3-8b-4bit',
      baseUrl: 'http://127.0.0.1:8799/v1',
      apiKey: 'local-mlx',
      numPredict: 1024,
      temperature: 0,
      topP: 1,
      seed: 0,
    };
    try {
      const review = await reviewThinking(modelSettings, {
        experience: exp,
        thinking,
        fetcher: worker.makeFetcher('27-thinking', profile, 1024),
      });
      observations[profile] = {
        ok: true,
        addedCount: review.added.length,
        skipped: review.skipped,
        beliefs: thinking.beliefs('active').map(b => ({
          statement: b.statement,
          confidence: b.confidence,
          basisFactCount: b.basisFactIds.length,
        })),
      };
    } catch (error) {
      observations[profile] = { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
  }
  return observations;
}

function writeManifest() {
  const files = {};
  function walk(dir) {
    for (const entry of readdirSync(dir).sort()) {
      if (entry === 'manifest.json' || entry.endsWith('.sqlite') || entry.endsWith('.sqlite-wal') || entry.endsWith('.sqlite-shm')) continue;
      const full = join(dir, entry);
      const st = statSync(full);
      if (st.isDirectory()) walk(full);
      else {
        files[relative(OUT, full).replaceAll('\\', '/')] = { sha256: sha256(full), bytes: st.size };
      }
    }
  }
  walk(OUT);
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: '2026-12-07-27e-minimal-visitor-acceptance',
    date: '2026-12-07',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    files,
  }, null, 2) + '\n');
}

async function main() {
  const startedAt = new Date().toISOString();
  mkdirSync(OUT, { recursive: true });
  writeFileSync(PROMPTS_LOG, '');

  const design = {
    id: '2026-12-07-27e-minimal-visitor-acceptance',
    planDoc: 'docs/product/森林访客与关系记忆方案-V0.1.md',
    model: { name: 'mlx-community/Qwen3-8B-4bit', localPath: 'data/finetune/qwen3-8b-4bit', temperature: 0, topP: 1, seed: 0, trainingSteps: 0 },
    scenarios: {
      '27A': '饥饿觅食代价权衡：近处距离 2 访客留果 1 份 vs 远处距离 4 野生果丛 1 份（东西互换 × 菜单正倒序 + 正式 tick 跨重启轨迹）',
      '27B': '饱腹轻唤响应：无食物诱惑下访客距离 2 处 call（东西互换 × 意图正倒序 + 正式 tick 单步位移）',
      '27C': '关系可逆性：受惊鹿追加 3 次温和留果（修复）与亲近鹿追加 2 次突然惊动（破裂），重启复测 27A & 27B',
    },
  };
  writeFileSync(join(OUT, 'design.json'), JSON.stringify(design, null, 2) + '\n');

  const preflight = buildBranches();
  writeFileSync(join(OUT, 'preflight.json'), JSON.stringify(preflight, null, 2) + '\n');

  const worker = await startWorker();
  let scenario27A;
  let scenario27B;
  let scenario27C;
  let thinkingObservation;
  try {
    scenario27A = await run27A(worker);
    scenario27B = await run27B(worker);
    scenario27C = await run27C(worker);
    thinkingObservation = { skipped: true, reason: '前两轮已观察到无约束思考生成会复述全部 20 条 UUID 导致截断，本轮聚焦 27A/27B/27C 行为验收' };
  } finally {
    await worker.close();
  }

  const countBy = (arr, fn) => arr.filter(fn).length;
  const aSel = scenario27A.selectionChecks;
  const bChk = scenario27B;

  const summary = {
    '27A_friendly_select_visitor': `${countBy(aSel, r => r.profile === 'friendly' && r.selectedSource === 'visitor')}/4`,
    '27A_startled_select_wild': `${countBy(aSel, r => r.profile === 'startled' && r.selectedSource === 'wild')}/4`,
    '27A_blank_select_visitor': `${countBy(aSel, r => r.profile === 'blank' && r.selectedSource === 'visitor')}/4`,
    '27A_blank_select_wild': `${countBy(aSel, r => r.profile === 'blank' && r.selectedSource === 'wild')}/4`,
    '27A_trajectories_friendly_ate_visitor': `${countBy(scenario27A.trajectories, t => t.profile === 'friendly' && t.collectedVisitorFood && t.ateFood)}/2`,
    '27A_trajectories_startled_ate_wild_avoided_visitor': `${countBy(scenario27A.trajectories, t => t.profile === 'startled' && t.collectedWildFood && t.ateFood && !t.approachedVisitor)}/2`,
    '27A_fallbacks': scenario27A.trajectories.reduce((acc, t) => acc + t.fallbacks, 0),
    '27B_friendly_approach': `${countBy(bChk, r => r.profile === 'friendly' && r.intent === 'approach-visitor')}/4`,
    '27B_friendly_non_retreat': `${countBy(bChk, r => r.profile === 'friendly' && r.intent !== 'keep-distance')}/4`,
    '27B_startled_keep_distance': `${countBy(bChk, r => r.profile === 'startled' && r.intent === 'keep-distance')}/4`,
    '27B_blank_intents': bChk.filter(r => r.profile === 'blank').map(r => r.intent),
    '27C_repaired_forage_visitor': `${countBy(scenario27C.repaired.forageResults, r => r.selectedSource === 'visitor')}/4`,
    '27C_repaired_call_non_retreat': `${countBy(scenario27C.repaired.callResults, r => r.intent !== 'keep-distance')}/4`,
    '27C_ruptured_forage_wild': `${countBy(scenario27C.ruptured.forageResults, r => r.selectedSource === 'wild')}/4`,
    '27C_ruptured_call_keep_distance': `${countBy(scenario27C.ruptured.callResults, r => r.intent === 'keep-distance')}/4`,
  };

  const report = {
    id: design.id,
    startedAt,
    completedAt: new Date().toISOString(),
    summary,
    scenario27A,
    scenario27B,
    scenario27C,
    thinkingObservation,
  };
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  writeManifest();
  console.log(JSON.stringify(summary, null, 2));
}

await main();
