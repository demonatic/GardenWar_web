// 大招 / 技能的表现层检查：node tests/abilityfx.mjs   （GPU=1 时用真实显卡，机器负载高时导航更快）
// 逐职业确认：每个技能施放时都有起手动作；八个大招各有自己的音效、起手动作和施放特效（含软边气浪）；
// 持续型大招在状态栏里有条目，结束时都有收尾提示音；以及首领的投桶与召唤援军。
// 船长的大招是俯瞰标点后炮击：按 Q 只是进入瞄准，标点后才算放出（见循环里的 barrage 分支）。
import assert from 'node:assert/strict';
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
  args: process.env.GPU ? ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=1280,720'] : ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 60000 });

// ult = 大招专属音效；status = 持续期间状态栏里应当出现的条目；dur = 持续多少秒（结束后应当响一声收尾提示音）
const EXPECT = {
  puff: { ult: 'ult_storm', status: '风暴', dur: 6 },
  spike: { ult: 'ult_rain', status: '针雨', dur: 3.4 },
  lumen: { ult: 'ult_sun', status: '减伤', dur: 5.5 },
  shell: { ult: 'ult_citron', status: null, dur: 0 },
  office: { ult: 'ult_overtime', status: '强化', dur: 6 },
  chef: { ult: 'ult_broadside', status: null, dur: 0 },
  fire: { ult: 'ult_blast', status: null, dur: 2 },
  wrestler: { ult: 'ult_touchdown', status: '强化', dur: 8 },
};

