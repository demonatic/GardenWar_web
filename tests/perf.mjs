// 性能与稳定性检查：模拟耗时、7v7 对局、画质切换、连续重开
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 60000 });
const out = await page.evaluate(async () => {
  const g = window.__game, res = {};
  g.paused = true;
  const bench = (cfg, sec) => {
    window.__test.start(cfg); g.autopilot(true);
    g.fastForward(2);
    const t0 = performance.now(), n = Math.round(sec * 30);
    for (let i = 0; i < n; i++) g.step(1 / 30);
    const ms = (performance.now() - t0) / n;
    const s = g.stats();
    return { msPerStep: +ms.toFixed(3), chars: s.chars.length, proj: s.proj, calls: g.renderer.info.render.calls, tris: g.renderer.info.render.triangles };
  };
  res.tdm5 = bench({ mode: 'tdm', teamSize: 5, classId: 'puff' }, 20);
  res.tdm7 = bench({ mode: 'tdm', teamSize: 7, classId: 'shell' }, 20);
  res.garden7 = bench({ mode: 'garden', teamSize: 7, classId: 'lumen' }, 40);
  // 画质切换
  const q = [];
  for (const v of ['low', 'medium', 'high', 'ultra']) { g.setQuality(v); g.step(1 / 30); g.renderer.render(g.scene, g.camera); q.push(v + ':' + g.renderer.info.render.calls + 'calls'); }
  res.quality = q;
  // 连续重开 6 局，检查对象是否堆积
  const before = { scene: g.scene.children.length, geo: g.renderer.info.memory.geometries };
  for (let i = 0; i < 6; i++) { window.__test.start({ mode: ['tdm', 'conquest', 'garden'][i % 3], teamSize: 5, classId: 'puff' }); g.fastForward(3); }
  res.leak = { sceneBefore: before.scene, sceneAfter: g.scene.children.length, geoBefore: before.geo, geoAfter: g.renderer.info.memory.geometries, cols: g.world.cols.list.length };
  // 花园模式连续两局完整跑完
  return res;
});
console.log(JSON.stringify(out, null, 1));
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); }
