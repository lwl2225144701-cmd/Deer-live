const actions = {
  move: { pose: 'walk', duration: 730 },
  explore: { pose: 'gather', duration: 1080 },
  eat: { pose: 'eat', duration: 1560 },
  rest: { pose: 'rest', duration: 1350 },
};
const hurtDuration = 620;
const recoveryDuration = 500;
export const riseDuration = 480;

export function actionClip(event, view, position) {
  const after = event.experience?.after ?? position;
  const type = event.action.type;
  const before = event.experience?.before ?? (type === 'move'
    ? { x: after.x - event.action.dx, y: after.y - event.action.dy } : after);
  const action = actions[type] ?? { pose: 'idle', duration: 450 };
  const hurtReaction = Boolean(view?.damage || view?.visitorStartle);
  return {
    ...action,
    type,
    before,
    after,
    tick: event.tick,
    damage: view?.damage ?? null,
    hurtReaction,
    collected: view?.collectedAmount ?? 0,
    observation: event.observation,
    total: action.duration + (hurtReaction ? hurtDuration + recoveryDuration : 0),
  };
}

export function actionFrame(clip, elapsed, reducedMotion = false) {
  if (elapsed < 0) return { ...clip.before, pose: 'rise', progress: 1 + elapsed / riseDuration };
  const hurt = Boolean(clip.hurtReaction) && elapsed >= clip.duration && elapsed < clip.total;
  const reactionTime = elapsed - clip.duration;
  const recovering = hurt && reactionTime >= hurtDuration;
  const active = elapsed < clip.duration;
  const moving = clip.type === 'move';
  const moveProgress = moving && !reducedMotion ? Math.min(1, elapsed / clip.duration) : 1;
  return {
    x: clip.before.x + (clip.after.x - clip.before.x) * moveProgress,
    y: clip.before.y + (clip.after.y - clip.before.y) * moveProgress,
    pose: recovering ? 'recover' : hurt ? 'hurt' : active || clip.type === 'rest' ? clip.pose : 'idle',
    progress: recovering ? (reactionTime - hurtDuration) / recoveryDuration
      : hurt ? reactionTime / hurtDuration : Math.min(1, elapsed / clip.duration),
    hurt: hurt && !recovering,
    active,
  };
}
