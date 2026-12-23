import { test } from 'node:test';
import assert from 'node:assert/strict';
import { OllamaBrain, decisionRequest, compactDecisionRequest } from '../src/agent/brain.ts';
import { initialWorld } from '../src/world/world.ts';
import { Store } from '../src/storage/store.ts';
import { tick } from '../src/app/runtime.ts';

const response = (content: unknown, extra = {}) => (async () => new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify(content) }, ...extra }))) as typeof fetch;

test('模型只看到近处环境和检索出的记忆，不泄漏远处资源', () => {
  const world = initialWorld();
  const request = decisionRequest(world, []);
  assert.equal(request.messages[0].role, 'system');
  assert.equal(request.messages[1].role, 'user');
  const context = JSON.parse(request.messages[1].content);
  assert.ok(!context.observation.nearby.some((p: {name:string}) => p.name === '浆果丛'));
  assert.ok(!request.messages[1].content.includes('苹果树'));
  const memory = { id: 'event:3', tick: 3, x: 0, y: 2, place: '浆果丛', foodRemaining: 2, text: '发现浆果' };
  assert.deepEqual(JSON.parse(decisionRequest(world, [memory]).messages[1].content).memories, [{ ...memory, nextAction: 'west' }]);
});

test('空地点的记忆仅为事实，不会附带重复探索或返回该地的指令', () => {
  const world = initialWorld();
  const memories = [
    { id: 'event:1', tick: 1, x: world.agent.x, y: world.agent.y, place: '草地', foodRemaining: 0, text: '没有找到食物' },
    { id: 'event:2', tick: 2, x: 0, y: 2, place: '草地', foodRemaining: 0, text: '没有找到食物' },
  ];
  const payload = JSON.parse(decisionRequest(world, memories).messages[1].content);
  assert.deepEqual(payload.memories, memories);
  assert.ok(payload.observation.choices.some((c: {id:string}) => c.id === 'explore'));
  assert.ok(payload.observation.choices.some((c: {id:string}) => c.id === 'west'));
});

test('精简提示中的经历描述来自实际状态，资源恢复后仍提供眼前食物与合法探索', () => {
  const world = initialWorld(); world.tick = 60;
  world.agent.x = 0; world.agent.y = 2;
  const before = { ...world.agent, energy: 80, food: 0 };
  const after = { ...before, energy: 75 };
  const payload = JSON.parse(compactDecisionRequest(world, [], { experiences: [
    { tick: 59, action: { type: 'explore' }, outcome: '探索浆果丛，没有找到食物', before, after },
  ], learning: { goal: null, recentMoves: [], immediateReversals: 0, facts: [
    { x: 0, y: 2, attempts: 1, emptyAttempts: 1, foodCollected: 0, energySpent: 5, firstTick: 59, lastTick: 59, lastFoodRemaining: 0 },
  ] } }).messages[1].content);
  assert.match(payload.lastExperienceInWords, /第59步.*食物从0变为0，精力从80变为75/);
  assert.equal(payload.observation.nearby.find((p: any) => p.x === 0 && p.y === 2).food, 3);
  assert.ok(payload.observation.choices.some((c: any) => c.id === 'explore'));
  assert.equal(payload.explorationFacts[0].emptyAttempts, 1);
  const noHistory = JSON.parse(compactDecisionRequest(initialWorld(), []).messages[1].content);
  assert.equal(noHistory.lastExperienceInWords, '尚无可提供的行动经历。');
});

test('合法动作可解析；幻造动作、多余字段、截断响应均拒绝', async () => {
  const world = initialWorld();
  const ok = new OllamaBrain({ fetcher: response({ choice: 'west' }) });
  assert.deepEqual((await ok.decide(world, [])).action, { type: 'move', dx: -1, dy: 0 });
  for (const output of [
    { choice: 'teleport', reason: '飞过去', memoryIds: [] },
    { choice: 'west', reason: '凭空记忆', memoryIds: ['event:999'] },
    null,
  ]) await assert.rejects(() => new OllamaBrain({ fetcher: response(output) }).decide(world, []));
  await assert.rejects(() => new OllamaBrain({ fetcher: response({}, { done_reason: 'length' }) }).decide(world, []), /不完整/);
});

