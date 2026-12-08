// 森林访客水彩绘本图层：多点留果、提灯访客、轻唤声纹与点击落点涟漪（遵循 ART_STYLE.md 色系）。

const visitorPulses = [];

export function pulseVisitorSpot(x, y, type = 'quiet') {
  visitorPulses.push({ x, y, type, start: performance.now() });
  if (visitorPulses.length > 6) visitorPulses.shift();
}

export function visitorIdleFacing(vis, world, visionRadius = 3) {
  if (!vis?.present || vis.x === null || vis.y === null || vis.x === world.agent.x) return null;
  const chebyshev = Math.max(Math.abs(vis.x - world.agent.x), Math.abs(vis.y - world.agent.y));
  if (chebyshev > visionRadius) return null;
  return vis.x > world.agent.x ? -1 : 1;
}

function drawPill(c, tx, ty, label, scale, bg = 'rgba(245, 240, 220, 0.90)', ink = '#4d4936', border = 'rgba(141, 121, 101, 0.52)') {
  c.font = `500 ${Math.round(11 * scale)}px "PingFang SC", "Songti SC", serif`;
  const padX = 7 * scale;
  const pillH = 18 * scale;
  const textW = c.measureText(label).width;
  const pillW = textW + padX * 2;
  const px = tx - pillW / 2;
  const py = ty - pillH / 2;
  c.beginPath();
  c.roundRect(px, py, pillW, pillH, pillH / 2);
  c.fillStyle = bg;
  c.fill();
  c.strokeStyle = border;
  c.lineWidth = 1;
  c.stroke();
  c.fillStyle = ink;
  c.textAlign = 'center';
  c.textBaseline = 'middle';
  c.fillText(label, tx, ty + 0.5);
}

