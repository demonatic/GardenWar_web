// 临时脚本：为指定职业的模型拍正面 / 斜侧 / 背面三视图
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ids = (process.argv[2] || 'puff,lumen,spike,office').split(',');
const [PX, PZ] = (process.env.POS || '-6,12').split(',').map(Number);
const YAW = Number(process.env.YAW || 0.75);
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
await page.evaluate(() => { for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); } });
for (const id of ids) {
  const views = await page.evaluate(({ id, px, pz, yaw0, run }) => {
    window.__test.start({ mode: 'tdm', teamSize: 3, classId: id });
    const g = window.__game;
    g.fastForward(1.0);
    const ch0 = g.player.ch;
    ch0.pos.set(px, 0, pz);
    ch0.yaw = yaw0;
    if (run) { g.testMode = true; g.paused = true; g.input.keys.add('KeyW'); g.fastForward(0.37); ch0.pos.set(px, 0, pz); ch0.yaw = yaw0; }
    g.fastForward(0.1);
    g.paused = true;
    for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); }
    const ch = g.player.ch, p = ch.pos, yaw = ch.yaw;
    const fx = Math.sin(yaw), fz = Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    const top = ch.rig.top || ch.cls.height, h = top * 0.5, d = top * 1.9 + 0.6;
    return [
      [p.x + fx * d, p.y + h + 0.25, p.z + fz * d, p.x, p.y + h, p.z, 40],
      [p.x + (fx + rx) * d * 0.75, p.y + h + 0.6, p.z + (fz + rz) * d * 0.75, p.x, p.y + h, p.z, 40],
      [p.x - fx * d, p.y + h + 0.25, p.z - fz * d, p.x, p.y + h, p.z, 40],
      [p.x + (fx * 0.9 + rx * 0.55) * d, p.y + h * 1.2 + 0.25, p.z + (fz * 0.9 + rz * 0.55) * d, p.x, p.y + h * 1.2, p.z, 40],
    ];
  }, { id, px: PX, pz: PZ, yaw0: YAW, run: !!process.env.RUN });
  for (let i = 0; i < views.length; i++) {
    await page.evaluate((v) => window.__view(...v), views[i]);
    await page.screenshot({ path: path.join(root, 'tests/out/rig_' + id + i + '.png') });
  }
}
await browser.close();
console.log(logs.join('\n') || 'no console output');
