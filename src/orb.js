// 老兵「震荡光球」：射出一颗小光球，沿直线飞到落点（撞到敌人、墙或地面就停下），先向内坍缩 1.5 秒，
// 再「啪」地炸开、扩张成一个能量泡。泡壁扫到的敌人挨一下伤害并被震飞（水平击退 + 向上掀飞）；泡涨满后停留片刻，再消散。
//
// 画面（偏蓝的科幻护盾风格）：
// 小光球 = 白热的球核（外裹一圈青蓝渐变）+ 一层淡蓝玻璃壳（深蓝斑块、细碎星点、流动的细丝、贴着轮廓的细亮线和一粒很锐的高光）+ 两道陀螺仪细环（各绕自己的轴转、上面有几粒游走的亮点，坍缩时越转越快、越收越紧）+ 一条横向的镜头光晕；
// 能量泡 = 一层蓝色薄膜 + 测地线蜂窝护盾（二十面体测地线的对偶：六边形 + 12 个五边形；格线带柔光、格点上有小亮点，带一道自下而上的扫描亮带和余辉）；
// 能量泡扩张得很快（0.45 秒，先快后慢：小的时候猛涨，越大越慢），而且边扩张边逐渐破裂：蜂窝从扩张中途开始一格一格地碎（成片地碎，碎之前格线先烧亮），
// 扩张完只碎掉两成半，停留 0.5 秒再碎到三成三，消散的 1.07 秒里全部碎掉（破裂全程比原来慢一倍，泡从炸开到散尽约 2 秒）；
// 光球和能量泡还会把脚下的地面照蓝（贴地的光斑；能量泡阶段在泡壁落地的那一圈多一道亮环）。
// 壳分远侧、近侧两层各画一遍（先远后近），用预乘 alpha 混合：泡面自带一层蓝色薄膜，把背后的景物染蓝；
// 「扭曲空间」由后处理里的能量泡透镜负责（见 post.js 的 orbOffset / CinemaPass.setOrb）：泡范围内的景物像隔着一颗玻璃球——
// 被往泡心收、绕泡心拧转，并叠一层流动的波纹；挡在泡前面的人和地面不扭曲；小光球阶段光球自身那一圈不扭曲，只扭曲它周围的空间，
// 并把那一圈空间染上一层蓝（越靠近光球越深）。炸开的一瞬还有一道横向的蓝色光条（见 post.js 的 flashBar / CinemaPass.setFlash）。
import * as THREE from 'three';
import { raycast } from './physics.js';
import { rand, TAU } from './util.js';

const _v = new THREE.Vector3(), _p = new THREE.Vector3();
const _lens = { r: 0, k: 0, near: false, hole: 0, tint: 0, film: 0 };
const smooth01 = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

/**
 * 能量泡的破裂进度（0 = 完好，1 = 全部碎掉）：扩张到两成时开始碎，扩张完碎掉约两成半，停留完约三成三，消散时全部碎掉。
 * 三个阶段的破裂速度各比原来慢一倍（扩张用时不变、碎得少；停留和消散各用两倍的时间）——泡从炸开到散尽约 2 秒。
 * 游戏（orb.js）和选人预览（preview.js）共用，节奏各按自己的时长算
 */
export function orbBreak(state, t, k, grow, hold, fade) {
  if (state === 'grow') return 0.24 * Math.min(1, Math.max(0, (k - 0.18) / 0.82));
  if (state === 'hold') return 0.24 + 0.09 * Math.min(1, t / hold);
  if (state === 'fade') return 0.33 + 0.67 * Math.min(1, t / fade);
  return 0;
}

/**
 * 能量泡的膨胀曲线（0 → 1；k = 膨胀用时走了多少）：先快后慢——小的时候猛涨，越大越慢，到涨满时还留一点速度，最后一段不会完全停住。
 * 四次缓出占 88%（起步约是平均速度的 3.6 倍），剩下 12% 匀速（收尾约是平均速度的 0.12 倍）；总用时不变。
 * 游戏（orb.js）和选人预览（preview.js）共用
 */
export function orbEase(k) {
  const u = 1 - k;
  return 0.88 * (1 - u * u * u * u) + 0.12 * k;
}

/**
 * 数值。speed 光球飞行速度（米/秒）；r0 光球半径；rMin 坍缩到头时的半径；collapse 坍缩用时（秒）；
 * radius 能量泡最终半径（米）；grow / hold / fade 扩张、涨满后停留、消散各用时（秒）；dmg 伤害；
 * knock 水平击退速度（米/秒）；up 向上掀飞的初速度（米/秒）；air 掀飞后重力减半的时长（秒）
 */
export const ORB = { speed: 45, r0: 0.45, rMin: 0.06, collapse: 1.5, radius: 5.2, grow: 0.45, hold: 0.5, fade: 1.07, dmg: 45, knock: 16, up: 10, air: 0.8 };
/** 同时最多几颗（池子大小）：一颗从出膛到消散约 4 秒（飞得最远 0.7 秒 + 坍缩 1.5 秒 + 泡 2 秒），6 颗足够一整队老兵连发 */
const POOL = 6;
/** 白色球核的半径（米）：坍缩时跟着壳一起缩，但不会比这更小——缩到最后仍是一粒看得见的白点 */
const CORE_MIN = 0.035;
/** 球核网格的半径是壳的几成（球核边缘是柔的，看上去的亮核约占直径的四成，和参考图一致） */
const CORE_K = 0.5;
/** 炸开时那道横向光条持续多久（秒） */
const FLASH_T = 0.26;
/** 陀螺仪细环：两道环的半径是光球半径的几倍；炸开后甩开、淡出用多久（秒） */
const RING_K1 = 1.55, RING_K2 = 1.95, RING_OUT = 0.2;

/**
 * 测地线蜂窝用到的二十面体：20 个面，每个面记 3 个顶点 v 和 3 条边的朝里法线 e（过球心与该边的大圆平面的法线）。
 * 球面上一点 n 在某个面里的「重心坐标」是 g = d * N / (d.x + d.y + d.z)，d = (n·e0, n·e1, n·e2)：
 * 它是「把平面三角形中心投影到球面」的逆映射，在面的边界上与相邻面的坐标连续，所以蜂窝线跨面无缝。
 * 所在的面试三个点积都为正的那个（取最小分量最大的那个面即可）；着色器里逐个面试一遍。
 */
const ICO_FACES = (() => {
  const PHI = (1 + Math.sqrt(5)) / 2, V = [];
  for (const a of [-1, 1]) for (const b of [-1, 1]) V.push(new THREE.Vector3(0, a, b * PHI).normalize(), new THREE.Vector3(a, b * PHI, 0).normalize(), new THREE.Vector3(a * PHI, 0, b).normalize());
  const edge = 2 / Math.hypot(1, PHI), faces = [];
  for (let i = 0; i < 12; i++) for (let j = i + 1; j < 12; j++) for (let k = j + 1; k < 12; k++) {
    if (Math.abs(V[i].distanceTo(V[j]) - edge) > 1e-6 || Math.abs(V[j].distanceTo(V[k]) - edge) > 1e-6 || Math.abs(V[i].distanceTo(V[k]) - edge) > 1e-6) continue;
    const v = [V[i], V[j], V[k]];
    if (new THREE.Vector3().crossVectors(v[0], v[1]).dot(v[2]) < 0) v.reverse();
    faces.push({ v, e: v.map((_, m) => new THREE.Vector3().crossVectors(v[(m + 1) % 3], v[(m + 2) % 3]).normalize()) });
  }
  return faces;
})();
/** 着色器里逐个面试一遍的 20 行调用（常量由 JS 拼进去） */
const HEX_GLSL = (() => {
  const glv = (v) => 'vec3( ' + v.x.toFixed(6) + ', ' + v.y.toFixed(6) + ', ' + v.z.toFixed(6) + ' )';
  return ICO_FACES.map((f) => '  tryFace( n, ' + f.e.map(glv).join(', ') + ', ' + f.v.map(glv).join(', ') + ', best, bd, bA, bB, bC );').join('\n');
})();

