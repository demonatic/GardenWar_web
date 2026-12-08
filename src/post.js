// 后处理管线（只在「高 / 超高」画质启用；关闭时游戏走渲染器直出）
//   HDR 线性渲染（离屏缓冲，MSAA 由设置决定、默认关）→ 环境光遮蔽（GTAO，半分辨率）→ 电影感合成：
//     体积光（沿视线步进，查一张加载时烘焙的太阳深度图：树冠、屋檐的遮挡形成真实的光柱）
//     → 物理泛光（逐级降采样再升采样）→ 镜头光晕 → 景深 → 冲击波折射
//     → 曝光 → 电影曲线色调映射 → 调色 → 暗角 / 颗粒 / 抖动
import * as THREE from 'three';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { GTAOPass } from 'three/addons/postprocessing/GTAOPass.js';
import { Pass, FullScreenQuad } from 'three/addons/postprocessing/Pass.js';

const VS = 'varying vec2 vUv; void main(){ vUv = uv; gl_Position = vec4( position.xy, 0.0, 1.0 ); }';
const NOISE_GLSL = `
float ign( vec2 p ) { return fract( 52.9829189 * fract( dot( p, vec2( 0.06711056, 0.00583715 ) ) ) ); }
float hash12( vec2 p ) { vec3 p3 = fract( vec3( p.xyx ) * 0.1031 ); p3 += dot( p3, p3.yzx + 33.33 ); return fract( ( p3.x + p3.y ) * p3.z ); }
`;
const DEPTH_GLSL = `
uniform mat4 uProjInv; uniform mat4 uCamWorld; uniform vec3 uCamPos; uniform vec2 uNearFar;
uniform vec3 uRay0; uniform vec3 uRayX; uniform vec3 uRayY;
// 线性深度（沿视轴的距离，米）
float linDepth( float d ) { return uNearFar.x * uNearFar.y / ( uNearFar.y - d * ( uNearFar.y - uNearFar.x ) ); }
// 深度 d 的像素在 uv 处对应的世界坐标（xz 平面）：视线方向 = uRay0 + uRayX * uv.x + uRayY * uv.y（沿视轴为 1）
vec2 worldXZ( vec2 uv, float d ) { return uCamPos.xz + ( uRay0.xz + uRayX.xz * uv.x + uRayY.xz * uv.y ) * linDepth( d ); }
`;
// 弥散圆大小（0~1）。uDof = ( 对焦距离, 景深强度, 地图外模糊强度, 地图外渐变宽度（米） )；uMapB = 地图范围（含树篱的余量）minX, minZ, maxX, maxZ
const COC_GLSL = `
uniform vec4 uDof; uniform vec4 uMapB;
// 按深度的景深
float cocDepth( float d ) { return abs( clamp( ( 1.0 - uDof.x / linDepth( d ) ) * uDof.y, -1.0, 1.0 ) ); }
// 地图外的景深（截图模式）：从边界往外，模糊在渐变宽度内逐渐加深到最强；天空不算（它本来就没有细节）
float cocOut( vec2 uv, float d ) {
  if ( uDof.z <= 0.0 || d >= 1.0 ) return 0.0;
  vec2 p = worldXZ( uv, d );
  vec2 q = max( max( uMapB.xy - p, p - uMapB.zw ), 0.0 ); // 到地图边界的距离（边界内为 0）
  return uDof.z * smoothstep( 0.0, uDof.w, length( q ) );
}
`;

// 体积光：半分辨率沿视线步进。密度是贴地的薄雾（随高度衰减）乘一层缓慢飘动的噪声；
// 每一步查太阳深度图，被挡住的地方不累加，缝隙里透下来的阳光因此连成光柱。
// 相位函数用「各向同性 + 前向散射」混合：逆光看更亮，侧面看光柱也清楚。
const VOL_FS = `
precision highp sampler3D;
uniform sampler2D tDepth; uniform sampler2D tSunDepth; uniform sampler3D tNoise;
uniform mat4 uProjInv; uniform mat4 uCamWorld; uniform vec3 uCamPos;
uniform mat4 uSunVP; uniform vec3 uSunDir; uniform vec3 uSunColor; uniform float uTime;
uniform vec4 uVol;   // x 密度, y 高度衰减, z 最远距离, w 强度
uniform vec3 uPhase; // x 前向散射 g, y 混合比例, z 保留
uniform sampler2D tCloud; uniform vec2 uCloudSun; uniform vec2 uCloudK; uniform float uCloudScale; uniform vec2 uCloudOff; uniform float uCloudAmt;
uniform vec4 uWx; // x 东侧水雾起点 y 终点 z 东侧水雾浓度倍率 w 保留
varying vec2 vUv;
${NOISE_GLSL}
// 云影（与地面云影同一张图、同一个偏移，跟着云一起飘；东侧的云更厚）与东侧水雾的浓淡
vec2 cloudShade( vec3 p ) {
  vec2 cuv = ( p.xz + uCloudSun - uCloudK * p.y ) * uCloudScale + uCloudOff;
  float cl = dot( texture2D( tCloud, cuv ).rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
  float east = smoothstep( uWx.x, uWx.y, p.x );
  return vec2( smoothstep( 0.26, 0.58, cl ) * mix( 0.3, 1.7, east ), east );
}
void main() {
  float depth = texture2D( tDepth, vUv ).x;
  vec4 v = uProjInv * vec4( vUv * 2.0 - 1.0, depth * 2.0 - 1.0, 1.0 );
  vec3 wp = ( uCamWorld * vec4( v.xyz / v.w, 1.0 ) ).xyz;
  vec3 rd = wp - uCamPos;
  float dist = length( rd );
  rd /= max( dist, 1e-4 );
  float tMax = min( dist, uVol.z );
  float dt = tMax / float( VOL_STEPS );
  float t = dt * ign( gl_FragCoord.xy );
  float acc = 0.0;
  // 云影与东侧水雾的浓淡都是大尺度的：每隔 CLOUD_EVERY 步取一次样、中间线性插值
  // （每条视线 5 ~ 7 次贴图取样，而不是每步一次；步与步之间只剩一次插值）
  vec2 csA = cloudShade( uCamPos + rd * t ), csB = cloudShade( uCamPos + rd * ( t + dt * float( CLOUD_EVERY ) ) );
  for ( int i = 0; i < VOL_STEPS; i += CLOUD_EVERY ) {
    for ( int j = 0; j < CLOUD_EVERY; j ++ ) {
      vec3 p = uCamPos + rd * t;
      float n = texture( tNoise, p * 0.05 + vec3( uTime * 0.011, - uTime * 0.004, uTime * 0.008 ) ).r;
      vec2 cs = mix( csA, csB, float( j ) / float( CLOUD_EVERY ) ); // x 云影 y 东侧水雾的浓淡
      float dens = uVol.x * exp( - max( p.y, 0.0 ) * uVol.y ) * ( 0.3 + 1.4 * n ) * ( 1.0 + uWx.z * cs.y ); // 僵尸方（东）雨后：水雾更浓
      vec4 lp = uSunVP * vec4( p, 1.0 );
      vec3 s = lp.xyz * 0.5 + 0.5;
      float sh = 1.0;
      if ( s.x > 0.0 && s.x < 1.0 && s.y > 0.0 && s.y < 1.0 && s.z < 1.0 ) sh = step( s.z - 0.0012, texture2D( tSunDepth, s.xy ).x );
      sh *= 1.0 - uCloudAmt * cs.x; // 缝隙里透下来的阳光因此连成光柱
      acc += sh * dens * dt;
      t += dt;
    }
    csA = csB;
    csB = cloudShade( uCamPos + rd * ( t + dt * float( CLOUD_EVERY ) ) );
  }
  float g = uPhase.x, c = dot( rd, uSunDir );
  float hg = ( 1.0 - g * g ) / pow( 1.0 + g * g - 2.0 * g * c, 1.5 );
  float ph = mix( 1.0, hg, uPhase.y ) * 0.0796;
  gl_FragColor = vec4( uSunColor * ( acc * ph * uVol.w ), 1.0 );
}`;

// 体积光降噪：3×3 深度感知模糊，步进抖动带来的噪点被抹平，物体边缘不会互相渗光
const VOLBLUR_FS = `
uniform sampler2D tVol; uniform sampler2D tDepth; uniform vec2 uTexel;
${DEPTH_GLSL}
varying vec2 vUv;
void main() {
  float dc = linDepth( texture2D( tDepth, vUv ).x );
  vec3 acc = vec3( 0.0 );
  float ws = 0.0;
  for ( int y = -1; y <= 1; y ++ ) for ( int x = -1; x <= 1; x ++ ) {
    vec2 o = vec2( float( x ), float( y ) );
    vec2 uv = vUv + o * uTexel;
    float d = linDepth( texture2D( tDepth, uv ).x );
    float w = exp( - dot( o, o ) * 0.45 ) / ( 1.0 + abs( d - dc ) / ( 0.05 * dc + 0.02 ) );
    acc += texture2D( tVol, uv ).rgb * w;
    ws += w;
  }
  gl_FragColor = vec4( acc / ws, 1.0 );
}`;

