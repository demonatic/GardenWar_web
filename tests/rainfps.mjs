// 小雨帧率对比：node tests/rainfps.mjs [画质=high] [宽=1440] [高=900] [设备像素比=2]
// 同一局里固定机位，把雨显 / 隐交替着测「满分辨率单帧耗时」（同步渲染 + readPixels 强制显卡完成，不受垂直同步限制）。
// 每个机位 5 轮 ABBA（每组 10 个样本），报两组的最小值与中位数，以及配对差的中位数。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const quality = process.argv[2] || 'high', W = Number(process.argv[3] || 1440), H = Number(process.argv[4] || 900), dpr = Number(process.argv[5] || 2);
// [x, y, z, 目标 x, y, z, fov]
const VIEWS = [
  [38, 1.7, 0, 60, 6, 5, 60],      // 僵尸老家里面朝东（雨在眼前）
  [38, 1.7, 0, -20, 6, -4, 60],    // 僵尸老家里面朝西
  [-26, 1.7, 0, 0, 9, 0, 60],     // 植物方出生点朝东（雨在 50 米外）
  [-14, 1.7, 0, -40, 7, -4, 60],  // 植物方朝西（雨不在画面里）
];
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  protocolTimeout: 900000, // 四个机位量下来要好几分钟，超过默认的 180 秒协议超时
  args: ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=' + W + ',' + H],
});
const page = await browser.newPage();
await page.setViewport({ width: W, height: H, deviceScaleFactor: dpr });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver|useProgram/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
const res = await page.evaluate(async (quality, views) => {
  const g = window.__game, gl = g.renderer.getContext();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  g.setQuality(quality);
  g.startMatch({ mode: 'tdm', classId: g.chars.find((c) => c.team === 'plants').cls.id, difficulty: 'normal', teamSize: 5, attract: true });
  g.adaptive = false; g.resScale = 1; g._applyPR(); g.resize();
  await sleep(2500);
  g.freeCam = true; // 固定机位：自己摆镜头、自己渲染
  const px = new Uint8Array(4);
  const run = (on, n) => {
    g.rain.streak.visible = g.rain.ripple.visible = g.rain.splash.visible = on;
    for (let i = 0; i < 8; i++) { g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
    const t = performance.now();
    for (let i = 0; i < n; i++) { g.render(1 / 60); gl.readPixels(0, 0, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px); }
    return (performance.now() - t) / n;
  };
  const med = (a) => a.slice().sort((x, y) => x - y)[Math.floor(a.length / 2)];
  const out = [];
  for (const v of views) {
    const c = g.camera;
    c.fov = v[6]; c.updateProjectionMatrix(); c.position.set(v[0], v[1], v[2]); c.lookAt(v[3], v[4], v[5]);
    run(true, 20); // 热身
    const on = [], off = [], diff = [];
    // ABBA 交错：机器发热之类的缓慢漂移不会偏向哪一组
    for (let r = 0; r < 5; r++) {
      const a = run(false, 60), b = run(true, 60), c = run(true, 60), d = run(false, 60);
      off.push(a, d); on.push(b, c); diff.push(b - a, c - d);
    }
    out.push({ view: v.join(','), buf: gl.drawingBufferWidth + 'x' + gl.drawingBufferHeight, offMin: +Math.min(...off).toFixed(2), onMin: +Math.min(...on).toFixed(2), offMed: +med(off).toFixed(2), onMed: +med(on).toFixed(2), diffMed: +med(diff).toFixed(2) });
  }
  return out;
}, quality, VIEWS);
for (const r of res) console.log(JSON.stringify(r));
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
