// 开场镜头检查：进入对局 → 俯瞰全图 → 俯冲到对手方那段路的正中前方（路的正中是画面正中，不锁定任何人）→ 边转身边低空飞回己方 →
// 边减速边转回朝向对手方，直接停在操作视角上 → 所有人开始行动；并检查两队开局都排成 V 形、有人站在路的正中
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { introDur, introEndTurn, INTRO_T as T, INTRO_END } from '../src/player.js';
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
// 着色器预编译期间主循环不渲染：等它结束再截图。自动循环已被 freeCam 冻结，截图前自己渲染一帧。
// fov：临时改一下视野（拍站位图时把俯瞰镜头拉近），拍完恢复
const shot = async (n, fov) => {
  await page.waitForFunction('!window.__game._warming', { timeout: 120000 });
  await page.evaluate((fov) => {
    const g = window.__game;
    if (fov) { g.camera.fov = fov; g.camera.updateProjectionMatrix(); }
    g.render(0);
    if (fov) { g.camera.fov = 41; g.camera.updateProjectionMatrix(); }
    return new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  }, fov);
  await page.screenshot({ path: path.join(root, 'tests/out/' + n + '.png') });
};

// 页面里的工具：开一局带开场镜头的新对局，按 1/60 秒步进，逐帧检查并累计统计
await page.addScriptTag({ content: 'window.__introEndTurn = ' + introEndTurn.toString() + ';' }); // 页面里要用到的纯函数：按源码注入
await page.evaluate((T, E) => {
  const g = window.__game;
  g.paused = true;
  const snap = () => g.chars.map((c) => [c.pos.x, c.pos.y, c.pos.z, c.yaw, c.hp, c.ammo, c.fireCd, c.invuln].map((v) => +v.toFixed(5)).join(',')).join('|');
  const V = g.camera.position.constructor, a = new V(), b = new V(), q = new V();
  /** 一支队伍的站位：每个人在哪、彼此最近隔多远、x / z 的范围 */
  const spread = (team) => {
    const list = g.chars.filter((c) => c.team === team).map((c) => [+c.pos.x.toFixed(1), +c.pos.z.toFixed(1)]);
    if (!list.length) return { list, gap: 0, x0: 0, x1: 0, z0: 0, z1: 0 };
    let gap = 1e9;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) gap = Math.min(gap, Math.hypot(list[i][0] - list[j][0], list[i][1] - list[j][1]));
    return { list, gap: +gap.toFixed(2), x0: Math.min(...list.map((p) => p[0])), x1: Math.max(...list.map((p) => p[0])), z0: Math.min(...list.map((p) => p[1])), z1: Math.max(...list.map((p) => p[1])) };
  };
  window.__t = {
    acc: null,
    /** 开一局带开场镜头的新对局，返回路线信息 */
    begin(cfg) {
      window.__test.start({ teamSize: 5, ...cfg, intro: true });
      g.freeCam = true; // 冻结自动循环：时间只由测试里的 step 推进
      const p = g.player, ch = p.ch, it = p.intro;
      let ended = 0;
      g.onIntroEnd = () => { ended++; };
      this.acc = {
        before: snap(), timeLeft: g.mode.timeLeft, ended: () => ended, sign: Math.sign(ch.pos.x), fx: -Math.sign(ch.pos.x),
        formation: { plants: spread('plants'), zombies: spread('zombies'), player: [+ch.pos.x.toFixed(1), +ch.pos.z.toFixed(1)], yaw: ch.yaw, team: ch.team },
        frames: 0, low: 0, maxY: 0, minClear: 1e9, minChar: 1e9, minCharAt: null, maxStep: 0, maxJerk: 0, diveStep: 0, seam: 0, turnJerk: 0, seamTurn: 0, v08: 0, v16: 0,
        prev: null, prevDir: null, prevStep: 0, prevTurn: 0, prevYaw: null,
        inCanopy: 0, out: 0, back: 0, mono: true, over: null, land: null, lock: 0, lockMove: 0, lockHold: 0, lockMiss: 0, minSpeed: 1e9,
        diveJerk: 0, flyJerk: 0, jerkAt: null, turnAt: null, t1min: 1e9, t1max: 0, endTurn: null, lag: 0, lead: 0, endLog: [], endPeak: 0, endJerkMax: 0, endLagMax: 0, endLeadMax: 0,
        last: null, lastDir: null, endFov: 0, endPlayerIn: false, endDir: 0,
      };
      if (!it) return { ok: false };
      // 最后一段转身：按解析曲线逐帧差分——单帧角速度变化的上限（度），以及剩余转角与剩余路程最多相差多少（落后 / 超前）
      { const D = T.turn2, sC = p.introS(it.sweep - D), h = 1 / 600; let worst = 0, prev = null, pw = null, lag = 0, lead = 0;
        for (let i = 0; i * h <= D + 1e-9; i++) { const u = i * h / D, y = it.turn2 * window.__introEndTurn(u, it.endQ), d = (p.introS(it.sweep - D + i * h) - sC) / (it.L - sC) - y / it.turn2;
          lag = Math.max(lag, d); lead = Math.max(lead, -d);
          if (prev !== null) { const w = (y - prev) / h; if (pw !== null) worst = Math.max(worst, Math.abs(w - pw) / h / 3600 * 180 / Math.PI); pw = w; } prev = y; } // 每帧（1/60 秒）转角的变化：角加速度（w − pw）/ h 乘 1/60² 秒²
        this.acc.endJerkMax = +worst.toFixed(3); this.acc.endLagMax = +lag.toFixed(3); this.acc.endLeadMax = +lead.toFixed(3); }
      // 路线形状：过起点、中点、终点的圆（圆心、半径），所有采样点离它多远；弧高（弦到弧的最大距离）；相邻采样之间朝向的变化范围
      const n = it.n, ax = it.X[0], az = it.Z[0], bx = it.X[n >> 1], bz = it.Z[n >> 1], cx = it.X[n], cz = it.Z[n];
      const det = 2 * (ax * (bz - cz) + bx * (cz - az) + cx * (az - bz));
      let rad = Infinity, dev = 0, sag = 0;
      if (Math.abs(det) > 1e-9) {
        const ux = ((ax * ax + az * az) * (bz - cz) + (bx * bx + bz * bz) * (cz - az) + (cx * cx + cz * cz) * (az - bz)) / det;
        const uz = ((ax * ax + az * az) * (cx - bx) + (bx * bx + bz * bz) * (ax - cx) + (cx * cx + cz * cz) * (bx - ax)) / det;
        rad = Math.hypot(ax - ux, az - uz);
        for (let i = 0; i <= n; i++) dev = Math.max(dev, Math.abs(Math.hypot(it.X[i] - ux, it.Z[i] - uz) - rad));
        sag = rad - Math.hypot((ax + cx) / 2 - ux, (az + cz) / 2 - uz);
      }
      let bmin = Infinity, bmax = -Infinity;
      for (let i = 1; i < n; i++) {
        const d = Math.atan2(it.Z[i + 1] - it.Z[i], it.X[i + 1] - it.X[i]) - Math.atan2(it.Z[i] - it.Z[i - 1], it.X[i] - it.X[i - 1]);
        const dd = Math.atan2(Math.sin(d), Math.cos(d));
        bmin = Math.min(bmin, dd); bmax = Math.max(bmax, dd);
      }
      const route = { R: +rad.toFixed(1), dev: +dev.toFixed(4), sag: +sag.toFixed(2), bend: [+bmin.toFixed(4), +bmax.toFixed(4)] };
      return {
        route, ok: true, sign: this.acc.sign, fx: this.acc.fx, L: it.L, sweep: +it.sweep.toFixed(2), pick: it.pick, tFly: T.show, tEnd: T.show + it.sweep, timeLeft: this.acc.timeLeft, tgt: !!it.tgt,
        turn1: +(it.turn1 * 180 / Math.PI).toFixed(0), turn2: +(it.turn2 * 180 / Math.PI).toFixed(0), endA: +it.endA.toFixed(3), endPeak: +(it.endQ.gmax * Math.abs(it.turn2) * 2 / T.turn2 * 180 / Math.PI).toFixed(1), endCapped: it.endQ.k === E.kMin, foeDx: +((it.lx - it.X[0]) * this.acc.fx).toFixed(1),
        ap: it.pick.ap, dz: +(it.Z[0] - it.Z[it.n]).toFixed(1), dzRaw: it.Z[0] - it.Z[it.n],
        start: [it.X[0], it.H[0], it.Z[0]].map((v) => +v.toFixed(1)), end: [it.X[it.n], it.H[it.n], it.Z[it.n]].map((v) => +v.toFixed(1)),
      };
    },
    /** 步进到开场镜头的第 t 秒（播完为止），逐帧检查并累计统计 */
    to(t) {
      const p = g.player, ch = p.ch, A = this.acc, cam = g.camera, c = cam.position;
      while (p.intro && p.intro.t < t - 1e-6) {
        g.step(1 / 60);
        if (!p.intro) break;
        const it = p.intro, tt = it.t, tf = tt - T.show; // tf：飞回己方开始后的时间
        A.frames++;
        cam.updateMatrixWorld(true);
        const dir = cam.getWorldDirection(a).clone(), hx = dir.x / Math.max(1e-6, Math.hypot(dir.x, dir.z)); // 水平朝向的 x 分量
        // 这一帧相对上一帧：机位移动了多远、视线转了多少（弧度）
        const step = A.prev ? c.distanceTo(A.prev) : 0;
        const stepH = A.prev ? Math.hypot(c.x - A.prev.x, c.z - A.prev.z) : 0; // 水平位移：路线的弧长按水平算，比较速度时不受高度剖面影响
        const turn = A.prevDir ? Math.acos(Math.max(-1, Math.min(1, dir.dot(A.prevDir)))) : 0;
        // 这一帧水平偏航转了多少（度）：俯仰同时在变时三维转角里混着俯仰的分量（同样的偏航角速度，俯仰越陡三维转角越小），判断「转身匀速」要看偏航
        const yawNow = Math.atan2(dir.x, dir.z), dyawS = A.prevYaw === null ? 0 : Math.atan2(Math.sin(yawNow - A.prevYaw), Math.cos(yawNow - A.prevYaw)), dyaw = Math.abs(dyawS) * 180 / Math.PI;
        if (A.prev) {
          const dj = Math.abs(step - A.prevStep), tj = Math.abs(turn - A.prevTurn);
          if (dj > A.maxJerk) { A.maxJerk = dj; A.jerkAt = { t: +tt.toFixed(3), tf: +tf.toFixed(3), cam: [+c.x.toFixed(2), +c.y.toFixed(2), +c.z.toFixed(2)], step: +step.toFixed(4), prevStep: +A.prevStep.toFixed(4) }; }
          if (tj > A.turnJerk) { A.turnJerk = tj; A.turnAt = { t: +tt.toFixed(3), tf: +tf.toFixed(3), cam: [+c.x.toFixed(2), +c.y.toFixed(2), +c.z.toFixed(2)], turn: +(turn * 180 / Math.PI).toFixed(3), prevTurn: +(A.prevTurn * 180 / Math.PI).toFixed(3) }; }
          if (tt < T.show) A.diveJerk = Math.max(A.diveJerk, dj); else A.flyJerk = Math.max(A.flyJerk, dj); // 俯冲 / 飞回各自的峰值加速度
          // 两处衔接（俯瞰 → 俯冲、俯冲 → 飞回）单独看
          if (Math.abs(tt - T.over) < 0.02 || Math.abs(tt - T.show) < 0.02) { A.seam = Math.max(A.seam, dj); A.seamTurn = Math.max(A.seamTurn, tj); }
        }
        // 两次转身的中段（起步、收尾各 0.25 秒之外）角速度的范围：接近匀速的话最小值和最大值应当几乎一样
        if (tf > 0) {
          const deg = dyaw, r = T.ramp + 0.04;
          if (tf >= T.hold + r && tf <= T.hold + T.turn - r) { A.t1min = Math.min(A.t1min, deg); A.t1max = Math.max(A.t1max, deg); }
          // 最后一段：剩余路程 / 剩余转角各占多少（都从这一段开始时算起）——机位到位的那一刻转角也正好转完
          if (tf >= it.sweep - T.turn2) {
            if (A.endTurn === null) A.endTurn = Math.atan2(Math.sin(yawNow - it.yawC), Math.cos(yawNow - it.yawC)); else A.endTurn += dyawS;
            const rd = (it.L - p.introS(tf)) / (it.L - p.introS(it.sweep - T.turn2)), ra = 1 - A.endTurn / it.turn2;
            A.lag = Math.max(A.lag, ra - rd); A.lead = Math.min(A.lead, ra - rd);
            A.endLog.push([+tf.toFixed(4), +rd.toFixed(4), +ra.toFixed(4)]);
            A.endPeak = Math.max(A.endPeak, deg * 60);
          }
        }
        const rec = () => ({ x: +c.x.toFixed(2), y: +c.y.toFixed(2), z: +c.z.toFixed(2), fov: +cam.fov.toFixed(1), hx: +hx.toFixed(3), pitch: +Math.asin(dir.y).toFixed(3) });
        if (!A.over && tt <= T.over + 1e-6) A.over = rec();
        if (!A.land && tt >= T.show - 1e-6) { // 落地的那一帧：视线对准的对手重心在画面正中
          A.land = rec();
          q.set(it.lx, it.ly, it.lz).project(cam);
          A.land.center = [+q.x.toFixed(4), +q.y.toFixed(4)];
          A.land.tgt = null; // 不锁定任何对手：视线对准的只是路的正中那个固定的点
          let n = 0;
          for (const e of g.chars) {
            if (e.team === ch.team) continue;
            const v = e.chest(b).project(cam);
            if (v.z < 1 && Math.abs(v.x) < 0.92 && Math.abs(v.y) < 0.92) n++;
          }
          A.land.foesInView = n;
          A.land.nearestFoe = Math.min(...g.chars.filter((e) => e.team !== ch.team).map((e) => +c.distanceTo(e.pos).toFixed(1)));
        }
        // 全程：镜头正下方 0.6 米必须是空的（没有钻进屋顶、墙或地面）；不出地图；不钻树冠；不穿过角色
        a.set(c.x, c.y - 0.6, c.z);
        if (!g.hasLOS(c, a, ch.team, 0)) A.minClear = 0;
        for (const k of g.world.canopies) {
          const rr = k[2] * 1.15 + 0.5, cy = k[3] + k[2] * 0.7;
          if (Math.hypot(c.x - k[0], c.y - cy, c.z - k[1]) < rr) A.inCanopy++;
        }
        if (Math.abs(c.x) > 50 || Math.abs(c.z) > 36) A.out++;
        for (const e of g.chars) {
          const who = e === ch ? '玩家' : e.team, pos = [e.pos.x, e.pos.y, e.pos.z].map((v) => +v.toFixed(1)), camAt = [c.x, c.y, c.z].map((v) => +v.toFixed(1));
          const d0 = c.distanceTo(e.pos), d1 = c.distanceTo(e.chest(b));
          if (d0 < A.minChar) { A.minChar = d0; A.minCharAt = { t: +tt.toFixed(2), part: '脚', who, pos, cam: camAt }; }
          if (d1 < A.minChar) { A.minChar = d1; A.minCharAt = { t: +tt.toFixed(2), part: '胸', who, pos, cam: camAt }; }
        }
        // 路的正中那个点在画面正中多久；这期间镜头也在动。
        // 从俯冲进行到 65% 起（视线已经对准）到落地后的一小段时间，它必须一直在正中：lockMiss 记的是这段里偏离的帧数
        if (tt >= T.over) {
          b.set(it.lx, it.ly, it.lz).project(cam);
          const tol = 0.1; // 视线对准的是那个固定的点：落地那一刻它在正中，之后照旧不再跟着它
          const on = b.z < 1 && Math.abs(b.x) < tol && Math.abs(b.y) < tol;
          if (on) { A.lock++; A.lockMove = Math.max(A.lockMove, step * 60); }
          if (tt >= T.over + T.dive * 0.65 && tt <= T.show + T.hold + 1e-6) { if (on) A.lockHold++; else A.lockMiss++; }
        }
        if (tt < T.show) A.diveStep = Math.max(A.diveStep, step); // 俯瞰 + 俯冲
        else { // 落地之后：低空
          A.low++;
          A.maxY = Math.max(A.maxY, c.y);
          A.maxStep = Math.max(A.maxStep, step);
          if (tf < it.sweep - T.dec) A.minSpeed = Math.min(A.minSpeed, step * 60); // 落地之后一直在动（没有停留）：减速到停之前的最低速度
          // 结尾快速切入：播完前 0.8 秒 / 1.6 秒时的速度（各取前后几帧里最快的），用来确认减速只占最后这一小段
          if (tf > it.sweep - 1.66 && tf < it.sweep - 1.54) A.v16 = Math.max(A.v16, stepH * 60);
          if (tf > it.sweep - 0.86 && tf < it.sweep - 0.74) A.v08 = Math.max(A.v08, stepH * 60);
          if (tf > 0.02 && (c.x - A.prev.x) * A.sign < -1e-6) A.mono = false; // 一路退向己方
          // 巡航时镜头朝着行进方向（两次转身除外）
          if (A.prev && tf >= T.hold + T.turn && tf <= it.sweep - T.turn2) {
            const tx = c.x - A.prev.x, tz = c.z - A.prev.z;
            if ((dir.x * tx + dir.z * tz) / (Math.hypot(tx, tz) || 1) / Math.max(1e-6, Math.hypot(dir.x, dir.z)) < 0.8) A.back++;
          }
          // 最后一帧
          const v = ch.chest(b).project(cam);
          A.endPlayerIn = v.z < 1 && Math.abs(v.x) < 0.9 && Math.abs(v.y) < 0.9;
          A.endDir = hx * A.fx;
        }
        A.prev = c.clone(); A.prevDir = dir.clone(); A.prevStep = step; A.prevTurn = turn; A.prevYaw = yawNow;
        A.last = c.clone(); A.lastDir = dir.clone(); A.endFov = cam.fov;
      }
      return {
        t: p.intro ? +p.intro.t.toFixed(3) : null, playing: !!p.intro,
        cam: [+c.x.toFixed(2), +c.y.toFixed(2), +c.z.toFixed(2), +cam.fov.toFixed(1)],
        frozen: snap() === A.before, timeLeft: g.mode.timeLeft, ended: A.ended(),
        hudIntro: document.getElementById('hud').classList.contains('intro'), pending: g.introPending,
        acc: {
          frames: A.frames, low: A.low, maxY: +A.maxY.toFixed(2), minClear: A.minClear, minChar: +A.minChar.toFixed(2), minCharAt: A.minCharAt, maxStep: +A.maxStep.toFixed(3), maxJerk: +A.maxJerk.toFixed(4), v08: +A.v08.toFixed(2), v16: +A.v16.toFixed(2),
          diveStep: +A.diveStep.toFixed(3), seam: +A.seam.toFixed(4), turnJerk: +(A.turnJerk * 180 / Math.PI).toFixed(3), seamTurn: +(A.seamTurn * 180 / Math.PI).toFixed(3),
          inCanopy: A.inCanopy, out: A.out, back: A.back, mono: A.mono, lock: A.lock, lockHold: A.lockHold, lockMiss: A.lockMiss, lockMove: +A.lockMove.toFixed(2), minSpeed: +A.minSpeed.toFixed(2),
          diveJerk: +A.diveJerk.toFixed(4), flyJerk: +A.flyJerk.toFixed(4), jerkAt: A.jerkAt, turnAt: A.turnAt,
          turn1: [+A.t1min.toFixed(3), +A.t1max.toFixed(3)], lag: +A.lag.toFixed(3), lead: +A.lead.toFixed(3), endLog: A.endLog, endPeak: +A.endPeak.toFixed(0), endJerkMax: A.endJerkMax, endLagMax: A.endLagMax, endLeadMax: A.endLeadMax,
          over: A.over, land: A.land, endFov: +A.endFov.toFixed(2), endPlayerIn: A.endPlayerIn, endDir: +A.endDir.toFixed(3), formation: A.formation,
        },
      };
    },
    /** 不播开场镜头，直接开一局，返回两队的站位 */
    formation(cfg) {
      window.__test.start(cfg);
      g.freeCam = true;
      const ch = g.player.ch;
      return { plants: spread('plants'), zombies: spread('zombies'), player: [+ch.pos.x.toFixed(1), +ch.pos.z.toFixed(1)], yaw: ch.yaw, team: ch.team };
    },
  };
}, T, INTRO_END);

