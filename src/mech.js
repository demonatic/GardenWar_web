// 机械哥斯拉：小鬼僵尸的骑乘机甲。模型（抛光金属装甲、青白色发光眼、红色能量线、胸口蓝白色的反应堆核心、尾巴上一排鳍片、一对可折叠的机械羽翼、半透明座舱盖）、
// 程序化动画、数值表与机甲自己的技能都在这里。约定：模型面朝 +Z，脚底在 y=0。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { ConvexGeometry } from 'three/addons/geometries/ConvexGeometry.js';
import { Part, G, cylGeo, torusGeo, charMaterial, compose } from './batch.js';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { wrapMaterial } from './gi.js';
import { impGas, impGasGeo } from './rigs.js';
import { MechShield } from './mechshield.js';
import { FLAME_U, FLAME_LEN, flameMat as flameMatShared, flameCoreGeo, flameOuterGeo, flameHaloGeo } from './flame.js';
import { TAU, clamp, lerp, damp, rand, smooth } from './util.js';
import { MECH_VOL } from './audio.js';

const PI = Math.PI, H = PI / 2;
const UP = new THREE.Vector3(0, 1, 0);
const _q = new THREE.Quaternion(), _e = new THREE.Euler();
const _q2 = new THREE.Quaternion(), _X = new THREE.Vector3(1, 0, 0);
const _d = new THREE.Vector3(), _bx = new THREE.Vector3(), _by = new THREE.Vector3(), _bz = new THREE.Vector3(), _m = new THREE.Matrix4();
const _v = new THREE.Vector3(), _t = new THREE.Vector3();

// 配色：抛光银白 / 钢灰 / 枪灰三档装甲、深色关节、亮铬爪牙、红色发光件、锈红色轴承内环、青白色发光眼、蓝色喷焰、反应堆的铜线圈
const ARM_L = 0xdde3ea, ARM_M = 0xa4adb9, ARM_D = 0x565e69, JOINT = 0x1c1f25, CLAW = 0xf1f4f7, RED = 0xff3a22, HOT = 0xffe0d2, RUST = 0x8a4034, EYE = 0xd6f4ff, COPPER = 0xb8763a;
const EYE_HOT = new THREE.Color(0x7fe8ff).multiplyScalar(3); // 发光眼 / 指示灯：青白色，亮度超过 1（高画质下会泛光）
// 胸口核心：方舟反应堆式的蓝白色光。蓝 / 青 / 白三档，线性空间里乘上亮度倍数（HDR），高画质下泛光会再晕开一层
const ARC_B = new THREE.Color(0x1f6eff).multiplyScalar(1.9), ARC_C = new THREE.Color(0x6290ff).multiplyScalar(2.6), ARC_W = new THREE.Color(0xeaf8ff).multiplyScalar(4.5);
const CORE_LIGHT = 2.2, HALO_POWER = 1.0, HALO_R = 0.7, CORE_LIGHT_Z = 0.3; // 蓝光在装甲上的强度 / 光晕强度 / 光晕半径 / 蓝光光源离反应堆的距离
const HEAD_GAIN = 1.0, HEAD_LO = 0.74, HEAD_HI = 0.88;
const HIP_Y = 1.68; // 髋部高度：躯干与两条腿的转轴
const TY = 0.3; // 躯干拉长量：上半身相对骨盆整体抬高
const BODY_AIM_DOWN = 0.8; // 向下瞄准时躯干跟着弯腰的比例（转轴在髋部，腿不动）；头补剩下的 0.2，嘴正好指向瞄准方向
const HEAD_NOD = 0.55; // 启动前低头的角度（弧度）：头绕颈顶向前垂下、嘴朝下（见 character.js 的召唤流程）
const CK = { y: 0.75, z: -0.66 }; // 座舱盖的底面中心（上半身坐标）
const DOME = [1.08, 2.1, 1.24]; // 座舱盖各轴的缩放：半径 0.5 的半球拉成 0.54 × 1.05 × 0.62 的半椭球
const POD_K = 0.72; // 肩背炮舱整体缩小的比例（底面仍坐在托架上，喷口、灯网与定位点跟着一起缩）
const POD_Z = -0.04; // 炮舱中心的前后位置（上半身坐标）
// 登机时座舱盖压扁收进装甲壳里（像手风琴一样），露出下面的座舱井；小鬼从上面跳进去之后它再鼓起来
const CANOPY_FLAT = 0.1; // 收起时的高度比例
// 尾巴：五节，逐节变细；REST 是各节静止时的俯仰（先向下垂、再向上翘）
const TAIL = [[0.62, 0.44, 0.36], [0.6, 0.36, 0.28], [0.58, 0.28, 0.2], [0.56, 0.2, 0.13], [0.54, 0.13, 0.05]];
const TAIL_REST = [-0.3, 0.06, 0.2, 0.3, 0.3];
// 翅膀：内段翼梁 L1、外段翼梁 L2（展开时连成前缘）；羽片 FEATHERS 每项为 [挂在哪段翼梁（0 内 / 1 外）, 沿翼梁的位置 0~1, 长度, 宽度, 展开角, 收起角]
// 展开角 / 收起角是羽片相对所在翼梁的转角：0 = 顺着翼梁朝外，PI/2 = 垂直于翼梁朝后，PI = 折回来贴着翼梁
const WING = {
  ROOT: [0.78, 1.32, -0.32], L1: 1.0, L2: 1.0,
  SWEEP_FOLD: 1.25, SWEEP_OPEN: 0.1, DIH_FOLD: -0.18, DIH_OPEN: 0.26, MID_FOLD: -2.6,
  FEATHERS: [
    [1, 1, 1.4, 0.46, 0.15, 2.82], [1, 1, 1.45, 0.48, 0.5, 2.9], [1, 1, 1.45, 0.5, 0.85, 2.98], [1, 1, 1.4, 0.5, 1.2, 3.06], // 初级飞羽：从翼尖扇开
    [1, 0.72, 1.35, 0.5, 1.42, 3.0], [1, 0.4, 1.25, 0.5, 1.47, 3.05], [1, 0.08, 1.15, 0.48, 1.52, 3.1], // 次级飞羽：沿外段翼梁
    [0, 0.62, 1.0, 0.46, 1.55, 0.3], [0, 0.22, 0.85, 0.44, 1.58, 0.36], // 三级飞羽：沿内段翼梁
  ],
};

// ---------- 数值表 ----------
export const MECH = {
  name: '机械哥斯拉', icon: '🦖',
  // hp 生命、shield 护盾：护盾先于生命吸收伤害，吸完就没有了（不会回充）；被打中时命中点附近亮起一片蜂窝状的淡蓝色护盾（见 mechshield.js）
  hp: 400, shield: 400,
  speed: 5.0, airSpeed: 6.6, jump: 0.72,
  // 骑乘时的尺寸：hitR 移动碰撞半径（取普通职业里最大的，过门不卡），colH 碰撞高度；bodyR / bodyH 躯干命中圆柱，headY / headR 头部命中球，topH 模型实际高度（血条、飘字用）
  dim: { hitR: 0.62, colH: 2.3, bodyR: 0.95, bodyH: 3.58, headY: 3.9, headR: 0.46, topH: 4.6 },
  // 飞翼之力：空中按住空格展翼爬升（每秒消耗 1）；松开后张着翅膀滑翔（下落速度封顶，不再消耗），空中也会以 airRecharge 倍（落地回充速度的 15%）回充；落地后全速回充。翅膀一旦张开，落地之前不会收起（max 是总量：爬升每秒消耗 1，满量能连续爬升 max 秒）
  wing: { max: 14.4, climb: 4.8, glide: 3.4, recharge: 3.2, airRecharge: 0.15 },
  // 机甲的武器只有原子吐息（玩家长按开火键触发；电脑由 ai.js 的升空吐息控制开火键，见 character.js 的 atomicFx）：光束穿过的敌人每秒掉 dps 血，不耗弹。
  // weapon 里 type 供镜头取视野用；mag / reload / auto / range 是弹匣与武器逻辑读的占位，原子吐息不读它们
  // radius 光束核心半径（米）、hold 按住多久算长按（秒）、charge 蓄力时长（秒）、range 最远射程（米）、proxy 代理圆柱半径（核心半径的倍数）、glow 外层辉光强度
  // speed 光束延伸速度（核心半径的倍数 / 秒，atomic.js 里再乘核心半径）：核心半径加倍后取一半，延伸速度才和原来一样
  // dps 每秒伤害、tick 结算间隔（秒）、hit 命中半径（米：按看得见的等离子体宽度取核心半径的 1.5 倍，敌人在这个距离内就算被光束扫到）、aiMul 电脑吐息的伤害倍率（玩家不受影响；每拍 9 × 1/3 = 3，伤害取整后每拍 3 点、每秒 30）
  // max 一次最多能喷多少秒、cd 喷满后的冷却（秒）：一次吐息喷满 max 秒就强制收束并锁定 cd 秒（过热）；没喷满就松手不算过热，计时清零，下次吐息照样能喷满；锁定期间按住开火键无效，结束后重新计（见 character.js 的 atomicFx）
  // 声音见 audio.js 的 atomic()：录音的蓄力段有 4.66 秒，这里只放前 charge 秒，进入吐息时切到吐息段
  weapon: { type: 'stream', name: '原子吐息', mag: 90, reload: 2.2, auto: true, range: 14 },
  atomic: { radius: 1.2, hold: 0.35, charge: 2, range: 60, proxy: 22, glow: 0.4, speed: 160, dps: 90, tick: 0.1, hit: 1.8, aiMul: 1 / 3, max: 5, cd: 3 },
  // 骑乘时的技能：skills[0] 震地践踏接在 Shift 上；skills[1] 导弹齐射与下面的 ult 熔核吐息暂不接键（技能栏、按键与电脑出招都不引用）
  skills: [
    { id: 'stomp', name: '震地践踏', icon: '🦶', cd: 10, desc: '向前跃起一段距离后重重砸地：震飞并伤害周围 6 米内的敌人（中心 55 伤害）', fn: mechStomp },
    { id: 'missile', name: '导弹齐射', icon: '🚀', cd: 9, desc: '肩部发射舱左右交替打出 4 枚导弹，沿直线飞向准星落点，命中后小范围爆炸（直中 22，爆炸 26）', fn: mechMissile },
  ],
  ult: { id: 'over', name: '熔核吐息', icon: '☢️', cd: 24, desc: '3.2 秒内火焰吐息升级为蓝白色的熔核火焰：更远、更宽、伤害翻倍，不耗燃料', fn: mechOver },
  // 熔核吐息期间的倍率
  over: { time: 3.2, range: 1.45, angle: 1.4, dmg: 2 },
  ai: {
    range: [4, 13],
    // 电脑骑上机甲后的出招规则（签名同 classes.js 的 ai.ab / ai.ult）：(ch, g, t, d, vis, low)
    // 下标同 skills：只有 ab[0] 震地践踏在用（接在 Shift 上）；ab[1] 导弹齐射与 ult 熔核吐息暂不接键
    ab: [
      (ch, g, t, d, vis) => vis && d < 8 && ch.grounded, // 震地践踏：贴近时跃过去砸
      (ch, g, t, d, vis) => vis && d > 5 && d < 45, // 导弹齐射：看得见、别贴脸
    ],
    ult: (ch, g, t, d, vis) => vis && d < 14, // 熔核吐息：敌人进了吐息范围
    // 升空连招（见 ai.js 的 BotBrain.mechBreath）：展翼飞到 alt 米高，先往前飞到离目标 standoff 米处蓄力吐息，再绕着目标盘旋（半径 ring 米）吐第二次，然后滑翔落地
    // after 骑上机甲后多久才第一次升空（秒；召唤流程——落地声、启动音——没走完之前不会升空，见 ai.js 的 mechBreath）、cd 两次连招之间的间隔（秒，按难度缩放）、fire 每一段喷射的时长（秒）
    // alt 飞行高度（米）、look 预计位置的时间提前量（秒）、lo / hi 预计位置低于 alt - lo 就爬升、高于 alt + hi 就松开滑翔（米）
    // near 起飞时离目标至少这么远（米；太近就先后退拉开距离，好让第一段有距离往前飞）、nearMin 再近就不升空了（贴脸时留给震地践踏）、back 后退最多多久就原地起飞（秒）
    // far 起飞时目标最远多少米、wing 起飞前至少要有的飞翼之力
    // push 往前飞的速度、standoff 往前飞到离目标多少米就停（米）、orbit 盘旋的速度、ring 盘旋半径（米）；速度都是占空中满速的比例
    breath: { after: [1.6, 3], cd: [5, 8], fire: [1.4, 2.0], alt: 6, look: 0.3, lo: 1.3, hi: 0.6, near: 9, nearMin: 5, back: 2.5, far: 32, wing: 10, push: 0.8, standoff: 5, orbit: 0.8, ring: 7 },
  },
};

