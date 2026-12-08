// 阵亡面板「最近 20 秒伤害来源」检查：node tests/recap.mjs [成品 html 路径，默认 dist/index.html]
// 1) 精确数值：按时间点喂伤害，核对 20 秒窗口、分组、类型名、百分比，以及重生后收起
// 2) 真实对局：让电脑真的把玩家打伤、打死，核对面板合计 = 实际掉血量、来源都是敌人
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

// 页面内的读取工具（每次 evaluate 都要重新定义）
const DOM_FN = `() => {
    const el = document.getElementById('dmgrecap'), h = el.querySelector('.dr-h'), t = el.querySelector('.dr-lt');
    return {
      hidden: el.classList.contains('hidden'),
      head: h ? h.textContent : '', title: t ? t.textContent : '',
      life: [...el.querySelectorAll('.dr-ls>div')].map((d) => ({ label: d.childNodes[1].textContent, n: +d.querySelector('b').textContent })),
      rows: [...el.querySelectorAll('.dr')].map((r) => ({
        name: r.querySelector('.dr-t b').textContent, team: r.querySelector('.dr-t b').className,
        total: +r.querySelector('.dr-t em').childNodes[0].textContent, pct: r.querySelector('.dr-t em small').textContent,
        kinds: r.querySelector('.dr-s').textContent, bar: r.querySelector('.dr-b i').style.width,
      })),
    };
  }`;

// ---------- 1) 精确数值 ----------
const a = await page.evaluate(`(() => {
  const g = window.__game, P = g.player;
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  g.paused = true;
  const ch = P.ch, me = ch.team;
  const enemy = (id) => g.chars.find((c) => c.team !== me && c.classId === id);
  const office = enemy('office'), chef = enemy('chef'), fire = enemy('fire'), wrestler = enemy('wrestler');
  const shell = g.addBot('shell', 'zombies', { x: 0, z: 0 }), spike = g.addBot('spike', 'zombies', { x: 2, z: 0 });
  const big = () => { ch.maxHp = ch.hp = 1e6; ch.invuln = 0; };
  const hit = (amt, from, info) => ch.takeDamage(amt, from, info);
  const dom = ${DOM_FN};
  const out = { names: { office: office.name, chef: chef.name, fire: fire.name, wrestler: wrestler.name, shell: shell.name, spike: spike.name } };
  out.atStart = dom().hidden;
  big();
  g.time = 100;
  out.r1 = [hit(20, office, { kind: 'bolt' }), hit(30, fire, { kind: 'nail' })]; // 18、27：21 秒后应被排除
  g.time = 105;
  out.r2 = [hit(40, chef, { kind: 'explosion' }), hit(10, chef, { kind: 'laser' }), hit(20, shell, { kind: 'laser' })]; // 36、9、18
  g.time = 115;
  out.r3 = [hit(50, wrestler, { kind: 'dash' }), hit(10, wrestler, { kind: 'football' }), hit(10, office, { kind: 'burn', dot: true }), hit(10, spike, { kind: 'needle' }), hit(10, office, { kind: 'zone' })]; // 45、9、9、9、9
  g.time = 121; ch.hp = 5; ch.invuln = 0;
  out.kill = hit(10, wrestler, { kind: 'football' }); // 9：致命一击也计入
  out.alive = ch.alive;
  out.dom = dom();
  const by = document.createElement('div'); by.innerHTML = g.hud.deathBy; // 击倒文案存在选人界面的标题里（带队伍配色的标签），这里取纯文字
  out.deathBy = by.textContent;
  out.total = P.damageRecap().total;
  return out;
})()`);
const n = a.names, row = (name) => a.dom.rows.find((r) => r.name === name);
check('开局时面板隐藏', a.atStart === true);
check('实际扣血（玩家少受 10%）', JSON.stringify(a.r1) === '[18,27]' && JSON.stringify(a.r2) === '[36,9,18]' && JSON.stringify(a.r3) === '[45,9,9,9,9]' && a.kill === 9 && a.alive === false, [a.r1, a.r2, a.r3, a.kill]);
check('标题：最近 20 秒受到 153 点伤害', a.dom.head === '最近 20 秒受到153点伤害' && a.total === 153, [a.dom.head, a.total]);
check('21 秒前的两个来源被排除，剩 5 个来源、按伤害降序', a.dom.rows.length === 5 && a.dom.rows.map((r) => r.total).join(',') === '63,45,18,18,9', a.dom.rows.map((r) => r.name + ':' + r.total));
check('橄榄球：63 = 冲撞 45 + 橄榄球 18，41%', !!row(n.wrestler) && row(n.wrestler).total === 63 && row(n.wrestler).kinds === '冲撞 45 · 橄榄球 18' && row(n.wrestler).pct === '41%' && row(n.wrestler).bar === '41%', row(n.wrestler));
check('海盗船长：45 = 爆炸 36 + 无人机激光 9，29%', !!row(n.chef) && row(n.chef).total === 45 && row(n.chef).kinds === '爆炸 36 · 无人机激光 9' && row(n.chef).pct === '29%', row(n.chef));
check('香橼：18 = 橙色激光 18，12%', !!row(n.shell) && row(n.shell).total === 18 && row(n.shell).kinds === '橙色激光 18' && row(n.shell).pct === '12%', row(n.shell));
check('步兵僵尸：18 = 灼烧 9 + 范围伤害 9，12%', !!row(n.office) && row(n.office).total === 18 && row(n.office).kinds === '灼烧 9 · 范围伤害 9' && row(n.office).pct === '12%', row(n.office));
check('仙人掌：9 = 针刺狙击枪 9，6%', !!row(n.spike) && row(n.spike).total === 9 && row(n.spike).kinds === '针刺狙击枪 9' && row(n.spike).pct === '6%', row(n.spike));
check('来源名带队伍配色', a.dom.rows.every((r) => r.team === 'zombies'), a.dom.rows.map((r) => r.team));
check('击倒者与面板一致', a.deathBy === '你被 ' + n.wrestler + ' 击倒', a.deathBy);
check('面板顶部：这条命的战绩（这局没出手，全为 0）', JSON.stringify(a.dom.life.map((x) => x.n)) === '[0,0,0]' && a.dom.life.map((x) => x.label).join(',') === '造成伤害,击杀,助攻', a.dom.life);

