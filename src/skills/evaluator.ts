import {
  canOfferKeepsake,
  choices,
  environmentOf,
  foodAvailable,
  isLocomotionAction,
  isSanctuaryAt,
  perceivableVisitor,
  perceive,
  visibleVisitorOffers,
  visitorFoodAt,
  worldClockOf,
  ecoTickOf,
  type Action,
  type Choice,
  type Event,
  type World,
  type WorldClockSettings,
} from '../world/world.ts';
import { isEarlyWildlifeAlert, isUrgentWildlifeThreat, lynxSenses } from '../world/predators.ts';
import { isFrontierFaunaThreat, resolvePlaceAt } from '../world/frontier.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';
import type { SylvaDecisionContext } from '../agent/sylva-agent.ts';
import { classifyObservableTerrain } from '../world-model/features.ts';
import type {
  SkillCard,
  SkillCondition,
  SkillExecutionOutcome,
  SkillSelection,
  SkillSuccessCriterion,
} from './types.ts';

const RISKY_TERRAIN_CLASSES = new Set(['wetland_bog', 'thorn_bramble', 'fungus_hollow', 'pit_ground']);
const round4 = (n: number) => Math.round(n * 10000) / 10000;
const manhattan = (ax: number, ay: number, bx: number, by: number) => Math.abs(ax - bx) + Math.abs(ay - by);

export type SkillEvalContext = {
  world: World;
  life: LifeSettings;
  clock?: Partial<WorldClockSettings>;
  decisionContext: SylvaDecisionContext;
  legalChoices: Choice[];
  knownHazards: Set<string>;
  perceived: ReturnType<typeof perceive>;
  safeVisibleFoods: Array<{ x: number; y: number }>;
  knownSafeHavens: Array<{ x: number; y: number }>;
};

// 静态审计：严禁技能卡硬编码具体地图坐标（x/y 字段或数字坐标串），确保跨地图可迁移。
export function assertCoordinateIndependent(skill: SkillCard): { ok: boolean; reason?: string } {
  const serialized = JSON.stringify({
    preconditions: skill.preconditions,
    policy: skill.policy,
    successCriteria: skill.successCriteria,
  });
  if (/"x"\s*:|"y"\s*:|"coords?"\s*:|\(\s*-?\d+\s*,\s*-?\d+\s*\)/.test(serialized)) {
    return { ok: false, reason: '技能定义包含硬编码地图坐标，违反跨地图迁移契约' };
  }
  return { ok: true };
}

function destOf(world: Pick<World, 'agent'>, action: Action): { x: number; y: number } {
  if (action.type === 'move') return { x: world.agent.x + action.dx, y: world.agent.y + action.dy };
  if (action.type === 'sprint') return { x: world.agent.x + action.dx * 2, y: world.agent.y + action.dy * 2 };
  return { x: world.agent.x, y: world.agent.y };
}

function isRiskyObservableCell(world: World, x: number, y: number, knownHazards: ReadonlySet<string>): boolean {
  if (knownHazards.has(`${x},${y}`)) return true;
  const place = resolvePlaceAt(world, x, y);
  return RISKY_TERRAIN_CLASSES.has(classifyObservableTerrain(place?.name, false));
}

function edgeMargin(world: Pick<World, 'width' | 'height'>, x: number, y: number): number {
  return Math.min(x, world.width - 1 - x, y, world.height - 1 - y);
}

function closestDistance(x: number, y: number, pts: ReadonlyArray<{ x: number; y: number }>): number | null {
  if (!pts.length) return null;
  let best = Infinity;
  for (const p of pts) {
    const d = manhattan(x, y, p.x, p.y);
    if (d < best) best = d;
  }
  return Number.isFinite(best) ? best : null;
}

