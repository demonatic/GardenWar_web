// 炮舱尾部散热：热气从格栅里冒出来，连成一条条飘散的轨迹。
// 每条轨迹是一条始终朝向镜头的软边带子，沿世界空间里走过的路径铺开：机甲拐弯、起跳时热气会跟着甩出一道弧线，不会散成一颗颗离散的球。
// 热气贴着格栅的高度朝后喷出一小段（越飘越宽、越飘越淡），飘到翅膀的位置就散尽；每个格栅分三股，位置、速度与上升快慢错开，叠起来才有体积感。
import * as THREE from 'three';
import { rand, TAU } from './util.js';

const MAX = 72; // 每条轨迹最多保留多少个采样点
const LIFE = 0.8; // 一团热气从喷出到散尽的秒数
const GAP_T = 0.028; // 原地不动时每隔多久补一个采样点（秒）
const GAP_D = 0.11; // 移动时每走多远补一个采样点（米）：相邻两点的间距远小于带子的宽度，边缘才是平滑的
const W0 = 0.07, W1 = 0.36; // 带子的半宽：格栅口 → 散尽（米）
const JET_V = 1.7; // 朝后喷出的速度（米 / 秒）
const RISE_V = 0.15; // 刚喷出时向上的速度（米 / 秒）：几乎不往上飘，贴着格栅的高度往后喷
const DRAG = 1.2; // 空气阻力：速度每秒衰减的比例
const BUOY = 0.35; // 热气上浮的加速度（米 / 秒²）
const MAX_D = 1.3; // 热气离格栅口最远能飘多远（米）：收起的翼尖就在格栅后方约 1.3 米处，热气不飘过翅膀
const KEEP = 0.85; // 带走机甲自身速度的比例
const ALPHA = 0.92; // 根部的不透明度
const SWAY = 0.35, SWAY_RATE = 2.4; // 横向摆动：速度随年龄增长的快慢（米 / 秒²）、相位每秒走多少弧度。摆得比带子的半宽还急，远端就会折出一把碎片
// 三股热气的错开方式：[格栅横向偏移, 格栅纵向偏移, 喷出速度倍数, 上浮倍数]（偏移按格栅自身大小算，单位米）
const STRAND = [[-0.075, 0.015, 1.22, 1.15], [0.005, -0.035, 1.0, 0.7], [0.08, 0.028, 0.82, 0.95]];
const U_TIME = { value: 0 };
const smooth = (a, b, x) => { const t = Math.min(1, Math.max(0, (x - a) / (b - a))); return t * t * (3 - 2 * t); };

