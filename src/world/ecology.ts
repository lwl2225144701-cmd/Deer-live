// V3.0 生态基础领域模块（纯数据与纯函数，零外部副作用）：
// 统一定义天然避敌安全区、跨四季多样化食源族与生命年轮，供内核、程序化森林、心智与任意 3D 场景共用。

export type EcologySeason = 'spring' | 'summer' | 'autumn' | 'winter';
export type PlaceSanctuaryKind = 'cottage' | 'hollow' | 'glade' | 'cove';
export type PlaceSanctuary = {
  radius: number;
  kind: PlaceSanctuaryKind;
};

export type FoodKind =
  | 'spring_sprout'
  | 'summer_berry'
  | 'autumn_nut'
  | 'winter_forage'
  | 'hazard_forage';

export type FoodProfile = {
  kind: FoodKind;
  label: string;
  hungerRelief: number;
  safeEnergyGain: number;
  springHealBonus: number;
  seasonMultiplier: Record<EcologySeason, number>;
};

export const VALID_SANCTUARY_KINDS: readonly PlaceSanctuaryKind[] = ['cottage', 'hollow', 'glade', 'cove'];
export const VALID_FOOD_KINDS: readonly FoodKind[] = [
  'spring_sprout',
  'summer_berry',
  'autumn_nut',
  'winter_forage',
  'hazard_forage',
];

export const FOOD_PROFILES: Record<FoodKind, FoodProfile> = {
  spring_sprout: {
    kind: 'spring_sprout',
    label: '春芽早果',
    hungerRelief: 20,
    safeEnergyGain: 4,
    springHealBonus: 1,
    seasonMultiplier: { spring: 0.72, summer: 1.0, autumn: 1.15, winter: 2.2 },
  },
  summer_berry: {
    kind: 'summer_berry',
    label: '林间浆果',
    hungerRelief: 20,
    safeEnergyGain: 4,
    springHealBonus: 0,
    seasonMultiplier: { spring: 1.0, summer: 0.65, autumn: 0.85, winter: 2.0 },
  },
  autumn_nut: {
    kind: 'autumn_nut',
    label: '秋实坚果',
    hungerRelief: 26,
    safeEnergyGain: 6,
    springHealBonus: 0,
    seasonMultiplier: { spring: 1.15, summer: 0.9, autumn: 0.58, winter: 1.45 },
  },
  winter_forage: {
    kind: 'winter_forage',
    label: '耐寒冬食',
    hungerRelief: 15,
    safeEnergyGain: 3,
    springHealBonus: 0,
    seasonMultiplier: { spring: 1.0, summer: 1.2, autumn: 1.0, winter: 0.78 },
  },
  hazard_forage: {
    kind: 'hazard_forage',
    label: '险地食源',
    hungerRelief: 20,
    safeEnergyGain: 0,
    springHealBonus: 0,
    seasonMultiplier: { spring: 1.0, summer: 0.75, autumn: 0.65, winter: 1.8 },
  },
};

export function isValidSanctuary(value: unknown): value is PlaceSanctuary {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const s = value as Record<string, unknown>;
  return typeof s.radius === 'number'
    && Number.isSafeInteger(s.radius)
    && s.radius >= 0
    && s.radius <= 6
    && typeof s.kind === 'string'
    && VALID_SANCTUARY_KINDS.includes(s.kind as PlaceSanctuaryKind);
}

export function isValidFoodKind(value: unknown): value is FoodKind {
  return typeof value === 'string' && VALID_FOOD_KINDS.includes(value as FoodKind);
}

// 观察与渲染用食源类别推断；内核规则中仅在地点显式声明 foodKind 时启用差异化数值，以保持历史世界与单测完全兼容。
export function inferFoodKind(place: { name: string; foodKind?: FoodKind; hazard?: unknown }): FoodKind {
  if (place.foodKind && isValidFoodKind(place.foodKind)) return place.foodKind;
  if (place.hazard) return 'hazard_forage';
  if (/冬芽|苔藓|根茎|枯芦|松根|松皮|雪芽|冬枝/.test(place.name)) return 'winter_forage';
  if (/橡果|松籽|野栗|落果|坚果|山栗/.test(place.name)) return 'autumn_nut';
  if (/嫩芽|醋栗|新芽|早果/.test(place.name)) return 'spring_sprout';
  return 'summer_berry';
}

export function explicitFoodProfile(place: { foodKind?: FoodKind } | undefined): FoodProfile | null {
  if (!place?.foodKind || !isValidFoodKind(place.foodKind)) return null;
  return FOOD_PROFILES[place.foodKind];
}

