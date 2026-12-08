// 僵尸老家的小雨：雨丝、落地水花、地面涟漪。
// 全部交给 GPU：每条雨丝、每圈涟漪的位置和相位都在顶点着色器里由 uTime 推出来，
// CPU 每帧只改一个 uTime，不遍历、不上传任何缓冲，所以不占帧率。
import * as THREE from 'three';
import { SUN_DIR } from './batch.js';

// 雨区：僵尸老家那条街，从东侧木栅栏往西铺到雨停（x0）。
// 雨量是渐变的：僵尸出生点最密，越往植物那边（x 越小）越稀，过了马路西沿继续变稀，直到完全看不见
const BOX = [20.0, 46.2, -33.8, 33.8]; // x0（雨停的地方）, x1, z0, z1
const SPAWN_X = 42.0;                  // 僵尸出生点（world.spawns.zombies 正中那三个点 x = 42 / 43）：从这里开始变稀
const ROAD_X = 31.5;                   // 马路西沿（沥青 x 31.5 ~ 46.0，再往西是人行道 29.5 ~ 31.5）
const ROAD_DENS = 0.35;                // 走到马路西沿时的雨量（出生点 = 1）
const FADE_X = [BOX[0], BOX[0] + 6.0]; // 雨停前的最后六米：剩下的雨丝逐渐变淡，直到完全看不见
const RIPPLE_FADE_X = [ROAD_X, ROAD_X + 1.5]; // 涟漪 / 水花只落在马路上（人行道砖面高过它们，草地不起涟漪），贴着路沿淡出
const H = 15;                          // 云底高度（米）
const VEL = [-0.9, -7.5, 0.4];         // 下落速度（米/秒），带一点从东边吹来的风
const GROUND_Y = 0.05;                 // 涟漪贴地的高度：略高于沥青（0.02）、积水（0.028）和路面标线（0.045）
const RIPPLE_RATE = 2.2;               // 每个落点每秒落下一滴（涟漪寿命 = 1 / 2.2 ≈ 0.45 秒）

/** 雨量随 x 的变化（僵尸往植物那边走是 x 减小）：出生点及以东最密 → 马路西沿降到 ROAD_DENS → 过了马路一路降到 0 */
function density(x) {
  if (x >= SPAWN_X) return 1;
  if (x >= ROAD_X) return 1 - (1 - ROAD_DENS) * (SPAWN_X - x) / (SPAWN_X - ROAD_X);
  if (x > BOX[0]) return ROAD_DENS * (x - BOX[0]) / (ROAD_X - BOX[0]);
  return 0;
}

/**
 * 在 [xa, BOX[1]] 上按雨量抽落点的 x：把雨量折线切成几段，按面积占比选段，段内按面积反解位置。
 * 返回 { pick(u), area }：area 是折线下的面积（乘上 z 向长度就是等效雨区面积）。
 */
function sampler(xa) {
  const pts = [xa, ...[ROAD_X, SPAWN_X].filter((x) => x > xa && x < BOX[1]), BOX[1]];
  const segs = [];
  let area = 0;
  for (let i = 0; i + 1 < pts.length; i++) {
    const d0 = density(pts[i]), d1 = density(pts[i + 1]), a = (pts[i + 1] - pts[i]) * (d0 + d1) / 2;
    if (a > 0) segs.push({ x0: pts[i], len: pts[i + 1] - pts[i], d0, d1, a });
    area += a;
  }
  const pick = (u) => {
    let f = u * area, s = segs[segs.length - 1];
    for (const g of segs) { if (f < g.a) { s = g; break; } f -= g.a; }
    const q = Math.min(Math.max(f / s.a, 0), 1), dd = s.d1 - s.d0; // 段内按面积占比 0~1 的位置；这一段的密度线性变化
    const t = Math.abs(dd) < 1e-6 ? q : (-s.d0 + Math.sqrt(s.d0 * s.d0 + dd * (s.d0 + s.d1) * q)) / dd;
    return s.x0 + s.len * t;
  };
  return { pick, area };
}