/** 开局站位：两队都排成 V 形——尖端站在路的正中线上，其余的人在他身后向两侧排开 */
function checkFormation(f, id) {
  const mate = f.team === 'plants' ? f.plants : f.zombies, foe = f.team === 'plants' ? f.zombies : f.plants, foeTeam = f.team === 'plants' ? 'zombies' : 'plants';
  const inArea = (t, team) => (team === 'plants' ? t.x1 <= -7.5 && t.x0 >= -19.5 && t.z0 >= -24.5 && t.z1 <= 24.5 : t.x0 >= 34.5 && t.x1 <= 45.5 && t.z0 >= -29.5 && t.z1 <= 29.5);
  const name = (team) => (team === 'plants' ? '植物方' : '僵尸方');
  const where = (team) => (team === 'plants' ? '本方半场靠中间' : '东侧的沥青街道上');
  const wedge = (t, team) => {
    assert.ok(t.gap >= 3.4, name(team) + '开局排成 V 形、彼此隔开（最近 ' + t.gap + ' 米）: ' + JSON.stringify(t.list));
    assert.ok(inArea(t, team), name(team) + '站在' + where(team) + ': ' + JSON.stringify(t.list));
    assert.equal(t.list.filter((q) => Math.abs(q[1]) < 0.05).length, 1, name(team) + '恰有一人站在路的正中: ' + JSON.stringify(t.list));
  };
  wedge(mate, f.team);
  if (id !== 'garden') wedge(foe, foeTeam);
  assert.ok(Math.abs(f.player[1]) < 0.05, '玩家站在红砖路的正中线上: ' + JSON.stringify(f.player));
}

