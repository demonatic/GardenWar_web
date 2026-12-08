// 叶片面片 A/B 测帧：node tests/leafab.mjs [宽=1280] [高=720] [每组帧数=8] [轮数=12] [机位JSON]
// 同一个页面会话里交替切换三种状态，在几个固定机位上同步连续渲染，每帧用 readPixels 强制显卡完成：
//   on  = 显示叶片面片（按构建时的绘制顺序）
//   off = 隐藏叶片面片
//   on0 = 显示叶片面片，但改回和其他不透明物体一起按材质排序画（用来量「排在后面画」省了多少）
// 每轮按 on → off → on0 → on0 → off → on 交错，抵消频率漂移与别的进程造成的卡顿；结果取每帧耗时的低分位（p10）。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = Number(process.argv[2] || 1280), H = Number(process.argv[3] || 720), N = Number(process.argv[4] || 8), R = Number(process.argv[5] || 12);
const views = JSON.parse(process.argv[6] || 'null') || [
  ['出生点', [-9, 2.4, 7, 0, 0.6, -3, 60]],
  ['大树', [-15, 2, -1, -22, 6, -6.5, 60]],
  ['树篱近景', [-12, 4.0, -25.5, -12, 4.6, -30, 55]],
  ['篱笆与树篱', [25.5, 1.5, 9, 29.5, 0.8, 13, 55]],
  ['俯瞰全场', [0, 26, 44, 0, 0, 0, 60]],
  ['看天', [-9, 1.6, 7, -9, 6, -3, 60]],
];
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
  args: ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=' + W + ',' + H],
});
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: 1 });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver|useProgram/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 400)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await page.evaluate(() => {
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  const g = window.__game;
  g.setQuality('high'); g.paused = true; g.player.ch.invuln = 1e9;
});
await new Promise((r) => setTimeout(r, 2500));
const res = await page.evaluate(async (views, N, R) => {
  const g = window.__game, gl = g.renderer.getContext(), px = new Uint8Array(4), info = g.renderer.info;
  info.autoReset = false;
  let leaf = null;
  g.scene.traverse((o) => { const m = o.material; if (m && typeof m.customProgramCacheKey === 'function' && m.customProgramCacheKey().startsWith('leaf')) leaf = o; });
  if (!leaf) return 'no leaf mesh';
  const order = leaf.renderOrder, seq = ['on', 'off', 'on0', 'on0', 'off', 'on'];
  const set = (mode) => { leaf.visible = mode !== 'off'; leaf.renderOrder = mode === 'on0' ? 0 : order; };
  const frame = () => { g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); };
  const q = (a, p) => { a.sort((x, y) => x - y); return +a[Math.min(a.length - 1, Math.floor(a.length * p))].toFixed(2); };
  const out = [];
  for (const [name, v] of views) {
    window.__view(...v);
    const ts = { on: [], off: [], on0: [] }, tris = {}, calls = {};
    for (const m of seq) { set(m); for (let i = 0; i < 6; i++) frame(); } // 预热：着色器、阴影贴图、倒影贴图都先画一遍
    for (let round = 0; round < R; round++) {
      for (const m of seq) {
        set(m); info.reset();
        for (let i = 0; i < N; i++) { const t0 = performance.now(); frame(); ts[m].push(performance.now() - t0); }
        tris[m] = Math.round(info.render.triangles / N); calls[m] = Math.round(info.render.calls / N);
      }
    }
    out.push({ name, on: q(ts.on, 0.1), off: q(ts.off, 0.1), on0: q(ts.on0, 0.1), p50: [q(ts.on, 0.5), q(ts.off, 0.5), q(ts.on0, 0.5)], tris: [tris.on, tris.off, tris.on0], calls: [calls.on, calls.off, calls.on0] });
  }
  set('on');
  return { cards: g.world.leafInfo(), out };
}, views, N, R);
console.log(typeof res === 'string' ? res : JSON.stringify(res.cards) + '\n' + res.out.map((r) => JSON.stringify(r)).join('\n'));
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
