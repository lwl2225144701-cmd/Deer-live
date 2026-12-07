import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { initialWorld } from '../../../src/world/world.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';
import { buildLocalMap, observeHazards } from './planning.ts';
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const report = JSON.parse(readFileSync(join(root, 'train/runs/2026-12-01-13-local-plan/first-step-report.json'), 'utf8'));
const cases = readFileSync(join(root, 'data/finetune/detour-pilot/test.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const HAZARD = { hunger: 12, energy: 8 };
const rows = [];
for (const item of cases) {
  const saved = report.rows.find(row => row.caseId === item.caseId);
  const oldPrompt = JSON.parse(item.messages[0].content);
  const places = [{ x: item.goal[0], y: item.goal[1], name: '食物点', food: 2, capacity: 2 }];
  for (const [index, position] of item.hazards.entries()) {
    const [x, y] = position.split(',').map(Number);
    places.push({ x, y, name: `雾泽${index + 1}`, food: 0, capacity: 0, hazard: { ...HAZARD } });
  }
  const life = { ...DEFAULT_SETTINGS.life, visionRadius: 6 };
  const world = initialWorld({ width: item.size, height: item.size, places, agent: { name: '小鹿', x: item.start[0], y: item.start[1], hunger: oldPrompt.body.hunger, energy: oldPrompt.body.energy, curiosity: 30, food: 0, health: oldPrompt.body.health } });
  const observed = observeHazards(world, item.hazards.map(position => position.split(',').map(Number)), life);
  const map = buildLocalMap(world, life, () => observed);
  let value = null;
  try { value = JSON.parse(saved.plan.raw.trim().replace(/^thinking\s*/, '')); } catch {}
  const first = value?.mode === 'forage' && Array.isArray(value.route) ? value.route[0] : null;
  const target = map.foodTargets.find(target => target.goal === value?.goal);
  const step = target?.firstSteps.find(step => step.choice === first);
  rows.push({ caseId: item.caseId, detour: item.detour, expectedUnique: item.label, first,
    safe: Boolean(step?.status === 'available'),
    optimalFlexible: Boolean(step?.status === 'available' && target.reachable && step.remainingDistance === target.shortestDistance - 1),
    optimalUnique: first === item.label,
    fullPlanValid: saved.plan.error === null,
  });
}
const rate = (list, predicate) => `${list.filter(predicate).length}/${list.length}`;
const summary = {};
for (const [group, subset] of [['all', rows], ['detour', rows.filter(row => row.detour > 0)], ['straight', rows.filter(row => row.detour === 0)]]) {
  summary[group] = { rows: subset.length, safeFirstStep: rate(subset, row => row.safe), optimalFlexible: rate(subset, row => row.optimalFlexible), optimalUnique: rate(subset, row => row.optimalUnique), fullPlanValid: rate(subset, row => row.fullPlanValid) };
}
writeFileSync(join(root, 'train/runs/2026-12-01-13-local-plan/first-step-salvaged.json'), JSON.stringify({ note: '从已保存的原始计划输出补算首步；完整路线合法性单独统计。旧基线未发送归档答案。', summary, rows }, null, 2) + '\n');
console.log(JSON.stringify(summary, null, 2));
