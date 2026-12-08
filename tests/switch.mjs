// 阵亡换职业 + 狙击开镜 检查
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

const r1 = await page.evaluate(() => {
  const g = window.__game;
  g.paused = true;
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  const ch = g.player.ch;
  g.fastForward(1.7);
  ch.kills = 3; ch.dmgDealt = 250; ch.ult = 60;
  ch.takeDamage(9999, g.chars.find((c) => c.team !== ch.team), {});
  g.fastForward(0.5);
  const dead = { alive: ch.alive, respawnT: +ch.respawnT.toFixed(1), chars: g.chars.length };
  const ok = g.switchClass('shell');
  const n = g.player.ch;
  return { dead, ok, now: n.classId, alive: n.alive, team: n.team, kills: n.kills, dmg: n.dmgDealt, ult: Math.round(n.ult), chars: g.chars.length, old: g.chars.includes(ch), bad: g.switchClass('office') };
});
console.log('阵亡换职业:', JSON.stringify(r1));
await page.evaluate(() => { const g = window.__game; g.fastForward(0.4); g.renderer.render(g.scene, g.camera); });
await page.screenshot({ path: path.join(root, 'tests/out/sw_death.png') });

const r2 = await page.evaluate(() => {
  const g = window.__game;
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'spike' });
  const p = g.player;
  g.fastForward(0.3);
  g.input.btn[2] = true;
  for (let i = 0; i < 30; i++) g.step(1 / 30);
  const ch = p.ch;
  g.renderer.render(g.scene, g.camera);
  return { adsT: +p.adsT.toFixed(2), fov: +g.camera.fov.toFixed(1), rigVisible: ch.rig.root.visible, spread: +p.spread.toFixed(4) };
});
console.log('开镜:', JSON.stringify(r2));
await page.screenshot({ path: path.join(root, 'tests/out/sw_scope.png') });
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 20).join('\n')); }
