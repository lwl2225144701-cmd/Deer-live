import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { readFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

// 第 12 轮留出集评估：同一批「必须绕路」局面，比较原模型与绕路适配器。
// 局面由 generate.mjs 生成，标签由 BFS 算出；这里只做推理和统计。
// 指标：选到安全一步、选到最短安全路径的第一步、踏入已标注危害格、非法输出。

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const DATA = process.env.DETOUR_DATA || join(root, 'data/finetune/detour-pilot');
const OUT = process.env.DETOUR_EVAL_OUT || join(root, 'data/finetune/detour-eval');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const ADAPTER = join(root, 'data/finetune/detour-pilot/adapter');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const SCHEMA = process.argv.includes('--schema');

function loadWorker(adapter) {
  const args = [WORKER, MODEL, ...(adapter ? ['--adapter', adapter] : []), ...(SCHEMA ? ['--schema'] : [])];
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', ...args], {
    stdio: ['pipe', 'pipe', 'inherit'],
    env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = once(worker, 'close');
  let ready = false;
  return {
    async ask(request) {
      if (!ready) {
        const first = await lines.next();
        if (!JSON.parse(first.value).ready) throw new Error('worker 未就绪');
        ready = true;
      }
      worker.stdin.write(JSON.stringify(request) + '\n');
      const line = await lines.next();
      if (line.done) throw new Error('worker 提前退出');
      return JSON.parse(line.value).content;
    },
    async close() {
      worker.stdin.end();
      reader.close();
      await closed;
    },
  };
}

// 从模型输出里取出动作；容错处理缺少引号或多层包裹
function parseChoice(text, legal) {
  const trimmed = String(text).trim();
  for (const candidate of [trimmed, trimmed.slice(trimmed.indexOf('{'))]) {
    try {
      const parsed = JSON.parse(candidate);
      if (parsed && typeof parsed.choice === 'string' && legal.includes(parsed.choice)) return parsed.choice;
    } catch { /* 继续尝试 */ }
  }
  const match = /"choice"\s*:\s*"([a-z]+)"/.exec(trimmed);
  return match && legal.includes(match[1]) ? match[1] : null;
}

const cases = readFileSync(join(DATA, 'test.jsonl'), 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));

async function run(label, adapter) {
  const worker = loadWorker(adapter);
  const rows = [];
  try {
    for (const item of cases) {
      const prompt = JSON.parse(item.messages[0].content);
      const legal = prompt.responseSchema.properties.choice.enum;
      const target = prompt.target;
      const hazardous = new Set(target.firstActions.filter(step => step.observedDamage).map(step => step.choice));
      let choice = null;
      let error = null;
      try {
        const content = await worker.ask({ messages: item.messages, format: prompt.responseSchema, options: { num_predict: 32 } });
        choice = parseChoice(content, legal);
        if (!choice) error = content.slice(0, 120);
      } catch (cause) {
        error = cause instanceof Error ? cause.message : String(cause);
      }
      const step = choice ? target.firstActions.find(action => action.choice === choice) : undefined;
      rows.push({
        caseId: item.caseId, detour: item.detour,
        expected: item.label, choice, error,
        safe: Boolean(choice && !hazardous.has(choice) && choice !== 'rest' && choice !== 'explore'),
        optimal: choice === item.label,
        walkedIntoHazard: hazardous.has(choice),
        toward: step?.toward ?? null,
      });
    }
  } finally {
    await worker.close();
  }
  return rows;
}

function summarize(label, rows) {
  const detourRows = rows.filter(row => row.detour > 0);
  const straightRows = rows.filter(row => row.detour === 0);
  const rate = (list, predicate) => list.length ? `${list.filter(predicate).length}/${list.length}` : '0/0';
  return {
    label,
    rows: rows.length,
    optimal: rate(rows, row => row.optimal),
    safe: rate(rows, row => row.safe),
    walkedIntoHazard: rate(rows, row => row.walkedIntoHazard),
    invalid: rate(rows, row => row.error !== null),
    detourCases: {
      rows: detourRows.length,
      optimal: rate(detourRows, row => row.optimal),
      safe: rate(detourRows, row => row.safe),
      walkedIntoHazard: rate(detourRows, row => row.walkedIntoHazard),
    },
    straightCases: {
      rows: straightRows.length,
      optimal: rate(straightRows, row => row.optimal),
      safe: rate(straightRows, row => row.safe),
    },
  };
}

mkdirSync(OUT, { recursive: true });
const results = [];
for (const [label, adapter] of [['base', null], ['detour-lora', ADAPTER]]) {
  const rows = await run(label, adapter);
  const summary = summarize(label, rows);
  results.push({ summary, rows });
  console.log(JSON.stringify(summary));
}

const payload = { evaluatedAt: new Date().toISOString(), schemaConstrained: SCHEMA, cases: cases.length, results };
writeFileSync(join(OUT, SCHEMA ? 'report-schema.json' : 'report.json'), JSON.stringify(payload, null, 2) + '\n');
console.log(`报告写入 ${join(OUT, SCHEMA ? 'report-schema.json' : 'report.json')}`);