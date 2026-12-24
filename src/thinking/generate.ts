import { chat } from '../agent/client.ts';
import type { ModelSettings } from '../config/settings.ts';
import { describePattern, type ExperienceStore } from '../experience/store.ts';
import { isLegacyCarryBelief, ThinkingStore } from './store.ts';
import type { ReviewVerdict, ThinkingBelief } from './types.ts';
import type { CalibrationStore } from '../calibration/store.ts';

// 思考系统的唯一模型调用：定期把经验事实交给模型，
// 让它复核已有自我判断（keep/drop）并补充新判断。
// 调用失败向上抛出，由调用方决定是否忽略——思考不阻塞生存。

const MAX_NEW_BELIEFS = 3;
const MAX_FACTS_IN_PROMPT = 12;
const MAX_PATTERNS_IN_PROMPT = 8;

const responseSchema = {
  type: 'object', additionalProperties: false,
  properties: {
    beliefs: {
      type: 'array', maxItems: MAX_NEW_BELIEFS, items: {
        type: 'object', additionalProperties: false,
        properties: { statement: { type: 'string' }, basisFactIds: { type: 'array', items: { type: 'string' } }, confidence: { type: 'number' } },
        required: ['statement', 'basisFactIds', 'confidence'],
      },
    },
    review: {
      type: 'array', items: {
        type: 'object', additionalProperties: false,
        properties: { id: { type: 'string' }, verdict: { type: 'string', enum: ['keep', 'drop'] } },
        required: ['id', 'verdict'],
      },
    },
  },
  required: ['beliefs', 'review'],
};

const thinkingSystemPrompt = (canCarry: boolean) => [
  '你是林间小鹿的自我反思模块。',
  'recentFacts 是你亲身经历的事实（带 ID），patterns 是按情境聚合的模式，currentBeliefs 是需要复核的已有自我判断，calibration 是现实对账记录。注意区分 claim.kind：对 prefer（偏好某处）的 violated 表示现实未如预期拿到食物，可考虑 drop；对 avoid（规避危险处）的 violated 表示虽然曾提醒自己避开但后来又误入受了伤，这反而再次证实该地确有危害，应优先 keep 而不是 drop！',
  '请完成两件事：',
  '1) 对 currentBeliefs 里每条已有判断给出 verdict（仍成立 keep，冲突或过时 drop' + (canCarry ? '' : '；当前不携带食物，旧的随身食物/存粮相关判断请 drop') + '；scope="routine" 的昼夜/四季/安全区作息习惯只要未被现实对账证伪（violated），应优先 keep，不要因为刚换了地点就轻易丢弃）；',
  '2) 若发现值得记住的新规律，补充最多 3 条新判断（statement ≤ 100 字、引用 recentFacts ID、confidence 0–1）。总结地点经验时必须同时写明伴随的危害代价（健康/精力/额外饥饿损失），勿将已知险地总结成安全食物点；同时也欢迎归纳长期的昼夜出食作息、季节食源切换与安全栖息区/山猫高频区经验，勿重复添加与 currentBeliefs 意思相同的判断。',
  '不要复述事实，推理务必简短，直接按 schema 输出紧凑 JSON，不解释。',
].join('\n');

const MAX_RECENT_BELIEFS_TO_REVIEW = 6;

function hasCalibrationEvidence(summary: unknown): boolean {
  if (!summary || typeof summary !== 'object') return false;
  const record = summary as { status?: string; violated?: number; confirmed?: number };
  if (record.status === 'violated' || record.status === 'consistent') return true;
  return Boolean((record.violated ?? 0) > 0 || (record.confirmed ?? 0) > 0);
}

export type MetacognitiveReflectionInput = {
  predictionErrorElevated: boolean;
  rollingBodyMae: number;
  selfBrier: number;
  overconfidentGaps: Array<{ context: string; predictedSuccess: number; actualSuccess: number; count: number; note: string }>;
  topFailureModes: Array<{ pattern: string; failureRate: number; attempts: number }>;
  recentSurprises: Array<{ tick: number; action: string; expected: string; actual: string }>;
};

export type ThinkingReviewResult = { added: ThinkingBelief[]; kept: number; dropped: number; unknownIds: string[]; skipped: number };

