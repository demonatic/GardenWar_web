// 夜晚的景物：路灯灯头的光晕、灯下洒向地面的光锥与草丛里的萤火虫（位置与明灭都在着色器里算，每帧零 CPU 开销）。
// 路灯照亮地面、亮灯的窗户与夜空分别在 gi.js / glass.js / sky.js 里；这里只有三层加色混合的效果，白天整组隐藏。
import * as THREE from 'three';
import { rand, TAU } from './util.js';

// 灯头光晕：朝向镜头的面片，中心最亮、向外平滑淡出
const HALO_VS = `
attribute vec3 aPos;
attribute float aSize;
varying vec2 vQ;
void main() {
  vec4 mv = viewMatrix * vec4( aPos, 1.0 );
  vQ = position.xy * 2.0;
  mv.xy += position.xy * aSize;
  gl_Position = projectionMatrix * mv;
}`;
// 路灯的光晕按高斯衰减：中心一团亮核，向外平滑淡出，到面片边上已经暗到看不出来，所以看不出圆的轮廓。
// （原来按离中心的距离取二、三次方，在线性空间里衰减太缓，经伽马抬起来后像一块边缘清楚的圆盘。）
// uK 越大光晕收得越紧：路灯用 11、亮度再压到五成半，夜里只看得到灯头周围一小圈；车灯用 8。
const LAMP_HALO_FS = `
uniform vec3 uColor;
uniform float uK;
varying vec2 vQ;
void main() {
  float r2 = dot( vQ, vQ );
  gl_FragColor = vec4( uColor * exp( - uK * r2 ), 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const HALO_FS = `
