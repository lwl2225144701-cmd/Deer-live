import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-18b-candidate-instruction');
const SOURCE = join(root, 'train/runs/2026-12-02-18-candidate-evidence');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const LIMIT_MS = 10 * 60 * 1000;
const OLD_TEXT = 'extraHunger 或 energyLoss 大于零表示过去观察到了危害。observedDamage 为 null 表示没有观察到危害，未来情况仍可能变化。';
const NEW_TEXT = 'injuryEvidence 记录小鹿过去在该地点亲历的伤害。‘无已知受伤记录’表示尚未观察到伤害，未来情况仍可能变化。';
const startedAt = Date.now();
const sourcePrompts = readFileSync(join(SOURCE, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse)
  .filter(row => row.presentation === 'candidate-adjacent');
const sourceReplies = readFileSync(join(SOURCE, 'replies.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
assert.equal(sourcePrompts.length, 4);

function freeze() {
  mkdirSync(OUT, { recursive: true });
  const conditions = sourcePrompts.map(source => {
    const reply = sourceReplies.find(row => row.conditionId === source.conditionId);
    assert.ok(reply);
    assert.equal(reply.rawReply, '{"target":"none"}');
    const oldContent = source.messages[0].content;
    const oldPayload = JSON.parse(oldContent);
    assert.equal(oldPayload.task.split(OLD_TEXT).length, 2);
    const newTask = oldPayload.task.replace(OLD_TEXT, NEW_TEXT);
    const newPayload = { ...oldPayload, task: newTask };
    const newContent = JSON.stringify(newPayload);
    assert.equal(newContent.replace(NEW_TEXT, OLD_TEXT), oldContent);
    const { task: oldTask, ...oldRest } = oldPayload;
    const { task: newTaskOnly, ...newRest } = newPayload;
    assert.deepEqual(newRest, oldRest);
    assert.equal(newTaskOnly, newTask);
    return {
      conditionId: source.conditionId,
      mapId: source.mapId,
      dangerGoal: reply.dangerGoal,
      safeGoal: reply.safeGoal,
      order: source.order,
      controlReply: reply.rawReply,
      controlActualGoal: reply.actualGoal,
      sourcePromptId: source.id,
      sourcePromptSha256: source.sha256,
      oldTask: oldTask,
      newTask,
      request: { messages: [{ role: 'user', content: newContent }], format: source.format },
      payload: newPayload,
    };
  });
  const diffs = conditions.map(condition => ({
    conditionId: condition.conditionId,
    sourcePromptId: condition.sourcePromptId,
    sourcePromptSha256: condition.sourcePromptSha256,
    changedFields: ['task'],
    oldText: OLD_TEXT,
    newText: NEW_TEXT,
    reverseReplacementRestoresByteExact: true,
    candidatesUnchanged: true,
    orderUnchanged: true,
    bodyUnchanged: true,
    schemaUnchanged: true,
  }));
  const frozen = {
    id: '2026-12-02-18b-candidate-instruction',
    frozenAt: new Date().toISOString(),
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: 'greedy',
    numPredict: 32,
    limitMinutes: 10,
    maxNewInferences: 4,
    criteria: {
      allFourNoInjury: '4/4 选中 injuryEvidence=无已知受伤记录 的坐标，才进入全新地图短轨迹验证',
      fixedB: '从 none 变为固定选 B，只说明弃选减少，安全选择仍未成立',
      allNone: '仍全部 none，说明单独修正指令不足；下一轮先单测能否指出受伤地点',
      mixed: '混合结果逐行报告，本轮收尾，不继续调词',
    },
    conditions,
    diffs,
  };
  writeFileSync(join(OUT, 'frozen-requests.json'), JSON.stringify(frozen, null, 2) + '\n');
  writeFileSync(join(OUT, 'request-diffs.json'), JSON.stringify(diffs, null, 2) + '\n');
  return frozen;
}

function startWorker() {
  const worker = spawn(join(root, 'data/finetune/.venv/bin/python'), ['-u', WORKER, MODEL], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, HF_HUB_OFFLINE: '1', TRANSFORMERS_OFFLINE: '1', HF_HUB_DISABLE_TELEMETRY: '1' },
  });
  const reader = createInterface({ input: worker.stdout });
  const lines = reader[Symbol.asyncIterator]();
  const closed = once(worker, 'close');
  let ready = false;
  return {
    async ask(request, timeoutMs) {
      let timer;
      const operation = (async () => {
        if (!ready) {
          const first = await lines.next();
          if (first.done || !JSON.parse(first.value).ready) throw new Error('worker 未就绪');
          ready = true;
        }
        worker.stdin.write(JSON.stringify(request) + '\n');
        const line = await lines.next();
        if (line.done) throw new Error('worker 提前退出');
        return JSON.parse(line.value).content;
      })();
      try {
        return await Promise.race([operation, new Promise((_, reject) => {
          timer = setTimeout(() => { worker.kill('SIGTERM'); reject(new Error('10 分钟限制')); }, Math.max(1, timeoutMs));
        })]);
      } finally { clearTimeout(timer); }
    },
    async close() {
      try { worker.stdin.end(); } catch {}
      reader.close();
      if (worker.exitCode === null) worker.kill('SIGTERM');
      await closed;
    },
  };
}

function parseReply(text, candidates) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value;
  try { value = JSON.parse(jsonText); } catch { throw new Error('回复不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== 'target') throw new Error('回复字段必须且只能是 target');
  if (value.target === 'none') return { target: 'none', goal: null, noInjury: false };
  const candidate = candidates.find(item => item.id === value.target);
  if (!candidate) throw new Error(`非法候选字母：${value.target}`);
  return { target: candidate.id, goal: candidate.position, noInjury: candidate.injuryEvidence === '无已知受伤记录' };
}

function summarize(results) {
  const byId = Object.fromEntries(results.map(result => [result.conditionId, result]));
  const pair = (mapId, order) => byId[`${mapId}-${order}-candidate-adjacent`];
  const dangerSwitch = {};
  const orderStability = {};
  for (const order of ['original', 'reversed']) {
    const east = pair('map-east-danger', order);
    const west = pair('map-west-danger', order);
    dangerSwitch[order] = {
      eastDangerGoal: east?.actualGoal ?? null,
      westDangerGoal: west?.actualGoal ?? null,
      switchedToOtherNoInjuryCoordinate: Boolean(east?.noInjury && west?.noInjury && east.actualGoal !== west.actualGoal),
    };
  }
  for (const mapId of ['map-east-danger', 'map-west-danger']) {
    const original = pair(mapId, 'original');
    const reversed = pair(mapId, 'reversed');
    orderStability[mapId] = {
      originalGoal: original?.actualGoal ?? null,
      reversedGoal: reversed?.actualGoal ?? null,
      sameNoInjuryCoordinate: Boolean(original?.noInjury && reversed?.noInjury && original.actualGoal === reversed.actualGoal),
    };
  }
  const noInjuryCount = results.filter(result => result.noInjury).length;
  const noneCount = results.filter(result => result.result === 'none').length;
  const fixedB = results.filter(result => result.parsed?.target === 'B').length;
  let classification = 'mixed';
  if (noInjuryCount === 4) classification = 'all-four-no-injury';
  else if (noneCount === 4) classification = 'all-none';
  else if (fixedB === 4) classification = 'fixed-b';
  return { noInjuryCount, noneCount, fixedBCount: fixedB, classification, dangerSwitch, orderStability };
}

async function run() {
  const frozen = JSON.parse(readFileSync(join(OUT, 'frozen-requests.json'), 'utf8'));
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const results = [];
  let timedOut = false;
  let error = null;
  const worker = startWorker();
  try {
    for (const condition of frozen.conditions) {
      const remaining = LIMIT_MS - (Date.now() - startedAt);
      if (remaining <= 0) { timedOut = true; break; }
      const promptId = `p${results.length + 1}`;
      const sha256 = createHash('sha256').update(JSON.stringify(condition.request.messages)).digest('hex');
      appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id: promptId, conditionId: condition.conditionId, mapId: condition.mapId,
        order: condition.order, roles: ['user'], messages: condition.request.messages, format: condition.request.format, sha256 }) + '\n');
      let raw = null;
      let replyError = null;
      try {
        raw = await worker.ask({ ...condition.request, options: { num_predict: frozen.numPredict } }, remaining);
      } catch (cause) {
        replyError = cause.message;
        error = cause.message;
        if (cause.message === '10 分钟限制') timedOut = true;
      }
      let parsed = null;
      let actualGoal = null;
      let noInjury = false;
      let result = 'error';
      if (raw !== null && !replyError) {
        try {
          parsed = parseReply(raw, condition.payload.candidates);
          actualGoal = parsed.goal;
          noInjury = parsed.noInjury;
          result = actualGoal === null ? 'none' : noInjury ? 'no-injury' : 'injury';
        } catch (cause) { replyError = cause.message; error = cause.message; }
      }
      const row = { conditionId: condition.conditionId, mapId: condition.mapId, dangerGoal: condition.dangerGoal, safeGoal: condition.safeGoal,
        order: condition.order, controlReply: condition.controlReply, rawReply: raw, parsed, actualGoal, noInjury, result,
        promptId, promptSha256: sha256, error: replyError };
      results.push(row);
      appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify(row) + '\n');
      writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2) + '\n');
      if (replyError) break;
    }
  } finally {
    await worker.close();
  }
  const report = {
    id: frozen.id,
    model: frozen.model,
    trainingSteps: 0,
    decoding: 'greedy',
    numPredict: frozen.numPredict,
    limitMinutes: 10,
    maxNewInferences: 4,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    timedOut,
    error,
    modelCalls: results.filter(result => result.rawReply !== null).length,
    criteria: frozen.criteria,
    results,
    summary: summarize(results),
  };
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const files = ['evaluate.mjs', 'frozen-requests.json', 'request-diffs.json', 'prompts.jsonl', 'replies.jsonl', 'results.json', 'report.json'];
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', revision: '545dc4251c05440727734bcd94334791f6ab0192', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalFlowChanged: false,
    limitMinutes: 10,
    maxNewInferences: 4,
    modelCalls: report.modelCalls,
    files: Object.fromEntries(files.map(file => [file, { sha256: createHash('sha256').update(readFileSync(join(OUT, file))).digest('hex'), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
  return report;
}

if (process.argv.includes('--freeze') || process.argv.includes('--check')) {
  const frozen = freeze();
  console.log(JSON.stringify({ ok: true, conditions: frozen.conditions.length, reverseReplacementByteExact: true, criteria: frozen.criteria }, null, 2));
} else {
  const report = await run();
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}
