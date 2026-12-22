import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  advance,
  choices,
  CRITICAL_HEALTH_AT,
  describeBodyState,
  initialWorld,
  SPRINT_MIN_ENERGY,
  sprintEnergyCost,
  type World,
} from '../src/world/world.ts';
import { canSprint } from '../src/world/passage.ts';
import { advancePredatorPulse } from '../src/world/predators.ts';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { actionIdOf, candidateActionIds, eventFactInput } from '../src/experience/facts.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { reviewThinking } from '../src/thinking/generate.ts';
import { MotivationStore } from '../src/motivation/store.ts';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';
import { WorldController } from '../src/web/controller.ts';
import type { Brain } from '../src/agent/brain.ts';

function openValley(): World {
  const w = initialWorld({
    width: 22,
    height: 9,
    places: [
      { x: 2, y: 3, name: '林间小屋', food: 0, capacity: 0 },
      { x: 17, y: 2, name: '岩洞口', food: 0, capacity: 0 },
    ],
    agent: { name: '小鹿', x: 9, y: 3, hunger: 25, energy: 60, curiosity: 10, food: 0, health: 100 },
  });
  w.environment = { daylight: 'day', season: 'spring', weather: 'clear', cottageLampOn: false, manualOverride: true };
  w.predators = [];
  return w;
}

test('疾奔动作规则：平静期不膨胀菜单，遇险/受惊/危急时解锁 2 格疾奔，并校验障碍、精力与闪避扑咬', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 1 };
  const calm = openValley();
  assert.ok(!choices(calm, life).some(c => c.id.startsWith('sprint_')), '平静健康时不应向提示词塞入 sprint 选项');

  // 山猫贴身蓄势（dist=1）：解锁无障碍方向的 2 格疾奔，但阻挡朝山猫方向的疾奔
  const threatened = structuredClone(calm);
  threatened.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  const threatenedChoices = choices(threatened, life);
  assert.ok(threatenedChoices.some(c => c.id === 'sprint_west'), '山猫逼近时应提供向西 2 格疾奔');
  assert.ok(!threatenedChoices.some(c => c.id === 'sprint_east'), '山猫占据东格时不得提供向东疾奔');
  assert.ok(candidateActionIds(threatened, life).includes('sprint:west'));

  // 障碍物与浅滩校验：大树或浅水格阻断 2 格疾奔
  const withObstacle = structuredClone(threatened);
  withObstacle.places.push({ x: 8, y: 3, name: '枯树桩', food: 0, capacity: 0 });
  assert.equal(canSprint(withObstacle, withObstacle.agent, -1, 0), null, '直线途中有固体障碍时不可疾奔');
  assert.ok(!choices(withObstacle, life).some(c => c.id === 'sprint_west'));

  // 精力恰好达到下限（10）时疾奔 2 格：成功拉开距离并令山猫扑空，中间格与落点均计入到访
  threatened.agent.energy = SPRINT_MIN_ENERGY;
  const escaped = advance(threatened, { type: 'sprint', dx: -1, dy: 0 }, '疾奔甩开山猫', life);
  assert.equal(escaped.world.agent.x, 7);
  assert.equal(escaped.world.agent.y, 3);
  assert.equal(escaped.world.agent.energy, SPRINT_MIN_ENERGY - sprintEnergyCost(life));
  assert.equal(escaped.world.visits['8,3'], 1, '疾奔途经格应计入到访');
  assert.equal(escaped.world.visits['7,3'], 1, '疾奔落点格应计入到访');
  assert.equal(escaped.event.effects?.predator, undefined, '疾奔离开蓄势范围不应被扑咬命中');
  assert.deepEqual(escaped.event.effects?.predatorMiss, { x: 9, y: 3 });
  assert.match(escaped.event.outcome, /^疾奔到 \(7, 3\)/);
  assert.equal(actionIdOf(escaped.event.action), 'sprint:west');
  assert.equal(eventFactInput(threatened, escaped.event, life).action, 'sprint:west');

  // 精力低于下限时既不提供疾奔选项，执行也会被规则拒绝
  const tired = structuredClone(threatened);
  tired.agent.energy = SPRINT_MIN_ENERGY - 1;
  assert.ok(!choices(tired, life).some(c => c.id.startsWith('sprint_')));
  assert.throws(() => advance(tired, { type: 'sprint', dx: -1, dy: 0 }, '力竭疾奔', life), /非法疾奔/);

  // 重伤危急时即便山猫暂未现身，也解锁疾奔并在 bodyState 客观提示庇护所方位
  const critical = structuredClone(calm);
  critical.agent.health = CRITICAL_HEALTH_AT - 5;
  assert.ok(choices(critical, life).some(c => c.id === 'sprint_west'));
  const body = describeBodyState(critical, life);
  assert.equal(body.healthLevel, 'critical');
  assert.equal(body.actionCosts.sprintEnergy, sprintEnergyCost(life));
  assert.match(body.summary, /体力危急\(20\/100\)/);
  assert.match(body.summary, /林间小屋.*西方向约 7 格/);
});

