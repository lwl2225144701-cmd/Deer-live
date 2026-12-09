import { setStorybookAtmosphere } from './storybook-weather.js';
import { drawWorld, projection, hitCell, previewStorybookAction, pulseVisitorSpot } from './world.js';
const $=id=>document.getElementById(id);
const canvas=$('world-canvas');
let state=null,requesting=false,grid=false,trail=true,vision=false,hazardLayer=true,selected=null,seenTick=null,toastTimer,fetchSequence=0,lastTooltipKey='',activeTool='inspect';
const expanded=new Set();
const archiveOpen={experience:false,thinking:false,calibration:false,motivation:false,visitor:false};
const visitorPostureLabels={'offer-food':'放下果子',call:'轻唤',startle:'靠得太近',quiet:'安静静候'};
const stageLabels={stranger:'初遇怕生',cautious:'试探熟悉中',familiar:'熟悉信任',wary:'受惊戒备'};
const actionNames={move:'移动',explore:'采集',rest:'休息',eat:'进食'};
const actionIcons={move:'↝',explore:'✧',rest:'☾',eat:'♧'};
const statusLabels={traveling:'正在前往',arrived:'已到达，尚未采集',depleted:'地点已采空',completed:'上一站已完成',ended:'上一站已结束',none:'还没选点'};
function toast(message){$('toast').textContent=message;$('toast').classList.remove('hidden');clearTimeout(toastTimer);toastTimer=setTimeout(()=>$('toast').classList.add('hidden'),3500);}
function text(id,value){$(id).textContent=value;}
const directionNames={east:'东',south:'南',west:'西',north:'北'};
function factActionLabel(action){if(typeof action!=='string')return '行动';if(action.startsWith('move:'))return `向${directionNames[action.slice(5)]??''}移动`;return actionNames[action]??action;}
function valueOrMissing(value){return value===null||value===undefined?'未记录':value;}
function pair(before,after,suffix=''){
  if(before===null&&after===null)return '未记录';
  return `${valueOrMissing(before)}${suffix} → ${valueOrMissing(after)}${suffix}`;
}
function renderSceneActivity(event, view) {
  const { world, learning, simulation } = state;
  const goal = learning.goal;
  const stage = state.relationshipView?.stage ?? 'stranger';
  const vis = state.visitorView;
  const placeAt = ({ x, y }) => world.places.find(place => place.x === x && place.y === y)?.name;
  const labelFor = point => placeAt(point) ?? `地点（${point.x}, ${point.y}）`;
  const destination = goal ? labelFor(goal) : null;
  const here = placeAt(world.agent);
  let title = '在林间停留';
  let detail = here ?? '';
  if (event?.action.type === 'move') {
    const previousGoal = view?.goalBefore;
    const reachedPrevious = previousGoal?.x === world.agent.x && previousGoal?.y === world.agent.y;
    const travelGoal = goal ?? (reachedPrevious ? previousGoal : null);
    title = travelGoal
      ? (travelGoal.x === world.agent.x && travelGoal.y === world.agent.y
        ? `抵达${labelFor(travelGoal)}` : `前往${labelFor(travelGoal)}`)
      : here ? `走到${here}` : '在林间走动';
    detail = '';
  } else if (event?.action.type === 'explore') {
    title = view?.visitorCare?.type === 'feed'
      ? '获访客留果照料'
      : view?.visitorFood
        ? '采到访客留下的食物'
        : view?.collected ? `采到 ${view.collectedAmount} 份食物` : '查看脚下';
    detail = view?.visitorFood
      ? (stage === 'familiar' ? '「又是你留下的果子」' : '「留下的果子好像没危险……」')
      : (here ?? '');
  } else if (event?.action.type === 'eat') {
    title = '吃下一份食物';
    detail = `还带着 ${world.agent.food} 份`;
  } else if (event?.action.type === 'rest') {
    title = '停下来休息';
    const recovered = view?.before && view?.after ? view.after.energy - view.before.energy : 0;
    if (recovered > 0) detail = `精力 +${recovered}`;
  }
  if (view?.visitorIntent === 'approach-visitor') {
    title = event?.action.type === 'explore'
      ? '采到访客留下的食物'
      : event?.action.type === 'rest' ? '在访客身旁停下' : '向访客走近';
    detail = stage === 'familiar' ? '「是你来了」' : '「试着靠近一点看看」';
  } else if (view?.visitorIntent === 'keep-distance') {
    title = '与访客拉开距离';
    detail = stage === 'wary' ? '「还是离远一点好……」' : '「先保持一点距离」';
  } else if (view?.visitorIntent === 'rest') {
    title = '停下来观望';
    detail = stage === 'wary' ? '「远远看着就好……」' : stage === 'familiar' ? '「就在这里陪你一会儿」' : '「那边好像有人……」';
  }
  if (view?.visitorCare?.type === 'feed') {
    detail = `「还好有你在，舒服多了」${view.visitorCare.energyGain > 0 ? ` · 精力 +${view.visitorCare.energyGain}` : ''}`;
  } else if (view?.visitorCare?.type === 'guide') {
    title = '顺着轻唤离开危险处';
    detail = `「这边安全些了」${view.visitorCare.energyGain > 0 ? ` · 精力 +${view.visitorCare.energyGain}` : ''}`;
  } else if (view?.visitorQuiet && !view?.visitorFood && !view?.visitorIntent) {
    detail = stage === 'familiar' ? '「是你来了，可以安心待一会儿」' : '「那边的人一直很安静」';
  }
  if (view?.visitorStartle) {
    title += ' · 受惊';
    detail = `「吓了一跳……」 · 精力 −${view.visitorStartle.energyLoss}`;
  }
  if (view?.damage) {
    title += ' · 受伤';
    detail = [view.damage.extraHunger && `饥饿 +${view.damage.extraHunger}`,
      view.damage.energyLoss && `精力 −${view.damage.energyLoss}`].filter(Boolean).join(' · ');
  }
  if (!detail && vis?.present && vis.x !== null && vis.y !== null) {
    const chebyshev = Math.max(Math.abs(vis.x - world.agent.x), Math.abs(vis.y - world.agent.y));
    if (chebyshev <= (state.perception?.visionRadius ?? 3)) {
      if (stage === 'stranger') detail = '「那边好像有人……」';
      else if (stage === 'wary') detail = '「远远看着就好……」';
    }
  }
  const activity = $('deer-activity');
  activity.hidden = false;
  activity.disabled = !event;
  activity.classList.toggle('injured', Boolean(view?.damage || view?.visitorStartle));
  text('deer-activity-title', title);
  text('deer-activity-detail', detail || (simulation.busy ? '正在决定下一步' : ''));
  const marker = $('scene-destination');
  marker.hidden = !goal || (goal.x === world.agent.x && goal.y === world.agent.y);
  if (goal) {
    const point = projection(world).point(goal.x, goal.y);
    marker.style.left = `${point.x * 100}%`;
    marker.style.top = `${point.y * 100}%`;
    marker.textContent = destination;
    marker.setAttribute('aria-label', `查看目的地 ${destination}`);
  }
}
function renderEvents(views){
  const list=$('event-list');list.replaceChildren();const events=state.events;text('event-count',events.length);
  if(!events.length){const empty=document.createElement('p');empty.className='empty-state';empty.textContent='还没有脚印。第一段故事，等小鹿自己开始。';list.append(empty);return;}
  for(const event of [...events].reverse()){
    const view=views.get(event.tick)??{tick:event.tick,actionType:event.action?.type,actionLabel:'行动',summary:event.outcome??'未记录',source:'history',sourceLabel:'历史事件',before:null,after:null};
    const item=document.createElement('div');item.className='event-item';
    const row=document.createElement('div');row.className='event-row';row.tabIndex=0;row.setAttribute('role','button');
    row.setAttribute('aria-expanded',String(expanded.has(event.tick)));
    const tick=document.createElement('span');tick.className='event-tick';tick.textContent=String(event.tick).padStart(2,'0');
    const icon=document.createElement('span');icon.className='event-icon';icon.textContent=actionIcons[view.actionType]||'·';
    const outcome=document.createElement('div');outcome.className='event-outcome';
    const title=document.createElement('b');title.textContent=view.actionLabel;
    const summary=document.createElement('span');summary.textContent=view.summary;
    outcome.append(title,summary);
    if(view.damage){const damage=document.createElement('small');damage.textContent=`环境伤害：饥饿+${view.damage.extraHunger}，精力-${view.damage.energyLoss}`;outcome.append(damage);}
    const source=document.createElement('span');source.className='event-source '+(view.source||'');
    source.textContent=`${view.sourceLabel} ${expanded.has(event.tick)?'▴':'▾'}`;
    source.title=view.source==='ollama'&&view.latencyMs?`本次推理 ${(view.latencyMs/1000).toFixed(1)} 秒`:'';
    row.append(tick,icon,outcome,source);
    const detail=document.createElement('div');detail.className='event-detail';
    if(expanded.has(event.tick)){
      detail.append(eventDetail(view));
    } else {detail.classList.add('hidden');}
    const toggle=()=>{if(expanded.has(event.tick))expanded.delete(event.tick);else expanded.add(event.tick);renderEvents(views);};
    row.addEventListener('click',toggle);
    row.addEventListener('keydown',e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();toggle();}});
    if(expanded.has(event.tick)){item.append(row,detail);}else{item.append(row);}
    list.append(item);
  }
}
function eventDetail(view){
  const wrapper=document.createElement('div');
  const grid=document.createElement('div');grid.className='event-detail-grid';
  const cells=[
    ['位置',view.before&&view.after?`(${view.before.x}, ${view.before.y}) → (${view.after.x}, ${view.after.y})`:'未记录'],
    ['饥饿',pair(view.before?.hunger,view.after?.hunger)],
    ['精力',pair(view.before?.energy,view.after?.energy)],
    ['健康',pair(view.before?.health,view.after?.health)],
    ['库存',pair(view.before?.food,view.after?.food,' 份')],
    ['决策来源',view.sourceLabel],
  ];
  for(const [label,value] of cells){const div=document.createElement('div');const small=document.createElement('small');small.textContent=label;const b=document.createElement('b');b.textContent=value;div.append(small,b);grid.append(div);}
  wrapper.append(grid);
  const damage=document.createElement('div');damage.className=view.damage?'damage':'raw';
  damage.textContent=view.damage?`实际环境伤害：饥饿+${view.damage.extraHunger}，精力-${view.damage.energyLoss}`:'实际环境伤害：无';
  wrapper.append(damage);
  const raw=document.createElement('div');raw.className='raw';raw.textContent=`实际结果：${view.outcome??'未记录'}`;wrapper.append(raw);
  if(view.error){const error=document.createElement('div');error.className='raw';error.textContent=`接管原因：${view.error}`;wrapper.append(error);}
  return wrapper;
}
function renderGoal(){
  const gv=state.goalView??{status:'none',label:'还没选点',active:false};
  text('goal-title',gv.label||'还没选点');
  const tag=$('goal-live-tag');tag.textContent=gv.active?'当前':'最近';
  const status=$('goal-status');status.className=`goal-status ${gv.status}`;status.textContent=statusLabels[gv.status]||'等待小鹿自己决定下一站';
  const timeline=$('goal-timeline');timeline.replaceChildren();
  if(gv.timeline){
    for(const [label,tick] of [['选定',gv.timeline.selectedAt],['到达',gv.timeline.arrivedAt],['采集',gv.timeline.collectedAt],['进食',gv.timeline.ateAt]]){
      const chip=document.createElement('span');chip.className='goal-event';const small=document.createElement('small');small.textContent=label;const b=document.createElement('b');b.textContent=tick===null||tick===undefined?'—':`第 ${tick} 步`;chip.append(small,b);timeline.append(chip);
    }
  }
  let detail=gv.active?`第 ${gv.selectedAt??'—'} 步自己选定 · ${gv.placeName??gv.position??''}`:(gv.status==='completed'?`上一站已在第 ${gv.timeline?.collectedAt??'—'} 步采集完成`:(gv.status==='ended'?'上一站已经结束':'小鹿会在饥饿且没有食物时自己选点'));
  if(gv.active&&gv.distance!==null)detail+=` · 还差 ${gv.distance} 步`;
  text('goal-detail',detail);
}
function archiveBody(kind){
  const body=$(kind==='experience'?'archive-experience-body':kind==='thinking'?'archive-thinking-body':kind==='calibration'?'archive-calibration-body':kind==='motivation'?'archive-motivation-body':'archive-visitor-body');
  body.replaceChildren();
  const add=(content,className)=>{const p=document.createElement('p');p.className=className||'';p.textContent=content;body.append(p);};
  if(kind==='visitor'){
    const rel=state.relationshipView,vis=state.visitorView,offers=vis?.offers??[];
    const stageText=stageLabels[rel?.stage]||'初遇怕生';
    add(`当前相处状态：${stageText}`);
    if(vis?.present){
      add(`访客位于 (${vis.x}, ${vis.y}) · ${visitorPostureLabels[vis.posture]||'安静静候'}`);
      const leaveBtn=document.createElement('button');leaveBtn.type='button';leaveBtn.className='archive-leave-btn';leaveBtn.textContent='悄然离开森林';
      leaveBtn.disabled=Boolean(requesting);
      leaveBtn.addEventListener('click',()=>visitorAction({type:'leave'}));
      body.append(leaveBtn);
    }
    if(offers.length){
      const totalFood=offers.reduce((sum,o)=>sum+o.food,0);
      const listText=offers.map(o=>`(${o.x},${o.y})×${o.food}`).join('、');
      add(`林间留果：${offers.length}/${vis?.maxSpots??6} 处（共 ${totalFood} 份）· ${listText}`);
    }
    if(!rel||!rel.encounters)return add('尚无过往遭遇。左下工具栏选「走去 / 放果子 / 轻唤」可直接点击草地；保持 2–3 格静候或留果可慢慢熟悉，陌生期贴近会惊动小鹿。','archive-empty');
    add(`累计遭遇 ${rel.encounters} 次 · 获食 ${rel.foodReceived} 次${rel.careReceived>0?`（含受伤照料/引离 ${rel.careReceived} 次）`:''} · 安静陪伴 ${rel.quietCount} 次 · 受惊 ${rel.startledCount} 次${rel.totalEnergyLoss>0?`（精力-${rel.totalEnergyLoss}）`:''}`);
    for(const item of (rel.recent??[]).slice().reverse()){
      const row=document.createElement('div');row.className='archive-item';
      const p=document.createElement('p');p.textContent=item.summary;
      const small=document.createElement('small');small.textContent=item.position?`位置 (${item.position})`:'森林中';
      row.append(p,small);body.append(row);
    }
    return;
  }
  if(kind==='experience'){
    const data=state.experience;
    if(!data?.enabled)return add('未启用','archive-empty');
    if(!data.facts)return add('暂无记录','archive-empty');
    add(`事实 ${data.facts} 条 · 模式 ${data.patterns} 个`);
    for(const fact of (data.recent??[]).slice().reverse()){const item=document.createElement('div');item.className='archive-item';item.innerHTML='';const strong=document.createElement('p');strong.textContent=`第 ${fact.tick} 步 · ${factActionLabel(fact.action)}`;const small=document.createElement('small');small.textContent=fact.outcome;item.append(strong,small);body.append(item);}
  } else if(kind==='thinking'){
    const data=state.thinking;
    if(!data?.enabled)return add('未启用','archive-empty');
    if(!data.active?.length)return add('暂无记录','archive-empty');
    for(const belief of data.active){const item=document.createElement('div');item.className='archive-item';const p=document.createElement('p');p.textContent=belief.statement;const small=document.createElement('small');small.textContent=`置信度 ${Math.round(belief.confidence*100)}%`;item.append(p,small);body.append(item);}
  } else if(kind==='calibration'){
    const data=state.calibration;
    if(!data?.enabled)return add('未启用','archive-empty');
    if(!data.total)return add('暂无记录','archive-empty');
    add(`共 ${data.total} 条 · 一致 ${data.byStatus?.consistent??0} · 违背 ${data.byStatus?.violated??0} · 未检验 ${data.byStatus?.untested??0}`);
    for(const record of (data.recent??[]).slice().reverse()){const item=document.createElement('div');item.className='archive-item';const p=document.createElement('p');p.textContent=record.statement;const small=document.createElement('small');small.className=`status-${record.status}`;small.textContent=`第 ${record.sinceTick} 步起 · ${record.status==='violated'?'违背':record.status==='consistent'?'一致':'未检验'}`;item.append(p,small);body.append(item);}
  } else {
    const data=state.motivation;
    if(!data?.enabled)return add('未启用','archive-empty');
    if(!data.active?.length)return add('暂无记录','archive-empty');
    for(const desire of data.active){const item=document.createElement('div');item.className='archive-item';const p=document.createElement('p');p.textContent=desire.statement;const small=document.createElement('small');small.textContent=`优先级 ${desire.priority} · 进度 ${desire.progress}%`;item.append(p,small);body.append(item);}
  }
}
function renderArchive(){
  const sets=[['experience','archive-experience-count'],['thinking','archive-thinking-count'],['calibration','archive-calibration-count'],['motivation','archive-motivation-count'],['visitor','archive-visitor-count']];
  for(const [kind,countId] of sets){
    if(kind==='visitor'){
      const count=state.relationshipView?.encounters??0;
      text(countId,count?`${count} 次`:'初遇');
      archiveBody('visitor');
      $('archive-visitor').open=Boolean(archiveOpen.visitor);
      continue;
    }
    const data=state[kind];text(countId,data?(data.enabled?(kind==='experience'?(data.facts??0):kind==='thinking'?(data.active?.length??0):kind==='calibration'?(data.total??0):(data.active?.length??0)):'未启用'):'未启用');
    archiveBody(kind);
    $(`archive-${kind}`).open=Boolean(archiveOpen[kind]);
  }
}
function renderTooltip(){
  const tip=$('place-tooltip');
  if(!selected){lastTooltipKey='';tip.classList.add('hidden');return;}
  const {x,y}=selected;const pos=`${x},${y}`;
  const place=state.world.places.find(p=>p.x===x&&p.y===y);
  const observed=state.perception?.cells?.find(c=>c.x===x&&c.y===y);
  const hazard=(state.hazards??[]).find(h=>h.position===pos);
  const vis=state.visitorView;
  const offerHere=(vis?.offers??[]).find(o=>o.x===x&&o.y===y);
  const disabled=Boolean(requesting);
  const key=[pos,state.world.tick,place?.food??-1,Boolean(observed),hazard?.tick??-1,vis?.present,vis?.x,vis?.y,vis?.posture,offerHere?.food??0,vis?.pending,disabled].join('|');
  const p=projection(state.world).point(x,y);const narrow=window.innerWidth<700;let left=p.x*100,top=p.y*100-18;
  if(narrow)left=left>38?2:left;else left=left>50?left-32:left+3;
  left=Math.min(narrow?55:70,Math.max(2,left));top=Math.min(68,Math.max(6,top));
  tip.style.left=left+'%';tip.style.top=top+'%';
  if(key===lastTooltipKey&&!tip.classList.contains('hidden'))return;
  lastTooltipKey=key;
  tip.replaceChildren();
  const title=document.createElement('div');title.className='tip-title';
  const strong=document.createElement('strong');strong.textContent=place?.name||observed?.name||'草地';
  const tag=document.createElement('span');tag.className='tip-tag';tag.textContent=observed?'小鹿视野内':'视野外';
  const closeBtn=document.createElement('button');closeBtn.type='button';closeBtn.className='tip-close';closeBtn.setAttribute('aria-label','关闭提示');closeBtn.textContent='×';
  closeBtn.addEventListener('click',e=>{e.stopPropagation();selected=null;renderTooltip();drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});});
  title.append(strong,tag,closeBtn);
  const coords=document.createElement('span');coords.className='tip-line';coords.textContent=`坐标 (${x}, ${y})`;
  const resource=document.createElement('span');resource.className='tip-line';resource.innerHTML=place?`地图资源（观察者）：<b>食物 ${place.food} 份</b>`:'地图资源（观察者）：<b>无食物地点</b>';
  const visits=document.createElement('span');visits.className='tip-line';visits.textContent=`小鹿到访：${state.world.visits[pos]||0} 次`;
  const injury=document.createElement('span');injury.className='tip-line '+(hazard?'tip-hazard':'tip-none');
  injury.innerHTML=hazard?`小鹿已知伤害：<b>第 ${hazard.tick} 步 · 饥饿+${hazard.extraHunger}，精力-${hazard.energyLoss}</b>`:'小鹿已知伤害：<b>无已知伤害记录</b>';
  tip.append(title,coords,resource,visits,injury);
  if(offerHere){
    const oline=document.createElement('span');oline.className='tip-line';
    oline.textContent=`访客留果：此处留有 ${offerHere.food} 份果子（最多 ${vis?.maxPerSpot??2} 份）`;
    tip.append(oline);
  }
  if(vis?.present&&vis.x===x&&vis.y===y){
    const vline=document.createElement('span');vline.className='tip-line';
    vline.textContent=`访客在此（${visitorPostureLabels[vis.posture]||'安静静候'}）`;
    tip.append(vline);
  }
  const controls=document.createElement('div');controls.className='tip-visitor';
  const head=document.createElement('span');head.className='tip-visitor-head';head.textContent='在此处互动（也可从左下工具栏直接点击草地）';
  const bar=document.createElement('div');bar.className='tip-visitor-actions';
  for(const [label,payload] of [
    ['走去这里',{type:'quiet',x,y}],
    ['放果子',{type:'offer-food',x,y}],
    ['轻唤',{type:'call',x,y}],
    ...(vis?.present?[['离开',{type:'leave'}]]:[]),
  ]){
    const btn=document.createElement('button');btn.type='button';btn.textContent=label;btn.disabled=disabled;
    btn.addEventListener('click',e=>{e.stopPropagation();void visitorAction(payload);});
    bar.append(btn);
  }
  controls.append(head,bar);tip.append(controls);
  tip.classList.remove('hidden');
}
function renderFieldMap(world) {
  const map = $('field-map-canvas');
  const ctx = map.getContext('2d');
  const cellWidth = map.width / world.width;
  const cellHeight = map.height / world.height;
  ctx.fillStyle = '#233a2c';
  ctx.fillRect(0, 0, map.width, map.height);
  ctx.fillStyle = '#4d8784';
  ctx.fillRect(4.6 * cellWidth, 0, cellWidth * .75, map.height);
  ctx.fillStyle = '#7b9c65';
  for (const cell of state.perception?.cells ?? []) {
    ctx.fillRect(cell.x * cellWidth, cell.y * cellHeight, cellWidth, cellHeight);
  }
  for (const place of world.places) {
    if (!world.visits[`${place.x},${place.y}`] && !state.perception?.cells?.some(cell => cell.x === place.x && cell.y === place.y)) continue;
    ctx.fillStyle = place.food > 0 ? '#f6bf72' : '#e6e4d2';
    ctx.fillRect((place.x + .5) * cellWidth - 1.5, (place.y + .5) * cellHeight - 1.5, 3, 3);
  }
  for (const offer of state.visitorView?.offers ?? []) {
    ctx.beginPath();
    ctx.arc((offer.x + .5) * cellWidth, (offer.y + .5) * cellHeight, 2.5, 0, Math.PI * 2);
    ctx.fillStyle = '#c96f66';
    ctx.fill();
  }
  if (state.visitorView?.present) {
    ctx.beginPath();
    ctx.arc((state.visitorView.x + .5) * cellWidth, (state.visitorView.y + .5) * cellHeight, 3.5, 0, Math.PI * 2);
    ctx.fillStyle = '#d9b1ad';
    ctx.fill();
  }
  ctx.beginPath();
  ctx.arc((world.agent.x + .5) * cellWidth, (world.agent.y + .5) * cellHeight, 4, 0, Math.PI * 2);
  ctx.fillStyle = '#fff2b6';
  ctx.fill();
  text('field-map-position', `位置 ${world.agent.x}, ${world.agent.y}`);
}

