// 逐职业检查：玩家操控下每种武器都能造成伤害，Q / E / F 技能都能正常施放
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
await page.waitForFunction('window.__ready === true', { timeout: 240000 });

const out = await page.evaluate(() => {
  const g = window.__game, ids = ['puff', 'spike', 'lumen', 'shell', 'corn', 'office', 'chef', 'fire', 'wrestler', 'imp'], res = [];
  g.paused = true;
  for (const id of ids) {
    const row = { id, err: '' };
    try {
      window.__test.start({ mode: 'tdm', teamSize: 3, classId: id });
      const p = g.player, ch = p.ch;
      for (const c of g.chars) if (c.brain) c.brain = null; // 冻结所有电脑
      g.fastForward(1.7);
      const e = g.chars.find((c) => c.team !== ch.team);
      const w = ch.cls.weapon, dist = w.type === 'melee' ? 2.2 : w.type === 'stream' ? Math.min(7, w.range * 0.7) : 7;
      const dirYaw = ch.yaw;
      const place = () => { e.pos.set(ch.pos.x + Math.sin(dirYaw) * dist, ch.pos.y, ch.pos.z + Math.cos(dirYaw) * dist); e.vel.set(0, 0, 0); e.invuln = 0; };
      p.yaw = dirYaw; p.pitch = 0;
      place();
      const v = new (ch.pos.constructor)();
      // 像玩家一样把准星（相机射线）对准目标胸口
      const aimAt = () => { const o = g.camera.position; e.chest(v); const dx = v.x - o.x, dy = v.y - o.y, dz = v.z - o.z; p.yaw = Math.atan2(dx, dz); p.pitch = Math.atan2(dy, Math.hypot(dx, dz)); };
      for (let i = 0; i < 3; i++) { g.step(1 / 30); aimAt(); }
      row.los = g.hasLOS(ch.eye(v), e.chest(v), ch.team, 0);
      const hp0 = e.hp = e.maxHp;
      g.input.btn[0] = true;
      for (let i = 0; i < 80; i++) { place(); g.step(1 / 30); aimAt(); }
      g.input.btn[0] = false;
      row.dealt = Math.round(hp0 - e.hp);
      row.ammoUsed = w.mag - ch.ammo;
      // 喷气背包：按住空格起跳并悬浮，松开后落地、燃料回充
      if (ch.cls.hover) {
        const y0 = ch.pos.y, h0 = ch.fuel;
        let top = 0, air = 0;
        g.input.keys.add('Space');
        for (let i = 0; i < 105; i++) { g.step(1 / 30); top = Math.max(top, ch.pos.y - y0); if (!ch.grounded) air++; }
        const f1 = ch.fuel;
        g.input.keys.delete('Space');
        for (let i = 0; i < 60; i++) { g.step(1 / 30); if (!ch.grounded) air++; }
        row.hover = '最高 ' + top.toFixed(2) + ' 米，滞空 ' + (air / 30).toFixed(1) + ' 秒，燃料 ' + h0.toFixed(1) + ' → ' + f1.toFixed(1) + ' → ' + ch.fuel.toFixed(1) + '，落地=' + ch.grounded;
      }
      // 技能
      const snap = () => ({
        proj: g.projectiles.list.map((x) => x.kind).join(','), zones: g.zones.list.map((x) => x.kind).join(','),
        dep: g.deploy.list.map((x) => x.kind).join(','), dash: !!ch.dash, rapid: !!ch.rapid, barrel: !!ch.barrel, spin: !!ch.spin, mode: ch.fireMode,
        arm: !!ch.armShield, mount: !!ch.mount, // 手臂屏障、炮台：只有开关、没有计时器，不记下来技能行会是空的
        st: Object.keys(ch.st).filter((k) => k.endsWith('T') && ch.st[k] > 0).join(','), hp: Math.round(ch.hp), ult: Math.round(ch.ult),
      });
      // 武器测试留下的子弹先清掉：之后弹道列表的变化才和技能有关（玉米加农炮有 0.45 秒前摇，残留子弹在这期间撞到东西会被误当成「技能生效」）
      const clearShots = () => { const L = g.projectiles.list; for (const q of L) q.pool.release(q.idx); L.length = 0; };
      clearShots();
      // 弹道列表只是「旧子弹飞完」不算技能生效：上一个技能发出的弹会在这期间消失。有新弹种出现，或者别的状态变了，才算这个技能生效
      const stale = (a, b) => {
        const A = a.proj.split(',').filter(Boolean);
        return b.proj.split(',').filter(Boolean).every((k) => { const i = A.indexOf(k); if (i < 0) return false; A.splice(i, 1); return true; });
      };
      const changed = (a, b) => Object.keys(b).filter((x) => JSON.stringify(a[x]) !== JSON.stringify(b[x]) && !(x === 'proj' && stale(a, b)));
      const keys = ['ShiftLeft', 'KeyE'];
      row.ab = [];
      for (const k of keys) {
        const a = snap();
        g.input.hits.add(k); g.step(1 / 30);
        for (let i = 0; i < 6; i++) g.step(1 / 30);
        let b = snap();
        // 有前摇的技能（如玉米加农炮要蓄力 0.45 秒）6 帧内还看不出变化：再多等一会儿，等到有变化为止
        for (let i = 0; i < 30 && !changed(a, b).length; i++) { g.step(1 / 30); b = snap(); }
        const ab = ch.cls.abilities[keys.indexOf(k)];
        row.ab.push((ab ? ab.id : '无') + ':' + changed(a, b).map((x) => x + '=' + b[x]).join(' '));
      }
      // 小鬼僵尸的技能：Q 火箭推进（不按方向键默认向前，按方向键朝那个方向）、E 旋转扫射（边移动边转圈扫射）
      if (ch.cls.hover) {
        const x0 = ch.pos.x, z0 = ch.pos.z, y0 = ch.pos.y;
        let dir = 0;
        const along = () => (ch.pos.x - x0) * Math.sin(dir) + (ch.pos.z - z0) * Math.cos(dir);
        // 冲一次并返回沿 dir 方向走了多远（角色回到原位再冲）
        const run = (yaw, key) => {
          ch.pos.set(x0, y0, z0); ch.vel.set(0, 0, 0); ch.kb.set(0, 0, 0); ch.dash = null; ch.spin = null; ch.abCd[0] = 0; ch.grounded = true;
          p.yaw = yaw; p.pitch = 0;
          if (key) g.input.keys.add(key);
          for (let i = 0; i < 3; i++) g.step(1 / 30);
          g.input.hits.add('ShiftLeft'); g.step(1 / 30);
          for (let i = 0; i < 24; i++) g.step(1 / 30);
          if (key) g.input.keys.delete(key);
          for (let i = 0; i < 10; i++) g.step(1 / 30);
          return along();
        };
        // 推进是贴地的，会被掩体挡住：逐个方向试冲，取第一条真正冲得出去的路
        let fwd = 0;
        for (let i = 0; i < 16; i++) { dir = i / 16 * Math.PI * 2; fwd = run(dir, null); if (fwd > 10.5) break; }
        // 按 S = 朝后（yaw 反过来），按 D = 朝屏幕右方（yaw + 90°），两者都应该沿着同一条路冲出去
        const back = run(dir + Math.PI, 'KeyS'), right = run(dir + Math.PI / 2, 'KeyD');
        row.rocket = '不按方向键 ' + fwd.toFixed(1) + ' 米，按 S ' + back.toFixed(1) + ' 米，按 D ' + right.toFixed(1) + ' 米';
        // 旋转扫射：按住 W 边走边转，数一数 3 秒内打出的脉冲弹
        ch.pos.set(x0, y0, z0); ch.vel.set(0, 0, 0); ch.spin = null; ch.abCd[1] = 0;
        p.yaw = dir; p.pitch = 0;
        let shots = 0; const sp0 = g.projectiles.spawn;
        g.projectiles.spawn = function (o) { if (o.kind === 'pulse' && o.owner === ch) shots++; return sp0.call(this, o); };
        g.input.keys.add('KeyW');
        for (let i = 0; i < 3; i++) g.step(1 / 30);
        g.input.hits.add('KeyE'); g.step(1 / 30);
        const spinning = !!ch.spin;
        for (let i = 0; i < 29; i++) g.step(1 / 30);
        const moved1 = along(), turns1 = ch.spin ? ch.spin.a / (Math.PI * 2) : 0;
        for (let i = 0; i < 62; i++) g.step(1 / 30);
        g.input.keys.delete('KeyW');
        g.projectiles.spawn = sp0;
        row.spin = '转圈=' + spinning + '，1 秒走了 ' + moved1.toFixed(1) + ' 米、转了 ' + turns1.toFixed(2) + ' 圈，共 ' + shots + ' 发，3 秒后结束=' + (ch.spin === null);
        // 坍缩奇点：按 F 扔出奇点弹，黑洞一成形就把敌人放到离它 8 米的地方——应该被吸到黑洞身边并眩晕，随后吃到湮灭伤害
        const e2 = g.chars.find((c) => c.team !== ch.team && c.alive);
        if (e2) {
          ch.pos.set(x0, y0, z0); ch.vel.set(0, 0, 0); ch.kb.set(0, 0, 0); ch.spin = null; ch.dash = null;
          // 先把敌人挪到侧面 6 米，免得奇点弹直接砸中它
          e2.hp = e2.maxHp; e2.invuln = 0; e2.kb.set(0, 0, 0); e2.dash = null;
          e2.pos.set(x0 - Math.cos(dir) * 6, y0, z0 + Math.sin(dir) * 6);
          const o = g.camera.position, tx = x0 + Math.sin(dir) * 12, tz = z0 + Math.cos(dir) * 12;
          p.yaw = Math.atan2(tx - o.x, tz - o.z); p.pitch = Math.atan2(-o.y, Math.hypot(tx - o.x, tz - o.z));
          for (let i = 0; i < 2; i++) g.step(1 / 30);
          ch.ult = 100;
          g.input.hits.add('KeyQ'); g.step(1 / 30);
          let far = -1, near = 99, stunned = false, dealt = 0, pulled = 0, n = 0;
          const td0 = e2.takeDamage;
          e2.takeDamage = function (a, by, info) { const r = td0.call(this, a, by, info); dealt += r; return r; };
          for (let i = 0; i < 90 && (n === 0 || g.holes.list.length || g.projectiles.list.some((x) => x.kind === 'void')); i++) {
            g.step(1 / 30); n++;
            const h = g.holes.list[0];
            if (!h) continue;
            if (far < 0) {
              // 落点可能被掩体挡住，所以按黑洞的实际位置放敌人：离它 8 米（挑第一个空位）
              for (let a = 0; a < 16; a++) {
                const an = a / 16 * Math.PI * 2, wx = h.x + Math.sin(an) * 8, wz = h.z + Math.cos(an) * 8;
                if (g.world.nav.free(wx, wz)) { e2.pos.set(wx, h.y - 1.35, wz); e2.vel.set(0, 0, 0); e2.kb.set(0, 0, 0); break; }
              }
            }
            const d = Math.hypot(e2.pos.x - h.x, e2.pos.z - h.z);
            if (far < 0) far = d;
            near = Math.min(near, d); pulled = Math.max(pulled, h.who.length); stunned = stunned || e2.st.stunT > 0;
          }
          e2.takeDamage = td0;
          row.void = '离黑洞 ' + far.toFixed(1) + ' 米的敌人被吸到 ' + near.toFixed(1) + ' 米（吸住 ' + pulled + ' 个），眩晕=' + stunned + '，湮灭伤害 ' + dealt + '，全程 ' + n + ' 步';
        }
      }
      ch.ult = 100;
      const a = snap();
      g.input.hits.add('KeyQ'); g.step(1 / 30);
      for (let i = 0; i < 6; i++) g.step(1 / 30);
      const b = snap();
      row.ult = (ch.cls.ult ? ch.cls.ult.id : '无') + ':' + Object.keys(b).filter((x) => JSON.stringify(a[x]) !== JSON.stringify(b[x])).map((x) => x + '=' + b[x]).join(' ');
    } catch (err) { row.err = String(err && err.stack || err); }
    res.push(row);
  }
  return res;
});
for (const r of out) {
  console.log(`${r.id.padEnd(9)} 伤害=${String(r.dealt).padStart(4)} 弹药=${r.ammoUsed} 视线=${r.los}`);
  if (r.err) console.log('   错误: ' + r.err);
  if (r.hover) console.log('   喷气背包: ' + r.hover);
  if (r.rocket) console.log('   火箭推进: ' + r.rocket);
  if (r.spin) console.log('   旋转扫射: ' + r.spin);
  if (r.void) console.log('   坍缩奇点: ' + r.void);
  for (const a of r.ab || []) console.log('   ' + a);
  if (r.ult) console.log('   ' + r.ult);
}
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); }
// 任何一个职业施放技能时抛异常都算回归失败（否则异常被 catch 吞掉、测试照样 exit=0）
const bad = out.filter((r) => r.err);
if (bad.length) { console.log('有职业出错: ' + bad.map((r) => r.id).join(', ')); process.exit(1); }
