// A/B 取色：node tests/ab.mjs '<JSON>'
// JSON: { gpu?: 是否用真实显卡, views: [[x,y,z,tx,ty,tz,fov],...], probes: [[u,v,r],...], configs: [{ name, js }, ...] }
// 在同一个页面会话里依次套用每组配置（js 在页面里执行，可用 window.__game），渲染每个机位，
// 读回每个探针（归一化坐标 u,v 与半径 r 的方形区域）的平均颜色。跨次截图有随机性，所以对比都在同一会话里做。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(process.argv[2] || '{}');
const views = cfg.views || [], probes = cfg.probes || [], configs = cfg.configs || [{ name: 'base', js: '' }];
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
await page.evaluate(() => { for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); } window.__game.world.cloud.uCloudAmt.value = 0; });
// 渲染与读像素必须在同一次页面调用里：帧缓冲不会保留到下一次调用（合成后即清空）
const read = (view, probes) => page.evaluate((view, probes) => {
  window.__view(...view);
  const g = window.__game, gl = g.renderer.getContext(), W = gl.drawingBufferWidth, H = gl.drawingBufferHeight, buf = new Uint8Array(4);
  return probes.map(([u, v, r]) => {
    let R = 0, G = 0, B = 0, n = 0;
    const cx = Math.round(u * W), cy = Math.round((1 - v) * H);
    for (let dy = -r; dy <= r; dy++) for (let dx = -r; dx <= r; dx++) {
      gl.readPixels(cx + dx, cy + dy, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, buf);
      R += buf[0]; G += buf[1]; B += buf[2]; n++;
    }
    return [Math.round(R / n), Math.round(G / n), Math.round(B / n)];
  });
}, view, probes);
for (const c of configs) {
  if (c.js) { const r = await page.evaluate(c.js); if (r !== undefined && r !== null) console.log('[' + c.name + '] ->', JSON.stringify(r)); }
  for (let i = 0; i < views.length; i++) {
    const vals = await read(views[i], probes);
    console.log(c.name.padEnd(14), 'view' + i, vals.map((p) => '(' + p.join(',') + ')').join(' '));
  }
}
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));