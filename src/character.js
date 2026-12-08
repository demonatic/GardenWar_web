// 角色实体：移动、武器、技能、状态效果、受伤与死亡。玩家与电脑共用同一套逻辑，
// 区别只在于 cmd（移动/瞄准/开火指令）由键盘鼠标还是 BotBrain 填写。
import * as THREE from 'three';
import { CLASSES, TEAMS } from './classes.js';
import { buildRig, buildProp } from './rigs.js';
import { resolveMove, groundAt, ceilAt, raycast, STEP_H } from './physics.js';
import { clamp, damp, lerp, rand, randUnit, randInCone, dirFromYawPitch, smooth, angleDelta, TAU } from './util.js';
import { BotBrain, BossBrain } from './ai.js';
import { C } from './fx.js';
import { MECH, buildMech } from './mech.js';
import { AtomicBreath } from './atomic.js';
import { HeatTrail } from './heat.js';
import { MECH_VOL, sampleDur } from './audio.js';

export const GRAVITY = 22;
const VIS_W = 20; // 显示高度跟随的弹簧频率（弧度 / 秒）：越大跟得越紧、台阶感越明显
const JUMP_V = 8.4;
export const FLY_CEIL = 20; // 地图最大飞行高度（米，按脚底的世界高度算）：全场没有任何角色能高过它。地面是 0，最高的结构是烟囱帽 18.5 米，主屋屋脊 13.74 米
const FLY_SOFT = 2; // 离上限最后这么几米，爬升速度线性减到 0：到顶时正好悬停，不会一头撞上去
const AIR_SAFE_H = 2; // 豌豆高跳时离地超过这个高度才算「腾空比较高」，此时玩家不受伤
const REGEN_DELAY = 8, REGEN_RATE = 5; // 玩家 8 秒没受伤后开始缓慢回血（每秒 5 点）
/** 人类受到的伤害倍率：普通 / 困难少受 10%，简单少受 20%（骑在机甲上同样适用；火药桶形态打的是桶，不算在内） */
const HUMAN_TAKEN = { easy: 0.8, normal: 0.9, hard: 0.9 };
const BARREL_LAUNCH_V = 13.3, BARREL_AIR = 2.4; // 火药桶爆炸把自己炸上天：起跳速度（重力减半时最高约 8 米）、起跳后重力减半的时长（秒，落地时结束）
// ---------- 炮台（建筑工）----------
/** 坐在炮台上时模型整体抬高的高度（米）。命中判定（game.js 的 raycastTargets）用同一个值跟着抬 */
export const MOUNT_RAISE = 0.55;
/** 炮台本体的命中范围（米）：底座半径 0.95、前盾顶高 1.45。比人物躯干（半径 0.45）宽得多 */
export const MOUNT_HIT_R = 0.95, MOUNT_HIT_H = 1.45;
/** 炮台射速倍率：与技能描述的「射速翻倍」一致（原先是 2.4） */
const MOUNT_RATE = 2;
/** 炮台单发伤害倍率：射速之外再降 15%，炮台秒伤合计比原先低约三成 */
const MOUNT_DMG = 0.85;
// ---------- 火箭筒（老兵）----------
/** 按下技能到火箭出膛的前摇（秒）：这段时间里老兵弯腰、不能开弩 */
const ROCKET_WINDUP = 0.4;
/** 整个弯腰动作的时长（秒）：前摇 + 保持 + 直起；三个阶段都按原先的两倍时长，整个发射动作放慢一倍 */
const ROCKET_BEND = 1.24;
/** 弯腰到位后的保持时长（秒） */
const ROCKET_HOLD = 0.28;
/** 火箭弹：不下坠、沿直线平飞；直中与爆炸中心同为 78 点，爆炸半径与原来的手雷一致 */
const ROCKET_SPEED = 55, ROCKET_RANGE = 70, ROCKET_DMG = 78, ROCKET_R = 5.6;
const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _w = new THREE.Vector3(), _t = new THREE.Vector3(), _m2 = new THREE.Vector3();
/** 机甲被击毁时爆炸的位置（takeDamage 可能是在别的循环里被调用的，不借用循环里的临时向量） */
const _mb = new THREE.Vector3();
/** drive() 的输出：这一步的水平目标速度（tx / tz）与加速度 */
const _drive = { tx: 0, tz: 0, acc: 0 };
/** springVis() 的输出：弹簧走一步之后的显示高度与速度 */
const _vis = { y: 0, v: 0 };
/** 原子吐息结算伤害时用：这一拍已经算过的目标（见 atomicFx） */
const _beamHits = new Set();
/**
 * 显示高度 visY 的弹簧走一步（临界阻尼，起步速度为 0）：结果写进 _vis.y / _vis.v。
 * updateVis() 用它更新模型高度，peek() 用它预测——两边同一份公式，镜头外推的高度与实际显示的高度不会对不上。
 */
function springVis(x, v, target, dt) {
  const f = 1 + 2 * dt * VIS_W, hoo = dt * VIS_W * VIS_W, hhoo = dt * hoo, inv = 1 / (f + hhoo);
  _vis.y = (f * x + dt * v + hhoo * target) * inv;
  _vis.v = (v + hoo * (target - x)) * inv;
}
/**
 * 机甲空投 + 登机的动画时间线（秒，从召唤算起）：
 * 机甲自由下落 → 喷口反推减速 → 砸地；小鬼先一小跳让到机甲身后，机甲还在半空时就喷气跃起、翻着跟头越过机甲的后背，
 * 一头扎进收起座舱盖的座舱井；最后座舱盖合上、翅膀收起。
 * 落地后只响一声短促的「砰」（约 0.3 秒），小鬼坐进座舱后立刻接启动音；启动音升速 10% 播放，放完才交还操控；期间指令锁定、机甲无敌（见 update）。
 * 机甲的头在交还操控之前一直低垂，之后才抬到准星角度（见 mechNod）。
 * 机甲落在小鬼的逻辑位置上，小鬼只是显示位置先让开——命中判定与模型始终一致。
 */
export const MECH_T_FALL = 0.36, MECH_T_BRAKE = 0.38; // 机甲：自由下落 / 喷口反推减速
const MECH_T_SLAM = 0.09; // 机甲：砸地
const MECH_T_HOP_AT = 0.05, MECH_T_HOP = 0.32; // 小鬼：让开落点的一小跳
const MECH_T_JUMP_AT = 0.4, MECH_T_JUMP = 0.8; // 小鬼：起跳（机甲还在半空）到坐进座舱
const MECH_T_RISE = 0.38, MECH_T_CRUISE = 0.62; // 小鬼起跳后的三个阶段各占多少时间：喷气升高 / 越过机甲后背 / 俯冲进座舱
const MECH_T_BOOT = 0.28; // 座舱盖合上、翅膀收起、机甲转向瞄准方向
export const MECH_T_LAND = MECH_T_FALL + MECH_T_BRAKE + MECH_T_SLAM; // 0.83：机甲落地
export const MECH_T_SEAT = MECH_T_JUMP_AT + MECH_T_JUMP; // 1.2：小鬼坐进座舱
// 落地声与启动音的时长（秒）：采样解码出来后按实际时长走（落地声按截短后的长度算，见 audio.js 的 sampleDur），这两个数只在采样还没解码出来时用（见 mountMech）
export const MECH_LAND_T = 0.3, MECH_BOOT_T = 3.1;
// 启动音升速 10% 播放：启动阶段整体快 10%（时长 ÷ 1.1），启动音一放完就交还操控
export const MECH_BOOT_RATE = 1.1;
export const MECH_WAKE_T = 0.5; // 启动完成（交还操控）之后，头从低垂抬到准星角度要用多久
/** 召唤流程里机甲低头的程度（0~1）：启动完成（交还操控）之前一直低着，之后用 MECH_WAKE_T 秒抬到 0——头从低垂移到准星角度 */
export const mechNod = (seq, wakeT) => (seq ? 1 : 1 - smooth((wakeT || 0) / MECH_WAKE_T));
// 某个采样实际要响多久（解码出来的时长，落地声按截短后的长度算）见 audio.js 的 sampleDur
const MECH_V0 = 14, MECH_V1 = 34, MECH_V2 = 9; // 机甲的三个下落速度（米每秒）：起始 / 开始反推 / 砸地
const MECH_H2 = MECH_V2 * MECH_T_SLAM; // 0.81：砸地前最后一段匀速下落的高度
const MECH_H1 = MECH_H2 + (MECH_V1 + MECH_V2) / 2 * MECH_T_BRAKE; // 8.98：开始反推的高度
const MECH_H0 = MECH_H1 + (MECH_V0 + MECH_V1) / 2 * MECH_T_FALL; // 17.6：起始高度
const MECH_OFF = 2.7; // 小鬼让开落点的距离（米）
const MECH_BOARD_TOP = 4.4; // 小鬼越过机甲后背时身体中心的弧顶高度（米，从机甲脚底起算）
const MECH_SEAT_DIP = 0.855; // 座舱盖收起期间小鬼在座舱里额外下沉的高度（米）：头正好藏在压扁的座舱盖下面
const EJECT_V = 11.5, EJECT_T = 0.8, EJECT_G = 0.35, EJECT_KEEP = 0.4; // 弹射（机甲被击毁 / 主动下机）：向上的初速度、喷气点火时长、点火期间重力打几折、保留多少水平速度
const MECH_S_V1 = 1.3, MECH_S_V2 = 1.5; // 小鬼起跳后水平移动的速度（按起跳总时长归一化）：升高段结束时 / 越过段结束时
/** 三次埃尔米特插值：x 从 0 到 1，p0 → p1，m0 / m1 是两端的切线 */
const herm = (x, p0, p1, m0, m1) => (2 * x * x * x - 3 * x * x + 1) * p0 + (x * x * x - 2 * x * x + x) * m0 + (3 * x * x - 2 * x * x * x) * p1 + (x * x * x - x * x) * m1;
/** 召唤开始 t 秒后机甲离地多高：三段之间速度连续（自由下落 → 匀减速 → 匀速砸地） */
function mechDropY(t) {
  if (t < MECH_T_FALL) { const a = (MECH_V1 - MECH_V0) / MECH_T_FALL; return MECH_H0 - MECH_V0 * t - 0.5 * a * t * t; }
  if (t < MECH_T_FALL + MECH_T_BRAKE) { const u = t - MECH_T_FALL, a = (MECH_V1 - MECH_V2) / MECH_T_BRAKE; return MECH_H1 - MECH_V1 * u + 0.5 * a * u * u; }
  if (t < MECH_T_LAND) return MECH_H2 * (1 - (t - MECH_T_FALL - MECH_T_BRAKE) / MECH_T_SLAM);
  return 0;
}
/** wingVy() 的附带结果：这一步爬升消耗了多少飞翼之力、是在爬升还是在滑翔 */
const _wing = { cost: 0, climb: false, glide: false };
/**
 * 飞翼之力的竖直速度（move 与 peek 共用同一份公式）：空中按住空格且还有能量时展翼爬升（每秒消耗 1；y 是当前脚底高度，离飞行高度上限 FLY_CEIL 越近爬得越慢，到顶时悬停）；
 * 松开后张着翅膀滑翔（下落速度封顶，不再消耗）；能量耗尽就自由下落（翅膀仍然张着，落地才收）。
 */
function wingVy(v0, dt, jump, wing, y) {
  const W = MECH.wing;
  _wing.cost = 0; _wing.climb = false; _wing.glide = false;
  // 越接近飞行高度上限爬得越慢，到顶时正好悬停（照样耗飞翼之力）
  if (jump && wing > 0) { _wing.climb = true; _wing.cost = dt; return damp(v0, W.climb * clamp((FLY_CEIL - y) / FLY_SOFT, 0, 1), 5, dt); }
  const vy = v0 - GRAVITY * dt;
  if (wing > 0 && vy < -W.glide) { _wing.glide = true; return -W.glide; }
  return vy;
}

/** 持续型技能结束时的收尾光点颜色（按状态区分；同时结束几个时只取第一个） */
const END_CUE = { powerT: 0xff5a2a, hasteT: 0xbfe6ff, shieldT: 0xfff3a8, infT: 0xffd84a, jumpT: 0x8fe05a };
// ---------- 豌豆风暴的雷电（数值集中在这里，想调手感只改这一处）----------
/** 带电的普攻每发命中追加的电击伤害 */
const SHOCK_HIT = 5;
/** 带电的高跳爆豆落地溅射追加的电击伤害（随溅射范围衰减） */
const SHOCK_BURST = 10;
/** 身上环绕的雷电：单次电击伤害、作用半径（米）、间隔（秒）、一次最多电几个敌人 */
const SHOCK_ZAP = 8, SHOCK_R = 3, SHOCK_GAP = 0.5, SHOCK_MAX = 4;
// 火箭跳（玉米投手）：起跳速度、推进时长（秒，期间重力减半并向下喷玉米粒）、空中转向的速度上限与灵活度、喷出的间隔
const ROCKET_V = 11.5, ROCKET_THRUST = 1.0, ROCKET_AIR_SPEED = 10, ROCKET_AIR_ACC = 4.5, ROCKET_GAP = 0.05;
// 玉米加农炮（玉米投手）：按下技能到出膛的前摇（秒）、整个蓄力动作的时长（蓄满 + 收回；出膛后不保持，后坐力把人和枪一起掀向后方）。
// 弹速从 90 放慢到 40 米/秒：玉米棒肉眼看得见飞出去；射程不变
const CANNON_WINDUP = 0.45, CANNON_BRACE = 0.72, CANNON_HOLD = 0, CANNON_SPEED = 40, CANNON_RANGE = 90;
// 加农炮的后坐力：出膛时把人往后推的冲量（米 / 秒）。击退速度每秒线性衰减到 0，3.6 大约滑出 0.7 米；设成 0 就是只做动作不推人
const CANNON_KICK = 3.6;

const BAR_GEO = new THREE.PlaneGeometry(1, 0.13);
const BAR_BG = new THREE.MeshBasicMaterial({ color: 0x0c0c0c, transparent: true, opacity: 0.75, toneMapped: false });
const BAR_FG = {
  ally: new THREE.MeshBasicMaterial({ color: 0x6fdc4a, toneMapped: false }),
  enemy: new THREE.MeshBasicMaterial({ color: 0xff4a4a, toneMapped: false }),
  boss: new THREE.MeshBasicMaterial({ color: 0xffb020, toneMapped: false }),
};

/** 联机：队友头顶名牌的字体 */
const TAG_FONT = "900 44px system-ui, -apple-system, 'PingFang SC', 'Microsoft YaHei', sans-serif";
/**
 * 联机：同队队友头顶的名牌。深色圆角底 + 队伍色描边 + 昵称，隔着墙也看得见（不做深度测试），离得远时按距离放大到看得清。
 * 敌人不挂、本机玩家自己也不挂（见构造函数）。
 */
function makeNameTag(name, team) {
  const cv = document.createElement('canvas'), x = cv.getContext('2d'), H = 84, TRI = 20, PAD = 30;
  x.font = TAG_FONT;
  const w = Math.ceil(x.measureText(name).width) + PAD * 2;
  cv.width = w; cv.height = H + TRI;
  x.font = TAG_FONT; x.textAlign = 'center'; x.textBaseline = 'middle';
  const col = TEAMS[team].color;
  x.beginPath();
  if (x.roundRect) x.roundRect(2, 2, w - 4, H - 4, (H - 4) / 2); else x.rect(2, 2, w - 4, H - 4);
  x.fillStyle = 'rgba(12,18,14,0.8)'; x.fill();
  x.lineWidth = 4; x.strokeStyle = col; x.stroke();
  x.beginPath(); x.moveTo(w / 2 - 13, H - 3); x.lineTo(w / 2 + 13, H - 3); x.lineTo(w / 2, H + TRI - 2); x.closePath(); // 指向头顶的小三角
  x.fillStyle = col; x.fill();
  x.fillStyle = '#ffffff'; x.fillText(name, w / 2, H / 2 + 2);
  const tex = new THREE.CanvasTexture(cv);
  tex.colorSpace = THREE.SRGBColorSpace;
  const sp = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, transparent: true, depthTest: false, depthWrite: false, toneMapped: false, fog: false }));
  sp.renderOrder = 60; sp.visible = false; sp.userData.k = w / (H + TRI);
  return sp;
}

/**
 * 能不能召唤机甲：场上同时只能有一台；人类都能召唤；僵尸方有人类时，电脑僵尸一律不能用（机甲留给人）。
 * g 是对局、ch 是要召唤的角色。mountMech 与 abilities 都按它把关。
 */
export function mechAllowed(g, ch) {
  for (const c of g.chars) if (c !== ch && c.mech) return false;
  if (ch.isHuman || ch.team !== 'zombies') return true;
  for (const c of g.chars) if (c.isHuman && c.team === 'zombies') return false;
  return true;
}

