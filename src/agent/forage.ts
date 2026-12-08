// @deprecated 历史两步觅食提示词：正式循环已迁至 navigation.ts，此处仅保留给早期 train/runs 归档复现脚本。
import { choices, type World } from '../world/world.ts';
import type { LifeSettings } from '../config/settings.ts';
import type { ForageOption } from '../experience/forage.ts';
import type { SelfDesire } from '../motivation/types.ts';
import type { DecisionPrompt } from './navigation.ts';

export type { DecisionPrompt };

const factsGuide = 'extraHunger 或 energyLoss 大于零表示过去观察到了危害。observedDamage 为 null 表示没有观察到危害，未来情况仍可能变化。';

function prompt(task: string, context: Record<string, unknown>, field: string, values: string[]): DecisionPrompt {
  const format = { type: 'object', additionalProperties: false,
    properties: { [field]: { type: 'string', enum: values } }, required: [field] };
  return { messages: [{ role: 'user', content: JSON.stringify({ task, ...context, responseSchema: format }) }], format };
}

export function forageDestinationPrompt(world: World, menu: { id: string; route: ForageOption }[]): DecisionPrompt {
  const { hunger, energy, food, health } = world.agent;
  return prompt('小鹿饿了，身上没有食物。比较各食物点的过往记录，选择一个较安全的目的地。' + factsGuide +
    '如果暂时不想前往任何候选地点，选 none。只在 target 填地点编号或 none。', {
    body: { hunger, energy, food, health },
    candidates: menu.map(({ id, route }) => ({ id, place: route.place, position: route.goal, food: route.food, observedDamage: route.observedDamage ?? null })),
  }, 'target', [...menu.map(({ id }) => id), 'none']);
}

export function forageActionPrompt(world: World, life: LifeSettings, target: ForageOption, beliefs: string[], desires: SelfDesire[]): DecisionPrompt {
  const available = choices(world, life);
  return prompt('你已经选定了 target 里的食物点。target.firstActions 列出所有合法移动：toward=false 表示这一步会暂时远离目标（绕路），用来避开已知危害；observedDamage 是该格观察到的额外饥饿与精力损失，没有记录表示尚未观察到危害。' +
    '如果继续觅食，从 target.firstActions 选一步——可以为避开危害先绕路。身体状态变化或另有需要时可以选择其它合法动作。只在 choice 填要执行的动作。', {
    body: world.agent,
    target,
    legalActions: available.map(({ id, label }) => ({ id, label })),
    ...(beliefs.length ? { selfBeliefs: beliefs } : {}),
    ...(desires.length ? { selfDesires: desires } : {}),
  }, 'choice', available.map(({ id }) => id));
}