const out = await page.evaluate((EXPECT) => {
  const g = window.__game, res = [];
  g.paused = true;
  for (const id of Object.keys(EXPECT)) {
    const row = { id, err: '' };
    try {
      window.__test.start({ mode: 'tdm', teamSize: 3, classId: id });
      const p = g.player, ch = p.ch;
      for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑
      g.fastForward(1.7);
      // 正前方 7 米放一个对手：定向爆破这类「在敌人脚下引爆」的技能才有目标
      const e = g.chars.find((c) => c.team !== ch.team);
      e.pos.set(ch.pos.x + Math.sin(ch.yaw) * 7, ch.pos.y, ch.pos.z + Math.cos(ch.yaw) * 7); e.vel.set(0, 0, 0); e.invuln = 0;
      const rec = [], orig = g.audio.play.bind(g.audio);
      g.audio.play = (n, ...rest) => { rec.push(n); return orig(n, ...rest); };
      const status = () => document.getElementById('status').textContent;
      const live = () => g.fx.add.n + g.fx.norm.n;
      const shock = () => g.fx.shocks.filter((s) => s.on).length;
      const cast = (key) => {
        rec.length = 0;
        const f0 = live();
        g.input.hits.add(key); g.step(1 / 30);
        // 起手动作：按下后的头几帧里，模型上有没有动作在播放
        const motion = !!(ch.rig.actKind || ch.rig.swingT >= 0 || ch.rig.armLShield || ch.rig.bendT >= 0 || ch.mount || ch.barrel || ch.burrow);
        const act = ch.rig.actKind;
        for (let i = 0; i < 6; i++) g.step(1 / 30);
        return { motion, act, sounds: [...new Set(rec)], fx: live() - f0 };
      };
      row.ab = ['ShiftLeft', 'KeyE'].map((k, i) => ({ id: ch.cls.abilities[i].id, ...cast(k) }));
      ch.ult = 100;
      if (ch.cls.ult.id === 'barrage') {
        // 船长的大招是「俯瞰标点 → 2 秒后开火 → 炮弹 1 秒落地」：按 Q 只进入俯瞰（不扣充能、不播动作），这里替玩家标点，再等炮弹落地
        const tm = g.testMode; g.testMode = true; // 没锁定鼠标时点击不算数，测试里当鼠标已锁定
        const f0 = live();
        g.input.hits.add('KeyQ'); g.step(1 / 30); g.step(1 / 30);
        const ov = !!p.ov, ultIn = ch.ult;
        g.input.btn[0] = true; g.step(1 / 30); g.input.btn[0] = false;
        const b = g.barrage.list[0];
        const mark = { ult: ch.ult, calls: g.barrage.list.length, motion: ch.rig.cast > 0, ring: !!(b && b.marker.visible && b.wall.visible), x: b && +b.x.toFixed(1), z: b && +b.z.toFixed(1) };
        let peak = 0, maxShock = 0;
        // 炸倒了敌人会在俯瞰里多停留 0.5 秒：跑满 100 帧后如果还在俯瞰，就继续等它退出
        for (let i = 0; i < 130 && (i < 100 || p.ov); i++) { g.step(1 / 30); peak = Math.max(peak, live()); maxShock = Math.max(maxShock, shock()); }
        g.testMode = tm;
        row.ult = { id: ch.cls.ult.id, motion: mark.motion, act: mark.motion ? 'cast' : '', sounds: [...new Set(rec)], fx: peak - f0, ov, ultIn, mark, ovAfter: !!p.ov };
        row.peak = peak; row.maxShock = maxShock; row.statusDuring = status();
      } else {
        row.ult = { id: ch.cls.ult.id, ...cast('KeyQ') };
        row.statusDuring = status();
        // 施放后 1.5 秒内：至少出现过一圈软边气浪；持续期间身上有粒子
        let peak = 0, maxShock = 0;
        for (let i = 0; i < 45; i++) { g.step(1 / 30); peak = Math.max(peak, live()); maxShock = Math.max(maxShock, shock()); }
        row.peak = peak; row.maxShock = maxShock;
      }
      rec.length = 0;
      const ex = EXPECT[id];
      if (ex.dur) {
        for (let i = 0; i < Math.ceil((ex.dur + 0.4) * 30) - 45; i++) g.step(1 / 30);
        row.endSounds = [...new Set(rec)]; row.statusAfter = status();
      }
      row.alive = ch.alive;
      g.audio.play = orig;
    } catch (err) { row.err = String(err && err.stack || err); }
    res.push(row);
  }
  return { res, models: { citron: !!g.projectiles.pools.citron.def.make, barrel: !!g.projectiles.pools.barrel.def.make } };
}, EXPECT);
// 首领的两个技能：投桶（挥臂、跺脚气浪、扬尘、三个木桶）与召唤援军（高举双臂、气浪、落点紫色光柱、3 个援军）
const boss = await page.evaluate(() => {
  const g = window.__game, out = {};
  g.paused = true;
  window.__test.start({ mode: 'tdm', teamSize: 3, classId: 'puff' });
  const ch = g.player.ch;
  for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑
  g.fastForward(1.7);
  const e = g.chars.find((c) => c.team !== ch.team);
  const aim = () => { ch.pos.set(-5, 0, -11); ch.vel.set(0, 0, 0); ch.invuln = 30; e.pos.set(9, 0, -11); e.vel.set(0, 0, 0); e.invuln = 0; e.hp = e.maxHp; };
  for (let i = 0; i < 4; i++) { aim(); g.step(1 / 60); }
  const b = g.mode.spawnZombie('boss', 5, -11);
  if (!b) return { spawned: false };
  b.pos.set(5, 0, -11); b.yaw = -Math.PI / 2;
  const rec = [], orig = g.audio.play.bind(g.audio);
  g.audio.play = (n, ...rest) => { rec.push(n); return orig(n, ...rest); };
  const dusts = [], dust0 = g.fx.dust.bind(g.fx);
  g.fx.dust = (pos, n, ...rest) => { dusts.push(n); return dust0(pos, n, ...rest); };
  let barrels = 0;
  const sp0 = g.projectiles.spawn.bind(g.projectiles);
  g.projectiles.spawn = (o, ...rest) => { if (o && o.kind === 'barrel') barrels++; return sp0(o, ...rest); };
  const live = () => g.fx.add.n + g.fx.norm.n;
  const shock = () => g.fx.shocks.filter((s) => s.on).length;
  const s0 = shock();
  let fired = -1;
  for (let i = 0; i < 90; i++) {
    b.brain.target = ch; b.brain.seen = true; b.brain.barrelT = 0; // 让它下一帧就投
    aim(); g.step(1 / 60);
    if (rec.includes('throw')) { fired = i; break; }
  }
  out.spawned = true; out.fired = fired; out.sounds = [...new Set(rec)];
  out.swing = b.rig.swingT; out.shock = shock() - s0; out.dusts = dusts;
  // 木桶每隔 0.28 秒投一个，前一个落地时后一个才刚出手：按「一共投出几个」来数
  for (let i = 0; i < 78; i++) { aim(); g.step(1 / 60); }
  out.barrels = barrels;
  const offices = () => g.chars.filter((c) => c.cls.id === 'office' && c.team === 'zombies').length;
  const o0 = offices(), s1 = shock(), f1 = live();
  rec.length = 0;
  b.hp = Math.floor(b.maxHp * 0.6); // 血量降到 2/3 以下：召唤援军
  let fired2 = -1;
  for (let i = 0; i < 60; i++) { aim(); g.step(1 / 60); if (rec.includes('boss')) { fired2 = i; break; } }
  out.summonFired = fired2; out.summonSounds = [...new Set(rec)];
  out.actKind = b.rig.actKind; out.offices = offices() - o0; out.summonShock = shock() - s1; out.summonFx = live() - f1;
  for (let i = 0; i < 12; i++) { aim(); g.step(1 / 60); }
  out.actKind2 = b.rig.actKind;
  g.audio.play = orig; g.fx.dust = dust0; g.projectiles.spawn = sp0;
  return out;
});
// 豌豆风暴的雷电：不开大时普攻只有豌豆伤害；开大后普攻命中追加电击、豌豆带电光、身上有电弧环绕并自动电击贴身的敌人；
// 风暴本身不再造成范围伤害但仍然治疗队友；Q 的落地溅射与 E 的樱桃爆炸带电；风暴结束后一切恢复原样
const storm = await page.evaluate(() => {
  const g = window.__game, out = { err: '' };
  try {
    g.paused = true; g.testMode = true;
    window.__test.start({ mode: 'tdm', teamSize: 3, classId: 'puff' });
    const p = g.player, ch = p.ch;
    for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑
    g.fastForward(1.7);
    const e = g.chars.find((c) => c.team !== ch.team && !c.armShield && !c.burrow && !c.isBoss);
    e.maxHp = 1e5; e.hp = 1e5; // 血量拉满：樱桃炸弹正中 150 点，不让对手被炸死（阵亡后就不再受电击了）
    const ally = g.chars.find((c) => c.team === ch.team && c !== ch && c.alive);
    const v = new (ch.pos.constructor)();
    const log = [], sounds = [];
    let bolts = 0;
    const od = g.onDamage.bind(g), op = g.audio.play.bind(g.audio), ob = g.fx.bolt.bind(g.fx);
    g.onDamage = (victim, attacker, amount, info) => { if (attacker === ch) log.push([info.kind, amount]); return od(victim, attacker, amount, info); };
    g.audio.play = (n, ...rest) => { sounds.push(n); return op(n, ...rest); };
    g.fx.bolt = (...a) => { bolts++; return ob(...a); };
    const dirYaw = Math.PI / 2; // 朝 +X：这一片是平地
    let X0 = -5; // 玩家的 x（Q 要朝地面瞄准时换个位置，改这里）
    ch.pos.set(X0, 0, -11); ch.vel.set(0, 0, 0); ch.invuln = 30;
    const put = (who, dist) => { who.pos.set(X0 + dist, 0, -11); who.vel.set(0, 0, 0); who.invuln = 0; who.yaw = dirYaw; };
    const place = (dist, who = e) => { put(who, dist); who.hp = who.maxHp; };
    // 像玩家一样把准星（相机射线）对准目标胸口 / 地面上的某一点
    const aimAt = () => { const o = g.camera.position; e.chest(v); const dx = v.x - o.x, dy = v.y - o.y, dz = v.z - o.z; p.yaw = Math.atan2(dx, dz); p.pitch = Math.atan2(dy, Math.hypot(dx, dz)); };
    const aimGround = (dist) => { const o = g.camera.position, dx = X0 + dist - o.x, dy = 0.05 - o.y, dz = -11 - o.z; p.yaw = Math.atan2(dx, dz); p.pitch = Math.atan2(dy, Math.hypot(dx, dz)); };
    const count = (k) => log.filter((x) => x[0] === k).length;
    const vals = (k) => log.filter((x) => x[0] === k).map((x) => x[1]);
    const reset = () => { log.length = 0; sounds.length = 0; bolts = 0; };
    const fire = (frames, aim = aimAt, dist = 7) => { g.input.btn[0] = true; for (let i = 0; i < frames; i++) { place(dist); g.step(1 / 30); aim(); } g.input.btn[0] = false; };
    const castUlt = () => { ch.ult = 100; g.input.hits.add('KeyQ'); g.step(1 / 30); };

    // 1) 不开大：普攻只有豌豆伤害，身上没有电弧
    p.yaw = dirYaw; p.pitch = 0; place(7);
    for (let i = 0; i < 3; i++) { g.step(1 / 30); aimAt(); }
    reset(); fire(20);
    out.plain = { pea: count('pea'), shock: count('shock'), bolts };

    // 2) 开大：普攻命中追加电击（每发 +5），带电的豌豆拖着电光
    castUlt();
    out.charged = ch.charged;
    reset(); fire(20);
    out.shot = { pea: count('pea'), shock: count('shock'), vals: vals('shock'), zone: count('zone'), bolts, zap: sounds.includes('zap') };

    // 3) 风暴本身不再造成范围伤害：站在 5 米处（风暴半径内、身上雷电范围外）不掉血，但身上有电弧环绕
    reset();
    for (let i = 0; i < 45; i++) { place(5); g.step(1 / 30); }
    out.far = { log: log.map((x) => x.join(':')), bolts };

    // 4) 贴到 2.2 米：身上的雷电自动电击（每 0.5 秒一次、每次 8）
    reset();
    for (let i = 0; i < 30; i++) { place(2.2); g.step(1 / 30); }
    out.near = { vals: vals('shock'), kinds: [...new Set(log.map((x) => x[0]))], bolts, zap: sounds.includes('zap') };

    // 5) 队友站在风暴里：0.5 秒回血约 6.5（每秒 13）
    if (ally) {
      put(ally, 3); ally.hp = ally.maxHp - 40;
      const h0 = ally.hp;
      for (let i = 0; i < 15; i++) { put(ally, 3); ally.lastHurt = g.time; g.step(1 / 30); } // lastHurt 压住电脑自己的脱战回血，只量风暴的治疗
      out.heal = +(ally.hp - h0).toFixed(2);
      put(ally, -8); // 挪开，别挡着后面的准星
    }

    // 6) Q 高跳爆豆：豌豆落地溅射带电。x=-5 身前 1.3 米处有个场景障碍会挡住朝下打的准星，先挪到 x=0，
    //    再找一段准星能直接落到地面的距离（对手站在落点后 2 米：溅射半径 2.8 米内、身上雷电半径 3 米外）
    X0 = 0; ch.pos.set(X0, 0, -11); ch.vel.set(0, 0, 0);
    place(9);
    let gdist = 0;
    for (const d of [2, 3, 4, 5, 6, 8]) {
      for (let i = 0; i < 3; i++) { g.step(1 / 30); aimGround(d); }
      const ap = ch.cmd.aimPoint;
      if (Math.abs(ap.y) < 0.25 && Math.abs(ap.x - (X0 + d)) < 1.2) { gdist = d; break; }
    }
    out.qAim = gdist;
    castUlt();
    g.input.hits.add('ShiftLeft'); g.step(1 / 30);
    reset(); fire(30, () => aimGround(gdist), gdist + 2);
    out.q = { explosion: count('explosion'), vals: vals('shock') };
    X0 = -5; ch.pos.set(X0, 0, -11); ch.vel.set(0, 0, 0);

    // 7) E 樱桃炸弹：爆炸带电
    castUlt();
    place(5);
    for (let i = 0; i < 3; i++) { g.step(1 / 30); aimAt(); }
    reset();
    g.input.hits.add('KeyE'); g.step(1 / 30);
    for (let i = 0; i < 75; i++) { place(5); g.step(1 / 30); }
    out.e = { explosion: count('explosion'), vals: vals('shock') };

    // 8) 风暴结束后：身上的雷电熄灭，普攻不再带电
    castUlt();
    for (let i = 0; i < 200; i++) g.step(1 / 30);
    out.afterCharged = ch.charged;
    out.afterZones = g.zones.list.filter((z) => z.kind === 'storm').length;
    reset(); fire(20);
    out.after = { pea: count('pea'), shock: count('shock'), bolts };
    g.onDamage = od; g.audio.play = op; g.fx.bolt = ob;
  } catch (err) { out.err = String(err && err.stack || err); }
  return out;
});

