// 机甲的能量护盾：平时不显示；被打中时，在命中点附近亮起一片蜂窝状的淡蓝色护盾——命中点最亮，随后向外扩散并逐渐消失。
// 护盾是一个罩在机甲身体外面的椭球壳，挂在机甲模型的根节点上（跟着机甲一起移动、转向）。蜂窝图案固定在壳面上，
// 每一处命中只是把那一块点亮：这一片像从命中点鼓起来的一小片弧面（越靠边蜂窝格压得越密、左上方有一道高光），
// 范围从命中点向外扩开，边缘是一圈柔和的波前，扩到的地方才露出蜂窝，亮度随时间衰减到 0。
// 壳面不做深度测试：打在机甲背面（从镜头看去被身体挡住）的那一下，命中点也要看得见。
// 输出不做色彩空间转换（和胸口核心的光晕一样）：走后处理时渲染目标本来就是线性的，直出时加到屏幕上的也是这个值。
import * as THREE from 'three';

// 椭球：中心离脚底的高度、各轴半径（米）。比机甲的命中圆柱（半径 0.95、高 3.58）大一圈，头顶和脚下也各留出一点
const CENTER_Y = 2.25, RX = 1.75, RY = 2.45, RZ = 1.75;
const MAX_HITS = 12; // 同时最多保留几处命中（满了就顶掉最老的一处）
const LIFE = 0.6; // 一处命中从出现到散尽的秒数
const R0 = 0.32; // 刚打中时点亮多大一片（米，半径）
const SPEED = 2.4; // 点亮的范围向外扩的速度（米 / 秒）
const FADE = 0.25; // 护盾被打破后残留的护盾片淡出的秒数
const DOME = 1.25; // 弧面：点亮范围的半径 ÷ 鼓起来那个球冠的半径。1 = 半球（很鼓），越大越平
// 蜂窝：按经度 / 高度铺在壳面上。赤道一圈正好 CELLS 个格子（整数，绕一圈首尾相接、没有接缝），格子宽 CELL_W 米
const CELLS = 50, CELL_W = Math.PI * 2 * RX / CELLS;

const VS = `
uniform vec3 uRadii;
varying vec3 vPos;
varying vec3 vLocal;
varying vec3 vView;
varying vec3 vNx;
varying vec3 vNy;
varying vec3 vNz;
void main() {
  vLocal = position; // 单位球上的点
  vPos = position * uRadii; // 椭球面上的点（米，模型自身坐标）
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  vView = mv.xyz;
  vNx = normalMatrix[ 0 ]; vNy = normalMatrix[ 1 ]; vNz = normalMatrix[ 2 ]; // 法线矩阵的三列（整只壳是刚体，逐顶点不变）
  gl_Position = projectionMatrix * mv;
}`;

