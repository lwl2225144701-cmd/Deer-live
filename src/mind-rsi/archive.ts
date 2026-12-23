import { existsSync } from 'node:fs';
import { basename, dirname, resolve } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { actionIdOf } from '../experience/facts.ts';
import { isImmediateAxisReversal } from '../agent/learning.ts';
import { isLocomotionAction, SPRINT_MIN_ENERGY, STARVATION_WARN_AT, type Event, type World } from '../world/world.ts';
import { eventHazardDamage } from '../calibration/hazard.ts';
import type { CriticalMoment, RealWorldTrace } from './types.ts';

type PulseRow = {
  seq: number;
  tick: number;
  injury: string | null;
};

type ParsedPulseInjury = {
  seq: number;
  tick: number;
  x: number;
  y: number;
  energyLoss: number;
  healthLoss: number;
  fatal: boolean;
  outcome: string;
};

const MAX_REAL_CRITICAL_MOMENTS = 8;

// 去掉原始坐标（如 (21, 6)）与单图独有地名细节，确保进入 Mind-RSI 的实战复盘只承载跨地图通用战术信号，不诱导模型记忆坐标。
function stripCoordinates(text: string): string {
  return text
    .replace(/[（(]\s*\d+\s*[,，]\s*\d+\s*[)）]/g, '某处')
    .replace(/\b\d+\s*,\s*\d+\b/g, '某处')
    .trim();
}

function isOnMapEdge(pos: { x: number; y: number }, world: Pick<World, 'width' | 'height'>): boolean {
  return pos.x <= 0 || pos.x >= world.width - 1 || pos.y <= 0 || pos.y >= world.height - 1;
}

function labelFromSavePath(savePath: string): string {
  const full = resolve(savePath);
  const parent = basename(dirname(full));
  const file = basename(full, '.sqlite');
  if (parent && parent !== '.' && parent !== 'data') return `${parent}/${file}`;
  return file || 'real-save';
}

function inferDeathCause(world: World, lastEvent: Event | undefined, fatalPulse: ParsedPulseInjury | undefined): string | null {
  if (!world.dead) return null;
  if (fatalPulse || lastEvent?.effects?.predator) return 'predator';
  if ((lastEvent?.effects?.hazard?.healthLoss ?? 0) > 0 || (lastEvent ? (eventHazardDamage(lastEvent)?.healthLoss ?? 0) > 0 : false)) {
    return 'hazard';
  }
  if ((lastEvent?.effects?.exhaustion?.healthLoss ?? 0) > 0) return 'exhaustion';
  if (world.agent.hunger >= STARVATION_WARN_AT) return 'starvation';
  return 'unknown';
}

