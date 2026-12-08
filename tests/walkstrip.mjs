// 走路序列图：node tests/walkstrip.mjs [classId=puff] [frames=8] [every=3] [输出.png]
// 开一局（电脑全部冻结），玩家角色在房子前的空地上匀速往前走，从侧面跟拍，每隔 every 帧截一张，拼成一条序列图，
// 用来肉眼检查步态：起伏是否平滑、有没有折角 / 跳变、起跳落地时身形是否突变。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileSync } from 'node:fs';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const classId = process.argv[2] || 'puff', frames = Number(process.argv[3] || 8), every = Number(process.argv[4] || 3);
const outFile = path.resolve(root, process.argv[5] || 'tests/out/walk_' + classId + '.png');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver|useProgram/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await page.evaluate((classId) => {
  const g = window.__game;
  for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); }
  window.__test.start({ mode: 'tdm', teamSize: 3, classId });
  for (const id of ['hud', 'lockhint']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); } // 开局会重新显示界面，序列图里不要
  for (const c of g.chars) if (c.brain) c.brain = null;
  g.testMode = true; g.paused = true;
  const ch = g.player.ch;
  ch.spawn(-8, 0.5, -Math.PI / 2); // 通往房子大门的小路，面朝 -x
  g.player.yaw = -Math.PI / 2; g.player.pitch = 0;
  g.input.keys.add('KeyW');
  for (let i = 0; i < 70; i++) g.step(1 / 60); // 先走到匀速
  window.__walkCh = ch;
}, classId);
const CW = 420, CH = 720, shots = [], info = [];
for (let k = 0; k < frames; k++) {
  const r = await page.evaluate((every, CW, CH) => {
    const g = window.__game, ch = window.__walkCh;
    for (let i = 0; i < every; i++) g.step(1 / 60);
    const h = ch.cls.height || 2;
    // 斜上方 3/4 侧前方跟拍：机位高 2.4 米，越过花箱与篱笆
    window.__view(ch.pos.x - 2.2, ch.pos.y + 2.4, ch.pos.z + 3.6, ch.pos.x, ch.pos.y + 1.0, ch.pos.z, 40);
    return { x: +ch.pos.x.toFixed(2), sp: +Math.hypot(ch.vel.x, ch.vel.z).toFixed(2), hip: +ch.rig.hips.group.position.y.toFixed(3), sy: +ch.rig.pivot.scale.y.toFixed(3), leg: ch.rig.legL ? +ch.rig.legL.group.rotation.x.toFixed(2) : null };
  }, every, CW, CH);
  info.push(r);
  shots.push((await page.screenshot({ clip: { x: 640 - CW / 2, y: 360 - CH / 2, width: CW, height: CH } })).toString('base64'));
}
// 拼成一条：每张之间留 2 像素白缝
const p2 = await browser.newPage();
const b64 = await p2.evaluate(async (shots, CW, CH) => {
  const c = document.createElement('canvas');
  c.width = shots.length * (CW / 2 + 2) - 2; c.height = CH / 2; // 每张缩到一半
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  for (let i = 0; i < shots.length; i++) {
    const img = new Image();
    img.src = 'data:image/png;base64,' + shots[i];
    await img.decode();
    g.drawImage(img, i * (CW / 2 + 2), 0, CW / 2, CH / 2);
  }
  return c.toDataURL('image/png').split(',')[1];
}, shots, CW, CH);
writeFileSync(outFile, Buffer.from(b64, 'base64'));
console.log('wrote', path.relative(root, outFile), 'x=' + info.map((r) => r.x).join(' '), 'hip=' + info.map((r) => r.hip).join(' '), 'scaleY=' + info.map((r) => r.sy).join(' '), 'leg=' + info.map((r) => r.leg).join(' '), 'speed=' + info[0].sp);
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
