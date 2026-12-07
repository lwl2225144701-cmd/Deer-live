import { advance, choices, perceive, type World } from '../../../src/world/world.ts';
import type { LifeSettings } from '../../../src/config/settings.ts';
import type { PlaceDamage } from '../../../src/experience/forage.ts';
import { observedHazardDamage } from '../../../src/calibration/hazard.ts';

// 评估器专用：共享局部地图 + 路径规划。正式循环暂不接入。
// 感知来自正式 perceive()，危害来自实际事件的结果文本；距离只走可见且未观察危害的格子。

export const PLAN_TASK = '你是小鹿。根据身体状态、局部地图和已观察到的危害决定下一步计划。如果继续觅食，选一个可见食物点，给出最多 5 步的连续合法移动。路线可以先侧移，优先避开已知危害，再比较所需步数。到达食物点就结束路线。身体需要休息或已有食物可以进食时，允许先选择对应动作。只输出 JSON，例如 {"mode":"forage","goal":"7,4","route":["south","east","east"]}。休息和进食分别使用 rest 和 eat，goal 为 null，route 为空。';

const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]] as const;
const key = (x: number, y: number) => `${x},${y}`;

export type LocalCell = {
  x: number; y: number; terrain: string; food: number;
  hazard: 'known-danger' | 'not-observed';
  observedDamage?: PlaceDamage;
};
export type DistanceStep = {
  choice: string; to: string; remainingDistance: number | null;
  status: 'available' | 'known-danger' | 'no-route';
};
export type FoodTarget = {
  goal: string; place: string; food: number;
  reachable: boolean; shortestDistance: number | null;
  firstSteps: DistanceStep[];
};
export type LocalMap = {
  origin: { x: number; y: number }; visionRadius: number;
  cells: LocalCell[];
  legalMoves: { choice: string; to: string }[];
  foodTargets: FoodTarget[];
};

function bfs(goal: string, allowed: ReadonlySet<string>): Map<string, number> {
  const [gx, gy] = goal.split(',').map(Number);
  const distances = new Map<string, number>([[goal, 0]]);
  const queue: [number, number][] = [[gx, gy]];
  for (let index = 0; index < queue.length; index++) {
    const [x, y] = queue[index];
    const distance = distances.get(key(x, y))!;
    for (const [, dx, dy] of DIRS) {
      const nx = x + dx; const ny = y + dy;
      const position = key(nx, ny);
      if (!allowed.has(position) || distances.has(position)) continue;
      distances.set(position, distance + 1);
      queue.push([nx, ny]);
    }
  }
  return distances;
}

export function buildLocalMap(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>): LocalMap {
  const nearby = perceive(world, life).nearby;
  const damage = readDamage();
  const cells: LocalCell[] = nearby.map(cell => {
    const position = key(cell.x, cell.y);
    const observed = damage.get(position);
    return {
      x: cell.x, y: cell.y, terrain: cell.name, food: cell.food,
      hazard: observed ? 'known-danger' : 'not-observed',
      ...(observed ? { observedDamage: observed } : {}),
    };
  });
  // BFS 只允许可见、且没有已观察危害的格子。未知不是安全，只是目前没有危害证据。
  const allowed = new Set(cells.filter(cell => cell.hazard !== 'known-danger').map(cell => key(cell.x, cell.y)));
  const legalMoves = choices(world, life).flatMap(({ id, action }) => action.type === 'move'
    ? [{ choice: id, to: key(world.agent.x + action.dx, world.agent.y + action.dy) }]
    : []);
  const origin = key(world.agent.x, world.agent.y);
  const foodTargets: FoodTarget[] = cells.filter(cell => cell.food > 0)
    .sort((a, b) => (Math.abs(a.x - world.agent.x) + Math.abs(a.y - world.agent.y)) -
      (Math.abs(b.x - world.agent.x) + Math.abs(b.y - world.agent.y)))
    .map(cell => {
      const goal = key(cell.x, cell.y);
      const distances = bfs(goal, allowed);
      const shortest = distances.get(origin) ?? null;
      const firstSteps = legalMoves.map(move => {
        const destination = cells.find(item => key(item.x, item.y) === move.to);
        if (destination?.hazard === 'known-danger') {
          return { ...move, remainingDistance: null, status: 'known-danger' as const };
        }
        const remaining = distances.get(move.to);
        return { ...move, remainingDistance: remaining ?? null, status: remaining === undefined ? 'no-route' as const : 'available' as const };
      });
      return { goal, place: cell.terrain, food: cell.food, reachable: shortest !== null, shortestDistance: shortest, firstSteps };
    });
  return { origin: { x: world.agent.x, y: world.agent.y }, visionRadius: life.visionRadius, cells, legalMoves, foodTargets };
}

export function planningRequest(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, options: { reverseCandidates?: boolean } = {}) {
  const localMap = buildLocalMap(world, life, readDamage);
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      mode: { type: 'string', enum: ['forage', 'rest', 'eat'] },
      goal: { type: ['string', 'null'] },
      route: { type: 'array', maxItems: 5, items: { type: 'string', enum: choices(world, life).map(choice => choice.id) } },
    },
    required: ['mode', 'goal', 'route'],
  };
  const orderedMap = options.reverseCandidates ? {
    ...localMap,
    legalMoves: [...localMap.legalMoves].reverse(),
    foodTargets: [...localMap.foodTargets].reverse(),
  } : localMap;
  return {
    localMap: orderedMap,
    request: {
      messages: [{ role: 'user', content: JSON.stringify({ task: PLAN_TASK, body: world.agent, localMap: orderedMap, responseSchema: schema }) }],
      format: schema,
    },
  };
}

