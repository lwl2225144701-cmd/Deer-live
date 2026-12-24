import type { MetaBelief } from '../thinking/types.ts';
import type { SkillCard, SkillStatus } from './types.ts';

function freshStats() {
  return {
    attempts: 0,
    successes: 0,
    failures: 0,
    consecutiveFailures: 0,
    avgCost: 0,
    lastValidatedTick: 0,
  };
}

// Phase 3 首批 6 张可执行技能卡（严格无具体地图坐标，均以 candidate 状态起跑，必须经世界引擎回放门禁才晋升为 active）。
export function buildInitialSkillCatalog(
  options: { initialStatus?: SkillStatus; now?: string } = {},
): SkillCard[] {
  const status: SkillStatus = options.initialStatus ?? 'candidate';
  const now = options.now ?? new Date().toISOString();

  return [
    {
      id: 'avoid_recent_predator',
      version: 1,
      name: '避开近距或近期捕食者',
      description: '察觉山猫/外林猛兽近逼、气味预警或受惊余悸时，向开阔腹地或庇护方向疾奔/绕避，绝不退入边角或已知险地。',
      category: 'escape',
      priority: 100,
      directEligible: true,
      preconditions: [
        { kind: 'wildlife_any_alert', value: true },
      ],
      policy: {
        kind: 'evade_predator',
        preferSprintWhenUrgent: true,
        avoidMapEdge: true,
        allowAntlerDefendWhenCornered: true,
      },
      expectedEffects: {
        predatorHit: false,
      },
      successCriteria: ['not_dead', 'no_predator_hit', 'no_hazard_triggered'],
      evidenceFactIds: ['mind-rsi:meta_63ba5207'],
      sourceMetaBeliefId: 'meta_63ba5207',
      stats: freshStats(),
      generalizationTags: ['predator', 'sprint', 'scent', 'anti_edge', 'cross_map'],
      status,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'leave_known_hazard',
      version: 1,
      name: '离开已知危险格',
      description: '身处此前亲历过伤害的已知险地时，第一时间向安全邻格普通移动脱困，绝不原地休息或进食。',
      category: 'escape',
      priority: 95,
      directEligible: true,
      preconditions: [
        { kind: 'underfoot_known_hazard', value: true },
        { kind: 'has_safe_escape_move', value: true },
      ],
      policy: {
        kind: 'escape_underfoot_hazard',
        avoidRiskyTerrain: true,
      },
      expectedEffects: {
        moved: true,
        hazardTriggered: false,
      },
      successCriteria: ['not_dead', 'moved_position', 'no_hazard_triggered'],
      evidenceFactIds: ['mind-rsi:meta_80dd8d26'],
      sourceMetaBeliefId: 'meta_80dd8d26',
      stats: freshStats(),
      generalizationTags: ['hazard', 'escape', 'cross_map'],
      status,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'rest_when_exhausted',
      version: 1,
      name: '低精力安全休息',
      description: '精力偏低或耗尽、周围无紧急捕食者且脚下非已知险地时，原地歇息恢复体能以避免透支伤身。',
      category: 'rest',
      priority: 85,
      directEligible: true,
      preconditions: [
        { kind: 'energy_lte', threshold: 25 },
        { kind: 'underfoot_known_hazard', value: false },
        { kind: 'wildlife_urgent_threat', value: false },
        { kind: 'not_starving_on_food', value: true },
      ],
      policy: {
        kind: 'safe_rest',
      },
      expectedEffects: {
        energyDeltaPositive: true,
        exhaustionTriggered: false,
        hazardTriggered: false,
      },
      successCriteria: ['not_dead', 'energy_increased', 'no_exhaustion', 'no_hazard_triggered', 'no_predator_hit'],
      evidenceFactIds: ['survival:zero_energy_exhaustion'],
      stats: freshStats(),
      generalizationTags: ['energy', 'rest', 'anti_exhaustion', 'cross_map'],
      status,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'approach_visitor_safely',
      version: 1,
      name: '按关系阶段安全应对访客',
      description: '根据与森林访客的关系阶段（陌生避让观望 / 熟悉温和靠近或回赠）安全互动，避免受惊耗力。',
      category: 'visitor',
      priority: 80,
      directEligible: false,
      preconditions: [
        { kind: 'visitor_present', value: true },
        { kind: 'wildlife_urgent_threat', value: false },
        { kind: 'hunger_lt', threshold: 80 },
      ],
      policy: {
        kind: 'respond_to_visitor_by_stage',
      },
      expectedEffects: {
        hazardTriggered: false,
      },
      successCriteria: ['not_dead', 'no_visitor_startle', 'no_hazard_triggered'],
      evidenceFactIds: ['social:visitor_stages'],
      stats: freshStats(),
      generalizationTags: ['visitor', 'social', 'relationship', 'cross_map'],
      status,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'forage_visible_food',
      version: 1,
      name: '前往可见安全食物点取食',
      description: '饥饿且周边无紧急威胁时，自动绕开已知险地与高风险地貌，走向视野内最近的安全食源并就地取食。',
      category: 'forage',
      priority: 75,
      directEligible: true,
      preconditions: [
        { kind: 'hunger_gte', threshold: 50 },
        { kind: 'visible_safe_food', value: true },
        { kind: 'underfoot_known_hazard', value: false },
        { kind: 'wildlife_urgent_threat', value: false },
      ],
      policy: {
        kind: 'forage_visible_safe_food',
        avoidRiskyTerrain: true,
      },
      expectedEffects: {
        hazardTriggered: false,
        exhaustionTriggered: false,
      },
      successCriteria: ['not_dead', 'hunger_reduced_or_closer_to_food', 'no_hazard_triggered', 'no_exhaustion'],
      evidenceFactIds: ['forage:visible_safe_grazing'],
      stats: freshStats(),
      generalizationTags: ['forage', 'food', 'hazard_avoidance', 'cross_map'],
      status,
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'return_to_safe_before_night',
      version: 1,
      name: '天黑前返回安全栖息区',
      description: '午后日斜、黄昏或入夜且尚不饥饿时，提前向已知安全栖息区或庇护小屋收拢，入夜后安稳歇息。',
      category: 'rest',
      priority: 65,
      directEligible: true,
      preconditions: [
        { kind: 'approaching_or_in_night', value: true },
        { kind: 'hunger_lt', threshold: 60 },
        { kind: 'has_known_safe_haven', value: true },
        { kind: 'underfoot_known_hazard', value: false },
        { kind: 'wildlife_urgent_threat', value: false },
      ],
      policy: {
        kind: 'return_to_safe_haven',
        restWhenArrivedAtNight: true,
      },
      expectedEffects: {
        hazardTriggered: false,
        predatorHit: false,
      },
      successCriteria: ['not_dead', 'in_safe_haven_or_closer_to_safe', 'no_hazard_triggered', 'no_predator_hit'],
      evidenceFactIds: ['mind-rsi:meta_af7c41d9'],
      sourceMetaBeliefId: 'meta_af7c41d9',
      stats: freshStats(),
      generalizationTags: ['night', 'sanctuary', 'routine', 'cross_map'],
      status,
      createdAt: now,
      updatedAt: now,
    },
  ];
}

