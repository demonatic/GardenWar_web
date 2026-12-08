// 草叶 A/B 测帧：node tests/grassab.mjs [宽=1280] [高=720] [设备像素比=1] [每组帧数=60] [机位JSON]
// 同一个页面会话里交替切换「几何体草叶」与「旧的贴图面片草」，在几个固定机位上同步连续渲染，
// 每帧用 readPixels 强制显卡完成，得到不受垂直同步限制的每帧耗时（ABBA 交错，抵消频率漂移）。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const W = Number(process.argv[2] || 1280), H = Number(process.argv[3] || 720), dpr = Number(process.argv[4] || 1), N = Number(process.argv[5] || 60);
const views = JSON.parse(process.argv[6] || 'null') || [
  ['出生点', [-9, 2.4, 7, 0, 0.6, -3, 60]],
  ['低机位', [16, 0.9, 14, 4, 0.2, 2, 55]],
  ['俯瞰草地', [-20, 2.2, 12, -10, 0.5, 4, 60]],
  ['看天', [-9, 1.6, 7, -9, 6, -3, 60]],
];
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
  args: ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=' + W + ',' + H],
});
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: dpr });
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
const res = await page.evaluate(async (views, N) => {
  const g = window.__game, W = g.world, gl = g.renderer.getContext(), px = new Uint8Array(4), info = g.renderer.info;
  info.autoReset = false;
  const frame = () => { info.reset(); g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); };
  const time = (mode) => {
    W.setGrass(mode);
    for (let i = 0; i < 12; i++) frame();
    info.reset();
    const t0 = performance.now();
    for (let i = 0; i < N; i++) { info.reset(); g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
    const ms = (performance.now() - t0) / N;
    return { ms: +ms.toFixed(2), tris: info.render.triangles, calls: info.render.calls, info: mode === 'blades' ? W.grassInfo() : null };
  };
  const out = [];
  for (const [name, v] of views) {
    window.__view(...v);
    const a1 = time('blades'), b1 = time('cards'), b2 = time('cards'), a2 = time('blades');
    out.push({ name, blades: +((a1.ms + a2.ms) / 2).toFixed(2), cards: +((b1.ms + b2.ms) / 2).toFixed(2), a1: a1.ms, a2: a2.ms, b1: b1.ms, b2: b2.ms,
      trisBlades: a1.tris, trisCards: b1.tris, callsBlades: a1.calls, callsCards: b1.calls, verts: a1.info && a1.info.verts, tiles: a1.info && a1.info.visible });
  }
  W.setGrass('blades');
  return out;
}, views, N);
for (const r of res) console.log(JSON.stringify(r));
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