// 核算单季（96 步）全图所有安全食源的理论饥饿补给产出（不含险地食源），用于验证跨四季生态数学可持续性。
export function estimateSeasonSafeHungerOutput(
  places: ReadonlyArray<{ capacity: number; foodRegrowEveryTicks?: number; hazard?: unknown; foodKind?: FoodKind; foodCycle?: { period: number; open: number } }>,
  season: EcologySeason,
  defaultRegrowTicks: number,
  defaultHungerRelief: number,
  seasonTicks = 96,
): number {
  const legacyMultiplier: Record<EcologySeason, number> = { spring: 1.0, summer: 0.75, autumn: 0.65, winter: 2.0 };
  let totalHunger = 0;
  for (const p of places) {
    if (p.capacity <= 0 || p.hazard) continue;
    const base = p.foodRegrowEveryTicks ?? defaultRegrowTicks;
    if (base <= 0) continue;
    const profile = explicitFoodProfile(p);
    const mult = profile ? profile.seasonMultiplier[season] : legacyMultiplier[season];
    const cadence = Math.max(1, Math.round(base * mult));
    const relief = profile ? profile.hungerRelief : defaultHungerRelief;
    const openRatio = p.foodCycle && p.foodCycle.period > 0
      ? Math.max(0, Math.min(1, p.foodCycle.open / p.foodCycle.period))
      : 1;
    totalHunger += (seasonTicks / cadence) * openRatio * relief;
  }
  return Math.round(totalHunger);
}

// 生命年轮与昼夜生物钟：48 步为一昼夜（匹配 22×9 大森林跨区往返尺度：26 步自由白天 + 6 步午后返巢 + 6 步黄昏 + 10 步黑夜），
// 96 步为一季（刚好 2 天一季），4 × 96 = 384 步为一完整自然年（8 天一年）。
export const DAY_CYCLE_TICKS = 48;
export const DAWN_END_TICK = 6;
export const LATE_AFTERNOON_START_TICK = 26;
export const DUSK_START_TICK = 32;
export const NIGHT_START_TICK = 38;
export const PRE_DAWN_START_TICK = 44;
export const SEASON_CYCLE_TICKS = 96;
export const TICKS_PER_YEAR = SEASON_CYCLE_TICKS * 4;
export type AgeStage = 'fawn' | 'yearling' | 'adult';

export type TimePhase = 'dawn' | 'morning' | 'late_afternoon' | 'dusk' | 'night' | 'pre_dawn';

export type TimeRhythmSnapshot = {
  dayNumber: number;
  stepInDay: number;
  phase: TimePhase;
  phaseLabel: string;
  ticksUntilDusk: number | null;
  ticksUntilNight: number | null;
  ticksUntilDawn: number | null;
  approachingNight: boolean;
  seasonProgress: number;
  ticksUntilNextSeason: number | null;
  nextSeasonLabel: string | null;
  manualOverride: boolean;
  cue: string;
};

const SEASON_ORDER: readonly EcologySeason[] = ['spring', 'summer', 'autumn', 'winter'];
const NEXT_SEASON_ZH: Record<EcologySeason, string> = {
  spring: '盛夏',
  summer: '金秋',
  autumn: '寒冬',
  winter: '春日',
};

