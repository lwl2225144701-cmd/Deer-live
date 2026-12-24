import { canStep, channel, footing } from './passage.ts';
import type { PlaceSettings, WorldSettings } from '../config/settings.ts';
import type { ProceduralForestResult } from './procedural-forest.ts';
import type {
  EventEffects,
  Place,
  SeasonKind,
  WeatherKind,
  World,
} from './world.ts';
import { cardinalBearing } from './predators.ts';
import {
  cottageOf,
  ecoTickOf,
  environmentOf,
  foodAvailable,
  isSanctuaryAt,
} from './world.ts';
import type { LifeSettings } from '../config/settings.ts';

// ---------------------------------------------------------------------------
// V5.0 三层嵌套大世界常数与类型（单一事实源）
// - 第 0 层：22×9 旧林原谷（向后兼容历史存档与 --valley）
// - 第 1 层：40×20 扩编核心四片区（旧林谷地 / 风口山脊 / 下游河湾 / 背阴松林 + 4 只松鼠）
// - 第 2 层：4,096×4,096（±6,144m = 12,288m × 12,288m ≈ 151 km²，支持有符号负坐标）流式外林
// 绝不预建 1,678 万格数组，所有外林地形、食源、庇护与野兽均按 (seed, sector) O(1) 实时演算。
// ---------------------------------------------------------------------------

export const FRONTIER_CORE_WIDTH = 40;
export const FRONTIER_CORE_HEIGHT = 20;
export const FRONTIER_MIN_COORD = -2048;
export const FRONTIER_MAX_COORD = 2047;
export const FRONTIER_SECTOR_TILES = 16; // 16 格 × 3m = 48m（与 Godot frontier_range.gd SIDE=48m 一致）
export const FRONTIER_COVER_TILES = 5;   // 5 格 × 3m = 15m（与 Godot 16m 地被果丛块密度对齐）
export const OUTER_FORAGE_RECOVERY_TICKS = 36; // 与 frontier_range.gd RECOVERY=36 对齐
export const FRONTIER_FAUNA_COOLDOWN_TICKS = 8;
export const FRONTIER_PIT_COOLDOWN_TICKS = 45;

export const CROCODILE_STRIKE_ENERGY = 18;
export const CROCODILE_STRIKE_HEALTH = 14;
export const BOAR_STRIKE_ENERGY = 14;
export const BOAR_STRIKE_HEALTH = 10;
export const WOLF_STRIKE_ENERGY = 16;
export const WOLF_STRIKE_HEALTH = 12;
export const BEAR_STRIKE_ENERGY = 22;
export const BEAR_STRIKE_HEALTH = 18;
export const LEOPARD_STRIKE_ENERGY = 18;
export const LEOPARD_STRIKE_HEALTH = 15;
export const TIGER_STRIKE_ENERGY = 26;
export const TIGER_STRIKE_HEALTH = 24;

export type FrontierRegionId = 'old-valley' | 'wind-ridge' | 'south-bend' | 'shadow-pine';
export type FrontierRegion = {
  id: FrontierRegionId;
  name: string;
  coverName: string;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  light: number;
  moist: number;
};

export const FRONTIER_REGIONS: readonly FrontierRegion[] = [
  { id: 'old-valley', name: '旧林谷地', coverName: '林间旧居', x0: 0, y0: 0, x1: 21, y1: 8, light: 1.0, moist: 0.55 },
  { id: 'wind-ridge', name: '风口山脊', coverName: '避风崖下', x0: 22, y0: 0, x1: 39, y1: 8, light: 1.2, moist: 0.32 },
  { id: 'south-bend', name: '下游河湾', coverName: '柳树洼地', x0: 0, y0: 9, x1: 21, y1: 19, light: 0.85, moist: 0.82 },
  { id: 'shadow-pine', name: '背阴松林', coverName: '倒木树洞', x0: 22, y0: 9, x1: 39, y1: 19, light: 0.7, moist: 0.6 },
];

export type FrontierHazardKind = 'pit' | 'thorn' | 'spores' | 'bog';
export type FrontierHunterKind = 'wolf' | 'bear' | 'leopard' | 'tiger';
export type FrontierFaunaKind = 'crocodile' | 'boar' | FrontierHunterKind;
export type FrontierEncounterKind = FrontierFaunaKind | FrontierHazardKind;
export type FrontierRefugeKind = 'rock' | 'roots' | 'willow';

export const FRONTIER_FAUNA_KINDS: readonly FrontierFaunaKind[] = ['crocodile', 'boar', 'wolf', 'bear', 'leopard', 'tiger'];
export const FRONTIER_HUNTER_KINDS: readonly FrontierHunterKind[] = ['wolf', 'bear', 'leopard', 'tiger'];

export function isFrontierFaunaKind(kind: string): kind is FrontierFaunaKind {
  return (FRONTIER_FAUNA_KINDS as readonly string[]).includes(kind);
}

export function isFrontierHunterKind(kind: string): kind is FrontierHunterKind {
  return (FRONTIER_HUNTER_KINDS as readonly string[]).includes(kind);
}

export function frontierFaunaLabel(kind: FrontierFaunaKind): string {
  switch (kind) {
    case 'crocodile': return '河湾鳄鱼';
    case 'boar': return '护幼野猪';
    case 'wolf': return '巡逻灰狼';
    case 'bear': return '亚洲黑熊';
    case 'leopard': return '夜行黑豹';
    case 'tiger': return '独行猛虎';
  }
}

export type FrontierRefugeView = {
  id: string;
  sectorX: number;
  sectorY: number;
  kind: FrontierRefugeKind;
  sanctuaryKind: 'hollow' | 'cove' | 'glade';
  name: string;
  x: number;
  y: number;
  faceX: number;
  faceY: number;
  nearHunter: boolean;
};

export type FrontierActiveEncounter = {
  id: string;
  kind: FrontierFaunaKind;
  state: 'alert' | 'lunge';
  x: number;
  y: number;
  homeX: number;
  homeY: number;
  axisX: number;
  axisY: number;
  sinceTick: number;
};

export type FrontierFaunaStrike = {
  id: string;
  kind: FrontierFaunaKind;
  x: number;
  y: number;
  energyLoss: number;
  healthLoss: number;
};

export type FrontierState = {
  seed: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  /** 已采摘的外林流式食源格 -> 恢复生态刻度 restUntilEcoTick */
  harvested?: Record<string, number>;
  /** 已触发的外林野兽或陷坑 -> 冷却到期生态刻度 cooldownUntilEcoTick */
  encounterCooldowns?: Record<string, number>;
  /** 当前近身戒备/扑击的权威野兽瞬时状态（远离自动清理） */
  activeEncounters?: FrontierActiveEncounter[];
};

export type SquirrelState = {
  id: number;
  regionIndex: number;
  x: number;
  y: number;
  homeX: number;
  homeY: number;
  hunger: number;
  carry: number;
  reserve: number;
  stashed: number;
  forgot: number;
  seedlings: number;
  wet: number;
  action: string;
  wintered?: boolean;
};

export type FrontierEncounterSite = {
  id: string;
  sectorX: number;
  sectorY: number;
  kind: FrontierEncounterKind;
  x: number;
  y: number;
  axisX: number;
  axisY: number;
  core: boolean;
};

export type FrontierEncounterView = FrontierEncounterSite & {
  homeX?: number;
  homeY?: number;
  state: 'idle' | 'alert' | 'lunge' | 'cooldown' | 'dormant';
  cooldownUntil?: number;
};

const posKey = (x: number, y: number) => `${x},${y}`;
const manhattan = (ax: number, ay: number, bx: number, by: number) => Math.abs(ax - bx) + Math.abs(ay - by);
const clamp01 = (v: number) => Math.max(0, Math.min(1, v));
const clamp100 = (v: number) => Math.max(0, Math.min(100, Math.round(v)));
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp01((x - e0) / (e1 - e0 || 1));
  return t * t * (3 - 2 * t);
};

// ---------------------------------------------------------------------------
// 确定性哈希与连续噪声（TypeScript 与 Godot frontier_world_3d.gd 比特级一致，零外部依赖）
// 注意：所有乘数均 ≤ 2^31-1，保证 GDScript 64 位有符号整数分项掩码后永不溢出且逐比特等价。
// ---------------------------------------------------------------------------

function hashInts(a: number, b: number, c: number, d = 0): number {
  const p0 = Math.imul(a | 0, 374761393) >>> 0;
  const p1 = Math.imul(b | 0, 668265263) >>> 0;
  const p2 = Math.imul(c | 0, 2147483647) >>> 0;
  const p3 = Math.imul(d | 0, 1274126177) >>> 0;
  let h = (p0 + p1 + p2 + p3) >>> 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177) >>> 0;
  return ((h ^ (h >>> 16)) >>> 0);
}

function hashUnit(a: number, b: number, c: number, d = 0): number {
  return hashInts(a, b, c, d) / 4294967296;
}

function createLcg(seed: number): () => number {
  let state = (seed ^ 0x13571) >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  };
}

function valueNoise2D(seed: number, x: number, y: number): number {
  const xi = Math.floor(x);
  const yi = Math.floor(y);
  const xf = x - xi;
  const yf = y - yi;
  const u = xf * xf * (3 - 2 * xf);
  const v = yf * yf * (3 - 2 * yf);
  const n00 = hashUnit(seed, xi, yi, 11) * 2 - 1;
  const n10 = hashUnit(seed, xi + 1, yi, 11) * 2 - 1;
  const n01 = hashUnit(seed, xi, yi + 1, 11) * 2 - 1;
  const n11 = hashUnit(seed, xi + 1, yi + 1, 11) * 2 - 1;
  const nx0 = n00 + (n10 - n00) * u;
  const nx1 = n01 + (n11 - n01) * u;
  return nx0 + (nx1 - nx0) * v;
}

function fbm2D(seed: number, x: number, y: number, octaves = 3): number {
  let sum = 0;
  let amp = 0.55;
  let freq = 1;
  let norm = 0;
  for (let i = 0; i < octaves; i++) {
    sum += amp * valueNoise2D(seed + i * 97, x * freq, y * freq);
    norm += amp;
    amp *= 0.48;
    freq *= 2.02;
  }
  return sum / (norm || 1);
}

// ---------------------------------------------------------------------------
// 坐标边界与宏区域解析（支持 22×9 传统世界 与 4,096×4,096 开放大世界）
// ---------------------------------------------------------------------------

export function worldBoundsOf(w: Pick<World, 'width' | 'height' | 'frontier'>): {
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
} {
  if (w.frontier) {
    return {
      minX: w.frontier.minX,
      maxX: w.frontier.maxX,
      minY: w.frontier.minY,
      maxY: w.frontier.maxY,
    };
  }
  return { minX: 0, maxX: w.width - 1, minY: 0, maxY: w.height - 1 };
}

