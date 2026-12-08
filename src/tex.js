// 贴图：assets/tex 下的 1K 无缝贴图由打包脚本以 data URL 内联进单文件（不依赖外部图片）。
// 启动时先解码成 THREE.Texture；解码失败时 TEX 为空，world.js 会退回程序化画布贴图。
import * as THREE from 'three';
import grass from '../assets/tex/tex_grass.jpg';
import paver from '../assets/tex/tex_paver.jpg';
import asphalt from '../assets/tex/tex_asphalt.jpg';
import wood from '../assets/tex/tex_wood.jpg';
import roof from '../assets/tex/tex_roof.jpg';
import hedge from '../assets/tex/tex_hedge.jpg';
import brick from '../assets/tex/tex_brick.jpg';
import sky from '../assets/tex/tex_sky.jpg';
import bark from '../assets/tex/tex_bark.jpg';
import moon from '../assets/tex/tex_moon.jpg';

const URLS = { grass, paver, asphalt, wood, roof, hedge, brick, sky, bark };

/** 名称 → THREE.Texture（镜像重复：边缘镜像相接，贴图本身不必严格无缝） */
export const TEX = {};
/** 名称 → 贴图的平均色（线性空间），用来把贴图的整体色调校正到游戏配色 */
export const AVG = {};
/** 名称 → 32×32 的平均亮度表（线性空间），用来把贴图上不同取样区域的明暗拉齐 */
export const LUM = {};
/** 名称 → 法线贴图（由贴图自身的明暗生成：亮处凸、暗处凹），让表面在阳光下有真实的凹凸受光 */
export const NRM = {};

// 每张贴图生成法线图用的 [分辨率, 强度]。砖、木、瓦、地砖这类有明确结构的用 1K，草地 / 树篱 / 沥青用 512
const NRM_CFG = { grass: [512, 3.0], paver: [1024, 3.2], asphalt: [512, 2.4], wood: [1024, 3.0], roof: [1024, 3.2], hedge: [512, 3.2], brick: [1024, 3.2], bark: [1024, 3.6] };

/**
 * 由贴图的明暗生成法线贴图：高度场取线性亮度，Sobel 求梯度后归一化成法线，写进画布纹理。
 * 采样按镜像重复展开，与颜色贴图的 MirroredRepeatWrapping 一致，接缝处不会出现错误的棱。
 */
function normalFromImage(img, size, strength) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, size, size);
  const d = x.getImageData(0, 0, size, size).data;
  const N = size * size, h = new Float32Array(N);
  for (let i = 0; i < N; i++) {
    const R = srgb(d[i * 4] / 255), G = srgb(d[i * 4 + 1] / 255), B = srgb(d[i * 4 + 2] / 255);
    h[i] = 0.2126 * R + 0.7152 * G + 0.0722 * B;
  }
  // 镜像重复的取样下标表（i、j 各多算一行列，省掉循环里的取模）
  const P = size * 2, mi = new Int32Array(size + 2), mj = new Int32Array(size + 2);
  for (let i = -1; i <= size; i++) { const t = ((i % P) + P) % P; mi[i + 1] = t < size ? t : P - 1 - t; mj[i + 1] = mi[i + 1]; }
  const out = x.createImageData(size, size), o = out.data;
  for (let j = 0; j < size; j++) {
    const r0 = mj[j] * size, r1 = mj[j + 1] * size, r2 = mj[j + 2] * size;
    for (let i = 0; i < size; i++) {
      const a = mi[i], b = mi[i + 1], e = mi[i + 2];
      const dx = (h[r0 + e] + 2 * h[r1 + e] + h[r2 + e]) - (h[r0 + a] + 2 * h[r1 + a] + h[r2 + a]);
      const dy = (h[r2 + a] + 2 * h[r2 + b] + h[r2 + e]) - (h[r0 + a] + 2 * h[r0 + b] + h[r0 + e]);
      // 画布的 y 向下、uv 的 v 向上，所以 y 方向的梯度取正号（OpenGL 约定的法线贴图）
      const nx = -dx * strength, ny = dy * strength, l = 1 / Math.hypot(nx, ny, 1);
      const k = (j * size + i) * 4;
      o[k] = (nx * l * 0.5 + 0.5) * 255; o[k + 1] = (ny * l * 0.5 + 0.5) * 255; o[k + 2] = (l * 0.5 + 0.5) * 255; o[k + 3] = 255;
    }
  }
  x.putImageData(out, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.MirroredRepeatWrapping;
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 8;
  return t;
}

const GRID = 32;
const srgb = (v) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));

/** 贴图上一块区域（按镜像重复展开）的平均亮度 */
export function cropLum(name, u0, v0, su, sv) {
  const L = LUM[name];
  if (!L) return 0;
  const G = GRID, P = G * 2;
  const mir = (i) => { const t = ((i % P) + P) % P; return t < G ? t : P - 1 - t; };
  let s = 0, n = 0;
  for (let j = Math.floor(v0 * G); j < Math.ceil((v0 + sv) * G); j++) {
    for (let i = Math.floor(u0 * G); i < Math.ceil((u0 + su) * G); i++) { s += L[mir(j) * G + mir(i)]; n++; }
  }
  return n ? s / n : 0;
}

