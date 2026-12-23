import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { BeliefClaim, BeliefInput, BeliefQueryContext, ReviewVerdict, SelfBelief, ThinkingBelief, ThinkingScope, ThinkingStatus } from './types.ts';

const VERSION = 1;
const MAX_BASIS = 50;
const LEGACY_CARRY_PATTERN = /随身食物|存粮|背包|携带食物|最多携带|装入|入袋/;
const WILDLIFE_BELIEF_PATTERN = /山猫|扑咬|扑击|异响|兽爪|捕食|追击|避险|伏身|蓄势/;
const HEALTH_BELIEF_PATTERN = /健康|体力|受伤|危急|小屋|庇护|倒下/;
const ENERGY_BELIEF_PATTERN = /精力|疲惫|透支|休息/;
const ROUTINE_BELIEF_PATTERN = /昼|夜|晚|黄昏|傍晚|清晨|午后|日斜|斜阳|树影|日落|日出|天黑|入夜|拂晓|作息|过夜|反刍|归巢|返巢|入冬|寒冬|冬季|冬芽|苔藓|春芽|秋实|坚果|安全区|栖息|草窝|庇护|暖灯|避风|温度|严寒|寒冷|受冻|暖和|高频区|猎场|山猫常/;
const SAFE_TERRITORY_PATTERN = /安全区|栖息|小屋|草窝|庇护|暖灯|避风|安眠/;
const HOTSPOT_PATTERN = /高频区|猎场|洞口|山猫常|远离/;
const SEASON_KEYWORD: Record<NonNullable<BeliefQueryContext['season']>, RegExp> = {
  spring: /春/,
  summer: /夏/,
  autumn: /秋/,
  winter: /冬/,
};

export function isLegacyCarryBelief(statement: string): boolean {
  return LEGACY_CARRY_PATTERN.test(statement);
}

export function inferBeliefScope(statement: string): ThinkingScope {
  return ROUTINE_BELIEF_PATTERN.test(statement) ? 'routine' : 'episodic';
}

function contextRelevance(belief: ThinkingBelief, ctx: BeliefQueryContext): number {
  const s = belief.statement;
  let boost = 0;
  if (ctx.wildlifeActive && WILDLIFE_BELIEF_PATTERN.test(s)) boost += 0.45;
  if (ctx.nearPredatorHotspot && HOTSPOT_PATTERN.test(s)) boost += 0.28;
  if (ctx.inVerifiedSafe && SAFE_TERRITORY_PATTERN.test(s)) boost += 0.20;
  if (ctx.currentPlace && (belief.claim?.place === ctx.currentPlace || s.includes(ctx.currentPlace))) {
    boost += 0.30;
  } else if (ctx.nearbyPlaces?.size) {
    const claimHit = Boolean(belief.claim?.place && ctx.nearbyPlaces.has(belief.claim.place));
    let textHit = false;
    if (!claimHit) {
      for (const place of ctx.nearbyPlaces) {
        if (place && s.includes(place)) { textHit = true; break; }
      }
    }
    if (claimHit || textHit) boost += 0.20;
  }
  if (ctx.lowHealth && HEALTH_BELIEF_PATTERN.test(s)) boost += 0.22;
  if (ctx.lowEnergy && ENERGY_BELIEF_PATTERN.test(s)) boost += 0.14;
  let envBoost = 0;
  if (ctx.daylight === 'night' && /夜|晚|过夜|反刍/.test(s)) envBoost += 0.12;
  else if ((ctx.daylight === 'dusk' || ctx.approachingNight) && /黄昏|傍晚|午后|日斜|天黑|入夜|归巢|返巢|夜/.test(s)) envBoost += 0.12;
  if (ctx.weather === 'rain' && /雨/.test(s)) envBoost += 0.08;
  else if (ctx.weather === 'snow' && /雪|寒/.test(s)) envBoost += 0.10;
  if (ctx.freezingCold && /冷|寒|冻|温度|暖|避风|暖灯|小屋/.test(s)) envBoost += 0.12;
  if (ctx.season && SEASON_KEYWORD[ctx.season].test(s)) envBoost += ctx.season === 'winter' ? 0.14 : 0.08;
  return boost + Math.min(0.24, envBoost);
}

