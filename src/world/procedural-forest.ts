import { canStep } from './passage.ts';
import type { PlaceSettings, WorldSettings } from '../config/settings.ts';
import { hazardKind } from './world.ts';

const SHELTER_NAME_RE = /小屋$|木屋$|住所$/;
const isShelterName = (name: string) => SHELTER_NAME_RE.test(name);

export type ProceduralLayout = 'valley-anchored' | 'free-topology';
export type ProceduralPreset = 'balanced' | 'lush' | 'harsh';

export type BiomeZoneKind =
  | 'cottage-glade'
  | 'stream-wetland'
  | 'berry-woods'
  | 'pine-forest'
  | 'cave-ridge'
  | 'highland-meadow';

export type ProceduralForestOptions = {
  seed: number;
  width?: number;
  height?: number;
  layout?: ProceduralLayout;
  preset?: ProceduralPreset;
};

export type RegionZoneBand = {
  kind: BiomeZoneKind;
  label: string;
  xStart: number;
  xEnd: number;
};

export type ProceduralForestStats = {
  placeCount: number;
  foodPlaceCount: number;
  safeFoodPlaceCount: number;
  hazardCount: number;
  cycleFoodCount: number;
  totalInitialFood: number;
  totalCapacity: number;
  reachableSafeFoodCount: number;
};

export type ProceduralForestResult = {
  seed: number;
  layout: ProceduralLayout;
  preset: ProceduralPreset;
  mirrored: boolean;
  streamX: number;
  world: WorldSettings;
  spawn: { x: number; y: number };
  shelter: { x: number; y: number; name: string };
  zones: RegionZoneBand[];
  stats: ProceduralForestStats;
};

const ZONE_LABELS: Record<BiomeZoneKind, string> = {
  'cottage-glade': '小屋草地',
  'stream-wetland': '溪边湿地',
  'berry-woods': '林间红莓',
  'pine-forest': '针叶松林',
  'cave-ridge': '岩洞山麓',
  'highland-meadow': '高地花甸',
};

const DEFAULT_ZONE_ORDER: BiomeZoneKind[] = [
  'cottage-glade',
  'stream-wetland',
  'berry-woods',
  'pine-forest',
  'cave-ridge',
  'highland-meadow',
];

const DEFAULT_ZONE_WEIGHTS: Record<BiomeZoneKind, number> = {
  'cottage-glade': 4,
  'stream-wetland': 3,
  'berry-woods': 5,
  'pine-forest': 4,
  'cave-ridge': 3,
  'highland-meadow': 3,
};

type PresetProfile = {
  foodRegrowEveryTicks: number;
  hazardCount: number;
  extraFoodSpots: number;
  capacityBonus: number;
  regrowMultiplier: number;
  hazardEnergyRange: [number, number];
  hazardHungerRange: [number, number];
  extraCycleSpot: boolean;
};

const PRESET_PROFILES: Record<ProceduralPreset, PresetProfile> = {
  balanced: {
    foodRegrowEveryTicks: 84,
    hazardCount: 4,
    extraFoodSpots: 0,
    capacityBonus: 0,
    regrowMultiplier: 1.75,
    hazardEnergyRange: [4, 5],
    hazardHungerRange: [3, 5],
    extraCycleSpot: false,
  },
  lush: {
    foodRegrowEveryTicks: 54,
    hazardCount: 1,
    extraFoodSpots: 2,
    capacityBonus: 1,
    regrowMultiplier: 1.05,
    hazardEnergyRange: [3, 5],
    hazardHungerRange: [1, 3],
    extraCycleSpot: false,
  },
  harsh: {
    foodRegrowEveryTicks: 100,
    hazardCount: 5,
    extraFoodSpots: -2,
    capacityBonus: -1,
    regrowMultiplier: 2.15,
    hazardEnergyRange: [4, 6],
    hazardHungerRange: [3, 5],
    extraCycleSpot: true,
  },
};

const NAME_POOLS = {
  cottage: ['林间小屋', '橡树小屋', '苔檐木屋', '风铃小屋'],
  cottageFood: ['屋旁醋栗丛', '篱边嫩芽丛', '门前甜莓丛', '草坪醋栗丛'],
  streamUpper: ['上游溪流', '清泉溪流', '林间溪流'],
  streamCrossing: ['渡溪浅滩', '砾石浅滩', '鹅卵浅滩'],
  streamPond: ['回水池塘', '静水池塘', '芦苇浅池'],
  streamSafeFood: ['溪岸嫩芽丛', '浅滩早果丛', '柳荫嫩芽丛'],
  streamHazardFood: ['湿地莓丛', '泥沼黑莓丛', '湿滑藓莓丛'],
  berryFood: ['西缘红莓丛', '林间红莓丛', '林深野莓丛', '林荫浆果丛', '暖坡浆果丛'],
  autumnNut: ['林间橡果坡', '林间野栗丛', '松林松籽坡', '山坡橡果丛'],
  winterForage: ['林下冬芽丛', '松根苔藓地', '雪下根茎坡', '枯芦嫩芯滩', '高地雪芽丛'],
  sanctuarySpot: ['避风石凹', '溪湾浅洲', '密林幽谷', '暖阳松坳', '背风林坞'],
  berryCycle: ['林深蘑菇圈', '落叶菌菇圈', '橡根蘑菇圈'],
  berryLandmark: ['苔藓岩石', '青苔石块', '林中苔岩'],
  pineEntry: ['松林入口', '北松林入口', '青松林入口'],
  pineFood: ['松根蘑菇圈', '松林蜜果丛', '倒木边的野莓', '松林越橘丛', '松林红果丛'],
  caveArch: ['岩洞口', '苔岩洞口', '山麓洞口'],
  caveHazardFood: ['阴湿蘑菇圈', '暗隙菌菇圈', '湿冷苔菇丛'],
  caveSafeFood: ['岩壁红莓丛', '石隙野莓丛', '岩坡果丛'],
  meadowCycle: ['高地花甸草莓丛', '向阳坡野草莓丛', '云影花甸草莓丛'],
  meadowFood: ['向阳花甸莓丛', '花甸甜莓丛', '高地花甸野果丛', '风吹花甸莓丛'],
  meadowLandmark: ['花甸尽头苔岩', '高地望风苔岩', '花甸石块'],
};

