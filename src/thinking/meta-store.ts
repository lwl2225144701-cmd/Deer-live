import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { isLegacyCarryBelief } from './store.ts';
import type {
  BeliefQueryContext,
  MetaBelief,
  MetaBeliefInput,
  MetaBeliefPatch,
  MetaBeliefStatus,
  MetaBeliefTrigger,
  MetaCodexCategory,
  MetaLifesaveStats,
  SelfBelief,
} from './types.ts';

const VERSION = 1;
export const DEFAULT_MAX_META_BELIEFS = 10;
export const VALID_META_TRIGGERS: readonly MetaBeliefTrigger[] = [
  'scent_warn',
  'early_alert',
  'wildlife',
  'post_chase',
  'underfoot_hazard',
  'low_health',
  'low_energy',
  'hungry',
  'hazard',
  'weather',
  'dusk_approaching',
  'night_outdoor',
  'winter_season',
  'freezing_cold',
  'in_verified_safe',
  'near_predator_hotspot',
  'general',
];

export const VALID_CODEX_CATEGORIES: readonly MetaCodexCategory[] = [
  'early_warning',
  'predator_escape',
  'hazard_escape',
  'survival_balance',
  'routine_habitat',
];

export function inferCodexCategory(triggers: readonly MetaBeliefTrigger[]): MetaCodexCategory {
  if (triggers.includes('scent_warn') || triggers.includes('early_alert')) return 'early_warning';
  if (triggers.includes('wildlife') || triggers.includes('post_chase')) return 'predator_escape';
  if (triggers.includes('underfoot_hazard') || triggers.includes('hazard')) return 'hazard_escape';
  if (
    triggers.includes('dusk_approaching')
    || triggers.includes('night_outdoor')
    || triggers.includes('winter_season')
    || triggers.includes('freezing_cold')
    || triggers.includes('in_verified_safe')
    || triggers.includes('near_predator_hotspot')
  ) {
    return 'routine_habitat';
  }
  return 'survival_balance';
}

const COORDINATE_PATTERN = /(?:\(\s*\d+\s*[,，]\s*\d+\s*\))|(?:\b\d+\s*,\s*\d+\b)/;
const clone = <T>(value: T): T => structuredClone(value);
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);

export function validateMetaStatement(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.trim().length > 120) {
    throw new Error('通用法则文本必须是不超过 120 字的非空字符串');
  }
  const text = value.trim();
  if (COORDINATE_PATTERN.test(text)) {
    throw new Error('通用法则不得包含具体地图坐标，须保持跨地图可泛化');
  }
  return text;
}

function triggersOf(value: unknown): MetaBeliefTrigger[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    throw new Error('通用法则必须声明 1–4 个触发情境 triggers');
  }
  const unique = new Set<MetaBeliefTrigger>();
  for (const item of value) {
    if (typeof item !== 'string' || !VALID_META_TRIGGERS.includes(item as MetaBeliefTrigger)) {
      throw new Error(`非法法则触发情境：${String(item)}`);
    }
    unique.add(item as MetaBeliefTrigger);
  }
  return [...unique];
}

function confidenceOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error('通用法则置信度必须是 0–1 之间的数字');
  }
  return Math.round(value * 1000) / 1000;
}

function evidenceOf(value: unknown): string {
  if (value === undefined) return '';
  if (typeof value !== 'string' || value.length > 160) {
    throw new Error('通用法则 evidenceSummary 必须是不超过 160 字的字符串');
  }
  return value.trim();
}

function categoryOf(value: unknown, triggers: readonly MetaBeliefTrigger[]): MetaCodexCategory {
  if (typeof value === 'string' && VALID_CODEX_CATEGORIES.includes(value as MetaCodexCategory)) {
    return value as MetaCodexCategory;
  }
  return inferCodexCategory(triggers);
}

function sourceCasesOf(value: unknown): string[] | undefined {
  if (!Array.isArray(value) || value.length === 0) return undefined;
  const cleaned = [...new Set(value.filter(v => typeof v === 'string' && v.trim()).map(v => v.trim().slice(0, 64)))].slice(0, 8);
  return cleaned.length ? cleaned : undefined;
}

function lifesaveStatsOf(value: unknown): MetaLifesaveStats | undefined {
  if (!isObject(value)) return undefined;
  const saved = Number(value.saved);
  const total = Number(value.total);
  if (!Number.isSafeInteger(saved) || !Number.isSafeInteger(total) || saved < 0 || total < 1 || saved > total) return undefined;
  return { saved, total };
}

