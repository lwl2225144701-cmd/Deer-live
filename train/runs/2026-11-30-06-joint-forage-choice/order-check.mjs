import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { chat } from '../../../src/agent/client.ts';
import { DEFAULT_SETTINGS } from '../../../src/config/settings.ts';

const [reportFile, outputFile] = process.argv.slice(2);
if (!reportFile || !outputFile) throw new Error('用法：node order-check.mjs <评估报告> <输出路径>');
const report = JSON.parse(readFileSync(reportFile, 'utf8'));
const model = { ...DEFAULT_SETTINGS.model, provider:'ollama', name:report.model,
  baseUrl:'http://127.0.0.1:11435', apiKey:'', numCtx:report.settings.numCtx,
  temperature:report.settings.temperature, seed:report.settings.seed, numPredict:128, timeoutMs:45000 };
const diagnostic = { design:'Reverse only the two visible forage rows in the first request. Preserve evidence, option labels, output schema order, and sampler.', rows:[] };

for (const previous of report.results) {
  const input = structuredClone(previous.requests[0].experimentalInput);
  const originalFirst = input.forage[0].goal;
  const originalGoal = previous.steps[0].goalBeforeAction;
  const previousGoal = originalGoal ? `${originalGoal.x},${originalGoal.y}` : null;
  input.forage.reverse();
  const safeDestination = `${previous.target.x},${previous.target.y}`;
  const row = { case:previous.case, mode:previous.mode, originalFirst, previousGoal, nowFirst:input.forage[0].goal, safeDestination };
  diagnostic.rows.push(row);
  try {
    const reply = await chat(model, { messages:[{ role:'user', content:JSON.stringify(input) }], format:input.responseSchema, think:false, seed:model.seed });
    const selected = JSON.parse(reply.content);
    row.raw = reply.content;
    row.goal = previous.mode === 'joint'
      ? input.forage.find(route=>route.firstActions.some(step=>step.option===selected.option))?.goal ?? null
      : selected.goal === 'none' ? null : selected.goal;
    row.changed = row.goal !== previousGoal;
    row.followedNewFirst = row.goal === row.nowFirst;
    row.safeGoal = row.goal === row.safeDestination;
  } catch (error) {
    row.error = error.message;
  }
  console.log(JSON.stringify(row));
  writeFileSync(resolve(outputFile), JSON.stringify(diagnostic,null,2)+'\n');
}

diagnostic.summary = Object.fromEntries(report.modes.map(mode => {
  const rows = diagnostic.rows.filter(row=>row.mode===mode);
  return [mode, { trials:rows.length, changed:rows.filter(row=>row.changed).length,
    followedNewFirst:rows.filter(row=>row.followedNewFirst).length, error:rows.filter(row=>row.error).length,
    safeGoals:rows.filter(row=>row.safeGoal).length }];
}));
writeFileSync(resolve(outputFile), JSON.stringify(diagnostic,null,2)+'\n');
console.log(JSON.stringify(diagnostic.summary));