/** 一局开场镜头的通用断言：全程速度连续、落地时路的正中是画面正中、不停留、播完无缝交给操作视角。foes：落地时画面里至少要有几个对手 */
function check(b, r, foes) {
  assert.ok(b.ok, '开场镜头已排好');
  assert.equal(r.playing, false, '镜头已播完');
  assert.equal(r.pending, false);
  assert.equal(r.hudIntro, false, '界面恢复显示');
  assert.equal(r.ended, 1, 'onIntroEnd 只触发一次');
  assert.equal(r.frozen, true, '开场期间所有人原地待命');
  assert.equal(r.timeLeft, b.timeLeft, '开场期间不计时');
  const A = r.acc;
  assert.ok(Math.abs(A.frames / 60 - introDur(b.L)) < 0.1, '时长 ' + (A.frames / 60).toFixed(2) + ' 秒');
  // ① 俯瞰：正上方、很高
  assert.ok(A.over && A.over.y > 80 && Math.abs(A.over.x) < 1 && Math.abs(A.over.z) < 1, '一开始是俯瞰全图');
  // ② 俯冲：落到对手方那段路的正中前方、路的正中线上（z = 0），正对对手方沿路看；落地时路的正中是画面正中
  // 机位约 4 米高、离路的正中 9 米、俯角约 17°；落点上方有树冠 / 屋顶时会落在障碍上方（最多 6 米）
  assert.ok(A.land && Math.abs(b.foeDx - 9) < 0.05 && A.land.y >= 3.9 && A.land.y < 6, '俯冲到对手方那段路的正中前方 9 米、约 4 米高的机位（离路的正中 ' + b.foeDx + ' 米，机位高 ' + (A.land && A.land.y) + ' 米）');
  assert.ok(A.diveStep < 2.5, '俯冲平滑（单帧最大位移 ' + A.diveStep + ' 米）');
  assert.ok(Math.abs(A.land.center[0]) < 0.01 && Math.abs(A.land.center[1]) < 0.01, '落地时路的正中是画面正中（偏差 ' + A.land.center.join(', ') + '）');
  assert.ok(A.land.hx * b.fx > 0.99, '落地时镜头朝向对手方');
  assert.equal(A.land.tgt, null, '不锁定任何对手');
  assert.ok(Math.abs(A.land.z) < 0.05, '落点在红砖路的正中线上（z = ' + A.land.z + '）');
  assert.ok(A.land.hx * b.fx > 0.9999, '落地时正对对手方沿路看（朝向 ' + A.land.hx + '）');
  assert.ok(A.land.pitch < -0.25 && A.land.pitch > -0.35, '落地时俯角约 17°（' + (A.land.pitch * 180 / Math.PI).toFixed(1) + '°）');
  if (foes) assert.ok(A.land.foesInView >= foes, '落地时画面里至少有 ' + foes + ' 个对手（' + A.land.foesInView + ' 个）');
  // 不用停留：落地后一直在动；路的正中是画面正中的那段时间镜头也在动
  assert.ok(A.minSpeed > 1.5, '落地后没有停留（减速前最低速度 ' + A.minSpeed + ' 米/秒）');
  assert.equal(A.lockMiss, 0, '从俯冲后半段到落地后 ' + T.hold + ' 秒，路的正中一直在画面正中');
  assert.ok(A.lockHold >= 43 && A.lockHold <= 45, '路的正中是画面正中连续 ' + A.lockHold + ' 帧（约 ' + (A.lockHold / 60).toFixed(2) + ' 秒）');
  assert.ok(A.lockMove > 1.5, '路的正中在正中时镜头在移动（' + A.lockMove + ' 米/秒）');
  // ③ 飞回己方
  assert.ok(A.mono, '飞回时一路退向己方');
  // 路线是一条圆弧：所有采样点都在同一个圆上（离拟合圆不到 1 厘米），弧高至少 1 米，朝向单调变化（没有直线段，也没有回摆）
  assert.ok(b.route.dev < 0.01, '路线是一条圆弧（各采样点离拟合圆最多 ' + b.route.dev + ' 米）');
  assert.ok(b.route.sag > 1, '弧线明显（弧高 ' + b.route.sag + ' 米，半径 ' + b.route.R + ' 米）');
  assert.ok(b.route.bend[0] * b.route.bend[1] > 0 && b.route.bend[1] - b.route.bend[0] < 0.002, '路线朝向单调变化（每 ' + (b.L / b.n).toFixed(2) + ' 米转 ' + b.route.bend.join(' ~ ') + ' 弧度）');
  assert.ok(Math.abs(b.dzRaw) < 3 || Math.sign(b.dzRaw) === b.ap, '从起点所在的那一侧进场（起点偏 ' + b.dz + ' 米，进场侧 ' + b.ap + '）'); // 用未取整的值：规则本身就是按 3 米划的
  assert.equal(A.back, 0, '巡航时镜头朝着行进方向（两次转身除外）');
  assert.ok(A.maxY < 12, '飞回时低空（最高 ' + A.maxY + ' 米）');
  assert.ok(A.minClear > 0, '镜头没有钻进屋顶 / 墙 / 地面');
  assert.equal(A.inCanopy, 0, '镜头没有钻进树冠');
  assert.equal(A.out, 0, '镜头始终在地图内');
  assert.ok(A.minChar > 1.8, '镜头没有贴着任何角色（最近 ' + A.minChar + ' 米，' + JSON.stringify(A.minCharAt) + '）');
  assert.ok(A.maxStep < 0.35, '低空没有跳变（单帧最大位移 ' + A.maxStep + ' 米）');
  // 结尾快速切入：减速只占最后 0.8 秒——播完前 0.8 秒时镜头还在巡航速度（减速要是从更早开始，这里就已经慢下来了）
  assert.ok(A.v08 > 0.85 * A.v16, '播完前 0.8 秒时镜头仍在巡航速度（水平速度 ' + A.v08 + ' 米/秒，1.6 秒前 ' + A.v16 + ' 米/秒）');
  // 巡航速度：路线够长时是 16 米/秒；短路线受飞回时长下限（2.6 秒）限制，按 (L − 1) / 1.7 算
  const cruise = Math.min(16, (b.L - 1) / (b.sweep - T.hold - (T.acc + T.dec) / 2));
  assert.ok(Math.abs(A.v08 - cruise) < 0.5, '播完前 0.8 秒时是巡航速度（' + A.v08 + ' 米/秒，按路线长 ' + b.L.toFixed(1) + ' 米应为 ' + cruise.toFixed(1) + ' 米/秒）');
  // 全程（含俯冲与两处衔接）：机位速度连续、视线转动连续
  // 俯冲 1.5 秒要落下 90 多米：五次缓动的峰值加速度约 5.8 × 落差 / 时长²（换算成每帧速度变化约 0.06 米），超过这个上限说明速度有突变
  const drop = Math.hypot(A.over.x - A.land.x, A.over.y - A.land.y, A.over.z - A.land.z), diveMax = 6 * drop / (T.dive * T.dive) / 3600;
  assert.ok(A.diveJerk < diveMax, '俯冲的加速度不超过五次缓动的理论上限（单帧最大速度变化 ' + A.diveJerk + ' 米，上限 ' + diveMax.toFixed(4) + '）');
  assert.ok(A.flyJerk < 0.02, '飞回时速度连续（单帧最大速度变化 ' + A.flyJerk + ' 米）');
  assert.ok(A.seam < 0.01, '两处衔接没有顿挫（' + A.seam + ' 米）');
  // 转身的角加速度上限：匀速段角速度 ≈ 转角 /（时长 − 过渡），起步 / 收尾的过渡按 smoothstep 变化，峰值角加速度 = 1.5 × 匀速角速度 / 过渡时长
  // 第二次转身的转速先拉到峰值再回落：上限按它的解析曲线逐帧差分算出（同样按实际转角算，不再用固定值）
  const turnPeak = (deg, D) => 1.5 * (Math.abs(deg) * Math.PI / 180) / ((D - T.ramp) * T.ramp) / 3600 * 180 / Math.PI; // 转身方向可正可负，角度取绝对值
  const turnMax = Math.max(turnPeak(b.turn1, T.turn), A.endJerkMax) * 1.15 + 0.03;
  assert.ok(A.turnJerk < turnMax, '视线转动连续（单帧最大角速度变化 ' + A.turnJerk + '°，上限 ' + turnMax.toFixed(3) + '°）');
  assert.ok(A.seamTurn < 0.3, '两处衔接视线没有顿挫（' + A.seamTurn + '°）');
  // 第一次转身的中段（起步、收尾各 0.25 秒之外）偏航是匀速的：角速度的波动不超过 0.06°/帧
  assert.ok(A.turn1[1] - A.turn1[0] < 0.06, '第一次转身中段匀速（' + A.turn1.join('–') + ' °/帧）');
  // 最后一段：边移动边转——剩余转角跟着剩余路程走（转角不会比路程落后太多，也不会先转完），机位到位的那一刻正好转完
  assert.ok(A.lag <= A.endLagMax + 0.02 && A.lead >= -A.endLeadMax - 0.02 && A.lag < 0.3 && A.lead > -0.3, '最后一段剩余转角跟着剩余路程走（最多落后 ' + (A.lag * 100).toFixed(0) + '%，最多超前 ' + (-A.lead * 100).toFixed(0) + '%）');
  assert.ok(b.endCapped || Math.abs(b.endPeak - INTRO_END.peak) < 0.5, '最后一段转身的峰值是 ' + INTRO_END.peak + '°/秒（转身 ' + b.turn2 + '°）');
  assert.ok(Math.abs(A.endPeak - b.endPeak) < 2, '最后一段转身最快 ' + A.endPeak + ' °/秒（按转速安排应为 ' + b.endPeak + ' °/秒）');
  const nearLog = (log, t) => log.reduce((a, c) => (Math.abs(c[0] - t) < Math.abs(a[0] - t) ? c : a));
  const e4 = nearLog(A.endLog, b.sweep - 0.4), e2 = nearLog(A.endLog, b.sweep - 0.2);
  assert.ok(e4[1] > 0.12 && e4[1] < 0.3 && e4[2] > 0.07 && e4[2] < 0.35, '播完前 0.4 秒：机位离终点还剩 ' + (e4[1] * 100).toFixed(0) + '%，转角还剩 ' + (e4[2] * 100).toFixed(0) + '%（边移动边转）');
  assert.ok(e2[1] > 0.015 && e2[1] < 0.06 && e2[2] > 0.008 && e2[2] < 0.06, '播完前 0.2 秒：机位离终点还剩 ' + (e2[1] * 100).toFixed(0) + '%，转角还剩 ' + (e2[2] * 100).toFixed(0) + '%（一起收住）');
  // 终点：直接停在操作视角上
  assert.ok(A.endDir > 0.99, '停下时已转回朝向对手方');
  assert.equal(A.endPlayerIn, true, '结束时玩家在画面里');
  assert.ok(Math.abs(A.endFov - 64) < 0.1, '结束时是操作视角的视野');
}

