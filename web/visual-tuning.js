// 独立场景调色、接触阴影、河水微光、小鹿受光、林间微动态与多时段光影常量（便于微调）。

export const FOLIAGE_GRADE = Object.freeze({
  brightness: 0.88,
  contrast: 1.12,
  saturate: 1.3,
  sepia: 0.22,
  hueRotateDeg: -10,
  jitterBrightness: 0.05, // ±5% 单株明度微浮动
  jitterHueDeg: 4.5,      // ±5% 自然色相微浮动
  variantOffsets: [-1, -0.5, 0, 0.5, 1],
});

// 仅作用于散落树木与灌木；保留左上角小屋旁大树（stream_old_grove / stream_bank_group）、建筑、小鹿与草地原色。
export const GRADED_FOLIAGE_KEYS = new Set([
  'oak', 'willow', 'pine', 'sapling',
  'berry_empty', 'berry_sparse', 'berry_full',
  'fern', 'flowers', 'flowers_pink', 'reeds', 'grass',
]);

// 全部树木与灌木参与轻柔水平错切微风摆动（±0.8° ~ ±1.05°，4–6 秒错相周期，树根锚定）。
export const BREEZE_SWAY = Object.freeze({
  skewTreeDeg: 0.8,
  skewGroveDeg: 0.65,
  skewShrubDeg: 1.05,
  periodMin: 4.2,
  periodMax: 5.8,
  keys: new Set([
    'oak', 'willow', 'pine', 'sapling', 'stream_old_grove', 'stream_bank_group',
    'berry_empty', 'berry_sparse', 'berry_full',
    'fern', 'flowers', 'flowers_pink', 'reeds', 'grass',
  ]),
});

export const CONTACT_SHADOW = Object.freeze({
  hex: '#383B1B',
  rgb: '56, 59, 27',
  alphaTree: 0.44,
  alphaShrub: 0.41,
  alphaDeer: 0.43,
  alphaBridge: 0.42,
  alphaBridgeWater: 0.50,
  alphaProp: 0.40,
  offsetRatioX: 0.09,     // 左上角来光 → 向右下方偏移 ~8%–10%
  offsetRatioY: 0.09,
  duskStretchX: 1.48,     // 黄昏低角度太阳拉长投影
  duskOffsetMult: 1.55,
});

export const RIVER_SHIMMER = Object.freeze({
  rgb: '255, 248, 224',
  alphaDay: 0.21,         // 0.15~0.25 低透明暖白波光
  alphaDusk: 0.18,
  alphaNight: 0.08,
  flowSpeed: 0.26,
  streamCenters: [
    [4.45, 0.3], [4.95, 1.1], [5.08, 1.9], [5.02, 2.7], [5.12, 3.6],
    [5.28, 4.4], [5.05, 5.2], [4.62, 6.1], [4.75, 7.1], [5.25, 8.1],
  ],
});

export const DEER_RIM_LIGHT = Object.freeze({
  filterDay: 'drop-shadow(-1px -1px 2px rgba(255, 240, 190, 0.4)) brightness(1.03)',
  filterDusk: 'drop-shadow(-1px -1px 2.5px rgba(255, 222, 165, 0.46)) brightness(1.03)',
  filterNightLamp: 'drop-shadow(-1px -1px 3px rgba(255, 210, 120, 0.48)) brightness(1.04)',
  filterNight: 'drop-shadow(-1px -1px 2px rgba(205, 220, 255, 0.22))',
});

export const POLLEN_MOTES = Object.freeze({
  count: 20,              // 15–25 颗慢速暖黄微光尘
  rgb: '255, 242, 189',
  minRadius: 1.1,         // 直径 2.2–4.0px
  maxRadius: 2.0,
});

export const LAMP_HALO = Object.freeze({
  rgb: '255, 210, 120',
  alpha: 0.45,            // 暖灯开启时小屋窗户与小鹿周围暖黄光晕
});

const gradedCache = new Map();

function hash01(a, b, salt = 0) {
  const h = Math.sin(a * 12.9898 + b * 78.233 + salt * 37.719) * 43758.5453;
  return h - Math.floor(h);
}

