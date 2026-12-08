// 弹道系统：所有飞行物（子弹、针刺、火箭弹、南瓜炮弹、追踪种子……）的更新与碰撞。
// 每个种类用一个 InstancedMesh 池，绘制调用数与子弹数量无关。
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { raycast } from './physics.js';
import { rand, randUnit, clamp, TAU } from './util.js';
import { C } from './fx.js';
import { colored, compose, indexGeometry, MAT } from './batch.js';
import { FLAME_U, FLAME_ROOT, FLAME_LEN, FLAME_HALO_LEN, FLAME_CORE_LEN, SMOKE_LEN, flameMat, flameCoreGeo, flameOuterGeo, flameHaloGeo, flameSmokeGeo, smokePuffGeo } from './flame.js';
import { COB_PTS, cobF, footballParts } from './rigs.js';

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion(), _p = new THREE.Vector3(), _s = new THREE.Vector3(), _d = new THREE.Vector3(), _v = new THREE.Vector3();
const Z = new THREE.Vector3(0, 0, 1), X = new THREE.Vector3(1, 0, 0), _up = new THREE.Vector3(0, 1, 0);
/** 火箭弹尾焰的三层材质（柔光 / 外焰 / 焰心）：所有火箭弹共用，着色器程序按层共用 */
const ROCKET_FLAME_MATS = [
  flameMat(2, FLAME_HALO_LEN, 0, 0xff8a2a, 0xff5a14, 0xc82a08, FLAME_LEN),
  flameMat(1, FLAME_LEN, 0, 0xffc860, 0xff7a14, 0xe0340c, FLAME_LEN),
  flameMat(0, FLAME_CORE_LEN, 0, 0xffffff, 0xffe890, 0xffa030, FLAME_LEN),
];
/** 老兵火箭弹的尾迹（spawn 时带 wake: 1 才画）：火舌末端接一段 len 米长的连续烟柱，烟柱末端之后散成 puffs 团球状的烟 */
const ROCKET_WAKE = { len: 2, puffs: 3, gap: 0.5, rate: 4, d0: 1.65, s0: 0.15, s1: 0.25 };
const ROCKET_SMOKE_MAT = flameMat(3, SMOKE_LEN, 1.3, 0xdcd6cc, 0xbfc1c6, 0xbfc1c6);
const ROCKET_PUFF_MATS = [0, 1, 2].map((i) => flameMat(4, 1, 0.5 + i * 3.7, 0xc4c6ca, 0xc4c6ca, 0xc4c6ca, 1, {
  uSlot: { value: i }, uN: { value: ROCKET_WAKE.puffs }, uRate: { value: ROCKET_WAKE.rate }, uD0: { value: ROCKET_WAKE.d0 }, uGap: { value: ROCKET_WAKE.gap }, uS0: { value: ROCKET_WAKE.s0 }, uS1: { value: ROCKET_WAKE.s1 },
}));
const _skip = new Set(); // 第二次射线检测时临时跳过的目标（腾空中的玩家）

// ---- 弹种模型：带顶点色的零件拼成一个几何体（+Z 为飞行方向，+Y 为上） ----
const HALF = Math.PI / 2;
const sph = (r, w = 10, h = 8) => new THREE.SphereGeometry(r, w, h);
const cyl = (r0, r1, h, seg = 8) => new THREE.CylinderGeometry(r0, r1, h, seg);
const box = (x, y, z) => new THREE.BoxGeometry(x, y, z);
/** 复制几何体、写入顶点色并摆到指定位置（位移 / 欧拉角 / 缩放） */
function part(geo, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  const g = colored(geo, color);
  geo.dispose();
  g.applyMatrix4(compose(x, y, z, rx, ry, rz, sx, sy, sz));
  return g;
}
function parts(list) {
  const g = mergeGeometries(list, false);
  for (const x of list) x.dispose();
  return g;
}

/** 樱桃炸弹的几何体：两颗带怒目的樱桃 + 相连的果梗和一片叶子 */
const cherryGeo = () => parts([
  part(sph(0.2, 12, 10), 0xe3222a, -0.17, -0.06, 0),
  part(sph(0.2, 12, 10), 0xd81c24, 0.17, -0.06, 0),
  part(cyl(0.022, 0.022, 0.36, 5), 0x3f9a2c, -0.09, 0.2, 0, 0, 0, -0.45),
  part(cyl(0.022, 0.022, 0.36, 5), 0x3f9a2c, 0.09, 0.2, 0, 0, 0, 0.45),
  part(sph(0.1, 8, 6), 0x4fb832, 0.1, 0.36, 0, 0, 0, 0.4, 1, 0.25, 0.6),
  part(sph(0.05, 6, 5), 0xffffff, -0.2, -0.02, 0.165), part(sph(0.026, 5, 4), 0x1a1a1a, -0.21, -0.03, 0.205),
  part(sph(0.05, 6, 5), 0xffffff, 0.14, -0.02, 0.165), part(sph(0.026, 5, 4), 0x1a1a1a, 0.13, -0.03, 0.205),
]);

