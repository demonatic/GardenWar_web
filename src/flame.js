// 尾焰火舌：柔光 + 外焰 + 焰心三层车削体共用的一套几何与着色器。
// 机甲尾喷（蓝色等离子）、小鬼喷气背包、玉米火箭炮的炮弹、火箭弹都用它，只是配色、长度和粗细不同。
// 三层的颜色都沿轴向在片元里渐变，轮廓处淡出（没有硬边），条纹顺着气流往后窜，尾段越飘越晃。
// 火箭弹的尾迹也用这套着色器：接在火舌末端的烟柱（kind 3）和烟柱末端之后的几团球状烟（kind 4）。
// 轮廓像一支倒过来的水滴：喷口处收在出口内沿，往后越飘越宽，到末端收成圆头。
import * as THREE from 'three';

export const FLAME_U = { value: 0 }; // 尾焰着色器共用的时间（秒）
export const FLAME_ROOT = 0.0558; // 外焰根部的半径（模型单位）：火舌的粗细按喷口出口的半径放大，根部正好贴着出口内沿
export const FLAME_LEN = 0.4; // 外焰的长度（模型单位）：三层都按它对齐晃动，焰心与柔光才会跟着外焰一起晃
export const FLAME_HALO_LEN = 0.5, FLAME_CORE_LEN = 0.2; // 柔光 / 焰心的长度（模型单位）

const clamp = (x, a, b) => Math.min(b, Math.max(a, x));
/** 轮廓：从喷口（0）到最粗处（w）先快后慢地鼓起来 */
export const grow = (t, w) => { const x = clamp(t / w, 0, 1); return x * (2 - x); };
/** 轮廓：from 之后收成圆头（圆弧），t = 1 处半径为 0 */
export const round = (t, from) => Math.sqrt(Math.max(0, 1 - Math.pow(Math.max(0, (t - from) / (1 - from)), 2)));

const _geo = new Map();
/** 尾焰的车削体（带缓存）：len = 长度、rMax = 最粗处半径、shape(t) = 轮廓（t = 0 喷口 → 1 尾尖，返回半径比例）、t0 = 从离喷口多远开始（顶部开口） */
export const flameGeo = (key, len, rMax, shape, rings, seg, t0 = 0) => {
  let g = _geo.get(key);
  if (!g) {
    const pts = [];
    for (let i = rings; i >= 0; i--) { const t = t0 + (1 - t0) * (i / rings); pts.push(new THREE.Vector2(rMax * shape(t), -len * t)); } // 自下而上：车削体的面朝外
    g = new THREE.LatheGeometry(pts, seg); g.userData.shared = true; _geo.set(key, g);
  }
  return g;
};
/** 焰心：比外焰小一号的亮芯（根部在 y=0，向 -Y 喷出）：喷口处收在出口内沿，往后略微鼓起来再收尖 */
export const flameCoreGeo = () => flameGeo('flameCore', FLAME_CORE_LEN, 0.05, (t) => (0.62 + 0.75 * t) * Math.sqrt(1 - t), 32, 16);
/** 外焰：套在焰心外面的火舌（根部在 y=0，向 -Y 喷出）：喷口处收在喷口内径，往后越飘越宽（最粗处约为根部的两倍），末端收成圆头 */
export const flameOuterGeo = () => flameGeo('flameOuter', FLAME_LEN, 0.115, (t) => (FLAME_ROOT / 0.115 + (1 - FLAME_ROOT / 0.115) * grow(t, 0.8)) * round(t, 0.8), 36, 24);
/** 火舌外面的一圈柔光：比外焰宽得多的光晕（顶部收在喷口下方，不盖住喷口） */
export const flameHaloGeo = () => flameGeo('flameHalo', FLAME_HALO_LEN, 0.17, (t) => (0.4 + 0.6 * grow(t / 0.8, 0.8)) * round(t, 0.72), 28, 24, 0.06);

export const SMOKE_LEN = 1; // 烟柱模型的长度（模型单位）：实例矩阵按实际长度缩放，粗细直接按米建在模型里
/** 尾烟烟柱：根部（接火舌末端）细，往后越飘越粗，末端收成圆头 */
export const flameSmokeGeo = () => flameGeo('flameSmoke', SMOKE_LEN, 0.22, (t) => (0.45 + 0.55 * grow(t, 0.9)) * round(t, 0.9), 48, 16);
/** 尾部的离散烟团：一颗单位球（半径 1），由着色器按相位摆到烟柱末端之后并缩放 */
export const smokePuffGeo = () => {
  let g = _geo.get('smokePuff');
  if (!g) { g = new THREE.IcosahedronGeometry(1, 3); g.userData.shared = true; _geo.set('smokePuff', g); }
  return g;
};