/** 把一张图片（或画布）登记为贴图：取平均色与亮度表、生成可平铺的颜色贴图，再按需生成法线图 */
function register(name, img, cfg) {
  // 缩到 32×32：既取整张贴图的平均色，也留一张亮度表
  const c = document.createElement('canvas');
  c.width = c.height = GRID;
  const x = c.getContext('2d', { willReadFrequently: true });
  x.drawImage(img, 0, 0, GRID, GRID);
  const d = x.getImageData(0, 0, GRID, GRID).data;
  const N = GRID * GRID, lum = new Float32Array(N);
  let r = 0, g = 0, b = 0;
  for (let i = 0; i < N; i++) {
    const R = srgb(d[i * 4] / 255), G = srgb(d[i * 4 + 1] / 255), B = srgb(d[i * 4 + 2] / 255);
    lum[i] = 0.2126 * R + 0.7152 * G + 0.0722 * B;
    r += R; g += G; b += B;
  }
  AVG[name] = new THREE.Color().setRGB(r / N, g / N, b / N);
  LUM[name] = lum;
  const t = new THREE.Texture(img);
  t.wrapS = t.wrapT = THREE.MirroredRepeatWrapping;
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  t.needsUpdate = true;
  TEX[name] = t;
  if (cfg) NRM[name] = normalFromImage(img, cfg[0], cfg[1]);
}

/** 喷泉用的釉面瓷砖：程序化画一张 6×6 的小方砖（砖面亮、砖缝浅灰、每块砖深浅略有差异、釉面中间略鼓），
 *  再走和照片贴图一样的流程（平均色、亮度表、法线图）。贴图本身是中性灰，砖色由顶点色决定。 */
function makeCeramic() {
  const S = 512, N = 6, cell = S / N, gap = cell * 0.075;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const x = c.getContext('2d');
  x.fillStyle = '#a9a9a4'; x.fillRect(0, 0, S, S); // 砖缝
  let seed = 20240607;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let j = 0; j < N; j++) {
    for (let i = 0; i < N; i++) {
      const v = 214 + Math.floor(rnd() * 34), px = i * cell + gap / 2, py = j * cell + gap / 2, w = cell - gap;
      const g = x.createRadialGradient(px + w / 2, py + w / 2, w * 0.1, px + w / 2, py + w / 2, w * 0.74);
      g.addColorStop(0, `rgb(${v},${v},${v})`);
      g.addColorStop(0.8, `rgb(${v - 10},${v - 10},${v - 10})`);
      g.addColorStop(1, `rgb(${v - 34},${v - 34},${v - 34})`); // 釉往砖边流，边缘略暗：法线图上就是一圈圆润的倒角
      x.fillStyle = g;
      x.beginPath();
      if (x.roundRect) x.roundRect(px, py, w, w, w * 0.07); else x.rect(px, py, w, w);
      x.fill();
    }
  }
  register('ceramic', c, [512, 2.4]);
}

/** 沙袋用的编织布：经纬纱线一上一下平纹交织（32 根纱线一个循环），中性灰，色调由顶点色决定；
 *  纱线粗细、亮度逐根略有差异，再撒一层细碎的噪点。走和照片贴图一样的流程（平均色、亮度表、法线图） */
function makeBurlap() {
  const S = 512, N = 32, cell = S / N;
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const x = c.getContext('2d');
  const img = x.createImageData(S, S), d = img.data;
  let seed = 90217;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const warp = [], weft = [];
  for (let i = 0; i < N; i++) { warp.push(0.84 + rnd() * 0.22); weft.push(0.84 + rnd() * 0.22); }
  for (let py = 0; py < S; py++) {
    for (let px = 0; px < S; px++) {
      const i = Math.floor(px / cell), j = Math.floor(py / cell);
      const fx = (px - i * cell) / cell - 0.5, fy = (py - j * cell) / cell - 0.5;
      const over = (i + j) % 2 === 0; // 这一格是经线（竖）压在上面，还是纬线（横）压在上面
      const across = over ? fx : fy, along = over ? fy : fx;
      const a = Math.max(0, 1 - Math.pow(Math.abs(across) / 0.5, 2.2)); // 纱线截面的弧度
      const b = 1 - 0.45 * Math.pow(Math.abs(along) * 2, 2.6);           // 两端钻到另一根纱线下面
      const v = (118 + 122 * Math.sqrt(a) * b) * (over ? warp[i] : weft[j]) * (0.95 + rnd() * 0.1);
      const k = (py * S + px) * 4;
      d[k] = d[k + 1] = d[k + 2] = Math.min(255, v); d[k + 3] = 255;
    }
  }
  x.putImageData(img, 0, 0);
  register('burlap', c, [512, 2.2]);
}

// ---------- 房车、向日葵、坚果墙用的程序化贴图 ----------
const mkCanvas = (w, h) => { const c = document.createElement('canvas'); c.width = w; c.height = h; return c; };
const lcg = (seed) => () => ((seed = (seed * 16807) % 2147483647) / 2147483647);

/**
 * 由高度图（画布，亮 = 高）生成法线贴图。坡度按「贴图一次重复对应的实际尺寸」换算，
 * 所以纹理不是正方形、或者贴图被拉得很长时，凹凸不会被拉长。
 * wrap：'mirror'（默认，与颜色贴图一致的镜像重复）或 'repeat'（首尾相接）
 */