// ---- 土豆地雷：土豆本体 + 眼睛嘴巴 + 头顶的引信灯；落地后再加一圈土块（自然朝向：+Y 朝上，+Z 是脸） ----
const LAMP = [-0.015, 0.7, 0]; // 引信灯（红灯泡）的位置
const SPUD = 0xe2cd9c, SPUD_DENT = 0xc8b07a;
const lump = new THREE.IcosahedronGeometry(1, 0); // 土块：二十面体，棱角分明
// 土豆本体的半轴（半径 0.46 的球压扁成 1.15 / 0.8 / 1）
const SPUD_AX = [0.46 * 1.15, 0.46 * 0.8, 0.46];
/** 表皮上的浅坑：贴着曲面的小扁球，大半埋进本体里，只露出一点深色的斑 */
const spudDent = (px, py, pz, s) => {
  // (px,py,pz) 是本体表面附近的一点：先换算成单位球上的方向，再求曲面法线
  const ux = px / SPUD_AX[0], uy = py / SPUD_AX[1], uz = pz / SPUD_AX[2], ul = Math.hypot(ux, uy, uz);
  let nx = ux / SPUD_AX[0], ny = uy / SPUD_AX[1], nz = uz / SPUD_AX[2];
  const nl = Math.hypot(nx, ny, nz); nx /= nl; ny /= nl; nz /= nl;
  const t = 0.03, k = t * 0.55; // 沿法线的厚度 3 厘米，中心压进本体 1.65 厘米 → 只鼓出 1.35 厘米
  // 欧拉角 XYZ：先绕 Z 再绕 X，把小球的 +Y 轴转到法线方向
  return part(sph(1, 12, 8), SPUD_DENT, SPUD_AX[0] * ux / ul - nx * k, SPUD_AX[1] * uy / ul - ny * k, SPUD_AX[2] * uz / ul - nz * k, Math.atan2(nz, ny), 0, -Math.asin(nx), s, t, s);
};
const spudParts = (dirt) => {
  const L = [
    part(sph(0.46, 18, 14), SPUD, 0, 0, 0, 0, 0, 0, 1.15, 0.8, 1),
    // 表皮上的几处浅坑
    spudDent(-0.27, 0.2, 0.31, 0.085),
    spudDent(0.42, 0.16, 0.12, 0.06),
    spudDent(0.14, 0.31, -0.16, 0.07),
    spudDent(-0.22, 0.06, -0.4, 0.055),
    // 眼睛：左大右小，各带一点高光
    part(sph(0.1, 10, 8), 0x15110d, -0.14, 0.04, 0.415, 0, 0, 0, 0.85, 1.2, 0.45),
    part(sph(0.075, 10, 8), 0x15110d, 0.2, 0.1, 0.405, 0, 0, 0, 0.85, 1.2, 0.45),
    part(sph(0.032, 6, 5), 0xffffff, -0.17, 0.1, 0.455),
    part(sph(0.024, 6, 5), 0xffffff, 0.18, 0.145, 0.44),
    // 嘴巴：一道弯弯的笑（跟着土豆的弧面往里收）。位置要在土丘线以上，落地后才不会被土挡住
    part(new THREE.TorusGeometry(0.062, 0.016, 5, 10, Math.PI), 0x4a3520, 0.08, -0.03, 0.455, 0.3, 0.17, Math.PI),
    // 引信灯的底座：一根略微歪斜的灰色短柱
    part(box(0.1, 0.24, 0.1), 0x8d9299, 0, 0.45, 0, 0, 0, 0.12),
  ];
  if (dirt) {
    // 土堆：压扁的土丘 + 一圈大小不一的土块，把土豆下半截埋住（地面在本体中心下方 0.2 米处）
    // 土丘压得比较扁，脸前面的土块也特意压小压低：嘴巴要在土丘线以上，落地后才看得见
    L.push(part(sph(0.62, 14, 8), 0x6b4a28, 0, -0.2, 0, 0, 0, 0, 1, 0.22, 1));
    for (let i = 0; i < 12; i++) {
      const a = (i + 0.5) / 12 * TAU, front = Math.max(0, Math.cos(a)), r = 0.5 + (i % 3) * 0.06, s = (0.11 + (i % 4) * 0.022) * (1 - 0.45 * front);
      L.push(part(lump, i % 2 ? 0x7d5a30 : 0x5f4220, Math.sin(a) * r, -0.19 + (i % 3) * 0.03, Math.cos(a) * r, i * 0.7, a, i * 1.3, s * 1.3, s * 0.85, s));
    }
  }
  return L;
};
const lampParts = (x, y, z) => [
  part(sph(0.16, 12, 10), 0xe0261c, x, y, z),
  part(sph(0.05, 6, 5), 0xffffff, x - 0.06, y + 0.065, z + 0.105),
];

/** 玉米粒：圆角方块状的「枕头」（超椭球），法线按解析式给 */
const kernelPillow = () => {
  const g = colored(new THREE.SphereGeometry(0.5, 8, 5), 0xffd23a), p = g.attributes.position, n = g.attributes.normal, e = 3.4;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i) * 2, y = p.getY(i) * 2, z = p.getZ(i) * 2;
    const k = Math.pow(Math.abs(x) ** e + Math.abs(y) ** e + Math.abs(z) ** e, 1 / e) || 1;
    const X = x / k, Y = y / k, Z = z / k;
    p.setXYZ(i, X * 0.5, Y * 0.5, Z * 0.5);
    const nx = Math.sign(X) * Math.abs(X) ** (e - 1), ny = Math.sign(Y) * Math.abs(Y) ** (e - 1), nz = Math.sign(Z) * Math.abs(Z) ** (e - 1), l = Math.hypot(nx, ny, nz) || 1;
    n.setXYZ(i, nx / l, ny / l, nz / l);
  }
  return g.scale(0.11, 0.09, 0.14);
};

const KERNEL = new THREE.SphereGeometry(1, 6, 4); // 飞行玉米棒上的玉米粒：压扁的椭球（只在生成模型时用，不直接渲染）
/** 飞行中的玉米棒：棒芯 + 一圈圈玉米粒（相邻两列错开半行），尖端朝 +Z。L 为棒长，R 为最粗处的半径 */
const cobGeo = (L, R, cols) => {
  const list = [], m = new THREE.Matrix4(), q = new THREE.Quaternion(), e = new THREE.Euler(0, 0, 0, 'YXZ'), p = new THREE.Vector3(), s = new THREE.Vector3();
  const add = (geo, color, x, y, z, rx, ry, sx, sy, sz) => {
    const g = colored(geo, color);
    g.applyMatrix4(m.compose(p.set(x, y, z), q.setFromEuler(e.set(rx, ry, 0)), s.set(sx, sy, sz)));
    list.push(g);
  };
  const core = new THREE.LatheGeometry([[0, 0], ...COB_PTS.map(([t, f]) => [f * R * 0.93, t * L])].map(([x, y]) => new THREE.Vector2(x, y)), 10);
  add(core, 0xc8891a, 0, -L / 2, 0, 0, 0, 1, 1, 1);
  core.dispose();
  const kw = TAU * R / cols, KC = [0xf7c531, 0xf2b322, 0xf7c531, 0xe9a51c, 0xfbe9a6];
  let yy = 0.03 * L, row = 0, k = 0;
  while (yy < L * 0.97) {
    const t = yy / L, f = cobF(t), rr = f * R, h = Math.max(0.95 * kw * f, 0.035 * L);
    if (rr > 0.035) {
      const slope = (cobF(Math.min(1, t + 0.03)) - cobF(Math.max(0, t - 0.03))) * R / (0.06 * L);
      const d = 0.02 + rr * 0.2, rad = rr * 0.93 + d * 0.3;
      for (let c = 0; c < cols; c++) {
        const a = (c + (row % 2) * 0.5) / cols * TAU, yc = yy + h * 0.5;
        add(KERNEL, KC[(k++ * 7 + c * 3) % KC.length], Math.sin(a) * rad, yc - L / 2, Math.cos(a) * rad, Math.atan(slope), a, kw * f * 0.57, h * 0.56, d * 0.5);
      }
    }
    yy += h; row++;
  }
  return parts(list).rotateX(HALF);
};

