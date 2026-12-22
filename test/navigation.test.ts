import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { DEFAULT_SETTINGS, type Settings } from '../src/config/settings.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { advance, initialWorld } from '../src/world/world.ts';
import { ModelBrain, type Brain, type Decision } from '../src/agent/brain.ts';
import type { LearningContext } from '../src/agent/learning.ts';
import type { Memory } from '../src/agent/memory.ts';
import type { World } from '../src/world/world.ts';
import { activeGoalPrompt, destinationPrompt, injuryEvidenceText, noGoalPrompt, parseActiveGoal, parseDestination, parseNoGoal, progressOption, visibleFoodTargets } from '../src/agent/navigation.ts';

const LIFE = { ...DEFAULT_SETTINGS.life, visionRadius: 3 };
const damage = new Map([['7,4', { tick: 5, extraHunger: 12, energyLoss: 8 }]]);

function settingsIn(dir: string): Settings {
  const settings = structuredClone(DEFAULT_SETTINGS) as Settings;
  settings.storage.path = join(dir, 'world.sqlite');
  settings.life.visionRadius = 3;
  settings.memory.experience = { ...settings.memory.experience, path: join(dir, 'experience.json') };
  settings.thinking.enabled = false;
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;
  return settings;
}

function twoPlaceWorld() {
  return initialWorld({
    width: 9, height: 9,
    agent: { name: '小鹿', x: 4, y: 4, hunger: 93, energy: 41, curiosity: 30, food: 0, health: 100 },
    places: [
      { x: 1, y: 4, name: '西侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4 },
      { x: 7, y: 4, name: '东侧果丛', food: 3, capacity: 3, foodRegrowEveryTicks: 4, hazard: { hunger: 12, energy: 8 } },
    ],
  });
}

test('18B 选点菜单按坐标放 injuryEvidence，保留 none', () => {
  const world = twoPlaceWorld();
  const targets = visibleFoodTargets(world, LIFE, damage);
  assert.deepEqual(targets.map(target => target.position), ['1,4', '7,4']);
  assert.equal(targets[0].injuryEvidence, '无已知受伤记录');
  assert.equal(targets[1].injuryEvidence, '在 (7,4) 亲历危害：饥饿+12，精力-8（tick 5）');
  const prompt = destinationPrompt(world, targets);
  const payload = JSON.parse(prompt.messages[0].content);
  assert.match(payload.task, /injuryEvidence 记录小鹿过去在该地点亲历的伤害/);
  assert.deepEqual(payload.responseSchema.properties.target.enum, ['A', 'B', 'none']);
  assert.deepEqual(payload.candidates.map((candidate: { position: string }) => candidate.position), ['1,4', '7,4']);
  assert.deepEqual(parseDestination('{"target":"B"}', targets), { target: 'B', goal: '7,4' });
  assert.deepEqual(parseDestination('{"target":"none"}', targets), { target: 'none', goal: null });
  assert.throws(() => parseDestination('{"target":"C"}', targets));
  assert.equal(injuryEvidenceText('1,4', undefined), '无已知受伤记录');
});

test('距离场首步避开已观察危害格', () => {
  const blocked = new Map([['3,3', { tick: 2, extraHunger: 12, energyLoss: 5 }]]);
  const base = { name: '小鹿', hunger: 80, energy: 80, curiosity: 30, food: 0, health: 100 };
  const world = initialWorld({ width: 7, height: 7, agent: { ...base, x: 0, y: 3 },
    places: [{ x: 6, y: 3, name: '果树', food: 3, capacity: 3 }] });
  const wide = { ...LIFE, visionRadius: 6 };
  const fromStart = progressOption(world, wide, blocked, '6,3');
  assert.ok(fromStart.suggestedFirstStep);
  assert.ok(fromStart.firstSteps.every(step => step.to !== '3,3'));
  const near = structuredClone(world); near.agent.x = 2; near.agent.y = 3;
  const atHazard = progressOption(near, wide, blocked, '6,3');
  assert.ok(atHazard.firstSteps.every(step => step.to !== '3,3'));
  assert.notEqual(atHazard.suggestedFirstStep, 'east');
  // 已身处已知危害格时，距离场仍能给出离开危害并缩短剩余距离的安全首步
  const standingOnHazard = structuredClone(world); standingOnHazard.agent.x = 3; standingOnHazard.agent.y = 3;
  const escape = progressOption(standingOnHazard, wide, blocked, '6,3');
  assert.equal(escape.suggestedFirstStep, 'east');
  assert.ok(escape.firstSteps.every(step => step.to !== '3,3'));
});

test('无目标导航提示、解码 schema 与解析器认可同一组选项', () => {
  const world = twoPlaceWorld();
  const targets = visibleFoodTargets(world, LIFE, damage);
  const prompt = noGoalPrompt(world, LIFE, targets);
  const payload = JSON.parse(prompt.messages[0].content);
  assert.deepEqual(payload.responseSchema.properties.intent.enum, ['rest', 'change-target']);
  assert.deepEqual(payload.responseSchema.properties.goal.enum, [null, '1,4', '7,4']);
  assert.deepEqual(parseNoGoal('{"intent":"rest","goal":null}', targets), { intent: 'rest' });
  assert.deepEqual(parseNoGoal('{"intent":"change-target","goal":"1,4"}', targets), { intent: 'change-target', goal: '1,4' });
  assert.throws(() => parseNoGoal('{"intent":"continue","goal":null}', targets));
  assert.throws(() => parseNoGoal('{"intent":"change-target","goal":"3,3"}', targets));
});

test('有目标导航只把其它可见目标列进 change-target，continue 不带目标', () => {
  const world = twoPlaceWorld();
  const targets = visibleFoodTargets(world, LIFE, damage);
  const prompt = activeGoalPrompt(world, LIFE, damage, '1,4', targets);
  const payload = JSON.parse(prompt.messages[0].content);
  const branch = payload.responseSchema.oneOf.find((entry: any) => entry.properties.intent.const === 'change-target');
  assert.deepEqual(branch.properties.goal.enum, ['7,4']);
  assert.deepEqual(payload.changeTargets.map((target: { position: string }) => target.position), ['7,4']);
  assert.deepEqual(parseActiveGoal('{"intent":"continue"}', ['7,4']), { intent: 'continue' });
  assert.deepEqual(parseActiveGoal('{"intent":"rest"}', ['7,4']), { intent: 'rest' });
  assert.deepEqual(parseActiveGoal('{"intent":"change-target","goal":"7,4"}', ['7,4']), { intent: 'change-target', goal: '7,4' });
  assert.throws(() => parseActiveGoal('{"intent":"continue","goal":null}', ['7,4']));
  assert.throws(() => parseActiveGoal('{"intent":"change-target","goal":"1,4"}', ['7,4']));
});

test('第一处采空、目标清除后仍能无目标改选并推进世界（第 20 轮回归）', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-no-goal-'));
  const settings = settingsIn(dir);
  const store = new Store(settings.storage.path);
  try {
    const world = store.initialize(initialWorld({
      width: 9, height: 9,
      agent: { name: '小鹿', x: 1, y: 2, hunger: 68, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [
        { x: 1, y: 2, name: '采空的果丛', food: 0, capacity: 3 },
        { x: 4, y: 2, name: '备粮果丛', food: 3, capacity: 3 },
      ],
    }));
    const seen: string[] = [];
    const brain = new ModelBrain({ model: 'qwen3:8b', life: settings.life, fetcher: async (_url, options) => {
      const input = JSON.parse(JSON.parse(options!.body as string).messages[0].content);
      let reply;
      if (input.candidates) { seen.push('destination'); reply = { target: 'none' }; }
      else if (input.responseSchema?.properties?.intent) {
        seen.push('no-goal');
        assert.deepEqual(input.responseSchema.properties.intent.enum, ['rest', 'change-target']);
        reply = { intent: 'change-target', goal: '4,2' };
      } else { seen.push('stage'); reply = { choice: 'explore' }; }
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify(reply) } }));
    } });
    const { event } = await tick(store, { brain, settings, experience: new ExperienceStore(), strict: true });
    assert.deepEqual(seen, ['destination', 'no-goal']);
    assert.equal(event.cognition?.source, 'ollama');
    assert.deepEqual(event.action, { type: 'move', dx: 1, dy: 0 });
    assert.equal(store.load()?.tick, 1);
    assert.deepEqual(store.learning(store.load()!).goal, {
      x: 4, y: 2, selectedAt: 1, source: 'ollama', stalledMoves: 0, bestDistance: 2, purpose: 'forage',
    });
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('活跃目标经落盘恢复后仍传给模型；无食物的旧目标按当前世界清除', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-goal-restart-'));
  try {
    const settings = settingsIn(dir);
    const first = new Store(settings.storage.path);
    first.initialize(initialWorld({ width: 5, height: 5,
      agent: { name: '小鹿', x: 1, y: 2, hunger: 80, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 0, y: 2, name: '果丛', food: 2, capacity: 2 }] }));
    let captured: LearningContext['goal'] = null;
    const brain: Brain = {
      async decide(_world: World, _memories: Memory[], _signal?: AbortSignal, _experiences?: unknown, learning?: LearningContext): Promise<Decision> {
        captured = learning?.goal ?? null;
        return { action: { type: 'move', dx: -1, dy: 0 }, choice: 'west', goal: { x: 0, y: 2 }, goalPurpose: 'forage', reason: '测试选点', model: 'fake', latencyMs: 1 };
      },
    };
    await tick(first, { brain, settings, strict: true });
    assert.equal(captured, null);
    assert.equal(first.learning(first.load()!).goal?.x, 0);
    first.close();

    const second = new Store(settings.storage.path);
    let restored: LearningContext['goal'] = null;
    const restBrain: Brain = {
      async decide(_world: World, _memories: Memory[], _signal?: AbortSignal, _experiences?: unknown, learning?: LearningContext): Promise<Decision> {
        restored = learning?.goal ?? null;
        return { action: { type: 'rest' }, choice: 'rest', reason: '测试恢复', model: 'fake', latencyMs: 1 };
      },
    };
    await tick(second, { brain: restBrain, settings, strict: true });
    assert.equal(restored?.x, 0);
    assert.equal(restored?.y, 2);
    second.close();

    // 目标地点已被采空：同一份目标在下一步按当前世界清除，不传给模型。
    const third = new Store(join(dir, 'empty.sqlite'));
    const emptyWorld = third.initialize(initialWorld({ width: 5, height: 5,
      agent: { name: '小鹿', x: 1, y: 2, hunger: 80, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 0, y: 2, name: '果丛', food: 0, capacity: 2 }] }));
    const rest = advance(emptyWorld, { type: 'rest' }, '测试存档', settings.life);
    rest.event.learning = { offered: third.learning(emptyWorld),
      goalBeforeAction: { x: 0, y: 2, selectedAt: 1, source: 'ollama', stalledMoves: 0, bestDistance: 1, purpose: 'forage' },
      goalAfter: { x: 0, y: 2, selectedAt: 1, source: 'ollama', stalledMoves: 0, bestDistance: 1, purpose: 'forage' } };
    third.save(rest.world, rest.event);
    let emptyGoal: LearningContext['goal'] = { x: -1, y: -1 };
    const emptyBrain: Brain = {
      async decide(_world: World, _memories: Memory[], _signal?: AbortSignal, _experiences?: unknown, learning?: LearningContext): Promise<Decision> {
        emptyGoal = learning?.goal ?? null;
        return { action: { type: 'rest' }, choice: 'rest', reason: '测试空目标', model: 'fake', latencyMs: 1 };
      },
    };
    await tick(third, { brain: emptyBrain, settings, strict: true });
    assert.equal(emptyGoal, null);
    third.close();
  } finally { rmSync(dir, { recursive: true, force: true }); }
});
test('对照屏蔽只过滤预热截止 tick 的旧伤，之后的新伤仍进入决策', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deerlive-mask-'));
  const settings = settingsIn(dir);
  settings.forage.maskHazardTicksThrough = 7;
  const store = new Store(settings.storage.path);
  try {
    let world = store.initialize(initialWorld({ width: 5, height: 5,
      agent: { name: '小鹿', x: 0, y: 2, hunger: 70, energy: 80, curiosity: 30, food: 0, health: 100 },
      places: [{ x: 0, y: 2, name: '危险果丛', food: 2, capacity: 2, hazard: { hunger: 12, energy: 8 } }] }));
    for (let index = 0; index < 7; index++) {
      const step = advance(world, { type: 'rest' }, '预热', settings.life);
      store.save(step.world, step.event);
      world = step.world;
    }
    assert.equal(world.tick, 7);
    const seen: ReadonlyMap<string, { tick: number }>[] = [];
    const brain: Brain = {
      async decide(_world: World, _memories: Memory[], _signal?: AbortSignal, _experiences?: unknown, _learning?: LearningContext,
        _hints?: unknown, _beliefs?: unknown, _desires?: unknown, _forage?: unknown, damage?: ReadonlyMap<string, { tick: number }>): Promise<Decision> {
        seen.push(damage ?? new Map());
        return { action: { type: 'rest' }, choice: 'rest', reason: '测试屏蔽', model: 'fake', latencyMs: 1 };
      },
    };
    const experience = new ExperienceStore();
    await tick(store, { brain, settings, experience, strict: true });
    assert.equal(seen[0].size, 0, '预热旧伤应被屏蔽');
    await tick(store, { brain, settings, experience, strict: true });
    assert.equal(seen[1].get('0,2')?.tick, 8, '新伤 tick 8 应可见');
  } finally { store.close(); rmSync(dir, { recursive: true, force: true }); }
});