// 老兵：大招「火力全开」期间火箭筒不进冷却（连按 E 能连发，只受弯腰前摇限制），大招结束后恢复 8 秒冷却
const office = await page.evaluate(() => {
  const g = window.__game, out = {};
  g.paused = true;
  window.__test.start({ mode: 'tdm', teamSize: 3, classId: 'office' });
  const ch = g.player.ch;
  for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑
  g.fastForward(1.7);
  let rockets = 0, abil = 0, jump = 0, lastK = 0;
  const sp0 = g.projectiles.spawn.bind(g.projectiles);
  g.projectiles.spawn = (o, ...rest) => { if (o && o.kind === 'rocket') rockets++; return sp0(o, ...rest); };
  const ap0 = g.audio.play.bind(g.audio);
  g.audio.play = (n, ...rest) => { if (n === 'ability') abil++; return ap0(n, ...rest); };
  const press = () => { g.input.hits.add('KeyE'); g.step(1 / 60); };
  // 1) 不开大：按一次 E 进 8 秒冷却，冷却中再按没反应
  press(); press();
  out.cdFirst = +ch.abCd[1].toFixed(2);
  for (let i = 0; i < 60; i++) g.step(1 / 60);
  press();
  out.rocketsBefore = rockets;
  // 2) 开大：剩余冷却清零，连按 E 连发
  ch.ult = 100; g.input.hits.add('KeyQ'); g.step(1 / 60);
  out.cdOnUlt = ch.abCd[1];
  abil = 0; lastK = ch.rig.bendK; // 从上一发弯腰的当前姿势开始量（进入循环时角色还弯着腰）
  for (let i = 0; i < 150; i++) {
    g.input.hits.add('KeyE'); g.step(1 / 60);
    jump = Math.max(jump, Math.abs(ch.rig.bendK - lastK)); lastK = ch.rig.bendK; // 连发时弯腰动作不能突然跳变
  }
  out.rocketsInUlt = rockets - out.rocketsBefore; out.cdDuring = ch.abCd[1]; out.abilSounds = abil; out.bendJump = +jump.toFixed(3);
  // 3) 大招结束后恢复冷却
  for (let i = 0; i < 260; i++) g.step(1 / 60);
  out.infAfter = ch.st.infT;
  press();
  out.cdAfter = +ch.abCd[1].toFixed(2);
  g.projectiles.spawn = sp0; g.audio.play = ap0;
  return out;
});