// 泛光降采样：双滤波（中心 ×4 + 四个对角）；首级用 Karis 平均压掉会闪烁的细小高亮
const DOWN_FS = `
uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uKaris;
varying vec2 vUv;
void main() {
  vec3 a = texture2D( tSrc, vUv + uTexel * vec2( -1.0, -1.0 ) ).rgb;
  vec3 b = texture2D( tSrc, vUv + uTexel * vec2( 1.0, -1.0 ) ).rgb;
  vec3 c = texture2D( tSrc, vUv + uTexel * vec2( -1.0, 1.0 ) ).rgb;
  vec3 d = texture2D( tSrc, vUv + uTexel * vec2( 1.0, 1.0 ) ).rgb;
  vec3 e = texture2D( tSrc, vUv ).rgb;
  vec3 o;
  if ( uKaris > 0.5 ) {
    float wa = 1.0 / ( 1.0 + max( a.r, max( a.g, a.b ) ) );
    float wb = 1.0 / ( 1.0 + max( b.r, max( b.g, b.b ) ) );
    float wc = 1.0 / ( 1.0 + max( c.r, max( c.g, c.b ) ) );
    float wd = 1.0 / ( 1.0 + max( d.r, max( d.g, d.b ) ) );
    float we = 4.0 / ( 1.0 + max( e.r, max( e.g, e.b ) ) );
    o = ( a * wa + b * wb + c * wc + d * wd + e * we ) / ( wa + wb + wc + wd + we );
  } else {
    o = ( a + b + c + d + e * 4.0 ) * 0.125;
  }
  gl_FragColor = vec4( max( o, vec3( 0.0 ) ), 1.0 );
}`;
// 泛光升采样：3×3 帐篷滤波，加色叠回上一级
const UP_FS = `
uniform sampler2D tSrc; uniform vec2 uTexel; uniform float uGain;
varying vec2 vUv;
void main() {
  vec2 h = uTexel;
  vec3 s = texture2D( tSrc, vUv + vec2( - h.x * 2.0, 0.0 ) ).rgb;
  s += texture2D( tSrc, vUv + vec2( - h.x, h.y ) ).rgb * 2.0;
  s += texture2D( tSrc, vUv + vec2( 0.0, h.y * 2.0 ) ).rgb;
  s += texture2D( tSrc, vUv + vec2( h.x, h.y ) ).rgb * 2.0;
  s += texture2D( tSrc, vUv + vec2( h.x * 2.0, 0.0 ) ).rgb;
  s += texture2D( tSrc, vUv + vec2( h.x, - h.y ) ).rgb * 2.0;
  s += texture2D( tSrc, vUv + vec2( 0.0, - h.y * 2.0 ) ).rgb;
  s += texture2D( tSrc, vUv + vec2( - h.x, - h.y ) ).rgb * 2.0;
  gl_FragColor = vec4( s * ( uGain / 12.0 ), 1.0 );
}`;
// 太阳可见度：在太阳的屏幕位置附近取 16 个深度样本，看有多少能直接看到天空（被树冠、屋檐挡住就减弱光晕）
const SUNVIS_FS = `
uniform sampler2D tDepth; uniform vec2 uSun;
uniform samplerCube uCloudCube; uniform vec3 uSunDirW; uniform float uCloudOn;
void main() {
  float v = 0.0;
  for ( int y = 0; y < 4; y ++ ) for ( int x = 0; x < 4; x ++ ) {
    vec2 uv = uSun + ( vec2( float( x ), float( y ) ) - 1.5 ) * 0.012;
    v += step( 0.99995, texture2D( tDepth, clamp( uv, 0.0, 1.0 ) ).x );
  }
  // 太阳被云挡住时镜头光晕跟着变暗（与天空着色器里日面的算法一致）
  v *= 1.0 - 0.85 * uCloudOn * textureCube( uCloudCube, uSunDirW ).a;
  gl_FragColor = vec4( vec3( v / 16.0 ), 1.0 );
}`;

// 景深（半分辨率）：按弥散圆做螺旋采样。远处的采样点只有在自己的弥散圆盖得住当前像素时才计入，前景不会糊到后景上；
// alpha 里记下这片模糊来自多大的弥散圆，最终合成时用它决定「哪里该用模糊图」——虚化的前景因此能盖到清晰的后景上。
// 弥散圆同时来自「按深度的景深」与「地图外的区域」：后者在截图模式里用来把地图外围糊掉（见 cocOut）。
const DOF_FS = `
uniform sampler2D tColor; uniform sampler2D tDepth; uniform vec2 uTexel; uniform float uRadius;
${DEPTH_GLSL}
${COC_GLSL}
varying vec2 vUv;
void main() {
  float cd = texture2D( tDepth, vUv ).x;
  float c1 = cocDepth( cd ), c2 = cocOut( vUv, cd );
  float cs = max( c1, c2 ) * uRadius;
  vec3 acc = texture2D( tColor, vUv ).rgb;
  float tot = 1.0, rad = 1.0, cmax = cs;
  for ( int i = 0; i < 96; i ++ ) {
    if ( rad >= uRadius ) break;
    float ang = float( i ) * 2.39996323;
    vec2 tc = vUv + vec2( cos( ang ), sin( ang ) ) * uTexel * rad;
    float sd = texture2D( tDepth, tc ).x;
    // 按深度的景深：远处的采样点最多按当前像素弥散圆的两倍计，近处的清晰物体不会被背景糊掉；
    // 地图外：只在当前像素自己的弥散圆内互相糊——模糊更重的地方不往模糊更轻的地方溢，否则跨在渐变带上的物体会带一圈虚影
    float s1 = cocDepth( sd );
    if ( sd > cd ) s1 = clamp( s1, 0.0, c1 * 2.0 );
    float ss = max( s1, min( cocOut( tc, sd ), c2 ) ) * uRadius;
    float m = smoothstep( rad - 0.5, rad + 0.5, ss );
    acc += mix( acc / tot, texture2D( tColor, tc ).rgb, m );
    tot += 1.0;
    cmax = max( cmax, ss * m );
    rad += DOF_RAD / rad;
  }
  gl_FragColor = vec4( acc / tot, cmax / uRadius );
}`;

// 景深第二级（四分之一分辨率）：在第一级的结果上再扩散一圈。半分辨率那一级的半径只有几个像素，
// 要把地图外糊到「看不出是低模」的程度得再大好几倍，单级硬开会让采样数翻几倍；这里贴图小、每步只查一张图，开销很低。
// 采样点的弥散圆取第一级记下的 alpha，并且不超过当前像素自己的弥散圆（规则同第一级的地图外模糊）：
// 地图内的树篱、房子保持清晰，地图外的模糊也不会溢到模糊更轻的地方。
const DOF2_FS = `
uniform sampler2D tColor; uniform vec2 uTexel; uniform float uRadius;
varying vec2 vUv;
void main() {
  vec4 c0 = texture2D( tColor, vUv );
  float cs = c0.a * uRadius;
  vec3 acc = c0.rgb;
  float tot = 1.0, rad = 1.0, cmax = cs;
  for ( int i = 0; i < 320; i ++ ) {
    if ( rad >= uRadius ) break;
    float ang = float( i ) * 2.39996323;
    vec2 tc = vUv + vec2( cos( ang ), sin( ang ) ) * uTexel * rad;
    vec4 s = texture2D( tColor, tc );
    float ss = min( s.a * uRadius, cs );
    float m = smoothstep( rad - 0.5, rad + 0.5, ss );
    acc += mix( acc / tot, s.rgb, m );
    tot += 1.0;
    cmax = max( cmax, ss * m );
    rad += DOF2_RAD / rad;
  }
  gl_FragColor = vec4( acc / tot, cmax / uRadius );
}`;

