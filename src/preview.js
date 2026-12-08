// 职业形象预览：独立的小渲染器，在主菜单「选择职业」一侧实时展示所选职业的 3D 模型
// 模型不是站着不动：按一份写好的时间线循环演示这个职业的常用动作（走、跑、开火、跳跃、技能、大招、受击），
// 每个动作都直接调用骨架自己的动画接口（见 rigs.js 的 Rig），和游戏里角色逻辑驱动出来的姿势是同一套；
// 开火和武器类技能还会放出这个职业自己的弹丸、曳光、激光与枪口火光（模型与配色取自 projectiles.js 的弹种）。
// 相机距离按整条时间线上模型的实际顶点预先算好：不管演示到哪个动作、用户把模型转到哪个角度，都完整留在画面里，脚底固定落在面板的底光上。
import * as THREE from 'three';
import { buildRig } from './rigs.js';
import { CLASSES } from './classes.js';
import { KINDS, glowMaterial } from './projectiles.js';
import { C } from './fx.js';
import { clamp, lerp, smooth, rand, randUnit, TAU } from './util.js';
import { makeOrbVisual, placeRings, orbBreak, orbEase } from './orb.js';

// 玉米加农炮的蓄力、火箭筒的弯腰：时长与 character.js 里的 CANNON_* / ROCKET_* 一致
const CANNON_BRACE = 0.72, CANNON_WINDUP = 0.45, CANNON_HOLD = 0;
const ROCKET_BEND = 1.24, ROCKET_WINDUP = 0.4, ROCKET_HOLD = 0.28;
// 相机在注视点上方 0.14 倍距离处往下看；模型在正面到四分之三侧面之间来回摆动（幅度、快慢）
const TILT = 0.14, TILT_LEN = Math.hypot(1, TILT), TILT_S = TILT / TILT_LEN, TILT_C = 1 / TILT_LEN;
const SWAY = 0.42, SWAY_T = 0.8;
const FOV = 30, TV = Math.tan(FOV * Math.PI / 360), MARGIN = 0.94; // 画面半高在单位距离处对应的长度；轮廓离画面边缘至少留 6%
// 注视点高度 = KAPPA × 相机距离：转动中心正下方的地面点因此固定落在画面高度 82% 处（画面半高记 1 时在中心下方 FEET），也就是面板底光的中心（.cprev 的渐变）
const FEET = 0.64, KAPPA = FEET * TV * TILT_LEN / (TILT_C - FEET * TV * TILT_S);
const NB = 54; // 每个部件的顶点分进 6 面 × 3×3 个桶
// 预览里的弹速（米/秒）：游戏里 60~220 米/秒的子弹在这么小的面板里一两帧就飞出画面，放慢到看得清；弹丸的拉伸仍按游戏里的真实弹速算
const SHOW_SPEED = 10, SHOW_BIG = 8.5, G = 22; // G：投掷物的重力（与 abilities.js 的 lob 一致）
const SUN_SCALE = 0.4; // 阳光弹有 2.5 米长、连发间隔只有 0.13 秒：按真实大小放慢到 10 米/秒会首尾相接成一道光柱，面板里缩小到 0.4 倍才看得出是一发一发
const Z = new THREE.Vector3(0, 0, 1), X = new THREE.Vector3(1, 0, 0);
const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _t = new THREE.Vector3(), _w = new THREE.Vector3(), _u = new THREE.Vector3(), _r = new THREE.Vector3();
const _q = new THREE.Quaternion(), _q2 = new THREE.Quaternion();
const TRACER_GEO = new THREE.BoxGeometry(1, 1, 1).translate(0, 0, 0.5); // 单位长度沿 +Z：从起点画到终点
// 老兵「震荡光球」在预览里的尺寸与节奏：游戏里的小光球半径 0.45 米、能量泡半径 5.2 米（面板里放不下），这里缩小；坍缩 / 扩张 / 停留 / 消散的时长也各缩短一点
const ORB_R0 = 0.3, ORB_R = 0.6, ORB_DIST = 1.7, ORB_FLY = 0.187, ORB_COLLAPSE = 0.55, ORB_GROW = 0.375, ORB_HOLD = 0.4, ORB_FADE = 0.92;

/** 骨架 update 的最小输入：站着、不瞄准、没有腾空 */
const idle = (time) => ({ speed: 0, grounded: true, pitch: 0, dead: false, time, stun: false });
/** 抛物线腾空：u 是腾空进度（0~1），h 是最高点离地多高 */
const hop = (u, h) => 4 * h * u * (1 - u);
/** 一段时间线里的定时事件：从 from 秒起每隔 gap 秒触发一次 fn，直到 end 秒 */
const every = (gap, from, end, fn) => { const ev = []; for (let t = from; t < end - 1e-6; t += gap) ev.push([t, fn]); return ev; };

/** 开火：照武器的射速逐发后坐、闪枪口并放出弹丸（连发武器按间隔，玉米加特林跟着预热提速，诸葛连弩一次三发），激光武器持续照射，近战武器抡一下 */
function fireSeg(w) {
  const dur = 2.2, aim = (t) => 0.08 + 0.26 * Math.sin(t * 2.6);
  const shot = (k) => (r, pv) => pv.fire(w, k);
  if (w.type === 'melee') return { name: 'fire', dur, events: every(w.interval || 1, 0.15, dur - 0.15, (r) => r.swing()) }; // 近战（大锤）：抡一下，没有枪口火光
  if (w.type === 'beam') return { name: 'fire', dur, state: (t) => ({ pitch: aim(t) }), tick: (t, dt, r, pv) => pv.beam(w, dt) };
  const ev = [];
  for (let t = 0.15; t < dur - 0.15;) {
    if (w.burst > 1) { for (let i = 0; i < w.burst; i++) ev.push([t + i * w.burstGap, shot(i ? 0.45 : 1)]); t += w.interval; }
    else { ev.push([t, shot(1)]); t += w.intervalHot !== undefined ? lerp(w.interval, w.intervalHot, clamp(t / w.spinUp, 0, 1)) : w.interval; }
  }
  return { name: 'fire', dur, state: (t) => ({ pitch: aim(t), rev: w.spinUp ? clamp(t / w.spinUp, 0, 1) : 0 }), events: ev };
}

/** 跳跃：下蹲蓄力 → 腾空（两腿收起）→ 落地 */
const JUMP = {
  name: 'jump', dur: 0.95,
  start: (r) => r.act('squash', 0.3),
  state: (t) => ({ grounded: !(t > 0.14 && t < 0.64), land: t >= 0.64 && t < 0.7 ? 9 : 0 }),
  tick: (t, dt, r, pv) => { pv.lift = t > 0.14 && t < 0.64 ? hop((t - 0.14) / 0.5, pv.hopH) : 0; },
};

const SPIKE = CLASSES.spike.weapon, SPIKE_ALT = CLASSES.spike.weaponAlt, IMP_GUN = CLASSES.imp.weapon;

