import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { createLifeSession } from '../src/app/session.ts';
import { eventHazardDamage } from '../src/calibration/hazard.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/config/settings.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { advance, applyVisitorAction, initialWorld, MAX_VISITOR_OFFER_SPOTS, perceivableVisitor, perceive, restoreWorld, visibleVisitorOffers, visitorFoodAt } from '../src/world/world.ts';
import { isVisitorUnfamiliar, NO_VISITOR_EVIDENCE, observedVisitorCare, summarizeVisitorEncounters } from '../src/experience/visitor.ts';
import { ModelBrain } from '../src/agent/brain.ts';
import { destinationPrompt, parseVisitorEncounterIntent, resolveVisitorEncounterChoice, visibleFoodTargets, visitorEncounterPrompt } from '../src/agent/navigation.ts';

const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };

function makeSettings(dir: string): Settings {
  const settings = structuredClone(DEFAULT_SETTINGS) as Settings;
  settings.storage.path = join(dir, 'deer.sqlite');
  settings.life.visionRadius = 3;
  settings.memory.experience = { ...settings.memory.experience, path: join(dir, 'experience.json') };
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  return settings;
}

test('旧存档无 visitor 字段正常恢复，且 perceive 输出结构不变', () => {
  const world = initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 50, energy: 80, curiosity: 30, food: 0, health: 100 },
    places: [{ x: 1, y: 4, name: '浆果丛', food: 2, capacity: 2 }],
  });
  const restored = restoreWorld(JSON.parse(JSON.stringify(world)));
  assert.equal(restored.visitor, undefined);
  const perceived = perceive(restored, LIFE);
  assert.equal('visitor' in perceived, false);
});