test('疾奔动作端到端接入 Store、Controller 日记投影与学习轨', async () => {
  const store = new Store(':memory:');
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 1;
  const world = openValley();
  world.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  store.initialize(world);

  const brain: Brain = {
    model: 'mock',
    decide: async () => ({
      action: { type: 'sprint', dx: -1, dy: 0 },
      choice: 'sprint_west',
      reason: '躲避扑击',
      model: 'mock',
      latencyMs: 1,
    }),
  };
  const controller = new WorldController(store, settings, brain);
  try {
    await controller.step();
    const snap = controller.snapshot();
    assert.equal(snap.world.agent.x, 7);
    assert.equal(snap.eventViews[0].actionType, 'sprint');
    assert.equal(snap.eventViews[0].actionLabel, '疾奔');
    assert.match(snap.eventViews[0].summary, /疾奔到 \(7, 3\)/);
    const learning = store.learning(snap.world);
    assert.equal(learning.recentMoves.length, 1);
    assert.deepEqual(learning.recentMoves[0].from, { x: 9, y: 3 });
    assert.deepEqual(learning.recentMoves[0].to, { x: 7, y: 3 });
  } finally {
    await controller.close();
    store.close();
  }
});

test('山猫致死判定修复：残血受脉冲连招、见血锁定或仅剩 1 HP 均正常致死，不再无限锁 1 血', () => {
  const life = { ...DEFAULT_SETTINGS.life, predators: 1 };

  // 1) 脉冲连招在受惊期已过期（startledUntilTick 失效）后击中残血小鹿（HP=11）：直接致死，不再锁血 1 点
  const pulseWounded = openValley();
  pulseWounded.tick = 236;
  pulseWounded.agent.health = 11;
  pulseWounded.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  const pulseKill = advancePredatorPulse(pulseWounded, life);
  assert.equal(pulseKill.changed, true);
  assert.equal(pulseKill.hit?.healthLoss, 11);
  assert.equal(pulseKill.world.agent.health, 0);
  assert.equal(pulseKill.world.dead, true);

  // 2) 仅剩 1 HP 的小鹿再次遭遇普通回合扑咬（哪怕已脱离受惊期且无锁定）：直接致死，修复 0 伤害死循环
  const oneHp = openValley();
  oneHp.agent.health = 1;
  oneHp.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  const oneHpKill = advance(oneHp, { type: 'explore' }, '残血滞留', life);
  assert.equal(oneHpKill.event.effects?.predator?.healthLoss, 1);
  assert.equal(oneHpKill.world.agent.health, 0);
  assert.equal(oneHpKill.world.dead, true);

  // 3) 见血锁定状态（lockTicks > 0）追杀重伤小鹿（HP=12），即便受惊窗口已过期也直接致死
  const bloodLocked = openValley();
  bloodLocked.agent.health = 12;
  bloodLocked.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70, lockTicks: 5 }];
  const lockedKill = advance(bloodLocked, { type: 'explore' }, '带伤滞留', life);
  assert.equal(lockedKill.event.effects?.predator?.healthLoss, 12);
  assert.equal(lockedKill.world.agent.health, 0);
  assert.equal(lockedKill.world.dead, true);
});

