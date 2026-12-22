import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Settings } from '../config/settings.ts';
import { Store } from '../storage/store.ts';
import { initialWorld } from '../world/world.ts';
import { ModelBrain } from '../agent/brain.ts';
import { ExperienceStore } from '../experience/store.ts';
import { ThinkingStore } from '../thinking/store.ts';
import { MetaBeliefStore } from '../thinking/meta-store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import { MotivationStore } from '../motivation/store.ts';

export type LifeSession = {
  dbPath: string;
  store: Store;
  brain?: ModelBrain;
  experience?: ExperienceStore;
  thinking?: ThinkingStore;
  metaMind?: MetaBeliefStore;
  calibration?: CalibrationStore;
  motivation?: MotivationStore;
  close(): void;
};

// 统一装配生命会话（SQLite 存档 + 可选四层心智库 + ModelBrain），供 CLI 与 Web 服务复用。
export function createLifeSession(
  settings: Settings,
  options: { withBrain?: boolean; initializeWorld?: boolean; loadMind?: boolean; cruiseSteps?: number } = {},
): LifeSession {
  const dbPath = resolve(settings.storage.path);
  mkdirSync(dirname(dbPath), { recursive: true });
  const store = new Store(dbPath);
  if (options.initializeWorld !== false) {
    store.initialize(initialWorld(settings.initialWorld));
  }
  const loadMind = options.loadMind !== false;
  const experience = loadMind && settings.memory.experience.enabled
    ? ExperienceStore.load(resolve(settings.memory.experience.path))
    : undefined;
  const thinking = loadMind && settings.thinking.enabled && experience
    ? ThinkingStore.load(resolve(settings.thinking.path))
    : undefined;
  const metaMind = loadMind && settings.thinking.enabled && settings.thinking.metaPath
    ? MetaBeliefStore.load(resolve(settings.thinking.metaPath))
    : undefined;
  const motivation = loadMind && settings.motivation.enabled && experience
    ? MotivationStore.load(resolve(settings.motivation.path))
    : undefined;
  const calibration = loadMind && (thinking || motivation) && settings.calibration.enabled
    ? CalibrationStore.load(resolve(settings.calibration.path))
    : undefined;
  const brain = options.withBrain
    ? new ModelBrain({
      modelConfig: settings.model,
      life: settings.life,
      character: settings.character,
      separateForageGoal: settings.forage.separateGoal,
      cruiseSteps: options.cruiseSteps ?? 0,
    })
    : undefined;
  return {
    dbPath,
    store,
    brain,
    experience,
    thinking,
    metaMind,
    calibration,
    motivation,
    close() {
      store.close();
    },
  };
}
