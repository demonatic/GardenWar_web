// 上下拼接对比图：node tests/stack.mjs <输出.png> <上.png> <下.png> [缩放=1] [间隔=6]
import puppeteer from 'puppeteer-core';
import path from 'node:path';
import { readFileSync, writeFileSync } from 'node:fs';
const [out, a, b, scaleArg, gapArg] = process.argv.slice(2);
const scale = Number(scaleArg || 1), gap = Number(gapArg || 6);
const browser = await puppeteer.launch({ executablePath: '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', headless: true, args: ['--no-sandbox'] });
const page = await browser.newPage();
const b64 = await page.evaluate(async (A, B, scale, gap) => {
  const load = async (s) => { const img = new Image(); img.src = 'data:image/png;base64,' + s; await img.decode(); return img; };
  const ia = await load(A), ib = await load(B);
  const w = Math.max(ia.naturalWidth, ib.naturalWidth) * scale, h = (ia.naturalHeight + ib.naturalHeight) * scale + gap;
  const c = document.createElement('canvas');
  c.width = Math.round(w); c.height = Math.round(h);
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, c.width, c.height);
  g.imageSmoothingEnabled = false;
  g.drawImage(ia, 0, 0, ia.naturalWidth * scale, ia.naturalHeight * scale);
  g.drawImage(ib, 0, ia.naturalHeight * scale + gap, ib.naturalWidth * scale, ib.naturalHeight * scale);
  return c.toDataURL('image/png').split(',')[1];
}, readFileSync(path.resolve(a)).toString('base64'), readFileSync(path.resolve(b)).toString('base64'), scale, gap);
writeFileSync(path.resolve(out), Buffer.from(b64, 'base64'));
console.log('wrote', out);
await browser.close();