function normalFromHeight(hc, tileU, tileV, depth, wrap = 'mirror') {
  const W = hc.width, H = hc.height;
  const d = hc.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const h = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) h[i] = d[i * 4] / 255;
  const rep = wrap === 'repeat';
  const mi = new Int32Array(W + 2), mj = new Int32Array(H + 2);
  for (let i = -1; i <= W; i++) { const t = ((i % (W * 2)) + W * 2) % (W * 2); mi[i + 1] = rep ? ((i % W) + W) % W : (t < W ? t : W * 2 - 1 - t); }
  for (let j = -1; j <= H; j++) { const t = ((j % (H * 2)) + H * 2) % (H * 2); mj[j + 1] = rep ? ((j % H) + H) % H : (t < H ? t : H * 2 - 1 - t); }
  const out = new ImageData(W, H), o = out.data;
  const kx = depth * W / tileU / 8, ky = depth * H / tileV / 8; // 高度图的落差（米）换算成每个像素的坡度
  for (let j = 0; j < H; j++) {
    const r0 = mj[j] * W, r1 = mj[j + 1] * W, r2 = mj[j + 2] * W;
    for (let i = 0; i < W; i++) {
      const a = mi[i], b = mi[i + 1], e = mi[i + 2];
      const dx = (h[r0 + e] + 2 * h[r1 + e] + h[r2 + e]) - (h[r0 + a] + 2 * h[r1 + a] + h[r2 + a]);
      const dy = (h[r2 + a] + 2 * h[r2 + b] + h[r2 + e]) - (h[r0 + a] + 2 * h[r0 + b] + h[r0 + e]);
      // 画布的 y 向下、uv 的 v 向上，所以 y 方向的梯度取正号（OpenGL 约定的法线贴图）
      const nx = -dx * kx, ny = dy * ky, l = 1 / Math.hypot(nx, ny, 1), k = (j * W + i) * 4;
      o[k] = (nx * l * 0.5 + 0.5) * 255; o[k + 1] = (ny * l * 0.5 + 0.5) * 255; o[k + 2] = (l * 0.5 + 0.5) * 255; o[k + 3] = 255;
    }
  }
  const c = mkCanvas(W, H);
  c.getContext('2d').putImageData(out, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = rep ? THREE.RepeatWrapping : THREE.MirroredRepeatWrapping;
  t.colorSpace = THREE.NoColorSpace;
  t.anisotropy = 8;
  return t;
}

/** 同 register，但法线贴图由单独的高度图生成（颜色里的污渍、条纹不会被当成凹凸）。
 *  o.tile = [宽, 高]：贴图一次重复对应的米数；o.depth：高度图的落差（米）；o.wrap：'mirror'（默认）或 'repeat' */
function registerH(name, color, height, o) {
  register(name, color, null);
  if (o.wrap === 'repeat') { TEX[name].wrapS = TEX[name].wrapT = THREE.RepeatWrapping; }
  NRM[name] = normalFromHeight(height, o.tile[0], o.tile[1], o.depth, o.wrap || 'mirror');
}

const rgba = (v, a) => 'rgba(' + v + ',' + v + ',' + v + ',' + a + ')';

/** 房车车厢的漆面：亮白的胶衣板上横向的搭接缝、沿缝一排铆钉、错开的竖向板缝，缝下面挂着雨水冲出的灰褐色水渍。
 *  颜色贴图是中性灰（色调由顶点色决定），凹凸来自单独的高度图。贴图一次重复对应 1.52 米见方（与 world.js 里登记的密度一致） */
function makeRvPanel() {
  const S = 1024, ROW = 256, c = mkCanvas(S, S), x = c.getContext('2d'), hc = mkCanvas(S, S), h = hc.getContext('2d', { willReadFrequently: true });
  const rnd = lcg(77123);
  x.fillStyle = '#ededed'; x.fillRect(0, 0, S, S);
  h.fillStyle = '#808080'; h.fillRect(0, 0, S, S);
  for (let i = 0; i < 110; i++) { // 喷涂不匀、晒褪：很大块的明暗色差
    const px = rnd() * S, py = rnd() * S, r = 50 + rnd() * 170, v = rnd() < 0.5 ? 255 : 120, a = 0.015 + rnd() * 0.022;
    const g = x.createRadialGradient(px, py, 0, px, py, r);
    g.addColorStop(0, rgba(v, a)); g.addColorStop(1, rgba(v, 0));
    x.fillStyle = g; x.fillRect(px - r, py - r, r * 2, r * 2);
  }
  for (let row = 0; row < 4; row++) {
    const y0 = row * ROW;
    // 每块板略微鼓起：板缝处低、板中间高，倒影在板缝处会断开
    const pg = h.createLinearGradient(0, y0, 0, y0 + ROW);
    pg.addColorStop(0, '#6e6e6e'); pg.addColorStop(0.08, '#858585'); pg.addColorStop(0.5, '#8c8c8c'); pg.addColorStop(0.92, '#858585'); pg.addColorStop(1, '#6e6e6e');
    h.fillStyle = pg; h.fillRect(0, y0, S, ROW);
    // 竖向的板缝（上下两排错开）
    const jx = Math.floor(rnd() * S);
    x.fillStyle = 'rgba(40,36,30,0.42)'; x.fillRect(jx, y0, 2, ROW);
    x.fillStyle = 'rgba(255,255,255,0.35)'; x.fillRect(jx + 2, y0, 1, ROW);
    const jg = h.createLinearGradient(jx - 4, 0, jx + 6, 0);
    jg.addColorStop(0, '#808080'); jg.addColorStop(0.4, '#3c3c3c'); jg.addColorStop(0.6, '#3c3c3c'); jg.addColorStop(1, '#808080');
    h.fillStyle = jg; h.fillRect(jx - 4, y0, 10, ROW);
    // 雨水从板缝往下淌出的水渍：长短、宽窄、深浅不一
    for (let i = 0; i < 46; i++) {
      const sx = rnd() * S, len = 26 + rnd() * rnd() * 210, w = 2 + rnd() * 9, a = 0.035 + rnd() * 0.1;
      const g = x.createLinearGradient(0, y0, 0, y0 + len);
      g.addColorStop(0, 'rgba(74,62,48,' + a + ')'); g.addColorStop(1, 'rgba(74,62,48,0)');
      x.fillStyle = g; x.fillRect(sx, y0, w, len);
    }
    // 横向的搭接缝：缝本身是一道暗线，下面压着的那块板的上缘受光发亮
    x.fillStyle = 'rgba(34,30,26,0.6)'; x.fillRect(0, y0 - 1.5, S, 3);
    x.fillStyle = 'rgba(255,255,255,0.5)'; x.fillRect(0, y0 + 1.5, S, 1.5);
    const sg = h.createLinearGradient(0, y0 - 5, 0, y0 + 5);
    sg.addColorStop(0, '#808080'); sg.addColorStop(0.35, '#2a2a2a'); sg.addColorStop(0.65, '#2a2a2a'); sg.addColorStop(1, '#808080');
    h.fillStyle = sg; h.fillRect(0, y0 - 5, S, 10);
    // 沿缝的铆钉
    for (let px = 17; px < S; px += 34) {
      x.fillStyle = 'rgba(30,26,22,0.3)'; x.beginPath(); x.arc(px, y0 + 6.5, 3.1, 0, 6.2832); x.fill();
      x.fillStyle = 'rgba(255,255,255,0.55)'; x.beginPath(); x.arc(px, y0 + 5.5, 1.7, 0, 6.2832); x.fill();
      const rg = h.createRadialGradient(px, y0 + 6, 0, px, y0 + 6, 4.6);
      rg.addColorStop(0, '#f4f4f4'); rg.addColorStop(0.55, '#b8b8b8'); rg.addColorStop(1, 'rgba(128,128,128,0)');
      h.fillStyle = rg; h.fillRect(px - 5, y0 + 1, 10, 10);
    }
  }
  // 橘皮纹与细小的颗粒
  const hd = h.getImageData(0, 0, S, S), d = hd.data, cd = x.getImageData(0, 0, S, S), e = cd.data;
  for (let i = 0; i < S * S; i++) {
    const n = (rnd() - 0.5) * 9, m = (rnd() - 0.5) * 6;
    d[i * 4] += n; d[i * 4 + 1] += n; d[i * 4 + 2] += n;
    e[i * 4] += m; e[i * 4 + 1] += m; e[i * 4 + 2] += m;
  }
  h.putImageData(hd, 0, 0); x.putImageData(cd, 0, 0);
  registerH('rvpanel', c, hc, { tile: [1.52, 1.52], depth: 0.003 });
}

