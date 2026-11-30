import { choices, perceive, type World } from '../world/world.ts';
import type { LifeSettings } from '../config/settings.ts';

export type PlaceDamage = { tick: number; extraHunger: number; energyLoss: number };

export type ForageOption = {
  place: string;
  goal: string;
  food: number;
  observedDamage?: PlaceDamage;
  firstActions: { choice: string; observedDamage?: PlaceDamage }[];
};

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
    const firstActions = remaining === 0 ? [{ choice: 'explore' }] : moves
      .filter(move => Math.abs(move.x - place.x) + Math.abs(move.y - place.y) < remaining)
      .map(move => {
        const stepDamage = damage.get(`${move.x},${move.y}`);
        return { choice: move.choice, ...(stepDamage ? { observedDamage: stepDamage } : {}) };
      });
    return { place: place.name, goal, food: place.food, ...(observedDamage ? { observedDamage } : {}), firstActions };
  });
}