test('情境化自我信念检索：就地取食模式下过滤过时存粮信念，遇险时优先召回山猫与周边地点信念', async () => {
  const experience = new ExperienceStore();
  for (let i = 0; i < 8; i++) {
    experience.record({
      tick: i + 1,
      action: 'move:east',
      situation: { hunger: 30, energy: 70, condition: 'can_move', place: '草地' },
      effect: { hungerDelta: 2, energyDelta: -3, foodDelta: 0, conditionAfter: 'can_move', outcome: '移动' },
    });
  }
  const ids = experience.facts().map(f => f.id);
  const thinking = new ThinkingStore();
  thinking.syncFactIds(ids);

  // 模拟旧存档高置信度存粮信念 + 通用高置信度移动信念 + 较新的山猫与地点信念
  thinking.add({ statement: '移动不消耗随身食物，可以安心背着果子远行', basisFactIds: [ids[0]], confidence: 0.98 });
  thinking.add({ statement: '存粮满 3 份后可以继续储备背包食物', basisFactIds: [ids[1]], confidence: 0.96 });
  thinking.add({ statement: '白天在晴朗草地漫步较为舒适', basisFactIds: [ids[2]], confidence: 0.92 });
  thinking.add({ statement: '夜晚在松林越橘丛附近容易遇到山猫伏身扑击', basisFactIds: [ids[3]], confidence: 0.85, claim: { kind: 'avoid', place: '松林越橘丛' } });
  thinking.add({ statement: '体力危急时应优先返回橡树小屋避险休养', basisFactIds: [ids[4]], confidence: 0.82 });

  const picked = thinking.selfBeliefs(3, {
    canCarry: false,
    wildlifeActive: true,
    nearbyPlaces: new Set(['松林越橘丛']),
    daylight: 'night',
    lowHealth: true,
  });
  assert.equal(picked.length, 3);
  assert.ok(picked.every(b => !/随身食物|存粮|背包/.test(b.statement)), '不携带食物时应过滤旧的存粮/随身食物信念');
  assert.equal(picked[0].statement, '夜晚在松林越橘丛附近容易遇到山猫伏身扑击', '遇险且临近该地时应优先召回山猫与地点信念');
  assert.equal(picked[1].statement, '体力危急时应优先返回橡树小屋避险休养', '重伤时应优先召回危急避险信念');

  // 复核时修复了 updatedAt 排序，并把过时携带信念纳入待复核队列以便模型淘汰
  for (let i = 0; i < 4; i++) {
    thinking.add({ statement: `近期普通观察-${i}`, basisFactIds: [ids[5]], confidence: 0.7 });
  }
  const payloads: Array<Record<string, unknown>> = [];
  const fetcher = (async (_url: unknown, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    payloads.push(JSON.parse(body.messages[1].content));
    return new Response(JSON.stringify({
      choices: [{ finish_reason: 'stop', message: { content: JSON.stringify({ beliefs: [], review: [] }) } }],
    }));
  }) as typeof fetch;
  const model = { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible' as const, baseUrl: 'https://api.example.com', apiKey: 'test' };
  await reviewThinking(model, { experience, thinking, canCarry: false, fetcher, timeoutMs: 5000 });
  const reviewedStatements = (payloads[0].currentBeliefs as Array<{ statement: string }>).map(b => b.statement);
  assert.ok(reviewedStatements.some(s => s.includes('随身食物')), '就地取食模式下旧存粮信念应进入复核队列等待淘汰');
});

test('不携带食物模式下，MotivationStore.update 自动淘汰旧的存粮心愿，并在正式循环中注入情境信念', async () => {
  const motivation = new MotivationStore();
  const body = { hunger: 30, energy: 70, food: 0, health: 100 };
  motivation.add({ statement: '将存粮提高到 5', measure: { kind: 'food', target: 5 }, priority: 90 }, { tick: 1, body, visits: {}, exploreCount: 0 });
  motivation.add({ statement: '探索林地 2 次', measure: { kind: 'explore', count: 2 }, priority: 60 }, { tick: 1, body, visits: {}, exploreCount: 0 });

  const changed = motivation.update({ canCarry: false, tick: 2, body, visits: {}, exploreCount: 0 });
  assert.equal(changed.length, 1);
  assert.equal(motivation.desires('active', undefined, true).map(d => d.measure.kind).includes('food'), false, '旧存粮心愿应被置为 abandoned');
  assert.equal(motivation.desires('abandoned').length, 1);
  assert.equal(motivation.selfDesires(3, undefined, false).length, 1);

  // 端到端验证 runtime.tick 传入情境化信念（屏蔽旧存粮信念，保留山猫信念）
  const store = new Store(':memory:');
  const settings = structuredClone(DEFAULT_SETTINGS);
  settings.life.maxCarryFood = 0;
  settings.life.predators = 1;
  settings.memory.experience.enabled = true;
  settings.thinking.enabled = true;
  settings.thinking.everyTicks = 99;
  settings.thinking.maxBeliefsInPrompt = 1;
  const world = openValley();
  world.predators = [{ x: 10, y: 3, mode: 'stalk', waypoint: 0, cooldown: 0, stamina: 100, hunger: 70 }];
  store.initialize(world);

  const exp = new ExperienceStore();
  const f1 = exp.record({ tick: 1, action: 'rest', situation: { hunger: 20, energy: 60, condition: 'can_move', place: '草地' }, effect: { hungerDelta: 2, energyDelta: 15, foodDelta: 0, conditionAfter: 'can_move', outcome: '休息' } });
  const thinking = new ThinkingStore();
  thinking.syncFactIds([f1.id]);
  thinking.add({ statement: '移动不消耗随身食物', basisFactIds: [f1.id], confidence: 0.99 });
  thinking.add({ statement: '面对山猫蓄势时应迅速拉开距离', basisFactIds: [f1.id], confidence: 0.75 });

  let offeredBeliefs: string[] = [];
  const brain: Brain = {
    model: 'mock',
    decide: async (_w, _m, _s, _e, _l, _h, beliefs = []) => {
      offeredBeliefs = [...beliefs];
      return { action: { type: 'sprint', dx: -1, dy: 0 }, choice: 'sprint_west', reason: '拉开距离', model: 'mock', latencyMs: 1 };
    },
  };
  await tick(store, { brain, settings, experience: exp, thinking, skipReflection: true });
  assert.deepEqual(offeredBeliefs, ['面对山猫蓄势时应迅速拉开距离']);
  store.close();
});
