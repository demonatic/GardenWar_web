// 对局截图：node tests/gshot.mjs <前缀> [mode=tdm] [classId=puff] [teamSize=5]
// 电脑代打，快进到 TIMES（秒，逗号分隔，默认 6,20,40）后用完整渲染管线（含后处理）渲染一帧并截图（带 HUD）
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prefix = process.argv[2] || 'g';
const cfg = { mode: process.argv[3] || 'tdm', classId: process.argv[4] || 'puff', teamSize: +(process.argv[5] || 5) };
const times = (process.env.TIMES || '6,20,40').split(',').map(Number);
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 60000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });
await page.evaluate((cfg) => {
  const g = window.__game;
  window.__test.start(cfg); g.autopilot(true); g.paused = true;
  g.freeCam = true; g.adaptive = false; g.resScale = 1; g._applyPR(); g.resize();
}, cfg);
let prev = 0;
for (let i = 0; i < times.length; i++) {
  const s = await page.evaluate((sec) => { const g = window.__game; g.fastForward(sec); g.render(0.016); return g.stats(); }, times[i] - prev);
  prev = times[i];
  await page.screenshot({ path: path.join(root, 'tests/out/' + prefix + i + '.png') });
  console.log('t=' + s.time + ' mode=' + s.mode + ' score=' + JSON.stringify(s.score) + ' proj=' + s.proj);
}
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); }
