import { foodRoutingHungerThreshold, isLocomotionAction, perceive, type Event, type World } from '../world/world.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';

export type ExplorationFact = {
  x: number; y: number; attempts: number; emptyAttempts: number; foodCollected: number;
  energySpent: number; firstTick: number; lastTick: number; lastFoodRemaining: number;
};
export type ExplorationGoal = { x: number; y: number; selectedAt: number; source: 'ollama'; stalledMoves: number; bestDistance: number; purpose?: 'forage'; observedDamage?: string };
export type LocomotionMove = { tick: number; from: { x: number; y: number }; to: { x: number; y: number }; source: string };
export type RecentAreaWindow = { moves: number; uniqueCells: number; spanTiles: number };
export type LearningContext = {
  facts: ExplorationFact[];
  recentMoves: LocomotionMove[];
  immediateReversals: number;
  recentArea?: RecentAreaWindow;
  goal: ExplorationGoal | null;
};
export type LearningRecord = { offered: LearningContext; goalBeforeAction?: ExplorationGoal | null; goalAfter: ExplorationGoal | null; goalEnd?: 'explored' | 'stalled' };

// 单一事实源：判定紧邻两步位移（含普通移动、2 格疾奔及二者混用）是否沿同轴原路反向折返。
export function isImmediateAxisReversal(
  prev: Pick<LocomotionMove, 'tick' | 'from' | 'to'>,
  curr: Pick<LocomotionMove, 'tick' | 'from' | 'to'>,
): boolean {
  if (curr.tick !== prev.tick + 1) return false;
  if (curr.to.x === prev.from.x && curr.to.y === prev.from.y) return true;
  const pdx = Math.sign(prev.to.x - prev.from.x);
  const pdy = Math.sign(prev.to.y - prev.from.y);
  const cdx = Math.sign(curr.to.x - curr.from.x);
  const cdy = Math.sign(curr.to.y - curr.from.y);
  return (pdx !== 0 || pdy !== 0) && cdx === -pdx && cdy === -pdy;
}

// Statistics describe observed outcomes, never inferred permanent world rules.
export function explorationFacts(events: Event[]): ExplorationFact[] {
  const facts = new Map<string, ExplorationFact>();
  for (const e of events) {
    if ((!e.effects?.meal && e.action.type !== 'explore') || !e.observation || !e.experience) continue;
    const o = e.observation, b = e.experience;
    const food = e.effects?.meal ? 1 : b.after.food - b.before.food;
    const id = `${o.x},${o.y}`;
    const f = facts.get(id) || { x: o.x, y: o.y, attempts: 0, emptyAttempts: 0, foodCollected: 0, energySpent: 0, firstTick: e.tick, lastTick: e.tick, lastFoodRemaining: o.foodRemaining };
    f.attempts++; if (food === 0 && o.foodRemaining === 0) f.emptyAttempts++;
    f.foodCollected += food; f.energySpent += Math.max(0, b.before.energy - b.after.energy);
    f.lastTick = e.tick; f.lastFoodRemaining = o.foodRemaining;
    facts.set(id, f);
  }
  return [...facts.values()];
}

export function goalCandidates(world: World, learning: LearningContext, life: LifeSettings = DEFAULT_SETTINGS.life) {
  const cells = new Map(perceive(world, life).nearby.map(p => [`${p.x},${p.y}`, { id: `${p.x},${p.y}`, x: p.x, y: p.y }]));
  const foodRouteMuted = world.agent.hunger < foodRoutingHungerThreshold(world, life);
  for (const f of learning.facts) {
    if (f.lastFoodRemaining <= 0) continue;
    const k = `${f.x},${f.y}`;
    // 还不饿时，不把反复回访过的旧果丛从视野外硬拉进候选，避免围着单一满果丛绕圈。
    if (foodRouteMuted && !cells.has(k) && (world.visits[k] ?? 0) >= 3) continue;
    cells.set(k, { id: k, x: f.x, y: f.y });
  }
  return [...cells.values()];
}

export function updateGoal(goal: ExplorationGoal | null, event: Event): Pick<LearningRecord, 'goalAfter' | 'goalEnd'> {
  if (!goal) return { goalAfter: null };
  const after = event.experience!.after;
  if ((event.effects?.meal || event.action.type === 'explore') && after.x === goal.x && after.y === goal.y) return { goalAfter: null, goalEnd: 'explored' };
  const distance = (a: { x: number; y: number }) => Math.abs(a.x - goal.x) + Math.abs(a.y - goal.y);
  const distAfter = distance(after);
  // 已经到达过目标格（bestDistance === 0）却未探索并主动移离，立即释放僵尸目标，
  // 避免继续空耗 4 步并阻断巡航。
  const moved = isLocomotionAction(event.action);
  if (goal.bestDistance === 0 && moved && distAfter > 0) {
    return { goalAfter: null, goalEnd: 'stalled' };
  }
  // Rest/eating can interrupt a journey without losing the destination. Four
  // consecutive moves without a new best distance abandon it; actions stay legal.
  const improved = distAfter < goal.bestDistance;
  const next = { ...goal, bestDistance: Math.min(goal.bestDistance, distAfter), stalledMoves: moved ? (improved ? 0 : goal.stalledMoves + 1) : goal.stalledMoves };
  if (next.stalledMoves >= 4) return { goalAfter: null, goalEnd: 'stalled' };
  return { goalAfter: next };
}
