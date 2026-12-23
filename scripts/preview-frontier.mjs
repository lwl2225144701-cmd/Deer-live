// Isolated Godot 3D habitat study. No application server, inference, config or live store.
import { mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { spawnSync } from 'node:child_process';
import assert from 'node:assert/strict';
import { canStep, channel, footing } from '../src/world/passage.ts';
import { cottageOf, naturalSeason, naturalWeather, foodAvailable } from '../src/world/world.ts';
import { terrainFromPlaces } from '../src/world/procedural-forest.ts';

// The V3 valley is a frozen generator sample. The growth worktree need not load
// another branch, play a live save or depend on the other agent's ecology code.
const { world: base, seed, profiles } = JSON.parse(readFileSync(new URL('./valley-2038.json', import.meta.url)));
const isSanctuaryAt = (w, x, y) =>
  w.places.some((p) => man(p, { x, y }) <= (p.sanctuary?.radius ?? (p === cottageOf(w) ? 2 : -1)));
const key = (p) => p.x + ',' + p.y;
const man = (a, b) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
function* rect(x0, y0, x1, y1) {
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) yield { x, y };
}
const presets = [
  { x: 0, y: 0, r: 21, b: 8, name: '旧林谷地', cover: '林间旧居', light: 1, moist: 0.55 },
  { x: 22, y: 0, r: 39, b: 8, name: '风口山脊', cover: '避风崖下', light: 1.2, moist: 0.32 },
  { x: 0, y: 9, r: 21, b: 19, name: '下游河湾', cover: '柳树洼地', light: 0.85, moist: 0.82 },
  { x: 22, y: 9, r: 39, b: 19, name: '背阴松林', cover: '倒木树洞', light: 0.7, moist: 0.6 },
];
function expand(old, seed) {
  let state = seed ^ 0x13571;
  function rng() {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 4294967296;
  }
  const map = structuredClone(old);
  map.width = 40;
  map.height = 20;
  const river = channel(old);
  for (let i = 1; i < 4; i++) {
    const { x, y, r, b, cover } = presets[i];
    const cells = Array.from(rect(x, y, r, b)).filter((p) => p.x !== river?.x && !(river?.x === 1 && p.x === 0));
    const placed = [];
    function pick(allowed, weight = () => 0) {
      let best,
        score = -Infinity;
      for (const p of cells) {
        if (!allowed(p) || placed.some((q) => man(p, q) === 0)) continue;
        const d = Math.min(5, ...placed.map((q) => man(p, q)));
        const s = d * 0.75 + weight(p) + rng() * 1.7;
        if (s > score) {
          score = s;
          best = p;
        }
      }
      assert(best);
      placed.push(best);
      return best;
    }
    const dens = [];
    for (let j = 0; j < 2; j++) {
      const pt = pick(
        (p) =>
          p.x > x &&
          p.x < r &&
          p.y > y &&
          p.y < b &&
          p.x >= (j ? x + Math.floor((r - x) / 2) : x) &&
          p.x <= (j ? r : x + Math.floor((r - x) / 2)),
        (p) => -0.5 * man(p, { x: x + Math.floor((r - x) * (j ? 0.75 : 0.25)), y: y + Math.floor((b - y) / 2) }),
      );
      dens.push(pt);
      map.places.push({
        ...pt,
        name: cover + (j + 1),
        capacity: 0,
        food: 0,
        sanctuary: { radius: 1, kind: ['', 'hollow', 'cove', 'glade'][i] },
      });
    }
    const kinds = ['winter_forage', 'spring_sprout', 'summer_berry', 'autumn_nut'],
      names = ['雪下根茎', '林下嫩芽', '野莓', '林间橡果'];
    const mix = [[0], [0, 3, 2, 0, 1], [1, 2, 1, 3, 0], [3, 0, 3, 1, 2]][i];
    const scale = ((r - x + 1) * (b - y + 1)) / 198;
    const safe = Math.round(13 * scale),
      risk = Math.round(4 * scale);
    for (let j = 0; j < safe + risk; j++) {
      const id = mix[j % mix.length],
        danger = j >= safe;
      const pt = pick(
        (p) =>
          (!danger || Math.abs(p.x - river.x) > 1) &&
          !dens.some((q) => man(p, q) <= 1) &&
          !isSanctuaryAt(map, p.x, p.y),
      );
      map.places.push({
        ...pt,
        name: (danger ? ['', '荆棘莓丛', '泥沼莓丛', '暗隙菌菇圈'][i] : names[id]) + '·' + i + '-' + (j + 1),
        capacity: 2,
        food: 2,
        foodKind: danger ? 'hazard_forage' : kinds[id],
        foodRegrowEveryTicks: [36, 52, 53, 48][id],
        ...(danger ? { hazard: { hunger: 4, energy: 5 } } : {}),
      });
    }
  }
  assert.deepEqual(map.places.slice(0, old.places.length), old.places);
  assert.equal(new Set(map.places.map(key)).size, map.places.length);
  return map;
}
function evaluate(w) {
  const open = new Map(),
    idx = (p) => p.y * w.width + p.x,
    hazard = new Set(w.places.filter((p) => p.hazard).map(key));
  for (const p of rect(0, 0, w.width - 1, w.height - 1))
    if (footing(w, p.x, p.y) !== 'deep' && !hazard.has(key(p))) open.set(idx(p), p);
  const adj = new Map();
  for (const [id, p] of open) {
    const next = [];
    for (const [dx, dy] of [
      [1, 0],
      [0, 1],
      [-1, 0],
      [0, -1],
    ]) {
      const q = { x: p.x + dx, y: p.y + dy };
      if (q.x >= 0 && q.x < w.width && open.has(idx(q)) && canStep(w, p, q)) next.push(idx(q));
    }
    adj.set(id, next);
  }
  function dist(roots) {
    const q = roots.slice(),
      d = new Map(q.map((i) => [i, 0]));
    for (let k = 0; k < q.length; k++) {
      const p = q[k];
      for (const n of adj.get(p))
        if (!d.has(n)) {
          q.push(n);
          d.set(n, d.get(p) + 1);
        }
    }
    return d;
  }
  const accessible = dist([idx(cottageOf(w))]);
  const food = w.places.filter((p) => p.capacity > 0 && !p.hazard && accessible.has(idx(p))).map(idx);
  const dens = [...accessible.keys()].filter((i) => isSanctuaryAt(w, open.get(i).x, open.get(i).y));
  const foodDist = dist(food),
    denDist = dist(dens);
  const field = (d) => Array.from({ length: w.width * w.height }, (_, i) => (accessible.has(i) ? d.get(i) : null));
  const summary = (d) => {
    const all = [...accessible.keys()].map((i) => d.get(i)).sort((a, b) => a - b);
    return {
      mean: all.reduce((a, b) => a + b) / all.length,
      p90: all[Math.ceil(all.length * 0.9) - 1],
      max: all.at(-1),
    };
  };
  return {
    stats: { n: food.length, ground: accessible.size, food: summary(foodDist), den: summary(denDist) },
    fields: [field(foodDist), field(denDist)],
    river: channel(w),
  };
}
// Offline ecology illustration. Small foragers follow a local rule, one orthogonal step at most per turn.
// Static distances above never use future inventory or these simulated animals.
function almanac(w, seed) {
  const nodes = new Map(),
    sources = w.places.filter((p) => p.capacity > 0 && !p.hazard).map((p) => structuredClone(p));
  const avoid = new Set(w.places.filter((p) => p.hazard).map(key));
  for (const p of rect(0, 0, w.width - 1, w.height - 1))
    if (footing(w, p.x, p.y) !== 'deep' && !avoid.has(key(p))) nodes.set(key(p), p);
  const region = (p) => presets.findIndex((z) => p.x >= z.x && p.x <= z.r && p.y >= z.y && p.y <= z.b);
  const neighbors = (p) =>
    [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]
      .map(([dx, dy]) => nodes.get(p.x + dx + ',' + (p.y + dy)))
      .filter((q) => q && canStep(w, p, q) && region(p) === region(q));
  const weather = [...year, ...year.slice(0, 96)];
  const pockets = presets.map((z, i) => {
    const dens = w.places.filter((p) => p.sanctuary && region(p) === i);
    const nest = dens[0] ?? cottageOf(w);
    const pos = nodes.get(key(nest));
    return {
      id: i,
      pos,
      home: pos,
      reserve: 0,
      carry: 0,
      stashed: 0,
      seedlings: 0,
      hunger: 12 + i * 4,
      action: '在窝旁听风',
      wet: z.moist,
      stock: sources.filter((p) => region(p) === i),
      forgot: 0,
    };
  });
  const frames = [];
  for (let t = 0; t < weather.length; t++) {
    const [s, rain] = weather[t];
    for (const a of pockets) {
      const z = presets[a.id];
      if (t) {
        a.wet = Math.max(
          0,
          Math.min(
            1,
            a.wet +
              (rain === 'rain' ? 0.035 : rain === 'snow' ? 0.015 : 0) -
              0.011 * z.light +
              0.016 * (z.moist - a.wet),
          ),
        );
        for (const p of a.stock) {
          p.progress = (p.progress || 0) + (0.5 + a.wet) / p.cadence[s];
          if (p.progress >= 1) {
            p.progress -= 1;
            p.food = Math.min(p.capacity, p.food + 1);
          }
        }
        a.hunger += 1;
        if (t % 2 === a.id % 2) {
          const autumn = s === 'autumn',
            winter = s === 'winter';
          const atHome = key(a.pos) === key(a.home);
          if (s === 'spring' && t >= 384 && a.reserve + a.forgot > 0 && a.wet >= 0.43) {
            a.seedlings += a.reserve + a.forgot;
            a.reserve = 0;
            a.forgot = 0;
            a.action = '余下的种子发芽';
            continue;
          }
          if (atHome && a.carry) {
            a.carry = 0;
            a.stashed++;
            if ((a.id * 7 + seed + 3 * a.stashed) % 5 === 0) a.forgot++;
            else a.reserve++;
            a.action = '将坚果埋在窝边';
            continue;
          }
          if (winter && atHome && a.reserve > 0 && a.hunger >= 18) {
            a.reserve--;
            a.hunger -= 18;
            a.action = '挖出一枚藏果过冬';
            continue;
          }
          const home = a.carry || (winter && a.reserve > 0);
          if (!home && a.hunger < 18 && (!autumn || a.reserve >= 8)) {
            a.action = winter ? '避寒休息' : '停下梳理尾毛';
            continue;
          }
          const stash = autumn && a.hunger < 18;
          const edible = a.stock.filter(
            (p) => p.food && foodAvailable(p, t) && (!stash || p.foodKind === 'autumn_nut'),
          );
          const goal = new Map((home ? [a.home] : edible).map((p) => [key(p), p]));
          const q = [a.pos],
            prev = new Map([[key(a.pos), null]]);
          let end;
          for (let k = 0; k < q.length; k++) {
            const cur = q[k];
            if (goal.has(key(cur))) {
              end = cur;
              break;
            }
            for (const n of neighbors(cur))
              if (!prev.has(key(n))) {
                prev.set(key(n), cur);
                q.push(n);
              }
          }
          if (!end) {
            a.action = stash ? '附近没有成熟坚果' : '继续寻找食物';
            continue;
          }
          if (key(end) === key(a.pos)) {
            if (home) {
              a.action = '在窝旁躲雪';
              continue;
            }
            const p = goal.get(key(a.pos));
            p.food--;
            if (stash) {
              a.carry = 1;
              a.action = '衔起一枚坚果';
            } else {
              a.hunger -= 18;
              a.action = '在' + p.name.split('·')[0] + '取食';
            }
          } else {
            while (key(prev.get(key(end))) !== key(a.pos)) end = prev.get(key(end));
            assert(man(end, a.pos) === 1 && canStep(w, a.pos, end));
            a.pos = end;
            a.action = home ? '往窝边赶路' : stash ? '去找坚果' : '在林下觅食';
          }
        }
      }
    }
    assert(sources.every((p) => p.food >= 0 && p.food <= p.capacity));
    frames.push([
      s,
      rain,
      sources.map((p) => (foodAvailable(p, t) ? p.food : 0)),
      pockets.map((a) => [
        a.pos.x,
        a.pos.y,
        a.action,
        a.reserve,
        Math.round(100 * a.wet),
        a.seedlings,
        a.stashed,
        a.forgot,
      ]),
    ]);
  }
  return frames;
}

