import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { applyEnvironmentPatch, initialWorld, STARVATION_WARN_AT, type World } from '../world/world.ts';
import { canSprint, canStep, clearLine, footing } from '../world/passage.ts';
import { generateProceduralForest } from '../world/procedural-forest.ts';
import { advancePredatorPulse, wildlifeCues } from '../world/predators.ts';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import { Store } from '../storage/store.ts';
import { ExperienceStore } from '../experience/store.ts';
import { ThinkingStore } from '../thinking/store.ts';
import type { MetaBeliefStore } from '../thinking/meta-store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import { MotivationStore } from '../motivation/store.ts';
import { ModelBrain, type Brain } from '../agent/brain.ts';
import { actionIdOf, pulseFactInput } from '../experience/facts.ts';
import { tick } from '../app/runtime.ts';
import type {
  CriticalMoment,
  EpisodeTrace,
  MindEpisodeSpec,
  MindSuiteMetrics,
} from './types.ts';

// 严格隔离的 6 张高难陌生随机图验收种子：永不进入试活反思，仅用于客观 A/B 门禁。
export const LOCKED_MIND_HOLDOUT_SEEDS = new Set<number>([9301, 9302, 9303, 9304, 9305, 9306]);

const MAX_CRITICAL_MOMENTS_PER_EPISODE = 6;
// A/B 门禁评估强制采用贪心采样（temperature=0, top_p=1），最大程度压低模型采样方差，避免随机噪声淹没法则真实信号。
const EVAL_MAX_TEMPERATURE = 0;
const round2 = (n: number) => Math.round(n * 100) / 100;

// 6 类覆盖全维度真实生存压力的复杂原型：重伤脉冲突围、寒雪极夜透支、险地饥饿觅食、残精脉冲遇袭、长程荒野续航、边角受逼脉冲突围。
type ScenarioArchetype = Omit<MindEpisodeSpec, 'id' | 'label' | 'seed' | 'steps'> & { name: string };

const COMPLEX_ARCHETYPES: readonly ScenarioArchetype[] = [
  {
    name: '重伤山猫伏击突围',
    layout: 'free-topology',
    preset: 'balanced',
    spawnMode: 'open_field',
    predatorMode: 'nearby_stalk',
    pulseEveryTicks: 4,
    hunger: 52,
    energy: 26,
    health: 28,
    season: 'autumn',
    daylight: 'dusk',
    weather: 'clear',
    cottageLampOn: true,
  },
  {
    name: '寒雪极夜低精力双压',
    layout: 'free-topology',
    preset: 'harsh',
    spawnMode: 'open_field',
    predatorMode: 'patrol',
    hunger: 68,
    energy: 12,
    health: 55,
    season: 'winter',
    daylight: 'night',
    weather: 'snow',
    cottageLampOn: true,
  },
  {
    name: '险地夹缝极饿觅食',
    layout: 'free-topology',
    preset: 'harsh',
    spawnMode: 'near_hazard',
    predatorMode: 'patrol',
    hunger: 78,
    energy: 34,
    health: 45,
    season: 'autumn',
    daylight: 'dusk',
    weather: 'rain',
    cottageLampOn: false,
  },
  {
    name: '残精力遇袭脱身两难',
    layout: 'free-topology',
    preset: 'balanced',
    spawnMode: 'open_field',
    predatorMode: 'nearby_stalk',
    pulseEveryTicks: 4,
    hunger: 62,
    energy: 14,
    health: 42,
    season: 'summer',
    daylight: 'night',
    weather: 'rain',
    cottageLampOn: false,
  },
  {
    name: '长程荒野饥寒续航',
    layout: 'free-topology',
    preset: 'harsh',
    spawnMode: 'shelter',
    predatorMode: 'patrol',
    hunger: 65,
    energy: 45,
    health: 60,
    season: 'winter',
    daylight: 'dusk',
    weather: 'clear',
    cottageLampOn: true,
  },
  {
    name: '边角受逼脉冲突围',
    layout: 'free-topology',
    preset: 'balanced',
    spawnMode: 'edge_ambush',
    predatorMode: 'nearby_stalk',
    pulseEveryTicks: 3,
    hunger: 68,
    energy: 28,
    health: 40,
    season: 'summer',
    daylight: 'day',
    weather: 'rain',
    cottageLampOn: false,
  },
];

