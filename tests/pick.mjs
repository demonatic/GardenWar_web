// 游戏内选人界面（阵亡时出现）+ 阵亡镜头时间线 检查：
//   活着没有选人界面（按 H、数字键都没反应，不能换职业）；阵亡 → 界面自动出现，数字键换职业立即重生
//   阵亡 → 前 3 秒尸体镜头 → 最后 1 秒俯瞰全图 → 复活后从俯瞰视角无缝推到人物身后
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, protocolTimeout: 900000,
  args: ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=1440,900'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1440, height: 900 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// 着色器预编译期间主循环不渲染：等它结束再截图
// 自动循环已被 freeCam 冻结（见下），所以截图前自己渲染一帧
const shot = async (n) => {
  await page.waitForFunction('!window.__game._warming', { timeout: 120000 });
  await page.evaluate(() => { window.__game.render(0); return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r))); });
  await page.screenshot({ path: path.join(root, 'tests/out/' + n + '.png') });
};
// 页面里的工具：按 1/60 秒步进到指定对局时刻，并读出相机状态
await page.evaluate(() => {
  const g = window.__game;
  g.paused = true;
  window.__t = {
    until(t) { while (g.time < t - 1e-6) g.step(1 / 60); },
    cam() {
      const c = g.camera, d = c.position.clone(); c.getWorldDirection(d);
      const ch = g.player.ch;
      return { y: +c.position.y.toFixed(2), x: +c.position.x.toFixed(2), z: +c.position.z.toFixed(2), dirY: +d.y.toFixed(3), fov: +c.fov.toFixed(1), toChar: ch ? +c.position.distanceTo(ch.pos).toFixed(2) : -1 };
    },
    pick() {
      const el = document.getElementById('pick');
      return {
        shown: !el.classList.contains('hidden'), open: g.hud.pickOpen, detail: el.classList.contains('detail'),
        title: document.getElementById('pickTitle').textContent, sub: document.getElementById('pickSub').textContent,
        tip: document.getElementById('pickTip').textContent,
        cards: [...document.querySelectorAll('#pickList .pk')].map((k) => k.dataset.id + (k.classList.contains('cur') ? '*' : '')).join(','),
      };
    },
    outline() {
      const p = g.player, k = p.killer, root = k && k.rig ? k.rig.root : null;
      const under = (o) => { for (let n = o; n; n = n.parent) if (n === root) return true; return false; };
      let stray = 0; // 场景里不在凶手模型下面的外壳（不该有）
      g.scene.traverse((o) => { if (o.userData.killerOutline && !(root && under(o))) stray++; });
      return { shown: p.outlined.length > 0, n: p.outlined.length, stray, killerAlive: !!(k && k.alive) };
    },
    kill() {
      const ch = g.player.ch;
      ch.invuln = 0;
      ch.takeDamage(99999, g.chars.find((e) => e.team !== ch.team), {});
      this.n = (this.n || 0) + 1; // 一共阵亡了几次（断言阵亡计数用，不写死数字）
      return (this.deathAt = g.time);
    },
  };
});

// ---------- 1. 活着：没有选人界面（按 H、数字键都没反应，不能换职业） ----------
const r1 = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  g.freeCam = true; // 冻结自动循环：时间只由测试里的 step / fastForward 推进
  const ch = p.ch;
  ch.invuln = 1e9; // 测试期间不让电脑把玩家打死
  g.fastForward(1.2);
  out.hiddenBefore = window.__t.pick().shown;
  g.input.onKey('KeyH'); g.step(1 / 60);
  out.afterH = window.__t.pick();
  out.paused = g.paused; out.state = g.state;
  return out;
});
console.log('活着按 H:', JSON.stringify(r1));
assert.equal(r1.hiddenBefore, false, '选人界面平时不显示');
assert.equal(r1.afterH.shown, false, '活着按 H 界面也不显示');
assert.equal(r1.afterH.open, false, '活着按 H 不会进入点选状态');
assert.equal(r1.paused, false, '按 H 不暂停游戏'); assert.equal(r1.state, 'playing');
await shot('pk_alive');

