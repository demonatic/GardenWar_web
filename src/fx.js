// 特效：粒子（加色 / 普通 / 水滴 / 火星四层）、曳光弹、冲击环、爆炸气浪、闪光灯、飘字、镜头震动
import * as THREE from 'three';
import { rand, randUnit, randInCone, TAU, clamp, damp } from './util.js';
import { BEAM_N, BEAM_U } from './gi.js';

const _c = new THREE.Color();
const _cache = new Map();
/** 十六进制颜色 → 线性空间 [r,g,b,a] */
export function C(hex, a = 1) {
  let c = _cache.get(hex);
  if (!c) { _c.set(hex); c = [_c.r, _c.g, _c.b]; _cache.set(hex, c); }
  return [c[0], c[1], c[2], a];
}

const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _q = new THREE.Quaternion(), _m = new THREE.Matrix4(), _s = new THREE.Vector3(), _p = new THREE.Vector3(), _f = new THREE.Vector3();
const Z = new THREE.Vector3(0, 0, 1);

// vSoft：x = 粒子的世界直径，y = 粒子中心的世界高度，z / w = 相机右 / 上向量的 y 分量（点精灵逐片元还原世界高度用）
const PVS = `
attribute vec4 aColor; attribute float aSize; uniform float uScale; varying vec4 vColor; varying vec4 vSoft;
void main(){ vec4 mv = modelViewMatrix * vec4(position, 1.0); float dist = -mv.z; vColor = aColor; vColor.a *= smoothstep(0.4, 2.6, dist); float px = min(aSize * uScale / max(0.1, dist), 420.0); gl_PointSize = px; vSoft = vec4(px * max(0.1, dist) / uScale, position.y, viewMatrix[1][0], viewMatrix[1][1]); gl_Position = projectionMatrix * mv; }`;
const PFS = `
varying vec4 vColor; varying vec4 vSoft;
void main(){ vec2 pc = gl_PointCoord - 0.5; float d = length(pc); float a = smoothstep(0.5, 0.12, d);
  // 软粒子：与地面相交处按片元高度淡出，不留下一条硬切线（gl_PointCoord 的 y 向下，所以取负）
  a *= smoothstep(-0.04, 0.16, vSoft.y + (vSoft.z * pc.x - vSoft.w * pc.y) * vSoft.x);
  if (a < 0.01) discard; gl_FragColor = vec4(vColor.rgb, vColor.a * a);
#include <colorspace_fragment>
}`;

// 拖尾层（水滴 / 火星）：点精灵沿屏幕空间的速度方向拉长（速度越快拖得越长，像长曝光下的水滴），中间亮白、边缘取 uEdge（水滴淡蓝、火星橙红）
const WVS = `
attribute vec4 aColor; attribute float aSize; attribute vec3 aVel; uniform float uScale; uniform float uStreak; uniform float uMax; varying vec4 vColor; varying vec4 vSoft; varying vec2 vDir; varying float vStretch;
void main(){
  vec4 mv = modelViewMatrix * vec4(position, 1.0); float dist = -mv.z;
  vColor = aColor; vColor.a *= smoothstep(0.4, 2.6, dist);
  vec3 vv = (modelViewMatrix * vec4(aVel, 0.0)).xyz; float sp = length(vv.xy);
  vDir = sp > 1e-3 ? vv.xy / sp : vec2(0.0, 1.0);
  vStretch = 1.0 + min(sp * uStreak / max(aSize, 0.04), uMax);
  float px = min(aSize * uScale / max(0.1, dist), 420.0);
  gl_PointSize = min(px * vStretch, 480.0);
  vSoft = vec4(px * max(0.1, dist) / uScale, position.y, viewMatrix[1][0], viewMatrix[1][1]);
  gl_Position = projectionMatrix * mv; }`;
const WFS = `
uniform vec3 uEdge; varying vec4 vColor; varying vec4 vSoft; varying vec2 vDir; varying float vStretch;
void main(){
  vec2 pc = vec2(gl_PointCoord.x - 0.5, 0.5 - gl_PointCoord.y); // 改成 y 向上，和视图空间的速度方向一致
  vec2 q = vec2(dot(pc, vDir), dot(pc, vec2(-vDir.y, vDir.x))) * vec2(1.0, vStretch);
  float d = length(q);
  float a = smoothstep(0.5, 0.1, d);
  // 软粒子：与地面相交处按片元高度淡出
  a *= smoothstep(-0.04, 0.16, vSoft.y + (vSoft.z * pc.x + vSoft.w * pc.y) * vSoft.x);
  if (a < 0.01) discard;
  gl_FragColor = vec4(mix(uEdge, vec3(1.0), smoothstep(0.45, 0.08, d)) * vColor.rgb, vColor.a * a);
#include <colorspace_fragment>
}`;
// 曳光弹 / 激光束：一段线段展开成一条始终朝向镜头的带子。position.z 沿线段方向（-0.5 起端 → 0.5 末端），
// position.y 是带子上的横向位置（-0.5 → 0.5）。带子粗细 = 实例矩阵的 y 缩放（起端）→ × aTaper（末端）
const TRVS = `
  vec4 mvPosition = modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, position.z, 1.0);
  vec3 trDir = normalize((modelViewMatrix * instanceMatrix * vec4(0.0, 0.0, 1.0, 0.0)).xyz);
  vec3 trSide = cross(trDir, normalize(-mvPosition.xyz)); // 垂直于光束和视线的方向：带子在这个方向上展开
  float trLen = length(trSide);
  trSide = trLen > 1e-4 ? trSide / trLen : vec3(0.0, 1.0, 0.0); // 光束正对镜头时退化成长度 0 的点，取个任意方向
  mvPosition.xyz += trSide * (position.y * length(instanceMatrix[1].xyz) * mix(1.0, aTaper, position.z + 0.5));
  gl_Position = projectionMatrix * mvPosition;
  vAlpha = aAlpha; vEdge = position.y * 2.0; vFlow = aFlow; vAlong = (position.z + 0.5) * length(instanceMatrix[2].xyz);
  // 淡出用：离末端还有多远（米），和带子顶点的世界高度。视图矩阵的旋转部分是正交的，逆 = 转置：世界坐标 = 相机位置 + 转置 × 视图坐标，
  // 所以世界高度 = cameraPosition.y + dot(viewMatrix[1].xyz, mvPosition.xyz)（viewMatrix[1] 是第二列，不是第二行——取成行的话，
  // 镜头朝东西方向、略微俯视时高度会多出「距离 × 俯角」，贴地淡出就失效了）
  vFade = aFade; vTail = (0.5 - position.z) * length(instanceMatrix[2].xyz);
  vWorldY = cameraPosition.y + dot(viewMatrix[1].xyz, mvPosition.xyz);`;
// aAlpha：0 = 加色发光（硬边，和以前一样）；> 0 = 实体光束，数值是不透明度；< 0 = 加色发光（边缘柔和淡出）
const TRFS = `
  float trA = abs(vEdge);
  if (vAlpha > 0.0) { // 实体光束：中间一段饱满的颜色，两侧接一圈柔和淡出的同色光晕
    float trBody = 1.0 - smoothstep(0.26, 0.58, trA);
    float trGlow = 1.0 - smoothstep(0.15, 1.0, trA);
    float trK = max(trBody, trGlow * 0.7); // 颜色和透明度一起按剖面淡出（预乘混合：只让透明度淡出的话，整条带子都在叠加满红，边缘是硬的）
    gl_FragColor.rgb *= trK; gl_FragColor.a = vAlpha * trK;
  } else {
    gl_FragColor.a = 0.0;
    if (vAlpha < 0.0) gl_FragColor.rgb *= 1.0 - vEdge * vEdge;
  }
  if (vFlow > 0.0) { // 沿光束流动的亮带：从起端（枪口）流向末端，亮度在 0.6~1.4 倍之间起伏
    float s = vAlong * 3.4 - uTime * vFlow;
    float b = 0.5 + 0.5 * sin(s);
    b = b * b * (0.65 + 0.35 * sin(s * 0.31 + 1.3)); // 两层不同波长的亮带叠在一起，不那么规则
    // 亮带在屏幕上挤到一两个像素以内时（光束的远端）淡出成平均亮度，不闪
    gl_FragColor.rgb *= mix(0.6 + 0.8 * b, 0.8, clamp(fwidth(s) * 0.5, 0.0, 1.0));
  }
  // 贴地淡出（vFade.x = 高度，米）与两端淡出（vFade.y = 长度，米）：带子靠深度测试被地面挡住，切口是硬的——
  // 钻进地面、或在枪口和落点处收尾之前先淡掉，地面上和落点上才不留一条硬切线
  if (vFade.x > 0.0) gl_FragColor.rgb *= smoothstep(0.0, vFade.x, vWorldY);
  if (vFade.y > 0.0) gl_FragColor.rgb *= smoothstep(0.0, vFade.y, vAlong) * smoothstep(0.0, vFade.y, vTail);`;