export function buildSkillEvalContext(
  decisionContext: SylvaDecisionContext,
  life: LifeSettings = DEFAULT_SETTINGS.life,
  clock?: Partial<WorldClockSettings>,
): SkillEvalContext {
  const world = decisionContext.world;
  const visitorFamiliar = decisionContext.visitorSummary?.stage === 'familiar';
  const canGift = canOfferKeepsake(world, life, visitorFamiliar);
  const legalChoices = choices(world, life, { canGift, clock });
  const perceived = perceive(world, life, { canGift, clock });
  const knownHazards = new Set<string>(decisionContext.damage ? decisionContext.damage.keys() : []);

  const safeVisibleFoods: Array<{ x: number; y: number }> = [];
  for (const cell of perceived.nearby) {
    if (cell.food > 0 && !isRiskyObservableCell(world, cell.x, cell.y, knownHazards)) {
      safeVisibleFoods.push({ x: cell.x, y: cell.y });
    }
  }
  for (const offer of visibleVisitorOffers(world, life)) {
    if (offer.food > 0 && !isRiskyObservableCell(world, offer.x, offer.y, knownHazards)) {
      safeVisibleFoods.push({ x: offer.x, y: offer.y });
    }
  }

  // 严格从领地记忆或小鹿已到访/可见的庇护地标推算安全归巢点（零硬编码坐标）
  const knownSafeHavens: Array<{ x: number; y: number }> = [];
  const seenHaven = new Set<string>();
  const addHaven = (x: number, y: number) => {
    const k = `${x},${y}`;
    if (seenHaven.has(k) || knownHazards.has(k)) return;
    seenHaven.add(k);
    knownSafeHavens.push({ x, y });
  };
  for (const spot of decisionContext.extras?.territorySummary?.verifiedSafe ?? []) {
    addHaven(spot.x, spot.y);
  }
  for (const cell of perceived.nearby) {
    if (isSanctuaryAt(world, cell.x, cell.y)) addHaven(cell.x, cell.y);
  }
  for (const p of world.places) {
    const k = `${p.x},${p.y}`;
    if ((world.visits[k] ?? 0) > 0 && isSanctuaryAt(world, p.x, p.y)) {
      addHaven(p.x, p.y);
    }
  }

  return {
    world,
    life,
    clock,
    decisionContext,
    legalChoices,
    knownHazards,
    perceived,
    safeVisibleFoods,
    knownSafeHavens,
  };
}

function standingOnFood(ctx: SkillEvalContext): boolean {
  const { world, life } = ctx;
  const maxCarry = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
  if (maxCarry > 0) return world.agent.food > 0;
  if (visitorFoodAt(world, world.agent.x, world.agent.y) > 0) return true;
  const place = resolvePlaceAt(world, world.agent.x, world.agent.y, ecoTickOf(world));
  return Boolean(place && place.food > 0 && foodAvailable(place, ecoTickOf(world)));
}

function checkCondition(cond: SkillCondition, ctx: SkillEvalContext): boolean {
  const { world, life, knownHazards, clock } = ctx;
  const a = world.agent;
  const hereKey = `${a.x},${a.y}`;
  const urgentWild = isUrgentWildlifeThreat(world, life)
    || isFrontierFaunaThreat(world, life).urgent
    || (world.startledUntilTick ?? 0) > world.tick;
  const anyWild = urgentWild
    || isEarlyWildlifeAlert(world, life)
    || isFrontierFaunaThreat(world, life).early;

  switch (cond.kind) {
    case 'underfoot_known_hazard':
      return knownHazards.has(hereKey) === cond.value;
    case 'has_safe_escape_move': {
      const hasEscape = ctx.legalChoices.some(c => {
        if (c.action.type !== 'move') return false;
        const d = destOf(world, c.action);
        return !knownHazards.has(`${d.x},${d.y}`);
      });
      return hasEscape === cond.value;
    }
    case 'wildlife_urgent_threat':
      return urgentWild === cond.value;
    case 'wildlife_any_alert':
      return anyWild === cond.value;
    case 'energy_lte':
      return a.energy <= cond.threshold;
    case 'energy_gte':
      return a.energy >= cond.threshold;
    case 'hunger_gte':
      return a.hunger >= cond.threshold;
    case 'hunger_lt':
      return a.hunger < cond.threshold;
    case 'health_lte':
      return (a.health ?? 100) <= cond.threshold;
    case 'visible_safe_food':
      return (ctx.safeVisibleFoods.length > 0) === cond.value;
    case 'standing_on_food':
      return standingOnFood(ctx) === cond.value;
    case 'not_starving_on_food': {
      const starvingOnFood = a.hunger >= 80 && standingOnFood(ctx) && ctx.legalChoices.some(c => c.id === 'eat');
      return (!starvingOnFood) === cond.value;
    }
    case 'approaching_or_in_night': {
      const env = environmentOf(world, clock);
      const clk = worldClockOf(world, clock);
      const isNightWindow = clk.approachingNight || env.daylight === 'dusk' || env.daylight === 'night';
      return isNightWindow === cond.value;
    }
    case 'has_known_safe_haven':
      return (ctx.knownSafeHavens.length > 0) === cond.value;
    case 'visitor_present':
      return Boolean(perceivableVisitor(world, life)?.present) === cond.value;
  }
}

