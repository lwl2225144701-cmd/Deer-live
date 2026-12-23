// 经验涌现的领地与安全区记忆（纯客观统计，绝不读取 world.places[].sanctuary 提前剧透）：
// 小鹿只能通过自己亲身经历的“安稳休息 / 安全进食 / 遇猫遇袭”次数，逐步认出哪些地方是可信赖的栖息安全区，
// 哪些片区是山猫频繁出没的危险猎场；若原自认安全点日后真遭山猫闯入，会自动降级修正。

import type { Event, World } from '../world/world.ts';
import type { PlaceDamage } from './forage.ts';

export type TerritoryStatus = 'verified_safe' | 'predator_hotspot' | 'neutral';

export type TerritoryPulseEvent = {
  tick: number;
  x: number;
  y: number;
};

export type TerritoryRecord = {
  x: number;
  y: number;
  place: string;
  visits: number;
  safeRests: number;
  safeMeals: number;
  predatorEncounters: number;
  predatorBites: number;
  lastSafeTick: number;
  lastPredatorTick: number;
  status: TerritoryStatus;
};

export type TerritoryAnchorView = {
  x: number;
  y: number;
  place: string;
  distance: number;
  direction: string;
  nextAction?: 'west' | 'east' | 'north' | 'south' | 'rest';
  safeRests: number;
  safeMeals: number;
  predatorEncounters: number;
  predatorBites: number;
  status: TerritoryStatus;
  summary: string;
};

export type TerritorySummary = {
  verifiedSafe: TerritoryAnchorView[];
  predatorHotspots: TerritoryAnchorView[];
  inVerifiedSafe: boolean;
  nearPredatorHotspot: boolean;
  allRecords: TerritoryRecord[];
};

const PREDATOR_BITE_RADIUS = 2;
const PREDATOR_MISS_RADIUS = 1;
const SAFE_ANCHOR_RADIUS = 1;
const HOTSPOT_PROXIMITY_RADIUS = 2;

const manhattan = (ax: number, ay: number, bx: number, by: number) => Math.abs(ax - bx) + Math.abs(ay - by);

function bearingFrom(ax: number, ay: number, bx: number, by: number): string {
  const ns = by < ay ? '北' : by > ay ? '南' : '';
  const ew = bx < ax ? '西' : bx > ax ? '东' : '';
  return (ns + ew) || '脚下';
}

function stepToward(ax: number, ay: number, bx: number, by: number): 'west' | 'east' | 'north' | 'south' | 'rest' {
  const dx = bx - ax;
  const dy = by - ay;
  if (dx === 0 && dy === 0) return 'rest';
  if (Math.abs(dx) >= Math.abs(dy)) return dx < 0 ? 'west' : 'east';
  return dy < 0 ? 'north' : 'south';
}

function posKey(x: number, y: number): string {
  return `${x},${y}`;
}