export function paintVisitorLayer(c, { vis, w, h, point, tile, time, now, reducedMotion }) {
  const offers = Array.isArray(vis?.offers)
    ? vis.offers
    : (vis && vis.x !== null && vis.y !== null && vis.offeredFood > 0 ? [{ x: vis.x, y: vis.y, food: vis.offeredFood }] : []);
  if (!offers.length && !(vis?.present && vis.x !== null && vis.y !== null) && !visitorPulses.length) return;

  const scale = Math.max(0.9, Math.min(1.55, Math.abs(tile) / 80));
  c.save();

  // 0. 点击落点瞬时水彩涟漪
  for (let i = visitorPulses.length - 1; i >= 0; i--) {
    const pItem = visitorPulses[i];
    const age = (now - pItem.start) / 950;
    if (age >= 1) { visitorPulses.splice(i, 1); continue; }
    const pp = point(pItem.x, pItem.y);
    const px = pp.x * w;
    const py = pp.y * h;
    const rad = (12 + age * 36) * scale;
    c.strokeStyle = pItem.type === 'offer-food'
      ? `rgba(180, 90, 82, ${(0.85 * (1 - age)).toFixed(2)})`
      : pItem.type === 'call'
        ? `rgba(169, 195, 190, ${(0.92 * (1 - age)).toFixed(2)})`
        : `rgba(129, 151, 131, ${(0.85 * (1 - age)).toFixed(2)})`;
    c.lineWidth = 2.4 * (1 - age * 0.5);
    c.beginPath();
    c.ellipse(px, py + 4, rad, rad * 0.56, 0, 0, Math.PI * 2);
    c.stroke();
  }

  // 1. 多点水彩留果（访客走开或离开后仍清晰留在草地上）
  for (const offer of offers) {
    const op = point(offer.x, offer.y);
    const ox = op.x * w;
    const oy = op.y * h;
    const padRx = (offer.food > 1 ? 18 : 14) * scale;
    const padRy = (offer.food > 1 ? 9.5 : 7.8) * scale;
    c.fillStyle = 'rgba(60, 75, 52, 0.30)';
    c.beginPath();
    c.ellipse(ox, oy + 7 * scale, padRx + 2, padRy + 1.5, 0, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = 'rgba(245, 240, 220, 0.80)';
    c.strokeStyle = 'rgba(129, 151, 131, 0.65)';
    c.lineWidth = 1.2;
    c.beginPath();
    c.ellipse(ox, oy + 4 * scale, padRx, padRy, 0, 0, Math.PI * 2);
    c.fill();
    c.stroke();
    const clusters = offer.food > 1 ? [[-5.5, 2.5], [5.5, 3.5], [0, -1.5]] : [[-2.5, 3], [3, 1.5]];
    for (const [dx, dy] of clusters) {
      const bx = ox + dx * scale;
      const by = oy + dy * scale;
      c.fillStyle = '#b45a52';
      c.beginPath();
      c.arc(bx, by, 5.4 * scale, 0, Math.PI * 2);
      c.fill();
      c.strokeStyle = 'rgba(116, 52, 46, 0.45)';
      c.lineWidth = 0.9;
      c.stroke();
      c.fillStyle = 'rgba(245, 240, 220, 0.82)';
      c.beginPath();
      c.arc(bx - 1.6 * scale, by - 1.7 * scale, 1.5 * scale, 0, Math.PI * 2);
      c.fill();
    }
    c.fillStyle = '#819783';
    c.beginPath();
    c.ellipse(ox + 4 * scale, oy - 4.8 * scale, 5.2 * scale, 2.3 * scale, -0.45, 0, Math.PI * 2);
    c.fill();
    c.beginPath();
    c.ellipse(ox - 4.5 * scale, oy - 4 * scale, 4.4 * scale, 2.1 * scale, 0.5, 0, Math.PI * 2);
    c.fill();
    const visitorHere = vis?.present && vis.x === offer.x && vis.y === offer.y;
    if (!visitorHere) {
      drawPill(c, ox, oy + 20 * scale, offer.food > 1 ? `留果 ×${offer.food}` : '留果', scale, 'rgba(245, 240, 220, 0.86)', '#6e3b34', 'rgba(180, 90, 82, 0.42)');
    }
  }

  // 2. 森林访客提灯与轻唤声纹
  if (vis?.present && vis.x !== null && vis.y !== null) {
    const vp = point(vis.x, vis.y);
    const vx = vp.x * w;
    const vy = vp.y * h;
    const pulse = reducedMotion ? 0.5 : 0.5 + 0.5 * Math.sin(time * (vis.posture === 'call' ? 3.4 : 1.7));
    const glow = c.createRadialGradient(vx, vy - 10 * scale, 2, vx, vy - 6 * scale, 34 * scale);
    glow.addColorStop(0, 'rgba(245, 240, 220, 0.72)');
    glow.addColorStop(0.5, 'rgba(214, 221, 183, 0.28)');
    glow.addColorStop(1, 'rgba(245, 240, 220, 0)');
    c.fillStyle = glow;
    c.beginPath();
    c.arc(vx, vy - 6 * scale, 34 * scale, 0, Math.PI * 2);
    c.fill();

    const baseRadius = (vis.posture === 'call' ? 24 + pulse * 16 : 19 + pulse * 5) * scale;
    c.strokeStyle = vis.posture === 'call' ? 'rgba(143, 180, 174, 0.92)' : 'rgba(129, 151, 131, 0.84)';
    c.lineWidth = (vis.posture === 'call' ? 2.4 : 1.8) * scale;
    c.beginPath();
    c.ellipse(vx, vy + 5 * scale, baseRadius, baseRadius * 0.54, 0, 0, Math.PI * 2);
    c.stroke();
    if (vis.posture === 'call') {
      for (let ring = 1; ring <= 2; ring++) {
        const outer = baseRadius + ring * 13 * scale;
        c.strokeStyle = `rgba(217, 177, 173, ${Math.max(0.12, 0.72 - ring * 0.22 - pulse * 0.2).toFixed(2)})`;
        c.lineWidth = 1.6;
        c.beginPath();
        c.ellipse(vx, vy + 5 * scale, outer, outer * 0.54, 0, 0, Math.PI * 2);
        c.stroke();
      }
    }

    const bob = reducedMotion ? 0 : Math.sin(time * 2.1) * 1.8 * scale;
    const ly = vy - 12 * scale + bob;
    c.fillStyle = 'rgba(60, 75, 52, 0.30)';
    c.beginPath();
    c.ellipse(vx, vy + 5 * scale, 11 * scale, 5.2 * scale, 0, 0, Math.PI * 2);
    c.fill();
    c.strokeStyle = '#6f5c49';
    c.lineWidth = 1.8 * scale;
    c.beginPath();
    c.arc(vx, ly - 9 * scale, 4.5 * scale, Math.PI, 0);
    c.stroke();
    c.fillStyle = '#8d7965';
    c.beginPath();
    c.roundRect(vx - 7.5 * scale, ly - 8 * scale, 15 * scale, 3 * scale, 1.5);
    c.roundRect(vx - 7 * scale, ly + 8 * scale, 14 * scale, 3 * scale, 1.5);
    c.fill();
    c.fillStyle = '#f5f0dc';
    c.strokeStyle = '#8d7965';
    c.lineWidth = 1.5 * scale;
    c.beginPath();
    c.roundRect(vx - 6 * scale, ly - 5 * scale, 12 * scale, 13 * scale, 3 * scale);
    c.fill();
    c.stroke();
    c.fillStyle = '#d48d4e';
    c.beginPath();
    c.ellipse(vx, ly + 2 * scale, 2.7 * scale, 4 * scale, 0, 0, Math.PI * 2);
    c.fill();
    c.fillStyle = '#fff9df';
    c.beginPath();
    c.arc(vx, ly + 2.4 * scale, 1.3 * scale, 0, Math.PI * 2);
    c.fill();

    const label = vis.posture === 'call' ? '访客 · 轻唤' : vis.posture === 'offer-food' ? '访客 · 留果' : '访客 · 静候';
    drawPill(c, vx, ly - 21 * scale, label, scale);
  }
  c.restore();
}