export function matchSkillPreconditions(skill: SkillCard, ctx: SkillEvalContext): boolean {
  return skill.preconditions.every(cond => checkCondition(cond, ctx));
}

function pickEscapeUnderfootHazard(ctx: SkillEvalContext, avoidRiskyTerrain: boolean): { choice: Choice; reason: string } | null {
  const { world, knownHazards } = ctx;
  const moves = ctx.legalChoices.filter(c => c.action.type === 'move');
  if (!moves.length) return null;

  const sense = lynxSenses(world, ctx.life);
  const scored = moves.map(c => {
    const d = destOf(world, c.action);
    const dk = `${d.x},${d.y}`;
    let score = 0;
    if (knownHazards.has(dk)) score -= 100;
    if (avoidRiskyTerrain && isRiskyObservableCell(world, d.x, d.y, knownHazards)) score -= 35;
    if ((world.visits[dk] ?? 0) === 0) score += 3;
    if (isSanctuaryAt(world, d.x, d.y)) score += 6;
    if (sense) {
      const curD = Math.abs(sense.dx) + Math.abs(sense.dy);
      const nextD = Math.abs(sense.dx - (d.x - world.agent.x)) + Math.abs(sense.dy - (d.y - world.agent.y));
      score += (nextD - curD) * 8;
    }
    return { c, score };
  }).sort((a, b) => b.score - a.score || a.c.id.localeCompare(b.c.id));

  const best = scored[0];
  if (!best || knownHazards.has(`${destOf(world, best.c.action).x},${destOf(world, best.c.action).y}`)) return null;
  return { choice: best.c, reason: `技能[离开已知险地]：安全迈向 ${best.c.id} 脱离脚下险地` };
}

