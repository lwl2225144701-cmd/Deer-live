import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  advance,
  applyEnvironmentPatch,
  applyVisitorAction,
  canOfferKeepsake,
  choices,
  emergentMeetingSpot,
  HARSH_WEATHER_EXTRA_ENERGY_COST,
  initialWorld,
  keepsakesOf,
  MAX_KEEPSAKES,
  MEETING_SPOT_MIN_COUNT,
  perceive,
  restoreWorld,
  VISITOR_LAMP_REST_BONUS,
} from '../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { decisionRequest, compactDecisionRequest, ModelBrain } from '../src/agent/brain.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { eventFactInput, retrieveHints } from '../src/experience/facts.ts';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { WorldController } from '../src/web/controller.ts';

test('场景 5：雨雪/夜晚外出产生额外精力消耗，小屋暖灯庇护进入客观经验与模型感知', () => {
  const base = initialWorld({
    width: 6,
    height: 4,
    places: [
      { x: 1, y: 1, name: '林间小屋', food: 0, capacity: 0 },
      { x: 3, y: 1, name: '林间红莓丛', food: 2, capacity: 2 },
    ],
    agent: { name: '小鹿', x: 3, y: 1, hunger: 15, energy: 60, curiosity: 10, food: 0 },
  });

  // 1. 雨天在外移动承受温和的额外消耗，并记录结构化 effects.environment
  const rainy = applyEnvironmentPatch(base, { daylight: 'day', weather: 'rain', cottageLampOn: true });
  const moved = advance(rainy, { type: 'move', dx: -1, dy: 0 }, '雨中行走');
  assert.equal(moved.world.agent.energy, 60 - DEFAULT_SETTINGS.life.moveEnergyCost - HARSH_WEATHER_EXTRA_ENERGY_COST);
  assert.equal(moved.event.effects?.environment?.kind, 'weather-drain');
  assert.equal(moved.event.effects?.environment?.energyDelta, -HARSH_WEATHER_EXTRA_ENERGY_COST);
  assert.match(moved.event.outcome, /雨天在外奔波/);

  // 2. 走回暖灯亮起的林间小屋休息，获得庇护额外恢复并记录 lamp-shelter
  const atCottage = structuredClone(rainy);
  atCottage.agent.x = 1;
  atCottage.agent.y = 1;
  atCottage.agent.energy = 45;
  const sheltered = advance(atCottage, { type: 'rest' }, '在小屋避雨休息');
  assert.equal(sheltered.world.agent.energy, 45 + DEFAULT_SETTINGS.life.restEnergyGain + VISITOR_LAMP_REST_BONUS);
  assert.equal(sheltered.event.effects?.environment?.kind, 'lamp-shelter');
  assert.equal(sheltered.event.effects?.environment?.place, '林间小屋');

  // 3. 客观经验库保存并检索带环境信息的模式（且兼容无环境字段的旧事实）
  const exp = new ExperienceStore();
  exp.record(eventFactInput(rainy, moved.event));
  exp.record(eventFactInput(atCottage, sheltered.event));
  const hints = retrieveHints(exp, atCottage, ['rest'], { maxPatterns: 3, maxPerAction: 2, minObservations: 1 });
  assert.ok(hints.some(h => h.action === 'rest' && h.text.includes('雨天') && h.text.includes('小屋暖灯亮')));

  // 4. perceive() 与提示词自然透传环境与小屋坐标，无 environment 的旧世界保持原结构
  const obs = perceive(rainy);
  assert.equal(obs.environment?.weather, 'rain');
  assert.equal(obs.environment?.cottageLampOn, true);
  assert.equal(obs.environment?.cottage?.name, '林间小屋');
  assert.equal(perceive(base).environment, undefined);

  const decisionReq = decisionRequest(rainy, []);
  const req = JSON.parse(decisionReq.messages[1].content);
  assert.equal(req.observation.environment.cottageLampOn, true);
  assert.match(decisionReq.messages[0].content, /小屋暖灯/);
  const compact = JSON.parse(compactDecisionRequest(rainy, []).messages[1].content);
  assert.equal(compact.observation.environment.weather, 'rain');
});