const VS = [
'varying vec3 vN;  // 单位球上的方向（物体空间）',
'varying vec3 vNv; // 视图空间法线',
'varying vec3 vV, vW; // 视线方向（视图空间）；vW：世界坐标（选人预览里用它裁掉「地面」以下的那半截）',
'void main() {',
'  vN = normalize( position );',
'  vNv = normalize( normalMatrix * normal );',
'  vec4 mv = modelViewMatrix * vec4( position, 1.0 );',
'  vV = normalize( - mv.xyz );',
'  vW = ( modelMatrix * vec4( position, 1.0 ) ).xyz;',
'  gl_Position = projectionMatrix * mv;',
'}',
].join('\n');

const FS = [
'uniform float uTime, uGrow, uFade, uBreak, uSeed, uClipY, uCollapse, uSpin;',
'uniform vec3 uWhite, uLilac, uBlue, uDeep;',
'varying vec3 vN, vNv, vV, vW;',
'float hash( vec3 p ) { p = fract( p * 0.3183099 + vec3( 0.1, 0.2, 0.3 ) ); p *= 17.0; return fract( p.x * p.y * p.z * ( p.x + p.y + p.z ) ); }',
'float vnoise( vec3 x ) {',
'  vec3 i = floor( x ), f = fract( x );',
'  f = f * f * ( 3.0 - 2.0 * f );',
'  return mix( mix( mix( hash( i ), hash( i + vec3( 1.0, 0.0, 0.0 ) ), f.x ), mix( hash( i + vec3( 0.0, 1.0, 0.0 ) ), hash( i + vec3( 1.0, 1.0, 0.0 ) ), f.x ), f.y ),',
'              mix( mix( hash( i + vec3( 0.0, 0.0, 1.0 ) ), hash( i + vec3( 1.0, 0.0, 1.0 ) ), f.x ), mix( hash( i + vec3( 0.0, 1.0, 1.0 ) ), hash( i + vec3( 1.0, 1.0, 1.0 ) ), f.x ), f.y ), f.z );',
'}',
'float fbm( vec3 p ) {',
'  float a = 0.5, s = 0.0;',
'  for ( int i = 0; i < 3; i ++ ) { s += a * vnoise( p ); p = p * 2.07 + vec3( 3.1, 1.7, 5.3 ); a *= 0.5; }',
'  return s / 0.875;',
'}',
'// —— 测地线蜂窝 ——',
'// 二十面体的一个面：e0 / e1 / e2 是三条边的朝里法线，A / B / C 是三个顶点。点落在这个面里时三个点积都为正',
'void tryFace( vec3 n, vec3 e0, vec3 e1, vec3 e2, vec3 A, vec3 B, vec3 C, inout float best, inout vec3 bd, inout vec3 bA, inout vec3 bB, inout vec3 bC ) {',
'  vec3 d = vec3( dot( n, e0 ), dot( n, e1 ), dot( n, e2 ) );',
'  float m = min( d.x, min( d.y, d.z ) );',
'  if ( m > best ) { best = m; bd = d; bA = A; bB = B; bC = C; }',
'}',
'// 面上一点的重心坐标 g（和为 N）→ 蜂窝：返回到最近格边的距离（0~0.5，以格距为单位）；cc 是所在格子的中心方向（每格一个值，跨面一致）',
'float hexCell( vec3 d, vec3 A, vec3 B, vec3 C, float N, out vec3 cc, out float nd ) {',
'  vec3 g = d * ( N / ( d.x + d.y + d.z ) );',
'  vec3 r = floor( g + 0.5 );',
'  vec3 df = abs( r - g );',
'  if ( df.x > df.y && df.x > df.z ) r.x = N - r.y - r.z;',
'  else if ( df.y > df.z ) r.y = N - r.x - r.z;',
'  else r.z = N - r.x - r.y;',
'  vec3 q = g - r;',
'  cc = normalize( A * r.x + B * r.y + C * r.z );',
'  vec3 dq = abs( vec3( q.x - q.y, q.y - q.z, q.z - q.x ) );',
'  nd = 1.0 - ( dq.x + dq.y + dq.z - max( dq.x, max( dq.y, dq.z ) ) - min( dq.x, min( dq.y, dq.z ) ) ); // 到最近格点（三个格子的交点）的距离：0 = 正在格点上，0.5 = 格边中点，1 = 格子正中',
'  return 0.5 - 0.5 * max( dq.x, max( dq.y, dq.z ) );',
'}',
'// 蜂窝线：w 是线的半宽（格距的几成）；格子在屏幕上挤到几个像素以内时淡出，免得远处闪成一片噪点',
'float hexLine( float e, float w ) {',
'  float px = max( fwidth( e ), 1e-4 );',
'  return ( 1.0 - smoothstep( w - px, w + px, e ) ) * ( 1.0 - smoothstep( 0.22, 0.5, px ) );',
'}',
'// 格线两侧的柔光：离格线越近越亮（k 越大收得越紧）；格子挤到几个像素以内时同样淡出',
'float hexGlow( float e, float k ) {',
'  float px = max( fwidth( e ), 1e-4 );',
'  return exp( - e * k ) * ( 1.0 - smoothstep( 0.22, 0.5, px ) );',
'}',
'// 格点上的小亮点：r 是亮点的半径（格距的几成）',
'float hexNode( float nd, float r ) {',
'  float px = max( fwidth( nd ), 1e-4 );',
'  return ( 1.0 - smoothstep( r - px, r + px, nd ) ) * ( 1.0 - smoothstep( 0.22, 0.5, px ) );',
'}',
'void main() {',
'  if ( vW.y < uClipY ) discard; // 预览里没有地面：泡在「地面」以下的那半截不画（游戏里由地面挡住）',
'  vec3 n = normalize( vN );',
'  vec3 nv3 = normalize( vNv ), v = normalize( vV );',
'  float nv = abs( dot( nv3, v ) );',
'  float edge = 1.0 - nv; // 0 = 正对镜头，1 = 轮廓',
'  float rim = pow( edge, 2.2 ); // 轮廓处的权重：玻璃壳越靠边颜色越深',
'  float front = gl_FrontFacing ? 1.0 : 0.0; // 远侧的泡壁（透过近侧看到）画暗一些',
'  float hk = mix( 0.4, 1.0, front ); // 远侧的蜂窝压暗一截：透过近侧看到的那层只留一点淡淡的底纹，护盾的花纹以近侧为准',
'  float c = uCollapse;',
'  // 能量泡的条纹绕竖轴打转、还带一点拧转（uSpin 由外面按转速累加：坍缩时越转越快）',
'  float ang = uSpin + n.y * 2.8 + uSeed;',
'  float cs = cos( ang ), sn = sin( ang );',
'  vec3 q = vec3( cs * n.x - sn * n.z, n.y, sn * n.x + cs * n.z );',
'  // 斑块和亮斑用不拧转的域（只绕竖轴转）：才是一粒一粒的斑驳，拧转的话会被拉成横条纹',
'  float a2 = uSpin * 0.6 + uSeed, c2 = cos( a2 ), s2 = sin( a2 );',
'  vec3 q2 = vec3( c2 * n.x - s2 * n.z, n.y, s2 * n.x + c2 * n.z );',
'  // —— 测地线蜂窝：先找出所在的二十面体面，再算小光球（4 等分，162 格）和能量泡（12 等分，1442 格）各自所在的格子 ——',
'  float ha = uSeed * 0.37, hcs = cos( ha ), hsn = sin( ha );',
'  vec3 hn = vec3( hcs * n.x - hsn * n.z, n.y, hsn * n.x + hcs * n.z ); // 每颗光球的蜂窝朝向不同',
'  float best = -1e9;',
'  vec3 bd = vec3( 0.0 ), bA = vec3( 0.0 ), bB = vec3( 0.0 ), bC = vec3( 0.0 );',
HEX_GLSL,
'  vec3 ccS, ccB;',
'  float ndS, ndB;',
'  float eS = hexCell( bd, bA, bB, bC, 4.0, ccS, ndS );',
'  float eB = hexCell( bd, bA, bB, bC, 12.0, ccB, ndB );',
'  float cellS = smoothstep( 0.2, 0.8, vnoise( ccS * 4.4 + 9.1 ) ); // 每格一个随机数（小光球）',
'  float cellB = smoothstep( 0.2, 0.8, vnoise( ccB * 13.2 + 3.7 ) ); // 每格一个随机数（能量泡）',
'  float rho = length( nv3.xy ), rw = max( fwidth( rho ), 1e-4 ); // 屏幕上离球心的距离（0~1）和一个像素跨过的那一段：用来画贴着轮廓的细亮线',
'  // —— 小光球：淡蓝玻璃壳 + 深蓝的斑块 + 细碎的星点 + 流动的细丝 + 淡淡的蜂窝线 ——',
'  float patchN = fbm( q2 * vec3( 2.0, 2.4, 2.0 ) + uSeed );',
'  float dark = smoothstep( 0.4, 0.64, patchN );',
'  float px = length( fwidth( q2 ) ); // 屏幕上每个像素跨过的距离（单位球上）',
'  // 颗粒分粗、细两层：挤到两三个像素以内时各自先淡成平均亮度——远处的小光球不会闪成一片噪点，轮廓被压扁的地方也一样',
'  float l1 = 1.0 - smoothstep( 0.4, 0.9, px * 21.0 ), l2 = 1.0 - smoothstep( 0.4, 0.9, px * 47.0 );',
'  float g1 = mix( 0.5, vnoise( q2 * 21.0 + uSeed * 3.1 ), l1 ), g2 = mix( 0.5, vnoise( q2 * 47.0 - uSeed * 1.7 ), l2 );',
'  float grain = g1 * 0.45 + g2 * 0.55 + ( patchN - 0.5 ) * 0.3;',
'  float tw = 0.75 + 0.25 * sin( uTime * 7.0 + grain * 50.0 ); // 星点一闪一闪',
'  float speck = mix( 0.2, smoothstep( 0.58, 0.7, grain ) * tw, l2 ); // 细颗粒都糊掉时只留星点的平均亮度',
'  float hot = smoothstep( 0.72, 0.82, grain ) * l2;',
'  // 流动的细丝：噪声 0.5 等值线附近的细亮线（比泡面的细丝更细，按屏幕像素带柔边）',
'  float fx = 2.0 * fbm( q2 * vec3( 3.4, 4.6, 3.4 ) + uSeed * 2.3 + 5.0 ) - 1.0, fpx = max( fwidth( fx ), 1e-4 );',
'  float filS = ( 1.0 - smoothstep( 0.06 - fpx, 0.06 + fpx, abs( fx ) ) ) * ( 1.0 - smoothstep( 0.2, 0.45, fpx ) );',
'  vec3 glass = mix( vec3( 0.66, 0.76, 1.0 ), vec3( 0.12, 0.22, 0.92 ), dark * 0.9 );',
'  glass = mix( glass, uDeep, rim * 0.75 ); // 轮廓处颜色更深',
'  glass = mix( glass, uDeep * 0.3, c * 0.9 ); // 坍缩：整层壳压成深靛色',
'  float glassA = mix( 0.12, 0.92, smoothstep( 0.05, 0.2, edge ) ); // 球核处通透（看得见白核），往外一圈是实的玻璃壳',
'  glassA = mix( glassA, mix( 0.3, 0.97, smoothstep( 0.0, 0.5, edge ) ), c );',
'  vec3 orbCol = glass * glassA;',
'  orbCol += mix( vec3( 0.45, 0.66, 1.4 ), uWhite * 2.4, hot ) * speck * 0.9 * ( 1.0 - 0.5 * c );',
'  orbCol += vec3( 0.4, 0.7, 1.0 ) * filS * 0.6 * ( 1.0 - 0.5 * c );',
'  orbCol += uWhite * pow( edge, 6.0 ) * 0.4 * ( 1.0 - c ); // 轮廓上一圈柔和的亮边',
'  // 贴着轮廓的一道细亮线（离轮廓还有一小段）：玻璃球的边缘反光',
'  orbCol += vec3( 0.6, 0.82, 1.0 ) * smoothstep( 0.89 - rw, 0.89 + rw, rho ) * ( 1.0 - smoothstep( 0.945 - rw, 0.945 + rw, rho ) ) * 0.55 * front;',
'  // 坍缩：星点变成绕着它转的蓝色光点，轮廓上多一圈光子环；蜂窝线亮起来',
'  orbCol += vec3( 0.3, 0.55, 1.0 ) * ( speck * 1.4 + filS * 0.8 + pow( edge, 4.0 ) * 1.2 ) * c;',
'  float lineS = hexLine( eS, 0.05 ), nodeS = hexNode( ndS, 0.08 );',
'  orbCol += ( vec3( 0.38, 0.66, 1.0 ) * lineS * ( 0.14 + 0.1 * cellS + 0.55 * c ) + vec3( 0.55, 0.8, 1.0 ) * nodeS * ( 0.12 + 0.6 * c ) ) * hk;',
'  // 玻璃高光：固定在视线空间的左上角，不跟着壳转（一粒很锐的亮点 + 一小片柔光）；右下角另有一处很淡的反光',
'  float ndh = abs( dot( nv3, normalize( vec3( -0.45, 0.62, 0.64 ) + v ) ) );',
'  float ndh2 = abs( dot( nv3, normalize( vec3( 0.52, -0.5, 0.69 ) + v ) ) );',
'  orbCol += uWhite * ( pow( ndh, 260.0 ) * 2.4 + pow( ndh, 40.0 ) * 0.22 ) * front * ( 1.0 - 0.7 * c );',
'  orbCol += vec3( 0.5, 0.72, 1.0 ) * pow( ndh2, 70.0 ) * 0.3 * front * ( 1.0 - 0.7 * c );',
'  // —— 能量泡：泡面一层蓝色薄膜 + 亮边 + 细丝 + 蜂窝护盾 ——',
'  float brim = pow( edge, 3.0 ); // 泡壁的亮边：只亮轮廓那一圈',
'  float st = fbm( q * vec3( 2.4, 4.2, 2.4 ) + uSeed );',
'  float band = smoothstep( 0.5, 0.72, st ); // 宽一些的淡蓝条纹',
'  float fil = pow( 1.0 - abs( 2.0 * fbm( q * vec3( 3.6, 6.4, 3.6 ) + uSeed * 1.7 + 11.0 ) - 1.0 ), 7.0 ); // 细丝：噪声 0.5 等值线附近的细亮线',
'  float streak = band * 0.55 + fil * 0.9;',
'  float filmA = 0.3 + 0.13 * band; // 泡面薄膜的不透明度：把背后的景物染蓝',
'  vec3 bubCol = mix( vec3( 0.0, 0.2, 0.95 ), vec3( 0.04, 0.34, 1.0 ), band ) * filmA + mix( uBlue, uLilac, streak ) * streak * 0.22 + vec3( 0.36, 0.56, 1.0 ) * ( brim * 0.9 + streak * brim * 0.5 ) + vec3( 0.42, 0.6, 1.0 ) * fil * 0.16;',
'  float bubA = filmA + brim * 0.35 + streak * 0.18;',
'  // 蜂窝护盾：格线（带一圈柔光）+ 格点上的小亮点 + 每格一点明暗差（各自缓缓地明灭）；',
'  // 一道扫描亮带自下而上扫过泡面（扩张时扫一遍），扫到的地方格线和格子更亮，扫过之后还拖着一截余辉',
'  float sy = n.y + 0.35 - 1.6 * uGrow;',
'  float scan = exp( - sy * sy * 30.0 ) + ( sy < 0.0 ? exp( sy * 6.0 ) * 0.3 : 0.0 ), scanLine = exp( - sy * sy * 1500.0 );',
'  float lineB = hexLine( eB, 0.038 ), glowB = hexGlow( eB, 15.0 ), nodeB = hexNode( ndB, 0.09 );',
'  float twB = 0.55 + 0.45 * sin( uTime * 2.2 + cellB * 37.0 );',
'  float fillB = 0.03 + 0.07 * cellB * twB;',
'  vec3 latCol = vec3( 0.3, 0.56, 1.0 ) * ( ( lineB * ( 0.5 + 1.6 * scan ) + glowB * ( 0.16 + 0.5 * scan ) + fillB * ( 1.0 + 3.0 * scan ) ) * hk + scan * 0.06 )',
'    + vec3( 0.45, 0.74, 1.0 ) * scanLine * 0.55 + vec3( 0.62, 0.86, 1.0 ) * nodeB * ( 0.5 + 1.3 * scan ) * hk;',
'  float latA = ( lineB * 0.22 + glowB * 0.05 + nodeB * 0.2 + fillB * 0.5 ) * hk;',
'  bubCol += latCol; bubA += latA;',
'  // 泡面的镜面高光（左上角一粒很锐的亮点 + 一小片柔光）和贴着轮廓的一道细亮线',
'  bubCol += uWhite * ( pow( ndh, 300.0 ) * 1.5 + pow( ndh, 36.0 ) * 0.14 ) * front;',
'  bubCol += vec3( 0.6, 0.82, 1.0 ) * smoothstep( 0.93 - rw, 0.93 + rw, rho ) * ( 1.0 - smoothstep( 0.972 - rw, 0.972 + rw, rho ) ) * 0.5 * front;',
'  // 破裂：从扩张中途开始，蜂窝一格一格地碎（成片地碎：相邻几格前后脚一起碎，越靠上碎得越早）；碎之前泡面亮一下、格线烧得更亮，',
'  // 泡面碎掉后格线还会多留一瞬再断；刚炸开时反过来，一格一格亮起来',
'  if ( uFade < 0.999 || uBreak > 0.001 ) {',
'    float clus = smoothstep( 0.3, 0.7, vnoise( ccB * 4.6 + uSeed * 0.9 + 1.3 ) );',
'    float th = 0.1 + 0.83 * ( 0.4 * cellB + 0.4 * clus + 0.2 * ( 0.5 - 0.5 * n.y ) );',
'    float on = smoothstep( th - 0.1, th, uFade );',
'    float film = on * ( 1.0 - smoothstep( th - 0.1, th, uBreak ) ), lat = on * ( 1.0 - smoothstep( th - 0.03, th + 0.07, uBreak ) );',
'    float tearF = film * ( 1.0 - film ) * 4.0, tearL = lat * ( 1.0 - lat ) * 4.0;',
'    bubCol = bubCol * film + latCol * ( lat - film ) * ( 1.0 + 1.6 * tearL ) + vec3( 0.7, 0.84, 1.0 ) * ( tearF * 0.3 + tearL * 0.2 );',
'    bubA = bubA * film + latA * ( lat - film ) + tearF * 0.12 + tearL * 0.08;',
'  }',
'  float grow = smoothstep( 0.0, 0.25, uGrow ); // 小光球阶段没有泡面，扩张时才显出来',
'  vec3 col = mix( orbCol, bubCol, grow ) * mix( 0.55, 1.0, front );',
'  gl_FragColor = vec4( col, mix( glassA, bubA, grow ) ) * mix( uFade, 1.0, grow ); // 预乘 alpha：col 直接叠上去，alpha 用来压暗背后的景物；泡面不整体变淡，靠蜂窝一格一格碎掉',
'  #include <tonemapping_fragment>',
'  #include <colorspace_fragment>',
'}',
].join('\n');

