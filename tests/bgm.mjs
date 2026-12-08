// 背景音乐与助攻音效：曲目能加载并播放、音乐音量可调、M 键开关、玩家拿到助攻时响助攻音
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 60000 });
const check = (name, ok, extra) => console.log((ok ? '✓ ' : '✗ ') + name + (extra !== undefined ? '  ' + JSON.stringify(extra) : ''));

// 一次真实的点击作为用户手势，启动音频
await page.mouse.click(640, 690);
// 软件渲染下主线程很忙，曲目加载要等一会儿：轮询到真正开始播放为止
await page.waitForFunction('(() => { const t = window.__game.audio.track; return !!t && t.currentTime > 0.3 && isFinite(t.duration); })()', { timeout: 30000 });
const a = await page.evaluate(() => {
  const au = window.__game.audio;
  return { ctx: au.ctx && au.ctx.state, hasTrack: !!au.track, paused: au.track && au.track.paused, t: au.track && +au.track.currentTime.toFixed(2), dur: au.track && +au.track.duration.toFixed(1), gain: au.bgm && +au.bgm.gain.value.toFixed(2), synth: au.useSynth, title: document.title, logo: document.querySelector('#menu .logo-main').textContent, top: document.querySelector('#menu .logo-top').textContent };
});
check('音频上下文已启动', a.ctx === 'running', a.ctx);
check('曲目已加载且在播放', a.hasTrack && a.paused === false && a.t > 0.3, { t: a.t, dur: a.dur, synth: a.synth });
check('标题为「植物大战僵尸：花园战争」', a.title === '植物大战僵尸：花园战争' && a.top === '植物大战僵尸' && a.logo === '花园战争', a.title);

// 音乐音量滑块（主菜单）
const b = await page.evaluate(async () => {
  const el = document.getElementById('mus');
  el.value = '0.2'; el.dispatchEvent(new Event('input', { bubbles: true }));
  await new Promise((r) => setTimeout(r, 100));
  const g = window.__game;
  const gain = +g.audio.bgm.gain.value.toFixed(2);
  const label = document.getElementById('musV').textContent;
  const saved = JSON.parse(localStorage.getItem(Object.keys(localStorage).find((k) => k.includes('settings')) || '') || '{}').music;
  // M 键开关
  g.input.onKey('KeyM');
  await new Promise((r) => setTimeout(r, 200));
  const off = g.audio.track.paused;
  g.input.onKey('KeyM');
  await new Promise((r) => setTimeout(r, 300));
  const on = !g.audio.track.paused;
  el.value = '0.5'; el.dispatchEvent(new Event('input', { bubbles: true }));
  return { gain, label, saved, off, on };
});
check('音乐音量滑块生效', b.gain === 0.21 && b.label === '20%' && b.saved === 0.2, b); // 增益 = 滑块值 × MUSIC_BOOST(1.06)
check('M 键可开关音乐', b.off === true && b.on === true);

// 助攻：玩家打伤敌人后队友补刀 → 玩家拿到助攻并响助攻音
const c = await page.evaluate(() => {
  const g = window.__game;
  window.__test.start({ mode: 'tdm', teamSize: 3, classId: 'puff' });
  for (const x of g.chars) if (x.brain) x.brain = null;
  g.paused = true; g.fastForward(1.6);
  const me = g.player.ch, mate = g.chars.find((x) => x.team === me.team && x !== me), foe = g.chars.find((x) => x.team !== me.team);
  const played = [];
  const orig = g.audio.play.bind(g.audio);
  g.audio.play = (n, ...rest) => { played.push(n); return orig(n, ...rest); };
  const before = me.assists || 0;
  foe.dmgBy = new Map([[me, g.time]]);
  g.onKill(mate, foe, {});
  const after = me.assists || 0;
  // 自己击杀不应算助攻
  foe.dmgBy = new Map([[me, g.time]]);
  g.onKill(me, foe, {});
  const self = me.assists || 0;
  g.audio.play = orig;
  return { before, after, self, played: played.join(',') };
});
check('玩家助攻计数 +1 并响助攻音', c.after === c.before + 1 && c.self === c.after && c.played.includes('assist'), c);

await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 20).join('\n')); }