const toolButtons=[...document.querySelectorAll('#visitor-bar button[data-tool]')];
function setActiveTool(tool){
  activeTool=tool;
  $('stage').classList.toggle('visitor-tool-active',activeTool!=='inspect');
  for(const btn of toolButtons)btn.setAttribute('aria-pressed',String(btn.dataset.tool===activeTool));
  if(activeTool!=='inspect'){
    if(selected){selected=null;renderTooltip();if(state)drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});}
    const hints={quiet:'已选「走去」：点击草地即可走过去静候', 'offer-food':'已选「放果子」：直接点击草地留果，可连放多处', call:'已选「轻唤」：点击草地轻轻唤一声'};
    if(hints[activeTool])toast(hints[activeTool]);
  }
}
function renderVisitorBar(){
  const vis=state?.visitorView;
  const offers=vis?.offers??[];
  const badge=$('offer-count');
  badge.hidden=offers.length===0;
  if(offers.length)badge.textContent=`${offers.length}/${vis?.maxSpots??6}`;
  const leaveBtn=$('visitor-leave-btn');
  leaveBtn.hidden=!vis?.present;
  leaveBtn.disabled=Boolean(requesting);
}
for(const btn of toolButtons){
  btn.addEventListener('click',()=>{
    const next=btn.dataset.tool;
    setActiveTool(activeTool===next&&next!=='inspect'?'inspect':next);
  });
}
$('visitor-leave-btn').addEventListener('click',()=>{void visitorAction({type:'leave'});});

