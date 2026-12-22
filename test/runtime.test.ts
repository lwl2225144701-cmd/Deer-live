import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/config/settings.ts';
import { ExperienceStore, createExperienceFact } from '../src/experience/store.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { MotivationStore } from '../src/motivation/store.ts';
import { actionIdOf, candidateActionIds, eventFactInput, retrieveHints, situationFromWorld } from '../src/experience/facts.ts';
import { advance, initialWorld, knownPlaceNames, restoreWorld } from '../src/world/world.ts';
import { ModelBrain, type Decision, type Brain } from '../src/agent/brain.ts';
import type { ExperienceHint } from '../src/experience/types.ts';
import type { Memory } from '../src/agent/memory.ts';
import type { LearningContext } from '../src/agent/learning.ts';
import type { World } from '../src/world/world.ts';

function settingsIn(dir: string, overrides: Partial<Settings['memory']['experience']> = {}): Settings {
  const settings = structuredClone(DEFAULT_SETTINGS) as Settings;
  settings.storage.path = join(dir, 'world.sqlite');
  settings.memory.experience = { ...settings.memory.experience, path: join(dir, 'experience.json'), ...overrides };
  return settings;
}

function fakeBrain(calls: { world: World; hints: ExperienceHint[] }[] = []): Brain {
  return {
    model: 'fake-model',
    async decide(world: World, _memories: Memory[], _signal?: AbortSignal, _experiences?: unknown, _learning?: LearningContext, hints: ExperienceHint[] = []): Promise<Decision> {
      calls.push({ world: structuredClone(world), hints: structuredClone(hints) });
      return { action: { type: 'explore' }, reason: '测试决策', model: 'fake-model', latencyMs: 1, choice: 'explore' };
    },
  };
}

