import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { DEFAULT_SETTINGS } from '../src/config/settings.ts';
import { advance, ensureWorldClock, initialWorld } from '../src/world/world.ts';
import { Store } from '../src/storage/store.ts';
import { MetaBeliefStore } from '../src/thinking/meta-store.ts';
import { createLifeSession } from '../src/app/session.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../src/world-model/tree-model.ts';
import type { TransitionDataset } from '../src/world-model/types.ts';
import { buildInitialSkillCatalog } from '../src/skills/catalog.ts';
import type { SkillCard } from '../src/skills/types.ts';
import { PredictiveSelfModel } from '../src/self-model/model.ts';
import {
  auditCrossLifeCleanliness,
  exportCrossLifeBundle,
  loadCrossLifeBundle,
  materializeInheritedStack,
  saveCrossLifeBundle,
} from '../src/adaptation/inheritance.ts';
import { defaultAdaptationGateSuite, OnlineAdaptationEngine } from '../src/adaptation/engine.ts';
import { autoEvolveFromNewSavesIfNeeded } from '../src/adaptation/auto-evolve.ts';

test('Phase 5 跨生命白名单传承与防污染审计：仅迁移语义/技能/模型，严格拦截坐标、非活跃技能与原始记忆污染', () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase5-inherit-'));
  try {
    const activeSkills = buildInitialSkillCatalog({ initialStatus: 'active' });
    const retiredSkill: SkillCard = {
      ...structuredClone(activeSkills[0]!),
      id: 'retired_should_not_migrate',
      status: 'retired',
    };
    const metaBeliefs = [
      {
        id: 'meta_clean',
        statement: '山猫近逼时向开阔腹地疾奔，不退入边角。',
        triggers: ['wildlife' as const],
        category: 'predator_escape' as const,
        confidence: 0.93,
        generation: 3,
        evidenceSummary: '',
        sourceCases: ['save_old_123:tick42'],
        status: 'active' as const,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
      {
        id: 'meta_polluted_coord',
        statement: '坐标 (4, 2) 处有泥沼，不要去。',
        triggers: ['hazard' as const],
        category: 'hazard_escape' as const,
        confidence: 0.8,
        generation: 1,
        evidenceSummary: '',
        status: 'active' as const,
        createdAt: '2026-12-24T00:00:00.000Z',
        updatedAt: '2026-12-24T00:00:00.000Z',
      },
    ];
    const selfModel = new PredictiveSelfModel();

    const bundle = exportCrossLifeBundle({
      generation: 2,
      sourceSaveIds: ['old_save_01'],
      skills: [...activeSkills, retiredSkill],
      metaBeliefs,
      selfModel,
    });

    // 导出自动过滤退役技能与含坐标污染法则，并剥离旧局 sourceCases
    assert.equal(bundle.whitelist.skills.length, 6);
    assert.equal(bundle.whitelist.metaBeliefs.length, 1);
    assert.equal(bundle.whitelist.metaBeliefs[0]!.id, 'meta_clean');
    assert.equal(bundle.whitelist.metaBeliefs[0]!.sourceCases, undefined);

    const cleanAudit = auditCrossLifeCleanliness(bundle);
    assert.equal(cleanAudit.clean, true);
    assert.equal(cleanAudit.transferred.activeSkills, 6);
    assert.equal(cleanAudit.transferred.metaBeliefs, 1);

    // 蓄意注入污染字段必须被防污染审计拒绝保存与加载
    const polluted = structuredClone(bundle) as unknown as Record<string, unknown>;
    polluted.facts = [{ tick: 1, x: 4, y: 2 }];
    const badAudit = auditCrossLifeCleanliness(polluted as unknown as typeof bundle);
    assert.equal(badAudit.clean, false);
    assert.ok(badAudit.violations.some(v => v.includes('facts')));
    assert.throws(() => saveCrossLifeBundle(polluted as unknown as typeof bundle, join(dir, 'bad.json')), /防污染审计/);

    // 合法传承包持久化与全新一生实例化：旧局瞬态观测与已知险地坐标必须为零
    const cleanPath = join(dir, 'inheritance-bundle.json');
    saveCrossLifeBundle(bundle, cleanPath);
    const loaded = loadCrossLifeBundle(cleanPath)!;
    const stack = materializeInheritedStack(loaded, DEFAULT_SETTINGS, { withBrain: false });
    assert.equal(stack.generation, 2);
    assert.equal(stack.skillLibrary?.activeCount(), 6);
    assert.equal(stack.selfModel?.view().recentSurprises.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 5 在线适应八项晋升门禁：正向候选晋升、退化补丁拦截、版本回滚及 createLifeSession 自动装配全栈', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase5-adapt-'));
  try {
    const registryPath = join(dir, 'registry.json');
    const bundlePath = join(dir, 'inheritance-bundle.json');
    const modelPath = resolve('data/world-model/ensemble-tree-v1.json');
    const datasetPath = resolve('data/world-model/transitions.json');
    const metaPath = resolve('data/mind-rsi/best-mind.json');

    const baseWm = existsSync(modelPath)
      ? EnsembleTreeWorldModel.fromJSON(JSON.parse(readFileSync(modelPath, 'utf8')) as SerializedEnsembleTreeModel)
      : null;
    const sampleTransitions = existsSync(datasetPath)
      ? (JSON.parse(readFileSync(datasetPath, 'utf8')) as TransitionDataset).transitions.slice(0, 180)
      : [];
    const metaBeliefs = existsSync(metaPath) ? MetaBeliefStore.load(metaPath).beliefs('active') : [];

    // 1) 从第 1 代空白基线起步，喂入首批零坐标技能 + 自我模型 + 世界模型 -> 8 项门禁全绿晋升至第 2 代
    const initChampion = exportCrossLifeBundle({
      generation: 1,
      note: 'Gen 1 基线（无技能无自模型）',
      worldModel: baseWm,
    });
    const engine = new OnlineAdaptationEngine({
      initialChampion: initChampion,
      baseSettings: DEFAULT_SETTINGS,
      registryPath,
      bundleOutputPath: bundlePath,
    });

    const gateSpecs = defaultAdaptationGateSuite(14);
    const promoteReport = await engine.runCycle({
      trigger: 'batch_data',
      note: '首批全栈能力晋升 Gen 2',
      candidateSkills: buildInitialSkillCatalog({ initialStatus: 'candidate' }),
      newTransitions: sampleTransitions,
      metaBeliefs,
      holdoutSpecs: gateSpecs,
      minNewTransitionsForWorldModel: 999999, // 本测复用已加载 worldModel，专注验证门禁与晋升闭环
    });

    assert.equal(promoteReport.promoted, true, `正向全栈候选应通过八项晋升门禁，未通过原因：${promoteReport.gate.reasons.join('；')}`);
    assert.equal(promoteReport.previousGeneration, 1);
    assert.equal(promoteReport.newGeneration, 2);
    assert.equal(promoteReport.gate.checks.deathsNotIncreased, true);
    assert.equal(promoteReport.gate.checks.zeroIllegalActions, true);
    assert.equal(promoteReport.gate.checks.zeroSavePollution, true);
    assert.equal(promoteReport.gate.checks.reproducible, true);
    assert.equal(promoteReport.gate.checks.rollbackPreserved, true);
    assert.ok(promoteReport.gate.candidateMetrics.meanScore > promoteReport.gate.championMetrics.meanScore);
    assert.equal(existsSync(bundlePath), true);

    // 2) 蓄意注入破坏性退化技能（在山猫伏击与险地全原地 rest，绕过单卡预筛直达 OOD 门禁）-> 门禁必须坚决拒绝，冠军版本纹丝不动！
    const sabotageSkill: SkillCard = {
      ...structuredClone(buildInitialSkillCatalog({ initialStatus: 'candidate' })[0]!),
      id: 'sabotage_freeze_on_threat',
      version: 2,
      name: '破坏性退化补丁',
      priority: 999,
      preconditions: [{ kind: 'wildlife_any_alert', value: true }],
      policy: { kind: 'always_action', actionType: 'rest' },
    };
    const rejectReport = await engine.runCycle({
      trigger: 'manual',
      note: '门禁拦截退化补丁测试',
      candidateSkills: [sabotageSkill],
      holdoutSpecs: gateSpecs,
      bypassSkillPreFilterForGateTest: true,
    });
    assert.equal(rejectReport.promoted, false, '退化/致死候选补丁必须被晋升门禁拦截');
    assert.equal(engine.currentGeneration(), 2, '被拒绝后冠军代数必须保持为 2 不变');
    assert.equal(engine.championBundle().whitelist.skills.some(s => s.id === 'sabotage_freeze_on_threat'), false);

    // 3) 持久化重载与一键原子回滚至 Gen 1
    const reloaded = OnlineAdaptationEngine.load(registryPath, { baseSettings: DEFAULT_SETTINGS, bundleOutputPath: bundlePath })!;
    assert.equal(reloaded.currentGeneration(), 2);
    const rb = reloaded.rollback(1);
    assert.equal(rb.rolledBack, true);
    assert.equal(rb.restoredGeneration, 1);
    assert.equal(reloaded.championBundle().whitelist.skills.length, 0);

    // 恢复 Gen 2 传承包并验证 createLifeSession 一键自动装配林栖全栈
    saveCrossLifeBundle(engine.championBundle(), bundlePath);
    const settings = structuredClone(DEFAULT_SETTINGS);
    settings.storage.path = join(dir, 'new-life.sqlite');
    settings.memory.experience.path = join(dir, 'experience.json');
    settings.thinking.path = join(dir, 'thinking.json');
    settings.calibration.path = join(dir, 'calibration.json');
    settings.motivation.path = join(dir, 'motivation.json');
    settings.thinking.metaPath = '';
    const session = createLifeSession(settings, {
      withBrain: true,
      evolutionStack: { bundlePath },
    });
    try {
      assert.equal(session.evolutionStack?.source, 'inheritance-bundle');
      assert.equal(session.evolutionStack?.generation, 2);
      const snap = session.agent.snapshot();
      assert.ok(snap.skillView && (snap.skillView as { counts: { active: number } }).counts.active === 6);
      assert.ok(snap.selfModelView);
      if (baseWm) {
        assert.ok(snap.worldModelView);
        assert.ok(snap.plannerView);
      }
    } finally {
      session.close();
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('Phase 5 切种子零命令自动进化钩子：检测新存档自动晋升，无新步数时毫秒级跳过不重复重训', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'deer-phase5-autoevolve-'));
  try {
    const dataDir = join(dir, 'data');
    const saveDir = join(dataDir, 'procedural-seed-2099');
    mkdirSync(saveDir, { recursive: true });
    const dbPath = join(saveDir, 'deer.sqlite');
    const registryPath = join(dataDir, 'adaptation', 'registry.json');
    const bundlePath = join(dataDir, 'adaptation', 'inheritance-bundle.json');

    // 构造 24 步真实存档
    const life = { ...DEFAULT_SETTINGS.life, maxCarryFood: 0, predators: 0 as const };
    let w = ensureWorldClock(
      initialWorld({
        width: 9,
        height: 7,
        places: [
          { x: 2, y: 2, name: '林间小屋', food: 0, capacity: 0 },
          { x: 3, y: 2, name: '林间浆果丛', food: 4, capacity: 4 },
        ],
        agent: { name: '小鹿', x: 2, y: 2, hunger: 55, energy: 70, curiosity: 50, food: 0, health: 90 },
      }),
      DEFAULT_SETTINGS.clock,
      { syncEnvironment: true },
    );
    const store = new Store(dbPath, { saveId: 'auto_seed_2099' });
    store.initialize(w);
    for (let i = 0; i < 24; i++) {
      const act = i % 3 === 0 ? { type: 'rest' as const } : (i % 2 === 0 ? { type: 'move' as const, dx: 1, dy: 0 } : { type: 'move' as const, dx: -1, dy: 0 });
      const step = advance(w, act, '试跑', life);
      store.save(step.world, step.event);
      w = step.world;
    }
    store.close();

    const logs: string[] = [];
    const first = await autoEvolveFromNewSavesIfNeeded({
      dataDir,
      registryPath,
      bundlePath,
      worldModelPath: join(dir, 'none-wm.json'),
      skillLibraryPath: join(dir, 'none-sk.json'),
      metaPath: join(dir, 'none-meta.json'),
      minNewSteps: 20,
      gateSteps: 10,
      logger: line => logs.push(line),
    });
    assert.equal(first.ran, true);
    assert.equal(first.promoted, true);
    assert.equal(first.currentGeneration, 2);
    assert.equal(existsSync(bundlePath), true);
    assert.ok(logs.some(l => l.includes('晋升至第 2 代')));

    // 第二次立即切种子（无新步数）：毫秒级跳过，不重复运行
    const second = await autoEvolveFromNewSavesIfNeeded({
      dataDir,
      registryPath,
      bundlePath,
      worldModelPath: join(dir, 'none-wm.json'),
      skillLibraryPath: join(dir, 'none-sk.json'),
      metaPath: join(dir, 'none-meta.json'),
      minNewSteps: 20,
      gateSteps: 10,
      logger: line => logs.push(line),
    });
    assert.equal(second.ran, false);
    assert.equal(second.reason, 'below_threshold');
    assert.equal(second.currentGeneration, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