const FS = `
uniform float uTime, uK;
uniform vec3 uColor, uRadii;
uniform vec4 uHits[ MAX_HITS ];
varying vec3 vPos;
varying vec3 vLocal;
varying vec3 vView;
varying vec3 vNx;
varying vec3 vNy;
varying vec3 vNz;
const vec3 LIGHT = vec3( -0.4504, 0.6006, 0.6606 ); // 视空间里左上前方的光
float hexDist( vec2 p ) { p = abs( p ); return max( dot( p, vec2( 0.5, 0.8660254 ) ), p.x ); }
// 蜂窝：x = 到最近格线的距离（0 = 格线，0.5 = 格心），yz = 所在格子的编号
vec3 hexCell( vec2 uv ) {
  vec2 r = vec2( 1.0, 1.7320508 ), h = r * 0.5;
  vec2 a = mod( uv, r ) - h, b = mod( uv - h, r ) - h;
  vec2 gv = dot( a, a ) < dot( b, b ) ? a : b;
  return vec3( 0.5 - hexDist( gv ), uv - gv );
}
float hash21( vec2 p ) { return fract( sin( dot( p, vec2( 127.1, 311.7 ) ) ) * 43758.5453 ); }
void main() {
  // 第一遍：找出对这一片像素有影响的命中。每处命中都把蜂窝当成一片从命中点鼓起来的弧面：离命中点越远，
  // 查到的图案位置越往外偏（越靠边格子压得越密），看上去就是鼓起来的
  vec3 wp[ MAX_HITS ];
  float ms[ MAX_HITS ];
  float m1 = 1e3, m2 = 1e3;
  int i1 = -1;
  for ( int i = 0; i < MAX_HITS; i ++ ) {
    ms[ i ] = -1.0;
    float age = uTime - uHits[ i ].w;
    if ( age < 0.0 || age > LIFE ) continue;
    vec3 q = vPos - uHits[ i ].xyz;
    float d2 = dot( q, q ), R = R0 + age * SPEED, lim = R * 1.05 + 0.4;
    if ( d2 > lim * lim ) continue;
    float d = sqrt( d2 ), rho = R * DOME;
    float s = d < rho ? rho * asin( d / rho ) : d;
    wp[ i ] = uHits[ i ].xyz + q * ( d > 1e-4 ? s / d : 1.0 );
    float m = d / R;
    ms[ i ] = m;
    if ( m < m1 ) { m2 = m1; m1 = m; i1 = i; } else if ( m < m2 ) m2 = m;
  }
  // 第二遍：离哪一处命中的中心更近（按各自半径归一）就更多地用那一处的弧面，交界处平滑过渡——蜂窝始终只有一套、不会叠成两层
  vec3 P = vec3( 0.0 );
  float ws = 0.0;
  for ( int i = 0; i < MAX_HITS; i ++ ) {
    if ( ms[ i ] < 0.0 ) continue;
    float w = smoothstep( - 0.12, 0.12, ( i == i1 ? m2 : m1 ) - ms[ i ] );
    P += wp[ i ] * w;
    ws += w;
  }
  if ( ws < 0.5 ) discard; // 没有任何命中影响到这里
  P /= ws;
  // 蜂窝图案固定在壳面上：按经度 / 高度铺开
  vec3 hc = hexCell( vec2( atan( P.z, P.x ) * ( CELLS / 6.2831853 ), P.y / CELLW ) );
  float line = 1.0 - smoothstep( 0.012, 0.07 + fwidth( hc.x ), hc.x ); // 格线（按屏幕像素补一点宽度，被压密的格子不发虚）
  float cell = hash21( hc.yz ); // 每个格子自己的亮度
  vec3 V = normalize( - vView ), H = normalize( LIGHT + V );
  vec3 col = vec3( 0.0 );
  for ( int i = 0; i < MAX_HITS; i ++ ) {
    if ( ms[ i ] < 0.0 ) continue;
    float age = uTime - uHits[ i ].w, R = R0 + age * SPEED, k = 1.0 - age / LIFE;
    vec3 q = vPos - uHits[ i ].xyz;
    float d = sqrt( dot( q, q ) ), qd = d > 1e-3 ? 1.0 / d : 0.0;
    // 白圈：一圈柔和的波前（宽光晕 + 一道亮线），半径带一点不规则的起伏；扫过格线的地方更亮
    float wob = sin( dot( q, vec3( 3.1, 2.3, 4.2 ) ) * qd * 2.2 + float( i ) * 2.4 ) * 0.035
      + sin( dot( q, vec3( -2.3, 4.1, 1.7 ) ) * qd * 3.1 + float( i ) * 1.3 ) * 0.02;
    float e = d - R * ( 1.0 + wob );
    float inside = 1.0 - smoothstep( - 0.06, 0.0, e ); // 点亮范围以内
    float ring = ( 0.55 * exp( - e * e / 0.03 ) + 0.9 * exp( - e * e / 0.0022 ) ) * ( 0.6 + 0.4 * line );
    float core = exp( - d * d / 0.03 ) * max( 0.0, 1.0 - age / 0.2 ); // 命中点的闪光
    float near = exp( - d * d / 0.45 ); // 命中点附近最亮
    // 弧面的明暗：把这一片当成从命中点鼓起来的球冠，按它的朝向算——朝镜头斜过去的地方更亮，左上方有一道高光
    vec3 hl = uHits[ i ].xyz / uRadii, nh = normalize( hl / uRadii );
    vec3 tl = vLocal - hl;
    tl -= nh * dot( tl, nh );
    float tl2 = dot( tl, tl );
    tl = tl2 > 1e-8 ? tl * inversesqrt( tl2 ) : vec3( 0.0 );
    float beta = asin( min( d / ( R * DOME ), 0.95 ) );
    vec3 nd = nh * cos( beta ) + tl * sin( beta );
    vec3 nv = normalize( vNx * nd.x + vNy * nd.y + vNz * nd.z );
    if ( dot( nv, V ) < 0.0 ) nv = - nv;
    float fres = 1.0 - dot( nv, V );
    fres *= fres;
    float spec = pow( max( dot( nv, H ), 0.0 ), 30.0 );
    float lit = 0.7 + 0.3 * dot( nv, LIGHT );
    float a = inside * ( 0.10 + 0.22 * cell + line * ( 0.55 + 0.8 * near ) ) * ( 1.0 + 0.8 * fres ) + ring + core * 2.0 + inside * spec * 0.8;
    col += mix( uColor, vec3( 1.0 ), clamp( line * 0.5 + ring * 0.8 + core + inside * ( spec + fres * 0.2 ), 0.0, 1.0 ) ) * a * lit * k * sqrt( k );
  }
  gl_FragColor = vec4( col * uK, 1.0 );
}`;

