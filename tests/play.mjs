// 自动对战测试：无头浏览器里开一局，由电脑代打，快进并输出每段时间的状态快照
// 用法：node tests/play.mjs [mode=tdm] [总秒数=60] [难度=normal] [截图前缀]
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const mode = process.argv[2] || 'tdm';
const total = +(process.argv[3] || 60);
const difficulty = process.argv[4] || 'normal';
const prefix = process.argv[5] || 'play';
const teamSize = +(process.argv[6] || 5);
const cls = process.argv[7] || 'puff';
const chunk = +(process.env.CHUNK || 10);
const shots = process.env.NOSHOT ? 0 : 1;

const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 60000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });

await page.evaluate((cfg) => { const g = window.__game; window.__test.start(cfg); g.autopilot(true); g.paused = true; }, { mode, difficulty, teamSize, classId: cls });
let last = null;
for (let t = 0; t < total; t += chunk) {
  const s = await page.evaluate((sec) => {
    const g = window.__game;
    g.fastForward(sec);
    g.renderer.render(g.scene, g.camera);
    return g.stats();
  }, chunk);
  last = s;
  const alive = { plants: 0, zombies: 0 };
  for (const c of s.chars) if (c.alive) alive[c.t]++;
  console.log(`t=${String(s.time).padStart(6)}  score=${JSON.stringify(s.score)}  alive=P${alive.plants}/Z${alive.zombies}  proj=${s.proj} zones=${s.zones} dep=${s.deploy} cols=${s.cols}` +
    (s.tree !== null ? `  tree=${s.tree} wave=${s.wave} queue=${s.queue}` : '') + (s.over ? `  OVER winner=${s.winner}` : ''));
  if (shots) await page.screenshot({ path: path.join(root, 'tests/out/' + prefix + (t / chunk) + '.png') });
  if (s.over) break;
}
if (last) {
  console.log('--- 角色 ---');
  for (const c of last.chars) console.log(`${c.t.padEnd(8)} ${c.c.padEnd(9)} ${c.n.padEnd(4)} K${c.k} D${c.d} dmg${c.dmg} hp${c.hp} @(${c.x},${c.z})`);
}
await browser.close();
if (logs.length) { console.log('--- 控制台 ---'); console.log(logs.slice(0, 40).join('\n')); }