export function inWorldBounds(w: Pick<World, 'width' | 'height' | 'frontier'>, x: number, y: number): boolean {
  if (!Number.isSafeInteger(x) || !Number.isSafeInteger(y)) return false;
  const b = worldBoundsOf(w);
  return x >= b.minX && x <= b.maxX && y >= b.minY && y <= b.maxY;
}

export function isOutsideCoreValley(w: Pick<World, 'width' | 'height'>, x: number, y: number): boolean {
  return x < 0 || x >= w.width || y < 0 || y >= w.height;
}

export function frontierRegionIndexAt(x: number, y: number): number {
  for (let i = 0; i < FRONTIER_REGIONS.length; i++) {
    const r = FRONTIER_REGIONS[i]!;
    if (x >= r.x0 && x <= r.x1 && y >= r.y0 && y <= r.y1) return i;
  }
  return -1;
}

export function frontierRegionAt(
  w: Pick<World, 'width' | 'height' | 'frontier'>,
  x: number,
  y: number,
): { id: string; name: string; outsideCore: boolean; distanceMeters?: number } | null {
  if (!w.frontier && w.width < 36) return null;
  const idx = frontierRegionIndexAt(x, y);
  if (idx >= 0) {
    const r = FRONTIER_REGIONS[idx]!;
    return { id: r.id, name: r.name, outsideCore: false };
  }
  const dx = x < 0 ? x : x >= w.width ? x - (w.width - 1) : 0;
  const dy = y < 0 ? y : y >= w.height ? y - (w.height - 1) : 0;
  const distM = Math.round(Math.hypot(x - 10, y - 5) * 3);
  const dir = ((dy < 0 ? '北' : dy > 0 ? '南' : '') + (dx < 0 ? '西' : dx > 0 ? '东' : '')) || '外';
  const h = w.frontier ? outerElevation(w.frontier.seed, x, y) : 1.0;
  const biome = h < 0.28 ? '湖湾湿地' : h > 5.2 ? '远山松岭' : '外林密境';
  return {
    id: `outer-${dir}`,
    name: `${dir}境${biome}`,
    outsideCore: true,
    distanceMeters: distM,
  };
}

// ---------------------------------------------------------------------------
// 外林 4,096×4,096 确定性地形、食源与庇护按需采样（O(1)）
// 与 Godot FrontierWorld3D._outer_elevation_m 共享同一套数学公式与水深阈值：
//   - WATER_LEVEL = -0.22m
//   - 深度不可涉水阈值 = -0.38m（留 2cm 安全余量在 Godot 阻挡线 WATER_LEVEL - 0.18 = -0.40m 之上）
//   - 浅滩渡口带 = [-0.38m, -0.05m)（河道内每隔 ~30m 自动形成连续浅砾滩，TS 与 Godot 3D 完全同步）
// ---------------------------------------------------------------------------

export const OUTER_WATER_LEVEL = -0.22;
export const OUTER_DEEP_THRESHOLD = -0.38;
export const OUTER_FORD_THRESHOLD = -0.05;
export const OUTER_BLEND_METERS = 36;

export function outerEdgeDistanceTiles(x: number, y: number): number {
  return Math.max(Math.max(-x, x - (FRONTIER_CORE_WIDTH - 1)), Math.max(-y, y - (FRONTIER_CORE_HEIGHT - 1)));
}

export function outerEdgeDistanceMeters(wx: number, wz: number): number {
  return Math.max(Math.max(-wx, wx - FRONTIER_CORE_WIDTH * 3), Math.max(-wz, wz - FRONTIER_CORE_HEIGHT * 3));
}

export function outerElevationMeters(seed: number, wx: number, wz: number): number {
  const d = outerEdgeDistanceMeters(wx, wz);
  const macro = fbm2D(seed, wx * 0.0043, wz * 0.0043, 4);
  const micro = fbm2D(seed + 53, wx * 0.021, wz * 0.021, 3);
  const rawH = 3.2 + 9.2 * macro + 0.65 * micro;
  // 贴近核心 40×20 边界 14m 内不产生湖泊洼地，14m..36m 平滑引入自然林间湖湾
  const lakeGate = smoothstep(14, OUTER_BLEND_METERS, d);
  const guarded = Math.max(rawH, 0.35);
  let h = guarded + (rawH - guarded) * lakeGate;
  // 延续旧谷南北主河道向北/向南蜿蜒进入外林，并在河道中内置周期性浅砾渡口
  if (Math.abs(wx) < 135) {
    const riverBase = 16.5 + 14.0 * smoothstep(0, 28, -wz) - 11.0 * smoothstep(60, 87, wz);
    const riverX = riverBase + 38.0 * valueNoise2D(seed + 19, 0.7, wz * 0.0045) * smoothstep(12, 105, d);
    const halfWidth = 2.5 + 1.4 * smoothstep(0.1, 0.6, micro);
    const shore = Math.abs(wx - riverX) - halfWidth;
    const fordBar = smoothstep(0.76, 0.96, Math.cos(wz * 0.21));
    const bedDepth = -1.08 + 0.84 * fordBar; // 深槽 -1.08m，浅滩渡口 -0.24m（略低于水面 -0.22m 且远高于 -0.40m 阻挡线）
    const bank = bedDepth + (0.35 - bedDepth) * smoothstep(-halfWidth, 1.8, shore) + Math.max(shore, 0) * 0.32;
    h = Math.min(h, bank);
  }
  return h;
}

export function outerElevation(seed: number, x: number, y: number): number {
  const wx = (x + 0.5) * 3;
  const wz = (y + 0.5) * 3;
  const outerH = outerElevationMeters(seed, wx, wz);
  const d = outerEdgeDistanceMeters(wx, wz);
  if (d <= 0) return outerH;
  if (d >= OUTER_BLEND_METERS) return outerH;
  // 0..36m 过渡带：河口走廊保持连续河槽高度，其余边缘从核心陆面平滑过渡
  const riverBase = 16.5 + 14.0 * smoothstep(0, 28, -wz) - 11.0 * smoothstep(60, 87, wz);
  const inRiverMouth = Math.abs(wx - riverBase) < 5.5 && (wz < 0 || wz > 60);
  const coreRef = inRiverMouth ? outerH : 0.85;
  const blend = smoothstep(0, OUTER_BLEND_METERS, d);
  return coreRef + (outerH - coreRef) * blend;
}

export function outerFooting(frontier: FrontierState, x: number, y: number): 'land' | 'ford' | 'deep' {
  const h = outerElevation(frontier.seed, x, y);
  if (h < OUTER_DEEP_THRESHOLD) return 'deep';
  if (h < OUTER_FORD_THRESHOLD) return 'ford';
  return 'land';
}

function sectorOf(x: number, y: number): { sx: number; sy: number } {
  return {
    sx: Math.floor(x / FRONTIER_SECTOR_TILES),
    sy: Math.floor(y / FRONTIER_SECTOR_TILES),
  };
}

// ---------------------------------------------------------------------------
// 全图唯一独行虎域 + 外林 48m 分区权威遭遇（鳄鱼/野猪/灰狼/黑熊/黑豹/独行虎 + 4 类险地）
// ---------------------------------------------------------------------------

function isDryClearing(frontier: FrontierState, x: number, y: number): boolean {
  if (outerEdgeDistanceTiles(x, y) < 4) return false;
  if (outerFooting(frontier, x, y) !== 'land') return false;
  const h = outerElevation(frontier.seed, x, y);
  if (h < 1.1) return false;
  for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
    if (outerFooting(frontier, x + dx, y + dy) !== 'land') return false;
  }
  return true;
}

// 按种子在距核心 3~9 分区（约 144m~430m）内确定性生成全图唯一一处独行猛虎领地，O(1) 查找不扫描全图。
export function outerTigerSite(
  world: Pick<World, 'width' | 'height' | 'frontier'>,
): FrontierEncounterSite | null {
  const frontier = world.frontier;
  if (!frontier) return null;
  for (let i = 0; i < 64; i++) {
    const angle = hashUnit(frontier.seed, i, 71, 901) * Math.PI * 2;
    const radius = 3 + hashUnit(frontier.seed, i, 71, 907) * 6;
    const sx = Math.round(Math.cos(angle) * radius);
    const sy = Math.round(Math.sin(angle) * radius);
    const baseX = sx * FRONTIER_SECTOR_TILES;
    const baseY = sy * FRONTIER_SECTOR_TILES;
    for (let j = 0; j < 10; j++) {
      const lx = 3 + Math.floor(hashUnit(frontier.seed, sx, sy, 911 + j * 13) * (FRONTIER_SECTOR_TILES - 6));
      const ly = 3 + Math.floor(hashUnit(frontier.seed, sx, sy, 919 + j * 17) * (FRONTIER_SECTOR_TILES - 6));
      const x = baseX + lx;
      const y = baseY + ly;
      if (!inWorldBounds(world, x, y)) continue;
      if (!isDryClearing(frontier, x, y)) continue;
      const axisAng = hashUnit(frontier.seed, sx, sy, 929 + j) * Math.PI * 2;
      return {
        id: `outer-tiger-${sx},${sy}`,
        sectorX: sx,
        sectorY: sy,
        kind: 'tiger',
        x,
        y,
        axisX: Math.round(Math.cos(axisAng) * 100) / 100,
        axisY: Math.round(Math.sin(axisAng) * 100) / 100,
        core: false,
      };
    }
  }
  return null;
}