// aUv：x = 带子上的横向位置（-1 → 1），y = 这团热气已经飘了多久（0 → 1），z = 这一段看得见多少（正对镜头时带子缩成一条线，淡出）；
// aSeed：每条轨迹一个随机数，让各股的噪声花纹错开
const VS = `
attribute vec3 aUv; attribute float aSeed; varying vec3 vUv; varying float vSeed;
void main(){ vUv = aUv; vSeed = aSeed; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;

const FS = `
uniform float uTime; uniform float uAlpha; varying vec3 vUv; varying float vSeed;
float hash(vec2 p){ return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vnoise(vec2 p){ vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  return mix(mix(hash(i), hash(i + vec2(1.0, 0.0)), f.x), mix(hash(i + vec2(0.0, 1.0)), hash(i + vec2(1.0, 1.0)), f.x), f.y); }
void main(){
  float age = vUv.y, u = abs(vUv.x);
  // 跟着气团一起飘的噪声：气团边走边翻滚，边缘参差不齐
  float n = vnoise(vec2(vUv.x * 1.7 + vSeed, age * 5.0 - uTime * 3.2)) * 0.62 + vnoise(vec2(vUv.x * 3.6 - vSeed, age * 11.0 - uTime * 4.6)) * 0.38;
  float edge = 1.0 - smoothstep(0.1, 1.0, u + (n - 0.5) * 0.5);
  // 根部刚喷出来时稀薄一点（看得见格栅），飘开后才成团
  float a = uAlpha * edge * vUv.z * smoothstep(0.0, 0.035, age) * (0.7 + 0.3 * smoothstep(0.0, 0.25, age)) * pow(1.0 - age, 0.9) * (0.5 + 0.8 * n);
  if (a < 0.004) discard;
  // 只冒白色的水汽（不要火光）→ 飘远后略微发灰
  vec3 steam = mix(vec3(0.98, 0.985, 1.0), vec3(0.84, 0.87, 0.93), smoothstep(0.1, 0.95, age));
  gl_FragColor = vec4(steam, min(a, 1.0));
  #include <colorspace_fragment>
}`;

// 逐点算带子的宽度方向时用的临时数组（各股共用，每帧重算）：轨迹上的点、切线、正对镜头的方向、宽度方向、正对镜头的程度、半宽、离镜头的距离
const _p = new Float32Array((MAX + 1) * 3), _t = new Float32Array((MAX + 1) * 3), _n = new Float32Array((MAX + 1) * 3), _a = new Float32Array((MAX + 1) * 3), _sa = new Float32Array(MAX + 1), _hw = new Float32Array(MAX + 1), _d = new Float32Array(MAX + 1);
/**
 * 从锚点 a0 出发，朝一端（step = ±1，到 end 为止）逐点算出带子的宽度方向，写进 _a。
 * 每一步：上一点的宽度方向先原样带过来，再朝「垂直于切线与视线」的方向转过去 —— 轨迹越正对镜头转得越多，转满之后带子就正对镜头；
 * 轨迹快正对镜头时后者会绕着视线飞快打转（带子在屏幕上折成一把扇形），所以按正对程度平滑过渡，并且每一步的转角有上限：
 * 带子比相邻采样点的间距宽得多，宽度方向转得比「间距 / 半宽」还快就会折叠；端对镜头时，屏幕上的间距还要按正对程度再打折。
 */
function spread(a0, end, step) {
  let ax = _a[a0 * 3], ay = _a[a0 * 3 + 1], az = _a[a0 * 3 + 2];
  for (let i = a0 + step; i !== end; i += step) {
    const o = i * 3;
    let nx = _n[o], ny = _n[o + 1], nz = _n[o + 2], c = ax * nx + ay * ny + az * nz;
    if (c < 0) { nx = -nx; ny = -ny; nz = -nz; c = -c; } // 走最短的那一侧转过去，不翻面
    const q = o - step * 3, seg = Math.hypot(_p[o] - _p[q], _p[o + 1] - _p[q + 1], _p[o + 2] - _p[q + 2]);
    let turn = Math.acos(Math.min(1, c)) * smooth(0.15, 0.5, _sa[i]);
    const lim = 0.8 * seg * _sa[i] / _hw[i];
    if (turn > lim) turn = lim;
    if (turn > 1e-4) {
      let ux = nx - c * ax, uy = ny - c * ay, uz = nz - c * az;
      const ul = Math.hypot(ux, uy, uz);
      if (ul > 1e-5) { const cs = Math.cos(turn), sn = Math.sin(turn); ux /= ul; uy /= ul; uz /= ul; ax = ax * cs + ux * sn; ay = ay * cs + uy * sn; az = az * cs + uz * sn; }
    }
    _a[o] = ax; _a[o + 1] = ay; _a[o + 2] = az;
  }
}

export class HeatTrail {
  /** vents：各格栅的定位点（rig.vents 的元素，.fin 是 Object3D：局部 -Z 朝后，X / Y 是格栅的横向与纵向）。网格挂在场景根节点上，顶点就是世界坐标 */
  constructor(scene, vents) {
    this.scene = scene; this.vents = vents; this.time = 0;
    const ns = vents.length * STRAND.length, per = MAX + 1, vc = ns * per * 2;
    this.pos = new Float32Array(vc * 3); this.uv = new Float32Array(vc * 3);
    const seed = new Float32Array(vc), idx = new Uint16Array(ns * MAX * 6);
    this.strands = [];
    for (let a = 0; a < vents.length; a++) for (let k = 0; k < STRAND.length; k++) {
      const v0 = (a * STRAND.length + k) * per * 2, sd = rand(TAU);
      for (let i = 0; i < per; i++) seed[v0 + i * 2] = seed[v0 + i * 2 + 1] = sd;
      for (let i = 0; i < MAX; i++) { const o = ((a * STRAND.length + k) * MAX + i) * 6, v = v0 + i * 2; idx[o] = v; idx[o + 1] = v + 1; idx[o + 2] = v + 2; idx[o + 3] = v + 1; idx[o + 4] = v + 3; idx[o + 5] = v + 2; }
      this.strands.push({ fin: vents[a].fin, k, v0, n: 0, since: 0, lx: 0, ly: 0, lz: 0, seed: rand(TAU), px: new Float32Array(MAX), py: new Float32Array(MAX), pz: new Float32Array(MAX), vx: new Float32Array(MAX), vy: new Float32Array(MAX), vz: new Float32Array(MAX), age: new Float32Array(MAX) });
    }
    const g = this.geo = new THREE.BufferGeometry();
    g.setAttribute("position", new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("aUv", new THREE.BufferAttribute(this.uv, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute("aSeed", new THREE.BufferAttribute(seed, 1));
    g.setIndex(new THREE.BufferAttribute(idx, 1));
    g.setDrawRange(0, 0);
    this.mat = new THREE.ShaderMaterial({ uniforms: { uTime: U_TIME, uAlpha: { value: ALPHA } }, vertexShader: VS, fragmentShader: FS, transparent: true, depthWrite: false, side: THREE.DoubleSide });
    this.mesh = new THREE.Mesh(g, this.mat);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 5;
    scene.add(this.mesh);
  }

  /** 每帧调用一次。emit = false 时（离镜头太远）不再补新的热气，已经冒出来的照常飘散 */
  update(dt, camera, vel, emit = true) {
    this.time += dt; U_TIME.value = this.time;
    const cx = camera.position.x, cy = camera.position.y, cz = camera.position.z, pos = this.pos, uv = this.uv, k = Math.max(0, 1 - DRAG * dt);
    let any = false;
    for (const s of this.strands) {
      const e = s.fin.matrixWorld.elements, st = STRAND[s.k], sz = Math.hypot(e[8], e[9], e[10]) || 1;
      // 格栅口这一股的位置（世界坐标）：格栅中心 + 横向 / 纵向偏移
      const hx = e[12] + e[0] * st[0] + e[4] * st[1], hy = e[13] + e[1] * st[0] + e[5] * st[1], hz = e[14] + e[2] * st[0] + e[6] * st[1];
      // 飘散：减速、上浮，外加一点越飘越大的横向摆动
      for (let i = 0; i < s.n; i++) {
        const age = (s.age[i] += dt), w = age * SWAY, ph = s.seed + age * SWAY_RATE;
        s.vx[i] *= k; s.vy[i] = s.vy[i] * k + BUOY * st[3] * dt; s.vz[i] *= k;
        s.px[i] += (s.vx[i] + Math.sin(ph) * w) * dt; s.py[i] += s.vy[i] * dt; s.pz[i] += (s.vz[i] + Math.cos(ph * 1.3) * w) * dt;
        if (Math.hypot(s.px[i] - hx, s.py[i] - hy, s.pz[i] - hz) > MAX_D) { s.n = i; break; } // 飘过翅膀位置的那一段整段收掉：按离格栅口的距离算，机甲往前跑时热气也不会被甩到翅膀后面
      }
      while (s.n && s.age[s.n - 1] >= LIFE) s.n--;
      // 补采样点：走远了按距离补，原地不动按时间补
      s.since += dt;
      if (emit && (!s.n || s.since >= GAP_T || Math.hypot(hx - s.lx, hy - s.ly, hz - s.lz) >= GAP_D)) {
        // 满了就顶掉最老的一个。快慢只按「整股一起起伏」变化：每个采样点各自随机的话，相邻两点的速度差会越攒越大，轨迹变成锯齿
        const m = Math.min(s.n, MAX - 1), sp = JET_V * st[2] * (1 + 0.12 * Math.sin(this.time * 3.1 + s.seed)), up = RISE_V * st[3] * (1 + 0.12 * Math.sin(this.time * 2.3 + s.seed * 1.7));
        s.px.copyWithin(1, 0, m); s.py.copyWithin(1, 0, m); s.pz.copyWithin(1, 0, m); s.vx.copyWithin(1, 0, m); s.vy.copyWithin(1, 0, m); s.vz.copyWithin(1, 0, m); s.age.copyWithin(1, 0, m);
        s.px[0] = hx; s.py[0] = hy; s.pz[0] = hz; s.age[0] = 0;
        s.vx[0] = -e[8] / sz * sp + vel.x * KEEP; s.vy[0] = -e[9] / sz * sp + vel.y * KEEP + up; s.vz[0] = -e[10] / sz * sp + vel.z * KEEP;
        s.n = m + 1; s.since = 0; s.lx = hx; s.ly = hy; s.lz = hz;
      }
      if (!s.n) continue;
      any = true;
      // 带子：第 0 点是格栅口当前的位置，后面依次是越来越老的采样点；每个点向两侧各展开半个宽度
      const cnt = s.n + 1;
      let anchor = 0, best = -1;
      for (let i = 0; i < cnt; i++) {
        const o = i * 3, x = i ? s.px[i - 1] : hx, y = i ? s.py[i - 1] : hy, z = i ? s.pz[i - 1] : hz, an = i ? Math.min(1, s.age[i - 1] / LIFE) : 0;
        // 切线：指向前一个点（更靠近格栅口）的方向，取前后两个邻居的中差。格栅口那一点用最新两个采样点来算：
        // 补采样点的那一帧它和最新的采样点重合，中差会退化成 0，带子的展开方向就会跟着每两帧变一次
        let dx = 0, dy = 0, dz = 0;
        if (i === 0) {
          if (s.n >= 2) { dx = s.px[0] - s.px[1]; dy = s.py[0] - s.py[1]; dz = s.pz[0] - s.pz[1]; } else { dx = hx - s.px[0]; dy = hy - s.py[0]; dz = hz - s.pz[0]; }
        } else {
          const a = i > 1 ? i - 2 : -1, ax = a < 0 ? hx : s.px[a], ay = a < 0 ? hy : s.py[a], az = a < 0 ? hz : s.pz[a];
          if (i < s.n) { dx = ax - s.px[i]; dy = ay - s.py[i]; dz = az - s.pz[i]; } else { dx = ax - x; dy = ay - y; dz = az - z; }
        }
        const dl = Math.hypot(dx, dy, dz);
        if (dl > 1e-5) { _t[o] = dx / dl; _t[o + 1] = dy / dl; _t[o + 2] = dz / dl; }
        else if (i) { _t[o] = _t[o - 3]; _t[o + 1] = _t[o - 2]; _t[o + 2] = _t[o - 1]; }
        else { _t[o] = 0; _t[o + 1] = 0; _t[o + 2] = -1; }
        // 正对镜头的方向（垂直于切线与视线）与程度：1 = 带子正对镜头，0 = 轨迹端对镜头
        const vx = cx - x, vy = cy - y, vz = cz - z, vl = Math.hypot(vx, vy, vz) || 1;
        const nx = _t[o + 1] * vz - _t[o + 2] * vy, ny = _t[o + 2] * vx - _t[o] * vz, nz = _t[o] * vy - _t[o + 1] * vx, nl = Math.hypot(nx, ny, nz), sa = Math.min(1, nl / vl);
        if (nl > 1e-4 * vl) { _n[o] = nx / nl; _n[o + 1] = ny / nl; _n[o + 2] = nz / nl; } else { _n[o] = 0; _n[o + 1] = 0; _n[o + 2] = 0; }
        _sa[i] = sa; _d[i] = vl; _p[o] = x; _p[o + 1] = y; _p[o + 2] = z; _hw[i] = W0 + (W1 - W0) * Math.sqrt(an);
        if (sa > best) { best = sa; anchor = i; } // 从最正对镜头的那一点展开：这一点附近带子正对镜头，方向不依赖轨迹的走向
      }
      const ao = anchor * 3;
      if (best > 1e-3) { _a[ao] = _n[ao]; _a[ao + 1] = _n[ao + 1]; _a[ao + 2] = _n[ao + 2]; } else { _a[ao] = 1; _a[ao + 1] = 0; _a[ao + 2] = 0; }
      spread(anchor, -1, -1); spread(anchor, cnt, 1);
      let lx = hx, ly = hy, lz = hz, la = 0;
      for (let i = 0; i <= MAX; i++) {
        const o = (s.v0 + i * 2) * 3, q = o;
        if (i < cnt) {
          const j = i * 3, x = _p[j], y = _p[j + 1], z = _p[j + 2], an = i ? Math.min(1, s.age[i - 1] / LIFE) : 0, hw = _hw[i], ax = _a[j], ay = _a[j + 1], az = _a[j + 2];
          // 端对镜头的那一段淡出（带子这时只剩一条线，看不出体积）；展开方向来不及跟上视线的那一段也淡出；
          // 贴到镜头跟前的那一段同样淡出：跑动时轨迹的远端会从镜头身边掠过，不让它糊住画面；
          // 快飘到翅膀位置的那一段也淡出：到 MAX_D 时正好淡完，热气不会越过翅膀
          const face = Math.min(1, Math.abs(ax * _n[j] + ay * _n[j + 1] + az * _n[j + 2]));
          const vis = smooth(0.12, 0.42, _sa[i]) * (1 - smooth(0.5, 1.0, Math.acos(face))) * smooth(0.6, 2.4, _d[i]) * (1 - smooth(0.72 * MAX_D, MAX_D, Math.hypot(x - hx, y - hy, z - hz)));
          pos[o] = x - ax * hw; pos[o + 1] = y - ay * hw; pos[o + 2] = z - az * hw;
          pos[o + 3] = x + ax * hw; pos[o + 4] = y + ay * hw; pos[o + 5] = z + az * hw;
          uv[q] = -1; uv[q + 1] = an; uv[q + 2] = vis; uv[q + 3] = 1; uv[q + 4] = an; uv[q + 5] = vis;
          lx = x; ly = y; lz = z; la = an;
        } else { // 用不上的点收成零面积
          pos[o] = pos[o + 3] = lx; pos[o + 1] = pos[o + 4] = ly; pos[o + 2] = pos[o + 5] = lz;
          uv[q] = -1; uv[q + 1] = la; uv[q + 2] = 0; uv[q + 3] = 1; uv[q + 4] = la; uv[q + 5] = 0;
        }
      }
    }
    this.geo.setDrawRange(0, any ? this.geo.index.count : 0);
    if (any) { this.geo.attributes.position.needsUpdate = true; this.geo.attributes.aUv.needsUpdate = true; }
  }

  dispose() { this.mesh.removeFromParent(); this.geo.dispose(); this.mat.dispose(); }
}