/** 各职业的技能 / 大招在预览里怎么演：起手调用骨架的哪些动作（与 abilities.js、character.js 里的一致），放出的弹丸也是游戏里的弹种 */
const SKILLS = {
  puff: {
    q: { name: 'skill', dur: 1.3, start: (r) => r.act('squash', 0.45), state: (t) => ({ grounded: !(t > 0.2 && t < 0.9) }), tick: (t, dt, r, pv) => { pv.lift = t > 0.2 && t < 0.9 ? hop((t - 0.2) / 0.7, pv.hopH * 1.4) : 0; } }, // 高跳爆豆：下蹲蓄力再弹起
    e: { name: 'skill2', dur: 1.0, start: (r) => r.swing(), events: [[0.12, (r, pv) => { pv.shoot(0xff3a2a, 1.1); pv.toss('cherry', { trail: 0xff5a4a }); }]] }, // 樱桃炸弹：挥手投出
    f: { name: 'ult', dur: 1.4, start: (r) => r.act('flex', 0.6) }, // 豌豆风暴
  },
  spike: {
    q: { name: 'skill', dur: 1.0, start: (r) => r.swing() }, // 洋葱飞行器
    e: { name: 'skill2', dur: 1.5, start: (r) => r.act('flip', 0.36), state: (t) => ({ pitch: t > 0.3 ? 0.1 * smooth((t - 0.3) / 0.2) : 0 }), events: every(0.12, 0.45, 1.4, (r, pv) => pv.fire(SPIKE_ALT)) }, // 连发 / 狙击切换：挑一下枪口，之后是连发模式泼洒针刺
    f: { name: 'ult', dur: 2.0, start: (r) => r.act('flex', 0.5), state: (t) => ({ pitch: 0.14 * Math.sin(t * 2.4) }), events: every(0.5, 0, 1.9, (r, pv) => pv.fire(SPIKE)) }, // 针雨：接管武器，每 0.5 秒一发狙击激光
  },
  lumen: {
    q: { name: 'skill', dur: 1.0, start: (r) => r.swing(), events: [[0.12, (r, pv) => { pv.shoot(0xffd23a, 1.1); pv.toss('pot'); }]] }, // 阳光花盆：挥手抛出
    e: { name: 'skill2', dur: 1.0, start: (r) => r.act('flex', 0.45) }, // 致盲闪光
    f: { name: 'ult', dur: 1.4, start: (r) => r.act('flex', 0.7) }, // 艳阳护佑
  },
  shell: {
    q: { name: 'skill', dur: 1.4, start: (r) => { r.armLShield = 1; } }, // 能量屏障：左臂前伸托住
    e: { name: 'skill2', dur: 1.3, start: (r) => r.act('raise', 0.5), state: (t) => ({ grounded: !(t > 0.1 && t < 0.7) }), tick: (t, dt, r, pv) => { pv.lift = t > 0.1 && t < 0.7 ? hop((t - 0.1) / 0.6, pv.hopH * 1.4) : 0; }, events: [[0.7, (r) => r.act('slam', 0.4)]] }, // 震地猛击：跃起 → 落地砸下
    f: { name: 'ult', dur: 1.4, start: (r) => { r.act('raise', 0.55); r.kick(1.5); }, events: [[0.16, (r, pv) => { pv.shoot(0xff8a1e, 2.6); pv.toss('citron', { trail: 0xff9a3c }, null, 4.4, 0.7); }]] }, // 巨型柑橘炮弹：举过头顶轰出去
  },
  corn: {
    q: { name: 'skill', dur: 1.7, start: (r) => r.windup(CANNON_BRACE, CANNON_WINDUP, CANNON_HOLD), tick: (t, dt, r, pv) => { if (t < CANNON_WINDUP) pv.charge(dt, t / CANNON_WINDUP, 0xffd84a); }, events: [[CANNON_WINDUP, (r, pv) => { r.kick(1); r.blastKick(1); pv.shoot(0xffd84a, 3.6); pv.fireBig('cobBig', { trail: 0xffd84a }); }]] }, // 玉米加农炮：蓄力（金色光点向枪口汇聚）→ 出膛后坐
    e: { name: 'skill2', dur: 1.8, state: (t) => ({ grounded: t < 1.55, airStep: t < 1.55 }), tick: (t, dt, r, pv) => { pv.lift = pv.hopH * 1.45 * (t < 0.5 ? smooth(t / 0.5) : t < 1.25 ? 1 : 1 - smooth((t - 1.25) / 0.3)); if (t < 0.5) pv.rocketJet(dt); } }, // 火箭跳：升空后两脚交替踩踏，脚下向下喷玉米粒
    f: { name: 'ult', dur: 1.6, events: (() => { let i = 0; return every(0.12, 0, 1.44, (r, pv) => { const side = (i++ % 2 ? 1 : -1) * 0.3; pv.shoot(0xffd84a, 1.2, r.root, 2.35, side); pv.toss('cobSmall', { trail: 0xffd84a }, r.root, 5.5, 0.7, 2.35, side); }); })() }, // 玉米火箭炮：12 发小玉米加农炮从头顶上方（脚底往上 2.35 米）左右交替抛射
  },
  office: {
    q: { name: 'skill', dur: 2.55, start: (r) => r.swing(), events: [[0.12, (r, pv) => { pv.shoot(0xb4d2ff, 1.4); pv.orb(); }]] }, // 震荡光球：挥手射出一颗小光球，飞到落点后先坍缩、再扩张成能量泡（整段 2.55 秒：0.12 出膛 + 0.19 飞行 + 0.55 坍缩 + 0.375 扩张 + 0.4 停留 + 0.92 消散）
    e: { name: 'skill2', dur: 1.5, start: (r) => r.bend(ROCKET_BEND, ROCKET_WINDUP, ROCKET_HOLD), events: [[ROCKET_WINDUP, (r, pv) => { r.rocketLoaded = false; pv.shoot(0xffc060, 2.2, r.rocketMuzzle); pv.rocket(); }]] }, // 火箭筒：弯腰 → 出膛
    f: { name: 'ult', dur: 1.4, start: (r) => r.act('flex', 0.6) }, // 火力全开
  },
  chef: {
    q: { name: 'skill', dur: 1.2, start: (r) => r.act('point', 0.6) }, // 化身火药桶（游戏里是换成一只桶，没有对应的骨架动作，这里用「左臂前指」带过）
    e: { name: 'skill2', dur: 1.0, start: (r) => r.swing() }, // 无人机
    f: { name: 'ult', dur: 1.3, start: (r) => r.act('raise', 0.55), events: [[0.2, (r, pv) => pv.broadside()]] }, // 定点炮击：高举手炮呼叫炮击，预览里用一圈炮口焰带过
  },
  fire: {
    q: { name: 'skill', dur: 1.2, start: (r) => r.act('slam', 0.5) }, // 架设炮台（游戏里是坐上炮台，没有对应的骨架动作，这里用「弯腰放下」带过）
    e: { name: 'skill2', dur: 1.4, start: (r) => r.act('lean', 0.8), state: () => ({ speed: 1.8 }), tick: (t, dt, r, pv) => { pv.lift = -pv.hopH * 1.2 * smooth(Math.min(t, 1.4 - t) / 0.4); } }, // 钻地（游戏里是整个人钻到地下，这里用「压低重心 + 沉下去一截」带过）
    f: { name: 'ult', dur: 1.3, start: (r) => r.act('slam', 0.5) }, // 定向爆破
  },
  wrestler: {
    q: { name: 'skill', dur: 1.2, start: (r) => r.act('lean', 0.8), state: (t) => ({ speed: t < 0.8 ? 18 : Math.max(0, 18 * (1 - (t - 0.8) / 0.3)) }) }, // 擒抱冲撞：压低重心以 18 米/秒冲 0.8 秒，再慢下来
    e: { name: 'skill2', dur: 1.4, start: (r) => { r.armLShield = 1; } }, // 铁盾
    f: { name: 'ult', dur: 1.4, start: (r) => r.act('flex', 0.7) }, // 达阵时刻
  },
  imp: {
    q: { name: 'skill', dur: 1.3, state: (t) => (t < 0.65 ? { dash: true, speed: 17, fwd: 1 } : { brake: t < 0.95, brakeF: 1, speed: Math.max(0, 17 * (1 - (t - 0.65) / 0.3)) }) }, // 火箭推进（17 米/秒冲 0.65 秒）→ 一脚刹车
    e: { name: 'skill2', dur: 2.2, state: () => ({ spin: true }), tick: (t, dt, r, pv) => { pv.turn += dt * 15.7; pv.lift = Math.abs(Math.sin(pv.turn)) * 0.07; }, events: every(0.025, 0.1, 2.1, (r, pv) => pv.spinFire(IMP_GUN)) }, // 旋转扫射：两把枪轮流朝各自枪口的方向泼洒脉冲弹
    f: { name: 'ult', dur: 1.2, start: (r) => r.swing(), events: [[0.12, (r, pv) => pv.toss('void', { trail: 0x9a5cff })]] }, // 坍缩奇点：挥手扔出奇点弹
    extra: [{ name: 'reload', dur: 1.4, state: (t) => ({ reload: clamp(t / 1.4, 0.001, 1) }) }], // 换弹（只有小鬼的双枪有换弹动作）
    air: { jet: true, fuel: 1 }, // 跳跃腾空时喷气
  },
};

/**
 * 某个职业的演示时间线。每一段是 { name, dur, start?(rig), state?(t) → 骨架状态, tick?(t, dt, rig, pv), events?: [[秒, fn(rig, pv)]] }：
 * start 在进入这一段时跑一次，events 在这一段的时间走过「秒」时各跑一次，state 给出这一帧骨架的状态。
 */
function buildPlan(id) {
  const c = CLASSES[id] || {}, w = c.weapon || { type: 'proj', interval: 0.3, recoil: 0.4 }, sk = SKILLS[id] || {};
  const plan = [
    { name: 'idle', dur: 1.0 },
    { name: 'walk', dur: 1.5, state: () => ({ speed: 1.8 }) },
    { name: 'run', dur: 1.5, state: () => ({ speed: c.speed || 6 }) },
    fireSeg(w),
    { ...JUMP, state: (t) => ({ ...JUMP.state(t), ...(t > 0.14 && t < 0.64 ? sk.air : null) }) },
  ];
  if (sk.extra) plan.push(...sk.extra);
  // 游戏里放技能 / 大招时都会先让骨架「提一下身子」（见 character.js 的 useAbility）
  for (const k of ['q', 'e', 'f']) if (sk[k]) plan.push({ ...sk[k], start: (r, pv) => { r.cast = 1; if (sk[k].start) sk[k].start(r, pv); } });
  plan.push({ name: 'hit', dur: 0.6, start: (r) => { r.flash = 0.1; }, state: (t) => ({ stun: t < 0.4 }) }); // 受击：闪一下 + 晃一晃
  const out = plan.map((s) => ({ state: () => ({}), ...s }));
  out.spinDown = w.spinDown || 1.4; // 加特林停火后枪管慢慢停下
  return out;
}

/** 小鬼背包上的两束气流（贴地铺开的那两束）：预览里没有地面，它们会伸出画面很远，量轮廓时不算 */
const gasGroups = (r) => {
  if (!r.nozzles) return [];
  const set = new Set(r.nozzles);
  return [...new Set(r.nozzles.map((n) => n.parent))].flatMap((p) => p.children.filter((c) => !set.has(c) && c.isGroup && c.children.length === 1 && c.children[0].isMesh));
};