uniform vec3 uColor;
varying vec2 vQ;
void main() {
  float a = max( 1.0 - length( vQ ), 0.0 );
  gl_FragColor = vec4( uColor * ( a * a * a * 0.7 + a * a * 0.3 ), 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
// 泳池壁灯的光晕：灯装在池壁内侧，面片贴着池壁、与池壁平行（不朝向镜头）——朝向镜头的面片斜着看时会被身后的池壁切掉一半。
// 面片顺着池壁拉宽（最多两倍），斜着看时宽度不缩水；往下在水面之前淡掉，不会在水线处被切出一道硬边。
// 面片高 0.65 米，水线在灯下 4.7 厘米（vQ.y ≈ -0.145），所以淡出区间写死在这两个数之间。
const POOL_HALO_VS = `
attribute vec3 aPos;
attribute vec2 aDir;
attribute float aSize;
varying vec2 vQ;
void main() {
  vec2 toCam = cameraPosition.xz - aPos.xz;
  float c = dot( toCam / max( length( toCam ), 1e-3 ), aDir );
  float k = c > 0.0 ? clamp( 1.0 / max( c, 0.5 ), 1.0, 2.0 ) : 1.0;
  vec3 wp = aPos + vec3( aDir.y, 0.0, - aDir.x ) * ( position.x * aSize * k ) + vec3( 0.0, position.y * aSize, 0.0 );
  vQ = position.xy * 2.0;
  gl_Position = projectionMatrix * viewMatrix * vec4( wp, 1.0 );
}`;
const POOL_HALO_FS = `
uniform vec3 uColor;
varying vec2 vQ;
void main() {
  float a = exp( - 7.0 * dot( vQ, vQ ) ) * smoothstep( -0.145, 0.08, vQ.y );
  gl_FragColor = vec4( uColor * a, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// 灯下的光锥：从灯罩底部斜着洒下来的一束柔光。亮度按「锥面法线与视线的夹角」算——轮廓处法线垂直于视线，亮度收到 0；
// 横向再取三次方（接近高斯衰减），两侧是慢慢虚掉的，看不出锥形的轮廓线；纵向从灯罩往下逐渐散开，到地面之前就收干净。
// 法线在片元里按位置算，不取顶点的插值：上下半径差得远的梯形面上，插值出来的法线会一段一段地偏，灯下仰视时能看出一缕一缕的条纹。
const CONE_H = 3.56, CONE_RT = 0.16, CONE_RB = 2.3; // 顶在灯罩底沿（world.js 的 lamp()），底面贴着地面
const CONE_SLOPE = ((CONE_RB - CONE_RT) / CONE_H).toFixed(4); // 锥面法线的竖直分量（每往外 1 米抬高这么多）
const CONE_VS = `
attribute vec3 aPos;
varying vec2 vL;
varying vec3 vW;
varying float vT;
void main() {
  vT = 1.0 - position.y / ${CONE_H};
  vec4 wp = modelMatrix * vec4( position + aPos, 1.0 );
  vW = wp.xyz;
  vL = position.xz; // 离锥轴的水平位置
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const CONE_FS = `
uniform vec3 uColor;
varying vec2 vL;
varying vec3 vW;
varying float vT;
void main() {
  vec2 dir = normalize( vL );
  vec3 n = normalize( vec3( dir.x, ${CONE_SLOPE}, dir.y ) ); // 圆锥不旋转，局部法线就是世界法线
  float ndv = abs( dot( n, normalize( cameraPosition - vW ) ) );
  float a = ndv * ndv; // 横向：1 - s²（s = 离锥轴的归一化距离）
  a = a * a * a; // 再取三次方：亮核收窄，两侧拖出长长的淡尾
  float h = 1.0 - vT; // 纵向：1 = 灯罩底沿，0 = 地面
  float v = pow( h, 1.7 ) * smoothstep( 0.0, 0.08, vT ); // 往下逐渐散尽；最顶上 8% 淡入，免得在灯罩下沿起一道硬边
  gl_FragColor = vec4( uColor * ( a * v ), 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

// 萤火虫：每只绕自己的活动中心慢慢飘。多数一闪一闪（亮一下、拖着尾巴暗下去，有的连闪两下），少数慢慢明灭。
// 每只画成一个很小的亮核，外面一圈淡淡的光晕：亮核按真实大小算（两三厘米），太远时至少留两个半像素。
const FLY_VS = `
attribute vec4 aSeed; // 相位, 速度, 活动半径, 亮核直径（米）
attribute vec4 aTint; // 闪烁方式（0 单闪 / 1 慢明灭 / 2 连闪两下）, 闪烁周期（秒）, 颜色（0 黄绿 ~ 1 暖黄）, 亮度
uniform float uTime;
uniform float uScale;
varying float vA;
varying float vCoreR;
varying vec2 vTint;
void main() {
  float t = uTime * aSeed.y + aSeed.x;
  vec3 p = position;
  p.x += sin( t ) * aSeed.z + sin( t * 2.3 + aSeed.x ) * aSeed.z * 0.4;
  p.y += sin( t * 1.7 + aSeed.x * 2.0 ) * 0.3;
  p.z += cos( t * 0.8 ) * aSeed.z + cos( t * 1.9 + aSeed.x ) * aSeed.z * 0.4;
  vec4 mv = viewMatrix * vec4( p, 1.0 );
  float dist = - mv.z;
  // 亮核在屏幕上的直径（像素）；点精灵取它的 4 倍，多出来的部分画光晕
  float core = aSeed.w * uScale / max( dist, 0.1 );
  float size = clamp( core * 4.5, 11.7, 48.0 );
  vCoreR = max( core, 2.6 ) * 0.5 / size;
  gl_PointSize = size;
  // 闪烁：单闪在周期开头很快亮起、再拖着尾巴暗下去；连闪是在尾巴上再闪一下；慢明灭是一半时间亮
  float x = fract( uTime / aTint.y + aSeed.x );
  float one = smoothstep( 0.0, 0.035, x ) * exp( - max( x - 0.035, 0.0 ) * 9.0 );
  float two = smoothstep( 0.0, 0.02, x - 0.14 ) * exp( - max( x - 0.16, 0.0 ) * 18.0 ) * 0.85;
  float glow = smoothstep( 0.15, 0.85, 0.5 + 0.5 * sin( uTime * ( 0.8 + aSeed.y ) + aSeed.x * 7.0 ) );
  float lit = aTint.x < 0.5 ? one : ( aTint.x < 1.5 ? glow : max( one, two ) );
  // 太近或太远时淡出
  vA = lit * smoothstep( 0.6, 2.4, dist ) * ( 1.0 - smoothstep( 40.0, 58.0, dist ) ) * mix( 1.0, 0.5, smoothstep( 8.0, 32.0, dist ) ); // 远处的暗一半
  vTint = aTint.zw;
  gl_Position = projectionMatrix * mv;
}`;
const FLY_FS = `
varying float vA;
varying float vCoreR;
varying vec2 vTint;
void main() {
  float r = length( gl_PointCoord - 0.5 );
  float q = r * r / ( vCoreR * vCoreR );
  float core = exp( - q / 0.55 ); // 亮核：中心最亮、迅速收窄
  float halo = exp( - q / 6.0 ) * 0.7 * smoothstep( 0.5, 0.3, r ); // 光晕：比亮核大两三倍，淡
  float a = ( core * 1.3 + halo ) * vA * vTint.y;
  if ( a < 0.003 ) discard;
  vec3 col = mix( vec3( 0.45, 1.0, 0.10 ), vec3( 1.0, 0.80, 0.20 ), vTint.x ); // 黄绿到暖黄，每只不一样
  col = mix( col, vec3( 1.0, 1.0, 0.82 ), core * 0.3 ); // 中心略偏白，像真的光源
  gl_FragColor = vec4( col * a, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;
const MAX_FLY = 400;
const LAMP_Y = 3.74; // 灯罩中心的高度（world.js 的 lamp()）

/**
 * lamps: 路灯位置 [x, z] 列表；blooms: 地面野花的位置（x, z 交替），萤火虫围着它们出没；bounds: 地图范围 { minX, maxX, minZ, maxZ }；
 * grassOk(x, z)：该处是不是能长草的空地（world.js 传入；不传就全图随机）；lanterns: 提灯玻璃罩的位置 [x, y, z] 列表（可省略）；poolLamps: 泳池壁灯的位置与朝向 [x, y, z, nx, nz] 列表（可省略）
 */
export function createNight(scene, lamps, blooms, bounds, quality = 'high', grassOk = null, lanterns = [], poolLamps = []) {
  const group = new THREE.Group();
  group.name = 'night';
  group.visible = false;
  scene.add(group);
  const uTime = { value: 0 }, uScale = { value: 600 };

  // ---------- 灯头光晕 ----------
  const hg = new THREE.InstancedBufferGeometry();
  hg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
  hg.setIndex([0, 1, 2, 0, 2, 3]);
  {
    const pos = new Float32Array(lamps.length * 3), size = new Float32Array(lamps.length);
    lamps.forEach(([x, z], i) => { pos.set([x, LAMP_Y, z], i * 3); size[i] = 2.4; });
    hg.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
    hg.setAttribute('aSize', new THREE.InstancedBufferAttribute(size, 1));
    hg.instanceCount = lamps.length;
  }
  const halo = new THREE.Mesh(hg, new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(1.0, 0.74, 0.38).multiplyScalar(0.55) }, uK: { value: 11 } },
    vertexShader: HALO_VS, fragmentShader: LAMP_HALO_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  }));
  halo.frustumCulled = false;
  halo.renderOrder = 5;
  group.add(halo);
  // 提灯的小光晕：同一套面片做法，只是小一圈、颜色更暖，衰减沿用原来的曲线
  if (lanterns.length) {
    const lg = new THREE.InstancedBufferGeometry();
    lg.setAttribute('position', hg.getAttribute('position'));
    lg.setIndex([0, 1, 2, 0, 2, 3]);
    const pos = new Float32Array(lanterns.length * 3), size = new Float32Array(lanterns.length);
    lanterns.forEach(([x, y, z], i) => { pos.set([x, y, z], i * 3); size[i] = 0.85; });
    lg.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
    lg.setAttribute('aSize', new THREE.InstancedBufferAttribute(size, 1));
    lg.instanceCount = lanterns.length;
    const lanHalo = new THREE.Mesh(lg, new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color(1.0, 0.62, 0.28).multiplyScalar(1.3) } },
      vertexShader: HALO_VS, fragmentShader: HALO_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    }));
    lanHalo.frustumCulled = false;
    lanHalo.renderOrder = 5;
    group.add(lanHalo);
  }
  // 泳池壁灯的小光晕：贴着池壁的面片（见 POOL_HALO_VS），位置与朝向从 world.js 传进来
  if (poolLamps.length) {
    const pg = new THREE.InstancedBufferGeometry();
    pg.setAttribute('position', hg.getAttribute('position'));
    pg.setIndex([0, 1, 2, 0, 2, 3]);
    const pos = new Float32Array(poolLamps.length * 3), dir = new Float32Array(poolLamps.length * 2), size = new Float32Array(poolLamps.length);
    poolLamps.forEach(([x, y, z, nx, nz], i) => { pos.set([x, y, z], i * 3); dir.set([nx, nz], i * 2); size[i] = 0.65; });
    pg.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
    pg.setAttribute('aDir', new THREE.InstancedBufferAttribute(dir, 2));
    pg.setAttribute('aSize', new THREE.InstancedBufferAttribute(size, 1));
    pg.instanceCount = poolLamps.length;
    const poolHalo = new THREE.Mesh(pg, new THREE.ShaderMaterial({
      uniforms: { uColor: { value: new THREE.Color(1.0, 0.60, 0.26).multiplyScalar(1.1) } }, // 琥珀色，比灯罩的自发光更浓一点
      vertexShader: POOL_HALO_VS, fragmentShader: POOL_HALO_FS,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide,
    }));
    poolHalo.frustumCulled = false;
    poolHalo.renderOrder = 5;
    group.add(poolHalo);
  }

  // ---------- 灯下的光锥 ----------
  const cone = new THREE.CylinderGeometry(CONE_RT, CONE_RB, CONE_H, 48, 1, true);
  cone.translate(0, CONE_H / 2, 0); // 底面落在 y = 0
  const cg = new THREE.InstancedBufferGeometry();
  cg.setIndex(cone.index);
  cg.setAttribute('position', cone.getAttribute('position'));
  {
    const pos = new Float32Array(lamps.length * 3);
    lamps.forEach(([x, z], i) => { pos.set([x, 0, z], i * 3); });
    cg.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
    cg.instanceCount = lamps.length;
  }
  const beam = new THREE.Mesh(cg, new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(1.0, 0.84, 0.58).multiplyScalar(0.35) } },
    vertexShader: CONE_VS, fragmentShader: CONE_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending, side: THREE.DoubleSide, forceSinglePass: true,
  }));
  beam.frustumCulled = false;
  beam.renderOrder = 4;
  group.add(beam);

  // ---------- 萤火虫 ----------
  const fg = new THREE.BufferGeometry();
  {
    const pos = new Float32Array(MAX_FLY * 3), seed = new Float32Array(MAX_FLY * 4), tint = new Float32Array(MAX_FLY * 4), nb = blooms.length / 2;
    for (let i = 0; i < MAX_FLY; i++) {
      let x = NaN, z = NaN;
      if (nb && i % 10 < 3) { // 三成围着野花：花丛边最容易聚
        const f = Math.floor(rand(nb));
        x = blooms[f * 2] + rand(-1.6, 1.6); z = blooms[f * 2 + 1] + rand(-1.6, 1.6);
      } else if (!grassOk) { x = rand(bounds.minX, bounds.maxX); z = rand(bounds.minZ, bounds.maxZ); }
      else for (let k = 0; k < 40 && Number.isNaN(x); k++) { // 其余均匀撒在草地上：随机撒点，不在草地上就重抽
        const cx = rand(bounds.minX, bounds.maxX), cz = rand(bounds.minZ, bounds.maxZ);
        if (grassOk(cx, cz)) { x = cx; z = cz; }
      }
      if (Number.isNaN(x)) { x = rand(bounds.minX, bounds.maxX); z = rand(bounds.minZ, bounds.maxZ); } // 抽不到草地（极少见）：全图随机
      pos.set([x, rand(0.5, 2.1), z], i * 3);
      seed.set([rand(TAU), rand(0.25, 0.6), rand(0.5, 1.5), rand(0.016, 0.026)], i * 4);
      const k = rand(); // 三成单闪、四成慢明灭、三成连闪两下
      tint.set([k < 0.3 ? 0 : k < 0.7 ? 1 : 2, rand(2.4, 5.2), rand(), rand(0.6, 1.25)], i * 4);
    }
    fg.setAttribute('position', new THREE.BufferAttribute(pos, 3));
    fg.setAttribute('aSeed', new THREE.BufferAttribute(seed, 4));
    fg.setAttribute('aTint', new THREE.BufferAttribute(tint, 4));
  }
  const flies = new THREE.Points(fg, new THREE.ShaderMaterial({
    uniforms: { uTime, uScale },
    vertexShader: FLY_VS, fragmentShader: FLY_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  }));
  flies.frustumCulled = false;
  flies.renderOrder = 6;
  group.add(flies);

  const setQuality = (q) => { fg.setDrawRange(0, q === 'low' ? 140 : q === 'medium' ? 240 : MAX_FLY); };
  setQuality(quality);

  return {
    group,
    update(dt) { uTime.value += dt; },
    /** h：画布像素高度；fov：镜头竖直视场角的一半（弧度），与 air / life 的约定相同 */
    setViewport(h, fov) { uScale.value = h / (2 * Math.tan(fov)); },
    setOn(on) { group.visible = !!on; },
    setQuality,
  };
}