/** 遮阳棚的篷布：细密的平纹帆布 + 顺着坡面的大褶皱 + 晒褪的色差。中性灰，条纹的颜色由顶点色决定 */
function makeAwning() {
  const S = 512, c = mkCanvas(S, S), x = c.getContext('2d', { willReadFrequently: true }), hc = mkCanvas(S, S), h = hc.getContext('2d', { willReadFrequently: true });
  const rnd = lcg(4411);
  x.fillStyle = '#e2e2e2'; x.fillRect(0, 0, S, S);
  h.fillStyle = '#808080'; h.fillRect(0, 0, S, S);
  for (let i = 0; i < 70; i++) {
    const px = rnd() * S, py = rnd() * S, r = 30 + rnd() * 110, v = rnd() < 0.5 ? 255 : 110, a = 0.03 + rnd() * 0.04;
    const g = x.createRadialGradient(px, py, 0, px, py, r);
    g.addColorStop(0, rgba(v, a)); g.addColorStop(1, rgba(v, 0));
    x.fillStyle = g; x.fillRect(px - r, py - r, r * 2, r * 2);
  }
  for (let i = 0; i < 9; i++) { // 顺着坡面（贴图的 v 方向）的褶皱
    const px = rnd() * S, w = 5 + rnd() * 12, a = 0.05 + rnd() * 0.07;
    const g = x.createLinearGradient(px - w, 0, px + w, 0);
    g.addColorStop(0, 'rgba(0,0,0,0)'); g.addColorStop(0.5, 'rgba(40,34,28,' + a + ')'); g.addColorStop(1, 'rgba(0,0,0,0)');
    x.fillStyle = g; x.fillRect(px - w, 0, w * 2, S);
    const hg = h.createLinearGradient(px - w, 0, px + w, 0);
    hg.addColorStop(0, 'rgba(128,128,128,0)'); hg.addColorStop(0.5, 'rgba(60,60,60,' + (a * 4) + ')'); hg.addColorStop(1, 'rgba(128,128,128,0)');
    h.fillStyle = hg; h.fillRect(px - w, 0, w * 2, S);
  }
  const cd = x.getImageData(0, 0, S, S), e = cd.data, hd = h.getImageData(0, 0, S, S), d = hd.data;
  for (let j = 0; j < S; j++) for (let i = 0; i < S; i++) { // 平纹：经纬线一上一下
    const k = (j * S + i) * 4, wv = ((i >> 1) + (j >> 1)) & 1 ? 5 : -5, n = (rnd() - 0.5) * 8;
    e[k] += wv + n; e[k + 1] += wv + n; e[k + 2] += wv + n;
    d[k] += wv * 2.2 + n; d[k + 1] += wv * 2.2 + n; d[k + 2] += wv * 2.2 + n;
  }
  x.putImageData(cd, 0, 0); h.putImageData(hd, 0, 0);
  registerH('awning', c, hc, { tile: [0.8, 0.8], depth: 0.0025 });
}

