import { paintPollenMotes } from './visual-tuning.js';

// 同步世界环境状态：驱动季节轻染、中层漂浮光尘/花粉与雨雪笔触；
// 三套日间/黄昏/夜晚全局混合滤镜由 #sunlight-wash（CSS soft-light / multiply）承担。
let weather = 'clear';
let daylight = 'day';
let season = 'spring';

export function setStorybookAtmosphere(next) {
  ({ weather, daylight, season } = next);
}

export function paintStorybookAtmosphere(ctx, width, height, now, reducedMotion, art) {
  ctx.save();
  if (season !== 'spring') {
    ctx.fillStyle = season === 'summer' ? '#3a7a4218' : (season === 'autumn' ? '#c8974a26' : '#dfe8f256');
    ctx.fillRect(0, 0, width, height);
  }
  // 日间·晴朗（及晴朗黄昏弱化）中层漂浮暖黄光尘/花粉
  if (!reducedMotion && weather === 'clear' && daylight !== 'night') {
    paintPollenMotes(ctx, width, height, now / 1000, daylight === 'day' ? 1.0 : 0.45);
  }
  if (weather === 'clear') {
    ctx.restore();
    return;
  }
  const snow = weather === 'snow';
  ctx.fillStyle = snow ? '#fffdf588' : '#a9c3be3a';
  ctx.fillRect(0, 0, width, height);
  if (!reducedMotion) {
    for (let i = 0; i < 42; i++) {
      const x = ((i * 127.13 + now * (snow ? .017 : -.055)) % width + width) % width;
      const y = (i * 61.7 + now * (snow ? .038 : .42)) % height;
      const frames = art[snow ? 'snowflake' : 'rainstroke'];
      if (frames) {
        ctx.globalAlpha = snow ? .78 : .73;
        const size = snow ? 28 + i % 3 * 11 : 53 + i % 3 * 12;
        const drift = snow ? Math.sin(i + now / 1400) * 8 : 0;
        ctx.drawImage(frames[i % frames.length], x + drift, y, size, size);
      }
    }
  }
  ctx.restore();
}
