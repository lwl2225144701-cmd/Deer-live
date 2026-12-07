import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = join(root, 'train/runs/2026-12-02-17-long-life');
const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
const prompts = readFileSync(join(dir, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
assert.equal(report.trainingSteps, 0);
assert.equal(report.limits.maxLifeSteps, 48);
assert.equal(report.limits.restartAfter, 24);
assert.equal(report.limits.roundMinutes, 75);
assert.equal(report.trajectories.length, 4);
assert.ok(prompts.every(prompt => prompt.messages.length === 1 && prompt.messages[0].role === 'user'));
for (const row of report.trajectories) {
  assert.ok(row.stepsCompleted <= 48);
  if (row.status === 'not-run') continue;
  const path = join(dir, 'trajectories', `${row.trajectoryId}.json`);
  assert.ok(existsSync(path));
  const trajectory = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(trajectory.steps.length, row.stepsCompleted);
  assert.ok(trajectory.steps.length <= 48);
  if (trajectory.steps.length >= 25) {
    assert.ok(trajectory.restart);
    assert.equal(trajectory.restart.lifeStep, 24);
    assert.equal(trajectory.restart.consistency.worldEqual, true);
    assert.equal(trajectory.restart.consistency.goalEqual, true);
    assert.equal(trajectory.restart.consistency.allHazardsEqual, true);
    assert.equal(trajectory.restart.consistency.visibleHazardsEqual, true);
  }
}
for (const [file, meta] of Object.entries(manifest.files)) {
  const data = readFileSync(join(dir, file));
  assert.equal(createHash('sha256').update(data).digest('hex'), meta.sha256);
  assert.equal(data.length, meta.bytes);
}
console.log(JSON.stringify({ ok: true, runs: report.trajectories.length, completed: report.summary.completedRuns, partial: report.summary.partialRuns, notRun: report.summary.notRun, prompts: prompts.length, manifestFiles: Object.keys(manifest.files).length }, null, 2));
