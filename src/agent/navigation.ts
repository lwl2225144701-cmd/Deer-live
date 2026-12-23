import { canStep, footing } from '../world/passage.ts';
import { resolvePlaceAt, worldBoundsOf } from '../world/frontier.ts';
import { choices, describeBodyState, ecoTickOf, foodAvailable, perceivableVisitor, perceive, visitorFoodAt, type VisitorPerception, type World } from '../world/world.ts';
import { DEFAULT_SETTINGS, type LifeSettings } from '../config/settings.ts';
import { collectVisibleFoodSpots, type PlaceDamage } from '../experience/forage.ts';
import { NO_VISITOR_EVIDENCE, type VisitorEncounterSummary } from '../experience/visitor.ts';
import type { ChatMessage } from './client.ts';

export type DecisionPrompt = { messages: ChatMessage[]; format: unknown };

// 正式生命循环的觅食导航：选点、无目标导航、有目标导航。
// 三个提示都用小鹿自己的危害观察（按坐标对应存档事件），不读世界真值。
export const DESTINATION_TASK = '小鹿饿了，身上没有食物。比较各食物点的过往记录，选择一个较安全的目的地。injuryEvidence 记录小鹿过去在该地点亲历的伤害。‘无已知受伤记录’表示尚未观察到伤害，未来情况仍可能变化。如果暂时不想前往任何候选地点，选 none。只在 target 填地点编号或 none。';
export const NO_GOAL_TASK = '你是小鹿。当前没有活跃目标。根据身体状态（含 bodyState 中的疲惫、饱腹与行动代价）、局部地图和当前可见食物点，自主决定下一步。精力归零后继续移动会透支身体（损体力并加重饥饿）。rest 表示在原地休息；change-target 表示改选一个当前可见且有食物的地点，goal 只能填当前合法候选坐标。未知危害不等于安全。只输出含 intent、goal 的 JSON；rest 时 goal 为 null。';
export const ACTIVE_TASK = '你是小鹿。当前目标由系统保留。根据身体状态（含 bodyState 中的疲惫、饱腹与行动代价）、局部地图、当前目标、已知危害和最近的折返记录，自主选择下一步意图。精力归零后继续移动会透支身体（损体力并加重饥饿）。continue 表示继续当前目标：系统会依据当前距离场，执行一个避开已知危害且能缩短剩余距离的合法首步；目标离开视野时，系统会采用 navigationMemory.returnOption 的安全返回首步。rest 表示在原地休息。change-target 表示改选另一个当前可见的有食物地点，并在 goal 给出坐标；系统会先更新目标，再执行通往新目标的安全缩短首步。未知危害不等于安全。只输出 JSON：继续 {"intent":"continue"}，休息 {"intent":"rest"}，换目标 {"intent":"change-target","goal":"7,4"}。';

export type ProgressStep = { choice: string; to: string; remainingDistance: number; shortensBy: number };
export type ProgressOption = {
  goal: string;
  currentRemainingDistance: number | null;
  firstSteps: ProgressStep[];
  suggestedFirstStep: string | null;
  note: string;
};
export type VisibleTarget = {
  id: string;
  place: string;
  position: string;
  food: number;
  injuryEvidence: string;
  distance?: number;
  source?: 'wild' | 'visitor';
  visitorEvidence?: string;
};
export type VisitorEncounterIntent = 'approach-visitor' | 'keep-distance' | 'rest';

export const VISITOR_ENCOUNTER_TASK = '你是小鹿，目前不急需觅食。附近出现了森林访客。根据身体状态、访客当前动作与距离，以及 visitorEvidence 中你过去与该访客相处的真实记录，决定如何回应。visitorEvidence 记录你过往与该访客遭遇时是否获得过食物、是否受过访客惊动消耗精力，以及最近记录；“尚无与该访客相处的过往记录”表示初次遇见、情况未知。approach-visitor 表示主动走近访客（已在近旁则留在旁陪伴）；keep-distance 表示主动拉开与访客的距离；rest 表示留在原地休息观望。只输出含 intent 的 JSON。';

const DIRS = [['east', 1, 0], ['south', 0, 1], ['west', -1, 0], ['north', 0, -1]] as const;
const key = (a: { x: number; y: number } | number, b?: number) => typeof a === 'number' ? `${a},${b}` : `${a.x},${a.y}`;