function metaBeliefOf(value: unknown): MetaBelief {
  if (!isObject(value)) throw new Error('通用法则条目必须是对象');
  const status: MetaBeliefStatus = value.status === 'retired' ? 'retired' : 'active';
  if (value.status !== status) throw new Error('通用法则 status 只能是 active 或 retired');
  if (!Number.isSafeInteger(value.generation) || (value.generation as number) < 0) {
    throw new Error('通用法则 generation 必须是非负整数');
  }
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (typeof value[field] !== 'string' || Number.isNaN(Date.parse(value[field] as string))) {
      throw new Error(`通用法则 ${field} 必须是有效时间字符串`);
    }
  }
  if (typeof value.id !== 'string' || !value.id.trim()) throw new Error('通用法则缺少有效 id');
  const triggers = triggersOf(value.triggers);
  const sourceCases = sourceCasesOf(value.sourceCases);
  const lifesaveStats = lifesaveStatsOf(value.lifesaveStats);
  return {
    id: value.id.trim(),
    statement: validateMetaStatement(value.statement),
    triggers,
    category: categoryOf(value.category, triggers),
    confidence: confidenceOf(value.confidence),
    generation: value.generation as number,
    evidenceSummary: evidenceOf(value.evidenceSummary),
    ...(sourceCases ? { sourceCases } : {}),
    ...(lifesaveStats ? { lifesaveStats } : {}),
    status,
    createdAt: String(value.createdAt),
    updatedAt: String(value.updatedAt),
  };
}

function metaTriggerBoost(belief: MetaBelief, ctx: BeliefQueryContext): number {
  let boost = 0;
  for (const trigger of belief.triggers) {
    switch (trigger) {
      case 'scent_warn':
        if (ctx.scentWarn) boost += 0.36;
        break;
      case 'early_alert':
        if (ctx.earlyWildlifeAlert) boost += 0.32;
        break;
      case 'wildlife':
        if (ctx.wildlifeActive) boost += 0.50;
        break;
      case 'post_chase':
        if (ctx.postChase) boost += 0.46;
        break;
      case 'underfoot_hazard':
        if (ctx.underfootHazard) boost += 0.52;
        break;
      case 'low_health':
        if (ctx.lowHealth) boost += 0.36;
        break;
      case 'low_energy':
        if (ctx.lowEnergy) boost += 0.28;
        break;
      case 'hungry':
        if (ctx.hungry) boost += 0.22;
        break;
      case 'hazard':
        if (ctx.underfootHazard) boost += 0.34;
        else if (ctx.nearKnownHazard) boost += 0.20;
        else if (ctx.nearKnownHazard === undefined && (ctx.lowHealth || ctx.nearbyPlaces?.size)) boost += 0.16;
        break;
      case 'weather':
        if (ctx.weather === 'rain' || ctx.weather === 'snow' || ctx.daylight === 'night' || ctx.daylight === 'dusk') {
          boost += 0.18;
        }
        break;
      case 'dusk_approaching':
        if (ctx.daylight === 'dusk' || ctx.approachingNight) boost += 0.30;
        break;
      case 'night_outdoor':
        if (ctx.daylight === 'night' && !ctx.inVerifiedSafe) boost += 0.34;
        break;
      case 'winter_season':
        if (ctx.season === 'winter') boost += 0.32;
        break;
      case 'freezing_cold':
        if (ctx.freezingCold) boost += 0.30;
        break;
      case 'in_verified_safe':
        if (ctx.inVerifiedSafe) boost += 0.28;
        break;
      case 'near_predator_hotspot':
        if (ctx.nearPredatorHotspot) boost += 0.38;
        break;
      case 'general':
        boost += 0.06;
        break;
    }
  }
  return boost;
}

export type MetaMindSnapshotMetadata = {
  generation: number;
  promotedAt: string | null;
  summary: Record<string, unknown> | null;
};

// 跨生死/跨随机地图的通用生存法则库（Mind-RSI 的演化载体）：
// 与局内 ThinkingStore 职责严格分离——局内记单张图地标经验，跨局沉淀通用生存原则。
export class MetaBeliefStore {
  private beliefList: MetaBelief[] = [];
  private meta: MetaMindSnapshotMetadata = { generation: 0, promotedAt: null, summary: null };

  generation(): number {
    return this.meta.generation;
  }

  metadata(): MetaMindSnapshotMetadata {
    return clone(this.meta);
  }

  setMetadata(next: Partial<MetaMindSnapshotMetadata>): void {
    if (next.generation !== undefined) {
      if (!Number.isSafeInteger(next.generation) || next.generation < 0) {
        throw new Error('generation 必须是非负整数');
      }
      this.meta.generation = next.generation;
    }
    if (next.promotedAt !== undefined) this.meta.promotedAt = next.promotedAt;
    if (next.summary !== undefined) this.meta.summary = next.summary ? clone(next.summary) : null;
  }

  beliefs(status?: MetaBeliefStatus): MetaBelief[] {
    const list = status ? this.beliefList.filter(b => b.status === status) : this.beliefList;
    return clone(list);
  }

