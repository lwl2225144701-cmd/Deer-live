import type { Event } from '../world/world.ts';
import type { ExperienceFact } from '../experience/types.ts';
import type { PlaceDamage } from '../experience/forage.ts';

// 优先读取事件上的结构化 effects.hazard；旧存档缺少该字段时回退解析结果文本。
// 世界只在地点危害实际改变身体时写入该记录，不能用净变化或地点名猜测危害。
export function observedHazardDamage(outcome: string) {
  const damage = outcome.match(/的危险在消耗身体：饥饿\+(\d+)，精力-(\d+)(?:，健康-(\d+))?）$/);
  return damage ? { extraHunger: Number(damage[1]), energyLoss: Number(damage[2]), ...(damage[3] ? { healthLoss: Number(damage[3]) } : {}) } : null;
}

export function eventHazardDamage(event: Pick<Event, 'outcome' | 'effects'>) {
  const structured = event.effects?.hazard;
  if (structured) return { extraHunger: structured.extraHunger, energyLoss: structured.energyLoss, ...(structured.healthLoss ? { healthLoss: structured.healthLoss } : {}) };
  return typeof event.outcome === 'string' ? observedHazardDamage(event.outcome) : null;
}

// 危害坐标单一事实源：优先取结构化 effects.hazard.{x,y}，旧存档回退到行动前坐标。
export function hazardPositionOf(event: Pick<Event, 'effects' | 'experience'>): { x: number; y: number } | null {
  const h = event.effects?.hazard;
  if (h && typeof h.x === 'number' && typeof h.y === 'number') {
    return { x: h.x, y: h.y };
  }
  const before = event.experience?.before;
  return before ? { x: before.x, y: before.y } : null;
}

export function hasObservedHazardDamage(outcome: string): boolean {
  return observedHazardDamage(outcome) !== null;
}

// 踏入危害格时 situation.place 是出发格，但 outcome 明确写明了触发危害的地点名；两处统一对齐。
export function factMatchesPlace(fact: Pick<ExperienceFact, 'situation' | 'effect'>, place: string): boolean {
  if (fact.situation.place === place) return true;
  return Boolean(place && hasObservedHazardDamage(fact.effect.outcome) && fact.effect.outcome.includes(`（${place}的危险在消耗身体`));
}

// 统一危害摘要文案：供通用决策、目标候选、记忆、导航选点共用，确保健康/精力/饥饿损失无遗漏。
export function formatHazardSummary(damage: Pick<PlaceDamage, 'extraHunger' | 'energyLoss' | 'healthLoss'>): string {
  const parts: string[] = [];
  if (damage.healthLoss && damage.healthLoss > 0) parts.push(`健康-${damage.healthLoss}`);
  if (damage.energyLoss > 0) parts.push(`精力-${damage.energyLoss}`);
  if (damage.extraHunger > 0) parts.push(`饥饿+${damage.extraHunger}`);
  return parts.length ? parts.join('、') : '环境损耗';
}
