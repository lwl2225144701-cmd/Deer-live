import type { Event } from '../world/world.ts';

// 访客遭遇事实从事件文本中精确提取，与地形危害（observedHazardDamage）严格分离：
// 访客惊动属于“与该访客相处的经历”，不会把所在草地标记为永久危险地形。

export type VisitorEncounterKind = 'food' | 'care' | 'startle' | 'quiet';
export type VisitorRelationshipStage = 'stranger' | 'cautious' | 'familiar' | 'wary';
export const VISITOR_FAMILIAR_SAFE_COUNT = 3;
export const VISITOR_REPAIR_SAFE_COUNT = 2;

export type VisitorEncounterItem = {
  tick: number;
  kind: VisitorEncounterKind;
  position: string | null;
  energyLoss: number;
  energyGain?: number;
  careType?: 'feed' | 'guide';
  summary: string;
};

export type VisitorEncounterSummary = {
  encounters: number;
  foodReceived: number;
  careReceived: number;
  startledCount: number;
  totalEnergyLoss: number;
  quietCount: number;
  safeSinceLastStartle: number;
  stage: VisitorRelationshipStage;
  lastTick: number | null;
  recent: VisitorEncounterItem[];
  evidenceText: string;
};

export const NO_VISITOR_EVIDENCE = '尚无与该访客相处的过往记录';

export function observedVisitorStartle(outcome: string): { energyLoss: number } | null {
  const match = outcome.match(/（(?:[^（）]*，)?受访客惊动消耗身体：精力-(\d+)）/);
  return match ? { energyLoss: Number(match[1]) } : null;
}

export function observedVisitorCare(outcome: string): { type: 'feed' | 'guide'; energyGain: number } | null {
  const feed = outcome.match(/（受伤时获访客照料(?:：精力\+(\d+))?）/);
  if (feed) return { type: 'feed', energyGain: feed[1] ? Number(feed[1]) : 0 };
  const guide = outcome.match(/（受伤后顺着访客轻唤离开危险处(?:：精力\+(\d+))?，未受伤害）/);
  if (guide) return { type: 'guide', energyGain: guide[1] ? Number(guide[1]) : 0 };
  return null;
}

export function collectedVisitorFood(outcome: string): boolean {
  return outcome.includes('采集到访客留下的食物');
}

export function quietNearVisitor(outcome: string): boolean {
  return outcome.includes('（访客在近旁安静停留，未受伤害）');
}

export function isVisitorUnfamiliar(summary: VisitorEncounterSummary | undefined): boolean {
  return !summary || summary.stage !== 'familiar';
}

export function parseVisitorEncounter(event: Pick<Event, 'tick' | 'outcome' | 'experience' | 'effects'>): VisitorEncounterItem | null {
  const after = event.experience?.after;
  const position = after ? `${after.x},${after.y}` : null;
  const structured = event.effects?.visitor;
  if (structured) {
    if (structured.kind === 'startle') {
      const loss = Math.max(0, -structured.energyDelta);
      return {
        tick: event.tick,
        kind: 'startle',
        position,
        energyLoss: loss,
        summary: `tick ${event.tick} 受访客惊动（精力-${loss}）`,
      };
    }
    if (structured.kind === 'care-feed' || structured.kind === 'care-guide') {
      const gain = Math.max(0, structured.energyDelta);
      const gainText = gain > 0 ? `精力+${gain}，` : '';
      const careType = structured.kind === 'care-feed' ? 'feed' : 'guide';
      return {
        tick: event.tick,
        kind: 'care',
        position,
        energyLoss: 0,
        energyGain: gain,
        careType,
        summary: careType === 'feed'
          ? `tick ${event.tick} 受伤时获访客留粮照料（${gainText}无伤害）`
          : `tick ${event.tick} 受伤时顺着访客轻唤离开危险处（${gainText}无伤害）`,
      };
    }
    if (structured.kind === 'food') {
      return {
        tick: event.tick,
        kind: 'food',
        position,
        energyLoss: 0,
        summary: `tick ${event.tick} 采到访客留下的食物（无伤害）`,
      };
    }
    if (structured.kind === 'quiet') {
      return {
        tick: event.tick,
        kind: 'quiet',
        position,
        energyLoss: 0,
        summary: `tick ${event.tick} 靠近访客停留（无伤害）`,
      };
    }
  }
  const outcome = typeof event.outcome === 'string' ? event.outcome : '';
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
  const care = observedVisitorCare(outcome);
  if (care) {
    const gainText = care.energyGain > 0 ? `精力+${care.energyGain}，` : '';
    return {
      tick: event.tick,
      kind: 'care',
      position,
      energyLoss: 0,
      energyGain: care.energyGain,
      careType: care.type,
      summary: care.type === 'feed'
        ? `tick ${event.tick} 受伤时获访客留粮照料（${gainText}无伤害）`
        : `tick ${event.tick} 受伤时顺着访客轻唤离开危险处（${gainText}无伤害）`,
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
  events: Pick<Event, 'tick' | 'outcome' | 'experience' | 'effects'>[],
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
      careReceived: 0,
      startledCount: 0,
      totalEnergyLoss: 0,
      quietCount: 0,
      safeSinceLastStartle: 0,
      stage: 'stranger',
      lastTick: null,
      recent: [],
      evidenceText: NO_VISITOR_EVIDENCE,
    };
  }
  let foodReceived = 0;
  let careReceived = 0;
  let startledCount = 0;
  let totalEnergyLoss = 0;
  let quietCount = 0;
  let safeSinceLastStartle = 0;
  let safeWeight = 0;
  for (const item of items) {
    if (item.kind === 'food') {
      foodReceived++;
      safeSinceLastStartle += 1;
      safeWeight += 1;
    } else if (item.kind === 'care') {
      careReceived++;
      if (item.careType === 'feed') foodReceived++;
      safeSinceLastStartle += 2;
      safeWeight += 2;
    } else if (item.kind === 'startle') {
      startledCount++;
      totalEnergyLoss += item.energyLoss;
      safeSinceLastStartle = 0;
    } else if (item.kind === 'quiet') {
      quietCount++;
      safeSinceLastStartle += 1;
      safeWeight += 1;
    }
  }
  const stage: VisitorRelationshipStage = startledCount > 0 && safeSinceLastStartle < VISITOR_REPAIR_SAFE_COUNT
    ? 'wary'
    : safeWeight >= VISITOR_FAMILIAR_SAFE_COUNT
      ? 'familiar'
      : 'cautious';
  const recent = items.slice(-Math.max(1, recentLimit));
  const careClause = careReceived > 0 ? `（其中受伤时获照料/引离 ${careReceived} 次）` : '';
  const stats = `与该访客累计遭遇 ${items.length} 次：获得访客留下的食物 ${foodReceived} 次${careClause}，靠近未受伤 ${quietCount} 次，受访客惊动 ${startledCount} 次${totalEnergyLoss > 0 ? `（累计精力-${totalEnergyLoss}）` : ''}`;
  const recentText = recent.map(item => item.summary).join('；');
  return {
    encounters: items.length,
    foodReceived,
    careReceived,
    startledCount,
    totalEnergyLoss,
    quietCount,
    safeSinceLastStartle,
    stage,
    lastTick: items.at(-1)!.tick,
    recent,
    evidenceText: `${stats}。最近记录：${recentText}`,
  };
}
