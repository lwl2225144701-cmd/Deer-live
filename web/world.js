import { paintStorybookAtmosphere } from './storybook-weather.js';
import { drawGameTerrain } from './game-terrain.js';
import { groundShade, paintStreamLight, streamDecor, streamRipples } from './stream-region.js';
import { actionClip, actionFrame, riseDuration } from './action-animation.js';
import { paintVisitorLayer, pulseVisitorSpot, visitorIdleFacing } from './visitor-layer.js';
import { breezeSkewRad, CONTACT_SHADOW, DEER_RIM_LIGHT, gradedSpriteImage, paintContactShadow, paintRiverShimmer, paintWarmLampHalo } from './visual-tuning.js';

export { pulseVisitorSpot };

// World coordinates stay untouched. Only the painted clearing is projected in perspective.
let manifest, art, scene, options, canvas, lastTick, facing = 1;
let currentClip, elapsed = 0, lastFrameTime, lastPose, heading = 'side';
const queuedClips = [];
let activity;
const reducedMotion = matchMedia('(prefers-reduced-motion: reduce)');
async function loadArt(storybook) {
  async function readManifest(path) {
    const response = await fetch(path);
    if (!response.ok) throw new Error('无法读取森林美术清单');
    return response.json();
  }
  manifest = await readManifest('/assets/manifest.json');
  if (storybook) {
    const version = await readManifest('/assets/storybook/manifest.json');
    manifest.assets = { ...manifest.assets, ...version.assets };
  }
  const entries = await Promise.all(Object.entries(manifest.assets).map(async ([key, item]) => {
    const frames = await Promise.all(item.paths.map(async path => {
      const image = new Image();
      image.src = path;
      await image.decode();
      return image;
    }));
    return [key, frames];
  }));
  art = Object.fromEntries(entries);
}

let viewPreview;
export function previewStorybookAction(pose) {
  if (scene?.scene !== 'expedition' || scene.simulation.running || scene.simulation.busy) return;
  viewPreview = { pose, start: performance.now() };
}

const zones = [
  { name: '小屋草地', start: 0 },
  { name: '溪边湿地', start: 4 },
  { name: '浆果林', start: 7 },
  { name: '针叶松林', start: 12, art: 'forest_pine' },
  { name: '岩洞谷口', start: 16, art: 'forest_cave' },
  { name: '高地花甸', start: 19, art: 'forest_meadow' },
];

function currentZone(x) {
  const available = scene?.scene === 'expedition' ? zones : zones.slice(0, 3);
  return available.findLast(zone => x >= zone.start - .5) ?? available[0];
}

let cameraX, cameraY;

export function projection(world) {
  if (scene?.scene === 'expedition') {
    const viewport = canvas?.getBoundingClientRect();
    const width = viewport?.width || innerWidth;
    const height = viewport?.height || innerHeight;
    const tile = Math.min(width / (width < 700 ? 6.3 : 10.4), height / 6.2);
    const scaleX = tile / width;
    const scaleY = tile * Math.sin(40 * Math.PI / 180) / height;
    const centerX = cameraX ?? world.agent.x;
    const centerY = cameraY ?? world.agent.y;
    return {
      point(x, y) {
        return { x: .50 + (x - centerX) * scaleX, y: .56 + (y - centerY) * scaleY };
      },
      cell(u, v) {
        const x = Math.round(centerX + (u - .50) / scaleX);
        const y = Math.round(centerY + (v - .56) / scaleY);
        return x >= 0 && x < world.width && y >= 0 && y < world.height ? { x, y } : null;
      },
    };
  }
  const narrow = innerWidth < 761;
  const top = narrow ? .39 : .50;
  const height = narrow ? .29 : .30;
  const isRiverside = Boolean(scene?.scene);
  const columns = isRiverside ? Math.min(8, world.width) : world.width;
  const centerCell = isRiverside ? (cameraX ?? world.agent.x) : (world.width - 1) / 2;
  const center = narrow ? .5 : .445;
  const span = depth => (narrow ? .76 : .56) + .15 * depth;
  return {
    point(x, y) {
      const depth = (y + .5) / world.height;
      return { x: center + (x - centerCell) / columns * span(depth), y: top + depth * height };
    },
    cell(u, v) {
      const depth = (v - top) / height;
      const x = Math.floor((u - center) / span(depth) * columns + centerCell + .5);
      const y = Math.floor(depth * world.height);
      return x >= 0 && x < world.width && y >= 0 && y < world.height ? { x, y } : null;
    },
  };
}