const clone = <T>(value: T): T => structuredClone(value);
const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
// 轻量规范化：仅合并空白、全半角标点及“约”字差异（如“恢复15点精力”与“恢复约15点精力”），避免反思库出现近义克隆。
const normalizeBeliefKey = (text: string): string => text
  .replace(/[\s，。、；：！？,.;:!?“”"'（）()]/g, '')
  .replace(/约(?=\d)/g, '');

function statementOf(value: unknown): string {
  if (typeof value !== 'string' || !value.trim() || value.length > 200) throw new Error('判断文本必须是不超过 200 字符的非空字符串');
  return value.trim();
}

function confidenceOf(value: unknown): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) throw new Error('判断置信度必须是 0–1 的数');
  return value;
}

function basisOf(value: unknown): string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_BASIS) throw new Error(`判断必须基于 1–${MAX_BASIS} 条经验事实`);
  return value.map((id, index) => {
    if (typeof id !== 'string' || !id.trim() || id.length > 100) throw new Error(`basisFactIds[${index}] 必须是不超过 100 字符的非空字符串`);
    return id;
  });
}

function claimOf(value: unknown): BeliefClaim | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value) || (value.kind !== 'avoid' && value.kind !== 'prefer')) throw new Error('判断 claim 必须是 { kind: avoid|prefer, place }');
  if (typeof value.place !== 'string' || !value.place.trim() || value.place.length > 80) throw new Error('判断 claim.place 必须是不超过 80 字符的非空字符串');
  return { kind: value.kind, place: value.place };
}

function beliefOf(value: unknown): ThinkingBelief {
  if (!isObject(value)) throw new Error('自我判断必须是对象');
  if (value.source !== 'model') throw new Error('自我判断的 source 必须是 model，事实不得写入思考系统');
  const status: ThinkingStatus = value.status === 'retired' ? 'retired' : 'active';
  if (value.status !== status) throw new Error('判断 status 只能是 active 或 retired');
  for (const field of ['createdAt', 'updatedAt'] as const) {
    if (typeof value[field] !== 'string' || Number.isNaN(Date.parse(value[field] as string))) throw new Error(`判断 ${field} 必须是有效时间字符串`);
  }
  if (!Number.isSafeInteger(value.reviewCount) || (value.reviewCount as number) < 0) throw new Error('判断 reviewCount 必须是非负整数');
  const stmt = statementOf(value.statement);
  const scope: ThinkingScope = value.scope === 'routine' || value.scope === 'episodic'
    ? value.scope
    : inferBeliefScope(stmt);
  return {
    id: String(value.id),
    statement: stmt,
    basisFactIds: basisOf(value.basisFactIds),
    confidence: confidenceOf(value.confidence),
    status,
    scope,
    source: 'model',
    createdAt: String(value.createdAt),
    updatedAt: String(value.updatedAt),
    reviewCount: value.reviewCount as number,
    ...(claimOf(value.claim) ? { claim: claimOf(value.claim) } : {}),
  };
}

// 思考系统存储：自我判断的写入、去重、复核与持久化。
// 不记录事实，不调用模型；判断内容完全来自模型，系统只负责结构与约束。
export class ThinkingStore {
  private beliefList: ThinkingBelief[] = [];
  private knownFactIds: Set<string> = new Set();

  // 事实 ID 由经验系统同步进来；判断只能引用已知事实。
  syncFactIds(ids: string[]): void {
    this.knownFactIds = new Set(ids);
  }

  private assertBasisKnown(basisFactIds: string[]): void {
    for (const id of basisFactIds) {
      if (!this.knownFactIds.has(id)) throw new Error(`判断引用了未知的经验事实：${id}`);
    }
  }

  add(input: BeliefInput): ThinkingBelief {
    const statement = statementOf(input.statement);
    const basisFactIds = basisOf(input.basisFactIds);
    this.assertBasisKnown(basisFactIds);
    const confidence = confidenceOf(input.confidence);
    const now = new Date().toISOString();
    // 完全相同或仅相差标点/“约”字的活跃判断：视为同一条判断的再次确认，更新证据与置信度，不产生重复。
    const normalized = normalizeBeliefKey(statement);
    const existing = this.beliefList.find(b => b.status === 'active' && (b.statement === statement || normalizeBeliefKey(b.statement) === normalized));
    if (existing) {
      existing.basisFactIds = [...new Set([...existing.basisFactIds, ...basisFactIds])].slice(0, MAX_BASIS);
      existing.confidence = confidence;
      existing.updatedAt = now;
      if (!existing.claim && input.claim) existing.claim = claimOf(input.claim);
      return clone(existing);
    }
    const scope: ThinkingScope = input.scope === 'routine' || input.scope === 'episodic'
      ? input.scope
      : inferBeliefScope(statement);
    const belief: ThinkingBelief = {
      id: randomUUID(), statement, basisFactIds, confidence, status: 'active', scope,
      source: 'model', createdAt: now, updatedAt: now, reviewCount: 0,
      ...(claimOf(input.claim) ? { claim: claimOf(input.claim) } : {}),
    };
    this.beliefList.push(belief);
    return clone(belief);
  }