  add(input: MetaBeliefInput, options: { generation?: number; canCarry?: boolean } = {}): MetaBelief {
    const statement = validateMetaStatement(input.statement);
    if (options.canCarry === false && isLegacyCarryBelief(statement)) {
      throw new Error('不携带食物模式下不得写入存粮/随身食物法则');
    }
    const triggers = triggersOf(input.triggers);
    const category = categoryOf(input.category, triggers);
    const confidence = confidenceOf(input.confidence);
    const evidenceSummary = evidenceOf(input.evidenceSummary);
    const sourceCases = sourceCasesOf(input.sourceCases);
    const generation = options.generation ?? this.meta.generation;
    const now = new Date().toISOString();
    const existing = this.beliefList.find(b => b.status === 'active' && b.statement === statement);
    if (existing) {
      existing.triggers = [...new Set([...existing.triggers, ...triggers])].slice(0, 4);
      existing.category = categoryOf(input.category ?? existing.category, existing.triggers);
      existing.confidence = Math.max(existing.confidence, confidence);
      existing.generation = Math.max(existing.generation, generation);
      if (evidenceSummary) existing.evidenceSummary = evidenceSummary;
      if (sourceCases) existing.sourceCases = [...new Set([...(existing.sourceCases ?? []), ...sourceCases])].slice(0, 8);
      existing.updatedAt = now;
      return clone(existing);
    }
    const created: MetaBelief = {
      id: `meta_${randomUUID().slice(0, 8)}`,
      statement,
      triggers,
      category,
      confidence,
      generation,
      evidenceSummary,
      ...(sourceCases ? { sourceCases } : {}),
      status: 'active',
      createdAt: now,
      updatedAt: now,
    };
    this.beliefList.push(created);
    return clone(created);
  }

  recordLifesaveResult(stats: MetaLifesaveStats): void {
    const valid = lifesaveStatsOf(stats);
    if (!valid) return;
    for (const b of this.beliefList) {
      if (b.status === 'active') b.lifesaveStats = { ...valid };
    }
  }

  // 原子应用一轮 Mind-RSI 变异补丁（淘汰 -> 改写 -> 新增 -> 封顶裁剪），返回变更摘要。
  applyPatch(
    patch: MetaBeliefPatch,
    options: { generation: number; maxActive?: number; canCarry?: boolean },
  ): { added: number; rewritten: number; retired: number; skipped: number } {
    const now = new Date().toISOString();
    const maxActive = options.maxActive ?? DEFAULT_MAX_META_BELIEFS;
    let added = 0;
    let rewritten = 0;
    let retired = 0;
    let skipped = 0;

    for (const id of patch.retire ?? []) {
      const target = this.beliefList.find(b => b.id === id && b.status === 'active');
      if (!target) { skipped += 1; continue; }
      target.status = 'retired';
      target.updatedAt = now;
      retired += 1;
    }

    const sameTriggers = (a: readonly MetaBeliefTrigger[], b: readonly MetaBeliefTrigger[]) =>
      a.length === b.length && a.every(t => b.includes(t));

    for (const item of patch.rewrite ?? []) {
      const target = this.beliefList.find(b => b.id === item.id && b.status === 'active');
      if (!target) { skipped += 1; continue; }
      try {
        const statement = validateMetaStatement(item.statement);
        if (options.canCarry === false && isLegacyCarryBelief(statement)) { skipped += 1; continue; }
        const nextTriggers = item.triggers ? triggersOf(item.triggers) : target.triggers;
        const nextConfidence = item.confidence !== undefined ? confidenceOf(item.confidence) : target.confidence;
        const nextEvidence = item.evidenceSummary !== undefined ? evidenceOf(item.evidenceSummary) : target.evidenceSummary;
        // 拦截一字未改的空改写，避免浪费整轮试活与盲考评估。
        if (statement === target.statement && sameTriggers(target.triggers, nextTriggers) && nextConfidence === target.confidence) {
          skipped += 1;
          continue;
        }
        target.statement = statement;
        target.triggers = nextTriggers;
        target.category = categoryOf(item.category ?? target.category, nextTriggers);
        target.confidence = nextConfidence;
        target.evidenceSummary = nextEvidence;
        const nextCases = sourceCasesOf(item.sourceCases);
        if (nextCases) target.sourceCases = [...new Set([...(target.sourceCases ?? []), ...nextCases])].slice(0, 8);
        target.generation = options.generation;
        target.updatedAt = now;
        rewritten += 1;
      } catch {
        skipped += 1;
      }
    }

    for (const raw of patch.add ?? []) {
      try {
        const statement = validateMetaStatement(raw.statement);
        if (options.canCarry === false && isLegacyCarryBelief(statement)) { skipped += 1; continue; }
        const triggers = triggersOf(raw.triggers);
        const confidence = confidenceOf(raw.confidence);
        const existing = this.beliefList.find(b => b.status === 'active' && b.statement === statement);
        if (existing && triggers.every(t => existing.triggers.includes(t)) && confidence <= existing.confidence) {
          skipped += 1;
          continue;
        }
        this.add(raw, { generation: options.generation, canCarry: options.canCarry });
        added += 1;
      } catch {
        skipped += 1;
      }
    }

    // 超出活跃上限时，淘汰置信度最低、代数最旧的法则，防止提示词无限膨胀。
    const active = this.beliefList
      .filter(b => b.status === 'active')
      .sort((a, b) => b.confidence - a.confidence || b.generation - a.generation || b.updatedAt.localeCompare(a.updatedAt));
    for (const overflow of active.slice(maxActive)) {
      overflow.status = 'retired';
      overflow.updatedAt = now;
      retired += 1;
    }

    this.meta.generation = options.generation;
    return { added, rewritten, retired, skipped };
  }