export function describeTimeRhythm(
  tick: number,
  env: { daylight: 'day' | 'dusk' | 'night'; season: EcologySeason; manualOverride?: boolean },
): TimeRhythmSnapshot {
  const safeTick = Math.max(0, Math.floor(tick));
  const dayNumber = Math.floor(safeTick / DAY_CYCLE_TICKS) + 1;
  const stepInDay = safeTick % DAY_CYCLE_TICKS;
  const tickInSeason = safeTick % SEASON_CYCLE_TICKS;
  const seasonProgress = Math.round((tickInSeason / SEASON_CYCLE_TICKS) * 100) / 100;
  const manualOverride = Boolean(env.manualOverride);

  if (manualOverride) {
    const phase: TimePhase = env.daylight === 'night' ? 'night' : env.daylight === 'dusk' ? 'dusk' : 'morning';
    const phaseLabel = phase === 'night' ? '深夜' : phase === 'dusk' ? '黄昏暮色' : '日间';
    const cue = phase === 'night'
      ? `第 ${dayNumber} 天·深夜（夜色沉沉）`
      : phase === 'dusk'
        ? `第 ${dayNumber} 天·黄昏暮色（即将入夜）`
        : `第 ${dayNumber} 天·日间（日光充足）`;
    return {
      dayNumber,
      stepInDay,
      phase,
      phaseLabel,
      ticksUntilDusk: null,
      ticksUntilNight: null,
      ticksUntilDawn: null,
      approachingNight: phase === 'dusk',
      seasonProgress,
      ticksUntilNextSeason: null,
      nextSeasonLabel: null,
      manualOverride: true,
      cue,
    };
  }

  let phase: TimePhase;
  let phaseLabel: string;
  let ticksUntilDusk: number | null = null;
  let ticksUntilNight: number | null = null;
  let ticksUntilDawn: number | null = null;
  let baseCue: string;

  if (stepInDay < DAWN_END_TICK) {
    phase = 'dawn';
    phaseLabel = '清晨';
    ticksUntilDusk = DUSK_START_TICK - stepInDay;
    ticksUntilNight = NIGHT_START_TICK - stepInDay;
    baseCue = `第 ${dayNumber} 天·清晨（晨光初露，距黄昏约 ${ticksUntilDusk} 步）`;
  } else if (stepInDay < LATE_AFTERNOON_START_TICK) {
    phase = 'morning';
    phaseLabel = '日间';
    ticksUntilDusk = DUSK_START_TICK - stepInDay;
    ticksUntilNight = NIGHT_START_TICK - stepInDay;
    baseCue = `第 ${dayNumber} 天·日间（日照充足，距黄昏约 ${ticksUntilDusk} 步）`;
  } else if (stepInDay < DUSK_START_TICK) {
    phase = 'late_afternoon';
    phaseLabel = '午后日斜';
    ticksUntilDusk = DUSK_START_TICK - stepInDay;
    ticksUntilNight = NIGHT_START_TICK - stepInDay;
    baseCue = `第 ${dayNumber} 天·午后日斜（太阳西沉，距黄昏 ${ticksUntilDusk} 步、距天黑 ${ticksUntilNight} 步）`;
  } else if (stepInDay < NIGHT_START_TICK) {
    phase = 'dusk';
    phaseLabel = '黄昏暮色';
    ticksUntilDusk = 0;
    ticksUntilNight = NIGHT_START_TICK - stepInDay;
    baseCue = `第 ${dayNumber} 天·黄昏暮色（暮色渐浓，距天黑仅 ${ticksUntilNight} 步）`;
  } else if (stepInDay < PRE_DAWN_START_TICK) {
    phase = 'night';
    phaseLabel = '深夜';
    ticksUntilDawn = DAY_CYCLE_TICKS - stepInDay;
    baseCue = `第 ${dayNumber} 天·深夜（夜色沉沉，距天亮约 ${ticksUntilDawn} 步）`;
  } else {
    phase = 'pre_dawn';
    phaseLabel = '拂晓前';
    ticksUntilDawn = DAY_CYCLE_TICKS - stepInDay;
    baseCue = `第 ${dayNumber} 天·拂晓前（东方微白，再过 ${ticksUntilDawn} 步天亮）`;
  }

  const ticksUntilNextSeason = SEASON_CYCLE_TICKS - tickInSeason;
  const idx = SEASON_ORDER.indexOf(env.season);
  const nextSeasonLabel = NEXT_SEASON_ZH[SEASON_ORDER[idx >= 0 ? idx : 0]!];
  const seasonCue = ticksUntilNextSeason <= 16 ? `；临近${nextSeasonLabel}（约剩 ${ticksUntilNextSeason} 步）` : '';

  return {
    dayNumber,
    stepInDay,
    phase,
    phaseLabel,
    ticksUntilDusk,
    ticksUntilNight,
    ticksUntilDawn,
    approachingNight: phase === 'late_afternoon' || phase === 'dusk',
    seasonProgress,
    ticksUntilNextSeason,
    nextSeasonLabel,
    manualOverride: false,
    cue: baseCue + seasonCue,
  };
}

export type AnnualSnapshot = {
  year: number;
  tickInYear: number;
  yearProgress: number;
  ageStage: AgeStage;
  ageLabel: string;
};

export function describeAnnualCycle(tick: number): AnnualSnapshot {
  const safeTick = Math.max(0, Math.floor(tick));
  const year = Math.floor(safeTick / TICKS_PER_YEAR) + 1;
  const tickInYear = safeTick % TICKS_PER_YEAR;
  const yearProgress = Math.round((tickInYear / TICKS_PER_YEAR) * 100) / 100;
  const ageStage: AgeStage = year <= 1 ? 'fawn' : year === 2 ? 'yearling' : 'adult';
  const ageLabel = year <= 1 ? '林间幼鹿' : year === 2 ? '亚成林鹿' : '健壮林鹿';
  return { year, tickInYear, yearProgress, ageStage, ageLabel };
}