// ---------- 1b) 重生后收起 / 20 秒窗口边界 ----------
const c = await page.evaluate(`(() => {
  const g = window.__game, P = g.player, ch = P.ch;
  const office = g.chars.find((c) => c.team !== ch.team && c.classId === 'office');
  const dom = ${DOM_FN};
  const out = {};
  const revive = () => { g.mode.spawn(ch); ch.maxHp = ch.hp = 1e6; ch.invuln = 0; g.step(1 / 60); };
  revive();
  out.afterRespawn = { hidden: dom().hidden, log: P.dmgLog.length, recapOn: g.hud.recapOn, alive: ch.alive };
  g.time = 200; ch.takeDamage(20, office, { kind: 'bolt' }); g.time = 220.5; ch.die(null);
  out.old = { hidden: dom().hidden, total: P.damageRecap().total, dom: dom(), by: (() => { const d = document.createElement('div'); d.innerHTML = g.hud.deathBy; return d.textContent; })() };
  revive(); g.time = 300; ch.takeDamage(20, office, { kind: 'bolt' }); g.time = 320; ch.die(null);
  out.edge = { hidden: dom().hidden, total: P.damageRecap().total, dom: dom() };
  revive(); g.time = 300; ch.takeDamage(20, office, { kind: 'bolt' }); g.time = 320.01; ch.die(null);
  out.over = { hidden: dom().hidden, total: P.damageRecap().total, dom: dom() };
  return out;
})()`);
check('重生后收起面板并清空记录', c.afterRespawn.hidden === true && c.afterRespawn.log === 0 && c.afterRespawn.recapOn === false && c.afterRespawn.alive === true, c.afterRespawn);
check('20.5 秒前的伤害不计入；窗口内没有伤害时面板只显示这条命的战绩', c.old.hidden === false && c.old.total === 0 && c.old.dom.head === '' && c.old.dom.rows.length === 0 && c.old.dom.life.length === 3 && c.old.by === '你倒下了', c.old);
check('正好 20 秒前的伤害计入', c.edge.hidden === false && c.edge.total === 18 && c.edge.dom.rows.length === 1 && c.edge.dom.rows[0].kinds === '诸葛连弩 18' && c.edge.dom.rows[0].pct === '100%', c.edge.dom);
check('20.01 秒前的伤害不计入；面板只显示这条命的战绩', c.over.hidden === false && c.over.total === 0 && c.over.dom.head === '' && c.over.dom.rows.length === 0 && c.over.dom.life.length === 3, c.over);

