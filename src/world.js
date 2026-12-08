// 地图「后院花园」：西侧是植物的房子与生命之树，东侧是僵尸的街道，中间是喷泉广场。
// 所有静态几何体按材质合批；碰撞体用 OBB / 圆柱表示，并生成寻路网格。
import * as THREE from 'three';
import { Sky } from 'three/addons/objects/Sky.js';
import { SunLight } from 'three/addons/lights/SunLight.js';
import { Batcher, G, cylGeo, torusGeo, compose, SUN_DIR, Part, MAT, RIM_K, boxUV } from './batch.js';
import { GlassBuilder, createGlassMaterial, createGreenhouseGlassMaterial, bakeGlassEnv } from './glass.js';
import { Colliders, overlaps } from './physics.js';
import { NavGrid } from './nav.js';
import { TAU, rand, pick, isHi } from './util.js';
import { TEX, AVG, NRM, cropLum } from './tex.js';
import { wrapMaterial, cloudPatch, CLOUD_U, GI_U, NOISE2_GLSL, POOL_SHADOW_U, AO_U, AO_RECT, LAMP_N, LAMP_U, FT_N, FT_GAIN, FT_U, LAN_N, LAN_U, PL_N, PL_R, PL_U, PV_N, PV_B, PV_R, PV_U, buildLightGrid } from './gi.js';
import { bakeCloud, isSoftwareGL, patchSky, NIGHT_HORIZON } from './sky.js';
import { PlanarReflection } from './reflect.js';
import { createAir } from './air.js';
import { createLife } from './life.js';
import { createNight, createCarLights } from './night.js';

const FLOWER_COLORS = [0xff5a5a, 0xffd84a, 0xff8fc7, 0xa77bff, 0xffffff, 0xff9a3c];

// 写进着色器 define 的数必须带小数点：GLSL ES 不做 int → float 的隐式转换，整数一旦和 float 相乘或混进 mix 就会编译失败
const glslF = (v) => (Number.isInteger(v) ? v.toFixed(1) : String(v));

function canvasTex(size, draw, rx = 1, ry = 1) {
  const c = document.createElement('canvas');
  c.width = c.height = size;
  draw(c.getContext('2d'), size);
  const t = new THREE.CanvasTexture(c);
  t.wrapS = t.wrapT = THREE.RepeatWrapping;
  t.repeat.set(rx, ry);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 8;
  return t;
}

/** 取一张贴图：优先用生图模型生成的贴图（assets/tex），没有时退回程序化画布贴图 */
function texOf(name, fallback, rx = 1, ry = 1) {
  const src = TEX[name];
  if (!src) return canvasTex(256, fallback, rx, ry);
  const t = src.clone();
  t.repeat.set(rx, ry);
  t.needsUpdate = true;
  return t;
}

/** 取一张法线贴图（重复次数与对应的颜色贴图一致） */
function nrmOf(name, rx = 1, ry = 1) {
  const src = NRM[name];
  if (!src) return null;
  const t = src.clone();
  t.repeat.set(rx, ry);
  t.needsUpdate = true;
  return t;
}

/** 树皮贴图每次重复对应的米数（普通树；大树在 bigTree 里临时调大） */
let BARK_TILE = 1.3;
/** 树皮用的圆柱面 UV：把几何体自带的 uv（绕一圈 0~1、沿轴 0~1）按贴图尺寸放大，树皮纹顺着轴向走；
 *  绕一圈取整数次重复，接缝落在背面；细枝上贴图整体缩小，纹理的宽高比不变。u0 / v0 是接上一段用的起点 */
function barkUV(geo, rAvg, len, u0 = 0, v0 = 0, ru = 0, sv = 0) {
  const g = geo.clone(), uv = g.attributes.uv, su = TAU * rAvg / BARK_TILE;
  if (!ru) ru = Math.max(1, Math.round(su)); // 绕一圈的重复次数：没指定就按平均半径取整
  if (!sv) sv = su / ru * len / BARK_TILE; // 沿轴向的重复次数
  for (let i = 0; i < uv.count; i++) uv.setXY(i, u0 + uv.getX(i) * ru, v0 + uv.getY(i) * sv);
  return g;
}
/**
 * 根颈（树根往外扩的那一段）和普通树树干用的旋转体：prof = [半径, 高度]，自下而上。树皮贴图绕一圈固定 ru 次；第 jRef 圈（与树干表面相交的那一圈）
 * 的贴图 v = vAt，往上下按 K × ∫ds/r（conf = true：格子跟着半径缩放）或 K × 弧长（conf = false）铺开——和接上的树干用同一套坐标，交界处看不出接缝
 */
function flareGeo(prof, seg, ru, vAt, jRef, K, conf) {
  const pts = prof.map(([r, y]) => new THREE.Vector2(r, y)), n = pts.length, g = new THREE.LatheGeometry(pts, seg), uv = g.attributes.uv, vj = new Array(n).fill(vAt);
  for (let j = jRef + 1; j < n; j++) vj[j] = vj[j - 1] + K * pts[j].distanceTo(pts[j - 1]) / (conf ? (pts[j].x + pts[j - 1].x) / 2 : 1);
  for (let j = jRef - 1; j >= 0; j--) vj[j] = vj[j + 1] - K * pts[j + 1].distanceTo(pts[j]) / (conf ? (pts[j].x + pts[j + 1].x) / 2 : 1);
  for (let i = 0; i <= seg; i++) for (let j = 0; j < n; j++) uv.setXY(i * n + j, uv.getX(i * n + j) * ru, vj[j]);
  return g;
}
/**
 * 根颈的剖面：半径 = 0.93 × 树干在该高度的半径 rt(y) +（底半径 Rb − 0.93 × rt(0)）× (1 − y / 顶)^p——越往下越粗，往上贴着树干并收进树干里，粗细连续过渡。
 * 返回自下而上的 [半径, 高度]、与树干表面相交的那一圈的下标 jRef 和它的高度 yc（两面相交成一个角度，不重合，不会闪烁）
 */
function flareProfile(rt, Rb, flTop, y0 = -0.05, p = 2.6, N = 12) {
  const rho = (y) => 0.93 * rt(y) + (Rb - 0.93 * rt(0)) * Math.pow(Math.max(0, 1 - y / flTop), p);
  let lo = 0, hi = flTop;
  for (let i = 0; i < 40; i++) { const mid = (lo + hi) / 2; if (rho(mid) > rt(mid)) lo = mid; else hi = mid; }
  const yc = (lo + hi) / 2, prof = [];
  for (let i = 0; i <= N; i++) { const y = y0 + (yc - y0) * i / N; prof.push([rho(y), y]); }
  prof.push([rho((yc + flTop) / 2), (yc + flTop) / 2], [rho(flTop), flTop]); // 交点以上收在树干里
  return { prof, jRef: N, yc };
}
/** 把贴图的整体色调校正到目标色：颜色 = 目标色 / 贴图平均色，贴图只保留明暗细节 */
function tintOf(hex, name) {
  const c = new THREE.Color(hex), a = AVG[name];
  return a ? new THREE.Color(c.r / a.r, c.g / a.g, c.b / a.b) : c;
}
function tintMat(mat, hex, name) {
  const a = AVG[name];
  if (!a) return;
  const c = new THREE.Color(hex);
  mat.color.setRGB(c.r / a.r, c.g / a.g, c.b / a.b);
}

// 地面贴图修整：贴图只提供「相对平均色的明暗比」，再压掉过亮的点、只保留一部分高频对比
// （草地贴图里的白雏菊与亮叶尖会把整片草地打得发灰发白）；大尺度上再叠一层明暗与色相变化，打散平铺重复感。
// uDetail：高频细节保留比例；uDetMax：单点亮度的上限；uMacro：大尺度明暗强度；uHue：亮处偏黄绿、暗处偏青绿的强度
const GROUND_GLSL = `
#ifdef USE_MAP
	// 材质颜色已经是「目标色 / 贴图平均色」，所以这里乘的是贴图本身：mix( 平均色, 贴图色, 细节比例 ) 等价于
	// 目标色 × mix( 1, 贴图色 / 平均色, 细节比例 )
	vec3 gTex = min( texture2D( map, vMapUv ).rgb, uAvg * uDetMax );
	vec3 gDet = mix( uAvg, gTex, uDetail );
	vec3 mac1 = texture2D( map, vMapUv * 0.047 + vec2( 0.31, 0.67 ) ).rgb;
	vec3 mac2 = texture2D( map, vMapUv * 0.0119 + vec2( 0.73, 0.19 ) ).rgb;
	float macL = dot( mac1, vec3( 0.2126, 0.7152, 0.0722 ) ) * 0.6 + dot( mac2, vec3( 0.2126, 0.7152, 0.0722 ) ) * 0.4;
	float macK = clamp( ( macL / uMacroAvg - 1.0 ) * uMacro, -0.5, 0.5 );
	diffuseColor.rgb *= gDet * ( 1.0 + macK ) * mix( vec3( 1.0 - uHue * 0.5, 1.0, 1.0 + uHue * 0.35 ), vec3( 1.0 + uHue * 0.5, 1.0, 1.0 - uHue * 0.7 ), macK + 0.5 );
#endif
#ifdef GRASS_NEAR
	// 草叶脚下：近处的地面压暗——看进草丛里是暗的，远处看到的才是叶尖的亮绿
	vec3 gNear = uNearK;
	#ifdef GRASS_SOIL
	{
		// 泥土：斑块状露土（与草叶的疏密共用同一张遮罩），边缘用细噪声打碎；草与土之间有一圈枯黄
		vec4 gSm = texture2D( uSoilMap, ( vGiPos.xz - uSoilMin ) * uSoilInv );
		float gFar = smoothstep( 10.0, 34.0, length( vViewPosition ) ); // 细碎的东西到远处淡出，免得闪烁
		float gN1 = vnoise2( vGiPos.xz * 2.3 ), gN2 = vnoise2( vGiPos.xz * 7.1 );
		float gEdge = ( gN1 * 0.30 + gN2 * 0.12 - 0.21 ) * ( 1.0 - gFar );
		float gSoil = smoothstep( 0.66, 0.84, gSm.r + gEdge );
		float gRim = smoothstep( 0.26, 0.66, gSm.r + gEdge ) * ( 1.0 - gSoil );
		// 泥土本身：干湿、深浅不一；草地贴图的明暗细节 + 细噪声当土粒
		float gGrain = mix( dot( gDet, vec3( 0.3333 ) ) / dot( uAvg, vec3( 0.3333 ) ), gN1 * 0.55 + gN2 * 0.45, 0.4 * ( 1.0 - gFar ) );
		vec3 gSoilC = mix( vec3( 0.115, 0.070, 0.040 ), vec3( 0.285, 0.185, 0.105 ), smoothstep( 0.12, 0.62, gSm.g ) ) * ( 0.80 + 0.40 * gGrain ); // 湿泥深、干土浅
		diffuseColor.rgb = mix( diffuseColor.rgb, diffuseColor.rgb * vec3( 1.30, 1.02, 0.50 ), gRim * 0.55 );
		diffuseColor.rgb = mix( diffuseColor.rgb, gSoilC, gSoil );
		gNear = mix( uNearK, vec3( 1.0 ), gSoil * 0.5 ); // 泥土只压一半
	}
	#endif
	diffuseColor.rgb *= mix( gNear, vec3( 1.0 ), smoothstep( uNearD.x, uNearD.y, length( vViewPosition ) ) );
#endif`;
function groundPatch(mat, name, o) {
  const a = AVG[name];
  if (!a) return;
  const lum = 0.2126 * a.r + 0.7152 * a.g + 0.0722 * a.b;
  mat.onBeforeCompile = (sh) => {
    sh.uniforms.uAvg = { value: a };
    sh.uniforms.uMacroAvg = { value: lum };
    sh.uniforms.uDetail = { value: o.detail };
    sh.uniforms.uDetMax = { value: o.max };
    sh.uniforms.uMacro = { value: o.macro };
    sh.uniforms.uHue = { value: o.hue || 0 };
    if (o.near) {
      // 草地：近处压暗（k = 近处保留的亮度，d = 从多远开始恢复、多远完全恢复）
      mat.defines = mat.defines || {};
      mat.defines.GRASS_NEAR = '';
      sh.uniforms.uNearK = { value: o.near.k };
      sh.uniforms.uNearD = { value: o.near.d };
    }
    if (o.soil) {
      mat.defines.GRASS_SOIL = ''; // 着色器里的泥土分支（调试 / A-B 测帧时可以关掉）
      // 草地：泥土遮罩（map = 遮罩贴图，min / inv = 世界坐标 → 贴图 uv）
      sh.uniforms.uSoilMap = { value: o.soil.map };
      sh.uniforms.uSoilMin = { value: o.soil.min };
      sh.uniforms.uSoilInv = { value: o.soil.inv };
    }
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uAvg;\nuniform float uMacroAvg;\nuniform float uDetail;\nuniform float uDetMax;\nuniform float uMacro;\nuniform float uHue;\nuniform vec3 uNearK;\nuniform vec2 uNearD;\nuniform sampler2D uSoilMap;\nuniform vec2 uSoilMin;\nuniform vec2 uSoilInv;\n#ifdef GRASS_NEAR\n' + NOISE2_GLSL + '\n#endif')
      .replace('#include <map_fragment>', GROUND_GLSL);
  };
  mat.customProgramCacheKey = () => 'ground';
  wrapMaterial(mat);
}
/**
 * 草地泥土遮罩（256×192，覆盖整张地图）：R = 露土程度（斑块状；铺装边缘被踩得多，更容易露土），G = 干湿变化。
 * 地面着色器按它把草地贴图换成泥土，草叶按它在同一个位置变稀、变矮——两边用同一张图，露土的地方草也真的少。
 */
function soilMask(hard) {
  const W = 256, H = 192, X0 = -46, X1 = 46, Z0 = -34, Z1 = 34, d = new Uint8Array(W * H * 4), n = new Float32Array(W * H), lawn = [];
  const fr = (v) => v - Math.floor(v);
  const hash = (x, y) => { let a = fr(x * 0.1031), b = fr(y * 0.1031), c = a; const k = a * (b + 33.33) + b * (c + 33.33) + c * (a + 33.33); a += k; b += k; c += k; return fr((a + b) * c); };
  const vn = (x, y) => {
    const ix = Math.floor(x), iy = Math.floor(y), fx = x - ix, fy = y - iy, ux = fx * fx * (3 - 2 * fx), uy = fy * fy * (3 - 2 * fy);
    const a = hash(ix, iy), b = hash(ix + 1, iy), c = hash(ix, iy + 1), e = hash(ix + 1, iy + 1), ab = a + (b - a) * ux, ce = c + (e - c) * ux;
    return ab + (ce - ab) * uy;
  };
  for (let j = 0; j < H; j++) {
    for (let i = 0; i < W; i++) {
      const x = X0 + (i + 0.5) / W * (X1 - X0), z = Z0 + (j + 0.5) / H * (Z1 - Z0);
      let v = vn(x * 0.17 + 3.1, z * 0.17 + 7.7) * 0.42 + vn(x * 0.46 + 11.3, z * 0.46 + 2.9) * 0.36 + vn(x * 1.31 + 5.5, z * 1.31 + 19.1) * 0.22;
      let edge = 0;
      for (let r = 1; r <= 3; r++) for (let a = 0; a < 8; a++) if (hard(x + Math.cos(a * 0.7854) * r * 0.36, z + Math.sin(a * 0.7854) * r * 0.36)) { edge = Math.max(edge, 1 - (r - 1) / 3); break; }
      v += edge * 0.17 * vn(x * 0.9 + 41.3, z * 0.9 + 23.9);
      n[j * W + i] = v;
      if (!hard(x, z)) lawn.push(v);
      d[(j * W + i) * 4 + 1] = Math.round(vn(x * 0.9 + 31.7, z * 0.9 + 17.3) * 255);
      d[(j * W + i) * 4 + 3] = 255;
    }
  }
  // 阈值取分位数：约三成草地进入过渡带（草逐渐变矮变稀、偏枯黄，过渡约 1 米宽）、约一成是成片的裸土（与噪声的具体分布无关）
  lawn.sort((a, b) => a - b);
  const t0 = lawn[Math.floor(lawn.length * 0.72)], t1 = lawn[Math.floor(lawn.length * 0.92)];
  for (let i = 0; i < W * H; i++) d[i * 4] = Math.round(Math.min(1, Math.max(0, (n[i] - t0) / (t1 - t0))) * 255);
  const tex = new THREE.DataTexture(d, W, H, THREE.RGBAFormat);
  tex.magFilter = tex.minFilter = THREE.LinearFilter;
  tex.needsUpdate = true;
  /** 世界坐标处的露土程度 0..1（双线性插值，与着色器里的采样一致）；arr 是要查的那份遮罩数据 */
  const sampler = (arr) => (x, z) => {
    const u = Math.min(W - 1.001, Math.max(0, (x - X0) / (X1 - X0) * W - 0.5)), v = Math.min(H - 1.001, Math.max(0, (z - Z0) / (Z1 - Z0) * H - 0.5));
    const i = Math.floor(u), j = Math.floor(v), fu = u - i, fv = v - j, o = (j * W + i) * 4;
    return ((arr[o] * (1 - fu) + arr[o + 4] * fu) * (1 - fv) + (arr[o + W * 4] * (1 - fu) + arr[o + W * 4 + 4] * fu) * fv) / 255;
  };
  const at = sampler(d);
  /** 留一份此刻的遮罩：之后再改写遮罩（压低露土等），仍按改动前的样子查值 */
  const freeze = () => sampler(d.slice());
  /** 追加露土（fn 返回 0..1，例如积水周围的湿泥）：就地改写遮罩并把土标成「湿」的；草叶摆放晚于它才读遮罩，两边保持一致 */
  const ring = (fn) => {
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const w = fn(X0 + (i + 0.5) / W * (X1 - X0), Z0 + (j + 0.5) / H * (Z1 - Z0)), o = (j * W + i) * 4;
        if (w <= 0) continue;
        d[o] = Math.max(d[o], Math.round(w * 255));
        d[o + 1] = Math.min(d[o + 1], Math.round(255 * (1 - 0.8 * w)));
      }
    }
    tex.needsUpdate = true;
  };
  /** 压低露土：fn(x, z, vn) 返回该处的上限 0..1（1 = 不动；vn 是与露土无关的噪声函数）。成片的裸土削成稀草，草还长、只是稀矮一些 */
  const cap = (fn) => {
    for (let j = 0; j < H; j++) {
      for (let i = 0; i < W; i++) {
        const x = X0 + (i + 0.5) / W * (X1 - X0), z = Z0 + (j + 0.5) / H * (Z1 - Z0), o = (j * W + i) * 4;
        const w = Math.round(fn(x, z, vn) * 255);
        if (w < d[o]) d[o] = w;
      }
    }
    tex.needsUpdate = true;
  };
  /** 在 (cx, cz) 周围露一片土：半径 r0 以内拉满，到 r1 渐隐为 0；只改露土程度，不改干湿 */
  const spot = (cx, cz, r0, r1) => {
    const i0 = Math.max(0, Math.floor((cx - r1 - X0) / (X1 - X0) * W)), i1 = Math.min(W - 1, Math.floor((cx + r1 - X0) / (X1 - X0) * W));
    const j0 = Math.max(0, Math.floor((cz - r1 - Z0) / (Z1 - Z0) * H)), j1 = Math.min(H - 1, Math.floor((cz + r1 - Z0) / (Z1 - Z0) * H));
    for (let j = j0; j <= j1; j++) {
      for (let i = i0; i <= i1; i++) {
        const dist = Math.hypot(X0 + (i + 0.5) / W * (X1 - X0) - cx, Z0 + (j + 0.5) / H * (Z1 - Z0) - cz);
        const t = Math.min(1, Math.max(0, (r1 - dist) / (r1 - r0))), o = (j * W + i) * 4;
        if (t > 0) d[o] = Math.max(d[o], Math.round(t * t * (3 - 2 * t) * 255));
      }
    }
    tex.needsUpdate = true;
  };
  return { tex, at, ring, cap, freeze, spot, X0, Z0, X1, Z1 };
}

function texGrass(g, s) {
  g.fillStyle = '#6cbf4a'; g.fillRect(0, 0, s, s);
  for (let i = 0; i < 8; i++) {
    g.fillStyle = i % 2 ? 'rgba(255,255,255,0.045)' : 'rgba(0,40,0,0.05)';
    g.fillRect(0, i * s / 8, s, s / 8);
  }
  let seed = 7;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 5200; i++) {
    const x = rnd() * s, y = rnd() * s, l = 2 + rnd() * 5;
    g.strokeStyle = rnd() < 0.5 ? 'rgba(40,110,30,0.30)' : 'rgba(160,225,110,0.30)';
    g.lineWidth = 1.2;
    g.beginPath(); g.moveTo(x, y); g.lineTo(x + (rnd() - 0.5) * 3, y - l); g.stroke();
  }
  for (let i = 0; i < 40; i++) {
    g.fillStyle = rnd() < 0.5 ? 'rgba(255,255,255,0.55)' : 'rgba(255,220,90,0.6)';
    g.beginPath(); g.arc(rnd() * s, rnd() * s, 1.4, 0, TAU); g.fill();
  }
}

function texPaver(g, s) {
  g.fillStyle = '#8f8878'; g.fillRect(0, 0, s, s);
  const rows = 4, cols = 4, h = s / rows, w = s / cols;
  let seed = 3;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let r = 0; r < rows; r++) {
    for (let c = -1; c <= cols; c++) {
      const x = c * w + (r % 2 ? w / 2 : 0);
      const v = 178 + Math.floor(rnd() * 34);
      g.fillStyle = 'rgb(' + v + ',' + (v - 6) + ',' + (v - 22) + ')';
      g.fillRect(x + 2, r * h + 2, w - 4, h - 4);
    }
  }
}

function texAsphalt(g, s) {
  g.fillStyle = '#4b4e54'; g.fillRect(0, 0, s, s);
  let seed = 11;
  const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  for (let i = 0; i < 6000; i++) {
    const v = 50 + Math.floor(rnd() * 60);
    g.fillStyle = 'rgba(' + v + ',' + v + ',' + (v + 6) + ',0.5)';
    g.fillRect(rnd() * s, rnd() * s, 2, 2);
  }
}

/**
 * 草叶簇贴图：一簇草叶画在透明底上（tall 为高草）。颜色通道预先与草地底色混合，
 * 这样 mipmap 缩小后边缘不会发黑，远处的草叶是逐渐淡出而不是变成黑点。
 */
function bladeTex(seed, tall) {
  const S = 256, base = [108, 191, 74];
  const c = document.createElement('canvas');
  c.width = c.height = S;
  const g = c.getContext('2d');
  let sd = seed;
  const rnd = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
  const n = tall ? 13 : 30;
  for (let i = 0; i < n; i++) {
    const x0 = S * (0.5 + (rnd() - 0.5) * (tall ? 0.4 : 0.66));
    const h = S * (tall ? 0.6 + rnd() * 0.38 : 0.34 + rnd() * 0.62);
    const w = S * (tall ? 0.024 + rnd() * 0.022 : 0.03 + rnd() * 0.034);
    const bend = (rnd() - 0.5) * S * (tall ? 0.3 : 0.44), lean = (x0 - S / 2) * 0.4;
    const tx = Math.min(S - 8, Math.max(8, x0 + bend + lean)), ty = S - h, v = rnd();
    const grd = g.createLinearGradient(0, S, 0, ty);
    grd.addColorStop(0, 'rgb(' + Math.round(30 + v * 16) + ',' + Math.round(84 + v * 22) + ',' + Math.round(28 + v * 12) + ')');
    grd.addColorStop(0.5, 'rgb(' + Math.round(66 + v * 28) + ',' + Math.round(146 + v * 32) + ',' + Math.round(48 + v * 20) + ')');
    grd.addColorStop(1, 'rgb(' + Math.round(122 + v * 42) + ',' + Math.round(194 + v * 32) + ',' + Math.round(80 + v * 26) + ')');
    g.fillStyle = grd;
    g.beginPath();
    g.moveTo(x0 - w / 2, S);
    g.quadraticCurveTo(x0 - w * 0.25 + bend * 0.3, S - h * 0.6, tx, ty);
    g.quadraticCurveTo(x0 + w * 0.25 + bend * 0.3, S - h * 0.6, x0 + w / 2, S);
    g.closePath();
    g.fill();
  }
  const img = g.getImageData(0, 0, S, S), d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3] / 255;
    d[i] = base[0] + (d[i] - base[0]) * a;
    d[i + 1] = base[1] + (d[i + 1] - base[1]) * a;
    d[i + 2] = base[2] + (d[i + 2] - base[2]) * a;
  }
  g.putImageData(img, 0, 0);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  t.anisotropy = 4;
  return t;
}

/** 一簇草叶的几何体：cards 张交叉面片，底边贴地（宽 1、高 1，由实例矩阵缩放） */
function clumpGeo(cards) {
  const pos = [], uv = [], nor = [], idx = [];
  for (let k = 0; k < cards; k++) {
    const a = (k / cards) * Math.PI, c = Math.cos(a) * 0.5, s = Math.sin(a) * 0.5, o = k * 4;
    pos.push(-c, 0, -s, c, 0, s, c, 1, s, -c, 1, -s);
    uv.push(0, 0, 1, 0, 1, 1, 0, 1);
    nor.push(0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0);
    idx.push(o, o + 1, o + 2, o, o + 2, o + 3);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/** 倒影通道里草叶的钳位高度（uniform）：渲染倒影那一遍时 = 水面高度，其余时候为 0（不钳） */
const GRASS_CLIP = { value: 0 };

/**
 * 草叶材质：透明裁切 + 随风摆动（越靠叶尖摆幅越大）。
 * 法线统一改成朝上：草叶像地面一样受光，与地面贴图的明暗一致，不会随面片朝向忽明忽暗。
 */
function grassMat(map, uTime) {
  const m = new THREE.MeshStandardMaterial({ map, alphaTest: 0.5, side: THREE.DoubleSide, roughness: 1, metalness: 0 });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.uniforms.uSunDirW = GI_U.uSunDirW;
    sh.uniforms.uClipY = GRASS_CLIP;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform float uClipY;\nvarying vec3 vCloudPos;\nvarying float vGrassH;')
      .replace('#include <project_vertex>', `
        vec4 mvPosition = vec4( transformed, 1.0 );
        #ifdef USE_INSTANCING
          mvPosition = instanceMatrix * mvPosition;
        #endif
        vCloudPos = mvPosition.xyz;
        vGrassH = uv.y;
        float gh = uv.y * uv.y;
        if ( uClipY > 0.0 ) {
          // 倒影通道：草叶根部在水面以下，原本会被斜近裁剪面逐片切开——几万片叶子跨过裁剪面，
          // 显卡裁剪它们比画它们还慢。这里把水面以下的顶点直接抬到水面以上：被抬起来的部分本来就不该出现在倒影里，画面不变。
          float yMin = uClipY + 0.002;
          if ( mvPosition.y < yMin ) {
            if ( uv.y > 0.5 ) {
              // 整片叶子都在水面以下（泳池水面比地面高，短草够不着）：塌到根部那个点上，不画
              mvPosition.xz = ( instanceMatrix * vec4( transformed.x, 0.0, transformed.z, 1.0 ) ).xz;
              gh = 0.0;
            }
            mvPosition.y = yMin;
          }
        }
        mvPosition.x += ( sin( uTime * 1.7 + mvPosition.x * 0.33 + mvPosition.z * 0.21 ) * 0.075 + sin( uTime * 3.1 + mvPosition.z * 0.9 + mvPosition.x * 0.4 ) * 0.03 ) * gh;
        mvPosition.z += cos( uTime * 1.4 + mvPosition.x * 0.25 - mvPosition.z * 0.31 ) * 0.055 * gh;
        mvPosition = modelViewMatrix * mvPosition;
        gl_Position = projectionMatrix * mvPosition;`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGrassH;\nuniform vec3 uSunDirW;\n' + NOISE2_GLSL)
      .replace('#include <color_fragment>', `#include <color_fragment>
        {
          // 草根处更暗（假的环境光遮蔽）、叶尖更亮；成片的草色有深浅与冷暖变化
          float gv = vnoise2( vCloudPos.xz * 0.19 );
          diffuseColor.rgb *= mix( 0.6, 1.08, smoothstep( 0.0, 0.7, vGrassH ) ) * mix( vec3( 0.84, 0.95, 0.86 ), vec3( 1.16, 1.06, 0.78 ), gv );
        }`)
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\n\tnormal = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );')
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        {
          // 逆光时草叶透光：朝太阳方向看过去，叶尖被照得发亮、偏黄绿（只作用于已经受光的草，带阴影与云影）
          vec3 gL = normalize( ( viewMatrix * vec4( uSunDirW, 0.0 ) ).xyz );
          float gBack = pow( saturate( dot( geometryViewDir, - gL ) ), 3.0 ) * vGrassH;
          reflectedLight.directDiffuse *= 1.0 + gBack * 1.5;
          reflectedLight.directDiffuse = mix( reflectedLight.directDiffuse, reflectedLight.directDiffuse * vec3( 1.2, 1.1, 0.6 ), gBack * 0.7 );
        }`);
    cloudPatch(sh); // 草叶的顶点着色器被改写过，拿不到全局 GI 补丁，云影单独接
  };
  m.customProgramCacheKey = () => 'grass';
  wrapMaterial(m);
  return m;
}
/** 草叶疏密参数（uniform）：x = 全密度半径（米），y = 距离倍率（倒影通道里放大 → 叶片更稀），z = 最远淡出距离，w = 叶宽倍率 */
const GRASS_LOD = { value: new THREE.Vector4(12, 1, 66, 1) };
/** 近处地面压暗后保留的亮度（看进草丛里是暗的）；树根泥土的材质也用这一组 */
const GRASS_NEAR_K = new THREE.Vector3(0.30, 0.36, 0.26);
/** 草叶法线里「叶片自身朝向」占的比例（其余朝上：与地面受光一致，不会随叶片朝向忽明忽暗） */
const GRASS_NRM = { value: 0.6 };

/**
 * 一片草叶的几何体：seg 段、收尖（2·seg+1 个顶点、2·seg-1 个三角形）。
 * position.x = 横向（-0.5 / 0.5），position.y = 沿叶片 0..1；朝向、弧度、宽窄都在顶点着色器里按实例属性算。
 */
function bladeGeo(seg) {
  const pos = [], uv = [], nor = [], idx = [];
  for (let i = 0; i < seg; i++) {
    const t = i / seg;
    pos.push(-0.5, t, 0, 0.5, t, 0);
    uv.push(0, t, 1, t);
    nor.push(0, 1, 0, 0, 1, 0);
  }
  pos.push(0, 1, 0);
  uv.push(0.5, 1);
  nor.push(0, 1, 0);
  for (let i = 0; i < seg - 1; i++) { const a = i * 2; idx.push(a, a + 1, a + 3, a, a + 3, a + 2); }
  const a = (seg - 1) * 2;
  idx.push(a, a + 1, a + 2);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setIndex(idx);
  return g;
}

/**
 * 草叶材质：每片叶子是一条带弧度的窄带（实例属性 aA = 根位置 x、z，朝向；aB = 中线的四个系数；aC = 叶宽，随机数，疏密阈值，露土程度）。
 * 顶点着色器里按等曲率弧线算出中线，叶片横向拱起一点让法线有变化（受光有亮有暗、中脉有高光）；
 * 片元里从根到尖做暗绿 → 黄绿的渐变，根部压暗当作草丛里的遮蔽。
 */
function bladeMat(uTime) {
  const m = new THREE.MeshStandardMaterial({ color: 0xffffff, side: THREE.DoubleSide, roughness: 0.62, metalness: 0 });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.uniforms.uSunDirW = GI_U.uSunDirW;
    sh.uniforms.uClipY = GRASS_CLIP;
    sh.uniforms.uGrassLod = GRASS_LOD;
    sh.uniforms.uGrassNrm = GRASS_NRM;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
        attribute vec4 aA; // 根位置 x、z；朝向（单位向量）
        attribute vec4 aB; // 中线（叶片所在的竖直平面内）：up = t·(aB.x + aB.w·t)，lat = t·(aB.y + aB.z·t)，t 为沿叶片 0..1
        attribute vec4 aC; // 叶宽，随机数，疏密阈值，露土程度
        attribute float aY; // 根部抬高多少（树根土坡上的草叶站到土坡表面）
        uniform float uTime;
        uniform float uClipY;
        uniform vec4 uGrassLod;
        uniform float uGrassNrm;
        varying vec3 vCloudPos;
        varying vec3 vBlade;
        varying float vSoil;
        vec3 gPos;
        vec2 gRoot;
        float gTipY;`)
      .replace('#include <beginnormal_vertex>', `
        float gT = uv.y;
        float gS = uv.x * 2.0 - 1.0;
        gRoot = aA.xy;
        vec2 gDir = aA.zw;
        vec2 gSide = vec2( - gDir.y, gDir.x );
        // 疏密随距离变化：越远保留的叶片越少、叶片越宽，覆盖率大致不变；最远处高度渐隐到 0
        vec2 gDv = gRoot - cameraPosition.xz;
        float gD2 = max( dot( gDv, gDv ), 0.0001 ) * uGrassLod.y * uGrassLod.y;
        float gDist = sqrt( gD2 );
        float gF = min( 1.0, uGrassLod.x * uGrassLod.x / gD2 );
        float gSc = step( aC.z, gF ) * ( 1.0 - smoothstep( uGrassLod.z * 0.78, uGrassLod.z, gDist ) );
        float gW = aC.x * gSc * clamp( gDist / uGrassLod.x, 1.0, 4.5 ) * uGrassLod.w;
        // 中线：位置是 t 的二次式（根部倾角小、越往叶尖弯得越多）；切线方向用来算法线
        float gUp = gT * ( aB.x + aB.w * gT ) * gSc;
        float gLat = gT * ( aB.y + aB.z * gT ) * gSc;
        gTipY = aY + ( aB.x + aB.w ) * gSc;
        vec2 gTan = vec2( aB.y + 2.0 * aB.z * gT, aB.x + 2.0 * aB.w * gT );
        gTan *= inversesqrt( dot( gTan, gTan ) );
        // 风：整片草一起起伏的大波 + 快一些的阵风，每片叶子的相位略有不同；越靠叶尖摆幅越大
        float gW1 = sin( uTime * 1.7 + gRoot.x * 0.33 + gRoot.y * 0.21 + aC.y * 2.0 );
        float gW2 = sin( uTime * 3.1 + gRoot.y * 0.9 + gRoot.x * 0.4 );
        vec2 gWind = vec2( gW1 * 0.075 + gW2 * 0.03, gW1 * 0.055 - gW2 * 0.03 );
        gPos = vec3( gRoot.x, gUp + aY, gRoot.y );
        gPos.xz += gDir * ( gLat + gW1 * 0.012 * gT ) + gSide * ( gS * 0.5 * gW * ( 1.0 - 0.92 * gT * gT * sqrt( gT ) ) ) + gWind * ( gT * gUp * 2.1 );
        vCloudPos = gPos;
        vBlade = vec3( gS, gT, aC.y );
        vSoil = aC.w;
        // 叶片法线：弯曲平面内垂直于中线，再沿叶宽方向拱起一点（受光有亮有暗、中脉有高光）
        vec3 gNr = vec3( gDir.x * gTan.y, - gTan.x, gDir.y * gTan.y ) + vec3( gSide.x, 0.0, gSide.y ) * ( gS * 0.8 );
        vec3 objectNormal = normalize( vec3( 0.0, 1.0 - uGrassNrm, 0.0 ) + gNr * uGrassNrm );`)
      .replace('#include <begin_vertex>', `
        vec3 transformed = gPos;
        if ( uClipY > 0.0 ) {
          // 倒影通道：水面以下的顶点直接抬到水面以上（本来就不该出现在倒影里）；整片叶子都在水面以下时塌到根部，不画
          float gYMin = uClipY + 0.002;
          if ( gTipY < gYMin ) transformed = vec3( gRoot.x, gYMin, gRoot.y );
          else if ( transformed.y < gYMin ) transformed.y = gYMin;
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vBlade;\nvarying float vSoil;\nuniform vec3 uSunDirW;\n' + NOISE2_GLSL)
      .replace('#include <color_fragment>', `#include <color_fragment>
        {
          // 根 → 尖：暗绿 → 绿 → 黄绿；中脉略亮、两侧略暗；每片叶子深浅冷暖不同；根部压暗（草丛里的遮蔽）
          float gh = vBlade.y, gr = vBlade.z;
          vec3 gC = mix( vec3( 0.016, 0.075, 0.012 ), vec3( 0.10, 0.33, 0.028 ), smoothstep( 0.0, 0.5, gh ) );
          gC = mix( gC, vec3( 0.33, 0.66, 0.045 ), smoothstep( 0.3, 1.0, gh ) );
          gC *= 1.0 + 0.14 * ( 1.0 - abs( vBlade.x ) ) - 0.08 * abs( vBlade.x );
          gC *= mix( vec3( 0.78, 0.96, 0.90 ), vec3( 1.24, 1.05, 0.72 ), gr );
          gC *= mix( 0.45, 1.0, smoothstep( 0.0, 0.55, gh ) );
          gC = mix( gC, gC * vec3( 1.25, 1.0, 0.5 ), vSoil * 0.5 ); // 露土的地方草稀、偏枯黄
          // 成片的草色有深浅与冷暖变化
          float gv = vnoise2( vCloudPos.xz * 0.19 );
          gC *= mix( vec3( 0.84, 0.95, 0.86 ), vec3( 1.16, 1.06, 0.78 ), gv );
          diffuseColor.rgb = gC;
        }`)
      .replace('#include <normal_fragment_begin>', `#include <normal_fragment_begin>
        {
          // 双面受光：法线始终朝向观察者（叶片正反面是随机的，不能按 gl_FrontFacing 翻）
          vec3 gn = normalize( vNormal );
          if ( dot( gn, vViewPosition ) < 0.0 ) gn = - gn;
          normal = gn;
          nonPerturbedNormal = gn;
        }`)
      .replace('#include <lights_fragment_end>', `#include <lights_fragment_end>
        {
          // 逆光时草叶透光：朝太阳方向看过去，叶尖被照得发亮、偏黄绿（只作用于已经受光的草，带阴影与云影）
          vec3 gL = normalize( ( viewMatrix * vec4( uSunDirW, 0.0 ) ).xyz );
          float gBack = pow( saturate( dot( geometryViewDir, - gL ) ), 3.0 ) * vBlade.y;
          reflectedLight.directDiffuse *= 1.0 + gBack * 1.5;
          reflectedLight.directDiffuse = mix( reflectedLight.directDiffuse, reflectedLight.directDiffuse * vec3( 1.2, 1.1, 0.6 ), gBack * 0.7 );
        }`);
    cloudPatch(sh); // 草叶的顶点着色器被改写过，拿不到全局 GI 补丁，云影单独接
  };
  m.customProgramCacheKey = () => 'blade';
  wrapMaterial(m);
  return m;
}

/** 带倒角的板块：顶面 + 一圈倒角 + 四个侧面；单位尺寸 1×1×1（y 从 0 到 1），由实例矩阵缩放 */
function slabGeo(b = 0.04, bv = 0.4) {
  const P = [], N = [], U = [];
  const tri = (a, bb, c, hint) => {
    let nx = (bb[1] - a[1]) * (c[2] - a[2]) - (bb[2] - a[2]) * (c[1] - a[1]);
    let ny = (bb[2] - a[2]) * (c[0] - a[0]) - (bb[0] - a[0]) * (c[2] - a[2]);
    let nz = (bb[0] - a[0]) * (c[1] - a[1]) - (bb[1] - a[1]) * (c[0] - a[0]);
    const l = Math.hypot(nx, ny, nz) || 1;
    nx /= l; ny /= l; nz /= l;
    let p1 = bb, p2 = c;
    if (nx * hint[0] + ny * hint[1] + nz * hint[2] < 0) { p1 = c; p2 = bb; nx = -nx; ny = -ny; nz = -nz; }
    for (const v of [a, p1, p2]) { P.push(v[0], v[1], v[2]); N.push(nx, ny, nz); U.push(v[0] + 0.5, v[2] + 0.5); }
  };
  const quad = (a, bb, c, d, hint) => { tri(a, bb, c, hint); tri(a, c, d, hint); };
  const h = 0.5 - b, yb = 1 - bv;
  const TP = [[-h, 1, -h], [h, 1, -h], [h, 1, h], [-h, 1, h]]; // 顶面
  const BP = [[-0.5, yb, -0.5], [0.5, yb, -0.5], [0.5, yb, 0.5], [-0.5, yb, 0.5]]; // 倒角下沿
  const CP = [[-0.5, 0, -0.5], [0.5, 0, -0.5], [0.5, 0, 0.5], [-0.5, 0, 0.5]]; // 底
  const HINT = [[0, 0.3, -1], [1, 0.3, 0], [0, 0.3, 1], [-1, 0.3, 0]];
  quad(TP[0], TP[1], TP[2], TP[3], [0, 1, 0]);
  for (let i = 0; i < 4; i++) {
    const j = (i + 1) % 4;
    quad(BP[i], BP[j], TP[j], TP[i], HINT[i]);
    quad(CP[i], CP[j], BP[j], BP[i], [HINT[i][0], 0, HINT[i][2]]);
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
  return g;
}

/**
 * 一批带倒角的板块（地砖 / 木板），实例化绘制。items 每 7 个数一组：x, y, z, yaw, 长, 宽, 明暗。
 * 每块在贴图上取不同的位置（aUvOff），所以每块砖的石材纹理都不一样；
 * uvScale 是一块板在贴图上占的比例，swap 为 true 时交换 uv（让木纹顺着板长方向）。
 */
function slabMesh(items, map, baseColor, uvScale, swap, texName) {
  const n = items.length / 7;
  const geo = slabGeo();
  const off = new Float32Array(n * 2), fix = new Float32Array(n);
  const all = texName ? cropLum(texName, 0, 0, 1, 1) : 0;
  for (let i = 0; i < n; i++) {
    off[i * 2] = rand(); off[i * 2 + 1] = rand();
    // 把每块砖取样区域的平均亮度拉齐到整张贴图的平均亮度：贴图里的深色砖缝、个别深色石材不会让某几块砖突然发黑，
    // 也不会因为 mipmap 层级随距离变化而忽明忽暗
    const cl = texName ? cropLum(texName, off[i * 2], off[i * 2 + 1], swap ? uvScale[1] : uvScale[0], swap ? uvScale[0] : uvScale[1]) : 0;
    fix[i] = cl > 0 ? Math.min(1.8, Math.max(0.55, all / cl)) : 1;
  }
  geo.setAttribute('aUvOff', new THREE.InstancedBufferAttribute(off, 2));
  const mat = new THREE.MeshStandardMaterial({ map, color: baseColor, roughness: 0.9, metalness: 0 });
  const nrm = texName ? NRM[texName] : null;
  if (nrm) { mat.normalMap = nrm; mat.normalScale.set(0.7, 0.7); }
  const st = 'vec2( ' + uvScale[0].toFixed(4) + ', ' + uvScale[1].toFixed(4) + ' )';
  mat.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec2 aUvOff;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\n#ifdef USE_MAP\n\tvec2 slabUv = uv * ' + st + ';\n\tvMapUv = ( mapTransform * vec3( ' + (swap ? 'slabUv.yx' : 'slabUv') + ' + aUvOff, 1.0 ) ).xy;\n#endif\n#ifdef USE_NORMALMAP\n\tvNormalMapUv = vMapUv;\n#endif');
  };
  mat.customProgramCacheKey = () => 'slab' + uvScale.join('_') + swap;
  wrapMaterial(mat);
  const mesh = new THREE.InstancedMesh(geo, mat, n);
  const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), s = new THREE.Vector3(), col = new THREE.Color();
  for (let i = 0; i < n; i++) {
    const o = i * 7, t = items[o + 6] * fix[i];
    m.compose(p.set(items[o], items[o + 1], items[o + 2]), q.setFromEuler(e.set(rand(-0.012, 0.012), items[o + 3], rand(-0.012, 0.012))), s.set(items[o + 4], 0.04, items[o + 5]));
    mesh.setMatrixAt(i, m);
    mesh.setColorAt(i, col.setRGB(t * rand(0.97, 1.03), t, t * rand(0.95, 1.02)));
  }
  mesh.receiveShadow = true;
  mesh.frustumCulled = false;
  return mesh;
}

const triGeo = (w, h) => {
  const s = new THREE.Shape();
  s.moveTo(-w / 2, 0); s.lineTo(w / 2, 0); s.lineTo(0, h); s.closePath();
  return new THREE.ShapeGeometry(s);
};

// ---------- 稳定的级联阴影 ----------
// three 自带的 SunLightShadow 用「视锥切片的包围球」拟合每一级联，而包围球半径取决于视场角：
// 游戏里开镜、冲刺、后坐力每帧都在改 fov（26°~70°），半径随之连续变化，阴影贴图的纹素网格
// 每帧重排——镜头不动时阴影边缘也会闪（实测：fov 只改 0.05° 就有成片明暗跳变）。
// 这里把拟合改成：
//   1) 包围球取「球心在视轴上」的最小包围球（与镜头朝向无关），视场角按游戏内的最大值取固定值，
//      半径因此是常数，纹素网格被钉在世界坐标上；级联中心仍按纹素对齐，镜头平移不会抖；
//   2) 光源空间的深度窗口固定为整张地图的范围（不再随视锥变化），bias 的世界尺度恒定；
//   3) 近级联只覆盖 24 米（原先约 39 米），近处纹素更细、接触阴影更实。
// ---------- 阴影采样 ----------
// 1) PCF 的采样旋转噪声默认按屏幕像素取（gl_FragCoord），镜头一动半影里的噪点就在屏幕上「游动」，
//    看起来像阴影在闪。改成按阴影贴图纹素取：纹素网格钉在世界坐标上后，半影的明暗也钉在地面上。
//    只替换第一处（PCF 的 getShadow）；找不到该片段（three 升级）时保持原样。
// 2) 背光面跳过采样（默认开）：物理材质里太阳光的漫反射与高光都乘了 ndl，背光面恒为 0，阴影系数乘在 0 上不改变结果。
//    清漆层用的是没被法线贴图扰动的几何法线，所以它也要朝向太阳才采样。非物理材质（卡通光照等）不做这个判断。
//    实测（2160×1350、ABBA 交错 16 轮）：4 个视角逐像素完全相同；主通道省 0.06（看草地）~ 0.69 ms（看房子背光面），整帧省 0.10 ~ 0.85 ms。
// 3) 5 个 Vogel 采样点改成常量表 + 整组一次旋转（默认关，W.setShadowOpt('vogel') 可开）：原来每个采样点各算一次 sqrt / cos / sin，
//    现在查表后只算一次 cos / sin。实测无收益（主通道 −0.13 / −0.14 / +0.23 ms，都在噪声内），且有 2~8 个像素差 1 级，所以不采用。
// ---------- 点光源：颜色为 0 的灯跳过光照计算 ----------
// 「超高」画质常驻 4 盏闪光灯（见 fx.js：平时 2 盏，超高 4 盏），不用时强度为 0，但着色器里照样逐像素算一遍 BRDF。
// 灯的颜色已经乘了强度，为 0 时对漫反射与高光的贡献恒为 0，所以整段跳过；强度一旦不为 0 就照常计算，画面逐像素相同。
// 实测（2880×1800、超高、4 盏灯全为 0）：主通道 30.67 → 24.92 ms。必须在 SHADOW_CHUNKS 之前打补丁，后者会从这份文本派生变体。
{
  const C = THREE.ShaderChunk;
  const re = /(pointLight = pointLights\[ i \];)([\s\S]*?)\n(\s*)\}(\s*#pragma unroll_loop_end)/;
  if (C && C.lights_fragment_begin && re.test(C.lights_fragment_begin)) {
    C.lights_fragment_begin = C.lights_fragment_begin.replace(re, (m, assign, body, ws1, ws2) =>
      assign + '\n\t\tif ( pointLight.color.r + pointLight.color.g + pointLight.color.b > 0.0 ) {' + body + '\n' + ws1 + '}\n' + ws1 + '}' + ws2);
  }
}
const SHADOW_CHUNKS = (() => {
  const C = THREE.ShaderChunk;
  if (!C || !C.shadowmap_pars_fragment || !C.lights_fragment_begin) return null;
  let base = C.shadowmap_pars_fragment;
  const ignKey = 'interleavedGradientNoise( gl_FragCoord.xy ) * PI2';
  if (base.includes(ignKey)) base = base.replace(ignKey, 'interleavedGradientNoise( shadowCoord.xy * shadowMapSize ) * PI2');
  const out = { base: { pars: base, begin: C.lights_fragment_begin }, opt: null, vogel: null, front: null };
  const phiKey = 'float phi = interleavedGradientNoise( shadowCoord.xy * shadowMapSize ) * PI2;';
  const declKey = 'float getShadow( sampler2DShadow shadowMap,';
  const callKey = 'getSunShadow( sunShadowMap[ i ], sunLightShadow, UNROLLED_LOOP_INDEX )';
  if (base.includes(phiKey) && base.includes(declKey) && [0, 1, 2, 3, 4].every((k) => base.includes('vogelDiskSample( ' + k + ', 5, phi )'))) {
    const GA = 2.399963229728653; // 黄金角
    const tab = [0, 1, 2, 3, 4].map((k) => { const r = Math.sqrt((k + 0.5) / 5), a = k * GA; return 'vec2( ' + (r * Math.cos(a)).toFixed(8) + ', ' + (r * Math.sin(a)).toFixed(8) + ' )'; }).join(', ');
    let pars = base.replace(declKey, 'const vec2 VOGEL5[ 5 ] = vec2[ 5 ]( ' + tab + ' );\n\t\t' + declKey);
    pars = pars.replace(phiKey, phiKey + '\n\t\t\t\tfloat vogelC = cos( phi ), vogelS = sin( phi );\n\t\t\t\tmat2 vogelRot = mat2( vogelC, vogelS, - vogelS, vogelC );');
    for (let k = 0; k < 5; k++) pars = pars.replace('vogelDiskSample( ' + k + ', 5, phi )', 'vogelRot * VOGEL5[ ' + k + ' ]');
    const parsVogel = pars;
    let begin = C.lights_fragment_begin;
    if (begin.includes(callKey)) {
      const frontPars = `
#if NUM_SUN_LIGHT_SHADOWS > 0
\t#if defined( SHADOWMAP_TYPE_PCF )
\t\tfloat getSunShadowFront( sampler2DShadow shadowMap, SunLightShadow sunLightShadow, int shadowIndex, vec3 lightDir, vec3 n, vec3 ncc ) {
\t\t\t#ifdef STANDARD
\t\t\t\tif ( dot( n, lightDir ) <= 0.0 && dot( ncc, lightDir ) <= 0.0 ) return 1.0;
\t\t\t#endif
\t\t\treturn getSunShadow( shadowMap, sunLightShadow, shadowIndex );
\t\t}
\t\t#define SUN_SHADOW_FN( m, s, i, l, n, c ) getSunShadowFront( m, s, i, l, n, c )
\t#else
\t\t#define SUN_SHADOW_FN( m, s, i, l, n, c ) getSunShadow( m, s, i )
\t#endif
#endif
`;
      pars += frontPars;
      begin = begin.replace(callKey, 'SUN_SHADOW_FN( sunShadowMap[ i ], sunLightShadow, UNROLLED_LOOP_INDEX, directLight.direction, geometryNormal, geometryClearcoatNormal )');
      out.opt = { pars, begin };
      // 拆成两项单独开关（诊断 / A-B 用）：只开常量表、只开背光面跳过
      out.vogel = { pars: parsVogel, begin: C.lights_fragment_begin };
      out.front = { pars: base + frontPars, begin };
    }
  }
  return out;
})();
if (SHADOW_CHUNKS) {
  const s = SHADOW_CHUNKS.front || SHADOW_CHUNKS.base;
  THREE.ShaderChunk.shadowmap_pars_fragment = s.pars;
  THREE.ShaderChunk.lights_fragment_begin = s.begin;
}
const SHADOW_SPLIT = 24; // 近级联的覆盖距离（米）
const SHADOW_FAR = 105; // 阴影距离（米）
const SHADOW_FOV = 70; // 拟合包围球用的视场角（度）：游戏内 fov 上限 = 64 + 冲刺 3.5 + 后坐力 2.2
const SHADOW_Z = 120; // 光源空间深度窗口的半宽（米）：盖住整张地图与外围装饰树

function stabilizeCascades(sun, sunDir) {
  const sh = sun.shadow;
  // three 版本不符（内部字段变了）时不动，保留自带实现
  if (!sh || !sh.isSunLightShadow || !sh._cameras || sh._cameras.length !== 2 || !sh._updateMatrix || !sh._cascadeData) return;
  const rot = new THREE.Matrix4().lookAt(new THREE.Vector3(), sunDir.clone().negate(), new THREE.Vector3(0, 1, 0)); // 世界 → 光源空间
  const rotInv = rot.clone().transpose();
  const pos = new THREE.Vector3(), fwd = new THREE.Vector3(), c = new THREE.Vector3();
  sh.updateMatrices = function (light, viewCamera) {
    if (viewCamera === undefined || viewCamera.isPerspectiveCamera !== true) return;
    const insetX = Math.min(0.25, (Math.ceil(sh.radius) + 1) / sh.mapSize.x);
    const insetY = Math.min(0.25, (Math.ceil(sh.radius) + 1) / sh.mapSize.y);
    for (let i = 0; i < 2; i++) sh._viewports[i].set(i + insetX, insetY, 1 - 2 * insetX, 1 - 2 * insetY);
    const resX = sh.mapSize.x * (1 - 2 * insetX), resY = sh.mapSize.y * (1 - 2 * insetY), res = Math.min(resX, resY);
    const near = viewCamera.near;
    const far = Math.max(near + 1e-6, Math.min(sh.camera.far, viewCamera.far));
    const splits = [near, Math.min(SHADOW_SPLIT, far * 0.5), far];
    // 固定视场角：tanV 取游戏内上限与当前 fov 的较大者，tanH 按当前宽高比
    const tanV = Math.max(Math.tan(SHADOW_FOV * Math.PI / 360), Math.tan(viewCamera.fov * Math.PI / 360));
    const tanH = tanV * viewCamera.aspect, T = tanH * tanH + tanV * tanV;
    const e = viewCamera.matrixWorld.elements;
    fwd.set(-e[8], -e[9], -e[10]);
    pos.setFromMatrixPosition(viewCamera.matrixWorld);
    for (let i = 0; i < 2; i++) {
      const cNear = i === 0 ? splits[0] : sh._cascadeData[0].z;
      const cFar = splits[i + 1];
      const fadeStart = cFar - 0.1 * (cFar - splits[i]);
      sh._cascadeData[i].set(i === 0 ? -1e10 : cNear, cFar, fadeStart, 0);
      // 切片 [cNear, cFar] 的最小包围球：球心在视轴上距镜头 d 处，d = (d0 + d1)(1 + T) / 2
      const d0 = Math.max(cNear, 0), d1 = cFar, d = (d0 + d1) * (1 + T) / 2;
      const r = Math.sqrt((d1 - d) * (d1 - d) + d1 * d1 * T) / (1 - 1 / res);
      c.copy(pos).addScaledVector(fwd, d).applyMatrix4(rotInv);
      const tx = (2 * r) / resX, ty = (2 * r) / resY;
      c.x = Math.round(c.x / tx) * tx;
      c.y = Math.round(c.y / ty) * ty;
      c.z = SHADOW_Z + 2;
      c.applyMatrix4(rot);
      const cam = sh._cameras[i];
      cam.position.copy(c);
      cam.quaternion.setFromRotationMatrix(rot);
      cam.left = -r; cam.right = r; cam.top = r; cam.bottom = -r;
      cam.near = sh.camera.near;
      cam.far = 2 * SHADOW_Z + 4;
      cam.coordinateSystem = sh.camera.coordinateSystem;
      cam._reversedDepth = sh.camera.reversedDepth;
      cam.updateProjectionMatrix();
      cam.updateMatrixWorld();
      sh._updateMatrix(cam, sh._matrices[i], sh._frustums[i], sh._viewports[i]);
    }
  };
}

/** 由「顶点 + 三角形索引」生成非索引几何体：法线按共用顶点累加（平滑着色），没被三角形用到的顶点不进缓冲区 */
function smoothGeo(P, I) {
  const N = P.map(() => [0, 0, 0]);
  for (let k = 0; k < I.length; k += 3) {
    const a = P[I[k]], b = P[I[k + 1]], c = P[I[k + 2]];
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
    for (let j = k; j < k + 3; j++) { const n = N[I[j]]; n[0] += nx; n[1] += ny; n[2] += nz; }
  }
  const pos = new Float32Array(I.length * 3), nor = new Float32Array(I.length * 3);
  for (let k = 0; k < I.length; k++) {
    const p = P[I[k]], n = N[I[k]], l = Math.hypot(n[0], n[1], n[2]) || 1;
    pos[k * 3] = p[0]; pos[k * 3 + 1] = p[1]; pos[k * 3 + 2] = p[2];
    nor[k * 3] = n[0] / l; nor[k * 3 + 1] = n[1] / l; nor[k * 3 + 2] = n[2] / l;
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
  return g;
}

/** 花瓣（单位长度）：从根部朝 +X 展开，宽沿 Z，+Y 朝上。根部上扬、到瓣尖放平并略微下垂；瓣面沿中脉微微内凹。
 *  轮廓是圆头的倒卵形，法线整体平滑，看起来是一片柔软的弧形花瓣。16 个三角形 */
function petalGeo() {
  const T = [0, 0.2, 0.5, 0.78, 0.93, 1], HW = [0, 0.62, 1, 0.9, 0.56, 0], P = [], I = [];
  for (let i = 0; i < T.length; i++) {
    const t = T[i], hw = HW[i] * 0.5, y = 0.5 * t - 0.36 * t * t;
    P.push([t, y + 0.26 * hw, -hw], [t, y, 0], [t, y + 0.26 * hw, hw]); // 左缘、中脉、右缘
  }
  for (let i = 0; i < T.length - 1; i++) {
    const a = i * 3, b = a + 3, first = i === 0, last = i === T.length - 2;
    if (!first) I.push(a, a + 1, b + 1); // 根部和瓣尖收成一点，头尾两段各少一个三角形
    if (!last) I.push(a, b + 1, b);
    if (!first) I.push(a + 1, a + 2, b + 2);
    if (!last) I.push(a + 1, b + 2, b + 1);
  }
  return smoothGeo(P, I);
}

/** 花心：压扁的圆顶（单位半径、单位高度），8 瓣 × 2 圈，法线平滑。24 个三角形 */
function domeGeo() {
  const SEG = 8, R = [1, 0.72], Y = [0, 0.62], P = [[0, 1, 0]], I = [];
  for (let r = 0; r < 2; r++) for (let s = 0; s < SEG; s++) { const a = s / SEG * Math.PI * 2; P.push([Math.cos(a) * R[r], Y[r], Math.sin(a) * R[r]]); }
  const at = (r, s) => 1 + r * SEG + (s % SEG);
  for (let s = 0; s < SEG; s++) {
    I.push(0, at(1, s + 1), at(1, s));
    I.push(at(0, s), at(1, s + 1), at(0, s + 1), at(0, s), at(1, s), at(1, s + 1));
  }
  return smoothGeo(P, I);
}

/** 叶片（单位长度）：一片沿中脉对折的菱形叶，中脉是硬边。4 个三角形 */
function leafGeo() {
  const P = [[0, 0, 0], [0.45, 0, 0], [0.45, 0.07, -0.28], [1, 0.02, 0], [0.45, 0, 0], [0.45, 0.07, 0.28]];
  return smoothGeo(P, [0, 1, 2, 1, 3, 2, 0, 5, 4, 4, 5, 3]);
}

/**
 * 固定种子的均匀撒点（最远点采样）：每次先随机取 K 个合法候选，挑离已有点最远的那一个。
 * 点会自然铺满整片草地——不扎堆、不留大块空白；同一个种子每次打开布局都一样。
 * rng(a, b)：带种子的随机数；n：想要的点数；ok(x, z)：这里能不能放；far：已有点（会被就地追加）；minD：与已有点的最小间距
 */
function spread(rng, n, ok, K, far, minD = 0) {
  const X0 = -44, X1 = 28, Z0 = -32, Z1 = 32; // 草地范围（四周留一点余量）
  for (let i = 0, tries = 0; i < n && tries < n * 80; tries++) {
    let best = null, bestD = -1;
    for (let k = 0; k < K; k++) {
      const x = rng(X0, X1), z = rng(Z0, Z1);
      if (!ok(x, z)) continue;
      let d = Infinity;
      for (let j = 0; j < far.length; j++) d = Math.min(d, Math.hypot(far[j][0] - x, far[j][1] - z));
      if (d < minD || d <= bestD) continue;
      best = [x, z];
      bestD = d;
    }
    if (best) { far.push(best); i++; }
  }
  return far;
}

/** 轮胎：圆角矩形截面绕轴一圈（轴向为 Y，躺着放）。R 中径，a 径向半宽，b 轴向半高，c 圆角半径 */
let _tire = null;
function tireGeo(R = 0.46, a = 0.16, b = 0.15, c = 0.07, seg = 28) {
  if (!_tire) {
    const pts = [];
    for (const [cx, cy, a0] of [[R + a - c, b - c, 0], [R - a + c, b - c, 90], [R - a + c, -b + c, 180], [R + a - c, -b + c, 270]]) {
      for (let i = 0; i <= 3; i++) { const t = (a0 + 30 * i) * Math.PI / 180; pts.push(new THREE.Vector2(cx + Math.cos(t) * c, cy + Math.sin(t) * c)); }
    }
    pts.push(pts[0].clone());
    _tire = new THREE.LatheGeometry(pts, seg);
  }
  return _tire;
}
/** 秋千腿顶的连接板：YZ 平面里的梯形板（厚 1.2 厘米），上沿夹住横梁套管、下沿盖住两条斜腿的顶端（y 以横梁高度 H 为准） */
let _gusset = null, _gussetH = 0;
function gussetGeo(H) {
  if (!_gusset || _gussetH !== H) {
    const s = new THREE.Shape([new THREE.Vector2(-0.07, H + 0.08), new THREE.Vector2(-0.15, H - 0.36), new THREE.Vector2(0.15, H - 0.36), new THREE.Vector2(0.07, H + 0.08)]);
    _gusset = new THREE.ExtrudeGeometry(s, { depth: 0.012, bevelEnabled: false }).rotateY(-Math.PI / 2).translate(0.006, 0, 0);
    _gussetH = H;
  }
  return _gusset;
}

export async function createWorld(scene, opts = {}) {
  const quality = opts.quality || 'high';
  /** 加载进度（可选）：opts.step(label, f)，f 是场景构建完成的比例（按实测耗时分配）；返回 Promise 时等它——让出一帧给加载页画进度 */
  const step = opts.step;
  const tick = (label, f) => (step ? step(label, f) : null);
  GRASS_LOD.value.x = quality === 'low' ? 8 : quality === 'medium' ? 10 : 12; // 草叶全密度半径（米）
  /** 铺装地面（不长草）：沥青、中心广场、十字小路、房子门前 */
  const PAVILIONS = [[-20, -22, 0], [20, 22, Math.PI]]; // 两座野餐棚：位置与朝向（中心对称）
  /** 是否在野餐棚的台基范围内（m = 往外多算的米数） */
  const inPav = (x, z, m = 0) => PAVILIONS.some(([gx, gz, gr]) => { const dx = x - gx, dz = z - gz, c = Math.cos(gr), s = Math.sin(gr); return Math.abs(c * dx - s * dz) < 3.3 + m && Math.abs(s * dx + c * dz) < 2.5 + m; });
  const hard = (x, z) => x > 29.3 || Math.hypot(x, z) < 10.8 || (Math.abs(z) < 2.3 && Math.abs(x) < 31.5) || (Math.abs(x) < 2.3 && Math.abs(z) < 24.2) || (Math.abs(x) < 6.0 && z > 22.7 && z < 28.7) || inPav(x, z, 0.06);
  const cols = new Colliders();
  const B = new Batcher();
  // 野餐棚的白漆构件专用材质：场景的环境贴图下半球是草地，朝下的面（天花、梁底、檐下）会被它染绿。
  // GI 打开时把这部分天光从朝下的面上拿掉，只留探针体给的间接光；朝上与竖直的面不变，全场其它地方也不动。
  const pavPatch = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_maps>', '#include <lights_fragment_maps>\n\tiblIrradiance *= 1.0 - giParams.y * smoothstep( 0.0, 0.6, - inverseTransformDirection( geometryNormal, viewMatrix ).y );');
  };
  const pavMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0 });
  pavMat.onBeforeCompile = pavPatch;
  wrapMaterial(pavMat);
  /** 同一套修正用在棚内带木纹的木料上（望板天花、野餐桌） */
  const pavWood = (m) => { m.onBeforeCompile = pavPatch; wrapMaterial(m); return m; };
  // 物件脚下的接地阴影：登记一块圆角矩形软影（中心 x,z；半宽 hx/hz；yaw；k = 最暗处压掉的比例；soft = 边缘渐隐的米数），
  // 全部登记完在 B.build 之前烘成一张世界坐标贴图（见 gi.js 的 AO_U）
  const AO_BLOBS = [];
  const aoBlob = (x, z, hx, hz, yaw, k, soft) => AO_BLOBS.push([x, z, hx, hz, yaw, k, soft]);
  const bakeAo = () => {
    const { x0, z0, span, size: S } = AO_RECT, px = S / span;
    const d = new Uint8Array(S * S);
    for (const [x, z, hx, hz, yaw, k, soft] of AO_BLOBS) {
      const c = Math.cos(yaw), s = Math.sin(yaw), R = Math.hypot(hx, hz) + soft;
      const i0 = Math.max(0, Math.floor((x - R - x0) * px)), i1 = Math.min(S - 1, Math.ceil((x + R - x0) * px));
      const j0 = Math.max(0, Math.floor((z - R - z0) * px)), j1 = Math.min(S - 1, Math.ceil((z + R - z0) * px));
      for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
        const wx = x0 + (i + 0.5) / px - x, wz = z0 + (j + 0.5) / px - z;
        const lx = c * wx - s * wz, lz = s * wx + c * wz; // 物件局部坐标（与 local() 互逆）
        const qx = Math.abs(lx) - hx, qz = Math.abs(lz) - hz;
        const dist = Math.hypot(Math.max(qx, 0), Math.max(qz, 0)) + Math.min(Math.max(qx, qz), 0); // 到圆角矩形的有符号距离
        const t = Math.min(1, Math.max(0, 0.5 - dist / (2 * soft))), f = t * t * (3 - 2 * t);
        const o = i + j * S;
        d[o] = Math.round(255 * (1 - (1 - d[o] / 255) * (1 - k * f)));
      }
    }
    const t = new THREE.DataTexture(d, S, S, THREE.RedFormat, THREE.UnsignedByteType);
    t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.generateMipmaps = true; t.needsUpdate = true;
    if (AO_U.uAoMap.value) AO_U.uAoMap.value.dispose();
    AO_U.uAoMap.value = t;
    W.ao = AO_U; // 调试用：可在控制台里改 uAoK 现场调接地阴影的强度与高度
  };
  const AIR = []; // 会透下阳光的树冠：[x, z, 树冠半径, 光柱起点高度, 光柱数量]
  const BLOOMS = []; // 地面野花的位置（x, z 交替）：蝴蝶围着它们飞
  const LAMPS = []; // 路灯的位置（x, z）：夜晚的灯光与光晕用
  const LAMP_R = 11; // 路灯照射半径（米）
  const POOL_LAMPS = []; // 泳池壁灯的位置与朝向（x, y, z, nx, nz）：夜晚的小光晕用
  const PAV_LAMPS = []; // 野餐棚壁灯玻璃罩的位置（x, y, z）：夜晚的小光晕用
  // 全局光照：把大块静态图元交给 GI 代理体素化，并告诉它地面各处的颜色
  const gi = opts.gi || null;
  if (gi) {
    B.onAdd = (geo, color, m, kind) => gi.add(geo, color, m, kind);
    gi.setAlbedoKinds({ pave: AVG.paver, stone: AVG.brick, rock: AVG.asphalt, wood: AVG.wood, roof: AVG.roof, brick: AVG.brick, hedge: AVG.hedge, ceramic: AVG.ceramic, rvpanel: AVG.rvpanel, awning: AVG.awning, tire: AVG.tire, walnut: AVG.walnut, petal: AVG.petal, leaf: AVG.leaf, disc: AVG.disc, stem: AVG.stem });
    const GA = { grass: new THREE.Color(0x6cbf4a), paver: new THREE.Color(0xb5553c), walk: new THREE.Color(0xa9a396), asphalt: new THREE.Color(0x565960), wood: new THREE.Color(0xc08a4a), stone: new THREE.Color(0xcfc8b8) };
    gi.setGround((x, z, out) => {
      const c = x > 31.5 ? GA.asphalt : x > 29.5 ? GA.walk : Math.hypot(x, z) < 10.5 ? GA.paver
        : (Math.abs(z) < 2 && x > -30 && x < 31.5) || (Math.abs(x) < 2 && Math.abs(z) < 24) ? GA.paver
        : x > -34 && x < -30 && Math.abs(z) < 7 ? GA.wood
        : inPav(x, z, 0.1) ? GA.stone : GA.grass; // 棚内的地面是铺面，不是草地
      out[0] = c.r; out[1] = c.g; out[2] = c.b;
    });
  }
  const root = new THREE.Group();
  scene.add(root);

  const W = {
    cols, root,
    bounds: { minX: -46, maxX: 46, minZ: -34, maxZ: 34 },
    spawns: {
      plants: [[-26, -3], [-26, 3], [-24.5, -8], [-24.5, 8], [-28.2, -1.6], [-28.2, 1.6]],
      zombies: [[42, -4], [42, 4], [43, 0], [40.5, -21], [40.5, 20], [44, -28], [44, 28], [35.5, -29], [35.5, 29]],
    },
    pickups: [[-9, -18], [9, 18], [-26, -17], [23, 9], [0, -29.5], [0, 29.5]],
    points: [
      { id: 'A', x: -16, z: 0, r: 6 },
      { id: 'B', x: 0, z: 0, r: 8, pole: [0, -5.8] },
      { id: 'C', x: 16, z: 0, r: 6 },
    ],
    // 生命之树：正门小路两侧各一棵（原先只有一棵，正压在小路中间）；s 是整体缩放，r / h 是碰撞半径与高度
    tree: { x: -22, z: -6.5, r: 1.1, h: 4.7, s: 0.85 },
    tree2: { x: -22, z: 6.5, r: 1.1, h: 4.7, s: 0.85 },
    nav: null, sun: null, sky: null, pools: [],
    occluders: [], // 确定不透明的盒体（树篱内芯、花坛木箱……）：用来判断泳池水面是不是被完全挡住
  };

  // ---------- 房车 / 向日葵 / 坚果墙的专用几何体（都自带贴图坐标） ----------
  /** 由参数曲面 fn(u, v) → [x, y, z] 生成一张双面的薄片：正反两面各一份、法线相反，两面在边缘共用位置，不会漏缝。
   *  tex(u, v) → [贴图 u, 贴图 v]；正面的法线朝 ∂P/∂u × ∂P/∂v */
  function sheetGeo(nu, nv, fn, tex) {
    const pos = [], uv = [], idx = [];
    for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) { const p = fn(i / nu, j / nv), t = tex(i / nu, j / nv); pos.push(p[0], p[1], p[2]); uv.push(t[0], t[1]); }
    for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) { const a = j * (nu + 1) + i, b = a + 1, c = a + nu + 1, d = c + 1; idx.push(a, b, d, a, d, c); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    g.computeVertexNormals();
    const n = g.attributes.normal, P = [], N = [], U = [];
    const put = (k, flip) => { P.push(pos[k * 3], pos[k * 3 + 1], pos[k * 3 + 2]); const s = flip ? -1 : 1; N.push(n.getX(k) * s, n.getY(k) * s, n.getZ(k) * s); U.push(uv[k * 2], uv[k * 2 + 1]); };
    for (let k = 0; k < idx.length; k += 3) { put(idx[k], false); put(idx[k + 1], false); put(idx[k + 2], false); put(idx[k], true); put(idx[k + 2], true); put(idx[k + 1], true); }
    const out = new THREE.BufferGeometry();
    out.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
    out.setAttribute('normal', new THREE.Float32BufferAttribute(N, 3));
    out.setAttribute('uv', new THREE.Float32BufferAttribute(U, 2));
    return out;
  }
  /** 花瓣：细长的匙形，根部窄、中段最宽、尖端收尖；正面略微内凹，瓣尖略微向后垂（垂得太狠，下半圈花瓣的背面就会迎着太阳）。
   *  单位尺寸：长 1（x）、宽 1（y），z 以宽度为单位；贴图 u 横跨花瓣、v 从根部（0）到尖端（1） */
  const PETAL_GEO = sheetGeo(7, 2, (u, v) => {
    const hw = 0.5 * Math.pow(u + 0.02, 0.7) * Math.pow(1.02 - u, 0.75) / 0.3877, s = 2 * v - 1;
    return [u - 0.5, s * hw, 0.2 * s * s * hw - 0.14 * u * u];
  }, (u, v) => [v, u]);
  /** 叶片：卵形、叶尖收尖；沿主脉对折（两半向上翘），叶尖下垂，边缘略有起伏。
   *  单位尺寸：长 1（x）、宽 1（z），y 以宽度为单位；贴图 u 横跨叶片、v 从叶柄（0）到叶尖（1） */
  const LEAF_GEO = sheetGeo(10, 4, (u, v) => {
    const hw = 0.5 * Math.pow(u + 0.08, 0.5) * Math.pow(1.02 - u, 0.85) / 0.4671, s = 1 - 2 * v;
    return [u - 0.5, 0.26 * Math.abs(s) * hw - 0.4 * u * u + 0.07 * Math.sin(u * 11) * Math.abs(s) * hw, s * hw];
  }, (u, v) => [v, u]);
  /** 花盘正面：微微隆起的圆顶，外缘带一圈向下收的裙边（盖住花瓣的根部）；贴图按平面投影，圆心在 (0.5, 0.5)。
   *  单位尺寸：直径 1（x、y），z 从裙边底（-0.3）到圆顶中心（0.5）。
   *  着色法线按更鼓一些的穹顶给（高径比 0.85，几何只有 0.3）：摆放时整块被压成 (0.56, 0.56, 0.17)，
   *  这里先按这个比例反向补偿回去——花盘上半部于是真的朝向天空，能接到背后的太阳 */
  const DISC_GEO = (() => {
    const RINGS = 7, SEG = 28, pos = [], nor = [], uv = [], idx = [];
    for (let r = 0; r <= RINGS + 1; r++) {
      const q = Math.min(1, r / RINGS), rad = 0.5 * q, z = r > RINGS ? -0.3 : 0.5 * Math.sqrt(1 - q * q);
      for (let i = 0; i < SEG; i++) {
        const a = i / SEG * Math.PI * 2, cx = Math.cos(a), cy = Math.sin(a);
        pos.push(cx * rad, cy * rad, z); nor.push(cx * q * 0.56, cy * q * 0.56, Math.sqrt(1 - q * q) * 0.2); uv.push(cx * rad + 0.5, cy * rad + 0.5);
      }
    }
    for (let r = 0; r <= RINGS; r++) for (let i = 0; i < SEG; i++) {
      const a = r * SEG + i, b = r * SEG + (i + 1) % SEG, c = (r + 1) * SEG + i, d = (r + 1) * SEG + (i + 1) % SEG;
      if (r === 0) idx.push(a, c, d); else idx.push(a, c, d, a, d, b);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
    g.setIndex(idx);
    return g;
  })();
  /** 茎的圆柱面 UV：绕一圈重复 1 次，顺着茎每 0.4 米重复一次 */
  function stemUV(geo, len) {
    const g = geo.clone(), uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i), uv.getY(i) * len / 0.4);
    return g;
  }
  /** 把薄片的背面法线朝上抬 k（q 是薄片摆放时的朝向，用来把世界坐标的「上」换算到局部坐标）：
   *  叶底只能接到地面反光，逆光、从下往上看时几乎全黑；法线抬到接近水平，叶底也像被天光照着。
   *  sheetGeo 的顶点按「正面三个、背面三个」交替排列 */
  function liftBackNormals(geo, q, k) {
    const g = geo.clone(), n = g.attributes.normal, up = new THREE.Vector3(0, 1, 0).applyQuaternion(new THREE.Quaternion(-q.x, -q.y, -q.z, q.w));
    for (let i = 0; i < n.count; i++) {
      if (Math.floor(i / 3) % 2 === 0) continue;
      const x = n.getX(i) + up.x * k, y = n.getY(i) + up.y * k, z = n.getZ(i) + up.z * k, l = Math.hypot(x, y, z) || 1;
      n.setXYZ(i, x / l, y / l, z / l);
    }
    return g;
  }
  /** 花苞：球面，贴图绕一圈重复 3 次（主脉 / 折痕各三条），顺着花苞从下到上 */
  const BUD_GEO = (() => {
    const g = G.sph.clone(), uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * 3);
    return g;
  })();
  /** 房车轮胎：车削出来的圆环面（胎侧鼓起、胎肩圆滑），贴图 u 绕一圈重复 20 次、v 横跨截面。
   *  （名字不能叫 tireGeo：那是秋千轮胎的模块级函数，同名会把它遮住） */
  function rvTireGeo(w) {
    const k = w / 0.32, P = [[0.27, -0.13], [0.33, -0.155], [0.4, -0.162], [0.455, -0.15], [0.488, -0.118], [0.5, -0.07], [0.5, 0.07], [0.488, 0.118], [0.455, 0.15], [0.4, 0.162], [0.33, 0.155], [0.27, 0.13]].map(([r, y]) => new THREE.Vector2(r, y * k));
    const g = new THREE.LatheGeometry(P, 28), uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setX(i, uv.getX(i) * 20);
    return g;
  }
  /** 车窗玻璃：按朝向在最大的那一面上铺 0~1 的贴图坐标（每扇窗各自一张完整的窗帘图案），四周的窄边取贴图的边缘 */
  function winGeo(w, h, d, axis) {
    const g = new THREE.BoxGeometry(w, h, d), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
    for (let i = 0; i < p.count; i++) {
      if (axis === 'x') uv.setXY(i, p.getZ(i) / d + 0.5, p.getY(i) / h + 0.5);
      else uv.setXY(i, (n.getZ(i) > 0 ? 1 : -1) * p.getX(i) / w + 0.5, p.getY(i) / h + 0.5);
    }
    return g;
  }
  /** 坚果墙的果壳：40×28 的球面，按方向做一点低频起伏（轮廓不至于是个完美的椭球），正面（局部 +z，眼睛和嘴所在的一面）收平 */
  const SHELL_GEO = (() => {
    const g = new THREE.SphereGeometry(0.5, 40, 28);
    g.rotateY(-Math.PI / 2); // 贴图的接缝（u = 0）转到背面
    const p = g.attributes.position;
    const h3 = (a, b, c) => { const v = Math.sin(a * 127.1 + b * 311.7 + c * 74.7) * 43758.5453; return v - Math.floor(v); };
    const vn = (x, y, z) => {
      const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), u = x - xi, v = y - yi, w = z - zi;
      const sx = u * u * (3 - 2 * u), sy = v * v * (3 - 2 * v), sz = w * w * (3 - 2 * w), l = (a, b, t) => a + (b - a) * t;
      return l(l(l(h3(xi, yi, zi), h3(xi + 1, yi, zi), sx), l(h3(xi, yi + 1, zi), h3(xi + 1, yi + 1, zi), sx), sy), l(l(h3(xi, yi, zi + 1), h3(xi + 1, yi, zi + 1), sx), l(h3(xi, yi + 1, zi + 1), h3(xi + 1, yi + 1, zi + 1), sx), sy), sz);
    };
    const k = (dx, dy, dz) => {
      const f = Math.min(1, Math.max(0, (dz - 0.45) / 0.4)), calm = 1 - 0.8 * f * f * (3 - 2 * f);
      return 1 + ((vn(dx * 2.3 + 5, dy * 2.3 + 9, dz * 2.3 + 3) - 0.5) * 0.075 + (vn(dx * 5.1 + 1, dy * 5.1 + 4, dz * 5.1 + 7) - 0.5) * 0.022) * calm;
    };
    for (let i = 0; i < p.count; i++) {
      const x = p.getX(i), y = p.getY(i), z = p.getZ(i), l = Math.hypot(x, y, z) || 1, kk = k(x / l, y / l, z / l);
      p.setXYZ(i, x * kk, y * kk, z * kk);
    }
    return g;
  })();
  // ---------- 绘图小工具 ----------
  const box = (w, h, d, color, x, y, z, ry = 0, kind) => B.add(G.box, color, compose(x, y, z, 0, ry, 0, w, h, d), kind);
  // 半径 0.25 米以内的低模球（花、花心、浆果这类小东西）用 20 面球，屏幕上只有几个像素，看不出差别
  const sph = (r, color, x, y, z, sx = 1, sy = 1, sz = 1, kind, lo) => B.add(lo ? (r * Math.max(sx, sy, sz) < 0.25 ? G.sphTiny : G.sphLo) : G.sph, color, compose(x, y, z, 0, 0, 0, r * 2 * sx, r * 2 * sy, r * 2 * sz), kind);
  // kind 为 'bark' 时按圆柱面铺树皮贴图（见 barkUV：树皮纹顺着轴向走、绕一圈整数次重复），其余仍按世界坐标盒式投影
  const cyl = (rt, rb, h, color, x, y, z, rx = 0, ry = 0, rz = 0, seg = 12, kind) => kind === 'bark'
    ? B.addUV(barkUV(cylGeo(rt, rb, seg), (rt + rb) / 2, h), color, compose(x, y, z, rx, ry, rz, 1, h, 1), kind)
    : B.add(cylGeo(rt, rb, seg), color, compose(x, y, z, rx, ry, rz, 1, h, 1), kind);
  // 圆锥（花园小矮人、路锥、稻草人的帽子）：G.cone 是半径 1、高 1 的单位圆锥，缩放后半径 r
  const cone = (r, h, color, x, y, z, rx = 0, ry = 0, rz = 0, kind) => kind === 'bark'
    ? B.addUV(barkUV(G.cone, r * 0.5, h), color, compose(x, y, z, rx, ry, rz, r * 2, h, r * 2), kind)
    : B.add(G.cone, color, compose(x, y, z, rx, ry, rz, r * 2, h, r * 2), kind);
  // ---------- 叶片面片：树冠与树篱的「绒毛」 ----------
  // 每个叶团表面铺一圈小面片，每张面片是一簇带透明度的叶子；法线取叶团的外法线（球面法线），所以受光像一整团体积那样柔和，
  // 轮廓却是一片片叶子的形状。全部面片合并成一张网格、一次绘制；叶团本身（不透明的团块）留在里面兜底，不会透出天空。
  let LEAF_MEAN = 1; // 叶片图集里不透明部分的平均亮度（线性空间）：顶点色除以它，面片的平均色才是目标色
  /** 叶片图集（512²，2×2 四种叶簇）：灰度的叶子，颜色由顶点色决定；透明处被 alphaTest 裁掉。
   *  透明处的 RGB 填成叶子的平均色：否则 mipmap 与双线性过滤会把黑色混进来，远处整张面片发暗、消失 */
  const leafAtlas = () => {
    const S = 512, c = document.createElement('canvas');
    c.width = c.height = S;
    const g = c.getContext('2d', { willReadFrequently: true });
    let seed = 11;
    const r = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
    // 一片叶子：细长的水滴形，尖端朝 +x；根部深、叶尖浅，中脉亮，边缘略深（叠在一起时能分清一片片）
    const leaf = (cx, cy, len, wid, ang, tone) => {
      g.save(); g.translate(cx, cy); g.rotate(ang);
      g.beginPath(); g.moveTo(-len * 0.5, 0);
      g.bezierCurveTo(-len * 0.3, -wid * 1.25, len * 0.15, -wid * 0.9, len * 0.5, 0);
      g.bezierCurveTo(len * 0.15, wid * 0.9, -len * 0.3, wid * 1.25, -len * 0.5, 0);
      g.closePath();
      const v = Math.round(255 * tone), gr = g.createLinearGradient(-len * 0.5, 0, len * 0.5, 0);
      gr.addColorStop(0, `rgb(${v - 70},${v - 70},${v - 70})`); gr.addColorStop(0.55, `rgb(${v - 20},${v - 20},${v - 20})`); gr.addColorStop(1, `rgb(${v},${v},${v})`);
      g.fillStyle = gr; g.fill();
      g.strokeStyle = 'rgba(30,60,25,0.35)'; g.lineWidth = 1.2; g.stroke();
      g.strokeStyle = 'rgba(255,255,255,0.35)'; g.lineWidth = 1;
      g.beginPath(); g.moveTo(-len * 0.42, 0); g.lineTo(len * 0.36, 0); g.stroke();
      g.restore();
    };
    for (let cy = 0; cy < 2; cy++) {
      for (let cx = 0; cx < 2; cx++) {
        const ox = cx * 256 + 128, oy = cy * 256 + 128;
        // 一簇小叶子：先画内芯（被外圈压住），再画外圈；叶尖大致朝外，轮廓是一片片叶尖而不是规整的圆
        for (let i = 0; i < 58; i++) { const a = r() * TAU, d = Math.sqrt(r()) * 74; leaf(ox + Math.cos(a) * d, oy + Math.sin(a) * d, 30 + r() * 9, 10 + r() * 3, a + (r() - 0.5) * 1.8, 0.72 + r() * 0.28); }
        const m = 46;
        for (let i = 0; i < m; i++) {
          const a = (i + r()) / m * TAU, d = 62 + r() * 36; // 外圈：离中心 62–98、长短不一，叶尖伸到 117 以内（这一格半边 128，留出边）；半径参差，轮廓才不像规整的圆
          leaf(ox + Math.cos(a) * d, oy + Math.sin(a) * d, 28 + r() * 10, 9.5 + r() * 3, a + (r() - 0.5) * 1.4, 0.78 + r() * 0.22);
        }
      }
    }
    const d = g.getImageData(0, 0, S, S).data, toLin = (v) => { v /= 255; return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4); };
    let mr = 0, mg = 0, mb = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 200) { mr += toLin(d[i]); mg += toLin(d[i + 1]); mb += toLin(d[i + 2]); n++; }
    LEAF_MEAN = (mr + mg + mb) / (3 * n);
    const enc = (v) => Math.round(255 * (v <= 0.0031308 ? v * 12.92 : 1.055 * Math.pow(v, 1 / 2.4) - 0.055));
    mr = enc(mr / n); mg = enc(mg / n); mb = enc(mb / n);
    for (let i = 0; i < d.length; i += 4) if (d[i + 3] < 24) { d[i] = mr; d[i + 1] = mg; d[i + 2] = mb; }
    const t = new THREE.DataTexture(new Uint8Array(d.buffer), S, S, THREE.RGBAFormat, THREE.UnsignedByteType);
    t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 4; t.needsUpdate = true;
    return t;
  };
  const LEAF_TEX = leafAtlas(); // 搭世界时就要用到它的平均亮度，所以在这里就生成
  const LEAF = { pos: [], nor: [], uv: [], col: [], idx: [], n: 0 };
  const _lc = new THREE.Color();
  let leafK = 1, leafOut = null; // 当前叶团的叶片密度倍率；leafOut = [x, y, z, 阈值]：只铺朝向这个方向的那一半（树篱贴在盒体上的叶团）
  /** 在椭球（叶团）表面铺叶片：x/y/z = 中心，rx/ry/rz = 三个半轴，color = 目标色 */
  const leafBall = (x, y, z, rx, ry, rz, color) => {
    const rm = (rx + ry + rz) / 3, size = Math.min(0.74, Math.max(0.22, 0.56 * Math.sqrt(rm))); // 面片边长随叶团大小变化
    const n = Math.round(leafK * 1.6 * 4 * Math.PI * rm * rm / (size * size));
    if (n < 3) return;
    _lc.set(color);
    if (AVG.hedge) _lc.multiply(AVG.hedge); // 目标色（叶团用「目标色 ÷ 贴图平均色」，这里乘回来）
    const a0 = rand(TAU), ga = 2.399963229728653, ph0 = rand(TAU);
    for (let i = 0; i < n; i++) {
      // 斐波那契球面分布 + 抖动：面片在叶团表面均匀铺开，不会成团
      const yy = 1 - 2 * (i + 0.5) / n, rr = Math.sqrt(1 - yy * yy), a = a0 + i * ga;
      let dx = Math.cos(a) * rr + rand(-0.14, 0.14), dy = yy + rand(-0.14, 0.14), dz = Math.sin(a) * rr + rand(-0.14, 0.14);
      const dl = Math.hypot(dx, dy, dz) || 1;
      dx /= dl; dy /= dl; dz /= dl;
      if (leafOut && dx * leafOut[0] + dy * leafOut[1] + dz * leafOut[2] < leafOut[3]) continue;
      // 面片中心贴着叶团表面（团块自身有 ±20% 的起伏：有的面片半埋在团里，有的浮在外面）
      const th = rand(-0.75, 0.75), st = Math.sin(th), k = 1.08 + 0.7 * Math.abs(st) * size * 0.5 / rm + rand(-0.05, 0.1); // 翘得太厉害的面片从侧面看是一条线 // 翘得越厉害的面片，中心越往外推（内缘贴着叶团表面，外缘翘出去）
      const px = x + dx * rx * k, py = y + dy * ry * k, pz = z + dz * rz * k;
      // 切平面里的一对基向量 t1、t2（t1 × t2 = d），再在面内随机转一个角度
      let t1x, t1y, t1z;
      if (Math.abs(dy) > 0.9) { t1x = 1; t1y = 0; t1z = 0; } else { t1x = -dz; t1y = 0; t1z = dx; }
      const tl = Math.hypot(t1x, t1y, t1z);
      t1x /= tl; t1y /= tl; t1z /= tl;
      const t2x = dy * t1z - dz * t1y, t2y = dz * t1x - dx * t1z, t2z = dx * t1y - dy * t1x;
      const ph = ph0 + i * ga * 1.7, cp = Math.cos(ph), sp = Math.sin(ph);
      const ux = t1x * cp + t2x * sp, uy = t1y * cp + t2y * sp, uz = t1z * cp + t2z * sp;
      const wx = t2x * cp - t1x * sp, wy = t2y * cp - t1y * sp, wz = t2z * cp - t1z * sp;
      // 绕 u 轴抬起一个随机角度：面片不是平贴在表面上，而是七歪八斜地翘着
      const ct = Math.cos(th);
      const vx = wx * ct + dx * st, vy = wy * ct + dy * st, vz = wz * ct + dz * st;
      const s = size * rand(0.82, 1.2) * 0.5;
      // 法线：叶团的外法线为主，掺一点面片自己的朝向与四角的外翻 → 每张面片中间亮、四周暗，受光有细碎的起伏
      const fk = rand(-0.3, 0.3), fx = dy * vz - dz * vy, fy = dz * vx - dx * vz, fz = dx * vy - dy * vx;
      let nx = dx + fx * fk, ny = dy + fy * fk, nz = dz + fz * fk;
      const nl = Math.hypot(nx, ny, nz);
      nx /= nl; ny /= nl; nz /= nl;
      // 颜色：叶团的目标色；朝上的亮、朝下的暗，每张再随机一点
      const tone = (0.9 + 0.28 * (dy * 0.5 + 0.5)) * rand(0.9, 1.1) * 1.45 / LEAF_MEAN, cr = _lc.r * tone, cg = _lc.g * tone, cb = _lc.b * tone; // 除以图集的平均亮度：叶片的平均色 = 目标色 × 1.45，和树冠贴图里明亮的碎叶一样亮
      const cell = (i * 7 + (a0 * 13 | 0)) & 3, u0 = (cell & 1) * 0.5 + 0.012, v0 = (cell >> 1) * 0.5 + 0.012, u1 = u0 + 0.476, v1 = v0 + 0.476;
      const q = LEAF.n * 4;
      for (let c = 0; c < 4; c++) {
        const su = c === 0 || c === 3 ? -1 : 1, sv = c < 2 ? -1 : 1;
        const ex = ux * su + vx * sv, ey = uy * su + vy * sv, ez = uz * su + vz * sv;
        LEAF.pos.push(px + ex * s, py + ey * s, pz + ez * s);
        const mx = nx + ex * 0.32, my = ny + ey * 0.32, mz = nz + ez * 0.32, ml = Math.hypot(mx, my, mz);
        LEAF.nor.push(mx / ml, my / ml, mz / ml);
        LEAF.col.push(cr, cg, cb);
      }
      LEAF.uv.push(u0, v0, u1, v0, u1, v1, u0, v1);
      LEAF.idx.push(q, q + 1, q + 2, q, q + 2, q + 3);
      LEAF.n++;
    }
  };

  let lumpI = 0;
  /** 不规则团块（树冠、灌木）：轮流取三种起伏形状并随机转向，轮廓不会像球那样规整；表面再铺一层叶片面片 */
  const lump = (r, color, x, y, z, sx = 1, sy = 1, sz = 1, kind = 'hedge', lo = false) => {
    const set = lo ? G.lumpLo : G.lump;
    B.add(set[lumpI++ % set.length], color, compose(x, y, z, rand(-0.3, 0.3), rand(TAU), rand(-0.3, 0.3), r * 2 * sx, r * 2 * sy, r * 2 * sz), kind);
    // 叶片面片：半径 0.2 米以上的叶团才铺（更小的是花、浆果这类小东西）
    if (kind === 'hedge' && r * Math.max(sx, sy, sz) >= 0.2) leafBall(x, y, z, r * sx, r * sy, r * sz, color);
  };

  const local = (x, z, yaw, lx, lz) => [x + Math.cos(yaw) * lx + Math.sin(yaw) * lz, z - Math.sin(yaw) * lx + Math.cos(yaw) * lz];

  // ---------- 贴图材质 ----------
  // 带贴图的合批材质按世界坐标盒式投影生成 uv（tile = 贴图每次重复对应的米数）。
  // 顶点色是「目标色 / 贴图平均色」，所以贴图只提供细节，整体色调仍由下面这些颜色决定。
  for (const [k, tile, swap] of [['pave', 2.2], ['stone', 2.4], ['rock', 1.6], ['soil', 1.6], ['wood', 1.7], ['roof', 2.6], ['brick', 2.8], ['hedge', 1.5], ['siding', 1.7, true], ['ceramic', 1.0], ['glaze', 1.0], ['burlap', 0.18], ['bark', BARK_TILE], ['rvpanel', 1.52], ['awning', 0.8]]) B.textured(k, tile, swap); // 房车漆面的密度与 tex.js 里 makeRvPanel 的 tile 一致
  const T = {
    pave: tintOf(0xbdb7aa, 'paver'), mortar: tintOf(0x6f6a60, 'paver'),
    ceramic: tintOf(0xe9e5da, 'ceramic'), ceramicBlue: tintOf(0x3f7fd0, 'ceramic'), glaze: new THREE.Color(0x2c62b4), // 喷泉：釉面瓷砖（白 / 钴蓝）与整块釉面
    stone: tintOf(0xcfc8b8, 'brick'), stoneLt: tintOf(0xe6e0d0, 'brick'),
    rock: tintOf(0x9a9384, 'asphalt'), rockDk: tintOf(0x8a8375, 'asphalt'),
    wood: tintOf(0xc08a4a, 'wood'), woodLt: tintOf(0xa9743f, 'wood'), woodDk: tintOf(0x8a5a2b, 'wood'), woodDk2: tintOf(0x6f4526, 'wood'),
    woodWhite: tintOf(0xfaf7ee, 'wood'), woodOrange: tintOf(0xf08a24, 'wood'), hay: tintOf(0xe6c860, 'wood'), hayDk: tintOf(0xb89a3a, 'wood'),
    roof: tintOf(0xc0503c, 'roof'), roofDk: tintOf(0x8a4b32, 'roof'),
    brick: tintOf(0xf3e6c8, 'brick'), terra: tintOf(0xc46a3a, 'brick'), terraDk: tintOf(0xb05a2e, 'brick'),
  };
  const GREENS = [0x4fa33d, 0x3f8f33, 0x5fb84a, 0x6ac458].map((h) => tintOf(h, 'hedge'));
  const GREENS_D = [0x2f7a2b, 0x3a8a30].map((h) => tintOf(h, 'hedge')); // 背光、下层：更深
  const GREENS_L = [0x7fd45e, 0x8fdc6a].map((h) => tintOf(h, 'hedge')); // 受光、顶层：更亮


  function flower(x, y, z, h) {
    if (y < 0.05) BLOOMS.push(x, z);
    cyl(0.025, 0.03, h, 0x3f8f33, x, y + h / 2, z, 0, 0, 0, 5);
    sph(0.13, pick(FLOWER_COLORS), x, y + h, z, 1, 0.55, 1, undefined, true);
    sph(0.06, 0xffe066, x, y + h + 0.05, z, 1, 1, 1, undefined, true);
  }
  /** 小灌木丛（花坛、花架上的点缀）：三团起伏的叶簇 */
  function leafy(x, y, z, s) {
    lump(s, GREENS[0], x, y + s * 0.6, z, 1, 0.72, 1, 'hedge', true);
    lump(s * 0.64, GREENS[2], x + s * 0.34, y + s * 0.95, z - s * 0.22, 1, 0.9, 1, 'hedge', true);
    lump(s * 0.5, GREENS_L[0], x - s * 0.3, y + s * 0.82, z + s * 0.3, 1, 0.9, 1, 'hedge', true);
  }


  // 水面材质：同心涟漪 + 三组斜向细波扰动法线（以每个水面片自己的中心为圆心），低粗糙度的天空反射；
  // 菲涅尔透明度（俯视更透、掠射更反光）、近岸浅色与一圈随波起伏的白沫。
  // 每个水面片有自己的岸线参数：矩形池传 (半宽, 半深, 0)，圆形水盘传 (0, 0, 半径)。
  const waterU = { value: 0 };
  // 喷泉与泳池夜里的发光开关（0 白天 / 1 夜晚）：池水、池底焦散、溢流水幕的着色器读它；水滴、白沫、涟漪是自带颜色的无光照材质，切换时直接换颜色
  const FT_GLOW = { value: 0 };
  // 泳池水面的平面反射：镜像相机渲染出来的倒影按菲涅尔系数混进高光（替换环境贴图里的天空反射），波纹让倒影跟着晃动
  const poolReflU = { uPReflTex: { value: null }, uPReflMatrix: { value: new THREE.Matrix4() }, uPReflOn: { value: 0 } };
  const PLANAR_GLSL = `
        #ifdef PLANAR
        {
          vec4 prc = uPReflMatrix * vec4( vWPos, 1.0 );
          vec2 pruv = prc.xy / max( prc.w, 1e-4 ) + wgOut * vec2( 0.035, 0.06 );
          vec3 prCol = texture2D( uPReflTex, clamp( pruv, 0.002, 0.998 ) ).rgb;
          vec3 prF = F_Schlick( material.specularColor, material.specularF90, saturate( dot( geometryNormal, geometryViewDir ) ) );
          // 倒影提亮：纯菲涅尔在俯视时只剩 5%~18%，池里玩具的倒影几乎看不出。
          // 先把偏蓝的 F0 往暖色收，再整体抬高并夹在暖色下限与全反射之间（掠射角仍是全反射）。
          prF = mix( prF, vec3( dot( prF, vec3( 0.3333 ) ) ), 0.75 );
          prF = clamp( prF * vec3( 1.36, 1.3, 1.18 ) + 0.1, vec3( 0.34, 0.31, 0.26 ), vec3( 1.0 ) );
          reflectedLight.indirectSpecular = mix( reflectedLight.indirectSpecular, prCol * prF, uPReflOn );
          diffuseColor.a = max( diffuseColor.a, max( prF.r, max( prF.g, prF.b ) ) * uPReflOn );
        }
        #endif`;
  function waterMatFor(hw, hd, radius, color = 0x3fa9e8, opacity = 0.8, planar = false, glow = false) {
    const mat = new THREE.MeshStandardMaterial({ color, transparent: true, opacity, roughness: 0.06, metalness: 0.2 });
    mat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = waterU;
      if (glow) sh.uniforms.uFtGlow = FT_GLOW;
      sh.uniforms.uShore = { value: new THREE.Vector3(hw, hd, radius) };
      if (planar) Object.assign(sh.uniforms, poolReflU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vLPos;' + (planar ? '\nvarying vec3 vWPos;' : ''))
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvLPos = transformed;' + (planar ? '\n\tvWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;' : ''));
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nuniform vec3 uShore;\nvarying vec3 vLPos;' + (glow ? '\nuniform float uFtGlow;\n' + CAUSTIC_GLSL : '') + (planar ? '\nuniform sampler2D uPReflTex;\nuniform mat4 uPReflMatrix;\nuniform float uPReflOn;\nvarying vec3 vWPos;' : ''))
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
        vec2 wgOut = vec2( 0.0 );
        {
          vec2 wp = vLPos.xz;
          float wr = length( wp );
          vec2 wd = wr > 0.001 ? wp / wr : vec2( 0.0 );
          // 高度场的梯度：同心涟漪（向外扩散）+ 三组斜向细波（细碎的高光闪烁来自它们）
          vec2 wg = wd * ( cos( wr * 8.0 - uTime * 4.6 ) * 0.096 + cos( wr * 15.0 - uTime * 7.3 + 1.7 ) * 0.09 ) * smoothstep( 0.0, 0.6, wr );
          wg += vec2( 5.0, 4.0 ) * cos( wp.x * 5.0 + wp.y * 4.0 + uTime * 2.1 ) * 0.012;
          wg += vec2( 13.0, -11.0 ) * cos( wp.x * 13.0 - wp.y * 11.0 + uTime * 3.7 ) * 0.0042;
          wg += vec2( 23.0, 19.0 ) * cos( wp.x * 23.0 + wp.y * 19.0 - uTime * 5.3 ) * 0.0016;
          wgOut = wg;
          vec3 wn = normalize( vec3( - wg.x, 1.0, - wg.y ) );
          normal = normalize( ( viewMatrix * vec4( wn, 0.0 ) ).xyz );
          // 到岸距离：矩形池取到四条边的距离，圆形水盘取到圆周的距离
          float sd = uShore.z > 0.0 ? uShore.z - wr : min( uShore.x - abs( wp.x ), uShore.y - abs( wp.y ) );
          float wF = pow( 1.0 - saturate( dot( normal, normalize( vViewPosition ) ) ), 4.0 );
          float fn = sin( wp.x * 7.0 + uTime * 1.3 ) * sin( wp.y * 8.3 - uTime * 1.1 ) * 0.5 + sin( wp.x * 13.0 - wp.y * 12.0 + uTime * 2.3 ) * 0.5;
          float bw = min( 0.2, ( uShore.z > 0.0 ? uShore.z : min( uShore.x, uShore.y ) ) * 0.14 + 0.03 );
          float foam = smoothstep( bw, bw * 0.15, sd + fn * bw * 0.35 );
          // 近岸更浅更透、池心更深更蓝；白沫处不透明
          diffuseColor.rgb *= mix( vec3( 1.3, 1.22, 1.08 ), vec3( 0.78, 0.9, 1.0 ), smoothstep( 0.0, 1.5, sd ) );
          diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 1.0 ), foam * 0.75 );
          diffuseColor.a = clamp( mix( 0.62, 0.95, wF ) + foam * 0.35, 0.0, 1.0 );
          #ifdef FT_GLOW
          // 夜里池水被水下灯照成一只发光的盆：越靠池心越亮，水面上浮着一层随波晃动的暖色光纹
          {
            float fgR = smoothstep( 3.9, 0.8, wr );
            diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.85, 0.48, 0.16 ), uFtGlow ); // 水体本身染成琥珀色：被暖灯照亮的水不该还是月光的蓝
            totalEmissiveRadiance += vec3( 1.0, 0.52, 0.16 ) * uFtGlow * FT_GAIN * ( 0.08 + 0.16 * fgR + 0.26 * caustic( wp * 1.3, uTime * 0.7 ) * ( 0.3 + 0.7 * fgR ) );
          }
          #endif
          #ifdef PL_GLOW
          // 夜里池水被池壁上的灯照成一只发光的盆：只有靠池壁的一圈是亮的，越往池心越暗——灯装在池壁上，照不到池心，
          // 池心的水只带一点暖色，更接近月光的蓝（做法和喷泉的水下灯一样；喷泉的灯在池心，所以反过来是池心最亮）。
          // 亮区从池壁往里不到 3 米：离池壁 2.8 米以外就是池心的暗区
          {
            float pgR = smoothstep( 2.8, 0.12, sd );
            pgR *= pgR;
            diffuseColor.rgb = mix( diffuseColor.rgb, vec3( 0.85, 0.48, 0.16 ), uFtGlow * ( 0.45 + 0.55 * pgR ) );
            totalEmissiveRadiance += vec3( 1.0, 0.52, 0.16 ) * uFtGlow * ( 0.06 + 0.19 * pgR + 0.3 * caustic( wp * 1.3, uTime * 0.7 ) * ( 0.3 + 0.7 * pgR ) );
          }
          #endif
        }`)
        .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>' + PLANAR_GLSL);
    };
    if (planar) mat.defines.PLANAR = 1;
    if (glow === 'ft') { mat.defines.FT_GLOW = 1; mat.defines.FT_GAIN = glslF(FT_GAIN); } // glow：'ft' 喷泉（越靠池心越亮）/ 'pool' 泳池（越靠池壁越亮）
    if (glow === 'pool') mat.defines.PL_GLOW = 1;
    mat.customProgramCacheKey = () => 'water' + (planar ? 'P' : '') + (glow ? 'G' + glow : '');
    wrapMaterial(mat);
    return mat;
  }

  // 池底材质：标准材质上叠一层随时间流动的焦散光纹（只给被水面盖住的池底用）
  const CAUSTIC_GLSL = `
	float causHash( vec2 p ) {
		vec3 p3 = fract( vec3( p.xyx ) * vec3( 0.1031, 0.1030, 0.0973 ) );
		p3 += dot( p3, p3.yzx + 33.33 );
		return fract( ( p3.x + p3.y ) * p3.z );
	}
	// 细胞噪声的「次近距离 − 最近距离」在细胞交界处连成明亮的网状线，两层不同尺度叠加成焦散
	float caustic( vec2 p, float t ) {
		float acc = 0.0;
		for ( int L = 0; L < 2; L ++ ) {
			vec2 q = p * ( L == 0 ? 1.0 : 1.73 ) + float( L ) * 7.3;
			vec2 ip = floor( q ), fp = fract( q );
			float d1 = 8.0, d2 = 8.0;
			for ( int y = -1; y <= 1; y ++ ) for ( int x = -1; x <= 1; x ++ ) {
				vec2 g = vec2( float( x ), float( y ) );
				vec2 o = vec2( causHash( ip + g ), causHash( ip + g + 19.19 ) );
				o = 0.5 + 0.42 * sin( t * ( L == 0 ? 1.0 : 0.8 ) + 6.2831 * o );
				float d = length( g + o - fp );
				if ( d < d1 ) { d2 = d1; d1 = d; } else if ( d < d2 ) { d2 = d; }
			}
			acc = max( acc, 1.0 - smoothstep( 0.0, 0.24, d2 - d1 ) );
		}
		return acc;
	}`;
  // 瓷砖图案（池沿 / 池壁 / 池底共用）：按网格局部坐标铺方砖——砖面深浅略有差异，砖缝是填缝色，砖缘有一圈斜面（釉面高光在砖边断开），
  // 离远了砖缝细到看不见就淡出，避免闪烁。俯视的面用 xz；立面用「水平坐标 + 距顶面的距离」，砖行从顶面往下排
  const TILE_GLSL = `
	float gTileGrout = 0.0, gTileFace = 1.0, gTileRow = 0.0; // 砖缝权重、砖面深浅、砖行号（0 = 最上面一行）
	vec2 gTileBev = vec2( 0.0 ); // 砖缘斜面的法线偏移
	void tilePat( vec2 p ) {
		vec2 tp = p / uTile, tf = fract( tp ), ti = floor( tp );
		float tw = max( fwidth( tp.x ), fwidth( tp.y ) );
		vec2 e2 = min( tf, 1.0 - tf );
		float fade = 1.0 - smoothstep( 0.2, 0.55, tw );
		gTileGrout = ( 1.0 - smoothstep( uTileGw - tw, uTileGw + tw, min( e2.x, e2.y ) ) ) * fade;
		gTileFace = 1.0 - uTileVar * fract( sin( dot( ti, vec2( 12.9898, 78.233 ) ) ) * 43758.5453 );
		gTileBev = ( 1.0 - smoothstep( uTileGw, uTileGw + 0.14, e2 ) ) * sign( tf - 0.5 ) * fade;
		gTileRow = ti.y;
	}`;
  const TILE_PARS_V = 'varying vec3 vLPos;\nvarying vec3 vLNrm;\nvarying vec3 vTAxisU;\nvarying vec3 vTAxisV;';
  const TILE_MAIN_V = 'vLPos = transformed;\nvLNrm = normal;\nvTAxisU = normalize( normalMatrix * ( abs( normal.x ) > 0.5 ? vec3( 0.0, 0.0, 1.0 ) : vec3( 1.0, 0.0, 0.0 ) ) );\nvTAxisV = normalize( normalMatrix * ( abs( normal.y ) > 0.5 ? vec3( 0.0, 0.0, 1.0 ) : vec3( 0.0, - 1.0, 0.0 ) ) );';
  const TILE_PARS_F = TILE_PARS_V + '\nuniform float uTile;\nuniform float uTileTop;\nuniform float uTileVar;\nuniform float uTileGw;\nuniform float uTileBevel;\nuniform float uTileAccent;\nuniform vec3 uGrout;\nuniform vec3 uAccent;\nuniform vec3 uTileO;\n' + TILE_GLSL;
  const TILE_COLOR_F = `if ( uTile > 0.0 ) {
		vec3 tn = abs( vLNrm );
		tilePat( tn.y > 0.5 ? vLPos.xz + uTileO.xz : vec2( tn.x > 0.5 ? vLPos.z + uTileO.z : vLPos.x + uTileO.x, uTileTop - vLPos.y ) );
		vec3 tc = diffuseColor.rgb * gTileFace;
		if ( gTileRow < 0.5 ) tc = mix( tc, uAccent, uTileAccent );
		diffuseColor.rgb = mix( tc, uGrout, gTileGrout );
	}`;
  const TILE_ROUGH_F = 'roughnessFactor = mix( roughnessFactor, 0.92, gTileGrout );';
  const TILE_NORMAL_F = 'normal = normalize( normal + ( vTAxisU * gTileBev.x + vTAxisV * gTileBev.y ) * uTileBevel );';
  /**
   * 把瓷砖图案接进标准材质的着色器。o：top 立面砖行从哪往下排（局部 y）、gw 砖缝半宽（占砖宽的比例）、vary 砖面深浅差、bevel 砖缘斜面强度、
   * grout 填缝色、accent 最上面一行砖的点缀色（accentMix 是它的比例）
   */
  function tileShader(sh, tile, o = {}) {
    sh.uniforms.uTile = { value: tile };
    sh.uniforms.uTileTop = { value: o.top ?? 0 };
    sh.uniforms.uTileO = { value: new THREE.Vector3( o.ox ?? 0, 0, o.oz ?? 0 ) };
    sh.uniforms.uTileVar = { value: o.vary ?? 0.12 };
    sh.uniforms.uTileGw = { value: o.gw ?? 0.06 };
    sh.uniforms.uTileBevel = { value: o.bevel ?? 0.3 };
    sh.uniforms.uTileAccent = { value: o.accent ? (o.accentMix ?? 0.6) : 0 };
    sh.uniforms.uGrout = { value: new THREE.Color(o.grout ?? 0xffffff) };
    sh.uniforms.uAccent = { value: new THREE.Color(o.accent ?? 0x000000) };
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\n' + TILE_PARS_V)
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n' + TILE_MAIN_V);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + TILE_PARS_F)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + TILE_COLOR_F)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + TILE_ROUGH_F)
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + TILE_NORMAL_F);
  }
  /** 池沿砖：釉面瓷砖（方砖 + 填缝 + 砖缘斜面），比石材池沿更白、更亮 */
  function tileMat(color, tile, o = {}) {
    const m = new THREE.MeshStandardMaterial({ color, roughness: o.rough ?? 0.3, metalness: 0 });
    m.onBeforeCompile = (sh) => tileShader(sh, tile, o);
    m.customProgramCacheKey = () => 'poolTile';
    wrapMaterial(m);
    return m;
  }
  /** map：给池底铺一张贴图（喷泉池底用石材颗粒贴图，和矮石沿同一张）；tile > 0 时再铺上瓷砖图案 */
  function causticMat(color, tile = 0, map = null, o = {}) {
    const m = new THREE.MeshStandardMaterial({ color, map, roughness: o.rough ?? 0.55, metalness: 0 });
    const ft = !!o.ft; // 喷泉池底：夜里的焦散换成水下灯的暖色
    const pl = ft && !!o.pl; // 泳池池底：暖色焦散只留在靠池壁的一圈，越往池心越淡（hw / hd 是池内半宽、半深）
    const ftOnly = ft && !pl; // 只有喷泉池底（泳池池底也走 ft，但不该跟着喷泉一起变亮）
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = waterU;
      if (ft) sh.uniforms.uFtGlow = FT_GLOW;
      if (pl) sh.uniforms.uCShore = { value: new THREE.Vector2(o.hw, o.hd) };
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nvarying vec3 vCPos;')
        .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvCPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform float uTime;\nvarying vec3 vCPos;\n' + CAUSTIC_GLSL + (ft ? '\nuniform float uFtGlow;' : '') + (pl ? '\nuniform vec2 uCShore;' : ''))
        .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
          {
            vec3 cUp = normalize( ( viewMatrix * vec4( 0.0, 1.0, 0.0, 0.0 ) ).xyz );
            float cTop = smoothstep( 0.5, 0.9, dot( normalize( vNormal ), cUp ) );
            vec3 cCol = vec3( 0.42, 0.78, 1.0 );
            float cK = 0.5;
            #ifdef FT_GLOW
            cCol = mix( cCol, vec3( 1.0, 0.52, 0.16 ), uFtGlow );
            cK = mix( cK, 0.42, uFtGlow ) * mix( 1.0, FT_GAIN, uFtGlow * FT_ONLY ); // FT_ONLY：1 = 喷泉池底，0 = 泳池池底（泳池不跟着喷泉变亮）；白天 uFtGlow = 0，画面不变
            #endif
            #ifdef PL_EDGE
            // 壁灯照不到池心：池底的暖色焦散越往池心越淡（与水面的发光用同一条衰减曲线）
            float plR = smoothstep( 2.8, 0.12, min( uCShore.x - abs( vLPos.x ), uCShore.y - abs( vLPos.z ) ) );
            cK *= mix( 0.35, 1.0, plR * plR );
            #endif
            totalEmissiveRadiance += cCol * caustic( vCPos.xz * 1.5, uTime * 0.8 ) * cK * cTop;
          }`);
      tileShader(sh, tile, o);
    };
    m.customProgramCacheKey = () => 'caustic' + (tile > 0 ? 'T' : '') + (ft ? 'F' : '') + (pl ? 'P' : '');
    if (ft) { m.defines.FT_GLOW = 1; m.defines.FT_GAIN = glslF(FT_GAIN); m.defines.FT_ONLY = glslF(ftOnly ? 1 : 0); }
    if (pl) m.defines.PL_EDGE = 1;
    wrapMaterial(m);
    return m;
  }

  await tick('铺设地面', 0);
  // ---------- 地面 ----------
  // 草地、地砖、沥青用生图模型生成的 1K 贴图（assets/tex，data URL 内嵌），镜像重复保证边缘无接缝；
  // 同一张贴图兼作凹凸图，草地另加大尺度明暗变化以打散平铺感。
  const soil = soilMask(hard); // 草地的泥土遮罩：地面着色器与草叶共用
  W.soilAt = soil.at; // 调试用：查某处的露土程度
  const grassTex = texOf('grass', texGrass, 600, 600); // 2400 米的地面，每 4 米重复一次
  const paverTex = texOf('paver', texPaver);
  const asphaltTex = texOf('asphalt', texAsphalt);
  const ground = new THREE.Mesh(
    // 细分：超大三角形在低机位下深度插值误差很大，会把只高出 0.02 米的路面「吃掉」（路面被草地盖住）
    new THREE.PlaneGeometry(2400, 2400, 60, 60).rotateX(-Math.PI / 2), // 一直铺到雾的尽头，地平线处与天空自然衔接
    (() => {
      const m = new THREE.MeshStandardMaterial({ map: grassTex, roughness: 0.9 });
      if (TEX.grass) {
        const n = nrmOf('grass', 600, 600);
        if (n) { m.normalMap = n; m.normalScale.set(0.8, 0.8); } else { m.bumpMap = grassTex; m.bumpScale = 1.0; }
        tintMat(m, 0x6cbf4a, 'grass'); groundPatch(m, 'grass', { detail: 0.6, max: 1.45, macro: 0.55, hue: 0.14, near: { k: GRASS_NEAR_K, d: new THREE.Vector2(GRASS_LOD.value.x * 0.5, GRASS_LOD.value.x * 1.8) }, soil: { map: soil.tex, min: new THREE.Vector2(soil.X0, soil.Z0), inv: new THREE.Vector2(1 / (soil.X1 - soil.X0), 1 / (soil.Z1 - soil.Z0)) } });
      }
      return m;
    })(),
  );
  ground.receiveShadow = true;
  root.add(ground);

  // rough：粗糙度。铺砖与沥青带一点镜面反射（掠射角会映出天空，砖面凹凸上会有细碎高光），不再是一片死哑
  const flatMat = (map, offset, nrmName, k, rough = 0.95) => {
    const m = new THREE.MeshStandardMaterial({ map, roughness: rough, polygonOffset: true, polygonOffsetFactor: offset, polygonOffsetUnits: offset });
    const n = nrmOf(nrmName);
    if (n) { m.normalMap = n; m.normalScale.set(k, k); } else { m.bumpMap = map; m.bumpScale = k; }
    return m;
  };
  const PAVE_TILE = 2.6; // 红色人字铺砖贴图每次重复对应的米数（约 0.3 米长的砖）
  const paverMat = flatMat(paverTex, -2, 'paver', 1.0, 0.46), asphaltMat = flatMat(asphaltTex, -1, 'asphalt', 0.8, 0.62);
  if (TEX.paver) { tintMat(paverMat, 0xbf5b40, 'paver'); groundPatch(paverMat, 'paver', { detail: 0.9, max: 1.6, macro: 0.3 }); } // 红陶色人字铺砖（贴图自带深色砖缝）
  if (TEX.asphalt) { tintMat(asphaltMat, 0x666a72, 'asphalt'); groundPatch(asphaltMat, 'asphalt', { detail: 0.9, max: 1.6, macro: 0.35 }); }
  /** 按世界坐标铺 uv：相邻地面片之间的人字纹连续，不会各自从头开始 */
  function worldUV(g, x, z, tile) {
    const p = g.attributes.position, uv = g.attributes.uv;
    for (let i = 0; i < uv.count; i++) uv.setXY(i, (p.getX(i) + x) / tile, (p.getZ(i) + z) / tile);
  }
  function flat(w, d, x, z, y, mat, tile = 2) {
    // 每 8 米切一刀：薄薄的路面片紧贴地面，三角形太大时深度插值误差会让它时隐时现
    const g = new THREE.PlaneGeometry(w, d, Math.max(1, Math.ceil(w / 8)), Math.max(1, Math.ceil(d / 8))).rotateX(-Math.PI / 2);
    worldUV(g, x, z, tile);
    const m = new THREE.Mesh(g, mat);
    m.position.set(x, y, z);
    m.receiveShadow = true;
    root.add(m);
    return m;
  }
  // 红砖小路 + 路缘石（sides 为需要收边的边：n/s/e/w；通往广场、房子、温室、工具棚的一端不收）
  function path(w, d, x, z, sides, a0, a1) {
    flat(w, d, x, z, 0.012, paverMat, PAVE_TILE);
    const c = 0.22, h = 0.1, o = c / 2 - 0.02, mid = (a0 + a1) / 2, len = a1 - a0;
    if (sides.includes('n')) box(len, h, c, T.pave, mid, h / 2, z - d / 2 - o, 0, 'pave');
    if (sides.includes('s')) box(len, h, c, T.pave, mid, h / 2, z + d / 2 + o, 0, 'pave');
    if (sides.includes('w')) box(c, h, len, T.pave, x - w / 2 - o, h / 2, mid, 0, 'pave');
    if (sides.includes('e')) box(c, h, len, T.pave, x + w / 2 + o, h / 2, mid, 0, 'pave');
  }
  path(21.5, 4, 20.75, 0, 'ns', 10.5, 29.5);
  path(20, 4, -20, 0, 'ns', -29.4, -10.5);
  path(4, 14, 0, -17, 'ew', -23.9, -10.5);
  path(4, 12.9, 0, 16.95, 'ew', 10.5, 22.9);
  flat(14.5, 68, 38.75, 0, 0.02, asphaltMat, 4);
  {
    const g = new THREE.CircleGeometry(10.5, 56).rotateX(-Math.PI / 2);
    worldUV(g, 0, 0, PAVE_TILE);
    const m = new THREE.Mesh(g, paverMat);
    m.position.y = 0.012; m.receiveShadow = true;
    root.add(m);
  }
  // 广场路缘：四条小路的入口处断开
  for (let k = 0; k < 4; k++) B.add(torusGeo(10.5, 0.16, 1.129, 20), T.pave, compose(0, 0.03, 0, Math.PI / 2, 0, 0.2209 + k * Math.PI / 2), 'pave');
  for (let z = -31; z <= 31; z += 5) if (z !== 0) box(0.16, 0.02, 2.2, 0xf2d94a, 39, 0.035, z);
  // 斑马线与井盖
  for (let x = 32.4; x < 45.6; x += 1.1) box(0.55, 0.02, 3.4, 0xf2efe6, x, 0.035, 0);
  cyl(0.62, 0.62, 0.016, 0x6b6f76, 36.2, 0.03, -19, 0, 0, 0, 18);
  cyl(0.48, 0.48, 0.022, 0x3a3d42, 36.2, 0.032, -19, 0, 0, 0, 18);
  // 路面细节：裂缝、排水篦子
  const crack = (x, z, yaw, n) => {
    let cx = x, cz = z, a = yaw;
    for (let i = 0; i < n; i++) {
      const l = rand(0.35, 0.9);
      box(rand(0.012, 0.03), 0.006, l, 0x24262a, cx + Math.sin(a) * l / 2, 0.023, cz + Math.cos(a) * l / 2, a);
      cx += Math.sin(a) * l; cz += Math.cos(a) * l; a += rand(-0.55, 0.55);
    }
  };
  for (const [x, z, yaw, n] of [[33.2, -8, 0.4, 5], [41.5, 16.5, 2.1, 6], [36.5, -27, 1.2, 4], [43.8, -3.5, 0.2, 5], [34.2, 8.5, 2.6, 4], [40.2, 29, 1.7, 5], [44.5, 21, 0.9, 4]]) crack(x, z, yaw, n);
  for (const z of [-16, 6, 24]) {
    box(0.42, 0.014, 0.72, 0x2b2d31, 31.72, 0.026, z);
    for (let i = 0; i < 4; i++) box(0.05, 0.016, 0.6, 0x0e0f11, 31.56 + i * 0.105, 0.027, z);
  }

  // ---------- 地面积水 ----------
  // 雨后留在地面低洼处的一洼水：水面用平面反射映出周围的树、房子和角色（低画质时退回天空环境反射）；
  // 噪声把边缘啃成不规则的形状，外圈是一道颜色更深的湿痕。涟漪扰动法线，掠射角下接近镜面。
  const PUD_Y = 0.028;
  const POOL_Y = 0.28; // 泳池水面高度（比池沿顶低约 0.1）
  // [x, z, 半径, 横向拉伸, 纵向拉伸, 旋转, 0 = 铺装地面 / 1 = 草地, 边缘噪声强度（可选，默认 1）]
  const PUDDLES = [
    // 街道（沥青）
    [34.6, -22.0, 2.5, 1.25, 0.8, 0.3, 0], [41.0, -6.2, 2.9, 1.0, 1.3, -0.2, 0], [36.2, 4.6, 2.1, 1.3, 0.85, 0.5, 0],
    [43.4, 25.6, 2.3, 1.1, 0.9, 0.1, 0], [33.8, 12.6, 1.7, 0.9, 1.2, 0.8, 0], [39.6, -27.6, 2.0, 1.3, 0.8, -0.4, 0],
    [44.2, 2.6, 1.5, 1.0, 1.0, 0, 0], [35.4, 30.2, 2.2, 1.2, 0.8, 0.2, 0], [41.2, 19.6, 1.5, 1.2, 0.8, -0.6, 0],
    // 小路、广场与房车营地（红砖）
    [15.2, 0.5, 1.25, 1.2, 0.8, 0.2, 0], [23.6, -0.6, 1.4, 1.3, 0.75, -0.15, 0], [27.4, 0.4, 0.95, 1.1, 0.8, 0.4, 0],
    [-14.6, -0.5, 1.3, 1.25, 0.8, -0.25, 0], [-24.2, 0.7, 1.15, 1.1, 0.85, 0.3, 0],
    [0.3, -20.6, 1.25, 1.1, 0.85, 0.1, 0], [-0.5, 20.2, 1.2, 1.2, 0.8, -0.3, 0],
    // 长椅 (7.3, 7.3) 旁那洼：挪到离长椅约 1.5 米处，边缘噪声加强到 1.5 倍，轮廓更不规则
    [4.33, 6.07, 1.5, 1.15, 0.9, 2.272, 0, 1.5], [-4.4, -7.4, 1.5, 1.2, 0.85, -0.5, 0], [7.6, -5.6, 1.3, 1.0, 1.1, 0.2, 0], [-8.2, 4.6, 1.4, 1.2, 0.85, 0.9, 0],
    [1.9, 23.6, 1.0, 1.2, 0.8, 0.1, 0], [-4.9, 23.9, 0.9, 1.1, 0.85, -0.3, 0],
    // 草地（浅洼）
    [-16.6, -11.6, 1.6, 1.2, 0.85, 0.4, 1], [16.2, 11.8, 1.7, 1.1, 0.9, -0.3, 1], [18.4, -8.6, 1.4, 1.25, 0.8, 0.2, 1],
    [-18.2, 9.6, 1.5, 1.0, 1.2, 0.7, 1], [5.6, -14.2, 1.2, 1.2, 0.85, -0.2, 1], [-9.2, -5.4, 1.1, 1.1, 0.9, 0.5, 1],
    [24.6, 20.4, 1.3, 1.2, 0.8, 0.3, 1], [-25.6, -14.6, 1.4, 1.15, 0.85, -0.4, 1], [8.2, 11.2, 1.1, 1.2, 0.8, 0.1, 1],
    [-5.0, -17.0, 1.2, 1.0, 1.15, 0.6, 1], [14.5, 26.5, 1.5, 1.2, 0.8, -0.5, 1],
  ];
  const inPuddle = (x, z, k = 1) => {
    for (let i = 0; i < PUDDLES.length; i++) {
      const p = PUDDLES[i], dx = x - p[0], dz = z - p[1], c = Math.cos(p[5]), s = Math.sin(p[5]);
      if (Math.hypot((c * dx + s * dz) / p[3], (-s * dx + c * dz) / p[4]) < p[2] * k) return true;
    }
    return false;
  };
  W.puddleAt = (x, z) => inPuddle(x, z, 0.8);
  // 积水周围的泥泞：水面外一圈（约半米到一米）露湿泥，草也稀矮——水洼像是洼在泥里，而不是贴在草上
  soil.ring((x, z) => {
    let q = 9;
    for (let i = 0; i < PUDDLES.length; i++) {
      const p = PUDDLES[i], dx = x - p[0], dz = z - p[1], c = Math.cos(p[5]), s = Math.sin(p[5]);
      q = Math.min(q, Math.hypot((c * dx + s * dz) / p[3], (-s * dx + c * dz) / p[4]) / p[2]);
    }
    q += 0.10 * Math.sin(x * 1.9 + z * 1.1) + 0.06 * Math.sin(x * 3.3 - z * 2.7 + 1.7); // 轮廓别太圆
    const t = Math.min(1, Math.max(0, (2.1 - q) / 0.75)); // 贴着水面是成片的湿泥，往外草逐渐变稀（草叶从 1.3 倍半径处开始长）
    return t * t * (3 - 2 * t);
  });
  // 广场四角：从小路边缘到四角长花坛外沿、从广场路缘到花坛外端再往外（连同新挪过来的灌木花箱周围）原先是成片的裸土。
  // 这里把露土压到「稀草」的程度——草还长，只是随机地稀一些、矮一点、偏黄一点，不再秃：
  // 上限 0.40 比着色器里露土的起点 0.66 减去边缘噪声 0.21 还低，所以角上不会再出现泥土斑块；
  // 哪里稀、哪里密由一层与露土无关的噪声决定（一米多宽的斑块），外缘 1 米渐隐回原样。
  const soilKeep = soil.freeze(); // 野花摆放仍按压低前的遮罩：角上原本是裸土的地方不长花，花的分布和改动前一样
  const soilStep = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  soil.cap((x, z, vn) => {
    const ax = Math.abs(x), az = Math.abs(z);
    if (ax < 1.8 || az < 1.8) return 1; // 小路本身是铺装，不动；压到路缘石外沿（2.2 米）再往里 0.4 米，路缘外侧那条草带采样时不会带进没压过的遮罩
    const k = (1 - soilStep(18.5, 19.5, ax)) * (1 - soilStep(10.4, 11.4, az)); // 1 = 角内，0 = 角外
    if (k <= 0) return 1;
    const p = vn(x * 0.55 + 71.3, z * 0.55 + 13.9) * 0.65 + vn(x * 1.37 + 5.9, z * 1.37 + 47.1) * 0.35; // 稀草斑块
    return 1 - k * (1 - (0.08 + 0.32 * soilStep(0.4, 0.58, p)));
  });
  const puddleU = {
    uTime: waterU,
    uReflTex: { value: null },
    uReflMatrix: { value: new THREE.Matrix4() },
    uReflOn: { value: 0 },
  };
  W.puddleU = puddleU; // 调试用
  {
    const n = PUDDLES.length;
    const pos = new Float32Array(n * 12), pud = new Float32Array(n * 16), pud2 = new Float32Array(n * 16), pud3 = new Float32Array(n * 4), idx = new Uint16Array(n * 6);
    PUDDLES.forEach((p, i) => {
      // 四边形按湿痕椭圆的长短轴收紧并跟着转：湿痕最远到归一化距离 1.3 + 噪声 0.31，取 1.62 倍留足余量。
      // 原来是边长 3×半径×拉伸的大方块，边缘外一大圈像素也要跑完整的着色器，白白浪费
      const wild = p[7] ?? 1, pad = 1.62 + 0.31 * (wild - 1); // 噪声更强的水洼边缘外推得更远：余量按 0.31 × 额外强度放大（wild = 1 时仍是 1.62）
      const ax = p[2] * p[3] * pad, az = p[2] * p[4] * pad, c = Math.cos(p[5]), s = Math.sin(p[5]), b = i * 4;
      const corner = (qx, qz) => [p[0] + c * ax * qx - s * az * qz, PUD_Y, p[1] + s * ax * qx + c * az * qz];
      pos.set([...corner(-1, -1), ...corner(1, -1), ...corner(1, 1), ...corner(-1, 1)], i * 12);
      for (let k = 0; k < 4; k++) {
        pud.set([p[0], p[1], p[2], i * 1.37 + 0.5], (b + k) * 4);
        pud2.set([p[3], p[4], p[5], p[6]], (b + k) * 4);
        pud3[b + k] = wild;
      }
      idx.set([b, b + 2, b + 1, b, b + 3, b + 2], i * 6);
    });
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('aPud', new THREE.BufferAttribute(pud, 4));
    geo.setAttribute('aPud2', new THREE.BufferAttribute(pud2, 4));
    geo.setAttribute('aPud3', new THREE.BufferAttribute(pud3, 1));
    geo.setIndex(new THREE.BufferAttribute(idx, 1));
    const mat = new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.05, metalness: 0, transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -3, polygonOffsetUnits: -3 });
    mat.onBeforeCompile = (sh) => {
      Object.assign(sh.uniforms, puddleU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', `#include <common>
          attribute vec4 aPud; attribute vec4 aPud2; attribute float aPud3;
          uniform mat4 uReflMatrix;
          varying vec4 vPud; varying vec4 vPud2; varying vec3 vWPos; varying vec4 vRefl; flat varying float vPud3; // 不插值：同一洼水的四个顶点取值相同，别的水洼拿到的就是精确的 1.0`)
        .replace('#include <begin_vertex>', `#include <begin_vertex>
          vPud = aPud; vPud2 = aPud2; vPud3 = aPud3;
          vWPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
          vRefl = uReflMatrix * vec4( vWPos, 1.0 );`);
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', `#include <common>
          uniform sampler2D uReflTex; uniform float uReflOn; uniform float uTime;
          varying vec4 vPud; varying vec4 vPud2; varying vec3 vWPos; varying vec4 vRefl; flat varying float vPud3;
          float pudMask = 0.0, pudWet = 0.0; vec2 pudG = vec2( 0.0 );
          float pHash( vec2 p ) { vec3 p3 = fract( vec3( p.xyx ) * vec3( 0.1031, 0.1030, 0.0973 ) ); p3 += dot( p3, p3.yzx + 33.33 ); return fract( ( p3.x + p3.y ) * p3.z ); }
          float pNoise( vec2 p ) { vec2 i = floor( p ), f = fract( p ); f = f * f * ( 3.0 - 2.0 * f );
            return mix( mix( pHash( i ), pHash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( pHash( i + vec2( 0.0, 1.0 ) ), pHash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y ); }
          float pFbm( vec2 p ) { return pNoise( p ) * 0.55 + pNoise( p * 2.17 + 5.3 ) * 0.3 + pNoise( p * 4.9 + 1.7 ) * 0.15; }`)
        .replace('#include <clipping_planes_fragment>', `#include <clipping_planes_fragment>
          {
            // 到洼地中心的归一化距离 + 噪声：水面（pudMask）与外圈湿痕（pudWet）
            vec2 q = vWPos.xz - vPud.xy;
            float cr = cos( vPud2.z ), sr = sin( vPud2.z );
            q = vec2( cr * q.x + sr * q.y, - sr * q.x + cr * q.y ) / vPud2.xy;
            float e0 = length( q ) / vPud.z;
            if ( e0 > 1.75 + 0.31 * ( vPud3 - 1.0 ) ) discard; // 噪声最多把边缘外推 0.31 × 强度，再远一定没有水也没有湿痕：连噪声都不用算
            float e = e0 + ( pFbm( vWPos.xz * 1.15 + vPud.w * 13.7 ) - 0.5 ) * 0.62 * vPud3;
            pudMask = 1.0 - smoothstep( 0.76, 0.9, e );
            pudWet = 1.0 - smoothstep( 0.88, 1.3, e );
            if ( pudWet < 0.004 ) discard; // 提前丢弃：后面的光照、阴影、反射采样全都跳过
            // 湿地面：铺装地偏冷灰、草地偏橄榄褐
            diffuseColor.rgb = mix( vec3( 0.045, 0.05, 0.055 ), vec3( 0.05, 0.045, 0.025 ), vPud2.w );
          }`)
        .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
          {
            vec2 wp = vWPos.xz;
            pudG = vec2( 5.0, 3.0 ) * cos( dot( wp, vec2( 5.0, 3.0 ) ) + uTime * 1.5 ) * 0.006
                 + vec2( -3.5, 6.0 ) * cos( dot( wp, vec2( -3.5, 6.0 ) ) - uTime * 2.0 ) * 0.005
                 + vec2( 11.0, -8.0 ) * cos( dot( wp, vec2( 11.0, -8.0 ) ) + uTime * 3.1 ) * 0.0022;
            vec3 wn = normalize( vec3( - pudG.x, 1.0, - pudG.y ) );
            normal = normalize( ( viewMatrix * vec4( wn, 0.0 ) ).xyz );
          }`)
        .replace('#include <opaque_fragment>', `{
            float ndv = saturate( dot( normal, normalize( vViewPosition ) ) );
            float F = mix( 0.12, 1.0, pow( 1.0 - ndv, 2.4 ) );
            float k = pudMask * F * uReflOn;
            vec2 ruv = vRefl.xy / vRefl.w + pudG * 0.25 * clamp( 4.0 / vRefl.w, 0.25, 1.0 );
            vec3 refl = texture2D( uReflTex, clamp( ruv, 0.002, 0.998 ) ).rgb;
            outgoingLight = mix( outgoingLight, refl + reflectedLight.directSpecular, k );
            diffuseColor.a = mix( pudWet * 0.48, 1.0, max( k, pudMask * F * 0.4 ) );
            if ( diffuseColor.a < 0.004 ) discard;
          }
          #include <opaque_fragment>`);
    };
    mat.customProgramCacheKey = () => 'puddle';
    wrapMaterial(mat);
    const mesh = new THREE.Mesh(geo, mat);
    mesh.receiveShadow = true;
    mesh.renderOrder = 1;
    root.add(mesh);
    W.puddles = mesh;
  }
  {
    // 红砖地面：粗糙度调低后砖面有细碎的太阳高光；掠射角下再映出周围的树、房子和角色（复用积水的平面反射），
    // 砖面凹凸让倒影随砖块起伏。倒影只占一小部分，砖面仍以自身的漫反射为主。
    const prev = paverMat.onBeforeCompile, prevKey = paverMat.customProgramCacheKey.call(paverMat);
    paverMat.onBeforeCompile = (sh, r) => {
      prev.call(paverMat, sh, r);
      Object.assign(sh.uniforms, puddleU);
      sh.vertexShader = sh.vertexShader
        .replace('#include <common>', '#include <common>\nuniform mat4 uReflMatrix;\nvarying vec4 vRefl;')
        .replace('#include <project_vertex>', '#include <project_vertex>\n\tvRefl = uReflMatrix * vec4( ( modelMatrix * vec4( transformed, 1.0 ) ).xyz, 1.0 );');
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uReflTex; uniform float uReflOn;\nvarying vec4 vRefl;')
        .replace('#include <opaque_fragment>', `{
            float gNdv = saturate( dot( normal, normalize( vViewPosition ) ) );
            float gF = mix( 0.02, 0.5, pow( 1.0 - gNdv, 3.5 ) );
            vec2 gUv = vRefl.xy / vRefl.w + ( normal.xy - nonPerturbedNormal.xy ) * 0.035;
            vec3 gRefl = texture2D( uReflTex, clamp( gUv, 0.002, 0.998 ) ).rgb;
            outgoingLight = mix( outgoingLight, gRefl + reflectedLight.directSpecular, gF * uReflOn * 0.34 );
          }
          #include <opaque_fragment>`);
    };
    paverMat.customProgramCacheKey = () => prevKey + '|gloss';
  }
  if (opts.renderer) {
    const refl = new PlanarReflection(opts.renderer, scene, PUD_Y, GRASS_CLIP);
    refl.scale = isHi(quality) ? 0.42 : 0.34; // 倒影的开销主要在几何而不在分辨率：0.5 → 0.42 只差 0.14% 的像素
    refl.enabled = quality !== 'low';
    W.reflect = refl;
    refl.lod = GRASS_LOD;
    // 泳池水面比地面积水高 0.25 米，倒影单独渲染一张（只有泳池在画面里时才渲染）
    const pr = new PlanarReflection(opts.renderer, scene, POOL_Y, GRASS_CLIP);
    pr.scale = isHi(quality) ? 0.34 : 0.3;
    pr.enabled = quality !== 'low';
    W.poolReflect = pr;
    pr.lod = GRASS_LOD;
  }

  // ---------- 门廊木板 ----------

  // 广场、小路、人行道改用红色人字铺砖贴图（砖缝由贴图与凹凸提供）；门廊仍是一块块带倒角的木板（实例化）。
  {
    const GAP = 0.014;
    // 人行道：砖顶与碰撞体同高（0.15），侧面的深色路缘露在下面
    flat(2, 68, 30.5, 0, 0.122, paverMat, PAVE_TILE);
    // 门廊木板：沿 x 方向铺 70 块
    const planks = [];
    for (let z = -7; z < 6.99; z += 0.2) planks.push(-32, 0.56 + rand(-0.002, 0.002), z + 0.1, 0, 4 - GAP, 0.2 - GAP, rand(0.9, 1.08));
    root.add(slabMesh(planks, TEX.wood || null, tintOf(0xc08a4a, 'wood'), [0.1176, 2.3529], true, 'wood'));
  }

  await tick('烘焙天空与光照', 0.14);
  // ---------- 天空 / 光照 ----------
  // 物理天空（Preetham 大气散射 + 程序化云）。太阳方向同时驱动平行光、阴影与环境光贴图，三者保持一致。
  // 傍晚的斜阳：仰角约 36°，影子更长、暖色阳光与蓝色天光的对比更强，树冠缝隙里透下来的光柱也更长
  const sunDir = new THREE.Vector3(0.55, 0.588, 0.59).normalize();
  SUN_DIR.copy(sunDir); // 角色边缘光用同一个太阳方向
  // 天气分区：植物方（西）是晴天，僵尸方（东）雨过天晴——云（sky.js 的烘焙）、地面云影、雾与体积光都按这个方位分
  const WX_N = new THREE.Vector2(0.97, 0.24).normalize(); // 分界线法线（指向僵尸方）
  const MIST = [0.5, 0.56, 0.6]; // 雨后水雾的颜色（线性空间）：比地平线的蓝灰一些、更亮一点
  CLOUD_U.uCloudSun.value.set((sunDir.x / sunDir.y) * 120, (sunDir.z / sunDir.y) * 120); // 云层按 120 米高算
  const sky = new Sky();
  sky.scale.setScalar(20000);
  sky.frustumCulled = false;
  sky.renderOrder = -10;
  // Preetham 模型的原始辐亮度比场景其它部分高一个量级，sky.js 用 skyExposure 统一缩放到与太阳光同一曝光档位
  // 天空贴图（生图模型生成，assets/tex/tex_sky.jpg）：只用来投地面的云影；天空里的云是程序化积云（src/sky.js）
  CLOUD_U.uCloudMap.value = TEX.sky || null;
  CLOUD_U.uCloudAmt.value = TEX.sky ? 0.35 : 0;
  W.cloud = CLOUD_U; // 调试用：可在控制台里改 uCloudAmt / uCloudOff 现场调云影
  // 体积云：加载时把云量与光照烘焙进一张立方体贴图（软件渲染器自动降到 512）
  const soft = opts.renderer ? isSoftwareGL(opts.renderer) : true;
  const cloudCube = opts.renderer ? bakeCloud(opts.renderer, soft
    ? { size: 384, sunDir, rays: 1, raySteps: 8 }
    : { size: isHi(quality) ? 1024 : 768, sunDir, rays: 2 }) : null;
  const SKY_U = {
    uSkyMap: { value: TEX.sky || null },
    uSkyGain: { value: 1.0 },
    uSkyScale: { value: 0.22 },
    uSkyOffset: { value: new THREE.Vector2(0.13, 0.41) },
    uSkyMix: { value: TEX.sky || cloudCube ? 1 : 0 },
    uCloudCube: { value: cloudCube },
    uCloudOn: { value: cloudCube ? 1 : 0 },
    uCloudRim: { value: 1.0 },
    uWxAz: { value: WX_N },
    uMist: { value: new THREE.Color(MIST[0], MIST[1], MIST[2]) },
    uNight: { value: 0 }, // 1 = 夜晚（夜空、星星与月亮见 sky.js）
    uMoonTex: { value: TEX.moon || null }, // 月面贴图（生图模型生成，见 tex.js）
  };
  W.skyU = SKY_U; // 调试用：云的受光 / 背光颜色与强度
  W.cloudRebake = cloudCube ? cloudCube.rebake : null; // 调试用：改完外形参数后重新烘焙
  const tuneSky = (m) => patchSky(m, SKY_U);
  tuneSky(sky.material);
  const su = sky.material.uniforms;
  su.turbidity.value = 3;
  su.rayleigh.value = 1.7;
  su.mieCoefficient.value = 0.004;
  su.mieDirectionalG.value = 0.82;
  su.sunPosition.value.copy(sunDir);
  su.cloudCoverage.value = 0.42;
  su.cloudDensity.value = 0.5;
  su.cloudElevation.value = 0.5;
  su.showSunDisc.value = 1; // 太阳圆盘与光晕由着色器绘制（环境光贴图里关闭，避免出现两个太阳）
  scene.add(sky);
  W.sky = sky;
  // 绘制顺序：天空占的屏幕面积大、又被地面和物体挡住大半，先画的话被挡住的像素也要跑一遍昂贵的大气散射 + 云层着色器。
  // 把它挪到不透明物体的最后画，靠深度测试只着色真正露出来的像素，画面逐像素相同。
  // 但实测没有收益（ABBA 交错 10 轮：主通道 ±0.06 ms、整帧 ±0.07 ms，都在噪声内），所以默认仍是天空最先画；
  // W.setDrawOrder(true) 可以切过去复核。
  // （地面同理能省一点，但它和草叶根部、站在草里的角色有深度相等的地方，后画会盖掉几十个像素，所以没有动。）
  W.setDrawOrder = (skyLate) => { sky.renderOrder = skyLate ? 8 : -10; };

  // 环境光贴图（IBL）：用同一片天空（去掉日面）烘焙成预滤波环境贴图。
  // 天空光提供环境漫反射与高光，地面圆盘提供草地的绿色反弹光；因此不再需要半球光。
  if (opts.renderer) try {
    const envScene = new THREE.Scene();
    const envSky = new Sky();
    envSky.scale.setScalar(20000);
    envSky.frustumCulled = false;
    const eu = envSky.material.uniforms;
    for (const k of ['turbidity', 'rayleigh', 'mieCoefficient', 'mieDirectionalG', 'cloudCoverage', 'cloudDensity', 'cloudElevation']) eu[k].value = su[k].value;
    eu.sunPosition.value.copy(sunDir);
    eu.showSunDisc.value = 0;
    tuneSky(envSky.material);
    envScene.add(envSky);
    // 地面圆盘：草地被阳光与天空照亮后向上反弹的绿色光
    const floor = new THREE.Mesh(
      new THREE.CircleGeometry(9000, 24).rotateX(-Math.PI / 2),
      new THREE.MeshBasicMaterial({ color: new THREE.Color(0.2, 0.27, 0.11) }),
    );
    floor.position.y = -3;
    envScene.add(floor);
    const pmrem = new THREE.PMREMGenerator(opts.renderer);
    W.env = pmrem.fromScene(envScene, 0, 1, 40000).texture;
    pmrem.dispose();
    // 取地平线上方一小条天空的辐亮度作为雾色（线性空间），远景因此自然融入天空，不会出现「雾色与天空对不上」
    const hz = new THREE.WebGLRenderTarget(8, 8, { type: THREE.HalfFloatType, depthBuffer: false });
    const hzCam = new THREE.PerspectiveCamera(40, 1, 0.1, 100);
    hzCam.position.set(0, 2, 0);
    hzCam.lookAt(0, 2 - 8.75, -100); // 俯 5°：8 行像素每行 5°，第 6 行（自下而上）正好是地平线上方 0°~5°
    const prevRT = opts.renderer.getRenderTarget();
    opts.renderer.setRenderTarget(hz);
    opts.renderer.render(envScene, hzCam);
    const buf = new Uint16Array(256);
    opts.renderer.readRenderTargetPixels(hz, 0, 0, 8, 8, buf);
    opts.renderer.setRenderTarget(prevRT);
    hz.dispose();
    let hr = 0, hg = 0, hb = 0;
    for (let i = 40; i < 48; i++) { hr += THREE.DataUtils.fromHalfFloat(buf[i * 4]); hg += THREE.DataUtils.fromHalfFloat(buf[i * 4 + 1]); hb += THREE.DataUtils.fromHalfFloat(buf[i * 4 + 2]); }
    W.horizon = new THREE.Color(hr / 8, hg / 8, hb / 8);
    if (gi) gi.captureSky(opts.renderer, envScene);
    envSky.geometry.dispose(); envSky.material.dispose(); floor.geometry.dispose(); floor.material.dispose();
    scene.environment = W.env;
    scene.environmentIntensity = 0.44; // 新天空（蓝天 + 白云）比原来的程序化天空亮约 40%，按亮度配平环境光；天光略强，阴影里偏蓝、不死黑
  } catch (err) {
    // 极少数设备不支持浮点渲染目标：退回半球光，画面不会变黑
    console.warn('环境光贴图烘焙失败，改用半球光', err);
    scene.add(new THREE.HemisphereLight(0xe8f3ff, 0x9c9a7c, 0.5));
  }

  const dayFog = W.horizon ? W.horizon.clone().multiplyScalar(0.92) : new THREE.Color(0xcfe2f2);
  const fogLum = Math.max(1e-3, 0.2126 * dayFog.r + 0.7152 * dayFog.g + 0.0722 * dayFog.b); // 白天的雾色亮度：着色器里按它判断现在离白天有多远
  // 雾：颜色取自天空地平线。指数雾、浓度很低——近处几乎不受影响，只让 40 米开外的树篱、房子、围栏
  // 逐层变淡一点（空气透视），远处的地面一直融进地平线
  // 着色器里的雾：距离雾之外再加两样——朝太阳一侧的雾被照成暖色（空气透视里的「太阳散射」），高度越高雾越薄。
  // 太阳方向是常量，直接写进着色器片段，省掉给所有材质加 uniform。
  {
    const f = (v) => v.toFixed(4);
    THREE.ShaderChunk.fog_pars_vertex = '#ifdef USE_FOG\n\tvarying float vFogDepth;\n\tvarying vec3 vFogDir;\n#endif';
    THREE.ShaderChunk.fog_vertex = '#ifdef USE_FOG\n\tvFogDepth = - mvPosition.z;\n\tvFogDir = transpose( mat3( viewMatrix ) ) * mvPosition.xyz;\n#endif';
    THREE.ShaderChunk.fog_pars_fragment = '#ifdef USE_FOG\n\tuniform vec3 fogColor;\n\tvarying float vFogDepth;\n\tvarying vec3 vFogDir;\n\t#ifdef FOG_EXP2\n\t\tuniform float fogDensity;\n\t#else\n\t\tuniform float fogNear;\n\t\tuniform float fogFar;\n\t#endif\n#endif';
    THREE.ShaderChunk.fog_fragment = `#ifdef USE_FOG
	float fogDist = length( vFogDir );
	vec3 fogV = vFogDir / max( fogDist, 1e-4 );
	float fogSun = pow( max( dot( fogV, vec3( ${f(sunDir.x)}, ${f(sunDir.y)}, ${f(sunDir.z)} ) ), 0.0 ), 6.0 );
	float fogDay = clamp( dot( fogColor, vec3( 0.2126, 0.7152, 0.0722 ) ) / ${f(fogLum)}, 0.0, 1.0 );
	vec3 fogCol = mix( fogColor, fogColor * mix( vec3( 1.0 ), vec3( 1.45, 1.22, 0.92 ), fogDay ) + vec3( 0.22, 0.14, 0.04 ) * fogDay, fogSun * 0.6 );
	float fogH = exp( - max( cameraPosition.y + fogV.y * fogDist * 0.5, 0.0 ) * 0.035 );
	// 僵尸方的雨后水雾：世界坐标越往东越浓、越贴近地面越浓；雾色跟着方位走（朝东是灰白的水雾，朝太阳被照成暖色）
	vec3 fogP = cameraPosition + vFogDir;
	vec3 fogC = fogCol;
	float fogD = fogDensity, fogHk = fogH;
	// 只在东侧才算水雾（植物方那半边完全不受影响，省掉晴天一侧的逐像素开销）
	if ( fogP.x > 0.0 ) {
		float fogE = smoothstep( 0.0, 24.0, fogP.x );
		float fogAz = smoothstep( -0.25, 0.55, dot( normalize( vFogDir.xz + vec2( 1e-5 ) ), vec2( ${f(WX_N.x)}, ${f(WX_N.y)} ) ) );
		vec3 fogColE = mix( fogCol, vec3( ${f(MIST[0])}, ${f(MIST[1])}, ${f(MIST[2])} ) * ( fogDay * ( 1.0 + fogSun * 0.45 ) ), fogAz * 0.6 );
		fogD = fogDensity * ( 1.0 + fogE * 1.2 ); // 上一版是 2.0：僵尸方的远景被水雾糊成一片，调淡后只剩一层薄薄的水汽
		fogHk = mix( fogH, exp( - max( fogP.y, 0.0 ) * 0.09 ), fogE );
		fogC = mix( fogCol, fogColE, fogE );
	}
	#ifdef FOG_EXP2
		float fogFactor = 1.0 - exp( - fogD * fogD * fogDist * fogDist );
	#else
		float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
	#endif
	gl_FragColor.rgb = mix( gl_FragColor.rgb, fogC, fogFactor * fogHk );
#endif`;
  }
    scene.fog = new THREE.FogExp2(dayFog, 0.0042);

  // 太阳：级联阴影（近处一张高分辨率、远处一张低分辨率）。包围球与深度窗口都固定，纹素网格钉在世界坐标上，
  // 镜头平移 / 转向 / 变焦（开镜、冲刺、后坐力）时阴影都不会闪；详见 stabilizeCascades。
  const sun = new SunLight(0xffe6c2, 4.6);
  sun.position.copy(sunDir);
  if (quality !== 'low') {
    sun.castShadow = true;
    const size = isHi(quality) ? 2048 : 1024;
    sun.shadow.mapSize.set(size, size);
    sun.shadow.camera.near = 1;
    sun.shadow.camera.far = SHADOW_FAR;
    sun.shadow.bias = -0.06 / (2 * SHADOW_Z + 3); // 深度窗口固定，0.06 米的深度偏移
    sun.shadow.normalBias = 0.05;
    sun.shadow.radius = 2.6;
    stabilizeCascades(sun, sunDir);
  }
  scene.add(sun);
  W.sun = sun;
  GI_U.uSunDirW.value.copy(sunDir);
  GI_U.uSunCol.value.copy(sun.color).multiplyScalar(sun.intensity);

  await tick('建造房屋与花园', 0.26);
  // ---------- 各类场景物件 ----------
  /** 修剪过的树篱：内芯是深色盒体，外面包一圈起伏的叶团——顶部一排大团块、两侧中下部的小团块、两端收口 */
  function hedge(x0, z0, x1, z1, h = 3.2, k = 1) {
    leafK = k;
    const cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, w = Math.abs(x1 - x0), d = Math.abs(z1 - z0);
    const len = Math.max(w, d), th = Math.min(w, d), alongX = w > d;
    const at = (t, off) => (alongX ? [x0 + t, cz + off] : [cx + off, z0 + t]);
    box(w - 0.14, h - 0.22, d - 0.14, GREENS_D[0], cx, (h - 0.22) / 2, cz, 0, 'hedge');
    const n = Math.max(2, Math.round(len / 0.9));
    leafOut = [0, 1, 0, -0.35]; // 顶部叶团：下半截埋在盒体里，不用铺叶片
    for (let i = 0; i < n; i++) {
      const [px, pz] = at((i + 0.5) / n * len + rand(-0.12, 0.12), rand(-0.08, 0.08));
      lump(rand(0.58, 0.78), i % 2 ? GREENS[0] : GREENS[1], px, h - 0.3 + rand(-0.06, 0.1), pz, 1, rand(0.62, 0.8), 1, 'hedge', true);
    }
    const m = Math.max(2, Math.round(len / 0.75));
    for (let i = 0; i < m; i++) {
      const side = i % 2 ? 1 : -1, [px, pz] = at((i + 0.5) / m * len + rand(-0.15, 0.15), side * (th / 2 - 0.12));
      leafOut = alongX ? [0, 0, side, -0.3] : [side, 0, 0, -0.3]; // 侧面叶团：只铺朝外的那一半
      lump(rand(0.36, 0.52), pick([GREENS_D[0], GREENS_D[1], GREENS[1]]), px, rand(0.45, h - 0.9), pz, 1, rand(0.8, 1.1), 1, 'hedge', true);
    }
    for (const t of [0, len]) {
      const [px, pz] = at(t, 0), r = th * 0.62;
      leafOut = alongX ? [t ? 1 : -1, 0, 0, -0.3] : [0, 0, t ? 1 : -1, -0.3]; // 两端收口：只铺朝外的那一半
      lump(r, GREENS[1], px, h * 0.5, pz, 1, h / (2 * r), 1, 'hedge', true);
    }
    leafOut = null;
    leafK = 1;
    cols.box(cx, cz, w / 2, d / 2, 0, h);
    // 内芯盒体（w − 0.14 × h − 0.22 × d − 0.14）是实心的；外面那圈叶团不算（它们之间有缝）
    W.occluders.push({ x: cx, z: cz, hx: (w - 0.14) / 2, hz: (d - 0.14) / 2, y0: 0, y1: h - 0.22, c: 1, s: 0 });
  }


  const TREE_SOIL = []; // 近景树的树根泥土：[x, z, 树干根部半径, 蘑菇丛数, 树根外沿半径, 树干碰撞体, 土坡高度]——蘑菇、野花与草叶据此在树脚种东西
  /** 树干的碰撞体（与树同心、竖直的圆柱）：树根最内圈的草和花查碰撞时不算它 */
  const trunkOf = (t) => cols.list.find((c) => c.kind === 1 && c.x === t[0] && c.z === t[1]) || null;
  /** 按位置取随机种子：树脚的蘑菇、花各用各的序列（k 区分），互不相干，也不占地图景物的随机序列 */
  const treeSeed = (x, z, k) => (Math.abs(Math.round(x * 100) * 73856093 + Math.round(z * 100) * 19349663 + k * 40503) % 2147483646) + 1;

  /**
   * 树根下的泥土：围着树干根部堆一圈起伏的土坡（贴着树干最高，往外摊平到地面），再在泥土遮罩上露一圈土，
   * 草在树脚变矮变稀——树干和草地之间就有了一层过渡，不再像一根柱子直接插在地上。
   * r = 树干根部半径；lo = 远景树（面数低一半）；h = 土坡高度（默认 0.2 × r）；cl = 树脚种几丛蘑菇（默认 1）；
   * rb = 树根外沿半径（草和花最里长到离树心这么远，默认与 r 相同）。
   * 泥土里照样长草（草叶按树根泥土的范围只算一半露土），蘑菇和花由后面的代码段按 TREE_SOIL 摆上来。
   * 颜色由 'soil' 合批材质的着色器按世界坐标给（与地面的泥土同一套算法），土坡和脚下的地面一个色调，交界处看不出接缝。
   * 随机数用按树的位置取的独立序列：不占地图景物的随机序列，后面的树、花草的位置和原来一样。
   */
  function rootSoil(x, z, r, lo = false, h = 0.2 * r, cl = 1, rb = r) {
    let seed = (Math.abs(Math.round(x * 100) * 73856093 + Math.round(z * 100) * 19349663) % 2147483646) + 1;
    const rr = (a = 1, b) => { seed = (seed * 16807) % 2147483647; const v = seed / 2147483647; return b === undefined ? v * a : a + v * (b - a); };
    const SEG = lo ? 12 : 28, RINGS = lo ? 4 : 7, ph = [rr(TAU), rr(TAU), rr(TAU), rr(TAU), rr(TAU), rr(TAU), rr(TAU), rr(TAU)];
    /** 外沿半径：不是正圆，几瓣长短不一 */
    const outAt = (an) => 1.6 * (1 + 0.09 * Math.sin(2 * an + ph[0]) + 0.07 * Math.sin(3 * an + ph[1]) + 0.045 * Math.sin(5 * an + ph[2]) + 0.03 * Math.sin(8 * an + ph[3]));
    /** 剖面：贴着树干陡、往外摊平的凹弧（f：0 = 贴树干，1 = 外沿；负数 = 埋在地面以下的那一圈） */
    const fAt = (v, an) => (v <= 0 ? 1 : Math.pow(1 - v, 1.7 + 0.35 * Math.sin(3 * an + ph[4])));
    /** 剖面高度：高低沿圆周起伏，再叠一层细碎的鼓包 */
    const prof = (v, an, f) => f * (1 + 0.2 * Math.sin(2 * an + ph[5]) + 0.12 * Math.sin(4 * an + ph[6]) + 0.07 * Math.sin(7 * an + ph[7])) * (1 + 0.12 * Math.sin(9 * an + 5 * v + ph[0]) * (1 - v));
    const pos = [], col = [], idx = [];
    for (let i = 0; i <= RINGS + 1; i++) {
      const skirt = i === RINGS + 1, v = skirt ? 1.1 : i / RINGS; // v：0 = 树干里侧，1 = 土坡外沿；最后一圈埋在地面以下
      // 顶点色只是明暗系数：贴树干的一圈略暗（被树干挡着），往外恢复；颜色本身由 'soil' 材质的着色器按世界坐标给
      const t = Math.min(1, v / 0.55), ao = 0.88 + 0.12 * t * t * (3 - 2 * t);
      for (let j = 0; j <= SEG; j++) {
        const an = j / SEG * TAU;
        const out = outAt(an);
        const rad = 0.7 + (out - 0.7) * v;
        const y = h / r * prof(v, an, skirt ? -0.1 : fAt(v, an));
        pos.push(rad * Math.cos(an), y, rad * Math.sin(an));
        col.push(ao, ao, ao);
      }
    }
    for (let i = 0; i < RINGS + 1; i++) {
      for (let j = 0; j < SEG; j++) {
        const p = i * (SEG + 1) + j, q = p + 1, s = p + SEG + 1, t = s + 1;
        idx.push(p, q, s, s, q, t);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    geo.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.computeVertexNormals();
    const n = geo.attributes.normal; // 接缝处两列顶点重合：法线取平均，免得露出一道折痕
    for (let i = 0; i <= RINGS + 1; i++) {
      const p = i * (SEG + 1), q = p + SEG;
      const nx = n.getX(p) + n.getX(q), ny = n.getY(p) + n.getY(q), nz = n.getZ(p) + n.getZ(q), l = Math.hypot(nx, ny, nz) || 1;
      n.setXYZ(p, nx / l, ny / l, nz / l); n.setXYZ(q, nx / l, ny / l, nz / l);
    }
    const g = geo.toNonIndexed();
    g.userData.avg = new THREE.Color(0.95, 0.95, 0.95);
    boxUV(g, B.tiles.get('soil'));
    B.addVC(g, compose(x, 0, z, 0, 0, 0, r, r, r), 'soil');
    if (lo) return;
    /** 土坡表面在世界坐标 (px, pz) 处的高度（土坡外是 0）：草叶和花按它站到土坡上 */
    const moundY = (px, pz) => {
      const dx = px - x, dz = pz - z, d = Math.hypot(dx, dz) / r, an = Math.atan2(dz, dx), out = outAt(an);
      if (d >= out) return 0;
      const v = Math.max(0, (d - 0.7) / (out - 0.7));
      return h * prof(v, an, fAt(v, an));
    };
    TREE_SOIL.push([x, z, r, cl, rb, null, moundY]); // 树干碰撞体（第六项）由草叶段按位置补上
    // 地面露土：土坡外再露一圈，草在这里变矮变稀
    if (x > soil.X0 + 3 && x < soil.X1 - 3 && z > soil.Z0 + 3 && z < soil.Z1 - 3) soil.spot(x, z, 2.0 * r, 2.6 * r);
  }

  /** 阔叶树：略弯的树干 + 根颈 + 主枝与分叉 + 四层起伏树冠 + 外缘与顶部的小叶团。far = 远景装饰树（低面数，不长光柱）。
   *  近景树的光柱按叶簇之间真实的缝隙生成：在树冠影子里取点，沿太阳方向往上穿过树冠，没被叶簇挡住的位置才放一束光。 */
  function tree(x, z, s = 1, far = false) {
    leafK = far ? 0.3 : 1; // 远景装饰树（46 棵，在场地外 50 米开外）：叶片面片铺得稀一些
    const B0 = T.woodDk, H = 3.0 * s, la = rand(TAU), lean = rand(0.06, 0.24) * s;
    const mx = x + Math.cos(la) * lean * 0.4, mz = z + Math.sin(la) * lean * 0.4; // 树干中段
    const tx = x + Math.cos(la) * lean, tz = z + Math.sin(la) * lean; // 树干顶
    const CY = H + 1.0 * s;
    const cl = []; // 近景树的叶簇：[x, y, z, 半径]，用来找透光的缝隙
    const ring = (n, rr, y, r0, r1, cols, lo, jitter = 0.25) => {
      const a0 = rand(TAU);
      for (let i = 0; i < n; i++) {
        const a = a0 + i / n * TAU + rand(-jitter, jitter), d = rr * rand(0.8, 1.1), r = rand(r0, r1) * s;
        const px = tx + Math.cos(a) * d, py = y + rand(-0.2, 0.2) * s, pz = tz + Math.sin(a) * d;
        lump(r, pick(cols), px, py, pz, 1, rand(0.72, 0.9), 1, 'hedge', lo);
        if (!far) cl.push([px, py, pz, r]);
      }
    };
    const tuft = (px, py, pz, r, cols) => {
      lump(r, pick(cols), px, py, pz, 1, rand(0.75, 0.95), 1, 'hedge', true);
      if (!far) cl.push([px, py, pz, r]);
    };
    if (far) {
      const v1 = limb(x, -0.1, z, mx, H * 0.5, mz, 0.34 * s, 0.26 * s, B0, 6, 'bark');
      limb(mx, H * 0.5, mz, tx, H, tz, 0.26 * s, 0.17 * s, B0, 6, 'bark', 1, v1);
      lump(1.8 * s, GREENS[0], tx, CY + 0.15 * s, tz, 1, 0.8, 1, 'hedge', true);
      ring(5, 1.25 * s, CY - 0.4 * s, 1.05, 1.35, [GREENS[1], GREENS[2]], true);
      lump(1.25 * s, GREENS[3], tx + 0.2 * s, CY + 1.15 * s, tz, 1, 0.85, 1, 'hedge', true);
      ring(5, 2.1 * s, CY - 0.2 * s, 0.45, 0.7, [GREENS[1], GREENS[2], GREENS[3]], true, 0.4); // 外缘叶团
    } else {
      // 树干分三段，略带一点 S 形弯曲；根颈更粗
      const bx = x + Math.cos(la + 1.9) * lean * 0.18, bz = z + Math.sin(la + 1.9) * lean * 0.18;
      // 整根树干是一个连着的旋转体：三段各自的圆台首尾共用同一圈顶点（没有端面，也不会互相错开），再顺着树干的轴线剪切出弯曲。
      // 树皮绕一圈的重复次数整根树干用同一个数（格子跟着树干的粗细走），上下段之间没有接缝
      const flRu = Math.max(1, Math.round(TAU * 0.335 * s / BARK_TILE)), flK = flRu * BARK_TILE / TAU;
      const ty = [-0.1, H * 0.3, H * 0.62, H], trr = [0.36 * s, 0.31 * s, 0.25 * s, 0.17 * s];
      const tcx = [0, bx - x, mx - x, tx - x], tcz = [0, bz - z, mz - z, tz - z];
      const trunk = flareGeo([...ty.map((y, j) => [trr[j], y]), [0, H]], 10, flRu, 0, 0, flK, true), tp = trunk.attributes.position, tn = trunk.attributes.normal;
      // 顶端的封口会把最上面一圈的法线往上拉歪（旋转体把侧面和封口的法线平均了），改回侧面的法线，树干的明暗才和下面一致
      const sn = Math.hypot(ty[3] - ty[2], trr[3] - trr[2]), snr = (ty[3] - ty[2]) / sn, sny = (trr[2] - trr[3]) / sn;
      for (let i = 0; i <= 10; i++) { const k = i * 5 + 3, l = Math.hypot(tp.getX(k), tp.getZ(k)) || 1; tn.setXYZ(k, tp.getX(k) / l * snr, sny, tp.getZ(k) / l * snr); }
      for (let i = 0; i < tp.count; i++) {
        const y = tp.getY(i), j = y < ty[1] ? 0 : y < ty[2] ? 1 : 2, t = (y - ty[j]) / (ty[j + 1] - ty[j]);
        tp.setX(i, tp.getX(i) + tcx[j] + (tcx[j + 1] - tcx[j]) * t);
        tp.setZ(i, tp.getZ(i) + tcz[j] + (tcz[j + 1] - tcz[j]) * t);
      }
      B.addUV(trunk, B0, compose(x, 0, z, 0, 0, 0, 1, 1, 1), 'bark');
      // 根颈：树干往地面的一段外扩——越往下越粗，往上贴着树干并收进树干里，粗细连续过渡（没有台阶）。
      // 与树干同为十边形、跟着树干的轴线走；树皮贴图在两面相交的那一圈与树干对齐
      const rt1 = (y) => { const t = (y + 0.1) / (H * 0.3 + 0.1); return 0.36 * s + (0.31 * s - 0.36 * s) * t; };
      const { prof: flProf, jRef: flRef, yc: flYc } = flareProfile(rt1, 0.64 * s, 0.7 * s, -0.04 * s);
      const fl = flareGeo(flProf, 10, flRu, flK * (flYc + 0.1) / (0.335 * s), flRef, flK, true), fp = fl.attributes.position;
      for (let i = 0; i < fp.count; i++) { const t = (fp.getY(i) + 0.1) / (H * 0.3 + 0.1); fp.setX(i, fp.getX(i) + (bx - x) * t); fp.setZ(i, fp.getZ(i) + (bz - z) * t); }
      B.addUV(fl, B0, compose(x, 0, z, 0, 0, 0, 1, 1, 1), 'bark');
      for (let i = 0; i < 5; i++) { // 主枝，每根在中段再分出一根细枝
        const a = i / 5 * TAU + rand(0.8), r = rand(1.3, 1.85) * s, ey = H + rand(0.5, 1.2) * s;
        const ex = tx + Math.cos(a) * r, ez = tz + Math.sin(a) * r, sy = H - 0.35 * s;
        limb(tx, sy, tz, ex, ey, ez, 0.14 * s, 0.05 * s, B0, 7, 'bark');
        const fa = a + rand(-0.9, 0.9), k = rand(0.45, 0.65), fx = tx + (ex - tx) * k, fy = sy + (ey - sy) * k, fz = tz + (ez - tz) * k;
        limb(fx, fy, fz, fx + Math.cos(fa) * 0.75 * s, fy + rand(0.35, 0.7) * s, fz + Math.sin(fa) * 0.75 * s, 0.07 * s, 0.025 * s, B0, 5, 'bark');
      }
      // 四层树冠：下层深、上层亮，层与层之间留出透光的缝隙
      ring(7, 1.5 * s, CY - 0.6 * s, 0.82, 1.12, [GREENS_D[0], GREENS_D[1], GREENS[1]], false);
      ring(6, 1.05 * s, CY + 0.2 * s, 0.9, 1.2, [GREENS[0], GREENS[2]], false);
      ring(4, 0.6 * s, CY + 1.0 * s, 0.85, 1.1, [GREENS[2], GREENS[3]], false);
      tuft(tx + rand(-0.2, 0.2) * s, CY + 1.7 * s, tz + rand(-0.2, 0.2) * s, 0.8 * s, [GREENS_L[0]]);
      ring(11, 2.25 * s, CY - 0.3 * s, 0.34, 0.56, [GREENS[1], GREENS[2], GREENS[3]], true, 0.4); // 外缘小叶团
      for (let i = 0; i < 6; i++) { // 顶部小叶团
        const a = rand(TAU), d = rand(0.9, 1.6) * s;
        tuft(tx + Math.cos(a) * d, CY + rand(1.15, 1.6) * s, tz + Math.sin(a) * d, rand(0.3, 0.46) * s, [GREENS[3], GREENS_L[0]]);
      }
      // 光柱：在树冠影子里取点，沿太阳方向往上穿过树冠，没被叶簇挡住的位置才放一束
      const sx = sunDir.x / sunDir.y, sz = sunDir.z / sunDir.y; // 每米高度对应的影子水平偏移
      const gx0 = tx - sx * CY, gz0 = tz - sz * CY, R = 2.6 * s, shafts = [], gp = [];
      const probe = (maxHit, gain) => {
        for (let i = 0; i < 400 && shafts.length < 9; i++) {
          const a = rand(TAU), d = Math.sqrt(rand()) * 2.8 * s, gx = gx0 + Math.cos(a) * d, gz = gz0 + Math.sin(a) * d;
          const ox = gx - tx, oy = -CY, oz = gz - tz, b = ox * sunDir.x + oy * sunDir.y + oz * sunDir.z;
          const disc = b * b - (ox * ox + oy * oy + oz * oz - R * R);
          if (disc <= 0 || -b + Math.sqrt(disc) <= 0) continue; // 这条光线没穿过树冠
          let hit = 0;
          for (let k = 0; k < cl.length && hit <= maxHit; k++) {
            const c = cl[k], px = gx - c[0], py = -c[1], pz = gz - c[2], rr = c[3] * 0.82;
            const bb = px * sunDir.x + py * sunDir.y + pz * sunDir.z, dd = bb * bb - (px * px + py * py + pz * pz - rr * rr);
            if (dd > 0 && -bb + Math.sqrt(dd) > 0) hit++;
          }
          if (hit > maxHit) continue;
          if (gp.some((q) => Math.hypot(q[0] - gx, q[1] - gz) < 0.8 * s)) continue; // 光柱之间别挤在一起
          const t = -b + Math.sqrt(disc); // 光线穿出树冠包围球的位置：光柱从这里开始
          gp.push([gx, gz]);
          shafts.push([gx + sunDir.x * t, t * sunDir.y, gz + sunDir.z * t, rand(0.07, 0.2) * s, rand(0.3, 0.72) * s, gain * rand(0.75, 1.2)]);
        }
      };
      probe(0, 1);
      if (shafts.length < 6) probe(1, 0.6); // 树冠太密时退一步：只被一层叶子挡住的缝隙也放几束弱一点的光
      AIR.push([x, z, 2.3 * s, CY - 0.7 * s, shafts]);
    }
    rootSoil(x, z, 0.64 * s, far, undefined, 1, 0.62 * s);
    leafK = 1;
    cols.cyl(x, z, 0.46 * s, 0, 3.2 * s);
  }


  // 喷泉花坛那套花（8 瓣花 bloom、合批 flush）：在喷泉那一段里建好并挂到这里，木箱花坛（planter）接着用同一套。
  // planter 一定在喷泉之后才调用，所以这里先留空
  const FLOWERS = { bloom: null, flush: null };
  // 木箱花坛的土面：{ x, z, hx, hz, c, s, y, flowers: [[x, z, 茎脚留空的半径]], shrubs: [[x, z, 大小]] }，草叶系统据此生成草叶
  const PLANTER_BEDS = [];

  /** 颜色乘一个系数（线性空间）：每块木板的深浅略有差别 */
  const shade = (c, k) => new THREE.Color(c.r * k, c.g * k, c.b * k);

  /**
   * 一块木板：长 L（沿局部 X）、高 ph、厚 t，带自己的 uv。
   * 木纹贴图是 6 条等宽木板（板缝只在条与条之间），所以每块板随机抽一条、随机起点，木纹顺着板长方向走，
   * 板缝不会和几何上的板缝错位。rz = π/2 时木板竖起来（角柱、压条）。
   */
  const plank = (L, ph, t, color, x, y, z, ry = 0, rz = 0, kind = 'wood') => {
    const g = G.box.clone(), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
    const strip = Math.floor(Math.random() * 6), v0 = Math.random(), flip = Math.random() < 0.5;
    const u0 = (strip + 0.04) / 6, uw = 0.92 / 6, k = Math.min(1, t / ph); // 窄面只取条宽的一部分，木纹不被压扁
    for (let i = 0; i < p.count; i++) {
      const ax = Math.abs(n.getX(i)), ay = Math.abs(n.getY(i));
      const across = ax > 0.5 ? p.getY(i) + 0.5 : ay > 0.5 ? (p.getZ(i) + 0.5) * k : p.getY(i) + 0.5;
      const along = ax > 0.5 ? (p.getZ(i) + 0.5) * t : p.getX(i) + 0.5;
      uv.setXY(i, u0 + uw * (flip ? 1 - across : across), v0 + along * L / 1.7);
    }
    B.addUV(g, color, compose(x, y, z, 0, ry, rz, L, ph, t), kind);
  };
  /** 木箱四个面的描述：外法线（局部 X / Z）、板长、这个面绕 Y 轴的朝向。lenX / lenZ 是两个方向的板长 */
  const boxSides = (w, d, yaw, lenX, lenZ) => [
    { nx: 0, nz: 1, len: lenX, ry: yaw },
    { nx: 1, nz: 0, len: lenZ, ry: yaw - Math.PI / 2 },
    { nx: 0, nz: -1, len: lenX, ry: yaw + Math.PI },
    { nx: -1, nz: 0, len: lenZ, ry: yaw + Math.PI / 2 },
  ];
  /** 木箱某个面上的一点：along 沿板长方向，out 是离箱心的距离（局部坐标 → 世界坐标） */
  const onSide = (cx, cz, yaw, sd, along, out) => local(cx, cz, yaw, sd.nx * out + sd.nz * along, sd.nz * out - sd.nx * along);

  /**
   * 花坛木箱：四面各用几块横板拼成（板与板之间留一道缝），四角是带帽的角柱，上面一圈压条、下面一圈踢脚板，
   * 长边中间再加竖向压条；每块木板的木纹都顺着板长方向、各自取贴图里不同的一条。
   */
  function planter(cx, cz, w, d, yaw = 0, h = 0.9) {
    const POST = 0.17, PT = 0.05, GAP = 0.012, NAIL = 0x3a3d44, SOIL = new THREE.Color(0x5c3d28), H = Math.PI / 2;
    const rows = Math.max(2, Math.round(h / 0.2)), ph = (h - (rows - 1) * GAP) / rows;
    // 箱芯：比木板低一层，板缝里露出的是它。GI 先吃一只看不见的浅色木箱（整只花坛的反照率），再吃箱芯
    box(w - 0.2, h - 0.08, d - 0.2, T.woodLt, cx, h / 2, cz, yaw, 'wood');
    box(w - 0.13, h - 0.02, d - 0.13, 0x2a1a10, cx, h / 2, cz, yaw);
    for (const sd of boxSides(w, d, yaw, w - 0.2, d - 0.2)) {
      const half = sd.nx ? w / 2 : d / 2, L = sd.len;
      const nail = (along, out, y) => { const [x, z] = onSide(cx, cz, yaw, sd, along, out); cyl(0.013, 0.013, 0.012, NAIL, x, y, z, 0, sd.ry + H, H, 6, 'metal'); };
      // 横板：每块深浅、进出略有差别；两头各两颗钉子
      for (let i = 0; i < rows; i++) {
        const y = i * (ph + GAP) + ph / 2, j = rand(-0.006, 0.006);
        const [x, z] = onSide(cx, cz, yaw, sd, 0, half - PT / 2 + j);
        plank(L, ph, PT, shade(T.woodLt, rand(0.86, 1.1)), x, y, z, sd.ry);
        for (const e of [-1, 1]) for (const dy of [-0.045, 0.045]) nail(e * (L / 2 - 0.1), half + j + 0.003, y + dy);
      }
      // 长边按约 1.5 米一档，中间加竖向压条
      const bays = Math.max(1, Math.round(L / 1.5));
      for (let b = 1; b < bays; b++) {
        const a = -L / 2 + L * b / bays, [x, z] = onSide(cx, cz, yaw, sd, a, half + 0.012);
        plank(h - 0.09, 0.1, 0.03, shade(T.woodLt, 0.9), x, 0.09 + (h - 0.09) / 2, z, sd.ry, H);
        for (let i = 0; i < rows; i++) nail(a, half + 0.03, i * (ph + GAP) + ph / 2);
      }
      // 上面一圈压条、下面一圈踢脚板
      const [rx, rz] = onSide(cx, cz, yaw, sd, 0, half - 0.06), [kx, kz] = onSide(cx, cz, yaw, sd, 0, half + 0.007);
      plank(L, 0.05, 0.16, shade(T.woodLt, 1.08), rx, h + 0.025, rz, sd.ry);
      plank(L, 0.09, 0.03, T.woodDk, kx, 0.045, kz, sd.ry);
    }
    // 四根角柱：柱身 + 柱帽 + 四坡顶
    for (const [sx, sz] of [[-1, -1], [1, -1], [-1, 1], [1, 1]]) {
      const [wx, wz] = local(cx, cz, yaw, sx * (w / 2 - 0.055), sz * (d / 2 - 0.055));
      plank(h + 0.1, POST, POST, shade(T.woodDk, rand(0.92, 1.06)), wx, (h + 0.1) / 2, wz, yaw, H);
      box(0.21, 0.035, 0.21, T.woodDk, wx, h + 0.1175, wz, yaw, 'wood');
      B.add(PYRAMID, T.woodDk, compose(wx, h + 0.17, wz, 0, yaw, 0, 0.2, 0.07, 0.2), 'wood');
    }
    // 土面：略微起伏
    box(w - 0.26, 0.08, d - 0.26, SOIL, cx, h + 0.005, cz, yaw);
    for (let i = 0, m = Math.round(w * d * 0.6); i < m; i++) {
      const [wx, wz] = local(cx, cz, yaw, rand(-w / 2 + 0.3, w / 2 - 0.3), rand(-d / 2 + 0.3, d / 2 - 0.3));
      sph(rand(0.09, 0.17), shade(SOIL, rand(0.78, 1.15)), wx, h + 0.04, wz, 1, 0.3, 1, undefined, true);
    }
    // 土面上铺草叶、散花、点几丛灌木——和喷泉四周那圈花坛同一套：草叶由后面的草叶系统生成（这里只登记土面范围、花和灌木的位置），
    // 花是同一套 8 瓣花，茎比草叶高、花冠从草丛里探出来，草叶在茎脚留一圈空隙
    const bed = { x: cx, z: cz, hx: w / 2 - 0.2, hz: d / 2 - 0.2, c: Math.cos(yaw), s: Math.sin(yaw), y: h + 0.045, flowers: [], shrubs: [] };
    PLANTER_BEDS.push(bed);
    const spot = () => local(cx, cz, yaw, rand(-bed.hx + 0.1, bed.hx - 0.1), rand(-bed.hz + 0.1, bed.hz - 0.1));
    for (let i = 0, m = Math.max(1, Math.round(w * d / 5)); i < m; i++) {
      const [wx, wz] = spot(), s = rand(0.2, 0.3);
      leafy(wx, bed.y, wz, s); bed.shrubs.push([wx, wz, s]);
    }
    for (let i = 0, tries = 0, want = Math.round(bed.hx * bed.hz * 4 * 2.1); i < want && tries < want * 30; tries++) {
      const [wx, wz] = spot();
      let ok = true;
      for (const f of bed.flowers) if ((f[0] - wx) ** 2 + (f[1] - wz) ** 2 < 0.26 * 0.26) { ok = false; break; }
      if (ok) for (const s of bed.shrubs) if ((s[0] - wx) ** 2 + (s[1] - wz) ** 2 < (s[2] * 1.2 + 0.06) ** 2) { ok = false; break; }
      if (!ok) continue;
      bed.flowers.push([wx, wz, rand(0.06, 0.09)]);
      FLOWERS.bloom(wx, bed.y, wz, rand(0.45, 0.65), pick(FLOWER_COLORS), rand(0.85, 1.2));
      i++;
    }
    cols.box(cx, cz, w / 2, d / 2, 0, h, yaw);
    W.occluders.push({ x: cx, z: cz, hx: w / 2, hz: d / 2, y0: 0, y1: h, c: Math.cos(yaw), s: Math.sin(yaw) }); // 实心木箱
  }

  function rock(x, z, s = 1) {
    sph(0.9 * s, T.rock, x, 0.42 * s, z, 1.1, 0.72, 0.95, 'rock');
    sph(0.55 * s, T.rockDk, x + 0.7 * s, 0.28 * s, z + 0.3 * s, 1, 0.8, 1, 'rock', true);
    cols.cyl(x, z, 0.85 * s, 0, 0.9 * s);
  }

  // 铸铁路灯的配色：灯杆、灯笼框条与黄铜箍（花园里的路灯和街道上的路灯共用）
  const LAMP_IRON = 0x474d57, LAMP_IRON_D = 0x33373e, LAMP_BRASS = 0xc99b3f;
  /** 六角灯笼（铸铁路灯与街道路灯共用）：底托 + 自发光灯罩 + 六根框条 + 顶板 + 四坡顶 + 顶饰。y 是灯罩中心的高度（夜里光晕所在的高度），整盏高约 0.73 米 */
  function lampHead(x, y, z) {
    cyl(0.17, 0.12, 0.05, LAMP_IRON_D, x, y - 0.205, z, 0, 0, 0, 6); // 灯笼底托
    cyl(0.2, 0.15, 0.36, 0xfff2b8, x, y, z, 0, 0, 0, 6, 'glow'); // 灯罩
    for (let k = 0; k < 6; k++) { // 灯笼的六根框条（跟着灯罩的锥度外倾）
      const a = Math.PI / 2 - k * Math.PI / 3;
      tiltBox(0.03, 0.38, 0.03, LAMP_IRON_D, x + Math.cos(a) * 0.178, y, z + Math.sin(a) * 0.178, Math.PI / 2 - a, Math.atan2(0.05, 0.36), 'metal');
    }
    cyl(0.25, 0.22, 0.04, LAMP_IRON_D, x, y + 0.2, z, 0, 0, 0, 6); // 顶板
    cyl(0.03, 0.36, 0.2, LAMP_IRON, x, y + 0.32, z, 0, 0, 0, 6); // 四坡顶
    sph(0.045, LAMP_BRASS, x, y + 0.45, z, 1, 1.2, 1, 'metal', true); // 顶饰
  }

  /** 街道路灯（高约 4.7 米）：铸铁底座 + 收分灯杆 + 一道弧形斜撑托着的横臂，臂端吊一盏六角灯笼（与花园里的铸铁路灯共用 lampHead）。
   *  px / pz 是灯杆位置，dir（+1 / -1）是横臂沿 x 伸出的方向，y0 是灯杆脚下的地面高度（人行道比沥青高 12 厘米）。
   *  灯罩中心同样在 3.74 米：夜里的光晕、光锥和地面照明走的是同一套路灯系统（灯头位置登记进 LAMPS）。 */
  function streetLamp(px, pz, dir, y0) {
    const lx = px + dir * 0.8, ARM_Y = 4.42, R = 0.46; // 灯头在灯杆外 0.8 米；横臂的高度；弧形斜撑的半径
    LAMPS.push([lx, pz]);
    cyl(0.25, 0.28, 0.1, LAMP_IRON_D, px, y0 + 0.05, pz, 0, 0, 0, 8); // 底座
    cyl(0.13, 0.23, 0.36, LAMP_IRON, px, y0 + 0.28, pz, 0, 0, 0, 8); // 底座收腰
    cyl(0.15, 0.15, 0.05, LAMP_BRASS, px, y0 + 0.485, pz, 0, 0, 0, 8, 'metal'); // 底座箍
    const pb = y0 + 0.51; // 灯杆从底座箍顶起，一直到横臂
    cyl(0.07, 0.105, ARM_Y - pb, LAMP_IRON, px, (pb + ARM_Y) / 2, pz, 0, 0, 0, 10, 'metal'); // 灯杆
    cyl(0.095, 0.095, 0.045, LAMP_BRASS, px, y0 + 1.9, pz, 0, 0, 0, 10, 'metal'); // 中箍
    cyl(0.088, 0.088, 0.04, LAMP_BRASS, px, ARM_Y - R - 0.07, pz, 0, 0, 0, 10, 'metal'); // 斜撑脚下的箍
    cyl(dir > 0 ? 0.045 : 0.03, dir > 0 ? 0.03 : 0.045, 0.9, LAMP_IRON_D, px + dir * 0.45, ARM_Y, pz, 0, 0, Math.PI / 2, 8, 'metal'); // 横臂：根部粗、臂端细
    sph(0.042, LAMP_BRASS, px + dir * 0.9, ARM_Y, pz, 1, 1, 1, 'metal', true); // 臂端铜球
    for (let k = 0; k < 6; k++) { // 弧形斜撑：一段四分之一圆弧，从灯杆上段起、贴着横臂收进去，分 6 段小圆棒拼成
      const t = (k + 0.5) / 6 * Math.PI / 2;
      cyl(0.022, 0.022, 2 * R * Math.sin(Math.PI / 24) + 0.012, LAMP_IRON_D, px + dir * R * (1 - Math.cos(t)), ARM_Y - R + R * Math.sin(t), pz, 0, 0, -dir * t, 6, 'metal');
    }
    cyl(0.06, 0.075, 0.14, LAMP_IRON_D, px, ARM_Y + 0.07, pz, 0, 0, 0, 8); // 杆顶
    sph(0.055, LAMP_BRASS, px, ARM_Y + 0.19, pz, 1, 1.15, 1, 'metal', true); // 杆顶铜球
    cyl(0.018, 0.018, 0.16, LAMP_IRON_D, lx, ARM_Y - 0.11, pz, 0, 0, 0, 6, 'metal'); // 吊杆
    cyl(0.04, 0.04, 0.03, LAMP_BRASS, lx, ARM_Y - 0.045, pz, 0, 0, 0, 8, 'metal'); // 吊环
    lampHead(lx, 3.74, pz);
    cols.cyl(px, pz, 0.16, 0, 4.5);
    aoBlob(px, pz, 0.26, 0.26, 0, 0.5, 0.42);
  }

  /** 铸铁路灯（高约 4.2 米）：八角底座 + 收分灯杆 + 黄铜箍与横担 + 六角灯笼（框条、自发光灯罩、四坡顶、顶饰） */
  function lamp(x, z) {
    LAMPS.push([x, z]);
    cyl(0.25, 0.28, 0.1, LAMP_IRON_D, x, 0.05, z, 0, 0, 0, 8); // 底座
    cyl(0.13, 0.23, 0.36, LAMP_IRON, x, 0.28, z, 0, 0, 0, 8); // 底座收腰
    cyl(0.15, 0.15, 0.05, LAMP_BRASS, x, 0.485, z, 0, 0, 0, 8, 'metal'); // 底座箍
    cyl(0.07, 0.105, 2.9, LAMP_IRON, x, 1.96, z, 0, 0, 0, 10, 'metal'); // 灯杆
    cyl(0.095, 0.095, 0.045, LAMP_BRASS, x, 1.9, z, 0, 0, 0, 10, 'metal'); // 中箍
    box(0.6, 0.04, 0.04, LAMP_IRON_D, x, 3.28, z); // 横担
    for (const s of [-1, 1]) sph(0.035, LAMP_BRASS, x + s * 0.3, 3.28, z, 1, 1, 1, 'metal', true);
    cyl(0.065, 0.085, 0.1, LAMP_IRON_D, x, 3.46, z, 0, 0, 0, 10); // 灯颈
    lampHead(x, 3.74, z);
    cols.cyl(x, z, 0.16, 0, 4.1);
    aoBlob(x, z, 0.26, 0.26, 0, 0.5, 0.42);
  }

  function bench(x, z, yaw) {
    box(2.2, 0.1, 0.6, T.woodLt, x, 0.5, z, yaw, 'wood');
    const [bx, bz] = local(x, z, yaw, 0, -0.3);
    box(2.2, 0.55, 0.08, T.woodLt, bx, 0.9, bz, yaw, 'wood');
    for (const lx of [-0.9, 0.9]) { const [px, pz] = local(x, z, yaw, lx, 0); box(0.1, 0.5, 0.55, 0x3b3f46, px, 0.25, pz, yaw); }
    cols.box(x, z, 1.1, 0.35, 0, 1.1, yaw);
  }

  const CAR_LIGHTS = []; // 停着的车（位置与朝向）：夜里给每辆车点亮车灯（night.js 的 createCarLights）
  /** 街道上的小轿车（长 4.4 米、宽 1.9 米、高 1.64 米，轴距 2.76 米）。
   *  车身是一块侧面轮廓（引擎盖、行李箱盖、轮拱都画在轮廓里）沿车宽挤出的实体，棱边倒角；
   *  座舱是上窄下宽的梯形台，前后挡风、侧窗、天窗是贴在座舱各个面上的薄玻璃片，四周留出 A / B / C 柱与窗框。
   *  车身、车顶、保险杠、轮毂是金属漆加清漆（carpaint），车窗是反光玻璃（cglass），镀铬件是镜面镀铬（chrome），轮胎与轮拱内衬是哑光黑。 */
  function car(x, z, yaw, color) {
    const DARK = 0x15171b, GLASS = 0x2b3a55, CHROME = 0xc9d0d8, SATIN = 0x8d949c, ALLOY = 0xc4cad2, RUBBER = 0x1a1b1e, RED = 0xd9302a, PLATE = 0xf4f4f0;
    const shade = (hex, k) => ((hex >> 16 & 255) * k | 0) << 16 | ((hex >> 8 & 255) * k | 0) << 8 | ((hex & 255) * k | 0);
    const SEAM = shade(color, 0.42); // 钣金缝：比车身暗一档的同色细线
    const CAR = compose(x, 0, z, 0, yaw, 0).clone(); // 车自己的坐标系：x = 车宽，y = 高度，z = 车长（车头朝 +z）
    const put = (geo, col, kind, lx = 0, ly = 0, lz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => B.add(geo, col, CAR.clone().multiply(compose(lx, ly, lz, rx, ry, rz, sx, sy, sz)), kind);
    const cbox = (w, h, d, col, kind, lx, ly, lz, rx = 0, ry = 0, rz = 0) => put(G.box, col, kind, lx, ly, lz, rx, ry, rz, w, h, d);
    /** 俯视是跑道形的圆角长条（保险杠）：一根方条，两端各接半个圆柱 */
    const pill = (len, h, d, col, kind, ly, lz) => {
      cbox(len - d, h, d, col, kind, 0, ly, lz);
      for (const sd of [-1, 1]) put(cylGeo(d / 2, d / 2, 10), col, kind, sd * (len - d) / 2, ly, lz, 0, 0, 0, 1, h, 1);
    };
    /** 车牌上的字符（示意用的六个小方块）：dir = 1 朝前、-1 朝后 */
    const plateText = (ly, lz, dir) => {
      for (let i = 0; i < 6; i++) cbox(i % 3 === 1 ? 0.026 : 0.034, 0.05, 0.004, 0x2b2e34, 'lit', -0.130 + i * 0.052, ly, lz + dir * 0.007);
    };
    /** 若干四边形（从外面看逆时针）拼成的一块几何体，平面着色 */
    const quads = (list) => {
      const p = [];
      for (const [a, b, c, d] of list) p.push(...a, ...b, ...c, ...a, ...c, ...d);
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
      g.computeVertexNormals();
      return g;
    };
    /** 贴在一个四边形面上的薄板：背面沉进面里 4 毫米，正面凸出 t */
    const slab = (a, b, c, d, t) => {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, len = Math.hypot(nx, ny, nz), k = (t - 0.004) / len, sk = 0.004 / len;
      const q = [a, b, c, d].map((v) => [v[0] - nx * sk, v[1] - ny * sk, v[2] - nz * sk]), r = [a, b, c, d].map((v) => [v[0] + nx * k, v[1] + ny * k, v[2] + nz * k]);
      const list = [[r[0], r[1], r[2], r[3]], [q[0], q[3], q[2], q[1]]];
      for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; list.push([q[i], q[j], r[j], r[i]]); }
      return quads(list);
    };
    /** 四边形面上的一点：u 沿底边 a→b（顶边 d→c 同向），v 从底边到顶边 */
    const on = (f, u, v) => {
      const m = (p, q) => [p[0] + (q[0] - p[0]) * u, p[1] + (q[1] - p[1]) * u, p[2] + (q[2] - p[2]) * u];
      const lo = m(f[0], f[1]), hi = m(f[3], f[2]);
      return [lo[0] + (hi[0] - lo[0]) * v, lo[1] + (hi[1] - lo[1]) * v, lo[2] + (hi[2] - lo[2]) * v];
    };
    /** 贴在座舱某个面上的一块薄片（玻璃、雨刮）：u0..u1、v0..v1 是面上的范围 */
    const pane = (f, u0, u1, v0, v1, t, col, kind) => put(slab(on(f, u0, v0), on(f, u1, v0), on(f, u1, v1), on(f, u0, v1), t), col, kind);
    /** 贴在座舱某个面上的弧面薄片（车窗）：正面是细分的小网格，法线「中间平、四周向外倾」（kU / kV 是左右、上下边缘处法线的倾斜量），
     *  背面与四周的侧壁同 slab。平面玻璃只会映出天空里的同一小块，看上去是一块平板；真车的车窗是弧面的，映出来的是一带天空，有云影和明暗的变化 */
    const lens = (f, u0, u1, v0, v1, t, col, kind, kU, kV, nu = 10, nv = 6) => {
      const a = on(f, u0, v0), b = on(f, u1, v0), c = on(f, u1, v1), d = on(f, u0, v1);
      const P = [], Nn = [];
      const tri = (p, q, r, np, nq, nr) => { P.push(p[0], p[1], p[2], q[0], q[1], q[2], r[0], r[1], r[2]); Nn.push(np[0], np[1], np[2], nq[0], nq[1], nq[2], nr[0], nr[1], nr[2]); };
      const quad = (p, q, r, s) => { // 四边形（从外面看逆时针），平面着色
        const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = s[0] - p[0], vy = s[1] - p[1], vz = s[2] - p[2];
        const n = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx], l = Math.hypot(n[0], n[1], n[2]);
        n[0] /= l; n[1] /= l; n[2] /= l;
        tri(p, q, r, n, n, n); tri(p, r, s, n, n, n);
      };
      const ul = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), vl = Math.hypot(d[0] - a[0], d[1] - a[1], d[2] - a[2]);
      const ut = [(b[0] - a[0]) / ul, (b[1] - a[1]) / ul, (b[2] - a[2]) / ul], vt = [(d[0] - a[0]) / vl, (d[1] - a[1]) / vl, (d[2] - a[2]) / vl];
      const n = [ut[1] * vt[2] - ut[2] * vt[1], ut[2] * vt[0] - ut[0] * vt[2], ut[0] * vt[1] - ut[1] * vt[0]]; // 面法线 = ut × vt
      const lift = (p, h) => [p[0] + n[0] * h, p[1] + n[1] * h, p[2] + n[2] * h];
      const grid = [];
      for (let j = 0; j <= nv; j++) for (let i = 0; i <= nu; i++) {
        const su = i / nu * 2 - 1, sv = j / nv * 2 - 1;
        const m = [n[0] + kU * su * ut[0] + kV * sv * vt[0], n[1] + kU * su * ut[1] + kV * sv * vt[1], n[2] + kU * su * ut[2] + kV * sv * vt[2]], l = Math.hypot(m[0], m[1], m[2]);
        grid.push({ p: lift(on(f, u0 + (u1 - u0) * i / nu, v0 + (v1 - v0) * j / nv), t - 0.004), n: [m[0] / l, m[1] / l, m[2] / l] });
      }
      for (let j = 0; j < nv; j++) for (let i = 0; i < nu; i++) {
        const A = grid[j * (nu + 1) + i], Bq = grid[j * (nu + 1) + i + 1], Cq = grid[(j + 1) * (nu + 1) + i + 1], Dq = grid[(j + 1) * (nu + 1) + i];
        tri(A.p, Bq.p, Cq.p, A.n, Bq.n, Cq.n); tri(A.p, Cq.p, Dq.p, A.n, Cq.n, Dq.n);
      }
      const q = [a, b, c, d].map((v) => lift(v, -0.004)), r = [a, b, c, d].map((v) => lift(v, t - 0.004));
      quad(q[0], q[3], q[2], q[1]); // 背面
      for (let i = 0; i < 4; i++) { const j = (i + 1) % 4; quad(q[i], q[j], r[j], r[i]); } // 四周的侧壁
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(Nn, 3));
      put(g, col, kind);
    };
    // ---- 车身：侧面轮廓（z 沿车长、y 向上，车头在 +z）沿车宽挤出，棱边倒 4 厘米的角 ----
    const ARCH = 0.42, AY = 0.345, AZ = 1.38, FLOOR = 0.32; // 轮拱半径、轮心高度、轮心离车中心的距离、车身底面高度
    const a0 = Math.asin((AY - FLOOR) / ARCH); // 轮拱圆弧从底面起弧的角度
    const P2 = [new THREE.Vector2(-2.10, FLOOR)];
    for (const cz of [-AZ, AZ]) for (let i = 0; i <= 14; i++) { const t = Math.PI + a0 - (Math.PI + 2 * a0) * i / 14; P2.push(new THREE.Vector2(cz + ARCH * Math.cos(t), AY + ARCH * Math.sin(t))); } // 两个轮拱
    for (const q of [[2.10, FLOOR], [2.15, 0.44], [2.15, 0.80], [2.06, 0.89], [1.70, 0.96], [1.02, 1.03], [-1.38, 1.05], [-1.95, 1.00], [-2.08, 0.92], [-2.15, 0.80], [-2.15, 0.44]]) P2.push(new THREE.Vector2(q[0], q[1]));
    const BT = 0.04, BW = 1.9 - BT * 2;
    put(new THREE.ExtrudeGeometry(new THREE.Shape(P2), { depth: BW, bevelEnabled: true, bevelThickness: BT, bevelSize: BT, bevelOffset: -BT, bevelSegments: 3 }).rotateY(-Math.PI / 2).translate(BW / 2, 0, 0), color, 'carpaint');
    // ---- 座舱：上窄下宽的梯形台（腰线 y = 1.00、车顶 y = 1.62），底面埋在车身里 ----
    const X0 = 0.84, X1 = 0.72, Y0 = 1.00, Y1 = 1.62, ZF0 = 1.06, ZF1 = 0.46, ZR0 = -1.40, ZR1 = -0.86;
    const A0 = [X0, Y0, ZF0], B0 = [-X0, Y0, ZF0], C0 = [-X0, Y0, ZR0], D0 = [X0, Y0, ZR0]; // 腰线四角：左前、右前、右后、左后
    const A1 = [X1, Y1, ZF1], B1 = [-X1, Y1, ZF1], C1 = [-X1, Y1, ZR1], D1 = [X1, Y1, ZR1]; // 车顶四角
    const F_WIND = [B0, A0, A1, B1], F_REAR = [D0, C0, C1, D1], F_LEFT = [A0, D0, D1, A1], F_RIGHT = [C0, B0, B1, C1], F_ROOF = [B1, A1, D1, C1];
    put(quads([F_WIND, F_REAR, F_LEFT, F_RIGHT, F_ROOF]), color, 'carpaint');
    // 车窗：贴在座舱各个面上的薄玻璃片，四周留出窗框与 A / B / C 柱
    lens(F_WIND, 0.05, 0.95, 0.10, 0.93, 0.014, GLASS, 'cglass', 0.15, 0.11, 16, 8); // 前挡风：弧度最大
    lens(F_REAR, 0.06, 0.94, 0.10, 0.92, 0.014, GLASS, 'cglass', 0.09, 0.07, 12, 8); // 后挡风
    lens(F_ROOF, 0.22, 0.78, 0.24, 0.74, 0.014, GLASS, 'cglass', 0.05, 0.05, 6, 6); // 天窗
    for (const f of [F_LEFT, F_RIGHT]) {
      lens(f, 0.045, 0.495, 0.08, 0.90, 0.014, GLASS, 'cglass', 0.05, 0.05, 8, 6); // 前门车窗
      lens(f, 0.535, 0.935, 0.08, 0.90, 0.014, GLASS, 'cglass', 0.05, 0.05, 8, 6); // 后门车窗
    }
    pane(F_WIND, 0.10, 0.47, 0.06, 0.09, 0.02, DARK, 'lit'); // 雨刮
    pane(F_WIND, 0.53, 0.90, 0.06, 0.09, 0.02, DARK, 'lit');
    // ---- 车轮与轮拱内衬：胎面带圆肩的轮胎 + 五辐轮毂（辐条之间露出刹车盘）----
    const V2 = (pts) => pts.map((q) => new THREE.Vector2(q[0], q[1]));
    const liner = new THREE.LatheGeometry(V2([[0.412, -0.945], [0.47, -0.945], [0.47, 0.945], [0.412, 0.945], [0.412, -0.945]]), 14, Math.PI, Math.PI).rotateZ(-Math.PI / 2);
    for (const lz of [-AZ, AZ]) put(liner, DARK, 'lit', 0, AY, lz);
    const tire = new THREE.LatheGeometry(V2([[0.205, -0.105], [0.30, -0.11], [0.335, -0.095], [0.345, -0.07], [0.345, 0.07], [0.335, 0.095], [0.30, 0.11], [0.205, 0.105]]), 22).rotateZ(-Math.PI / 2);
    for (const lx of [-0.83, 0.83]) {
      for (const lz of [-AZ, AZ]) {
        const m = CAR.clone().multiply(compose(lx, AY, lz, 0, lx < 0 ? Math.PI : 0, 0)); // 轮心；靠里一侧的车轮掉个头，让外侧朝外
        const wp = (geo, col, kind, px = 0, py = 0, pz = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) => B.add(geo, col, m.clone().multiply(compose(px, py, pz, rx, ry, rz, sx, sy, sz)), kind);
        wp(tire, RUBBER, 'lit');
        wp(cylGeo(0.208, 0.208, 18), DARK, 'lit', -0.035, 0, 0, 0, 0, Math.PI / 2, 1, 0.13, 1); // 轮辋内筒（外端面是辐条后面的深色底）
        wp(cylGeo(0.15, 0.15, 16), 0x7d848c, 'metal', 0.038, 0, 0, 0, 0, Math.PI / 2, 1, 0.012, 1); // 刹车盘
        for (let k = 0; k < 5; k++) { const th = k * TAU / 5 + 0.3; wp(G.box, ALLOY, 'carpaint', 0.06, Math.cos(th) * 0.115, Math.sin(th) * 0.115, th, 0, 0, 0.03, 0.17, 0.05); } // 辐条
        wp(torusGeo(0.2, 0.016, TAU, 20), ALLOY, 'carpaint', 0.085, 0, 0, 0, Math.PI / 2, 0); // 轮辋外沿
        wp(cylGeo(0.05, 0.05, 12), ALLOY, 'carpaint', 0.075, 0, 0, 0, 0, Math.PI / 2, 1, 0.03, 1); // 轮毂盖
      }
    }
    // ---- 前脸：格栅、大灯、转向灯、保险杠、雾灯、车牌、下护板 ----
    // 格栅：深色底板、镀铬外框、五条横向格栅条、中央车标
    const GY = 0.69, GW = 0.74, GH = 0.18;
    cbox(GW, GH, 0.024, DARK, 'lit', 0, GY, 2.152); // 格栅底板
    for (const y of [GY - GH / 2, GY + GH / 2]) cbox(GW + 0.02, 0.02, 0.03, CHROME, 'chrome', 0, y, 2.16); // 外框上下边
    for (const sd of [-1, 1]) cbox(0.02, GH - 0.02, 0.03, CHROME, 'chrome', sd * GW / 2, GY, 2.16); // 外框左右边
    for (let i = 0; i < 5; i++) cbox(GW - 0.02, 0.012, 0.016, SATIN, 'chrome', 0, GY - 0.06 + i * 0.03, 2.164); // 格栅条
    put(cylGeo(0.042, 0.042, 16), CHROME, 'chrome', 0, GY, 2.168, Math.PI / 2, 0, 0, 1, 0.014, 1); // 车标底座
    put(cylGeo(0.027, 0.027, 16), DARK, 'lit', 0, GY, 2.172, Math.PI / 2, 0, 0, 1, 0.012, 1); // 车标
    for (const sd of [-1, 1]) {
      const HX = sd * 0.61, HY = 0.69;
      cbox(0.44, 0.165, 0.026, CHROME, 'chrome', HX, HY, 2.153); // 灯框：四周露出一圈镀铬边
      cbox(0.41, 0.135, 0.026, DARK, 'lit', HX, HY, 2.158); // 灯腔
      for (const [px, r] of [[0.69, 0.05], [0.56, 0.04]]) { // 近光（外侧，大）与远光（内侧，小）
        put(cylGeo(r, r, 16), CHROME, 'chrome', sd * px, HY - 0.008, 2.168, Math.PI / 2, 0, 0, 1, 0.02, 1); // 灯筒
        put(G.sph, 0xffffff, 'carlamp', sd * px, HY - 0.008, 2.177, 0, 0, 0, r * 1.5, r * 1.5, 0.02); // 透镜
      }
      cbox(0.37, 0.012, 0.012, 0xe8f2ff, 'carlamp', HX, HY + 0.052, 2.172); // 日间行车灯
      cbox(0.07, 0.13, 0.026, 0xffa630, 'lit', sd * 0.865, HY, 2.151); // 转向灯
      cbox(0.012, 0.03, 0.09, 0xffa630, 'lit', sd * 0.952, 0.72, 1.93); // 翼子板上的侧转向灯
    }
    pill(1.92, 0.14, 0.12, color, 'carpaint', 0.49, 2.13); // 前保险杠
    for (const sd of [-1, 1]) cbox(0.66, 0.018, 0.012, CHROME, 'chrome', sd * 0.57, 0.545, 2.192); // 保险杠镀铬条（车牌两侧各一段）
    cbox(1.02, 0.09, 0.016, DARK, 'lit', 0, 0.49, 2.186); // 下进气口
    for (const sd of [-1, 1]) {
      cbox(0.30, 0.095, 0.016, DARK, 'lit', sd * 0.70, 0.485, 2.186); // 雾灯框
      put(torusGeo(0.045, 0.007, TAU, 16), CHROME, 'chrome', sd * 0.62, 0.485, 2.196); // 雾灯镀铬圈
      put(cylGeo(0.04, 0.04, 14), 0xfff6c8, 'glow', sd * 0.62, 0.485, 2.194, Math.PI / 2, 0, 0, 1, 0.012, 1); // 雾灯
      for (const y of [0.465, 0.505]) cbox(0.13, 0.012, 0.012, SATIN, 'chrome', sd * 0.765, y, 2.196); // 雾灯框里的导流条
      for (const y of [0.47, 0.51]) cbox(0.27, 0.012, 0.012, SATIN, 'chrome', sd * 0.365, y, 2.196); // 下进气口的格栅条
    }
    cbox(0.44, 0.13, 0.012, DARK, 'lit', 0, 0.49, 2.191); // 车牌框
    cbox(0.42, 0.11, 0.012, PLATE, 'lit', 0, 0.49, 2.196); // 车牌
    plateText(0.49, 2.196, 1); // 车牌上的字符
    pill(1.90, 0.03, 0.13, DARK, 'lit', 0.41, 2.135); // 前唇
    cbox(1.70, 0.12, 0.02, DARK, 'lit', 0, 0.375, 2.136, 0.394); // 下护板
    // 引擎盖上的两条棱线：从大灯上沿拉到 A 柱脚下（两个坡度各一段）
    const crease = cylGeo(0.5, 0.5, 3).toNonIndexed();
    crease.computeVertexNormals();
    for (const sd of [-1, 1]) {
      put(crease, color, 'carpaint', sd * 0.46, 0.9308, 1.85, -Math.PI / 2 + 0.192, 0, 0, 0.03, 0.31, 0.009);
      put(crease, color, 'carpaint', sd * 0.46, 0.9883, 1.425, -Math.PI / 2 + 0.1026, 0, 0, 0.03, 0.56, 0.009);
    }
    // ---- 车尾：尾灯（包住车角）、倒车灯、镀铬条、后保险杠、车牌、排气管、行李箱盖缝 ----
    for (const sd of [-1, 1]) {
      cbox(0.40, 0.13, 0.04, RED, 'cartail', sd * 0.60, 0.72, -2.152); // 尾灯
      cbox(0.03, 0.13, 0.20, RED, 'cartail', sd * 0.945, 0.72, -2.05); // 包角
      cbox(0.11, 0.05, 0.046, PLATE, 'lit', sd * 0.46, 0.72, -2.152); // 倒车灯
    }
    cbox(1.36, 0.014, 0.012, CHROME, 'chrome', 0, 0.80, -2.158); // 尾灯之间的镀铬条
    pill(1.92, 0.14, 0.12, color, 'carpaint', 0.47, -2.13); // 后保险杠
    cbox(0.42, 0.11, 0.012, PLATE, 'lit', 0, 0.47, -2.193); // 车牌
    plateText(0.47, -2.193, -1); // 车牌上的字符
    put(cylGeo(0.035, 0.035, 10), CHROME, 'chrome', -0.55, 0.33, -2.12, Math.PI / 2, 0, 0, 1, 0.14, 1); // 排气管
    cbox(1.44, 0.008, 0.012, SEAM, 'lit', 0, 0.58, -2.152); // 行李箱盖下沿
    for (const sd of [-1, 1]) cbox(0.008, 0.22, 0.012, SEAM, 'lit', sd * 0.72, 0.69, -2.152); // 行李箱盖两侧
    // ---- 侧面：门缝、门把手、腰线镀铬条、后视镜、侧裙、油箱盖 ----
    for (const sd of [-1, 1]) {
      for (const lz of [0.90, -0.10, -0.92]) cbox(0.006, 0.59, 0.012, SEAM, 'lit', sd * 0.951, 0.675, lz); // 门缝
      cbox(0.006, 0.008, 1.82, SEAM, 'lit', sd * 0.951, 0.385, -0.01); // 门槛线
      for (const lz of [0.03, -0.79]) cbox(0.02, 0.028, 0.13, CHROME, 'chrome', sd * 0.957, 0.93, lz); // 门把手
      cbox(0.012, 0.016, 2.40, CHROME, 'chrome', sd * 0.853, 1.048, -0.17); // 腰线镀铬条
      cbox(0.05, 0.10, 1.84, DARK, 'lit', sd * 0.925, 0.31, 0); // 侧裙
      cbox(0.07, 0.02, 0.03, DARK, 'lit', sd * 0.85, 1.09, 0.92); // 后视镜支臂
      cbox(0.11, 0.085, 0.07, color, 'carpaint', sd * 0.90, 1.11, 0.92); // 后视镜壳
      cbox(0.09, 0.065, 0.008, GLASS, 'cglass', sd * 0.90, 1.11, 0.882); // 镜片
    }
    put(cylGeo(0.075, 0.075, 14), SEAM, 'lit', 0.952, 0.86, -1.62, 0, 0, Math.PI / 2, 1, 0.006, 1); // 油箱盖
    // ---- 引擎盖缝与天线 ----
    for (const sd of [-1, 1]) cbox(0.008, 0.006, 0.66, SEAM, 'lit', sd * 0.72, 0.996, 1.36, 0.103);
    put(cylGeo(0.005, 0.008, 6), DARK, 'lit', 0, 1.817, ZR1 - 0.052, -0.35, 0, 0, 1, 0.42, 1); // 天线
    CAR_LIGHTS.push({ x, z, yaw });
    cols.box(x, z, 0.98, 2.2, 0, 1.62, yaw);
  }

  /** 尖桩木板（单位尺寸：宽 1、高 1、厚 1，底面在 y = 0）：正面是五边形，最上面 14% 收成尖顶 */
  const PICKET = (() => {
    const s = 0.86, p = [
      // 正面、背面
      -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, s, 0.5, -0.5, 0, 0.5, 0.5, s, 0.5, -0.5, s, 0.5, -0.5, 0, 0.5, -0.5, s, 0.5, 0, 1, 0.5, 0.5, s, 0.5, 0, 1, 0.5, -0.5, s, 0.5,
      0.5, 0, -0.5, -0.5, 0, -0.5, -0.5, s, -0.5, 0.5, 0, -0.5, -0.5, s, -0.5, 0.5, s, -0.5, 0.5, 0, -0.5, 0.5, s, -0.5, 0, 1, -0.5, -0.5, s, -0.5, 0, 1, -0.5, 0.5, s, -0.5,
      // 两个侧面
      0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, s, -0.5, 0.5, 0, 0.5, 0.5, s, -0.5, 0.5, s, 0.5,
      -0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, s, 0.5, -0.5, 0, -0.5, -0.5, s, 0.5, -0.5, s, -0.5,
      // 两个斜面
      0.5, s, 0.5, 0.5, s, -0.5, 0, 1, -0.5, 0.5, s, 0.5, 0, 1, -0.5, 0, 1, 0.5,
      -0.5, s, -0.5, -0.5, s, 0.5, 0, 1, 0.5, -0.5, s, -0.5, 0, 1, 0.5, 0, 1, -0.5,
    ];
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(p, 3));
    g.computeVertexNormals();
    return g;
  })();
  /** 四棱锥（底面 1×1、高 1、棱角分明）：方柱的尖帽 */
  const PYRAMID = new THREE.ConeGeometry(Math.SQRT1_2, 1, 4, 1, false, Math.PI / 4).toNonIndexed();
  PYRAMID.computeVertexNormals();
  /** 白色尖桩篱笆：沿坐标轴的一段。一块块尖顶木板（高矮、歪正略有参差，离地 5 厘米），横档钉在背对场地中心的一侧，两端是戴尖帽的方柱。不挡子弹与视线。
   *  bold：加粗木板、每约 3 米立一根戴红帽的方柱，俯视也醒目（植物方用） */
  function picket(x0, z0, x1, z1, bold = false) {
    const alongX = Math.abs(x1 - x0) > Math.abs(z1 - z0);
    const len = alongX ? Math.abs(x1 - x0) : Math.abs(z1 - z0), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2;
    const W = bold ? tintOf(0xffffff, 'wood') : T.woodWhite, rail = bold ? 0.11 : 0.07, pw = bold ? 0.36 : 0.3, pt = bold ? 0.1 : 0.06, gap = bold ? 0.46 : 0.42;
    const back = (alongX ? cz : cx) >= 0 ? 1 : -1, off = back * (pt / 2 + rail / 2 - 0.004), rcx = alongX ? cx : cx + off, rcz = alongX ? cz + off : cz;
    for (const y of bold ? [0.34, 0.82, 1.24] : [0.42, 1.02]) box(alongX ? len : rail, 0.1, alongX ? rail : len, W, rcx, y, rcz, 0, 'wood');
    const n = Math.max(1, Math.round(len / gap)), yaw = alongX ? 0 : Math.PI / 2;
    for (let i = 0; i < n; i++) {
      const t = (i + 0.5) / n, px = x0 + (x1 - x0) * t, pz = z0 + (z1 - z0) * t;
      B.add(PICKET, W, compose(px, 0.05, pz, 0, yaw + rand(-0.03, 0.03), 0, pw, 1.45 + rand(-0.035, 0.035), pt), 'wood');
    }
    if (bold) {
      const m = Math.max(1, Math.round(len / 3.2));
      for (let i = 0; i <= m; i++) {
        const t = i / m, px = x0 + (x1 - x0) * t, pz = z0 + (z1 - z0) * t;
        box(0.24, 1.44, 0.24, W, px, 0.72, pz, 0, 'wood');
        box(0.32, 0.06, 0.32, W, px, 1.47, pz, 0, 'wood');
        B.add(PYRAMID, tintOf(0xd9534a, 'wood'), compose(px, 1.58, pz, 0, 0, 0, 0.36, 0.16, 0.36), 'wood');
      }
    } else {
      for (const t of [0, 1]) {
        const px = x0 + (x1 - x0) * t, pz = z0 + (z1 - z0) * t;
        box(0.15, 1.6, 0.15, W, px, 0.8, pz, 0, 'wood');
        box(0.21, 0.05, 0.21, W, px, 1.625, pz, 0, 'wood');
        B.add(PYRAMID, W, compose(px, 1.71, pz, 0, 0, 0, 0.22, 0.12, 0.22), 'wood');
      }
    }
    const th = bold ? 0.13 : 0.1;
    cols.box(cx, cz, alongX ? len / 2 : th, alongX ? th : len / 2, 0, 1.5, 0, { shoot: false, sight: false });
  }
  const picketFence = (x, z0, z1) => picket(x, z0, x, z1);

  function pot(x, z) {
    cyl(0.6, 0.45, 0.9, T.terra, x, 0.45, z, 0, 0, 0, 12, 'brick');
    cyl(0.64, 0.64, 0.12, T.terraDk, x, 0.86, z, 0, 0, 0, 12, 'brick');
    lump(0.74, GREENS[0], x, 1.35, z, 1, 0.85, 1, 'hedge');
    lump(0.44, GREENS[2], x + 0.3, 1.76, z - 0.1, 1, 0.95, 1, 'hedge', true);
    lump(0.38, GREENS_L[0], x - 0.34, 1.7, z + 0.22, 1, 0.9, 1, 'hedge', true);
    for (let i = 0; i < 5; i++) { // 垂在盆沿外的枝叶
      const a = i / 5 * TAU + 0.4;
      lump(0.2, pick([GREENS[1], GREENS[3]]), x + Math.cos(a) * 0.64, 1.1 + rand(0.28), z + Math.sin(a) * 0.64, 1, 0.8, 1, 'hedge', true);
    }
    cols.cyl(x, z, 0.62, 0, 1.7);

  }

  function gnome(x, z) {
    cone(0.3, 0.62, 0x3d7fd9, x, 0.31, z);
    sph(0.2, 0xf2c9a0, x, 0.7, z, 1, 1, 1, undefined, true);
    cone(0.23, 0.52, 0xd94a3d, x, 1.07, z);
    sph(0.09, 0xffffff, x, 0.6, z + 0.18, 1, 1.2, 0.7, undefined, true);
    cols.cyl(x, z, 0.3, 0, 1.2);
  }

  function hay(x, z, y = 0, yaw = 0) {
    box(1.5, 0.9, 0.9, T.hay, x, y + 0.45, z, yaw, 'wood');
    for (const lx of [-0.4, 0.4]) { const [px, pz] = local(x, z, yaw, lx, 0); box(0.07, 0.92, 0.92, T.hayDk, px, y + 0.45, pz, yaw, 'wood'); }
    cols.box(x, z, 0.75, 0.45, y, y + 0.9, yaw);
    W.occluders.push({ x, z, hx: 0.75, hz: 0.45, y0: y, y1: y + 0.9, c: Math.cos(yaw), s: Math.sin(yaw) }); // 实心草垛
  }

  function picnic(x, z, yaw) {
    box(2.4, 0.1, 1.0, T.woodLt, x, 0.8, z, yaw, 'wood');
    for (const lz of [-0.8, 0.8]) { const [px, pz] = local(x, z, yaw, 0, lz); box(2.4, 0.08, 0.36, T.woodLt, px, 0.45, pz, yaw, 'wood'); }
    for (const [lx, lz] of [[-1.0, -0.42], [1.0, -0.42], [-1.0, 0.42], [1.0, 0.42]]) { const [px, pz] = local(x, z, yaw, lx, lz); box(0.1, 0.8, 0.1, T.woodDk, px, 0.4, pz, yaw, 'wood'); }
    cols.box(x, z, 1.2, 0.98, 0, 0.86, yaw);
  }

  function barricade(x, z, yaw) {
    box(2.4, 0.26, 0.08, T.woodWhite, x, 0.92, z, yaw, 'wood');
    box(2.4, 0.26, 0.08, T.woodWhite, x, 0.56, z, yaw, 'wood');
    for (const lx of [-0.8, 0, 0.8]) { const [px, pz] = local(x, z, yaw, lx, 0); box(0.42, 0.27, 0.1, T.woodOrange, px, 0.92, pz, yaw, 'wood'); }
    for (const lx of [-1.05, 1.05]) { const [px, pz] = local(x, z, yaw, lx, 0); box(0.09, 1.1, 0.5, 0x9aa3ad, px, 0.55, pz, yaw); }
    cols.box(x, z, 1.2, 0.22, 0, 1.1, yaw);
  }

  function trafficCone(x, z) {
    box(0.46, 0.05, 0.46, 0xf26a1b, x, 0.025, z);
    cone(0.2, 0.6, 0xf26a1b, x, 0.33, z);
    cyl(0.105, 0.14, 0.12, 0xffffff, x, 0.34, z, 0, 0, 0, 8);
    cols.cyl(x, z, 0.2, 0, 0.6);
  }

  // ---------- 花园物件 ----------
  /** 绕局部 X 轴倾斜 tilt 的长条（先倾斜再按 yaw 转向）：扶手、秋千腿、躺椅靠背等 */
  function tiltBox(w, h, d, color, x, y, z, yaw, tilt, kind) {
    B.add(G.box, color, new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(tilt, yaw, 0, 'YXZ')), new THREE.Vector3(w, h, d)), kind);
  }
  /** 轴线沿局部 Z 的横放圆柱（轮子） */
  function wheel(r, w, color, x, y, z, yaw, seg = 10, kind) {
    B.add(cylGeo(r, r, seg), color, new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, yaw, 0, 'YXZ')), new THREE.Vector3(1, w, 1)), kind);
  }

  /** 铁皮垃圾桶：镀锌钢圆桶，上宽下窄；桶身一圈竖向瓦楞筋，上下各一道箍；桶盖带一圈压纹帽檐和提手（高约 1.1 米） */
  function trashCan(x, z, yaw = 0) {
    const C = { body: 0xb3bdca, rib: 0xd9e0e8, band: 0x8f9aa9, lid: 0x9faab9, dash: 0xd0d8e2, handle: 0x7c8694 };
    const N = 16, lean = Math.atan2(0.06, 0.9);
    const face = (i) => Math.PI / 2 - (i + 0.5) / N * TAU; // 圆台每个侧面的中心方位（与圆柱几何的顶点对齐）
    cyl(0.43, 0.37, 0.9, C.body, x, 0.45, z, 0, 0, 0, N, 'metal');
    for (let i = 0; i < N; i++) { // 瓦楞筋：贴着桶身锥度略微外倾
      const a = face(i);
      tiltBox(0.07, 0.76, 0.03, C.rib, x + Math.cos(a) * 0.408, 0.46, z + Math.sin(a) * 0.408, Math.PI / 2 - a, lean, 'metal');
    }
    cyl(0.447, 0.44, 0.06, C.band, x, 0.87, z, 0, 0, 0, N, 'metal');
    cyl(0.386, 0.376, 0.06, C.band, x, 0.03, z, 0, 0, 0, N, 'metal');
    // 桶盖：帽檐（侧面一圈压纹）+ 两级穹顶 + 提手
    cyl(0.485, 0.485, 0.11, C.lid, x, 0.955, z, 0, 0, 0, N, 'metal');
    for (let i = 0; i < N; i++) {
      const a = face(i);
      box(0.05, 0.075, 0.016, C.dash, x + Math.cos(a) * 0.48, 0.955, z + Math.sin(a) * 0.48, Math.PI / 2 - a, 'metal');
    }
    cyl(0.34, 0.475, 0.05, C.lid, x, 1.035, z, 0, 0, 0, N, 'metal');
    cyl(0.15, 0.34, 0.05, C.lid, x, 1.085, z, 0, 0, 0, N, 'metal');
    B.add(torusGeo(0.085, 0.02, Math.PI, 10), C.handle, compose(x, 1.105, z, 0, yaw, 0, 1, 0.72, 1), 'metal');
    cols.cyl(x, z, 0.48, 0, 1.1);
  }

  /** 除草车：红色手推式割草机（车身 0.78×1.16，推把高 1.1 米）：圆头底盘 + 发动机（气缸散热片、拉绳启动盘、油箱、空滤、消声器）+ 集草袋 + 四轮 + 推把 */
  function mower(x, z, yaw = 0) {
    // 局部坐标：+z 车头、+x 车身右侧；rx / rz 是绕车身横轴 / 纵轴的倾斜。整机不用随机数，每次长出来的都一样
    const at = (lx, y, lz, rx, rz, sx, sy, sz) => { const [px, pz] = local(x, z, yaw, lx, lz); return new THREE.Matrix4().compose(new THREE.Vector3(px, y, pz), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, yaw, rz, 'YXZ')), new THREE.Vector3(sx, sy, sz)); };
    const lb = (w, h, d, c, lx, y, lz, kind) => B.add(G.box, c, at(lx, y, lz, 0, 0, w, h, d), kind);
    const lbx = (w, h, d, c, lx, y, lz, rx, kind) => B.add(G.box, c, at(lx, y, lz, rx, 0, w, h, d), kind);
    const lbr = (w, h, d, c, lx, y, lz, rz, kind) => B.add(G.box, c, at(lx, y, lz, 0, rz, w, h, d), kind);
    const lc = (rt, rb, h, c, lx, y, lz, seg = 12, kind) => B.add(cylGeo(rt, rb, seg), c, at(lx, y, lz, 0, 0, 1, h, 1), kind);
    const tubeX = (r, len, c, lx, y, lz, seg = 10, kind) => B.add(cylGeo(r, r, seg), c, at(lx, y, lz, 0, Math.PI / 2, 1, len, 1), kind); // 轴沿左右
    const tubeZ = (r, len, c, lx, y, lz, seg = 10, kind) => B.add(cylGeo(r, r, seg), c, at(lx, y, lz, Math.PI / 2, 0, 1, len, 1), kind); // 轴沿前后
    const nose = (cy, h, r, zk, c, lz) => B.add(cylGeo(r, r, 20), c, at(0, cy, lz, 0, 0, 1, h + 0.004, zk)); // 车头：压扁的圆柱，两侧与方盒相切
    const RED = 0xd9342b, RED_D = 0xa8231d, GRAY = 0x8f98a3, DARK = 0x3b3f46, BLACK = 0x1c1c1e, HUB = 0xb0b7c0, YEL = 0xf2c230, STEEL = 0xaab2bc;

    // 底盘：灰色底板 + 深红裙边 + 红色上壳
    lb(0.78, 0.07, 0.96, GRAY, 0, 0.215, -0.1);
    nose(0.215, 0.07, 0.39, 0.5, GRAY, 0.38);
    lb(0.76, 0.1, 0.94, RED_D, 0, 0.29, -0.1);
    nose(0.29, 0.1, 0.38, 0.48, RED_D, 0.37);
    lb(0.72, 0.2, 0.92, RED, 0, 0.42, -0.1);
    nose(0.42, 0.2, 0.36, 0.45, RED, 0.36);

    // 车头：顶面铭牌、前保险杠（横管 + 两个支架）
    lb(0.2, 0.012, 0.07, 0xe8e2d0, 0, 0.526, 0.42, 'metal');
    tubeX(0.02, 0.66, STEEL, 0, 0.3, 0.625, 10, 'metal');
    for (const sx of [-0.2, 0.2]) lb(0.03, 0.03, 0.09, GRAY, sx, 0.3, 0.585, 'metal');

    // 右侧排草口：黑色开口 + 向外下斜的导草板（带两道挡边）
    lb(0.02, 0.08, 0.26, 0x141516, 0.365, 0.37, 0.02);
    lbr(0.17, 0.02, 0.28, RED_D, 0.45, 0.33, 0.02, -0.5);
    for (const sz of [-0.135, 0.155]) lbr(0.17, 0.05, 0.015, RED_D, 0.462, 0.352, sz, -0.5);

    // 发动机：底板（四角螺栓）+ 曲轴箱 + 带四片散热片的气缸与火花塞 + 拉绳启动盘 + 油箱 + 空滤 + 消声器
    lb(0.4, 0.025, 0.54, 0x5a6068, 0, 0.5325, 0.02, 'metal');
    for (const [bx, bz] of [[-0.17, -0.22], [0.17, -0.22], [-0.17, 0.26], [0.17, 0.26]]) lc(0.012, 0.012, 0.012, 0xc8ced6, bx, 0.551, bz, 6, 'metal');
    lb(0.3, 0.13, 0.3, DARK, 0, 0.61, 0.06);
    lc(0.07, 0.07, 0.15, 0x4a4f57, 0, 0.75, 0.2, 12, 'metal');
    for (const fy of [0.7, 0.735, 0.77, 0.805]) lc(0.105, 0.105, 0.012, 0x9aa2ac, 0, fy, 0.2, 14, 'metal');
    lc(0.075, 0.075, 0.02, 0x6b727b, 0, 0.835, 0.2, 12, 'metal');
    lc(0.014, 0.014, 0.05, 0xe9e6dc, 0, 0.87, 0.2, 6);
    lc(0.008, 0.008, 0.02, 0x2a2d32, 0, 0.905, 0.2, 6);
    lc(0.125, 0.125, 0.06, 0x23262b, 0, 0.705, 0.0, 16);
    lc(0.04, 0.04, 0.012, HUB, 0, 0.741, 0.0, 10, 'metal');
    lb(0.008, 0.008, 0.05, 0xd8c9a0, 0.055, 0.745, 0.085); // 拉绳
    lb(0.07, 0.03, 0.035, BLACK, 0.085, 0.752, 0.115); // 拉绳把手
    lb(0.28, 0.1, 0.13, 0x2b2e33, 0, 0.725, -0.185);
    lc(0.042, 0.042, 0.03, YEL, 0, 0.79, -0.185, 10);
    lb(0.05, 0.04, 0.05, DARK, -0.16, 0.6, 0.03);
    lc(0.055, 0.055, 0.1, 0xb9c0c8, -0.2, 0.645, 0.03, 12);
    lc(0.06, 0.06, 0.025, BLACK, -0.2, 0.7075, 0.03, 12);
    tubeZ(0.05, 0.2, 0x7d848d, 0.205, 0.63, 0.04, 12, 'metal');
    for (const mz of [-0.055, 0.135]) tubeZ(0.054, 0.02, 0x4a4f57, 0.205, 0.63, mz, 12, 'metal');
    tubeZ(0.014, 0.09, 0x4a4f57, 0.205, 0.63, -0.1, 8, 'metal');
    lb(0.06, 0.008, 0.06, 0x4a4f57, 0.205, 0.665, -0.12, 'metal');

    // 尾部集草袋：夹在两根推把之间，上沿一圈包边
    lb(0.5, 0.28, 0.38, 0x34383d, 0, 0.42, -0.76);
    lb(0.46, 0.2, 0.06, 0x2c3035, 0, 0.38, -0.975);
    lb(0.52, 0.03, 0.4, 0x4a4f57, 0, 0.575, -0.76, 'metal');

    // 四个轮子：轴沿左右，前轮小、后轮大；轮胎 + 轮毂 + 红色中心盖 + 14 块胎纹
    for (const [sx, lz, r] of [[-1, 0.37, 0.17], [1, 0.37, 0.17], [-1, -0.37, 0.2], [1, -0.37, 0.2]]) {
      const lx = sx * 0.44, wy = r + 0.006;
      tubeX(r, 0.08, BLACK, lx, wy, lz, 16);
      tubeX(r * 0.56, 0.09, HUB, lx, wy, lz, 12);
      tubeX(r * 0.2, 0.1, RED, lx, wy, lz, 8);
      tubeX(0.02, 0.08, 0x5a6068, sx * 0.4, wy, lz, 6, 'metal');
      for (let k = 0; k < 14; k++) { const a = k / 14 * TAU; lbx(0.082, 0.012, 0.036, BLACK, lx, wy + Math.cos(a) * r, lz + Math.sin(a) * r, a); }
    }

    // 推把：两根斜杆 + 上横梁 + 下横撑 + 两端握把 + 安全压杆（两根连杆撑在横梁后面）
    for (const sx of [-0.28, 0.28]) {
      lbx(0.04, 1.112, 0.04, DARK, sx, 0.74, -0.86, -0.913, 'metal');
      lb(0.07, 0.08, 0.07, 0x5a6068, sx, 0.5, -0.54, 'metal');
      lbx(0.014, 0.0762, 0.014, DARK, sx * 0.893, 1.095, -1.335, -1.166, 'metal');
    }
    tubeX(0.02, 0.62, DARK, 0, 1.08, -1.3, 10, 'metal');
    tubeX(0.014, 0.56, DARK, 0, 0.74, -0.86, 8, 'metal');
    for (const sx of [-0.19, 0.19]) tubeX(0.027, 0.17, BLACK, sx, 1.08, -1.3, 10);
    tubeX(0.011, 0.5, DARK, 0, 1.11, -1.37, 8, 'metal');

    // 后左轮上方的黄色调节手柄
    lbx(0.025, 0.12, 0.025, DARK, -0.37, 0.56, -0.42, -0.3, 'metal');
    lc(0.028, 0.028, 0.035, YEL, -0.37, 0.63, -0.44, 8);
    cols.box(x, z, 0.4, 0.6, 0, 0.85, yaw);
  }

  /** 木桶（高 1.02 米） */
  function barrel(x, z) {
    cyl(0.4, 0.36, 1.0, T.wood, x, 0.5, z, 0, 0, 0, 12, 'wood');
    cyl(0.43, 0.43, 0.07, 0x4a4f57, x, 0.26, z, 0, 0, 0, 12);
    cyl(0.44, 0.44, 0.07, 0x4a4f57, x, 0.76, z, 0, 0, 0, 12);
    cyl(0.36, 0.36, 0.03, T.woodDk, x, 1.0, z, 0, 0, 0, 12, 'wood');    cols.cyl(x, z, 0.44, 0, 1.02);
  }

  /** 陶罐堆：大小两个陶盆叠放，顶上一株灌木（高 2 米，替代原来的双层木箱） */
  function potStack(x, z) {
    cyl(0.6, 0.44, 0.8, T.terra, x, 0.4, z, 0, 0, 0, 12, 'brick');
    cyl(0.64, 0.64, 0.1, T.terraDk, x, 0.78, z, 0, 0, 0, 12, 'brick');
    cyl(0.42, 0.3, 0.5, T.terra, x, 1.05, z, 0, 0, 0, 12, 'brick');
    cyl(0.45, 0.45, 0.08, T.terraDk, x, 1.28, z, 0, 0, 0, 12, 'brick');
    sph(0.56, GREENS[0], x, 1.62, z, 1, 0.9, 1, 'hedge');
    sph(0.32, GREENS[2], x + 0.28, 1.95, z - 0.12, 1, 1, 1, 'hedge', true);
    for (let i = 0; i < 4; i++) { const a = i / 4 * TAU + 0.4; flower(x + Math.cos(a) * 0.52, 1.1, z + Math.sin(a) * 0.52, 0.28); }
    cols.cyl(x, z, 0.62, 0, 2.0);
  }

  /** 灌木花箱：四面横板拼的木箱（上下各一道深色边框）+ 修剪成球的灌木（高 2.1 米，替代原来的双层木箱） */
  function shrubBox(x, z, yaw = 0) {
    const S = 1.3, PT = 0.05, GAP = 0.012, Y0 = 0.13, Y1 = 0.85, rows = 3, ph = (Y1 - Y0 - (rows - 1) * GAP) / rows;
    // 箱芯：板缝里露出的是它。GI 先吃一只看不见的浅色木箱，再吃箱芯
    box(S - 0.2, 0.85, S - 0.2, T.woodLt, x, 0.475, z, yaw, 'wood');
    box(S - 0.13, 0.91, S - 0.13, 0x2a1a10, x, 0.475, z, yaw);
    for (const sd of boxSides(S, S, yaw, S, S - 2 * PT)) {
      const [px, pz] = onSide(x, z, yaw, sd, 0, S / 2 - PT / 2);
      for (let i = 0; i < rows; i++) plank(sd.len, ph, PT, shade(T.woodLt, rand(0.86, 1.1)), px, Y0 + i * (ph + GAP) + ph / 2, pz, sd.ry);
    }
    box(1.36, 0.1, 1.36, T.woodDk, x, 0.9, z, yaw, 'wood');
    box(1.36, 0.1, 1.36, T.woodDk, x, 0.08, z, yaw, 'wood');
    box(1.1, 0.06, 1.1, 0x5c3d28, x, 0.97, z, yaw);
    lump(0.84, GREENS[1], x, 1.62, z, 1, 0.95, 1, 'hedge');
    lump(0.52, GREENS[2], x + 0.42, 2.0, z - 0.2, 1, 1, 1, 'hedge', true);
    lump(0.46, GREENS[0], x - 0.4, 1.95, z + 0.3, 1, 1, 1, 'hedge', true);
    lump(0.4, GREENS_L[0], x - 0.08, 2.28, z - 0.08, 1, 0.9, 1, 'hedge', true);

    for (let i = 0; i < 6; i++) {
      const a = rand(TAU), r = rand(0.2, 0.7);
      sph(0.1, pick(FLOWER_COLORS), x + Math.cos(a) * r, 1.62 + 0.78 * Math.sqrt(1 - (r / 0.82) ** 2), z + Math.sin(a) * r, 1, 1, 1, undefined, true);
    }
    cols.box(x, z, 0.66, 0.66, 0, 2.1, yaw);
    // 只有下面的木箱是实心的；上面那团灌木是球形，比碰撞盒小得多，不能当遮挡体
    W.occluders.push({ x, z, hx: 0.65, hz: 0.65, y0: 0, y1: 0.95, c: Math.cos(yaw), s: Math.sin(yaw) });
  }

  /** 鸟浴盆（高 1.18 米） */
  function birdBath(x, z) {
    cyl(0.36, 0.42, 0.12, T.stone, x, 0.06, z, 0, 0, 0, 12, 'stone');
    cyl(0.13, 0.17, 0.86, T.stone, x, 0.55, z, 0, 0, 0, 10, 'stone');
    cyl(0.56, 0.22, 0.2, T.stoneLt, x, 1.06, z, 0, 0, 0, 14, 'stone');
    cyl(0.5, 0.5, 0.02, 0x5cc0f0, x, 1.15, z, 0, 0, 0, 14);
    cols.cyl(x, z, 0.4, 0, 1.18);
  }

  /** 洒水壶（小装饰，无碰撞） */
  function wateringCan(x, y, z, yaw = 0, color = 0x3f9a5a) {
    cyl(0.2, 0.22, 0.34, color, x, y + 0.17, z, 0, 0, 0, 10);
    const [sx, sz] = local(x, z, yaw, 0.3, 0);
    box(0.4, 0.05, 0.05, color, sx, y + 0.27, sz, yaw);
    const [rx, rz] = local(x, z, yaw, 0.52, 0);
    sph(0.07, 0xd9d9d9, rx, y + 0.27, rz, 1, 1, 1, undefined, true);
    const [hx, hz] = local(x, z, yaw, -0.26, 0);
    box(0.05, 0.3, 0.05, color, hx, y + 0.27, hz, yaw);
    box(0.16, 0.05, 0.05, color, hx + Math.cos(yaw) * 0.06, y + 0.43, hz - Math.sin(yaw) * 0.06, yaw);
  }

  /** 稻草人（高 2.5 米） */
  function scarecrow(x, z, yaw = 0) {
    cyl(0.05, 0.06, 2.3, T.woodDk, x, 1.15, z, 0, 0, 0, 6, 'wood');
    box(1.7, 0.08, 0.08, T.woodDk, x, 1.62, z, yaw, 'wood');
    box(0.56, 0.66, 0.3, 0x3d7fd9, x, 1.42, z, yaw);
    box(0.6, 0.1, 0.34, 0x8a5a2b, x, 1.08, z, yaw);
    for (const s of [-1, 1]) { const [px, pz] = local(x, z, yaw, s * 0.92, 0); sph(0.13, T.hay, px, 1.62, pz, 1.3, 0.8, 0.8, undefined, true); }
    sph(0.26, T.hay, x, 2.02, z, 1, 1, 1, undefined, true);
    for (const s of [-1, 1]) { const [px, pz] = local(x, z, yaw, s * 0.1, 0.23); sph(0.04, 0x1c1c1e, px, 2.06, pz, 1, 1, 1, undefined, true); }
    sph(0.06, 0xf08a24, x + Math.sin(yaw) * 0.26, 1.98, z + Math.cos(yaw) * 0.26, 1, 1, 1, undefined, true);
    cyl(0.5, 0.5, 0.04, 0xc9962e, x, 2.24, z, 0, 0, 0, 12);
    cone(0.26, 0.36, 0xc9962e, x, 2.42, z);
    cols.cyl(x, z, 0.22, 0, 2.5);
  }

  /** 秋千架：A 字支架 + 横梁 + 两副秋千（只有四条腿有碰撞，座位悬空）。
   *  支架是喷塑的圆钢管（磨砂烤漆：受光处是柔和的宽高光，掠射角下才有淡淡的泛光）；横梁两头有端盖，
   *  柱脚是带地脚螺栓的法兰盘和球形接头，顶部用两块连接板和螺栓把两条腿锁在横梁的套管上；
   *  吊绳是逐节相扣的镀锌链条，座位是两块带木纹的木板，用带吊环的螺栓固定。
   *  四条腿脚下有接地阴影，座位正下方略暗。 */
  function swingSet(x, z, yaw = 0) {
    const H = 2.6, HW = 1.9, FOOT = 0.55, SEAT_Y = 0.61;
    const col = 0xf3f1ea, colD = 0xd6d4cc, ZINC = 0xb4bcc6; // 白色喷塑；端盖、套管、连接板、法兰盘这些接头件用略深的白，螺栓与链条是镀锌色
    const P = (lx, lz) => local(x, z, yaw, lx, lz); // 局部坐标（X 沿横梁、Z 前后）→ 世界坐标
    const alongX = (r, len, color, lx, y, lz, seg, kind) => { const [px, pz] = P(lx, lz); cyl(r, r, len, color, px, y, pz, 0, yaw, Math.PI / 2, seg, kind); }; // 轴线沿横梁的圆管
    /** 平放的木板（长 L 沿横梁方向、宽 w、厚 t）：木纹顺着板长方向走。条带与起点按序号取固定值，不动全局随机序列 */
    const flatPlank = (i, L, w, t, color, wx, wz, y) => {
      const g = G.box.clone(), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
      const strip = (i * 2 + 1) % 6, v0 = (i * 0.37) % 1, flip = i % 2 === 1, k = Math.min(1, t / w);
      for (let v = 0; v < p.count; v++) {
        const ax = Math.abs(n.getX(v)), ay = Math.abs(n.getY(v));
        const across = ax > 0.5 ? p.getY(v) + 0.5 : ay > 0.5 ? (p.getZ(v) + 0.5) * k : p.getY(v) + 0.5;
        const along = ax > 0.5 ? (p.getZ(v) + 0.5) * t : p.getX(v) + 0.5;
        uv.setXY(v, (strip + 0.04) / 6 + 0.92 / 6 * (flip ? 1 - across : across), v0 + along * L / 1.7);
      }
      B.addUV(g, color, new THREE.Matrix4().compose(new THREE.Vector3(wx, y, wz), new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, yaw, 0, 'YXZ')), new THREE.Vector3(L, w, t)), 'wood');
    };
    // 横梁与两头的端盖
    alongX(0.06, HW * 2 + 0.3, col, 0, H, 0, 14, 'paint');
    for (const s of [-1, 1]) {
      alongX(0.068, 0.03, colD, s * (HW + 0.15), H, 0, 14, 'paint');
      const [dx, dz] = P(s * (HW + 0.165), 0);
      B.add(G.sph, colD, compose(dx, H, dz, 0, yaw, 0, 0.04, 0.118, 0.118), 'paint');
    }
    // 四条腿：法兰盘 + 地脚螺栓 + 球形接头 + 斜撑到横梁
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const [fx, fz] = P(sx * HW, sz * FOOT), [ax, az] = P(sx * HW, sz * 0.03);
      cyl(0.1, 0.105, 0.02, colD, fx, 0.01, fz, 0, 0, 0, 14, 'paint');
      for (let k = 0; k < 4; k++) { const a = k / 4 * TAU + 0.6; cyl(0.012, 0.012, 0.026, ZINC, fx + Math.cos(a) * 0.076, 0.03, fz + Math.sin(a) * 0.076, 0, 0, 0, 6, 'metal'); }
      sph(0.07, colD, fx, 0.085, fz, 1, 0.8, 1, 'paint', true);
      limb(fx, 0.07, fz, ax, H - 0.01, az, 0.05, 0.05, col, 12, 'paint');
      cols.cyl(fx, fz, 0.12, 0, H);
      aoBlob(fx, fz, 0.13, 0.13, 0, 0.45, 0.32);
    }
    // 腿顶：横梁上的套管 + 内外两块连接板 + 螺栓
    for (const sx of [-1, 1]) {
      alongX(0.076, 0.124, colD, sx * HW, H, 0, 14, 'paint');
      for (const sd of [-1, 1]) { const [px, pz] = P(sx * HW + sd * 0.062, 0); B.add(gussetGeo(H), colD, compose(px, 0, pz, 0, yaw, 0, 1, 1, 1), 'paint'); }
      for (const sd of [-1, 1]) for (const [bz, by] of [[-0.035, H], [0.035, H], [-0.084, H - 0.27], [0.084, H - 0.27]]) { // 两面都有螺栓头
        const [px, pz] = P(sx * HW + sd * 0.076, bz);
        cyl(0.016, 0.016, 0.02, ZINC, px, by, pz, 0, yaw, Math.PI / 2, 6, 'metal');
      }
    }
    // 两副秋千：横梁上的吊耳、逐节相扣的链条、带吊环的螺栓、两块木板
    const link = torusGeo(0.022, 0.0075, TAU, 8), eye = torusGeo(0.02, 0.007, TAU, 10), Y_TOP = H - 0.162, Y_BOT = SEAT_Y + 0.093;
    for (const sx of [-0.85, 0.85]) {
      const [px, pz] = P(sx, 0);
      for (const s of [-0.28, 0.28]) {
        const [hx, hz] = P(sx + s, 0);
        alongX(0.071, 0.05, ZINC, sx + s, H, 0, 12, 'metal');
        B.add(eye, ZINC, compose(hx, H - 0.092, hz, 0, yaw, 0), 'metal');
        const n = Math.round((Y_TOP - Y_BOT) / 0.054) + 1, dy = (Y_TOP - Y_BOT) / (n - 1);
        for (let i = 0; i < n; i++) B.add(link, ZINC, compose(hx, Y_TOP - i * dy, hz, 0, yaw + ((i + 1) % 2) * Math.PI / 2, 0, 1, 1.6, 1), 'metal');
        box(0.04, 0.01, 0.27, ZINC, hx, SEAT_Y - 0.02, hz, yaw, 'metal'); // 木板下的扁钢压条
        cyl(0.008, 0.008, 0.085, ZINC, hx, SEAT_Y + 0.012, hz, 0, 0, 0, 6, 'metal'); // 螺杆
        cyl(0.024, 0.024, 0.005, ZINC, hx, SEAT_Y + 0.0175, hz, 0, 0, 0, 10, 'metal'); // 垫片
        cyl(0.014, 0.014, 0.012, ZINC, hx, SEAT_Y + 0.026, hz, 0, 0, 0, 6, 'metal'); // 螺母
        B.add(eye, ZINC, compose(hx, SEAT_Y + 0.052, hz, 0, yaw, 0), 'metal');
      }
      const [qx, qz] = P(sx, -0.072), [rx, rz] = P(sx, 0.072);
      flatPlank(0, 0.72, 0.136, 0.03, shade(T.woodLt, 1.04), qx, qz, SEAT_Y);
      flatPlank(1, 0.72, 0.136, 0.03, shade(T.woodLt, 0.9), rx, rz, SEAT_Y);
      aoBlob(px, pz, 0.36, 0.14, yaw, 0.14, 0.42); // 座位正下方略暗
    }
  }

  /** 铸铁壁灯（野餐棚的立柱上、温室的立柱上用的是同一款）：背板 + 灯臂 + 弧形撑 + 吊环 + 六角灯笼，夜里点亮（见 setNight）。
   *  局部坐标：x = 0 是灯所在的竖直面，墙面在 z = fz，灯朝 s·z 那一面伸出；K 是局部坐标小工具 { plate, cyl, put, beam }。
   *  返回灯罩中心 [lx, y, lz]。 */
  function castWallLamp(K, s, fz) {
    // 灯的尺寸：灯臂高度 AY、灯臂外伸 OFF、背板中心 PY、灯罩中心 GY、灯罩上下半径 GT / GB 与高度 GH、弧形撑半径 BR
    const AY = 2.3, OFF = 0.26, PY = AY - 0.03, GY = AY - 0.2845, GT = 0.082, GB = 0.06, GH = 0.2, BR = 0.15, BOLT = 0x6f747b;
    const { plate, cyl, put, beam } = K;
    const lz = fz + s * OFF; // 灯罩所在的局部 z
    const X1 = [1, 0, 0], Y1 = [0, 1, 0], Z1 = [0, 0, 1], ZY = [-1, 0, 0]; // 局部坐标轴
    // 背板（四角各一颗螺栓）；灯臂根部一圈凸台
    plate(0, PY, fz + s * 0.006);
    for (const bx of [-1, 1]) for (const by of [-1, 1]) cyl(0.009, 0.006, BOLT, bx * 0.038, PY + by * 0.088, fz + s * 0.015, Z1, 6); // 螺栓
    cyl(0.03, 0.022, LAMP_IRON, 0, AY, fz + s * 0.023, Z1, 8); // 凸台
    // 灯臂 + 弧形撑（四分之一圆，八段小圆棒拼成）+ 三颗小铜球
    cyl(0.012, OFF - 0.03, LAMP_IRON_D, 0, AY, fz + s * (0.03 + (OFF - 0.03) / 2), Z1, 8); // 灯臂
    for (let k = 0; k < 8; k++) {
      const t0 = k / 8 * Math.PI / 2, t1 = (k + 1) / 8 * Math.PI / 2;
      const z0 = fz + s * (0.02 + BR - BR * Math.cos(t0)), y0 = AY - 0.012 - BR + BR * Math.sin(t0), z1 = fz + s * (0.02 + BR - BR * Math.cos(t1)), y1 = AY - 0.012 - BR + BR * Math.sin(t1);
      cyl(0.008, Math.hypot(z1 - z0, y1 - y0) + 0.004, LAMP_IRON_D, 0, (y0 + y1) / 2, (z0 + z1) / 2, [0, y1 - y0, z1 - z0], 6);
    }
    put(G.sph, LAMP_BRASS, 'metal', 0, AY - 0.012 - BR, fz + s * 0.02, X1, Y1, Z1, 0.016, 0.016, 0.016); // 弧形撑下端
    put(G.sph, LAMP_BRASS, 'metal', 0, AY - 0.016, fz + s * (0.02 + BR), X1, Y1, Z1, 0.016, 0.016, 0.016); // 弧形撑上端
    put(G.sph, LAMP_BRASS, 'metal', 0, AY, fz + s * (OFF + 0.012), X1, Y1, Z1, 0.02, 0.02, 0.02); // 臂端铜球
    // 吊环：两个互相套着的铁环
    put(torusGeo(0.02, 0.005, TAU, 16), LAMP_IRON_D, 'metal', 0, AY - 0.03, lz, Z1, Y1, ZY, 1, 1, 1);
    put(torusGeo(0.02, 0.005, TAU, 16), LAMP_IRON_D, 'metal', 0, AY - 0.058, lz, X1, Y1, Z1, 1, 1, 1);
    // 灯笼：顶饰 + 四坡顶 + 檐口 + 上宽下窄的六角灯罩 + 六根跟着锥度外倾的框条 + 腰箍 + 底托 + 底饰
    put(G.sph, LAMP_BRASS, 'metal', 0, AY - 0.092, lz, X1, Y1, Z1, 0.015, 0.018, 0.015); // 顶饰
    put(cylGeo(0.022, 0.105, 6), LAMP_IRON, 'metal', 0, AY - 0.1375, lz, X1, Y1, Z1, 1, 0.075, 1); // 四坡顶
    cyl(0.112, 0.012, LAMP_IRON_D, 0, AY - 0.181, lz, Y1, 6); // 檐口
    put(cylGeo(GT, GB, 6), 0xfff2b8, 'glow', 0, GY, lz, X1, Y1, Z1, 1, GH, 1); // 灯罩
    for (let k = 0; k < 6; k++) { const a = Math.PI / 6 + k * Math.PI / 3, c = Math.cos(a), sn = Math.sin(a); beam([c * (GB + 0.002), GY - GH / 2, lz + sn * (GB + 0.002)], [c * (GT + 0.002), GY + GH / 2, lz + sn * (GT + 0.002)], 0.013, 0.013, LAMP_IRON_D, 'metal'); } // 框条
    put(cylGeo(GB + (GT - GB) * 0.42 + 0.006, GB + (GT - GB) * 0.42 + 0.003, 6), LAMP_IRON_D, 'metal', 0, GY - GH / 2 + GH * 0.42, lz, X1, Y1, Z1, 1, 0.014, 1); // 腰箍
    put(cylGeo(GB + 0.012, 0.034, 6), LAMP_IRON_D, 'metal', 0, GY - GH / 2 - 0.015, lz, X1, Y1, Z1, 1, 0.03, 1); // 底托
    put(G.sph, LAMP_BRASS, 'metal', 0, GY - GH / 2 - 0.042, lz, X1, Y1, Z1, 0.018, 0.018, 0.018); // 底饰
    cyl(0.006, 0.022, LAMP_BRASS, 0, GY - GH / 2 - 0.066, lz, Y1, 6); // 滴水尖
    return [0, GY, lz];
  }

  /** 野餐棚（pavilion）：美式公园里常见的木构野餐棚——混凝土台基、六根方柱、夹柱的檐梁、系梁与三角桁架、柱头斜撑、
   *  椽子与望板天花、铺大瓦的人字顶、白色封檐板与博风板，棚下两张野餐桌。
   *  棚内可进入（台基 0.16 米，可直接走上）；屋顶是实心的人字顶，能挡子弹、能站上去。
   *  光照：所有构件都参与投影；天花越靠屋脊越暗、柱身两头压暗（顶点色），柱墩与桌腿脚下有接触阴影；
   *  GI 的遮挡体只取屋顶那两层体素，棚里的探针才落在空气里，檐下才会真的变暗并带上台基反弹的暖色。 */
  function pavilion(x, z, rot = 0) {
    const HX = 3.3, HZ = 2.5, Y0 = 0.16; // 台基半长、半宽、高
    const PX = [-2.85, 0, 2.85], PZ = 2.05, PW = 0.22; // 立柱的位置与截面
    const YB0 = 2.56, YB1 = 2.86, HB = 0.07, TB = 0.09; // 檐梁下缘、上缘、单板厚；系梁宽
    const TP = 5 / 12, CS = 12 / 13, SN = 5 / 13; // 屋面坡度 5:12
    const EZ = 2.75, EX = 3.65, RD = 0.18, DT = 0.026; // 檐口到屋脊的水平距离、屋脊方向半长、椽子高、望板厚
    const ZB = PZ + PW / 2 + HB; // 椽子搭在檐梁的外缘上
    const YR = YB1 + RD / CS + ZB * TP, YE = YR - EZ * TP, SL = EZ / CS; // 望板底面在屋脊 / 檐口处的高度、坡长
    const WHITE = 0xfbf8f0, DECK = 0x5a2a1e, RIDGE = 0x9a3c28, STEEL = 0x8d9299, BOLT = 0x6f747b;
    const SHINGLE = [0xe07a30, 0xd0542c, 0xc4462c, 0xe88c38, 0xb0402c, 0x963a2c, 0xd9662e]; // 与房子的屋顶同一组颜色
    const PINE = [0xe9b17c, 0xdfa46e, 0xd4975f].map((c) => tintOf(c, 'wood')); // 望板：蜂蜜色松木，三种深浅（天花只在檐下背阴处看得到，草地反弹的绿光会把浅黄松木染成橄榄绿，所以底色往橙里调）
    const TABLE = [0xc99a5e, 0xbf8e52, 0xb68349].map((c) => tintOf(c, 'wood')); // 野餐桌的面板
    const TABLE_DK = tintOf(0xa2733d, 'wood'); // 野餐桌的腿与撑
    const cr = Math.cos(rot), sr = Math.sin(rot);
    let seed = 97 + Math.abs(Math.round(x * 3 + z * 7)); // 两座棚的排布不同；用本地随机数，不动全局的随机序列
    const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
    const _pm = new THREE.Matrix4(), _pa = new THREE.Vector3(), _pb = new THREE.Vector3(), _pc = new THREE.Vector3(), _ps = new THREE.Vector3();

    // ---------- 局部坐标小工具（局部 X 沿屋脊、Z 垂直屋脊；换算到世界坐标与 local() 一致） ----------
    const W = (lx, lz) => [x + cr * lx + sr * lz, z - sr * lx + cr * lz];
    const lbox = (w, h, d, color, lx, y, lz, kind, ry = 0) => { const [wx, wz] = W(lx, lz); box(w, h, d, color, wx, y, wz, rot + ry, kind); };
    /** 把一个几何体摆到局部坐标 (lx, y, lz)：它的三根轴分别指向局部方向 ax / ay / az，再按 (sx, sy, sz) 缩放 */
    const lput = (geo, color, kind, lx, y, lz, ax, ay, az, sx, sy, sz) => {
      const [wx, wz] = W(lx, lz);
      const e = (v, o) => o.set(cr * v[0] + sr * v[2], v[1], -sr * v[0] + cr * v[2]);
      _pm.makeBasis(e(ax, _pa), e(ay, _pb), e(az, _pc)).scale(_ps.set(sx, sy, sz)).setPosition(wx, y, wz);
      if (kind === 'pavwood') B.addUV(geo, color, _pm, kind); else B.add(geo, color, _pm, kind);
    };
    /** 圆柱（螺栓、垫圈、饰件）：轴线指向局部方向 axis */
    const lcyl = (r, h, color, lx, y, lz, axis = [0, 1, 0], seg = 8, kind = 'metal') => {
      const ay = new THREE.Vector3(axis[0], axis[1], axis[2]).normalize();
      const ax = Math.abs(ay.y) < 0.9 ? new THREE.Vector3(0, 1, 0).cross(ay).normalize() : new THREE.Vector3(1, 0, 0);
      const az = new THREE.Vector3().crossVectors(ax, ay);
      lput(cylGeo(r, r, seg), color, kind, lx, y, lz, ax.toArray(), ay.toArray(), az.toArray(), 1, h, 1);
    };
    /** 从局部点 p0 到 p1 的方木：w = 水平方向的宽，h = 竖直面内的截面高（长轴沿 p0→p1） */
    const lbeam = (p0, p1, w, h, color, kind = 'pav') => {
      const d = new THREE.Vector3(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]), L = d.length();
      d.normalize();
      const ey = Math.abs(d.y) < 0.99 ? new THREE.Vector3(0, 1, 0).addScaledVector(d, -d.y).normalize() : new THREE.Vector3(1, 0, 0);
      const ex = new THREE.Vector3().crossVectors(ey, d);
      lput(kind === 'pavwood' ? woodGeo(w, h, L, 2) : G.box, color, kind, (p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2, ex.toArray(), ey.toArray(), d.toArray(), w, h, L);
    };

    // ---------- 木料与棱柱 ----------
    const TILE_W = 1.7; // 木纹贴图一次重复对应的米数（与 'wood' 合批材质一致）
    /** 一块木料（单位盒，尺寸 w × h × d 由矩阵缩放）：取木纹贴图里的一整条木板（贴图是 6 条竖拼的木板，木纹沿 v），木纹顺着 axis 轴（0 = x，1 = y，2 = z）走 */
    const woodGeo = (w, h, d, axis) => {
      const g = new THREE.BoxGeometry(1, 1, 1), p = g.attributes.position, n = g.attributes.normal, uv = g.attributes.uv;
      const dims = [w, h, d], k = Math.floor(rnd() * 6), off = rnd();
      for (let i = 0; i < p.count; i++) {
        const c = [p.getX(i), p.getY(i), p.getZ(i)], face = n.getX(i) !== 0 ? 0 : n.getY(i) !== 0 ? 1 : 2;
        const a = (face + 1) % 3, b = (face + 2) % 3;
        if (face === axis) uv.setXY(i, (k + 0.5 + c[a] / dims[a] * 0.9) / 6, off + c[b] / dims[b] * 0.06); // 端面：一小块
        else { const o = a === axis ? b : a; uv.setXY(i, (k + 0.5 + c[o] / dims[o] * 0.94) / 6, off + c[axis] * dims[axis] / TILE_W); }
      }
      return g;
    };
    /** 竖直面内的凸多边形（[沿水平方向, 高度]）沿水平垂直方向拉出 thick 厚的棱柱，平直着色；wood = true 时带木纹 uv（木纹顺着最长边） */
    const prismGeo = (pts, thick, wood = false) => {
      const pos = [], nor = [], h = thick / 2, n = pts.length;
      let ca = 0, cb = 0;
      for (const [a, b] of pts) { ca += a / n; cb += b / n; }
      const P = (p, s) => [s * h, p[1], p[0]]; // 多边形上的点 → 棱柱里的点（x = 厚度方向，y = 高度，z = 水平方向）
      const tri = (p, q, r) => {
        const ux = q[0] - p[0], uy = q[1] - p[1], uz = q[2] - p[2], vx = r[0] - p[0], vy = r[1] - p[1], vz = r[2] - p[2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const l = Math.hypot(nx, ny, nz) || 1;
        nx /= l; ny /= l; nz /= l;
        // 法线朝外（背离棱柱中心），否则交换两点
        if (nx * (p[0] + q[0] + r[0]) / 3 + ny * ((p[1] + q[1] + r[1]) / 3 - cb) + nz * ((p[2] + q[2] + r[2]) / 3 - ca) < 0) { const t = q; q = r; r = t; nx = -nx; ny = -ny; nz = -nz; }
        for (const v of [p, q, r]) { pos.push(v[0], v[1], v[2]); nor.push(nx, ny, nz); }
      };
      for (let i = 1; i < n - 1; i++) {
        tri(P(pts[0], -1), P(pts[i], -1), P(pts[i + 1], -1));
        tri(P(pts[0], 1), P(pts[i], 1), P(pts[i + 1], 1));
      }
      for (let i = 0; i < n; i++) {
        const a = pts[i], b = pts[(i + 1) % n];
        tri(P(a, 1), P(b, 1), P(b, -1));
        tri(P(a, 1), P(b, -1), P(a, -1));
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      if (wood) {
        let gx = 1, gy = 0, best = 0;
        for (let i = 0; i < n; i++) { const a = pts[i], b = pts[(i + 1) % n], l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l > best) { best = l; gx = (b[0] - a[0]) / l; gy = (b[1] - a[1]) / l; } }
        let u0 = Infinity, u1 = -Infinity;
        for (const [a, b] of pts) { const u = -a * gy + b * gx; if (u < u0) u0 = u; if (u > u1) u1 = u; }
        const k = Math.floor(rnd() * 6), off = rnd(), w = Math.max(u1 - u0, 1e-6), uv = [];
        for (let i = 0; i < pos.length; i += 3) { const a = pos[i + 2], b = pos[i + 1]; uv.push((k + 0.5 + 0.94 * (-a * gy + b * gx - u0) / w) / 6, off + (a * gx + b * gy) / TILE_W); }
        g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
      }
      return g;
    };
    /** 棱柱摆到局部坐标：ry = 0 时多边形的水平方向沿局部 +Z，π/2 沿 +X，-π/2 沿 -X，π 沿 -Z */
    const lprism = (pts, thick, lx, y, lz, ry, color, kind = 'pav') => {
      const g = Array.isArray(pts) ? prismGeo(pts, thick, kind === 'pavwood') : pts;
      lput(g, color, kind, lx, y, lz, [Math.cos(ry), 0, -Math.sin(ry)], [0, 1, 0], [Math.sin(ry), 0, Math.cos(ry)], 1, 1, 1);
    };

    // ---------- 台基：深色底座 + 铺面（四周一圈深色边带，中间六块浅色面板；板缝里露出底座） ----------
    const onAdd = B.onAdd; // GI 的体素化：台基与屋面不参与（原因见下面屋顶那段），这两段先关掉
    B.onAdd = null;
    {
      const EDGE = 0.3, GAP = 0.016, PT = 0.03, IN = 0.02, BAND = tintOf(0xa59f91, 'brick');
      lbox(HX * 2, Y0 - PT, HZ * 2, 0x8f897c, 0, (Y0 - PT) / 2, 0, 'lit');
      for (const s of [-1, 1]) {
        lbox((HX - IN) * 2, PT, EDGE, BAND, 0, Y0 - PT / 2, s * (HZ - IN - EDGE / 2), 'stone');
        lbox(EDGE, PT, (HZ - IN - EDGE) * 2 - GAP, BAND, s * (HX - IN - EDGE / 2), Y0 - PT / 2, 0, 'stone');
      }
      const fx = HX - IN - EDGE, fz = HZ - IN - EDGE, pw = (fx * 2 - GAP * 2) / 3, pd = (fz * 2 - GAP) / 2;
      for (let i = 0; i < 3; i++) for (let j = 0; j < 2; j++) {
        lbox(pw, PT, pd, T.stone.clone().multiplyScalar(0.97 + rnd() * 0.06), -fx + GAP + pw / 2 + i * (pw + GAP), Y0 - PT / 2, -fz + pd / 2 + j * (pd + GAP), 'stone');
      }
    }
    B.onAdd = onAdd;
    cols.box(x, z, HX, HZ, 0, Y0, rot);

    // ---------- 立柱：混凝土柱墩 + 锚栓 + 方柱（柱身两头逐段压暗，代替环境光遮蔽） ----------
    const postSeg = [];
    {
      const ya = Y0 + 0.122, yb = YB0 - 0.1, sm = (v) => { v = Math.min(1, Math.max(0, v)); return v * v * (3 - 2 * v); };
      const tone = (y) => 0.84 + 0.16 * sm((y - ya) / 0.5) * (1 - 0.26 * sm((yb - y) / 0.55));
      const cuts = [];
      for (let y = ya; y < ya + 0.5 - 1e-6; y += 0.05) cuts.push(y);
      cuts.push(ya + 0.5, yb);
      for (let y = yb + 0.05; y < YB1 - 1e-6; y += 0.05) cuts.push(y);
      cuts.push(YB1);
      for (let i = 0; i < cuts.length - 1; i++) { const a = cuts[i], b = cuts[i + 1]; if (b - a > 1e-6) postSeg.push([a, b, new THREE.Color(WHITE).multiplyScalar(tone((a + b) / 2))]); }
    }
    for (const lx of PX) for (const s of [-1, 1]) {
      const lz = s * PZ;
      lbox(PW + 0.16, 0.08, PW + 0.16, 0xb7b2a5, lx, Y0 + 0.04, lz, 'lit'); // 柱墩
      lbox(PW + 0.1, 0.03, PW + 0.1, 0xc4bfb2, lx, Y0 + 0.095, lz, 'lit');
      lbox(PW - 0.016, 0.012, PW - 0.016, 0x3a3d42, lx, Y0 + 0.116, lz, 'metal'); // 柱脚垫片：比柱身略小，露出一圈暗缝
      for (const [bx, bz] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) lcyl(0.014, 0.014, STEEL, lx + bx * (PW / 2 + 0.025), Y0 + 0.117, lz + bz * (PW / 2 + 0.025)); // 锚栓
      for (const [a, b, c] of postSeg) lbox(PW, b - a, PW, c, lx, (a + b) / 2, lz, 'pav');
      const [wx, wz] = W(lx, lz);
      cols.cyl(wx, wz, 0.13, 0, YB1);
    }

    // ---------- 檐梁：两片夹柱的梁板，螺栓穿过；系梁搭在柱间 ----------
    const LH = PX[2] * 2 + PW + 0.64; // 檐梁长：两端各挑出 0.32 米
    for (const s of [-1, 1]) {
      for (const o of [-1, 1]) lbox(LH, YB1 - YB0, HB, WHITE, 0, (YB0 + YB1) / 2, s * (PZ + o * (PW / 2 + HB / 2)), 'pav');
      for (const lx of PX) for (const y of [YB0 + 0.08, YB1 - 0.08]) {
        lcyl(0.034, 0.004, STEEL, lx, y, s * (ZB + 0.002), [0, 0, 1]); // 垫圈
        lcyl(0.018, 0.014, BOLT, lx, y, s * (ZB + 0.008), [0, 0, 1]); // 螺栓头
      }
    }
    for (const lx of PX) lbox(TB, YB1 - YB0 - 0.02, (PZ - PW / 2 - HB) * 2, WHITE, lx, (YB0 + YB1) / 2 + 0.01, 0, 'pav'); // 系梁

    // ---------- 三角桁架：系梁上的中柱顶住屋脊梁，两根斜撑撑到椽子 ----------
    const YK = YR - 0.13; // 屋脊梁底。梁只做 0.13 高：它的竖直侧面会映出环境贴图里的天光，梁太高时侧面露得多，
    lbox(EX * 2 - 0.1, 0.13, 0.14, WHITE, 0, YR - 0.065, 0, 'pav'); // 屋脊梁（在两坡深色的望板之间显成一条发蓝的亮带）；望板底面在梁侧处只比梁底高 4 厘米
    for (const lx of PX) {
      lbox(0.12, YK - YB1, 0.09, WHITE, lx, (YK + YB1) / 2, 0, 'pav'); // 中柱
      for (const s of [-1, 1]) lbeam([lx, YB1 - 0.01, 0], [lx, YR - RD / CS - 1.2 * TP + 0.06, s * 1.2], 0.07, 0.09, WHITE, 'pav'); // 斜撑
    }

    // ---------- 柱头斜撑：两端贴着柱面与梁底切齐的 45° 斜撑（沿檐梁、沿系梁各一道） ----------
    {
      const BR = 0.6, BD = 0.09, brace = [[0, -BR], [BR, 0], [BR + BD * Math.SQRT2, 0], [0, -BR - BD * Math.SQRT2]]; // [沿水平方向, 高度]
      for (const lx of PX) for (const s of [-1, 1]) {
        for (const d of lx === 0 ? [-1, 1] : [-Math.sign(lx)]) lprism(brace, 0.075, lx + d * PW / 2, YB0, s * PZ, d * Math.PI / 2, WHITE, 'pav');
        lprism(brace, 0.07, lx, YB0 + 0.02, s * (PZ - PW / 2), s > 0 ? Math.PI : 0, WHITE, 'pav');
      }
    }

    // ---------- 屋顶 ----------
    // GI 的遮挡体单独喂（屋面本身不体素化）：棚内 0.6 米与 2.8 米两层的探针要落在空气里，檐下才会真的变暗；
    // 遮挡体占 3.0~4.5 米那两层体素，颜色取望板的浅松木色——阳光打到棚顶再反弹下来是暖的
    B.onAdd = null;
    if (gi) {
      gi.add(G.box, 0xd9b98a, compose(x, 3.375, z, 0, rot, 0, EX * 2, 0.75, EZ * 2), 'lit');
      gi.add(G.box, 0xd9b98a, compose(x, 4.125, z, 0, rot, 0, EX * 2, 0.75, 3.0), 'lit');
    }
    /** 坡面上的构件：s = 哪一坡，t = 沿坡面离屋脊的距离，lift = 沿坡面法线抬起的高度（到构件中心）；盒子的三根轴 = 沿屋脊 / 坡面法线 / 顺坡向下 */
    const slopeBox = (geo, color, kind, s, t, lift, lx, w, h, d) => lput(geo, color, kind, lx, YR - t * SN + lift * CS, s * (t * CS + lift * SN), [s, 0, 0], [0, CS, s * SN], [0, -SN, s * CS], w, h, d);
    // 椽子：上下端都是竖直切面——屋脊处对拼在屋脊梁两侧，檐口处顶住封檐板，底边正好搭在檐梁外缘上
    const rafter = prismGeo([[0, YR - RD / CS], [EZ, YE - RD / CS], [EZ, YE], [0, YR]], 0.09);
    const NB = 15, bw = SL / NB, DROP = 0.055; // 望板：每坡 15 条长木板；底面比椽子顶边低 DROP（见下）
    for (const s of [-1, 1]) {
      const ry = s > 0 ? 0 : Math.PI;
      for (let k = -5; k <= 5; k++) lprism(rafter, 0.09, k * 0.57, 0, 0, ry, WHITE, 'pav');
      for (const e of [-1, 1]) {
        lprism(rafter, 0.09, e * (EX - 0.045), 0, 0, ry, WHITE, 'pav'); // 山墙端的边椽
        for (const t of [0.5, 1.5, 2.5]) slopeBox(G.box, WHITE, 'pav', s, t, -RD / 2, e * (PX[2] + EX - 0.045) / 2, EX - 0.045 - PX[2] - 0.09, 0.09, 0.04); // 边椽与端桁架之间的横撑
      }
      for (let i = 0; i < NB; i++) { // 望板（底面就是天花）：越靠屋脊越暗
        const ao = 0.8 + 0.2 * Math.pow((i + 0.5) / NB, 0.8), col = pick(PINE).clone().multiplyScalar(ao * (0.97 + rnd() * 0.06));
        // 望板做厚、底面压到椽子顶边以下：天花离瓦的背面只有 3 厘米时会落在阴影贴图的深度偏移里，阳光会一片片漏到天花上
        slopeBox(woodGeo(EX * 2, DT + DROP, bw - 0.004, 0), col, 'pavwood', s, (i + 0.5) * bw, (DT - DROP) / 2, 0, EX * 2, DT + DROP, bw - 0.004);
      }
      slopeBox(G.box, DECK, 'lit', s, SL / 2, DT + 0.02, 0, EX * 2, 0.04, SL); // 垫层：只在瓦缝里露出
      // 瓦：3 行、每行 5 块，错缝叠压，下缘翘起（做法与配色都和房子的屋顶一致）
      const n = [0, CS, s * SN], dn = [0, -SN, s * CS], ca = Math.cos(0.12), sa = Math.sin(0.12);
      const rows = 3, rh = SL / rows, cols = 5, tw = EX * 2 / cols;
      for (let r = 0; r < rows; r++) for (let c = -1; c <= cols; c++) {
        const v0 = Math.max(-EX, (c + (r % 2) * 0.5) * tw - EX), v1 = Math.min(EX, (c + (r % 2) * 0.5 + 1) * tw - EX);
        if (v1 - v0 < 0.2) continue;
        const t = (r + 0.42) * rh, lift = 0.126; // t 从屋脊量起；瓦心比垫层顶面高 0.06
        lput(G.box, pick(SHINGLE), 'tile', (v0 + v1) / 2, YR - t * SN + lift * CS, s * (t * CS + lift * SN),
          [0, dn[1] * ca + n[1] * sa, dn[2] * ca + n[2] * sa], [0, n[1] * ca - dn[1] * sa, n[2] * ca - dn[2] * sa], [-s, 0, 0], rh * 1.32, 0.09, v1 - v0 - 0.04);
      }
      // 封檐板（檐口）与博风板（山墙边）
      lbox(EX * 2 + 0.06, 0.275, 0.03, WHITE, 0, YE - 0.0625, s * (EZ + 0.015), 'pav');
      for (const e of [-1, 1]) {
        const top = 0.105; // 博风板上缘比望板底面高出的竖直距离：刚好盖住垫层与瓦的上缘
        lprism([[0, YR + top - 0.21], [EZ, YE + top - 0.21], [EZ, YE + top], [0, YR + top]], 0.03, e * (EX + 0.015), 0, 0, ry, WHITE, 'pav');
      }
    }
    // 屋脊与山墙尖的饰件
    // 屋脊盖：带尖的盖板（两坡各一条斜面，俯视时看得出屋脊线）。它要盖住两坡最上面一排瓦在屋脊处互相交叠的边缘
    // （瓦的上缘翘到屋脊另一侧 0.19 米、高出望板底面约 0.18 米），所以两侧先竖起 0.16 再收尖
    lprism([[-0.25, YR - 0.02], [0.25, YR - 0.02], [0.25, YR + 0.16], [0, YR + 0.27], [-0.25, YR + 0.16]], EX * 2, 0, 0, 0, 0, RIDGE, 'lit');
    for (const e of [-1, 1]) {
      lprism([[-0.34, YR - 0.2], [0.34, YR - 0.2], [0, YR + 0.17]], 0.024, e * (EX + 0.042), 0, 0, 0, WHITE, 'pav'); // 三角山花：贴在博风板外面
      lcyl(0.07, 0.03, 0xc4462c, e * (EX + 0.045), YR - 0.06, 0, [1, 0, 0], 16, 'pav');
    }
    B.onAdd = onAdd;
    cols.gable(x, z, EX, EZ, YE + 0.14, YR + 0.25, rot);

    // ---------- 野餐桌（长 1.9 米）：五拼桌面、两侧各两拼的长凳、A 字腿、凳托与斜撑 ----------
    const table = (tx) => {
      const L = 1.9, TOP = 0.74, SEAT = 0.44, TH = 0.038, BW = 0.14, GAP = 0.012, LX = 0.68;
      const wood = (w, h, d, color, lx, y, lz, axis) => { const [wx, wz] = W(tx + lx, lz); B.addUV(woodGeo(w, h, d, axis), color, compose(wx, Y0 + y, wz, 0, rot, 0, w, h, d), 'pavwood'); };
      for (let i = 0; i < 5; i++) wood(L, TH, BW, pick(TABLE), 0, TOP - TH / 2, (i - 2) * (BW + GAP), 0); // 桌面
      for (const s of [-1, 1]) for (let i = 0; i < 2; i++) wood(L, TH, BW, pick(TABLE), 0, SEAT - TH / 2, s * (0.57 + BW / 2 + i * (BW + GAP)), 0); // 长凳
      for (const e of [-1, 1]) {
        const lx = e * LX;
        wood(TH, 0.09, 0.72, TABLE_DK, lx, TOP - TH - 0.045, 0, 2); // 桌面下的横撑
        wood(TH, 0.09, 1.74, TABLE_DK, lx + e * TH * 2, SEAT - TH - 0.045, 0, 2); // 凳托：贴在腿的外侧
        for (const s of [-1, 1]) {
          lbeam([lx + e * TH, TOP - TH - 0.01, s * 0.13], [lx + e * TH, -0.03, s * 0.5], TH, 0.09, TABLE_DK, 'pavwood'); // A 字腿
          lcyl(0.016, 0.012, BOLT, lx + e * (TH * 2.5 + 0.004), SEAT - TH - 0.045, s * 0.3, [1, 0, 0]); // 凳托上的螺栓
          lcyl(0.016, 0.012, BOLT, lx + e * (TH * 1.5 + 0.004), TOP - TH - 0.05, s * 0.15, [1, 0, 0]); // 腿与横撑的螺栓
        }
        // 斜撑：下端贴着凳托内侧、上端贴着桌面底，两头切齐
        lprism([[0, SEAT - TH - 0.09], [0, SEAT - TH], [0.42, TOP - TH], [0.546, TOP - TH]], TH, lx + e * TH * 1.5, Y0, 0, e > 0 ? -Math.PI / 2 : Math.PI / 2, TABLE_DK, 'pavwood');
      }
      const [wx, wz] = W(tx, 0);
      cols.box(wx, wz, 0.95, 0.86, 0, Y0 + 0.76, rot);
    };
    table(-1.55);
    table(1.55);

    // ---------- 壁灯：中间两根立柱朝棚外的一面各挂一盏铸铁小灯（夜里点亮，见 setNight） ----------
    {
      const pi = PAVILIONS.findIndex(([gx, gz]) => gx === x && gz === z); // 第几座棚（壁灯按棚分槽位）
      const PLATE = [[-0.045, -0.12], [0.045, -0.12], [0.065, -0.095], [0.065, 0.095], [0.045, 0.12], [-0.045, 0.12], [-0.065, 0.095], [-0.065, -0.095]]; // 背板：切角的长八边形
      for (const s of [-1, 1]) {
        const [, GY, lz] = castWallLamp({ plate: (px, py, pz) => lprism(PLATE, 0.012, px, py, pz, Math.PI / 2, LAMP_IRON_D, 'metal'), cyl: lcyl, put: lput, beam: lbeam }, s, s * (PZ + PW / 2)); // 柱子的外表面、灯罩所在的局部 z
        const [wx, wz] = W(0, lz);
        PAV_LAMPS.push([wx, GY, wz]);
        if (pi >= 0) PV_U.uPvPos.value[pi * (PV_N / PV_B) + (s > 0 ? 1 : 0)].set(wx, GY, wz, 1 / (PV_R * PV_R));
      }
      if (pi >= 0 && pi < PV_U.uPvBox.value.length) PV_U.uPvBox.value[pi].set(x, z, HX, HZ);
    }

    // ---------- 接触阴影：柱墩四周、桌腿脚下与桌子底下向外渐隐的黑片（不写深度） ----------
    {
      const dp = [], dc = [], y = Y0 + 0.006;
      const tri = (p, q, r, kp, kq, kr) => { // p / q / r: [x, z]；k: 该顶点的黑度；三角形朝上
        if ((q[1] - p[1]) * (r[0] - p[0]) - (q[0] - p[0]) * (r[1] - p[1]) < 0) { const t = q; q = r; r = t; const kt = kq; kq = kr; kr = kt; }
        for (const [v, k] of [[p, kp], [q, kq], [r, kr]]) { dp.push(v[0], y, v[1]); dc.push(0, 0, 0, k); }
      };
      const quad = (a, b, c, d, ka, kb, kc, kd) => { tri(a, b, c, ka, kb, kc); tri(a, c, d, ka, kc, kd); };
      const ring = (cx, cz, ax, az, bx, bz, k, n = 16) => { // 椭圆环：内圈半轴 (ax, az) 黑度 k，外圈半轴 (bx, bz) 黑度 0
        for (let i = 0; i < n; i++) {
          const a0 = i / n * TAU, a1 = (i + 1) / n * TAU, c0 = Math.cos(a0), s0 = Math.sin(a0), c1 = Math.cos(a1), s1 = Math.sin(a1);
          quad([cx + c0 * ax, cz + s0 * az], [cx + c1 * ax, cz + s1 * az], [cx + c1 * bx, cz + s1 * bz], [cx + c0 * bx, cz + s0 * bz], k, k, 0, 0);
        }
      };
      for (const lx of PX) for (const s of [-1, 1]) { const [wx, wz] = W(lx, s * PZ); ring(wx, wz, 0.2, 0.2, 0.52, 0.52, 0.5, 4); }
      for (const tx of [-1.55, 1.55]) {
        const [wx, wz] = W(tx, 0);
        ring(wx, wz, 0.01, 0.01, 1.3, 1.05, 0.3, 20); // 桌子底下的柔影
        for (const e of [-1, 1]) for (const s of [-1, 1]) { const [fx, fz] = W(tx + e * 0.718, s * 0.5); ring(fx, fz, 0.01, 0.01, 0.14, 0.14, 0.4, 10); }
      }
      const dg = new THREE.BufferGeometry();
      dg.setAttribute('position', new THREE.Float32BufferAttribute(dp, 3));
      dg.setAttribute('color', new THREE.Float32BufferAttribute(dc, 4));
      const dm = new THREE.Mesh(dg, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
      dm.matrixAutoUpdate = false;
      root.add(dm);
    }
  }

  // ---------- 泳池玩具：游泳圈与小黄鸭 ----------
  // 用 three 自带的几何体现拼（球压成椭球、圆环切成 8 段换色），和池里的球一样进主合批：受光、投影、出现在泳池倒影里
  const poolSph = (rx, ry, rz, x, y, z, seg = 14) => new THREE.SphereGeometry(1, seg, Math.max(6, Math.round(seg * 0.7))).scale(rx, ry, rz).translate(x, y, z);
  const POOL_RING = {
    arc: new THREE.TorusGeometry(0.42, 0.13, 12, 6, Math.PI / 4).rotateX(-Math.PI / 2),
    valve: new THREE.CylinderGeometry(0.02, 0.02, 0.04, 8).rotateZ(Math.PI / 2).translate(0.42 + 0.13 + 0.012, 0, 0),
  };
  // 小黄鸭（头朝 +Z）：扁圆的身体、翘起的尾巴、圆脑袋、两片喙、两侧的翅膀和一对眼珠
  const POOL_DUCK = {
    body: poolSph(0.33, 0.26, 0.43, 0, 0.29, -0.04, 18),
    head: poolSph(0.235, 0.235, 0.235, 0, 0.67, 0.25, 16),
    tail: new THREE.SphereGeometry(1, 12, 8).scale(0.12, 0.095, 0.17).rotateX(0.75).translate(0, 0.47, -0.42),
    beakU: poolSph(0.105, 0.045, 0.115, 0, 0.63, 0.49, 12),
    beakL: poolSph(0.085, 0.028, 0.09, 0, 0.588, 0.47, 12),
    wingL: new THREE.SphereGeometry(1, 12, 8).scale(0.06, 0.125, 0.23).rotateX(0.3).rotateZ(0.22).translate(-0.305, 0.34, -0.1),
    wingR: new THREE.SphereGeometry(1, 12, 8).scale(0.06, 0.125, 0.23).rotateX(0.3).rotateZ(-0.22).translate(0.305, 0.34, -0.1),
    eyeL: poolSph(0.034, 0.034, 0.034, -0.108, 0.725, 0.432, 10),
    eyeR: poolSph(0.034, 0.034, 0.034, 0.108, 0.725, 0.432, 10),
  };
  /** 游泳圈：外径约 1.1 米，8 段两种颜色相间，外侧带一个小气门嘴；圈心略高于水面，半浸在水里 */
  const poolRing = (px, pz, yaw, c1, c2) => {
    for (let k = 0; k < 8; k++) B.add(POOL_RING.arc, k % 2 ? c2 : c1, compose(px, POOL_Y + 0.02, pz, 0, yaw + k * Math.PI / 4, 0));
    B.add(POOL_RING.valve, 0xf2f2f2, compose(px, POOL_Y + 0.02, pz, 0, yaw, 0));
  };
  /** 小黄鸭：身长约 1.15·s；水线在身体下部约三分之一处，roll 是轻微的侧倾 */
  const poolDuck = (px, pz, yaw, s, roll = 0) => {
    const m = compose(px, POOL_Y - 0.19 * s, pz, 0, yaw, roll, s, s, s);
    for (const k of ['body', 'head', 'tail', 'wingL', 'wingR']) B.add(POOL_DUCK[k], 0xffd21a, m);
    for (const k of ['beakU', 'beakL']) B.add(POOL_DUCK[k], 0xff8a1e, m);
    for (const k of ['eyeL', 'eyeR']) B.add(POOL_DUCK[k], 0x1c1c1c, m);
  };
  /** 游泳池：白色釉面瓷砖池沿 + 淡蓝瓷砖池壁/池底 + 水面（与喷泉共用水面材质，涟漪以池心为圆心），池里漂着两只球、两只游泳圈和一大一小两只小黄鸭。
   *  池沿高 0.375 米，不高于台阶高度，角色可以直接跨上池沿、踩进池里涉水（水深约 0.22 米），AI 寻路也不再把泳池当障碍。
   *  池沿砖 0.375 米见方：池沿的高和宽各是一整块砖，池内长宽也都是砖宽的整数倍，所以砖缝在四角对得上 */
  // 壁灯的灯罩：白天是磨砂玻璃（受光），夜里自发光（setNight 里切换）
  const poolLensMat = wrapMaterial(new THREE.MeshStandardMaterial({ color: 0xf2ead9, roughness: 0.3, metalness: 0, emissive: 0xffb866, emissiveIntensity: 0 }));
  function pool(x, z, w, d) {
    const H = 0.375, K = 0.375, F = 0.06, WY = POOL_Y; // 池沿高、池沿宽、池底厚、水面高
    const floor = new THREE.Mesh(new THREE.BoxGeometry(w, F, d), causticMat(0x4f9fd8, 0.25, null, { rough: 0.45, gw: 0.07, grout: 0xe8f6fc, ft: true, pl: true, hw: w / 2, hd: d / 2 }));
    floor.position.set(x, F / 2, z); floor.receiveShadow = true;
    root.add(floor);
    // 池沿：四段釉面砖，围成一圈
    // 砖网从每段池沿的角上起算（ox / oz 是半长、半宽），这样每段的两头和内外两侧都正好落在砖缝上
    const rimO = { top: H / 2, gw: 0.045, vary: 0.05, bevel: 0.35, grout: 0xb9b5ab };
    const rimL = tileMat(0xf4f1ea, K, { ...rimO, ox: w / 2 + K, oz: K / 2 }), rimS = tileMat(0xf4f1ea, K, { ...rimO, ox: K / 2, oz: d / 2 });
    for (const [bw, bd, bx, bz, mat] of [[w + K * 2, K, x, z - d / 2 - K / 2, rimL], [w + K * 2, K, x, z + d / 2 + K / 2, rimL], [K, d, x - w / 2 - K / 2, z, rimS], [K, d, x + w / 2 + K / 2, z, rimS]]) {
      const m = new THREE.Mesh(new THREE.BoxGeometry(bw, H, bd), mat);
      m.position.set(bx, H / 2, bz); m.castShadow = true; m.receiveShadow = true;
      root.add(m);
    }
    // 池壁：贴着池沿内壁的四面瓷砖墙（离池沿内侧面 4 毫米，免得两个面重叠闪烁），最上面一行是深一档的水线砖
    const wh = H - F, E = 0.004;
    const wallM = causticMat(0x4f9fd8, 0.25, null, { top: wh / 2, gw: 0.07, grout: 0xe8f6fc, accent: 0x1c5fb8, accentMix: 0.6 });
    for (const [len, px, pz, ry] of [[w, x, z - d / 2 + E, 0], [w, x, z + d / 2 - E, Math.PI], [d, x - w / 2 + E, z, Math.PI / 2], [d, x + w / 2 - E, z, -Math.PI / 2]]) {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(len, wh), wallM);
      m.position.set(px, F + wh / 2, pz); m.rotation.y = ry; m.receiveShadow = true;
      root.add(m);
    }
    for (const [bx, bz, c] of [[w * 0.24, d * 0.12, 0xff5a5a], [-w * 0.3, -d * 0.2, 0xffd84a]]) sph(0.3, c, x + bx, WY + 0.16, z + bz, 1, 1, 1, undefined, true);
    // 游泳圈和小黄鸭：和球一样漂在水面上（纯摆设，没有碰撞体）。两个泳池中心对称：位置跟着对称，颜色换一套
    const flip = x < 0 ? -1 : 1, face = (a) => (flip > 0 ? a : Math.PI - a);
    poolRing(x + flip * 0.5, z - flip * 1.5, 0.4, flip > 0 ? 0xe8402c : 0xff8a1e, 0xfff6ee);
    poolRing(x + flip * 4.2, z - flip * 1.9, 2.1, flip > 0 ? 0xff6fa8 : 0x9b6bff, 0xfff6ee);
    poolDuck(x - flip * 2.9, z + flip * 1.6, face(1.35), 0.504, 0.05);
    poolDuck(x - flip * 1.75, z + flip * 2.25, face(2.3), 0.324, -0.07);
    const water = new THREE.Mesh(new THREE.PlaneGeometry(w, d).rotateX(-Math.PI / 2), waterMatFor(w / 2, d / 2, 0, 0x1f86d8, 0.86, true, 'pool')); // 泳池的水比喷泉深一些，水面采样平面反射；夜里被池壁上的灯照亮（见 setNight）
    water.position.set(x, WY, z);
    root.add(water);
    W.water.push(water);
    W.pools.push({ x, z, hw: w / 2, hd: d / 2, y: WY });
    // 池沿外沿的矩形（两个泳池各占一个槽位）：着色器按它给池沿外侧一圈压上接地阴影
    const pi = W.pools.length - 1;
    // 壁灯：池壁内侧一圈（长边各 4 盏、短边各 2 盏），装在水线砖那一行、池沿顶的下面；夜里点亮（见 setNight）
    const lampY = 0.327;
    let li = pi * (PL_N / 2);
    const wallLamp = (px, pz, nx, nz) => {
      const ry = Math.atan2(nx, nz); // 灯的正面（局部 +z）朝向池心
      B.add(torusGeo(0.034, 0.009, TAU, 20), 0xc99b3f, compose(px + nx * 0.01, lampY, pz + nz * 0.01, 0, ry, 0, 2.2, 1, 1), 'metal'); // 黄铜灯圈
      B.add(G.sph, 0xffffff, compose(px + nx * 0.006, lampY, pz + nz * 0.006, 0, ry, 0, 0.116, 0.054, 0.05), 'plens'); // 灯罩
      // 光源不放在灯罩里：贴着壁面的光只能照亮壁面本身。往池心挪 0.22 米、抬到池沿上方，池壁上才有一片片扇形的光，池沿也被照亮
      if (li < PL_N) PL_U.uPlPos.value[li++].set(px + nx * 0.22, 0.78, pz + nz * 0.22, 1 / (PL_R * PL_R));
      POOL_LAMPS.push([px + nx * 0.03, lampY, pz + nz * 0.03, nx, nz]);
    };
    const longO = [-0.375, -0.125, 0.125, 0.375].map((k) => k * w), shortO = [-0.25, 0.25].map((k) => k * d);
    for (const o of longO) { wallLamp(x + o, z - d / 2 + E, 0, 1); wallLamp(x + o, z + d / 2 - E, 0, -1); }
    for (const o of shortO) { wallLamp(x - w / 2 + E, z + o, 1, 0); wallLamp(x + w / 2 - E, z + o, -1, 0); }
    if (pi < PL_U.uPlBox.value.length) PL_U.uPlBox.value[pi].set(x, z, w / 2, d / 2);
    W.pl = { lights: PL_U }; // 调试用：可在控制台里改 uPlCol 现场调壁灯的亮度与颜色
    if (pi < POOL_SHADOW_U.uPoolRect.value.length) POOL_SHADOW_U.uPoolRect.value[pi].set(x, z, w / 2 + K, d / 2 + K);
    // 碰撞体拆成池底 + 四段池沿：顶面都不高于台阶高度，所以既挡不住人、也不算寻路障碍
    cols.box(x, z, w / 2, d / 2, 0, F);
    cols.box(x, z - d / 2 - K / 2, w / 2 + K, K / 2, 0, H);
    cols.box(x, z + d / 2 + K / 2, w / 2 + K, K / 2, 0, H);
    cols.box(x - w / 2 - K / 2, z, K / 2, d / 2, 0, H);
    cols.box(x + w / 2 + K / 2, z, K / 2, d / 2, 0, H);
  }

  /** 躺椅（高 0.5 米）：白色床架（纵梁、横梁、托板）+ 蓝色软垫（深色滚边、三道压线）+ 靠背（背板、软垫、枕头、撑杆）+ 床尾毛巾 */
  function lounger(x, z, yaw, color = 0xffffff) {
    const FR = color, PAD = 0x3fa9e8, PAD_D = 0x2a8ccc, LEG = 0xdde3ea;
    const at = (lx, lz) => local(x, z, yaw, lx, lz);
    const put = (w, h, d, c, lx, y, lz) => { const [px, pz] = at(lx, lz); box(w, h, d, c, px, y, pz, yaw); };
    for (const s of [-1, 1]) { put(0.06, 0.09, 1.56, FR, s * 0.35, 0.355, 0); put(0.76, 0.09, 0.06, FR, 0, 0.355, s * 0.75); }
    put(0.66, 0.04, 1.46, 0xe9edf2, 0, 0.36, 0);
    put(0.66, 0.03, 1.4, PAD_D, 0, 0.395, 0.03);
    put(0.62, 0.06, 1.36, PAD, 0, 0.435, 0.03);
    for (const lz of [-0.28, 0.12, 0.52]) put(0.62, 0.008, 0.014, PAD_D, 0, 0.466, lz);
    // 靠背绕局部 X 轴抬起 0.6 弧度：s = 沿靠背方向（负 = 顶端），n = 离背板表面的距离
    const TL = 0.6, cT = Math.cos(TL), sT = Math.sin(TL), HY = 0.58, HZ = -0.95;
    const back = (lx, s, n) => { const [px, pz] = at(lx, HZ + s * cT + n * sT); return [px, HY - s * sT + n * cT, pz]; };
    for (const [w, h, d, c, s, n] of [[0.72, 0.05, 0.72, FR, 0, 0], [0.62, 0.05, 0.64, PAD, 0, 0.05], [0.42, 0.07, 0.24, 0xfff4dc, -0.2, 0.1]]) {
      const [px, py, pz] = back(0, s, n); tiltBox(w, h, d, c, px, py, pz, yaw, TL);
    }
    for (const s of [-1, 1]) { // 靠背撑杆：从靠背背面斜撑到床架尾端
      const [ax, ay, az] = back(s * 0.26, -0.1, -0.03), [bx, bz] = at(s * 0.26, -0.76);
      limb(ax, ay, az, bx, 0.38, bz, 0.016, 0.016, LEG, 6);
    }
    for (const [lx, lz] of [[-0.31, -0.62], [0.31, -0.62], [-0.31, 0.62], [0.31, 0.62]]) { put(0.06, 0.29, 0.06, LEG, lx, 0.165, lz); put(0.075, 0.03, 0.075, 0x3b3f46, lx, 0.015, lz); }
    for (const s of [-1, 1]) put(0.62, 0.035, 0.035, LEG, 0, 0.13, s * 0.62);
    put(0.5, 0.03, 0.3, 0xffd24a, 0, 0.48, 0.5); // 床尾搭一条毛巾
    for (const lz of [0.42, 0.58]) put(0.5, 0.032, 0.035, 0xffffff, 0, 0.481, lz);
    cols.box(x, z, 0.4, 0.95, 0, 0.5, yaw);
    { const [px, pz] = at(0, -0.1); aoBlob(px, pz, 0.36, 0.86, yaw, 0.5, 0.38); }
  }

  /** 遮阳伞：伞面是实心的十边形锥面（檐口 2.05 米、尖顶 2.55 米）——能挡子弹、能站上去；伞下可以走人，但起跳会被伞面顶回来。
   *  模型：十片深浅交替的伞片（中间略微下垂、檐口上拱）+ 白色伞骨与檐口包边 + 垂边 + 顶棚与顶饰 + 伞下撑骨 + 配重底座 */
  function parasol(x, z, color = 0xff5a5a) {
    const N = 10, R = 1.5, Y0 = 2.05, Y1 = 2.55, DA = TAU / N, HA = Math.PI / N, SL = (Y1 - Y0) / R;
    const dark = new THREE.Color(color).multiplyScalar(0.8), under = new THREE.Color(color).multiplyScalar(0.55), WHITE = 0xffffff, STEEL = 0x9aa3ad;
    // 伞面（flip = 底面）：每片伞片沿径向分两段——伞片中间比伞骨低 3 厘米、檐口中间上拱 1 厘米
    const canopy = (flip, parity) => {
      const P = [];
      const tri = (a, b, c) => { // 绕序：顶面法线朝上，底面朝下
        const ux = b[0] - a[0], uz = b[2] - a[2], vx = c[0] - a[0], vz = c[2] - a[2];
        if ((uz * vx - ux * vz < 0) !== flip) P.push(...a, ...c, ...b); else P.push(...a, ...b, ...c);
      };
      const A = [0, Y1, 0];
      const at = (r, a, dy = 0) => [r * Math.sin(a), Y1 - r * SL + dy, r * Math.cos(a)];
      for (let k = parity; k < N; k += parity === 2 ? 1 : 2) {
        const a0 = k * DA, a1 = a0 + DA, am = a0 + HA;
        const m0 = at(0.8, a0), m1 = at(0.8, a1), p0 = at(R, a0), p1 = at(R, a1);
        const C = at(0.76, am, -0.03), E = at(R * Math.cos(HA), am, 0.012);
        tri(A, m0, C); tri(A, C, m1); tri(m0, p0, E); tri(m0, E, C); tri(C, E, m1); tri(m1, E, p1);
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(P, 3));
      g.computeVertexNormals();
      return g;
    };
    B.add(canopy(false, 0), color, compose(x, 0, z));
    B.add(canopy(false, 1), dark, compose(x, 0, z));
    B.add(canopy(true, 2), under, compose(x, -0.015, z)); // 底面：内衬，比顶面低 1.5 厘米，从伞下往上看不会穿帮
    for (let k = 0; k < N; k++) {
      const a0 = k * DA, am = a0 + HA, sx = Math.sin(a0), cz = Math.cos(a0);
      const ex = x + Math.sin(am) * R * Math.cos(HA), ez = z + Math.cos(am) * R * Math.cos(HA);
      box(2 * R * Math.sin(HA), 0.03, 0.03, WHITE, ex, Y0, ez, am); // 檐口包边
      box(2 * R * Math.sin(HA), 0.13, 0.014, k % 2 ? dark : color, ex, Y0 - 0.075, ez, am); // 垂边
      limb(x, Y1 + 0.012, z, x + sx * R, Y0 + 0.012, z + cz * R, 0.014, 0.011, WHITE, 5); // 伞骨
      limb(x, 1.72, z, x + sx * 0.8, Y1 - 0.8 * SL - 0.02, z + cz * 0.8, 0.011, 0.011, 0xe8ecf0, 5); // 伞下撑骨
    }
    cyl(0.03, 0.44, 0.15, 0xfff3e0, x, Y1 - 0.035, z, 0, 0, 0, N); // 顶棚
    sph(0.055, WHITE, x, Y1 + 0.07, z, 1, 1, 1, undefined, true); // 顶饰
    cyl(0.04, 0.04, 2.44, WHITE, x, 1.22, z, 0, 0, 0, 10); // 伞杆
    cyl(0.075, 0.075, 0.09, STEEL, x, 1.72, z, 0, 0, 0, 10, 'metal'); // 撑骨滑套
    cyl(0.07, 0.085, 0.3, STEEL, x, 0.2, z, 0, 0, 0, 10, 'metal'); // 底座套筒
    cyl(0.2, 0.33, 0.05, 0x6b727d, x, 0.095, z, 0, 0, 0, 16, 'metal'); // 底座斜面
    cyl(0.34, 0.38, 0.07, 0x565c66, x, 0.035, z, 0, 0, 0, 16, 'metal'); // 配重底座
    box(0.08, 0.1, 0.08, STEEL, x + 0.05, 1.05, z, 0, 'metal'); // 摇把
    box(0.12, 0.03, 0.03, 0x2b2b30, x + 0.13, 1.05, z);
    cols.cyl(x, z, 0.2, 0, 2.4);
    cols.pyramid(x, z, 1.5, 2.05, 2.55, 10, Math.PI / 2); // 伞面：与模型同为十边形（一个顶点在 +z 方向）
    aoBlob(x, z, 0.4, 0.4, 0, 0.42, 0.36);
    aoBlob(x, z, 1.0, 1.0, 0, 0.14, 0.9); // 伞下整片略暗：头顶的伞面挡掉了一部分天空光
  }

  /** 花架：两柱一梁，缠着藤蔓与花（只有两根立柱有碰撞） */
  function trellis(x, z, span = 4.6, yaw = 0) {
    const H = 2.9;
    for (const s of [-1, 1]) {
      const [px, pz] = local(x, z, yaw, s * span / 2, 0);
      box(0.16, H, 0.16, 0xffffff, px, H / 2, pz, yaw);
      box(0.5, 0.12, 0.5, 0xffffff, px, 0.06, pz, yaw);
      cols.box(px, pz, 0.13, 0.13, 0, H, yaw);
      for (let i = 0; i < 4; i++) leafy(px + rand(-0.1, 0.1), 0.5 + i * 0.6, pz + rand(-0.1, 0.1), rand(0.2, 0.3));
    }
    box(span + 0.6, 0.12, 0.14, 0xffffff, x, H, z, yaw);
    box(span + 0.6, 0.12, 0.14, 0xffffff, x, H + 0.42, z, yaw);
    for (let i = -4; i <= 4; i++) { const [px, pz] = local(x, z, yaw, i * (span + 0.4) / 8, 0); box(0.07, 0.46, 0.07, 0xffffff, px, H + 0.21, pz, yaw); }
    for (let i = 0; i < 14; i++) {
      const [px, pz] = local(x, z, yaw, rand(-span / 2 - 0.2, span / 2 + 0.2), rand(-0.12, 0.12));
      leafy(px, H + rand(0, 0.4), pz, rand(0.24, 0.4));
      if (rand() < 0.6) flower(px, H + rand(0.3, 0.5), pz, 0.2);
    }
  }

  /**
   * 手推车的铝斗：上宽下窄的敞口斗（外壁 + 内壁 + 口沿），每面一个法线（硬边）。
   * 斗口 y = 0.62：x 从 -0.46 到 0.60、半宽 0.34；斗底 y = 0.30：x 从 -0.32 到 0.26、半宽 0.22。
   * fillY 有值时不画斗本身，只画斗里泥土的侧壁和底（贴着内壁、往里再让开 6 毫米），顶面在 fillY 处与 tubLoadGeo 相接
   */
  function tubGeo(wall, fillY) {
    const pos = [], nor = [];
    const quad = (a, b, c, d, want) => {
      const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = d[0] - a[0], vy = d[1] - a[1], vz = d[2] - a[2];
      let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      const l = Math.hypot(nx, ny, nz);
      nx /= l; ny /= l; nz /= l;
      if (nx * want[0] + ny * want[1] + nz * want[2] < 0) { const t = b; b = d; d = t; nx = -nx; ny = -ny; nz = -nz; } // 朝向反了就掉个头
      for (const q of [a, b, c, a, c, d]) { pos.push(q[0], q[1], q[2]); nor.push(nx, ny, nz); }
    };
    // 斗壁在高度 y 处的四个角：后左、后右、前右、前左；inset 是往里收的量
    const ring = (y, inset) => {
      const k = (y - 0.30) / 0.32, xr = -0.32 - 0.14 * k + inset, xf = 0.26 + 0.34 * k - inset, hz = 0.22 + 0.12 * k - inset;
      return [[xr, y, -hz], [xr, y, hz], [xf, y, hz], [xf, y, -hz]];
    };
    const OUT = [[-1, 0, 0], [0, 0, 1], [1, 0, 0], [0, 0, -1]];
    const neg = (v) => [-v[0], -v[1], -v[2]];
    if (fillY !== undefined) {
      const T = ring(fillY, wall + 0.006), Bm = ring(0.30 + wall + 0.006, wall + 0.006);
      quad(Bm[0], Bm[1], Bm[2], Bm[3], [0, 1, 0]);
      for (let i = 0; i < 4; i++) quad(T[i], T[(i + 1) % 4], Bm[(i + 1) % 4], Bm[i], neg(OUT[i]));
    } else {
      const To = ring(0.62, 0), Bo = ring(0.30, 0), Ti = ring(0.62, wall), Bi = ring(0.30 + wall, wall);
      quad(Bo[0], Bo[1], Bo[2], Bo[3], [0, -1, 0]);
      quad(Bi[0], Bi[1], Bi[2], Bi[3], [0, 1, 0]);
      for (let i = 0; i < 4; i++) {
        quad(To[i], To[(i + 1) % 4], Bo[(i + 1) % 4], Bo[i], OUT[i]);
        quad(Ti[i], Ti[(i + 1) % 4], Bi[(i + 1) % 4], Bi[i], neg(OUT[i]));
        quad(To[i], To[(i + 1) % 4], Ti[(i + 1) % 4], Ti[i], [0, 1, 0]);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    return g;
  }
  /** 斗里泥土的顶面：边缘贴着 fillY 高度的斗壁，中间鼓起一个不规则的土包 */
  function tubLoadGeo(fillY, seed) {
    const r = bagRng(seed), w = 0.024, k = (fillY - 0.30) / 0.32;
    const xr = -0.32 - 0.14 * k + w, xf = 0.26 + 0.34 * k - w, hz = 0.22 + 0.12 * k - w;
    const NX = 8, NZ = 6, pos = [], idx = [];
    for (let i = 0; i <= NX; i++) {
      for (let j = 0; j <= NZ; j++) {
        const u = i / NX * 2 - 1, v = j / NZ * 2 - 1, edge = (1 - u * u) * (1 - v * v);
        pos.push((xr + xf) / 2 + u * (xf - xr) / 2, fillY + 0.09 * edge + 0.014 * edge * Math.sin(7.1 * u + 1.3) * Math.cos(5.3 * v + 0.4) + r.range(-0.006, 0.006) * Math.min(1, edge * 4), v * hz);
      }
    }
    for (let i = 0; i < NX; i++) {
      for (let j = 0; j < NZ; j++) {
        const a = i * (NZ + 1) + j, b = a + NZ + 1, c = b + 1, d = a + 1;
        idx.push(a, c, b, a, d, c);
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }

  /** 手推车：红色磨砂烤漆铝斗（上宽下窄、前脸斜长）、车头一只充气轮、两条烤漆铝管把手、同色车架和两条支腿；
   *  除了橡胶轮胎和握把，其余都是铝合金磨砂烤漆（paint）。load 为 true 时斗里装一斗泥土。
   *  局部 +X 是车头（车轮）方向，把手在 -X 一侧 */
  function wheelbarrow(x, z, yaw, load = false) {
    const RED = 0xd94a3d, RED_L = 0xe8604f, FRAME = 0x4a5058;
    const XZ = (lx, lz) => local(x, z, yaw, lx, lz); // 局部 (lx, lz) → 世界 [x, z]
    const P = (lx, ly, lz) => { const [wx, wz] = XZ(lx, lz); return [wx, ly, wz]; }; // 局部三维点 → 世界三维点
    const bar = (a, b, r0, r1, color, kind) => limb(a[0], a[1], a[2], b[0], b[1], b[2], r0, r1, color, 8, kind);
    const m = compose(x, 0, z, 0, yaw, 0).clone();
    // 铝斗 + 口沿一圈卷边
    B.add(tubGeo(0.018), RED, m, 'paint');
    for (const lz of [-0.342, 0.342]) { const [bx, bz] = XZ(0.07, lz); box(1.09, 0.03, 0.036, RED_L, bx, 0.619, bz, yaw, 'paint'); }
    for (const lx of [-0.462, 0.602]) { const [bx, bz] = XZ(lx, 0); box(0.036, 0.03, 0.72, RED_L, bx, 0.619, bz, yaw, 'paint'); }
    // 车轮：充气胎（圆环）+ 轮辋 + 轮毂 + 轮轴
    const [wx, wz] = XZ(0.76, 0);
    B.add(torusGeo(0.145, 0.055, TAU, 18), 0x1c1c1e, compose(wx, 0.2, wz, 0, yaw, 0));
    wheel(0.15, 0.05, 0xc9ced6, wx, 0.2, wz, yaw, 14, 'paint');
    wheel(0.04, 0.1, FRAME, wx, 0.2, wz, yaw, 8, 'paint');
    bar(P(0.76, 0.2, -0.09), P(0.76, 0.2, 0.09), 0.014, 0.014, FRAME, 'paint');
    // 车架：两条纵梁从轮轴托到斗底后沿，再接把手；两条支腿撑在斗后
    for (const s of [-1, 1]) {
      bar(P(0.76, 0.2, s * 0.085), P(-0.36, 0.31, s * 0.25), 0.017, 0.017, FRAME, 'paint');
      bar(P(-0.34, 0.305, s * 0.25), P(-1.0, 0.66, s * 0.31), 0.023, 0.02, FRAME, 'paint'); // 把手：原来是木把，改成同色烤漆铝管
      bar(P(-0.95, 0.633, s * 0.305), P(-1.05, 0.687, s * 0.314), 0.027, 0.027, 0x1c1c1e); // 橡胶握把
      bar(P(-0.40, 0.325, s * 0.25), P(-0.50, 0.012, s * 0.275), 0.016, 0.016, FRAME, 'paint');
      bar(P(-0.47, 0.09, s * 0.268), P(-0.02, 0.277, s * 0.2), 0.012, 0.012, FRAME, 'paint');
      const [fx, fz] = XZ(-0.50, s * 0.275);
      box(0.07, 0.014, 0.045, FRAME, fx, 0.007, fz, yaw, 'paint');
    }
    bar(P(-0.37, 0.315, -0.25), P(-0.37, 0.315, 0.25), 0.015, 0.015, FRAME, 'paint');
    bar(P(0.30, 0.245, -0.153), P(0.30, 0.245, 0.153), 0.013, 0.013, FRAME, 'paint');
    if (load) { // 斗里装满土：侧壁和底贴着斗的内壁，上面鼓起一个土包，再散几块土块
      B.add(tubGeo(0.018, 0.565), DIRT, m, 'rock');
      B.add(tubLoadGeo(0.565, 5), DIRT, m, 'rock');
      const rr = bagRng(41);
      for (let i = 0; i < 6; i++) {
        const s = rr.range(0.05, 0.11), [cx, cz] = XZ(rr.range(-0.22, 0.36), rr.range(-0.2, 0.2));
        B.add(G.lumpLo[i % 3], rr.pick(BAG_SOIL), compose(cx, 0.63 + 0.05 * (1 - Math.abs(rr.range(-1, 1))), cz, rr.range(-0.3, 0.3), rr() * TAU, rr.range(-0.3, 0.3), s, s * 0.6, s), 'rock');
      }
    }
    const [cx, cz] = XZ(0.12, 0);
    cols.box(cx, cz, 0.7, 0.37, 0, 0.85, yaw);
    aoBlob(cx, cz, 0.68, 0.36, yaw, 0.45, 0.36); // 脚下的接地阴影
  }

  // ---------- 植物大战僵尸风格的新物件 ----------
  const DIRT = tintOf(0x5a4632, 'asphalt');
  /** 从 (x0,y0,z0) 到 (x1,y1,z1) 的圆台（树枝、绳索、手臂）：r0 为起点半径，r1 为终点半径；ruf：树皮绕一圈的重复次数（整根树干传同一个数，上下段之间没有接缝） */
  function limb(x0, y0, z0, x1, y1, z1, r0, r1, color, seg = 8, kind, u0 = 0, v0 = 0, ruf = 0) {
    const d = new THREE.Vector3(x1 - x0, y1 - y0, z1 - z0), len = d.length();
    const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), d.normalize());
    const m = new THREE.Matrix4().compose(new THREE.Vector3((x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2), q, new THREE.Vector3(1, len, 1));
    if (kind === 'stem') { B.addUV(stemUV(cylGeo(r1, r0, seg), len), color, m, kind); return; } // 向日葵的茎：纤维纹顺着茎走
    if (kind === 'bark') {
      // 树皮：按圆柱面铺贴图（树皮纹顺着树干走，绕一圈是整数次重复，接缝在背面），不用世界坐标的盒式投影——后者会在树干上留下几道竖直的接缝
      const rAvg = (r0 + r1) / 2, su = TAU * rAvg / BARK_TILE, ru = ruf || Math.max(1, Math.round(su));
      // 指定了绕一圈的重复次数：格子跟着树干的粗细走（保角）；否则沿用原来的比例
      const sv = ruf ? ru * BARK_TILE / TAU * len * Math.log(r1 / r0) / (r1 - r0) : su / ru * len / BARK_TILE;
      B.addUV(barkUV(cylGeo(r1, r0, seg), rAvg, len, u0, v0, ru, sv), color, m, kind);
      return sv;
    }
    B.add(cylGeo(r1, r0, seg), color, m, kind);
    return 0;
  }

  // ---------- 沙袋 ----------
  const BAG_TILE = 0.18; // 编织布贴图每次重复对应的米数（与上面登记的 B.textured('burlap', 0.18) 一致）：32 根纱线一个循环，一根约 5.6 毫米
  const BAG_L = 0.66, BAG_W = 0.36, BAG_H = 0.17; // 一袋沙：长 × 宽 × 高（米）
  const BAG_COLORS = [0xbfa97c, 0xcbb68c, 0xb39d72, 0xc4b28a, 0xae996e, 0x8f9568, 0x868d5c, 0xd6cba8]; // 麻布色为主，夹几袋军绿和褪色的旧袋
  const BAG_DIRT = tintOf(0x6e573d, 'burlap'); // 沾在袋上的泥（干土色，比地上的湿土浅）
  const BAG_SOIL = [DIRT, DIRT, tintOf(0x6b543a, 'asphalt'), tintOf(0x7a6248, 'asphalt'), tintOf(0x6b543a, 'asphalt')]; // 地上的土：深浅、干湿不一
  const sstep = (a, b, v) => { const t = Math.min(1, Math.max(0, (v - a) / (b - a))); return t * t * (3 - 2 * t); };
  const spow = (v, p) => (v < 0 ? -Math.pow(-v, p) : Math.pow(v, p));

  /** 沙袋堆用的随机数（mulberry32）：同一个种子摆出同一堆，方便截图核对 */
  function bagRng(seed) {
    let s = (Math.imul(seed | 0, 2654435761) >>> 0) || 1;
    const r = () => {
      s = (s + 0x6D2B79F5) >>> 0;
      let t = Math.imul(s ^ (s >>> 15), 1 | s);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    r.range = (a, b) => a + (b - a) * r();
    r.pick = (list) => list[Math.floor(r() * list.length)];
    return r;
  }
  /** 单调三次插值（PCHIP）：控制点之间平滑过渡，转折处不会像普通样条那样过冲 */
  function pchip(xs, ys) {
    const n = xs.length, h = [], d = [], m = new Array(n);
    for (let i = 0; i < n - 1; i++) { h.push(xs[i + 1] - xs[i]); d.push((ys[i + 1] - ys[i]) / h[i]); }
    m[0] = d[0]; m[n - 1] = d[n - 2];
    for (let i = 1; i < n - 1; i++) {
      if (d[i - 1] * d[i] <= 0) m[i] = 0;
      else { const w1 = 2 * h[i] + h[i - 1], w2 = h[i] + 2 * h[i - 1]; m[i] = (w1 + w2) / (w1 / d[i - 1] + w2 / d[i]); }
    }
    return (x) => {
      let i = 0;
      while (i < n - 2 && x > xs[i + 1]) i++;
      const t = (x - xs[i]) / h[i], t2 = t * t, t3 = t2 * t;
      return (2 * t3 - 3 * t2 + 1) * ys[i] + (t3 - 2 * t2 + t) * h[i] * m[i] + (-2 * t3 + 3 * t2) * ys[i + 1] + (t3 - t2) * h[i] * m[i + 1];
    };
  }
  // 沙袋的外形控制点：[沿袋长的位置 t, 截面半宽, 截面半高, 截面中心离袋底的高度]
  // t = 0 是缝死的袋底（压成一道扁缝，两角翘起），t = 1 是扎口（收成细脖，再散开一小撮布头）
  const BAG_PTS = [
    [0.000, 0.150, 0.004, 0.050], [0.030, 0.168, 0.040, 0.052], [0.090, 0.178, 0.070, 0.070], [0.200, 0.180, 0.083, 0.083],
    [0.500, 0.180, 0.085, 0.085], [0.760, 0.178, 0.082, 0.082], [0.860, 0.160, 0.068, 0.074], [0.920, 0.110, 0.050, 0.066],
    [0.955, 0.045, 0.030, 0.060], [0.975, 0.026, 0.024, 0.058], [0.990, 0.040, 0.034, 0.058], [1.000, 0.046, 0.038, 0.058],
  ];
  const BAG_TS = []; // 每一圈截面的位置：控制点 + 相邻控制点的中点
  for (let i = 0; i < BAG_PTS.length - 1; i++) { BAG_TS.push(BAG_PTS[i][0]); BAG_TS.push((BAG_PTS[i][0] + BAG_PTS[i + 1][0]) / 2); }
  BAG_TS.push(1);
  const BAG_A = pchip(BAG_PTS.map((q) => q[0]), BAG_PTS.map((q) => q[1]));
  const BAG_B = pchip(BAG_PTS.map((q) => q[0]), BAG_PTS.map((q) => q[2]));
  const BAG_C = pchip(BAG_PTS.map((q) => q[0]), BAG_PTS.map((q) => q[3]));

  /**
   * 一只沙袋：沿袋长 23 圈截面、每圈 12 段围成的软管，表面按噪声鼓起、起皱、下垂。
   * 顶点色里烘进上下明暗（朝下的面压暗，像缝隙里的遮蔽）和沾泥；uv 按米铺（u 沿袋长、v 绕袋一圈），织纹跟着袋子走。
   * o: { hex 袋色, dirt 沾泥 0~1, flat 压扁程度（1 = 装满）, droopL / droopR 两端下垂（米）, dip 中段下陷, bend 侧弯, twist 扭转 }
   * 返回 { geo, neck }，neck 是扎口的位置（局部坐标），用来系绳子
   */
  function bagGeo(r, o = {}) {
    const M = 12, NR = BAG_TS.length, L = BAG_L, flat = o.flat || 1;
    const q1 = r() * TAU, q2 = r() * TAU, q3 = r() * TAU, q4 = r() * TAU, q5 = r() * TAU;
    const droopL = o.droopL || 0, droopR = o.droopR || 0, dip = o.dip || 0, bend = o.bend || 0, twist = o.twist || 0;
    const dirt = o.dirt || 0, tone = 0.9 + r() * 0.2;
    const tint = tintOf(o.hex || BAG_COLORS[0], 'burlap');
    const P = [];
    let neck = null;
    for (let i = 0; i < NR; i++) {
      const t = BAG_TS[i], s = 2 * t - 1, x = s * L / 2;
      const a = BAG_A(t) * (1 + (1 - flat) * 0.45), b = BAG_B(t) * flat, yc = BAG_C(t) * flat;
      // 中心线：两端下垂、中段下陷、侧向弯曲
      const cy = yc - droopL * Math.max(0, -s) ** 2 - droopR * Math.max(0, s) ** 2 - dip * (1 - s * s);
      const cz = bend * (s * s - 0.33), tw = twist * s, ct = Math.cos(tw), st = Math.sin(tw);
      const fold = sstep(0.86, 0.975, t), seam = 1 - sstep(0, 0.07, t); // 扎口处的褶子、袋底缝线处的抽皱
      const ring = [];
      for (let j = 0; j < M; j++) {
        const ph = -Math.PI / 2 + TAU * j / M, c = Math.cos(ph), sn = Math.sin(ph), e = 2 / (sn > 0 ? 2.6 : 3.6); // 上半个截面更鼓，下半更平
        const w = 0.045 * Math.sin(TAU * 1.3 * t + 1.7 * Math.sin(ph + q1)) * Math.cos(2 * ph + q2 + 2.1 * t)
          + 0.02 * Math.sin(3 * ph + q3 + TAU * 2.2 * t) + 0.008 * Math.sin(5 * ph + q4 + TAU * 3.7 * t)
          + 0.11 * fold * Math.sin(7 * ph + q5) + 0.03 * seam * Math.sin(9 * ph + q1);
        const z = a * spow(c, e) * (1 + w), y = b * spow(sn, e) * (1 + w);
        ring.push([x, cy + y * ct - z * st, cz + y * st + z * ct, sn, c, (y / b + 1) / 2]);
      }
      P.push(ring);
      if (Math.abs(t - 0.975) < 1e-6) neck = [x, cy, cz];
    }
    const cols = M + 1, nv = NR * cols + 2;
    const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), uv = new Float32Array(nv * 2), col = new Float32Array(nv * 3), idx = [];
    const u0 = r() * 3, v0 = r() * 3, perim = 2 * (BAG_W * 0.93 + BAG_H * 0.9); // 袋身一圈的周长（近似）：v 方向绕一圈正好铺满
    let sr = 0, sg = 0, sb = 0;
    for (let i = 0; i < NR; i++) {
      const t = BAG_TS[i], neckShade = 1 - 0.3 * sstep(0.9, 0.975, t), seamShade = 1 - 0.15 * (1 - sstep(0, 0.06, t));
      for (let j = 0; j <= M; j++) {
        const jj = j % M, p = P[i][jj], k = i * cols + j;
        // 法线：沿袋长、绕袋一圈两个方向的切向量叉乘（跨过 uv 接缝也连续）
        const pa = P[Math.max(0, i - 1)][jj], pb = P[Math.min(NR - 1, i + 1)][jj], pc = P[i][(jj + 1) % M], pd = P[i][(jj + M - 1) % M];
        const ux = pb[0] - pa[0], uy = pb[1] - pa[1], uz = pb[2] - pa[2], vx = pc[0] - pd[0], vy = pc[1] - pd[1], vz = pc[2] - pd[2];
        let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
        const nl = Math.hypot(nx, ny, nz) || 1;
        pos[k * 3] = p[0]; pos[k * 3 + 1] = p[1]; pos[k * 3 + 2] = p[2];
        nor[k * 3] = nx / nl; nor[k * 3 + 1] = ny / nl; nor[k * 3 + 2] = nz / nl;
        uv[k * 2] = u0 + (t - 0.5) * L / BAG_TILE; uv[k * 2 + 1] = v0 + j / M * perim / BAG_TILE;
        // 顶点色：袋色 × 上下明暗 → 混进泥（越靠近袋底越脏，袋面上再随机几块污渍）
        const ph = -Math.PI / 2 + TAU * jj / M;
        const stain = sstep(0.25, 0.85, Math.sin(4.3 * t + q2) * Math.sin(2 * ph + q3 + 3 * t)) * 0.55;
        const kd = Math.min(0.8, Math.max(0, dirt * (1.0 - 1.5 * p[5] + stain)));
        const sh = (0.78 + 0.22 * p[5]) * neckShade * seamShade * tone;
        const cr = tint.r * sh * (1 - kd) + BAG_DIRT.r * kd, cg = tint.g * sh * (1 - kd) + BAG_DIRT.g * kd, cb = tint.b * sh * (1 - kd) + BAG_DIRT.b * kd;
        col[k * 3] = cr; col[k * 3 + 1] = cg; col[k * 3 + 2] = cb;
        sr += cr; sg += cg; sb += cb;
      }
    }
    // 两端封口：袋底是一道扁缝；扎口那头往里凹进去一小圈（布头里是暗的）
    const capA = NR * cols, capB = capA + 1;
    for (const [cap, ring, dx, nx, dk] of [[capA, P[0], -0.003, -1, 0.5], [capB, P[NR - 1], -0.02, 1, 0.3]]) {
      let cx = 0, cy = 0, cz = 0;
      for (const p of ring) { cx += p[0]; cy += p[1]; cz += p[2]; }
      pos.set([cx / M + dx, cy / M, cz / M], cap * 3); nor.set([nx, 0, 0], cap * 3);
      uv.set([u0 + (nx < 0 ? -0.5 : 0.5) * L / BAG_TILE, v0 + perim / BAG_TILE / 2], cap * 2);
      col.set([tint.r * dk, tint.g * dk, tint.b * dk], cap * 3);
      sr += tint.r * dk; sg += tint.g * dk; sb += tint.b * dk;
    }
    for (let j = 0; j < M; j++) {
      idx.push(capA, j, j + 1); // 袋底：朝 -X
      idx.push(capB, (NR - 1) * cols + j + 1, (NR - 1) * cols + j); // 扎口：朝 +X
    }
    for (let i = 0; i < NR - 1; i++) {
      for (let j = 0; j < M; j++) {
        const a = i * cols + j, b = a + cols, c = b + 1, d = a + 1;
        idx.push(a, b, c, a, c, d);
      }
    }
    const geo = new THREE.BufferGeometry();
    geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    geo.setAttribute('normal', new THREE.BufferAttribute(nor, 3));
    geo.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
    geo.setAttribute('color', new THREE.BufferAttribute(col, 3));
    geo.setIndex(idx);
    geo.userData.avg = new THREE.Color(sr / nv, sg / nv, sb / nv);
    return { geo, neck };
  }

  /**
   * 沙袋堆：错缝码放的一堵矮墙（len 袋长 × deep 袋深 × layers 层，往上逐层收短成台阶），顶上横搭一只、墙前地上丢一只、
   * 墙脚边瘫着半袋；袋身沾泥，墙脚和地面上带泥土。局部 X 是墙的长度方向，局部 Z 是厚度方向，原点在墙脚中心。
   * o: { len, deep, layers, seed, front: 是否在墙前地上丢一只（默认 true）, heap: 是否在墙前堆一小堆土 }
   */
  function sandbagPile(x, z, yaw, o = {}) {
    const len = o.len || 4, deep = o.deep || 2, layers = o.layers || 3;
    const r = bagRng(o.seed || 7);
    const px = BAG_L * 0.955, pz = BAG_W * 0.93, lh = BAG_H * 0.88; // 袋与袋的间距、一层的高度（上层压进下层的缝里一点）
    const wallH = (layers - 1) * lh + BAG_H, halfD = deep * pz / 2;
    const at = (lx, lz) => local(x, z, yaw, lx, lz);
    /** 放一只沙袋：lx / lz 是墙的局部坐标，byaw 是相对墙的朝向，pitch 是抬头角 */
    const bag = (lx, y, lz, byaw, pitch, bo) => {
      const [wx, wz] = at(lx, lz);
      const { geo, neck } = bagGeo(r, bo);
      const m = compose(wx, y, wz, 0, yaw + byaw, pitch).clone();
      B.addVC(geo, m, 'burlap');
      B.add(torusGeo(0.029, 0.0065, TAU, 8), 0x8f7f5e, m.clone().multiply(compose(neck[0], neck[1], neck[2], 0, Math.PI / 2, 0))); // 扎口的绳圈
      B.add(G.sphLo, 0x7d6e50, m.clone().multiply(compose(neck[0] + 0.004, neck[1] + 0.031, neck[2], 0, 0, 0, 0.026, 0.018, 0.026))); // 绳结
    };
    // 墙体：逐层错缝码放
    const ext = [], placed = []; // ext[k] = 第 k 层的长度范围；placed 记下每只袋的位置（往袋面上落土块用）
    for (let k = 0; k < layers; k++) {
      const cut = k < 2 ? 0 : k - 1, shift = k < 2 ? 0 : r.range(-0.3, 0.3) * px;
      const rows = [];
      let lo = Infinity, hi = -Infinity;
      for (let j = 0; j < deep; j++) {
        const stagger = (j + k) % 2 ? 1 : 0, n = len - cut - stagger;
        for (let i = 0; i < n; i++) {
          const lx = (i - (n - 1) / 2) * px + shift + r.range(-0.012, 0.012);
          rows.push([lx, (j - (deep - 1) / 2) * pz + r.range(-0.01, 0.01), stagger]);
          lo = Math.min(lo, lx - BAG_L / 2); hi = Math.max(hi, lx + BAG_L / 2);
        }
      }
      ext.push([lo, hi]);
      for (const [lx, lz, stagger] of rows) {
        const below = k > 0 ? ext[k - 1] : [lx - BAG_L, lx + BAG_L];
        const overL = Math.max(0, below[0] - (lx - BAG_L / 2)), overR = Math.max(0, lx + BAG_L / 2 - below[1]); // 悬出下层的那一截会垂下去
        const byaw = (r() < 0.5 ? Math.PI : 0) + r.range(-0.06, 0.06), y = k * lh + r.range(-0.004, 0.004);
        bag(lx, y, lz, byaw, r.range(-0.025, 0.025), {
          hex: r.pick(BAG_COLORS), dirt: (1 - k / (layers + 1)) * r.range(0.35, 0.7), dip: stagger ? 0.012 : 0.004,
          droopL: Math.min(0.07, overL * 0.22), droopR: Math.min(0.07, overR * 0.22), bend: r.range(-0.02, 0.02), twist: r.range(-0.08, 0.08),
        });
        placed.push([lx, y, lz, byaw, k]);
      }
    }
    const [lo, hi] = ext[0], top = ext[layers - 1];
    // 顶上横搭一只
    bag((top[0] + top[1]) / 2 + r.range(-0.08, 0.08), (layers - 1) * lh + BAG_H * 0.86, r.range(-0.03, 0.03), (r() < 0.5 ? -1 : 1) * r.range(0.5, 0.85), r.range(-0.04, 0.04),
      { hex: r.pick(BAG_COLORS), dirt: r.range(0.15, 0.35), dip: 0.02, bend: r.range(-0.02, 0.02), twist: r.range(-0.1, 0.1) });
    // 墙前地上还丢着一只，半埋在土里
    if (o.front !== false) {
      const lx = r.range(-0.4, -0.05) * (hi - lo), lz = halfD + 0.3, byaw = r.range(0.12, 0.4) * (r() < 0.5 ? -1 : 1);
      bag(lx, 0.045, lz, byaw, r.range(0.03, 0.09), { hex: r.pick(BAG_COLORS), dirt: r.range(0.6, 0.9), bend: r.range(-0.03, 0.03), twist: r.range(-0.12, 0.12) });
      const [cx, cz] = at(lx, lz);
      cols.box(cx, cz, 0.3, 0.2, 0, 0.17, yaw + byaw);
    }
    // 墙脚边瘫着半袋
    {
      const lx = hi + 0.34, lz = r.range(0.06, 0.2), byaw = r.range(0.15, 0.45) * (r() < 0.5 ? -1 : 1); // 往路中间偏一点，袋子转了向也不会蹭到路缘石
      bag(lx, 0.012, lz, byaw, 0, { hex: r.pick(BAG_COLORS), dirt: r.range(0.7, 0.95), flat: r.range(0.66, 0.8), bend: r.range(-0.03, 0.03), twist: r.range(-0.1, 0.1) });
      const [cx, cz] = at(lx, lz);
      cols.box(cx, cz, 0.3, 0.2, 0, 0.12, yaw + byaw);
    }
    // ---- 泥土 ----
    const soil = (lx, y, lz, sx, sy, sz, c, ry = 0) => {
      const [wx, wz] = at(lx, lz);
      B.add(G.lump[(r() * 3) | 0], c || r.pick(BAG_SOIL), compose(wx, y, wz, r.range(-0.1, 0.1), yaw + ry, r.range(-0.1, 0.1), sx, sy, sz), 'rock');
    };
    // 墙脚的土：几团连在一起，把袋脚埋住一截
    for (let lx = lo - 0.2; lx < hi + 0.2; lx += r.range(0.55, 0.85)) soil(lx + r.range(-0.1, 0.1), -0.02, r.range(-0.16, 0.16), r.range(1.0, 1.5), r.range(0.15, 0.23), r.range(1.0, 1.45), null, r.range(-0.5, 0.5));
    // 散落的土块
    for (let i = 0; i < 26; i++) {
      const s = r.range(0.04, 0.13);
      soil(r.range(lo - 0.35, hi + 0.35), 0, (r() < 0.5 ? -1 : 1) * r.range(halfD + 0.05, halfD + 0.6), s, s * 0.75, s * r.range(0.7, 1.2), null, r() * TAU);
    }
    // 落在上层袋面上的土块
    for (let i = 0; i < 9; i++) {
      const [bx, by, bz, byaw, k] = r.pick(placed.filter((q) => q[4] >= Math.max(1, layers - 2)));
      const t = r.range(0.22, 0.74), lx = (2 * t - 1) * BAG_L / 2, s = r.range(0.04, 0.085);
      soil(bx + Math.cos(byaw) * lx, by + BAG_C(t) + BAG_B(t) - 0.012, bz - Math.sin(byaw) * lx + r.range(-0.09, 0.09), s, s * 0.6, s, null, r() * TAU);
    }
    // 墙前的一小堆土
    if (o.heap) {
      const hx = lo + (hi - lo) * r.range(0.62, 0.8), hz = halfD + 0.62;
      soil(hx, 0, hz, 0.9, 0.44, 0.84, BAG_SOIL[0]);
      soil(hx + r.range(-0.1, 0.1), 0, hz + r.range(-0.1, 0.1), 0.55, 0.5, 0.5, BAG_SOIL[2], r() * TAU);
      for (let i = 0; i < 5; i++) { const a = i / 5 * TAU + r.range(-0.4, 0.4), s = r.range(0.28, 0.5); soil(hx + Math.cos(a) * 0.34, 0, hz + Math.sin(a) * 0.32, s, s * r.range(0.4, 0.6), s, null, r() * TAU); }
      const [cx, cz] = at(hx, hz);
      cols.cyl(cx, cz, 0.34, 0, 0.24);
    }
    cols.box(x, z, (hi - lo) / 2 + 0.02, halfD + 0.03, 0, wallH, yaw);
    if (gi) gi.add(G.box, 0x8f7f5a, compose(x, wallH / 2, z, 0, yaw, 0, hi - lo, wallH, halfD * 2), 'lit'); // 沙袋堆不进 GI 的体素化（只认盒 / 球 / 圆柱），补一个盒子代理
  }

  /** 观赏向日葵：与可选角色「葵葵」刻意做得不一样——高秆、螺旋互生的大叶、微微仰起的橙红色重瓣花盘（没有脸）、侧面两个花苞 */
  function sunflower(x, y, z, s = 1, yaw = 0) {
    const H = 1.7 * s, ST = tintOf(0x2e7d32, 'stem'), LF = tintOf(0x3f9a3a, 'leaf'), LF2 = tintOf(0x2a6b2f, 'leaf');
    const fx = Math.sin(yaw), fz = Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw); // 朝向 / 右
    B.addUV(stemUV(cylGeo(0.05 * s, 0.085 * s, 8), H), ST, compose(x, y + H / 2, z, 0, 0, 0, 1, H, 1), 'stem');
    for (let i = 0; i < 6; i++) { // 螺旋互生叶
      const a = i * 2.4 + 0.6, k = (1 - i * 0.09) * s, ly = y + H * (0.18 + i * 0.115), lx = Math.cos(a), lz = Math.sin(a);
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(1, 0, 0), new THREE.Vector3(lx, 0.2, lz).normalize());
      B.addUV(liftBackNormals(LEAF_GEO, q, 1), i % 2 ? LF : LF2, new THREE.Matrix4().compose(new THREE.Vector3(x + lx * 0.36 * k, ly, z + lz * 0.36 * k), q, new THREE.Vector3(0.66 * k, 0.36 * k, 0.36 * k)), 'leaf');
    }
    for (const [k, hk] of [[-1, 0.6], [1, 0.72]]) { // 侧枝花苞
      const ex = x + rx * k * 0.42 * s, ez = z + rz * k * 0.42 * s, ey = y + H * hk + 0.16 * s;
      limb(x, y + H * (hk - 0.13), z, ex, ey, ez, 0.032 * s, 0.022 * s, ST, 5, 'stem');
      B.addUV(BUD_GEO, LF2, compose(ex, ey + 0.08 * s, ez, 0, 0, 0, 0.2 * s, 0.24 * s, 0.2 * s), 'leaf'); // 苞片：带叶脉的绿萼
      B.addUV(BUD_GEO, tintOf(0xf26a1b, 'petal'), compose(ex, ey + 0.17 * s, ez, 0, 0, 0, 0.14 * s, 0.119 * s, 0.14 * s), 'petal'); // 还没张开的花瓣
    }
    // 花盘：法线朝前上方（微微仰起约 20°），花瓣橙红、花心深褐带同心纹，没有脸
    const nx = fx * 0.94, ny = 0.342, nz = fz * 0.94, nl = Math.hypot(nx, ny, nz);
    const Zv = new THREE.Vector3(nx / nl, ny / nl, nz / nl), Xv = new THREE.Vector3(rx, 0, rz), Yv = new THREE.Vector3().crossVectors(Zv, Xv);
    const C = new THREE.Vector3(x + fx * 0.2 * s, y + H + 0.02 * s, z + fz * 0.2 * s);
    limb(x, y + H - 0.06 * s, z, C.x - Zv.x * 0.1 * s, C.y - Zv.y * 0.1 * s, C.z - Zv.z * 0.1 * s, 0.05 * s, 0.045 * s, ST, 6, 'stem');
    const qh = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(Xv, Yv, Zv));
    B.add(G.sph, 0x2a6b2f, new THREE.Matrix4().compose(C.clone().addScaledVector(Zv, -0.07 * s), qh, new THREE.Vector3(0.6 * s, 0.6 * s, 0.12 * s))); // 花盘背面（萼片）
    B.addUV(DISC_GEO, 0xffffff, new THREE.Matrix4().compose(C, qh, new THREE.Vector3(0.56 * s, 0.56 * s, 0.17 * s)), 'disc'); // 花盘正面：带裙边的圆顶，贴图是螺旋排布的管状花
    // 花瓣整体朝前翘起约 16°，像浅碗一样围着花盘：上半圈的花瓣背面正对太阳，透过来的光最强；下半圈的花瓣背面朝下，接不到太阳。
    // 于是花盘顶部被晒亮、底部留在半阴里（花瓣是薄片，背面受光时正面按透光补一层，见 translucent）
    const CUP = 0.28, cc = Math.cos(CUP), cs = Math.sin(CUP);
    const petal = (a, r, len, wid, c, lift) => {
      const rd = new THREE.Vector3().addScaledVector(Xv, Math.cos(a)).addScaledVector(Yv, Math.sin(a));
      const tg = new THREE.Vector3().crossVectors(Zv, rd);
      const q = new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(rd.clone().multiplyScalar(cc).addScaledVector(Zv, cs), tg, Zv.clone().multiplyScalar(cc).addScaledVector(rd, -cs)));
      B.addUV(PETAL_GEO, c, new THREE.Matrix4().compose(C.clone().addScaledVector(rd, r * s).addScaledVector(Zv, lift * s), q, new THREE.Vector3(len * s, wid * s, wid * s)), 'petal');
    };
    for (let i = 0; i < 14; i++) { const a = i / 14 * TAU; petal(a, 0.42, 0.36, 0.13, tintOf(i % 2 ? 0xff8a1f : 0xf26a1b, 'petal'), -0.014); }
    for (let i = 0; i < 14; i++) { const a = (i + 0.5) / 14 * TAU; petal(a, 0.36, 0.28, 0.11, tintOf(i % 2 ? 0xd9480f : 0xe8551f, 'petal'), 0.012); }
  }

  /** 坚果墙：圆滚滚的核桃 + 眼睛 + 嘴，高约 1.6 米 */
  function wallnut(x, z, s = 1, yaw = 0) {
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, 0)), body = new THREE.Matrix4().compose(new THREE.Vector3(x, 0.8 * s, z), q, new THREE.Vector3(1.56 * s, 1.654 * s, 1.342 * s));
    B.addUV(SHELL_GEO, tintOf(0xc8903c, 'walnut'), body, 'walnut'); // 果壳：略带起伏的椭球，前后略扁，贴图的接缝在背面
    if (gi) gi.add(G.sph, 0xc8903c, body, 'lit'); // GI 的体素化只认盒 / 球 / 圆柱：给果壳补一个球形代理
    const fx = Math.sin(yaw), fz = Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    for (const k of [-1, 1]) {
      B.add(G.sph, 0xffffff, new THREE.Matrix4().compose(new THREE.Vector3(x + fx * 0.6 * s + rx * k * 0.25 * s, 1.02 * s, z + fz * 0.6 * s + rz * k * 0.25 * s), q, new THREE.Vector3(0.3 * s, 0.345 * s, 0.18 * s)), 'eye');
      B.add(G.sph, 0x141416, new THREE.Matrix4().compose(new THREE.Vector3(x + fx * 0.68 * s + rx * k * 0.25 * s, 1.02 * s, z + fz * 0.68 * s + rz * k * 0.25 * s), q, new THREE.Vector3(0.14 * s, 0.161 * s, 0.084 * s)), 'eye');
      B.add(G.sph, 0xffffff, new THREE.Matrix4().compose(new THREE.Vector3(x + fx * 0.725 * s + rx * (k * 0.25 - 0.03) * s, 1.07 * s, z + fz * 0.725 * s + rz * (k * 0.25 - 0.03) * s), q, new THREE.Vector3(0.04 * s, 0.04 * s, 0.03 * s)), 'glow'); // 眼神光
    }
    B.add(G.sph, 0x4a2416, new THREE.Matrix4().compose(new THREE.Vector3(x + fx * 0.66 * s, 0.62 * s, z + fz * 0.66 * s), q, new THREE.Vector3(0.52 * s, 0.2 * s, 0.2 * s))); // 嘴
    cols.cyl(x, z, 0.72 * s, 0, 1.6 * s);
  }

  /** 太阳（收集物造型）：发光球 + 六个方向的光芒 */
  function sunToken(x, y, z, r = 0.4) {
    sph(r, 0xffd23a, x, y, z, 1, 1, 1, 'glow');
    for (const [dx, dy, dz] of [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]]) {
      const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), new THREE.Vector3(dx, dy, dz));
      B.add(G.cone6, 0xffbe1a, new THREE.Matrix4().compose(new THREE.Vector3(x + dx * r * 1.28, y + dy * r * 1.28, z + dz * r * 1.28), q, new THREE.Vector3(r * 0.55, r * 0.7, r * 0.55)), 'glow');
    }
  }

  /** 墓碑：type 0 圆顶 / 1 十字 / 2 方尖碑；tilt 为左右歪斜（弧度）；正面朝 yaw 方向 */
  function grave(x, z, yaw = 0, type = 0, tilt = 0) {
    const ST = T.rock, SD = T.rockDk, ct = Math.cos(tilt), st = Math.sin(tilt);
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, yaw, tilt, 'YXZ'));
    const qc = q.clone().multiply(new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, 0, 0)));
    const at = (lx, ly, lz) => { const [px, pz] = local(x, z, yaw, lx * ct - ly * st, lz); return new THREE.Vector3(px, lx * st + ly * ct, pz); };
    const m = (w, h, d, c, lx, ly, lz = 0) => B.add(G.box, c, new THREE.Matrix4().compose(at(lx, ly, lz), q, new THREE.Vector3(w, h, d)), 'rock');
    sph(0.72, DIRT, x, 0.02, z, 1.25, 0.2, 1, 'rock', true); // 土堆
    if (type === 1) {
      m(0.3, 1.5, 0.2, ST, 0, 0.75); m(0.92, 0.28, 0.2, ST, 0, 1.04);
    } else if (type === 2) {
      m(0.42, 1.25, 0.42, ST, 0, 0.625);
      B.add(G.cone6, ST, new THREE.Matrix4().compose(at(0, 1.43, 0), q, new THREE.Vector3(0.6, 0.36, 0.6)), 'rock');
    } else {
      m(0.86, 0.95, 0.2, ST, 0, 0.475);
      B.add(cylGeo(0.43, 0.43, 14), ST, new THREE.Matrix4().compose(at(0, 0.95, 0), qc, new THREE.Vector3(1, 0.2, 1)), 'rock');
      m(0.1, 0.44, 0.03, SD, 0, 0.62, 0.1); m(0.3, 0.1, 0.03, SD, 0, 0.7, 0.1); // 十字刻痕
    }
    cols.cyl(x, z, 0.46, 0, 1.3);
  }

  /** 僵尸的手：从土堆里伸出来（装饰，无碰撞） */
  function zombieHand(x, z, yaw = 0) {
    const SK = 0x8fa87a, fx = Math.sin(yaw), fz = Math.cos(yaw), rx = Math.cos(yaw), rz = -Math.sin(yaw);
    sph(0.62, DIRT, x, 0.02, z, 1.15, 0.24, 1.15, 'rock', true);
    limb(x, 0, z, x + fx * 0.08, 0.8, z + fz * 0.08, 0.1, 0.075, SK, 8);
    const hx = x + fx * 0.1, hy = 0.9, hz = z + fz * 0.1;
    sph(0.13, SK, hx, hy, hz, 1, 0.6, 1.1);
    for (let i = 0; i < 4; i++) {
      const o = (i - 1.5) * 0.075;
      limb(hx + rx * o, hy + 0.02, hz + rz * o, hx + rx * o * 1.9 + fx * 0.07, hy + 0.3 - Math.abs(i - 1.5) * 0.035, hz + rz * o * 1.9 + fz * 0.07, 0.03, 0.022, SK, 5);
    }
    limb(hx - rx * 0.12, hy, hz - rz * 0.12, hx - rx * 0.3 + fx * 0.06, hy + 0.15, hz - rz * 0.3 + fz * 0.06, 0.032, 0.024, SK, 5); // 拇指
  }

  /** 大树：粗树干 + 分枝 + 多层树冠 + 轮胎秋千（高约 12 米，树冠直径约 11 米） */
  function bigTree(x, z) {
    const BK = T.woodDk2;
    BARK_TILE = 2.0; // 树干粗，树皮纹也放大一些
    const tv = limb(x, -0.3, z, x + 0.15, 4.6, z - 0.1, 1.6, 1.0, BK, 14, 'bark');
    // 根颈：树干往地面的一段外扩（越往下越粗，往上贴着树干并收进树干里），粗细连续过渡；树皮贴图在两面相交的那一圈与树干对齐
    const rtB = (y) => 1.6 + (1.0 - 1.6) * (y + 0.3) / 4.9;
    const { prof: flProf, jRef: flRef, yc: flYc } = flareProfile(rtB, 2.0, 1.4);
    const flRu = Math.max(1, Math.round(TAU * 1.3 / BARK_TILE)), flK = TAU * 1.3 / BARK_TILE / flRu / BARK_TILE; // 树干每米走多少个贴图重复
    const fl = flareGeo(flProf, 14, flRu, (flYc + 0.3) / 4.9 * tv, flRef, flK, false), fp = fl.attributes.position;
    for (let i = 0; i < fp.count; i++) { const t = (fp.getY(i) + 0.3) / 4.9; fp.setX(i, fp.getX(i) + 0.15 * t); fp.setZ(i, fp.getZ(i) - 0.1 * t); }
    B.addUV(fl, BK, compose(x, 0, z, 0, 0, 0, 1, 1, 1), 'bark');
    rootSoil(x, z, 1.8, false, undefined, 2, 2.0);
    for (const [dx, y, dz] of [[3.6, 7.0, -1.2], [-3.2, 6.7, 1.6], [0.8, 7.6, 3.2], [-1.4, 7.2, -3.4], [0.4, 8.8, 0.2]]) limb(x + 0.15, 4.3, z - 0.1, x + dx, y, z + dz, 0.6, 0.28, BK, 8, 'bark');
    limb(x + 0.6, 5.0, z - 0.3, x + 3.9, 6.2, z - 2.6, 0.34, 0.2, BK, 8, 'bark'); // 秋千横枝
    BARK_TILE = 1.3;
    const canopy = [[0, 9.6, 0, 3.6], [3.4, 8.2, -1.2, 2.7], [-3.2, 7.9, 1.5, 2.8], [0.9, 8.3, 3.3, 2.6], [-1.5, 8.2, -3.3, 2.7], [2.2, 10.2, 1.6, 2.3], [-2.4, 10.0, -1.4, 2.4], [0.2, 11.4, -0.3, 2.3], [4.6, 7.2, 1.0, 1.9], [-4.4, 7.0, -0.8, 1.9], [1.2, 7.2, -4.4, 1.9], [-0.8, 7.0, 4.6, 1.9]];
    canopy.forEach(([dx, y, dz, r], i) => lump(r, GREENS[i % GREENS.length], x + dx, y, z + dz, 1, 0.8, 1, 'hedge'));
    for (let i = 0; i < 6; i++) { // 下层背光的深色团块
      const a = i / 6 * TAU + 0.5, rr = rand(2.2, 3.9);
      lump(rand(1.5, 2.0), GREENS_D[i % 2], x + Math.cos(a) * rr, rand(6.7, 7.5), z + Math.sin(a) * rr, 1, 0.6, 1, 'hedge');
    }
    for (let i = 0; i < 16; i++) { // 树冠外缘与顶部的叶簇
      const a = rand(TAU), rr = rand(3.6, 5.7), y = rand(7.0, 11.6) - (rr - 3.6) * 0.55;
      lump(rand(0.7, 1.15), pick([GREENS[1], GREENS[2], GREENS[3], GREENS_L[0]]), x + Math.cos(a) * rr, y, z + Math.sin(a) * rr, 1, rand(0.7, 0.9), 1, 'hedge', true);
    }
    AIR.push([x, z, 5.2, 6.9, 9]);
    cols.cyl(x, z, 1.55, 0, 6);

    // 轮胎秋千：主绳绕在横枝上垂下，末端一个铁环分出三股绳拉在轮胎上；轮胎是带胎纹的橡胶圈，绳头在胎面上打结
    const sx = x + 3.5, sz = z - 2.3, sy = 6.05, TY = 1.45, ROPE = 0xd8c9a0, ROPE_D = 0xb9a878;
    const bd = new THREE.Vector3(3.3, 1.2, -2.3).normalize(), bq = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 0, 1), bd);
    for (let i = -1; i <= 1; i++) B.add(torusGeo(0.245, 0.024, TAU, 14), i ? ROPE_D : ROPE, new THREE.Matrix4().compose(new THREE.Vector3(sx - 0.054, sy, sz + 0.038).addScaledVector(bd, i * 0.05), bq, new THREE.Vector3(1, 1, 1))); // 绕枝的绳圈
    limb(sx, sy - 0.22, sz, sx, 2.88, sz, 0.025, 0.025, ROPE, 6); // 主绳
    B.add(torusGeo(0.04, 0.009, TAU, 12), 0xb4bcc6, compose(sx, 2.85, sz), 'metal'); // 铁环
    for (let k = 0; k < 3; k++) {
      const a = Math.PI / 2 + k * TAU / 3, tx = sx + Math.cos(a) * 0.46, tz = sz + Math.sin(a) * 0.46;
      limb(sx, 2.81, sz, tx, TY + 0.13, tz, 0.018, 0.018, ROPE, 6); // 三股绳
      sph(0.042, ROPE_D, tx, TY + 0.16, tz, 1, 0.8, 1, undefined, true); // 绳结
    }
    B.add(tireGeo(), 0x242428, compose(sx, TY, sz));
    for (let k = 0; k < 26; k++) { // 胎纹：上下两排错开的胶块
      const a = k / 26 * TAU, up = k % 2 ? 1 : -1;
      box(0.03, 0.1, 0.085, 0x18181b, sx + Math.cos(a) * 0.622, TY + up * 0.062, sz + Math.sin(a) * 0.622, -a);
    }
  }
  /** 疯狂戴夫的房车：白色车厢 + 棕色条纹 + 驾驶室 + 条纹遮阳棚 + 车顶盆栽（长 10.6 米、宽 3 米、高 3.2 米）；车头朝局部 +x */
  function rv(x, z, yaw = 0) {
    const M = (lx, y, lz, rx, ry, rz, sx, sy, sz) => { const [px, pz] = local(x, z, yaw, lx, lz); return new THREE.Matrix4().compose(new THREE.Vector3(px, y, pz), new THREE.Quaternion().setFromEuler(new THREE.Euler(rx, ry, rz, 'YXZ')), new THREE.Vector3(sx, sy, sz)); };
    const bx = (w, h, d, c, lx, y, lz, rx = 0, ry = 0, rz = 0, kind) => B.add(G.box, c, M(lx, y, lz, rx, ry, rz, w, h, d), kind || kindOf(c));
    const cz = (rt, rb, len, c, lx, y, lz, seg = 14, kind) => B.add(cylGeo(rt, rb, seg), c, M(lx, y, lz, Math.PI / 2, 0, 0, 1, len, 1), kind || kindOf(c)); // 轴沿车宽
    const cv = (r, h, c, lx, y, lz, seg = 8) => { const [px, pz] = local(x, z, yaw, lx, lz); cyl(r, r, h, c, px, y, pz, 0, 0, 0, seg); };
    const sp = (r, c, lx, y, lz) => { const [px, pz] = local(x, z, yaw, lx, lz); sph(r, c, px, y, pz, 1, 1, 1, 'glow'); };
    const WH = tintOf(0xf6f3ea, 'rvpanel'), CR = tintOf(0xefe9da, 'rvpanel'), BR = tintOf(0x8a5a2b, 'rvpanel'), BD = tintOf(0x6f4526, 'rvpanel'), OR = tintOf(0xe8862a, 'rvpanel'), GL = 0x2b4a6e, GW = 0xffffff, MT = 0xb9c0c8, DK = 0x1f2124, TK = 0x1c1c1e;
    const AWN_B = tintOf(0x8a5a2b, 'awning'), AWN_W = tintOf(0xf3ead6, 'awning');
    // 车身默认走带清漆的房车漆（rvpanel）：镀铬件（MT）走金属、车窗玻璃（GL）走反光玻璃、哑光的黑件（DK）仍是普通受光材质
    const kindOf = (c) => (c === MT ? 'metal' : c === GL ? 'cglass' : c === DK ? 'lit' : 'rvpanel');
    const Y0 = 0.66, Y1 = 3.2, HW = 1.5, XR = -5.3, XC = 2.6, BL = XC - XR, BX = (XC + XR) / 2;
    // 底盘、车厢、裙边与条纹
    bx(10.2, 0.32, 2.5, DK, 0, 0.5, 0);
    bx(BL, Y1 - Y0, HW * 2, WH, BX, (Y0 + Y1) / 2, 0);
    B.add(G.hemi, CR, M(BX, Y1 - 0.04, 0, 0, 0, 0, BL, 0.7, HW * 2), 'rvpanel'); // 微拱的车顶
    bx(BL + 0.06, 0.38, HW * 2 + 0.06, BD, BX, Y0 + 0.19, 0);
    bx(BL + 0.05, 0.44, HW * 2 + 0.05, BR, BX, 1.5, 0);
    bx(BL + 0.05, 0.1, HW * 2 + 0.05, OR, BX, 1.82, 0);
    bx(BL + 0.05, 0.05, HW * 2 + 0.05, BR, BX, 1.95, 0);
    // 驾驶室：下半车身、引擎盖、挡风玻璃、驾驶室上方的卧铺
    bx(2.16, 0.8, 2.84, WH, XC + 1.08, Y0 + 0.4, 0);
    // 引擎盖前端比裙边 / 条纹带的前端（x = 5.33）退后 2 厘米：三者的前脸原本共面，
    // 白色引擎盖会和棕色裙边、条纹带抢同一个深度，镜头一动就闪
    bx(0.58, 0.72, 2.84, WH, 5.02, Y0 + 0.36, 0);
    bx(2.73, 0.34, 2.9, BD, XC + 1.365, Y0 + 0.17, 0);
    bx(2.73, 0.3, 2.89, BR, XC + 1.365, 1.31, 0);
    bx(1.85, 0.78, 2.84, WH, XC + 0.925, 1.85, 0);
    bx(0.62, 0.08, 2.8, WH, 5.04, 1.4, 0, 0, 0, -0.288);
    bx(0.76, 0.07, 2.5, GL, 4.62, 1.85, 0, 0, 0, 1.9515);
    for (const k of [-1, 1]) bx(0.76, 0.1, 0.15, WH, 4.62, 1.85, k * 1.33, 0, 0, 1.9515); // A 柱
    bx(1.7, 1.0, HW * 2, WH, XC + 0.85, 2.74, 0);
    cz(0.5, 0.5, HW * 2, WH, 4.3, 2.74, 0, 16);
    B.add(G.hemi, CR, M(XC + 0.85, 3.2, 0, 0, 0, 0, 1.7, 0.6, HW * 2), 'rvpanel');
    // 车头：格栅、车灯、保险杠
    bx(0.05, 0.26, 1.3, DK, 5.35, 1.08, 0);
    for (const y of [1.02, 1.14]) bx(0.06, 0.03, 1.2, MT, 5.36, y, 0);
    for (const k of [-1, 1]) {
      bx(0.06, 0.2, 0.46, 0xfff6c8, 5.35, 1.12, k * 1.02, 0, 0, 0, 'glow');
      bx(0.06, 0.1, 0.2, 0xff9a2a, 5.35, 0.88, k * 1.12, 0, 0, 0, 'glow');
    }
    bx(0.3, 0.2, 2.96, MT, 5.42, 0.62, 0);
    bx(0.04, 0.16, 0.44, 0xffffff, 5.58, 0.62, 0);
    // 驾驶室侧面：车窗、车门缝、后视镜
    for (const k of [-1, 1]) {
      bx(1.15, 0.56, 0.05, GL, 3.45, 1.86, k * 1.44);
      for (const lx of [2.78, 4.12]) bx(0.03, 1.46, 0.02, 0xa9a294, lx, 1.45, k * 1.455);
      bx(0.2, 0.05, 0.05, MT, 2.98, 1.4, k * 1.46);
      bx(0.08, 0.34, 0.2, DK, 4.42, 1.92, k * 1.62);
      bx(0.05, 0.05, 0.22, DK, 4.42, 1.8, k * 1.52);
    }
    // 车厢两侧的车窗（朝北一侧亮着暖色灯）
    const win = (lx, y, w, h, k, lit) => {
      bx(w + 0.14, h + 0.14, 0.05, CR, lx, y, k * (HW + 0.015));
      if (lit) B.addUV(winGeo(w, h, 0.06, 'z'), GW, M(lx, y, k * (HW + 0.025), 0, 0, 0, 1, 1, 1), 'winglow'); // 亮着灯的窗：暖黄的窗帘
      else bx(w, h, 0.06, GL, lx, y, k * (HW + 0.025));
      bx(0.05, h, 0.07, CR, lx, y, k * (HW + 0.03));
    };
    win(-4.05, 2.42, 1.5, 0.78, -1, true); win(-2.3, 2.42, 1.2, 0.78, -1, true); win(1.3, 2.42, 1.7, 0.78, -1, false);
    win(-4.05, 2.42, 1.5, 0.78, 1, false); win(-1.9, 2.42, 1.4, 0.78, 1, false); win(0.7, 2.42, 1.7, 0.78, 1, false);
    bx(1.1, 0.46, 0.04, CR, -1.5, 0.86, HW + 0.04); // 侧面储物舱盖
    // 车门（朝北）与踏步
    const DX = -0.6;
    bx(1.0, 2.06, 0.05, CR, DX, 1.75, -(HW + 0.02));
    bx(0.86, 1.94, 0.06, 0xe9e2d0, DX, 1.74, -(HW + 0.03));
    bx(0.86, 0.44, 0.07, BR, DX, 1.5, -(HW + 0.035));
    bx(0.86, 0.1, 0.07, OR, DX, 1.82, -(HW + 0.035));
    B.addUV(winGeo(0.5, 0.6, 0.07, 'z'), GW, M(DX, 2.3, -(HW + 0.035), 0, 0, 0, 1, 1, 1), 'winglow');
    bx(0.08, 0.2, 0.1, MT, DX + 0.33, 1.66, -(HW + 0.05));
    bx(0.9, 0.1, 0.4, 0x4a4f57, DX, 0.44, -(HW + 0.22));
    bx(0.9, 0.1, 0.4, 0x4a4f57, DX, 0.22, -(HW + 0.55));
    // 条纹遮阳棚（朝北一侧）+ 支杆 + 串灯
    const AX = -3.7, AW = 5.6, AO = 2.0, AY = 3.02, AE = 2.7, asl = Math.hypot(AO, AY - AE), at = Math.atan2(AY - AE, AO);
    for (let i = 0; i < 14; i++) {
      const c = i % 2 ? AWN_B : AWN_W, lx = AX + 0.2 + i * 0.4;
      bx(0.4, 0.04, asl, c, lx, (AY + AE) / 2, -(HW + AO / 2), -at, 0, 0, 'awning');
      bx(0.4, 0.2, 0.02, c, lx, AE - 0.1, -(HW + AO + 0.01), 0, 0, 0, 'awning');
    }
    bx(AW, 0.06, 0.06, MT, AX + AW / 2, AE, -(HW + AO));
    for (const lx of [AX + 0.08, AX + AW - 0.08]) cv(0.035, AE, 0xffffff, lx, AE / 2, -(HW + AO - 0.04), 6);
    for (let i = 0; i < 12; i++) sp(0.06, pick([0xffe08a, 0xff9a6a, 0x9ad0ff, 0xb8f08a]), AX + 0.25 + i * 0.46, AE - 0.26, -(HW + AO + 0.03));
    // 遮阳棚是实心的斜顶：从车身的 3.02 米斜到外沿的 2.7 米，能挡子弹和视线、能站上去。人字顶的屋脊放在靠车身的一侧，
    // 朝车里那一坡整个藏在车厢的碰撞盒里；棚下的人起跳会被棚面顶回来
    { const [ax, az] = local(x, z, yaw, AX + AW / 2, -HW); cols.gable(ax, az, AW / 2, AO, AE, AY, yaw); }
    for (const lx of [AX + 0.08, AX + AW - 0.08]) { const [px, pz] = local(x, z, yaw, lx, -(HW + AO - 0.04)); cols.cyl(px, pz, 0.07, 0, AE); }
    // 车顶：行李架 + 盆栽 + 空调 + 卫星天线
    const RY = Y1 + 0.32;
    for (const k of [-1, 1]) bx(5.2, 0.05, 0.05, MT, -2.4, RY, k * 1.2);
    for (let i = 0; i < 6; i++) bx(0.05, 0.05, 2.4, MT, -5.0 + i * 1.04, RY, 0);
    for (const lx of [-4.9, -2.4, 0.1]) for (const k of [-1, 1]) bx(0.05, 0.3, 0.05, MT, lx, Y1 + 0.17, k * 1.2);
    bx(5.0, 0.03, 2.3, T.woodLt, -2.4, RY + 0.03, 0, 0, 0, 0, 'wood');
    bx(1.0, 0.32, 0.9, 0xdfe3e8, 1.3, Y1 + 0.3, 0);
    bx(0.8, 0.04, 0.7, 0x8a9099, 1.3, Y1 + 0.47, 0);
    cv(0.03, 0.5, MT, 3.4, 3.45, 0.5, 6);
    B.add(cylGeo(0.42, 0.42, 16), 0xe9edf1, M(3.4, 3.86, 0.56, -0.9, 0, 0, 1, 0.05, 1), 'metal');
    { const [ax, az] = local(x, z, yaw, 3.4, 0.56), [bx2, bz2] = local(x, z, yaw, 3.4, 0.29); limb(ax, 3.86, az, bx2, 4.08, bz2, 0.015, 0.015, MT, 5); sph(0.05, MT, bx2, 4.09, bz2, 1, 1, 1, undefined, true); }
    // 车顶：两个木槽花箱，种着观赏向日葵（与角色「葵葵」的外观不同）
    const RP = RY + 0.05;
    for (const [lx, lz] of [[-3.9, -0.5], [-1.0, 0.5]]) {
      bx(1.9, 0.34, 0.7, T.woodLt, lx, RP + 0.17, lz, 0, 0, 0, 'wood');
      bx(1.76, 0.04, 0.56, 0x4a3222, lx, RP + 0.345, lz);
      for (let i = 0; i < 3; i++) { const [px, pz] = local(x, z, yaw, lx + (i - 1) * 0.6, lz + (i % 2 ? 0.08 : -0.08)); sunflower(px, RP + 0.35, pz, [0.62, 0.5, 0.56][i], Math.PI + (i - 1) * 0.35); }
    }
    // 车轮与轮眉
    const wh = (lx, lz, w = 0.32) => { // 轮胎是带胎纹的橡胶圈（车削出来的圆环面），轮辋略微内凹，轮毂盖凸出
      const [px, pz] = local(x, z, yaw, lx, lz), q = new THREE.Quaternion().setFromEuler(new THREE.Euler(Math.PI / 2, yaw, 0, 'YXZ'));
      B.addUV(rvTireGeo(w), 0xffffff, new THREE.Matrix4().compose(new THREE.Vector3(px, 0.5, pz), q, new THREE.Vector3(1, 1, 1)), 'tire');
      wheel(0.275, w - 0.04, MT, px, 0.5, pz, yaw, 16, 'metal'); wheel(0.1, w - 0.01, 0x6b6f76, px, 0.5, pz, yaw, 10, 'metal');
    };
    for (const k of [-1, 1]) {
      wh(3.95, k * 1.3); wh(-3.0, k * 1.33); wh(-3.0, k * 1.0, 0.3);
      bx(1.3, 0.44, 0.04, DK, 3.95, 0.88, k * 1.45); bx(1.36, 0.1, 0.08, WH, 3.95, 1.13, k * 1.45);
      bx(1.9, 0.44, 0.04, DK, -3.0, 0.88, k * (HW + 0.03)); bx(1.96, 0.1, 0.08, WH, -3.0, 1.13, k * (HW + 0.03));
    }
    // 车尾：后窗、尾灯、保险杠、爬梯、排气管
    bx(0.05, 0.86, 1.9, CR, XR - 0.015, 2.42, 0); bx(0.06, 0.72, 1.76, GL, XR - 0.025, 2.42, 0);
    for (const k of [-1, 1]) bx(0.06, 0.34, 0.16, 0xff3b30, XR - 0.02, 1.3, k * 1.38, 0, 0, 0, 'glow');
    bx(0.3, 0.2, 3.0, MT, XR - 0.12, 0.62, 0);
    bx(0.04, 0.18, 0.46, 0xffffff, XR - 0.04, 0.95, 0);
    for (const lz of [1.0, 1.28]) bx(0.04, 2.3, 0.04, MT, XR - 0.09, 2.1, lz);
    for (let i = 0; i < 6; i++) bx(0.04, 0.04, 0.32, MT, XR - 0.09, 1.1 + i * 0.4, 1.14);
    B.add(cylGeo(0.05, 0.05, 8), MT, M(-5.1, 0.42, -1.0, 0, 0, Math.PI / 2, 1, 0.5, 1), 'metal');
    cols.box(x, z, 5.35, 1.52, 0, 3.3, yaw);
  }
  // ---------- 外围树篱 ----------
  hedge(-47.2, -35.2, 47.2, -34, 3.2, 0.45);
  hedge(-47.2, 34, 47.2, 35.2, 3.2, 0.45);
  hedge(-47.2, -35.2, -46, 35.2, 3.2, 0.45);
  const houseGlass = new GlassBuilder(); // 所有窗玻璃面片，最后合成一个网格
  // ---------- 房子（植物基地）：大木质房子 ----------
  // 奶油色横向木壁板（逐块外倾，板缝自然形成阴影线，遇窗洞自动断开）、赤陶大瓦屋顶、白色转角板与封檐板、
  // 带白色方柱与栏杆的木头门廊。屋顶的瓦片、屋脊与烟囱保持原样；窗、门、门廊、檐沟、山墙装饰全部重做：
  // 窗玻璃改用 glass.js 的着色器（室内视差 + 花园环境反射 + 太阳高光 + 窗帘），窗框 / 窗扇 / 百叶窗逐件建模。
  // 碰撞体与原房子完全一致。
  {
    const x1 = -34, h = 8; // x1：朝东的正面墙；h：墙高
    const TRIM = 0xfbf8f0, TRIM_D = 0xe6dfcd, IRON = 0x2e3138, BRASS = 0xd9a441;
    const SHUT_A = 0x4f9a5a, SHUT_B = 0x3d7d48, SHUT_D = 0x2a5a36; // 百叶窗：边框 / 百叶 / 背板
    const SID = [0xf3e7c9, 0xeee1c0, 0xf7edd4, 0xe9dbb8].map((c) => tintOf(c, 'wood')); // 壁板（颜色略有差异）
    const SID_JOINT = tintOf(0x9c8f70, 'wood');
    // 房子自己的随机数：每次打开都是同一栋房子（截图、回归可复现）
    let seedI = 20240611;
    const hrand = (a = 1, b) => { seedI = (seedI * 16807) % 2147483647; const r = seedI / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
    const hpick = (arr) => arr[Math.floor(hrand(arr.length))];

    /** 墙面局部坐标：原点 (ox, oy, oz)，法线 (nx, nz) 水平朝外；u 沿「从外面看过去的右手方向」，v 向上，n 朝外 */
    const wall = (ox, oy, oz, nx, nz) => {
      const rx = nz, rz = -nx, alongX = Math.abs(nx) > 0.5;
      return {
        nx, nz,
        at: (u, v, n) => [ox + rx * u + nx * n, oy + v, oz + rz * u + nz * n],
        /** 盒子：宽 w（沿 u）、高 h（沿 v）、厚 d（沿 n）；tilt 绕 u 轴转（正角度 = 外缘向下，用于百叶） */
        box(w, h, d, color, u, v, n, kind, tilt = 0) {
          const [x, y, z] = this.at(u, v, n);
          if (alongX) B.add(G.box, color, compose(x, y, z, 0, 0, -tilt * nx, d, h, w), kind);
          else B.add(G.box, color, compose(x, y, z, tilt * nz, 0, 0, w, h, d), kind);
        },
      };
    };

    /** 横向木壁板：alongX = 墙面法线沿 ±x（否则沿 ±z），plane 为墙面位置，s = ±1 为法线方向，a0..a1 为板的长度范围；
     *  holes 为洞口 [a0, a1, y0, y1]（须与板行对齐）：整行落在洞口里的那一段不铺 */
    const siding = (alongX, plane, a0, a1, y0, y1, s, holes = []) => {
      const n = Math.round((y1 - y0) / 0.3), bh = (y1 - y0) / n;
      for (let i = 0; i < n; i++) {
        const ya = y0 + i * bh;
        let segs = [[a0, a1]];
        for (const [h0, h1, hy0, hy1] of holes) {
          if (ya < hy0 - 1e-4 || ya + bh > hy1 + 1e-4) continue;
          const next = [];
          for (const [s0, s1] of segs) {
            if (h1 <= s0 || h0 >= s1) { next.push([s0, s1]); continue; }
            if (h0 > s0) next.push([s0, h0]);
            if (h1 < s1) next.push([h1, s1]);
          }
          segs = next;
        }
        for (const [s0, s1] of segs) {
          const len = s1 - s0;
          if (len < 0.06) continue;
          const mid = (s0 + s1) / 2, col = hpick(SID);
          if (alongX) B.add(G.box, col, compose(plane + s * 0.045, ya + bh / 2, mid, 0, 0, s * 0.09, 0.07, bh * 1.06, len), 'siding');
          else B.add(G.box, col, compose(mid, ya + bh / 2, plane + s * 0.045, -s * 0.09, 0, 0, len, bh * 1.06, 0.07), 'siding');
          // 对接缝：长板上每隔几米一道，位置错开
          const nj = Math.floor(len / 5);
          for (let j = 0; j < nj; j++) {
            const a = s0 + (j + 0.5 + hrand(-0.3, 0.3)) * len / nj;
            if (alongX) B.add(G.box, SID_JOINT, compose(plane + s * 0.082, ya + bh / 2, a, 0, 0, s * 0.09, 0.004, bh * 1.02, 0.014), 'siding');
            else B.add(G.box, SID_JOINT, compose(a, ya + bh / 2, plane + s * 0.082, -s * 0.09, 0, 0, 0.014, bh * 1.02, 0.004), 'siding');
          }
        }
      }
    };

    /** 一扇完整的窗。F：墙面局部坐标（原点 = 洞口中心，n = 0 为墙面）；w × h：洞口尺寸；
     *  o：cols / rows 窗格数，shut 百叶窗，box 窗台花箱，cw / cd 贴脸宽与厚，plain 简式贴脸（老虎窗），room 房间尺寸，kind 玻璃类型 */
    const windowAt = (F, w, h, o = {}) => {
      const hw = w / 2, hh = h / 2, cols = o.cols || 4, rows = o.rows || 4, cw = o.cw || 0.17, cd = o.cd || 0.2, G0 = 0.05;
      const room = o.room || [0.9, 0.55, 0.75, 3.4];
      const [gx, gy, gz] = F.at(0, 0, G0);
      houseGlass.quad(gx, gy, gz, F.nx, F.nz, w, h, { side: room[0], up: room[1], down: room[2], depth: room[3], seed: hrand(), cols, rows, kind: o.kind || 0 });
      // 窗扇框 + 上下窗扇的碰头
      const sw = 0.07;
      F.box(w, sw, 0.05, TRIM, 0, hh - sw / 2, G0 + 0.025); F.box(w, sw, 0.05, TRIM, 0, -hh + sw / 2, G0 + 0.025);
      F.box(sw, h - sw * 2, 0.05, TRIM, -hw + sw / 2, 0, G0 + 0.025); F.box(sw, h - sw * 2, 0.05, TRIM, hw - sw / 2, 0, G0 + 0.025);
      if (rows > 1) F.box(w - sw * 2, 0.075, 0.075, TRIM, 0, 0, G0 + 0.04);
      // 窗棂
      for (let i = 1; i < cols; i++) { const u = -hw + (w * i) / cols; if (Math.abs(u) > 0.02) F.box(0.035, h - sw * 2, 0.04, TRIM, u, 0, G0 + 0.03); }
      for (let j = 1; j < rows; j++) { const v = -hh + (h * j) / rows; if (Math.abs(v) > 0.02) F.box(w - sw * 2, 0.035, 0.04, TRIM, 0, v, G0 + 0.03); }
      // 贴脸：两侧 + 顶部（压顶下带一排齿饰）+ 窗台 + 披水板
      const c0 = 0.02, headH = o.plain ? 0.12 : 0.2, headW = w + cw * 2 + (o.plain ? 0.04 : 0.1);
      F.box(cw, h, cd - c0, TRIM, -hw - cw / 2, 0, (cd + c0) / 2); F.box(cw, h, cd - c0, TRIM, hw + cw / 2, 0, (cd + c0) / 2);
      F.box(headW, headH, cd - c0 + 0.01, TRIM, 0, hh + headH / 2, (cd + c0) / 2);
      if (!o.plain) {
        F.box(headW + 0.14, 0.06, cd + 0.09, TRIM, 0, hh + headH + 0.03, (cd + 0.09) / 2 + 0.01);
        const dn = Math.round(headW / 0.17), dw = headW / dn;
        for (let i = 0; i < dn; i++) F.box(0.075, 0.07, 0.06, TRIM, -headW / 2 + (i + 0.5) * dw, hh + headH - 0.035, cd + 0.03);
      }
      F.box(w + cw * 2 + 0.12, 0.08, cd + 0.07, TRIM, 0, -hh - 0.04, (cd + 0.07) / 2);
      F.box(w + cw * 2 - 0.02, 0.13, cd - 0.05, TRIM, 0, -hh - 0.145, (cd - 0.05) / 2 + 0.01);
      // 百叶窗：边框 + 上下两组斜百叶 + 背板 + 合页与风钩
      if (o.shut) {
        const sh = h + 0.1, swd = 0.56, sT = 0.055, n0 = 0.125, iw = swd - 0.15;
        for (const s of [-1, 1]) {
          const uc = s * (hw + cw + 0.04 + swd / 2);
          F.box(iw, sh - 0.1, 0.012, SHUT_D, uc, 0, n0 + 0.006);
          F.box(0.075, sh, sT, SHUT_A, uc - swd / 2 + 0.0375, 0, n0 + sT / 2); F.box(0.075, sh, sT, SHUT_A, uc + swd / 2 - 0.0375, 0, n0 + sT / 2);
          for (const [v, rh] of [[sh / 2 - 0.05, 0.1], [0, 0.09], [-sh / 2 + 0.05, 0.1]]) F.box(iw, rh, sT, SHUT_A, uc, v, n0 + sT / 2);
          for (const [v0, v1] of [[sh / 2 - 0.1, 0.045], [-0.045, -sh / 2 + 0.1]]) {
            const cnt = Math.round((v0 - v1) / 0.075);
            for (let i = 0; i < cnt; i++) F.box(iw, 0.014, 0.07, SHUT_B, uc, v0 - (i + 0.5) * (v0 - v1) / cnt, n0 + sT / 2, undefined, 0.75);
          }
          for (const v of [sh * 0.32, -sh * 0.32]) F.box(0.17, 0.035, 0.012, IRON, uc + s * (swd / 2 - 0.07), v, n0 + sT + 0.006);
          F.box(0.05, 0.09, 0.03, IRON, uc + s * (swd / 2 - 0.03), -sh / 2 + 0.06, n0 + sT + 0.015);
        }
      }
      // 窗台花箱：木箱 + 压顶 + 托架 + 花与垂藤
      if (o.box) {
        const by = -hh - 0.25, bn = 0.38;
        F.box(w + 0.36, 0.24, 0.34, T.woodLt, 0, by, bn, 'wood');
        F.box(w + 0.42, 0.04, 0.4, T.woodDk, 0, by + 0.13, bn, 'wood');
        for (const s of [-1, 1]) F.box(0.06, 0.2, 0.3, TRIM, s * (hw - 0.1), by - 0.2, 0.2);
        for (let i = 0; i < 9; i++) { const [x, y, z] = F.at(-hw + 0.05 + i * (w - 0.1) / 8, by + 0.2 + hrand(0.02, 0.1), bn + hrand(-0.08, 0.08)); sph(hrand(0.13, 0.17), hpick(FLOWER_COLORS), x, y, z, 1, 0.8, 1, undefined, true); }
        for (let i = 0; i < 12; i++) { const [x, y, z] = F.at(hrand(-hw, hw), by + 0.17, bn + hrand(-0.12, 0.1)); lump(hrand(0.1, 0.15), hpick(GREENS), x, y, z, 1, 0.7, 1, 'hedge', true); }
        for (let i = 0; i < 8; i++) { const [x, y, z] = F.at(hrand(-hw, hw), by - hrand(0.02, 0.22), bn + 0.19); sph(hrand(0.07, 0.1), hpick(GREENS), x, y, z, 1, 1.2, 1, 'hedge', true); }
      }
    };

    /** 侧翼的小门：带一扇小玻璃窗、两块凸芯板、贴脸与压顶 */
    const sideDoor = (F) => {
      F.box(0.96, 2.2, 0.05, T.woodDk, 0, 1.1, 0.145, 'wood');
      for (const [v, ph] of [[0.42, 0.5], [1.05, 0.46]]) { F.box(0.66, ph, 0.03, T.woodDk2, 0, v, 0.18, 'wood'); F.box(0.54, ph - 0.12, 0.02, T.woodDk, 0, v, 0.2, 'wood'); }
      const [gx, gy, gz] = F.at(0, 1.72, 0.186);
      houseGlass.quad(gx, gy, gz, F.nx, F.nz, 0.52, 0.52, { side: 0.7, up: 0.5, down: 1.4, depth: 3.0, seed: hrand(), cols: 2, rows: 2, kind: 2 });
      for (const [bw, bh, u, v] of [[0.6, 0.04, 0, 2.0], [0.6, 0.04, 0, 1.44], [0.04, 0.6, -0.28, 1.72], [0.04, 0.6, 0.28, 1.72]]) F.box(bw, bh, 0.05, TRIM, u, v, 0.195);
      F.box(0.03, 0.56, 0.035, TRIM, 0, 1.72, 0.2); F.box(0.56, 0.03, 0.035, TRIM, 0, 1.72, 0.2);
      for (const s of [-1, 1]) F.box(0.13, 2.3, 0.2, TRIM, s * 0.545, 1.15, 0.12);
      F.box(1.3, 0.15, 0.22, TRIM, 0, 2.33, 0.12);
      F.box(1.42, 0.05, 0.3, TRIM, 0, 2.43, 0.16);
      const [kx, ky, kz] = F.at(0.36, 1.2, 0.21); sph(0.04, BRASS, kx, ky, kz, 1, 1, 1, undefined, true);
    };

    // 正面墙的洞口（与壁板行对齐）：8 扇窗 + 门厅
    const FRONT_WIN = [-9.5, -4.5, 4.5, 9.5];
    const holesFront = [[-1.18, 1.18, 0.5, 3.2]];
    for (const z of FRONT_WIN) holesFront.push([z - 0.9, z + 0.9, 1.1, 2.9], [z - 0.9, z + 0.9, 4.7, 6.5]);
    // 主体：墙芯 + 石基 + 三面壁板
    box(12, h, 26, SID[1], -40, h / 2, 0, 0, 'siding');
    box(12.2, 0.5, 26.2, T.stone, -40, 0.25, 0, 0, 'stone');
    siding(true, x1, -13, 13, 0.5, h, 1, holesFront);
    siding(false, 13, -46, -34, 0.5, h, 1);
    siding(false, -13, -46, -34, 0.5, h, -1);
    for (const s of [-1, 1]) {
      box(0.24, h - 0.5, 0.24, TRIM, x1 + 0.06, 0.5 + (h - 0.5) / 2, s * 13); // 转角板
      box(0.3, 0.12, 0.3, TRIM, x1 + 0.06, 0.62, s * 13);
    }
    box(0.18, 0.16, 26.2, TRIM, x1 + 0.06, 0.58, 0); // 勒脚线
    box(0.2, 0.34, 26.2, TRIM, x1 + 0.06, h - 0.17, 0); // 檐下封檐板
    box(0.12, 0.2, 26.2, TRIM, x1 + 0.07, 4.3, 0); // 层间腰线
    box(0.16, 0.05, 26.2, TRIM, x1 + 0.08, 4.425, 0);
    // 屋顶：40° 坡度、檐口外挑 0.9 米；深色屋面板上铺黑色大块瓦片
    const slope = Math.atan2(5.79, 6.9), sl = Math.hypot(5.79, 6.9), cs = Math.cos(slope), sn = Math.sin(slope);
    const DECK = 0x5a2a1e; // 屋面板（只在瓦缝里露出）
    const SHINGLE = [0xe07a30, 0xd0542c, 0xc4462c, 0xe88c38, 0xb0402c, 0x963a2c, 0xd9662e]; // 赤陶红橙大瓦（逐块从亮橙到深红褐变化）
    const _bx = new THREE.Vector3(), _by = new THREE.Vector3(), _bz = new THREE.Vector3(), _bc = new THREE.Vector3(), _bs = new THREE.Vector3(), _bm = new THREE.Matrix4();
    /** 在一块坡屋面上铺瓦：沿 down 方向一行行错缝叠压，每块瓦的下缘翘起压在下一行上。O 为屋面板中心，lift 为板面到瓦面的高度 */
    const shingles = (O, down, n, across, L, Wd, lift, rowH = 1.0, tileW = 1.5) => {
      const rows = Math.max(1, Math.round(L / rowH)), rh = L / rows;
      const cols = Math.max(1, Math.round(Wd / tileW)), tw = Wd / cols;
      const ca = Math.cos(0.12), sa = Math.sin(0.12);
      for (let r = 0; r < rows; r++) {
        const off = (r % 2) * 0.5; // 错缝
        for (let c = -1; c <= cols; c++) {
          const v0 = Math.max(-Wd / 2, (c + off) * tw - Wd / 2), v1 = Math.min(Wd / 2, (c + off + 1) * tw - Wd / 2);
          if (v1 - v0 < 0.2) continue;
          _bx.copy(down).multiplyScalar(ca).addScaledVector(n, sa); // 瓦片长边：下缘翘起
          _by.copy(n).multiplyScalar(ca).addScaledVector(down, -sa);
          _bc.copy(O).addScaledVector(down, -L / 2 + (r + 0.42) * rh).addScaledVector(across, (v0 + v1) / 2).addScaledVector(n, lift);
          _bm.makeBasis(_bx, _by, _bz.copy(across)).scale(_bs.set(rh * 1.32, 0.09, v1 - v0 - 0.04)).setPosition(_bc);
          B.add(G.box, pick(SHINGLE), _bm, 'tile');
        }
      }
    };
    B.add(G.box, DECK, compose(-36.55, 10.44, 0, 0, 0, -slope, sl, 0.4, 26.3));
    B.add(G.box, DECK, compose(-43.45, 10.44, 0, 0, 0, slope, sl, 0.4, 26.3));
    shingles(new THREE.Vector3(-36.55, 10.44, 0), new THREE.Vector3(cs, -sn, 0), new THREE.Vector3(sn, cs, 0), new THREE.Vector3(0, 0, 1), sl, 26.3, 0.26);
    shingles(new THREE.Vector3(-43.45, 10.44, 0), new THREE.Vector3(-cs, -sn, 0), new THREE.Vector3(-sn, cs, 0), new THREE.Vector3(0, 0, -1), sl, 26.3, 0.26);
    box(1.0, 0.45, 26.5, 0x9a3c28, -40, 13.62, 0); // 屋脊
    box(0.14, 0.34, 26.5, TRIM, -33.06, 7.5, 0); // 前檐封檐板
    // 山墙：横向壁板（越往上越窄，圆窗处断开）+ 腰线 + 博风板与鱼鳞挂落 + 圆窗 + 三角桁架
    for (const s of [-1, 1]) {
      B.add(triGeo(12.4, 5.15), SID[0], compose(-40, h, s * 13.02, 0, s > 0 ? 0 : Math.PI, 0), 'siding');
      const gn = 17, gbh = 5.15 / gn;
      for (let i = 0; i < gn; i++) {
        const ya = h + i * gbh, half = 6.2 * (1 - (i + 1) * gbh / 5.15) - 0.1;
        for (const [a0, a1] of i >= 5 && i <= 9 ? [[-half, -0.62], [0.62, half]] : [[-half, half]]) {
          if (a1 - a0 < 0.1) continue;
          B.add(G.box, hpick(SID), compose(-40 + (a0 + a1) / 2, ya + gbh / 2, s * 13.065, -s * 0.09, 0, 0, a1 - a0, gbh * 1.06, 0.07), 'siding');
        }
      }
      box(12.3, 0.22, 0.12, TRIM, -40, h + 0.02, s * 13.1);
      // 博风板盖在屋面端头外侧（不被檐口遮住）
      B.add(G.box, TRIM, compose(-36.55, 10.44, s * 13.21, 0, 0, -slope, 9.2, 0.46, 0.12));
      B.add(G.box, TRIM, compose(-43.45, 10.44, s * 13.21, 0, 0, slope, 9.2, 0.46, 0.12));
      for (const [cx, dir] of [[-36.55, 1], [-43.45, -1]]) {
        for (let t = -4.2; t <= 4.21; t += 0.3) cyl(0.1, 0.1, 0.1, TRIM, cx + cs * dir * t - sn * dir * 0.31, 10.44 - sn * t - cs * 0.31, s * 13.2, Math.PI / 2, 0, 0, 10);
      }
      // 圆窗：圆环窗框 + 玻璃（阁楼：十字窗棂 + 内圈）+ 窗棂
      B.add(torusGeo(0.74, 0.11, TAU, 32), TRIM, compose(-40, 10.2, s * 13.13));
      houseGlass.disc(-40, 10.2, s * 13.09, 0, s, 0.66, { side: 0.9, up: 0.5, down: 0.9, depth: 3.0, seed: hrand(), cols: 8, rows: 1, kind: 1 });
      box(1.34, 0.05, 0.05, TRIM, -40, 10.2, s * 13.125); box(0.05, 1.34, 0.05, TRIM, -40, 10.2, s * 13.125);
      B.add(torusGeo(0.33, 0.028, TAU, 24), TRIM, compose(-40, 10.2, s * 13.125));
      // 山墙三角桁架：系梁 + 中柱 + 两根斜撑
      box(3.2, 0.16, 0.1, TRIM, -40, 11.78, s * 13.14);
      box(0.14, 1.15, 0.1, TRIM, -40, 12.43, s * 13.14);
      for (const e of [-1, 1]) B.add(G.box, TRIM, compose(-40 + e * 0.62, 12.2, s * 13.14, 0, 0, -e * 0.52, 1.45, 0.1, 0.1));
    }
    // 老虎窗（正面屋顶两扇）：墙体与小屋面保持原样，窗换成完整的窗
    for (const z of [-7.2, 7.2]) {
      box(1.7, 1.75, 2.2, SID[1], -36.3, 10.5, z, 0, 'siding');
      B.add(triGeo(2.2, 0.92), SID[0], compose(-35.44, 11.37, z, 0, Math.PI / 2, 0), 'siding');
      for (const s of [-1, 1]) {
        B.add(G.box, DECK, compose(-36.2, 11.95, z + s * 0.72, s * 0.62, 0, 0, 2.1, 0.16, 1.85));
        shingles(new THREE.Vector3(-36.2, 11.95, z + s * 0.72), new THREE.Vector3(0, -Math.sin(0.62), s * Math.cos(0.62)), new THREE.Vector3(0, Math.cos(0.62), s * Math.sin(0.62)), new THREE.Vector3(-s, 0, 0), 1.85, 2.1, 0.13, 0.92, 1.05);
        box(0.12, 1.75, 0.12, TRIM, -35.42, 10.5, z + s * 1.1);
      }
      windowAt(wall(-35.45, 10.75, z, 1, 0), 1.1, 0.9, { cols: 2, rows: 2, cw: 0.11, cd: 0.13, plain: true, room: [0.5, 0.45, 0.5, 2.0], kind: 3 });
      cols.box(-36.3, z, 0.85, 1.1, 9.6, 11.6); // 老虎窗墙体：下半截埋在主屋面里
      cols.gable(-36.2, z, 1.05, 1.47, 11.6, 12.7, 0); // 老虎窗的小屋面（屋脊沿 x 轴，檐口 11.6 米、屋脊 12.7 米）
    }
    // 正面的窗：一楼带花箱，两层都有百叶窗
    for (const z of FRONT_WIN) {
      windowAt(wall(x1, 2.0, z, 1, 0), 1.8, 1.8, { shut: true, box: true });
      windowAt(wall(x1, 5.6, z, 1, 0), 1.8, 1.8, { shut: true });
    }
    // 正门：六芯板木门 + 两侧亮子 + 气窗 + 壁柱 + 檐部 + 门灯 + 盆栽
    {
      const D = wall(x1, 0, 0, 1, 0), WOOD = T.woodDk, PANEL = T.woodDk2, r0 = 0.045, st = 0.13, fr = 0.085;
      D.box(1.3, 0.05, 0.22, T.stone, 0, 0.585, 0.11, 'stone'); // 门槛
      D.box(1.3, 2.06, 0.04, WOOD, 0, 1.59, r0, 'wood'); // 门扇底板
      for (const s of [-1, 1]) D.box(st, 2.06, fr, WOOD, s * (0.65 - st / 2), 1.59, r0 + 0.02 + fr / 2, 'wood'); // 边梃
      for (const [v, rh] of [[2.55, 0.14], [2.08, 0.1], [1.55, 0.2], [0.68, 0.24]]) D.box(1.3 - st * 2, rh, fr, WOOD, 0, v, r0 + 0.02 + fr / 2, 'wood'); // 横档
      D.box(0.11, 1.68, fr, WOOD, 0, 1.64, r0 + 0.02 + fr / 2, 'wood'); // 中梃
      for (const s of [-1, 1]) for (const [v0, v1] of [[2.13, 2.48], [1.65, 2.03], [0.8, 1.45]]) { // 六块芯板：外圈斜边 + 中间凸起
        const pw = 0.65 - st - 0.055, ph = v1 - v0, uc = s * (0.055 + pw / 2), vc = (v0 + v1) / 2;
        D.box(pw, ph, 0.03, PANEL, uc, vc, 0.075, 'wood');
        D.box(pw - 0.1, ph - 0.1, 0.02, WOOD, uc, vc, 0.098, 'wood');
      }
      D.box(0.07, 0.22, 0.012, BRASS, 0.56, 1.52, 0.156); // 锁面板、球形把手、投信口、踢脚板
      { const [x, y, z] = D.at(0.56, 1.5, 0.2); sph(0.045, BRASS, x, y, z, 1, 1, 1, undefined, true); }
      D.box(0.3, 0.06, 0.012, BRASS, 0, 1.55, 0.156);
      D.box(1.0, 0.18, 0.008, BRASS, 0, 0.7, 0.155);
      for (const s of [-1, 1]) {
        D.box(0.1, 2.42, 0.18, TRIM, s * 0.7, 1.77, 0.11); // 门框立梃
        D.box(0.1, 2.42, 0.18, TRIM, s * 1.19, 1.77, 0.11); // 亮子外框
        D.box(0.44, 0.06, 0.2, TRIM, s * 0.945, 0.59, 0.1); // 亮子窗台
        const [sx, sy, sz] = D.at(s * 0.945, 1.8, 0.05);
        houseGlass.quad(sx, sy, sz, 1, 0, 0.39, 2.36, { side: 0.5, up: 0.6, down: 0.3, depth: 3.6, seed: hrand(), cols: 1, rows: 6, kind: 2 });
        for (let j = 1; j < 6; j++) D.box(0.39, 0.035, 0.04, TRIM, s * 0.945, 0.62 + 2.36 * j / 6, 0.08);
      }
      D.box(1.3, 0.12, 0.18, TRIM, 0, 2.68, 0.11); // 门楣
      D.box(2.28, 0.07, 0.18, TRIM, 0, 3.015, 0.11); // 气窗上框
      const [tx, ty, tz] = D.at(0, 2.86, 0.05);
      houseGlass.quad(tx, ty, tz, 1, 0, 1.3, 0.24, { side: 0.9, up: 0.5, down: 2.2, depth: 3.6, seed: hrand(), cols: 4, rows: 1, kind: 2 });
      for (let i = 1; i < 4; i++) D.box(0.035, 0.24, 0.04, TRIM, -0.65 + 1.3 * i / 4, 2.86, 0.08);
      for (const s of [-1, 1]) { // 壁柱
        D.box(0.22, 2.5, 0.22, TRIM, s * 1.33, 1.8, 0.13);
        D.box(0.28, 0.2, 0.28, TRIM, s * 1.33, 0.66, 0.15);
        D.box(0.28, 0.12, 0.28, TRIM, s * 1.33, 2.99, 0.15);
      }
      D.box(3.0, 0.1, 0.26, TRIM, 0, 3.1, 0.14); // 额枋
      D.box(2.9, 0.14, 0.22, TRIM, 0, 3.22, 0.12); // 檐壁
      D.box(3.16, 0.07, 0.36, TRIM, 0, 3.325, 0.19); // 檐口
      D.box(3.24, 0.05, 0.42, TRIM, 0, 3.385, 0.22);
      for (const s of [-1, 1]) { // 门灯
        const u = s * 2.2;
        D.box(0.14, 0.24, 0.03, IRON, u, 2.52, 0.13);
        D.box(0.035, 0.035, 0.24, IRON, u, 2.6, 0.25);
        D.box(0.24, 0.045, 0.24, IRON, u, 2.55, 0.36);
        D.box(0.16, 0.24, 0.16, 0xfff0b0, u, 2.41, 0.36, 'glow');
        D.box(0.2, 0.035, 0.2, IRON, u, 2.275, 0.36);
        for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) D.box(0.018, 0.24, 0.018, IRON, u + a * 0.085, 2.41, 0.36 + b * 0.085);
        cyl(0.3, 0.22, 0.5, T.terra, -33.4, 0.81, s * 1.8, 0, 0, 0, 10, 'brick'); // 盆栽
        cyl(0.33, 0.33, 0.06, T.terraDk, -33.4, 1.05, s * 1.8, 0, 0, 0, 10, 'brick');
        lump(0.4, GREENS[0], -33.4, 1.36, s * 1.8, 1, 0.95, 1, 'hedge', true);
        for (let i = 0; i < 6; i++) { const a = i / 6 * TAU; sph(0.09, hpick(FLOWER_COLORS), -33.4 + Math.cos(a) * 0.3, 1.5 + hrand(0, 0.15), s * 1.8 + Math.sin(a) * 0.3, 1, 1, 1, undefined, true); }
      }
      box(0.9, 0.03, 1.5, 0xe6c860, -33.3, 0.575, 0); // 门垫
      box(0.66, 0.032, 1.26, 0xb5482e, -33.3, 0.577, 0);
    }
    // 烟囱：加高的红砖烟囱 + 浅色石帽
    box(1.4, 8.2, 1.4, T.terra, -42.5, 13.7, -6, 0, 'brick');
    box(1.6, 0.3, 1.6, T.terraDk, -42.5, 17.95, -6, 0, 'brick');
    box(1.9, 0.4, 1.9, T.stoneLt, -42.5, 18.3, -6, 0, 'stone');
    cols.box(-42.5, -6, 0.7, 0.7, 9.6, 17.8); // 烟囱身：下半截埋在屋顶里
    cols.box(-42.5, -6, 0.95, 0.95, 17.8, 18.5); // 烟囱帽（比烟囱身宽一圈）
    // 南北两侧的披屋（侧翼）：木壁板 + 木瓦单坡顶（屋面保持原样）+ 带百叶窗的窗 + 侧门
    for (const s of [-1, 1]) {
      const zc = s * 17.2, tp = Math.atan2(1.9, 8.9), sl2 = Math.hypot(1.9, 8.9);
      const wy0 = 0.4, wy1 = 4.4, wbh = (wy1 - wy0) / 13, wv0 = wy0 + 4 * wbh, wv1 = wy0 + 9 * wbh, wyc = (wv0 + wv1) / 2;
      const wz = zc + s * 1.6, dz = zc - s * 1.7;
      box(8.4, 4.4, 8.4, SID[1], -39.2, 2.2, zc, 0, 'siding');
      box(8.6, 0.4, 8.6, T.stone, -39.2, 0.2, zc, 0, 'stone');
      siding(true, -35, zc - 4.2, zc + 4.2, wy0, wy1, 1, [[wz - 0.75, wz + 0.75, wv0, wv1]]);
      siding(false, zc + s * 4.2, -43.4, -35, wy0, wy1, s, [[-39.95, -38.45, wv0, wv1]]);
      B.add(G.box, DECK, compose(-39.2, 5.5, zc, s * tp, 0, 0, 9.0, 0.3, sl2));
      shingles(new THREE.Vector3(-39.2, 5.5, zc), new THREE.Vector3(0, -Math.sin(tp), s * Math.cos(tp)), new THREE.Vector3(0, Math.cos(tp), s * Math.sin(tp)), new THREE.Vector3(-s, 0, 0), sl2, 9.0, 0.21);
      box(9.0, 0.14, 0.3, TRIM, -39.2, 4.5, zc + s * 4.35);
      for (const e of [-1, 1]) box(0.2, 4.0, 0.2, TRIM, -34.95, 2.4, zc + e * 4.2);
      windowAt(wall(-35, wyc, wz, 1, 0), 1.5, wv1 - wv0, { cols: 2, rows: 2, shut: true });
      windowAt(wall(-39.2, wyc, zc + s * 4.2, 0, s), 1.5, wv1 - wv0, { cols: 2, rows: 2, shut: true });
      sideDoor(wall(-35, 0.4, dz, 1, 0));
      cols.box(-39.2, zc, 4.2, 4.2, 0, 4.81); // 墙体 + 屋面最低处（外侧檐口 4.81 米）
      // 单坡顶：外侧檐口 4.81 米，靠主屋一侧 6.71 米。人字顶的屋脊放在靠主屋的高处（z = zc − s·4.45），
      // 朝主屋那一坡整个藏在主屋的碰撞盒里，外面只看得到朝外的那一坡
      cols.gable(-39.2, zc - s * 4.45, 4.5, 8.9, 4.81, 6.71, 0);
    }
    // 门廊：逐块木板铺的地板 + 白色封边 + 竖板裙边 + 方柱（柱础 / 柱身凸板 / 柱头）+ 檐梁 + 井字梁顶棚 + 吊灯
    box(3.94, 0.52, 13.94, T.woodDk2, -32, 0.26, 0, 0, 'wood'); // 地板下的深色基层（板缝里露出）
    const DECK_C = [T.woodDk, T.woodDk, T.woodLt, tintOf(0x9a6a36, 'wood')];
    const nb = 96, bw = 14 / nb;
    for (let i = 0; i < nb; i++) box(4.0, 0.04, bw - 0.008, hpick(DECK_C), -32, 0.54, -7 + (i + 0.5) * bw, 0, 'wood');
    for (const s of [-1, 1]) {
      box(0.05, 0.2, 4.06, TRIM, -29.975, 0.46, s * 5.0);
      box(4.0, 0.2, 0.05, TRIM, -32, 0.46, s * 7.025);
      for (let i = 0; i < 30; i++) {
        box(0.02, 0.36, 0.11, TRIM, -29.99, 0.18, s * (3.07 + (i + 0.5) * 3.93 / 30));
        box(0.11, 0.36, 0.02, TRIM, -33.95 + (i + 0.5) * 3.95 / 30, 0.18, s * 7.01);
      }
    }
    box(0.6, 0.36, 5.96, T.woodDk2, -29.7, 0.18, 0, 0, 'wood'); box(0.6, 0.16, 5.96, T.woodDk2, -29.1, 0.08, 0, 0, 'wood'); // 台阶基层
    box(0.66, 0.04, 6.0, T.woodDk, -29.69, 0.38, 0, 0, 'wood'); box(0.66, 0.04, 6.0, T.woodDk, -29.09, 0.18, 0, 0, 'wood'); // 踏板（带突缘）
    box(0.02, 0.2, 5.96, TRIM, -29.39, 0.28, 0); box(0.02, 0.2, 5.96, TRIM, -28.79, 0.1, 0); box(0.02, 0.18, 5.96, TRIM, -29.99, 0.47, 0); // 踢面
    for (const s of [-1, 1]) B.add(G.box, TRIM, compose(-29.42, 0.24, s * 3.0, 0, 0, -0.3046, 1.3, 0.26, 0.06)); // 斜梁
    cols.box(-29.7, 0, 0.3, 3, 0, 0.4);
    cols.box(-29.1, 0, 0.3, 3, 0, 0.2);
    cols.box(-32, 0, 2, 7, 0, 0.6);
    for (const z of [-6.6, -3.4, 3.4, 6.6]) {
      box(0.44, 0.16, 0.44, TRIM, -30.25, 0.64, z); // 柱础
      box(0.34, 0.06, 0.34, TRIM, -30.25, 0.75, z);
      box(0.26, 2.34, 0.26, TRIM, -30.25, 1.95, z); // 柱身
      for (const [dx, dz, w, d] of [[0.135, 0, 0.012, 0.15], [-0.135, 0, 0.012, 0.15], [0, 0.135, 0.15, 0.012], [0, -0.135, 0.15, 0.012]]) box(w, 2.0, d, TRIM_D, -30.25 + dx, 1.95, z + dz);
      box(0.3, 0.05, 0.3, TRIM, -30.25, 3.145, z); // 柱颈
      box(0.4, 0.1, 0.4, TRIM, -30.25, 3.22, z); // 柱头
      cols.cyl(-30.25, z, 0.17, 0.6, 3.5);
    }
    box(0.3, 0.19, 14.3, TRIM, -30.25, 3.355, 0); // 檐梁
    box(4.8, 0.05, 15, 0xd9cfb8, -31.9, 3.475, 0); // 顶棚基层（板缝里露出）
    const cb = 100, cw2 = 15 / cb;
    for (let i = 0; i < cb; i++) box(4.7, 0.03, cw2 - 0.008, hpick([0xf2ead8, 0xf2ead8, 0xece2cc]), -31.9, 3.44, -7.5 + (i + 0.5) * cw2);
    for (const z of [-5.0, -1.75, 1.75, 5.0]) box(4.2, 0.12, 0.14, TRIM, -32.1, 3.37, z); // 井字梁
    box(0.02, 0.3, 0.02, IRON, -31.6, 3.28, 0); // 吊灯
    box(0.22, 0.04, 0.22, IRON, -31.6, 3.11, 0);
    box(0.16, 0.22, 0.16, 0xfff0b0, -31.6, 2.98, 0, 0, 'glow');
    box(0.18, 0.03, 0.18, IRON, -31.6, 2.855, 0);
    for (const [a, b] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) box(0.018, 0.22, 0.018, IRON, -31.6 + a * 0.085, 2.98, b * 0.085);
    // 门廊顶：屋面板与瓦片保持原样
    box(4.8, 0.28, 15, DECK, -31.9, 3.64, 0);
    shingles(new THREE.Vector3(-31.9, 3.64, 0), new THREE.Vector3(1, 0, 0), new THREE.Vector3(0, 1, 0), new THREE.Vector3(0, 0, 1), 4.8, 15, 0.2, 0.96, 1.5);
    box(0.14, 0.3, 15.2, TRIM, -29.5, 3.6, 0); // 门廊封檐板
    // 门廊顶（第一层屋檐）：实心平顶板，底面 3.5 米、顶面 3.9 米——能挡子弹、能站上去；门廊里起跳会被顶回来
    cols.gable(-31.75, 0, 2.25, 7.5, 3.5, 3.9, 0, { flat: true });
    // 栏杆：扶手 + 下横档 + 栏杆柱；正面中间留出下台阶的缺口，两端是方柱
    const rail = (x, z, len, along, e0 = 0.15, e1 = 0.15) => {
      box(along ? 0.1 : len, 0.06, along ? len : 0.1, TRIM, x, 1.44, z);
      box(along ? 0.07 : len, 0.05, along ? len : 0.07, TRIM, x, 0.74, z);
      const n = Math.max(1, Math.round((len - e0 - e1) / 0.145));
      for (let i = 0; i <= n; i++) { const o = -len / 2 + e0 + i * (len - e0 - e1) / n; box(0.045, 0.645, 0.045, TRIM, x + (along ? 0 : o), 1.0875, z + (along ? o : 0)); }
    };
    for (const s of [-1, 1]) {
      box(0.2, 0.96, 0.2, TRIM, -30.25, 1.04, s * 6.87); // 转角小柱
      box(0.26, 0.05, 0.26, TRIM, -30.25, 1.545, s * 6.87);
      sph(0.085, TRIM, -30.25, 1.64, s * 6.87, 1, 1, 1, undefined, true);
      rail(-32.075, s * 6.87, 3.65, false, 0.06, 0.1);
      rail(-30.25, s * 5.0, 3.2, true);
      cols.box(-32, s * 7, 2, 0.08, 0.6, 1.5, 0, { shoot: false, sight: false });
      cols.box(-30.25, s * 5, 0.08, 1.6, 0.6, 1.5, 0, { shoot: false, sight: false });
    }
    // 檐沟与落水管（主屋檐 + 门廊檐）
    const gutter = (x, y, z0, z1, r) => {
      cyl(r, r, z1 - z0, TRIM, x, y, (z0 + z1) / 2, Math.PI / 2, 0, 0, 10);
      cyl(r * 0.74, r * 0.74, z1 - z0 + 0.01, 0x4b4238, x, y + r * 0.42, (z0 + z1) / 2, Math.PI / 2, 0, 0, 8); // 沟内的暗面
      const n = Math.round((z1 - z0) / 1.3);
      for (let i = 0; i <= n; i++) box(0.05, 0.05, 0.04, IRON, x - r * 0.95, y - r * 0.25, z0 + (z1 - z0) * i / n);
    };
    const downspout = (xTop, yTop, z, xWall, yBot, splash) => {
      const dy = -0.12, dx = xWall - xTop, y1 = yTop + dy - 0.06;
      B.add(cylGeo(0.05, 0.05, 8), TRIM, compose((xTop + xWall) / 2, yTop + dy / 2 - 0.06, z, 0, 0, Math.atan2(-dx, dy), 1, Math.hypot(dx, dy), 1));
      cyl(0.05, 0.05, y1 - yBot, TRIM, xWall, (y1 + yBot) / 2, z, 0, 0, 0, 8);
      for (let y = yBot + 0.5; y < y1 - 0.3; y += 1.6) box(0.13, 0.05, 0.13, TRIM_D, xWall, y, z); // 管箍
      if (splash) {
        B.add(cylGeo(0.05, 0.05, 8), TRIM, compose(xWall + 0.12, yBot + 0.02, z, 0, 0, 1.0, 1, 0.3, 1)); // 出水弯头
        box(0.5, 0.07, 0.3, T.stone, xWall + 0.5, 0.035, z, 0, 'stone'); // 散水石
      }
    };
    gutter(-32.93, 7.42, -13.25, 13.25, 0.11);
    gutter(-29.36, 3.52, -7.65, 7.65, 0.09);
    for (const s of [-1, 1]) {
      downspout(-32.93, 7.42, s * 12.5, x1 + 0.2, 0.22, true);
      downspout(-29.36, 3.52, s * 6.6, -30.06, 0.62, false);
    }
    // 风向标：屋脊上的向日葵（箭头指向风向，W.update 里随风缓慢摆动）
    {
      const vane = new THREE.Group();
      vane.position.set(-40, 13.84, 2.4);
      root.add(vane);
      const pole = new Part(vane);
      pole.cyl(0.03, 0.03, 1.05, IRON, 0, 0.525, 0, 0, 0, 0, 6);
      pole.sph(0.075, BRASS, 0, 1.1, 0);
      for (let i = 0; i < 4; i++) { const a = i * Math.PI / 2; pole.box(0.46, 0.024, 0.024, IRON, Math.cos(a) * 0.23, 0.6, Math.sin(a) * 0.23, 0, -a, 0); }
      pole.build(MAT.lit);
      const head = new Part(vane, 0, 0.9, 0);
      head.box(1.0, 0.03, 0.03, IRON, 0, 0, 0);
      head.cone(0.075, 0.22, BRASS, 0.58, 0, 0, 0, 0, -Math.PI / 2, 8);
      head.box(0.3, 0.24, 0.02, 0xc0503c, -0.45, 0, 0);
      head.cyl(0.025, 0.025, 0.26, IRON, 0, 0.14, 0, 0, 0, 0, 6);
      head.cyl(0.17, 0.17, 0.04, 0x6b4423, 0, 0.42, 0, Math.PI / 2, 0, 0, 14);
      for (let i = 0; i < 12; i++) { const a = i / 12 * TAU; head.cone(0.05, 0.16, 0xffc61a, Math.cos(a) * 0.25, 0.42 + Math.sin(a) * 0.25, 0, 0, 0, a - Math.PI / 2, 6); }
      head.build(MAT.lit);
      W.vane = head.group;
    }
    cols.box(-40, 0, 6, 13, 0, 8); // 墙体到 8 米；上面的阁楼与屋顶由下面的人字顶负责
    // 主屋顶：前后两坡，屋脊沿 z 轴。檐口（外挑 0.9 米）7.95 米、屋脊 13.74 米——瓦面比屋面板中心面高约 0.4 米
    cols.gable(-40, 0, 13.15, 6.9, 7.95, 13.74, Math.PI / 2);
  }

  // 窗玻璃（见 glass.js）：所有窗户合成一个网格
  const GLASS_ENV_POS = new THREE.Vector3(-27, 3.2, 0); // 环境反射贴图的拍摄点：门廊正前方
  const glassMesh = new THREE.Mesh(houseGlass.build(), createGlassMaterial({
    sunDir, sunCol: GI_U.uSunCol.value, envPos: GLASS_ENV_POS, cloudCube,
    skyAmb: W.horizon ? W.horizon.clone().multiplyScalar(0.9) : new THREE.Color(0.42, 0.52, 0.7),
  }));
  glassMesh.userData.noReflect = true;
  root.add(glassMesh);
  const ghGlassMat = createGreenhouseGlassMaterial(glassMesh.material.uniforms, PV_U.uPvCol); // 温室的玻璃：与窗玻璃共用环境贴图、太阳、天光与昼夜
  W.glass = glassMesh;
  // ---------- 生命之树（正门小路两侧各一棵） ----------
  for (const TR of [W.tree, W.tree2]) {
    const { x, z, s: k } = TR;
    rootSoil(x, z, 1.25 * k, false, undefined, 2);
    cyl(0.85 * k, 1.25 * k, 5 * k, T.woodDk, x, 2.5 * k, z, 0, 0, 0, 12, 'bark');
    const canopy = [[0, 6.7, 0, 3.4], [-2.3, 6.0, 1.0, 2.3], [2.4, 6.1, -0.8, 2.4], [0.6, 6.0, 2.5, 2.2], [-0.8, 6.2, -2.5, 2.2], [0.2, 8.4, 0.2, 2.2]];
    canopy.forEach(([dx, y, dz, r], i) => lump(r * k, GREENS[i % GREENS.length], x + dx * k, y * k, z + dz * k, 1, 0.82, 1, 'hedge'));
    for (let i = 0; i < 9; i++) { // 外缘叶簇
      const a = rand(TAU), rr = rand(2.6, 4.0), y = rand(5.0, 7.6) - (rr - 2.6) * 0.4;
      lump(rand(0.5, 0.85) * k, pick([GREENS[1], GREENS[2], GREENS_L[0]]), x + Math.cos(a) * rr * k, y * k, z + Math.sin(a) * rr * k, 1, 0.8, 1, 'hedge', true);
    }
    AIR.push([x, z, 3.6 * k, 5.0 * k, 7]);

    for (let i = 0; i < 14; i++) {
      const a = rand(TAU), r = rand(1.6, 3.7), y = rand(4.7, 7.4);
      sph(0.2 * k, pick([0xffe066, 0xff9ad5, 0xa8f0ff]), x + Math.cos(a) * r * k, y * k, z + Math.sin(a) * r * k, 1, 1, 1, 'glow', true);
    }
    // 脚下不种花：树周围留空，不围花圈
    cols.cyl(x, z, TR.r, 0, TR.h);
  }

  // ---------- 喷泉 ----------
  // 三层水池 + 多层水景：中心高水柱、上层水盘边缘一圈抛物线水线、池边一圈向内的小水柱、
  // 上层水盘溢流、落水水花、水雾；水面带同心涟漪（着色器里按世界坐标扰动法线），反射天空。
  const FT = { jetY: 4.84, bowlR: 1.62, bowlY: 2.79, poolY: 0.86, rimR: 3.71, rimY: 1.14 }; // jetY：中心水柱的出水口（顶部尖嘴的嘴口）高度；rimR / rimY：池边小喷头的半径与喷口高度
  // 喷泉四周那圈花坛：草地 + 花 + 灌木（内半径藏在池底里、外半径到矮石沿、地面略高于红砖），几何体草叶也长进来，花从草丛的缝隙里探出来
  // y 不能取 0.05：「据点争夺」模式的据点圆盘（modes.js：半径 8 米、中心就在喷泉）正好铺在 0.05 米高，
  // 花坛地面和它共面会互相闪烁——圆盘是一整片扇形三角形，花坛地面会被它「咬」出几块灰色楔形。抬高到 0.09 米。
  const FT_BED = { r0: 3.95, r1: 5.3, y: 0.09 };
  const FT_FLOWERS = []; // 花坛里每朵花的位置 [x, z, 茎脚留空的半径]：草叶生成时在茎脚留出缝隙
  const MARBLE = tintOf(0xcfc8b8, 'asphalt'); // 大理石：和矮石沿同一张石材颗粒贴图、同一颜色（浅暖灰，没有砖缝）
  const FT_BRASS = 0xf1be40; // 喷泉的金铜色：偏金、偏亮（0xc99b3f 渲染出来发橄榄色）；池沿、水盘沿、喷头与顶部花瓣共用这一种金属材质
  const STONE_M = B.tiles.get('rock'); // 石材贴图每重复一次对应的米数：与合批里 'rock' 的密度一致
  /** 贴石材的圆柱 / 圆台（喷泉的池壁、中心柱、水盘底）：uv 沿柱面展开——绕一圈取整数次重复（首尾相接没有接缝），
   *  沿高度按同一密度铺贴，不被盒式投影拉长；上下底面按平面铺贴。slant 是斜面的实际长度（圆台侧面比它的高度长） */
  const stoneCyl = (rt, rb, h, y, seg, slant = h) => {
    const circ = TAU * (rt + rb) / 2, ru = Math.max(1, Math.round(circ / STONE_M)), rv = slant / STONE_M;
    const g = cylGeo(rt, rb, seg).clone(), uv = g.attributes.uv, p = g.attributes.position, n = g.attributes.normal;
    for (let i = 0; i < uv.count; i++) {
      if (Math.abs(n.getY(i)) > 0.98) uv.setXY(i, p.getX(i) / STONE_M, p.getZ(i) / STONE_M);
      else uv.setXY(i, uv.getX(i) * ru, uv.getY(i) * rv);
    }
    B.addUV(g, MARBLE, compose(0, y, 0, 0, 0, 0, 1, h, 1), 'rock');
  };
  /** 厚壁圆环（喷泉下层水池的池壁）：外壁 → 顶面 → 内壁连成一圈，一圈折线 [半径, 高度] 自下而上、再折回内侧。
   *  顶面的两个转角各多给一个点（离转角 3 厘米），法线只在转角附近过渡，池壁的受光才是直的；
   *  uv 沿柱面展开：绕一圈取整数次重复，沿折线的实际长度铺贴，密度和矮石沿一致 */
  const stoneRing = (profile, seg) => {
    const n = profile.length, len = [0], pts = profile.map(([r, y]) => new THREE.Vector2(r, y));
    for (let j = 1; j < n; j++) len.push(len[j - 1] + Math.hypot(profile[j][0] - profile[j - 1][0], profile[j][1] - profile[j - 1][1]));
    const g = new THREE.LatheGeometry(pts, seg), uv = g.attributes.uv;
    const ru = Math.max(1, Math.round(TAU * Math.max(...profile.map((p) => p[0])) / STONE_M));
    for (let i = 0; i < uv.count; i++) uv.setXY(i, uv.getX(i) * ru, len[i % n] / STONE_M);
    B.addUV(g, MARBLE, compose(0, 0, 0), 'rock');
  };
  {
    // 下层水池的池壁：外壁从地面起、顶面 0.97 米（蓝色池沿压在上面），内壁落到池底以下——石材露得高，池沿就能收窄
    stoneRing([[4.15, 0], [3.95, 0.94], [3.95, 0.97], [3.74, 0.97], [3.74, 0.94], [3.74, 0.70]], 40);
    // 池壁根部的接触阴影：墙脚被前面那圈草遮住，草在墙上投下一道软影——从花坛地面往上 40 厘米渐隐。
    // 单独一片贴在池壁外侧的半透明黑片（顶点色带透明度），不写深度；环境光遮蔽通道只算投影物体，地面不参与，
    // 墙脚与地面的交界处本来没有任何压暗
    {
      const H0 = FT_BED.y, H1 = 0.5, rAt = (y) => 4.15 - 0.2 * y / 0.94 + 0.004; // 与池壁外壁同斜度，抬高 4 毫米免得和池壁抢深度
      const g = new THREE.CylinderGeometry(rAt(H1), rAt(H0), H1 - H0, 40, 4, true);
      const p = g.attributes.position, col = new Float32Array(p.count * 4);
      for (let i = 0; i < p.count; i++) { const k = Math.max(0, 1 - (p.getY(i) + (H0 + H1) / 2 - H0) / (H1 - H0)); col[i * 4 + 3] = 0.5 * k * k; }
      g.setAttribute('color', new THREE.BufferAttribute(col, 4));
      const m = new THREE.Mesh(g, new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false }));
      m.position.y = (H0 + H1) / 2;
      root.add(m);
    }
    // 池底：同一套石材（没有瓷砖格），水面的焦散照旧
    const floorTex = texOf('asphalt', texAsphalt, 7.52 / STONE_M, 7.52 / STONE_M); // 圆面的 uv 把 7.52 米映射到 0..1，按石材的密度铺贴
    const fFloor = new THREE.Mesh(new THREE.CylinderGeometry(3.76, 3.76, 0.02, 28), causticMat(MARBLE, 0, floorTex, { ft: true }));
    fFloor.position.y = 0.735; fFloor.receiveShadow = true; root.add(fFloor);
    B.add(torusGeo(3.86, 0.15, TAU, 40), FT_BRASS, compose(0, 1.01, 0, Math.PI / 2, 0, 0), 'brass'); // 下层水池的金铜色池沿：收窄（管径 0.24 → 0.15），顶面高度不变
    stoneCyl(0.62, 0.86, 2.4, 1.2, 20);
    stoneCyl(1.7, 0.7, 0.45, 2.55, 28, 1.097);
    B.add(torusGeo(1.66, 0.1, TAU, 32), FT_BRASS, compose(0, 2.78, 0, Math.PI / 2, 0, 0), 'brass');
    stoneCyl(0.26, 0.36, 1.1, 3.3, 16);
    stoneCyl(0.72, 0.3, 0.3, 3.98, 20, 0.516);
    // 顶部尖嘴喷头：金铜色，底部略鼓、向上收成尖嘴（车削成形），中心水柱从嘴口喷出（FT.jetY = 嘴口高度）
    {
      const P = [[0.30, 4.13], [0.37, 4.34], [0.12, 4.62], [0.06, 4.84]], pts = [new THREE.Vector2(0, 4.13)];
      for (let k = 0; k <= 12; k++) { const t = k / 12, u = 1 - t; pts.push(new THREE.Vector2(u * u * u * P[0][0] + 3 * u * u * t * P[1][0] + 3 * u * t * t * P[2][0] + t * t * t * P[3][0], u * u * u * P[0][1] + 3 * u * u * t * P[1][1] + 3 * u * t * t * P[2][1] + t * t * t * P[3][1])); }
      pts.push(new THREE.Vector2(0, 4.84));
      B.add(new THREE.LatheGeometry(pts, 24), FT_BRASS, compose(0, 0, 0), 'brass');
    }
    // 顶部顶饰：六个花瓣围着尖嘴喷头，组成一朵金花。每个花瓣是光滑的椭球（径向拉长、向外微翘），彼此分开——
    // 原来六个压扁的低模球糊成一圈，换成金属后棱角和接缝都露出来了
    for (let i = 0; i < 6; i++) { const a = i / 6 * TAU; B.add(G.sph, FT_BRASS, compose(Math.cos(a) * 0.5, 4.23, Math.sin(a) * 0.5, 0, -a, 0.32, 0.66, 0.2, 0.46), 'brass'); }
    // 池边小喷头
    for (let i = 0; i < 12; i++) { const a = i / 12 * TAU; cyl(0.07, 0.09, 0.22, FT_BRASS, Math.cos(a) * FT.rimR, FT.rimY - 0.11, Math.sin(a) * FT.rimR, 0, 0, 0, 8, 'brass'); } // 喷口贴着池沿内侧，喷口顶 = rimY
    cols.cyl(0, 0, 4.05, 0, 1.05);
    cols.cyl(0, 0, 0.95, 0, 4.3);
    cols.cyl(0, 0, 1.76, 2.3, 2.85); // 上层水盘：盘沿外半径 1.76 米、盘面 2.85 米；下池里的人走不到盘底下
    const w1 = new THREE.Mesh(new THREE.CircleGeometry(3.78, 40).rotateX(-Math.PI / 2), waterMatFor(0, 0, 3.78, 0x3fa9e8, 0.8, false, 'ft'));
    w1.position.y = FT.poolY;
    const w2 = new THREE.Mesh(new THREE.CircleGeometry(1.56, 24).rotateX(-Math.PI / 2), waterMatFor(0, 0, 1.56, 0x3fa9e8, 0.8, false, 'ft'));
    w2.position.y = FT.bowlY;
    const w3 = new THREE.Mesh(new THREE.CircleGeometry(0.62, 16).rotateX(-Math.PI / 2), waterMatFor(0, 0, 0.62, 0x3fa9e8, 0.8, false, 'ft'));
    w3.position.y = 4.15;
    // 落水处的白沫圈：抛物线水线的落点（半径约 3.5 米）与池边小水柱的落点（半径约 2.4 米）；只在白天画，夜里隐藏（见 setNight）
    const foamMat = new THREE.MeshBasicMaterial({ color: 0xffffff, transparent: true, opacity: 0.2, depthWrite: false });
    const foamGeo = new THREE.RingGeometry(0.93, 1, 48).rotateX(-Math.PI / 2);
    const f1 = new THREE.Mesh(foamGeo, foamMat), f2 = new THREE.Mesh(foamGeo, foamMat);
    f1.position.y = FT.poolY + 0.012; f1.scale.setScalar(3.5);
    f2.position.y = FT.poolY + 0.016; f2.scale.setScalar(2.4);
    root.add(w1, w2, w3, f1, f2);
    W.water = [w1, w2, w3, f1, f2];
    W.foam = [f1, f2];
    // 水下灯：四盏，藏在池内、贴着水面（半径 2.9 米，池沿内壁在 3.74 米），往上打亮上层水盘的底面与中心柱，光再溢到池外的花坛和红砖上
    for (let i = 0; i < FT_N; i++) { const a = (i + 0.5) / FT_N * TAU; FT_U.uFtPos.value[i].set(Math.cos(a) * 2.9, 1.5, Math.sin(a) * 2.9, 1 / (8.5 * 8.5)); }
    W.ft = { lights: FT_U, glow: FT_GLOW }; // 调试用：可在控制台里改 uFtCol 现场调水下灯的亮度与颜色
    // 上层水盘的溢流：沿盘沿垂下来的一圈水幕（半透明，带一缕缕往下淌的细流纹）
    const sheetMat = new THREE.ShaderMaterial({
      defines: { FT_GAIN: glslF(FT_GAIN) },
      uniforms: { uTime: waterU, uFtGlow: FT_GLOW },
      vertexShader: 'varying vec2 vUv;\nvoid main() {\n\tvUv = uv;\n\tgl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );\n}',
      fragmentShader: `uniform float uTime;
uniform float uFtGlow;
varying vec2 vUv;
${NOISE2_GLSL}
void main() {
	// 在噪声空间里沿圆周采样（首尾相接，没有接缝）；竖直方向拉长并向下滚动
	float ang = vUv.x * 6.2831853;
	float fall = ( 1.0 - vUv.y ) * 2.6 - uTime * 2.2;
	vec2 q = vec2( cos( ang ), sin( ang ) ) * 13.0 + vec2( 0.0, fall );
	float streak = smoothstep( 0.38, 0.8, vnoise2( q ) * 0.72 + vnoise2( q * 3.1 + vec2( 7.3, fall * 1.7 ) ) * 0.28 );
	float alpha = ( 0.06 + 0.34 * streak ) * smoothstep( 0.0, 0.05, vUv.y ) * smoothstep( 1.0, 0.93, vUv.y );
	vec3 sc = mix( vec3( 0.74, 0.9, 1.0 ), vec3( 1.0 ), streak );
	// 夜里：水幕被池里的灯从背后打亮，暖色、更亮
	sc = mix( sc, vec3( 1.0, 0.62, 0.32 ) * 0.95 * mix( 1.0, FT_GAIN, uFtGlow ), uFtGlow * 0.85 );
	gl_FragColor = vec4( sc, alpha * ( 1.0 + 0.2 * uFtGlow ) );
	#include <colorspace_fragment>
}`,
      transparent: true, depthWrite: false, side: THREE.DoubleSide,
    });
    const sheet = new THREE.Mesh(new THREE.CylinderGeometry(1.77, 1.87, FT.bowlY - 0.06 - FT.poolY, 64, 1, true), sheetMat);
    sheet.position.y = (FT.bowlY - 0.06 + FT.poolY) / 2;
    sheet.renderOrder = 2;
    root.add(sheet);
    // 喷泉四周的一圈花坛：草地 + 散在草里的花 + 几丛灌木，外面一道矮石沿。
    // 地面直接用草地那套材质（同一张贴图、同样的贴图比例和明暗变化），几何体草叶也照常长进来——和旁边的草地连成一片
    {
      const R1 = FT_BED.r1, Y = FT_BED.y;
      const bedGeo = new THREE.RingGeometry(FT_BED.r0, R1, 72, 1).rotateX(-Math.PI / 2);
      // uv 与大地面一致（2400 米铺 600 次），贴图才不会被拉伸
      const bp = bedGeo.attributes.position, bu = bedGeo.attributes.uv;
      for (let i = 0; i < bp.count; i++) bu.setXY(i, (bp.getX(i) + 1200) / 2400, (1200 - bp.getZ(i)) / 2400);
      const bed = new THREE.Mesh(bedGeo, ground.material);
      bed.position.y = Y;
      bed.receiveShadow = true;
      bed.userData.noReflect = true; // 平铺在地上，倒影里用不到
      root.add(bed);
      // 泥土遮罩按世界坐标采样（地面着色器与草叶共用），而遮罩里「广场」整片都是裸土；花坛是铺满的草地，把这一圈清零
      {
        const { data, width: MW, height: MH } = soil.tex.image;
        for (let j = 0; j < MH; j++) {
          for (let i = 0; i < MW; i++) {
            const x = soil.X0 + (i + 0.5) / MW * (soil.X1 - soil.X0), z = soil.Z0 + (j + 0.5) / MH * (soil.Z1 - soil.Z0);
            if (Math.hypot(x, z) < R1 + 0.4) data[(j * MW + i) * 4] = 0; // 留 0.4 米余量：双线性采样不会带进花坛
          }
        }
        soil.tex.needsUpdate = true;
      }
      // 矮石沿：不带地砖纹理——和喷泉同一套石材（颗粒贴图、没有砖缝，浅暖灰）
      B.add(torusGeo(R1 + 0.03, 0.1, TAU, 64), MARBLE, compose(0, Y, 0, Math.PI / 2, 0, 0, 1, 1, 0.8), 'rock');
      // 花坛里的灌木和花用单独的随机数序列：喷泉之后的景物（温室、树篱、树、草）不受影响，和原来一模一样
      let bseed = 77031;
      const brand = (a = 1, b) => { bseed = (bseed * 16807) % 2147483647; const r = bseed / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
      const SHRUBS = [];
      for (let i = 0; i < 14; i++) { // 灌木点缀
        const a = (i + 0.5) / 14 * TAU, x = Math.cos(a) * 4.74, z = Math.sin(a) * 4.74, s = brand(0.17, 0.25);
        leafy(x, Y, z, s); SHRUBS.push([x, z, s]);
      }
      // 花：8 片花瓣 + 花心 + 茎 + 两片小叶。这里比草地上的野花建得细，数量也多（150 朵 × 170 个三角形），
      // 单独合批成一个不进倒影的网格（倒影通道里省掉两万五千多个三角形）。花要投影：落在草叶、地面和池壁上的影子
      // 才显得花是长在草里的；石沿和灌木仍在主合批里照常投影。投影靠下面那个「影子替身」实现
      const BF = new Batcher();
      const PETAL = petalGeo(), DOME = domeGeo(), LEAF = leafGeo(), STEM = new THREE.CylinderGeometry(0.014, 0.019, 1, 5, 1, true);
      const FM = new THREE.Matrix4(), PM = new THREE.Matrix4(), fp = new THREE.Vector3(), fq = new THREE.Quaternion(), fe = new THREE.Euler(), fs = new THREE.Vector3();
      const bloom = (x, y, z, h, color, s) => {
        BF.add(STEM, 0x3f8f33, compose(x, y + h / 2, z, 0, 0, 0, 1, h, 1)); // 茎
        const la = brand(TAU);
        for (let k = 0; k < 2; k++) { // 两片小叶，一高一低
          const a = la + k * 2.5 + brand(-0.5, 0.5), ll = brand(0.12, 0.17) * s;
          BF.add(LEAF, 0x4fa33d, compose(x, y + h * (0.26 + 0.22 * k), z, 0, -a, brand(0.45, 0.85), ll, ll, ll * 0.8));
        }
        // 花冠：整朵略微歪向一侧；8 片花瓣两两一高一低，花心坐在花瓣根部
        FM.compose(fp.set(x, y + h, z), fq.setFromEuler(fe.set(brand(-0.3, 0.3), 0, brand(-0.3, 0.3))), fs.setScalar(s));
        const spin = brand(TAU);
        for (let k = 0; k < 8; k++) {
          const a = spin + k / 8 * TAU + brand(-0.07, 0.07), up = brand(0.2, 0.36) + (k % 2) * 0.12, w = brand(0.092, 0.108);
          PM.compose(fp.set(Math.cos(a) * 0.02, 0, Math.sin(a) * 0.02), fq.setFromEuler(fe.set(0, -a, up)), fs.set(0.135, 0.135, w));
          BF.add(PETAL, color, PM.premultiply(FM));
        }
        PM.compose(fp.set(0, 0.012, 0), fq.identity(), fs.set(0.058, 0.04, 0.058));
        BF.add(DOME, color === 0xffd84a ? 0xd9761f : 0xffe066, PM.premultiply(FM)); // 黄花配橙褐花心，才分得出花心
      };
      FLOWERS.bloom = bloom;
      // 花散在草里：不排圈，随机撒点，彼此至少隔 0.26 米（够不着就少几朵），避开灌木；按方位分 12 个色区，每个色区一种花色。
      // 茎比草叶高，花冠探出草丛；草叶在茎脚留一圈空隙（bedScale）
      const SECT = 12, RA = FT_BED.r0 + 0.37, RB = FT_BED.r1 - 0.24, MIN = 0.26;
      for (let i = 0, tries = 0; i < 150 && tries < 6000; tries++) {
        const a = brand(TAU), r = Math.sqrt(brand(RA * RA, RB * RB)), x = Math.cos(a) * r, z = Math.sin(a) * r;
        let ok = true;
        for (const f of FT_FLOWERS) if ((f[0] - x) ** 2 + (f[1] - z) ** 2 < MIN * MIN) { ok = false; break; }
        if (ok) for (const s of SHRUBS) if ((s[0] - x) ** 2 + (s[1] - z) ** 2 < (s[2] * 1.2 + 0.06) ** 2) { ok = false; break; }
        if (!ok) continue;
        FT_FLOWERS.push([x, z, brand(0.06, 0.09)]);
        bloom(x, Y, z, brand(0.5, 0.7), FLOWER_COLORS[Math.floor(a / TAU * SECT) % FLOWER_COLORS.length], brand(0.85, 1.25));
        i++;
      }
      // 把攒下的花合批成一个网格。花瓣很薄，正反两面都要画（低机位能看到近侧花瓣的背面）；克隆一份材质，不影响主合批。
      // 喷泉花坛这批在这里建好；木箱花坛的花登记在 planter 里，等花坛都建完再调用一次
      const flushFlowers = () => {
        const flowerMat = MAT.lit.clone(); flowerMat.side = THREE.DoubleSide;
        const flowerMeshes = BF.build(root, { lit: flowerMat });
        for (const m of flowerMeshes) { m.castShadow = false; m.userData.noReflect = true; }
        // 投影：阴影贴图是在倒影通道里更新的（见 game.render），而倒影通道会把 noReflect 的物体藏起来——花一旦被藏起来
        // 就进不了阴影贴图（实测：直接给花打开 castShadow，开关前后画面逐像素相同）。所以另挂一个「影子替身」：与花共用
        // 同一份几何体，颜色和深度都不写，只在阴影通道里画一遍；主画面、倒影和静态遮蔽烘焙里都看不到它
        for (const m of flowerMeshes) {
          const caster = new THREE.Mesh(m.geometry, new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: false, side: THREE.DoubleSide }));
          caster.castShadow = true; caster.matrixAutoUpdate = false;
          root.add(caster);
        }
      };
      flushFlowers();
      FLOWERS.flush = flushFlowers;
      for (let i = 0; i < FT_FLOWERS.length; i += 6) BLOOMS.push(FT_FLOWERS[i][0], FT_FLOWERS[i][1]); // 蝴蝶也会来这圈花上
    }
  }

  // ---------- 温室（北） ----------
  {
    const x0 = -7, x1 = 7, z0 = -33, z1 = -24, h = 3, gc = 0xbfe8ff;
    const KH = 0.5; // 砖砌矮墙
    const wallX = (xa, xb, z) => {
      const cx = (xa + xb) / 2, w = xb - xa;
      box(w, KH, 0.3, T.brick, cx, KH / 2, z, 0, 'brick');
      box(w, h - KH, 0.12, gc, cx, (h + KH) / 2, z, 0, 'glass');
      box(w, 0.14, 0.2, 0xffffff, cx, h, z); box(w, 0.14, 0.2, 0xffffff, cx, KH + 0.07, z);
      const n = Math.max(1, Math.round(w / 2.33));
      for (let i = 0; i <= n; i++) box(0.14, h - KH, 0.2, 0xffffff, xa + (w * i) / n, (h + KH) / 2, z);
      cols.box(cx, z, w / 2, 0.12, 0, h, 0, { sight: false });
    };
    const wallZ = (za, zb, x) => {
      const cz = (za + zb) / 2, d = zb - za;
      box(0.3, KH, d, T.brick, x, KH / 2, cz, 0, 'brick');
      box(0.12, h - KH, d, gc, x, (h + KH) / 2, cz, 0, 'glass');
      box(0.2, 0.14, d, 0xffffff, x, h, cz); box(0.2, 0.14, d, 0xffffff, x, KH + 0.07, cz);
      const n = Math.max(1, Math.round(d / 2.25));
      for (let i = 0; i <= n; i++) box(0.2, h - KH, 0.14, 0xffffff, x, (h + KH) / 2, za + (d * i) / n);
      cols.box(x, cz, 0.12, d / 2, 0, h, 0, { sight: false });
    };
    wallX(x0, x1, z0); wallX(x0, -1.6, z1); wallX(1.6, x1, z1);
    wallZ(z0, z1, x0); wallZ(z0, z1, x1);
    box(3.2, 0.14, 0.2, 0xffffff, 0, 2.5, z1);
    box(3.2, 0.5, 0.12, gc, 0, 2.75, z1, 0, 'glass');
    cols.box(0, z1, 1.6, 0.12, 2.5, 3, 0, { sight: false });
    const slope = Math.atan2(1.7, 4.5), sl = Math.hypot(1.7, 4.5);
    B.add(G.box, gc, compose(0, 3.85, -30.75, -slope, 0, 0, 14.4, 0.08, sl), 'glass');
    B.add(G.box, gc, compose(0, 3.85, -26.25, slope, 0, 0, 14.4, 0.08, sl), 'glass');
    box(14.6, 0.14, 0.14, 0xffffff, 0, 4.72, -28.5);
    for (let x = x0; x <= x1 + 0.01; x += 2.33) {
      B.add(G.box, 0xffffff, compose(x, 3.85, -30.75, -slope, 0, 0, 0.1, 0.12, sl));
      B.add(G.box, 0xffffff, compose(x, 3.85, -26.25, slope, 0, 0, 0.1, 0.12, sl));
    }
    B.add(triGeo(9, 1.7), gc, compose(x1, 3, -28.5, 0, Math.PI / 2, 0), 'glass');
    B.add(triGeo(9, 1.7), gc, compose(x0, 3, -28.5, 0, -Math.PI / 2, 0), 'glass');
    cols.gable(0, -28.5, 7.2, 4.5, 3, 4.7, 0, { sight: false }); // 玻璃屋顶：挡子弹、能站人，不挡视线
    planter(-4.2, -31.6, 4.4, 1.4, 0, 0.8);
    planter(4.2, -31.6, 4.4, 1.4, 0, 0.8);
    potStack(5.6, -26.2); potStack(-5.6, -26.4);
    // ---------- 壁灯：北墙内侧的两根立柱上各挂一盏铸铁小灯（与野餐棚柱子上的是同一款），朝屋里照；夜里点亮（见 setNight） ----------
    {
      // 局部坐标：x = 0 是灯所在的竖直面，z 从墙面朝屋里（+z）量；(ox, oz) 是这盏灯的墙面位置
      const _m = new THREE.Matrix4(), _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3(), _s = new THREE.Vector3();
      let ox = 0, oz = 0;
      const wput = (geo, color, kind, lx, y, lz, ax, ay, az, sx, sy, sz) => { _m.makeBasis(_a.fromArray(ax), _b.fromArray(ay), _c.fromArray(az)).scale(_s.set(sx, sy, sz)).setPosition(ox + lx, y, oz + lz); B.add(geo, color, _m, kind); };
      const wcyl = (r, h, color, lx, y, lz, axis = [0, 1, 0], seg = 8, kind = 'metal') => {
        const ay = new THREE.Vector3(axis[0], axis[1], axis[2]).normalize();
        const ax = Math.abs(ay.y) < 0.9 ? new THREE.Vector3(0, 1, 0).cross(ay).normalize() : new THREE.Vector3(1, 0, 0);
        const az = new THREE.Vector3().crossVectors(ax, ay);
        wput(cylGeo(r, r, seg), color, kind, lx, y, lz, ax.toArray(), ay.toArray(), az.toArray(), 1, h, 1);
      };
      const wbeam = (p0, p1, w, h, color, kind = 'metal') => {
        const d = new THREE.Vector3(p1[0] - p0[0], p1[1] - p0[1], p1[2] - p0[2]), L = d.length();
        d.normalize();
        const ey = Math.abs(d.y) < 0.99 ? new THREE.Vector3(0, 1, 0).addScaledVector(d, -d.y).normalize() : new THREE.Vector3(1, 0, 0);
        const ex = new THREE.Vector3().crossVectors(ey, d);
        wput(G.box, color, kind, (p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2, ex.toArray(), ey.toArray(), d.toArray(), w, h, L);
      };
      const kit = { plate: (px, py, pz) => box(0.13, 0.24, 0.012, LAMP_IRON_D, ox + px, py, oz + pz, 0, 'metal'), cyl: wcyl, put: wput, beam: wbeam };
      // 北墙的立柱在 x = x0 + (x1 - x0)·i/n；灯挂在第 2、4 根柱子的内侧面（墙面在 z0，立柱厚 0.2）
      const n = Math.max(1, Math.round((x1 - x0) / 2.33)), wz = z0 + 0.1;
      [2, 4].forEach((i, k) => {
        ox = x0 + ((x1 - x0) * i) / n; oz = wz;
        const [, GY, lz] = castWallLamp(kit, 1, 0);
        PAV_LAMPS.push([ox, GY, wz + lz]);
        ghGlassMat.uniforms.uGhLamp.value[k].set(ox, GY, wz + lz); // 玻璃上的灯影用（见 glass.js）
        PV_U.uPvPos.value[2 * (PV_N / PV_B) + k].set(ox, GY, wz + lz, 1 / (PV_R * PV_R));
      });
      PV_U.uPvBox.value[2].set((x0 + x1) / 2, (z0 + z1) / 2, (x1 - x0) / 2, (z1 - z0) / 2);
    }
  }

  // ---------- 房车营地（南） ----------
  flat(11.6, 5.6, 0, 25.7, 0.014, paverMat, PAVE_TILE); // 停车地垫
  rv(0, 26.3, 0);
  bigTree(-10.8, 30.4);
  // 遮阳棚下的小圆桌与两张凳子
  cyl(0.5, 0.5, 0.05, 0xffffff, -2.6, 0.72, 23.7, 0, 0, 0, 14); cyl(0.04, 0.04, 0.7, 0x9aa3ad, -2.6, 0.35, 23.7, 0, 0, 0, 6);
  cols.cyl(-2.6, 23.7, 0.5, 0, 0.75);
  for (const [x, z, c] of [[-3.5, 23.5, 0x3d7fd9], [-1.75, 23.4, 0xd94a3d]]) { cyl(0.26, 0.26, 0.07, c, x, 0.46, z, 0, 0, 0, 12); cyl(0.05, 0.05, 0.44, 0x9aa3ad, x, 0.22, z, 0, 0, 0, 6); cols.cyl(x, z, 0.26, 0, 0.5); }
  // 观赏向日葵、坚果墙
  // 西侧四棵原先站在遮阳棚的影子里（棚沿的影子在花盘高度盖到 z≈21.9），往北挪到阳光里；石头占着 z≈20.3–21.7，整排改站到石头北侧；东侧两棵在驾驶室前，本来就晒得到
  for (const [x, z, s] of [[-5.3, 19.7, 0.92], [-4.45, 19.85, 0.8], [-3.6, 19.7, 0.88], [-2.75, 19.85, 0.76], [2.9, 22.3, 0.84], [3.75, 22.2, 0.92]]) sunflower(x, 0, z, s, Math.PI + (x < 0 ? 0.1 : -0.15));
  wallnut(4.9, 22.5, 1, Math.PI + 0.5);
  // 车门旁的木箱花槽
  box(0.74, 0.5, 0.74, T.woodLt, 0.85, 0.25, 24.25, 0.2, 'wood');
  box(0.62, 0.04, 0.62, 0x4a3222, 0.85, 0.5, 24.25, 0.2);
  sunflower(0.85, 0.5, 24.25, 0.62, Math.PI + 0.25);
  cols.cyl(0.85, 24.25, 0.42, 0, 0.52);

  // ---------- 街道（僵尸基地） ----------
  box(2, 0.12, 68, T.mortar, 30.5, 0.06, 0, 0, 'pave');
  cols.box(30.5, 0, 1, 34, 0, 0.15);
  picketFence(29.5, -34, -27); picketFence(29.5, -21, -7); picketFence(29.5, 7, 21); picketFence(29.5, 27, 34);
  // 路东侧的高木板围栏：一块块竖板（高矮略有参差、板缝透光）+ 背后两道横档 + 每 3 米一根戴尖帽的方柱
  for (let z = -34.5; z < 34.4; z += 0.31) { const h = 3.5 + rand(-0.1, 0.1); box(0.07, h, 0.28, pick([T.woodDk, T.woodDk, T.woodDk2]), 46.3, h / 2, z + 0.155, 0, 'wood'); }
  box(0.1, 0.24, 69, T.woodDk2, 46.4, 0.7, 0, 0, 'wood'); box(0.1, 0.24, 69, T.woodDk2, 46.4, 2.9, 0, 0, 'wood');
  for (let z = -33; z <= 33; z += 3) { box(0.5, 3.9, 0.3, T.woodDk2, 46.4, 1.95, z, 0, 'wood'); B.add(PYRAMID, T.woodDk2, compose(46.4, 4.02, z, 0, 0, 0, 0.62, 0.24, 0.42), 'wood'); }
  cols.box(46.4, 0, 0.3, 34.5, 0, 3.6);
  car(37.5, -14, 0.08, 0xd94a3d);
  car(41.5, 9, -0.05, 0x3d7fd9);
  car(36.8, 23, 0.3, 0xf2c230);
  box(1.5, 1.4, 2.3, 0x2f7a4a, 33.8, 0.78, 17, 0.05);
  box(1.6, 0.12, 2.4, 0x245f3a, 33.8, 1.54, 17, 0.05);
  cols.box(33.8, 17, 0.78, 1.18, 0, 1.5, 0.05);
  barricade(32.7, -5.2, 0.1);
  barricade(32.7, 5.4, -0.12);
  for (const [x, z] of [[33.4, -1.2], [34.6, 1.4], [33.2, 2.6], [35.2, -24.5], [33.6, 25.5], [36.2, 29.5]]) trafficCone(x, z);
  // 街道路灯：四盏，分在路两侧——西侧人行道上两盏（灯杆退到人行道中间、灯头悬在路缘外），东侧木板围栏前两盏（围栏紧贴路缘，灯杆没法再退）；
  // 东侧北边那盏在 z = -10，是东侧南边那盏（z = 10）关于地图中线的镜像位置，灯头正对着西侧 z = -9.5 那盏
  streetLamp(30.1, -9.5, 1, 0.12); streetLamp(45.9, 10, -1, 0.02); streetLamp(30.1, 28, 1, 0.12); streetLamp(45.9, -10, -1, 0.02);
  cyl(0.05, 0.05, 2.6, 0x9aa3ad, 31.3, 1.3, -10.5, 0, 0, 0, 6);
  box(0.08, 0.6, 0.6, 0x3d7fd9, 31.3, 2.5, -10.5);
  cols.cyl(31.3, -10.5, 0.12, 0, 2.6);

  // 僵尸墓地：街边一小块泥土 + 墓碑 + 从土里伸出的手
  box(4.0, 0.05, 4.8, tintOf(0x5a4632, 'asphalt'), 43.6, 0.035, 15.4, 0, 'rock');
  grave(42.5, 14.0, -Math.PI / 2 + 0.15, 0, 0.05); grave(44.4, 14.5, -Math.PI / 2 - 0.1, 1, -0.06);
  grave(43.2, 16.5, -Math.PI / 2 + 0.3, 2, 0.04); grave(45.0, 17.0, -Math.PI / 2 - 0.25, 0, -0.09);
  zombieHand(42.4, 16.9, -Math.PI / 2); zombieHand(44.1, 13.0, -Math.PI / 2 + 0.5);
  // 路边碎石：街道两侧、广场与小路边缘
  {
    const N = quality === 'low' ? 110 : 320;
    const mesh = new THREE.InstancedMesh(new THREE.IcosahedronGeometry(1, 0), new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.95, flatShading: true }), N);
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), s = new THREE.Vector3(), col = new THREE.Color();
    for (let i = 0; i < N; i++) {
      let x, z;
      const k = i % 5;
      if (k < 2) { x = k ? rand(45.1, 46) : rand(31.7, 32.7); z = rand(-33, 33); }
      else if (k === 2) { x = rand(-29, 29); z = (i % 2 ? 1 : -1) * rand(2.35, 3.1); }
      else { const a = rand(TAU), r = rand(10.75, 11.4); x = Math.cos(a) * r; z = Math.sin(a) * r; }
      const sc = rand(0.03, 0.085);
      m.compose(p.set(x, sc * 0.35, z), q.setFromEuler(e.set(rand(TAU), rand(TAU), rand(TAU))), s.set(sc, sc * rand(0.5, 0.8), sc * rand(0.8, 1.2)));
      mesh.setMatrixAt(i, m);
      mesh.setColorAt(i, col.setHex(pick([0x9a9384, 0x8a8375, 0xb0a898, 0x7d786c, 0xa89f8c])));
    }
    mesh.receiveShadow = true;
    mesh.frustumCulled = false;
    root.add(mesh);
  }

  // ---------- 花坛、树篱、树、石头、花园物件 ----------
  planter(-12, -8.5, 6, 1.8); planter(-12, 8.5, 6, 1.8);
  planter(12, -8.5, 6, 1.8); planter(12, 8.5, 6, 1.8);
  planter(0, -15, 1.8, 5); planter(0, 15, 1.8, 5);
  planter(-6.5, -20.5, 3, 1.6); planter(6.5, 20.5, 3, 1.6);
  FLOWERS.flush(); // 木箱花坛的花（登记在 planter 里）在这里合批；喷泉花坛那批在喷泉后面已经建好
  // 泳池加大后池沿会贴到这几条树篱（只剩 0.14 米缝），整体外移 1.4 米，留出能走人的通道
  // 靠近野餐棚的两段树篱（西北、东南）缩短到离棚子地台约 2 米，不贴着棚子；靠泳池的两段（东北、西南）不动
  hedge(20.3, -20, 21.5, -13.5, 2.2); hedge(20.3, 13.5, 21.5, 16.2, 2.2);
  hedge(-21.5, -16.2, -20.3, -13.5, 2.2); hedge(-21.5, 13.5, -20.3, 20, 2.2);
  hedge(25.4, -19, 26.6, -13, 2.2); hedge(25.4, 13, 26.6, 19, 2.2);
  hedge(-29.1, -17, -27.9, -12, 2.2); hedge(-29.1, 12, -27.9, 17, 2.2);
  for (const [x, z, s] of [[-33, -24, 1.1], [-12, -30, 1], [11, -30, 1.05], [27.5, -29, 1], [-33, 25, 1.1], [12, 30, 0.95], [26, 29, 1], [-37, -29, 0.9], [-37, 29, 0.9], [-26, -29, 0.85], [-27.5, 29, 0.9]]) tree(x, z, s);
  // 石头都留在草地上；原先压在广场砖面上的两块（[-8.5, 3.5]、[8.5, -3.5]）换成了下面贴着广场路缘的两处沙袋堆
  for (const [x, z, s] of [[-31, -21, 1.1], [23.5, 11.5, 0.9], [-3.2, 21, 0.8], [3.2, -21, 0.8], [-11, -26, 1], [17.5, 30.5, 0.9], [22, 3.4, 0.8]]) rock(x, z, s);
  // 灌木花箱：四个角各一个，贴着四角长花坛的外端放在草地上（不压广场砖面）；原先成对摆在砖面上当掩体
  shrubBox(16.2, 8.5); shrubBox(-16.2, 8.5); shrubBox(16.2, -8.5); shrubBox(-16.2, -8.5);
  // 垃圾桶：三个都放在小路外侧的草地上（北小路西侧、西小路南侧、东小路南侧），不占路面
  for (const [x, z, yaw] of [[-3.9, -11.4, 0.6], [-13.1, 3.6, 2.2], [19, 3.4, 0.9]]) trashCan(x, z, yaw);
  potStack(-16.5, 3); potStack(16.5, -3);
  mower(-16.5, -5, 0.4); barrel(-17.6, -5.5); mower(16.5, 5, 0.4); barrel(17.6, 5.5);
  barrel(24.5, -5.5); barrel(-25.5, 6.5);
  mower(-27, -6, -0.25); barrel(-28.2, -5.5); mower(27.5, 6, -0.25); barrel(28.7, 5.5);
  // 新增的大件：野餐棚、游泳池（各一对，中心对称）、秋千、花架、稻草人、鸟浴盆、白色尖桩篱笆
  for (const [gx, gz, gr] of PAVILIONS) pavilion(gx, gz, gr);
  pool(12.4, -17.5, 12, 7.5); pool(-12.4, 17.5, 12, 7.5);
  lounger(10.5, -22.6, Math.PI / 2); lounger(13.6, -22.6, Math.PI / 2); parasol(12.05, -22.95);
  lounger(-10.5, 22.6, -Math.PI / 2); lounger(-13.6, 22.6, -Math.PI / 2); parasol(-12.05, 22.95);
  swingSet(24, -25, 0); swingSet(-24, 25, 0);
  trellis(0, -11.8); trellis(0, 11.8);
  scarecrow(-27, -24, 0.5); scarecrow(27, 24, 0.5);
  birdBath(-9.5, -16); birdBath(9.5, 16);
  // 植物方篱笆：从南北树篱一直延伸到门廊两侧（原来只到 |z|=19.5），门廊正面留出下台阶的缺口
  picket(-29.5, -33.6, -29.5, -7.6, true); picket(-29.5, 7.6, -29.5, 33.6, true);
  wateringCan(-33.1, 0.56, 4.4); wateringCan(12.9, 0, -27.6); wateringCan(-12.9, 0, 27.6);
  // 花园里的铸铁路灯共十二盏：广场北侧那两盏按截图里的箭头挪到了北边的树旁和泳池躺椅旁（俯瞰时灯头正落在箭头尖端），房子两侧的四盏已去掉；
  // 广场南侧那一对在泳池躺椅旁和野餐棚西侧
  lamp(-10.3, -27.6); lamp(15.1, -22.3);
  lamp(-15, 24.8); lamp(15.2, 22.6);
  // 东西大路两侧的路灯：贴着路缘石外侧（草地上）成对排开，每侧四盏——这条路上不再放提灯
  for (const x of [-24.5, -10.7, 10.7, 28]) for (const z of [-2.55, 2.55]) lamp(x, z);
  bench(-7.3, -7.3, Math.PI / 4); bench(7.3, 7.3, -Math.PI * 0.75); bench(-7.3, 7.3, Math.PI * 0.75); bench(7.3, -7.3, -Math.PI / 4);
  hay(8, 27.5, 0, 0); hay(9.7, 27.2, 0, 0.25); hay(8, 27.5, 0.9, 0.1);
  picnic(-10.5, 24.8, 0.2);
  pot(-30.7, -8.6); pot(-30.7, 8.6); pot(-33.4, -9.6); pot(-33.4, 9.6); // 门廊两侧的花盆挪到篱笆里侧，别和篱笆挤在一起
  gnome(-25, 12.5); gnome(23.5, -11.5);
  wheelbarrow(-8.5, 24, 0.6); wheelbarrow(8.5, -24, 0.6 + Math.PI);
  // 十字小路上的三样，分开放：东西大路东段南侧一堆沙袋（带土堆）、南北小路南段东侧一堆沙袋、北段西侧一辆装土的手推车
  // 沙袋堆贴着路缘石摆（路缘高 10 厘米，袋脚不压上去），土堆和散袋朝向路中间，路中间留出两米多宽的通道
  sandbagPile(25.5, 1.595, Math.PI, { len: 4, deep: 2, layers: 4, seed: 11, front: false, heap: true });
  sandbagPile(1.595, 21.3, -Math.PI / 2, { len: 3, deep: 2, layers: 3, seed: 23 });
  wheelbarrow(-1.3, -21.6, 1.2, true);
  // 广场砖面上原来的两块大石头换成沙袋堆：沿石头所在的方位摆，墙背留在石头背面的位置（离广场路缘内沿约 0.2 米），正面朝广场中心；
  // 墙脚那半袋落在靠小路入口的一头，贴着入口外沿，不堵入口；散袋落在广场一侧，离中心的占领圈（半径 8 米）还有 0.8 米
  for (const [x, z, seed] of [[-8.5, 3.5, 31], [8.5, -3.5, 47]]) {
    const r = Math.hypot(x, z);
    sandbagPile(x / r * 9.75, z / r * 9.75, Math.atan2(-x, -z), { len: 3, deep: 2, layers: 3, seed });
  }
  // 邮筒
  cyl(0.06, 0.06, 1.1, T.woodDk, -28.4, 0.55, 19, 0, 0, 0, 6, 'wood');
  box(0.32, 0.28, 0.52, 0xd94a3d, -28.4, 1.24, 19);
  cols.cyl(-28.4, 19, 0.22, 0, 1.4);

  // ---------- 远处的街景（纯装饰） ----------
  const neighborHouse = (x, z, w, d, h, yaw, wall, roof) => {
    const wc = tintOf(wall, 'brick'), rc = tintOf(roof, 'roof');
    box(w, h, d, wc, x, h / 2, z, yaw, 'brick');
    const slope = Math.atan2(h * 0.45, w / 2 + 0.4), sl = Math.hypot(h * 0.45, w / 2 + 0.4);
    const c = Math.cos(yaw), s = Math.sin(yaw), off = w / 4 + 0.2;
    B.add(G.box, rc, compose(x - c * off, h * 1.225, z + s * off, 0, yaw, slope, sl, 0.35, d + 0.8), 'roof');
    B.add(G.box, rc, compose(x + c * off, h * 1.225, z - s * off, 0, yaw, -slope, sl, 0.35, d + 0.8), 'roof');
  };
  neighborHouse(-15, 64, 16, 10, 6, 0, 0xe8d8c0, 0x7a5a8a);
  neighborHouse(30, -66, 14, 10, 5.5, 0, 0xd8e0e8, 0x8a4b32);
  neighborHouse(80, 12, 12, 16, 6, Math.PI / 2, 0xe0e8d0, 0x5a6a8a);
  neighborHouse(-78, -18, 12, 14, 5, Math.PI / 2, 0xf0e0d0, 0xa0503c);
  neighborHouse(72, -52, 14, 12, 5.5, 0.3, 0xe8e0c8, 0x6a7a5a);
  neighborHouse(-62, 58, 14, 12, 5, -0.2, 0xd8d0e0, 0x8a5a4a);
  for (let i = 0; i < 46; i++) {
    const a = rand(TAU), r = rand(56, 130);
    const x = Math.cos(a) * r * 1.2, z = Math.sin(a) * r;
    if (Math.abs(x) < 50 && Math.abs(z) < 38) continue;
    if (x > 30 && x < 47) continue;
    tree(x, z, rand(1.3, 2.4), true);
  }
  // 街道延伸
  flat(204, 14.5, 148, 0, 0.015, asphaltMat, 5);
  flat(14.5, 100, 38.75, 84, 0.015, asphaltMat, 5);
  flat(14.5, 100, 38.75, -84, 0.015, asphaltMat, 5);

  // ---------- 草地上的小蘑菇 ----------
  // 十八丛（每丛 1～3 朵），用固定种子均匀撒在整片草地上（见下面的 spread）。每丛脚下露出一小片泥土，草叶在菌盖外沿以外让开一小圈——不然小蘑菇会整个埋进草里。
  // 建模：菌柄（略弯、根部一小段颜色略深、带一圈菌环）+ 菌盖（弧形穹顶、颜色略深的翻卷盖缘、放射状菌褶）+ 菌盖上的白色鳞片。
  // 单位模型高 1、盖径约 0.9，用矩阵缩放到实际大小（十几到三十厘米）；全部进主合批，照常受光、投影、进倒影
  const MUSHROOMS = []; // [x, z, 大小]：草叶生成时据此让开
  {
    const lathe = (pts, seg) => new THREE.LatheGeometry(pts.map(([r, y]) => new THREE.Vector2(r, y)), seg);
    // 菌盖：盖缘是一圈颜色略深的窄带（带翻卷的唇边），顶面是弧形穹顶；盖底（柄 → 缘，法线朝下）
    const RIM = [[0.44, -0.03], [0.44, 0], [0.428, 0.055]];
    const CAP = [[0.428, 0.055], [0.385, 0.135], [0.315, 0.205], [0.22, 0.255], [0.11, 0.285], [0, 0.295]];
    const rimGeo = lathe(RIM, 22), capGeo = lathe(CAP, 22);
    const underGeo = lathe([[0.09, 0.07], [0.27, 0.03], [0.44, -0.03]], 22);
    const spotGeo = lathe([[0.5, 0], [0.44, 0.18], [0.28, 0.33], [0, 0.39]], 12);
    /** 盖底在半径 r 处的高度 */
    const underY = (r) => (r < 0.27 ? 0.07 - (r - 0.09) * 2 / 9 : 0.03 - (r - 0.27) * 6 / 17);
    /** 菌盖顶面在半径 r 处的高度与外法线 [y, nr, ny] */
    const capAt = (r) => {
      for (let i = 0; i < CAP.length - 1; i++) {
        const [r0, y0] = CAP[i], [r1, y1] = CAP[i + 1];
        if (r > r0 || r < r1) continue;
        const dx = r1 - r0, dy = y1 - y0, l = Math.hypot(dx, dy);
        return [y0 + dy * (r - r0) / (dx || 1), dy / l, -dx / l];
      }
      return [CAP[CAP.length - 1][1], 0, 1];
    };
    // 菌褶：盖底下一圈放射状的薄片，正反两面各画一遍。两端收薄、中段最深，而且不到盖缘、也不垂到盖缘以下——
    // 从侧面看盖缘是干净的一圈，不会露出一排锯齿；只有从下往上看才能看到菌褶
    const gillGeo = (() => {
      const N = 26, pos = [], nor = [], rs = [0.11, 0.2, 0.3, 0.39], ds = [0.012, 0.045, 0.045, 0.008];
      for (let i = 0; i < N; i++) {
        const a = i / N * TAU, c = Math.cos(a), s = Math.sin(a);
        for (let k = 0; k < rs.length - 1; k++) {
          const r1 = rs[k], r2 = rs[k + 1], y1 = underY(r1) + 0.004, y2 = underY(r2) + 0.004;
          const A = [r1 * c, y1, r1 * s], Bq = [r2 * c, y2, r2 * s], C = [r2 * c, y2 - 0.004 - ds[k + 1], r2 * s], D = [r1 * c, y1 - 0.004 - ds[k], r1 * s];
          for (const [P, Q, R, sg] of [[A, Bq, C, -1], [A, C, D, -1], [A, C, Bq, 1], [A, D, C, 1]]) {
            pos.push(P[0], P[1], P[2], Q[0], Q[1], Q[2], R[0], R[1], R[2]);
            for (let q = 0; q < 3; q++) nor.push(-s * sg, 0, c * sg);
          }
        }
      }
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
      g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
      return g;
    })();
    // 菌柄（根部略粗、往上收细）、根部的深色一小段、菌环：顶点往 +x 方向推（越往上偏得越多），菌柄就弯了；
    // 菌盖坐在 NECK 高度，再顺着柄顶的倾斜
    const NECK = 0.74;
    const STEM = [[0.15, 0], [0.168, 0.05], [0.16, 0.14], [0.128, 0.32], [0.105, 0.5], [0.095, 0.64], [0.098, 0.86]];
    const FOOT = [[0.156, 0], [0.174, 0.05], [0.166, 0.115]];
    const SKIRT_TOP = [[0.2, 0.33], [0.185, 0.365], [0.1, 0.43]], SKIRT_BOT = [[0.1, 0.43], [0.185, 0.365], [0.2, 0.33]];
    const bent = (pts, bend) => {
      const g = lathe(pts, 12), p = g.attributes.position;
      for (let i = 0; i < p.count; i++) { const y = p.getY(i); p.setX(i, p.getX(i) + bend * (y / NECK) * (y / NECK)); }
      return g;
    };
    const KINDS = [
      { cap: 0xd8382c, rim: 0xb52c22, spot: 0xfff3e0, gill: 0xfbeed6, under: 0xe6cfa6, stem: 0xf1e6cf, foot: 0xdccaa6 }, // 红伞白点
      { cap: 0xdc8a2e, rim: 0xb96c20, spot: 0xffefcf, gill: 0xfbeed6, under: 0xe3c898, stem: 0xefe2c6, foot: 0xd9c49c }, // 橙褐
      { cap: 0x8c5a38, rim: 0x734628, spot: 0xf0dcbc, gill: 0xf3e2bc, under: 0xd9bb86, stem: 0xe9dcc0, foot: 0xcfba92 }, // 深褐
    ];
    const mu = { cap: new THREE.Matrix4(), w: new THREE.Matrix4(), l: new THREE.Matrix4(), q: new THREE.Quaternion(), p: new THREE.Vector3(), s: new THREE.Vector3(), n: new THREE.Vector3(), up: new THREE.Vector3(0, 1, 0) };
    const mushroom = (x, y, z, s, yaw, bend, kind, R = rand) => {
      const K = KINDS[kind], cy = Math.cos(yaw), sy = Math.sin(yaw), m = compose(x, y, z, 0, yaw, 0, s, s, s);
      B.add(bent(STEM, bend), K.stem, m);
      B.add(bent(FOOT, bend), K.foot, m);
      B.add(bent(SKIRT_TOP, bend), K.stem, m);
      B.add(bent(SKIRT_BOT, bend), K.under, m);
      mu.cap.copy(compose(x + bend * s * cy, y + NECK * s, z - bend * s * sy, 0, yaw, -Math.atan(2 * bend / NECK), s, s, s));
      B.add(rimGeo, K.rim, mu.cap);
      B.add(capGeo, K.cap, mu.cap);
      B.add(underGeo, K.under, mu.cap);
      B.add(gillGeo, K.gill, mu.cap);
      // 鳞片：按黄金角螺旋排开（9 朵），大小基本一致、靠盖缘处略小一点；顺着盖面的法线贴在上面，略微陷进去一点
      const spots = [];
      for (let k = 0; k < 9; k++) {
        const r = 0.36 * Math.sqrt((k + 0.5) / 9);
        spots.push([r + R(-0.01, 0.01), k * 2.39996 + R(-0.12, 0.12), 0.062 - 0.03 * r + R(-0.004, 0.004)]);
      }
      for (const [r, a, sr] of spots) {
        const [y, nr, ny] = capAt(r), ca = Math.cos(a), sa = Math.sin(a);
        mu.n.set(nr * ca, ny, nr * sa);
        mu.q.setFromUnitVectors(mu.up, mu.n);
        mu.l.compose(mu.p.set(r * ca - mu.n.x * 0.012, y - ny * 0.012, r * sa - mu.n.z * 0.012), mu.q, mu.s.set(sr * 2, sr * 1.2, sr * 2));
        B.add(spotGeo, K.spot, mu.w.multiplyMatrices(mu.cap, mu.l));
      }
    };
    // 脚下露一小片泥土：直接改写泥土遮罩（只改露土程度，不改干湿），地面与草叶都按它变
    const sImg = soil.tex.image, MW = sImg.width, MH = sImg.height, sData = sImg.data;
    const paint = (cx, cz, rad) => {
      const i0 = Math.max(0, Math.floor((cx - rad - soil.X0) / (soil.X1 - soil.X0) * MW)), i1 = Math.min(MW - 1, Math.floor((cx + rad - soil.X0) / (soil.X1 - soil.X0) * MW));
      const j0 = Math.max(0, Math.floor((cz - rad - soil.Z0) / (soil.Z1 - soil.Z0) * MH)), j1 = Math.min(MH - 1, Math.floor((cz + rad - soil.Z0) / (soil.Z1 - soil.Z0) * MH));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const d = Math.hypot(soil.X0 + (i + 0.5) / MW * (soil.X1 - soil.X0) - cx, soil.Z0 + (j + 0.5) / MH * (soil.Z1 - soil.Z0) - cz);
          const t = Math.min(1, Math.max(0, (rad - d) / (rad * 0.6))), o = (j * MW + i) * 4;
          if (t > 0) sData[o] = Math.max(sData[o], Math.round(t * t * (3 - 2 * t) * 255));
        }
      }
    };
    // 选点：固定种子的均匀撒点（spread）。整片草地铺开 18 丛，不扎堆、不留大块空白；
    // 避开铺装、积水、碰撞体（花坛、树、物件），丛与丛之间至少隔 5 米，生命之树脚下留空
    const lawnSpot = (x, z, m) => !hard(x, z) && !hard(x + m, z) && !hard(x - m, z) && !hard(x, z + m) && !hard(x, z - m)
      && !inPuddle(x, z, 1.3) && !overlaps(cols, x, z, 0.9, 0, 0.6)
      && Math.hypot(x - W.tree.x, z - W.tree.z) > 3.4 && Math.hypot(x - W.tree2.x, z - W.tree2.z) > 3.4;
    let seedM = 48271;
    const mr = (a = 1, b) => { seedM = (seedM * 16807) % 2147483647; const r = seedM / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
    for (const [x, z] of spread(mr, 18, (x, z) => lawnSpot(x, z, 0.45), 14, [], 5)) {
      const n = 1 + Math.floor(mr() * 2.6), s0 = mr(0.22, 0.32), a0 = mr(TAU), kind = mr() < 0.55 ? 0 : mr() < 0.67 ? 1 : 2;
      for (let i = 0; i < n; i++) {
        // 第 2、3 朵挨着第一朵，盖缘之间留一点缝
        const s = i ? s0 * mr(0.55, 0.8) : s0, d = i ? 0.44 * s0 + 0.44 * s + mr(0.02, 0.07) : 0, a = a0 + i * 2.4 + mr(-0.4, 0.4);
        const mx = x + Math.cos(a) * d, mz = z + Math.sin(a) * d;
        mushroom(mx, 0, mz, s, mr(TAU), 0.03 + mr() * 0.06, kind);
        MUSHROOMS.push([mx, mz, s]);
        paint(mx, mz, 0.44 * s + 0.3);
      }
    }
    // 树根泥土上的蘑菇：每棵近景树的树脚 1～2 丛（每丛 1～3 朵），用按树的位置取种子的独立随机序列
    for (const [tx, tz, tr, tn] of TREE_SOIL) {
      let seedT = treeSeed(tx, tz, 1);
      const trr = (a = 1, b) => { seedT = (seedT * 16807) % 2147483647; const r = seedT / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
      for (let c = 0, a0 = trr(TAU); c < tn; c++, a0 += trr(1.9, 3.4)) { // 几丛错开摆
        const d0 = tr * trr(1.45, 2.1), x = tx + Math.cos(a0) * d0, z = tz + Math.sin(a0) * d0;
        if (hard(x, z) || inPuddle(x, z, 1.3) || overlaps(cols, x, z, 0.5, 0, 0.6)) continue;
        const n = 1 + Math.floor(trr() * 2.6), s0 = trr(0.24, 0.36), kind = trr() < 0.55 ? 0 : trr() < 0.67 ? 1 : 2;
        for (let i = 0; i < n; i++) {
          // 第 2、3 朵挨着第一朵，盖缘之间留一点缝
          const s = i ? s0 * trr(0.55, 0.8) : s0, d = i ? 0.44 * s0 + 0.44 * s + trr(0.02, 0.07) : 0, a = a0 + i * 2.4 + trr(-0.4, 0.4);
          const mx = x + Math.cos(a) * d, mz = z + Math.sin(a) * d;
          mushroom(mx, 0, mz, s, trr(TAU), 0.03 + trr() * 0.06, kind, trr);
          MUSHROOMS.push([mx, mz, s]);
          paint(mx, mz, 0.44 * s + 0.3);
        }
      }
    }
    soil.tex.needsUpdate = true;
    W.mushrooms = MUSHROOMS; // 调试 / 测试用
  }

  // ---------- 提灯 ----------
  // 放在南北小路与广场的路缘内侧、草地上，以及僵尸家门口的马路上（少量）；东西大路两侧改放路灯，这条路上不再放提灯。
  // 候选点先排好，再过滤：离最近的路灯不足 7 米（路灯自己的光还够亮）的不放、落在积水里的不放、
  // 与碰撞体（沙袋堆、手推车、长椅、花架立柱、树、泳池……）重叠的不放、贴着出生点的不放；剩下的随机抽，
  // 抽中的两盏至少隔 5.5 米（草地上隔 9 米、马路上隔 7 米），每组有上限。
  const LAN_K = 1.2; // 提灯的整体缩放（高约 0.63 米）
  const LAN_R = 6.5; // 提灯的照射半径（米）
  const LAN_COLORS = [0xb5382c, 0x2f7f86, 0xd8a02a, 0x2d4f86, 0x3f7d47, 0xe6dcc4]; // 油壶的釉色
  const LANTERNS = []; // 提灯玻璃罩的位置（x, y, z）：夜晚的小光晕用
  const GRASS_LANTERNS = []; // 草地上的提灯（x, z）：草叶在灯脚让开一圈
  // 草地上固定的几盏 [x, z, 配色, 朝向]：不参与随机抽取，随机提灯离它们不到 9 米就不再放
  const FIXED_LANTERNS = [
    [12.76, 12.59, 1, 0.6], // 广场东南、凉亭与木箱花坛之间的草坪
    [-20.98, 9.32, 2, 2.0], // 植物家院子东南：越过白色尖桩篱笆看过去，大树与花园小矮人之间的草坪
  ];
  /** 提灯：铁皮底圈 + 釉色油壶 + 黄铜灯头 + 自发光玻璃罩 + 腰箍 + 两侧通气管 + 灯帽 + 竖起的提梁（朝 yaw 方向）；y0 是所在地面的高度。
   *  stem > 0：立在坡屋面上——底圈下加一根这么长的短铁杆插进瓦面，灯本身保持竖直（不跟着屋面倾斜），也不画接地阴影 */
  function lantern(x, z, ci, yaw, y0, stem = 0) {
    const k = LAN_K, IRON = 0x3a3f47, BRASS = 0xc99b3f, cy = Math.cos(yaw), sy = Math.sin(yaw);
    if (stem > 0) cyl(0.03 * k, 0.03 * k, stem, IRON, x, y0 - stem / 2, z, 0, 0, 0, 8); // 短铁杆
    cyl(0.105 * k, 0.125 * k, 0.03 * k, IRON, x, y0 + 0.015 * k, z, 0, 0, 0, 10); // 底圈
    sph(0.125 * k, LAN_COLORS[ci], x, y0 + 0.1 * k, z, 1, 0.62, 1, 'metal'); // 油壶
    cyl(0.055 * k, 0.07 * k, 0.035 * k, BRASS, x, y0 + 0.185 * k, z, 0, 0, 0, 10, 'metal'); // 灯头
    sph(0.095 * k, 0xffd27a, x, y0 + 0.285 * k, z, 1, 1.12, 1, 'glow'); // 玻璃罩：自发光，昼夜常亮
    cyl(0.1 * k, 0.1 * k, 0.012 * k, BRASS, x, y0 + 0.285 * k, z, 0, 0, 0, 12, 'metal'); // 腰箍
    cyl(0.05 * k, 0.092 * k, 0.05 * k, IRON, x, y0 + 0.405 * k, z, 0, 0, 0, 10); // 灯帽
    cyl(0.03 * k, 0.04 * k, 0.03 * k, IRON, x, y0 + 0.445 * k, z, 0, 0, 0, 8); // 帽顶
    for (const s of [-1, 1]) cyl(0.011 * k, 0.011 * k, 0.25 * k, IRON, x + s * cy * 0.112 * k, y0 + 0.29 * k, z - s * sy * 0.112 * k, 0, 0, 0, 6); // 通气管
    B.add(torusGeo(0.112 * k, 0.007 * k, Math.PI, 12), IRON, compose(x, y0 + 0.415 * k, z, 0, yaw, 0), 'metal'); // 提梁
    if (!(stem > 0)) aoBlob(x, z, 0.12 * k, 0.12 * k, 0, 0.4, 0.2 * k); // 脚下的接地阴影
  }
  /** 按种子随机抽一批提灯：[x, z, 配色, 朝向, 地面高度]（只算不改场景；调试钩子里可以换种子重抽） */
  function placeLanterns(seed) {
    let s = Math.max(1, Math.floor(seed) % 2147483647);
    const rnd = () => (s = (s * 16807) % 2147483647) / 2147483647;
    const off = 2 - 0.36; // 离路中心线的距离：灯脚离路缘石内沿约 0.2 米
    // 五组候选点：北、南小路（路缘内侧），广场路缘环内侧，草地，僵尸家门口的马路；caps = 每组最多几盏，gaps = 两盏之间至少隔几米（距离的平方）
    const groups = [[], [], [], [], []], caps = [3, 3, 2, 10, 4], gaps = [30.25, 30.25, 30.25, 81, 49];
    for (let z = -23.3; z <= -11; z += 0.5) for (const sg of [-1, 1]) groups[0].push([sg * off, z, 0.012]);
    for (let z = 11; z <= 22.3; z += 0.5) for (const sg of [-1, 1]) groups[1].push([sg * off, z, 0.012]);
    for (let a = 0; a < 360; a += 2) { // 广场路缘环内侧（半径 10 米），避开四个小路入口；东西入口附近离大路的路灯不足 7 米，会被下面的过滤掉
      if (Math.abs(((a + 45) % 90) - 45) < 14) continue;
      groups[2].push([Math.cos(a * Math.PI / 180) * 10, Math.sin(a * Math.PI / 180) * 10, 0.012]);
    }
    for (let i = 0; i < 1200; i++) groups[3].push([-43 + rnd() * 72.2, -31 + rnd() * 62, 0]); // 草地
    for (let i = 0; i < 300; i++) groups[4].push([32.2 + rnd() * 13, -31 + rnd() * 62, 0.02]); // 马路：沥青路面（x 31.5~46，高 2 厘米）
    const spawns = [...W.spawns.plants, ...W.spawns.zombies];
    const ok = ([x, z]) => {
      for (const [lx, lz] of LAMPS) if ((x - lx) ** 2 + (z - lz) ** 2 < 49) return false;
      for (const [fx, fz] of FIXED_LANTERNS) if ((x - fx) ** 2 + (z - fz) ** 2 < 81) return false; // 固定的几盏 9 米内不再随机放（与草地上的间距一致）
      for (const [px, pz] of spawns) if ((x - px) ** 2 + (z - pz) ** 2 < 1.69) return false;
      if (inPuddle(x, z, 1.5) || overlaps(cols, x, z, 0.32, 0, 0.7)) return false;
      return Math.hypot(x - 36.2, z + 19) > 0.9; // 井盖上不放
    };
    const shuffle = (a) => { for (let i = a.length - 1; i > 0; i--) { const j = Math.floor(rnd() * (i + 1)), t = a[i]; a[i] = a[j]; a[j] = t; } return a; };
    const out = [];
    const far = ([x, z], g2) => out.every(([ox, oz]) => (x - ox) ** 2 + (z - oz) ** 2 >= g2);
    // 按「北小路 → 南小路 → 广场 → 马路 → 草地」的顺序逐组抽：先抽的组先占位置，抽满本组上限为止（南北小路因此各至少有一盏）
    for (const g of [0, 1, 2, 4, 3]) {
      let n = 0;
      for (const c of shuffle(groups[g].filter((p) => ok(p) && (g !== 3 || !hard(p[0], p[1]))))) {
        if (n >= caps[g] || out.length >= LAN_N - FIXED_LANTERNS.length - 2) break; // 留出草地固定的几盏和屋顶两盏的格子
        if (far(c, gaps[g])) { out.push(c); n++; }
      }
    }
    return out.map(([x, z, y0]) => [x, z, Math.floor(rnd() * LAN_COLORS.length), rnd() * TAU, y0]);
  }
  {
    const list = placeLanterns(1 + Math.floor(rand() * 2147483646));
    list.forEach(([x, z, ci, yaw, y0], i) => {
      lantern(x, z, ci, yaw, y0);
      LANTERNS.push([x, y0 + 0.285 * LAN_K, z]);
      if (y0 === 0) GRASS_LANTERNS.push([x, z]);
      LAN_U.uLanPos.value[i].set(x, y0 + 0.36 * LAN_K, z, 1 / (LAN_R * LAN_R));
    });
    // 草地上固定的几盏：不参与随机抽取；y0 = 0，草叶在灯脚让开一圈
    let i = list.length; // 随机的那批占了前 list.length 格
    for (const [x, z, ci, yaw] of FIXED_LANTERNS) {
      lantern(x, z, ci, yaw, 0);
      LANTERNS.push([x, 0.285 * LAN_K, z]);
      GRASS_LANTERNS.push([x, z]);
      LAN_U.uLanPos.value[i++].set(x, 0.36 * LAN_K, z, 1 / (LAN_R * LAN_R));
    }
    // 植物家屋顶上的两盏：位置固定（不参与随机抽取），一盏在北披屋的单坡顶上，一盏在主屋东坡。
    // y0 是瓦面高度：披屋瓦面 5.75 + (z + 17.23) × 0.2135（外檐 4.81 米、靠主屋 6.71 米），主屋东坡瓦面 10.73 − (x + 36.42) × 0.839（檐口 7.94 米、屋脊 13.73 米）。
    // 底圈比瓦面高出 stem：坡越陡留得越多（40° 的主屋留 0.26 米，12° 的披屋留 0.12 米），瓦片下缘翘起的 8 厘米才不会顶到底圈；铁杆再往下插进瓦里
    for (const [x, z, ci, yaw, y0, stem] of [[-37.46, -19.18, 1, 0.7, 5.75 + (-19.18 + 17.23) * 0.2135, 0.12], [-34.85, 4.21, 0, 2.3, 10.73 - (-34.85 + 36.42) * 0.839, 0.26]]) {
      lantern(x, z, ci, yaw, y0, 0.45 + stem);
      LANTERNS.push([x, y0 + 0.285 * LAN_K, z]);
      LAN_U.uLanPos.value[i++].set(x, y0 + 0.36 * LAN_K, z, 1 / (LAN_R * LAN_R));
    }
    W.lanterns = { list, place: placeLanterns, lights: LAN_U }; // 调试用：可换种子重抽（place），或在控制台里改 uLanCol 现场调亮度与颜色
  }

  await tick('种植草叶与野花', 0.385);
  // ---------- 草叶与野花 ----------
  // 草叶分两套：新的几何体草叶（默认显示）与旧的贴图面片草（只在调试 / A-B 对比时显示）。
  // 低频噪声让草长得有高有低，间或夹杂一丛高草。
  const uTime = { value: 0 };
  {
    // 旧的贴图面片草：每簇 3 张交叉的透明裁切面片，实例化绘制；顶点着色器里随风摆动，法线统一朝上。
    // 密度随画质变化（高约 9 簇/㎡），稀疏处露出地面。
    const cell = quality === 'low' ? 0.66 : quality === 'medium' ? 0.46 : 0.34;
    const geo = clumpGeo(3);
    const grassCards = new THREE.Group(), grassBlades = new THREE.Group();
    grassCards.visible = false;
    root.add(grassCards, grassBlades);
    const mats = [grassMat(bladeTex(11, false), uTime), grassMat(bladeTex(29, false), uTime), grassMat(bladeTex(53, false), uTime), grassMat(bladeTex(71, true), uTime)];
    const lists = [[], [], [], []];
    const lush = (x, z) => 0.5 + 0.5 * Math.sin(x * 0.23 + 1.3) * Math.sin(z * 0.19 + 0.4) + 0.25 * Math.sin(x * 0.07 - z * 0.11 + 2.1);
    for (let x = -45.4; x < 29.2; x += cell) {
      for (let z = -33.4; z < 33.4; z += cell) {
        const px = x + rand(cell), pz = z + rand(cell);
        if (hard(px, pz) || inPuddle(px, pz, 1.3) || overlaps(cols, px, pz, 0.3, 0, 0.5)) continue;
        const L = lush(px, pz);
        if (rand() > 0.55 + L * 0.5) continue; // 稀疏处露出地面
        const tall = rand() < 0.014;
        const w = tall ? rand(0.34, 0.5) : rand(0.44, 0.66);
        const h = tall ? rand(0.5, 0.78) : rand(0.2, 0.34) * (0.8 + L * 0.75);
        const b = rand(0.8, 1.12);
        lists[tall ? 3 : Math.floor(rand() * 3)].push(px, pz, rand(TAU), w, h, b * rand(0.94, 1.08), b, b * rand(0.88, 1.06));
      }
    }
    const m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(), p = new THREE.Vector3(), s = new THREE.Vector3(), col = new THREE.Color();
    let total = 0;
    lists.forEach((L, vi) => {
      const n = L.length / 8;
      if (!n) return;
      total += n;
      const mesh = new THREE.InstancedMesh(geo, mats[vi], n);
      for (let i = 0; i < n; i++) {
        const o = i * 8;
        m.compose(p.set(L[o], 0, L[o + 1]), q.setFromEuler(e.set(0, L[o + 2], 0)), s.set(L[o + 3], L[o + 4], L[o + 3]));
        mesh.setMatrixAt(i, m);
        mesh.setColorAt(i, col.setRGB(L[o + 5], L[o + 6], L[o + 7]));
      }
      mesh.receiveShadow = true;
      mesh.frustumCulled = false; // 实例遍布整张地图，包围球没有意义
      mesh.userData.noAO = true; // 半透明裁切面片不参与环境光遮蔽的法线通道
      grassCards.add(mesh);
    });
    W.grassCardCount = total;
    await tick('种植草叶与野花', 0.44);
    // ---- 几何体草叶 ----
    // 每片叶子是一小条带弧度的窄带（不是贴图面片）：根暗尖亮、横向拱起、随风摆动。
    // 按 8 米见方的地块实例化绘制，每帧按镜头位置决定每个地块画多少片：近处全密度，远处保留的叶片变少、叶片变宽，
    // 最远处高度渐隐到 0（露出地面贴图）。实例缓冲区按「疏密阈值」从小到大排列，画前 m 片就是保留阈值最小的 m 片，密度可以连续变化。
    {
      let seed = 20240607; // 固定种子：每次打开草长得一样（截图、回归可复现）
      const grand = (a = 1, b) => { seed = (seed * 16807) % 2147483647; const r = seed / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
      const T = 8, cellB = 0.34, per = (quality === 'low' ? 55 : quality === 'medium' ? 95 : 150) * cellB * cellB; // 高 / 超高：每平方米约 150 片
      /** 这块草地在哪棵树的树根泥土上（没有就是 null）：泥土里照样长草——露土程度只算一半（比裸土上密、高，比草坪稀一些，叶间看得见土） */
      const treeAt = (x, z) => {
        for (let i = 0; i < TREE_SOIL.length; i++) {
          const t = TREE_SOIL[i], dx = x - t[0], dz = z - t[1], r1 = t[2] * 2.6;
          if (dx * dx + dz * dz < r1 * r1) return t;
        }
        return null;
      };
      for (const t of TREE_SOIL) t[5] = trunkOf(t); // 树干的碰撞体（此时都已登记）
      const tiles = new Map(), tileY = new Map([[9999, FT_BED.y]]); // tileY：地块整体抬高多少（喷泉花坛 9 厘米；木箱花坛抬到土面）
      /** 蘑菇脚边的草叶高度倍率：菌盖外沿以外一小圈不长草（0），再往外逐渐变矮，更远处就是正常高度（1） */
      const mushScale = (x, z) => {
        let k = 1;
        for (let i = 0; i < MUSHROOMS.length; i++) {
          const m = MUSHROOMS[i], dx = x - m[0], dz = z - m[1], r0 = m[2] * 0.44 + 0.09, d2 = dx * dx + dz * dz;
          if (d2 >= (r0 + 0.45) * (r0 + 0.45)) continue;
          const d = Math.sqrt(d2);
          if (d < r0) return 0;
          k = Math.min(k, 0.22 + 0.78 * (d - r0) / 0.45);
        }
        return k;
      };
      /** 草地提灯脚边的草叶高度倍率：灯脚一小圈不长草（0），再往外逐渐变矮，更远处就是正常高度（1） */
      const lanScale = (x, z) => {
        let k = 1;
        for (let i = 0; i < GRASS_LANTERNS.length; i++) {
          const l = GRASS_LANTERNS[i], dx = x - l[0], dz = z - l[1], r0 = 0.14 * LAN_K, d2 = dx * dx + dz * dz;
          if (d2 >= (r0 + 0.4) * (r0 + 0.4)) continue;
          const d = Math.sqrt(d2);
          if (d < r0) return 0;
          k = Math.min(k, 0.3 + 0.7 * (d - r0) / 0.4);
        }
        return k;
      };
      let acc = 0, bTotal = 0, rowN = 0;
      for (let x = -45.4; x < 29.2; x += cellB) {
        // 草坪有 220 行，每 73 行让出一帧（await 不改变循环顺序，随机序列与原来完全一样）
        if (rowN === 73 || rowN === 146) await tick('种植草叶与野花', 0.44 + 0.12 * rowN / 220);
        rowN++;
        for (let z = -33.4; z < 33.4; z += cellB) {
          const px = x + grand(cellB), pz = z + grand(cellB);
          const ts = treeAt(px, pz); // 这块草地在哪棵树的树根泥土上：查碰撞时不算这棵树自己的树干，草一直长到树根外沿
          if (hard(px, pz) || inPuddle(px, pz, 1.3) || overlaps(cols, px, pz, 0.3, 0, 0.5, 0, ts && ts[5])) continue;
          const L = lush(px, pz), sm = soil.at(px, pz) * (ts ? 0.5 : 1); // sm：这里的露土程度——土上的草长得矮、留得少；树根泥土上只算一半
          const key = Math.floor((px + 45.4) / T) * 100 + Math.floor((pz + 33.4) / T);
          let arr = tiles.get(key);
          if (!arr) tiles.set(key, arr = []);
          acc += per;
          const n = Math.floor(acc);
          acc -= n;
          for (let i = 0; i < n; i++) {
            // 中线（弯曲平面内，横向 = 朝向方向）：lat(t) = H·(sinθ0·t + ½k·cosθ0·t²)，up(t) = H·(cosθ0·t − ½k·sinθ0·t²)；
            // θ0 是根部的倾角，k 是到叶尖累计转过的角度。四个系数在这里算好，顶点着色器里就不用三角函数了
            const tall = grand() < 0.02, rnd = grand(), yaw = grand(TAU);
            const h = (tall ? grand(0.55, 0.8) : grand(0.22, 0.4) * (0.8 + L * 0.7)) * (1 - 0.6 * sm * sm);
            const k = tall ? grand(0.25, 0.8) : grand(0.15, 1.05);
            const th0 = (rnd - 0.3) * 0.45, s0 = Math.sin(th0), c0 = Math.cos(th0);
            const bx = px + grand(cellB), bz = pz + grand(cellB), hm = h * mushScale(bx, bz) * lanScale(bx, bz); // 蘑菇与提灯脚边让开一圈（随机数抽取的顺序不变，草坪其余部分和原来一模一样）
            const wd = tall ? grand(0.03, 0.04) : grand(0.02, 0.031); // 叶宽（先抽随机数：树根外沿以内的叶片直接跳过，不影响后面的草）
            if (ts && (bx - ts[0]) ** 2 + (bz - ts[1]) ** 2 < ts[4] * ts[4]) continue; // 树根外沿以内是树干，不长草
            arr.push(bx, bz, Math.cos(yaw), Math.sin(yaw), hm * c0, hm * s0, hm * 0.5 * k * c0, -hm * 0.5 * k * s0,
              wd, rnd, sm, ts ? ts[6](bx, bz) - 0.012 : 0); // 最后一个值：根部抬高多少（土坡上的草叶站到土坡表面）
          }
        }
      }
      await tick('种植草叶与野花', 0.56);
      // ---- 花坛里的草叶 ----
      // 喷泉四周那圈花坛（FT_BED）是广场上的草地：上面的循环按「广场铺装」把它排除了，这里单独生成一遍。
      // 用自己的随机序列、作为最后一个地块加进去——草坪其余部分（包括各地块的疏密顺序）和原来一模一样。
      // 叶片只长在花坛那一圈里；茎脚留一圈空隙、稍远处矮一些（花从草丛的缝隙里长出来）；整块地面比草坪高 9 厘米。
      {
        const inBed = (x, z) => { const r = Math.hypot(x, z); return r > FT_BED.r0 + 0.21 && r < FT_BED.r1 - 0.1; };
        /** 花茎脚边的草叶高度倍率：紧挨着茎的一小圈不长草（0），稍远处矮一些，再远就是正常高度（1） */
        const bedScale = (x, z) => {
          const R = 0.16;
          let k = 1;
          for (let i = 0; i < FT_FLOWERS.length; i++) {
            const f = FT_FLOWERS[i], dx = x - f[0], dz = z - f[1], d2 = dx * dx + dz * dz;
            if (d2 > R * R) continue;
            const d = Math.sqrt(d2);
            if (d < f[2]) return 0;
            k = Math.min(k, 0.55 + 0.45 * (d - f[2]) / (R - f[2]));
          }
          return k;
        };
        let seedB = 90517;
        const grandB = (a = 1, b) => { seedB = (seedB * 16807) % 2147483647; const r = seedB / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
        const arr = [];
        let accB = 0;
        for (let x = -6; x < 6; x += cellB) {
          for (let z = -6; z < 6; z += cellB) {
            const px = x + grandB(cellB), pz = z + grandB(cellB), L = lush(px, pz);
            accB += per; // 与草坪同一密度（高画质每平方米约 150 片）
            const n = Math.floor(accB);
            accB -= n;
            for (let i = 0; i < n; i++) {
              const bx = px + grandB(cellB), bz = pz + grandB(cellB);
              if (!inBed(bx, bz)) continue;
              const s = bedScale(bx, bz);
              if (s <= 0) continue;
              const tall = grandB() < 0.02, rnd = grandB(), yaw = grandB(TAU);
              const h = (tall ? grandB(0.55, 0.8) : grandB(0.22, 0.4) * (0.8 + L * 0.7)) * s;
              const k = tall ? grandB(0.25, 0.8) : grandB(0.15, 1.05);
              const th0 = (rnd - 0.3) * 0.45, s0 = Math.sin(th0), c0 = Math.cos(th0);
              // 每片 12 个值，与草坪的草叶同格式；最后一个是露土程度：花坛铺满草，恒为 0
              arr.push(bx, bz, Math.cos(yaw), Math.sin(yaw), h * c0, h * s0, h * 0.5 * k * c0, -h * 0.5 * k * s0, tall ? grandB(0.03, 0.04) : grandB(0.02, 0.031), rnd, 0, 0);
            }
          }
        }
        tiles.set(9999, arr); // 排在草坪各地块之后：上面各地块的随机顺序不受影响
        W.bed = { flowers: FT_FLOWERS.length, blades: arr.length / 12 }; // 花坛里的花与草叶数量（调试 / 测试用）
      }
      // ---- 木箱花坛里的草叶 ----
      // 花坛木箱的土面（PLANTER_BEDS）：每个木箱一个地块，整块抬高到土面高度；茎脚留一圈空隙、灌木脚下不长草。
      // 比草坪稀三成、矮一成：木箱里是泥土，草叶之间要看得见土。用自己的随机序列，草坪各地块不受影响。
      {
        let seedP = 55109;
        const grandP = (a = 1, b) => { seedP = (seedP * 16807) % 2147483647; const r = seedP / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
        let nP = 0;
        PLANTER_BEDS.forEach((bd, bi) => {
          const arr = [];
          let accP = 0;
          for (let lx = -bd.hx; lx < bd.hx; lx += cellB) {
            for (let lz = -bd.hz; lz < bd.hz; lz += cellB) {
              const px = lx + grandP(cellB), pz = lz + grandP(cellB), L = lush(bd.x + px, bd.z + pz);
              accP += per * 0.7;
              const n = Math.floor(accP);
              accP -= n;
              for (let i = 0; i < n; i++) {
                const bx = px + grandP(cellB), bz = pz + grandP(cellB);
                if (Math.abs(bx) > bd.hx || Math.abs(bz) > bd.hz) continue;
                const wx = bd.x + bd.c * bx + bd.s * bz, wz = bd.z - bd.s * bx + bd.c * bz;
                // 茎脚留空隙（紧挨着茎的一小圈不长草，稍远处矮一些）；灌木脚下不长草
                let s = 1;
                for (const f of bd.flowers) {
                  const dx = wx - f[0], dz = wz - f[1], d2 = dx * dx + dz * dz;
                  if (d2 > 0.0256) continue;
                  const d = Math.sqrt(d2);
                  if (d < f[2]) { s = 0; break; }
                  s = Math.min(s, 0.55 + 0.45 * (d - f[2]) / (0.16 - f[2]));
                }
                if (s > 0) for (const sh of bd.shrubs) if ((wx - sh[0]) ** 2 + (wz - sh[1]) ** 2 < (sh[2] * 0.8) ** 2) { s = 0; break; }
                if (s <= 0) continue;
                const tall = grandP() < 0.02, rnd = grandP(), yaw = grandP(TAU);
                const h = (tall ? grandP(0.5, 0.72) : grandP(0.2, 0.36) * (0.8 + L * 0.7)) * s * 0.9;
                const k = tall ? grandP(0.25, 0.8) : grandP(0.15, 1.05);
                const th0 = (rnd - 0.3) * 0.45, s0 = Math.sin(th0), c0 = Math.cos(th0);
                // 每片 12 个值，与草坪的草叶同格式；最后一个是露土程度：木箱里铺满草，恒为 0
                arr.push(wx, wz, Math.cos(yaw), Math.sin(yaw), h * c0, h * s0, h * 0.5 * k * c0, -h * 0.5 * k * s0, tall ? grandP(0.03, 0.04) : grandP(0.02, 0.031), rnd, 0, 0);
              }
            }
          }
          tiles.set(9000 + bi, arr);
          tileY.set(9000 + bi, bd.y);
          nP += arr.length / 12;
        });
        W.planters = { beds: PLANTER_BEDS.length, flowers: PLANTER_BEDS.reduce((a, b) => a + b.flowers.length, 0), blades: nP }; // 木箱花坛里的花与草叶数量（调试 / 测试用）
      }
      const mat = bladeMat(uTime), base = [bladeGeo(3), bladeGeo(2), bladeGeo(1)], list = [];
      for (const [tk, arr] of tiles) { // tk：地块编号（循环体里另有一个同名的 key 数组，别用这个名字）

        const n = arr.length / 12;
        bTotal += n;
        // 疏密阈值：每片叶子先抽一个随机数，露土的地方除以「保留比例」（成片的裸土上最多只留 7%，过渡带里逐渐变稀）——土上的草先消失。
        // 再按这个数从小到大排好（计数排序），依次分配阈值：缓冲区前 m 片恰好是阈值最小的 m 片，
        // 画多少片（instanceCount）就保留多少，密度可以连续变化
        const key = new Uint16Array(n), cnt = new Uint32Array(4098), order = new Uint32Array(n);
        for (let i = 0; i < n; i++) { const b = Math.min(4096, (grand() / (1 - 0.93 * Math.pow(arr[i * 12 + 10], 1.5)) * 4096) | 0); key[i] = b; cnt[b + 1]++; }
        for (let b = 0; b < 4097; b++) cnt[b + 1] += cnt[b];
        for (let i = 0; i < n; i++) order[cnt[key[i]]++] = i;
        const gFrac = cnt[4096] / n; // 阈值小于 1 的比例：草地上的叶片（裸土上的只在近处画）
        const aA = new Float32Array(n * 4), aB = new Float32Array(n * 4), aC = new Float32Array(n * 4), aY = new Float32Array(n);
        let x0 = 1e9, x1 = -1e9, z0 = 1e9, z1 = -1e9;
        for (let i = 0; i < n; i++) {
          const o = order[i] * 12, q = i * 4;
          aA[q] = arr[o]; aA[q + 1] = arr[o + 1]; aA[q + 2] = arr[o + 2]; aA[q + 3] = arr[o + 3];
          aB[q] = arr[o + 4]; aB[q + 1] = arr[o + 5]; aB[q + 2] = arr[o + 6]; aB[q + 3] = arr[o + 7];
          aC[q] = arr[o + 8]; aC[q + 1] = arr[o + 9]; aC[q + 2] = (i + 0.5) / n; aC[q + 3] = arr[o + 10];
          aY[i] = arr[o + 11];
          if (arr[o] < x0) x0 = arr[o]; if (arr[o] > x1) x1 = arr[o];
          if (arr[o + 1] < z0) z0 = arr[o + 1]; if (arr[o + 1] > z1) z1 = arr[o + 1];
        }
        const sph = new THREE.Sphere(new THREE.Vector3((x0 + x1) / 2, 0.3, (z0 + z1) / 2), Math.hypot(x1 - x0, z1 - z0) / 2 + 0.9);
        const atA = new THREE.InstancedBufferAttribute(aA, 4), atB = new THREE.InstancedBufferAttribute(aB, 4), atC = new THREE.InstancedBufferAttribute(aC, 4), atY = new THREE.InstancedBufferAttribute(aY, 1);
        const geos = base.map((b) => {
          const g = new THREE.InstancedBufferGeometry();
          g.index = b.index;
          g.setAttribute('position', b.attributes.position);
          g.setAttribute('normal', b.attributes.normal);
          g.setAttribute('uv', b.attributes.uv);
          g.setAttribute('aA', atA);
          g.setAttribute('aB', atB);
          g.setAttribute('aC', atC);
          g.setAttribute('aY', atY);
          g.instanceCount = n;
          g.boundingSphere = sph;
          return g;
        });
        const mesh = new THREE.Mesh(geos[0], mat);
        mesh.receiveShadow = true;
        mesh.userData.noAO = true;
        grassBlades.add(mesh);
        mesh.position.y = tileY.get(tk) || 0; // 喷泉花坛与木箱花坛：整块地面抬高（着色器按实例属性算位置，这里抬高网格）
        list.push({ mesh, geos, n, g: gFrac, cx: sph.center.x, cz: sph.center.z, hx: (x1 - x0) / 2, hz: (z1 - z0) / 2 });
      }
      const D0 = GRASS_LOD.value.x, FAR = GRASS_LOD.value.z;
      /** 每帧渲染前调用：按镜头位置决定每个地块画多少片草叶、用几段的几何体（近 3 段、中 2 段、远 1 段）。
       *  lodBias：距离倍率，倒影通道里放大（倒影模糊，看不清细节，画得更稀更宽），画完恢复成 1 */
      W.grassUpdate = (camera, lodBias = 1) => {
        camera.updateMatrixWorld();
        const e = camera.matrixWorld.elements, cx = e[12], cz = e[14];
        for (let i = 0; i < list.length; i++) {
          const t = list[i];
          const dx = Math.max(0, Math.abs(cx - t.cx) - t.hx), dz = Math.max(0, Math.abs(cz - t.cz) - t.hz);
          const d = Math.sqrt(dx * dx + dz * dz) * lodBias;
          // 草地面积上保留 f 比例的叶片：缓冲区里草地的叶片占 gFrac，所以要画 n·f/gFrac 片（不超过全部）
          const m = d >= FAR ? 0 : Math.min(t.n, Math.ceil(t.n * Math.min(1, (D0 * D0) / Math.max(d * d, 0.0001) / t.g)));
          t.mesh.visible = m > 0;
          if (!m) continue;
          t.mesh.geometry = t.geos[d < D0 * 1.15 ? 0 : d < D0 * 3 ? 1 : 2];
          t.mesh.geometry.instanceCount = m;
        }
      };
      W.grassCount = bTotal;
      /** 调试 / A-B 测试用：'blades' = 几何体草叶（默认），'cards' = 旧的贴图面片草 */
      W.setGrass = (mode) => { grassBlades.visible = mode !== 'cards'; grassCards.visible = mode === 'cards'; };
      W.grassInfo = () => {
        let v = 0, c = 0;
        for (const t of list) if (t.mesh.visible) { c++; v += t.mesh.geometry.instanceCount * t.mesh.geometry.attributes.position.count; }
        return { tiles: list.length, visible: c, verts: v, blades: bTotal };
      };
      if (W.reflect) { W.reflect.grassUpdate = W.grassUpdate; W.reflect.lodBias = 3.5; }
      if (W.poolReflect) { W.poolReflect.grassUpdate = W.grassUpdate; W.poolReflect.lodBias = 2.5; }
    }
    // 草地上的野花：和喷泉花坛、木箱花坛是同一种 8 瓣花。茎比草叶高，花冠探出草丛（原来的小球花矮，藏在草里）。
    // 固定种子的均匀撒点（spread）：先铺开几十个小花丛（每丛 4～7 朵），再往花丛之间的空当里零散补一些；
    // 避开铺装、积水、碰撞体、裸土（按压低前的遮罩：角上原本是裸土的地方不长花）和蘑菇脚下，生命之树脚下留空
    let seedW = 73911;
    const wr = (a = 1, b) => { seedW = (seedW * 16807) % 2147483647; const r = seedW / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
    const wildOk = (x, z) => !hard(x, z) && !inPuddle(x, z, 1.3) && !overlaps(cols, x, z, 0.7, 0, 0.6) && soilKeep(x, z) <= 0.45
      && Math.hypot(x - W.tree.x, z - W.tree.z) > 3.4 && Math.hypot(x - W.tree2.x, z - W.tree2.z) > 3.4
      && !MUSHROOMS.some((m) => (x - m[0]) ** 2 + (z - m[1]) ** 2 < (m[2] * 0.44 + 0.45) ** 2);
    const blooms = [];
    for (const [cx, cz] of spread(wr, 46, wildOk, 12, [], 4)) {
      // 每丛 4～7 朵，按黄金角散在丛中心周围一米多见方里，朵与朵之间至少隔半米
      const n = 4 + Math.floor(wr() * 4), R = wr(0.8, 1.5), a0 = wr(TAU);
      for (let i = 0, g = 0; i < n && g < 40; g++) {
        const a = a0 + i * 2.39996 + wr(-0.5, 0.5), d = R * (0.25 + 0.75 * Math.sqrt(wr())), x = cx + Math.cos(a) * d, z = cz + Math.sin(a) * d;
        if (!wildOk(x, z) || blooms.some((p) => (p[0] - x) ** 2 + (p[1] - z) ** 2 < 0.3)) continue;
        blooms.push([x, z]);
        i++;
      }
    }
    spread(wr, 130, wildOk, 8, blooms, 1.2); // 零散的：落在离任何一朵花最远的地方，把花丛之间的空当填上
    const WILD = [];
    for (const [x, z] of blooms) {
      const r = wr();
      FLOWERS.bloom(x, 0, z, 0.45 + r * 0.2, FLOWER_COLORS[Math.floor(wr() * FLOWER_COLORS.length)], 1.2 - r * 0.35);
      BLOOMS.push(x, z); // 蝴蝶围着它们飞
      WILD.push(x, z);
    }
    // 树根泥土上的花：每棵近景树的树脚一圈 6～8 朵，用按树的位置取种子的独立随机序列（排在野花之后，不影响原来的花）
    for (const [tx, tz, tr, , rb, trunk, moundY] of TREE_SOIL) {
      let seedT = treeSeed(tx, tz, 2);
      const fr = (a = 1, b) => { seedT = (seedT * 16807) % 2147483647; const r = seedT / 2147483647; return b === undefined ? r * a : a + r * (b - a); };
      const mine = [];
      /** 这朵花能不能种：不在铺装、积水、别的碰撞体（不算这棵树自己的树干）上，也不在别的花和蘑菇脚下 */
      const ok = (x, z) => !hard(x, z) && !inPuddle(x, z, 1.3) && !overlaps(cols, x, z, 0.45, 0, 0.6, 0, trunk)
        && !mine.some((p) => (p[0] - x) ** 2 + (p[1] - z) ** 2 < 0.3) && !blooms.some((p) => (p[0] - x) ** 2 + (p[1] - z) ** 2 < 0.3)
        && !MUSHROOMS.some((m) => (x - m[0]) ** 2 + (z - m[1]) ** 2 < (m[2] * 0.44 + 0.3) ** 2);
      const put = (x, z) => {
        mine.push([x, z]);
        const r = fr();
        FLOWERS.bloom(x, moundY(x, z) - 0.01, z, 0.42 + r * 0.2, FLOWER_COLORS[Math.floor(fr() * FLOWER_COLORS.length)], 1.15 - r * 0.3);
        BLOOMS.push(x, z); // 蝴蝶围着它们飞
        WILD.push(x, z);
      };
      for (let i = 0, g = 0; i < 5 + Math.round(tr * 1.5) && g < 80; g++) { // 外圈
        const a = fr(TAU), d = tr * fr(1.35, 2.25), x = tx + Math.cos(a) * d, z = tz + Math.sin(a) * d;
        if (ok(x, z)) { put(x, z); i++; }
      }
      const d0 = rb + 0.08, d1 = Math.max(d0, 1.3 * tr);
      for (let i = 0, g = 0; i < 3 && g < 60; g++) { // 最内圈：紧贴树根外沿，长在土坡上
        const a = fr(TAU), d = d0 + fr() * (d1 - d0), x = tx + Math.cos(a) * d, z = tz + Math.sin(a) * d;
        if (ok(x, z)) { put(x, z); i++; }
      }
    }
    FLOWERS.flush(); // 草地野花这一批在这里合批
    W.wild = { flowers: WILD.length, at: WILD }; // 草地野花的位置（调试 / 测试用）
  }

  /** 树皮材质：比木板粗糙、凹凸更重。顶点色是按木纹贴图的平均色校正的（tintOf(…, 'wood')），
   *  这里把材质颜色设成两张贴图平均色之比，树干换成树皮后整体色调不变，只有纹理细节变了 */
  const barkMat = () => {
    const m = texMat('bark', 0.94, 1.5), a = AVG.wood, b = AVG.bark;
    if (a && b) m.color.setRGB(a.r / b.r, a.g / b.g, a.b / b.b);
    return m;
  };
  // 带贴图的合批材质：颜色贴图 + 由它生成的法线贴图（没有法线图时退回凹凸贴图）
  const texMat = (name, roughness, k) => {
    const map = TEX[name] || null, nrm = NRM[name] || null;
    const m = new THREE.MeshStandardMaterial({ vertexColors: true, map, roughness });
    if (nrm) { m.normalMap = nrm; m.normalScale.set(k, k); } else if (map) { m.bumpMap = map; m.bumpScale = k; }
    if (name === 'hedge') {
      // 树篱与树冠随风轻摆：位移是世界坐标的连续函数，相邻顶点一起动，不会把几何体扯开
      m.onBeforeCompile = (sh) => {
        sh.uniforms.uTime = uTime;
        sh.vertexShader = sh.vertexShader
          .replace('#include <common>', '#include <common>\nuniform float uTime;')
          .replace('#include <begin_vertex>', `#include <begin_vertex>
            {
              vec3 hp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
              float hk = smoothstep( 0.3, 3.0, hp.y );
              transformed.x += ( sin( uTime * 1.3 + hp.x * 0.35 + hp.z * 0.27 ) * 0.05 + sin( uTime * 2.6 + hp.x * 0.9 - hp.z * 0.7 ) * 0.02 ) * hk;
              transformed.z += cos( uTime * 1.1 + hp.x * 0.3 - hp.z * 0.33 ) * 0.04 * hk;
            }`);
      };
      m.customProgramCacheKey = () => 'hedge';
      m.defines = Object.assign({}, m.defines, { FOLIAGE: 1 }); // 叶片透光
      wrapMaterial(m);
    }
    return m;
  };
  /** 釉面陶瓷：漫反射底色上叠一层清漆（clearcoat）。瓷砖既有柔和的漫反射，又有清晰的镜面反射；
   *  折射率取 1.8，正对着看也有看得见的反光 */
  const glazeMat = (name, k) => {
    const map = name ? TEX[name] || null : null, nrm = name ? NRM[name] || null : null;
    const m = new THREE.MeshPhysicalMaterial({ vertexColors: true, map, roughness: 0.32, metalness: 0, ior: 1.8, clearcoat: 1, clearcoatRoughness: 0.07 });
    if (nrm) { m.normalMap = nrm; m.normalScale.set(k, k); }
    return m;
  };
  /** 金铜色金属（喷泉的池沿、水盘沿、喷头与顶部花瓣）：金属度比铁皮高、粗糙度更低，读得出是金属而不是漆面；
   *  金属度只取 0.42：再高的话天空的蓝色倒影会把金色染成橄榄色 */
  const brassMat = () => new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.28, metalness: 0.42 });
  /** 阳光响应：木头与屋瓦被太阳照到时更亮，并带一层宽光泽（只对太阳光生效，阴影与云影照常压暗）；
   *  amb 压低背阴面的环境光，让被晒的面与背阴面拉开差距。
   *  boost 漫反射增强（0.35 = 比标准 PBR 亮 35%），sheen 光泽强度，shin 光泽指数（越小越宽） */
  const SUNLIT_GLSL = `// 阳光响应：只对太阳光生效（方向与太阳重合的那盏平行光），阴影与云影照常压暗
uniform vec3 uSunlit; // x 漫反射增强  y 光泽强度  z 光泽指数
uniform float uSunAmb; // 环境光（天光与反弹光）系数：压低背阴面，被晒的面才显得亮
uniform float uGloss; // 天空 / 环境倒影的倍率\nuniform float uTileJit; // 每块瓦的微小歪斜（弧度）：相邻瓦片的明暗略有差别\nuniform float uLip; // 瓦片下缘的受光增量：下缘翘起、比瓦面中部略亮\nuniform vec2 uGlossMix; // 倒影的调色：x 去饱和（0 = 保留天空原色） y 染上瓦片自身颜色的比例\n#ifdef USE_TILE_LIP\nuniform samplerCube uRoofCube; // 屋瓦的倒影贴图：在主屋顶上方拍的静态场景立方体贴图\nuniform float uRoofK; // 倒影强度（0 = 不映）\n#endif\nfloat sunHash( float n ) { return fract( sin( n * 12.9898 ) * 43758.5453 ); }
#ifndef FOLIAGE
uniform vec3 uSunDirW;
#endif
#undef RE_Direct
#define RE_Direct RE_Direct_Sunlit
void RE_Direct_Sunlit( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
	RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	float sunK = step( 0.9995, dot( directLight.direction, normalize( ( viewMatrix * vec4( uSunDirW, 0.0 ) ).xyz ) ) );
	float ndl = saturate( dot( geometryNormal, directLight.direction ) );
	float ndv = saturate( dot( geometryNormal, geometryViewDir ) );
	float ndh = saturate( dot( geometryNormal, normalize( directLight.direction + geometryViewDir ) ) );
	// 漫反射：被太阳照到的面更亮，阴影里的面不变
	reflectedLight.directDiffuse += directLight.color * ( ndl * sunK * uSunlit.x * RECIPROCAL_PI ) * material.diffuseContribution;
	// 宽光泽：木头与瓦片被晒得发亮，掠射角更明显
	float gloss = ( 0.75 * pow( ndh, uSunlit.z ) + 0.25 * ndh * ndh ) * ( 0.3 + 0.7 * pow( 1.0 - ndv, 3.0 ) ); // 窄瓣 + 宽瓣：偏离镜面方向也能看到一点光泽
	reflectedLight.directSpecular += directLight.color * ( ndl * sunK * uSunlit.y * gloss ) * mix( vec3( 1.0 ), material.diffuseColor, 0.5 );
}`;
  const SUNLIT_TILE_GLSL = `float tileVar = 1.0;
float tileLip = 0.0;
float tileShade = 1.0;
#ifdef USE_TILE_LIP
	// 一块瓦在屏幕上占多少像素（沿瓦片长度方向：uv.x 从上缘 0 到下缘 1）
	float tilePx = 1.0 / max( fwidth( vTileUv.x ), 1e-5 );
	// 一块瓦不足 6~14 像素高时：每块瓦各自的差异（歪斜、下缘受光、上缘压暗）会混叠成横向条纹，镜头一动就闪，按像素占比淡出
	float nearK = smoothstep( 6.0, 14.0, tilePx );
#else
	float nearK = 1.0;
#endif
if ( uTileJit > 0.0 ) {
	// 每块瓦在合批时拿到一个编号（顶点色的第四个分量）：据此给每块瓦一个固定的微小歪斜，相邻瓦片的明暗略有差别
	#ifdef USE_COLOR_ALPHA
	float tid = floor( vColor.a * 255.0 );
	#else
	float tid = 0.0;
	#endif
	vec3 wn = inverseTransformDirection( normal, viewMatrix );
	vec3 wt = normalize( cross( vec3( 0.0, 1.0, 0.0 ), wn ) + vec3( 1e-4, 0.0, 0.0 ) );
	vec3 wb = cross( wn, wt );
	wn = normalize( wn + ( wt * ( sunHash( tid ) - 0.5 ) + wb * ( sunHash( tid + 31.7 ) - 0.5 ) ) * ( uTileJit * nearK ) );
	normal = normalize( ( viewMatrix * vec4( wn, 0.0 ) ).xyz );
	tileVar = mix( 1.0, 0.7 + 0.6 * sunHash( tid + 7.3 ), nearK );
	#ifdef USE_TILE_LIP
	// 釉面瓦的层次：下缘翘起、比瓦面中部略亮（每块瓦亮的程度不同）；上缘压在上一行瓦的下面，挨着的那一条略暗。
	// 过渡宽度至少 2 像素；细节在屏幕上不足 2~6 像素时按比例淡出，淡出后用整块瓦上的平均值代替：屋顶整体亮度不变，没有一条条亮线
	float lipW = max( 0.28, 2.0 / tilePx );
	float lipK = smoothstep( 2.0, 6.0, 0.28 * tilePx );
	float up = smoothstep( 0.15, 0.45, wn.y );
	tileLip = mix( 0.1, smoothstep( 1.0 - lipW, 1.0, vTileUv.x ) * ( 0.45 + 0.55 * sunHash( tid + 3.1 ) ), lipK ) * up;
	tileShade = mix( 0.96, mix( 0.8, 1.0, smoothstep( 0.22, 0.5, vTileUv.x ) ), lipK * up );
	#endif
}`;
  /** gloss 天空 / 环境倒影的倍率，tileJit 每块瓦的微小歪斜（弧度，0 = 不歪），lip 瓦片下缘的受光增量（0 = 不加），
   *  sat / tint 倒影的调色 */
  // 屋瓦的倒影（做法与红砖地面相同，见上面 paverMat 的那段）：掠射角越强越亮，映出周围的树、房子与天空
  const ROOF_U = { uRoofCube: { value: null }, uRoofK: { value: 0 } };
  const ROOF_REFL_GLSL = `
#ifdef USE_TILE_LIP
if ( uRoofK > 0.0 ) {
	float rNdv = saturate( dot( normal, normalize( vViewPosition ) ) );
	float rF = mix( 0.02, 0.5, pow( 1.0 - rNdv, 3.5 ) );
	vec3 rW = inverseTransformDirection( reflect( - normalize( vViewPosition ), normal ), viewMatrix );
	vec3 rRefl = textureLod( uRoofCube, rW, 1.0 ).rgb;
	outgoingLight = mix( outgoingLight, rRefl + reflectedLight.directSpecular, rF * uRoofK );
}
#endif
`;
  const sunlit = (m, boost, sheen, shin, amb = 1, gloss = 1, tileJit = 0, lip = 0, sat = 0, tint = 0) => {
    const u = { value: new THREE.Vector3(boost, sheen, shin) }, ua = { value: amb }, ug = { value: gloss }, uj = { value: tileJit }, ul = { value: lip }, um = { value: new THREE.Vector2(sat, tint) };
    m.userData.sunlit = u; // 运行时可在控制台里改：mesh.material.userData.sunlit.value.set( boost, sheen, shin )
    m.userData.sunAmb = ua;
    m.userData.sunGloss = ug;
    m.userData.tileJit = uj;
    m.userData.lip = ul;
    m.userData.glossMix = um;
    m.userData.roofK = ROOF_U.uRoofK;
    m.userData.roofCube = ROOF_U.uRoofCube;
    if (lip > 0) m.defines.USE_TILE_LIP = ''; // 只有屋瓦的着色器才编译瓦片的明暗细节（下缘受光、上缘压暗）
    m.onBeforeCompile = (sh) => {
      // 屋瓦：把每块瓦自带的 uv 传给片元（定位下缘用）
      if (lip > 0) sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec2 vTileUv;').replace('#include <uv_vertex>', '#include <uv_vertex>\n\tvTileUv = uv;');
      sh.uniforms.uSunlit = u;
      sh.uniforms.uSunAmb = ua;
      sh.uniforms.uGloss = ug;
      sh.uniforms.uTileJit = uj;
      sh.uniforms.uLip = ul;
      sh.uniforms.uGlossMix = um;
      sh.uniforms.uSunDirW = GI_U.uSunDirW;
      sh.uniforms.uRoofCube = ROOF_U.uRoofCube;
      sh.uniforms.uRoofK = ROOF_U.uRoofK;
      sh.fragmentShader = sh.fragmentShader.replace('#include <lights_physical_pars_fragment>', '#include <lights_physical_pars_fragment>\n' + SUNLIT_GLSL + (lip > 0 ? '\nvarying vec2 vTileUv;' : ''))
      sh.fragmentShader = sh.fragmentShader.replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + SUNLIT_TILE_GLSL)
      sh.fragmentShader = sh.fragmentShader.replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n\treflectedLight.indirectDiffuse *= uSunAmb;\n\treflectedLight.directDiffuse *= tileShade * ( 1.0 + uLip * tileLip );\n\treflectedLight.indirectDiffuse *= tileShade * ( 1.0 + uLip * tileLip );\n\t// 环境倒影往瓦片自身的颜色收：陶瓦是哑光的，倒影只剩很淡的一点\n\tvec3 tsSpec = mix( reflectedLight.indirectSpecular, vec3( dot( reflectedLight.indirectSpecular, vec3( 0.2126, 0.7152, 0.0722 ) ) ), uGlossMix.x ) * mix( vec3( 1.0 ), material.diffuseColor * 2.0, uGlossMix.y );\n\treflectedLight.indirectSpecular = tsSpec * uGloss * tileVar * ( 1.0 + uLip * tileLip );\n\treflectedLight.directSpecular *= 1.0 + uLip * tileLip;\n');
      if (lip > 0) sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', ROOF_REFL_GLSL + '\n#include <opaque_fragment>');
    };
    m.customProgramCacheKey = () => (lip > 0 ? 'sunlitRoof' : 'sunlit');
    return wrapMaterial(m);
  };

  // 叶片面片材质：带透明裁切的叶子图集；法线用叶团的外法线（不随正反面翻转），受光与叶团一致；随风摆动与树篱用同一个函数
  const leafMat = new THREE.MeshStandardMaterial({ vertexColors: true, map: LEAF_TEX, alphaTest: 0.3, side: THREE.DoubleSide, roughness: 0.9, metalness: 0 });
  leafMat.onBeforeCompile = (sh) => {
    sh.uniforms.uTime = uTime;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nuniform float uTime;')
      .replace('#include <begin_vertex>', `#include <begin_vertex>
        {
          vec3 hp = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
          float hk = smoothstep( 0.3, 3.0, hp.y );
          transformed.x += ( sin( uTime * 1.3 + hp.x * 0.35 + hp.z * 0.27 ) * 0.05 + sin( uTime * 2.6 + hp.x * 0.9 - hp.z * 0.7 ) * 0.02 ) * hk;
          transformed.z += cos( uTime * 1.1 + hp.x * 0.3 - hp.z * 0.33 ) * 0.04 * hk;
        }`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <normal_fragment_begin>', '#include <normal_fragment_begin>\n\tnormal = normalize( vNormal );\n\tnonPerturbedNormal = normal;');
  };
  leafMat.customProgramCacheKey = () => 'leaf';
  leafMat.defines = Object.assign({}, leafMat.defines, { FOLIAGE: 1 }); // 叶片透光
  wrapMaterial(leafMat);
  {
    // 一张网格、一次绘制；不投影（里面的叶团已经投影了），只接收阴影
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(LEAF.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(LEAF.nor, 3));
    g.setAttribute('uv', new THREE.Float32BufferAttribute(LEAF.uv, 2));
    g.setAttribute('color', new THREE.Float32BufferAttribute(LEAF.col, 3));
    g.setIndex(LEAF.idx);
    const mesh = new THREE.Mesh(g, leafMat);
    mesh.castShadow = false; mesh.receiveShadow = true; mesh.userData.noAO = true; mesh.matrixAutoUpdate = false;
    mesh.userData.noReflect = true; // 不进地面积水的倒影：倒影是半分辨率、还会被水面扰动，蓬松的轮廓看不出来，却要多画几万张面片
    root.add(mesh);
    LEAF.pos = LEAF.nor = LEAF.uv = LEAF.col = LEAF.idx = null;
  }
  W.leafInfo = () => ({ cards: LEAF.n, tris: LEAF.n * 2 }); // 调试用：叶片面片的数量

  // 房车漆面：玻璃钢 / 铝板外覆一层亮白的胶衣，再罩一层清漆。清漆层也吃法线贴图，板缝和铆钉在倒影里同样看得到
  const rvPaintMat = new THREE.MeshPhysicalMaterial({ vertexColors: true, map: TEX.rvpanel || null, roughness: 0.42, metalness: 0, clearcoat: 0.85, clearcoatRoughness: 0.14, envMap: W.env || null, envMapIntensity: 0.75 });
  if (NRM.rvpanel) { rvPaintMat.normalMap = NRM.rvpanel; rvPaintMat.normalScale.set(0.9, 0.9); rvPaintMat.clearcoatNormalMap = NRM.rvpanel; rvPaintMat.clearcoatNormalScale.set(0.5, 0.5); }
  // 亮着灯的车窗：不受光、不参与色调映射的窗帘贴图
  const winGlowMat = new THREE.MeshBasicMaterial({ vertexColors: true, map: TEX.curtain || null, toneMapped: false });
  // 坚果墙的眼睛：湿润的球面，清漆层映出天空的高光
  const eyeMat = new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.1, metalness: 0, clearcoat: 1, clearcoatRoughness: 0.03, envMap: W.env || null, envMapIntensity: 0.9 });
  // 铝合金磨砂烤漆：铝材表面喷一层带铝粉的漆再高温固化，做成磨砂面——粗糙度调高，清漆只留一层很淡的柔光，
  // 受光处是柔和的宽高光，掠射角下也只有淡淡的泛光，不再映出清晰的天空。环境贴图是静态的天空（不含周围的物体）
  const paintMat = new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.62, metalness: 0.35, clearcoat: 0.3, clearcoatRoughness: 0.55, envMap: W.env || null, envMapIntensity: 0.5 });
  const CAR_HASH_GLSL = [
    'vec3 carHash33( vec3 p3 ) {',
    '\tp3 = fract( p3 * vec3( 0.1031, 0.1030, 0.0973 ) );',
    '\tp3 += dot( p3, p3.yxz + 33.33 );',
    '\treturn fract( ( p3.xxy + p3.yxx ) * p3.zyx );',
    '}',
  ].join('\n');
  const CAR_BODY_GLSL = [
    '{',
    '\t// 车身是平直的挤出体：给近乎竖直的漆面加一点「鼓起来」的弧度（越靠上法线越朝上、越靠下越朝下），',
    '\t// 侧面因此像真车的曲面那样上边映着天空、下边映着路面，而不是整块平板映着同一个方向',
    '\tvec3 bendN = transformDirectionByInverseViewMatrix( normal, viewMatrix );',
    '\tfloat bendV = ( 1.0 - smoothstep( 0.06, 0.16, abs( bendN.y ) ) ) * smoothstep( 0.30, 0.62, vGiPos.y );',
    '\tbendN = normalize( vec3( bendN.x, bendN.y + clamp( ( vGiPos.y - 0.70 ) * 0.9, - 0.35, 0.30 ) * bendV, bendN.z ) );',
    '\tnormal = normalize( ( viewMatrix * vec4( bendN, 0.0 ) ).xyz );',
    '\tnonPerturbedNormal = normal;',
    '\t// 铝粉颗粒：只扰动底漆的法线，清漆层保持光滑；离得远就收掉，免得闪烁',
    '\tnormal = normalize( normal + ( carHash33( floor( vGiPos * 300.0 ) ) * 2.0 - 1.0 ) * 0.10 * ( 1.0 - smoothstep( 2.0, 5.5, length( vViewPosition ) ) ) );',
    '}',
  ].join('\n');
  // 车漆与镀铬的倒影：环境贴图是「蓝天 + 草地」的静态天空，直接拿来做镜面倒影有两个问题——
  // 天空太蓝（红漆映出来发紫、黄漆映出来发褐），朝下的倒影又映到草地（镀铬件发绿、车身侧面一片死黑）。
  // 这里把倒影往中性色收（只留三成色度）；朝下的倒影换成「路面」——中性灰，贴近地平线（远处的路面）亮、越往下（车底）越暗，
  // 车身侧面因此有一条上亮下暗的金属渐变。fold = true 时倒影一律折回地平线以上（镀铬件始终映着天空）；body = true 时再给漆面加上弧度与铝粉颗粒（CAR_BODY_GLSL）
  const carReflect = (m, fold, body = false) => {
    m.onBeforeCompile = (sh) => {
      let src = THREE.ShaderChunk.envmap_physical_pars_fragment;
      if (fold) src = src.replace('reflectVec = transformDirectionByInverseViewMatrix( reflectVec, viewMatrix );', 'reflectVec = transformDirectionByInverseViewMatrix( reflectVec, viewMatrix );\n\t\t\treflectVec = normalize( vec3( reflectVec.x, abs( reflectVec.y ), reflectVec.z ) );');
      const out = src.replace('return envMapColor.rgb * envMapIntensity;', [
        'vec3 carEnv = envMapColor.rgb;',
        'carEnv = mix( vec3( dot( carEnv, vec3( 0.2126, 0.7152, 0.0722 ) ) ), carEnv, 0.3 );',
        'float carW = 0.04 + roughness * 0.45;',
        'vec3 carRoad = vec3( 0.10, 0.10, 0.105 ) + vec3( 0.45 ) * smoothstep( - 0.30, 0.0, reflectVec.y );',
        'return mix( carRoad, carEnv, smoothstep( - carW, carW, reflectVec.y ) ) * envMapIntensity;',
      ].join('\n\t\t\t'));
      if (out === src) console.warn('车漆倒影补丁没有生效（three.js 的着色器片段变了）');
      sh.fragmentShader = sh.fragmentShader.replace('#include <envmap_physical_pars_fragment>', () => out);
      if (body) {
        sh.fragmentShader = sh.fragmentShader
          .replace('#include <common>', () => '#include <common>\n' + CAR_HASH_GLSL)
          .replace('#include <normal_fragment_maps>', () => '#include <normal_fragment_maps>\n' + CAR_BODY_GLSL);
      }
    };
    m.customProgramCacheKey = () => 'carrefl' + (fold ? 'fold' : '') + (body ? 'body' : '');
    return wrapMaterial(m);
  };
  // 车漆：金属漆（底漆里掺了铝粉：金属度调高、粗糙度压低，车身颜色主要来自金属反射）外面再罩一层清漆。
  // 清漆层几乎镜面：引擎盖、车顶映出清晰的天空与云，棱边和腰线上有一道锐利的太阳高光；底漆是宽而柔的彩色高光。夜里把反射压暗（见 setNight）
  const carPaintMat = carReflect(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.35, metalness: 0.7, clearcoat: 1, clearcoatRoughness: 0.04, envMap: W.env || null, envMapIntensity: 1.3 }), false, true);
  carPaintMat.name = 'carpaint';
  // 镀铬件：镜面金属，始终映着天空
  const chromeMat = carReflect(new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.12, metalness: 1, envMap: W.env || null, envMapIntensity: 1.0 }), true);
  chromeMat.name = 'chrome';
  // 车灯：近 / 远光灯的透镜与日间行车灯是不受光的自发光面（白天与原先一样是白色灯罩；夜里调亮到泛光会晕开，见 setNight）
  const carLampMat = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  carLampMat.name = 'carlamp';
  // 尾灯：白天是普通的红色灯罩（受光材质），夜里按顶点色自发光
  const CAR_TAIL = { value: 0 };
  const carTailMat = new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0 });
  carTailMat.onBeforeCompile = (sh) => {
    sh.uniforms.uTail = CAR_TAIL;
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform float uTail;')
      .replace('#include <emissivemap_fragment>', '#include <emissivemap_fragment>\n\ttotalEmissiveRadiance += vColor.rgb * uTail;');
  };
  carTailMat.customProgramCacheKey = () => 'cartail';
  carTailMat.name = 'cartail';
  wrapMaterial(carTailMat);
  // 汽车玻璃：深色镜片，折射率拉高（正对着看也有约 16% 的反光），再罩一层清漆。
  // 倒影只取天空：竖直的车窗从高处看时，倒影方向朝下，只会映到环境贴图里那一片平地；这里把法线往上抬一点（真实车窗是向内倾斜的）、
  // 把朝下的倒影折回地平线以上，所以从哪个角度看，车窗都映着天空与云（静态环境贴图，不含周围的物体）。
  // 玻璃片是弧面的（car() 的 lens：法线中间平、四周向外倾），高仰角的倒影再往地平线压一压：正对着看挡风玻璃时倒影指向天顶，
  // 整块玻璃会是同一种蓝；这样处理之后，玻璃上能看到云影和明暗的变化
  const carGlassMat = new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.04, metalness: 0, ior: 2.33, clearcoat: 1, clearcoatRoughness: 0.02, envMap: W.env || null, envMapIntensity: 1.0 });
  carGlassMat.onBeforeCompile = (sh) => {
    const src = THREE.ShaderChunk.envmap_physical_pars_fragment;
    const out = src
      .replace('vec3 reflectVec = reflect( - viewDir, normal );', 'vec3 glassN = normalize( normal + ( viewMatrix * vec4( 0.0, 0.2, 0.0, 0.0 ) ).xyz );\n\t\t\tvec3 reflectVec = reflect( - viewDir, glassN );')
      .replace('reflectVec = transformDirectionByInverseViewMatrix( reflectVec, viewMatrix );', [
        'reflectVec = transformDirectionByInverseViewMatrix( reflectVec, viewMatrix );',
        '			reflectVec = normalize( vec3( reflectVec.x, abs( reflectVec.y ), reflectVec.z ) );',
        '			// 挡风玻璃是向后仰的，正对着看时倒影指向天顶（那里没有云），整块玻璃会是同一种蓝。',
        '			// 这里把倒影绕「垂直于玻璃朝向的水平轴」往下转一个角度（越仰的玻璃转得越多，侧窗几乎不转）：',
        '			// 映到的变成玻璃朝向那一侧、仰角三四十度的那一带天空（云最多），再配合弧面玻璃（lens）逐点变化的法线，玻璃上就有云影和明暗了',
        '			vec3 glassW = inverseTransformDirection( normal, viewMatrix );',
        '			vec3 glassF = normalize( vec3( glassW.x, 0.0, glassW.z ) + vec3( 1e-5, 0.0, 0.0 ) );',
        '			vec3 glassA = vec3( glassF.z, 0.0, - glassF.x );',
        '			float glassT = clamp( ( glassW.y - 0.15 ) * 1.1, 0.0, 0.9 ) * ( 1.0 - smoothstep( 0.85, 0.98, glassW.y ) );',
        '			float glassC = cos( glassT ), glassS = sin( glassT );',
        '			reflectVec = reflectVec * glassC + cross( glassA, reflectVec ) * glassS + glassA * ( dot( glassA, reflectVec ) * ( 1.0 - glassC ) );',
        '			reflectVec = normalize( vec3( reflectVec.x, max( reflectVec.y, 0.06 ), reflectVec.z ) );',
      ].join('\n'));
    if (out === src) console.warn('汽车玻璃的倒影补丁没有生效（three.js 的着色器片段变了）');
    sh.fragmentShader = sh.fragmentShader.replace('#include <envmap_physical_pars_fragment>', () => out);
  };
  wrapMaterial(carGlassMat);

  await tick('合批与光照烘焙', 0.63);
  bakeAo();
  /** 给薄片材质（花瓣、叶片）接上透光：阳光打在背面时，正面按「穿过一层薄片」补一层光。
   *  走的是灯光循环里已经乘过阴影的 directLight.color，所以落在遮阳棚 / 房车阴影里的花不会发亮 */
  const translucent = (m, k, tint) => {
    m.onBeforeCompile = (sh) => {
      sh.fragmentShader = sh.fragmentShader.replace('#include <lights_physical_pars_fragment>', ['#include <lights_physical_pars_fragment>\n',
        '#undef RE_Direct\n#define RE_Direct RE_Direct_Translucent\n',
        'void RE_Direct_Translucent( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {\n',
        '\tRE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );\n',
        '\tfloat tlBack = saturate( dot( - geometryNormal, directLight.direction ) );\n',
        '\treflectedLight.directDiffuse += directLight.color * material.diffuseContribution * vec3( ' + tint.join(', ') + ' ) * ( tlBack * ' + k + ' * RECIPROCAL_PI );\n',
        '}\n'].join(''));
    };
    m.customProgramCacheKey = () => 'translucent' + k + '_' + tint.join('_');
    return wrapMaterial(m);
  };
  // 树根泥土的着色：与地面着色器里的泥土分支是同一套算法（同一张遮罩、同一组世界坐标噪声、同一档近处压暗）——
  // 土坡和它脚下的地面颜色、干湿、颗粒都一样，交界处看不出接缝。贴图只提供颗粒（沥青贴图的明暗细节）。
  const SOIL_GLSL = `
	{
		vec4 gSm = texture2D( uSoilMap, ( vGiPos.xz - uSoilMin ) * uSoilInv );
		float gFar = smoothstep( 10.0, 34.0, length( vViewPosition ) );
		float gN1 = vnoise2( vGiPos.xz * 2.3 ), gN2 = vnoise2( vGiPos.xz * 7.1 );
		float gEdge = ( gN1 * 0.30 + gN2 * 0.12 - 0.21 ) * ( 1.0 - gFar );
		float gSoil = smoothstep( 0.66, 0.84, gSm.r + gEdge );
		vec3 gTex = min( texture2D( uSoilTex, vGiPos.xz * 0.625 ).rgb, uSoilAvg * 1.45 );
		float gGrain = mix( dot( mix( uSoilAvg, gTex, 0.6 ), vec3( 0.3333 ) ) / dot( uSoilAvg, vec3( 0.3333 ) ), gN1 * 0.55 + gN2 * 0.45, 0.4 * ( 1.0 - gFar ) );
		vec3 gSoilC = mix( vec3( 0.115, 0.070, 0.040 ), vec3( 0.285, 0.185, 0.105 ), smoothstep( 0.12, 0.62, gSm.g ) ) * ( 0.80 + 0.40 * gGrain );
		diffuseColor.rgb = gSoilC * diffuseColor.rgb * mix( mix( uNearK, vec3( 1.0 ), gSoil * 0.5 ), vec3( 1.0 ), smoothstep( uNearD.x, uNearD.y, length( vViewPosition ) ) );
	}`;
  const soilMat = () => {
    const m = texMat('asphalt', 0.95, 0.8);
    m.map = null; // 颜色不让贴图直接乘（那样土会变成沥青的灰黑），颗粒在补丁里单独取
    m.onBeforeCompile = (sh) => {
      sh.uniforms.uSoilTex = { value: TEX.asphalt || grassTex };
      sh.uniforms.uSoilAvg = { value: AVG.asphalt || AVG.grass || new THREE.Color(1, 1, 1) };
      sh.uniforms.uSoilMap = { value: soil.tex };
      sh.uniforms.uSoilMin = { value: new THREE.Vector2(soil.X0, soil.Z0) };
      sh.uniforms.uSoilInv = { value: new THREE.Vector2(1 / (soil.X1 - soil.X0), 1 / (soil.Z1 - soil.Z0)) };
      sh.uniforms.uNearK = { value: GRASS_NEAR_K };
      sh.uniforms.uNearD = { value: new THREE.Vector2(GRASS_LOD.value.x * 0.5, GRASS_LOD.value.x * 1.8) };
      sh.fragmentShader = sh.fragmentShader
        .replace('#include <common>', '#include <common>\nuniform sampler2D uSoilTex;\nuniform vec3 uSoilAvg;\nuniform sampler2D uSoilMap;\nuniform vec2 uSoilMin;\nuniform vec2 uSoilInv;\nuniform vec3 uNearK;\nuniform vec2 uNearD;\n' + NOISE2_GLSL)
        .replace('#include <color_fragment>', '#include <color_fragment>\n' + SOIL_GLSL);
    };
    m.customProgramCacheKey = () => 'rootsoil';
    return wrapMaterial(m);
  };
  const roofTileMat = sunlit(new THREE.MeshPhysicalMaterial({ vertexColors: true, roughness: 0.46, metalness: 0, ior: 1.5 }), 0.85, 0.06, 5, 0.75, 1.0, 0.1, 0.18, 0.3, 0.5);
  B.build(root, {
    pave: texMat('paver', 0.6, 1.0), stone: texMat('brick', 0.9, 1.0), rock: texMat('asphalt', 0.95, 0.8), soil: soilMat(),
    wood: texMat('wood', 0.84, 0.7), roof: texMat('roof', 0.86, 1.0), brick: texMat('brick', 0.92, 1.1), hedge: texMat('hedge', 0.95, 1.4),
    // 壁板：木纹起伏加重一点，粗糙度降到半哑光；被太阳照到的面更亮，背阴面（檐下、门廊里、北墙）压暗
    siding: sunlit(texMat('wood', 0.6, 0.9), 0.15, 0.45, 8, 0.6),
    // 屋瓦：几何与配色不变，只改光照响应——釉面陶瓦（与红砖地面同一档粗糙度 0.46、折射率 1.5）：被太阳照到的面漫反射更强（boost），
    // 砖面有细碎的太阳高光；掠射角下映出周围的树、房子与天空（uRoofK，昼夜各拍一张倒影贴图），每块瓦的倒影略有错开；下缘略亮、上缘略暗
    tile: roofTileMat,
    ceramic: glazeMat('ceramic', 0.5), glaze: glazeMat(null, 0), brass: brassMat(), pav: pavMat,
    // 野餐棚的木料（望板天花、野餐桌）：木纹贴图 + 朝下的面去掉环境贴图里草地的那部分反光
    pavwood: pavWood(texMat('wood', 0.84, 0.7)),
    burlap: texMat('burlap', 0.93, 0.7), // 沙袋的编织布
    // 树皮：粗糙、凹凸加重。顶点色是按木纹贴图的平均色校正的，这里把材质颜色设成两张贴图平均色之比，树干换成树皮后整体色调不变
    bark: barkMat(),
    paint: paintMat, cglass: carGlassMat, carpaint: carPaintMat, chrome: chromeMat, carlamp: carLampMat, cartail: carTailMat,
    plens: poolLensMat, // 泳池壁灯的灯罩（夜里自发光）
    glass: ghGlassMat, // 温室的玻璃（见 glass.js）
    // 房车：漆面、遮阳棚的篷布、亮灯的窗、轮胎
    rvpanel: rvPaintMat, awning: texMat('awning', 0.93, 1.0), winglow: winGlowMat, tire: texMat('tire', 0.9, 1.0),
    // 观赏向日葵：花瓣、叶片、花盘、茎
    petal: translucent(texMat('petal', 0.62, 0.9), 0.6, [1, 0.96, 0.82]), leaf: translucent(texMat('leaf', 0.7, 0.9), 0.45, [0.85, 1, 0.32]), disc: texMat('disc', 0.86, 1.0), stem: texMat('stem', 0.8, 0.8),
    // 坚果墙：果壳、眼睛
    walnut: texMat('walnut', 0.56, 1.0), eye: eyeMat,
  });

  if (gi && gi.sky) gi.bake({ sunDir, sunE: sun.color.clone().multiplyScalar(sun.intensity) });
  await tick('渲染玻璃反射', 0.76);
  // 玻璃的环境反射：加载时在房子正前方拍一张静态场景的立方体贴图（之后不再更新，角色不会出现在倒影里）
  if (opts.renderer) {
    try {
      const u = glassMesh.material.uniforms;
      u.uEnv.value = bakeGlassEnv(opts.renderer, scene, GLASS_ENV_POS, isHi(quality) ? 256 : 128);
      u.uFlip.value = 1;
    } catch (err) {
      console.warn('玻璃反射贴图烘焙失败，改用天空渐变', err);
    }
  }
  // ---------- 屋瓦的倒影贴图 ----------
  // 屋顶是斜面，地面那张平面倒影用不了；在主屋顶上方拍一张静态场景的立方体贴图（做法与玻璃的环境反射相同）。
  // 拍的时候把屋瓦本身藏起来（倒影里不会出现屋顶自己）；昼夜切换时重拍一次（见 W.setNight）。
  let roofCam = null;
  const tileMeshes = [];
  {
    const tu = roofTileMat.userData.sunlit;
    root.traverse((o) => { if (o.isMesh && o.material && o.material.userData && o.material.userData.sunlit === tu) tileMeshes.push(o); });
  }
  const captureRoofEnv = () => {
    if (!opts.renderer || !roofCam || !tileMeshes.length) return;
    const hidden = [];
    scene.traverse((o) => {
      const m = o.material;
      if (o.visible && (tileMeshes.includes(o) || o.isPoints || o.isSprite || o.isLine || (m && !Array.isArray(m) && m.transparent))) { o.visible = false; hidden.push(o); }
    });
    const prev = opts.renderer.getRenderTarget();
    opts.renderer.shadowMap.needsUpdate = true; // 第一面渲染时更新一次阴影贴图，其余五面复用
    if (W.grassUpdate) { GRASS_LOD.value.y = 3.5; GRASS_LOD.value.w = 1.5; W.grassUpdate(roofCam, 3.5); } // 草叶按倒影通道的规格减密（下一帧按主镜头恢复）
    roofCam.update(opts.renderer, scene);
    GRASS_LOD.value.y = 1; GRASS_LOD.value.w = 1;
    opts.renderer.setRenderTarget(prev);
    for (const o of hidden) o.visible = true;
  };
  if (opts.renderer) {
    try {
      const rt = new THREE.WebGLCubeRenderTarget(soft || !isHi(quality) ? 128 : 256, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
      roofCam = new THREE.CubeCamera(0.2, 30000, rt);
      roofCam.position.set(-36, 14.5, 0);
      ROOF_U.uRoofCube.value = rt.texture;
      ROOF_U.uRoofK.value = 0.34; // 与红砖地面的倒影同一档强度
      captureRoofEnv();
    } catch (err) {
      console.warn('屋瓦倒影贴图烘焙失败，屋瓦不映出周围', err);
      ROOF_U.uRoofK.value = 0;
    }
  }
  W.gi = gi;

  // 红砖地面会采样倒影贴图，渲染倒影那一遍必须把它藏起来（否则贴图同时是渲染目标，WebGL 报 feedback loop）
  root.traverse((o) => { if (o.isMesh && o.material === paverMat) o.userData.noReflect = true; });
  // ---------- 丁达尔光柱 ----------
  const air = createAir(scene, sunDir, AIR, quality);
  if (quality === 'low') air.group.visible = false;
  W.air = air;
  W.canopies = AIR; // 树冠的位置与大小（菜单镜头避开它们）
  // ---------- 环境生态：蝴蝶、鸟群、飘落的花瓣 ----------
  const life = createLife(scene, sunDir, BLOOMS, AIR, quality);
  W.life = life;
  // ---------- 夜晚：路灯的光晕与萤火虫（路灯照亮地面、亮灯的窗户与夜空见下面 setNight） ----------
  // 萤火虫只落在草地上：不是铺装、不在积水里、不贴着任何碰撞体（墙、花坛、长椅、泳池…）
  const grassOk = (x, z) => !hard(x, z) && !inPuddle(x, z, 1.3) && !overlaps(cols, x, z, 0.7, 0, 0.6);
  const night = createNight(scene, LAMPS, BLOOMS, W.bounds, quality, grassOk, [...LANTERNS, ...PAV_LAMPS], POOL_LAMPS);
  const carLights = createCarLights(scene, CAR_LIGHTS, { map: asphaltMat.map, tint: asphaltMat.color, tile: 4 }); // 夜里点亮的车灯：光晕 + 车头前方一小片被照亮的路面
  W.nightFx = night;
  if (LAMPS.length > LAMP_N) console.warn('路灯数量（' + LAMPS.length + '）超过了 gi.js 的 LAMP_N（' + LAMP_N + '）：多出来的路灯只有光晕和光锥，照不亮地面');
  LAMPS.forEach(([x, z], i) => { if (i < LAMP_N) LAMP_U.uLampPos.value[i].set(x, 3.74, z, 1 / (LAMP_R * LAMP_R)); });
  buildLightGrid(); // 灯都登记好了：按格子建灯光网格（见 gi.js）
  const _sz = new THREE.Vector2(), _pm = new THREE.Matrix4(), _fr = new THREE.Frustum(), _bx = new THREE.Box3();
  // ---------- 泳池倒影的可见性 ----------
  // 泳池倒影贴图只被泳池水面采样。水面完全不在画面里、或者被确定不透明的盒体（树篱内芯、花坛木箱、草垛、灌木花箱的木箱）
  // 挡住时，这一帧不必渲染它，沿用上一帧的贴图即可。
  // 水面按 0.5 米间距取采样点（含四角与中心）：判「在视锥内」时把采样点当成半径 = 采样格半对角线的球（视锥按采样间距外扩），
  // 判「被挡住」时只认实心盒体。两边都偏保守，所以只会多渲染，不会漏渲染。
  const POOL_STEP = 0.5;
  const _cam = new THREE.Vector3(), _pt = new THREE.Vector3(), _sph = new THREE.Sphere();
  const _occ = W.occluders;
  for (const p of W.pools) {
    const nx = Math.max(1, Math.ceil(p.hw * 2 / POOL_STEP)), nz = Math.max(1, Math.ceil(p.hd * 2 / POOL_STEP));
    p.sx = new Float32Array((nx + 1) * (nz + 1)); p.sz = new Float32Array((nx + 1) * (nz + 1));
    let k = 0;
    for (let i = 0; i <= nx; i++) for (let j = 0; j <= nz; j++, k++) { p.sx[k] = p.x - p.hw + i / nx * p.hw * 2; p.sz[k] = p.z - p.hd + j / nz * p.hd * 2; }
    p.rad = Math.hypot(p.hw * 2 / nx, p.hd * 2 / nz) / 2; // 采样格子的半对角线
  }
  /** 线段 a→b（相机 → 水面采样点）是否穿过实心盒体 o；相机在盒体里时不算挡住 */
  const segBlocked = (ax, ay, az, bx, by, bz, o) => {
    const dx = ax - o.x, dz = az - o.z, ex = bx - o.x, ez = bz - o.z;
    const lx = o.c * dx - o.s * dz, lz = o.s * dx + o.c * dz; // 相机在盒体局部坐标（local() 的逆变换）
    const mx = o.c * ex - o.s * ez - lx, mz = o.s * ex + o.c * ez - lz, my = by - ay;
    let t0 = 0, t1 = 1, lo, hi, inv, t;
    if (Math.abs(mx) < 1e-9) { if (Math.abs(lx) > o.hx) return false; }
    else { inv = 1 / mx; lo = (-o.hx - lx) * inv; hi = (o.hx - lx) * inv; if (lo > hi) { t = lo; lo = hi; hi = t; } if (lo > t0) t0 = lo; if (hi < t1) t1 = hi; if (t0 > t1) return false; }
    if (Math.abs(mz) < 1e-9) { if (Math.abs(lz) > o.hz) return false; }
    else { inv = 1 / mz; lo = (-o.hz - lz) * inv; hi = (o.hz - lz) * inv; if (lo > hi) { t = lo; lo = hi; hi = t; } if (lo > t0) t0 = lo; if (hi < t1) t1 = hi; if (t0 > t1) return false; }
    if (Math.abs(my) < 1e-9) { if (ay < o.y0 || ay > o.y1) return false; }
    else { inv = 1 / my; lo = (o.y0 - ay) * inv; hi = (o.y1 - ay) * inv; if (lo > hi) { t = lo; lo = hi; hi = t; } if (lo > t0) t0 = lo; if (hi < t1) t1 = hi; if (t0 > t1) return false; }
    return t0 > 1e-6; // t0 停在 0 说明相机在盒体里，不算挡住
  };
  /** 泳池水面这一帧是否可能出现在画面里 */
  const poolVisible = (camera) => {
    camera.updateMatrixWorld();
    _fr.setFromProjectionMatrix(_pm.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    _cam.setFromMatrixPosition(camera.matrixWorld);
    for (const p of W.pools) {
      if (_cam.y < p.y + 0.05) return true; // 镜头贴着或低于水面：PlanarReflection 自己会跳过
      _bx.min.set(p.x - p.hw, p.y - 0.02, p.z - p.hd); _bx.max.set(p.x + p.hw, p.y + 0.02, p.z + p.hd);
      if (!_fr.intersectsBox(_bx)) continue;
      const sx = p.sx, sz = p.sz;
      for (let k = 0; k < sx.length; k++) {
        _pt.set(sx[k], p.y, sz[k]);
        _sph.center.copy(_pt); _sph.radius = p.rad;
        if (!_fr.intersectsSphere(_sph)) continue;
        let hit = false;
        for (let i = 0; i < _occ.length; i++) if (segBlocked(_cam.x, _cam.y, _cam.z, _pt.x, _pt.y, _pt.z, _occ[i])) { hit = true; break; }
        if (!hit) return true;
      }
    }
    return false;
  };
  W.poolVisible = poolVisible;
  /** 每帧渲染前调用：更新粒子尺寸、渲染积水倒影 */
  W.beforeRender = (camera, renderer) => {
    if (W.grassUpdate) W.grassUpdate(camera); // 草叶按镜头位置减密
    air.setViewport(renderer.getDrawingBufferSize(_sz).y, camera.fov * Math.PI / 360);
    life.setViewport(_sz.y, camera.fov * Math.PI / 360);
    night.setViewport(_sz.y, camera.fov * Math.PI / 360);
    // 两张倒影（地面积水、泳池）隔帧轮流更新：没轮到的那张连同它自己的贴图矩阵一起沿用上一帧，贴图与矩阵始终配套，
    // 倒影仍然钉在世界坐标上，只是比镜头慢一帧；实测（2880×1800）两张倒影合计约 8.5 ms，隔帧后每帧省一半。
    const fr = (W._reflFrame = (W._reflFrame || 0) + 1);
    const refl = W.reflect;
    if (refl && refl.enabled) {
      if (fr & 1) refl.render(camera);
      if (refl.target) {
        puddleU.uReflTex.value = refl.target.texture;
        puddleU.uReflMatrix.value.copy(refl.textureMatrix);
        puddleU.uReflOn.value = 1;
      }
    } else puddleU.uReflOn.value = 0;
    const pr = W.poolReflect;
    if (pr && pr.enabled) {
      // 泳池水面不在画面里（或被实心盒体完全挡住）就不渲染这张倒影
      if (!(fr & 1) && W.poolVisible(camera) && pr.render(camera)) {
        poolReflU.uPReflTex.value = pr.target.texture;
        poolReflU.uPReflMatrix.value.copy(pr.textureMatrix);
        poolReflU.uPReflOn.value = 1;
      }
    } else poolReflU.uPReflOn.value = 0;
  };
  /** 调试 / A-B 测试用：切换阴影采样的优化。on：true = 两项都开，false = 原样，'vogel' = 只开常量表（实测无收益），'front' = 只开背光面跳过（默认）。
   *  注意：three 的程序缓存键不含 ShaderChunk 文本，只把材质标成 needsUpdate 会原样复用旧程序——切换是空操作。
   *  所以这里给每个材质加一个 define（defines 参与缓存键），强制换一份程序。
   *  限制：切换之后才创建的材质不会带上这个 define；A/B 测试时场景是暂停的，不会出现这种情况。 */
  W.setShadowOpt = (on) => {
    const key = on === true ? 'opt' : on === false ? 'base' : on;
    const s = SHADOW_CHUNKS && SHADOW_CHUNKS[key];
    if (!s) return false;
    THREE.ShaderChunk.shadowmap_pars_fragment = s.pars;
    THREE.ShaderChunk.lights_fragment_begin = s.begin;
    const tag = 'SHADOW_' + String(key).toUpperCase();
    scene.traverse((o) => {
      if (!o.material) return;
      for (const m of Array.isArray(o.material) ? o.material : [o.material]) {
        if (!m.defines) m.defines = {};
        for (const k of Object.keys(m.defines)) if (k.startsWith('SHADOW_')) delete m.defines[k];
        m.defines[tag] = '';
        m.needsUpdate = true;
      }
    });
    return true;
  };
  W.resize = (w, h, pr) => { if (W.reflect) W.reflect.setSize(w * pr, h * pr); if (W.poolReflect) W.poolReflect.setSize(w * pr, h * pr); };
  // ---------- 白天 / 夜晚 ----------
  // 夜晚沿用同一张地图、同一个光源方向（阴影、全局光照的烘焙结果、云的受光面都不用重算），只把光换成偏蓝的月光，
  // 再把环境光与雾按比例压暗。路灯照亮地面、亮灯的窗户、夜空与萤火虫各自见 gi.js / glass.js / sky.js / night.js。
  const DAY = {
    sunCol: sun.color.clone(), sunInt: sun.intensity,
    env: scene.environmentIntensity,
    fog: scene.fog.color.clone(), fogD: scene.fog.density,
    gi: gi ? gi.intensity : 0,
    mist: SKY_U.uMist.value.clone(),
    skyAmb: glassMesh.material.uniforms.uSkyAmb.value.clone(),
    lan: new THREE.Color(1.0, 0.62, 0.28).multiplyScalar(48), // 提灯：昼夜常亮，亮度不变
  };
  const nightFog = new THREE.Color(NIGHT_HORIZON[0], NIGHT_HORIZON[1], NIGHT_HORIZON[2]).multiplyScalar(0.9);
  const NIGHT = {
    sunCol: new THREE.Color(0xb4c8ff), sunInt: 0.45, // 月光：偏蓝。环境光（月光 + 探针 + 天光反射）压到原来的三分之一左右、路灯加倍：没有光源的地方明显暗下去，离路灯 / 提灯越近越亮
    env: 0.04,
    fog: nightFog, fogD: 0.0052,
    gi: 0.042,
    mist: new THREE.Color(MIST[0], MIST[1], MIST[2]).multiplyScalar(Math.min(1, (0.2126 * nightFog.r + 0.7152 * nightFog.g + 0.0722 * nightFog.b) / fogLum)),
    skyAmb: new THREE.Color(0.016, 0.026, 0.05),
    lamp: new THREE.Color(1.0, 0.72, 0.40).multiplyScalar(32),
    ft: new THREE.Color(1.0, 0.70, 0.38).multiplyScalar(16 * FT_GAIN), // 喷泉的水下灯：暖金；亮度 16 × FT_GAIN
    pl: new THREE.Color(1.0, 0.70, 0.38).multiplyScalar(22), // 泳池壁灯：暖金，和喷泉的水下灯同一色
    lan: new THREE.Color(1.0, 0.62, 0.28).multiplyScalar(48), // 提灯：烛光般的暖橙，昼夜同亮
    pv: new THREE.Color(1.0, 0.76, 0.48).multiplyScalar(25), // 野餐棚的壁灯：偏暖白，柔和地照亮棚里棚外的地面（配合 gi.js 的软化衰减：灯脚地面受光约为原来的 2.4 倍，紧贴灯的那块柱面约 0.6 倍）
  };
  const LAMP_OFF = new THREE.Color(0, 0, 0);
  LAN_U.uLanCol.value.copy(DAY.lan); // 开局是白天：先把提灯的亮度写上（setNight 同为白天时不会重写）
  let isNight = false, airOn = quality !== 'low';
  W.setNight = (on) => {
    on = !!on;
    if (on === isNight) return;
    isNight = on;
    const D = on ? NIGHT : DAY;
    sun.color.copy(D.sunCol); sun.intensity = D.sunInt;
    GI_U.uSunCol.value.copy(sun.color).multiplyScalar(sun.intensity); // 叶片透光
    scene.environmentIntensity = D.env;
    // 车漆、镀铬、车窗显式挂了 envMap，不跟 scene.environmentIntensity：夜里自己把反射压暗（否则车窗会映出白天的蓝天白云），切回白天时恢复原值
    carPaintMat.envMapIntensity = on ? 0.09 : 1.3;
    chromeMat.envMapIntensity = on ? 0.09 : 1.0;
    carGlassMat.envMapIntensity = on ? 0.2 : 1.0; // 夜里留一层暗淡的反光（映的还是白天的天空，压到两成）
    carLampMat.color.setRGB(on ? 3.0 : 1, on ? 2.85 : 1, on ? 2.5 : 1); // 夜里车灯亮起：透镜与日间行车灯调到泛光会晕开的亮度
    CAR_TAIL.value = on ? 1.6 : 0; // 尾灯跟着亮
    carLights.setOn(on);
    if (gi) gi.setIntensity(D.gi);
    scene.fog.color.copy(D.fog); scene.fog.density = D.fogD;
    SKY_U.uNight.value = on ? 1 : 0;
    SKY_U.uMist.value.copy(D.mist);
    const gu = glassMesh.material.uniforms;
    gu.uNight.value = on ? 1 : 0;
    gu.uSkyAmb.value.copy(D.skyAmb);
    gu.uSunCol.value.copy(GI_U.uSunCol.value);
    LAMP_U.uLampCol.value.copy(on ? NIGHT.lamp : LAMP_OFF);
    FT_U.uFtCol.value.copy(on ? NIGHT.ft : LAMP_OFF);
    PL_U.uPlCol.value.copy(on ? NIGHT.pl : LAMP_OFF);
    PV_U.uPvCol.value.copy(on ? NIGHT.pv : LAMP_OFF);
    poolLensMat.emissiveIntensity = on ? 2.4 : 0; // 壁灯的灯罩：白天是磨砂玻璃，夜里自发光
    LAN_U.uLanCol.value.copy(on ? NIGHT.lan : DAY.lan);
    FT_GLOW.value = on ? 1 : 0;
    WATER = on ? WATER_NIGHT : WATER_DAY;
    for (const m of W.foam) m.visible = !on; // 夜里不画落水处的两圈白沫：它们是不受光的半透明环，夜里像两道白圈，很显眼（白天照常）
    RIM_K.value = on ? 0.3 : 1;
    night.setOn(on);
    air.group.visible = airOn && !on; // 夜里没有丁达尔光柱
    life.group.visible = !on; // 蝴蝶、鸟群、花瓣都是按白天的亮度画的
    try { captureRoofEnv(); } catch (err) { console.warn('屋瓦倒影贴图重拍失败', err); } // 昼夜的天光不同：屋瓦的倒影贴图重拍一次
  };
  W.setQuality = (q) => {
    if (W.reflect) { W.reflect.scale = isHi(q) ? 0.42 : 0.34; W.reflect.enabled = q !== 'low'; }
    if (W.poolReflect) { W.poolReflect.scale = isHi(q) ? 0.34 : 0.3; W.poolReflect.enabled = q !== 'low'; }
    air.setQuality(q);
    life.setQuality(q);
    night.setQuality(q);
    airOn = q !== 'low'; air.group.visible = airOn && !isNight; life.group.visible = !isNight;
  };

  W.nav = new NavGrid(-46, -34, 46, 34, 1);

  W.nav.build(cols);

  let glowAcc = 0, ft = 0;
  // 喷泉粒子：按「每秒数量」累积发放到水滴层（沿速度方向拉伸的水滴，常驻约 800 个）
  const fAcc = { jet: 0, spray: 0, arc: 0, rim: 0, splash: 0, fall: 0, mist: 0, glow: 0 };
  // 水滴：亮白 → 淡蓝透明；ws 是外层水花（淡一点）；m0 / m1 是水雾。夜里换成水下灯的暖色并提亮——
  // 水滴是无光照粒子，不换颜色的话夜里只是一团灰白，不会像在发光（颜色可以超过 1，后面的泛光会把它晕开）
  const WATER_DAY = { w0: [1, 1, 1, 0.95], w1: [0.82, 0.93, 1, 0], ws: [1, 1, 1, 0.7], m0: [0.92, 0.97, 1, 0.13], m1: [0.92, 0.97, 1, 0] };
  const WATER_NIGHT = { w0: [1.45 * FT_GAIN, 1.08 * FT_GAIN, 0.66 * FT_GAIN, 0.95], w1: [1.0 * FT_GAIN, 0.66 * FT_GAIN, 0.34 * FT_GAIN, 0], ws: [1.2 * FT_GAIN, 0.92 * FT_GAIN, 0.6 * FT_GAIN, 0.7], m0: [1.0 * FT_GAIN, 0.72 * FT_GAIN, 0.42 * FT_GAIN, 0.16], m1: [1.0 * FT_GAIN, 0.72 * FT_GAIN, 0.42 * FT_GAIN, 0] };
  let WATER = WATER_DAY;
  const emit = (fx, dt, rate, key, fn) => { fAcc[key] += dt * rate; while (fAcc[key] >= 1) { fAcc[key] -= 1; fn(); } };
  /** 从高度 y0 以竖直初速 vy 落回高度 y1 所需的时间（重力 9） */
  const fallTime = (vy, dy) => (vy + Math.sqrt(vy * vy + 18 * dy)) / 9;
  // 落点涟漪：加色混合的小圆环，从落点向外扩散并淡出（实例化，一次绘制）
  const RIP_N = 64, _ripM = new THREE.Matrix4(), _ripZero = new THREE.Matrix4().makeScale(0, 0, 0), _ripC = new THREE.Color();
  // 圆环的内外两圈顶点是透明的、中间一圈最亮：加色混合下就是一道边缘柔和的环，不会像描出来的细线
  const ripGeo = (() => {
    const N = 28, pos = [], col = [], idx = [];
    for (let i = 0; i <= N; i++) {
      const a = i / N * TAU, c = Math.cos(a), s = Math.sin(a);
      for (const [r, k] of [[0.6, 0], [0.84, 1], [1, 0]]) { pos.push(c * r, 0, s * r); col.push(k, k, k); }
    }
    for (let i = 0; i < N; i++) for (let j = 0; j < 2; j++) { const a = i * 3 + j, b = a + 1, c = a + 3, d = c + 1; idx.push(a, c, b, b, c, d); }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
    g.setIndex(idx);
    return g;
  })();
  const ripMesh = new THREE.InstancedMesh(ripGeo,
    new THREE.MeshBasicMaterial({ color: 0xffffff, vertexColors: true, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }), RIP_N);
  ripMesh.frustumCulled = false; ripMesh.renderOrder = 1;
  const rips = [];
  for (let i = 0; i < RIP_N; i++) { rips.push({ on: false, x: 0, y: 0, z: 0, t: 0, life: 1, r0: 0.1, r1: 0.5, gain: 0.42 }); ripMesh.setMatrixAt(i, _ripZero); ripMesh.setColorAt(i, _ripC.setRGB(0, 0, 0)); }
  root.add(ripMesh);
  let ripAcc = 0, fallAcc = 0;
  W.update = (dt, fx, camPos) => {
    W.sky.position.copy(camPos);
    W.sky.material.uniforms.time.value += dt; // 云的缓慢漂移与翻涌
    uTime.value += dt; // 草叶随风摆动
    waterU.value += dt; // 水面涟漪
    air.update(dt); // 光柱里的薄雾流动、尘埃漂浮
    if (W.vane) W.vane.rotation.y = 0.6 + 0.4 * Math.sin(ft * 0.31) + 0.1 * Math.sin(ft * 1.9); // 风向标随风摆动
    life.update(dt); // 蝴蝶、鸟群、花瓣
    night.update(dt); // 萤火虫的明灭与飘动
    SKY_U.uSkyOffset.value.x += dt * 0.0011; SKY_U.uSkyOffset.value.y += dt * 0.0004; // 云缓慢飘动
    CLOUD_U.uCloudOff.value.x += dt * 0.003; CLOUD_U.uCloudOff.value.y += dt * 0.0011; // 地上的云影跟着云一起飘
    ft += dt;
    // 白沫圈随水花落点轻微呼吸
    const br = 1 + 0.02 * Math.sin(ft * 3.1);
    W.foam[0].scale.setScalar(3.5 * br); W.foam[1].scale.setScalar(2.4 * (2 - br));
    // 落点涟漪：抛物线水线、池边小水柱、溢流水幕三圈落点，以及中心水柱落回水盘处
    ripAcc += dt * 26;
    while (ripAcc >= 1) {
      ripAcc -= 1;

      const r = rips.find((x) => !x.on) || rips[0], q = Math.random(), a = rand(TAU);
      const rad = q < 0.45 ? rand(3.36, 3.62) : q < 0.7 ? rand(2.12, 2.44) : q < 0.93 ? rand(1.74, 1.98) : rand(0.45, 1.3);
      r.on = true; r.t = 0; r.life = rand(0.7, 1.2); r.r0 = rand(0.05, 0.12); r.r1 = rand(0.3, 0.6); r.gain = 0.42;
      r.x = Math.cos(a) * rad; r.z = Math.sin(a) * rad; r.y = (q < 0.93 ? FT.poolY : FT.bowlY) + 0.02;
    }
    // 水落到下一层的地方再多给一些涟漪（比别处稍亮、稍大）：上层水盘溢流下来的水幕砸进下池（水幕底半径 1.87 米），中心水柱落回上层水盘
    fallAcc += dt * 18;
    while (fallAcc >= 1) {
      fallAcc -= 1;
      const r = rips.find((x) => !x.on) || rips[0], a = rand(TAU), inBowl = Math.random() < 0.33;
      const rad = inBowl ? rand(0.45, 1.3) : rand(1.8, 1.95);
      r.on = true; r.t = 0; r.life = rand(0.8, 1.3); r.r0 = rand(0.06, 0.14); r.r1 = rand(0.4, 0.75); r.gain = 0.6;
      r.x = Math.cos(a) * rad; r.z = Math.sin(a) * rad; r.y = (inBowl ? FT.bowlY : FT.poolY) + 0.02;
    }
    for (let i = 0; i < RIP_N; i++) {
      const r = rips[i];
      if (!r.on) continue;
      r.t += dt;
      const k = r.t / r.life;
      if (k >= 1) { r.on = false; ripMesh.setMatrixAt(i, _ripZero); continue; }
      const s = r.r0 + (r.r1 - r.r0) * (1 - (1 - k) * (1 - k)), f = (1 - k) * (1 - k) * r.gain;
      ripMesh.setMatrixAt(i, _ripM.makeScale(s, 1, s).setPosition(r.x, r.y, r.z));
      ripMesh.setColorAt(i, _ripC.setRGB(f, f, f));
    }
    ripMesh.instanceMatrix.needsUpdate = true;
    ripMesh.instanceColor.needsUpdate = true;
    if (isNight) ripMesh.material.color.setRGB(1.0, 0.72, 0.42); else ripMesh.material.color.setRGB(1, 1, 1); // 落点涟漪跟着换成暖色
    if (fx) {
      // 水压缓慢起伏，各股水线再叠加各自的相位，节奏自然
      const pulse = 1 + 0.07 * Math.sin(ft * 1.1) + 0.035 * Math.sin(ft * 2.7 + 1.3);
      const rot = ft * 0.1;
      // 1) 中心高水柱：从顶部尖嘴的嘴口喷出，一根紧凑的水柱，外面裹一层散开的水花，升到约 9.5 米高后落回上层水盘
      emit(fx, dt, 110, 'jet', () => {
        const vy = rand(9.0, 9.8) * pulse, a = rand(TAU), sp = rand(0.02, 0.16);
        fx.w({ x: Math.cos(a) * 0.05, y: FT.jetY, z: Math.sin(a) * 0.05, vx: Math.cos(a) * sp, vy, vz: Math.sin(a) * sp, life: fallTime(vy, FT.jetY - FT.bowlY), s0: rand(0.1, 0.16), s1: 0.05, c0: WATER.w0, c1: WATER.w1, grav: 9 });
      });
      emit(fx, dt, 60, 'spray', () => {
        const vy = rand(7.6, 9.2) * pulse, a = rand(TAU), sp = rand(0.18, 0.6);
        fx.w({ x: Math.cos(a) * 0.08, y: FT.jetY, z: Math.sin(a) * 0.08, vx: Math.cos(a) * sp, vy, vz: Math.sin(a) * sp, life: fallTime(vy, FT.jetY - FT.bowlY), s0: rand(0.06, 0.1), s1: 0.03, c0: WATER.ws, c1: WATER.w1, grav: 9 });
      });
      // 2) 上层水盘边缘一圈抛物线水线：10 股，从盘沿外缘出发落进下池（半径约 3.5 米处）。
      //    同一股的速度只带一点点抖动，粒子首尾相接，水线才连贯
      emit(fx, dt, 260, 'arc', () => {
        const i = Math.floor(rand(10)), a = rot + (i / 10) * TAU, k = (1 + 0.1 * Math.sin(ft * 1.9 + i * 1.7)) * pulse;
        const vo = 1.75 * k * rand(0.96, 1.04), vy = 2.6 * k * rand(0.96, 1.04), j = rand(-0.025, 0.025), c = Math.cos(a), s = Math.sin(a);
        fx.w({ x: c * 1.74 - s * j, y: FT.bowlY, z: s * 1.74 + c * j, vx: c * vo, vy, vz: s * vo, life: fallTime(vy, FT.bowlY - FT.poolY), s0: rand(0.07, 0.11), s1: 0.04, c0: WATER.w0, c1: WATER.w1, grav: 9 });
      });
      // 3) 池边一圈向内的小水柱：12 股
      emit(fx, dt, 130, 'rim', () => {
        const i = Math.floor(rand(12)), a = -rot * 0.7 + (i / 12) * TAU, k = (1 + 0.12 * Math.sin(ft * 2.3 + i * 2.1)) * pulse;
        const vi = 1.6 * k * rand(0.96, 1.04), vy = 3.6 * k * rand(0.96, 1.04), c = Math.cos(a), s = Math.sin(a);
        fx.w({ x: c * FT.rimR, y: FT.rimY, z: s * FT.rimR, vx: -c * vi, vy, vz: -s * vi, life: fallTime(vy, FT.rimY - FT.poolY), s0: rand(0.06, 0.09), s1: 0.03, c0: WATER.w0, c1: WATER.w1, grav: 9 });
      });
      // 4) 落水水花：三圈落点（抛物线水线、池边小水柱、溢流水幕的底部）与中心水柱落回水盘处
      emit(fx, dt, 100, 'splash', () => {
        const a = rand(TAU), q = Math.random(), sp = rand(0.2, 0.9);
        let r, y;
        if (q < 0.42) { r = rand(3.36, 3.62); y = FT.poolY; } else if (q < 0.66) { r = rand(2.12, 2.44); y = FT.poolY; } else if (q < 0.9) { r = rand(1.72, 1.98); y = FT.poolY; } else { r = rand(0.45, 1.3); y = FT.bowlY; }
        fx.w({ x: Math.cos(a) * r, y: y + 0.03, z: Math.sin(a) * r, vx: Math.cos(a) * sp, vy: rand(1.0, 2.4), vz: Math.sin(a) * sp, life: rand(0.3, 0.5), s0: rand(0.05, 0.1), s1: 0.03, c0: WATER.w0, c1: WATER.w1, grav: 9 });
      });
      // 5) 水落到下一层的地方：微溅的小水花——水幕砸进下池的一圈、中心水柱落回上层水盘（比落水水花更小、更矮、更多）
      emit(fx, dt, 90, 'fall', () => {
        const a = rand(TAU), inBowl = Math.random() < 0.34, sp = rand(0.1, 0.55);
        const r = inBowl ? rand(0.45, 1.3) : rand(1.78, 1.97), y = inBowl ? FT.bowlY : FT.poolY;
        fx.w({ x: Math.cos(a) * r, y: y + 0.02, z: Math.sin(a) * r, vx: Math.cos(a) * sp, vy: rand(0.8, 1.9), vz: Math.sin(a) * sp, life: rand(0.25, 0.45), s0: rand(0.035, 0.075), s1: 0.02, c0: WATER.w0, c1: WATER.w1, grav: 9 });
      });
      // 6) 水雾：大而淡的粒子缓慢上飘
      emit(fx, dt, 8, 'mist', () => {
        const a = rand(TAU), r = rand(0.4, 3.2), sp = rand(0.1, 0.4);
        fx.w({ x: Math.cos(a) * r, y: rand(1.0, 3.8), z: Math.sin(a) * r, vx: Math.cos(a) * sp, vy: rand(0.25, 0.7), vz: Math.sin(a) * sp, life: rand(2, 3), s0: rand(0.8, 1.2), s1: rand(1.6, 2.3), c0: WATER.m0, c1: WATER.m1, drag: 0.4 });
      });
      // 7) 夜里：发光水柱——沿中心水柱叠一层加色的柔光，越靠近喷口越亮，向上淡出
      if (isNight) emit(fx, dt, 9, 'glow', () => {
        const a = rand(TAU), r = rand(0, 0.22), t = rand() * rand(); // t：沿水柱的高度比例，两个随机数相乘 → 多数聚在喷口附近
        fx.p({ add: true, x: Math.cos(a) * r, y: FT.jetY + 0.2 + t * 4.2, z: Math.sin(a) * r, vx: 0, vy: rand(0.1, 0.4), vz: 0, life: rand(0.9, 1.5), s0: rand(1.0, 1.5), s1: rand(1.8, 2.6), c0: [1.0, 0.66, 0.32, 0.14 * FT_GAIN * (1 - t * 0.75)], c1: [1.0, 0.6, 0.28, 0] });
      });
      glowAcc += dt * 9;
      while (glowAcc >= 1) {
        glowAcc -= 1;
        const a = rand(TAU), r = rand(1, 4), TR = Math.random() < 0.5 ? W.tree : W.tree2;
        fx.p({ add: true, x: TR.x + Math.cos(a) * r * TR.s, y: rand(4.5, 8.5) * TR.s, z: TR.z + Math.sin(a) * r * TR.s, vx: 0, vy: rand(0.3, 0.9), vz: 0, life: rand(1.2, 2), s0: 0.22, s1: 0.02, c0: [1, 0.95, 0.5, 0.9], c1: [0.6, 1, 0.6, 0] });
      }
    }
  };

  return W;
}
