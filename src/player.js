// 键盘鼠标输入与玩家控制：第三人称越肩相机、瞄准、射击反馈、死亡镜头与观战镜头
import * as THREE from 'three';
import { raycast } from './physics.js';
import { clamp, clamp01, damp, lerp, rand, smooth, dirFromYawPitch } from './util.js';
import { BotBrain } from './ai.js';

export class Input {
  constructor(el) {
    this.el = el;
    this.keys = new Set(); this.hits = new Set();
    this.mdx = 0; this.mdy = 0;
    this.btn = [false, false, false];
    this.locked = false;
    this.onKey = null; this.onKeyUp = null; this.onLock = null; this.onMouseDown = null;
    window.addEventListener('keydown', (e) => {
      if (e.code === 'Tab' || e.code === 'Space' || (e.code.startsWith('Arrow') && this.locked)) e.preventDefault();
      if (e.repeat) return;
      this.keys.add(e.code); this.hits.add(e.code);
      if (this.onKey) this.onKey(e.code, e);
    });
    window.addEventListener('keyup', (e) => { this.keys.delete(e.code); if (this.onKeyUp) this.onKeyUp(e.code); });
    window.addEventListener('blur', () => { this.keys.clear(); this.btn.fill(false); });
    el.addEventListener('mousedown', (e) => { this.btn[e.button] = true; if (this.onMouseDown) this.onMouseDown(e); });
    window.addEventListener('mouseup', (e) => { this.btn[e.button] = false; });
    window.addEventListener('mousemove', (e) => { if (this.locked) { this.mdx += e.movementX || 0; this.mdy += e.movementY || 0; } });
    el.addEventListener('contextmenu', (e) => e.preventDefault());
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === el;
      if (!this.locked) { this.btn.fill(false); this.keys.clear(); }
      if (this.onLock) this.onLock(this.locked);
    });
  }
  down(c) { return this.keys.has(c); }
  hit(c) { return this.hits.has(c); }
  lock() { try { const p = this.el.requestPointerLock(); if (p && p.catch) p.catch(() => {}); } catch (e) { /* 忽略 */ } }
  unlock() { if (document.pointerLockElement) document.exitPointerLock(); }
  endFrame() { this.hits.clear(); this.mdx = 0; this.mdy = 0; }
}

const _d = new THREE.Vector3(), _t = new THREE.Vector3(), _t1 = new THREE.Vector3(), _u = new THREE.Vector3(), _lead = new THREE.Vector3();
const _q = new THREE.Quaternion(), _e = new THREE.Euler();

// 阵亡镜头：前 3 秒停在尸体处，重生前的最后 1 秒切成俯瞰全图；复活后从俯瞰视角推到人物身后
const OVERVIEW_LEAD = 1;
const ZOOM_DUR = 1.3;
const MECH_SEQ_LOOK = -0.1; // 召唤机甲期间视线略微下压的角度（弧度）：小鬼让到身后、起跳、俯冲全程都在画面里

// 击杀者轮廓的红色高亮：只在玩家阵亡期间出现。做法是给凶手模型套一层「反面外壳」——
// 同一份几何体沿平滑法线朝外推一点、只画背面：被人物自己挡住的部分看不见，露出来的就是贴着人物轮廓的一圈红边。
// 只留最外面一圈：外壳画之前先把凶手本体（不外推）的投影用模板缓冲标记出来（见 maskMaterial），
// 外壳只在「没被本体盖住」的像素上落笔——手臂、武器挡在身体前面时露出来的那些内圈红边因此全部消失。
const OUT_PX = 3;     // 轮廓线粗细（屏幕像素）：远近都是这个粗细
const OUT_MIN = 0.02; // 世界空间里的下限（米）：离得很近时不至于细得看不见
const OUT_MAX = 0.4;  // 世界空间里的上限（米）：离得极远时不至于把整个人盖住
// x = 像素数 × 2 / 画面高度（着色器里再除以视野系数、乘以深度，就是这一深度上这么多像素对应的米数），y / z = 下限 / 上限
const OUT_U = { value: new THREE.Vector3(2 * OUT_PX / 900, OUT_MIN, OUT_MAX) };
let _outMat = null;
function outlineMaterial() {
  if (_outMat) return _outMat;
  const m = new THREE.MeshBasicMaterial({ color: 0xff2a2a, side: THREE.BackSide, toneMapped: false, fog: false });
  // 模板测试：本体标记过的像素（模板值 1）不画，只留下本体轮廓之外的那一圈；模板值本身不改
  m.stencilWrite = true; m.stencilFunc = THREE.NotEqualStencilFunc; m.stencilRef = 1;
  m.stencilFail = m.stencilZFail = m.stencilZPass = THREE.KeepStencilOp;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uOut = OUT_U;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nattribute vec3 aOutN;\nuniform vec3 uOut;')
      .replace('#include <project_vertex>',
        'vec4 mvPosition = modelViewMatrix * vec4( transformed, 1.0 );\n'
        + 'float outW = clamp( -mvPosition.z * uOut.x / projectionMatrix[1][1], uOut.y, uOut.z );\n'
        + 'mvPosition.xyz += normalMatrix * aOutN * outW;\n'
        + 'gl_Position = projectionMatrix * mvPosition;');
  };
  m.customProgramCacheKey = () => 'killerOutline';
  return (_outMat = m);
}
let _maskMat = null;
/**
 * 本体标记材质：把凶手本体的投影写进模板缓冲（值 1），外壳据此只画在本体之外。
 * 不写颜色、不做深度测试：被墙挡住的部位同样算进轮廓里（那里的外壳本来就被墙挡住）。
 */
function maskMaterial() {
  if (_maskMat) return _maskMat;
  const m = new THREE.MeshBasicMaterial({ colorWrite: false, depthTest: false, depthWrite: false, side: THREE.DoubleSide });
  m.stencilWrite = true; m.stencilFunc = THREE.AlwaysStencilFunc; m.stencilRef = 1; m.stencilZPass = THREE.ReplaceStencilOp;
  return (_maskMat = m);
}
/**
 * 给几何体算一份描边用的外推方向（aOutN）：同一位置上的顶点，把各个面的法线各算一次、求平均，再按棱角的尖锐程度加长。
 * 方块、圆柱这类硬边模型沿面法线外推会在棱上裂开，描边断成一截一截；沿平均方向外推才是连续的一圈，
 * 而且各个面外推的距离一致，描边粗细均匀。正反两面叠在一起的薄片（平均下来是 0）各自沿自己的法线走。
 */
function outlineDirs(geo) {
  const pos = geo.attributes.position, nor = geo.attributes.normal, cnt = pos.count;
  const keys = new Float64Array(cnt), order = new Uint32Array(cnt);
  for (let i = 0; i < cnt; i++) {
    // 位置量化到 1 毫米后拼成一个整数键（部件局部坐标在 ±30 米以内）
    const ix = Math.round(pos.getX(i) * 1000) + 32768, iy = Math.round(pos.getY(i) * 1000) + 32768, iz = Math.round(pos.getZ(i) * 1000) + 32768;
    keys[i] = ix * 4294967296 + iy * 65536 + iz;
    order[i] = i;
  }
  order.sort((a, b) => keys[a] - keys[b]);
  const out = new Float32Array(cnt * 3), acc = [];
  for (let s = 0; s < cnt;) {
    let e = s + 1;
    while (e < cnt && keys[order[e]] === keys[order[s]]) e++;
    acc.length = 0; // 同一个位置上的每个不同法线：前三个是它自己，后三个是累加和
    for (let k = s; k < e; k++) {
      const i = order[k], nx = nor.getX(i), ny = nor.getY(i), nz = nor.getZ(i);
      let f = -1;
      for (let j = 0; j < acc.length; j += 6) if (Math.abs(acc[j] - nx) < 0.02 && Math.abs(acc[j + 1] - ny) < 0.02 && Math.abs(acc[j + 2] - nz) < 0.02) { f = j; break; }
      if (f < 0) acc.push(nx, ny, nz, nx, ny, nz); else { acc[f + 3] += nx; acc[f + 4] += ny; acc[f + 5] += nz; }
    }
    let sx = 0, sy = 0, sz = 0;
    for (let j = 0; j < acc.length; j += 6) { sx += acc[j + 3]; sy += acc[j + 4]; sz += acc[j + 5]; }
    const len = Math.hypot(sx, sy, sz), ok = len > 0.3;
    let m = 1;
    if (ok) {
      sx /= len; sy /= len; sz /= len;
      let d = 0;
      for (let j = 0; j < acc.length; j += 6) d += sx * acc[j] + sy * acc[j + 1] + sz * acc[j + 2];
      m = Math.min(2, 1 / Math.max(0.5, d / (acc.length / 6))); // 棱越尖，外推方向要越长，各个面才会平移同样的距离
    }
    for (let k = s; k < e; k++) {
      const i = order[k];
      if (ok) { out[i * 3] = sx * m; out[i * 3 + 1] = sy * m; out[i * 3 + 2] = sz * m; }
      else { out[i * 3] = nor.getX(i); out[i * 3 + 1] = nor.getY(i); out[i * 3 + 2] = nor.getZ(i); }
    }
    s = e;
  }
  return new THREE.BufferAttribute(out, 3);
}