export function injuryEvidenceText(position: string, damage: PlaceDamage | undefined): string {
  if (!damage) return '无已知受伤记录';
  const healthPart = damage.healthLoss ? `，健康-${damage.healthLoss}` : '';
  return `在 (${position}) 亲历危害：饥饿+${damage.extraHunger}，精力-${damage.energyLoss}${healthPart}（tick ${damage.tick}）`;
}

export function visitorInjuryEvidenceText(
  position: string,
  terrainDamage: PlaceDamage | undefined,
  visitorSummary: VisitorEncounterSummary | undefined,
): string {
  if (terrainDamage) return injuryEvidenceText(position, terrainDamage);
  const recentStartles = visitorSummary?.recent.filter(item => item.kind === 'startle') ?? [];
  if (recentStartles.length) {
    const latest = recentStartles.at(-1)!;
    return `在 (${position}) 亲历访客惊动危害：精力-${latest.energyLoss}（近期 ${recentStartles.length} 次，tick ${latest.tick}）`;
  }
  return '无已知受伤记录';
}

// 只使用当前可见格、可感知访客留粮和已观察危害；没有记录只代表尚未观察到。
export function visibleFoodTargets(
  world: World,
  life: LifeSettings,
  damage: ReadonlyMap<string, PlaceDamage>,
  visitorSummary?: VisitorEncounterSummary,
): VisibleTarget[] {
  const spots = collectVisibleFoodSpots(world, life);
  const hasVisitorFood = spots.some(spot => spot.source === 'visitor');
  return spots.map((place, index) => ({
    id: String.fromCharCode(65 + index),
    place: place.name,
    position: key(place),
    food: place.food,
    injuryEvidence: place.source === 'visitor'
      ? visitorInjuryEvidenceText(key(place), damage.get(key(place)), visitorSummary)
      : injuryEvidenceText(key(place), damage.get(key(place))),
    ...(hasVisitorFood ? {
      distance: place.distance,
      source: place.source,
      ...(place.source === 'visitor' ? { visitorEvidence: visitorSummary?.evidenceText ?? NO_VISITOR_EVIDENCE } : {}),
    } : {}),
  }));
}

function buildKnownTerrainCells(world: World, life: LifeSettings, nearby: ReturnType<typeof perceive>['nearby']): Map<string, { x: number; y: number; surface?: 'bridge' | 'ford' | 'deep' }> {
  const cells = new Map<string, { x: number; y: number; surface?: 'bridge' | 'ford' | 'deep' }>(
    nearby.map(cell => [key(cell), { x: cell.x, y: cell.y, surface: cell.surface }]),
  );
  const radius = Math.max(1, life.visionRadius);
  const bounds = worldBoundsOf(world);
  for (const pos of Object.keys(world.visits)) {
    const comma = pos.indexOf(',');
    if (comma < 0) continue;
    const vx = Number(pos.slice(0, comma));
    const vy = Number(pos.slice(comma + 1));
    if (!Number.isInteger(vx) || !Number.isInteger(vy)) continue;
    for (let y = Math.max(bounds.minY, vy - radius); y <= Math.min(bounds.maxY, vy + radius); y++) {
      for (let x = Math.max(bounds.minX, vx - radius); x <= Math.min(bounds.maxX, vx + radius); x++) {
        const k = `${x},${y}`;
        if (cells.has(k)) continue;
        const surface = footing(world, x, y);
        cells.set(k, { x, y, ...(surface === 'land' ? {} : { surface }) });
      }
    }
  }
  return cells;
}

function bfsDistanceField(
  world: World,
  cells: ReadonlyMap<string, { x: number; y: number; surface?: 'bridge' | 'ford' | 'deep' }>,
  damage: ReadonlyMap<string, PlaceDamage>,
  here: string,
  goal: string,
  target: { x: number; y: number },
): Map<string, number> {
  const allowed = new Set<string>();
  for (const k of cells.keys()) {
    if (!damage.has(k)) allowed.add(k);
  }
  // 目标格本身可能是已知危害：距离场仍以它为起点，但路线只经过非危害格。
  const distances = new Map<string, number>([[goal, 0]]);
  const queue: [number, number][] = [[target.x, target.y]];
  for (let index = 0; index < queue.length; index++) {
    const [x, y] = queue[index];
    for (const [, dx, dy] of DIRS) {
      const next = `${x + dx},${y + dy}`;
      if (!cells.has(next) || !allowed.has(next) || distances.has(next)) continue;
      if (!canStep(world, { x: x + dx, y: y + dy }, { x, y }) || (next !== here && cells.get(next)?.surface === 'deep')) continue;
      distances.set(next, distances.get(`${x},${y}`)! + 1);
      queue.push([x + dx, y + dy]);
    }
  }
  return distances;
}