// ---- 阳光弹：一枚细长的发光能量弹——头圆尾尖的白色弹芯，外面罩两层同样拉长的加色光晕（内圈亮黄、外圈金橙），+Z 为飞行方向 ----
/** 头圆尾尖的「光梭」：绕飞行方向旋成的一条回转体。r 是最粗处的半径，z0 尾尖、z1 弹头；tail 越大尾巴收得越细 */
const boltGeo = (r, z0, z1, tail = 1.2, seg = 14) => {
  const L = z1 - z0, h = Math.min(r * 2.6, L * 0.3), pts = [];
  for (let i = 0; i <= 8; i++) { const s = i / 8; pts.push(new THREE.Vector2(Math.max(1e-3, r * Math.pow(Math.sin(s * HALF), tail)), z0 + (L - h) * s)); } // 尾巴：从尖到最粗
  for (let i = 1; i <= 6; i++) { const u = i / 6; pts.push(new THREE.Vector2(Math.max(1e-3, r * Math.sqrt(1 - u * u)), z1 - h + h * u)); } // 弹头：一段半椭圆
  return new THREE.LatheGeometry(pts, seg);
};
/** 沿 Z 给顶点色做渐变：z 从 z0（尾）到 z1（头）依次经过 stops；k 是整体亮度倍数（超过 1 的部分交给后期泛光） */
function tintZ(g, z0, z1, stops, k = 1) {
  const p = g.attributes.position, c = g.attributes.color, a = new THREE.Color(), b = new THREE.Color(), t = new THREE.Color(), n = stops.length - 1;
  for (let i = 0; i < p.count; i++) {
    const u = clamp((p.getZ(i) - z0) / (z1 - z0), 0, 1) * n, j = Math.min(n - 1, Math.floor(u));
    t.copy(a.set(stops[j])).lerp(b.set(stops[j + 1]), u - j);
    c.setXYZ(i, t.r * k, t.g * k, t.b * k);
  }
  return g;
}
const SUN_T0 = -2.2, SUN_T1 = 0.34; // 弹芯沿飞行方向的范围：尾尖 → 弹头
const sunGeo = () => { // 弹芯：尾尖橙 → 金黄 → 淡黄 → 弹头白
  const g = tintZ(part(boltGeo(0.085, SUN_T0, SUN_T1), 0xffffff, 0, 0, 0, HALF), SUN_T0, SUN_T1, [0xff7a1a, 0xffc23a, 0xfff0b0, 0xffffff], 1.4); // 沿轴线看：尾巴橙、弹头白
  indexGeometry(g);
  return g;
};
const sunHaloGeo = () => { // 光晕：内圈亮黄、外圈金黄，越往尾巴越偏金
  const a0 = SUN_T0 - 0.3, a1 = SUN_T1 + 0.08, b0 = SUN_T0 - 0.7, b1 = SUN_T1 + 0.18;
  const g = parts([
    tintZ(part(boltGeo(0.17, a0, a1), 0xffffff, 0, 0, 0, HALF), a0, a1, [0xffb22e, 0xffd84a, 0xfff2a8], 0.85),
    tintZ(part(boltGeo(0.3, b0, b1), 0xffffff, 0, 0, 0, HALF), b0, b1, [0xffc23a, 0xffd24a, 0xffe066], 0.5), // 外圈和尾巴都偏黄：暗的橙色加色叠在蓝天上会发紫
  ]);
  indexGeometry(g);
  return g;
};

export const KINDS = {
  pea: { r: 0.16, color: 0x6fd03a, lit: true, cap: 320, stretch: 0.006 },
  // 脉冲弹：一粒发亮的蓝色能量弹——顺着飞行方向拉长的浅蓝弹芯，外面罩两层同样拉长的加色柔光（内圈亮青、外圈蓝），不带拖尾
  pulse: {
    r: 0.038, color: 0x5fc8ff, lit: false, cap: 260, stretch: 0,
    make: () => parts([part(sph(0.038, 12, 9), 0xdff6ff, 0, 0, 0, 0, 0, 0, 1, 1, 2.75)]),
    halo: () => parts([
      part(sph(0.07, 12, 9), 0x8fdcff, 0, 0, 0, 0, 0, 0, 1, 1, 2.6),
      part(sph(0.125, 14, 10), 0x2a8cff, 0, 0, 0, 0, 0, 0, 1, 1, 2.4),
    ]),
  },
  // 玉米粒：金黄色的「枕头」
  kernel: { r: 0.075, color: 0xffd23a, lit: true, cap: 400, stretch: 0.006, make: kernelPillow },
  // 玉米加农炮：一整根大玉米棒，尖端朝前
  cobBig: { r: 0.2, color: 0xf7c531, lit: true, cap: 6, stretch: 0, make: () => cobGeo(1.1, 0.2, 10) },
  // 小玉米加农炮：边飞边翻滚
  cobSmall: { r: 0.1, color: 0xf7c531, lit: true, cap: 24, stretch: 0, spin: 5, make: () => cobGeo(0.5, 0.1, 8) },
  needle: { r: 0.06, h: 1.0, color: 0xfff4d0, lit: false, cap: 220, stretch: 0.006 },
  needleBig: { r: 0.12, h: 1.8, color: 0xffffff, lit: false, cap: 16, stretch: 0.008 },
  // 阳光弹（彩虹葵葵）：一枚细长的发光能量弹——白色弹芯 + 两层暖色光晕；外形已经拉得很长，不再随弹速拉伸；不带粒子拖尾（弹体自带渐隐的光尾）；haloPreview：职业预览里也挂同一份光晕
  sun: { r: 0.24, color: 0xffd23a, lit: false, cap: 160, stretch: 0, make: sunGeo, halo: sunHaloGeo, haloPreview: true },
  // 火箭弹：军绿弹体 + 红色锥形弹头 + 黄色环 + 十字尾翼 + 喷口
  rocket: {
    r: 0.13, color: 0xffa040, lit: true, cap: 16, stretch: 0, glow: 0.12,
    flame: { len: 1.8, root: 0.07 }, smokeBack: 1.9, wake: ROCKET_WAKE, // 尾焰：根部贴着喷口内沿、往后喷 1.8 米；尾烟从火舌末端开始；wake 是老兵火箭弹的尾迹（见上）
    make: () => parts([
      part(cyl(0.075, 0.075, 0.46, 8), 0x4a5a3a, 0, 0, 0, HALF),
      part(new THREE.ConeGeometry(0.075, 0.24, 8), 0xc8372d, 0, 0, 0.35, HALF),
      part(cyl(0.08, 0.08, 0.04, 8), 0xffd23a, 0, 0, 0.21, HALF),
      part(box(0.3, 0.014, 0.16), 0x3a3f46, 0, 0, -0.2),
      part(box(0.014, 0.3, 0.16), 0x3a3f46, 0, 0, -0.2),
      part(cyl(0.05, 0.07, 0.06, 8), 0x2a2a2e, 0, 0, -0.26, HALF),
    ]),
  },
  // 巨型柑橘炮弹：一颗带瓣、顶着绿叶的柑橘，边飞边慢慢翻滚，拖着一条橙色的尘尾
  citron: {
    r: 0.62, color: 0xff8a1e, lit: true, cap: 8, stretch: 0, spin: 2.5, trailLife: 0.3,
    smoke: 1, smokeFrom: 0.8, smokeBack: 0.6, smokeGap: 0.9, smokeSize: 1.7, smokeColor: [1, 0.7, 0.38, 0.42],
    make: () => parts([
      part(sph(0.62, 16, 12), 0xff8a1e),
      ...[0, 1, 2, 3, 4, 5, 6, 7].map((i) => { const a = i / 8 * TAU; return part(sph(0.34, 10, 8), i % 2 ? 0xf2700f : 0xff9a2e, Math.sin(a) * 0.34, 0, Math.cos(a) * 0.34); }),
      part(cyl(0.05, 0.07, 0.14, 6), 0x3a8a2c, 0, 0.62, 0),
      part(sph(0.16, 8, 6), 0x4fae3a, 0.16, 0.66, 0, 0, 0, 0.4, 1.7, 0.3, 1),
    ]),
  },
  // 炸药桶（拆迁者投掷）：木桶 + 两道铁箍 + 桶顶的引信火星，边飞边翻滚
  barrel: {
    r: 0.45, color: 0xd94a3d, lit: true, cap: 16, stretch: 0, spin: 4, trailLife: 0.25,
    make: () => parts([
      part(cyl(0.4, 0.4, 0.78, 12), 0x8a5a2b),
      part(cyl(0.44, 0.4, 0.1, 12), 0x9a6532, 0, 0.44, 0),
      part(cyl(0.4, 0.44, 0.1, 12), 0x9a6532, 0, -0.44, 0),
      part(cyl(0.455, 0.455, 0.07, 12), 0x2f2f33, 0, 0.24, 0),
      part(cyl(0.455, 0.455, 0.07, 12), 0x2f2f33, 0, -0.24, 0),
      part(sph(0.07, 6, 5), 0xffc040, 0.1, 0.55, 0),
    ]),
  },
  // 土豆地雷：洋葱飞行器投下的土豆地雷（红灯朝上，边落边微微前倾），落地埋进土里 1 秒后引爆
  spud: {
    r: 0.42, color: 0xe2cd9c, lit: true, cap: 24, stretch: 0, spin: 0.6, trailLife: 0.16,
    glow: 0.1, // 自发光调低：飞行时眼睛保持黑色（默认的 0.3 会把黑眼珠染成橄榄色）
    // 弹道系统把 +Z 对准飞行方向（下落）：把模型整体转 90°，让头顶的红灯在下落时朝上
    make: () => parts([...spudParts(false), ...lampParts(LAMP[0], LAMP[1], LAMP[2])]).rotateX(-HALF),
  },
  // 樱桃炸弹：两颗带怒目的樱桃 + 相连的果梗和一片叶子
  cherry: {
    r: 0.34, color: 0xe3222a, lit: true, cap: 12, stretch: 0, spin: 5,
    make: cherryGeo,
  },
  // 弩箭：深色木杆 + 钢制箭头 + 红色十字尾羽
  bolt: {
    r: 0.045, h: 0.85, color: 0xfff0c0, lit: false, cap: 200, stretch: 0.004,
    make: () => parts([
      part(cyl(0.022, 0.022, 0.7, 6), 0x8a5a2b, 0, 0, -0.02, HALF),
      part(new THREE.ConeGeometry(0.055, 0.17, 5), 0xdfe6ee, 0, 0, 0.41, HALF),
      part(cyl(0.03, 0.03, 0.03, 6), 0x555b66, 0, 0, 0.3, HALF),
      part(box(0.005, 0.12, 0.18), 0xe2472f, 0, 0, -0.31),
      part(box(0.12, 0.005, 0.18), 0xe2472f, 0, 0, -0.31),
    ]),
  },
  ball: { r: 0.25, color: 0x2a2a2e, lit: true, cap: 40, stretch: 0 },
  // 射钉：钢钉身 + 尖头 + 宽钉帽
  nail: {
    r: 0.05, h: 0.7, color: 0xdfe6ee, lit: false, cap: 260, stretch: 0.004,
    make: () => parts([
      part(cyl(0.028, 0.028, 0.56, 6), 0xc9d2dc, 0, 0, -0.02, HALF),
      part(new THREE.ConeGeometry(0.04, 0.16, 6), 0xffffff, 0, 0, 0.34, HALF),
      part(cyl(0.085, 0.085, 0.03, 8), 0x8d98a5, 0, 0, -0.3, HALF),
      part(cyl(0.04, 0.04, 0.04, 6), 0x8d98a5, 0, 0, -0.27, HALF),
    ]),
  },
  // 橄榄球：与角色手里的是同一份模型（皮面、环带、拼缝、缝线），边飞边翻滚
  football: {
    r: 0.21, color: 0x8a4a22, lit: true, cap: 80, stretch: 0, spin: 15,
    make: () => parts(footballParts().map((g) => g.clone())),
  },
  // 花盆：陶盆 + 泥土 + 一株小向日葵
  pot: {
    r: 0.3, color: 0xc46a3a, lit: true, cap: 8, stretch: 0, spin: 4,
    make: () => parts([
      part(cyl(0.22, 0.15, 0.24, 10), 0xc46a3a, 0, -0.04, 0),
      part(cyl(0.25, 0.25, 0.05, 10), 0xd67a48, 0, 0.09, 0),
      part(cyl(0.2, 0.2, 0.02, 10), 0x4a3220, 0, 0.115, 0),
      part(cyl(0.02, 0.02, 0.2, 5), 0x3f9a2c, 0, 0.22, 0),
      part(cyl(0.13, 0.13, 0.03, 10), 0xffd23a, 0, 0.33, 0, HALF),
      part(cyl(0.06, 0.06, 0.04, 8), 0x7a4a1e, 0, 0.33, 0.005, HALF),
    ]),
  },
  // 奇点弹：小鬼终极技能扔出的黑洞——漆黑的球核，轮廓处一圈紫蓝色的光（见 rimMat）
  void: {
    r: 0.26, color: 0x8a4dff, lit: false, cap: 6, stretch: 0, trailLife: 0.24,
    make: () => parts([part(sph(0.22, 20, 14), 0x8a4dff, 0, 0, 0)]),
    rim: true,
  },
};

