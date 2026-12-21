import { chat } from '../agent/client.ts';
import type { ModelSettings } from '../config/settings.ts';
import { describePattern, type ExperienceStore } from '../experience/store.ts';
import type { MotivationStore, UpdateContext } from './store.ts';
import type { DesireInput, DesireVerdict } from './types.ts';
import type { DesireAudit } from '../calibration/desire-audit.ts';

// 动机系统的唯一模型调用：定期让模型面对自己的身体、现实进度和经历，
// 复核已有心愿（keep/drop/adjust）并写下新心愿（最多 3 条，必须带可核对的度量）。
// 调用失败向上抛出，由调用方决定是否忽略——思考与动机都不阻塞生存。

const MAX_NEW_DESIRES = 3;
const MAX_PATTERNS_IN_PROMPT = 10;

const desireSchema = (canCarry: boolean) => ({
  type: 'object', additionalProperties: false,
  properties: {
    desires: {
      type: 'array', maxItems: MAX_NEW_DESIRES, items: {
        type: 'object', additionalProperties: false,
        properties: {
          statement: { type: 'string' },
          measure: {
            type: 'object', additionalProperties: false,
            properties: {
              kind: { type: 'string', enum: canCarry ? ['food', 'visit', 'explore'] : ['visit', 'explore'] },
              target: { type: 'integer' },
              place: { type: 'string' },
              count: { type: 'integer' },
            },
            required: ['kind'],
          },
          priority: { type: 'number' },
        },
        required: ['statement', 'measure', 'priority'],
      },
    },
    review: {
      type: 'array', items: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string' }, verdict: { type: 'string', enum: ['keep', 'drop', 'adjust'] }, priority: { type: 'number' } },
        required: ['id', 'verdict'],
      },
    },
  },
  required: ['desires', 'review'],
});

const motivationSystemPrompt = (canCarry: boolean) => [
  '你是林间小鹿的动机复核模块。',
  'body 是你身体的客观状态（hunger 顶格持续耗健康，健康归零死亡）。patterns 是你经历过的行为后果。',
  'currentDesires 是你给自己定下的心愿及其现实进度；audit 是该心愿的现实账本（depleted-now 表示最近见到时食物枯竭，harmful 表示伤过你，unfruitful 表示从未见食物，unknown 表示证据不足）。',
  '请对照 audit 对每条已有心愿给出 verdict：仍想实现 keep，不再想要 drop，调整优先级 adjust（附新 priority）。',
  '至多写 3 条源于经历的新心愿（statement ≤ 100 字，带可核对 measure，priority 0–100）：' + (canCarry ? 'food 用 target 表示存粮数，' : '当前不携带食物，不创建存粮心愿，') + 'visit 用 place（若有 knownPlaces 须逐字使用其中地点名）和 target 表示到访次数，explore 用 count 表示探索次数。',
  '推理简短，直接按 schema 输出紧凑 JSON，不解释。',
].join('\n');

export type MotivationReviewResult = { added: number; kept: number; adjusted: number; dropped: number; unknownIds: string[]; skipped: number };

export async function reviewMotivation(model: ModelSettings, deps: UpdateContext & {
  experience: ExperienceStore;
  motivation: MotivationStore;
  audits?: DesireAudit[];
  maxActive?: number;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<MotivationReviewResult> {
  const { experience, motivation, knownPlaces } = deps;
  const patterns = experience.patterns().sort((a, b) => b.lastTick - a.lastTick).slice(0, MAX_PATTERNS_IN_PROMPT);
  const canCarry = deps.canCarry !== false;
  const responseSchema = desireSchema(canCarry);
  const desires = motivation.desires('active', knownPlaces, canCarry);
  const payload = {
    body: deps.body,
    ...(knownPlaces ? { knownPlaces: [...knownPlaces] } : {}),
    currentDesires: desires.map(d => ({
      id: d.id, statement: d.statement, priority: d.priority, progress: d.progress, measure: d.measure,
      ...(deps.audits?.find(a => a.desireId === d.id) ? { audit: deps.audits.find(a => a.desireId === d.id) } : {}),
    })),
    patterns: patterns.map(p => ({ action: p.action, text: describePattern(p) })),
  };
  const reply = await chat(model, {
    messages: [
      { role: 'system', content: motivationSystemPrompt(canCarry) },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    format: responseSchema,
    think: model.name.startsWith('deepseek-r1') ? null : false,
    keepAlive: '5m',
    seed: model.seed,
  }, { fetcher: deps.fetcher, timeoutMs: deps.timeoutMs ?? model.timeoutMs, signal: deps.signal });
  const parsed = JSON.parse(reply.content) as { desires?: unknown; review?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.desires) || !Array.isArray(parsed.review)) throw new Error('动机复核输出缺少 desires 或 review 数组');

  const context = { canCarry, tick: deps.tick, body: deps.body, visits: deps.visits, exploreCount: deps.exploreCount, knownPlaces };
  const reviewResult = motivation.review(parsed.review as DesireVerdict[], knownPlaces);

  const maxActive = deps.maxActive ?? 3;
  let added = 0;
  let skipped = 0;
  for (const raw of parsed.desires.slice(0, MAX_NEW_DESIRES)) {
    if (!canCarry && (raw as DesireInput)?.measure?.kind === 'food') { skipped++; continue; }
    if (motivation.desires('active', knownPlaces, canCarry).length >= maxActive) { skipped += 1; continue; }
    try {
      motivation.add(raw as DesireInput, context);
      added += 1;
    } catch { skipped += 1; }
  }
  // 新旧心愿统一按当前现实核算一次进度
  motivation.update(context);
  return { added, ...reviewResult, skipped };
}
