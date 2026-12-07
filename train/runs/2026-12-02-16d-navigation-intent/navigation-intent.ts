import { choices, perceive, type Action, type World } from '../../../src/world/world.ts';
import type { LifeSettings } from '../../../src/config/settings.ts';
import type { PlaceDamage } from '../../../src/experience/forage.ts';
import { buildLocalMap, distanceFieldTo } from '../2026-12-01-13-local-plan/planning.ts';

export const NAVIGATION_TASK = '你是小鹿。当前目标由系统保留。根据身体状态、局部地图、当前目标、已知危害和最近的折返记录，选择下一步意图。continue 表示继续当前目标：系统会依据当前距离场，执行一个避开已知危害且能缩短剩余距离的合法首步；目标离开视野时，系统会采用 navigationMemory.returnOption 的安全返回首步。rest 表示在原地休息。change-target 表示改选另一个当前可见的有食物地点，并在 goal 给出坐标；系统会先更新目标，再执行通往新目标的安全缩短首步。未知危害不等于安全。只输出 JSON：继续 {"intent":"continue"}，休息 {"intent":"rest"}，换目标 {"intent":"change-target","goal":"7,4"}。';

export type NavigationIntent =
  | { intent: 'continue' }
  | { intent: 'rest' }
  | { intent: 'change-target'; goal: string };

export type ProgressOption = {
  goal: string;
  currentRemainingDistance: number | null;
  firstSteps: { choice: string; to: string; remainingDistance: number; shortensBy: number }[];
  suggestedFirstStep: string | null;
  note: string;
};

export type ReturnOption = {
  point: string;
  status: 'available' | 'no-route';
  suggestedFirstStep: string | null;
  remainingSteps: number | null;
  note: string;
};

const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]] as const;
const key = (x: number, y: number) => `${x},${y}`;

export function navigationSchema() {
  const single = (intent: 'continue' | 'rest') => ({
    type: 'object', additionalProperties: false,
    properties: { intent: { const: intent } }, required: ['intent'],
  });
  return {
    oneOf: [
      single('continue'),
      single('rest'),
      {
        type: 'object', additionalProperties: false,
        properties: { intent: { const: 'change-target' }, goal: { type: 'string', pattern: '^\\d+,\\d+$' } },
        required: ['intent', 'goal'],
      },
    ],
  };
}

export function progressOption(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, goal: string): ProgressOption {
  const localMap = buildLocalMap(world, life, readDamage);
  const distances = new Map(distanceFieldTo(world, life, goal, readDamage).map(cell => [cell.position, cell.remainingDistance]));
  const here = key(world.agent.x, world.agent.y);
  const hereDistance = distances.get(here) ?? null;
  const firstSteps = localMap.legalMoves.map(move => {
    const remainingDistance = distances.get(move.to) ?? null;
    return { choice: move.choice, to: move.to, remainingDistance, shortensBy: remainingDistance !== null && hereDistance !== null ? hereDistance - remainingDistance : null };
  }).filter(step => step.remainingDistance !== null && hereDistance !== null && step.remainingDistance < hereDistance)
    .map(step => ({ choice: step.choice, to: step.to, remainingDistance: step.remainingDistance!, shortensBy: step.shortensBy! }));
  return {
    goal,
    currentRemainingDistance: hereDistance,
    firstSteps,
    suggestedFirstStep: firstSteps[0]?.choice ?? null,
    note: '候选只来自当前距离场：合法、避开已知危害、剩余距离严格变小。是否继续由模型决定。',
  };
}