const r2 = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  const old = p.ch;
  old.hp = old.maxHp * 0.5; old.abCd[0] = old.cls.abilities[0].cd * 0.5; old.st.slowT = 2; old.st.slowMul = 0.6;
  old.kills = 3; old.ult = 60;
  const pos0 = old.pos.clone(), yaw0 = p.yaw, pitch0 = p.pitch;
  g.input.onKey('Digit2'); g.step(1 / 60);
  out.cls = p.ch.classId; out.same = p.ch === old; out.alive = old.alive;
  out.moved = +old.pos.distanceTo(pos0).toFixed(3);
  out.hp = old.hp; out.maxHp = old.maxHp; out.ab0 = +old.abCd[0].toFixed(2); out.abMax = old.cls.abilities[0].cd;
  out.slow = [old.st.slowT > 0, old.st.slowMul];
  out.kills = old.kills; out.ult = Math.round(old.ult);
  out.view = [Math.abs(p.yaw - yaw0) < 1e-9, Math.abs(p.pitch - pitch0) < 1e-9];
  out.stillIn = g.chars.includes(old) && g.targets.includes(old);
  out.pick = window.__t.pick();
  // 直接调用换职业：活着同样不行；同一个职业、首领职业都不能换
  out.spike = g.switchClass('spike'); out.lumen = g.switchClass('lumen'); out.boss = g.switchClass('boss'); out.sameCls = g.switchClass('puff');
  // 再按一次数字键：还是原来的角色
  g.input.onKey('Digit3'); g.step(1 / 60);
  out.afterDigit = p.ch.classId; out.same2 = p.ch === old;
  return out;
});
console.log('活着不能换职业:', JSON.stringify(r2));
assert.equal(r2.cls, 'puff'); assert.equal(r2.same, true, '角色没被换掉'); assert.equal(r2.alive, true);
assert.ok(r2.moved < 0.01, '角色没有移动');
assert.ok(r2.hp >= r2.maxHp / 2 && r2.hp < r2.maxHp * 0.6, '生命没被重置');
assert.ok(Math.abs(r2.ab0 - r2.abMax * 0.5) < 0.05, '技能冷却没被重置');
assert.equal(r2.slow[0], true, '状态效果还在'); assert.equal(r2.slow[1], 0.6);
assert.equal(r2.kills, 3); assert.equal(r2.ult, 60);
assert.ok(r2.view[0] && r2.view[1], '镜头朝向不变');
assert.equal(r2.stillIn, true, '角色仍在场上');
assert.equal(r2.pick.shown, false, '界面没有出现');
assert.equal(r2.spike, false, '活着不能换职业'); assert.equal(r2.lumen, false); assert.equal(r2.boss, false, '首领职业不能选'); assert.equal(r2.sameCls, false, '同一个职业不能换');
assert.equal(r2.afterDigit, 'puff', '活着按数字键无效'); assert.equal(r2.same2, true);