// ---- 黄色炸药捆：三根并排的黄色炸药棒 + 两道黑色胶带（引信由 addFuse 单独加，会随倒计时烧短） ----
const STICK = 0xf2c12e, STICK_END = 0xd8a31c, TAPE = 0x1b1b1e;
const stickParts = (x) => [
  part(cyl(0.075, 0.075, 0.6, 10), STICK, x, 0.36, 0), // 棒身
  part(cyl(0.058, 0.075, 0.06, 10), STICK_END, x, 0.69, 0), // 顶端收口
  part(cyl(0.075, 0.058, 0.06, 10), STICK_END, x, 0.03, 0), // 底端收口
];
const dynamiteParts = () => [
  ...stickParts(-0.15), ...stickParts(0), ...stickParts(0.15),
  part(cyl(0.26, 0.26, 0.08, 16), TAPE, 0, 0.2, 0, 0, 0, 0, 1, 1, 0.38), // 下面那道胶带
  part(cyl(0.26, 0.26, 0.08, 16), TAPE, 0, 0.52, 0, 0, 0, 0, 1, 1, 0.38), // 上面那道胶带
];
/** 黄色炸药捆的模型：丢下后由可部署物系统接手（带会烧短的引信） */
export function dynamiteMesh() {
  const m = new THREE.Mesh(parts(dynamiteParts()), MAT.lit);
  m.castShadow = true; m.receiveShadow = true;
  return m;
}

/** 樱桃炸弹的模型：和飞行中的樱桃弹完全一致，落地后由可部署物系统接手（带引信） */
export function cherryMesh() {
  const m = new THREE.Mesh(cherryGeo(), new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, emissive: 0xe3222a, emissiveIntensity: 0.3, roughness: 0.5 }));
  m.position.y = 0.27; // 两颗樱桃刚好落在地面上
  return m;
}

/** 土豆地雷的模型：落地后由可部署物系统接手（带土堆；引信灯单独一个网格，方便让它闪） */
export function spudProp() {
  const g = new THREE.Group();
  const body = new THREE.Mesh(parts(spudParts(true)), MAT.lit);
  body.castShadow = true; body.receiveShadow = true;
  const lamp = new THREE.Mesh(parts(lampParts(0, 0, 0)), MAT.glow);
  lamp.position.set(LAMP[0], LAMP[1], LAMP[2]);
  g.add(body, lamp);
  g.userData.lamp = lamp;
  return g;
}