export async function reviewThinking(model: ModelSettings, deps: {
  experience: ExperienceStore;
  thinking: ThinkingStore;
  calibration?: CalibrationStore;
  metacognition?: MetacognitiveReflectionInput;
  canCarry?: boolean;
  maxActive?: number;
  fetcher?: typeof fetch;
  timeoutMs?: number;
  signal?: AbortSignal;
}): Promise<ThinkingReviewResult> {
  const { experience, thinking } = deps;
  const canCarry = deps.canCarry !== false;
  const facts = experience.facts().sort((a, b) => b.tick - a.tick).slice(0, MAX_FACTS_IN_PROMPT);
  const patterns = experience.patterns().sort((a, b) => b.lastTick - a.lastTick).slice(0, MAX_PATTERNS_IN_PROMPT);
  const allBeliefs = thinking.beliefs('active');
  const calibrationByBelief = new Map((deps.calibration?.summaries() || []).map(s => [s.beliefId, s]));
  // 局部复核：信念较多时，重审有对账记录、过时携带规则与最近更新的 6 条信念，避免满载 20 条时请求体膨胀。
  let beliefsToReview = allBeliefs;
  if (allBeliefs.length > MAX_RECENT_BELIEFS_TO_REVIEW) {
    const picked = new Map<string, ThinkingBelief>();
    for (const b of allBeliefs) {
      const cal = calibrationByBelief.get(b.id);
      if (hasCalibrationEvidence(cal) || (!canCarry && isLegacyCarryBelief(b.statement))) {
        picked.set(b.id, b);
      }
    }
    const recent = [...allBeliefs].sort((a, b) => b.updatedAt.localeCompare(a.updatedAt)).slice(0, MAX_RECENT_BELIEFS_TO_REVIEW);
    for (const b of recent) picked.set(b.id, b);
    beliefsToReview = allBeliefs.filter(b => picked.has(b.id));
  }
  const payload = {
    recentFacts: facts.map(f => ({ id: f.id, tick: f.tick, action: f.action, situation: f.situation, effect: f.effect })),
    patterns: patterns.map(p => ({ action: p.action, text: describePattern(p) })),
    currentBeliefs: beliefsToReview.map(b => ({ id: b.id, statement: b.statement, confidence: b.confidence, scope: b.scope ?? 'episodic', claim: b.claim, ...(calibrationByBelief.get(b.id) ? { calibration: calibrationByBelief.get(b.id) } : {}) })),
    ...(deps.metacognition ? {
      metacognition: {
        note: '预测误差与自我能力缺口（识别“我以为我会，但我实际不会”的过度自信场景与高频失败模式，据此修正或补充自我判断）',
        ...deps.metacognition,
      },
    } : {}),
  };
  const reply = await chat(model, {
    messages: [
      { role: 'system', content: thinkingSystemPrompt(canCarry) },
      { role: 'user', content: JSON.stringify(payload) },
    ],
    format: responseSchema,
    think: model.name.startsWith('deepseek-r1') ? null : false,
    keepAlive: '5m',
    seed: model.seed,
  }, { fetcher: deps.fetcher, timeoutMs: deps.timeoutMs ?? model.timeoutMs, signal: deps.signal });
  const parsed = JSON.parse(reply.content) as { beliefs?: unknown; review?: unknown };
  if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.beliefs) || !Array.isArray(parsed.review)) throw new Error('思考复核输出缺少 beliefs 或 review 数组');

  thinking.syncFactIds(experience.facts().map(f => f.id));
  const verdicts: ReviewVerdict[] = parsed.review.map(v => v as ReviewVerdict);
  const reviewResult = thinking.review(verdicts);

  const maxActive = deps.maxActive ?? 20;
  const added: ThinkingBelief[] = [];
  let skipped = 0;
  for (const raw of parsed.beliefs.slice(0, MAX_NEW_BELIEFS)) {
    const activeCount = thinking.beliefs('active').length;
    if (activeCount >= maxActive) { skipped += 1; continue; }
    try {
      added.push(thinking.add(raw as { statement: string; basisFactIds: string[]; confidence: number }));
    } catch { skipped += 1; }
  }
  return { added, ...reviewResult, skipped };
}