/** 亮着灯的车窗：暖黄的室内灯光、两片带褶的窗帘、顶上的帘头。每扇窗各自铺一张完整的贴图 */
function makeCurtain() {
  const S = 512, c = mkCanvas(S, S), x = c.getContext('2d');
  const g = x.createLinearGradient(0, 0, 0, S);
  g.addColorStop(0, '#fff0b8'); g.addColorStop(0.55, '#f8cc6a'); g.addColorStop(1, '#e9a444');
  x.fillStyle = g; x.fillRect(0, 0, S, S);
  const lg = x.createRadialGradient(S * 0.5, S * 0.34, 0, S * 0.5, S * 0.34, S * 0.42);
  lg.addColorStop(0, 'rgba(255,252,228,0.75)'); lg.addColorStop(1, 'rgba(255,252,228,0)');
  x.fillStyle = lg; x.fillRect(0, 0, S, S);
  const cw = S * 0.2;
  for (const side of [0, 1]) { // 窗帘：左右各一片，竖向的褶子
    const x0 = side ? S - cw : 0;
    for (let px = 0; px < cw; px++) {
      const u = px / cw, fold = 0.5 + 0.5 * Math.sin(u * Math.PI * 2 * 4.5 + side * 1.3), k = (0.72 + 0.28 * fold) * (0.82 + 0.18 * Math.min(1, (1 - u) * 6));
      x.fillStyle = 'rgb(' + Math.round(226 * k) + ',' + Math.round(150 * k) + ',' + Math.round(58 * k) + ')'; x.fillRect(x0 + px, 0, 1, S);
    }
    const sg = x.createLinearGradient(side ? x0 - 26 : x0 + cw, 0, side ? x0 : x0 + cw + 26, 0); // 窗帘内侧的影子
    sg.addColorStop(0, 'rgba(120,70,20,0)'); sg.addColorStop(1, 'rgba(120,70,20,0.28)');
    x.fillStyle = sg; x.fillRect(side ? x0 - 26 : x0 + cw, 0, 26, S);
  }
  // 帘头：上沿一道深色的布带，下缘是一排波浪
  x.fillStyle = '#b9702a'; x.fillRect(0, 0, S, S * 0.075);
  x.beginPath(); x.moveTo(0, S * 0.075);
  for (let i = 0; i < 8; i++) { const x0 = i * S / 8; x.quadraticCurveTo(x0 + S / 16, S * 0.15, x0 + S / 8, S * 0.075); }
  x.lineTo(S, 0); x.lineTo(0, 0); x.closePath(); x.fill();
  const wg = x.createLinearGradient(0, S * 0.93, 0, S); // 窗台
  wg.addColorStop(0, 'rgba(150,92,36,0)'); wg.addColorStop(1, 'rgba(150,92,36,0.6)');
  x.fillStyle = wg; x.fillRect(0, S * 0.93, S, S * 0.07);
  register('curtain', c, null);
}

/** 坚果墙的壳：像山核桃那样纵向的沟纹与小坑，沟里深褐、脊上浅黄褐，底部沾着泥、顶部收平。
 *  贴图绕坚果一圈（u 方向首尾相接），所以噪声在 u 方向按周期回绕 */
function makeWalnut() {
  const W = 1024, H = 512, c = mkCanvas(W, H), x = c.getContext('2d', { willReadFrequently: true }), hc = mkCanvas(W, H), h = hc.getContext('2d', { willReadFrequently: true });
  const col = x.createImageData(W, H), cd = col.data, hgt = h.createImageData(W, H), hd = hgt.data;
  // 周期值噪声：格点值预先算好，查表比逐点算哈希快得多
  const pnoise = (fu, fv, seed) => {
    const rnd = lcg(seed), tab = new Float32Array(fu * (fv + 1));
    for (let i = 0; i < tab.length; i++) tab[i] = rnd();
    return (u, v) => {
      const x0 = u * fu, y0 = v * fv, xi = Math.floor(x0), yi = Math.floor(y0), tx = x0 - xi, ty = y0 - yi;
      const sx = tx * tx * (3 - 2 * tx), sy = ty * ty * (3 - 2 * ty);
      const xa = ((xi % fu) + fu) % fu, xb = (xa + 1) % fu;
      const a = tab[yi * fu + xa], b = tab[yi * fu + xb], e = tab[(yi + 1) * fu + xa], f = tab[(yi + 1) * fu + xb];
      return a + (b - a) * sx + (e - a) * sy + (a - b - e + f) * sx * sy;
    };
  };
  const n1 = pnoise(18, 5, 1301), n2 = pnoise(40, 11, 5107), n3 = pnoise(6, 4, 9703), n4 = pnoise(9, 6, 3301), rnd = lcg(55231);
  const ss = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  for (let j = 0; j < H; j++) {
    const v = 1 - (j + 0.5) / H, pole = ss(0.02, 0.2, Math.min(v, 1 - v)), dirt = 1 - ss(0.02, 0.3, v), top = ss(0.9, 1, v) * 0.35;
    for (let i = 0; i < W; i++) {
      const u = (i + 0.5) / W;
      const w1 = 1 - Math.abs(2 * n1(u, v) - 1), w2 = 1 - Math.abs(2 * n2(u, v) - 1), lump = n3(u, v), hue = n4(u, v), fine = rnd();
      const hh = (0.5 * Math.pow(w1, 1.5) + 0.2 * Math.pow(w2, 1.3) + 0.3 * lump) * (0.2 + 0.8 * pole);
      const t = ss(0.18, 0.78, hh), red = (hue - 0.5) * 0.5; // t：0 = 沟底，1 = 脊背
      let r = 92 + (216 - 92) * t + red * 60 * t, g = 54 + (164 - 54) * t - red * 26, b = 26 + (98 - 26) * t - red * 20;
      const k = (0.66 + 0.34 * (1 - dirt)) * (0.93 + 0.14 * fine); // 底部沾泥发暗
      const k4 = (j * W + i) * 4;
      cd[k4] = r * k * (1 - top) + 196 * top; cd[k4 + 1] = g * k * (1 - top) + 164 * top; cd[k4 + 2] = b * k * (1 - top) + 120 * top; cd[k4 + 3] = 255;
      const hv = 30 + 215 * ss(0.1, 0.85, hh) + (fine - 0.5) * 10;
      hd[k4] = hd[k4 + 1] = hd[k4 + 2] = hv; hd[k4 + 3] = 255;
    }
  }
  x.putImageData(col, 0, 0); h.putImageData(hgt, 0, 0);
  for (let i = 0; i < 520; i++) { // 小坑
    const px = rnd() * W, py = (0.1 + 0.8 * rnd()) * H, r = 1.5 + rnd() * 3.5;
    for (const ox of [-W, 0, W]) {
      x.fillStyle = 'rgba(48,26,10,0.5)'; x.beginPath(); x.arc(px + ox, py, r, 0, 6.2832); x.fill();
      const g2 = h.createRadialGradient(px + ox, py, 0, px + ox, py, r * 1.3);
      g2.addColorStop(0, 'rgba(10,10,10,0.85)'); g2.addColorStop(1, 'rgba(10,10,10,0)');
      h.fillStyle = g2; h.beginPath(); h.arc(px + ox, py, r * 1.3, 0, 6.2832); h.fill();
    }
  }
  registerH('walnut', c, hc, { tile: [4.9, 2.45], depth: 0.014, wrap: 'repeat' });
}