  // 按当前生存情境召回最相关的跨局通用法则（带相关性得分供与局内信念统一归并）。
  // 传入 context 时严格按声明的 triggers 门控：未命中任何当前情境的专项法则（如无山猫时的 wildlife 法则）绝不误注入提示词。
  selectScored(limit: number, context?: BeliefQueryContext): Array<SelfBelief & { score: number }> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('metaBeliefs.limit 必须是非负整数');
    if (limit === 0) return [];
    const active = this.beliefList.filter(
      b => b.status === 'active' && (context?.canCarry !== false || !isLegacyCarryBelief(b.statement)),
    );
    const scored = active
      .map(belief => {
        const boost = context ? metaTriggerBoost(belief, context) : 0;
        return { belief, boost, score: belief.confidence + boost };
      })
      .filter(entry => !context || entry.boost > 0);
    return scored
      .sort((a, b) => {
        const diff = b.score - a.score;
        if (Math.abs(diff) > 1e-6) return diff;
        return b.belief.confidence - a.belief.confidence
          || b.belief.generation - a.belief.generation
          || b.belief.updatedAt.localeCompare(a.belief.updatedAt);
      })
      .slice(0, limit)
      .map(({ belief, score }) => ({ statement: belief.statement, confidence: belief.confidence, score }));
  }

  select(limit: number, context?: BeliefQueryContext): SelfBelief[] {
    return this.selectScored(limit, context).map(({ statement, confidence }) => ({ statement, confidence }));
  }

  clone(): MetaBeliefStore {
    return MetaBeliefStore.fromJSON(this.toJSON());
  }

  clear(): void {
    this.beliefList = [];
    this.meta = { generation: 0, promotedAt: null, summary: null };
  }

  // 实时热重载磁盘上最新晋升的《林间生存法典》，供运行中大脑立即在下一步生效。
  reloadFromFile(path: string): boolean {
    if (typeof path !== 'string' || !path.trim() || !existsSync(path)) return false;
    const loaded = MetaBeliefStore.load(path);
    this.beliefList = clone(loaded.beliefList);
    this.meta = clone(loaded.meta);
    return true;
  }

  replaceFrom(other: MetaBeliefStore): void {
    this.beliefList = clone(other.beliefList);
    this.meta = clone(other.meta);
  }

  toJSON() {
    return {
      version: VERSION,
      generation: this.meta.generation,
      promotedAt: this.meta.promotedAt,
      summary: clone(this.meta.summary),
      beliefs: clone(this.beliefList),
    };
  }

  save(path: string): void {
    if (typeof path !== 'string' || !path.trim()) throw new Error('保存路径不能为空');
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.toJSON(), null, 2) + '\n');
    renameSync(temporary, path);
  }

  static load(path: string): MetaBeliefStore {
    if (!existsSync(path)) return new MetaBeliefStore();
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw new Error(`无法读取通用法则文件 ${path}：${error instanceof Error ? error.message : String(error)}`);
    }
    return MetaBeliefStore.fromJSON(raw);
  }

  static fromJSON(raw: unknown): MetaBeliefStore {
    if (!isObject(raw)) throw new Error('通用法则文件必须是对象');
    if (raw.version !== VERSION) throw new Error(`通用法则文件版本必须是 ${VERSION}`);
    if (!Array.isArray(raw.beliefs)) throw new Error('通用法则文件必须包含 beliefs 数组');
    const store = new MetaBeliefStore();
    store.meta = {
      generation: Number.isSafeInteger(raw.generation) && (raw.generation as number) >= 0 ? (raw.generation as number) : 0,
      promotedAt: typeof raw.promotedAt === 'string' ? raw.promotedAt : null,
      summary: isObject(raw.summary) ? clone(raw.summary) : null,
    };
    store.beliefList = raw.beliefs.map(metaBeliefOf);
    return store;
  }
}
