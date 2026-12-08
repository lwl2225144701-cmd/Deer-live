import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/config/settings.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { advance, applyVisitorAction, initialWorld, perceivableVisitor, perceive, restoreWorld } from '../src/world/world.ts';
import { NO_VISITOR_EVIDENCE, summarizeVisitorEncounters } from '../src/experience/visitor.ts';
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
      agent: { name: '小鹿', x: 4, y: 4, hunger: 80, energy: 80, curiosity: 30, food: 0, health: 100 },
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