/** 向日葵的花瓣：根部深、尖端浅的渐变，几条顺着花瓣走的纵脉。中性灰，颜色由顶点色决定。
 *  贴图坐标：u 横跨花瓣，v 从根部（0）到尖端（1）；画布上根部在下、尖端在上 */
function makePetal() {
  const W = 192, H = 512, c = mkCanvas(W, H), x = c.getContext('2d', { willReadFrequently: true }), hc = mkCanvas(W, H), h = hc.getContext('2d', { willReadFrequently: true });
  const rnd = lcg(31337);
  const g = x.createLinearGradient(0, H, 0, 0);
  g.addColorStop(0, '#b4b4b4'); g.addColorStop(0.3, '#d2d2d2'); g.addColorStop(0.75, '#eaeaea'); g.addColorStop(1, '#f4f4f4');
  x.fillStyle = g; x.fillRect(0, 0, W, H);
  h.fillStyle = '#808080'; h.fillRect(0, 0, W, H);
  for (let i = 0; i < 60; i++) { // 细碎的纵向条纹
    const px = rnd() * W, a = 0.04 + rnd() * 0.07;
    x.fillStyle = 'rgba(0,0,0,' + a + ')'; x.fillRect(px, 0, 1 + rnd() * 2, H);
  }
  for (let i = 0; i < 9; i++) { // 纵脉：两端向中线收拢；正中一条是折痕
    const px = W * (0.06 + 0.88 * (i + 0.5) / 9), mid = W / 2, a = mid + (px - mid) * 0.55, b = mid + (px - mid) * 0.7, bend = px + (mid - px) * 0.3;
    x.strokeStyle = 'rgba(0,0,0,' + (i === 4 ? 0.3 : 0.18) + ')'; x.lineWidth = i === 4 ? 3 : 2;
    x.beginPath(); x.moveTo(a, H); x.quadraticCurveTo(bend, H * 0.5, b, 0); x.stroke();
    h.strokeStyle = i === 4 ? '#3a3a3a' : '#b4b4b4'; h.lineWidth = i === 4 ? 5 : 3;
    h.beginPath(); h.moveTo(a, H); h.quadraticCurveTo(bend, H * 0.5, b, 0); h.stroke();
  }
  for (const [x0, x1] of [[0, W * 0.16], [W, W * 0.84]]) { // 两侧的瓣缘略微卷起
    const eg = h.createLinearGradient(x0, 0, x1, 0);
    eg.addColorStop(0, 'rgba(40,40,40,0.9)'); eg.addColorStop(1, 'rgba(40,40,40,0)');
    h.fillStyle = eg; h.fillRect(Math.min(x0, x1), 0, Math.abs(x1 - x0), H);
  }
  registerH('petal', c, hc, { tile: [0.13, 0.36], depth: 0.0016 });
}

/** 向日葵的叶片：浅色的主脉与侧脉、脉间略微鼓起、边缘略深。中性灰，颜色由顶点色决定。
 *  贴图坐标：u 横跨叶片，v 从叶柄（0）到叶尖（1）；画布上叶柄在下、叶尖在上 */