const posKey = (x: number, y: number) => `${x},${y}`;

function normalizeSeed(raw: number): number {
  if (!Number.isFinite(raw)) throw new Error('地区种子必须是有限数字');
  const n = Math.abs(Math.trunc(raw)) % 2147483647;
  return n === 0 ? 1 : n;
}

// 确定性 Mulberry32 PRNG，零外部依赖且跨平台字节一致。
function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}

function randInt(rng: () => number, min: number, max: number): number {
  if (max <= min) return min;
  return min + Math.floor(rng() * (max - min + 1));
}

function pickOne<T>(rng: () => number, items: readonly T[]): T {
  return items[Math.floor(rng() * items.length)]!;
}

function shuffle<T>(rng: () => number, items: readonly T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    const tmp = out[i]!;
    out[i] = out[j]!;
    out[j] = tmp;
  }
  return out;
}

function allocateZoneBands(width: number, order: BiomeZoneKind[], layout: ProceduralLayout): RegionZoneBand[] {
  // 默认 22 格宽度的 valley-anchored 精确对齐 3D 地形带：
  // 0..3 小屋草地 | 4..6 溪边湿地 | 7..11 红莓林 | 12..15 松林 | 16..18 岩洞山麓 | 19..21 高地花甸
  if (width === 22 && layout === 'valley-anchored') {
    const fixedWidths = [4, 3, 5, 4, 3, 3];
    let cursor = 0;
    return order.map((kind, idx) => {
      const span = fixedWidths[idx]!;
      const band: RegionZoneBand = {
        kind,
        label: ZONE_LABELS[kind],
        xStart: cursor,
        xEnd: cursor + span - 1,
      };
      cursor += span;
      return band;
    });
  }

  const totalWeight = order.reduce((acc, k) => acc + DEFAULT_ZONE_WEIGHTS[k], 0);
  const widths = order.map(k => Math.max(2, Math.floor((width * DEFAULT_ZONE_WEIGHTS[k]) / totalWeight)));
  let sum = widths.reduce((a, b) => a + b, 0);
  let idx = 0;
  while (sum < width) {
    widths[idx % widths.length]! += 1;
    sum++;
    idx++;
  }
  while (sum > width) {
    let best = -1;
    for (let i = 0; i < widths.length; i++) {
      if (widths[i]! > 2 && (best < 0 || widths[i]! > widths[best]!)) best = i;
    }
    if (best < 0) break;
    widths[best]! -= 1;
    sum--;
  }

  let cursor = 0;
  return order.map((kind, i) => {
    const span = widths[i]!;
    const band: RegionZoneBand = {
      kind,
      label: ZONE_LABELS[kind],
      xStart: cursor,
      xEnd: cursor + span - 1,
    };
    cursor += span;
    return band;
  });
}

function manhattan(ax: number, ay: number, bx: number, by: number): number {
  return Math.abs(ax - bx) + Math.abs(ay - by);
}

function findReachableSafeFood(width: number, height: number, places: PlaceSettings[], start: { x: number; y: number }): number {
  const hazards = new Set<string>();
  const safeFood = new Set<string>();
  for (const p of places) {
    const k = posKey(p.x, p.y);
    if (p.hazard) hazards.add(k);
    else if (p.capacity > 0) safeFood.add(k);
  }
  const visited = new Set<string>([posKey(start.x, start.y)]);
  const queue: [number, number][] = [[start.x, start.y]];
  let head = 0;
  let reachable = 0;
  while (head < queue.length) {
    const [cx, cy] = queue[head++]!;
    if (safeFood.has(posKey(cx, cy))) reachable++;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = cx + dx;
      const ny = cy + dy;
      if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
      const nk = posKey(nx, ny);
      if (!canStep({places},{x:cx,y:cy},{x:nx,y:ny}) || visited.has(nk) || hazards.has(nk)) continue;
      visited.add(nk);
      queue.push([nx, ny]);
    }
  }
  return reachable;
}

function safeEscapeNeighbors(places: PlaceSettings[], width: number, height: number, hazardKeys: Set<string>, x: number, y: number): number {
  let count = 0;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    const nx = x + dx;
    const ny = y + dy;
    if (!canStep({places},{x,y},{x:nx,y:ny})) continue;
    if (nx < 0 || nx >= width || ny < 0 || ny >= height) continue;
    if (!hazardKeys.has(posKey(nx, ny))) count++;
  }
  return count;
}

export function parseProceduralLayout(raw: string | undefined, fallback: ProceduralLayout = 'valley-anchored'): ProceduralLayout {
  if (!raw) return fallback;
  if (raw === 'valley-anchored' || raw === 'free-topology') return raw;
  throw new Error(`无效的地区拓扑布局：${raw}（可选 valley-anchored / free-topology）`);
}

export function parseProceduralPreset(raw: string | undefined, fallback: ProceduralPreset = 'balanced'): ProceduralPreset {
  if (!raw) return fallback;
  if (raw === 'balanced' || raw === 'lush' || raw === 'harsh') return raw;
  throw new Error(`无效的地区生态难度：${raw}（可选 balanced / lush / harsh）`);
}

