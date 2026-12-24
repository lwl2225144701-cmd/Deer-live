import {
  environmentOf,
  isLocomotionAction,
  type Action,
  type World,
  type WorldClockSettings,
} from '../world/world.ts';
import { outerFooting, resolvePlaceAt } from '../world/frontier.ts';
import type {
  ObservableTerrainClass,
  TransitionStateFeatures,
  WorldModelPrediction,
} from './types.ts';

// 严格因果、只读的记忆快照视图：只允许包含当前 tick 之前亲历过或当前视野内可见的客观事实，
// 严禁读取世界真相中的隐形 hazard 字段或视野外未见食物。
export type CausalMemoryView = {
  knownHazards: ReadonlySet<string>;
  seenFood: ReadonlySet<string>;
  recentEmptyAt: ReadonlyMap<string, number>;
  lastPredatorTick?: number;
  emptyWindowTicks?: number;
};

export const EMPTY_CAUSAL_MEMORY: CausalMemoryView = {
  knownHazards: new Set(),
  seenFood: new Set(),
  recentEmptyAt: new Map(),
};

// 仅基于小鹿可见地名归类可观察地形（不读取隐形 hazard 真相字段）。
export function classifyObservableTerrain(placeName: string | undefined, onFord = false): ObservableTerrainClass {
  if (onFord) return 'water_ford';
  const name = (placeName ?? '').trim();
  if (!name || name === '草地') return 'grass';
  if (/小屋|木屋|窝棚/.test(name)) return 'cottage';
  if (/树洞|岩洞|密丛|藏身|垂柳/.test(name)) return 'refuge_cover';
  if (/陷坑|覆叶坑|暗坑/.test(name)) return 'pit_ground';
  if (/菇|菌/.test(name)) return 'fungus_hollow';
  if (/泥|沼|泽|湿地|烂滩/.test(name)) return 'wetland_bog';
  if (/荆|棘|刺/.test(name)) return 'thorn_bramble';
  if (/莓|果|苹果|草莓|橡|栗|坚果|冬芽|嫩芽|草甸|花甸|浆果/.test(name)) return 'forage_patch';
  return 'other_place';
}

export function actionDestination(world: Pick<World, 'agent'>, action: Action): { x: number; y: number } {
  const { x, y } = world.agent;
  if (action.type === 'move') return { x: x + action.dx, y: y + action.dy };
  if (action.type === 'sprint') return { x: x + action.dx * 2, y: y + action.dy * 2 };
  return { x, y };
}

// 纯函数、零副作用特征构造器：供 Shadow Mode、离线评估与 Model-based Planner 共享同一特征口径。
export function extractStateFeatures(
  world: World,
  action: Action,
  memory: CausalMemoryView = EMPTY_CAUSAL_MEMORY,
  clock?: Partial<WorldClockSettings>,
): TransitionStateFeatures {
  const a = world.agent;
  const fromKey = `${a.x},${a.y}`;
  const dest = actionDestination(world, action);
  const destKey = `${dest.x},${dest.y}`;
  const fromVisits = world.visits[fromKey] ?? 0;
  const destVisits = world.visits[destKey] ?? 0;
  const isNewTile = isLocomotionAction(action) && destVisits === 0;
  const originPlace = resolvePlaceAt(world, a.x, a.y);
  const destPlace = resolvePlaceAt(world, dest.x, dest.y);
  const onFord = Boolean(world.frontier && outerFooting(world.frontier, dest.x, dest.y) === 'ford');
  const originTerrainClass = classifyObservableTerrain(originPlace?.name, false);
  const destTerrainClass = classifyObservableTerrain(destPlace?.name, onFord);
  const env = environmentOf(world, clock);
  const emptyWindow = memory.emptyWindowTicks ?? 12;
  const emptyTick = memory.recentEmptyAt.get(fromKey);
  const seenEmptyRecently = emptyTick !== undefined && (world.tick - emptyTick <= emptyWindow);
  const lastPredTick = memory.lastPredatorTick ?? -999;

  return {
    hunger: a.hunger,
    energy: a.energy,
    curiosity: a.curiosity,
    health: a.health ?? 100,
    food: a.food,
    energyZero: a.energy <= 0,
    lowEnergy: a.energy <= 30,
    hungry: a.hunger >= 60,
    starving: a.hunger >= 85,
    satiated: a.hunger < 20,
    actionType: action.type,
    isLocomotion: isLocomotionAction(action),
    isNewTile,
    fromVisits,
    destVisits,
    onFord,
    onCottage: originTerrainClass === 'cottage',
    knownHazardAtOrigin: memory.knownHazards.has(fromKey),
    knownHazardAtDest: memory.knownHazards.has(destKey),
    seenFoodAtOrigin: memory.seenFood.has(fromKey),
    seenEmptyAtOriginRecently: seenEmptyRecently,
    recentPredatorThreat: (world.tick - lastPredTick <= 3) || ((world.startledUntilTick ?? 0) > world.tick),
    originTerrainClass,
    destTerrainClass,
    clockEnabled: world.worldTimeMinutes !== undefined,
    isFrontier: Boolean(world.frontier),
    daylight: env.daylight,
    weather: env.weather,
    season: env.season,
    cottageLampOn: Boolean(env.cottageLampOn),
  };
}

const clampBody = (v: number) => Math.max(0, Math.min(100, Math.round(v)));

// 仅用于 Planner 短程推演的轻量投影世界：绝不修改权威 World 对象，也绝不读取或推演任何隐形真相字段。
// 仅按世界模型的预测 delta 更新身体状态、位置与假想到访计数，用于 2 步前瞻。
export function projectHypotheticalWorld(
  world: World,
  action: Action,
  prediction: WorldModelPrediction,
): World {
  const dest = actionDestination(world, action);
  const destKey = `${dest.x},${dest.y}`;
  const a = world.agent;
  const nextAgent = {
    ...a,
    x: dest.x,
    y: dest.y,
    hunger: clampBody(a.hunger + prediction.expected.hungerDelta),
    energy: clampBody(a.energy + prediction.expected.energyDelta),
    curiosity: clampBody(a.curiosity + prediction.expected.curiosityDelta),
    health: clampBody((a.health ?? 100) + prediction.expected.healthDelta),
  };
  const nextVisits = {
    ...world.visits,
    [destKey]: (world.visits[destKey] ?? 0) + 1,
  };
  return {
    ...world,
    tick: world.tick + 1,
    agent: nextAgent,
    visits: nextVisits,
  };
}
