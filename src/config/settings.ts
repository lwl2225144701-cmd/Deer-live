import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import {
  generateProceduralForest,
  parseProceduralLayout,
  parseProceduralPreset,
  type ProceduralForestResult,
} from '../world/procedural-forest.ts';
import {
  expandToFrontierWorld,
  type FrontierHazardKind,
  type FrontierState,
  type SquirrelState,
} from '../world/frontier.ts';
import { isValidFoodKind, isValidSanctuary, type FoodKind, type PlaceSanctuary } from '../world/ecology.ts';
import { DEFAULT_WORLD_CLOCK_SETTINGS, type WorldClockSettings } from '../world/clock.ts';

export type AgentSettings = { name: string; x: number; y: number; hunger: number; energy: number; curiosity: number; food: number; health?: number };
export type PlaceSettings = {
  x: number;
  y: number;
  name: string;
  food: number;
  capacity: number;
  foodRegrowEveryTicks?: number;
  hazard?: { hunger?: number; energy?: number; health?: number };
  hazardKind?: FrontierHazardKind;
  foodCycle?: { period: number; open: number; phase?: number };
  sanctuary?: PlaceSanctuary;
  foodKind?: FoodKind;
};
export type InitialWorldSettings = {
  width: number;
  height: number;
  agent: AgentSettings;
  places: PlaceSettings[];
  frontier?: FrontierState;
  squirrels?: SquirrelState[];
};
export type WorldSettings = { width: number; height: number; foodRegrowEveryTicks: number; places: PlaceSettings[] };
export type CharacterSettings = {
  name: string; species: string; lifeStage: string; description: string; motivation: string;
  initial: Omit<AgentSettings, 'name'>;
};
export type LifeSettings = {
  predators?: 0 | 1;
  hungryAt: number; tiredAt: number; curiousAt: number;
  hungerPerTick: number; curiosityPerTick: number;
  moveEnergyCost: number; exploreEnergyCost: number; restEnergyGain: number;
  eatHungerRelief: number; exploreCuriosityRelief: number;
  foodRegrowEveryTicks: number; visionRadius: number; maxCarryFood: number;
};
export type ModelProvider = 'ollama' | 'openai-compatible';
export type ReasoningEffort = '' | 'low' | 'medium' | 'high';
export type ModelSettings = {
  provider: ModelProvider; name: string; timeoutMs: number; numPredict: number; numCtx: number;
  temperature: number; topP: number; seed: number; baseUrl: string; apiKey: string; reasoningEffort: ReasoningEffort;
};
export type ExperienceSettings = {
  enabled: boolean; path: string; maxPatterns: number; maxPerAction: number; minObservations: number;
};
export type ThinkingSettings = {
  enabled: boolean; path: string; metaPath: string; everyTicks: number; maxActive: number; maxBeliefsInPrompt: number;
};
export type CalibrationSettings = {
  enabled: boolean; path: string;
};
export type MotivationSettings = {
  enabled: boolean; path: string; everyTicks: number; maxActive: number; maxInPrompt: number;
};
// 觅食决策：把"选食物点"和"选下一步"拆成两次模型调用。
// 拆开时模型只能从菜单里挑目的地，降低"看到食物却走不到"的失败；合并时一次输出目标与动作。
export type ForageSettings = {
  enabled: boolean; separateGoal: boolean; maxTargets: number;
  // 对照实验用：0 表示不屏蔽；大于 0 时，tick 不晚于该值的危害或访客观察不进入觅食与导航。
  maskHazardTicksThrough: number;
  maskVisitorTicksThrough: number;
};
export type RuntimeSettings = {
  worldFile: string; characterFile: string;
  life: Omit<LifeSettings, 'foodRegrowEveryTicks'>;
  clock: WorldClockSettings;
  memory: { maxRecall: number; maxExperiences: number; experience: ExperienceSettings };
  thinking: ThinkingSettings;
  calibration: CalibrationSettings;
  motivation: MotivationSettings;
  forage: ForageSettings;
  model: ModelSettings;
  run: { liveSteps: number; intervalMs: number; strict: boolean }; storage: { path: string };
};
export type Settings = Omit<RuntimeSettings, 'worldFile' | 'characterFile' | 'life'> & {
  world: WorldSettings; character: CharacterSettings; initialWorld: InitialWorldSettings; life: LifeSettings;
};
export const DEFAULT_WORLD: WorldSettings = {
  width: 5, height: 5, foodRegrowEveryTicks: 60,
  places: [
    { x: 2, y: 2, name: '小屋', food: 0, capacity: 0 },
    { x: 0, y: 2, name: '浆果丛', food: 3, capacity: 3 },
    { x: 4, y: 0, name: '苹果树', food: 2, capacity: 2 },
    { x: 1, y: 4, name: '池塘', food: 0, capacity: 0 },
  ],
};
export const DEFAULT_CHARACTER: CharacterSettings = {
  name: '小鹿', species: 'deer', lifeStage: 'newborn',
  description: '一只刚出生的小鹿，有基本生存本能，对这个世界尚不熟悉。',
  motivation: '首先养活自己，在探索、进食和休息的经历中学习如何应对世界的规则。',
  initial: { x: 2, y: 2, hunger: 20, energy: 80, curiosity: 40, food: 0 },
};
export const DEFAULT_RUNTIME: RuntimeSettings = {
  worldFile: '', characterFile: '',
  life: { predators: 1, hungryAt: 60, tiredAt: 30, curiousAt: 60, hungerPerTick: 3, curiosityPerTick: 3, moveEnergyCost: 1, exploreEnergyCost: 2, restEnergyGain: 20, eatHungerRelief: 20, exploreCuriosityRelief: 35, visionRadius: 1, maxCarryFood: 3 },
  clock: { ...DEFAULT_WORLD_CLOCK_SETTINGS },
  memory: {
    maxRecall: 4, maxExperiences: 3,
    experience: { enabled: true, path: 'data/experience.json', maxPatterns: 8, maxPerAction: 1, minObservations: 1 },
  },
  thinking: { enabled: true, path: 'data/thinking.json', metaPath: 'data/mind-rsi/best-mind.json', everyTicks: 20, maxActive: 20, maxBeliefsInPrompt: 4 },
  calibration: { enabled: true, path: 'data/calibration.json' },
  motivation: { enabled: true, path: 'data/motivation.json', everyTicks: 30, maxActive: 3, maxInPrompt: 3 },
  forage: { enabled: true, separateGoal: true, maxTargets: 8, maskHazardTicksThrough: 0, maskVisitorTicksThrough: 0 },
  model: {
    provider: 'ollama', name: 'deepseek-r1:1.5b', timeoutMs: 30000, numPredict: 1024, numCtx: 4096,
    temperature: 0.6, topP: 0.95, seed: 42, baseUrl: '', apiKey: '', reasoningEffort: '',
  },
  run: { liveSteps: 10, intervalMs: 1000, strict: false }, storage: { path: 'data/deer-live.sqlite' },
};
function assemble(runtime: RuntimeSettings, world: WorldSettings, character: CharacterSettings): Settings {
  return structuredClone({
    world, character, initialWorld: { width: world.width, height: world.height, places: world.places, agent: { name: character.name, ...character.initial } },
    life: { ...runtime.life, foodRegrowEveryTicks: world.foodRegrowEveryTicks },
    clock: runtime.clock,
    memory: runtime.memory, thinking: runtime.thinking, calibration: runtime.calibration, motivation: runtime.motivation,
    forage: runtime.forage, model: runtime.model, run: runtime.run, storage: runtime.storage,
  });
}
export const DEFAULT_SETTINGS = assemble(DEFAULT_RUNTIME, DEFAULT_WORLD, DEFAULT_CHARACTER);

