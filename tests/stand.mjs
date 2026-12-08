// 屋顶与棚面实心可站立检查：node tests/stand.mjs [成品 html 路径，默认 dist/index.html]
// 1) 碰撞体：遮阳伞伞面、门廊顶、房子主屋顶、披屋单坡顶、老虎窗、烟囱、房车遮阳棚、喷泉上层水盘都在，数值与模型一致；寻路网格只多了支杆和凳子
// 2) 实机：把玩家放到这些屋面 / 棚面上方落下——站得住、高度对、能在上面走，走到边缘会掉下去
// 3) 门廊里、伞下、遮阳棚下、檐口下起跳会被顶回来
// 4) 子弹与视线被这些屋面 / 棚面挡住
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const html = process.argv[2] ? path.resolve(process.argv[2]) : path.join(root, 'dist/index.html');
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
await page.goto(pathToFileURL(html).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });

let fails = 0;
const check = (name, ok, detail) => { if (!ok) fails++; console.log((ok ? 'PASS ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : '')); };
const r3 = (v) => +v.toFixed(3);

// ---------- 1) 碰撞体 ----------
const cols = await page.evaluate(() => {
  const g = window.__game, W = g.world, L = W.cols.list, nav = W.nav;
  const isCanopy = (c) => c.kind === 2 && Math.abs(c.r - 1.5) < 1e-6;
  const isSlab = (c) => c.kind === 3 && c.flat;
  const added = L.filter((c) => isCanopy(c) || isSlab(c));
  const before = nav.blocked.slice();
  for (const c of added) W.cols.remove(c);
  nav.build(W.cols);
  const navSame = before.length === nav.blocked.length && before.every((v, i) => v === nav.blocked[i]);
  for (const c of added) W.cols.list.push(c);
  nav.build(W.cols);
  const f = (c) => ({ x: c.x, z: c.z, y0: c.y0, y1: c.y1, move: c.move, shoot: c.shoot, sight: c.sight });
  return {
    canopy: L.filter(isCanopy).map((c) => ({ ...f(c), r: c.r, n: c.n, rot: +c.rot.toFixed(4) })),
    slab: L.filter(isSlab).map((c) => ({ ...f(c), hx: c.hx, hz: c.hz, yaw: c.yaw })),
    navSame,
  };
});
const can = cols.canopy;
check('两把遮阳伞各有一块伞面碰撞体：十边形、檐口 2.05 米、尖顶 2.55 米，挡人 / 挡子弹 / 挡视线',
  can.length === 2 && can.every((c) => c.r === 1.5 && c.y0 === 2.05 && c.y1 === 2.55 && c.n === 10 && c.move && c.shoot && c.sight)
  && can.some((c) => c.x === 12.05 && c.z === -22.95) && can.some((c) => c.x === -12.05 && c.z === 22.95), can);
const sl = cols.slab[0];
check('门廊顶是一块平顶板：4.5 × 15 米，底面 3.5 米、顶面 3.9 米，挡人 / 挡子弹 / 挡视线',
  cols.slab.length === 1 && sl.x === -31.75 && sl.z === 0 && sl.hx === 2.25 && sl.hz === 7.5 && sl.y0 === 3.5 && sl.y1 === 3.9 && sl.yaw === 0 && sl.move && sl.shoot && sl.sight, cols.slab);
check('寻路网格与没有这两块碰撞体时逐格相同', cols.navSame === true);

// ---------- 2) 实机站立 ----------
await page.evaluate(() => { window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' }); const g = window.__game; g.paused = true; });
// 电脑全部眩晕：这些用例只看玩家自己站在哪。电脑乱跑乱炸会把无敌状态的玩家撞飞（击退不看无敌），结果随随机数变化
await page.evaluate(() => { const g = window.__game; for (const c of g.chars) if (c !== g.player.ch && c.st) c.st.stunT = 1e9; });
// 页面内的工具：传送、逐帧推进并记录
const HELP = `
  const g = window.__game, P = g.player, ch = P.ch, dt = 1 / 60, H = ch.cls.height;
  ch.invuln = 1e9;
  const put = (x, y, z) => { ch.pos.set(x, y, z); ch.vel.set(0, 0, 0); ch.kb.set(0, 0, 0); ch.grounded = false; ch.visY = y; };
  const run = (n, rec) => { for (let i = 0; i < n; i++) { g.step(dt); if (typeof rec === 'function') rec(); else if (rec) rec.push([ch.pos.x, ch.pos.z, ch.pos.y, ch.grounded ? 1 : 0]); } };
`;
const ev = (body) => page.evaluate(`(() => { ${HELP} ${body} })()`);
const CANOPY_Y = (off) => 2.05 + 0.5 * (1 - off / 1.5); // 伞面高度（沿顶点方向）

await ev('put(12.05, 4, -22.95 - 0.5); run(90); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, cls: ch.classId, H };');
const a = await ev('return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, cls: ch.classId, H };');
check('从 4 米落到伞面上：站住，脚底在伞面高度（离伞心 0.5 米处 2.383 米）',
  a.cls === 'puff' && a.grounded && Math.abs(a.y - CANOPY_Y(0.5)) < 0.005 && Math.abs(a.x - 12.05) < 1e-6 && Math.abs(a.z + 23.45) < 1e-6, { y: r3(a.y), want: r3(CANOPY_Y(0.5)), grounded: a.grounded });

// 沿着伞面往 -z 走：贴着伞面下坡，到檐口外掉到草地
await ev('P.yaw = Math.PI; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const b = await ev('const rec = []; run(60, rec); return { rec, yaw: P.yaw };');
await page.keyboard.up('KeyW');
{
  const rec = b.rec.map(([x, z, y, gr]) => ({ x, z, y, gr, off: Math.hypot(x - 12.05, z + 22.95) }));
  const on = rec.filter((f) => f.off < 1.45);
  const last = rec[rec.length - 1];
  const okOn = on.length >= 8 && on.every((f) => f.gr === 1 && Math.abs(f.y - CANOPY_Y(f.off)) < 0.02);
  const okSlope = on.every((f, i) => i === 0 || f.y <= on[i - 1].y + 1e-6);
  const okStraight = rec.every((f) => Math.abs(f.x - 12.05) < 0.02);
  check('在伞面上走动：脚底始终贴着伞面（沿坡下降），走的是直线', okOn && okSlope && okStraight, { frames: on.length, first: r3(on[0] ? on[0].y : 0), last: r3(on[on.length - 1] ? on[on.length - 1].y : 0), maxDx: r3(Math.max(...rec.map((f) => Math.abs(f.x - 12.05)))) });
  check('走出檐口后掉到草地（0 米）并站住', last.gr === 1 && last.y === 0 && last.z < -25, { y: last.y, z: r3(last.z), grounded: !!last.gr });
}

const c = await ev('put(-31.5, 6, 0); run(90); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 6 米落到门廊顶上：站住，脚底在 3.9 米', c.grounded && Math.abs(c.y - 3.9) < 1e-6 && Math.abs(c.x + 31.5) < 1e-6 && Math.abs(c.z) < 1e-6, { y: r3(c.y), grounded: c.grounded });

// 往 +x 走到门廊顶前沿：先在顶上走，出了前沿掉到台阶外的地面
await ev('P.yaw = Math.PI / 2; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const d = await ev('const rec = []; run(90, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const rec = d.rec.map(([x, z, y, gr]) => ({ x, z, y, gr }));
  const on = rec.filter((f) => f.x < -29.7);
  const last = rec[rec.length - 1];
  check('在门廊顶上走动：脚底一直在 3.9 米', on.length >= 8 && on.every((f) => f.gr === 1 && Math.abs(f.y - 3.9) < 1e-6) && rec.every((f) => Math.abs(f.z) < 0.02), { frames: on.length, lastX: r3(on[on.length - 1] ? on[on.length - 1].x : 0) });
  check('走出前沿后掉到地面（0 米）并站住', last.gr === 1 && last.y === 0 && last.x > -28.8, { y: last.y, x: r3(last.x), grounded: !!last.gr });
}

// ---------- 3) 天花板 ----------
const jump = async () => {
  await ev('g.input.keys.clear();');
  await page.keyboard.down('Space');
  await ev('run(1);');
  await page.keyboard.up('Space');
  return ev('let head = 0, feet = 0; run(60, () => { head = Math.max(head, ch.pos.y + H); feet = Math.max(feet, ch.pos.y); }); return { head, feet, y: ch.pos.y, grounded: ch.grounded, H };');
};
const e0 = await ev('put(-32, 0.6, 0); run(30); return { y: ch.pos.y, grounded: ch.grounded };');
const e = await jump();
check('门廊里起跳：头顶到 3.5 米就被顶回来（没有碰撞体时能到 3.85 米），落回门廊地板',
  e0.grounded && Math.abs(e0.y - 0.6) < 1e-6 && e.head <= 3.5 + 1e-6 && e.head > 3.4 && e.feet <= 3.5 - e.H + 1e-6 && e.grounded && Math.abs(e.y - 0.6) < 1e-6, { head: r3(e.head), feet: r3(e.feet), H: e.H, y: r3(e.y) });
const f0 = await ev('put(12.05, 0, -22.95 - 0.8); run(30); return { y: ch.pos.y, grounded: ch.grounded };');
const f = await jump();
check('伞下起跳：头顶到 2.05 米就被顶回来（没有碰撞体时能到 3.25 米），落回地面',
  f0.grounded && f0.y === 0 && f.head <= 2.05 + 1e-6 && f.head > 1.9 && f.feet <= 2.05 - f.H + 1e-6 && f.grounded && f.y === 0, { head: r3(f.head), feet: r3(f.feet), H: f.H, y: f.y });

// ---------- 4) 子弹与视线 ----------
const los = await page.evaluate(() => {
  const g = window.__game;
  const has = (p, q, mode) => g.hasLOS({ x: p[0], y: p[1], z: p[2] }, { x: q[0], y: q[1], z: q[2] }, 0, mode);
  const both = (p, q) => [has(p, q, 0), has(p, q, 1)];
  return {
    canopyUp: both([12.85, 1, -22.95], [12.85, 4, -22.95]), // 伞下往上
    canopySide: both([14.6, 1, -22.95], [14.6, 4, -22.95]), // 伞外侧往上
    slabUp: both([-31.5, 2, 3], [-31.5, 5.5, 3]), // 门廊里往上
    slabUnder: both([-31.5, 2, 0], [-25, 2, 0]), // 门廊里水平往外
  };
});
check('伞面挡住子弹和视线（伞下往上）；伞外侧往上不挡', los.canopyUp[0] === false && los.canopyUp[1] === false && los.canopySide[0] === true && los.canopySide[1] === true, los);
check('门廊顶挡住子弹和视线（门廊里往上）；门廊里水平往外不挡', los.slabUp[0] === false && los.slabUp[1] === false && los.slabUnder[0] === true && los.slabUnder[1] === true, los);

// ---------- 5) 真的能上去：豌豆射手的高跳爆豆（Q） ----------
// 普通跳跃只有 1.6 米，够不到 2.05 米的伞面和 3.9 米的门廊顶；高跳爆豆约 10 米
const g0 = await ev('put(-27.5, 0, 0); run(20); return { y: ch.pos.y, grounded: ch.grounded };');
const g1 = await ev(`
  P.yaw = -Math.PI / 2; ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1;
  g.input.keys.clear(); g.input.hits.add('ShiftLeft'); run(2); // 先按 Shift：技能生效后再按空格才是高跳（同帧按的话跳出去的还是普通跳）
  const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1, peak = [];
  g.input.keys.add('Space'); run(1); g.input.keys.delete('Space');
  g.input.keys.add('KeyW');
  for (let i = 0; i < 150; i++) { if (ch.pos.x < -28.5) g.input.keys.delete('KeyW'); run(1, () => peak.push(ch.pos.y)); } // 飘到门廊顶上方就松手：现在一直按着会飘上主屋顶、翻过屋脊
  g.input.keys.clear();
  return { used, x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, peak: Math.max(...peak) };
`);
check('高跳爆豆 + 前进：从台阶前起跳，落到门廊顶上（3.9 米）', g0.grounded && g0.y === 0 && g1.used && g1.grounded && Math.abs(g1.y - 3.9) < 1e-6 && g1.x < -29.5 && g1.x > -34 && g1.peak > 5, { used: g1.used, peak: r3(g1.peak), x: r3(g1.x), y: r3(g1.y), grounded: g1.grounded });
const h1 = await ev(`
  P.yaw = 0; put(12.05, 0, -22.95 - 2.6); run(20); ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1;
  g.input.keys.clear(); g.input.hits.add('ShiftLeft'); run(2);
  const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1, peak = [];
  g.input.keys.add('Space'); run(1); g.input.keys.delete('Space');
  run(55, () => peak.push(ch.pos.y)); // 先原地升到最高点附近
  for (let i = 0; i < 150 && !ch.grounded; i++) { // 再往伞心方向飘，进了伞面范围就松手
    const off = Math.hypot(ch.pos.x - 12.05, ch.pos.z + 22.95);
    if (off > 1.6) g.input.keys.add('KeyW'); else g.input.keys.delete('KeyW');
    run(1, () => peak.push(ch.pos.y));
  }
  g.input.keys.clear(); run(5);
  return { used, y: ch.pos.y, off: Math.hypot(ch.pos.x - 12.05, ch.pos.z + 22.95), grounded: ch.grounded, peak: Math.max(...peak) };
`);
check('高跳爆豆：从伞外起跳到最高点再往伞心飘，落在伞面上', h1.used && h1.grounded && h1.off < 1.5 && h1.y > 2.05 && h1.y < 2.55 && h1.peak > 5, { used: h1.used, peak: r3(h1.peak), off: r3(h1.off), y: r3(h1.y), grounded: h1.grounded });

// ---------- 6) 这一轮补上的大件：碰撞体数值与寻路 ----------
const ROOF = (x) => 13.74 - (13.74 - 7.95) * Math.min(1, Math.abs(x + 40) / 6.9); // 主屋顶坡面高度
const SHED = (z, s = 1) => 6.71 - (6.71 - 4.81) * Math.min(1, Math.abs(z - s * 12.75) / 8.9); // 披屋单坡顶（s = 1 南，−1 北）
const AWN = (z) => 3.02 - (3.02 - 2.7) * Math.min(1, Math.abs(z - 24.8) / 2); // 房车遮阳棚（屋脊 z = 24.8，外沿 22.8）
const near = (a, b, e = 1e-9) => Math.abs(a - b) < e;
const big = await page.evaluate(() => {
  const g = window.__game, W = g.world, L = W.cols.list, nav = W.nav;
  const near = (a, b) => Math.abs(a - b) < 1e-9;
  const gable = (c) => c.kind === 3 && !c.flat;
  const pick = {
    roof: L.filter((c) => gable(c) && near(c.x, -40) && near(c.z, 0)),
    shed: L.filter((c) => gable(c) && near(c.x, -39.2) && near(c.hz, 8.9)),
    dormerRoof: L.filter((c) => gable(c) && near(c.x, -36.2)),
    awning: L.filter((c) => gable(c) && near(c.z, 24.8)),
    house: L.filter((c) => c.kind === 0 && near(c.x, -40) && near(c.z, 0) && near(c.hx, 6) && near(c.hz, 13)),
    shedBox: L.filter((c) => c.kind === 0 && near(c.x, -39.2) && near(c.hz, 4.2)),
    dormer: L.filter((c) => c.kind === 0 && near(c.x, -36.3)),
    chimney: L.filter((c) => c.kind === 0 && near(c.x, -42.5) && near(c.z, -6)),
    bowl: L.filter((c) => c.kind === 1 && near(c.x, 0) && near(c.z, 0) && near(c.r, 1.76)),
    pole: L.filter((c) => c.kind === 1 && near(c.r, 0.07) && near(c.y1, 2.7)),
    stool: L.filter((c) => c.kind === 1 && near(c.r, 0.26) && near(c.y1, 0.5) && c.z > 23 && c.z < 24),
  };
  const f = (c) => ({ kind: c.kind, x: c.x, z: c.z, y0: c.y0, y1: c.y1, hx: c.hx, hz: c.hz, r: c.r, yaw: c.yaw, move: c.move, shoot: c.shoot, sight: c.sight });
  const out = {};
  for (const k in pick) out[k] = pick[k].map(f);
  // 寻路：拿掉这批新碰撞体后重建，看哪些格子变了
  const added = [].concat(pick.roof, pick.shed, pick.dormerRoof, pick.awning, pick.dormer, pick.chimney, pick.bowl, pick.pole, pick.stool);
  nav.build(W.cols); // 先按当前全部碰撞体重建一份基线（电脑放的炮台会让游戏里的旧网格过期）
  const before = nav.blocked.slice();
  for (const c of added) W.cols.remove(c);
  nav.build(W.cols);
  const diff = [];
  for (let k = 0; k < before.length; k++) if (before[k] !== nav.blocked[k]) diff.push([nav.cx(k % nav.cols), nav.cz(Math.floor(k / nav.cols)), before[k], nav.blocked[k]]);
  for (const c of added) W.cols.list.push(c);
  nav.build(W.cols);
  out.navDiff = diff;
  return out;
});
{
  const R = big.roof[0], H = big.house[0];
  check('房子主屋顶：一块人字顶，屋脊沿 z 轴（yaw = π/2），长 26.3 米、跨 13.8 米，檐口 7.95 米、屋脊 13.74 米，挡人 / 挡子弹 / 挡视线',
    big.roof.length === 1 && R.y0 === 7.95 && R.y1 === 13.74 && near(R.hx, 13.15) && near(R.hz, 6.9) && near(R.yaw, Math.PI / 2) && R.move && R.shoot && R.sight, big.roof);
  check('房子墙体碰撞盒顶面降到 8 米（原来的 12 米把屋脊一带盖住了）',
    big.house.length === 1 && H.y0 === 0 && H.y1 === 8 && near(H.hx, 6) && near(H.hz, 13), big.house);
  check('南北披屋各一块单坡顶：外侧檐口 4.81 米、靠主屋一侧 6.71 米，宽 9 米、水平跨 8.9 米；披屋盒顶降到 4.81 米',
    big.shed.length === 2 && big.shed.every((c) => near(c.x, -39.2) && near(c.hx, 4.5) && near(c.hz, 8.9) && c.y0 === 4.81 && c.y1 === 6.71 && near(Math.abs(c.z), 12.75) && c.move && c.shoot && c.sight)
    && big.shedBox.length === 2 && big.shedBox.every((c) => near(c.x, -39.2) && near(c.hx, 4.2) && near(c.hz, 4.2) && c.y1 === 4.81 && near(Math.abs(c.z), 17.2)), { shed: big.shed, shedBox: big.shedBox });
  check('两扇老虎窗：墙体盒（9.6–11.6 米）+ 小屋面（檐口 11.6 米、屋脊 12.7 米）',
    big.dormer.length === 2 && big.dormer.every((c) => near(c.x, -36.3) && near(c.hx, 0.85) && near(c.hz, 1.1) && c.y0 === 9.6 && c.y1 === 11.6 && near(Math.abs(c.z), 7.2))
    && big.dormerRoof.length === 2 && big.dormerRoof.every((c) => near(c.x, -36.2) && near(c.hx, 1.05) && near(c.hz, 1.47) && c.y0 === 11.6 && c.y1 === 12.7 && near(Math.abs(c.z), 7.2)), { dormer: big.dormer, dormerRoof: big.dormerRoof });
  check('烟囱：烟囱身 1.4 米见方、9.6–17.8 米；烟囱帽 1.9 米见方、17.8–18.5 米',
    big.chimney.length === 2 && big.chimney.every((c) => near(c.x, -42.5) && near(c.z, -6))
    && big.chimney.some((c) => near(c.hx, 0.7) && near(c.hz, 0.7) && c.y0 === 9.6 && c.y1 === 17.8)
    && big.chimney.some((c) => near(c.hx, 0.95) && near(c.hz, 0.95) && c.y0 === 17.8 && c.y1 === 18.5), big.chimney);
  check('房车遮阳棚：一块斜顶，屋脊在靠车身一侧（z = 24.8、3.02 米）、外沿 2.7 米，宽 5.6 米、进深 2 米；两根支杆',
    big.awning.length === 1 && near(big.awning[0].x, -0.9) && near(big.awning[0].z, 24.8) && near(big.awning[0].hx, 2.8) && near(big.awning[0].hz, 2) && big.awning[0].y0 === 2.7 && big.awning[0].y1 === 3.02 && big.awning[0].yaw === 0
    && big.pole.length === 2 && big.pole.every((c) => c.r === 0.07 && c.y0 === 0 && c.y1 === 2.7 && near(c.z, 22.84)) && big.pole.some((c) => near(c.x, -3.62)) && big.pole.some((c) => near(c.x, 1.82)), { awning: big.awning, pole: big.pole });
  check('遮阳棚下两张凳子：半径 0.26 米、高 0.5 米',
    big.stool.length === 2 && big.stool.every((c) => c.r === 0.26 && c.y0 === 0 && c.y1 === 0.5) && big.stool.some((c) => c.x === -3.5 && c.z === 23.5) && big.stool.some((c) => c.x === -1.75 && c.z === 23.4), big.stool);
  check('喷泉上层水盘：半径 1.76 米、2.3–2.85 米的圆柱（原来只有半径 0.95 米的中心柱）',
    big.bowl.length === 1 && big.bowl[0].r === 1.76 && big.bowl[0].y0 === 2.3 && big.bowl[0].y1 === 2.85 && big.bowl[0].move && big.bowl[0].shoot && big.bowl[0].sight, big.bowl);
  check('拿掉这批新碰撞体后，寻路网格只有支杆挡住的格子被放开（x ∈ (−5, 3)、z ∈ (22, 25)，都是 1 → 0，没有格子变得更堵）',
    big.navDiff.length > 0 && big.navDiff.every(([x, z, a, b]) => x > -5 && x < 3 && z > 22 && z < 25 && a === 1 && b === 0), big.navDiff);
}

// ---------- 7) 实机：五处大件都站得住、能走、走出边缘会掉 ----------
// 房子主屋顶
const r1 = await ev('put(-36.5, 14, 0); run(90); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 14 米落到主屋顶前坡：站住，脚底在坡面高度（x = −36.5 处 10.804 米）',
  r1.grounded && Math.abs(r1.y - ROOF(-36.5)) < 0.005 && near(r1.x, -36.5) && near(r1.z, 0), { y: r3(r1.y), want: r3(ROOF(-36.5)), grounded: r1.grounded });
await ev('P.yaw = -Math.PI / 2; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const r2 = await ev('const rec = []; run(60, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const rec = r2.rec, on = rec.filter((f) => f[0] > -40), top = Math.max(...rec.map((f) => f[2]));
  const okOn = on.length >= 8 && on.every((f) => f[3] === 1 && Math.abs(f[2] - ROOF(f[0])) < 0.02);
  const okUp = on.every((f, i) => i === 0 || f[2] >= on[i - 1][2] - 1e-6);
  check('在主屋顶上往屋脊走：脚底始终贴着坡面（沿坡上升）、走直线，屋脊处最高 13.74 米',
    okOn && okUp && rec.every((f) => Math.abs(f[1]) < 0.02) && Math.abs(top - 13.74) < 0.07, { frames: on.length, top: r3(top), lastX: r3(rec[rec.length - 1][0]) });
}
await ev('put(-40, 14, 0); run(30); P.yaw = Math.PI / 2; g.input.keys.clear();');
const r3rec = await ev('const rec = []; g.input.keys.add("KeyW"); for (let i = 0; i < 150; i++) { if (i > 0 && !ch.grounded) g.input.keys.delete("KeyW"); run(1, rec); } g.input.keys.clear(); return { rec };');
{
  const rec = r3rec.rec, on = rec.filter((f) => f[0] < -33.0), last = rec[rec.length - 1];
  const okOn = on.length >= 8 && on.every((f) => f[3] === 1 && Math.abs(f[2] - ROOF(f[0])) < 0.02);
  check('从屋脊往下走出檐口：先贴着坡面走到檐口（7.95 米），再掉到门廊顶上（3.9 米）并站住',
    okOn && last[3] === 1 && near(last[2], 3.9) && last[0] > -34 && last[0] < -29.2, { frames: on.length, lastX: r3(last[0]), lastY: r3(last[2]) });
}
// 烟囱
const c1 = await ev('put(-40.5, 14, -6); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('落到主屋顶后坡、烟囱旁：站住（x = −40.5 处 13.32 米）', c1.grounded && Math.abs(c1.y - ROOF(-40.5)) < 0.005 && near(c1.z, -6), { y: r3(c1.y), want: r3(ROOF(-40.5)) });
await ev('P.yaw = -Math.PI / 2; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const c2 = await ev('const rec = []; run(60, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const last = c2.rec[c2.rec.length - 1];
  check('往烟囱走：被烟囱身挡在 x ≈ −41.35（烟囱壁在 −41.8，角色半径 0.45）', last[3] === 1 && Math.abs(last[0] + 41.35) < 0.02 && Math.abs(last[2] - ROOF(last[0])) < 0.02, { x: r3(last[0]), y: r3(last[2]) });
}
const c3 = await ev('put(-42.5, 20, -6); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 20 米落到烟囱帽上：站住，脚底在 18.5 米', c3.grounded && near(c3.y, 18.5) && near(c3.x, -42.5) && near(c3.z, -6), { y: r3(c3.y), grounded: c3.grounded });
await ev('P.yaw = Math.PI / 2; g.input.keys.clear();');
const c4 = await ev('const rec = []; g.input.keys.add("KeyW"); for (let i = 0; i < 140; i++) { if (i > 0 && !ch.grounded) g.input.keys.delete("KeyW"); run(1, rec); } g.input.keys.clear(); return { rec };');
{
  const last = c4.rec[c4.rec.length - 1];
  check('从烟囱帽上走出去：掉回主屋顶并站住', last[3] === 1 && Math.abs(last[2] - ROOF(last[0])) < 0.02 && last[0] > -41.4 && last[2] < 14, { x: r3(last[0]), y: r3(last[2]) });
}
// 老虎窗
const d1 = await ev('put(-34.6, 11, 7.2); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('落到主屋顶前坡、老虎窗旁：站住（x = −34.6 处 9.209 米）', d1.grounded && Math.abs(d1.y - ROOF(-34.6)) < 0.005, { y: r3(d1.y), want: r3(ROOF(-34.6)) });
await ev('P.yaw = -Math.PI / 2; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const d2 = await ev('const rec = []; run(60, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const last = d2.rec[d2.rec.length - 1];
  check('往老虎窗走：被窗墙挡在 x ≈ −35.0（墙面在 −35.45，角色半径 0.45）', last[3] === 1 && Math.abs(last[0] + 35.0) < 0.02 && Math.abs(last[2] - ROOF(last[0])) < 0.02, { x: r3(last[0]), y: r3(last[2]) });
}
// 披屋单坡顶（南侧）
const s1 = await ev('put(-39.2, 9, 17.2); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 9 米落到南披屋单坡顶上：站住，脚底在坡面高度（z = 17.2 处 5.76 米）', s1.grounded && Math.abs(s1.y - SHED(17.2)) < 0.005 && near(s1.x, -39.2), { y: r3(s1.y), want: r3(SHED(17.2)) });
const s1n = await ev('put(-39.2, 9, -17.2); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('北披屋单坡顶同样站得住（z = −17.2 处 5.76 米）', s1n.grounded && Math.abs(s1n.y - SHED(-17.2, -1)) < 0.005, { y: r3(s1n.y), want: r3(SHED(-17.2, -1)) });
await ev('put(-39.2, 9, 17.2); run(40); P.yaw = Math.PI; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const s2 = await ev('const rec = []; run(90, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const rec = s2.rec, on = rec.filter((f) => f[1] > 13.5), last = rec[rec.length - 1];
  const okOn = on.length >= 8 && on.every((f) => f[3] === 1 && Math.abs(f[2] - SHED(f[1])) < 0.02);
  const okUp = on.every((f, i) => i === 0 || f[2] >= on[i - 1][2] - 1e-6);
  check('在披屋顶上往主屋走：脚底贴着坡面上升，被主屋墙挡在 z ≈ 13.45（墙面在 13，角色半径 0.45）',
    okOn && okUp && last[3] === 1 && Math.abs(last[1] - 13.45) < 0.02 && Math.abs(last[2] - SHED(last[1])) < 0.02, { frames: on.length, z: r3(last[1]), y: r3(last[2]) });
}
await ev('put(-39.2, 7, 17.2); run(40); P.yaw = 0; g.input.keys.clear();');
const s3 = await ev('const rec = []; g.input.keys.add("KeyW"); for (let i = 0; i < 150; i++) { if (i > 0 && !ch.grounded) g.input.keys.delete("KeyW"); run(1, rec); } g.input.keys.clear(); return { rec };');
{
  const rec = s3.rec, on = rec.filter((f) => f[1] < 21.6), last = rec[rec.length - 1];
  const okOn = on.length >= 8 && on.every((f) => f[3] === 1 && Math.abs(f[2] - SHED(f[1])) < 0.02);
  check('在披屋顶上往外走出檐口：先贴着坡面下降（檐口 4.81 米），再掉下去并站住',
    okOn && last[3] === 1 && last[2] < 4.5 && last[1] > 21.9, { frames: on.length, lastZ: r3(last[1]), lastY: r3(last[2]) });
}
// 房车遮阳棚
const a1 = await ev('put(-0.9, 5, 23.8); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 5 米落到房车遮阳棚上：站住，脚底在棚面高度（z = 23.8 处 2.86 米）', a1.grounded && Math.abs(a1.y - AWN(23.8)) < 0.005 && near(a1.z, 23.8), { y: r3(a1.y), want: r3(AWN(23.8)) });
await ev('P.yaw = 0; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const a2 = await ev('const rec = []; run(30, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const rec = a2.rec, on = rec.filter((f) => f[1] < 24.45), last = rec[rec.length - 1];
  const okOn = on.length >= 4 && on.every((f) => f[3] === 1 && Math.abs(f[2] - AWN(f[1])) < 0.02);
  check('在遮阳棚上往车身走：贴着棚面上升到屋脊，再跨上车顶（3.3 米）', okOn && last[3] === 1 && near(last[2], 3.3) && last[1] > 24.6 && last[1] < 27.8, { frames: on.length, lastZ: r3(last[1]), lastY: r3(last[2]) });
}
await ev('put(-0.9, 4, 23.8); run(40); P.yaw = Math.PI; g.input.keys.clear();');
const a3 = await ev('const rec = []; g.input.keys.add("KeyW"); for (let i = 0; i < 120; i++) { if (i > 0 && !ch.grounded) g.input.keys.delete("KeyW"); run(1, rec); } g.input.keys.clear(); return { rec };');
{
  const rec = a3.rec, on = rec.filter((f) => f[1] > 22.85), last = rec[rec.length - 1];
  const okOn = on.length >= 4 && on.every((f) => f[3] === 1 && Math.abs(f[2] - AWN(f[1])) < 0.02);
  check('在遮阳棚上往外走出棚沿：先贴着棚面下降（外沿 2.7 米），再掉到地面并站住', okOn && last[3] === 1 && last[2] < 0.5 && last[1] < 22.5, { frames: on.length, lastZ: r3(last[1]), lastY: r3(last[2]) });
}
await ev('put(1.82, 0, 21.2); run(30); P.yaw = 0; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const p1 = await ev('const rec = []; run(40, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const last = p1.rec[p1.rec.length - 1];
  check('往支杆走：被挡在 z ≈ 22.32（支杆在 22.84、半径 0.07，角色半径 0.45）', last[3] === 1 && Math.abs(last[1] - 22.32) < 0.02 && near(last[2], 0) && near(last[0], 1.82), { x: r3(last[0]), z: r3(last[1]), y: r3(last[2]) });
}
const st1 = await ev('put(-1.75, 0.6, 23.4); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 0.6 米落到凳子上：站住，脚底在 0.5 米', st1.grounded && near(st1.y, 0.5) && near(st1.x, -1.75) && near(st1.z, 23.4), { y: r3(st1.y), grounded: st1.grounded });
// 喷泉上层水盘
const b1 = await ev('put(1.6, 4.5, 0); run(60); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('从 4.5 米落到喷泉上层水盘上：站住，脚底在 2.85 米', b1.grounded && near(b1.y, 2.85) && near(b1.x, 1.6) && near(b1.z, 0), { y: r3(b1.y), grounded: b1.grounded });
await ev('P.yaw = Math.PI / 2; g.input.keys.clear();');
const b2 = await ev('const rec = []; g.input.keys.add("KeyW"); for (let i = 0; i < 90; i++) { if (i > 0 && !ch.grounded) { g.input.keys.delete("KeyW"); g.input.keys.add("KeyS"); } run(1, rec); } g.input.keys.clear(); return { rec };');
{
  const last = b2.rec[b2.rec.length - 1];
  check('从水盘上往外走出盘沿：掉进下池（池底 1.05 米）并站住', last[3] === 1 && near(last[2], 1.05) && last[0] > 2.03, { x: r3(last[0]), y: r3(last[2]) });
}
await ev('put(3.0, 1.05, 0); run(20); P.yaw = -Math.PI / 2; g.input.keys.clear();');
await page.keyboard.down('KeyW');
const b3 = await ev('const rec = []; run(40, rec); return { rec };');
await page.keyboard.up('KeyW');
{
  const last = b3.rec[b3.rec.length - 1];
  check('在下池里往水盘走：被盘沿挡在 x ≈ 2.21（盘沿外半径 1.76，角色半径 0.45）', last[3] === 1 && Math.abs(last[0] - 2.21) < 0.02 && near(last[2], 1.05), { x: r3(last[0]), y: r3(last[2]) });
}

// ---------- 8) 天花板 ----------
const a4 = await ev('put(-0.9, 0, 23.8); run(30); return { y: ch.pos.y, grounded: ch.grounded };');
const a5 = await jump();
check('遮阳棚下起跳：头顶到 2.7 米就被顶回来（没有碰撞体时能到 3.25 米），落回地面',
  a4.grounded && near(a4.y, 0) && a5.head <= 2.7 + 1e-6 && a5.head > 2.5 && a5.feet <= 1.05 + 1e-6 && a5.grounded && near(a5.y, 0), { head: r3(a5.head), feet: r3(a5.feet), y: r3(a5.y) });
const e1 = await ev('put(-33.4, 3.9, 0); run(30); ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1; g.input.keys.clear(); g.input.hits.add("ShiftLeft"); run(2); const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1; g.input.keys.add("Space"); run(1); g.input.keys.delete("Space"); let head = 0, feet = 0; run(140, () => { head = Math.max(head, ch.pos.y + H); feet = Math.max(feet, ch.pos.y); }); return { used, head, feet, y: ch.pos.y, grounded: ch.grounded };');
check('在门廊顶上、檐口正下方起高跳：头顶被主屋檐口底面顶在 7.95 米（没有碰撞体时能到 13.9 米），落回门廊顶',
  e1.used && e1.head <= 7.95 + 1e-6 && e1.head > 7.8 && e1.feet <= 6.3 + 1e-6 && e1.grounded && near(e1.y, 3.9), { head: r3(e1.head), feet: r3(e1.feet), y: r3(e1.y) });

// ---------- 9) 子弹与视线 ----------
const los2 = await page.evaluate(() => {
  const g = window.__game;
  const has = (p, q, mode) => g.hasLOS({ x: p[0], y: p[1], z: p[2] }, { x: q[0], y: q[1], z: q[2] }, 0, mode);
  const both = (p, q) => [has(p, q, 0), has(p, q, 1)];
  return {
    roof: both([-20, 12, 0], [-40, 12, 0]), // 花园一侧平射主屋顶
    roofOver: both([-20, 16, 0], [-40, 16, 0]), // 高过屋脊
    eave: both([-33.4, 6, 0], [-33.4, 9, 0]), // 檐口下方往上
    shed: both([-39.2, 6, 25], [-39.2, 6, 10]), // 披屋单坡顶
    shedUnder: both([-39.2, 3, 25], [-39.2, 3, 10]), // 披屋墙
    awningUp: both([-0.9, 1, 23.8], [-0.9, 5, 23.8]), // 棚下往上
    awningSide: both([-0.9, 1, 22], [-0.9, 5, 22]), // 棚外侧往上
    bowlIn: both([1.4, 1.2, 0], [1.4, 4, 0]), // 水盘正下方往上
    bowlOut: both([2.5, 1.2, 0], [2.5, 4, 0]), // 水盘外侧往上
    chimney: both([-38, 14, -6], [-46, 14, -6]), // 烟囱身
    chimneyOver: both([-38, 19.5, -6], [-46, 19.5, -6]), // 高过烟囱帽
    dormer: both([-30, 11, 7.2], [-40, 11, 7.2]), // 老虎窗
  };
});
check('主屋顶挡住子弹和视线（花园一侧平射）；高过屋脊不挡', los2.roof[0] === false && los2.roof[1] === false && los2.roofOver[0] === true && los2.roofOver[1] === true, los2);
check('檐口底面挡住子弹和视线（檐口下方往上）', los2.eave[0] === false && los2.eave[1] === false, los2);
check('披屋单坡顶挡住子弹和视线；披屋墙也挡', los2.shed[0] === false && los2.shed[1] === false && los2.shedUnder[0] === false && los2.shedUnder[1] === false, los2);
check('遮阳棚挡住子弹和视线（棚下往上）；棚外侧往上不挡', los2.awningUp[0] === false && los2.awningUp[1] === false && los2.awningSide[0] === true && los2.awningSide[1] === true, los2);
check('水盘挡住子弹和视线（盘下往上）；盘外侧往上不挡', los2.bowlIn[0] === false && los2.bowlIn[1] === false && los2.bowlOut[0] === true && los2.bowlOut[1] === true, los2);
check('烟囱身挡住子弹和视线；高过烟囱帽不挡；老虎窗挡住', los2.chimney[0] === false && los2.chimney[1] === false && los2.chimneyOver[0] === true && los2.chimneyOver[1] === true && los2.dormer[0] === false && los2.dormer[1] === false, los2);

// ---------- 10) 真的能上去 ----------
const q0 = await ev('put(-31.5, 5, 0); run(30); P.yaw = -Math.PI / 2; ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1; g.input.keys.clear(); g.input.hits.add("ShiftLeft"); run(2); const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1, peak = []; g.input.keys.add("Space"); run(1); g.input.keys.delete("Space"); for (let i = 0; i < 160; i++) { if (ch.pos.y > 7.9 && ch.pos.x > -35) g.input.keys.add("KeyW"); else g.input.keys.delete("KeyW"); run(1, () => peak.push(ch.pos.y)); } g.input.keys.clear(); run(5); return { used, x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, peak: Math.max(...peak) };');
check('高跳爆豆 + 前进：从门廊顶上起跳，高过檐口后往屋里飘，落到主屋顶前坡上', q0.used && q0.grounded && Math.abs(q0.y - ROOF(q0.x)) < 0.02 && q0.x < -33.2 && q0.x > -40 && q0.peak > 12, { used: q0.used, peak: r3(q0.peak), x: r3(q0.x), y: r3(q0.y), grounded: q0.grounded });
const q1 = await ev('put(-39.2, 0, 22.6); run(20); P.yaw = Math.PI; ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1; g.input.keys.clear(); g.input.hits.add("ShiftLeft"); run(2); const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1, peak = []; g.input.keys.add("Space"); run(1); g.input.keys.delete("Space"); for (let i = 0; i < 200; i++) { if (ch.pos.y > 5.2 && ch.pos.z > 18) g.input.keys.add("KeyW"); else g.input.keys.delete("KeyW"); run(1, () => peak.push(ch.pos.y)); } g.input.keys.clear(); run(5); return { used, x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, peak: Math.max(...peak) };');
check('高跳爆豆 + 前进：从披屋外的地面起跳，落在披屋单坡顶上', q1.used && q1.grounded && q1.y > 4.8 && q1.y < 6.72 && q1.z > 13.4 && q1.z < 21.95 && q1.peak > 9, { used: q1.used, peak: r3(q1.peak), y: r3(q1.y), z: r3(q1.z), grounded: q1.grounded });
const q2 = await ev('put(-39.2, 6.5, 15); run(20); P.yaw = Math.PI; ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1; g.input.keys.clear(); g.input.hits.add("ShiftLeft"); run(2); const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1, peak = []; g.input.keys.add("Space"); run(1); g.input.keys.delete("Space"); for (let i = 0; i < 220; i++) { if (ch.pos.y > 13.3 && ch.pos.z > 11) g.input.keys.add("KeyW"); else g.input.keys.delete("KeyW"); run(1, () => peak.push(ch.pos.y)); } g.input.keys.clear(); run(5); return { used, x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, peak: Math.max(...peak) };');
check('高跳爆豆 + 前进：从披屋顶上起跳，落到主屋顶上（x = −39.2 处 13.07 米）',
  q2.used && q2.grounded && Math.abs(q2.y - ROOF(q2.x)) < 0.02 && Math.abs(q2.x + 39.2) < 0.05 && q2.z < 13.1 && q2.z > -13.1 && q2.peak > 15, { used: q2.used, peak: r3(q2.peak), x: r3(q2.x), y: r3(q2.y), z: r3(q2.z), grounded: q2.grounded });
const q3 = await ev('put(-0.9, 0, 21.2); run(20); ch.abCd[0] = 0; ch.st.jumpT = 0; ch.st.jumpMul = 1; g.input.keys.clear(); g.input.hits.add("ShiftLeft"); run(2); const used = ch.st.jumpT > 0 && ch.st.jumpMul > 1, peak = []; g.input.keys.add("Space"); run(1); g.input.keys.delete("Space"); for (let i = 0; i < 240; i++) { if (ch.pos.y > 3.3) { const dx = -0.9 - ch.pos.x, dz = 23.5 - ch.pos.z, d = Math.hypot(dx, dz), v = Math.hypot(ch.vel.x, ch.vel.z); if (d > 0.3 + v * 0.3) { P.yaw = Math.atan2(dx, dz); g.input.keys.add("KeyW"); } else g.input.keys.delete("KeyW"); } else g.input.keys.delete("KeyW"); run(1, () => peak.push(ch.pos.y)); } g.input.keys.clear(); run(5); return { used, x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded, peak: Math.max(...peak) };');
check('高跳爆豆：从棚外的地面起跳到最高点再往棚里飘，落在遮阳棚上',
  q3.used && q3.grounded && q3.y > 2.69 && q3.y < 3.03 && q3.z > 22.5 && q3.z < 24.55 && q3.peak > 9, { used: q3.used, peak: r3(q3.peak), y: r3(q3.y), z: r3(q3.z), grounded: q3.grounded });
const q4 = await ev('put(2.25, 1.05, 0); run(20); P.yaw = -Math.PI / 2; ch.st.jumpT = 0; ch.st.jumpMul = 1; g.input.keys.clear(); g.input.keys.add("KeyW"); g.input.keys.add("Space"); run(1); g.input.keys.delete("Space"); for (let i = 0; i < 90; i++) { if (ch.pos.x < 1.75) g.input.keys.delete("KeyW"); run(1); } g.input.keys.clear(); run(5); return { x: ch.pos.x, y: ch.pos.y, z: ch.pos.z, grounded: ch.grounded };');
check('普通跳跃 + 前进：在下池里起跳，落到上层水盘上（2.85 米）', q4.grounded && near(q4.y, 2.85) && q4.x >= 1.39 && q4.x <= 2.04, { x: r3(q4.x), y: r3(q4.y), grounded: q4.grounded });

// ---------- 截图：站在伞面上 / 门廊顶上 ----------
await page.evaluate(() => { for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); } });
await ev('P.yaw = ch.yaw = 2.38; put(11.85, 4, -22.65); run(90); g.fx.clear(); window.__view(16.2, 4.4, -27.2, 12.05, 2.5, -22.95, 45); return ch.pos.y;');
await page.screenshot({ path: path.join(root, 'tests/out/stand-canopy.png') });
await ev('P.yaw = ch.yaw = 0.9; put(-31.5, 6, 1.5); run(90); g.fx.clear(); window.__view(-23.5, 7.5, 9.5, -31.5, 4.7, 1, 50); return ch.pos.y;');
await page.screenshot({ path: path.join(root, 'tests/out/stand-porch.png') });
// ---------- 截图：五处大件 ----------
await ev('P.yaw = ch.yaw = 2.2; put(-38.2, 13.5, -2); run(90); g.fx.clear(); window.__view(-26.5, 17.5, -15, -39.5, 11.5, -3, 50); return ch.pos.y;');
await page.screenshot({ path: path.join(root, 'tests/out/stand-roof.png') });
await ev('P.yaw = ch.yaw = 2.4; put(-39.2, 7, 17.2); run(90); g.fx.clear(); window.__view(-27, 10.5, 29, -39.2, 5.2, 17.5, 50); return ch.pos.y;');
await page.screenshot({ path: path.join(root, 'tests/out/stand-shed.png') });
await ev('P.yaw = ch.yaw = -0.6; put(-0.9, 4, 23.6); run(90); g.fx.clear(); window.__view(-7.5, 4.6, 18.2, -0.9, 2.4, 24.2, 50); return ch.pos.y;');
await page.screenshot({ path: path.join(root, 'tests/out/stand-awning.png') });
await ev('P.yaw = ch.yaw = 0.8; put(1.6, 4, 0.3); run(90); g.fx.clear(); for (let i = 0; i < 180; i++) { g.world.update(1 / 60, g.fx, g.camera.position); g.fx.update(1 / 60, g.w, g.h); } g.camera.fov = 50; g.camera.updateProjectionMatrix(); g.fx.update(0, g.w, g.h); window.__view(6.2, 4.6, 6.2, 0.6, 2.5, 0, 50); return ch.pos.y;');
await page.screenshot({ path: path.join(root, 'tests/out/stand-bowl.png') });

await browser.close();
console.log(fails ? '有 ' + fails + ' 项未通过' : '全部通过');
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); }
process.exit(fails ? 1 : 0);
