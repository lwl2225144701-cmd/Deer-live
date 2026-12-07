import { choices, type World } from '../../../src/world/world.ts';
import type { LifeSettings } from '../../../src/config/settings.ts';
import type { PlaceDamage } from '../../../src/experience/forage.ts';
import { buildLocalMap } from '../2026-12-01-13-local-plan/planning.ts';

// 候选路线组：BFS 枚举少量安全路线，模型选一条或选择合法动作中途调整。
export const MENU_TASK = '你是小鹿。当前食物目标已选定。candidateRoutes 是绕过已知危害的少量合法路线；选择一条路线时只执行它的第一步，下一回合会重新评估。也可以不选路线，改用 legalActions 中的动作中途调整。到达食物点后应 explore 采集，有食物且饥饿时 eat。已知危害要避开，未知危害不等于安全。只输出 JSON：{"routeId":"r1","choice":null} 或 {"routeId":null,"choice":"east"}。';

const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];
const key = (x, y) => `${x},${y}`;

export function candidateRoutes(world: World, life: LifeSettings, goal: string, readDamage: () => ReadonlyMap<string, PlaceDamage>, limit = 3) {
  const local = buildLocalMap(world, life, readDamage);
  const allowed = new Set(local.cells.filter(cell => cell.hazard !== 'known-danger').map(cell => key(cell.x, cell.y)));
  const origin = key(world.agent.x, world.agent.y);
  if (!allowed.has(goal) || !allowed.has(origin)) return [];
  // 先求最短距离，再枚举最多长两步的备选；不提供危险格上的路线。
  const distance = new Map([[goal, 0]]);
  const queue = [[...goal.split(',').map(Number)]];
  for (let index = 0; index < queue.length; index++) {
    const [x, y] = queue[index];
    for (const [, dx, dy] of DIRS) {
      const position = key(x + dx, y + dy);
      if (!allowed.has(position) || distance.has(position)) continue;
      distance.set(position, distance.get(key(x, y)) + 1);
      queue.push([x + dx, y + dy]);
    }
  }
  const shortest = distance.get(origin);
  if (shortest === undefined) return [];
  if (shortest === 0) return [];
  const maxLength = Math.min(7, shortest + 2);
  const routes = [];
  const visited = new Set([origin]);
  function dfs(position, route) {
    if (routes.length >= limit || route.length > maxLength) return;
    if (position === goal) { routes.push([...route]); return; }
    const [x, y] = position.split(',').map(Number);
    for (const [choice, dx, dy] of DIRS) {
      const next = key(x + dx, y + dy);
      if (!allowed.has(next) || visited.has(next)) continue;
      const remaining = distance.get(next);
      if (remaining === undefined || route.length + 1 + remaining > maxLength) continue;
      visited.add(next); route.push(choice);
      dfs(next, route);
      route.pop(); visited.delete(next);
      if (routes.length >= limit) return;
    }
  }
  dfs(origin, []);
  return routes.sort((a, b) => a.length - b.length || a.join(',').localeCompare(b.join(','))).slice(0, limit)
    .map((route, index) => ({ id: `r${index + 1}`, route, length: route.length }));
}

export function menuRequest(world: World, life: LifeSettings, goal: string, readDamage: () => ReadonlyMap<string, PlaceDamage>, recentMoves: unknown[], immediateReversals: number) {
  const localMap = buildLocalMap(world, life, readDamage);
  const routes = candidateRoutes(world, life, goal, readDamage);
  const legalActions = choices(world, life).map(({ id, label }) => ({ id, label }));
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      routeId: { type: ['string', 'null'], enum: [...routes.map(route => route.id), null] },
      choice: { type: ['string', 'null'], enum: [...legalActions.map(action => action.id), null] },
    },
    required: ['routeId', 'choice'],
  };
  const payload = {
    task: MENU_TASK,
    body: world.agent,
    activeGoal: { goal, atGoal: key(world.agent.x, world.agent.y) === goal },
    localMap,
    candidateRoutes: routes,
    recentMoves,
    immediateReversals,
    legalActions,
    responseSchema: schema,
  };
  return { routes, request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: schema } };
}

export function parseMenuDecision(text: string, world: World, life: LifeSettings, routes: { id: string; route: string[] }[]) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value: any;
  try { value = JSON.parse(jsonText); } catch { throw new Error('候选路线决策不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Object.keys(value).sort().join(',') !== 'choice,routeId') throw new Error('字段必须且只能是 routeId/choice');
  if (value.routeId === null && value.choice === null) throw new Error('routeId 与 choice 不能同时为空');
  if (value.routeId !== null) {
    const route = routes.find(item => item.id === value.routeId);
    if (!route) throw new Error('非法候选路线');
    // 模型常同时返回路线和它的首步；两者一致时视为冗余表达，冲突时拒绝。
    if (value.choice !== null && value.choice !== route.route[0]) throw new Error('routeId 与 choice 指向不同动作');
    return { routeId: route.id, choice: route.route[0], route: route.route };
  }
  const legal = choices(world, life).find(item => item.id === value.choice);
  if (!legal) throw new Error(`非法动作：${value.choice}`);
  return { routeId: null, choice: value.choice, route: null };
}
