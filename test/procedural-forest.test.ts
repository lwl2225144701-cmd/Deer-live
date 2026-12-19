import test from 'node:test';
import assert from 'node:assert/strict';
import {
  describeProceduralForest,
  generateProceduralForest,
  parseProceduralLayout,
  parseProceduralPreset,
} from '../src/world/procedural-forest.ts';
import {
  cottageOf,
  initialWorld,
  isShelterPlace,
  keepsakeForCurrentLocation,
  validateWorld,
} from '../src/world/world.ts';
import { loadSettings } from '../src/config/settings.ts';

test('procedural forest generation is deterministic for identical seed and options', () => {
  const a = generateProceduralForest({ seed: 2026, layout: 'valley-anchored', preset: 'balanced' });
  const b = generateProceduralForest({ seed: 2026, layout: 'valley-anchored', preset: 'balanced' });
  assert.deepEqual(a, b);

  const c = generateProceduralForest({ seed: 9101, layout: 'free-topology', preset: 'harsh' });
  const d = generateProceduralForest({ seed: 9101, layout: 'free-topology', preset: 'harsh' });
  assert.deepEqual(c, d);
});

test('procedural forest produces valid playable worlds across 60 diverse seeds, layouts, and presets', () => {
  const layouts = ['valley-anchored', 'free-topology'] as const;
  const presets = ['balanced', 'lush', 'harsh'] as const;

  for (let i = 0; i < 60; i++) {
    const seed = 1000 + i * 37;
    const layout = layouts[i % layouts.length]!;
    const preset = presets[i % presets.length]!;
    const res = generateProceduralForest({ seed, layout, preset });

    // Must pass native World validation cleanly
    const world = initialWorld({
      width: res.world.width,
      height: res.world.height,
      places: res.world.places,
      agent: {
        name: '小鹿',
        x: res.spawn.x,
        y: res.spawn.y,
        hunger: 20,
        energy: 80,
        curiosity: 40,
        food: 0,
        health: 100,
      },
    });
    assert.doesNotThrow(() => validateWorld(world));

    // Must have an authentic shelter detected by world.ts, with zero hazard
    const cottage = cottageOf(world);
    assert.ok(cottage, `seed=${seed} 缺少庇护小屋`);
    assert.equal(isShelterPlace(cottage), true);
    assert.equal(cottage.hazard, undefined);
    assert.equal(cottage.capacity, 0);
    assert.equal(cottage.x, res.spawn.x);
    assert.equal(cottage.y, res.spawn.y);

    // Must have safe starter food near shelter & BFS hazard-free reachability to >= 5 safe food spots
    const safeFoodPlaces = res.world.places.filter(p => p.capacity > 0 && !p.hazard);
    assert.ok(safeFoodPlaces.length >= 6, `seed=${seed} 安全食物点偏少：${safeFoodPlaces.length}`);
    assert.ok(res.stats.reachableSafeFoodCount >= 5, `seed=${seed} BFS 安全可达食物点偏少：${res.stats.reachableSafeFoodCount}`);
    const nearestSafeDist = Math.min(
      ...safeFoodPlaces.map(p => Math.abs(p.x - res.spawn.x) + Math.abs(p.y - res.spawn.y)),
    );
    assert.ok(nearestSafeDist <= 6, `seed=${seed} 起手最近安全果丛过远：${nearestSafeDist}`);

    // Hazards must never be adjacent to shelter (dist > 2) and must match preset expectation
    const hazards = res.world.places.filter(p => p.hazard);
    assert.ok(hazards.length >= 1, `seed=${seed} 缺少隐性险地`);
    for (const h of hazards) {
      const dist = Math.abs(h.x - res.spawn.x) + Math.abs(h.y - res.spawn.y);
      assert.ok(dist > 2, `seed=${seed} 险地 ${h.name}@(${h.x},${h.y}) 距小屋过近 (${dist})`);
      assert.ok((h.hazard?.energy ?? 0) >= 3);
    }

    // Must have at least 2 seasonal foodCycle spots
    const cycles = res.world.places.filter(p => p.foodCycle);
    assert.ok(cycles.length >= 2, `seed=${seed} 季节周期点不足`);

    // Godot 3D _classify_place_kind compatibility check: food bushes must not be misclassified as tree/stump/water
    for (const p of res.world.places) {
      if (p.capacity > 0 && !p.name.includes('林入口')) {
        assert.ok(!p.name.includes('树'), `seed=${seed} 食物点 ${p.name} 含“树”字会被 Godot 3D 误判为橡树`);
        assert.ok(!/岩石|石块|苔岩|洞口|塘|池/.test(p.name), `seed=${seed} 食物点 ${p.name} 会被 Godot 3D 误判为非食物地标`);
        assert.ok(!/溪流$|浅滩$|小屋$|木屋$|住所$/.test(p.name), `seed=${seed} 食物点 ${p.name} 后缀冲突`);
      }
    }

    // Valley-anchored mode keeps cottage west, stream around x=5, highland meadow east
    if (layout === 'valley-anchored') {
      assert.equal(res.streamX, 5);
      assert.ok(cottage.x >= 1 && cottage.x <= 2, `valley-anchored 小屋应在西侧草地，实际 x=${cottage.x}`);
    }
  }
});