// 沿用第 16C 轮返回候选：只在当前可见且未观察危害的格子上求路。
export function returnOption(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, point: string): ReturnOption {
  const localMap = buildLocalMap(world, life, readDamage);
  const cells = new Map(localMap.cells.map(cell => [key(cell.x, cell.y), cell]));
  if (!cells.has(point)) return { point, status: 'no-route', suggestedFirstStep: null, remainingSteps: null, note: '返回点不在当前视野内' };
  const allowed = new Set(localMap.cells.filter(cell => cell.hazard !== 'known-danger').map(cell => key(cell.x, cell.y)));
  const origin = key(world.agent.x, world.agent.y);
  const distances = new Map<string, number>([[point, 0]]);
  const queue: [number, number][] = [point.split(',').map(Number) as [number, number]];
  for (let index = 0; index < queue.length; index++) {
    const [x, y] = queue[index];
    for (const [, dx, dy] of DIRS) {
      const next = key(x + dx, y + dy);
      if (!allowed.has(next) || distances.has(next)) continue;
      distances.set(next, distances.get(key(x, y))! + 1);
      queue.push([x + dx, y + dy]);
    }
  }
  if (!distances.has(origin)) return { point, status: 'no-route', suggestedFirstStep: null, remainingSteps: null, note: '当前可见网格没有安全路线' };
  let current = origin;
  const route: string[] = [];
  while (current !== point) {
    const [x, y] = current.split(',').map(Number);
    const next = DIRS.map(([choice, dx, dy]) => ({ choice, position: key(x + dx, y + dy) }))
      .find(step => allowed.has(step.position) && distances.get(step.position) === distances.get(current)! - 1);
    if (!next) return { point, status: 'no-route', suggestedFirstStep: null, remainingSteps: null, note: '安全路线中断' };
    route.push(next.choice);
    current = next.position;
  }
  return { point, status: 'available', suggestedFirstStep: route[0] ?? null, remainingSteps: route.length, note: '只经过当前可见且未观察危害的格子' };
}

export function navigationRequest(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, activeGoal: string | null, recentMoves: unknown[], immediateReversals: number, continueOption: ProgressOption | ReturnOption | null, navigationMemory: unknown, phase: Record<string, unknown>) {
  const localMap = buildLocalMap(world, life, readDamage);
  const target = activeGoal ? localMap.foodTargets.find(item => item.goal === activeGoal) : null;
  const schema = navigationSchema();
  const payload = {
    task: NAVIGATION_TASK,
    body: world.agent,
    localMap,
    activeGoal: activeGoal ? { goal: activeGoal, shortestDistance: target?.shortestDistance ?? null, reachable: target?.reachable ?? false } : null,
    distanceField: activeGoal ? distanceFieldTo(world, life, activeGoal, readDamage) : [],
    ...(continueOption ? { continueOption } : {}),
    ...(navigationMemory ? { navigationMemory } : {}),
    recentMoves,
    immediateReversals,
    phase,
    responseSchema: schema,
  };
  return { request: { messages: [{ role: 'user' as const, content: JSON.stringify(payload) }], format: schema }, payload };
}

export function parseNavigationIntent(text: string, world: World, life: LifeSettings): NavigationIntent {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value: any;
  try { value = JSON.parse(jsonText); } catch { throw new Error('导航意图不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('导航意图必须是对象');
  if (value.intent === 'continue' || value.intent === 'rest') {
    if (Object.keys(value).sort().join(',') !== 'intent') throw new Error(`${value.intent} 只能返回 intent，不能携带 goal`);
    return { intent: value.intent };
  }
  if (value.intent === 'change-target') {
    if (Object.keys(value).sort().join(',') !== 'goal,intent') throw new Error('change-target 字段必须且只能是 intent/goal');
    if (typeof value.goal !== 'string' || !/^\d+,\d+$/.test(value.goal)) throw new Error('change-target 的 goal 必须是坐标');
    const visible = perceive(world, life).nearby.find(cell => key(cell.x, cell.y) === value.goal && cell.food > 0);
    if (!visible) throw new Error('goal 不是当前可见的有食物地点');
    return { intent: 'change-target', goal: value.goal };
  }
  throw new Error('intent 只能是 continue/rest/change-target');
}

export function actionForChoice(world: World, life: LifeSettings, choice: string): Action {
  const legal = choices(world, life).find(item => item.id === choice);
  if (!legal) throw new Error(`非法动作：${choice}`);
  return legal.action;
}
