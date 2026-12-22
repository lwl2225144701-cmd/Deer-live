import { canStep, clearLine, footing } from './passage.ts';
import type { LifeSettings } from '../config/settings.ts';
import { cottageOf, environmentOf, type Action, type World, type EventEffects } from './world.ts';

type Cell = { x: number; y: number };
export type PredatorState = Cell & {
  mode: 'watch' | 'patrol' | 'stalk' | 'pounce' | 'miss' | 'retreat';
  waypoint: number;
  cooldown: number;
  steppedAtTick?: number;
  chase?: number;
  hunger?: number;
  lockTicks?: number;
  stamina?: number;
  lastSeen?: Cell & {tick:number};
};
const MAX_CHASE_STEPS = 8;
const MAX_PREDATOR_TRAILS = 8;
const POUNCE_BASE_DAMAGE = 18;
const POUNCE_HEAVY_DAMAGE = 22;
const POUNCE_COOLDOWN = 2;
const BLOOD_LOCK_TICKS = 12;
const DEFAULT_PREDATOR_HUNGER = 58;
const SATED_HUNGER = 22;
const WAKE_TO_HUNT_HUNGER = 38;
const DESPERATE_HUNGER = 75;
const clampHunger = (n: number) => Math.max(0, Math.min(100, Math.round(n)));
export type PredatorTrail = Cell & { tick: number; dx: number; dy: number; ground: 'snow' | 'mud' };
const distance = (a: Cell, b: Cell) => Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
const inside = (w: World, p: Cell) => p && Number.isSafeInteger(p.x) && Number.isSafeInteger(p.y)
  && p.x >= 0 && p.x < w.width && p.y >= 0 && p.y < w.height;
const count = (n: number) => Number.isSafeInteger(n) && n >= 0;

function appendPredatorTrail(trails: PredatorTrail[], trail: PredatorTrail): PredatorTrail[] {
  const next = [...trails, trail];
  return next.length > MAX_PREDATOR_TRAILS ? next.slice(-MAX_PREDATOR_TRAILS) : next;
}

export function validateWildlife(w: World) {
  if (w.predators !== undefined && (!Array.isArray(w.predators) || w.predators.length > 1 ||
    w.predators.some(p => !inside(w,p) || !count(p.waypoint) || !count(p.cooldown)
      || (p.steppedAtTick !== undefined && (!count(p.steppedAtTick) || p.steppedAtTick > w.tick))
      || (p.chase !== undefined && !count(p.chase))
      || (p.hunger !== undefined && (!count(p.hunger) || p.hunger > 100))
      || (p.lockTicks !== undefined && (!count(p.lockTicks) || p.lockTicks > 30))
      || (p.stamina !== undefined && (!count(p.stamina) || p.stamina > 100))
      || (p.lastSeen !== undefined && (!inside(w,p.lastSeen) || !count(p.lastSeen.tick) || p.lastSeen.tick > w.tick))
      || !['watch','patrol','stalk','pounce','miss','retreat'].includes(p.mode)))) throw new Error('无效的巡游者状态');
  if (w.predatorTrails !== undefined && (!Array.isArray(w.predatorTrails) || w.predatorTrails.length > MAX_PREDATOR_TRAILS ||
    w.predatorTrails.some(p => !inside(w,p) || !count(p.tick) || p.tick > w.tick || !Number.isInteger(p.dx)
      || !Number.isInteger(p.dy) || Math.abs(p.dx)+Math.abs(p.dy)!==1 || !['snow','mud'].includes(p.ground)))) throw new Error('无效的爪印');
  if (w.startledUntilTick !== undefined && !count(w.startledUntilTick)) throw new Error('无效的受惊期限');
}

function shelterMargin(w: World, pos: Cell) {
  const home = cottageOf(w);
  const v = w.visitor;
  const house = home ? distance(home,pos) - (w.environment?.cottageLampOn ? 4 : 2) : Infinity;
  const guest = v?.present && ['quiet','call'].includes(v.posture) ? distance(v,pos) - (v.posture === 'call' ? 3 : 2) : Infinity;
  return Math.min(house, guest);
}