test('free-topology genuinely randomizes zone order, shelter side, and hazard coordinates', () => {
  const shelterXs = new Set<number>();
  const hazardCoordSigs = new Set<string>();
  const zoneOrderSigs = new Set<string>();

  for (let s = 1; s <= 24; s++) {
    const res = generateProceduralForest({ seed: 5000 + s * 17, layout: 'free-topology', preset: 'balanced' });
    shelterXs.add(res.shelter.x);
    hazardCoordSigs.add(
      res.world.places
        .filter(p => p.hazard)
        .map(p => `${p.x},${p.y}`)
        .join(';'),
    );
    zoneOrderSigs.add(res.zones.map(z => z.kind).join(','));
  }

  assert.ok(shelterXs.size >= 6, `free-topology 小屋 X 坐标多样性不足：${[...shelterXs].join(',')}`);
  assert.ok(hazardCoordSigs.size >= 16, `free-topology 险地坐标多样性不足：${hazardCoordSigs.size}`);
  assert.ok(zoneOrderSigs.size >= 12, `free-topology 生态带排序多样性不足：${zoneOrderSigs.size}`);
});

test('procedural forest supports compact custom dimensions and authentic keepsake biomes', () => {
  const compact = generateProceduralForest({ seed: 77, width: 14, height: 7, layout: 'free-topology', preset: 'lush' });
  assert.equal(compact.world.width, 14);
  assert.equal(compact.world.height, 7);
  assert.ok(compact.stats.reachableSafeFoodCount >= 3);

  const world = initialWorld({
    width: compact.world.width,
    height: compact.world.height,
    places: compact.world.places,
    agent: { name: '小鹿', x: compact.spawn.x, y: compact.spawn.y, hunger: 20, energy: 80, curiosity: 40, food: 0, health: 100 },
  });
  validateWorld(world);

  // Verify pine & meadow & stream names still map cleanly to keepsake kinds
  const pine = world.places.find(p => /松林|松根|倒木/.test(p.name));
  const meadow = world.places.find(p => /花甸|草莓|向阳/.test(p.name));
  const stream = world.places.find(p => /溪|浅滩|池塘|湿地|苔岩/.test(p.name));
  assert.ok(pine && meadow && stream);
  assert.equal(keepsakeForCurrentLocation({ ...world, agent: { ...world.agent, x: pine.x, y: pine.y } })?.kind, 'pinecone');
  assert.equal(keepsakeForCurrentLocation({ ...world, agent: { ...world.agent, x: meadow.x, y: meadow.y } })?.kind, 'wildflower');
  assert.equal(keepsakeForCurrentLocation({ ...world, agent: { ...world.agent, x: stream.x, y: stream.y } })?.kind, 'pebble');

  const ascii = describeProceduralForest(compact);
  assert.match(ascii, /seed=77/);
  assert.match(ascii, /H/);
});

test('loadSettings supports opt-in DEER_LIVE_WORLD_SEED without breaking default config', () => {
  const loaded = loadSettings({
    DEER_LIVE_CONFIG: '',
    DEER_LIVE_WORLD_SEED: '2026',
    DEER_LIVE_WORLD_LAYOUT: 'free-topology',
    DEER_LIVE_WORLD_PRESET: 'harsh',
  });
  assert.ok(loaded.procedural);
  assert.equal(loaded.procedural.seed, 2026);
  assert.equal(loaded.procedural.layout, 'free-topology');
  assert.equal(loaded.procedural.preset, 'harsh');
  assert.equal(loaded.settings.initialWorld.width, 22);
  assert.equal(loaded.settings.initialWorld.height, 9);
  assert.equal(loaded.settings.initialWorld.agent.x, loaded.procedural.spawn.x);
  assert.equal(loaded.settings.initialWorld.agent.y, loaded.procedural.spawn.y);
  assert.match(String(loaded.worldPath), /^procedural:seed=2026,layout=free-topology,preset=harsh$/);

  // Invalid values throw clear validation errors
  assert.throws(() => loadSettings({ DEER_LIVE_CONFIG: '', DEER_LIVE_WORLD_SEED: 'abc' }), /DEER_LIVE_WORLD_SEED/);
  assert.throws(() => parseProceduralLayout('invalid'), /拓扑布局/);
  assert.throws(() => parseProceduralPreset('invalid'), /生态难度/);
});