/** 弹丸外圈的柔光材质：加色混合、不写深度；亮度按「正对视线」衰减，边缘自然淡出成一团光。
 *  用在实例化网格上，法线要先乘实例矩阵，否则每颗弹丸的亮斑不在正对镜头的位置；职业预览用的是另一个渲染器，自己另建一份 */
export function glowMaterial() {
  const m = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vGlowK;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n\tvec3 gN = normal;\n\t#ifdef USE_INSTANCING\n\t\tgN = mat3( instanceMatrix ) * gN;\n\t#endif\n\tvGlowK = pow( max( dot( normalize( normalMatrix * gN ), normalize( - mvPosition.xyz ) ), 0.0 ), 2.2 );');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vGlowK;')
      .replace('#include <opaque_fragment>', 'gl_FragColor = vec4( diffuseColor.rgb * vGlowK, 1.0 );');
  };
  m.customProgramCacheKey = () => 'projGlow1';
  return m;
}
let _glow = null; // 游戏里的弹丸共用一份（模块级单例）
function glowMat() { return _glow || (_glow = glowMaterial()); }

/** 黑色球核 + 轮廓处一圈发亮的紫蓝色光（菲涅尔：正对视线处全黑，越靠轮廓越亮）：小鬼的奇点弹 */
let _rim = null;
function rimMat() {
  if (_rim) return _rim;
  const m = new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vRimK;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n\tvec3 rN = normal;\n\t#ifdef USE_INSTANCING\n\t\trN = mat3( instanceMatrix ) * rN;\n\t#endif\n\tvRimK = pow( 1.0 - max( dot( normalize( normalMatrix * rN ), normalize( - mvPosition.xyz ) ), 0.0 ), 2.2 );');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vRimK;')
      .replace('#include <opaque_fragment>', 'gl_FragColor = vec4( diffuseColor.rgb * ( 0.012 + vRimK * 3.2 ), 1.0 );');
  };
  m.customProgramCacheKey = () => 'projRim1';
  return (_rim = m);
}

class Pool {
  constructor(scene, def) {
    const geo = def.make ? def.make() : def.h ? new THREE.ConeGeometry(def.r, def.h, 5).rotateX(Math.PI / 2) : new THREE.SphereGeometry(def.r, 10, 8);
    if (def.sx) geo.scale(def.sx, def.sy || 1, def.sz || 1);
    const vc = !!def.make;
    const mat = def.rim ? rimMat() : def.lit
      ? new THREE.MeshStandardMaterial({ color: vc ? 0xffffff : def.color, vertexColors: vc, emissive: def.color, emissiveIntensity: def.glow === undefined ? (vc ? 0.3 : 0.5) : def.glow, roughness: 0.5 })
      : new THREE.MeshBasicMaterial({ color: vc ? 0xffffff : def.color, vertexColors: vc, toneMapped: false });
    this.def = def;
    this.mesh = new THREE.InstancedMesh(geo, mat, def.cap);
    this.mesh.frustumCulled = false; this.mesh.count = 0;
    this.cap = def.cap; this.free = []; this.used = 0;
    this.zero = new THREE.Matrix4().makeScale(0, 0, 0);
    for (let i = def.cap - 1; i >= 0; i--) this.free.push(i);
    scene.add(this.mesh);
    if (def.halo) { // 外圈柔光：单独一个实例化网格，和弹丸共用同一套实例编号
      this.halo = new THREE.InstancedMesh(def.halo(), glowMat(), def.cap);
      this.halo.frustumCulled = false; this.halo.count = 0; this.halo.renderOrder = 6;
      scene.add(this.halo);
    }
    if (def.flame) { // 尾焰火舌：柔光 / 外焰 / 焰心三层实例化网格（外形见 flame.js），和弹丸共用同一套实例编号
      this.flames = [flameHaloGeo(), flameOuterGeo(), flameCoreGeo()].map((geo, i) => {
        const m = new THREE.InstancedMesh(geo, ROCKET_FLAME_MATS[i], def.cap);
        m.frustumCulled = false; m.count = 0; m.renderOrder = 28; m.userData.noAO = true;
        scene.add(m);
        return m;
      });
    }
    if (def.wake) { // 老兵火箭弹的尾迹：烟柱 + 几团球状烟（实例编号与弹丸对应；没带 wake 的火箭弹，这些实例的矩阵全为 0）
      this.wake = [flameSmokeGeo(), ...ROCKET_PUFF_MATS.map(() => smokePuffGeo())].map((geo, i) => {
        const m = new THREE.InstancedMesh(geo, i ? ROCKET_PUFF_MATS[i - 1] : ROCKET_SMOKE_MAT, def.cap);
        m.frustumCulled = false; m.count = 0; m.renderOrder = 27; m.userData.noAO = true;
        scene.add(m);
        return m;
      });
    }
  }
  alloc() {
    if (!this.free.length) return -1;
    const i = this.free.pop();
    if (i >= this.used) this.used = i + 1;
    this.mesh.count = this.used;
    if (this.halo) this.halo.count = this.used;
    if (this.flames) for (const f of this.flames) f.count = this.used;
    if (this.wake) for (const f of this.wake) f.count = this.used;
    return i;
  }
  release(i) {
    this.mesh.setMatrixAt(i, this.zero); if (this.halo) this.halo.setMatrixAt(i, this.zero);
    if (this.flames) for (const f of this.flames) f.setMatrixAt(i, this.zero);
    if (this.wake) for (const f of this.wake) f.setMatrixAt(i, this.zero);
    this.free.push(i);
  }
  flush() {
    this.mesh.instanceMatrix.needsUpdate = true; if (this.halo) this.halo.instanceMatrix.needsUpdate = true;
    if (this.flames) for (const f of this.flames) f.instanceMatrix.needsUpdate = true;
    if (this.wake) for (const f of this.wake) f.instanceMatrix.needsUpdate = true;
  }
  clear() {
    for (let i = 0; i < this.used; i++) {
      this.mesh.setMatrixAt(i, this.zero); if (this.halo) this.halo.setMatrixAt(i, this.zero);
      if (this.flames) for (const f of this.flames) f.setMatrixAt(i, this.zero);
    if (this.wake) for (const f of this.wake) f.setMatrixAt(i, this.zero);
    }
    this.free.length = 0;
    for (let i = this.cap - 1; i >= 0; i--) this.free.push(i);
    this.used = 0; this.mesh.count = 0;
    this.mesh.instanceMatrix.needsUpdate = true;
    if (this.halo) { this.halo.count = 0; this.halo.instanceMatrix.needsUpdate = true; }
    if (this.flames) for (const f of this.flames) { f.count = 0; f.instanceMatrix.needsUpdate = true; }
    if (this.wake) for (const f of this.wake) { f.count = 0; f.instanceMatrix.needsUpdate = true; }
  }
}

export class ProjectileSystem {
  constructor(game) {
    this.game = game; this.list = []; this.pools = {};
    for (const id in KINDS) this.pools[id] = new Pool(game.scene, KINDS[id]);
  }