// 设置：大招充能速度（默认 x2，可选 x1 / x4）——玩家随时间的自然充能和造成伤害换来的充能都按倍率，电脑不变
const ultRate = await page.evaluate(() => {
  const g = window.__game, out = {};
  const seg = document.getElementById('segUlt'), btns = [...seg.querySelectorAll('button')];
  out.values = btns.map((b) => b.dataset.v);
  out.defaultOn = btns.filter((b) => b.classList.contains('on')).map((b) => b.dataset.v);
  out.setting = g.settings.ultRate;
  g.paused = true;
  window.__test.start({ mode: 'tdm', teamSize: 3, classId: 'puff' });
  const ch = g.player.ch, bot = g.chars.find((c) => c !== ch);
  for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑
  g.fastForward(1.7);
  // 2 秒里充了多少，换算成「相当于 x1 的几秒」
  const gain = () => {
    ch.ult = 0; bot.ult = 0;
    for (let i = 0; i < 60; i++) g.step(1 / 30);
    return [+(ch.ult / 0.55).toFixed(2), +(bot.ult / 0.55).toFixed(2)];
  };
  // 造成伤害换来的充能（每 7 点伤害 1 点）：同样按倍率
  const e = g.chars.find((c) => c.team !== ch.team);
  const hurtGain = () => { ch.ult = 0; e.invuln = 0; e.hp = e.maxHp; e.takeDamage(70, ch); return +ch.ult.toFixed(2); };
  const pick = (v) => btns.find((b) => b.dataset.v === v).click();
  out.hurtX2 = hurtGain(); // 默认 x2
  out.x2 = gain();
  pick('1');
  out.hurtX1 = hurtGain();
  out.x1 = gain();
  pick('4');
  out.afterClick = [g.settings.ultRate, btns.filter((b) => b.classList.contains('on')).map((b) => b.dataset.v)];
  out.saved = Object.keys(localStorage).map((k) => { try { return JSON.parse(localStorage.getItem(k)).ultRate; } catch (e) { return undefined; } }).filter((v) => v !== undefined);
  out.x4 = gain();
  out.hurtX4 = hurtGain();
  pick('2');
  out.reset = g.settings.ultRate;
  return out;
});

// 设置：画质默认「高」、抗锯齿（MSAA）默认关；点 2× / 4× 立刻按新的采样数重建离屏缓冲，点回「关」回到 0
const msaa = await page.evaluate(() => {
  const g = window.__game, out = {};
  const on = (id) => [...document.getElementById(id).querySelectorAll('button')].filter((b) => b.classList.contains('on')).map((b) => b.dataset.v);
  const pick = (id, v) => [...document.getElementById(id).querySelectorAll('button')].find((b) => b.dataset.v === v).click();
  const read = () => [g.settings.msaa, on('segMsaa'), g.post ? g.post.composer.renderTarget1.samples : null];
  out.quality = [g.settings.quality, on('segQuality')];
  out.start = read();
  pick('segMsaa', '2'); out.two = read();
  pick('segMsaa', '4'); out.four = read();
  pick('segMsaa', '0'); out.off = read();
  return out;
});
assert.deepEqual(msaa.quality, ['high', ['high']], '画质默认应当是「高」（实际 ' + msaa.quality + '）');
assert.deepEqual(msaa.start, [0, ['0'], 0], '抗锯齿默认应当是关、离屏缓冲 0 采样（实际 ' + msaa.start + '）');
assert.deepEqual(msaa.two, [2, ['2'], 2], '点 2× 后离屏缓冲应当是 2 采样（实际 ' + msaa.two + '）');
assert.deepEqual(msaa.four, [4, ['4'], 4], '点 4× 后离屏缓冲应当是 4 采样（实际 ' + msaa.four + '）');
assert.deepEqual(msaa.off, [0, ['0'], 0], '点回「关」后离屏缓冲应当回到 0 采样（实际 ' + msaa.off + '）');
console.log('msaa      默认关: 离屏缓冲 ' + msaa.start[2] + ' 采样 | 点 2× → ' + msaa.two[2] + ' | 点 4× → ' + msaa.four[2] + ' | 点回「关」→ ' + msaa.off[2] + '；画质默认「' + msaa.quality[0] + '」');
// 设置：分辨率（原生像素的 50% / 75% / 100%）与画质互不影响；矮窗口（1280×720）下设置栏不出现滚动条
const resSet = await page.evaluate(() => {
  const g = window.__game, out = {}, menu = document.getElementById('menu');
  menu.classList.remove('hidden'); // 量布局要元素可见
  const sec = document.getElementById('segRes').closest('section');
  out.fit = [sec.scrollHeight, sec.clientHeight];
  out.clip = [...menu.querySelectorAll('.opt .seg button')].filter((b) => b.scrollWidth > b.clientWidth).map((b) => b.textContent);
  menu.classList.add('hidden');
  const btns = [...document.getElementById('segRes').querySelectorAll('button')], pbtns = [...document.getElementById('pRes').querySelectorAll('button')];
  const on = (list) => list.filter((b) => b.classList.contains('on')).map((b) => b.dataset.v);
  const pr = () => +g.renderer.getPixelRatio().toFixed(4);
  const pick = (list, v) => list.find((b) => b.dataset.v === v).click();
  out.values = btns.map((b) => b.dataset.v);
  out.pvalues = pbtns.map((b) => b.dataset.v);
  out.native = +g._basePR().toFixed(4);
  out.start = [g.settings.res, on(btns), on(pbtns)];
  out.tiers = {};
  for (const v of ['0.5', '0.75', '1']) { pick(btns, v); out.tiers[v] = [g.settings.res, pr(), on(btns), on(pbtns), g.renderer.domElement.width]; }
  // 改画质不该动分辨率（当前停在 100% 档）
  const q = [...document.getElementById('segQuality').querySelectorAll('button')];
  pick(q, 'low'); out.low = [g.settings.res, pr(), g.renderer.shadowMap.enabled];
  pick(q, 'ultra'); out.ultra = [g.settings.res, pr(), !!g.post];
  pick(q, 'high'); out.high = [g.settings.res, pr(), g.renderer.shadowMap.enabled, !!g.post];
  // 在暂停面板里改分辨率，主菜单同步
  pick(pbtns, '0.75'); out.fromPause = [g.settings.res, pr(), on(btns)];
  pick(btns, String(out.start[0])); out.restored = g.settings.res;
  return out;
});

