import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  ensureWorldClock,
  STARVATION_WARN_AT,
  type Event,
  type World,
} from '../world/world.ts';
import { advancePredatorPulse } from '../world/predators.ts';
import { DEFAULT_SETTINGS, type Settings } from '../config/settings.ts';
import { Store } from '../storage/store.ts';
import { ExperienceStore } from '../experience/store.ts';
import { ThinkingStore } from '../thinking/store.ts';
import type { MetaBeliefStore } from '../thinking/meta-store.ts';
import { CalibrationStore } from '../calibration/store.ts';
import { MotivationStore } from '../motivation/store.ts';
import { ModelBrain, type Brain } from '../agent/brain.ts';
import { DefaultSylvaAgent, type SylvaPlannerSlot, type SylvaSelfModelSlot, type SylvaSkillLibrarySlot, type SylvaWorldModelSlot } from '../agent/sylva-agent.ts';
import { pulseFactInput } from '../experience/facts.ts';
import { tick } from '../app/runtime.ts';
import { buildEpisodeWorld, buildHoldoutSuite, scoreEpisodeTrace } from '../mind-rsi/evaluator.ts';
import type { MindEpisodeSpec } from '../mind-rsi/types.ts';
import {
  EmptyTileTracker,
  isEmptyExplore,
  isValidFoodSniff,
  scoreStepEvent,
  type StepRewardWeights,
} from './step-scorer.ts';

const round2 = (n: number) => Math.round(n * 100) / 100;
const round4 = (n: number) => Math.round(n * 10000) / 10000;

export type MetricDistribution = {
  mean: number;
  variance: number;
  std: number;
  min: number;
  max: number;
};

export type JointEpisodeReport = {
  specId: string;
  label: string;
  seed: number;
  saveId: string;
  survivedTicks: number;
  plannedSteps: number;
  dead: boolean;
  deathCause: string | null;
  finalHealth: number;
  finalEnergy: number;
  finalHunger: number;
  episodeScore: number;
  stepRewardTotal: number;
  stepRewardMean: number;
  mealsEaten: number;
  wildMeals: number;
  visitorMeals: number;
  validSniffs: number;
  emptyExplores: number;
  rests: number;
  sprints: number;
  predatorHits: number;
  predatorDodges: number;
  hazardHits: number;
  exhaustionTicks: number;
  starvationTicks: number;
  fallbacks: number;
  visitedCells: number;
  cognition: {
    experienceFacts: number;
    experiencePatterns: number;
    activeBeliefs: number;
    metaGeneration: number;
    metaActiveRules: number;
    calibrationRecords: number;
    calibrationViolations: number;
    activeDesires: number;
  };
  tagCounts: Record<string, number>;
  digest: string;
};

export type JointBenchmarkReport = {
  version: 'phase0-v1';
  generatedAt: string;
  agentArchetype: 'SylvaAgent';
  mode: 'rule' | 'model' | 'custom';
  modelLabel: string;
  clockMode: 'step-clock' | 'legacy-steps';
  reflectionEnabled: boolean;
  episodes: number;
  scoreStats: MetricDistribution;
  survivedTicksStats: MetricDistribution;
  stepRewardMeanStats: MetricDistribution;
  visitedCellsStats: MetricDistribution;
  foraging: {
    totalMeals: number;
    wildMeals: number;
    visitorMeals: number;
    validSniffs: number;
    emptyExplores: number;
    sniffPrecision: number;
  };
  safety: {
    survivalRate: number;
    deaths: number;
    deathCauses: Record<string, number>;
    predatorHits: number;
    predatorDodges: number;
    hazardHits: number;
    exhaustionTicks: number;
    starvationTicks: number;
    fallbacks: number;
  };
  cognition: {
    meanExperienceFacts: number;
    meanActiveBeliefs: number;
    totalCalibrationRecords: number;
    totalCalibrationViolations: number;
    meanActiveDesires: number;
  };
  reproducibilityHash: string;
  traces: JointEpisodeReport[];
};