function den(w: World): Cell {
  return w.places.find(p => /洞口/.test(p.name)) ?? { x:w.width - 2, y:1 };
}

// Old saves acquire a resident on first use. No random draw, write or tick on observation.
export function withWildlife(w: World, life: LifeSettings): World {
  if (life.predators === 0) {
    if (!w.predators && !w.predatorTrails && !w.startledUntilTick) return w;
    const { predators, predatorTrails, startledUntilTick, ...off } = w;
    return off;
  }
  if (w.predators || w.width < 12 || w.height < 6 || w.dead) return w;
  const preferred = den(w);
  const spawn = [preferred, {x:w.width-1,y:0}, {x:0,y:w.height-1}, {x:w.width-1,y:w.height-1}]
    .find(p => shelterMargin(w,p)>0 && distance(p,w.agent)>3);
  if (!spawn) return w;
  return {...w, predators:[{x:spawn.x,y:spawn.y,mode:'watch',waypoint:0,cooldown:0,hunger:DEFAULT_PREDATOR_HUNGER}]};
}

export function cardinalBearing(a: Cell, b: Cell) {
  return ((b.y < a.y ? '北' : b.y > a.y ? '南' : '') + (b.x < a.x ? '西' : b.x > a.x ? '东' : '')) || '身旁';
}

// Single source of truth for predator strike lethality across tick pounces and real-time combo pulses:
// preserve 1 HP only as a one-time warning buffer on a fresh, non-pulse, un-locked first hit.
function resolvePredatorStrikeDamage(params: {
  health: number;
  baseDamage: number;
  startled: boolean;
  bloodLocked: boolean;
  isComboPulse: boolean;
}): number {
  const { health, baseDamage, startled, bloodLocked, isComboPulse } = params;
  if (health <= 0) return 0;
  const lethalAllowed = startled || bloodLocked || health <= 1 || (isComboPulse && health <= baseDamage);
  const maxLoss = lethalAllowed ? health : Math.max(0, health - 1);
  return Math.min(baseDamage, maxLoss);
}

// Only the warning visible to the deer belongs in a learned situation.
export function lynxWarning(w: World): 'windup' | 'nearby' | undefined {
  const p = w.predators?.[0];
  if (!p || p.mode === 'retreat' || distance(w.agent,p)>2 || shelterMargin(w,w.agent)<=0 || shelterMargin(w,p)<=0
    || (p.hunger ?? DEFAULT_PREDATOR_HUNGER)<=SATED_HUNGER || !clearLine(w,p,w.agent)) return;
  if (p.mode === 'watch' && (p.hunger ?? DEFAULT_PREDATOR_HUNGER)<WAKE_TO_HUNT_HUNGER && distance(p,den(w))<=1) return;
  return p.mode === 'stalk' && !p.cooldown && distance(w.agent,p)===1
    && (p.stamina ?? 100)>=24 && (p.chase ?? 0)<MAX_CHASE_STEPS - 1 && clearLine(w,p,w.agent,true) ? 'windup' : 'nearby';
}