// Authoring preview only. Do not register the wider map as an existing save.
const year = Array.from({ length: 384 }, (_, i) => [naturalSeason(i), naturalWeather(i)]);
const world = expand(base, seed);
for (const p of world.places) if (p.capacity && !p.cadence) p.cadence = profiles[p.foodKind];
const frames = almanac(world, seed);
const { fields, stats, river } = evaluate(world);
assert.equal(stats.n, 53);
assert.equal(fields[1][8 * 40 + 16], 6);
assert.equal(evaluate(base).fields[1][8 * 22 + 16], 12);
assert.deepEqual(almanac(world, seed), frames);
assert(frames[287][3].every((a) => a[6] > 0));
assert(frames[479][3].some((a) => a[5] > 0));
const edges = [];
for (const p of rect(0, 0, world.width - 1, world.height - 1)) {
  if (footing(world, p.x, p.y) === 'deep') continue;
  for (const q of [
    { x: p.x + 1, y: p.y },
    { x: p.x, y: p.y + 1 },
  ]) {
    if (q.x < world.width && q.y < world.height && canStep(world, p, q)) edges.push([p.x, p.y, q.x, q.y]);
  }
}
const data = { seed, world, terrainView: terrainFromPlaces(base), passageView: river, frames, edges };
console.log('3D habitat study', world.width, world.height, stats, edges.length, 'adjacent pairs');
const dir = mkdtempSync(join(tmpdir(), 'deer-frontier-'));
try {
  const fixture = join(dir, 'scene.json');
  writeFileSync(fixture, JSON.stringify(data));
  const args = process.argv.slice(2);
  const project = fileURLToPath(new URL('../godot', import.meta.url));
  const flags = args.includes('--check') ? ['--headless'] : ['--resolution', '1440x810'];
  if (args.includes('--bench') || args.some((a) => a.startsWith('--out='))) flags.push('--fixed-fps', '30', '--disable-vsync');
  const result = spawnSync(
    'godot',
    [...flags, '--path', project, '--script', 'res://tests/frontier_preview.gd', '--', fixture, ...args],
    { stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  rmSync(dir, { recursive: true, force: true });
}