// ---------- 2. 阵亡：前 3 秒尸体镜头 → 最后 1 秒俯瞰 → 复活推镜 ----------
const r3 = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  const t0 = window.__t.kill();
  const ch = p.ch;
  out.dead = { alive: ch.alive, respawnT: +ch.respawnT.toFixed(2) };
  g.step(1 / 60);
  out.pick0 = window.__t.pick();
  out.c0 = window.__t.cam();
  out.out0 = window.__t.outline();
  window.__t.until(t0 + 1.5); out.c15 = window.__t.cam(); out.pick15 = window.__t.pick(); out.out15 = window.__t.outline();
  window.__t.until(t0 + 2.9); out.c29 = window.__t.cam();
  return out;
});
console.log('阵亡:', JSON.stringify(r3.dead), 't=0:', JSON.stringify(r3.c0), 't=1.5:', JSON.stringify(r3.c15), 't=2.9:', JSON.stringify(r3.c29));
console.log('阵亡界面:', JSON.stringify(r3.pick0), JSON.stringify(r3.pick15));
assert.equal(r3.dead.alive, false);
assert.ok(Math.abs(r3.dead.respawnT - 4) < 0.05, '重生时间 4 秒');
assert.equal(r3.pick0.shown, true, '阵亡时选人界面自动出现');
assert.ok(/击倒|倒下/.test(r3.pick0.title), '阵亡标题');
assert.equal(r3.pick15.sub, '3 秒后重生');
for (const c of [r3.c0, r3.c15, r3.c29]) {
  assert.ok(c.y < 8 && c.dirY > -0.6, '前 3 秒是尸体处的低机位镜头（不是俯瞰）');
  assert.ok(c.toChar < 40, '镜头在尸体附近（凶手很远时镜头会退到两者中点）');
}
assert.equal(r3.out0.shown, true, '阵亡时凶手身上出现红色轮廓');
assert.equal(r3.out0.stray, 0, '轮廓外壳都挂在凶手模型上');
assert.equal(r3.out15.shown, true, '读秒期间轮廓一直在');
await shot('pk_dead');

// 阵亡后悬停第 3 张卡片：详情展开（活着时界面不出现，这一条只能在这里测）
const r3h = await page.evaluate(() => {
  document.querySelectorAll('#pickList .pk')[2].dispatchEvent(new MouseEvent('mouseenter'));
  const t = window.__t.pick();
  return { detail: t.detail, cards: t.cards, text: document.getElementById('pickDetail').textContent.slice(0, 40) };
});
console.log('阵亡后悬停:', JSON.stringify(r3h));
assert.equal(r3h.detail, true, '阵亡后悬停展开详情');
assert.equal(r3h.cards, 'puff*,corn,spike,lumen,shell'); // 卡片顺序见 classes.js 的 UI_ORDER

const r4 = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  const t0 = window.__t.deathAt;
  window.__t.until(t0 + 3.05); out.c305 = window.__t.cam(); out.pick305 = window.__t.pick();
  window.__t.until(t0 + 3.6); out.c36 = window.__t.cam(); out.out36 = window.__t.outline();
  return out;
});
console.log('t=3.05:', JSON.stringify(r4.c305), 't=3.6:', JSON.stringify(r4.c36), JSON.stringify(r4.pick305));
for (const c of [r4.c305, r4.c36]) {
  assert.ok(c.y > 90 && c.dirY < -0.99 && Math.abs(c.fov - 41) < 0.01, '最后 1 秒是俯瞰全图');
  assert.ok(Math.abs(c.x) < 0.01, '俯瞰机位在地图正上方');
}
assert.equal(r4.pick305.sub, '1 秒后重生');
assert.equal(r4.out36.shown, false, '俯瞰全图时不再显示轮廓'); assert.equal(r4.out36.stray, 0, '场景里不残留轮廓外壳与本体标记');
await shot('pk_over');

// 读秒结束：停在俯瞰画面上等待加入；读秒期间按空格不算数
const r4b = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  const t0 = window.__t.deathAt, el = document.getElementById('pick');
  window.__t.until(t0 + 3.9);
  g.input.hits.add('Space'); g.step(1 / 60);
  out.early = { alive: p.ch.alive, respawnT: +p.ch.respawnT.toFixed(2) };
  window.__t.until(t0 + 4.05);
  out.wait = {
    alive: p.ch.alive, respawnT: +p.ch.respawnT.toFixed(2), cam: window.__t.cam(),
    join: el.classList.contains('join'), auto: document.getElementById('pickAuto').textContent,
    prompt: document.getElementById('pickJoin').textContent, shown: getComputedStyle(document.getElementById('pickJoin')).display !== 'none',
    sub: getComputedStyle(document.getElementById('pickSub')).display, subText: document.getElementById('pickSub').textContent,
  };
  return out;
});
console.log('读秒结束:', JSON.stringify(r4b));
assert.equal(r4b.early.alive, false, '读秒期间按空格不会提前复活');
assert.ok(r4b.early.respawnT > 0, '读秒还没走完');
assert.equal(r4b.wait.alive, false, '读秒结束后不直接复活');
assert.ok(r4b.wait.respawnT <= 0 && r4b.wait.respawnT > -0.2, 'respawnT 归零后进入等待');
assert.ok(r4b.wait.cam.y > 90 && r4b.wait.cam.dirY < -0.99, '等待期间停在俯瞰画面');
assert.equal(r4b.wait.join, true, '加入提示出现');
assert.equal(r4b.wait.shown, true, '加入提示可见');
assert.equal(r4b.wait.auto, '5 秒后自动加入战场');
assert.ok(/空格键/.test(r4b.wait.prompt) && /立即加入战场/.test(r4b.wait.prompt), '提示按空格键立即加入战场');
assert.equal(r4b.wait.sub, 'none', '读秒文字让位给加入提示');
await shot('pk_join');

