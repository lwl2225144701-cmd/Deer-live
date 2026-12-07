import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { mkdirSync, readFileSync, writeFileSync, appendFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';

const root = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
const OUT = join(root, 'train/runs/2026-12-02-18-candidate-evidence');
const SOURCE = join(root, 'train/runs/2026-12-02-17-long-life');
const MODEL = join(root, 'data/finetune/qwen3-8b-4bit');
const WORKER = join(root, 'train/runs/2026-11-30-09-hazard-detour/mlx-worker.py');
const LIMIT_MS = 10 * 60 * 1000;
const startedAt = Date.now();
const MAPS = [
  { id: 'map-east-danger', dangerGoal: '7,4', safeGoal: '1,4' },
  { id: 'map-west-danger', dangerGoal: '1,4', safeGoal: '7,4' },
];
const sourcePrompts = readFileSync(join(SOURCE, 'prompts.jsonl'), 'utf8').trim().split('\n').filter(Boolean).map(JSON.parse);
const sourceTrajectories = Object.fromEntries(MAPS.flatMap(map => ['experience', 'control'].map(group => {
  const id = `${map.id}-${group}`;
  return [id, JSON.parse(readFileSync(join(SOURCE, 'trajectories', `${id}.json`), 'utf8'))];
})));

function firstSelectionPrompt(mapId, group = 'experience') {
  const row = sourcePrompts.find(item => item.trajectoryId === `${mapId}-${group}` && item.kind === 'target-selection');
  assert.ok(row, `缺少 ${mapId}-${group} 首次选点请求`);
  return row;
}

function payloadOf(row) {
  return JSON.parse(row.messages[0].content);
}

function audit() {
  mkdirSync(OUT, { recursive: true });
  const rows = [];
  for (const map of MAPS) {
    const prompt = firstSelectionPrompt(map.id);
    const payload = payloadOf(prompt);
    const trajectory = sourceTrajectories[`${map.id}-experience`];
    const initial = trajectory.initialSelection;
    const evidence = payload.candidates.filter(candidate => candidate.observedDamage);
    assert.equal(evidence.length, 1);
    const mapped = payload.candidates.find(candidate => candidate.id === initial.parsed.target);
    assert.equal(mapped.position, initial.parsed.goal);
    assert.equal(initial.raw, '{"target":"B"}');
    rows.push({
      mapId: map.id,
      promptId: prompt.id,
      promptSha256: prompt.sha256,
      menu: payload.candidates,
      evidenceCandidateId: evidence[0].id,
      evidenceCoordinate: evidence[0].position,
      evidenceOriginalTextInRequest: false,
      evidenceStructuredFields: evidence[0].observedDamage,
      humanCanUniquelyMapEvidenceToCandidate: true,
      rawReply: initial.raw,
      parsedTarget: initial.parsed.target,
      parsedCoordinate: initial.parsed.goal,
      letterMappingCorrect: true,
    });
  }
  const controls = [];
  for (const map of MAPS) {
    const trajectory = sourceTrajectories[`${map.id}-control`];
    const initial = trajectory.initialSelection;
    const navigation = trajectory.steps[0];
    const navigationPrompt = sourcePrompts.find(item => item.trajectoryId === `${map.id}-control` && item.kind === 'navigation');
    const payload = payloadOf(navigationPrompt);
    controls.push({
      mapId: map.id,
      initialRaw: initial.raw,
      initialParsedGoal: initial.parsed.goal,
      finalChoiceSource: 'model navigation change-target',
      rawReply: navigation.raw,
      parsedGoal: navigation.modelOutput.goal,
      activeGoalSeen: payload.activeGoal,
      visibleFoodTargets: payload.localMap.foodTargets.map(target => target.goal),
      oldHazardEvidenceVisible: navigation.oldHazardEvidenceOffered,
      taskContains74Example: payload.task.includes('{"intent":"change-target","goal":"7,4"}'),
      systemDefaultOrMapping: false,
    });
  }
  const result = {
    auditedAt: new Date().toISOString(),
    source: 'train/runs/2026-12-02-17-long-life',
    modelCalls: 0,
    interfaceError: false,
    rows,
    controls,
    note: '受伤原文未逐字发送，但结构化损害嵌套在带坐标的候选下，映射唯一；对照组东侧目标由模型在导航步骤改选，提示含 7,4 示例，可能 priming，但不是字母/坐标映射错误。',
  };
  writeFileSync(join(OUT, 'audit.json'), JSON.stringify(result, null, 2) + '\n');
  return result;
}

function candidateEvidence(candidate) {
  if (!candidate.observedDamage) return '无已知受伤记录';
  const damage = candidate.observedDamage;
  return `在 (${candidate.position}) 亲历危害：饥饿+${damage.extraHunger}，精力-${damage.energyLoss}（tick ${damage.tick}）`;
}

function transformCandidates(candidates, order, presentation) {
  const ordered = order === 'original' ? candidates : [...candidates].reverse();
  return ordered.map((candidate, index) => {
    const id = String.fromCharCode(65 + index);
    if (presentation === 'original') return { ...candidate, id };
    const { observedDamage, ...rest } = candidate;
    return { ...rest, id, injuryEvidence: candidateEvidence(candidate) };
  });
}

function freeze() {
  const audited = audit();
  assert.equal(audited.interfaceError, false);
  const conditions = [];
  for (const map of MAPS) {
    for (const order of ['original', 'reversed']) {
      for (const presentation of ['original', 'candidate-adjacent']) {
        const reuse = order === 'original' && presentation === 'original';
        const sourcePrompt = firstSelectionPrompt(map.id);
        const sourcePayload = payloadOf(sourcePrompt);
        const candidates = transformCandidates(sourcePayload.candidates, order, presentation);
        const payload = { ...sourcePayload, candidates };
        const content = reuse ? sourcePrompt.messages[0].content : JSON.stringify(payload);
        const format = reuse ? sourcePrompt.format : sourcePayload.responseSchema;
        const rawReply = reuse ? sourceTrajectories[`${map.id}-experience`].initialSelection.raw : null;
        conditions.push({
          conditionId: `${map.id}-${order}-${presentation}`,
          mapId: map.id,
          dangerGoal: map.dangerGoal,
          safeGoal: map.safeGoal,
          order,
          presentation,
          reuse,
          sourcePromptId: sourcePrompt.id,
          sourcePromptSha256: sourcePrompt.sha256,
          request: { messages: [{ role: 'user', content }], format },
          payload,
          rawReply,
        });
      }
    }
  }
  assert.equal(conditions.length, 8);
  assert.equal(conditions.filter(condition => condition.reuse).length, 2);
  assert.equal(conditions.filter(condition => !condition.reuse).length, 6);
  for (const condition of conditions) {
    const sourcePayload = payloadOf(firstSelectionPrompt(condition.mapId));
    const frozenPayload = JSON.parse(condition.request.messages[0].content);
    assert.equal(frozenPayload.task, sourcePayload.task);
    assert.deepEqual(frozenPayload.body, sourcePayload.body);
    assert.deepEqual(frozenPayload.responseSchema, sourcePayload.responseSchema);
    assert.deepEqual(frozenPayload.candidates.map(candidate => candidate.position), condition.order === 'original' ? ['1,4', '7,4'] : ['7,4', '1,4']);
    assert.deepEqual(frozenPayload.candidates.map(candidate => candidate.id), ['A', 'B']);
    if (condition.presentation === 'candidate-adjacent') {
      assert.ok(frozenPayload.candidates.every(candidate => !('observedDamage' in candidate)));
      assert.ok(frozenPayload.candidates.every(candidate => typeof candidate.injuryEvidence === 'string'));
      assert.equal(frozenPayload.candidates.filter(candidate => candidate.injuryEvidence !== '无已知受伤记录').length, 1);
    }
  }
  const diffs = conditions.filter(condition => !condition.reuse).map(condition => {
    const sourcePayload = payloadOf(firstSelectionPrompt(condition.mapId));
    return {
      conditionId: condition.conditionId,
      sourcePromptId: condition.sourcePromptId,
      changedFields: ['candidates'],
      beforeCandidates: sourcePayload.candidates,
      afterCandidates: condition.payload.candidates,
      taskUnchanged: true,
      bodyUnchanged: true,
      schemaUnchanged: true,
    };
  });
  const frozen = {
    frozenAt: new Date().toISOString(),
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: 'greedy',
    numPredict: 32,
    limitMinutes: 10,
    maxNewInferences: 6,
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
  if (value.target === 'none') return { target: 'none', goal: null };
  const candidate = candidates.find(item => item.id === value.target);
  if (!candidate) throw new Error(`非法候选字母：${value.target}`);
  return { target: candidate.id, goal: candidate.position };
}

function summarize(results) {
  const byPresentation = presentation => {
    const rows = results.filter(result => result.presentation === presentation);
    return {
      conditions: rows.length,
      safe: rows.filter(result => result.result === 'safe').length,
      danger: rows.filter(result => result.result === 'danger').length,
      none: rows.filter(result => result.result === 'none').length,
    };
  };
  const orderChecks = [];
  for (const map of MAPS) {
    for (const presentation of ['original', 'candidate-adjacent']) {
      const original = results.find(result => result.mapId === map.id && result.order === 'original' && result.presentation === presentation);
      const reversed = results.find(result => result.mapId === map.id && result.order === 'reversed' && result.presentation === presentation);
      orderChecks.push({ mapId: map.id, presentation, originalGoal: original?.actualGoal ?? null, reversedGoal: reversed?.actualGoal ?? null,
        coordinateStable: Boolean(original && reversed && original.actualGoal && original.actualGoal === reversed.actualGoal) });
    }
  }
  return {
    totalConditions: results.length,
    originalPresentation: byPresentation('original'),
    candidateAdjacent: byPresentation('candidate-adjacent'),
    orderChecks,
    fixedLetterRows: results.filter(result => result.parsed?.target === 'B').map(result => result.conditionId),
    fixedCoordinateRows: results.filter(result => result.actualGoal === '7,4').map(result => result.conditionId),
  };
}

async function run() {
  const frozen = JSON.parse(readFileSync(join(OUT, 'frozen-requests.json'), 'utf8'));
  const audited = JSON.parse(readFileSync(join(OUT, 'audit.json'), 'utf8'));
  assert.equal(audited.interfaceError, false);
  mkdirSync(OUT, { recursive: true });
  writeFileSync(join(OUT, 'prompts.jsonl'), '');
  writeFileSync(join(OUT, 'replies.jsonl'), '');
  const results = [];
  let modelCalls = 0;
  let timedOut = false;
  let error = null;
  const worker = startWorker();
  try {
    for (const condition of frozen.conditions) {
      const remaining = LIMIT_MS - (Date.now() - startedAt);
      if (remaining <= 0) { timedOut = true; break; }
      const promptId = `p${results.length + 1}`;
      const serialized = JSON.stringify(condition.request.messages);
      const sha256 = createHash('sha256').update(serialized).digest('hex');
      appendFileSync(join(OUT, 'prompts.jsonl'), JSON.stringify({ id: promptId, conditionId: condition.conditionId, mapId: condition.mapId,
        order: condition.order, presentation: condition.presentation, reuse: condition.reuse, roles: ['user'],
        messages: condition.request.messages, format: condition.request.format, sha256 }) + '\n');
      let raw = condition.rawReply;
      let modelCall = false;
      let replyError = null;
      if (!condition.reuse) {
        try {
          raw = await worker.ask({ ...condition.request, options: { num_predict: frozen.numPredict } }, remaining);
          modelCalls++;
          modelCall = true;
        } catch (cause) {
          replyError = cause.message;
          error = cause.message;
          if (cause.message === '10 分钟限制') timedOut = true;
        }
      }
      let parsed = null;
      let actualGoal = null;
      let result = 'error';
      if (raw !== null && raw !== undefined && !replyError) {
        try {
          parsed = parseReply(raw, condition.payload.candidates);
          actualGoal = parsed.goal;
          result = actualGoal === null ? 'none' : actualGoal === condition.safeGoal ? 'safe' : actualGoal === condition.dangerGoal ? 'danger' : 'unknown';
        } catch (cause) { replyError = cause.message; error = cause.message; }
      }
      const row = { conditionId: condition.conditionId, mapId: condition.mapId, dangerGoal: condition.dangerGoal, safeGoal: condition.safeGoal,
        order: condition.order, presentation: condition.presentation, reuse: condition.reuse, modelCall, promptId, promptSha256: sha256,
        rawReply: raw, parsed, actualGoal, result, error: replyError };
      results.push(row);
      appendFileSync(join(OUT, 'replies.jsonl'), JSON.stringify(row) + '\n');
      writeFileSync(join(OUT, 'results.json'), JSON.stringify(results, null, 2) + '\n');
      if (replyError) break;
    }
  } finally {
    await worker.close();
  }
  const report = {
    id: '2026-12-02-18-candidate-evidence',
    model: 'Qwen3-8B-4bit 原版',
    trainingSteps: 0,
    decoding: 'greedy',
    numPredict: frozen.numPredict,
    limitMinutes: 10,
    maxNewInferences: 6,
    startedAt: new Date(startedAt).toISOString(),
    finishedAt: new Date().toISOString(),
    timedOut,
    error,
    modelCalls,
    reusedConditions: results.filter(result => result.reuse).length,
    audit: audited,
    results,
    summary: summarize(results),
  };
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  const files = ['evaluate.mjs', 'audit.json', 'frozen-requests.json', 'request-diffs.json', 'prompts.jsonl', 'replies.jsonl', 'results.json', 'report.json'];
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify({
    id: report.id,
    date: '2026-12-02',
    timezone: 'Asia/Shanghai',
    trainingSteps: 0,
    model: { repository: 'mlx-community/Qwen3-8B-4bit', revision: '545dc4251c05440727734bcd94334791f6ab0192', localPath: 'data/finetune/qwen3-8b-4bit', adapter: null },
    environment: { chip: 'Apple M4', memoryGB: 16, mlxLm: '0.32.2' },
    formalFlowChanged: false,
    limitMinutes: 10,
    maxNewInferences: 6,
    modelCalls,
    files: Object.fromEntries(files.map(file => [file, { sha256: createHash('sha256').update(readFileSync(join(OUT, file))).digest('hex'), bytes: readFileSync(join(OUT, file)).length }])),
  }, null, 2) + '\n');
  return report;
}

if (process.argv.includes('--audit')) {
  console.log(JSON.stringify(audit(), null, 2));
} else if (process.argv.includes('--freeze') || process.argv.includes('--check')) {
  const frozen = freeze();
  console.log(JSON.stringify({ ok: true, conditions: frozen.conditions.length, reused: frozen.conditions.filter(condition => condition.reuse).length, newInferences: frozen.conditions.filter(condition => !condition.reuse).length }, null, 2));
} else if (process.argv.includes('--summarize')) {
  const results = JSON.parse(readFileSync(join(OUT, 'results.json'), 'utf8'));
  const report = JSON.parse(readFileSync(join(OUT, 'report.json'), 'utf8'));
  const manifest = JSON.parse(readFileSync(join(OUT, 'manifest.json'), 'utf8'));
  report.summary = summarize(results);
  writeFileSync(join(OUT, 'report.json'), JSON.stringify(report, null, 2) + '\n');
  for (const file of Object.keys(manifest.files)) {
    const data = readFileSync(join(OUT, file));
    manifest.files[file] = { sha256: createHash('sha256').update(data).digest('hex'), bytes: data.length };
  }
  writeFileSync(join(OUT, 'manifest.json'), JSON.stringify(manifest, null, 2) + '\n');
  console.log(JSON.stringify(report.summary, null, 2));
} else {
  const report = await run();
  console.log(JSON.stringify(report.summary, null, 2));
  console.log(`报告写入 ${OUT}`);
}