export function generateProceduralForest(options: ProceduralForestOptions): ProceduralForestResult {
  const seed = normalizeSeed(options.seed);
  const width = options.width ?? 22;
  const height = options.height ?? 9;
  const layout: ProceduralLayout = options.layout ?? 'valley-anchored';
  const preset: ProceduralPreset = options.preset ?? 'balanced';

  if (!Number.isSafeInteger(width) || width < 12 || width > 40) {
    throw new Error('动态地区 width 必须是 12–40 范围内的整数');
  }
  if (!Number.isSafeInteger(height) || height < 6 || height > 20) {
    throw new Error('动态地区 height 必须是 6–20 范围内的整数');
  }

  const profile = PRESET_PROFILES[preset];
  const rng = createRng(seed);

  let zoneOrder: BiomeZoneKind[];
  let mirrored = false;
  if (layout === 'valley-anchored') {
    zoneOrder = [...DEFAULT_ZONE_ORDER];
  } else {
    mirrored = rng() < 0.5;
    // 在 free-topology 中充分打乱 6 个生态带的顺序，打破左右/坐标记忆
    zoneOrder = shuffle(rng, DEFAULT_ZONE_ORDER);
    // 偶尔确保小屋带与溪流带不是永远卡死在最左两列
    if (mirrored && zoneOrder[0] === 'cottage-glade' && zoneOrder[1] === 'stream-wetland') {
      zoneOrder.reverse();
    }
  }

  const zones = allocateZoneBands(width, zoneOrder, layout);
  const bandOf = (kind: BiomeZoneKind) => zones.find(z => z.kind === kind)!;

  const places: PlaceSettings[] = [];
  const occupied = new Set<string>();
  const usedNames = new Set<string>();

  const uniqueName = (pool: readonly string[], fallbackPrefix: string): string => {
    const shuffled = shuffle(rng, pool);
    for (const candidate of shuffled) {
      if (!usedNames.has(candidate)) {
        usedNames.add(candidate);
        return candidate;
      }
    }
    let suffix = 2;
    while (usedNames.has(`${fallbackPrefix}${suffix}`)) suffix++;
    const name = `${fallbackPrefix}${suffix}`;
    usedNames.add(name);
    return name;
  };

  const clampCap = (base: number, minCap = 1, maxCap = 4) =>
    Math.max(minCap, Math.min(maxCap, base + profile.capacityBonus));

  const scaledRegrow = (base: number) =>
    base === 0 ? 0 : Math.max(14, Math.round(base * profile.regrowMultiplier));

  const pickCell = (
    xMin: number,
    xMax: number,
    yMin: number,
    yMax: number,
    options?: { minDist?: number; avoid?: (x: number, y: number) => boolean; near?: { x: number; y: number; maxDist: number } },
  ): { x: number; y: number } | null => {
    const cxMin = Math.max(0, Math.min(width - 1, xMin));
    const cxMax = Math.max(cxMin, Math.min(width - 1, xMax));
    const cyMin = Math.max(0, Math.min(height - 1, yMin));
    const cyMax = Math.max(cyMin, Math.min(height - 1, yMax));
    const minDist = options?.minDist ?? 2;

    const candidates: { x: number; y: number }[] = [];
    for (let x = cxMin; x <= cxMax; x++) {
      for (let y = cyMin; y <= cyMax; y++) {
        if (occupied.has(posKey(x, y))) continue;
        if (options?.avoid?.(x, y)) continue;
        if (options?.near && manhattan(x, y, options.near.x, options.near.y) > options.near.maxDist) continue;
        candidates.push({ x, y });
      }
    }
    if (!candidates.length) return null;

    const shuffled = shuffle(rng, candidates);
    for (let distReq = minDist; distReq >= 1; distReq--) {
      for (const cell of shuffled) {
        if (places.every(p => manhattan(p.x, p.y, cell.x, cell.y) >= distReq)) {
          return cell;
        }
      }
    }
    return shuffled[0]!;
  };

  const addPlace = (place: PlaceSettings): PlaceSettings => {
    occupied.add(posKey(place.x, place.y));
    places.push(place);
    return place;
  };

  // 1) 小屋草地：安全庇护小屋（绝不放险地）+ 1–2 个近旁起手安全果丛
  const cottageBand = bandOf('cottage-glade');
  const cottageXMin = layout === 'valley-anchored' ? Math.max(cottageBand.xStart + 1, 1) : cottageBand.xStart;
  const cottageXMax = layout === 'valley-anchored' ? Math.min(cottageBand.xEnd - 1, 2) : cottageBand.xEnd;
  const cottagePos = pickCell(cottageXMin, cottageXMax, 1, Math.max(1, height - 3), { minDist: 2 })
    ?? pickCell(cottageBand.xStart, cottageBand.xEnd, 0, height - 1, { minDist: 1 })!;
  const shelterName = uniqueName(NAME_POOLS.cottage, '林间小屋');
  const shelterPlace = addPlace({
    x: cottagePos.x,
    y: cottagePos.y,
    name: shelterName,
    food: 0,
    capacity: 0,
  });

  // 起手近旁安全果丛（确保距小屋 <= 4 格内至少有 1 处安全食物）
  const starterPos = pickCell(
    Math.max(0, cottageBand.xStart),
    Math.min(width - 1, cottageBand.xEnd),
    1,
    height - 2,
    { minDist: 2, near: { x: shelterPlace.x, y: shelterPlace.y, maxDist: 4 } },
  ) ?? pickCell(cottageBand.xStart, cottageBand.xEnd, 0, height - 1, { minDist: 1 });
  let protectedStarterKey = '';
  if (starterPos) {
    const cap = clampCap(1, 1, 2);
    const starter = addPlace({
      x: starterPos.x,
      y: starterPos.y,
      name: uniqueName(NAME_POOLS.cottageFood, '屋旁醋栗丛'),
      food: cap,
      capacity: cap,
      foodKind: 'spring_sprout',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 36, 48)),
    });
    protectedStarterKey = posKey(starter.x, starter.y);
  }

  // 2) 溪边湿地：贯穿南北的溪流列 + 岸边安全果丛 + 湿地潜在险地果丛
  const streamBand = bandOf('stream-wetland');
  const streamX = layout === 'valley-anchored' && width === 22
    ? 5
    : Math.min(streamBand.xEnd, Math.max(streamBand.xStart, Math.floor((streamBand.xStart + streamBand.xEnd) / 2)));

  const upperY = randInt(rng, 1, Math.min(2, height - 5));
  const midY = randInt(rng, Math.max(upperY + 2, 3), Math.min(height - 3, Math.max(upperY + 2, Math.floor(height / 2))));
  const lowerY = randInt(rng, Math.min(height - 2, midY + 2), Math.max(midY + 2, height - 2));

  for (const [wy, pool, fallback] of [
    [upperY, NAME_POOLS.streamUpper, '上游溪流'],
    [midY, NAME_POOLS.streamCrossing, '渡溪浅滩'],
    [lowerY, NAME_POOLS.streamPond, '回水池塘'],
  ] as const) {
    const cell = !occupied.has(posKey(streamX, wy))
      ? { x: streamX, y: wy }
      : pickCell(streamBand.xStart, streamBand.xEnd, 0, height - 1, { minDist: 1 });
    if (cell) {
      addPlace({
        x: cell.x,
        y: cell.y,
        name: uniqueName(pool, fallback),
        food: 0,
        capacity: 0,
      });
    }
  }

  // 溪岸安全果丛
  const bankSafePos = pickCell(streamBand.xStart, streamBand.xEnd, 1, height - 2, {
    minDist: 2,
    avoid: x => x === streamX,
  }) ?? pickCell(streamBand.xStart, streamBand.xEnd, 0, height - 1, { minDist: 1, avoid: x => x === streamX });
  if (bankSafePos) {
    const cap = clampCap(randInt(rng, 1, 2), 1, 3);
    addPlace({
      x: bankSafePos.x,
      y: bankSafePos.y,
      name: uniqueName(NAME_POOLS.streamSafeFood, '溪岸嫩芽丛'),
      food: cap,
      capacity: cap,
      foodKind: 'spring_sprout',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 30, 40)),
    });
  }

  // 湿地果丛（险地候选 #1）：绝不紧贴木桥/浅滩桥头正前方（streamX±1, midY±1），保证西岸跨桥出村通道通畅安全
  const hazardCandidates: PlaceSettings[] = [];
  const nearBridgeEntry = (x: number, y: number) => Math.abs(x - streamX) === 1 && Math.abs(y - midY) <= 1;
  const wetlandPos = pickCell(streamBand.xStart, streamBand.xEnd, 1, height - 2, {
    minDist: 2,
    avoid: (x, y) => x === streamX || nearBridgeEntry(x, y) || manhattan(x, y, shelterPlace.x, shelterPlace.y) <= 2,
  }) ?? pickCell(streamBand.xStart, streamBand.xEnd, 0, height - 1, {
    minDist: 1,
    avoid: (x, y) => x === streamX || nearBridgeEntry(x, y) || manhattan(x, y, shelterPlace.x, shelterPlace.y) <= 1,
  });
  if (wetlandPos) {
    const cap = clampCap(randInt(rng, 2, 3), 2, 3);
    const p = addPlace({
      x: wetlandPos.x,
      y: wetlandPos.y,
      name: uniqueName(NAME_POOLS.streamHazardFood, '湿地莓丛'),
      food: cap,
      capacity: cap,
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 34, 44)),
    });
    hazardCandidates.push(p);
  }

  // 3) 红莓林：2–3 处安全高产浆果丛 + 1 处季节周期蘑菇圈 + 1 处苔岩地标
  const berryBand = bandOf('berry-woods');
  const berryFoodCount = Math.max(2, 2 + (profile.extraFoodSpots > 0 ? 1 : 0));
  for (let i = 0; i < berryFoodCount; i++) {
    const pos = pickCell(berryBand.xStart, berryBand.xEnd, 1, height - 2, { minDist: 2 });
    if (!pos) break;
    const cap = clampCap(i === 0 ? 3 : randInt(rng, 2, 3), 2, 4);
    const created = addPlace({
      x: pos.x,
      y: pos.y,
      name: uniqueName(NAME_POOLS.berryFood, '林间红莓丛'),
      food: cap,
      capacity: cap,
      foodKind: 'summer_berry',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 24, 34)),
    });
    // 中林第二处浆果丛作为荆棘险地候选，让 balanced/harsh 在核心活动带就能遇到泥沼+荆棘+毒菌三类危险
    if (i === 1 && manhattan(created.x, created.y, shelterPlace.x, shelterPlace.y) > 2) {
      hazardCandidates.push(created);
    }
  }

  // 秋实落果点（秋季高营养 -26 饥饿 / +6 精力，助力入冬前养满体力）
  const berryNutPos = pickCell(berryBand.xStart, berryBand.xEnd, 1, height - 2, { minDist: 2 });
  if (berryNutPos) {
    const cap = clampCap(2, 2, 3);
    addPlace({
      x: berryNutPos.x,
      y: berryNutPos.y,
      name: uniqueName(NAME_POOLS.autumnNut, '林间橡果坡'),
      food: cap,
      capacity: cap,
      foodKind: 'autumn_nut',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 24, 32)),
    });
  }

  // 红莓林耐寒冬芽（寒冬不断产的保底安全食源，避免冬季客观断粮）
  const protectedWinterKeys = new Set<string>();
  const berryWinterPos = pickCell(berryBand.xStart, berryBand.xEnd, 1, height - 2, { minDist: 2 });
  if (berryWinterPos) {
    const cap = clampCap(2, 2, 3);
    addPlace({
      x: berryWinterPos.x,
      y: berryWinterPos.y,
      name: uniqueName(NAME_POOLS.winterForage, '林下冬芽丛'),
      food: cap,
      capacity: cap,
      foodKind: 'winter_forage',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 15, 20)),
    });
    protectedWinterKeys.add(posKey(berryWinterPos.x, berryWinterPos.y));
  }

  const berryCyclePos = pickCell(berryBand.xStart, berryBand.xEnd, 1, height - 2, { minDist: 2 });
  if (berryCyclePos) {
    const cap = clampCap(2, 1, 3);
    const period = randInt(rng, 24, 32);
    const open = randInt(rng, Math.floor(period * 0.52), Math.floor(period * 0.66));
    const phase = randInt(rng, 0, period - 1);
    addPlace({
      x: berryCyclePos.x,
      y: berryCyclePos.y,
      name: uniqueName(NAME_POOLS.berryCycle, '林深蘑菇圈'),
      food: cap,
      capacity: cap,
      foodRegrowEveryTicks: 0,
      foodCycle: { period, open, phase },
    });
  }

  const berryRockPos = pickCell(berryBand.xStart, berryBand.xEnd, 1, height - 2, { minDist: 2 });
  if (berryRockPos) {
    addPlace({
      x: berryRockPos.x,
      y: berryRockPos.y,
      name: uniqueName(NAME_POOLS.berryLandmark, '苔藓岩石'),
      food: 0,
      capacity: 0,
    });
  }

  // 4) 针叶松林：入口 + 2–3 处松林/松根/倒木食物点（其中 1 处可作 harsh 险地候选）
  const pineBand = bandOf('pine-forest');
  const pineEntryPos = pickCell(pineBand.xStart, Math.min(pineBand.xEnd, pineBand.xStart + 1), 1, height - 2, { minDist: 2 })
    ?? pickCell(pineBand.xStart, pineBand.xEnd, 1, height - 2, { minDist: 1 });
  if (pineEntryPos) {
    const cap = clampCap(1, 0, 2);
    addPlace({
      x: pineEntryPos.x,
      y: pineEntryPos.y,
      name: uniqueName(NAME_POOLS.pineEntry, '松林入口'),
      food: cap,
      capacity: cap,
      ...(cap > 0 ? { foodKind: 'winter_forage' as const, foodRegrowEveryTicks: scaledRegrow(randInt(rng, 16, 21)) } : {}),
    });
    if (cap > 0) protectedWinterKeys.add(posKey(pineEntryPos.x, pineEntryPos.y));
  }

  const pineFoodSpots = Math.max(2, 3 + (profile.extraFoodSpots < 0 ? -1 : profile.extraFoodSpots > 0 ? 1 : 0));
  for (let i = 0; i < pineFoodSpots; i++) {
    const pos = pickCell(pineBand.xStart, pineBand.xEnd, 1, height - 2, { minDist: 2 });
    if (!pos) break;
    const isWinterSpot = i === 1;
    const isAutumnNut = i === pineFoodSpots - 1;
    const cap = clampCap(randInt(rng, 2, 3), 1, 4);
    const created = addPlace({
      x: pos.x,
      y: pos.y,
      name: isWinterSpot
        ? uniqueName(NAME_POOLS.winterForage, '松根苔藓地')
        : isAutumnNut
          ? uniqueName(NAME_POOLS.autumnNut, '松林松籽坡')
          : uniqueName(NAME_POOLS.pineFood, '松林蜜果丛'),
      food: cap,
      capacity: cap,
      foodKind: isWinterSpot ? 'winter_forage' : isAutumnNut ? 'autumn_nut' : 'summer_berry',
      foodRegrowEveryTicks: isWinterSpot
        ? scaledRegrow(randInt(rng, 15, 20))
        : isAutumnNut
          ? scaledRegrow(randInt(rng, 24, 32))
          : scaledRegrow(randInt(rng, 26, 38)),
      ...(profile.extraCycleSpot && i === 0 ? {
        foodCycle: {
          period: randInt(rng, 26, 34),
          open: randInt(rng, 14, 18),
          phase: randInt(rng, 0, 25),
        },
      } : {}),
    });
    if (isWinterSpot) protectedWinterKeys.add(posKey(created.x, created.y));
    if (i === 0 && manhattan(created.x, created.y, shelterPlace.x, shelterPlace.y) > 2) {
      hazardCandidates.push(created);
    }
  }

  // 5) 岩洞山麓：岩洞口 + 阴湿险地菌菇（险地候选 #2）+ 安全岩壁果丛
  const caveBand = bandOf('cave-ridge');
  const caveMaxY = layout === 'valley-anchored' ? Math.min(4, height - 3) : height - 2;
  const cavePos = pickCell(caveBand.xStart, caveBand.xEnd, 1, caveMaxY, { minDist: 2 })
    ?? pickCell(caveBand.xStart, caveBand.xEnd, 0, height - 1, { minDist: 1 });
  if (cavePos) {
    addPlace({
      x: cavePos.x,
      y: cavePos.y,
      name: uniqueName(NAME_POOLS.caveArch, '岩洞口'),
      food: 0,
      capacity: 0,
      foodRegrowEveryTicks: 0,
    });
  }

  const caveHazardPos = pickCell(caveBand.xStart, caveBand.xEnd, 1, height - 2, {
    minDist: 2,
    avoid: (x, y) => manhattan(x, y, shelterPlace.x, shelterPlace.y) <= 2,
  }) ?? pickCell(caveBand.xStart, caveBand.xEnd, 1, height - 2, { minDist: 1 });
  if (caveHazardPos) {
    const cap = clampCap(3, 2, 3);
    const p = addPlace({
      x: caveHazardPos.x,
      y: caveHazardPos.y,
      name: uniqueName(NAME_POOLS.caveHazardFood, '阴湿蘑菇圈'),
      food: cap,
      capacity: cap,
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 42, 54)),
    });
    // 优先作为第二险地
    hazardCandidates.splice(Math.min(1, hazardCandidates.length), 0, p);
  }

  const caveSafePos = pickCell(caveBand.xStart, caveBand.xEnd, 1, height - 2, { minDist: 2 });
  if (caveSafePos) {
    const cap = clampCap(2, 1, 3);
    addPlace({
      x: caveSafePos.x,
      y: caveSafePos.y,
      name: uniqueName(NAME_POOLS.caveSafeFood, '岩壁红莓丛'),
      food: cap,
      capacity: cap,
      foodKind: 'summer_berry',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 28, 38)),
    });
  }

  // 6) 高地花甸：季节周期草莓丛 + 向阳安全莓丛 + 耐寒雪芽 + 尽头苔岩
  const meadowBand = bandOf('highland-meadow');
  const meadowCyclePos = pickCell(meadowBand.xStart, meadowBand.xEnd, 1, height - 2, { minDist: 2 });
  if (meadowCyclePos) {
    const cap = clampCap(4, 2, 4);
    const period = randInt(rng, 28, 36);
    const open = randInt(rng, Math.floor(period * 0.58), Math.floor(period * 0.7));
    const phase = randInt(rng, 0, period - 1);
    addPlace({
      x: meadowCyclePos.x,
      y: meadowCyclePos.y,
      name: uniqueName(NAME_POOLS.meadowCycle, '高地花甸草莓丛'),
      food: cap,
      capacity: cap,
      foodKind: 'summer_berry',
      foodRegrowEveryTicks: scaledRegrow(randInt(rng, 24, 34)),
      foodCycle: { period, open, phase },
    });
  }

  const meadowSafeCount = profile.extraFoodSpots < 0 ? 1 : 2;
  for (let i = 0; i < meadowSafeCount; i++) {
    const pos = pickCell(meadowBand.xStart, meadowBand.xEnd, 1, height - 2, { minDist: 2 });
    if (!pos) break;
    const isWinterMeadow = i === 1;
    const cap = clampCap(randInt(rng, 2, 3), 1, 4);
    addPlace({
      x: pos.x,
      y: pos.y,
      name: isWinterMeadow
        ? uniqueName(NAME_POOLS.winterForage, '高地雪芽丛')
        : uniqueName(NAME_POOLS.meadowFood, '向阳花甸莓丛'),
      food: cap,
      capacity: cap,
      foodKind: isWinterMeadow ? 'winter_forage' : 'summer_berry',
      foodRegrowEveryTicks: isWinterMeadow
        ? scaledRegrow(randInt(rng, 15, 20))
        : scaledRegrow(randInt(rng, 22, 32)),
    });
    if (isWinterMeadow) protectedWinterKeys.add(posKey(pos.x, pos.y));
  }

  // 6.5) 天然避敌安全地形（不设食物、且半径内严格不包住任何食源点，绝不变成"床头自助餐"，绝不提前剧透给小鹿）：
  // 全部统一使用 radius=1 紧凑避风洼地，既不堵死山猫巡游通道，又让西/中/东高地均有可住出来的安全过夜点。
  const coversFood = (x: number, y: number, r: number) =>
    places.some(p => p.capacity > 0 && manhattan(x, y, p.x, p.y) <= r);
  const pickWestSanctuary = (strictNoFood: boolean) => pickCell(
    Math.min(streamBand.xStart, berryBand.xStart),
    Math.max(streamBand.xEnd, berryBand.xEnd),
    1,
    height - 2,
    {
      minDist: 2,
      avoid: (x, y) => x === streamX
        || manhattan(x, y, shelterPlace.x, shelterPlace.y) <= 3
        || (cavePos !== null && manhattan(x, y, cavePos.x, cavePos.y) < 7)
        || (strictNoFood && coversFood(x, y, 1)),
    },
  );
  const sanctuaryPos = pickWestSanctuary(true) ?? pickWestSanctuary(false);
  if (sanctuaryPos) {
    const sName = uniqueName(NAME_POOLS.sanctuarySpot, '避风石凹');
    const sKind = sName.includes('洲') ? 'cove' : sName.includes('谷') || sName.includes('坞') ? 'glade' : 'hollow';
    addPlace({
      x: sanctuaryPos.x,
      y: sanctuaryPos.y,
      name: sName,
      food: 0,
      capacity: 0,
      sanctuary: { radius: 1, kind: sKind },
    });
  }
  if (width >= 16) {
    // 无论 valley-anchored 还是 free-topology 乱序拓扑，都在与小屋相对的另一半林区补设第 2 处天然安全中继点，
    // 优先远离山猫洞口、西侧安全区以及周边食源点。
    const shelterOnWest = shelterPlace.x < width / 2;
    const farXStart = shelterOnWest ? Math.floor(width * 0.5) : 1;
    const farXEnd = shelterOnWest ? width - 2 : Math.floor(width * 0.5);
    const farMinY = Math.min(height - 2, Math.max(1, Math.floor(height * 0.55)));
    const pickFarSanctuary = (minCaveDist: number, yMin: number, yMax: number, minDist: number, strictNoFood: boolean) => pickCell(
      farXStart,
      farXEnd,
      yMin,
      yMax,
      {
        minDist,
        avoid: (x, y) => x === streamX
          || manhattan(x, y, shelterPlace.x, shelterPlace.y) < 8
          || (sanctuaryPos !== null && manhattan(x, y, sanctuaryPos.x, sanctuaryPos.y) < 5)
          || (cavePos !== null && manhattan(x, y, cavePos.x, cavePos.y) < minCaveDist)
          || (strictNoFood && coversFood(x, y, 1)),
      },
    );
    const eastSanctuaryPos = pickFarSanctuary(6, farMinY, height - 2, 2, true)
      ?? pickFarSanctuary(6, 1, height - 2, 2, true)
      ?? pickFarSanctuary(5, farMinY, height - 2, 2, true)
      ?? pickFarSanctuary(5, 1, height - 2, 2, true)
      ?? pickFarSanctuary(5, 0, height - 1, 1, true)
      ?? pickFarSanctuary(5, 0, height - 1, 1, false);
    if (eastSanctuaryPos) {
      const sName = uniqueName(NAME_POOLS.sanctuarySpot, '背风林坞');
      const sKind = sName.includes('洲') ? 'cove' : sName.includes('谷') || sName.includes('坞') ? 'glade' : 'hollow';
      addPlace({
        x: eastSanctuaryPos.x,
        y: eastSanctuaryPos.y,
        name: sName,
        food: 0,
        capacity: 0,
        sanctuary: { radius: 1, kind: sKind },
      });
    }
    // 大型林谷（width >= 18）在最远端高地花甸边缘补 1 处紧凑安全窝（radius=1，且不覆盖任何食物点），
    // 让小鹿深入高地时有处避风过夜，但白天必须踏出安全窝才能觅食。
    if (width >= 18) {
      const highlandXStart = shelterOnWest ? Math.floor(width * 0.78) : 1;
      const highlandXEnd = shelterOnWest ? width - 2 : Math.floor(width * 0.22);
      const pickHighlandSanctuary = (minCaveDist: number, minDist: number, strictNoFood: boolean) => pickCell(
        highlandXStart,
        highlandXEnd,
        0,
        height - 1,
        {
          minDist,
          avoid: (x, y) => x === streamX
            || manhattan(x, y, shelterPlace.x, shelterPlace.y) < 10
            || (sanctuaryPos !== null && manhattan(x, y, sanctuaryPos.x, sanctuaryPos.y) < 6)
            || (eastSanctuaryPos !== null && manhattan(x, y, eastSanctuaryPos.x, eastSanctuaryPos.y) < 5)
            || (cavePos !== null && manhattan(x, y, cavePos.x, cavePos.y) < minCaveDist)
            || (strictNoFood && coversFood(x, y, 1)),
        },
      );
      const highlandPos = pickHighlandSanctuary(6, 2, true)
        ?? pickHighlandSanctuary(5, 1, true)
        ?? pickHighlandSanctuary(4, 1, true);
      if (highlandPos) {
        const sName = uniqueName(NAME_POOLS.sanctuarySpot, '密林幽谷');
        const sKind = sName.includes('洲') ? 'cove' : sName.includes('谷') || sName.includes('坞') ? 'glade' : 'hollow';
        addPlace({
          x: highlandPos.x,
          y: highlandPos.y,
          name: sName,
          food: 0,
          capacity: 0,
          sanctuary: { radius: 1, kind: sKind },
        });
      }
    }
  }

  const meadowRockPos = pickCell(meadowBand.xStart, meadowBand.xEnd, 1, height - 2, { minDist: 2 });
  if (meadowRockPos) {
    addPlace({
      x: meadowRockPos.x,
      y: meadowRockPos.y,
      name: uniqueName(NAME_POOLS.meadowLandmark, '花甸尽头苔岩'),
      food: 0,
      capacity: 0,
    });
  }

  // 7) 分配隐性险地并做 BFS 连通性与逃生格验证（绝不封死安全食物路径，绝不贴门生成）
  const targetHazards = profile.hazardCount;
  const fallbackPool = shuffle(
    rng,
    places.filter(p =>
      p.capacity > 0
      && !isShelterName(p.name)
      && !p.sanctuary
      && posKey(p.x, p.y) !== protectedStarterKey
      && !protectedWinterKeys.has(posKey(p.x, p.y))
      && manhattan(p.x, p.y, shelterPlace.x, shelterPlace.y) > 2
      && !hazardCandidates.includes(p),
    ),
  );
  const orderedHazardPool = [...hazardCandidates, ...fallbackPool];
  const activeHazardKeys = new Set<string>();
  const minSafeReachable = width >= 16 ? 5 : 3;

  for (const cand of orderedHazardPool) {
    if (activeHazardKeys.size >= targetHazards) break;
    const ck = posKey(cand.x, cand.y);
    if (ck === protectedStarterKey || manhattan(cand.x, cand.y, shelterPlace.x, shelterPlace.y) <= 2) continue;
    // 尽量避免两个险地紧挨着，保留绕行空间
    let tooClose = false;
    for (const hk of activeHazardKeys) {
      const [hx, hy] = hk.split(',').map(Number);
      if (manhattan(cand.x, cand.y, hx!, hy!) <= 2) {
        tooClose = true;
        break;
      }
    }
    if (tooClose) continue;

    const energyDmg = randInt(rng, profile.hazardEnergyRange[0], profile.hazardEnergyRange[1]);
    const includeHunger = activeHazardKeys.size === 0 || rng() < 0.45;
    const isBog = hazardKind(cand.name) === 'bog';
    const healthDmg = isBog ? 0 : (preset === 'harsh' ? randInt(rng, 6, 8) : preset === 'balanced' ? randInt(rng, 5, 6) : 3);
    cand.hazard = {
      energy: energyDmg,
      ...(includeHunger ? { hunger: randInt(rng, profile.hazardHungerRange[0], profile.hazardHungerRange[1]) } : {}),
      ...(healthDmg > 0 ? { health: healthDmg } : {}),
    };
    cand.foodKind = 'hazard_forage';
    activeHazardKeys.add(ck);

    const reachableAfter = findReachableSafeFood(width, height, places, { x: shelterPlace.x, y: shelterPlace.y });
    const escapes = safeEscapeNeighbors(places, width, height, activeHazardKeys, cand.x, cand.y);
    if (reachableAfter < minSafeReachable || escapes < 2) {
      delete cand.hazard;
      cand.foodKind = 'summer_berry';
      activeHazardKeys.delete(ck);
    }
  }

  // 按 x, y 排序便于阅读和稳定序列化
  places.sort((a, b) => a.x - b.x || a.y - b.y);

  const world: WorldSettings = {
    width,
    height,
    foodRegrowEveryTicks: profile.foodRegrowEveryTicks,
    places,
  };

  const spawn = { x: shelterPlace.x, y: shelterPlace.y };

  // 内置硬不变量校验：坐标唯一、全部在界内、无非法容量/周期/险地值
  const uniqueCheck = new Set<string>();
  for (const p of world.places) {
    if (p.x < 0 || p.x >= width || p.y < 0 || p.y >= height) throw new Error(`动态地区地点越界：${p.name}@(${p.x},${p.y})`);
    if (p.food < 0 || p.food > p.capacity) throw new Error(`动态地区食物容量非法：${p.name}`);
    const k = posKey(p.x, p.y);
    if (uniqueCheck.has(k)) throw new Error(`动态地区坐标冲突：${k}`);
    uniqueCheck.add(k);
  }

  const reachableSafeFoodCount = findReachableSafeFood(width, height, places, spawn);
  const foodPlaces = places.filter(p => p.capacity > 0);
  const stats: ProceduralForestStats = {
    placeCount: places.length,
    foodPlaceCount: foodPlaces.length,
    safeFoodPlaceCount: foodPlaces.filter(p => !p.hazard).length,
    hazardCount: places.filter(p => Boolean(p.hazard)).length,
    cycleFoodCount: places.filter(p => Boolean(p.foodCycle)).length,
    totalInitialFood: places.reduce((acc, p) => acc + p.food, 0),
    totalCapacity: places.reduce((acc, p) => acc + p.capacity, 0),
    reachableSafeFoodCount,
  };

  return {
    seed,
    layout,
    preset,
    mirrored,
    streamX,
    world,
    spawn,
    shelter: { x: shelterPlace.x, y: shelterPlace.y, name: shelterPlace.name },
    zones,
    stats,
  };
}