// ---------- 车灯 ----------
// 车头前方被照亮的路面：一块贴地的加色面片。亮度按「两盏近光灯各照出一片、离车越远越宽越淡」的图样算，再乘上路面贴图
// （和沥青路面同一张图、同一个铺贴尺寸，按世界坐标取样），所以照亮的是路面本身的纹理，而不是一块发白的雾。
// 不走 three 的光源列表、不改地面材质：白天整组隐藏，切换昼夜不会让材质重新编译。
const BEAM_VS = `
attribute vec3 aPos; // 车的位置 x、z 与朝向（绕 y 轴的转角）
varying vec2 vL;
varying vec2 vW;
void main() {
  float c = cos( aPos.z ), s = sin( aPos.z );
  vL = vec2( position.x, position.z - 2.15 ); // 车上坐标：横向、离车头保险杠的距离
  vec2 w = vec2( c * position.x + s * position.z, c * position.z - s * position.x ) + aPos.xy;
  vW = w;
  // 高度 0.05：略高于黄线与斑马线的顶面（0.045），标线在光斑里也是被照亮的，不会变成一条深色硬带
  gl_Position = projectionMatrix * viewMatrix * vec4( w.x, 0.05, w.y, 1.0 );
}`;
const BEAM_FS = `
uniform vec3 uColor;
uniform vec3 uTint;
uniform sampler2D tRoad;
uniform float uTile;
varying vec2 vL;
varying vec2 vW;
void main() {
  float d = vL.y, x = vL.x;
  float w = 0.5 + 0.2 * d;
  float q = ( x - 0.62 ) / w, r = ( x + 0.62 ) / w;
  float e = ( exp( - q * q ) + exp( - r * r ) ) * smoothstep( - 0.15, 1.1, d ) * exp( - max( d - 1.1, 0.0 ) / 2.4 ) * ( 1.0 - smoothstep( 3.8, 5.8, d ) );
  gl_FragColor = vec4( uColor * ( texture2D( tRoad, vW / uTile ).rgb * uTint ) * e, 1.0 );
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}`;

