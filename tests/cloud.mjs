// 云参数对比：node tests/cloud.mjs '<JSON>'
// JSON: { gpu?: 是否用真实显卡, views: [[x,y,z,tx,ty,tz,fov],...], configs: [{ name, js }, ...] }
// 在同一个页面会话里依次套用每组配置（js 在页面里执行，可用 window.__game），每组拍一遍机位，
// 输出 tests/out/<name><序号>.png。云的形状要在同一会话里比较（跨次截图有随机性）。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(process.argv[2] || '{}');
const views = cfg.views || [], configs = cfg.configs || [{ name: 'base', js: '' }];
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: cfg.gpu ? ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=1280,720'] : ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
const t0 = Date.now();
for (;;) {
  const ok = await page.evaluate(() => typeof window.__view === 'function' && window.__ready === true);
  if (ok || Date.now() - t0 > 240000) break;
  await new Promise((r) => setTimeout(r, 250));
}
console.log('ready', ((Date.now() - t0) / 1000).toFixed(1) + 's');
await page.evaluate(() => { for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); } });
await mkdir(path.join(root, 'tests/out'), { recursive: true });
for (const c of configs) {
  if (c.js) { const r = await page.evaluate(c.js); if (r !== undefined && r !== null) console.log('[' + c.name + '] ->', JSON.stringify(r)); }
  for (let i = 0; i < views.length; i++) {
    await page.evaluate((v) => window.__view(...v), views[i]);
    await page.screenshot({ path: path.join(root, 'tests/out/' + c.name + i + '.png') });
  }
}
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));