export function hitCell(world, clientX, clientY, rect) {
  return projection(world).cell((clientX - rect.left) / rect.width, (clientY - rect.top) / rect.height);
}

let backgroundCache;
function environment(ctx, w, h) {
  if (!backgroundCache || backgroundCache.width !== w || backgroundCache.height !== h) {
    backgroundCache = document.createElement('canvas');
    backgroundCache.width = w; backgroundCache.height = h;
    const c = backgroundCache.getContext('2d');
    const [sw, sh] = manifest.sceneSize;
    const scale = Math.max(w/sw, h/sh), x=(w-sw*scale)/2, y=(h-sh*scale)*.49;
    const seam = y + manifest.groundY*scale;
    c.drawImage(art.forest_background[0], x, y, sw*scale, manifest.groundY*scale+1);
    c.drawImage(art.forest_ground[0], x, seam, sw*scale, (sh-manifest.groundY)*scale);
  }
  ctx.drawImage(backgroundCache,0,0);
}
function sprite(ctx,key,x,y,height,index=0,flip=1,skewRad=0,gradeSeed=null,filterStr=null) {
  const raw=art[key][index], meta=manifest.assets[key], width=height*meta.width/meta.height;
  const image=gradeSeed ? gradedSpriteImage(key, raw, gradeSeed[0], gradeSeed[1]) : raw;
  ctx.save();
  ctx.translate(x,y);
  if(skewRad) ctx.transform(1,0,Math.tan(skewRad),1,0,0);
  ctx.scale(flip,1);
  if(filterStr) ctx.filter = filterStr;
  ctx.drawImage(image,-width*meta.anchor[0],-height*meta.anchor[1],width,height);
  ctx.restore();
}
function overlays(c,w,h,point) {
  const {world}=scene;
  const visible=new Set((scene.perception?.cells??[]).map(p=>p.x+','+p.y));
  for(let y=0;y<world.height;y++)for(let x=0;x<world.width;x++){
    const selected=options.selected?.x===x && options.selected?.y===y;
    if(!selected && !options.grid && !options.vision)continue;
    c.beginPath();
    [[-.5,-.5],[.5,-.5],[.5,.5],[-.5,.5]].forEach(([dx,dy],i)=>{
      const p=point(x+dx,y+dy);if(i)c.lineTo(p.x*w,p.y*h);else c.moveTo(p.x*w,p.y*h);
    });
    c.closePath();
    if(options.vision || selected){c.fillStyle=selected?'#fff5ac57':visible.has(x+','+y)?'#fff1a42b':'#0b211d67';c.fill();}
    if(options.grid || selected){c.strokeStyle=selected?'#fff3bd':'#fff4cb70';c.stroke();}
  }
  if(options.trail){
    c.save();c.strokeStyle='#ffedbea8';c.setLineDash([3,8]);c.lineWidth=2;
    for(const e of scene.events.filter(e=>e.action.type==='move'&&e.experience).slice(-6)){
      const a=point(e.experience.before.x,e.experience.before.y),b=point(e.experience.after.x,e.experience.after.y);
      c.beginPath();c.moveTo(a.x*w,a.y*h);c.lineTo(b.x*w,b.y*h);c.stroke();
    }c.restore();
  }
  if(scene.learning.goal){
    const p=point(scene.learning.goal.x,scene.learning.goal.y);
    c.strokeStyle='#ffec9b';c.lineWidth=2;c.beginPath();c.ellipse(p.x*w,p.y*h,.023*w,.009*h,0,0,2*Math.PI);c.stroke();
  }
}
function placeSprite(p) {
  if(/小屋$|木屋$|住所$/.test(p.name))return ['cottage',.22];
  if(/林入口/.test(p.name))return null;
  if(/洞口/.test(p.name))return ['cave_landmark',.25];
  if(/塘|池/.test(p.name))return ['pond',.087];
  if(/溪|河/.test(p.name))return ['stream',.09];
  if(/岩石|石块/.test(p.name))return ['moss_rock',.055];
  if(/蘑菇/.test(p.name))return [p.food > 0 ? 'mushrooms' : 'grass',.053];
  if(/树/.test(p.name))return ['oak',.20];
  return [p.food<=0?'berry_empty':p.food===1?'berry_sparse':'berry_full',.105];
}
const decor=[['pine',.87,.50,.20],['fern',.092,.65,.053],['roots',.04,.77,.086],['moss_rock',.82,.67,.055],['flowers',.17,.79,.035],['grass',.64,.76,.032],['mushrooms',.80,.82,.035],['log',.90,.77,.072],['stump',.81,.79,.064]];
// Landmarks share the same world projection as the deer and named places.
const riversideDecor = [
  ['oak', -1, 1, .36], ['flowers', 1.2, 5.5, .07], ['log', 2.8, 4.7, .07],
  ['fern', 4, 4.5, .085], ['stream', 5, 2, .12], ['stream', 5, 4, .12],
  ['moss_rock', 5.85, 3.1, .075], ['grass', 5.85, 5.2, .075],
  ['pine', 7.3, .2, .27], ['oak', 8.3, .9, .33], ['fern', 8.4, 5.2, .088],
  ['pine', 10.5, 1.9, .31], ['log', 9.7, 5.5, .11], ['pine', 12, 1.4, .30],
  ['pine', 13.3, 2.5, .30], ['fern', 14.5, 6, .09], ['roots', 15.6, 4.4, .11],
  ['moss_rock', 16.8, 3.1, .15], ['moss_rock', 18.3, 6, .09], ['fern', 17.8, 6.5, .09],
  ['flowers', 19.4, 6, .11], ['flowers', 20.7, 3, .09], ['grass', 21.9, 4.8, .08],
];

