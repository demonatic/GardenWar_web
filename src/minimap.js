// 小地图底图：把静态场景从正上方渲染成一张俯视图（整个游戏只做一次）。
// 画面上方是 -z、左边是 -x，与界面里「世界坐标 → 小地图像素」的换算一致。
import * as THREE from 'three';
import { isHi } from './util.js';

// 俯视镜头离地 90 米：落在远级联阴影的覆盖范围（24–105 米）里，整张地图都由这一级阴影覆盖
const CAM_H = 90;
const _v2 = new THREE.Vector2(), _v4 = new THREE.Vector4();

/** sRGB 编码表：线性值 0–1 → 0–255 */
const SRGB = (() => {
  const t = new Uint8Array(4096);
  for (let i = 0; i < 4096; i++) { const c = i / 4095; t[i] = Math.round(255 * (c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055)); }
  return t;
})();
const enc = (v) => SRGB[v <= 0 ? 0 : v >= 1 ? 4095 : (v * 4095 + 0.5) | 0];

/**
 * 把场景从正上方渲染成一张 w×h 的图（画布），失败时返回 null。
 * 画质分两条路，都复用主画面已经编译好的着色器变体，不会另外编译一套：
 *   直出（低 / 中）：画到屏幕画布的一角再读回来——调用方紧接着会画主画面，这一角不会被看到；
 *   后处理（高 / 超高）：画进半浮点离屏目标，读回来后在这里做色调映射与 sRGB 编码。
 */
export function renderMapImage(game, w, h) {
  const r = game.renderer, scene = game.scene, world = game.world, b = world && world.bounds;
  if (!r || !scene || !world || !world.root || !b) return null;
  const hw = (b.maxX - b.minX) / 2, hh = (b.maxZ - b.minZ) / 2, cx = (b.maxX + b.minX) / 2, cz = (b.maxZ + b.minZ) / 2;
  // 正交相机：屋顶、树冠都落在自己的位置上，标记与底图不会错位
  const cam = new THREE.OrthographicCamera(-hw, hw, hh, -hh, 1, CAM_H + 110);
  // 透视相机只用来给级联阴影算矩阵：正交相机在 world.js 的 stabilizeCascades 里被直接跳过
  const proxy = new THREE.PerspectiveCamera(2 * Math.atan(hh / CAM_H) * 180 / Math.PI, hw / hh, 1, 200);
  for (const c of [cam, proxy]) {
    c.position.set(cx, CAM_H, cz);
    c.up.set(0, 0, -1);
    c.lookAt(cx, 0, cz);
    c.updateMatrixWorld();
  }
  const direct = !(game.post && isHi(game.settings.quality));
  const sun = world.sun, fog = scene.fog, pu = world.puddleU, qu = world.poolReflU;
  const fogD = fog ? fog.density : 0, pOn = pu ? pu.uReflOn.value : 0, qOn = qu ? qu.uPReflOn.value : 0;
  const prevRT = r.getRenderTarget(), prevVp = r.getViewport(_v4), prevNeeds = r.shadowMap.needsUpdate;
  // 只留静态场景与灯光：角色、特效、小雨、空气里的光柱与蝴蝶都先藏起来
  const hidden = [];
  for (const c of scene.children) if (c !== world.root && !c.isLight && c.visible) { c.visible = false; hidden.push(c); }
  // 草叶从 90 米高处看比像素还小，交给地面贴图；雾与两处水面倒影也先关掉（倒影贴图是按主镜头算的）
  const grassWas = world.grassShow ? world.grassShow(false) : true;
  if (fog) fog.density = 0;
  if (pu) pu.uReflOn.value = 0;
  if (qu) qu.uPReflOn.value = 0;
  let rt = null, rw = w, rh = h, px = null, hdr = null;
  try {
    if (sun && sun.castShadow && sun.shadow && sun.shadow.isSunLightShadow) sun.shadow.updateMatrices(sun, proxy);
    r.shadowMap.needsUpdate = true;
    if (direct) {
      const pr = r.getPixelRatio(), size = r.getDrawingBufferSize(_v2);
      rw = Math.max(1, Math.min(w, size.x)); rh = Math.max(1, Math.min(h, size.y)); // 画布比目标还小时按画布大小来
      r.setRenderTarget(null);
      r.setViewport(0, 0, rw / pr, rh / pr);
      r.render(scene, cam);
      const gl = r.getContext();
      px = new Uint8Array(rw * rh * 4);
      gl.readPixels(0, 0, rw, rh, gl.RGBA, gl.UNSIGNED_BYTE, px);
    } else {
      rt = new THREE.WebGLRenderTarget(w, h, { type: THREE.HalfFloatType, samples: 4 });
      r.setRenderTarget(rt);
      r.render(scene, cam);
      hdr = new Uint16Array(w * h * 4);
      r.readRenderTargetPixels(rt, 0, 0, w, h, hdr);
    }
  } finally {
    r.setViewport(prevVp.x, prevVp.y, prevVp.z, prevVp.w);
    r.setRenderTarget(prevRT);
    r.shadowMap.needsUpdate = prevNeeds;
    if (fog) fog.density = fogD;
    if (pu) pu.uReflOn.value = pOn;
    if (qu) qu.uPReflOn.value = qOn;
    if (world.grassShow) world.grassShow(grassWas);
    for (const c of hidden) c.visible = true;
    if (rt) rt.dispose();
  }
  // 读回来的像素自下而上（GL 原点在左下角），翻过来写进画布
  const c = document.createElement('canvas'), x = c.getContext('2d');
  c.width = rw; c.height = rh;
  const img = x.createImageData(rw, rh), d = img.data, row = rw * 4;
  if (hdr) {
    // 半浮点线性 HDR → Khronos PBR Neutral 色调映射（与渲染器一致）→ sRGB
    const f = THREE.DataUtils.fromHalfFloat, expo = r.toneMappingExposure;
    const START = 0.8 - 0.04, DESAT = 0.15;
    for (let y = 0; y < rh; y++) {
      let s = (rh - 1 - y) * row, o = y * row;
      for (let i = 0; i < row; i += 4, s += 4, o += 4) {
        let R = f(hdr[s]) * expo, G = f(hdr[s + 1]) * expo, B = f(hdr[s + 2]) * expo;
        const mn = Math.min(R, G, B), off = mn < 0.08 ? mn - 6.25 * mn * mn : 0.04;
        R -= off; G -= off; B -= off;
        const peak = Math.max(R, G, B);
        if (peak >= START) {
          const dd = 1 - START, np = 1 - dd * dd / (peak + dd - START), k = np / peak, g = 1 - 1 / (DESAT * (peak - np) + 1);
          R *= k; G *= k; B *= k; // 先压到新的峰值，再向灰色靠拢（高光去饱和）
          R += (np - R) * g; G += (np - G) * g; B += (np - B) * g;
        }
        d[o] = enc(R); d[o + 1] = enc(G); d[o + 2] = enc(B); d[o + 3] = 255;
      }
    }
  } else {
    for (let y = 0; y < rh; y++) d.set(px.subarray((rh - 1 - y) * row, (rh - y) * row), y * row);
  }
  x.putImageData(img, 0, 0);
  return c;
}
