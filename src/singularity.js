// 小鬼僵尸的终极技能「坍缩奇点」：奇点弹落地后在这里生成黑洞——空间向内塌陷（屏幕折射）、吸积盘旋转、
// 物质螺旋坠入，瞬间把附近的敌人拽到中心，随后湮灭爆炸。吸附只有一下（VOID.pullT 秒），不持续。
import * as THREE from 'three';
import { groundAt } from './physics.js';
import { rand, TAU } from './util.js';

/** 数值表：投掷、吸附、湮灭 */
export const VOID = {
  range: 30, // 投掷最远距离（米）
  speed: 26, // 奇点弹飞行速度（米/秒）
  height: 1.35, // 黑洞离地高度（米）
  pullR: 10, // 吸附半径（米）
  formT: 0.3, // 成形：空间开始向内塌陷（秒）
  pullT: 0.24, // 吸附：就这么一下（秒），之后不再吸
  holdT: 0.1, // 坍缩：吸完后黑洞缩成一点（秒）
  afterT: 0.75, // 湮灭后的余辉（秒）
  pullK: 16, // 吸附速度 = 剩余距离 × pullK（1/秒）
  pullV: 70, // 吸附速度上限（米/秒）
  lift: 5.5, // 被吸住时带离地面的初速度（米/秒）
  stun: 1.1, // 被吸住的敌人眩晕多久（秒）
  blastR: 5.5, // 湮灭伤害半径（米）
  dmg: 110, // 湮灭中心伤害（边缘 40%）
  coreR: 0.55, // 视界（黑色球核）半径（米）
};

const _v = new THREE.Vector3(), _c = new THREE.Vector3();

// ---- 着色器 ----
// 球体：视界（黑色球核，轮廓处一圈紫光）与湮灭时向外炸开的光壳共用
const CORE_VS = `
varying vec3 vN; varying vec3 vV;
void main() {
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  vN = normalize( normalMatrix * normal );
  vV = normalize( - mv.xyz );
  gl_Position = projectionMatrix * mv;
}`;
const CORE_FS = `
uniform vec3 uRim; uniform float uK;
varying vec3 vN; varying vec3 vV;
void main() {
  float f = pow( 1.0 - clamp( dot( normalize( vN ), normalize( vV ) ), 0.0, 1.0 ), 3.0 );
  gl_FragColor = vec4( uRim * f * uK, 1.0 );
  #include <colorspace_fragment>
}`;
// 湮灭光壳：一圈向外撑开的半透明冲击波。亮边在轮廓内侧一点、轮廓处淡出（不留硬边），表面被噪声撕成絮状；头两三帧中心有一团偏白的光
const SHELL_VS = `
uniform float uH0; uniform float uSy;
varying vec3 vN; varying vec3 vV; varying vec3 vP; varying float vH;
void main() {
  vP = position;
  vH = uH0 + position.y * uSy; // 片元离地多高：贴近地面处淡出，不在地面上留下一条硬切线
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  vN = normalize( normalMatrix * normal );
  vV = normalize( - mv.xyz );
  gl_Position = projectionMatrix * mv;
}`;
const SHELL_FS = `
uniform vec3 uRim; uniform float uK; uniform float uU;
varying vec3 vN; varying vec3 vV; varying vec3 vP; varying float vH;
float hash( vec3 p ) { return fract( sin( dot( p, vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 ); }
float noise( vec3 p ) {
  vec3 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( mix( hash( i ), hash( i + vec3( 1.0, 0.0, 0.0 ) ), f.x ), mix( hash( i + vec3( 0.0, 1.0, 0.0 ) ), hash( i + vec3( 1.0, 1.0, 0.0 ) ), f.x ), f.y ),
              mix( mix( hash( i + vec3( 0.0, 0.0, 1.0 ) ), hash( i + vec3( 1.0, 0.0, 1.0 ) ), f.x ), mix( hash( i + vec3( 0.0, 1.0, 1.0 ) ), hash( i + vec3( 1.0, 1.0, 1.0 ) ), f.x ), f.y ), f.z );
}
void main() {
  float d = abs( dot( normalize( vN ), normalize( vV ) ) ); // 1 = 正对镜头，0 = 轮廓
  float rim = pow( 1.0 - d, 1.6 ) * smoothstep( 0.0, 0.45, d ); // 亮边是一条较宽的柔光带，轮廓处淡出：没有硬边
  float n = noise( vP * 2.6 + vec3( 0.0, - uU * 3.0, 0.0 ) ) * 0.6 + noise( vP * 6.5 + vec3( uU * 2.0 ) ) * 0.4;
  float wisp = 0.3 + 0.7 * smoothstep( 0.3, 0.75, n ); // 絮状：有的地方厚、有的地方薄
  float core = pow( d, 2.2 ) * exp( - uU * 8.0 ) * 0.8; // 头两三帧：中心亮、往边缘平滑变暗的一团光
  // 预乘 alpha：既发光也遮住背后的景物，光壳的颜色不会被亮天空冲成一片白（中画质没有后处理的高光压缩）
  float a = clamp( ( rim * wisp * 0.55 + core * 1.5 ) * uK * smoothstep( 0.0, 0.7, vH ), 0.0, 0.92 );
  gl_FragColor = vec4( mix( uRim, vec3( 1.0, 0.96, 1.0 ), clamp( core * 2.2, 0.0, 1.0 ) ), a ); // 中心偏白，往外是紫色
  #include <colorspace_fragment>
  gl_FragColor.rgb *= gl_FragColor.a;
}`;