const gameDecor = [
  ...riversideDecor.filter(([key]) => key !== 'stream'),
  ['moss_rock', 4.9, 1.06, .052], ['moss_rock', 5.09, 1.64, .041],
  ['moss_rock', 5, 2.1, .041], ['moss_rock', 5.18, 2.28, .033],
  ['moss_rock', 5.06, 4.5, .046], ['moss_rock', 5.34, 4.92, .051],
  ['willow', .9, .5, .29], ['oak', -.4, 5.5, .36], ['pine', 3.6, -.1, .34],
  ['willow', 6.7, 1.3, .28], ['oak', 7.6, 6.5, .34], ['fern', 9.8, 2, .08],
  ['pine', 12.4, 7, .34], ['pine', 13.3, 5.9, .31], ['pine', 15.1, 1, .34],
  ['moss_rock', 16.2, 1.5, .18], ['moss_rock', 17.8, 3.9, .17],
  ['flowers_pink', 18.8, 2.6, .07], ['flowers', 20.5, 5.6, .10], ['oak', 22, 2.2, .31],
  ['pine', -.7, .15, .32], ['oak', 2, -1, .35], ['oak', 4, -1.1, .33], ['grass', 1.3, 1.37, .054],
  ['fern', 2.67, 1.4, .065], ['flowers', .85, 2.88, .04], ['oak', 2.3, 6.1, .37],
  ['fence', 1.55, 1.96, .095], ['fence', .45, 2.24, .083], ['fern', 3.95, 2.6, .07], ['grass', 4.28, 3.8, .064], ['fern', 5.6, 2.36, .064],
  ['flowers_pink', 4.12, 1.9, .078], ['reeds', 5.48, 1.2, .063],
  ['flowers_pink', 5.87, 2.71, .073], ['moss_rock', 5.78, 4.35, .052],
  ['reeds', 4.58, 4.28, .064], ['flowers', 4.37, 5.05, .064],
  ['oak', 7.5, -.2, .33], ['oak', 8.7, .4, .35], ['grass', 8.6, 2.6, .055], ['oak', 10.6, 6.9, .4],
  ['pine', 12.8, .4, .3], ['pine', 14.65, 0, .36], ['pine', 15.6, 2.3, .32],
  ['sapling', 10.3, 5.3, .16], ['moss_stump', 9.15, 4.75, .105], ['moss_stump', 10.85, 2.35, .098],
  ['lantern_post', 12.35, 2.75, .135], ['moss_stump', 13.15, 5.15, .105], ['moss_stump', 14.65, 2.35, .095],
  ['roots', 14.4, 5.3, .09], ['fern', 15.3, 5.48, .06], ['moss_rock', 16.2, 6.3, .10],
  ['cairn_stones', 16.35, 2.45, .105], ['cairn_stones', 17.95, 5.15, .098],
  ['meadow_blossoms', 19.35, 2.25, .115], ['meadow_blossoms', 20.75, 4.35, .120],
  ['meadow_blossoms', 21.45, 2.15, .108], ['meadow_blossoms', 19.85, 6.15, .115],
  ['picnic_basket', 20.15, 3.85, .086],
  ['flowers_pink', 19.25, 1.3, .06], ['flowers', 20.9, 6.8, .10], ['grass', 21.2, 2.79, .055],
];