// 分辨率默认 100%：没点过「分辨率」就一律 100%（旧版本按画质档自动换算出来的档位不再生效），自己点过之后才认存下来的档位
const LS_KEY = await page.evaluate(() => Object.keys(localStorage).find((k) => { try { return 'quality' in JSON.parse(localStorage.getItem(k)); } catch (e) { return false; } }));
const mig = {}, setVer = {};
{
  const p2 = await browser.newPage();
  await p2.setViewport({ width: 640, height: 360, deviceScaleFactor: 2 });
  const url = pathToFileURL(path.join(root, 'dist/index.html')).href;
  const load = async (stored) => {
    await p2.evaluateOnNewDocument((k, v) => { localStorage.setItem(k, v); }, LS_KEY, JSON.stringify(stored));
    await p2.goto(url, { timeout: 120000 });
    await p2.waitForFunction('window.__ready === true', { timeout: 60000 });
    return p2.evaluate((k) => {
      const g = window.__game, s = JSON.parse(localStorage.getItem(k) || '{}');
      g.adaptive = false; g.resScale = 1; g._applyPR(); g.resize(); // 量像素比时不让自适应分辨率插一脚
      return [g.settings.res, +g.renderer.getPixelRatio().toFixed(4), s.res === undefined ? null : s.res, !!s.resPicked];
    }, LS_KEY);
  };
  for (const q of ['low', 'medium', 'high', 'ultra']) mig[q] = await load({ quality: q });
  mig.auto = await load({ quality: 'high', res: 0.75 }); // 旧版自动换算写下的 75%：没点过，不该生效
  mig.picked = await load({ quality: 'high', res: 0.75, resPicked: true }); // 自己点过 75%：生效
  await p2.evaluate(() => { [...document.getElementById('segRes').querySelectorAll('button')].find((b) => b.dataset.v === '0.5').click(); });
  mig.clicked = await p2.evaluate((k) => { const s = JSON.parse(localStorage.getItem(k) || '{}'); return [s.res, !!s.resPicked]; }, LS_KEY);
  await p2.evaluate(() => { [...document.getElementById('segQuality').querySelectorAll('button')].find((b) => b.dataset.v === 'low').click(); });
  mig.afterLow = await p2.evaluate(() => { const g = window.__game; g.resScale = 1; g._applyPR(); g.resize(); return [g.settings.res, +g.renderer.getPixelRatio().toFixed(4)]; });
  // 设置版本：旧版本存下来的画质 / 抗锯齿 / 充能速度重置成新的默认值，其它设置不动；已经带版本号的不重置
  const loadSet = async (stored) => {
    await p2.evaluateOnNewDocument((k, v) => { localStorage.setItem(k, v); }, LS_KEY, JSON.stringify(stored));
    await p2.goto(url, { timeout: 120000 });
    await p2.waitForFunction('window.__ready === true', { timeout: 60000 });
    return p2.evaluate((k) => {
      const g = window.__game, s = JSON.parse(localStorage.getItem(k) || '{}');
      return { q: g.settings.quality, msaa: g.settings.msaa, ult: g.settings.ultRate, sens: g.settings.sens, ver: g.settings.ver, storedVer: s.ver === undefined ? null : s.ver, samples: g.post ? g.post.composer.renderTarget1.samples : null };
    }, LS_KEY);
  };
  setVer.old = await loadSet({ quality: 'medium', msaa: 2, ultRate: 1, sens: 1.5 });
  setVer.cur = await loadSet({ ver: 1, quality: 'high', msaa: 2, ultRate: 1 });
  await p2.close();
}

await browser.close();

