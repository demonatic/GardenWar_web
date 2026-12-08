// 血条面板检查：尺寸、头像是否加载、换职业后头像是否跟着换。node tests/vitals.mjs
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  protocolTimeout: 600000,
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
let fails = 0;
const check = (name, ok, detail) => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : '')); };

const measure = () => page.evaluate(async () => {
  const g = window.__game;
  g.renderer.render(g.scene, g.camera);
  const r = (id) => { const b = document.getElementById(id).getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
  const rb = (sel) => { const b = document.querySelector(sel).getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; };
  const img = document.querySelector('#clsIcon img');
  if (img && !img.complete) await img.decode().catch(() => {});
  const icons = ['hpHeart', 'hpShield'].map((id) => document.getElementById(id));
  await Promise.all(icons.map((im) => im.decode().catch(() => {})));
  const logos = ['logoP', 'logoZ'].map((id) => document.getElementById(id));
  await Promise.all(logos.map((im) => im.decode().catch(() => {})));
  return {
    vitals: r('vitals'), icon: r('clsIcon'), bar: rb('.hpbar'), shbar: rb('.shbar'),
    num: r('hpv'), num2: r('shv'), ico: [...document.querySelectorAll('.vico')].map((e) => { const b = e.getBoundingClientRect(); return { x: Math.round(b.x), y: Math.round(b.y), w: Math.round(b.width), h: Math.round(b.height) }; }), status: r('status'), name: document.getElementById('clsName').textContent,
    hpv: document.getElementById('hpv').textContent, shv: document.getElementById('shv').textContent,
    shfill: document.getElementById('shfill').style.width, statusText: document.getElementById('status').textContent,
    icons: icons.map((im) => ({ ok: im.complete && im.naturalWidth > 0, w: im.naturalWidth, src: im.src.slice(0, 22) })),
    logos: logos.map((im) => ({ ok: im.complete && im.naturalWidth > 0, w: im.naturalWidth, h: im.naturalHeight, src: im.src.slice(0, 22), box: r(im.id) })), topP: r('topP'), topZ: r('topZ'),
    img: img ? { ok: img.complete && img.naturalWidth > 0, nw: img.naturalWidth, nh: img.naturalHeight, src: img.src.slice(0, 22) } : null,
    cls: g.player.ch.classId,
  };
});

await page.evaluate(() => { window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' }); const g = window.__game; g.autopilot(true); g.paused = true; g.freeCam = true; g.fastForward(6); });
const a = await measure();
await page.screenshot({ path: path.join(root, 'tests/out/vitals-puff.png') });
check('血条 120×10', a.bar.w === 120 && a.bar.h === 10, [a.bar.w, a.bar.h]);
check('头像框 48×48，头像已加载（1024×1024 内嵌图）', a.icon.w === 48 && a.icon.h === 48 && !!a.img && a.img.ok && a.img.nw === 1024 && a.img.nh === 1024 && a.img.src.startsWith('data:image/jpeg'), a.img);
check('面板宽 265（8 + 48 头像 + 11 + 16 图标 + 7 + 120 条 + 7 + 32 数字 + 14 + 2 边框），高 71（名字 15 + 4 + 两行各 16 + 行距 4 + 上下各 7 内边距 + 2 边框）', a.vitals.w === 265 && a.vitals.h === 71, a.vitals);
check('护盾条和血条一样粗（120×10），左对齐、在血条下方', a.shbar.w === 120 && a.shbar.h === 10 && a.shbar.h === a.bar.h && a.shbar.x === a.bar.x && a.shbar.y > a.bar.y + a.bar.h, [a.shbar, a.bar]);
check('没有护盾的职业护盾是 0、护盾条为空，状态栏里没有重复的屏障数字；两行前面各有一个去掉了底色的图标（16×16 的框，1024×1024 透明 PNG 内嵌图）', a.shv === '0' && parseFloat(a.shfill) === 0 && !/屏障/.test(a.statusText) && a.icons.length === 2 && a.icons.every((i) => i.ok && i.w === 1024 && i.src.startsWith('data:image/png')) && a.ico.length === 2 && a.ico.every((b) => b.w === 16 && b.h === 16) && a.ico[0].x < a.bar.x && a.ico[1].x < a.shbar.x, [a.shfill, a.statusText, a.icons, a.ico]);
check('计分板两端各有一个队徽（1360×768 内嵌图，62×36）：植物的在「植物」左边、僵尸的在「僵尸」右边，都在各自面板内', a.logos.length === 2 && a.logos.every((l) => l.ok && l.w === 1360 && l.h === 768 && l.src.startsWith('data:image/jpeg') && l.box.w === 62 && l.box.h === 36) && a.logos[0].box.x >= a.topP.x && a.logos[0].box.x + a.logos[0].box.w <= a.topP.x + a.topP.w && a.logos[0].box.x < a.topP.x + a.topP.w / 2 && a.logos[1].box.x >= a.topZ.x && a.logos[1].box.x + a.logos[1].box.w <= a.topZ.x + a.topZ.w && a.logos[1].box.x > a.topZ.x + a.topZ.w / 2, [a.logos, a.topP, a.topZ]);
check('状态栏在面板上方、不重叠', a.status.y + a.status.h <= a.vitals.y && a.vitals.y - (a.status.y + a.status.h) >= 4, [a.status, a.vitals]);
check('数字跟在条后面、右端对齐：数字栏（宽 32）从条尾起 7 像素处开始，两行数字的右端在同一位置，都在面板内', a.num.w === 32 && a.num2.w === 32 && a.num.x + a.num.w === a.num2.x + a.num2.w && a.num.x - (a.bar.x + a.bar.w) >= 5 && a.num.x - (a.bar.x + a.bar.w) <= 9 && a.num2.x - (a.shbar.x + a.shbar.w) >= 5 && a.num2.x - (a.shbar.x + a.shbar.w) <= 9 && a.num.x + a.num.w <= a.vitals.x + a.vitals.w && /^\d+$/.test(a.hpv), [a.bar, a.num, a.shbar, a.num2, a.vitals]);

// 换职业：头像跟着换
const ids = ['spike', 'lumen', 'shell', 'corn', 'office', 'chef', 'fire', 'wrestler', 'imp'];
const got = [];
for (const id of ids) {
  await page.evaluate((id) => { window.__test.start({ mode: 'tdm', teamSize: 5, classId: id }); const g = window.__game; g.paused = true; g.fastForward(0.2); }, id);
  const m = await measure();
  got.push({ id, cls: m.cls, ok: !!m.img && m.img.ok, nw: m.img && m.img.nw, name: m.name });
  if (id === 'wrestler') await page.screenshot({ path: path.join(root, 'tests/out/vitals-wrestler.png') });
}
check('已有头像的十个职业都加载成功', got.length === 9 && got.every((x) => x.cls === x.id && x.ok && x.nw === 1024), got.map((x) => x.id + ':' + (x.ok ? 'ok' : '缺')));

// 护盾条：香橼的能量屏障（420）、橄榄球运动员的铁盾（380）——举盾后护盾条和数字显示耐久，挨打后跟着减
const sh = {};
for (const [id, slot, kind, hp] of [['shell', 0, 'energy', 420], ['wrestler', 1, 'riot', 380]]) {
  sh[id] = await page.evaluate((id, slot, kind, hp) => {
    window.__test.start({ mode: 'tdm', teamSize: 5, classId: id });
    const g = window.__game; g.paused = true; g.fastForward(0.2);
    const ch = g.player.ch, rd = () => ({ shv: document.getElementById('shv').textContent, shfill: document.getElementById('shfill').style.width, num: document.getElementById('shv').textContent, status: document.getElementById('status').textContent });
    ch.raiseShield({ slot, kind, hp, dur: 12, cd: 13 });
    g.hud.update(0); g.render(0);
    const up = rd();
    ch.absorbShield(100, null);
    g.hud.update(0); g.render(0);
    return { up, hit: rd() };
  }, id, slot, kind, hp);
  await page.screenshot({ path: path.join(root, 'tests/out/vitals-' + id + '.png') });
}
check('香橼举盾：护盾 420、护盾条满；挨 100 伤害后护盾 320、护盾条 76.2%', sh.shell.up.shv === '420' && parseFloat(sh.shell.up.shfill) === 100 && sh.shell.hit.shv === '320' && sh.shell.hit.shfill === '76.2%' && sh.shell.hit.num === '320', sh.shell);
check('橄榄球运动员举盾：护盾 380、护盾条满；挨 100 伤害后护盾 280、护盾条 73.7%', sh.wrestler.up.shv === '380' && parseFloat(sh.wrestler.up.shfill) === 100 && sh.wrestler.hit.shv === '280' && sh.wrestler.hit.shfill === '73.7%', sh.wrestler);
check('举盾时状态栏不再重复显示屏障数字', !/屏障/.test(sh.shell.hit.status) && !/屏障/.test(sh.wrestler.hit.status), [sh.shell.hit.status, sh.wrestler.hit.status]);

// 骑上机甲：左边的头像换成机甲的头像（和职业头像一样的 1024×1024 内嵌图），不再是 emoji
const mc = await page.evaluate(async () => {
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'imp' });
  const g = window.__game, me = g.player.ch; g.paused = true; g.fastForward(0.2);
  me.mechCd = 0; g.input.hits.add('KeyG');
  for (let n = 0; n < 900 && !(me.mech && me.mech.seqT >= me.mech.readyAt); n++) g.step(1 / 60);
  g.hud.update(0); g.render(0);
  const im = document.querySelector('#clsIcon img');
  if (im && !im.complete) await im.decode().catch(() => {});
  return { on: !!me.mech, name: document.getElementById('clsName').textContent, img: im ? { ok: im.complete && im.naturalWidth > 0, w: im.naturalWidth, src: im.src.slice(0, 22) } : null };
});
await page.screenshot({ path: path.join(root, 'tests/out/vitals-mech.png') });
check('骑上机甲：生命面板左边的头像换成机甲的头像（1024×1024 内嵌图）', mc.on && mc.name === '机械哥斯拉' && !!mc.img && mc.img.ok && mc.img.w === 1024 && mc.img.src.startsWith('data:image/jpeg'), mc);

await browser.close();
console.log(fails ? '有 ' + fails + ' 项未通过' : '全部通过');
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); }
process.exit(fails ? 1 : 0);
