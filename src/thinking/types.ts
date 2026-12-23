// 思考系统的边界：这里只保存“我认为什么”——模型基于经验事实写下的自我判断。
// 经验事实归经验系统（src/experience/），思考系统不记录事实；
// 判断必须引用已存在的经验事实 ID，检索提示词时以“自我信念”的身份出现。

export type ThinkingStatus = 'active' | 'retired';
export type ThinkingScope = 'episodic' | 'routine';

// 可校验的声明：判断可以（可选）声明它主张什么、关于哪个地点。
// 校准系统用它和后续事实做机械对账；没有 claim 的判断无法校准。
export type BeliefClaim = { kind: 'avoid' | 'prefer'; place: string };

export type ThinkingBelief = {
  id: string;
  statement: string;
  basisFactIds: string[];
  confidence: number;
  status: ThinkingStatus;
  scope?: ThinkingScope;
  source: 'model';
  createdAt: string;
  updatedAt: string;
  reviewCount: number;
  claim?: BeliefClaim;
};

export type BeliefInput = { statement: string; basisFactIds: string[]; confidence: number; scope?: ThinkingScope; claim?: BeliefClaim };

// 提供给提示词的自我信念：只有判断文本与置信度，不携带行动指令。
export type SelfBelief = { statement: string; confidence: number };

// 按当下情境检索自我信念的查询上下文（只影响排序与过时规则过滤，不篡改信念内容）。
export type BeliefQueryContext = {
  canCarry?: boolean;
  wildlifeActive?: boolean;
  earlyWildlifeAlert?: boolean;
  scentWarn?: boolean;
  postChase?: boolean;
  underfootHazard?: boolean;
  nearKnownHazard?: boolean;
  currentPlace?: string;
  nearbyPlaces?: ReadonlySet<string>;
  daylight?: 'day' | 'dusk' | 'night';
  approachingNight?: boolean;
  freezingCold?: boolean;
  weather?: 'clear' | 'rain' | 'snow';
  season?: 'spring' | 'summer' | 'autumn' | 'winter';
  lowHealth?: boolean;
  lowEnergy?: boolean;
  hungry?: boolean;
  inVerifiedSafe?: boolean;
  nearPredatorHotspot?: boolean;
};

// 跨地图/跨生死《林间生存法典》的情境触发维度（精准门控召回，与具体地图解耦）。
export type MetaBeliefTrigger =
  | 'scent_warn'
  | 'early_alert'
  | 'wildlife'
  | 'post_chase'
  | 'underfoot_hazard'
  | 'low_health'
  | 'low_energy'
  | 'hungry'
  | 'hazard'
  | 'weather'
  | 'dusk_approaching'
  | 'night_outdoor'
  | 'winter_season'
  | 'freezing_cold'
  | 'in_verified_safe'
  | 'near_predator_hotspot'
  | 'general';

export type MetaCodexCategory = 'early_warning' | 'predator_escape' | 'hazard_escape' | 'survival_balance' | 'routine_habitat';

export type MetaBeliefStatus = 'active' | 'retired';

export type MetaLifesaveStats = { saved: number; total: number };

export type MetaBelief = {
  id: string;
  statement: string;
  triggers: MetaBeliefTrigger[];
  category?: MetaCodexCategory;
  confidence: number;
  generation: number;
  evidenceSummary: string;
  sourceCases?: string[];
  lifesaveStats?: MetaLifesaveStats;
  status: MetaBeliefStatus;
  createdAt: string;
  updatedAt: string;
};

export type MetaBeliefInput = {
  statement: string;
  triggers: MetaBeliefTrigger[];
  category?: MetaCodexCategory;
  confidence: number;
  evidenceSummary?: string;
  sourceCases?: string[];
};

export type MetaBeliefPatch = {
  reasoning: string;
  add: MetaBeliefInput[];
  rewrite: Array<{
    id: string;
    statement: string;
    triggers?: MetaBeliefTrigger[];
    category?: MetaCodexCategory;
    confidence?: number;
    evidenceSummary?: string;
    sourceCases?: string[];
  }>;
  retire: string[];
};

// 一次复核的结果：模型对已有判断的立场。
export type ReviewVerdict = { id: string; verdict: 'keep' | 'drop' };