// 吸积盘：极坐标里的噪声被内快外慢的转速剪切成螺旋臂；贴近视界的一圈最亮；朝镜头转过来的那一侧更亮（多普勒）
const DISK_VS = `
varying vec2 vP; varying vec3 vW; varying vec3 vT;
void main() {
  vP = position.xy;
  vec4 w = modelMatrix * vec4( position, 1.0 );
  vW = w.xyz;
  vT = normalize( mat3( modelMatrix ) * ( vec3( - position.y, position.x, 0.0 ) + vec3( 1e-4, 0.0, 0.0 ) ) );
  gl_Position = projectionMatrix * viewMatrix * w;
}`;
const DISK_FS = `
uniform float uTime; uniform float uK; uniform float uIn; uniform float uOut;
uniform vec3 uHot; uniform vec3 uMid; uniform vec3 uCool;
varying vec2 vP; varying vec3 vW; varying vec3 vT;
float hash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
float noise( vec2 p ) {
  vec2 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}
void main() {
  float r = max( length( vP ), 1e-3 );
  float a = atan( vP.y, vP.x );
  // 内圈转得快：整圈图案被剪切成螺旋臂
  float sw = a - uTime * ( 1.0 + 4.5 / ( r * r ) );
  vec2 q = vec2( cos( sw ), sin( sw ) );
  float n1 = noise( q * 2.6 + vec2( r * 2.2, uTime * 1.4 ) );
  float n2 = noise( q * 5.5 + vec2( r * 4.6, - uTime * 2.6 ) + 7.3 );
  float arms = 0.6 * n1 + 0.4 * n2;
  float band = smoothstep( uIn, uIn + 0.35, r ) * ( 1.0 - smoothstep( uOut * 0.6, uOut, r ) );
  float hot = exp( - ( r - uIn ) * 3.0 );
  float I = ( pow( arms, 1.7 ) * 1.5 + hot * 1.35 ) * band * uK;
  vec3 col = mix( uCool, uMid, 1.0 - smoothstep( uIn * 1.7, uOut, r ) );
  col = mix( col, uHot, clamp( hot * 1.3, 0.0, 1.0 ) );
  float dop = 1.0 + 0.55 * dot( normalize( vT ), normalize( cameraPosition - vW ) );
  // 预乘 alpha：盘面既发光也挡住背后的亮天空，紫色才不会被冲成一片白
  gl_FragColor = vec4( col * I * dop, clamp( I * 0.8, 0.0, 0.9 ) );
  #include <colorspace_fragment>
}`;