function render(next){
  if(seenTick!==null&&next.world.tick<seenTick)return;
  state=next;
  $('stage').classList.toggle('game-view', state.scene === 'expedition');
  $('scene-region').hidden=!state.scene;
  const {world,simulation,learning}=state,a=world.agent,last=state.events.at(-1),views=new Map((state.eventViews??[]).map(v=>[v.tick,v])),lastView=last?views.get(last.tick):null,busy=simulation.busy;
  if (state.scene === 'expedition') renderFieldMap(world);
  if (seenTick === null && state.scene === 'expedition') {
    document.querySelector('.portrait').src = '/assets/storybook/deer/deer_idle.webp';
  }
  text('tick',world.tick);text('map-size',`${world.width} × ${world.height} 小世界`);
  const name=$('profile-name');name.firstChild.textContent=a.name+' ';text('life-stage',`第 ${world.tick} 步`);
  for(const key of ['hunger','energy','health','curiosity']){const value=key==='health'?(a.health??'—'):a[key];$(key+'-value').replaceChildren(document.createTextNode(String(value)),Object.assign(document.createElement('small'),{textContent:'/100'}));$(key+'-bar').style.width=(typeof value==='number'?value:0)+'%';}
  text('food-value',a.food);text('visited',`到访 ${Object.keys(world.visits).length} 处`);text('position',`位置 (${a.x}, ${a.y})`);
  text('save-status',`第 ${world.tick} 步已保存`);text('model-name',`模型 · ${simulation.model}`);
  text('mood',(a.health??100)<=50?'✚ 身体很虚弱':a.energy<=state.thresholds.tiredAt?'☾ 有一点累了':a.hunger>=state.thresholds.hungryAt?'♧ 肚子有点饿':'❧ 正在熟悉森林');
  if (seenTick !== world.tick) renderEvents(views);
  renderGoal();renderArchive();renderVisitorBar();
  renderSceneActivity(last,lastView);
  text('scene-status',busy?'小鹿正在思考':simulation.running?'小鹿正在生活':'世界已暂停');$('scene-indicator').classList.toggle('live',busy||simulation.running);
  $('run-button').disabled=busy||simulation.running||requesting;
  $('pause-button').disabled=(!busy&&!simulation.running)||requesting;
  $('step-button').disabled=busy||simulation.running||requesting;
  $('preview-drink').disabled = $('preview-sleep').disabled = busy || simulation.running;
  $('stage').classList.toggle('world-running', busy || simulation.running);
  $('error-message').classList.toggle('hidden',!simulation.error);text('error-message',simulation.error||'');
  drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});renderTooltip();seenTick=world.tick;
  syncAtmosphere(state.environmentView);
}
let atmosphereKey='';
function syncAtmosphere(env){
  if(!env)return;
  const stage=$('stage');
  stage.classList.toggle('clear-day', env.daylight==='day' && env.weather==='clear');
  stage.classList.toggle('time-dusk', env.daylight==='dusk');
  stage.classList.toggle('time-night', env.daylight==='night');
  const lampBtn=$('lamp-toggle');
  if(lampBtn){
    lampBtn.setAttribute('aria-pressed', String(Boolean(env.cottageLampOn)));
    lampBtn.textContent=env.cottageLampOn?'小屋暖灯 · 亮':'小屋暖灯 · 灭';
  }
  const key=`${env.weather}|${env.daylight}|${env.season}|${Boolean(env.cottageLampOn)}`;
  if(key===atmosphereKey)return;
  atmosphereKey=key;
  for(const field of ['weather','daylight','season']){const select=$(field+'-preset');if(select&&document.activeElement!==select)select.value=env[field];}
  setStorybookAtmosphere({weather:env.weather,daylight:env.daylight,season:env.season});
}
async function refresh(){
  const sequence=++fetchSequence;
  try{const response=await fetch('/api/state',{cache:'no-store'});if(!response.ok)throw new Error('读取世界失败');const next=await response.json();if(sequence===fetchSequence)render(next);}
  catch(error){if(sequence!==fetchSequence)return;text('save-status','连接暂时断开');text('scene-status','等待重新连接');$('step-button').disabled=true;$('run-button').disabled=true;}
}
async function control(action){
  if(requesting)return;requesting=true;fetchSequence++;$('step-button').disabled=true;$('run-button').disabled=true;
  try{const response=await fetch('/api/control',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({action})});const data=await response.json();if(!response.ok)throw new Error(data.error||'操作未完成');render(data);}
  catch(error){toast(error.message);}
  finally{requesting=false;await refresh();}
}
async function visitorAction(payload){
  if(requesting)return;requesting=true;fetchSequence++;renderVisitorBar();
  if(payload.x!==undefined&&payload.y!==undefined)pulseVisitorSpot(payload.x,payload.y,payload.type);
  try{
    const response=await fetch('/api/visitor',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(payload)});
    const data=await response.json();if(!response.ok)throw new Error(data.error||'访客操作未完成');
    render(data);
    const spots=(data.visitorView?.offers??[]).length;
    const maxSpots=data.visitorView?.maxSpots??6;
    const stage=data.relationshipView?.stage??'stranger';
    const dist=payload.x!==undefined&&data.world?.agent?Math.abs(payload.x-data.world.agent.x)+Math.abs(payload.y-data.world.agent.y):99;
    let message='已更新访客状态';
    if(payload.type==='offer-food')message=`已在 (${payload.x}, ${payload.y}) 放下一颗果子（林间 ${spots}/${maxSpots} 处）`;
    else if(payload.type==='quiet')message=stage!=='familiar'&&dist<=1?`走到了 (${payload.x}, ${payload.y})（小鹿还怕生，贴太近可能会吓到它）`:`走到 (${payload.x}, ${payload.y}) 安静静候`;
    else if(payload.type==='call')message=stage!=='familiar'&&dist<=1?`在 (${payload.x}, ${payload.y}) 轻唤（离得太近，小鹿可能会受惊）`:`在 (${payload.x}, ${payload.y}) 轻轻唤了一声`;
    else if(payload.type==='leave')message=spots>0?`你已悄然离开森林（留下的 ${spots} 处果子仍在草地上）`:'你已悄然离开森林';
    const suffix=data.visitorView?.pending
      ?'（本步思考结束后生效）'
      :(!data.simulation?.running&&!data.simulation?.busy&&payload.type!=='leave'?' · 点击「走一步」或「开始生活」看小鹿回应':'');
    toast(message+suffix);
  }catch(error){toast(error.message);}
  finally{requesting=false;renderVisitorBar();await refresh();}
}
$('step-button').addEventListener('click',()=>control('step'));
$('run-button').addEventListener('click',()=>{if(state)control('run');});
$('pause-button').addEventListener('click',()=>control('pause'));
for(const [id,kind] of [['grid-toggle','grid'],['trail-toggle','trail'],['vision-toggle','vision'],['hazard-toggle','hazard']]){
  $(id).addEventListener('click',()=>{
    if(kind==='grid')grid=!grid;else if(kind==='trail')trail=!trail;else if(kind==='vision')vision=!vision;else hazardLayer=!hazardLayer;
    const active=kind==='grid'?grid:kind==='trail'?trail:kind==='vision'?vision:hazardLayer;
    $(id).classList.toggle('active',active);$(id).setAttribute('aria-pressed',String(active));if(state)drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});
  });
}
for(const kind of ['experience','thinking','calibration','motivation','visitor'])document.getElementById(`archive-${kind}`).addEventListener('toggle',event=>{archiveOpen[kind]=event.target.open;});
canvas.addEventListener('click',e=>{
  if(!state)return;const rect=canvas.getBoundingClientRect();const cell=hitCell(state.world,e.clientX,e.clientY,rect);
  if(!cell){selected=null;drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});renderTooltip();return;}
  if(activeTool!=='inspect'){
    selected=null;renderTooltip();
    void visitorAction({type:activeTool,x:cell.x,y:cell.y});
    return;
  }
  selected=cell;
  drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});renderTooltip();
});
window.addEventListener('resize',()=>{
  if (!state) return;
  renderSceneActivity(state.events.at(-1),state.eventViews?.at(-1));
  drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});
  renderTooltip();
});
const navButtons=[...document.querySelectorAll('nav button')];
function showPanel(panel){
  $('journal-panel').hidden=panel!=='journal';
  $('settings-panel').hidden=panel!=='settings';
  const sidebar = document.querySelector('.sidebar');
  sidebar.classList.toggle('archive-focus',panel==='archive');
  sidebar.classList.toggle('deer-focus',panel==='deer');
  if (panel==='deer') sidebar.querySelector('.profile').open=true;
  if(panel==='archive'){$('archive-panel').open=true;$('archive-experience').open=true;}
  for(const btn of navButtons)btn.setAttribute('aria-pressed',String(btn.dataset.panel===panel));
}
for(const btn of navButtons)btn.addEventListener('click',()=>showPanel(btn.getAttribute('aria-pressed')==='true'?'home':btn.dataset.panel));
for(const btn of document.querySelectorAll('.close'))btn.addEventListener('click',()=>showPanel('home'));
$('deer-activity').addEventListener('click',()=>{
  const event = state?.events.at(-1);
  if (!event) return;
  expanded.add(event.tick);
  renderEvents(new Map((state.eventViews ?? []).map(view => [view.tick,view])));
  showPanel('journal');
  $('journal-panel').querySelector('.event-row')?.focus();
});
$('scene-destination').addEventListener('click',()=>{
  const goal = state?.learning.goal;
  if (!goal) return;
  selected = { x: goal.x, y: goal.y };
  drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});
  renderTooltip();
});
document.addEventListener('keydown',e=>{if(e.key==='Escape'){showPanel('home');setActiveTool('inspect');selected=null;if(state){renderTooltip();drawWorld(canvas,state,{grid,trail,vision,hazardLayer,selected});}}});
if(matchMedia('(max-width:760px)').matches){document.querySelector('.profile').open=false;$('archive-panel').open=false;}
await refresh();
async function poll(){await refresh();setTimeout(poll,900);}setTimeout(poll,900);