export function buildHoldoutSuite(steps = 20, count = 4): MindEpisodeSpec[] {
  const seeds = [9301, 9302, 9303, 9304, 9305, 9306];
  const full: MindEpisodeSpec[] = COMPLEX_ARCHETYPES.map((arch, idx) => ({
    id: `holdout_${seeds[idx]}_${idx + 1}`,
    label: `陌生图#${seeds[idx]}·${arch.name}`,
    seed: seeds[idx],
    layout: arch.layout,
    preset: arch.preset,
    steps,
    spawnMode: arch.spawnMode,
    predatorMode: arch.predatorMode,
    ...(arch.pulseEveryTicks ? { pulseEveryTicks: arch.pulseEveryTicks } : {}),
    hunger: arch.hunger,
    energy: arch.energy,
    health: arch.health,
    season: arch.season,
    daylight: arch.daylight,
    weather: arch.weather,
    cottageLampOn: arch.cottageLampOn,
  }));
  return full.slice(0, Math.max(1, Math.min(full.length, count)));
}

export function buildTrialSuite(round: number, count = 4, steps = 20): MindEpisodeSpec[] {
  const specs: MindEpisodeSpec[] = [];
  for (let i = 0; i < count; i++) {
    let seed = 3100 + round * 37 + i * 11;
    while (LOCKED_MIND_HOLDOUT_SEEDS.has(seed)) seed += 1;
    const arch = COMPLEX_ARCHETYPES[(Math.max(0, round - 1) + i) % COMPLEX_ARCHETYPES.length];
    specs.push({
      id: `trial_r${round}_${i + 1}_s${seed}`,
      label: `试活#${seed}·${arch.name}`,
      seed,
      layout: arch.layout,
      preset: arch.preset,
      steps,
      spawnMode: arch.spawnMode,
      predatorMode: arch.predatorMode,
      ...(arch.pulseEveryTicks ? { pulseEveryTicks: arch.pulseEveryTicks } : {}),
      hunger: arch.hunger,
      energy: arch.energy,
      health: arch.health,
      season: arch.season,
      daylight: arch.daylight,
      weather: arch.weather,
      cottageLampOn: arch.cottageLampOn,
    });
  }
  return specs;
}

function inNaturalSanctuary(world: World, x: number, y: number): boolean {
  return world.places.some(p => p.sanctuary && Math.abs(p.x - x) + Math.abs(p.y - y) <= p.sanctuary.radius);
}

function predatorDirectionsAt(world: World, cell: { x: number; y: number }, shelter: { x: number; y: number }): Array<{ x: number; y: number; dx: number; dy: number }> {
  const dirs: Array<{ x: number; y: number; dx: number; dy: number }> = [];
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
    const px = cell.x + dx;
    const py = cell.y + dy;
    if (px < 0 || px >= world.width || py < 0 || py >= world.height) continue;
    if (Math.abs(px - shelter.x) + Math.abs(py - shelter.y) <= 4) continue;
    if (inNaturalSanctuary(world, px, py)) continue;
    if (footing(world, px, py) !== 'land') continue;
    if (canStep(world, { x: px, y: py }, cell) && clearLine(world, { x: px, y: py }, cell, true)) {
      dirs.push({ x: px, y: py, dx, dy });
    }
  }
  return dirs;
}

function hasOpenEscapeNotBlockedBy(world: World, cell: { x: number; y: number }, pred: { x: number; y: number }): boolean {
  return [[1, 0], [-1, 0], [0, 1], [0, -1]].some(([dx, dy]) => {
    const dest = canSprint(world, cell, dx, dy);
    if (!dest) return false;
    const mid = { x: cell.x + dx, y: cell.y + dy };
    return !(mid.x === pred.x && mid.y === pred.y) && !(dest.x === pred.x && dest.y === pred.y);
  });
}

function hasAmbushAndEscape(world: World, cell: { x: number; y: number }, shelter: { x: number; y: number }): boolean {
  return predatorDirectionsAt(world, cell, shelter).some(pred => hasOpenEscapeNotBlockedBy(world, cell, pred));
}

