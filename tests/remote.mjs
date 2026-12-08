// 线上可玩性验证：node tests/remote.mjs <网址> [输出前缀]
// 用无头 Chrome 打开已部署的网址，走一遍：加载 → 菜单 → 开始 → 手动移动/瞄准/射击 → 技能 → 自动对战，并截图
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const url = process.argv[2];
const prefix = process.argv[3] || 'remote';
if (!url) { console.error('用法: node tests/remote.mjs <网址> [输出前缀]'); process.exit(1); }

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [], fails = [];
let main = null;
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
page.on('requestfailed', (r) => fails.push(r.url() + ' → ' + (r.failure() && r.failure().errorText)));
page.on('response', (r) => { if (r.request().resourceType() === 'document') main = { status: r.status(), type: r.headers()['content-type'], len: r.headers()['content-length'] }; });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
await mkdir(path.join(root, 'tests/out'), { recursive: true });

const t0 = Date.now();
await page.goto(url, { waitUntil: 'load', timeout: 60000 });
await page.waitForFunction('window.__ready === true', { timeout: 60000 });
const loadMs = Date.now() - t0;
await sleep(2500);
const boot = await page.evaluate(() => {
  const g = window.__game, gl = g.renderer.getContext();
  return {
    title: document.title, ready: window.__ready,
    webgl2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext,
    state: g.state, attract: g.attract, chars: g.chars.length, mode: g.mode && g.mode.id,
    hasSwitchClass: typeof g.switchClass === 'function',
    resources: performance.getEntriesByType('resource').map((e) => e.name),
    menuVisible: !document.getElementById('menu').classList.contains('hidden'),
    loadingHidden: document.getElementById('loading').classList.contains('hidden'),
  };
});
console.log('文档响应:', JSON.stringify(main), ' 加载耗时(ms):', loadMs);
console.log('启动状态:', JSON.stringify(boot));
await page.screenshot({ path: path.join(root, 'tests/out/' + prefix + '_menu.png') });

// 真实点击「开始战斗」，然后手动操控
const manual = await page.evaluate(() => {
  const g = window.__game;
  g.testMode = true;
  document.getElementById('startBtn').click();
  g.paused = true;
  const p = g.player, ch = p.ch, v = ch.pos.clone();
  g.input.keys.add('KeyW'); g.input.btn[0] = true;
  g.fastForward(2.5);
  const moved = +v.distanceTo(ch.pos).toFixed(2);
  g.input.keys.clear(); g.input.btn[0] = false;
  // 瞄准最近的敌人并开火
  let best = null, bd = 1e9;
  for (const c of g.chars) { if (!c.alive || c.team === ch.team) continue; const d = c.pos.distanceTo(ch.pos); if (d < bd) { bd = d; best = c; } }
  let dealt = 0;
  if (best) {
    const hp0 = best.hp, t = new (ch.pos.constructor)();
    g.input.btn[0] = true;
    for (let i = 0; i < 60; i++) {
      best.chest(t);
      const o = g.camera.position, dx = t.x - o.x, dy = t.y - o.y, dz = t.z - o.z;
      p.yaw = Math.atan2(dx, dz); p.pitch = Math.atan2(dy, Math.hypot(dx, dz));
      g.step(1 / 30);
    }
    g.input.btn[0] = false;
    dealt = Math.round(hp0 - best.hp);
  }
  // 技能与终极技能
  const cd0 = ch.abCd.slice();
  g.input.hits.add('ShiftLeft'); g.step(1 / 30); g.input.hits.add('KeyE'); g.step(1 / 30);
  ch.ult = 100; g.input.hits.add('KeyQ'); g.step(1 / 30);
  g.renderer.render(g.scene, g.camera);
  return { state: g.state, classId: ch.classId, moved, target: best && best.name, dist: +bd.toFixed(1), dealt, cd: ch.abCd.map((x) => +x.toFixed(1)), cd0, ultAfter: Math.round(ch.ult), alive: ch.alive, hp: Math.round(ch.hp) };
});
console.log('手动操控:', JSON.stringify(manual));
await page.screenshot({ path: path.join(root, 'tests/out/' + prefix + '_play.png') });

// 自动对战 30 秒
const auto = await page.evaluate(() => {
  const g = window.__game;
  g.autopilot(true);
  g.fastForward(30);
  g.renderer.render(g.scene, g.camera);
  const s = g.stats();
  return { time: s.time, score: s.score, alive: s.chars.filter((c) => c.alive).length, kills: s.chars.reduce((a, c) => a + c.k, 0), proj: s.proj, cols: s.cols };
});
console.log('自动对战:', JSON.stringify(auto));
await page.screenshot({ path: path.join(root, 'tests/out/' + prefix + '_auto.png') });

// 实时帧率（无头软件渲染，仅说明主循环在跑）
const fps = await page.evaluate(() => new Promise((res) => {
  const g = window.__game;
  g.paused = false;
  let n = 0; const t = performance.now();
  const tick = () => { n++; if (performance.now() - t < 3000) requestAnimationFrame(tick); else res(+(n / 3).toFixed(1)); };
  requestAnimationFrame(tick);
}));
console.log('实时帧率(软件渲染):', fps);
console.log('失败请求:', fails.length ? fails.join(' | ') : '无');
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 30).join('\n')); } else console.log('控制台: 无报错');