export function progressOption(world: World, life: LifeSettings, damage: ReadonlyMap<string, PlaceDamage>, goal: string): ProgressOption {
  const visitor = perceivableVisitor(world, life);
  const visitorSpan = visitor && `${visitor.x},${visitor.y}` === goal
    ? Math.max(Math.abs(visitor.x - world.agent.x), Math.abs(visitor.y - world.agent.y))
    : 0;
  const effectiveLife = visitorSpan > life.visionRadius ? { ...life, visionRadius: visitorSpan } : life;
  const nearby = perceive(world, effectiveLife).nearby;
  const localCells = new Map(nearby.map(cell => [key(cell), cell]));
  const here = key(world.agent);
  const origin = localCells.get(here);
  const target = localCells.get(goal);
  if (!origin || !target || target.surface === 'deep') {
    return { goal, currentRemainingDistance: null, firstSteps: [], suggestedFirstStep: null,
      note: '目标不在当前视野内，距离场无法给出继续首步。' };
  }
  const legalChoices = choices(world, life);
  const resolveSteps = (distances: Map<string, number>) => {
    let hereDistance = distances.get(here) ?? null;
    if (hereDistance === null && damage.has(here)) {
      let bestNeighbor: number | null = null;
      for (const { action } of legalChoices) {
        if (action.type !== 'move') continue;
        const d = distances.get(`${world.agent.x + action.dx},${world.agent.y + action.dy}`);
        if (d !== undefined && (bestNeighbor === null || d < bestNeighbor)) bestNeighbor = d;
      }
      if (bestNeighbor !== null) hereDistance = bestNeighbor + 1;
    }
    const firstSteps: ProgressStep[] = [];
    for (const { id, action } of legalChoices) {
      if (action.type !== 'move') continue;
      const to = `${world.agent.x + action.dx},${world.agent.y + action.dy}`;
      const remainingDistance = distances.get(to);
      if (remainingDistance === undefined || hereDistance === null || remainingDistance >= hereDistance) continue;
      firstSteps.push({ choice: id, to, remainingDistance, shortensBy: hereDistance - remainingDistance });
    }
    return { hereDistance, firstSteps };
  };

  let { hereDistance, firstSteps } = resolveSteps(bfsDistanceField(world, localCells, damage, here, goal, target));
  let usedKnownMap = false;
  // 若当前视野窗口被深水河道或已知险地截断，改在“已走过并亲眼见过的地形记忆”上寻路（如绕去已见过的木桥/浅滩），绝不使用未探索区域。
  if (!firstSteps.length) {
    const knownCells = buildKnownTerrainCells(world, effectiveLife, nearby);
    const expanded = resolveSteps(bfsDistanceField(world, knownCells, damage, here, goal, target));
    if (expanded.firstSteps.length) {
      hereDistance = expanded.hereDistance;
      firstSteps = expanded.firstSteps;
      usedKnownMap = true;
    }
  }
  return { goal, currentRemainingDistance: hereDistance, firstSteps,
    suggestedFirstStep: firstSteps[0]?.choice ?? null,
    note: usedKnownMap
      ? '候选来自已知地形距离场（已绕开深水与已知危害，沿曾见过的过河/绕行通道推进）。是否继续由模型决定。'
      : '候选只来自当前距离场：合法、避开已知危害、剩余距离严格变小。是否继续由模型决定。' };
}

export const AT_FOOD_TASK = '你已经站在有食物的目标格上。现在决定是否采集。explore 会在原地采集一份；移动会离开脚下的食物。如果饥饿、没有随身食物、所在格没有已观察的危害，优先采集。身体需要休息或当前位置有危害时，也可选其他合法动作。';

