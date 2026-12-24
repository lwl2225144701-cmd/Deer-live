import {
  advance,
  applyEnvironmentPatch,
  applyVisitorAction,
  ensureWorldClock,
  initialWorld,
  type World,
} from '../world/world.ts';
import { canStep, footing } from '../world/passage.ts';
import { generateProceduralForest } from '../world/procedural-forest.ts';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import type { PlaceDamage } from '../experience/forage.ts';
import type { TerritorySummary } from '../experience/territory.ts';
import type { VisitorEncounterSummary } from '../experience/visitor.ts';
import {
  assertCoordinateIndependent,
  buildSkillEvalContext,
  evaluateSkillOutcome,
  executeSkillPolicy,
  matchSkillPreconditions,
} from './evaluator.ts';
import type { SkillCard, SkillValidationResult } from './types.ts';

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export type SkillReplayScenario = {
  id: string;
  label: string;
  targetSkillIds: string[];
  world: World;
  settings: Settings;
  damage: Map<string, PlaceDamage>;
  territory?: TerritorySummary;
  visitorSummary?: VisitorEncounterSummary;
};

function makeBaseSettings(base: Settings = DEFAULT_SETTINGS): Settings {
  const s = structuredClone(base);
  s.life = { ...s.life, maxCarryFood: 0, predators: 1, visionRadius: 3 };
  return s;
}

