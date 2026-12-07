import { choices, perceive, type World } from '../world/world.ts';
import type { LifeSettings } from '../config/settings.ts';

export type PlaceDamage = { tick: number; extraHunger: number; energyLoss: number };

// 一步移动。toward 表示这一步会缩短与目标的距离；绕路时可以为 false。
// observedDamage 只描述该格子上亲历过的危害，缺省表示尚未观察到。
export type ForageStep = { choice: string; toward: boolean; observedDamage?: PlaceDamage };

export type ForageOption = {
  place: string;
  goal: string;
  food: number;
  observedDamage?: PlaceDamage;
  firstActions: ForageStep[];
};

// 觅食候选：可见食物点、通往它的**所有**合法移动（含绕路），以及这些格子的已观察危害。
// 之前只列靠近目标的移动，把绕路留在通用合法动作里、不带危害标注，
// 结果模型只会沿直线走，遇到危害也照踏（train 第 09 轮 0/4 的直接原因）。
export function forageOptions(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, maxTargets = 8): ForageOption[] {
  const { agent } = world;
  if (agent.hunger < life.hungryAt || agent.food > 0 || agent.energy <= life.tiredAt) return [];
  const distance = (x: number, y: number) => Math.abs(agent.x - x) + Math.abs(agent.y - y);
  const targets = perceive(world, life).nearby
    .filter(place => place.food > 0)
    .sort((a, b) => distance(a.x, a.y) - distance(b.x, b.y))
    .slice(0, maxTargets);
  if (!targets.length) return [];

  const damage = readDamage();
  const moves = choices(world, life).flatMap(({ id, action }) => action.type === 'move'
    ? [{ choice: id, x: agent.x + action.dx, y: agent.y + action.dy }]
    : []);
  return targets.map(place => {
    const goal = `${place.x},${place.y}`;
    const remaining = distance(place.x, place.y);
    const observedDamage = damage.get(goal);
    const firstActions: ForageStep[] = remaining === 0
      ? [{ choice: 'explore', toward: true }]
      : moves.map(move => {
        const stepDamage = damage.get(`${move.x},${move.y}`);
        return {
          choice: move.choice,
          toward: Math.abs(move.x - place.x) + Math.abs(move.y - place.y) < remaining,
          ...(stepDamage ? { observedDamage: stepDamage } : {}),
        };
      });
    return { place: place.name, goal, food: place.food, ...(observedDamage ? { observedDamage } : {}), firstActions };
  });
}