const FLAME_VS = `uniform float uTime; uniform float uSeed; uniform float uLen; uniform float uL0;
#if FLAME_KIND == 3
varying float vAx;
#endif
#if FLAME_KIND == 4
uniform float uSlot; uniform float uN; uniform float uRate; uniform float uD0; uniform float uGap; uniform float uS0; uniform float uS1;
varying float vPh;
#endif
varying float vT; varying float vFaceK; varying vec3 vP;
void main() {
  vec3 p = position;
#if FLAME_KIND == 4
  // 烟团：整颗球顺着烟柱往后飘（各颗的相位按 uSlot 错开），飘到头再从烟柱末端冒出来
  float cyc = (uSlot + uTime * uRate) / uN, ph = fract(cyc), id = floor(cyc);
  p = p * mix(uS0, uS1, ph) + vec3(sin(id * 12.9898 + uSeed) * 0.05, -(uD0 + ph * uN * uGap), cos(id * 78.233 + uSeed * 1.7) * 0.05);
  vPh = ph; vT = 0.0; vP = position;
#else
  float t = clamp(-p.y / uLen, 0.0, 1.0), q = -p.y / uL0;
  #if FLAME_KIND == 3
  // 烟柱：晃得比火舌慢得多，幅度也小
  float k = q * q * 0.045;
  p.x += (sin(uTime * 2.3 + q * 3.0 + uSeed) + 0.5 * sin(uTime * 3.7 + q * 5.0 + uSeed * 2.3)) * k;
  p.z += (cos(uTime * 1.9 + q * 2.6 + uSeed * 1.7) + 0.5 * cos(uTime * 3.1 + q * 4.4 + uSeed * 3.1)) * k;
  // 轮廓像一串连在一起的烟团：鼓包慢慢往后挪
  p.xz *= 1.0 + 0.2 * sin(q * 31.0 - uTime * 31.0 + uSeed) + 0.1 * sin(q * 53.0 - uTime * 53.0 + uSeed * 2.7);
  #else
  // 尾段越飘越晃：根部贴着喷口不动；三层都按同一个距离 q 摆，焰心与柔光才会跟着外焰一起晃
  float k = q * q * 0.03;
  p.x += (sin(uTime * 12.6 + q * 6.0 + uSeed) + 0.5 * sin(uTime * 25.1 + q * 11.0 + uSeed * 2.3)) * k;
  p.z += (cos(uTime * 9.4 + q * 5.0 + uSeed * 1.7) + 0.5 * cos(uTime * 18.8 + q * 9.0 + uSeed * 3.1)) * k;
  #endif
  vT = t; vP = p;
#endif
  vec4 lp = vec4(p, 1.0);
  vec3 n = normal;
  #ifdef USE_INSTANCING
    // 实例矩阵带非等比缩放（长度和粗细分开缩放）：法线按逆转置近似
    vec3 sc = vec3(dot(instanceMatrix[0].xyz, instanceMatrix[0].xyz), dot(instanceMatrix[1].xyz, instanceMatrix[1].xyz), dot(instanceMatrix[2].xyz, instanceMatrix[2].xyz));
    n = mat3(instanceMatrix) * (n / sc);
    lp = instanceMatrix * lp;
  #endif
  vec4 mv = modelViewMatrix * lp;
  gl_Position = projectionMatrix * mv;
  vFaceK = max(dot(normalize(normalMatrix * n), normalize(-mv.xyz)), 0.0);
#if FLAME_KIND == 3
  // 视线与烟柱轴线的夹角（取正弦）：顺着轴线看过去时，「轮廓处淡出」会把整段烟都淡掉
  vec3 ax = vec3(0.0, -1.0, 0.0);
  #ifdef USE_INSTANCING
    ax = mat3(instanceMatrix) * ax;
  #endif
  float axd = dot(normalize(normalMatrix * ax), normalize(-mv.xyz));
  vAx = sqrt(max(0.0, 1.0 - axd * axd));
#endif
}`;
const FLAME_FS = `uniform float uTime; uniform float uSeed; uniform vec3 uC0; uniform vec3 uC1; uniform vec3 uC2;
#if FLAME_KIND == 3
varying float vAx;
#endif
#if FLAME_KIND == 4
varying float vPh;
#endif
varying float vT; varying float vFaceK; varying vec3 vP;
float hash(vec3 p) { return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453); }
float vnoise(vec3 p) {
  vec3 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(mix(hash(i), hash(i + vec3(1.0, 0.0, 0.0)), f.x), mix(hash(i + vec3(0.0, 1.0, 0.0)), hash(i + vec3(1.0, 1.0, 0.0)), f.x), f.y),
             mix(mix(hash(i + vec3(0.0, 0.0, 1.0)), hash(i + vec3(1.0, 0.0, 1.0)), f.x), mix(hash(i + vec3(0.0, 1.0, 1.0)), hash(i + vec3(1.0, 1.0, 1.0)), f.x), f.y), f.z);
}
void main() {
  float t = vT, face = clamp(vFaceK, 0.0, 1.0);
  float end = 1.0 - smoothstep(0.86, 1.0, t); // 末端收成柔和的圆头
#if FLAME_KIND == 3
  // 烟柱的条纹：比火舌的粗得多，往后飘得也慢得多
  vec3 q = vec3(vP.x * 9.0, vP.y * 5.0 + uTime * 11.0, vP.z * 9.0) + uSeed;
  float n = vnoise(q) * 0.62 + vnoise(q * vec3(2.1, 2.3, 2.1) + vec3(7.0, uTime * 17.0, 3.0)) * 0.38;
#elif FLAME_KIND == 4
  // 烟团的斑驳：跟着球走，只慢慢翻动
  vec3 q = vP * 2.4 + uSeed;
  float n = vnoise(q) * 0.62 + vnoise(q * 2.3 + vec3(7.0, uTime * 0.7, 3.0)) * 0.38;
#else
  // 顺着气流往后窜的条纹：两层噪声叠起来，速度不一样，花纹才会变
  vec3 q = vec3(vP.x * 55.0, vP.y * 16.0 + uTime * 14.0, vP.z * 55.0) + uSeed;
  float n = vnoise(q) * 0.62 + vnoise(q * vec3(2.1, 2.3, 2.1) + vec3(7.0, uTime * 20.0, 3.0)) * 0.38;
#endif
#if FLAME_KIND == 0
  // 焰心：白热 → 浅色 → 尾色；越往后越淡、越偏向尾色
  float i = pow(face, 2.0) * pow(1.0 - t, 0.8) * end * (0.85 + 0.3 * n);
  vec3 col = mix(mix(uC0, uC1, smoothstep(0.12, 0.5, t)), uC2, smoothstep(0.5, 1.0, t));
  gl_FragColor = vec4(col * i * 1.25, 0.0);
#elif FLAME_KIND == 1
  // 外焰：半透明的火舌，轮廓处淡出；越往后越宽，尾段被条纹略微撕开几缕
  float tail = smoothstep(0.0, 0.45, n + (1.0 - t) * 1.5 - 0.42);
  float a = 0.9 * pow(face, 1.1) * pow(1.0 - t, 0.3) * end * smoothstep(0.0, 0.02, t) * mix(1.0, tail, 0.5 * smoothstep(0.4, 0.95, t)) * (0.78 + 0.44 * n);
  vec3 col = mix(mix(uC0, uC1, smoothstep(0.0, 0.3, t)), uC2, smoothstep(0.45, 1.0, t));
  gl_FragColor = vec4(col * a, a);
#elif FLAME_KIND == 2
  // 柔光：很宽的一层光晕
  float i = pow(face, 1.6) * pow(1.0 - t, 0.9) * smoothstep(0.1, 0.2, t) * (0.8 + 0.4 * n);
  vec3 col = mix(mix(uC0, uC1, smoothstep(0.1, 0.4, t)), uC2, smoothstep(0.4, 1.0, t));
  gl_FragColor = vec4(col * i * 0.5, 0.0);
#elif FLAME_KIND == 3
  // 烟柱：半透明的浅灰烟，轮廓处淡出；顺着轴线看过去时改成整段都有厚度
  float f = mix(pow(face, 1.0), smoothstep(0.0, 0.12, face), 1.0 - smoothstep(0.1, 0.5, vAx));
  float a = 0.78 * f * smoothstep(0.0, 0.08, t) * pow(1.0 - t, 0.35) * end * (0.55 + 0.9 * n);
  gl_FragColor = vec4(mix(uC0, uC1, smoothstep(0.0, 0.9, t)), a);
#else
  // 烟团：球状的一团烟，从烟柱末端冒出来时渐显，飘到尾部时渐淡
  float a = 0.7 * pow(face, 1.2) * smoothstep(0.0, 0.2, vPh) * (1.0 - smoothstep(0.45, 1.0, vPh)) * (0.6 + 0.8 * n);
  gl_FragColor = vec4(uC0, a);
#endif
  #include <colorspace_fragment>
#if FLAME_KIND >= 3
  gl_FragColor.rgb *= gl_FragColor.a; // 烟按普通半透明画：颜色转成显示空间之后再乘 alpha（火舌那几层是预乘完再转）
#endif
}`;
/** 尾焰材质（每处尾焰、每一层各一份，着色器程序按 FLAME_KIND 共用）：预乘 alpha 混合 —— 外焰按普通半透明画（亮背景前也看得见），焰心与柔光按加色画（alpha = 0）。
 *  kind：0 = 焰心、1 = 外焰、2 = 柔光、3 = 烟柱、4 = 烟团；len = 这一层的长度（模型单位）；L0 = 外焰的长度（三层按同一个距离晃动）；seed = 晃动相位；c0 / c1 / c2 = 喷口 / 中段 / 尾尖的颜色；extra = 这一层另外要传的 uniform（烟团的位置与大小） */
export const flameMat = (kind, len, seed, c0, c1, c2, L0 = len, extra = {}) => new THREE.ShaderMaterial({
  defines: { FLAME_KIND: kind },
  uniforms: { uTime: FLAME_U, uSeed: { value: seed }, uLen: { value: len }, uL0: { value: L0 }, uC0: { value: new THREE.Color(c0) }, uC1: { value: new THREE.Color(c1) }, uC2: { value: new THREE.Color(c2) }, ...extra },
  vertexShader: FLAME_VS, fragmentShader: FLAME_FS, transparent: true, depthWrite: false,
  blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
});