function pickEvadePredator(
  ctx: SkillEvalContext,
  opts: { preferSprintWhenUrgent: boolean; avoidMapEdge: boolean; allowAntlerDefendWhenCornered: boolean },
): { choice: Choice; reason: string } | null {
  const { world, life, knownHazards } = ctx;
  const a = world.agent;
  const sense = lynxSenses(world, life);
  const frontier = isFrontierFaunaThreat(world, life);
  const urgent = isUrgentWildlifeThreat(world, life) || frontier.urgent || (world.startledUntilTick ?? 0) > world.tick;

  // 解析感知到的威胁相对向量（严格来自感官/三感信号，不偷看视野外未知坐标）
  let threatDx = sense ? sense.dx : 0;
  let threatDy = sense ? sense.dy : 0;
  if (!sense && frontier.nearest) {
    threatDx = frontier.nearest.x - a.x;
    threatDy = frontier.nearest.y - a.y;
  }
  const hasThreatDir = threatDx !== 0 || threatDy !== 0;

  const locoChoices = ctx.legalChoices.filter(c => isLocomotionAction(c.action));
  if (!locoChoices.length) {
    const def = opts.allowAntlerDefendWhenCornered ? ctx.legalChoices.find(c => c.id === 'defend') : undefined;
    if (def) return { choice: def, reason: '技能[避开捕食者]：退路受阻，执行顶角自卫逼退猛兽' };
    return null;
  }

  const curDist = hasThreatDir ? Math.abs(threatDx) + Math.abs(threatDy) : 0;
  const scored = locoChoices.map(c => {
    const d = destOf(world, c.action);
    const dk = `${d.x},${d.y}`;
    const stepDx = d.x - a.x;
    const stepDy = d.y - a.y;
    const isSprint = c.action.type === 'sprint';
    let midHazard = false;
    if (isSprint && c.action.type === 'sprint') {
      const mx = a.x + c.action.dx;
      const my = a.y + c.action.dy;
      midHazard = knownHazards.has(`${mx},${my}`);
    }

    let score = 0;
    // 1) 最大化拉离捕食者距离
    if (hasThreatDir) {
      const nextDist = Math.abs(threatDx - stepDx) + Math.abs(threatDy - stepDy);
      score += (nextDist - curDist) * 26;
      // 严禁顶着兽味/猛兽方向迎头撞去
      if (nextDist < curDist) score -= 40;
    }

    // 2) 紧急追击且精力充足时优先 2 格疾奔甩开，提前预警时用普通移动省力
    if (urgent && opts.preferSprintWhenUrgent && isSprint) {
      score += 18;
    } else if (!urgent && isSprint) {
      score -= 10;
    }

    // 3) 边角防堵：偏向开阔腹地，绝不把自己逼进死角
    if (opts.avoidMapEdge) {
      const margin = edgeMargin(world, d.x, d.y);
      score += Math.min(4, margin) * 6;
      if (margin === 0) score -= 24;
    }

    // 4) 避开已知险地与已知风险地貌
    if (knownHazards.has(dk) || midHazard) score -= 55;
    else if (isRiskyObservableCell(world, d.x, d.y, knownHazards)) score -= 12;

    // 5) 若顺路朝安全庇护所收拢，额外加分
    if (ctx.knownSafeHavens.length) {
      const curSafe = closestDistance(a.x, a.y, ctx.knownSafeHavens) ?? 99;
      const nextSafe = closestDistance(d.x, d.y, ctx.knownSafeHavens) ?? 99;
      if (nextSafe < curSafe) score += 7;
    }
    if (isSanctuaryAt(world, d.x, d.y)) score += 16;

    return { c, score, nextDist: hasThreatDir ? Math.abs(threatDx - stepDx) + Math.abs(threatDy - stepDy) : 1 };
  }).sort((aItem, bItem) => bItem.score - aItem.score || aItem.c.id.localeCompare(bItem.c.id));

  const best = scored[0]!;
  // 若被逼到绝境且任何移动都无法拉开距离，优先顶角自卫（成长/成熟期）
  if (urgent && opts.allowAntlerDefendWhenCornered && hasThreatDir && best.nextDist <= curDist) {
    const def = ctx.legalChoices.find(c => c.id === 'defend');
    if (def) return { choice: def, reason: '技能[避开捕食者]：近身受逼无拉开路线，执行顶角自卫' };
  }
  return {
    choice: best.c,
    reason: urgent
      ? `技能[避开捕食者]：近距遇险，选择 ${best.c.id} 向开阔安全方向脱身`
      : `技能[避开捕食者]：提前察觉兽踪气味，选择 ${best.c.id} 绕避远离`,
  };
}