// ---------- 建模小工具 ----------
const _geo = new Map();
const cached = (key, make) => { let g = _geo.get(key); if (!g) { g = make(); g.userData.shared = true; _geo.set(key, g); } return g; };
/** 圆角盒（带缓存） */
const rbGeo = (w, h, d, r) => cached('rb|' + w + '|' + h + '|' + d + '|' + r, () => new RoundedBoxGeometry(w, h, d, 2, Math.max(0.004, Math.min(r, w / 2 - 0.002, h / 2 - 0.002, d / 2 - 0.002))));
/** 圆角盒：中心 (x,y,z)，欧拉角 rx / ry / rz */
function rb(p, w, h, d, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, r = 0.04, kind) {
  return p.q(rbGeo(w, h, d, r), color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), 1, 1, 1, kind);
}
/** 沿 a→b 的圆台：a 端半径 ra，b 端半径 rbb */
function tube(p, a, b, ra, rbb, color, seg = 10, kind) {
  _d.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const len = _d.length();
  _q.setFromUnitVectors(UP, _d.multiplyScalar(1 / len));
  return p.q(cylGeo(rbb, ra, seg), color, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, _q, 1, len, 1, kind);
}
/** 沿 a→b 的方梁（截面 w×h） */
function beam(p, a, b, w, h, color, kind) {
  _d.set(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  const len = _d.length();
  _q.setFromUnitVectors(UP, _d.multiplyScalar(1 / len));
  return p.q(G.box, color, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, _q, w, len, h, kind);
}
/** 倒角六面体：pts 是 8 个角点（下底 4 个、上底 4 个，各自绕一圈），沿每条棱切出 c 宽的倒角；用凸包生成，面是平的、倒角能反光 */
const HEX_FACES = [[0, 1, 2, 3], [4, 5, 6, 7], [0, 1, 5, 4], [1, 2, 6, 5], [2, 3, 7, 6], [3, 0, 4, 7]];
function hexGeo(pts, c) {
  const V = pts.map((q) => new THREE.Vector3(q[0], q[1], q[2]));
  const out = [];
  for (const f of HEX_FACES) {
    for (let i = 0; i < 4; i++) {
      const p = V[f[i]];
      _bx.subVectors(V[f[(i + 3) % 4]], p).normalize();
      _by.subVectors(V[f[(i + 1) % 4]], p).normalize();
      out.push(new THREE.Vector3(p.x + (_bx.x + _by.x) * c, p.y + (_bx.y + _by.y) * c, p.z + (_bx.z + _by.z) * c));
    }
  }
  const g = new ConvexGeometry(out);
  // 倒角面（法线不沿坐标轴的那些三角形）记下来：装甲板的棱边可以单独提亮一点
  const n = g.attributes.normal, edge = new Uint8Array(n.count);
  for (let i = 0; i < n.count; i++) edge[i] = Math.max(Math.abs(n.getX(i)), Math.abs(n.getY(i)), Math.abs(n.getZ(i))) > 0.999 ? 0 : 1;
  g.userData.edge = edge;
  return g;
}
/** 倒角棱台（沿 Y 轴、中心在原点）：下底 w2×d2、上底 w1×d1、高 h，c 是倒角宽度 */
const cfrGeo = (w1, d1, w2, d2, h, c = 0.02) => cached('cf|' + [w1, d1, w2, d2, h, c].join('|'), () => {
  const a = w2 / 2, b = d2 / 2, e = w1 / 2, f = d1 / 2, y0 = -h / 2, y1 = h / 2;
  return hexGeo([[-a, y0, -b], [a, y0, -b], [a, y0, b], [-a, y0, b], [-e, y1, -f], [e, y1, -f], [e, y1, f], [-e, y1, f]], Math.min(c, 0.3 * Math.min(w1, d1, w2, d2, h)));
});
/** 倒角棱台块：朝向同 rb */
function cfr(p, w1, d1, w2, d2, h, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, c = 0.02, kind) {
  return p.q(cfrGeo(w1, d1, w2, d2, h, c), color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), 1, 1, 1, kind);
}
/** 倒角六面体（正面朝 +Z）：正面 w1×h1、背面 w2×h2、厚 d；朝向同 at() */
const taperGeo = (w1, h1, w2, h2, d, c = 0.015) => cached('tp|' + [w1, h1, w2, h2, d, c].join('|'), () => {
  const a = w1 / 2, b = h1 / 2, e = w2 / 2, f = h2 / 2, z0 = -d / 2, z1 = d / 2;
  return hexGeo([[-e, -f, z0], [e, -f, z0], [e, f, z0], [-e, f, z0], [-a, -b, z1], [a, -b, z1], [a, b, z1], [-a, b, z1]], Math.min(c, 0.3 * Math.min(w1, h1, w2, h2, d)));
});
function taper(p, w1, h1, w2, h2, d, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, c = 0.015, kind) {
  return p.q(taperGeo(w1, h1, w2, h2, d, c), color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), 1, 1, 1, kind);
}
/** 垫片式装甲板：w×h 的底面、四周向内收 inset 的正面、厚 t——边缘是斜面，比圆角盒硬朗 */
function pad(p, w, h, t, inset, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, c = 0.012, kind) {
  return taper(p, w - inset * 2, h - inset * 2, w, h, t, color, x, y, z, rx, ry, rz, c, kind);
}
/** 线段 a→b 的朝向角（欧拉角 XYZ，ry = 0）：局部 Y 轴沿线段、局部 X 轴朝左右 */
function segAng(a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], len = Math.hypot(dx, dy, dz);
  return [Math.atan2(dz, dy), 0, -Math.asin(dx / len)];
}
/** 沿 a→b 的倒角棱台块：a 端截面 w2×d2、b 端 w1×d1（w 沿左右、d 沿前后） */
function seg(p, a, b, w1, d1, w2, d2, color, c = 0.02, kind) {
  const ang = segAng(a, b), len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  return p.q(cfrGeo(w1, d1, w2, d2, len, c), color, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, _q.setFromEuler(_e.set(ang[0], ang[1], ang[2])), 1, 1, 1, kind);
}
/** 线段 a→b 上的一点：t 是沿线位置（0 = a，1 = b），u / w 是沿截面两个方向（左右 / 前后）的偏移，方向同 seg */
function along(a, b, t, u = 0, w = 0) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], len = Math.hypot(dx, dy, dz);
  _bx.set(dx / len, dy / len, dz / len);
  _bz.set(0, -_bx.z, _bx.y).normalize();
  _by.crossVectors(_bx, _bz);
  return [a[0] + dx * t + _by.x * u + _bz.x * w, a[1] + dy * t + _by.y * u + _bz.y * w, a[2] + dz * t + _by.z * u + _bz.z * w];
}
/** 尖刺 / 爪：从 a（根部）指向 b（尖端）的棱锥 */
function spike(p, a, b, r, color = CLAW, n = 6, kind) {
  const ang = segAng(a, b), len = Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]);
  return p.cone(r, len, color, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, ang[0], ang[1], ang[2], n, kind);
}
/** 多边形薄板：pts 是 XY 平面上的轮廓，厚度 depth（沿 Z、居中），四周带一圈倒角 */
const plateGeo = (pts, depth, bevel = 0.014) => cached('pl|' + depth + '|' + bevel + '|' + pts.flat().join(','), () => {
  const b = Math.min(bevel, depth * 0.4);
  const g = new THREE.ExtrudeGeometry(new THREE.Shape(pts.map(([x, y]) => new THREE.Vector2(x, y))), { depth: depth - 2 * b, bevelEnabled: b > 0, bevelThickness: b, bevelSize: b, bevelOffset: -b, bevelSegments: 1 });
  g.translate(0, 0, -(depth - 2 * b) / 2);
  return g;
});
function plate(p, pts, depth, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, bevel = 0.014, kind) {
  return p.q(plateGeo(pts, depth, bevel), color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), 1, 1, 1, kind);
}
/** 装甲板上的局部坐标 → 父坐标：(x,y,z) 板中心，(rx,ry,rz) 板的朝向（欧拉角 XYZ），(u,v,w) 沿板宽 / 板高 / 板面法线的偏移 */
function at(x, y, z, rx, ry, rz, u, v, w) {
  _v.set(u, v, w).applyEuler(_e.set(rx, ry, rz));
  return [x + _v.x, y + _v.y, z + _v.z];
}
/** 螺栓头：贴在朝向 (rx, ry, 0) 的装甲板表面 */
function bolt(p, x, y, z, rx = 0, ry = 0, r = 0.02, color = CLAW) { p.cyl(r, r, 0.018, color, x, y, z, rx, ry - H, -H, 6); }
/** 散热格栅：w×h 的底板上排 n 条百叶，法线同 (rx, ry, rz)；order = 'YXZ' 时先绕 X 再绕 Y（给侧面装甲用）；lit = true 时底板换成发红光的灯网 */
function vent(p, w, h, n, x, y, z, rx = 0, ry = 0, rz = 0, color = JOINT, order = 'XYZ', lit = false) {
  _q.setFromEuler(_e.set(rx, ry, rz, order));
  p.q(G.box, lit ? RED : color, x, y, z, _q, w, h, 0.012, lit ? 'glow' : undefined);
  for (let i = 0; i < n; i++) {
    _v.set(0, (i - (n - 1) / 2) * (h / n), 0.008).applyQuaternion(_q);
    p.q(G.box, lit ? JOINT : ARM_D, x + _v.x, y + _v.y, z + _v.z, _q, w * 0.92, (h / n) * 0.42, 0.012);
  }
  if (lit) for (let i = 0; i < 3; i++) { // 灯网：再压三根竖筋
    _v.set((i - 1) * (w / 3), 0, 0.01).applyQuaternion(_q);
    p.q(G.box, JOINT, x + _v.x, y + _v.y, z + _v.z, _q, 0.016, h * 0.96, 0.014);
  }
}
/** 液压杆：a→b，前 60% 是缸筒，后 40% 是亮色活塞杆 */
function piston(p, a, b, r = 0.04) {
  const m = [a[0] + (b[0] - a[0]) * 0.6, a[1] + (b[1] - a[1]) * 0.6, a[2] + (b[2] - a[2]) * 0.6];
  tube(p, a, m, r, r, ARM_D, 8);
  tube(p, m, b, r * 0.5, r * 0.5, CLAW, 6);
}
/** 轴承关节：轴向 X 的圆盘——盘体、亮色外圈、锈红内环、深色内圈、亮色轴头；dir = ±1 是朝外的一面 */
function bearing(p, x, y, z, R, w, dir = 1, seg = 20) {
  p.cyl(R, R, w, ARM_D, x, y, z, 0, 0, H, seg);
  p.q(torusGeo(R * 0.84, R * 0.12, TAU, seg), ARM_L, x + dir * w * 0.5, y, z, _q.setFromEuler(_e.set(0, H, 0)));
  p.cyl(R * 0.7, R * 0.7, w * 1.08, RUST, x, y, z, 0, 0, H, seg);
  p.cyl(R * 0.52, R * 0.52, w * 1.14, JOINT, x, y, z, 0, 0, H, seg);
  p.cyl(R * 0.2, R * 0.2, w * 1.3, CLAW, x, y, z, 0, 0, H, 8);
}
/** 电缆：a→b 之间下垂 sag 的一截软管 */
const cableGeo = (a, b, sag, r) => cached('cb|' + [...a, ...b, sag, r].join('|'), () => {
  const m = new THREE.Vector3((a[0] + b[0]) / 2, (a[1] + b[1]) / 2 - sag, (a[2] + b[2]) / 2);
  return new THREE.TubeGeometry(new THREE.QuadraticBezierCurve3(new THREE.Vector3(...a), m, new THREE.Vector3(...b)), 8, r, 6, false);
});
function cable(p, a, b, sag = 0.06, r = 0.025, color = JOINT) { return p.q(cableGeo(a, b, sag, r), color, 0, 0, 0, _q.identity(), 1, 1, 1); }
/** 刀刃：根部宽 1、长 1（沿 +Y）、厚 0.1 的双面开刃薄板 */
const bladeGeo = () => cached('blade', () => {
  const sh = new THREE.Shape();
  [[-0.5, 0], [0.5, 0], [0.42, 0.3], [0.1, 0.92], [0, 1], [-0.12, 0.7], [-0.44, 0.26]].forEach(([x, y], i) => (i ? sh.lineTo(x, y) : sh.moveTo(x, y)));
  sh.closePath();
  const g = new THREE.ExtrudeGeometry(sh, { depth: 0.02, bevelEnabled: true, bevelThickness: 0.04, bevelSize: 0.05, bevelOffset: -0.05, bevelSegments: 1 });
  g.translate(0, 0, -0.01);
  return g;
});
/** 在 (x,y,z) 处立一片刀刃：刃尖朝 (nx,ny,nz)，刃面法线朝 (ox,oy,oz)（默认朝左右，刃面在正中面内）；glow 给根部加一道发光的缝 */
function blade(p, x, y, z, nx, ny, nz, len, wid, color = ARM_L, ox = 1, oy = 0, oz = 0, glow) {
  _by.set(nx, ny, nz).normalize();
  _bz.set(ox, oy, oz);
  _bz.addScaledVector(_by, -_bz.dot(_by)).normalize();
  _bx.crossVectors(_by, _bz).normalize();
  _q.setFromRotationMatrix(_m.makeBasis(_bx, _by, _bz));
  p.q(bladeGeo(), color, x, y, z, _q, wid, len, 1);
  if (glow) p.q(G.box, glow, x + _by.x * 0.03 * len, y + _by.y * 0.03 * len, z + _by.z * 0.03 * len, _q, wid * 0.8, 0.05 * len, 0.13, 'glow');
}
/**
 * 肢体段 a→b 上的一块装甲板：t 是沿线位置，nrm 是板面朝向（会正交化），lift 是板心离轴线的距离。
 * 返回板的局部坐标系 { p, x, y, z }：y 沿肢体轴线、z 是板面法线，板上的小零件用 on() / face() 摆放
 */
function limbPad(p, a, b, t, nrm, w, h, thick, inset, color, lift = 0, c = 0.012, kind) {
  const dx = b[0] - a[0], dy = b[1] - a[1], dz = b[2] - a[2], len = Math.hypot(dx, dy, dz);
  const y = [dx / len, dy / len, dz / len];
  const z = [nrm[0], nrm[1], nrm[2]], k = z[0] * y[0] + z[1] * y[1] + z[2] * y[2];
  for (let i = 0; i < 3; i++) z[i] -= y[i] * k;
  const l = Math.hypot(z[0], z[1], z[2]);
  for (let i = 0; i < 3; i++) z[i] /= l;
  const x = [y[1] * z[2] - y[2] * z[1], y[2] * z[0] - y[0] * z[2], y[0] * z[1] - y[1] * z[0]];
  const c0 = [a[0] + dx * t + z[0] * lift, a[1] + dy * t + z[1] * lift, a[2] + dz * t + z[2] * lift];
  _q.setFromRotationMatrix(_m.makeBasis(_bx.set(x[0], x[1], x[2]), _by.set(y[0], y[1], y[2]), _bz.set(z[0], z[1], z[2])));
  p.q(taperGeo(w - inset * 2, h - inset * 2, w, h, thick, c), color, c0[0], c0[1], c0[2], _q, 1, 1, 1, kind);
  return { p: c0, x, y, z };
}
/** 装甲板局部坐标系（limbPad 的返回值）里的一点：u / v 沿板宽 / 板高，w 是离板面的距离 */
function on(f, u, v, w) { return [f.p[0] + f.x[0] * u + f.y[0] * v + f.z[0] * w, f.p[1] + f.x[1] * u + f.y[1] * v + f.z[1] * w, f.p[2] + f.x[2] * u + f.y[2] * v + f.z[2] * w]; }
/** 装甲板局部坐标系对应的欧拉角 [rx, ry, rz]：零件的 +Z 朝板面法线、+Y 沿板高 */
function face(f) {
  _e.setFromRotationMatrix(_m.makeBasis(_bx.set(f.x[0], f.x[1], f.x[2]), _by.set(f.y[0], f.y[1], f.y[2]), _bz.set(f.z[0], f.z[1], f.z[2])), 'XYZ');
  return [_e.x, _e.y, _e.z];
}
/** 装甲板上的圆盘（轴线沿板面法线） */
function disc(p, f, u, v, w, r, thick, color, seg = 16, kind) {
  const a = face(f);
  _q.setFromEuler(_e.set(a[0], a[1], a[2])).multiply(_q2.setFromAxisAngle(_X, H));
  return p.q(cylGeo(r, r, seg), color, ...on(f, u, v, w), _q, 1, thick, 1, kind);
}

// 背鳍：锯齿状的薄板（局部 X 沿脊柱前后、Y 朝鳍尖、Z 为厚度），根部在 y=0
const FIN_PTS = [[-0.5, 0], [-0.42, 0.34], [-0.27, 0.26], [-0.14, 0.72], [0, 0.5], [0.14, 1], [0.3, 0.46], [0.42, 0.62], [0.5, 0]];
const finGeo = () => cached('fin', () => {
  const sh = new THREE.Shape();
  sh.moveTo(FIN_PTS[0][0], FIN_PTS[0][1]);
  for (let i = 1; i < FIN_PTS.length; i++) sh.lineTo(FIN_PTS[i][0], FIN_PTS[i][1]);
  sh.closePath();
  const g = new THREE.ExtrudeGeometry(sh, { depth: 0.08, bevelEnabled: false });
  g.translate(0, 0, -0.04);
  return g;
});
/** 在 (x,y,z) 处立一片背鳍：鳍尖朝法线 (nx,ny,nz)，鳍面在身体的正中面内；glow 给根部加一道发光的缝；kind 传给部件（尾部尖刺用单独的抛光金属 metal，反射比装甲更强） */
function fin(p, x, y, z, nx, ny, nz, size, color, glow, thk = 1, kind) {
  _by.set(nx, ny, nz).normalize();
  _bz.set(1, 0, 0);
  _bx.crossVectors(_by, _bz).normalize();
  _q.setFromRotationMatrix(_m.makeBasis(_bx, _by, _bz));
  const th = (1 + size * 0.6) * thk; // 鳍越大越厚
  p.q(finGeo(), color, x, y, z, _q, size, size, th, kind);
  if (glow) p.q(G.box, glow, x + _by.x * 0.03 * size, y + _by.y * 0.03 * size, z + _by.z * 0.03 * size, _q, size * 0.86, 0.06 * size, 0.1 * th + 0.03, 'glow');
}
/** 尾喷：每个喷口一截可调喷口（八片调节片，起飞时张开，见 petalGeo）+ 一束蓝色等离子尾焰（柔光 + 外焰 + 焰心三层车削体，共用一套着色器，见 flame.js）+ 一束气流（沿用小鬼喷气背包的气流材质，见 rigs.js）。
 */
const JET_LEN = 5.7, JET_GAS_W = 4.2, JET_GAS_LEN = 6.2; // 火舌的长度放大倍数（喷口内径 0.11 米）；气流比尾焰更长更淡，粗细放大到和火柱末端差不多
const JET_R = 0.0558; // 外焰根部的半径（模型单位）：尾焰的粗细按喷口出口的半径放大，根部正好贴着出口内沿
// 可调喷口：每个喷口八片调节片，铰在喷口后沿（半径 PETAL_R、y = PETAL_Y），片长 PETAL_LEN；收拢时合成一截收口的锥筒，起飞时向外张开成钟形
const PETAL_N = 8, PETAL_R = 0.165, PETAL_Y = -0.13, PETAL_LEN = 0.22, PETAL_THK = 0.016, PETAL_W0 = 0.15, PETAL_W1 = 0.12, PETAL_TILT = 0.14;
const NOZ_R0 = 0.112, NOZ_R1 = 0.2; // 喷口出口的半径：收拢 / 张开（米）
const FLARE_C = Math.asin((NOZ_R0 - PETAL_R) / PETAL_LEN), FLARE_O = Math.asin((NOZ_R1 - PETAL_R) / PETAL_LEN); // 调节片的收拢角 / 张开角（绕铰链向外为正）
const FLAME_L0 = FLAME_LEN; // 外焰的长度（模型单位）：三层都按它对齐晃动，焰心与柔光才会跟着外焰一起晃
const ss = (a, b, x) => { const t = clamp((x - a) / (b - a), 0, 1); return t * t * (3 - 2 * t); };
const flameMat = (kind, len, seed, c0, c1, c2) => flameMatShared(kind, len, seed, c0, c1, c2, FLAME_L0); // 三层共用一套着色器（见 flame.js）
const jetCoreGeo = flameCoreGeo, jetOuterGeo = flameOuterGeo, jetHaloGeo = flameHaloGeo; // 三层火舌的外形（见 flame.js）
/** 气流：爬升时喷口喷出的一束气柱（根部在 y=0，向 -Y 喷出，基准长 1 米）：前大半段（尾焰所在的那一段）整段透明，从尾焰后段才淡入，衬在火柱末端的外面（轮廓与小鬼的相同，自己留一份） */
const jetGasGeo = () => cached('jetGas', () => {
  const g = impGasGeo().clone(), pos = g.attributes.position, col = g.attributes.color, a = new THREE.Color(), b = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const k = -pos.getY(i); // 0 = 喷口 → 1 = 尾尖
    a.set(0x9cc8ff).lerp(b.set(0xdcecff), k); col.setXYZ(i, a.r, a.g, a.b); // 淡蓝的白气：衬在火柱末端外面
    col.setW(i, col.getW(i) * ss(0.55, 0.8, k));
  }
  return g;
});
/** 可调喷口的调节片（带缓存）：上宽下窄的薄板，根部（铰链）在 y=0、尖端在 y=-PETAL_LEN；宽度沿 X、厚度沿 Z（Z 是径向，尖端朝 -Y）。
 *  整片绕自身的长轴拧了一个小角度：+X 一侧的边朝外、-X 一侧的边朝里，相邻两片像瓦片一样互相压住一圈 —— 收拢时合缝，张开后缝隙也小。
 *  逐顶点色从根部的钢色渐变到尖端的烧蓝，和喷口外套筒的烧蓝接上（色标见 HEAT）。 */
