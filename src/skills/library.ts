import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Event, World, WorldClockSettings } from '../world/world.ts';
import { isUrgentWildlifeThreat } from '../world/predators.ts';
import { isFrontierFaunaThreat } from '../world/frontier.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';
import type {
  SylvaDecisionContext,
  SylvaSkillLibrarySlot,
  SylvaSkillMatch,
  SylvaTransitionRecord,
} from '../agent/sylva-agent.ts';
import {
  assertCoordinateIndependent,
  buildSkillEvalContext,
  evaluateSkillOutcome,
  executeSkillPolicy,
  matchSkillPreconditions,
} from './evaluator.ts';
import type {
  SerializedSkillLibrary,
  SkillCard,
  SkillExecutionOutcome,
  SkillLibraryVersionEntry,
  SkillSelection,
  SkillValidationResult,
} from './types.ts';

const round4 = (n: number) => Math.round(n * 10000) / 10000;

export type SkillLibraryMode = 'direct' | 'advisory' | 'hybrid';

export type SkillLibraryOptions = {
  skills?: SkillCard[];
  life?: LifeSettings;
  clock?: Partial<WorldClockSettings>;
  mode?: SkillLibraryMode;
  maxConsecutiveFailures?: number;
  minAttemptsForAutoRetire?: number;
  minLiveSuccessRate?: number;
  maxHistoryVersions?: number;
};

export type SkillLibraryView = {
  version: string;
  libraryVersion: number;
  mode: SkillLibraryMode;
  counts: {
    total: number;
    candidate: number;
    validated: number;
    active: number;
    retired: number;
  };
  historyDepth: number;
  totalTriggers: number;
  totalDirectExecutions: number;
  totalSuccesses: number;
  totalFailures: number;
  liveSuccessRate: number;
  autoRetiredIds: string[];
  activeSkills: Array<{
    id: string;
    version: number;
    name: string;
    category: string;
    attempts: number;
    successRate: number;
    avgCost: number;
  }>;
  recentOutcomes: SkillExecutionOutcome[];
};

// Phase 3 可执行技能库（实现 SylvaSkillLibrarySlot）：
// - 严格生命周期流转：candidate -> validated -> active -> retired；
// - 每次触发后用世界引擎真实 Event 对账成功判据，失败超阈自动退役；
// - 每次晋升自动留存版本快照，支持一键原子回滚，绝不覆盖最佳历史版本。
export class SkillLibrary implements SylvaSkillLibrarySlot {
  readonly version: string;
  private libraryVersion = 1;
  private readonly life: LifeSettings;
  private readonly clock?: Partial<WorldClockSettings>;
  private readonly mode: SkillLibraryMode;
  private readonly maxConsecutiveFailures: number;
  private readonly minAttemptsForAutoRetire: number;
  private readonly minLiveSuccessRate: number;
  private readonly maxHistoryVersions: number;

  private skills = new Map<string, SkillCard>();
  private history: SkillLibraryVersionEntry[] = [];

  private pendingExecution: {
    tick: number;
    selection: SkillSelection;
    safeFoods: Array<{ x: number; y: number }>;
    safeHavens: Array<{ x: number; y: number }>;
  } | null = null;
  private totalTriggers = 0;
  private totalDirectExecutions = 0;
  private totalSuccesses = 0;
  private totalFailures = 0;
  private readonly autoRetiredIds: string[] = [];
  private readonly recentOutcomes: SkillExecutionOutcome[] = [];

  constructor(options: SkillLibraryOptions = {}) {
    this.life = options.life ? structuredClone(options.life) : structuredClone(DEFAULT_SETTINGS.life);
    this.clock = options.clock ? structuredClone(options.clock) : undefined;
    this.mode = options.mode ?? 'hybrid';
    this.maxConsecutiveFailures = options.maxConsecutiveFailures ?? 3;
    this.minAttemptsForAutoRetire = options.minAttemptsForAutoRetire ?? 5;
    this.minLiveSuccessRate = options.minLiveSuccessRate ?? 0.50;
    this.maxHistoryVersions = options.maxHistoryVersions ?? 12;
    this.version = `skills-v1(${this.mode})`;
    for (const s of options.skills ?? []) {
      this.register(s);
    }
    this.pushHistorySnapshot('init-v1');
  }

