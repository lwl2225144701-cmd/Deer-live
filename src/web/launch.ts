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
  if (scene) settings.life.visionRadius = Math.max(3, settings.life.visionRadius);

  // Compare the session without exposing local paths or model endpoints over HTTP.
  const layers = [settings.memory.experience, settings.thinking, settings.calibration, settings.motivation];
  const sessionId = createHash('sha256').update(JSON.stringify({
    scene, seed: resolvedSeed, db: resolve(cwd, settings.storage.path),
    layers: layers.map(layer => layer.enabled ? resolve(cwd, layer.path) : null),
    model: [settings.model.provider, settings.model.name, settings.model.baseUrl],
    predators: settings.life.predators, maxCarryFood: settings.life.maxCarryFood,
  })).digest('hex');
  return { scene, settings, procedural, sessionId, resolvedSeed };
}