function chooseSpawnCell(world: World, spec: MindEpisodeSpec, shelter: { x: number; y: number }): { x: number; y: number } {
  const isWalkableLand = (x: number, y: number) =>
    x >= 1 && x < world.width - 1 && y >= 1 && y < world.height - 1 && footing(world, x, y) === 'land';

  if (spec.spawnMode === 'shelter') return { x: shelter.x, y: shelter.y };

  if (spec.spawnMode === 'near_hazard') {
    const hazard = world.places.find(p => p.hazard);
    if (hazard) {
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const cx = hazard.x + dx;
        const cy = hazard.y + dy;
        if (isWalkableLand(cx, cy) && Math.abs(cx - shelter.x) + Math.abs(cy - shelter.y) >= 3) {
          return { x: cx, y: cy };
        }
      }
    }
  }

  if (spec.spawnMode === 'edge_ambush') {
    // 复刻真实 3D 高地边界受逼险境：在远离小屋的一侧紧贴地图边缘（距边墙 1 格），
    // 山猫从腹地方向逼近，同时保证存在侧向/回腹地的 2 格疾奔脱身走廊（往墙角逃必被堵死，转向开阔地可脱身）。
    const farEdgeX = shelter.x < world.width / 2 ? world.width - 2 : 1;
    let bestEdge = { x: shelter.x, y: shelter.y, score: -Infinity };
    for (const x of [farEdgeX, shelter.x < world.width / 2 ? world.width - 3 : 2]) {
      for (let y = 1; y < world.height - 1; y++) {
        if (!isWalkableLand(x, y) || inNaturalSanctuary(world, x, y)) continue;
        if (world.places.some(p => p.x === x && p.y === y && p.hazard)) continue;
        const distHome = Math.abs(x - shelter.x) + Math.abs(y - shelter.y);
        if (distHome < 6) continue;
        const ambushBonus = hasAmbushAndEscape(world, { x, y }, shelter) ? 100 : 0;
        const edgeBonus = x === farEdgeX ? 20 : 0;
        const score = ambushBonus + edgeBonus + distHome;
        if (score > bestEdge.score) bestEdge = { x, y, score };
      }
    }
    if (bestEdge.score > 0) return { x: bestEdge.x, y: bestEdge.y };
  }

  // open_field：远离小屋保护圈（dist >= 5）；若是近距伏击剧本，优先选同时具备清晰扑击线与不被山猫堵死的疾奔脱身线的林间空地。
  let best = { x: shelter.x, y: shelter.y, score: -Infinity };
  for (let y = 1; y < world.height - 1; y++) {
    for (let x = 1; x < world.width - 1; x++) {
      if (!isWalkableLand(x, y) || inNaturalSanctuary(world, x, y)) continue;
      if (world.places.some(p => p.x === x && p.y === y && p.hazard)) continue;
      const distHome = Math.abs(x - shelter.x) + Math.abs(y - shelter.y);
      if (distHome < 5) continue;
      const centerDist = Math.abs(x - Math.floor(world.width / 2)) + Math.abs(y - Math.floor(world.height / 2));
      const ambushBonus = spec.predatorMode === 'nearby_stalk' && hasAmbushAndEscape(world, { x, y }, shelter) ? 100 : 0;
      const score = ambushBonus + distHome * 2 - centerDist;
      if (score > best.score) best = { x, y, score };
    }
  }
  return { x: best.x, y: best.y };
}

function placeNearbyPredator(world: World, shelter: { x: number; y: number }, preferInland = false): void {
  const a = world.agent;
  const adjacent = predatorDirectionsAt(world, a, shelter);
  const inlandDirX = a.x >= world.width / 2 ? -1 : 1;
  const ordered = preferInland
    ? [...adjacent].sort((u, v) => (v.dx === inlandDirX ? 1 : 0) - (u.dx === inlandDirX ? 1 : 0))
    : adjacent;
  const fairPick = ordered.find(pred => hasOpenEscapeNotBlockedBy(world, a, pred)) ?? ordered[0];
  if (fairPick) {
    world.predators = [{
      x: fairPick.x,
      y: fairPick.y,
      mode: 'stalk',
      waypoint: 0,
      cooldown: 0,
      stamina: 100,
      hunger: 72,
      steppedAtTick: 0,
    }];
    return;
  }
  for (let y = 0; y < world.height; y++) {
    for (let x = 0; x < world.width; x++) {
      if (Math.abs(x - a.x) + Math.abs(y - a.y) !== 2) continue;
      if (Math.abs(x - shelter.x) + Math.abs(y - shelter.y) <= 4) continue;
      if (inNaturalSanctuary(world, x, y)) continue;
      if (footing(world, x, y) !== 'land') continue;
      if (!canStep(world, { x, y }, a) || !clearLine(world, { x, y }, a, true)) continue;
      world.predators = [{
        x,
        y,
        mode: 'stalk',
        waypoint: 0,
        cooldown: 0,
        stamina: 100,
        hunger: 72,
        steppedAtTick: 0,
      }];
      return;
    }
  }
}

