import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Settings } from '../config/settings.ts';
import type { MetaBelief } from '../thinking/types.ts';
import { assertCoordinateIndependent } from '../skills/evaluator.ts';
import { SkillLibrary, type SkillLibraryMode } from '../skills/library.ts';
import type { SkillCard } from '../skills/types.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../world-model/tree-model.ts';
import { ShadowWorldModelAdapter } from '../world-model/shadow-adapter.ts';
import { ModelBasedPlanner } from '../world-model/planner.ts';
import { PredictiveSelfModel } from '../self-model/model.ts';
import type { SerializedSelfModel } from '../self-model/types.ts';
import {
  CROSS_LIFE_EXCLUDED_CATEGORIES,
  type CrossLifeInheritanceBundle,
  type InheritanceAuditReport,
} from './types.ts';

const FORBIDDEN_POLLUTION_KEYS = new Set([
  'facts',
  'memories',
  'visits',
  'knownHazards',
  'events',
  'goals',
  'visitorEncounters',
  'recentSurprises',
  'rollingBrier',
  'rollingBodyMae',
  'experienceFacts',
]);

const COORD_LITERAL_RE = /\(\s*-?\d+\s*,\s*-?\d+\s*\)/;

function sanitizeSkillForInheritance(skill: SkillCard): SkillCard {
  const cloned = structuredClone(skill);
  // 跨生命仅保留已验证能力与累计熟练度统计，清零局内连续失败临时计数
  cloned.stats.consecutiveFailures = 0;
  return cloned;
}

function sanitizeMetaBeliefForInheritance(belief: MetaBelief): MetaBelief {
  const cloned = structuredClone(belief);
  // 剔除特定局内的案卷来源字符串，保留跨图语义规律本身
  delete cloned.sourceCases;
  return cloned;
}

// 导出跨生命白名单传承包：严格仅迁移语义法典、零坐标活跃技能、世界模型与泛化自我能力表，
// 绝不携带任何旧存档的原始经历、具体坐标、旧险地坐标表或局内目标。
export function exportCrossLifeBundle(params: {
  generation: number;
  note?: string;
  sourceSaveIds?: readonly string[];
  skills?: readonly SkillCard[];
  metaBeliefs?: readonly MetaBelief[];
  worldModel?: EnsembleTreeWorldModel | SerializedEnsembleTreeModel | null;
  selfModel?: PredictiveSelfModel | SerializedSelfModel | null;
}): CrossLifeInheritanceBundle {
  const cleanSkills = (params.skills ?? [])
    .filter(s => s.status === 'active' && assertCoordinateIndependent(s).ok)
    .map(sanitizeSkillForInheritance);

  const cleanMetaBeliefs = (params.metaBeliefs ?? [])
    .filter(b => b.status === 'active' && !COORD_LITERAL_RE.test(b.statement))
    .map(sanitizeMetaBeliefForInheritance);

  const serializedWm: SerializedEnsembleTreeModel | null = !params.worldModel
    ? null
    : params.worldModel instanceof EnsembleTreeWorldModel
      ? params.worldModel.toJSON()
      : structuredClone(params.worldModel);

  const serializedSm: SerializedSelfModel | null = !params.selfModel
    ? null
    : params.selfModel instanceof PredictiveSelfModel
      ? params.selfModel.toJSON()
      : structuredClone(params.selfModel);

  return {
    schemaVersion: 1,
    generation: params.generation,
    exportedAt: new Date().toISOString(),
    note: params.note ?? `林栖跨生命白名单传承包（第 ${params.generation} 代）`,
    sourceSaveIds: [...new Set(params.sourceSaveIds ?? [])],
    whitelist: {
      skills: cleanSkills,
      metaBeliefs: cleanMetaBeliefs,
      worldModel: serializedWm,
      selfModel: serializedSm,
    },
    excludedCategories: [...CROSS_LIFE_EXCLUDED_CATEGORIES],
  };
}

