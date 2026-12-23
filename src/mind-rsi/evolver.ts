import { setTimeout as delay } from 'node:timers/promises';
import { chat, type ChatOptions, type ChatReply } from '../agent/client.ts';
import type { ModelSettings } from '../config/settings.ts';
import { DEFAULT_MAX_META_BELIEFS, MetaBeliefStore, VALID_CODEX_CATEGORIES, VALID_META_TRIGGERS } from '../thinking/meta-store.ts';
import type { MetaBeliefInput, MetaBeliefPatch, MetaBeliefTrigger, MetaCodexCategory } from '../thinking/types.ts';
import { aggregateSuiteMetrics } from './evaluator.ts';
import type { EpisodeTrace, LifesaveSuiteMetrics, RealWorldTrace, RejectedPatchMemory } from './types.ts';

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
          category: { type: 'string', enum: [...VALID_CODEX_CATEGORIES] },
          confidence: { type: 'number' },
          evidenceSummary: { type: 'string' },
          sourceCases: { type: 'array', items: { type: 'string' } },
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
          category: { type: 'string', enum: [...VALID_CODEX_CATEGORIES] },
          confidence: { type: 'number' },
          evidenceSummary: { type: 'string' },
          sourceCases: { type: 'array', items: { type: 'string' } },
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
    '你是林间小鹿的「《林间生存法典》自主进化器（Mind-RSI V3.0）」。',
    '你会收到：1) 当前跨地图生存法典 currentRules；2) 单步血泪死局考卡的救命评估 lifesaveSummary 与未救活的死局案例 failedLifesaveCards（若有，含真实 3D 阵亡/重伤瞬间、下风口嗅觉预警与昼夜安全区作息考题）；3) 本轮多张随机森林图的试活汇总 trialSummary 与 trialReports；4) 真实 3D 森林长局实战战例 realWorldReports（若有）；5) 近期被门禁淘汰的历史补丁 recentRejections（若有）。',
    '你的目标：按五大法典篇章精准积累救命法宝（add / rewrite / retire）：',
    '  - early_warning（预警避险篇，triggers 仅挂 scent_warn / early_alert）：下风口闻到野兽气味或远距异响时提前避开转向安全区/小屋，确认清净再觅食；',
    '  - predator_escape（照面逃生篇，triggers 仅挂 wildlife / post_chase）：山猫近逼/贴边角时果断朝开阔腹地或小屋疾奔脱身，刚躲开扑空余悸未消时切勿原地休息；',
    '  - hazard_escape（险地脱困篇，triggers 仅挂 underfoot_hazard / hazard）：站在已扣血险地时绝不原地休息，残血先普通移动到安全邻格脱离；',
    '  - survival_balance（体能续航篇，triggers 挂 low_energy / low_health / hungry / weather）：安全区精力归零及时休息止损、寒夜靠近暖灯小屋、保留应急疾奔余量；',
    '  - routine_habitat（作息栖息篇，triggers 挂 dusk_approaching / night_outdoor / winter_season / freezing_cold / in_verified_safe / near_predator_hotspot）：白天视野宽优先外出觅食，午后日斜树影拉长空气转凉且不饿时凭感官提前向自认安全区收拢归巢、远离山猫高频区，严寒或入夜后在安全区/暖灯小屋静卧反刍过夜（暖和省力且养伤更快），入冬优先寻耐寒冬芽/苔藓。',
    '硬性约束（违反会导致死局关或陌生图盲考翻车）：',
    '- 严禁过度泛化植物或地形类别：不同随机地图里，浆果/红莓/野果丛既有安全高产点也有隐形险地，绝不能写“所有红莓/果丛都会扣血”；正确规律只能基于实际观测。',
    '- 严禁出现具体坐标（如 (9,3)）或单张地图独有地名；只使用跨图通用概念（山猫、野兽气味/下风口、庇护所/小屋暖灯、开阔腹地/远离地图边角、已造成伤害的险地、精力、饥饿、体力、疾奔）。',
    '- 优先保留已验证有效的法宝，通过新增 1 条（add）精准补齐 failedLifesaveCards 或 realWorldReports 中尚未覆盖的死局篇章，不要破坏已有高胜率法则，严禁提交一字未改的空 rewrite。',
    '- 吸取负反馈教训：recentRejections 是已丢弃的历史失败补丁，**不在** currentRules 中，严禁放进 retire，严禁原样重复提交已失败语句。retire 和 rewrite 只能填 currentRules 里真实存在的 id。',
    '- 严禁跨情境误触发：预警避险法则只挂 ["scent_warn","early_alert"]，照面山猫法则只挂 ["wildlife","post_chase"]，站在险地法则只挂 ["underfoot_hazard"]；切勿把山猫法则挂到 low_energy / hungry / general 上压制正常休养进食！',
    '- 严禁只在 reasoning 里口头分析却把 add/rewrite 留空：只要存在未救活死局（failedLifesaveCards）或真实/试活伤亡，就必须把最关键的 1 条救命法宝写入 add（或实质改写 rewrite）。',
    '- 动作能耗常识：离开普通地形险地只需普通移动 1 格（耗精 1）；sprint（耗精 4）主要留给山猫近距威胁或重伤紧急脱身，逃生时须朝开阔腹地或安全区拉开，绝不把自己逼入地图边角死角。',
    canCarry
      ? '- 允许结合随身携带食物上限总结规律。'
      : '- 当前世界为就地取食（不能携带食物），严禁写出“存粮/随身食物/背包”相关法则；eat 仅在有成熟食物位置就地进食，遇险且精力 ≥5 时可用 sprint_* 沿直线疾奔 2 格拉开距离。',
    `- 每轮最多 add ${MAX_ADD_PER_ROUND} 条、rewrite ${MAX_REWRITE_PER_ROUND} 条、retire ${MAX_RETIRE_PER_ROUND} 条；活跃法宝封顶 ${maxActive} 条，每条 statement 不超过 90 字。`,
    `- triggers 仅允许：${VALID_META_TRIGGERS.join(' / ')}。`,
    '- 推理简短，严格按 JSON schema 输出，不输出多余文字。',
  ].join('\n');
}