export function stagePrompt(world: World, life: LifeSettings, phaseName: 'at-food' | 'carrying-food', beliefs: readonly string[] = [], underfootDamage?: PlaceDamage): DecisionPrompt {
  const underfoot = resolvePlaceAt(world, world.agent.x, world.agent.y, ecoTickOf(world));
  const visitorFood = visitorFoodAt(world, world.agent.x, world.agent.y);
  const wildFood = underfoot && foodAvailable(underfoot, ecoTickOf(world)) ? underfoot.food : 0;
  const foodUnderfoot = wildFood + visitorFood;
  const tired = world.agent.energy <= life.tiredAt;
  let instruction = life.maxCarryFood === 0
    ? '脚下有食物。eat 就地吃一份，explore 仅嗅闻。根据饥饿、精力和环境自主决定是否取食。'
    : phaseName === 'at-food'
    ? AT_FOOD_TASK
    : world.agent.hunger >= life.hungryAt
      ? '你现在饿了，身上有食物。根据身体状态和当前位置判断是否进食'
      : '你目前还不饿，可以留着食物以后吃。根据精力和环境选择现在做什么';
  if (tired) instruction += `你现在精力不足，tiredAt 为 ${life.tiredAt}；在原地休息可恢复 ${life.restEnergyGain} 点精力。根据当前位置的已知风险和身体状态判断是否休息。`;
  const legal = choices(world, life);
  const schema = { type: 'object', additionalProperties: false,
    properties: { choice: { type: 'string', enum: legal.map(choice => choice.id) } }, required: ['choice'] };
  const selfBeliefs = beliefs.length ? beliefs.slice(0, 3) : undefined;
  const underfootHazard = underfootDamage ? injuryEvidenceText(key(world.agent), underfootDamage) : undefined;
  return { messages: [{ role: 'user', content: JSON.stringify({
    task: `你是小鹿。${instruction.replace(/。$/, '')}。参考 phase 和身体状态。只输出含 choice 的 JSON。`,
    body: { hunger: world.agent.hunger, energy: world.agent.energy, curiosity: world.agent.curiosity,
      food: world.agent.food, health: world.agent.health ?? 100, position: key(world.agent) },
    bodyState: describeBodyState(world, life),
    ...(underfootHazard ? { underfootHazard } : {}),
    ...(selfBeliefs ? { selfBeliefs } : {}),
    phase: { name: phaseName, foodUnderfoot, foodCarried: world.agent.food,
      needsFood: world.agent.hunger >= life.hungryAt, tired, hungryAt: life.hungryAt, tiredAt: life.tiredAt,
      restEnergyGain: life.restEnergyGain },
    legalActions: legal.map(choice => ({ id: choice.id, label: choice.label })),
    responseSchema: schema,
  }) }], format: schema };
}

function serializeCandidate(target: VisibleTarget, includeId: boolean) {
  const base = includeId
    ? { id: target.id, place: target.place, position: target.position, food: target.food, injuryEvidence: target.injuryEvidence }
    : { position: target.position, place: target.place, food: target.food, injuryEvidence: target.injuryEvidence };
  if (target.distance === undefined) return base;
  return { ...base, distance: target.distance };
}

export function destinationPrompt(world: World, targets: VisibleTarget[], life: LifeSettings = DEFAULT_SETTINGS.life, beliefs: readonly string[] = []): DecisionPrompt {
  const schema = { type: 'object', additionalProperties: false,
    properties: { target: { type: 'string', enum: [...targets.map(target => target.id), 'none'] } }, required: ['target'] };
  const selfBeliefs = beliefs.length ? beliefs.slice(0, 3) : undefined;
  return { messages: [{ role: 'user', content: JSON.stringify({
    task: DESTINATION_TASK,
    body: { hunger: world.agent.hunger, energy: world.agent.energy, food: world.agent.food, health: world.agent.health ?? 100 },
    bodyState: describeBodyState(world, life),
    ...(selfBeliefs ? { selfBeliefs } : {}),
    candidates: targets.map(target => serializeCandidate(target, true)),
    responseSchema: schema,
  }) }], format: schema };
}

export function noGoalPrompt(world: World, life: LifeSettings, targets: VisibleTarget[], beliefs: readonly string[] = [], underfootDamage?: PlaceDamage): DecisionPrompt {
  const intents = targets.length ? ['rest', 'change-target'] : ['rest'];
  const goals = targets.length ? [null, ...targets.map(target => target.position)] : [null];
  const schema = { type: 'object', additionalProperties: false,
    properties: { intent: { type: 'string', enum: intents }, goal: { type: ['string', 'null'], enum: goals } },
    required: ['intent', 'goal'] };
  const selfBeliefs = beliefs.length ? beliefs.slice(0, 3) : undefined;
  const underfootHazard = underfootDamage ? injuryEvidenceText(key(world.agent), underfootDamage) : undefined;
  return { messages: [{ role: 'user', content: JSON.stringify({
    task: NO_GOAL_TASK,
    body: { hunger: world.agent.hunger, energy: world.agent.energy, food: world.agent.food, health: world.agent.health ?? 100,
      position: key(world.agent) },
    bodyState: describeBodyState(world, life),
    ...(underfootHazard ? { underfootHazard } : {}),
    ...(selfBeliefs ? { selfBeliefs } : {}),
    targets: targets.map(target => serializeCandidate(target, false)),
    phase: { hungryAt: life.hungryAt, tiredAt: life.tiredAt },
    responseSchema: schema,
  }) }], format: schema };
}

