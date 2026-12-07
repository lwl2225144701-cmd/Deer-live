import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
const OUT = new URL('.', import.meta.url).pathname;
const target = (await (await fetch('http://127.0.0.1:9223/json/list')).json()).find(item => item.type === 'page' && !item.url.startsWith('chrome://'));
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
let id = 0; const waiting = new Map(); const exceptions = [];
ws.addEventListener('message', event => { const m = JSON.parse(event.data); if (m.method === 'Runtime.exceptionThrown') exceptions.push(m.params.exceptionDetails?.text ?? 'exception'); if (m.id && waiting.has(m.id)) { const { resolve, reject } = waiting.get(m.id); waiting.delete(m.id); m.error ? reject(new Error(m.error.message)) : resolve(m.result); } });
const send = (method, params = {}) => new Promise((resolve, reject) => { const next = ++id; waiting.set(next, { resolve, reject }); ws.send(JSON.stringify({ id: next, method, params })); });
async function evaluate(expression) { const r = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }); if (r.exceptionDetails) throw new Error(r.exceptionDetails.text); return r.result.value; }
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const viewport = (width, height, mobile = false) => send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile });
async function navigate(url) { await send('Page.navigate', { url }); await sleep(1800); }
async function screenshot(name) { const m = await send('Page.getLayoutMetrics'); const size = m.cssContentSize || m.contentSize; const shot = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: true, clip: { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 } }); writeFileSync(join(OUT, 'screenshots', name), Buffer.from(shot.data, 'base64')); }
async function clickCell(fx, fy) { await evaluate(`(() => { const c=document.getElementById('world-canvas'); const r=c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.left+r.width*${fx},clientY:r.top+r.height*${fy}})); })()`); await sleep(300); }
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
async function waitTick(tick) { const start = Date.now(); while (Date.now() - start < 30000) { const now = Number(await evaluate(`document.getElementById('tick')?.textContent`)); if (now >= tick) return now; await sleep(200); } throw new Error('tick timeout'); }
await send('Page.enable'); await send('Runtime.enable');

// 1. 第 23 轮东图对照：采集并受伤、普通移动、旧伤图层
await viewport(1440, 1000);
await navigate('http://127.0.0.1:4322/');
await screenshot('round23-desktop.png');
await evaluate(`document.getElementById('vision-toggle').click()`); await sleep(300);
await screenshot('round23-vision-hazard.png');
await clickCell(0.62, 0.583);
const tooltip = await evaluate(`document.getElementById('place-tooltip').innerText`);
await screenshot('round23-cell-hazard.png');
await evaluate(`(() => { const item=[...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='54'); item?.querySelector('.event-row')?.click(); })()`); await sleep(300);
const journal = await evaluate(`(() => { const combined=[...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='54')?.innerText; const move=[...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='53')?.innerText; return {combined,move,detail:document.querySelector('.event-item .event-detail:not(.hidden)')?.innerText}; })()`);
await screenshot('round23-journal-expanded.png');
await viewport(390, 844, true); await sleep(500);
await screenshot('round23-narrow.png');
const narrow23 = await evaluate(`(() => ({overflow: document.documentElement.scrollWidth<=innerWidth+1, columns:getComputedStyle(document.querySelector('.sidebar')).gridTemplateColumns, toolbar:document.querySelector('.world-toolbar').getBoundingClientRect().height, tooltipVisible:!document.getElementById('place-tooltip').classList.contains('hidden')}))()`);

// 2. 第 22 轮东图隔离存档：目标、到达、采集、进食时间线；单步/运行/暂停与轮询保持
await viewport(1440, 1000);
await navigate('http://127.0.0.1:4321/');
const round22 = await evaluate(`(() => ({tick:document.getElementById('tick').textContent, goal:document.getElementById('goal-title').textContent, status:document.getElementById('goal-status').textContent, timeline:document.getElementById('goal-timeline').innerText.replace(/\\n/g,'/'), health:document.getElementById('health-value').textContent, events:[...document.querySelectorAll('.event-item')].slice(0,4).map(i=>i.querySelector('.event-tick').textContent+':'+i.querySelector('.event-outcome').innerText.replace(/\\n/g,' '))}))()`);
await screenshot('round22-desktop.png');
await clickCell(0.38, 0.401);
await screenshot('round22-cell.png');
await viewport(390, 844, true); await sleep(500);
await screenshot('round22-narrow.png');
const narrow22 = await evaluate(`(() => ({overflow: document.documentElement.scrollWidth<=innerWidth+1, columns:getComputedStyle(document.querySelector('.sidebar')).gridTemplateColumns, toolbar:document.querySelector('.world-toolbar').getBoundingClientRect().height}))()`);
await viewport(1440, 1000); await sleep(400);
await evaluate(`(() => { const item=[...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='11'); item?.querySelector('.event-row')?.click(); })()`);
await click('#step-button'); const tickAfterStep = await waitTick(13); await sleep(1300);
const persistence = await evaluate(`(() => ({tick:document.getElementById('tick').textContent, tooltip:!document.getElementById('place-tooltip').classList.contains('hidden'), expanded:!!document.querySelector('.event-item .event-detail:not(.hidden)')}))()`);
await screenshot('round22-after-step.png');
await click('#run-button'); await sleep(2200);
const running = await evaluate(`({scene:document.getElementById('scene-status').textContent, label:document.getElementById('run-button').innerText.replace(/\\n/g,' ')})`);
await click('#run-button'); await sleep(600);
const paused = await evaluate(`({scene:document.getElementById('scene-status').textContent, label:document.getElementById('run-button').innerText.replace(/\\n/g,' '), tooltip:!document.getElementById('place-tooltip').classList.contains('hidden'), expanded:!!document.querySelector('.event-item .event-detail:not(.hidden)')})`);

// 3. 档案：经验事实已有，其它为暂无记录
await navigate('http://127.0.0.1:4323/');
await evaluate(`for (const id of ['archive-experience','archive-thinking','archive-calibration','archive-motivation']) document.getElementById(id).open=true;`); await sleep(400);
const archive = await evaluate(`document.querySelector('.archive-card').innerText`);
await screenshot('round23-archive.png');
console.log(JSON.stringify({ tooltip, journal, narrow23, round22, narrow22, tickAfterStep, persistence, running, paused, archive, exceptions }, null, 2));
ws.close();