function makeLeaf() {
  const S = 512, c = mkCanvas(S, S), x = c.getContext('2d', { willReadFrequently: true }), hc = mkCanvas(S, S), h = hc.getContext('2d', { willReadFrequently: true });
  const rnd = lcg(8086);
  x.fillStyle = '#c4c4c4'; x.fillRect(0, 0, S, S);
  h.fillStyle = '#909090'; h.fillRect(0, 0, S, S);
  for (let i = 0; i < 80; i++) { // 叶肉的大块明暗
    const px = rnd() * S, py = rnd() * S, r = 20 + rnd() * 70, v = rnd() < 0.5 ? 255 : 90, a = 0.03 + rnd() * 0.05;
    const g = x.createRadialGradient(px, py, 0, px, py, r);
    g.addColorStop(0, rgba(v, a)); g.addColorStop(1, rgba(v, 0));
    x.fillStyle = g; x.fillRect(px - r, py - r, r * 2, r * 2);
  }
  for (let i = 0; i < 11; i++) { // 侧脉：从主脉斜向叶尖
    const y0 = S * (1 - 0.06 - i * 0.078), y1 = y0 - S * 0.3;
    for (const s of [-1, 1]) {
      const xe = S / 2 + s * S * 0.5;
      x.strokeStyle = 'rgba(255,255,255,0.34)'; x.lineWidth = 3; x.beginPath(); x.moveTo(S / 2, y0); x.quadraticCurveTo(S / 2 + s * S * 0.26, y0 - S * 0.1, xe, y1); x.stroke();
      h.strokeStyle = 'rgba(40,40,40,0.75)'; h.lineWidth = 4; h.beginPath(); h.moveTo(S / 2, y0); h.quadraticCurveTo(S / 2 + s * S * 0.26, y0 - S * 0.1, xe, y1); h.stroke();
      for (let k = 1; k < 4; k++) { // 细脉
        const t = k / 4, mx = S / 2 + s * S * 0.3 * t, my = y0 - S * 0.13 * t;
        x.strokeStyle = 'rgba(255,255,255,0.13)'; x.lineWidth = 1.5; x.beginPath(); x.moveTo(mx, my); x.lineTo(mx + s * S * 0.12, my + S * 0.1); x.stroke();
      }
    }
  }
  for (const [ctx, col, w] of [[x, 'rgba(255,255,255,0.6)', 9], [h, 'rgba(20,20,20,0.85)', 11]]) { // 主脉：叶柄处最粗
    ctx.strokeStyle = col; ctx.lineCap = 'round';
    for (let i = 0; i < 24; i++) { ctx.lineWidth = w * (1 - i / 26); ctx.beginPath(); ctx.moveTo(S / 2, S - i * S / 24); ctx.lineTo(S / 2, S - (i + 1) * S / 24); ctx.stroke(); }
  }
  const eg = x.createLinearGradient(0, 0, S, 0); // 叶缘略深
  eg.addColorStop(0, 'rgba(0,0,0,0.22)'); eg.addColorStop(0.14, 'rgba(0,0,0,0)'); eg.addColorStop(0.86, 'rgba(0,0,0,0)'); eg.addColorStop(1, 'rgba(0,0,0,0.22)');
  x.fillStyle = eg; x.fillRect(0, 0, S, S);
  const cd = x.getImageData(0, 0, S, S), e = cd.data, hd = h.getImageData(0, 0, S, S), d = hd.data;
  for (let i = 0; i < S * S; i++) { const n = (rnd() - 0.5) * 14; e[i * 4] += n; e[i * 4 + 1] += n; e[i * 4 + 2] += n; d[i * 4] += n; d[i * 4 + 1] += n; d[i * 4 + 2] += n; }
  x.putImageData(cd, 0, 0); h.putImageData(hd, 0, 0);
  registerH('leaf', c, hc, { tile: [0.36, 0.66], depth: 0.003 });
}

/** 向日葵的花盘：按黄金角螺旋排布的管状花——中心是还没开的深色花蕾，中间一圈开过的花是金褐色，
 *  外圈是深褐色的花托上缀着细小的橙黄小花。贴图坐标：以花盘中心为圆心的平面投影 */
function makeDisc() {
  const S = 512, R = 250, c = mkCanvas(S, S), x = c.getContext('2d'), hc = mkCanvas(S, S), h = hc.getContext('2d', { willReadFrequently: true });
  const rnd = lcg(2718), N = 620, ga = 2.399963;
  x.fillStyle = '#2a170a'; x.fillRect(0, 0, S, S);
  h.fillStyle = '#202020'; h.fillRect(0, 0, S, S);
  for (let n = N - 1; n >= 0; n--) {
    const q = Math.sqrt((n + 0.5) / N), r = q * R, a = n * ga, px = S / 2 + Math.cos(a) * r, py = S / 2 + Math.sin(a) * r, rs = R / Math.sqrt(N) * (0.86 + rnd() * 0.26);
    let cr, cg, cb;
    if (q < 0.3) { cr = 54 + rnd() * 18; cg = 38 + rnd() * 12; cb = 16 + rnd() * 8; }          // 中心：没开的花蕾
    else if (q < 0.63) { cr = 138 + rnd() * 46; cg = 90 + rnd() * 28; cb = 38 + rnd() * 16; } // 中圈：开过的花
    else { cr = 80 + rnd() * 22; cg = 46 + rnd() * 14; cb = 22 + rnd() * 8; }                 // 外圈：花托
    x.fillStyle = 'rgb(' + (cr | 0) + ',' + (cg | 0) + ',' + (cb | 0) + ')';
    x.beginPath(); x.arc(px, py, rs, 0, 6.2832); x.fill();
    x.fillStyle = 'rgba(255,236,190,0.2)'; x.beginPath(); x.arc(px - rs * 0.25, py - rs * 0.3, rs * 0.5, 0, 6.2832); x.fill(); // 每粒花左上角受光
    if (q > 0.6 && q < 0.96) { x.fillStyle = 'rgb(' + ((222 + rnd() * 30) | 0) + ',' + ((140 + rnd() * 40) | 0) + ',' + ((30 + rnd() * 20) | 0) + ')'; x.beginPath(); x.arc(px, py, rs * 0.36, 0, 6.2832); x.fill(); }
    const g = h.createRadialGradient(px, py, 0, px, py, rs * 1.08);
    g.addColorStop(0, '#f2f2f2'); g.addColorStop(0.7, '#b0b0b0'); g.addColorStop(1, '#202020');
    h.fillStyle = g; h.beginPath(); h.arc(px, py, rs * 1.08, 0, 6.2832); h.fill();
  }
  registerH('disc', c, hc, { tile: [0.56, 0.56], depth: 0.005 });
}