test('请求超时会中止等待', async () => {
  const fetcher = (async (_url: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('test timeout failed')), 200);
    init.signal!.addEventListener('abort', () => { clearTimeout(timeout); reject(init.signal!.reason); }, { once: true });
  })) as typeof fetch;
  await assert.rejects(() => new OllamaBrain({ timeoutMs: 10, fetcher }).decide(initialWorld(), []), { name: 'TimeoutError' });
});

test('偶发推理失败自动重试一次；中止信号不做重试', async () => {
  const world = initialWorld();
  let calls = 0;
  const flaky = (async () => {
    calls += 1;
    if (calls === 1) return new Response(JSON.stringify({ done: false, error: '偶发错误' }), { status: 500 });
    return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: JSON.stringify({ choice: 'explore' }) } }));
  }) as typeof fetch;
  const decision = await new OllamaBrain({ fetcher: flaky, timeoutMs: 5000 }).decide(world, []);
  assert.equal(calls, 2);
  assert.equal(decision.choice, 'explore');
  // 两次都失败才交给上层
  let attempts = 0;
  const alwaysFails = (async () => { attempts += 1; return new Response('{"error":"服务不可用"}', { status: 503 }); }) as typeof fetch;
  await assert.rejects(() => new OllamaBrain({ fetcher: alwaysFails, timeoutMs: 5000 }).decide(world, []), /服务不可用/);
  assert.equal(attempts, 2);
  // 已中止的请求不重试
  let abortedCalls = 0;
  const aborting = (async () => { abortedCalls += 1; throw new Error('stopped'); }) as typeof fetch;
  await assert.rejects(() => new OllamaBrain({ fetcher: aborting, timeoutMs: 5000 }).decide(world, [], AbortSignal.abort()));
  assert.equal(abortedCalls, 1);
});

test('推理失败明确接管；严格模式与停止信号不写入新状态', async () => {
  const store = new Store(':memory:'); store.initialize();
  const brain = new OllamaBrain({ fetcher: response({}, { error: '模型不可用' }) });
  try {
    const result = await tick(store, { brain });
    assert.equal(result.event.cognition?.source, 'fallback');
    assert.equal(result.event.cognition?.error, '模型不可用');
    assert.equal(store.load()?.tick, 1);
    await assert.rejects(() => tick(store, { brain, strict: true }));
    assert.equal(store.load()?.tick, 1);
    await assert.rejects(() => tick(store, { signal: AbortSignal.abort() }));
    assert.equal(store.load()?.tick, 1);
  } finally { store.close(); }
});

test('模型动作和决策记录原子保存', async () => {
  const store = new Store(':memory:'); store.initialize();
  try {
    const brain = new OllamaBrain({ fetcher: response({ choice: 'explore', goal: 'none' }) });
    const result = await tick(store, { brain, strict: true });
    assert.equal(result.event.cognition?.source, 'ollama');
    assert.deepEqual(store.recentEvents()[0], result.event);
    assert.equal(store.recall(result.world)[0].place, '小屋');
  } finally { store.close(); }
});

test('经验线索进入提示词；未提供时不出现该字段', async () => {
  const world = initialWorld();
  const without = JSON.parse(decisionRequest(world, []).messages[1].content);
  assert.equal(without.experienceHints, undefined);
  const hints = [
    { action: 'explore', text: '在小屋，可以移动、饥饿 50–74、精力 50–74 时，explore：观察到 2 次（饥饿+2，精力-5，食物+0，之后可以移动）' },
    { action: 'rest', text: '在小屋，可以移动、饥饿 50–74、精力 50–74 时，rest：观察到 1 次（饥饿+2，精力+15，食物+0，之后可以移动）' },
  ];
  const req = decisionRequest(world, [], { experienceHints: hints });
  const payload = JSON.parse(req.messages[1].content);
  assert.deepEqual(payload.experienceHints, hints);
  assert.match(req.messages[0].content, /experienceHints/);
  assert.match(req.messages[0].content, /不限制/);
});