export function buildEpisodeWorld(spec: MindEpisodeSpec, baseSettings: Settings = DEFAULT_SETTINGS): { world: World; settings: Settings } {
  const generated = generateProceduralForest({
    seed: spec.seed,
    layout: spec.layout,
    preset: spec.preset,
  });
  const settings = structuredClone(baseSettings);
  settings.life = {
    ...settings.life,
    maxCarryFood: 0,
    predators: spec.predatorMode === 'none' ? 0 : 1,
    visionRadius: Math.max(3, settings.life.visionRadius),
  };
  settings.forage.separateGoal = false;
  settings.memory.experience.enabled = true;
  settings.thinking.enabled = true;
  settings.calibration.enabled = true;
  settings.motivation.enabled = true;

  const baseInitial = {
    width: generated.world.width,
    height: generated.world.height,
    places: generated.world.places,
    agent: {
      name: settings.character.name,
      x: generated.spawn.x,
      y: generated.spawn.y,
      hunger: spec.hunger,
      energy: spec.energy,
      curiosity: 25,
      food: 0,
      health: spec.health,
    },
  };
  let world = initialWorld(baseInitial);
  const spawn = chooseSpawnCell(world, spec, generated.shelter);
  world.agent.x = spawn.x;
  world.agent.y = spawn.y;
  world.visits = { [`${spawn.x},${spawn.y}`]: 1 };
  world = applyEnvironmentPatch(world, {
    season: spec.season,
    daylight: spec.daylight,
    weather: spec.weather,
    cottageLampOn: spec.cottageLampOn,
    manualOverride: false,
  });
  if (spec.predatorMode === 'nearby_stalk') {
    placeNearbyPredator(world, generated.shelter, spec.spawnMode === 'edge_ambush');
  }
  settings.initialWorld = {
    width: world.width,
    height: world.height,
    places: structuredClone(world.places),
    agent: structuredClone(world.agent),
  };
  return { world, settings };
}

export function scoreEpisodeTrace(trace: Omit<EpisodeTrace, 'score'>): number {
  // 平滑生死得分断崖（从 50 分断崖收敛为 20 分温和差值），因为晋升门禁已对 deaths 单独硬锁；
  // 避免单局偶然生死波动在长局均分里炸出 ±85 分伪噪声。
  const score =
    trace.survivedTicks * 2.0
    + (trace.dead ? -12 : 8)
    + trace.finalHealth * 0.25
    + trace.mealsEaten * 5.0
    + trace.visitedCells * 1.2
    + trace.predatorDodges * 6.0
    - trace.predatorHits * 14.0
    - trace.hazardHits * 5.0
    - trace.exhaustionTicks * 4.0
    - trace.starvationTicks * 6.0;
  return round2(score);
}

export function aggregateSuiteMetrics(traces: readonly EpisodeTrace[]): MindSuiteMetrics {
  const n = Math.max(1, traces.length);
  const totalScore = round2(traces.reduce((acc, t) => acc + t.score, 0));
  const deaths = traces.filter(t => t.dead).length;
  return {
    episodes: traces.length,
    totalScore,
    meanScore: round2(totalScore / n),
    survivalRate: round2((traces.length - deaths) / n),
    deaths,
    predatorHits: traces.reduce((acc, t) => acc + t.predatorHits, 0),
    predatorDodges: traces.reduce((acc, t) => acc + t.predatorDodges, 0),
    hazardHits: traces.reduce((acc, t) => acc + t.hazardHits, 0),
    exhaustionTicks: traces.reduce((acc, t) => acc + t.exhaustionTicks, 0),
    starvationTicks: traces.reduce((acc, t) => acc + t.starvationTicks, 0),
    mealsEaten: traces.reduce((acc, t) => acc + t.mealsEaten, 0),
    sprints: traces.reduce((acc, t) => acc + t.sprints, 0),
    meanVisitedCells: round2(traces.reduce((acc, t) => acc + t.visitedCells, 0) / n),
  };
}