// 球核：中间一小团白热的内核（带一点呼吸似的明灭），外面裹一圈青蓝色的渐变，越靠轮廓越透明（不像一颗实心球）
const CORE_FS = [
'uniform float uTime;',
'varying vec3 vNv, vV;',
'void main() {',
'  float nv = max( dot( normalize( vNv ), normalize( vV ) ), 0.0 );',
'  float a = smoothstep( 0.0, 0.75, nv );',
'  float pulse = 0.93 + 0.07 * sin( uTime * 9.0 );',
'  vec3 col = vec3( 1.9, 2.0, 2.2 ) * pow( nv, 4.0 ) * pulse + vec3( 0.3, 0.66, 1.6 ) * a * a * 0.8;',
'  gl_FragColor = vec4( col, a * 0.75 );',
'  #include <tonemapping_fragment>',
'  #include <colorspace_fragment>',
'}',
].join('\n');

// 陀螺仪细环：一张始终正对镜头的面片（单位正方形，按 uSize 放大），环在片元着色器里按各自的法线投影成椭圆来画——
// 细线按屏幕像素限宽、带柔边，远处也看得清；环转到光球后面的那一半被球体挡住
const RING_VS = [
'uniform float uSize;',
'varying vec2 vP;',
'void main() {',
'  vP = position.xy;',
'  vec4 mv = modelViewMatrix * vec4( 0.0, 0.0, 0.0, 1.0 );',
'  mv.xy += position.xy * uSize;',
'  gl_Position = projectionMatrix * mv;',
'}',
].join('\n');
const RING_FS = [
'uniform float uSpin, uSize, uOrbR, uGround, uRingA;',
'uniform vec2 uRad; // 两道环的半径（米）',
'varying vec2 vP;',
'// 一道环：nv 是环面法线（视图空间），R 是半径（米），w 是半宽（米），fw 是一个像素的大小（米）；seg > 0 时画成 seg 段虚线。',
'// 返回 x：环线（含两侧的柔光）；y：沿着环游走的几粒亮点',
'vec2 ring( vec2 p, vec3 nv, float R, float w, float fw, float seg, float ph ) {',
'  float az = max( abs( nv.z ), 0.07 ), sz = nv.z < 0.0 ? - az : az;',
'  vec2 ax = length( nv.xy ) > 1e-4 ? normalize( nv.xy ) : vec2( 1.0, 0.0 );',
'  float x = dot( p, ax ), y = dot( p, vec2( - ax.y, ax.x ) ); // x 沿短轴，y 沿长轴',
'  float l = length( vec2( x / az, y ) ); // 把短轴拉长：椭圆变回半径 R 的圆',
'  float g = length( vec2( x / ( az * az * R ), y / R ) ); // l 的梯度：换算回平面上的真实距离',
'  float d = l * ( l - R ) / ( R * max( g, 1e-3 ) ); // 椭圆的距离（远处也准：离得远时按比例放大，不然环侧过来时整张面片都会蒙上一层光）',
'  float ad = abs( d );',
'  float line = 1.0 - smoothstep( w - fw, w + fw, ad ) + exp( - ad / ( w * 2.2 ) ) * 0.24;',
'  float a = atan( y, x / az ) / 6.2832;',
'  float bt = fract( a * 3.0 + uSpin * 0.19 + ph ) - 0.5;',
'  float bead = exp( - bt * bt * 1100.0 ) * exp( - ad / ( w * 1.7 ) ); // 三粒亮点沿环游走',
'  if ( seg > 0.0 ) line *= smoothstep( 0.1, 0.16, abs( fract( ( a + uSpin * 0.11 ) * seg ) - 0.5 ) );',
'  // 环上这一点在中心平面的前面还是后面（视图空间里前后差多少）；后面的被光球挡住的地方不画，其余的压暗；钻进地面的不画',
'  float t = - dot( nv.xy, p ) / sz;',
'  float front = step( 0.0, t );',
'  float hide = mix( smoothstep( uOrbR * 0.92, uOrbR * 1.08, length( p ) ), 1.0, front );',
'  float wy = ( cameraPosition + vec3( p, t ) * mat3( viewMatrix ) ).y;',
'  return vec2( line, bead ) * hide * mix( 0.28, 1.0, front ) * smoothstep( uGround - 0.02, uGround + 0.03, wy );',
'}',
'void main() {',
'  vec2 p = vP * uSize; // 米',
'  float fw = max( length( fwidth( p ) ), 1e-5 );',
'  float a = uSpin, b = uSpin * 1.37 + 1.9;',
'  vec3 n1 = normalize( mat3( viewMatrix ) * vec3( sin( a ), 0.42, cos( a ) ) );',
'  vec3 n2 = normalize( mat3( viewMatrix ) * vec3( -0.35, sin( b ), cos( b ) ) );',
'  float w = max( 0.011, fw * 0.85 );',
'  vec2 r1 = ring( p, n1, uRad.x, w, fw, 0.0, 0.0 ), r2 = ring( p, n2, uRad.y, w, fw, 9.0, 0.37 ) * 0.85;',
'  // 横向的镜头光晕：一条穿过光球、很细的水平光带（屏幕空间，不被光球挡住）',
'  float streak = exp( - abs( p.y ) / ( w * 1.3 ) ) * exp( - abs( p.x ) / ( uSize * 0.5 ) ) * 0.2;',
'  gl_FragColor = vec4( ( vec3( 0.22, 0.5, 1.0 ) * ( r1.x + r2.x + streak ) + vec3( 0.8, 0.92, 1.0 ) * ( r1.y + r2.y ) * 1.3 ) * uRingA * 1.5, 0.0 );',
'  #include <tonemapping_fragment>',
'  #include <colorspace_fragment>',
'}',
].join('\n');

