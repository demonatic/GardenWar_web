// 裁剪并最近邻放大截图：node tests/crop.mjs <输入.png> <输出.png> x0,y0,x1,y1 [倍数=3]
// 坐标是像素；用来把屋顶这类小区域放大到能逐像素看清条纹 / 混叠
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
const [file, out, rect, scaleArg] = process.argv.slice(2);
const [x0, y0, x1, y1] = rect.split(',').map(Number), scale = Number(scaleArg || 3);
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
const url = 'data:image/png;base64,' + readFileSync(path.resolve(file)).toString('base64');
const b64 = await page.evaluate(async (url, x0, y0, x1, y1, scale) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  const cw = Math.round((x1 - x0) * scale), chh = Math.round((y1 - y0) * scale);
  const c = document.createElement('canvas');
  c.width = cw; c.height = chh;
  const g = c.getContext('2d');
  g.imageSmoothingEnabled = false;
  g.drawImage(img, x0, y0, x1 - x0, y1 - y0, 0, 0, cw, chh);
  return c.toDataURL('image/png').split(',')[1];
}, url, x0, y0, x1, y1, scale);
writeFileSync(path.resolve(out), Buffer.from(b64, 'base64'));
console.log('wrote', out, (x1 - x0) * scale + 'x' + (y1 - y0) * scale);
await browser.close();