// 从真实 3D/内核 SQLite 存档只读提取高价值生存战例（绝不写入或修改用户存档）。
export function extractSaveTrace(sqlitePath: string): RealWorldTrace {
  const fullPath = resolve(sqlitePath);
  if (!existsSync(fullPath)) {
    throw new Error(`找不到真实存档文件：${fullPath}`);
  }
  const db = new DatabaseSync(fullPath, { readOnly: true });
  try {
    const worldRow = db.prepare('SELECT state FROM world WHERE id = 1').get() as { state: string } | undefined;
    if (!worldRow?.state) {
      throw new Error(`存档缺少世界状态快照：${fullPath}`);
    }
    const world = JSON.parse(worldRow.state) as World;
    const eventRows = db.prepare('SELECT data FROM events ORDER BY tick ASC').all() as { data: string }[];
    const events = eventRows.map(r => JSON.parse(r.data) as Event);

    const pulseInjuries: ParsedPulseInjury[] = [];
    const hasPulseTable = Boolean(
      db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='predator_pulses'").get(),
    );
    if (hasPulseTable) {
      const pulseRows = db.prepare('SELECT seq, tick, injury FROM predator_pulses WHERE injury IS NOT NULL ORDER BY seq ASC').all() as PulseRow[];
      for (const row of pulseRows) {
        if (!row.injury) continue;
        try {
          pulseInjuries.push(JSON.parse(row.injury) as ParsedPulseInjury);
        } catch {
          // 忽略损坏的脉冲记录
        }
      }
    }

    const pulseByTick = new Map<number, ParsedPulseInjury[]>();
    for (const p of pulseInjuries) {
      const list = pulseByTick.get(p.tick) ?? [];
      list.push(p);
      pulseByTick.set(p.tick, list);
    }

    let mealsEaten = 0;
    let rests = 0;
    let sprints = 0;
    let turnBites = 0;
    let predatorDodges = 0;
    let disturbedRests = 0;
    let hazardHits = 0;
    let exhaustionTicks = 0;
    let starvationTicks = 0;
    let slowestDecisionMs = 0;
    let edgeFleeBeforeBite = 0;
    let sprintBelowThresholdBeforeBite = 0;
    let slowMoveWhileChased = 0;
    let prematureRestBeforeBite = 0;
    const seenHazardCoords = new Set<string>();
    let repeatHazardEntries = 0;
    let hazardRestTicks = 0;
    let hungryPingPongReversals = 0;
    let lastLoco: { tick: number; from: { x: number; y: number }; to: { x: number; y: number }; type: 'move' | 'sprint' } | null = null;

    type RankedMoment = { priority: number; moment: CriticalMoment };
    const ranked: RankedMoment[] = [];

    for (let i = 0; i < events.length; i++) {
      const ev = events[i]!;
      const prev = i > 0 ? events[i - 1] : undefined;
      const before = ev.experience?.before;
      const after = ev.experience?.after;
      const lat = ev.cognition?.latencyMs ?? 0;
      if (lat > slowestDecisionMs) slowestDecisionMs = lat;

      if (ev.action.type === 'eat' || ev.effects?.meal) mealsEaten += 1;
      if (ev.action.type === 'rest') {
        rests += 1;
        if (typeof ev.outcome === 'string' && ev.outcome.includes('山猫惊得')) {
          disturbedRests += 1;
          if (prev && (prev.action.type === 'sprint' || prev.effects?.predatorMiss)) {
            prematureRestBeforeBite += 1;
          }
        }
      }
      if (ev.action.type === 'sprint') sprints += 1;
      if (isLocomotionAction(ev.action) && before && after) {
        const currLoco = {
          tick: ev.tick,
          from: { x: before.x, y: before.y },
          to: { x: after.x, y: after.y },
          type: ev.action.type,
        } as const;
        if (lastLoco && isImmediateAxisReversal(lastLoco, currLoco)) {
          if (ev.action.type === 'sprint' || lastLoco.type === 'sprint' || after.hunger >= STARVATION_WARN_AT - 10) {
            hungryPingPongReversals += 1;
          }
        }
        lastLoco = currLoco;
      }
      if (ev.effects?.predator) turnBites += 1;
      if (ev.effects?.predatorMiss) predatorDodges += 1;
      if (ev.effects?.exhaustion) exhaustionTicks += 1;
      if ((after?.hunger ?? 0) >= STARVATION_WARN_AT) starvationTicks += 1;

      const haz = ev.effects?.hazard;
      if (haz) {
        hazardHits += 1;
        const hKey = typeof haz.x === 'number' && typeof haz.y === 'number'
          ? `${haz.x},${haz.y}`
          : before ? `${before.x},${before.y}` : haz.place;
        const enteredFromOutside = Boolean(before && after && (before.x !== after.x || before.y !== after.y));
        if (seenHazardCoords.has(hKey)) {
          if (enteredFromOutside) repeatHazardEntries += 1;
          else if (ev.action.type === 'rest') hazardRestTicks += 1;
        } else {
          seenHazardCoords.add(hKey);
        }
      }

      // 检测“思考间隙实时脉冲扑咬”：脉冲发生在上一回合之后、本回合提交之前（p.tick === ev.tick - 1）。
      const pulsesBeforeThis = pulseByTick.get(ev.tick - 1) ?? [];
      for (const p of pulsesBeforeThis) {
        const afterBeforeMove = prev?.experience?.after;
        const healthAfterPulse = Math.max(0, (afterBeforeMove?.health ?? before?.health ?? 100) - p.healthLoss);
        const energyAfterPulse = Math.max(0, (afterBeforeMove?.energy ?? before?.energy ?? 0) - p.energyLoss);
        if (prev?.action.type === 'move' && (afterBeforeMove?.energy ?? 0) >= SPRINT_MIN_ENERGY) {
          slowMoveWhileChased += 1;
        }
        if (prev?.action.type === 'rest') {
          prematureRestBeforeBite += 1;
        }
        ranked.push({
          priority: p.fatal ? 100 : 88,
          moment: {
            tick: p.tick,
            action: prev ? `思考间隙(上步 ${actionIdOf(prev.action)})` : '思考间隙',
            outcome: stripCoordinates(p.outcome),
            healthBefore: afterBeforeMove?.health ?? before?.health ?? 100,
            healthAfter: healthAfterPulse,
            energyBefore: afterBeforeMove?.energy ?? before?.energy ?? 0,
            energyAfter: energyAfterPulse,
            hungerAfter: afterBeforeMove?.hunger ?? before?.hunger ?? 0,
            wildlifeCues: ['思考间隙山猫实时逼近扑咬'],
            ...(lat > 0 ? { latencyMs: lat } : {}),
            note: lat >= 2500
              ? `本步思考耗时 ${(lat / 1000).toFixed(1)}s，间隙遭山猫连招`
              : '未彻底拉开安全距离，在决策间隙遭山猫追上扑咬',
            tag: p.fatal ? 'death' : 'pulse_bite',
          },
        });
      }

      if (!before || !after) continue;
      const healthBefore = before.health ?? 100;
      const healthAfter = after.health ?? 100;
      const isLastDead = Boolean(world.dead && i === events.length - 1);

      // 检测战术模式：
      // 1) 刚挨咬或正被追击时，往地图边缘/死角冲导致随后被扑咬
      if (ev.effects?.predator) {
        if (isOnMapEdge(before, world) || isOnMapEdge(after, world)) {
          edgeFleeBeforeBite += 1;
        }
        if (prev?.action.type === 'sprint' && before.energy < SPRINT_MIN_ENERGY) {
          sprintBelowThresholdBeforeBite += 1;
        }
      }

      let tag: CriticalMoment['tag'] | null = null;
      let priority = 0;
      let note: string | undefined;
      if (isLastDead) {
        tag = 'death';
        priority = 100;
        if (ev.effects?.predator && (isOnMapEdge(before, world) || isOnMapEdge(after, world))) {
          note = before.energy >= SPRINT_MIN_ENERGY && ev.action.type === 'move'
            ? '退到地图边界死角后，精力够疾奔却只普通移动 1 格，被山猫堵死击倒'
            : '逃生朝向地图边界死角，被山猫堵住退路后扑咬致死';
        }
      } else if (ev.effects?.predator) {
        tag = 'predator_hit';
        priority = 90;
        if (prev?.action.type === 'sprint' && before.energy < SPRINT_MIN_ENERGY) {
          note = `连续疾奔把精力耗到 ${before.energy}（<${SPRINT_MIN_ENERGY}）失去疾奔脱身能力，随后普通移动被追咬`;
        }
      } else if (ev.action.type === 'rest' && typeof ev.outcome === 'string' && ev.outcome.includes('山猫惊得')) {
        tag = 'disturbed_rest';
        priority = 76;
        note = '山猫仍在近旁却尝试原地休息，仅恢复 +3 精力并浪费逃生回合';
      } else if (ev.effects?.exhaustion) {
        tag = 'exhaustion';
        priority = 74;
        note = '精力归零后仍强行移动/探索触发体力透支';
      } else if (haz && (haz.healthLoss ?? 0) > 0) {
        tag = 'hazard';
        priority = 65;
      } else if (after.hunger >= STARVATION_WARN_AT && before.hunger < STARVATION_WARN_AT) {
        tag = 'starvation';
        priority = 60;
      }

      if (tag) {
        const cues: string[] = [];
        if (ev.effects?.predator || tag === 'disturbed_rest') cues.push('山猫在近旁追击');
        if (isOnMapEdge(after, world)) cues.push('已贴近地图边界');
        ranked.push({
          priority,
          moment: {
            tick: ev.tick,
            action: actionIdOf(ev.action),
            outcome: stripCoordinates(ev.outcome),
            healthBefore,
            healthAfter,
            energyBefore: before.energy,
            energyAfter: after.energy,
            hungerAfter: after.hunger,
            wildlifeCues: cues,
            ...(lat > 0 ? { latencyMs: lat } : {}),
            ...(note ? { note } : {}),
            tag,
          },
        });
      }
    }

    // 也处理最后一跳恰好是致命脉冲（尚未产生新 event）的情况
    const lastTick = events.at(-1)?.tick ?? world.tick;
    const fatalPulse = pulseInjuries.find(p => p.fatal);
    if (fatalPulse && fatalPulse.tick >= lastTick) {
      ranked.push({
        priority: 100,
        moment: {
          tick: fatalPulse.tick,
          action: '思考间隙',
          outcome: stripCoordinates(fatalPulse.outcome),
          healthBefore: fatalPulse.healthLoss,
          healthAfter: 0,
          energyBefore: fatalPulse.energyLoss,
          energyAfter: 0,
          hungerAfter: world.agent.hunger,
          wildlifeCues: ['思考间隙遭致命扑咬'],
          note: '决策间隙未拉开安全距离，遭山猫连招致死',
          tag: 'death',
        },
      });
    }

    const pulseBites = pulseInjuries.length;
    const predatorHits = turnBites + pulseBites;
    const deathCause = inferDeathCause(world, events.at(-1), fatalPulse);

    // 按重要性选 Top N，再按时间正序排列，便于进化器读懂完整因果链。
    const criticalMoments = ranked
      .sort((a, b) => b.priority - a.priority || b.moment.tick - a.moment.tick)
      .slice(0, MAX_REAL_CRITICAL_MOMENTS)
      .sort((a, b) => a.moment.tick - b.moment.tick)
      .map(item => item.moment);

    const tacticalFindings: string[] = [];
    if (edgeFleeBeforeBite > 0) {
      tacticalFindings.push('遇袭或残血逃生时朝地图边界/死角方向撤退，导致退路被封死后遭扑咬；逃离山猫应优先朝开阔腹地或庇护所方向拉开距离，避免把自己逼入地图边角。');
    }
    if (pulseBites > 0) {
      tacticalFindings.push(`真实环境中发生 ${pulseBites} 次思考间隙山猫实时脉冲扑咬（最长单步思考 ${(slowestDecisionMs / 1000).toFixed(1)}s）；山猫在近旁时不可抱侥幸心理放慢移动或中途停下进食/休息，必须果断连续拉开安全距离。`);
    }
    if (sprintBelowThresholdBeforeBite > 0) {
      tacticalFindings.push(`曾因连续疾奔将精力打穿至 <${SPRINT_MIN_ENERGY} 失去再次疾奔脱身能力，紧接着被追咬并触发透支；遇袭脱身后应及时在安全距离恢复精力，保留应急疾奔余量。`);
    }
    if (prematureRestBeforeBite > 0) {
      tacticalFindings.push(`山猫仍在附近追击或刚疾奔躲开扑击后，过早停步原地休息 ${prematureRestBeforeBite} 次，随即在当前或下步思考间隙被追上扑咬；未确认彻底脱离追击前切勿原地休息，须继续拉开安全距离再歇。`);
    }
    if (disturbedRests > 0) {
      tacticalFindings.push(`山猫仍在近旁时发生 ${disturbedRests} 次原地休息（仅回 +3 精力且失去逃生机会）；未甩开山猫前切勿原地休息。`);
    }
    if (slowMoveWhileChased > 0 && pulseBites > 0) {
      tacticalFindings.push(`山猫追击期间仍有精力 ≥${SPRINT_MIN_ENERGY} 却选择普通单格移动 ${slowMoveWhileChased} 次，随即在间隙遭扑咬；确认山猫近逼且精力充足时应优先疾奔拉开 2 格。`);
    }
    if (exhaustionTicks >= 2 || deathCause === 'exhaustion') {
      tacticalFindings.push(`本局发生 ${exhaustionTicks} 次精力归零强行移动透支${deathCause === 'exhaustion' ? '（并直接透支致死）' : ''}；当山猫已退开且身处安全格、精力归零时必须立刻原地休息止损，绝不残血硬走。`);
    }
    if (hungryPingPongReversals >= 2) {
      tacticalFindings.push(`饥饿或疾奔阶段出现 ${hungryPingPongReversals} 次连续同轴往返折返空跑，白耗步数与精力并把饥饿推高至掉血；脱险或寻食时应选定开阔方向持续推进，切忌原地来回疾奔折返。`);
    }
    if (repeatHazardEntries > 0 || hazardRestTicks > 0) {
      tacticalFindings.push(`对已亲历过的险地出现 ${repeatHazardEntries} 次再次踏入、${hazardRestTicks} 次原地停留休息，应牢记已观察危害并绕行/立即离开。`);
    } else if (hazardHits > 0) {
      tacticalFindings.push(`本局 ${hazardHits} 次险地负伤均来自首次探路发现（已知险地 0 次重返、0 次原地休息），避险记忆有效，进化重点应聚焦山猫逃生方向、保留疾奔精力与近旁切勿停步。`);
    }

    return {
      sourceLabel: labelFromSavePath(fullPath),
      survivedTicks: world.tick,
      dead: Boolean(world.dead),
      deathCause,
      finalHealth: world.agent.health ?? 100,
      finalEnergy: world.agent.energy,
      finalHunger: world.agent.hunger,
      mealsEaten,
      rests,
      sprints,
      predatorHits,
      turnBites,
      pulseBites,
      predatorDodges,
      disturbedRests,
      hazardHits,
      exhaustionTicks,
      starvationTicks,
      visitedCells: Object.keys(world.visits ?? {}).length,
      slowestDecisionMs,
      tacticalFindings,
      criticalMoments,
    };
  } finally {
    db.close();
  }
}