// 地面光斑：一张贴地的圆片（加色）——光球 / 能量泡把脚下的地面照蓝；能量泡阶段在泡壁落地的那一圈多一道亮环，并向泡外晕开
const GLOW_VS = [
'varying vec2 vP;',
'void main() {',
'  vP = position.xz;',
'  gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );',
'}',
].join('\n');
const GLOW_FS = [
'uniform float uGlowA, uGlowRing, uGlowK, uGlowS;',
'varying vec2 vP;',
'void main() {',
'  float r = length( vP ), k = max( uGlowK, 1e-3 ), d = r - k;',
'  // 泡内离泡壁越近越亮；泡外从泡壁落地处向外按指数衰减（uGlowS = 光斑半径 / 衰减长度），边缘再收干净',
'  float pool = d < 0.0 ? 0.45 + 0.55 * r * r / ( k * k ) : exp( - d * uGlowS );',
'  float dr = d * uGlowS / 0.22;',
'  float a = ( pool * 0.6 + uGlowRing * 0.6 * exp( - dr * dr ) ) * ( 1.0 - smoothstep( 0.75, 1.0, r ) );',
'  gl_FragColor = vec4( vec3( 0.2, 0.48, 1.0 ) * a * uGlowA, 0.0 );',
'  #include <tonemapping_fragment>',
'  #include <colorspace_fragment>',
'}',
].join('\n');
const GLOW_GEO = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);