// 开场镜头（进入对局时播放）：俯瞰全图 → 俯冲到对手方那段路的正中前方（路的正中是画面正中）→ 展示片刻后立刻加速、边转身沿一条圆弧低空飞回己方 →
// 边减速边转回朝向对手方，直接停在越肩视角上：最后一段的转速先拉到 500°/秒 的峰值，再跟着车速一起收住，机位到位的那一刻正好转完。
// 全程平移与旋转重叠、速度连续，没有停留，也没有单独的推镜。
const INTRO_SINK = 0.05;  // 俯瞰时下沉的比例：匀加速下沉，末速度接上俯冲
const INTRO_OVER = 0.8;   // 俯瞰全图
const INTRO_DIVE = 1.5;   // 俯冲到对手方面前；视线同时从正下方转向对手
const INTRO_ACC = 0.6;    // 飞回：加速段（展示完立刻加速）
const INTRO_DEC = 0.8;    // 飞回：减速段（一直减到停在越肩机位上）：只占最后 0.8 秒，镜头带着速度飞到玩家身后再快速收住
const INTRO_V0 = 2;       // 落地瞬间的速度（米/秒）：俯冲结束时已经在向后退，直接接上飞回
const INTRO_CRUISE = 16;  // 飞回：巡航速度（米/秒），路线越长飞得越久；路线短于约 28 米时受飞回时长下限限制，实际略低于这个值
const INTRO_SWEEP_MIN = 2.6, INTRO_SWEEP_MAX = 5.6; // 飞回时长的下限 / 上限（秒）：下限保证两次转身之间还有一小段正对行进方向（两次转身共 0.2 + 1.5 + 0.8 秒，再留 0.1 秒）
const INTRO_TURN = 1.5;   // 第一次转身（转向行进方向）：与加速段重叠
const INTRO_TURN2 = 0.8;  // 第二次转身（转回朝向对手方）：占最后 0.8 秒，与减速段重叠；转速先拉到峰值再跟着车速收住（见 introEndTurn），快速切入操作视角
const INTRO_END_PEAK = 500; // 最后一段转身的峰值角速度（度/秒）：从巡航时的角速度线性拉到这里，保持 2 帧，再线性回落
const INTRO_END_HOLD = 2 / 48; // 峰值保持多久（占这一段的比例）：2 帧——逐帧量出来的峰值正好是 INTRO_END_PEAK
const INTRO_END_UP = 11 / 48;  // 峰值从这一段的第几帧开始（0.18 秒）：起步与回落的角加速度大致相等
const INTRO_END_U1 = 0.44;     // 回落到「跟着车速一起收」的时间比例（0.35 秒）
const INTRO_END_KMIN = 0.3;    // 收尾阶段转速占「按路程匀速转」的比例下限：转身很小时把峰值压低，保证收尾阶段仍在正转
const INTRO_TURN_RAMP = 0.25; // 第一次转身的起步 / 收尾各用多久过渡到匀速（中间匀速转）
const INTRO_LOCK = 0.6;   // 俯冲进行到这个比例时视线已经对准路的正中（之后直到落地后的一小段时间，它都在画面正中）
const INTRO_HOLD = 0.2;   // 落地后视线继续对着路的正中多久（此时镜头只以 2 米/秒慢退，算作展示；之后才加速）
const INTRO_SETTLE = 0.3; // 最后这段时间把机位、视线、视野收敛到实时算出的越肩机位
const INTRO_FOV = 60;     // 展示对手方时的视野：比操作视角略窄，比原先的 50° 宽，能把两侧排开的对手都收进来
const INTRO_LOW = 4;      // 落在对手方那段路的正中前方时的机位高度（约 4 米）
const INTRO_HIGH = 4;     // 飞过地图时的机位高度
const INTRO_CHEST = 1.25; // 视线对准的高度（胸口高度）
/** 开场镜头各阶段的时长（秒）：测试按它取时间点 */
export const INTRO_T = { over: INTRO_OVER, dive: INTRO_DIVE, turn: INTRO_TURN, turn2: INTRO_TURN2, ramp: INTRO_TURN_RAMP, hold: INTRO_HOLD, settle: INTRO_SETTLE, show: INTRO_OVER + INTRO_DIVE, acc: INTRO_ACC, dec: INTRO_DEC };
/** 开场镜头最后一段转身的转速安排：峰值角速度（度/秒）、峰值从第几帧开始 / 保持几帧、多久之后跟着车速一起收、收尾比例的下限 */
export const INTRO_END = { peak: INTRO_END_PEAK, up: INTRO_END_UP, hold: INTRO_END_HOLD, u1: INTRO_END_U1, kMin: INTRO_END_KMIN };
/** 开场镜头时长（秒）：俯瞰 + 俯冲 + 飞回己方（路线长 L 米：加速 → 匀速 → 减速，巡航速度固定） */
export function introDur(L) {
  return INTRO_T.show + clamp(INTRO_HOLD + (INTRO_ACC + INTRO_DEC) / 2 + (L - INTRO_V0 * INTRO_HOLD - INTRO_V0 * INTRO_ACC / 2) / INTRO_CRUISE, INTRO_SWEEP_MIN, INTRO_SWEEP_MAX);
}
/** 最后一段（减速 + 第二次转身）的转速安排。a：起步那一刻的角速度占「按路程匀速转」的比例——巡航时镜头跟着行进方向转，起步要接上；
 *  turn2：这一段要转过的角度（弧度）。返回的 gmax 是峰值转速占「按路程匀速转」的比例（峰值角速度固定为 INTRO_END_PEAK），
 *  k 是收尾阶段转速占「按路程匀速转」的比例，由「机位到位时正好转完」算出。 */
export function introEndPlan(a, turn2) {
  const ua = INTRO_END_UP, ub = ua + INTRO_END_HOLD, u1 = INTRO_END_U1;
  const g1 = 1 - 3 * u1 * u1 + 2 * u1 * u1 * u1, p1 = 2 * u1 - 2 * u1 * u1 * u1 + u1 * u1 * u1 * u1; // 车速（占巡航速度的比例）与路程进度在 u1 处的值
  const den = g1 * (u1 - ub) + (1 - p1), g0 = a;
  let gmax = Math.max(g0, INTRO_END_PEAK * Math.PI / 180 * INTRO_TURN2 / (2 * Math.abs(turn2)));
  let k = (1 - (g0 + gmax) * ua - 2 * gmax * (ub - ua) - gmax * (u1 - ub)) / den;
  if (k < INTRO_END_KMIN) { gmax = (1 - g0 * ua - INTRO_END_KMIN * den) / (ua + 2 * (ub - ua) + (u1 - ub)); k = INTRO_END_KMIN; } // 转身太小：压低峰值，保证收尾阶段仍在正转
  return { g0, gmax, ua, ub, u1, k };
}
/** 最后一段的转身进度：u（这一段的时间进度 0 → 1）时，剩余转角已经转完多少（0 → 1）。
 *  转速先从 q.g0 线性拉到峰值 q.gmax（保持 2 帧），再线性回落到「跟着车速一起收」——之后剩余转角与剩余路程成正比（比例 q.k），机位到位的那一刻正好转完。 */
export function introEndTurn(u, q) {
  if (u <= q.ua) return 2 * q.g0 * u + (q.gmax - q.g0) * u * u / q.ua;
  const ea = (q.g0 + q.gmax) * q.ua + 2 * q.gmax * (q.ub - q.ua); // 峰值结束时的进度
  if (u <= q.ub) return ea - 2 * q.gmax * (q.ub - u);
  const g1 = q.k * (1 - 3 * q.u1 * q.u1 + 2 * q.u1 * q.u1 * q.u1);
  if (u <= q.u1) { const x = u - q.ub; return ea + 2 * q.gmax * x - (q.gmax - g1) * x * x / (q.u1 - q.ub); }
  const v = u - q.u1, p1 = 2 * q.u1 - 2 * q.u1 * q.u1 * q.u1 + q.u1 * q.u1 * q.u1 * q.u1;
  return ea + (q.gmax + g1) * (q.u1 - q.ub) + q.k * (2 * v - 2 * (u * u * u - q.u1 * q.u1 * q.u1) + (u * u * u * u - q.u1 * q.u1 * q.u1 * q.u1));
}
/** 五次缓动：给定起点 / 终点的位置、速度、加速度（都按 0 → 1 的进度计），返回进度 u 处的位置 */
function quintic(p0, v0, a0, p1, v1, a1, u) {
  const d = p1 - p0, u2 = u * u, u3 = u2 * u;
  return p0 + v0 * u + 0.5 * a0 * u2 + (10 * d - 6 * v0 - 1.5 * a0 - 4 * v1 + 0.5 * a1) * u3
    + (-15 * d + 8 * v0 + 1.5 * a0 + 7 * v1 - a1) * u2 * u2 + (6 * d - 3 * v0 - 0.5 * a0 - 3 * v1 + 0.5 * a1) * u3 * u2;
}
/** Catmull-Rom 插值（一阶连续）：在相邻采样点 i 与 i+1 之间按 k 取值。路线按 0.5 米采样，线性插值会让角速度呈阶梯状；
 *  两端用单侧切线，起点处的斜率正好是俯冲的末速度 */
function cr(A, i, k) {
  const n = A.length - 1, p1 = A[i], p2 = A[i + 1];
  const p0 = i > 0 ? A[i - 1] : 2 * p1 - p2, p3 = i + 2 <= n ? A[i + 2] : 2 * p2 - p1;
  return p1 + 0.5 * (p2 - p0) * k + (p0 - 2.5 * p1 + 2 * p2 - 0.5 * p3) * k * k + (1.5 * p1 - 0.5 * p0 - 1.5 * p2 + 0.5 * p3) * k * k * k;
}
/** 接近匀速的缓动：起步、收尾各用 a（占全程的一小段）过渡，中间匀速。u 从 0 到 1，速度连续、没有突变 */
function steady(u, a) {
  u = clamp01(u);
  const v = 1 / (1 - a);
  if (u < a) return v * u * u / (2 * a);
  if (u > 1 - a) return 1 - v * (1 - u) * (1 - u) / (2 * a);
  return v * (u - a / 2);
}
/** smoothstep 的积分：∫₀ᵘ (3x² − 2x³) dx */
const R = (u) => u * u * u - 0.5 * u * u * u * u;
/** 飞回己方时，t 时刻已经走过的路程：展示（慢退）→ 加速 → 匀速 → 减速，减速到 0 时正好停在越肩机位上（路线长 L 米，总时长 T 秒） */
function sweepS(L, T, t) {
  const a = INTRO_ACC, d = INTRO_DEC, s0 = INTRO_V0 * INTRO_HOLD;
  const vp = (L - s0 - INTRO_V0 * a * 0.5) / (T - INTRO_HOLD - (a + d) * 0.5); // 巡航速度
  if (t <= INTRO_HOLD) return INTRO_V0 * t;
  if (t < INTRO_HOLD + a) return s0 + INTRO_V0 * (t - INTRO_HOLD) + (vp - INTRO_V0) * a * R((t - INTRO_HOLD) / a);
  const s1 = s0 + (INTRO_V0 + vp) * a * 0.5;
  if (t < T - d) return s1 + vp * (t - INTRO_HOLD - a);
  const u = Math.min(1, (t - (T - d)) / d);
  return Math.min(L, s1 + vp * (T - INTRO_HOLD - a - d) + vp * d * (u - R(u)));
}
/** 转身：从起点转过 ang 弧度，用时 D 秒。角速度是「起步 r 秒过渡到匀速 → 匀速 → 收尾 r 秒过渡」：过渡段按 smoothstep 变化
 *  （加速度连续），中间严格匀速。w0 / w1 是转身开始前、结束后的角速度（弧度/秒），两端与它们衔接，没有突变。
 *  返回 t 时刻（0 ≤ t ≤ D）已经转过的角度 */
function turnAngle(t, ang, D, r, w0, w1) {
  const wp = (ang - r * (w0 + w1) / 2) / (D - r); // 匀速段的角速度：总角度 = 两段过渡（各取两端角速度的平均）+ 匀速段
  return w0 * t + (wp - w0) * (r * R(clamp01(t / r)) + Math.max(0, t - r)) + (w1 - wp) * r * R(clamp01((t - (D - r)) / r));
}
/** 俯瞰全图的机位：从正上方垂直向下看，画面上方是北（-z），和小地图一致 */
export function overviewPose(aspect) {
  const fov = 41;
  const halfH = Math.max(36.5, 49 / aspect); // 纵向盖住 z ∈ [-34, 34]，横向盖住 x ∈ [-46, 46]
  return { x: 0, y: halfH / Math.tan(fov * Math.PI / 360), z: 0.5, fov };
}