// ---------- 1c) 这条命的战绩：造成伤害 / 击杀 / 助攻 ----------
const d = await page.evaluate(`(() => {
  const g = window.__game, P = g.player;
  P.life.dmg = 999; P.life.kills = 9; P.life.assists = 9; // 上一条命留下的数，新的一局必须清掉
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  g.paused = true;
  const ch = P.ch, me = ch.team;
  const enemy = (id) => g.chars.find((c) => c.team !== me && c.classId === id);
  const office = enemy('office'), chef = enemy('chef'), wrestler = enemy('wrestler');
  const mate = g.chars.find((c) => c.team === me && c !== ch && c.addUlt && c.alive);
  const spike = g.addBot('spike', 'zombies', { x: 2, z: 0 }), shell = g.addBot('shell', 'zombies', { x: -2, z: 0 });
  const all = [ch, office, chef, wrestler, mate, spike, shell];
  for (const c of all) { c.maxHp = c.hp = 1e6; c.invuln = 0; }
  const dom = ${DOM_FN}, L = () => P.lifeStats(), T = g.time + 500;
  const out = { fresh: L(), alive: all.map((c) => c.alive), names: { shell: shell.name } };
  g.time = T;
  out.mateHit = office.takeDamage(30, mate, { kind: 'bolt' }); // 队友打的不算玩家的
  out.afterMate = L();
  out.hits = [office.takeDamage(20, ch, { kind: 'bolt' }), chef.takeDamage(35, ch, { kind: 'bolt' }), wrestler.takeDamage(12, ch, { kind: 'bolt' })];
  out.env = [wrestler.takeDamage(10, null, { kind: 'zone' }), wrestler.takeDamage(10, wrestler, { kind: 'explosion' })]; // 环境伤害、自己打自己都不算
  out.afterHits = L();
  office.hp = 1; office.takeDamage(50, mate, { kind: 'bolt' }); // 队友击倒玩家打过的敌人：助攻 +1
  out.afterAssist = { life: L(), alive: office.alive };
  g.time = T + 1;
  chef.hp = 1; out.k1 = chef.takeDamage(1, ch, { kind: 'bolt' }); // 玩家击倒：击杀 +1（自己击倒的不算助攻）
  wrestler.hp = 1; out.k2 = wrestler.takeDamage(1, ch, { kind: 'bolt' });
  out.afterKills = { life: L(), chefAlive: chef.alive, wrestlerAlive: wrestler.alive };
  g.time = T + 2; out.late = spike.takeDamage(5, ch, { kind: 'needle' });
  g.time = T + 11; spike.hp = 1; spike.takeDamage(50, mate, { kind: 'bolt' }); // 9 秒前打过的：过了 8 秒助攻窗口
  out.afterLate = { life: L(), alive: spike.alive };
  out.score = { dmg: ch.dmgDealt, kills: ch.kills, assists: ch.assists || 0 };
  g.time = T + 20; ch.hp = 1; ch.invuln = 0;
  out.kill = ch.takeDamage(10, shell, { kind: 'laser' }); // 致命一击 9 点
  out.dom = dom();
  const by = document.createElement('div'); by.innerHTML = g.hud.deathBy; // 击倒文案存在选人界面的标题里（带队伍配色的标签），这里取纯文字
  out.deathBy = by.textContent;
  g.mode.spawn(ch); ch.maxHp = ch.hp = 1e6; ch.invuln = 0; g.step(1 / 60);
  out.respawn = { life: L(), hidden: dom().hidden };
  return out;
})()`);
const life3 = (x) => JSON.stringify([x.dmg, x.kills, x.assists]);
check('1c 新的一局：战绩清零', d.alive.every(Boolean) && life3(d.fresh) === '[0,0,0]', [d.alive, d.fresh]);
check('1c 队友打的伤害不算玩家的', d.mateHit === 30 && life3(d.afterMate) === '[0,0,0]', [d.mateHit, d.afterMate]);
check('1c 玩家打出的伤害按实际扣血量累加（20+35+12=67），环境伤害与自己打自己不算', JSON.stringify(d.hits) === '[20,35,12]' && JSON.stringify(d.env) === '[10,10]' && life3(d.afterHits) === '[67,0,0]', [d.hits, d.env, d.afterHits]);
check('1c 队友击倒玩家打过的敌人：助攻 +1', d.afterAssist.alive === false && life3(d.afterAssist.life) === '[67,0,1]', d.afterAssist);
check('1c 玩家击倒两个敌人：击杀 +2，自己击倒的不算助攻', d.k1 === 1 && d.k2 === 1 && d.afterKills.chefAlive === false && d.afterKills.wrestlerAlive === false && life3(d.afterKills.life) === '[69,2,1]', [d.k1, d.k2, d.afterKills]);
check('1c 9 秒前打过的敌人被队友击倒：不算助攻，伤害照记', d.late === 5 && d.afterLate.alive === false && life3(d.afterLate.life) === '[74,2,1]', [d.late, d.afterLate]);
check('1c 这条命的战绩 = 计分板', life3(d.afterLate.life) === JSON.stringify([d.score.dmg, d.score.kills, d.score.assists]), [d.afterLate.life, d.score]);
check('1c 阵亡面板顶部显示 74 / 2 / 1，下面仍是受到的伤害', JSON.stringify(d.dom.life.map((x) => x.n)) === '[74,2,1]' && d.dom.life.map((x) => x.label).join(',') === '造成伤害,击杀,助攻' && d.dom.title === '本次你' && d.dom.hidden === false && d.dom.head === '最近 20 秒受到9点伤害' && d.dom.rows.length === 1 && d.deathBy === '你被 ' + d.names.shell + ' 击倒', [d.dom, d.deathBy]);
check('1c 重生后战绩清零、面板收起', life3(d.respawn.life) === '[0,0,0]' && d.respawn.hidden === true, d.respawn);

