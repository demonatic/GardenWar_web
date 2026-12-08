// 走路抽搐诊断：node tests/walkdiag.mjs [dt=0.0167] [frames=240] [jitter=0] [classId]
// 开一局，让玩家角色按固定步长往前走，逐帧记录位置、速度、是否着地与腿部 / 胯部姿态、模型显示高度、镜头高度，找出跳变。
// jitter > 0 时帧时长在 dt 上下随机抖动，模拟不均匀的帧间隔。
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dt0 = Number(process.argv[2] || 1 / 60), frames = Number(process.argv[3] || 240), jitter = Number(process.argv[4] || 0), classId = process.argv[5] || '';
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { const t = m.text(); if (!/GPU stall|GL Driver/.test(t)) logs.push(m.type() + ': ' + t.slice(0, 300)); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
const res = await page.evaluate((dt0, frames, jitter, classId) => {
  const g = window.__game;
  g.testMode = true; g.paused = true;
  window.__test.start({ mode: 'tdm', teamSize: 3, classId: classId || 'puff' });
  for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑，免得玩家被它们打死
  const ch = g.player.ch;
  // 站到房子正前方的空地上，朝房子走（会走上门廊的三级踏板）
  ch.spawn(-8, 0.5, -Math.PI / 2);
  g.player.yaw = -Math.PI / 2; g.player.pitch = 0;
  g.input.keys.add('KeyW');
  const rec = [];
  let seed = 12345;
  const rnd = () => { seed = (seed * 1664525 + 1013904223) >>> 0; return seed / 4294967296; };
  for (let i = 0; i < frames; i++) {
    const dt = jitter > 0 ? dt0 * (1 + (rnd() * 2 - 1) * jitter) : dt0;
    g.step(dt);
    const r = ch.rig;
    rec.push({
      dt, x: ch.pos.x, y: ch.pos.y, vy: ch.visY, cam: g.camera.position.y, z: ch.pos.z, sp: Math.hypot(ch.vel.x, ch.vel.z), gr: ch.grounded ? 1 : 0,
      leg: r.legL ? r.legL.group.rotation.x : 0, hip: r.hips.group.position.y, ph: r.phase, sy: r.pivot.scale.y,
    });
  }
  g.input.keys.clear();
  const out = { cls: ch.classId, n: rec.length, dt0, jitter, groundedOff: 0, legJumps: [], hipJumps: [], yJumps: [], spJumps: [], visJumps: [], camJumps: [], legRange: [1e9, -1e9], hipRange: [1e9, -1e9], spRange: [1e9, -1e9] };
  for (let i = 1; i < rec.length; i++) {
    const a = rec[i - 1], b = rec[i];
    if (a.gr !== b.gr) out.groundedOff++;
    out.legRange = [Math.min(out.legRange[0], b.leg), Math.max(out.legRange[1], b.leg)];
    out.hipRange = [Math.min(out.hipRange[0], b.hip), Math.max(out.hipRange[1], b.hip)];
    out.spRange = [Math.min(out.spRange[0], b.sp), Math.max(out.spRange[1], b.sp)];
    // 速度归一化后的角速度 / 高度变化（除以 dt）
    const dLeg = (b.leg - a.leg) / b.dt, dHip = (b.hip - a.hip) / b.dt, dY = (b.y - a.y) / b.dt, dSp = (b.sp - a.sp) / b.dt;
    if (i > 30) {
      if (Math.abs(dLeg) > 6) out.legJumps.push([i, +dLeg.toFixed(2)]);
      if (Math.abs(dHip) > 0.6) out.hipJumps.push([i, +dHip.toFixed(3)]);
      if (Math.abs(dY) > 0.5) out.yJumps.push([i, +dY.toFixed(3)]);
      if (Math.abs(dSp) > 8) out.spJumps.push([i, +dSp.toFixed(2)]);
      // 模型显示高度与镜头高度的逐帧速度：台阶是瞬间跳变的，这里应当是平滑的
      const dV = (b.vy - a.vy) / b.dt, dC = (b.cam - a.cam) / b.dt;
      if (Math.abs(dV) > 2.5) out.visJumps.push([i, +dV.toFixed(3)]);
      if (Math.abs(dC) > 2.5) out.camJumps.push([i, +dC.toFixed(3)]);
    }
  }
  for (const k of ['legJumps', 'hipJumps', 'yJumps', 'spJumps', 'visJumps', 'camJumps']) out[k] = out[k].slice(0, 12);
  // 髋部高度的「加速度」（相邻两帧的速度差 / dt）：平滑的正弦式起伏只有几十，折角（速度瞬间反向）是几百
  let hipAcc = 0;
  for (let i = 32; i < rec.length; i++) {
    const v0 = (rec[i - 1].hip - rec[i - 2].hip) / rec[i - 1].dt, v1 = (rec[i].hip - rec[i - 1].hip) / rec[i].dt;
    hipAcc = Math.max(hipAcc, Math.abs(v1 - v0) / rec[i].dt);
  }
  out.hipAccMax = +hipAcc.toFixed(1);
  // 髋部速度每秒反向的次数：平滑起伏每个周期 2 次
  let flips = 0;
  for (let i = 2; i < rec.length; i++) {
    const v0 = rec[i - 1].hip - rec[i - 2].hip, v1 = rec[i].hip - rec[i - 1].hip;
    if (v0 * v1 < 0 && Math.abs(v0) + Math.abs(v1) > 1e-4) flips++;
  }
  out.hipFlipsPerSec = +(flips / rec.reduce((p, r) => p + r.dt, 0)).toFixed(2);
  out.start = rec[0]; out.end = rec[rec.length - 1];
  out.sample = rec.filter((_, i) => i % 12 === 0).map((r) => [+r.x.toFixed(2), +r.y.toFixed(3), +r.vy.toFixed(3), +r.sp.toFixed(2), r.gr, +r.leg.toFixed(3), +r.hip.toFixed(3)]);
  return out;
}, dt0, frames, jitter, classId);
console.log(JSON.stringify(res));
await browser.close();
if (logs.length) console.log(logs.slice(0, 20).join('\n'));
