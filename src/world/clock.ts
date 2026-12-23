// V4.0 独立世界历法时钟、24 节气与体感温度领域模块（纯数据与纯函数，零外部副作用）：
// - 唯一时间真相源：worldTimeMinutes（世界模拟分钟，默认第 1 年春季第 1 天 06:30 起算）；
// - 实机 3D 由真实秒表按 realSecondsPerGameDay 持续推进，离线 Mind-RSI 与单测按 minutesPerEvalStep 确定性推进；
// - 对观察者/3D 渲染提供完整历法、24 节气、365 日映射、连续太阳高度角与气温；
// - 对小鹿仅提供纯粹的视觉光影、体感冷暖与空气趋势描述，绝不注入反常识的数字倒计时。

import type { EcologySeason, TimePhase } from './ecology.ts';

export const MINUTES_PER_HOUR = 60;
export const MINUTES_PER_DAY = 24 * 60; // 1440
export const DEFAULT_START_MINUTE = 6 * 60 + 30; // 06:30 清晨开局
export const ECO_STEP_MINUTES = 30; // 生态再生/植物休养的基础时间粒度（30 游戏分钟 = 1 生态刻度）
export const FREEZING_TEMP_C = 0;
export const LIGHT_SLEEP_TIME_MULTIPLIER = 3; // 夜间非安全区但无危静卧的轻眠流速倍率（遇山猫三感异动立即惊醒）

// V5.1 时钟驱动生理代谢与月龄成长常数（与模型响应速度彻底解耦）：
// - 清醒基础代谢：每 20 游戏分钟 +1 饥饿（3 点/游戏小时，白天 13 小时约 +39）；
// - 安全区夜间安眠反刍：每 90 游戏分钟 +1 饥饿（11 小时约 +7）；
// - 林间草窝浅眠：每 45 游戏分钟 +1 饥饿（11 小时约 +14）；
// - 普通移动/探索/休息 +0 饥饿，仅疾奔/顶角等剧烈发力额外 +1 饥饿；
//   全天 24 小时总消耗约 50~65 饥饿，对应野生鹿早中晚 3 顿（寒冬/高耗日 4 顿）真实节律。
export const AWAKE_HUNGER_INTERVAL_MINUTES = 20;
export const SANCTUARY_SLEEP_HUNGER_INTERVAL_MINUTES = 90;
export const LIGHT_SLEEP_HUNGER_INTERVAL_MINUTES = 45;
export const EXERTION_EXTRA_HUNGER = 1;
export const YEARLING_MONTH_FRACTION = 10 / 12; // 10 月龄：度过首个寒冬于次春长出初生短角
export const STAG_MONTH_FRACTION = 18 / 12;     // 18 月龄：第 2 年秋末鹿角骨化分叉成熟
export const GROWTH_FULL_HUNGER_MAX = 65;
export const GROWTH_STUNTED_HUNGER_AT = 85;
export const GROWTH_FULL_HEALTH_MIN = 60;
export const GROWTH_STUNTED_HEALTH_BELOW = 40;

export type ClockWeather = 'clear' | 'rain' | 'snow';
export type ClockWind = 'west' | 'north' | 'east' | 'south';
export type ClockDaylight = 'day' | 'dusk' | 'night';

export type WorldClockSettings = {
  realSecondsPerGameDay: number;
  daysPerSeason: number;
  sleepTimeMultiplier: number;
  minutesPerEvalStep: number;
};

export const DEFAULT_WORLD_CLOCK_SETTINGS: WorldClockSettings = {
  realSecondsPerGameDay: 600,
  daysPerSeason: 6,
  sleepTimeMultiplier: 6,
  minutesPerEvalStep: 30,
};

export type GrowthProgressSnapshot = {
  stage: 'fawn' | 'yearling' | 'stag';
  stageLabel: string;
  growthDays: number;
  ageMonths: number;
  nextStage: 'yearling' | 'stag' | null;
  nextStageDays: number | null;
  progressPct: number;
  growthRate: number;
  nutritionStatus: 'thriving' | 'slowed' | 'stunted';
  nutritionLabel: string;
};

export function growthRateForBody(hunger: number, health: number): number {
  if (hunger >= GROWTH_STUNTED_HUNGER_AT || health < GROWTH_STUNTED_HEALTH_BELOW) return 0;
  if (hunger >= GROWTH_FULL_HUNGER_MAX || health < GROWTH_FULL_HEALTH_MIN) return 0.5;
  return 1;
}