// 光子环：一道很细的亮线，外面裹着一圈柔和的紫光。uR 环半径、uW 环宽（各自的局部单位）
const RING_VS = `
varying vec2 vP;
void main() { vP = position.xy; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }`;
const RING_FS = `
uniform vec3 uCol; uniform vec3 uHalo; uniform float uK; uniform float uR; uniform float uW;
varying vec2 vP;
void main() {
  float r = length( vP );
  float k1 = ( r - uR ) / uW, k2 = ( r - uR * 1.12 ) / ( uW * 9.0 );
  gl_FragColor = vec4( ( uCol * exp( - k1 * k1 ) + uHalo * exp( - k2 * k2 ) ) * uK, 1.0 );
  #include <colorspace_fragment>
}`;

// 地面：洞口下方的一汪紫光 + 一圈很淡的光环。平面几何体已经转成水平，所以取 xz 当坐标（取 xy 的话只剩 x，画出来是两条竖直光带）
const GROUND_VS = `
varying vec2 vP;
void main() { vP = position.xz; gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 ); }`;
const GLOW_FS = `
uniform vec3 uCol; uniform float uK;
varying vec2 vP;
void main() {
  float r = length( vP );
  float pool = exp( - r * r / 7.5 ), ring = exp( - ( r - 3.4 ) * ( r - 3.4 ) / 1.2 );
  gl_FragColor = vec4( uCol * ( pool * 0.7 + ring * 0.3 ) * uK, 1.0 );
  #include <colorspace_fragment>
}`;

// 冲击环：向外撑开时外沿利落、内侧拖着一条柔和的尾巴（uSym = 0），向内收拢时两侧对称（uSym = 1）；
// 半径和亮度都带一点起伏，不是一条完美的圆环
const WAVE_FS = `
uniform vec3 uCol; uniform float uK; uniform float uR; uniform float uW; uniform float uSym; uniform float uSeed;
varying vec2 vP;
float hash( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
float noise( vec2 p ) {
  vec2 i = floor( p ), f = fract( p );
  f = f * f * ( 3.0 - 2.0 * f );
  return mix( mix( hash( i ), hash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( hash( i + vec2( 0.0, 1.0 ) ), hash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}
void main() {
  float r = length( vP );
  vec2 q = vP / max( r, 1e-3 );
  float wob = 1.0 + 0.07 * ( noise( q * 1.6 + uSeed ) - 0.5 );
  float k = ( r - uR * wob ) / uW;
  float prof = mix( k > 0.0 ? exp( - k * k * 5.0 ) : exp( - k * k * 0.8 ), exp( - k * k ), uSym );
  float n = 0.55 + 0.45 * noise( q * 3.6 + uSeed * 1.7 );
  gl_FragColor = vec4( uCol * prof * n * uK, 1.0 );
  #include <colorspace_fragment>
}`;

// 坠入物质：每条拖尾 7 个点，越掉越快、越转越急，最后收进视界
const INFALL_VS = `
attribute vec4 aSeed; attribute float aTrail;
uniform float uTime; uniform float uK; uniform float uScale; uniform float uOut; uniform float uIn;
varying float vA; varying float vHot;
void main() {
  float sp = 0.8 + 0.5 * fract( aSeed.x * 7.31 );
  float life = fract( aSeed.w + ( uTime - aTrail * 0.05 ) * sp );
  float r = mix( uOut * ( 0.4 + 0.6 * aSeed.y ), uIn, life * life );
  float a = aSeed.x + uTime * 1.3 + 3.4 * ( 1.0 / ( r + 0.35 ) - 1.0 / ( uOut + 0.35 ) );
  vec3 p = vec3( cos( a ) * r, sin( a ) * r, aSeed.z * ( 0.1 + 0.16 * r ) );
  vec4 mv = modelViewMatrix * vec4( p, 1.0 );
  float size = ( 0.1 + 0.14 * fract( aSeed.x * 3.7 ) ) * ( 1.0 - 0.72 * aTrail );
  gl_PointSize = min( size * uScale / max( 0.1, - mv.z ), 64.0 );
  vA = smoothstep( 0.0, 0.1, life ) * ( 1.0 - smoothstep( 0.92, 1.0, life ) ) * ( 1.0 - 0.8 * aTrail ) * uK;
  vHot = life;
  gl_Position = projectionMatrix * mv;
}`;
const INFALL_FS = `
varying float vA; varying float vHot;
void main() {
  float a = ( 1.0 - smoothstep( 0.05, 0.5, length( gl_PointCoord - 0.5 ) ) ) * vA;
  if ( a < 0.01 ) discard;
  gl_FragColor = vec4( mix( vec3( 0.42, 0.28, 1.0 ), vec3( 1.0, 0.92, 1.0 ), smoothstep( 0.5, 1.0, vHot ) ) * 2.4, a );
  #include <colorspace_fragment>
}`;