export function describeProceduralForest(result: ProceduralForestResult): string {
  const { width, height, places } = result.world;
  const grid: string[][] = Array.from({ length: height }, () => Array.from({ length: width }, () => '.'));

  for (const p of places) {
    let ch = '^';
    if (isShelterName(p.name)) ch = 'H';
    else if (p.name.includes('洞口')) ch = 'O';
    else if (/溪流$|浅滩$|池塘$|浅池$/.test(p.name)) ch = '~';
    else if (p.hazard) ch = '!';
    else if (p.foodCycle) ch = '*';
    else if (p.capacity > 0) ch = String(Math.min(9, p.capacity));
    grid[p.y]![p.x] = ch;
  }

  const lines: string[] = [];
  lines.push(
    `动态森林地区 [seed=${result.seed} | layout=${result.layout} | preset=${result.preset} | ${width}×${height}${result.mirrored ? ' | 镜像打乱' : ''}]`,
  );
  lines.push(
    `生态带：${result.zones.map(z => `${z.label}(x=${z.xStart}..${z.xEnd})`).join(' -> ')}`,
  );
  lines.push(
    `统计：地点 ${result.stats.placeCount} | 食物点 ${result.stats.foodPlaceCount}（安全 ${result.stats.safeFoodPlaceCount}，BFS无伤可达 ${result.stats.reachableSafeFoodCount}，周期 ${result.stats.cycleFoodCount}）| 险地 ${result.stats.hazardCount} | 总果量 ${result.stats.totalInitialFood}/${result.stats.totalCapacity} | 小屋 ${result.shelter.name}@(${result.shelter.x},${result.shelter.y})`,
  );
  lines.push('图例：H=小屋  ~=溪流  1-4=安全食物(容量)  *=周期果点  !=险地果点  O=岩洞口  ^=岩石/地标');
  lines.push(`    ${Array.from({ length: width }, (_, x) => (x % 10).toString()).join(' ')}`);
  for (let y = 0; y < height; y++) {
    lines.push(`${String(y).padStart(2, ' ')}  ${grid[y]!.join(' ')}`);
  }
  const hazards = places.filter(p => p.hazard);
  if (hazards.length) {
    lines.push(
      `险地清单：${hazards.map(h => `${h.name}@(${h.x},${h.y})[E-${h.hazard?.energy ?? 0}${h.hazard?.hunger ? `,H+${h.hazard.hunger}` : ''}]`).join(' | ')}`,
    );
  }
  return lines.join('\n');
}