// 最终合成
const FINAL_FS = `
uniform sampler2D tColor; uniform sampler2D tVol; uniform sampler2D tBloom; uniform sampler2D tDepth; uniform sampler2D tSunVis; uniform sampler2D tDof;
uniform vec2 uTexel; uniform vec2 uAspect; uniform float uTime; uniform float uBloomNorm;
uniform vec4 uGrade;  // x 曝光, y 泛光混合, z 锐化, w 色差
uniform vec4 uLook;   // x 对比, y 饱和, z 高饱和抑制, w 冷暖分离
uniform vec4 uLens;   // x 暗角, y 颗粒, z 光晕强度, w 景深最大半径（像素，0 = 关；模糊图是半分辨率的）
uniform vec3 uSun;    // 太阳屏幕位置 xy，z 强度（0 = 不在画面前方）
uniform vec3 uFlareColor;
uniform vec4 uShock[ 4 ]; // 冲击波：屏幕位置 xy（uv）、半径（以画面高度为单位）、强度
uniform vec4 uVoid[ 2 ]; // 奇点：屏幕位置 xy（uv）、扭曲半径（以画面高度为单位，= 视界半径的 2 倍）、强度
uniform vec4 uOrb[ 2 ];  // 能量泡：屏幕位置 xy（uv）、扭曲半径（以画面高度为单位）、强度
uniform vec4 uOrbD[ 2 ]; // 能量泡的深度门槛（米，x）：比它近的景物（挡在泡前面的人、泡前的地面）不扭曲；y：小光球自身的屏幕半径（以画面高度为单位，0 = 整个泡都扭曲）；z：小光球周围空间的蓝色染色强度；w：能量泡阶段的蓝色滤镜强度
uniform vec4 uFlash[ 2 ]; // 横向光条（光球炸开）：屏幕位置 xy（uv）、强度、半长（以画面高度为单位）
uniform vec2 uFlashZ;     // 两道光条离镜头的距离（米）：比它近的景物把光条挡住
uniform float uDebug;
${DEPTH_GLSL}
${COC_GLSL}
${NOISE_GLSL}
varying vec2 vUv;
// 电影曲线（内之岛）：趾部压暗、中段线性、肩部平滑压缩到 1，亮部自然过渡到白
vec3 filmic( vec3 x ) {
  const float P = 1.0, a = 1.0, m = 0.22, l = 0.4, c = 1.33;
  float l0 = ( ( P - m ) * l ) / a;
  float S0 = m + l0, S1 = m + a * l0;
  float C2 = ( a * P ) / ( P - S1 ), CP = - C2 / P;
  vec3 w0 = 1.0 - smoothstep( 0.0, m, x );
  vec3 w2 = step( m + l0, x );
  vec3 w1 = 1.0 - w0 - w2;
  vec3 T = m * pow( x / m, vec3( c ) );
  vec3 S = P - ( P - S1 ) * exp( CP * ( x - S0 ) );
  vec3 L = m + a * ( x - m );
  return T * w0 + L * w1 + S * w2;
}
vec3 toDisplay( vec3 c ) {
  c = filmic( max( c, vec3( 0.0 ) ) * uGrade.x );
  return mix( c * 12.92, 1.055 * pow( max( c, vec3( 1e-5 ) ), vec3( 0.41666 ) ) - 0.055, step( 0.0031308, c ) );
}
vec2 shockOffset( vec2 uv ) {
  vec2 o = vec2( 0.0 );
  for ( int i = 0; i < 4; i ++ ) {
    vec4 s = uShock[ i ];
    if ( s.w <= 0.0 ) continue;
    vec2 d = ( uv - s.xy ) * uAspect;
    float l = length( d );
    float k = ( l - s.z ) / 0.07;
    o += ( d / max( l, 1e-4 ) ) / uAspect * ( exp( - k * k ) * s.w );
  }
  return o;
}
// 奇点：把洞外的景物往洞里拽（采样点向中心收），再绕着洞拖转一段（参考系拖拽）；视界以内不动，远处平滑收敛到不偏移
vec2 voidOffset( vec2 uv ) {
  vec2 o = vec2( 0.0 );
  for ( int i = 0; i < 2; i ++ ) {
    vec4 s = uVoid[ i ];
    if ( s.w <= 0.0 ) continue;
    vec2 d = ( uv - s.xy ) * uAspect;
    float l = max( length( d ), 1e-4 );
    vec2 n = d / l;
    float fade = s.w * ( 1.0 - smoothstep( 0.3, 0.8, l ) );
    float pull = fade * s.z * s.z * max( l - s.z * 0.5, 0.0 ) / ( l * l + s.z * s.z );
    float ang = fade * 0.95 * smoothstep( s.z * 0.5, s.z * 0.9, l ) * exp( - max( l - s.z * 0.9, 0.0 ) / ( s.z * 0.9 ) );
    float ca = cos( ang ), sa = sin( ang );
    o += ( ( n * ca + vec2( - n.y, n.x ) * sa ) * ( l - pull ) - d ) / uAspect;
  }
  return o;
}
// 能量泡：泡范围内的景物像隔着一颗玻璃球——被往泡心收（放大）、绕泡心拧转，并叠一层随时间流动的波纹；
// 轮廓处偏移为 0，与泡外连续；挡在泡前面的东西（深度不到门槛）不扭曲；小光球阶段光球自身那一圈不扭曲
vec2 orbOffset( vec2 uv, out float tint ) {
  vec2 o = vec2( 0.0 );
  tint = 0.0;
  float z = linDepth( texture2D( tDepth, uv ).x );
  for ( int i = 0; i < 2; i ++ ) {
    vec4 s = uOrb[ i ];
    if ( s.w <= 0.0 ) continue;
    vec2 d = ( uv - s.xy ) * uAspect;
    float l = length( d );
    if ( l >= s.z ) continue;
    float x = l / s.z;
    float w = 1.0 - x * x;
    float hole = uOrbD[ i ].y / s.z; // 光球自身占透镜半径的几成（按屏幕上的实际半径算：透镜半径有上限，镜头贴近时光球会占掉大半）：这一圈以内不扭曲，只扭曲光球周围的空间
    if ( hole > 0.0 ) w *= smoothstep( hole, hole + 0.2, x );
    float dm = w * smoothstep( uOrbD[ i ].x - 0.3, uOrbD[ i ].x + 0.5, z );
    float m = s.w * dm;
    tint += m * uOrbD[ i ].z + dm * uOrbD[ i ].w; // 小光球阶段：这一圈空间染蓝的深浅（跟着扭曲强度走）；能量泡阶段：整个泡面再罩一层蓝色滤镜（w），泡里的景物偏蓝而不是偏紫
    vec2 n = d / max( l, 1e-4 );
    float ang = m * 0.45;
    float rip = m * sin( x * 10.0 - uTime * 4.5 ) * 0.009 * s.z * smoothstep( 0.0, 0.3, x );
    float ca = cos( ang ), sa = sin( ang );
    o += ( ( n * ca + vec2( - n.y, n.x ) * sa ) * ( l * ( 1.0 - m * 0.34 ) + rip ) - d ) / uAspect;
  }
  return o;
}

vec3 flare( vec2 uv ) {
  if ( uSun.z <= 0.0 ) return vec3( 0.0 );
  float vis = texture2D( tSunVis, vec2( 0.5 ) ).r * uSun.z;
  if ( vis <= 0.001 ) return vec3( 0.0 );
  vec2 axis = vec2( 0.5 ) - uSun.xy;
  vec3 f = vec3( 0.0 );
  vec2 q; float d;
  q = ( uv - ( uSun.xy + axis * 0.45 ) ) * uAspect; d = length( q ); f += vec3( 0.9, 0.6, 0.3 ) * smoothstep( 0.07, 0.0, d ) * 0.5;
  q = ( uv - ( uSun.xy + axis * 0.95 ) ) * uAspect; d = length( q ); f += vec3( 0.3, 0.7, 1.0 ) * smoothstep( 0.11, 0.02, d ) * 0.35;
  q = ( uv - ( uSun.xy + axis * 1.45 ) ) * uAspect; d = length( q ); f += vec3( 0.6, 1.0, 0.5 ) * smoothstep( 0.16, 0.05, d ) * 0.22;
  q = ( uv - ( uSun.xy + axis * 1.9 ) ) * uAspect; d = length( q ); f += vec3( 1.0, 0.5, 0.7 ) * smoothstep( 0.05, 0.0, d ) * 0.4;
  q = ( uv - uSun.xy ) * uAspect; d = length( q );
  f += uFlareColor * smoothstep( 0.02, 0.0, abs( d - 0.32 ) ) * 0.06;
  f += vec3( 0.5, 0.7, 1.0 ) * exp( - abs( q.y ) * 90.0 ) * exp( - abs( q.x ) * 2.4 ) * 0.5;
  return f * vis;
}
// 光球炸开时的一道横向光条（蓝色的变形宽银幕镜头光晕）：中间一道白热的细芯 + 外面一层蓝色柔光；挡在光球前面的景物把它遮住
vec3 flashBar( vec2 uv, vec4 fl, float z ) {
  if ( fl.z <= 0.0 ) return vec3( 0.0 );
  float vis = smoothstep( z - 0.5, z + 0.5, linDepth( texture2D( tDepth, uv ).x ) );
  vec2 q = ( uv - fl.xy ) * uAspect;
  float tx = abs( q.x ) / fl.w; // 沿光条方向走了多远（0 = 中心）
  float bar = exp( - abs( q.y ) * ( 42.0 + 46.0 * tx ) ) * exp( - tx ); // 越往两端越细
  float core = exp( - abs( q.y ) * 300.0 ) * exp( - tx * 2.5 );
  float hot = exp( - dot( q, q ) * 260.0 ); // 中心一小团白热的亮点
  float haze = exp( - abs( q.y ) * 9.0 ) * exp( - tx * 1.7 ) * 0.22; // 最外面一层很淡的柔光
  return ( vec3( 0.1, 0.38, 1.0 ) * ( bar * 1.1 + haze ) + vec3( 0.62, 0.85, 1.0 ) * ( core * 1.4 + hot * 1.1 ) ) * fl.z * vis;
}
void main() {
  vec2 vo = voidOffset( vUv );
  float orbTint;
  vec2 oo = orbOffset( vUv, orbTint );
  // 采样点落在挡在泡前面的东西上（深度不到门槛）：不扭曲，免得把前景拖进泡里
  float thr = min( uOrbD[ 0 ].x, uOrbD[ 1 ].x );
  oo *= smoothstep( thr - 0.3, thr + 0.3, linDepth( texture2D( tDepth, vUv + oo ).x ) );
  vec2 uv = vUv + shockOffset( vUv ) + vo + oo;
  vec2 p = uv - 0.5;
  vec2 ca = p * dot( p, p ) * uGrade.w + vo * 0.09 + oo * 0.06; // 越靠近奇点 / 能量泡，彩色镶边越宽
  vec3 c;
  c.r = texture2D( tColor, uv + ca ).r;
  c.g = texture2D( tColor, uv ).g;
  c.b = texture2D( tColor, uv - ca ).b;
  // 小光球周围被扭曲的那一圈空间染上一层蓝（越靠近光球越深）：扭曲不只是位移，看得见「空间被压进去」
  c = mix( c, c * vec3( 0.38, 0.52, 1.0 ) + vec3( 0.006, 0.02, 0.1 ), clamp( orbTint, 0.0, 1.0 ) );
  // 景深：混入算好的模糊图（半分辨率；开了地图外模糊时是四分之一分辨率的第二级）；清晰的地方（弥散圆不到 0.5 像素）仍然用原图
  float blurK = 0.0;
  if ( uLens.w > 0.0 ) {
    vec4 df = texture2D( tDof, uv );
    float dz = texture2D( tDepth, uv ).x;
    float dk = max( max( cocDepth( dz ), cocOut( uv, dz ) ), df.a );
    blurK = smoothstep( 0.04, 0.22, dk );
    c = mix( c, df.rgb, blurK );
  }
  vec3 vol = texture2D( tVol, uv ).rgb;
  vec3 bl = texture2D( tBloom, uv ).rgb * uBloomNorm;
  c += vol;
  c = mix( c, bl, uGrade.y );
  c += flashBar( vUv, uFlash[ 0 ], uFlashZ.x ) + flashBar( vUv, uFlash[ 1 ], uFlashZ.y );
  c += flare( uv ) * uLens.z;
  if ( uDebug > 0.5 ) {
    if ( uDebug < 1.5 ) c = vol * 4.0;
    else if ( uDebug < 2.5 ) c = bl;
    else c = vec3( fract( linDepth( texture2D( tDepth, uv ).x ) * 0.1 ) );
    gl_FragColor = vec4( pow( c / ( 1.0 + c ), vec3( 0.4545 ) ), 1.0 );
    return;
  }
  // 锐化：四个邻域的拉普拉斯高频（显示空间），抵消多重采样与半分辨率遮蔽带来的柔化。
  // 邻域取的是没经过景深的原图，所以模糊的地方要按模糊程度关掉，否则原图的细节会反相叠在模糊图上
  vec3 d = toDisplay( c );
  vec3 nb = toDisplay( texture2D( tColor, uv + vec2( uTexel.x, 0.0 ) ).rgb + vol ) + toDisplay( texture2D( tColor, uv - vec2( uTexel.x, 0.0 ) ).rgb + vol )
    + toDisplay( texture2D( tColor, uv + vec2( 0.0, uTexel.y ) ).rgb + vol ) + toDisplay( texture2D( tColor, uv - vec2( 0.0, uTexel.y ) ).rgb + vol );
  d = clamp( d + ( d - nb * 0.25 ) * uGrade.z * ( 1.0 - blurK ), 0.0, 1.0 );
  // 对比：往 smoothstep 曲线靠拢，中间调拉开、黑白场不动
  d = mix( d, d * d * ( 3.0 - 2.0 * d ), uLook.x );
  float l = dot( d, vec3( 0.2126, 0.7152, 0.0722 ) );
  // 饱和：已经很鲜艳的颜色（草地、泳池）少提一点，避免荧光感
  float cS = max( d.r, max( d.g, d.b ) ) - min( d.r, min( d.g, d.b ) );
  d = mix( vec3( l ), d, mix( uLook.y, uLook.y * uLook.z, smoothstep( 0.35, 0.75, cS ) ) );
  // 冷暖分离：亮部加红减蓝，暗部反之
  d += uLook.w * ( l - 0.5 ) * vec3( 1.0, 0.3, -1.0 );
  vec2 vp = ( vUv - 0.5 ) * vec2( 1.0, 0.85 );
  d *= mix( 1.0 - uLens.x, 1.0, smoothstep( 0.86, 0.3, length( vp ) ) );
  // 胶片颗粒（暗部更明显）+ 抖动（消除天空渐变的色带）
  float n = hash12( gl_FragCoord.xy + fract( uTime ) * 311.0 ) - 0.5;
  d += n * ( uLens.y * ( 1.0 - l * 0.6 ) + 1.0 / 255.0 );
  gl_FragColor = vec4( d, 1.0 );
}`;

