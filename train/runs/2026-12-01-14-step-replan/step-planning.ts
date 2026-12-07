import { choices, perceive, type World } from '../../../src/world/world.ts';
import type { LifeSettings } from '../../../src/config/settings.ts';
import type { PlaceDamage } from '../../../src/experience/forage.ts';
import { buildLocalMap, distanceFieldTo } from '../2026-12-01-13-local-plan/planning.ts';

// 第 14 轮逐步决策：保留目标，每回合只选一个合法动作。
// BFS 只提供距离，不提供动作；模型可继续、休息、采集、进食或改选目标。

export const STEP_TASK = '你是小鹿。根据身体状态、局部地图、当前食物目标和最近的折返记录，决定这一回合只执行哪一个合法动作。可以继续移动、休息、采集或进食，也可以把 goal 改为另一个可见食物点重新选目标。已知危害要避开；未知危害不等于安全。BFS 距离只告诉你绕过已知危害后还要走多远，不替你选动作。只输出 JSON，例如 {"choice":"east","goal":null}；goal 为 null 表示保持当前目标，坐标表示重新选择目标。';

export type StepDecision = { choice: string; goal: string | null };

export function stepRequest(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, activeGoal: string | null, recentMoves: { tick: number; choice: string; from: string; to: string }[], immediateReversals: number, options: { reverseCandidates?: boolean } = {}) {
  const localMap = buildLocalMap(world, life, readDamage);
  const orderedMap = options.reverseCandidates ? {
    ...localMap,
    legalMoves: [...localMap.legalMoves].reverse(),
    foodTargets: [...localMap.foodTargets].reverse(),
    cells: [...localMap.cells].reverse(),
  } : localMap;
  const legalActions = choices(world, life).map(({ id, label }) => ({ id, label }));
  const schema = {
    type: 'object', additionalProperties: false,
    properties: {
      choice: { type: 'string', enum: legalActions.map(action => action.id) },
      goal: { type: ['string', 'null'] },
    },
    required: ['choice', 'goal'],
  };
  const target = activeGoal ? orderedMap.foodTargets.find(item => item.goal === activeGoal) : null;
  const payload = {
    task: STEP_TASK,
    body: world.agent,
    localMap: orderedMap,
    activeGoal: activeGoal ? { goal: activeGoal, shortestDistance: target?.shortestDistance ?? null, reachable: target?.reachable ?? false } : null,
    distanceField: activeGoal ? distanceFieldTo(world, life, activeGoal, readDamage) : [],
    recentMoves,
    immediateReversals,
    legalActions,
    responseSchema: schema,
  };
  return { request: { messages: [{ role: 'user', content: JSON.stringify(payload) }], format: schema }, payload };
}

export function parseStepDecision(text: string, world: World, life: LifeSettings): StepDecision {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value: any;
  try { value = JSON.parse(jsonText); } catch { throw new Error('动作决策不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'choice,goal') throw new Error('动作决策字段必须且只能是 choice/goal');
  const legal = choices(world, life).find(choice => choice.id === value.choice);
  if (!legal) throw new Error(`非法动作：${value.choice}`);
  if (value.goal !== null) {
    if (typeof value.goal !== 'string') throw new Error('goal 必须是坐标或 null');
    const visible = perceive(world, life).nearby.find(cell => `${cell.x},${cell.y}` === value.goal && cell.food > 0);
    if (!visible) throw new Error('goal 不是当前可见的有食物地点');
  }
  return { choice: value.choice, goal: value.goal };
}
