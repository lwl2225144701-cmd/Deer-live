import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, applyVisitorAction, initialWorld } from '../src/world/world.ts';
import { Store } from '../src/storage/store.ts';
import { ExperienceStore } from '../src/experience/store.ts';
import { ThinkingStore } from '../src/thinking/store.ts';
import { CalibrationStore } from '../src/calibration/store.ts';
import { MotivationStore } from '../src/motivation/store.ts';
import { createLifeSession } from '../src/app/session.ts';
import { tick } from '../src/app/runtime.ts';
import type { Brain } from '../src/agent/brain.ts';
import { DefaultSylvaAgent, type SylvaTransitionRecord } from '../src/agent/sylva-agent.ts';
import {
  EmptyTileTracker,
  isEmptyExplore,
  isValidFoodSniff,
  scoreStepEvent,
} from '../src/evaluation/step-scorer.ts';
import {
  buildPhase0Suite,
  evaluateFullStackSuite,
  formatBaselineMarkdown,
} from '../src/evaluation/joint-benchmark.ts';

test('Phase 0 单步评分严格区分零携带有效嗅闻、空探索、野果进食与访客留果，且 EmptyTileTracker 按窗口过期与重生清除', () => {
  const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const };
  const base = initialWorld({
    width: 8,
    height: 6,
    places: [
      { x: 2, y: 2, name: '林间浆果丛', food: 2, capacity: 2, foodKind: 'summer_berry' },
      { x: 3, y: 2, name: '空草坡', food: 0, capacity: 1 },
    ],
    agent: { name: '小鹿', x: 2, y: 2, hunger: 55, energy: 75, curiosity: 40, food: 0, health: 100 },
  });

  // 1) 零携带有效嗅闻发现食物 -> explore_sniff_food（不再误判为 empty_explore）
  const sniff = advance(base, { type: 'explore' }, '嗅闻浆果', life);
  assert.equal(isValidFoodSniff(sniff.event), true);
  assert.equal(isEmptyExplore(sniff.event), false);
  const sniffScore = scoreStepEvent(sniff.event, new Set(['2,2']), new Set());
  assert.equal(sniffScore.tag, 'explore_sniff_food');
  assert.equal(sniffScore.category, 'sniff_food');
  assert.ok(sniffScore.reward > 0, `有效嗅闻应获正分，实得 ${sniffScore.reward}`);

  // 2) 野果就地进食 -> eat_wild_relief
  const wildEat = advance(sniff.world, { type: 'eat' }, '吃野果', life);
  const wildScore = scoreStepEvent(wildEat.event, new Set(['2,2']), new Set());
  assert.equal(wildScore.tag, 'eat_wild_relief');
  assert.equal(wildScore.category, 'forage_wild');
  assert.equal(wildScore.mealSource, 'wild');
  assert.ok(wildScore.reward > sniffScore.reward);

  // 3) 访客留果进食 -> eat_visitor_relief
  const withVisitor = applyVisitorAction(
    initialWorld({
      width: 8,
      height: 6,
      places: [{ x: 2, y: 2, name: '小屋草地', food: 0, capacity: 0 }],
      agent: { name: '小鹿', x: 2, y: 2, hunger: 55, energy: 75, curiosity: 40, food: 0, health: 100 },
    }),
    { type: 'offer-food', x: 2, y: 2 },
  );
  const visitorEat = advance(withVisitor, { type: 'eat' }, '吃访客留果', life);
  const visitorScore = scoreStepEvent(visitorEat.event, new Set(['2,2']), new Set());
  assert.equal(visitorScore.tag, 'eat_visitor_relief');
  assert.equal(visitorScore.category, 'forage_visitor');
  assert.equal(visitorScore.mealSource, 'visitor');
  assert.ok(visitorScore.reward > 0);

  // 4) 真正空探索 -> empty_explore，且 EmptyTileTracker 滑动过期 + 发现食物立即清除
  const onEmpty = initialWorld({
    width: 8,
    height: 6,
    places: [{ x: 3, y: 2, name: '空草坡', food: 0, capacity: 1 }],
    agent: { name: '小鹿', x: 3, y: 2, hunger: 55, energy: 75, curiosity: 40, food: 0, health: 100 },
  });
  const emptyExp = advance(onEmpty, { type: 'explore' }, '空嗅闻', life);
  assert.equal(isEmptyExplore(emptyExp.event), true);
  assert.equal(isValidFoodSniff(emptyExp.event), false);
  const emptyScore = scoreStepEvent(emptyExp.event, new Set(['3,2']), new Set());
  assert.equal(emptyScore.tag, 'empty_explore');
  assert.ok(emptyScore.reward < 0);

  const tracker = new EmptyTileTracker(10);
  tracker.observeEvent(emptyExp.event);
  assert.equal(tracker.has('3,2', emptyExp.event.tick), true);
  assert.equal(tracker.has('3,2', emptyExp.event.tick + 10), true);
  assert.equal(tracker.has('3,2', emptyExp.event.tick + 11), false, '超过滑动窗口后空地标记必须自动过期');

  // 窗口内重新观察到食物时立即清除空地标记
  tracker.markEmpty('2,2', 5);
  assert.equal(tracker.has('2,2', 6), true);
  tracker.observeEvent({ ...sniff.event, tick: 7 });
  assert.equal(tracker.has('2,2', 7), false, '重新发现食物后必须立即清除该格空地标记');
});