const _sun = new THREE.Vector3(), _v = new THREE.Vector3();
const smooth01 = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };
const mkMat = (fragmentShader, uniforms, extra = {}) => new THREE.ShaderMaterial(Object.assign({
  vertexShader: VS, fragmentShader, uniforms, depthTest: false, depthWrite: false,
}, extra));
const hfTarget = (w, h) => new THREE.WebGLRenderTarget(Math.max(1, w), Math.max(1, h), {
  type: THREE.HalfFloatType, depthBuffer: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, generateMipmaps: false,
});

/** 电影感合成：体积光 + 泛光 + 光晕 + 景深 + 折射 + 色调映射与调色。作为管线的最后一个通道，直接画到屏幕 */
class CinemaPass extends Pass {
  constructor(renderer, camera, ao, sunDepth, quality, cloud, cloudCube) {
    super();
    this.camera = camera;
    this.ao = ao;
    this.sunDepth = sunDepth;
    this.time = 0;
    this.fsQuad = new FullScreenQuad(null);
    this.volA = hfTarget(1, 1);
    this.volB = hfTarget(1, 1);
    this.dofRT = hfTarget(1, 1);
    this.dofRT2 = hfTarget(1, 1); // 景深第二级（四分之一分辨率）
    this.bloom = [];
    this.sunVis = new THREE.WebGLRenderTarget(4, 4, { depthBuffer: false });
    this.volOn = true;
    this.levels = 6;
    this.shocks = []; // { pos: 世界坐标, t, dur, strength, reach }
    this.voids = [null, null]; // 奇点透镜：{ pos: 世界坐标, r: 扭曲半径（米）, k: 强度 0~1 }
    this.orbs = [null, null]; // 能量泡透镜：{ pos: 世界坐标, r: 扭曲半径（米）, k: 强度 0~1, near: 离镜头太近时先不扭曲, hole: 光球半径与透镜半径之比（这一圈以内不扭曲） }
    this.flashes = [null, null]; // 横向光条：{ pos: 世界坐标, k: 强度, len: 半长（以画面高度为单位） }
    // amount / focus：按深度的景深。outside：地图外区域的模糊强度（0 = 关，截图模式用）；margin：边界往外留的余量（把树篱算进地图内，米）；
    // feather：模糊从边界外逐渐加深的宽度（米）——树篱外沿只是略虚，越远越糊，到这个距离才达到最强（太短会像一圈生硬的色带）；
    // radius：最强时第二级的弥散圆半径（占画面高度的比例，与分辨率无关）
    this.dof = { amount: 0, focus: 12, outside: 0, margin: 1.6, feather: 60, radius: 0.06, bounds: null };
    this.aoColor = null; // 乘好遮蔽的场景颜色（半浮点、非 MSAA）；为 null 时直接用合成器的读缓冲

    const cam = { uProjInv: { value: camera.projectionMatrixInverse }, uCamWorld: { value: camera.matrixWorld }, uCamPos: { value: new THREE.Vector3() }, uNearFar: { value: new THREE.Vector2(camera.near, camera.far) },
      uRay0: { value: new THREE.Vector3() }, uRayX: { value: new THREE.Vector3() }, uRayY: { value: new THREE.Vector3() } };
    this.camU = cam;
    this.volMat = mkMat(VOL_FS, Object.assign({
      tDepth: { value: null }, tSunDepth: { value: sunDepth.texture }, tNoise: { value: makeNoise3D() },
      uSunVP: { value: sunDepth.matrix }, uSunDir: { value: sunDepth.dir }, uSunColor: { value: sunDepth.color }, uTime: { value: 0 },
      uVol: { value: new THREE.Vector4(0.022, 0.11, 60, 1.15) }, uPhase: { value: new THREE.Vector3(0.35, 0.22, 0) },
      // 云影：直接共用地面云影的那组 uniform（同一张图、同一个随风飘动的偏移）
      tCloud: { value: cloud ? cloud.uCloudMap.value : null }, uCloudSun: cloud ? cloud.uCloudSun : { value: new THREE.Vector2() },
      uCloudScale: cloud ? cloud.uCloudScale : { value: 1 }, uCloudOff: cloud ? cloud.uCloudOff : { value: new THREE.Vector2() },
      uCloudAmt: cloud ? cloud.uCloudAmt : { value: 0 },
      uCloudK: { value: new THREE.Vector2(sunDepth.dir.x / sunDepth.dir.y, sunDepth.dir.z / sunDepth.dir.y) },
      uWx: { value: new THREE.Vector4(0, 24, 1.0, 0) },
    }, cam), { defines: { VOL_STEPS: 20, CLOUD_EVERY: 5 } }); // 步数要能被 CLOUD_EVERY 整除（20 / 5、30 / 5）
    this.volBlurMat = mkMat(VOLBLUR_FS, Object.assign({ tVol: { value: null }, tDepth: { value: null }, uTexel: { value: new THREE.Vector2() } }, cam));
    this.downMat = mkMat(DOWN_FS, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uKaris: { value: 0 } });
    this.upMat = mkMat(UP_FS, { tSrc: { value: null }, uTexel: { value: new THREE.Vector2() }, uGain: { value: 1 } }, { blending: THREE.AdditiveBlending, transparent: true });
    this.sunVisMat = mkMat(SUNVIS_FS, { tDepth: { value: null }, uSun: { value: new THREE.Vector2() }, uCloudCube: { value: cloudCube || null }, uSunDirW: { value: sunDepth.dir }, uCloudOn: { value: cloudCube ? 1 : 0 } });
    this.finalMat = mkMat(FINAL_FS, Object.assign({
      tColor: { value: null }, tVol: { value: null }, tBloom: { value: null }, tDepth: { value: null }, tSunVis: { value: this.sunVis.texture }, tDof: { value: this.dofRT.texture },
      uTexel: { value: new THREE.Vector2() }, uAspect: { value: new THREE.Vector2(1, 1) }, uTime: { value: 0 }, uBloomNorm: { value: 1 },
      uGrade: { value: new THREE.Vector4(1.0, 0.07, 0.3, 0.0022) },
      uLook: { value: new THREE.Vector4(0.3, 1.06, 0.8, 0.045) },
      uLens: { value: new THREE.Vector4(0.22, 0.022, 0.5, 0) },
      uDof: { value: new THREE.Vector4(12, 1, 0, 0) }, uMapB: { value: new THREE.Vector4() },
      uSun: { value: new THREE.Vector3(0.5, 0.5, 0) }, uFlareColor: { value: sunDepth.color },
      uShock: { value: [new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4(), new THREE.Vector4()] },
      uVoid: { value: [new THREE.Vector4(), new THREE.Vector4()] },
      uOrb: { value: [new THREE.Vector4(), new THREE.Vector4()] }, uOrbD: { value: [new THREE.Vector4(1e6, 0, 0, 0), new THREE.Vector4(1e6, 0, 0, 0)] },
      uFlash: { value: [new THREE.Vector4(), new THREE.Vector4()] }, uFlashZ: { value: new THREE.Vector2() },
      uDebug: { value: 0 },
    }, cam));
    this.dofMat = mkMat(DOF_FS, Object.assign({
      tColor: { value: null }, tDepth: { value: null }, uTexel: { value: new THREE.Vector2() }, uRadius: { value: 5 }, uDof: this.finalMat.uniforms.uDof, uMapB: this.finalMat.uniforms.uMapB,
    }, cam), { defines: { DOF_RAD: '0.6' } });
    this.dof2Mat = mkMat(DOF2_FS, {
      tColor: { value: null }, uTexel: { value: new THREE.Vector2() }, uRadius: { value: 5 },
    }, { defines: { DOF2_RAD: '1.5' } });
    this.uniforms = this.finalMat.uniforms;
    this.setQuality(quality);
  }

  setQuality(q) {
    const ultra = q === 'ultra';
    this.volMat.defines.VOL_STEPS = ultra ? 24 : 20; // 30 步与 24 步实测没有像素差超过 8 级（体积光本来就是半分辨率再模糊）
    this.volMat.needsUpdate = true;
    this.dofMat.defines.DOF_RAD = ultra ? '0.5' : '0.6';
    this.dofMat.needsUpdate = true;
    this.levels = ultra ? 7 : 6;
    if (this.w) this.setSize(this.w, this.h);
  }

  setSize(w, h) {
    this.w = w; this.h = h;
    this.volA.setSize(Math.max(1, Math.round(w * 0.5)), Math.max(1, Math.round(h * 0.5)));
    this.volB.setSize(this.volA.width, this.volA.height);
    this.volBlurMat.uniforms.uTexel.value.set(1 / this.volA.width, 1 / this.volA.height);
    this.dofRT.setSize(Math.max(1, Math.round(w * 0.5)), Math.max(1, Math.round(h * 0.5)));
    this.dofMat.uniforms.uTexel.value.set(1 / this.dofRT.width, 1 / this.dofRT.height);
    this.dofRT2.setSize(Math.max(1, Math.round(w * 0.25)), Math.max(1, Math.round(h * 0.25)));
    this.dof2Mat.uniforms.uTexel.value.set(1 / this.dofRT2.width, 1 / this.dofRT2.height);
    for (let i = 0; i < this.bloom.length; i++) this.bloom[i].dispose();
    this.bloom = [];
    let bw = w, bh = h;
    for (let i = 0; i < this.levels; i++) {
      bw = Math.max(2, Math.round(bw * 0.5)); bh = Math.max(2, Math.round(bh * 0.5));
      this.bloom.push(hfTarget(bw, bh));
      if (bw <= 4 || bh <= 4) break;
    }
    this.finalMat.uniforms.uTexel.value.set(1 / Math.max(1, w), 1 / Math.max(1, h));
    this.finalMat.uniforms.uAspect.value.set(w / Math.max(1, h), 1);
    this.finalMat.uniforms.uBloomNorm.value = 1 / this.bloom.length;
  }

  /** 在世界坐标 pos 处加一圈冲击波折射（爆炸、震地）。strength 约 0.01~0.03；reach 是这圈折射最终扩到多大（以画面高度为单位，默认 0.5） */
  addShock(pos, strength = 0.02, dur = 0.55, reach = 0.5) {
    if (this.shocks.length >= 4) this.shocks.shift();
    this.shocks.push({ pos: pos.clone(), t: 0, dur, strength, reach });
  }
  /** 奇点透镜：i 号槽位（0~1）。pos 为世界坐标，r 为扭曲半径（米），k 为强度 0~1；pos 为空则关闭 */
  setVoid(i, pos, r = 0, k = 0) { this.voids[i] = pos ? { pos: pos.clone(), r, k } : null; }
  /** 能量泡透镜：i 号槽位（0~1）。pos 为世界坐标，r 为扭曲半径（米），k 为强度 0~1；near 为真时离镜头太近就先不扭曲；hole 为光球半径与透镜半径之比（这一圈以内不扭曲）；pos 为空则关闭 */
  setOrb(i, pos, r = 0, k = 0, near = false, hole = 0, tint = 0, film = 0) { this.orbs[i] = pos ? { pos: pos.clone(), r, k, near, hole, tint, film } : null; }
  /** 横向光条：i 号槽位（0~1）。pos 为世界坐标，k 为强度 0~1，len 为半长（以画面高度为单位）；pos 为空则关闭 */
  setFlash(i, pos, k = 0, len = 0.3) { this.flashes[i] = pos ? { pos: pos.clone(), k, len } : null; }

  render(renderer, writeBuffer, readBuffer, dt = 0) {
    const cam = this.camera, q = this.fsQuad;
    this.time += dt;
    cam.updateMatrixWorld();
    const src = this.aoColor ? this.aoColor.texture : readBuffer.texture; // 场景颜色（已乘遮蔽）
    const camPos = this.camU.uCamPos.value.setFromMatrixPosition(cam.matrixWorld);
    // 屏幕 uv → 视线方向（世界空间，沿视轴为 1）：景深用它由深度反推世界坐标，判断像素是不是落在地图外。
    // applyMatrix4 把向量当点算（会加上平移），所以变换完要减掉相机位置
    const pe = cam.projectionMatrix.elements, tx = 1 / pe[0], ty = 1 / pe[5];
    this.camU.uRay0.value.set(-tx, -ty, -1).applyMatrix4(cam.matrixWorld).sub(camPos);
    this.camU.uRayX.value.set(2 * tx, 0, 0).applyMatrix4(cam.matrixWorld).sub(camPos);
    this.camU.uRayY.value.set(0, 2 * ty, 0).applyMatrix4(cam.matrixWorld).sub(camPos);
    this.camU.uNearFar.value.set(cam.near, cam.far);
    const depth = this.ao.depthTexture;
    // 体积光
    if (this.volOn) {
      const u = this.volMat.uniforms;
      u.tDepth.value = depth;
      u.uTime.value = this.time;
      q.material = this.volMat;
      renderer.setRenderTarget(this.volA); q.render(renderer);
      const b = this.volBlurMat.uniforms;
      b.tVol.value = this.volA.texture; b.tDepth.value = depth;
      q.material = this.volBlurMat;
      renderer.setRenderTarget(this.volB); q.render(renderer);
    }
    // 太阳的屏幕位置与可见度（镜头光晕）
    const sd = this.sunDepth.dir, su = this.finalMat.uniforms.uSun.value;
    _sun.copy(sd).transformDirection(cam.matrixWorldInverse);
    let k = 0;
    if (_sun.z < -0.05) {
      const e = cam.projectionMatrix.elements;
      const sx = _sun.x / -_sun.z / e[0], sy = _sun.y / -_sun.z / e[5];
      su.set(sx * 0.5 + 0.5, sy * 0.5 + 0.5, 1 - smooth01(1.0, 1.6, Math.max(Math.abs(sx), Math.abs(sy))));
      k = su.z;
      if (k > 0.001) {
        const v = this.sunVisMat.uniforms;
        v.tDepth.value = depth; v.uSun.value.set(su.x, su.y);
        q.material = this.sunVisMat;
        renderer.setRenderTarget(this.sunVis); q.render(renderer);
      }
    } else su.set(0.5, 0.5, 0);
    // 泛光：降采样链 + 升采样链
    let sw = this.w, sh = this.h;
    for (let i = 0; i < this.bloom.length; i++) {
      const u = this.downMat.uniforms;
      u.tSrc.value = i === 0 ? src : this.bloom[i - 1].texture;
      u.uTexel.value.set(1 / sw, 1 / sh);
      u.uKaris.value = i === 0 ? 1 : 0;
      q.material = this.downMat;
      renderer.setRenderTarget(this.bloom[i]); q.render(renderer);
      sw = this.bloom[i].width; sh = this.bloom[i].height;
    }
    for (let i = this.bloom.length - 2; i >= 0; i--) {
      const u = this.upMat.uniforms, s = this.bloom[i + 1];
      u.tSrc.value = s.texture; u.uTexel.value.set(1 / s.width, 1 / s.height);
      q.material = this.upMat;
      renderer.setRenderTarget(this.bloom[i]); q.render(renderer);
    }
    // 冲击波：投影到屏幕，半径随时间扩大、强度衰减
    const shocks = this.finalMat.uniforms.uShock.value;
    for (let i = 0; i < 4; i++) {
      const s = this.shocks[i];
      if (!s) { shocks[i].set(0, 0, 0, 0); continue; }
      s.t += dt;
      const kk = s.t / s.dur;
      if (kk >= 1) { shocks[i].set(0, 0, 0, 0); continue; }
      _v.copy(s.pos).project(cam);
      const behind = _v.z > 1;
      shocks[i].set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5, 0.04 + s.reach * (1 - (1 - kk) * (1 - kk)), behind ? 0 : s.strength * (1 - kk));
    }
    this.shocks = this.shocks.filter((s) => s.t < s.dur);
    // 奇点透镜：投影到屏幕，扭曲半径按「米 → 画面高度」换算
    const voids = this.finalMat.uniforms.uVoid.value, tanH = Math.tan(cam.fov * Math.PI / 360);
    for (let i = 0; i < 2; i++) {
      const s = this.voids[i];
      if (!s || s.k <= 0.001) { voids[i].set(0, 0, 0, 0); continue; }
      _v.copy(s.pos).project(cam);
      if (_v.z > 1) { voids[i].set(0, 0, 0, 0); continue; } // 在镜头背后
      const d = Math.max(0.5, cam.position.distanceTo(s.pos));
      voids[i].set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5, Math.min(0.45, s.r / (2 * d * tanH)), s.k);
    }
    // 能量泡透镜：投影到屏幕；镜头在泡里（离泡心不到泡的半径）时淡出——人已经在泡里，眼前没有泡壁可扭曲
    const orbs = this.finalMat.uniforms.uOrb.value, orbD = this.finalMat.uniforms.uOrbD.value;
    for (let i = 0; i < 2; i++) {
      const s = this.orbs[i];
      if (!s || s.k <= 0.001) { orbs[i].set(0, 0, 0, 0); orbD[i].set(1e6, 0, 0, 0); continue; }
      _v.copy(s.pos).applyMatrix4(cam.matrixWorldInverse);
      const zv = -_v.z;
      if (zv < 0.3) { orbs[i].set(0, 0, 0, 0); orbD[i].set(1e6, 0, 0, 0); continue; } // 在镜头背后
      _v.applyMatrix4(cam.projectionMatrix);
      const d = Math.max(0.5, cam.position.distanceTo(s.pos));
      const k = s.k * smooth01(0.35 * s.r, 1.05 * s.r, d) * (s.near ? smooth01(2.5, 6, d) : 1);
      if (k <= 0.001) { orbs[i].set(0, 0, 0, 0); orbD[i].set(1e6, 0, 0, 0); continue; }
      orbs[i].set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5, Math.min(0.45, s.r / (2 * Math.max(zv, 0.5) * tanH)), k);
      orbD[i].set(Math.max(0.3, zv - 0.35 * s.r), s.hole > 0 ? (s.hole * s.r * 1.06) / (2 * Math.max(zv, 0.5) * tanH) : 0, s.tint || 0, s.film || 0); // y：小光球自身的屏幕半径，z：周围空间的蓝色染色强度，w：蓝色滤镜强度
    }

    // 横向光条（光球炸开）：投影到屏幕；贴脸或在镜头背后的不画
    const fl = this.finalMat.uniforms.uFlash.value, flZ = this.finalMat.uniforms.uFlashZ.value;
    for (let i = 0; i < 2; i++) {
      const s = this.flashes[i];
      fl[i].set(0, 0, 0, 0);
      if (!s || s.k <= 0.001) continue;
      _v.copy(s.pos).applyMatrix4(cam.matrixWorldInverse);
      const zv = -_v.z;
      if (zv < 0.5) continue;
      _v.applyMatrix4(cam.projectionMatrix);
      fl[i].set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5, s.k * smooth01(1.0, 3.0, zv), s.len);
      if (i === 0) flZ.x = zv; else flZ.y = zv;
    }

    // 最终合成
    const f = this.finalMat.uniforms;
    f.tColor.value = src; f.tVol.value = this.volB.texture; f.tBloom.value = this.bloom[0].texture; f.tDepth.value = depth;
    f.uTime.value = this.time;
    // 景深：按深度的景深（对局里的观战 / 阵亡镜头）与地图外区域的模糊（截图模式）共用这两级
    const d = this.dof, b = d.bounds;
    const outOn = d.outside > 0.001 && !!b;
    const dofOn = d.amount > 0.001 || outOn;
    f.uDof.value.set(d.focus, d.amount, outOn ? d.outside : 0, d.feather);
    if (outOn) f.uMapB.value.set(b.minX - d.margin, b.minZ - d.margin, b.maxX + d.margin, b.maxZ + d.margin);
    f.uLens.value.w = dofOn ? Math.min(16, Math.max(4, this.h / 72)) : 0;
    f.tDof.value = this.dofRT.texture;
    if (dofOn) {
      const u = this.dofMat.uniforms;
      u.tColor.value = src; u.tDepth.value = depth; u.uRadius.value = f.uLens.value.w * 0.5;
      q.material = this.dofMat;
      renderer.setRenderTarget(this.dofRT); q.render(renderer);
      if (outOn) { // 第二级只在地图外模糊开启时渲染：对局里的景深与开销不变
        const u2 = this.dof2Mat.uniforms;
        u2.tColor.value = this.dofRT.texture; u2.uRadius.value = Math.max(1, d.radius * this.h / 4);
        q.material = this.dof2Mat;
        renderer.setRenderTarget(this.dofRT2); q.render(renderer);
        f.tDof.value = this.dofRT2.texture;
      }
    }
    q.material = this.finalMat;
    renderer.setRenderTarget(this.renderToScreen ? null : writeBuffer);
    q.render(renderer);
  }

  dispose() {
    this.volA.dispose(); this.volB.dispose(); this.dofRT.dispose(); this.dofRT2.dispose(); this.sunVis.dispose();
    for (const b of this.bloom) b.dispose();
    this.volMat.dispose(); this.volBlurMat.dispose(); this.downMat.dispose(); this.upMat.dispose(); this.sunVisMat.dispose(); this.finalMat.dispose(); this.dofMat.dispose(); this.dof2Mat.dispose();
    this.fsQuad.dispose();
  }
}