// 船长大招的俯瞰瞄准机位：同样从正上方垂直向下看，但比全图俯瞰近得多——只盖住地图的一小块
// （纵向半高 21 米，16:9 下横向半宽约 37 米），视野中心可以用 WASD 在地图里平移；画面上方同样是北（-z）
const AIM_FOV = 41, AIM_HALF_H = 21;
/** WASD 平移视野的速度（米/秒）与起步 / 收住时的阻尼 */
const AIM_PAN = 20, AIM_PAN_DAMP = 10;
/** 炮击炸倒了敌人：落地后在俯瞰里多停留多久（秒），看一眼战果再推回人物身后 */
const KILL_STAY = 0.5;
/** 光标顶到屏幕边缘时视野跟着平移：离屏幕边缘这么多像素以内算「顶到边」，越靠外越快，到边最快 */
const EDGE_PX = 28;
/** 视野中心能平移的范围：视野不超出地图（屏幕比地图还宽时固定在正中） */
function aimSpan(lo, hi, half) { return lo + half <= hi - half ? [lo + half, hi - half] : [(lo + hi) / 2, (lo + hi) / 2]; }

/** 阵亡面板统计最近多少秒内受到的伤害 */
const DMG_WIN = 20;
/** 伤害类型名：info.kind 是技能 / 状态时直接翻译；是投射物时换成攻击者用的武器名 */
const DMG_KIND = { burn: '灼烧', zone: '范围伤害', shock: '电击', explosion: '爆炸', dash: '冲撞', spin: '旋转扫射', flash: '致盲闪光', pot: '阳光花盆', orb: '震荡光球', cherry: '樱桃炸弹', citron: '柑橘炮弹', grenade: '手雷', barrel: '油桶', spud: '土豆地雷', cobBig: '玉米加农炮', cobSmall: '玉米火箭炮', rocket: '火箭弹', void: '坍缩奇点' };
function dmgKind(from, info) {
  const k = info && info.kind, c = from && from.cls, w = c && c.weapon;
  if (k === 'laser') return w && w.type === 'beam' ? w.name : '无人机激光'; // 香橼的激光是武器，海盗无人机的激光是技能
  if (k === 'stream') return from && from.gun && from.gun.type === 'stream' ? from.gun.name : '喷射';
  if (k === 'melee') return w && w.type === 'melee' ? w.name : '近战';
  if (from && from.rapid && from.rapid.kind === k) return c.ult ? c.ult.name : '终极技能'; // 仙人掌「针雨」期间打出的针刺
  if (c) {
    if (from.gun && from.gun.kind === k) return from.gun.name;
    if (c.weaponAlt && c.weaponAlt.kind === k) return c.weaponAlt.name;
    if (w && w.kind === k) return w.name;
    if (c.ult && c.ult.id === k) return c.ult.name; // 终极技能的投射物与技能同名（小鬼的奇点弹 kind 是 'void'）
  }
  return DMG_KIND[k] || k || '其他';
}

/** 火箭跳升空时：视线最多下压多少弧度、镜头同时拉远多少米；镜头摆位方向只跟着下压多少。
 *  视线压得多、镜头抬得少：人物留在画面上半，脚下喷出的玉米粒和被砸的敌人落在画面下半 */
const DIVE_PITCH = 0.67, DIVE_BACK = 1.8, DIVE_PLACE = 0.3;

export class PlayerController {
  constructor(game) {
    this.game = game;
    this.ch = null;
    this.yaw = 0; this.pitch = 0;
    this.sens = 1; this.invertY = false; this.baseFov = 64;
    this.adsT = 0; this.back = 3.3;
    this.kickP = 0; this.kickY = 0; this.fovKick = 0;
    this.dir = new THREE.Vector3(0, 0, 1);
    this.aimEnemy = false; this.aimTarget = null; this.aimDist = 100; this.spread = 0.02;
    this.deathT = 0; this.killer = null;
    this.auto = false;
    this.spec = null; this.specT = 0; this.specYaw = 0;
    this.view = null; // 阵亡后的观战模式（见 spectate.js，由 game.js 创建）
    this.hurtT = 0; this.hurtDir = 0;
    this.adsFov = 50;
    this.dmgLog = [];
    this.died = false; // 阵亡过、还没重生：下一次出生要从当前机位推镜过来
    this.joinNow = false; // 读秒结束后按了空格：立即加入战场
    this.zoomT = -1; // ≥ 0 表示正在推镜（从俯瞰视角落到人物身后）
    this.zoomFrom = { pos: new THREE.Vector3(), quat: new THREE.Quaternion(), up: new THREE.Vector3(), look: new THREE.Vector3(), fov: 41 };
    this.focus = new THREE.Vector3(); // 阵亡 / 俯瞰镜头正在注视的点：推镜时作为视线起点
    this.intro = null; // 开场镜头的状态；非空表示正在播放（见 startIntro）
    this.zoomDur = ZOOM_DUR; // 推镜时长：复活固定 1.3 秒，开场镜头用自己的
    /** 这条命（上次出生以来）的战绩：造成伤害、击杀、助攻；阵亡面板用，出生时清零 */
    this.life = { dmg: 0, kills: 0, assists: 0 };
    this.outlined = []; // 击杀者轮廓的外壳（只在阵亡期间存在）
    // 外壳材质要到第一次阵亡才用得上：放一个隐藏的占位网格，让预编译提前把着色器编好，第一次阵亡时不卡顿
    const warm = new THREE.Mesh(new THREE.BufferGeometry().setAttribute('position', new THREE.BufferAttribute(new Float32Array(9), 3)), outlineMaterial());
    warm.visible = false; warm.frustumCulled = false; warm.userData.noAO = true;
    game.scene.add(warm);
    const warmMask = new THREE.Mesh(warm.geometry, maskMaterial()); // 本体标记材质同理
    warmMask.visible = false; warmMask.frustumCulled = false; warmMask.userData.noAO = true;
    game.scene.add(warmMask);
    this.dive = 0; // 火箭跳升空时镜头额外下压的角度（弧度）：推进期间压下去，落地前后回正
    this.blastP = 0; // 加农炮后坐：镜头被掀起的角度（弧度），出膛瞬间最大，随后自动回正（不改玩家自己的瞄准角度）
    this.mechCamK = 0; this.mechSeqK = 0; // 机甲空投：取景过渡（0 小鬼 → 1 机甲）与召唤期间的额外拉远（见 camera）
    this.ov = null; // 船长大招「定点炮击」的俯瞰瞄准状态（见 enterBarrage / updateOverview）；非空表示正在俯瞰
  }

  setCharacter(ch) {
    if (this.view) this.view.close(); // 观战只在阵亡期间存在：换人 / 重开时收掉
    this.ch = ch;
    this.dmgLog.length = 0;
    this.resetLife();
    if (this.game.post) this.game.post.setDof(0);
    if (ch) {
      this.yaw = ch.yaw; this.pitch = 0; this.auto = false;
      this.adsFov = ch.classId === 'spike' ? 26 : ch.gun.type === 'stream' ? 54 : 48;
    }
    this.adsT = 0; this.back = 3.3; this.kickP = 0; this.kickY = 0;
    this.deathT = 0; this.killer = null;
    this.zoomT = -1; this.joinNow = false; this.intro = null; this.zoomDur = ZOOM_DUR;
    this.leaveOverview(false); // 换人 / 重开：退出俯瞰瞄准
    this.clearKillerOutline();
    if (!ch) this.died = false;
    this.dive = 0; this.blastP = 0; this.mechCamK = 0; this.mechSeqK = 0;
  }
  onSpawn(ch) {
    const ai = !!(this.view && this.view.active && this.view.managed); // AI 托管中：观战不收，镜头继续由 SpectateMode 接管
    if (this.view && !ai) this.view.close(); // 重生：观战结束，镜头从当前机位推到人物身后
    this.yaw = ch.yaw; this.pitch = 0; this.back = 0.6; this.kickP = 0; this.kickY = 0; this.deathT = 0; this.killer = null;
    this.dive = 0; this.blastP = 0; this.mechCamK = 0; this.mechSeqK = 0;
    this.dmgLog.length = 0;
    this.clearKillerOutline(); // 红色轮廓只留到阵亡为止
    this.leaveOverview(false);
    // 复活：从当前机位（俯瞰全图；阵亡途中换职业时是阵亡镜头）无缝推到人物身后
    this.zoomDur = ZOOM_DUR;
    if (this.died && !ai) {
      const cam = this.game.camera, f = this.zoomFrom;
      f.pos.copy(cam.position); f.quat.copy(cam.quaternion); f.fov = cam.fov;
      f.up.set(0, 1, 0).applyQuaternion(cam.quaternion);
      f.look.copy(this.focus);
      this.zoomT = 0;
    }
    this.died = false;
    this.resetLife();
  }
  /** 从 AI 托管接管回来（观战满 10 秒后由电脑代打，退出观战时调用）：镜头从当前机位推到人物身后，之后由玩家自己操作 */
  takeOver() {
    const ch = this.ch, cam = this.game.camera, f = this.zoomFrom;
    if (!ch || !ch.alive) return;
    this.yaw = ch.yaw; this.pitch = ch.pitch; this.back = 0.6; this.kickP = 0; this.kickY = 0;
    f.pos.copy(cam.position); f.quat.copy(cam.quaternion); f.fov = cam.fov;
    f.up.set(0, 1, 0).applyQuaternion(cam.quaternion);
    f.look.copy(this.focus);
    this.zoomDur = ZOOM_DUR; this.zoomT = 0;
  }
  /** 推镜进度 0 → 1（不在推镜时恒为 1） */
  get zoomK() { return this.zoomT >= 0 ? clamp(this.zoomT / this.zoomDur, 0, 1) : 1; }
  /** 听音位置：正常是相机位置；阵亡 / 俯瞰 / 推镜期间用角色位置，镜头飞到高空时声音不会跟着变远 */
  ear(out) {
    const ch = this.ch;
    if (this.view && this.view.active) return out.copy(this.game.camera.position); // 观战：听音位置跟着镜头走
    if (this.ov) return out.set(this.ov.px, 1, this.ov.pz); // 俯瞰瞄准时听音位置跟着光标走：炮击落在哪里都是全音量
    return ch && (!ch.alive || this.zoomT >= 0) ? out.copy(ch.pos) : out.copy(this.game.camera.position);
  }
  /** 听音朝向：俯瞰时画面上方是北（-z），左右声像按这个朝向算 */
  earYaw() { if (this.view && this.view.active) return this.view.camYaw(); return this.ov ? Math.PI : this.yaw; }
  resetLife() { this.life.dmg = 0; this.life.kills = 0; this.life.assists = 0; }
  /** 阵亡面板用：这条命的战绩（造成伤害按实际扣掉的血量算，与计分板的「伤害」同一口径） */
  lifeStats() { const l = this.life; return { dmg: l.dmg, kills: l.kills, assists: l.assists }; }
  /** 武器开火：镜头后坐上跳 + 视野轻震 */
  onShoot(w) {
    const k = w.recoil || 0.5;
    this.kickP += k * 0.0085 * (this.adsT > 0.5 ? 0.6 : 1);
    this.kickY += rand(-1, 1) * k * 0.003;
    this.fovKick = Math.min(2.2, this.fovKick + k * 0.5);
  }
  /** 加农炮出膛：镜头被后坐力猛地掀起再回正，视野瞬间拉广并震动（k 是强度） */
  onBlast(k = 1) {
    this.blastP = Math.max(this.blastP, 0.12 * k);
    this.fovKick = Math.min(6, this.fovKick + 3.4 * k);
    this.game.fx.shake(0.45 * k);
  }
  onHit(head, kill) { this.game.hud.hit(head, kill); }
  onDeath(killer) { this.leaveOverview(false); this.deathT = 0; this.died = true; this.killer = killer && killer !== this.ch ? killer : null; this.game.hud.onDeath(this.ch, killer); }
  onHurt(amount, from) {
    this.hurtT = 0.6;
    if (from && from.pos && this.ch) this.hurtDir = Math.atan2(from.pos.x - this.ch.pos.x, from.pos.z - this.ch.pos.z);
    this.game.fx.shake(Math.min(0.5, 0.08 + amount * 0.006));
  }
  /** 记下玩家受到的每一次伤害（阵亡时汇总成「最近 20 秒的伤害来源」）；超过 20 秒的旧记录顺手丢掉 */
  logDamage(amount, from, info) {
    const log = this.dmgLog, now = this.game.time;
    while (log.length && now - log[0].t > DMG_WIN) log.shift();
    log.push({ t: now, amount, who: from && from !== this.ch ? from : null, kind: dmgKind(from, info) });
    if (log.length > 400) log.splice(0, log.length - 400);
  }
  /** 阵亡面板用：最近 20 秒受到的伤害，按来源分组、组内按类型拆分，来源按伤害从高到低排 */
  damageRecap() {
    const now = this.game.time, by = new Map();
    let total = 0;
    for (const e of this.dmgLog) {
      if (now - e.t > DMG_WIN) continue;
      let s = by.get(e.who);
      if (!s) by.set(e.who, s = { who: e.who, total: 0, kinds: new Map() });
      s.total += e.amount; total += e.amount;
      s.kinds.set(e.kind, (s.kinds.get(e.kind) || 0) + e.amount);
    }
    return { total, list: [...by.values()].sort((a, b) => b.total - a.total) };
  }

