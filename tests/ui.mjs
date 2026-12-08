// 界面与手动操作检查：主菜单 → 开始 → 手动移动/射击 → 计分板 → 暂停 → 结算
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const shot = (n) => page.screenshot({ path: path.join(root, 'tests/out/' + n + '.png') });

await sleep(2500);
await shot('ui_menu');
// 选中花园模式以外的职业并开始
await page.click('#classGrid .cc[data-id="spike"]');
await sleep(200);
await shot('ui_menu2');
// 选职业界面的 3D 预览：换职业时模型直接以完整大小出现（没有从地里长出来的出场动画）
const pv = await page.evaluate(() => {
  const p = window.__preview;
  if (!p) return null;
  const y = () => p.rig.pivot.scale.y;
  const run = () => { let lo = 1, hi = 1; for (let i = 0; i < 30; i++) { p.frame(1 / 60, i / 60); const v = y(); lo = Math.min(lo, v); hi = Math.max(hi, v); } return [lo, hi]; };
  const out = { id: p.id, atShow: y(), range: run(), size: [p.w, p.h] };
  p.show('wrestler'); out.id2 = p.id; out.atShow2 = y(); out.range2 = run();
  p.show('spike');
  return out;
});
console.log('职业预览:', JSON.stringify(pv));
assert.ok(pv, '主菜单有职业预览');
assert.ok(pv.size[0] > 0 && pv.size[1] > 0, '预览画布已渲染');
assert.equal(pv.id, 'spike', '点选职业卡片后预览切到该职业');
assert.ok(Math.abs(pv.atShow - 1) < 1e-6 && pv.range[0] > 0.98 && pv.range[1] < 1.02, '预览模型一出现就是满高度的（' + pv.atShow + '，之后 ' + pv.range.join(' – ') + '）');
assert.ok(Math.abs(pv.atShow2 - 1) < 1e-6 && pv.range2[0] > 0.98 && pv.range2[1] < 1.02, '切到别的职业也一样（' + pv.atShow2 + '，之后 ' + pv.range2.join(' – ') + '）');
// 预览会循环演示动作：走完一整轮时间线，依次经过各个动作后回到开头
const demo = await page.evaluate(() => {
  const p = window.__preview, seen = [], fx0 = p.fxN;
  const total = p.plan.reduce((a, s) => a + s.dur, 0);
  for (let t = 0; t < total + 0.5; t += 1 / 30) { p.play(1 / 30, t); p.stepFx(1 / 30); if (seen[seen.length - 1] !== p.act) seen.push(p.act); }
  return { on: p.demo, seen, n: p.plan.length, fx: p.fxN - fx0 };
});
console.log('预览动作:', JSON.stringify(demo));
assert.ok(demo.on && demo.n >= 8 && demo.seen[0] === 'idle' && demo.seen[demo.seen.length - 1] === 'idle' && new Set(demo.seen).size >= 8, '预览循环演示各个动作（' + demo.seen.join(' → ') + '）');
assert.ok(demo.fx > 50, '开火和武器类技能会放出弹丸与枪口火光（一轮 ' + demo.fx + ' 个特效）');
await page.click('#startBtn');
await sleep(300);
const info = await page.evaluate(() => {
  const g = window.__game;
  g.testMode = true;
  g.paused = true;
  const p = g.player;
  // 真实菜单开局会先播开场镜头（期间不接受任何操作）：先把它步进播完，再做手动模拟
  const intro = g.introPending;
  for (let i = 0; g.introPending && i < 900; i++) g.step(1 / 30);
  const introDone = !g.introPending && !p.intro;
  p.ch.invuln = 1e9; // 测试期间不让电脑把玩家打死或眩晕：现在双方开局都靠中间，最近的对手只有六七米
  // 手动模拟：向前走 + 开火 + 鼠标右移
  g.input.keys.add('KeyW');
  g.input.btn[0] = true;
  const before = p.ch.pos.clone(), ammo0 = p.ch.ammo;
  g.fastForward(2.5);
  const after = p.ch.pos.clone();
  return { state: g.state, intro, introDone, moved: +before.distanceTo(after).toFixed(2), ammo0, ammo: p.ch.ammo, proj: g.projectiles.list.length, hp: p.ch.hp, alive: p.ch.alive, yaw: +p.yaw.toFixed(2) };
});
console.log('手动操作:', JSON.stringify(info));
assert.ok(info.intro, '真实菜单开局会先播开场镜头');
assert.ok(info.introDone, '开场镜头播完后才放行');
assert.equal(info.state, 'playing');
assert.ok(info.moved > 1, '玩家可以向前走（' + info.moved + ' 米）');
assert.ok(info.ammo < info.ammo0, '玩家可以开火');
// 方向校验：鼠标右移 → 视线转向屏幕右方；D 键 → 向屏幕右方横移
const dirs = await page.evaluate(() => {
  const g = window.__game, p = g.player;
  g.input.keys.clear(); g.input.btn[0] = false;
  const right = (yaw) => [-Math.cos(yaw), Math.sin(yaw)];
  p.yaw = 0.3; p.pitch = 0;
  const f0 = [Math.sin(p.yaw), Math.cos(p.yaw)];
  g.input.mdx = 200; g.step(1 / 30);
  const f1 = [Math.sin(p.yaw), Math.cos(p.yaw)];
  const turn = (f1[0] - f0[0]) * right(0.3)[0] + (f1[1] - f0[1]) * right(0.3)[1];
  const pos0 = p.ch.pos.clone();
  g.input.keys.add('KeyD');
  for (let i = 0; i < 20; i++) g.step(1 / 30);
  g.input.keys.clear();
  const r = right(p.yaw), mv = p.ch.pos.clone().sub(pos0);
  return { mouseRightTurnsRight: turn > 0, strafeRightDot: +(mv.x * r[0] + mv.z * r[1]).toFixed(2), forwardDot: +(mv.x * Math.sin(p.yaw) + mv.z * Math.cos(p.yaw)).toFixed(2) };
});
console.log('方向校验:', JSON.stringify(dirs));
assert.ok(dirs.mouseRightTurnsRight, '鼠标右移 → 视线转向屏幕右方');
assert.ok(dirs.strafeRightDot > 0.5 && Math.abs(dirs.forwardDot) < 0.3, 'D 键 → 向屏幕右方横移');
await page.evaluate(() => { const g = window.__game; g.renderer.render(g.scene, g.camera); });
await shot('ui_play');
// 瞄准敌人：把镜头对准最近的敌人并开火，统计命中
const aim = await page.evaluate(() => {
  const g = window.__game, p = g.player, ch = p.ch;
  g.input.btn[0] = false; g.input.keys.clear();
  let best = null, bd = 1e9;
  for (const c of g.chars) { if (!c.alive || c.team === ch.team) continue; const d = c.pos.distanceTo(ch.pos); if (d < bd) { bd = d; best = c; } }
  if (!best) return { err: '没有敌人' };
  const before = best.hp, ammoBefore = ch.ammo;
  p.yaw = Math.atan2(best.pos.x - ch.pos.x, best.pos.z - ch.pos.z);
  p.pitch = Math.atan2(best.pos.y + best.bodyH * 0.72 - (ch.pos.y + ch.headY + 0.12), Math.hypot(best.pos.x - ch.pos.x, best.pos.z - ch.pos.z));
  g.input.btn[0] = true;
  for (let i = 0; i < 60; i++) { g.step(1 / 30); p.yaw = Math.atan2(best.pos.x - ch.pos.x, best.pos.z - ch.pos.z); }
  g.input.btn[0] = false;
  return { target: best.name, dist: +bd.toFixed(1), hpBefore: Math.round(before), hpAfter: Math.round(best.hp), alive: best.alive, ammoBefore, ammo: ch.ammo };
});
console.log('瞄准射击:', JSON.stringify(aim));
assert.ok(aim.ammo < aim.ammoBefore, '瞄准时可以开火');
await page.evaluate(() => { const g = window.__game; g.renderer.render(g.scene, g.camera); });
await shot('ui_aim');
// 技能
const ab = await page.evaluate(() => {
  const g = window.__game, ch = g.player.ch;
  const cd0 = ch.abCd.slice();
  g.input.hits.add('ShiftLeft'); g.step(1 / 30); g.input.hits.add('KeyE'); g.step(1 / 30);
  const r = { cd: ch.abCd.map((v) => +v.toFixed(1)), before: cd0.map((v) => +v.toFixed(1)), deploy: g.deploy.list.length, alive: ch.alive, hp: Math.round(ch.hp), stun: +ch.st.stunT.toFixed(1) };
  ch.ult = 100; g.input.hits.add('KeyQ'); g.step(1 / 30);
  r.ultAfter = Math.round(ch.ult); r.zones = g.zones.list.length;
  return r;
});
console.log('技能:', JSON.stringify(ab));
assert.ok(ab.before[0] === 0 && ab.cd[0] > 0, 'Q 技能进入冷却');
assert.ok(ab.ultAfter < 100, '终极技能可以释放');
// 计分板
await page.keyboard.down('Tab'); await sleep(120);
await page.evaluate(() => { const g = window.__game; g.renderer.render(g.scene, g.camera); });
await shot('ui_sb');
await page.keyboard.up('Tab');
// 暂停
await page.evaluate(() => { window.__game.paused = false; });
await page.keyboard.press('Escape'); await sleep(300);
await shot('ui_pause');
await page.click('#resumeBtn'); await sleep(200);
// 结算
await page.evaluate(() => { window.__game.onMatchEnd('plants', '测试结算'); });
await sleep(1900);
await shot('ui_end');
await page.click('#menuBtn'); await sleep(1500);
const st = await page.evaluate(() => ({ state: window.__game.state, attract: window.__game.attract, menu: !document.getElementById('menu').classList.contains('hidden'), hud: !document.getElementById('hud').classList.contains('hidden') }));
console.log('返回菜单:', JSON.stringify(st));
assert.deepEqual(st, { state: 'menu', attract: true, menu: true, hud: false });
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 40).join('\n')); }
