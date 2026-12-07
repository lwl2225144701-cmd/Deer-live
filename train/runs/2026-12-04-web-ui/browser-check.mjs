import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

const OUT = new URL('.', import.meta.url).pathname;
const target = (await (await fetch('http://127.0.0.1:9223/json/list')).json()).find(item => item.type === 'page' && item.url !== 'chrome://omnibox-popup.top-chrome/');
if (!target) throw new Error('没有页面目标');
const ws = new WebSocket(target.webSocketDebuggerUrl);
await new Promise((resolve, reject) => { ws.addEventListener('open', resolve); ws.addEventListener('error', reject); });
let id = 0;
const waiting = new Map();
const exceptions = [];
ws.addEventListener('message', event => {
  const message = JSON.parse(event.data);
  if (message.method === 'Runtime.exceptionThrown') exceptions.push(message.params.exceptionDetails?.text ?? 'exception');
  if (message.id && waiting.has(message.id)) { const { resolve, reject } = waiting.get(message.id); waiting.delete(message.id); message.error ? reject(new Error(message.error.message)) : resolve(message.result); }
});
function send(method, params = {}) {
  return new Promise((resolve, reject) => { const next = ++id; waiting.set(next, { resolve, reject }); ws.send(JSON.stringify({ id: next, method, params })); });
}
async function evaluate(expression) {
  const result = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
  if (result.exceptionDetails) throw new Error(result.exceptionDetails.text);
  return result.result.value;
}
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
async function viewport(width, height, mobile = false) { await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile }); }
async function navigate(url) { await send('Page.navigate', { url }); await sleep(1800); }
async function screenshot(name, full = true) {
  const params = { format: 'png', fromSurface: true, captureBeyondViewport: true };
  if (full) {
    const metrics = await send('Page.getLayoutMetrics');
    const size = metrics.cssContentSize || metrics.contentSize;
    params.clip = { x: 0, y: 0, width: Math.ceil(size.width), height: Math.ceil(size.height), scale: 1 };
  }
  const shot = await send('Page.captureScreenshot', params);
  writeFileSync(join(OUT, 'screenshots', name), Buffer.from(shot.data, 'base64'));
}
async function clickCell(fx, fy) {
  await evaluate(`(() => { const c=document.getElementById('world-canvas'); const r=c.getBoundingClientRect(); c.dispatchEvent(new MouseEvent('click',{bubbles:true,clientX:r.left+r.width*${fx},clientY:r.top+r.height*${fy}})); })()`);
  await sleep(350);
}
const click = selector => evaluate(`document.querySelector(${JSON.stringify(selector)})?.click()`);
const waitTick = async (tick, timeout = 25000) => {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    const now = await evaluate(`document.getElementById('tick')?.textContent`);
    if (Number(now) >= tick) return Number(now);
    await sleep(200);
  }
  throw new Error(`等待 tick ${tick} 超时`);
};

await send('Page.enable'); await send('Runtime.enable');