// A rustle reveals a sector, never a species, cell or pursuit state. Sight and
// sound are independent, and both use the same snapshot in the brain and HUD.
export function lynxSenses(w: World, life: LifeSettings) {
  const p = w.predators?.[0];
  if (!p || life.predators === 0) return null;
  const d = distance(w.agent,p);
  if (d > 5) return null;
  const {daylight,weather} = environmentOf(w);
  const light = daylight === 'night' ? 2 : daylight === 'dusk' ? 3 : 5;
  const sight = Math.max(1, Math.min(light, Math.max(2,life.visionRadius)) - (weather === 'clear' ? 0 : 1));
  const seen = life.visionRadius > 0 && d <= sight && clearLine(w,p,w.agent);
  const stepping = p.steppedAtTick === w.tick;
  const impact = p.mode === 'miss' || p.mode === 'pounce';
  const heard = (stepping || impact) && d <= (weather === 'rain' ? 3 : 5);
  if (!seen && !heard) return null;
  const resting = p.mode === 'watch' && !stepping && distance(p,den(w)) <= 1 && (p.hunger ?? DEFAULT_PREDATOR_HUNGER) < WAKE_TO_HUNT_HUNGER;
  const poised = seen && lynxWarning(w) === 'windup';
  const posture = !seen ? null : poised ? '山猫压低前身，后腿绷紧，即将扑向这里'
    : resting ? '山猫蜷卧在暗处歇息'
    : p.mode === 'miss' ? '山猫扑空落地，正在喘息'
    : p.mode === 'retreat' ? '山猫转身退开'
    : p.mode === 'stalk' && shelterMargin(w,w.agent)<=0 ? '山猫在安全边界外伏身死盯'
    : p.cooldown ? '山猫正在落地喘息'
    : p.mode === 'stalk' ? (stepping ? '山猫伏低身子逼近' : '山猫伏身凝望')
    : stepping ? '山猫穿过林下草丛' : '山猫驻足张望';
  const sound = !heard ? null : impact ? '一声沉闷的落地声'
    : footing(w,p.x,p.y) === 'ford' ? '浅水里传来踩水声'
    : d >= 4 ? '草叶窸窣，夹着枯枝折断声' : '草叶突然被拨动，传来轻而急的脚步声';
  return {direction:cardinalBearing(w.agent,p), seen, heard, posture, sound, poised, close:seen && d<=2,
    dx:Math.sign(p.x-w.agent.x), dy:Math.sign(p.y-w.agent.y)};
}

export function wildlifeCues(w: World, life: LifeSettings): string[] {
  if (life.predators === 0) return [];
  const cues: string[] = [];
  const sense = lynxSenses(w,life);
  if (sense?.posture) cues.push(`目击：${sense.direction}，${sense.posture}`);
  if (sense?.sound) cues.push(`听见：${sense.direction}，${sense.sound}`);
  const print = w.predatorTrails?.findLast(t => distance(w.agent,t) <= Math.min(2,life.visionRadius) && w.tick-t.tick < 8 && clearLine(w,w.agent,t));
  if (print) cues.push(cardinalBearing(w.agent,print) + '的' + (print.ground==='mud'?'泥':'雪')+'地留有新鲜兽爪印，朝'+cardinalBearing({x:0,y:0},{x:print.dx,y:print.dy}));
  if ((w.startledUntilTick ?? 0)>w.tick) cues.push('刚受到扑击，心跳仍快');
  return cues;
}

export function predatorThreatDistance(w: World, life: LifeSettings): number | null {
  if (life.predators === 0) return null;
  const p = w.predators?.[0];
  if (!p || !lynxWarning(w) || !lynxSenses(w,life)?.seen) return null;
  return distance(w.agent, p);
}

// 高危山猫预警单一事实源：目击活跃山猫、近旁急促脚步/踩水/落地声、近旁新鲜兽爪印或刚遭扑击受惊；
// 远处 4–5 格仅闻微弱“草叶窸窣”，或已转身退开/在巢穴蜷卧歇息且未贴身，不误触发山猫逃生法则。
export function isUrgentWildlifeThreat(w: World, life: LifeSettings): boolean {
  if (life.predators === 0) return false;
  if ((w.startledUntilTick ?? 0) > w.tick) return true;
  const sense = lynxSenses(w, life);
  if (sense) {
    if (sense.poised || sense.close) return true;
    const p = w.predators?.[0];
    const passive = p?.mode === 'retreat' || Boolean(sense.posture?.includes('蜷卧'));
    if (sense.seen && !passive) return true;
    if (sense.sound && !sense.sound.includes('草叶窸窣') && !passive) return true;
  }
  return Boolean(w.predatorTrails?.some(
    t => distance(w.agent, t) <= Math.min(2, life.visionRadius) && w.tick - t.tick < 8 && clearLine(w, w.agent, t),
  ));
}