export class Character {
  constructor(game, classId, team, o = {}) {
    this.game = game; this.classId = classId; this.cls = CLASSES[classId]; this.team = team;
    // isPlayer：本机玩家操控的角色；isHuman：任何人类操控的角色（联机时别的玩家也算）；netId：操控它的人的联机编号（电脑为 0）
    this.isPlayer = !!o.isPlayer; this.isHuman = this.isPlayer || !!o.human; this.netId = this.isPlayer ? 0 : (o.human || 0);
    this.isBoss = !!this.cls.boss;
    this.name = o.name || this.cls.short;
    this.id = o.id !== undefined ? o.id : game.nextId++;
    if (this.id >= game.nextId) game.nextId = this.id + 1;
    // 联机：第几世（每次出生 +1；客人发来的操作带着它，房主据此丢掉重生前发的旧包）；阵亡后按了空格、请求立即加入战场
    this.epoch = 0; this.joinNow = false;
    this.netIn = null; // 房主：客人发来的操作（见 net.js 的 applyRemote）
    this.netOut = { level: [], edges: 0 }; // 房主：这一拍的操作，要广播给客人
    this.pos = new THREE.Vector3(); this.vel = new THREE.Vector3(); this.kb = new THREE.Vector3();
    this.yaw = 0; this.pitch = 0;
    // scale：模型整体放大倍数（香橼 1.15）。hitR 是移动碰撞半径（保持 cls.radius，寻路、过门、贴墙都不变）；
    // bodyR / bodyH / headY / headR 是命中判定用的躯干圆柱与头部球，随模型一起放大
    const scaleK = this.cls.scale || 1;
    // 机械哥斯拉（小鬼的骑乘机甲）：mech 非空表示正骑在机甲上，机甲的血量、技能冷却与飞翼之力都在里面
    this.mech = null; this.mechCd = 0; this.seqLock = false; // seqLock：召唤流程没走完，指令锁定中（见 update）
    // 骑上机甲后，命中判定、镜头与血条都换成机甲的尺寸（MECH.dim）：做成取值器，射线命中（game.js 的 raycastTargets）不用改
    this._dim = { hitR: this.cls.radius, bodyR: this.cls.radius * scaleK, bodyH: this.cls.bodyH * scaleK, headY: this.cls.headY * scaleK, headR: this.cls.headR * scaleK, topH: this.cls.height * scaleK };
    for (const k in this._dim) {
      Object.defineProperty(this, k, { get() { return this.mech && (k !== 'hitR' || !this.mech.tight) ? MECH.dim[k] : this._dim[k]; } });
    }
    // 人物生命倍率（设置项，默认 x1）乘在职业的基础血量上；o.hpMul 是给单个角色另加的倍率
    this.maxHp = Math.round(this.cls.hp * (o.hpMul || 1) * ((game.settings && game.settings.hpMul) || 1)); this.hp = this.maxHp;
    this.dmgScale = o.dmgMul || 1;
    this.alive = false; this.grounded = true; this.deadT = 99; this.respawnT = 0; this.remove = false;
    this.cmd = {
      move: new THREE.Vector2(), jump: false, sprint: false, fire: false, ads: false, reload: false,
      ab: [false, false], ult: false, mech: false, aimYaw: 0, aimPitch: 0, aimPoint: new THREE.Vector3(), aimOrigin: new THREE.Vector3(),
    };
    this.ammo = 0; this.reloadT = 0; this.reloadSt = 0; this.fireCd = 0; this.bloom = 0; this.streamT = 0; this.meleeT = -1; this.meleeDone = false;
    this.beamFx = null; // 香橼的激光当前画着的一组特效（三层光束 + 枪口 / 落点的光团），见 beam() / beamOff()
    this.beamAcc = 0; // 落点火星的发射累加器（按固定速率喷，不随帧率变）
    this.beamMote = 0; // 夜晚：沿光束飘散的光屑的发射累加器
    this.abCd = [0, 0]; this.ult = 0; this.dash = null; this.rapid = null; this.spin = null; this.invuln = 0; // spin：旋转扫射（小鬼）的状态对象，不转时为 null
    this.rocketT = 0; // 火箭筒前摇计时：> 0 表示正在弯腰、火箭还没出膛
    this.charged = false; // 豌豆风暴期间：普攻与技能带雷电，身上环绕雷电
    this.zapT = 0; // 身上雷电的下一次自动电击倒计时（秒）
    this.rev = 0; // 加特林预热程度（0~1）：按住扳机升上去、松开降下来，射速与枪管转速都跟着它走
    this.motorSnd = null; // 加特林电机声（持续音）的句柄，见 audio.js 的 motor()
    this.beamSnd = null; // 香橼激光声（持续音）的句柄，见 audio.js 的 laser()
    this.muzzleLightT = -9; // 上一次枪口闪光（占用动态灯）的时间
    this.rocketAcc = 0; this.rocketN = 0; // 火箭跳：喷玉米粒的计时与计数
    this.cannonT = 0; // 玉米加农炮前摇计时：> 0 表示正在蓄力、玉米棒还没出膛
    this.chargeAcc = 0; // 蓄力时枪口汇聚光点的计时
    this.fireMode = 0; // 仙人掌：0 = 狙击，1 = 连发
    this.st = {
      burnT: 0, burnDps: 0, burnBy: null, burnAcc: 0, slowT: 0, slowMul: 1, stunT: 0, blindT: 0,
      shieldT: 0, shieldMul: 1, hasteT: 0, hasteMul: 1, powerT: 0, powerMul: 1, rateT: 0, rateMul: 1, infT: 0,
      jumpT: 0, jumpMul: 1, linkT: 0, linkMul: 1, launchT: 0,
      rocketT: 0, // 火箭跳：推进剩余时间（重力减半 + 向下喷玉米粒）
      rocketAir: 0, // 火箭跳：升空后到落地前为 1（空中可以用方向键转向）
    };
    // 装备状态：手臂屏障 / 炮台 / 钻地，以及弓弩的连发计数
    this.armShield = null; this.mount = null; this.burrow = null; this.barrel = null;
    this.adsHide = false; // 玩家开镜时隐藏自己挡在镜头前的装备
    this.burstLeft = 0; this.burstT = 0;
    // 喷气背包：燃料（秒）与是否正在喷气
    this.maxFuel = this.cls.hover ? this.cls.hover.fuel : 0; this.fuel = this.maxFuel; this.jetOn = false; this.jetSnd = null; // jetSnd：尾喷声的句柄（见 update）
    this.seqAir = false; this.seqJet = false; // 召唤动画期间小鬼是否腾空 / 喷气（见 update）
    this.ejectT = 0; // 弹射升空的剩余时间：机甲被击毁 / 主动下机时小鬼从座舱里弹出来，喷气背包点着火（见 ejectImp）
    this.landV = 0; this.brakeT = 0; this.brakeF = 0; this.brakeS = 0; // 落地速度（模型按它做落地缓冲）、火箭推进结束后的刹车（时长与方向）
    this.lastHurt = -99; this.lastAttacker = null; this.revealT = -99; this.dmgBy = null;
    this.regenAcc = 0; // 缓慢回血的小数累积
    this.kills = 0; this.deaths = 0; this.dmgDealt = 0; this.healing = 0; this.streak = 0;
    this.multiN = 0; this.multiAt = -99; // 连杀链：multiAt 是上一次击杀的时刻
    this.stepDist = 0; this.passiveAcc = 0; this.inWater = false; this.wadeAcc = 0;
    this.visY = 0; // 模型脚底的显示高度：上下台阶时平滑跟随真实高度（pos.y 是瞬间跳变的），镜头也跟它走
    this.visV = 0; // 显示高度的升降速度（临界阻尼弹簧）
    this.rig = buildRig(classId, scaleK);
    game.scene.add(this.rig.root);
    this.rig.root.visible = false;
    this.muzzle = new THREE.Vector3();

    this.bar = new THREE.Group();
    const bg = new THREE.Mesh(BAR_GEO, BAR_BG), fg = new THREE.Mesh(BAR_GEO, BAR_FG[this.isBoss ? 'boss' : o.enemy ? 'enemy' : 'ally']);
    fg.position.z = 0.002; fg.scale.set(0.94, 0.62, 1);
    this.bar.add(bg, fg); this.barFg = fg; this.bar.visible = false;
    game.scene.add(this.bar);
    // 联机：同队的其他玩家头顶挂一块名牌（隔着墙也看得见，方便找人）；敌人和本机玩家不挂
    this.tag = null;
    if (this.isHuman && !this.isPlayer && !o.enemy && typeof document !== 'undefined') { this.tag = makeNameTag(this.name, this.team); game.scene.add(this.tag); }

    this.brain = this.isHuman || o.puppet ? null : this.isBoss ? new BossBrain(this, game) : new BotBrain(this, game); // 联机时客人这边的角色都由房主的指令驱动（o.puppet）
  }

  // ---------- 便捷取值 ----------
  dmgMul() { const st = this.st; return (st.powerT > 0 ? st.powerMul : 1) * (st.linkT > 0 ? st.linkMul : 1) * this.dmgScale; }
  /** 当前手里的武器：仙人掌按 E 在「连发 / 狙击」之间切换，其它职业只有 cls.weapon */
  get gun() { return this.mech ? MECH.weapon : this.fireMode === 1 && this.cls.weaponAlt ? this.cls.weaponAlt : this.cls.weapon; }
  /** 碰撞用的高度：骑上机甲后按机甲的高度算（在窄处召唤时先用小鬼的尺寸，见 mechFits） */
  get colH() { return this.mech && !this.mech.tight ? MECH.dim.colH : this.cls.height; }
  /** 弹匣容量：玩家的弹匣默认比电脑的大 25%（如 8 → 10、40 → 50、60 → 75）；武器写了 playerMag 的按它来，不吃加成（豌豆 30、诸葛连弩 30、橄榄球 40） */
  get mag() { const m = this.gun.mag || 0; if (!this.isHuman) return m; return this.gun.playerMag || Math.round(m * 1.25); }
  rateMul() { return (this.st.rateT > 0 ? this.st.rateMul : 1) * (this.mount ? MOUNT_RATE : 1); }
  aimFlat(out) { return out.set(Math.sin(this.yaw), 0, Math.cos(this.yaw)); }
  aimDir(out) { return dirFromYawPitch(out, this.yaw, this.pitch); }
  eye(out) { return out.set(this.pos.x, this.pos.y + this.headY, this.pos.z); }
  chest(out) { return out.set(this.pos.x, this.pos.y + this.bodyH * 0.72, this.pos.z); }
  addUlt(x) {
    const b = this.ult;
    // 造成伤害换来的充能：玩家同样按设置里的倍率（默认 x1），电脑不变；职业自己的充能倍率（cls.ultCharge，玉米投手 1.15）对玩家和电脑都生效
    this.ult = Math.min(100, this.ult + x * (this.isHuman ? (this.game.settings.ultRate || 1) : 1) * ((this.cls && this.cls.ultCharge) || 1));
    if (b < 100 && this.ult >= 100 && this.isPlayer) this.game.audio.play('ready');
  }

  spawn(x, z, yaw = 0) {
    if (this.mech) this.dropMech(); // 带着机甲重生 / 被传送：先把机甲收掉，下面的弹匣与碰撞尺寸都按小鬼自己的算
    const g = this.game, st = this.st;
    this.pos.set(x, groundAt(g.world.cols, x, z, 0, this.hitR, this.team), z);
    this.vel.set(0, 0, 0); this.kb.set(0, 0, 0); this.inWater = false; this.wadeAcc = 0;
    this.visY = this.pos.y; this.visV = 0;
    this.yaw = yaw; this.pitch = 0;
    this.hp = this.maxHp; this.alive = true; this.grounded = true; this.deadT = 0;
    this.ammo = this.mag; this.reloadT = 0; this.fireCd = 0.35; this.bloom = 0; this.streamT = 0; this.meleeT = -1;
    this.beamOff(0);
    this.abCd[0] = this.abCd[1] = 0; this.dash = null; this.rapid = null; this.invuln = 1.5; this.lastHurt = -99; this.lastAttacker = null; this.dmgBy = null; this.regenAcc = 0; this.fireMode = 0; this.fuel = this.maxFuel; this.jetOn = false; this.jetSnd = null;
    this.landV = 0; this.brakeT = 0;
    this.charged = false; this.zapT = 0;
    this.rev = 0; this.muzzleLightT = -9; this.rocketAcc = 0; this.rocketN = 0; this.cannonT = 0; this.chargeAcc = 0;
    this.stopMotor();
    this.clearGear();
    for (const k in st) st[k] = typeof st[k] === 'number' ? 0 : null;
    st.slowMul = st.shieldMul = st.hasteMul = st.powerMul = st.rateMul = st.jumpMul = st.linkMul = 1;
    this.rig.root.visible = true; this.rig.deadT = 0;
    this.rig.root.position.copy(this.pos); this.rig.root.rotation.set(0, yaw, 0);
    this.rig.pose(g.time); this.rig.root.updateMatrixWorld(true); // 立刻站好：阵亡时是躺着的，等到下一帧才 update 会先闪一下躺姿
    this.cmd.aimYaw = yaw; this.cmd.aimPitch = 0; this.cmd.fire = false;
    this.cmd.reload = false; this.cmd.ab[0] = this.cmd.ab[1] = this.cmd.ult = this.cmd.mech = false; // 上辈子按下的键不带进这一世
    this.joinNow = false;
    if (!g.guest) this.epoch++; // 客人的「第几世」跟着房主发来的出生事件走（见 net.js）
    if (this.brain) this.brain.reset();
    if (g.net && g.net.role === 'host' && this.netId) g.net.emit(['s', this.id, x, z, yaw, this.epoch]); // 告诉那位客人：可以接着发操作了
    g.fx.burst(x, this.pos.y + 0.8, z, 10, { speed: [1, 4], up: 1, life: [0.3, 0.6], size: [0.2, 0.4], c0: C(TEAMS[this.team].hex, 0.9), add: true });
  }

  // ---------- 状态效果 ----------
  burn(t, dps, by) { const st = this.st; if (dps >= st.burnDps || st.burnT <= 0) st.burnDps = dps; st.burnT = Math.max(st.burnT, t); st.burnBy = by; }
  slow(t, mul) { const st = this.st; st.slowT = Math.max(st.slowT, t); st.slowMul = Math.min(st.slowT > 0 ? st.slowMul : 1, mul); }
  stun(t) { this.st.stunT = Math.max(this.st.stunT, t); }
  blind(t) { this.st.blindT = Math.max(this.st.blindT, t); }
  shield(t, mul) { this.st.shieldT = Math.max(this.st.shieldT, t); this.st.shieldMul = mul; }
  haste(t, mul) { this.st.hasteT = Math.max(this.st.hasteT, t); this.st.hasteMul = mul; }
  power(t, mul) { this.st.powerT = Math.max(this.st.powerT, t); this.st.powerMul = mul; }
  rate(t, mul) { this.st.rateT = Math.max(this.st.rateT, t); this.st.rateMul = mul; }
  infAmmo(t) { this.st.infT = Math.max(this.st.infT, t); }
  /** 高跳：t 秒内起跳速度乘以 mul */
  highJump(t, mul) { const st = this.st; st.jumpT = Math.max(st.jumpT, t); st.jumpMul = mul; }
  /** 彩虹连接：t 秒内伤害乘以 mul */
  link(t, mul) { const st = this.st; st.linkT = Math.max(st.linkT, t); st.linkMul = Math.max(st.linkT > 0 ? st.linkMul : 1, mul); }
  /** 火箭跳：向下喷射玉米粒把自己推上天。推进期间（ROCKET_THRUST 秒）重力减半并持续喷玉米粒；落地前方向键可以划出弧线 */
  rocketJump() {
    const g = this.game;
    this.vel.y = ROCKET_V; this.grounded = false;
    this.st.rocketT = ROCKET_THRUST; this.st.rocketAir = 1; this.rocketAcc = 0;
    g.fx.burst(this.pos.x, this.pos.y + 0.3, this.pos.z, 18, { speed: [3, 8], up: 0.5, life: [0.25, 0.5], size: [0.25, 0.5], c0: C(0xffd84a, 0.95), grav: 6 });
    g.audio.play('rocketJump', this.pos, 1);
    g.audio.play('cornRocket', this.pos, 1); // 向下喷玉米粒：整段速射采样压进 1 秒推进里（采样没解码出来时由 rocketJet 逐粒的合成声顶替）
  }
  /** 火箭跳推进：每 ROCKET_GAP 秒从脚下向下喷出一粒玉米粒，砸到地面会爆裂（轻量溅射：不放完整爆炸特效，不占动态灯） */
  rocketJet(dt) {
    const g = this.game;
    this.rocketAcc += dt;
    while (this.rocketAcc >= ROCKET_GAP) {
      this.rocketAcc -= ROCKET_GAP;
      randUnit(_d).multiplyScalar(0.3); _d.y = -1; _d.normalize(); // 朝下的锥形
      const x = this.pos.x + rand(-0.25, 0.25), z = this.pos.z + rand(-0.25, 0.25);
      g.projectiles.spawn({
        kind: 'kernel', x, y: this.pos.y + 0.2, z, dx: _d.x, dy: _d.y, dz: _d.z, speed: 24, gravity: 12, life: 0.8,
        damage: 4, team: this.team, owner: this, radius: 0.07, headMul: 1, splash: { r: 1.7, dmg: 4, hex: 0xffd84a, quiet: true }, groundBurst: true, worldOnly: true,
      });
      for (let i = 0; i < 2; i++) g.fx.p({ add: true, x, y: this.pos.y + 0.1, z, vx: _d.x * 6, vy: -rand(5, 9), vz: _d.z * 6, life: rand(0.1, 0.2), s0: rand(0.35, 0.6), s1: 0.05, c0: [1, 0.86, 0.35, 0.85] });
      this.rocketN++;
      if (!g.audio.samples.cornRocket) g.audio.play('eject', this.pos, 0.36); // 采样没解码出来时：每粒一声很轻的「噗」，叠起来是喷流声
    }
  }

  // ---------- 玉米加农炮 ----------
  /** 按下 1 技能：开始蓄力（前摇）。蓄力期间不能开加特林；蓄满的那一刻由 fireCannon 出膛 */
  startCannon() {
    this.cannonT = CANNON_WINDUP; this.chargeAcc = 0;
    this.rig.windup(CANNON_BRACE, CANNON_WINDUP, CANNON_HOLD);
    this.game.audio.play('swing', this.pos, 0.7);
  }
  /** 蓄力期间：枪口有金色光点向内汇聚，越接近出膛越密、越亮 */
  cannonCharge(dt) {
    const g = this.game, m = this.muzzle, k = 1 - this.cannonT / CANNON_WINDUP;
    this.chargeAcc += dt * (12 + 34 * k);
    while (this.chargeAcc >= 1) {
      this.chargeAcc -= 1;
      randUnit(_d).multiplyScalar(0.75);
      const life = 0.15;
      g.fx.p({ add: true, x: m.x + _d.x, y: m.y + _d.y, z: m.z + _d.z, vx: -_d.x / life, vy: -_d.y / life, vz: -_d.z / life, life, s0: 0.12, s1: 0.03, c0: [1, 0.86, 0.35, 0.7] });
    }
    g.fx.p({ add: true, x: m.x, y: m.y, z: m.z, life: 0.05, s0: 0.18 + 0.26 * k, s1: 0.08, c0: [1, 0.9, 0.5, 0.24 + 0.26 * k] }); // 光团要小：别盖住准星
  }
  /** 前摇结束：玉米棒从枪口沿直线飞向准星落点（不下坠），命中后大范围爆炸 */
  fireCannon() {
    const g = this.game, c = this.cmd, m = this.muzzle;
    _d.subVectors(c.aimPoint, c.aimOrigin);
    if (_d.lengthSq() < 1e-6) this.aimDir(_d);
    _d.normalize();
    // 弹道从枪口出发、汇向准星落点；准星贴得太近（面前就是墙）时直接按准星方向打
    _v.subVectors(c.aimPoint, m);
    if (_v.lengthSq() > 25 && _v.dot(_d) > 0) _d.copy(_v.normalize());
    g.projectiles.spawn({
      kind: 'cobBig', x: m.x, y: m.y, z: m.z, dx: _d.x, dy: _d.y, dz: _d.z, speed: CANNON_SPEED, life: CANNON_RANGE / CANNON_SPEED,
      damage: 110, team: this.team, owner: this, radius: 0.4, headMul: 1,
      splash: { r: 5.2, dmg: 80, knock: 6, up: 3, hex: 0xffc23a }, trail: 0xffd84a,
    });
    g.fx.muzzle(m, _d, 0xffd84a, 3.6);
    this.rig.kick(1);
    this.rig.blastKick(1); // 后坐动作：身体被掀得后仰、双枪被带起来，再带着一点过冲回正
    // 后坐力把人往后推一段（沿瞄准方向的反方向），脚下扬起尘土
    this.knock(-Math.sin(this.yaw) * CANNON_KICK, 0, -Math.cos(this.yaw) * CANNON_KICK);
    g.fx.dust(this.pos, 7);
    g.audio.play('cornCannon', this.pos, 1, 1); // 玉米自己的加农炮采样（船长的手炮 / 舷炮仍用 'cannon'）
    if (this.isPlayer) { g.player.onShoot({ recoil: 1.1 }); g.player.onBlast(1); }
  }