function buildFilterString(offsetUnit) {
  const b = (FOLIAGE_GRADE.brightness * (1 + offsetUnit * FOLIAGE_GRADE.jitterBrightness)).toFixed(3);
  const c = FOLIAGE_GRADE.contrast.toFixed(3);
  const s = FOLIAGE_GRADE.saturate.toFixed(3);
  const sep = FOLIAGE_GRADE.sepia.toFixed(3);
  const hue = (FOLIAGE_GRADE.hueRotateDeg + offsetUnit * FOLIAGE_GRADE.jitterHueDeg).toFixed(2);
  return `brightness(${b}) contrast(${c}) saturate(${s}) sepia(${sep}) hue-rotate(${hue}deg)`;
}

export function shouldGradeFoliage(key) {
  return GRADED_FOLIAGE_KEYS.has(key);
}

export function gradedSpriteImage(key, image, seedX = 0, seedY = 0) {
  if (!image || !shouldGradeFoliage(key)) return image;
  const n = FOLIAGE_GRADE.variantOffsets.length;
  const slot = Math.min(n - 1, Math.floor(hash01(seedX, seedY, 1) * n));
  const cacheKey = `${key}#${slot}`;
  const cached = gradedCache.get(cacheKey);
  if (cached?.source === image) return cached.canvas;
  const off = document.createElement('canvas');
  off.width = image.width;
  off.height = image.height;
  const ctx = off.getContext('2d');
  ctx.filter = buildFilterString(FOLIAGE_GRADE.variantOffsets[slot]);
  ctx.drawImage(image, 0, 0);
  gradedCache.set(cacheKey, { source: image, canvas: off });
  return off;
}

export function breezeSkewRad(key, seedX, seedY, time) {
  if (!BREEZE_SWAY.keys.has(key)) return 0;
  const isTree = /oak|pine|willow|stream_old_grove|stream_bank_group/.test(key);
  const deg = key === 'stream_old_grove' ? BREEZE_SWAY.skewGroveDeg
    : isTree ? BREEZE_SWAY.skewTreeDeg : BREEZE_SWAY.skewShrubDeg;
  const period = BREEZE_SWAY.periodMin + hash01(seedX, seedY, 3) * (BREEZE_SWAY.periodMax - BREEZE_SWAY.periodMin);
  const phase = hash01(seedX, seedY, 4) * Math.PI * 2;
  const omega = (Math.PI * 2) / period;
  const wave = Math.sin(time * omega + phase) + 0.18 * Math.sin(time * omega * 1.7 + phase * 1.3);
  return (deg * wave * Math.PI) / 180;
}