  register(skill: SkillCard): void {
    const check = assertCoordinateIndependent(skill);
    if (!check.ok) {
      throw new Error(`拒绝注册不合规技能 ${skill.id}：${check.reason}`);
    }
    this.skills.set(skill.id, structuredClone(skill));
  }

  get(skillId: string): SkillCard | undefined {
    const s = this.skills.get(skillId);
    return s ? structuredClone(s) : undefined;
  }

  list(status?: SkillCard['status']): SkillCard[] {
    const all = [...this.skills.values()];
    const filtered = status ? all.filter(s => s.status === status) : all;
    return filtered
      .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id))
      .map(s => structuredClone(s));
  }

  activeCount(): number {
    let n = 0;
    for (const s of this.skills.values()) {
      if (s.status === 'active') n += 1;
    }
    return n;
  }

  currentVersion(): number {
    return this.libraryVersion;
  }

  historyEntries(): SkillLibraryVersionEntry[] {
    return structuredClone(this.history);
  }

  private pushHistorySnapshot(note: string): void {
    this.history.push({
      libraryVersion: this.libraryVersion,
      savedAt: new Date().toISOString(),
      note,
      skills: this.list(),
    });
    if (this.history.length > this.maxHistoryVersions) {
      this.history.shift();
    }
  }

  // 应用回放验证结果：通过门禁的候选技能标记为 validated，未通过的标记为 retired 并记录原因。
  applyValidationResults(results: readonly SkillValidationResult[], validatedTick = 0): {
    validated: string[];
    rejected: string[];
  } {
    const now = new Date().toISOString();
    const validated: string[] = [];
    const rejected: string[] = [];

    for (const r of results) {
      const skill = this.skills.get(r.skillId);
      if (!skill) continue;
      skill.stats.lastValidatedTick = validatedTick;
      skill.updatedAt = now;
      if (r.passed) {
        if (skill.status === 'candidate') skill.status = 'validated';
        delete skill.retiredReason;
        validated.push(skill.id);
      } else {
        skill.status = 'retired';
        skill.retiredReason = r.failureReasons.join('；') || '回放验证未通过';
        rejected.push(skill.id);
      }
    }
    return { validated, rejected };
  }

  // 版本化晋升：将 validated 技能晋升为 active，并留存不可变的已提交版本快照（支持任意版本回滚）。
  promoteValidated(note = '回放门禁通过后版本化晋升'): {
    previousVersion: number;
    newVersion: number;
    promotedIds: string[];
  } {
    const toPromote = [...this.skills.values()].filter(s => s.status === 'validated');
    if (!toPromote.length) {
      return { previousVersion: this.libraryVersion, newVersion: this.libraryVersion, promotedIds: [] };
    }
    const previousVersion = this.libraryVersion;
    const now = new Date().toISOString();
    const promotedIds: string[] = [];
    for (const s of toPromote) {
      s.status = 'active';
      s.updatedAt = now;
      delete s.retiredReason;
      promotedIds.push(s.id);
    }
    this.libraryVersion += 1;
    this.pushHistorySnapshot(`promote-v${this.libraryVersion}: ${note}`);
    return { previousVersion, newVersion: this.libraryVersion, promotedIds };
  }

  // 手动或自动退役指定技能（留存新版本快照，便于审计与回滚）。
  retireSkill(skillId: string, reason: string, snapshotHistory = true): boolean {
    const skill = this.skills.get(skillId);
    if (!skill || skill.status === 'retired') return false;
    skill.status = 'retired';
    skill.retiredReason = reason;
    skill.updatedAt = new Date().toISOString();
    if (!this.autoRetiredIds.includes(skillId)) this.autoRetiredIds.push(skillId);
    this.libraryVersion += 1;
    if (snapshotHistory) {
      this.pushHistorySnapshot(`retire-v${this.libraryVersion}-${skillId}: ${reason}`);
    }
    return true;
  }

  // 原子回滚到上一个（或指定的）历史提交版本，绝不覆盖最佳历史版本。
  rollback(targetVersion?: number): { rolledBack: boolean; restoredVersion: number } {
    if (this.history.length < 2 && targetVersion === undefined) {
      return { rolledBack: false, restoredVersion: this.libraryVersion };
    }
    const idx = targetVersion !== undefined
      ? this.history.findIndex(h => h.libraryVersion === targetVersion)
      : this.history.length - 2;
    if (idx < 0) {
      return { rolledBack: false, restoredVersion: this.libraryVersion };
    }
    const entry = this.history[idx]!;
    this.history = this.history.slice(0, idx + 1);
    this.skills.clear();
    for (const s of entry.skills) {
      this.skills.set(s.id, structuredClone(s));
    }
    this.libraryVersion = entry.libraryVersion;
    this.pendingExecution = null;
    return { rolledBack: true, restoredVersion: this.libraryVersion };
  }

  // 在决策前匹配最高优先级且前置条件满足的 active 技能，严格从权威 choices() 返回合法动作。
  selectSkill(context: SylvaDecisionContext): SylvaSkillMatch | null {
    const activeSkills = [...this.skills.values()]
      .filter(s => s.status === 'active')
      .sort((a, b) => b.priority - a.priority || a.id.localeCompare(b.id));
    if (!activeSkills.length) {
      this.pendingExecution = null;
      return null;
    }

    const evalCtx = buildSkillEvalContext(context, this.life, this.clock);
    for (const skill of activeSkills) {
      if (!matchSkillPreconditions(skill, evalCtx)) continue;
      const selection = executeSkillPolicy(skill, evalCtx);
      if (!selection) continue;

      const isEmergencyReflex = (() => {
        if (!skill.directEligible) return false;
        if (skill.id === 'leave_known_hazard') return true;
        if (skill.id === 'avoid_recent_predator') {
          return isUrgentWildlifeThreat(context.world, this.life)
            || isFrontierFaunaThreat(context.world, this.life).urgent
            || (context.world.startledUntilTick ?? 0) > context.world.tick;
        }
        if (skill.id === 'rest_when_exhausted') {
          return context.world.agent.energy <= 8;
        }
        return false;
      })();

      const directExecute = this.mode === 'direct'
        ? true
        : this.mode === 'advisory'
          ? false
          : isEmergencyReflex;

      this.totalTriggers += 1;
      if (directExecute) this.totalDirectExecutions += 1;
      this.pendingExecution = {
        tick: context.world.tick + 1,
        selection: { ...selection, directExecute },
        safeFoods: evalCtx.safeVisibleFoods,
        safeHavens: evalCtx.knownSafeHavens,
      };

      return {
        skillId: skill.id,
        skillVersion: skill.version,
        skillName: skill.name,
        category: skill.category,
        action: selection.action,
        choice: selection.choice,
        reason: selection.reason,
        confidence: selection.confidence,
        successRate: selection.successRate,
        directExecute,
      };
    }

    this.pendingExecution = null;
    return null;
  }

  // 行动提交后：仅当实际执行动作与触发技能一致时，对账成功判据、更新统计，并在持续失败时自动退役。
  observeTransition(worldBefore: World, event: Event, _transition?: SylvaTransitionRecord): void {
    const pending = this.pendingExecution;
    this.pendingExecution = null;
    if (!pending || pending.tick !== event.tick) return;

    const executedMatchesSkill = event.action.type === pending.selection.action.type
      && (!('dx' in pending.selection.action)
        || ('dx' in event.action
          && event.action.dx === pending.selection.action.dx
          && event.action.dy === pending.selection.action.dy));
    if (!executedMatchesSkill) return;

    const liveSkill = this.skills.get(pending.selection.skill.id);
    if (!liveSkill || liveSkill.status !== 'active') return;

    const outcome = evaluateSkillOutcome(pending.selection, worldBefore, event, {
      safeFoods: pending.safeFoods,
      safeHavens: pending.safeHavens,
    });

    const prevAttempts = liveSkill.stats.attempts;
    liveSkill.stats.attempts += 1;
    if (outcome.succeeded) {
      liveSkill.stats.successes += 1;
      liveSkill.stats.consecutiveFailures = 0;
      this.totalSuccesses += 1;
    } else {
      liveSkill.stats.failures += 1;
      liveSkill.stats.consecutiveFailures += 1;
      this.totalFailures += 1;
    }
    liveSkill.stats.avgCost = round4(
      (liveSkill.stats.avgCost * prevAttempts + outcome.cost) / liveSkill.stats.attempts,
    );
    liveSkill.stats.lastValidatedTick = event.tick;
    liveSkill.updatedAt = new Date().toISOString();

    this.recentOutcomes.push(outcome);
    if (this.recentOutcomes.length > 12) this.recentOutcomes.shift();

    // 在线漂移/失败自动退役检测（§5.4 / §10 防技能漂移）
    const liveRate = liveSkill.stats.successes / liveSkill.stats.attempts;
    if (liveSkill.stats.consecutiveFailures >= this.maxConsecutiveFailures) {
      this.retireSkill(
        liveSkill.id,
        `连续失败 ${liveSkill.stats.consecutiveFailures} 次（末次未满足：${outcome.failedCriteria.join(', ')}）`,
        true,
      );
    } else if (liveSkill.stats.attempts >= this.minAttemptsForAutoRetire && liveRate < this.minLiveSuccessRate) {
      this.retireSkill(
        liveSkill.id,
        `在线成功率过低（${liveSkill.stats.successes}/${liveSkill.stats.attempts} = ${Math.round(liveRate * 100)}% < ${Math.round(this.minLiveSuccessRate * 100)}%）`,
        true,
      );
    }
  }

  // 重开新的一生时仅清理瞬态执行缓冲，保留已学会并验证过的程序性技能资产。
  reset(): void {
    this.pendingExecution = null;
    this.recentOutcomes.length = 0;
  }

  view(): SkillLibraryView {
    const all = this.list();
    const counts = {
      total: all.length,
      candidate: all.filter(s => s.status === 'candidate').length,
      validated: all.filter(s => s.status === 'validated').length,
      active: all.filter(s => s.status === 'active').length,
      retired: all.filter(s => s.status === 'retired').length,
    };
    const evalTotal = this.totalSuccesses + this.totalFailures;
    return {
      version: this.version,
      libraryVersion: this.libraryVersion,
      mode: this.mode,
      counts,
      historyDepth: this.history.length,
      totalTriggers: this.totalTriggers,
      totalDirectExecutions: this.totalDirectExecutions,
      totalSuccesses: this.totalSuccesses,
      totalFailures: this.totalFailures,
      liveSuccessRate: evalTotal > 0 ? round4(this.totalSuccesses / evalTotal) : 0,
      autoRetiredIds: [...this.autoRetiredIds],
      activeSkills: all
        .filter(s => s.status === 'active')
        .map(s => ({
          id: s.id,
          version: s.version,
          name: s.name,
          category: s.category,
          attempts: s.stats.attempts,
          successRate: s.stats.attempts > 0 ? round4(s.stats.successes / s.stats.attempts) : 0,
          avgCost: s.stats.avgCost,
        })),
      recentOutcomes: [...this.recentOutcomes],
    };
  }

  toJSON(): SerializedSkillLibrary {
    return {
      schemaVersion: 1,
      libraryVersion: this.libraryVersion,
      updatedAt: new Date().toISOString(),
      skills: this.list(),
      history: structuredClone(this.history),
    };
  }

  save(filePath: string): void {
    const target = resolve(filePath);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, JSON.stringify(this.toJSON(), null, 2) + '\n', 'utf8');
  }

  static fromJSON(raw: SerializedSkillLibrary, options: Omit<SkillLibraryOptions, 'skills'> = {}): SkillLibrary {
    if (!raw || raw.schemaVersion !== 1 || !Array.isArray(raw.skills)) {
      throw new Error('无效的 SkillLibrary 序列化数据');
    }
    const lib = new SkillLibrary({ ...options, skills: raw.skills });
    lib.libraryVersion = raw.libraryVersion || 1;
    lib.history = structuredClone(raw.history ?? []);
    return lib;
  }

  static load(filePath: string, options: Omit<SkillLibraryOptions, 'skills'> = {}): SkillLibrary {
    const target = resolve(filePath);
    if (!existsSync(target)) return new SkillLibrary(options);
    const raw = JSON.parse(readFileSync(target, 'utf8')) as SerializedSkillLibrary;
    return SkillLibrary.fromJSON(raw, options);
  }
}