test('访客放下果子、轻唤、惊动与离开的物理规则与地形危害严格解耦', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-visitor-rules-'));
  const store = new Store(join(dir, 'world.sqlite'));
  try {
    let world = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 70, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 7, y: 4, name: '果丛', food: 2, capacity: 2 }],
    }));

    // 1. 远距离轻唤（距离 5 > visionRadius 3）仍可听见，离开后不再感知
    world = applyVisitorAction(world, { type: 'call', x: 4, y: 0 });
    assert.equal(perceivableVisitor(world, { ...LIFE, visionRadius: 2 })?.posture, 'call');
    world = applyVisitorAction(world, { type: 'leave' });
    assert.equal(perceivableVisitor(world, { ...LIFE, visionRadius: 2 }), null);

    // 2. 访客在 (4,4) 放下果子，小鹿采集获得食物且无伤害
    world = applyVisitorAction(world, { type: 'offer-food', x: 4, y: 4 });
    store.saveWorld(world);
    const step1 = advance(world, { type: 'explore' }, '采集访客留粮', LIFE);
    store.save(step1.world, step1.event);
    world = step1.world;
    assert.equal(world.agent.food, 1);
    assert.equal(world.visitor?.offeredFood, 0);
    assert.match(step1.event.outcome, /采集到访客留下的食物/);

    // 3. 访客在近旁急促惊动，单次扣除 8 点精力并回落为 quiet，且不记入地形危害
    world = applyVisitorAction(world, { type: 'startle', x: 4, y: 3 });
    store.saveWorld(world);
    const energyBefore = world.agent.energy;
    const step2 = advance(world, { type: 'eat' }, '进食时受惊', LIFE);
    store.save(step2.world, step2.event);
    world = step2.world;
    assert.equal(world.agent.energy, energyBefore - 8);
    assert.equal(world.visitor?.posture, 'quiet');
    assert.match(step2.event.outcome, /受访客惊动消耗身体：精力-8/);

    // 紧接着下一步访客未再次惊动，应记录近旁安静停留而非重复扣血
    const step3 = advance(world, { type: 'rest' }, '近旁休息', LIFE);
    store.save(step3.world, step3.event);
    assert.match(step3.event.outcome, /访客在近旁安静停留，未受伤害/);

    // 地形危害表必须为空（未把草地标成毒地）
    assert.equal(store.knownHazardObservations().size, 0);

    // 重启 Store 后客观遭遇记录完整恢复
    store.close();
    const reopened = new Store(join(dir, 'world.sqlite'));
    const summary = reopened.visitorEncounters();
    assert.equal(summary.encounters, 3);
    assert.equal(summary.foodReceived, 1);
    assert.equal(summary.startledCount, 1);
    assert.equal(summary.totalEnergyLoss, 8);
    assert.equal(summary.quietCount, 1);
    assert.match(summary.evidenceText, /tick 1 采到访客留下的食物.*tick 2 受访客惊动（精力-8）.*tick 3 靠近访客停留/);
    // 对照屏蔽预热期
    const masked = reopened.visitorEncounters({ maskThroughTick: 2 });
    assert.equal(masked.encounters, 1);
    assert.equal(masked.quietCount, 1);
    reopened.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('饥饿觅食与非饥饿相遇提示均携带 visitorEvidence，正式 tick 闭环可执行', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-visitor-loop-'));
  const settings = makeSettings(dir);
  const store = new Store(settings.storage.path);
  try {
    let world = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 65, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 8, y: 4, name: '远处果丛', food: 2, capacity: 2 }],
    }));
    world = applyVisitorAction(world, { type: 'offer-food', x: 3, y: 4 });
    store.saveWorld(world);

    const summary = summarizeVisitorEncounters([]);
    assert.equal(summary.evidenceText, NO_VISITOR_EVIDENCE);
    const targets = visibleFoodTargets(world, { ...LIFE, visionRadius: 4 }, new Map(), summary);
    assert.equal(targets.length, 2);
    assert.equal(targets[0].source, 'visitor');
    assert.equal(targets[0].distance, 1);
    assert.equal(targets[0].visitorEvidence, NO_VISITOR_EVIDENCE);
    const dest = JSON.parse(destinationPrompt(world, targets).messages[0].content);
    assert.match(dest.task, /injuryEvidence/);
    assert.equal(dest.candidates[0].injuryEvidence, '无已知受伤记录');
    assert.equal(dest.candidates[0].distance, 1);

    // 正式 tick：模型选访客果子 A -> 移动到 (3,4) -> 下一步采集访客果子
    const brain = new ModelBrain({
      model: 'qwen3:8b',
      life: { ...settings.life, visionRadius: 4 },
      fetcher: async (_url, options) => {
        const payload = JSON.parse(JSON.parse(options!.body as string).messages[0].content);
        const reply = payload.candidates ? { target: 'A' }
          : payload.visitor ? { intent: 'keep-distance' }
            : { choice: payload.phase?.name === 'carrying-food' ? 'eat' : 'explore' };
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify(reply) } }));
      },
    });
    settings.life.visionRadius = 4;
    const experience = new ExperienceStore();
    await tick(store, { brain, settings, experience, strict: true }); // move to (3,4)
    assert.deepEqual({ x: store.load()!.agent.x, y: store.load()!.agent.y }, { x: 3, y: 4 });
    const collect = await tick(store, { brain, settings, experience, strict: true }); // explore visitor food at (3,4)
    assert.match(collect.event.outcome, /采集到访客留下的食物/);
    assert.equal(store.load()!.agent.food, 1);
    await tick(store, { brain, settings, experience, strict: true }); // eat carried food -> hunger drops below 60
    assert.ok(store.load()!.agent.hunger < settings.life.hungryAt);

    // 饱腹时访客轻唤 -> 触发 visitorEncounterPrompt -> keep-distance 拉开距离
    const fedWorld = applyVisitorAction(store.load()!, { type: 'call', x: 2, y: 4 });
    store.saveWorld(fedWorld);
    const visitor = perceivableVisitor(fedWorld, settings.life)!;
    const encPrompt = JSON.parse(visitorEncounterPrompt(fedWorld, visitor, store.visitorEncounters()).messages[0].content);
    assert.match(encPrompt.visitor.visitorEvidence, /获得访客留下的食物 1 次/);
    assert.equal(parseVisitorEncounterIntent('{"intent":"keep-distance"}'), 'keep-distance');
    assert.equal(resolveVisitorEncounterChoice(fedWorld, settings.life, new Map(), visitor, 'keep-distance'), 'east');

    const away = await tick(store, { brain, settings, experience, strict: true });
    assert.deepEqual({ x: away.world.agent.x, y: away.world.agent.y }, { x: 4, y: 4 });
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V0.2 多点留果兼容旧存档迁移、访客移动/离开保留且受上限约束', () => {
  const legacy: any = initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 75, energy: 80, curiosity: 30, food: 0, health: 100 },
    places: [{ x: 3, y: 4, name: '浅滩果丛', food: 1, capacity: 2 }],
  });
  legacy.visitor = { present: true, x: 2, y: 4, posture: 'offer-food', offeredFood: 2, updatedAtTick: 3 };
  const migrated = restoreWorld(JSON.parse(JSON.stringify(legacy)));
  assert.equal(migrated.visitorOffers?.length, 1);
  assert.deepEqual(migrated.visitorOffers?.[0], { x: 2, y: 4, food: 2, placedAtTick: 3 });

  // 在多处放果子，移动和离开后均保留，超过 6 处自动淘汰最早一处
  let world = initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 80, energy: 80, curiosity: 30, food: 0, health: 100 },
    places: [{ x: 3, y: 4, name: '浅滩果丛', food: 1, capacity: 2 }],
  });
  const coords: [number, number][] = [[3, 4], [5, 4], [4, 3], [4, 5], [2, 4], [6, 4]];
  for (let i = 0; i < coords.length; i++) {
    world.tick = i;
    world = applyVisitorAction(world, { type: 'offer-food', x: coords[i][0], y: coords[i][1] });
  }
  assert.equal(world.visitorOffers?.length, MAX_VISITOR_OFFER_SPOTS);
  // 同一格再放一颗叠加到 2 份
  world = applyVisitorAction(world, { type: 'offer-food', x: 5, y: 4 });
  assert.equal(visitorFoodAt(world, 5, 4), 2);
  // 访客走到别处或离开，已放果子不清空
  world = applyVisitorAction(world, { type: 'quiet', x: 1, y: 1 });
  world = applyVisitorAction(world, { type: 'leave' });
  assert.equal(world.visitor?.present, false);
  assert.equal(world.visitorOffers?.length, MAX_VISITOR_OFFER_SPOTS);
  assert.equal(visitorFoodAt(world, 5, 4), 2);

  // 第 7 处留果淘汰最早放置的 (3,4)
  world.tick = 10;
  world = applyVisitorAction(world, { type: 'offer-food', x: 1, y: 4 });
  assert.equal(world.visitorOffers?.length, MAX_VISITOR_OFFER_SPOTS);
  assert.equal(visitorFoodAt(world, 3, 4), 0);
  assert.equal(visitorFoodAt(world, 1, 4), 1);

  // 合并同格野生食物与访客留果时位置唯一（不产生重复 JSON Schema enum）
  world = applyVisitorAction(world, { type: 'offer-food', x: 3, y: 4 });
  const visible = visibleVisitorOffers(world, { ...LIFE, visionRadius: 3 });
  assert.ok(visible.length >= 4);
  const targets = visibleFoodTargets(world, { ...LIFE, visionRadius: 3 }, new Map(), summarizeVisitorEncounters([]));
  assert.equal(new Set(targets.map(t => t.position)).size, targets.length);
  const merged = targets.find(t => t.position === '3,4');
  assert.equal(merged?.source, 'visitor');
  assert.equal(merged?.food, 2);
});