const STREAK_X = sampler(BOX[0]); // 雨丝：一直铺到雨停
const RIPPLE_X = sampler(ROAD_X); // 涟漪 / 水花：只落在马路上
// 条数按「出生点处的密度和改成渐变之前一样」来定：原来 14000 条雨丝 / 2600 个落点均匀铺在 16.2 米宽（x 30.0 ~ 46.2）的雨区里
const N_STREAK = Math.round(14000 * STREAK_X.area / 16.2); // 雨丝条数
const N_RIPPLE = Math.round(2600 * RIPPLE_X.area / 16.2);  // 落点数：每个落点一圈涟漪 + 一朵水花

// 三个着色器共用：时间、雨区、淡出范围（uFade：雨丝是雨停前那几米，涟漪 / 水花是贴着马路西沿）、
// 像素换算（画面像素高度 / (2·tan(fov/2))）与一个哈希
const COMMON = `
uniform float uTime; uniform vec4 uBox; uniform vec2 uFade; uniform float uScale;
vec2 hash2(vec2 p) { vec3 p3 = fract(vec3(p.xyx) * vec3(0.1031, 0.1030, 0.0973)); p3 += dot(p3, p3.yzx + 33.33); return fract((p3.xx + p3.yz) * p3.zy); }
// 某个落点这一圈落在哪：每圈换一个位置（否则同一个点反复滴水，太规律）；cyc = 第几圈
vec3 dropAt(vec4 seed, float rate, out float cyc) {
	float tt = uTime * rate + seed.z * 7.31;
	cyc = floor(tt);
	vec2 jit = (hash2(seed.xy * 913.7 + cyc * vec2(0.618, 0.414)) - 0.5) * 1.3;
	return vec3(mix(uBox.x, uBox.y, seed.x) + jit.x, 0.0, mix(uBox.z, uBox.w, seed.y) + jit.y);
}`;

// 雨丝：落点固定在地面上，整条沿下落方向反推；带子始终朝向镜头
const STREAK_VS = `
attribute vec4 aSeed; // x / y：落点在雨区里的位置（0~1）；z：相位；w：随机数
uniform vec3 uVel; uniform float uH; uniform float uAlpha; uniform vec3 uSun;
varying vec2 vUv; varying float vA; varying float vBack;
${COMMON}
void main() {
	float sp = length(uVel);
	vec3 dir = uVel / sp;
	float ph = fract(uTime * sp / uH + aSeed.z); // 0 = 刚从云底落下，1 = 落地
	float h = (1.0 - ph) * uH;
	vec3 g = vec3(mix(uBox.x, uBox.y, aSeed.x), 0.0, mix(uBox.z, uBox.w, aSeed.y));
	vec3 head = g - dir * (h / -dir.y);
	vec3 wp = head - dir * (mix(0.35, 0.7, aSeed.w) * position.y); // position.y：0 = 下端，1 = 上端
	vec3 toCam = cameraPosition - wp;
	float dist = length(toCam);
	vec3 side = normalize(cross(dir, toCam));
	// 不足 1.1 像素宽的加宽到 1.1 像素，透明度按比例降低：远处的雨丝不闪、也不连成一片
	float k = clamp(0.006 * uScale / (1.1 * max(dist, 0.1)), 0.0, 1.0);
	float w = max(0.006, 1.1 * dist / uScale);
	wp += side * (position.x * w);
	vUv = position.xy;
	vA = uAlpha * k * mix(0.55, 1.0, aSeed.w)
		* smoothstep(uFade.x, uFade.y, g.x)        // 雨停前渐隐
		* smoothstep(0.5, 2.0, dist)              // 贴脸的雨丝淡出
		* (1.0 - smoothstep(35.0, 75.0, dist))    // 远处淡出：50 米外几乎看不见的雨丝直接不画
		* (1.0 - smoothstep(uH * 0.75, uH, h))   // 云底淡入
		* smoothstep(0.0, 0.08, 1.0 - ph);        // 落地前淡出：下端到地时整条刚好消失，不会凭空跳回云底
	vBack = max(dot(-toCam / dist, uSun), 0.0);  // 朝太阳看（逆光）时雨丝更亮
	gl_Position = vA > 0.003 ? projectionMatrix * viewMatrix * vec4(wp, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}`;