export function outerEncounterSiteForSector(
  world: Pick<World, 'width' | 'height' | 'frontier'>,
  sx: number,
  sy: number,
): FrontierEncounterSite | null {
  const frontier = world.frontier;
  if (!frontier) return null;
  const tiger = outerTigerSite(world);
  if (tiger && tiger.sectorX === sx && tiger.sectorY === sy) return tiger;

  const baseX = sx * FRONTIER_SECTOR_TILES;
  const baseY = sy * FRONTIER_SECTOR_TILES;

  // 先检查是否靠近浅岸水边（优先生成鳄鱼群栖息岸点）；
  // 干燥外林坡地约 50% 分布主动追击型食肉猛兽（灰狼/黑熊/黑豹），其余分布野猪与 4 类自然险地，维持真实荒野压迫感。
  let fallback: FrontierEncounterSite | null = null;
  let hunterFallback: FrontierEncounterSite | null = null;
  const resident = Math.floor(hashUnit(frontier.seed, sx, sy, 401) * 10);
  for (let attempt = 0; attempt < 24; attempt++) {
    const lx = 3 + Math.floor(hashUnit(frontier.seed, sx, sy, 419 + attempt * 13) * (FRONTIER_SECTOR_TILES - 6));
    const ly = 3 + Math.floor(hashUnit(frontier.seed, sx, sy, 521 + attempt * 17) * (FRONTIER_SECTOR_TILES - 6));
    const x = baseX + lx;
    const y = baseY + ly;
    if (outerEdgeDistanceTiles(x, y) < 3) continue;
    if (!inWorldBounds(world, x, y)) continue;
    const f = outerFooting(frontier, x, y);
    if (f === 'deep') continue;

    // 紧邻深水的可踏岸格 -> 河岸鳄鱼群
    const waterDir = ([[1, 0], [-1, 0], [0, 1], [0, -1]] as const)
      .find(([dx, dy]) => outerFooting(frontier, x + dx, y + dy) === 'deep');
    if (waterDir) {
      return {
        id: `outer-croc-${sx},${sy}`,
        sectorX: sx,
        sectorY: sy,
        kind: 'crocodile',
        x,
        y,
        axisX: waterDir[0],
        axisY: waterDir[1],
        core: false,
      };
    }

    if (f !== 'land') continue;
    const h = outerElevation(frontier.seed, x, y);
    if (!hunterFallback && resident <= 4 && isDryClearing(frontier, x, y)) {
      const species: FrontierHunterKind = resident <= 1 ? 'wolf' : resident === 2 ? 'bear' : 'leopard';
      const ang = (Math.PI * 2 * (resident % 3)) / 3 + x * 0.37;
      hunterFallback = {
        id: `outer-${species}-${sx},${sy}`,
        sectorX: sx,
        sectorY: sy,
        kind: species,
        x,
        y,
        axisX: Math.round(Math.cos(ang) * 100) / 100,
        axisY: Math.round(Math.sin(ang) * 100) / 100,
        core: false,
      };
    }
    if (!fallback && resident >= 5) {
      let kind: FrontierEncounterKind | null = null;
      if (h < 0.75 || resident === 9) {
        kind = 'bog';
      } else if (resident === 5 && h < 8.5) {
        kind = 'boar';
      } else if (resident === 6) {
        kind = 'pit';
      } else if (resident === 7) {
        kind = 'thorn';
      } else if (resident === 8) {
        kind = 'spores';
      }
      if (kind) {
        const ang = hashUnit(frontier.seed, sx, sy, 607 + attempt) * Math.PI * 2;
        fallback = {
          id: `outer-${kind}-${sx},${sy}`,
          sectorX: sx,
          sectorY: sy,
          kind,
          x,
          y,
          axisX: Math.round(Math.cos(ang) * 100) / 100,
          axisY: Math.round(Math.sin(ang) * 100) / 100,
          core: false,
        };
      }
    }
  }
  return hunterFallback ?? fallback;
}

// ---------------------------------------------------------------------------
// 外林 48m 分区流式天然藏身所（苔岩洞 / 盘根树洞 / 垂柳密丛）与精准遮蔽判定
// ---------------------------------------------------------------------------

function refugeMetaFromElevation(h: number): { kind: FrontierRefugeKind; sanctuaryKind: 'hollow' | 'cove' | 'glade'; name: string } {
  if (h < 2.2) return { kind: 'willow', sanctuaryKind: 'cove', name: '垂柳密丛' };
  if (h > 4.6) return { kind: 'rock', sanctuaryKind: 'hollow', name: '苔岩洞' };
  return { kind: 'roots', sanctuaryKind: 'glade', name: '盘根树洞' };
}

export function outerRefugeForSector(
  world: Pick<World, 'width' | 'height' | 'frontier'>,
  sx: number,
  sy: number,
): FrontierRefugeView | null {
  const frontier = world.frontier;
  if (!frontier) return null;
  const baseX = sx * FRONTIER_SECTOR_TILES;
  const baseY = sy * FRONTIER_SECTOR_TILES;
  const encounter = outerEncounterSiteForSector(world, sx, sy);
  const hasHunter = Boolean(encounter && isFrontierHunterKind(encounter.kind));

  // 非猛兽分区约 65% 生成天然藏身所，猛兽领地旁优先在 2~4 格侧翼寻找可藏身掩体
  if (!hasHunter && hashUnit(frontier.seed, sx, sy, 89) > 0.65) {
    return null;
  }

  const fitsRefuge = (x: number, y: number, faceX: number, faceY: number): boolean => {
    if (x < baseX + 2 || x > baseX + FRONTIER_SECTOR_TILES - 3) return false;
    if (y < baseY + 2 || y > baseY + FRONTIER_SECTOR_TILES - 3) return false;
    if (outerEdgeDistanceTiles(x, y) < 3) return false;
    if (!inWorldBounds(world, x, y)) return false;
    if (outerFooting(frontier, x, y) !== 'land') return false;
    const h = outerElevation(frontier.seed, x, y);
    if (h < 0.45) return false;
    // 确保洞口前方 1 格同样可通行，避免藏身所开口朝向深水
    const frontX = x + Math.round(faceX);
    const frontY = y + Math.round(faceY);
    if (outerFooting(frontier, frontX, frontY) === 'deep') return false;
    if (encounter) {
      const d = manhattan(encounter.x, encounter.y, x, y);
      if (d < 2) return false;
      if (!hasHunter && d < 3) return false;
    }
    return true;
  };

  // 1) 猛兽领地：优先在巡逻侧翼 2~4 格处留出可触达的天然掩体（小鹿可自主决定躲入或绕开）
  if (hasHunter && encounter) {
    const orthoX = -encounter.axisY;
    const orthoY = encounter.axisX;
    const offsets = [
      [orthoX, orthoY], [-orthoX, -orthoY],
      [encounter.axisX, encounter.axisY], [-encounter.axisX, -encounter.axisY],
      [1, 1], [-1, 1], [1, -1], [-1, -1],
    ] as const;
    for (const distTiles of [2, 3, 4]) {
      for (const [ox, oy] of offsets) {
        const len = Math.hypot(ox, oy) || 1;
        const ux = ox / len;
        const uy = oy / len;
        const rx = Math.round(encounter.x + ux * distTiles);
        const ry = Math.round(encounter.y + uy * distTiles);
        // 洞口朝向开阔侧（背离猛兽或侧斜），便于小鹿顺势钻入
        const faceX = Math.round(ux * 100) / 100;
        const faceY = Math.round(uy * 100) / 100;
        if (!fitsRefuge(rx, ry, faceX, faceY)) continue;
        const meta = refugeMetaFromElevation(outerElevation(frontier.seed, rx, ry));
        return {
          id: `outer-refuge-${sx},${sy}`,
          sectorX: sx,
          sectorY: sy,
          kind: meta.kind,
          sanctuaryKind: meta.sanctuaryKind,
          name: meta.name,
          x: rx,
          y: ry,
          faceX,
          faceY,
          nearHunter: true,
        };
      }
    }
  }

  // 2) 常规外林分区：按确定性哈希落点
  for (let attempt = 0; attempt < 16; attempt++) {
    const lx = 2 + Math.floor(hashUnit(frontier.seed, sx, sy, 101 + attempt * 7) * (FRONTIER_SECTOR_TILES - 4));
    const ly = 2 + Math.floor(hashUnit(frontier.seed, sx, sy, 203 + attempt * 11) * (FRONTIER_SECTOR_TILES - 4));
    const x = baseX + lx;
    const y = baseY + ly;
    const ang = hashUnit(frontier.seed, sx, sy, 251 + attempt * 5) * Math.PI * 2;
    const faceX = Math.round(Math.cos(ang) * 100) / 100;
    const faceY = Math.round(Math.sin(ang) * 100) / 100;
    if (!fitsRefuge(x, y, faceX, faceY)) continue;
    const meta = refugeMetaFromElevation(outerElevation(frontier.seed, x, y));
    return {
      id: `outer-refuge-${sx},${sy}`,
      sectorX: sx,
      sectorY: sy,
      kind: meta.kind,
      sanctuaryKind: meta.sanctuaryKind,
      name: meta.name,
      x,
      y,
      faceX,
      faceY,
      nearHunter: hasHunter,
    };
  }
  return null;
}

export function outerRefugeAt(
  world: Pick<World, 'width' | 'height' | 'frontier'>,
  x: number,
  y: number,
): FrontierRefugeView | null {
  if (!world.frontier || !isOutsideCoreValley(world, x, y)) return null;
  const { sx, sy } = sectorOf(x, y);
  const refuge = outerRefugeForSector(world, sx, sy);
  return refuge && refuge.x === x && refuge.y === y ? refuge : null;
}

export function outerSanctuaryAt(world: Pick<World, 'width' | 'height' | 'frontier'>, x: number, y: number): boolean {
  if (!world.frontier || !isOutsideCoreValley(world, x, y)) return false;
  const { sx, sy } = sectorOf(x, y);
  for (let dy = -1; dy <= 1; dy++) {
    for (let dx = -1; dx <= 1; dx++) {
      const s = outerRefugeForSector(world, sx + dx, sy + dy);
      if (s && manhattan(s.x, s.y, x, y) <= 1) return true;
    }
  }
  return false;
}

// 精准藏身遮蔽判定（对齐 docs/forest-frontier-3d.md）：
// 只有实际踏入天然藏身所内部格（苔岩洞 / 盘根树洞 / 垂柳密丛、核心庇护所中心或林间小屋格），才触发对捕食者的遮蔽；
// 站在洞口外或岩壁外侧不生效，离开藏身格即刻解除遮蔽。
export function isConcealedInRefugeAt(
  world: Pick<World, 'width' | 'height' | 'places' | 'frontier'>,
  x: number,
  y: number,
): { concealed: boolean; name: string | null; kind: FrontierRefugeKind | 'cottage' | 'sanctuary' | null } {
  const exactCore = world.places.find(p => p.x === x && p.y === y);
  if (exactCore) {
    if (/小屋$|木屋$|住所$/.test(exactCore.name)) {
      return { concealed: true, name: exactCore.name, kind: 'cottage' };
    }
    if (exactCore.sanctuary) {
      return { concealed: true, name: exactCore.name, kind: 'sanctuary' };
    }
  }
  const outer = outerRefugeAt(world, x, y);
  if (outer) {
    return { concealed: true, name: outer.name, kind: outer.kind };
  }
  return { concealed: false, name: null, kind: null };
}

export function buildFrontierRefugeViews(
  world: Pick<World, 'width' | 'height' | 'frontier'>,
  centerX: number,
  centerY: number,
  radiusSectors = 2,
): FrontierRefugeView[] {
  if (!world.frontier) return [];
  const { sx, sy } = sectorOf(centerX, centerY);
  const views: FrontierRefugeView[] = [];
  for (let dy = -radiusSectors; dy <= radiusSectors; dy++) {
    for (let dx = -radiusSectors; dx <= radiusSectors; dx++) {
      const r = outerRefugeForSector(world, sx + dx, sy + dy);
      if (r) views.push(r);
    }
  }
  return views;
}