// ---------- 1. 植物阵营：完整走一遍并分段截图 ----------
const b1 = await page.evaluate(() => window.__t.begin({ mode: 'tdm', classId: 'puff' }));
assert.ok(b1.ok, '开场镜头已排好');
b1.timeLeft = await page.evaluate(() => window.__t.acc.timeLeft);
console.log('植物方路线:', JSON.stringify({ ...b1, L: +b1.L.toFixed(1) }));
let r;
const shots = [
  [0.05, 'in_0_over'], [T.over + T.dive * 0.35, 'in_0_dive'], [T.over + T.dive * 0.8, 'in_0_lock'], [b1.tFly - 0.03, 'in_1_foes'],
  [b1.tFly + T.hold + 0.25, 'in_2_pull'], [b1.tFly + T.hold + T.turn * 0.55, 'in_2_turn'], [b1.tFly + T.hold + T.turn + 0.03, 'in_3_sweep'],
  [(b1.tFly + T.hold + T.turn + b1.tEnd - T.turn2) / 2, 'in_4_sweep'], [b1.tEnd - T.turn2 - 0.03, 'in_5_sweep'], [b1.tEnd - T.turn2 * 0.5, 'in_5_turn'], [b1.tEnd - 0.03, 'in_6_end'],
];
let introScale = [1, 1]; // 开场期间所有模型的高度比例（没有出场动画：始终是 1）
for (const [t, name] of shots) {
  r = await page.evaluate((t) => window.__t.to(t), t);
  assert.ok(r.playing, '镜头还在播放: ' + name);
  assert.ok(r.frozen, '开场期间所有人原地待命: ' + name);
  assert.equal(r.timeLeft, b1.timeLeft, '开场期间不计时: ' + name);
  assert.equal(r.hudIntro, true, '开场期间界面隐藏: ' + name);
  console.log(name.padEnd(12), JSON.stringify(r.cam));
  const sc = await page.evaluate(() => window.__game.chars.map((c) => c.rig.pivot.scale.y));
  introScale = [Math.min(introScale[0], ...sc), Math.max(introScale[1], ...sc)];
  await shot(name, name === 'in_0_over' ? 24 : 0); // 俯瞰那张把视野收窄一半，拍清两队的站位
}
assert.ok(introScale[0] > 0.999 && introScale[1] < 1.001, '开场期间所有模型都是满高度的，没有出场动画（' + introScale.join(' – ') + '）');
r = await page.evaluate(() => window.__t.to(1e9));
console.log('植物方统计:', JSON.stringify(r.acc));
check(b1, r, 3);
checkFormation(r.acc.formation, 'tdm');
// 镜头播完的下一帧：机位、视线、视野都与操作视角一致（没有跳变），然后所有人都能行动
const act = await page.evaluate(() => {
  const g = window.__game, ch = g.player.ch, cam = g.camera;
  const last = window.__t.acc.last, lastDir = window.__t.acc.lastDir, lastFov = window.__t.acc.endFov;
  g.step(1 / 60);
  cam.updateMatrixWorld(true);
  const d = cam.getWorldDirection(lastDir.clone());
  const jump = Math.hypot(cam.position.x - last.x, cam.position.y - last.y, cam.position.z - last.z);
  const turn = Math.acos(Math.max(-1, Math.min(1, d.dot(lastDir)))) * 180 / Math.PI;
  const fov = Math.abs(cam.fov - lastFov);
  // 出场动画：开场期间角色不更新，播完后的这一帧是第一次更新——模型必须已经是满高度的
  const sy1 = ch.rig.pivot.scale.y;
  const all = g.chars.map((c) => ({ y: c.rig.pivot.scale.y, sp: +Math.hypot(c.vel.x, c.vel.z).toFixed(2), cls: c.classId, grounded: c.grounded }));
  const lo = all.reduce((a, b) => (b.y < a.y ? b : a)), hi = all.reduce((a, b) => (b.y > a.y ? b : a));
  let minSy = sy1;
  const t0 = g.mode.timeLeft, p0 = ch.pos.clone();
  const bots = g.chars.filter((c) => c.brain).map((c) => c.pos.clone());
  ch.invuln = 1e9; // 测试期间不让电脑把玩家打死
  g.input.keys.add('KeyW');
  for (let i = 0; i < 60; i++) { g.step(1 / 60); minSy = Math.min(minSy, ch.rig.pivot.scale.y); }
  g.input.keys.delete('KeyW');
  const moved = ch.pos.distanceTo(p0);
  const botMoved = Math.max(...g.chars.filter((c) => c.brain).map((c, i) => c.pos.distanceTo(bots[i])));
  const ammo0 = ch.ammo;
  g.input.btn[0] = true;
  for (let i = 0; i < 30; i++) g.step(1 / 60);
  g.input.btn[0] = false;
  return { jump, turn, fov, moved, botMoved, dt: t0 - g.mode.timeLeft, ammo: ammo0 - ch.ammo, sy1, allMin: lo.y, allMax: hi.y, lo, hi, minSy };
});
console.log('开始行动:', JSON.stringify(act));
assert.ok(Number.isFinite(act.jump) && act.jump < 0.02, '交接给操作视角时机位没有跳变（' + act.jump + ' 米）');
assert.ok(act.turn < 0.3, '交接给操作视角时视线没有跳变（' + act.turn + '°）');
assert.ok(act.fov < 0.1, '交接给操作视角时视野没有跳变（' + act.fov + '°）');
assert.ok(act.moved > 2, '玩家可以移动');
assert.ok(act.botMoved > 1, '电脑开始行动');
assert.ok(act.dt > 1.4, '对局开始计时');
assert.ok(act.ammo > 0, '玩家可以开火');
assert.ok(Math.abs(act.sy1 - 1) < 1e-6, '开场结束后的第一帧，玩家模型就是满高度的（' + act.sy1 + '）');
// 模型高度只受蹦跳的压扁 / 拉长影响：落地最多压扁 4%，腾空最多拉长 6% 再叠 4%，所以完整高度的范围是 0.96 ~ 1.10
assert.ok(act.allMin > 0.959 && act.allMax < 1.103, '开场结束后的第一帧，所有人模型都是完整高度（' + act.allMin + ' – ' + act.allMax + '），最低的那个：' + JSON.stringify(act.lo));
assert.ok(act.minSy > 0.95, '开场结束后 1 秒内玩家模型没有再长一次（最低 ' + act.minSy + '）');