export function summarizeTerritory(
  world: Pick<World, 'agent' | 'places' | 'visits' | 'restSpots'>,
  events: ReadonlyArray<Event>,
  pulses: ReadonlyArray<TerritoryPulseEvent> = [],
  damage: ReadonlyMap<string, PlaceDamage> = new Map(),
): TerritorySummary {
  const placeNameByKey = new Map<string, string>();
  for (const p of world.places) placeNameByKey.set(posKey(p.x, p.y), p.name);

  // 1) 从真实亲历事件收集：每格的安稳休息、安全进食，以及遭遇山猫/被扑咬坐标列表
  type CellStats = {
    x: number;
    y: number;
    safeRests: number;
    safeMeals: number;
    lastSafeTick: number;
  };
  const cellStats = new Map<string, CellStats>();
  const ensureCell = (x: number, y: number): CellStats => {
    const k = posKey(x, y);
    let st = cellStats.get(k);
    if (!st) {
      st = { x, y, safeRests: 0, safeMeals: 0, lastSafeTick: -1 };
      cellStats.set(k, st);
    }
    return st;
  };

  type PredatorSpot = { x: number; y: number; tick: number; bite: boolean; disturbed: boolean };
  const predatorSpots: PredatorSpot[] = [];

  for (const ev of events) {
    const after = ev.experience?.after;
    const before = ev.experience?.before;
    const pos = after ?? before;
    if (!pos) continue;
    const outcome = typeof ev.outcome === 'string' ? ev.outcome : '';
    const disturbedRest = outcome.includes('山猫惊得');
    const hadPredatorHit = Boolean(ev.effects?.predator || ev.effects?.frontierFauna);
    const hadPredatorMiss = Boolean(ev.effects?.predatorMiss);
    const hadHazard = Boolean(ev.effects?.hazard);

    if (hadPredatorHit || hadPredatorMiss || disturbedRest) {
      // 扑空事件优先记录受扑原点（predatorMiss 坐标），外林鳄鱼/野猪遇袭记录野兽所在格，避免误标安全落脚格
      const spotX = hadPredatorMiss && ev.effects?.predatorMiss
        ? ev.effects.predatorMiss.x
        : ev.effects?.frontierFauna ? ev.effects.frontierFauna.x : pos.x;
      const spotY = hadPredatorMiss && ev.effects?.predatorMiss
        ? ev.effects.predatorMiss.y
        : ev.effects?.frontierFauna ? ev.effects.frontierFauna.y : pos.y;
      predatorSpots.push({ x: spotX, y: spotY, tick: ev.tick, bite: hadPredatorHit, disturbed: disturbedRest });
    }
    if (ev.cognition?.source !== 'clock' && ev.action?.type === 'rest' && !disturbedRest && !hadPredatorHit && !hadHazard) {
      const st = ensureCell(pos.x, pos.y);
      st.safeRests += 1;
      st.lastSafeTick = Math.max(st.lastSafeTick, ev.tick);
    }
    if ((ev.action?.type === 'eat' || ev.effects?.meal) && !hadPredatorHit && !hadHazard) {
      const st = ensureCell(pos.x, pos.y);
      st.safeMeals += 1;
      st.lastSafeTick = Math.max(st.lastSafeTick, ev.tick);
    }
  }

  for (const pulse of pulses) {
    predatorSpots.push({ x: pulse.x, y: pulse.y, tick: pulse.tick, bite: true, disturbed: false });
  }

  // 2) 确定候选锚点：只纳入小鹿实际到访过、歇息/进食过、或近距离发生真实扑咬/惊扰的地标，杜绝未到访点被远距扑空误标红
  const anchorKeys = new Set<string>();
  for (const p of world.places) {
    const k = posKey(p.x, p.y);
    const v = world.visits[k] ?? 0;
    const st = cellStats.get(k);
    const nearSeriousPred = predatorSpots.some(
      sp => (sp.bite || sp.disturbed) && manhattan(p.x, p.y, sp.x, sp.y) <= PREDATOR_BITE_RADIUS,
    );
    if (v > 0 || st || nearSeriousPred) anchorKeys.add(k);
  }
  for (const [k, st] of cellStats) {
    if (st.safeRests >= 2) anchorKeys.add(k);
  }
  if (world.restSpots) {
    for (const [k, count] of Object.entries(world.restSpots)) {
      if (count >= 2) anchorKeys.add(k);
    }
  }
  // 若真实扑咬发生在远离任何地标的空地，保留遇袭点作为危险锚点
  for (const sp of predatorSpots) {
    if (!sp.bite && !sp.disturbed) continue;
    const coveredByPlace = world.places.some(p => manhattan(p.x, p.y, sp.x, sp.y) <= PREDATOR_BITE_RADIUS);
    if (!coveredByPlace) anchorKeys.add(posKey(sp.x, sp.y));
  }

  // 3) 汇总每个锚点的客观安全履历（完全不看 place.sanctuary）
  const allRecords: TerritoryRecord[] = [];
  for (const k of anchorKeys) {
    const [xs, ys] = k.split(',');
    const x = Number(xs);
    const y = Number(ys);
    if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) continue;
    const place = placeNameByKey.get(k) ?? '林间草窝';
    const visits = world.visits[k] ?? 0;
    // 聚合锚点自身及 1 格紧邻的安稳休息与进食（避免小屋门前 1 格和屋檐格割裂）
    let safeRests = 0;
    let safeMeals = 0;
    let lastSafeTick = -1;
    for (const st of cellStats.values()) {
      if (manhattan(x, y, st.x, st.y) <= SAFE_ANCHOR_RADIUS) {
        safeRests += st.safeRests;
        safeMeals += st.safeMeals;
        lastSafeTick = Math.max(lastSafeTick, st.lastSafeTick);
      }
    }
    // 兼容只有 world.restSpots 而事件已被截断的旧/手工快照
    const restSpotFallback = world.restSpots?.[k] ?? 0;
    if (restSpotFallback > safeRests) safeRests = restSpotFallback;

    let predatorEncounters = 0;
    let predatorBites = 0;
    let predatorDisturbs = 0;
    let lastPredatorTick = -1;
    for (const sp of predatorSpots) {
      const radius = sp.bite || sp.disturbed ? PREDATOR_BITE_RADIUS : PREDATOR_MISS_RADIUS;
      if (manhattan(x, y, sp.x, sp.y) <= radius) {
        predatorEncounters += 1;
        if (sp.bite) predatorBites += 1;
        if (sp.disturbed) predatorDisturbs += 1;
        lastPredatorTick = Math.max(lastPredatorTick, sp.tick);
      }
    }

    const isKnownHazard = damage.has(k);
    let status: TerritoryStatus = 'neutral';
    // 只要发生真实扑咬或休息被惊扰，立刻撤回安全认定并记为高频区；
    // 若仅是近身躲过扑空（0 咬伤），则需多次遇猫且安全歇息记录未压倒性占优时才标为高频区，防止全图误标红。
    if (predatorBites >= 1 || predatorDisturbs >= 1 || (predatorEncounters >= 2 && safeRests < predatorEncounters * 2)) {
      status = 'predator_hotspot';
    } else if (!isKnownHazard && predatorBites === 0 && predatorDisturbs === 0 && predatorEncounters === 0 && (safeRests >= 2 || (safeRests >= 1 && safeMeals >= 2 && visits >= 2))) {
      status = 'verified_safe';
    }

    allRecords.push({
      x,
      y,
      place,
      visits,
      safeRests,
      safeMeals,
      predatorEncounters,
      predatorBites,
      lastSafeTick,
      lastPredatorTick,
      status,
    });
  }

  const toView = (r: TerritoryRecord): TerritoryAnchorView => {
    const distance = manhattan(world.agent.x, world.agent.y, r.x, r.y);
    const direction = bearingFrom(world.agent.x, world.agent.y, r.x, r.y);
    const nextAction = r.status === 'verified_safe'
      ? stepToward(world.agent.x, world.agent.y, r.x, r.y)
      : undefined;
    const stepHint = nextAction && nextAction !== 'rest' ? `（可先向 ${nextAction}）` : '';
    const summary = r.status === 'verified_safe'
      ? `${r.place}(${r.x},${r.y})｜${direction}${distance > 0 ? ` ${distance} 格` : ''}${stepHint}｜安稳休息 ${r.safeRests} 次${r.safeMeals > 0 ? `、安全进食 ${r.safeMeals} 次` : ''}，0 次遇猫`
      : `${r.place}(${r.x},${r.y})｜${direction}${distance > 0 ? ` ${distance} 格` : ''}｜曾遇山猫 ${r.predatorEncounters} 次${r.predatorBites > 0 ? `（被咬 ${r.predatorBites} 次）` : ''}`;
    return {
      x: r.x,
      y: r.y,
      place: r.place,
      distance,
      direction,
      ...(nextAction ? { nextAction } : {}),
      safeRests: r.safeRests,
      safeMeals: r.safeMeals,
      predatorEncounters: r.predatorEncounters,
      predatorBites: r.predatorBites,
      status: r.status,
      summary,
    };
  };

  // 去重距离 <= 2 格的同状态邻近点，保留证据最强/最近的代表点
  const dedupeAnchors = (records: TerritoryRecord[], score: (r: TerritoryRecord) => number, limit: number): TerritoryAnchorView[] => {
    const sorted = [...records].sort((a, b) => score(b) - score(a) || manhattan(world.agent.x, world.agent.y, a.x, a.y) - manhattan(world.agent.x, world.agent.y, b.x, b.y));
    const chosen: TerritoryRecord[] = [];
    for (const r of sorted) {
      if (chosen.some(c => manhattan(c.x, c.y, r.x, r.y) <= 2)) continue;
      chosen.push(r);
      if (chosen.length >= limit) break;
    }
    return chosen
      .map(toView)
      .sort((a, b) => a.distance - b.distance);
  };

  const safeRecords = allRecords.filter(r => r.status === 'verified_safe');
  const hotspotRecords = allRecords.filter(r => r.status === 'predator_hotspot');
  const verifiedSafe = dedupeAnchors(safeRecords, r => r.safeRests * 3 + r.safeMeals, 2);
  const predatorHotspots = dedupeAnchors(hotspotRecords, r => r.predatorBites * 4 + r.predatorEncounters * 2, 2);

  const inVerifiedSafe = safeRecords.some(r => manhattan(world.agent.x, world.agent.y, r.x, r.y) <= SAFE_ANCHOR_RADIUS);
  const nearPredatorHotspot = hotspotRecords.some(r => manhattan(world.agent.x, world.agent.y, r.x, r.y) <= HOTSPOT_PROXIMITY_RADIUS);

  return {
    verifiedSafe,
    predatorHotspots,
    inVerifiedSafe,
    nearPredatorHotspot,
    allRecords: allRecords.filter(r => r.status !== 'neutral'),
  };
}

export function formatTerritoryPrompt(summary: TerritorySummary | undefined): {
  inVerifiedSafe: boolean;
  nearPredatorHotspot: boolean;
  verifiedSafe: string[];
  predatorHotspots: string[];
} | undefined {
  if (!summary) return undefined;
  if (!summary.verifiedSafe.length && !summary.predatorHotspots.length) return undefined;
  return {
    inVerifiedSafe: summary.inVerifiedSafe,
    nearPredatorHotspot: summary.nearPredatorHotspot,
    verifiedSafe: summary.verifiedSafe.map(v => v.summary),
    predatorHotspots: summary.predatorHotspots.map(v => v.summary),
  };
}