/** 向日葵的茎：顺着茎走的纤维棱纹与细小的绒毛。中性灰，颜色由顶点色决定；u 绕茎一圈（首尾相接），v 顺着茎 */
function makeStem() {
  const S = 256, c = mkCanvas(S, S), x = c.getContext('2d'), hc = mkCanvas(S, S), h = hc.getContext('2d');
  const rnd = lcg(1618), hash = (a, s) => { const v = Math.sin(a * 127.1 + s * 311.7) * 43758.5453; return v - Math.floor(v); };
  for (let i = 0; i < S; i++) {
    const a = hash(i, 1.7), b = hash(Math.floor(i / 3), 4.2), k = (150 + a * 50 + b * 36) | 0, hv = (70 + a * 110 + b * 60) | 0;
    x.fillStyle = 'rgb(' + k + ',' + k + ',' + k + ')'; x.fillRect(i, 0, 1, S);
    h.fillStyle = 'rgb(' + hv + ',' + hv + ',' + hv + ')'; h.fillRect(i, 0, 1, S);
  }
  for (let i = 0; i < 260; i++) { // 顺着茎的细纤维
    const px = rnd() * S, py = rnd() * S, len = 20 + rnd() * 90, v = rnd() < 0.5 ? 255 : 40;
    x.fillStyle = rgba(v, 0.06 + rnd() * 0.1); x.fillRect(px, py, 1, len);
  }
  for (let i = 0; i < 700; i++) { x.fillStyle = 'rgba(255,255,255,0.3)'; x.fillRect(rnd() * S, rnd() * S, 1, 2); } // 绒毛
  registerH('stem', c, hc, { tile: [0.43, 0.4], depth: 0.002, wrap: 'repeat' });
}

/** 轮胎：胎面是一块块错开的胶块（中间一道环向沟、两侧斜向的横沟），胎侧是几道环向的细棱。
 *  u 绕轮胎一圈重复多次，v 横跨轮胎截面（胎侧 → 胎面 → 胎侧） */
function makeTire() {
  const S = 512, c = mkCanvas(S, S), x = c.getContext('2d', { willReadFrequently: true }), hc = mkCanvas(S, S), h = hc.getContext('2d', { willReadFrequently: true });
  const rnd = lcg(90210), T0 = S * 0.36, T1 = S * 0.64;
  x.fillStyle = '#2c2c2e'; x.fillRect(0, 0, S, S);
  h.fillStyle = '#606060'; h.fillRect(0, 0, S, S);
  for (let y = 0; y < S; y++) { // 胎侧：环向的细棱
    if (Math.min(y, S - 1 - y) < T0) {
      const rib = (y % 9) < 3;
      x.fillStyle = rib ? 'rgba(0,0,0,0.3)' : 'rgba(255,255,255,0.05)'; x.fillRect(0, y, S, 1);
      h.fillStyle = rib ? '#484848' : '#707070'; h.fillRect(0, y, S, 1);
    }
  }
  x.fillStyle = '#3b3b3d'; x.fillRect(0, T0, S, T1 - T0); // 胎面：凸起的胶块
  h.fillStyle = '#c8c8c8'; h.fillRect(0, T0, S, T1 - T0);
  for (const [gx, gy0, gy1] of [[0, T0, S / 2], [S / 2, S / 2, T1], [S, T0, S / 2]]) { // 横沟：左右两排错开
    x.fillStyle = '#111112'; x.fillRect(gx - 26, gy0, 52, gy1 - gy0);
    h.fillStyle = '#181818'; h.fillRect(gx - 26, gy0, 52, gy1 - gy0);
  }
  x.fillStyle = '#111112'; x.fillRect(0, S / 2 - 7, S, 14); // 胎面中间的环向沟
  h.fillStyle = '#181818'; h.fillRect(0, S / 2 - 7, S, 14);
  for (let i = 0; i < 8; i++) { // 胶块上的刀槽
    const px = (i + 0.5) * S / 8;
    x.strokeStyle = 'rgba(0,0,0,0.55)'; x.lineWidth = 3; x.beginPath(); x.moveTo(px - 14, T0 + 8); x.lineTo(px + 14, S / 2 - 12); x.moveTo(px + 14, S / 2 + 12); x.lineTo(px - 14, T1 - 8); x.stroke();
    h.strokeStyle = '#505050'; h.lineWidth = 4; h.beginPath(); h.moveTo(px - 14, T0 + 8); h.lineTo(px + 14, S / 2 - 12); h.moveTo(px + 14, S / 2 + 12); h.lineTo(px - 14, T1 - 8); h.stroke();
  }
  const cd = x.getImageData(0, 0, S, S), e = cd.data;
  for (let i = 0; i < S * S; i++) { const n = (rnd() - 0.5) * 12; e[i * 4] += n + 3; e[i * 4 + 1] += n + 2; e[i * 4 + 2] += n; } // 浮尘
  x.putImageData(cd, 0, 0);
  registerH('tire', c, hc, { tile: [0.157, 0.72], depth: 0.007, wrap: 'repeat' });
}

/** onProgress（可选）：每解码完一张调用一次 (done, total)，返回 Promise 时等它——加载页借此让出一帧画进度 */
export async function loadTextures(onProgress) {
  const names = Object.keys(URLS);
  let done = 0;
  await Promise.all(names.map(async (name) => {
    const img = new Image();
    img.src = URLS[name];
    await img.decode();
    register(name, img, NRM_CFG[name]);
    done++;
    // 每 3 张让出一帧：9 张贴图各自生成法线图要几百毫秒，不让出的话进度条会从 0 直接跳到 100%
    if (onProgress && (done % 3 === 0 || done === names.length)) await onProgress(done, names.length);
  }));
  makeCeramic();
  makeBurlap();
  makeRvPanel();
  makeAwning();
  makeCurtain();
  makeWalnut();
  makePetal();
  makeLeaf();
  makeDisc();
  makeStem();
  makeTire();
  // 月面贴图（生图模型生成）：只给天空着色器采样一次，不平铺、不生成法线图
  try {
    const img = new Image();
    img.src = moon;
    await img.decode();
    const t = new THREE.Texture(img);
    t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    TEX.moon = t;
  } catch (err) { console.warn('月面贴图解码失败，夜晚没有月亮', err); }
}