const STREAK_FS = `
varying vec2 vUv; varying float vA; varying float vBack;
void main() {
	float x = vUv.x * 2.0;
	float a = (1.0 - x * x) * (1.0 - vUv.y) * smoothstep(0.0, 0.06, vUv.y); // 下端亮、上端淡
	vec3 col = mix(vec3(0.74, 0.82, 0.92), vec3(1.0, 0.97, 0.9), vBack * vBack * vBack) * (0.85 + 0.9 * vBack * vBack);
	gl_FragColor = vec4(col, vA * a);
	#include <colorspace_fragment>
}`;

// 涟漪：贴地的一小块四边形，两圈向外扩散的环，越扩越细越淡
const RIPPLE_VS = `
attribute vec4 aSeed; attribute float aWet; // aWet：落点在积水里（涟漪更大、活得更久）
uniform float uRate; uniform float uGround; uniform float uAlpha;
varying vec2 vUv; varying float vT; varying float vA; varying float vR; varying float vMpp;
${COMMON}
void main() {
	float cyc;
	vec3 g = dropAt(aSeed, uRate * mix(1.0, 0.62, aWet), cyc);
	vT = fract(uTime * uRate * mix(1.0, 0.62, aWet) + aSeed.z * 7.31); // 0 → 1：一圈涟漪的一生
	float r = mix(0.07, 0.13, aSeed.w) * mix(1.0, 2.0, aWet);           // 最大半径（米）
	vR = r;
	vMpp = length(cameraPosition - g) / uScale;                         // 该处一个像素对应多少米
	vUv = position.xz;                                                    // 归一化：涟漪最大半径 = 1
	vA = uAlpha * mix(1.0, 1.3, aWet) * smoothstep(uFade.x, uFade.y, g.x); // 贴着马路西沿淡出
	vec3 wp = vec3(g.x + position.x * r, uGround, g.z + position.z * r);
	gl_Position = vA > 0.003 ? projectionMatrix * viewMatrix * vec4(wp, 1.0) : vec4(2.0, 2.0, 2.0, 1.0);
}`;
const RIPPLE_FS = `
varying vec2 vUv; varying float vT; varying float vA; varying float vR; varying float vMpp;
void main() {
	float d = length(vUv);
	if (d > 1.0) discard;
	float r1 = mix(0.12, 0.9, 1.0 - (1.0 - vT) * (1.0 - vT));
	float w = mix(0.075, 0.04, vT);                                  // 环宽（归一化）：越扩越细
	float wp = max(w, 1.1 * vMpp / vR);                             // 远处至少 1.1 像素宽，否则细环会闪
	float k = max(w / wp, 0.35);                                    // 加宽后按比例降低透明度（留一点底，远处也看得见）
	float ring = 1.0 - smoothstep(0.0, wp, abs(d - r1));
	float ring2 = (1.0 - smoothstep(0.0, wp, abs(d - r1 * 0.5))) * step(0.22, vT) * 0.4; // 里面紧跟的第二圈
	float fade = (1.0 - vT) * (1.0 - vT);
	float a = max(ring, ring2) * fade * vA * k;
	if (a < 0.004) discard;
	gl_FragColor = vec4(0.84, 0.91, 1.0, a);
	#include <colorspace_fragment>
}`;

