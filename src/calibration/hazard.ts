import type { Event } from '../world/world.ts';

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

export function hasObservedHazardDamage(outcome: string): boolean {
  return observedHazardDamage(outcome) !== null;
}
