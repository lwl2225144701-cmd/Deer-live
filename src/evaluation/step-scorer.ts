import type { Event } from '../world/world.ts';
import { isLocomotionAction } from '../world/world.ts';

export type StepRewardWeights = {
  missing_state: number;
  fallback: number;
  hazard_hurt: number;
  leave_hazard: number;
  explore_gain_per_food: number;
  explore_sniff_food: number;
  empty_explore: number;
  eat_relief: number;
  eat_wild_relief: number;
  eat_visitor_relief: number;
  eat_early: number;
  eat_mild: number;
  eat_wild_mild: number;
  eat_visitor_mild: number;
  rest_critical: number;
  rest_recover: number;
  rest_topoff: number;
  rest_mild: number;
  wasted_rest: number;
  leave_empty_new: number;
  move_new: number;
  move_goal_leave_empty: number;
  move_goal: number;
  leave_empty: number;
  aimless_move: number;
  oscillation: number;
  sprint_escape: number;
  defend_repel: number;
};

export const DEFAULT_STEP_REWARD_WEIGHTS: StepRewardWeights = {
  missing_state: -3.0,
  fallback: -4.0,
  hazard_hurt: -4.5,
  leave_hazard: 2.8,
  explore_gain_per_food: 3.8,
  explore_sniff_food: 1.8,
  empty_explore: -2.2,
  eat_relief: 3.0,
  eat_wild_relief: 3.4,
  eat_visitor_relief: 3.2,
  eat_early: -1.5,
  eat_mild: 0.8,
  eat_wild_mild: 1.2,
  eat_visitor_mild: 1.0,
  rest_critical: 3.0,
  rest_recover: 1.4,
  rest_topoff: 0.2,
  rest_mild: -1.4,
  wasted_rest: -4.2,
  leave_empty_new: 2.6,
  move_new: 2.0,
  move_goal_leave_empty: 1.6,
  move_goal: 1.2,
  leave_empty: 0.8,
  aimless_move: -0.4,
  oscillation: -1.2,
  sprint_escape: 2.2,
  defend_repel: 3.0,
};

export type StepScoreCategory =
  | 'forage_wild'
  | 'forage_visitor'
  | 'forage_carry'
  | 'sniff_food'
  | 'empty_explore'
  | 'hazard'
  | 'rest'
  | 'move'
  | 'defense'
  | 'system';

export type StepScoreResult = {
  reward: number;
  tag: string;
  category: StepScoreCategory;
  mealSource?: 'wild' | 'visitor' | 'carried';
};

export const DEFAULT_EMPTY_TILE_WINDOW_TICKS = 12;

// 滑动窗口空地追踪器：取代永不过期的 Set。
// 超过窗口期自动过期；若同一坐标后续重新观察到食物或完成取食，立即清除空地标记。
export class EmptyTileTracker {
  private readonly emptyAt = new Map<string, number>();
  private readonly windowTicks: number;

  constructor(windowTicks = DEFAULT_EMPTY_TILE_WINDOW_TICKS) {
    this.windowTicks = Math.max(1, Math.floor(windowTicks));
  }

  private prune(currentTick: number): void {
    for (const [posKey, observedTick] of this.emptyAt) {
      if (currentTick - observedTick > this.windowTicks) {
        this.emptyAt.delete(posKey);
      }
    }
  }

  markEmpty(posKey: string, tick: number): void {
    this.prune(tick);
    this.emptyAt.set(posKey, tick);
  }

  clear(posKey: string): void {
    this.emptyAt.delete(posKey);
  }

  has(posKey: string, currentTick: number): boolean {
    const observed = this.emptyAt.get(posKey);
    if (observed === undefined) return false;
    if (currentTick - observed > this.windowTicks) {
      this.emptyAt.delete(posKey);
      return false;
    }
    return true;
  }

  activeKeys(currentTick: number): Set<string> {
    this.prune(currentTick);
    return new Set(this.emptyAt.keys());
  }

