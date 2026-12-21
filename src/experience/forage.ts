import { choices, perceive, visibleVisitorOffers, type World } from '../world/world.ts';
import type { LifeSettings } from '../config/settings.ts';

export type PlaceDamage = { tick: number; extraHunger: number; energyLoss: number; healthLoss?: number };

export type VisibleFoodSpot = {
  x: number;
  y: number;
  name: string;
  food: number;
  distance: number;
  source: 'wild' | 'visitor';
};

// 合并视野内野生食物点与访客留果（同格去重叠加，按曼哈顿距离和坐标确定性排序），
// 供觅食候选与导航选点共用，消除两处重复实现。
export function collectVisibleFoodSpots(world: World, life: LifeSettings): VisibleFoodSpot[] {
  const { agent } = world;
  const distance = (x: number, y: number) => Math.abs(agent.x - x) + Math.abs(agent.y - y);
  const byPos = new Map<string, Omit<VisibleFoodSpot, 'distance'>>();
  for (const place of perceive(world, life).nearby) {
    if (place.food > 0) {
      byPos.set(`${place.x},${place.y}`, { x: place.x, y: place.y, name: place.name, food: place.food, source: 'wild' });
    }
  }
  for (const offer of visibleVisitorOffers(world, life)) {
    const pos = `${offer.x},${offer.y}`;
    const existing = byPos.get(pos);
    byPos.set(pos, existing
      ? { x: offer.x, y: offer.y, name: `${existing.name}·访客留果`, food: existing.food + offer.food, source: 'visitor' }
      : { x: offer.x, y: offer.y, name: '访客留下的果子', food: offer.food, source: 'visitor' });
  }
  return [...byPos.values()]
    .map(spot => ({ ...spot, distance: distance(spot.x, spot.y) }))
    .sort((a, b) => a.distance - b.distance || `${a.x},${a.y}`.localeCompare(`${b.x},${b.y}`));
}

// 一步移动。toward 表示这一步会缩短与目标的距离；绕路时可以为 false。
// observedDamage 只描述该格子上亲历过的危害，缺省表示尚未观察到。
export type ForageStep = { choice: string; toward: boolean; observedDamage?: PlaceDamage };

export type ForageOption = {
  place: string;
  goal: string;
  food: number;
  source?: 'wild' | 'visitor';
  visitorEvidence?: string;
  observedDamage?: PlaceDamage;
  firstActions: ForageStep[];
};

// 觅食候选：可见食物点、通往它的**所有**合法移动（含绕路），以及这些格子的已观察危害。
export function forageOptions(world: World, life: LifeSettings, readDamage: () => ReadonlyMap<string, PlaceDamage>, maxTargets = 8, visitorEvidence?: string): ForageOption[] {
  const { agent } = world;
  if (agent.hunger < life.hungryAt || agent.food > 0 || agent.energy <= life.tiredAt) return [];
  const targets = collectVisibleFoodSpots(world, life).slice(0, maxTargets);
  if (!targets.length) return [];

  const damage = readDamage();
  const moves = choices(world, life).flatMap(({ id, action }) => action.type === 'move'
    ? [{ choice: id, x: agent.x + action.dx, y: agent.y + action.dy }]
    : []);
  return targets.map(place => {
    const goal = `${place.x},${place.y}`;
    const remaining = place.distance;
    const observedDamage = damage.get(goal);
    const firstActions: ForageStep[] = remaining === 0
      ? [{ choice: life.maxCarryFood === 0 ? 'eat' : 'explore', toward: true }]
      : moves.map(move => {
        const stepDamage = damage.get(`${move.x},${move.y}`);
        return {
          choice: move.choice,
          toward: Math.abs(move.x - place.x) + Math.abs(move.y - place.y) < remaining,
          ...(stepDamage ? { observedDamage: stepDamage } : {}),
        };
      });
    return {
      place: place.name,
      goal,
      food: place.food,
      ...(place.source === 'visitor' ? { source: 'visitor' as const, ...(visitorEvidence ? { visitorEvidence } : {}) } : {}),
      ...(observedDamage ? { observedDamage } : {}),
      firstActions,
    };
  });
}