const petalGeo = () => cached('petal', () => {
  const g = new THREE.BoxGeometry(1, 1, 1, 1, 4, 1).translate(0, -0.5, 0).toNonIndexed(), pos = g.attributes.position, col = new Float32Array(pos.count * 3), a = new THREE.Color(), b = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const t = -pos.getY(i); // 0 = 铰链端（冷）→ 1 = 尖端（热）
    pos.setXYZ(i, pos.getX(i) * lerp(PETAL_W0, PETAL_W1, t), -t * PETAL_LEN, pos.getZ(i) * PETAL_THK);
    let k = 0;
    while (k < HEAT.length - 2 && t > HEAT[k + 1][0]) k++;
    a.set(HEAT[k][1]).lerp(b.set(HEAT[k + 1][1]), clamp((t - HEAT[k][0]) / (HEAT[k + 1][0] - HEAT[k][0]), 0, 1));
    col[i * 3] = a.r; col[i * 3 + 1] = a.g; col[i * 3 + 2] = a.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  g.rotateY(-PETAL_TILT);
  g.computeVertexNormals();
  return g;
});


/**
 * 羽片：圆头的薄板，根部收窄；长度沿 +X、厚度沿 Y、宽度沿 Z（长 1、宽 1、厚 0.05）
 */
const featherGeo = () => cached('feather', () => {
  const sh = new THREE.Shape();
  sh.moveTo(-0.3, 0); sh.lineTo(-0.5, 0.5); sh.lineTo(-0.5, 0.8);
  sh.quadraticCurveTo(-0.5, 1, 0, 1); sh.quadraticCurveTo(0.5, 1, 0.5, 0.8);
  sh.lineTo(0.5, 0.5); sh.lineTo(0.3, 0); sh.closePath();
  const g = new THREE.ExtrudeGeometry(sh, { depth: 0.05, bevelEnabled: false, curveSegments: 6 });
  g.translate(0, 0, -0.025);
  g.rotateZ(-H).rotateX(H);
  return g;
});
/** 座舱盖：半径 0.5 的半球（底面在 y=0），用的时候按各轴缩放 */
const domeGeo = () => cached('dome', () => new THREE.SphereGeometry(0.5, 28, 14, 0, TAU, 0, H));
/** 平面圆环（内半径 ri、外半径 ro），朝 +Z */
const ringGeo = (ri, ro, seg = 48) => cached('ring|' + ri + '|' + ro + '|' + seg, () => new THREE.RingGeometry(ri, ro, seg));
const haloGeo = () => cached('halo', () => new THREE.SphereGeometry(1, 28, 18));
/** 核心光晕：加色混合的球，正对镜头的中心最亮、越靠轮廓越淡，没有硬边；不用知道镜头在哪，从哪个角度看都是一团圆形的光。
 *  输出不做色彩空间转换：走后处理时渲染目标本来就是线性的；直出时加到屏幕上的也是这个值，和后处理下差不多（先转成 sRGB 再加会亮一倍） */
function haloMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color().setRGB(0.03, 0.2, 1.0) }, uPower: { value: 1 } },
    vertexShader: 'varying vec3 vN; varying vec3 vV; void main() { vec4 mv = modelViewMatrix * vec4(position, 1.0); vN = normalMatrix * normal; vV = -mv.xyz; gl_Position = projectionMatrix * mv; }',
    fragmentShader: 'uniform vec3 uColor; uniform float uPower; varying vec3 vN; varying vec3 vV; void main() { float f = max(dot(normalize(vN), normalize(vV)), 0.0); gl_FragColor = vec4(uColor * (uPower * pow(f, 4.0)), 1.0);\n}',
    blending: THREE.AdditiveBlending, transparent: true, depthWrite: false,
  });
}
// 胸口核心的蓝光：按到核心的距离与朝向给装甲染一层蓝，再加一圈高光。
// 只改这台机甲自己的材质，不占用场景光源（光源数量一变，全场材质的着色器都要重编译）
const CORE_GLSL = `
  {
    vec3 coreL = uCore.xyz - vCoreW;
    float coreD = length( coreL );
    coreL /= max( coreD, 1e-4 );
    vec3 coreN = transformDirectionByInverseViewMatrix( normal, viewMatrix );
    float coreA = uCore.w / ( 1.0 + coreD * coreD * 5.0 );
    float coreF = saturate( ( dot( coreN, coreL ) + 0.25 ) / 1.25 );
    vec3 coreV = normalize( cameraPosition - vCoreW );
    float coreS = pow( saturate( dot( coreN, normalize( coreL + coreV ) ) ), 56.0 );
    outgoingLight += vec3( 0.20, 0.58, 1.0 ) * coreA * ( diffuseColor.rgb * coreF + vec3( 0.35 ) * coreS );
  }
`;
/** 给装甲材质接上「胸口核心的蓝光」（coreU：xyz 核心的世界坐标，w 强度） */
function withCoreLight(m, coreU) {
  const patch = m.onBeforeCompile;
  m.onBeforeCompile = (sh, r) => {
    patch.call(m, sh, r);
    sh.uniforms.uCore = coreU;
    sh.vertexShader = sh.vertexShader.replace('#include <common>', '#include <common>\nvarying vec3 vCoreW;').replace('#include <project_vertex>', '#include <project_vertex>\n  vCoreW = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;');
    sh.fragmentShader = sh.fragmentShader.replace('#include <common>', '#include <common>\nuniform vec4 uCore;\nvarying vec3 vCoreW;').replace('#include <opaque_fragment>', CORE_GLSL + '\n#include <opaque_fragment>');
  };
  m.customProgramCacheKey = () => 'char-core';
  return m;
}

// ---------- 装甲的质感：抛光金属 + 程序化细节 ----------
// 细节全部按「部件局部坐标」算：部件怎么动，纹理就怎么跟着动。
// 一个像素盖住的范围变大时（离得远），细纹逐渐淡出，只留大块的明暗差，远处不闪。
const DETAIL_PARS = `
varying vec3 vMechObj;
uniform mat3 normalMatrix;
vec3 mHash3( vec3 p3 ) {
	p3 = fract( p3 * vec3( 0.1031, 0.1030, 0.0973 ) );
	p3 += dot( p3, p3.yxz + 33.33 );
	return -1.0 + 2.0 * fract( ( p3.xxy + p3.yxx ) * p3.zyx );
}
// 梯度噪声：值域约 -0.7 ~ 0.7、均值 0，比值噪声少了那种方格感
float mNoise( vec3 p ) {
	vec3 i = floor( p ), f = fract( p );
	vec3 u = f * f * ( 3.0 - 2.0 * f );
	return mix(
		mix( mix( dot( mHash3( i ), f ), dot( mHash3( i + vec3( 1.0, 0.0, 0.0 ) ), f - vec3( 1.0, 0.0, 0.0 ) ), u.x ),
			mix( dot( mHash3( i + vec3( 0.0, 1.0, 0.0 ) ), f - vec3( 0.0, 1.0, 0.0 ) ), dot( mHash3( i + vec3( 1.0, 1.0, 0.0 ) ), f - vec3( 1.0, 1.0, 0.0 ) ), u.x ), u.y ),
		mix( mix( dot( mHash3( i + vec3( 0.0, 0.0, 1.0 ) ), f - vec3( 0.0, 0.0, 1.0 ) ), dot( mHash3( i + vec3( 1.0, 0.0, 1.0 ) ), f - vec3( 1.0, 0.0, 1.0 ) ), u.x ),
			mix( dot( mHash3( i + vec3( 0.0, 1.0, 1.0 ) ), f - vec3( 0.0, 1.0, 1.0 ) ), dot( mHash3( i + vec3( 1.0, 1.0, 1.0 ) ), f - vec3( 1.0, 1.0, 1.0 ) ), u.x ), u.y ), u.z );
}
`;
const DETAIL_COLOR = `
	float mPx = length( fwidth( vMechObj ) );
	float mBig = mNoise( vMechObj * 2.1 + 3.7 );
	float mMid = mNoise( vMechObj * 12.0 + 1.3 );
	float mFine = mNoise( vMechObj * vec3( 120.0, 8.0, 120.0 ) );
	float mFadeM = 1.0 - smoothstep( 0.03, 0.1, mPx );
	float mFadeF = 1.0 - smoothstep( 0.003, 0.012, mPx );
	diffuseColor.rgb *= 1.0 + 0.22 * mBig + 0.045 * mMid * mFadeM + 0.03 * mFine * mFadeF;
`;
const DETAIL_ROUGH = `
	roughnessFactor = clamp( roughnessFactor + 0.12 * mBig + 0.11 * mMid * mFadeM + 0.11 * mFine * mFadeF, 0.06, 1.0 );
`;
const DETAIL_NORMAL = `
	if ( mFadeF > 0.01 ) {
		vec3 mq = vMechObj * 48.0;
		float me = 0.1, mn0 = mNoise( mq );
		vec3 mg = vec3( mNoise( mq + vec3( me, 0.0, 0.0 ) ) - mn0, mNoise( mq + vec3( 0.0, me, 0.0 ) ) - mn0, mNoise( mq + vec3( 0.0, 0.0, me ) ) - mn0 ) / me;
		normal = normalize( normal - normalMatrix * mg * ( 0.02 * mFadeF ) );
	}
`;
/** 给装甲材质接上程序化细节（色差、拉丝、粗糙度起伏、微凹凸），并把草地反光换成偏冷的钢色 */
function withDetail(m) {
  const prev = m.onBeforeCompile, key = m.customProgramCacheKey.call(m);
  m.onBeforeCompile = (sh, r) => {
    prev.call(m, sh, r);
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vMechObj;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\n\tvMechObj = position;');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\n' + DETAIL_PARS)
      .replace('#include <color_fragment>', '#include <color_fragment>\n' + DETAIL_COLOR)
      .replace('#include <roughnessmap_fragment>', '#include <roughnessmap_fragment>\n' + DETAIL_ROUGH)
      .replace('#include <normal_fragment_maps>', '#include <normal_fragment_maps>\n' + DETAIL_NORMAL)
      // 朝下的面：草地反光换成偏冷的钢色，不再发橄榄绿；GI 的反弹光也去掉大半饱和度
      .replace('vec3( 0.20, 0.34, 0.10 )', 'vec3( 0.11, 0.15, 0.21 )')
      .replace('saturate( - giN.y ) * 0.4 );', '0.45 + 0.45 * saturate( - giN.y ) );');
  };
  m.customProgramCacheKey = () => key + '|mech';
  return m;
}