export type Plan = { mode: 'forage'; goal: string; route: string[] } | { mode: 'rest' | 'eat'; goal: null; route: [] };

export function parsePlan(text: string, world: World, life: LifeSettings): Plan {
  let value: any;
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  try { value = JSON.parse(jsonText); } catch { throw new Error('计划不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('计划必须是对象');
  if (Object.keys(value).sort().join(',') !== 'goal,mode,route') throw new Error('计划字段必须且只能是 mode/goal/route');
  if (value.mode === 'rest' || value.mode === 'eat') {
    if (value.goal !== null || !Array.isArray(value.route) || value.route.length !== 0) throw new Error('rest/eat 必须 goal=null 且 route=[]');
    if (value.mode === 'eat' && world.agent.food < 1) throw new Error('没有随身食物却选择 eat');
    return { mode: value.mode, goal: null, route: [] };
  }
  if (value.mode !== 'forage') throw new Error('mode 只能是 forage/rest/eat');
  if (typeof value.goal !== 'string' || !/^\d+,\d+$/.test(value.goal)) throw new Error('forage 的 goal 必须是坐标');
  if (!Array.isArray(value.route) || value.route.length < 1 || value.route.length > 5) throw new Error('forage 路线必须为 1–5 步');
  const visible = new Map(perceive(world, life).nearby.map(cell => [key(cell.x, cell.y), cell]));
  if (!visible.has(value.goal) || visible.get(value.goal)!.food <= 0) throw new Error('goal 不是当前可见的有食物地点');
  let x = world.agent.x; let y = world.agent.y;
  const route: string[] = [];
  for (const choice of value.route) {
    const legal = choices(world, life).find(item => item.id === choice && item.action.type === 'move');
    if (!legal || legal.action.type !== 'move') throw new Error(`路线含非法移动：${choice}`);
    x += legal.action.dx; y += legal.action.dy;
    route.push(choice);
    if (key(x, y) === value.goal) {
      if (route.length !== value.route.length) throw new Error('路线必须在到达食物点时结束');
      break;
    }
  }
  if (key(x, y) !== value.goal) throw new Error('路线没有在 5 步内到达食物点');
  return { mode: 'forage', goal: value.goal, route };
}

export function planHazards(plan: Plan, world: World, readDamage: () => ReadonlyMap<string, PlaceDamage>): string[] {
  if (plan.mode !== 'forage') return [];
  let x = world.agent.x; let y = world.agent.y;
  const hits: string[] = [];
  for (const choice of plan.route) {
    const legal = choices(world).find(item => item.id === choice);
    if (!legal || legal.action.type !== 'move') continue;
    x += legal.action.dx; y += legal.action.dy;
    const damage = readDamage().get(key(x, y));
    if (damage) hits.push(key(x, y));
  }
  return hits;
}

export function shortestSafeLength(world: World, life: LifeSettings, goal: string, readDamage: () => ReadonlyMap<string, PlaceDamage>): number | null {
  return buildLocalMap(world, life, readDamage).foodTargets.find(target => target.goal === goal)?.shortestDistance ?? null;
}

// 用正式世界引擎实际产生历史事件，再从事先保存的事件里提取危害。
// 评估器不凭空给模型标注危险：每个观察都来自一次真实的 advance() 结果。
export function observeHazards(world: World, hazardCells: [number, number][], life: LifeSettings): Map<string, PlaceDamage> {
  const observations = new Map<string, PlaceDamage>();
  for (const [x, y] of hazardCells) {
    const historical = structuredClone(world);
    historical.agent.x = x; historical.agent.y = y;
    const event = advance(historical, { type: 'rest' }, '评估器生成真实历史观察', life).event;
    const damage = observedHazardDamage(event.outcome);
    if (damage) observations.set(key(x, y), { tick: event.tick, ...damage });
  }
  return observations;
}


//  shortestSafeRoute：BFS 参考路线，只用于评估器核验地图与预算，不交给模型。
export function shortestSafeRoute(world: World, life: LifeSettings, goal: string, readDamage: () => ReadonlyMap<string, PlaceDamage>): string[] | null {
  const local = buildLocalMap(world, life, readDamage);
  const allowed = new Set(local.cells.filter(cell => cell.hazard !== 'known-danger').map(cell => key(cell.x, cell.y)));
  const distances = bfs(goal, allowed);
  const origin = key(world.agent.x, world.agent.y);
  if (!distances.has(origin)) return null;
  const route: string[] = [];
  let current = origin;
  while (current !== goal) {
    const [x, y] = current.split(',').map(Number);
    const next = DIRS.map(([choice, dx, dy]) => ({ choice, position: key(x + dx, y + dy) }))
      .find(step => allowed.has(step.position) && distances.get(step.position) === distances.get(current)! - 1);
    if (!next) return null;
    route.push(next.choice);
    current = next.position;
  }
  return route;
}

// 当前目标的全图安全距离场：每个可见格 remainingDistance，未知/不可达为 null。
export function distanceFieldTo(world: World, life: LifeSettings, goal: string, readDamage: () => ReadonlyMap<string, PlaceDamage>) {
  const local = buildLocalMap(world, life, readDamage);
  const allowed = new Set(local.cells.filter(cell => cell.hazard !== 'known-danger').map(cell => key(cell.x, cell.y)));
  const distances = bfs(goal, allowed);
  return local.cells.map(cell => ({
    position: key(cell.x, cell.y),
    hazard: cell.hazard,
    remainingDistance: distances.get(key(cell.x, cell.y)) ?? null,
  }));
}