// 水花：落点上一块朝向镜头的四边形，6 颗小水珠向外向上再落下，外加刚落地时的一小团亮斑
const SPLASH_VS = `
attribute vec4 aSeed; attribute float aWet;
uniform float uRate; uniform float uGround; uniform float uAlpha;
varying vec2 vP; varying float vS; varying float vA; varying float vRnd; varying float vMpp;
${COMMON}
void main() {
	float cyc;
	vec3 g = dropAt(aSeed, uRate * mix(1.0, 0.62, aWet), cyc);
	float s = fract(uTime * uRate * mix(1.0, 0.62, aWet) + aSeed.z * 7.31) / 0.34; // 水花只占涟漪一生的前 34%
	vec4 mv = viewMatrix * vec4(g.x, uGround - 0.02, g.z, 1.0);
	vMpp = -mv.z / uScale;                       // 该处一个像素对应多少米
	vP = vec2(position.x * 0.15, position.y * 0.15);
	mv.xy += vP;
	vS = s; vRnd = aSeed.w;
	vA = s < 1.0 ? uAlpha * smoothstep(uFade.x, uFade.y, g.x) * smoothstep(0.4, 1.5, -mv.z) : 0.0;
	gl_Position = vA > 0.003 ? projectionMatrix * mv : vec4(2.0, 2.0, 2.0, 1.0);
}`;
const SPLASH_FS = `
varying vec2 vP; varying float vS; varying float vA; varying float vRnd; varying float vMpp;
void main() {
	float rad = max(0.008, 0.75 * vMpp);         // 水珠半径（米）：远处至少 0.75 像素
	float k = 0.008 / rad;                       // 加粗后按比例降低透明度
	float a = 0.0;
	for (int i = 0; i < 5; i++) {
		float fi = float(i);
		// 每颗水珠的方位和初速都不同（等间距排一圈的话，近看像个齿轮）
		float ang = fract(sin(fi * 12.9898 + vRnd * 78.233) * 43758.5453) * 6.2832;
		float sp = 0.35 + 0.65 * fract(sin(fi * 39.3468 + vRnd * 11.135) * 24634.6345);
		vec2 c = vec2(cos(ang) * 0.1 * sp * vS, 0.13 * sp * 4.0 * vS * (1.0 - vS));
		a = max(a, 1.0 - smoothstep(rad * 0.4, rad, length((vP - c) * vec2(1.0, 0.6)))); // 竖着拉长一点：飞得很快
	}
	float core = (1.0 - smoothstep(0.0, 0.025 + 0.03 * vS, length(vP * vec2(1.0, 2.0)))) * (1.0 - smoothstep(0.0, 0.35, vS));
	a = max(a * (1.0 - vS * 0.5), core * 0.7) * vA * k;
	if (a < 0.004) discard;
	gl_FragColor = vec4(0.92, 0.97, 1.0, a);
	#include <colorspace_fragment>
}`;

/** 固定种子的随机数（每次构建的雨都一样） */
function rng(seed) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6D2B79F5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** 一块四边形 + 每实例一份种子；包围球按整个雨区给（实例位置是着色器里算的） */
function quadGeo(verts, seed, wet) {
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(verts), 3));
  g.setIndex([0, 1, 2, 0, 2, 3]);
  g.setAttribute('aSeed', new THREE.InstancedBufferAttribute(seed, 4));
  if (wet) g.setAttribute('aWet', new THREE.InstancedBufferAttribute(wet, 1));
  g.instanceCount = seed.length / 4;
  g.boundingSphere = new THREE.Sphere(
    new THREE.Vector3((BOX[0] + BOX[1]) / 2, H / 2, 0),
    Math.hypot((BOX[1] - BOX[0]) / 2 + 2, H / 2, BOX[3]) + 1,
  );
  return g;
}

/**
 * 在 scene 里建好雨丝、涟漪、水花三个网格（一直挂在场景里，着色器在加载阶段就编译好）。
 * opts.puddleAt(x, z)：该处是否在积水里；opts.quality：低 / 中画质按比例减少条数。
 */
