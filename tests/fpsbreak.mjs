// 帧耗时分解：node tests/fpsbreak.mjs [gpu=1] [宽=1440] [高=900] [设备像素比=2] [画质,画质…]
// 静态机位（房子前的小路上面向房子）、满分辨率、同步渲染并用 readPixels 强制显卡完成。
// 每种配置轮流测 3 轮、每轮 40 帧，取最小值（显卡频率会随负载爬升，轮流测 + 取最小值可以抵消漂移）：
//   all            全部开启
//   noAO           关环境光遮蔽
//   noVol          关体积光
//   noRefl         关积水 / 泳池倒影（不再渲染倒影那一遍，砖面与水面也不再采样倒影贴图）
//   noPost         不走后处理：阴影 + 倒影 + 场景直接画到屏幕
//   noPostNoShadow 再关阴影（材质不再采样阴影贴图，也不画阴影贴图）
//   sceneOnly      只画场景
// 另外单独给三个通道计时：倒影那一遍、主场景（采样阴影但不重画阴影贴图）、阴影贴图 + 主场景。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const gpu = process.argv[2] !== '0', W = Number(process.argv[3] || 1440), H = Number(process.argv[4] || 900), dpr = Number(process.argv[5] || 2);
const qualities = (process.argv[6] || 'high,ultra').split(',');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: (gpu ? ['--no-sandbox', '--ignore-gpu-blocklist'] : ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist']).concat(['--window-size=' + W + ',' + H]),
});
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: dpr });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver|useProgram/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
const measure = (quality) => page.evaluate(async (quality) => {
  const g = window.__game, gl = g.renderer.getContext(), r = g.renderer, W = g.world;
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  g.setQuality(quality);
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  g.adaptive = false; g.resScale = 1; g._applyPR(); g.resize();
  const ch = g.player.ch;
  ch.spawn(-8, 0.5, -Math.PI / 2); g.player.yaw = -Math.PI / 2; g.player.pitch = 0.1; ch.invuln = 1e9;
  await sleep(1500);
  g.paused = true; // 冻结模拟：场景静止，只测渲染
  const px = new Uint8Array(4);
  const sync = () => gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
  const frame = () => { g.render(1 / 60); sync(); };
  const scene = () => { r.shadowMap.needsUpdate = true; if (W.beforeRender) W.beforeRender(g.camera, r); r.render(g.scene, g.camera); sync(); };
  const bare = () => { r.render(g.scene, g.camera); sync(); };
  const time = (fn, N = 40, warm = 12) => { for (let i = 0; i < warm; i++) fn(); const t = performance.now(); for (let i = 0; i < N; i++) fn(); return (performance.now() - t) / N; };
  const base = () => { g.post.ao.enabled = true; g.post.cinema.volOn = true; W.reflect.enabled = true; W.poolReflect.enabled = true; W.sun.castShadow = true; };
  const cfgs = [
    ['all', base, frame],
    ['noAO', () => { g.post.ao.enabled = false; }, frame],
    ['noVol', () => { g.post.cinema.volOn = false; }, frame],
    ['noRefl', () => { W.reflect.enabled = false; W.poolReflect.enabled = false; }, frame],
    ['noPost', base, scene],
    ['noPostNoShadow', () => { W.sun.castShadow = false; }, scene],
    ['sceneOnly', () => { W.sun.castShadow = false; W.reflect.enabled = false; W.poolReflect.enabled = false; }, bare]
  ];
  const res = { quality, buf: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight }, best = {};
  const rounds = [];
  for (let round = 0; round < 3; round++) {
    const row = {};
    for (const [name, apply, fn] of cfgs) { apply(); const t = time(fn); row[name] = +t.toFixed(2); if (best[name] === undefined || t < best[name]) best[name] = t; }
    rounds.push(row);
  }
  base();
  for (const k in best) best[k] = +best[k].toFixed(2);
  res.best = best; res.rounds = rounds;
  // 单独给三个通道计时
  const cnt = (fn) => { r.info.autoReset = false; r.info.reset(); fn(); const o = { calls: r.info.render.calls, tris: r.info.render.triangles }; r.info.autoReset = true; return o; };
  const pcfgs = [
    ['reflOnly', () => { r.shadowMap.needsUpdate = false; W.reflect.render(g.camera); sync(); }, () => W.reflect.render(g.camera)],
    ['mainOnly', () => { r.shadowMap.needsUpdate = false; r.render(g.scene, g.camera); sync(); }, () => r.render(g.scene, g.camera)],
    ['shadowPlusMain', () => { r.shadowMap.needsUpdate = true; r.render(g.scene, g.camera); sync(); }, () => { r.shadowMap.needsUpdate = true; r.render(g.scene, g.camera); }]
  ];
  const pb = {};
  for (let round = 0; round < 3; round++) for (const [name, fn] of pcfgs) { const t = time(fn, 40, 10); if (pb[name] === undefined || t < pb[name]) pb[name] = t; }
  res.passes = { reflOnlyMs: +pb.reflOnly.toFixed(2), refl: cnt(pcfgs[0][2]), mainOnlyMs: +pb.mainOnly.toFixed(2), main: cnt(pcfgs[1][2]), shadowPlusMainMs: +pb.shadowPlusMain.toFixed(2) };
  res.passes.shadowTris = cnt(pcfgs[2][2]).tris - res.passes.main.tris;
  res.frame = cnt(frame);
  g.paused = false;
  return res;
}, quality);
for (const q of qualities) { const r = await measure(q); console.log(JSON.stringify(r)); }
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
