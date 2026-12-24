import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Settings } from '../config/settings.ts';
import type { SylvaPlannerSlot, SylvaSelfModelSlot, SylvaSkillLibrarySlot, SylvaWorldModelSlot } from '../agent/sylva-agent.ts';
import { EnsembleTreeWorldModel, type SerializedEnsembleTreeModel } from '../world-model/tree-model.ts';
import { ShadowWorldModelAdapter } from '../world-model/shadow-adapter.ts';
import { ModelBasedPlanner } from '../world-model/planner.ts';
import { SkillLibrary, type SkillLibraryMode } from '../skills/library.ts';
import { PredictiveSelfModel } from '../self-model/model.ts';
import { loadCrossLifeBundle, materializeInheritedStack } from './inheritance.ts';

export type SylvaEvolutionStackPaths = {
  bundlePath?: string;
  worldModelPath?: string;
  skillLibraryPath?: string;
  selfModelPath?: string;
};

export type AssembledSylvaStack = {
  source: 'inheritance-bundle' | 'individual-artifacts' | 'none';
  generation: number;
  worldModel?: SylvaWorldModelSlot;
  planner?: SylvaPlannerSlot;
  skillLibrary?: SylvaSkillLibrarySlot;
  selfModel?: SylvaSelfModelSlot;
};

export const DEFAULT_EVOLUTION_PATHS: Required<SylvaEvolutionStackPaths> = {
  bundlePath: 'data/adaptation/inheritance-bundle.json',
  worldModelPath: 'data/world-model/ensemble-tree-v1.json',
  skillLibraryPath: 'data/skills/skill-library-v1.json',
  selfModelPath: 'data/self-model/self-model-v1.json',
};

// 优雅装配林栖 SylvaAgent 全栈能力：
// 1) 优先加载通过防污染审计的跨生命白名单传承包（data/adaptation/inheritance-bundle.json）；
// 2) 若尚未生成传承包，平滑回退加载已验证的 Phase 1–4 持久化资产；
// 3) 若磁盘上无资产，安静降级为空插槽，绝不阻断启动或破坏干净环境测试。
export function assembleSylvaEvolutionStack(
  settings: Settings,
  options: {
    withBrain?: boolean;
    paths?: SylvaEvolutionStackPaths;
    skillMode?: SkillLibraryMode;
    plannerHorizon?: 1 | 2;
  } = {},
): AssembledSylvaStack {
  const paths = { ...DEFAULT_EVOLUTION_PATHS, ...(options.paths ?? {}) };
  const withBrain = Boolean(options.withBrain);

  // 优先加载版本化跨生命白名单传承包
  const bundleAbs = resolve(paths.bundlePath);
  if (existsSync(bundleAbs)) {
    const bundle = loadCrossLifeBundle(bundleAbs);
    if (bundle) {
      const stack = materializeInheritedStack(bundle, settings, {
        withBrain,
        skillMode: options.skillMode,
        plannerHorizon: options.plannerHorizon,
      });
      return {
        source: 'inheritance-bundle',
        generation: stack.generation,
        worldModel: stack.worldModel,
        planner: stack.planner,
        skillLibrary: stack.skillLibrary,
        selfModel: stack.selfModel,
      };
    }
  }

  // 平滑回退：按需加载独立持久化资产（Shadow World Model + Planner + Skill Library + Self Model）
  const wmPath = resolve(paths.worldModelPath);
  const skPath = resolve(paths.skillLibraryPath);
  const smPath = resolve(paths.selfModelPath);

  let rawWm: EnsembleTreeWorldModel | undefined;
  let worldModel: ShadowWorldModelAdapter | undefined;
  if (existsSync(wmPath)) {
    rawWm = EnsembleTreeWorldModel.fromJSON(
      JSON.parse(readFileSync(wmPath, 'utf8')) as SerializedEnsembleTreeModel,
    );
    worldModel = new ShadowWorldModelAdapter(rawWm);
  }

  const selfModel = existsSync(smPath)
    ? PredictiveSelfModel.load(smPath, { life: settings.life, clock: settings.clock })
    : undefined;

  const skillLibrary = existsSync(skPath)
    ? SkillLibrary.load(skPath, {
        life: settings.life,
        clock: settings.clock,
        mode: options.skillMode ?? (withBrain ? 'hybrid' : 'direct'),
      })
    : undefined;

  const planner = rawWm
    ? new ModelBasedPlanner({
        model: rawWm,
        shadowAdapter: worldModel,
        selfModel,
        life: settings.life,
        clock: settings.clock,
        mode: withBrain ? 'advisory' : 'direct',
        horizon: options.plannerHorizon ?? 2,
      })
    : undefined;

  if (!worldModel && !planner && !skillLibrary && !selfModel) {
    return { source: 'none', generation: 0 };
  }

  return {
    source: 'individual-artifacts',
    generation: 1,
    worldModel,
    planner,
    skillLibrary,
    selfModel,
  };
}