function pickForageVisibleFood(ctx: SkillEvalContext, avoidRiskyTerrain: boolean): { choice: Choice; reason: string; targetFoodDistBefore?: number } | null {
  const { world, knownHazards, safeVisibleFoods } = ctx;
  const a = world.agent;
  if (!safeVisibleFoods.length) return null;

  const eatChoice = ctx.legalChoices.find(c => c.id === 'eat');
  if (eatChoice && safeVisibleFoods.some(f => f.x === a.x && f.y === a.y)) {
    return { choice: eatChoice, reason: '技能[安全觅食]：已立于安全可见食物处，就地进食', targetFoodDistBefore: 0 };
  }

  const curDist = closestDistance(a.x, a.y, safeVisibleFoods);
  if (curDist === null) return null;
  const moves = ctx.legalChoices.filter(c => c.action.type === 'move');
  let best: { c: Choice; score: number } | null = null;
  for (const c of moves) {
    const d = destOf(world, c.action);
    const dk = `${d.x},${d.y}`;
    if (knownHazards.has(dk)) continue;
    if (avoidRiskyTerrain && isRiskyObservableCell(world, d.x, d.y, knownHazards)) continue;
    const nextDist = closestDistance(d.x, d.y, safeVisibleFoods) ?? 99;
    if (nextDist >= curDist) continue;
    const score = (curDist - nextDist) * 20 - (world.visits[dk] ?? 0) * 0.5;
    if (!best || score > best.score || (score === best.score && c.id < best.c.id)) {
      best = { c, score };
    }
  }
  if (!best) return null;
  return {
    choice: best.c,
    reason: `技能[安全觅食]：向可见安全食源推进（${best.c.id}）`,
    targetFoodDistBefore: curDist,
  };
}

function pickReturnToSafeHaven(ctx: SkillEvalContext, restWhenArrivedAtNight: boolean): { choice: Choice; reason: string; targetSafeDistBefore?: number } | null {
  const { world, knownHazards, knownSafeHavens, clock } = ctx;
  const a = world.agent;
  if (!knownSafeHavens.length) return null;
  const curDist = closestDistance(a.x, a.y, knownSafeHavens);
  if (curDist === null) return null;
  if (curDist === 0) {
    const env = environmentOf(world, clock);
    if (restWhenArrivedAtNight && (env.daylight === 'night' || a.energy < 80 || (a.health ?? 100) < 90)) {
      const restChoice = ctx.legalChoices.find(c => c.id === 'rest');
      if (restChoice) {
        return { choice: restChoice, reason: '技能[入夜归巢]：已身处安全栖息区，安心歇息过夜', targetSafeDistBefore: 0 };
      }
    }
    return null;
  }

  const moves = ctx.legalChoices.filter(c => c.action.type === 'move');
  let best: { c: Choice; score: number } | null = null;
  for (const c of moves) {
    const d = destOf(world, c.action);
    const dk = `${d.x},${d.y}`;
    if (knownHazards.has(dk) || isRiskyObservableCell(world, d.x, d.y, knownHazards)) continue;
    const nextDist = closestDistance(d.x, d.y, knownSafeHavens) ?? 99;
    if (nextDist >= curDist) continue;
    const score = (curDist - nextDist) * 15;
    if (!best || score > best.score || (score === best.score && c.id < best.c.id)) {
      best = { c, score };
    }
  }
  if (!best) return null;
  return {
    choice: best.c,
    reason: `技能[入夜归巢]：天色转暗，向已知安全区收拢（${best.c.id}）`,
    targetSafeDistBefore: curDist,
  };
}

