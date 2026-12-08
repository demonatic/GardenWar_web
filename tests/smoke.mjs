// 无头浏览器冒烟测试：确认 dist/index.html 能用 file:// 直接打开并成功渲染 WebGL
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1280, height: 720 });
const logs = [];
page.on('console', (m) => logs.push(m.type() + ': ' + m.text()));
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + e.message));
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 120000 });
await page.waitForFunction('window.__ready === true', { timeout: 240000 });
await new Promise((r) => setTimeout(r, 800));
const info = await page.evaluate(() => {
  const g = window.__game, gl = g.renderer.getContext();
  return { ready: window.__ready, webgl2: typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext, state: g.state, attract: g.attract, chars: g.chars.length, mode: g.mode && g.mode.id, calls: g.renderer.info.render.calls };
});
await page.screenshot({ path: path.join(root, 'tests/out/smoke.png') });
await browser.close();
console.log(JSON.stringify(info));
console.log(logs.join('\n'));
