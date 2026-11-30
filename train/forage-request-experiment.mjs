const task = '根据身体状态、可见食物和对应的过往经历选择下一步。觅食时优先考虑未观察到危害的目标和第一步；到了食物点才探索采集。已有目标供参考。你也可以选其它合法动作。只输出要求的 JSON。';

function compactObservation(input) {
  const { self, thresholds } = input.observation;
  return {
    body: { at:[self.x,self.y], hunger:self.hunger, energy:self.energy, food:self.food, health:self.health, thresholds },
    activeGoal: input.learning?.goal ? `${input.learning.goal.x},${input.learning.goal.y}` : null,
    forage: input.forage,
    legalActions: input.responseSchema.properties.choice.enum,
  };
}

export function adaptForageRequest(body, input, mode) {
  if (!['compact', 'joint'].includes(mode) || !input.forage?.length) return { body };
  const observation = compactObservation(input);
  const { legalActions, activeGoal } = observation;
  const requiresGoal = Boolean(input.responseSchema.properties.goal);
  if (mode === 'compact') {
    const format = structuredClone(input.responseSchema);
    if (requiresGoal) format.properties.goal.enum = ['none', ...input.forage.map(route=>route.goal)];
    const content = JSON.stringify({ ...observation,
      task: `${task} 若需要 goal，填食物点坐标或 none。choice 是该目标的第一步或其他合法动作。`,
      responseSchema:format,
    });
    return { body: { ...body, format, messages:[{role:'user',content}] } };
  }

  const routeActions = new Map();
  const forage = input.forage.map((route,index) => ({ ...route, firstActions: route.firstActions.map(step => {
    if (activeGoal && route.goal !== activeGoal) return step;
    const option = `target${index+1}_${step.choice}`;
    routeActions.set(option,{ choice:step.choice, goal:route.goal });
    return { ...step, option };
  }) }));
  const format = { type:'object', additionalProperties:false, required:['option'],
    properties:{ option:{ type:'string', enum:[...routeActions.keys(), ...legalActions] } } };
  const content = JSON.stringify({ ...observation, forage,
    task: `${task} 若选择 food 路线就返回这条路线中列出的 option，该 option 同时对应一个目标和一步动作。也可直接返回单独的合法动作。只输出 option 字段。`,
    responseSchema:format,
  });
  return {
    body:{ ...body, format, messages:[{role:'user',content}] },
    mapReply(reply) {
      if (reply.done !== true || reply.done_reason === 'length' || !reply.message?.content) return reply;
      const value = JSON.parse(reply.message.content);
      if (!value || Object.keys(value).length!==1 || typeof value.option!=='string') throw new Error('模型输出不是一个选项');
      const route = routeActions.get(value.option);
      if (!route && !legalActions.includes(value.option)) throw new Error('模型输出了未提供的选项');
      const decision = { choice:route?.choice ?? value.option, ...(requiresGoal ? { goal:route?.goal ?? 'none' } : {}) };
      return { ...reply, message:{ ...reply.message, content:JSON.stringify(decision) } };
    },
  };
}
