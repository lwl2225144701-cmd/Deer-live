// Presentation presets are local to the viewer and never affect world ticks.
let weather = 'clear';
let daylight = 'day';
let season = 'spring';

export function setStorybookAtmosphere(next) {
  ({ weather, daylight, season } = next);
}

export function paintStorybookAtmosphere(ctx, width, height, now, reducedMotion, art) {
  ctx.save();
  if (season !== 'spring') {
    ctx.fillStyle = season === 'autumn' ? '#c8974a2b' : '#ecedee64';
    ctx.fillRect(0, 0, width, height);
  }
  if (daylight !== 'day') {
    const light = ctx.createLinearGradient(0, 0, width, height);
    if (daylight === 'night') {
      light.addColorStop(0, '#35496385');
      light.addColorStop(1, '#23394e62');
    } else {
      light.addColorStop(0, '#eec08940');
      light.addColorStop(1, '#715d8450');
    }
    ctx.fillStyle = light;
    ctx.fillRect(0, 0, width, height);
  }
  if (weather === 'clear') {
    ctx.restore();
    return;
  }
  const snow = weather === 'snow';
  ctx.fillStyle = snow ? '#fffdf598' : '#a9c3be42';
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