// 核心 40×20 外围三片区（下游河湾 / 风口山脊 / 背阴松林）固定权威野兽点：
// 让小鹿不用走出几百米，在向东/向南出谷的第一阶段就能真实遭遇鳄鱼群与野猪一家。
export function coreFrontierFaunaSites(world: Pick<World, 'width' | 'height' | 'places' | 'frontier'>): FrontierEncounterSite[] {
  if (!world.frontier && world.width < 36) return [];
  const seed = world.frontier?.seed ?? 2038;
  const river = channel(world);
  const streamX = river?.x ?? 5;
  const blocked = (x: number, y: number) =>
    x < 0 || x >= world.width || y < 0 || y >= world.height
    || footing(world, x, y) === 'deep'
    || world.places.some(p => (p.x === x && p.y === y) || (p.sanctuary && manhattan(p.x, p.y, x, y) <= p.sanctuary.radius + 1));

  const sites: FrontierEncounterSite[] = [];
  // 1) 下游河湾（y = 10..18）紧邻溪流岸边放置 2 处鳄鱼群（避开 y=13 南湾涉水滩）
  const crocYs = [11, 16];
  for (let i = 0; i < crocYs.length; i++) {
    const cy = crocYs[i]!;
    const side = (hashInts(seed, i, 701) % 2 === 0) ? 1 : -1;
    const candidates = [
      { x: streamX + side, y: cy, axisX: -side, axisY: 0 },
      { x: streamX - side, y: cy, axisX: side, axisY: 0 },
      { x: streamX + side, y: cy + 1, axisX: -side, axisY: 0 },
      { x: streamX - side, y: cy - 1, axisX: side, axisY: 0 },
    ];
    const picked = candidates.find(c => !blocked(c.x, c.y) && c.y >= 10 && c.y <= 18 && Math.abs(c.y - 13) >= 1);
    if (picked) {
      sites.push({
        id: `core-croc-${i + 1}`,
        sectorX: Math.floor(picked.x / FRONTIER_SECTOR_TILES),
        sectorY: Math.floor(picked.y / FRONTIER_SECTOR_TILES),
        kind: 'crocodile',
        x: picked.x,
        y: picked.y,
        axisX: picked.axisX,
        axisY: picked.axisY,
        core: true,
      });
    }
  }

  // 2) 风口山脊与背阴松林空地各放置 1 处野猪一家（1 成年 + 2 幼崽）
  const boarRegions = [FRONTIER_REGIONS[1]!, FRONTIER_REGIONS[3]!];
  for (let i = 0; i < boarRegions.length; i++) {
    const reg = boarRegions[i]!;
    const cx = Math.floor((reg.x0 + reg.x1) / 2);
    const cy = Math.floor((reg.y0 + reg.y1) / 2);
    let chosen: { x: number; y: number } | null = null;
    for (let attempt = 0; attempt < 24; attempt++) {
      const bx = reg.x0 + 2 + Math.floor(hashUnit(seed, i, attempt, 809) * Math.max(1, reg.x1 - reg.x0 - 4));
      const by = reg.y0 + 2 + Math.floor(hashUnit(seed, i, attempt, 821) * Math.max(1, reg.y1 - reg.y0 - 4));
      if (!blocked(bx, by) && manhattan(bx, by, cx, cy) <= 7) {
        chosen = { x: bx, y: by };
        break;
      }
    }
    if (chosen) {
      sites.push({
        id: `core-boar-${i + 1}`,
        sectorX: Math.floor(chosen.x / FRONTIER_SECTOR_TILES),
        sectorY: Math.floor(chosen.y / FRONTIER_SECTOR_TILES),
        kind: 'boar',
        x: chosen.x,
        y: chosen.y,
        axisX: i === 0 ? -1 : 0,
        axisY: i === 0 ? 0 : -1,
        core: true,
      });
    }
  }
  return sites;
}

export function nearbyFrontierEncounters(
  world: Pick<World, 'width' | 'height' | 'places' | 'frontier'>,
  centerX: number,
  centerY: number,
  radiusSectors = 1,
): FrontierEncounterSite[] {
  if (!world.frontier && world.width < 36) return [];
  const results: FrontierEncounterSite[] = [];
  const seen = new Set<string>();
  const maxDist = (radiusSectors + 1) * FRONTIER_SECTOR_TILES + 8;

  for (const s of coreFrontierFaunaSites(world)) {
    if (manhattan(s.x, s.y, centerX, centerY) <= maxDist) {
      results.push(s);
      seen.add(s.id);
    }
  }

  if (world.frontier) {
    const { sx, sy } = sectorOf(centerX, centerY);
    for (let dy = -radiusSectors; dy <= radiusSectors; dy++) {
      for (let dx = -radiusSectors; dx <= radiusSectors; dx++) {
        const site = outerEncounterSiteForSector(world, sx + dx, sy + dy);
        if (site && !seen.has(site.id)) {
          results.push(site);
          seen.add(site.id);
        }
      }
    }
  }
  return results;
}

// ---------------------------------------------------------------------------
// 统一地点查询：核心区查 world.places，外林 151 km² 按需流式解析（食源 / 庇护 / 4 类险地）
// ---------------------------------------------------------------------------

function outerHazardSpec(kind: FrontierHazardKind): { name: string; hazard: { hunger: number; energy: number; health?: number } } {
  switch (kind) {
    case 'pit':
      return { name: '覆叶陷坑', hazard: { hunger: 2, energy: 11, health: 3 } };
    case 'thorn':
      return { name: '缠绕荆棘丛', hazard: { hunger: 2, energy: 5, health: 3 } };
    case 'spores':
      return { name: '林下斑点菌', hazard: { hunger: 3, energy: 9, health: 2 } };
    case 'bog':
      return { name: '低地泥沼', hazard: { hunger: 3, energy: 12 } };
  }
}

export function outerPlaceAt(
  world: Pick<World, 'width' | 'height' | 'places' | 'frontier' | 'tick' | 'clockEcoTicks' | 'environment' | 'worldTimeMinutes'>,
  x: number,
  y: number,
  ecoTick?: number,
): Place | null {
  const frontier = world.frontier;
  if (!frontier || !isOutsideCoreValley(world, x, y) || !inWorldBounds(world, x, y)) return null;
  if (outerFooting(frontier, x, y) === 'deep') return null;
  const tickNow = ecoTick ?? (world.clockEcoTicks ?? world.tick);
  const { sx, sy } = sectorOf(x, y);

  // 1) 外林流式天然藏身所（苔岩洞 / 盘根树洞 / 垂柳密丛，无食物，进入内部格可遮蔽捕食者）
  const sanct = outerRefugeForSector(world, sx, sy);
  if (sanct && sanct.x === x && sanct.y === y) {
    return {
      x,
      y,
      name: sanct.name,
      food: 0,
      capacity: 0,
      sanctuary: { radius: 1, kind: sanct.sanctuaryKind },
    };
  }

  // 2) 外林 48m 区块中的四类自然险地（pit / thorn / spores / bog）
  const encounter = outerEncounterSiteForSector(world, sx, sy);
  if (encounter && encounter.x === x && encounter.y === y && !isFrontierFaunaKind(encounter.kind)) {
    const cooldownUntil = frontier.encounterCooldowns?.[encounter.id] ?? 0;
    const spec = outerHazardSpec(encounter.kind);
    const active = tickNow >= cooldownUntil;
    return {
      x,
      y,
      name: spec.name,
      food: 0,
      capacity: 0,
      hazardKind: encounter.kind,
      ...(active ? { hazard: spec.hazard } : {}),
    };
  }

  // 3) 外林 15m×15m（5×5 格）地被分块中的野生食源（与 Godot 16m 外林果丛一致）
  const cx = Math.floor(x / FRONTIER_COVER_TILES);
  const cy = Math.floor(y / FRONTIER_COVER_TILES);
  // 约 62% 的 5×5 外林地被块长有野生果丛/冬芽/橡果，绝不落在天然庇护 1 格范围内
  if (hashUnit(frontier.seed, cx, cy, 307) > 0.62) return null;
  const fx = cx * FRONTIER_COVER_TILES + Math.floor(hashUnit(frontier.seed, cx, cy, 311) * FRONTIER_COVER_TILES);
  const fy = cy * FRONTIER_COVER_TILES + Math.floor(hashUnit(frontier.seed, cx, cy, 317) * FRONTIER_COVER_TILES);
  if (fx !== x || fy !== y) return null;
  if (outerEdgeDistanceTiles(x, y) < 2) return null;
  if (outerSanctuaryAt(world, x, y)) return null;

  const h = outerElevation(frontier.seed, x, y);
  const roll = hashUnit(frontier.seed, cx, cy, 331);
  const foodKind: Place['foodKind'] = h < 0.85
    ? 'spring_sprout'
    : h > 5.0 || roll < 0.25
      ? 'winter_forage'
      : roll < 0.55
        ? 'autumn_nut'
        : 'summer_berry';
  const name = foodKind === 'winter_forage'
    ? '远坡冬芽丛'
    : foodKind === 'autumn_nut'
      ? '外林橡果坡'
      : foodKind === 'spring_sprout'
        ? '远岸嫩芽丛'
        : '外林野莓丛';

  const k = posKey(x, y);
  const restUntil = frontier.harvested?.[k];
  const season = world.environment?.season;
  const winterDormant = season === 'winter' && foodKind !== 'winter_forage';
  const recovering = restUntil !== undefined && tickNow < restUntil;
  return {
    x,
    y,
    name,
    capacity: 2,
    food: (recovering || winterDormant) ? 0 : 2,
    foodKind,
    foodRegrowEveryTicks: OUTER_FORAGE_RECOVERY_TICKS,
    ...(recovering ? { restUntilTick: restUntil } : {}),
  };
}

export function resolvePlaceAt(
  world: Pick<World, 'width' | 'height' | 'places' | 'frontier' | 'tick' | 'clockEcoTicks' | 'environment' | 'worldTimeMinutes'>,
  x: number,
  y: number,
  ecoTick?: number,
): Place | undefined {
  const core = world.places.find(p => p.x === x && p.y === y);
  if (core) return core;
  return outerPlaceAt(world, x, y, ecoTick) ?? undefined;
}

export function markOuterForageHarvested(world: World, x: number, y: number, ecoTick: number): void {
  if (!world.frontier) return;
  const harvested: Record<string, number> = { ...(world.frontier.harvested ?? {}) };
  for (const [k, until] of Object.entries(harvested)) {
    if (until <= ecoTick) delete harvested[k];
  }
  harvested[posKey(x, y)] = ecoTick + OUTER_FORAGE_RECOVERY_TICKS;
  world.frontier.harvested = harvested;
}