function drawActionEffects(c, x, y, height, frame, index) {
  const progress = frame.progress;
  const effectProgress = reducedMotion.matches ? .5 : progress;
  c.save();
  if (frame.hurt) {
    const radius = height * (.16 + .12 * effectProgress);
    c.globalAlpha = .9 - effectProgress * .6;
    c.strokeStyle = '#ffaf77';
    c.lineWidth = 2;
    c.beginPath();
    c.ellipse(x, y - 2, radius, radius * .34, 0, 0, 2 * Math.PI);
    c.stroke();
    c.fillStyle = '#ffd3ad';
    for (const direction of [-1, 1]) {
      c.beginPath();
      c.arc(x + direction * radius, y - height * (.32 + .2 * effectProgress), 2.5, 0, 2*Math.PI);
      c.fill();
    }
  } else if (frame.active && (frame.pose !== 'gather' || currentClip.collected > 0)) {
    const character = manifest.assets['deer_' + frame.pose];
    const attachment = character.foodAttachment;
    const item = attachment?.frames[index];
    if (item) {
      const [mouthX, mouthY] = item.mouth;
      const [anchorX, anchorY] = character.anchor;
      const fruitX = x + facing * (mouthX - anchorX - .052) * height;
      const fruitY = y + (mouthY - anchorY + .012) * height;
      if (index === character.frames - 1) c.globalAlpha = Math.min(1, (1 - progress) * 8);
      sprite(c, attachment.asset, fruitX, fruitY, height * attachment.size, item.assetFrame, facing);
    }
  }
  c.restore();
}

