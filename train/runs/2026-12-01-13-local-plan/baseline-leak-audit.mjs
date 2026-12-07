import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 基线审计：第 12 轮评估器把 messages（含 assistant 标签）发给模型。
// 这里在相同 96 题上复现该行为，确认 57/71 是否来自标签泄漏。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const cases = readFileSync(join(root, 'data/finetune/detour-pilot/test.jsonl'), 'utf8').split('\n').filter(Boolean).map(JSON.parse);
const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py'), join(root, 'data/finetune/qwen3-8b-4bit')], {
  stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
});
const reader = createInterface({ input: worker.stdout });
const lines = reader[Symbol.asyncIterator]();
const closed = once(worker, 'close');
await lines.next();
const rows = [];
for (const [index, item] of cases.entries()) {
  const prompt = JSON.parse(item.messages[0].content);
  worker.stdin.write(JSON.stringify({ messages: item.messages, format: prompt.responseSchema, options: { num_predict: 32 } }) + '\n');
  const line = await lines.next();
  const raw = JSON.parse(line.value).content;
  let choice = null;
  try { choice = JSON.parse(raw.trim().replace(/^thinking\s*/, '')).choice; } catch {}
  rows.push({ caseId: item.caseId, detour: item.detour, expected: item.label, choice, raw });
  if ((index + 1) % 24 === 0) console.log(`泄漏审计 ${index + 1}/${cases.length}`);
}
worker.stdin.end(); reader.close(); await closed;
const rate = (list, predicate) => `${list.filter(predicate).length}/${list.length}`;
const detour = rows.filter(row => row.detour > 0);
const straight = rows.filter(row => row.detour === 0);
const summary = { all: rate(rows, row => row.choice === row.expected), detour: rate(detour, row => row.choice === row.expected), straight: rate(straight, row => row.choice === row.expected) };
writeFileSync(join(root, 'train/runs/2026-12-01-13-local-plan/baseline-leak-audit.json'), JSON.stringify({ note: '复现第 12 轮评估器：发送含 assistant 标签的完整 messages。', summary, rows }, null, 2) + '\n');
console.log(JSON.stringify(summary));
