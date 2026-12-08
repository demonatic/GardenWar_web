// 截图工具：node tests/shot.mjs <输出前缀> '<视角数组JSON>'
// 视角格式 [x,y,z, tx,ty,tz, fov]，页面里依次调用 window.__view(...) 渲染后截图
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const prefix = process.argv[2] || 'view';
const views = JSON.parse(process.argv[3] || '[]');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  // GPU=1：用真实显卡渲染（默认是软件渲染 SwiftShader）
  args: process.env.GPU ? ['--no-sandbox', '--ignore-gpu-blocklist', '--window-size=1280,720'] : ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));
const tG = Date.now();
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
console.log('页面加载', ((Date.now() - tG) / 1000).toFixed(1) + 's');
// 等游戏初始化完成（云的密度场要在加载时烘焙，软件渲染下要好几秒）
const t0 = Date.now();
for (;;) {
  const ok = await page.evaluate(() => typeof window.__view === 'function' && window.__ready === true);
  if (ok || Date.now() - t0 > 240000) break;
  await new Promise((r) => setTimeout(r, 250));
}
console.log(JSON.stringify(await page.evaluate(() => window.__ready)), ((Date.now() - t0) / 1000).toFixed(1) + 's');
console.log(await page.evaluate(() => { const g = window.__game, gl = g.renderer.getContext(), x = gl.getExtension('WEBGL_debug_renderer_info'), c = g.world.skyU.uCloudCube.value; return (x ? gl.getParameter(x.UNMASKED_RENDERER_WEBGL) : '?') + ' | 体积云 ' + (c ? c.userData.size + '² ×6 面，烘焙 ' + c.userData.ms.toFixed(0) + ' ms' : '未烘焙'); }));
// 默认隐藏所有 DOM 覆盖层，只看 3D 画面；SHOWUI=1 时保留
if (!process.env.SHOWUI) await page.evaluate(() => { for (const id of ['menu', 'pause', 'end', 'hud', 'lockhint', 'loading']) { const el = document.getElementById(id); if (el) el.classList.add('hidden'); } });
// EVAL='<js 表达式>'：截图前在页面里执行（调参、切换调试视图用），可用 window.__game
if (process.env.EVAL) console.log('EVAL ->', JSON.stringify(await page.evaluate(process.env.EVAL)));
await mkdir(path.join(root, 'tests/out'), { recursive: true });
for (let i = 0; i < views.length; i++) {
  await page.evaluate((v) => window.__view(...v), views[i]);
  await page.screenshot({ path: path.join(root, 'tests/out/' + prefix + i + '.png') });
}
await browser.close();
console.log(logs.join('\n'));
