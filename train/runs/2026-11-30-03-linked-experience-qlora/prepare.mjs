import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const [sourceDir, outputDir] = process.argv.slice(2);
if (!sourceDir || !outputDir) throw new Error('用法：node prepare.mjs <第二轮数据目录> <输出目录>');
mkdirSync(outputDir, { recursive: true });

function observationFromOutcome(result) {
  const damage = result.match(/的危险在消耗身体：饥饿\+(\d+)，精力-(\d+)）$/);
  if (result.includes('的危险在消耗身体') && !damage) throw new Error('观察结果中的危害格式无效');
  return { 额外饥饿: damage ? Number(damage[1]) : 0, 精力损失: damage ? Number(damage[2]) : 0 };
}

function relink(row) {
  const { observation, pastExperiences, responseSchema } = JSON.parse(row.messages[0].content);
  const prior = new Map(pastExperiences.map(({ 地点, 结果 }) => [地点, observationFromOutcome(结果)]));
  const { 食物点, ...body } = observation;
  if (prior.size !== 食物点.length) throw new Error(`观察与可见食物点不一致：${row.caseId}`);
  const choices = 食物点.map(({ 方向, 地点, 位置, 存量 }) => {
    const observed = prior.get(地点);
    if (!observed) throw new Error(`地点没有对应的观察：${地点}`);
    return { 方向, 地点, 位置, 存量, 过去停留观察: observed };
  });
  const input = {
    task: '小鹿需要觅食。每个食物点都标有对应的移动方向和曾经观察到的身体代价。比较两处经历，选一步前往较安全的有食物地点。只输出含有 choice 的 JSON。',
    observation: { ...body, 食物点: choices },
    responseSchema,
  };
  return { ...row, messages: [{ role: 'user', content: JSON.stringify(input) }, row.messages[1]] };
}

function checkPairs(rows) {
  const groups = new Map();
  for (const row of rows) {
    if (!groups.has(row.caseId)) groups.set(row.caseId, []);
    groups.get(row.caseId).push(row);
  }
  for (const pair of groups.values()) {
    if (pair.length !== 2 || pair[0].expected === pair[1].expected) throw new Error('缺少成对标签');
    const parsed = pair.map(row => JSON.parse(row.messages[0].content));
    const damages = parsed.map(payload => payload.observation.食物点.map(place => place.过去停留观察));
    for (const payload of parsed) {
      for (const place of payload.observation.食物点) delete place.过去停留观察;
    }
    if (JSON.stringify(parsed[0]) !== JSON.stringify(parsed[1]) ||
        JSON.stringify(damages[0]) !== JSON.stringify(damages[1].toReversed())) throw new Error('成对输入未做到只交换危害');
  }
  return groups.size;
}

for (const split of ['train', 'valid', 'test']) {
  const file = `${split}.jsonl`;
  const rows = readFileSync(join(sourceDir, file), 'utf8').trimEnd().split('\n').map(line => relink(JSON.parse(line)));
  const pairs = checkPairs(rows);
  writeFileSync(join(outputDir, file), rows.map(row => JSON.stringify(row)).join('\n') + '\n');
  console.log(JSON.stringify({ split, pairs, samples: rows.length }));
}