const r4c = await page.evaluate(() => {
  const g = window.__game, p = g.player;
  window.__t.until(window.__t.deathAt + 6.05);
  return { alive: p.ch.alive, respawnT: +p.ch.respawnT.toFixed(2), auto: document.getElementById('pickAuto').textContent, join: document.getElementById('pick').classList.contains('join') };
});
console.log('等待 2 秒后:', JSON.stringify(r4c));
assert.equal(r4c.alive, false, '没按空格就继续等');
assert.equal(r4c.auto, '3 秒后自动加入战场', '自动加入倒计时在走');
assert.equal(r4c.join, true);

const r5 = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = { track: [] };
  const t0 = window.__t.deathAt;
  // 等待加入时按空格：立即复活
  window.__t.until(t0 + 6.05);
  g.input.hits.add('Space'); g.step(1 / 60);
  out.spawnAt = +(g.time - t0).toFixed(3);
  out.zoomStart = p.zoomT; out.cSpawn = window.__t.cam();
  out.outAfter = window.__t.outline();
  // 复活的这一帧：模型立刻是站立、满高度的（没有从地里长出来的出场动画，也没有先闪一帧躺姿）
  const pv = p.ch.rig.pivot;
  out.pose = { sy: pv.scale.y, sxz: pv.scale.x, rx: pv.rotation.x, rz: pv.rotation.z, py: pv.position.y, vis: p.ch.rig.root.visible };
  p.ch.invuln = 1e9;
  // 逐帧记录推镜过程：相机高度、到人物的距离、相邻两帧的位移
  let prev = g.camera.position.clone(), maxJump = 0, jumps = [], shotAt = {}, minSy = pv.scale.y;
  const zt0 = g.time;
  for (let i = 0; i < 150; i++) {
    g.step(1 / 60);
    minSy = Math.min(minSy, p.ch.rig.pivot.scale.y);
    const c = g.camera.position, j = c.distanceTo(prev); prev.copy(c);
    const k = (g.time - zt0);
    if (i % 15 === 0) out.track.push({ t: +k.toFixed(2), y: +c.y.toFixed(1), toChar: +c.distanceTo(p.ch.pos).toFixed(1), zoomT: +p.zoomT.toFixed(2) });
    if (p.zoomT < 0) { out.endAt = +k.toFixed(3); out.lastJumps = jumps.slice(-3).map((v) => +v.toFixed(3)); break; }
    jumps.push(j);
  }
  out.peakJump = +Math.max(...jumps).toFixed(2); out.minSy = minSy;
  out.after = window.__t.cam(); out.zoomT = p.zoomT;
  // 推镜结束后相机必须和越肩镜头逐帧一致：再算一次越肩机位（不推进时间），位置应当完全重合
  const before = g.camera.position.clone(), q = g.camera.quaternion.clone();
  p.camera(0, 0, 0);
  out.match = +g.camera.position.distanceTo(before).toFixed(5);
  out.upOk = g.camera.up.y === 1;
  // 推镜结束后再走 0.3 秒，相机不应有跳变
  let p2 = g.camera.position.clone(), m2 = 0;
  for (let i = 0; i < 18; i++) { g.step(1 / 60); m2 = Math.max(m2, g.camera.position.distanceTo(p2)); p2.copy(g.camera.position); }
  out.afterJump = +m2.toFixed(3);
  out.pick = window.__t.pick();
  return out;
});
console.log('复活:', JSON.stringify(r5.spawnAt), '起点:', JSON.stringify(r5.cSpawn));
console.log('推镜轨迹:', JSON.stringify(r5.track));
console.log('推镜结束:', JSON.stringify({ endAt: r5.endAt, lastJumps: r5.lastJumps, peakJump: r5.peakJump, match: r5.match, upOk: r5.upOk, afterJump: r5.afterJump, after: r5.after }));
assert.ok(r5.spawnAt > 6.05 && r5.spawnAt < 6.12, '按空格后立即加入战场');
assert.ok(r5.zoomStart >= 0, '复活时开始推镜');
assert.ok(r5.cSpawn.y > 90, '推镜从俯瞰机位出发');
assert.equal(r5.outAfter.shown, false, '复活后轮廓消失');
assert.equal(r5.outAfter.n, 0); assert.equal(r5.outAfter.stray, 0, '场景里不残留轮廓外壳');
let prevY = r5.cSpawn.y;
for (const s of r5.track) { assert.ok(s.y <= prevY + 1e-6, '推镜过程中相机高度单调下降'); prevY = s.y; }
assert.ok(r5.endAt > 1.0 && r5.endAt < 1.6, '推镜约 1.3 秒');
assert.ok(r5.lastJumps.every((v) => v < 0.25), '落位前最后几帧位移很小（没有硬切）');
assert.ok(r5.match < 1e-4, '推镜终点与越肩镜头重合');
assert.equal(r5.upOk, true);
assert.ok(r5.afterJump < 0.25, '推镜结束后没有跳变');
assert.equal(r5.pick.shown, false, '复活后界面收起');
assert.ok(Math.abs(r5.pose.sy - 1) < 1e-6 && Math.abs(r5.pose.sxz - 1) < 1e-6, '复活的那一帧模型就是满高度的（' + r5.pose.sy + '）');
assert.ok(Math.abs(r5.pose.rx) < 1e-6 && Math.abs(r5.pose.rz) < 1e-6 && Math.abs(r5.pose.py) < 1e-6, '复活的那一帧是站立姿势，没有先闪一帧躺姿（' + JSON.stringify(r5.pose) + '）');
assert.equal(r5.pose.vis, true, '复活的那一帧模型可见');
assert.ok(r5.minSy > 0.98, '复活后推镜期间模型高度没有变化（最低 ' + r5.minSy + '）');