test('V0.2 陌生期贴近自然触发受惊，保持 2-3 格静候建立熟悉后允许近身陪伴', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-visitor-proximity-'));
  const settings = makeSettings(dir);
  const store = new Store(settings.storage.path);
  try {
    let world = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 4, y: 4, hunger: 30, energy: 80, curiosity: 20, food: 0, health: 100 },
      places: [],
    }));
    const restBrain = { decide: async () => ({ action: { type: 'rest' as const }, choice: 'rest', reason: '休息', model: 'mock', latencyMs: 1 }) };
    const fleeEastBrain = { decide: async () => ({ action: { type: 'move' as const, dx: 1, dy: 0 }, choice: 'east', reason: '拉开距离', model: 'mock', latencyMs: 1 }) };

    // 1. 陌生期直接贴脸（dist=1，未按任何惊动按钮，只是 quiet 走近）-> 自然受惊
    world = applyVisitorAction(world, { type: 'quiet', x: 3, y: 4 });
    store.saveWorld(world);
    const startled = await tick(store, { brain: restBrain, settings, strict: true });
    assert.match(startled.event.outcome, /访客靠得太近，受访客惊动消耗身体：精力-8/);
    assert.equal(store.knownHazardObservations().size, 0);
    assert.equal(store.visitorEncounters().stage, 'wary');
    assert.equal(isVisitorUnfamiliar(store.visitorEncounters()), true);

    // 2. 小鹿拉开距离（dist 1 -> 2）不会误记成安静停留
    const fled = await tick(store, { brain: fleeEastBrain, settings, strict: true });
    assert.doesNotMatch(fled.event.outcome, /访客在近旁安静停留/);
    assert.equal(store.visitorEncounters().quietCount, 0);

    // 3. 访客停在 2 格开外安静陪伴 3 步 -> 从 wary/cautious 过渡到 familiar
    world = applyVisitorAction(store.load()!, { type: 'quiet', x: 3, y: 4 }); // deer at (5,4), dist = 2
    store.saveWorld(world);
    for (let i = 0; i < 3; i++) {
      const calm = await tick(store, { brain: restBrain, settings, strict: true });
      assert.match(calm.event.outcome, /访客在近旁安静停留，未受伤害/);
    }
    const afterCalm = store.visitorEncounters();
    assert.equal(afterCalm.quietCount, 3);
    assert.equal(afterCalm.stage, 'familiar');
    assert.equal(isVisitorUnfamiliar(afterCalm), false);

    // 4. 熟悉后访客走到 1 格内贴近 -> 不再受惊，记录近旁安静停留
    world = applyVisitorAction(store.load()!, { type: 'quiet', x: 4, y: 4 }); // deer at (5,4), dist = 1
    store.saveWorld(world);
    const closeStay = await tick(store, { brain: restBrain, settings, strict: true });
    assert.doesNotMatch(closeStay.event.outcome, /受访客惊动/);
    assert.match(closeStay.event.outcome, /访客在近旁安静停留，未受伤害/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('V0.2 受伤照料与避险牵引记录为高权重客观遭遇', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-visitor-care-'));
  const settings = makeSettings(dir);
  const store = new Store(settings.storage.path);
  try {
    let world = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 5, y: 4, hunger: 50, energy: 60, curiosity: 20, food: 0, health: 100 },
      places: [{ x: 6, y: 4, name: '湿地莓丛', food: 2, capacity: 2, hazard: { energy: 6, hunger: 4 } }],
    }));

    // 0. 先踏入湿地莓丛 (6,4) 亲历泥沼消耗，记录为已知险地
    const stepEast = { decide: async () => ({ action: { type: 'move' as const, dx: 1, dy: 0 }, choice: 'east', reason: '踏入湿地莓丛', model: 'mock', latencyMs: 1 }) };
    const entered = await tick(store, { brain: stepEast, settings, strict: true });
    assert.match(entered.event.outcome, /湿地莓丛的危险在消耗身体/);
    assert.equal(store.knownHazardObservations().size, 1);
    assert.equal(store.recentlyInjured(entered.world.tick), true);

    // 1. 访客在安全处 (5,4) 轻唤，小鹿从危险地 (6,4) 向安全处移动 -> 避险牵引且安全脱困免受离场罚伤
    world = applyVisitorAction(store.load()!, { type: 'call', x: 5, y: 4 });
    store.saveWorld(world);
    const stepWest = { decide: async () => ({ action: { type: 'move' as const, dx: -1, dy: 0 }, choice: 'west', reason: '访客回应：approach-visitor', model: 'mock', latencyMs: 1 }) };
    const guided = await tick(store, { brain: stepWest, settings, strict: true });
    assert.match(guided.event.outcome, /受伤后顺着访客轻唤离开危险处/);
    assert.equal(guided.event.effects?.hazard, undefined);
    assert.equal(observedVisitorCare(guided.event.outcome)?.type, 'guide');
    assert.equal(store.knownHazardObservations().size, 1);
    assert.equal(store.recentlyInjured(guided.world.tick), true);

    // 2. 访客在安全格 (5,4) 放果子，刚受伤的小鹿采集 -> 受伤照料加精力且高权重累计进入 familiar
    world = applyVisitorAction(store.load()!, { type: 'offer-food', x: 5, y: 4 });
    store.saveWorld(world);
    const energyBeforeCare = world.agent.energy;
    const exploreBrain = { decide: async () => ({ action: { type: 'explore' as const }, choice: 'explore', reason: '采集访客照料果子', model: 'mock', latencyMs: 1 }) };
    const cared = await tick(store, { brain: exploreBrain, settings, strict: true });
    assert.match(cared.event.outcome, /采集到访客留下的食物（受伤时获访客照料：精力\+\d+）/);
    assert.equal(observedVisitorCare(cared.event.outcome)?.type, 'feed');
    assert.ok(cared.world.agent.energy > energyBeforeCare);

    const summary = store.visitorEncounters();
    assert.equal(summary.careReceived, 2);
    assert.equal(summary.foodReceived, 1);
    assert.equal(summary.stage, 'familiar');
    assert.match(summary.evidenceText, /其中受伤时获照料\/引离 2 次/);

    // 3. 回归验证（第 28 轮发现）：不饿且身处已知危险莓丛时，安全处轻唤不应被 at-food 阶段提示吞掉
    const backOnHazard = store.load()!;
    backOnHazard.agent.x = 6; backOnHazard.agent.y = 4; backOnHazard.agent.food = 0; backOnHazard.agent.hunger = 30;
    store.saveWorld(applyVisitorAction(backOnHazard, { type: 'call', x: 4, y: 4 }));
    let sawVisitorPrompt = false;
    const callBrain = new ModelBrain({
      model: 'qwen3:8b',
      life: settings.life,
      fetcher: async (_url, options) => {
        const payload = JSON.parse(JSON.parse(options!.body as string).messages[0].content);
        if (payload.visitor) sawVisitorPrompt = true;
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify({ intent: 'approach-visitor' }) } }));
      },
    });
    const escaped = await tick(store, { brain: callBrain, settings, experience: new ExperienceStore(), strict: true });
    assert.equal(sawVisitorPrompt, true);
    assert.equal(escaped.world.agent.x, 5);
    assert.match(escaped.event.outcome, /受伤后顺着访客轻唤离开危险处/);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('统一路由（含带粮与 separateForageGoal=false）立即响应轻唤与新留果，并遵守随身携带上限与结构化 effects', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-expedition-visitor-'));
  const settings = makeSettings(dir);
  settings.forage.separateGoal = false;
  const session = createLifeSession(settings, { withBrain: false, initializeWorld: false });
  const { store } = session;
  try {
    // 1. 带粮未满（food=2 < maxCarryFood=3）、hunger=50 < 60，访客轻唤与新留果
    let world = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 5, y: 6, hunger: 50, energy: 31, curiosity: 70, food: 2, health: 100 },
      places: [{ x: 3, y: 6, name: '浅滩果丛', food: 2, capacity: 2 }],
    }));
    world = applyVisitorAction(world, { type: 'call', x: 1, y: 6 }); // dist=4 <= hearingRadius(5)
    store.saveWorld(world);

    const promptedIntents: string[] = [];
    const brain = new ModelBrain({
      model: 'step-3.7-flash',
      life: settings.life,
      separateForageGoal: false,
      fetcher: async (_url, options) => {
        const payload = JSON.parse(JSON.parse(options!.body as string).messages[0].content);
        if (payload.visitor) {
          promptedIntents.push(payload.visitor.posture);
          return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify({ intent: 'approach-visitor' }) } }));
        }
        return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify({ choice: 'rest' }) } }));
      },
    });
    const exp = session.experience!;
    // 轻唤触发 visitorDecision，并写入结构化 effects.visitorIntent
    const step1 = await tick(store, { brain, settings, experience: exp, strict: true });
    assert.deepEqual(promptedIntents, ['call']);
    assert.equal(step1.world.agent.x, 4);
    assert.equal(step1.event.effects?.visitorIntent, 'approach-visitor');

    // 访客在 (3,6) 放下果子并离开，带粮未满小鹿仍会注意到新留果并走上采集（food 2 -> 3）
    let next = applyVisitorAction(step1.world, { type: 'offer-food', x: 3, y: 6 });
    next = applyVisitorAction(next, { type: 'leave' });
    store.saveWorld(next);
    const step2 = await tick(store, { brain, settings, experience: exp, strict: true }); // move to (3,6)
    assert.equal(step2.world.agent.x, 3);
    const step3 = await tick(store, { brain, settings, experience: exp, strict: true }); // explore (3,6) while energy <= tiredAt -> care-feed
    assert.equal(step3.event.effects?.visitor?.kind, 'care-feed');
    assert.equal(step3.event.effects?.visitor?.energyDelta, 6);
    assert.equal(step3.world.agent.food, 3);

    // 2. 达到 maxCarryFood=3 后不再超额采集，果丛余量不被浪费；旧存档超限（food=7）仍可加载并正常进食
    const capped = advance(step3.world, { type: 'explore' }, '满包探索', settings.life);
    assert.equal(capped.world.agent.food, 3);
    assert.equal(capped.world.places[0].food, 2);
    assert.match(capped.event.outcome, /随身食物已满/);

    const legacyOverCap = structuredClone(step3.world);
    legacyOverCap.agent.food = 7;
    const ateLegacy = advance(legacyOverCap, { type: 'eat' }, '消耗旧存粮', settings.life);
    assert.equal(ateLegacy.world.agent.food, 6);

    // 3. 结构化 effects.hazard 脱离中文文本独立可读，且旧文本仍可兜底解析
    const structuredOnly = { tick: 9, outcome: '自定义文案', effects: { hazard: { place: '湿地', extraHunger: 4, energyLoss: 6 } } };
    assert.deepEqual(eventHazardDamage(structuredOnly), { extraHunger: 4, energyLoss: 6 });
    assert.deepEqual(eventHazardDamage({ tick: 9, outcome: '移动到 (6,4)（湿地莓丛的危险在消耗身体：饥饿+4，精力-6）' }), { extraHunger: 4, energyLoss: 6 });
  } finally {
    session.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