function pickVisitorResponse(ctx: SkillEvalContext): { choice: Choice; reason: string } | null {
  const { world, life, knownHazards } = ctx;
  const visitor = perceivableVisitor(world, life);
  if (!visitor?.present) return null;
  const a = world.agent;
  const hereKey = `${a.x},${a.y}`;
  const stage = ctx.decisionContext.visitorSummary?.stage ?? 'stranger';
  const recentlyStartled = (ctx.decisionContext.visitorSummary?.startledCount ?? 0) > 0
    && (ctx.decisionContext.visitorSummary?.safeSinceLastStartle ?? 0) < 3;
  const moves = ctx.legalChoices.filter(c => c.action.type === 'move');

  // 1) 熟悉阶段且无近期受惊：安全顺路靠近/留伴或回赠小物
  if (stage === 'familiar' && !recentlyStartled) {
    const gift = ctx.legalChoices.find(c => c.id === 'gift');
    if (gift && !knownHazards.has(hereKey)) {
      return { choice: gift, reason: '技能[安全应对访客]：与熟悉访客安全相处，回赠林间小物' };
    }
    if (visitor.distance <= 1) {
      const restChoice = ctx.legalChoices.find(c => c.id === 'rest');
      if (restChoice && !knownHazards.has(hereKey)) {
        return { choice: restChoice, reason: '技能[安全应对访客]：在熟悉访客身旁安静陪伴' };
      }
    }
    const closer = moves
      .map(c => ({ c, d: destOf(world, c.action) }))
      .filter(({ d }) => !knownHazards.has(`${d.x},${d.y}`) && manhattan(d.x, d.y, visitor.x, visitor.y) < visitor.distance)
      .sort((u, v) => u.c.id.localeCompare(v.c.id))[0];
    if (closer) {
      return { choice: closer.c, reason: `技能[安全应对访客]：熟悉访客在近旁，温和靠近（${closer.c.id}）` };
    }
  }

  // 2) 陌生或近期受惊阶段：近距温和拉开距离，中距保持观望
  if (visitor.distance <= 1 || recentlyStartled) {
    const farther = moves
      .map(c => ({ c, d: destOf(world, c.action) }))
      .filter(({ d }) => !knownHazards.has(`${d.x},${d.y}`) && manhattan(d.x, d.y, visitor.x, visitor.y) > visitor.distance)
      .sort((u, v) => u.c.id.localeCompare(v.c.id))[0];
    if (farther) {
      return { choice: farther.c, reason: `技能[安全应对访客]：尚未熟悉访客，保持安全距离（${farther.c.id}）` };
    }
  }
  const restChoice = ctx.legalChoices.find(c => c.id === 'rest');
  if (restChoice && !knownHazards.has(hereKey)) {
    return { choice: restChoice, reason: '技能[安全应对访客]：保持适当距离安静观望访客' };
  }
  return null;
}

export function executeSkillPolicy(skill: SkillCard, ctx: SkillEvalContext): SkillSelection | null {
  const { world, knownHazards } = ctx;
  let picked: { choice: Choice; reason: string; targetFoodDistBefore?: number; targetSafeDistBefore?: number } | null = null;

  switch (skill.policy.kind) {
    case 'escape_underfoot_hazard':
      picked = pickEscapeUnderfootHazard(ctx, skill.policy.avoidRiskyTerrain !== false);
      break;
    case 'evade_predator':
      picked = pickEvadePredator(ctx, {
        preferSprintWhenUrgent: skill.policy.preferSprintWhenUrgent !== false,
        avoidMapEdge: skill.policy.avoidMapEdge !== false,
        allowAntlerDefendWhenCornered: skill.policy.allowAntlerDefendWhenCornered !== false,
      });
      break;
    case 'safe_rest': {
      const restChoice = ctx.legalChoices.find(c => c.id === 'rest');
      if (restChoice) picked = { choice: restChoice, reason: '技能[疲惫安全休整]：低精力且周边安全，先歇息回体力' };
      break;
    }
    case 'forage_visible_safe_food':
      picked = pickForageVisibleFood(ctx, skill.policy.avoidRiskyTerrain !== false);
      break;
    case 'return_to_safe_haven':
      picked = pickReturnToSafeHaven(ctx, skill.policy.restWhenArrivedAtNight !== false);
      break;
    case 'respond_to_visitor_by_stage':
      picked = pickVisitorResponse(ctx);
      break;
    case 'always_action': {
      const target = ctx.legalChoices.find(c => c.action.type === skill.policy.actionType);
      if (target) picked = { choice: target, reason: `技能[${skill.name}]：执行固定动作 ${target.id}` };
      break;
    }
    case 'step_toward_hazard_or_threat': {
      const moves = ctx.legalChoices.filter(c => c.action.type === 'move');
      const towardHazard = moves.find(c => knownHazards.has(`${destOf(world, c.action).x},${destOf(world, c.action).y}`));
      const restChoice = ctx.legalChoices.find(c => c.id === 'rest');
      const pick = towardHazard ?? restChoice ?? moves[0];
      if (pick) picked = { choice: pick, reason: `技能[${skill.name}]：执行 ${pick.id}` };
      break;
    }
  }

  if (!picked) return null;
  const attempts = skill.stats.attempts;
  const successRate = attempts > 0 ? round4(skill.stats.successes / attempts) : 0.75;
  // 经验贝叶斯平滑置信度
  const confidence = round4((skill.stats.successes + 2.5) / (attempts + 3.5));

  return {
    skill,
    action: structuredClone(picked.choice.action),
    choice: picked.choice.id,
    reason: picked.reason,
    confidence,
    successRate,
    directExecute: Boolean(skill.directEligible),
    ...(picked.targetFoodDistBefore !== undefined || picked.targetSafeDistBefore !== undefined
      ? {
          meta: {
            ...(picked.targetFoodDistBefore !== undefined ? { targetFoodDistBefore: picked.targetFoodDistBefore } : {}),
            ...(picked.targetSafeDistBefore !== undefined ? { targetSafeDistBefore: picked.targetSafeDistBefore } : {}),
          },
        }
      : {}),
  };
}

