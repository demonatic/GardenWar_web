// 丁达尔效应：阳光穿过树冠缝隙形成的光柱，以及光柱里漂浮的尘埃。
// 光柱是绕自身轴线朝向镜头的面片（轴向公告板），加色混合；越逆着光看越亮（米氏前向散射）。
import * as THREE from 'three';
import { rand, TAU } from './util.js';

const SHAFT_VS = `
attribute vec3 aStart; attribute vec4 aParam; attribute vec2 aTS; attribute float aGain;
uniform vec3 uDir;
varying vec2 vTS; varying float vSeed; varying vec3 vWPos; varying float vGain;
void main() {
  vec3 p = aStart + uDir * ( aParam.x * aTS.x );
  vec3 side = normalize( cross( uDir, cameraPosition - p ) );
  p += side * aTS.y * mix( aParam.y, aParam.z, aTS.x );
  vTS = aTS; vSeed = aParam.w; vWPos = p; vGain = aGain;
  gl_Position = projectionMatrix * viewMatrix * vec4( p, 1.0 );
}`;
const SHAFT_FS = `
uniform vec3 uSunDir; uniform vec3 uColor; uniform float uTime; uniform float uGain;
varying vec2 vTS; varying float vSeed; varying vec3 vWPos; varying float vGain;
float h1( float n ) { return fract( sin( n ) * 43758.5453 ); }
float n1( float x ) { float i = floor( x ), f = fract( x ); f = f * f * ( 3.0 - 2.0 * f ); return mix( h1( i ), h1( i + 1.0 ), f ); }
void main() {
  // 横截面：中间亮、两侧淡出；沿轴：树冠下淡入、接近地面淡出
  float a = 1.0 - abs( vTS.y );
  a = a * a * ( 3.0 - 2.0 * a );
  a *= a;
  a *= smoothstep( 0.0, 0.16, vTS.x ) * ( 1.0 - smoothstep( 0.4, 1.0, vTS.x ) );
  // 沿光柱缓慢流动的明暗条纹：像空气里的薄雾在飘
  float s = vSeed * 31.0;
  a *= 0.4 + 0.6 * ( n1( vTS.y * 2.2 + s ) * 0.6 + n1( vTS.y * 5.0 - s * 1.7 + uTime * 0.07 ) * 0.4 );
  a *= 0.8 + 0.2 * sin( uTime * 0.6 + s * 6.0 );
  vec3 V = normalize( vWPos - cameraPosition );
  float ph = mix( 0.42, 1.6, smoothstep( -0.3, 0.85, dot( V, uSunDir ) ) );
  gl_FragColor = vec4( uColor * ( a * ph * uGain * vGain ), 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

const MOTE_VS = `
attribute vec4 aSeed;
uniform float uTime; uniform float uScale;
varying float vA;
void main() {
  vec3 p = position;
  p.x += sin( uTime * 0.21 + aSeed.x ) * 0.3 + sin( uTime * 0.07 + aSeed.y ) * 0.45;
  p.y += sin( uTime * 0.17 + aSeed.y ) * 0.28 + cos( uTime * 0.05 + aSeed.z ) * 0.3;
  p.z += cos( uTime * 0.19 + aSeed.z ) * 0.3 + sin( uTime * 0.06 + aSeed.x ) * 0.45;
  vec4 mv = viewMatrix * vec4( p, 1.0 );
  float dist = -mv.z;
  gl_PointSize = min( aSeed.w * uScale / max( dist, 0.1 ), 16.0 );
  // 闪烁 + 太近 / 太远时淡出
  vA = ( 0.5 + 0.5 * sin( uTime * 1.9 + aSeed.x * 3.0 ) ) * smoothstep( 0.7, 2.6, dist ) * ( 1.0 - smoothstep( 24.0, 40.0, dist ) );
  gl_Position = projectionMatrix * mv;
}`;
const MOTE_FS = `
uniform vec3 uColor;
varying float vA;
void main() {
  float a = smoothstep( 0.5, 0.05, length( gl_PointCoord - 0.5 ) ) * vA;
  if ( a < 0.004 ) discard;
  gl_FragColor = vec4( uColor * a, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * spots: [x, z, 树冠半径, 光柱起点高度, 光柱数量] 列表
 */
export function createAir(scene, sunDir, spots, quality = 'high') {
  const dir = sunDir.clone().negate(); // 光的传播方向（向下）
  const group = new THREE.Group();
  group.name = 'air';
  scene.add(group);
  const uTime = { value: 0 }, uScale = { value: 600 };

  // 垂直于光轴的两个方向（尘埃散布用）
  const u = new THREE.Vector3().crossVectors(dir, new THREE.Vector3(0, 0, 1)).normalize();
  const v = new THREE.Vector3().crossVectors(dir, u);
  const shafts = [], motes = [];
  for (const [x, z, r, y, n] of spots) {
    // n 是数字：在树冠下随机放 n 束；n 是数组：按 [x, y, z, 顶部宽, 底部宽, 亮度] 逐束指定（树冠缝隙里透下来的光）
    const list = [];
    if (Array.isArray(n)) for (const q of n) list.push([q[0], q[1], q[2], q[3], q[4], q[5]]);
    else for (let i = 0; i < n; i++) {
      const a = rand(TAU), d = Math.sqrt(rand()) * r * 0.8;
      list.push([x + Math.cos(a) * d, y * rand(0.85, 1.05), z + Math.sin(a) * d, rand(0.16, 0.38), rand(0.55, 1.05), rand(0.8, 1.15)]);
    }
    for (const [sx, sy, sz, w0, w1, gain] of list) {
      const len = sy / sunDir.y;
      shafts.push({ x: sx, y: sy, z: sz, len, w0, w1, gain, seed: rand() });
      const nm = quality === 'low' ? 0 : 9;
      for (let k = 0; k < nm; k++) {
        const t = rand(0.06, 0.95), w = 0.15 + t * 0.55, a1 = rand(-w, w), a2 = rand(-w, w);
        motes.push({
          x: sx + dir.x * len * t + u.x * a1 + v.x * a2, y: sy + dir.y * len * t + u.y * a1 + v.y * a2, z: sz + dir.z * len * t + u.z * a1 + v.z * a2,
          size: rand(0.028, 0.062),
        });
      }
    }
  }

  // 光柱：每根 4 个顶点，位置在顶点着色器里算（position 只用来给包围球一个大概的范围）
  const n = shafts.length;
  const geo = new THREE.BufferGeometry();
  const pos = new Float32Array(n * 12), start = new Float32Array(n * 12), param = new Float32Array(n * 16), ts = new Float32Array(n * 8), gain = new Float32Array(n * 4), idx = new Uint16Array(n * 6);
  shafts.forEach((s, i) => {
    const b = i * 4;
    for (let k = 0; k < 4; k++) {
      pos.set([s.x, s.y, s.z], (b + k) * 3);
      start.set([s.x, s.y, s.z], (b + k) * 3);
      param.set([s.len, s.w0, s.w1, s.seed], (b + k) * 4);
      ts.set([k < 2 ? 0 : 1, k % 2 ? 1 : -1], (b + k) * 2);
      gain[b + k] = s.gain;
    }
    idx.set([b, b + 1, b + 2, b + 2, b + 1, b + 3], i * 6);
  });
  geo.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  geo.setAttribute('aStart', new THREE.BufferAttribute(start, 3));
  geo.setAttribute('aParam', new THREE.BufferAttribute(param, 4));
  geo.setAttribute('aTS', new THREE.BufferAttribute(ts, 2));
  geo.setAttribute('aGain', new THREE.BufferAttribute(gain, 1));
  geo.setIndex(new THREE.BufferAttribute(idx, 1));
  const shaftMat = new THREE.ShaderMaterial({
    uniforms: { uDir: { value: dir }, uSunDir: { value: sunDir }, uTime, uColor: { value: new THREE.Color(1.0, 0.88, 0.62) }, uGain: { value: 0.62 } },
    vertexShader: SHAFT_VS, fragmentShader: SHAFT_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
  });
  const shaftMesh = new THREE.Mesh(geo, shaftMat);
  shaftMesh.frustumCulled = false;
  shaftMesh.renderOrder = 3;
  shaftMat.uniforms.uGain.value = quality === 'medium' ? 0.45 : 0.52;
  group.add(shaftMesh);

  // 尘埃
  const mgeo = new THREE.BufferGeometry();
  const mp = new Float32Array(motes.length * 3), ms = new Float32Array(motes.length * 4);
  motes.forEach((m, i) => { mp.set([m.x, m.y, m.z], i * 3); ms.set([rand(TAU), rand(TAU), rand(TAU), m.size], i * 4); });
  mgeo.setAttribute('position', new THREE.BufferAttribute(mp, 3));
  mgeo.setAttribute('aSeed', new THREE.BufferAttribute(ms, 4));
  const moteMat = new THREE.ShaderMaterial({
    uniforms: { uTime, uScale, uColor: { value: new THREE.Color(1.0, 0.9, 0.62) } },
    vertexShader: MOTE_VS, fragmentShader: MOTE_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  });
  const motePoints = new THREE.Points(mgeo, moteMat);
  motePoints.frustumCulled = false;
  motePoints.renderOrder = 4;
  group.add(motePoints);

  return {
    group,
    update(dt) { uTime.value += dt; },
    /** h：画布像素高度；fov：镜头竖直视场角（弧度） */
    setViewport(h, fov) { uScale.value = h / (2 * Math.tan(fov / 2)); },
    /** 「高 / 超高」画质有后处理的体积光（真实遮挡的大气散射），网格光柱相应调淡，避免两层叠在一起过曝 */
    setQuality(q) { group.visible = q !== 'low'; shaftMat.uniforms.uGain.value = q === 'medium' ? 0.45 : 0.52; },
  };
}
