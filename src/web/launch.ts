import { createHash } from 'node:crypto';
import { resolve } from 'node:path';
import { loadSettings } from '../config/settings.ts';

// Both processes must resolve the same save even if another Core owns the port.
export function webLaunch(args: string[], environment: NodeJS.ProcessEnv, cwd: string) {
  const readCliValue = (prefix: string) => args.find(arg => arg.startsWith(prefix))?.slice(prefix.length).trim();
  const rawSeed = readCliValue('--seed=') ?? environment.DEER_LIVE_WORLD_SEED;
  const resolvedSeed = rawSeed
    ? (rawSeed.toLowerCase() === 'random' ? String(1 + Math.floor(Math.random() * 999999)) : rawSeed)
    : undefined;
  const rawLayout = readCliValue('--layout=') ?? environment.DEER_LIVE_WORLD_LAYOUT;
  const rawPreset = readCliValue('--preset=') ?? environment.DEER_LIVE_WORLD_PRESET;
  const forceValley = args.includes('--valley');
  const forceFrontier = args.includes('--frontier');
  const defaultFrontier = Boolean(
    resolvedSeed
    && !forceValley
    && environment.DEER_LIVE_WORLD_FRONTIER !== '0'
    && !environment.DEER_LIVE_WORLD_WIDTH
    && !environment.DEER_LIVE_WORLD_HEIGHT
    && (!rawLayout || rawLayout === 'valley-anchored'),
  );
  const frontierFlag = forceValley ? '0' : (forceFrontier || defaultFrontier ? '1' : environment.DEER_LIVE_WORLD_FRONTIER);

  const scene: 'expedition' | 'riverside' | undefined = resolvedSeed ? 'expedition'
    : args.includes('--expedition') ? 'expedition'
      : args.includes('--riverside') ? 'riverside' : undefined;
  const dataPath = resolvedSeed
    ? `data/procedural-seed-${resolvedSeed}`
    : (scene === 'expedition' ? 'data/forest-expedition' : 'data/riverside');
  const env = (scene || resolvedSeed) ? {
    ...environment,
    ...(resolvedSeed
      ? {
        DEER_LIVE_WORLD_SEED: resolvedSeed,
        ...(frontierFlag ? { DEER_LIVE_WORLD_FRONTIER: frontierFlag } : {}),
        ...(rawLayout ? { DEER_LIVE_WORLD_LAYOUT: rawLayout } : {}),
        ...(rawPreset ? { DEER_LIVE_WORLD_PRESET: rawPreset } : {}),
      }
      : {
        DEER_LIVE_WORLD_FILE: scene === 'expedition' ? 'config/world-forest-expedition.json' : 'config/world-riverside.json',
      }),
    DEER_LIVE_DB: environment.DEER_LIVE_DB ?? `${dataPath}/deer.sqlite`,
    DEER_LIVE_EXPERIENCE_PATH: environment.DEER_LIVE_EXPERIENCE_PATH ?? `${dataPath}/experience.json`,
    DEER_LIVE_THINKING_PATH: environment.DEER_LIVE_THINKING_PATH ?? `${dataPath}/thinking.json`,
    DEER_LIVE_CALIBRATION_PATH: environment.DEER_LIVE_CALIBRATION_PATH ?? `${dataPath}/calibration.json`,
    DEER_LIVE_MOTIVATION_PATH: environment.DEER_LIVE_MOTIVATION_PATH ?? `${dataPath}/motivation.json`,
    DEER_LIVE_STRICT: '1',
  } : environment;
  const { settings, procedural } = loadSettings(env, cwd);
  if (scene) {
    settings.life.visionRadius = Math.max(3, settings.life.visionRadius);
    // 正式 3D 森林默认走完整自由决策（generalDecision），不启用旧版小模型分步导航接管轨迹；
    // 如需兼容极小本地模型仍可显式传 DEER_LIVE_FORAGE_SEPARATE=1 开启。
    if (environment.DEER_LIVE_FORAGE_SEPARATE === undefined) {
      settings.forage.separateGoal = false;
    }
  }

  // Compare the session without exposing local paths or model endpoints over HTTP.
  const layers = [settings.memory.experience, settings.thinking, settings.calibration, settings.motivation];
  const sessionId = createHash('sha256').update(JSON.stringify({
    scene, seed: resolvedSeed, frontier: frontierFlag ?? null, db: resolve(cwd, settings.storage.path),
    layers: layers.map(layer => layer.enabled ? resolve(cwd, layer.path) : null),
    model: [settings.model.provider, settings.model.name, settings.model.baseUrl],
    predators: settings.life.predators, maxCarryFood: settings.life.maxCarryFood,
  })).digest('hex');
  return { scene, settings, procedural, sessionId, resolvedSeed };
}