// 爆炸气浪：贴地的一圈软边冲击波。高斯剖面（外沿稍陡、内侧拖尾），沿圆周有粗细和明暗的起伏，不是一圈等宽的硬边环
const SVS = `
varying vec2 vP;
void main(){ vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
const SFS = `
uniform vec3 uColor; uniform float uAlpha; uniform float uR; uniform float uW; uniform float uSeed; varying vec2 vP;
void main(){
  float d = length(vP), a = d > 1e-4 ? atan(vP.y, vP.x) : 0.0; // 正中心的 atan(0,0) 未定义，个别显卡会算出 NaN
  float n = 0.5 + 0.5 * sin(a * 3.0 + uSeed) * sin(a * 7.0 - uSeed * 1.3); // 沿圆周 0~1 的起伏
  float w = uW * (0.7 + 0.6 * n);
  float x = (d - uR) / (d > uR ? w * 0.6 : w * 1.7);
  float g = exp(-x * x) * (0.5 + 0.5 * n) * (1.0 - smoothstep(0.9, 1.0, d)) * smoothstep(0.0, 0.06, d);
  float al = g * uAlpha;
  if (al < 0.002) discard;
  gl_FragColor = vec4(uColor, al);
  #include <colorspace_fragment>
}`;

// 水面涟漪（踩水用）：贴在水面上的一块圆片。三圈细环一圈比一圈晚一点出发，先快后慢向外扩，越扩越细、越扩越淡。
// aRip：x = 进度 0~1，y = 随机种子，z = 涟漪亮度；
// aRect：这块水面所属泳池的矩形（中心 x、z 与半宽、半深），画到泳池外面去的部分丢弃
const RVS = `
attribute vec4 aRip; attribute vec4 aRect; varying vec2 vP; varying vec4 vRip; varying vec4 vRect; varying vec2 vW;
void main(){ vP = position.xz; vRip = aRip; vRect = aRect; vec4 wp = instanceMatrix * vec4(position, 1.0); vW = wp.xz; gl_Position = projectionMatrix * modelViewMatrix * wp; }`;
const RFS = `
varying vec2 vP; varying vec4 vRip; varying vec4 vRect; varying vec2 vW;
void main(){
  if (abs(vW.x - vRect.x) > vRect.z || abs(vW.y - vRect.y) > vRect.w) discard;
  float d = length(vP), t = vRip.x, seed = vRip.y;
  float ang = d > 1e-4 ? atan(vP.y, vP.x) : 0.0;
  float ring = 0.0, trough = 0.0;
  for (int i = 0; i < 3; i++) {
    float fi = float(i);
    float tt = clamp(t * 1.3 - 0.14 * fi, 0.0, 1.0); // 后两圈晚一点出发
    float e = 1.0 - (1.0 - tt) * (1.0 - tt); // 扩散进度：先快后慢
    float r = mix(0.1, 0.9 - 0.13 * fi, e);
    float x = (d - r) / mix(0.085, 0.05, tt); // 宽而柔的波峰，越扩越细
    float n = 0.82 + 0.18 * sin(ang * (4.0 + 2.0 * fi) + seed * (1.0 + fi)); // 沿圆周略有明暗起伏
    float q = max(1.0 - e, 0.0);
    float f = q * sqrt(q) * smoothstep(0.0, 0.12, tt); // 很快浮现，然后越扩越淡：扩到一半只剩三成半，扩到头几乎看不见
    ring += exp(-x * x) * n * f; // 波峰：一道淡淡的高光
    float xd = (d - r + mix(0.09, 0.06, tt)) / mix(0.1, 0.065, tt); // 波谷：紧挨在波峰内侧的一圈更淡的暗带
    trough += exp(-xd * xd) * f;
  }
  ring *= vRip.z; trough *= vRip.z * 0.2;
  float al = clamp(trough, 0.0, 1.0);
  if (ring + al < 0.004) discard;
  gl_FragColor = vec4(vec3(0.84, 0.94, 1.0) * ring, al); // 预乘 alpha：波峰是加色的高光，波谷只压暗水面
  #include <colorspace_fragment>
}`;


class Layer {
  /** streak = true：拖尾层（沿速度方向拉伸的水滴 / 火星），用 WVS / WFS 着色器；edge = 拖尾边缘的颜色，maxStretch = 最大拉伸倍数 */
  constructor(scene, cap, additive, streak = false, edge = [0.7, 0.87, 1.0], maxStretch = 4) {
    this.cap = cap; this.n = 0; this.additive = additive; this.streak = streak;
    this.pos = new Float32Array(cap * 3); this.col = new Float32Array(cap * 4); this.size = new Float32Array(cap);
    this.vel = new Float32Array(cap * 3); this.life = new Float32Array(cap); this.max = new Float32Array(cap);
    this.s0 = new Float32Array(cap); this.s1 = new Float32Array(cap);
    this.c0 = new Float32Array(cap * 4); this.c1 = new Float32Array(cap * 4);
    this.grav = new Float32Array(cap); this.drag = new Float32Array(cap);
    this.floor = new Float32Array(cap); this.bounce = new Float32Array(cap); // 落地高度（默认地面）与弹性
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aColor', new THREE.BufferAttribute(this.col, 4).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('aSize', new THREE.BufferAttribute(this.size, 1).setUsage(THREE.DynamicDrawUsage));
    if (streak) g.setAttribute('aVel', new THREE.BufferAttribute(this.vel, 3).setUsage(THREE.DynamicDrawUsage));
    g.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({
      uniforms: streak ? { uScale: { value: 600 }, uStreak: { value: 0.035 }, uMax: { value: maxStretch }, uEdge: { value: new THREE.Vector3(edge[0], edge[1], edge[2]) } } : { uScale: { value: 600 } }, vertexShader: streak ? WVS : PVS, fragmentShader: streak ? WFS : PFS,
      transparent: true, depthWrite: false, blending: additive ? THREE.AdditiveBlending : THREE.NormalBlending,
    });
    this.geo = g;
    this.points = new THREE.Points(g, this.mat);
    this.points.frustumCulled = false;
    this.points.renderOrder = additive ? 6 : 5;
    scene.add(this.points);
  }
  spawn(o) {
    if (this.n >= this.cap) return;
    const i = this.n++, i3 = i * 3, i4 = i * 4;
    this.pos[i3] = o.x; this.pos[i3 + 1] = o.y; this.pos[i3 + 2] = o.z;
    this.vel[i3] = o.vx || 0; this.vel[i3 + 1] = o.vy || 0; this.vel[i3 + 2] = o.vz || 0;
    this.life[i] = this.max[i] = o.life || 1;
    this.s0[i] = o.s0 === undefined ? 0.3 : o.s0; this.s1[i] = o.s1 === undefined ? 0 : o.s1;
    const c0 = o.c0, c1 = o.c1 || [c0[0], c0[1], c0[2], 0];
    for (let k = 0; k < 4; k++) { this.c0[i4 + k] = c0[k]; this.c1[i4 + k] = c1[k]; }
    this.grav[i] = o.grav || 0; this.drag[i] = o.drag || 0; this.floor[i] = o.floor || 0; this.bounce[i] = o.bounce || 0;
    this.size[i] = this.s0[i];
    for (let k = 0; k < 4; k++) this.col[i4 + k] = c0[k];
  }
  _move(i, j) {
    if (i === j) return;
    const i3 = i * 3, j3 = j * 3, i4 = i * 4, j4 = j * 4;
    for (let k = 0; k < 3; k++) { this.pos[i3 + k] = this.pos[j3 + k]; this.vel[i3 + k] = this.vel[j3 + k]; }
    for (let k = 0; k < 4; k++) { this.c0[i4 + k] = this.c0[j4 + k]; this.c1[i4 + k] = this.c1[j4 + k]; this.col[i4 + k] = this.col[j4 + k]; }
    this.life[i] = this.life[j]; this.max[i] = this.max[j]; this.s0[i] = this.s0[j]; this.s1[i] = this.s1[j];
    this.floor[i] = this.floor[j]; this.bounce[i] = this.bounce[j];
    this.grav[i] = this.grav[j]; this.drag[i] = this.drag[j]; this.size[i] = this.size[j];
  }
  update(dt) {
    let i = 0;
    while (i < this.n) {
      this.life[i] -= dt;
      if (this.life[i] <= 0) { this._move(i, --this.n); continue; }
      const k = 1 - this.life[i] / this.max[i], i3 = i * 3, i4 = i * 4;
      const d = Math.max(0, 1 - this.drag[i] * dt);
      this.vel[i3] *= d; this.vel[i3 + 1] = this.vel[i3 + 1] * d - this.grav[i] * dt; this.vel[i3 + 2] *= d;
      this.pos[i3] += this.vel[i3] * dt; this.pos[i3 + 1] += this.vel[i3 + 1] * dt; this.pos[i3 + 2] += this.vel[i3 + 2] * dt;
      // 落到地面（或 o.floor 指定的高度）后停住；bounce > 0 的会弹几下
      if (this.pos[i3 + 1] < this.floor[i] + 0.02 && this.grav[i] > 0) {
        this.pos[i3 + 1] = this.floor[i] + 0.02;
        const b = this.bounce[i];
        this.vel[i3 + 1] = b > 0 ? -this.vel[i3 + 1] * b : 0;
        if (b > 0) { this.vel[i3] *= 0.6; this.vel[i3 + 2] *= 0.6; }
      }
      this.size[i] = this.s0[i] + (this.s1[i] - this.s0[i]) * k;
      for (let c = 0; c < 4; c++) this.col[i4 + c] = this.c0[i4 + c] + (this.c1[i4 + c] - this.c0[i4 + c]) * k;
      i++;
    }
    this.geo.setDrawRange(0, this.n);
    this.geo.attributes.position.needsUpdate = true;
    this.geo.attributes.aColor.needsUpdate = true;
    this.geo.attributes.aSize.needsUpdate = true;
    if (this.streak) this.geo.attributes.aVel.needsUpdate = true;
  }
  clear() { this.n = 0; this.geo.setDrawRange(0, 0); }
}

export class FX {
  constructor(scene, camera, floatLayer) {
    this.scene = scene; this.camera = camera;
    this.add = new Layer(scene, 2400, true);
    this.norm = new Layer(scene, 2000, false); // 容量留足：两队同时炮击时十来发炮弹的黑烟（每发每秒一百多团）加爆炸的烟尘要装得下
    this.water = new Layer(scene, 1500, false, true); // 水滴层：喷泉的水
    this.spark = new Layer(scene, 700, true, true, [1.0, 0.5, 0.15], 7); // 火星层：加色 + 拖尾
    this.orbSpark = new Layer(scene, 600, true, true, [0.18, 0.38, 1.0], 7); // 老兵光球坍缩时向内流的星屑：加色 + 拖尾，蓝色的边（普通火星是橙红的边）
    this.hold = new Layer(scene, 24, true); // 常亮光斑层：激光的枪口 / 落点光团，每帧由持有者改位置和大小（见 glow()）
    this.gl = [];
    this.bl = []; // 激光的线光（照亮周围，见 beamLight）
    this.night = false; // 夜晚才让线光生效（由 game.setNight 设置）
    /** 查「某个点正下方的表面高度」，由 game.js 传入（physics.groundAt）；没接上时按地面 0 算 */
    this.groundAt = null;
    this.shakeAmt = 0;
    this.time = 0;

    // 曳光弹 / 激光束
    this.TCAP = 512; // 激光束整条弹道都要保留半秒左右，混战里两队仙人掌同时开火也放得下
    this.tr = [];
    // 一段线段 = 一条始终朝向镜头的带子（4 个顶点、2 个三角形）
    const trGeo = new THREE.BufferGeometry();
    trGeo.setAttribute('position', new THREE.BufferAttribute(new Float32Array([0, -0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5]), 3));
    trGeo.setIndex([0, 1, 2, 0, 2, 3]);
    // aTaper = 末端粗细 / 起端粗细（按屏幕像素限宽时，线段一头粗一头细，光束边缘才是平滑的）；
    // aAlpha = 这一段怎么混：0 加色发光（硬边）；> 0 实体光束，数值是不透明度；< 0 加色发光（边缘柔和淡出）
    this.trTaper = new THREE.InstancedBufferAttribute(new Float32Array(this.TCAP).fill(1), 1).setUsage(THREE.DynamicDrawUsage);
    this.trAlpha = new THREE.InstancedBufferAttribute(new Float32Array(this.TCAP), 1).setUsage(THREE.DynamicDrawUsage);
    this.trFlow = new THREE.InstancedBufferAttribute(new Float32Array(this.TCAP), 1).setUsage(THREE.DynamicDrawUsage); // 流动亮带的角速度（0 = 不流动）
    this.trFade = new THREE.InstancedBufferAttribute(new Float32Array(this.TCAP * 2), 2).setUsage(THREE.DynamicDrawUsage); // x = 贴地淡出的高度，y = 两端淡出的长度（米，0 = 不淡出）
    trGeo.setAttribute('aTaper', this.trTaper);
    trGeo.setAttribute('aAlpha', this.trAlpha);
    trGeo.setAttribute('aFlow', this.trFlow);
    trGeo.setAttribute('aFade', this.trFade);
    this.trTime = { value: 0 };
    // 预乘 alpha 混合：颜色直接相加、背景按 (1 - alpha) 保留——alpha 为 0 的段就是纯加色，alpha 接近 1 的段是实体，
    // 亮背景上的实体红不会被冲淡成橙黄色
    const trMat = new THREE.MeshBasicMaterial({ color: 0xffffff, side: THREE.DoubleSide, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, transparent: true, depthWrite: false, toneMapped: false });
    trMat.onBeforeCompile = (sh) => {
      sh.uniforms.uTime = this.trTime;
      sh.vertexShader = 'attribute float aTaper;\nattribute float aAlpha;\nattribute float aFlow;\nattribute vec2 aFade;\nvarying float vAlpha;\nvarying float vEdge;\nvarying float vFlow;\nvarying float vAlong;\nvarying vec2 vFade;\nvarying float vTail;\nvarying float vWorldY;\n' + sh.vertexShader.replace('#include <project_vertex>', TRVS);
      sh.fragmentShader = 'varying float vAlpha;\nvarying float vEdge;\nvarying float vFlow;\nvarying float vAlong;\nvarying vec2 vFade;\nvarying float vTail;\nvarying float vWorldY;\nuniform float uTime;\n' + sh.fragmentShader.replace('#include <dithering_fragment>', '#include <dithering_fragment>\n' + TRFS);
    };
    this.trMesh = new THREE.InstancedMesh(trGeo, trMat, this.TCAP);
    this.trMesh.frustumCulled = false; this.trMesh.count = 0; this.trMesh.renderOrder = 7;
    const col = new THREE.Color(1, 1, 1);
    for (let i = 0; i < this.TCAP; i++) this.trMesh.setColorAt(i, col);
    scene.add(this.trMesh);

    // 冲击环
    this.rings = [];
    const ringGeo = new THREE.RingGeometry(0.86, 1, 48).rotateX(-Math.PI / 2);
    for (let i = 0; i < 14; i++) {
      const m = new THREE.Mesh(ringGeo, new THREE.MeshBasicMaterial({ color: 0xffffff, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }));
      m.visible = false; m.renderOrder = 4;
      scene.add(m);
      this.rings.push({ mesh: m, t: 0, life: 0, r0: 0, r1: 1, on: false });
    }

    // 爆炸气浪（软边冲击波）：硬边的冲击环只留给技能 / 指示用
    this.shocks = [];
    const shockGeo = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    for (let i = 0; i < 8; i++) {
      const m = new THREE.Mesh(shockGeo, new THREE.ShaderMaterial({
        uniforms: { uColor: { value: new THREE.Color(1, 1, 1) }, uAlpha: { value: 0 }, uR: { value: 0 }, uW: { value: 0.06 }, uSeed: { value: 0 } },
        vertexShader: SVS, fragmentShader: SFS, transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
      }));
      m.visible = false; m.renderOrder = 4; m.frustumCulled = false;
      scene.add(m);
      this.shocks.push({ mesh: m, t: 0, life: 0, r0: 0, r1: 1, a: 1, pow: 2, on: false });
    }

    // 水面涟漪（踩水用）：实例化的圆片，三圈细环都在着色器里画（见 RVS / RFS）
    this.RIP_CAP = 16;
    const ripGeo = new THREE.CircleGeometry(1, 40).rotateX(-Math.PI / 2);
    this.ripAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.RIP_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    this.ripRect = new THREE.InstancedBufferAttribute(new Float32Array(this.RIP_CAP * 4), 4).setUsage(THREE.DynamicDrawUsage);
    ripGeo.setAttribute('aRip', this.ripAttr);
    ripGeo.setAttribute('aRect', this.ripRect);
    this.ripMesh = new THREE.InstancedMesh(ripGeo, new THREE.ShaderMaterial({
      vertexShader: RVS, fragmentShader: RFS, transparent: true, depthWrite: false, side: THREE.DoubleSide,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    }), this.RIP_CAP);
    this.ripMesh.frustumCulled = false; this.ripMesh.renderOrder = 4; this.ripMesh.count = 0;
    scene.add(this.ripMesh);
    this.rips = [];
    for (let i = 0; i < this.RIP_CAP; i++) this.rips.push({ on: false, t: 0, life: 1, x: 0, y: 0, z: 0, R: 1, ring: 0, seed: 0, pool: null, follow: null });

    // 闪光灯：每盏点光源都要让全场景每个像素多算一次光照，不用时强度为 0 也照样算。
    // 平时只启用 2 盏（足够覆盖「开火闪光 + 爆炸」同时出现的情况），「超高」画质才把另外 2 盏也打开；
    // 数量只在切换画质时变一次，之后固定，避免对局中反复重编译着色器
    this.lights = [];
    for (let i = 0; i < 4; i++) {
      const l = new THREE.PointLight(0xffffff, 0, 14, 1.6);
      if (i >= 2) l.visible = false;
      scene.add(l);
      this.lights.push({ light: l, t: 0, life: 0, power: 0, curve: 1 });
    }
    this.nLights = 2;

    // 飘字
    this.floatLayer = floatLayer;
    this.floats = [];
    if (floatLayer) {
      for (let i = 0; i < 26; i++) {
        const el = document.createElement('div');
        el.className = 'floater';
        floatLayer.appendChild(el);
        this.floats.push({ el, t: 0, life: 0, pos: new THREE.Vector3(), on: false });
      }
    }
  }

  p(o) { (o.add ? this.add : this.norm).spawn(o); }
  /** 水滴（沿速度方向拉伸）：喷泉等 */
  w(o) { this.water.spawn(o); }
  /** 火星（加色，沿速度方向拉伸） */
  s(o) { this.spark.spawn(o); }
  /** 蓝紫星屑（加色，沿速度方向拉伸）：光球坍缩时向内流 */
  o(o) { this.orbSpark.spawn(o); }

  /**
   * 引信燃烧：把 mesh 上的引信烧到剩余比例 k，并在绳头喷出「四溅的火星 + 一小簇火苗 + 一缕细烟」。
   * mesh 要带 addFuse 挂的 userData.setFuse / tip / tipDir（见 rigs.js）；调用前先摆好 mesh 的位置和朝向。
   * o.pow = 喷发强度的倍数（默认 1）
   */
  fuse(mesh, k, dt, o = {}) {
    const ud = mesh.userData;
    if (!ud.setFuse) return;
    ud.setFuse(k, this.time);
    if (k <= 0.02) return; // 烧完了
    mesh.updateMatrixWorld();
    const x = _v.copy(ud.tip).applyMatrix4(mesh.matrixWorld);
    const d = _d.copy(ud.tipDir).transformDirection(mesh.matrixWorld);
    const px = x.x, py = x.y, pz = x.z, ax = d.x, ay = d.y, az = d.z;
    const gy = this.surface(px, pz, py);
    // 燃烧是一阵一阵的：每隔 0.05~0.2 秒换一次喷发强度，偶尔「噼啪」一下喷得很猛
    ud.fuseT = (ud.fuseT || 0) - dt;
    if (ud.fuseT <= 0) { ud.fuseT = rand(0.05, 0.2); ud.fusePow = Math.random() < 0.22 ? rand(1.8, 2.8) : rand(0.35, 1.1); }
    const pw = (ud.fusePow || 1) * (o.pow || 1);
    // 火苗：贴着绳头往上窜的一小簇，寿命极短（每帧都补，所以是一团跳动的火，而不是一个球）
    ud.fuseFlame = (ud.fuseFlame || 0) + dt * 140;
    for (let n = Math.floor(ud.fuseFlame); n > 0; n--) {
      const s = rand(0.8, 1.6);
      this.p({ add: true, x: px + rand(-0.025, 0.025), y: py + rand(0, 0.03), z: pz + rand(-0.025, 0.025),
        vx: ax * 0.6 * s + rand(-0.25, 0.25), vy: ay * 0.6 * s + rand(0.7, 1.5), vz: az * 0.6 * s + rand(-0.25, 0.25),
        life: rand(0.1, 0.22), s0: rand(0.12, 0.2), s1: 0.02, c0: [1, 0.8, 0.32, 1], c1: [1, 0.3, 0.03, 0], drag: 1.5 });
    }
    ud.fuseFlame -= Math.floor(ud.fuseFlame); // 累加器只留小数部分：每帧喷几个由它决定，喷发速率才不会随时间越滚越大
    // 火头周围一圈很淡的橙色辉光
    if (Math.random() < dt * 50) this.p({ add: true, x: px, y: py + 0.02, z: pz, life: 0.08, s0: rand(0.32, 0.46), s1: 0.22, c0: [1, 0.55, 0.15, 0.38] });
    // 火星：朝绳子指向的锥形向外迸射，带拖尾、抛物线下落，落地还会弹几下
    ud.fuseSpark = (ud.fuseSpark || 0) + dt * 80 * pw;
    for (let n = Math.floor(ud.fuseSpark); n > 0; n--) {
      randInCone(_f, d, 1.15);
      const s = rand(2.2, 6.5);
      this.s({ x: px, y: py, z: pz, vx: _f.x * s, vy: _f.y * s + rand(0.3, 1.2), vz: _f.z * s, life: rand(0.2, 0.55), s0: rand(0.04, 0.07), s1: 0.012,
        c0: [1, 0.88, 0.55, 1], c1: [1, 0.3, 0.04, 0], grav: 10, drag: 1.4, floor: gy, bounce: 0.3 });
    }
    ud.fuseSpark -= Math.floor(ud.fuseSpark);
    // 偶尔迸出一两颗大火星，蹦得更远
    if (Math.random() < dt * 7 * pw) {
      randInCone(_f, d, 0.8);
      const s = rand(6, 10);
      this.s({ x: px, y: py, z: pz, vx: _f.x * s, vy: _f.y * s + 1, vz: _f.z * s, life: rand(0.5, 0.9), s0: rand(0.06, 0.085), s1: 0.015,
        c0: [1, 0.9, 0.6, 1], c1: [1, 0.25, 0.03, 0], grav: 12, drag: 0.8, floor: gy, bounce: 0.4 });
    }
    // 细烟：从绳头袅袅升起（每粒又小又淡、彼此重叠，连成一缕，而不是一团团）
    ud.fuseSmoke = (ud.fuseSmoke || 0) + dt * 55;
    for (let n = Math.floor(ud.fuseSmoke); n > 0; n--) {
      this.p({ add: false, x: px + rand(-0.015, 0.015), y: py + 0.04, z: pz + rand(-0.015, 0.015), vx: ax * 0.15 + rand(-0.18, 0.18), vy: rand(0.5, 1.0), vz: az * 0.15 + rand(-0.18, 0.18),
        life: rand(1.0, 1.7), s0: 0.1, s1: rand(0.3, 0.5), c0: [0.74, 0.72, 0.7, 0.09], c1: [0.8, 0.8, 0.8, 0], grav: -0.25, drag: 1.2 });
    }
    ud.fuseSmoke -= Math.floor(ud.fuseSmoke);
  }

  /** 启用的闪光灯数量：「超高」4 盏，其余画质 2 盏 */
  setQuality(q) {
    const n = q === 'ultra' ? 4 : 2;
    if (n === this.nLights) return;
    this.nLights = n;
    this.lights.forEach((l, i) => {
      l.light.visible = i < n;
      if (i >= n) { l.t = l.life; l.light.intensity = 0; }
    });
  }

  /** 向四周喷发 n 个粒子 */
  burst(x, y, z, n, o = {}) {
    const sp = o.speed || [2, 6], lf = o.life || [0.3, 0.6], sz = o.size || [0.2, 0.4];
    for (let i = 0; i < n; i++) {
      randUnit(_d);
      if (o.up) _d.y = Math.abs(_d.y) * o.up + 0.15;
      if (o.dir) { _d.multiplyScalar(0.5).add(_v.set(o.dir[0], o.dir[1], o.dir[2])).normalize(); }
      const s = rand(sp[0], sp[1]), sr = o.spread || 0;
      this.p({
        add: o.add, x: x + rand(-sr, sr), y: y + rand(-sr, sr) * 0.5, z: z + rand(-sr, sr),
        vx: _d.x * s, vy: _d.y * s, vz: _d.z * s, life: rand(lf[0], lf[1]),
        s0: rand(sz[0], sz[1]), s1: o.s1 === undefined ? 0 : o.s1, c0: o.c0, c1: o.c1, grav: o.grav || 0, drag: o.drag || 0,
      });
    }
  }

  /** 枪口火光。light = false 时不占用动态灯（双持武器的第二把枪、高射速武器隔发调用） */
  muzzle(pos, dir, hex = 0xffffff, scale = 1, light = true) {
    const c = C(hex, 1);
    for (let i = 0; i < 4; i++) {
      randUnit(_d).multiplyScalar(0.35).add(dir).normalize();
      const s = rand(5, 13) * scale;
      this.p({ add: true, x: pos.x, y: pos.y, z: pos.z, vx: _d.x * s, vy: _d.y * s, vz: _d.z * s, life: rand(0.04, 0.1), s0: 0.45 * scale, s1: 0.05, c0: c });
    }
    this.p({ add: true, x: pos.x + dir.x * 0.15, y: pos.y + dir.y * 0.15, z: pos.z + dir.z * 0.15, life: 0.05, s0: 0.9 * scale, s1: 0.2, c0: [1, 0.95, 0.8, 0.9] });
    if (light) this.flash(pos, hex, 5 * scale, 0.06);
  }

  impact(pos, n, hex = 0xffffff) {
    const c = C(hex, 1);
    for (let i = 0; i < 6; i++) {
      randUnit(_d).multiplyScalar(0.7).add(n).normalize();
      const s = rand(2, 7);
      this.p({ add: true, x: pos.x, y: pos.y, z: pos.z, vx: _d.x * s, vy: _d.y * s, vz: _d.z * s, life: rand(0.15, 0.35), s0: rand(0.12, 0.24), s1: 0.02, c0: c, grav: 9 });
    }
    this.p({ add: false, x: pos.x, y: pos.y, z: pos.z, vx: n.x, vy: n.y + 0.6, vz: n.z, life: 0.45, s0: 0.25, s1: 0.7, c0: [0.75, 0.72, 0.66, 0.5] });
  }

  /**
   * 爆炸的环境光：让火球周围的地面、墙和树被照亮一下，照射范围、强度、时长都随爆炸半径增长。
   * 不新增光源：复用常驻的闪光灯（平时 2 盏、「超高」4 盏），所以帧耗时不变。
   * 强度沿用原来的 20 × 半径（近处的东西照样被闪一下），变的是另外三处：
   * 光源抬到火球中心的高度（爆炸点上方 1.2 + 0.25 × 半径 米）——贴着地面的点光源只能照亮脚边两三米；
   * 照射距离从 4.5 × 半径 放大到 10 + 5.3 × 半径 米——光能照到几倍于火球半径的地方；
   * 时长从 0.3 秒拉长到 0.26 + 0.03 × 半径 秒。
   */
  blastLight(x, y, z, radius, hex) {
    this.flash({ x, y, z }, hex, 20 * radius, 0.26 + 0.03 * radius, 10 + 5.3 * radius, 1.5, false, 1.2 + 0.25 * radius);
  }

  /** o.wave === false：不要贴地扩散的冲击波（豌豆的爆炸只要火球和扬尘） */
  explosion(pos, radius, hex = 0xffa030, o = {}) {
    const k = radius / 3, x = pos.x, y = pos.y, z = pos.z;
    const gy = this.surface(x, z, y);
    // 核心闪光：又大又亮，只亮几帧
    this.p({ add: true, x, y: y + 0.3, z, life: 0.12, s0: 3.2 * k, s1: 1.6 * k, c0: [1, 0.95, 0.8, 1], c1: [1, 0.6, 0.2, 0] });
    // 火球的实体：橙红的火，烧成暗红的余烬，再散成灰烟
    for (let i = 0; i < 12 * k + 4; i++) {
      randUnit(_d); _d.y = Math.abs(_d.y) * 0.8 + 0.1;
      const s = rand(1.5, 7) * k, t = rand(0.7, 1.15);
      this.p({ add: false, x, y: y + 0.3, z, vx: _d.x * s, vy: _d.y * s, vz: _d.z * s, life: rand(0.7, 1.3), s0: rand(0.9, 1.5) * k, s1: 2.3 * k, c0: [0.95 * t, 0.3 * t, 0.05, 0.85], c1: [0.16, 0.14, 0.13, 0], drag: 2.8, grav: -0.5 });
    }
    // 向外翻滚的火焰（加色，叠在火球实体上面）
    for (let i = 0; i < 24 * k + 8; i++) {
      randUnit(_d); _d.y = Math.abs(_d.y) * 0.8 + 0.1;
      const s = rand(2.5, 10) * k;
      this.p({ add: true, x, y: y + 0.2, z, vx: _d.x * s, vy: _d.y * s, vz: _d.z * s, life: rand(0.3, 0.7), s0: rand(0.7, 1.5) * k, s1: 0.15, c0: [1, 0.7, 0.24, 0.62], c1: [1, 0.16, 0.02, 0], drag: 3 });
    }
    // 浓烟
    for (let i = 0; i < 14 * k + 5; i++) {
      randUnit(_d); _d.y = Math.abs(_d.y);
      const s = rand(0.5, 2.6) * k;
      this.p({ add: false, x, y: y + 0.3, z, vx: _d.x * s, vy: _d.y * s + 1, vz: _d.z * s, life: rand(1.1, 2.2), s0: 1.0 * k, s1: 3.0 * k, c0: [0.13, 0.115, 0.1, 0.8], c1: [0.34, 0.33, 0.32, 0], drag: 1.5, grav: -0.8 });
    }
    // 火星：带拖尾，抛物线下落，落地还会弹几下
    for (let i = 0; i < 20 * k + 8; i++) {
      randUnit(_d); _d.y = Math.abs(_d.y) * 0.9 + 0.12;
      const s = rand(5, 15) * k;
      this.s({ x, y: y + 0.3, z, vx: _d.x * s, vy: _d.y * s, vz: _d.z * s, life: rand(0.45, 1.0), s0: rand(0.1, 0.18), s1: 0.03, c0: [1, 0.78, 0.4, 1], c1: [1, 0.28, 0.04, 0], grav: 13, drag: 0.8, floor: gy, bounce: 0.35 });
    }
    this.wave(x, gy, z, radius, clamp(1 - (Math.max(0, y - gy) - 0.6) / 2.2, 0, 1), hex, o.wave !== false);
    this.blastLight(x, y, z, radius, hex);
    this.shakeByDist(pos, radius);
  }

  /** 没有火球的冲击（定向爆破、钻地出土）：只有贴地的气浪和扬尘；ring = false 时只要扬尘 */
  blast(pos, radius, hex = 0xffffff, ring = true) {
    const gy = this.surface(pos.x, pos.z, pos.y);
    this.wave(pos.x, gy, pos.z, radius, clamp(1 - (Math.max(0, pos.y - gy) - 0.6) / 2.2, 0, 1), hex, ring);
  }

  /** 贴地的气浪：一圈软边冲击波 + 沿地面向外滚的扬尘。gf = 地面效果的强度：爆炸点离地 0.6 米内全量，2.8 米以上没有；ring = false 时只要扬尘 */
  wave(x, gy, z, radius, gf, hex, ring = true) {
    if (gf <= 0) return;
    if (ring) this.shock(_v.set(x, gy, z), 0.4, radius * 1.25, 0.36, hex, 0.8 * gf);
    const k = radius / 3;
    for (let i = 0, n = Math.round((12 * k + 4) * gf); i < n; i++) {
      const a = rand(TAU), c = Math.cos(a), s = Math.sin(a), r0 = radius * rand(0.15, 0.4), sp = radius * rand(1.5, 2.4);
      this.p({ add: false, x: x + c * r0, y: gy + rand(0.12, 0.3), z: z + s * r0, vx: c * sp, vy: rand(0.2, 0.9), vz: s * sp, life: rand(0.55, 1.0), s0: rand(0.5, 0.8) * k, s1: rand(1.4, 2.0) * k, c0: [0.7, 0.6, 0.47, 0.42], c1: [0.74, 0.7, 0.64, 0], drag: 2.6 });
    }
  }

  /** 爆炸点正下方的表面高度（没接 groundAt 时按地面 0 算） */
  surface(x, z, y) { return this.groundAt ? this.groundAt(x, z, y) : 0; }

  /** 治疗 / 增益的上升光点 */
  heal(pos, hex = 0x8fe8a0, n = 3) {
    const c = C(hex, 1);
    for (let i = 0; i < n; i++) {
      const a = rand(TAU), r = rand(0.2, 0.7);
      this.p({ add: true, x: pos.x + Math.cos(a) * r, y: pos.y + rand(0.2, 1.2), z: pos.z + Math.sin(a) * r, vy: rand(1, 2.2), life: rand(0.5, 0.9), s0: 0.2, s1: 0.02, c0: c });
    }
  }

  dust(pos, n = 4) {
    for (let i = 0; i < n; i++) {
      const a = rand(TAU), s = rand(0.5, 2);
      this.p({ add: false, x: pos.x, y: pos.y + 0.1, z: pos.z, vx: Math.cos(a) * s, vy: rand(0.3, 1), vz: Math.sin(a) * s, life: rand(0.3, 0.6), s0: 0.25, s1: 0.7, c0: [0.8, 0.76, 0.66, 0.45] });
    }
  }

  /**
   * 踩水：水面的涟漪（y 为水面高度，k 为力度；pool = 所在泳池的矩形，涟漪画到池外会被裁掉）。
   * 涟漪跟着人物走（follow = 人物的位置），人物走开时不会留在原地。
   */
  splash(pos, y, k = 1, pool = null) {
    const kk = Math.min(k, 2.4);
    this.ripple(pos.x, y + 0.03, pos.z, 0.9 * kk + 0.35, 1.0 + 0.5 * kk, 0.15 + 0.06 * kk, pool, pos);
  }

  /** 水面涟漪：在 (x, y, z) 的水面上铺一块半径 R 的圆片，三圈细环先快后慢向外扩，越扩越淡；follow = 跟着走的对象 */
  ripple(x, y, z, R, life, ringK = 0.4, pool = null, follow = null) {
    const q = this.rips.find((r) => !r.on) || this.rips[0];
    q.on = true; q.t = 0; q.life = life; q.x = x; q.y = y; q.z = z; q.R = R; q.ring = ringK; q.seed = rand(TAU); q.pool = pool; q.follow = follow;
  }

  death(pos, hex) {
    const c = C(hex, 1);
    this.burst(pos.x, pos.y + 1, pos.z, 22, { speed: [2, 7], up: 1, life: [0.4, 0.9], size: [0.25, 0.5], c0: c, s1: 0.02, grav: 5, drag: 1.5 });
    this.burst(pos.x, pos.y + 1, pos.z, 8, { speed: [1, 3], up: 1, life: [0.5, 1], size: [0.5, 0.9], c0: [0.9, 0.9, 0.9, 0.6], drag: 2 });
  }

  /**
   * 曳光弹 / 激光束的一段。minPx > 0 时粗细按屏幕像素限制在 [minPx, maxPx] 之间：
   * 激光在远处也看得清，在枪口附近又不会粗得糊住画面。
   * a：混合方式——0 加色发光（硬边）；> 0 实体光束，数值是不透明度（边缘柔和淡出）；< 0 加色发光（边缘柔和淡出）。
   * hold：常亮，不随寿命淡出（持续光束用：按住期间每帧重画一条，亮度不随帧率变），到 life 仍在就自动过期；
   * flow：> 0 时带沿光束流动的亮带（数值是角速度，弧度/秒；亮带间距约 1.85 米，从起端流向末端）
   * gfade / efade：贴地淡出的高度、两端淡出的长度（米，0 = 不淡出）——带子钻进地面、或在两端收尾之前先淡掉，不留硬切线
   * 返回这一段，松开时由调用方 release()
   */
  tracer(ax, ay, az, bx, by, bz, hex = 0xffffff, w = 0.04, life = 0.07, minPx = 0, maxPx = 0, a = 0, hold = false, flow = 0, gfade = 0, efade = 0) {
    if (this.tr.length >= this.TCAP) this.tr.shift();
    const c = C(hex, 1);
    const t = { ax, ay, az, bx, by, bz, t: 0, life, w, minPx, maxPx, a, hold, flow, gf: gfade, ef: efade, r: c[0], g: c[1], b: c[2] };
    this.tr.push(t);
    return t;
  }

  /**
   * 常亮光斑（激光的枪口 / 落点光团）：返回句柄，x / y / z / size / a 都可以每帧改；松开时 release(句柄, 淡出秒数)。
   * 和逐帧喷的粒子不同，它的亮度不随帧率变。
   */
  glow(x, y, z, hex, size = 0.5, a = 1) {
    if (this.gl.length >= this.hold.cap) this.gl.shift();
    const c = C(hex, 1), q = { x, y, z, size, r: c[0], g: c[1], b: c[2], a, t: 0, life: 0.3, hold: true };
    this.gl.push(q);
    return q;
  }

  /** 收掉一条常亮光束或一个常亮光斑：dur > 0 时从现在起按 dur 秒淡出，否则下一次更新时直接移除 */
  release(t, dur = 0) {
    if (!t || !t.hold) return;
    t.hold = false;
    if (dur > 0) { t.t = 0; t.life = dur; } else t.t = t.life + 1;
  }

  /**
   * 激光的线光：让光束照亮周围的地面、墙和角色（只在夜晚生效，见 gi.js 的 BEAM_U）。
   * 返回句柄：两端可以每帧改，改完调用 keep(句柄) 续期；松开时 release(句柄, 淡出秒数)。超过 0.25 秒没续期自动过期。
   * k = 强度，R = 照射半径（米）
   */
  beamLight(ax, ay, az, bx, by, bz, hex, k = 1, R = 4.5) {
    const c = C(hex, 1), q = { ax, ay, az, bx, by, bz, r: c[0], g: c[1], b: c[2], k, R, t: 0, life: 0.25, hold: true };
    this.bl.push(q);
    return q;
  }
  keep(q) { if (q) q.t = 0; }

  /**
   * 闪电：a → b 之间一道分形电弧——把线段反复从中间劈开并错位（比固定几段的折线更像真的闪电），中段粗、两端细；
   * 外层是柔和的电光蓝，内芯白热，再加一层很宽的深蓝辉光；按 fork 的概率从中间岔出一两道短枝。
   * jitter = 错位幅度（占长度的比例），segs = 大致几段（取 2 的幂），w = 内芯粗细（米），life = 亮多久（秒）
   * minPx / maxPx：内芯按屏幕像素限宽（外层与辉光按比例放大），远处的电弧不会细到看不见
   * glow = 辉光层的宽度倍数（0 = 不加辉光），fork = 分叉概率（0 = 不分叉）
   */
  bolt(ax, ay, az, bx, by, bz, o = {}) {
    const w = o.w || 0.06, life = o.life || 0.09, p0 = o.minPx || 0, p1 = o.maxPx || 0, hex = o.hex || 0x6fc8ff;
    const glow = o.glow === undefined ? 6 : o.glow, jit = o.jitter === undefined ? 0.35 : o.jitter;
    const dx = bx - ax, dy = by - ay, dz = bz - az, len = Math.hypot(dx, dy, dz) || 1;
    const ux = dx / len, uy = dy / len, uz = dz / len;
    // 两条垂直于闪电的轴：错位只发生在这个平面上，闪电本身不会被拉长或缩短
    let vx, vy, vz;
    if (Math.abs(uy) < 0.9) { vx = -uz; vy = 0; vz = ux; } else { vx = 0; vy = uz; vz = -uy; }
    const vl = Math.hypot(vx, vy, vz) || 1; vx /= vl; vy /= vl; vz /= vl;
    const wx = uy * vz - uz * vy, wy = uz * vx - ux * vz, wz = ux * vy - uy * vx;
    // 中点错位：先只有两端，逐层在每段中点插入一个错位的点，幅度每层减半
    const n = 1 << Math.max(1, Math.round(Math.log2(o.segs || 6)));
    const X = new Float64Array(n + 1), Y = new Float64Array(n + 1), Z = new Float64Array(n + 1);
    X[0] = ax; Y[0] = ay; Z[0] = az; X[n] = bx; Y[n] = by; Z[n] = bz;
    let amp = jit * len * 0.4;
    for (let step = n; step > 1; step >>= 1) {
      const half = step >> 1;
      for (let i = half; i < n; i += step) {
        const j = i - half, k = i + half, a = rand(-amp, amp), b = rand(-amp, amp);
        X[i] = (X[j] + X[k]) / 2 + vx * a + wx * b;
        Y[i] = (Y[j] + Y[k]) / 2 + vy * a + wy * b;
        Z[i] = (Z[j] + Z[k]) / 2 + vz * a + wz * b;
      }
      amp *= 0.5;
    }
    for (let i = 0; i < n; i++) {
      const cw = w * (0.4 + 0.6 * Math.sin(Math.PI * (i + 0.5) / n)); // 两端细、中段粗
      if (glow) this.tracer(X[i], Y[i], Z[i], X[i + 1], Y[i + 1], Z[i + 1], 0x3584e8, cw * glow, life, p0 * glow * 0.7, p1 * glow, -1); // 辉光：很宽的一层蓝色柔光
      this.tracer(X[i], Y[i], Z[i], X[i + 1], Y[i + 1], Z[i + 1], hex, cw * 3.2, life, p0 * 2.4, p1 * 3.2, -1); // 外层：边缘柔和淡出的电光蓝
      this.tracer(X[i], Y[i], Z[i], X[i + 1], Y[i + 1], Z[i + 1], 0xffffff, cw, life * 0.8, p0, p1); // 内芯：白热
    }
    // 分叉：从中间某几点岔出短枝（两端不分，分出去的枝不再分）
    const fork = o.fork === undefined ? 0.35 : o.fork;
    if (fork > 0 && len > 0.5) {
      for (let b = 0, nb = Math.random() < fork ? 1 + (Math.random() < fork * 0.5 ? 1 : 0) : 0; b < nb; b++) {
        const i = 1 + Math.floor(Math.random() * (n - 1)), bl = len * rand(0.18, 0.4);
        const ang = rand(0.35, 0.9), phi = rand(Math.PI * 2), ca = Math.cos(ang), sa = Math.sin(ang), cp = Math.cos(phi), sp = Math.sin(phi);
        this.bolt(X[i], Y[i], Z[i],
          X[i] + (ux * ca + (vx * cp + wx * sp) * sa) * bl,
          Y[i] + (uy * ca + (vy * cp + wy * sp) * sa) * bl,
          Z[i] + (uz * ca + (vz * cp + wz * sp) * sa) * bl,
          { segs: 2, w: w * 0.55, life: life * 0.85, jitter: jit * 1.2, hex, minPx: p0 * 0.7, maxPx: p1 * 0.6, fork: 0, glow: glow * 0.8 });
      }
    }
  }

  /** 落雷：从空中劈下一道闪电打到 (x, y, z)，落点一小团电光 + 几粒火花 */
  strike(x, y, z, o = {}) {
    this.bolt(x + rand(-1, 1), y + (o.h || 5), z + rand(-1, 1), x, y, z, { segs: 6, w: o.w || 0.045, life: o.life || 0.09, minPx: o.minPx || 0, maxPx: o.maxPx || 0, fork: 0.55, glow: 7 });
    this.p({ add: true, x, y, z, life: 0.1, s0: 1.3, s1: 0.3, c0: [0.72, 0.9, 1, 0.9] });
    this.burst(x, y, z, 5, { speed: [2, 6], up: 0.8, life: [0.12, 0.26], size: [0.1, 0.2], c0: [0.8, 0.93, 1, 1], add: true, grav: 6, drag: 2 });
  }

  ring(pos, r0, r1, life, hex = 0xffffff, y = 0.08) {
    const r = this.rings.find((x) => !x.on) || this.rings[0];
    r.on = true; r.t = 0; r.life = life; r.r0 = r0; r.r1 = r1;
    r.mesh.position.set(pos.x, Math.max(y, pos.y + 0.08), pos.z);
    r.mesh.material.color.set(hex);
    r.mesh.visible = true;
  }

  /** 软边冲击波：贴在 pos 正下方的表面上向外扩散。r0 / r1 = 起止半径，life = 时长，strength = 亮度；pow = 扩散的缓出指数（2 = 匀减速，越大起步越猛） */
  shock(pos, r0, r1, life, hex = 0xffffff, strength = 1, pow = 2) {
    const s = this.shocks.find((q) => !q.on) || this.shocks[0];
    const c = C(hex); // 暖白，只带一点 hex 的颜色
    s.on = true; s.t = 0; s.life = life; s.r0 = r0; s.r1 = r1; s.a = strength; s.pow = pow;
    s.mesh.position.set(pos.x, this.surface(pos.x, pos.z, pos.y) + 0.07, pos.z);
    s.mesh.scale.setScalar(r1 * 1.2);
    s.mesh.material.uniforms.uColor.value.setRGB(1 + (c[0] - 1) * 0.3, 0.95 + (c[1] - 0.95) * 0.3, 0.88 + (c[2] - 0.88) * 0.3);
    s.mesh.material.uniforms.uSeed.value = rand(TAU);
    s.mesh.visible = true;
  }

  /** 闪光灯：curve > 1 时衰减更快（先亮后暗得更陡）；idleOnly = true 时只用空着的灯，不抢别人正在用的；lift = 光源比给定点高出多少米 */
  flash(pos, hex, power, life, dist = 12, curve = 1, idleOnly = false, lift = 0.3) {
    let best = this.lights[0];
    for (let i = 1; i < this.nLights; i++) { const l = this.lights[i]; if (l.t >= l.life) { best = l; break; } else if (l.life - l.t < best.life - best.t) best = l; }
    if (idleOnly && best.t < best.life) return;
    best.light.position.set(pos.x, pos.y + lift, pos.z);
    best.light.color.set(hex);
    best.light.distance = dist;
    best.t = 0; best.life = life; best.power = power; best.curve = curve;
  }

  text(pos, str, cls = '') {
    if (!this.floats.length) return;
    let f = this.floats.find((x) => !x.on);
    if (!f) f = this.floats.reduce((a, b) => (a.t / a.life > b.t / b.life ? a : b));
    f.on = true; f.t = 0; f.life = 0.85;
    f.pos.copy(pos); f.pos.x += rand(-0.25, 0.25); f.pos.z += rand(-0.25, 0.25);
    f.el.textContent = str;
    f.el.className = 'floater ' + cls;
    f.el.style.display = 'block';
  }

  shake(a) { this.shakeAmt = Math.max(this.shakeAmt, a); }
  shakeByDist(pos, radius) {
    const d = pos.distanceTo(this.camera.position);
    this.shake(clamp(1 - d / (radius * 7 + 6), 0, 1) * radius * 0.09);
  }

  update(dt, w, h) {
    this.time += dt;
    this.add.update(dt); this.norm.update(dt); this.water.update(dt); this.spark.update(dt); this.orbSpark.update(dt);
    const fov = this.camera.fov * Math.PI / 180;
    const scale = h / (2 * Math.tan(fov / 2));
    this.add.mat.uniforms.uScale.value = scale;
    this.norm.mat.uniforms.uScale.value = scale;
    this.water.mat.uniforms.uScale.value = scale;
    this.spark.mat.uniforms.uScale.value = scale;
    this.orbSpark.mat.uniforms.uScale.value = scale;
    this.hold.mat.uniforms.uScale.value = scale;
    this.trTime.value = this.time;
    this.shakeAmt = damp(this.shakeAmt, 0, 7, dt);

    // 常亮光斑：直接写进常亮层（不走粒子的老化），松开后按 life 淡出
    const L = this.hold;
    let gn = 0;
    for (let i = this.gl.length - 1; i >= 0; i--) {
      const q = this.gl[i];
      q.t += dt;
      if (!q.hold && q.t >= q.life) { this.gl.splice(i, 1); continue; }
      const k = q.hold ? 1 : 1 - q.t / q.life, i3 = gn * 3, i4 = gn * 4;
      L.pos[i3] = q.x; L.pos[i3 + 1] = q.y; L.pos[i3 + 2] = q.z;
      L.size[gn] = q.size;
      L.col[i4] = q.r; L.col[i4 + 1] = q.g; L.col[i4 + 2] = q.b; L.col[i4 + 3] = q.a * k;
      gn++;
    }
    L.n = gn; L.geo.setDrawRange(0, gn);
    L.geo.attributes.position.needsUpdate = true; L.geo.attributes.aColor.needsUpdate = true; L.geo.attributes.aSize.needsUpdate = true;

    // 激光的线光：写进 GI 补丁的 uniform（最多 BEAM_N 段，先到先得）；白天整段不生效
    let bn = 0;
    for (let i = this.bl.length - 1; i >= 0; i--) {
      const q = this.bl[i];
      q.t += dt;
      if (q.t >= q.life) { this.bl.splice(i, 1); continue; }
      if (bn >= BEAM_N) continue;
      const k = this.night ? (q.hold ? 1 : 1 - q.t / q.life) * q.k : 0;
      if (k <= 0) continue;
      BEAM_U.uBeamA.value[bn].set(q.ax, q.ay, q.az, 1 / (q.R * q.R));
      BEAM_U.uBeamB.value[bn].set(q.bx, q.by, q.bz, k);
      BEAM_U.uBeamC.value[bn].set(q.r, q.g, q.b);
      bn++;
    }
    for (let i = bn; i < BEAM_N; i++) BEAM_U.uBeamB.value[i].w = 0;
    BEAM_U.uBeamOn.value = bn ? 1 : 0;

    // 曳光弹
    const col = _c, cam = this.camera.position;
    this.camera.getWorldDirection(_f); // 镜头朝向：按屏幕像素限宽要量「沿视线的深度」，斜着看时才是屏幕上的真实像素数
    // 留下的带子按数组顺序依次写进实例槽 0、1、2…（n 递增）：过期的和退化成一点的都在这一遍里丢掉，数组跟着变短，
    // 不能再拿循环下标当实例槽——那样画出来的是更早以前留在槽里的旧带子。持续光束每帧新建一组、上一帧那组立刻过期，
    // 槽里就一直是开火第一帧那条：人一转身，光束定在原地，只剩光屑和涌动沿着真实光束飞；混着别的曳光弹时还会画错或干脆不画
    let n = 0;
    for (let i = 0; i < this.tr.length; i++) {
      const t = this.tr[i];
      t.t += dt;
      if (t.t >= t.life) continue;
      _d.set(t.bx - t.ax, t.by - t.ay, t.bz - t.az);
      const len = _d.length();
      if (len < 1e-4) continue;
      _d.multiplyScalar(1 / len);
      _q.setFromUnitVectors(Z, _d);
      let bw = t.w, taper = 1;
      if (t.minPx > 0) { // 按屏幕像素限制粗细：两端各自按沿视线的深度换算成每像素多少米，线段做成锥形
        const px0 = Math.max(0.05, (t.ax - cam.x) * _f.x + (t.ay - cam.y) * _f.y + (t.az - cam.z) * _f.z) / scale;
        const px1 = Math.max(0.05, (t.bx - cam.x) * _f.x + (t.by - cam.y) * _f.y + (t.bz - cam.z) * _f.z) / scale;
        bw = clamp(t.w, t.minPx * px0, t.maxPx * px0);
        taper = clamp(t.w, t.minPx * px1, t.maxPx * px1) / bw;
      }
      _m.compose(_p.set((t.ax + t.bx) / 2, (t.ay + t.by) / 2, (t.az + t.bz) / 2), _q, _s.set(bw, bw, len));
      this.trMesh.setMatrixAt(n, _m);
      this.trTaper.setX(n, taper);
      this.trFlow.setX(n, t.flow || 0);
      this.trFade.setXY(n, t.gf || 0, t.ef || 0);
      const k = t.hold ? 1 : 1 - t.t / t.life;
      // 实体光束：颜色保持不变，靠透明度淡出；加色发光：颜色乘 k 淡出
      if (t.a > 0) { this.trMesh.setColorAt(n, col.setRGB(t.r, t.g, t.b)); this.trAlpha.setX(n, t.a * k); }
      else { this.trMesh.setColorAt(n, col.setRGB(t.r * k, t.g * k, t.b * k)); this.trAlpha.setX(n, t.a); }
      this.tr[n++] = t; // 原地压缩：留下的按原来的顺序排到前面（n ≤ i，只会盖住已经处理过的位置）
    }
    this.tr.length = n;
    this.trMesh.count = n;
    this.trMesh.instanceMatrix.needsUpdate = true;
    this.trTaper.needsUpdate = true;
    this.trAlpha.needsUpdate = true;
    this.trFlow.needsUpdate = true;
    this.trFade.needsUpdate = true;
    if (this.trMesh.instanceColor) this.trMesh.instanceColor.needsUpdate = true;

    for (const r of this.rings) {
      if (!r.on) continue;
      r.t += dt;
      const k = r.t / r.life;
      if (k >= 1) { r.on = false; r.mesh.visible = false; continue; }
      const e = 1 - (1 - k) * (1 - k);
      const s = r.r0 + (r.r1 - r.r0) * e;
      r.mesh.scale.set(s, 1, s);
      r.mesh.material.opacity = 1 - k;
    }
    for (const s of this.shocks) {
      if (!s.on) continue;
      s.t += dt;
      const k = s.t / s.life;
      if (k >= 1) { s.on = false; s.mesh.visible = false; continue; }
      const e = 1 - Math.pow(1 - k, s.pow), u = s.mesh.material.uniforms;
      u.uR.value = (s.r0 + (s.r1 - s.r0) * e) / (s.r1 * 1.2);
      u.uW.value = 0.075 - 0.045 * k; // 越扩越细
      u.uAlpha.value = s.a * Math.pow(1 - k, 1.5);
    }
    // 水面涟漪：只画还在用的圆片
    let rn = 0;
    for (const q of this.rips) {
      if (!q.on) continue;
      q.t += dt;
      const k = q.t / q.life;
      if (k >= 1) { q.on = false; continue; }
      if (q.follow) { q.x = q.follow.x; q.z = q.follow.z; }
      const pl = q.pool;
      this.ripMesh.setMatrixAt(rn, _m.makeScale(q.R, 1, q.R).setPosition(q.x, q.y, q.z));
      this.ripAttr.setXYZW(rn, k, q.seed, q.ring, 0);
      this.ripRect.setXYZW(rn, pl ? pl.x : 0, pl ? pl.z : 0, pl ? pl.hw - 0.03 : 1e9, pl ? pl.hd - 0.03 : 1e9);
      rn++;
    }
    this.ripMesh.count = rn;
    this.ripMesh.instanceMatrix.needsUpdate = true;
    this.ripAttr.needsUpdate = true;
    this.ripRect.needsUpdate = true;
    for (const l of this.lights) {
      if (l.t >= l.life) { l.light.intensity = 0; continue; }
      l.t += dt;
      l.light.intensity = l.power * Math.pow(Math.max(0, 1 - l.t / l.life), l.curve);
    }
    for (const f of this.floats) {
      if (!f.on) continue;
      f.t += dt;
      if (f.t >= f.life) { f.on = false; f.el.style.display = 'none'; continue; }
      const k = f.t / f.life;
      _v.copy(f.pos); _v.y += k * 1.1;
      _v.project(this.camera);
      if (_v.z > 1 || _v.z < -1) { f.el.style.display = 'none'; continue; }
      f.el.style.display = 'block';
      f.el.style.transform = 'translate(' + ((_v.x * 0.5 + 0.5) * w).toFixed(1) + 'px,' + ((-_v.y * 0.5 + 0.5) * h).toFixed(1) + 'px) translate(-50%,-50%) scale(' + (1 + (1 - k) * 0.35).toFixed(2) + ')';
      f.el.style.opacity = (k < 0.6 ? 1 : 1 - (k - 0.6) / 0.4).toFixed(2);
    }
  }

  clear() {
    this.add.clear(); this.norm.clear(); this.water.clear(); this.spark.clear(); this.orbSpark.clear();
    this.tr.length = 0; this.trMesh.count = 0;
    this.gl.length = 0; this.hold.clear();
    this.bl.length = 0; BEAM_U.uBeamOn.value = 0;
    for (const r of this.rings) { r.on = false; r.mesh.visible = false; }
    for (const s of this.shocks) { s.on = false; s.mesh.visible = false; }
    for (const q of this.rips) q.on = false;
    this.ripMesh.count = 0;
    for (const l of this.lights) { l.t = l.life; l.light.intensity = 0; }
    for (const f of this.floats) { f.on = false; f.el.style.display = 'none'; }
    this.shakeAmt = 0;
  }
}