/** 光晕贴图：中心亮、边缘淡出的一团柔光（64×64，按半径直接算，不依赖 canvas） */
const HALO_TEX = (() => {
  const N = 64, d = new Uint8Array(N * N * 4);
  for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) {
    const r = Math.min(1, Math.hypot(x + 0.5 - N / 2, y + 0.5 - N / 2) / (N / 2)), i = (y * N + x) * 4;
    d[i] = d[i + 1] = d[i + 2] = 255; d[i + 3] = Math.round(Math.pow(1 - r, 2.2) * 255);
  }
  const t = new THREE.DataTexture(d, N, N, THREE.RGBAFormat);
  t.minFilter = t.magFilter = THREE.LinearFilter; t.needsUpdate = true;
  return t;
})();

/** 壳与球核共用的几何体（单位球，用的时候按半径缩放）；陀螺仪细环的面片；球核材质 */
const SHELL_GEO = new THREE.SphereGeometry(1, 40, 28), CORE_GEO = new THREE.SphereGeometry(1, 20, 14), RING_GEO = new THREE.PlaneGeometry(2, 2);
// 预乘 alpha 混合：颜色直接叠到画面上，alpha 只用来压暗背后的景物（和曳光弹的带子、水面涟漪同一套）
const BLEND = { transparent: true, depthWrite: false, blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor, toneMapped: false };
// 球核材质每颗光球各一份（要跟各自的 uTime），在 makeOrbVisual 里建

/**
 * 一颗光球 / 能量泡的画面：玻璃壳（远侧、近侧两层，共用一组 uniform u）+ 球核 + 一圈蓝色柔光 + 两道陀螺仪细环 + 地面光斑，初始都是隐藏的。
 * 游戏里（OrbSystem）和选人预览里（preview.js）用的是同一个。
 * u.uClipY：世界坐标低于这个高度的片元不画（预览里没有地面，用它把泡的下半截裁掉；游戏里不用，交给地面去挡）
 * u.uGrow：0 = 小光球（蓝色斑驳的玻璃球 + 细环），1 = 能量泡（蓝色薄膜 + 蜂窝护盾）；u.uCollapse：0~1 坍缩进度；u.uSpin：壳面花纹转过的角度；u.uBreak：0~1 破裂进度（0 = 完好，1 = 全部碎掉）；u.uFade：刚炸开时蜂窝亮起的进度
 */
export function makeOrbVisual() {
  const u = {
    uTime: { value: 0 }, uGrow: { value: 0 }, uFade: { value: 1 }, uBreak: { value: 0 }, uSeed: { value: 0 }, uClipY: { value: -1e9 }, uCollapse: { value: 0 }, uSpin: { value: 0 },
    uWhite: { value: new THREE.Vector3(0.96, 0.98, 1) }, uLilac: { value: new THREE.Vector3(0.6, 0.7, 1.0) }, uBlue: { value: new THREE.Vector3(0.2, 0.5, 1.0) }, uDeep: { value: new THREE.Vector3(0.06, 0.14, 0.8) },
  };
  // 壳分远侧、近侧两层各画一遍（先远后近）：预乘 alpha 混合的结果依赖先后顺序，合成一遍的话远侧的泡壁会随机盖住近侧的
  const back = new THREE.Mesh(SHELL_GEO, new THREE.ShaderMaterial({ uniforms: u, vertexShader: VS, fragmentShader: FS, side: THREE.BackSide, ...BLEND }));
  const front = new THREE.Mesh(SHELL_GEO, new THREE.ShaderMaterial({ uniforms: u, vertexShader: VS, fragmentShader: FS, side: THREE.FrontSide, ...BLEND }));
  back.renderOrder = 6; front.renderOrder = 7;
  const shell = new THREE.Group(); shell.add(back, front);
  const core = new THREE.Mesh(CORE_GEO, new THREE.ShaderMaterial({ uniforms: { uTime: u.uTime }, vertexShader: VS, fragmentShader: CORE_FS, ...BLEND })); core.renderOrder = 6.5; // 夹在远侧泡壁和近侧泡壁之间
  const halo = new THREE.Sprite(new THREE.SpriteMaterial({ map: HALO_TEX, color: 0x4a7cff, blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, toneMapped: false }));
  halo.renderOrder = 8;
  const rings = new THREE.Mesh(RING_GEO, new THREE.ShaderMaterial({
    uniforms: { uSpin: u.uSpin, uSize: { value: 1 }, uRad: { value: new THREE.Vector2(0.7, 0.9) }, uOrbR: { value: 0.45 }, uGround: { value: -1e9 }, uRingA: { value: 1 } },
    vertexShader: RING_VS, fragmentShader: RING_FS, ...BLEND,
  }));
  rings.renderOrder = 8; rings.frustumCulled = false; // 面片是在着色器里按 uSize 放大的，包围球不准
  // 地面光斑：游戏里才用（预览里没有地面，不往场景里放）
  const glow = new THREE.Mesh(GLOW_GEO, new THREE.ShaderMaterial({
    uniforms: { uGlowA: { value: 0 }, uGlowRing: { value: 0 }, uGlowK: { value: 0 }, uGlowS: { value: 1 } }, vertexShader: GLOW_VS, fragmentShader: GLOW_FS, side: THREE.DoubleSide, ...BLEND,
  }));
  glow.renderOrder = 4;
  shell.visible = core.visible = halo.visible = rings.visible = glow.visible = false;
  return { shell, core, halo, rings, glow, u };
}