/**
 * 车灯（只在夜晚亮）。cars：[{ x, z, yaw }]（车头朝 +z，yaw 为绕 y 轴的转角）；road：{ map, tint, tile }——路面的贴图、颜色与铺贴尺寸（米）。
 * 每辆车：两盏近光灯各一团光晕，车头前方一小片路面被照亮。返回 { group, setOn }。
 */
export function createCarLights(scene, cars, road) {
  const group = new THREE.Group();
  group.name = 'carlights';
  group.visible = false;
  scene.add(group);
  const world = (c, lx, ly, lz) => { const cs = Math.cos(c.yaw), sn = Math.sin(c.yaw); return [c.x + lx * cs + lz * sn, ly, c.z - lx * sn + lz * cs]; };
  // 光晕：两盏近光灯各一个（位置在透镜前面一点）
  const hg = new THREE.InstancedBufferGeometry();
  hg.setAttribute('position', new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
  hg.setIndex([0, 1, 2, 0, 2, 3]);
  {
    const pos = new Float32Array(cars.length * 6), size = new Float32Array(cars.length * 2);
    cars.forEach((c, i) => {
      for (let k = 0; k < 2; k++) { pos.set(world(c, k ? 0.69 : -0.69, 0.682, 2.21), (i * 2 + k) * 3); size[i * 2 + k] = 0.85; }
    });
    hg.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
    hg.setAttribute('aSize', new THREE.InstancedBufferAttribute(size, 1));
    hg.instanceCount = cars.length * 2;
  }
  const halo = new THREE.Mesh(hg, new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(1.0, 0.93, 0.80) }, uK: { value: 8 } },
    vertexShader: HALO_VS, fragmentShader: LAMP_HALO_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
  }));
  halo.frustumCulled = false;
  halo.renderOrder = 5;
  group.add(halo);
  // 路面光斑：一块贴地的面片，四个角在车上坐标里（横向 ±3.6 米，从保险杠前一点到前方 5.9 米；
  // 横向留到高斯瓣衰减到千分之一处为止，面片的侧边不会切出一条直线）
  const bg = new THREE.InstancedBufferGeometry();
  bg.setAttribute('position', new THREE.Float32BufferAttribute([-3.6, 0, 1.95, -3.6, 0, 8.05, 3.6, 0, 8.05, 3.6, 0, 1.95], 3));
  bg.setIndex([0, 1, 2, 0, 2, 3]);
  {
    const pos = new Float32Array(cars.length * 3);
    cars.forEach((c, i) => pos.set([c.x, c.z, c.yaw], i * 3));
    bg.setAttribute('aPos', new THREE.InstancedBufferAttribute(pos, 3));
    bg.instanceCount = cars.length;
  }
  let map = road && road.map;
  if (!map) { map = new THREE.DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1); map.needsUpdate = true; }
  const beam = new THREE.Mesh(bg, new THREE.ShaderMaterial({
    uniforms: {
      uColor: { value: new THREE.Color(1.0, 0.94, 0.82).multiplyScalar(2.8) },
      uTint: { value: road && road.tint ? road.tint.clone() : new THREE.Color(1, 1, 1) },
      tRoad: { value: map },
      uTile: { value: (road && road.tile) || 4 },
    },
    vertexShader: BEAM_VS, fragmentShader: BEAM_FS,
    transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    // 沥青路面带 polygonOffset(-1)，会把路面的深度往镜头方向拉。贴地的光斑若不跟着偏移，远看时会被路面「吃掉」：
    // 两层只差 2 厘米（光斑 0.04、路面 0.02），路面的偏移量随视深增长，超过「高度差 × 像素焦距 / cos 俯角」那一段深度后光斑就输给路面，
    // 于是被一条与视线垂直的硬线截断（切点随屏幕分辨率、镜头俯角变化，高分屏上正好落在光斑中段）。
    // 给光斑同样的偏移，两层平行面同进同退，光斑始终压在路面上；站在光斑里的角色、车身照常挡住它。
    polygonOffset: true, polygonOffsetFactor: -1, polygonOffsetUnits: -1,
  }));
  beam.frustumCulled = false;
  beam.renderOrder = 3;
  group.add(beam);
  return { group, setOn(on) { group.visible = !!on; } };
}