export async function proposeMindPatch(
  model: ModelSettings,
  deps: {
    currentMind: MetaBeliefStore;
    trialTraces: readonly EpisodeTrace[];
    lifesaveMetrics?: LifesaveSuiteMetrics | null;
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
  const failedLifesaveCards = deps.lifesaveMetrics
    ? deps.lifesaveMetrics.results
      .filter(r => !r.saved)
      .slice(0, 8)
      .map(r => ({
        cardId: r.cardId,
        source: r.source,
        category: r.category,
        label: r.label,
        chosenAction: r.chosenAction,
        detail: r.detail,
        note: r.note,
      }))
    : undefined;
  const payload = {
    generation: deps.currentMind.generation(),
    maxActive,
    currentRules: deps.currentMind.beliefs('active').map(b => ({
      id: b.id,
      category: b.category,
      statement: b.statement,
      triggers: b.triggers,
      confidence: b.confidence,
      generation: b.generation,
    })),
    ...(deps.lifesaveMetrics ? {
      lifesaveSummary: {
        saved: deps.lifesaveMetrics.saved,
        total: deps.lifesaveMetrics.total,
        passRate: deps.lifesaveMetrics.passRate,
        byCategory: deps.lifesaveMetrics.byCategory,
      },
      ...(failedLifesaveCards?.length ? { failedLifesaveCards } : {}),
    } : {}),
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

  const hasLifesaveFailures = Boolean(deps.lifesaveMetrics && deps.lifesaveMetrics.saved < deps.lifesaveMetrics.total);
  const hasRealFailures = Boolean(deps.realWorldTraces?.some(r =>
    r.dead || r.predatorHits > 0 || r.hazardHits > 0 || r.exhaustionTicks > 0 || r.starvationTicks > 0 || r.disturbedRests > 0,
  ));
  const hasFailures =
    hasLifesaveFailures
    || hasRealFailures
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
          ...(item.category ? { category: item.category as MetaCodexCategory } : {}),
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