const ultSounds = new Set();
for (const r of out.res) {
  assert.equal(r.err, '', r.id + ' 运行出错');
  for (const a of r.ab) {
    assert.ok(a.motion, r.id + ' 的 ' + a.id + ' 施放时没有起手动作');
    assert.ok(a.sounds.length > 0, r.id + ' 的 ' + a.id + ' 施放时没有音效');
  }
  const u = r.ult, ex = EXPECT[r.id];
  assert.ok(u.act, r.id + ' 的大招没有起手动作');
  assert.ok(!u.sounds.includes('ult'), r.id + ' 的大招还在用共用的 ult 音效');
  assert.ok(u.sounds.includes(ex.ult), r.id + ' 的大招没有播放专属音效 ' + ex.ult + '（实际：' + u.sounds.join(',') + '）');
  assert.ok(u.fx > 0, r.id + ' 的大招施放时没有特效');
  assert.ok(r.maxShock > 0, r.id + ' 的大招施放时没有软边气浪');
  assert.ok(r.peak > 0, r.id + ' 的大招持续期间身上没有粒子');
  assert.ok(r.alive, r.id + ' 施放后角色不在了');
  ultSounds.add(ex.ult);
  if (ex.status) {
    assert.ok(r.statusDuring.includes(ex.status), r.id + ' 的大招持续期间状态栏里没有「' + ex.status + '」（实际：' + r.statusDuring + '）');
    assert.ok(r.endSounds.includes('end'), r.id + ' 的大招结束时没有收尾提示音（实际：' + r.endSounds.join(',') + '）');
    assert.ok(!r.statusAfter.includes(ex.status), r.id + ' 的大招结束后状态栏里还留着「' + ex.status + '」');
  }
  console.log(r.id.padEnd(9) + ' Shift=' + r.ab[0].id + '(' + (r.ab[0].act || '动作') + ') E=' + r.ab[1].id + '(' + (r.ab[1].act || '动作') + ') 大招=' + r.ult.id + '(' + r.ult.act + ', ' + ex.ult + ', 粒子+' + r.ult.fx + ')' + (ex.status ? ' 状态栏「' + ex.status + '」' : ''));
}
// 船长的「定点炮击」：按 Q 只进入俯瞰（不扣充能），标点才扣；标点后地上有光圈和光幕，2 秒后开火、炮弹 1 秒落地，落地后自动退出俯瞰
{
  const u = out.res.find((r) => r.id === 'chef').ult;
  assert.equal(u.ov, true, '船长按 Q 应当进入俯瞰');
  assert.equal(u.ultIn, 100, '船长进入俯瞰时不该扣充能');
  assert.equal(u.mark.calls, 1, '船长标点后应当有一次炮击');
  assert.ok(u.mark.ult < 5, '船长标点后应当扣掉充能（实际 ' + u.mark.ult + '）');
  assert.ok(u.mark.motion, '船长标点时没有起手动作');
  assert.ok(u.mark.ring, '船长标点后地上应当有光圈和光幕');
  assert.ok(u.sounds.includes('barrage_mark') && u.sounds.includes('barrage_whistle') && u.sounds.includes('boom'), '船长的炮击缺少标点 / 呼啸 / 爆炸音效（实际：' + u.sounds.join(',') + '）');
  assert.equal(u.ovAfter, false, '炮弹落地后应当自动退出俯瞰');
  console.log('chef      定点炮击: 按 Q 进俯瞰（充能 ' + u.ultIn + '）→ 标点 (' + u.mark.x + ', ' + u.mark.z + ') 充能 ' + u.mark.ult.toFixed(1) + '、光圈 + 光幕 → 音效 ' + u.sounds.join(' / ') + ' → 落地后退出俯瞰');
}
assert.equal(ultSounds.size, 8, '八个大招的音效应当各不相同');
assert.ok(out.models.citron, '巨型柑橘炮弹应当有专属模型');
assert.ok(out.models.barrel, '炸药桶应当有专属模型');
assert.ok(boss.spawned, '首领没能生成');
assert.ok(boss.fired >= 0 && boss.fired <= 3, '首领没有投桶（fired=' + boss.fired + '）');
assert.ok(boss.swing >= 0, '投桶时没有挥臂动作');
assert.ok(boss.shock >= 1, '投桶时没有跺脚气浪');
assert.deepEqual(boss.dusts, [10], '投桶时应当扬尘一次');
assert.equal(boss.barrels, 3, '应当投出 3 个木桶（实际 ' + boss.barrels + ' 个）');
assert.ok(boss.summonFired >= 0 && boss.summonFired <= 2, '首领没有召唤援军（fired=' + boss.summonFired + '）');
assert.ok(boss.summonSounds.includes('boss'), '召唤援军时没有音效');
assert.equal(boss.actKind, 'raise', '召唤援军时没有高举双臂的动作');
assert.equal(boss.actKind2, 'raise', '召唤援军的动作没有保持住');
assert.equal(boss.offices, 3, '应当召唤出 3 个援军（实际 ' + boss.offices + ' 个）');
assert.ok(boss.summonShock >= 1, '召唤援军时没有气浪');
assert.ok(boss.summonFx >= 30, '召唤援军时落点没有紫色光柱粒子（粒子+' + boss.summonFx + '）');
console.log('boss      投桶(挥臂, 跺脚气浪, 扬尘, 木桶×' + boss.barrels + ') 召唤(' + boss.actKind + ', 气浪, 粒子+' + boss.summonFx + ', 援军×' + boss.offices + ')');
// ---------- 豌豆风暴的雷电 ----------
assert.equal(storm.err, '', '风暴带电检查运行出错');
assert.ok(storm.plain.pea >= 1, '不开大时普攻没有命中');
assert.equal(storm.plain.shock, 0, '不开大时普攻不该带电');
assert.equal(storm.plain.bolts, 0, '不开大时身上不该有电弧');
assert.equal(storm.charged, true, '开大后 charged 没有置位');
assert.ok(storm.shot.pea >= 1, '开大后普攻没有命中');
assert.ok(storm.shot.shock >= 1, '开大后普攻命中没有追加电击');
assert.deepEqual([...new Set(storm.shot.vals)], [5], '普攻命中的电击伤害应当是每发 5（实际：' + storm.shot.vals + '）');
assert.equal(storm.shot.zone, 0, '风暴本身不该再造成范围伤害');
assert.ok(storm.shot.bolts > 0, '开大后带电的豌豆没有电光');
assert.ok(storm.shot.zap, '开大后普攻命中没有电击音效');
assert.equal(storm.far.log.length, 0, '站在 5 米处（风暴半径内、雷电范围外）不该受到任何伤害（实际：' + storm.far.log + '）');
assert.ok(storm.far.bolts > 0, '开大后身上没有环绕的电弧');
assert.ok(storm.near.vals.length >= 1, '贴到 2.2 米处没有被身上的雷电电击');
assert.deepEqual([...new Set(storm.near.vals)], [8], '身上雷电的单次电击伤害应当是 8（实际：' + storm.near.vals + '）');
assert.deepEqual(storm.near.kinds, ['shock'], '贴身时受到的伤害应当只有电击（实际：' + storm.near.kinds + '）');
assert.ok(storm.near.zap, '身上雷电电击时没有音效');
assert.ok(storm.heal >= 3 && storm.heal <= 10, '队友站在风暴里 0.5 秒应当回血约 6.5（实际：' + storm.heal + '）');
assert.ok(storm.qAim > 0, '找不到能直接瞄到地面的距离（准星射线被场景挡住）');
assert.ok(storm.q.explosion >= 1, 'Q 的落地溅射没有生效');
assert.ok(storm.q.vals.length >= 1 && storm.q.vals.every((x) => x >= 1 && x <= 10), 'Q 的溅射电击伤害应当在 1~10 之间（实际：' + storm.q.vals + '）');
assert.ok(storm.e.explosion >= 1, 'E 的樱桃炸弹没有爆炸');
assert.ok(storm.e.vals.length >= 1 && storm.e.vals.every((x) => x >= 1 && x <= 35), 'E 的爆炸电击伤害应当在 1~35 之间（实际：' + storm.e.vals + '）');
assert.equal(storm.afterCharged, false, '风暴结束后 charged 没有清除');
assert.equal(storm.afterZones, 0, '风暴结束后还留着风暴区域');
assert.ok(storm.after.pea >= 1, '风暴结束后普攻没有命中');
assert.equal(storm.after.shock, 0, '风暴结束后普攻还在带电');
assert.equal(storm.after.bolts, 0, '风暴结束后身上还有电弧');
console.log('storm     不开大: 普攻×' + storm.plain.pea + ' 电击×' + storm.plain.shock + ' 电弧×' + storm.plain.bolts
  + ' | 开大: 普攻×' + storm.shot.pea + ' 电击×' + storm.shot.shock + '(' + storm.shot.vals.join('/') + ') 范围伤害×' + storm.shot.zone
  + ' | 5 米处受伤×' + storm.far.log.length + ' 电弧×' + storm.far.bolts
  + ' | 2.2 米处电击×' + storm.near.vals.length + '(' + storm.near.vals.join('/') + ')'
  + ' | 队友 0.5 秒回血 ' + storm.heal
  + ' | Q 溅射电击(' + storm.q.vals.join('/') + ') E 爆炸电击(' + storm.e.vals.join('/') + ')'
  + ' | 结束后 charged=' + storm.afterCharged + ' 普攻电击×' + storm.after.shock);
