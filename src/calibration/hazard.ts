// 世界只在地点危害实际改变身体时追加这段说明。行动的净变化还包含进食、
// 休息和自然变饿，不能用净变化判断危害，也不能用地点名里的“危险”判断。
export function observedHazardDamage(outcome: string) {
  const damage = outcome.match(/的危险在消耗身体：饥饿\+(\d+)，精力-(\d+)）$/);
  return damage ? { extraHunger: Number(damage[1]), energyLoss: Number(damage[2]) } : null;
}

export function hasObservedHazardDamage(outcome: string): boolean {
  return observedHazardDamage(outcome) !== null;
}