/**
 * 摆陀螺仪细环（游戏和预览共用）。o：光球（state、t、r、x、y、z）；k：坍缩进度 0~1；
 * out：炸开后甩开淡出的进度（0 = 还在光球阶段；0~1 = 正在甩开；>= 1 = 收起来）；rMin：坍缩到头时光球的半径（米）；
 * speed：甩开的速度（米/秒）；ground：地面高度（米，飞行中传 -1e9）；near：离镜头太近时的淡出系数
 */
export function placeRings(v, o, k, out, rMin, speed, ground, near = 1) {
  const rg = v.rings, ru = rg.material.uniforms;
  let r1 = 0, r2 = 0, ra = 0;
  if (out <= 0) { r1 = o.r * (RING_K1 + 0.9 * k); r2 = o.r * (RING_K2 + 1.0 * k); ra = (1 + 0.5 * k) * near; } // 坍缩：环相对光球越收越大（0.7 / 0.88 米 → 0.15 / 0.18 米）
  else if (out < 1) { const t = out * RING_OUT; r1 = rMin * (RING_K1 + 0.9) + t * speed; r2 = rMin * (RING_K2 + 1.0) + t * speed * 1.25; ra = (1 - out) * (1 - out); }
  rg.visible = ra > 0.01;
  if (!rg.visible) return;
  rg.position.set(o.x, o.y, o.z);
  ru.uRad.value.set(r1, r2); ru.uSize.value = r2 * 1.15 + 0.05; ru.uOrbR.value = o.r; ru.uGround.value = ground; ru.uRingA.value = ra;
}

export class OrbSystem {
  constructor(game) {
    this.game = game; this.list = []; this.pool = [];
    // 先在场景里放几颗隐藏的：着色器在加载阶段就编译好（见 game.warmup）
    for (let i = 0; i < POOL; i++) {
      const v = makeOrbVisual();
      game.scene.add(v.shell, v.core, v.halo, v.rings, v.glow);
      this.pool.push({ on: false, ...v });
    }
  }

  /** 从 (x,y,z) 射向 (tx,ty,tz)；飞到落点，或撞到敌人 / 场景就停下并开始坍缩 */
  add(o) {
    const v = this.pool.find((x) => !x.on);
    if (!v) return null;
    v.on = true; v.shell.visible = v.core.visible = true;
    const spin = Math.random() * TAU;
    v.u.uSeed.value = Math.random() * 20; v.u.uGrow.value = 0; v.u.uFade.value = 1; v.u.uBreak.value = 0; v.u.uCollapse.value = 0; v.u.uSpin.value = spin;
    const orb = { v, state: 'fly', t: 0, k: 0, bk: 0, r: ORB.r0, x: o.x, y: o.y, z: o.z, tx: o.tx, ty: o.ty, tz: o.tz, gy: 0, gly: 0, team: o.team, owner: o.owner, hit: new Set(), emit: 0, spin };
    this.list.push(orb);
    this.place(orb);
    return orb;
  }