export function growthMilestones(clock?: Partial<WorldClockSettings>): {
  daysPerYear: number;
  yearlingDays: number;
  stagDays: number;
} {
  const cfg = sanitizeClockSettings(clock);
  const daysPerYear = cfg.daysPerSeason * 4;
  return {
    daysPerYear,
    yearlingDays: Math.round(daysPerYear * YEARLING_MONTH_FRACTION * 100) / 100,
    stagDays: Math.round(daysPerYear * STAG_MONTH_FRACTION * 100) / 100,
  };
}

export function growthStageFromDays(
  growthDays: number,
  clock?: Partial<WorldClockSettings>,
): 'fawn' | 'yearling' | 'stag' {
  const safeDays = Number.isFinite(growthDays) && growthDays > 0 ? growthDays : 0;
  const { yearlingDays, stagDays } = growthMilestones(clock);
  if (safeDays >= stagDays) return 'stag';
  if (safeDays >= yearlingDays) return 'yearling';
  return 'fawn';
}

export function describeGrowthProgress(
  growthDays: number,
  hunger: number,
  health: number,
  clock?: Partial<WorldClockSettings>,
): GrowthProgressSnapshot {
  const safeDays = Math.round(Math.max(0, Number.isFinite(growthDays) ? growthDays : 0) * 100) / 100;
  const { daysPerYear, yearlingDays, stagDays } = growthMilestones(clock);
  const stage = growthStageFromDays(safeDays, clock);
  const stageLabel = stage === 'fawn' ? '林间幼鹿' : stage === 'yearling' ? '一岁成长鹿' : '成熟公鹿';
  const ageMonths = Math.round((safeDays / Math.max(1, daysPerYear)) * 12 * 10) / 10;
  const nextStage = stage === 'fawn' ? 'yearling' : stage === 'yearling' ? 'stag' : null;
  const nextStageDays = stage === 'fawn' ? yearlingDays : stage === 'yearling' ? stagDays : null;
  const progressPct = stage === 'fawn'
    ? Math.min(100, Math.round((safeDays / Math.max(0.01, yearlingDays)) * 100))
    : stage === 'yearling'
      ? Math.min(100, Math.round(((safeDays - yearlingDays) / Math.max(0.01, stagDays - yearlingDays)) * 100))
      : 100;
  const growthRate = growthRateForBody(hunger, health);
  const nutritionStatus = growthRate >= 1 ? 'thriving' : growthRate > 0 ? 'slowed' : 'stunted';
  const nutritionLabel = nutritionStatus === 'thriving'
    ? '营养充沛·正常发育'
    : nutritionStatus === 'slowed'
      ? '略饿或有伤·发育放缓'
      : '极饿或重伤·发育停滞';
  return {
    stage,
    stageLabel,
    growthDays: safeDays,
    ageMonths,
    nextStage,
    nextStageDays,
    progressPct,
    growthRate,
    nutritionStatus,
    nutritionLabel,
  };
}

export type WorldClockSnapshot = {
  worldTimeMinutes: number;
  year: number;
  season: EcologySeason;
  seasonLabel: string;
  dayInSeason: number;
  daysPerSeason: number;
  dayOfYear: number;
  daysPerYear: number;
  calendarDay365: number;
  solarTerm: string;
  hour: number;
  minute: number;
  timeText: string;
  hourOfDay: number;
  sunriseHour: number;
  sunsetHour: number;
  solarElevation: number;
  daylight: ClockDaylight;
  phase: TimePhase;
  phaseLabel: string;
  approachingNight: boolean;
  ambientTempC: number;
  feltTempC: number;
  manualOverride: boolean;
};

export type SensoryEnvironmentCues = {
  light: string;
  temperatureC: number;
  temperature: string;
  trend: string;
};

const SEASONS: readonly EcologySeason[] = ['spring', 'summer', 'autumn', 'winter'];
const SEASON_LABELS: Record<EcologySeason, string> = {
  spring: '春日',
  summer: '盛夏',
  autumn: '金秋',
  winter: '寒冬',
};
const SOLAR_TERMS: readonly string[] = [
  '立春', '雨水', '惊蛰', '春分', '清明', '谷雨',
  '立夏', '小满', '芒种', '夏至', '小暑', '大暑',
  '立秋', '处暑', '白露', '秋分', '寒露', '霜降',
  '立冬', '小雪', '大雪', '冬至', '小寒', '大寒',
];