// ---------- 2. 僵尸阵营：镜头从植物一侧起步，飞回东侧 ----------
const b2 = await page.evaluate(() => window.__t.begin({ mode: 'tdm', classId: 'wrestler' }));
b2.timeLeft = await page.evaluate(() => window.__t.acc.timeLeft);
console.log('僵尸方路线:', JSON.stringify({ ...b2, L: +b2.L.toFixed(1) }));
r = await page.evaluate(() => window.__t.to(0.05));
await shot('in_z0_over', 24);
r = await page.evaluate((t) => window.__t.to(t), b2.tFly - 0.03);
await shot('in_z1_foes');
r = await page.evaluate((t) => window.__t.to(t), b2.tEnd - T.turn2 * 0.5);
await shot('in_z2_turn');
r = await page.evaluate((t) => window.__t.to(t), b2.tEnd - 0.03);
await shot('in_z3_end');
r = await page.evaluate(() => window.__t.to(1e9));
console.log('僵尸方统计:', JSON.stringify(r.acc));
check(b2, r, 3);
checkFormation(r.acc.formation, 'tdm');
assert.ok(b2.end[0] > 34 && b2.start[0] - b2.foeDx < -7, '僵尸方：对着西侧植物那段路的正中，路线终点在东侧的街道上');

// ---------- 3. 花园保卫：开局没有对手，镜头看对手方的出生区 ----------
const b3 = await page.evaluate(() => window.__t.begin({ mode: 'garden', classId: 'spike' }));
b3.timeLeft = await page.evaluate(() => window.__t.acc.timeLeft);
console.log('花园保卫路线:', JSON.stringify({ ...b3, L: +b3.L.toFixed(1) }));
r = await page.evaluate(() => window.__t.to(1e9));
console.log('花园保卫统计:', JSON.stringify(r.acc));
check(b3, r, 0);
checkFormation(r.acc.formation, 'garden');
assert.equal(r.acc.land.foesInView, 0);

