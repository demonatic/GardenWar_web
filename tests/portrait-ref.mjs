// 给生图模型做参考图：把每个职业的模型渲染成一张正面略侧的全身像（借用菜单里的职业预览渲染器）
// 用法：node tests/portrait-ref.mjs [职业 id,逗号分隔]   输出 tests/out/ref-<id>.png（1280×1280）
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ids = (process.argv[2] || 'puff,spike,lumen,shell,corn,office,chef,fire,wrestler,imp,boss').split(',');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  protocolTimeout: 600000,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720, deviceScaleFactor: 2 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await mkdir(path.join(root, 'tests/out'), { recursive: true });
for (const id of ids) {
  const box = await page.evaluate((id) => {
    const pv = window.__preview, c = pv.canvas;
    document.getElementById('menu').classList.add('hidden'); // 菜单里的自动渲染停掉，姿态完全由下面这次渲染决定
    if (c.parentElement !== document.body) document.body.appendChild(c);
    c.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:640px;z-index:999;background:radial-gradient(ellipse at 50% 70%,#3b4a3f,#141a16 72%)';
    pv.demo = false; // 只要站姿：关掉预览里的动作演示
    pv.show(id);
    pv.userYaw = -0.15;
    for (let i = 0; i < 90; i++) pv.frame(1 / 30, 0); // 让出场动画播完；time 固定为 0，朝向不随时间摆动
    pv.frame(0, 0);
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }, id);
  await page.screenshot({ path: path.join(root, 'tests/out/ref-' + id + '.png'), clip: { x: box.x, y: box.y, width: box.w, height: box.h } });
}
await browser.close();
console.log(logs.join('\n') || 'no console output');