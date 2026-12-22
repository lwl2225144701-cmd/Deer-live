import { setTimeout as delay } from 'node:timers/promises';
import { chat, type ChatOptions, type ChatReply } from '../agent/client.ts';
import type { ModelSettings } from '../config/settings.ts';
import { DEFAULT_MAX_META_BELIEFS, MetaBeliefStore, VALID_META_TRIGGERS } from '../thinking/meta-store.ts';
import type { MetaBeliefInput, MetaBeliefPatch, MetaBeliefTrigger } from '../thinking/types.ts';
import { aggregateSuiteMetrics } from './evaluator.ts';
import type { EpisodeTrace, RealWorldTrace, RejectedPatchMemory } from './types.ts';

const MAX_ADD_PER_ROUND = 2;
const MAX_REWRITE_PER_ROUND = 2;
const MAX_RETIRE_PER_ROUND = 3;
const EVOLVER_MAX_ATTEMPTS = 3;
const EVOLVER_RETRY_BASE_MS = 1500;

function isRetryableEvolverError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const status = (error as { status?: number }).status;
  if (typeof status === 'number') return status === 408 || status === 429 || status >= 500;
  return error.name === 'TimeoutError'
    || /fetch failed|network|socket|ECONNRESET|ETIMEDOUT|EAI_AGAIN|timed out|aborted|模型未返回内容|响应不是 JSON|响应不完整/i.test(error.message);
}

async function chatWithRetry(
  model: ModelSettings,
  options: ChatOptions,
  deps: { fetcher?: typeof fetch; timeoutMs?: number; signal?: AbortSignal },
): Promise<ChatReply> {
  let lastError: unknown;
  for (let attempt = 1; attempt <= EVOLVER_MAX_ATTEMPTS; attempt++) {
    try {
      const attemptOptions = attempt === 1
        ? options
        : { ...options, seed: (options.seed ?? model.seed) + attempt * 17 };
      return await chat(model, attemptOptions, deps);
    } catch (error) {
      if (deps.signal?.aborted || attempt >= EVOLVER_MAX_ATTEMPTS || !isRetryableEvolverError(error)) {
        throw error;
      }
      lastError = error;
      await delay(EVOLVER_RETRY_BASE_MS * attempt, undefined, { signal: deps.signal });
    }
  }
  throw lastError;
}

const patchSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    reasoning: { type: 'string' },
    add: {
      type: 'array',
      maxItems: MAX_ADD_PER_ROUND,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          statement: { type: 'string' },
          triggers: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { type: 'string', enum: [...VALID_META_TRIGGERS] },
          },
          confidence: { type: 'number' },
          evidenceSummary: { type: 'string' },
        },
        required: ['statement', 'triggers', 'confidence'],
      },
    },
    rewrite: {
      type: 'array',
      maxItems: MAX_REWRITE_PER_ROUND,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string' },
          statement: { type: 'string' },
          triggers: {
            type: 'array',
            minItems: 1,
            maxItems: 4,
            items: { type: 'string', enum: [...VALID_META_TRIGGERS] },
          },
          confidence: { type: 'number' },
          evidenceSummary: { type: 'string' },
        },
        required: ['id', 'statement'],
      },
    },
    retire: {
      type: 'array',
      maxItems: MAX_RETIRE_PER_ROUND,
      items: { type: 'string' },
    },
  },
  required: ['reasoning', 'add', 'rewrite', 'retire'],
};