test('隔河望见对岸食物时：记住过河木桥则沿已知地形绕桥导航，未见过桥则安全回退通用决策绝不报错暂停', async () => {
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 3, maxCarryFood: 0, predators: 0 };
  const makeRiverWorld = (visits: Record<string, number>) => {
    const w = initialWorld({
      width: 10,
      height: 9,
      agent: { name: '小鹿', x: 4, y: 8, hunger: 64, energy: 72, curiosity: 40, food: 0, health: 100 },
      places: [
        { x: 5, y: 1, name: '清泉溪流', food: 0, capacity: 0 },
        { x: 5, y: 3, name: '砾石浅滩', food: 0, capacity: 0 },
        { x: 5, y: 6, name: '芦苇浅池', food: 0, capacity: 0 },
        { x: 6, y: 5, name: '对岸莓丛', food: 2, capacity: 2 },
      ],
    });
    w.visits = visits;
    return w;
  };

  // 1) 曾沿西岸走到 (4,4) 亲眼见过木桥 (5,3)：即使当前视野窗口 (y=5..8) 被深水截断，仍能沿已知地形记忆绕北过桥
  const knownBridge = makeRiverWorld({ '4,4': 1, '4,5': 1, '4,6': 1, '4,7': 1, '4,8': 1 });
  const routed = progressOption(knownBridge, life, new Map(), '6,5');
  assert.equal(routed.suggestedFirstStep, 'north');
  assert.equal(routed.currentRemainingDistance, 9);
  assert.match(routed.note, /已知地形距离场/);

  // 2) 从未见过任何过河通道：不透视未探索地形，且分步觅食过滤不可达对岸目标并回退通用决策，绝不抛错冻结世界
  const neverSawBridge = makeRiverWorld({ '4,8': 1 });
  const unrouted = progressOption(neverSawBridge, life, new Map(), '6,5');
  assert.equal(unrouted.suggestedFirstStep, null);

  let usedGeneralPrompt = false;
  const brain = new ModelBrain({
    model: 'mock',
    life,
    fetcher: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? '{}'));
      const payload = JSON.parse(body.messages[body.messages.length - 1].content);
      if ('observation' in payload) usedGeneralPrompt = true;
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"north"}' } }));
    },
  });
  const decision = await brain.decide(neverSawBridge, [], undefined, [], undefined, [], [], [], [{
    place: '对岸莓丛',
    goal: '6,5',
    food: 2,
    firstActions: [{ choice: 'north', toward: true }],
  }]);
  assert.equal(usedGeneralPrompt, true, '唯一可见食物被深水隔断且未见过桥时应回退到通用决策自主探路');
  assert.deepEqual(decision.action, { type: 'move', dx: 0, dy: -1 });
});