// ---------- 贴花：警示条纹、编号、标签（运行时用 canvas 画进一张图集，所有机甲共用） ----------
const DECAL_RECTS = { hazard: [0, 0, 256, 64], num: [256, 0, 128, 128], label: [0, 64, 192, 64], warn: [192, 64, 64, 64] };
let _decalTex = null, _decalMat = null;
function decalAtlas() {
  if (_decalTex) return _decalTex;
  const W = 512, H = 256;
  const c = document.createElement('canvas'); c.width = W; c.height = H;
  const g = c.getContext('2d');
  const PAINT = '#f4f6f8', HAZARD = '#f0bd1c', INK = '#15171b', ACCENT = '#ff4a2e'; // 白漆 / 警示黄 / 黑 / 红色点缀（与装甲上的红色能量线同色系）
  let seed = 11;
  const rnd = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };
  const poly = (pts) => { g.beginPath(); pts.forEach(([x, y], i) => (i ? g.lineTo(x, y) : g.moveTo(x, y))); g.closePath(); };
  /** 在图集的某个区域里画：平移到区域左上角并裁剪，draw(w, h) 用区域自己的坐标 */
  const region = ([x, y, w, h], draw) => { g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip(); g.translate(x, y); draw(w, h); g.restore(); };
  /** 把多边形的每个角切掉 c 宽的一段（c 可以逐角给）：45° 倒角，和装甲板的切角一个风格 */
  const chamfer = (pts, c) => pts.flatMap((p, i) => {
    const a = pts[(i + pts.length - 1) % pts.length], b = pts[(i + 1) % pts.length], k = Array.isArray(c) ? c[i] : c;
    const la = Math.hypot(a[0] - p[0], a[1] - p[1]), lb = Math.hypot(b[0] - p[0], b[1] - p[1]);
    return [[p[0] + (a[0] - p[0]) / la * k, p[1] + (a[1] - p[1]) / la * k], [p[0] + (b[0] - p[0]) / lb * k, p[1] + (b[1] - p[1]) / lb * k]];
  });
  // 模板字：单位坐标，高 6、笔画粗 1。w = 字宽；f = 填充多边形；p = 沿笔画中心线描边的折线（closed = 首尾相接）；gap = 模板断口 [左, 宽]
  const GLYPH = {
    '0': { w: 4, p: [{ closed: true, pts: [[1.5, 0.5], [2.5, 0.5], [3.5, 1.5], [3.5, 4.5], [2.5, 5.5], [1.5, 5.5], [0.5, 4.5], [0.5, 1.5]] }], gap: [1.83, 0.34] },
    '1': { w: 2.2, f: [[[1.2, 0], [2.2, 0], [2.2, 6], [1.2, 6]]], p: [{ pts: [[0.4, 1.6], [1.5, 0.5]] }] },
    '-': { w: 2.4, f: [[[0, 2.5], [2.4, 2.5], [2.4, 3.5], [0, 3.5]]] },
    'M': { w: 5.4, f: [[[0, 6], [0, 0], [1.1, 0], [2.7, 3], [4.3, 0], [5.4, 0], [5.4, 6], [4.4, 6], [4.4, 2.3], [3.1, 4.9], [2.3, 4.9], [1, 2.3], [1, 6]]] },
    'G': { w: 5, p: [{ pts: [[4.5, 1.8], [4.5, 1.5], [3.5, 0.5], [1.5, 0.5], [0.5, 1.5], [0.5, 4.5], [1.5, 5.5], [3.5, 5.5], [4.5, 4.5], [4.5, 3], [2.3, 3]] }] },
  };
  const textW = (str, u, gap = 0.85) => ([...str].reduce((s, ch) => s + GLYPH[ch].w + gap, 0) - gap) * u;
  /** 在 (x, y) 处画一个字形（u = 一个单位的长度、color = 漆色），返回它的宽度 */
  const glyph = (ch, x, y, u, color) => {
    const d = GLYPH[ch];
    g.save(); g.translate(x, y); g.scale(u, u); g.fillStyle = g.strokeStyle = color;
    for (const pts of d.f || []) { poly(pts); g.fill(); }
    if (d.p) { g.lineWidth = 1; g.lineCap = 'butt'; g.lineJoin = 'miter'; g.miterLimit = 1.2; for (const ln of d.p) { g.beginPath(); ln.pts.forEach(([px, py], i) => (i ? g.lineTo(px, py) : g.moveTo(px, py))); if (ln.closed) g.closePath(); g.stroke(); } }
    if (d.gap) { g.globalCompositeOperation = 'destination-out'; g.fillRect(d.gap[0], -1, d.gap[1], 8); }
    g.restore();
    return d.w * u;
  };
  const text = (str, x, y, u, color, gap = 0.85) => { let cx = x; for (const ch of str) cx += glyph(ch, cx, y, u, color) + gap * u; };
  /** 小字：逐字排、字距拉开，放不下就等比收紧（各系统的字体宽度不一样，不能靠字号硬凑） */
  const small = (str, x, y, px, maxW, track) => {
    g.font = `bold ${px}px "Helvetica Neue", Arial, sans-serif`; g.textAlign = 'left'; g.textBaseline = 'alphabetic';
    const chars = [...str], ws = chars.map((ch) => g.measureText(ch).width + track), k = Math.min(1, maxW / (ws.reduce((a, b) => a + b, 0) - track));
    let cx = x;
    chars.forEach((ch, i) => { g.fillText(ch, cx, y); cx += ws[i] * k; });
  };
  // 磨损：在画好的图案上擦掉一些小块（靠边的更密）和几道细划痕
  const wear = ([x, y, w, h], n) => {
    g.save(); g.beginPath(); g.rect(x, y, w, h); g.clip(); g.globalCompositeOperation = 'destination-out';
    const edge = () => (rnd() < 0.55 ? (rnd() < 0.5 ? rnd() * 0.14 : 1 - rnd() * 0.14) : rnd()); // 过半的缺口落在靠边 14% 的范围内
    for (let i = 0; i < n; i++) { g.globalAlpha = 0.3 + rnd() * 0.6; g.fillRect(x + edge() * w, y + edge() * h, 1 + rnd() * 3.5, 0.8 + rnd() * 1.8); }
    g.lineCap = 'round';
    for (let i = 0, m = Math.ceil(n / 22); i < m; i++) {
      const px = x + rnd() * w, py = y + rnd() * h, a = (rnd() - 0.5) * 1.2 + (rnd() < 0.5 ? 0 : H), len = 8 + rnd() * 26;
      g.globalAlpha = 0.25 + rnd() * 0.4; g.lineWidth = 0.5 + rnd() * 0.6;
      g.beginPath(); g.moveTo(px, py); g.lineTo(px + Math.cos(a) * len, py + Math.sin(a) * len); g.stroke();
    }
    g.restore();
  };
  // 警示条纹：上下各压一条黑边，中间两排箭头纹朝中线收拢
  region(DECAL_RECTS.hazard, (w, h) => {
    g.fillStyle = HAZARD; g.fillRect(0, 0, w, h);
    g.fillStyle = INK;
    for (const s of [-1, 1]) for (let k = 0; k < 4; k++) {
      const ax = w / 2 - s * (8 + k * 32); // 箭头尖：左半边朝右、右半边朝左
      poly([[ax - s * 26, 6], [ax, h / 2], [ax - s * 26, h - 6], [ax - s * 42, h - 6], [ax - s * 16, h / 2], [ax - s * 42, 6]]); g.fill();
    }
    g.fillRect(0, 0, w, 4); g.fillRect(0, h - 4, w, 4);
  });
  // 编号 01：四角定位框 + 模板数字 + 一道红色斜条
  region(DECAL_RECTS.num, (w, h) => {
    const B = 8, L = 26, T = 6, C = 9; // 定位框：离边的距离 / 角臂长度 / 粗细 / 外角倒角
    g.fillStyle = PAINT;
    for (const [sx, sy] of [[0, 0], [1, 0], [0, 1], [1, 1]]) {
      poly([[B + C, B], [B + L, B], [B + L, B + T], [B + T, B + T], [B + T, B + L], [B, B + L], [B, B + C]].map(([x, y]) => [sx ? w - x : x, sy ? h - y : y])); g.fill();
    }
    const u = 11, tw = textW('01', u), x0 = (w - tw) / 2;
    text('01', x0, 22, u, PAINT);
    g.fillStyle = ACCENT; poly([[x0, 105], [x0 + 5, 95], [x0 + tw + 5, 95], [x0 + tw, 105]]); g.fill();
  });
  // 标签：黑底切角铭牌（亮装甲上靠黑底、阴影里靠白字，两种光照下都读得清）+ 左侧的原子标志色块 + MG-01 + 小字
  region(DECAL_RECTS.label, (w, h) => {
    poly([[2, 2], [w - 14, 2], [w - 2, 14], [w - 2, h - 2], [14, h - 2], [2, h - 14]]); g.fillStyle = INK; g.fill();
    poly([[5.5, 5.5], [w - 15.5, 5.5], [w - 5.5, 15.5], [w - 5.5, h - 5.5], [15.5, h - 5.5], [5.5, h - 15.5]]); g.strokeStyle = PAINT; g.lineWidth = 1.5; g.lineJoin = 'miter'; g.stroke();
    g.fillStyle = HAZARD; g.fillRect(12, 12, 28, 28);
    g.fillStyle = INK; g.beginPath(); g.arc(26, 26, 2.6, 0, TAU); g.fill();
    for (let i = 0; i < 3; i++) { const a = H + i * TAU / 3; g.beginPath(); g.arc(26, 26, 11, a - PI / 6, a + PI / 6); g.arc(26, 26, 5, a + PI / 6, a - PI / 6, true); g.closePath(); g.fill(); }
    text('MG-01', 49, 11.5, 4.6, PAINT);
    g.fillStyle = ACCENT; g.fillRect(164, 12, 17, 17);
    g.fillStyle = PAINT; g.fillRect(164, 33, 17, 3.5); g.fillRect(172, 39.5, 9, 3.5);
    g.fillStyle = PAINT; small('MECHA UNIT · KEEP CLEAR', 49, 53.5, 9, 132, 1.1);
  });
  // 警告三角：切角三角 + 粗黑边 + 感叹号
  region(DECAL_RECTS.warn, () => {
    poly(chamfer([[32, 8], [56, 53], [8, 53]], [2, 4, 4]));
    g.fillStyle = HAZARD; g.fill(); g.strokeStyle = INK; g.lineWidth = 5; g.lineJoin = 'miter'; g.stroke();
    g.fillStyle = INK; poly([[28.6, 25], [35.4, 25], [34.2, 40], [29.8, 40]]); g.fill();
    g.beginPath(); g.arc(32, 45.6, 3.1, 0, TAU); g.fill();
  });
  wear(DECAL_RECTS.hazard, 110); wear(DECAL_RECTS.num, 70); wear(DECAL_RECTS.label, 60); wear(DECAL_RECTS.warn, 26);
  // 透明处（磨损的缺口、字形外面）填上邻近笔画的颜色，向外扩 6 圈，扩不到的填成白色：缩小采样时边缘不会发黑、也不会串色
  const src = g.getImageData(0, 0, W, H).data, out = new Uint8Array(W * H * 4);
  const col = new Uint8Array(W * H * 3), done = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) if (src[i * 4 + 3] > 0) { col[i * 3] = src[i * 4]; col[i * 3 + 1] = src[i * 4 + 1]; col[i * 3 + 2] = src[i * 4 + 2]; done[i] = 1; }
  for (let pass = 0; pass < 6; pass++) {
    const add = [];
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = y * W + x;
      if (done[i]) continue;
      let r = 0, gg = 0, b = 0, n = 0;
      for (let k = 0; k < 4; k++) {
        const xx = x + (k === 0 ? 1 : k === 1 ? -1 : 0), yy = y + (k === 2 ? 1 : k === 3 ? -1 : 0);
        if (xx < 0 || yy < 0 || xx >= W || yy >= H) continue;
        const j = yy * W + xx;
        if (done[j]) { r += col[j * 3]; gg += col[j * 3 + 1]; b += col[j * 3 + 2]; n++; }
      }
      if (n) add.push(i, r / n, gg / n, b / n);
    }
    for (let k = 0; k < add.length; k += 4) { const i = add[k]; col[i * 3] = add[k + 1]; col[i * 3 + 1] = add[k + 2]; col[i * 3 + 2] = add[k + 3]; done[i] = 1; }
  }
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = y * W + x, o = ((H - 1 - y) * W + x) * 4; // ImageData 第一行在上方：翻过来存（v = 0 是底边）
    if (done[i]) { out[o] = col[i * 3]; out[o + 1] = col[i * 3 + 1]; out[o + 2] = col[i * 3 + 2]; } else { out[o] = 244; out[o + 1] = 246; out[o + 2] = 248; }
    out[o + 3] = src[i * 4 + 3];
  }
  const t = new THREE.DataTexture(out, W, H, THREE.RGBAFormat);
  t.colorSpace = THREE.SRGBColorSpace; t.generateMipmaps = true; t.minFilter = THREE.LinearMipmapLinearFilter; t.magFilter = THREE.LinearFilter; t.anisotropy = 4; t.needsUpdate = true;
  return (_decalTex = t);
}
function decalMaterial() {
  if (!_decalMat) _decalMat = new THREE.MeshStandardMaterial({ map: decalAtlas(), transparent: true, depthWrite: false, polygonOffset: true, polygonOffsetFactor: -4, polygonOffsetUnits: -4, roughness: 0.6, metalness: 0.15 });
  return _decalMat;
}
const EDGE_GAIN = 1.14; // 棱边提亮：倒角面的顶点色乘上它
/** 机甲的部件：比普通的部件多记一份贴花清单 */
class MechPart extends Part {
  constructor(parent, x, y, z) { super(parent, x, y, z); this.decals = []; }
  _add(geo, color, m, kind) {
    super._add(geo, color, m, kind);
    const e = geo.userData.edge; // 装甲板的倒角面提亮一点：棱边像被磨亮，板面之间的分界更清楚
    if (e && kind !== 'glow') {
      const col = this.lit[this.lit.length - 1].attributes.color;
      for (let i = 0; i < e.length; i++) if (e[i]) col.setXYZ(i, col.getX(i) * EDGE_GAIN, col.getY(i) * EDGE_GAIN, col.getZ(i) * EDGE_GAIN);
    }
    return this;
  }
}
/** 在部件 p 的局部坐标里贴一块贴花：中心 (x,y,z)、朝向 (rx,ry,rz)、大小 w×h、图集区域 rect；host 是贴花网格挂载的部件（默认就是 p） */
function decal(p, host, x, y, z, rx, ry, rz, w, h, rect, order) { p.decals.push({ host: host || p, x, y, z, rx, ry, rz, w, h, rect, order }); }
/** 贴花用的小矩形：w×h、朝 +Z，uv 对上图集里的区域 */
function decalQuad(w, h, rect) {
  const g = new THREE.PlaneGeometry(w, h).toNonIndexed();
  const uv = g.attributes.uv, u0 = rect[0] / 512, u1 = (rect[0] + rect[2]) / 512, v0 = 1 - (rect[1] + rect[3]) / 256, v1 = 1 - rect[1] / 256;
  for (let i = 0; i < uv.count; i++) uv.setXY(i, u0 + uv.getX(i) * (u1 - u0), v0 + uv.getY(i) * (v1 - v0));
  return g;
}

// 烧蓝的金属：喷口 / 炮口外圈的一截套筒（敞口圆柱，轴向沿 Y），从冷端到热端 钢 → 古铜 → 紫 → 蓝
const HEAT = [[0, 0x565e69], [0.3, 0xa8743a], [0.62, 0x7b3f92], [1, 0x2c62c8]];
const heatSleeve = (r0, r1, h, stops = HEAT, seg = 16) => {
  const g = new THREE.CylinderGeometry(r1, r0, h, seg, 8, true);
  const pos = g.attributes.position, col = new Float32Array(pos.count * 3), a = new THREE.Color(), b = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const t = clamp(pos.getY(i) / h + 0.5, 0, 1);
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    a.set(stops[k][1]).lerp(b.set(stops[k + 1][1]), clamp((t - stops[k][0]) / (stops[k + 1][0] - stops[k][0]), 0, 1));
    col[i * 3] = a.r; col[i * 3 + 1] = a.g; col[i * 3 + 2] = a.b;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 3));
  return g;
};
const heatRev = () => HEAT.slice().reverse().map(([t, c]) => [1 - t, c]);

/** 关节附近压暗一点（假的环境光遮蔽）：list 里每项是 [x, y, z, r0, r1, k]——离该点 r0 以内压暗 k，r1 以外不动 */
function shade(p, list) {
  for (const g of p.lit) {
    const pos = g.attributes.position, col = g.attributes.color;
    for (const [x, y, z, r0, r1, k] of list) for (let i = 0; i < pos.count; i++) {
      const d = Math.hypot(pos.getX(i) - x, pos.getY(i) - y, pos.getZ(i) - z);
      if (d >= r1) continue;
      const a = 1 - k * (1 - smooth((d - r0) / (r1 - r0)));
      col.setXYZ(i, col.getX(i) * a, col.getY(i) * a, col.getZ(i) * a);
    }
  }
}
/** 尘土：部件局部坐标 y0 以下逐渐染上 tint（越靠近 y1 越重） */
function grime(p, y0, y1, tint) {
  for (const g of p.lit) {
    const pos = g.attributes.position, col = g.attributes.color;
    for (let i = 0; i < pos.count; i++) {
      const t = smooth((y0 - pos.getY(i)) / (y0 - y1));
      if (t <= 0) continue;
      col.setXYZ(i, lerp(col.getX(i), col.getX(i) * tint[0], t), lerp(col.getY(i), col.getY(i) * tint[1], t), lerp(col.getZ(i), col.getZ(i) * tint[2], t));
    }
  }
}

// ---------- 机甲模型 ----------
export class MechRig {
  constructor() {
    this.root = new THREE.Group();
    this.pivot = new THREE.Group();
    this.root.add(this.pivot);
    this.parts = [];
    // 装甲：带边缘光与头顶阳光的抛光金属材质（挂上环境贴图后反射天空）；座舱盖是半透明玻璃；嘴里与喷口的火是自发光
    this.headU = { value: new THREE.Vector4(0, 1e9, 2e9, 0) };
    this.coreU = { value: new THREE.Vector4(0, -1e9, 0, 0) }; // 胸口核心的蓝光：xyz 世界坐标，w 强度
    this.litMat = withDetail(wrapMaterial(withCoreLight(charMaterial(this.headU, { physical: true, roughness: 0.2, metalness: 0.9, clearcoat: 0.4, clearcoatRoughness: 0.16 }), this.coreU)));
    // 尾部尖刺：和装甲同一种抛光金属，但环境反射更强——尖刺是一整块平面，映得出天空和草地
    this.finMat = withDetail(wrapMaterial(withCoreLight(charMaterial(this.headU, { physical: true, roughness: 0.2, metalness: 0.9, clearcoat: 0.4, clearcoatRoughness: 0.16 }), this.coreU)));
    this.glassMat = new THREE.MeshStandardMaterial({ color: 0xa8dcff, roughness: 0.04, metalness: 0.3, transparent: true, opacity: 0.3, side: THREE.DoubleSide, depthWrite: false });
    // 座舱盖：正对着看几乎透明，越靠轮廓越像玻璃（菲涅尔）
    this.glassMat.onBeforeCompile = (sh) => { sh.fragmentShader = sh.fragmentShader.replace('#include <color_fragment>', '#include <color_fragment>\n\tdiffuseColor.a = mix( 0.18, 0.8, pow( 1.0 - saturate( abs( dot( normalize( vNormal ), normalize( vViewPosition ) ) ) ), 2.2 ) );'); };
    this.glassMat.customProgramCacheKey = () => 'mech-glass';
    this.mouthMat = new THREE.MeshBasicMaterial({ color: 0x9fdcff, toneMapped: false }); // 嘴里透出的光：原子吐息的蓝白色
    this.coreGlowMat = new THREE.MeshBasicMaterial({ vertexColors: true }); // 胸口反应堆的发光盘：顶点色带 HDR 亮度
    this.haloMat = haloMaterial(); // 核心外围的一团蓝色光晕
    this.muzzle = new THREE.Object3D(); // 嘴：原子吐息的喷口
    this.cockpit = new THREE.Object3D(); // 驾驶舱：小鬼模型坐进去的位置
    this.pods = []; this.vents = []; this.tail = []; this.arms = []; this.thighs = []; this.shins = []; this.wings = []; this.flames = []; this.flameMats = []; this.gases = []; this.gasU = []; this.gasMats = []; this.petals = []; this.rings = []; this.thrustK = 0; this.nozzleK = 0;
    this.top = 4.18;
    this.seed = rand(TAU);
    this.flash = 0; this.recoil = 0;
    this.walkK = 0; this.walkPh = rand(TAU); this.flyK = 0; this.breathK = 0;
    this.stompT = -1; this.stompK = 0; this.slamT = -1; this.slamK = 0;
    this.wingK = 0; this.canopyK = 0; this.canopyShown = -1; // 翅膀展开度 / 座舱盖收起度（见 update）
    this.build();
  }
  part(parent, x, y, z) { const p = new MechPart(parent, x, y, z); this.parts.push(p); return p; }