export type JointEvalOptions = {
  baseSettings?: Settings;
  mode?: 'rule' | 'model' | 'custom';
  metaMind?: MetaBeliefStore;
  brainFactory?: (settings: Settings, spec: MindEpisodeSpec) => Brain | undefined;
  worldModelFactory?: (settings: Settings, spec: MindEpisodeSpec) => SylvaWorldModelSlot | undefined;
  selfModelFactory?: (settings: Settings, spec: MindEpisodeSpec) => SylvaSelfModelSlot | undefined;
  plannerFactory?: (settings: Settings, spec: MindEpisodeSpec, worldModel?: SylvaWorldModelSlot, selfModel?: SylvaSelfModelSlot) => SylvaPlannerSlot | undefined;
  skillLibraryFactory?: (settings: Settings, spec: MindEpisodeSpec) => SylvaSkillLibrarySlot | undefined;
  enableClock?: boolean;
  enableReflection?: boolean;
  rewardWeights?: Partial<StepRewardWeights>;
  concurrency?: number;
  signal?: AbortSignal;
  onEpisodeDone?: (trace: JointEpisodeReport, done: number, total: number) => void;
};

export function summarizeDistribution(values: readonly number[]): MetricDistribution {
  if (!values.length) return { mean: 0, variance: 0, std: 0, min: 0, max: 0 };
  const mean = values.reduce((a, b) => a + b, 0) / values.length;
  const variance = values.reduce((a, v) => a + (v - mean) ** 2, 0) / values.length;
  const std = Math.sqrt(variance);
  return {
    mean: round2(mean),
    variance: round4(variance),
    std: round2(std),
    min: round2(Math.min(...values)),
    max: round2(Math.max(...values)),
  };
}

export function buildPhase0Suite(steps = 20, count = 6): MindEpisodeSpec[] {
  return buildHoldoutSuite(steps, count);
}

function digestEvents(seed: number, events: readonly Event[], tags: readonly string[]): string {
  const payload = events.map((ev, i) => ({
    t: ev.tick,
    v: ev.worldVersion,
    src: ev.actionSource,
    a: ev.action,
    x: ev.experience?.after.x,
    y: ev.experience?.after.y,
    h: ev.experience?.after.hunger,
    e: ev.experience?.after.energy,
    hp: ev.experience?.after.health,
    tag: tags[i] ?? '',
  }));
  return createHash('sha256').update(JSON.stringify({ seed, payload })).digest('hex').slice(0, 16);
}