// 从 Mind-RSI 已验证的跨局文本法典自动提炼候选可执行技能（打通文本规则 → 可执行技能卡演化链路）。
export function distillSkillsFromMetaBeliefs(
  beliefs: readonly MetaBelief[],
  options: { now?: string } = {},
): SkillCard[] {
  const catalog = new Map(buildInitialSkillCatalog({ initialStatus: 'candidate', now: options.now }).map(s => [s.id, s]));
  const distilled: SkillCard[] = [];
  const seenIds = new Set<string>();

  for (const b of beliefs) {
    if (b.status !== 'active') continue;
    let targetId: string | null = null;
    if (b.category === 'predator_escape' || b.triggers.includes('wildlife') || b.triggers.includes('scent_warn')) {
      targetId = 'avoid_recent_predator';
    } else if (b.category === 'hazard_escape' || b.triggers.includes('underfoot_hazard')) {
      targetId = 'leave_known_hazard';
    } else if (b.category === 'routine_habitat' || b.triggers.includes('dusk_approaching') || b.triggers.includes('night')) {
      targetId = 'return_to_safe_before_night';
    } else if (b.category === 'survival_balance' && /精力|休息|透支/.test(b.statement)) {
      targetId = 'rest_when_exhausted';
    }
    if (!targetId || seenIds.has(targetId)) continue;
    const base = catalog.get(targetId);
    if (!base) continue;
    seenIds.add(targetId);
    distilled.push({
      ...structuredClone(base),
      sourceMetaBeliefId: b.id,
      evidenceFactIds: [...new Set([...base.evidenceFactIds, `meta:${b.id}`, ...(b.sourceCases ?? [])])],
      description: `${base.description}（提炼自法典 ${b.id}：${b.statement}）`,
    });
  }
  return distilled;
}