  build() {
    const r = this;
    // ---------- 躯干（转轴在髋部）----------
    const b = r.body = r.part(r.pivot, 0, HIP_Y, 0);
    b.sph(0.62, ARM_D, 0, 0, 0, 1.05, 0.8, 1.0); // 骨盆
    b.sph(0.7, ARM_D, 0, 0.65, 0.08, 1.0, 1.214, 0.92); // 腹部：拉长的一截深色腰，上接胸腔、下接骨盆
    const u = r.upper = r.part(b.group, 0, TY, 0); // 上半身：整体抬高 TY——胸腔、颈、头、肩、臂、炮舱、翅膀、座舱、喷口都挂在它上面
    u.sph(0.78, ARM_D, 0, 1.02, 0.24, 1.08, 0.92, 0.9); // 胸腔
    rb(u, 1.7, 0.34, 0.62, ARM_M, 0, 1.3, 0.2, 0, 0, 0, 0.1); // 肩轭
    u.sph(0.58, ARM_M, 0, 0.72, -0.52, 1.0, 0.45, 1.5); // 后背的装甲壳：座舱盖的底边和小鬼的腰以下都埋在它里面
    // 胸口能量核心：方舟反应堆式的反应堆。外筒、亮色外圈、外圈螺栓、四个固定爪在躯干上；反应堆本体单独一个部件，用带 HDR 亮度的发光材质
    u.cyl(0.34, 0.34, 0.2, ARM_D, 0, 0.98, 0.9, H, 0, 0, 24);
    u.q(torusGeo(0.31, 0.04, TAU, 32), ARM_L, 0, 0.98, 1.0, _q.identity());
    for (let i = 0; i < 8; i++) { const a = (i + 0.5) / 8 * TAU; u.cyl(0.022, 0.022, 0.03, CLAW, Math.cos(a) * 0.31, 0.98 + Math.sin(a) * 0.31, 1.04, H, 0, 0, 6); }
    for (let i = 0; i < 4; i++) { const a = PI / 4 + i * H; rb(u, 0.12, 0.07, 0.1, ARM_L, Math.cos(a) * 0.37, 0.98 + Math.sin(a) * 0.37, 0.95, 0, 0, a); }
    const c = r.core = r.part(u.group, 0, 0.98, 0);
    c.cyl(0.285, 0.285, 0.02, JOINT, 0, 0, 0.994, H, 0, 0, 32); // 井底：深色的底板
    c.q(ringGeo(0.2, 0.275, 48), ARC_B, 0, 0, 1.01, _q.identity(), 1, 1, 1, 'glow'); // 外环：蓝色发光环，被肋片分成 12 段
    c.q(ringGeo(0.118, 0.178, 40), ARC_C, 0, 0, 1.018, _q.identity(), 1, 1, 1, 'glow'); // 内环：青白色
    c.cyl(0.1, 0.1, 0.02, ARC_W, 0, 0, 1.018, H, 0, 0, 28, 'glow'); // 中心：白热
    for (let i = 0; i < 12; i++) { const a = i / 12 * TAU; c.box(0.085, 0.034, 0.02, ARM_D, Math.cos(a) * 0.238, Math.sin(a) * 0.238, 1.016, 0, 0, a); } // 肋片：把外环分成 12 段
    for (let i = 0; i < 12; i++) { const a = i / 12 * TAU; c.box(0.05, 0.022, 0.012, COPPER, Math.cos(a) * 0.238, Math.sin(a) * 0.238, 1.03, 0, 0, a); } // 肋片上的铜线圈
    c.q(torusGeo(0.19, 0.014, TAU, 40), JOINT, 0, 0, 1.016, _q.identity()); // 内外两环之间的隔环
    c.q(torusGeo(0.109, 0.011, TAU, 32), JOINT, 0, 0, 1.022, _q.identity()); // 中心与内环之间的隔环
    // 喉甲：核心上方的横板 + 中脊
    pad(u, 0.8, 0.18, 0.12, 0.03, ARM_L, 0, 1.335, 0.86, -0.42);
    pad(u, 0.36, 0.08, 0.05, 0.02, ARM_M, ...at(0, 1.335, 0.86, -0.42, 0, 0, 0, 0, 0.085), -0.42);
    // 腹部：五排横向装甲带，每排中间一段、两侧各一段；第 1、2、4 排带红色能量线
    for (const [y, z, rx, wc, ws, zs, cc, cs, line] of [[0.84, 0.75, 0.04, 0.4, 0.36, 0.68, ARM_L, ARM_M, 1], [0.69, 0.755, 0.07, 0.4, 0.36, 0.685, ARM_M, ARM_L, 1], [0.54, 0.755, 0.1, 0.38, 0.34, 0.69, ARM_L, ARM_M, 0], [0.39, 0.74, 0.14, 0.36, 0.32, 0.69, ARM_M, ARM_L, 1], [0.24, 0.71, 0.2, 0.3, 0.28, 0.66, ARM_L, ARM_M, 0]]) {
      pad(b, wc, 0.15, 0.12, 0.025, cc, 0, y, z, rx, 0, 0);
      if (line) rb(b, wc * 0.7, 0.025, 0.02, RED, ...at(0, y, z, rx, 0, 0, 0, 0, 0.066), rx, 0, 0, 0.006, 'glow');
      for (const s of [-1, 1]) pad(b, ws, 0.15, 0.12, 0.025, cs, s * (wc / 2 + 0.02 + ws * 0.44), y, zs, rx, s * 0.5, 0);
    }
    taper(b, 0.34, 0.2, 0.52, 0.3, 0.16, ARM_M, 0, 0.04, 0.64, 0.3); // 裆甲
    pad(b, 0.22, 0.12, 0.04, 0.02, ARM_L, ...at(0, 0.04, 0.64, 0.3, 0, 0, 0, 0.02, 0.095), 0.3);
    taper(b, 0.2, 0.16, 0.3, 0.2, 0.3, ARM_D, 0, -0.26, 0.44, 0.9); // 龙骨甲：挡住骨盆下方
    pad(b, 0.2, 0.1, 0.04, 0.02, ARM_L, ...at(0, 0.06, 0.62, 0.35, 0, 0, 0, 0, 0.085), 0.35);
    for (const s of [-1, 1]) {
      u.sph(0.018, EYE_HOT, ...at(0, 1.335, 0.86, -0.42, 0, 0, s * 0.3, 0, 0.062), 1, 1, 1, 'glow'); // 喉甲上的指示灯
      bolt(u, ...at(0, 1.335, 0.86, -0.42, 0, 0, s * 0.36, 0, 0.062), -0.42, 0, 0.016);
      // 胸甲：切角的主甲 + 上层叠片 + 红色斜线 + 四角螺栓
      const px = s * 0.6, py = 1.04, pz = 0.8, prx = -0.1, pry = s * 0.55;
      plate(u, [[-0.3, -0.26], [0.22, -0.27], [0.31, -0.14], [0.31, 0.16], [0.2, 0.28], [-0.3, 0.27]].map(([u, v]) => [s * u, v]), 0.12, ARM_L, px, py, pz, prx, pry, 0);
      pad(u, 0.36, 0.26, 0.06, 0.03, ARM_M, ...at(px, py, pz, prx, pry, 0, s * 0.03, 0.1, 0.09), prx, pry, s * 0.3);
      rb(u, 0.3, 0.03, 0.02, RED, ...at(px, py, pz, prx, pry, 0, s * 0.02, -0.14, 0.07), prx, pry, s * 0.42, 0.006, 'glow');
      for (const [du, dv] of [[-0.24, -0.21], [0.24, -0.2], [-0.24, 0.22], [0.2, 0.22]]) bolt(u, ...at(px, py, pz, prx, pry, 0, s * du, dv, 0.062), prx, pry); // 循环变量不能叫 u：会遮蔽上半身部件
      rb(u, 0.012, 0.44, 0.008, JOINT, ...at(px, py, pz, prx, pry, 0, s * 0.19, 0, 0.061), prx, pry, 0, 0.003);
      decal(u, null, ...at(px, py, pz, prx, pry, 0, s * -0.225, 0.08, 0.063), prx, pry, 0, 0.13, 0.043, DECAL_RECTS.label); // 胸甲上的编号标签
      // 锁骨护甲：脖子两侧的斜板 + 压条
      pad(u, 0.42, 0.26, 0.09, 0.04, ARM_M, s * 0.46, 1.5, 0.6, -0.91, s * 0.5, 0);
      pad(u, 0.24, 0.08, 0.04, 0.015, ARM_L, ...at(s * 0.46, 1.5, 0.6, -0.91, s * 0.5, 0, 0, 0.04, 0.065), -0.91, s * 0.5, 0);
      pad(u, 0.5, 0.28, 0.1, 0.05, ARM_M, s * 0.52, 0.75, 0.72, 0.32, s * 0.55, 0); // 胸下护甲：主甲下方、腹部上方的斜板
      // 肩甲：关节球 + 顶板 + 前板 + 外侧板
      u.sph(0.36, JOINT, s * 0.92, 1.3, 0.2, 1.0, 0.9, 1.05);
      pad(u, 0.62, 0.8, 0.1, 0.06, ARM_L, s * 1.0, 1.6, 0.16, -H, s * 0.2, 0);
      rb(u, 0.012, 0.6, 0.008, JOINT, ...at(s * 1.0, 1.6, 0.16, -H, s * 0.2, 0, s * 0.24, 0, 0.052), -H, s * 0.2, 0, 0.003);
      pad(u, 0.46, 0.4, 0.1, 0.05, ARM_M, s * 0.98, 1.34, 0.6, -0.12, s * 0.2, 0);
      pad(u, 0.26, 0.2, 0.05, 0.03, ARM_L, ...at(s * 0.98, 1.34, 0.6, -0.12, s * 0.2, 0, 0, 0.03, 0.075), -0.12, s * 0.2, 0); // 前板的叠片
      pad(u, 0.62, 0.44, 0.1, 0.05, ARM_L, s * 1.34, 1.3, 0.2, 0, s * H, s * 0.1);
      pad(u, 0.36, 0.22, 0.05, 0.03, ARM_M, ...at(s * 1.34, 1.3, 0.2, 0, s * H, s * 0.1, 0, 0, 0.075), 0, s * H, s * 0.1); // 外侧板的叠片
      rb(u, 0.3, 0.12, 0.4, ARM_D, s * 1.0, 1.66, 0.0, 0, 0, 0, 0.02); // 炮舱的托架
      tube(u, [s * 0.74, 1.52, -0.4], [s * 0.98, 1.82, POD_Z - 0.36 * POD_K], 0.07, 0.055, ARM_D, 8); // 炮舱后方的支撑杆（顶端收在缩小后的炮舱里）
      piston(u, [s * 0.66, 1.44, -0.52], [s * 0.92, 1.8, POD_Z - 0.44 * POD_K - 0.012], 0.035);
      vent(b, 0.4, 0.24, 4, s * 0.7, 0.62, 0.1, 0, s * H, 0, JOINT, 'YXZ'); // 腰侧的散热格栅
      piston(b, [s * 0.66, 0.78, 0.3], [s * 0.56, 0.14, 0.42], 0.035); // 腰侧的液压杆
      pad(b, 0.3, 0.3, 0.12, 0.04, ARM_L, s * 0.44, 0.06, 0.5, 0.2, s * 0.6, 0); // 髋前甲
    }
    // 颈：颈芯 + 四节装甲环 + 颈根护圈 + 两侧液压杆 + 颈后电缆
    tube(u, [0, 1.34, 0.4], [0, 1.8, 0.52], 0.27, 0.23, JOINT, 12);
    for (let i = 0; i < 4; i++) {
      const t0 = 0.1 + i * 0.21, t1 = t0 + 0.15;
      tube(u, [0, 1.34 + 0.46 * t0, 0.4 + 0.12 * t0], [0, 1.34 + 0.46 * t1, 0.4 + 0.12 * t1], 0.33 - 0.05 * t0, 0.33 - 0.05 * t1, i % 2 ? ARM_M : ARM_L, 12);
    }
    u.torus(0.36, 0.05, ARM_M, 0, 1.4, 0.42, H + 0.25, 0, 0);
    for (const s of [-1, 1]) {
      piston(u, [s * 0.3, 1.3, 0.44], [s * 0.24, 1.76, 0.56], 0.035);
      cable(u, [s * 0.16, 1.3, 0.22], [s * 0.15, 1.78, 0.4], 0.05, 0.03);
    }
    // 驾驶舱：半透明座舱盖（底边埋进装甲壳里）+ 两道拱梁；小鬼坐在里面，肩以上露在座舱盖里
    // 座舱井：座舱盖收起后露出来的深色井口（只比装甲壳的顶面高一点），小鬼从上面跳进去
    u.sph(0.5, JOINT, 0, 0.72, CK.z, 1.06, 0.62, 1.22);
    // 座舱盖（玻璃 + 两道拱梁）单独挂在一个节点上：登机时压扁收进座舱井里，小鬼坐进去之后再鼓起来（见 update 的 canopy）
    const canopy = r.canopy = new THREE.Group();
    canopy.position.set(0, CK.y, CK.z);
    u.group.add(canopy);
    const dome = new THREE.Mesh(domeGeo(), r.glassMat);
    dome.scale.set(DOME[0], DOME[1], DOME[2]);
    dome.renderOrder = 4;
    canopy.add(dome);
    const cp = r.part(canopy, 0, 0, 0); // 座舱盖上的受光部件：两道拱梁（跟着座舱盖一起收放）
    cp.q(torusGeo(1, 0.055, PI), ARM_M, 0, 0, 0, _q.identity(), DOME[0] * 0.5, DOME[1] * 0.5, DOME[2] * 0.5); // 左右向的拱梁
    cp.q(torusGeo(1, 0.055, PI), ARM_M, 0, 0, 0, _q.setFromEuler(_e.set(0, H, 0)), DOME[2] * 0.5, DOME[1] * 0.5, DOME[0] * 0.5); // 前后向的拱梁
    r.cockpit.position.set(0, 0.55, CK.z - 0.08); // 小鬼模型的原点（脚底）：腰以下埋在装甲壳里，肩和头盔露在座舱盖里（骑乘时还会缩到 0.8 倍）
    u.group.add(r.cockpit);
    // 背鳍：座舱占满了后背，鳍片从它后面的装甲壳起沿尾巴一路排到尾尖（见下面「尾巴」）
    // 飞行喷口：后腰两侧，各带一截可调喷口、一束蓝色尾焰和一束气流（做法同小鬼的喷气背包）
    for (const s of [-1, 1]) {
      const th = r.part(u.group, s * 0.52, 0.72, -0.86);
      th.group.rotation.x = 0.5; // 喷口朝后下方
      th.cyl(0.13, 0.17, 0.26, ARM_D, 0, 0, 0, 0, 0, 0, 10);
      th.addVC(heatSleeve(0.175, 0.154, 0.13, heatRev()), compose(0, -0.065, 0)); // 喷口烧蓝
      th.cyl(0.11, 0.11, 0.04, JOINT, 0, -0.13, 0, 0, 0, 0, 10); // 喉部
      // 可调喷口：八片调节片铰在喷口后沿，收拢时合成一截收口的锥筒，起飞时向外张开成钟形（见 update 的 nozzleK）
      const petals = [];
      for (let i = 0; i < PETAL_N; i++) {
        const a = (i + 0.5) / PETAL_N * TAU, pt = r.part(th.group, Math.cos(a) * PETAL_R, PETAL_Y, Math.sin(a) * PETAL_R);
        pt.group.rotation.order = 'YXZ'; // 先绕铰链（切向）翻出去，再转到自己在圆周上的位置
        pt.group.rotation.set(-FLARE_C, H - a, 0);
        pt.addVC(petalGeo(), compose(0, 0, 0));
        petals.push(pt.group);
      }
      r.petals.push(petals);
      // 喷口出口的能量环：套在调节片的尖端上，跟着出口一起收放
      const ring = r.part(th.group, 0, PETAL_Y - PETAL_LEN, 0);
      ring.torus(0.14, 0.016, RED, 0, 0, 0, H, 0, 0, TAU, 'glow');
      r.rings.push(ring.group);
      const fl = r.part(th.group, 0, PETAL_Y - PETAL_LEN, 0); // 火舌整组按喷口大小放大：喷口里的白热圆片 + 柔光 + 外焰 + 焰心（焰心最后加，画在最上面）
      fl.cyl(0.05, 0.05, 0.01, 0xe6f6ff, 0, -0.004, 0, 0, 0, 0, 10, 'glow');
      const fm = (kind, len, c0, c1, c2) => { const m = flameMat(kind, len, r.seed + s * 1.9, c0, c1, c2); r.flameMats.push(m); return m; }; // 两个喷口的晃动相位错开
      fl.group.add(new THREE.Mesh(jetHaloGeo(), fm(2, 0.5, 0x2a8cff, 0x0a5cf0, 0x0a3cff))); // 柔光：外面一大圈蓝色光晕
      fl.group.add(new THREE.Mesh(jetOuterGeo(), fm(1, FLAME_L0, 0xa8dcff, 0x2a9cff, 0x3a6cff))); // 外焰：半透明蓝色火舌，越往后越宽
      fl.group.add(new THREE.Mesh(jetCoreGeo(), fm(0, 0.2, 0xffffff, 0x9fd8ff, 0x2a7fff))); // 焰心：白热 → 浅蓝 → 蓝
      r.flames.push(fl.group);
      // 气流：爬升时从喷口喷出的一束半透明气柱（见 update），平时隐藏
      const gas = new THREE.Group(), gu = { value: 0 }, gm = impGas(gu);
      gas.position.copy(fl.group.position);
      gas.add(new THREE.Mesh(jetGasGeo(), gm));
      gas.visible = false;
      th.group.add(gas);
      r.gases.push(gas); r.gasU.push(gu); r.gasMats.push(gm);
    }
    // 肩背炮舱：上宽下窄的方盒 + 顶部楔形护板 + 前部涡轮炮口 + 外侧导弹发射箱 + 内侧红色灯网 + 尾部散热格栅
    // 整舱按 POD_K 缩小（见文件开头）：底面仍坐在托架上，喷口、灯网与定位点跟着一起缩
    for (const s of [1, -1]) {
      const pod = r.part(u.group, s * 1.02, 1.92, POD_Z);
      pod.group.rotation.x = 0.08; // 炮口略微朝下
      pod.group.scale.setScalar(POD_K);
      cfr(pod, 0.58, 0.96, 0.5, 0.88, 0.5, ARM_M, 0, 0, 0, 0, 0, 0, 0.03);
      plate(pod, [[-0.4, -0.68], [0.4, -0.68], [0.29, 0.5], [-0.29, 0.5]], 0.08, ARM_L, 0, 0.29, 0, -H, 0, 0);
      pad(pod, 0.3, 0.5, 0.06, 0.03, ARM_M, 0, 0.355, -0.06, -H, 0, 0);
      for (const u of [-0.19, 0.19]) rb(pod, 0.012, 0.9, 0.008, JOINT, u, 0.332, -0.08, -H, 0, 0, 0.003); // 顶板上的分缝线
      for (const [u, v] of [[-0.32, -0.6], [0.32, -0.6], [-0.24, 0.42], [0.24, 0.42]]) bolt(pod, u, 0.335, -v, -H, 0);
      decal(pod, u, 0, 0.333, 0.41, -H, 0, 0, 0.5, 0.125, DECAL_RECTS.hazard); // 顶板前缘的警示条纹
      decal(pod, u, s * 0.27, -0.04, -0.2, 0.08, s * H, 0, 0.2, 0.2, DECAL_RECTS.num, 'YXZ'); // 外侧的编号
      tube(pod, [s * 0.2, 0.3, -0.4], [s * 0.23, 0.92, -0.47], 0.014, 0.007, ARM_D, 6); // 天线
      pod.sph(0.02, RED, s * 0.23, 0.93, -0.47, 1, 1, 1, 'glow');
      pod.torus(0.05, 0.012, ARM_D, s * -0.12, 0.33, -0.41, 0, H, 0, PI); // 顶板后部的提手
      // 前部涡轮炮口：面板 + 外筒 + 亮环 + 深色内盘 + 十二片叶片 + 红色轴心
      pad(pod, 0.56, 0.5, 0.06, 0.04, ARM_L, 0, 0, 0.47);
      pod.cyl(0.22, 0.22, 0.18, ARM_D, 0, -0.02, 0.53, H, 0, 0, 24);
      pod.addVC(heatSleeve(0.2245, 0.2245, 0.09), compose(0, -0.02, 0.545, H, 0, 0)); // 炮口烧蓝
      pod.q(torusGeo(0.205, 0.035, TAU, 24), ARM_L, 0, -0.02, 0.62, _q.identity());
      pod.cyl(0.18, 0.18, 0.02, JOINT, 0, -0.02, 0.625, H, 0, 0, 20);
      for (let i = 0; i < 12; i++) { const a = i / 12 * TAU; pod.box(0.12, 0.02, 0.02, ARM_M, Math.cos(a) * 0.11, -0.02 + Math.sin(a) * 0.11, 0.64, 0, 0, a + 0.45); }
      pod.cyl(0.06, 0.06, 0.04, ARM_D, 0, -0.02, 0.64, H, 0, 0, 12);
      pod.cyl(0.035, 0.035, 0.02, RED, 0, -0.02, 0.665, H, 0, 0, 10, 'glow');
      for (const [u, v] of [[-0.23, -0.2], [0.23, -0.2], [-0.23, 0.2], [0.23, 0.2]]) bolt(pod, u, v, 0.502, 0, 0);
      // 外侧：导弹发射箱（三管）+ 能量线
      taper(pod, 0.4, 0.2, 0.44, 0.24, 0.12, ARM_D, s * 0.33, -0.08, 0.22, 0, s * H, 0, 0.02);
      for (let i = 0; i < 3; i++) {
        pod.cyl(0.036, 0.036, 0.04, JOINT, s * 0.33, -0.15 + i * 0.07, 0.435, H, 0, 0, 8);
        pod.sph(0.026, RED, s * 0.33, -0.15 + i * 0.07, 0.445, 1, 1, 1, 'glow');
      }
      rb(pod, 0.02, 0.04, 0.5, RED, s * 0.285, 0.14, -0.1, 0, 0, 0, 0.006, 'glow');
      for (const z of [-0.34, -0.4]) rb(pod, 0.012, 0.4, 0.014, JOINT, s * 0.272, -0.02, z, 0, 0, s * -0.08, 0.003);
      // 内侧：护板 + 红色灯网
      pad(pod, 0.62, 0.44, 0.05, 0.04, ARM_L, s * -0.3, 0, -0.02, 0, -s * H, 0);
      vent(pod, 0.44, 0.26, 4, s * -0.33, 0, -0.02, 0, -s * H, 0, JOINT, 'YXZ', true);
      // 尾部：散热格栅（热气从格栅里冒出来）
      vent(pod, 0.24, 0.145, 4, 0, 0.02, -0.485, 0, PI, 0);
      const mz = new THREE.Object3D();
      mz.position.set(0, -0.02, 0.7);
      pod.group.add(mz);
      r.pods.push(mz);
      // 尾部散热格栅挂一个定位点：骑乘时热气从这里冒出来（见 character.js 的 update）
      const fin = new THREE.Object3D();
      fin.position.set(0, 0.02, -0.5);
      pod.group.add(fin);
      r.vents.push({ fin });
    }
    // ---------- 翅膀：两段翼梁 + 九片机械羽片 ----------
    for (const s of [1, -1]) {
      const root = r.part(u.group, s * WING.ROOT[0], WING.ROOT[1], WING.ROOT[2]);
      root.sph(0.17, JOINT, 0, 0, 0);
      root.torus(0.185, 0.02, RED, 0, 0, 0, 0, H, 0, TAU, 'glow'); // 翼根的能量环
      beam(root, [0, 0, 0], [s * WING.L1, 0, 0], 0.14, 0.1, ARM_L);
      beam(root, [s * 0.12, 0.03, 0.056], [s * (WING.L1 - 0.1), 0.03, 0.056], 0.03, 0.02, RED, 'glow'); // 内段翼梁正面的能量线
      tube(root, [s * 0.12, -0.05, 0.1], [s * WING.L1 * 0.85, -0.04, 0.06], 0.035, 0.03, ARM_D, 6);
      const mid = r.part(root.group, s * WING.L1, 0, 0);
      mid.sph(0.13, JOINT, 0, 0, 0);
      beam(mid, [0, 0, 0], [s * WING.L2, 0, 0], 0.12, 0.09, ARM_L);
      beam(mid, [s * 0.12, 0.03, 0.051], [s * (WING.L2 - 0.14), 0.03, 0.051], 0.03, 0.02, RED, 'glow'); // 外段翼梁正面的能量线
      rb(mid, 0.3, 0.15, 0.36, ARM_M, s * (WING.L2 + 0.02), 0.06, 0, 0, 0, 0, 0.06); // 翼尖的腕甲：盖住四片初级飞羽的转轴
      const feathers = [];
      WING.FEATHERS.forEach(([seg, t, len, wid, spread, fold], k) => {
        const L = seg ? WING.L2 : WING.L1;
        const f = r.part(seg ? mid.group : root.group, s * L * t, 0.02 + k * 0.014, 0); // 每片错开一点高度，叠起来不闪
        f.q(featherGeo(), ARM_D, 0, -0.006, 0, _q.identity(), len * 1.015, 1, wid * 1.07); // 深色衬板：四周露出一圈深色描边
        f.q(featherGeo(), k % 2 ? ARM_M : ARM_L, 0, 0, 0, _q.identity(), len, 1, wid); // 羽片本体
        f.box(len * 0.9, 0.075, 0.07, ARM_D, len * 0.47, 0, 0); // 羽轴
        f.box(len * 0.55, 0.095, 0.045, RED, len * 0.33, 0, 0, 0, 0, 0, 0.006, 'glow'); // 羽轴上的能量线：靠根部的一段发红光
        f.cyl(0.07, 0.07, wid * 0.62, JOINT, 0, 0, 0, H, 0, 0, 8); // 根部的转轴
        for (const u of [0.16, 0.34, 0.52, 0.7]) f.cyl(0.036, 0.036, 0.1, CLAW, len * u, 0, 0, 0, 0, 0, 10); // 铆钉：和装甲同一种受光材质，一起反射天空
        feathers.push({ part: f, base: s > 0 ? 0 : PI, spread, fold, tilt: lerp(-0.1, 0.14, k / (WING.FEATHERS.length - 1)) });
      });
      r.wings.push({ root, mid, feathers });
    }
    // ---------- 头 ----------
    const h = r.head = r.part(u.group, 0, 1.8, 0.52);
    // 颅芯 + 颅顶甲 + 中脊 + 后脑甲
    taper(h, 0.5, 0.34, 0.58, 0.4, 0.66, ARM_D, 0, 0.13, 0);
    taper(h, 0.36, 0.1, 0.48, 0.16, 0.6, ARM_L, 0, 0.38, -0.02, 0.08);
    pad(h, 0.12, 0.5, 0.05, 0.02, ARM_M, 0, 0.475, -0.04, -H + 0.08);
    taper(h, 0.5, 0.3, 0.4, 0.24, 0.1, ARM_M, 0, 0.14, -0.36);
    // 眉檐 + 鼻梁 + 吻部三段 + 鼻尖 + 两段鼻梁甲 + 口腔
    taper(h, 0.6, 0.08, 0.66, 0.1, 0.24, ARM_L, 0, 0.335, 0.36, 0.3);
    taper(h, 0.1, 0.14, 0.14, 0.18, 0.06, ARM_D, 0, 0.24, 0.35);
    taper(h, 0.42, 0.19, 0.5, 0.22, 0.22, ARM_M, 0, 0.09, 0.43, 0.05);
    taper(h, 0.34, 0.16, 0.42, 0.19, 0.16, ARM_L, 0, 0.08, 0.62, 0.07);
    taper(h, 0.24, 0.13, 0.34, 0.16, 0.13, ARM_M, 0, 0.07, 0.765, 0.1);
    taper(h, 0.14, 0.08, 0.22, 0.11, 0.06, ARM_L, 0, 0.06, 0.855, 0.2);
    pad(h, 0.2, 0.24, 0.05, 0.03, ARM_D, 0, 0.215, 0.44, -H + 0.1);
    pad(h, 0.15, 0.2, 0.045, 0.025, ARM_D, 0, 0.18, 0.66, -H + 0.14);
    taper(h, 0.22, 0.05, 0.42, 0.08, 0.5, JOINT, 0, -0.015, 0.55);
    for (const s of [-1, 1]) {
      rb(h, 0.01, 0.008, 0.5, JOINT, s * 0.15, 0.447, -0.02, 0.08, 0, 0, 0.003); // 颅顶的分缝线
      bolt(h, s * 0.125, 0.418, 0.2, -H + 0.08, 0, 0.015);
      bolt(h, s * 0.125, 0.472, -0.24, -H + 0.08, 0, 0.015);
      vent(h, 0.1, 0.05, 3, s * 0.192, 0.085, 0.62, 0, s * 1.326, 0, JOINT, 'YXZ'); // 吻部侧面的散热格栅
      bolt(h, s * 0.418, 0.145, 0.17, 0, s * H, 0.014); // 颊甲螺栓
      bolt(h, s * 0.418, 0.095, 0.31, 0, s * H, 0.014);
      h.sph(0.016, RED, s * 0.33, 0.33, 0.24, 1, 1, 1, 'glow'); // 颞甲上的红色传感器
      rb(h, 0.23, 0.12, 0.06, JOINT, s * 0.17, 0.255, 0.335, 0, s * 0.3, s * -0.12, 0.02); // 眼窝
      rb(h, 0.17, 0.075, 0.06, EYE_HOT, s * 0.17, 0.255, 0.352, 0, s * 0.3, s * -0.12, 0.012, 'glow'); // 青白色发光眼：脸的正面、眉檐下面
      taper(h, 0.16, 0.16, 0.2, 0.2, 0.05, ARM_M, s * 0.3, 0.3, 0.2, 0, s * H, 0); // 颞甲
      taper(h, 0.44, 0.2, 0.54, 0.28, 0.08, ARM_M, s * 0.32, 0.1, 0.1, 0, s * H, 0); // 颊甲
      pad(h, 0.26, 0.14, 0.05, 0.03, ARM_L, s * 0.39, 0.12, 0.24, 0, s * H, 0); // 颊甲叠层
      vent(h, 0.12, 0.1, 3, s * 0.365, 0.185, -0.06, 0, s * H, 0, JOINT, 'YXZ'); // 颊后的散热格栅
      plate(h, [[-0.2, 0.1], [0.16, 0.12], [0.22, 0], [0.1, -0.24], [-0.12, -0.2]].map(([u, v]) => [-s * u, v]), 0.06, ARM_L, s * 0.39, 0, -0.12, 0, s * H, s * 0.2); // 颚护甲
      h.cyl(0.085, 0.085, 0.05, JOINT, s * 0.44, -0.03, 0.02, 0, 0, H, 12); // 颚关节
      h.cyl(0.04, 0.04, 0.07, CLAW, s * 0.44, -0.03, 0.02, 0, 0, H, 8);
      for (let i = 0; i < 4; i++) h.cone(0.036, 0.11, CLAW, s * [0.215, 0.19, 0.16, 0.13][i], -0.06, 0.4 + i * 0.1, PI, 0, 0, 6); // 上排牙
      h.cone(0.04, 0.12, CLAW, s * 0.07, -0.055, 0.8, PI, 0, 0, 6); // 门牙
      rb(h, 0.05, 0.035, 0.08, JOINT, s * 0.07, 0.125, 0.8, 0.1, 0, 0, 0.01); // 鼻孔
      cable(h, [s * 0.16, 0.02, -0.3], [s * 0.14, -0.2, -0.2], 0.04, 0.03); // 颅后的电缆
    }
    // 头冠：一排刀刃——正中四片由前到后、由小到大，两侧各三片向外张开
    blade(h, 0, 0.42, 0.2, 0, 0.95, -0.25, 0.36, 0.12);
    blade(h, 0, 0.46, 0.02, 0, 0.8, -0.55, 0.42, 0.2);
    blade(h, 0, 0.46, -0.16, 0, 0.62, -0.78, 0.48, 0.24);
    blade(h, 0, 0.4, -0.32, 0, 0.42, -0.9, 0.42, 0.22, ARM_M);
    for (const s of [-1, 1]) {
      blade(h, s * 0.2, 0.4, 0.04, s * 0.45, 0.75, -0.45, 0.32, 0.18, ARM_L, s, 0.3, 0);
      blade(h, s * 0.22, 0.38, -0.16, s * 0.5, 0.6, -0.65, 0.38, 0.2, ARM_L, s, 0.3, 0);
      blade(h, s * 0.3, 0.28, -0.1, s * 0.78, 0.5, -0.38, 0.28, 0.16, ARM_M, s, 0.2, 0);
    }
    fin(h, 0, -0.012, -0.357, 0, 0.696, -0.718, 0.46, ARM_D); // 颈后的鳍
    r.muzzle.position.set(0, 0.0, 0.8);
    h.group.add(r.muzzle);
    r.mouthGlow = new THREE.Mesh(cached('sph', () => new THREE.SphereGeometry(0.5, 16, 12)), r.mouthMat);
    r.mouthGlow.position.set(0, -0.07, 0.5); r.mouthGlow.visible = false;
    h.group.add(r.mouthGlow);
    // 下颌
    const j = r.jaw = r.part(h.group, 0, -0.04, 0.04);
    taper(j, 0.4, 0.11, 0.48, 0.14, 0.26, ARM_M, 0, -0.07, 0.16);
    taper(j, 0.32, 0.1, 0.4, 0.11, 0.2, ARM_D, 0, -0.07, 0.39);
    taper(j, 0.22, 0.08, 0.32, 0.1, 0.16, ARM_M, 0, -0.065, 0.57);
    taper(j, 0.14, 0.07, 0.22, 0.09, 0.08, ARM_L, 0, -0.06, 0.69);
    pad(j, 0.3, 0.46, 0.05, 0.04, ARM_D, 0, -0.145, 0.28, H); // 下颌底板
    for (const s of [-1, 1]) {
      taper(j, 0.4, 0.1, 0.46, 0.14, 0.05, ARM_L, s * 0.22, -0.08, 0.26, 0, s * H, 0); // 下颌侧甲
      for (let i = 0; i < 4; i++) j.cone(0.03, 0.09, CLAW, s * [0.175, 0.15, 0.125, 0.1][i], 0.02, 0.28 + i * 0.105, 0, 0, 0, 6); // 下排牙
    }
    // ---------- 手臂 ----------
    for (const s of [1, -1]) {
      const a = r.part(u.group, s * 0.98, 1.16, 0.34);
      const S = [0, 0, 0], E = [s * 0.12, -0.52, 0.1], W = [s * 0.02, -0.98, 0.42]; // 肩、肘、腕
      a.sph(0.2, JOINT, 0, 0, 0); // 肩关节
      bearing(a, s * 0.17, 0, 0, 0.19, 0.12, s, 16); // 肩轴承
      tube(a, S, E, 0.15, 0.13, ARM_D, 10); // 上臂芯
      seg(a, along(S, E, 0.22), along(S, E, 0.86), 0.3, 0.3, 0.27, 0.27, ARM_L, 0.03); // 上臂甲
      const uo = limbPad(a, S, E, 0.52, [s, 0, 0], 0.2, 0.26, 0.06, 0.03, ARM_M, 0.16); // 上臂外甲
      rb(a, 0.12, 0.025, 0.02, RED, ...on(uo, 0, 0.06, 0.035), ...face(uo), 0.006, 'glow');
      limbPad(a, S, E, 0.5, [0, 0, 1], 0.18, 0.24, 0.05, 0.025, ARM_M, 0.16); // 上臂前甲
      piston(a, along(S, E, 0.14, s * -0.1, 0.14), along(S, E, 0.9, s * -0.06, 0.15), 0.035); // 上臂后侧的液压杆
      bearing(a, ...E, 0.16, 0.3, s, 16); // 肘关节
      spike(a, along(S, E, 0.97, 0, 0.1), along(S, E, 0.97, 0, 0.52), 0.07, ARM_L); // 肘刺
      tube(a, E, W, 0.13, 0.11, ARM_D, 10); // 前臂芯
      seg(a, along(E, W, 0.14), along(E, W, 0.88), 0.36, 0.34, 0.27, 0.27, ARM_M, 0.03); // 前臂甲：越靠近手腕越粗
      const fo = limbPad(a, E, W, 0.52, [s, 0, 0], 0.3, 0.34, 0.06, 0.03, ARM_L, 0.19); // 前臂外甲
      for (const [u, v] of [[-0.1, -0.12], [0.1, -0.12], [-0.1, 0.12], [0.1, 0.12]]) { const fa = face(fo); bolt(a, ...on(fo, u, v, 0.032), fa[0], fa[1], 0.014); }
      vent(a, 0.14, 0.1, 3, ...on(fo, 0, -0.07, 0.032), ...face(fo)); // 外甲上的散热格栅
      rb(a, 0.2, 0.03, 0.02, RED, ...on(fo, 0, 0.09, 0.035), ...face(fo), 0.006, 'glow'); // 能量线
      seg(a, along(E, W, 0.88), along(E, W, 0.99), 0.38, 0.36, 0.38, 0.36, JOINT, 0.02); // 腕部束带
      a.sph(0.12, JOINT, ...W); // 腕关节
      seg(a, along(E, W, 1.03), along(E, W, 1.24), 0.1, 0.3, 0.13, 0.28, ARM_D, 0.02); // 手掌
      limbPad(a, E, W, 1.14, [s, 0, 0], 0.22, 0.13, 0.04, 0.02, ARM_L, 0.075); // 手背甲
      for (let i = 0; i < 4; i++) { // 四根手指：近节 + 远节 + 爪尖
        const fw = (i - 1.5) * 0.076;
        seg(a, along(E, W, 1.24, 0, fw), along(E, W, 1.4, -s * 0.015, fw), 0.058, 0.06, 0.066, 0.068, ARM_L, 0.01);
        seg(a, along(E, W, 1.4, -s * 0.015, fw), along(E, W, 1.54, -s * 0.05, fw), 0.05, 0.052, 0.058, 0.06, ARM_M, 0.008);
        spike(a, along(E, W, 1.53, -s * 0.045, fw), along(E, W, 1.68, -s * 0.1, fw), 0.03, CLAW);
      }
      r.arms.push(a);
    }
    // ---------- 腿 ----------
    for (const s of [1, -1]) {
      const leg = r.part(r.pivot, s * 0.5, HIP_Y, -0.05);
      const H0 = [0, 0, 0], K = [s * 0.06, -0.82, 0.2]; // 髋、膝
      leg.sph(0.3, JOINT, 0, 0, 0); // 髋关节
      bearing(leg, s * 0.32, 0.02, 0, 0.3, 0.18, s); // 髋轴承
      tube(leg, H0, K, 0.3, 0.24, ARM_D, 12); // 大腿芯
      const tf = limbPad(leg, H0, K, 0.44, [0, 0.2, 1], 0.58, 0.6, 0.16, 0.06, ARM_L, 0.27, 0.02); // 大腿前甲
      taper(leg, 0.38, 0.2, 0.44, 0.26, 0.07, ARM_M, ...on(tf, 0, -0.12, 0.115), ...face(tf)); // 叠层
      rb(leg, 0.3, 0.03, 0.02, RED, ...on(tf, 0, 0.065, 0.085), ...face(tf), 0.006, 'glow'); // 能量线
      for (const [u, v] of [[-0.23, -0.22], [0.23, -0.22], [-0.23, 0.22], [0.23, 0.22]]) { const fa = face(tf); bolt(leg, ...on(tf, u, v, 0.082), fa[0], fa[1]); }
      vent(leg, 0.22, 0.08, 3, ...on(tf, 0, 0.2, 0.082), ...face(tf)); // 膝上的散热格栅
      const to = limbPad(leg, H0, K, 0.68, [s, 0, 0], 0.42, 0.44, 0.12, 0.05, ARM_M, 0.33); // 外侧甲
      for (const [u, v] of [[-0.14, -0.135], [0.14, -0.135], [-0.14, 0.135], [0.14, 0.135]]) { const fa = face(to); bolt(leg, ...on(to, u, v, 0.062), fa[0], fa[1], 0.016); }
      disc(leg, to, 0, -0.02, 0.07, 0.1, 0.04, ARM_L, 16);
      limbPad(leg, H0, K, 0.52, [-s, 0, 0], 0.36, 0.62, 0.1, 0.04, ARM_D, 0.26); // 内侧甲
      limbPad(leg, H0, K, 0.52, [0, -0.2, -1], 0.4, 0.52, 0.1, 0.04, ARM_M, 0.26); // 后侧甲
      const shin = r.part(leg.group, ...K);
      const A = [0, -0.68, -0.16], O = [0, 0, 0]; // 踝、膝（胫骨坐标原点）
      shin.sph(0.25, JOINT, 0, 0, 0); // 膝关节
      bearing(shin, s * 0.13, 0, 0, 0.21, 0.3, s, 16); // 膝轴承
      taper(shin, 0.3, 0.3, 0.46, 0.42, 0.2, ARM_L, 0, 0.02, 0.27, -0.2); // 膝盖甲
      for (const u of [-0.07, 0.07]) pad(shin, 0.07, 0.1, 0.03, 0.012, ARM_M, ...at(0, 0.02, 0.27, -0.2, 0, 0, u, 0.05, 0.115), -0.2);
      pad(shin, 0.34, 0.08, 0.06, 0.02, ARM_M, ...at(0, 0.02, 0.27, -0.2, 0, 0, 0, -0.2, 0.06), -0.2);
      tube(shin, O, A, 0.22, 0.18, ARM_D, 12); // 胫芯
      const sf = limbPad(shin, O, A, 0.44, [0, -0.2, 1], 0.44, 0.58, 0.14, 0.05, ARM_L, 0.2, 0.02); // 胫甲
      taper(shin, 0.28, 0.16, 0.34, 0.22, 0.06, ARM_M, ...on(sf, 0, -0.13, 0.1), ...face(sf));
      rb(shin, 0.03, 0.26, 0.02, RED, ...on(sf, 0, 0.09, 0.075), ...face(sf), 0.006, 'glow'); // 能量线
      decal(shin, null, ...at(0, 0.02, 0.27, -0.2, 0, 0, 0, -0.08, 0.103), -0.2, 0, 0, 0.07, 0.07, DECAL_RECTS.warn); // 膝盖甲正面的警告三角
      decal(shin, null, 0, -0.646, 0.312, 0.471, 0, 0, 0.3, 0.075, DECAL_RECTS.hazard); // 脚背甲朝前那一面上的警示条纹
      for (const [u, v] of [[-0.17, -0.23], [0.17, -0.23], [-0.17, 0.23], [0.17, 0.23]]) { const fa = face(sf); bolt(shin, ...on(sf, u, v, 0.072), fa[0], fa[1]); }
      taper(shin, 0.4, 0.1, 0.5, 0.14, 0.1, ARM_M, ...on(sf, 0, 0.34, 0.03), ...face(sf)); // 踝上护甲
      const so = limbPad(shin, O, A, 0.5, [s, 0, 0], 0.34, 0.6, 0.1, 0.04, ARM_M, 0.22); // 胫外侧甲
      rb(shin, 0.012, 0.47, 0.008, JOINT, ...on(so, 0, 0, 0.052), ...face(so), 0.003); // 竖向分缝
      for (const [u, v] of [[-0.115, -0.22], [0.115, -0.22], [-0.115, 0.22], [0.115, 0.22]]) { const fa = face(so); bolt(shin, ...on(so, u, v, 0.052), fa[0], fa[1], 0.016); }
      limbPad(shin, O, A, 0.5, [-s, 0, 0], 0.3, 0.56, 0.08, 0.03, ARM_D, 0.2); // 胫内侧甲
      for (const u of [-1, 1]) piston(shin, along(O, A, 0.14, u * 0.1, 0.2), along(O, A, 0.9, u * 0.09, 0.2), 0.035); // 小腿后侧的液压杆
      limbPad(shin, O, A, 0.5, [0, 0.2, -1], 0.3, 0.45, 0.08, 0.03, ARM_D, 0.2); // 小腿肚
      shin.sph(0.17, JOINT, ...A); // 踝关节
      rb(shin, 0.56, 0.18, 0.7, ARM_D, 0, -0.77, -0.05, 0, 0, 0, 0.04); // 脚掌
      taper(shin, 0.4, 0.08, 0.5, 0.14, 0.44, ARM_L, 0, -0.62, 0.26, -1.1); // 脚背甲
      for (let i = -1; i <= 1; i++) { // 三根脚趾：近节 + 趾关节 + 远节 + 爪
        seg(shin, [i * 0.19, -0.77, 0.2], [i * 0.21, -0.78, 0.48], 0.18, 0.17, 0.19, 0.18, ARM_L, 0.02);
        shin.cyl(0.07, 0.07, 0.2, JOINT, i * 0.21, -0.78, 0.5, 0, 0, H, 10);
        seg(shin, [i * 0.21, -0.78, 0.5], [i * 0.225, -0.79, 0.72], 0.15, 0.13, 0.17, 0.15, ARM_M, 0.02);
        spike(shin, [i * 0.225, -0.79, 0.72], [i * 0.235, -0.81, 0.98], 0.07, CLAW);
      }
      seg(shin, [0, -0.76, -0.3], [0, -0.78, -0.48], 0.26, 0.16, 0.3, 0.2, ARM_M, 0.02); // 脚跟
      spike(shin, [0, -0.78, -0.46], [0, -0.83, -0.7], 0.065, CLAW); // 脚跟爪
      r.thighs.push(leg); r.shins.push(shin);
    }
    // ---------- 尾巴 ----------
    let parent = b.group, px = 0, py = -0.05, pz = -0.5;
    for (let i = 0; i < TAIL.length; i++) {
      const [len, ra, rbb] = TAIL[i];
      const t = r.part(parent, px, py, pz);
      if (i === 0) t.sph(ra * 1.05, JOINT, 0, 0, 0.1);
      tube(t, [0, 0, 0], [0, 0, -len], ra, rbb, i % 2 ? ARM_M : ARM_L, 12);
      if (i > 0) {
        t.torus(ra * 1.03, ra * 0.11, JOINT, 0, 0, -0.01); // 节与节之间的关节环
        const fs = 1.1 - (i - 1) * 0.2; // 背鳍：紧贴驾驶舱后面起，越靠后越小
        fin(t, 0, ra * 0.85, -len * 0.5, 0, 1, -0.25, fs, ARM_D, RED, 1, 'metal');
        fin(t, 0, ra * 0.85, -len * 0.5, 0, 1, -0.25, fs * 0.66, ARM_M, undefined, 1.5, 'metal'); // 鳍片中间的浅色夹层
      }
      for (const s of [-1, 1]) rb(t, 0.08, ra * 1.1, len * 0.6, ARM_D, s * ra * 0.9, 0, -len * 0.5, 0, 0, 0, 0.02);
      for (const s of [-1, 1]) rb(t, 0.02, 0.03, len * 0.5, RED, s * (ra * 0.9 + 0.042), 0, -len * 0.5, 0, 0, 0, 0.006, 'glow'); // 尾侧的能量线
      r.tail.push(t);
      parent = t.group; px = 0; py = 0; pz = -len;
    }
    const tip = r.tail[r.tail.length - 1];
    rb(tip, 0.05, 0.34, 0.6, CLAW, 0, 0.02, -0.72, 0.25, 0, 0, 0.02); // 尾刃
    tip.cone(0.1, 0.5, CLAW, 0, 0.06, -1.0, -H, 0, 0, 6);
    // 假的环境光遮蔽：每个部件的原点就是它近端的关节；脚上再染一层尘土
    shade(b, [[0, 0, 0, 0.3, 0.95, 0.2]]);
    shade(u, [[0, 0, 0, 0.3, 0.95, 0.2]]); // 上半身的原点是腰：胸腔下沿同样压暗一点
    shade(h, [[0, 0, 0, 0.12, 0.55, 0.22]]);
    shade(j, [[0, 0, 0, 0.08, 0.36, 0.22]]);
    for (let i = 0; i < 2; i++) {
      const s = i ? -1 : 1;
      shade(r.arms[i], [[0, 0, 0, 0.1, 0.42, 0.26], [s * 0.12, -0.52, 0.1, 0.08, 0.34, 0.26], [s * 0.02, -0.98, 0.42, 0.05, 0.2, 0.2]]);
      shade(r.thighs[i], [[0, 0, 0, 0.14, 0.55, 0.26], [s * 0.06, -0.82, 0.2, 0.1, 0.46, 0.26]]);
      shade(r.shins[i], [[0, 0, 0, 0.1, 0.42, 0.26], [0, -0.68, -0.16, 0.08, 0.34, 0.22]]);
      grime(r.shins[i], -0.46, -0.84, [0.74, 0.69, 0.63]);
      grime(r.thighs[i], -0.5, -0.82, [0.86, 0.83, 0.79]);
    }
    for (let i = 0; i < r.tail.length; i++) shade(r.tail[i], [[0, 0, 0, TAIL[i][1] * 0.8, TAIL[i][1] * 2.4, 0.25]]);
  }