  spawn(o) {
    const def = KINDS[o.kind];
    if (!def) return null;
    const pool = this.pools[o.kind], idx = pool.alloc();
    if (idx < 0) return null;
    const p = {
      kind: o.kind, pool, idx, x: o.x, y: o.y, z: o.z, vx: o.dx * o.speed, vy: o.dy * o.speed, vz: o.dz * o.speed, speed: o.speed,
      gravity: o.gravity || 0, life: o.life || 2, age: 0, travel: 0, damage: o.damage, team: o.team, owner: o.owner,
      radius: o.radius || 0.08, headMul: o.headMul || 1.5, splash: o.splash || null, burn: o.burn || null, pierce: !!o.pierce, bounce: o.bounce || 0,
      homing: o.homing || 0, target: null, knock: o.knock || 0, falloff: o.falloff || null, groundBurst: !!o.groundBurst, worldOnly: !!o.worldOnly,
      ox: o.ox || 0, oy: o.oy || 0, oz: o.oz || 0, trail: o.trail || 0, onHit: o.onHit || null, onEnd: o.onEnd || null, burst: o.burst || null,
      shock: o.shock || 0, charged: !!o.charged, // 带电的豌豆：命中时追加的电击伤害（shock）、飞行时的电光（charged）
      streak: o.streak || 0, streakW: o.streakW || 0.05, streakColor: o.streakColor || 0, coreW: o.coreW || 0, coreColor: o.coreColor || 0, minPx: o.minPx || 0, maxPx: o.maxPx || 0, solid: o.solid || 0, smoke: o.smoke || 0, smokeFrom: o.smokeFrom || 0, wake: o.wake ? 1 : 0,
      hitSet: o.pierce ? new Set() : null,
    };
    if (pool.wake && !p.wake) for (const f of pool.wake) f.setMatrixAt(idx, pool.zero); // 没带尾迹的火箭弹（机甲导弹）：这一格不画烟
    if (p.homing) p.target = this.game.nearestEnemy(p.team, p.x, p.y, p.z, 32);
    this.list.push(p);
    return p;
  }

