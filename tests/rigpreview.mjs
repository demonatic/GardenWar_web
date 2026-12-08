// 拍某个模型的预览图（借用菜单里的职业预览渲染器，不限于已注册的职业）
// 用法：node tests/rigpreview.mjs <模型 id> [镜头,逗号分隔] [--sheet]
//   镜头 = 朝向[~姿势][@放大倍数[:镜头中心高度]]；朝向 0 = 正面，90 = 右侧面，-90 = 左侧面，180 = 背面
//   姿势：walk 迈步、aim 抬枪瞄准、swing 挥击、dead 阵亡
//   例：node tests/rigpreview.mjs corn 0,90,35,180,0@2.6:1.56 --sheet
//   输出 tests/out/rig-<id>-<朝向>[-z<倍数>-y<高度>].png；加 --sheet 另出一张全身各视角的拼图 tests/out/rig-<id>-sheet.png
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { mkdir } from 'node:fs/promises';

const t0 = Date.now();
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const id = process.argv[2] || 'corn';
const sheet = process.argv.includes('--sheet');
const shots = (process.argv[3] || '0,90,35').split(',').map((s) => {
  const [yaw, rest] = s.split('@'), [zoom, cy] = (rest || '').split(':');
  const pose = /~(\w+)$/.exec(yaw); // 朝向后加 ~walk / ~aim / ~swing / ~dead 可以拍对应的姿势
  return { yaw: Number(yaw.replace(/~\w+$/, '')), pose: pose ? pose[1] : null, zoom: Number(zoom || 1), cy: cy ? Number(cy) : null };
});
const full = shots.filter((s) => s.zoom === 1 && s.cy === null && !s.pose); // 进拼图的是全身静止镜头
const browser = await puppeteer.launch({
  executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  headless: true,
  protocolTimeout: 600000,
  args: ['--no-sandbox', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist', '--window-size=1280,720'],
});
const page = await browser.newPage();
await page.setViewport({ width: sheet ? Math.max(1280, full.length * 640) : 1280, height: 720, deviceScaleFactor: 2 });
const logs = [];
page.on('console', (m) => { if (!/GPU stall|GL Driver/.test(m.text())) logs.push(m.type() + ': ' + m.text()); });
page.on('pageerror', (e) => logs.push('PAGEERROR: ' + (e.stack || e.message)));
// 单文件页面有 18 MB，机器忙的时候加载会超过两分钟：只等 DOM 就绪，真正的门槛是 __ready
await page.goto(pathToFileURL(path.join(root, 'dist/index.html')).href, { timeout: 600000, waitUntil: 'domcontentloaded' });
await page.waitForFunction('window.__ready === true', { timeout: 600000 });
console.error('[rigpreview] 页面就绪 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
await page.evaluate((n) => {
  window.__game.freeCam = true; // 停掉菜单背景的自动渲染，主线程留给预览
  if (!n) return;
  const s = document.createElement('canvas');
  s.id = 'sheet'; s.width = n * 1280; s.height = 1280;
  s.style.cssText = 'position:fixed;left:0;top:0;width:' + (n * 640) + 'px;height:640px;z-index:1000;display:none'; // 单独截图时藏起来，最后拍拼图才显示
  document.body.appendChild(s);
}, sheet ? full.length : 0);
await mkdir(path.join(root, 'tests/out'), { recursive: true });
let si = 0;
for (const { yaw, pose, zoom, cy } of shots) {
  const slot = sheet && zoom === 1 && cy === null && !pose ? si++ : -1; // 只有加 --sheet 时全身镜头才进拼图（否则拼图画布根本没建）
  const box = await page.evaluate((id, yaw, zoom, cy, slot, pose) => {
    const pv = window.__preview, c = pv.canvas;
    pv.demo = false; // 只要站姿：关掉预览里的动作演示
    document.getElementById('menu').classList.add('hidden'); // 菜单里的自动渲染停掉，姿态完全由下面这次渲染决定
    if (c.parentElement !== document.body) document.body.appendChild(c);
    c.style.cssText = 'position:fixed;left:0;top:0;width:640px;height:640px;z-index:999;background:radial-gradient(ellipse at 50% 70%,#3b4a3f,#141a16 72%)';
    pv.show(id);
    pv.userYaw = yaw * Math.PI / 180 - 0.5;
    pv.rig.spawnT = 1; // 跳过出场动画；time 固定为 0，朝向不随时间摆动
    if (!window.__pvBase) { // 基准镜头：站姿包围盒撑满画面（自己算，不跟着预览器的自动取景变），之后每个镜头都从它算
      pv.frame(0, 0);
      const t = Math.tan(pv.cam.fov * Math.PI / 360), sz = pv._sz;
      window.__pvBase = { dist: Math.max(sz.y * 1.16, Math.max(sz.x, sz.z) * 1.2 / pv.cam.aspect) / 2 / t, look: (pv._box.min.y + pv._box.max.y) / 2 };
    }
    pv.dist = window.__pvBase.dist / zoom; // 每个镜头都从基准值算，放大倍数不会累积到后面的镜头
    pv.look = cy !== null ? cy : window.__pvBase.look;
    pv.frame(0, 0);
    if (pose) { // 姿势：直接改骨架状态再渲染一次
      const st = { speed: 0, grounded: true, pitch: 0, dead: false, time: 0, stun: false };
      if (pose === 'walk') { pv.rig.phase = 0; for (let i = 0; i < 7; i++) pv.rig.update(1 / 30, { ...st, speed: 2.5 }); } // 迈步到最大幅度
      else if (pose === 'aim') pv.rig.update(0, { ...st, pitch: 0.5 });
      else if (pose === 'swing') { pv.rig.swing(); for (let i = 0; i < 6; i++) pv.rig.update(1 / 30, st); }
      else if (pose === 'dead') { for (let i = 0; i < 20; i++) pv.rig.update(1 / 30, { ...st, dead: true }); }
      pv.r.render(pv.scene, pv.cam);
    }
    if (slot >= 0) { // 预览画布是透明的（背景是 CSS），拼图里自己铺一层同样的渐变；画布一格 1280 像素
      const g = document.getElementById('sheet').getContext('2d'), x = slot * 1280;
      g.save();
      g.translate(x + 640, 896); g.scale(905, 543); // 椭圆渐变：中心 50% 70%，72% 处到底
      const gr = g.createRadialGradient(0, 0, 0, 0, 0, 1);
      gr.addColorStop(0, '#3b4a3f'); gr.addColorStop(0.72, '#141a16'); gr.addColorStop(1, '#141a16');
      g.fillStyle = gr; g.fillRect(-640 / 905, -896 / 543, 1280 / 905, 1280 / 543);
      g.restore();
      g.drawImage(c, x, 0, 1280, 1280);
    }
    const r = c.getBoundingClientRect();
    return { x: r.x, y: r.y, w: r.width, h: r.height };
  }, id, yaw, zoom, cy, slot, pose);
  const tag = (pose ? '-' + pose : '') + (zoom === 1 && cy === null ? '' : '-z' + zoom + (cy === null ? '' : '-y' + cy));
  await page.screenshot({ path: path.join(root, 'tests/out/rig-' + id + '-' + yaw + tag + '.png'), clip: { x: box.x, y: box.y, width: box.w, height: box.h } });
  console.error('[rigpreview] 朝向 ' + yaw + tag + ' ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
}
if (sheet) {
  const b = await page.evaluate(() => { const s = document.getElementById('sheet'); s.style.display = 'block'; const r = s.getBoundingClientRect(); return { x: r.x, y: r.y, w: r.width, h: r.height }; });
  await page.screenshot({ path: path.join(root, 'tests/out/rig-' + id + '-sheet.png'), clip: { x: b.x, y: b.y, width: b.w, height: b.h } });
  console.error('[rigpreview] 拼图 ' + ((Date.now() - t0) / 1000).toFixed(1) + 's');
}
await browser.close();
console.log(logs.join('\n') || 'no console output');