  /** 挂上环境贴图：装甲与座舱盖反射天空。显式挂 envMap 才能用材质自己的 envMapIntensity（否则跟随场景的 environmentIntensity）；预编译的那台和实际骑乘的那台要挂同一张，着色器变体才一致 */
  setEnv(env) {
    // 没有环境贴图的设备（极少见，见 world.js 里烘焙失败后的回退）：金属没有东西可反射会发黑，退回偏漫反射的参数
    if (!env) { this.litMat.metalness = 0.55; this.litMat.roughness = 0.42; this.finMat.metalness = 0.55; this.finMat.roughness = 0.42; return; }
    this.litMat.envMap = env; this.litMat.envMapIntensity = 1.1; this.litMat.needsUpdate = true;
    this.finMat.envMap = env; this.finMat.envMapIntensity = 2.2; this.finMat.needsUpdate = true;
    this.glassMat.envMap = env; this.glassMat.envMapIntensity = 1.4; this.glassMat.needsUpdate = true;
  }
  finalize() {
    for (const p of this.parts) p.build(this.litMat, p === this.core ? this.coreGlowMat : undefined, this.finMat);
    // 贴花：挂在同一个部件上的合并成一个网格（贴花材质是半透明的，画在装甲表面之上）
    const hosts = new Map();
    for (const p of this.parts) for (const d of p.decals) { if (!hosts.has(d.host)) hosts.set(d.host, []); hosts.get(d.host).push([p, d]); }
    for (const [host, list] of hosts) {
      const geos = list.map(([p, d]) => {
        const g = decalQuad(d.w, d.h, d.rect);
        g.applyMatrix4(_m.compose(_v.set(d.x, d.y, d.z), _q.setFromEuler(_e.set(d.rx, d.ry, d.rz, d.order || 'XYZ')), _t.set(1, 1, 1)));
        if (p !== host) { p.group.updateMatrix(); g.applyMatrix4(p.group.matrix); }
        return g;
      });
      const mesh = new THREE.Mesh(mergeGeometries(geos, false), decalMaterial());
      for (const g of geos) g.dispose();
      mesh.receiveShadow = true; mesh.renderOrder = 1; mesh.matrixAutoUpdate = false;
      host.group.add(mesh);
    }
    // 核心外围的光晕，以及蓝光光源的位置（都挂在反应堆上，跟着躯干一起动）
    const halo = this.halo = new THREE.Mesh(haloGeo(), this.haloMat);
    halo.position.set(0, 0, 1.02); halo.scale.setScalar(HALO_R);
    this.coreAnchor = new THREE.Object3D(); this.coreAnchor.position.set(0, 0, CORE_LIGHT_Z);
    this.core.group.add(halo, this.coreAnchor);
    this.shield = new MechShield(this.root); // 护盾：挂在根节点上，跟着机甲一起动（见 mechshield.js）
    this.parts.length = 0;
    this.root.updateMatrixWorld(true);
  }
  kick(k = 1) { this.recoil = Math.min(1.5, this.recoil + k); }
  /** 起手动作：stomp = 抬腿准备践踏，slam = 落地后压一下身子 */
  act(kind) { if (kind === 'stomp') this.stompT = 0; else if (kind === 'slam') this.slamT = 0; }
  /** 立刻低下头（不走缓动）：召唤的那一帧头就是垂着的；之后每帧按 nod 保持，启动完成后才抬到准星角度 */
  bow() { this.head.group.rotation.x = HEAD_NOD; }
  /** 立刻摆成站立待机的姿势 */
  pose(time = 0) {
    this.walkK = 0; this.flyK = 0; this.breathK = 0; this.recoil = 0; this.stompT = -1; this.stompK = 0; this.slamT = -1; this.slamK = 0; this.wingK = 0; this.canopyK = 0; this.canopyShown = -1;
    this.update(0, { speed: 0, grounded: true, pitch: 0, time });
  }
  dispose() {
    this.root.removeFromParent();
    // 缓存里共用的几何体（嘴里的火光球、喷焰）留给下一台机甲用，只释放每台机甲自己合并出来的
    this.root.traverse((o) => { if (o.isMesh && !o.geometry.userData.shared) o.geometry.dispose(); });
        this.litMat.dispose(); this.finMat.dispose(); this.glassMat.dispose(); this.mouthMat.dispose(); this.coreGlowMat.dispose(); this.haloMat.dispose();
    this.shield.dispose();
    for (const m of this.gasMats) m.dispose(); // 气流材质是每台机甲各一份的（要带各自的地面高度）
    for (const m of this.flameMats) m.dispose(); // 尾焰材质也是每台机甲各一份的（两个喷口的晃动相位不同）
  }