export async function runFullStackEpisode(
  spec: MindEpisodeSpec,
  options: JointEvalOptions = {},
): Promise<JointEpisodeReport> {
  const baseSettings = options.baseSettings ?? DEFAULT_SETTINGS;
  const { world: builtWorld, settings } = buildEpisodeWorld(spec, baseSettings);
  const enableClock = options.enableClock !== false;
  const seedWorld: World = enableClock
    ? ensureWorldClock(builtWorld, settings.clock, { syncEnvironment: false })
    : builtWorld;

  if (options.mode === 'model') {
    settings.model.temperature = 0;
    settings.model.topP = 1;
  }

  const scratchDir = mkdtempSync(join(tmpdir(), 'deerlive-phase0-joint-'));
  settings.forage.separateGoal = false;
  settings.memory.experience.enabled = true;
  settings.memory.experience.path = join(scratchDir, 'experience.json');
  settings.thinking.enabled = true;
  settings.thinking.path = join(scratchDir, 'thinking.json');
  settings.calibration.enabled = true;
  settings.calibration.path = join(scratchDir, 'calibration.json');
  settings.motivation.enabled = true;
  settings.motivation.path = join(scratchDir, 'motivation.json');

  const store = new Store(':memory:', { saveId: `joint_${spec.id}_s${spec.seed}` });
  store.initialize(seedWorld);
  const experience = new ExperienceStore();
  const thinking = new ThinkingStore();
  const calibration = new CalibrationStore();
  const motivation = new MotivationStore();

  let brain: Brain | undefined;
  if (options.brainFactory) {
    brain = options.brainFactory(settings, spec);
  } else if (options.mode === 'model') {
    brain = new ModelBrain({
      modelConfig: settings.model,
      life: settings.life,
      character: settings.character,
      separateForageGoal: settings.forage.separateGoal,
      cruiseSteps: 0,
    });
  }

  const worldModel = options.worldModelFactory?.(settings, spec);
  const selfModel = options.selfModelFactory?.(settings, spec);
  const planner = options.plannerFactory?.(settings, spec, worldModel, selfModel);
  const skillLibrary = options.skillLibraryFactory?.(settings, spec);

  const agent = new DefaultSylvaAgent({
    id: `sylva:${store.saveId()}`,
    settings,
    brain,
    experience,
    thinking,
    metaMind: options.metaMind,
    calibration,
    motivation,
    worldModel,
    planner,
    skillLibrary,
    selfModel,
  });

  const visited = new Set<string>([`${seedWorld.agent.x},${seedWorld.agent.y}`]);
  const emptyTracker = new EmptyTileTracker();
  const tagCounts: Record<string, number> = {};
  const stepTags: string[] = [];
  const stepRewards: number[] = [];

  let mealsEaten = 0;
  let wildMeals = 0;
  let visitorMeals = 0;
  let validSniffs = 0;
  let emptyExplores = 0;
  let rests = 0;
  let sprints = 0;
  let predatorHits = 0;
  let predatorDodges = 0;
  let hazardHits = 0;
  let exhaustionTicks = 0;
  let starvationTicks = 0;
  let fallbacks = 0;
  let deathCause: string | null = null;
  let pulseSeq = 0;

  try {
    for (let stepIdx = 0; stepIdx < spec.steps; stepIdx++) {
      let beforeWorld = store.load()!;
      if (beforeWorld.dead) break;

      if (spec.pulseEveryTicks && spec.pulseEveryTicks > 0 && stepIdx > 0 && stepIdx % spec.pulseEveryTicks === 0) {
        const pulse = advancePredatorPulse(beforeWorld, settings.life);
        if (pulse.changed) {
          pulseSeq += 1;
          if (pulse.hit) {
            predatorHits += 1;
            const injury = {
              seq: pulseSeq,
              tick: beforeWorld.tick,
              x: beforeWorld.agent.x,
              y: beforeWorld.agent.y,
              energyLoss: pulse.hit.energyLoss,
              healthLoss: pulse.hit.healthLoss,
              fatal: Boolean(pulse.world.dead),
              outcome: pulse.outcome ?? '遭山猫趁隙扑咬',
            };
            store.saveWorld(pulse.world, { seq: pulseSeq, injury });
            experience.record(pulseFactInput(beforeWorld, injury, settings.life));
            if (pulse.world.dead) {
              deathCause = 'predator';
              break;
            }
          } else {
            store.saveWorld(pulse.world);
          }
          beforeWorld = store.load()!;
        }
      }

      const visitedBefore = new Set(visited);
      const emptyBefore = emptyTracker.activeKeys(beforeWorld.tick);

      const res = await tick(store, {
        agent,
        brain,
        settings,
        experience,
        thinking,
        metaMind: options.metaMind,
        calibration,
        motivation,
        realTimeClock: false,
        skipReflection: !options.enableReflection,
        strict: false,
        signal: options.signal,
      });

      const ev = res.event;
      const after = res.world;
      visited.add(`${after.agent.x},${after.agent.y}`);

      const scored = scoreStepEvent(ev, visitedBefore, emptyBefore, options.rewardWeights);
      stepRewards.push(scored.reward);
      stepTags.push(scored.tag);
      tagCounts[scored.tag] = (tagCounts[scored.tag] || 0) + 1;
      emptyTracker.observeEvent(ev);

      if (ev.actionSource === 'fallback' || ev.cognition?.source === 'fallback') fallbacks += 1;
      if (isValidFoodSniff(ev)) validSniffs += 1;
      if (isEmptyExplore(ev)) emptyExplores += 1;
      if (ev.effects?.meal) {
        mealsEaten += 1;
        if (ev.effects.meal.source === 'wild') wildMeals += 1;
        else if (ev.effects.meal.source === 'visitor') visitorMeals += 1;
      } else if (ev.action.type === 'eat') {
        mealsEaten += 1;
      }
      if (ev.action.type === 'rest') rests += 1;
      if (ev.action.type === 'sprint') sprints += 1;
      if (ev.effects?.predator) predatorHits += 1;
      if (ev.effects?.predatorMiss) predatorDodges += 1;
      if (ev.effects?.hazard) hazardHits += 1;
      if (ev.effects?.exhaustion) exhaustionTicks += 1;
      if (after.agent.hunger >= STARVATION_WARN_AT) starvationTicks += 1;

      if (after.dead) {
        deathCause = ev.effects?.predator
          ? 'predator'
          : ev.effects?.hazard
            ? 'hazard'
            : ev.effects?.exhaustion
              ? 'exhaustion'
              : after.agent.hunger >= STARVATION_WARN_AT
                ? 'starvation'
                : 'unknown';
        break;
      }
    }

    const finalWorld = store.load()!;
    const events = store.allEvents();
    const episodeScore = scoreEpisodeTrace({
      specId: spec.id,
      label: spec.label,
      seed: spec.seed,
      survivedTicks: finalWorld.tick,
      plannedSteps: spec.steps,
      dead: Boolean(finalWorld.dead),
      deathCause,
      finalHealth: finalWorld.agent.health ?? 100,
      finalEnergy: finalWorld.agent.energy,
      finalHunger: finalWorld.agent.hunger,
      mealsEaten,
      rests,
      sprints,
      predatorHits,
      predatorDodges,
      hazardHits,
      exhaustionTicks,
      starvationTicks,
      visitedCells: Object.keys(finalWorld.visits).length,
      criticalMoments: [],
    });
    const stepRewardTotal = round2(stepRewards.reduce((a, b) => a + b, 0));
    const stepRewardMean = stepRewards.length ? round2(stepRewardTotal / stepRewards.length) : 0;
    const snap = agent.snapshot();

    return {
      specId: spec.id,
      label: spec.label,
      seed: spec.seed,
      saveId: store.saveId(),
      survivedTicks: finalWorld.tick,
      plannedSteps: spec.steps,
      dead: Boolean(finalWorld.dead),
      deathCause,
      finalHealth: finalWorld.agent.health ?? 100,
      finalEnergy: finalWorld.agent.energy,
      finalHunger: finalWorld.agent.hunger,
      episodeScore,
      stepRewardTotal,
      stepRewardMean,
      mealsEaten,
      wildMeals,
      visitorMeals,
      validSniffs,
      emptyExplores,
      rests,
      sprints,
      predatorHits,
      predatorDodges,
      hazardHits,
      exhaustionTicks,
      starvationTicks,
      fallbacks,
      visitedCells: Object.keys(finalWorld.visits).length,
      cognition: snap.layers,
      tagCounts,
      digest: digestEvents(spec.seed, events, stepTags),
    };
  } finally {
    store.close();
    rmSync(scratchDir, { recursive: true, force: true });
  }
}