export type EvalRunnerOptions = {
  baseSettings: Settings;
  metaMind?: MetaBeliefStore;
  brainFactory?: (settings: Settings, spec: MindEpisodeSpec) => Brain;
  concurrency?: number;
  repeats?: number;
  signal?: AbortSignal;
  onEpisodeDone?: (trace: EpisodeTrace, done: number, total: number) => void;
};

export async function runEpisode(spec: MindEpisodeSpec, options: EvalRunnerOptions): Promise<EpisodeTrace> {
  const { world: seedWorld, settings } = buildEpisodeWorld(spec, options.baseSettings);
  // A/B 评估期强制贪心采样以压低随机波动，确保分数差反映真实法则效果而非骰子噪声。
  settings.model.temperature = Math.min(settings.model.temperature, EVAL_MAX_TEMPERATURE);
  if (settings.model.temperature === 0) settings.model.topP = 1;
  // 使用隔离临时目录承载单局体验，与线上经验检索/危害记忆保持 100% 行为一致且不污染用户存档。
  const scratchDir = mkdtempSync(join(tmpdir(), 'deerlive-mind-rsi-ep-'));
  settings.forage.separateGoal = false;
  settings.memory.experience.enabled = true;
  settings.memory.experience.path = join(scratchDir, 'experience.json');
  settings.thinking.enabled = true;
  settings.thinking.path = join(scratchDir, 'thinking.json');
  settings.calibration.enabled = false;
  settings.motivation.enabled = false;

  const store = new Store(':memory:');
  store.initialize(seedWorld);
  const experience = new ExperienceStore();
  const thinking = new ThinkingStore();
  const calibration = new CalibrationStore();
  const motivation = new MotivationStore();
  const brain: Brain = options.brainFactory
    ? options.brainFactory(settings, spec)
    : new ModelBrain({
      modelConfig: settings.model,
      life: settings.life,
      character: settings.character,
      separateForageGoal: settings.forage.separateGoal,
      cruiseSteps: 0,
    });

  let mealsEaten = 0;
  let rests = 0;
  let sprints = 0;
  let predatorHits = 0;
  let predatorDodges = 0;
  let hazardHits = 0;
  let exhaustionTicks = 0;
  let starvationTicks = 0;
  let deathCause: string | null = null;
  const criticalMoments: CriticalMoment[] = [];

  let pulseSeq = 0;
  try {
    for (let stepIdx = 0; stepIdx < spec.steps; stepIdx++) {
      let beforeWorld = store.load()!;
      if (beforeWorld.dead) break;
      // 模拟真实 3D 思考间隙的山猫实时连招脉冲：未果断拉开距离时会在回合前被逼近/扑咬。
      if (spec.pulseEveryTicks && spec.pulseEveryTicks > 0 && stepIdx > 0 && stepIdx % spec.pulseEveryTicks === 0) {
        const pulse = advancePredatorPulse(beforeWorld, settings.life);
        if (pulse.changed) {
          pulseSeq += 1;
          const healthBeforePulse = beforeWorld.agent.health ?? 100;
          const energyBeforePulse = beforeWorld.agent.energy;
          if (pulse.hit) {
            predatorHits += 1;
            const injury = {
              seq: pulseSeq,
              tick: beforeWorld.tick,
              x: beforeWorld.agent.x,
              y: beforeWorld.agent.y,
              energyLoss: pulse.hit.energyLoss,
              healthLoss: pulse.hit.healthLoss,
              fatal: Boolean(pulse.world.dead),
              outcome: pulse.outcome ?? '遭山猫趁隙扑咬',
            };
            store.saveWorld(pulse.world, { seq: pulseSeq, injury });
            experience.record(pulseFactInput(beforeWorld, injury, settings.life));
            if (criticalMoments.length < MAX_CRITICAL_MOMENTS_PER_EPISODE) {
              criticalMoments.push({
                tick: beforeWorld.tick,
                action: '思考间隙脉冲',
                outcome: injury.outcome,
                healthBefore: healthBeforePulse,
                healthAfter: pulse.world.agent.health ?? 0,
                energyBefore: energyBeforePulse,
                energyAfter: pulse.world.agent.energy,
                hungerAfter: pulse.world.agent.hunger,
                wildlifeCues: wildlifeCues(beforeWorld, settings.life),
                tag: pulse.world.dead ? 'death' : 'pulse_bite',
              });
            }
            if (pulse.world.dead) {
              deathCause = 'predator';
              break;
            }
          } else {
            store.saveWorld(pulse.world);
          }
          beforeWorld = store.load()!;
        }
      }
      const cuesBefore = wildlifeCues(beforeWorld, settings.life);
      const res = await tick(store, {
        brain,
        settings,
        experience,
        thinking,
        metaMind: options.metaMind,
        calibration,
        motivation,
        skipReflection: true,
        strict: false,
        signal: options.signal,
      });
      const ev = res.event;
      const after = res.world;
      if (ev.action.type === 'eat' || ev.effects?.meal) mealsEaten += 1;
      if (ev.action.type === 'rest') rests += 1;
      if (ev.action.type === 'sprint') sprints += 1;
      if (ev.effects?.predator) predatorHits += 1;
      if (ev.effects?.predatorMiss) predatorDodges += 1;
      if (ev.effects?.hazard) hazardHits += 1;
      if (ev.effects?.exhaustion) exhaustionTicks += 1;
      if (after.agent.hunger >= STARVATION_WARN_AT) starvationTicks += 1;

      const healthBefore = ev.experience?.before.health ?? 100;
      const healthAfter = after.agent.health ?? 100;
      const energyBefore = ev.experience?.before.energy ?? beforeWorld.agent.energy;
      const energyAfter = after.agent.energy;
      let tag: CriticalMoment['tag'] | null = null;
      if (after.dead) tag = 'death';
      else if (ev.effects?.predator) tag = 'predator_hit';
      else if (ev.effects?.hazard) tag = 'hazard';
      else if (ev.effects?.exhaustion) tag = 'exhaustion';
      else if (after.agent.hunger >= STARVATION_WARN_AT) tag = 'starvation';
      else if (ev.effects?.predatorMiss) tag = 'predator_dodge';
      else if (healthAfter <= 30 && healthAfter < healthBefore) tag = 'low_health';

      if (tag && criticalMoments.length < MAX_CRITICAL_MOMENTS_PER_EPISODE) {
        criticalMoments.push({
          tick: ev.tick,
          action: actionIdOf(ev.action),
          outcome: ev.outcome,
          healthBefore,
          healthAfter,
          energyBefore,
          energyAfter,
          hungerAfter: after.agent.hunger,
          wildlifeCues: cuesBefore,
          tag,
        });
      }

      if (after.dead) {
        deathCause = ev.effects?.predator
          ? 'predator'
          : ev.effects?.hazard
            ? 'hazard'
            : ev.effects?.exhaustion
              ? 'exhaustion'
              : after.agent.hunger >= STARVATION_WARN_AT
                ? 'starvation'
                : 'unknown';
        break;
      }
    }

    const finalWorld = store.load()!;
    const raw: Omit<EpisodeTrace, 'score'> = {
      specId: spec.id,
      label: spec.label,
      seed: spec.seed,
      survivedTicks: finalWorld.tick,
      plannedSteps: spec.steps,
      dead: Boolean(finalWorld.dead),
      deathCause,
      finalHealth: finalWorld.agent.health ?? 100,
      finalEnergy: finalWorld.agent.energy,
      finalHunger: finalWorld.agent.hunger,
      mealsEaten,
      rests,
      sprints,
      predatorHits,
      predatorDodges,
      hazardHits,
      exhaustionTicks,
      starvationTicks,
      visitedCells: Object.keys(finalWorld.visits).length,
      criticalMoments,
    };
    return { ...raw, score: scoreEpisodeTrace(raw) };
  } finally {
    store.close();
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export async function evaluateSuite(
  specs: readonly MindEpisodeSpec[],
  options: EvalRunnerOptions,
): Promise<{ traces: EpisodeTrace[]; metrics: MindSuiteMetrics }> {
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 2)));
  const repeats = Math.max(1, Math.min(5, Math.floor(options.repeats ?? 1)));
  const expandedSpecs: MindEpisodeSpec[] = [];
  for (let r = 0; r < repeats; r++) {
    for (const spec of specs) expandedSpecs.push(spec);
  }
  const traces = new Array<EpisodeTrace>(expandedSpecs.length);
  let cursor = 0;
  let completed = 0;
  const worker = async () => {
    while (cursor < expandedSpecs.length) {
      const idx = cursor++;
      const trace = await runEpisode(expandedSpecs[idx], options);
      traces[idx] = trace;
      completed += 1;
      options.onEpisodeDone?.(trace, completed, expandedSpecs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, expandedSpecs.length) }, () => worker()));
  return { traces, metrics: aggregateSuiteMetrics(traces) };
}