  /** s: { speed, grounded, pitch, time, fly, thrust, fuel, ground, breath, over, fwd, side, stun, wings, canopy }；fuel = 飞翼之力的剩余比例，ground = 脚下的地面高度（气流按它决定在哪里贴地折弯）；wings = 翅膀是否张开（省略时跟随 fly），canopy = 座舱盖是否收起（登机时），nod = 低头的程度 0~1（启动前头低垂） */
  update(dt, s) {
    const tm = s.time || 0;
    const by = this.root.position.y;
    this.headU.value.set(by, by + this.top * HEAD_LO, by + this.top * HEAD_HI, HEAD_GAIN);
    if (this.flash > 0) { this.flash -= dt; const fl = Math.max(0, this.flash) * 2.2; this.litMat.emissive.setScalar(fl); this.finMat.emissive.setScalar(fl); }
    this.recoil = Math.max(0, this.recoil - dt * 5);
    const sp = s.speed || 0, ground = s.grounded !== false;
    this.walkK = damp(this.walkK, ground ? clamp(sp / 2.5, 0, 1) : 0, 8, dt);
    this.flyK = damp(this.flyK, s.fly ? 1 : 0, s.fly ? 9 : 5, dt);
    this.wingK = damp(this.wingK, (s.wings === undefined ? s.fly : s.wings) ? 1 : 0, s.fly ? 9 : 5, dt); // 翅膀可以单独张开（登机时腿要放下来，翅膀还张着）
    this.walkPh += dt * (1.6 + sp * 1.25) * (ground ? 1 : 0.3);
    const k = this.walkK, ph = this.walkPh, fk = this.flyK, pitch = clamp(s.pitch || 0, -1.1, 1.1);
    const side = clamp(s.side || 0, -1, 1), fwd = clamp(s.fwd || 0, -1, 1);
    // 践踏：抬腿 → 砸下；落地后再压一下身子
    if (this.stompT >= 0) { this.stompT += dt; const u = this.stompT / 0.5; if (u >= 1) { this.stompT = -1; this.stompK = 0; } else this.stompK = u < 0.4 ? smooth(u / 0.4) : 1 - smooth((u - 0.4) / 0.2); }
    if (this.slamT >= 0) { this.slamT += dt; const u = this.slamT / 0.45; if (u >= 1) { this.slamT = -1; this.slamK = 0; } else this.slamK = Math.sin(u * PI) * (1 - u); }
    // 腿：走路时前后交替迈步、抬腿时屈膝；飞行时双腿向后收起
    for (let i = 0; i < 2; i++) {
      const a = ph + i * PI, st = i === 0 ? this.stompK : 0;
      this.thighs[i].group.rotation.x = -Math.sin(a) * 0.4 * k + fk * 0.35 - st * 0.95;
      this.shins[i].group.rotation.x = (0.12 + Math.max(0, Math.cos(a)) * 0.6) * k + fk * 0.55 + st * 0.9;
    }
    // 身体：走路的起伏与左右摆；飞行时朝移动方向倾斜
    this.pivot.position.y = Math.abs(Math.sin(ph)) * 0.06 * k + Math.sin(tm * 1.8 + this.seed) * 0.012 - this.slamK * 0.16;
    this.pivot.rotation.z = Math.sin(ph) * 0.04 * k + side * 0.2 * fk;
    this.pivot.rotation.x = fwd * 0.2 * fk;
    // 躯干：向下瞄准时跟着弯腰（转轴在髋部，腿不动）；向上只微微后仰
    const kb = pitch < 0 ? BODY_AIM_DOWN : 0.12;
    this.body.group.rotation.x = damp(this.body.group.rotation.x, -pitch * kb + this.slamK * 0.14, 10, dt);
    // 头：跟着准星俯仰（只补躯干没转的那部分：向下时嘴正好指向瞄准方向；向上和以前一样）；启动前低垂（nod）。头已经低着时不再叠加眩晕的低头，免得吻部穿进胸甲
    const nodK = clamp(s.nod || 0, 0, 1);
    this.head.group.rotation.x = damp(this.head.group.rotation.x, -pitch * (pitch < 0 ? 1 - kb : 0.75) - this.recoil * 0.1 + (s.stun ? 0.35 : 0) * (1 - nodK) + nodK * HEAD_NOD, 14, dt);
    // 嘴：吐息时张开，嘴里透出蓝白色的光
    this.breathK = damp(this.breathK, s.breath ? 1 : 0, 16, dt);
    this.jaw.group.rotation.x = 0.14 + this.breathK * 0.4 + (s.over ? 0.1 : 0); // 平时嘴微张、露着牙；吐息时张大
    const mg = this.mouthGlow;
    mg.visible = this.breathK > 0.03;
    if (mg.visible) { const sc = 0.12 + this.breathK * (0.2 + 0.03 * Math.sin(tm * 50)); mg.scale.set(sc, sc, sc * 1.6); }
    // 手臂
    for (let i = 0; i < 2; i++) this.arms[i].group.rotation.x = Math.sin(ph + i * PI) * 0.2 * k + fk * 0.45 + this.recoil * 0.2 - this.slamK * 0.5;
    // 尾巴：慢慢左右摆，走动时摆幅加大
    for (let i = 0; i < this.tail.length; i++) {
      const t = this.tail[i].group;
      t.rotation.x = TAIL_REST[i] + fk * 0.1;
      t.rotation.y = Math.sin(tm * 1.5 - i * 0.8 + this.seed) * (0.04 + 0.07 * k) - side * 0.1 * fk;
    }
    // 座舱盖：登机时压扁收进座舱井里（s.canopy），小鬼坐进去之后再鼓起来
    this.canopyK = damp(this.canopyK, s.canopy ? 1 : 0, s.canopy ? 9 : 11, dt);
    if (Math.abs(this.canopyK - this.canopyShown) > 1e-4) {
      this.canopy.scale.y = lerp(1, CANOPY_FLAT, smooth(this.canopyK));
      this.canopyShown = this.canopyK;
    }
    // 翅膀：收起时翼梁折成 Z 字、羽片叠成一束贴在身体两侧；展开时羽片向后扇开成宽翼，飞行时上下扇动
    const f = this.wingK, flap = s.fly && s.thrust !== false ? Math.sin(tm * 7) : 0;
    for (let i = 0; i < 2; i++) {
      const w = this.wings[i], sg = i === 0 ? 1 : -1;
      w.root.group.rotation.set(0, sg * lerp(WING.SWEEP_FOLD, WING.SWEEP_OPEN + 0.06 * flap, f), sg * lerp(WING.DIH_FOLD, WING.DIH_OPEN + 0.3 * flap, f));
      w.mid.group.rotation.y = sg * lerp(WING.MID_FOLD, 0, f);
      for (const ft of w.feathers) ft.part.group.rotation.set(0, ft.base + sg * lerp(ft.fold, ft.spread, f), (1 - f) * ft.tilt); // 收起时羽片上下略微张开，像一把收拢的折扇
    }
    // 喷口：可调喷口待机时收拢成锥筒，起飞（爬升）时八片调节片向外张开成钟形，出口变大；三层蓝色尾焰从出口喷出——待机是一小簇火苗（长度跟着飞翼之力回充），腾空时拉长，爬升时最长最粗；飞翼之力快烧完时明显变短
    FLAME_U.value = tm;
    const fuel = s.fuel === undefined ? 1 : s.fuel;
    this.thrustK = damp(this.thrustK, s.thrust ? 1 : 0, 14, dt);
    this.nozzleK = damp(this.nozzleK, s.thrust ? 1 : 0, 10, dt);
    const flare = lerp(FLARE_C, FLARE_O, this.nozzleK), exitY = PETAL_Y - PETAL_LEN * Math.cos(flare), exitR = PETAL_R + PETAL_LEN * Math.sin(flare);
    for (const ps of this.petals) for (let i = 0; i < ps.length; i++) ps[i].rotation.set(-flare, H - (i + 0.5) / PETAL_N * TAU, 0);
    for (const rg of this.rings) { rg.position.y = exitY; rg.scale.set(exitR / 0.14, 1, exitR / 0.14); }
    const jk = (0.86 + 0.14 * Math.sin(tm * 37 + this.seed) + 0.07 * Math.sin(tm * 61 + this.seed * 2.1)) * (s.thrust ? 2.0 * (0.6 + 0.4 * fuel) : (ground ? 0.56 : 0.9) * (0.45 + 0.55 * fuel));
    const jw = exitR / JET_R; // 火舌的粗细跟着喷口出口走：根部正好贴着出口内沿
    for (const fl of this.flames) { fl.position.y = exitY; fl.scale.set(jw, jk * JET_LEN, jw); }
    // 气流：爬升时从喷口喷出的一束半透明气柱，比尾焰更长更淡，打到地面会折向后贴地铺开；松开后收回
    const on = this.thrustK > 0.01, gk = 1 + 0.1 * Math.sin(tm * 43 + this.seed * 1.3) + 0.05 * Math.sin(tm * 71 + this.seed * 2.7);
    const gw = JET_GAS_W * (0.6 + 0.4 * this.thrustK), glen = JET_GAS_LEN * this.thrustK * (0.6 + 0.4 * fuel) * gk;
    for (let i = 0; i < this.gases.length; i++) {
      const gs = this.gases[i];
      gs.visible = on;
      if (on) { gs.position.y = exitY; gs.scale.set(gw, glen, gw); this.gasU[i].value = s.ground || 0; }
    }
    // 胸口核心：蓝白色的光随呼吸微微起伏，吐息时更亮
    const cp = (0.93 + 0.07 * Math.sin(tm * 2.4 + this.seed) + 0.025 * Math.sin(tm * 11 + this.seed * 3)) * (1 + 0.5 * this.breathK + (s.over ? 0.3 : 0));
    this.coreAnchor.getWorldPosition(_v);
    this.coreU.value.set(_v.x, _v.y, _v.z, CORE_LIGHT * cp);
    this.haloMat.uniforms.uPower.value = HALO_POWER * cp;
    this.coreGlowMat.color.setScalar(cp);
  }
}

