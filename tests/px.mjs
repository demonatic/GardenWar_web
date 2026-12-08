// 取色工具：node tests/px.mjs <png> x,y,r [x,y,r ...]
// 打印以 (x,y) 为中心、半径 r 的方形区域的平均 RGB（线性化后求均值再转回 sRGB），用来量化对比两次截图
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { readFileSync } from 'node:fs';
const [file, ...pts] = process.argv.slice(2);
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
// 空白页不能加载本地文件：把图片读成 data URL 再传进页面
const url = 'data:image/png;base64,' + readFileSync(path.resolve(file)).toString('base64');
const out = await page.evaluate(async (url, pts) => {
  const img = new Image();
  img.src = url;
  await img.decode();
  const c = document.createElement('canvas');
  c.width = img.naturalWidth; c.height = img.naturalHeight;
  const g = c.getContext('2d', { willReadFrequently: true });
  g.drawImage(img, 0, 0);
  const lin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
  const srgb = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
  return pts.map((p) => {
    const [x, y, r] = p.split(',').map(Number);
    const d = g.getImageData(x - r, y - r, 2 * r + 1, 2 * r + 1).data;
    let R = 0, G = 0, B = 0;
    for (let i = 0; i < d.length; i += 4) { R += lin(d[i]); G += lin(d[i + 1]); B += lin(d[i + 2]); }
    const n = d.length / 4;
    return [x, y, srgb(R / n), srgb(G / n), srgb(B / n)];
  });
}, url, pts);
for (const o of out) console.log('(' + o[0] + ',' + o[1] + ') -> (' + o[2] + ',' + o[3] + ',' + o[4] + ')');
await browser.close();