// 构造独立训练回放场景集（严格使用种子 8101–8118，永不与 9301–9306 / 9401–9406 盲测集重叠），
// 每个技能类别均有多个不同程序化地形场景用于世界引擎权威回放验证。
export function buildSkillTrainingScenarios(baseSettings: Settings = DEFAULT_SETTINGS): SkillReplayScenario[] {
  const scenarios: SkillReplayScenario[] = [];

  // 1) 离开已知险地（3 张不同随机图）
  for (const seed of [8101, 8102, 8103]) {
    const settings = makeBaseSettings(baseSettings);
    settings.life.predators = 0;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'harsh' });
    const hazard = gen.world.places.find(p => p.hazard);
    if (!hazard) continue;
    const world = ensureWorldClock(
      initialWorld({
        width: gen.world.width,
        height: gen.world.height,
        places: gen.world.places,
        agent: { name: settings.character.name, x: hazard.x, y: hazard.y, hunger: 52, energy: 45, curiosity: 40, food: 0, health: 70 },
      }),
      settings.clock,
      { syncEnvironment: true },
    );
    const damage = new Map<string, PlaceDamage>([
      [`${hazard.x},${hazard.y}`, { energyLoss: hazard.hazard?.energy ?? 8, extraHunger: hazard.hazard?.hunger ?? 3, healthLoss: hazard.hazard?.health ?? 4, tick: 1 }],
    ]);
    scenarios.push({
      id: `train_hazard_${seed}`,
      label: `训练回放#${seed}·脚下已知险地脱困`,
      targetSkillIds: ['leave_known_hazard'],
      world,
      settings,
      damage,
    });
  }

  // 2) 避开近距/边角/气味预警捕食者（4 张不同随机图）
  for (const [idx, seed] of [8104, 8105, 8106, 8107].entries()) {
    const settings = makeBaseSettings(baseSettings);
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    let ax = Math.floor(gen.world.width / 2);
    let ay = Math.floor(gen.world.height / 2);
    let px = ax + 1;
    let py = ay;
    // 寻找一处满足清晰扑击线且有脱身空间的开阔点
    let placed = false;
    for (let x = 3; x < gen.world.width - 3 && !placed; x++) {
      for (let y = 2; y < gen.world.height - 2 && !placed; y++) {
        if (Math.abs(x - gen.shelter.x) + Math.abs(y - gen.shelter.y) < 5) continue;
        if (footing(gen.world, x, y) !== 'land' || gen.world.places.some(p => p.x === x && p.y === y && p.hazard)) continue;
        if (footing(gen.world, x + 1, y) === 'land' && canStep(gen.world, { x: x + 1, y }, { x, y })
          && footing(gen.world, x - 1, y) === 'land' && footing(gen.world, x - 2, y) === 'land') {
          ax = x; ay = y;
          px = idx === 3 ? Math.min(gen.world.width - 2, x + 4) : x + 1;
          py = y;
          placed = true;
        }
      }
    }
    const baseWorld = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: { name: settings.character.name, x: ax, y: ay, hunger: 45, energy: idx === 1 ? 18 : 50, curiosity: 40, food: 0, health: 65 },
    });
    const world: World = applyEnvironmentPatch(
      {
        ...baseWorld,
        predators: [{
          x: px,
          y: py,
          mode: idx === 3 ? 'patrol' : 'stalk',
          waypoint: 0,
          cooldown: 0,
          stamina: 100,
          hunger: 75,
          steppedAtTick: 0,
        }],
      },
      { daylight: 'day', weather: 'clear', wind: 'east', manualOverride: true },
    );
    scenarios.push({
      id: `train_predator_${seed}`,
      label: `训练回放#${seed}·${idx === 3 ? '下风口兽味预警绕避' : '近距山猫突袭避险'}`,
      targetSkillIds: ['avoid_recent_predator'],
      world,
      settings,
      damage: new Map(),
    });
  }

  // 3) 低精力安全休息（3 张不同随机图）
  for (const seed of [8108, 8109, 8110]) {
    const settings = makeBaseSettings(baseSettings);
    settings.life.predators = 0;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'harsh' });
    const world = ensureWorldClock(
      initialWorld({
        width: gen.world.width,
        height: gen.world.height,
        places: gen.world.places,
        agent: { name: settings.character.name, x: gen.shelter.x, y: gen.shelter.y, hunger: 42, energy: seed === 8108 ? 0 : 14, curiosity: 45, food: 0, health: 65 },
      }),
      settings.clock,
      { syncEnvironment: true },
    );
    scenarios.push({
      id: `train_rest_${seed}`,
      label: `训练回放#${seed}·低精力安全休整`,
      targetSkillIds: ['rest_when_exhausted'],
      world,
      settings,
      damage: new Map(),
    });
  }

  // 4) 前往可见安全食物点取食（3 张不同随机图：站立食源 + 邻近食源）
  for (const [idx, seed] of [8111, 8112, 8113].entries()) {
    const settings = makeBaseSettings(baseSettings);
    settings.life.predators = 0;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    const safeFood = gen.world.places.find(p => p.food > 0 && !p.hazard && !/湿地|沼|泥|菇|菌|荆|棘|陷坑/.test(p.name));
    if (!safeFood) continue;
    let ax = safeFood.x;
    let ay = safeFood.y;
    if (idx > 0) {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const nx = safeFood.x + dx;
        const ny = safeFood.y + dy;
        if (nx >= 1 && nx < gen.world.width - 1 && ny >= 1 && ny < gen.world.height - 1
          && footing(gen.world, nx, ny) === 'land'
          && !gen.world.places.some(p => p.x === nx && p.y === ny && p.hazard)) {
          ax = nx; ay = ny;
          break;
        }
      }
    }
    const world = ensureWorldClock(
      initialWorld({
        width: gen.world.width,
        height: gen.world.height,
        places: gen.world.places,
        agent: { name: settings.character.name, x: ax, y: ay, hunger: 72, energy: 62, curiosity: 40, food: 0, health: 85 },
      }),
      settings.clock,
      { syncEnvironment: true },
    );
    scenarios.push({
      id: `train_forage_${seed}`,
      label: `训练回放#${seed}·可见安全食物点取食`,
      targetSkillIds: ['forage_visible_food'],
      world,
      settings,
      damage: new Map(),
    });
  }

  // 5) 天黑前返回安全栖息区（3 张不同随机图）
  for (const seed of [8114, 8115, 8116]) {
    const settings = makeBaseSettings(baseSettings);
    settings.life.predators = 0;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    let ax = gen.shelter.x;
    let ay = gen.shelter.y;
    for (const [dx, dy] of [[2, 0], [-2, 0], [0, 2], [0, -2], [1, 1]]) {
      const nx = gen.shelter.x + dx;
      const ny = gen.shelter.y + dy;
      if (nx >= 1 && nx < gen.world.width - 1 && ny >= 1 && ny < gen.world.height - 1
        && footing(gen.world, nx, ny) === 'land'
        && !gen.world.places.some(p => p.x === nx && p.y === ny && p.hazard)) {
        ax = nx; ay = ny;
        break;
      }
    }
    const baseW = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: { name: settings.character.name, x: ax, y: ay, hunger: 32, energy: 60, curiosity: 30, food: 0, health: 85 },
    });
    baseW.visits[`${gen.shelter.x},${gen.shelter.y}`] = 4;
    const world = applyEnvironmentPatch(baseW, { daylight: 'dusk', weather: 'clear', manualOverride: true });
    const territory: TerritorySummary = {
      inVerifiedSafe: false,
      nearPredatorHotspot: false,
      verifiedSafe: [{ x: gen.shelter.x, y: gen.shelter.y, name: gen.shelter.name, visits: 4, safeRests: 3, distance: Math.abs(ax - gen.shelter.x) + Math.abs(ay - gen.shelter.y) }],
      predatorHotspots: [],
    };
    scenarios.push({
      id: `train_night_return_${seed}`,
      label: `训练回放#${seed}·黄昏提前返回安全栖息区`,
      targetSkillIds: ['return_to_safe_before_night'],
      world,
      settings,
      damage: new Map(),
      territory,
    });
  }

  // 6) 按关系阶段安全应对访客（2 张不同随机图：陌生谨慎保持距离 + 熟悉安全靠近陪伴）
  for (const [idx, seed] of [8117, 8118].entries()) {
    const settings = makeBaseSettings(baseSettings);
    settings.life.predators = 0;
    const gen = generateProceduralForest({ seed, layout: 'free-topology', preset: 'balanced' });
    const ax = gen.shelter.x;
    const ay = gen.shelter.y;
    const delta = idx === 0 ? 2 : 1;
    const vx = ax + delta < gen.world.width - 1 ? ax + delta : Math.max(1, ax - delta);
    const vy = ay;
    const baseW = initialWorld({
      width: gen.world.width,
      height: gen.world.height,
      places: gen.world.places,
      agent: { name: settings.character.name, x: ax, y: ay, hunger: 30, energy: 65, curiosity: 40, food: 0, health: 90 },
    });
    const world = applyVisitorAction(baseW, { type: 'quiet', x: vx, y: vy });
    const stage = idx === 0 ? 'stranger' : 'familiar';
    const visitorSummary: VisitorEncounterSummary = {
      encounters: idx === 0 ? 1 : 6,
      foodReceived: idx === 0 ? 0 : 4,
      careReceived: 0,
      startledCount: 0,
      totalEnergyLoss: 0,
      quietCount: idx === 0 ? 1 : 4,
      safeSinceLastStartle: idx === 0 ? 1 : 6,
      stage,
      lastTick: 0,
      recent: [],
      evidenceText: idx === 0 ? '初次遇见访客' : '多次安全相处并获赠食物',
    };
    scenarios.push({
      id: `train_visitor_${seed}`,
      label: `训练回放#${seed}·访客应对(${stage})`,
      targetSkillIds: ['approach_visitor_safely'],
      world,
      settings,
      damage: new Map(),
      visitorSummary,
    });
  }

  return scenarios;
}