const STREAKS = 64, TAIL = 7;
let _infallGeo = null;
function infallGeo() {
  if (_infallGeo) return _infallGeo;
  const n = STREAKS * TAIL, seed = new Float32Array(n * 4), trail = new Float32Array(n);
  for (let i = 0; i < STREAKS; i++) {
    const s = [rand(TAU), Math.random(), rand(-1, 1), Math.random()];
    for (let j = 0; j < TAIL; j++) { const k = i * TAIL + j; seed.set(s, k * 4); trail[k] = j / (TAIL - 1); }
  }
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.BufferAttribute(new Float32Array(n * 3), 3));
  g.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
  g.setAttribute('aTrail', new THREE.BufferAttribute(trail, 1));
  return (_infallGeo = g);
}

const ADD = { transparent: true, depthWrite: false, blending: THREE.AdditiveBlending };
/** 预乘 alpha 混合：rgb 直接叠加、alpha 用来压暗背后的景物（吸积盘用） */
const PRE = { blending: THREE.CustomBlending, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor };
const mat = (vs, fs, uniforms, o) => new THREE.ShaderMaterial(Object.assign({ vertexShader: vs, fragmentShader: fs, uniforms }, o));

/** 一个黑洞的全部网格：视界、吸积盘、坠入物质、光子环、地面光晕、湮灭光壳。开局就建好挂在场景里（隐藏），着色器在加载阶段编译完 */
class Hole {
  constructor(scene) {
    this.on = false; this.t = 0; this.blast = false; this.who = [];
    this.x = 0; this.y = 0; this.z = 0; this.team = ''; this.owner = null;
    this.lens = 0; this.lensR = 0;
    this.group = new THREE.Group(); this.group.visible = false;
    this.core = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 20), mat(CORE_VS, CORE_FS, { uRim: { value: new THREE.Color(0.5, 0.28, 1.0) }, uK: { value: 0 } }));
    // 吸积盘与坠入物质共用一个倾斜的盘面：平面几何体的法线是 +Z，转到大致水平、略微朝一侧翘起
    this.tilt = new THREE.Group(); this.tilt.rotation.set(-Math.PI / 2 + 0.3, 0, 0.25);
    this.disk = new THREE.Mesh(new THREE.PlaneGeometry(8, 8), mat(DISK_VS, DISK_FS, {
      uTime: { value: 0 }, uK: { value: 0 }, uIn: { value: 1.2 }, uOut: { value: 3.6 },
      uHot: { value: new THREE.Color(1.0, 0.88, 1.0) }, uMid: { value: new THREE.Color(0.55, 0.22, 1.0) }, uCool: { value: new THREE.Color(0.1, 0.16, 0.75) },
    }, Object.assign({ side: THREE.DoubleSide }, ADD, PRE)));
    this.disk.renderOrder = 8;
    this.infall = new THREE.Points(infallGeo(), mat(INFALL_VS, INFALL_FS, { uTime: { value: 0 }, uK: { value: 0 }, uScale: { value: 600 }, uOut: { value: 7 }, uIn: { value: 0.75 } }, ADD));
    this.infall.frustumCulled = false; this.infall.renderOrder = 9;
    this.tilt.add(this.disk, this.infall);
    // 光子环：始终正对镜头的一圈细亮环，贴着视界的轮廓
    this.ring = new THREE.Mesh(new THREE.PlaneGeometry(5, 5), mat(RING_VS, RING_FS, { uCol: { value: new THREE.Color(1.0, 0.92, 1.0) }, uHalo: { value: new THREE.Color(0.24, 0.13, 0.55) }, uK: { value: 0 }, uR: { value: 1.03 }, uW: { value: 0.036 } }, ADD));
    this.ring.renderOrder = 9;
    this.ground = new THREE.Mesh(new THREE.PlaneGeometry(18, 18).rotateX(-Math.PI / 2), mat(GROUND_VS, GLOW_FS, { uCol: { value: new THREE.Color(0.32, 0.14, 0.9) }, uK: { value: 0 } }, ADD));
    this.ground.position.y = -VOID.height + 0.06; this.ground.renderOrder = 3;
    // 地面光环：成形时两圈光向内收拢（空间在往里塌），湮灭后 waveA 变成向外撑开的冲击波
    const wave = (r, g, b, seed) => {
      const m = new THREE.Mesh(new THREE.PlaneGeometry(26, 26).rotateX(-Math.PI / 2), mat(GROUND_VS, WAVE_FS, { uCol: { value: new THREE.Color(r, g, b) }, uK: { value: 0 }, uR: { value: 1 }, uW: { value: 0.3 }, uSym: { value: 1 }, uSeed: { value: seed } }, ADD));
      m.position.y = -VOID.height + 0.07; m.renderOrder = 4; m.visible = false;
      return m;
    };
    this.waveA = wave(0.42, 0.18, 1.0, 3.1); this.waveB = wave(0.7, 0.52, 1.0, 11.7);
    this.shell = new THREE.Mesh(new THREE.SphereGeometry(1, 28, 18), mat(SHELL_VS, SHELL_FS, { uRim: { value: new THREE.Color(0.62, 0.42, 1.0) }, uK: { value: 0 }, uU: { value: 0 }, uH0: { value: VOID.height }, uSy: { value: 1 } }, Object.assign({ side: THREE.DoubleSide }, ADD, PRE)));
    this.shell.visible = false; this.shell.renderOrder = 10;
    this.group.add(this.core, this.tilt, this.ring, this.ground, this.waveA, this.waveB, this.shell);
    scene.add(this.group);
  }

  begin(x, y, z, team, owner) {
    this.on = true; this.t = 0; this.blast = false; this.who = [];
    this.x = x; this.y = y; this.z = z; this.team = team; this.owner = owner;
    this.group.position.set(x, y, z); this.group.visible = true; this.shell.visible = false;
  }

  /** 按阶段摆出外形：成形 → 吸附 → 坍缩 → 湮灭余辉 */
  pose(cam, uScale) {
    const V = VOID, t = this.t, tf = V.formT, tp = tf + V.pullT, th = tp + V.holdT;
    let cs, ds, k, lens, infall, ground, shell = 0, shellR = 0, shellU = 0;
    if (t < tf) {
      const u = t / tf, e = 1 - (1 - u) * (1 - u);
      cs = 0.85 * e; ds = 0.4 + 0.6 * e; k = e; lens = e; infall = e; ground = e;
    } else if (t < tp) {
      const u = (t - tf) / V.pullT;
      cs = 0.85 + 0.3 * u; ds = 1; k = 1; lens = 1; infall = 1; ground = 1;
    } else if (t < th) {
      const u = (t - tp) / V.holdT, e = u * u;
      cs = 1.15 * (1 - 0.8 * e); ds = 1 - 0.75 * e; k = 1 + 0.8 * u; lens = 1 - 0.9 * e; infall = 1 - u; ground = 1 - u;
    } else {
      const u = Math.min(1, (t - th) / V.afterT);
      // 光壳在 0.34 秒内迅速撑开并淡出，地面光晕慢慢褪去
      const us = Math.min(1, (t - th) / 0.34), e = 1 - (1 - us) * (1 - us);
      cs = 0; ds = 0; k = 0; lens = 0; infall = 0; ground = (1 - u) * (1 - u);
      shell = (1 - us) * (1 - us) * 1.5; shellR = 1.2 + 5.8 * e; shellU = us;
    }
    const coreR = V.coreR * cs;
    this.lens = lens; this.lensR = coreR * 2;
    this.core.visible = cs > 0.01; this.core.scale.setScalar(Math.max(coreR, 0.001));
    this.core.material.uniforms.uK.value = 2.4 * k;
    this.tilt.visible = ds > 0.01; this.tilt.scale.setScalar(Math.max(V.coreR * ds, 0.001));
    this.disk.material.uniforms.uTime.value = t; this.disk.material.uniforms.uK.value = k;
    this.infall.visible = infall > 0.01;
    const iu = this.infall.material.uniforms; iu.uTime.value = t; iu.uK.value = infall; iu.uScale.value = uScale;
    this.ring.visible = cs > 0.01; this.ring.scale.setScalar(Math.max(coreR, 0.001)); this.ring.quaternion.copy(cam.quaternion);
    this.ring.material.uniforms.uK.value = 2.2 * k;
    this.ground.material.uniforms.uK.value = 0.9 * ground;
    // 地面光环：waveA 先从 10 米外收拢到洞口（成形），湮灭后改成向外撑开的冲击波；waveB 是稍小的一圈，收得更快
    let aR = 0, aW = 0.3, aK = 0, aSym = 1;
    if (t < tf + 0.12) {
      const q = t / (tf + 0.12), e = 1 - (1 - q) * (1 - q);
      aR = V.pullR + (0.6 - V.pullR) * e; aW = 0.1 * aR + 0.12; aK = (1 - q) * 0.9;
    } else if (t >= th) {
      const q = Math.min(1, (t - th) / 0.5), e = 1 - (1 - q) * (1 - q);
      aR = 0.6 + (V.blastR * 1.2 - 0.6) * e; aW = 0.35 + 0.75 * q; aK = Math.pow(1 - q, 1.5) * 0.7; aSym = 0;
    }
    const qb = Math.min(1, t / (tf * 0.8)), bR = 4.5 + (0.4 - 4.5) * (1 - (1 - qb) * (1 - qb)), bK = t < tf * 0.8 ? (1 - qb) * 0.7 : 0;
    const ua = this.waveA.material.uniforms, ub = this.waveB.material.uniforms;
    this.waveA.visible = aK > 0.01; ua.uR.value = aR; ua.uW.value = aW; ua.uK.value = aK; ua.uSym.value = aSym;
    this.waveB.visible = bK > 0.01; ub.uR.value = bR; ub.uW.value = 0.1 * bR + 0.1; ub.uK.value = bK;
    this.shell.visible = shell > 0.01; this.shell.scale.set(shellR, shellR * 0.86, shellR);
    const su = this.shell.material.uniforms; su.uK.value = shell; su.uU.value = shellU; su.uSy.value = shellR * 0.86;
  }
}