  // ---------- 手臂屏障 / 炮台 / 钻头 ----------
  /** 举起随人物移动的屏障（能量屏障或铁盾），吸收 hp 点伤害，破裂或到时后进入冷却 */
  raiseShield(o) {
    const g = this.game;
    this.clearGear();
    const hp = Math.round(o.hp * ((g.settings && g.settings.hpMul) || 1)); // 人物生命倍率（设置项）同样乘在屏障的护盾值上
    const sh = { slot: o.slot, kind: o.kind, hp, max: hp, t: o.dur, cd: o.cd, col: null, mesh: buildProp(o.kind === 'energy' ? 'armShield' : 'riotShield'), flash: 0 };
    const ik = 1 / (this.rig.root.scale.x || 1); // 模型整体放大时（香橼）：屏障保持原来的大小和距离，不跟着放大、也不被推远
    sh.mesh.position.set(0, 0, (this.hitR + 0.34) * ik);
    sh.mesh.scale.setScalar(ik);
    this.rig.root.add(sh.mesh);
    const hw = o.kind === 'energy' ? 1.3 : 0.95;
    sh.col = g.world.cols.box(this.pos.x, this.pos.z, hw, 0.1, this.pos.y, this.pos.y + 2.2, this.yaw, { team: this.team, ref: sh });
    sh.damage = (amount, attacker) => this.absorbShield(amount, attacker);
    this.armShield = sh;
    this.abCd[o.slot] = 0;
    this.rig.armLShield = 1;
    g.audio.play('shield', this.pos);
  }
  /** 屏障吸收伤害；返回被挡下的数值 */
  absorbShield(amount, attacker) {
    const sh = this.armShield;
    if (!sh) return 0;
    const a = Math.max(1, Math.round(amount));
    sh.hp -= a; sh.flash = 0.14;
    const d = this.hitR + 0.34;
    this.shieldHitFx(this.pos.x + Math.sin(this.yaw) * d, this.pos.y + 1.2, this.pos.z + Math.cos(this.yaw) * d, a, attacker, sh.kind === 'energy' ? 0xffa030 : 0xff6a4a);
    if (sh.hp <= 0) this.lowerShield(false);
    return a;
  }
  /** 打在护盾 / 火药桶上的反馈：三颗火花；玩家攻击者还会看到带护盾标识的灰色数字 */
  shieldHitFx(x, y, z, amount, attacker, hex) {
    const g = this.game;
    g.fx.burst(x, y, z, 3, { speed: [1, 4], life: [0.15, 0.3], size: [0.12, 0.28], c0: C(hex, 0.9), add: true });
    if (attacker && attacker.isPlayer && attacker !== this) {
      _v.set(this.pos.x, this.pos.y + this.topH + 0.25, this.pos.z);
      g.fx.text(_v, '🛡️ ' + amount, 'shield');
    }
  }
  lowerShield(silent) {
    const sh = this.armShield;
    if (!sh) return;
    this.armShield = null;
    this.rig.armLShield = 0;
    this.game.world.cols.remove(sh.col);
    sh.mesh.removeFromParent();
    sh.mesh.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
    this.abCd[sh.slot] = sh.cd;
    if (!silent) {
      // 破裂不播特效，只留一声提示音和一条文字提示
      const g = this.game;
      g.audio.play('shieldbreak', this.pos);
      if (this.isPlayer) g.announce('屏障破裂！', '', 1.1, 'small bad');
    }
  }
  /** 架起炮台：原地不动、射速翻倍、单发伤害略降、不耗弹药 */
  mountTurret(t) {
    const g = this.game;
    this.clearGear();
    const m = { t, mesh: buildProp('turret') };
    m.mesh.position.copy(this.pos);
    g.scene.add(m.mesh);
    this.mount = m;
    this.ammo = this.mag; this.reloadT = 0; this.burstLeft = 0;
    g.fx.dust(this.pos, 8);
    g.audio.play('turret', this.pos);
    if (this.isPlayer) g.announce('炮台就位！', '', 1.1, 'small');
  }
  dismount() {
    const m = this.mount;
    if (!m) return;
    this.mount = null;
    m.mesh.removeFromParent();
    m.mesh.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
    this.game.audio.play('turret', this.pos, 0.6, 0.8);
  }
  /** 钻入地下：无法被击中、不能开火、移速更快；破土时击飞周围敌人 */
  startBurrow(t) {
    const g = this.game;
    this.clearGear();
    const b = { t, t0: t, mesh: buildProp('drill') };
    b.mesh.position.copy(this.pos);
    g.scene.add(b.mesh);
    this.burrow = b;
    this.rig.root.visible = false;
    this.dash = null; this.rapid = null; this.reloadT = 0; this.burstLeft = 0;
    g.fx.dust(this.pos, 16);
    g.audio.play('burrow', this.pos);
  }
  endBurrow() {
    const b = this.burrow;
    if (!b) return;
    this.burrow = null;
    b.mesh.removeFromParent();
    b.mesh.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); });
    this.rig.root.visible = true;
    const g = this.game;
    g.explode(this.pos, 4.2, 45, this.team, this, { knock: 7, up: 9, quiet: true, hex: 0xc08a4a });
    g.fx.dust(this.pos, 20);
    g.audio.play('slam', this.pos, 0.8);
  }
  /** 变成火药桶：敌人打的是桶不是人；可以缓慢移动但不能开火。桶有固定血量，fuse 秒后自动引爆（不能提前引爆），被打爆也会提前炸 */
  startBarrel(hp, fuse) {
    const g = this.game;
    this.clearGear();
    const b = { hp, max: hp, t: fuse, fuse, flash: 0, mesh: buildProp('barrel') };
    b.mesh.position.copy(this.pos);
    g.scene.add(b.mesh);
    this.barrel = b;
    this.rig.root.visible = false;
    this.dash = null; this.rapid = null; this.reloadT = 0; this.burstLeft = 0;
    g.fx.dust(this.pos, 10);
    g.audio.play('fuse', this.pos);
    if (this.isPlayer) g.announce('变成火药桶！' + fuse + ' 秒后引爆', '', 1.6, 'small');
  }
  /** 结束火药桶形态；boom 为 true 时爆炸，并把自己炸上天 */
  endBarrel(boom) {
    const b = this.barrel;
    if (!b) return;
    this.barrel = null;
    this._dropMesh(b.mesh);
    this.rig.root.visible = true;
    if (!boom) return;
    const g = this.game;
    g.explode(this.pos, 6.5, 50, this.team, this, { knock: 10, up: 7, hex: 0xff7a2a });
    g.fx.dust(this.pos, 16);
    this.invuln = Math.max(this.invuln, 0.4);
    // 爆炸把自己也炸上天：之后几秒重力减半，滞空更久，方便从空中用手炮向下轰击
    this.vel.y = BARREL_LAUNCH_V; this.grounded = false; this.st.launchT = BARREL_AIR;
  }
  /** 火箭筒：先弯腰（这期间不能开弩），前摇结束后由 fireRocket 从背上发射 */
  startRocket() {
    const rig = this.rig, k0 = rig.bendK; // 当前弯下的程度：连发时接着这个姿势继续弯，不先直起身再弯
    this.rocketT = ROCKET_WINDUP;
    this.burstLeft = 0;
    rig.bend(ROCKET_BEND, ROCKET_WINDUP, ROCKET_HOLD);
    // smooth 的反函数：把弯下的程度换算回「已经弯了多久」，两段弯腰才能首尾相接
    if (k0 > 0.01) rig.bendT = ROCKET_WINDUP * (0.5 - Math.sin(Math.asin(1 - 2 * k0) / 3));
    if (k0 > 0.99) rig.bendHold = ROCKET_WINDUP + ROCKET_HOLD; // 已经弯到位：保持到这一发出膛
    this.game.audio.play('swing', this.pos, 0.7, 0.8);
  }
  /** 前摇结束：火箭从筒口沿直线飞向准星落点，筒口喷火、尾喷口向后喷出燃气 */
  fireRocket() {
    const g = this.game, c = this.cmd, rig = this.rig;
    rig.root.updateMatrixWorld(true);
    const m = rig.rocketMuzzle.getWorldPosition(_v), rear = rig.rocketRear.getWorldPosition(_w);
    _d.subVectors(c.aimPoint, c.aimOrigin);
    if (_d.lengthSq() < 1e-6) this.aimDir(_d);
    _d.normalize();
    // 筒口到落点的方向；落点太近（贴脸）时直接用准星方向
    _t.subVectors(c.aimPoint, m);
    if (_t.lengthSq() > 9) _d.copy(_t).normalize();
    // 贴墙站时筒口可能已经伸进墙里：从胸口到筒口被挡住就改从胸口出膛
    this.chest(_t);
    const lx = m.x - _t.x, ly = m.y - _t.y, lz = m.z - _t.z, ll = Math.hypot(lx, ly, lz);
    if (ll > 1e-3 && raycast(g.world.cols, _t.x, _t.y, _t.z, lx / ll, ly / ll, lz / ll, ll, 0, this.team)) _t.copy(this.chest(_t));
    else _t.copy(m);
    g.fx.burst(rear.x, rear.y, rear.z, 10, { dir: [-_d.x, -_d.y, -_d.z], speed: [3, 9], life: [0.25, 0.5], size: [0.25, 0.5], c0: [0.86, 0.84, 0.8, 0.55], drag: 2.5 });
    g.fx.muzzle(_t, _d, 0xffc060, 2.2);
    g.projectiles.spawn({
      kind: 'rocket', x: _t.x, y: _t.y, z: _t.z, dx: _d.x, dy: _d.y, dz: _d.z, speed: ROCKET_SPEED, gravity: 0, life: ROCKET_RANGE / ROCKET_SPEED,
      damage: ROCKET_DMG, headMul: 1, team: this.team, owner: this, radius: 0.22,
      splash: { r: ROCKET_R, dmg: ROCKET_DMG }, wake: 1, // 尾迹：火舌末端接一段连续的烟柱，尾部散成几团球状的烟
    });
    g.audio.play('rocket', this.pos);
    this.revealT = g.time + 2.5;
  }
  /** 收起所有装备（重生、阵亡、切换时调用），不触发任何效果 */
  clearGear() {
    this.beamOff(0.05); this.stopBeamSnd(); // 正在喷的激光收束，不留在原地；激光声也跟着收
    if (this.mech) this.dropMech(); // 骑着的机甲也一并收起
    if (this.armShield) this.lowerShield(true);
    if (this.mount) this.dismount();
    if (this.barrel) { this._dropMesh(this.barrel.mesh); this.barrel = null; this.rig.root.visible = true; }
    if (this.burrow) {
      this._dropMesh(this.burrow.mesh);
      this.burrow = null;
      this.rig.root.visible = true;
    }
    this.burstLeft = 0; this.burstT = 0; this.spin = null;
    this.ejectT = 0; // 弹射升空被打断（阵亡 / 重生 / 换职业）：喷气点火清零
    this.rocketT = 0;
    this.cannonT = 0; // 加农炮蓄力被打断（阵亡 / 重生）：前摇清零，动作收回
    this.rig.actT = -1; this.rig.actKind = '';
    if (this.rig.bendT >= 0) { this.rig.bendT = -1; this.rig.bendK = 0; }
    if (this.rig.windT >= 0) { this.rig.windT = -1; this.rig.windK = 0; }
    this.rig.blastT = -1; this.rig.blast = 0; // 后坐动作也收掉
  }
  _dropMesh(m) { if (!m) return; m.removeFromParent(); m.traverse((o) => { if (o.isMesh && o.geometry) o.geometry.dispose(); }); }
  knock(x, y, z) {
    const k = this.mech ? 0.25 : 1; // 机甲很沉：击退只有四分之一
    this.kb.x += x * k; this.kb.z += z * k;
    if (y > 0) { this.kb.y = Math.max(this.kb.y, y * k); if (this.kb.y > 1) this.grounded = false; }
  }

  // ---------- 机械哥斯拉（小鬼的骑乘机甲）----------
  /** 召唤机甲空投到身边并骑上去：机甲有自己的血量、武器与技能；骑乘期间小鬼的技能、大招与喷气背包全部停用。场上同时只能有一台，玩家在僵尸方时电脑僵尸不能召唤（见 mechAllowed） */
  mountMech() {
    const g = this.game;
    if (this.mech || this.mechCd > 0 || !this.cls.mech || !this.alive || !mechAllowed(g, this)) return;
    this.clearGear();
    this.mechSpot(); // 小鬼往哪边让开落点、机甲落在哪
    const rig = buildMech(g.scene.environment);
    const hpK = (g.settings && g.settings.hpMul) || 1, mechHp = Math.round(MECH.hp * hpK), mechShield = Math.round(MECH.shield * hpK); // 人物生命倍率（设置项）同样乘在机甲的血量与护盾上
    const m = this.mech = {
      rig, hp: mechHp, max: mechHp, shield: mechShield, shieldMax: mechShield, cd: [0, 0, 0], wing: MECH.wing.max,
      fly: false, thrust: false, glide: false, spread: false, breath: false, overT: 0,
      heat: new HeatTrail(g.scene, rig.vents), // 炮舱尾部散热：连成轨迹的热气（见 heat.js）
      // 原子吐息（玩家与电脑都有，见 atomicFx）：按住开火键的时长 holdT、续闪光灯的倒计时 lightT、结算伤害的倒计时 dmgT、声音句柄 atomicSnd 与上一次的状态 atomicState、这一次吐息已喷射的时长 fireT 与冷却剩余 atomicCd
      atomic: new AtomicBreath({ radius: MECH.atomic.radius, speed: MECH.atomic.speed, charge: MECH.atomic.charge, proxy: MECH.atomic.proxy, glow: MECH.atomic.glow, lights: false }), holdT: 0, lightT: 0, dmgT: 0, atomicSnd: null, atomicState: 'idle', fireT: 0, atomicCd: 0,
      tight: !this.mechFits(), // 在窄处召唤：先按小鬼的碰撞尺寸走，等走到装得下的地方再换成机甲的（见 move）
      keep: { ammo: this.ammo, reloadT: this.reloadT, scale: this.rig.root.scale.x },
      // 召唤动画（时间线见 MECH_T_*）：已经进行的时间、启动完成后经过的时间（头抬到准星角度的进度，见 update）、落下期间的朝向、小鬼让开落点的偏移与那里的地面高度、落点的位置与地面高度
      seqT: 0, wakeT: 0, yaw0: this.yaw, offX: this._spot.x, offZ: this._spot.z, offY: this._spot.y,
      startX: this.pos.x, startZ: this.pos.z, landX: this._spot.lx, landZ: this._spot.lz, landY: this._spot.ly, // 召唤动画期间机甲的落点（身后不够宽时在小鬼前方）与小鬼的起始位置
      hopped: false, leapt: false, braked: false, landed: false, seated: false, booted: false,
    };
    // 落地声与启动音的时长取自解码出来的采样：落地声（截短后的「砰」）响完、小鬼坐进座舱后立刻接启动音，启动音升速 10% 放完才交还操控（见 mechSeqFx）
    m.landDur = sampleDur(g.audio, 'mechLand', MECH_LAND_T); m.bootDur = sampleDur(g.audio, 'mechBoot', MECH_BOOT_T);
    m.bootAt = Math.max(MECH_T_SEAT, MECH_T_LAND + m.landDur); m.readyAt = m.bootAt + m.bootDur / MECH_BOOT_RATE;
    this.seqLock = true; // 召唤流程从这一刻起锁定指令（update 里每帧按 readyAt 复核）
    rig.bow(); // 头从召唤的这一帧起就是低垂的
    rig.root.position.set(this._spot.lx, this._spot.ly + MECH_H0, this._spot.lz);
    rig.root.rotation.y = this.yaw;
    g.scene.add(rig.root);
    if (m.atomic) g.scene.add(m.atomic.group);
    this.ammo = this.mag; this.reloadT = 0; this.fireCd = 0.3; this.streamT = 0; this.burstLeft = 0;
    this.dash = null; this.spin = null; this.rapid = null; this.jetOn = false;
    this.vel.set(0, 0, 0); this.kb.x = this.kb.y = this.kb.z = 0; // 原地待命：动画期间不滑行
    this.invuln = Math.max(this.invuln, m.readyAt); // 空投 + 登机 + 启动期间无敌
    // 落点不画地面环：硬边环太像地面上的标记，机甲从头顶砸下来本身就够显眼了
    g.audio.play('mechUp', this.pos, MECH_VOL.up, 0.8);
    if (this.isPlayer) g.announce('机械哥斯拉，空投！', '', 1.4, 'small');
  }
  /**
  /**
  /**
   * 召唤机甲时小鬼往哪边让开落点、机甲落在哪：优先让到机甲的身后偏左（镜头就在这一侧，看得最清楚），那边有墙或高台就换一个更空的方向。
   * 身后有尾巴和展开的翅膀，让开的距离不能缩短；身后不够宽就把机甲的落点往前挪（挪到小鬼前方），前面也装不下才缩短距离。
   * 结果写在 this._spot：让开的位置相对落点的水平偏移与那里的地面高度、落点往前挪了多少（shift）、落点的位置与地面高度
   */
  mechSpot() {
    const cols = this.game.world.cols, sy = Math.sin(this.yaw), cy = Math.cos(this.yaw), y = this.pos.y + 0.6;
    // 候选方向（机甲局部坐标：x 正 = 机甲左侧，z 负 = 机甲身后）与偏好
    const cand = [[0.444, -0.896, 1], [-0.444, -0.896, 0.85], [0.5, -0.866, 0.5], [-0.5, -0.866, 0.45]];
    let bx = cy, bz = -sy, bestScore = -1e9, bestFree = 0, bestBack = 0.896;
    for (const [lx, lz, pref] of cand) {
      const n = Math.hypot(lx, lz), dx = (lx * cy + lz * sy) / n, dz = (-lx * sy + lz * cy) / n;
      const h = raycast(cols, this.pos.x, y, this.pos.z, dx, 0, dz, MECH_OFF + 0.5, 2, this.team);
      const free = h ? h.t : MECH_OFF + 0.5;
      const gh = groundAt(cols, this.pos.x + dx * MECH_OFF, this.pos.z + dz * MECH_OFF, this.pos.y, this._dim.hitR, this.team);
      const score = pref * 0.6 + Math.min(free, MECH_OFF + 0.4) / (MECH_OFF + 0.4) * 2 - Math.min(1, Math.abs(gh - this.pos.y) / 0.4) * 1.5;
      if (score > bestScore) { bestScore = score; bx = dx; bz = dz; bestFree = free; bestBack = -lz / n; }
    }
    // 身后不够宽：落点往前挪，挪到让开的位置离墙还有半步为止；前面也得装得下机甲（留出机身半径再多一点）
    let shift = Math.max(0, MECH_OFF + 0.35 - bestFree) / bestBack;
    const hf = raycast(cols, this.pos.x, y, this.pos.z, sy, 0, cy, shift + 1.3, 2, this.team);
    if (hf) shift = Math.max(0, Math.min(shift, hf.t - 1.3));
    // 落点与脚下不在同一层（台阶、悬崖边）就不挪了
    if (shift > 0 && Math.abs(groundAt(cols, this.pos.x + sy * shift, this.pos.z + cy * shift, this.pos.y, this._dim.hitR, this.team) - this.pos.y) >= 1) shift = 0;
    const d = clamp(bestFree + shift * bestBack - 0.35, 1.2, MECH_OFF);
    const lx = this.pos.x + sy * shift, lz = this.pos.z + cy * shift;
    const gh = groundAt(cols, lx + bx * d, lz + bz * d, this.pos.y, this._dim.hitR, this.team);
    const lh = shift > 0 ? groundAt(cols, lx, lz, this.pos.y, this._dim.hitR, this.team) : this.groundH;
    this._spot = { x: bx * d, z: bz * d, y: Math.abs(gh - this.pos.y) < 1 ? gh : this.pos.y, shift, lx, lz, ly: Math.abs(lh - this.pos.y) < 1 ? lh : this.pos.y };
  }
  /**
  /**
   * 召唤动画里小鬼的显示位置（逻辑位置不动，机甲就落在那里）：先一小跳让到机甲身后，再喷气跃起、翻着跟头越过机甲的后背，
   * 一头扎进收起座舱盖的座舱井里。t = 动画已经进行的时间，mechYaw = 机甲当前的朝向，base = 机甲脚底的高度
   */
  mechBoarding(t, mechYaw, base) {
    const mc = this.mech, r = this.rig.root, q = this.rig;
    const hop = clamp((t - MECH_T_HOP_AT) / MECH_T_HOP, 0, 1), e = smooth(hop);
    const sx = lerp(mc.startX, mc.landX + mc.offX, e), sz = lerp(mc.startZ, mc.landZ + mc.offZ, e), sy = lerp(this.visY, mc.offY, e); // 从原地跳到机甲身后的让开点
    const face = Math.atan2(-mc.offX, -mc.offZ); // 面向机甲
    if (t < MECH_T_JUMP_AT) {
      r.position.set(sx, sy + Math.sin(hop * Math.PI) * 0.55, sz);
      r.rotation.set(0, this.yaw + angleDelta(this.yaw, face) * e, 0, 'XYZ');
      return;
    }
    const u = clamp((t - MECH_T_JUMP_AT) / MECH_T_JUMP, 0, 1);
    mc.rig.cockpit.getWorldPosition(_v); // 座舱的世界位置（机甲落地后还会压一下身子，位置跟着它走）
    const sc = lerp(mc.keep.scale, 0.8, smooth(u)); // 坐进座舱时缩小一圈，免得头盔比机甲的头还宽
    const hc = this._dim.topH * 0.5 * sc, y0 = mc.offY + this._dim.topH * 0.5 * mc.keep.scale;
    const top = base + MECH_BOARD_TOP, seat = _v.y - MECH_SEAT_DIP + hc; // 身体中心：弧顶 / 坐进座舱井之后
    // 身体中心的轨迹：水平方向分三段（升高时只挪一小段 → 在弧顶越过机甲后背 → 俯冲进座舱），相邻两段首尾的速度接得上
    let s, cy;
    if (u < MECH_T_RISE) {
      const x = u / MECH_T_RISE;
      s = herm(x, 0, 0.2, 0, MECH_S_V1 * MECH_T_RISE);
      cy = y0 + (top - y0) * (1 - Math.pow(1 - x, 1.6)); // 喷气：起跳时最快，越往上越慢
    } else if (u < MECH_T_CRUISE) {
      const x = (u - MECH_T_RISE) / (MECH_T_CRUISE - MECH_T_RISE);
      s = herm(x, 0.2, 0.66, MECH_S_V1 * (MECH_T_CRUISE - MECH_T_RISE), MECH_S_V2 * (MECH_T_CRUISE - MECH_T_RISE));
      cy = top;
    } else {
      const x = (u - MECH_T_CRUISE) / (1 - MECH_T_CRUISE), g = 0.4 * x + 0.6 * x * x * (3 - 2 * x);
      s = herm(x, 0.66, 1, MECH_S_V2 * (1 - MECH_T_CRUISE), 0);
      cy = seat + (top - seat) * (1 - g);
    }
    const cx = lerp(mc.landX + mc.offX, _v.x, s), cz = lerp(mc.landZ + mc.offZ, _v.z, s);
    const flip = TAU * smooth(clamp((u - 0.03) / 0.45, 0, 1)) + 1.15 * smooth(clamp((u - 0.46) / 0.14, 0, 1)) * (1 - smooth(clamp((u - 0.72) / 0.22, 0, 1))); // 前空翻一周，俯冲时再压低身子
    const yw = face + angleDelta(face, mechYaw) * smooth(clamp((u - 0.6) / 0.4, 0, 1)); // 落座时转成机甲的朝向
    const hz = -hc * Math.sin(flip); // 空翻绕身体中心转：脚底在中心的下方 hc 处
    r.position.set(cx + hz * Math.sin(yw), cy - hc * Math.cos(flip), cz + hz * Math.cos(yw));
    r.rotation.set(flip, yw, 0, 'YXZ');
    r.scale.setScalar(sc);
    const seated = u > 0.88; // 钻进座舱井之后收起手脚（腰以下埋在井里，手里的枪收起来，免得戳出座舱盖）
    q.legL.group.visible = q.legR.group.visible = q.armL.group.visible = q.armR.group.visible = !seated;
  }
  /** 召唤动画的特效与音效：下落的尾迹、反推点火、砸地、坐进座舱、启动。t = 动画已经进行的时间。操控在启动音放完（mc.readyAt）之后才交还 */
  mechSeqFx(t) {
    const g = this.game, mc = this.mech, my = mc.rig.root.position.y, p = _v.set(mc.landX, mc.landY, mc.landZ);
    if (!mc.hopped && t >= MECH_T_HOP_AT) { mc.hopped = true; g.audio.play('jump', this.pos, 1.0); }
    if (!mc.leapt && t >= MECH_T_JUMP_AT) { mc.leapt = true; g.audio.play('jump', this.pos, 1.4, 1.2); }
    if (t < MECH_T_LAND) {
      // 尾迹：机甲身后拖出一道火星与烟，从天上一直连到落点
      for (let i = 0; i < 3; i++) g.fx.p({ add: true, x: p.x + rand(-0.55, 0.55), y: my + rand(0.4, 4.4), z: p.z + rand(-0.55, 0.55), vx: rand(-0.8, 0.8), vy: rand(1, 5), vz: rand(-0.8, 0.8), life: rand(0.22, 0.5), s0: rand(0.35, 0.7), s1: 0.04, c0: [1, 0.72, 0.34, 0.6], c1: [1, 0.36, 0.08, 0] });
      if (Math.random() < 0.7) g.fx.p({ x: p.x + rand(-0.4, 0.4), y: my + rand(2, 4.4), z: p.z + rand(-0.4, 0.4), vx: rand(-0.5, 0.5), vy: rand(0.5, 2), vz: rand(-0.5, 0.5), life: rand(0.5, 0.9), s0: 0.7, s1: 1.9, c0: [0.86, 0.86, 0.9, 0.28], c1: [0.86, 0.86, 0.9, 0] });
      if (t >= MECH_T_FALL && t < MECH_T_FALL + MECH_T_BRAKE + 0.05) {
        if (!mc.braked) { mc.braked = true; g.fx.flash(_d.set(p.x, my + 2, p.z), 0x9fdcff, 40, 0.3, 22); } // 反推点火
        g.audio.play('jet', this.pos, 1.2, 0.7); // 反推点火：喷气声保持原来的音量（不放大）
        if (my - mc.landY < 3.2 && Math.random() < 0.8) g.fx.dust(_d.set(p.x + rand(-1.3, 1.3), mc.landY, p.z + rand(-1.3, 1.3)), 1); // 气流吹起的尘土
      }
    }
    if (!mc.landed && t >= MECH_T_LAND) {
      // 砸地：落地声只响「砰」的一下；启动音排在落地声响完、且小鬼坐进座舱之后（两者取晚的那个）——两个声音首尾相接、不重叠；启动音升速 10% 播放，放完（readyAt）才交还操控
      mc.landed = true; mc.bootAt = Math.max(MECH_T_SEAT, t + mc.landDur); mc.readyAt = mc.bootAt + mc.bootDur / MECH_BOOT_RATE;
      this.mechLand(true);
      g.audio.play('mechBoot', this.pos, 1, MECH_BOOT_RATE, mc.bootAt - t, this.isPlayer, true); // 自己的启动音播放期间压低背景音乐（和原子吐息一样）
    }
    if (!mc.seated && t >= MECH_T_SEAT) { mc.seated = true; g.audio.play('mechThud', this.pos, MECH_VOL.thud, 1.1); }
    if (!mc.booted && t >= mc.bootAt) { mc.booted = true; mc.rig.flash = 0.1; g.fx.flash(this.pos, 0xffb060, 30, 0.3, 18); } // 启动音响起：全身闪一下
  }
  /** 机甲的碰撞体（半径 MECH.dim.hitR、高 MECH.dim.colH）在当前位置装不装得下 */
  mechFits() {
    const cols = this.game.world.cols, list = cols.list, fy = Math.max(0, this.pos.y), r = MECH.dim.hitR, h = MECH.dim.colH, team = this.team;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c.move || c.kind >= 2 || (c.team && c.team === team)) continue; // 屋顶另由 ceilAt 判断
      if (c.y1 <= fy + STEP_H || c.y0 >= fy + h) continue;
      const rx = this.pos.x - c.x, rz = this.pos.z - c.z;
      if (c.kind === 0) {
        const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
        const ex = lx - clamp(lx, -c.hx, c.hx), ez = lz - clamp(lz, -c.hz, c.hz);
        if (ex * ex + ez * ez < r * r) return false;
      } else if (rx * rx + rz * rz < (r + c.r) * (r + c.r)) return false;
    }
    return ceilAt(cols, this.pos.x, this.pos.z, fy, fy + h, team) === Infinity;
  }
  /** 空投落地：压一下身子，震起一圈尘土。exact 为真时落地声按原速播放（不做随机变调），时长固定 */
  mechLand(exact = false) {
    const g = this.game;
    if (!this.mech) return;
    this.mech.rig.act('slam');
    const p = _v.set(this.mech.landX, this.mech.landY, this.mech.landZ);
    g.fx.dust(p, 22);
    g.fx.shock(p, 0.5, 4.4, 0.4, 0xffb060, 0.6);
    g.audio.play('mechLand', this.pos, 1.0, 1.0, 0, false, exact);
    if (this.isPlayer) g.player.onBlast(0.5);
  }
  /** 收起机甲（阵亡、重生、切换职业时由 clearGear 调用）：不触发任何效果，只把模型收走；召唤进入冷却 */
  dropMech() {
    const m = this.mech;
    if (!m) return;
    this.mech = null;
    m.rig.dispose();
    if (m.heat) m.heat.dispose();
    if (m.atomic) m.atomic.dispose();
    if (m.atomicSnd) m.atomicSnd.dispose();
    const r = this.rig;
    r.legL.group.visible = r.legR.group.visible = r.armL.group.visible = r.armR.group.visible = true;
    r.root.scale.setScalar(m.keep.scale);
    r.root.rotation.set(0, this.yaw, 0); // 座舱留在根节点上的欧拉角清掉（见 update）：阵亡 / 换职业时 update 不一定立刻跑到这一行
    this.mechCd = this.cls.mech ? this.cls.mech.cd : 0;
    this.ammo = m.keep.ammo; this.reloadT = m.keep.reloadT; // 回到小鬼自己的武器：弹匣恢复成上机甲之前的
    this.jetOn = false; this.ejectT = 0;
  }
  /** 机甲被击毁 / 主动下机：小鬼从座舱里向上弹射，喷气背包点着火托着升空（期间重力只算 EJECT_G，见 move），落地后恢复成普通跳跃 */
  ejectImp() {
    // 骑乘时逻辑位置在机甲脚下、模型在座舱里（座舱在机甲身后偏上，见 update）：弹射的起点对齐到座舱，镜头与碰撞也跟着过来
    const rp = this.rig.root.position;
    if (rp.y > this.pos.y) { this.pos.set(rp.x, Math.min(rp.y, FLY_CEIL), rp.z); this.visY = this.pos.y; this.visV = 0; } // 起点不高于飞行高度上限（机甲贴着上限时，座舱在上限之上）
    this.vel.x *= EJECT_KEEP; this.vel.z *= EJECT_KEEP; // 水平速度收掉大半：弹射是往上窜
    // 离飞行高度上限越近弹得越低：初速度按点火期间的重力（EJECT_G）折算，上升高度不会超过剩下的空间，到顶时就不再往上窜
    this.vel.y = Math.min(EJECT_V, Math.sqrt(2 * GRAVITY * EJECT_G * Math.max(0, FLY_CEIL - this.pos.y))); this.grounded = false;
    this.ejectT = EJECT_T;
  }
  /** 主动下机（E）：机甲收起，小鬼从座舱里弹射升空（见 ejectImp），召唤进入冷却 */
  dismountMech() {
    if (!this.mech) return;
    const g = this.game;
    g.fx.dust(this.pos, 10); // 机甲收起的尘土：还在脚下的位置
    g.audio.play('mechDown', this.pos, MECH_VOL.down);
    this.dropMech();
    this.ejectImp();
    this.invuln = Math.max(this.invuln, 0.4);
    if (this.isPlayer) g.announce('机甲已收回', '', 1.0, 'small');
  }
  /** 机甲被击毁：原地爆炸并把小鬼弹射出去，召唤进入冷却 */
  breakMech() {
    const g = this.game, p = this.pos;
    if (!this.mech) return;
    this.dropMech();
    g.explode(_mb.set(p.x, p.y + 1.5, p.z), 5, 40 * this.dmgMul(), this.team, this, { knock: 8, up: 6, hex: 0xff7a30, sfx: 'boom', vol: MECH_VOL.boom });
    g.fx.burst(p.x, p.y + 2, p.z, 30, { speed: [4, 12], up: 1.4, life: [0.5, 1.1], size: [0.3, 0.7], c0: [1, 0.6, 0.2, 0.95], grav: 6, drag: 1 });
    this.ejectImp(); // 爆炸在脚下炸完，再把小鬼从座舱里弹上去
    this.invuln = Math.max(this.invuln, 0.8);
    if (this.isPlayer) { g.announce('机甲被击毁！', '', 1.4, 'small bad'); g.player.onBlast(0.6); }
  }
  /**
   * 机甲的护盾被打中：命中点附近亮起一片蜂窝护盾并向外扩散（见 mechshield.js），反馈和打在手臂屏障上一样（火花；玩家攻击者看到带护盾标识的灰色数字，见 shieldHitFx）。
   * 子弹给出命中点（info.x/y/z），其余伤害取来源所在的方向（爆炸中心 / 攻击者）；都没有就按机甲正前方算。
   */
  mechShieldHit(amount, attacker, info) {
    const sh = this.mech.rig.shield;
    if (!sh) return;
    const src = info.x !== undefined ? _v.set(info.x, info.y, info.z)
      : info.pos || (attacker && attacker !== this ? attacker.pos : _v.set(this.pos.x + Math.sin(this.yaw) * 2, this.pos.y + MECH.dim.bodyH * 0.6, this.pos.z + Math.cos(this.yaw) * 2));
    sh.hit(src, _t);
    this.shieldHitFx(_t.x, _t.y, _t.z, amount, attacker, 0x8fd8ff);
  }
  /** 机甲的技能（骑乘时 Shift 震地践踏）：下标对应 MECH.skills */
  useMechSkill(i) {
    const m = this.mech, a = MECH.skills[i];
    if (!m || !a || m.cd[i] > 0) return;
    m.cd[i] = a.cd;
    a.fn(this, this.game);
    if (this.isPlayer) this.game.audio.play('ability');
  }

  tickStatus(dt) {
    const st = this.st, g = this.game;
    let ended = null;
    for (const k of ['burnT', 'slowT', 'stunT', 'blindT', 'shieldT', 'hasteT', 'powerT', 'rateT', 'infT', 'jumpT', 'linkT', 'launchT', 'rocketT']) {
      if (st[k] <= 0) continue;
      st[k] = Math.max(0, st[k] - dt);
      if (st[k] <= 0 && END_CUE[k] && !ended) ended = k;
    }
    if (ended) this.endCue(END_CUE[ended]);
    if (st.slowT <= 0) st.slowMul = 1;
    if (st.jumpT <= 0) st.jumpMul = 1;
    if (st.linkT <= 0) st.linkMul = 1;
    if (st.jumpT > 0 && Math.random() < dt * 12) {
      g.fx.p({ add: true, x: this.pos.x + rand(-0.35, 0.35), y: this.pos.y + rand(0.1, 0.5), z: this.pos.z + rand(-0.35, 0.35), vy: rand(0.8, 2), life: 0.45, s0: 0.24, s1: 0.02, c0: [0.56, 0.88, 0.35, 0.9] });
    }
    if (st.linkT > 0 && Math.random() < dt * 10) {
      const a = rand(Math.PI * 2);
      g.fx.p({ add: true, x: this.pos.x + Math.cos(a) * 0.6, y: this.pos.y + rand(0.3, 1.5), z: this.pos.z + Math.sin(a) * 0.6, vy: 0.8, life: 0.5, s0: 0.2, s1: 0.02, c0: [0.45, 0.85, 1, 0.85] });
    }
    if (st.burnT > 0) {
      st.burnAcc += st.burnDps * dt;
      if (st.burnAcc >= 1) { const d = Math.floor(st.burnAcc); st.burnAcc -= d; this.takeDamage(d, st.burnBy, { kind: 'burn', dot: true }); }
      if (Math.random() < dt * 14) {
        g.fx.p({ add: true, x: this.pos.x + rand(-0.3, 0.3), y: this.pos.y + rand(0.4, 1.6), z: this.pos.z + rand(-0.3, 0.3), vy: rand(1, 2.5), life: 0.4, s0: 0.35, s1: 0.05, c0: [1, 0.7, 0.2, 0.9], c1: [1, 0.2, 0, 0] });
      }
    }
    if (st.shieldT > 0 && Math.random() < dt * 8) {
      const a = rand(Math.PI * 2);
      g.fx.p({ add: true, x: this.pos.x + Math.cos(a) * 0.7, y: this.pos.y + rand(0.3, 1.6), z: this.pos.z + Math.sin(a) * 0.7, vy: 0.6, life: 0.5, s0: 0.22, s1: 0.02, c0: [1, 0.95, 0.6, 0.8] });
    }
    if (st.powerT > 0 && Math.random() < dt * 20) { // 强化：身上不断蹿起橙红的火星
      g.fx.p({ add: true, x: this.pos.x + rand(-0.4, 0.4), y: this.pos.y + rand(0.2, 1.5), z: this.pos.z + rand(-0.4, 0.4), vy: rand(1.2, 2.6), life: rand(0.35, 0.6), s0: rand(0.2, 0.34), s1: 0.03, c0: [1, 0.45, 0.18, 0.9], c1: [1, 0.15, 0.05, 0] });
    }
    if (st.hasteT > 0 && Math.random() < dt * 22 && Math.hypot(this.vel.x, this.vel.z) > 2) { // 加速：跑动时身后拖出一道道白色的风痕
      g.fx.p({ add: true, x: this.pos.x + rand(-0.3, 0.3), y: this.pos.y + rand(0.3, 1.3), z: this.pos.z + rand(-0.3, 0.3), vx: -this.vel.x * 0.25, vz: -this.vel.z * 0.25, life: 0.3, s0: 0.2, s1: 0.03, c0: [0.8, 0.93, 1, 0.7] });
    }
    if (st.infT > 0 && Math.random() < dt * 14) { // 无限弹药：枪口周围闪着金色的光点
      g.fx.p({ add: true, x: this.muzzle.x + rand(-0.25, 0.25), y: this.muzzle.y + rand(-0.2, 0.25), z: this.muzzle.z + rand(-0.25, 0.25), vy: rand(0.3, 0.9), life: rand(0.25, 0.45), s0: 0.16, s1: 0.02, c0: [1, 0.85, 0.3, 0.9] });
    }
    if (this.rapid && Math.random() < dt * 20) { // 针雨：身边不断迸出针刺状的火花
      const a = rand(Math.PI * 2), r = rand(0.3, 0.8);
      g.fx.p({ add: true, x: this.pos.x + Math.cos(a) * r, y: this.pos.y + rand(0.5, 1.9), z: this.pos.z + Math.sin(a) * r, vx: Math.cos(a) * 2.5, vy: rand(1.5, 3.5), vz: Math.sin(a) * 2.5, life: rand(0.2, 0.35), s0: 0.16, s1: 0.02, c0: [1, 0.94, 0.72, 0.9] });
    }
    if (st.slowT > 0 && Math.random() < dt * 10) {
      g.fx.p({ add: false, x: this.pos.x + rand(-0.4, 0.4), y: this.pos.y + rand(0.2, 1.4), z: this.pos.z + rand(-0.4, 0.4), vy: -0.4, life: 0.5, s0: 0.2, s1: 0.05, c0: [0.85, 0.95, 1, 0.8] });
    }
    // 玩家：8 秒没受伤后开始缓慢回血（每秒 5 点，整数累积，受伤立即清零重新计时）
    if (this.isHuman && this.hp < this.maxHp && g.time - this.lastHurt >= REGEN_DELAY) {
      this.regenAcc += REGEN_RATE * dt;
      if (this.regenAcc >= 1) { const d = Math.floor(this.regenAcc); this.regenAcc -= d; this.hp = Math.min(this.maxHp, this.hp + d); }
    } else this.regenAcc = 0;
    // 豌豆风暴：身上环绕的雷电——电弧不断在身周窜动，并自动电击贴上来的敌人
    if (this.charged) {
      if (Math.random() < dt * 30) {
        const a0 = rand(Math.PI * 2), a1 = a0 + rand(0.8, 2.2), r0 = rand(0.5, 0.95), r1 = rand(0.5, 0.95);
        g.fx.bolt(this.pos.x + Math.cos(a0) * r0, this.pos.y + rand(0.3, 1.5), this.pos.z + Math.sin(a0) * r0,
          this.pos.x + Math.cos(a1) * r1, this.pos.y + rand(0.3, 1.5), this.pos.z + Math.sin(a1) * r1, { segs: 6, w: 0.04, life: 0.14, jitter: 0.28, minPx: 2.2, maxPx: 6, fork: 0.3, glow: 6 });
      }
      this.zapT -= dt;
      if (this.zapT <= 0) {
        this.zapT = SHOCK_GAP;
        const near = [];
        for (const c of g.chars) {
          if (!c.alive || c.team === this.team || c.burrow) continue;
          const d = Math.hypot(c.pos.x - this.pos.x, c.pos.z - this.pos.z);
          if (d <= SHOCK_R && Math.abs(c.pos.y - this.pos.y) < 3) near.push([d, c]);
        }
        near.sort((a, b) => a[0] - b[0]);
        for (const [, c] of near.slice(0, SHOCK_MAX)) { // 最近的几个敌人各挨一下
          c.chest(_v);
          g.fx.bolt(this.pos.x, this.pos.y + this.bodyH * 0.7, this.pos.z, _v.x, _v.y, _v.z, { segs: 7, w: 0.05, life: 0.15, jitter: 0.28, minPx: 2.5, maxPx: 6.5, fork: 0.5, glow: 6 });
          c.takeDamage(SHOCK_ZAP, this, { kind: 'shock', pos: this.pos });
        }
        if (near.length) g.audio.play('zap', this.pos, 0.8, rand(0.9, 1.15));
      }
    }
  }

  // ---------- 主更新 ----------
  update(dt) {
    const g = this.game;
    this.frameDt = dt; // 开火冷却结转零头时用（见 shoot）
    if (!this.alive) {
      this.deadT += dt;
      if (this.deadT < 2.4) {
        this.rig.update(dt, { speed: 0, grounded: true, pitch: 0, dead: true, time: g.time, stun: false });
        if (this.deadT > 1.6) this.rig.root.position.y = this.pos.y - (this.deadT - 1.6) * 1.4;
      } else if (this.rig.root.visible) this.rig.root.visible = false;
      return;
    }
    this.invuln = Math.max(0, this.invuln - dt);
    this.tickStatus(dt);
    if (this.brain) this.brain.update(dt);
    const mc = this.mech, seq = !!mc && mc.seqT < mc.readyAt; // 召唤流程进行中：空投 → 登机 → 落地声 → 启动音（时间线见 MECH_T_* 与 mechSeqFx）
    const t = seq ? mc.seqT : -1;
    this.seqLock = seq;
    if (seq) { // 期间指令锁定、机甲无敌：玩家和电脑都一样
      const k = this.cmd;
      k.move.set(0, 0); k.jump = false; k.sprint = false; k.fire = false; k.ads = false; k.reload = false;
      k.ab[0] = k.ab[1] = k.ult = k.mech = false;
      this.invuln = Math.max(this.invuln, mc.readyAt - t);
    }
    this.seqAir = seq && ((t >= MECH_T_HOP_AT && t < MECH_T_HOP_AT + MECH_T_HOP) || (t >= MECH_T_JUMP_AT && t < MECH_T_SEAT)); // 小鬼腾空：收起双腿
    this.seqJet = seq && t >= MECH_T_JUMP_AT && t < MECH_T_JUMP_AT + MECH_T_JUMP * (MECH_T_RISE + 0.08); // 起跳喷气：只喷升高这一段
    if (this.ejectT > 0) this.ejectT = Math.max(0, this.ejectT - dt); // 弹射升空：喷气背包点火的倒计时（见 ejectImp）
    const c = this.cmd, stunned = this.st.stunT > 0;
    this.yaw = c.aimYaw; this.pitch = c.aimPitch;
    this.move(dt, stunned);
    this.weapon(dt, stunned);
    if (g.net && g.net.role === 'host') g.net.noteEdges(this); // 联机：记下这一拍按下的技能键（电脑的键是它自己的大脑刚按下的，preStep 看不到）
    this.abilities(dt, stunned);
    if (this.rocketT > 0) { this.rocketT -= dt; if (this.rocketT <= 0) this.fireRocket(); }
    if (this.cannonT > 0) { this.cannonT -= dt; if (this.cannonT <= 0) this.fireCannon(); else this.cannonCharge(dt); }

    this.updateGear(dt);
    // 电脑：5 秒没受伤后快速回血（每秒 12% 最大生命）。人类不走这条，按 8 秒 / 每秒 5 点的慢回血（见 tickStatus）。客人：血量以房主的快照为准
    if (!this.isHuman && !g.guest && g.time - this.lastHurt > 5 && this.hp < this.maxHp) this.hp = Math.min(this.maxHp, this.hp + this.maxHp * 0.12 * dt);
    // 大招自然充能：人类按设置里的倍率（默认 x1），电脑不变；造成伤害换来的充能同样按倍率（见 addUlt）；职业自己的充能倍率（cls.ultCharge，玉米投手 1.15）对玩家和电脑都生效
    this.ult = Math.min(100, this.ult + dt * 0.55 * (this.isHuman ? (g.settings.ultRate || 1) : 1) * ((this.cls && this.cls.ultCharge) || 1));
    const ps = this.cls.passive;
    if (ps) {
      this.passiveAcc += dt;
      if (this.passiveAcc >= 0.5) {
        this.passiveAcc -= 0.5;
        for (const a of g.chars) {
          if (a.alive && a.team === this.team && a !== this && a.hp < a.maxHp && a.pos.distanceTo(this.pos) < ps.radius) { a.heal(ps.hps * 0.5, this); g.fx.heal(a.pos, 0xfff3a8, 1); }
        }
      }
    }

    const sp = Math.hypot(this.vel.x, this.vel.z);
    this.updateVis(dt); // 模型显示高度：台阶处平滑跟随（说明见 updateVis）
    if (this.spin) this.updateSpin(dt, stunned);
    // 旋转扫射：身体朝向 = 瞄准方向 + 转角，脚下每转一圈颠一下
    const bob = this.spin ? Math.abs(Math.sin(this.spin.a)) * 0.07 : 0;
    this.rig.root.position.set(this.pos.x, this.visY + (this.mount ? MOUNT_RAISE : 0) + bob, this.pos.z);
    // 根节点只留偏航：骑乘时它的朝向是照着座舱的世界矩阵整体设的（见下面），而欧拉角分解在 |yaw| > 90° 时会给出 (±π, π - yaw, ±π) 这种等价写法；
    // 下机后若只改 y，x / z 上的 ±π 还留着，模型就成了镜像朝向（镜头朝前、模型朝侧面）
    this.rig.root.rotation.set(0, this.yaw + (this.spin ? this.spin.a : 0), 0);
    if (this.rig.rocketTip) this.rig.rocketLoaded = this.abCd[1] <= 0 || this.rocketT > 0; // 弯腰到位前弹头还露在筒口，出膛后才缩回去
    // 浮空倾斜用：方向键与实际速度在身体前后 / 左右方向上的分量（-1~1）。方向键占大头（按下去立刻有反应），速度占小头（松开后还会滑行一小段，身体跟着滑行方向慢慢回正）
    const sy = Math.sin(this.yaw), cy = Math.cos(this.yaw), vmax = (this.mech ? MECH.speed : this.cls.speed) || 1;
    const fwd = clamp(c.move.x * sy + c.move.y * cy + 0.5 * (this.vel.x * sy + this.vel.z * cy) / vmax, -1, 1);
    const side = clamp(-c.move.x * cy + c.move.y * sy + 0.5 * (-this.vel.x * cy + this.vel.z * sy) / vmax, -1, 1);
    this.brakeT = Math.max(0, this.brakeT - dt);
    this.rig.spin = this.rev; // 加特林转速：骨架用它转枪管
    // 小鬼自己的骨架：骑在机甲上时坐进驾驶舱、手脚不摆动；召唤动画里腾空（seqAir）收起双腿、起跳时喷气（seqJet）；弹射升空（ejectT）时喷气背包点着火
    this.rig.update(dt, { speed: mc ? 0 : sp, grounded: this.grounded && !this.seqAir, pitch: this.pitch, dead: false, time: g.time, stun: stunned, jet: this.jetOn || this.seqJet || this.ejectT > 0, fuel: this.ejectT > 0 ? 1 : this.maxFuel ? this.fuel / this.maxFuel : 1, spin: !!this.spin, dash: !!this.dash, fwd, side, ground: this.groundH, land: this.landV, brake: this.brakeT > 0, brakeF: this.brakeF, brakeS: this.brakeS, reload: this.reloadT > 0 ? Math.max(0.001, clamp(1 - this.reloadT / (this.reloadDur || this.reloadT || 1), 0, 1)) : 0, airStep: this.st.rocketAir > 0 });
    this.landV = 0;
    this.rig.root.updateMatrixWorld(true);
    this.rig.muzzle.getWorldPosition(this.muzzle);
    if (mc && this.mech) { // 这一帧里机甲已经收起（主动下机 / 被击毁，this.mech 变成 null）：模型已销毁，座舱跟随与原子吐息都跳过
      // 机甲：空投落地、展翼 / 吐息 / 行走；小鬼的模型跟着驾驶舱走，枪口换成机甲的嘴
      const rig = mc.rig;
      const shifted = mc.landX !== mc.startX || mc.landZ !== mc.startZ; // 落点被身后的墙挤到了小鬼前方
      let dy = 0, yaw = this.yaw, speed = sp, pitch = this.pitch, fly = mc.fly, thrust = mc.thrust, wings = mc.fly, canopy = false, grounded = this.grounded, mf = fwd, ms = side;
      if (seq) {
        // 召唤动画：机甲自由下落 → 喷口反推减速 → 砸地；座舱盖收起、翅膀张着，等小鬼跳进来
        dy = mechDropY(t);
        if (shifted && t >= MECH_T_HOP_AT) { // 落点在小鬼前方：逻辑位置在登机过程中平滑挪过去（模型位置由 mechBoarding 决定，不受影响）
          const k = smooth(clamp((t - MECH_T_HOP_AT) / (MECH_T_SEAT - MECH_T_HOP_AT), 0, 1));
          this.pos.x = lerp(mc.startX, mc.landX, k); this.pos.z = lerp(mc.startZ, mc.landZ, k);
        }
        const braking = t >= MECH_T_FALL && t < MECH_T_FALL + MECH_T_BRAKE + 0.05;
        fly = t < MECH_T_FALL + MECH_T_BRAKE * 0.6; // 砸地之前把腿放下来
        thrust = braking;
        wings = t < MECH_T_SEAT + 0.04; // 登机期间翅膀张着（小鬼要从翅膀根部的后上方翻进座舱），坐进去之后才收
        canopy = t >= MECH_T_FALL + 0.04 && t < MECH_T_SEAT; // 机甲还在半空时座舱盖就收起来
        speed = 0; pitch = 0; mf = 0; ms = 0; grounded = t >= MECH_T_LAND;
        yaw = t < MECH_T_SEAT ? mc.yaw0 : mc.yaw0 + angleDelta(mc.yaw0, this.yaw) * smooth((t - MECH_T_SEAT) / MECH_T_BOOT); // 落下期间朝向固定，登机后转向瞄准方向
      }
      // 头：启动完成（交还操控）之前一直低垂，之后用 MECH_WAKE_T 秒抬到准星角度（俯仰按同一条曲线从 0 过渡到瞄准角）
      if (seq) mc.wakeT = 0; else if (mc.wakeT < MECH_WAKE_T) { mc.wakeT += dt; pitch = this.pitch * (1 - mechNod(false, mc.wakeT)); }
      const nod = mechNod(seq, mc.wakeT);
      // 召唤时落在脚下的地面上（哪怕小鬼自己还在半空）；平时跟显示高度走（上下台阶时是平滑的）
      const base = seq ? (t < MECH_T_LAND || !this.grounded || shifted ? mc.landY : this.visY) : this.visY;
      rig.root.position.set(seq ? mc.landX : this.pos.x, base + dy, seq ? mc.landZ : this.pos.z);
      rig.root.rotation.y = yaw;
      rig.update(dt, { speed, grounded, pitch, time: g.time, fly, thrust, wings, canopy, nod, fuel: seq ? 1 : mc.wing / MECH.wing.max, ground: this.groundH, breath: mc.breath, over: mc.overT > 0, fwd: mf, side: ms, stun: stunned });
      rig.shield.update(dt, mc.shield > 0); // 护盾：护盾被打破后，残留的护盾片淡出
      rig.root.updateMatrixWorld(true);
      if (seq && t < MECH_T_SEAT) this.mechBoarding(t, yaw, base); // 小鬼：让到机甲身后 → 喷气跃起 → 翻过机甲后背 → 扎进座舱
      else {
        this.rig.root.position.setFromMatrixPosition(rig.cockpit.matrixWorld);
        this.rig.root.quaternion.setFromRotationMatrix(rig.cockpit.matrixWorld);
        // 座舱盖收起期间小鬼沉在座舱井里，座舱盖鼓起来时跟着一起升上来（头始终在罩顶下面）
        if (rig.canopyK > 1e-3) this.rig.root.position.y -= MECH_SEAT_DIP * smooth(rig.canopyK);
      }
      this.rig.root.updateMatrixWorld(true);
      rig.muzzle.getWorldPosition(this.muzzle);
      if (seq) { mc.seqT += dt; this.mechSeqFx(t); }
      if (mc.atomic && !seq) this.atomicFx(dt, c.fire && !stunned); // 召唤动画期间不触发原子吐息（小鬼还在往座舱里跳）；电脑的开火键由 ai.js 的升空吐息控制
      // 炮舱尾部散热：热气从格栅里冒出来，朝后飘、缓缓上升，连成一条条轨迹（离镜头太远就不冒了）
      mc.heat.update(dt, g.camera, this.vel, this.pos.distanceToSquared(g.camera.position) < 3600);
    }
    if (this.spin) this.spinFire();
  }

  move(dt, stunned) {
    const g = this.game, c = this.cmd, st = this.st;
    if (this.mech) { if (this.mech.tight && this.mechFits()) this.mech.tight = false; this.mech.thrust = false; this.mech.glide = false; }
    this.drive(stunned, _drive);
    this.vel.x = damp(this.vel.x, _drive.tx, _drive.acc, dt);
    this.vel.z = damp(this.vel.z, _drive.tz, _drive.acc, dt);
    if (this.dash) this.updateDash(dt);
    else {
      if (c.jump && this.grounded && !stunned && !this.mount) { // 坐在炮台上不能跳
        const mech = this.mech; // 骑在机甲上：起跳更沉
        this.vel.y = JUMP_V * (st.jumpT > 0 ? st.jumpMul : 1) * (this.cls.jump || 1) * (mech ? MECH.jump : 1); this.grounded = false;
        if (this.isPlayer) g.audio.play('jump');
        if (st.jumpT > 0) { g.fx.shock(this.pos, 0.3, 1.8, 0.25, 0x8fe05a, 0.45); g.audio.play('bounce', this.pos, 0.7, 1.3); }
        else if (mech) { g.fx.dust(this.pos, 6); g.audio.play('mechThud', this.pos, MECH_VOL.thud, 0.9); }
        else if (this.cls.hover) g.audio.play('jet', this.pos, 0.8); // 喷气背包：起跳时喷口先轰一下
      }
      // 喷气背包：空中按住跳跃键，喷口向下喷气抵消重力，悬停在半空；松开或燃料烧完就熄火（骑在机甲上时停用，改为展翼飞行）；弹射升空期间不响应（那一下由 ejectImp 负责）
      const hv = this.mech ? null : this.cls.hover;
      this.jetOn = false;
      if (hv && c.jump && !this.grounded && !stunned && !this.mount && this.fuel > 0 && this.vel.y <= hv.v0 && !(this.ejectT > 0)) {
        this.jetOn = true;
        this.fuel = Math.max(0, this.fuel - dt);
        this.vel.y = damp(this.vel.y, 0, hv.brake, dt);
      }
      if (this.mech) {
        // 机甲的翅膀：空中按住空格展翼爬升，松开后张着翅膀滑翔（见 wingVy）；回充见下面「飞翼之力回充」
        const m = this.mech;
        this.vel.y = wingVy(this.vel.y, dt, c.jump && !stunned, m.wing, this.pos.y);
        m.wing = Math.max(0, m.wing - _wing.cost); m.thrust = _wing.climb; m.glide = _wing.glide;
      } else if (!this.jetOn) {
        // 火药桶把自己炸上天、火箭跳推进期间重力减半；弹射升空时喷气背包顶着，重力只算 EJECT_G（见 ejectImp）
        this.vel.y -= GRAVITY * (st.launchT > 0 || st.rocketT > 0 ? 0.5 : this.ejectT > 0 ? EJECT_G : 1) * dt;
      }
      if (st.rocketT > 0) this.rocketJet(dt);
    }
    this.kb.multiplyScalar(Math.max(0, 1 - 5 * dt));
    const prevY = this.pos.y;
    this.pos.x += (this.vel.x + this.kb.x) * dt;
    this.pos.z += (this.vel.z + this.kb.z) * dt;
    this.pos.y += (this.vel.y + this.kb.y) * dt;
    resolveMove(g.world.cols, this.pos, this.hitR, this.colH, this.team);
    const b = g.world.bounds;
    this.pos.x = clamp(this.pos.x, b.minX + this.hitR, b.maxX - this.hitR);
    this.pos.z = clamp(this.pos.z, b.minZ + this.hitR, b.maxZ - this.hitR);
    // 头撞到屋顶底面：在屋顶下起跳会被顶回来；从外面跳进来时头高过檐口，也会被压回檐口之下
    const top = ceilAt(g.world.cols, this.pos.x, this.pos.z, this.pos.y, this.pos.y + this.colH, this.team);
    if (top < Infinity) { this.pos.y = top - this.colH; if (this.vel.y > 0) this.vel.y = 0; if (this.kb.y > 0) this.kb.y = 0; }
    // 地图最大飞行高度：脚底高过上限就压回来，向上的速度一并清零（同撞屋顶底面）
    if (this.pos.y > FLY_CEIL) { this.pos.y = FLY_CEIL; if (this.vel.y > 0) this.vel.y = 0; if (this.kb.y > 0) this.kb.y = 0; }
    // 脚下是不是泡在泳池水里（站在池沿上高于水面，不算）
    const pools = g.world.pools;
    let wy = -1, wq = null;
    if (pools) for (let i = 0; i < pools.length; i++) {
      const q = pools[i];
      if (Math.abs(this.pos.x - q.x) < q.hw && Math.abs(this.pos.z - q.z) < q.hd && this.pos.y < q.y) { wy = q.y; wq = q; break; }
    }
    // 用移动前后的较高脚底高度查地面：下落很快时这一帧跨过的屋顶也接得住，不会穿过去
    const gh = groundAt(g.world.cols, this.pos.x, this.pos.z, Math.max(prevY, this.pos.y), this.hitR, this.team);
    this.groundH = gh; // 脚下的地面高度（腾空时是脚下的那块地）：小鬼的气流按它决定在哪里贴地折弯
    if (this.pos.y <= gh) {
      if (!this.grounded) this.landV = Math.max(this.landV, -(this.vel.y + this.kb.y)); // 落地速度：模型按它做落地缓冲（见 rig.update）
      if (!this.grounded && this.vel.y < -10) {
        if (wy > 0) { g.fx.splash(this.pos, wy, 1.6, wq); g.audio.play('splash', this.pos, 1); this.inWater = true; }
        else { g.fx.dust(this.pos, 4); if (this.isPlayer) g.audio.play('land'); }
      }
      if (this.mech && !this.grounded && this.vel.y < -5) {
        // 机甲重重落地：压一下身子、震起一圈尘土（飞翼之力耗尽后自由下落够快时）
        this.mech.rig.act('slam');
        g.fx.dust(this.pos, 12);
        if (wy > 0) g.fx.splash(this.pos, wy, 2.2, wq); else g.fx.shock(this.pos, 0.5, 3.4, 0.35, 0xffffff, 0.4);
        g.audio.play('mechLand', this.pos, 1.0, 1.0);
        if (this.isPlayer) g.player.onBlast(0.3);
      } else if (this.mech && !this.grounded && this.vel.y < -1.5) {
        // 展翼滑翔后轻轻落地：下落速度封顶在 3.4 米每秒，够不上「重重落地」，只响一声落地声（音调略高，音量与另外两种落地一样）
        g.audio.play('mechLand', this.pos, 1.0, 1.15);
      }
      this.pos.y = gh; this.vel.y = 0; this.kb.y = 0; this.grounded = true;
    } else if (this.grounded && this.pos.y - gh < 0.45 && this.vel.y <= 0) this.pos.y = gh;
    else this.grounded = false;
    if (this.mech) {
      // 展翼：爬升或滑翔时张开；一旦张开，落地之前不再收起（飞翼之力耗尽、自由下落时翅膀也张着）
      const m = this.mech;
      if (this.grounded) m.spread = false; else if (m.thrust || m.glide) m.spread = true;
      m.fly = !this.grounded && m.spread;
    }
    if (this.grounded && st.rocketAir > 0) { st.rocketAir = 0; st.rocketT = 0; this.rocketAcc = 0; g.audio.play('thud', this.pos, 0.7); } // 火箭跳落地

    if (wy > 0) {
      // 踩进水里：溅起水冠和水珠，水面荡开涟漪、泛起白沫；涉水走动时脚下不断带起小水花
      if (!this.inWater) { this.inWater = true; g.fx.splash(this.pos, wy, 1.1, wq); g.audio.play('splash', this.pos, 0.8); }
      else if (this.grounded) {
        this.wadeAcc += Math.hypot(this.vel.x, this.vel.z) * dt;
        if (this.wadeAcc > 1.5) { this.wadeAcc = 0; g.fx.splash(this.pos, wy, 0.5, wq); g.audio.play('splash', this.pos, 0.4, 1.3); }
      }
    } else this.inWater = false;

    // 喷气背包：落地后燃料自动回充；机甲：飞翼之力落地后全速回充，空中松开空格时以 airRecharge 倍（15%）的速度回充，按住空格时不回充
    if (this.mech) {
      const k = this.grounded ? 1 : c.jump ? 0 : MECH.wing.airRecharge;
      if (k) this.mech.wing = Math.min(MECH.wing.max, this.mech.wing + MECH.wing.recharge * k * dt);
    }
    else if (this.cls.hover && this.grounded) this.fuel = Math.min(this.maxFuel, this.fuel + this.cls.hover.recharge * dt);

    if (this.grounded && this.isPlayer) {
      this.stepDist += Math.hypot(this.vel.x, this.vel.z) * dt;
      if (this.mech) { // 机甲的脚步：更沉、间隔更长，脚下扬起一点尘土
        if (this.stepDist > 3.4) { this.stepDist = 0; if (!this.inWater) { g.audio.play('mechStep', this.pos, 1.0, 1.0); g.fx.dust(this.pos, 2); } }
      } else if (this.stepDist > 2.3) { this.stepDist = 0; if (!this.inWater) g.audio.play('step'); }
    }
  }

  /**
   * 这一步的水平目标速度与加速度（按指令与当前状态算，写进 o.tx / o.tz / o.acc）。
   * move() 用它给速度做阻尼；peek() 提前算出这一步的位移——两边走同一份公式，镜头外推不会和实际移动对不上。
   */
  drive(stunned, o) {
    const c = this.cmd, st = this.st;
    const speed = this.mech ? MECH.speed : this.cls.speed * (st.hasteT > 0 ? st.hasteMul : 1) * (st.slowT > 0 ? st.slowMul : 1) * (this.burrow ? 1.35 : 1) * (this.barrel ? 0.8 : 1); // 机甲：地面速度固定（不能冲刺），空中更快
    let tx = 0, tz = 0;
    if (!stunned && !this.dash && !this.mount && !this.seqLock) { // seqLock：召唤流程没走完，指令锁定中（update 里置位；peek 提前外推镜头时也照此办理）
      let mx = c.move.x, mz = c.move.y;
      const l = Math.hypot(mx, mz);
      if (l > 1) { mx /= l; mz /= l; }
      let sp = speed;
      // 朝向取指令里的瞄准角：update() 里先把它赋给 this.yaw 再调用 move()，两者在这里是同一个值
      if (c.sprint && !c.fire && !c.ads && !this.mech && mx * Math.sin(c.aimYaw) + mz * Math.cos(c.aimYaw) > 0.5) sp *= 1.3;
      if (c.ads) sp *= 0.6;
      tx = mx * sp; tz = mz * sp;
    }
    // 火箭跳升空后：方向键在空中的转向更灵活、速度上限更高，可以划出弧线
    const air = !this.grounded && st.rocketAir > 0;
    o.acc = this.grounded ? 13 : (this.mech ? 6 : air ? ROCKET_AIR_ACC : 3); // 机甲在空中转向更灵活
    if (this.mech) { if (!this.grounded) { tx *= MECH.airSpeed / speed; tz *= MECH.airSpeed / speed; } }
    else if (air) { tx *= ROCKET_AIR_SPEED / speed; tz *= ROCKET_AIR_SPEED / speed; }
    o.tx = tx; o.tz = tz;
  }

  /**
   * 模型显示高度 visY：上台阶 / 下台阶时地面高度是瞬间跳变的（一级 0.2 米），用一条平滑跟随的曲线，人物不会一格一格地顿。
   * 腾空（跳跃、被击飞）时直接用真实高度；落差过大（传送、掉下高处）也不拖泥带水。
   * 临界阻尼弹簧（二阶，起步速度为 0）：台阶的跳变被抹成一条平滑的爬升曲线，不会像一阶跟随那样第一帧猛跳一下。
   */
  updateVis(dt) {
    if (this.grounded && Math.abs(this.pos.y - this.visY) < 0.6) { springVis(this.visY, this.visV, this.pos.y, dt); this.visY = _vis.y; this.visV = _vis.v; }
    else { this.visY = this.pos.y; this.visV = 0; }
  }

  /**
   * 预测这一步（时长 dt）走完时模型所在的水平位置与显示高度，写进 out。只读，不改自身状态。
   * 镜头在角色更新之前就要摆好机位（见 Player.camera）：目标点若取移动之前的位置，镜头就永远慢角色一步，
   * 画面里人物相对镜头多出「速度 × 帧时间」的一段，帧时间一抖人物就一抽一抽。这里照 move() 的顺序把这一步算一遍。
   */
  peek(dt, out) {
    const g = this.game, cols = g.world.cols, c = this.cmd, st = this.st, d = this.dash, stunned = st.stunT > 0;
    this.drive(stunned, _drive);
    const kd = Math.max(0, 1 - 5 * dt); // 击退衰减（同 move）
    let vx, vz, vy, grounded = this.grounded;
    if (d) { // 冲刺 / 火箭推进：速度就是冲刺速度，结束的那一帧再乘 0.25（见 updateDash）
      const k = d.t - dt <= 0 || (d.leap && d.air && grounded) ? 0.25 : 1;
      vx = d.dx * d.speed * k; vz = d.dz * d.speed * k;
      vy = d.leap ? this.vel.y - GRAVITY * dt : 0;
    } else {
      vx = damp(this.vel.x, _drive.tx, _drive.acc, dt); vz = damp(this.vel.z, _drive.tz, _drive.acc, dt);
      let v0 = this.vel.y;
      const mc = this.mech;
      if (c.jump && grounded && !stunned && !this.mount) { v0 = JUMP_V * (st.jumpT > 0 ? st.jumpMul : 1) * (this.cls.jump || 1) * (mc ? MECH.jump : 1); grounded = false; } // 起跳
      const hv = mc ? null : this.cls.hover; // 喷气背包：空中按住跳跃键时喷口向下喷气抵消重力（条件同 move；骑在机甲上时改为展翼；弹射升空期间不响应）
      const jet = hv && c.jump && !grounded && !stunned && !this.mount && this.fuel > 0 && v0 <= hv.v0 && !(this.ejectT > 0);
      vy = mc ? wingVy(v0, dt, c.jump && !stunned, mc.wing, this.pos.y) : jet ? damp(v0, 0, hv.brake, dt) : v0 - GRAVITY * (st.launchT > 0 || st.rocketT > 0 ? 0.5 : this.ejectT > 0 ? EJECT_G : 1) * dt;
    }
    out.set(this.pos.x + (vx + this.kb.x * kd) * dt, this.pos.y + (vy + this.kb.y * kd) * dt, this.pos.z + (vz + this.kb.z * kd) * dt);
    resolveMove(cols, out, this.hitR, this.colH, this.team);
    const b = g.world.bounds;
    out.x = clamp(out.x, b.minX + this.hitR, b.maxX - this.hitR);
    out.z = clamp(out.z, b.minZ + this.hitR, b.maxZ - this.hitR);
    const top = ceilAt(cols, out.x, out.z, out.y, out.y + this.colH, this.team); // 头撞屋顶底面
    if (top < Infinity) out.y = top - this.colH;
    if (out.y > FLY_CEIL) out.y = FLY_CEIL; // 地图最大飞行高度（同 move）
    const gh = groundAt(cols, out.x, out.z, Math.max(this.pos.y, out.y), this.hitR, this.team);
    const onGround = out.y <= gh || (grounded && out.y - gh < 0.45 && vy <= 0); // 落地 / 下台阶：脚底直接贴地
    if (onGround) out.y = gh;
    if (onGround && Math.abs(out.y - this.visY) < 0.6) { springVis(this.visY, this.visV, out.y, dt); out.y = _vis.y; } // 台阶处：弹簧平滑跟随
  }

  updateDash(dt) {
    const d = this.dash, g = this.game;
    d.t -= dt;
    this.vel.x = d.dx * d.speed; this.vel.z = d.dz * d.speed;
    if (d.leap) {
      this.vel.y -= GRAVITY * dt;
      if (!this.grounded) d.air = true;
      if (d.air && this.grounded) d.t = 0;
    } else this.vel.y = 0;
    this.jetOn = !!d.rocket; // 火箭推进：喷口全开
    if (d.dmg) {
      for (const e of g.targets) {
        if (e.team === this.team || !e.alive || d.hit.has(e)) continue;
        const dx = e.pos.x - this.pos.x, dz = e.pos.z - this.pos.z;
        const rr = this.hitR + e.bodyR + (d.radius || 0.5);
        if (dx * dx + dz * dz < rr * rr && Math.abs(e.pos.y - this.pos.y) < 2.6) {
          d.hit.add(e);
          e.takeDamage(d.dmg * this.dmgMul(), this, { kind: 'dash' });
          if (e.knock) e.knock(d.dx * (d.knock || 0), d.knockUp || 4, d.dz * (d.knock || 0));
          if (d.launch && e.vel) { e.vel.y = Math.max(e.vel.y, d.launch); e.grounded = false; } // 撞飞：直接把人掀到空中
          g.fx.impact(_v.set(e.pos.x, e.pos.y + 1, e.pos.z), _d.set(-d.dx, 0.3, -d.dz), 0xffffff);
          g.audio.play('hit', this.pos, 1.2);
          if (d.stopOnHit) { d.t = 0; break; }
        }
      }
    }
    if (!d.rocket && Math.random() < dt * 60) g.fx.p({ add: true, x: this.pos.x, y: this.pos.y + 0.9, z: this.pos.z, life: 0.3, s0: 0.6, s1: 0.05, c0: C(TEAMS[this.team].hex, 0.6) }); // 其他职业的冲刺：身后拖一道队伍颜色的残影
    if (!d.leap && this.grounded && Math.random() < dt * 30) g.fx.dust(this.pos, 1); // 贴地冲撞时脚下带起的尘土（跃起砸地的那招不算）
    if (d.t <= 0) {
      this.dash = null;
      this.vel.x *= 0.25; this.vel.z *= 0.25;
      if (d.rocket) {
        this.jetOn = false;
        if (this.grounded) { // 贴地推进结束：刹车，脚下扬起尘土（模型朝反方向仰过去，见 rig.update）
          this.brakeT = 0.3;
          this.brakeF = d.dx * Math.sin(this.yaw) + d.dz * Math.cos(this.yaw);
          this.brakeS = -d.dx * Math.cos(this.yaw) + d.dz * Math.sin(this.yaw);
          g.fx.dust(this.pos, 5);
        }
      }
      if (d.onEnd) d.onEnd();
    }
  }

  /** 旋转扫射：推进转角与计时（身体朝向 = 瞄准方向 + 转角），并对周围造成持续伤害；时间到或被眩晕就停 */
  updateSpin(dt, stunned) {
    const sp = this.spin;
    sp.t -= dt; sp.a += sp.rate * dt; sp.cd -= dt;
    if (sp.t <= 0 || stunned) { this.spin = null; return; }
    // 持续伤害：每 auraT 秒对周围 auraR 米内的敌人造成一次伤害——近处（auraNear 米内）满伤害，再往外线性衰减到 auraFar（不画地面光环）
    sp.acd -= dt;
    if (sp.acd <= 0) {
      sp.acd = Math.max(sp.acd, -dt) + sp.auraT;
      const g = this.game, r2 = sp.auraR * sp.auraR, mul = this.dmgMul(), span = sp.auraR - sp.auraNear;
      for (const e of g.targets) {
        if (e.team === this.team || !e.alive) continue;
        const dx = e.pos.x - this.pos.x, dz = e.pos.z - this.pos.z, d2 = dx * dx + dz * dz;
        if (d2 > r2 || Math.abs(e.pos.y - this.pos.y) > 2.6) continue;
        const k = clamp((Math.sqrt(d2) - sp.auraNear) / span, 0, 1);
        e.takeDamage((sp.auraDmg * (1 - k) + sp.auraFar * k) * mul, this, { kind: 'spin' });
      }
    }
  }
  /** 旋转扫射开火：双臂张开，两把枪轮流朝各自枪口所指的方向（水平、带一点散布）泼洒脉冲弹，不耗弹药 */
  spinFire() {
    const sp = this.spin, g = this.game, w = this.gun, m = this.muzzle;
    if (sp.cd > 0) return;
    // 帧时间比射击间隔长时（低帧率）一帧里要打好几发：逐发补上，射速不随帧率变化；同一帧里后面的几发声音各错后一个射击间隔
    let n = 0;
    do {
      sp.cd += sp.interval;
      this.rig.kick(w.recoil || 0.3);
      if (this.rig.dual) this.rig.muzzle.getWorldPosition(m); // 双枪：这一发从刚换过来的那把枪口出去
      // 张开双臂时枪口朝外：弹丸顺着这一侧手臂的指向飞出去（压成水平、带一点散布）
      this.rig.muzzle.getWorldDirection(_d);
      const l = Math.hypot(_d.x, _d.z) || 1;
      _d.set(_d.x / l + rand(-0.03, 0.03), rand(-0.012, 0.012), _d.z / l + rand(-0.03, 0.03)).normalize();
      const speed = sp.speed || w.speed;
      g.projectiles.spawn({
        kind: w.kind, x: m.x, y: m.y, z: m.z, dx: _d.x, dy: _d.y, dz: _d.z, speed, life: (w.range || 60) / speed,
        damage: sp.dmg * this.dmgMul(), team: this.team, owner: this, radius: w.radius || 0.08, headMul: w.headMul || 1.5,
        streak: w.streak, streakW: w.streakW, streakColor: w.streakColor,
      });
      g.fx.muzzle(m, _d, w.color || 0xffffff, w.flash || 1);
      g.audio.play('blaster', this.pos, 0.5, rand(0.93, 1.07), n * sp.interval); // 每发音量减半：发数翻倍后叠起来的总响度与原先一样
      this.revealT = g.time + 2.5;
      n++;
    } while (sp.cd <= 0 && n < 5);
  }

  /** 装备的逐帧更新：屏障跟随人物、炮台计时、钻头移动与扬尘 */
  updateGear(dt) {
    const g = this.game;
    const sh = this.armShield;
    if (sh) {
      sh.t -= dt;
      const d = this.hitR + 0.34, c = sh.col;
      c.x = this.pos.x + Math.sin(this.yaw) * d; c.z = this.pos.z + Math.cos(this.yaw) * d;
      c.yaw = this.yaw; c.c = Math.cos(this.yaw); c.s = Math.sin(this.yaw);
      c.y0 = this.pos.y; c.y1 = this.pos.y + 2.2;
      sh.flash = Math.max(0, sh.flash - dt);
      if (sh.mesh.userData.setK) sh.mesh.userData.setK(sh.hp / sh.max, sh.flash, g.time);
      // 铁盾不透明，开镜时会挡住镜头，继续隐藏；能量屏障只有一圈亮边加一层淡底色，开镜时照常显示
      sh.mesh.visible = (sh.t >= 2 || Math.sin(sh.t * 14) > -0.4) && !(this.adsHide && sh.kind !== 'energy');
      if (sh.t <= 0) this.lowerShield(false);
    }
    const m = this.mount;
    if (m) {
      m.t -= dt;
      m.mesh.position.set(this.pos.x, this.pos.y, this.pos.z);
      m.mesh.rotation.y = this.yaw;
      m.mesh.visible = !this.adsHide;
      if (m.t <= 0) this.dismount();
    }
    const k = this.barrel;
    if (k) {
      k.flash = Math.max(0, k.flash - dt);
      k.t -= dt;
      k.mesh.position.set(this.pos.x, this.pos.y, this.pos.z);
      k.mesh.rotation.y = this.yaw;
      k.mesh.scale.setScalar(1 + k.flash * 0.5);
      k.mesh.visible = !this.adsHide;
      // 引信长度 = 离爆炸还有多近：倒计时与剩余血量比例取较小者，烧完就炸；火星 / 火苗 / 烟跟着绳头走
      const fk = Math.max(0, Math.min(k.hp / k.max, k.t / k.fuse));
      g.fx.fuse(k.mesh, fk, dt);
      if (k.t <= 0) this.endBarrel(true); // 倒计时结束：自动引爆
    }
    const b = this.burrow;
    if (b) {
      b.t -= dt;
      b.mesh.position.set(this.pos.x, this.pos.y, this.pos.z);
      b.mesh.rotation.y = this.yaw;
      if (b.mesh.userData.spin) b.mesh.userData.spin(dt, g.time);
      if (Math.random() < dt * 50) {
        g.fx.p({ add: false, x: this.pos.x + rand(-0.35, 0.35), y: this.pos.y + 0.1, z: this.pos.z + rand(-0.35, 0.35), vx: rand(-1.5, 1.5), vy: rand(1.5, 4), vz: rand(-1.5, 1.5), life: rand(0.35, 0.6), s0: 0.3, s1: 0.06, c0: [0.42, 0.3, 0.18, 0.95], grav: 12 });
      }
      g.audio.play('drill', this.pos);
      if (b.t <= 0) this.endBurrow();
    }
    const mc = this.mech;
    if (mc && mc.overT > 0) { mc.overT -= dt; if (mc.overT <= 0) { mc.overT = 0; this.endCue(0x8fd8ff); } } // 熔核吐息结束
    // 尾喷声（内嵌的火箭发射采样）：机甲展翼爬升、小鬼自己的喷气背包悬浮共用——点火放整段，喷着的时候循环，停喷淡出；
    // 采样没解码出来时退回合成音（机甲 wing、小鬼 jet）。小鬼的火箭推进不循环：起手时整段放一遍（见 abilities.js 的 impRocket），
    // 推进期间先收掉悬浮的循环段；推进结束后接着悬浮的话只把循环段接回来（thruster 认得刚点过火）
    const wing = mc && mc.thrust, hover = (this.jetOn && !mc && !this.dash) || this.seqJet || this.ejectT > 0; // 召唤动画里小鬼起跳喷气的那一段、弹射升空也算
    if (wing || hover) {
      if (!this.jetSnd) this.jetSnd = g.audio.thruster(this.pos, wing ? 0.8 : 0.75, wing ? null : this, wing); // 机甲 0.8、小鬼 0.75，音量相同（见 audio.js 的 thruster）
      if (this.jetSnd) { if (!this.jetSnd.set(this.pos)) this.jetSnd = null; }
      else g.audio.play(wing ? 'wing' : 'jet', this.pos, wing ? 0.8 : 1); // 采样没解码出来时的兜底合成音：机甲 0.8、小鬼 1，保持原来的音量
    } else if (this.jetSnd) { this.jetSnd.stop(); this.jetSnd = null; }
    if (this.jetOn && !mc && this.dash && this.dash.rocket && !g.audio.samples.mechJet) g.audio.play('jet', this.pos); // 火箭推进、采样还没解码出来：退回合成音
  }

  // ---------- 武器 ----------
  /** 关掉加特林电机声（阵亡、重生、被移除时调用；暂停等情况下没人再调 set()，音频系统也会自己收掉） */
  stopMotor() { if (this.motorSnd) { this.motorSnd.stop(); this.motorSnd = null; } }

  startReload() {
    const w = this.gun;
    if (this.reloadT > 0 || this.ammo >= this.mag) return;
    this.burstLeft = 0;
    this.reloadT = this.reloadDur = w.reload / this.rateMul();
    this.reloadSt = 0; // 换弹音效的阶段：0 卸弹匣 → 1 推入新弹匣 → 2 上膛
    this.game.audio.play('reload', this.pos, this.isPlayer ? 1 : 0.4, this.reloadK());
  }
  /** 换弹音效的音高：激光武器换的是能量匣，音色更亮一些 */
  reloadK() { return this.gun.type === 'beam' ? 1.2 : 1; }

  weapon(dt, stunned) {
    const w = this.gun, g = this.game, c = this.cmd;
    this.fireCd -= dt;
    this.bloom = Math.max(0, this.bloom - dt * 0.12);
    if (this.reloadT > 0) {
      this.reloadT -= dt;
      // 换弹三声跟着进度走（卸弹匣在开始时响）：推入新弹匣约在 45%，上膛约在 90%——
      // 进度按当前射速算，射速加成中途生效时也能对上；中途阵亡或切换模式不会留下没响完的声音
      const pr = 1 - this.reloadT / (w.reload / this.rateMul()), vol = this.isPlayer ? 1 : 0.4, rk = this.reloadK();
      if (this.reloadSt === 0 && pr >= 0.45) { this.reloadSt = 1; g.audio.play('magin', this.pos, vol, rk); }
      if (this.reloadSt === 1 && pr >= 0.9) { this.reloadSt = 2; g.audio.play('rack', this.pos, vol, rk); }
      if (this.reloadT <= 0) { this.ammo = this.mag; if (this.reloadSt < 2) { this.reloadSt = 2; g.audio.play('rack', this.pos, vol, rk); } }
    }
    if (this.rapid) {
      this.rapid.t -= dt; this.rapid.cd -= dt;
      if (this.rapid.cd <= 0) {
        // 零头结转到下一发：不结转的话射速会被帧长量化（30 帧/秒下 0.5 秒的间隔会变成 16 帧 ≈ 0.533 秒），结转后与帧率无关，稳定每秒 2 发
        this.rapid.cd += this.rapid.interval; this.shoot(this.rapid, true);
        // 接管武器的大招（仙人掌的狙击激光连射）：每一发都带狙击的后坐
        if (this.rapid.takeover) { this.rig.kick(this.rapid.recoil || 0.5); if (this.isPlayer) g.player.onShoot(this.rapid); }
      }
      if (this.rapid.t <= 0) { this.rapid = null; this.endCue(0xfff0c0); }
    }
    const charging = this.cannonT > 0; // 加农炮蓄力中：不能开加特林，但枪管跟着转起来（电机声也跟着升调）
    // 旋转扫射时双枪忙着转圈，普通开火让位；大招接管武器期间（rapid.takeover）扳机也不再另外开火，射速就是大招的射速
    const want = c.fire && !stunned && !this.dash && !this.burrow && !this.barrel && !this.spin && !charging && this.rig.bendT < 0 && !(this.rapid && this.rapid.takeover);
    if (this.rig.bendT >= 0) this.burstLeft = 0; // 整个弯腰动作期间都不能开弩
    // 加特林式预热：按住扳机时转速（0~1）升上去，松开后慢慢降下来；射速跟着转速走（见 shoot）
    if (w.spinUp) {
      this.rev = clamp(this.rev + (want || charging ? dt / w.spinUp : -dt / w.spinDown), 0, 1);
      // 电机声：转速起来就出声，音调跟着转速走；停转后收掉（句柄已失效时重建——比如暂停期间被音频系统收掉了）
      if (this.rev > 0.02) {
        if (!this.motorSnd || !this.motorSnd.set(this.rev, this.pos)) this.motorSnd = g.audio.motor(this.pos, this.isPlayer ? 1 : 0.8);
      } else if (this.motorSnd) this.stopMotor();
    }
    // 连发武器（如弓弩）：一次扣扳机打出 w.burst 发，间隔 w.burstGap
    if (w.burst && this.burstLeft > 0) {
      this.burstT -= dt;
      if (this.burstT <= 0) {
        if (this.ammo > 0 || this.st.infT > 0) { this.burstLeft--; this.burstT = w.burstGap; this.shoot(w, false, true); }
        else this.burstLeft = 0;
      }
    }
    if (w.type === 'melee') {
      if (this.meleeT >= 0) {
        this.meleeT += dt;
        if (this.meleeT >= 0.14 && !this.meleeDone) { this.meleeDone = true; this.meleeHit(); }
        if (this.meleeT > 0.45) this.meleeT = -1;
      }
      if (want && this.fireCd <= 0) {
        this.fireCd = w.interval / this.rateMul();
        this.meleeT = 0; this.meleeDone = false;
        this.rig.swing();
        g.audio.play(w.sfx, this.pos);
      }
      return;
    }
    if (w.type === 'beam') {
      if (want && this.reloadT <= 0 && (this.ammo > 0 || this.st.infT > 0)) {
        this.streamT -= dt;
        let guard = 0, tick = false;
        while (this.streamT <= 0 && guard++ < 4) { this.streamT += w.tick; tick = true; }
        this.beam(w, tick, dt);
        this.rig.kick(dt * 2.5);
        if (!this.beamSnd) this.beamSnd = g.audio.laser(this.pos, 0.8); // 内嵌的「激光扭曲」采样：扣下扳机放起音，之后循环（见 audio.js 的 laser）
        if (this.beamSnd) { if (!this.beamSnd.set(this.pos)) this.beamSnd = null; }
        else g.audio.play(w.sfx, this.pos, 0.8, 1); // 采样没解码出来时的兜底合成音
        if (tick && this.st.infT <= 0) { this.ammo -= w.cost; if (this.ammo <= 0) { this.ammo = 0; this.startReload(); } }
      } else { this.streamT = 0; this.beamOff(0.05); this.stopBeamSnd(); } // 松开扳机 / 换弹 / 被控：光束在 0.05 秒内淡出，激光声跟着收
      if (this.ammo <= 0 && this.reloadT <= 0) this.startReload();
      else if (c.reload && this.ammo < this.mag) this.startReload();
      return;
    }
    if (w.type === 'stream') return; // 机甲：开火键只用来触发原子吐息（见 atomicFx），不再喷火、不耗弹
    if (want && this.fireCd <= 0 && this.reloadT <= 0) {
      if (this.ammo <= 0 && this.st.infT <= 0 && !this.mount) { this.startReload(); if (this.isPlayer) g.audio.play('empty'); }
      else this.shoot(w, false);
    }
    if (this.reloadT <= 0 && !this.mount && ((c.reload && this.ammo < this.mag) || (this.ammo <= 0 && this.st.infT <= 0))) this.startReload();
  }

  shoot(w, extra, inBurst) {
    const g = this.game, c = this.cmd;
    if (!extra) {
      if (this.st.infT <= 0 && !this.mount) this.ammo--;
      // carry（脉冲双枪）：这一帧多等出来的零头结转到下一次（最多结转一帧、且不超过一个射击间隔，掉帧后不会连补好几发），射速不随帧率变化；其余武器照旧整段重新计时
      // 玉米加特林：射速跟着预热程度走（interval 冷枪 → intervalHot 满转速）
      const cd = (inBurst ? w.burstGap : (w.intervalHot !== undefined ? lerp(w.interval, w.intervalHot, this.rev) : w.interval)) / this.rateMul();
      this.fireCd = w.carry ? Math.max(this.fireCd, -Math.min(this.frameDt || 0, cd)) + cd : cd;
      this.bloom = Math.min(w.maxBloom || 0, this.bloom + (w.bloom || 0));
      this.rig.kick((w.recoil || 0.5) * (inBurst ? 0.45 : 1));
      if (this.rig.dual) this.rig.muzzle.getWorldPosition(this.muzzle); // 双枪：枪口刚换到这一侧的枪上，子弹和枪口火光从这把枪口出来
      if (this.isPlayer) g.player.onShoot(w);
      if (!inBurst && w.burst > 1) { this.burstLeft = w.burst - 1; this.burstT = w.burstGap; }
    }
    const o = c.aimOrigin;
    _d.subVectors(c.aimPoint, o);
    if (_d.lengthSq() < 1e-6) this.aimDir(_d);
    _d.normalize();
    let spread = (w.spread || 0) + this.bloom;
    if (this.isHuman) {
      spread += Math.hypot(this.vel.x, this.vel.z) * 0.0022;
      if (!this.grounded && !this.cls.hover) spread += 0.02; // 喷气背包自带稳定：腾空、悬浮都不额外加散布
      if (c.ads) spread *= 0.55;
    }
    const mul = this.dmgMul() * (this.mount ? MOUNT_DMG : 1), m = this.muzzle; // 炮台上的单发伤害略降
    // 双持武器：两把枪各打出一发（第二把枪的枪口现算；骨架的世界矩阵是上一帧末尾更新好的）
    const m2 = w.dual && this.rig.muzzle2 ? this.rig.muzzle2.getWorldPosition(_m2) : null;
    const n = m2 ? 2 : (w.pellets || 1);
    // 高跳爆豆：期间豌豆带一点下坠，碰到地面会爆裂并溅射
    const hot = !!(w.ground && this.st.jumpT > 0);
    for (let i = 0; i < n; i++) {
      randInCone(_v, _d, spread);
      g.projectiles.spawn({
        kind: w.kind, x: o.x, y: o.y, z: o.z, dx: _v.x, dy: _v.y, dz: _v.z, speed: w.speed, gravity: hot ? w.ground.g : (w.gravity || 0), life: (w.range || 60) / w.speed,
        damage: w.damage * mul, team: this.team, owner: this, radius: w.radius || 0.08, headMul: w.headMul || 1.5, knock: w.knock || 0, burn: w.burn,
        shock: this.charged ? SHOCK_HIT : 0, charged: this.charged, // 风暴期间：豌豆带电，命中追加电击
        splash: hot ? { r: w.ground.r, dmg: w.ground.dmg * mul, hex: 0x8fe05a, zap: this.charged ? SHOCK_BURST : 0 } : w.splash, groundBurst: hot,
        falloff: w.falloff, ox: (m2 && i % 2 ? m2 : m).x - o.x, oy: (m2 && i % 2 ? m2 : m).y - o.y, oz: (m2 && i % 2 ? m2 : m).z - o.z, trail: w.trail,
        streak: w.streak, streakW: w.streakW, streakColor: w.streakColor, coreW: w.coreW, coreColor: w.coreColor, minPx: w.minPx, maxPx: w.maxPx, solid: w.solid,
      });
    }
    // 枪口闪光会占用一盏动态灯（全场只有 2~4 盏）：高射速武器每 0.1 秒最多闪一次，第二把枪不再占灯
    const lit = g.time - this.muzzleLightT >= 0.1;
    if (lit) this.muzzleLightT = g.time;
    g.fx.muzzle(m, _d, this.charged ? 0x9fdcff : (w.color || 0xffffff), w.flash || 1, lit); // 带电时枪口闪的是电光蓝
    if (m2) g.fx.muzzle(m2, _d, w.color || 0xffffff, w.flash || 1, false);
    if (w.fx === 'spike') {
      // 仙人掌：枪口喷出一簇针刺状火花。狙击模式（带激光内芯）用武器颜色——红色激光从枪口喷出
      const hot = w.coreW ? C(w.color, 1) : C(0xfff0b0, 1), glow = w.coreW ? C(w.color, 0.9) : [1, 0.95, 0.7, 0.9];
      for (let i = 0; i < 10; i++) {
        randInCone(_v, _d, 0.45);
        const s = rand(9, 24);
        g.fx.p({ add: true, x: m.x, y: m.y, z: m.z, vx: _v.x * s, vy: _v.y * s, vz: _v.z * s, life: rand(0.1, 0.24), s0: 0.24, s1: 0.02, c0: hot, grav: 5 });
      }
      g.fx.p({ add: true, x: m.x + _d.x * 0.3, y: m.y + _d.y * 0.3, z: m.z + _d.z * 0.3, life: 0.09, s0: g.night && w.coreW ? 2.0 : 1.5, s1: 0.3, c0: glow }); // 夜里的狙击激光：枪口的光团更大
    }
    // 加特林：转速越高音调越高。带 sfxSample 的武器（玉米加特林）每一发播放机枪录音里随机挑出的一小段（见 audio.js 的 SAMPLE）；
    // 采样没解码出来时退回逐发的合成声
    const sfx = w.sfxSample && g.audio.samples[w.sfxSample] ? w.sfxSample : w.sfx;
    g.audio.play(sfx, this.pos, 1, w.pitchSpin ? lerp(w.pitchSpin[0], w.pitchSpin[1], this.rev) : rand(0.93, 1.07) + this.rev * 0.3);
    this.revealT = g.time + 2.5;
  }

  /** 持续光束武器：每帧画光束，每个 tick 结算一次伤害 */
  beam(w, tick, dt = 0) {
    const g = this.game, c = this.cmd, m = this.muzzle, fx = g.fx;
    _d.subVectors(c.aimPoint, c.aimOrigin);
    if (_d.lengthSq() < 1e-6) this.aimDir(_d);
    _d.normalize();
    const hw = raycast(g.world.cols, m.x, m.y, m.z, _d.x, _d.y, _d.z, w.range, 0, this.team);
    let t = hw ? hw.t : w.range;
    const hc = g.raycastTargets(m.x, m.y, m.z, _d.x, _d.y, _d.z, t, w.radius || 0.1, this.team, this, null);
    if (hc) t = hc.t;
    const ex = m.x + _d.x * t, ey = m.y + _d.y * t, ez = m.z + _d.z * t;
    // 光束和光团都是常亮的：上一帧那一组立刻收掉，这一帧只留一组——
    // 以前每帧叠一条 0.05 秒淡出的，同一时刻留着几条、每条还剩多亮全看帧率（30 帧/秒时只有三分之一亮，144 帧/秒时叠成七条）
    const fresh = !this.beamFx;
    this.beamOff(0);
    // 三层：外圈柔光 → 橙色光束（这两层带沿光束流动的亮带）→ 白热内芯；粗细按屏幕像素限宽，近处不糊、远处不细。
    // 光束是半实体的（a > 0）：越肩视角里光束几乎顺着视线，背景多是亮的天空和围栏，纯加色会被冲淡成一道白线
    const seg = (hex, wd, a, p0, p1, flow, gf = 0, ef = 0) => fx.tracer(m.x, m.y, m.z, ex, ey, ez, hex, wd, 0.3, p0, p1, a, true, flow, gf, ef);
    // 两层光晕（外圈柔光、夜晚那层宽辉光）按用户要求收窄到原来的 45% 左右：光束贴着镜头横穿画面时，光晕原先被限宽在 70 / 170 像素，成了一道粗光柱。
    // 夜晚：暗背景上纯加色的辉光不会被冲淡——再叠一层较宽的辉光、沿线光把周围照亮、沿光束飘出光屑（白天保持原样）
    const night = g.night;
    this.beamFx = [
      seg(0xa03503, 0.4, -1, 12, 32, 41, night ? 0.45 : 0), // 外圈柔光（夜里贴地淡出：带子钻进地面之前先淡掉，地面上不留硬切线；白天保持原样）
      seg(w.color, 0.38, 0.8, 11, 28, 41), // 橙色光束
      seg(0xfff1c0, 0.1, 0, 3, 9, 0), // 白热内芯
      fx.glow(m.x, m.y, m.z, w.color, night ? 1.05 : 0.65, 0.9), // 枪口光团
      fx.glow(ex, ey, ez, w.color, night ? 1.7 : 1.05, night ? 0.75 : 0.6), // 落点的光晕
      fx.glow(ex, ey, ez, 0xfff1c0, 0.4, 1), // 落点的白热光斑
    ];
    if (night) {
      this.beamFx.push(seg(0x8a4418, 1.4, -1, 32, 76, 0, 0.5, 0.7)); // 一层较宽的橙色辉光（贴地淡出 0.5 米，两端各淡出 0.7 米）
      this.beamFx.push(fx.beamLight(m.x, m.y, m.z, ex, ey, ez, w.color, 6, 4.5)); // 线光：光束照亮周围的地面、墙和角色
    }
    // 光团微微跳动（按时间算，不按帧数）
    const fl = 0.86 + 0.14 * Math.sin(g.time * 53) * Math.sin(g.time * 31 + 1);
    for (let i = 3; i < 6; i++) { const q = this.beamFx[i]; q.size *= fl; q.a *= fl; }
    if (fresh) fx.p({ add: true, x: m.x, y: m.y, z: m.z, life: 0.16, s0: 1.0, s1: 0.3, c0: [1, 0.9, 0.6, 0.85] }); // 刚扣下扳机：枪口爆一下
    if (night && dt > 0) {
      // 光屑：从光束上随机一点出发，贴着光束缓慢漂开、很快熄灭（按固定速率喷，不随帧率变）
      this.beamMote += dt * 90;
      for (let n = Math.min(4, Math.floor(this.beamMote)); n > 0; n--) {
        this.beamMote -= 1;
        const u = rand(t), s = rand(0.25, 1.1);
        randUnit(_w);
        fx.p({ add: true, x: m.x + _d.x * u, y: m.y + _d.y * u, z: m.z + _d.z * u, vx: _w.x * s + _d.x * 1.5, vy: _w.y * s + 0.3, vz: _w.z * s + _d.z * 1.5,
          life: rand(0.25, 0.6), s0: rand(0.06, 0.15), s1: 0.01, c0: [1, 0.86, 0.5, 1], c1: [1, 0.3, 0.05, 0], drag: 1.2 });
      }
    }
    // 切割点：按固定速率朝回溅出带拖尾的火星，落地会弹几下（每帧 75% 概率喷一个那种，疏密随帧率变）
    this.beamAcc += dt * (night ? 70 : 45);
    for (let n = Math.min(6, Math.floor(this.beamAcc)); n > 0; n--) {
      this.beamAcc -= 1;
      randInCone(_w, _v.set(-_d.x, -_d.y, -_d.z), 0.9);
      const s = rand(3, 10);
      fx.s({ x: ex, y: ey, z: ez, vx: _w.x * s, vy: _w.y * s + 1.5, vz: _w.z * s, life: rand(0.18, 0.5), s0: rand(0.05, 0.09), s1: 0.012, c0: [1, 0.92, 0.62, 1], c1: [1, 0.35, 0.05, 0], grav: 14, drag: 0.6, floor: fx.surface(ex, ez, ey), bounce: 0.3 });
    }
    if (!tick) return;
    const mul = this.dmgMul();
    if (hc) {
      hc.target.takeDamage(w.damage * mul * (hc.head ? w.headMul || 1.2 : 1), this, { head: hc.head, kind: 'laser', x: ex, y: ey, z: ez });
      fx.impact(_v.set(ex, ey, ez), _d.set(-_d.x, -_d.y, -_d.z), w.color);
    } else if (hw && hw.col && hw.col.ref && hw.col.ref.damage) hw.col.ref.damage(w.damage * mul, this);
    fx.burst(ex, ey, ez, 3, { speed: [2, 7], life: [0.12, 0.3], size: [0.12, 0.28], c0: C(w.color, 1), add: true, grav: 6 });
    if (!night) fx.flash(_v.set(ex, ey, ez), w.color, 7, 0.14, 9, 1, true); // 白天：落点用一盏动态灯把周围照亮（只用空着的灯，不抢爆炸和枪口闪光的）；夜晚由线光负责
    this.revealT = g.time + 2.5;
  }
  /** 收起当前画着的激光束与光团：dur > 0 时按 dur 秒淡出（松开扳机），0 = 立刻收掉（下一帧会重画一组新的） */
  beamOff(dur) {
    if (!this.beamFx) return;
    const fx = this.game.fx;
    for (const h of this.beamFx) fx.release(h, dur);
    this.beamFx = null;
  }
  /** 关掉激光声（松开扳机、阵亡、重生、切换时调用；暂停等情况下没人再调 set()，音频系统也会自己收掉） */
  stopBeamSnd() { if (this.beamSnd) { this.beamSnd.stop(); this.beamSnd = null; } }

  /**
   * 机甲的原子吐息：按住开火键超过 MECH.atomic.hold 秒 → 蓄力 → 喷射，松开即收束（玩家直接按开火键；电脑由 ai.js 的升空吐息控制开火键）。
   * 喷射与收束期间，光束穿过的每个敌人每 MECH.atomic.tick 秒掉一次血（每秒 MECH.atomic.dps，电脑再乘 MECH.atomic.aiMul）；机甲的开火键只出原子吐息，不耗弹。
   * 一次吐息最多喷 MECH.atomic.max 秒，喷满就强制收束并冷却 MECH.atomic.cd 秒（过热）；没喷满就松手（或被眩晕打断）不算过热，计时清零，下次吐息照样能喷满；冷却期间按住开火键无效，冷却结束后重新计。
   */
  atomicFx(dt, holding) {
    const g = this.game, mc = this.mech, fx = mc.atomic, A = MECH.atomic, c = this.cmd, m = this.muzzle;
    // 方向：从嘴指向准星落点（落点贴脸或在身后时退回准星方向）
    _d.subVectors(c.aimPoint, c.aimOrigin).normalize();
    _t.subVectors(c.aimPoint, m);
    if (_t.lengthSq() > 4 && _t.dot(_d) > 0) _d.copy(_t.normalize());
    // 冷却：倒计时走完就解锁，计时清零（过热的那一次不算）
    if (mc.atomicCd > 0 && (mc.atomicCd -= dt) <= 0) { mc.atomicCd = 0; mc.fireT = 0; }
    const can = holding && mc.atomicCd <= 0;
    mc.holdT = can ? mc.holdT + dt : 0;
    if (can && mc.holdT >= A.hold) fx.fire(); else fx.stop();
    // 长度：从嘴后方 1 米处沿这个方向打一条射线（嘴贴墙时嘴可能已经探进墙里，从后面打才不会穿墙），撞到东西就停在那里，没撞到就射到最远射程
    const back = 1, h = raycast(g.world.cols, m.x - _d.x * back, m.y - _d.y * back, m.z - _d.z * back, _d.x, _d.y, _d.z, A.range + back, 0, this.team);
    if (h) { fx.setLength(Math.max(0, h.t - back)); fx.surfaceNormal.set(h.nx, h.ny, h.nz); fx.surface = true; }
    else { fx.setLength(A.range); fx.surface = false; }
    fx.setOrigin(m); fx.setDirection(_d);
    // 喷射计时：只算这一帧里真正处于喷射状态的时间（蓄满的那一帧只算超出蓄力时长的那一截），与帧率无关
    const st0 = fx.state, chargeLeft = st0 === 'charge' ? Math.max(0, fx.chargeTime - fx.t) : 0;
    fx.update(dt, g.camera);
    const fired = st0 === 'fire' ? dt : st0 === 'charge' && fx.state === 'fire' ? dt - chargeLeft : 0;
    if (fired > 0) {
      mc.fireT += fired;
      if (mc.fireT >= A.max) { // 喷满了（过热）：这一帧里超出上限的那一截算进冷却，强制收束
        mc.atomicCd = A.cd - (mc.fireT - A.max); mc.fireT = A.max; mc.holdT = 0;
        fx.stop();
      }
    }
    // 没喷满就松手（或被眩晕打断）：吐息收束、不算过热，计时清零，下次吐息照样能喷满
    if (st0 === 'stop' && !holding && mc.atomicCd <= 0) mc.fireT = 0;
    mc.breath = fx.state === 'charge' || fx.state === 'fire'; // 蓄力与喷射时张嘴、嘴里透出光（见 mech.js 的 update）
    // 伤害：喷射与收束阶段，光束（从尾端 tail 到前端 head 这一段）穿过的每个敌人每 tick 秒结算一次（见 MECH.atomic 的 dps / tick / hit）
    mc.dmgT -= dt;
    if ((fx.state === 'fire' || fx.state === 'stop') && fx.head > fx.tail) {
      const dx = _d.x, dy = _d.y, dz = _d.z, ox = m.x + dx * fx.tail, oy = m.y + dy * fx.tail, oz = m.z + dz * fx.tail, len = fx.head - fx.tail;
      const mul = this.dmgMul() * (this.isHuman ? 1 : A.aiMul); // 电脑的吐息伤害打折（见 MECH.atomic.aiMul）；联机时别的玩家不打折
      let guard = 0;
      while (mc.dmgT <= 0 && guard++ < 4) { // 帧率低时一帧里补上欠下的几拍（最多 4 拍），每秒结算的次数不随帧率变少
        mc.dmgT += A.tick;
        _beamHits.clear();
        // 光束会穿过敌人：沿光束把目标一个个取出来（已经算过的放进 _beamHits 里跳过），每个都结算一次
        for (let hc = g.raycastTargets(ox, oy, oz, dx, dy, dz, len, A.hit, this.team, this, _beamHits); hc; hc = g.raycastTargets(ox, oy, oz, dx, dy, dz, len, A.hit, this.team, this, _beamHits)) {
          const e = hc.target, cy = e.pos.y + (e.mount ? MOUNT_RAISE : 0) + e.bodyH * 0.72;
          const s = clamp((e.pos.x - ox) * dx + (cy - oy) * dy + (e.pos.z - oz) * dz, 0, len); // 光束轴线上离敌人胸口最近的一点：火花从这里溅开
          _beamHits.add(e);
          e.takeDamage(A.dps * A.tick * mul, this, { kind: 'stream' });
          g.fx.impact(_v.set(ox + dx * s, oy + dy * s, oz + dz * s), _t.set(-dx, -dy, -dz), 0x9fdcff);
        }
        this.revealT = g.time + 2.5;
      }
    } else mc.dmgT = 0;
    // 声音（见 audio.js 的 atomic）：蓄力开始放录音的前半段，进入喷射时切到后半段，松开或蓄力被打断时收声
    let snd = mc.atomicSnd;
    if (snd && !snd.set(this.pos)) snd = mc.atomicSnd = null;          // 暂停期间被收掉了
    if (!snd && (fx.state === 'charge' || fx.state === 'fire')) {    // 第一次触发（或暂停后恢复）：补上当前阶段的声音
      snd = mc.atomicSnd = g.audio.atomic(this.pos, 1, this.isPlayer); // 电脑的吐息不压低背景音乐
      if (snd) { snd.set(this.pos); if (fx.state === 'fire') snd.fire(); else snd.charge(); mc.atomicState = fx.state; }
    }
    if (snd && fx.state !== mc.atomicState) {
      if (fx.state === 'charge') snd.charge();
      else if (fx.state === 'fire') snd.fire();
      else if (mc.atomicState === 'charge' || mc.atomicState === 'fire') snd.stop();   // 收束（fire → stop）或蓄力被打断（charge → idle）
      mc.atomicState = fx.state;
    }
    // 光照：借用特效系统的闪光灯（只有两盏，轮流用），每 0.1 秒续一次：打中东西时照命中点，否则照嘴部
    mc.lightT -= dt;
    if (mc.lightT <= 0 && (fx.mouth > 0.02 || fx.impact > 0.02)) {
      mc.lightT = 0.1;
      if (fx.impact > 0.5) g.fx.flash(fx.end, 0x5aa8ff, 70, 0.16, 16);
      else g.fx.flash(m, 0x5aa8ff, 26 * Math.min(1, fx.mouth), 0.16, 14);
    }
  }

  meleeHit() {
    const w = this.gun, g = this.game;
    this.chest(_v); this.aimDir(_d);
    const mul = this.dmgMul();
    let hit = false;
    g.forEnemiesInCone(this.team, _v, _d, w.range + this.hitR, w.angle, (e) => {
      hit = true;
      e.takeDamage(w.damage * mul, this, { kind: 'melee' });
      if (e.knock) e.knock(_d.x * 7, 3.5, _d.z * 7);
    });
    const r = w.range * 0.8;
    for (let i = 0; i < 12; i++) {
      const a = (i / 11 - 0.5) * w.angle * 2, ca = Math.cos(a), sa = Math.sin(a);
      const dx = _d.x * ca + _d.z * sa, dz = -_d.x * sa + _d.z * ca;
      g.fx.p({ add: true, x: _v.x + dx * r, y: _v.y + 0.1, z: _v.z + dz * r, life: 0.16, s0: 0.55 * (this.hitR / 0.45), s1: 0.1, c0: [1, 1, 1, 0.7] });
    }
    if (hit) { g.audio.play('slam', this.pos, 0.6); if (this.isPlayer) g.player.onHit(false, false); }
    this.revealT = g.time + 1.5;
  }

  // ---------- 技能 ----------
  abilities(dt, stunned) {
    const c = this.cmd, g = this.game, m = this.mech;
    this.abCd[0] = Math.max(0, this.abCd[0] - dt);
    this.abCd[1] = Math.max(0, this.abCd[1] - dt);
    this.mechCd = Math.max(0, this.mechCd - dt); // 机甲空投的冷却（从下机 / 被击毁时开始算）
    if (m) for (let i = 0; i < 3; i++) m.cd[i] = Math.max(0, m.cd[i] - dt);
    if (!stunned) {
      if (m) {
        // 骑在机甲上：Shift 震地践踏、E 下机；小鬼的技能与大招全部停用（Q、G 骑乘时不起作用）
        if (c.ab[0]) this.useMechSkill(0);
        if (c.ab[1]) this.dismountMech();
      } else {
        for (let i = 0; i < 2; i++) {
          const a = this.cls.abilities[i];
          if (!c.ab[i] || !a) continue;
          // 切换型技能：屏障 / 炮台 / 钻头可以提前收起
          if (i === 0 && this.mount) { this.dismount(); continue; }
          if (i === 0 && this.barrel) continue; // 火药桶不能主动引爆：再按 Q 没反应，只能等倒计时结束或被打爆
          if (i === 1 && this.burrow) { this.endBurrow(); continue; }
          if (a.id === 'shield' && this.armShield) { this.lowerShield(true); continue; }
          if (a.id === 'rocket' && this.rocketT > 0) continue; // 火箭筒前摇还没结束：再按没反应（不重置前摇，也不重复播放施放音效）
          if (this.abCd[i] <= 0) this.useAbility(i);
        }
        if (c.ult && this.ult >= 100 && this.cls.ult) {
          const u = this.cls.ult;
          // 需要先瞄准的大招（船长的定点炮击）：fn 返回 false 表示只是进入瞄准模式，充能留着，标点放出去时才扣
          if (u.aim) { if (u.fn(this, g) !== false) { this.ult = 0; this.rig.cast = 1; } }
          else { this.ult = 0; this.rig.cast = 1; u.fn(this, g); }
        }
        if (c.mech && this.cls.mech && this.mechCd <= 0 && mechAllowed(g, this)) { this.rig.cast = 1; this.cls.mech.fn(this, g); if (this.isPlayer) g.audio.play('ability'); }
      }
    }
    c.ab[0] = c.ab[1] = c.ult = c.mech = false;
  }

  useAbility(i) {
    const a = this.cls.abilities[i], g = this.game;
    // 老兵「火力全开」期间（无限弹药）火箭筒不进冷却：只受弯腰前摇限制，可以连发
    this.abCd[i] = a.id === 'rocket' && this.st.infT > 0 ? 0 : a.cd;
    this.rig.cast = 1;
    a.fn(this, g);
    // 震荡光球出膛只放它自己的嗖嗖声（见 abilities.js 的 officeOrb / audio.js 的 SAMPLE.orb），不再叠这一声通用的施放音
    if (this.isPlayer && a.id !== 'orb') g.audio.play('ability');
  }

  /** 腾空无敌：只有豌豆 Q「高跳爆豆」期间跳到离地 2 米以上才生效；普通跳跃、被击飞都不算 */
  airImmune() {
    if (!this.isHuman || this.grounded || !(this.st.jumpT > 0)) return false;
    return this.pos.y - groundAt(this.game.world.cols, this.pos.x, this.pos.z, this.pos.y, this.hitR, this.team) >= AIR_SAFE_H;
  }

  // ---------- 受伤 / 治疗 / 死亡 ----------
  takeDamage(amount, attacker, info = {}) {
    if (!this.alive || this.invuln > 0 || this.game.over || this.burrow || this.game.guest) return 0; // 客人：伤害由房主结算，这里只管表现
    if (this.airImmune()) return 0; // 豌豆高跳腾空到 2 米以上时不受伤：子弹、爆炸、近战、灼烧全部无效
    if (this.mech) {
      // 骑在机甲上：伤害全部由机甲承受，小鬼不掉血；先由护盾吸收，护盾吸不完的落在机甲生命上；机甲被击毁时爆炸并把小鬼弹射出去（见 breakMech）
      const m = this.mech;
      if (this.st.shieldT > 0) amount *= this.st.shieldMul;
      if (this.isHuman) amount *= HUMAN_TAKEN[this.game.difficulty] || 0.9;
      amount = Math.max(1, Math.round(amount));
      this.lastHurt = this.game.time;
      if (attacker && attacker !== this) this.lastAttacker = attacker;
      // 护盾：先于生命吸收。护盾被打破的那一下没吸完的那一截，照常落在生命上
      const absorbed = Math.min(m.shield, amount);
      if (absorbed > 0) { m.shield -= absorbed; this.mechShieldHit(absorbed, attacker, info); }
      const rest = amount - absorbed;
      if (rest <= 0) return 0; // 全被护盾挡下：和手臂屏障一样，不结算伤害数字、不给攻击者充能
      m.hp -= rest;
      m.rig.flash = 0.1;
      if (attacker && attacker !== this && attacker.addUlt) { attacker.dmgDealt += rest; attacker.addUlt(rest / 7); if (attacker.isPlayer) this.game.player.life.dmg += rest; }
      if (this.isPlayer) this.game.player.logDamage(rest, attacker, info);
      this.game.onDamage(this, attacker, rest, info);
      if (m.hp <= 0) this.breakMech();
      return rest;
    }
    if (this.barrel) {
      // 火药桶形态：伤害落在桶上（反馈和打在护盾上一样），桶被打破就爆炸并把自己炸上天
      const b = this.barrel, a = Math.max(1, Math.round(amount));
      b.hp -= a; b.flash = 0.14;
      this.lastHurt = this.game.time;
      this.shieldHitFx(this.pos.x, this.pos.y + 1.0, this.pos.z, a, attacker, 0xff6a4a);
      if (b.hp <= 0) this.endBarrel(true);
      return 0;
    }
    // 屏障：来自正面的伤害（爆炸、近战、水柱等非弹道伤害）由屏障吸收
    const sh = this.armShield;
    const src = info.pos || (attacker && attacker.pos);
    if (sh && attacker && attacker !== this && src && info.kind !== 'burn' && info.kind !== 'zone') {
      const dx = src.x - this.pos.x, dz = src.z - this.pos.z;
      const l = Math.hypot(dx, dz) || 1;
      if ((dx * Math.sin(this.yaw) + dz * Math.cos(this.yaw)) / l > 0.25) { this.absorbShield(amount, attacker); return 0; }
    }
    if (this.st.shieldT > 0) amount *= this.st.shieldMul;
    if (this.mount) amount *= 0.6; // 坐在炮台上：有护盾掩护，受到的伤害减少 40%
    if (this.spin) amount *= 0.8; // 旋转扫射：转圈时自己少受 20% 伤害
    if (this.isHuman) amount *= HUMAN_TAKEN[this.game.difficulty] || 0.9; // 人类少受伤害：普通 / 困难 10%，简单 20%（火药桶形态打的是桶，不算在内）
    amount = Math.max(1, Math.round(amount));
    this.hp -= amount;
    this.lastHurt = this.game.time;
    if (attacker && attacker !== this) this.lastAttacker = attacker;
    this.rig.flash = 0.1;
    if (attacker && attacker !== this && attacker.addUlt) { attacker.dmgDealt += amount; attacker.addUlt(amount / 7); if (attacker.isPlayer) this.game.player.life.dmg += amount; } // 玩家打出的伤害同时记进「这条命」
    if (this.isPlayer) this.game.player.logDamage(amount, attacker, info); // 阵亡时汇总「最近 20 秒的伤害来源」
    this.game.onDamage(this, attacker, amount, info);
    if (this.hp <= 0) { this.hp = 0; this.die(attacker, info); }
    return amount;
  }

  /** 持续型技能结束：身上飘起一小团光点 + 一声下行的提示音 */
  endCue(hex) {
    const g = this.game;
    g.fx.burst(this.pos.x, this.pos.y + this.bodyH * 0.6, this.pos.z, 12, { speed: [0.6, 2.2], up: 1.2, life: [0.4, 0.8], size: [0.14, 0.3], c0: C(hex, 0.9), add: true, drag: 1.5 });
    g.audio.play('end', this.pos, 0.7);
  }

  heal(amount, healer) {
    if (!this.alive || this.game.guest) return; // 客人：血量以房主为准
    const before = this.hp;
    this.hp = Math.min(this.maxHp, this.hp + amount);
    if (!healer || healer === this || healer.team !== this.team) return; // 治疗队友才计入（给自己回血不算）
    const done = this.hp - before; // 真正回上的血，溢出不算
    if (healer.healing !== undefined) healer.healing += done;
    const mode = this.game.mode;
    if (done > 0 && mode && mode.onHeal) mode.onHeal(healer, done);
  }

  /** 倒下的本地表现（不计分）：客人重放房主的快照 / 击杀事件时也走这里 */
  dieLocal() {
    const g = this.game;
    this.alive = false; this.hp = 0; if (!g.guest) this.deaths++; this.deadT = 0; this.streak = 0;
    this.dash = null; this.rapid = null; this.meleeT = -1; this.jetOn = false;
    this.clearGear(); this.stopMotor();
    this.vel.set(0, 0, 0); this.visY = this.pos.y; this.visV = 0;
    this.bar.visible = false;
    g.fx.death(this.pos, TEAMS[this.team].hex);
  }
  die(killer, info = {}) { this.dieLocal(); this.game.onKill(killer, this, info); }

  updateVisual(cam) {
    const mc = this.mech, hp = mc ? mc.hp : this.hp, max = mc ? mc.max : this.maxHp; // 骑在机甲上：血条显示的是机甲的血量
    // 观战隐藏全部界面时，头顶的血条与名牌也一起收起来（见 spectate.js）
    const view = this.game.player && this.game.player.view, noui = !!(view && view.noui);
    const show = !noui && this.alive && !this.burrow && !this.isPlayer && (this.isBoss || hp < max || this.barrel) && this.game.time - this.lastHurt < 5;
    this.bar.visible = show;
    if (show) {
      const k = this.barrel ? Math.max(0, Math.min(this.barrel.hp / this.barrel.max, this.barrel.t / this.barrel.fuse)) : hp / max;
      this.bar.position.set(this.pos.x, this.pos.y + (this.isBoss ? 5.1 : this.barrel ? 2.4 : this.topH + 0.35), this.pos.z);
      this.bar.quaternion.copy(cam.quaternion);
      const s = this.isBoss ? 2.6 : 1.05;
      this.bar.scale.set(s, s, s);
      this.barFg.scale.x = 0.94 * k;
      this.barFg.position.x = -(1 - k) * 0.47;
    }
    if (this.tag) {
      const on = !noui && this.alive && !this.burrow && !this.barrel && this.rig.root.visible;
      this.tag.visible = on;
      if (on) {
        const d = cam.position.distanceTo(this.pos), s = Math.max(0.34, d * 0.055); // 离得再远，名牌也保持一个看得清的大小；贴身时小一点，不挡人
        this.tag.scale.set(s * this.tag.userData.k, s, 1);
        this.tag.position.set(this.pos.x, this.pos.y + (mc ? MECH.dim.colH : this.topH) + 0.3 + s * 0.5, this.pos.z);
        this.tag.material.opacity = d < 60 ? 1 : Math.max(0.45, 1 - (d - 60) / 100);
      }
    }
  }

  dispose() {
    this.clearGear(); this.stopMotor();
    this.rig.dispose();
    this.bar.removeFromParent();
    if (this.tag) { this.tag.removeFromParent(); this.tag.material.map.dispose(); this.tag.material.dispose(); }
  }
}

/** 不可移动的可攻击目标（生命之树） */
export class Structure {
  constructor(game, o) {
    this.game = game; this.team = o.team; this.name = o.name;
    this.pos = new THREE.Vector3(o.x, 0, o.z);
    this.hitR = o.r; this.bodyR = o.r; this.bodyH = o.h; this.headR = 0; this.headY = 0;
    this.maxHp = o.hp; this.hp = o.hp; this.alive = true; this.isStructure = true; this.vulnerable = false;
    this.lastHurt = -99; this.vel = null;
  }
  chest(out) { return out.set(this.pos.x, this.pos.y + this.bodyH * 0.4, this.pos.z); }
  knock() {}
  takeDamage(amount, attacker, info = {}) {
    if (!this.alive || !this.vulnerable) return 0;
    amount = Math.max(1, Math.round(amount));
    this.lastHurt = this.game.time;
    if (this.game.guest) { this.game.onDamage(this, attacker, amount, info); return 0; } // 客人：血量以房主的快照为准，这里只出「正在遭受攻击」的警告
    this.hp -= amount;
    this.game.onDamage(this, attacker, amount, info);
    if (this.hp <= 0) { this.hp = 0; this.alive = false; this.game.onStructureDestroyed(this); }
    return amount;
  }
}