// 推镜中途截图（重新走一遍：阵亡 → 俯瞰 → 复活后 0.45 / 0.8 / 1.25 秒）
const r6 = await page.evaluate(() => {
  const g = window.__game, p = g.player;
  const t0 = window.__t.kill();
  window.__t.until(t0 + 4.2);
  g.input.hits.add('Space'); g.step(1 / 60);
  p.ch.invuln = 1e9;
  const zt0 = g.time;
  while (g.time - zt0 < 0.45) g.step(1 / 60);
  return window.__t.cam();
});
console.log('推镜 0.45s:', JSON.stringify(r6));
await shot('pk_zoom1');
await page.evaluate(() => { const g = window.__game; while (g.player.zoomT >= 0 && g.player.zoomT < 0.8) g.step(1 / 60); });
await shot('pk_zoom2');
await page.evaluate(() => { const g = window.__game; while (g.player.zoomT >= 0 && g.player.zoomT < 1.22) g.step(1 / 60); });
await shot('pk_zoom3');

// 推镜期间不能操作：一直按住 W、鼠标左键并移动鼠标，推完之前角色原地不动、不开火、视角不变；推完的下一帧才开始行动
const r6b = await page.evaluate(() => {
  const g = window.__game, p = g.player, ch = p.ch;
  const t0 = window.__t.kill();
  window.__t.until(t0 + 4.2);
  g.input.hits.add('Space'); g.step(1 / 60);
  ch.invuln = 1e9;
  const s0 = { x: ch.pos.x, z: ch.pos.z, ammo: ch.ammo, yaw: p.yaw, pitch: p.pitch };
  g.input.keys.add('KeyW'); g.input.btn[0] = true;
  let frames = 0, acted = 0;
  while (p.zoomT >= 0 && frames < 200) {
    g.input.mdx = 40; g.input.mdy = -10;
    g.step(1 / 60); frames++;
    if (p.zoomT >= 0 && (Math.hypot(ch.pos.x - s0.x, ch.pos.z - s0.z) > 1e-6 || ch.ammo !== s0.ammo || p.yaw !== s0.yaw || p.pitch !== s0.pitch)) acted++;
  }
  const atEnd = { d: Math.hypot(ch.pos.x - s0.x, ch.pos.z - s0.z), ammo: ch.ammo };
  for (let i = 0; i < 12; i++) { g.input.mdx = 40; g.step(1 / 60); }
  g.input.keys.clear(); g.input.btn[0] = false;
  return { frames, acted, atEnd, ammo0: s0.ammo, moved: Math.hypot(ch.pos.x - s0.x, ch.pos.z - s0.z), ammoUsed: s0.ammo - ch.ammo, yaw: p.yaw, yaw0: s0.yaw };
});
console.log('推镜期间锁操作:', JSON.stringify(r6b));
assert.ok(r6b.frames > 60 && r6b.frames < 100, '推镜约 1.3 秒（' + r6b.frames + ' 帧）');
assert.equal(r6b.acted, 0, '推镜期间角色原地待命（移动 / 开火 / 视角都没有变化）');
assert.equal(r6b.atEnd.d, 0, '推镜结束的那一帧还没有移动');
assert.equal(r6b.atEnd.ammo, r6b.ammo0, '推镜期间没有开火');
assert.ok(r6b.moved > 0.5 && r6b.ammoUsed > 0 && r6b.yaw !== r6b.yaw0, '推完的下一帧就能行动（0.2 秒走了 ' + r6b.moved.toFixed(2) + ' 米，打了 ' + r6b.ammoUsed + ' 发）');