// Renderer-only anchors. Do not hash stock, rest timers or any moving entity.
export function terrainFromPlaces(world: Pick<WorldSettings, 'width' | 'height' | 'places'>) {
  const points = [...world.places].sort((a, b) => a.x - b.x || a.y - b.y);
  const find = (pattern: RegExp) => {
    const p = points.find(place => pattern.test(place.name));
    return p && { x: p.x, y: p.y };
  };
  const home = find(SHELTER_NAME_RE);
  const stream = find(/溪流$/);
  const crossing = find(/浅滩$/);
  const pond = find(/池塘$|浅池$/);
  const pine = find(/松林入口$/);
  const cave = find(/洞口$/);
  const meadow = find(/草莓丛$/) ?? find(/花甸/);
  if (!home || !stream || !crossing || !pond || !pine || !cave || !meadow) return null;
  const anchors = { home, stream, crossing, pond, pine, cave, meadow };
  if (world.width === 22 && world.height === 9 &&
      Object.values(anchors).map(p => posKey(p.x, p.y)).join(';') === '2,2;5,1;5,3;5,5;12,3;16,3;19,4' &&
      points.some(p => p.name === '渡溪浅滩') && points.some(p => p.name === '林间小屋')) return null;
  let variation = 0;
  for (const place of points) {
    for (const ch of place.name + posKey(place.x, place.y)) variation = (Math.imul(31, variation) + ch.charCodeAt(0)) >>> 0;
  }
  return { ...anchors, variation };
}
