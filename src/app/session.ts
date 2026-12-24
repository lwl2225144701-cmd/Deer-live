import { mkdirSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import type { Settings } from '../config/settings.ts';
import { Store } from '../storage/store.ts';
import { initialWorld } from '../world/world.ts';
import { ModelBrain } from '../agent/brain.ts';
import { DefaultSylvaAgent, type SylvaAgent } from '../agent/sylva-agent.ts';
import { ExperienceStore } from '../experience/store.ts';
import { ThinkingStore } from '../thinking/store.ts';
import { MetaBeliefStore } from '../thinking/meta-store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import { MotivationStore } from '../motivation/store.ts';
import {
  assembleSylvaEvolutionStack,
  type AssembledSylvaStack,
  type SylvaEvolutionStackPaths,
} from '../adaptation/bootstrap.ts';

export type LifeSession = {
  dbPath: string;
  saveId: string;
  store: Store;
  agent: SylvaAgent;
  evolutionStack?: AssembledSylvaStack;
  brain?: ModelBrain;
  experience?: ExperienceStore;
  thinking?: ThinkingStore;
  metaMind?: MetaBeliefStore;
  calibration?: CalibrationStore;
  motivation?: MotivationStore;
  close(): void;
};

// 统一装配生命会话（SQLite 存档 + 四层心智库 + ModelBrain + 林栖 SylvaAgent 全栈演进能力），供 CLI 与 Web/3D 服务复用。
export function createLifeSession(
  settings: Settings,
  options: {
    withBrain?: boolean;
    initializeWorld?: boolean;
    loadMind?: boolean;
    cruiseSteps?: number;
    evolutionStack?: boolean | SylvaEvolutionStackPaths;
  } = {},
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
  const saveId = store.saveId();
  const envStackToggle = process.env.DEER_LIVE_SYLVA_STACK;
  const shouldLoadStack = options.evolutionStack !== undefined
    ? Boolean(options.evolutionStack)
    : envStackToggle === '0'
      ? false
      : envStackToggle === '1'
        ? true
        : Boolean(options.withBrain && loadMind);
  const evolutionStack = shouldLoadStack
    ? assembleSylvaEvolutionStack(settings, {
        withBrain: Boolean(options.withBrain),
        paths: typeof options.evolutionStack === 'object' ? options.evolutionStack : undefined,
      })
    : undefined;
  const agent = new DefaultSylvaAgent({
    id: `sylva:${saveId}`,
    settings,
    brain,
    experience,
    thinking,
    metaMind,
    calibration,
    motivation,
    worldModel: evolutionStack?.worldModel,
    planner: evolutionStack?.planner,
    skillLibrary: evolutionStack?.skillLibrary,
    selfModel: evolutionStack?.selfModel,
  });
  return {
    dbPath,
    saveId,
    store,
    agent,
    ...(evolutionStack ? { evolutionStack } : {}),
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