function mergeKnown(base: unknown, override: unknown, path: string): unknown {
  if (Array.isArray(base)) {
    if (!Array.isArray(override)) throw new Error(`${path} 必须是数组`);
    return structuredClone(override);
  }
  if (base && typeof base === 'object') {
    if (!override || typeof override !== 'object' || Array.isArray(override)) throw new Error(`${path} 必须是对象`);
    const result = structuredClone(base) as Record<string, unknown>;
    for (const [key, value] of Object.entries(override)) {
      if (!Object.hasOwn(result, key)) throw new Error(`未知设定：${path}.${key}`);
      result[key] = mergeKnown(result[key], value, `${path}.${key}`);
    }
    return result;
  }
  if (typeof override !== typeof base) throw new Error(`${path} 类型错误，应为 ${typeof base}`);
  return override;
}
function number(value: number, field: string, min: number, max: number, integer = true) {
  if (!Number.isFinite(value) || (integer && !Number.isSafeInteger(value)) || value < min || value > max) throw new Error(`${field} 必须是 ${min}–${max} 范围内的${integer ? '整数' : '数字'}`);
}
function text(value: unknown, field: string, max = 100) {
  if (typeof value !== 'string' || !value.trim() || value.length > max) throw new Error(`${field} 必须是非空字符串，最多 ${max} 字符`);
}
export function validateSettings(s: Settings): void {
  const w = s.initialWorld;
  number(w.width, 'world.width', 1, 100); number(w.height, 'world.height', 1, 100);
  const point = (p: { x: number; y: number }, field: string) => { number(p.x, `${field}.x`, 0, w.width - 1); number(p.y, `${field}.y`, 0, w.height - 1); };
  text(w.agent.name, 'character.name'); point(w.agent, 'character.initial');
  for (const k of ['hunger', 'energy', 'curiosity'] as const) number(w.agent[k], `character.initial.${k}`, 0, 100);
  if (w.agent.health !== undefined) number(w.agent.health, 'character.initial.health', 0, 100);
  number(w.agent.food, 'character.initial.food', 0, 1000000);
  for (const key of ['species', 'lifeStage', 'description', 'motivation'] as const) text(s.character[key], `character.${key}`, 2000);
  const occupied = new Set<string>();
  for (const p of w.places) {
    if (!p || typeof p !== 'object' || Array.isArray(p) || Object.keys(p).some(k => !['x', 'y', 'name', 'food', 'capacity', 'foodRegrowEveryTicks', 'hazard', 'hazardKind', 'foodCycle', 'sanctuary', 'foodKind'].includes(k))) throw new Error('world.places 地点字段无效');
    if (p.hazardKind !== undefined && !['pit', 'thorn', 'spores', 'bog'].includes(p.hazardKind)) throw new Error('world.places.hazardKind 字段无效');
    if (p.sanctuary !== undefined && !isValidSanctuary(p.sanctuary)) throw new Error('world.places.sanctuary 字段无效');
    if (p.foodKind !== undefined && !isValidFoodKind(p.foodKind)) throw new Error('world.places.foodKind 字段无效');
    text(p.name, 'world.places.name'); point(p, 'world.places');
    number(p.capacity, 'world.places.capacity', 0, 1000000); number(p.food, 'world.places.food', 0, p.capacity);
    if (p.foodRegrowEveryTicks !== undefined) number(p.foodRegrowEveryTicks, 'world.places.foodRegrowEveryTicks', 0, 1000000);
    if (p.hazard !== undefined) {
      if (!p.hazard || typeof p.hazard !== 'object' || Array.isArray(p.hazard) || Object.keys(p.hazard).some(k => !['hunger', 'energy', 'health'].includes(k))) throw new Error('world.places.hazard 字段无效');
      if (p.hazard.hunger !== undefined) number(p.hazard.hunger, 'world.places.hazard.hunger', 0, 100);
      if (p.hazard.energy !== undefined) number(p.hazard.energy, 'world.places.hazard.energy', 0, 100);
      if (p.hazard.health !== undefined) number(p.hazard.health, 'world.places.hazard.health', 0, 100);
    }
    if (p.foodCycle !== undefined) {
      if (!p.foodCycle || typeof p.foodCycle !== 'object' || Array.isArray(p.foodCycle) || Object.keys(p.foodCycle).some(k => !['period', 'open', 'phase'].includes(k))) throw new Error('world.places.foodCycle 字段无效');
      number(p.foodCycle.period, 'world.places.foodCycle.period', 1, 1000000);
      number(p.foodCycle.open, 'world.places.foodCycle.open', 0, p.foodCycle.period);
      if (p.foodCycle.phase !== undefined) number(p.foodCycle.phase, 'world.places.foodCycle.phase', 0, 1000000);
    }
    const key = `${p.x},${p.y}`;
    if (occupied.has(key)) throw new Error(`地点坐标重复：${key}`);
    occupied.add(key);
  }
  for (const [k, v] of Object.entries(s.life)) number(v, `life.${k}`, k === 'foodRegrowEveryTicks' ? 1 : 0, k === 'foodRegrowEveryTicks' ? 1000000 : k === 'visionRadius' ? 5 : 100);
  if (s.life.predators !== undefined && ![0,1].includes(s.life.predators)) throw new Error('life.predators 必须为 0 或 1');
  number(s.clock.realSecondsPerGameDay, 'clock.realSecondsPerGameDay', 10, 86400);
  number(s.clock.daysPerSeason, 'clock.daysPerSeason', 1, 365);
  number(s.clock.sleepTimeMultiplier, 'clock.sleepTimeMultiplier', 1, 24, false);
  number(s.clock.minutesPerEvalStep, 'clock.minutesPerEvalStep', 1, 720);
  number(s.memory.maxRecall, 'memory.maxRecall', 0, 25); number(s.memory.maxExperiences, 'memory.maxExperiences', 0, 20);
  if (typeof s.memory.experience.enabled !== 'boolean') throw new Error('memory.experience.enabled 必须为 true 或 false');
  text(s.memory.experience.path, 'memory.experience.path', 500);
  number(s.memory.experience.maxPatterns, 'memory.experience.maxPatterns', 0, 20);
  number(s.memory.experience.maxPerAction, 'memory.experience.maxPerAction', 0, 5);
  number(s.memory.experience.minObservations, 'memory.experience.minObservations', 1, 1000);
  if (typeof s.thinking.enabled !== 'boolean') throw new Error('thinking.enabled 必须为 true 或 false');
  text(s.thinking.path, 'thinking.path', 500);
  if (typeof s.thinking.metaPath !== 'string' || s.thinking.metaPath.length > 500) throw new Error('thinking.metaPath 必须是不超过 500 字符的路径字符串（可为空以关闭跨局法则）');
  number(s.thinking.everyTicks, 'thinking.everyTicks', 1, 1000);
  number(s.thinking.maxActive, 'thinking.maxActive', 1, 100);
  number(s.thinking.maxBeliefsInPrompt, 'thinking.maxBeliefsInPrompt', 0, 20);
  if (typeof s.calibration.enabled !== 'boolean') throw new Error('calibration.enabled 必须为 true 或 false');
  text(s.calibration.path, 'calibration.path', 500);
  if (typeof s.motivation.enabled !== 'boolean') throw new Error('motivation.enabled 必须为 true 或 false');
  text(s.motivation.path, 'motivation.path', 500);
  number(s.motivation.everyTicks, 'motivation.everyTicks', 1, 1000);
  number(s.motivation.maxActive, 'motivation.maxActive', 1, 10);
  number(s.motivation.maxInPrompt, 'motivation.maxInPrompt', 0, 10);
  if (typeof s.forage.enabled !== 'boolean') throw new Error('forage.enabled 必须为 true 或 false');
  if (typeof s.forage.separateGoal !== 'boolean') throw new Error('forage.separateGoal 必须为 true 或 false');
  number(s.forage.maxTargets, 'forage.maxTargets', 1, 20);
  number(s.forage.maskHazardTicksThrough, 'forage.maskHazardTicksThrough', 0, 1000000);
  number(s.forage.maskVisitorTicksThrough, 'forage.maskVisitorTicksThrough', 0, 1000000);
  text(s.model.name, 'model.name');
  if (s.model.name.trim() !== s.model.name) throw new Error('model.name 不能包含首尾空格');
  if (!['ollama', 'openai-compatible'].includes(s.model.provider)) throw new Error('model.provider 必须是 ollama 或 openai-compatible');
  if (s.model.provider === 'ollama' && s.model.name.endsWith(':cloud')) throw new Error('ollama 模式必须使用本机模型名称');
  if (typeof s.model.baseUrl !== 'string' || s.model.baseUrl.length > 500 || s.model.baseUrl.trim() !== s.model.baseUrl) throw new Error('model.baseUrl 必须是不超过 500 字符的地址字符串');
  if (s.model.baseUrl) {
    let url: URL;
    try { url = new URL(s.model.baseUrl); } catch { throw new Error('model.baseUrl 必须是完整的 http(s) 地址'); }
    if (!['http:', 'https:'].includes(url.protocol) || url.search || url.hash) throw new Error('model.baseUrl 必须是 http(s) 地址，且不能包含查询参数或片段');
    if (s.model.provider === 'ollama' && !['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)) throw new Error('ollama 模式只支持本机地址');
  }
  if (typeof s.model.apiKey !== 'string' || s.model.apiKey.length > 1000 || /[\r\n]/.test(s.model.apiKey)) throw new Error('model.apiKey 必须是不含换行的字符串，可为空');
  if (!['', 'low', 'medium', 'high'].includes(s.model.reasoningEffort)) throw new Error('model.reasoningEffort 只能是 low、medium、high 或留空');
  number(s.model.timeoutMs, 'model.timeoutMs', 1, 300000); number(s.model.numPredict, 'model.numPredict', 16, 32768);
  number(s.model.numCtx, 'model.numCtx', 512, 131072); number(s.model.temperature, 'model.temperature', 0, 2, false);
  number(s.model.topP, 'model.topP', 0.001, 1, false); number(s.model.seed, 'model.seed', 0, 2147483647);
  number(s.run.liveSteps, 'run.liveSteps', 1, 1000); number(s.run.intervalMs, 'run.intervalMs', 1, 3600000);
  if (typeof s.run.strict !== 'boolean') throw new Error('run.strict 必须为 true 或 false');
  if (typeof s.storage.path !== 'string' || !s.storage.path.trim()) throw new Error('storage.path 必须为非空路径');
}
function readConfig<T>(path: string, defaults: T): T {
  let input: unknown;
  try { input = JSON.parse(readFileSync(path, 'utf8')); } catch (error) { throw new Error(`无法读取设定文件 ${path}：${error instanceof Error ? error.message : String(error)}`); }
  return mergeKnown(defaults, input, path) as T;
}
function parseOptionalWorldDim(raw: string | undefined, field: string, min: number, max: number): number | undefined {
  if (raw === undefined || !raw.trim()) return undefined;
  if (!/^\d+$/.test(raw.trim())) throw new Error(`${field} 必须是 ${min}–${max} 范围内的整数`);
  const val = Number(raw.trim());
  if (!Number.isSafeInteger(val) || val < min || val > max) throw new Error(`${field} 必须是 ${min}–${max} 范围内的整数`);
  return val;
}
function parseWorldSeed(raw: string | undefined): number | null {
  if (raw === undefined || !raw.trim()) return null;
  const trimmed = raw.trim().toLowerCase();
  if (trimmed === 'random') {
    return 1 + Math.floor(Math.random() * 999999);
  }
  if (!/^\d+$/.test(trimmed)) throw new Error('DEER_LIVE_WORLD_SEED 必须是正整数或 random');
  const val = Number(trimmed);
  if (!Number.isSafeInteger(val) || val < 1 || val > 2147483646) throw new Error('DEER_LIVE_WORLD_SEED 必须是 1–2147483646 范围内的整数');
  return val;
}
export function loadSettings(env: NodeJS.ProcessEnv = process.env, cwd = process.cwd()) {
  const path = resolve(cwd, env.DEER_LIVE_CONFIG || 'deerlive.config.json');
  const loaded = env.DEER_LIVE_CONFIG || existsSync(path) ? path : null;
  const runtime = loaded ? readConfig(path, DEFAULT_RUNTIME) : structuredClone(DEFAULT_RUNTIME);
  const characterPath = runtime.characterFile ? resolve(dirname(path), runtime.characterFile) : null;
  const character = characterPath ? readConfig(characterPath, DEFAULT_CHARACTER) : structuredClone(DEFAULT_CHARACTER);

  const proceduralSeed = parseWorldSeed(env.DEER_LIVE_WORLD_SEED);
  let worldPath: string | null;
  let world: WorldSettings;
  let procedural: ProceduralForestResult | null = null;
  let initialFrontier: FrontierState | undefined;
  let initialSquirrels: SquirrelState[] | undefined;
  if (proceduralSeed !== null) {
    const layout = parseProceduralLayout(env.DEER_LIVE_WORLD_LAYOUT, 'valley-anchored');
    const preset = parseProceduralPreset(env.DEER_LIVE_WORLD_PRESET, 'balanced');
    const width = parseOptionalWorldDim(env.DEER_LIVE_WORLD_WIDTH, 'DEER_LIVE_WORLD_WIDTH', 12, 40);
    const height = parseOptionalWorldDim(env.DEER_LIVE_WORLD_HEIGHT, 'DEER_LIVE_WORLD_HEIGHT', 6, 20);
    const wantFrontier = env.DEER_LIVE_WORLD_FRONTIER === '1' && width === undefined && height === undefined && layout === 'valley-anchored';
    const baseProcedural = generateProceduralForest({ seed: proceduralSeed, layout, preset, width, height });
    if (wantFrontier) {
      const expanded = expandToFrontierWorld(baseProcedural);
      procedural = expanded;
      initialFrontier = expanded.frontier;
      initialSquirrels = expanded.squirrels;
    } else {
      procedural = baseProcedural;
    }
    world = procedural.world;
    character.initial = { ...character.initial, x: procedural.spawn.x, y: procedural.spawn.y };
    worldPath = `procedural:seed=${procedural.seed},layout=${procedural.layout},preset=${procedural.preset}${wantFrontier ? ',frontier=1' : ''}`;
  } else {
    worldPath = env.DEER_LIVE_WORLD_FILE
      ? resolve(cwd, env.DEER_LIVE_WORLD_FILE)
      : runtime.worldFile ? resolve(dirname(path), runtime.worldFile) : null;
    world = worldPath ? readConfig(worldPath, DEFAULT_WORLD) : structuredClone(DEFAULT_WORLD);
  }
  const settings = assemble(runtime, world, character);
  if (initialFrontier) settings.initialWorld.frontier = structuredClone(initialFrontier);
  if (initialSquirrels) settings.initialWorld.squirrels = structuredClone(initialSquirrels);
  if (env.DEER_LIVE_PREDATORS !== undefined) {
    if (!['0','1'].includes(env.DEER_LIVE_PREDATORS)) throw new Error('DEER_LIVE_PREDATORS 必须为 0 或 1');
    settings.life.predators = env.DEER_LIVE_PREDATORS === '1' ? 1 : 0;
  }
  if (env.DEER_LIVE_MODEL !== undefined) settings.model.name = env.DEER_LIVE_MODEL;
  if (env.DEER_LIVE_DB !== undefined) settings.storage.path = env.DEER_LIVE_DB;
  if (env.DEER_LIVE_EXPERIENCE !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_EXPERIENCE)) throw new Error('DEER_LIVE_EXPERIENCE 必须为 0 或 1');
    settings.memory.experience.enabled = env.DEER_LIVE_EXPERIENCE === '1';
  }
  if (env.DEER_LIVE_EXPERIENCE_PATH !== undefined) settings.memory.experience.path = env.DEER_LIVE_EXPERIENCE_PATH;
  if (env.DEER_LIVE_THINKING !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_THINKING)) throw new Error('DEER_LIVE_THINKING 必须为 0 或 1');
    settings.thinking.enabled = env.DEER_LIVE_THINKING === '1';
  }
  if (env.DEER_LIVE_THINKING_PATH !== undefined) settings.thinking.path = env.DEER_LIVE_THINKING_PATH;
  if (env.DEER_LIVE_META_MIND !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_META_MIND)) throw new Error('DEER_LIVE_META_MIND 必须为 0 或 1');
    if (env.DEER_LIVE_META_MIND === '0') settings.thinking.metaPath = '';
  }
  if (env.DEER_LIVE_META_MIND_PATH !== undefined) settings.thinking.metaPath = env.DEER_LIVE_META_MIND_PATH;
  if (env.DEER_LIVE_CALIBRATION !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_CALIBRATION)) throw new Error('DEER_LIVE_CALIBRATION 必须为 0 或 1');
    settings.calibration.enabled = env.DEER_LIVE_CALIBRATION === '1';
  }
  if (env.DEER_LIVE_CALIBRATION_PATH !== undefined) settings.calibration.path = env.DEER_LIVE_CALIBRATION_PATH;
  if (env.DEER_LIVE_MOTIVATION !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_MOTIVATION)) throw new Error('DEER_LIVE_MOTIVATION 必须为 0 或 1');
    settings.motivation.enabled = env.DEER_LIVE_MOTIVATION === '1';
  }
  if (env.DEER_LIVE_MOTIVATION_PATH !== undefined) settings.motivation.path = env.DEER_LIVE_MOTIVATION_PATH;
  if (env.DEER_LIVE_FORAGE !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_FORAGE)) throw new Error('DEER_LIVE_FORAGE 必须为 0 或 1');
    settings.forage.enabled = env.DEER_LIVE_FORAGE === '1';
  }
  if (env.DEER_LIVE_FORAGE_SEPARATE !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_FORAGE_SEPARATE)) throw new Error('DEER_LIVE_FORAGE_SEPARATE 必须为 0 或 1');
    settings.forage.separateGoal = env.DEER_LIVE_FORAGE_SEPARATE === '1';
  }
  if (env.DEER_LIVE_TIMEOUT_MS !== undefined) {
    if (!/^\d+$/.test(env.DEER_LIVE_TIMEOUT_MS)) throw new Error('DEER_LIVE_TIMEOUT_MS 必须为正整数');
    settings.model.timeoutMs = Number(env.DEER_LIVE_TIMEOUT_MS);
  }
  if (env.DEER_LIVE_STRICT !== undefined) {
    if (!['0', '1'].includes(env.DEER_LIVE_STRICT)) throw new Error('DEER_LIVE_STRICT 必须为 0 或 1');
    settings.run.strict = env.DEER_LIVE_STRICT === '1';
  }
  if (env.DEER_LIVE_REAL_SECONDS_PER_DAY !== undefined) {
    if (!/^\d+$/.test(env.DEER_LIVE_REAL_SECONDS_PER_DAY)) throw new Error('DEER_LIVE_REAL_SECONDS_PER_DAY 必须为正整数');
    settings.clock.realSecondsPerGameDay = Number(env.DEER_LIVE_REAL_SECONDS_PER_DAY);
  }
  if (env.DEER_LIVE_DAYS_PER_SEASON !== undefined) {
    if (!/^\d+$/.test(env.DEER_LIVE_DAYS_PER_SEASON)) throw new Error('DEER_LIVE_DAYS_PER_SEASON 必须为正整数');
    settings.clock.daysPerSeason = Number(env.DEER_LIVE_DAYS_PER_SEASON);
  }
  validateSettings(settings);
  // Production worlds graze in place. Positive capacity remains available to historical simulations.
  settings.life.maxCarryFood = 0;
  settings.initialWorld.agent.food = 0;
  return { settings, path: loaded, worldPath, characterPath, procedural };
}