  update(dt) {
    const g = this.game, cols = g.world.cols, list = this.list, cam = g.camera.position;
    FLAME_U.value = g.time;
    for (let i = list.length - 1; i >= 0; i--) {
      const p = list[i], def = p.pool.def;
      p.age += dt;
      if (p.charged) { // 带电的豌豆：一路拖着电光，隔几帧再往后迸出一道细电弧
        g.fx.p({ add: true, x: p.x, y: p.y, z: p.z, life: 0.12, s0: 0.56, s1: 0.05, c0: [0.82, 0.95, 1, 1] });
        if (Math.random() < dt * 30) g.fx.bolt(p.x, p.y, p.z, p.x - p.vx * 0.02 + rand(-0.35, 0.35), p.y - p.vy * 0.02 + rand(-0.35, 0.35), p.z - p.vz * 0.02 + rand(-0.35, 0.35), { segs: 4, w: 0.034, life: 0.07, jitter: 0.3, minPx: 1.8, maxPx: 5, fork: 0, glow: 4 });
      }
      if (p.homing) {
        if (!p.target || !p.target.alive) p.target = g.nearestEnemy(p.team, p.x, p.y, p.z, 30);
        if (p.target) {
          p.target.chest(_v); _v.sub(_p.set(p.x, p.y, p.z)).normalize();
          _d.set(p.vx, p.vy, p.vz).normalize();
          _d.lerp(_v, Math.min(1, p.homing * dt)).normalize();
          p.vx = _d.x * p.speed; p.vy = _d.y * p.speed; p.vz = _d.z * p.speed;
        }
      }
      const px = p.x, py = p.y, pz = p.z;
      p.vy -= p.gravity * dt;
      let nx = px + p.vx * dt, ny = py + p.vy * dt, nz = pz + p.vz * dt;
      let dx = nx - px, dy = ny - py, dz = nz - pz;
      const len = Math.hypot(dx, dy, dz);
      let dead = false, ex = nx, ey = ny, ez = nz; // ex/ey/ez：这一帧弹道画到哪——撞到东西就停在落点，不穿过去
      if (len > 1e-7) {
        dx /= len; dy /= len; dz /= len;
        const hw = raycast(cols, px, py, pz, dx, dy, dz, len, 0, p.team);
        const tw = hw ? hw.t : Infinity;
        const wnx = hw ? hw.nx : 0, wny = hw ? hw.ny : 0, wnz = hw ? hw.nz : 0, wcol = hw ? hw.col : null;
        let hc = p.worldOnly ? null : g.raycastTargets(px, py, pz, dx, dy, dz, Math.min(len, tw), p.radius, p.team, p.owner, p.hitSet); // worldOnly：只撞场景，不打人
        // 玩家高跳腾空无敌时：瞄得再准的子弹也只是穿身而过，接着找它身后的目标
        if (hc && hc.target.isHuman && hc.target.airImmune()) {
          _skip.clear(); _skip.add(hc.target);
          hc = g.raycastTargets(px, py, pz, dx, dy, dz, Math.min(len, tw), p.radius, p.team, p.owner, _skip);
        }
        if (hc) {
          const t = hc.t, target = hc.target, head = hc.head;
          ex = px + dx * t; ey = py + dy * t; ez = pz + dz * t;
          this.hitTarget(p, target, head, ex, ey, ez);
          if (p.pierce) { p.hitSet.add(target); p.travel += t; }
          else dead = true;
        } else if (tw < Infinity) {
          const hx = px + dx * tw, hy = py + dy * tw, hz = pz + dz * tw;
          p.travel += tw;
          if (p.bounce > 0 && !(wcol && wcol.ref)) {
            const dot = p.vx * wnx + p.vy * wny + p.vz * wnz;
            p.vx = (p.vx - 2 * dot * wnx) * 0.5; p.vy = (p.vy - 2 * dot * wny) * 0.5; p.vz = (p.vz - 2 * dot * wnz) * 0.5;
            p.bounce--;
            nx = hx + wnx * 0.04; ny = hy + wny * 0.04; nz = hz + wnz * 0.04;
            p.speed = Math.hypot(p.vx, p.vy, p.vz);
          } else {
            ex = hx; ey = hy; ez = hz;
            this.hitWorld(p, hx, hy, hz, wnx, wny, wnz, wcol);
            dead = true;
          }
        } else p.travel += len;
      }
      p.x = nx; p.y = ny; p.z = nz;
      // 弹道轨迹：每帧沿飞行路径留一段逐渐淡出的亮线
      if (p.streak) {
        const k0 = Math.max(0, 1 - (p.age - dt) / 0.12), k1 = Math.max(0, 1 - p.age / 0.12);
        const x0 = px + p.ox * k0, y0 = py + p.oy * k0, z0 = pz + p.oz * k0, x1 = ex + p.ox * k1, y1 = ey + p.oy * k1, z1 = ez + p.oz * k1;
        g.fx.tracer(x0, y0, z0, x1, y1, z1, p.streakColor || def.color, p.streakW, p.streak, p.minPx, p.maxPx, p.solid);
        // 激光内芯：更细、更亮、褪得更快——弹道头部是白热的，身后留下一道红色余辉
        if (p.coreW) g.fx.tracer(x0, y0, z0, x1, y1, z1, p.coreColor || 0xffffff, p.coreW, p.streak * 0.45, p.minPx * 0.2, p.maxPx * 0.2, -1);
        if (p.coreW && g.night) {
          // 夜晚：暗背景上再加一层很宽的红色辉光，弹道飘散成光屑，整条弹道把周围的地面照亮（白天保持原样）
          g.fx.tracer(x0, y0, z0, x1, y1, z1, 0x7a1408, 1.2, p.streak, 32, 76, -1, false, 0, 0.5); // 贴地淡出：弹道贴着地面飞时不在地面上留硬切线
          p.ember = (p.ember || 0) + dt * 150;
          for (let n = Math.min(6, Math.floor(p.ember)); n > 0; n--) {
            p.ember -= 1;
            const u = Math.random(), s = rand(0.2, 1.0);
            randUnit(_d);
            g.fx.p({ add: true, x: x0 + (x1 - x0) * u, y: y0 + (y1 - y0) * u, z: z0 + (z1 - z0) * u, vx: _d.x * s, vy: _d.y * s + 0.25, vz: _d.z * s,
              life: rand(0.35, 0.9), s0: rand(0.06, 0.14), s1: 0.01, c0: [1, 0.72, 0.62, 1], c1: [1, 0.1, 0.04, 0], drag: 1.0 });
          }
          if (!p.beamL) p.beamL = g.fx.beamLight(x0, y0, z0, x1, y1, z1, p.streakColor || def.color, 3.6, 3.4);
          else { const q = p.beamL; q.bx = x1; q.by = y1; q.bz = z1; g.fx.keep(q); }
        }
      }
      if (!dead && (p.age >= p.life || p.y < -1)) { this.expire(p); dead = true; }
      if (dead) {
        if (p.beamL) { g.fx.release(p.beamL, p.streak); p.beamL = null; } // 弹道画完后线光跟着余辉一起淡出
        p.pool.release(p.idx); list.splice(i, 1); continue;
      }

      const off = Math.max(0, 1 - p.age / 0.12);
      const sp = Math.hypot(p.vx, p.vy, p.vz) || 1;
      _d.set(p.vx / sp, p.vy / sp, p.vz / sp);
      _q.setFromUnitVectors(Z, _d);
      if (def.spin) _q.multiply(_q2.setFromAxisAngle(X, p.age * def.spin)); // 橄榄球：边飞边翻滚
      _m.compose(_p.set(nx + p.ox * off, ny + p.oy * off, nz + p.oz * off), _q, _s.set(1, 1, 1 + sp * def.stretch));
      p.pool.mesh.setMatrixAt(p.idx, _m);
      if (p.pool.halo) p.pool.halo.setMatrixAt(p.idx, _m); // 柔光和弹丸共用同一个矩阵：同位置、同朝向
      if (def.flame) { // 火箭弹的尾焰：三层火舌摆在弹尾，顺着飞行方向往身后喷（刚出膛的一小段火舌还没长开）
        const f = def.flame, fk = clamp((p.travel - 0.25) / 0.9, 0.2, 1), fw = f.root / FLAME_ROOT;
        _q2.setFromUnitVectors(_up, _d);
        _m.compose(_p.set(nx + p.ox * off - _d.x * 0.27, ny + p.oy * off - _d.y * 0.27, nz + p.oz * off - _d.z * 0.27), _q2, _s.set(fw, f.len * fk / FLAME_LEN, fw));
        for (const fl of p.pool.flames) fl.setMatrixAt(p.idx, _m);
        if (p.wake) { // 老兵火箭弹的尾迹：火舌末端接一段连续的烟柱，烟柱末端之后散成几团球状的烟；整段只有几米长
          const w = def.wake, tip = 0.27 + f.len * fk - 0.2; // 烟柱从火舌末端里面一点接上
          const wk = clamp((p.travel - tip - 0.3) / w.len, 0, 1) * clamp((p.life - p.age) / 0.06, 0, 1); // 刚出膛时不布（烟柱的尾端还在发射者身后）；飞到射程尽头时收掉
          const wx = nx + p.ox * off - _d.x * tip, wy = ny + p.oy * off - _d.y * tip, wz = nz + p.oz * off - _d.z * tip;
          _m.compose(_p.set(wx, wy, wz), _q2, _s.set(wk, w.len * wk / SMOKE_LEN, wk));
          p.pool.wake[0].setMatrixAt(p.idx, _m);
          _m.compose(_p.set(wx, wy, wz), _q2, _s.set(wk, wk, wk));
          for (let i = 1; i < p.pool.wake.length; i++) p.pool.wake[i].setMatrixAt(p.idx, _m);
        } else { // 机甲导弹：身后拖一串很快熄灭的火团
          const ddx = nx - cam.x, ddy = ny - cam.y, ddz = nz - cam.z;
          if (ddx * ddx + ddy * ddy + ddz * ddz < 4900) {
            const n = Math.max(1, Math.min(4, Math.round(len / 0.3))), back = f.len + 0.15; // 火团从火舌末端才开始布，不遮住火舌本身的轮廓
            for (let k = 1; k <= n; k++) {
              const t = k / n;
              if (p.travel - len + len * t - back < 0.3) continue; // 刚出膛的那一小段不布（会糊在发射者背上）
              g.fx.p({ add: true, x: px + (nx - px) * t - _d.x * back, y: py + (ny - py) * t - _d.y * back, z: pz + (nz - pz) * t - _d.z * back, life: rand(0.1, 0.16), s0: 0.2, s1: 0.44, c0: [1, 0.86, 0.5, 0.8], c1: [1, 0.28, 0.04, 0] });
            }
          }
        }
      }
      // 火箭弹的尾烟：按飞过的距离均匀布烟（每 0.5 米一团，与帧率无关），逐渐变大、变淡
      if (p.smoke) {
        const ddx = nx - cam.x, ddy = ny - cam.y, ddz = nz - cam.z;
        if (ddx * ddx + ddy * ddy + ddz * ddz < 4900) {
          const gap = def.smokeGap || 0.5, back = def.smokeBack || 0.36, size = def.smokeSize || 1, sc = def.smokeColor || [0.8, 0.78, 0.74, 0.5];
          const n = Math.max(1, Math.min(8, Math.round(len / gap)));
          for (let k = 1; k <= n; k++) {
            const t = k / n;
            if (p.travel - len + len * t - back < p.smokeFrom) continue; // 离出膛点太近的不布：筒口在颈后，头几团会糊在后脑勺上
            g.fx.p({ add: false, x: px + (nx - px) * t - _d.x * back, y: py + (ny - py) * t - _d.y * back, z: pz + (nz - pz) * t - _d.z * back, vx: rand(-0.5, 0.5), vy: rand(0.1, 0.7), vz: rand(-0.5, 0.5), life: rand(0.65, 0.9), s0: 0.26 * size, s1: 0.85 * size, c0: sc, c1: [sc[0] * 0.78, sc[1] * 0.8, sc[2] * 0.85, 0], drag: 1.2 });
          }
        }
      }
      if (p.trail) {
        const ddx = nx - cam.x, ddy = ny - cam.y, ddz = nz - cam.z;
        if (ddx * ddx + ddy * ddy + ddz * ddz < 4900) {
          g.fx.p({ add: true, x: nx, y: ny, z: nz, life: def.trailLife || 0.2, s0: def.r * 2.6 + 0.1, s1: 0.02, c0: C(p.trail, 0.65) });
        }
      }
    }
    for (const k in this.pools) this.pools[k].flush();
  }