  update(dt) {
    const g = this.game, post = g.post && g.post.setOrb ? g.post : null;
    if (post) { post.setOrb(0, null); post.setOrb(1, null); if (post.setFlash) { post.setFlash(0, null); post.setFlash(1, null); } } // 透镜、光条的槽位每帧重新分配（和奇点透镜一样）
    let slot = 0, fslot = 0;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const o = this.list[i], u = o.v.u;
      o.t += dt;
      // 壳面花纹的转速：平时慢悠悠地转，坍缩时越转越快
      o.spin += dt * (1.7 + (o.state === 'collapse' ? 16 * Math.pow(Math.min(1, o.t / ORB.collapse), 2) : 0));
      u.uTime.value = g.time; u.uSpin.value = o.spin;
      if (o.state === 'fly') {
        const px = o.x, py = o.y, pz = o.z;
        this.fly(o, dt);
        // 飞行拖尾：一团渐隐的柔光 + 零星的亮点。柔光沿这一帧飞过的路每 0.5 米落一团，飞得再快拖尾也不会断成一截一截
        const n = Math.max(1, Math.round(Math.hypot(o.x - px, o.y - py, o.z - pz) / 0.5));
        for (let i = 1; i <= n; i++) { const k = i / n; g.fx.p({ add: true, x: px + (o.x - px) * k, y: py + (o.y - py) * k, z: pz + (o.z - pz) * k, life: 0.22, s0: 0.75, s1: 0.05, c0: [0.6, 0.78, 1, 0.7] }); }
        if (Math.random() < dt * 40) g.fx.p({ add: true, x: o.x + rand(-0.2, 0.2), y: o.y + rand(-0.2, 0.2), z: o.z + rand(-0.2, 0.2), vx: rand(-1.5, 1.5), vy: rand(-1.5, 1.5), vz: rand(-1.5, 1.5), life: rand(0.2, 0.45), s0: 0.16, s1: 0.02, c0: [0.85, 0.93, 1, 0.9] });
      } else if (o.state === 'collapse') {
        this.collapse(o, dt);
      } else {
        // 扩张 → 涨满后停留 → 消散（扩张到两成时蜂窝开始碎，一路碎到消散完）
        const k = o.state === 'grow' ? Math.min(1, o.t / ORB.grow) : 1;
        o.k = k;
        o.r = o.state === 'fade' ? ORB.radius : ORB.rMin + (ORB.radius - ORB.rMin) * orbEase(k);
        u.uCollapse.value = 0;
        if (o.state === 'grow') {
          this.sweep(o);
          this.sparks(o, dt, 120);
          if (k >= 1) { o.state = 'hold'; o.t = 0; }
        } else if (o.state === 'hold') {
          this.sparks(o, dt, 50);
          if (o.t >= ORB.hold) { o.state = 'fade'; o.t = 0; this.pop(o); }
        } else if (o.t >= ORB.fade) { this.release(o); this.list.splice(i, 1); continue; }
        else this.sparks(o, dt, 60);
        u.uGrow.value = k;
        u.uFade.value = o.state === 'grow' ? Math.min(1, 0.35 + o.t / 0.06) : 1;
        u.uBreak.value = o.bk = orbBreak(o.state, o.t, k, ORB.grow, ORB.hold, ORB.fade);
      }
      this.place(o);
      if (post && slot < 2) {
        const L = this.lens(o);
        if (L.k > 0.001) post.setOrb(slot++, _p.set(o.x, o.y, o.z), L.r, L.k, L.near, L.hole, L.tint, L.film);
      }
      // 炸开的一瞬：一道横向的蓝色光条（后处理），持续 FLASH_T 秒
      if (post && post.setFlash && o.state === 'grow' && o.t < FLASH_T && fslot < 2) {
        const f = 1 - o.t / FLASH_T;
        post.setFlash(fslot++, _p.set(o.x, o.y, o.z), f * f, 0.42 + 0.3 * (1 - f * f));
      }
    }
  }

  /** 这一帧的透镜：r 扭曲半径（米），k 强度 0~1；near 为真时离镜头太近就先不扭曲（刚出膛的那一两帧）；hole 光球半径与透镜半径之比（这一圈以内不扭曲）；tint 周围被扭曲的那一圈空间的蓝色染色强度；film 能量泡阶段的蓝色滤镜强度（泡里的景物偏蓝而不是偏紫） */
  lens(o) {
    const L = _lens;
    L.near = false; L.hole = 0; L.tint = 0; L.film = 0;
    if (o.state === 'fly') { L.r = 1.15; L.k = 0.5; L.near = true; L.hole = o.r / L.r; L.tint = 0.9; }
    else if (o.state === 'collapse') { const k = Math.min(1, o.t / ORB.collapse); L.r = Math.max(1.0, o.r * 2.6); L.k = 0.5 + 0.5 * k; L.hole = o.r / L.r; L.tint = 0.9; } // 越缩越紧、越缩越强；光球缩成一点时扭曲范围不再跟着缩——周围的空间整个被拧进去
    else { const ig = 1 - o.bk; L.r = Math.max(0.42, o.r); L.k = (o.state === 'grow' ? 1 - 0.38 * Math.min(1, o.t / ORB.grow) : 0.62) * ig; L.film = 0.75 * ig; } // 炸开的一瞬最强，随后跟着泡壁铺开；泡碎得越多，扭曲和蓝色滤镜越弱
    return L;
  }

  place(o) {
    const v = o.v, h = v.halo;
    v.shell.position.set(o.x, o.y, o.z); v.shell.scale.setScalar(o.r);
    // 白色球核：小光球阶段占直径的四成左右；坍缩时跟着壳一起缩（不小于 CORE_MIN），泡一大就隐去
    const ck = o.state === 'fly' || o.state === 'collapse' ? 1 : Math.max(0, 1 - o.k * 2.4); // 炸开后球核收得更快：蜂窝护盾成形时泡心已经干净
    v.core.visible = ck > 0.02;
    v.core.position.set(o.x, o.y, o.z); v.core.scale.setScalar(Math.max(0.001, Math.max(CORE_MIN, o.r * CORE_K) * ck));
    // 外圈的一团蓝色柔光：飞行时淡淡的，坍缩时越收越小、越收越亮，炸开的一瞬撑开淡出
    h.position.set(o.x, o.y, o.z);
    if (o.state === 'fly') { h.visible = true; h.scale.setScalar(1.5); h.material.opacity = 0.4; }
    else if (o.state === 'collapse') { const k = Math.min(1, o.t / ORB.collapse); h.visible = true; h.scale.setScalar(1.5 - 0.9 * k); h.material.opacity = 0.4 + 0.5 * k; }
    else if (o.state === 'grow' && o.t < ORB.grow * 0.4) { h.visible = true; h.scale.setScalar(0.6 + o.r * 1.1); h.material.opacity = 0.9 * (1 - o.t / (ORB.grow * 0.4)); }
    else h.visible = false;
    // 地面光斑：坍缩时脚下一圈越收越亮；炸开后铺到泡壁落地的那一圈并向泡外晕开，消散时跟着淡掉
    const gl = v.glow, gu = gl.material.uniforms;
    gl.visible = false;
    if (o.state === 'collapse') {
      const gk = Math.min(1, o.t / ORB.collapse), gs = 1.5 - 0.5 * gk;
      gl.visible = true; gl.position.set(o.x, o.gly + 0.05, o.z); gl.scale.setScalar(gs);
      gu.uGlowA.value = 0.2 + 0.45 * gk; gu.uGlowRing.value = 0; gu.uGlowK.value = 0; gu.uGlowS.value = gs / 1.25;
    } else if (o.state !== 'fly') {
      const ig = 1 - o.bk, gs = o.r * 1.5; // 泡碎得越多，地面光斑越淡
      gl.visible = ig > 0.02; gl.position.set(o.x, o.gly + 0.05, o.z); gl.scale.setScalar(gs);
      gu.uGlowA.value = (o.state === 'grow' ? 0.25 + 0.25 * Math.min(1, o.t / ORB.grow) : 0.5) * ig;
      gu.uGlowRing.value = o.state === 'grow' ? Math.min(1, o.t / (ORB.grow * 0.35)) : 1;
      gu.uGlowK.value = 1 / 1.5; gu.uGlowS.value = gs / 1.25;
    }
    // 陀螺仪细环：只在光球阶段有；坍缩时越收越紧，炸开的一瞬甩开、淡出。刚出膛时离镜头太近，先不画
    const col = o.state === 'collapse', gro = o.state === 'grow';
    const k = col ? Math.min(1, o.t / ORB.collapse) : 0;
    const out = gro ? o.t / RING_OUT : o.state === 'fly' || col ? 0 : 2;
    const near = smooth01(1.2, 3.0, this.game.camera.position.distanceTo(_v.set(o.x, o.y, o.z)));
    placeRings(v, o, k, out, ORB.rMin, 17, o.state === 'fly' ? -1e9 : o.gy, near);
  }

  /** 光球沿直线飞一步：撞到敌人或场景就落在那里，飞到落点也落下 */
  fly(o, dt) {
    const g = this.game;
    let dx = o.tx - o.x, dy = o.ty - o.y, dz = o.tz - o.z;
    const dist = Math.hypot(dx, dy, dz), len = Math.min(ORB.speed * dt, dist);
    if (dist > 1e-4) { dx /= dist; dy /= dist; dz /= dist; }
    if (len > 1e-5) {
      const hw = raycast(g.world.cols, o.x, o.y, o.z, dx, dy, dz, len, 0, o.team);
      const tw = hw ? hw.t : Infinity;
      const hc = g.raycastTargets(o.x, o.y, o.z, dx, dy, dz, Math.min(len, tw), ORB.r0 * 0.6, o.team, o.owner, null);
      if (hc) { o.x += dx * hc.t; o.y += dy * hc.t; o.z += dz * hc.t; this.land(o); return; }
      if (tw < Infinity) { const t = Math.max(0, tw - 0.3); o.x += dx * t; o.y += dy * t; o.z += dz * t; this.land(o); return; } // 撞墙：退开一点，别让泡心埋在墙里
    }
    o.x += dx * len; o.y += dy * len; o.z += dz * len;
    if (dist - len < 1e-3) this.land(o);
  }

  /** 落地：泡心贴在落点处的地面上（离地 0.6~0.9 米），悬在那里开始坍缩 */
  land(o) {
    const g = this.game, ga = g.fx.groundAt, gy = ga ? ga(o.x, o.z, o.y + 0.5) : 0;
    o.gy = gy;
    o.y = Math.min(Math.max(o.y, gy + 0.6), gy + 0.9);
    // 地面光斑铺在泡底周围最低的那块地面上：落点贴着花坛沿、喷泉沿这类高出来的东西时，光斑不会悬在半空
    let ly = gy;
    if (ga) for (let i = 0; i < 8; i++) ly = Math.min(ly, ga(o.x + Math.cos(i * Math.PI / 4) * ORB.radius, o.z + Math.sin(i * Math.PI / 4) * ORB.radius, o.y + 0.5));
    o.gly = ly;
    o.state = 'collapse'; o.t = 0; o.k = 0; o.r = ORB.r0; o.emit = 0;
    _v.set(o.x, gy, o.z);
    g.fx.dust(_v, 6);
    g.audio.play('orbCollapse', _v);
  }

  /**
   * 坍缩（ORB.collapse 秒）：光球悬在落点向内收成一个点——开头先微微鼓一下（蓄力），再越缩越快；
   * 壳越转越快、越缩越暗，细环越收越紧，四周的星屑被吸向中心。缩到头就炸开（见 ignite）
   */
  collapse(o, dt) {
    const g = this.game, k = Math.min(1, o.t / ORB.collapse), u = o.v.u;
    const swell = k < 0.14 ? Math.sin(Math.PI * k / 0.14) * 0.14 : 0;
    const e = Math.max(0, (k - 0.14) / 0.86), ee = Math.pow(e, 2.3);
    o.r = ORB.r0 * (1 + swell) * (1 - ee) + ORB.rMin * ee;
    o.k = 0;
    u.uGrow.value = 0; u.uFade.value = 1; u.uBreak.value = 0; u.uCollapse.value = Math.min(1, k * 1.1);
    // 向内流动的星屑：离得越远、飞得越快（沿速度方向拉成一道），快到中心时淡出
    o.emit += dt * (45 + 85 * k);
    while (o.emit >= 1) {
      o.emit -= 1;
      const a = rand(TAU), el = Math.asin(rand(-0.25, 1)), c = Math.cos(el), dx = Math.cos(a) * c, dy = Math.sin(el), dz = Math.sin(a) * c;
      const d0 = rand(1.2, 2.6) * (1 - 0.4 * k), life = rand(0.18, 0.34), sp = d0 / life;
      const tx = -dz * 0.22, tz = dx * 0.22; // 切向分量：螺旋着落进去
      g.fx.o({ x: o.x + dx * d0, y: o.y + dy * d0, z: o.z + dz * d0, vx: (tx - dx) * sp, vy: -dy * sp, vz: (tz - dz) * sp, life, s0: rand(0.05, 0.085), s1: 0.02, c0: [0.62, 0.8, 1, 1], c1: [0.2, 0.4, 1, 0] });
      if (Math.random() < 0.3) g.fx.p({ add: true, x: o.x + dx * d0 * 0.8, y: o.y + dy * d0 * 0.8, z: o.z + dz * d0 * 0.8, vx: -dx * sp * 0.8, vy: -dy * sp * 0.8, vz: -dz * sp * 0.8, life: life * 0.9, s0: rand(0.25, 0.45), s1: 0.04, c0: [0.3, 0.55, 1, 0.5] });
    }
    if (k >= 1) this.ignite(o);
  }

  /** 坍缩到头：闪一下白光，然后炸开成能量泡 */
  ignite(o) {
    const g = this.game;
    o.state = 'grow'; o.t = 0; o.k = 0; o.r = ORB.rMin; o.emit = 0;
    _v.set(o.x, o.y, o.z);
    g.fx.p({ add: true, x: o.x, y: o.y, z: o.z, life: 0.16, s0: 1.4, s1: 5.5, c0: [2.2, 2.7, 3.2, 1], c1: [0.5, 0.9, 2.0, 0] }); // 泡心一闪（亮度超过 1，交给泛光去晕开）
    g.fx.p({ add: true, x: o.x, y: o.y, z: o.z, life: 0.32, s0: 3.4, s1: 0.8, c0: [0.4, 0.62, 1, 0.8] }); // 一团蓝光
    g.fx.burst(o.x, o.y, o.z, 30, { add: true, speed: [6, 16], life: [0.25, 0.55], size: [0.2, 0.45], c0: [0.66, 0.82, 1, 0.9], c1: [0.2, 0.4, 1, 0], drag: 2.5 });
    g.fx.flash(_v, 0x7fa8ff, 30, 0.18, 18);
    // 星芒：十来道蓝白光线从泡心向四周射出，一闪即逝（曳光束：加色、边缘柔和，按屏幕像素限宽，远处也看得清）
    for (let i = 0; i < 14; i++) {
      const a = (i + rand(-0.35, 0.35)) / 14 * TAU, el = rand(-0.3, 0.6), c = Math.cos(el), len = rand(2.2, 3.8);
      g.fx.tracer(o.x, o.y, o.z, o.x + Math.cos(a) * c * len, o.y + Math.sin(el) * len, o.z + Math.sin(a) * c * len, 0xa8ccff, 0.07, rand(0.1, 0.18), 2, 10, -1);
    }
    g.fx.shock(_p.set(o.x, o.gy + 0.1, o.z), 0.6, ORB.radius * 1.5, ORB.grow * 1.15, 0x7fb0ff, 0.9, 3); // 贴地向外铺开的一圈软边气浪：起步和泡壁一样猛（立方缓出），始终跑在泡壁前面一点
    if (g.post && g.post.addShock && _v.distanceToSquared(g.camera.position) < 2500) g.post.addShock(_v, 0.012, 0.5, 0.8); // 屏幕上一圈向外扩散的折射
    g.audio.play('orbGrow', _v);
  }

  /** 泡壁扫到的敌人：挨一下伤害，被水平击退并向上掀飞（每个敌人只结算一次） */
  sweep(o) {
    const g = this.game, cx = o.x, cy = o.y, cz = o.z;
    for (const e of g.targets) {
      if (!e.alive || e.burrow || e.team === o.team || o.hit.has(e)) continue;
      if (e.isPlayer && e.airImmune && e.airImmune()) continue; // 高跳腾空无敌
      const dx = e.pos.x - cx, dz = e.pos.z - cz;
      const dh = Math.max(0, Math.hypot(dx, dz) - (e.bodyR || 0.4));
      const y0 = e.pos.y, y1 = y0 + (e.bodyH || 1.4);
      const dv = cy < y0 ? y0 - cy : cy > y1 ? cy - y1 : 0;
      const dist = Math.hypot(dh, dv);
      if (dist > o.r) continue;
      o.hit.add(e);
      // 正面的手臂屏障把这一下挡掉
      if (e.armShield) {
        const fx = cx - e.pos.x, fz = cz - e.pos.z, fl = Math.hypot(fx, fz) || 1;
        if ((fx * Math.sin(e.yaw) + fz * Math.cos(e.yaw)) / fl > 0.25) { e.absorbShield(ORB.dmg, o.owner); continue; }
      }
      e.chest(_v);
      if (dist > 0.8 && !g.hasLOS(_p.set(cx, cy + 0.3, cz), _v, o.team, 0)) continue; // 躲在掩体后面的人不受影响
      e.takeDamage(ORB.dmg, o.owner, { kind: 'orb', pos: { x: cx, y: cy, z: cz } });
      const l = Math.hypot(dx, dz) || 1;
      if (e.knock) e.knock((dx / l) * ORB.knock, 0, (dz / l) * ORB.knock);
      // 掀飞：直接给一个向上的速度（击退用的 kb 会很快衰减，飞不高），并让重力减半一小会儿
      if (!e.mech && e.vel) { e.vel.y = Math.max(e.vel.y, ORB.up); e.grounded = false; if (e.st) e.st.launchT = Math.max(e.st.launchT, ORB.air); }
      g.fx.burst(e.pos.x, e.pos.y + 0.9, e.pos.z, 10, { speed: [2, 7], up: 1.5, life: [0.2, 0.45], size: [0.2, 0.45], c0: [0.85, 0.93, 1, 0.9], add: true, drag: 2 });
      g.audio.play('impact', _v, 0.6);
    }
  }

  /** 从泡壁甩出去的细碎光点：扩张时最密，停留和消散时跟着碎裂继续掉（rate 是每秒几粒） */
  sparks(o, dt, rate) {
    const g = this.game;
    o.emit += dt * rate;
    while (o.emit >= 1) {
      o.emit -= 1;
      const a = rand(TAU), e = Math.asin(rand(-0.35, 1)), c = Math.cos(e), s = rand(3, 8);
      const dx = Math.cos(a) * c, dy = Math.sin(e), dz = Math.sin(a) * c;
      g.fx.p({
        add: true, x: o.x + dx * o.r, y: o.y + dy * o.r, z: o.z + dz * o.r, vx: dx * s, vy: dy * s + 1, vz: dz * s,
        life: rand(0.25, 0.55), s0: rand(0.18, 0.42), s1: 0.03, drag: 2.5,
        c0: Math.random() < 0.5 ? [0.55, 0.75, 1, 0.9] : [0.25, 0.48, 1, 0.85],
      });
    }
  }

  /** 泡涨满、停留片刻后「啪」地散掉 */
  pop(o) {
    const g = this.game;
    _v.set(o.x, o.y, o.z);
    g.fx.flash(_v, 0xcfe2ff, 45, 0.22, 22);
    g.fx.shock(_p.set(o.x, o.gy + 0.1, o.z), ORB.radius * 0.7, ORB.radius * 1.3, 0.4, 0xffffff, 0.55);
    g.fx.burst(o.x, o.y, o.z, 46, { speed: [5, 15], up: 2, life: [0.3, 0.7], size: [0.2, 0.5], c0: [0.78, 0.88, 1, 0.9], add: true, drag: 2.2 });
    g.audio.play('orbPop', _v);
  }

  release(o) { o.v.on = false; o.v.shell.visible = o.v.core.visible = o.v.halo.visible = o.v.rings.visible = o.v.glow.visible = false; }
  clear() { for (const o of this.list) this.release(o); this.list.length = 0; }
}
