// 帧率统计：node tests/fps.mjs [gpu=1] [宽=1440] [高=900] [设备像素比=2] [秒=6] [画质,画质…]
// 在真实显卡上按给定窗口尺寸与设备像素比打开成品，分别在「高」「超高」画质下统计两件事：
//   1) 实际帧率：游戏主循环自己跑若干秒（电脑照常对战），统计 requestAnimationFrame 的帧间隔（受垂直同步上限约束，浏览器里最高 60）；
//   2) 满分辨率单帧耗时：关掉自适应分辨率，同步连续渲染并用 readPixels 强制显卡完成，得到不受垂直同步限制的每帧渲染耗时。
// 场景：spawn = 玩家站在房子前的小路上面向房子（静止机位，画面最重的固定视角）；auto = 自动驾驶（边跑边打）。
// 先把全部组合跑一遍热身（着色器首次编译会拖慢第一批帧），再正式测量。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const gpu = process.argv[2] !== '0', W = Number(process.argv[3] || 1440), H = Number(process.argv[4] || 900), dpr = Number(process.argv[5] || 2), sec = Number(process.argv[6] || 6);
const qualities = (process.argv[7] || 'high,ultra').split(',');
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
const measure = (quality, scenario, sec, warm) => page.evaluate(async (quality, scenario, sec, warm) => {
  const g = window.__game, gl = g.renderer.getContext();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  g.setQuality(quality);
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  g.adaptive = true; g.resScale = 1; g._applyPR(); g.resize();
  const ch = g.player.ch;
  if (scenario === 'spawn') { ch.spawn(-8, 0.5, -Math.PI / 2); g.player.yaw = -Math.PI / 2; g.player.pitch = 0.1; ch.invuln = 1e9; }
  else g.autopilot(true);
  g.paused = false;
  await sleep(warm ? 1200 : 2500);
  const dts = []; let last = performance.now(); const t0 = last;
  await new Promise((res) => { const tick = () => { const t = performance.now(); dts.push(t - last); last = t; if (t - t0 < sec * 1000) requestAnimationFrame(tick); else res(); }; requestAnimationFrame(tick); });
  if (warm) return null;
  dts.shift();
  const s = dts.slice().sort((a, b) => a - b), n = s.length, sum = dts.reduce((p, q) => p + q, 0);
  const pct = (p) => +s[Math.min(n - 1, Math.floor(n * p))].toFixed(1);
  const info = { buf: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight, pr: +g.renderer.getPixelRatio().toFixed(2), resScale: +g.resScale.toFixed(2) };
  const raf = { fps: +(n * 1000 / sum).toFixed(1), avgMs: +(sum / n).toFixed(2), p50: pct(0.5), p95: pct(0.95), p99: pct(0.99), maxMs: +s[n - 1].toFixed(1), slowPct: +(100 * dts.filter((d) => d > 25).length / n).toFixed(1) };
  // 满分辨率单帧耗时：先渲染 30 帧热身，再计时 90 帧
  g.adaptive = false; g.resScale = 1; g._applyPR(); g.resize();
  await sleep(400);
  const px = new Uint8Array(4), N = 90;
  for (let i = 0; i < 30; i++) { g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
  const t1 = performance.now();
  for (let i = 0; i < N; i++) { g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
  const renderMs = (performance.now() - t1) / N;
  const t2 = performance.now();
  for (let i = 0; i < N; i++) g.step(1 / 60);
  const stepMs = (performance.now() - t2) / N;
  g.adaptive = true;
  const dbg = gl.getExtension('WEBGL_debug_renderer_info');
  return { quality, scenario, raf, info, full: { buf: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight, renderMs: +renderMs.toFixed(2), uncappedFps: +(1000 / renderMs).toFixed(1), stepMs: +stepMs.toFixed(2) }, gpu: dbg ? gl.getParameter(dbg.UNMASKED_RENDERER_WEBGL) : '' };
}, quality, scenario, sec, warm);
for (const q of qualities) for (const sc of ['spawn', 'auto']) await measure(q, sc, 1.5, true); // 热身
for (const q of qualities) for (const sc of ['spawn', 'auto']) { const r = await measure(q, sc, sec, false); console.log(JSON.stringify(r)); }
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