  /** 激光（仙人掌狙击）的落点：一团红色闪光——实体红 + 加色辉光，亮背景上也看得清；夜里再迸出一圈带拖尾的火星，并把周围照亮一下 */
  laserHit(p, x, y, z, nx, ny, nz) {
    const g = this.game, hex = p.streakColor || p.pool.def.color, l = Math.hypot(nx, ny, nz) || 1;
    g.fx.p({ add: false, x, y, z, life: 0.2, s0: 2.0, s1: 0.5, c0: C(hex, 0.9) });
    g.fx.p({ add: true, x, y, z, life: 0.18, s0: 2.8, s1: 0.3, c0: C(hex, 0.95) });
    if (!g.night) return;
    nx /= l; ny /= l; nz /= l;
    g.fx.flash(_v.set(x, y, z), hex, 10, 0.22, 10, 1.4, true); // 只用空着的灯，不抢爆炸和枪口闪光的
    const gy = g.fx.surface(x, z, y);
    for (let i = 0; i < 9; i++) {
      randUnit(_d).multiplyScalar(0.8).add(_p.set(nx, ny, nz)).normalize();
      const s = rand(4, 11);
      g.fx.s({ x, y, z, vx: _d.x * s, vy: _d.y * s + 1.5, vz: _d.z * s, life: rand(0.25, 0.6), s0: rand(0.05, 0.09), s1: 0.012, c0: [1, 0.8, 0.7, 1], c1: [1, 0.12, 0.05, 0], grav: 13, drag: 0.7, floor: gy, bounce: 0.35 });
    }
  }

  hitTarget(p, target, head, x, y, z) {
    const g = this.game;
    let dmg = p.damage * (head ? p.headMul : 1);
    if (p.falloff) {
      const k = clamp((p.travel - p.falloff[0]) / (p.falloff[1] - p.falloff[0]), 0, 1);
      dmg *= 1 - (1 - p.falloff[2]) * k;
    }
    target.takeDamage(dmg, p.owner, { head, kind: p.kind, x, y, z });
    if (p.shock) { // 带电的豌豆：命中时落一道雷，再追加电击伤害
      target.takeDamage(p.shock, p.owner, { kind: 'shock', x, y, z });
      g.fx.strike(x, y, z, { h: 4, w: 0.055, minPx: 3, maxPx: 8 });
      g.audio.play('zap', _v.set(x, y, z), 0.8, rand(0.9, 1.2));
    }
    if (p.burn && target.burn) target.burn(p.burn[0], p.burn[1], p.owner); // 直中：灼烧几秒（不叠加，取最高每秒伤害）
    if (p.knock && target.knock) { const l = Math.hypot(p.vx, p.vz) || 1; target.knock((p.vx / l) * p.knock, 0, (p.vz / l) * p.knock); }
    g.fx.impact(_v.set(x, y, z), _d.set(-p.vx, -p.vy, -p.vz).normalize(), p.streakColor || p.pool.def.color);
    if (p.coreW) this.laserHit(p, x, y, z, -p.vx, -p.vy, -p.vz);
    g.audio.play('impact', _v, 0.5);
    if (p.onHit) p.onHit(target, p);
    if (p.splash) this.splash(p, x, y, z, target);
    // 花盆、烟雾罐这类抛掷物打在敌人身上也要生效，落点取命中位置
    if (p.onEnd) { p.x = x; p.y = y; p.z = z; p.onEnd(p, 'target'); }
  }

  splash(p, x, y, z, direct) {
    const s = p.splash;
    // 溅射范围内的敌人也沾上灼烧：溅射自己没指定就沿用弹道的
    // 高跳爆豆的豌豆爆炸不要贴地扩散的冲击波：连发时一圈圈气浪太抢眼；火箭跳喷出的玉米粒是轻量爆裂（quiet：只要伤害，不放爆炸特效与声音）
    this.game.explode(_v.set(x, y, z), s.r, s.dmg, p.team, p.owner, { skip: direct, slow: s.slow, stun: s.stun, burn: s.burn || p.burn, knock: s.knock, up: s.up, hex: s.hex, sfx: s.sfx, wave: !p.groundBurst, zap: s.zap, noFx: !!s.noFx, quiet: s.quiet });
  }

  hitWorld(p, x, y, z, nx, ny, nz, col) {
    const g = this.game;
    g.fx.impact(_v.set(x, y, z), _d.set(nx, ny, nz), p.streakColor || p.pool.def.color);
    if (p.coreW) this.laserHit(p, x, y, z, nx, ny, nz);
    if (col && col.ref && col.ref.damage && !p.worldOnly) col.ref.damage(p.damage, p.owner);
    if (p.splash) this.splash(p, x, y + 0.1, z, null);
    else if (!p.burst && !p.onEnd) g.audio.play('impact', _v, 0.4);
    // 高跳爆豆 / 火箭跳：豌豆、玉米粒砸到地面会溅开一小团粒子（颜色跟着溅射走：豌豆是绿的，玉米粒是黄的）；不要贴地扩散的冲击波
    if (p.groundBurst && ny > 0.6) {
      const hex = p.splash && p.splash.hex || 0x8fe05a, quiet = p.splash && p.splash.quiet;
      _v.set(x, y, z);
      // 轻量爆裂（火箭跳每秒十几粒）：溅射本身不放爆炸特效，这里只补一团亮芯
      if (quiet) g.fx.p({ add: true, x, y: y + 0.15, z, life: 0.12, s0: 1.1, s1: 0.2, c0: [1, 0.95, 0.7, 0.9] });
      g.fx.burst(x, y + 0.1, z, 9, { speed: [2, 6], up: 1.4, life: [0.25, 0.5], size: [0.2, 0.42], c0: C(hex, 0.95), grav: 9 });
      if (quiet) g.audio.play('pop', _v, 0.34); else g.audio.play('splat', _v, 0.7);
    }
    if (p.onEnd) { p.x = x; p.y = y; p.z = z; p.onEnd(p, 'world', nx, ny, nz); }
    if (p.burst) this.doBurst(p, x, y, z);
  }

  expire(p) {
    if (p.splash) this.splash(p, p.x, Math.max(0.1, p.y), p.z, null);
    if (p.onEnd) p.onEnd(p, 'expire');
    if (p.burst) this.doBurst(p, p.x, p.y, p.z);
  }

  doBurst(p, x, y, z) {
    const b = p.burst, g = this.game;
    for (let i = 0; i < b.n; i++) {
      randUnit(_d); _d.y = Math.abs(_d.y) * 0.6 + 0.2; _d.normalize();
      this.spawn({
        kind: b.kind, x, y: y + 0.2, z, dx: _d.x, dy: _d.y, dz: _d.z, speed: b.speed, life: b.life, damage: b.damage, team: p.team, owner: p.owner,
        radius: b.radius || 0.1, homing: b.homing, headMul: 1.3, trail: 0xffffff,
      });
    }
    g.fx.burst(x, y + 0.3, z, 14, { speed: [2, 6], life: [0.3, 0.6], size: [0.3, 0.6], c0: C(0xffffff, 0.9), drag: 2 });
    g.audio.play('shot', _v.set(x, y, z), 0.8, 0.7);
  }

  clear() {
    this.list.length = 0;
    for (const k in this.pools) this.pools[k].clear();
  }
}
