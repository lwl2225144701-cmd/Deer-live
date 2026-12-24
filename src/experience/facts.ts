import { lynxSenses } from '../world/predators.ts';
import { isFrontierFaunaThreat, resolvePlaceAt } from '../world/frontier.ts';
import { choices, type Action, type Event, type World } from '../world/world.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';
import type { ExperienceHint } from './types.ts';
import { describePattern, type ExperienceStore } from './store.ts';
import type { ExperienceInput, Situation } from './types.ts';
import type { PulseInjury } from '../storage/store.ts';

// An external occurrence, never an action offered to the deer.
const ATTACK = '遭遇扑咬';

export function pulseFactInput(world: World, injury: PulseInjury, life: LifeSettings): ExperienceInput {
  return {
    tick: injury.tick,
    action: ATTACK,
    situation: situationFromWorld(world, life),
    effect: {
      hungerDelta: 0, foodDelta: 0,
      energyDelta: -injury.energyLoss, healthDelta: -injury.healthLoss,
      conditionAfter: injury.fatal ? 'cannot_move' : 'can_move',
      strike: 'hit', outcome: injury.outcome,
    },
  };
}

// 正式循环与经验系统之间的转换层：
// 世界事件 → 经验事实（只含观察到的变化），世界状态 → 检索情境。

function directionNameOf(dx: number, dy: number): string {
  return dx > 0 ? 'east' : dx < 0 ? 'west' : dy > 0 ? 'south' : 'north';
}

export function actionIdOf(action: Action): string {
  if (action.type === 'move' || action.type === 'sprint') {
    return `${action.type}:${directionNameOf(action.dx, action.dy)}`;
  }
  return action.type;
}

// 候选动作的动作 ID：与经验事实中的 action 命名一致（移动与疾奔带方向），
// 否则按动作过滤的检索会永远为空。
export function candidateActionIds(world: World, life: LifeSettings): string[] {
  return choices(world, life).map(c => (c.action.type === 'move' || c.action.type === 'sprint') ? actionIdOf(c.action) : c.id);
}

export function placeAt(world: World, x: number, y: number): string {
  return resolvePlaceAt(world, x, y)?.name || '草地';
}

function encounter(world: World, life: LifeSettings): Pick<Situation,'lynxWarning'> {
  const cue = lynxSenses(world,life);
  if (cue) {
    return {lynxWarning: cue.poised ? 'windup' : (cue.close || cue.scentIntensity === 'strong') ? 'nearby' : cue.seen ? 'sighting' : 'rustle'};
  }
  const frontier = isFrontierFaunaThreat(world, life);
  if (frontier.urgent) return { lynxWarning: 'nearby' };
  if (frontier.early) return { lynxWarning: 'rustle' };
  return {};
}

function envSituationOf(world: World): Pick<Situation, 'daylight' | 'weather' | 'season' | 'cottageLampOn'> {
  const env = world.environment;
  if (!env) return {};
  return { daylight: env.daylight, weather: env.weather, season: env.season, cottageLampOn: env.cottageLampOn };
}

export function situationFromWorld(world: World, life = DEFAULT_SETTINGS.life): Situation {
  return {
    hunger: world.agent.hunger,
    energy: world.agent.energy,
    condition: world.dead ? 'cannot_move' : 'can_move',
    place: placeAt(world, world.agent.x, world.agent.y),
    inventory: life.maxCarryFood > 0 && world.agent.food > 0 ? [{ id: 'food', name: '随身食物', count: world.agent.food }] : [],
    ...envSituationOf(world), ...encounter(world,life),
  };
}

export function eventFactInput(world: World, event: Event, life = DEFAULT_SETTINGS.life): ExperienceInput {
  const before = event.experience!.before;
  const after = event.experience!.after;
  const keepsakeItem = event.effects?.keepsake?.name;
  const curiosityDelta = after.curiosity - before.curiosity;
  return {
    tick: event.tick,
    action: actionIdOf(event.action),
    situation: {
      hunger: before.hunger,
      energy: before.energy,
      condition: 'can_move',
      place: placeAt(world, before.x, before.y),
      inventory: before.food > 0 ? [{ id: 'food', name: '随身食物', count: before.food }] : [],
      ...envSituationOf(world), ...encounter(world,life),
    },
    effect: {
      hungerDelta: after.hunger - before.hunger,
      energyDelta: after.energy - before.energy,
      foodDelta: after.food - before.food,
      ...(curiosityDelta < 0 ? { curiosityDelta } : {}),
      ...(event.effects?.meal ? {meal:event.effects.meal.source} : {}),
      ...(event.action.type === 'explore' && event.observation ? {foundFood:event.observation.foodRemaining > 0} : {}),
      healthDelta: (after.health ?? 100) - (before.health ?? 100),
      conditionAfter: after.health === 0 ? 'cannot_move' : 'can_move',
      outcome: event.outcome,
      ...(event.effects?.predator || event.effects?.frontierFauna ? {strike:'hit' as const}
        : event.effects?.predatorMiss ? {strike:'miss' as const} : {}),
      ...(keepsakeItem ? { item: keepsakeItem } : {}),
    },
  };
}

// 按候选动作分别取回经验线索：动作过滤返回与“如果做这个动作”直接相关的模式，
// 再按相关度合并截断。检索只返回事实聚合，不返回模型假设。
export function retrieveHints(
  experience: ExperienceStore,
  world: World,
  actionIds: string[],
  options: { maxPatterns: number; maxPerAction: number; minObservations: number },
  life = DEFAULT_SETTINGS.life,
): ExperienceHint[] {
  if (options.maxPatterns < 1) return [];
  const situation = situationFromWorld(world,life);
  const collected: { hint: ExperienceHint; score: number; lastTick: number }[] = [];
  const seen = new Set<string>();
  const queries = situation.lynxWarning ? [...actionIds, ATTACK] : actionIds;
  for (const action of queries) {
    for (const match of experience.retrieve(situation, { action, limit: options.maxPerAction, minObservations: options.minObservations })) {
      const key = `${match.pattern.action}\u0000${match.pattern.situationKey}`;
      if (seen.has(key)) continue;
      seen.add(key);
      collected.push({ hint: { action: match.pattern.action, text: describePattern(match.pattern) }, score: match.score, lastTick: match.pattern.lastTick });
    }
  }
  return collected
    .sort((a, b) => b.score - a.score || b.lastTick - a.lastTick)
    .slice(0, options.maxPatterns)
    .map(entry => entry.hint);
}