export function markFrontierPitTriggered(world: World, x: number, y: number, ecoTick: number): void {
  if (!world.frontier) return;
  const { sx, sy } = sectorOf(x, y);
  const site = outerEncounterSiteForSector(world, sx, sy);
  const id = (site && site.x === x && site.y === y && site.kind === 'pit')
    ? site.id
    : `core-pit-${x},${y}`;
  const cooldowns: Record<string, number> = { ...(world.frontier.encounterCooldowns ?? {}) };
  for (const [k, until] of Object.entries(cooldowns)) {
    if (until <= ecoTick) delete cooldowns[k];
  }
  cooldowns[id] = ecoTick + FRONTIER_PIT_COOLDOWN_TICKS;
  world.frontier.encounterCooldowns = cooldowns;
}

export function isPitOnCooldown(world: Pick<World, 'frontier' | 'tick' | 'clockEcoTicks'>, x: number, y: number): boolean {
  if (!world.frontier?.encounterCooldowns) return false;
  const ecoTick = world.clockEcoTicks ?? world.tick;
  const until = world.frontier.encounterCooldowns[`core-pit-${x},${y}`];
  return until !== undefined && ecoTick < until;
}

// ---------------------------------------------------------------------------
// 鳄鱼、野猪、灰狼、黑熊、黑豹、独行虎的主动追击、纯感官预警、天然藏身遮蔽与实时脉冲演算
// ---------------------------------------------------------------------------

type FaunaBehavior = {
  noticeRange: number;
  chaseLeash: number;
  strikeReach: number;
  energy: number;
  health: number;
  cooldown: number;
  pursues: boolean;
};

function faunaBehavior(kind: FrontierFaunaKind, env: ReturnType<typeof environmentOf>): FaunaBehavior {
  switch (kind) {
    case 'crocodile':
      return { noticeRange: 3, chaseLeash: 2, strikeReach: 1, energy: CROCODILE_STRIKE_ENERGY, health: CROCODILE_STRIKE_HEALTH, cooldown: 9, pursues: true };
    case 'boar':
      return { noticeRange: 2, chaseLeash: 1, strikeReach: 1, energy: BOAR_STRIKE_ENERGY, health: BOAR_STRIKE_HEALTH, cooldown: 8, pursues: false };
    case 'wolf':
      return { noticeRange: 5, chaseLeash: 7, strikeReach: 1, energy: WOLF_STRIKE_ENERGY, health: WOLF_STRIKE_HEALTH, cooldown: 7, pursues: true };
    case 'bear':
      return { noticeRange: 4, chaseLeash: 4, strikeReach: 1, energy: BEAR_STRIKE_ENERGY, health: BEAR_STRIKE_HEALTH, cooldown: 9, pursues: true };
    case 'leopard':
      // 昼伏夜猎：夜晚警戒 6 格、强追 8 格、2 格跃扑；白天在 3 格内被惊扰也会暴起追扑（绝不任小鹿贴脸！）
      return env.daylight === 'day'
        ? { noticeRange: 2, chaseLeash: 4, strikeReach: 1, energy: LEOPARD_STRIKE_ENERGY, health: LEOPARD_STRIKE_HEALTH, cooldown: 8, pursues: true }
        : { noticeRange: 6, chaseLeash: 8, strikeReach: 2, energy: LEOPARD_STRIKE_ENERGY, health: LEOPARD_STRIKE_HEALTH, cooldown: 7, pursues: true };
    case 'tiger':
      return { noticeRange: 6, chaseLeash: 9, strikeReach: 2, energy: TIGER_STRIKE_ENERGY, health: TIGER_STRIKE_HEALTH, cooldown: 8, pursues: true };
  }
}

function isFaunaDormant(kind: FrontierFaunaKind, env: ReturnType<typeof environmentOf>, distToDeer?: number): boolean {
  if (kind === 'crocodile' && env.season === 'winter') return true;
  // 黑豹白天在 >2 格处伏低休眠，但若小鹿径直贴近至 <=2 格（6 米内），立刻惊醒护猎并发动追扑！
  if (kind === 'leopard' && env.daylight === 'day') {
    if (distToDeer === undefined) return true;
    return distToDeer > 2;
  }
  return false;
}

const STRIKE_DESC: Record<FrontierFaunaKind, [string, string]> = {
  crocodile: ['河岸领头鳄鱼猛然短扑咬伤', '遭鳄鱼重创，倒在河岸边'],
  boar: ['护幼的成年野猪猛冲顶撞', '遭野猪撞伤要害，倒在林间'],
  wolf: ['巡逻灰狼疾步追上撕咬', '遭灰狼扑杀，倒在林间'],
  bear: ['亚洲黑熊暴起冲撞重拍', '遭黑熊拍击重创，倒在林间'],
  leopard: ['黑豹凌厉跃扑撕咬', '遭黑豹扑杀，倒在林间'],
  tiger: ['独行猛虎腾空重扑咬伤', '遭猛虎扑杀，倒在林间'],
};

function stepPursuerToward(
  world: World,
  curX: number,
  curY: number,
  targetX: number,
  targetY: number,
  homeX: number,
  homeY: number,
  maxLeash: number,
  kind: FrontierFaunaKind,
): { x: number; y: number } {
  const curDist = manhattan(curX, curY, targetX, targetY);
  if (curDist <= 1) return { x: curX, y: curY };
  const dirs: readonly [number, number][] = [[1, 0], [-1, 0], [0, 1], [0, -1]];
  let best: { x: number; y: number; d: number } | null = null;
  for (const [dx, dy] of dirs) {
    const nx = curX + dx;
    const ny = curY + dy;
    if (!inWorldBounds(world, nx, ny)) continue;
    if (manhattan(nx, ny, homeX, homeY) > maxLeash) continue;
    const foot = footing(world, nx, ny);
    if (kind === 'crocodile' ? (foot === 'deep' && manhattan(nx, ny, homeX, homeY) > 1) : foot === 'deep') continue;
    if (isConcealedInRefugeAt(world, nx, ny).concealed) continue;
    const nd = manhattan(nx, ny, targetX, targetY);
    if (nd < curDist && (!best || nd < best.d)) {
      best = { x: nx, y: ny, d: nd };
    }
  }
  return best ? { x: best.x, y: best.y } : { x: curX, y: curY };
}

function collectCandidateFauna(world: World): Array<FrontierEncounterSite & { liveX: number; liveY: number; wasAlerted: boolean; sinceTick: number }> {
  const activeMap = new Map<string, FrontierActiveEncounter>();
  for (const enc of world.frontier?.activeEncounters ?? []) {
    activeMap.set(enc.id, enc);
  }
  const seen = new Set<string>();
  const list: Array<FrontierEncounterSite & { liveX: number; liveY: number; wasAlerted: boolean; sinceTick: number }> = [];

  for (const site of nearbyFrontierEncounters(world, world.agent.x, world.agent.y, 1)) {
    if (!isFrontierFaunaKind(site.kind)) continue;
    seen.add(site.id);
    const prev = activeMap.get(site.id);
    list.push({
      ...site,
      liveX: prev ? prev.x : site.x,
      liveY: prev ? prev.y : site.y,
      wasAlerted: prev?.state === 'alert',
      sinceTick: prev?.sinceTick ?? world.tick,
    });
  }
  // 保留跨出原分区边界仍在追击中的猛兽，避免跨 48m 线瞬间凭空消失
  for (const prev of activeMap.values()) {
    if (seen.has(prev.id) || !isFrontierFaunaKind(prev.kind)) continue;
    list.push({
      id: prev.id,
      sectorX: Math.floor(prev.homeX / FRONTIER_SECTOR_TILES),
      sectorY: Math.floor(prev.homeY / FRONTIER_SECTOR_TILES),
      kind: prev.kind,
      x: prev.homeX,
      y: prev.homeY,
      axisX: prev.axisX,
      axisY: prev.axisY,
      core: false,
      liveX: prev.x,
      liveY: prev.y,
      wasAlerted: prev.state === 'alert',
      sinceTick: prev.sinceTick,
    });
  }
  return list;
}

export function frontierWildlifeCues(world: World, life: LifeSettings): string[] {
  if (!world.frontier && world.width < 36) return [];
  if (life.predators === 0) return [];
  const env = environmentOf(world);
  const ecoTick = ecoTickOf(world);
  const cooldowns = world.frontier?.encounterCooldowns ?? {};
  const cues: string[] = [];
  const candidates = collectCandidateFauna(world);
  const conceal = isConcealedInRefugeAt(world, world.agent.x, world.agent.y);
  let hasNearbyPredator = false;

  for (const site of candidates) {
    if ((cooldowns[site.id] ?? 0) > ecoTick) continue;
    const pos = { x: site.liveX, y: site.liveY };
    const d = manhattan(world.agent.x, world.agent.y, pos.x, pos.y);
    const beh = faunaBehavior(site.kind, env);
    const cueRange = site.kind === 'leopard' && env.daylight === 'day' ? 4 : beh.noticeRange + 1;
    if (d > cueRange) continue;
    const dir = cardinalBearing(world.agent, pos);

    if (site.kind === 'crocodile') {
      if (env.season === 'winter') continue;
      hasNearbyPredator = true;
      if (d <= 2) {
        cues.push(`目击：${dir}浅岸有鳄鱼群露出背脊，领头鳄鱼微张颚口、尾鳍拍水`);
      } else {
        cues.push(`听见：${dir}浅岸芦苇丛旁传来沉重的拍水声`);
      }
    } else if (site.kind === 'boar') {
      hasNearbyPredator = true;
      if (d <= 2) {
        cues.push(`目击：${dir}成年野猪护着两只条纹幼崽低头蓄势`);
      } else {
        cues.push(`听见：${dir}林间传来野猪低沉哼叫与踩踏枯枝声`);
      }
    } else if (site.kind === 'wolf') {
      hasNearbyPredator = true;
      if (d <= 3) {
        cues.push(`目击：${dir}有灰狼压低前身朝这边逼近`);
      } else {
        cues.push(`听见与嗅觉：${dir}草丛里传来急促脚步与浓烈狼膻味`);
      }
    } else if (site.kind === 'bear') {
      hasNearbyPredator = true;
      if (d <= 3) {
        cues.push(`目击：${dir}高大亚洲黑熊直立起身发出低沉咆哮`);
      } else {
        cues.push(`嗅觉与听觉：${dir}飘来浓重黑熊体味与折枝闷响`);
      }
    } else if (site.kind === 'leopard') {
      if (env.daylight === 'day' && d > 2 && !site.wasAlerted) {
        cues.push(`嗅觉：${dir}灌木深处隐约有一道伏低不动的黑豹影迹`);
        continue;
      }
      hasNearbyPredator = true;
      if (d <= 3) {
        cues.push(`目击：${dir}黑豹低伏潜行、目光锁定这边并步步逼近`);
      } else {
        cues.push(`嗅觉：${dir}传来锋利的豹类腥气与林影轻响`);
      }
    } else if (site.kind === 'tiger') {
      hasNearbyPredator = true;
      if (d <= 3) {
        cues.push(`目击：${dir}独行猛虎低吼逼近、肩背弓起`);
      } else {
        cues.push(`嗅觉与听觉：${dir}林谷传来震颤的虎啸与浓烈猛兽气味`);
      }
    }
  }

  if (conceal.concealed && conceal.name && hasNearbyPredator) {
    cues.push(`环境：你正身处${conceal.name}内部，四周被天然岩木或枝叶遮挡`);
  } else if (hasNearbyPredator && world.frontier) {
    const nearRefuges = buildFrontierRefugeViews(world, world.agent.x, world.agent.y, 1)
      .filter(r => {
        const rd = manhattan(world.agent.x, world.agent.y, r.x, r.y);
        return rd >= 1 && rd <= 4;
      })
      .sort((a, b) => manhattan(world.agent.x, world.agent.y, a.x, a.y) - manhattan(world.agent.x, world.agent.y, b.x, b.y));
    if (nearRefuges[0]) {
      const r = nearRefuges[0];
      cues.push(`目击：${cardinalBearing(world.agent, r)}近处有一处${r.name}`);
    }
  }
  return cues;
}