test('默认模型请求携带自我判断，空判断时省略 user 字段且 system 前缀保持字节稳定', async () => {
  const requests: { system: string; user: { selfBeliefs?: string[] } }[] = [];
  const fetcher: typeof fetch = async (_url, init) => {
    const body = JSON.parse(init?.body as string);
    requests.push({ system: body.messages[0].content, user: JSON.parse(body.messages[1].content) });
    return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"rest"}' } }));
  };
  const brain = new OllamaBrain({ fetcher });
  const world = initialWorld();
  const beliefs = ['空的浆果丛过一阵可能恢复', '饿的时候应该留意池塘附近'];
  await brain.decide(world, [], undefined, [], undefined, [], beliefs);
  await brain.decide(world, []);

  assert.deepEqual(requests[0].user.selfBeliefs, beliefs);
  assert.match(requests[0].system, /selfBeliefs/);
  assert.equal(requests[1].user.selfBeliefs, undefined);
  assert.equal(requests[0].system, requests[1].system, '连续步的 system 前缀必须字节一致以命中前缀缓存');
});

test('目标巡航：已选目标后途中不逐格调用模型，达到上限或身体变累才唤醒模型', async () => {
  const { ModelBrain } = await import('../src/agent/brain.ts');
  const { advance } = await import('../src/world/world.ts');
  const { DEFAULT_SETTINGS } = await import('../src/config/settings.ts');
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 6 };
  const make = () => initialWorld({ width: 12, height: 3, places: [{ x: 6, y: 1, name: '远处果丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 20, energy: 80, curiosity: 10, food: 0 } });
  const goal = { x: 6, y: 1, selectedAt: 0, source: 'ollama' as const, stalledMoves: 0, bestDistance: 5, purpose: 'forage' as const };
  const learning = { facts: [], recentMoves: [], immediateReversals: 0, goal };
  let calls = 0;
  const fetcher = (async () => { calls++; return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"intent":"continue"}' } })); }) as typeof fetch;
  const brain = new ModelBrain({ life, fetcher, cruiseSteps: 2 });
  let world = make();
  const step = async () => {
    const d = await brain.decide(world, [], undefined, [], learning, [], [], [], [], new Map());
    world = advance(world, d.action, d.reason, life).world;
    return d;
  };
  const d1 = await step(); const d2 = await step();
  assert.equal(calls, 0);
  assert.ok(d1.cruise && d2.cruise);
  assert.equal(world.agent.x, 3);
  const d3 = await step();
  assert.equal(calls, 1, '达到连续巡航上限后交回模型');
  assert.ok(!d3.cruise);
  const d4 = await step();
  assert.equal(calls, 1);
  assert.ok(d4.cruise, '模型决策后可重新开始新一轮巡航');

  // 精力降到疲惫线以下：不巡航，交给模型
  const tired = new ModelBrain({ life, fetcher, cruiseSteps: 4 });
  const w2 = make(); w2.agent.energy = life.tiredAt;
  calls = 0;
  const d5 = await tired.decide(w2, [], undefined, [], learning, [], [], [], [], new Map());
  assert.equal(calls, 1);
  assert.ok(!d5.cruise);

  // 默认关闭（cruiseSteps=0）时行为与旧版一致
  const off = new ModelBrain({ life, fetcher });
  calls = 0;
  await off.decide(make(), [], undefined, [], learning, [], [], [], [], new Map());
  assert.equal(calls, 1);
});

test('刚发生原路折返时在自由探索候选标签中标注折返方向且不删减合法动作', () => {
  const world = initialWorld();
  const payload = JSON.parse(decisionRequest(world, [], {
    learning: {
      facts: [],
      immediateReversals: 1,
      goal: null,
      recentMoves: [{ tick: 1, from: { x: world.agent.x + 1, y: world.agent.y }, to: { x: world.agent.x, y: world.agent.y }, source: 'ollama' }],
    },
  }).messages[1].content);
  const east = payload.observation.choices.find((c: { id: string; label: string }) => c.id === 'east');
  assert.ok(east);
  assert.match(east.label, /刚从该格折返/);
});

test('阶段一：云端与本地决策使用同一份 system+user 消息结构，且远处草动不误打断巡航、近距山猫目击立刻唤醒模型', async () => {
  const { ModelBrain } = await import('../src/agent/brain.ts');
  const { DEFAULT_SETTINGS } = await import('../src/config/settings.ts');
  const world = initialWorld({
    width: 12, height: 3,
    places: [{ x: 6, y: 1, name: '远处果丛', food: 2, capacity: 2 }],
    agent: { name: '小鹿', x: 1, y: 1, hunger: 20, energy: 80, curiosity: 10, food: 0 },
  });
  const sent: Array<Array<{ role: string; content: string }>> = [];
  const mkFetcher = (cloud: boolean): typeof fetch => async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? '{}'));
    sent.push(body.messages);
    return new Response(JSON.stringify(cloud
      ? { choices: [{ finish_reason: 'stop', message: { content: '{"choice":"east"}' } }] }
      : { done: true, done_reason: 'stop', message: { content: '{"choice":"east"}' } }));
  };
  const localBrain = new ModelBrain({ modelConfig: { ...DEFAULT_SETTINGS.model, provider: 'ollama' }, fetcher: mkFetcher(false) });
  const cloudBrain = new ModelBrain({ modelConfig: { ...DEFAULT_SETTINGS.model, provider: 'openai-compatible', baseUrl: 'https://api.example.com', apiKey: 'k' }, fetcher: mkFetcher(true) });
  await localBrain.decide(world, []);
  await cloudBrain.decide(world, []);
  assert.deepEqual(sent[0], sent[1], '云端与本地应发出字节一致的 [system, user] messages');

  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 6, predators: 1 };
  const goal = { x: 6, y: 1, selectedAt: 0, source: 'ollama' as const, stalledMoves: 0, bestDistance: 5, purpose: 'forage' as const };
  const learning = { facts: [], recentMoves: [], immediateReversals: 0, goal };
  let calls = 0;
  const cruiseBrain = new ModelBrain({
    life, cruiseSteps: 3,
    fetcher: (async () => { calls++; return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"west"}' } })); }) as typeof fetch,
  });
  const distantLynx = structuredClone(world);
  distantLynx.environment = { season: 'spring', daylight: 'night', weather: 'clear', cottageLampOn: false, manualOverride: true };
  distantLynx.predators = [{ x: 5, y: 1, mode: 'watch', waypoint: 0, cooldown: 0, steppedAtTick: 0 }]; // 夜间 4 格开外：看不见，仅听见草叶窸窣
  const dFar = await cruiseBrain.decide(distantLynx, [], undefined, [], learning, [], [], [], [], new Map());
  assert.equal(calls, 0, '远处草叶窸窣不应打断巡航');
  assert.ok(dFar.cruise);

  const nearLynx = structuredClone(world);
  nearLynx.predators = [{ x: 3, y: 1, mode: 'stalk', waypoint: 0, cooldown: 0 }]; // 日间 2 格内：明确目击
  const dNear = await cruiseBrain.decide(nearLynx, [], undefined, [], learning, [], [], [], [], new Map());
  assert.equal(calls, 1, '近距山猫目击必须立刻打断巡航并唤醒模型');
  assert.ok(!dNear.cruise);
});

test('疾奔与单步同轴折返同时标注 move 与 sprint 选项；已知险地目标禁止巡航并透出 observedDamage', async () => {
  const { ModelBrain } = await import('../src/agent/brain.ts');
  const { isImmediateAxisReversal } = await import('../src/agent/learning.ts');
  const { DEFAULT_SETTINGS } = await import('../src/config/settings.ts');

  // 1) 单一真相源 isImmediateAxisReversal 覆盖 sprint<->sprint 与 sprint<->move 同轴往返
  assert.equal(
    isImmediateAxisReversal(
      { tick: 10, from: { x: 9, y: 5 }, to: { x: 11, y: 5 } },
      { tick: 11, from: { x: 11, y: 5 }, to: { x: 9, y: 5 } },
    ),
    true,
  );
  assert.equal(
    isImmediateAxisReversal(
      { tick: 10, from: { x: 9, y: 5 }, to: { x: 11, y: 5 } },
      { tick: 11, from: { x: 11, y: 5 }, to: { x: 10, y: 5 } },
    ),
    true,
  );
  assert.equal(
    isImmediateAxisReversal(
      { tick: 10, from: { x: 9, y: 5 }, to: { x: 11, y: 5 } },
      { tick: 12, from: { x: 11, y: 5 }, to: { x: 9, y: 5 } },
    ),
    false,
  );

  // 2) 连续疾奔折返后，east 与 sprint_east 均标注连续折返提醒；相邻已知险地标注再入/途经受损，未踩过险地绝不泄漏
  const world = initialWorld({
    width: 14,
    height: 7,
    places: [
      { x: 9, y: 3, name: '已知扣血莓丛', food: 2, capacity: 2, hazard: { energy: 4, health: 6 } },
      { x: 7, y: 3, name: '未知暗坑莓丛', food: 2, capacity: 2, hazard: { energy: 4, health: 6 } },
    ],
    agent: { name: '小鹿', x: 8, y: 3, hunger: 50, energy: 60, curiosity: 20, food: 0, health: 40 },
  });
  world.startledUntilTick = world.tick + 2; // 激活 sprint_* 候选
  const damage = new Map([['9,3', { tick: 5, extraHunger: 0, energyLoss: 4, healthLoss: 6 }]]);
  const goal = { x: 9, y: 3, selectedAt: 8, source: 'ollama' as const, stalledMoves: 0, bestDistance: 1 };
  const learning = {
    facts: [],
    immediateReversals: 2,
    goal,
    recentMoves: [
      { tick: 9, from: { x: 8, y: 3 }, to: { x: 10, y: 3 }, source: 'ollama' },
      { tick: 10, from: { x: 10, y: 3 }, to: { x: 8, y: 3 }, source: 'ollama' },
    ],
  };
  const payload = JSON.parse(decisionRequest(world, [], {
    life: { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, visionRadius: 3 },
    learning,
    damage,
  }).messages[1].content);

  const east = payload.observation.choices.find((c: { id: string; label: string }) => c.id === 'east');
  const sprintEast = payload.observation.choices.find((c: { id: string; label: string }) => c.id === 'sprint_east');
  const west = payload.observation.choices.find((c: { id: string; label: string }) => c.id === 'west');
  assert.match(east.label, /已连续折返 2 次.*刚从该格折返/);
  assert.match(sprintEast.label, /已连续折返 2 次.*刚从该格折返/);
  assert.match(east.label, /曾在此受危害：健康-6、精力-4，再入将再次受损/);
  assert.match(sprintEast.label, /曾在此受危害：健康-6、精力-4，途经或落脚将再次受损/);
  assert.doesNotMatch(west.label, /受危害|险地/, '从未踩过的未知险地绝不能泄密');
  assert.equal(payload.learning.goal.observedDamage, '健康-6、精力-4');

  // 3) 若 goal 本身是已知险地，tryCruise 即使距目标还有多格也绝不盲目巡航逼近，立即交回模型自主思考
  const farFromHazard = structuredClone(world);
  farFromHazard.agent.x = 5;
  farFromHazard.startledUntilTick = 0;
  let calls = 0;
  const brain = new ModelBrain({
    life: { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, visionRadius: 4, predators: 0 },
    cruiseSteps: 4,
    fetcher: (async () => {
      calls++;
      return new Response(JSON.stringify({ done: true, done_reason: 'stop', message: { content: '{"choice":"north"}' } }));
    }) as typeof fetch,
  });
  const dec = await brain.decide(farFromHazard, [], undefined, [], { ...learning, immediateReversals: 0 }, [], [], [], [], damage);
  assert.equal(calls, 1, 'goal 为已知险地时绝不自动巡航靠近，必须交回模型思考');
  assert.ok(!dec.cruise);
});
