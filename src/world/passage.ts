// Units in this table are grid coordinates, except for fallen timber and saplings
// (metres). Godot consumes the same table. One logical step spans three metres.
import woodland from './woodland.json' with {type:'json'};
import { inWorldBounds, outerFooting, type FrontierState } from './frontier.ts';

export type Cell = { x: number; y: number };
type MapData = {
  width?: number;
  height?: number;
  frontier?: FrontierState;
  places: readonly (Cell & {name:string; capacity:number})[];
};
export function channel(w: MapData) {
  const stream = w.places.find(p => /溪流$/.test(p.name));
  const bridge = w.places.find(p => /浅滩$/.test(p.name));
  if (!stream || !bridge || stream.x !== bridge.x) return null;
  return { x: stream.x, bridge: bridge.y, ford: bridge.y - 1 };
}

export function footing(w: MapData, x: number, y: number) {
  if (w.frontier && w.width !== undefined && w.height !== undefined && (x < 0 || x >= w.width || y < 0 || y >= w.height)) {
    return outerFooting(w.frontier, x, y);
  }
  const river = channel(w);
  const p = w.places.find(q => q.x === x && q.y === y);
  if (river && x === river.x) {
    if (y === river.bridge) return 'bridge';
    if (y === river.ford || (p?.capacity ?? 0) > 0 || (p && /涉水滩$|浅滩$/.test(p.name))) return 'ford';
    return 'deep';
  }
  if (p && /溪流$|池塘$|浅池$|深水$|悬崖$/.test(p.name)) return 'deep';
  return 'land';
}

export function canStep(w: MapData, a:Cell, b:Cell) {
  // Existing saves on a newly blocked tile may still step ashore.
  if (footing(w,b.x,b.y) === 'deep') return false;
  const river = channel(w);
  const insideCoreY = a.y >= 0 && b.y >= 0 && (w.height === undefined || (a.y < w.height && b.y < w.height));
  return !river || !insideCoreY || a.x !== river.x || b.x !== river.x;
}

// Two-tile burst sprint along a cardinal axis: requires firm, unobstructed ground across both cells.
export function canSprint(w: MapData & { width: number; height: number }, from: Cell, dx: number, dy: number): Cell | null {
  if (!Number.isInteger(dx) || !Number.isInteger(dy) || Math.abs(dx) + Math.abs(dy) !== 1) return null;
  const mid: Cell = { x: from.x + dx, y: from.y + dy };
  const dest: Cell = { x: from.x + dx * 2, y: from.y + dy * 2 };
  if (!inWorldBounds(w, mid.x, mid.y) || !inWorldBounds(w, dest.x, dest.y)) return null;
  if (!canStep(w, from, mid) || !canStep(w, mid, dest)) return null;
  if (footing(w, mid.x, mid.y) === 'ford' || footing(w, dest.x, dest.y) === 'ford') return null;
  if (!clearLine(w, from, dest, false)) return null;
  return dest;
}

function separation(a:Cell,b:Cell,x:number,y:number) {
  const dx=b.x-a.x, dy=b.y-a.y;
  const t=Math.min(1,Math.max(0,((x-a.x)*dx+(y-a.y)*dy)/(dx*dx+dy*dy || 1)));
  return Math.hypot(x-a.x-t*dx,y-a.y-t*dy)*3;
}

// The renderer shifts trees out of the centre of a tile to leave room to
// forage. Bound the swept trunk over the whole range of random tree scales.
function trunk(x:number,y:number,radius:number) {
  const dx=x-Math.round(x), dy=y-Math.round(y);
  const d=Math.hypot(dx,dy);
  const shift=Math.max(0,radius+0.98-3*d)/2;
  return {x:x+(d ? dx/d : 1)*shift/3,y:y+(d ? dy/d : 0)*shift/3,radius:radius+shift};
}
const trees = [
  ...woodland.oak.map(([x,y])=>trunk(x,y,1.1*1.22)),
  ...woodland.pine.map(([x,y])=>trunk(x,y,0.48*1.25)),
  ...woodland.stump.map(([x,y])=>trunk(x,y,0.66)),
  ...woodland.saplings.map(([x,y])=>trunk(x/3-0.5,y/3-0.5,1.1*0.54)),
];

// Direct sight and a body-width leap are stricter than walking around a prop.
export function clearLine(w:MapData,a:Cell,b:Cell, leap=false) {
  const pad=leap ? 0.86 : 0;
  for (const p of w.places) {
    const radius = /小屋$|木屋$|住所$|洞口$/.test(p.name) ? (leap ? 3.2 : 2.6)
      : !p.capacity && /树|岩石|石块|苔岩|倒木|悬崖/.test(p.name) ? 1.05 : 0;
    if (radius && separation(a,b,p.x,p.y) <= radius+pad) return false;
    if (!leap && /灌木|密林|荆棘|莓丛/.test(p.name) && separation(a,b,p.x,p.y)<0.8
      && Math.hypot(a.x-b.x,a.y-b.y)>2) return false;
  }
  const river=channel(w);
  if (!river) return true;
  const inValleyY = Math.max(a.y, b.y) >= 0 && Math.min(a.y, b.y) < (w.height ?? 20);
  if (leap && inValleyY && Math.min(a.x,b.x) <= river.x+1 && Math.max(a.x,b.x) >= river.x-1) return false;
  // Willows move laterally with the banks. Allow for the bend, trunk lean
  // and clearance from the nearest forage point.
  for (const [x,y] of woodland.willow) {
    const bankX = river.x+Math.sign(x-5)*1.5;
    if (separation(a,b,bankX,y)<1.65+pad) return false;
  }
  const pine=w.places.find(p=>p.name.endsWith('松林入口'));
  if (pine && separation(a,b,pine.x-0.56,pine.y+0.58)<1.65) return false;
  for (const t of trees) {
    if (separation(a,b,t.x,t.y) <= t.radius+pad) return false;
  }
  for (const [x,y,u,v] of woodland.logs) {
    for (let i=0;i<=8;i++) {
      if (separation(a,b,(x+(u-x)*i/8)/3-0.5,(y+(v-y)*i/8)/3-0.5)<0.45+pad) return false;
    }
  }
  return true;
}