test('行动结束后事实被记入经验库并原子落盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-tick-'));
  try {
    const settings = settingsIn(dir);
    const store = new Store(settings.storage.path);
    store.initialize(initialWorld(settings.initialWorld));
    const experience = new ExperienceStore();
    await tick(store, { settings, experience });
    assert.equal(experience.facts().length, 1);
    const fact = experience.facts()[0];
    assert.equal(fact.tick, 1);
    assert.equal(fact.source, 'observed');
    assert.match(fact.action, /^(explore|rest|eat|move:(east|south|west|north))$/);
    assert.equal(fact.effect.conditionAfter, 'can_move');
    assert.equal(fact.effect.hungerDelta, DEFAULT_SETTINGS.life.hungerPerTick);
    // 落盘文件可重新加载
    assert.ok(existsSync(settings.memory.experience.path));
    const loaded = ExperienceStore.load(settings.memory.experience.path);
    assert.equal(loaded.facts().length, 1);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('经验落盘失败后，重启先补写已提交行动，再进行下一次决策', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-experience-recovery-'));
  const settings = settingsIn(dir);
  const path = settings.memory.experience.path;
  try {
    mkdirSync(`${path}.tmp`);
    const original = new Store(settings.storage.path);
    try {
      original.initialize(initialWorld(settings.initialWorld));
      await assert.rejects(tick(original, { settings, brain: fakeBrain(), experience: new ExperienceStore() }), /第 1 步已保存，经验待补写/);
      assert.equal(original.load()!.tick, 1);
      assert.deepEqual(original.recentEvents().map(event => event.tick), [1]);
    } finally { original.close(); }

    const restored = new Store(settings.storage.path);
    try {
      const calls: { world: World; hints: ExperienceHint[] }[] = [];
      const options = { settings, brain: fakeBrain(calls), experience: ExperienceStore.load(path) };
      await assert.rejects(tick(restored, options));
      assert.equal(calls.length, 0);
      assert.equal(restored.load()!.tick, 1);

      rmSync(`${path}.tmp`, { recursive: true });
      await tick(restored, options);
      assert.equal(calls[0].world.tick, 1);
      assert.ok(calls[0].hints.some(hint => hint.action === 'explore'));
      assert.deepEqual(ExperienceStore.load(path).facts().map(fact => fact.tick), [1, 2]);
    } finally { restored.close(); }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('经验文件已写入但 SQLite 尚未确认时，重放也只计入一次', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-experience-replay-'));
  const settings = settingsIn(dir);
  const path = settings.memory.experience.path;
  const store = new Store(settings.storage.path);
  try {
    const world = store.initialize(initialWorld(settings.initialWorld));
    const first = advance(world, { type: 'explore' }, '测试');
    store.save(first.world, first.event, { path, fact: createExperienceFact(eventFactInput(world, first.event)) });
    assert.throws(() => store.flushPendingExperience(path, pending => {
      new ExperienceStore().persistPending(path, pending);
      throw new Error('模拟确认前中断');
    }), /模拟确认前中断/);
    const originalFact = ExperienceStore.load(path).facts()[0];

    await tick(store, { settings, brain: fakeBrain(), experience: new ExperienceStore() });
    const facts = ExperienceStore.load(path).facts();
    assert.deepEqual(facts.map(fact => fact.tick), [1, 2]);
    assert.deepEqual(facts[0], originalFact);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('规则单步即使到达思考和动机复核间隔，也不会调用模型', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-rule-only-'));
  const settings = settingsIn(dir);
  settings.thinking.everyTicks = 1;
  settings.motivation.everyTicks = 1;
  settings.thinking.path = join(dir, 'thinking.json');
  settings.motivation.path = join(dir, 'motivation.json');
  const store = new Store(':memory:');
  let requests = 0;
  try {
    store.initialize(initialWorld(settings.initialWorld));
    const result = await tick(store, {
      settings, experience: new ExperienceStore(), thinking: new ThinkingStore(), motivation: new MotivationStore(),
      fetcher: async () => { requests++; throw new Error('规则模式不应请求模型'); },
    });
    assert.equal(result.event.cognition?.source, 'rule');
    assert.equal(requests, 0);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('见过但未到访的地点离开视野后仍可用于到访心愿', () => {
  const world = initialWorld();
  world.places.push({ x: 1, y: 2, name: '石桥', food: 0, capacity: 0 });
  assert.ok(knownPlaceNames(world).has('石桥'));
  const moved = advance(world, { type: 'move', dx: 1, dy: 0 }, '测试').world;
  const restored = restoreWorld(JSON.parse(JSON.stringify(moved)));
  assert.equal(restored.visits['1,2'], undefined);
  assert.ok(knownPlaceNames(restored).has('石桥'));
  assert.ok(!knownPlaceNames(restored).has('池塘'));
});

test('决策前按候选动作注入经验线索，认知记录已提供的线索动作', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-hints-'));
  try {
    const settings = settingsIn(dir);
    const store = new Store(settings.storage.path);
    store.initialize(initialWorld(settings.initialWorld));
    const experience = new ExperienceStore();
    const calls: { world: World; hints: ExperienceHint[] }[] = [];
    const brain = fakeBrain(calls);
    // 第一步：经验库为空，没有线索
    const first = await tick(store, { brain, settings, experience });
    assert.equal(calls[0].hints.length, 0);
    assert.deepEqual(first.event.cognition!.offeredExperienceHints, []);
    // 第二步：上一步的观察已成事实，explore 的线索被注入
    await tick(store, { brain, settings, experience });
    assert.ok(calls[1].hints.length >= 1);
    assert.ok(calls[1].hints.every(hint => ['explore', 'rest', 'eat', 'move:east', 'move:south', 'move:west', 'move:north'].includes(hint.action)));
    assert.ok(calls[1].hints.every(hint => hint.text.includes('观察到')));
    assert.ok(first.event.cognition!.offeredExperienceHints!.length === 0);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('真实决策请求把可见食物、第一步和本存档观察到的危害关联起来', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-forage-'));
  const settings = settingsIn(dir);
  const store = new Store(':memory:');
  try {
    let world = store.initialize(initialWorld({
      width: 3, height: 3,
      agent: { ...settings.initialWorld.agent, x: 1, y: 1, hunger: 50, food: 0 },
      places: [
        { x: 0, y: 1, name: '浆果丛', food: 2, capacity: 2, hazard: { hunger: 12, energy: 6 } },
        { x: 2, y: 2, name: '白果树', food: 1, capacity: 1, hazard: { hunger: 20 } },
      ],
    }));
    for (const dx of [-1, 1]) {
      const result = advance(world, { type: 'move', dx, dy: 0 }, '测试', settings.life);
      store.save(result.world, result.event);
      world = result.world;
    }
    let payload: any;
    let systemPrompt = '';
    let requestFormat: any;
    const brain = new ModelBrain({ model: 'qwen3:8b', life: settings.life, separateForageGoal: false, fetcher: async (_url, options) => {
      const body = JSON.parse(options!.body as string);
      systemPrompt = body.messages[0].content;
      payload = JSON.parse(body.messages[1].content);
      requestFormat = body.format;
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"south","goal":"2,2"}' } }));
    } });
    const { event } = await tick(store, { brain, settings, experience: new ExperienceStore(), strict: true });
    assert.ok(requestFormat.properties.choice.enum.includes('west'));
    assert.match(systemPrompt, /observedDamage/);
    // 每个食物点都列出全部合法移动，并标注是否靠近目标、该格的已观察危害（第 1 步踏入浆果丛即刻记录危害）
    const berry = payload.forage.find((route: { place: string }) => route.place === '浆果丛');
    assert.deepEqual(berry.observedDamage, { tick: 1, extraHunger: 12, energyLoss: 6, healthLoss: 2 });
    const westStep = berry.firstActions.find((step: { choice: string }) => step.choice === 'west');
    assert.deepEqual(westStep, { choice: 'west', toward: true, observedDamage: { tick: 1, extraHunger: 12, energyLoss: 6, healthLoss: 2 } });
    const apple = payload.forage.find((route: { place: string }) => route.place === '白果树');
    assert.deepEqual(apple.firstActions.map((step: { choice: string; toward: boolean }) => [step.choice, step.toward]),
      [['east', true], ['south', true], ['west', false], ['north', false]]);
    // 同一个危害格对两个目标都会标注：向西走回去仍带着该格记录
    const back = apple.firstActions.find((step: { choice: string }) => step.choice === 'west');
    assert.deepEqual(back.observedDamage, { tick: 1, extraHunger: 12, energyLoss: 6, healthLoss: 2 });
    assert.equal(back.toward, false);
    assert.deepEqual(event.action, { type: 'move', dx: 0, dy: 1 });
    assert.equal(event.learning?.goalAfter?.x, 2);
    assert.equal(event.learning?.goalAfter?.y, 2);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('分步觅食保存模型选定的食物点，沿途复用并在采集后完成', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-staged-forage-'));
  const settings = settingsIn(dir);
  settings.life.visionRadius = 2;
  const store = new Store(':memory:');
  try {
    const world = store.initialize(initialWorld({
      width: 5, height: 5,
      agent: { ...settings.initialWorld.agent, x: 1, y: 2, hunger: 68, energy: 95, food: 0 },
      places: [
        { x: 3, y: 2, name: '栗树果丛', food: 2, capacity: 2 },
        { x: 1, y: 1, name: '白桦莓坡', food: 1, capacity: 1 },
      ],
    }));
    const previous = advance(world, { type: 'rest' }, '测试', settings.life);
    previous.event.learning = { offered: store.learning(world),
      goalAfter: { x: 1, y: 1, selectedAt: 1, source: 'ollama', stalledMoves: 0, bestDistance: 1 } };
    store.save(previous.world, previous.event);
    const stages: string[] = [];
    const brain = new ModelBrain({ model: 'qwen3:8b', life: settings.life, fetcher: async (_url, options) => {
      const body = JSON.parse(options!.body as string);
      const input = JSON.parse(body.messages[0].content);
      let reply;
      if (input.candidates) {
        stages.push('destination');
        const target = input.candidates.find((candidate: { place: string }) => candidate.place === '栗树果丛');
        assert.equal(target.injuryEvidence, '无已知受伤记录');
        assert.equal(target.position, '3,2');
        reply = { target: target.id };
      } else if (input.responseSchema?.oneOf) {
        stages.push('navigation');
        assert.equal(input.activeGoal.goal, '3,2');
        assert.equal(input.progressOption.suggestedFirstStep, 'east');
        reply = { intent: 'continue' };
      } else {
        stages.push('stage');
        assert.equal(input.phase.name, 'at-food');
        assert.ok(input.responseSchema.properties.choice.enum.includes('explore'));
        reply = { choice: 'explore' };
      }
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify(reply) } }));
    } });
    const options = { brain, settings, experience: new ExperienceStore(), strict: true };
    const first = await tick(store, options);
    assert.equal(first.event.learning?.offered.goal?.x, 1);
    assert.deepEqual(first.event.cognition?.offeredExperienceTicks, []);
    assert.deepEqual(store.learning(first.world).goal, {
      x: 3, y: 2, selectedAt: 2, source: 'ollama', stalledMoves: 0, bestDistance: 1, purpose: 'forage',
    });
    const second = await tick(store, options);
    assert.equal(second.world.agent.x, 3);
    assert.equal(second.event.learning?.goalAfter?.selectedAt, 2);
    assert.equal(second.world.agent.food, 0);
    const third = await tick(store, options);
    assert.ok(third.world.agent.food > 0);
    assert.equal(third.event.learning?.goalBeforeAction?.selectedAt, 2);
    assert.equal(third.event.learning?.goalEnd, 'explored');
    assert.equal(third.event.learning?.goalAfter, null);
    assert.deepEqual(stages, ['destination', 'navigation', 'stage']);
  } finally {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('经验系统关闭时不记录、不注入、不落盘', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-off-'));
  try {
    const settings = settingsIn(dir, { enabled: false });
    const store = new Store(settings.storage.path);
    store.initialize(initialWorld(settings.initialWorld));
    const experience = new ExperienceStore();
    const calls: { world: World; hints: ExperienceHint[] }[] = [];
    const result = await tick(store, { brain: fakeBrain(calls), settings, experience });
    assert.equal(calls[0].hints.length, 0);
    assert.equal(experience.facts().length, 0);
    assert.equal(result.event.cognition!.offeredExperienceHints, undefined);
    assert.equal(existsSync(settings.memory.experience.path), false);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('未传入经验库时行为与旧循环一致', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-none-'));
  try {
    const settings = settingsIn(dir);
    const store = new Store(settings.storage.path);
    store.initialize(initialWorld(settings.initialWorld));
    const calls: { world: World; hints: ExperienceHint[] }[] = [];
    const result = await tick(store, { brain: fakeBrain(calls), settings });
    assert.equal(calls[0].hints.length, 0);
    assert.equal(result.event.cognition!.offeredExperienceHints, undefined);
    assert.equal(existsSync(settings.memory.experience.path), false);
    store.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('事件到经验的转换保留动作、位置和身体变化', () => {
  const world = initialWorld();
  const { event } = advance(world, { type: 'explore' }, '测试');
  const input = eventFactInput(world, event);
  assert.equal(input.tick, 1);
  assert.equal(input.action, 'explore');
  assert.equal(input.situation.hunger, world.agent.hunger);
  assert.equal(input.situation.energy, world.agent.energy);
  assert.equal(input.situation.condition, 'can_move');
  assert.equal(input.situation.place, '小屋');
  assert.equal(input.effect.foodDelta, event.experience!.after.food - event.experience!.before.food);
  // 移动动作带方向
  const moved = advance(initialWorld(), { type: 'move', dx: -1, dy: 0 }, '测试');
  assert.equal(actionIdOf(moved.event.action), 'move:west');
  // 候选动作 ID 与事实命名一致：方向动作带 move: 前缀
  const ids = candidateActionIds(initialWorld(), DEFAULT_SETTINGS.life);
  assert.ok(ids.includes('explore') && ids.includes('rest') && ids.includes('move:west') && ids.includes('move:south'));
  assert.ok(!ids.includes('west'));
  // 随身食物进入情境清单
  const rich = structuredClone(initialWorld());
  rich.agent.food = 2;
  const situation = situationFromWorld(rich);
  assert.deepEqual(situation.inventory, [{ id: 'food', name: '随身食物', count: 2 }]);
});

test('体力变化和死亡进入经验事实，后续线索不会把该结果记成还能移动', () => {
  const world = initialWorld();
  world.agent.hunger = 98;
  world.agent.health = 3;
  const next = advance(world, { type: 'rest' }, '测试');
  const experience = new ExperienceStore();
  const fact = experience.record(eventFactInput(world, next.event));
  assert.equal(fact.effect.healthDelta, -3);
  assert.equal(fact.effect.conditionAfter, 'cannot_move');
  assert.equal(situationFromWorld(next.world).condition, 'cannot_move');
  const [hint] = retrieveHints(experience, world, ['rest'], DEFAULT_SETTINGS.memory.experience);
  assert.match(hint.text, /体力-3.*不能移动/);
});

test('按候选动作检索：只返回相关动作、去重并受总量限制', () => {
  const experience = new ExperienceStore();
  for (let i = 0; i < 3; i++) {
    experience.record({
      tick: i + 1, action: 'explore',
      situation: { hunger: 50, energy: 60, condition: 'can_move', place: '浆果丛' },
      effect: { hungerDelta: 2, energyDelta: -5, foodDelta: 1, conditionAfter: 'can_move', outcome: '找到食物' },
    });
  }
  experience.record({
    tick: 4, action: 'rest',
    situation: { hunger: 50, energy: 60, condition: 'can_move', place: '浆果丛' },
    effect: { hungerDelta: 2, energyDelta: 15, foodDelta: 0, conditionAfter: 'can_move', outcome: '休息' },
  });
  const world = structuredClone(initialWorld());
  world.agent.hunger = 55; world.agent.energy = 60; world.agent.x = 0; world.agent.y = 2;
  const hints = retrieveHints(experience, world, ['explore', 'rest', 'eat', 'east'], { maxPatterns: 2, maxPerAction: 1, minObservations: 1 });
  assert.equal(hints.length, 2);
  assert.deepEqual(hints.map(h => h.action).sort(), ['explore', 'rest']);
  assert.ok(hints.find(h => h.action === 'explore')!.text.includes('食物+1'));
  // 无相关动作时不产生线索
  const empty = retrieveHints(experience, world, ['north'], { maxPatterns: 2, maxPerAction: 1, minObservations: 1 });
  assert.equal(empty.length, 0);
  // minObservations 过滤掉只发生过一次的 rest
  const filtered = retrieveHints(experience, world, ['explore', 'rest'], { maxPatterns: 2, maxPerAction: 1, minObservations: 2 });
  assert.deepEqual(filtered.map(h => h.action), ['explore']);
});