export function isFrontierFaunaThreat(world: World, life: LifeSettings): { urgent: boolean; early: boolean } {
  if ((!world.frontier && world.width < 36) || life.predators === 0) return { urgent: false, early: false };
  if (isConcealedInRefugeAt(world, world.agent.x, world.agent.y).concealed) {
    return { urgent: false, early: false };
  }
  const env = environmentOf(world);
  const ecoTick = ecoTickOf(world);
  const cooldowns = world.frontier?.encounterCooldowns ?? {};
  let urgent = false;
  let early = false;
  for (const site of collectCandidateFauna(world)) {
    if ((cooldowns[site.id] ?? 0) > ecoTick) continue;
    const d = manhattan(world.agent.x, world.agent.y, site.liveX, site.liveY);
    if (!site.wasAlerted && isFaunaDormant(site.kind, env, d)) continue;
    const beh = faunaBehavior(site.kind, env);
    if (d <= Math.min(beh.noticeRange, 4) || (site.wasAlerted && d <= beh.noticeRange)) {
      urgent = true;
      early = true;
    } else if (d <= beh.noticeRange + 1) {
      early = true;
    }
  }
  return { urgent, early };
}

export function advanceFrontierFauna(
  old: World,
  next: World,
  effects: EventEffects,
  life: LifeSettings,
): string {
  if (!next.frontier && next.width < 36) return '';
  if (life.predators === 0 || next.dead) return '';
  const ecoTick = ecoTickOf(next);
  const env = environmentOf(next);

  // 清理过期稀疏表，防止长期运行后内存或 JSON 膨胀
  if (next.frontier?.harvested) {
    for (const [k, until] of Object.entries(next.frontier.harvested)) {
      if (until <= ecoTick) delete next.frontier.harvested[k];
    }
    if (!Object.keys(next.frontier.harvested).length) delete next.frontier.harvested;
  }
  const cooldowns: Record<string, number> = { ...(next.frontier?.encounterCooldowns ?? {}) };
  for (const [k, until] of Object.entries(cooldowns)) {
    if (until <= ecoTick) delete cooldowns[k];
  }

  const nextActive: FrontierActiveEncounter[] = [];
  // 精准遮蔽判定：只有真正进入天然藏身所/庇护所/小屋内部格，才能遮蔽捕食者；站在洞外不生效。
  const deerConcealed = isConcealedInRefugeAt(next, next.agent.x, next.agent.y).concealed;
  const candidates = collectCandidateFauna(old);
  let outcomeNote = '';

  for (const site of candidates) {
    if ((cooldowns[site.id] ?? 0) > ecoTick) continue;

    let curX = site.liveX;
    let curY = site.liveY;
    const distBeforeChase = manhattan(next.agent.x, next.agent.y, curX, curY);
    const homeDist = manhattan(next.agent.x, next.agent.y, site.x, site.y);
    if (!site.wasAlerted && isFaunaDormant(site.kind, env, distBeforeChase)) continue;

    const beh = faunaBehavior(site.kind, env);
    const engaged = site.wasAlerted
      ? (homeDist <= beh.chaseLeash + 1 && distBeforeChase <= beh.noticeRange + 2)
      : (distBeforeChase <= beh.noticeRange);
    if (!engaged) continue;

    // 藏身于天然掩体中：捕食者失去目标放弃追击
    if (deerConcealed) continue;

    // 主动追击：若小鹿已在警戒范围内且距离大于扑击半径，食肉猛兽主动追近 1 格（黑熊仅在小鹿闯入 <=3 格才冲锋追击）
    const bearCommitted = site.kind !== 'bear' || distBeforeChase <= 3 || site.wasAlerted;
    if (beh.pursues && bearCommitted && distBeforeChase > beh.strikeReach) {
      const moved = stepPursuerToward(next, curX, curY, next.agent.x, next.agent.y, site.x, site.y, beh.chaseLeash, site.kind);
      curX = moved.x;
      curY = moved.y;
    }

    const distNow = manhattan(next.agent.x, next.agent.y, curX, curY);
    const shouldStrike = !next.dead && !effects.frontierFauna && (
      distNow === 0 || (site.wasAlerted && distNow <= beh.strikeReach)
    );

    if (shouldStrike) {
      const energyLoss = Math.min(next.agent.energy, beh.energy);
      const hpBefore = next.agent.health ?? 100;
      const healthLoss = Math.min(hpBefore, beh.health);
      next.agent.energy -= energyLoss;
      next.agent.health = hpBefore - healthLoss;
      effects.frontierFauna = {
        id: site.id,
        kind: site.kind,
        x: curX,
        y: curY,
        energyLoss,
        healthLoss,
      };
      next.startledUntilTick = next.tick + 3;
      cooldowns[site.id] = ecoTick + beh.cooldown;
      nextActive.push({
        id: site.id,
        kind: site.kind,
        state: 'lunge',
        x: curX,
        y: curY,
        homeX: site.x,
        homeY: site.y,
        axisX: site.axisX,
        axisY: site.axisY,
        sinceTick: next.tick,
      });
      if ((next.agent.health ?? 100) <= 0) {
        next.dead = true;
      }
      const [hitText, deadText] = STRIKE_DESC[site.kind];
      outcomeNote += `（${hitText}，精力-${energyLoss}，健康-${healthLoss}）`
        + (next.dead ? `；${deadText}` : '');
    } else {
      nextActive.push({
        id: site.id,
        kind: site.kind,
        state: 'alert',
        x: curX,
        y: curY,
        homeX: site.x,
        homeY: site.y,
        axisX: site.axisX,
        axisY: site.axisY,
        sinceTick: site.wasAlerted ? site.sinceTick : next.tick,
      });
    }
  }

  if (next.frontier) {
    if (Object.keys(cooldowns).length) next.frontier.encounterCooldowns = cooldowns;
    else delete next.frontier.encounterCooldowns;
    if (nextActive.length) next.frontier.activeEncounters = nextActive;
    else delete next.frontier.activeEncounters;
  }
  return outcomeNote;
}

export type FrontierPulseResult = {
  changed: boolean;
  world: World;
  hit?: { kind: 'pounce'; species: FrontierFaunaKind; energyLoss: number; healthLoss: number };
  outcome?: string;
};

// 实时外林猛兽脉冲（与旧林山猫 pulse 对等）：
// 在小鹿思考停顿期间（每 ~1.4s），近处已察觉小鹿的灰狼/黑熊/黑豹/猛虎/鳄鱼/野猪会真实逼近 1 格并在扑击距离内发动实时扑咬！
// 若小鹿已伏入天然藏身所（苔岩洞/盘根树洞/垂柳密丛），实时脉冲立即失去目标并放弃追击。
export function advanceFrontierFaunaPulse(world: World, life: LifeSettings): FrontierPulseResult {
  if ((!world.frontier && world.width < 36) || life.predators === 0 || world.dead) {
    return { changed: false, world };
  }
  const env = environmentOf(world);
  const ecoTick = ecoTickOf(world);
  const cooldowns: Record<string, number> = { ...(world.frontier?.encounterCooldowns ?? {}) };
  const deerConcealed = isConcealedInRefugeAt(world, world.agent.x, world.agent.y).concealed;
  const candidates = collectCandidateFauna(world);

  // 若已藏身于掩体且仍有活跃追击者，立即清掉追击锁定
  if (deerConcealed) {
    if (!world.frontier?.activeEncounters?.length) return { changed: false, world };
    const next = structuredClone(world);
    if (next.frontier) delete next.frontier.activeEncounters;
    return { changed: true, world: next };
  }

  // 挑出距离最近、处于活跃警戒范围且不在冷却期的外林捕食者推进 1 次实时动作
  const activeCandidates = candidates
    .filter(c => (cooldowns[c.id] ?? 0) <= ecoTick)
    .map(c => ({ site: c, d: manhattan(world.agent.x, world.agent.y, c.liveX, c.liveY), beh: faunaBehavior(c.kind, env) }))
    .filter(({ site, d, beh }) => {
      if (!site.wasAlerted && isFaunaDormant(site.kind, env, d)) return false;
      const homeD = manhattan(world.agent.x, world.agent.y, site.x, site.y);
      return site.wasAlerted ? (homeD <= beh.chaseLeash && d <= beh.noticeRange + 1) : (d <= beh.noticeRange);
    })
    .sort((a, b) => a.d - b.d);

  if (!activeCandidates.length) return { changed: false, world };

  const { site, d: distBefore, beh } = activeCandidates[0]!;
  // 黑熊在 4 格处只低吼示警不主动远冲，进入 <=3 格才开始冲锋脉冲
  if (site.kind === 'bear' && !site.wasAlerted && distBefore > 3) {
    return { changed: false, world };
  }

  const next = structuredClone(world);
  const nextActive: FrontierActiveEncounter[] = (next.frontier?.activeEncounters ?? []).filter(e => e.id !== site.id);
  let curX = site.liveX;
  let curY = site.liveY;

  if (!site.wasAlerted) {
    // 首次发现：先警戒并逼近 1 格给小鹿反应窗口（不直接零预警秒咬）
    if (distBefore > beh.strikeReach) {
      const moved = stepPursuerToward(next, curX, curY, next.agent.x, next.agent.y, site.x, site.y, beh.chaseLeash, site.kind);
      curX = moved.x;
      curY = moved.y;
    }
    nextActive.push({
      id: site.id,
      kind: site.kind,
      state: 'alert',
      x: curX,
      y: curY,
      homeX: site.x,
      homeY: site.y,
      axisX: site.axisX,
      axisY: site.axisY,
      sinceTick: next.tick,
    });
    if (next.frontier) next.frontier.activeEncounters = nextActive;
    return { changed: true, world: next };
  }

  // 已处于警戒追击态：若尚未到扑击距离先再逼近 1 格；已在扑击距离内则趁思考间隙发动实时扑咬！
  if (distBefore > beh.strikeReach) {
    const moved = stepPursuerToward(next, curX, curY, next.agent.x, next.agent.y, site.x, site.y, beh.chaseLeash, site.kind);
    if (moved.x === curX && moved.y === curY) return { changed: false, world };
    curX = moved.x;
    curY = moved.y;
    nextActive.push({
      id: site.id,
      kind: site.kind,
      state: 'alert',
      x: curX,
      y: curY,
      homeX: site.x,
      homeY: site.y,
      axisX: site.axisX,
      axisY: site.axisY,
      sinceTick: site.sinceTick,
    });
    if (next.frontier) next.frontier.activeEncounters = nextActive;
    return { changed: true, world: next };
  }

  // 实时扑咬命中！
  const energyLoss = Math.min(next.agent.energy, beh.energy);
  const hpBefore = next.agent.health ?? 100;
  const healthLoss = Math.min(hpBefore, beh.health);
  next.agent.energy -= energyLoss;
  next.agent.health = hpBefore - healthLoss;
  next.startledUntilTick = next.tick + 3;
  if ((next.agent.health ?? 100) <= 0) {
    next.dead = true;
  }
  cooldowns[site.id] = ecoTick + beh.cooldown;
  nextActive.push({
    id: site.id,
    kind: site.kind,
    state: 'lunge',
    x: curX,
    y: curY,
    homeX: site.x,
    homeY: site.y,
    axisX: site.axisX,
    axisY: site.axisY,
    sinceTick: next.tick,
  });
  if (next.frontier) {
    next.frontier.encounterCooldowns = cooldowns;
    next.frontier.activeEncounters = nextActive;
  }
  const [hitText, deadText] = STRIKE_DESC[site.kind];
  const outcome = `（${hitText}，精力-${energyLoss}，健康-${healthLoss}）${next.dead ? `；${deadText}` : ''}`;
  return {
    changed: true,
    world: next,
    hit: { kind: 'pounce', species: site.kind, energyLoss, healthLoss },
    outcome,
  };
}