// Only locations observed before this turn may guide pursuit. The new position
// is used for contact, occupied ground and sanctuary checks, never for aiming.
export function advanceWildlife(old: World, next: World, effects: EventEffects, actionType: Action['type'] = 'explore'): string {
  const p = old.predators?.[0], cat = next.predators?.[0];
  if (!p || !cat) return '';
  const env = environmentOf(old);
  const day = env.daylight === 'day', nest = den(old);
  const trails = (old.predatorTrails ?? []).filter(t => next.tick-t.tick < 8);
  next.predatorTrails = trails;
  if ((next.startledUntilTick ?? 0) <= next.tick) delete next.startledUntilTick;
  cat.cooldown = Math.max(0,p.cooldown-1);
  const hunger = p.hunger ?? DEFAULT_PREDATOR_HUNGER;
  const atDen = distance(p,nest) <= 1;
  cat.hunger = clampHunger(hunger + (day || (atDen && p.mode === 'watch') ? 1 : 2));
  const sated = cat.hunger <= SATED_HUNGER || (atDen && p.mode === 'watch' && hunger < WAKE_TO_HUNT_HUNGER);
  const stamina = p.stamina ?? 100;
  // An active guard interrupts the incoming strike. Let the normal retreat path
  // handle the next step rather than displacing the animal through a solid.
  if (actionType === 'defend' && effects.defense) {
    cat.mode = 'retreat';
    cat.cooldown = effects.defense.retreatTicks;
    cat.chase = 0;
    delete cat.lockTicks;
    delete cat.lastSeen;
    return '';
  }
  const margin = shelterMargin(next,p);
  const safe = shelterMargin(old,old.agent) <= 0 || shelterMargin(next,next.agent) <= 0;
  const dist = distance(p,old.agent);
  const exhausted = stamina < 24 || (p.chase ?? 0) >= MAX_CHASE_STEPS - 1;
  const leaving = dist === 0 || margin <= 0 || exhausted || (p.mode === 'retreat' && p.cooldown > 0);
  const lock = leaving || next.dead ? 0 : Math.max(0,(p.lockTicks ?? 0) - (safe ? 3 : 1));
  if (lock) cat.lockTicks = lock;
  else delete cat.lockTicks;
  const range = (day ? 5 : 7) + (hunger >= DESPERATE_HUNGER ? 1 : 0);
  const seen = !leaving && !sated && !next.dead && dist <= range && clearLine(old,p,old.agent);
  if (seen && !safe) cat.lastSeen = {x:old.agent.x,y:old.agent.y,tick:old.tick};
  else if (leaving || safe || sated || !p.lastSeen || next.tick-p.lastSeen.tick > (lock ? 5 : 3)
      || distance(p,p.lastSeen) === 0) delete cat.lastSeen;
  const hunting = !!cat.lastSeen;
  cat.chase = hunting ? (p.chase ?? 0)+1 : 0;
  cat.stamina = Math.min(100,stamina + (hunting ? -4 : atDen ? 14 : 7));

  // A stalk at contact range is the telegraph. Commit to the previous
  // footprint. Moving out of reach evades when the deer still has energy (> 10);
  // an exhausted deer (<= 10) cannot reliably outrun a close pounce.
  const ready = seen && !safe && lynxWarning(old) === 'windup';
  if (ready) {
    cat.stamina = Math.max(0,stamina-22);
    cat.cooldown = POUNCE_COOLDOWN;
    const moved = distance(old.agent,next.agent) !== 0;
    const evaded = moved && (actionType === 'sprint' || old.agent.energy > 10) && distance(p,next.agent) >= distance(p,old.agent);
    if (evaded) {
      cat.mode = 'miss';
      effects.predatorMiss = {x:old.agent.x,y:old.agent.y};
      return '（山猫扑向刚才的落脚处，扑空了）';
    }
    const a = next.agent;
    const energyLoss = Math.min(a.energy,14);
    const health = a.health ?? 100;
    const repeat = (old.startledUntilTick ?? 0) > old.tick;
    const bloodLocked = (p.lockTicks ?? 0) > 0;
    const heavy = actionType === 'rest' || health <= 45;
    const healthLoss = resolvePredatorStrikeDamage({
      health,
      baseDamage: heavy ? POUNCE_HEAVY_DAMAGE : POUNCE_BASE_DAMAGE,
      startled: repeat,
      bloodLocked,
      isComboPulse: false,
    });
    a.energy -= energyLoss;
    a.health = health-healthLoss;
    effects.predator = {kind:'pounce',energyLoss,healthLoss};
    next.startledUntilTick = next.tick+4;
    cat.mode = 'pounce';
    cat.hunger = a.health ? clampHunger(cat.hunger-10) : 0;
    if (a.health) cat.lockTicks = BLOOD_LOCK_TICKS;
    else {
      delete cat.lockTicks;
      next.dead = true;
    }
    return `（山猫扑近咬伤，精力-${energyLoss}，健康-${healthLoss}）` + (next.dead ? '；被山猫咬中要害，倒在林间' : '');
  }

  let goal: Cell;
  if (leaving) {
    cat.mode = 'retreat';
    if ((exhausted || !dist) && p.mode !== 'retreat') cat.cooldown = 6;
    goal = nest;
  } else if (safe && lock) {
    cat.mode = 'stalk';
    return '';
  } else if (hunting) {
    goal = cat.lastSeen!;
    cat.mode = 'stalk';
    if (p.mode === 'miss' && p.cooldown >= POUNCE_COOLDOWN) return '';
    if (seen && dist <= 1) {
      if (clearLine(old,p,old.agent,true)) return '';
      // A tree or rail interrupts the leap. Look for an open approach to
      // the observed location instead of waiting or walking into the deer.
      const approaches = [[1,0],[0,1],[-1,0],[0,-1]]
        .map(([dx,dy])=>({x:goal.x+dx,y:goal.y+dy}))
        .filter(q=>inside(old,q) && canStep(old,goal,q) && shelterMargin(next,q)>0 && clearLine(old,q,goal,true))
        .sort((a,b)=>distance(p,a)-distance(p,b));
      if (!approaches.length) return '';
      goal = approaches[0];
    }
  } else if (sated) {
    cat.mode = 'watch';
    if (atDen) return '';
    goal = nest;
  } else {
    // Occasional small prey along the resource belt.
    const cover = old.places.some(s => distance(s,p) === 0 && s.capacity > 0);
    if (!atDen && dist > 5 && cat.hunger >= 45 && (cover || !day) && (old.tick+p.x*7+p.y*13)%19 === 0) {
      cat.hunger = clampHunger(cat.hunger-38);
      cat.mode = 'watch';
      return '';
    }
    cat.mode = 'watch';
    if (day && hunger < DESPERATE_HUNGER && old.tick%2 !== 0) return '';
    const route = day ? [{ x: Math.floor(old.width*0.55), y: Math.min(old.height-2,nest.y+2) },nest]
      : [...old.places.filter(s => s.capacity>0 && shelterMargin(old,s)>0).sort((a,b)=>a.x-b.x),
        {x:old.width-2,y:old.height-2},nest];
    if (distance(p,route[p.waypoint%route.length]) <= 1) cat.waypoint++;
    goal = route[cat.waypoint%route.length];
    cat.mode = 'patrol';
  }
  // Breadth-first walk permits a detour to the bridge without tunnelling
  // through water. Inside a newly lit refuge only outward steps are legal.
  const queue: {pos:Cell;first?:Cell}[] = [{pos:p}];
  const visited = new Set([p.y*old.width+p.x]);
  let dest: Cell | undefined;
  for (let i=0;i<queue.length;i++) {
    const {pos,first} = queue[i];
    if (distance(pos,goal) === 0) { dest = first; break; }
    for (const [dx,dy] of [[1,0],[0,1],[-1,0],[0,-1]]) {
      const q = {x:pos.x+dx,y:pos.y+dy};
      const id = q.y*old.width+q.x;
      if (!inside(old,q) || visited.has(id) || !canStep(old,pos,q)) continue;
      if (distance(q,next.agent) === 0 && distance(q,goal) !== 0) continue;
      const boundary = shelterMargin(next,q);
      if (margin <= 0) {
        if (boundary > margin && (!dest || distance(q,goal)<distance(dest,goal))) dest = q;
        continue;
      }
      if (boundary <= 0) continue;
      visited.add(id);
      queue.push({pos:q,first:first ?? q});
    }
  }
  if (!dest || distance(dest,next.agent) === 0) {
    if (cat.mode === 'patrol') cat.waypoint++;
    return '';
  }
  cat.steppedAtTick = next.tick;
  cat.x=dest.x;
  cat.y=dest.y;
  if (footing(old,dest.x,dest.y) === 'ford') cat.stamina = Math.max(0,cat.stamina-2);
  const muddy = env.weather==='rain' || old.places.some(s=>distance(s,p)<=1 && /湿地|泥沼|浅滩|溪流/.test(s.name));
  if (muddy || env.weather==='snow' || env.season==='winter') {
    next.predatorTrails = appendPredatorTrail(trails, {
      x: p.x,
      y: p.y,
      dx: cat.x - p.x,
      dy: cat.y - p.y,
      tick: next.tick,
      ground: env.weather === 'snow' || env.season === 'winter' ? 'snow' : 'mud',
    });
  }
  return '';
}

