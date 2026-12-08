import type { Event } from '../world/world.ts';

// 访客遭遇事实从事件文本中精确提取，与地形危害（observedHazardDamage）严格分离：
// 访客惊动属于“与该访客相处的经历”，不会把所在草地标记为永久危险地形。

export type VisitorEncounterKind = 'food' | 'startle' | 'quiet';

export type VisitorEncounterItem = {
  tick: number;
  kind: VisitorEncounterKind;
  position: string | null;
  energyLoss: number;
  summary: string;
};

export type VisitorEncounterSummary = {
  encounters: number;
  foodReceived: number;
  startledCount: number;
  totalEnergyLoss: number;
  quietCount: number;
  lastTick: number | null;
  recent: VisitorEncounterItem[];
  evidenceText: string;
};

export const NO_VISITOR_EVIDENCE = '尚无与该访客相处的过往记录';

export function observedVisitorStartle(outcome: string): { energyLoss: number } | null {
  const match = outcome.match(/（受访客惊动消耗身体：精力-(\d+)）/);
  return match ? { energyLoss: Number(match[1]) } : null;
}

export function collectedVisitorFood(outcome: string): boolean {
  return outcome.includes('采集到访客留下的食物');
}

export function quietNearVisitor(outcome: string): boolean {
  return outcome.includes('（访客在近旁安静停留，未受伤害）');
}

export function parseVisitorEncounter(event: Pick<Event, 'tick' | 'outcome' | 'experience'>): VisitorEncounterItem | null {
  const outcome = typeof event.outcome === 'string' ? event.outcome : '';
  const after = event.experience?.after;
  const position = after ? `${after.x},${after.y}` : null;
  const startle = observedVisitorStartle(outcome);
  if (startle) {
    return {
      tick: event.tick,
      kind: 'startle',
      position,
      energyLoss: startle.energyLoss,
      summary: `tick ${event.tick} 受访客惊动（精力-${startle.energyLoss}）`,
    };
  }
  if (collectedVisitorFood(outcome)) {
    return {
      tick: event.tick,
      kind: 'food',
      position,
      energyLoss: 0,
      summary: `tick ${event.tick} 采到访客留下的食物（无伤害）`,
    };
  }
  if (quietNearVisitor(outcome)) {
    return {
      tick: event.tick,
      kind: 'quiet',
      position,
      energyLoss: 0,
      summary: `tick ${event.tick} 靠近访客停留（无伤害）`,
    };
  }
  return null;
}

export function summarizeVisitorEncounters(
  events: Pick<Event, 'tick' | 'outcome' | 'experience'>[],
  options: { maxTick?: number; maskThroughTick?: number; recentLimit?: number } = {},
): VisitorEncounterSummary {
  const maskThrough = options.maskThroughTick ?? 0;
  const maxTick = options.maxTick ?? Number.POSITIVE_INFINITY;
  const recentLimit = options.recentLimit ?? 3;
  const items: VisitorEncounterItem[] = [];
  for (const event of [...events].sort((a, b) => a.tick - b.tick)) {
    if (event.tick <= maskThrough || event.tick > maxTick) continue;
    const parsed = parseVisitorEncounter(event);
    if (parsed) items.push(parsed);
  }
  if (!items.length) {
    return {
      encounters: 0,
      foodReceived: 0,
      startledCount: 0,
      totalEnergyLoss: 0,
      quietCount: 0,
      lastTick: null,
      recent: [],
      evidenceText: NO_VISITOR_EVIDENCE,
    };
  }
  let foodReceived = 0;
  let startledCount = 0;
  let totalEnergyLoss = 0;
  let quietCount = 0;
  for (const item of items) {
    if (item.kind === 'food') foodReceived++;
    else if (item.kind === 'startle') {
      startledCount++;
      totalEnergyLoss += item.energyLoss;
    } else if (item.kind === 'quiet') quietCount++;
  }
  const recent = items.slice(-Math.max(1, recentLimit));
  const stats = `与该访客累计遭遇 ${items.length} 次：获得访客留下的食物 ${foodReceived} 次，靠近未受伤 ${quietCount} 次，受访客惊动 ${startledCount} 次${totalEnergyLoss > 0 ? `（累计精力-${totalEnergyLoss}）` : ''}`;
  const recentText = recent.map(item => item.summary).join('；');
  return {
    encounters: items.length,
    foodReceived,
    startledCount,
    totalEnergyLoss,
    quietCount,
    lastTick: items.at(-1)!.tick,
    recent,
    evidenceText: `${stats}。最近记录：${recentText}`,
  };
}
