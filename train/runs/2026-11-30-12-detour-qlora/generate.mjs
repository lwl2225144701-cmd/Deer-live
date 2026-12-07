import { mkdirSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { forageActionPrompt } from '../../../src/agent/forage.ts';

// 「必须绕路」训练数据生成器。
// 地图和标签都由引擎算出，不调用任何模型：BFS 在安全格上求到食物点的最短距离，
// 标签 = 唯一一个既安全、又落在最短安全路径上的第一步。
// 提示词直接复用正式循环的 forageActionPrompt，保证训练与运行时的输入完全一致。

const OUT_DIR = process.env.DETOUR_OUT || 'data/finetune/detour-pilot';
const LIFE = DEFAULT_SETTINGS.life;
const HAZARD = { hunger: 12, energy: 8 };
const ASSISTANT_PREFIX = ' thinking\n\n\n\n';

const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]];

// 可复现的伪随机数，避免每次生成不同数据
function rng(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6D2B79F5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const pick = (random, list) => list[Math.floor(random() * list.length)];
const key = (x, y) => `${x},${y}`;

// 在安全格（不踩危害）上做 BFS，得到每个格子到食物点的最短安全距离
function safeDistances(width, height, start, goal, blocked) {
  const distances = new Map([[key(goal[0], goal[1]), 0]]);
  const queue = [goal];
  while (queue.length) {
    const [x, y] = queue.shift();
    const current = distances.get(key(x, y));
    for (const [, dx, dy] of DIRS) {
      const nx = x + dx; const ny = y + dy;
      if (nx < 0 || ny < 0 || nx >= width || ny >= height) continue;
      const position = key(nx, ny);
      if (blocked.has(position) || distances.has(position)) continue;
      distances.set(position, current + 1);
      queue.push([nx, ny]);
    }
  }
  return distances;
}

function manhattan(a, b) { return Math.abs(a[0] - b[0]) + Math.abs(a[1] - b[1]); }

// 造一张「直线被危害挡住」的地图：安全路径至少比直线远 2 步。
function makeCase(random, size) {
  const start = [Math.floor(random() * (size - 2)) + 1, Math.floor(random() * (size - 2)) + 1];
  // 食物点距离 3–5 步，保证有绕路空间
  for (let attempt = 0; attempt < 60; attempt++) {
    const goal = [Math.floor(random() * size), Math.floor(random() * size)];
    const distance = manhattan(start, goal);
    if (distance < 3 || distance > 5) continue;

    // 危害：沿直线路径挑选 1–2 格，堵住"朝食物直走"的方向
    const straight = [start[0] < goal[0] ? 'east' : start[0] > goal[0] ? 'west' : null,
      start[1] < goal[1] ? 'south' : start[1] > goal[1] ? 'north' : null].filter(Boolean);
    if (!straight.length) continue;
    const blocked = new Set();
    const first = straight[Math.floor(random() * straight.length)];
    const step = DIRS.find(([id]) => id === first);
    blocked.add(key(start[0] + step[1], start[1] + step[2]));
    if (random() < 0.5) {
      const extra = pick(random, DIRS.filter(([id]) => id !== first));
      const cell = [start[0] + extra[1], start[1] + extra[2]];
      if (cell[0] >= 0 && cell[1] >= 0 && cell[0] < size && cell[1] < size) blocked.add(key(cell[0], cell[1]));
    }
    if (blocked.has(key(goal[0], goal[1])) || blocked.has(key(start[0], start[1]))) continue;

    const distances = safeDistances(size, size, start, goal, blocked);
    const safe = distances.get(key(start[0], start[1]));
    if (safe === undefined) continue;
    // 必须绕路：安全距离比直线远至少 2 步
    if (safe < distance + 2) continue;

    // 标签：既安全、又让剩余安全距离减一的那一步；要求唯一，避免同一输入有多个正确答案
    const candidates = [];
    for (const [id, dx, dy] of DIRS) {
      const nx = start[0] + dx; const ny = start[1] + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      if (blocked.has(key(nx, ny))) continue;
      if (distances.get(key(nx, ny)) === safe - 1) candidates.push(id);
    }
    if (candidates.length !== 1) continue;
    return { start, goal, blocked, safe, distance, label: candidates[0] };
  }
  return null;
}

// 少量「直走安全」的对照局面，避免模型学成"永远不朝食物走"
function makeStraightCase(random, size) {
  const start = [Math.floor(random() * (size - 2)) + 1, Math.floor(random() * (size - 2)) + 1];
  for (let attempt = 0; attempt < 40; attempt++) {
    const goal = [Math.floor(random() * size), Math.floor(random() * size)];
    const distance = manhattan(start, goal);
    if (distance < 3 || distance > 5) continue;
    const distances = safeDistances(size, size, start, goal, new Set());
    const safe = distances.get(key(start[0], start[1]));
    const candidates = [];
    for (const [id, dx, dy] of DIRS) {
      const nx = start[0] + dx; const ny = start[1] + dy;
      if (nx < 0 || ny < 0 || nx >= size || ny >= size) continue;
      if (distances.get(key(nx, ny)) === safe - 1) candidates.push(id);
    }
    if (candidates.length !== 1) continue;
    return { start, goal, blocked: new Set(), safe, distance, label: candidates[0] };
  }
  return null;
}

function buildExample(spec, size, index, split) {
  const food = 1 + (index % 3);
  const places = [{ x: spec.goal[0], y: spec.goal[1], name: '食物点', food, capacity: food }];
  let hazardIndex = 0;
  for (const position of spec.blocked) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${++hazardIndex}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const agent = {
    name: '小鹿', x: spec.start[0], y: spec.start[1],
    hunger: 62 + (index % 20), energy: 60 + (index % 25), curiosity: 30, food: 0, health: 90 + (index % 11),
  };
  const world = initialWorld({ width: size, height: size, places, agent });

  const damage = new Map();
  // 与正式代码的 PlaceDamage 字段保持一致：extraHunger / energyLoss
  for (const position of spec.blocked) damage.set(position, { tick: 1, extraHunger: HAZARD.hunger, energyLoss: HAZARD.energy });
  const remaining = manhattan(spec.start, spec.goal);
  const firstActions = DIRS.flatMap(([choice, dx, dy]) => {
    const nx = spec.start[0] + dx; const ny = spec.start[1] + dy;
    if (nx < 0 || ny < 0 || nx >= size || ny >= size) return [];
    const stepDamage = damage.get(key(nx, ny));
    return [{
      choice,
      toward: manhattan([nx, ny], spec.goal) < remaining,
      ...(stepDamage ? { observedDamage: stepDamage } : {}),
    }];
  });
  const target = { place: '食物点', goal: `${spec.goal[0]},${spec.goal[1]}`, food, firstActions };
  const prompt = forageActionPrompt(world, LIFE, target, [], []);
  return {
    caseId: `${split}-${index}`,
    size,
    start: spec.start,
    goal: spec.goal,
    hazards: [...spec.blocked],
    detour: spec.safe - spec.distance,
    label: spec.label,
    messages: [
      { role: 'user', content: prompt.messages[0].content },
      { role: 'assistant', content: `${ASSISTANT_PREFIX}${JSON.stringify({ choice: spec.label })}` },
    ],
  };
}

function buildSplit(split, count, seed, size, detourShare) {
  const random = rng(seed);
  const rows = [];
  let guard = 0;
  while (rows.length < count && guard++ < count * 40) {
    const wantsDetour = random() < detourShare;
    const spec = wantsDetour ? makeCase(random, size) : makeStraightCase(random, size);
    if (!spec) continue;
    rows.push(buildExample(spec, size, rows.length, split));
  }
  if (rows.length < count) throw new Error(`${split} 只生成 ${rows.length}/${count} 条，放宽条件`);
  return rows;
}

const PLAN = [
  { split: 'train', count: Number(process.env.DETOUR_TRAIN || 240), seed: 11, size: 7, detourShare: 0.8 },
  { split: 'valid', count: Number(process.env.DETOUR_VALID || 48), seed: 23, size: 8, detourShare: 0.8 },
  { split: 'test', count: Number(process.env.DETOUR_TEST || 96), seed: 37, size: 9, detourShare: 0.8 },
];

mkdirSync(OUT_DIR, { recursive: true });
const summary = {};
for (const plan of PLAN) {
  const rows = buildSplit(plan.split, plan.count, plan.seed, plan.size, plan.detourShare);
  const file = resolve(OUT_DIR, `${plan.split}.jsonl`);
  writeFileSync(file, rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  const detour = rows.filter(row => row.detour > 0).length;
  summary[plan.split] = { file, count: rows.length, size: plan.size, detour, straight: rows.length - detour };
  const labels = {};
  for (const row of rows) labels[row.label] = (labels[row.label] || 0) + 1;
  summary[plan.split].labels = labels;
  summary[plan.split].detourSteps = [...new Set(rows.filter(r => r.detour > 0).map(r => r.detour))].sort();
}
console.log(JSON.stringify(summary, null, 2));