/** 可平铺的 3D 值噪声（32³），体积光的密度扰动用 */
function makeNoise3D() {
  const N = 32, d = new Uint8Array(N * N * N);
  let s = 20240607;
  for (let i = 0; i < d.length; i++) { s = (s * 1664525 + 1013904223) >>> 0; d[i] = s >>> 24; }
  const t = new THREE.Data3DTexture(d, N, N, N);
  t.format = THREE.RedFormat; t.type = THREE.UnsignedByteType;
  t.minFilter = t.magFilter = THREE.LinearFilter;
  t.wrapS = t.wrapT = t.wrapR = THREE.RepeatWrapping;
  t.unpackAlignment = 1; t.needsUpdate = true;
  return t;
}

/**
 * 加载时烘焙一张太阳方向的静态深度图：只渲染会投影的不透明静态物体（树冠、房子、篱笆、凉亭……）。
 * 体积光步进时查它，动态角色不参与（他们的表面阴影仍由级联阴影贴图负责）。
 */
function bakeSunDepth(renderer, scene, staticRoot, sunDir, sunColor) {
  const SIZE = 2048;
  const rt = new THREE.WebGLRenderTarget(SIZE, SIZE, { depthBuffer: true });
  rt.depthTexture = new THREE.DepthTexture(SIZE, SIZE, THREE.UnsignedIntType);
  rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.NearestFilter;
  const cam = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 300);
  const center = new THREE.Vector3(0, 5, 0);
  cam.position.copy(center).addScaledVector(sunDir, 160);
  cam.up.set(0, 1, 0);
  cam.lookAt(center);
  cam.updateMatrixWorld();
  cam.matrixWorldInverse.copy(cam.matrixWorld).invert();
  // 用地图包围盒（含外围装饰树、屋顶高度）的 8 个角点求正交范围
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity, z0 = Infinity, z1 = -Infinity;
  for (const x of [-56, 56]) for (const y of [-1.5, 17]) for (const z of [-44, 44]) {
    _v.set(x, y, z).applyMatrix4(cam.matrixWorldInverse);
    x0 = Math.min(x0, _v.x); x1 = Math.max(x1, _v.x); y0 = Math.min(y0, _v.y); y1 = Math.max(y1, _v.y); z0 = Math.min(z0, _v.z); z1 = Math.max(z1, _v.z);
  }
  cam.left = x0; cam.right = x1; cam.bottom = y0; cam.top = y1; cam.near = Math.max(0.1, -z1 - 2); cam.far = -z0 + 2;
  cam.updateProjectionMatrix();
  const hidden = [];
  for (const c of scene.children) if (c !== staticRoot && c.visible) { c.visible = false; hidden.push(c); }
  const visit = (o) => {
    if (o.isMesh || o.isPoints || o.isLine || o.isSprite) {
      const ms = Array.isArray(o.material) ? o.material : [o.material];
      const opaque = ms.every((m) => m && !m.transparent && !(m.alphaTest > 0) && m.depthWrite !== false);
      if (!o.castShadow || !opaque || o.userData.noAO) { if (o.visible) { o.visible = false; hidden.push(o); } }
      return;
    }
    for (const c of o.children) visit(c);
  };
  visit(staticRoot);
  const prevRT = renderer.getRenderTarget(), prevOverride = scene.overrideMaterial;
  const prevAuto = renderer.shadowMap.autoUpdate, prevNeeds = renderer.shadowMap.needsUpdate;
  const depthMat = new THREE.MeshBasicMaterial({ colorWrite: false, side: THREE.DoubleSide });
  renderer.shadowMap.autoUpdate = false; renderer.shadowMap.needsUpdate = false;
  scene.overrideMaterial = depthMat;
  renderer.setRenderTarget(rt);
  renderer.clear();
  renderer.render(scene, cam);
  renderer.setRenderTarget(prevRT);
  scene.overrideMaterial = prevOverride;
  renderer.shadowMap.autoUpdate = prevAuto; renderer.shadowMap.needsUpdate = prevNeeds;
  for (const o of hidden) o.visible = true;
  depthMat.dispose();
  return {
    texture: rt.depthTexture,
    matrix: new THREE.Matrix4().multiplyMatrices(cam.projectionMatrix, cam.matrixWorldInverse),
    dir: sunDir.clone().normalize(),
    color: sunColor.clone(),
    dispose() { rt.dispose(); },
  };
}