  update(dt) {
    const g = this.game, ch = this.ch, inp = g.input;
    if (!ch) { this.clearKillerOutline(); this.spectate(dt); return; }
    if (this.intro) { this.introCam(dt); return; } // 开场镜头期间不接受任何操作
    if (!ch.alive) { this.clearKillerOutline(); if (this.view && this.view.active) return; this.deathCam(dt); return; } // 观战期间镜头由 SpectateMode 接管（见 game.step）
    this.clearKillerOutline(); // 红色轮廓只在阵亡期间出现
    if (this.ov) { this.updateOverview(dt); return; } // 船长大招：俯瞰标点
    const c = ch.cmd, w = ch.gun;
    // 火箭跳升空：推进期间镜头自然下压（不是玩家自己压的，松开后回正），并抬高、拉远，好看清脚下喷出的玉米粒砸到了谁
    const diving = ch.st.rocketT > 0;
    this.dive = damp(this.dive, diving ? DIVE_PITCH : 0, diving ? 5 : 4, dt);
    // 加农炮的后坐：镜头被掀起的那一下在这里回正
    this.blastP = damp(this.blastP, 0, 7.5, dt);
    // 仙人掌只有狙击模式开狙击镜；连发模式用普通瞄准视野
    this.adsFov = ch.classId === 'spike' && ch.fireMode === 0 ? 26 : ch.gun.type === 'stream' ? 54 : 48;

    if (this.auto) {
      // 自动驾驶（测试 / 演示 / 观战满 10 秒后的 AI 托管）：由电脑大脑操控，镜头跟在身后
      if (!ch.brain) ch.brain = new BotBrain(ch, g);
      this.yaw = ch.yaw; this.pitch = ch.pitch;
      if (this.view && this.view.active) return; // 还在观战：镜头由 SpectateMode 接管
      this.adsT = damp(this.adsT, 0, 10, dt);
      this.camera(dt, 0.7, 0.25, dt);
      this.spread = (w.spread || 0.02) + ch.bloom;
      if (this.zoomT >= 0) this.zoomIn(dt);
      return;
    }

    const canShoot = inp.locked || g.testMode;
    // 复活推镜期间不接受任何操作：镜头落到人物身后（推完）才能移动、转视角、开火
    const zooming = this.zoomT >= 0;
    const locked = !!ch.mech && ch.mech.seqT < ch.mech.readyAt; // 召唤流程没走完（落地声 / 启动音还在放）：不能操作，见 character.js 的 update
    const wantAds = canShoot && !zooming && !locked && inp.btn[2] && w.type !== 'melee'; // 机甲的原子吐息也能开镜：视野拉近、镜头往旁边让开
    this.adsT = damp(this.adsT, wantAds ? 1 : 0, 14, dt);
    if (!zooming) {
      const zoom = this.adsFov / this.baseFov;
      const s = 0.0022 * this.sens * lerp(1, zoom, this.adsT);
      // 右手系下 yaw 增大是向屏幕左转，所以鼠标右移要让 yaw 减小
      this.yaw -= inp.mdx * s;
      this.pitch = clamp(this.pitch - inp.mdy * s * (this.invertY ? -1 : 1), -1.3, 1.3);
    }
    // 后坐：镜头抬升，一部分自动回落
    if (this.kickP > 0.0001 || Math.abs(this.kickY) > 0.0001) {
      const rp = this.kickP * Math.min(1, dt * 14), ry = this.kickY * Math.min(1, dt * 14);
      this.pitch = clamp(this.pitch + rp * 0.5, -1.3, 1.3);
      this.yaw += ry * 0.5;
      this.kickP -= rp; this.kickY -= ry;
    }

    if (zooming) { // 推镜期间角色原地待命：这一帧的指令全部清空
      c.move.set(0, 0); c.jump = false; c.sprint = false; c.fire = false; c.ads = false; c.reload = false;
      c.ab[0] = false; c.ab[1] = false; c.ult = false; c.mech = false;
    } else {
      const f = (inp.down('KeyW') || inp.down('ArrowUp') ? 1 : 0) - (inp.down('KeyS') || inp.down('ArrowDown') ? 1 : 0);
      const r = (inp.down('KeyD') || inp.down('ArrowRight') ? 1 : 0) - (inp.down('KeyA') || inp.down('ArrowLeft') ? 1 : 0);
      const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw);
      c.move.set(sy * f - cy * r, cy * f + sy * r); // 屏幕右方 = (-cos yaw, 0, sin yaw)
      c.jump = inp.down('Space');
      c.sprint = false; // 玩家的冲刺已取消：Shift 现在放技能一
      c.fire = canShoot && inp.btn[0];
      c.ads = wantAds;
      c.reload = inp.hit('KeyR');
      c.ab[0] = inp.hit('ShiftLeft') || inp.hit('ShiftRight'); c.ab[1] = inp.hit('KeyE'); c.ult = inp.hit('KeyQ'); c.mech = inp.hit('KeyG');
    }
    c.aimYaw = this.yaw; c.aimPitch = clamp(this.pitch - this.dive, -1.35, 1.3); // 镜头下压时模型也跟着低头，枪口和准星始终一致