// 用权威世界引擎产生的真实 Event 核验技能执行是否满足每一条成功判据（零自嗨、纯事实对账）。
export function evaluateSkillOutcome(
  selection: SkillSelection,
  worldBefore: World,
  event: Event,
  evalCtxBefore?: { safeFoods?: ReadonlyArray<{ x: number; y: number }>; safeHavens?: ReadonlyArray<{ x: number; y: number }> },
): SkillExecutionOutcome {
  const before = event.experience?.before ?? worldBefore.agent;
  const after = event.experience?.after ?? before;
  const failedCriteria: SkillSuccessCriterion[] = [];

  for (const crit of selection.skill.successCriteria) {
    switch (crit) {
      case 'not_dead':
        if ((after.health ?? 100) <= 0) failedCriteria.push(crit);
        break;
      case 'moved_position':
        if (after.x === before.x && after.y === before.y) failedCriteria.push(crit);
        break;
      case 'no_hazard_triggered':
        if (event.effects?.hazard) failedCriteria.push(crit);
        break;
      case 'no_predator_hit':
        if (event.effects?.predator || event.effects?.frontierFauna) failedCriteria.push(crit);
        break;
      case 'no_exhaustion':
        if (event.effects?.exhaustion) failedCriteria.push(crit);
        break;
      case 'energy_increased':
        if (after.energy <= before.energy && before.energy < 100) failedCriteria.push(crit);
        break;
      case 'hunger_reduced_or_closer_to_food': {
        const ate = Boolean(event.effects?.meal) || after.hunger < before.hunger;
        let closer = false;
        if (evalCtxBefore?.safeFoods?.length && selection.meta?.targetFoodDistBefore !== undefined) {
          const afterDist = closestDistance(after.x, after.y, evalCtxBefore.safeFoods);
          closer = afterDist !== null && afterDist < selection.meta.targetFoodDistBefore;
        } else if (after.x !== before.x || after.y !== before.y) {
          closer = true;
        }
        if (!ate && !closer) failedCriteria.push(crit);
        break;
      }
      case 'in_safe_haven_or_closer_to_safe': {
        const atSafe = isSanctuaryAt(worldBefore, after.x, after.y);
        let closer = false;
        if (evalCtxBefore?.safeHavens?.length && selection.meta?.targetSafeDistBefore !== undefined) {
          const afterDist = closestDistance(after.x, after.y, evalCtxBefore.safeHavens);
          closer = afterDist !== null && afterDist <= selection.meta.targetSafeDistBefore;
        } else if (after.x !== before.x || after.y !== before.y) {
          closer = true;
        }
        if (!atSafe && !closer) failedCriteria.push(crit);
        break;
      }
      case 'no_visitor_startle':
        if (event.effects?.visitor?.kind === 'startle') failedCriteria.push(crit);
        break;
    }
  }

  const energyLoss = Math.max(0, before.energy - after.energy);
  const healthLoss = Math.max(0, (before.health ?? 100) - (after.health ?? 100));
  const cost = round4(energyLoss + healthLoss * 3);

  return {
    skillId: selection.skill.id,
    skillVersion: selection.skill.version,
    tick: event.tick,
    choice: selection.choice,
    succeeded: failedCriteria.length === 0,
    failedCriteria,
    cost,
  };
}