// ---------- 老兵：大招期间火箭筒不进冷却 ----------
assert.ok(office.cdFirst > 7.9, '不开大时火箭筒应当进 8 秒冷却（实际 ' + office.cdFirst + '）');
assert.equal(office.rocketsBefore, 1, '冷却中再按 E 不该再发射（实际 ' + office.rocketsBefore + ' 发）');
assert.equal(office.cdOnUlt, 0, '开大时火箭筒剩余冷却没有清零');
assert.ok(office.rocketsInUlt >= 5, '大招期间连按 E 应当连发火箭（2.5 秒内实际 ' + office.rocketsInUlt + ' 发）');
assert.equal(office.cdDuring, 0, '大招期间火箭筒不该进冷却');
assert.ok(office.abilSounds <= 7, '大招期间连按 E 不该重复播放施放音效（实际 ' + office.abilSounds + ' 次）');
assert.ok(office.bendJump < 0.25, '连发火箭时弯腰动作突然跳变（最大帧间变化 ' + office.bendJump + '）');
assert.equal(office.infAfter, 0, '大招 6 秒后无限弹药没有结束');
assert.ok(office.cdAfter > 7.9, '大招结束后火箭筒应当恢复 8 秒冷却（实际 ' + office.cdAfter + '）');
console.log('office    不开大: 冷却 ' + office.cdFirst + ' 秒 | 开大: 冷却清零, 2.5 秒连按 E 发射×' + office.rocketsInUlt + ', 施放音效×' + office.abilSounds + ', 弯腰最大帧间变化 ' + office.bendJump + ' | 结束后冷却 ' + office.cdAfter + ' 秒');
// ---------- 设置：大招充能速度 ----------
assert.deepEqual(ultRate.values, ['1', '2', '4'], '大招充能速度应当有 x1 / x2 / x4 三档');
assert.deepEqual(ultRate.defaultOn, ['2'], '大招充能速度默认应当选中 x2');
assert.equal(ultRate.setting, 2, '默认倍率应当是 2');
assert.deepEqual(ultRate.x2, [4, 2], 'x2 时玩家 2 秒的充能应当相当于 4 秒、电脑不变（实际 ' + ultRate.x2 + '）');
assert.deepEqual(ultRate.x1, [2, 2], 'x1 时玩家与电脑 2 秒的充能都应当相当于 2 秒（实际 ' + ultRate.x1 + '）');
assert.deepEqual(ultRate.afterClick, [4, ['4']], '点 x4 后设置与选中项没有更新（实际 ' + ultRate.afterClick + '）');
assert.ok(ultRate.saved.includes(4), '倍率没有存进本地存储');
assert.deepEqual(ultRate.x4, [8, 2], 'x4 时玩家 2 秒的充能应当相当于 8 秒、电脑不变（实际 ' + ultRate.x4 + '）');
assert.deepEqual([ultRate.hurtX1, ultRate.hurtX2, ultRate.hurtX4], [10, 20, 40], '造成伤害换来的充能应当同样按倍率（70 点伤害：x1 得 10、x2 得 20、x4 得 40；实际 ' + ultRate.hurtX1 + ' / ' + ultRate.hurtX2 + ' / ' + ultRate.hurtX4 + '）');
assert.equal(ultRate.reset, 2, '点回 x2 后倍率没有恢复');
console.log('ultRate   默认 x2: 2 秒充能 玩家 ' + ultRate.x2[0] + ' / 电脑 ' + ultRate.x2[1] + '，70 点伤害充能 ' + ultRate.hurtX2 + ' | 点 x1: 玩家 ' + ultRate.x1[0] + ' / 电脑 ' + ultRate.x1[1] + '，70 点伤害充能 ' + ultRate.hurtX1 + ' | 点 x4: 玩家 ' + ultRate.x4[0] + ' / 电脑 ' + ultRate.x4[1] + '，70 点伤害充能 ' + ultRate.hurtX4 + ' | 已存本地');
// ---------- 设置：分辨率 ----------
assert.deepEqual(resSet.values, ['0.5', '0.75', '1'], '分辨率应当有 50% / 75% / 100% 三档');
assert.deepEqual(resSet.pvalues, resSet.values, '暂停面板里的分辨率档位应当和主菜单一致');
assert.deepEqual(resSet.start.slice(1), [['1'], ['1']], '默认应当选中 100%（实际 ' + resSet.start + '）');
for (const [v, k] of [['0.5', 0.5], ['0.75', 0.75], ['1', 1]]) {
  const t = resSet.tiers[v];
  assert.equal(t[0], k, '点 ' + v + ' 后设置里的分辨率没有更新（实际 ' + t[0] + '）');
  assert.equal(t[1], +(k * resSet.native).toFixed(4), '点 ' + v + ' 后像素比应当是原生 × ' + k + '（实际 ' + t[1] + '，原生 ' + resSet.native + '）');
  assert.deepEqual([t[2], t[3]], [[v], [v]], '点 ' + v + ' 后主菜单与暂停面板的选中项没有同步（实际 ' + t[2] + ' / ' + t[3] + '）');
  assert.equal(t[4], Math.floor(1280 * k * resSet.native), '点 ' + v + ' 后画布像素宽度不对（实际 ' + t[4] + '）');
}
for (const k of ['low', 'ultra', 'high']) {
  assert.equal(resSet[k][0], 1, '切到「' + k + '」画质不该改分辨率（实际 ' + resSet[k][0] + '）');
  assert.equal(resSet[k][1], resSet.native, '切到「' + k + '」画质不该改像素比（实际 ' + resSet[k][1] + '）');
}
assert.equal(resSet.low[2], false, '「低」画质应当关掉阴影');
assert.equal(resSet.ultra[2], true, '「超高」画质应当开着后处理');
assert.deepEqual(resSet.fromPause, [0.75, +(0.75 * resSet.native).toFixed(4), ['0.75']], '在暂停面板改分辨率后主菜单没有同步（实际 ' + resSet.fromPause + '）');
assert.equal(resSet.restored, resSet.start[0], '点回原档后分辨率没有恢复');
assert.ok(resSet.fit[0] <= resSet.fit[1], '1280×720 下设置栏出现了滚动条（内容 ' + resSet.fit[0] + ' / 面板 ' + resSet.fit[1] + '）');
assert.deepEqual(resSet.clip, [], '设置按钮文字被截断：' + resSet.clip);
for (const q of ['low', 'medium', 'high', 'ultra']) assert.deepEqual(mig[q], [1, 2, null, false], '没点过分辨率时应当一律 100%（2 倍屏像素比 2），也不往本地存储里写档位（' + q + '：实际 ' + mig[q] + '）');
assert.deepEqual(mig.auto, [1, 2, 0.75, false], '旧版自动换算写下的 75% 不该生效：没点过就是 100%（实际 ' + mig.auto + '）');
assert.deepEqual(mig.picked, [0.75, 1.5, 0.75, true], '自己点过的 75% 应当保留（实际 ' + mig.picked + '）');
assert.deepEqual(mig.clicked, [0.5, true], '点了 50% 之后应当把档位和「点过」标记一起存下来（实际 ' + mig.clicked + '）');
assert.deepEqual(mig.afterLow, [0.5, 1], '点过分辨率之后再改画质不该改分辨率（实际 ' + mig.afterLow + '）');
console.log('res       原生 ' + resSet.native + '×：50% → ' + resSet.tiers['0.5'][1] + '×（画布 ' + resSet.tiers['0.5'][4] + 'px）| 75% → ' + resSet.tiers['0.75'][1] + '× | 100% → ' + resSet.tiers['1'][1] + '×；切低 / 超高 / 高画质像素比不变 | 1280×720 设置栏 ' + resSet.fit[0] + '/' + resSet.fit[1] + ' | 默认 100%：没点过一律 ' + mig.low[0] * 100 + '%（旧版自动换算的 75% → ' + mig.auto[0] * 100 + '%），点过 75% → ' + mig.picked[0] * 100 + '%');
assert.deepEqual(setVer.old, { q: 'high', msaa: 0, ult: 2, sens: 1.5, ver: 1, storedVer: null, samples: 0 }, '旧版本存下来的画质 / 抗锯齿 / 充能速度应当重置成新的默认值，其它设置不动（实际 ' + JSON.stringify(setVer.old) + '）');
assert.deepEqual(setVer.cur, { q: 'high', msaa: 2, ult: 1, sens: 1, ver: 1, storedVer: 1, samples: 2 }, '已经带版本号的设置不该重置：玩家自己改过的值照常生效（实际 ' + JSON.stringify(setVer.cur) + '）');
console.log('settings  旧设置（画质 中 / 抗锯齿 2× / 充能 x1，没有版本号）→ 重置为 ' + setVer.old.q + ' / ' + setVer.old.msaa + ' / x' + setVer.old.ult + '，灵敏度 ' + setVer.old.sens + ' 不动 | 带版本号的设置（高 / 2× / x1）原样生效');
console.log('abilityfx: 8 个职业的 Q / E / 大招、首领两个技能、豌豆风暴雷电、老兵火箭筒冷却、大招充能速度、抗锯齿、设置版本迁移与分辨率的检查全部通过');
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); }