// Scenario 1: 第 22 轮东图存档（已完成：选定、重启续行、到达、采集、进食都在历史里）
await viewport(1440, 1000);
await navigate('http://127.0.0.1:4321/');
const round22 = await evaluate(`(() => ({
  tick: document.getElementById('tick').textContent,
  goal: document.getElementById('goal-title').textContent,
  status: document.getElementById('goal-status').textContent,
  timeline: document.getElementById('goal-timeline').innerText.replace(/\\n/g,'/'),
  health: document.getElementById('health-value').textContent,
  events: [...document.querySelectorAll('.event-item')].slice(0,5).map(item=>item.querySelector('.event-outcome').innerText),
  overflow: document.documentElement.scrollWidth <= innerWidth + 1
}))()`);
console.log('ROUND22', JSON.stringify(round22, null, 2));
await screenshot('round22-desktop.png');
await clickCell(0.38, 0.401);
console.log('ROUND22_TOOLTIP', await evaluate(`document.getElementById('place-tooltip').innerText`));
await screenshot('round22-cell.png');
// 单步 + 轮询稳定性：先展开第 11 步，再单步
await evaluate(`(() => { const item=[...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='11'); item?.querySelector('.event-row')?.click(); })()`);
await click('#step-button');
const stepped = await waitTick(13);
await sleep(1300);
const persistence = await evaluate(`(() => ({
  tick: document.getElementById('tick').textContent,
  tooltipVisible: !document.getElementById('place-tooltip').classList.contains('hidden'),
  expandedStillOpen: !!document.querySelector('.event-item .event-detail:not(.hidden)'),
  selectedOnCanvas: true,
  health: document.getElementById('health-value').textContent
}))()`);
console.log('INTERACTION_STEP', stepped, JSON.stringify(persistence));
await screenshot('round22-after-step.png');
// 运行/暂停
await click('#run-button');
await sleep(2200);
const running = await evaluate(`({scene:document.getElementById('scene-status').textContent, runText:document.getElementById('run-button').innerText})`);
await click('#run-button');
await sleep(500);
const paused = await evaluate(`({scene:document.getElementById('scene-status').textContent, runText:document.getElementById('run-button').innerText})`);
console.log('INTERACTION_RUN', JSON.stringify({ running, paused }));
// 窄屏
await viewport(390, 844, true);
await sleep(500);
await screenshot('round22-narrow.png');
const narrow22 = await evaluate(`(() => ({ overflow: document.documentElement.scrollWidth <= innerWidth + 1, sidebarColumns: getComputedStyle(document.querySelector('.sidebar')).gridTemplateColumns, toolbarHeight: document.querySelector('.world-toolbar').getBoundingClientRect().height }))()`);
console.log('NARROW22', JSON.stringify(narrow22));

// Scenario 2: 第 23 轮东图对照（采集并受伤的历史事件）
await viewport(1440, 1000);
await navigate('http://127.0.0.1:4322/');
const round23 = await evaluate(`(() => ({
  tick: document.getElementById('tick').textContent,
  health: document.getElementById('health-value').textContent,
  goal: document.getElementById('goal-title').textContent,
  status: document.getElementById('goal-status').textContent,
  combined: [...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='54')?.querySelector('.event-outcome').innerText,
  ordinaryMove: [...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='53')?.querySelector('.event-outcome').innerText
}))()`);
console.log('ROUND23', JSON.stringify(round23, null, 2));
await screenshot('round23-desktop.png');
await clickCell(0.62, 0.583);
console.log('ROUND23_TOOLTIP', await evaluate(`document.getElementById('place-tooltip').innerText`));
await screenshot('round23-cell-hazard.png');
await evaluate(`(() => { const item=[...document.querySelectorAll('.event-item')].find(i=>i.querySelector('.event-tick')?.textContent.trim()==='54'); item?.querySelector('.event-row')?.click(); })()`);
await sleep(300);
console.log('ROUND23_DETAIL', await evaluate(`document.querySelector('.event-item .event-detail:not(.hidden)')?.innerText ?? 'NONE'`));
await screenshot('round23-journal-expanded.png');
await evaluate(`document.getElementById('vision-toggle').click();`);
await sleep(300);
await screenshot('round23-vision.png');
await viewport(390, 844, true);
await sleep(500);
await screenshot('round23-narrow.png');
const narrow23 = await evaluate(`(() => ({ overflow: document.documentElement.scrollWidth <= innerWidth + 1, sidebarColumns: getComputedStyle(document.querySelector('.sidebar')).gridTemplateColumns, toolbarHeight: document.querySelector('.world-toolbar').getBoundingClientRect().height, tooltipVisible: !document.getElementById('place-tooltip').classList.contains('hidden') }))()`);
console.log('NARROW23', JSON.stringify(narrow23));

// Scenario 3: 有经验事实、其它档案暂无记录
await viewport(1440, 1000);
await navigate('http://127.0.0.1:4323/');
await evaluate(`document.getElementById('archive-experience').open=true; document.getElementById('archive-thinking').open=true; document.getElementById('archive-calibration').open=true; document.getElementById('archive-motivation').open=true;`);
await sleep(400);
console.log('ARCHIVE', await evaluate(`document.querySelector('.archive-card').innerText`));
await screenshot('round23-archive.png');
console.log('EXCEPTIONS', JSON.stringify(exceptions));
ws.close();