let _geo = null;
/** 单位球（所有机甲共用一份；按椭球的各轴半径缩放成护盾的形状） */
const sphere = () => { if (!_geo) { _geo = new THREE.SphereGeometry(1, 40, 24); _geo.userData.shared = true; } return _geo; };
const _a = new THREE.Vector3();

export class MechShield {
  /** parent：机甲模型的根节点（脚底在原点，y 朝上） */
  constructor(parent) {
    this.time = 0; this.k = 1; this.next = 0;
    this.hits = [];
    for (let i = 0; i < MAX_HITS; i++) this.hits.push(new THREE.Vector4(0, 0, 0, -1e9)); // w = 命中的时刻（很久以前：还没被打过）
    this.mat = new THREE.ShaderMaterial({
      defines: { MAX_HITS, LIFE: LIFE.toFixed(2), R0: R0.toFixed(2), SPEED: SPEED.toFixed(2), DOME: DOME.toFixed(2), CELLS: CELLS.toFixed(1), CELLW: CELL_W.toFixed(4) }, // 着色器里的常量与上面是同一组数
      uniforms: {
        uTime: { value: 0 }, uK: { value: 1 },
        uColor: { value: new THREE.Color().setRGB(0.42, 0.74, 1.0) }, // 淡蓝色
        uRadii: { value: new THREE.Vector3(RX, RY, RZ) },
        uHits: { value: this.hits },
      },
      vertexShader: VS, fragmentShader: FS,
      blending: THREE.AdditiveBlending, transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide,
      forceSinglePass: true, // 加色混合不分先后：正反两面一次画完
    });
    this.mesh = new THREE.Mesh(sphere(), this.mat);
    this.mesh.position.set(0, CENTER_Y, 0);
    this.mesh.scale.set(RX, RY, RZ);
    this.mesh.renderOrder = 6;
    this.mesh.visible = false; // 平时不显示：被打中之后才画（见 update）
    parent.add(this.mesh);
  }

  /**
   * 在世界坐标 p 处被打中：壳面上朝 p 的那一点亮起一片护盾，那一点的世界坐标写进 out（给火花用）。
   * p 就在护盾中心（贴脸、没有方向）时按正前方算。
   */
  hit(p, out) {
    const root = this.mesh.parent;
    _a.copy(p); root.worldToLocal(_a);
    _a.y -= CENTER_Y;
    _a.set(_a.x / RX, _a.y / RY, _a.z / RZ);
    const l = _a.length();
    if (l < 1e-5) _a.set(0, 0, 1); else _a.multiplyScalar(1 / l);
    _a.set(_a.x * RX, _a.y * RY, _a.z * RZ); // 椭球面上的点（模型坐标，米）
    this.hits[this.next].set(_a.x, _a.y, _a.z, this.time);
    this.next = (this.next + 1) % MAX_HITS;
    this.mesh.visible = this.k > 0; // 命中当帧就画出来（角色更新可能已经过了，见 update）
    out.copy(_a); out.y += CENTER_Y;
    return root.localToWorld(out);
  }

  /** 每帧调用一次。up = 护盾还在不在：被打破后残留的护盾片在 FADE 秒内淡出。还没有命中（或都已经散尽）时整个不画 */
  update(dt, up) {
    this.time += dt;
    this.k = up ? 1 : Math.max(0, this.k - dt / FADE);
    this.mat.uniforms.uTime.value = this.time;
    this.mat.uniforms.uK.value = this.k;
    let live = false;
    for (let i = 0; i < MAX_HITS; i++) if (this.time - this.hits[i].w <= LIFE) { live = true; break; }
    this.mesh.visible = live && this.k > 0;
  }

  dispose() { this.mesh.removeFromParent(); this.mat.dispose(); }
}