export function paintContactShadow(ctx, x, y, radiusX, radiusY, alpha = CONTACT_SHADOW.alphaProp, offsetX = null, offsetY = null, daylight = 'day') {
  const isDusk = daylight === 'dusk';
  const stretch = isDusk ? CONTACT_SHADOW.duskStretchX : 1;
  const offMult = isDusk ? CONTACT_SHADOW.duskOffsetMult : 1;
  const aMult = daylight === 'night' ? 0.85 : isDusk ? 1.08 : 1;
  const finalAlpha = Math.min(0.72, alpha * aMult);
  const ox = (offsetX ?? radiusX * 2 * CONTACT_SHADOW.offsetRatioX) * offMult;
  const oy = (offsetY ?? radiusY * 2 * CONTACT_SHADOW.offsetRatioY) * offMult;
  ctx.save();
  ctx.globalCompositeOperation = 'multiply';
  ctx.translate(x + ox, y + oy);
  ctx.scale(radiusX * stretch, radiusY);
  const grad = ctx.createRadialGradient(0, 0, 0.06, 0, 0, 1);
  grad.addColorStop(0, `rgba(${CONTACT_SHADOW.rgb}, ${finalAlpha.toFixed(3)})`);
  grad.addColorStop(0.55, `rgba(${CONTACT_SHADOW.rgb}, ${(finalAlpha * 0.45).toFixed(3)})`);
  grad.addColorStop(1, `rgba(${CONTACT_SHADOW.rgb}, 0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(0, 0, 1, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}

export function paintRiverShimmer(ctx, point, w, h, tile, time, daylight = 'day') {
  const baseAlpha = daylight === 'night' ? RIVER_SHIMMER.alphaNight
    : daylight === 'dusk' ? RIVER_SHIMMER.alphaDusk : RIVER_SHIMMER.alphaDay;
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  const count = 18;
  for (let i = 0; i < count; i++) {
    const progress = ((i / count) + time * RIVER_SHIMMER.flowSpeed * 0.14) % 1;
    const pts = RIVER_SHIMMER.streamCenters;
    const scaled = progress * (pts.length - 1);
    const idx = Math.min(pts.length - 2, Math.floor(scaled));
    const frac = scaled - idx;
    const gx = pts[idx][0] + (pts[idx + 1][0] - pts[idx][0]) * frac + Math.sin(i * 2.3 + time * 0.7) * 0.18;
    const gy = pts[idx][1] + (pts[idx + 1][1] - pts[idx][1]) * frac;
    const p = point(gx, gy);
    const px = p.x * w;
    const py = p.y * h;
    if (px < -60 || px > w + 60 || py < -40 || py > h + 40) continue;
    const pulse = 0.45 + 0.55 * Math.sin(time * 1.9 + i * 1.7);
    const alpha = baseAlpha * pulse;
    const rx = tile * (0.14 + (i % 3) * 0.045);
    const ry = rx * 0.24;
    ctx.save();
    ctx.translate(px, py);
    ctx.rotate(-0.18 + Math.sin(i) * 0.12);
    ctx.scale(rx, ry);
    const grad = ctx.createRadialGradient(0, 0, 0.05, 0, 0, 1);
    grad.addColorStop(0, `rgba(${RIVER_SHIMMER.rgb}, ${alpha.toFixed(3)})`);
    grad.addColorStop(1, `rgba(${RIVER_SHIMMER.rgb}, 0)`);
    ctx.fillStyle = grad;
    ctx.beginPath();
    ctx.arc(0, 0, 1, 0, Math.PI * 2);
    ctx.fill();
    ctx.restore();
  }
  ctx.restore();
}

export function paintPollenMotes(ctx, w, h, time, alphaScale = 1) {
  if (alphaScale <= 0.01) return;
  ctx.save();
  for (let i = 0; i < POLLEN_MOTES.count; i++) {
    const u0 = (i * 0.6180339 + 0.13) % 1;
    const v0 = (i * 0.3819660 + 0.27) % 1;
    const vx = 0.005 + ((i * 0.41) % 1) * 0.008;
    const vy = -0.004 + ((i * 0.59) % 1) * 0.009;
    const phase = i * 1.93;
    const breathSpeed = 0.75 + ((i * 0.29) % 1) * 0.7;
    const u = (((u0 + time * vx + Math.sin(time * 0.45 + phase) * 0.018) % 1) + 1) % 1;
    const v = (((v0 + time * vy + Math.cos(time * 0.38 + phase) * 0.022) % 1) + 1) % 1;
    const breath = 0.22 + 0.78 * (0.5 + 0.5 * Math.sin(time * breathSpeed + phase));
    const a = breath * 0.58 * alphaScale;
    const r = POLLEN_MOTES.minRadius + ((i * 0.731) % 1) * (POLLEN_MOTES.maxRadius - POLLEN_MOTES.minRadius);
    const px = u * w;
    const py = v * h;
    ctx.fillStyle = `rgba(${POLLEN_MOTES.rgb}, ${(a * 0.28).toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(px, py, r * 2.2, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = `rgba(${POLLEN_MOTES.rgb}, ${a.toFixed(3)})`;
    ctx.beginPath();
    ctx.arc(px, py, r, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

export function paintWarmLampHalo(ctx, x, y, radius, strength = 1) {
  if (strength <= 0.01) return;
  const a = LAMP_HALO.alpha * strength;
  ctx.save();
  ctx.globalCompositeOperation = 'screen';
  const grad = ctx.createRadialGradient(x, y, radius * 0.06, x, y, radius);
  grad.addColorStop(0, `rgba(${LAMP_HALO.rgb}, ${a.toFixed(3)})`);
  grad.addColorStop(0.45, `rgba(${LAMP_HALO.rgb}, ${(a * 0.42).toFixed(3)})`);
  grad.addColorStop(1, `rgba(${LAMP_HALO.rgb}, 0)`);
  ctx.fillStyle = grad;
  ctx.beginPath();
  ctx.arc(x, y, radius, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();
}