// 场景颜色 × 遮蔽。GTAOPass 自带的做法是「先整帧拷贝到 4×MSAA 缓冲、再用混合乘遮蔽」：
// 两次写 MSAA 缓冲外加一次 MSAA 解析。这里改成一次非 MSAA 的乘法通道，结果逐像素相同，
// 省掉 MSAA 缓冲的写入与解析。遮蔽贴图是半分辨率的，按屏幕坐标双线性采样，与原做法一致。
const APPLY_FS = `
uniform sampler2D tColor; uniform sampler2D tAo; uniform float uIntensity;
uniform vec4 uOrb[ 2 ]; // 小光球：屏幕位置 xy、屏幕半径（以画面高度为单位，0 = 没有）
uniform vec2 uAspect;
varying vec2 vUv;
void main() {
  vec4 c = texture2D( tColor, vUv );
  vec4 a = texture2D( tAo, vUv );
  // 小光球自己发光的像素不乘遮蔽：遮蔽贴图是按它背后的景物算的，乘上来会变成一块块脏斑
  float k = uIntensity;
  for ( int i = 0; i < 2; i ++ ) {
    vec4 s = uOrb[ i ];
    if ( s.z <= 0.0 ) continue;
    k *= smoothstep( 0.9, 1.08, length( ( vUv - s.xy ) * uAspect ) / s.z );
  }
  gl_FragColor = vec4( c.rgb * mix( vec3( 1.0 ), a.rgb, k ), c.a * mix( 1.0, a.a, k ) );
}`;

