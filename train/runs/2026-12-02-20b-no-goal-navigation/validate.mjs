import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const dir = join(root, 'train/runs/2026-12-02-20b-no-goal-navigation');
const report = JSON.parse(readFileSync(join(dir, 'report.json'), 'utf8'));
const manifest = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
const prompts = readFileSync(join(dir, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const replies = readFileSync(join(dir, 'replies.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
assert.equal(report.trainingSteps, 0);
assert.equal(report.maxTotalLifeSteps, 32);
assert.equal(report.roundLimitMinutes, 20);
assert.equal(report.scenarios.length, 2);
assert.ok(prompts.every(prompt => prompt.messages.length === 1 && prompt.messages[0].role === 'user'));
for (const row of report.scenarios) {
  if (row.status === 'not-run') continue;
  const path = join(dir, 'trajectories', `${row.layoutId}.json`);
  assert.ok(existsSync(path));
  const trajectory = JSON.parse(readFileSync(path, 'utf8'));
  assert.equal(trajectory.steps.length + 5, Math.max(5, trajectory.steps.at(-1)?.lifeStep ?? 5));
}
for (const [file, meta] of Object.entries(manifest.files)) {
  const data = readFileSync(join(dir, file));
  assert.equal(createHash('sha256').update(data).digest('hex'), meta.sha256);
  assert.equal(data.length, meta.bytes);
}
console.log(JSON.stringify({ ok: true, scenarios: report.scenarios.length, prompts: prompts.length, replies: replies.length, manifestFiles: Object.keys(manifest.files).length, summary: report.summary }, null, 2));