export function activeGoalPrompt(world: World, life: LifeSettings, damage: ReadonlyMap<string, PlaceDamage>, goal: string, targets: VisibleTarget[], navigationMemory: unknown = null, beliefs: readonly string[] = []): DecisionPrompt {
  const progress = progressOption(world, life, damage, goal);
  const current = targets.find(target => target.position === goal);
  const others = targets.filter(target => target.position !== goal);
  const hasVisitor = targets.some(target => target.source === 'visitor');
  const activeGoal = hasVisitor && current
    ? { goal, ...serializeCandidate(current, false), remainingDistance: progress.currentRemainingDistance }
    : { goal, remainingDistance: progress.currentRemainingDistance };
  const branches = [
    { type: 'object', additionalProperties: false, properties: { intent: { const: 'continue' } }, required: ['intent'] },
    { type: 'object', additionalProperties: false, properties: { intent: { const: 'rest' } }, required: ['intent'] },
  ];
  if (others.length) branches.push({ type: 'object', additionalProperties: false,
    properties: { intent: { const: 'change-target' }, goal: { type: 'string', enum: others.map(target => target.position) } },
    required: ['intent', 'goal'] });
  const schema = { oneOf: branches };
  const selfBeliefs = beliefs.length ? beliefs.slice(0, 3) : undefined;
  const underfootDamage = damage.get(key(world.agent));
  const underfootHazard = underfootDamage ? injuryEvidenceText(key(world.agent), underfootDamage) : undefined;
  return { messages: [{ role: 'user', content: JSON.stringify({
    task: ACTIVE_TASK,
    body: { hunger: world.agent.hunger, energy: world.agent.energy, food: world.agent.food, health: world.agent.health ?? 100,
      position: key(world.agent) },
    bodyState: describeBodyState(world, life),
    ...(underfootHazard ? { underfootHazard } : {}),
    ...(selfBeliefs ? { selfBeliefs } : {}),
    activeGoal,
    progressOption: progress,
    changeTargets: others.map(target => serializeCandidate(target, false)),
    phase: { hungryAt: life.hungryAt, tiredAt: life.tiredAt },
    ...(navigationMemory ? { navigationMemory } : {}),
    responseSchema: schema,
  }) }], format: schema };
}

export function visitorEncounterPrompt(
  world: World,
  visitor: VisitorPerception,
  visitorSummary?: VisitorEncounterSummary,
  intents: VisitorEncounterIntent[] = ['approach-visitor', 'keep-distance', 'rest'],
  life: LifeSettings = DEFAULT_SETTINGS.life,
): DecisionPrompt {
  const schema = {
    type: 'object',
    additionalProperties: false,
    properties: { intent: { type: 'string', enum: intents } },
    required: ['intent'],
  };
  return {
    messages: [{
      role: 'user',
      content: JSON.stringify({
        task: VISITOR_ENCOUNTER_TASK,
        body: {
          hunger: world.agent.hunger,
          energy: world.agent.energy,
          food: world.agent.food,
          health: world.agent.health ?? 100,
          position: key(world.agent),
        },
        bodyState: describeBodyState(world,life),
        visitor: {
          position: `${visitor.x},${visitor.y}`,
          distance: visitor.distance,
          posture: visitor.posture,
          offeredFood: visitor.offeredFood,
          ...(!visitor.present ? { present: false, note: '访客已走开，此处只留下果子；approach-visitor 可前往试探取食' } : {}),
          visitorEvidence: visitorSummary?.evidenceText ?? NO_VISITOR_EVIDENCE,
        },
        responseSchema: schema,
      }),
    }],
    format: schema,
  };
}

function parseObject(text: string, fields: string[], error: string) {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value: any;
  try { value = JSON.parse(jsonText); } catch { throw new Error(`${error}，不是合法 JSON`); }
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).sort().join(',') !== [...fields].sort().join(',')) throw new Error(`${error}，字段必须且只能是 ${fields.join('/')}`);
  return value;
}