// 静态防污染审计（§5.6 / §9 / §10）：严格检查传承包绝不含硬编码坐标、非活跃技能或污染性原始记忆字段。
export function auditCrossLifeCleanliness(bundle: CrossLifeInheritanceBundle): InheritanceAuditReport {
  const violations: string[] = [];
  if (!bundle || bundle.schemaVersion !== 1 || !bundle.whitelist) {
    return {
      clean: false,
      violations: ['传承包结构无效或缺少 whitelist 字段'],
      transferred: { activeSkills: 0, metaBeliefs: 0, hasWorldModel: false, hasSelfModel: false },
    };
  }

  for (const key of Object.keys(bundle as unknown as Record<string, unknown>)) {
    if (FORBIDDEN_POLLUTION_KEYS.has(key)) {
      violations.push(`顶层包含禁止跨生命迁移的原始记忆字段：${key}`);
    }
  }
  for (const key of Object.keys(bundle.whitelist as unknown as Record<string, unknown>)) {
    if (FORBIDDEN_POLLUTION_KEYS.has(key)) {
      violations.push(`白名单包含禁止跨生命迁移的原始记忆字段：${key}`);
    }
  }

  for (const skill of bundle.whitelist.skills) {
    if (skill.status !== 'active') {
      violations.push(`非活跃技能 ${skill.id}(${skill.status}) 不得进入跨生命传承`);
    }
    const coordCheck = assertCoordinateIndependent(skill);
    if (!coordCheck.ok) {
      violations.push(`技能 ${skill.id} 违反坐标无关约束：${coordCheck.reason}`);
    }
  }

  for (const belief of bundle.whitelist.metaBeliefs) {
    if (belief.status !== 'active') {
      violations.push(`非活跃语义法则 ${belief.id} 不得进入跨生命传承`);
    }
    if (COORD_LITERAL_RE.test(belief.statement)) {
      violations.push(`语义法则 ${belief.id} 包含具体地图坐标，疑似局内记忆污染`);
    }
  }

  if (bundle.whitelist.selfModel) {
    for (const key of Object.keys(bundle.whitelist.selfModel as unknown as Record<string, unknown>)) {
      if (FORBIDDEN_POLLUTION_KEYS.has(key)) {
        violations.push(`自我模型包含局内瞬态字段：${key}`);
      }
    }
  }

  return {
    clean: violations.length === 0,
    violations,
    transferred: {
      activeSkills: bundle.whitelist.skills.length,
      metaBeliefs: bundle.whitelist.metaBeliefs.length,
      hasWorldModel: Boolean(bundle.whitelist.worldModel),
      hasSelfModel: Boolean(bundle.whitelist.selfModel),
    },
  };
}

export function saveCrossLifeBundle(bundle: CrossLifeInheritanceBundle, filePath: string): void {
  const audit = auditCrossLifeCleanliness(bundle);
  if (!audit.clean) {
    throw new Error(`拒绝保存未通过防污染审计的跨生命传承包：${audit.violations.join('；')}`);
  }
  const target = resolve(filePath);
  mkdirSync(dirname(target), { recursive: true });
  writeFileSync(target, JSON.stringify(bundle, null, 2) + '\n', 'utf8');
}

export function loadCrossLifeBundle(filePath: string): CrossLifeInheritanceBundle | null {
  const target = resolve(filePath);
  if (!existsSync(target)) return null;
  const raw = JSON.parse(readFileSync(target, 'utf8')) as CrossLifeInheritanceBundle;
  const audit = auditCrossLifeCleanliness(raw);
  if (!audit.clean) {
    throw new Error(`跨生命传承包防污染审计失败：${audit.violations.join('；')}`);
  }
  return raw;
}

export type MaterializedInheritedStack = {
  generation: number;
  rawWorldModel?: EnsembleTreeWorldModel;
  worldModel?: ShadowWorldModelAdapter;
  selfModel?: PredictiveSelfModel;
  skillLibrary?: SkillLibrary;
  planner?: ModelBasedPlanner;
  metaBeliefs: MetaBelief[];
};

// 为全新一生实例化干净、隔离的认知能力栈（仅承袭白名单语义与能力，不继承任何旧局坐标/伤疤/经历）。
export function materializeInheritedStack(
  bundle: CrossLifeInheritanceBundle,
  settings: Settings,
  options: {
    withBrain?: boolean;
    skillMode?: SkillLibraryMode;
    plannerHorizon?: 1 | 2;
  } = {},
): MaterializedInheritedStack {
  const audit = auditCrossLifeCleanliness(bundle);
  if (!audit.clean) {
    throw new Error(`拒绝载入未通过防污染审计的传承包：${audit.violations.join('；')}`);
  }

  const withBrain = Boolean(options.withBrain);
  const rawWorldModel = bundle.whitelist.worldModel
    ? EnsembleTreeWorldModel.fromJSON(bundle.whitelist.worldModel)
    : undefined;
  const worldModel = rawWorldModel ? new ShadowWorldModelAdapter(rawWorldModel) : undefined;
  const selfModel = bundle.whitelist.selfModel
    ? PredictiveSelfModel.fromJSON(bundle.whitelist.selfModel, { life: settings.life, clock: settings.clock })
    : undefined;
  const skillLibrary = bundle.whitelist.skills.length
    ? new SkillLibrary({
        skills: structuredClone(bundle.whitelist.skills),
        life: settings.life,
        clock: settings.clock,
        mode: options.skillMode ?? (withBrain ? 'hybrid' : 'direct'),
      })
    : undefined;
  const planner = rawWorldModel
    ? new ModelBasedPlanner({
        model: rawWorldModel,
        shadowAdapter: worldModel,
        selfModel,
        life: settings.life,
        clock: settings.clock,
        mode: withBrain ? 'advisory' : 'direct',
        horizon: options.plannerHorizon ?? 2,
      })
    : undefined;

  return {
    generation: bundle.generation,
    rawWorldModel,
    worldModel,
    selfModel,
    skillLibrary,
    planner,
    metaBeliefs: structuredClone(bundle.whitelist.metaBeliefs),
  };
}