function paint(now) {
  if(!canvas || !scene || !art)return;
  const rect=canvas.getBoundingClientRect(),dpr=Math.min(devicePixelRatio||1,2);
  const width=Math.round(rect.width*dpr),height=Math.round(rect.height*dpr);
  if(!width||!height)return;
  if(canvas.width!==width||canvas.height!==height){canvas.width=width;canvas.height=height;}
  const c=canvas.getContext('2d'),w=rect.width,h=rect.height;
  c.setTransform(dpr,0,0,dpr,0,0);
  const world = scene.world;
  if (currentClip && lastFrameTime !== undefined) {
    const speed = queuedClips.length ? 1.6 : 1;
    elapsed = Math.min(currentClip.total, elapsed + Math.min(60, now - lastFrameTime) * speed);
  }
  if (queuedClips.length && (!currentClip || elapsed >= currentClip.total)) {
    const wasResting = lastPose === 'rest' || lastPose === 'sleep';
    currentClip = queuedClips.shift();
    elapsed = wasResting && currentClip.type !== 'rest' && !reducedMotion.matches ? -riseDuration : 0;
    if (currentClip.before.x !== currentClip.after.x) {
      facing = currentClip.after.x > currentClip.before.x ? -1 : 1;
      heading = 'side';
    } else if (currentClip.before.y !== currentClip.after.y) {
      heading = currentClip.after.y > currentClip.before.y ? 'south' : 'north';
    }
  }
  lastFrameTime = now;
  const frame = currentClip ? actionFrame(currentClip, elapsed, reducedMotion.matches)
    : { ...world.agent, pose: 'idle', progress: 0 };
  const vis = scene.visitorView;
  if (!currentClip) {
    const nextFacing = visitorIdleFacing(vis, world, scene.perception?.visionRadius ?? 3);
    if (nextFacing !== null) {
      facing = nextFacing;
      heading = 'side';
    }
  }

  const game = scene.scene === 'expedition';
  const riverside = Boolean(scene.scene);
  const region = riverside ? currentZone(frame.x).name : null;
  if (riverside) {
    cameraX = Math.max(2, Math.min(world.width - 3, frame.x));
    cameraY = frame.y;
    if (!game) environment(c, Math.round(w), Math.round(h));
    const wet = Math.max(0, 1 - Math.abs(frame.x - 5.3) / 3.2);
    const shade = Math.max(0, (frame.x - 6.5) / (world.width - 7));
    if (!game && wet > 0) {
      c.fillStyle = `rgba(65, 111, 108, ${wet * .23})`;
      c.fillRect(0, 0, w, h);
    }
    if (!game && shade > 0) {
      c.fillStyle = `rgba(20, 48, 31, ${shade * .25})`;
      c.fillRect(0, 0, w, h);
    }
    const name = document.getElementById('scene-region');
    if (name.textContent !== region) name.textContent = region;
  } else {
    environment(c, Math.round(w), Math.round(h));
  }
  const { point } = projection(world);
  const tile = (point(1, 0).x - point(0, 0).x) * w;
  const env = scene.environmentView ?? { daylight: 'day', weather: 'clear', season: 'spring', cottageLampOn: false };
  const daylight = env.daylight ?? 'day';
  const lampOn = Boolean(env.cottageLampOn);
  const time = reducedMotion.matches ? 0 : now / 1000;
  if (game) {
    drawGameTerrain(c, art, w, h, point);
    paintStreamLight(c, w, h, point, tile);
    paintRiverShimmer(c, point, w, h, tile, time, daylight);
    const bridge = point(4.94, 3.05);
    const bridgeArt = manifest.assets.footbridge;
    for (const [x, y] of streamRipples) {
      const ripple = point(x, y);
      c.globalAlpha = .54;
      sprite(c, 'water_ripple', ripple.x*w, ripple.y*h, tile*.38,
        reducedMotion.matches ? 0 : Math.floor(now/270+y) % 4);
      c.globalAlpha = 1;
    }
    const bridgeW = tile * 1.75;
    const bridgeH = bridgeW * bridgeArt.height / bridgeArt.width;
    // 木桥正下方略深水影 + 岸边柔边接触阴影
    paintContactShadow(c, bridge.x*w, bridge.y*h, bridgeW * .34, bridgeH * .28, CONTACT_SHADOW.alphaBridgeWater, bridgeW * .04, bridgeH * .28, daylight);
    paintContactShadow(c, bridge.x*w, bridge.y*h, bridgeW * .46, bridgeH * .24, CONTACT_SHADOW.alphaBridge, bridgeW * CONTACT_SHADOW.offsetRatioX, bridgeH * .22, daylight);
    sprite(c, 'footbridge', bridge.x*w, bridge.y*h, bridgeH);
  }
  overlays(c,w,h,point);
  const propsScale = game ? Math.min(h, w * .96) : h;
  const entries = (game ? [...streamDecor, ...gameDecor.filter(([,x]) => x > 8.3)]
    : riverside ? riversideDecor : decor).map(([key, x, y, size]) => ({
    key, ...(riverside ? point(x,y) : { x,y }), gridX: x, gridY: y, height: propsScale * size, contact: game,
  }));
  if (game && daylight !== 'night') {
    const timedIdx = (assetKey, phase) => {
      const m = manifest.assets[assetKey];
      if (!m) return 0;
      if (reducedMotion.matches) return 0;
      const durs = m.frameDurationsMs;
      if (Array.isArray(durs) && durs.length === m.frames) {
        const total = durs.reduce((s, v) => s + Math.max(1, v), 0);
        let t = (((time + phase) * 1000) % total + total) % total;
        for (let i = 0; i < durs.length; i++) { if (t < durs[i]) return i; t -= durs[i]; }
        return m.frames - 1;
      }
      return Math.floor((time + phase) * (m.fps || 2)) % m.frames;
    };
    const worldCritters = [
      ['robin_hop', 2.65, 2.95, .052, 0.0, true], ['robin_hop', 9.35, 4.55, .052, 2.35, true], ['robin_hop', 19.75, 3.65, .052, 4.7, true],
      ['squirrel_idle', 10.75, 2.28, .058, 0.0, false], ['squirrel_idle', 13.18, 5.05, .058, 1.85, false], ['squirrel_idle', 14.62, 2.28, .058, 3.7, false],
      ['duckling_swim', 4.98, 1.85, .055, 0.0, true], ['duckling_swim', 5.08, 4.75, .055, 2.7, true],
    ];
    for (const [ckey, cx, cy, csize, ph, skipSnow] of worldCritters) {
      if (!art[ckey] || (skipSnow && env.weather === 'snow')) continue;
      const idx = timedIdx(ckey, ph);
      let gx = cx, gy = cy, flip = 1;
      if (ckey === 'robin_hop' && !reducedMotion.matches) {
        gx += Math.sin(time * .35 + ph) * .14;
        flip = Math.cos(time * .35 + ph) > 0 ? -1 : 1;
      } else if (ckey === 'duckling_swim' && !reducedMotion.matches) {
        gx += Math.sin(time * .42 + ph) * .11;
        gy += Math.sin(time * .26 + ph * 1.4) * .32;
        flip = Math.cos(time * .42 + ph) > 0 ? -1 : 1;
      } else if (ckey === 'squirrel_idle' && !reducedMotion.matches) {
        flip = Math.sin(time * .14 + ph) > .35 ? -1 : 1;
      }
      const p = point(gx, gy);
      const hopOffset = (ckey === 'robin_hop' && idx === 1 && !reducedMotion.matches) ? -.006 : 0;
      entries.push({ key: ckey, x: p.x, y: p.y + hopOffset, height: propsScale * csize, index: idx, flip, contact: ckey !== 'duckling_swim' });
    }
  }
  for(const p of world.places){
    const observation = currentClip?.observation;
    const showingHarvest = frame.active && currentClip.collected && observation?.x === p.x && observation?.y === p.y;
    const cycle = p.foodCycle;
    const inSeason = !cycle || ((world.tick + (cycle.phase ?? 0)) % cycle.period) < cycle.open;
    const food = showingHarvest && frame.progress < .65
      ? observation.foodRemaining + currentClip.collected : inSeason ? p.food : 0;
    if (game && /溪流|浅滩$/.test(p.name)) continue;
    const prop = !game && /洞口/.test(p.name) ? null : placeSprite({ ...p, food });
    if (!prop) continue;
    const [key, size] = prop;
    // Leave the cottage threshold open for the deer in both camera layouts.
    const pos = key === 'cottage' ? point(p.x + (riverside ? -1.1 : .43), p.y - .46)
      : key.startsWith('berry_') || key === 'oak' ? point(p.x, p.y - .28) : point(p.x, p.y);
    entries.push({key,...pos,gridX:p.x,gridY:p.y,height:propsScale*size*(.76+.35*(p.y+.5)/world.height),contact:game});
    if(key==='pond'||key==='stream')entries.push({key:'water_ripple',x:pos.x,y:pos.y+.001,height:h*.038,index:Math.floor(time*4)%4});
  }
  const player = point(frame.x, frame.y);
  if (viewPreview && now - viewPreview.start >= 2550) viewPreview = undefined;
  const preview = game && viewPreview && !scene.simulation.running && !scene.simulation.busy ? viewPreview : null;
  const rawPose = preview?.pose ?? frame.pose;
  const pose = (rawPose === 'rest' && !frame.active && manifest.assets.deer_rest_idle) ? 'rest_idle' : rawPose;
  lastPose = frame.pose;
  const diagonalWalk = false;
  const key = 'deer_' + pose;
  const meta = manifest.assets[key];
  const progress = preview ? Math.min(1, (now - preview.start) / 1800) : frame.progress;
  let index = Math.min(meta.frames - 1, Math.floor(progress * meta.frames));
  if (pose === 'idle' || pose === 'rest_idle') {
    const durs = meta.frameDurationsMs;
    if (Array.isArray(durs) && durs.length === meta.frames) {
      const totalMs = durs.reduce((sum, ms) => sum + Math.max(1, ms), 0);
      let t = ((time * 1000) % totalMs + totalMs) % totalMs;
      index = meta.frames - 1;
      for (let i = 0; i < durs.length; i++) {
        if (t < durs[i]) { index = i; break; }
        t -= durs[i];
      }
    } else {
      index = Math.floor(time * (meta.fps || 2)) % meta.frames;
    }
  }
  if (reducedMotion.matches) {
    index = pose === 'rest' || pose === 'sleep' ? meta.frames - 1
      : pose === 'rest_idle' ? 0
        : pose === 'hurt' ? 1
          : pose === 'eat' || pose === 'gather' || pose === 'drink' ? Math.floor(meta.frames / 2) : 0;
  }
  // The concept was measured at approximately 12% of viewport height.
  const deerHeight = game ? Math.min(h * .12 * 1.18 / .80, w * .34)
    : Math.min(h * .216, w * .22) * (.79 + .46 * (frame.y + .5) / world.height);
  if (game) {
    for (const item of entries) {
      if (!item.contact || item.x < -.15 || item.x > 1.15 || item.y < -.15 || item.y > 1.15 || /water|pond|lily_pads|duckling/.test(item.key)) continue;
      const isTree = /oak|willow|pine|stream_old_grove/.test(item.key);
      const isCottage = item.key === 'cottage';
      const rx = item.height * (isCottage ? .30 : isTree ? .24 : .28);
      const alpha = isTree ? CONTACT_SHADOW.alphaTree : isCottage ? CONTACT_SHADOW.alphaProp : CONTACT_SHADOW.alphaShrub;
      paintContactShadow(c, item.x*w, item.y*h, rx, rx * .34, alpha, null, null, daylight);
    }
    const deerRx = deerHeight * .29;
    paintContactShadow(c, player.x*w, player.y*h, deerRx, deerHeight * .082, CONTACT_SHADOW.alphaDeer, deerRx * 2 * CONTACT_SHADOW.offsetRatioX, 3, daylight);
  } else {
    groundShade(c,player.x*w,player.y*h,deerHeight*.22,deerHeight*.057,'#24291166');
  }
  const idleStretch = pose === 'idle' && meta.frames <= 1 && !reducedMotion.matches ? 1 + .006 * Math.sin(now / 820) : 1;
  entries.push({key,...player,y:player.y+.0001,height:deerHeight*idleStretch,index,flip:diagonalWalk ? 1 : facing, isDeer: true});
  const deerFilter = !game ? null
    : daylight === 'night' ? (lampOn ? DEER_RIM_LIGHT.filterNightLamp : DEER_RIM_LIGHT.filterNight)
      : daylight === 'dusk' ? DEER_RIM_LIGHT.filterDusk : DEER_RIM_LIGHT.filterDay;
  let cottagePos = null;
  for(const item of entries.sort((a,b)=>a.y-b.y)){
    if (item.x < -.3 || item.x > 1.3 || item.y < -.2 || item.y > 1.4) continue;
    if (item.key === 'cottage') cottagePos = { x: item.x * w, y: item.y * h - item.height * 0.36, r: item.height * 1.15 };
    const skew = game && !reducedMotion.matches && item.gridX !== undefined
      ? breezeSkewRad(item.key, item.gridX, item.gridY, time) : 0;
    sprite(c,item.key,item.x*w,item.y*h,item.height,item.index??0,item.flip??1,skew,
      game && item.gridX !== undefined ? [item.gridX, item.gridY] : null,
      item.isDeer ? deerFilter : null);
    if (item.isDeer && currentClip && !preview) {
      drawActionEffects(c, player.x*w, player.y*h, deerHeight, frame, index);
    }
  }
  const ambient = game ? [['butterfly',.39,.45,.034,1]] :
    [['butterfly',.39,.50,.047,1],['falling_leaf',.24,.30,.027,.5],['firefly',.61,.64,.02,1.3]];
  for(const [name,x,y,size,speed] of ambient){
    sprite(c,name,(x+.028*Math.sin(time*speed))*w,(y+.022*Math.cos(time*.8*speed))*h,h*size,Math.floor(time*manifest.assets[name].fps)%4);
  }
  if (!game) c.drawImage(art.forest_foreground[0],-w*.065,-h*.10,w*1.13,h*1.20);
  if (game) {
    paintStorybookAtmosphere(c, w, h, now, reducedMotion.matches, art);
    // 夜晚/黄昏且小屋暖灯开启：小屋窗户与小鹿周围暖黄光晕（screen 混合，形成冷暖对比）
    if (lampOn && daylight !== 'day') {
      const lampStrength = daylight === 'night' ? 1.0 : 0.55;
      const flicker = reducedMotion.matches ? 1 : 0.96 + 0.04 * Math.sin(time * 3.8);
      if (cottagePos) paintWarmLampHalo(c, cottagePos.x, cottagePos.y, cottagePos.r, lampStrength * flicker);
      paintWarmLampHalo(c, player.x * w, player.y * h - deerHeight * 0.42, deerHeight * 0.95, lampStrength * 0.82 * flicker);
    }
  }
  if (riverside && scene.learning.goal) {
    const marker = document.getElementById('scene-destination');
    const target = point(scene.learning.goal.x, scene.learning.goal.y);
    marker.style.left = `${target.x * 100}%`;
    marker.style.top = `${target.y * 100}%`;
  }
  if (activity) {
    const horizontalInset = Math.min(w * .5, activity.offsetWidth * .5 + 8);
    const x = Math.max(horizontalInset, Math.min(w - horizontalInset, player.x * w));
    const y = player.y * h - deerHeight * .83 - 9;
    activity.style.transform = `translate(${x}px, ${y}px) translate(-50%, -100%)`;
  }
  paintVisitorLayer(c, { vis, w, h, point, tile, time, now, reducedMotion: reducedMotion.matches });
  if(options.hazardLayer)for(const damage of scene.hazards??[]){
    const [x,y]=damage.position.split(',').map(Number),p=point(x,y);
    c.fillStyle='#773e25';c.beginPath();c.arc(p.x*w+13,p.y*h+3,8,0,Math.PI*2);c.fill();c.fillStyle='#fff2c7';c.font='bold 12px sans-serif';c.textAlign='center';c.fillText('!',p.x*w+13,p.y*h+7);
  }
}
let scheduled=false;
let lastPaint = -Infinity;
function animate(now) {
  const frameInterval = reducedMotion.matches ? 150 : 1000 / 30;
  if (!document.hidden && now - lastPaint >= frameInterval) {
    paint(now);
    lastPaint = now;
  }
  requestAnimationFrame(animate);
}
export function drawWorld(target,state,settings){
  canvas=target;options=settings;
  activity ??= document.getElementById('deer-activity');
  if (lastTick !== state.world.tick) {
    const latest = state.events.at(-1);
    if (lastTick === undefined && latest?.action.type === 'rest' && latest.tick === state.world.tick) {
      currentClip = actionClip(latest, null, state.world.agent);
      elapsed = currentClip.total;
    }
    if (lastTick !== undefined && state.world.tick > lastTick) {
      const views = new Map((state.eventViews ?? []).map(view => [view.tick, view]));
      const events = state.events.filter(event => event.tick > lastTick && event.tick <= state.world.tick);
      for (const event of events) queuedClips.push(actionClip(event, views.get(event.tick), state.world.agent));
      // Keep the scene close to live when a tab returns after a long pause.
      if (queuedClips.length > 4) queuedClips.splice(0, queuedClips.length - 4);
    }
    if (lastTick !== undefined && state.world.tick < lastTick) {
      queuedClips.length = 0;
      currentClip = undefined;
    }
    lastTick = state.world.tick;
  }
  scene=state;
  if(!scheduled){scheduled=true;loadArt(state.scene === 'expedition').then(()=>requestAnimationFrame(animate)).catch(error=>{
    const message=document.querySelector('#error-message');message.textContent='森林素材加载失败：'+error.message;message.classList.remove('hidden');
  });}
}