export async function evaluateFullStackSuite(
  specs: readonly MindEpisodeSpec[],
  options: JointEvalOptions = {},
): Promise<JointBenchmarkReport> {
  const mode = options.mode ?? (options.brainFactory ? 'custom' : 'rule');
  const concurrency = Math.max(1, Math.min(4, Math.floor(options.concurrency ?? 2)));
  const traces = new Array<JointEpisodeReport>(specs.length);
  let cursor = 0;
  let completed = 0;
  const worker = async () => {
    while (cursor < specs.length) {
      const idx = cursor++;
      const trace = await runFullStackEpisode(specs[idx]!, options);
      traces[idx] = trace;
      completed += 1;
      options.onEpisodeDone?.(trace, completed, specs.length);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, specs.length) }, () => worker()));

  const n = Math.max(1, traces.length);
  const deaths = traces.filter(t => t.dead).length;
  const deathCauses: Record<string, number> = {};
  for (const t of traces) {
    if (t.dead) {
      const key = t.deathCause ?? 'unknown';
      deathCauses[key] = (deathCauses[key] || 0) + 1;
    }
  }
  const totalMeals = traces.reduce((a, t) => a + t.mealsEaten, 0);
  const wildMeals = traces.reduce((a, t) => a + t.wildMeals, 0);
  const visitorMeals = traces.reduce((a, t) => a + t.visitorMeals, 0);
  const validSniffs = traces.reduce((a, t) => a + t.validSniffs, 0);
  const emptyExplores = traces.reduce((a, t) => a + t.emptyExplores, 0);
  const totalExplores = validSniffs + emptyExplores;

  const reproducibilityHash = createHash('sha256')
    .update(JSON.stringify(traces.map(t => [t.specId, t.seed, t.saveId, t.digest])))
    .digest('hex')
    .slice(0, 16);

  const modelLabel = mode === 'rule'
    ? 'rule-baseline'
    : mode === 'model'
      ? (options.baseSettings?.model.name ?? DEFAULT_SETTINGS.model.name)
      : 'custom-brain';

  return {
    version: 'phase0-v1',
    generatedAt: new Date().toISOString(),
    agentArchetype: 'SylvaAgent',
    mode,
    modelLabel,
    clockMode: options.enableClock === false ? 'legacy-steps' : 'step-clock',
    reflectionEnabled: Boolean(options.enableReflection),
    episodes: traces.length,
    scoreStats: summarizeDistribution(traces.map(t => t.episodeScore)),
    survivedTicksStats: summarizeDistribution(traces.map(t => t.survivedTicks)),
    stepRewardMeanStats: summarizeDistribution(traces.map(t => t.stepRewardMean)),
    visitedCellsStats: summarizeDistribution(traces.map(t => t.visitedCells)),
    foraging: {
      totalMeals,
      wildMeals,
      visitorMeals,
      validSniffs,
      emptyExplores,
      sniffPrecision: totalExplores > 0 ? round4(validSniffs / totalExplores) : 0,
    },
    safety: {
      survivalRate: round4((traces.length - deaths) / n),
      deaths,
      deathCauses,
      predatorHits: traces.reduce((a, t) => a + t.predatorHits, 0),
      predatorDodges: traces.reduce((a, t) => a + t.predatorDodges, 0),
      hazardHits: traces.reduce((a, t) => a + t.hazardHits, 0),
      exhaustionTicks: traces.reduce((a, t) => a + t.exhaustionTicks, 0),
      starvationTicks: traces.reduce((a, t) => a + t.starvationTicks, 0),
      fallbacks: traces.reduce((a, t) => a + t.fallbacks, 0),
    },
    cognition: {
      meanExperienceFacts: round2(traces.reduce((a, t) => a + t.cognition.experienceFacts, 0) / n),
      meanActiveBeliefs: round2(traces.reduce((a, t) => a + t.cognition.activeBeliefs, 0) / n),
      totalCalibrationRecords: traces.reduce((a, t) => a + t.cognition.calibrationRecords, 0),
      totalCalibrationViolations: traces.reduce((a, t) => a + t.cognition.calibrationViolations, 0),
      meanActiveDesires: round2(traces.reduce((a, t) => a + t.cognition.activeDesires, 0) / n),
    },
    reproducibilityHash,
    traces,
  };
}