export const MAX_PULSES_PER_TICK = 2;

export type PredatorPulseResult = {
  world: World;
  changed: boolean;
  hit?: { kind: 'pounce'; energyLoss: number; healthLoss: number };
  outcome?: string;
};

// Independent Boss-tempo predator pulse: runs on its own real-time cadence while
// the simulation is live, so a spotted deer faces genuine pursuit & combo pressure
// unless it breaks out of attack range or reaches shelter. Keeps world.tick unchanged.
export function advancePredatorPulse(world: World, life: LifeSettings): PredatorPulseResult {
  if (life.predators === 0 || world.dead) return { world, changed: false };
  const p = world.predators?.[0];
  if (!p || p.mode === 'retreat') return { world, changed: false };
  const hunger = p.hunger ?? DEFAULT_PREDATOR_HUNGER;
  const nest = den(world);
  const atDen = distance(p, nest) <= 1;
  const sated = hunger <= SATED_HUNGER || (atDen && p.mode === 'watch' && hunger < WAKE_TO_HUNT_HUNGER);
  const stamina = p.stamina ?? 100;
  if (sated || stamina < 18) return { world, changed: false };
  if (shelterMargin(world, world.agent) <= 0 || shelterMargin(world, p) <= 0) {
    return { world, changed: false };
  }
  const env = environmentOf(world);
  const day = env.daylight === 'day';
  const range = (day ? 5 : 7) + (hunger >= DESPERATE_HUNGER ? 1 : 0);
  const dist = distance(p, world.agent);
  const seen = dist <= range && clearLine(world, p, world.agent);
  const locked = (p.lockTicks ?? 0) > 0 && Boolean(p.lastSeen);
  if (!seen && !locked) return { world, changed: false };

  const next = structuredClone(world);
  const cat = next.predators![0];
  const trails = (next.predatorTrails ?? []).filter(t => next.tick - t.tick < 8);
  next.predatorTrails = trails;

  // Case B: Adjacent with a clear strike line — Boss combo rhythm (coil -> pounce -> recover -> pounce).
  if (seen && dist === 1 && clearLine(world, p, world.agent, true)) {
    if (p.mode === 'stalk' && p.cooldown === 0) {
      cat.stamina = Math.max(0, stamina - 18);
      cat.cooldown = 1;
      cat.mode = 'pounce';
      cat.lastSeen = { x: world.agent.x, y: world.agent.y, tick: world.tick };
      const a = next.agent;
      const energyLoss = Math.min(a.energy, 10);
      const health = a.health ?? 100;
      const repeat = (world.startledUntilTick ?? 0) > world.tick;
      const bloodLocked = (p.lockTicks ?? 0) > 0;
      const healthLoss = resolvePredatorStrikeDamage({
        health,
        baseDamage: repeat ? 18 : 14,
        startled: repeat,
        bloodLocked,
        isComboPulse: true,
      });
      a.energy -= energyLoss;
      a.health = health - healthLoss;
      next.startledUntilTick = next.tick + 4;
      cat.hunger = a.health ? clampHunger(hunger - 8) : 0;
      if (a.health > 0) {
        cat.lockTicks = BLOOD_LOCK_TICKS;
      } else {
        delete cat.lockTicks;
        next.dead = true;
      }
      const outcome = `（山猫趁隙连招扑咬，精力-${energyLoss}，健康-${healthLoss}）`
        + (next.dead ? '；被山猫咬中要害，倒在林间' : '');
      return { world: next, changed: true, hit: { kind: 'pounce', energyLoss, healthLoss }, outcome };
    }
    // Coiling / recovering for the next strike in the combo.
    cat.cooldown = Math.max(0, p.cooldown - 1);
    cat.mode = 'stalk';
    cat.lastSeen = { x: world.agent.x, y: world.agent.y, tick: world.tick };
    return { world: next, changed: true };
  }

  // Case A / C: Close distance or step around an obstacle to get a clean strike line.
  let goal: Cell = seen ? { x: world.agent.x, y: world.agent.y } : p.lastSeen!;
  if (seen && dist === 1 && !clearLine(world, p, world.agent, true)) {
    const approaches = [[1, 0], [0, 1], [-1, 0], [0, -1]]
      .map(([dx, dy]) => ({ x: goal.x + dx, y: goal.y + dy }))
      .filter(q => inside(world, q) && canStep(world, goal, q) && shelterMargin(next, q) > 0 && clearLine(world, q, goal, true))
      .sort((a, b) => distance(p, a) - distance(p, b));
    if (!approaches.length) return { world, changed: false };
    goal = approaches[0];
  }
  if (distance(p, goal) === 0) return { world, changed: false };

  const queue: { pos: Cell; first?: Cell }[] = [{ pos: p }];
  const visited = new Set([p.y * world.width + p.x]);
  let dest: Cell | undefined;
  for (let i = 0; i < queue.length; i++) {
    const { pos, first } = queue[i];
    if (distance(pos, goal) === 0) { dest = first; break; }
    for (const [dx, dy] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
      const q = { x: pos.x + dx, y: pos.y + dy };
      const id = q.y * world.width + q.x;
      if (!inside(world, q) || visited.has(id) || !canStep(world, pos, q)) continue;
      if (distance(q, next.agent) === 0 && distance(q, goal) !== 0) continue;
      if (shelterMargin(next, q) <= 0) continue;
      visited.add(id);
      queue.push({ pos: q, first: first ?? q });
    }
  }
  if (!dest || distance(dest, next.agent) === 0) return { world, changed: false };

  cat.x = dest.x;
  cat.y = dest.y;
  cat.mode = 'stalk';
  cat.cooldown = Math.max(0, p.cooldown - 1);
  cat.stamina = Math.max(0, stamina - 3);
  cat.steppedAtTick = next.tick;
  if (seen) cat.lastSeen = { x: world.agent.x, y: world.agent.y, tick: world.tick };
  const muddy = env.weather === 'rain' || world.places.some(s => distance(s, p) <= 1 && /湿地|泥沼|浅滩|溪流/.test(s.name));
  if (muddy || env.weather === 'snow' || env.season === 'winter') {
    next.predatorTrails = appendPredatorTrail(trails, {
      x: p.x,
      y: p.y,
      dx: cat.x - p.x,
      dy: cat.y - p.y,
      tick: next.tick,
      ground: env.weather === 'snow' || env.season === 'winter' ? 'snow' : 'mud',
    });
  }
  return { world: next, changed: true };
}