/**
 * 把一个网格的顶点按「从包围盒中心看过去的方向」分进 6 面 × 3×3 个桶，每桶记一个包围盒，并返回按桶排好序的顶点副本。
 * 相机距离先按桶的包围盒估上界，只有可能超出画面的桶才逐顶点细算（见 fit）。
 * 拿不到紧凑的顶点数组（交错或量化过的）时整个网格当一个桶、只用包围盒：上界会松一点，但不会低估。
 */
function bucketPart(g) {
  const pos = g.getAttribute('position'), n = pos.count, box = new Float32Array(NB * 6).fill(Infinity), start = new Uint32Array(NB + 1);
  for (let b = 0; b < NB; b++) box[b * 6 + 3] = box[b * 6 + 4] = box[b * 6 + 5] = -Infinity;
  if (!g.boundingBox) g.computeBoundingBox();
  const bb = g.boundingBox;
  if (pos.isInterleavedBufferAttribute || pos.itemSize !== 3 || !(pos.array instanceof Float32Array)) {
    box.set([bb.min.x, bb.min.y, bb.min.z, bb.max.x, bb.max.y, bb.max.z], 0);
    return { box, start, ids: Uint16Array.of(0), pts: new Float32Array(0) };
  }
  const cx = (bb.min.x + bb.max.x) / 2, cy = (bb.min.y + bb.max.y) / 2, cz = (bb.min.z + bb.max.z) / 2;
  const hx = Math.max((bb.max.x - bb.min.x) / 2, 1e-9), hy = Math.max((bb.max.y - bb.min.y) / 2, 1e-9), hz = Math.max((bb.max.z - bb.min.z) / 2, 1e-9);
  const src = pos.array, cnt = new Uint32Array(NB), bid = new Uint32Array(n);
  for (let i = 0; i < n; i++) {
    const x = src[i * 3], y = src[i * 3 + 1], z = src[i * 3 + 2];
    const ux = (x - cx) / hx, uy = (y - cy) / hy, uz = (z - cz) / hz, ax = Math.abs(ux), ay = Math.abs(uy), az = Math.abs(uz);
    let id; // 主导轴定面（±x、±y、±z），另外两轴各分三格
    if (ax >= ay && ax >= az) id = (ux > 0 ? 1 : 0) * 9 + Math.min(2, (uy + 1) * 1.5 | 0) * 3 + Math.min(2, (uz + 1) * 1.5 | 0);
    else if (ay >= az) id = (uy > 0 ? 3 : 2) * 9 + Math.min(2, (uz + 1) * 1.5 | 0) * 3 + Math.min(2, (ux + 1) * 1.5 | 0);
    else id = (uz > 0 ? 5 : 4) * 9 + Math.min(2, (ux + 1) * 1.5 | 0) * 3 + Math.min(2, (uy + 1) * 1.5 | 0);
    bid[i] = id; cnt[id]++;
    const o = id * 6;
    if (x < box[o]) box[o] = x; if (y < box[o + 1]) box[o + 1] = y; if (z < box[o + 2]) box[o + 2] = z;
    if (x > box[o + 3]) box[o + 3] = x; if (y > box[o + 4]) box[o + 4] = y; if (z > box[o + 5]) box[o + 5] = z;
  }
  for (let k = 0; k < NB; k++) start[k + 1] = start[k] + cnt[k];
  const pts = new Float32Array(n * 3), cur = start.slice(0, NB);
  for (let i = 0; i < n; i++) { const o = cur[bid[i]]++ * 3; pts[o] = src[i * 3]; pts[o + 1] = src[i * 3 + 1]; pts[o + 2] = src[i * 3 + 2]; }
  const ids = [];
  for (let k = 0; k < NB; k++) if (cnt[k]) ids.push(k);
  return { box, start, ids: Uint16Array.from(ids), pts };
}