export function buildFrontierEncounterViews(
  world: World,
  centerX: number,
  centerY: number,
  radiusSectors = 2,
): FrontierEncounterView[] {
  if (!world.frontier && world.width < 36) return [];
  const env = environmentOf(world);
  const ecoTick = ecoTickOf(world);
  const cooldowns = world.frontier?.encounterCooldowns ?? {};
  const activeMap = new Map<string, FrontierActiveEncounter>();
  for (const enc of world.frontier?.activeEncounters ?? []) {
    activeMap.set(enc.id, enc);
  }

  const sites = nearbyFrontierEncounters(world, centerX, centerY, radiusSectors);
  const views: FrontierEncounterView[] = sites.map(site => {
    const active = activeMap.get(site.id);
    const cd = cooldowns[site.id];
    const onCooldown = cd !== undefined && ecoTick < cd;
    const liveX = active ? active.x : site.x;
    const liveY = active ? active.y : site.y;
    const d = manhattan(world.agent.x, world.agent.y, liveX, liveY);
    let state: FrontierEncounterView['state'] = 'idle';
    if (active) state = active.state;
    else if (onCooldown) state = 'cooldown';
    else if (isFrontierFaunaKind(site.kind) && isFaunaDormant(site.kind, env, d)) state = 'dormant';
    return {
      ...site,
      x: liveX,
      y: liveY,
      homeX: site.x,
      homeY: site.y,
      state,
      ...(onCooldown ? { cooldownUntil: cd } : {}),
    };
  });

  // 同时把核心 40×20 里的覆叶陷坑（hazardKind === 'pit'）投影给客户端以渲染塌陷盖板
  for (const p of world.places) {
    if (p.hazardKind === 'pit') {
      const id = `core-pit-${p.x},${p.y}`;
      const cd = cooldowns[id];
      const onCooldown = cd !== undefined && ecoTick < cd;
      views.push({
        id,
        sectorX: Math.floor(p.x / FRONTIER_SECTOR_TILES),
        sectorY: Math.floor(p.y / FRONTIER_SECTOR_TILES),
        kind: 'pit',
        x: p.x,
        y: p.y,
        axisX: 1,
        axisY: 0,
        core: true,
        state: onCooldown ? 'cooldown' : 'idle',
        ...(onCooldown ? { cooldownUntil: cd } : {}),
      });
    }
  }
  return views;
}

// ---------------------------------------------------------------------------
// 四只核心片区藏粮发芽松鼠生态（旧林谷地 / 风口山脊 / 下游河湾 / 背阴松林）
// ---------------------------------------------------------------------------

export function createInitialSquirrels(world: Pick<WorldSettings, 'places'>): SquirrelState[] {
  const cottage = world.places.find(p => /小屋$|木屋$|住所$/.test(p.name));
  return FRONTIER_REGIONS.map((reg, idx) => {
    const regionDens = world.places.filter(p => p.sanctuary && frontierRegionIndexAt(p.x, p.y) === idx);
    const home = regionDens[0] ?? (idx === 0 ? cottage : undefined) ?? {
      x: Math.floor((reg.x0 + reg.x1) / 2),
      y: Math.floor((reg.y0 + reg.y1) / 2),
    };
    return {
      id: idx,
      regionIndex: idx,
      x: home.x,
      y: home.y,
      homeX: home.x,
      homeY: home.y,
      hunger: 12 + idx * 4,
      carry: 0,
      reserve: 0,
      stashed: 0,
      forgot: 0,
      seedlings: 0,
      wet: reg.moist,
      action: '在窝旁听风',
    };
  });
}

function bfsNextSquirrelStep(
  world: World,
  reg: FrontierRegion,
  startX: number,
  startY: number,
  goals: ReadonlySet<string>,
  hazardKeys: ReadonlySet<string>,
): { x: number; y: number } | null {
  const startKey = posKey(startX, startY);
  if (goals.has(startKey)) return { x: startX, y: startY };
  const queue: { x: number; y: number; first?: { x: number; y: number } }[] = [{ x: startX, y: startY }];
  const visited = new Set<string>([startKey]);
  for (let i = 0; i < queue.length; i++) {
    const cur = queue[i]!;
    for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]] as const) {
      const nx = cur.x + dx;
      const ny = cur.y + dy;
      if (nx < reg.x0 || nx > reg.x1 || ny < reg.y0 || ny > reg.y1) continue;
      const nk = posKey(nx, ny);
      if (visited.has(nk) || hazardKeys.has(nk)) continue;
      if (footing(world, nx, ny) === 'deep' || !canStep(world, cur, { x: nx, y: ny })) continue;
      const first = cur.first ?? { x: nx, y: ny };
      if (goals.has(nk)) return first;
      visited.add(nk);
      queue.push({ x: nx, y: ny, first });
    }
  }
  return null;
}

export function advanceSquirrels(
  world: World,
  ecoTick: number,
  season: SeasonKind,
  weather: WeatherKind,
): void {
  if (!world.squirrels?.length) return;
  const seed = world.frontier?.seed ?? 2038;
  const hazardKeys = new Set(world.places.filter(p => p.hazard).map(p => posKey(p.x, p.y)));
  const autumn = season === 'autumn';
  const winter = season === 'winter';
  const spring = season === 'spring';

  for (const sq of world.squirrels) {
    const reg = FRONTIER_REGIONS[sq.regionIndex];
    if (!reg) continue;
    sq.wet = Math.round(
      clamp01(
        sq.wet
          + (weather === 'rain' ? 0.035 : weather === 'snow' ? 0.015 : 0)
          - 0.011 * reg.light
          + 0.016 * (reg.moist - sq.wet),
      ) * 1000,
    ) / 1000;
    if (winter) sq.wintered = true;
    sq.hunger = clamp100(sq.hunger + 1);
    if (ecoTick % 2 !== sq.id % 2) continue;

    const atHome = sq.x === sq.homeX && sq.y === sq.homeY;
    if (spring && sq.wintered && sq.reserve + sq.forgot > 0 && sq.wet >= 0.43) {
      sq.seedlings += sq.reserve + sq.forgot;
      sq.reserve = 0;
      sq.forgot = 0;
      sq.wintered = false;
      sq.action = '余下的种子发芽';
      continue;
    }
    if (atHome && sq.carry > 0) {
      sq.carry = 0;
      sq.stashed += 1;
      if ((sq.id * 7 + seed + 3 * sq.stashed) % 5 === 0) sq.forgot += 1;
      else sq.reserve += 1;
      sq.action = '将坚果埋在窝边';
      continue;
    }
    if (winter && atHome && sq.reserve > 0 && sq.hunger >= 18) {
      sq.reserve -= 1;
      sq.hunger = Math.max(0, sq.hunger - 18);
      sq.action = '挖出一枚藏果过冬';
      continue;
    }

    const goHome = sq.carry > 0 || (winter && sq.reserve > 0);
    if (!goHome && sq.hunger < 18 && (!autumn || sq.reserve >= 8)) {
      sq.action = winter ? '避寒休息' : '停下梳理尾毛';
      continue;
    }

    const stash = autumn && sq.hunger < 18;
    const regionPlaces = world.places.filter(
      p => p.capacity > 0
        && !p.hazard
        && p.food > 0
        && foodAvailable(p, ecoTick)
        && frontierRegionIndexAt(p.x, p.y) === sq.regionIndex
        && (!stash || p.foodKind === 'autumn_nut'),
    );
    const goalKeys = new Set<string>(goHome ? [posKey(sq.homeX, sq.homeY)] : regionPlaces.map(p => posKey(p.x, p.y)));
    if (!goalKeys.size) {
      sq.action = stash ? '附近没有成熟坚果' : '继续寻找食物';
      continue;
    }
    const nextStep = bfsNextSquirrelStep(world, reg, sq.x, sq.y, goalKeys, hazardKeys);
    if (!nextStep) {
      sq.action = stash ? '附近没有成熟坚果' : '继续寻找食物';
      continue;
    }
    if (nextStep.x === sq.x && nextStep.y === sq.y) {
      if (goHome) {
        sq.action = '在窝旁躲雪';
        continue;
      }
      const spot = regionPlaces.find(p => p.x === sq.x && p.y === sq.y);
      if (spot && spot.food > 0) {
        spot.food -= 1;
        if (stash) {
          sq.carry = 1;
          sq.action = '衔起一枚坚果';
        } else {
          sq.hunger = Math.max(0, sq.hunger - 18);
          sq.action = `在${spot.name.split('·')[0]}取食`;
        }
      }
    } else {
      sq.x = nextStep.x;
      sq.y = nextStep.y;
      sq.action = goHome ? '往窝边赶路' : stash ? '去找坚果' : '在林下觅食';
    }
  }
}