  observeEvent(ev: Pick<Event, 'tick' | 'action' | 'observation' | 'experience' | 'effects'>): void {
    this.prune(ev.tick);
    const before = ev.experience?.before;
    const after = ev.experience?.after;
    const obsKey = ev.observation ? `${ev.observation.x},${ev.observation.y}` : (before ? `${before.x},${before.y}` : null);
    if (!obsKey) return;

    // 该格被证实有食物（嗅到剩余食物、采到食物或成功就地取食），立即清除过时的空地标记。
    const gainedBagFood = Boolean(before && after && after.food > before.food);
    const observedFood = (ev.observation?.foodRemaining ?? 0) > 0;
    const ateMeal = Boolean(ev.effects?.meal);
    if (gainedBagFood || observedFood || ateMeal) {
      this.emptyAt.delete(obsKey);
      return;
    }

    if (ev.action?.type === 'explore') {
      this.emptyAt.set(obsKey, ev.tick);
    }
  }
}

export function mergeRewardWeights(partial?: Partial<StepRewardWeights>): StepRewardWeights {
  if (!partial) return { ...DEFAULT_STEP_REWARD_WEIGHTS };
  return { ...DEFAULT_STEP_REWARD_WEIGHTS, ...partial };
}

export function isValidFoodSniff(ev: Pick<Event, 'action' | 'observation' | 'experience'>): boolean {
  if (ev.action?.type !== 'explore') return false;
  const before = ev.experience?.before;
  const after = ev.experience?.after;
  const deltaFood = before && after ? after.food - before.food : 0;
  return deltaFood <= 0 && (ev.observation?.foodRemaining ?? 0) > 0;
}

export function isEmptyExplore(ev: Pick<Event, 'action' | 'observation' | 'experience'>): boolean {
  if (ev.action?.type !== 'explore') return false;
  const before = ev.experience?.before;
  const after = ev.experience?.after;
  const deltaFood = before && after ? after.food - before.food : 0;
  return deltaFood <= 0 && (ev.observation?.foodRemaining ?? 0) <= 0;
}