// ---------- 4. 据点争夺 ----------
const b4 = await page.evaluate(() => window.__t.begin({ mode: 'conquest', classId: 'shell' }));
b4.timeLeft = await page.evaluate(() => window.__t.acc.timeLeft);
console.log('据点争夺路线:', JSON.stringify({ ...b4, L: +b4.L.toFixed(1) }));
r = await page.evaluate(() => window.__t.to(1e9));
console.log('据点争夺统计:', JSON.stringify(r.acc));
check(b4, r, 1);
checkFormation(r.acc.formation, 'conquest');

// ---------- 5. 多开几局（三种模式 × 三种人数 × 八个职业，9 种组合都覆盖）：每局都把开场镜头逐帧检查一遍，两队都在本方半场靠中间分散展开 ----------
const classes = ['puff', 'spike', 'lumen', 'shell', 'office', 'chef', 'fire', 'wrestler'], forms = [], nearAll = [], locks = {}, axes = [], t1 = [], t2 = [], ang1 = [], views = [], roadZ = [];
for (let i = 0; i < 24; i++) {
  const size = [3, 5, 7][i % 3], mode = ['tdm', 'conquest', 'garden'][Math.floor(i / 3) % 3];
  const classId = mode === 'garden' ? classes[i % 4] : classes[i % 8]; // 花园保卫只能选植物（菜单里僵尸职业是灰的）
  const id = mode + ' ' + size + 'v' + size + ' ' + classId + ' #' + i;
  const { b, r } = await page.evaluate((cfg) => { const b = window.__t.begin(cfg); return { b, r: b.ok ? window.__t.to(1e9) : null }; }, { mode, classId, teamSize: size });
  try {
    check(b, r, mode === 'tdm' ? 3 : mode === 'garden' ? 0 : 1);
    if (mode === 'garden') assert.equal(r.acc.land.foesInView, 0, '花园保卫：开局画面里没有对手');
    const f = { mode, size, ...r.acc.formation };
    checkFormation(f, mode);
    // 玩家站在本方开局区域靠中间：植物是本方半场靠中间的空地，僵尸是东侧的沥青街道
    const inMid = f.team === 'plants' ? f.player[0] <= -7.5 && f.player[0] >= -19.5 && Math.abs(f.player[1]) <= 15.5 : f.player[0] >= 34.5 && f.player[0] <= 45.5 && Math.abs(f.player[1]) <= 29.5;
    assert.ok(inMid, '玩家站在本方开局区域靠前（V 形尖端）: ' + JSON.stringify(f.player));
    assert.ok(Math.abs(Math.abs(f.yaw) - Math.PI / 2) < 1e-6, '玩家面朝对手方（朝向 ' + f.yaw + '）');
    // 据点争夺：开局谁也不在本方据点里（它开局是中立的，要靠走进去占）
    if (mode === 'conquest') {
      for (const [x, z] of [...f.plants.list, ...f.zombies.list]) assert.ok(Math.hypot(Math.abs(x) - 16, z) >= 6.8, '据点争夺：开局不站在据点里: ' + x + ',' + z);
    }
    forms.push(f);
  } catch (e) { e.message = '[' + id + '] ' + e.message; if (e.stack) e.stack = '[' + id + '] ' + e.stack; throw e; } // 未捕获异常打印的是堆栈首行，所以两处都要加
  nearAll.push(r.acc.minChar);
  locks[b.foeDx] = (locks[b.foeDx] || 0) + 1;
  if (mode !== 'garden') { axes.push(Math.abs(b.start[0])); t1.push(r.acc.turn1); t2.push(r.acc.endPeak); ang1.push(Math.abs(b.turn1)); }
  if (mode === 'tdm') { views.push(r.acc.land.foesInView); roadZ.push(Math.abs(b.start[2])); }
}
const worst = (size) => Math.min(...forms.filter((f) => f.size === size).flatMap((f) => [f.plants.gap, f.mode === 'garden' ? 99 : f.zombies.gap]));
console.log('开局站位: 24 局，最近间距 3v3 ' + worst(3).toFixed(2) + ' 米 / 5v5 ' + worst(5).toFixed(2) + ' 米 / 7v7 ' + worst(7).toFixed(2) + ' 米');
console.log('落点离路的正中: ' + Object.keys(locks).map((d) => d + ' 米 × ' + locks[d] + ' 局').join('，') + '；离角色最近 ' + Math.min(...nearAll).toFixed(2) + ' 米');
const med = (a) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)];
console.log('落点离地图中线: 最小 ' + Math.min(...axes).toFixed(1) + ' / 中位 ' + med(axes).toFixed(1) + ' / 最大 ' + Math.max(...axes).toFixed(1) + ' 米；团队死斗落点离路正中线最大 ' + Math.max(...roadZ).toFixed(2) + ' 米');
console.log('团队死斗落地时画面里的对手数: 最少 ' + Math.min(...views) + ' / 中位 ' + med(views) + ' / 最多 ' + Math.max(...views) + ' 个');
console.log('第一次转身中段角速度（°/帧）: ' + med(t1.map((v) => v[0])).toFixed(2) + '–' + med(t1.map((v) => v[1])).toFixed(2) + '；最后一段转身最快 ' + Math.min(...t2) + '–' + Math.max(...t2) + ' °/秒');
console.log('第一次转身角度: 最小 ' + Math.min(...ang1) + ' / 中位 ' + med(ang1) + ' / 最大 ' + Math.max(...ang1) + ' 度');

