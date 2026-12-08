// 爆炸特效截图：node tests/explosion.mjs <标签> [半径=4.4] [高度=0] [帧列表=1,3,6,10,16,26,45] [quiet]
// 在红砖广场上引爆一次爆炸，从固定机位按帧拍下全过程。电脑全部发呆（brain = null），截图里只有这一发爆炸。
// 高度 > 0 用来检查「爆炸点离地」时尘浪 / 冲击波是否仍然贴地。
// 标签写 bounce：拍豌豆射手 Q「高跳爆豆」，机位在玩家身后（贴近实战的第三人称视角）。
//   node tests/explosion.mjs bounce [帧列表=2,5,8,12,18,26]
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const tag = process.argv[2] || 'x';
const bounce = tag.startsWith('bounce');
const radius = +(process.argv[3] || 4.4);
const y = +(process.argv[4] || 0);
const frames = (process.argv[bounce ? 3 : 5] || (bounce ? '2,5,8,12,18,26' : '1,3,6,10,16,26,45')).split(',').map(Number);
const quiet = !bounce && process.argv[6] === 'quiet';
// 爆点在喷泉东南的空地上，镜头从正南略高处俯视：视野里没有路灯柱和花箱挡着
const POS = [5, 4.5], FOV = bounce ? 64 : 50;
const CAM = bounce ? [5, 2.5, 14.6] : [5, 4.4, 15.5], LOOK = bounce ? [5, 1.2, 4.5] : [5, 1.0, 4.5];

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  protocolTimeout: 900000,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
// 机器被别的会话占满时，光是加载页面就可能超过两分钟
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 900000 });
await page.waitForFunction('window.__ready === true', { timeout: 900000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });

await page.evaluate(({ POS, radius, y, quiet, FOV, bounce }) => {
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  const g = window.__game, ch = g.player.ch, dt = 1 / 60;
  g.paused = true;
  for (const c of g.chars) if (c !== ch) c.brain = null; // 电脑发呆
  ch.invuln = 1e9;
  if (bounce) { ch.pos.set(5, 0, 11); g.player.yaw = Math.PI; } // 玩家站在镜头前、背对镜头，贴近实战
  else ch.pos.set(30, 0, -30); // 玩家挪到镜头外
  ch.vel.set(0, 0, 0);
  for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); }
  g.camera.fov = FOV; g.camera.updateProjectionMatrix();
  for (let i = 0; i < 20; i++) g.step(dt);
  g.fx.clear();
  // 只让喷泉的水回到稳态（世界更新会重新喷水），不带回任何战斗特效
  for (let i = 0; i < 180; i++) { g.world.update(dt, g.fx, g.camera.position); g.fx.update(dt, g.w, g.h); }
  const v = ch.pos.clone().set(POS[0], y, POS[1]);
  if (bounce) {
    ch.useAbility(0); // 豌豆射手 Q「高跳爆豆」
    // 期间豌豆砸地会溅开一小圈：在前方地面打三发，看溅开的环
    for (const [x, z] of [[4.2, 6.5], [5.6, 5.2], [5.0, 7.8]]) g.projectiles.hitWorld({ groundBurst: true, pool: { def: { color: 0x8fe05a } }, damage: 0, owner: ch, worldOnly: true }, x, 0, z, 0, 1, 0, null);
  } else g.explode(v, radius, 0, ch.team, ch, quiet ? { quiet: true } : {});
}, { POS, radius, y, quiet, FOV, bounce });

let cur = 0;
for (const f of frames) {
  await page.evaluate(({ n, CAM, LOOK, FOV }) => {
    const g = window.__game;
    for (let i = 0; i < n; i++) g.step(1 / 60);
    g.fx.update(0, g.w, g.h); // 粒子尺寸按截图的视场角算
    window.__view(CAM[0], CAM[1], CAM[2], LOOK[0], LOOK[1], LOOK[2], FOV);
  }, { n: f - cur, CAM, LOOK, FOV });
  cur = f;
  await page.screenshot({ path: path.join(root, 'tests/out/explosion-' + tag + '-f' + String(f).padStart(2, '0') + '.png') });
}
await browser.close();
console.log(logs.join('\n') || 'no console output');