function evolverSystemPrompt(canCarry: boolean, maxActive: number): string {
  return [
    '你是林间小鹿的「跨局通用法则进化器（Mind-RSI）」。',
    '你会收到：1) 当前跨地图通用法则库 currentRules；2) 本轮多张随机森林图的试活汇总 trialSummary 与各局关键失误 trialReports；3) 来自真实 3D 森林长局运行的实战战例 realWorldReports（若有，含真实思考间隙山猫脉冲扑咬、地图边界逼角、连奔耗精与真实死亡归因）；4) 近期在陌生盲考中被淘汰的历史补丁 recentRejections（若有）。',
    '你的目标：综合 trialReports 与 realWorldReports，精准瞄准最主要的掉分/伤亡根因（死亡、山猫扑咬/逼入边界死角、连奔耗穿精力、近旁强行休息、精力透支、饥饿顶格、反复在已知扣血格停留），提出小步、克制、高泛化性的法则补丁（add / rewrite / retire）。',
    '硬性约束（违反会导致陌生图盲考翻车）：',
    '- 严禁过度泛化植物或地形类别：不同随机地图里，浆果/红莓/野果丛既有安全高产点也有隐形险地，绝不能写“所有红莓/果丛都会扣血”；正确规律只能基于实际观测（如“仅对已实际造成扣血/异常耗精的地点标记避开或吃完立刻离开，未受伤的常规果丛照常觅食”）。',
    '- 严禁出现具体坐标（如 (9,3)）或单张地图独有地名；只使用跨图通用概念（山猫、庇护所/小屋暖灯、开阔腹地/远离地图边角、已造成伤害的险地、精力、饥饿、体力、疾奔）。',
    '- 若 currentRules 已有经验证有效的险地法则，优先保留它，并用新增 1 条（add）专注解决另一个尚未覆盖的核心短板（如山猫追击方向/远离边角死胡同/近旁不休息/留足疾奔精力），不要轻易破坏已生效法则。',
    '- 宁缺毋滥、一次聚焦 1 个核心短板：优先只新增或改写 1 条最确定的高收益法则，不要顺手塞入缺乏证据的附带猜想。',
    '- 吸取负反馈教训：recentRejections 是已经被丢弃的历史失败补丁（含 sideEffects 副作用指标），**不在** currentRules 中，严禁把它们放进 retire，也严禁原样重复提交已经失败的语句！必须针对 sideEffects 收窄条件或修正触发情境。retire 和 rewrite 只能填 currentRules 里真实存在的 id（currentRules 为空时，rewrite 与 retire 必须为 []）。',
    '- 严禁跨情境误触发：专门针对山猫逃生的法则，triggers 只能挂 ["wildlife"]（切勿挂 low_energy / hungry / general），否则无山猫时也会误压制正常进食与休养导致饥饿顶格或精力透支！也不要写绝对化“不停步进食或休息”，应限定为“山猫近旁追击时”并强调脱险后精力不足要及时恢复。',
    '- 严禁只在 reasoning 里口头分析却把 add/rewrite 留空：只要 trialSummary 中存在伤亡、被咬、踩险地、精力透支或饥饿顶格，就必须把最关键的 1 条具体法则真正写入 add（或 rewrite）数组。',
    '- 注意动作能耗常识：离开普通地形险地只需普通移动 1 格（耗精 3），不必在没有山猫追击时白白消耗 sprint（耗精 9）；sprint 主要留给山猫近距威胁或重伤紧急脱身。',
    canCarry
      ? '- 允许结合随身携带食物上限总结规律。'
      : '- 当前世界为就地取食（不能携带食物），严禁写出“存粮/随身食物/背包”相关法则；eat 仅在有成熟食物位置就地进食，遇险或重伤且精力 ≥10 时可用 sprint_* 沿直线疾奔 2 格拉开距离。',
    `- 每轮最多 add ${MAX_ADD_PER_ROUND} 条、rewrite ${MAX_REWRITE_PER_ROUND} 条、retire ${MAX_RETIRE_PER_ROUND} 条；活跃法则封顶 ${maxActive} 条，每条 statement 不超过 90 字。`,
    '- triggers 必须精准匹配情境：wildlife / low_health / low_energy / hungry / hazard / weather / general。',
    '- 推理简短，严格按 JSON schema 输出，不输出多余文字。',
  ].join('\n');
}

