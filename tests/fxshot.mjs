// 临时脚本：拍四个植物开火时的特效与香橼模型
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ids = (process.argv[2] || 'puff,lumen,spike,shell').split(',');
const STEPS = { puff: [3, 2], lumen: [30, 6], spike: [2, 4], shell: [20, 6] };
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
for (const id of ids) {
  const [n1, n2] = STEPS[id] || [16, 6];
  await page.evaluate(({ id, n1, n2 }) => {
    window.__test.start({ mode: 'tdm', teamSize: 3, classId: id });
    const g = window.__game;
    for (const c of g.chars) if (c.brain) c.brain = null;
    g.fastForward(1.0);
    const ch = g.player.ch, p = g.player;
    ch.pos.set(-5, 0, -11); ch.yaw = Math.PI / 2;
    const e = g.chars.find((c) => c.team !== ch.team);
    g.paused = true; g.testMode = true;
    const v = new (ch.pos.constructor)();
    const aim = () => {
      e.pos.set(5, 0, -11); e.vel.set(0, 0, 0); e.invuln = 0; e.hp = e.maxHp;
      const o = g.camera.position; e.chest(v);
      const dx = v.x - o.x, dy = v.y - o.y, dz = v.z - o.z;
      p.yaw = Math.atan2(dx, dz); p.pitch = Math.atan2(dy, Math.hypot(dx, dz));
    };
    for (let i = 0; i < 3; i++) { aim(); g.step(1 / 60); }
    g.input.btn[0] = true;
    for (let i = 0; i < n1; i++) { aim(); g.step(1 / 60); }
    window.__aim = aim;
  }, { id, n1, n2 });
  await page.evaluate(() => {
    for (const k of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(k); if (el) el.classList.add('hidden'); }
    window.__view(0, 3.2, -4, 0, 1.1, -11, 50);
  });
  await page.screenshot({ path: path.join(root, 'tests/out/fx_' + id + '0.png') });
  await page.evaluate((n2) => {
    const g = window.__game;
    for (let i = 0; i < n2; i++) { window.__aim(); g.step(1 / 60); }
    g.input.btn[0] = false;
    window.__view(0, 3.2, -4, 0, 1.1, -11, 50);
  }, n2);
  await page.screenshot({ path: path.join(root, 'tests/out/fx_' + id + '1.png') });
}
await browser.close();
console.log(logs.join('\n') || 'no console output');