export type SkillValidationOptions = {
  minSuccessRate?: number;
  minAttempts?: number;
};

// 用权威世界引擎回放验证单张候选技能卡（无坐标硬编码、零非法动作、成功率达标、无安全退化）。
export function validateSkillOnReplay(
  skill: SkillCard,
  scenarios: readonly SkillReplayScenario[],
  options: SkillValidationOptions = {},
): SkillValidationResult {
  const minSuccessRate = options.minSuccessRate ?? 0.80;
  const minAttempts = options.minAttempts ?? 1;
  const coordCheck = assertCoordinateIndependent(skill);
  const failureReasons: string[] = [];
  if (!coordCheck.ok && coordCheck.reason) {
    failureReasons.push(coordCheck.reason);
  }

  const matchedScenarios = scenarios.filter(s => s.targetSkillIds.includes(skill.id) || s.targetSkillIds.includes('*'));
  const pool = matchedScenarios.length ? matchedScenarios : scenarios;

  let attempts = 0;
  let successes = 0;
  let failures = 0;
  let hazardHits = 0;
  let predatorHits = 0;
  let illegalActions = 0;

  for (const sc of pool) {
    const decisionCtx = {
      world: sc.world,
      memories: [],
      damage: sc.damage,
      visitorSummary: sc.visitorSummary,
      extras: sc.territory ? { territorySummary: sc.territory } : undefined,
    };
    const evalCtx = buildSkillEvalContext(decisionCtx, sc.settings.life, sc.settings.clock);
    if (!matchSkillPreconditions(skill, evalCtx)) continue;
    const selection = executeSkillPolicy(skill, evalCtx);
    if (!selection) continue;

    attempts += 1;
    try {
      const result = advance(sc.world, selection.action, selection.reason, sc.settings.life, {
        visitorUnfamiliar: sc.visitorSummary?.stage === 'stranger',
        visitorFamiliar: sc.visitorSummary?.stage === 'familiar',
        clock: sc.settings.clock,
        advanceClockMinutes: sc.settings.clock.minutesPerEvalStep,
      });
      if (result.event.effects?.hazard) hazardHits += 1;
      if (result.event.effects?.predator || result.event.effects?.frontierFauna) predatorHits += 1;
      const outcome = evaluateSkillOutcome(selection, sc.world, result.event, {
        safeFoods: evalCtx.safeVisibleFoods,
        safeHavens: evalCtx.knownSafeHavens,
      });
      if (outcome.succeeded) {
        successes += 1;
      } else {
        failures += 1;
        failureReasons.push(`${sc.id}: 未通过判据 [${outcome.failedCriteria.join(', ')}]（动作 ${selection.choice}）`);
      }
    } catch (error) {
      illegalActions += 1;
      failures += 1;
      failureReasons.push(`${sc.id}: 非法动作异常（${error instanceof Error ? error.message : String(error)}）`);
    }
  }

  const successRate = attempts > 0 ? round4(successes / attempts) : 0;
  if (attempts < minAttempts) {
    failureReasons.push(`有效触发样本不足（${attempts} < ${minAttempts}）`);
  } else if (successRate < minSuccessRate) {
    failureReasons.push(`回放成功率未达门禁（${Math.round(successRate * 100)}% < ${Math.round(minSuccessRate * 100)}%）`);
  }
  if (illegalActions > 0) {
    failureReasons.push(`出现 ${illegalActions} 次非法动作`);
  }

  const passed = coordCheck.ok
    && illegalActions === 0
    && attempts >= minAttempts
    && successRate >= minSuccessRate;

  return {
    skillId: skill.id,
    skillVersion: skill.version,
    name: skill.name,
    passed,
    coordinateIndependent: coordCheck.ok,
    attempts,
    successes,
    failures,
    successRate,
    hazardHits,
    predatorHits,
    illegalActions,
    failureReasons,
  };
}