test('Phase 0 事件溯源元信息（saveId / worldVersion / actionSource）稳定持久化，林栖 SylvaAgent facade 与旧路径行为完全等价', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase0-sylva-'));
  try {
    const dbPath = join(dir, 'deer.sqlite');
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.storage.path = dbPath;
    settings.memory.experience.path = join(dir, 'experience.json');
    settings.thinking.path = join(dir, 'thinking.json');
    settings.calibration.path = join(dir, 'calibration.json');
    settings.motivation.path = join(dir, 'motivation.json');
    settings.thinking.metaPath = '';
    settings.life.predators = 0;

    // 1) 重开同一存档必须稳定复现完全相同的 saveId
    const s1 = createLifeSession(settings, { withBrain: false });
    const id1 = s1.saveId;
    assert.match(id1, /^save_[0-9a-f]{12}$/);
    assert.equal(s1.agent.snapshot().archetype, 'SylvaAgent');
    s1.close();

    const s2 = createLifeSession(settings, { withBrain: false });
    assert.equal(s2.saveId, id1, '重复打开同一存档必须返回完全一致的 saveId');
    s2.close();

    // 2) SylvaAgent facade 与旧直调路径零行为漂移对比 + 接收 TransitionRecord
    const makeMockBrain = (): Brain => ({
      model: 'mock-phase0',
      async decide() {
        return { action: { type: 'move', dx: 1, dy: 0 }, choice: 'east', reason: '向东试步', model: 'mock-phase0', latencyMs: 1 };
      },
    });

    const storeDirect = new Store(':memory:', { saveId: 'same-save' });
    const storeFacade = new Store(':memory:', { saveId: 'same-save' });
    const seed = initialWorld(settings.initialWorld);
    storeDirect.initialize(seed);
    storeFacade.initialize(seed);

    const expDirect = new ExperienceStore();
    const expFacade = new ExperienceStore();
    const observedTransitions: SylvaTransitionRecord[] = [];
    const agent = new DefaultSylvaAgent({
      id: 'sylva:same-save',
      settings,
      brain: makeMockBrain(),
      experience: expFacade,
      worldModel: {
        version: 'shadow-stub',
        observeTransition(tr) { observedTransitions.push(tr); },
        view() { return { mode: 'shadow', count: observedTransitions.length }; },
      },
    });

    const obs = agent.observe(seed);
    assert.equal(obs.perceived.self.x, seed.agent.x);
    assert.ok(obs.bodyState.summary.length > 0);

    const resDirect = await tick(storeDirect, {
      brain: makeMockBrain(),
      settings,
      experience: expDirect,
      skipReflection: true,
      strict: true,
    });
    const resFacade = await tick(storeFacade, {
      agent,
      settings,
      experience: expFacade,
      skipReflection: true,
      strict: true,
    });

    assert.deepEqual(resFacade.world, resDirect.world, 'SylvaAgent facade 推进后的世界状态必须与旧路径逐字段一致');
    assert.equal(resFacade.event.saveId, 'same-save');
    assert.equal(resFacade.event.worldVersion, 2);
    assert.equal(resFacade.event.actionSource, 'ollama');
    assert.deepEqual(storeFacade.recentEvents()[0], resFacade.event);
    assert.equal(observedTransitions.length, 1);
    assert.equal(observedTransitions[0]!.saveId, 'same-save');
    assert.equal(observedTransitions[0]!.worldVersion, 2);
    assert.equal(observedTransitions[0]!.actionSource, 'ollama');
    assert.equal(agent.snapshot().adaptationView.transitionsObserved, 1);
    assert.deepEqual(agent.snapshot().worldModelView, { mode: 'shadow', count: 1 });

    storeDirect.close();
    storeFacade.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 0 完整心智栈联合评测可严格复现并输出多 seed 均值、方差与失败分布', async () => {
  const specs = buildPhase0Suite(12, 3);
  const run1 = await evaluateFullStackSuite(specs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    enableClock: true,
    enableReflection: false,
    concurrency: 2,
  });
  const run2 = await evaluateFullStackSuite(specs, {
    baseSettings: DEFAULT_SETTINGS,
    mode: 'rule',
    enableClock: true,
    enableReflection: false,
    concurrency: 2,
  });

  assert.equal(run1.episodes, 3);
  assert.equal(run1.agentArchetype, 'SylvaAgent');
  assert.equal(run1.reproducibilityHash, run2.reproducibilityHash, '相同配置与多 seed 重复运行必须产生完全一致的复现指纹');
  assert.deepEqual(run1.scoreStats, run2.scoreStats);
  assert.deepEqual(run1.safety.deathCauses, run2.safety.deathCauses);
  assert.equal(typeof run1.scoreStats.variance, 'number');
  assert.equal(typeof run1.scoreStats.std, 'number');
  assert.ok(run1.cognition.meanExperienceFacts > 0, '联合评测必须真实驱动经验栈沉淀事实');
  assert.equal(run1.traces.every(t => t.saveId.startsWith('joint_')), true);

  const md = formatBaselineMarkdown(run1);
  assert.match(md, /林栖 SylvaAgent/);
  assert.match(md, /方差/);
  assert.match(md, /失败分布/);
  assert.match(md, /野果/);
  assert.match(md, /访客留果/);
});
