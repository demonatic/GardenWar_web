// 环境生态：蝴蝶、鸟群、飘落的花瓣。位置与姿态全部在顶点着色器里按时间计算（每帧零 CPU 开销），
// 不参与碰撞、阴影与环境光遮蔽。数量随画质变化。
import * as THREE from 'three';
import { rand, TAU } from './util.js';

// 飞行体（蝴蝶 / 鸟）：每只沿各自的轨迹飞，身体朝向取轨迹的切线方向，翅膀绕身体轴扇动
const FLY_VS = `
attribute vec3 aCenter; // 蝴蝶的活动中心（鸟不用）
attribute vec4 aParam;  // 蝴蝶：半径, 速度, 相位, 大小；鸟：轨道半径, 高度, 相位, 大小
attribute vec3 aColor;
uniform float uTime;
uniform vec3 uSunDir;
varying vec3 vColor;
vec3 path( float t ) {
#ifdef BIRDS
  float a = t * 0.1 + aParam.z;
  float r = aParam.x + sin( a * 3.0 + aParam.z * 5.0 ) * 3.0;
  return vec3( cos( a ) * r, aParam.y + sin( a * 2.0 + aParam.z ) * 1.2, sin( a ) * r );
#else
  float s = aParam.y, ph = aParam.z, R = aParam.x;
  return aCenter + vec3(
    sin( t * s + ph ) * R + sin( t * s * 2.3 + ph * 1.7 ) * R * 0.35,
    sin( t * s * 1.7 + ph * 2.1 ) * 0.28 + sin( t * s * 0.6 + ph ) * 0.12,
    cos( t * s * 0.8 + ph ) * R + cos( t * s * 1.9 + ph * 1.3 ) * R * 0.35 );
#endif
}
void main() {
  vec3 p0 = path( uTime );
  vec3 f = path( uTime + 0.06 ) - p0;
  f = normalize( f + vec3( 0.0, 0.0, 1e-4 ) );
  vec3 r = normalize( cross( vec3( 0.0, 1.0, 0.0 ), f ) + vec3( 1e-5, 0.0, 0.0 ) );
  vec3 u = cross( f, r );
#ifdef BIRDS
  // 扇几下、滑翔一会儿
  float glide = smoothstep( -0.4, 0.2, sin( uTime * 0.45 + aParam.z * 7.0 ) );
  float flap = sin( uTime * 9.0 + aParam.z * 13.0 ) * 0.62 * glide + 0.1;
#else
  float flap = sin( uTime * 34.0 + aParam.z * 9.0 ) * 0.95 + 0.35;
#endif
  float cf = cos( flap ), sf = sin( flap );
  vec3 lp = vec3( position.x * cf, abs( position.x ) * sf, position.z );
  vec3 n = normalize( r * ( - sign( position.x ) * sf ) + u * cf );
  vec3 wp = p0 + ( r * lp.x + u * lp.y + f * lp.z ) * aParam.w;
  float lit = abs( dot( n, uSunDir ) );
  vec3 V = normalize( cameraPosition - wp );
  float back = pow( clamp( dot( V, - uSunDir ), 0.0, 1.0 ), 2.0 );
  vColor = aColor * ( 0.42 + 0.85 * lit ) * mix( 0.6, 1.0, abs( position.x ) ) + aColor * back * 0.5;
#ifndef BIRDS
  vColor = mix( vColor, vColor * vec3( 0.2, 0.16, 0.14 ), smoothstep( 0.7, 1.0, abs( position.x ) ) ); // 蝴蝶翅尖的深色边
#endif
  gl_Position = projectionMatrix * viewMatrix * vec4( wp, 1.0 );
}`;
const FLY_FS = `
varying vec3 vColor;
void main() {
  gl_FragColor = vec4( vColor, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// 花瓣：从树冠里飘落，顺着风斜着飘，边落边翻转
const PETAL_VS = `
attribute vec4 aSeed; // 起始相位, 下落速度, 摆动相位, 大小
attribute float aTop; // 树冠高度
uniform float uTime;
uniform float uScale;
varying float vA;
varying float vRot;
varying float vTint;
void main() {
  float t = fract( uTime * aSeed.y + aSeed.x );
  float fall = t * aTop;
  vec3 p = position;
  p.y = aTop - fall + 0.04;
  p.x += fall * 0.3 + sin( uTime * 0.9 + aSeed.z ) * 0.4 * t;
  p.z += fall * 0.1 + cos( uTime * 0.7 + aSeed.z * 1.3 ) * 0.4 * t;
  vec4 mv = viewMatrix * vec4( p, 1.0 );
  float dist = - mv.z;
  gl_PointSize = clamp( aSeed.w * uScale / max( dist, 0.1 ), 1.5, 24.0 );
  vA = smoothstep( 0.0, 0.08, t ) * ( 1.0 - smoothstep( 0.88, 1.0, t ) ) * smoothstep( 0.6, 1.8, dist ) * ( 1.0 - smoothstep( 34.0, 48.0, dist ) );
  vRot = uTime * ( 1.4 + aSeed.y * 4.0 ) + aSeed.z;
  vTint = fract( aSeed.z * 0.37 );
  gl_Position = projectionMatrix * mv;
}`;
const PETAL_FS = `
varying float vA;
varying float vRot;
varying float vTint;
void main() {
  vec2 q = gl_PointCoord - 0.5;
  float c = cos( vRot ), s = sin( vRot );
  q = vec2( c * q.x - s * q.y, s * q.x + c * q.y );
  // 翻转时花瓣的投影宽度周期性变化，像在翻面
  float flip = 0.3 + 0.7 * abs( sin( vRot * 0.7 ) );
  float a = smoothstep( 0.5, 0.3, length( q * vec2( 1.0, 1.0 / flip ) ) ) * vA;
  if ( a < 0.01 ) discard;
  vec3 col = mix( vec3( 1.5, 1.2, 1.3 ), vec3( 1.45, 1.35, 0.8 ), vTint ) * ( 0.7 + 0.4 * flip );
  gl_FragColor = vec4( col, a );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/** 由若干个多边形轮廓（xz 平面上的点列）拼出实例化几何体 */
function flyGeo(polys) {
  const pos = [], idx = [];
  for (const poly of polys) {
    const base = pos.length / 3;
    for (const p of poly) pos.push(p[0], p[1], p[2]);
    for (let i = 1; i < poly.length - 1; i++) idx.push(base, base + i, base + i + 1);
  }
  const g = new THREE.InstancedBufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setIndex(idx);
  return g;
}
const mirror = (poly) => poly.map((p) => [-p[0], p[1], p[2]]).reverse();

const MAX_BFLY = 22, MAX_BIRD = 9, MAX_PETAL = 90;
const BFLY_COLORS = [0xff8a1e, 0xffd21e, 0xfff6e6, 0x5aa8ff, 0xff6fb0, 0xff5a3c];

/**
 * blooms: 地面野花的位置（x, z 交替）；canopies: 树冠列表 [x, z, 半径, 冠底高度, …]
 */
export function createLife(scene, sunDir, blooms, canopies, quality = 'high') {
  const uTime = { value: 0 }, uScale = { value: 600 };
  const group = new THREE.Group();
  group.name = 'life';
  scene.add(group);
  const _c = new THREE.Color();

  // ---------- 蝴蝶 ----------
  const wing = [[0, 0, 0.42], [1.0, 0, 0.62], [0.92, 0, -0.05], [0.55, 0, -0.62], [0, 0, -0.45]];
  const bg = flyGeo([wing, mirror(wing)]);
  {
    const cen = new Float32Array(MAX_BFLY * 3), par = new Float32Array(MAX_BFLY * 4), col = new Float32Array(MAX_BFLY * 3);
    const nb = blooms.length / 2;
    for (let i = 0; i < MAX_BFLY; i++) {
      const f = nb ? Math.floor(rand(nb)) : 0;
      cen.set([(nb ? blooms[f * 2] : rand(-30, 20)) + rand(-0.3, 0.3), rand(0.55, 1.05), (nb ? blooms[f * 2 + 1] : rand(-25, 25)) + rand(-0.3, 0.3)], i * 3);
      par.set([rand(0.45, 1.3), rand(0.55, 1.1), rand(TAU), rand(0.11, 0.16)], i * 4);
      _c.set(BFLY_COLORS[i % BFLY_COLORS.length]);
      col.set([_c.r, _c.g, _c.b], i * 3);
    }
    bg.setAttribute('aCenter', new THREE.InstancedBufferAttribute(cen, 3));
    bg.setAttribute('aParam', new THREE.InstancedBufferAttribute(par, 4));
    bg.setAttribute('aColor', new THREE.InstancedBufferAttribute(col, 3));
  }
  const bfly = new THREE.Mesh(bg, new THREE.ShaderMaterial({
    uniforms: { uTime, uSunDir: { value: sunDir } }, vertexShader: FLY_VS, fragmentShader: FLY_FS, side: THREE.DoubleSide,
  }));
  bfly.frustumCulled = false;
  bfly.userData.noAO = true;
  group.add(bfly);

  // ---------- 鸟群：绕着地图上空盘旋 ----------
  const birdWing = [[0.05, 0, 0.2], [1.0, 0, 0.04], [0.8, 0, -0.2], [0.05, 0, -0.14]];
  const body = [[0, 0, 0.6], [0.08, 0, 0.08], [0, 0, -0.5], [-0.08, 0, 0.08]];
  const dg = flyGeo([birdWing, mirror(birdWing), body]);
  {
    const cen = new Float32Array(MAX_BIRD * 3), par = new Float32Array(MAX_BIRD * 4), col = new Float32Array(MAX_BIRD * 3);
    const a0 = rand(TAU);
    for (let i = 0; i < MAX_BIRD; i++) {
      par.set([rand(54, 76), rand(27, 38), a0 + i * 0.085 + rand(-0.03, 0.03), rand(0.75, 1.05)], i * 4);
      const v = rand(0.1, 0.17);
      col.set([v, v * 1.05, v * 1.2], i * 3);
    }
    dg.setAttribute('aCenter', new THREE.InstancedBufferAttribute(cen, 3));
    dg.setAttribute('aParam', new THREE.InstancedBufferAttribute(par, 4));
    dg.setAttribute('aColor', new THREE.InstancedBufferAttribute(col, 3));
  }
  const birds = new THREE.Mesh(dg, new THREE.ShaderMaterial({
    uniforms: { uTime, uSunDir: { value: sunDir } }, vertexShader: FLY_VS, fragmentShader: FLY_FS, side: THREE.DoubleSide, defines: { BIRDS: 1 },
  }));
  birds.frustumCulled = false;
  birds.userData.noAO = true;
  group.add(birds);

  // ---------- 花瓣 ----------
  const pg = new THREE.BufferGeometry();
  {
    const pos = new Float32Array(MAX_PETAL * 3), seed = new Float32Array(MAX_PETAL * 4), top = new Float32Array(MAX_PETAL);
    const nc = Math.max(1, canopies.length);
    for (let i = 0; i < MAX_PETAL; i++) {
      const c = canopies[i % nc] || [0, 0, 2.5, 4];
      const a = rand(TAU), d = Math.sqrt(rand()) * c[2] * 1.05;
      pos.set([c[0] + Math.cos(a) * d, 0, c[1] + Math.sin(a) * d], i * 3);
      seed.set([rand(), rand(0.11, 0.2), rand(TAU), rand(0.05, 0.085)], i * 4);
      top[i] = c[3] + c[2] * 1.25;
    }
    pg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    pg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
    pg.setAttribute('aTop', new THREE.BufferAttribute(top, 1));
  }
  const petals = new THREE.Points(pg, new THREE.ShaderMaterial({
    uniforms: { uTime, uScale }, vertexShader: PETAL_VS, fragmentShader: PETAL_FS, transparent: true, depthWrite: false,
  }));
  petals.frustumCulled = false;
  petals.userData.noAO = true;
  petals.renderOrder = 2;
  group.add(petals);

  const setQuality = (q) => {
    const hi = q === 'high' || q === 'ultra', mid = q === 'medium';
    bg.instanceCount = hi ? MAX_BFLY : mid ? 14 : 8;
    dg.instanceCount = hi ? MAX_BIRD : mid ? 7 : 5;
    const np = hi ? MAX_PETAL : mid ? 60 : 0;
    pg.setDrawRange(0, np);
    petals.visible = np > 0;
  };
  setQuality(quality);

  return {
    group,
    update(dt) { uTime.value += dt; },
    /** h：画布像素高度；fov：镜头竖直视场角（弧度） */
    setViewport(h, fov) { uScale.value = h / (2 * Math.tan(fov / 2)); },
    setQuality,
  };
}