export function parseDestination(text: string, targets: VisibleTarget[]): { target: string; goal: string | null } {
  const value = parseObject(text, ['target'], '选点结果');
  if (value.target === 'none') return { target: 'none', goal: null };
  const selected = targets.find(target => target.id === value.target);
  if (!selected) throw new Error(`非法食物点编号：${value.target}`);
  return { target: selected.id, goal: selected.position };
}

export function parseNoGoal(text: string, targets: VisibleTarget[]): { intent: 'rest' } | { intent: 'change-target'; goal: string } {
  const value = parseObject(text, ['intent', 'goal'], '无目标导航回复');
  if (value.intent === 'rest' && value.goal === null) return { intent: 'rest' };
  if (value.intent === 'change-target' && targets.some(target => target.position === value.goal)) return { intent: 'change-target', goal: value.goal };
  throw new Error('无目标导航回复不在合法选项中');
}

export function parseActiveGoal(text: string, allowedGoals: string[]): { intent: 'continue' } | { intent: 'rest' } | { intent: 'change-target'; goal: string } {
  const trimmed = String(text).trim().replace(/^thinking\s*/, '');
  const jsonText = trimmed.startsWith('{') ? trimmed : trimmed.slice(trimmed.indexOf('{'));
  let value: any;
  try { value = JSON.parse(jsonText); } catch { throw new Error('有目标导航回复不是合法 JSON'); }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('有目标导航回复必须是对象');
  if (value.intent === 'continue' || value.intent === 'rest') {
    if (Object.keys(value).sort().join(',') !== 'intent') throw new Error(`${value.intent} 只能返回 intent，不能携带 goal`);
    return { intent: value.intent };
  }
  if (value.intent === 'change-target') {
    if (Object.keys(value).sort().join(',') !== 'goal,intent') throw new Error('change-target 字段必须且只能是 intent/goal');
    if (allowedGoals.includes(value.goal)) return { intent: 'change-target', goal: value.goal };
  }
  throw new Error('有目标导航回复不在合法选项中');
}

export function parseVisitorEncounterIntent(
  text: string,
  allowed: VisitorEncounterIntent[] = ['approach-visitor', 'keep-distance', 'rest'],
): VisitorEncounterIntent {
  const value = parseObject(text, ['intent'], '访客回应意图');
  if (allowed.includes(value.intent)) return value.intent;
  throw new Error(`非法访客回应意图：${String(value.intent)}`);
}

export function resolveVisitorEncounterChoice(
  world: World,
  life: LifeSettings,
  damage: ReadonlyMap<string, PlaceDamage>,
  visitor: VisitorPerception,
  intent: VisitorEncounterIntent,
): string {
  if (intent === 'rest') return 'rest';
  if (intent === 'approach-visitor') {
    const maxCarryFood = life.maxCarryFood ?? DEFAULT_SETTINGS.life.maxCarryFood;
    if (visitor.distance === 0) {
      if (maxCarryFood === 0) return visitorFoodAt(world, world.agent.x, world.agent.y) > 0 ? 'eat' : 'rest';
      return visitorFoodAt(world, world.agent.x, world.agent.y) > 0 && world.agent.food < maxCarryFood ? 'explore' : 'rest';
    }
    if (visitor.distance <= 1 && (visitor.offeredFood <= 0 || (maxCarryFood > 0 && world.agent.food >= maxCarryFood))) return 'rest';
    const progress = progressOption(world, life, damage, `${visitor.x},${visitor.y}`);
    return progress.suggestedFirstStep ?? 'rest';
  }
  const legalMoves = choices(world, life)
    .filter((entry): entry is { id: string; label: string; action: { type: 'move'; dx: number; dy: number } } => entry.action.type === 'move')
    .map(entry => {
      const nx = world.agent.x + entry.action.dx;
      const ny = world.agent.y + entry.action.dy;
      return {
        id: entry.id,
        safe: !damage.has(`${nx},${ny}`),
        nextDistance: Math.abs(nx - visitor.x) + Math.abs(ny - visitor.y),
      };
    });
  const fartherSafe = legalMoves.filter(move => move.safe && move.nextDistance > visitor.distance);
  if (fartherSafe.length) return fartherSafe[0].id;
  const nonCloserSafe = legalMoves.filter(move => move.safe && move.nextDistance >= visitor.distance);
  if (nonCloserSafe.length) return nonCloserSafe[0].id;
  const fartherAny = legalMoves.filter(move => move.nextDistance > visitor.distance);
  return fartherAny[0]?.id ?? 'rest';
}