// 四季昼长自然漂移（中纬度温带森林：夏长冬短）
const SEASON_SUN_HOURS: Record<EcologySeason, { sunrise: number; lateAfternoon: number; duskStart: number; nightStart: number }> = {
  spring: { sunrise: 6.0, lateAfternoon: 15.5, duskStart: 17.5, nightStart: 19.0 },
  summer: { sunrise: 5.0, lateAfternoon: 16.5, duskStart: 18.5, nightStart: 20.0 },
  autumn: { sunrise: 6.5, lateAfternoon: 15.0, duskStart: 17.0, nightStart: 18.5 },
  winter: { sunrise: 7.5, lateAfternoon: 14.0, duskStart: 16.0, nightStart: 17.5 },
};

const WIND_CYCLE: readonly ClockWind[] = ['west', 'north', 'east', 'south'];

export function sanitizeClockSettings(input?: Partial<WorldClockSettings>): WorldClockSettings {
  const base = DEFAULT_WORLD_CLOCK_SETTINGS;
  return {
    realSecondsPerGameDay: typeof input?.realSecondsPerGameDay === 'number' && Number.isFinite(input.realSecondsPerGameDay) && input.realSecondsPerGameDay >= 10
      ? input.realSecondsPerGameDay
      : base.realSecondsPerGameDay,
    daysPerSeason: typeof input?.daysPerSeason === 'number' && Number.isSafeInteger(input.daysPerSeason) && input.daysPerSeason >= 1
      ? input.daysPerSeason
      : base.daysPerSeason,
    sleepTimeMultiplier: typeof input?.sleepTimeMultiplier === 'number' && Number.isFinite(input.sleepTimeMultiplier) && input.sleepTimeMultiplier >= 1
      ? input.sleepTimeMultiplier
      : base.sleepTimeMultiplier,
    minutesPerEvalStep: typeof input?.minutesPerEvalStep === 'number' && Number.isFinite(input.minutesPerEvalStep) && input.minutesPerEvalStep >= 1
      ? input.minutesPerEvalStep
      : base.minutesPerEvalStep,
  };
}

export function normalizeWorldMinutes(minutes: number): number {
  if (!Number.isFinite(minutes) || minutes < 0) return DEFAULT_START_MINUTE;
  return Math.round(minutes * 100) / 100;
}

// 由连续世界时间推导自然季节、天气与风向（零随机抖动，完全确定可复现）
export function clockSeasonAt(worldTimeMinutes: number, settings: Partial<WorldClockSettings> = {}): EcologySeason {
  const cfg = sanitizeClockSettings(settings);
  const totalDays = Math.floor(Math.max(0, worldTimeMinutes) / MINUTES_PER_DAY);
  const daysPerYear = cfg.daysPerSeason * 4;
  const dayOfYear = ((totalDays % daysPerYear) + daysPerYear) % daysPerYear;
  return SEASONS[Math.floor(dayOfYear / cfg.daysPerSeason)] ?? 'spring';
}

export function clockWeatherAt(worldTimeMinutes: number, season: EcologySeason): ClockWeather {
  // 以约 18 游戏小时为一个气象窗口，自然交替晴朗与雨雪（晴占 ~72%，雨雪占 ~28%）
  const slot = Math.floor(Math.max(0, worldTimeMinutes) / (18 * MINUTES_PER_HOUR));
  const phase = ((slot * 7 + 3) % 11 + 11) % 11;
  if (phase < 8) return 'clear';
  return season === 'winter' ? 'snow' : 'rain';
}

export function clockWindAt(worldTimeMinutes: number): ClockWind {
  // 每半个游戏日（12 小时）风向平缓轮转
  const slot = Math.floor(Math.max(0, worldTimeMinutes) / (12 * MINUTES_PER_HOUR));
  return WIND_CYCLE[((slot % WIND_CYCLE.length) + WIND_CYCLE.length) % WIND_CYCLE.length] ?? 'west';
}

