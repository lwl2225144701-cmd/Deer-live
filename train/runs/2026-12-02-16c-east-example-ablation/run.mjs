import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

// 第 16C 轮补充：只回放 regression-west-hazard-B 第 5 步，检验任务文本里的
// `，例如 {"choice":"east","goal":null}` 是否诱发向东折返。
// 只做 1 次新推理，其余字段逐字节照用，3 分钟上限，训练 0 步。
const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const SRC = join(root, 'train/runs/2026-12-02-16c-return-option');
const OUT = join(root, 'train/runs/2026-12-02-16c-east-example-ablation');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const NEEDLE = '，例如 {\\"choice\\":\\"east\\",\\"goal\\":null}';
const LIMIT_MS = 3 * 60 * 1000;
const startedAt = Date.now();

const rows = readFileSync(join(SRC, 'prompts.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
const archived = rows.find(row => row.id === 'p5');
assert.ok(archived, '找不到 p5');
assert.equal(archived.scenario, 'regression-west-hazard-B');
assert.equal(archived.tick, 5);

const report = JSON.parse(readFileSync(join(SRC, 'report.json'), 'utf8'));
const step = report.results[0].steps.find(item => item.tick === 5);
assert.ok(step, '报告里找不到第 5 步');
const oldRaw = step.raw;
assert.equal(oldRaw, '{"choice":"east","goal":null}');

const oldRequest = { messages: archived.messages, format: archived.format, options: { num_predict: 96 } };
const oldContent = oldRequest.messages[0].content;
assert.equal(oldContent.split(NEEDLE).length, 2, '示例片段应恰好出现一次');
const newContent = oldContent.replace(NEEDLE, '');
const newRequest = { ...oldRequest, messages: [{ role: 'user', content: newContent }] };

// 逐字节确认：删除的片段就是 needle，前后缀完全一致。
assert.equal(oldContent.length - newContent.length, NEEDLE.length);
const prefix = (() => { let i = 0; while (i < newContent.length && oldContent[i] === newContent[i]) i++; return i; })();
const suffix = (() => { let i = 0; while (i < newContent.length - prefix && oldContent[oldContent.length - 1 - i] === newContent[newContent.length - 1 - i]) i++; return i; })();
assert.equal(prefix + suffix, newContent.length, '删除片段外不应有其他变化');
assert.equal(oldContent.slice(prefix, oldContent.length - suffix), NEEDLE);

// 除 task 外，payload 其余字段必须完全相同。
const oldPayload = JSON.parse(oldContent);
const newPayload = JSON.parse(newContent);
const { task: oldTask, ...oldRest } = oldPayload;
const { task: newTask, ...newRest } = newPayload;
assert.deepEqual(newRest, oldRest, '任务文本以外的字段发生了变化');
assert.equal(oldTask.replace(NEEDLE.replaceAll('\\"', '"'), ''), newTask);
assert.equal(newTask.startsWith('你是小鹿。'), true);
assert.equal(newTask.includes('例如'), false);

if (process.env.DRY === '1') { console.log(JSON.stringify({ prefix, suffix, oldContentLength: oldContent.length, newContentLength: newContent.length })); process.exit(0); }
mkdirSync(OUT, { recursive: true });
writeFileSync(join(OUT, 'old-prompt.json'), JSON.stringify(oldRequest, null, 2) + '\n');
writeFileSync(join(OUT, 'new-prompt.json'), JSON.stringify(newRequest, null, 2) + '\n');
writeFileSync(join(OUT, 'prompt-diff.json'), JSON.stringify({
  note: '删除片段只出现在 task 中，位置与长度如下；前后缀逐字节一致',
  needleInSerializedContent: NEEDLE,
  needleForHumans: '，例如 {"choice":"east","goal":null}',
  oldContentLength: oldContent.length,
  newContentLength: newContent.length,
  removedCharacters: NEEDLE.length,
  commonPrefix: prefix,
  commonSuffix: suffix,
  otherFieldsChanged: false,
}, null, 2) + '\n');

function startWorker() {
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', WORKER, MODEL], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = once(worker, 'close');
  let ready = false;
  return {
    async ask(request) {
      if (!ready) { const first = await lines.next(); if (!JSON.parse(first.value).ready) throw new Error('worker 未就绪'); ready = true; }
      if (Date.now() - startedAt >= LIMIT_MS) throw new Error('超过 3 分钟上限');
      worker.stdin.write(JSON.stringify(request) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('worker 提前退出');
      return JSON.parse(line.value).content;
    },
    async close() { worker.stdin.end(); reader.close(); await closed; },
  };
}

const worker = startWorker();
let newRaw = null; let latencyMs = null; let error = null;
try {
  const started = Date.now();
  newRaw = await worker.ask(newRequest);
  latencyMs = Date.now() - started;
} catch (cause) {
  error = cause.message;
} finally {
  await worker.close();
}

// 用距离场机械判定这一步是否缩短路程；不改动模型输出。
const payload = newPayload;
const distances = new Map(payload.distanceField.map(cell => [cell.position, cell.remainingDistance]));
const here = `${payload.body.x},${payload.body.y}`;
const hereDistance = distances.get(here);
let decision = null; let move = null; let destination = null; let destinationDistance = null; let delta = null;
try {
  decision = JSON.parse(newRaw);
  const legal = payload.localMap.legalMoves.find(item => item.choice === decision.choice);
  if (legal) { move = decision.choice; destination = legal.to; destinationDistance = distances.get(destination); }
  if (hereDistance !== null && destinationDistance !== null && destinationDistance !== undefined) delta = destinationDistance - hereDistance;
} catch { /* 解析失败如实记录 */ }

const result = {
  scenario: 'regression-west-hazard-B',
  tick: 5,
  model: 'Qwen3-8B-4bit 原版',
  trainingSteps: 0,
  decoding: 'greedy, temperature 0, num_predict 96, 无约束解码',
  limitSeconds: 180,
  changed: '只删除 task 中的 `，例如 {"choice":"east","goal":null}`',
  oldPromptSha256: archived.sha256,
  newPromptSha256: createHash('sha256').update(JSON.stringify(newRequest.messages)).digest('hex'),
  oldRaw,
  newRaw,
  latencyMs,
  error,
  position: here,
  activeGoal: payload.activeGoal.goal,
  distanceHere: hereDistance,
  move,
  destination,
  distanceAtDestination: destinationDistance,
  distanceDelta: delta,
  directionChanged: move === null ? null : move !== 'east',
  shorter: delta === null ? null : delta < 0,
};
writeFileSync(join(OUT, 'result.json'), JSON.stringify(result, null, 2) + '\n');
console.log(JSON.stringify(result, null, 2));