// 统一客观单步评分函数（兼容零携带就地取食与历史带粮模式）：
// 严格区分 有效嗅闻发现食物 / 空探索 / 野果进食 / 访客留果进食 / 险地脱困与停留。
export function scoreStepEvent(
  ev: Partial<Event>,
  visitedBefore: ReadonlySet<string>,
  recentEmptyTiles: ReadonlySet<string>,
  rawWeights?: Partial<StepRewardWeights>,
): StepScoreResult {
  const w = mergeRewardWeights(rawWeights);
  const actionType = ev.action?.type;
  const before = ev.experience?.before;
  const after = ev.experience?.after;
  if (!before || !after) return { reward: w.missing_state, tag: 'missing_state', category: 'system' };
  if (ev.cognition?.source === 'fallback') return { reward: w.fallback, tag: 'fallback', category: 'system' };

  if (ev.effects?.hazard) {
    // 站在险地上时：主动 move/sprint 离开到另一格属于“逃离险地”给正分；继续留原地吃/挖/躺才扣分
    if (isLocomotionAction(ev.action) && (after.x !== before.x || after.y !== before.y)) {
      return { reward: w.leave_hazard, tag: 'leave_hazard', category: 'hazard' };
    }
    return { reward: w.hazard_hurt, tag: 'hazard_hurt', category: 'hazard' };
  }

  if (actionType === 'defend') {
    if (ev.effects?.defense) return { reward: w.defend_repel, tag: 'defend_repel', category: 'defense' };
    return { reward: 0, tag: 'neutral', category: 'defense' };
  }

  if (actionType === 'explore') {
    const deltaFood = after.food - before.food;
    if (deltaFood > 0) {
      return {
        reward: Number((w.explore_gain_per_food * deltaFood).toFixed(2)),
        tag: 'explore_gain',
        category: 'forage_carry',
      };
    }
    if ((ev.observation?.foodRemaining ?? 0) > 0) {
      return { reward: w.explore_sniff_food, tag: 'explore_sniff_food', category: 'sniff_food' };
    }
    return { reward: w.empty_explore, tag: 'empty_explore', category: 'empty_explore' };
  }

  if (actionType === 'eat') {
    const meal = ev.effects?.meal;
    const mealSource: 'wild' | 'visitor' | 'carried' = meal?.source ?? 'carried';
    const category: StepScoreCategory = mealSource === 'wild'
      ? 'forage_wild'
      : mealSource === 'visitor'
        ? 'forage_visitor'
        : 'forage_carry';
    const reducedHunger = after.hunger < before.hunger || (meal?.hungerRelief ?? 0) > 0;
    if (before.hunger < 25 || !reducedHunger) {
      return { reward: w.eat_early, tag: 'eat_early', category, mealSource };
    }
    if (before.hunger >= 45) {
      if (mealSource === 'wild') return { reward: w.eat_wild_relief, tag: 'eat_wild_relief', category, mealSource };
      if (mealSource === 'visitor') return { reward: w.eat_visitor_relief, tag: 'eat_visitor_relief', category, mealSource };
      return { reward: w.eat_relief, tag: 'eat_relief', category, mealSource };
    }
    if (mealSource === 'wild') return { reward: w.eat_wild_mild, tag: 'eat_wild_mild', category, mealSource };
    if (mealSource === 'visitor') return { reward: w.eat_visitor_mild, tag: 'eat_visitor_mild', category, mealSource };
    return { reward: w.eat_mild, tag: 'eat_mild', category, mealSource };
  }

  if (actionType === 'rest') {
    if (before.energy <= 35 && after.energy > before.energy) return { reward: w.rest_critical, tag: 'rest_critical', category: 'rest' };
    if (before.energy <= 55 && after.energy > before.energy) return { reward: w.rest_recover, tag: 'rest_recover', category: 'rest' };
    if (before.energy <= 64 && after.energy > before.energy) return { reward: w.rest_topoff, tag: 'rest_topoff', category: 'rest' };
    if (before.energy >= 75) return { reward: w.wasted_rest, tag: 'wasted_rest', category: 'rest' };
    return { reward: w.rest_mild, tag: 'rest_mild', category: 'rest' };
  }

  if (actionType === 'move' || actionType === 'sprint') {
    if (actionType === 'sprint' && ev.effects?.predatorMiss) {
      return { reward: w.sprint_escape, tag: 'sprint_escape', category: 'move' };
    }
    const fromKey = `${before.x},${before.y}`;
    const destKey = `${after.x},${after.y}`;
    const isNewTile = !visitedBefore.has(destKey);
    const leftEmpty = recentEmptyTiles.has(fromKey);
    const reversals = ev.learning?.offered?.immediateReversals ?? 0;
    if (reversals >= 2) return { reward: w.oscillation, tag: 'oscillation', category: 'move' };
    const goalAfter = ev.learning?.goalAfter;
    const towardGoal = Boolean(
      goalAfter && (Math.abs(goalAfter.x - after.x) + Math.abs(goalAfter.y - after.y))
        < (Math.abs(goalAfter.x - before.x) + Math.abs(goalAfter.y - before.y)),
    );
    if (isNewTile) {
      return {
        reward: leftEmpty ? w.leave_empty_new : w.move_new,
        tag: leftEmpty ? 'leave_empty_new' : 'move_new',
        category: 'move',
      };
    }
    if (towardGoal) {
      return {
        reward: leftEmpty ? w.move_goal_leave_empty : w.move_goal,
        tag: 'move_goal',
        category: 'move',
      };
    }
    if (leftEmpty) return { reward: w.leave_empty, tag: 'leave_empty', category: 'move' };
    return { reward: w.aimless_move, tag: 'aimless_move', category: 'move' };
  }

  return { reward: 0.0, tag: 'neutral', category: 'system' };
}