// ---------- 2) 真实对局 ----------
const b = await page.evaluate(`(() => {
  const g = window.__game, P = g.player;
  window.__test.start({ mode: 'tdm', teamSize: 5, classId: 'puff' });
  g.paused = true;
  const ch = P.ch, me = ch.team, dt = 1 / 60;
  ch.heal = () => {}; // 关掉治疗，掉血量才能和记录逐笔对上
  ch.maxHp = ch.hp = 1e6; ch.invuln = 0;
  P.auto = true; // 让电脑大脑替玩家打：这条命会有伤害、击杀、助攻
  const drops = [];
  let prev = ch.hp, steps = 0;
  while (drops.reduce((s, d) => s + d.a, 0) < 150 && steps < 60 * 45) {
    g.step(dt); steps++;
    if (ch.hp < prev) drops.push({ t: g.time, a: prev - ch.hp });
    prev = ch.hp; ch.lastHurt = g.time; // 顶住 8 秒回血计时
  }
  const now = g.time;
  const lost = drops.filter((d) => now - d.t <= 20).reduce((s, d) => s + d.a, 0);
  const out = { secs: +now.toFixed(1), hits: drops.length, lost, total: P.damageRecap().total, groups: P.damageRecap().list.length };
  // 让电脑真的把玩家打死
  ch.hp = 1; ch.invuln = 0;
  let s2 = 0;
  while (ch.alive && s2 < 60 * 40) { g.step(dt); s2++; ch.lastHurt = g.time; }
  out.killed = !ch.alive; out.killSecs = +(s2 / 60).toFixed(1);
  if (ch.alive) { const e = g.chars.find((c) => c.team !== me && c.alive); ch.invuln = 0; ch.takeDamage(50, e, { kind: 'explosion' }); out.forced = true; }
  // 面板在阵亡那一刻就渲染好了：汇总也取那一刻的（再走几帧的话，20 秒窗口边界上的记录可能刚好过期，两边对不上）
  const rec = P.damageRecap();
  out.life = P.lifeStats();
  out.tot = { dmg: ch.dmgDealt, kills: ch.kills, assists: ch.assists || 0 };
  for (let i = 0; i < 20; i++) g.step(dt); // 走几帧，阵亡镜头转起来
  out.rec = { total: rec.total, list: rec.list.map((s) => ({ name: s.who ? s.who.name : null, team: s.who ? s.who.team : null, total: s.total, kinds: [...s.kinds] })) };
  out.dom = (${DOM_FN})();
  out.deathBy = document.getElementById('pickTitle').textContent;
  out.killer = P.killer ? P.killer.name : null;
  out.me = me;
  return out;
})()`);
check('真实对局：电脑打出了伤害', b.hits >= 3 && b.lost > 0, { secs: b.secs, hits: b.hits, lost: b.lost });
check('真实对局：面板合计 = 20 秒内实际掉血量', b.total === b.lost && b.groups >= 1, { total: b.total, lost: b.lost, groups: b.groups });
check('真实对局：玩家被电脑打死', b.killed === true, { killed: b.killed, secs: b.killSecs, forced: !!b.forced });
check('真实对局：各行相加 = 合计', b.rec.list.reduce((s, r) => s + r.total, 0) === b.rec.total && b.dom.head === '最近 20 秒受到' + b.rec.total + '点伤害' && b.dom.hidden === false, [b.dom.head, b.rec.total]);
check('真实对局：每行内部各类型相加 = 该行合计', b.rec.list.every((r) => r.kinds.reduce((s, k) => s + k[1], 0) === r.total), b.rec.list.map((r) => r.name + ' ' + r.kinds.map((k) => k.join(' ')).join(' / ')));
check('真实对局：来源全是敌人', b.rec.list.length > 0 && b.rec.list.every((r) => r.team && r.team !== b.me), b.rec.list.map((r) => r.name + '(' + r.team + ')'));
check('真实对局：DOM 行与汇总一致', b.dom.rows.length === b.rec.list.length && b.dom.rows.every((r, i) => r.name === b.rec.list[i].name && r.total === b.rec.list[i].total && r.kinds === b.rec.list[i].kinds.slice().sort((x, y) => y[1] - x[1]).map((k) => k[0] + ' ' + k[1]).join(' · ')), b.dom.rows);
check('真实对局：击倒者在来源里', b.killer === null || b.rec.list.some((r) => r.name === b.killer), [b.killer, b.deathBy]);
check('真实对局：玩家自动战斗打出了伤害', b.life.dmg > 0, b.life);
check('真实对局：这条命的战绩 = 计分板（首条命）', b.life.dmg === b.tot.dmg && b.life.kills === b.tot.kills && b.life.assists === b.tot.assists, [b.life, b.tot]);
check('真实对局：面板顶部与阵亡瞬间一致', JSON.stringify(b.dom.life.map((x) => x.n)) === JSON.stringify([b.life.dmg, b.life.kills, b.life.assists]), b.dom.life);

await page.evaluate(() => { const g = window.__game; g.renderer.render(g.scene, g.camera); });
await page.screenshot({ path: path.join(root, 'tests/out/recap.png') });
await browser.close();
console.log(fails ? '有 ' + fails + ' 项未通过' : '全部通过');
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 40).join('\n')); }
process.exit(fails ? 1 : 0);