    this.camera(dt, 0, 0, dt);
    this.aim();
    if (this.zoomT >= 0) this.zoomIn(dt);
    const scoped = ch.classId === 'spike' && ch.fireMode === 0 && this.adsT > 0.55;
    if (!ch.mech && !ch.burrow && !ch.barrel && ch.rig.root.visible === scoped) ch.rig.root.visible = !scoped;
    ch.adsHide = this.adsT > 0.5; // 开镜时隐藏自己挡在镜头前的铁盾 / 炮台 / 火药桶（能量屏障不挡视线，照常显示，见 character.js 的 updateGear）
    this.spread = ((w.spread || 0.015) + ch.bloom + Math.hypot(ch.vel.x, ch.vel.z) * 0.0022 + (ch.grounded || ch.cls.hover ? 0 : 0.02)) * lerp(1, 0.55, this.adsT);
  }

  /** 船长大招：进入俯瞰模式，用鼠标在地图上标点。返回 false = 「只是进入瞄准」，充能不扣（见 Character.abilities） */
  enterBarrage(ch) {
    if (this.ov || this.auto || !ch.alive) return false;
    const g = this.game, inp = g.input, cam = g.camera, b = g.world.bounds;
    const halfH = AIM_HALF_H, halfW = halfH * cam.aspect;
    const [minX, maxX] = aimSpan(b.minX, b.maxX, halfW), [minZ, maxZ] = aimSpan(b.minZ, b.maxZ, halfH);
    const cx = clamp(ch.pos.x, minX, maxX), cz = clamp(ch.pos.z, minZ, maxZ); // 视野中心：从自己脚下开始
    this.ov = {
      cx, cz, vx: 0, vz: 0, minX, maxX, minZ, maxZ, halfW, halfH, // 视野中心（世界坐标）、平移速度与范围、视野半宽 / 半高
      // 光标在屏幕上的位置（NDC；上方 = 北 = -z），初始落在自己脚下
      nx: clamp((ch.pos.x - cx) / halfW, -1, 1), ny: clamp(-(ch.pos.z - cz) / halfH, -1, 1),
      px: ch.pos.x, py: ch.pos.y, pz: ch.pos.z, // 光标落到的世界坐标（爆心）
      prev0: inp.btn[0], prev2: inp.btn[2], // 进入时已经按着的键不算数：松开再按才算
      swallow: !inp.locked && !g.testMode, // 鼠标没锁定时按下的键也不算（那一下是为了重新锁定鼠标）
      call: null, // 已标定的炮击；非空表示已经标过点
      stay: 0, // 炮击落地后已经在俯瞰里多停留了多久（炸倒了敌人才会停留）
    };
    return false;
  }

  /** 退出俯瞰瞄准。zoom = true：镜头从俯瞰平滑推回人物身后（炮击落地后用）；false：立刻切回 */
  leaveOverview(zoom) {
    const o = this.ov;
    if (!o) return;
    this.ov = null;
    this.game.barrage.aim(null);
    if (!zoom) return;
    const cam = this.game.camera, f = this.zoomFrom;
    f.pos.copy(cam.position); f.quat.copy(cam.quaternion); f.fov = cam.fov;
    f.up.set(0, 1, 0).applyQuaternion(cam.quaternion);
    f.look.copy(this.focus);
    this.zoomDur = 0.75; this.zoomT = 0;
  }

  /**
   * 船长大招的俯瞰瞄准：相机在正上方（比全图俯瞰近，只看得到地图的一小块），鼠标移动光标，左键标点；
   * WASD 平移视野（光标留在屏幕上原来的位置，视野一动、它指向的地面也跟着变）；光标顶到屏幕边缘时视野也跟着往那边走；右键或再按 Q 取消（已标点则是提前退出，炮击照常进行）。
   * 角色原地待命：不能走动，不能开火、瞄准，也不能放其他技能（技能一 / 技能二的按键在俯瞰期间不起作用）。
   */
  updateOverview(dt) {
    const g = this.game, ch = this.ch, inp = g.input, c = ch.cmd, o = this.ov, cam = g.camera, b = g.world.bounds;
    c.move.set(0, 0); // 角色原地待命：WASD 用来平移视野
    // WASD 平移视野：带一点阻尼，起步和收住都不突兀；屏幕上方 = 北（-z），右方 = +x
    // 光标顶到屏幕边缘时视野也跟着往那边平移：边缘 EDGE_PX 像素以内算「顶到边」，越靠外越快
    const ex = EDGE_PX * 2 / window.innerWidth, ey = EDGE_PX * 2 / window.innerHeight;
    const edge = (v, m) => (v > 1 - m ? (v - 1 + m) / m : v < m - 1 ? (v + 1 - m) / m : 0);
    const pr = clamp((inp.down('KeyD') ? 1 : 0) - (inp.down('KeyA') ? 1 : 0) + edge(o.nx, ex), -1, 1);
    const pf = clamp((inp.down('KeyW') ? 1 : 0) - (inp.down('KeyS') ? 1 : 0) + edge(o.ny, ey), -1, 1);
    o.vx = damp(o.vx, pr * AIM_PAN, AIM_PAN_DAMP, dt); o.vz = damp(o.vz, -pf * AIM_PAN, AIM_PAN_DAMP, dt);
    o.cx = clamp(o.cx + o.vx * dt, o.minX, o.maxX); o.cz = clamp(o.cz + o.vz * dt, o.minZ, o.maxZ);
    c.jump = inp.down('Space'); c.sprint = false; c.fire = false; c.ads = false; c.reload = false;
    c.ab[0] = false; c.ab[1] = false; c.ult = false; // 俯瞰期间只能标点：其他技能放不出来；Q 在这里是「取消」
    c.aimYaw = this.yaw; c.aimPitch = this.pitch;
    this.adsT = damp(this.adsT, 0, 14, dt);
    // 光标：屏幕上移动多少像素，光标就移动多少像素；不会移出地图
    o.nx = clamp(o.nx + inp.mdx * 2 / window.innerWidth, Math.max(-1, (b.minX - o.cx) / o.halfW), Math.min(1, (b.maxX - o.cx) / o.halfW));
    o.ny = clamp(o.ny - inp.mdy * 2 / window.innerHeight, Math.max(-1, -(b.maxZ - o.cz) / o.halfH), Math.min(1, -(b.minZ - o.cz) / o.halfH));
    if (!inp.locked && !g.testMode) o.swallow = true;
    else if (!inp.btn[0] && !inp.btn[2]) o.swallow = false;
    const click = !o.swallow && inp.btn[0] && !o.prev0, back = inp.hit('KeyQ') || (!o.swallow && inp.btn[2] && !o.prev2);
    o.prev0 = inp.btn[0]; o.prev2 = inp.btn[2];
    this.aimCam();
    // 炮击落地时镜头轻震（正常视角下的震动来自 fx.shakeByDist，俯瞰时镜头离得远、算出来是 0）
    const sh = g.fx.shakeAmt;
    if (sh > 0.002) { cam.position.x += rand(-1, 1) * sh * 0.45; cam.position.z += rand(-1, 1) * sh * 0.45; }
    cam.updateMatrixWorld();
    // 光标落在哪块表面上（屋顶、地面），落点就是爆心
    _d.set(o.nx, o.ny, 0.5).unproject(cam).sub(cam.position).normalize();
    const h = raycast(g.world.cols, cam.position.x, cam.position.y, cam.position.z, _d.x, _d.y, _d.z, 400, 0, ch.team);
    const t = h ? h.t : 400;
    o.px = clamp(cam.position.x + _d.x * t, b.minX, b.maxX);
    o.py = Math.max(0, cam.position.y + _d.y * t);
    o.pz = clamp(cam.position.z + _d.z * t, b.minZ, b.maxZ);
    if (back) { this.leaveOverview(false); return; }
    if (!o.call) {
      g.barrage.aim(o.px, o.py, o.pz);
      // 标了点才算放出去：扣充能（进入俯瞰、取消都不扣）
      if (click) {
        o.call = g.barrage.mark(ch, o.px, o.py, o.pz); g.barrage.aim(null); ch.ult = 0; ch.rig.cast = 1;
        if (g.net && g.net.role === 'guest') g.net.myMark = [o.px, o.py, o.pz]; // 联机：标点发给房主，由房主那边的炮击结算伤害
      }
    } else if (o.call.done) {
      // 炮击落地：镜头推回人物身后；这一发炸倒了敌人就多停留一会儿，看一眼战果再走
      if (o.call.kills > 0 && o.stay < KILL_STAY) { o.stay += dt; return; }
      this.leaveOverview(true);
    }
  }

  /**
   * 越肩相机：先向右平移，再向后拉，撞墙时缩短距离。
   * lead 是这一步的时长：目标点按角色这一步的位移外推（见 Character.peek），镜头与人物保持刚性——
   * 否则镜头永远慢角色一步，画面里人物相对镜头多出「速度 × 帧时间」的一段，帧时间一抖人物就一抽一抽。
   */
  camera(dt, minBack, extraSide, lead = 0) {
    const g = this.game, ch = this.ch, cam = g.camera, cols = g.world.cols;
    const ads = this.adsT, dk = this.dive / DIVE_PITCH, bp = this.blastP;
    // 机甲空投（见 character.js 的 mountMech）：镜头按机甲的尺寸取景（拉远、抬高），召唤期间再多拉远一点，把小鬼和机甲都框进画面
    const mc = ch.mech, calling = !!mc && mc.seqT < mc.readyAt;
    const ck = this.mechCamK = damp(this.mechCamK, mc ? 1 : 0, mc ? 7 : 20, dt); // 0 = 小鬼的取景，1 = 机甲的取景
    const sk = this.mechSeqK = damp(this.mechSeqK, calling ? 1 : 0, calling ? 8 : 4, dt); // 召唤期间镜头拉远、抬高一点；交还操控后慢慢收回
    // 火箭跳升空时额外下压（见 update）：视线向下压；镜头摆位只跟着压一小部分并拉远，从后上方俯视脚下
    // 加农炮后坐（bp）：视线被往上掀，镜头摆位只跟一小部分并往后撤一点
    dirFromYawPitch(this.dir, this.yaw, clamp(this.pitch - this.dive + bp + MECH_SEQ_LOOK * sk, -1.35, 1.3));
    dirFromYawPitch(_d, this.yaw, clamp(this.pitch - this.dive * DIVE_PLACE + bp * 0.35, -1.35, 1.3));
    const d = this.dir, rx = Math.cos(this.yaw), rz = -Math.sin(this.yaw);
    // 按模型的实际大小取景：香橼放大后镜头同步拉远一点，模型不会挤到准星上；机甲再往旁边、往后让开一些（召唤动画期间在两者之间平滑过渡）
    const k = lerp(Math.max(1, ch._dim.bodyR / 0.45), Math.max(1, ch.bodyR / 0.45), ck), mk = ck;
    // 开镜时不把镜头贴到模型背后：拉远并向一侧多偏一些，让人物落在画面边缘而不是压在准星上
    const side = lerp(0.62, 0.92, ads) * k + extraSide + mk * 0.35;
    const back = lerp(3.3, 2.7, ads) * (0.72 + 0.28 * k) + minBack + dk * DIVE_BACK + bp * 2.4 + mk * 2.4 + sk * 3.6; // 机甲拉长后按模型高度等比再拉远：取景和拉长前一致（脚底刚好落在画面下沿）
    const up = lerp(0.3, 0.3, ads);
    // 高度跟模型脚底的显示高度（上下台阶时是平滑的），镜头不会跟着台阶一级一级地跳
    if (lead > 0) ch.peek(lead, _lead); else _lead.set(ch.pos.x, ch.visY, ch.pos.z);
    const px = _lead.x, py = _lead.y + lerp(ch._dim.headY, ch.headY, ck) + 0.12 + sk * 0.9, pz = _lead.z;
    let s = side;
    let h = raycast(cols, px, py, pz, rx, 0, rz, side + 0.3, 2, ch.team);
    if (h) s = Math.max(0, h.t - 0.3);
    const qx = px + rx * s, qz = pz + rz * s;
    let b = back;
    h = raycast(cols, qx, py, qz, -_d.x, -_d.y, -_d.z, back + 0.35, 2, ch.team);
    if (h) b = Math.max(0.2, h.t - 0.35);
    if (sk > 0.02) { // 召唤期间小鬼在地面起跳：机甲的取景高度比矮墙高，上面那条射线会从墙头上越过去，镜头不能退到挡住小鬼的墙后面
      const hl = raycast(cols, qx, _lead.y + ch._dim.headY, qz, -_d.x, 0, -_d.z, back + 0.35, 2, ch.team);
      if (hl) b = lerp(b, Math.min(b, Math.max(0.2, hl.t - 0.35)), smooth(clamp(sk / 0.5, 0, 1)));
    }
    this.back = b < this.back ? b : damp(this.back, b, 12, dt);
    b = this.back;
    // 镜头被身后的墙挤近了：从后上方俯视机甲的后背，小鬼翻进去的那一段才不会掉到画面下沿之外
    const pk = clamp(1 - b / back, 0, 1) * sk;
    if (pk > 1e-3) dirFromYawPitch(this.dir, this.yaw, clamp(this.pitch - this.dive + bp + MECH_SEQ_LOOK * sk - pk * 1.1, -1.35, 1.3));
    cam.position.set(qx - _d.x * b, Math.max(0.18, py - _d.y * b + up * (b / back) + pk * 1.3), qz - _d.z * b);
    cam.lookAt(cam.position.x + d.x, cam.position.y + d.y, cam.position.z + d.z);
    // 视野：瞄准拉近、冲刺略广、开火轻震
    const sprinting = ch.cmd.sprint && !ch.cmd.fire && ch.cmd.move.lengthSq() > 0.2;
    this.fovKick = damp(this.fovKick, 0, 9, dt);
    const fov = lerp(this.baseFov, this.adsFov, ads) + (sprinting ? 3.5 : 0) + this.fovKick;
    if (Math.abs(cam.fov - fov) > 0.01) { cam.fov = fov; cam.updateProjectionMatrix(); }
    const sh = g.fx.shakeAmt;
    if (sh > 0.002) { cam.rotateX(rand(-1, 1) * sh * 0.03); cam.rotateZ(rand(-1, 1) * sh * 0.03); }
  }

  /** 准星落点：相机射线命中世界或敌人的位置；子弹逻辑起点取射线上与角色同深度的点 */
  aim() {
    const g = this.game, ch = this.ch, cam = g.camera, o = cam.position, d = this.dir, c = ch.cmd;
    const maxT = 240;
    let t = maxT;
    const h = raycast(g.world.cols, o.x, o.y, o.z, d.x, d.y, d.z, maxT, 0, ch.team);
    if (h) t = h.t;
    const hc = g.raycastTargets(o.x, o.y, o.z, d.x, d.y, d.z, t, 0.02, ch.team, ch, null);
    this.aimEnemy = !!hc; this.aimTarget = hc ? hc.target : null;
    if (hc) t = hc.t;
    this.aimDist = t;
    const L = _lead; // 角色这一步走完时的位置（camera() 刚算出来的）：与镜头是同一个时间点
    const depth = Math.max(0.3, (L.x - o.x) * d.x + (L.y + ch.bodyH * 0.72 - o.y) * d.y + (L.z - o.z) * d.z);
    c.aimOrigin.set(o.x + d.x * depth, o.y + d.y * depth, o.z + d.z * depth);
    const tt = Math.max(t, depth + 0.3);
    c.aimPoint.set(o.x + d.x * tt, o.y + d.y * tt, o.z + d.z * tt);
  }

  /** 阵亡镜头：缓慢环绕，并尽量把凶手框进画面 */
  deathCam(dt) {
    const g = this.game, ch = this.ch, cam = g.camera;
    this.deathT += dt;
    // 读秒结束、等待加入时：按空格键立即加入战场
    if (ch.respawnT <= 0 && g.input.hit('Space') && g.mode.canRespawn(ch)) this.joinNow = true;
    // 重生前的最后 1 秒：切成俯瞰全图（对局已结束、不能重生时也停在俯瞰）；俯瞰视角下不再描红边
    if (ch.respawnT <= OVERVIEW_LEAD) { this.clearKillerOutline(); this.overviewCam(); return; }
    this.updateKillerOutline();
    const k = this.killer && this.killer.alive ? this.killer : null;
    if (k) {
      _t.set((ch.pos.x + k.pos.x) / 2, ch.pos.y + 1, (ch.pos.z + k.pos.z) / 2);
      const want = Math.atan2(k.pos.x - ch.pos.x, k.pos.z - ch.pos.z) + 0.9;
      let dy = want - this.yaw;
      dy = Math.atan2(Math.sin(dy), Math.cos(dy));
      this.yaw += dy * Math.min(1, dt * 1.5);
    } else this.yaw += dt * 0.25;
    const dist = 5.5;
    _d.set(-Math.sin(this.yaw), 0.42, -Math.cos(this.yaw)).normalize();
    let b = dist;
    const h = raycast(g.world.cols, _t.x, _t.y, _t.z, _d.x, _d.y, _d.z, dist + 0.4, 2, ch.team);
    if (h) b = Math.max(0.6, h.t - 0.4);
    cam.position.set(_t.x + _d.x * b, Math.max(0.3, _t.y + _d.y * b), _t.z + _d.z * b);
    cam.lookAt(_t.x, _t.y, _t.z);
    this.focus.copy(_t);
    const fov = damp(cam.fov, 60, 5, dt);
    if (Math.abs(cam.fov - fov) > 0.01) { cam.fov = fov; cam.updateProjectionMatrix(); }
  }

  /** 阵亡期间给凶手描一圈红边（只留最外面一圈）；没有凶手、凶手也倒下了、或玩家已经复活时撤掉 */
  updateKillerOutline() {
    const k = this.killer && this.killer.alive && this.killer.rig ? this.killer : null;
    if (!k) { this.clearKillerOutline(); return; }
    OUT_U.value.x = 2 * OUT_PX / (this.game.h || 900);
    const list = this.outlined;
    k.rig.root.traverse((m) => {
      if (!m.isMesh || m.userData.killerOutline || m.userData.killerHull) return; // 外壳 / 标记自己、或已经挂上外壳的部件：跳过
      const mat = m.material, g = m.geometry;
      if (!g || !g.attributes.normal || Array.isArray(mat) || !mat.visible || mat.transparent || mat.depthWrite === false) return; // 能量屏障这类半透明件不描
      if (!g.attributes.aOutN) g.setAttribute('aOutN', outlineDirs(g));
      // 本体标记：先画（renderOrder 1），把本体的投影写进模板缓冲
      const mask = new THREE.Mesh(g, maskMaterial());
      mask.userData.killerOutline = true; mask.userData.noAO = true;
      mask.matrixAutoUpdate = false; mask.renderOrder = 1;
      // 外壳：后画（renderOrder 2），只在本体之外的像素上落笔
      const o = new THREE.Mesh(g, outlineMaterial());
      o.userData.killerOutline = true; o.userData.noAO = true; // 外壳不进环境光遮蔽那一遍
      o.matrixAutoUpdate = false; // 自己不动，跟着部件走
      o.frustumCulled = false; o.renderOrder = 2;
      m.userData.killerHull = o; m.userData.killerMask = mask;
      m.add(mask, o);
      list.push(mask, o);
    });
  }
  /** 撤掉红边：外壳、标记与部件共用几何体、材质是全局的，这里只把它们从部件上摘下来 */
  clearKillerOutline() {
    const list = this.outlined;
    for (let i = 0; i < list.length; i++) {
      const o = list[i], p = o.parent;
      if (p && p.userData.killerHull === o) delete p.userData.killerHull;
      if (p && p.userData.killerMask === o) delete p.userData.killerMask;
      o.removeFromParent();
    }
    list.length = 0;
  }

  /** 俯瞰全图：重生前的最后 1 秒，也是复活后推镜的起点 */
  overviewCam() {
    const cam = this.game.camera, o = overviewPose(cam.aspect);
    cam.position.set(o.x, o.y, o.z);
    cam.lookAt(0, 0, 0);
    this.focus.set(0, 0, 0);
    if (cam.fov !== o.fov) { cam.fov = o.fov; cam.updateProjectionMatrix(); }
  }

  /** 船长大招的俯瞰瞄准机位：正上方垂直向下看，视野中心在 (o.cx, o.cz)，画面上方是北（-z） */
  aimCam() {
    const cam = this.game.camera, o = this.ov;
    cam.position.set(o.cx, AIM_HALF_H / Math.tan(AIM_FOV * Math.PI / 360), o.cz + 0.5);
    cam.lookAt(o.cx, 0, o.cz);
    this.focus.set(o.cx, 0, o.cz);
    if (cam.fov !== AIM_FOV) { cam.fov = AIM_FOV; cam.updateProjectionMatrix(); }
  }

  /**
   * 复活后的推镜：相机从起点机位沿一条直线落到人物身后，视线与滚转同步过渡到越肩镜头。
   * camera() 已经把越肩镜头的机位写进相机，这里先把它存成终点，再把相机改写成过渡机位；
   * 过渡只改相机，不动瞄准——子弹始终从越肩镜头的位置打出去。
   */
  zoomIn(dt) {
    const cam = this.game.camera, f = this.zoomFrom;
    this.zoomT += dt;
    const t = this.zoomT / this.zoomDur;
    if (t >= 1) { this.zoomT = -1; return; }
    _t1.copy(cam.position); _q.copy(cam.quaternion);
    const fov = cam.fov;
    const e = t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2; // 缓入缓出：起步不突兀，落位不硬
    const et = 1 - (1 - e) * (1 - e); // 视线比机位更早转向人物，人物全程留在画面里
    cam.position.set(lerp(f.pos.x, _t1.x, e), lerp(f.pos.y, _t1.y, e), lerp(f.pos.z, _t1.z, e));
    // 滚转：上方向从俯瞰镜头的「北」过渡到越肩镜头的上方向（只取插值方向，避免垂直俯视时朝向突变）
    _u.set(0, 1, 0).applyQuaternion(_q);
    cam.up.copy(f.up).lerp(_u, e);
    // 注视点：从起点镜头注视的点滑到「越肩镜头正前方 10 米」，终点时朝向与越肩镜头完全一致
    _d.set(_t1.x + this.dir.x * 10, _t1.y + this.dir.y * 10, _t1.z + this.dir.z * 10).multiplyScalar(et);
    _d.x += f.look.x * (1 - et); _d.y += f.look.y * (1 - et); _d.z += f.look.z * (1 - et);
    cam.lookAt(_d);
    cam.up.set(0, 1, 0);
    cam.fov = lerp(f.fov, fov, e);
    cam.updateProjectionMatrix();
  }

  /**
   * 开场镜头（进入对局时播放）：俯瞰全图 → 俯冲到对手方那段路的正中前方 4 米高的机位（落在红砖路的正中线上、正对着
   * 对手方那段路的正中，不锁定任何一个人，落地时那个点在画面正中）→ 先慢退展示片刻，随后立刻加速、边转身边低空飞回己方 →
   * 飞到玩家身侧时边减速边转回朝向对手方，直接停在越肩视角上。
   * 整条路线是「一条圆弧 + 高度剖面」：从对手方面前沿圆弧绕到玩家身后，终点斜着从玩家身侧进场；
   * 高度在障碍（屋顶、树冠）上方提前拉高、过后缓缓落回。全程平移与旋转重叠、速度连续：俯冲的末速度就是飞回的初速度，
   * 飞回的终点就是越肩机位本身，所以播完那一帧与操作视角完全重合。
   * 返回 false 表示排不出来（没有玩家角色），直接开打。
   */
  startIntro() {
    const g = this.game, ch = this.ch, cols = g.world.cols;
    this.intro = null;
    if (!ch || !ch.alive) return false;
    const fx = Math.sin(this.yaw) >= 0 ? 1 : -1; // 镜头朝向（玩家出生时面朝对手方）
    const side = -fx; // 越肩机位在玩家的哪一侧（z 的正负）：玩家面朝 +x 时在北侧，面朝 -x 时在南侧
    this.camera(1, 0, 0); // 先把越肩机位算出来：它是飞回路线的终点
    const G = new THREE.Vector3().copy(g.camera.position), ex = G.x, ez = G.z, ey = G.y;
    const canopies = g.world.canopies || [];
    /** 镜头在 (x, z) 上方至少要多高：脚下场景的最高点 + 1.2 米；树冠按球体算，从上方越过去 */
    const need = (x, z) => {
      const r = raycast(cols, x, 60, z, 0, -1, 0, 60, 0, ch.team);
      let h = (r ? 60 - r.t : 0) + 1.2;
      for (const c of canopies) {
        const rr = c[2] * 1.15 + 0.5, dh = Math.hypot(x - c[0], z - c[1]);
        if (dh < rr) h = Math.max(h, c[3] + c[2] * 0.7 + Math.sqrt(rr * rr - dh * dh) + 0.4);
      }
      return h;
    };
    if (need(ex, ez) > ey + 0.3) return false; // 越肩机位头顶有屋檐 / 树冠：开场镜头落不到那里（开局站位会避开这种位置），直接开打

    // ---- 路线与高度剖面 ----
    // 路线是一条圆弧：从起点绕到越肩机位。终点的行进方向是进场方向（从「正对玩家」偏开 th，镜头从玩家身侧斜着绕到身后、减速的同时转身）；
    // 起点的行进方向由几何决定（弦的方向正好是起点、终点行进方向的中间），所以整条路线的朝向单调变化：没有直线段，也没有回摆。
    // 曲率恒定，镜头巡航时朝着行进方向看，角速度也就是恒定的。从哪一侧进场要看起点在哪一侧：
    // 起点在玩家哪一侧就从哪一侧绕（否则路线要在玩家身后打一个弯）；起点几乎正对玩家时从越肩机位那一侧
    const apOf = (z) => (Math.abs(z - ez) < 3 ? side : Math.sign(z - ez)); // 进场从哪一侧绕：取决于起点在哪一侧，所以要等落点选出来再算
    const TH = [0.7, 0.9, 0.45, 0]; // 进场角度（弧度）
    const build = (cx, cz, th, ds, ap) => {
      // 圆弧（起点 → 越肩机位），按弧长等距采样。he / hs：终点 / 起点的行进方向，phi：弦的方向（都用 atan2(z, x)）
      const he = Math.atan2(-ap * Math.sin(th), -fx * Math.cos(th));
      const dx = ex - cx, dz = ez - cz, cd = Math.hypot(dx, dz) || 1, phi = Math.atan2(dz, dx);
      const dth = 2 * Math.atan2(Math.sin(he - phi), Math.cos(he - phi)); // 整条弧转过的角度：终点方向与弦方向之差的两倍
      const arc = Math.abs(dth) > 1e-4, hs = phi - dth / 2, R = arc ? cd / (2 * Math.sin(dth / 2)) : 0; // R：半径（带符号，正 = 向左转）
      const L = arc ? R * dth : cd, n = Math.max(4, Math.ceil(L / ds)), step = L / n;
      const ox = cx - R * Math.sin(hs), oz = cz + R * Math.cos(hs); // 圆心
      const X = new Float32Array(n + 1), Z = new Float32Array(n + 1), H = new Float32Array(n + 1), B = new Float32Array(n + 1), N = new Float32Array(n + 1), tmp = new Float32Array(n + 1);
      const tail = Math.min(6, L * 0.3), rise = Math.min(10, L * 0.3); // 起飞爬升 / 落位下降各占多长
      /** 弧上离起点 s 米处的位置（几乎不弯的路线按直线算） */
      const at = (s) => { const a = hs + dth * s / L; return arc ? [ox + R * Math.sin(a), oz - R * Math.cos(a)] : [cx + dx * s / L, cz + dz * s / L]; };
      for (let i = 0; i <= n; i++) {
        const s = step * i, p = at(s);
        X[i] = p[0]; Z[i] = p[1];
        const base = s < L - tail ? lerp(INTRO_LOW, INTRO_HIGH, smooth(s / rise)) : lerp(INTRO_HIGH, ey, smooth((s - (L - tail)) / tail));
        B[i] = base; N[i] = need(X[i], Z[i]); H[i] = Math.max(0, N[i] - base); // 只让「障碍高出的部分」参与撑开与平滑：没有障碍时镜头就贴着基础高度飞
      }
      // 先把障碍的影响范围向两侧撑开（±2w），再平滑两遍（各 ±w）：平滑后的高度仍然不低于任何一段的要求
      const w = Math.max(1, Math.round(2.5 / step));
      for (let i = 0; i <= n; i++) {
        let m = 0;
        for (let j = Math.max(0, i - 2 * w); j <= Math.min(n, i + 2 * w); j++) m = Math.max(m, H[j]);
        tmp[i] = m;
      }
      for (let pass = 0; pass < 2; pass++) {
        for (let i = 0; i <= n; i++) {
          let a = 0, c = 0;
          for (let j = Math.max(0, i - w); j <= Math.min(n, i + w); j++) { a += tmp[j]; c++; }
          H[i] = a / c;
        }
        tmp.set(H);
      }
      let lift = 0;
      for (let i = 0; i <= n; i++) { H[i] += B[i]; lift += Math.max(0, H[i] - B[i]); }
      // 退出去的头几米是不是空的（否则镜头会被顶到半空）
      let clear = true;
      for (const t of [2.5, 5, 7.5]) { if (t >= L) break; const p = at(t); if (need(p[0], p[1]) > INTRO_LOW + 0.3) clear = false; }
      // 路线必须一路退向己方：起点方向在「背对对手方」上的分量不能小于 0.17（夹角不超过 80°）、整条弧转过的角度不超过 150°（再大就成了马蹄形）
      const bad = Math.max(0, 0.17 + fx * Math.cos(hs)) + Math.max(0, Math.abs(dth) - 2.6);
      return { X, Z, H, L, n, lift: lift * step, h0: H[0], clear, bad };
    };
    /** 给定起点，挑一条最好的路线 */
    const tryStart = (cx, cz) => {
      const ap = apOf(cz);
      let best = null, pc = Infinity;
      for (const th of TH) {
        const r = build(cx, cz, th, 0.5, ap); // 和最终路线一样按 0.5 米采样：粗采样会漏掉细高的障碍，抬升代价就估不准了
        // 终点（越肩机位）正前方 10 米不能被挡住
        const blind = g.hasLOS(G, _u.set(ex + fx * 10, 1.1, ez), ch.team, 0) ? 0 : 5;
        // 抬升面积为主，视野被挡次之；进场角度接近 0.7 弧度最顺；退出去的头几米被挡住、路线会往对手方飘都要重罚；
        // 起点被顶到半空、终点被顶离越肩机位也要重罚
        let c = r.lift + 1.5 * blind + 2.5 * Math.abs(th - 0.7) + (r.clear ? 0 : 1000) + 1000 * r.bad;
        if (r.h0 > INTRO_LOW + 0.6) c += 100 + 20 * (r.h0 - INTRO_LOW);
        c += 20 * Math.abs(r.H[r.n] - ey);
        if (c < pc) { pc = c; best = { th, ap, lift: +r.lift.toFixed(2), blind, h0: +r.h0.toFixed(2), clear: r.clear, c: +c.toFixed(1) }; }
      }
      return best;
    };
    // ---- 起点与视线：固定对着对手方那段路的正中，不锁定任何一个人 ----
    // 对手方那段路的正中 = 路的正中线（z = 0）上、对手开局区域的正中。镜头落在它前方 9 米、路的正中线上，视线对准这个点（高度取胸口）：
    // 俯冲时视线从正下方转过来，落地时这个点在画面正中；之后照旧用落地那一刻的方向，不再跟着任何人
    const [ax0, ax1] = g.mode.area(ch.team === 'plants' ? 'zombies' : 'plants');
    const sx = (ax0 + ax1) / 2 - fx * 9, sz = 0, lx = sx + fx * 9, lz = 0, ly = INTRO_CHEST;
    const pick = tryStart(sx, sz);
    if (!pick) return false; // 排不出路线：直接开打
    const r = build(sx, sz, pick.th, 0.5, pick.ap), step = r.L / r.n;
    // 行进方向（连续展开的偏航角）：飞回己方时镜头朝行进方向看
    const yawE = Math.atan2(lx - sx, lz - sz), Y = new Float32Array(r.n + 1), m = Math.max(1, Math.round(2 / step));
    for (let i = 0; i <= r.n; i++) {
      const a = Math.max(0, i - m), b = Math.min(r.n, i + m), raw = Math.atan2(r.X[b] - r.X[a], r.Z[b] - r.Z[a]);
      Y[i] = i ? raw + Math.PI * 2 * Math.round((Y[i - 1] - raw) / (Math.PI * 2)) : raw;
    }
    const wrap = (d) => Math.atan2(Math.sin(d), Math.cos(d));
    // 两次转身：第一次从锁定方向转到行进方向（转完正好朝着 tB 时刻的行进方向），第二次从行进方向转回操作视角。
    // 路线是提前算好的，所以转身两端的角速度（锁定方向 / 行进方向此刻转得多快）也能提前量出来：
    // 转身的角速度是「起步 0.25 秒 → 匀速 → 收尾 0.25 秒」，并且与前后衔接。只让混合权重匀速是不够的——
    // 行进方向在转身途中还在变，镜头要转过的角度会越转越多，看起来就是越转越快
    const sweep = introDur(r.L) - INTRO_T.show, tA = INTRO_HOLD, tB = INTRO_HOLD + INTRO_TURN, tC = sweep - INTRO_TURN2, h = 1 / 120;
    /** 飞回途中 t 时刻的机位与行进方向 */
    const flyAt = (t) => { const s = sweepS(r.L, sweep, t), u = Math.min(r.n - 1e-6, s / step), i = Math.floor(u), k = u - i; return { x: cr(r.X, i, k), z: cr(r.Z, i, k), yaw: cr(Y, i, k) }; };
    const yawA = yawE, wA = 0; // 第一次转身的起点：锁定方向（固定的，就是落地那一刻的方向）与那里的角速度（0）
    const yawB = flyAt(tB).yaw, wB = (flyAt(tB + h).yaw - flyAt(tB - h).yaw) / (2 * h);   // 第一次转身的终点（行进方向）与那里的角速度
    const yawC = flyAt(tC).yaw, wC = (flyAt(tC + h).yaw - flyAt(tC - h).yaw) / (2 * h);   // 第二次转身的起点（行进方向）与那里的角速度
    let turn2 = wrap(this.yaw - yawC); // 第二次转身：转回朝向对手方（走近路）
    // 正好背对时朝地图中路转：改走远路（多转的那一点是 360° 的整数倍），转完正好是操作视角的朝向
    if (Math.abs(turn2) > Math.PI - 0.3 && Math.sign(turn2) !== (-Math.sign(ez) * fx || -1)) turn2 -= Math.sign(turn2) * Math.PI * 2;
    // 第一次转身朝哪边转：朝起点的行进方向转（走近路）；几乎是 180°、两次转身又反向时改走远路，和第二次同向（整段镜头朝一个方向转）
    let dir1 = wrap(Y[0] - yawA);
    if (Math.abs(dir1) > Math.PI - 0.3 && Math.sign(dir1) !== Math.sign(turn2)) dir1 -= Math.sign(dir1) * Math.PI * 2;
    // 第一次转身要转过的角度：按上面的方向，从锁定方向转到 tB 时刻的行进方向（要绕的圈太大就不绕了，走近路）
    let turn1 = wrap(yawB - yawA);
    if (Math.sign(turn1) !== Math.sign(dir1) && Math.abs(turn1) > Math.PI * 0.55) turn1 += Math.sign(dir1) * Math.PI * 2;
    // 最后一段（减速 + 第二次转身）：起点的路程与速度、起步角速度占「按路程匀速转」的比例（巡航时镜头跟着行进方向转，起步要接上），以及转速安排（峰值 INTRO_END_PEAK）
    const sC = sweepS(r.L, sweep, tC), vC = (sweepS(r.L, sweep, tC + h) - sweepS(r.L, sweep, tC - h)) / (2 * h);
    const endA = Math.abs(turn2) > 1e-3 ? clamp(wC * (r.L - sC) / (vC * turn2), -1, 1) : 0, endQ = introEndPlan(endA, turn2);
    const ov = overviewPose(g.camera.aspect);
    this.intro = {
      t: 0, X: r.X, Z: r.Z, H: r.H, Y, L: r.L, n: r.n, step, fx, lx, lz, pick, sweep,
      dive: false, yawE, ly, tgt: null, p1: Math.atan2(ly - r.H[0], Math.hypot(lx - sx, lz - sz)), // 视线对准的点（对手方那段路的正中）与 p1：落地那一刻的俯仰；tgt：不锁定任何人
      // 两次转身：起点、转过的角度、两端的角速度（弧度、弧度/秒）
      yawA: yawB - turn1, turn1, wA, wB, yawC, turn2, wC, endA, endQ,
      // 俯冲：起点（机位 / 视线 / 视野）开始俯冲时再量；终点速度 = 飞回的初速度（沿路线起点的切线方向）
      sx, sz, vx1: INTRO_V0 * (r.X[1] - r.X[0]) / step * INTRO_DIVE, vz1: INTRO_V0 * (r.Z[1] - r.Z[0]) / step * INTRO_DIVE,
      vy0: -2 * INTRO_SINK * ov.y / INTRO_OVER * INTRO_DIVE, ay0: -2 * INTRO_SINK * ov.y / (INTRO_OVER * INTRO_OVER) * INTRO_DIVE * INTRO_DIVE,
      vy1: 0, ay1: 0, ov: { x: 0, y: 0, z: 0, fov: 41 }, yaw0: 0, pitch0: 0,
    };
    return true;
  }

  /** 开场镜头飞回己方时，t 时刻已经走过的路程 */
  introS(t) { return sweepS(this.intro.L, this.intro.sweep, t); }

  /** 开场镜头：播放期间由它接管相机；播完把 this.intro 清空（游戏主循环据此放行） */
  introCam(dt) {
    const g = this.game, cam = g.camera, it = this.intro;
    it.t += dt;
    this.camera(dt, 0, 0); // 实时算出的越肩机位（飞回路线的终点）
    const t = it.t, tFly = t - INTRO_T.show; // 飞回己方开始后的时间
    if (t < INTRO_OVER) { // ① 俯瞰全图：匀加速下沉，末速度接上俯冲
      this.overviewCam();
      cam.position.y *= 1 - INTRO_SINK * (t / INTRO_OVER) * (t / INTRO_OVER);
      return;
    }
    let x, y, z, yaw, pitch, fov;
    if (t < INTRO_T.show) { // ② 俯冲：机位落到对手方那段路的正中前方，视线同时从正下方转向路的正中
      if (!it.dive) {
        it.dive = true;
        this.overviewCam();
        cam.position.y *= 1 - INTRO_SINK;
        cam.getWorldDirection(_d);
        it.ov.x = cam.position.x; it.ov.y = cam.position.y; it.ov.z = cam.position.z; it.ov.fov = cam.fov;
        it.yaw0 = Math.atan2(_d.x, _d.z); it.pitch0 = Math.asin(_d.y);
        it.vy1 = INTRO_V0 * (it.H[1] - it.H[0]) / it.step * INTRO_DIVE;
        it.ay1 = INTRO_V0 * INTRO_V0 * (it.H[2] - 2 * it.H[1] + it.H[0]) / (it.step * it.step) * INTRO_DIVE * INTRO_DIVE;
      }
      const u = (t - INTRO_OVER) / INTRO_DIVE;
      x = quintic(it.ov.x, 0, 0, it.sx, it.vx1, 0, u);
      y = quintic(it.ov.y, it.vy0, it.ay0, it.H[0], it.vy1, it.ay1, u);
      z = quintic(it.ov.z, 0, 0, it.sz, it.vz1, 0, u);
      // 视线：先转向路的正中；转过去之后一直对着它，落地时它在画面正中
      const k = smooth(Math.min(1, u / INTRO_LOCK)), dx = it.lx - x, dz = it.lz - z, yawT = Math.atan2(dx, dz);
      yaw = it.yaw0 + Math.atan2(Math.sin(yawT - it.yaw0), Math.cos(yawT - it.yaw0)) * k;
      pitch = lerp(it.pitch0, Math.atan2(it.ly - y, Math.hypot(dx, dz)), k);
      fov = lerp(it.ov.fov, INTRO_FOV, smooth(u));
    } else { // ③ 飞回己方：边后退边转身 → 巡航 → 边减速边转回朝向对手方，直接停在越肩机位上
      const T = it.sweep, tf = Math.min(tFly, T);
      const s = this.introS(tf), u = Math.min(it.n - 1e-6, s / it.step), i = Math.floor(u), k = u - i;
      x = cr(it.X, i, k); y = cr(it.H, i, k); z = cr(it.Z, i, k);
      const e1 = steady((tf - INTRO_HOLD) / INTRO_TURN, INTRO_TURN_RAMP / INTRO_TURN);
      // 最后一段：转角（以及俯仰、视野）按转速安排走——先快速拉到峰值，再跟着车速收住，机位到位的那一刻正好转完
      const e2 = tf < T - INTRO_TURN2 ? 0 : introEndTurn(clamp01((tf - (T - INTRO_TURN2)) / INTRO_TURN2), it.endQ);
      // 刚落地这一小段视线保持落地那一刻的方向（对着路的正中，不跟着任何人）
      const yawL = it.yawE, pitchL = it.p1;
      // 偏航：对着路的正中 → 第一次转身（起步 0.25 秒 → 匀速 → 收尾 0.25 秒，转完正好朝着行进方向）→ 巡航时朝着行进方向 → 第二次转身：转速先拉到峰值再回落，转回操作视角
      if (tf <= INTRO_HOLD) yaw = yawL;
      else if (tf < INTRO_HOLD + INTRO_TURN) yaw = it.yawA + turnAngle(tf - INTRO_HOLD, it.turn1, INTRO_TURN, INTRO_TURN_RAMP, it.wA, it.wB);
      else if (tf < T - INTRO_TURN2) yaw = cr(it.Y, i, k);
      else yaw = it.yawC + it.turn2 * e2;
      pitch = lerp(lerp(pitchL, Math.atan2(0.9 - y, 20), e1), this.pitch, e2);
      fov = lerp(INTRO_FOV, cam.fov, e2);
      // 最后 0.3 秒：收敛到实时算出的越肩机位，播完那一帧与操作视角完全重合
      const w = smooth(clamp01((tf - (T - INTRO_SETTLE)) / INTRO_SETTLE));
      if (w > 0) {
        x = lerp(x, cam.position.x, w); y = lerp(y, cam.position.y, w); z = lerp(z, cam.position.z, w);
        // 转身的终点就是操作视角的朝向（只差 360° 的整数倍），这里只补上它与实时视角可能的差，不去重复收尾
        yaw += Math.atan2(Math.sin(this.yaw - it.yawC - it.turn2), Math.cos(this.yaw - it.yawC - it.turn2)) * w;
        pitch = lerp(pitch, this.pitch, w); fov = lerp(fov, cam.fov, w);
      }
      if (tFly >= T) this.intro = null;
    }
    cam.position.set(x, y, z);
    _e.set(pitch, yaw + Math.PI, 0, 'YXZ'); // 偏航 + 俯仰，滚转恒为 0：地平线始终是平的
    cam.quaternion.setFromEuler(_e);
    if (Math.abs(cam.fov - fov) > 1e-6) { cam.fov = fov; cam.updateProjectionMatrix(); }
  }
  /** 观战镜头（主菜单背景 / 自动演示）：跟随正在交战的角色缓慢环绕 */
  spectate(dt) {
    const g = this.game, cam = g.camera;
    this.specT -= dt;
    let t = this.spec;
    if (!t || !t.alive || this.specT <= 0) {
      let best = null, bs = -1e9;
      for (const c of g.chars) {
        if (!c.alive) continue;
        let s = (g.time - c.lastHurt < 2.5 ? 30 : 0) + (c.isBoss ? 25 : 0);
        for (const e of g.chars) if (e.alive && e.team !== c.team) s += Math.max(0, 16 - c.pos.distanceTo(e.pos));
        s += rand(0, 6);
        if (s > bs) { bs = s; best = c; }
      }
      if (best !== t) {
        // 换目标时硬切到新机位；机位从太阳斜后方起步（逆光 40° 左右），叶缘透光、光柱和光晕都在画面里
        const sd = g.world.sun ? g.world.sun.position : null;
        this.specYaw = (sd ? Math.atan2(-sd.x, -sd.z) : 0) + 0.7 + rand(-0.35, 0.35);
        if (best) { _t.set(best.pos.x, best.pos.y + 1.2 + best.hitR, best.pos.z); this.specYaw = this.clearYaw(this.specYaw, 12.5 + best.hitR * 4); }
        this.specCut = true;
      }
      t = this.spec = best; this.specT = 11;
    }
    if (!t) return;
    const dist = 12.5 + t.hitR * 4;
    _t.set(t.pos.x, t.pos.y + 1.2 + t.hitR, t.pos.z);
    // 缓缓环绕；镜头钻进树冠就沿轨道快绕过去
    this.specYaw += dt * (this.blocked(_t, this.specYaw, dist) ? 1.2 : 0.11);
    _d.set(Math.sin(this.specYaw), 0.27, Math.cos(this.specYaw)).normalize();
    let b = dist;
    const h = raycast(g.world.cols, _t.x, _t.y, _t.z, _d.x, _d.y, _d.z, dist + 0.5, 2, t.team);
    if (h) b = Math.max(1.2, h.t - 0.5);
    const cut = this.specCut;
    this.specCut = false;
    const follow = cut ? 1 : Math.min(1, dt * 6);
    cam.position.x += (_t.x + _d.x * b - cam.position.x) * follow;
    cam.position.y += (Math.max(0.6, _t.y + _d.y * b) - cam.position.y) * follow;
    cam.position.z += (_t.z + _d.z * b - cam.position.z) * follow;
    cam.lookAt(_t.x, _t.y, _t.z);
    const fov = cut || Math.abs(cam.fov - 38) > 0.01 ? 38 : cam.fov;
    if (cam.fov !== fov) { cam.fov = fov; cam.updateProjectionMatrix(); }
    // 景深：焦点落在被跟随的角色上，前景草叶和远处背景都虚化
    if (g.post) g.post.setDof(0.65, Math.max(4, cam.position.distanceTo(_t)));
  }
  /** 观战镜头在 yaw 方向上、距目标 dist 处是否被树冠挡住（target 为目标点） */
  blocked(target, yaw, dist) {
    const cs = this.game.world.canopies;
    if (!cs) return false;
    const inv = 1 / Math.hypot(1, 0.27), dx = Math.sin(yaw) * inv, dy = 0.27 * inv, dz = Math.cos(yaw) * inv;
    for (const c of cs) {
      const cx = c[0] - target.x, cy = c[3] + c[2] * 0.7 - target.y, cz = c[1] - target.z, rr = c[2] * 1.2;
      const k = Math.min(dist, Math.max(0, cx * dx + cy * dy + cz * dz));
      const ex = cx - dx * k, ey = cy - dy * k, ez = cz - dz * k;
      if (ex * ex + ey * ey + ez * ez < rr * rr) return true;
    }
    return false;
  }
  /** 从 yaw 开始找一个不被树冠挡住的机位方向（目标点取 _t） */
  clearYaw(yaw, dist) {
    for (const off of [0, 0.45, -0.45, 0.9, -0.9, 1.4, -1.4, 2.0, -2.0, 2.6, -2.6, 3.14]) if (!this.blocked(_t, yaw + off, dist)) return yaw + off;
    return yaw;
  }
}
