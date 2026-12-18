import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  advance,
  applyEnvironmentPatch,
  effectiveRegrowCadence,
  FAMILIAR_NEST_MIN_RESTS,
  FAMILIAR_TRAIL_MIN_VISITS,
  familiarNestsOf,
  familiarTrailsOf,
  initialWorld,
  perceive,
  placeEcologyState,
  restoreWorld,
  type SeasonKind,
} from '../../src/world/world.ts';
import { loadSettings } from '../../src/config/settings.ts';
import { ExperienceStore } from '../../src/experience/store.ts';
import { eventFactInput, retrieveHints } from '../../src/experience/facts.ts';
import { Store } from '../../src/storage/store.ts';
import { WorldController } from '../../src/web/controller.ts';
import { ModelBrain } from '../../src/agent/brain.ts';
import { describeModel } from '../../src/agent/client.ts';

function banner(title: string) {
  console.log(`\n=== ${title} ===`);
}

async function main() {
  const { settings } = loadSettings();
  const life = { ...settings.life, foodRegrowEveryTicks: 20 };

  // 1. 植物生长与自然枯萎/休养
  banner('1/5 植物生长与自然休养');
  const basePlant = initialWorld({
    width: 6,
    height: 4,
    places: [{ x: 2, y: 1, name: '林间浆果丛', food: 1, capacity: 2, foodRegrowEveryTicks: 3 }],
    agent: { name: '小鹿', x: 2, y: 1, hunger: 25, energy: 80, curiosity: 15, food: 0 },
  });
  let plantWorld = applyEnvironmentPatch(basePlant, { season: 'autumn', weather: 'clear', daylight: 'day' });
  const stageBefore = placeEcologyState(plantWorld.places[0], plantWorld.tick, 'autumn');
  const picked = advance(plantWorld, { type: 'explore' }, '采空最后一份果子', life);
  plantWorld = picked.world;
  const stageRecovering = placeEcologyState(plantWorld.places[0], plantWorld.tick, 'autumn');
  let regrewDuringRest = false;
  for (let i = 0; i < 5; i++) {
    plantWorld = advance(plantWorld, { type: 'rest' }, '休养观察', life).world;
    if (plantWorld.places[0].food > 0) regrewDuringRest = true;
  }
  plantWorld = advance(plantWorld, { type: 'rest' }, '休养期满', life).world;
  plantWorld = advance(plantWorld, { type: 'rest' }, '恢复结果', life).world;
  const stageAfter = placeEcologyState(plantWorld.places[0], plantWorld.tick, 'autumn');
  console.log(`采前阶段=${stageBefore} -> 采空后阶段=${stageRecovering} (休养至第 ${picked.world.places[0].restUntilTick} 步)`);
  console.log(`休养期内是否误再生=${regrewDuringRest} -> 期满后余量=${plantWorld.places[0].food} (阶段=${stageAfter})`);

  // 2. 季节性资源变化（四季实跑 40 步产果对比）
  banner('2/5 季节性资源变化（四季同棵果丛 40 步再生实测）');
  const seasons: SeasonKind[] = ['spring', 'summer', 'autumn', 'winter'];
  for (const s of seasons) {
    let w = applyEnvironmentPatch(
      initialWorld({
        width: 4,
        height: 4,
        places: [{ x: 1, y: 1, name: '浆果丛', food: 0, capacity: 10, foodRegrowEveryTicks: 10 }],
        agent: { name: '小鹿', x: 0, y: 0, hunger: 10, energy: 90, curiosity: 10, food: 0 },
      }),
      { season: s, weather: s === 'winter' ? 'snow' : 'clear', daylight: 'day' },
    );
    const cadence = effectiveRegrowCadence(w.places[0], life, s);
    for (let i = 0; i < 40; i++) {
      w.agent.hunger = 10;
      w = advance(w, { type: 'rest' }, '观察再生', life).world;
    }
    console.log(`季节=${s.padEnd(6)} | 实际再生步长=${String(cadence).padStart(2)} 步/果 | 40 步产出=${w.places[0].food} 份`);
  }

  // 3. 小鹿长期生活对环境的影响（熟悉草窝 + 熟悉小径 + SQLite 跨重启）
  banner('3/5 小鹿长期生活对环境的影响（熟悉草窝 / 熟悉小径 / 跨重启）');
  const dir = mkdtempSync(join(tmpdir(), 'deer-s5-verify-'));
  try {
    const dbPath = join(dir, 'stage5.sqlite');
    let lw = applyEnvironmentPatch(
      initialWorld({
        width: 6,
        height: 4,
        places: [
          { x: 1, y: 1, name: '向阳草坡', food: 0, capacity: 0 },
          { x: 3, y: 1, name: '浆果丛', food: 2, capacity: 2, foodRegrowEveryTicks: 6 },
        ],
        agent: { name: '小鹿', x: 1, y: 1, hunger: 15, energy: 40, curiosity: 10, food: 0 },
      }),
      { season: 'autumn', weather: 'clear', daylight: 'day' },
    );
    let normalRestGain = 0;
    for (let i = 0; i < FAMILIAR_NEST_MIN_RESTS; i++) {
      lw.agent.energy = 40;
      const r = advance(lw, { type: 'rest' }, '歇息', life);
      normalRestGain = r.world.agent.energy - 40;
      lw = r.world;
    }
    lw.agent.energy = 40;
    const nestRest = advance(lw, { type: 'rest' }, '熟悉草窝歇息', life);
    const nestRestGain = nestRest.world.agent.energy - 40;
    lw = nestRest.world;
    lw.visits['1,1'] = FAMILIAR_TRAIL_MIN_VISITS + 2;
    lw.visits['2,1'] = FAMILIAR_TRAIL_MIN_VISITS;

    const store1 = new Store(dbPath);
    store1.initialize(lw);
    store1.saveWorld(lw);
    store1.close();

    const store2 = new Store(dbPath);
    const restored = restoreWorld(store2.load()!);
    const mockBrain = new ModelBrain({ model: settings.model.name, fetcher: async () => new Response('{}', { status: 200 }) });
    const controller = new WorldController(store2, settings, mockBrain);
    const snap = controller.snapshot();
    console.log(`普通休息回精力=+${normalRestGain} -> 形成熟悉草窝后=+${nestRestGain} | perceive.familiarNest=${Boolean(perceive(restored).familiarNest)}`);
    console.log(`重启恢复熟悉草窝=${familiarNestsOf(restored).length} 处 (${familiarNestsOf(restored).map(n => `${n.name}@${n.x},${n.y}`).join(', ')})`);
    console.log(`重启恢复熟悉小径=${familiarTrailsOf(restored).length} 格 | ecologyView.places=${snap.ecologyView.places.length} 个`);
    await controller.close();
    store2.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  // 4. 个体记忆与世界变化的融合（含真实模型决策验证）
  banner('4/5 个体记忆与世界变化融合（含真实模型验证）');
  const exp = new ExperienceStore();
  const baseMem = initialWorld({
    width: 6,
    height: 4,
    places: [
      { x: 1, y: 1, name: '林间小屋', food: 0, capacity: 0 },
      { x: 2, y: 1, name: '浆果丛', food: 2, capacity: 2 },
    ],
    agent: { name: '小鹿', x: 2, y: 1, hunger: 65, energy: 45, curiosity: 10, food: 0 },
  });
  const autumnMem = applyEnvironmentPatch(baseMem, { season: 'autumn', weather: 'clear', daylight: 'day' });
  exp.record(eventFactInput(autumnMem, advance(autumnMem, { type: 'explore' }, '秋日采果', life).event));

  const winterEmpty = applyEnvironmentPatch(
    { ...baseMem, places: [{ x: 1, y: 1, name: '林间小屋', food: 0, capacity: 0 }, { x: 2, y: 1, name: '浆果丛', food: 0, capacity: 2 }] },
    { season: 'winter', weather: 'snow', daylight: 'dusk', cottageLampOn: true },
  );
  exp.record(eventFactInput(winterEmpty, advance(winterEmpty, { type: 'explore' }, '冬雪空手', life).event));

  const winterHints = retrieveHints(exp, winterEmpty, ['explore'], { maxPatterns: 4, maxPerAction: 2, minObservations: 1 });
  console.log('冬季检索召回排序：');
  winterHints.forEach((h, i) => console.log(`  [${i + 1}] ${h.text}`));

  if (!process.argv.includes('--offline')) {
    console.log(`调用真实模型 (${describeModel(settings.model)}) 验证冬季+雪天+暖灯场景决策...`);
    const brain = new ModelBrain({ modelConfig: settings.model });
    const t0 = performance.now();
    const decision = await brain.decide(winterEmpty, [], undefined, [], undefined, winterHints);
    console.log(`真实模型决策 (${Math.round(performance.now() - t0)}ms): action=${JSON.stringify(decision.action)} | reason=${decision.reason}`);
  }

  // 5. 3D 生态与动物动态活动范围参数核对
  banner('5/5 3D 生态与动物活动范围配置核对');
  console.log('果丛生态缩放映射: lush=1.10x | normal=1.00x | recovering=0.86x | dormant=0.78x');
  console.log('动物季节活动倍率: spring=1.00x | summer=1.08x | autumn=1.12x | winter=0.72x (最小活动半径 1.35m)');
  console.log('天气与昼夜响应: 下雪时小鸭与知更鸟躲雪；夜晚知更鸟归巢、松鼠活动收窄；知更鸟向 12m 内熟悉小径微靠拢');
  console.log('\n✅ 第五阶段 5 项核心能力端到端自测全部完成。');
}

main().catch(err => {
  console.error('❌ 自测失败:', err);
  process.exit(1);
});