export async function proposeMindPatch(
  model: ModelSettings,
  deps: {
    currentMind: MetaBeliefStore;
    trialTraces: readonly EpisodeTrace[];
    realWorldTraces?: readonly RealWorldTrace[];
    recentRejections?: readonly RejectedPatchMemory[];
    canCarry?: boolean;
    maxActive?: number;
    evolverReasoningEffort?: string;
    fetcher?: typeof fetch;
    timeoutMs?: number;
    signal?: AbortSignal;
  },
): Promise<MetaBeliefPatch> {
  const canCarry = deps.canCarry === true;
  const maxActive = deps.maxActive ?? DEFAULT_MAX_META_BELIEFS;
  const evolverModel: ModelSettings =
    deps.evolverReasoningEffort && model.provider === 'openai-compatible'
      ? { ...model, reasoningEffort: deps.evolverReasoningEffort }
      : model;
  const trialSummary = aggregateSuiteMetrics(deps.trialTraces);
  const realWorldReports = deps.realWorldTraces?.length
    ? deps.realWorldTraces.map(r => ({
      sourceLabel: r.sourceLabel,
      survivedTicks: r.survivedTicks,
      dead: r.dead,
      deathCause: r.deathCause,
      finalHealth: r.finalHealth,
      finalEnergy: r.finalEnergy,
      finalHunger: r.finalHunger,
      mealsEaten: r.mealsEaten,
      rests: r.rests,
      sprints: r.sprints,
      predatorHits: r.predatorHits,
      turnBites: r.turnBites,
      pulseBites: r.pulseBites,
      predatorDodges: r.predatorDodges,
      disturbedRests: r.disturbedRests,
      hazardHits: r.hazardHits,
      exhaustionTicks: r.exhaustionTicks,
      starvationTicks: r.starvationTicks,
      slowestDecisionMs: r.slowestDecisionMs,
      tacticalFindings: r.tacticalFindings,
      criticalMoments: r.criticalMoments.slice(0, 6),
    }))
    : undefined;
  const payload = {
    generation: deps.currentMind.generation(),
    maxActive,
    currentRules: deps.currentMind.beliefs('active').map(b => ({
      id: b.id,
      statement: b.statement,
      triggers: b.triggers,
      confidence: b.confidence,
      generation: b.generation,
    })),
    ...(deps.recentRejections?.length ? { recentRejections: deps.recentRejections.slice(-3) } : {}),
    ...(realWorldReports ? { realWorldReports } : {}),
    trialSummary,
    trialReports: deps.trialTraces.map(t => ({
      label: t.label,
      survivedTicks: t.survivedTicks,
      plannedSteps: t.plannedSteps,
      dead: t.dead,
      deathCause: t.deathCause,
      finalHealth: t.finalHealth,
      finalEnergy: t.finalEnergy,
      finalHunger: t.finalHunger,
      mealsEaten: t.mealsEaten,
      sprints: t.sprints,
      predatorHits: t.predatorHits,
      predatorDodges: t.predatorDodges,
      hazardHits: t.hazardHits,
      exhaustionTicks: t.exhaustionTicks,
      starvationTicks: t.starvationTicks,
      score: t.score,
      criticalMoments: t.criticalMoments.slice(0, 4),
    })),
  };

  const hasRealFailures = Boolean(deps.realWorldTraces?.some(r =>
    r.dead || r.predatorHits > 0 || r.hazardHits > 0 || r.exhaustionTicks > 0 || r.starvationTicks > 0 || r.disturbedRests > 0,
  ));
  const hasFailures =
    hasRealFailures
    || trialSummary.deaths > 0
    || trialSummary.predatorHits > 0
    || trialSummary.hazardHits > 0
    || trialSummary.exhaustionTicks > 0
    || trialSummary.starvationTicks > 0;

  const parsePatch = (content: string): MetaBeliefPatch => {
    const parsed = JSON.parse(content) as Partial<MetaBeliefPatch>;
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.add) || !Array.isArray(parsed.rewrite) || !Array.isArray(parsed.retire)) {
      throw new Error('Mind-RSI 反思输出缺少 add / rewrite / retire 数组');
    }
    const validIds = new Set(deps.currentMind.beliefs('active').map(b => b.id));
    return {
      reasoning: typeof parsed.reasoning === 'string' ? parsed.reasoning.trim().slice(0, 400) : '',
      add: (parsed.add as MetaBeliefInput[]).slice(0, MAX_ADD_PER_ROUND),
      rewrite: (parsed.rewrite as MetaBeliefPatch['rewrite'])
        .filter(item => item && typeof item.id === 'string' && validIds.has(item.id))
        .slice(0, MAX_REWRITE_PER_ROUND)
        .map(item => ({
          ...item,
          ...(item.triggers ? { triggers: item.triggers as MetaBeliefTrigger[] } : {}),
        })),
      retire: parsed.retire.map(String).filter(id => validIds.has(id)).slice(0, MAX_RETIRE_PER_ROUND),
    };
  };

  const baseMessages = [
    { role: 'system' as const, content: evolverSystemPrompt(canCarry, maxActive) },
    { role: 'user' as const, content: JSON.stringify(payload) },
  ];

  const evolverTimeoutMs = deps.timeoutMs ?? Math.max(evolverModel.timeoutMs, 90_000);
  const reply = await chatWithRetry(evolverModel, {
    messages: baseMessages,
    format: patchSchema,
    think: evolverModel.name.startsWith('deepseek-r1') ? null : false,
    keepAlive: '5m',
    seed: evolverModel.seed,
  }, {
    fetcher: deps.fetcher,
    timeoutMs: evolverTimeoutMs,
    signal: deps.signal,
  });

  let patch = parsePatch(reply.content);
  const rejectedStatements = new Set(
    (deps.recentRejections ?? []).flatMap(r => [...r.added, ...r.rewritten]).map(s => s.trim()),
  );
  const repeatedRejected = patch.add.some(a => rejectedStatements.has(a.statement.trim()))
    || patch.rewrite.some(r => rejectedStatements.has(r.statement.trim()));
  // 用同一份 applyPatch 单一真相源预检是否产生实质变更（同时拦截空补丁与一字未改的空改写）。
  const previewMutation = deps.currentMind.clone().applyPatch(patch, {
    generation: deps.currentMind.generation() + 1,
    maxActive,
    canCarry,
  });
  const hadRawRewriteOrAdd = patch.add.length > 0 || patch.rewrite.length > 0;
  const noEffectiveChange = (previewMutation.added + previewMutation.rewritten + previewMutation.retired) === 0;
  const emptyDespiteFailures = hasFailures && noEffectiveChange;
  // 容错重试：若存在真实失误却输出空补丁/一字未改的空改写，或原样复用了近期已淘汰语句，补发一次纠正请求。
  if (emptyDespiteFailures || repeatedRejected) {
    const correctionPrompt = repeatedRejected
      ? '你刚才输出了与 recentRejections 中已淘汰补丁完全相同的语句。请对照 recentRejections 的 sideEffects（例如误触发导致饥饿顶格或精力透支），收窄 triggers（山猫法则只用 ["wildlife"]）并改写成更精准、无副作用的新法则，严格输出 JSON。'
      : hadRawRewriteOrAdd
        ? '你刚才提交的 rewrite/add 与 currentRules 已有内容完全相同（属于无效空改写，未产生任何实际变化）。请不要重复抄写已有法则，而是真正新增 1 条解决当前短板的新法则，或实质修改现有法则文本，严格输出 JSON。'
        : '你刚才只在 reasoning 里做了分析，但 add / rewrite / retire 全部为空（或引用了不存在的 id）。请把你最确定的 1 条跨地图通用法则真正写入 add 数组（或改写 currentRules 中的有效 id），严格输出 JSON。';
    const retry = await chatWithRetry(evolverModel, {
      messages: [
        ...baseMessages,
        { role: 'assistant' as const, content: reply.content },
        { role: 'user' as const, content: correctionPrompt },
      ],
      format: patchSchema,
      think: evolverModel.name.startsWith('deepseek-r1') ? null : false,
      keepAlive: '5m',
      seed: evolverModel.seed + 1,
    }, {
      fetcher: deps.fetcher,
      timeoutMs: evolverTimeoutMs,
      signal: deps.signal,
    });
    patch = parsePatch(retry.content);
  }
  return patch;
}

export function mutateMetaMind(
  baseline: MetaBeliefStore,
  patch: MetaBeliefPatch,
  options: { generation: number; maxActive?: number; canCarry?: boolean },
): { candidate: MetaBeliefStore; mutation: { added: number; rewritten: number; retired: number; skipped: number } } {
  const candidate = baseline.clone();
  const mutation = candidate.applyPatch(patch, {
    generation: options.generation,
    maxActive: options.maxActive ?? DEFAULT_MAX_META_BELIEFS,
    canCarry: options.canCarry,
  });
  return { candidate, mutation };
}