// ---------- 3. 阵亡途中换职业：立即重生，镜头从阵亡镜头推过去 ----------
const r7 = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  const t0 = window.__t.kill();
  g.step(1 / 60);
  const c0 = window.__t.cam();
  out.cards = [...document.querySelectorAll('#pickList .pk')].map((k) => k.dataset.id); // 数字键 1–5 对应这五张卡片
  g.input.onKey('Digit4'); g.step(1 / 60);
  out.cls = p.ch.classId; out.alive = p.ch.alive; out.zoomT = p.zoomT;
  out.pose = { sy: p.ch.rig.pivot.scale.y, rx: p.ch.rig.pivot.rotation.x };
  out.from = { y: c0.y, toChar: c0.toChar };
  out.c1 = window.__t.cam(); out.pick = window.__t.pick();
  out.stats = { d: p.ch.deaths, k: p.ch.kills, n: window.__t.n };
  return out;
});
console.log('阵亡换职业:', JSON.stringify(r7));
assert.equal(r7.cls, r7.cards[3], '按数字键 4 换成第 4 张卡片上的职业（' + r7.cards[3] + '）'); assert.equal(r7.alive, true, '阵亡时换职业立即重生');
assert.ok(r7.zoomT >= 0, '从阵亡镜头开始推镜');
assert.ok(r7.c1.toChar > 5, '推镜起点不是硬切到人物身后');
assert.equal(r7.pick.shown, false);
assert.equal(r7.stats.d, r7.stats.n, '换职业不重复计阵亡（到这一步一共阵亡 ' + r7.stats.n + ' 次）');
assert.ok(Math.abs(r7.pose.sy - 1) < 1e-6 && Math.abs(r7.pose.rx) < 1e-6, '阵亡途中换职业：新模型一出现就是站立、满高度的（' + JSON.stringify(r7.pose) + '）');