export class SingularitySystem {
  constructor(game) {
    this.game = game; this.list = [];
    this.pool = [new Hole(game.scene), new Hole(game.scene)];
  }

  /** 在 (x, z) 生成一个黑洞；y 是落点高度，用来找到脚下的地面 */
  spawn(x, z, team, owner, y = 0.5) {
    const g = this.game, V = VOID;
    const h = this.pool.find((q) => !q.on) || this.pool[0];
    const gy = Math.max(0, groundAt(g.world.cols, x, z, y + 0.3, 0.3, team));
    h.begin(x, gy + V.height, z, team, owner);
    if (!this.list.includes(h)) this.list.push(h);
    // 向内收拢的两圈光由黑洞自己的柔边光环负责（见 pose）
    g.fx.flash(_c.set(x, gy + V.height, z), 0x8a4dff, 26, V.formT + 0.2, 16);
    g.audio.play('void', _c, 1.2);
    return h;
  }

  update(dt) {
    const g = this.game, V = VOID, uScale = g.fx.add.mat.uniforms.uScale.value;
    if (g.post) { g.post.setVoid(0, null); g.post.setVoid(1, null); }
    let slot = 0;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const h = this.list[i];
      h.t += dt;
      if (h.t >= V.formT && h.t < V.formT + V.pullT) this.pull(h);
      if (!h.blast && h.t >= V.formT + V.pullT + V.holdT) { h.blast = true; this.detonate(h); }
      if (h.t >= V.formT + V.pullT + V.holdT + V.afterT) { h.on = false; h.group.visible = false; this.list.splice(i, 1); continue; }
      h.pose(g.camera, uScale);
      if (g.post && h.lens > 0.01) g.post.setVoid(slot++, _v.set(h.x, h.y, h.z), h.lensR, h.lens);
    }
    // 飞行中的奇点弹也带着一圈空间扭曲
    if (g.post && slot < 2) {
      for (const p of g.projectiles.list) if (p.kind === 'void') { g.post.setVoid(slot++, _v.set(p.x, p.y, p.z), 0.5, 0.75); break; }
    }
  }

  /** 吸附：每一帧把范围内的敌人朝中心拽（速度 = 剩余距离 × pullK），并让他们眩晕。只在 pullT 秒内调用 */
  pull(h) {
    const g = this.game, V = VOID;
    for (const e of g.chars) {
      if (!e.alive || e.burrow || e.team === h.team) continue;
      if (Math.abs(h.y - (e.pos.y + (e.bodyH || 1) * 0.5)) > 7 || Math.hypot(h.x - e.pos.x, h.z - e.pos.z) > V.pullR) continue;
      let slot = h.who.indexOf(e);
      if (slot < 0) {
        slot = h.who.push(e) - 1;
        if (e.dash) e.dash = null; // 冲刺、跃起一律打断：吸附不受影响
        if (e.knock) e.knock(0, V.lift, 0); // 把人带离地面
        e.chest(_v);
        g.fx.tracer(_v.x, _v.y, _v.z, h.x, h.y, h.z, 0xb48cff, 0.09, 0.12); // 一道引力线
      }
      // 每个敌人吸到中心周围的一个位置（黄金角排开），不会全叠在同一点
      const a = slot * 2.39996, rho = (e.bodyR || e.hitR || 0.4) + 0.75 + 0.45 * (slot % 3);
      const ex = h.x + Math.cos(a) * rho - e.pos.x, ez = h.z + Math.sin(a) * rho - e.pos.z, el = Math.hypot(ex, ez);
      if (e.kb) {
        if (el > 0.04) { const sp = Math.min(el * V.pullK, V.pullV); e.kb.x = (ex / el) * sp; e.kb.z = (ez / el) * sp; }
        else { e.kb.x = 0; e.kb.z = 0; }
      }
      if (e.stun) e.stun(V.stun);
      // 被吸住的敌人身上拖出朝黑洞飞去的光屑
      e.chest(_v);
      g.fx.p({ add: true, x: _v.x + rand(-0.3, 0.3), y: _v.y + rand(-0.4, 0.4), z: _v.z + rand(-0.3, 0.3), vx: (h.x - _v.x) * 5, vy: (h.y - _v.y) * 5, vz: (h.z - _v.z) * 5, life: 0.16, s0: 0.4, s1: 0.05, c0: [0.8, 0.6, 1, 0.9] });
    }
  }

  /** 湮灭：伤害被吸到一起的敌人，把他们炸离地面 */
  detonate(h) {
    const g = this.game, V = VOID, gy = h.y - V.height;
    g.explode(_c.set(h.x, h.y, h.z), V.blastR, V.dmg, h.team, h.owner, { quiet: true, knock: 4, up: 7.5, stun: V.stun, hex: 0x9a6cff, shock: 0.045, shockDur: 0.8 });
    g.fx.flash(_c, 0xa878ff, 15, 0.3, 20);
    g.fx.p({ add: true, x: h.x, y: h.y, z: h.z, life: 0.14, s0: 2.2, s1: 4.4, c0: [0.8, 0.64, 1, 0.4] }); // 中心一小团紫光，撑开淡出
    g.fx.shakeByDist(_c, V.blastR * 1.5);
    // 向外撑开的冲击环由黑洞自己的柔边光环负责（见 pose）
    g.fx.burst(h.x, h.y, h.z, 44, { add: true, speed: [6, 17], life: [0.3, 0.75], size: [0.35, 0.8], c0: [1, 0.92, 1, 1], c1: [0.45, 0.2, 1, 0], drag: 2.4 });
    g.fx.burst(h.x, h.y, h.z, 24, { add: true, speed: [2, 7], life: [0.5, 1.1], size: [0.5, 1.1], c0: [0.5, 0.3, 1, 0.7], c1: [0.2, 0.05, 0.5, 0], drag: 1.2, grav: -0.6 });
    g.fx.dust(_v.set(h.x, gy + 0.1, h.z), 10);
    g.audio.play('boom', _c, 1.1, 0.82);
    g.audio.play('slam', _c, 0.7, 1.2);
  }

  clear() {
    for (const h of this.pool) { h.on = false; h.group.visible = false; h.shell.visible = false; }
    this.list.length = 0;
    if (this.game.post) { this.game.post.setVoid(0, null); this.game.post.setVoid(1, null); }
  }
}
