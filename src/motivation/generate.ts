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

const responseSchema = {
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
              kind: { type: 'string', enum: ['food', 'visit', 'explore'] },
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
};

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
  const desires = motivation.desires('active', knownPlaces);
  const payload = {
    task: 'body 是你身体的客观状态。hunger 顶格会持续耗体力，体力归零你会死。patterns 是你经历过的行为后果。' +
      'currentDesires 是你给自己定下的心愿及其现实进度。audit 是该心愿的现实账本。depleted-now 表示最近一次见到该地时食物已枯竭，harmful 表示该地点伤过你，unfruitful 表示从未见该地有食物，unknown 表示观察证据不足。' +
      '对照 audit 对每条已有心愿给出 verdict。仍想实现用 keep，不再想要用 drop，想调整优先级用 adjust（附新 priority）。' +
      '至多写 3 条源于经历的新心愿。statement 不超过 100 字，必须带可核对的 measure。food 用 target 表示存粮数，visit 用 place 和 target 表示地点名和到访次数，explore 用 count 表示探索次数。priority 0–100 表示它在身体需求之外对你有多重要。' +
      (knownPlaces ? 'visit 的 place 必须逐字使用 knownPlaces 里一个已观察的地点名。可以用 explore 心愿探索未知区域。' : '') +
      '只按 responseSchema 输出 JSON。',
    body: deps.body,
    ...(knownPlaces ? { knownPlaces: [...knownPlaces] } : {}),
    currentDesires: desires.map(d => ({
      id: d.id, statement: d.statement, priority: d.priority, progress: d.progress, measure: d.measure,
      ...(deps.audits?.find(a => a.desireId === d.id) ? { audit: deps.audits.find(a => a.desireId === d.id) } : {}),
    })),
    patterns: patterns.map(p => ({ action: p.action, text: describePattern(p) })),
    responseSchema,
  };
  const reply = await chat(model, {
    messages: [{ role: 'user', content: JSON.stringify(payload) }],
    format: responseSchema,
    think: model.name.startsWith('deepseek-r1') ? null : false,
    keepAlive: '5m',
    seed: model.seed,
  }, { fetcher: deps.fetcher, timeoutMs: deps.timeoutMs ?? model.timeoutMs, signal: deps.signal });
  const parsed = JSON.parse(reply.content) as { desires?: unknown; review?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.desires) || !Array.isArray(parsed.review)) throw new Error('动机复核输出缺少 desires 或 review 数组');

  const context = { tick: deps.tick, body: deps.body, visits: deps.visits, exploreCount: deps.exploreCount, knownPlaces };
  const reviewResult = motivation.review(parsed.review as DesireVerdict[], knownPlaces);

  const maxActive = deps.maxActive ?? 3;
  let added = 0;
  let skipped = 0;
  for (const raw of parsed.desires.slice(0, MAX_NEW_DESIRES)) {
    if (motivation.desires('active', knownPlaces).length >= maxActive) { skipped += 1; continue; }
    try {
      motivation.add(raw as DesireInput, context);
      added += 1;
    } catch { skipped += 1; }
  }
  // 新旧心愿统一按当前现实核算一次进度
  motivation.update(context);
  return { added, ...reviewResult, skipped };
}