export function createRain(scene, opts = {}) {
  const rnd = rng(20240607);
  const toSeed = (x) => (x - BOX[0]) / (BOX[1] - BOX[0]); // 落点的 x → 着色器里 uBox 的 0~1 坐标
  const sSeed = new Float32Array(N_STREAK * 4);
  for (let i = 0; i < N_STREAK; i++) {
    sSeed[i * 4] = toSeed(STREAK_X.pick(rnd())); // 落点跟着雨量走：出生点最密，越往西越稀
    for (let k = 1; k < 4; k++) sSeed[i * 4 + k] = rnd();
  }
  const rSeed = new Float32Array(N_RIPPLE * 4), wet = new Float32Array(N_RIPPLE);
  for (let i = 0; i < N_RIPPLE; i++) {
    const x = RIPPLE_X.pick(rnd()), z = BOX[2] + (BOX[3] - BOX[2]) * rnd();
    rSeed[i * 4] = toSeed(x); rSeed[i * 4 + 1] = (z - BOX[2]) / (BOX[3] - BOX[2]);
    for (let k = 2; k < 4; k++) rSeed[i * 4 + k] = rnd();
    wet[i] = opts.puddleAt && opts.puddleAt(x, z) ? 1 : 0;
  }
  // 三个材质共用同一组 uniform 对象：每帧只改 uTime / uScale
  const U = {
    uTime: { value: 0 },
    uBox: { value: new THREE.Vector4(BOX[0], BOX[1], BOX[2], BOX[3]) },
    uScale: { value: 600 },
    uSun: { value: SUN_DIR },
  };
  const fade = (r) => ({ uFade: { value: new THREE.Vector2(r[0], r[1]) } });
  const mat = (vs, fs, uniforms) => new THREE.ShaderMaterial({
    uniforms: Object.assign({}, U, uniforms), vertexShader: vs, fragmentShader: fs,
    transparent: true, depthWrite: false, side: THREE.DoubleSide,
  });
  const streakGeo = quadGeo([-0.5, 0, 0, 0.5, 0, 0, 0.5, 1, 0, -0.5, 1, 0], sSeed);
  const rippleGeo = quadGeo([-1, 0, -1, 1, 0, -1, 1, 0, 1, -1, 0, 1], rSeed, wet);
  const splashGeo = quadGeo([-1, 0, 0, 1, 0, 0, 1, 1, 0, -1, 1, 0], rSeed, wet);
  const rate = { value: RIPPLE_RATE }, ground = { value: GROUND_Y };
  const streak = new THREE.Mesh(streakGeo, mat(STREAK_VS, STREAK_FS, {
    uVel: { value: new THREE.Vector3(VEL[0], VEL[1], VEL[2]) }, uH: { value: H }, uAlpha: { value: 0.5 }, ...fade(FADE_X),
  }));
  const ripple = new THREE.Mesh(rippleGeo, mat(RIPPLE_VS, RIPPLE_FS, { uRate: rate, uGround: ground, uAlpha: { value: 0.55 }, ...fade(RIPPLE_FADE_X) }));
  const splash = new THREE.Mesh(splashGeo, mat(SPLASH_VS, SPLASH_FS, { uRate: rate, uGround: ground, uAlpha: { value: 0.8 }, ...fade(RIPPLE_FADE_X) }));
  ripple.renderOrder = 2; splash.renderOrder = 3; streak.renderOrder = 4; // 画在积水（1）之后、粒子（5+）之前
  scene.add(ripple, splash, streak);
  const rain = {
    streak, ripple, splash,
    /** 每帧调用：time = 游戏时间（秒），bufH = 当前画面缓冲的像素高度 */
    update(time, camera, bufH) {
      U.uTime.value = time % 600; // 600 秒回绕一次，只为防 float 精度变差；跳一次看不出来
      U.uScale.value = bufH / (2 * Math.tan(camera.fov * Math.PI / 360));
    },
    setQuality(q) {
      const k = q === 'low' ? 0.4 : q === 'medium' ? 0.7 : 1;
      streakGeo.instanceCount = Math.floor(N_STREAK * k);
      rippleGeo.instanceCount = Math.floor(N_RIPPLE * k);
      splashGeo.instanceCount = Math.floor(N_RIPPLE * k);
    },
  };
  rain.setQuality(opts.quality || 'high');
  return rain;
}