class AoApplyPass extends Pass {
  constructor(ao) {
    super();
    this.ao = ao;
    this.needsSwap = false; // 结果留在自己的 target 里，下游通道通过 PostFX.cinema.aoColor 读取
    this.target = hfTarget(1, 1);
    this.material = mkMat(APPLY_FS, { tColor: { value: null }, tAo: { value: null }, uIntensity: { value: 1 }, uOrb: { value: [new THREE.Vector4(), new THREE.Vector4()] }, uAspect: { value: new THREE.Vector2(1, 1) } });
    this.fsQuad = new FullScreenQuad(this.material);
  }

  setSize(w, h) { this.target.setSize(Math.max(1, Math.round(w)), Math.max(1, Math.round(h))); }

  render(renderer, writeBuffer, readBuffer) {
    const u = this.material.uniforms;
    u.tColor.value = readBuffer.texture;
    u.tAo.value = this.ao.gtaoMap;
    u.uIntensity.value = this.ao.blendIntensity;
    u.uAspect.value.set(readBuffer.width / Math.max(1, readBuffer.height), 1);
    // 小光球在屏幕上的位置和半径（和能量泡透镜同一份数据）：这一圈以内不乘遮蔽
    const cam = this.ao.camera, orbs = this.cinema ? this.cinema.orbs : null;
    for (let i = 0; i < 2; i++) {
      const s = orbs && orbs[i];
      let r = 0;
      if (s && s.hole > 0 && s.k > 0.001) {
        _v.copy(s.pos).applyMatrix4(cam.matrixWorldInverse);
        const zv = -_v.z;
        if (zv > 0.3) {
          _v.applyMatrix4(cam.projectionMatrix);
          const R = s.hole * s.r * 1.06; // 略放大一点：近处透视会把轮廓撑大
          if (zv > R) r = R / (2 * zv * Math.tan(cam.fov * Math.PI / 360));
          u.uOrb.value[i].set(_v.x * 0.5 + 0.5, _v.y * 0.5 + 0.5, r, 0);
          continue;
        }
      }
      u.uOrb.value[i].set(0, 0, 0, 0);
    }
    renderer.setRenderTarget(this.target);
    this.fsQuad.render(renderer);
  }