// ---------- 6. 开场期间不能换职业；自动化测试默认不播开场镜头 ----------
const blk = await page.evaluate(() => {
  const g = window.__game;
  window.__t.begin({ mode: 'tdm', classId: 'puff' });
  const cls = g.player.ch.classId;
  g.input.onKey('KeyH'); g.step(1 / 60);
  const opened = g.hud.pickOpen;
  g.input.onKey('Digit2'); g.step(1 / 60);
  const swapped = g.player.ch.classId !== cls;
  window.__test.start({ mode: 'tdm', classId: 'puff' });
  g.freeCam = true;
  g.step(1 / 60);
  return { opened, swapped, intro: !!g.player.intro, pending: g.introPending, hud: document.getElementById('hud').classList.contains('intro') };
});
assert.deepEqual(blk, { opened: false, swapped: false, intro: false, pending: false, hud: false });

// ---------- 7. 真实主循环：开场镜头自己播完；中途暂停会停住，继续后接着播 ----------
const rt = await page.evaluate(async () => {
  const g = window.__game;
  window.__test.start({ mode: 'tdm', classId: 'puff', intro: true });
  g.freeCam = false; g.paused = false;
  g.player.ch.invuln = 1e9;
  const t0 = performance.now(), L = g.player.intro.L;
  const waitFor = (cond, ms) => new Promise((res, rej) => { const tick = () => { if (cond()) res(); else if (performance.now() - t0 > ms) rej(new Error('超时')); else requestAnimationFrame(tick); }; tick(); });
  await waitFor(() => g.player.intro && g.player.intro.t > 1, 30000);
  g.input.onKey('Escape');
  const p0 = g.player.intro.t;
  await new Promise((r) => setTimeout(r, 700));
  const held = g.paused && g.player.intro.t === p0;
  g.input.onKey('Escape');
  await waitFor(() => !g.player.intro, 60000);
  const sec = (performance.now() - t0) / 1000;
  g.paused = true; g.freeCam = true;
  return { sec: +sec.toFixed(2), L, held, hud: document.getElementById('hud').classList.contains('intro'), pending: g.introPending };
});
console.log('真实主循环:', JSON.stringify(rt));
assert.ok(rt.held, '暂停时开场镜头停住');
assert.ok(rt.sec > introDur(rt.L) + 0.5 && rt.sec < introDur(rt.L) + 4, '真实主循环下按时长播完（' + rt.sec + ' 秒，含暂停的 0.7 秒）');
assert.deepEqual([rt.hud, rt.pending], [false, false]);

await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 20).join('\n')); }
console.log('intro: 全部通过');