  review(verdicts: ReviewVerdict[]): { kept: number; dropped: number; unknownIds: string[] } {
    if (!Array.isArray(verdicts)) throw new Error('复核结果必须是数组');
    let kept = 0;
    let dropped = 0;
    const unknownIds: string[] = [];
    const now = new Date().toISOString();
    for (const verdict of verdicts) {
      if (!isObject(verdict) || (verdict.verdict !== 'keep' && verdict.verdict !== 'drop')) throw new Error('复核结果必须是 { id, verdict: keep|drop }');
      const belief = this.beliefList.find(b => b.id === verdict.id);
      if (!belief) { unknownIds.push(String(verdict.id)); continue; }
      if (verdict.verdict === 'keep') {
        belief.reviewCount += 1;
        belief.updatedAt = now;
        kept += 1;
      } else {
        belief.status = 'retired';
        belief.updatedAt = now;
        dropped += 1;
      }
    }
    return { kept, dropped, unknownIds };
  }

  beliefs(status?: ThinkingStatus): ThinkingBelief[] {
    const list = status ? this.beliefList.filter(b => b.status === status) : this.beliefList;
    return clone(list);
  }

  // 进入提示词的自我信念（附相关度得分，供运行时与跨局通用法则库统一归并排序）。
  selfBeliefsScored(limit: number, context?: BeliefQueryContext): Array<SelfBelief & { score: number }> {
    if (!Number.isSafeInteger(limit) || limit < 0) throw new Error('selfBeliefs.limit 必须是非负整数');
    const active = this.beliefList.filter(b => b.status === 'active' && (context?.canCarry !== false || !isLegacyCarryBelief(b.statement)));
    if (!context) {
      return active
        .sort((a, b) => b.confidence - a.confidence || b.updatedAt.localeCompare(a.updatedAt))
        .slice(0, limit)
        .map(b => ({ statement: b.statement, confidence: b.confidence, score: b.confidence }));
    }
    return active
      .map(belief => ({ belief, score: belief.confidence + contextRelevance(belief, context) }))
      .sort((a, b) => {
        const diff = b.score - a.score;
        if (Math.abs(diff) > 1e-6) return diff;
        return b.belief.confidence - a.belief.confidence || b.belief.updatedAt.localeCompare(a.belief.updatedAt);
      })
      .slice(0, limit)
      .map(({ belief, score }) => ({ statement: belief.statement, confidence: belief.confidence, score }));
  }

  // 进入提示词的自我信念：只取 active；提供情境时过滤过时携带规则并按“置信度 + 情境相关度”排序，未提供情境时保持纯置信度排序。
  selfBeliefs(limit: number, context?: BeliefQueryContext): SelfBelief[] {
    return this.selfBeliefsScored(limit, context).map(({ statement, confidence }) => ({ statement, confidence }));
  }

  clear(): void {
    this.beliefList = [];
    this.knownFactIds = new Set();
  }

  toJSON() {
    return { version: VERSION, beliefs: clone(this.beliefList) };
  }

  save(path: string): void {
    if (typeof path !== 'string' || !path.trim()) throw new Error('保存路径不能为空');
    mkdirSync(dirname(path), { recursive: true });
    const temporary = `${path}.tmp`;
    writeFileSync(temporary, JSON.stringify(this.toJSON(), null, 2) + '\n');
    renameSync(temporary, path);
  }

  static load(path: string): ThinkingStore {
    if (!existsSync(path)) return new ThinkingStore();
    let raw: unknown;
    try { raw = JSON.parse(readFileSync(path, 'utf8')); } catch (error) {
      throw new Error(`无法读取思考文件 ${path}：${error instanceof Error ? error.message : String(error)}`);
    }
    return ThinkingStore.fromJSON(raw);
  }

  static fromJSON(raw: unknown): ThinkingStore {
    if (!isObject(raw)) throw new Error('思考文件必须是对象');
    if (raw.version !== VERSION) throw new Error(`思考文件版本必须是 ${VERSION}`);
    if (!Array.isArray(raw.beliefs)) throw new Error('思考文件必须包含 beliefs 数组');
    const store = new ThinkingStore();
    store.beliefList = raw.beliefs.map(beliefOf);
    return store;
  }
}