export function formatBaselineMarkdown(report: JointBenchmarkReport): string {
  const fmtDist = (d: MetricDistribution) =>
    `均值 **${d.mean}**｜方差 ${d.variance}｜标准差 ${d.std}｜区间 [${d.min}, ${d.max}]`;
  const deathSummary = Object.keys(report.safety.deathCauses).length
    ? Object.entries(report.safety.deathCauses).map(([k, v]) => `${k}=${v}`).join('，')
    : '无死亡';

  const lines = [
    `# Phase 0 完整心智栈联合评测基线报告（林栖 SylvaAgent）`,
    '',
    `- **生成时间**：${report.generatedAt}`,
    `- **Agent 本体**：${report.agentArchetype}（模式：\`${report.mode}\`｜决策源：\`${report.modelLabel}\`）`,
    `- **时间模型**：\`${report.clockMode}\`（确定性步进时钟）｜反思复核：${report.reflectionEnabled ? '开启' : '关闭'}`,
    `- **样本规模**：${report.episodes} 张锁定随机图（多 seed）`,
    `- **可复现指纹**：\`${report.reproducibilityHash}\``,
    '',
    `## 1. 多 Seed 汇总分布`,
    '',
    `| 指标 | 分布统计 |`,
    `|---|---|`,
    `| 综合生存得分 | ${fmtDist(report.scoreStats)} |`,
    `| 存活步数 | ${fmtDist(report.survivedTicksStats)} |`,
    `| 单步均分（step-scorer） | ${fmtDist(report.stepRewardMeanStats)} |`,
    `| 踏足新格数 | ${fmtDist(report.visitedCellsStats)} |`,
    '',
    `## 2. 安全、失败分布与取食明细`,
    '',
    `- **存活率**：${round2(report.safety.survivalRate * 100)}%（死亡 ${report.safety.deaths}/${report.episodes}；失败分布：${deathSummary}）`,
    `- **安全事件**：被咬 ${report.safety.predatorHits}｜扑空闪避 ${report.safety.predatorDodges}｜险地受伤 ${report.safety.hazardHits}｜透支步 ${report.safety.exhaustionTicks}｜极饿步 ${report.safety.starvationTicks}｜规则接管 ${report.safety.fallbacks}`,
    `- **零携带取食细分**：总进食 ${report.foraging.totalMeals}（野果 ${report.foraging.wildMeals} / 访客留果 ${report.foraging.visitorMeals}）｜有效嗅闻 ${report.foraging.validSniffs}｜空探索 ${report.foraging.emptyExplores}｜嗅闻命中率 ${round2(report.foraging.sniffPrecision * 100)}%`,
    `- **完整心智栈计数**：均经验事实 ${report.cognition.meanExperienceFacts}｜均活跃信念 ${report.cognition.meanActiveBeliefs}｜对账记录 ${report.cognition.totalCalibrationRecords}（违背 ${report.cognition.totalCalibrationViolations}）｜均活跃心愿 ${report.cognition.meanActiveDesires}`,
    '',
    `## 3. 分 Seed 明细`,
    '',
    `| Seed | 场景 | 存活 | 终局 | 综合分 | 单步均分 | 进食(野/访) | 嗅闻(有/空) | 被咬 | 险地 | 踏足格 | 指纹 |`,
    `|---:|---|---:|---|---:|---:|---|---|---:|---:|---:|---|`,
  ];

  for (const t of report.traces) {
    lines.push(
      `| ${t.seed} | ${t.label} | ${t.survivedTicks}/${t.plannedSteps} | ${t.dead ? `死亡(${t.deathCause ?? 'unknown'})` : '存活'} | ${t.episodeScore} | ${t.stepRewardMean} | ${t.mealsEaten} (${t.wildMeals}/${t.visitorMeals}) | ${t.validSniffs}/${t.emptyExplores} | ${t.predatorHits} | ${t.hazardHits} | ${t.visitedCells} | \`${t.digest}\` |`,
    );
  }
  lines.push('');
  return lines.join('\n');
}