export class ClassPreview {
  constructor(canvas) {
    this.canvas = canvas;
    const r = this.r = new THREE.WebGLRenderer({ canvas, alpha: true, antialias: true });
    r.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    r.toneMapping = THREE.ACESFilmicToneMapping; // 与主渲染器一致
    r.clippingPlanes = [new THREE.Plane(new THREE.Vector3(0, 1, 0), 0)]; // 地面（y = 0）以下的部分不画：游戏里被地面挡住，震地、钻地时陷下去的那截在预览里也看不见
    this.scene = new THREE.Scene();
    this.cam = new THREE.PerspectiveCamera(FOV, 1, 0.1, 60);
    const sun = new THREE.DirectionalLight(0xfff2dc, 2.3); sun.position.set(2.5, 4.5, 3.5);
    const rim = new THREE.DirectionalLight(0x9fd0ff, 0.9); rim.position.set(-3, 2, -3);
    this.scene.add(new THREE.HemisphereLight(0xffffff, 0x50604c, 1.6), sun, rim);
    this.holder = new THREE.Group(); this.scene.add(this.holder);
    // 特效共用的一张柔光贴图（枪口火光、火花、拖尾、烟都是它）
    const cv = document.createElement('canvas'); cv.width = cv.height = 64;
    const g = cv.getContext('2d'), gr = g.createRadialGradient(32, 32, 0, 32, 32, 32);
    gr.addColorStop(0, 'rgba(255,255,255,1)'); gr.addColorStop(0.3, 'rgba(255,255,255,.8)'); gr.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = gr; g.fillRect(0, 0, 64, 64);
    this.glowTex = new THREE.CanvasTexture(cv);
    // 特效的对象池：粒子（加色 / 普通）、曳光线段、弹丸（按弹种）；播放时只复用，不新建
    this.pAdd = []; this.pNorm = []; this.tr = []; this.shots = []; this.pools = {}; this.orbs = [];
    this.fxN = 0; // 累计放出的特效数（测试用）
    this.quiet = false; // 量轮廓时为真：只摆姿势，不放特效
    this.rig = null; this.id = null; this.userYaw = 0; this.dist = 5; this.look = 1; this.cx = 0; this.cz = 0; this.w = 0; this.h = 0;
    this._box = new THREE.Box3(); this._sz = new THREE.Vector3();
    // 演示时间线：demo 为真时循环播放动作；拍参考图、拍模型四视图的脚本把它关掉，模型就站着不动
    this.demo = true; this.plan = []; this.seg = 0; this.segT = 0; this.ei = 0; this.act = ''; this.planT = 0;
    this.lift = 0; this.turn = 0; this.hopH = 0.2; this.pitch = 0; this.chargeAcc = 0; this.jetAcc = 0;
    // 预演记下的东西：每个部件按桶排好序的顶点（parts）、每一帧各可见部件的变换矩阵（mats，13 个数一组：部件号 + 矩阵）与那一帧的朝向（yaws）；fit() 用它们算相机距离
    this.parts = []; this.partOf = new Map(); this.mats = new Float32Array(0); this.fStart = new Uint32Array(1); this.yaws = new Float32Array(0);
    this.lim = null; this.needFit = false;
    // 着色器在加载阶段就编译好：弹丸（受光 / 不受光、带不带顶点色）、粒子、曳光各放一个样品，编译完就收走
    const warm = new THREE.Group(), wg = new THREE.SphereGeometry(0.01, 4, 3);
    wg.setAttribute('color', new THREE.BufferAttribute(new Float32Array(wg.attributes.position.count * 3).fill(1), 3));
    const wm = [
      new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.5 }),
      new THREE.MeshStandardMaterial({ color: 0xffffff, roughness: 0.5 }),
      new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
      new THREE.MeshBasicMaterial({ color: 0xffffff, toneMapped: false }),
    ];
    for (const m of wm) warm.add(new THREE.Mesh(wg, m));
    const orbWarm = makeOrbVisual(); // 老兵的光球 / 能量泡（壳的着色器与游戏里是同一个）
    orbWarm.u.uClipY.value = 0; // 预览里没有地面：泡在「地面」以下的那半截不画，和游戏里被地面挡住一样
    warm.add(orbWarm.shell, orbWarm.core, orbWarm.halo, orbWarm.rings);
    warm.add(new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, transparent: true, depthWrite: false, toneMapped: false })));
    this.scene.add(warm);
    r.compile(this.scene, this.cam);
    this.scene.remove(warm); wg.dispose(); for (const m of wm) m.dispose();
    // 预编译好的光球着色器程序留在缓存里（材质不销毁）：第一次放出光球时不用再编译
    this.scene.add(orbWarm.shell, orbWarm.core, orbWarm.halo, orbWarm.rings);
    this.orbs.push({ on: false, v: orbWarm });
    // 按住拖动可旋转
    let drag = null;
    canvas.addEventListener('pointerdown', (e) => { drag = e.clientX; try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ } });
    canvas.addEventListener('pointermove', (e) => { if (drag === null) return; this.userYaw += (e.clientX - drag) * 0.012; drag = e.clientX; this.needFit = true; });
    const end = () => { drag = null; };
    canvas.addEventListener('pointerup', end); canvas.addEventListener('pointercancel', end);
  }

  /** 切换到某个职业的模型 */
  show(id) {
    if (id === this.id) return;
    this.id = id;
    if (this.rig) { this.holder.remove(this.rig.root); this.rig.dispose(); }
    const rig = this.rig = buildRig(id);
    rig.pose();
    rig.root.rotation.y = 0; rig.root.position.set(0, 0, 0);
    this.holder.add(rig.root);
    rig.root.updateMatrixWorld(true);
    // 部件：每个网格的顶点按桶排好序（见 bucketPart），中途才显示出来的部件也在里面
    const skip = gasGroups(rig), parts = this.parts = [], partOf = this.partOf = new Map();
    const visit = (o) => {
      if (skip.includes(o)) return;
      const pos = o.isMesh && o.geometry ? o.geometry.getAttribute('position') : null;
      if (pos && pos.count) { partOf.set(o, parts.length); parts.push(bucketPart(o.geometry)); }
      for (const c of o.children) visit(c);
    };
    visit(rig.root);
    // 站姿下模型的实际范围（只算看得见的部件的顶点）：转动中心、跳跃高度都按它来
    const b = this._box.makeEmpty();
    const range = (o) => {
      if (!o.visible || skip.includes(o)) return;
      const pos = o.isMesh && o.geometry ? o.geometry.getAttribute('position') : null;
      if (pos && partOf.has(o)) {
        const e = o.matrixWorld.elements;
        for (let i = 0, l = pos.count; i < l; i++) {
          const x = pos.getX(i), y = pos.getY(i), z = pos.getZ(i);
          const wx = e[0] * x + e[4] * y + e[8] * z + e[12], wy = e[1] * x + e[5] * y + e[9] * z + e[13], wz = e[2] * x + e[6] * y + e[10] * z + e[14];
          if (wx < b.min.x) b.min.x = wx; if (wy < b.min.y) b.min.y = wy; if (wz < b.min.z) b.min.z = wz;
          if (wx > b.max.x) b.max.x = wx; if (wy > b.max.y) b.max.y = wy; if (wz > b.max.z) b.max.z = wz;
        }
      }
      for (const c of o.children) range(c);
    };
    range(rig.root);
    b.getSize(this._sz);
    this.cx = (b.min.x + b.max.x) * 0.5; this.cz = (b.min.z + b.max.z) * 0.5; // 绕站姿包围盒的水平中心转，模型不会偏向一边
    this.hopH = this._sz.y * 0.11;
    // 画布尺寸可能已经变了（比如脚本把画布挪出来放大）：量轮廓前先对齐宽高比
    const w = this.canvas.clientWidth, h = this.canvas.clientHeight;
    if (w && h) { this.cam.aspect = w / h; this.cam.updateProjectionMatrix(); }
    this.plan = buildPlan(id);
    this.measure();
    this.rewind();
    this.fit();
  }

  /** 回到时间线开头：模型也摆回初始站姿 */
  rewind() {
    this.seg = 0; this.segT = 0; this.ei = 0; this.planT = 0; this.userYaw = 0;
    this.clearFx();
    this.begin(this.plan[0]);
    this.rig.pose();
  }

  /**
   * 预演一遍时间线，记下每个姿势下各可见部件的变换矩阵（相对转动中心、含离地高度）和那一帧的朝向。fit() 据此算相机距离。
   * 演示关掉时模型只是站着，就只量站姿，把摆动范围里的朝向扫一遍。预演时不放特效（它们不参与取景）。
   */
  measure() {
    const r = this.rig, dt = 1 / 12, skip = gasGroups(r), partOf = this.partOf, mats = [], fStart = [], yaws = [];
    const snap = (a) => {
      r.root.rotation.y = 0; r.root.position.set(-this.cx, this.lift, -this.cz);
      r.root.updateMatrixWorld(true);
      fStart.push(mats.length / 13); yaws.push(a);
      const visit = (o) => {
        if (!o.visible || skip.includes(o)) return;
        const pi = partOf.get(o);
        if (pi !== undefined) { const e = o.matrixWorld.elements; mats.push(pi, e[0], e[1], e[2], e[4], e[5], e[6], e[8], e[9], e[10], e[12], e[13], e[14]); }
        for (const c of o.children) visit(c);
      };
      visit(r.root);
    };
    this.quiet = true;
    if (!this.demo) {
      this.lift = 0; this.turn = 0;
      r.pose();
      for (let k = 0; k <= 8; k++) snap(0.5 - SWAY + 2 * SWAY * k / 8);
    } else {
      this.seg = 0; this.segT = 0; this.ei = 0; this.planT = 0;
      this.begin(this.plan[0]);
      r.pose();
      let fine = 0; // 事件刚过后的几帧加密取样
      for (let t = 0, total = this.plan.reduce((a, s) => a + s.dur, 0); t < total + 0.2;) {
        const s = this.plan[this.seg], ev = s.events;
        const gap = Math.min(ev && this.ei < ev.length ? ev[this.ei][0] - this.segT : Infinity, s.dur - this.segT); // 离下一个定时事件或这一段结束还有多久
        let step = dt;
        if (gap < dt) { // 先走到它跟前，再迈一小步跨过去：出膛后坐这类瞬间到顶的姿势才量得到
          if (gap > 1e-6) { this.play(gap - 1e-6, t); t += gap - 1e-6; }
          step = 1 / 120 + 1e-6; fine = 4;
        } else if (fine) { step = 1 / 24; fine--; } // 起手动作（提身子、举臂）在这之后的几帧里到顶
        this.play(step, t); t += step;
        snap(0.5 + Math.sin(this.planT * SWAY_T) * SWAY + this.turn);
      }
    }
    this.quiet = false;
    fStart.push(mats.length / 13);
    this.mats = Float32Array.from(mats); this.fStart = Uint32Array.from(fStart); this.yaws = Float32Array.from(yaws);
  }

  /** 小鬼背包上的两束气流（量轮廓时不算的那两束） */
  gasGroups() { return gasGroups(this.rig); }

  /** 进入时间线的一段：清掉上一段留下的状态，再跑这一段的起手 */
  begin(s) {
    const r = this.rig;
    this.lift = 0; this.turn = 0; this.chargeAcc = 0; this.jetAcc = 0;
    r.armLShield = 0; r.rocketLoaded = true;
    this.act = s.name;
    if (s.start) s.start(r, this);
  }

  /** 推进演示时间线一帧：跑完一段就进入下一段，最后一段后面接回第一段 */
  play(dt, time) {
    const plan = this.plan, r = this.rig;
    this.planT += dt; this.segT += dt;
    let s = plan[this.seg];
    while (this.segT >= s.dur) {
      this.segT -= s.dur;
      this.seg = (this.seg + 1) % plan.length;
      this.ei = 0;
      s = plan[this.seg];
      this.begin(s);
    }
    const ev = s.events;
    if (ev) while (this.ei < ev.length && ev[this.ei][0] <= this.segT) ev[this.ei++][1](r, this);
    if (s.tick) s.tick(this.segT, dt, r, this);
    const st = { ...idle(time), ...s.state(this.segT) };
    this.pitch = st.pitch || 0; // 弹丸的出膛方向按这个俯仰角抬
    r.spin = st.rev !== undefined ? st.rev : Math.max(0, r.spin - dt / plan.spinDown);
    r.update(dt, st);
  }

  // ---------- 武器特效 ----------

  /** 瞄准方向：模型朝前（+Z）按当前俯仰角抬起 */
  forward(out) { const yaw = this.rig.root.rotation.y, cp = Math.cos(this.pitch); return out.set(Math.sin(yaw) * cp, Math.sin(this.pitch), Math.cos(yaw) * cp); }

  /** p 点离画面边缘还有多少米：半径这么大的光晕放在这里不会被画布边缘切掉（四个极限方向见 fit） */
  roomAt(p) {
    const l = this.lim;
    if (!l) return 1e9;
    const y = p.y - this.look;
    return Math.min(
      (this.dist - l.kR * (l.hx * p.x + TILT_S * y + TILT_C * p.z)) / l.nR,
      (this.dist - l.kR * (-l.hx * p.x + TILT_S * y + TILT_C * p.z)) / l.nR,
      (this.dist - l.kU * (l.A * y + l.C * p.z)) / l.nU,
      (this.dist - l.kD * (-l.A * y + l.B * p.z)) / l.nD);
  }

  /** 粒子：加色（add）与普通（norm）两池，共用一张柔光贴图；用完即隐藏，不销毁 */
  p(o) {
    if (this.quiet) return;
    const pool = o.add ? this.pAdd : this.pNorm;
    let q = null;
    for (let i = 0; i < pool.length; i++) if (!pool[i].on) { q = pool[i]; break; }
    if (!q) {
      if (pool.length >= 240) return;
      const s = new THREE.Sprite(new THREE.SpriteMaterial({ map: this.glowTex, transparent: true, depthWrite: false, depthTest: !o.add, toneMapped: false, blending: o.add ? THREE.AdditiveBlending : THREE.NormalBlending }));
      s.visible = false; this.scene.add(s);
      q = { s, on: false, t: 0, life: 1, vx: 0, vy: 0, vz: 0, s0: 1, s1: 0, a: 1, grav: 0, drag: 0 };
      pool.push(q);
    }
    const c = o.c0;
    q.s.material.depthTest = o.behind || !o.add; // behind：画在模型后面（中心被弹丸本体挡住），只露出一圈光边
    q.on = true; q.t = 0; q.life = o.life; q.vx = o.vx || 0; q.vy = o.vy || 0; q.vz = o.vz || 0; q.s0 = o.s0; q.s1 = o.s1 === undefined ? 0 : o.s1; q.a = c[3] === undefined ? 1 : c[3]; q.grav = o.grav || 0; q.drag = o.drag || 0;
    q.s.material.color.setRGB(c[0], c[1], c[2]); q.s.material.opacity = q.a;
    q.s.position.set(o.x, o.y, o.z); q.s.scale.setScalar(q.s0); q.s.visible = true;
    this.fxN++;
  }

  /** 向四周喷发 n 个粒子（照游戏里 fx.burst 的做法） */
  burst(x, y, z, n, o) {
    for (let i = 0; i < n; i++) {
      randUnit(_u);
      if (o.up) _u.y = Math.abs(_u.y) * o.up + 0.15;
      if (o.dir) _u.multiplyScalar(0.5).add(_t.set(o.dir[0], o.dir[1], o.dir[2])).normalize();
      const s = rand(o.speed[0], o.speed[1]);
      this.p({ add: o.add, x, y, z, vx: _u.x * s, vy: _u.y * s, vz: _u.z * s, life: rand(o.life[0], o.life[1]), s0: rand(o.size[0], o.size[1]), s1: o.s1 === undefined ? 0 : o.s1, c0: o.c0, grav: o.grav || 0, drag: o.drag || 0 });
    }
  }

  /** 曳光 / 光束的一段：solid 为 0 是加色硬边，> 0 是实体光束（数值是不透明度；先保持不透明，最后再淡出，不会变成一条暗色的半透明带） */
  tracer(a, b, hex, w, life, solid = 0) {
    if (this.quiet) return;
    const pool = this.tr;
    let q = null;
    for (let i = 0; i < pool.length; i++) if (!pool[i].on) { q = pool[i]; break; }
    if (!q) {
      if (pool.length >= 48) return;
      const mesh = new THREE.Mesh(TRACER_GEO, new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false, depthTest: false, toneMapped: false }));
      mesh.visible = false; this.scene.add(mesh);
      q = { mesh, on: false, t: 0, life: 1, a: 1, solid: false };
      pool.push(q);
    }
    const m = q.mesh.material;
    q.on = true; q.t = 0; q.life = life; q.a = solid > 0 ? solid : 1; q.solid = solid > 0;
    m.color.set(hex); m.opacity = q.a; m.blending = solid > 0 ? THREE.NormalBlending : THREE.AdditiveBlending;
    _r.subVectors(b, a);
    const len = _r.length() || 1e-6;
    q.mesh.position.copy(a); q.mesh.quaternion.setFromUnitVectors(Z, _r.divideScalar(len)); q.mesh.scale.set(w, w, len); q.mesh.visible = true;
    this.fxN++;
  }

  /** 枪口火光：核心一团光晕 + 四粒朝前喷的火花（照游戏里 fx.muzzle 的做法）；光晕离画面边缘太近时缩小（最多缩到一半） */
  flash(pos, dir, hex = 0xffffff, size = 1) {
    if (this.quiet) return;
    const rad = (0.2 + 0.16 * size) * rand(0.85, 1.15), s = 2 * rad * clamp(this.roomAt(pos) / rad, 0.5, 1), c = C(hex, 1);
    this.p({ add: true, x: pos.x, y: pos.y, z: pos.z, life: 0.07, s0: s, s1: s * 0.45, c0: [lerp(c[0], 1, 0.35), lerp(c[1], 1, 0.35), lerp(c[2], 1, 0.35), 1] });
    for (let i = 0; i < 4; i++) {
      _t.copy(dir).addScaledVector(randUnit(_u), 0.35).normalize();
      const v = rand(4, 9) * Math.sqrt(size);
      this.p({ add: true, x: pos.x, y: pos.y, z: pos.z, vx: _t.x * v, vy: _t.y * v, vz: _t.z * v, life: rand(0.05, 0.11), s0: Math.min(0.45 * size, 0.9), s1: 0.05, c0: c });
    }
  }

  /** 放出一枚弹丸：kind 是 projectiles.js 里的弹种（模型、配色、翻滚都照游戏里的来）；o.speed 是预览里的显示速度，o.real 是游戏里的真实弹速（算拉伸用） */
  launch(kind, pos, dir, o = {}) {
    if (this.quiet) return;
    let pool = this.pools[kind];
    if (!pool) {
      const def = KINDS[kind];
      if (!def) return;
      const vc = !!def.make;
      const geo = def.make ? def.make() : def.h ? new THREE.ConeGeometry(def.r, def.h, 5).rotateX(Math.PI / 2) : new THREE.SphereGeometry(def.r, 10, 8);
      if (def.sx) geo.scale(def.sx, def.sy || 1, def.sz || 1);
      const mat = def.lit
        ? new THREE.MeshStandardMaterial({ color: vc ? 0xffffff : def.color, vertexColors: vc, emissive: def.color, emissiveIntensity: def.glow === undefined ? (vc ? 0.3 : 0.5) : def.glow, roughness: 0.5 })
        : new THREE.MeshBasicMaterial({ color: vc ? 0xffffff : def.color, vertexColors: vc, toneMapped: false });
      if (def.rim) mat.color.setScalar(0.1); // 奇点弹：漆黑的球核（外圈的紫光另用粒子带出）
      pool = this.pools[kind] = { def, geo, mat, free: [] };
    }
    const def = pool.def, speed = o.speed || SHOW_SPEED;
    const mesh = pool.free.pop() || new THREE.Mesh(pool.geo, pool.mat);
    if (!mesh.parent) this.scene.add(mesh);
    if (def.haloPreview && !mesh.userData.halo) { // 光晕是拉长的几何体的弹种（阳光弹）：把同一份光晕挂成子网格，和游戏里的画法一致
      pool.haloGeo = pool.haloGeo || def.halo();
      pool.haloMat = pool.haloMat || glowMaterial();
      mesh.userData.halo = new THREE.Mesh(pool.haloGeo, pool.haloMat);
      mesh.add(mesh.userData.halo);
    }
    mesh.visible = true;
    this.shots.push({ mesh, pool, x: pos.x, y: pos.y, z: pos.z, vx: dir.x * speed, vy: dir.y * speed, vz: dir.z * speed, g: o.gravity || 0, age: 0, life: o.life || 1.5, stretch: 1 + (o.real || speed) * (def.stretch || 0), trail: o.trail || 0, smoke: o.smoke || 0, smokeFrom: o.smokeFrom || 0, gap: Math.max(0.2, def.r * 1.3), last: 0, smk: 0, travel: 0 });
    this.fxN++;
  }

  /** 抛物线投掷：从 from 沿抛物线飞到 to，飞行 t 秒（照游戏里 abilities.js 的 lob） */
  lob(kind, from, to, t, o = {}) {
    const dx = to.x - from.x, dy = to.y - from.y, dz = to.z - from.z, vx = dx / t, vz = dz / t, vy = dy / t + 0.5 * G * t, s = Math.hypot(vx, vy, vz);
    this.launch(kind, from, _d.set(vx / s, vy / s, vz / s), { ...o, speed: s, gravity: G, life: t + 0.25 });
  }

  /** 投掷物（樱桃炸弹、花盆、奇点弹、小玉米炮……）：从 node（默认主枪口；up / side 是再往上抬、往模型右手边挪多少米）抛出，落在前方 dist 米处，飞行 t 秒 */
  toss(kind, o = {}, node = null, dist = 3.2, t = 0.6, up = 0, side = 0) {
    if (this.quiet) return;
    const r = this.rig, yaw = r.root.rotation.y;
    (node || r.muzzle).getWorldPosition(_v);
    _v.y += up; _v.x += Math.cos(yaw) * side; _v.z -= Math.sin(yaw) * side;
    this.lob(kind, _v, _w.set(Math.sin(yaw) * dist, 0.05, Math.cos(yaw) * dist), t, o);
  }

  /**
   * 老兵「震荡光球」的预览：一颗小光球从枪口平射出去，飞到前方 ORB_DIST 米处先向内坍缩（ORB_COLLAPSE 秒），再扩张成能量泡，涨满后「啪」地散掉。
   * 壳的着色器与游戏里是同一个（orb.js 的 makeOrbVisual）；面板里放不下游戏里半径 5.2 米的泡，这里缩小到 ORB_R。
   */
  orb() {
    if (this.quiet) return;
    let o = this.orbs.find((q) => !q.on);
    if (!o) {
      if (this.orbs.length >= 3) return;
      o = { on: false, v: makeOrbVisual() };
      o.v.u.uClipY.value = 0; // 预览里没有地面：泡在「地面」以下的那半截不画，和游戏里被地面挡住一样
      this.scene.add(o.v.shell, o.v.core, o.v.halo, o.v.rings);
      this.orbs.push(o);
    }
    const yaw = this.rig.root.rotation.y;
    this.rig.muzzle.getWorldPosition(_v);
    o.on = true; o.state = 'fly'; o.t = 0; o.k = 0; o.emit = 0; o.r = ORB_R0;
    o.sx = _v.x; o.sy = _v.y; o.sz = _v.z; o.ex = Math.sin(yaw) * ORB_DIST; o.ey = 0.6; o.ez = Math.cos(yaw) * ORB_DIST;
    o.x = o.sx; o.y = o.sy; o.z = o.sz;
    o.spin = Math.random() * TAU; o.v.u.uSeed.value = Math.random() * 20; o.v.u.uGrow.value = 0; o.v.u.uFade.value = 1; o.v.u.uBreak.value = 0; o.v.u.uCollapse.value = 0; o.v.u.uSpin.value = o.spin;
    o.v.shell.visible = true;
    this.placeOrb(o);
    this.fxN++;
  }

  /** 把光球 / 能量泡摆到 o 的位置：壳按半径缩放；白色球核在光球和坍缩阶段都看得见（坍缩时跟着壳一起缩，但不小于 0.03 米），泡一大就隐去；外圈还有一团蓝紫柔光 */
  placeOrb(o) {
    const v = o.v, h = v.halo, ck = o.state === 'fly' || o.state === 'collapse' ? 1 : Math.max(0, 1 - o.k * 2.4);
    v.shell.position.set(o.x, o.y, o.z); v.shell.scale.setScalar(o.r);
    v.core.visible = ck > 0.02; v.core.position.set(o.x, o.y, o.z); v.core.scale.setScalar(Math.max(0.001, Math.max(0.03, o.r * 0.5) * ck));
    h.position.set(o.x, o.y, o.z);
    if (o.state === 'fly') { h.visible = true; h.scale.setScalar(0.9); h.material.opacity = 0.4; }
    else if (o.state === 'collapse') { const k = Math.min(1, o.t / ORB_COLLAPSE); h.visible = true; h.scale.setScalar(0.9 - 0.5 * k); h.material.opacity = 0.4 + 0.5 * k; }
    else if (o.state === 'grow' && o.t < ORB_GROW * 0.4) { h.visible = true; h.scale.setScalar(0.4 + o.r * 1.1); h.material.opacity = 0.9 * (1 - o.t / (ORB_GROW * 0.4)); }
    else h.visible = false;
    // 陀螺仪细环：只在光球阶段有；坍缩时越收越紧，炸开的一瞬甩开、淡出（预览里没有地面：环在「地面」以下的部分不画）
    const col = o.state === 'collapse', gro = o.state === 'grow';
    placeRings(v, o, col ? Math.min(1, o.t / ORB_COLLAPSE) : 0, gro ? o.t / 0.2 : o.state === 'fly' || col ? 0 : 2, 0.04, 3, o.state === 'fly' ? -1e9 : 0);
  }
  /** 技能里的枪口火光：node 默认是主枪口，up 是再往上抬多少米，side 是往模型右手边挪多少米 */
  shoot(color, size = 1, node = null, up = 0, side = 0) {
    if (this.quiet) return;
    const r = this.rig, yaw = r.root.rotation.y;
    (node || r.muzzle).getWorldPosition(_v);
    _v.y += up; _v.x += Math.cos(yaw) * side; _v.z -= Math.sin(yaw) * side;
    this.flash(_v, this.forward(_t), color, size);
  }

  /** 开一枪：后坐、枪口火光、弹丸（双持武器两把枪各一发）、曳光 */
  fire(w, k = 1) {
    const r = this.rig;
    r.kick((w.recoil || 0.5) * k);
    if (this.quiet) return;
    const dir = this.forward(_d), def = KINDS[w.kind];
    const nodes = w.dual && r.muzzle2 ? [r.muzzle, r.muzzle2] : [r.muzzle];
    for (const n of nodes) {
      n.getWorldPosition(_v);
      this.flash(_v, dir, w.color, w.flash || 1);
      this.launch(w.kind, _v, dir, { speed: SHOW_SPEED, real: w.speed, gravity: w.gravity, trail: w.trail });
      if (w.streak && def) { // 曳光：从枪口沿弹道拉出一道逐渐淡出的亮线（仙人掌狙击是带白热内芯的红色激光）
        _w.copy(_v).addScaledVector(dir, 40);
        const laser = w.coreW > 0;
        this.tracer(_v, _w, w.streakColor || def.color, laser ? 0.14 : Math.max(w.streakW, 0.04), laser ? 0.4 : 0.12, laser ? 0.9 : 0);
        if (laser) this.tracer(_v, _w, w.coreColor || 0xffffff, 0.045, 0.14);
      }
    }
  }

  /** 持续光束（香橼的橙色激光）：外层橙色光束 + 亮黄内芯 + 枪口光球，每帧画一次 */
  beam(w, dt) {
    const r = this.rig;
    r.kick(dt * 2.5);
    if (this.quiet) return;
    r.muzzle.getWorldPosition(_v);
    const dir = this.forward(_d);
    _w.copy(_v).addScaledVector(dir, 30);
    const life = clamp(dt * 1.6, 0.05, 0.2); // 帧率低时多留一会儿，光束不会断断续续
    this.tracer(_v, _w, w.color, 0.16, life);
    this.tracer(_v, _w, 0xfff1c0, 0.06, life);
    this.p({ add: true, x: _v.x, y: _v.y, z: _v.z, life: 0.06, s0: 0.6, s1: 0.25, c0: C(w.color, 0.9) });
  }

  /** 旋转扫射的一发：枪口刚换到这一侧，顺着这一侧手臂的指向（压成水平、带一点散布）放出一粒脉冲弹 */
  spinFire(w) {
    const r = this.rig;
    r.kick(w.recoil || 0.3);
    if (this.quiet) return;
    r.muzzle.getWorldPosition(_v); r.muzzle.getWorldDirection(_d);
    const l = Math.hypot(_d.x, _d.z) || 1;
    _d.set(_d.x / l + rand(-0.03, 0.03), rand(-0.012, 0.012), _d.z / l + rand(-0.03, 0.03)).normalize();
    this.flash(_v, _d, w.color, w.flash || 1);
    this.launch(w.kind, _v, _d, { speed: SHOW_SPEED, real: w.speed });
  }

  /** 大件弹丸（玉米棒）：从主枪口沿瞄准方向平射出去 */
  fireBig(kind, o = {}) {
    if (this.quiet) return;
    this.rig.muzzle.getWorldPosition(_v);
    this.launch(kind, _v, this.forward(_d), { speed: SHOW_BIG, real: 60, ...o });
  }

  /** 火箭筒出膛：火箭从筒口平射出去（带尾烟），筒尾向后喷出一团燃气 */
  rocket() {
    if (this.quiet) return;
    const r = this.rig;
    r.rocketMuzzle.getWorldPosition(_v); this.forward(_d);
    this.launch('rocket', _v, _d, { speed: SHOW_BIG, real: 40, trail: 0xffa040, smoke: 1, smokeFrom: 0.85 });
    if (!r.rocketRear) return;
    r.rocketRear.getWorldPosition(_w);
    this.burst(_w.x, _w.y, _w.z, 10, { dir: [-_d.x, -_d.y, -_d.z], speed: [3, 9], life: [0.25, 0.5], size: [0.25, 0.5], c0: [0.86, 0.84, 0.8, 0.55], drag: 2.5 });
  }

  /** 定点炮击的预览：一圈炮口焰，像船舷一侧同时开火 */
  broadside() {
    if (this.quiet) return;
    const yaw = this.rig.root.rotation.y;
    for (let i = 0; i < 6; i++) {
      const a = (i / 5 - 0.5) * 2.4 + rand(-0.1, 0.1), dx = Math.sin(yaw + a), dz = Math.cos(yaw + a);
      this.flash(_v.set(dx * 1.1, this.lift + 1.5, dz * 1.1), _t.set(dx, 0.35, dz).normalize(), 0xffc060, 2);
    }
  }

  /** 加农炮蓄力：金色光点向枪口汇聚，越接近出膛越密、越亮 */
  charge(dt, k, hex) {
    if (this.quiet) return;
    this.rig.muzzle.getWorldPosition(_v);
    this.chargeAcc += dt * (12 + 34 * k);
    while (this.chargeAcc >= 1) {
      this.chargeAcc -= 1;
      randUnit(_u).multiplyScalar(0.75);
      this.p({ add: true, x: _v.x + _u.x, y: _v.y + _u.y, z: _v.z + _u.z, vx: -_u.x / 0.15, vy: -_u.y / 0.15, vz: -_u.z / 0.15, life: 0.15, s0: 0.12, s1: 0.03, c0: C(hex, 0.7) });
    }
    this.p({ add: true, x: _v.x, y: _v.y, z: _v.z, life: 0.05, s0: 0.18 + 0.26 * k, s1: 0.08, c0: C(hex, 0.24 + 0.26 * k) });
  }

  /** 火箭跳推进：每 0.07 秒从脚下向下喷出一粒玉米粒 */
  rocketJet(dt) {
    if (this.quiet) return;
    this.jetAcc += dt;
    while (this.jetAcc >= 0.07) {
      this.jetAcc -= 0.07;
      randUnit(_u).multiplyScalar(0.3); _u.y = -1; _u.normalize(); // 朝下的锥形
      const x = rand(-0.25, 0.25), z = rand(-0.25, 0.25), y = this.lift + 0.2;
      this.launch('kernel', _t.set(x, y, z), _u, { speed: 10, real: 24, gravity: 12, life: 0.8 });
      for (let i = 0; i < 2; i++) this.p({ add: true, x, y: y - 0.1, z, vx: _u.x * 6, vy: -rand(5, 9), vz: _u.z * 6, life: rand(0.1, 0.2), s0: rand(0.35, 0.6), s1: 0.05, c0: [1, 0.86, 0.35, 0.85] });
    }
  }

  /** 推进所有特效一帧 */
  stepFx(dt) {
    for (let i = this.orbs.length - 1; i >= 0; i--) {
      const o = this.orbs[i];
      if (!o.on) continue;
      const u = o.v.u;
      o.t += dt; u.uTime.value += dt; o.spin += dt * (1.7 + (o.state === 'collapse' ? 16 * Math.pow(Math.min(1, o.t / ORB_COLLAPSE), 2) : 0)); u.uSpin.value = o.spin; // 坍缩时越转越快
      if (o.state === 'fly') {
        const k = Math.min(1, o.t / ORB_FLY);
        o.x = lerp(o.sx, o.ex, k); o.y = lerp(o.sy, o.ey, k); o.z = lerp(o.sz, o.ez, k);
        this.p({ add: true, x: o.x, y: o.y, z: o.z, life: 0.2, s0: 0.5, s1: 0.05, c0: [0.6, 0.78, 1, 0.7] }); // 飞行拖尾：一团渐隐的柔光
        if (k >= 1) { o.state = 'collapse'; o.t = 0; }
      } else if (o.state === 'collapse') {
        // 坍缩：开头先微微鼓一下（蓄力），再越缩越快；四周的光点被吸向中心
        const k = Math.min(1, o.t / ORB_COLLAPSE);
        const swell = k < 0.14 ? Math.sin(Math.PI * k / 0.14) * 0.14 : 0;
        const e = Math.max(0, (k - 0.14) / 0.86), ee = Math.pow(e, 2.3);
        o.r = ORB_R0 * (1 + swell) * (1 - ee) + 0.04 * ee; o.k = 0;
        u.uGrow.value = 0; u.uFade.value = 1; u.uBreak.value = 0; u.uCollapse.value = Math.min(1, k * 1.1);
        o.emit += dt * (26 + 44 * k);
        while (o.emit >= 1) {
          o.emit -= 1;
          const a = rand(TAU), el = Math.asin(rand(-0.25, 1)), c = Math.cos(el), dx = Math.cos(a) * c, dy = Math.sin(el), dz = Math.sin(a) * c;
          const d0 = rand(0.5, 1.1) * (1 - 0.4 * k), life = rand(0.16, 0.3), sp = d0 / life;
          this.p({ add: true, x: o.x + dx * d0, y: o.y + dy * d0, z: o.z + dz * d0, vx: -dx * sp, vy: -dy * sp, vz: -dz * sp, life, s0: rand(0.05, 0.1), s1: 0.02, c0: [0.6, 0.78, 1, 0.95] });
        }
        if (k >= 1) { // 坍缩到头：泡心一闪 + 一团蓝白光，然后炸开
          o.state = 'grow'; o.t = 0;
          this.p({ add: true, x: o.x, y: o.y, z: o.z, life: 0.3, s0: 0.5, s1: 1.6, c0: [0.82, 0.92, 1, 0.9] });
          this.p({ add: true, x: o.x, y: o.y, z: o.z, life: 0.5, s0: 1.5, s1: 0.4, c0: [0.5, 0.7, 1, 0.85] });
        }
      } else {
        const k = o.state === 'grow' ? Math.min(1, o.t / ORB_GROW) : 1;
        o.k = k; o.r = o.state === 'fade' ? ORB_R : 0.04 + (ORB_R - 0.04) * orbEase(k); u.uCollapse.value = 0;
        if (o.state === 'grow') {
          o.emit += dt * 64; // 从泡壁甩出去的细碎光点
          while (o.emit >= 1) {
            o.emit -= 1;
            const a = rand(TAU), e = Math.asin(rand(-0.3, 1)), c = Math.cos(e), s = rand(1.5, 4);
            this.p({ add: true, x: o.x + Math.cos(a) * c * o.r, y: o.y + Math.sin(e) * o.r, z: o.z + Math.sin(a) * c * o.r, vx: Math.cos(a) * c * s, vy: Math.sin(e) * s + 0.5, vz: Math.sin(a) * c * s, life: rand(0.25, 0.5), s0: rand(0.1, 0.22), s1: 0.03, drag: 2.5, c0: Math.random() < 0.5 ? [0.85, 0.93, 1, 0.9] : [0.4, 0.62, 1, 0.85] });
          }
          if (k >= 1) { o.state = 'hold'; o.t = 0; }
        } else if (o.state === 'hold') {
          if (o.t >= ORB_HOLD) { // 涨满、停留片刻后「啪」地散掉
            o.state = 'fade'; o.t = 0;
            this.flash(_v.set(o.x, o.y, o.z), this.forward(_t), 0xcfe2ff, 2);
            this.burst(o.x, o.y, o.z, 24, { speed: [2, 6], up: 2, life: [0.3, 0.6], size: [0.12, 0.3], c0: [0.78, 0.88, 1, 0.9], add: true, drag: 2.2 });
          }
        } else if (o.t >= ORB_FADE) { o.on = false; o.v.shell.visible = o.v.core.visible = o.v.rings.visible = false; continue; }
        u.uGrow.value = k;
        u.uFade.value = o.state === 'grow' ? Math.min(1, 0.35 + o.t / 0.06) : 1;
        u.uBreak.value = orbBreak(o.state, o.t, k, ORB_GROW, ORB_HOLD, ORB_FADE);
      }
      this.placeOrb(o);
    }
    const shots = this.shots, far = this.dist + 4;
    for (let i = shots.length - 1; i >= 0; i--) {
      const p = shots[i], def = p.pool.def;
      p.age += dt; p.vy -= p.g * dt;
      const px = p.x, py = p.y, pz = p.z;
      p.x += p.vx * dt; p.y += p.vy * dt; p.z += p.vz * dt;
      const len = Math.hypot(p.x - px, p.y - py, p.z - pz), sp = Math.hypot(p.vx, p.vy, p.vz) || 1;
      _d.set(p.vx / sp, p.vy / sp, p.vz / sp);
      _q.setFromUnitVectors(Z, _d);
      if (def.spin) _q.multiply(_q2.setFromAxisAngle(X, p.age * def.spin)); // 橄榄球、玉米棒：边飞边翻滚
      const sk = def.haloPreview ? SUN_SCALE : 1; // 阳光弹在面板里缩小（见 SUN_SCALE），其余弹种按真实大小
      p.mesh.position.set(p.x, p.y, p.z); p.mesh.quaternion.copy(_q); p.mesh.scale.set(sk, sk, sk * p.stretch);
      p.travel += len; p.last += len; p.smk += len;
      if (p.trail && p.last >= p.gap) { // 拖尾：沿飞行路径留一串逐渐淡出的亮斑
        p.last = 0;
        this.p({ add: true, behind: !!def.rim, x: p.x, y: p.y, z: p.z, life: def.trailLife || 0.2, s0: def.r * 2.6 + 0.1, s1: 0.02, c0: C(p.trail, 0.65) });
      }
      if (p.smoke && p.travel > p.smokeFrom && p.smk >= (def.smokeGap || 0.5)) { // 尾烟：按飞过的距离均匀布烟，逐渐变大、变淡
        p.smk = 0;
        const size = def.smokeSize || 1, back = def.smokeBack || 0.36;
        this.p({ add: false, x: p.x - _d.x * back, y: p.y - _d.y * back, z: p.z - _d.z * back, vx: rand(-0.5, 0.5), vy: rand(0.1, 0.7), vz: rand(-0.5, 0.5), life: rand(0.65, 0.9), s0: 0.26 * size, s1: 0.85 * size, c0: def.smokeColor || [0.8, 0.78, 0.74, 0.5], drag: 1.2 });
      }
      if (def.rim || (def.halo && !def.haloPreview)) this.p({ add: true, behind: !!def.rim, x: p.x, y: p.y, z: p.z, life: 0.05, s0: def.halo ? 0.36 : 0.8, s1: 0.12, c0: C(def.halo ? 0x2a8cff : 0x8a4dff, 0.7) }); // 脉冲弹的柔光、奇点弹外圈的紫光（奇点弹的光晕和拖尾都画在球核后面，漆黑的球核才露得出来）
      if (p.age >= p.life || p.y < -0.2 || p.x * p.x + p.z * p.z > far * far) { p.mesh.visible = false; p.pool.free.push(p.mesh); shots.splice(i, 1); }
    }
    for (const pool of [this.pAdd, this.pNorm]) {
      for (let i = 0; i < pool.length; i++) {
        const q = pool[i];
        if (!q.on) continue;
        q.t += dt;
        if (q.t >= q.life) { q.on = false; q.s.visible = false; continue; }
        const k = q.t / q.life, d = Math.max(0, 1 - q.drag * dt);
        q.vx *= d; q.vy = q.vy * d - q.grav * dt; q.vz *= d;
        q.s.position.x += q.vx * dt; q.s.position.y += q.vy * dt; q.s.position.z += q.vz * dt;
        q.s.scale.setScalar(lerp(q.s0, q.s1, k)); q.s.material.opacity = q.a * (1 - k);
      }
    }
    const tr = this.tr;
    for (let i = 0; i < tr.length; i++) {
      const q = tr[i];
      if (!q.on) continue;
      q.t += dt;
      if (q.t >= q.life) { q.on = false; q.mesh.visible = false; } else { const k = q.t / q.life; q.mesh.material.opacity = q.a * (q.solid ? (k < 0.55 ? 1 : 1 - (k - 0.55) / 0.45) : 1 - k); }
    }
  }

  /** 清掉所有特效（回到时间线开头、切换职业时） */
  clearFx() {
    for (const p of this.shots) { p.mesh.visible = false; p.pool.free.push(p.mesh); }
    for (const o of this.orbs) { o.on = false; o.v.shell.visible = o.v.core.visible = o.v.halo.visible = o.v.rings.visible = false; }
    this.shots.length = 0;
    for (const pool of [this.pAdd, this.pNorm]) for (const q of pool) { q.on = false; q.s.visible = false; }
    for (const q of this.tr) { q.on = false; q.mesh.visible = false; }
  }

  /**
   * 按当前画布宽高比算相机距离：整条时间线上每个姿势的所有顶点（加上用户拖动的转角）都要落在画面里，四周留 6% 的边。
   * 注视点高度跟着距离走（look = KAPPA × dist），脚底因此固定落在面板底光的位置。
   * 顶点投影到画面右、左、上、下四个极限方向上都不能超过距离：先按桶的包围盒估每一帧的上界，再从最吃距离的帧开始、
   * 从最吃距离的部件和桶开始逐顶点细算，上界不超过当前距离的帧、部件、桶直接跳过。结果是精确的（不会低估），又不用每帧遍历所有顶点。
   */
  fit() {
    const th = TV * this.cam.aspect, m = MARGIN, parts = this.parts, mats = this.mats, fStart = this.fStart, yaws = this.yaws, F = yaws.length;
    // 四个极限方向（相机坐标系：x 朝画面右、y 朝上、z 朝镜头），已除以各自的系数：距离 ≥ 方向 · 点
    const hx = 1 / (m * th), A = TILT_C / (m * TV) + TILT_S, B = TILT_C + TILT_S / (m * TV), C = TILT_C - TILT_S / (m * TV);
    const kR = 1 / (TILT_LEN + KAPPA * TILT_S), kU = 1 / (TILT_LEN + KAPPA * A), kD = 1 / (TILT_LEN - KAPPA * A);
    const PX = [hx, -hx, 0, 0], PY = [TILT_S, TILT_S, A, -A], PZ = [TILT_C, TILT_C, C, B], KK = [kR, kR, kU, kD], zk = B * kD;
    this.lim = { hx, A, B, C, kR, kU, kD, nR: Math.hypot(hx, TILT_S, TILT_C) * kR, nU: Math.hypot(A, C) * kU, nD: Math.hypot(A, B) * kD };
    let maxM = 0;
    for (let f = 0; f < F; f++) maxM = Math.max(maxM, fStart[f + 1] - fStart[f]);
    const nP = maxM * 4, PL = new Float32Array(nP * 4), PUB = new Float32Array(nP * NB), PM = new Float32Array(nP), PI = new Uint16Array(nP), BV = new Float32Array(NB), BO = new Uint16Array(NB);
    const est = new Float32Array(F);
    let need = 1;
    // 扫一帧：exact 为假时只返回这一帧的上界；为真时把上界超过当前距离的桶逐顶点细算，抬高 need
    const scan = (f, exact) => {
      const a = yaws[f] + this.userYaw, ca = Math.cos(a), sa = Math.sin(a), o0 = fStart[f] * 13, nM = fStart[f + 1] - fStart[f];
      let top = -Infinity, p = 0;
      for (let j = 0; j < nM; j++) {
        const o = o0 + j * 13, part = parts[mats[o]], box = part.box, ids = part.ids, nb = ids.length;
        for (let d = 0; d < 4; d++, p++) {
          // 方向换到模型坐标系（这一帧的朝向 + 用户拖动的转角），再换到部件自身坐标系
          const dx = (PX[d] * ca - PZ[d] * sa) * KK[d], dy = PY[d] * KK[d], dz = (PX[d] * sa + PZ[d] * ca) * KK[d];
          const lx = mats[o + 1] * dx + mats[o + 2] * dy + mats[o + 3] * dz, ly = mats[o + 4] * dx + mats[o + 5] * dy + mats[o + 6] * dz, lz = mats[o + 7] * dx + mats[o + 8] * dy + mats[o + 9] * dz;
          const c0 = mats[o + 10] * dx + mats[o + 11] * dy + mats[o + 12] * dz;
          let pm = -Infinity;
          for (let k = 0; k < nb; k++) {
            const q = ids[k] * 6;
            let v = lx * (lx > 0 ? box[q + 3] : box[q]) + ly * (ly > 0 ? box[q + 4] : box[q + 1]) + lz * (lz > 0 ? box[q + 5] : box[q + 2]) + c0;
            if (d === 3) { // 画面下边：地面以下的部分不算，桶的上界再与「贴地处」（z 最大）的投影取较小者
              const zr = mats[o + 3] * (mats[o + 3] > 0 ? box[q + 3] : box[q]) + mats[o + 6] * (mats[o + 6] > 0 ? box[q + 4] : box[q + 1]) + mats[o + 9] * (mats[o + 9] > 0 ? box[q + 5] : box[q + 2]) + mats[o + 12];
              if (zr * zk < v) v = zr * zk;
            }
            if (v > pm) pm = v;
            if (exact) PUB[p * NB + k] = v;
          }
          if (pm > top) top = pm;
          if (exact) { PL[p * 4] = lx; PL[p * 4 + 1] = ly; PL[p * 4 + 2] = lz; PL[p * 4 + 3] = c0; PM[p] = pm; PI[p] = p; }
        }
      }
      if (!exact) return top;
      for (let i = 1; i < p; i++) { const v = PM[i], q = PI[i]; let j = i - 1; while (j >= 0 && PM[j] < v) { PM[j + 1] = PM[j]; PI[j + 1] = PI[j]; j--; } PM[j + 1] = v; PI[j + 1] = q; } // 部件 × 方向按上界从大到小
      for (let i = 0; i < p && PM[i] > need; i++) {
        const q = PI[i], part = parts[mats[o0 + (q >> 2) * 13]], ids = part.ids, pts = part.pts, start = part.start, nb = ids.length;
        const lx = PL[q * 4], ly = PL[q * 4 + 1], lz = PL[q * 4 + 2], c0 = PL[q * 4 + 3], u0 = q * NB;
        const o = o0 + (q >> 2) * 13, y0 = mats[o + 2], y1 = mats[o + 5], y2 = mats[o + 8], y3 = mats[o + 11];
        for (let k = 0; k < nb; k++) { BV[k] = PUB[u0 + k]; BO[k] = k; }
        for (let k = 1; k < nb; k++) { const v = BV[k], b = BO[k]; let j = k - 1; while (j >= 0 && BV[j] < v) { BV[j + 1] = BV[j]; BO[j + 1] = BO[j]; j--; } BV[j + 1] = v; BO[j + 1] = b; } // 桶按上界从大到小
        for (let k = 0; k < nb && BV[k] > need; k++) {
          const b = ids[BO[k]];
          for (let v = start[b] * 3, e = start[b + 1] * 3; v < e; v += 3) {
            const x = pts[v], y = pts[v + 1], z = pts[v + 2];
            if (y0 * x + y1 * y + y2 * z + y3 < 0) continue; // 地面以下的部分不画（见构造函数），不算
            const t = lx * x + ly * y + lz * z + c0; if (t > need) need = t;
          }
        }
      }
      return top;
    };
    for (let f = 0; f < F; f++) est[f] = scan(f, false);
    const order = Array.from({ length: F }, (_, i) => i).sort((x, y) => est[y] - est[x]);
    for (let i = 0; i < F && est[order[i]] > need; i++) scan(order[i], true);
    this.dist = need; this.look = KAPPA * need;
  }

  /** 把模型摆到当前姿势对应的位置：绕站姿包围盒的水平中心转、抬到离地高度；相机对准它。不渲染 */
  place(time) {
    const r = this.rig;
    // 正面到四分之三侧面之间慢慢来回摆动（跟着时间线走，量轮廓时才对得上），拖动后叠加手动旋转；旋转扫射时再加转角
    const yaw = 0.5 + Math.sin((this.demo ? this.planT : time) * SWAY_T) * SWAY + this.userYaw + this.turn, cs = Math.cos(yaw), sn = Math.sin(yaw);
    r.root.rotation.y = yaw;
    r.root.position.set(-(cs * this.cx + sn * this.cz), this.lift, -(-sn * this.cx + cs * this.cz));
    this.cam.position.set(0, this.look + this.dist * TILT, this.dist);
    this.cam.lookAt(0, this.look, 0);
    this.cam.updateMatrixWorld(true);
  }

  frame(dt, time) {
    const c = this.canvas, w = c.clientWidth, h = c.clientHeight;
    if (!w || !h) return;
    if (w !== this.w || h !== this.h) {
      this.w = w; this.h = h;
      this.r.setSize(w, h, false);
      this.cam.aspect = w / h; this.cam.updateProjectionMatrix();
      if (this.id) this.fit();
    }
    if (!this.rig) return;
    if (this.needFit) { this.needFit = false; this.fit(); } // 拖动旋转：每帧最多重算一次相机距离
    if (this.demo) this.play(dt, time);
    else { this.lift = 0; this.turn = 0; this.rig.update(dt, idle(time)); }
    this.place(time);
    this.stepFx(dt);
    this.r.render(this.scene, this.cam);
  }
}