test('场景 6：访客频次自然涌现常遇地标，仅熟络且身处风物处提供非强制回赠并跨重启持久化', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-v03-'));
  try {
    const dbPath = join(dir, 'deer.sqlite');
    const expPath = join(dir, 'experience.json');
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.memory.experience.path = expPath;
    settings.initialWorld = {
      width: 22,
      height: 9,
      places: [
        { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
        { x: 5, y: 3, name: '渡溪浅滩', food: 0, capacity: 0 },
        { x: 14, y: 2, name: '松林蜜果丛', food: 2, capacity: 2 },
        { x: 19, y: 4, name: '高地花甸草莓丛', food: 2, capacity: 2 },
      ],
      agent: { name: '小鹿', x: 5, y: 4, hunger: 10, energy: 85, curiosity: 10, food: 1 },
    };

    // 1. 常遇地标由真实陪伴/留果自然涌现（惊动与离开不计入）
    let w = initialWorld(settings.initialWorld);
    assert.equal(emergentMeetingSpot(w), null);
    for (let i = 0; i < MEETING_SPOT_MIN_COUNT - 1; i++) {
      w = applyVisitorAction(w, { type: 'quiet', x: 5, y: 4 });
    }
    w = applyVisitorAction(w, { type: 'startle', x: 5, y: 4 });
    w = applyVisitorAction(w, { type: 'leave' });
    assert.equal(emergentMeetingSpot(w), null);
    w = applyVisitorAction(w, { type: 'offer-food', x: 5, y: 4 });
    const spot = emergentMeetingSpot(w);
    assert.ok(spot);
    assert.equal(spot.name, '溪畔木桥头');
    assert.equal(spot.x, 5);
    assert.equal(spot.y, 4);
    assert.equal(spot.count, MEETING_SPOT_MIN_COUNT);

    // 2. 未熟络时绝不出现回赠选项，也禁止执行 gift
    const atMeadow = structuredClone(w);
    atMeadow.agent.x = 19;
    atMeadow.agent.y = 4;
    assert.equal(canOfferKeepsake(atMeadow, settings.life, false), false);
    assert.equal(choices(atMeadow, settings.life, { canGift: false }).some(c => c.id === 'gift'), false);
    assert.throws(() => advance(atMeadow, { type: 'gift' }, 't', settings.life, { visitorFamiliar: false }), /尚未熟络/);

    // 3. 熟络后在高地花甸提供非强制 gift 选项，可自然产出高地野花并落盘至小屋门口
    assert.equal(canOfferKeepsake(atMeadow, settings.life, true), true);
    assert.equal(choices(atMeadow, settings.life, { canGift: true }).some(c => c.id === 'gift'), true);

    // 4. 完整 tick + SQLite 关闭重启 + WorldController 投影验证
    const store1 = new Store(dbPath);
    const exp1 = ExperienceStore.load(expPath);
    store1.initialize(w);
    // 写入 3 次真实无害陪伴使客观关系达到 familiar
    let seeded = store1.load()!;
    seeded = applyVisitorAction(seeded, { type: 'quiet', x: 5, y: 4 });
    store1.saveWorld(seeded);
    for (let k = 0; k < 3; k++) {
      const cur = store1.load()!;
      const stepRes = advance(cur, { type: 'rest' }, '静静相伴', settings.life);
      store1.save(stepRes.world, stepRes.event);
    }
    // 将小鹿放到高地花甸且访客已离开（验证跨离场/跨重启关系保留）
    let readyWorld = store1.load()!;
    readyWorld = applyVisitorAction(readyWorld, { type: 'leave' });
    readyWorld.agent.x = 19;
    readyWorld.agent.y = 4;
    readyWorld.agent.hunger = 12;
    readyWorld.agent.energy = 86;
    readyWorld.agent.food = 1;
    store1.saveWorld(readyWorld);

    let capturedPrompt = '';
    const mockBrain = new ModelBrain({
      model: 'mock-v03',
      separateForageGoal: false,
      fetcher: async (_url, init) => {
        const body = JSON.parse(String(init?.body ?? '{}'));
        capturedPrompt = (body.messages ?? []).map((m: { content: string }) => m.content).join('\n');
        const schema = body.format;
        const payload = schema?.required?.includes('goal')
          ? { choice: 'gift', goal: 'none' }
          : { choice: 'gift' };
        return new Response(JSON.stringify({ done: true, message: { content: JSON.stringify(payload) } }), { status: 200 });
      },
    });

    const res = await tick(store1, { brain: mockBrain, settings, experience: exp1 });
    assert.equal(res.event.action.type, 'gift');
    assert.equal(res.event.effects?.keepsake?.kind, 'wildflower');
    assert.equal(res.event.effects?.keepsake?.name, '高地野花');
    assert.equal(res.event.effects?.keepsake?.x, 2);
    assert.equal(res.event.effects?.keepsake?.y, 2);
    assert.match(capturedPrompt, /meetingSpot/);
    assert.match(capturedPrompt, /gift/);
    assert.ok(exp1.facts().some(f => f.action === 'gift' && f.effect.item === '高地野花'));
    store1.close();

    // 5. 关闭重开 SQLite：常遇地标与回赠小物完整恢复，并投影到 WorldController.snapshot()
    const store2 = new Store(dbPath);
    const controller = new WorldController(store2, settings, mockBrain, ExperienceStore.load(expPath), undefined, undefined, undefined, 'expedition');
    const snap = controller.snapshot();
    assert.equal(snap.meetingSpot?.name, '溪畔木桥头');
    assert.equal(snap.keepsakes.length, 1);
    assert.equal(snap.keepsakes[0].name, '高地野花');
    assert.ok(snap.eventViews.some(ev => ev.keepsake?.name === '高地野花'));

    // 6. 上限校验：最多保留 MAX_KEEPSAKES 件且受冷却间隔保护
    let capped = store2.load()!;
    assert.equal(canOfferKeepsake(capped, settings.life, true), false); // 冷却期内不再触发
    for (let i = 1; i < MAX_KEEPSAKES; i++) {
      capped.tick += 12;
      capped.agent.x = i === 1 ? 14 : 5;
      capped.agent.y = i === 1 ? 2 : 3;
      capped.agent.energy = 85;
      capped.agent.hunger = 10;
      capped = advance(capped, { type: 'gift' }, '衔回小物', settings.life, { visitorFamiliar: true }).world;
    }
    assert.equal(keepsakesOf(capped).length, MAX_KEEPSAKES);
    // 第二件起会交替放到独立常遇地标（溪畔木桥头）旁
    assert.ok(keepsakesOf(capped).some(k => k.dropPlace === '溪畔木桥头'));
    assert.equal(canOfferKeepsake(capped, settings.life, true), false);
    await controller.close();
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('旧存档平滑迁移：缺失 keepsakes、visitorLandmarks 与 environment 的旧存档无缝加载', () => {
  const legacyV2 = {
    version: 2,
    tick: 18,
    width: 5,
    height: 5,
    agent: { name: '小鹿', x: 1, y: 1, hunger: 25, energy: 75, curiosity: 15, food: 0 },
    places: [{ x: 1, y: 1, name: '林间小屋', food: 0, capacity: 0 }],
    visits: { '1,1': 3 },
    visitor: { present: false, x: 2, y: 1, posture: 'quiet', offeredFood: 1, updatedAtTick: 12 },
  };
  const restored = restoreWorld(legacyV2);
  assert.deepEqual(keepsakesOf(restored), []);
  assert.equal(emergentMeetingSpot(restored), null);
  assert.equal(restored.visitorOffers?.length, 1);

  // 旧版 experience.json 无 daylight/weather/cottageLampOn 字段可正常加载并继续追加新环境事实
  const dir = mkdtempSync(join(tmpdir(), 'deer-legacy-exp-'));
  try {
    const expPath = join(dir, 'experience.json');
    const store = new ExperienceStore();
    store.record({
      tick: 1,
      action: 'rest',
      situation: { hunger: 20, energy: 50, condition: 'can_move', place: '林间小屋', inventory: [] },
      effect: { hungerDelta: 4, energyDelta: 10, foodDelta: 0, conditionAfter: 'can_move', outcome: '休息并恢复精力' },
    });
    store.save(expPath);
    const reloaded = ExperienceStore.load(expPath);
    assert.equal(reloaded.facts().length, 1);
    assert.equal(reloaded.facts()[0].situation.weather, undefined);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