export function buildMech(env) {
  const r = new MechRig();
  r.setEnv(env);
  r.finalize();
  return r;
}

// ---------- 机甲的技能 ----------
/** 导弹齐射：肩部发射舱左右交替打出 4 枚导弹，沿直线飞向准星落点，命中后小范围爆炸 */
export function mechMissile(ch, g) {
  const rig = ch.mech.rig;
  for (let i = 0; i < 4; i++) {
    g.after(i * 0.09, () => {
      if (!ch.mech || !ch.alive) return;
      rig.pods[i % 2].getWorldPosition(_v);
      _d.subVectors(ch.cmd.aimPoint, ch.cmd.aimOrigin);
      if (_d.lengthSq() < 1e-6) ch.aimDir(_d);
      _d.normalize();
      _t.subVectors(ch.cmd.aimPoint, _v);
      if (_t.lengthSq() > 16 && _t.dot(_d) > 0) _d.copy(_t.normalize()); // 落点够远：从发射口打向落点；贴脸时直接按准星方向打
      _d.x += rand(-0.035, 0.035); _d.y += rand(-0.02, 0.03); _d.z += rand(-0.035, 0.035); _d.normalize();
      const mul = ch.dmgMul();
      g.projectiles.spawn({
        kind: 'rocket', x: _v.x, y: _v.y, z: _v.z, dx: _d.x, dy: _d.y, dz: _d.z, speed: 46, gravity: 0, life: 1.5,
        damage: 22 * mul, headMul: 1, team: ch.team, owner: ch, radius: 0.2,
        splash: { r: 3.1, dmg: 26 * mul, knock: 5, up: 3, hex: 0xff7a30 }, smoke: 1, smokeFrom: 0.85,
      });
      g.fx.muzzle(_v, _d, 0xffb060, 1.6, i === 0);
      g.audio.play('missile', ch.pos, MECH_VOL.missile, rand(0.94, 1.06));
      rig.kick(0.5);
    });
  }
  if (ch.isPlayer) g.announce('导弹齐射！', '', 0.9, 'small');
}
/** 震地践踏：向前跃起一段距离后重重砸地，震飞并伤害周围的敌人 */
export function mechStomp(ch, g) {
  ch.aimFlat(_d);
  ch.mech.rig.act('stomp');
  ch.dash = {
    t: 2.5, leap: true, dx: _d.x, dz: _d.z, speed: 7, hit: new Set(), dmg: 0,
    onEnd: () => {
      if (!ch.mech) return;
      g.explode(ch.pos, 6.2, 55 * ch.dmgMul(), ch.team, ch, { knock: 11, up: 8, hex: 0xff8a2a, sfx: 'boom', vol: MECH_VOL.boom });
      g.fx.dust(ch.pos, 16);
      g.fx.shock(ch.pos, 0.6, 6.2, 0.5, 0xffb060, 0.7);
      g.audio.play('mechSlam', ch.pos, MECH_VOL.slam, 0.8);
      ch.mech.rig.act('slam');
      if (ch.isPlayer) g.player.onBlast(0.5);
    },
  };
  ch.vel.y = 7.5; ch.grounded = false;
  g.fx.dust(ch.pos, 8);
  g.audio.play('jet', ch.pos, 1.2, 0.7); // 践踏起跳的喷流：喷气声保持原来的音量（不放大）
  if (ch.isPlayer) g.announce('震地践踏！', '', 0.9, 'small');
}
/** 熔核吐息（暂不接键；它升级的是已经去掉的火焰吐息，目前不起作用） */
export function mechOver(ch, g) {
  ch.mech.overT = MECH.over.time;
  ch.mech.rig.kick(1.2);
  g.fx.shock(ch.pos, 0.6, 6, 0.6, 0x8fd8ff, 0.7);
  g.fx.burst(ch.pos.x, ch.pos.y + 2.4, ch.pos.z, 26, { speed: [3, 9], up: 1.2, life: [0.4, 0.9], size: [0.25, 0.55], c0: [0.6, 0.85, 1, 0.95], add: true, drag: 1.5 });
  g.audio.play('roar', ch.pos, 1.1);
  if (ch.isPlayer) g.announce('熔核吐息！');
}