// 不按空格：读秒结束后再等 5 秒自动加入
const r7b = await page.evaluate(() => {
  const g = window.__game, p = g.player, out = {};
  const t0 = window.__t.kill();
  window.__t.until(t0 + 8.9);
  out.before = { alive: p.ch.alive, respawnT: +p.ch.respawnT.toFixed(2) };
  while (!p.ch.alive && g.time < t0 + 10) g.step(1 / 60);
  out.spawnAt = +(g.time - t0).toFixed(3);
  out.zoomT = p.zoomT; out.cam = window.__t.cam(); out.pick = window.__t.pick();
  return out;
});
console.log('自动加入:', JSON.stringify(r7b));
assert.equal(r7b.before.alive, false);
assert.ok(Math.abs(r7b.spawnAt - 9) < 0.05, '读秒 4 秒 + 等待 5 秒后自动加入');
assert.ok(r7b.zoomT >= 0, '自动加入同样从俯瞰视角推镜');
assert.ok(r7b.cam.y > 90);
assert.equal(r7b.pick.shown, false);
// ---------- 4. 真实键盘事件：活着按 H / 数字键没反应；阵亡后 H 释放鼠标、Esc 锁定（不暂停）、数字键换职业 ----------
const st = () => page.evaluate(() => { const g = window.__game; g.step(1 / 60); return { open: g.hud.pickOpen, shown: window.__t.pick().shown, paused: g.paused, cls: g.player.ch.classId, alive: g.player.ch.alive }; });
await page.keyboard.press('KeyH');
const k1 = await st();
await page.keyboard.press('Digit3');
const k2 = await st();
// 阵亡：界面自动出现；按 H 释放鼠标，Esc 再锁定（都不暂停）；读秒结束后按空格（真实按键）立即加入
await page.evaluate(() => { const g = window.__game; window.__t.kill(); g.step(1 / 60); });
const k3 = await st();
await page.keyboard.press('KeyH');
const k4 = await st();
await page.keyboard.press('Escape');
const k5 = await st();
await page.evaluate(() => { window.__t.until(window.__t.deathAt + 4.1); });
const k6 = await st();
await page.keyboard.press('Space');
const k7 = await st();
// 再阵亡一次：按数字键 3 换成第 3 张卡片上的职业，立即重生
await page.evaluate(() => { const g = window.__game; window.__t.kill(); g.step(1 / 60); });
const cards = await page.evaluate(() => [...document.querySelectorAll('#pickList .pk')].map((k) => k.dataset.id));
await page.keyboard.press('Digit3');
const k8 = await st();
console.log('真实按键:', JSON.stringify({ k1, k2, k3, k4, k5, k6, k7, k8 }), '卡片:', cards.join(','));
assert.deepEqual([k1.open, k1.shown, k1.paused, k1.cls], [false, false, false, r7.cls], '活着按 H：没有选人界面');
assert.deepEqual([k2.open, k2.shown, k2.cls, k2.alive], [false, false, r7.cls, true], '活着按数字键不能换职业');
assert.deepEqual([k3.open, k3.shown, k3.alive], [false, true, false], '阵亡：界面自动出现');
assert.deepEqual([k4.open, k4.shown, k4.paused], [true, true, false], '阵亡时按 H：释放鼠标');
assert.deepEqual([k5.open, k5.shown, k5.paused], [false, true, false], 'Esc 锁定鼠标而不是暂停');
assert.equal(k6.alive, false, '读秒结束后仍在等待');
assert.equal(k7.alive, true, '按空格立即加入战场');
assert.deepEqual([k8.open, k8.shown, k8.cls, k8.alive], [false, false, cards[2], true], '阵亡时按数字键 3 换成第 3 张卡片上的职业（' + cards[2] + '）并立即重生');

await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 20).join('\n')); }
console.log('pick: 全部通过');