export function clockDaylightAt(worldTimeMinutes: number, season: EcologySeason): ClockDaylight {
  const minuteOfDay = ((worldTimeMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  const hourOfDay = minuteOfDay / MINUTES_PER_HOUR;
  const sun = SEASON_SUN_HOURS[season];
  if (hourOfDay < sun.sunrise - 0.5 || hourOfDay >= sun.nightStart) return 'night';
  if (hourOfDay < sun.sunrise + 0.5 || hourOfDay >= sun.duskStart) return 'dusk';
  return 'day';
}

export function solarElevationAt(hourOfDay: number, season: EcologySeason): number {
  const sun = SEASON_SUN_HOURS[season];
  const sunrise = sun.sunrise;
  const sunset = sun.nightStart - 0.5;
  const noon = (sunrise + sunset) / 2;
  const halfDay = Math.max(2, (sunset - sunrise) / 2);
  let elev: number;
  if (hourOfDay >= sunrise && hourOfDay <= sunset) {
    const x = ((hourOfDay - noon) / halfDay) * (Math.PI / 2);
    const seasonPeak = season === 'summer' ? 1.0 : season === 'winter' ? 0.72 : 0.88;
    elev = Math.cos(x) * seasonPeak;
  } else {
    // 夜间平滑沉至地平线下（-1.0 ~ 0.0）
    const nightSpan = 24 - (sunset - sunrise);
    const afterSunset = hourOfDay > sunset ? hourOfDay - sunset : (24 - sunset) + hourOfDay;
    const frac = Math.max(0, Math.min(1, afterSunset / Math.max(2, nightSpan)));
    elev = -Math.sin(frac * Math.PI);
  }
  return Math.round(Math.max(-1, Math.min(1, elev)) * 1000) / 1000;
}

// 真实温带森林气温物理模型（纯函数）：
// 年内平滑基温（春渐暖 13°C -> 夏峰 24°C -> 秋渐凉 13°C -> 冬谷 -4°C）
// + 日内温差（凌晨 05:00 -5°C，午后 14:00 +6°C）
// + 天气湿冷修正 + 庇护微气候保暖（天然安全区 +5°C，小屋熄灯 +5°C，小屋暖灯 +9°C）。
export function computeTemperatureC(params: {
  yearProgress: number;
  hourOfDay: number;
  weather: ClockWeather;
  shelterKind?: 'none' | 'natural' | 'cottage' | 'cottage_lamp';
  manualSeason?: EcologySeason;
}): { ambientTempC: number; feltTempC: number } {
  const { hourOfDay, weather, shelterKind = 'none', manualSeason } = params;
  // 若手动覆盖了季节，则使用该季节代表性年内相位，保证手动调冬/夏温度立即可信
  const seasonYearFrac = manualSeason
    ? (manualSeason === 'spring' ? 0.14 : manualSeason === 'summer' ? 0.38 : manualSeason === 'autumn' ? 0.64 : 0.88)
    : params.yearProgress;
  // 正弦年温曲线：立春早春≈+5°C，春分/秋分≈+12.5°C，夏至≈+24°C，冬至≈+1°C（寒夜 -5°C，雪夜 -11°C）
  const seasonalBase = 12.5 + 11.5 * Math.sin((seasonYearFrac - 0.125) * 2 * Math.PI);
  // 日内温差：14:00 最暖(+5.5°C)，02:00 最冷(-5.5°C)
  const diurnal = 5.5 * Math.cos(((hourOfDay - 14) / 24) * 2 * Math.PI);
  const weatherOffset = weather === 'snow' ? -6 : weather === 'rain' ? -3 : (hourOfDay >= 9 && hourOfDay <= 16 ? 1 : 0);
  const ambientRaw = seasonalBase + diurnal + weatherOffset;
  const shelterOffset = shelterKind === 'cottage_lamp'
    ? 9
    : shelterKind === 'cottage' || shelterKind === 'natural'
      ? 5
      : 0;
  // 盛夏正午在阴凉避风安全区/小屋内略感凉爽而不闷热
  const effectiveShelterOffset = ambientRaw >= 25 && shelterOffset > 0 ? -2 : shelterOffset;
  const ambientTempC = Math.round(ambientRaw);
  const feltTempC = Math.round(ambientRaw + effectiveShelterOffset);
  return { ambientTempC, feltTempC };
}

export function describeWorldClock(
  worldTimeMinutes: number,
  options: {
    clock?: Partial<WorldClockSettings>;
    season?: EcologySeason;
    daylight?: ClockDaylight;
    weather?: ClockWeather;
    manualOverride?: boolean;
    shelterKind?: 'none' | 'natural' | 'cottage' | 'cottage_lamp';
  } = {},
): WorldClockSnapshot {
  const cfg = sanitizeClockSettings(options.clock);
  const safeMinutes = Math.max(0, Number.isFinite(worldTimeMinutes) ? worldTimeMinutes : DEFAULT_START_MINUTE);
  const totalDays = Math.floor(safeMinutes / MINUTES_PER_DAY);
  const daysPerYear = cfg.daysPerSeason * 4;
  const year = Math.floor(totalDays / daysPerYear) + 1;
  const dayOfYear = ((totalDays % daysPerYear) + daysPerYear) % daysPerYear;
  const seasonIdx = Math.floor(dayOfYear / cfg.daysPerSeason);
  const naturalSeason = SEASONS[seasonIdx] ?? 'spring';
  const manualOverride = Boolean(options.manualOverride);
  const season = manualOverride && options.season ? options.season : (options.season ?? naturalSeason);
  const dayInSeason = (dayOfYear % cfg.daysPerSeason) + 1;
  const yearProgress = (dayOfYear + (safeMinutes % MINUTES_PER_DAY) / MINUTES_PER_DAY) / daysPerYear;
  const calendarDay365 = Math.min(365, Math.floor((dayOfYear / daysPerYear) * 365) + 1);
  const solarTermIdx = Math.floor((dayOfYear / daysPerYear) * SOLAR_TERMS.length) % SOLAR_TERMS.length;
  const solarTerm = SOLAR_TERMS[solarTermIdx] ?? '立春';

  const minuteOfDay = ((safeMinutes % MINUTES_PER_DAY) + MINUTES_PER_DAY) % MINUTES_PER_DAY;
  let hourOfDay = minuteOfDay / MINUTES_PER_HOUR;
  const sun = SEASON_SUN_HOURS[season];

  // 手动锁天色时，给太阳高度角和温度提供与锁定天色一致的代表性时刻
  let daylight: ClockDaylight;
  let phase: TimePhase;
  let phaseLabel: string;
  if (manualOverride && options.daylight) {
    daylight = options.daylight;
    if (daylight === 'night') {
      hourOfDay = 23.0;
      phase = 'night';
      phaseLabel = '深夜';
    } else if (daylight === 'dusk') {
      hourOfDay = sun.duskStart + 0.75;
      phase = 'dusk';
      phaseLabel = '黄昏暮色';
    } else {
      hourOfDay = 11.5;
      phase = 'morning';
      phaseLabel = '日间';
    }
  } else {
    daylight = clockDaylightAt(safeMinutes, season);
    if (hourOfDay >= sun.sunrise - 1.0 && hourOfDay < sun.sunrise + 0.5) {
      phase = 'pre_dawn';
      phaseLabel = '拂晓前';
    } else if (hourOfDay >= sun.sunrise + 0.5 && hourOfDay < sun.sunrise + 3.0) {
      phase = 'dawn';
      phaseLabel = '清晨';
    } else if (hourOfDay >= sun.sunrise + 3.0 && hourOfDay < sun.lateAfternoon) {
      phase = 'morning';
      phaseLabel = '日间';
    } else if (hourOfDay >= sun.lateAfternoon && hourOfDay < sun.duskStart) {
      phase = 'late_afternoon';
      phaseLabel = '午后日斜';
    } else if (hourOfDay >= sun.duskStart && hourOfDay < sun.nightStart) {
      phase = 'dusk';
      phaseLabel = '黄昏暮色';
    } else {
      phase = 'night';
      phaseLabel = '深夜';
    }
  }

  const displayHour = Math.floor(minuteOfDay / MINUTES_PER_HOUR) % 24;
  const displayMinute = Math.floor(minuteOfDay % MINUTES_PER_HOUR);
  const timeText = `${String(displayHour).padStart(2, '0')}:${String(displayMinute).padStart(2, '0')}`;
  const solarElevation = solarElevationAt(hourOfDay, season);
  const weather = options.weather ?? clockWeatherAt(safeMinutes, season);
  const { ambientTempC, feltTempC } = computeTemperatureC({
    yearProgress,
    hourOfDay,
    weather,
    shelterKind: options.shelterKind ?? 'none',
    ...(manualOverride ? { manualSeason: season } : {}),
  });

  return {
    worldTimeMinutes: normalizeWorldMinutes(safeMinutes),
    year,
    season,
    seasonLabel: SEASON_LABELS[season],
    dayInSeason,
    daysPerSeason: cfg.daysPerSeason,
    dayOfYear: dayOfYear + 1,
    daysPerYear,
    calendarDay365,
    solarTerm,
    hour: displayHour,
    minute: displayMinute,
    timeText,
    hourOfDay: Math.round(hourOfDay * 100) / 100,
    sunriseHour: sun.sunrise,
    sunsetHour: sun.nightStart - 0.5,
    solarElevation,
    daylight,
    phase,
    phaseLabel,
    approachingNight: phase === 'late_afternoon' || phase === 'dusk',
    ambientTempC,
    feltTempC,
    manualOverride,
  };
}

// 纯感官时间与温度描述（仅供小鹿 perceive() 与 bodyState 使用，绝不含数字倒计时、天数或钟表时间）
export function describeSensoryEnvironment(
  clock: WorldClockSnapshot,
  weather: ClockWeather,
  shelterKind: 'none' | 'natural' | 'cottage' | 'cottage_lamp' = 'none',
): SensoryEnvironmentCues {
  let light: string;
  switch (clock.phase) {
    case 'pre_dawn':
      light = '东方天际泛起鱼肚白，林间仍是微暗薄雾';
      break;
    case 'dawn':
      light = '晨光斜穿过树冠，草叶带着露水，视野渐明';
      break;
    case 'morning':
      light = weather === 'clear'
        ? '日头高悬林上，林间透亮开阔，远处动静清晰可见'
        : '天色明亮但云雨遮日，视野略受雨雪阻隔';
      break;
    case 'late_afternoon':
      light = '太阳已西斜落向树梢，树影越拉越长，林间光线转暖变暗';
      break;
    case 'dusk':
      light = '落日余晖将尽，暮色四合，树影模糊、视野正在收窄';
      break;
    default:
      light = weather === 'clear'
        ? '夜色沉沉，仅借微弱星月视物，视野大幅收窄'
        : '暗夜夹着雨雪，林间漆黑难辨远处';
      break;
  }

  const t = clock.feltTempC;
  const shelterTag = shelterKind === 'cottage_lamp'
    ? '（暖灯小屋旁挡风暖和）'
    : shelterKind === 'cottage' || shelterKind === 'natural'
      ? '（避风隐蔽处比露天暖和不少）'
      : '';
  const tempWord = t <= -4
    ? `刺骨严寒（约 ${t}°C）`
    : t <= FREEZING_TEMP_C
      ? `寒冷逼人（约 ${t}°C）`
      : t <= 10
        ? `空气偏凉（约 ${t}°C）`
        : t <= 22
          ? `温和舒适（约 ${t}°C）`
          : `暖热闷晒（约 ${t}°C）`;
  const temperature = `${tempWord}${shelterTag}`;

  let trend: string;
  if (clock.phase === 'late_afternoon') {
    trend = '光线渐暗且空气开始转凉，离天黑不远了';
  } else if (clock.phase === 'dusk') {
    trend = '暮色迅速沉下、气温继续走低，马上彻底入夜，山猫将进入活跃期';
  } else if (clock.phase === 'night') {
    trend = shelterKind !== 'none'
      ? '夜色正深，身处避风安全处静卧反刍更省力暖和'
      : '夜色正深，露天寒凉、夜行额外耗精力且山猫活跃';
  } else if (clock.phase === 'pre_dawn') {
    trend = '长夜将尽、微光渐亮，很快就要天明';
  } else if (clock.phase === 'dawn') {
    trend = '新的一天刚开始，日光渐暖，适合外出觅食探索';
  } else {
    trend = clock.feltTempC <= FREEZING_TEMP_C
      ? '虽是白昼但气温偏冷，宜多留意耐寒冬食与避风落脚处'
      : '日照充沛、视野宽阔，适合在林间觅食与探索';
  }

  return {
    light,
    temperatureC: t,
    temperature,
    trend,
  };
}