// ---------------------------------------------------------------------------
// 核心 22×9 → 40×20 + 4,096×4,096 大世界扩编（完整保留原 22×9 谷地）
// ---------------------------------------------------------------------------

export function expandToFrontierWorld(base: ProceduralForestResult): ProceduralForestResult & {
  frontier: FrontierState;
  squirrels: SquirrelState[];
} {
  const rng = createLcg(base.seed);
  const places: PlaceSettings[] = structuredClone(base.world.places);
  const occupied = new Set<string>(places.map(p => posKey(p.x, p.y)));
  const river = channel({ places });
  const streamX = river?.x ?? base.streamX;

  // 在下游河湾河道上增设 1 处可涉水渡口「南湾涉水滩」，避免东西两岸跨河绕远 20 格
  const southFordY = 13;
  if (!occupied.has(posKey(streamX, southFordY))) {
    places.push({
      x: streamX,
      y: southFordY,
      name: '南湾涉水滩',
      food: 0,
      capacity: 0,
    });
    occupied.add(posKey(streamX, southFordY));
  }

  const isSanctuaryCovered = (x: number, y: number) =>
    places.some(p => {
      if (p.sanctuary) return manhattan(p.x, p.y, x, y) <= p.sanctuary.radius;
      if (/小屋$|木屋$|住所$/.test(p.name)) return manhattan(p.x, p.y, x, y) <= 2;
      return false;
    });

  const kinds: readonly NonNullable<PlaceSettings['foodKind']>[] = ['winter_forage', 'spring_sprout', 'summer_berry', 'autumn_nut'];
  const foodNames = ['雪下根茎', '林下嫩芽', '山脊野莓', '林间橡果'];
  const regionMix = [[0], [0, 3, 2, 0, 1], [1, 2, 1, 3, 0], [3, 0, 3, 1, 2]] as const;
  const sanctuaryKinds: readonly ('hollow' | 'cove' | 'glade')[] = ['hollow', 'hollow', 'cove', 'glade'];
  const regionHazardPlan: readonly (readonly FrontierHazardKind[])[] = [
    [],
    ['thorn', 'pit', 'thorn'],
    ['bog', 'bog', 'pit'],
    ['spores', 'pit', 'spores'],
  ];

  for (let i = 1; i < FRONTIER_REGIONS.length; i++) {
    const reg = FRONTIER_REGIONS[i]!;
    const cells: { x: number; y: number }[] = [];
    for (let y = reg.y0; y <= reg.y1; y++) {
      for (let x = reg.x0; x <= reg.x1; x++) {
        if (x === streamX || (streamX === 1 && x === 0)) continue;
        if (occupied.has(posKey(x, y))) continue;
        cells.push({ x, y });
      }
    }
    const placed: { x: number; y: number }[] = [];
    const pick = (allowed: (p: { x: number; y: number }) => boolean, weight: (p: { x: number; y: number }) => number = () => 0) => {
      let best: { x: number; y: number } | null = null;
      let bestScore = -Infinity;
      for (const p of cells) {
        if (!allowed(p) || occupied.has(posKey(p.x, p.y))) continue;
        const d = placed.length ? Math.min(5, ...placed.map(q => manhattan(p.x, p.y, q.x, q.y))) : 5;
        const s = d * 0.75 + weight(p) + rng() * 1.7;
        if (s > bestScore) {
          bestScore = s;
          best = p;
        }
      }
      if (best) {
        placed.push(best);
        occupied.add(posKey(best.x, best.y));
      }
      return best;
    };

    // 2 处紧凑无粮天然庇护（radius=1）
    const dens: { x: number; y: number }[] = [];
    for (let j = 0; j < 2; j++) {
      const midX = reg.x0 + Math.floor((reg.x1 - reg.x0) / 2);
      const pt = pick(
        p => p.x > reg.x0 && p.x < reg.x1 && p.y > reg.y0 && p.y < reg.y1
          && (j === 0 ? p.x <= midX : p.x >= midX),
        p => -0.5 * manhattan(p.x, p.y, reg.x0 + Math.floor((reg.x1 - reg.x0) * (j ? 0.75 : 0.25)), reg.y0 + Math.floor((reg.y1 - reg.y0) / 2)),
      );
      if (pt) {
        dens.push(pt);
        places.push({
          x: pt.x,
          y: pt.y,
          name: `${reg.coverName}${j + 1}`,
          capacity: 0,
          food: 0,
          sanctuary: { radius: 1, kind: sanctuaryKinds[i]! },
        });
      }
    }

    const area = (reg.x1 - reg.x0 + 1) * (reg.y1 - reg.y0 + 1);
    const scale = area / 198;
    const safeCount = Math.round(13 * scale);
    const riskCount = Math.round(3 * scale);
    const mix = regionMix[i]!;
    const hazardPlan = regionHazardPlan[i]!;

    for (let j = 0; j < safeCount + riskCount; j++) {
      const danger = j >= safeCount;
      const riskIndex = j - safeCount;
      const hKind = danger ? hazardPlan[riskIndex % hazardPlan.length]! : null;
      const id = mix[j % mix.length]!;
      const pt = pick(
        p => (!danger || (Math.abs(p.x - streamX) > 1 && manhattan(p.x, p.y, streamX, southFordY) > 2))
          && !dens.some(q => manhattan(p.x, p.y, q.x, q.y) <= 1)
          && !isSanctuaryCovered(p.x, p.y),
      );
      if (!pt) continue;
      if (danger && hKind) {
        const spec = outerHazardSpec(hKind);
        const isPit = hKind === 'pit';
        places.push({
          x: pt.x,
          y: pt.y,
          name: `${spec.name}·${i}-${riskIndex + 1}`,
          capacity: isPit ? 0 : 2,
          food: isPit ? 0 : 2,
          ...(isPit ? {} : { foodKind: 'hazard_forage' as const, foodRegrowEveryTicks: 48 }),
          hazardKind: hKind,
          hazard: { ...spec.hazard },
        });
      } else {
        places.push({
          x: pt.x,
          y: pt.y,
          name: `${foodNames[id]}·${i}-${j + 1}`,
          capacity: 2,
          food: 2,
          foodKind: kinds[id],
          foodRegrowEveryTicks: [36, 52, 53, 48][id],
        });
      }
    }
  }

  const world: WorldSettings = {
    width: FRONTIER_CORE_WIDTH,
    height: FRONTIER_CORE_HEIGHT,
    foodRegrowEveryTicks: base.world.foodRegrowEveryTicks,
    places,
  };
  const frontier: FrontierState = {
    seed: base.seed,
    minX: FRONTIER_MIN_COORD,
    maxX: FRONTIER_MAX_COORD,
    minY: FRONTIER_MIN_COORD,
    maxY: FRONTIER_MAX_COORD,
  };
  const squirrels = createInitialSquirrels(world);
  const foodPlaces = places.filter(p => p.capacity > 0);

  return {
    ...base,
    world,
    frontier,
    squirrels,
    stats: {
      ...base.stats,
      placeCount: places.length,
      foodPlaceCount: foodPlaces.length,
      safeFoodPlaceCount: foodPlaces.filter(p => !p.hazard).length,
      hazardCount: places.filter(p => Boolean(p.hazard)).length,
      totalInitialFood: places.reduce((acc, p) => acc + p.food, 0),
      totalCapacity: places.reduce((acc, p) => acc + p.capacity, 0),
    },
  };
}

// ---------------------------------------------------------------------------
// 严格存档状态校验
// ---------------------------------------------------------------------------

const int = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n);

export function validateFrontier(w: World): void {
  if (w.frontier !== undefined) {
    const f = w.frontier;
    if (!f || typeof f !== 'object' || Array.isArray(f)
      || !int(f.seed) || f.seed < 1
      || !int(f.minX) || !int(f.maxX) || f.minX > 0 || f.maxX < w.width - 1 || f.minX < -100000 || f.maxX > 100000
      || !int(f.minY) || !int(f.maxY) || f.minY > 0 || f.maxY < w.height - 1 || f.minY < -100000 || f.maxY > 100000) {
      throw new Error('无效的大世界边界配置');
    }
    if (f.harvested !== undefined) {
      if (!f.harvested || typeof f.harvested !== 'object' || Array.isArray(f.harvested)
        || Object.entries(f.harvested).some(([k, v]) => !/^-?\d+,-?\d+$/.test(k) || !int(v) || v < 0)) {
        throw new Error('无效的外林采摘冷却记录');
      }
    }
    if (f.encounterCooldowns !== undefined) {
      if (!f.encounterCooldowns || typeof f.encounterCooldowns !== 'object' || Array.isArray(f.encounterCooldowns)
        || Object.entries(f.encounterCooldowns).some(([k, v]) => typeof k !== 'string' || !k.trim() || !int(v) || v < 0)) {
        throw new Error('无效的外林遭遇冷却记录');
      }
    }
    if (f.activeEncounters !== undefined) {
      if (!Array.isArray(f.activeEncounters) || f.activeEncounters.length > 32
        || f.activeEncounters.some(e => !e || typeof e !== 'object'
          || typeof e.id !== 'string' || !e.id.trim()
          || !isFrontierFaunaKind(e.kind)
          || !['alert', 'lunge'].includes(e.state)
          || !inWorldBounds(w, e.x, e.y)
          || !inWorldBounds(w, e.homeX, e.homeY)
          || typeof e.axisX !== 'number' || typeof e.axisY !== 'number'
          || !int(e.sinceTick) || e.sinceTick < 0)) {
        throw new Error('无效的外林野兽活跃状态');
      }
    }
  }
  if (w.squirrels !== undefined) {
    if (!Array.isArray(w.squirrels) || w.squirrels.length > 8
      || w.squirrels.some(s => !s || typeof s !== 'object'
        || !int(s.id) || s.id < 0
        || !int(s.regionIndex) || s.regionIndex < 0 || s.regionIndex >= FRONTIER_REGIONS.length
        || !int(s.x) || !int(s.y) || !int(s.homeX) || !int(s.homeY)
        || !int(s.hunger) || s.hunger < 0 || s.hunger > 100
        || !int(s.carry) || s.carry < 0
        || !int(s.reserve) || s.reserve < 0
        || !int(s.stashed) || s.stashed < 0
        || !int(s.forgot) || s.forgot < 0
        || !int(s.seedlings) || s.seedlings < 0
        || typeof s.wet !== 'number' || !Number.isFinite(s.wet) || s.wet < 0 || s.wet > 1
        || typeof s.action !== 'string' || !s.action.trim())) {
      throw new Error('无效的林间松鼠生态状态');
    }
  }
}
