// 屋顶闪烁诊断：node tests/roofmove.mjs '<JSON>'
// JSON: { gpu?: 真实显卡, html?: 页面文件（默认 dist/index.html）, seed?: 随机数种子（固定场景）, axis?: 'right' | 'up'（镜头横移 / 升降，默认 right）,
//         views: [[x,y,z,tx,ty,tz,fov, 可选 rect=[x0,y0,x1,y1]（左上角为原点的比例）],...], steps: [位移的米数,...], configs: [{ name, js }] }
// 场景固定：主菜单演示强制为团队死斗并暂停（电脑、粒子都不动），每个配置下在每个机位上沿镜头右方向（或上方向）
// 移动若干步（模拟走路 / 跳跃时相邻几帧的镜头位置），各渲染一帧并读回屋顶区域的像素。统计三个量（单位：8 位色阶）：
//   一阶差 = 相邻两帧的平均像素差；被整体视差主导，只作参考。
//   二阶差 = f(t-1) - 2 f(t) + f(t+1) 的平均绝对值；平滑画面匀速平移时很小，混叠 / 闪烁会让它变大。
//   行均二阶差 = 先按像素行求亮度均值（抹掉瓦片竖缝与视差，只留下横向条纹），再对这条行均值曲线求二阶差。
//              屋顶的「条纹」就是每行瓦下缘的亮线，这项直接度量它在镜头移动时抖不抖。
//   条纹对比 = 静止一帧里相邻两行亮度均值的平均差：越大说明画面上的横向条纹越明显。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const cfg = JSON.parse(process.argv[2] || '{}');
const views = cfg.views || [[-10, 2.2, 2, -36, 10, 0, 60, [0.44, 0.42, 0.66, 0.56]]], steps = cfg.steps || [0, 0.03, 0.06, 0.09], configs = cfg.configs || [{ name: 'base', js: '' }];
const axis = cfg.axis === 'up' ? 'up' : 'right';
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: cfg.gpu ? ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=1280,720'] : ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
// seed: 固定页面里的随机数（屋瓦配色等是随机的），两次加载得到完全相同的场景，新旧构建才能逐像素对比
if (cfg.seed) await page.evaluateOnNewDocument((seed) => {
  let s = seed >>> 0;
  Math.random = () => { s = (s * 1664525 + 1013904223) >>> 0; return s / 4294967296; };
}, cfg.seed);
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver|useProgram/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));
await page.goto(pathToFileURL(path.join(root, cfg.html || 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await page.evaluate(() => {
  for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); }
  // 主菜单的背景演示是随机模式（团队死斗 / 据点争夺），这里固定成团队死斗并暂停，保证每次测量的场景完全一样
  const g = window.__game;
  g.startMatch({ mode: 'tdm', classId: 'puff', difficulty: 'normal', teamSize: 5, attract: true });
  g.paused = true;
});
await mkdir(path.join(root, 'tests/out'), { recursive: true });
// 渲染一帧并在同一次页面调用里读回指定区域的像素（帧缓冲不会保留到下一次调用）；返回亮度与行均值
const grab = (v, rect) => page.evaluate((v, rect) => {
  window.__view(...v);
  const g = window.__game, gl = g.renderer.getContext(), W = gl.drawingBufferWidth, H = gl.drawingBufferHeight;
  const x0 = Math.round(W * rect[0]), x1 = Math.round(W * rect[2]);
  const y0 = Math.round(H * (1 - rect[3])), y1 = Math.round(H * (1 - rect[1])); // 读回的行号从下往上
  const w = x1 - x0, h = y1 - y0;
  const buf = new Uint8Array(w * h * 4);
  gl.readPixels(x0, y0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, buf);
  const lum = new Array(w * h), rows = new Array(h).fill(0);
  for (let y = 0; y < h; y++) {
    let s = 0;
    for (let x = 0; x < w; x++) { const i = (y * w + x) * 4, l = 0.2126 * buf[i] + 0.7152 * buf[i + 1] + 0.0722 * buf[i + 2]; lum[y * w + x] = l; s += l; }
    rows[y] = s / w;
  }
  return { lum, rows };
}, v, rect);
const mean = (x) => +(x.reduce((p, q) => p + q, 0) / x.length).toFixed(2);
for (const c of configs) {
  if (c.js) await page.evaluate(c.js);
  for (let vi = 0; vi < views.length; vi++) {
    const v = views[vi], rect = v[7] || [0.2, 0.2, 0.8, 0.8];
    // 镜头的右方向（水平）与上方向（竖直）
    const fx = v[3] - v[0], fy = v[4] - v[1], fz = v[5] - v[2], fl = Math.hypot(fx, fz) || 1, rx = -fz / fl, rz = fx / fl;
    const fr = [];
    for (let si = 0; si < steps.length; si++) {
      const s = steps[si];
      const vv = axis === 'up' ? [v[0], v[1] + s, v[2], v[3], v[4] + s, v[5], v[6]] : [v[0] + rx * s, v[1], v[2] + rz * s, v[3] + rx * s, v[4], v[5] + rz * s, v[6]];
      fr.push(await grab(vv, rect));
      if (si === 0) await page.screenshot({ path: path.join(root, 'tests/out/' + c.name + '_v' + vi + '.png') });
    }
    const n = fr[0].lum.length, nr = fr[0].rows.length;
    const d1 = [], d2 = [], r2 = [];
    for (let t = 1; t < fr.length; t++) {
      let d = 0; const a = fr[t - 1].lum, b = fr[t].lum;
      for (let i = 0; i < n; i++) d += Math.abs(a[i] - b[i]);
      d1.push(+(d / n).toFixed(2));
    }
    for (let t = 1; t < fr.length - 1; t++) {
      let d = 0, r = 0; const a = fr[t - 1].lum, b = fr[t].lum, e = fr[t + 1].lum, ra = fr[t - 1].rows, rb = fr[t].rows, re = fr[t + 1].rows;
      for (let i = 0; i < n; i++) d += Math.abs(a[i] - 2 * b[i] + e[i]);
      for (let y = 0; y < nr; y++) r += Math.abs(ra[y] - 2 * rb[y] + re[y]);
      d2.push(+(d / n).toFixed(2)); r2.push(+(r / nr).toFixed(2));
    }
    let sc = 0; const p0 = fr[0].rows;
    for (let y = 1; y < nr; y++) sc += Math.abs(p0[y] - p0[y - 1]);
    console.log(c.name.padEnd(12), 'view' + vi, axis, '一阶差', mean(d1), '二阶差', mean(d2), '行均二阶差', mean(r2), '条纹对比', +(sc / (nr - 1)).toFixed(2));
  }
}
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