$('map-toggle').addEventListener('click', () => {
  const map = $('field-map');
  map.hidden = !map.hidden;
  $('map-toggle').setAttribute('aria-pressed', String(!map.hidden));
});

async function postEnvironment(patch) {
  try {
    const response = await fetch('/api/environment', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch) });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || '环境调整未完成');
    render(data);
  } catch (error) { toast(error.message); }
}
const atmosphereFields = ['weather', 'daylight', 'season'];
for (const field of atmosphereFields) {
  $(field + '-preset').addEventListener('change', () => {
    const patch = Object.fromEntries(atmosphereFields.map(key => [key, $(key + '-preset').value]));
    setStorybookAtmosphere(patch);
    void postEnvironment(patch);
  });
}
const timePresetPatches = {
  day: { daylight: 'day', weather: 'clear', cottageLampOn: false },
  dusk: { daylight: 'dusk', weather: 'clear' },
  night: { daylight: 'night', weather: 'clear', cottageLampOn: true },
};
for (const btn of document.querySelectorAll('[data-time-preset]')) {
  btn.addEventListener('click', () => {
    const patch = timePresetPatches[btn.dataset.timePreset];
    if (patch) void postEnvironment(patch);
  });
}
$('lamp-toggle')?.addEventListener('click', () => { void visitorAction({ type: 'toggle-lamp' }); });
for (const pose of ['drink', 'sleep']) {
  $('preview-' + pose).addEventListener('click', () => {
    showPanel('home');
    previewStorybookAction(pose);
  });
}