  dispose() { this.target.dispose(); this.material.dispose(); this.fsQuad.dispose(); }
}

/** 夜晚的体积光颜色：比白天暗得多、偏蓝（月光） */
const MOON_SHAFT = new THREE.Color(0.10, 0.14, 0.26);

export class PostFX {
  constructor(renderer, opts) {
    const { scene, camera, quality = 'high' } = opts;
    this.renderer = renderer;
    this.scene = scene;
    this.camera = camera;
    this.enabled = true;

    const size = renderer.getDrawingBufferSize(new THREE.Vector2());
    // 半浮点 + MSAA 的离屏缓冲：保留 HDR 高光，同时保持几何边缘抗锯齿（采样数由设置决定，默认关）
    const msaa = [0, 2, 4].includes(+opts.msaa) ? +opts.msaa : 2;
    this.msaa = msaa;
    const rt = new THREE.WebGLRenderTarget(Math.max(1, size.x), Math.max(1, size.y), { type: THREE.HalfFloatType, samples: msaa, stencilBuffer: true }); // 模板缓冲：击杀者轮廓只画最外面一圈
    this.composer = new EffectComposer(renderer, rt);
    this.renderPass = new RenderPass(scene, camera);

    // 环境光遮蔽：半分辨率计算 + 泊松降噪，物体交接处、墙角、树荫下会自然变暗。
    // 默认采样 10 / 8：比 16 / 16 降噪之后看不出差别，但每帧少算近一半的遮蔽采样；「超高」画质用 12 / 12
    const ao = this.ao = new GTAOPass(scene, camera, Math.max(1, size.x), Math.max(1, size.y));
    // 遮蔽只算到这里为止（OUTPUT.Off）；乘到场景颜色上的那一步交给 AoApplyPass（一次非 MSAA 通道）
    ao.output = GTAOPass.OUTPUT.Off;
    ao.needsSwap = false;
    ao.blendIntensity = 1.0;
    ao.updateGtaoMaterial({ radius: 1.0, distanceExponent: 1.5, thickness: 1.2, scale: 1.15, samples: 10, distanceFallOff: 1, screenSpaceRadius: false });
    ao.updatePdMaterial({ lumaPhi: 10, depthPhi: 2, normalPhi: 3, radius: 5, rings: 2, samples: 8 });
    const aoSetSize = ao.setSize.bind(ao);
    ao.setSize = (w, h) => aoSetSize(Math.max(1, Math.round(w * 0.5)), Math.max(1, Math.round(h * 0.5)));
    // 深度/法线缓冲只应包含不透明物体：粒子、弹道、光环、玻璃、天空等一律排除，否则会在它们周围产生错误的遮蔽
    const baseHide = ao._overrideVisibility.bind(ao);
    ao._overrideVisibility = () => {
      baseHide();
      const cache = ao._visibilityCache;
      const hide = (o) => {
        const m = o.material;
        const skip = o.userData.noAO || o.isSprite || o.isPoints || o.isLine || (m && !Array.isArray(m) && (m.transparent || m.depthWrite === false));
        if (skip) { if (o.visible) { o.visible = false; cache.push(o); } return; }
        for (const c of o.children) hide(c);
      };
      for (const c of scene.children) hide(c);
    };

    this.sunDepth = bakeSunDepth(renderer, scene, opts.staticRoot || scene, opts.sunDir, opts.sunColor || new THREE.Color(1, 0.95, 0.86));
    this.daySunColor = this.sunDepth.color.clone();
    this.aoApply = new AoApplyPass(ao);
    this.aoPassOn = true;
    this.cinema = new CinemaPass(renderer, camera, ao, this.sunDepth, quality, opts.cloud || null, opts.cloudCube || null);
    this.aoApply.cinema = this.cinema; // 乘遮蔽时要避开小光球自己（见 AoApplyPass.render）
    this.composer.addPass(this.renderPass);
    this.composer.addPass(ao);
    this.composer.addPass(this.aoApply);
    this.composer.addPass(this.cinema);
    this.setSize(renderer.domElement.clientWidth || window.innerWidth, renderer.domElement.clientHeight || window.innerHeight, renderer.getPixelRatio());
    this.setQuality(quality);
  }

  /** 切换遮蔽的混合方式：true = 一次非 MSAA 乘法通道（默认）；false = GTAOPass 自带的「拷贝 + 混合」。A/B 测试用 */
  setAoApplyPass(on) {
    this.aoPassOn = !!on;
    this.ao.output = on ? GTAOPass.OUTPUT.Off : GTAOPass.OUTPUT.Default;
    this.ao.needsSwap = !on;
  }

  /** 抗锯齿（MSAA）采样数：0 = 关，2 / 4 = 采样数。改完要 dispose 一次，three 才会按新的采样数重建离屏缓冲 */
  setMsaa(n) {
    const s = [0, 2, 4].includes(+n) ? +n : 2;
    if (s === this.msaa) return;
    this.msaa = s;
    for (const rt of [this.composer.renderTarget1, this.composer.renderTarget2]) { rt.samples = s; rt.dispose(); }
  }

  /** 白天 / 夜晚：体积光与镜头光晕换成月光的颜色与强度（两者共用 sunDepth.color） */
  setNight(on) {
    this.sunDepth.color.copy(on ? MOON_SHAFT : this.daySunColor);
    this.cinema.finalMat.uniforms.uLens.value.z = on ? 0.1 : 0.5;
  }

  /** 遮蔽采样数：「超高」12 / 12，其余画质 10 / 8。16 / 16 与 12 / 12 实测只差 0.6% 的像素（差值超过 8 级），却要多花约 3% 的帧耗时 */
  setQuality(q) {
    const n = q === 'ultra' ? 12 : 10;
    if (n !== this.aoSamples) {
      this.aoSamples = n;
      this.ao.updateGtaoMaterial({ samples: n });
      this.ao.updatePdMaterial({ samples: n > 10 ? n : 8 });
    }
    this.cinema.setQuality(q);
  }

  setSize(w, h, pr) {
    this.composer.setPixelRatio(pr);
    this.composer.setSize(w, h);
  }

  /** 景深：amount 0 = 关；focus 是对焦距离（米） */
  setDof(amount, focus) { this.cinema.dof.amount = amount; if (focus !== undefined) this.cinema.dof.focus = focus; }
  /** 地图外区域的景深模糊：k = 强度 0~1（0 = 关）；bounds = 地图范围 { minX, maxX, minZ, maxZ }（只需给一次） */
  setOutsideBlur(k, bounds) { const d = this.cinema.dof; d.outside = k; if (bounds) d.bounds = bounds; }
  /** 冲击波折射 */
  addShock(pos, strength, dur, reach) { this.cinema.addShock(pos, strength, dur, reach); }
  /** 奇点透镜（i 号槽位）：pos 为世界坐标，r 为扭曲半径（米），k 为强度 0~1；pos 为空则关闭 */
  setVoid(i, pos, r, k) { this.cinema.setVoid(i, pos, r, k); }
  /** 能量泡透镜（i 号槽位）：pos 为世界坐标，r 为扭曲半径（米），k 为强度 0~1；near 为真时离镜头太近就先不扭曲；hole 为光球半径与透镜半径之比（这一圈以内不扭曲）；pos 为空则关闭 */
  setOrb(i, pos, r, k, near, hole, tint, film) { this.cinema.setOrb(i, pos, r, k, near, hole, tint, film); }
  /** 横向光条（i 号槽位）：pos 为世界坐标，k 为强度 0~1，len 为半长（以画面高度为单位）；pos 为空则关闭 */
  setFlash(i, pos, k, len) { this.cinema.setFlash(i, pos, k, len); }

  render(dt) {
    const on = this.aoPassOn && this.ao.enabled;
    this.aoApply.enabled = on;
    this.cinema.aoColor = on ? this.aoApply.target : null; // 关掉遮蔽时没有乘过遮蔽的颜色，直接用合成器的读缓冲
    this.composer.render(dt);
  }

  dispose() {
    this.ao.dispose();
    this.aoApply.dispose();
    this.cinema.dispose();
    this.sunDepth.dispose();
    this.composer.dispose();
  }
}