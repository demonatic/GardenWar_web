// 角色模型与程序化动画。全部由基础几何体拼成：每个可动部件合并成 1~2 个 Mesh。
// 约定：模型面朝 +Z，脚底在 y=0。
import * as THREE from 'three';
import { RoundedBoxGeometry } from 'three/addons/geometries/RoundedBoxGeometry.js';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';
import { Part, MAT, G, cylGeo, torusGeo, charMaterial, colored, compose } from './batch.js';
import { TEX, NRM, AVG } from './tex.js';
import { wrapMaterial } from './gi.js';
import { TAU, clamp, lerp, smooth, rand, damp } from './util.js';
import { FLAME_U, FLAME_LEN, FLAME_HALO_LEN, FLAME_CORE_LEN, flameMat, flameCoreGeo, flameOuterGeo, flameHaloGeo } from './flame.js';

const UP = new THREE.Vector3(0, 1, 0);
const BEND_HEAD = 0.65, BEND_ARM = 1.25, BEND_ARM_L = 1.15; // 弯腰时头向后仰 / 右臂 / 左臂抬起的弧度（左臂略低，手肘不贴脸）
const _q = new THREE.Quaternion(), _d = new THREE.Vector3();
const PI = Math.PI, H = PI / 2;
/**
 * 起手动作的姿势（见 Rig.act）。armL / armR = 手臂上举多少弧度（负值 = 往下 / 往后收），
 * lean = 上身前倾（负值 = 后仰），hips = 髋部升降（米），head = 头的前后倾（负值 = 仰头）。
 * 「到位 → 保持 → 收回」三段的包络由 Rig.update 统一处理，这里只写到位时的姿势。
 */
const ACTS = {
  flex: { armL: 1.9, armR: 1.9, lean: -0.22, hips: 0.05, head: -0.3 }, // 双臂上举、挺胸仰头：大招的起手
  point: { armL: 1.1, armR: 0, lean: -0.06, hips: 0, head: 0 }, // 左臂前指：按下起爆器
  raise: { armL: 2.3, armR: 2.3, lean: -0.2, hips: 0.06, head: -0.2 }, // 双臂高举：跃起 / 举炮
  slam: { armL: -0.9, armR: -0.9, lean: 0.5, hips: -0.12, head: 0.2 }, // 双臂砸下、上身前倾：落地
  lean: { armL: -0.7, armR: -0.7, lean: 0.45, hips: -0.06, head: 0.25 }, // 压低重心往前冲：擒抱冲撞
  flip: { armL: 0, armR: 0.8, lean: -0.06, hips: 0.06, head: 0 }, // 持枪的手向上一挑：切换模式
  squash: { armL: 0.6, armR: 0.6, lean: 0, hips: -0.2, head: 0.1 }, // 下蹲蓄力再弹起
};
// 头顶阳光漫反射：强度，以及遮罩在模型高度里的起止位置（占 rig.top 的比例）
const HEAD_GAIN = 1.0, HEAD_LO = 0.74, HEAD_HI = 0.88;
// 蓄力前摇（玉米加农炮）：身体后仰 / 头再后仰 / 侧转 / 下蹲多少米、双手把枪往回收多少米
const WIND_LEAN = 0.2, WIND_HEAD = 0.1, WIND_TWIST = 0.2, WIND_SQUAT = 0.05, WIND_PULL = 0.12;
// 加农炮出膛的后坐：整个人绕脚底后仰多少弧度、上身再多后仰多少、头再后仰多少、双枪被带起来多少弧度、枪往怀里收多少米；
// 后坐量按「指数衰减 × 余弦」变化：出膛那一帧最大，约 0.17 秒回到中位，再向前过冲一小下才稳住（所以会短暂为负）
const BLAST_LEAN = 0.2, BLAST_TORSO = 0.22, BLAST_HEAD = 0.12, BLAST_ARM = 0.55, BLAST_PULL = 0.14, BLAST_DECAY = 6.5, BLAST_FREQ = 9.5, BLAST_TIME = 0.9;
// 轻功踏空（火箭跳腾空时两脚左右交替踩踏）：踩踏频率（弧度 / 秒）、每只脚前后摆动的幅度（弧度）、抬起的脚往外撇多少弧度、
// 身体左右晃动的幅度（弧度）、身体前倾多少弧度、每踩一下身体起伏多少米
const AIR_STEP_RATE = 22, AIR_STEP_SWING = 0.45, AIR_STEP_SPLAY = 0.2, AIR_STEP_SWAY = 0.07, AIR_STEP_LEAN = 0.08, AIR_STEP_BOB = 0.03;

export class Rig {
  constructor() {
    this.root = new THREE.Group();
    this.pivot = new THREE.Group();
    this.root.add(this.pivot);
    this.parts = [];
    this.hips = this.torso = this.head = this.armL = this.armR = this.legL = this.legR = null;
    this.muzzle = new THREE.Object3D();
    // 头顶阳光漫反射的 uniform（x 脚底高度、y / z 遮罩起止高度、w 强度）：每帧在 update 里跟着角色位置更新
    this.headU = { value: new THREE.Vector4(0, 1e9, 2e9, 0) };
    this.litMat = wrapMaterial(charMaterial(this.headU));
    this.phase = rand(TAU);
    this.seed = rand(TAU);
    this.recoil = 0; this.recoilL = 0; this.swingT = -1; this.cast = 0; this.deadT = 0; this.flash = 0;
    this.dual = false; // 双枪：左右臂轮流后坐，枪口在两把枪之间交替
    this.side = 0; // 双枪时下一次开火的是哪一侧（0 右、1 左）
    this.muzzle2 = null; // 第二把枪的枪口（双持武器用；玉米加特林：右枪是主枪口，左枪是第二枪口）
    this.nozzles = null; // 喷气背包的喷口（部件组）：喷气时尾焰与气流从这两个位置喷出
    this.spin = 0; // 加特林预热程度（0~1）：只有带旋转枪管的模型会用它
    this.bendT = -1; this.bendDur = 0; this.bendIn = 0.2; this.bendHold = 0.14; this.bendK = 0; // 弯腰动作（火箭筒发射）：bendK 是当前弯下的程度 0~1
    this.rocketLoaded = true; // 背上发射筒的筒口是否露出弹头（刚打完就缩回去，冷却好了再露出来）
    this.windT = -1; this.windDur = 0; this.windIn = 0.2; this.windHold = 0.14; this.windK = 0; // 蓄力前摇动作（玉米加农炮）：windK 是当前蓄力程度 0~1
    this.blastT = -1; this.blast = 0; this.blastAmp = 1; // 加农炮后坐：出膛后经过的时间（-1 = 没有）、当前后坐量（带过冲，会短暂为负）、强度
    this.stepK = 0; this.stepPh = 0; // 轻功踏空：过渡（0~1）、相位
    // armPitch：手臂跟着俯仰转多少（相对头部）。头自己已经转了 headPitch，手臂再转 1 就多转了；
    // 手臂挂在头下面、又要让手里的枪正对准星时，把它调小（1 - headPitch）
    // aimLk：左臂跟随俯仰的比例；recoilArm：开火后坐让手臂上扬多少弧度；recoilDecay：后坐每秒消退多少
    this.style = { legSwing: 0.7, bob: 0.05, cadence: 1.6, lean: 0.1, hop: 0, aimArmL: true, aimLk: 0.9, swingArmL: 0, headPitch: 0.5, armPitch: 1, recoilArm: 0.22, recoilDecay: 10 };
    this.headBase = 0; this.armRBase = 0; this.armLBase = 0; this.hipsY = 0;
    this.headBack = Infinity; // 头最多能向后仰多少弧度（背上有发射筒的角色按筒长设上限，否则后脑勺会插进筒口）
    this.armLShield = 0; // 举盾姿势（0~1）：左臂前伸托住屏障
    this.actT = -1; this.actDur = 0; this.actKind = ''; // 起手动作（见 act()）：actT ≥ 0 表示正在播放
    // 手臂「上举」走哪根轴、往哪个方向转多少：僵尸 / 橄榄球 / 首领的手臂绕 X（负值 = 上举），植物的叶臂绕 Z（左负右正）
    this.upL = ['x', -1]; this.upR = ['x', -1];
    this.airK = 0; // 腾空姿势的过渡（0 着地 ~ 1 腾空）：起跳 / 落地时平滑变化，不瞬间跳变
    this.top = 1.9;
  }
  part(parent, x, y, z) { const p = new Part(parent, x, y, z); this.parts.push(p); return p; }
  finalize() {
    for (const p of this.parts) p.build(this.litMat);
    this.parts.length = 0;
    this.root.updateMatrixWorld(true);
  }
  kick(k = 1) {
    if (!this.dual) { this.recoil = Math.min(1.4, this.recoil + k); return; }
    // 双枪：这一发从 side 这一侧的枪口打出去，枪口标记换到那一侧，下一发换另一把
    if (this.side) { this.recoilL = Math.min(1.4, this.recoilL + k); this.armL.group.add(this.muzzle); }
    else { this.recoil = Math.min(1.4, this.recoil + k); this.armR.group.add(this.muzzle); }
    this.side ^= 1;
  }
  swing() { this.swingT = 0; }
  /** 起手动作：kind 决定姿势（见 ACTS），dur 秒内「到位 → 保持 → 收回」。后按的顶掉先按的 */
  act(kind, dur = 0.5) { this.actKind = kind; this.actT = 0; this.actDur = dur; }
  /** 弯腰：windup 秒弯到位，保持 hold 秒，再用剩下的时间直起（总时长 dur） */
  bend(dur, windup = 0.2, hold = 0.14) { this.bendT = 0; this.bendDur = dur; this.bendIn = windup; this.bendHold = hold; }
  /** 立刻摆成站立待机的姿势（出生、换模型时用）：不等下一帧的 update，模型不会先闪一下别的姿势 */
  pose(time = 0) {
    this.airK = 0; this.recoil = 0; this.cast = 0; this.swingT = -1; this.actT = -1; this.actKind = '';
    this.update(0, { speed: 0, grounded: true, pitch: 0, dead: false, time, stun: false });
  }
  /** 加农炮出膛：后坐动作开始（k 是强度，1 = 玉米加农炮） */
  blastKick(k = 1) { this.blastT = 0; this.blastAmp = k; }
  /** 蓄力前摇：inT 秒蓄到位，保持 hold 秒，再用剩下的时间收回（总时长 dur）。炮弹在蓄满的那一刻出膛 */
  windup(dur, inT = 0.2, hold = 0.14) { this.windT = 0; this.windDur = dur; this.windIn = inT; this.windHold = hold; }
  dispose() {
    this.root.removeFromParent();
    this.root.traverse((o) => { if (o.isMesh && !o.geometry.userData.shared) o.geometry.dispose(); }); // 共用的几何体（尾焰火舌）留着给下一个模型用
    this.litMat.dispose();
  }
  /** s: { speed, grounded, pitch, dead, time, stun, airStep }；airStep 为真时两脚左右交替踩踏（火箭跳腾空） */
  update(dt, s) {
    const st = this.style;
    // 头顶遮罩跟着角色走：脚底的世界高度 + 模型高度
    const by = this.root.position.y;
    this.headU.value.set(by, by + this.top * HEAD_LO, by + this.top * HEAD_HI, HEAD_GAIN);
    this.recoil = Math.max(0, this.recoil - dt * st.recoilDecay);
    this.recoilL = Math.max(0, this.recoilL - dt * st.recoilDecay);
    this.cast = Math.max(0, this.cast - dt * 3);
    // 起手动作：到位 → 保持 → 收回，三段之间用平滑曲线衔接（与弯腰动作同一套包络）
    let act = null, actK = 0;
    if (this.actT >= 0) {
      this.actT += dt;
      const u = this.actT / this.actDur;
      if (u >= 1) { this.actT = -1; this.actKind = ''; }
      else { act = ACTS[this.actKind]; actK = u < 0.3 ? smooth(u / 0.3) : u < 0.6 ? 1 : 1 - smooth((u - 0.6) / 0.4); }
    }
    // 加农炮后坐：出膛那一帧后仰到最大，随后按「指数衰减 × 余弦」回正，中途向前过冲一下再稳住
    if (this.blastT >= 0) {
      this.blastT += dt;
      if (this.blastT >= BLAST_TIME) { this.blastT = -1; this.blast = 0; }
      else this.blast = this.blastAmp * Math.exp(-BLAST_DECAY * this.blastT) * Math.cos(BLAST_FREQ * this.blastT);
    }
    const bkB = s.dead ? 0 : this.blast, bkP = Math.max(0, bkB); // 后坐量（带过冲，会短暂为负）；下面弯腰带符号的 bk 是另一回事
    // 轻功踏空：火箭跳这类「踏空」状态下两脚左右交替踩踏，着地后平滑收回
    this.stepK = damp(this.stepK, s.airStep && !s.dead ? 1 : 0, 12, dt);
    const sk = this.stepK;
    if (sk > 0.002) this.stepPh += dt * AIR_STEP_RATE;
    // 蓄力：蓄满 → 保持 → 收回，三段之间用平滑曲线衔接
    let wk = 0;
    if (this.windT >= 0) {
      this.windT += dt;
      const t = this.windT, hold = this.windHold, out = Math.max(0.12, this.windDur - this.windIn - hold);
      if (t >= this.windDur) this.windT = -1;
      else wk = t < this.windIn ? smooth(t / this.windIn) : t < this.windIn + hold ? 1 : 1 - smooth((t - this.windIn - hold) / out);
    }
    this.windK = wk;
    const w = clamp(s.speed / 2.5, 0, 1);
    // 步态相位：按走过的距离推进。有腿的迈步频率放慢两成（原先每秒 4 步多，小碎步看着发紧）
    this.phase += dt * (3.5 + s.speed * st.cadence * (st.hop ? 1 : 0.8));
    const sn = Math.sin(this.phase), c = Math.cos(this.phase);
    const a = sn * w;
    this.airK = damp(this.airK, s.grounded || s.dead ? 0 : 1, 16, dt);
    const ak = this.airK;
    if (this.legL) {
      // 着地：两腿前后摆；腾空：一前一后收起。两者之间平滑过渡
      const sw = a * st.legSwing;
      let lx = lerp(sw, -0.5, ak), rx = lerp(-sw, 0.35, ak);
      // 加农炮后坐：前脚被带得往前抬一点、后脚蹬住地，像是往后一个趔趄
      lx -= bkP * 0.32 * (1 - ak); rx += bkP * 0.22 * (1 - ak);
      if (sk > 0.002) {
        // 轻功踏空：两脚反相——一只往下踩到底，另一只往前抬起来；抬起来的那只再往外撇一点，像在水面上点水
        const s2 = Math.sin(this.stepPh), liftL = 0.5 + 0.5 * s2, liftR = 1 - liftL;
        lx = lerp(lx, -0.45 - AIR_STEP_SWING * s2, sk);
        rx = lerp(rx, -0.45 + AIR_STEP_SWING * s2, sk);
        this.legL.group.rotation.z = -sk * (0.04 + AIR_STEP_SPLAY * liftL);
        this.legR.group.rotation.z = sk * (0.04 + AIR_STEP_SPLAY * liftR);
      } else this.legL.group.rotation.z = this.legR.group.rotation.z = 0;
      this.legL.group.rotation.x = lx;
      this.legR.group.rotation.x = rx;
    }
    // 弯腰：弯下 → 保持 → 直起，三段之间用平滑曲线衔接
    let bk = 0;
    if (this.bendT >= 0) {
      this.bendT += dt;
      const t = this.bendT, hold = this.bendHold, out = Math.max(0.12, this.bendDur - this.bendIn - hold);
      if (t >= this.bendDur) this.bendT = -1;
      else bk = t < this.bendIn ? smooth(t / this.bendIn) : t < this.bendIn + hold ? 1 : 1 - smooth((t - this.bendIn - hold) / out);
    }
    this.bendK = bk;
    const breathe = Math.sin(s.time * 2.2 + this.seed) * 0.012;
    // 起伏用一条平滑曲线：最低点与最高点的速度都是 0，没有折角。
    // （原先 |cos| + |sin| 每个步态周期颠 4 次、每次落地都是尖角，看起来就是抽搐）
    // 有腿：每迈一步起伏一次（两腿并拢时最高）；靠蹦跳前进的植物：每个步态周期弹起一次
    const rise = st.hop ? (st.bob + st.hop) * 0.6 * (0.5 - 0.5 * c) : st.bob * c * c;
    let hy = this.hipsY + rise * w + breathe - bk * 0.05 + (act ? act.hips * actK : 0) - wk * WIND_SQUAT;
    if (this.cast > 0) hy += Math.sin(this.cast * PI) * 0.12;
    if (sk > 0.002) hy += sk * AIR_STEP_BOB * 0.5 * Math.cos(this.stepPh * 2); // 每踩一下身体往下一沉，两脚交替时最高
    this.hips.group.position.y = hy;

    if (s.dead) {
      this.deadT += dt;
      const k = smooth(this.deadT / 0.5);
      this.pivot.rotation.x = -1.5 * k;
      this.pivot.rotation.z = 0.16 * k;
      this.pivot.position.y = 0.12 * Math.sin(k * PI);
    } else {
      this.deadT = 0;
      this.pivot.rotation.x = st.lean * w + (act ? act.lean * actK : 0) - wk * WIND_LEAN - bkB * BLAST_LEAN + sk * AIR_STEP_LEAN;
      this.pivot.rotation.y = wk * WIND_TWIST * (1 - bkP); // 蓄力时身体微微侧转（从背后也看得出来），出膛瞬间转回
      this.pivot.rotation.z = (s.stun ? Math.sin(s.time * 22) * 0.07 : 0) + sn * (st.sway || 0) * w - sk * AIR_STEP_SWAY * Math.sin(this.stepPh);
      this.pivot.position.y = 0;
    }
    // 上身前倾约 80°：背上的发射筒随之朝前，从后脑勺上方发射。头向后仰、手臂抬平（弩不会戳进地里）；
    // 发射筒做得比头短，仰头不会碰到筒口。弯腰期间头和手臂不跟随瞄准角度，姿势固定。
    // 加农炮后坐：上身再往后仰一截（腿和脚留在原地）
    if (this.torso) this.torso.group.rotation.x = bk * 1.4 - bkB * BLAST_TORSO;
    // 蹦跳的植物：落地时略微压扁、腾空时略微拉长，让弹跳看起来是有意为之而不是抖动
    const sq = st.hop ? c * w : 0; // 落地 +1，最高点 -1
    const sxz = (1 - 0.03 * ak) * (1 + 0.025 * sq);
    this.pivot.scale.set(sxz, (1 + 0.06 * ak) * (1 - 0.04 * sq) * (1 - 0.05 * bkP), sxz); // 后坐瞬间被压矮一点（脚底不动）

    const aimK = 1 - bk;
    // 踏空时身体前倾，头和手里的枪反向补偿，枪口仍然对着准星
    if (this.head) this.head.group.rotation.x = Math.max(this.headBase - s.pitch * st.headPitch * aimK - bk * BEND_HEAD + (act ? act.head * actK : 0) - wk * WIND_HEAD - bkB * BLAST_HEAD - sk * AIR_STEP_LEAN, this.headBase - this.headBack);
    if (this.armR) {
      let rx = this.armRBase - s.pitch * st.armPitch * aimK - this.recoil * st.recoilArm - bk * BEND_ARM - bkB * BLAST_ARM;
      if (this.swingT >= 0) {
        this.swingT += dt;
        const k = this.swingT / 0.32;
        if (k >= 1) this.swingT = -1; else rx += lerp(-1.25, 0.95, smooth(Math.min(1, k * 1.35)));
      }
      const up = act ? this.upR[1] * act.armR * actK : 0;
      this.armR.group.rotation.x = rx + (this.upR[0] === 'x' ? up : 0);
      this.armR.group.rotation.z = this.upR[0] === 'z' ? up : 0;
    }
    if (this.armL) {
      const base = this.armLBase + (st.aimArmL ? -s.pitch * st.aimLk * aimK : 0) + (st.swingArmL ? a * st.swingArmL : 0) - this.recoilL * st.recoilArm - bkB * BLAST_ARM;
      const k = this.armLShield, up = act ? this.upL[1] * act.armL * actK : 0;
      this.armL.group.rotation.x = base * (1 - k) - 1.45 * k - bk * BEND_ARM_L + (this.upL[0] === 'x' ? up : 0);
      this.armL.group.rotation.z = 0.22 * k + (this.upL[0] === 'z' ? up : 0);
    }
    if (this.rocketTip) this.rocketTip.group.visible = this.rocketLoaded;
    if (this.flash > 0) {
      this.flash -= dt;
      this.litMat.emissive.setScalar(Math.max(0, this.flash) * 3.2);
    }
    if (this.extra) this.extra(dt, s); // 个别模型自己的附加动画（玉米：枪管旋转）
  }
}

const _m = new THREE.Matrix4(), _bx = new THREE.Vector3(), _by = new THREE.Vector3(), _bz = new THREE.Vector3();
/** 叶片朝向：局部 Y 沿 (dx,dy,dz) 为叶长，局部 X 保持水平为叶宽，局部 Z 为叶厚 */
function leafQuat(dx, dy, dz) {
  _by.set(dx, dy, dz).normalize();
  _bx.set(_by.z, 0, -_by.x);
  if (_bx.lengthSq() < 1e-6) _bx.set(1, 0, 0);
  _bx.normalize();
  _bz.crossVectors(_bx, _by);
  _q.setFromRotationMatrix(_m.makeBasis(_bx, _by, _bz));
  return _q;
}
/** 同 leafQuat，但叶面内侧朝向 (nx,ny,nz)：用来把叶片绕叶脉拧转一个角度（叶面不再总是朝上） */
function leafQuatTo(dx, dy, dz, nx, ny, nz) {
  leafQuat(dx, dy, dz);
  _bz.set(nx, ny, nz).addScaledVector(_by, -(nx * _by.x + ny * _by.y + nz * _by.z)).normalize();
  _bx.crossVectors(_by, _bz);
  return _q.setFromRotationMatrix(_m.makeBasis(_bx, _by, _bz));
}

/** 花瓣朝向：(s, c) 为花盘平面内的径向（s = sin、c = cos 角度），tilt 为花瓣向花盘背面仰起的程度（0 = 平展）。
 *  长度沿径向、宽度沿圆周切线、厚度沿法线——直接用「从 Y 轴转到径向」的最短旋转会带上一点绕花瓣轴的扭转，花瓣会歪成风车 */
function petalQuat(s, c, tilt = 0) {
  _by.set(s, c, tilt).normalize();
  _bx.set(c, -s, 0);
  _bz.crossVectors(_bx, _by);
  return _q.setFromRotationMatrix(_m.makeBasis(_bx, _by, _bz));
}

/** 贴地的一圈叶子：n 片，沿水平方向外展、叶尖略微翘起（y 为叶心高度，r0 为叶心到茎的距离） */
function rosette(p, y, n, len, wid, thick, lift, r0, c1, c2, phase = 0) {
  for (let i = 0; i < n; i++) {
    const a = i / n * TAU + phase;
    p.q(G.sph, i % 2 ? c1 : c2, Math.sin(a) * r0, y, Math.cos(a) * r0, leafQuat(Math.sin(a), lift, Math.cos(a)), wid, len, thick);
  }
}

/** 沿任意方向的圆柱（中心在 x,y,z） */
function along(p, rt, rb, h, color, x, y, z, dx, dy, dz, seg = 8, kind) {
  _d.set(dx, dy, dz).normalize();
  _q.setFromUnitVectors(UP, _d);
  p.q(cylGeo(rt, rb, seg), color, x, y, z, _q, 1, h, 1, kind);
}

// ---------- 僵尸用的圆润几何体：圆角盒 / 胶囊 / 车削体 / 中等面数的球，全部按参数缓存复用 ----------
const _e = new THREE.Euler(), _f = new THREE.Vector3(), _r = new THREE.Vector3(), _u = new THREE.Vector3(), Z_AXIS = new THREE.Vector3(0, 0, 1);
const _geoCache = new Map();
const cachedGeo = (key, make) => { let g = _geoCache.get(key); if (!g) _geoCache.set(key, (g = make())); return g; };
/** 圆角盒：w/h/d 为外形尺寸，r 为圆角半径，seg 为圆角细分（1 = 108 面，2 = 300 面） */
const rboxGeo = (w, h, d, r, seg = 2) => cachedGeo(`rb|${w}|${h}|${d}|${r}|${seg}`, () => new RoundedBoxGeometry(w, h, d, seg, r));
/** 胶囊：r 为半径，len 为中段长度（总长 len + 2r），沿 Y 轴、中心在原点 */
const capGeo = (r, len, seg = 8, capSeg = 3) => cachedGeo(`cap|${r}|${len}|${seg}|${capSeg}`, () => new THREE.CapsuleGeometry(r, len, capSeg, seg));
/** 车削体：pts 为自下而上的 [半径, 高度] 轮廓，绕 Y 轴旋转 */
const latheGeo = (pts, seg = 12) => cachedGeo(`lat|${seg}|${pts.join(';')}`, () => new THREE.LatheGeometry(pts.map(([x, y]) => new THREE.Vector2(x, y)), seg));
/** 圆角圆柱：r 半径，h 高度，b 上下边缘的倒角 */
const rcylGeo = (r, h, b = 0.02, seg = 10) => latheGeo([[0, -h / 2], [r - b, -h / 2], [r, -h / 2 + b], [r, h / 2 - b], [r - b, h / 2], [0, h / 2]], seg);
/** 中等面数的球（直径 1）：10 × 7 圈 = 120 面 */
const ballGeo = (seg = 10, rings = 7) => cachedGeo(`sph|${seg}|${rings}`, () => new THREE.SphereGeometry(0.5, seg, rings));

/**
 * 圆角矩形截面的「回转体」：截面 w×d、四角半径 r，pts 为自下而上的 [外扩, 高度] 轮廓（外扩 0 = 截面本身，负数向内收）。
 * 躯干、背心、腰带、反光条都用它，截面完全同心，一圈圈套上去不会互相穿模。
 */
function rrGeo(w, d, r, pts, cornerSeg = 3, caps = true) {
  return cachedGeo(`rr|${w}|${d}|${r}|${cornerSeg}|${caps}|${pts.join(';')}`, () => {
    const hw = w / 2 - r, hd = d / 2 - r, ring = [];
    for (let c = 0; c < 4; c++) {
      const cx = c === 0 || c === 3 ? hw : -hw, cz = c < 2 ? hd : -hd;
      for (let k = 0; k <= cornerSeg; k++) {
        const a = (c + k / cornerSeg) * H, ca = Math.cos(a), sa = Math.sin(a);
        ring.push([cx + ca * r, cz + sa * r, ca, sa]);
      }
    }
    const N = ring.length, M = pts.length, pos = [], nor = [], idx = [], n2 = [];
    for (let j = 0; j < M; j++) { // 轮廓法线（外扩 / 高度），取相邻两段的平均，和 LatheGeometry 一样
      const a = pts[Math.max(0, j - 1)], b = pts[Math.min(M - 1, j + 1)];
      const dx = b[0] - a[0], dy = b[1] - a[1], l = Math.hypot(dx, dy) || 1;
      n2.push([dy / l, -dx / l]);
    }
    for (let j = 0; j < M; j++) for (let i = 0; i < N; i++) {
      const q = ring[i], o = pts[j][0];
      pos.push(q[0] + q[2] * o, pts[j][1], q[1] + q[3] * o);
      nor.push(q[2] * n2[j][0], n2[j][1], q[3] * n2[j][0]);
    }
    for (let j = 0; j < M - 1; j++) for (let i = 0; i < N; i++) {
      const a = j * N + i, b = j * N + (i + 1) % N, c = a + N, e = b + N;
      idx.push(a, b, c, b, e, c);
    }
    if (caps) {
      const lo = pos.length / 3;
      pos.push(0, pts[0][1], 0, 0, pts[M - 1][1], 0);
      nor.push(0, -1, 0, 0, 1, 0);
      for (let i = 0; i < N; i++) { const j = (i + 1) % N; idx.push(lo, j, i, lo + 1, (M - 1) * N + i, (M - 1) * N + j); }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
    g.setIndex(idx);
    const p = g.attributes.position, n = g.attributes.normal, ix = g.index.array; // 注意：setIndex 会拷贝一份，要改它自己的索引
    const a = new THREE.Vector3(), b = new THREE.Vector3(), c = new THREE.Vector3(), fn = new THREE.Vector3(), vn = new THREE.Vector3();
    for (let i = 0; i < ix.length; i += 3) { // 保证三角形朝外
      a.fromBufferAttribute(p, ix[i]); b.fromBufferAttribute(p, ix[i + 1]); c.fromBufferAttribute(p, ix[i + 2]);
      fn.subVectors(b, a).cross(c.sub(a));
      vn.fromBufferAttribute(n, ix[i]).add(a.fromBufferAttribute(n, ix[i + 1])).add(a.fromBufferAttribute(n, ix[i + 2]));
      if (fn.dot(vn) < 0) { const t = ix[i + 1]; ix[i + 1] = ix[i + 2]; ix[i + 2] = t; }
    }
    return g;
  });
}
/** 躯干轮廓：底 y0、顶 y1，底部倒角 b0、顶部倒角 b1（顶部收得更圆，肩膀更溜） */
const torsoPts = (y0, y1, b0 = 0.05, b1 = 0.08) => [[-b0, y0], [-b0 * 0.3, y0 + b0 * 0.3], [0, y0 + b0], [0, y1 - b1], [-b1 * 0.3, y1 - b1 * 0.3], [-b1 * 0.75, y1 - b1 * 0.08], [-b1 * 1.5, y1]];
/** 套在圆角矩形躯干外面的一圈（腰带 / 反光条）：截面就是躯干截面外扩 o，高度 h */
const ringGeo = (w, d, r, h, o = 0.015) => rrGeo(w + o * 2, d + o * 2, r + o, [[-o, -h / 2], [-o * 0.3, -h / 2 + o * 0.3], [0, -h / 2 + o], [0, h / 2 - o], [-o * 0.3, h / 2 - o * 0.3], [-o, h / 2]], 3, false);
/** 圆角矩形截面的柱体（鞋身 / 背心 / 锤头）：w×h×d，四角 r，上下倒角 b */
const rrBox = (w, h, d, r, b) => rrGeo(w, d, r, [[-b, -h / 2], [-b * 0.3, -h / 2 + b * 0.3], [0, -h / 2 + b], [0, h / 2 - b], [-b * 0.3, h / 2 - b * 0.3], [-b, h / 2]], 3, true);
/** 腿的车削轮廓：髋部 y=0 到脚踝 y=-len，上粗下细，膝盖与小腿肚略微鼓起 */
const legPts = (r0, len, r1) => [[0, -len], [r1 * 0.8, -len], [r1, -len + r1 * 0.25], [r1 * 1.12, -len * 0.62], [r1 * 1.02, -len * 0.48], [r0 * 0.98, -len * 0.2], [r0, -0.04], [r0 * 0.85, 0], [0, 0]];

/** 圆角盒（seg 1 = 108 面，2 = 300 面） */
function rb(p, w, h, d, r, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, seg = 2, kind) {
  return p.q(rboxGeo(w, h, d, r, seg), color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), 1, 1, 1, kind);
}
/** 胶囊：中心在 (x,y,z)，rx/rz 旋转 */
function cap(p, r, len, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, seg = 8, kind) {
  return p.q(capGeo(r, len, seg), color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), 1, 1, 1, kind);
}
/** 沿任意方向的胶囊（中心在 x,y,z） */
function capAlong(p, r, len, color, x, y, z, dx, dy, dz, seg = 8, kind, capSeg = 3) {
  _d.set(dx, dy, dz).normalize();
  return p.q(capGeo(r, len, seg, capSeg), color, x, y, z, _q.setFromUnitVectors(UP, _d), 1, 1, 1, kind);
}
/** 沿任意方向的圆环（环面法线朝 dx,dy,dz） */
function ringAlong(p, R, r, color, x, y, z, dx, dy, dz, seg = 10, kind) {
  _d.set(dx, dy, dz).normalize();
  return p.q(torusGeo(R, r, TAU, seg), color, x, y, z, _q.setFromUnitVectors(Z_AXIS, _d), 1, 1, 1, kind);
}
/** 车削体 / 圆角圆柱（sx/sz 可把截面压成椭圆） */
function lat(p, geo, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1, kind) {
  return p.q(geo, color, x, y, z, _q.setFromEuler(_e.set(rx, ry, rz)), sx, sy, sz, kind);
}
/** 中等面数的椭球（seg 8 = 64 面，10 = 120 面，12 = 168 面） */
function ball(p, r, color, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, seg = 10, kind) {
  return p.q(ballGeo(seg, Math.max(4, Math.round(seg * 0.66))), color, x, y, z, _q.identity(), r * 2 * sx, r * 2 * sy, r * 2 * sz, kind);
}
/** 极小的圆粒（眼珠、牙、纽扣、铆钉）：20 面球 */
function tiny(p, r, color, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, kind) {
  return p.q(G.sphTiny, color, x, y, z, _q.identity(), r * 2 * sx, r * 2 * sy, r * 2 * sz, kind);
}

// ============================== 植物 ==============================

/** 香橼：橙色柑橘身体、头顶绿叶、红色披风叶，臂上的发射器射出橙色激光 */
function buildCitron() {
  const r = new Rig();
  const orange = 0xff8a1e, orange2 = 0xf2700f, orangeL = 0xffb648, leaf = 0x4fae3a, leafD = 0x3a8a2c, red = 0xe8452a, red2 = 0xff6a3a, cream = 0xfff0d0, dark = 0x2a1a12, steel = 0xe8e4dc, glow = 0xffa030;
  r.hipsY = 0.34;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 柑橘身体：又矮又胖的扁球，顶部收成小尖
  t.sph(0.6, orange, 0, 0.36, 0, 1.14, 0.9, 1.14);
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * TAU;
    _q.setFromAxisAngle(UP, a);
    t.q(G.sph, i % 2 ? orange2 : orange, Math.sin(a) * 0.36, 0.36, Math.cos(a) * 0.36, _q, 0.74, 0.88, 0.74);
  }
  t.cone(0.15, 0.16, orangeL, 0, 0.9, 0, 0, 0, 0, 8);
  // 头顶绿叶
  for (let i = 0; i < 4; i++) {
    const a = i / 4 * TAU + 0.4;
    t.q(G.sph, i % 2 ? leaf : leafD, Math.sin(a) * 0.15, 1.04, Math.cos(a) * 0.15, leafQuat(Math.sin(a) * 0.7, 1, Math.cos(a) * 0.7), 0.2, 0.46, 0.08);
  }
  // 脸：大眼、浓眉、嘴
  for (const sx of [-1, 1]) {
    t.sph(0.15, 0xfff6c8, sx * 0.21, 0.46, 0.61, 1, 1.05, 0.5);
    t.sph(0.07, 0x1a1a1a, sx * 0.21, 0.45, 0.675, 1, 1.1, 0.5);
    t.sph(0.026, 0xffffff, sx * 0.195, 0.475, 0.705, 1, 1, 1, 'glow');
    t.box(0.26, 0.075, 0.06, dark, sx * 0.22, 0.64, 0.6, 0, 0, -sx * 0.42);
  }
  t.box(0.14, 0.08, 0.05, dark, 0, 0.24, 0.655);
  // 披风叶：红色叶片垂到地面，白色镶边
  for (let i = 0; i < 7; i++) {
    const a = i / 7 * TAU + 0.45, s = Math.sin(a), c = Math.cos(a);
    t.q(G.sph, cream, s * 0.61, -0.16, c * 0.61, leafQuat(s * 0.3, -1, c * 0.3), 0.52, 0.9, 0.08);
    t.q(G.sph, i % 2 ? red : red2, s * 0.65, -0.15, c * 0.65, leafQuat(s * 0.3, -1, c * 0.3), 0.44, 0.84, 0.11);
  }
  // 左臂叶片
  r.armL = r.part(r.torso.group, -0.6, 0.4, 0.05);
  r.armL.q(G.sph, leaf, -0.2, -0.1, 0.06, leafQuat(-1, -0.45, 0.3), 0.27, 0.58, 0.13);
  // 右臂激光发射器
  r.armR = r.part(r.torso.group, 0.6, 0.4, 0.05);
  r.armR.sph(0.12, leaf, 0.04, -0.02, 0.02);
  r.armR.cyl(0.1, 0.12, 0.46, steel, 0.04, -0.02, 0.28, H, 0, 0, 10);
  r.armR.torus(0.125, 0.03, red, 0.04, -0.02, 0.3);
  r.armR.torus(0.115, 0.03, red, 0.04, -0.02, 0.46);
  r.armR.cyl(0.075, 0.095, 0.14, dark, 0.04, -0.02, 0.57, H, 0, 0, 10);
  r.armR.sph(0.075, glow, 0.04, -0.02, 0.65, 1, 1, 0.5, 'glow');
  r.muzzle.position.set(0.04, -0.02, 0.72);
  r.armR.group.add(r.muzzle);
  r.upL = ['z', -1]; // 左臂是一片叶子：绕 Z 上举
  r.top = 1.5;
  Object.assign(r.style, { bob: 0.05, hop: 0.05, cadence: 1.3, lean: 0.04, sway: 0.05, swingArmL: 0.3, headPitch: 0.3 });
  return r;
}

// ============================== 僵尸 ==============================

const ZSKIN = 0x8fb08a, ZSKIN_D = 0x6f8f6b;

/** 靴子：圆角靴面 + 鼓起的鞋头 + 鞋底 + 靴筒（shaft 为靴筒高度，0 则没有；cuff 为靴筒翻边的颜色） */
function zombieBoot(p, color, sole, y = -0.78, s = 1, shaft = 0, cuff = null) {
  if (shaft) lat(p, rcylGeo(0.12 * s, shaft, 0.03 * s, 8), color, 0, y + 0.1 * s + shaft / 2, 0);
  rb(p, 0.24 * s, 0.15 * s, 0.4 * s, 0.06 * s, color, 0, y + 0.09 * s, 0.07 * s, 0, 0, 0, 1);
  ball(p, 0.12 * s, color, 0, y + 0.085 * s, 0.2 * s, 1, 0.7, 1, 8);
  rb(p, 0.26 * s, 0.05 * s, 0.44 * s, 0.02 * s, sole, 0, y + 0.02 * s, 0.07 * s, 0, 0, 0, 1);
  if (cuff) lat(p, rcylGeo(0.132 * s, 0.05 * s, 0.015 * s, 8), cuff, 0, y + 0.1 * s + shaft, 0);
}

/** 僵尸的腿：圆润的胶囊裤腿（裤腿顶端收进躯干里，转动时不露缝）+ 一圈破裤脚 + 靴子 */
function zombieLegs(r, pants, shoe = 0x2a2420, w = 0.2, sole = 0x1a1614, shaft = 0, cuff = null, tatter = !shaft, tatterY = -0.71) {
  const rr = w * 0.52;
  for (const [leg] of [[r.legL = r.part(r.hips.group, -0.15, 0, 0)], [r.legR = r.part(r.hips.group, 0.15, 0, 0)]]) {
    cap(leg, rr, 0.5, pants, 0, -0.33, 0);
    if (tatter) for (let k = 0; k < 6; k++) {
      const a = k / 6 * TAU + 0.3;
      leg.cone(0.045, 0.11, pants, Math.sin(a) * rr * 0.85, tatterY, Math.cos(a) * rr * 0.85, PI, 0, 0, 6);
    }
    zombieBoot(leg, shoe, sole, -0.78, 1, shaft, cuff);
  }
}

/** 头骨 + 下巴 + 耳朵 + 眉毛 + 眼窝 + 嘴和牙（各职业再往上加帽子 / 胡子等特征） */
function zombieHead(r, y) {
  r.head = r.part(r.torso.group, 0, y, 0);
  const h = r.head;
  h.cyl(0.08, 0.09, 0.12, ZSKIN_D, 0, 0.03, 0); // 脖子
  h.sph(0.26, ZSKIN, 0, 0.3, 0, 1, 1.05, 1); // 头骨
  ball(h, 0.15, ZSKIN_D, 0, 0.13, 0.09, 0.95, 0.58, 1); // 下巴
  for (const sx of [-1, 1]) {
    ball(h, 0.07, 0x1a1a1a, sx * 0.1, 0.33, 0.22, 1, 1, 0.6); // 眼窝
    tiny(h, 0.028, 0xffe066, sx * 0.1, 0.33, 0.27, 1, 1, 1, 'glow'); // 眼珠
    ball(h, 0.055, ZSKIN_D, sx * 0.262, 0.28, -0.02, 0.45, 1, 0.75, 8); // 耳朵
    capAlong(h, 0.016, 0.08, 0x3a2e28, sx * 0.1, 0.42, 0.225, sx, 0.35, -0.45, 5, undefined, 2); // 眉毛
  }
  rb(h, 0.18, 0.05, 0.04, 0.015, 0x3a1a1a, 0, 0.15, 0.225, 0, 0, 0, 1); // 嘴
  for (const tx of [-0.05, 0, 0.05]) tiny(h, 0.02, 0xf4f1e6, tx, 0.165, 0.245, 1, 1, 0.6); // 牙
  return h;
}

/** 手：手掌 + 四根手指 + 拇指。(x,y,z) 是手掌中心，(dx,dy,dz) 是手臂方向 */
function zombieHand(p, x, y, z, dx, dy, dz, s = 1, skin = ZSKIN) {
  const f = _f.set(dx, dy, dz).normalize();
  const rt = _r.crossVectors(f, UP).normalize();
  const up = _u.crossVectors(rt, f);
  ball(p, 0.085 * s, skin, x, y, z, 1, 1, 1, 8);
  for (let i = 0; i < 4; i++) {
    const o = (i - 1.5) * 0.038 * s, k = 0.09 * s;
    capAlong(p, 0.02 * s, 0.06 * s, skin, x + rt.x * o + f.x * k, y + rt.y * o + f.y * k - 0.01 * s, z + rt.z * o + f.z * k, f.x, f.y - 0.3, f.z, 5, undefined, 2);
  }
  capAlong(p, 0.022 * s, 0.035 * s, skin, x - rt.x * 0.03 * s + up.x * 0.075 * s, y - rt.y * 0.03 * s + up.y * 0.075 * s, z - rt.z * 0.03 * s + up.z * 0.075 * s, f.x * 0.8 + up.x * 0.4, f.y * 0.8 + up.y * 0.4, f.z * 0.8 + up.z * 0.4, 5, undefined, 2);
}

/** 双手前伸持枪的手臂（右臂持枪，左臂托扶）：肩球 + 胶囊上臂 + 袖口 + 胶囊前臂 + 带手指的手 */
function zombieArms(r, sleeve, y = 0.55, sx = 0.36, size = 1, cuff = null) {
  const S = size, cf = cuff || sleeve;
  const ax = 0.535, ay = -0.267, az = 0.802; // 左臂的朝向（已归一化）
  r.armR = r.part(r.torso.group, sx, y, 0);
  ball(r.armR, 0.105 * S, sleeve, 0, -0.02, 0, 1, 1, 1, 8);
  capAlong(r.armR, 0.085 * S, 0.24 * S, sleeve, 0, -0.05, 0.17, 0, 0, 1);
  ringAlong(r.armR, 0.082 * S, 0.022 * S, cf, 0, -0.05, 0.33, 0, 0, 1, 8);
  capAlong(r.armR, 0.072 * S, 0.24 * S, ZSKIN, -0.08, -0.1, 0.45, 0, 0, 1);
  zombieHand(r.armR, -0.15, -0.1, 0.6, 0, 0, 1, S);
  r.armL = r.part(r.torso.group, -sx, y, 0);
  ball(r.armL, 0.105 * S, sleeve, 0, -0.02, 0, 1, 1, 1, 8);
  capAlong(r.armL, 0.085 * S, 0.26 * S, sleeve, 0.1, -0.06, 0.15, ax, ay, az);
  ringAlong(r.armL, 0.082 * S, 0.022 * S, cf, 0.1 + ax * 0.13, -0.06 + ay * 0.13, 0.15 + az * 0.13, ax, ay, az, 8);
  capAlong(r.armL, 0.072 * S, 0.3 * S, ZSKIN, 0.35, -0.11, 0.48, 0.3, -0.02, 0.36);
  zombieHand(r.armL, 0.5, -0.12, 0.66, 0.3, -0.02, 0.36, S);
}

/** 海盗船长：三角帽、大胡子、眼罩、红色长外套，右手提着一门手炮 */
/** 海盗船长：三角帽、红头巾、大胡子、眼罩、红色长外套与金肩章，右手提着一门手炮 */
function buildPirate() {
  const r = new Rig();
  const coat = 0xa82a2a, coatD = 0x7a1c1c, gold = 0xe0b23a, shirt = 0xf1ead8, pants = 0x2a2f45, boot = 0x2a2420, steel = 0x555b66, iron = 0x2a2a2e, wood = 0x7a4a24, beard = 0x3a2a22, sole = 0x151210, scarf = 0xb02a2a;
  r.hipsY = 0.78;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  zombieLegs(r, pants, boot, 0.22, sole, 0.24, 0x3a2a22);
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 躯干：圆润的红色长外套 + 凸出的肚子
  lat(t, rrGeo(0.68, 0.4, 0.11, torsoPts(0.02, 0.68)), coat);
  ball(t, 0.31, coat, 0, 0.2, 0.04, 1.05, 1, 0.7, 12);
  // 衬衫前襟 + 金边 + 金扣
  rb(t, 0.2, 0.6, 0.1, 0.02, shirt, 0, 0.36, 0.23, 0, 0, 0, 1);
  for (const by of [0.2, 0.34, 0.48]) tiny(t, 0.028, gold, 0, by, 0.285);
  for (const sx of [-1, 1]) {
    rb(t, 0.06, 0.66, 0.1, 0.02, gold, sx * 0.13, 0.35, 0.23, 0, 0, 0, 1);
    // 肩章：金垫 + 一排流苏
    ball(t, 0.15, gold, sx * 0.34, 0.66, 0, 1.05, 0.42, 1.15);
    for (let k = 0; k < 4; k++) t.cone(0.022, 0.08, gold, sx * 0.46, 0.61, -0.1 + k * 0.067, PI, 0, 0, 6);
  }
  // 腰带 + 金扣
  lat(t, ringGeo(0.68, 0.4, 0.11, 0.11, 0.05), 0x3a2a22, 0, 0.08, 0);
  rb(t, 0.15, 0.14, 0.06, 0.02, gold, 0, 0.08, 0.26, 0, 0, 0, 1);
  // 衣摆：两片圆润的下摆
  for (const sx of [-1, 1]) rb(t, 0.27, 0.42, 0.42, 0.07, coatD, sx * 0.2, -0.14, -0.02, 0, 0, 0, 1);
  zombieArms(r, coat, 0.55, 0.36, 1, gold);
  // 左手铁钩
  r.armL.cyl(0.035, 0.035, 0.1, steel, 0.5, -0.12, 0.7, H, 0, 0, 6);
  r.armL.torus(0.09, 0.022, 0xc8ccd2, 0.5, -0.2, 0.76, 0, H, 0, PI * 1.3);
  // 右手手炮：圆角木托 + 粗铁管 + 外翻的喇叭口
  rb(r.armR, 0.09, 0.11, 0.5, 0.03, wood, -0.2, -0.12, 0.5, 0.25, 0, 0, 1);
  r.armR.cyl(0.085, 0.1, 0.62, iron, -0.2, -0.04, 0.9, H, 0, 0, 10);
  r.armR.torus(0.105, 0.022, gold, -0.2, -0.04, 0.68);
  r.armR.torus(0.1, 0.022, gold, -0.2, -0.04, 1.05);
  r.armR.cyl(0.17, 0.09, 0.18, iron, -0.2, -0.04, 1.28, H, 0, 0, 12);
  r.armR.cyl(0.13, 0.13, 0.02, 0x0c0c0e, -0.2, -0.04, 1.375, H, 0, 0, 12);
  r.armR.sph(0.05, 0xff7a2a, -0.2, 0.02, 0.66, 1, 1, 1, 'glow');
  r.muzzle.position.set(-0.2, -0.04, 1.4);
  r.armR.group.add(r.muzzle);
  const h = zombieHead(r, 0.62);
  // 大胡子 + 八字胡
  ball(h, 0.24, beard, 0, 0.1, 0.1, 1.15, 0.9, 1.0, 12);
  for (const sx of [-1, 1]) {
    ball(h, 0.11, beard, sx * 0.17, 0.2, 0.14, 1, 1.3, 1, 12);
    ball(h, 0.07, beard, sx * 0.085, 0.215, 0.265, 1.5, 0.55, 0.7, 8);
  }
  ball(h, 0.1, beard, 0, -0.02, 0.16, 1.1, 1.2, 1, 12);
  h.sph(0.05, 0xc06a5a, 0, 0.25, 0.27);
  // 眼罩
  ball(h, 0.085, 0x1a1a1a, 0.1, 0.33, 0.235, 1, 1, 0.6);
  h.torus(0.275, 0.012, 0x1a1a1a, 0, 0.33, 0, 0.35, 0, 0);
  // 头巾：帽子下露出的一圈红布，脑后打结垂下两条布带
  ringAlong(h, 0.225, 0.032, scarf, 0, 0.45, 0, 0, 1, 0);
  ball(h, 0.045, scarf, 0, 0.44, -0.25, 1, 1, 1, 8);
  for (const sx of [-1, 1]) capAlong(h, 0.026, 0.1, scarf, sx * 0.045, 0.36, -0.275, sx * 0.35, -1, -0.25, 5, undefined, 2);
  // 耳环
  h.torus(0.03, 0.008, gold, 0.285, 0.235, -0.02, 0, H, 0);
  // 三角帽：宽帽檐 + 圆角帽冠 + 金边 + 骷髅徽
  h.cyl(0.52, 0.52, 0.035, 0x1c1c20, 0, 0.5, 0, 0, 0, 0, 3);
  h.cyl(0.5, 0.5, 0.05, 0x1c1c20, 0, 0.51, 0, 0, PI / 3, 0, 3);
  lat(h, rcylGeo(0.27, 0.2, 0.04), 0x1c1c20, 0, 0.6, 0);
  h.torus(0.27, 0.02, gold, 0, 0.51, 0, H);
  ball(h, 0.06, 0xf4f1e6, 0, 0.6, 0.262, 1, 1.1, 0.5, 8);
  h.box(0.08, 0.03, 0.03, 0xf4f1e6, 0, 0.54, 0.262);
  r.top = 2.2;
  Object.assign(r.style, { legSwing: 0.65, bob: 0.05, cadence: 1.5, lean: 0.1, headPitch: 0.5 });
  return r;
}

/** 建筑工：黄色安全帽、橙色反光背心、工具腰带，手持射钉枪 */
/** 建筑工：黄色安全帽、橙色反光背心、工具腰带，手持射钉枪 */
function buildBuilder() {
  const r = new Rig();
  const jeans = 0x3a5a8a, shirt = 0x8a94a0, vest = 0xf08a24, stripe = 0xf2f24a, boot = 0x6f4520, hat = 0xf2c230, black = 0x1c1c1e, steel = 0xb0b7c0, belt = 0x7a5230;
  r.hipsY = 0.78;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  zombieLegs(r, jeans, boot, 0.22, 0x2a1a0e);
  for (const leg of [r.legL, r.legR]) rb(leg, 0.17, 0.17, 0.07, 0.03, black, 0, -0.36, 0.1, 0, 0, 0, 1); // 护膝
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 躯干：衬衫 + 罩在外面的橙色反光背心（胸前敞开露出衬衫）+ 两条反光条
  lat(t, rrGeo(0.66, 0.4, 0.1, torsoPts(0.02, 0.68)), shirt);
  lat(t, rrGeo(0.69, 0.43, 0.115, [[-0.03, 0.06], [0, 0.09], [0, 0.63], [-0.03, 0.66]]), vest);
  rb(t, 0.2, 0.62, 0.1, 0.02, shirt, 0, 0.36, 0.185, 0, 0, 0, 1);
  for (const yy of [0.24, 0.48]) lat(t, ringGeo(0.69, 0.43, 0.115, 0.06), stripe, 0, yy, 0);
  // 工具腰带：皮尺、工具包、锤子
  lat(t, ringGeo(0.66, 0.4, 0.1, 0.11, 0.02), belt, 0, 0.065, 0);
  rb(t, 0.13, 0.14, 0.07, 0.025, 0xf2c230, 0.24, 0.03, 0.225, 0, 0, 0, 1);
  rb(t, 0.18, 0.2, 0.1, 0.035, 0x5a3a22, -0.26, -0.04, 0.21, 0, 0, 0, 1);
  t.cyl(0.02, 0.02, 0.26, 0x8a5a2b, 0.3, -0.02, -0.12, 0.2, 0, 0, 6);
  rb(t, 0.16, 0.07, 0.07, 0.02, steel, 0.3, 0.11, -0.14, 0.2, 0, 0, 1);
  zombieArms(r, shirt, 0.55, 0.36, 1, shirt);
  // 射钉枪：橙黑枪身 + 斜插的钉匣 + 细长枪嘴
  rb(r.armR, 0.11, 0.17, 0.42, 0.03, vest, -0.2, -0.05, 0.78, 0, 0, 0, 1);
  rb(r.armR, 0.12, 0.06, 0.3, 0.02, black, -0.2, 0.05, 0.8, 0, 0, 0, 1);
  rb(r.armR, 0.07, 0.22, 0.08, 0.025, black, -0.2, -0.2, 0.62, 0, 0, 0, 1);
  rb(r.armR, 0.07, 0.3, 0.1, 0.025, steel, -0.2, -0.2, 0.92, -0.5, 0, 0, 1);
  r.armR.cyl(0.035, 0.045, 0.3, steel, -0.2, -0.05, 1.12, H, 0, 0, 8);
  r.armR.cyl(0.02, 0.02, 0.1, 0x555b66, -0.2, -0.05, 1.3, H, 0, 0, 6);
  tiny(r.armR, 0.03, 0xffe066, -0.2, 0.06, 0.64, 1, 1, 1, 'glow');
  r.muzzle.position.set(-0.2, -0.05, 1.36);
  r.armR.group.add(r.muzzle);
  const h = zombieHead(r, 0.62);
  // 安全帽：半球帽顶 + 圆角帽檐 + 帽舌 + 顶脊 + 帽徽
  h.hemi(0.31, hat, 0, 0.36, 0, 1, 0.9, 1.08);
  lat(h, rcylGeo(0.37, 0.035, 0.012, 14), hat, 0, 0.365, 0.02);
  rb(h, 0.24, 0.03, 0.16, 0.012, hat, 0, 0.37, 0.34, 0, 0, 0, 1);
  rb(h, 0.07, 0.08, 0.56, 0.03, 0xe0aa20, 0, 0.6, 0, 0, 0, 0, 1);
  rb(h, 0.09, 0.07, 0.02, 0.008, 0x2a6fb0, 0, 0.47, 0.3, -0.35, 0, 0, 1);
  ball(h, 0.05, 0xc06a5a, 0, 0.25, 0.26, 1, 1, 1, 8);
  rb(h, 0.07, 0.02, 0.1, 0.008, 0xd96a7a, 0, 0.1, 0.27, 0, 0, 0, 1);
  // 嘴里叼着一根铅笔
  h.cyl(0.012, 0.012, 0.2, 0xf2c230, 0.1, 0.15, 0.3, 0, 0, H, 5);
  tiny(h, 0.014, 0xe86a8a, 0.2, 0.15, 0.3);
  r.top = 2.05;
  Object.assign(r.style, { legSwing: 0.65, bob: 0.05, cadence: 1.5, lean: 0.1, headPitch: 0.5 });
  return r;
}

// ---------- 通用的小几何体：球壳、色带、弧形圆管、五角星 ----------
/** 带 position / normal 的非索引几何体：build(tri) 往里塞三角形；tri(a, b, c, na, nb, nc) 会把绕序调成朝 na 那一侧。colorFn(p) 给出逐顶点色（不传就不写颜色，由 colored 刷成单色） */
function meshGeo(build, colorFn) {
  const pos = [], nor = [], col = [];
  build((a, b, c, na, nb, nc) => {
    const ux = b[0] - a[0], uy = b[1] - a[1], uz = b[2] - a[2], vx = c[0] - a[0], vy = c[1] - a[1], vz = c[2] - a[2];
    const fx = uy * vz - uz * vy, fy = uz * vx - ux * vz, fz = ux * vy - uy * vx;
    if (fx * (na[0] + nb[0] + nc[0]) + fy * (na[1] + nb[1] + nc[1]) + fz * (na[2] + nb[2] + nc[2]) < 0) { const t = b; b = c; c = t; const tn = nb; nb = nc; nc = tn; }
    for (const [p, n] of [[a, na], [b, nb], [c, nc]]) {
      pos.push(p[0], p[1], p[2]); nor.push(n[0], n[1], n[2]);
      if (colorFn) { const k = colorFn(p); col.push(k[0], k[1], k[2]); }
    }
  });
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  if (colorFn) g.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  return g;
}

/** 球壳的一块：外半径 R、壁厚 t；th0→th1 是自 +Y 极点量起的极角，ph0 起跨 phLen 的方位角（ph = π/2 朝 +Z）。返回 { outer, inner, rim }：外壳、内衬（法线朝里）、edges 指定的封边（t 上 b 下 l 左 r 右） */
function shellGeo(R, t, ph0, phLen, th0, th1, wSeg = 18, hSeg = 6, edges = 'tblr') {
  const key = `shell|${R}|${t}|${ph0}|${phLen}|${th0}|${th1}|${wSeg}|${hSeg}|${edges}`;
  const dir = (i, j) => { const ph = ph0 + phLen * i / wSeg, th = th0 + (th1 - th0) * j / hSeg; return [-Math.cos(ph) * Math.sin(th), Math.cos(th), Math.sin(ph) * Math.sin(th)]; };
  const at = (d, r) => [d[0] * r, d[1] * r, d[2] * r], neg = (d) => [-d[0], -d[1], -d[2]];
  const face = (tri, r, n) => {
    for (let j = 0; j < hSeg; j++) for (let i = 0; i < wSeg; i++) {
      const a = dir(i, j), b = dir(i + 1, j), c = dir(i, j + 1), d = dir(i + 1, j + 1);
      tri(at(a, r), at(c, r), at(d, r), n(a), n(c), n(d)); tri(at(a, r), at(d, r), at(b, r), n(a), n(d), n(b));
    }
  };
  const outer = cachedGeo(key + '|o', () => meshGeo((tri) => face(tri, R, (d) => d)));
  const inner = cachedGeo(key + '|i', () => meshGeo((tri) => face(tri, R - t, neg)));
  const rim = cachedGeo(key + '|r', () => meshGeo((tri) => {
    const strip = (ia, ja, ib, jb, is, js) => { // 外沿 (ia,ja)→(ib,jb)，(is,js) 是壳面内侧的邻点：封边的法线指向这块之外
      const da = dir(ia, ja), db = dir(ib, jb), s = dir(is, js);
      let o = [da[0] + db[0] - 2 * s[0], da[1] + db[1] - 2 * s[1], da[2] + db[2] - 2 * s[2]];
      const ol = Math.hypot(o[0], o[1], o[2]) || 1; o = [o[0] / ol, o[1] / ol, o[2] / ol];
      tri(at(da, R), at(db, R), at(db, R - t), o, o, o); tri(at(da, R), at(db, R - t), at(da, R - t), o, o, o);
    };
    if (edges.includes('t')) for (let i = 0; i < wSeg; i++) strip(i, 0, i + 1, 0, i, 1);
    if (edges.includes('b')) for (let i = 0; i < wSeg; i++) strip(i, hSeg, i + 1, hSeg, i, hSeg - 1);
    if (edges.includes('l')) for (let j = 0; j < hSeg; j++) strip(0, j, 0, j + 1, 1, j);
    if (edges.includes('r')) for (let j = 0; j < hSeg; j++) strip(wSeg, j, wSeg, j + 1, wSeg - 1, j);
  }));
  return { outer, inner, rim };
}

/** 贴在球面上的一条色带：沿 YZ 平面上的大圆从 a0 走到 a1（a = 0 朝 +Z，π/2 朝 +Y），宽 w，横向偏置 off */
function ribbonGeo(R, w, a0, a1, off = 0, seg = 20) {
  return cachedGeo(`rib|${R}|${w}|${a0}|${a1}|${off}|${seg}`, () => meshGeo((tri) => {
    const pt = (a, s) => { const x = off + s * w / 2, rho = Math.sqrt(Math.max(0, R * R - x * x)), p = [x, rho * Math.sin(a), rho * Math.cos(a)], l = Math.hypot(p[0], p[1], p[2]); return [p, [p[0] / l, p[1] / l, p[2] / l]]; };
    for (let i = 0; i < seg; i++) {
      const a = a0 + (a1 - a0) * i / seg, b = a0 + (a1 - a0) * (i + 1) / seg;
      const [p0, n0] = pt(a, -1), [p1, n1] = pt(a, 1), [q0, m0] = pt(b, -1), [q1, m1] = pt(b, 1);
      tri(p0, p1, q1, n0, n1, m1); tri(p0, q1, q0, n0, m1, m0);
    }
  }));
}

/** 水平弧形圆管：半径 R 的圆弧（圆心在原点，a = 0 朝 +Z，正方向朝 +X），从 a0 到 a1 */
function arcTubeGeo(R, r, a0, a1, seg = 12, tubeSeg = 6) {
  return cachedGeo(`arc|${R}|${r}|${a0}|${a1}|${seg}|${tubeSeg}`, () => meshGeo((tri) => {
    const pt = (a, b) => { const sa = Math.sin(a), ca = Math.cos(a), cb = Math.cos(b), sb = Math.sin(b), n = [sa * cb, sb, ca * cb]; return [[(R + r * cb) * sa, r * sb, (R + r * cb) * ca], n]; };
    for (let i = 0; i < seg; i++) {
      const a = a0 + (a1 - a0) * i / seg, c = a0 + (a1 - a0) * (i + 1) / seg;
      for (let k = 0; k < tubeSeg; k++) {
        const b = TAU * k / tubeSeg, d = TAU * (k + 1) / tubeSeg;
        const [p0, n0] = pt(a, b), [p1, n1] = pt(a, d), [q0, m0] = pt(c, b), [q1, m1] = pt(c, d);
        tri(p0, p1, q1, n0, n1, m1); tri(p0, q1, q0, n0, m1, m0);
      }
    }
  }));
}

/** 五角星（朝 +Z，略微鼓起）：外半径 ro、内半径 ri */
function starGeo(ro, ri, thick = 0.012) {
  return cachedGeo(`star|${ro}|${ri}|${thick}`, () => meshGeo((tri) => {
    const P = [], N = [0, 0, 1], c = [0, 0, thick + 0.004];
    for (let i = 0; i < 10; i++) { const a = H + i * PI / 5, r = i % 2 ? ri : ro; P.push([Math.cos(a) * r, Math.sin(a) * r, thick]); }
    for (let i = 0; i < 10; i++) {
      const a = P[i], b = P[(i + 1) % 10], a0 = [a[0], a[1], 0], b0 = [b[0], b[1], 0], mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2, l = Math.hypot(mx, my) || 1, n = [mx / l, my / l, 0];
      tri(c, a, b, N, N, N); tri(a0, b0, b, n, n, n); tri(a0, b, a, n, n, n);
    }
  }));
}

let _football = null;
/** 橄榄球（长轴沿 Z，缝线在 +Y）：皮面 + 两端的白色环带 + 四条拼缝 + 缝线。返回一组带顶点色的几何体，手里和飞行中的橄榄球共用 */
export function footballParts() {
  if (_football) return _football;
  const L = 0.21, W = 0.13, K = 16, M = 16, lace = 0xf4f1e6, seam = 0x4a2610;
  const prof = (u) => W * Math.pow(Math.max(0, 1 - Math.pow(Math.abs(u), 2.3)), 0.68); // u ∈ [-1, 1] 处的半径
  const pt = (u, a, lift = 0) => { // 皮面上的一点（lift 沿半径抬起一点，给环带和拼缝用）与法线
    const dr = (prof(Math.min(1, u + 0.02)) - prof(Math.max(-1, u - 0.02))) / (0.04 * L); // dr/dz
    const n = [Math.cos(a), Math.sin(a), -dr], l = Math.hypot(n[0], n[1], n[2]) || 1, r = prof(u) + lift;
    return { p: [r * Math.cos(a), r * Math.sin(a), u * L], n: [n[0] / l, n[1] / l, n[2] / l] };
  };
  const grid = (tri, u0, u1, seg, a0, a1, m, lift) => {
    for (let k = 0; k < seg; k++) {
      const ua = u0 + (u1 - u0) * k / seg, ub = u0 + (u1 - u0) * (k + 1) / seg;
      for (let i = 0; i < m; i++) {
        const aa = a0 + (a1 - a0) * i / m, ab = a0 + (a1 - a0) * (i + 1) / m;
        const A = pt(ua, aa, lift), B = pt(ua, ab, lift), D = pt(ub, aa, lift), E = pt(ub, ab, lift);
        tri(A.p, B.p, E.p, A.n, B.n, E.n); tri(A.p, E.p, D.p, A.n, E.n, D.n);
      }
    }
  };
  const cTop = new THREE.Color(0x9c5a2c), cBot = new THREE.Color(0x70401e), c = new THREE.Color();
  const list = [
    cachedGeo('football|body', () => meshGeo((tri) => grid(tri, -1, 1, K, 0, TAU, M, 0), (p) => c.copy(cBot).lerp(cTop, 0.5 + 0.5 * p[1] / W).toArray())),
    colored(cachedGeo('football|band', () => meshGeo((tri) => { grid(tri, 0.56, 0.7, 3, 0, TAU, M, 0.003); grid(tri, -0.7, -0.56, 3, 0, TAU, M, 0.003); })), lace),
    colored(cachedGeo('football|seam', () => meshGeo((tri) => { for (let i = 0; i < 4; i++) grid(tri, -0.96, 0.96, 14, i * H - 0.03, i * H + 0.03, 1, 0.002); })), seam),
    colored(cachedGeo('football|lace', () => meshGeo((tri) => grid(tri, -0.3, 0.3, 6, H - 0.065, H + 0.065, 2, 0.004))), lace),
  ];
  for (let k = 0; k < 8; k++) { // 八道横着的缝线
    const u = -0.2625 + k * 0.075;
    list.push(colored(capGeo(0.0045, 0.036, 5, 2), lace).applyMatrix4(compose(0, prof(u) + 0.006, u * L, 0, 0, H)));
  }
  return (_football = list);
}

/** 橄榄球运动员：带开口和面罩的头盔、宽大的护肩、红色球衣与护具，右手托着橄榄球（投掷） */
function buildFootball() {
  const r = new Rig();
  const red = 0xc0392b, redD = 0x8f2a20, redDD = 0x6b1d16, white = 0xf4f1e6, yellow = 0xf2c230, steel = 0xb0b7c0, black = 0x2a2a2e, pad = 0xfaf8f0, pants = 0xe9e5d8, liner = 0x33363c;
  r.hipsY = 0.95;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  // 裤子的护垫：髋部两侧
  for (const sx of [-1, 1]) ball(r.hips, 0.16, pad, sx * 0.34, -0.1, 0, 0.75, 1.1, 1.2, 10);
  for (const [leg, sx] of [[r.legL = r.part(r.hips.group, -0.27, 0, 0), -1], [r.legR = r.part(r.hips.group, 0.27, 0, 0), 1]]) {
    // 腿：带膝盖和小腿肚的白色紧身裤 + 侧边红条
    lat(leg, latheGeo(legPts(0.18, 0.82, 0.15), 12), pants, 0, 0.05, 0);
    capAlong(leg, 0.03, 0.6, red, sx * 0.165, -0.42, 0, 0, 1, 0, 6);
    // 大腿护垫 + 黑色护膝（上下各一条绑带）+ 袜子上的两道红条
    ball(leg, 0.12, pad, 0, -0.17, 0.1, 1, 1.5, 0.75, 10);
    ball(leg, 0.13, black, 0, -0.4, 0.085, 1, 1.25, 0.85, 10);
    tiny(leg, 0.03, white, 0, -0.385, 0.193, 1, 1, 0.5);
    ringAlong(leg, 0.158, 0.018, black, 0, -0.33, 0, 0, 1, 0, 10);
    ringAlong(leg, 0.168, 0.018, black, 0, -0.475, 0, 0, 1, 0, 10);
    ringAlong(leg, 0.16, 0.022, red, 0, -0.6, 0, 0, 1, 0, 10);
    ringAlong(leg, 0.155, 0.022, red, 0, -0.67, 0, 0, 1, 0, 10);
    // 球鞋：圆角鞋身 + 鞋头 + 鞋底 + 白色袜口 + 鞋舌 + 鞋带 + 后跟提环
    lat(leg, rrBox(0.3, 0.2, 0.46, 0.09, 0.06), black, 0, -0.84, 0.06);
    ball(leg, 0.15, black, 0, -0.84, 0.2, 1, 0.66, 1.05, 8);
    rb(leg, 0.31, 0.05, 0.47, 0.02, white, 0, -0.925, 0.06, 0, 0, 0, 1);
    ringAlong(leg, 0.165, 0.03, white, 0, -0.74, 0, 0, 1, 0, 10);
    rb(leg, 0.1, 0.09, 0.035, 0.015, red, 0, -0.715, 0.135, -0.25, 0, 0, 1);
    for (const lz of [0.15, 0.2, 0.25]) capAlong(leg, 0.012, 0.1, white, 0, -0.737, lz, 1, 0, 0, 5, undefined, 2);
    rb(leg, 0.05, 0.1, 0.03, 0.012, red, 0, -0.8, -0.175, 0, 0, 0, 1);
  }
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 躯干：圆润的红色球衣（两侧深色拼块）+ 腰带与钢扣 + 前后号码
  lat(t, rrGeo(1.0, 0.55, 0.15, torsoPts(0.04, 0.8, 0.07, 0.1)), red);
  for (const sx of [-1, 1]) rb(t, 0.05, 0.4, 0.22, 0.02, redD, sx * 0.5, 0.39, 0, 0, 0, 0, 1);
  lat(t, ringGeo(1.0, 0.55, 0.15, 0.12, 0.012), white, 0, 0.1, 0);
  lat(t, ringGeo(1.0, 0.55, 0.15, 0.05, 0.016), yellow, 0, 0.175, 0);
  rb(t, 0.18, 0.13, 0.05, 0.02, steel, 0, 0.1, 0.285, 0, 0, 0, 1, 'metal');
  rb(t, 0.1, 0.07, 0.052, 0.015, black, 0, 0.1, 0.287, 0, 0, 0, 1);
  t.box(0.12, 0.32, 0.03, white, 0, 0.36, 0.285);
  t.box(0.24, 0.07, 0.03, white, -0.04, 0.5, 0.285);
  t.box(0.24, 0.07, 0.03, white, 0, 0.215, 0.285);
  t.box(0.15, 0.36, 0.03, white, 0, 0.35, -0.285);
  t.box(0.28, 0.08, 0.03, white, -0.05, 0.5, -0.285);
  t.box(0.28, 0.08, 0.03, white, 0, 0.21, -0.285);
  // 护肩：胸背一整块护板（下缘白边、胸前系带）+ 宽大的一对肩甲（双层、白边、贴着弧面的顶部护板）+ 护颈
  rb(t, 0.84, 0.26, 0.62, 0.08, redD, 0, 0.69, 0, 0, 0, 0, 2);
  lat(t, ringGeo(0.84, 0.62, 0.08, 0.03, 0.012), white, 0, 0.575, 0);
  rb(t, 0.06, 0.2, 0.03, 0.012, redDD, 0, 0.69, 0.305, 0, 0, 0, 1);
  for (let k = 0; k < 4; k++) capAlong(t, 0.01, 0.1, white, 0, 0.63 + k * 0.04, 0.318, 1, k % 2 ? 0.3 : -0.3, 0, 5, undefined, 2);
  for (const sx of [-1, 1]) {
    ball(t, 0.37, redDD, sx * 0.58, 0.66, 0, 1.05, 0.5, 1.02, 12);
    ball(t, 0.36, redD, sx * 0.56, 0.73, 0, 1.05, 0.62, 1.0, 12);
    ringAlong(t, 0.375, 0.022, white, sx * 0.57, 0.69, 0, 0, 1, 0, 14);
    t.q(ribbonGeo(1.02, 0.42, 0.5, 2.64, 0, 12), white, sx * 0.56, 0.73, 0, _q.identity(), 0.378, 0.223, 0.36);
    t.q(ribbonGeo(1.035, 0.13, 0.5, 2.64, 0, 12), yellow, sx * 0.56, 0.73, 0, _q.identity(), 0.378, 0.223, 0.36);
    for (const pz of [-1, 1]) tiny(t, 0.02, steel, sx * 0.61, 0.864, pz * 0.303, 1, 1, 1, 'metal');
  }
  capAlong(t, 0.09, 0.9, redD, 0, 0.8, -0.03, 1, 0, 0, 8);
  ringAlong(t, 0.2, 0.045, white, 0, 0.83, 0, 0, 1, 0, 12); // 衣领
  // 左臂（自然下垂）：短袖 + 袖口条纹 + 黑色护肘 + 白色护腕
  r.armL = r.part(r.torso.group, -0.66, 0.66, 0);
  ball(r.armL, 0.17, ZSKIN, 0, 0, 0, 1, 1, 1, 8);
  cap(r.armL, 0.16, 0.3, ZSKIN, 0, -0.2, 0);
  lat(r.armL, rcylGeo(0.185, 0.36, 0.05, 10), red, 0, -0.09, 0);
  ringAlong(r.armL, 0.188, 0.02, white, 0, -0.2, 0, 0, 1, 0, 10);
  ringAlong(r.armL, 0.188, 0.02, yellow, 0, -0.14, 0, 0, 1, 0, 10);
  lat(r.armL, rcylGeo(0.172, 0.16, 0.03, 10), black, 0, -0.49, 0.01);
  cap(r.armL, 0.14, 0.3, ZSKIN, 0, -0.56, 0.03);
  zombieHand(r.armL, 0, -0.82, 0.06, 0, -1, 0.1, 2);
  lat(r.armL, rcylGeo(0.152, 0.09, 0.02, 10), white, 0, -0.69, 0.035);
  ringAlong(r.armL, 0.155, 0.016, red, 0, -0.69, 0.035, 0, 1, 0, 10);
  // 右臂（前伸托着球）：短袖 + 袖口条纹 + 黑色护肘 + 白色护腕
  r.armR = r.part(r.torso.group, 0.66, 0.66, 0);
  ball(r.armR, 0.17, ZSKIN, 0, 0, 0, 1, 1, 1, 8);
  capAlong(r.armR, 0.16, 0.26, ZSKIN, 0, -0.05, 0.2, 0, 0, 1);
  lat(r.armR, rcylGeo(0.185, 0.3, 0.05, 10), red, 0, -0.05, 0.13, H, 0, 0);
  ringAlong(r.armR, 0.188, 0.02, white, 0, -0.05, 0.2, 0, 0, 1, 10);
  ringAlong(r.armR, 0.188, 0.02, yellow, 0, -0.05, 0.14, 0, 0, 1, 10);
  lat(r.armR, rcylGeo(0.172, 0.16, 0.03, 10), black, 0, -0.05, 0.4, H, 0, 0);
  capAlong(r.armR, 0.14, 0.26, ZSKIN, -0.05, -0.05, 0.55, 0, 0, 1);
  zombieHand(r.armR, -0.08, -0.05, 0.78, 0, 0, 1, 2);
  lat(r.armR, rcylGeo(0.152, 0.09, 0.02, 10), white, -0.06, -0.05, 0.67, H, 0, 0);
  ringAlong(r.armR, 0.155, 0.016, red, -0.06, -0.05, 0.67, 0, 0, 1, 10);
  // 右手的橄榄球发射筒：粗炮筒架在手上，炮口露出半颗橄榄球（与飞行中的橄榄球是同一份模型）
  const AX = -0.08, AY = 0.2, BZ = 0.66, MZ = 1.32, RO = 0.185, RI = 0.15;
  lat(r.armR, latheGeo([[0, BZ], [RO, BZ], [RO, MZ], [RI, MZ], [RI, MZ - 0.34], [0, MZ - 0.34]], 16), 0x3a3f46, AX, AY, 0, H, 0, 0); // 炮筒：尾部封死，炮口内挖出一个装球的膛
  ringAlong(r.armR, RO + 0.005, 0.032, steel, AX, AY, MZ, 0, 0, 1, 16, 'metal'); // 外翻的炮口
  const hoop = (z, h, t, color, kind) => lat(r.armR, latheGeo([[RO - 0.002, -h / 2], [RO + t, -h / 2], [RO + t, h / 2], [RO - 0.002, h / 2]], 16), color, AX, AY, z, H, 0, 0, 1, 1, 1, kind); // 箍在炮筒外的一圈（不填进膛里）
  hoop(BZ + 0.06, 0.05, 0.02, steel, 'metal'); hoop(BZ + 0.17, 0.07, 0.012, yellow); hoop(MZ - 0.36, 0.05, 0.02, steel, 'metal'); hoop(MZ - 0.13, 0.1, 0.01, white);
  lat(r.armR, rcylGeo(0.2, 0.1, 0.035, 16), red, AX, AY, BZ - 0.03, H, 0, 0); // 炮尾
  ball(r.armR, 0.05, steel, AX, AY, BZ - 0.1, 1, 1, 1, 8, 'metal');
  for (const hz of [BZ + 0.08, BZ + 0.3]) rb(r.armR, 0.035, 0.08, 0.035, 0.012, black, AX, AY + RO + 0.035, hz, 0, 0, 0, 1); // 提把
  rb(r.armR, 0.035, 0.035, 0.26, 0.014, black, AX, AY + RO + 0.075, BZ + 0.19, 0, 0, 0, 1);
  tiny(r.armR, 0.02, yellow, AX, AY + RO + 0.02, MZ - 0.06); // 准星
  for (const g of footballParts()) r.armR.addVC(g, compose(AX, AY, MZ - 0.07));
  r.muzzle.position.set(AX, AY, MZ + 0.14);
  r.armR.group.add(r.muzzle);
  r.head = r.part(r.torso.group, 0, 0.85, 0);
  const h = r.head;
  h.cyl(0.14, 0.16, 0.14, ZSKIN_D, 0, 0.03, 0); // 脖子
  h.sph(0.3, ZSKIN, 0, 0.27, 0); // 头骨
  ball(h, 0.16, ZSKIN, 0, 0.11, 0.06, 1, 0.62, 1.05, 10); // 下巴
  for (const sx of [-1, 1]) {
    ball(h, 0.1, yellow, sx * 0.12, 0.3, 0.25, 1, 0.8, 0.5); // 眼白
    tiny(h, 0.04, 0x1a1a1a, sx * 0.12, 0.3, 0.295); // 瞳孔
  }
  rb(h, 0.22, 0.08, 0.05, 0.02, ZSKIN_D, 0, 0.04, 0.19, 0, 0, 0, 1); // 护齿
  for (const tx of [-0.075, -0.025, 0.025, 0.075]) tiny(h, 0.024, 0xf4f1e6, tx, 0.055, 0.212, 1, 1, 0.6); // 牙
  for (const sx of [-1, 1]) capAlong(h, 0.013, 0.2, white, sx * 0.185, 0.07, 0.1375, sx * 0.839, 0.395, -0.37, 5, undefined, 2); // 下巴带
  // 头盔：带面罩开口的球壳（红色外壳 + 深色内衬 + 白色包边）+ 中线条纹 + 耳孔 + 护鼻 + 侧面星标
  const HS = [1, 0.957, 1.043], OPEN = 55 * PI / 180, TH1 = 69 * PI / 180, TH2 = 148 * PI / 180;
  const shell = (geo, color, kind) => h.q(geo, color, 0, 0.3, -0.02, _q.identity(), HS[0], HS[1], HS[2], kind);
  const dome = shellGeo(0.345, 0.022, 0, TAU, 0, TH1, 20, 7, 'b');
  shell(dome.outer, red); shell(dome.inner, liner); shell(dome.rim, white);
  const skirt = shellGeo(0.345, 0.022, H + OPEN, TAU - 2 * OPEN, TH1, TH2, 16, 6, 'blr');
  shell(skirt.outer, red); shell(skirt.inner, liner); shell(skirt.rim, white);
  shell(ribbonGeo(0.349, 0.075, 0.44, 4.1, 0, 22), white);
  for (const sx of [-1, 1]) {
    shell(ribbonGeo(0.349, 0.022, 0.44, 4.1, sx * 0.07, 22), white);
    ball(h, 0.05, 0x1a1a1a, sx * 0.332, 0.2, -0.03, 0.25, 1, 0.9, 8); // 耳孔
    const n = new THREE.Vector3(sx * 0.907, 0.323, -0.269); // 侧面星标：贴着头盔的弧面
    h.q(starGeo(0.085, 0.036), yellow, sx * 0.3132 + n.x * 0.003, 0.402 + n.y * 0.003, -0.1212 + n.z * 0.003, new THREE.Quaternion().setFromUnitVectors(Z_AXIS, n), 1, 1, 1);
  }
  rb(h, 0.14, 0.07, 0.05, 0.02, white, 0, 0.435, 0.31, -0.37, 0, 0, 1); // 护鼻
  // 面罩：三道横梁（弧形）+ 两侧竖梁 + 中间竖梁
  const arc = (zf, xe, ze, y, rad = 0.015) => { // 过正面 (0, y, zf) 与两侧 (xe, y, ze) 的圆弧
    const zc = (xe * xe + ze * ze - zf * zf) / (2 * (ze - zf)), R = zf - zc, a = Math.atan2(xe, ze - zc);
    h.q(arcTubeGeo(R, rad, -a, a, 12, 6), steel, 0, y, zc, _q.identity(), 1, 1, 1, 'metal');
  };
  arc(0.325, 0.28, 0.165, 0.415); arc(0.355, 0.278, 0.172, 0.2); arc(0.335, 0.24, 0.15, 0.12);
  const link = (a, b) => capAlong(h, 0.015, Math.hypot(b[0] - a[0], b[1] - a[1], b[2] - a[2]), steel, (a[0] + b[0]) / 2, (a[1] + b[1]) / 2, (a[2] + b[2]) / 2, b[0] - a[0], b[1] - a[1], b[2] - a[2], 6, 'metal', 2);
  for (const sx of [-1, 1]) {
    const P = [[0.28, 0.415, 0.165], [0.298, 0.31, 0.185], [0.278, 0.2, 0.172], [0.24, 0.12, 0.15]];
    for (let i = 0; i < 3; i++) link([sx * P[i][0], P[i][1], P[i][2]], [sx * P[i + 1][0], P[i + 1][1], P[i + 1][2]]);
  }
  link([0, 0.415, 0.325], [0, 0.2, 0.355]); link([0, 0.2, 0.355], [0, 0.12, 0.335]);
  r.top = 2.44;
  Object.assign(r.style, { legSwing: 0.6, bob: 0.06, cadence: 1.3, lean: 0.08, aimArmL: false, swingArmL: 0.5, headPitch: 0.4 });
  r.armRBase = -0.25;
  return r;
}

/** Boss · 拆迁者：戴安全帽的巨型僵尸，抡大锤 */
/** Boss · 拆迁者：戴安全帽的巨型僵尸，抡大锤 */
function buildBoss() {
  const r = new Rig();
  const shirt = 0x6b7a8a, vest = 0xf08a24, yellow = 0xf2e94a, hat = 0xf2c230, steel = 0x555b66, wood = 0x8a5a2b, boot = 0x3a3f46;
  r.hipsY = 1.75;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  for (const [leg] of [[r.legL = r.part(r.hips.group, -0.5, 0, 0)], [r.legR = r.part(r.hips.group, 0.5, 0, 0)]]) {
    // 裤腿：带膝盖和小腿肚的深色工装裤，顶端收进躯干里
    lat(leg, latheGeo(legPts(0.32, 1.65, 0.36), 12), 0x3a4a5a, 0, 0.15, 0);
    // 工装靴：圆角靴身 + 鼓起的鞋头 + 鞋底
    lat(leg, rrBox(0.72, 0.4, 1.0, 0.16, 0.1), boot, 0, -1.55, 0.12);
    ball(leg, 0.36, boot, 0, -1.58, 0.3, 1, 0.52, 1.05, 10);
    rb(leg, 0.75, 0.09, 1.03, 0.03, 0x22262b, 0, -1.72, 0.12, 0, 0, 0, 1);
  }
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 躯干：大圆角盒的灰色工装衬衫 + 从背心中间鼓出来的大肚子
  rb(t, 2.0, 1.5, 1.1, 0.25, shirt, 0, 0.85, 0);
  t.sph(0.95, shirt, 0, 0.6, 0.12, 1.05, 0.75, 0.8);
  // 反光背心：略大一圈的圆角盒包住躯干；两条反光条顺着背心的圆角绕一圈
  rb(t, 2.06, 1.1, 1.16, 0.27, vest, 0, 0.72, 0);
  for (const yy of [0.42, 1.0]) lat(t, ringGeo(2.06, 1.16, 0.27, 0.14, 0.03), yellow, 0, yy, 0);
  r.armL = r.part(r.torso.group, -1.15, 1.35, 0);
  ball(r.armL, 0.33, ZSKIN, 0, 0, 0, 1, 1, 1, 8); // 肩
  cap(r.armL, 0.3, 0.5, ZSKIN, 0, -0.42, 0); // 上臂
  cap(r.armL, 0.27, 0.5, ZSKIN, 0, -1.18, 0.06); // 前臂
  zombieHand(r.armL, 0, -1.7, 0.12, 0, -1, 0.1, 3.8);
  r.armR = r.part(r.torso.group, 1.15, 1.35, 0);
  ball(r.armR, 0.33, ZSKIN, 0, 0, 0, 1, 1, 1, 8);
  capAlong(r.armR, 0.3, 0.5, ZSKIN, 0, -0.1, 0.42, 0, 0, 1);
  capAlong(r.armR, 0.27, 0.5, ZSKIN, -0.1, -0.1, 1.15, 0, 0, 1);
  zombieHand(r.armR, -0.15, -0.1, 1.6, 0, 0, 1, 3.8);
  // 大锤：圆头木柄 + 圆角钢锤头 + 两端锤面
  capAlong(r.armR, 0.09, 3.0, wood, -0.15, 0.0, 2.5, 0, 0, 1, 8);
  lat(r.armR, rrBox(0.75, 1.1, 0.75, 0.1, 0.08), steel, -0.15, 0.0, 3.75, H, 0, 0);
  for (const zz of [3.25, 4.25]) rb(r.armR, 0.8, 0.8, 0.14, 0.04, 0x8a919b, -0.15, 0.0, zz, 0, 0, 0, 1);
  r.muzzle.position.set(-0.15, 0.0, 3.9);
  r.armR.group.add(r.muzzle);
  r.head = r.part(r.torso.group, 0, 1.62, 0);
  const h = r.head;
  h.cyl(0.28, 0.32, 0.25, ZSKIN_D, 0, 0.05, 0);
  h.sph(0.55, ZSKIN, 0, 0.55, 0, 1, 1.05, 1);
  ball(h, 0.32, ZSKIN_D, 0, 0.2, 0.2, 0.95, 0.6, 1, 12); // 下巴
  for (const sx of [-1, 1]) {
    ball(h, 0.14, 0x1a1a1a, sx * 0.2, 0.62, 0.46, 1, 1, 0.6);
    tiny(h, 0.06, 0xff4a3a, sx * 0.2, 0.62, 0.53, 1, 1, 1, 'glow');
    capAlong(h, 0.035, 0.16, 0x2a3a2a, sx * 0.2, 0.82, 0.47, sx, 0.3, -0.5, 6); // 眉毛
    ball(h, 0.11, ZSKIN_D, sx * 0.55, 0.52, -0.04, 0.45, 1, 0.75, 8); // 耳朵
  }
  rb(h, 0.42, 0.08, 0.06, 0.02, 0x3a1a1a, 0, 0.24, 0.52, 0, 0, 0, 1); // 嘴
  for (const tx of [-0.14, -0.05, 0.05, 0.14]) tiny(h, 0.045, 0xf4f1e6, tx, 0.27, 0.55, 1, 1, 0.6); // 牙
  ball(h, 0.09, ZSKIN_D, 0, 0.45, 0.53, 1.1, 0.9, 1, 8); // 鼻子
  // 安全帽：半球帽顶 + 圆角帽檐 + 顶脊
  h.hemi(0.62, hat, 0, 0.72, 0, 1, 0.85, 1.05);
  lat(h, rcylGeo(0.78, 0.07, 0.02, 16), hat, 0, 0.73, 0);
  rb(h, 0.07, 0.44, 0.9, 0.03, hat, 0, 1.14, 0, 0, 0, 0, 1);
  r.top = 4.6;
  Object.assign(r.style, { legSwing: 0.45, bob: 0.1, cadence: 0.8, lean: 0.05, aimArmL: false, swingArmL: 0.35, headPitch: 0.3 });
  return r;
}

// ============================== 参考图重塑的四个角色 ==============================

/** 豌豆射手 · 豆豆：圆头上长着豌豆炮口，嫩芽叶，豆茎直插地面，底部一圈大叶 */
function buildPea() {
  const r = new Rig();
  const g = 0x5fbf3f, gd = 0x3f8f2f, gl = 0x8fdc5a, lip = 0xa6e86e, dark = 0x1f3a14;
  r.hipsY = 0.55;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 豆茎从地面一直通到头下
  t.cyl(0.14, 0.21, 1.36, g, 0, 0.13, 0, 0, 0, 0, 12);
  // 贴地的叶盘 + 茎上的小叶
  t.sph(0.24, gd, 0, -0.48, 0, 1.2, 0.6, 1.2);
  rosette(t, -0.46, 5, 0.72, 0.44, 0.13, 0.18, 0.34, g, gl, 0.5);
  for (const sx of [-1, 1]) {
    t.q(G.sph, sx > 0 ? gl : g, sx * 0.24, 0.0, -0.06, leafQuat(sx, 0.35, -0.25), 0.22, 0.46, 0.11);
  }
  r.armL = r.part(r.torso.group, -0.18, 0.36, 0);
  _d.set(-1, -0.5, 0.25).normalize();
  _q.setFromUnitVectors(UP, _d);
  r.armL.q(G.sph, g, -0.14, -0.1, 0.04, _q, 0.24, 0.54, 0.13);
  r.armR = r.part(r.torso.group, 0.18, 0.36, 0);
  _d.set(1, -0.5, 0.25).normalize();
  _q.setFromUnitVectors(UP, _d);
  r.armR.q(G.sph, g, 0.14, -0.1, 0.04, _q, 0.24, 0.54, 0.13);
  r.head = r.part(r.torso.group, 0, 0.88, 0);
  const h = r.head;
  h.group.scale.setScalar(1.15);
  h.sph(0.4, g, 0, 0.02, 0, 1, 0.95, 1);
  h.sph(0.17, gd, 0, 0.1, -0.4, 1.2, 0.3, 1.2);
  // 豌豆炮口：管身 + 外翻的唇环 + 深色炮膛（位置偏下，给眼睛让出正面视角）
  h.cyl(0.19, 0.235, 0.3, g, 0, -0.07, 0.44, H, 0, 0, 14);
  h.cyl(0.24, 0.19, 0.08, lip, 0, -0.07, 0.62, H, 0, 0, 14);
  h.torus(0.228, 0.038, lip, 0, -0.07, 0.655, 0, 0, 0);
  h.cyl(0.165, 0.165, 0.03, dark, 0, -0.07, 0.66, H, 0, 0, 12);
  for (const sx of [-1, 1]) {
    h.sph(0.085, 0x1a1a1a, sx * 0.16, 0.25, 0.3, 1, 1.2, 0.6);
    h.sph(0.03, 0xffffff, sx * 0.142, 0.285, 0.35, 1, 1, 1, 'glow');
    h.box(0.14, 0.032, 0.04, gd, sx * 0.165, 0.375, 0.27, 0, 0, -sx * 0.28);
  }
  h.cyl(0.02, 0.03, 0.16, gd, 0, 0.46, -0.06, -0.3, 0, 0, 5);
  h.sph(0.13, gl, 0.02, 0.58, -0.1, 0.9, 0.3, 1.5);
  r.muzzle.position.set(0, -0.07, 0.7);
  h.group.add(r.muzzle);
  r.upL = ['z', -1]; r.upR = ['z', 1]; // 两片叶臂：绕 Z 上举（左负右正）
  r.top = 1.9;
  Object.assign(r.style, { bob: 0.05, hop: 0.1, cadence: 1.9, lean: 0.1, sway: 0.1, aimArmL: false, swingArmL: 0.7, headPitch: 1.0 });
  return r;
}

/** 向日葵 · 葵葵：棕色花盘配双层金黄花瓣，花茎直插地面，底部两对大叶 */
function buildSun() {
  const r = new Rig();
  const g = 0x5fb84a, gd = 0x3d8f33, gl = 0x8fd66a, y1 = 0xffd23a, y2 = 0xffb81f, face = 0xb5762f, face2 = 0xd99a45, dark = 0x5a3a16;
  r.hipsY = 0.5;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 花茎从地面通到花盘，底部两对贴地大叶
  t.cyl(0.13, 0.2, 1.3, g, 0, 0.15, 0, 0, 0, 0, 12);
  t.sph(0.22, gd, 0, -0.44, 0, 1.2, 0.6, 1.2);
  rosette(t, -0.41, 4, 0.8, 0.52, 0.14, 0.14, 0.4, g, gd, 0.7);
  r.armL = r.part(r.torso.group, -0.15, 0.6, 0);
  _d.set(-1, -0.35, 0.3).normalize();
  _q.setFromUnitVectors(UP, _d);
  r.armL.q(G.sph, g, -0.16, -0.06, 0.05, _q, 0.25, 0.54, 0.13);
  r.armL.sph(0.105, gl, -0.3, -0.14, 0.12, 1.3, 0.6, 1.3);
  r.armR = r.part(r.torso.group, 0.15, 0.6, 0);
  _d.set(0.8, 0.2, 0.6).normalize();
  _q.setFromUnitVectors(UP, _d);
  r.armR.q(G.sph, g, 0.12, 0.06, 0.14, _q, 0.25, 0.52, 0.13);
  r.armR.sph(0.105, gl, 0.24, 0.16, 0.3, 1.3, 0.6, 1.3);
  r.head = r.part(r.torso.group, 0, 1.0, 0);
  const h = r.head;
  // 花盘：背面是鼓起来的绿色花托，正面是凸起的棕色花盘——侧面看是个厚实的垫子，不再是一张薄饼。
  // 花瓣也加厚并略微向后仰，从侧面看是向后张开的花冠
  h.sph(0.36, gd, 0, 0, -0.2, 1, 1, 0.78);
  h.sph(0.33, face, 0, 0, 0, 1, 1, 0.36);
  h.sph(0.27, face2, 0, 0, 0.045, 1, 1, 0.42);
  const N = 14;
  for (let i = 0; i < N; i++) {
    const a = i / N * TAU, s = Math.sin(a), c = Math.cos(a);
    h.q(G.sph, i % 2 ? y1 : y2, s * 0.47, c * 0.47, -0.03, petalQuat(s, c, -0.3), 0.21, 0.44, 0.12);
  }
  for (let i = 0; i < N; i++) {
    const a = (i + 0.5) / N * TAU, s = Math.sin(a), c = Math.cos(a);
    h.q(G.sph, i % 2 ? y2 : y1, s * 0.42, c * 0.42, -0.09, petalQuat(s, c, -0.16), 0.18, 0.36, 0.1);
  }
  for (const sx of [-1, 1]) {
    h.sph(0.062, 0x1a1a1a, sx * 0.11, 0.06, 0.14, 1, 1.25, 0.5);
    h.sph(0.024, 0xffffff, sx * 0.098, 0.09, 0.17, 1, 1, 1, 'glow');
    h.sph(0.05, 0xff9aa8, sx * 0.19, -0.05, 0.118, 1, 0.7, 0.4);
  }
  h.torus(0.095, 0.02, dark, 0, -0.03, 0.156, 0, 0, PI, PI);
  r.muzzle.position.set(0, 0, 0.24);
  h.group.add(r.muzzle);
  r.upL = ['z', -1]; r.upR = ['z', 1]; // 两片叶臂：绕 Z 上举（左负右正）
  r.top = 2.2;
  Object.assign(r.style, { bob: 0.04, hop: 0.08, cadence: 1.7, lean: 0.07, sway: 0.09, swingArmL: 0.5, headPitch: 0.5 });
  return r;
}

/** 仙人掌 · 刺刺：带棱的高大柱身、顶戴红花与花苞、满身尖刺；右臂本身就是炮管，针刺与激光从臂口射出 */
function buildCactus() {
  const r = new Rig();
  const cg = 0x6fbf3a, cd = 0x58a52e, cl = 0x8fd95a, red = 0xd9302a, red2 = 0xf04a3a, orange = 0xf08a24, cream = 0xf4f1e6;
  r.hipsY = 0.42;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 柱身直接立在地面上，根部略微外扩
  t.cyl(0.41, 0.46, 1.87, cg, 0, 0.515, 0, 0, 0, 0, 16);
  t.cyl(0.49, 0.56, 0.14, cd, 0, -0.35, 0, 0, 0, 0, 16);
  for (let i = 0; i < 9; i++) {
    const a = i / 9 * TAU;
    t.cyl(0.105, 0.11, 1.84, i % 2 ? cg : cd, Math.sin(a) * 0.38, 0.515, Math.cos(a) * 0.38, 0, 0, 0, 6);
  }
  for (let i = 0; i < 9; i++) {
    const a = i / 9 * TAU + 0.35;
    _d.set(Math.sin(a), 0.25, Math.cos(a)).normalize();
    _q.setFromUnitVectors(UP, _d);
    for (let k = 0; k < 5; k++) t.q(G.cone6, k % 2 ? cream : orange, Math.sin(a) * 0.5, -0.06 + k * 0.33, Math.cos(a) * 0.5, _q, 0.05, 0.16, 0.05);
  }
  for (const sx of [-1, 1]) {
    t.sph(0.11, 0xffffff, sx * 0.14, 1.02, 0.41, 1, 1.1, 0.5);
    t.sph(0.05, 0x1a1a1a, sx * 0.14, 1.01, 0.465, 1, 1.1, 0.5);
    t.sph(0.02, 0xffffff, sx * 0.125, 1.035, 0.49, 1, 1, 1, 'glow');
    t.box(0.16, 0.035, 0.04, cd, sx * 0.15, 1.18, 0.41, 0, 0, -sx * 0.3);
  }
  t.box(0.2, 0.07, 0.05, 0x2f5a1a, 0, 0.82, 0.475);
  r.armL = r.part(r.torso.group, -0.46, 0.75, 0);
  r.armL.cyl(0.14, 0.14, 0.34, cg, -0.17, 0, 0, 0, 0, H, 8);
  r.armL.sph(0.145, cg, -0.34, 0, 0);
  r.armL.cyl(0.14, 0.14, 0.46, cg, -0.34, 0.23, 0, 0, 0, 0, 8);
  r.armL.hemi(0.14, cl, -0.34, 0.46, 0);
  for (let k = 0; k < 3; k++) r.armL.cone(0.035, 0.12, cream, -0.5, 0.1 + k * 0.15, 0, 0, 0, H, 5);
  r.armR = r.part(r.torso.group, 0.46, 0.95, 0);
  // 右臂本身就是炮管：上臂横出、肘部拐弯，前臂朝前伸成一根带棱的炮身，臂端外翻成喇叭口，针刺 / 激光都从臂口射出
  r.armR.cyl(0.14, 0.14, 0.3, cg, 0.12, 0, 0, 0, 0, H, 8);
  r.armR.sph(0.145, cg, 0.27, 0, 0);
  r.armR.cyl(0.13, 0.15, 1.0, cg, 0.27, 0, 0.55, H, 0, 0, 12); // 炮身：z 0.05 → 1.05
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * TAU;
    along(r.armR, 0.05, 0.056, 0.96, i % 2 ? cg : cd, 0.27 + Math.sin(a) * 0.125, Math.cos(a) * 0.125, 0.55, 0, 0, 1, 6);
  }
  r.armR.cyl(0.205, 0.18, 0.14, cl, 0.27, 0, 1.1, H, 0, 0, 12); // 外翻的炮口：z 1.03 → 1.17
  r.armR.torus(0.19, 0.036, cl, 0.27, 0, 1.17);
  r.armR.cyl(0.145, 0.145, 0.03, 0x14220c, 0.27, 0, 1.175, H, 0, 0, 12); // 炮膛
  r.armR.sph(0.08, 0xff4a3a, 0.27, 0, 1.175, 1, 1, 0.5, 'glow'); // 炮膛里的发光针芯
  for (let i = 0; i < 6; i++) {
    const a = (i + 0.5) / 6 * TAU;
    _d.set(Math.sin(a), Math.cos(a), 0.3).normalize();
    _q.setFromUnitVectors(UP, _d);
    r.armR.q(G.cone6, i % 2 ? cream : orange, 0.27 + Math.sin(a) * 0.2, Math.cos(a) * 0.2, 0.92, _q, 0.07, 0.15, 0.07);
  }
  r.muzzle.position.set(0.27, 0, 1.22);
  r.armR.group.add(r.muzzle);
  r.upL = ['z', -0.35]; // 左臂先横出再上弯：绕 Z 只能抬一小段（再转就插进身体里了）
  r.head = r.part(r.torso.group, 0, 1.45, 0);
  const h = r.head;
  h.hemi(0.455, cg, 0, -0.02, 0, 1, 0.75, 1);
  for (let i = 0; i < 9; i++) {
    const a = i / 9 * TAU;
    h.cyl(0.105, 0.11, 0.2, i % 2 ? cg : cd, Math.sin(a) * 0.38, 0.02, Math.cos(a) * 0.38, 0, 0, 0, 6);
  }
  for (let i = 0; i < 10; i++) {
    const a = i / 10 * TAU;
    _d.set(Math.sin(a), 0.75, Math.cos(a)).normalize();
    _q.setFromUnitVectors(UP, _d);
    h.q(G.cone6, i % 2 ? red : red2, Math.sin(a) * 0.18, 0.34, Math.cos(a) * 0.18, _q, 0.17, 0.32, 0.08);
  }
  h.sph(0.14, orange, 0, 0.385, 0, 1, 0.7, 1);
  along(h, 0.025, 0.03, 0.3, cd, -0.22, 0.5, 0.05, -0.25, 1, 0.1, 5);
  h.sph(0.085, orange, -0.26, 0.66, 0.07, 1, 1.2, 1);
  for (let i = 0; i < 5; i++) {
    const a = i / 5 * TAU;
    h.cone(0.05, 0.12, red, -0.26 + Math.sin(a) * 0.07, 0.72, 0.07 + Math.cos(a) * 0.07, 0.3 * Math.cos(a), 0, -0.3 * Math.sin(a), 5);
  }
  r.top = 2.45;
  Object.assign(r.style, { bob: 0.03, hop: 0.06, cadence: 1.5, lean: 0.05, sway: 0.07, swingArmL: 0.35, headPitch: 0.4 });
  return r;
}

/** 步兵僵尸 · 老兵：橄榄绿钢盔与军装、大眼豁牙、破裤脚与翻边皮靴，手持诸葛连弩，背上挎着火箭筒 */
function buildSoldier() {
  const r = new Rig();
  const uni = 0x6b7a3a, uniD = 0x56652f, boot = 0x8a5a2b, bootD = 0x6f4520, belt = 0x7a5230, helmet = 0x7a8a45, helmetD = 0x5c6a33, brass = 0xc8a23a, dark = 0x2a2a2e, glow = 0x9be36a;
  r.hipsY = 0.78;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  zombieLegs(r, uniD, boot, 0.2, 0x3a2412, 0.1, bootD, true, -0.57);
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 躯干：圆润的橄榄绿军装，腰部略收、胸口略鼓，肩膀收圆
  lat(t, rrGeo(0.6, 0.36, 0.1, [[-0.02, 0.02], [-0.006, 0.026], [0, 0.04], [0, 0.13], [-0.012, 0.2], [0, 0.32], [0.012, 0.45], [0, 0.56], [-0.024, 0.616], [-0.06, 0.634], [-0.12, 0.64]]), uni);
  lat(t, ringGeo(0.6, 0.36, 0.1, 0.1, 0.012), belt, 0, 0.07, 0); // 腰带
  rb(t, 0.12, 0.14, 0.05, 0.02, brass, 0, 0.07, 0.2, 0, 0, 0, 1); // 铜扣
  for (const sx of [-1, 1]) {
    rb(t, 0.16, 0.16, 0.04, 0.015, uniD, sx * 0.17, 0.42, 0.185, 0, 0, 0, 1); // 胸袋
    rb(t, 0.17, 0.04, 0.05, 0.015, uni, sx * 0.17, 0.5, 0.19, 0, 0, 0, 1); // 袋盖
    rb(t, 0.1, 0.12, 0.08, 0.025, belt, sx * 0.22, 0.05, 0.185, 0, 0, 0, 1); // 弹药包
    rb(t, 0.16, 0.03, 0.2, 0.012, uniD, sx * 0.18, 0.645, 0, 0, 0, 0, 1); // 肩带
  }
  ringAlong(t, 0.105, 0.035, uniD, 0, 0.635, 0, 0, 1, 0, 10); // 衣领
  rb(t, 0.1, 0.3, 0.03, 0.012, uniD, 0, 0.4, 0.19, 0, 0, 0, 1); // 门襟
  for (const by of [0.3, 0.4, 0.5]) tiny(t, 0.02, brass, 0, by, 0.207); // 纽扣
  tiny(t, 0.022, 0xd9302a, -0.17, 0.575, 0.195, 1.2, 1, 0.4); // 勋章
  tiny(t, 0.018, brass, -0.17, 0.545, 0.2);
  zombieArms(r, uni, 0.55, 0.36, 1, uniD);
  ball(r.armL, 0.045, brass, -0.04, -0.04, 0.08, 0.35, 1, 1, 8); // 臂章
  // 弓弩：圆角木托 + 握把 + 铜饰 + 向两侧后掠的圆弩臂 + 弓弦 + 上弦的弩箭 + 瞄准镜
  rb(r.armR, 0.09, 0.1, 0.8, 0.03, 0x7a5230, -0.2, -0.08, 0.82, 0, 0, 0, 1);
  rb(r.armR, 0.07, 0.18, 0.09, 0.025, 0x3a2a1a, -0.2, -0.2, 0.6, 0, 0, 0, 1);
  rb(r.armR, 0.14, 0.05, 0.16, 0.02, brass, -0.2, -0.02, 1.14, 0, 0, 0, 1);
  for (const sx of [-1, 1]) {
    capAlong(r.armR, 0.022, 0.42, 0x4a4f58, -0.2 + sx * 0.2, -0.02, 1.1, sx * 0.92, 0, -0.39, 6);
    capAlong(r.armR, 0.008, 0.38, 0xe8e4dc, -0.2 + sx * 0.2, 0.0, 0.94, sx * 0.78, 0, -0.62, 5, undefined, 2);
  }
  capAlong(r.armR, 0.014, 0.48, 0xfff0c0, -0.2, 0.0, 1.0, 0, 0, 1, 5, undefined, 2);
  r.armR.cone(0.035, 0.1, 0x8a919b, -0.2, 0.0, 1.29, H, 0, 0, 5);
  r.armR.cyl(0.03, 0.03, 0.22, dark, -0.2, 0.07, 0.74, H, 0, 0, 8);
  tiny(r.armR, 0.035, glow, -0.2, 0.07, 0.86, 1, 1, 0.5, 'glow');
  r.muzzle.position.set(-0.2, 0.0, 1.34);
  r.armR.group.add(r.muzzle);
  // 火箭筒：贴在脊背上的发射筒（与躯干同向）。平时竖着背在身后；弯腰时躯干前倾，筒口朝前，从后脑勺上方发射。
  // 筒身只到肩胛高度：再长的话仰头瞄准时后脑勺会插进筒口
  const tube = 0x4a5a3a, tubeD = 0x38442e, steel = 0x3a3f46, BZ = -0.36;
  t.cyl(0.08, 0.08, 0.59, tube, 0, 0.155, BZ, 0, 0, 0, 12);
  t.cyl(0.1, 0.082, 0.08, steel, 0, 0.49, BZ, 0, 0, 0, 12); // 筒口
  t.cyl(0.082, 0.115, 0.1, steel, 0, -0.17, BZ, 0, 0, 0, 12); // 尾喷口
  for (const y of [0.3, 0.08]) t.cyl(0.086, 0.086, 0.045, tubeD, 0, y, BZ, 0, 0, 0, 12); // 加强箍
  t.cyl(0.085, 0.085, 0.035, 0xffd23a, 0, 0.4, BZ, 0, 0, 0, 12); // 警示环
  for (const y of [0.28, 0.08]) rb(t, 0.2, 0.07, 0.14, 0.02, tubeD, 0, y, -0.255, 0, 0, 0, 1); // 背架
  rb(t, 0.045, 0.13, 0.05, 0.012, steel, 0.105, 0.22, BZ, 0, 0, 0, 1); // 握把
  rb(t, 0.04, 0.07, 0.07, 0.01, steel, -0.1, 0.34, BZ, 0, 0, 0, 1); // 瞄准具
  // 弹头单独一个部件：发射后缩回筒里，冷却好了再露出来
  r.rocketTip = r.part(r.torso.group, 0, 0, 0);
  r.rocketTip.cyl(0.068, 0.068, 0.03, 0xfff0c0, 0, 0.515, BZ, 0, 0, 0, 8);
  r.rocketTip.cone(0.066, 0.15, 0xc8372d, 0, 0.545, BZ, 0, 0, 0, 8);
  // 火箭出膛点（筒口）与尾喷口的位置
  r.rocketMuzzle = new THREE.Object3D(); r.rocketMuzzle.position.set(0, 0.625, BZ); r.torso.group.add(r.rocketMuzzle);
  r.rocketRear = new THREE.Object3D(); r.rocketRear.position.set(0, -0.26, BZ); r.torso.group.add(r.rocketRear);
  const h = zombieHead(r, 0.62);
  // 大眼：白眼球 + 黑瞳孔 + 高光；豁牙：下排缺一颗；鼻子、鬓角
  for (const sx of [-1, 1]) {
    ball(h, 0.1, 0xf4f0d8, sx * 0.12, 0.33, 0.225, 1, 1.05, 0.8);
    tiny(h, 0.035, 0x1a1a1a, sx * 0.13, 0.33, 0.3, 1, 1, 0.5);
    tiny(h, 0.014, 0xffffff, sx * 0.125, 0.345, 0.318, 1, 1, 1, 'glow');
    ball(h, 0.06, 0x3a2e28, sx * 0.24, 0.33, -0.1, 0.5, 1.2, 1, 8);
  }
  rb(h, 0.16, 0.05, 0.04, 0.015, 0x3a1a1a, 0, 0.125, 0.225, 0, 0, 0, 1);
  tiny(h, 0.022, 0xf4f1e6, 0.02, 0.125, 0.25, 1, 1, 0.6);
  ball(h, 0.04, ZSKIN_D, 0, 0.26, 0.26, 1.1, 0.9, 1, 8);
  // 钢盔：半球盔顶 + 圆角盔沿 + 伪装网 + 盔徽
  h.hemi(0.31, helmet, 0, 0.42, -0.02, 1, 0.85, 1.05);
  lat(h, rcylGeo(0.34, 0.05, 0.015, 16), belt, 0, 0.43, -0.02);
  lat(h, rcylGeo(0.35, 0.03, 0.01, 16), helmetD, 0, 0.41, -0.03);
  for (let k = 0; k < 5; k++) ringAlong(h, 0.312, 0.01, helmetD, 0, 0.42, -0.02, Math.sin(k * PI / 5), 0, Math.cos(k * PI / 5), 10);
  for (const [yy, rr] of [[0.52, 0.3], [0.6, 0.24]]) ringAlong(h, rr, 0.01, helmetD, 0, yy, -0.02, 0, 1, 0, 10);
  tiny(h, 0.03, brass, 0, 0.5, 0.305, 1, 1, 0.4);
  r.headBase = 0;
  r.headBack = 0.65; // 发射筒只到肩胛高度：头最多向后仰 0.65 弧度，再多后脑勺会碰到筒口
  h.group.rotation.z = 0.06;
  r.top = 1.95;
  Object.assign(r.style, { legSwing: 0.7, bob: 0.05, cadence: 1.6, lean: 0.12, headPitch: 0.5 });
  return r;
}

// ============================== 小鬼僵尸 · 宇航员 ==============================

const DOWN = new THREE.Vector3(0, -1, 0);

/** 圆角矩形截面上按弧长等距取 n 个点（从正面中点出发，向 +x 方向绕一圈）：[x, z, 外法线 x, 外法线 z] */
function rrRing(w, d, r, n, off = 0) {
  const hw = w / 2 - r, hd = d / 2 - r, R = r + off;
  const L = [hw, H * r, 2 * hd, H * r, 2 * hw, H * r, 2 * hd, H * r, hw], total = L.reduce((a, b) => a + b, 0), out = [];
  for (let i = 0; i < n; i++) {
    let s = (i + 0.5) / n * total, k = 0;
    while (k < 8 && s > L[k]) { s -= L[k]; k++; }
    if (k === 0) out.push([s, R, 0, 1]);
    else if (k === 2) out.push([R, hd - s, 1, 0]);
    else if (k === 4) out.push([hw - s, -R, 0, -1]);
    else if (k === 6) out.push([-R, -hd + s, -1, 0]);
    else if (k === 8) out.push([-hw + s, R, 0, 1]);
    else {
      const a = [H, 0, -H, -PI][(k - 1) / 2] - s / r, cx = k < 4 ? hw : -hw, cz = k === 1 || k === 7 ? hd : -hd;
      out.push([cx + Math.cos(a) * R, cz + Math.sin(a) * R, Math.cos(a), Math.sin(a)]);
    }
  }
  return out;
}

/** 宇航头盔的玻璃罩材质（模块级单例）：像镀膜玻璃球一样映出天空、云和草地；正对视线处基本透明，掠射角接近镜面，再叠两块高光 */
let _impGlass = null;
function impGlass() {
  if (_impGlass) return _impGlass;
  const m = new THREE.MeshStandardMaterial({ color: 0xdff6ff, roughness: 0.06, metalness: 0, transparent: true, opacity: 0.1, depthWrite: false });
  // 倒影按「加色」叠在背景上（源色不乘不透明度），背景再按不透明度衰减 —— 和真实玻璃一样，反射不跟着透明度变淡
  m.blending = THREE.CustomBlending; m.blendSrc = THREE.OneFactor; m.blendDst = THREE.OneMinusSrcAlphaFactor;
  m.onBeforeCompile = (sh) => {
    sh.fragmentShader = sh.fragmentShader.replace('#include <opaque_fragment>', `
	{
		vec3 gN = normalize( normal ), gV = normalize( vViewPosition );
		float gF = pow( 1.0 - saturate( dot( gN, gV ) ), 2.8 );
		// 环境倒影：把视线按法线反射出去，取环境贴图里的天空 / 云 / 草地（没有环境贴图时用一组固定的天空渐变色代替）
		#if defined( USE_ENVMAP ) && defined( ENVMAP_TYPE_PMREM )
			vec3 gEnv = getIBLRadiance( gV, gN, 0.03 ) * 2.3;
		#else
			vec3 gRd = transformDirectionByInverseViewMatrix( reflect( - gV, gN ), viewMatrix );
			vec3 gSky = mix( vec3( 0.62, 0.74, 0.88 ), vec3( 0.16, 0.36, 0.78 ), smoothstep( 0.0, 0.7, gRd.y ) ); // 地平线浅蓝 → 天顶深蓝
			float gCl = smoothstep( 0.6, 0.95, sin( gRd.x * 6.0 + gRd.z * 4.0 ) * 0.5 + 0.5 ) * smoothstep( 0.2, 0.45, gRd.y ) * ( 1.0 - smoothstep( 0.6, 0.9, gRd.y ) ); // 头顶上方几块云（压不到眼睛）
			vec3 gEnv = mix( vec3( 0.08, 0.13, 0.06 ), mix( gSky, vec3( 0.92 ), gCl * 0.6 ), smoothstep( -0.1, 0.03, gRd.y ) );
		#endif
		float gRefl = mix( 0.24, 1.0, gF ); // 镀膜：正对视线也留两成多倒影，越靠边缘越接近镜面
		float gH = smoothstep( 0.955, 0.99, dot( gN, normalize( vec3( -0.42, 0.6, 0.68 ) ) ) ); // 左上角的太阳亮斑
		float gH2 = smoothstep( 0.80, 0.97, dot( gN, normalize( vec3( 0.5, 0.62, 0.6 ) ) ) ) * 0.3; // 右上方一大片柔和的反光
		float gK = saturate( max( max( 0.82 * gF, gH ), gH2 ) + 0.16 * ( 1.0 - gF ) );
		outgoingLight = gEnv * gRefl + vec3( 1.0 ) * ( gH * 1.2 + gH2 ); // 只画倒影与高光：倒影按加色叠上去，背景按不透明度衰减
		diffuseColor.a = gK;
	}
#include <opaque_fragment>`);
  };
  m.customProgramCacheKey = () => 'impGlass6';
  return (_impGlass = wrapMaterial(m));
}
/** 玻璃罩：半径 0.4 的球，底部开口（极角 0.72π 处收口，正好卡进颈环内壁） */
const impDomeGeo = () => cachedGeo('impDome', () => new THREE.SphereGeometry(0.4, 32, 20, 0, TAU, 0, 0.72 * PI));
/** 荧光光晕（模块级单例）：加色混合、不写深度；亮度按「正对视线」衰减，边缘自然淡出成一团柔光 */
let _impHalo = null;
export function impHalo() {
  if (_impHalo) return _impHalo;
  const m = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, blending: THREE.AdditiveBlending, depthWrite: false, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', '#include <common>\nvarying float vHaloK;')
      .replace('#include <project_vertex>', '#include <project_vertex>\n\tvHaloK = pow( max( dot( normalize( normalMatrix * normal ), normalize( - mvPosition.xyz ) ), 0.0 ), 1.6 );');
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vHaloK;')
      .replace('#include <opaque_fragment>', 'gl_FragColor = vec4( diffuseColor.rgb * vHaloK * 0.4, 1.0 );');
  };
  m.customProgramCacheKey = () => 'impHalo';
  return (_impHalo = m);
}
/** 一团柔光球：中心在 (x,y,z)，半径 r（给 impHalo 用） */
const _haloSph = new THREE.SphereGeometry(0.5, 12, 8);
const haloBall = (color, x, y, z, r, sx = 1, sy = 1, sz = 1) => colored(_haloSph, color).applyMatrix4(compose(x, y, z, 0, 0, 0, r * 2 * sx, r * 2 * sy, r * 2 * sz));
/** 沿轴向渐变的半透明车削体（顶点色带透明度）：pts 为自下而上的 [半径, 高度] 轮廓，stops 为 [位置 0~1（0 = 轮廓起点）, 颜色, 透明度] */
function gradLatheA(pts, seg, stops) {
  const g = new THREE.LatheGeometry(pts.map(([x, y]) => new THREE.Vector2(x, y)), seg).toNonIndexed();
  g.deleteAttribute('uv');
  const pos = g.attributes.position, n = pos.count, col = new Float32Array(n * 4), a = new THREE.Color(), b = new THREE.Color();
  const y0 = pts[0][1], y1 = pts[pts.length - 1][1];
  for (let i = 0; i < n; i++) {
    const t = clamp((pos.getY(i) - y0) / (y1 - y0), 0, 1);
    let k = 0;
    while (k < stops.length - 2 && t > stops[k + 1][0]) k++;
    const s0 = stops[k], s1 = stops[k + 1], u = clamp((t - s0[0]) / (s1[0] - s0[0]), 0, 1);
    a.set(s0[1]).lerp(b.set(s1[1]), u);
    col[i * 4] = a.r; col[i * 4 + 1] = a.g; col[i * 4 + 2] = a.b; col[i * 4 + 3] = s0[2] + (s1[2] - s0[2]) * u;
  }
  g.setAttribute('color', new THREE.BufferAttribute(col, 4));
  return g;
}
/** 气流：火箭推进时喷口喷出的一束气柱（根部在 y=0，向 -Y 喷出，基准长 1 米）：喷口处最浓，尾尖淡出。轮廓按高度均匀取 28 圈，贴地折弯的地方才圆滑 */
const GAS_PROFILE = [[-1, 0], [-0.94, 0.028], [-0.78, 0.055], [-0.55, 0.075], [-0.3, 0.088], [-0.1, 0.09], [0, 0.072]]; // [高度, 半径]
let _impGasGeo = null;
export const impGasGeo = () => {
  if (_impGasGeo) return _impGasGeo;
  const pts = [];
  for (let i = 0; i <= 28; i++) {
    const y = -1 + i / 28;
    let k = 0;
    while (k < GAS_PROFILE.length - 2 && y > GAS_PROFILE[k + 1][0]) k++;
    const a = GAS_PROFILE[k], b = GAS_PROFILE[k + 1];
    pts.push([lerp(a[1], b[1], clamp((y - a[0]) / (b[0] - a[0]), 0, 1)), y]);
  }
  _impGasGeo = gradLatheA(pts, 12, [[0, 0xcfe6ff, 0], [0.25, 0xdcefff, 0.2], [0.6, 0xeaf5ff, 0.45], [1, 0xffffff, 0.6]]);
  _impGasGeo.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, -0.5, 0), 1); // 折弯后尾段会偏出原来的包围球，放大一圈，免得只有尾段入镜时被视锥剔除
  return _impGasGeo;
};
/** 小鬼喷气背包自己的气流（带缓存）：淡暖色的白气；前段（尾焰所在的那一段）整段透明，从尾焰末端附近才淡入，衬在火柱末端外面 */
const _fd = new THREE.Vector3(), _fp = new THREE.Vector3(), _fh = new THREE.Vector3(), _fm = new THREE.Matrix4(); // 火舌贴地时用的临时量
let _impJetGasGeo = null;
const impJetGasGeo = () => {
  if (_impJetGasGeo) return _impJetGasGeo;
  const g = impGasGeo().clone(), pos = g.attributes.position, col = g.attributes.color, a = new THREE.Color(), b = new THREE.Color();
  for (let i = 0; i < pos.count; i++) {
    const k = -pos.getY(i); // 0 = 喷口 → 1 = 尾尖
    a.set(0xffd9a8).lerp(b.set(0xfff2e0), k); col.setXYZ(i, a.r, a.g, a.b);
    col.setW(i, col.getW(i) * smooth(clamp((k - 0.42) / 0.2, 0, 1)));
  }
  return (_impJetGasGeo = g);
};
/**
 * 气流材质（每个喷口一份，着色器程序共用）：半透明白气，正对视线处最浓、轮廓处淡出，没有硬边。
 * 喷流打到地面会折向后方、贴着地面铺开——贴地推进时身体大幅前倾，喷口朝后下方，气柱照直喷会扎进地里看不见。
 * ground 是角色脚下的地面高度（{ value }）；着色器里按喷口的世界坐标算出离地高度，再决定在哪里折弯。
 */
export function impGas(ground) {
  const m = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, depthWrite: false, toneMapped: false });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uGroundY = ground;
    sh.vertexShader = sh.vertexShader
      .replace('#include <common>', `#include <common>
uniform float uGroundY;
varying float vFaceK;
float gasSoft( float x ) { return x > 0.0 ? x + log( 1.0 + exp( - x ) ) : log( 1.0 + exp( x ) ); }`)
      .replace('#include <project_vertex>', `
	vec4 gasW = modelMatrix * vec4( transformed, 1.0 );
	vec3 gasNz = modelMatrix[ 3 ].xyz;
	vec3 gasAxis = normalize( mat3( modelMatrix ) * vec3( 0.0, - 1.0, 0.0 ) );
	vec3 gasRel = gasW.xyz - gasNz;
	float gasAlong = dot( gasRel, gasAxis );
	vec3 gasOff = gasRel - gasAxis * gasAlong;
	vec3 gasN = normalize( mat3( modelMatrix ) * normal );
	vec3 gasT = gasAxis;
	vec3 gasK = normalize( cross( gasAxis, vec3( 0.0, 1.0, 0.0 ) ) + vec3( 1e-4, 0.0, 0.0 ) );
	vec3 gasE0 = cross( gasK, gasAxis );
	vec3 gasE = gasE0;
	vec3 gasC = gasW.xyz;
	float gasFlat = 0.0;
	vec3 gasHx = vec3( gasAxis.x, 0.0, gasAxis.z );
	float gasHl = length( gasHx );
	float gasDown = - gasAxis.y;
	float gasHit = gasDown > 0.05 ? max( gasNz.y - uGroundY - 0.13, 0.0 ) / gasDown : 1e6;
	if ( gasHl > 0.2 && gasAlong > gasHit - 1.0 ) {
		vec3 gasH = gasHx / gasHl;
		float gasD = clamp( ( gasAlong - gasHit ) / 0.12, - 60.0, 60.0 );
		float gasF = 1.0 / ( 1.0 + exp( - gasD ) );
		gasC = gasNz + gasAxis * ( gasHit - 0.12 * gasSoft( - gasD ) ) + gasH * ( 0.12 * gasSoft( gasD ) );
		gasT = normalize( mix( gasAxis, gasH, gasF ) );
		gasE = cross( gasK, gasT );
		gasFlat = smoothstep( 0.0, 1.0, ( gasAlong - gasHit ) / 1.2 );
	}
	gasW.xyz = gasC + gasK * dot( gasOff, gasK ) * ( 1.0 + 0.5 * gasFlat ) + gasE * dot( gasOff, gasE0 ) * ( 1.0 - 0.3 * gasFlat );
	vec3 gasN2 = gasT * dot( gasN, gasAxis ) + gasK * dot( gasN, gasK ) + gasE * dot( gasN, gasE0 );
	vec4 mvPosition = viewMatrix * gasW;
	gl_Position = projectionMatrix * mvPosition;
	vFaceK = max( dot( normalize( ( viewMatrix * vec4( gasN2, 0.0 ) ).xyz ), normalize( - mvPosition.xyz ) ), 0.0 );`);
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nvarying float vFaceK;')
      .replace('#include <opaque_fragment>', 'diffuseColor.a *= pow( clamp( vFaceK, 0.0, 1.0 ), 1.4 );\n#include <opaque_fragment>');
  };
  m.customProgramCacheKey = () => 'impGas3';
  return m;
}
/** 喷口：钟形车削体，开口朝 -Y */
const impBellGeo = () => latheGeo([[0.078, -0.09], [0.072, -0.075], [0.054, -0.028], [0.047, 0], [0.04, -0.02], [0.066, -0.09], [0.078, -0.09]], 12);

/**
 * 小鬼僵尸 · 宇航员：玻璃球形头盔 + 银色颈环、背部喷气背包（双喷口橘色火箭焰）、红色破衬衫、绿色腰带、紫色破短裤、
 * 右腕金手镯、左腕银护腕、左耳金耳环、深色凉鞋。个头只有普通僵尸的七成，头大身小。
 * 玻璃罩挂在躯干上不跟头转，头在罩子里转；喷气背包顶在颈环下方，仰头时不会穿进罩子。
 */
function buildImp() {
  const r = new Rig();
  const red = 0xb8281e, redD = 0x7a1410, green = 0x5a8a2a, purple = 0x5b3fa0, khaki = 0x8a8a4a;
  const SPIN_LEAN = 0.45; // 旋转扫射时整个人向后仰的角度（弧度，约 26°）
  const AIR_TILT_F = 0.3, AIR_TILT_S = 0.28; // 浮空时身体最多前倾 / 侧倾的角度（弧度，约 17° / 16°）
  const AIR_PIVOT = 0.55; // 浮空倾斜的转轴高度（米）：绕腰腹转——人在空中是整个人朝那边歪过去，不是脚尖点地
  // 速度越快倾斜越大：水平速度超过 FAST_V0（普通奔跑约 6.9 米/秒）后，倾斜角随速度线性放大，到 FAST_V1（火箭推进的速度，abilities.js 的 ROCKET_SPEED）时放大到 1 + FAST_GAIN 倍
  const FAST_V0 = 7.5, FAST_V1 = 17, FAST_GAIN = 1.5;
  const FAST_MAX = 0.85; // 斜着飞时前后、左右两个方向的倾斜叠加，总角度的上限（弧度，约 49°）
  const GAS_LEN = 2.3; // 火箭推进时喷口喷出的气流长度（米）：贴地推进时先斜着喷到地面，再贴着地面向后铺开
  const HOV_LEN = 1.8; // 喷气悬浮时的气流长度（米）：比推进短一截，离地近时同样会在地面铺开
  const GAS_W = 1.7; // 气流粗细：放大到和火柱末端（半径约 0.14 米）差不多
  const steel = 0xb4bcc6, steelD = 0x7d8590, dark = 0x26282e, gold = 0xe8a820, shoe = 0x2b2d33, shoeL = 0x4a4e57, tooth = 0xf4f1e6;
  const gunW = 0xe6ebf2, gunM = 0x454b57, pulse = 0x4fe8ff; // 脉冲手枪：白色枪身、枪灰色枪管、青色能量件
  const TW = 0.42, TD = 0.32, TR = 0.13, NECK = 0.42;
  r.hipsY = 0.33;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  // 腰：绿色布带（衬衫下摆盖住上半截）+ 紫色短裤的裤裆
  lat(r.hips, rrGeo(TW, TD, TR, [[-0.05, -0.06], [-0.012, -0.045], [0.004, -0.02], [0.006, 0.06], [0, 0.09], [-0.03, 0.1]]), green);
  lat(r.hips, rrGeo(0.4, 0.3, 0.12, [[-0.06, -0.105], [-0.02, -0.09], [0, -0.065], [0, -0.03], [-0.02, -0.02]]), purple);
  // 腿：紫色裤腿 + 锯齿裤脚 + 细小腿 + 凉鞋
  for (const sx of [-1, 1]) {
    const leg = r.part(r.hips.group, sx * 0.1, -0.02, 0);
    if (sx < 0) r.legL = leg; else r.legR = leg;
    lat(leg, latheGeo([[0, -0.16], [0.07, -0.16], [0.084, -0.14], [0.092, -0.07], [0.09, 0], [0, 0]], 12), purple);
    for (let k = 0; k < 7; k++) {
      const a = (k + 0.5) / 7 * TAU;
      leg.cone(0.042, 0.1, purple, Math.sin(a) * 0.07, -0.19, Math.cos(a) * 0.07, PI, 0, 0, 6);
    }
    cap(leg, 0.046, 0.1, ZSKIN, 0, -0.2, 0);
    rb(leg, 0.13, 0.03, 0.25, 0.012, 0x1c1d21, 0, -0.295, 0.04, 0, 0, 0, 1); // 鞋底
    rb(leg, 0.122, 0.085, 0.16, 0.035, shoe, 0, -0.245, -0.005, 0, 0, 0, 1); // 鞋面
    rb(leg, 0.128, 0.05, 0.075, 0.02, shoeL, 0, -0.238, 0.1, 0, 0, 0, 1); // 前掌宽带
    lat(leg, rcylGeo(0.064, 0.05, 0.012, 10), shoeL, 0, -0.195, -0.005); // 脚踝护圈
    for (const tx of [-0.036, 0, 0.036]) tiny(leg, 0.025, ZSKIN, tx, -0.262, 0.142); // 露出来的脚趾
  }
  r.torso = r.part(r.hips.group, 0, 0, 0);
  const t = r.torso;
  // 躯干：红色破衬衫（肚子略鼓）
  lat(t, rrGeo(TW, TD, TR, [[-0.06, 0], [-0.018, 0.018], [0, 0.06], [0.008, 0.16], [0.006, 0.26], [0, 0.32], [-0.03, 0.39], [-0.07, 0.41], [-0.09, 0.42]]), red);
  for (const [x, z, nx, nz] of rrRing(TW, TD, TR, 16, 0.03)) { // 衬衫的锯齿下摆，盖在绿布带上
    _m.makeBasis(_bx.set(-nz, 0, nx), _by.set(0, -1, 0), _bz.set(nx, 0, nz));
    t.q(G.cone6, red, x, 0.1, z, _q.setFromRotationMatrix(_m), 0.09, 0.085, 0.034);
  }
  for (let k = 0; k < 5; k++) { // 胸口的深红星徽
    const a = k / 5 * TAU, dx = Math.sin(a), dy = Math.cos(a);
    t.q(G.cone6, redD, 0.045 + dx * 0.026, 0.285 + dy * 0.026, TD / 2 + 0.008, _q.setFromUnitVectors(UP, _d.set(dx, dy, 0)), 0.036, 0.052, 0.012);
  }
  // 喷气背包的腰带与肩带
  lat(t, ringGeo(TW, TD, TR, 0.045, 0.022), dark, 0, 0.19, 0);
  rb(t, 0.075, 0.06, 0.022, 0.008, steel, 0, 0.19, TD / 2 + 0.028, 0, 0, 0, 1);
  for (const sx of [-1, 1]) rb(t, 0.045, 0.2, 0.02, 0.008, dark, sx * 0.151, 0.3, 0.153, 0, sx * 0.52, 0, 1);
  // 颈环：银色托盘 + 一圈铆钉 + 内侧深色底
  lat(t, latheGeo([[0.13, NECK - 0.045], [0.24, NECK - 0.025], [0.3, NECK - 0.012], [0.332, NECK - 0.004], [0.34, NECK + 0.01], [0.336, NECK + 0.055], [0.324, NECK + 0.062], [0.312, NECK + 0.055], [0.308, NECK + 0.028], [0.292, NECK + 0.014], [0.24, NECK + 0.002], [0.14, NECK - 0.01]], 28), steel);
  for (let k = 0; k < 12; k++) { const a = (k + 0.5) / 12 * TAU; tiny(t, 0.011, steelD, Math.sin(a) * 0.341, NECK + 0.033, Math.cos(a) * 0.341); }
  for (const sx of [-1, 1]) rb(t, 0.03, 0.05, 0.06, 0.008, steelD, sx * 0.348, NECK + 0.025, 0, 0, 0, 0, 1); // 罩子两侧的卡扣
  rb(t, 0.1, 0.05, 0.045, 0.012, steelD, 0, NECK + 0.004, 0.345, 0, 0, 0, 1); // 正面的供气阀
  for (const sx of [-1, 1]) tiny(t, 0.013, dark, sx * 0.026, NECK + 0.004, 0.368, 1, 1, 0.6);
  t.cyl(0.306, 0.306, 0.012, 0x15171c, 0, NECK + 0.004, 0, 0, 0, 0, 24);
  // 喷气背包：方盒箱体 + 斜顶盖 + 顶部斜板 + 侧面凹槽 + 底部双喷口；火舌单独成部件，update 里做闪烁
  const bp = r.part(t.group, 0, 0.175, -0.29);
  rb(bp, 0.26, 0.3, 0.05, 0.02, steelD, 0, 0, 0.115); // 背板
  rb(bp, 0.3, 0.34, 0.2, 0.035, steel, 0, 0, 0);
  rb(bp, 0.31, 0.07, 0.21, 0.02, steelD, 0, -0.14, 0);
  rb(bp, 0.26, 0.05, 0.17, 0.015, steelD, 0, 0.175, -0.005, -0.15, 0, 0, 1);
  rb(bp, 0.12, 0.075, 0.016, 0.007, dark, 0, 0.215, -0.1, -0.8, 0, 0, 1);
  rb(bp, 0.2, 0.2, 0.02, 0.01, steelD, 0, 0.02, -0.1);
  for (const sx of [-1, 1]) {
    rb(bp, 0.03, 0.26, 0.03, 0.01, steelD, sx * 0.115, 0, -0.1);
    rb(bp, 0.02, 0.14, 0.05, 0.008, 0x34373f, sx * 0.15, 0.03, -0.01);
  }
  bp.sph(0.018, 0xff4a3a, 0, 0.085, -0.11, 1, 1, 0.5, 'glow'); // 指示灯
  for (const vy of [-0.02, -0.055]) rb(bp, 0.1, 0.018, 0.012, 0.005, 0x34373f, 0, vy, -0.112, 0, 0, 0, 1); // 散热槽
  // 细节：底部一圈橘色警示条、两侧的燃料罐（带橘色警示环）、罐底到喷口的导管、背板铆钉、顶部的阀门手轮
  rb(bp, 0.312, 0.018, 0.212, 0.005, 0xff8a2a, 0, -0.14, 0, 0, 0, 0, 1);
  for (const sx of [-1, 1]) {
    cap(bp, 0.044, 0.19, steel, sx * 0.168, 0.005, -0.02, 0, 0, 0, 10);
    bp.cyl(0.0465, 0.0465, 0.028, 0xff8a2a, sx * 0.168, 0.07, -0.02, 0, 0, 0, 12);
    bp.cyl(0.0465, 0.0465, 0.012, dark, sx * 0.168, -0.06, -0.02, 0, 0, 0, 12);
    bp.cyl(0.018, 0.022, 0.03, gunM, sx * 0.168, 0.155, -0.02, 0, 0, 0, 8);
    capAlong(bp, 0.013, 0.03, 0x34373f, sx * 0.14, -0.158, -0.015, -sx, -0.3, 0, 6);
    for (const vy of [-0.06, 0.1]) tiny(bp, 0.007, steel, sx * 0.085, vy, -0.111);
  }
  bp.cyl(0.02, 0.024, 0.03, gunM, 0.085, 0.2, -0.06, 0, 0, 0, 8);
  ringAlong(bp, 0.03, 0.006, 0xff8a2a, 0.085, 0.22, -0.06, 0, 1, 0, 10);
  // 生命维持软管：从左侧燃料罐顶部绕到颈环侧面
  { const hp = [[-0.13, 0.15, 0.0], [-0.22, 0.19, 0.05], [-0.3, 0.225, 0.13], [-0.335, 0.245, 0.21]];
    for (let i = 0; i < hp.length - 1; i++) {
      const p0 = hp[i], p1 = hp[i + 1], dx = p1[0] - p0[0], dy = p1[1] - p0[1], dz = p1[2] - p0[2];
      capAlong(bp, 0.015, Math.hypot(dx, dy, dz), 0x3a3f48, (p0[0] + p1[0]) / 2, (p0[1] + p1[1]) / 2, (p0[2] + p1[2]) / 2, dx, dy, dz, 6);
    }
    tiny(bp, 0.022, 0xff8a2a, -0.335, 0.245, 0.21); }
  const flames = [], gases = [], gasU = [], gasMats = [], flameMats = [];
  for (const sx of [-1, 1]) {
    _d.set(sx * 0.3, -1, -0.3).normalize(); // 喷口朝向：向下、略向后、略外撇
    const dx = _d.x, dy = _d.y, dz = _d.z;
    bp.q(impBellGeo(), steelD, sx * 0.1, -0.16, -0.01, _q.setFromUnitVectors(UP, _d.set(-dx, -dy, -dz)), 1, 1, 1);
    const fl = r.part(bp.group, sx * 0.1 + dx * 0.085, -0.16 + dy * 0.085, -0.01 + dz * 0.085);
    fl.group.quaternion.setFromUnitVectors(DOWN, _d.set(dx, dy, dz)); // 局部 -Y 就是喷流方向
    fl.restQ = fl.group.quaternion.clone(); // 喷口原本的朝向（update 里火舌贴地时会把它抬起来）
    fl.cyl(0.052, 0.052, 0.01, 0xfff6d0, 0, -0.004, 0, 0, 0, 0, 10, 'glow'); // 喷口里的白热圆片
    const fm = (kind, len, c0, c1, c2) => { const m = flameMat(kind, len, r.seed + sx * 1.9, c0, c1, c2, FLAME_LEN); flameMats.push(m); return m; }; // 两个喷口的晃动相位错开
    fl.group.add(new THREE.Mesh(flameHaloGeo(), fm(2, FLAME_HALO_LEN, 0xff8a2a, 0xff5a14, 0xc82a08))); // 柔光：外面一大圈橘色光晕
    fl.group.add(new THREE.Mesh(flameOuterGeo(), fm(1, FLAME_LEN, 0xffc860, 0xff7a14, 0xe0340c))); // 外焰：半透明火舌，越往后越宽
    fl.group.add(new THREE.Mesh(flameCoreGeo(), fm(0, FLAME_CORE_LEN, 0xffffff, 0xffe890, 0xffa030))); // 焰心：白热 → 亮黄 → 橙（最后加，画在最上面）
    // 气流：火箭推进、喷气悬浮时从喷口喷出的一束半透明气柱（见 update），平时隐藏
    const gas = new THREE.Group(), gu = { value: 0 }, gm = impGas(gu);
    gas.position.copy(fl.group.position); gas.quaternion.copy(fl.group.quaternion);
    gas.add(new THREE.Mesh(impJetGasGeo(), gm));
    gas.visible = false;
    bp.group.add(gas);
    gases.push(gas); gasU.push(gu); gasMats.push(gm);
    flames.push(fl);
  }
  r.nozzles = flames.map((f) => f.group);
  r.airX = 0; r.airZ = 0; // 浮空倾斜的当前角度：前后 / 左右
  r.dashK = 0; // 火箭推进的过渡（0 ~ 1）：贴地推进时 airK 为 0，靠它让身体也倾过去、尾焰拉长，推进结束后平滑收回
  r.jetK = 0; // 喷气悬浮的过渡（0 ~ 1）：按住空格喷气时喷口喷出气流，松开后平滑收回
  r.landK = 0; r.brakeK = 0; r.rlK = 0; // 落地缓冲 / 推进结束后的刹车 / 换弹 的过渡（0 ~ 1）
  const base = r.update.bind(r);
  r.update = (dt, s) => {
    base(dt, s);
    const tm = s.time || 0, fuel = s.fuel === undefined ? 1 : s.fuel;
    r.torso.group.rotation.set(0, 0, 0); // 躯干的附加转动（落地前倾、刹车后仰、换弹、开火扭转）每帧重算
    // 旋转扫射：张开双臂、仰着身子——左右臂各向外侧平举、略微上抬，整个人以脚为轴向后仰（约 0.15 秒甩开，转完收回），手臂自己的俯仰先收掉
    const e = smooth((r.spinK = clamp((r.spinK || 0) + (s.spin ? dt : -dt) * 7, 0, 1))); // 存回去的值也要钳制，不然不转圈时会一直往下攒
    r.armR.group.rotation.set(r.armR.group.rotation.x * (1 - e), H * e, 0.22 * e);
    r.armL.group.rotation.set(r.armL.group.rotation.x * (1 - e), -H * e, -0.22 * e);
    // 浮空：身体朝移动方向倾斜——往前飞前倾、往后飞后仰、横着飞侧倾；角度跟着方向键平滑变化，松手后回正。
    // 生效多少看腾空程度 airK（基类已经平滑过渡）：着地后淡出；转圈时让位给后仰。倾斜绕腰腹转：上身前倾的同时双脚向后摆
    // 火箭推进：贴地冲出去时 airK 是 0，用 dashK 补上（推进结束平滑收回）；速度越快倾斜越大——到推进速度时倾角是平时的 1 + FAST_GAIN 倍
    r.dashK = damp(r.dashK, s.dash ? 1 : 0, 14, dt);
    r.jetK = damp(r.jetK, s.jet && !s.dash ? 1 : 0, 14, dt);
    const air = Math.max(r.airK, r.dashK) * (1 - e);
    const gain = 1 + FAST_GAIN * clamp(((s.speed || 0) - FAST_V0) / (FAST_V1 - FAST_V0), 0, 1);
    r.airX = damp(r.airX, clamp(s.fwd || 0, -1, 1) * AIR_TILT_F * gain, 10, dt);
    r.airZ = damp(r.airZ, clamp(s.side || 0, -1, 1) * AIR_TILT_S * gain, 10, dt);
    let ax = r.airX * air, az = r.airZ * air;
    const mag = Math.hypot(ax, az);
    if (mag > FAST_MAX) { ax *= FAST_MAX / mag; az *= FAST_MAX / mag; } // 斜着飞时两个方向叠加，别倾过头
    r.pivot.rotation.x = r.pivot.rotation.x * (1 - e) * (1 - air) - SPIN_LEAN * e + ax;
    r.pivot.rotation.z += az;
    r.pivot.position.set(AIR_PIVOT * Math.sin(az), AIR_PIVOT * (1 - Math.cos(az) * Math.cos(ax)), -AIR_PIVOT * Math.cos(az) * Math.sin(ax));
    // 喷气悬浮：喷口向下喷气托着人，身体轻轻上下浮动；双腿不再保持起跳时的收腿姿势，而是自然下垂、慢慢前后晃
    const jk = r.jetK * (1 - e);
    if (jk > 0.001) {
      r.pivot.position.y += Math.sin(tm * 4.6 + r.seed) * 0.04 * jk;
      const sw = Math.sin(tm * 2.9 + r.seed * 1.7) * 0.17;
      r.legL.group.rotation.x = lerp(r.legL.group.rotation.x, -0.06 + sw, jk);
      r.legR.group.rotation.x = lerp(r.legR.group.rotation.x, 0.1 - sw, jk);
    }
    // 落地缓冲：落地速度越大压得越低——两腿一前一后撑住、屁股往下沉、上身前倾，约 0.2 秒弹回
    if (s.land > 0) r.landK = Math.max(r.landK, clamp((s.land - 3) / 9, 0, 1));
    r.landK = Math.max(0, r.landK - dt * 4.6);
    const lk = r.landK * r.landK * (1 - e);
    if (lk > 0.001) {
      r.hips.group.position.y -= 0.045 * lk;
      r.legL.group.rotation.x = lerp(r.legL.group.rotation.x, -0.62, lk);
      r.legR.group.rotation.x = lerp(r.legR.group.rotation.x, 0.42, lk);
      r.torso.group.rotation.x += 0.17 * lk;
      r.pivot.scale.x *= 1 + 0.035 * lk; r.pivot.scale.z *= 1 + 0.035 * lk; r.pivot.scale.y *= 1 - 0.06 * lk;
    }
    // 火箭推进贴地结束：一脚刹车——上身朝反方向仰过去，两腿前后撑住（脚下的尘土在 character.js 里喷）
    r.brakeK = damp(r.brakeK, s.brake ? 1 : 0, s.brake ? 18 : 9, dt);
    const bk = r.brakeK * (1 - e) * (1 - air);
    if (bk > 0.001) {
      r.torso.group.rotation.x -= (s.brakeF || 0) * 0.27 * bk;
      r.torso.group.rotation.z -= (s.brakeS || 0) * 0.27 * bk;
      r.hips.group.position.y -= 0.03 * bk;
      r.legL.group.rotation.x = lerp(r.legL.group.rotation.x, -0.5, bk);
      r.legR.group.rotation.x = lerp(r.legR.group.rotation.x, 0.32, bk);
    }
    // 换弹：双枪收到腰间交叉充能，中途两把枪对碰一下，再甩回前方；上身略微前倾、低头看枪
    r.rlK = damp(r.rlK, s.reload > 0 ? 1 : 0, s.reload > 0 ? 14 : 16, dt);
    const rk = smooth(clamp(r.rlK, 0, 1)) * (1 - e);
    if (rk > 0.001) {
      const tap = s.reload > 0 ? Math.exp(-(((s.reload - 0.55) / 0.07) ** 2)) : 0; // 对碰：进度 55% 前后
      r.armR.group.rotation.x += (0.55 - 0.4 * tap) * rk; r.armR.group.rotation.y -= (0.5 + 0.14 * tap) * rk;
      r.armL.group.rotation.x += (0.55 - 0.4 * tap) * rk; r.armL.group.rotation.y += (0.5 + 0.14 * tap) * rk;
      r.torso.group.rotation.x += 0.08 * rk;
      r.head.group.rotation.x += 0.14 * rk;
    }
    // 双枪轮流开火：哪一侧的枪后坐，上身就朝那一侧微微拧一下
    r.torso.group.rotation.y = (r.recoil - r.recoilL) * 0.12;
    // 火舌：待机是一小簇火苗（长度跟着燃料回充），腾空时拉长，喷气悬浮时最长最粗；燃料快烧完时明显变短；火箭推进时再拉长五成
    FLAME_U.value = tm;
    const k = (0.86 + 0.14 * Math.sin(tm * 37 + r.seed) + 0.07 * Math.sin(tm * 61 + r.seed * 2.1)) * (s.jet ? 2.0 * (0.6 + 0.4 * fuel) : (s.grounded ? 0.8 : 1.3) * (0.45 + 0.55 * fuel)) * (1 + 0.5 * r.dashK);
    const w = s.jet ? 1.25 : 1;
    // 火舌不扎进地里：照直喷会碰到地面时（贴地推进、低空悬浮），把火舌抬起来，让它贴着地面往后拖
    const gy = s.ground || 0, len = FLAME_HALO_LEN * k, keep = 0.05; // 连同柔光一起算：末端离地至少 keep
    for (const f of flames) {
      f.group.scale.set(w, k, w);
      f.group.updateWorldMatrix(true, false);
      _fd.set(0, -1, 0).transformDirection(f.group.matrixWorld); // 喷流方向（世界坐标）
      const sin0 = -_fd.y, sin1 = clamp((_fp.setFromMatrixPosition(f.group.matrixWorld).y - gy - keep) / len, 0, 1); // 现在的 / 需要的俯角正弦
      if (sin0 <= sin1 + 1e-4) { f.group.quaternion.copy(f.restQ); continue; }
      const hl = Math.hypot(_fd.x, _fd.z);
      if (hl > 1e-3) _fh.set(_fd.x / hl, 0, _fd.z / hl); else _fh.set(0, 0, -1).transformDirection(r.root.matrixWorld); // 水平方向：照直朝下喷时取身后
      const c1 = Math.sqrt(1 - sin1 * sin1);
      _fd.set(_fh.x * c1, -sin1, _fh.z * c1);
      _fm.copy(f.group.parent.matrixWorld).invert();
      f.group.quaternion.setFromUnitVectors(DOWN, _fd.transformDirection(_fm));
    }
    // 气流：火箭推进、喷气悬浮时喷口喷出的一束半透明气柱，比尾焰更长更淡，打到地面会折向后贴地铺开；松开后收回
    // 火箭推进最长（GAS_LEN），喷气悬浮短一些（HOV_LEN），燃料快烧完时跟着变短
    const gasK = Math.max(r.dashK, r.jetK);
    // 气流粗细跟尾焰看齐：放大到和火柱末端差不多粗（见 GAS_W），悬浮时再粗一点；贴地铺开时只放宽到 1.5 倍
    const gk = 1 + 0.1 * Math.sin(tm * 43 + r.seed * 1.3) + 0.05 * Math.sin(tm * 71 + r.seed * 2.7), on = gasK > 0.01, gw = GAS_W * (0.78 + 0.11 * r.jetK) * (0.6 + 0.4 * gasK), ga = 1 + 0.3 * r.jetK;
    const glen = Math.max(GAS_LEN * r.dashK, HOV_LEN * r.jetK * (0.6 + 0.4 * fuel)) * gk;
    for (let i = 0; i < gases.length; i++) {
      const gs = gases[i];
      gs.visible = on;
      if (on) { gs.scale.set(gw, glen, gw); gasU[i].value = s.ground || 0; gasMats[i].opacity = ga; }
    }
  };
  // 气流材质是每个模型各一份的（要带各自的地面高度），模型销毁时一并释放
  const dispose = r.dispose.bind(r);
  r.dispose = () => { dispose(); for (const m of gasMats) m.dispose(); for (const m of flameMats) m.dispose(); };
  // 破袖口：沿手臂方向围一圈小圆锥
  const tatter = (a, cx, cy, cz, dx, dy, dz) => {
    const l = Math.hypot(dx, dy, dz), ux = dx / l, uy = dy / l, uz = dz / l, el = Math.hypot(uz, ux);
    const e1x = -uz / el, e1z = ux / el, e2x = -e1z * uy, e2y = e1z * ux - e1x * uz, e2z = e1x * uy; // e1、e2 与手臂垂直
    for (let k = 0; k < 5; k++) {
      const an = k / 5 * TAU, c = Math.cos(an) * 0.05, s = Math.sin(an) * 0.05;
      a.q(G.cone6, red, cx + e1x * c + e2x * s, cy + e2y * s, cz + e1z * c + e2z * s, _q.setFromUnitVectors(UP, _d.set(ux, uy, uz)), 0.055, 0.075, 0.055);
    }
  };
  // 手臂：双臂前伸，各握一把脉冲手枪（+X 侧银护腕，-X 侧金手镯）
  const AX = Math.atan2(0.12, 1); // 手臂略微下垂：枪身绕 X 轴转过同样的角度，正好顺着臂长方向
  /** 枪身坐标（f 沿枪管向前、u 向上、s 朝外侧）→ 手臂坐标；手掌中心是原点 */
  const grip = (f, u, s = 0) => [s, -0.054 - 0.1191 * f + 0.9929 * u, 0.45 + 0.9929 * f + 0.1191 * u];
  /** 科幻脉冲手枪：握把斜着穿过手掌，枪身架在手背上，枪管外缠三圈能量线圈；线圈、导能条、能量电池和枪口都是青色自发光件，外面再罩一层荧光光晕 */
  const pulsePistol = (a, sx) => {
    const halo = []; // 这把枪上的荧光光晕（最后合并成一个加色网格）
    rb(a, 0.05, 0.13, 0.06, 0.02, dark, ...grip(-0.02, -0.055), AX + 0.3, 0, 0, 1); // 握把
    rb(a, 0.064, 0.088, 0.25, 0.022, gunW, ...grip(0.115, 0.088), AX, 0, 0, 1); // 枪身
    rb(a, 0.03, 0.02, 0.17, 0.008, dark, ...grip(0.1, 0.14), AX, 0, 0, 1); // 顶部导轨
    rb(a, 0.068, 0.016, 0.11, 0.006, 0xff8a2a, ...grip(0.13, 0.06), AX, 0, 0, 1); // 橘色饰条
    along(a, 0.027, 0.027, 0.15, gunM, ...grip(0.3, 0.09), 0, -0.12, 1, 10); // 枪管
    // 扳机与护圈、照门、准星（准星上一粒荧光点）
    rb(a, 0.012, 0.034, 0.012, 0.004, gunM, ...grip(0.042, 0.03), AX + 0.25, 0, 0, 1);
    ringAlong(a, 0.027, 0.0045, gunM, ...grip(0.05, 0.03), 1, 0, 0, 10);
    rb(a, 0.026, 0.014, 0.012, 0.003, dark, ...grip(0.028, 0.156), AX, 0, 0, 1);
    rb(a, 0.008, 0.018, 0.012, 0.003, dark, ...grip(0.215, 0.158), AX, 0, 0, 1);
    tiny(a, 0.0065, pulse, ...grip(0.215, 0.169), 1, 1, 1, 'glow');
    // 枪管两侧的荧光导能条
    for (const s of [-1, 1]) rb(a, 0.004, 0.007, 0.13, 0.0015, pulse, ...grip(0.3, 0.09, s * 0.0275), AX, 0, 0, 1, 'glow');
    // 三圈能量线圈
    for (const f of [0.25, 0.295, 0.34]) {
      ringAlong(a, 0.034, 0.009, pulse, ...grip(f, 0.09), 0, -0.12, 1, 10, 'glow');
      halo.push(haloBall(pulse, ...grip(f, 0.09), 0.062));
    }
    // 外侧的能量电池：两端金属帽
    capAlong(a, 0.017, 0.08, pulse, ...grip(0.08, 0.09, 0.036 * sx), 0, -0.12, 1, 6, 'glow');
    for (const f of [0.03, 0.13]) capAlong(a, 0.0195, 0.006, gunM, ...grip(f, 0.09, 0.036 * sx), 0, -0.12, 1, 8);
    halo.push(haloBall(pulse, ...grip(0.08, 0.09, 0.036 * sx), 0.036, 1, 1, 1.7));
    // 枪口：金属口圈 + 白热的发射口
    ringAlong(a, 0.029, 0.007, gunM, ...grip(0.372, 0.09), 0, -0.12, 1, 10);
    along(a, 0.015, 0.019, 0.02, 0xd8fbff, ...grip(0.378, 0.09), 0, -0.12, 1, 8, 'glow');
    halo.push(haloBall(pulse, ...grip(0.385, 0.09), 0.04));
    a.group.add(new THREE.Mesh(mergeGeometries(halo, false), impHalo()));
  };
  for (const sx of [-1, 1]) {
    const a = r.part(t.group, sx * 0.235, 0.29, 0);
    if (sx > 0) r.armR = a; else r.armL = a;
    ball(a, 0.078, red, 0, -0.01, 0, 1, 1, 1, 8);
    capAlong(a, 0.062, 0.07, red, 0, -0.012, 0.1, 0, -0.12, 1);
    ringAlong(a, 0.058, 0.016, khaki, 0, -0.02, 0.165, 0, -0.12, 1, 8);
    tatter(a, 0, -0.022, 0.185, 0, -0.12, 1);
    capAlong(a, 0.042, 0.1, ZSKIN, 0, -0.024, 0.2, 0, -0.12, 1);
    capAlong(a, 0.042, 0.13, ZSKIN, 0, -0.038, 0.32, 0, -0.12, 1);
    if (sx > 0) {
      along(a, 0.054, 0.054, 0.085, steel, 0, -0.042, 0.35, 0, -0.12, 1, 10);
      ringAlong(a, 0.055, 0.01, steelD, 0, -0.037, 0.308, 0, -0.12, 1, 10);
      ringAlong(a, 0.055, 0.01, steelD, 0, -0.047, 0.392, 0, -0.12, 1, 10);
    } else ringAlong(a, 0.05, 0.02, gold, 0, -0.044, 0.365, 0, -0.12, 1, 12);
    zombieHand(a, 0, -0.054, 0.45, 0, -0.12, 1, 0.95);
    pulsePistol(a, sx);
  }
  // 枪口标记：两把枪的局部坐标相同，开火时在左右臂之间来回换（见 Rig.kick）
  r.muzzle.position.set(...grip(0.39, 0.09));
  r.armR.group.add(r.muzzle);
  r.dual = true;
  // 手臂的转动顺序：先俯仰、再向外转、最后上抬（旋转扫射张臂时用；不张臂时和默认顺序等价）
  r.armR.group.rotation.order = r.armL.group.rotation.order = 'ZYX';
  // 头：大头骨 + 向前突出的嘴部（上下两瓣 + 中间深色口腔）+ 大小眼 + 鼻孔 + 耳朵 + 头发
  const h = r.head = r.part(t.group, 0, NECK, 0);
  h.cyl(0.08, 0.09, 0.12, ZSKIN_D, 0, 0.03, 0); // 脖子
  h.sph(0.27, ZSKIN, 0, 0.27, 0, 1.08, 1, 1); // 头骨
  ball(h, 0.15, ZSKIN, 0, 0.222, 0.115, 1.333, 0.42, 1, 12); // 上唇
  ball(h, 0.16, ZSKIN, 0, 0.095, 0.1, 1.25, 0.5, 1, 12); // 下巴
  ball(h, 0.14, 0x2a1212, 0, 0.165, 0.122, 1.32, 0.46, 1, 12); // 口腔
  ball(h, 0.06, 0xd0586e, 0.01, 0.142, 0.2, 1.3, 0.4, 1, 8); // 舌头
  for (const [tx, ry, col] of [[-0.09, -0.45, tooth], [-0.045, -0.22, gold], [0, 0, tooth], [0.045, 0.22, tooth], [0.09, 0.45, tooth]]) { // 上排牙，其中一颗是金的
    rb(h, 0.036, 0.044, 0.02, 0.008, col, tx, 0.185, 0.131 + 0.15 * Math.sqrt(0.655 - (tx / 0.2) ** 2), 0, ry, 0, 1);
  }
  tiny(h, 0.019, tooth, -0.07, 0.14, 0.243, 1, 1.2, 0.6); // 下排牙
  tiny(h, 0.019, tooth, 0.05, 0.138, 0.25, 1, 1.2, 0.6);
  ball(h, 0.045, ZSKIN, 0, 0.258, 0.24, 1.2, 0.75, 0.8, 8); // 鼻头
  for (const sx of [-1, 1]) tiny(h, 0.011, 0x1a2a1e, sx * 0.022, 0.247, 0.272, 0.75, 1.4, 0.5); // 鼻孔
  ball(h, 0.21, ZSKIN, 0, 0.44, 0.045, 1.1, 0.34, 0.85, 12); // 眉骨
  for (const sx of [-1, 1]) {
    capAlong(h, 0.006, 0.08, ZSKIN_D, sx * 0.0425, 0.476, 0.193, sx * 0.085, 0.002, 0.0145, 4, undefined, 2); // 抬头纹
    capAlong(h, 0.005, 0.055, ZSKIN_D, sx * 0.03, 0.495, 0.154, sx * 0.06, 0.001, 0.0097, 4, undefined, 2);
    ball(h, 0.07, ZSKIN, sx * 0.29, 0.28, -0.03, 0.4, 1, 0.8, 8); // 耳朵
    tiny(h, 0.035, ZSKIN_D, sx * 0.3, 0.28, 0, 0.4, 1, 0.7);
  }
  // 大小眼：深色眼窝 + 白眼球 + 橙褐虹膜 + 黑瞳孔 + 高光（虹膜略向内、向下，呆呆的）
  for (const [ex, ey, ez, er, ix, iy] of [[0.128, 0.335, 0.175, 0.118, 0.118, 0.322], [-0.128, 0.33, 0.195, 0.098, -0.12, 0.318]]) {
    ball(h, er + 0.017, ZSKIN_D, ex, ey, ez - 0.03, 1, 1.05, 0.9, 12);
    ball(h, er, 0xf4f0d8, ex, ey, ez, 1, 1.05, 0.9, 12);
    const iz = ez + er * 0.9 * Math.sqrt(1 - ((ix - ex) / er) ** 2 - ((iy - ey) / (er * 1.05)) ** 2);
    h.sph(er * 0.3, 0xc8641e, ix, iy, iz, 1, 1, 0.35);
    h.sph(er * 0.16, 0x1a1a1a, ix, iy, iz + er * 0.07, 1, 1, 0.35);
    tiny(h, er * 0.085, 0xffffff, ix - er * 0.12, iy + er * 0.14, iz + er * 0.1, 1, 1, 1, 'glow');
  }
  ringAlong(h, 0.048, 0.015, gold, 0.3, 0.225, -0.03, 0, 0, 1, 12); // 左耳的金耳环
  for (const [x, z, dx, dy, dz, len] of [[0, 0.02, 0.1, 1, 0.25, 0.08], [-0.07, -0.01, -0.35, 1, -0.05, 0.09], [0.075, -0.03, 0.4, 1, -0.15, 0.085], [0.02, -0.1, 0.1, 1, -0.4, 0.075], [-0.05, 0.09, -0.15, 1, 0.4, 0.07], [0.13, 0.04, 0.55, 0.85, 0.1, 0.07]]) { // 头顶几根头发：先竖起来再向一侧弯下去
    const l = Math.hypot(dx, dy, dz), ux = dx / l, uy = dy / l, uz = dz / l, y = 0.26 + Math.sqrt(0.27 * 0.27 - (x / 1.08) ** 2 - z * z);
    capAlong(h, 0.0045, len * 0.5, 0x2a2a2a, x + ux * len * 0.25, y + uy * len * 0.25, z + uz * len * 0.25, ux, uy, uz, 4, undefined, 2);
    capAlong(h, 0.004, len * 0.45, 0x2a2a2a, x + ux * len * 0.5 + uz * len * 0.2, y + uy * len * 0.5, z + uz * len * 0.5 - ux * len * 0.2, ux + uz * 0.9, uy - 0.2, uz - ux * 0.9, 4, undefined, 2);
  }
  // 玻璃罩：挂在躯干上，不跟头转
  const dome = new THREE.Mesh(impDomeGeo(), impGlass());
  dome.position.set(0, NECK + 0.27, 0);
  dome.castShadow = dome.receiveShadow = false;
  dome.renderOrder = 3;
  t.group.add(dome);
  r.top = 1.44;
  Object.assign(r.style, { legSwing: 0.85, bob: 0.06, cadence: 2.0, lean: 0.14, aimArmL: true, aimLk: 1, swingArmL: 0, headPitch: 0.12, recoilArm: 0.5, recoilDecay: 6 }); // 双枪每秒 20 发：后坐再大一点、消退再慢一点，才看得出两把枪在轮流跳
  return r;
}

// ============================== 玉米投手 ==============================

// 玉米棒的轮廓：[高度占比, 粗细系数]，自下而上；上半截收尖（弹道系统里的玉米加农炮也用这份轮廓）
export const COB_PTS = [[0, 0.55], [0.12, 0.8], [0.3, 0.96], [0.5, 1], [0.62, 0.98], [0.72, 0.9], [0.8, 0.79], [0.88, 0.62], [0.95, 0.4], [1, 0]];
export function cobF(t) {
  for (let i = 1; i < COB_PTS.length; i++) {
    if (t <= COB_PTS[i][0]) { const a = COB_PTS[i - 1], b = COB_PTS[i]; return lerp(a[1], b[1], (t - a[0]) / (b[0] - a[0])); }
  }
  return 0;
}
const KCOL = [0xf7c531, 0xf7c531, 0xf2b322, 0xe9a51c, 0xfbe9a6, 0xfbe9a6]; // 玉米粒：金黄为主，夹着少量浅黄

/** 玉米粒：圆角方块状的「枕头」（超椭球，8×4 圈 = 48 面），法线按解析式给，着色平滑；lo = 低面数版（6×3 圈 = 24 面），给枪管上的小玉米用 */
const kernelGeo = (lo = false) => cachedGeo(lo ? 'kernelLo' : 'kernel', () => {
  let g = new THREE.SphereGeometry(0.5, lo ? 6 : 8, lo ? 3 : 4);
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  g = mergeVertices(g, 1e-4);
  const p = g.attributes.position, nrm = new Float32Array(p.count * 3), e = 3.4;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i) * 2, y = p.getY(i) * 2, z = p.getZ(i) * 2;
    const k = Math.pow(Math.abs(x) ** e + Math.abs(y) ** e + Math.abs(z) ** e, 1 / e) || 1;
    const X = x / k, Y = y / k, Z = z / k;
    p.setXYZ(i, X * 0.5, Y * 0.5, Z * 0.5);
    const nx = Math.sign(X) * Math.abs(X) ** (e - 1), ny = Math.sign(Y) * Math.abs(Y) ** (e - 1), nz = Math.sign(Z) * Math.abs(Z) ** (e - 1), l = Math.hypot(nx, ny, nz) || 1;
    nrm[i * 3] = nx / l; nrm[i * 3 + 1] = ny / l; nrm[i * 3 + 2] = nz / l;
  }
  g.setAttribute('normal', new THREE.BufferAttribute(nrm, 3));
  return g;
});

/**
 * 一根玉米棒：棒芯 + 一圈圈玉米粒（相邻两列错开半行）。棒身沿 quat 的局部 Y，底端在 (x,y,z)。
 * skip(a, y, r)：返回 true 的位置不长粒（留给脸）
 * o.lo：低面数版（6 段棒芯 + 24 面的玉米粒），给枪管上的小玉米用；o.pal：玉米粒配色
 */
function cob(p, x, y, z, quat, L, R, cols, seed = 1, skip = null, o = null) {
  const lo = !!(o && o.lo), pal = (o && o.pal) || KCOL; // o.lo：低面数（枪管上的小玉米）；o.pal：换一套玉米粒颜色
  quat = new THREE.Quaternion().copy(quat); // 调用方可能传的是模块级的临时四元数，下面会改写它
  p.q(latheGeo([[0, 0], ...COB_PTS.map(([t, f]) => [f * R * 0.93, t * L])], lo ? 6 : 14), 0xc8891a, x, y, z, quat);
  let s = seed >>> 0 || 1;
  const rnd = () => { s = (Math.imul(s, 1664525) + 1013904223) >>> 0; return s / 4294967296; }; // 颜色固定，每次构建结果一样
  const kw = TAU * R / cols; // 最粗处每粒的宽度
  let yy = 0.03 * L, row = 0;
  while (yy < L * 0.97) {
    const t = yy / L, f = cobF(t), rr = f * R, h = Math.max(0.95 * kw * f, 0.035 * L); // 行高跟着粗细收窄（每粒接近正方形）
    if (rr > 0.035) {
      const slope = (cobF(Math.min(1, t + 0.03)) - cobF(Math.max(0, t - 0.03))) * R / (0.06 * L);
      const d = 0.02 + rr * 0.2, rad = rr * 0.93 + d * 0.3;
      for (let c = 0; c < cols; c++) {
        const a = (c + (row % 2) * 0.5) / cols * TAU, yc = yy + h * 0.5;
        if (skip && skip(a, yc, rr)) continue;
        _q.setFromEuler(_e.set(Math.atan(slope), a, 0, 'YXZ')).premultiply(quat);
        _f.set(Math.sin(a) * rad, yc, Math.cos(a) * rad).applyQuaternion(quat);
        p.q(kernelGeo(lo), pal[(rnd() * pal.length) | 0], x + _f.x, y + _f.y, z + _f.z, _q, kw * f * 1.14, h * 1.12, d);
      }
    }
    yy += h; row++;
  }
}

/**
 * 苞叶的单位几何体：宽 1（x ∈ [-0.5, 0.5]）、长 1（y ∈ [0, 1]）、厚 1（z）。
 *  - base：根部的宽度占比；35% 处最宽，叶尖收尖
 *  - fold：沿中脉向 +Z 折起的抛物线系数
 *  - curl：朝 +Z 弯垂的弧度（0 = 平直，负数 = 反翘）
 *  - a0 ~ a1：只生成截面椭圆上的一段（把叶面分成几条深浅相间的纵带，模拟叶脉）
 */
/**
 * 苞叶的单位几何体（实际尺寸由调用处按 wid / len / thick 缩放）。
 * curl：沿叶长朝叶面内侧弯垂的总弧度；arc：沿叶长在叶片自己的平面里朝局部 -X 侧弯的总弧度。
 * 两个弧度都按真实尺寸算，不受非均匀缩放影响（早先是在单位空间里弯，偏移量落在「厚」这一维上被压掉九成，叶片全是直的）。
 */
function huskGeo(curl, arc, fold, base, wid, len, thick, a0 = 0, a1 = TAU, seg = 10, rings = 10) {
  return cachedGeo('husk|' + [curl, arc, fold, base, wid, len, thick, a0, a1, seg, rings].join('|'), () => {
    const pos = [], idx = [], n = a1 - a0 >= TAU - 1e-6 ? seg : seg + 1;
    let cx = 0, cy = 0, cz = 0; // 叶脉上的一点（实际尺寸）
    for (let j = 0; j <= rings; j++) {
      const s = j / rings;
      const w = s < 0.35 ? base + (1 - base) * Math.sin(s / 0.35 * H) : Math.pow(Math.max(0, Math.cos((s - 0.35) / 0.65 * H)), 0.85);
      const tz = 1 - 0.7 * s; // 根部厚、叶尖薄
      const ph = arc * s, th = curl * s, cp = Math.cos(ph), sp = Math.sin(ph), ct = Math.cos(th), st = Math.sin(th);
      for (let i = 0; i < n; i++) {
        const a = a0 + (a1 - a0) * i / seg, c = Math.cos(a), d = Math.sin(a);
        const px = 0.5 * w * c, pz = 0.5 * tz * d + fold * px * px; // 截面内：叶宽方向、叶厚方向
        // 叶宽方向 W = (cp, sp, 0)，叶面内侧 N = (sp·st, -cp·st, ct)
        pos.push((cx + px * wid * cp + pz * thick * sp * st) / wid, (cy + px * wid * sp - pz * thick * cp * st) / len, (cz + pz * thick * ct) / thick);
      }
      // 沿叶脉走到下一圈：取中点处的切向 T = (-sp·ct, cp·ct, st) 积分，叶长保持不变
      const sm = s + 0.5 / rings, pm = arc * sm, tm = curl * sm;
      cx -= Math.sin(pm) * Math.cos(tm) * len / rings; cy += Math.cos(pm) * Math.cos(tm) * len / rings; cz += Math.sin(tm) * len / rings;
    }
    for (let j = 0; j < rings; j++) for (let i = 0; i < seg; i++) {
      const a = j * n + i, b = j * n + (i + 1) % n, c = a + n, d = b + n;
      idx.push(a, c, b, b, c, d);
    }
    const o = pos.length / 3; // 根部封口
    pos.push(0, 0, 0);
    for (let i = 0; i < seg; i++) idx.push(o, i, (i + 1) % n);
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  });
}

/**
 * 放一片苞叶：根部在 (x,y,z)，朝向 quat（局部 Y = 叶长，局部 Z = 叶面内侧）。
 * wid / len / thick 是实际尺寸；curl 是朝内侧弯垂的弧度；arc 是叶片在自己平面里弯垂的弧度（朝向用 arcToward 取）；
 * wrap 是两侧叶缘向内折起的深度；base 是根部宽度占比。
 * cols 传一个颜色 = 整片单色；传 [中, 浅, 深] = 叶面分成深浅相间的五条纵带。seg / rings：单色叶片的截面 / 长度细分（小叶片可以调低）
 */
function huskAt(p, cols, x, y, z, quat, wid, len, thick, curl, wrap, base = 0.35, arc = 0, seg = 10, rings = 10) {
  const fold = Math.round(4 * wrap / thick * 100) / 100;
  const put = (geo, color) => p.q(geo, color, x, y, z, quat, wid, len, thick);
  if (!Array.isArray(cols)) return put(huskGeo(curl, arc, fold, base, wid, len, thick, 0, TAU, seg, rings), cols);
  for (let k = 0; k < 5; k++) put(huskGeo(curl, arc, fold, base, wid, len, thick, PI + k * PI / 5, PI + (k + 1) * PI / 5, 2, rings), k === 2 ? cols[1] : (k === 1 || k === 3) ? cols[0] : cols[2]);
  return put(huskGeo(curl, arc, fold, base, wid, len, thick, 0, PI, 5, rings), cols[2]);
}
/** 叶片在自己的平面里朝世界方向 (dx,dy,dz) 弯垂时 arc 的取值（arc 为正朝局部 -X 侧弯） */
const arcToward = (quat, dx, dy, dz, a) => (_f.set(1, 0, 0).applyQuaternion(quat).dot(_d.set(dx, dy, dz)) > 0 ? -a : a);
/** 同 huskAt，叶长方向用 leafQuat(dx,dy,dz)：叶面内侧朝下 */
function husk(p, cols, x, y, z, dx, dy, dz, wid, len, thick, curl, wrap, base = 0.35) {
  return huskAt(p, cols, x, y, z, leafQuat(dx, dy, dz), wid, len, thick, curl, wrap, base);
}

const BARREL_A = [0xf7c531, 0xf2b322, 0xf7c531, 0xe9a51c], BARREL_B = [0xfbe9a6, 0xf7c531, 0xfbe9a6, 0xf2b322]; // 枪管：相邻两根深浅相间，转起来看得出在转
const QZ = new THREE.Quaternion().setFromUnitVectors(UP, new THREE.Vector3(0, 0, 1)); // 把「沿 Y 的玉米棒」转到「沿 +Z」

/**
 * 玉米加特林：6 根小玉米棒绕枪轴旋转（低面数玉米粒），后面是茎绿色的机匣，机匣尾部向后张开一圈苞叶，
 * 细茎从苞叶中间伸进去握着枪。枪轴沿手臂部件的 +Z（瞄准时手臂整体跟着俯仰）。握点在 (x,y,z)。
 * 返回 { barrel: 枪管组的 group（绕 Z 旋转）, muzzle: 枪口到握点的距离 }
 */
function cornGun(r, arm, x, y, z, seed, g1, g3, stem, stemD) {
  // 机匣 + 尾罩 + 箍
  along(arm, 0.132, 0.122, 0.2, stem, x, y, z + 0.04, 0, 0, 1, 12);
  along(arm, 0.14, 0.14, 0.035, stemD, x, y, z + 0.115, 0, 0, 1, 12);
  ball(arm, 0.122, stemD, x, y, z - 0.06, 1, 1, 0.5, 10);
  // 苞叶托：四片，根部贴着机匣尾部，向后向外张开，叶尖再往外翘
  for (let i = 0; i < 4; i++) {
    const a = i / 4 * TAU + PI / 4, ox = Math.sin(a), oy = Math.cos(a);
    _by.set(ox * 0.62, oy * 0.62, -0.78).normalize(); // 叶长：向后、向外
    _bz.set(-ox, -oy, 0).addScaledVector(_by, ox * _by.x + oy * _by.y).normalize(); // 叶面内侧：朝向枪轴
    _bx.crossVectors(_by, _bz);
    huskAt(arm, i % 2 ? g1 : g3, x + ox * 0.1, y + oy * 0.1, z - 0.03, _q.setFromRotationMatrix(_m.makeBasis(_bx, _by, _bz)), 0.2, 0.3, 0.035, -0.45, 0.03, 0.45, 0, 6, 6);
  }
  // 枪管组：单独一个部件，开火时绕枪轴旋转
  const BASE = 0.15, LEN = 0.36, RR = 0.084;
  const B = r.part(arm.group, x, y, z + BASE);
  along(B, 0.126, 0.126, 0.03, stemD, 0, 0, 0.005, 0, 0, 1, 12);
  along(B, 0.02, 0.02, LEN, 0xc8891a, 0, 0, LEN / 2 + 0.01, 0, 0, 1, 6);
  for (let i = 0; i < 6; i++) {
    const a = i / 6 * TAU;
    cob(B, Math.sin(a) * RR, Math.cos(a) * RR, 0.02, QZ, LEN, 0.046, 4, seed + i * 7, null, { lo: true, pal: i % 2 ? BARREL_A : BARREL_B });
  }
  B.torus(RR, 0.015, stemD, 0, 0, LEN * 0.66, 0, 0, 0, TAU);
  B.torus(0.132, 0.011, stemD, 0, 0, LEN * 0.86 + 0.02, 0, 0, 0, TAU); // 枪口前面的箍：把六根小玉米收在一起
  return { barrel: B.group, muzzle: BASE + 0.02 + LEN + 0.02 };
}

/** 玉米投手：玉米棒身体（上半截是玉米粒，正面留一块光滑的脸），胸前挂一片大苞叶，肩披苞叶，双手各握一把玉米加特林，细茎腿配苞叶大脚 */
function buildCorn() {
  const r = new Rig();
  const face = 0xf9cf3f, lid = 0xeaa91f, brow = 0xd99a1a, dark = 0x3a2410, white = 0xfffbe8, black = 0x1a1a1a, silk = 0xf2d98b, silkD = 0xdcae52;
  const g1 = 0x7fbf3a, g2 = 0xa9de55, g3 = 0x4f8f28, stem = 0x4a8a2c, stemD = 0x3a7224;
  const L = 1.3, R = 0.24;
  r.hipsY = 0.56;
  r.hips = r.part(r.pivot, 0, r.hipsY, 0);
  r.hips.sph(0.1, stem, 0, -0.01, 0, 1.2, 0.8, 1.2);
  // 腿：细茎（上半截两圈茎节）+ 脚踝的苞叶套 + 贴地的大苞叶脚（外八字：叶尖朝外前方，迈步时不会扎进地里）
  for (const [leg, sx] of [[r.legL = r.part(r.hips.group, -0.1, 0, 0), -1], [r.legR = r.part(r.hips.group, 0.1, 0, 0), 1]]) {
    along(leg, 0.03, 0.042, 0.48, stemD, 0, -0.235, 0, 0, -1, 0, 6);
    // 茎节：茎上鼓出来的一圈，颜色比茎浅
    leg.torus(0.04, 0.011, stem, 0, -0.11, 0, H, 0, 0);
    leg.torus(0.036, 0.01, stem, 0, -0.235, 0, H, 0, 0);
    // 脚踝苞叶套：三片小叶从胫骨中段包住脚踝，叶尖略微向外张开
    husk(leg, g1, sx * 0.012, -0.3, 0.012, sx * 0.3, -0.93, 0.3, 0.1, 0.2, 0.03, -0.3, 0.03, 0.5);
    husk(leg, g3, sx * 0.012, -0.31, -0.012, sx * 0.3, -0.93, -0.3, 0.1, 0.19, 0.03, -0.3, 0.03, 0.5);
    husk(leg, g3, -sx * 0.012, -0.305, 0, -sx * 0.25, -0.95, 0, 0.09, 0.18, 0.03, -0.25, 0.03, 0.5);
    husk(leg, [g1, g2, g3], 0, -0.47, -0.06, sx * 0.9, -0.42, 0.55, 0.28, 0.48, 0.045, -0.55, 0.03, 0.3);
    husk(leg, g3, 0, -0.46, -0.02, sx * 0.75, -0.55, -0.5, 0.2, 0.26, 0.04, -0.4, 0.02, 0.4);
  }
  // 腰茎（中间一圈茎节）
  r.torso = r.part(r.hips.group, 0, 0, 0);
  r.torso.cyl(0.075, 0.095, 0.24, stem, 0, 0.09, 0, 0, 0, 0, 8);
  r.torso.torus(0.086, 0.012, stemD, 0, 0.07, 0, H, 0, 0);
  r.head = r.part(r.torso.group, 0, 0.15, 0);
  const h = r.head;
  // 玉米棒：正面中段不长粒，留给脸
  const skipFace = (a, y, rr) => Math.cos(a) > 0 && (Math.sin(a) * rr / 0.22) ** 2 + ((y - 0.845) / 0.225) ** 2 < 1;
  cob(h, 0, 0, 0, new THREE.Quaternion(), L, R, 16, 7, skipFace);
  // 脸：光滑的脸盘 + 半睁的眼皮、粗眉、咬紧的牙。
  // 脸盘不是一块鼓出来的椭球，而是贴着玉米粒层外表面的一层「皮」：比留空的范围大一圈，中间微微鼓起，
  // 最外一圈往里收到周围玉米粒的下面，所以脸和玉米粒之间不会露出橙色的棒芯
  const FACE_AX = 0.255, FACE_AY = 0.245, FACE_YC = 0.8575;
  /** 玉米粒层的外表面半径（y 为棒身高度） */
  const faceR = (y) => { const rr = cobF(y / L) * R, d = 0.02 + rr * 0.2; return rr * 0.93 + d * 0.8; };
  /** 脸盘比玉米粒层高出多少：中间鼓起 8 毫米，最外一圈压到玉米粒下面 3 厘米 */
  const faceLift = (x, y) => { const q = Math.hypot(x / FACE_AX, (y - FACE_YC) / FACE_AY); return q < 0.88 ? 0.008 * (1 - q * q) : 0.0018 - 0.032 * smooth((q - 0.88) / 0.12); };
  const faceZ = (x, y) => { const r = Math.max(faceR(y) + faceLift(x, y), Math.abs(x) * 1.03); return Math.sqrt(r * r - x * x); };
  h.q(cachedGeo('cornFace', () => {
    const K = 16, M = 48, pos = [], idx = [];
    for (let k = 0; k <= K; k++) for (let m = 0; m < M; m++) {
      const a = m / M * TAU, x = Math.cos(a) * k / K * FACE_AX, y = FACE_YC + Math.sin(a) * k / K * FACE_AY;
      pos.push(x, y, faceZ(x, y));
    }
    for (let k = 0; k < K; k++) for (let m = 0; m < M; m++) {
      const a = k * M + m, b = k * M + (m + 1) % M, c = a + M, d = b + M;
      idx.push(a, c, b, b, c, d);
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
    g.setIndex(idx);
    g.computeVertexNormals();
    return g;
  }), face, 0, 0, 0, _q.identity());
  /** 脸盘表面上的一点（沿法线外推 d）；q 是该处的表面朝向（局部 Z = 法线，局部 X = 水平切线） */
  const onFace = (x, y, d = 0) => {
    const z = faceZ(x, y), e = 0.004;
    const nx = -(faceZ(x + e, y) - faceZ(x - e, y)) / (2 * e), ny = -(faceZ(x, y + e) - faceZ(x, y - e)) / (2 * e), l = Math.hypot(nx, ny, 1);
    return { x: x + nx / l * d, y: y + ny / l * d, z: z + d / l, q: new THREE.Quaternion().setFromEuler(new THREE.Euler(-Math.asin(clamp(ny / l, -1, 1)), Math.atan2(nx, 1), 0, 'YXZ')) };
  };
  /** 在基准点 c（朝向 q）的局部坐标 (lx, ly, lz) 处放一块几何体 */
  const place = (p, geo, color, c, q, lx, ly, lz, sx, sy, sz, kind) => {
    _f.set(lx, ly, lz).applyQuaternion(q);
    return p.q(geo, color, c.x + _f.x, c.y + _f.y, c.z + _f.z, q, sx, sy, sz, kind);
  };
  for (const sx of [-1, 1]) {
    const e = onFace(sx * 0.1, 0.85);
    place(h, G.sph, dark, e, e.q, 0, 0, 0.002, 0.178, 0.144, 0.03); // 眼眶的深色描边（只在眼白外沿露出一圈）
    place(h, G.sph, white, e, e.q, 0, 0, 0.008, 0.16, 0.126, 0.07); // 眼白
    place(h, G.sph, black, e, e.q, -sx * 0.01, -0.01, 0.037, 0.044, 0.05, 0.026); // 瞳孔
    place(h, G.sphTiny, 0xffffff, e, e.q, -sx * 0.01 - 0.011, 0.002, 0.047, 0.016, 0.016, 0.01, 'glow'); // 高光
    place(h, G.hemi, lid, e, _q.setFromEuler(_e.set(0.2, 0, 0)).premultiply(e.q), 0, 0.02, 0.006, 0.176, 0.12, 0.096); // 上眼皮
    // 粗眉：一片小苞叶，根部粗、往外收成尖，内低外高，顺着脸盘的弧度贴上去
    const b = onFace(sx * 0.03, 0.935, 0.012);
    _d.set(sx * Math.cos(0.34), Math.sin(0.34), 0).applyQuaternion(b.q); // 眉的方向（指向外侧、略微上扬）
    _f.set(0, 0, 1).applyQuaternion(b.q); // 脸面法线
    huskAt(h, brow, b.x, b.y, b.z, leafQuatTo(_d.x, _d.y, _d.z, -_f.x, -_f.y, -_f.z), 0.07, 0.155, 0.032, 0.65, 0.01, 0.75, 0, 6, 6);
  }
  const m = onFace(0.004, 0.715);
  const mq = new THREE.Quaternion().setFromEuler(new THREE.Euler(0, 0, 0.07)).premultiply(m.q);
  place(h, G.sph, dark, m, mq, 0, 0, -0.04, 0.215, 0.078, 0.12); // 口腔
  for (let i = 0; i < 7; i++) {
    const tx = (i - 3) * 0.027;
    for (const ty of [0.0125, -0.0125]) {
      const tz = -0.04 + 0.06 * Math.sqrt(Math.max(0, 1 - (tx / 0.1075) ** 2 - (ty / 0.039) ** 2)); // 贴着口腔表面
      place(h, rboxGeo(1, 1, 1, 0.28, 1), white, m, _q.setFromEuler(_e.set(0, Math.atan2(tx / 0.1075 ** 2, (tz + 0.04) / 0.06 ** 2), 0)).premultiply(mq), tx, ty, tz + 0.003, 0.025, 0.022, 0.016); // 圆角牙
    }
  }
  // 胸前的大苞叶：从下巴下面一直垂到腰
  husk(h, [g1, g2, g3], 0, 0.665, 0.285, 0, -1, 0.06, 0.72, 0.82, 0.05, 0.25, 0.16, 0.95);
  // 披肩的苞叶：每侧三片，从肩部向外再向下弯垂。两片叶面朝前（正面看是「拱出去再垂下来」），一片叶面朝侧（侧面看是宽叶）
  for (const sx of [-1, 1]) {
    let q = leafQuatTo(sx * 0.9, -0.1, 0.3, 0, 0.1, -1);
    huskAt(h, [g1, g2, g3], sx * 0.2, 0.63, 0.06, q, 0.26, 0.8, 0.04, 0.25, 0.05, 0.35, arcToward(q, 0, -1, 0, 1.4));
    q = leafQuatTo(sx * 0.85, -0.15, -0.4, 0, 0.1, 1);
    huskAt(h, [g1, g2, g3], sx * 0.2, 0.6, -0.06, q, 0.26, 0.72, 0.04, 0.2, 0.05, 0.35, arcToward(q, 0, -1, 0, 1.3));
    q = leafQuatTo(sx * 0.6, -0.1, -0.8, sx * 0.8, 0.1, 0.6);
    huskAt(h, g3, sx * 0.17, 0.62, -0.1, q, 0.22, 0.62, 0.035, 0, 0.04, 0.35, arcToward(q, 0, -1, 0, 1.2));
  }
  // 头顶的一撮苞叶（向上再向外拱开）+ 一小截茎
  for (let i = 0; i < 5; i++) {
    const a = i / 5 * TAU + 0.3, s = Math.sin(a), c = Math.cos(a);
    const k = i % 2 ? 0.5 : -0.5; // 相邻两片左右各拧一点，从哪个方向看都有叶片正面朝外
    huskAt(h, i % 2 ? g1 : g3, s * 0.04, 1.2, c * 0.04, leafQuatTo(s * 0.5, 0.95, c * 0.5, -0.6 * s + k * c, -0.5, -0.6 * c - k * s), 0.19, 0.3, 0.03, -0.9, 0.03, 0.3);
  }
  h.cyl(0.02, 0.032, 0.1, stem, 0, 1.27, 0, 0, 0, 0, 5);
  // 玉米须：棒顶冒出来的一撮细丝，长短不一，先向上再向外卷垂下来（固定种子，每次构建都一样）
  let sd = 20260;
  const rnd = () => { sd = (Math.imul(sd, 1664525) + 1013904223) >>> 0; return sd / 4294967296; };
  for (let i = 0; i < 13; i++) {
    const a = i / 13 * TAU + rnd() * 0.5, s = Math.sin(a), c = Math.cos(a), len = 0.024 + rnd() * 0.01, turn = 0.2 + rnd() * 0.14, lean = 0.05 + rnd() * 0.2;
    let px = s * 0.014, py = 1.3, pz = c * 0.014;
    for (let k = 0; k < 7; k++) {
      const t = lean + k * turn, dx = s * Math.sin(t), dy = Math.cos(t), dz = c * Math.sin(t);
      along(h, 0.008 - k * 0.0007, 0.0087 - k * 0.0007, len, i % 2 ? silk : silkD, px + dx * len / 2, py + dy * len / 2, pz + dz * len / 2, dx, dy, dz, 4);
      px += dx * len; py += dy * len; pz += dz * len;
    }
  }
  // 棒底的苞叶
  for (let i = 0; i < 4; i++) {
    const a = i / 4 * TAU + PI / 4, s = Math.sin(a), c = Math.cos(a);
    husk(h, i % 2 ? g1 : g3, s * 0.15, 0.16, c * 0.15, s, -0.8, c, 0.32, 0.42, 0.04, 0.8, 0.05, 0.4);
  }
  // 手臂：细茎从肩叶下面伸出来，双手各握一把玉米加特林（两把枪左右对称，枪口朝前）
  r.armL = r.part(h.group, -0.22, 0.56, 0.02);
  r.armR = r.part(h.group, 0.22, 0.56, 0.02);
  const armZ = r.armL.group.position.z, barrels = [];
  for (const [arm, sx, seed] of [[r.armL, -1, 23], [r.armR, 1, 11]]) {
    const ex = sx * 0.2, ey = -0.3, ez = 0.08, hx = sx * 0.3, hy = -0.44, hz = 0.4;
    for (const [x0, y0, z0, x1, y1, z1, r0, r1] of [[0, 0, 0, ex, ey, ez, 0.036, 0.03], [ex, ey, ez, hx, hy, hz, 0.03, 0.026]]) {
      const dx = x1 - x0, dy = y1 - y0, dz = z1 - z0;
      along(arm, r1, r0, Math.hypot(dx, dy, dz), stemD, (x0 + x1) / 2, (y0 + y1) / 2, (z0 + z1) / 2, dx, dy, dz, 6);
    }
    ball(arm, 0.034, stemD, ex, ey, ez, 1, 1, 1, 8);
    const gun = cornGun(r, arm, hx, hy, hz, seed, g1, g3, stem, stemD);
    barrels.push(gun.barrel);
    // 枪口：右枪是主枪口（r.muzzle），左枪是第二枪口（r.muzzle2），都挂在手臂上跟着俯仰
    const mz = sx > 0 ? r.muzzle : (r.muzzle2 = new THREE.Object3D());
    mz.position.set(hx, hy, hz + gun.muzzle);
    arm.group.add(mz);
  }
  // 枪管组：转速跟着预热程度走（满速约每秒 4 圈），蓄力时再快转一截；左臂跟着右臂一起后坐。
  // 加农炮蓄力：身体后仰、下蹲，双手把枪往回收；出膛瞬间整个人被后坐力掀得后仰、双枪被带起来（见 BLAST_*）。
  // 手臂反向补偿蓄力时身体的倾斜，枪口始终对着准星方向
  r.extra = (dt) => {
    const wk = r.windK, a = (r.spin * 26 + wk * 34) * dt;
    barrels[0].rotation.z -= a;
    barrels[1].rotation.z += a;
    // 后坐时枪身再往怀里收一截（抬枪的角度在基类里加）
    const comp = wk * (WIND_LEAN + WIND_HEAD), pz = armZ - wk * WIND_PULL - Math.max(0, r.blast) * BLAST_PULL;
    r.armL.group.rotation.x += comp - r.recoil * 0.22;
    r.armR.group.rotation.x += comp;
    r.armL.group.position.z = r.armR.group.position.z = pz;
  };
  r.top = 2.1;
  // armPitch = 1 - headPitch：头转 0.3、手臂再转 0.7，枪口正好对准俯仰方向
  Object.assign(r.style, { legSwing: 0.3, bob: 0.035, cadence: 1.5, lean: 0.04, sway: 0.05, aimArmL: true, aimLk: 0.63, swingArmL: 0, headPitch: 0.3, armPitch: 0.7 }); // aimLk = 0.9 × armPitch：左臂跟随俯仰的比例，与合并前一致
  return r;
}


const BUILDERS = {
  puff: buildPea, spike: buildCactus, lumen: buildSun, shell: buildCitron,
  office: buildSoldier, chef: buildPirate, fire: buildBuilder, wrestler: buildFootball, boss: buildBoss, imp: buildImp,
  corn: buildCorn, // 玉米投手：双持玉米加特林
};

const cache = new Map();
export function buildRig(id, scale = 1) {
  const r = (BUILDERS[id] || buildPea)();
  r.id = id;
  if (scale !== 1) { r.root.scale.setScalar(scale); r.top *= scale; } // 模型整体放大（香橼）：头顶光照遮罩的高度跟着放大
  r.finalize();
  return r;
}

/**
 * 火药桶的木纹材质：与角色同一套边缘光，贴上木纹贴图与它的法线图；贴图没加载出来时退回纯色。
 * 顶点色 × 贴图 = 目标色（见 kegTint）。整个游戏共用一份，桶销毁时只释放几何体。
 */
let _kegWood = null;
function kegWoodMat() {
  if (!_kegWood) {
    const m = wrapMaterial(charMaterial(null, { map: TEX.wood || null, normalMap: NRM.wood || null, roughness: 0.8 }));
    if (m.normalMap) m.normalScale.set(0.7, 0.7);
    _kegWood = m;
  }
  return _kegWood;
}
/** 把目标色校正到木纹贴图的平均色（与 world.js 的 tintOf 相同），k 是每块木板的深浅系数 */
function kegTint(hex, k = 1) {
  const c = new THREE.Color(hex), a = AVG.wood;
  return a ? new THREE.Color(c.r / a.r * k, c.g / a.g * k, c.b / a.b * k) : c.multiplyScalar(k);
}
/** 火药桶的轮廓：半径随高度鼓出（高 1.5 米，桶肚半径 0.62，两端 0.42）；返回 [半径, 斜率 dr/dy] */
function kegProfile(y) {
  const t = (y - 0.75) / 0.75;
  return [0.62 - 0.2 * t * t, -0.4 * t / 0.75];
}
/**
 * 一条桶板（木条）：沿轮廓分 K 段，横向是一个平面——每条板一个平面，板与板之间留一道细缝，露出里面的深色桶芯。
 * 顶端再带两片：板顶（外缘到内缘）与内侧壁（往下到桶盖），合起来就是桶口那一圈。
 * uv：横向取木纹贴图里随机一条（6 条等宽木板之一，避开板缝），纵向沿木条长度——木纹顺着木条走。
 */
function staveGeo(K, y0, y1, a0, a1, rIn, yHead, tile) {
  const strip = Math.floor(Math.random() * 6), v0 = Math.random(), flip = Math.random() < 0.5;
  const u0 = (strip + 0.04) / 6, uw = 0.92 / 6, ua = flip ? u0 + uw : u0, ub = flip ? u0 : u0 + uw;
  const ac = (a0 + a1) / 2, sa = Math.sin(ac), ca = Math.cos(ac);
  const pos = [], nor = [], uv = [];
  const put = (a, y, r, n, u, v) => { pos.push(r * Math.sin(a), y, r * Math.cos(a)); nor.push(n[0], n[1], n[2]); uv.push(u, v); };
  const outN = (s) => { const l = 1 / Math.hypot(s, 1); return [sa * l, -s * l, ca * l]; }; // 外法线：径向 + 轮廓斜率
  for (let j = 0; j < K; j++) {
    const ya = y0 + (y1 - y0) * j / K, yb = y0 + (y1 - y0) * (j + 1) / K;
    const [ra, sl] = kegProfile(ya), [rb, sh] = kegProfile(yb), na = outN(sl), nb = outN(sh);
    const va = v0 + (ya - y0) / tile, vb = v0 + (yb - y0) / tile;
    put(a0, ya, ra, na, ua, va); put(a1, ya, ra, na, ub, va); put(a1, yb, rb, nb, ub, vb);
    put(a0, ya, ra, na, ua, va); put(a1, yb, rb, nb, ub, vb); put(a0, yb, rb, nb, ua, vb);
  }
  const [rt] = kegProfile(y1), UP = [0, 1, 0], IN = [-sa, 0, -ca], v1 = v0 + (y1 - yHead) / tile, vt = v0 + (rt - rIn) / tile;
  put(a0, y1, rIn, UP, ua, v0); put(a0, y1, rt, UP, ua, vt); put(a1, y1, rt, UP, ub, vt); // 板顶
  put(a0, y1, rIn, UP, ua, v0); put(a1, y1, rt, UP, ub, vt); put(a1, y1, rIn, UP, ub, v0);
  put(a0, yHead, rIn, IN, ua, v0); put(a0, y1, rIn, IN, ua, v1); put(a1, y1, rIn, IN, ub, v1); // 内侧壁
  put(a0, yHead, rIn, IN, ua, v0); put(a1, y1, rIn, IN, ub, v1); put(a1, yHead, rIn, IN, ub, v0);
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(nor, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  return g;
}
const _qi = new THREE.Quaternion();
/**
 * 火药引信：一根越烧越短的麻绳 + 绳头烧焦的一段、发红的燃烧带和一点白热的芯。k 是剩余比例（1 → 0），烧完就该炸了。
 * 挂到 parent 上之后：parent.userData.setFuse(k, t) 更新长度与火头闪烁；parent.userData.tip 是绳头在 parent 局部坐标里的位置，
 * tipDir 是绳子从根部指向绳头的方向；火星 / 火苗 / 烟由 fx.fuse(mesh, k, dt) 统一喷（它会调用 setFuse）。
 */
export function addFuse(parent, o) {
  const L = o.len;
  const root = new THREE.Group();
  root.position.set(o.x, o.y, o.z);
  root.rotation.set(o.rx || 0, 0, o.rz || 0);
  parent.add(root);
  const dir = new THREE.Vector3(0, 1, 0).applyEuler(root.rotation);
  const cord = new Part(root), char = new Part(root), ember = new Part(root);
  cord.cyl(0.03, 0.03, L, o.color || 0xd8c9a0, 0, L / 2, 0, 0, 0, 0, 6);
  cord.build(MAT.lit);
  // 烧焦的一段：紧挨着燃烧带往下 11 厘米，颜色从烤黄到焦黑（比绳子略粗，盖住原色）；绳子快烧完时跟着压扁，不会戳进炸弹里
  const CHAR = 0.11;
  char.cyl(0.033, 0.033, 0.045, 0x7a5a36, 0, -0.0875, 0, 0, 0, 0, 6);
  char.cyl(0.034, 0.034, 0.04, 0x3a2618, 0, -0.045, 0, 0, 0, 0, 6);
  char.cyl(0.035, 0.034, 0.025, 0x1c1410, 0, -0.0125, 0, 0, 0, 0, 6);
  char.build(MAT.lit);
  // 绳头：一圈发红的燃烧带 + 一点白热的芯（比原来那个大球小得多）+ 还没掉下去的一小截黑灰
  ember.cyl(0.037, 0.036, 0.03, 0xff4a10, 0, 0, 0, 0, 0, 0, 6, 'glow');
  ember.sph(0.032, 0xfff2b8, 0, 0.014, 0, 1, 1.25, 1, 'glow');
  ember.cyl(0.012, 0.02, 0.05, 0x1a1512, 0.01, 0.045, 0, 0.5, 0, 0.35, 5);
  ember.build(MAT.lit);
  const tip = new THREE.Vector3();
  parent.userData.tip = tip;
  parent.userData.tipDir = dir.clone();
  parent.userData.setFuse = (k, t = 0) => {
    const kk = clamp(k, 0, 1), rem = L * kk;
    cord.group.scale.y = Math.max(0.03, kk);
    char.group.position.y = rem;
    char.group.scale.y = clamp(rem / CHAR, 0.02, 1);
    ember.group.position.y = rem;
    // 火头一闪一闪：芯的大小每帧都在变
    const n = Math.abs(Math.sin(t * 47) * Math.sin(t * 31 + 1.3));
    ember.group.scale.set(0.9 + 0.22 * n, 0.7 + 0.7 * n, 0.9 + 0.22 * n);
    ember.group.visible = char.group.visible = kk > 0.02;
    tip.set(o.x, o.y, o.z).addScaledVector(dir, rem);
  };
  parent.userData.setFuse(1);
}

// 能量屏障的着色器：一圈发光的边框 = 一条亮的核心线 + 向内外衰减的光晕；光晕的宽窄绕一圈起伏，
// 板面只保留这一圈（外缘以外全部裁掉），中间只留极淡的一层底色
const SHIELD_VS = `
varying vec2 vUv; varying vec3 vN; varying vec3 vV;
void main() {
  vUv = uv;
  vec4 mv = modelViewMatrix * vec4( position, 1.0 );
  vN = normalMatrix * normal;
  vV = - mv.xyz;
  gl_Position = projectionMatrix * mv;
}`;
const SHIELD_FS = `
uniform float uK, uFlash, uTime, uChamfer;
uniform vec2 uSize, uHalf, uCenter;
varying vec2 vUv; varying vec3 vN; varying vec3 vV;
void main() {
  vec2 p = ( vUv - uCenter ) * uSize, q = abs( p );
  // 到切角矩形边框的距离：边框以内为负
  float d = max( max( q.x - uHalf.x, q.y - uHalf.y ), ( q.x + q.y - uHalf.x - uHalf.y + uChamfer ) * 0.70710678 );
  float aa = max( fwidth( d ), 1e-5 );
  // 能量沿边框流动：光晕的宽窄绕一圈起伏，内外缘因此都是不规则的一圈
  float ang = atan( p.y, p.x );
  float wob = 0.45 * sin( ang * 3.0 + uTime * 0.9 ) + 0.35 * sin( ang * 5.0 - uTime * 1.3 + 1.7 ) + 0.2 * sin( ang * 11.0 + uTime * 2.1 + 0.6 );
  float L = 0.19 + 0.09 * wob; // 外侧光晕的宽度（米）
  if ( d >= L ) discard; // 板面只留发光的一圈，外缘以外全部裁掉
  float w = max( 0.028, aa * 1.7 ); // 核心线至少 1.7 像素宽，远处不会断
  float core = 1.0 - smoothstep( w - aa, w + aa, abs( d ) );
  float s = max( - d, 0.0 ), o = max( d, 0.0 );
  // 光晕到各自的边缘正好衰减到 0：中间离边框稍远的地方完全没有东西
  float Li = 0.34 * ( 1.0 + 0.3 * wob + 0.25 * uFlash ); // 内侧光晕的宽度（米）：受击时略微撑开
  float haloIn = d < 0.0 ? 0.8 * pow( max( 1.0 - s / Li, 0.0 ), 2.4 ) : 0.0; // 只在边框以内
  float haloOut = d >= 0.0 ? 0.7 * pow( 1.0 - o / L, 2.4 ) : 0.0; // 只在边框以外
  // 耐久越低越偏红、越暗，快碎时闪烁
  vec3 tint = mix( vec3( 1.0, 0.17, 0.06 ), vec3( 1.0, 0.58, 0.16 ), smoothstep( 0.0, 0.55, uK ) );
  float low = 1.0 - smoothstep( 0.0, 0.3, uK );
  float flick = 1.0 - low * 0.45 * step( 0.5, fract( uTime * 6.0 ) );
  float gain = ( 0.55 + 0.45 * uK ) * flick * ( 1.0 + 0.06 * sin( uTime * 2.7 ) );
  float flow = 0.84 + 0.16 * sin( ang * 3.0 - uTime * 2.4 );
  // 中间：极淡的一层底色，掠射角下稍微明显一点——看得出这里有一张板，但几乎不影响视线
  float fres = pow( 1.0 - abs( dot( normalize( vN ), normalize( vV ) ) ), 3.0 );
  float pane = d < 0.0 ? 1.0 : 0.0; // 只在边框以内
  float fill = pane * ( 0.08 + 0.1 * fres );
  // 受击时整圈变亮
  float flare = 1.0 + 0.6 * uFlash;
  vec3 col = tint * ( ( haloIn + haloOut ) * flow * gain * flare + fill ) + mix( tint, vec3( 1.0 ), 0.62 ) * core * ( 1.5 + 1.6 * uFlash ) * flick;
  // 预乘 alpha：核心线几乎不透明、光晕略微盖住背景，亮边在白云前也看得清；中间正面遮住背景约 12%
  float cover = min( 0.95, core * 0.9 + ( haloIn * 0.5 + haloOut * 0.2 ) * gain * flare + pane * ( 0.12 + 0.08 * fres ) );
  #ifdef TONE_MAPPING
    // 直出画质（不走后处理）：帧缓冲已经做了 sRGB 编码，混合是在非线性空间里做的，暗的光会被放大好几倍。
    // 这里直接按显示值输出，并把遮挡比例按同样的曲线折算，两种画质下看起来才一致
    gl_FragColor = vec4( col * 0.75, 1.0 - pow( 1.0 - cover, 0.4545 ) );
  #else
    gl_FragColor = vec4( col, cover );
    #include <colorspace_fragment>
  #endif
}`;

/** 护盾 / 治疗花 / 地雷等可部署物的模型 */
export function buildProp(kind) {
  const g = new THREE.Group();
  const B = new Part(g);
  if (kind === 'armShield') {
    // 香橼的能量屏障：一块向外鼓出的弧形能量板，着色器只画出四边（切角矩形）那一圈发光的边框，中间只留极淡的一层底色——
    // 亮边按「到边框的距离」画出来，不依赖贴图，远处看也是锐利的一条线；板面本身比边框大一圈，多出来的部分不显示。
    const R = 1.9, arc = 1.6, hh = 2.7, y0 = -0.25; // 板面比边框大一圈，留给外侧的光晕（底部略埋进地面）
    const geo = new THREE.CylinderGeometry(R, R, hh, 24, 1, true, -arc / 2, arc);
    geo.translate(0, hh / 2 + y0, -R);
    const plateMat = new THREE.ShaderMaterial({
      uniforms: {
        uK: { value: 1 }, uFlash: { value: 0 }, uTime: { value: 0 },
        uSize: { value: new THREE.Vector2(arc * R, hh) }, // 板面尺寸（米）
        uCenter: { value: new THREE.Vector2(0.5, (1.125 - y0) / hh) }, // 边框中心在板面 uv 里的位置
        uHalf: { value: new THREE.Vector2(1.2, 0.98) }, // 边框的半宽、半高（米）
        uChamfer: { value: 0.3 }, // 四角的切角
      },
      vertexShader: SHIELD_VS, fragmentShader: SHIELD_FS,
      transparent: true, premultipliedAlpha: true, depthWrite: false, side: THREE.DoubleSide, // 预乘 alpha：rgb 是叠加的光，a 是遮住背景的比例
    });
    const plate = new THREE.Mesh(geo, plateMat);
    plate.renderOrder = 4;
    g.add(plate);
    // 发射器的小光球：贴在举盾那只手一侧的边框上
    const ex = -1.2, ez = Math.sqrt(R * R - ex * ex) - R;
    B.sph(0.07, 0xffc060, ex, 0.8, ez, 1, 1, 1, 'glow');
    g.userData.setK = (k, flash, time) => {
      const u = plateMat.uniforms;
      u.uK.value = k; u.uFlash.value = Math.min(1, flash / 0.14); u.uTime.value = time;
      plate.scale.y = 0.82 + 0.18 * k; // 耐久越低，屏障越矮
    };
    B.build(MAT.lit);
    return g;
  } else if (kind === 'riotShield') {
    // 橄榄球运动员的铁盾：红色钢板 + 白色横条 + 观察窗 + 铆钉
    B.box(1.7, 2.0, 0.08, 0xc0392b, 0, 1.15, 0);
    B.box(1.72, 0.1, 0.1, 0x8f2a20, 0, 2.1, 0);
    B.box(1.72, 0.1, 0.1, 0x8f2a20, 0, 0.2, 0);
    B.box(1.74, 0.16, 0.1, 0xf4f1e6, 0, 1.6, 0);
    B.box(1.74, 0.16, 0.1, 0xf4f1e6, 0, 0.78, 0);
    B.box(0.6, 0.12, 0.12, 0x2a2a2e, 0, 1.95, 0);
    B.box(0.3, 0.5, 0.03, 0xf2c230, 0, 1.18, 0.045);
    for (const sx of [-1, 1]) for (const yy of [0.32, 1.98]) B.sph(0.045, 0xb0b7c0, sx * 0.75, yy, 0.045);
    B.box(0.1, 0.44, 0.1, 0x555b66, 0, 1.15, -0.1);
  } else if (kind === 'turret') {
    // 建筑工的炮台：三脚底座 + 踏板 + 前方炮盾 + 弹药箱
    B.cyl(0.85, 0.95, 0.12, 0x3a3f46, 0, 0.06, 0, 0, 0, 0, 16);
    B.cyl(0.5, 0.62, 0.32, 0xf08a24, 0, 0.28, 0, 0, 0, 0, 12);
    B.cyl(0.72, 0.72, 0.06, 0x2a2a2e, 0, 0.47, 0, 0, 0, 0, 16);
    for (let i = 0; i < 3; i++) { const a = i / 3 * TAU + PI; B.box(0.12, 0.1, 0.7, 0x555b66, Math.sin(a) * 0.78, 0.1, Math.cos(a) * 0.78, 0, a, 0); }
    B.box(1.5, 0.95, 0.08, 0xf08a24, 0, 0.98, 0.78, -0.2);
    B.box(1.52, 0.08, 0.1, 0xf2f24a, 0, 1.36, 0.7, -0.2);
    B.box(0.34, 0.14, 0.12, 0x2a2a2e, 0, 1.2, 0.75, -0.2);
    B.box(0.36, 0.3, 0.5, 0x6b7a3a, -0.62, 0.58, 0.05);
    B.cyl(0.17, 0.17, 0.32, 0xd8a23a, 0.62, 0.62, 0.05, 0, 0, H, 10);
  } else if (kind === 'drill') {
    // 建筑工的钻头：土堆 + 尖端朝下钻入地面的高速旋转钻头（绕竖直轴旋转）
    B.sph(0.78, 0x6f4526, 0, 0.0, 0, 1, 0.36, 1);
    B.sph(0.4, 0x8a5a2b, 0.42, 0.06, -0.3, 1, 0.5, 1);
    B.sph(0.34, 0x7a4d2a, -0.46, 0.05, 0.26, 1.1, 0.5, 1);
    const S = new Part(g, 0, 0.55, 0);
    S.cone(0.34, 1.3, 0xb0b7c0, 0, 0, 0, PI, 0, 0, 10); // 尖端朝下，钻尖略埋进土里
    for (let i = 0; i < 4; i++) {
      const y = 0.45 - i * 0.28, rr = 0.34 * (y + 0.65) / 1.3 + 0.01;
      S.torus(rr, 0.03, 0x555b66, 0, y, 0, H + 0.32, 0, 0); // 略微倾斜的螺旋刃，转起来能看出在旋
    }
    S.cyl(0.24, 0.24, 0.3, 0xf08a24, 0, 0.82, 0, 0, 0, 0, 10);
    S.torus(0.24, 0.035, 0x2a2a2e, 0, 0.67, 0, H);
    S.build(MAT.lit);
    g.userData.spin = (dt) => { S.group.rotation.y += dt * 24; };
    B.build(MAT.lit);
    return g;
  } else if (kind === 'barrel') {
    // 海盗船长的火药桶形态：18 条木条拼的鼓形桶身（木纹顺着木条走）+ 四道带铆钉的铁箍 + 骷髅标记 + 顶部引信（长度随倒计时缩短，见 addFuse）
    const N = 18, Y1 = 1.5, HEAD = 1.44, RIN = kegProfile(Y1)[0] - 0.05, GAP = 0.02;
    for (let i = 0; i < N; i++) {
      const ac = i / N * TAU, hw = (TAU / N - GAP) / 2;
      B.q(staveGeo(8, 0, Y1, ac - hw, ac + hw, RIN, HEAD, 1.7), kegTint(i % 3 ? 0x8f5c2c : 0x9c6834, rand(0.84, 1.1)), 0, 0, 0, _qi, 1, 1, 1, 'wood');
    }
    // 桶芯：比木条低一层，木条之间的细缝里露出的是它
    B.cyl(0.53, 0.39, 0.4, 0x1e130b, 0, 0.2, 0, 0, 0, 0, 12);
    B.cyl(0.59, 0.53, 0.35, 0x1e130b, 0, 0.575, 0, 0, 0, 0, 12);
    B.cyl(0.53, 0.59, 0.35, 0x1e130b, 0, 0.925, 0, 0, 0, 0, 12);
    B.cyl(0.41, 0.53, 0.33, 0x1e130b, 0, 1.265, 0, 0, 0, 0, 12);
    // 桶盖：陷在桶口里的圆板——木纹贴图自带的板缝正好是几块拼板；旁边一个木塞
    const head = new THREE.CylinderGeometry(RIN + 0.01, RIN + 0.01, 0.03, 18);
    head.translate(0, HEAD - 0.015, 0);
    const hu = head.attributes.uv;
    for (let i = 0; i < hu.count; i++) hu.setXY(i, hu.getX(i) * 0.62, hu.getY(i) * 0.62);
    B.q(head, kegTint(0x7a4c22), 0, 0, 0, _qi, 1, 1, 1, 'wood');
    B.cyl(0.055, 0.05, 0.05, kegTint(0x5a3718), 0.17, HEAD + 0.02, -0.13, 0, 0, 0, 8, 'wood');
    // 四道铁箍：贴着桶身的锥形箍带，上下各卷一道边，每道 6 颗铆钉
    for (const y of [0.1, 0.42, 1.08, 1.4]) {
      const hh = 0.035, rt = kegProfile(y + hh)[0] + 0.012, rb = kegProfile(y - hh)[0] + 0.012, rm = (rt + rb) / 2;
      B.q(new THREE.CylinderGeometry(rt, rb, hh * 2, 24, 1, true), 0x3a3d44, 0, y, 0, _qi, 1, 1, 1, 'metal');
      B.torus(rt, 0.011, 0x2f2f33, 0, y + hh, 0, H, 0, 0, TAU, 'metal');
      B.torus(rb, 0.011, 0x2f2f33, 0, y - hh, 0, H, 0, 0, TAU, 'metal');
      for (let k = 0; k < 6; k++) { const a = (k + 0.5) / 6 * TAU; B.q(G.sphLo, 0x8a9099, Math.sin(a) * rm, y, Math.cos(a) * rm, _qi, 0.042, 0.042, 0.042, 'metal'); }
    }
    // 桶肚上的危险光环 + 骷髅标记（朝 +Z）
    B.torus(0.632, 0.028, 0xff4a2a, 0, 0.75, 0, H, 0, 0, TAU, 'glow');
    B.sph(0.2, 0xf4f1e6, 0, 0.98, 0.545, 1, 1.1, 0.4);
    for (const sx of [-1, 1]) B.sph(0.05, 0x1a1a1a, sx * 0.075, 1.0, 0.62, 1, 1.25, 0.5);
    B.box(0.36, 0.055, 0.03, 0xf4f1e6, 0, 0.66, 0.612, 0, 0, 0.78);
    B.box(0.36, 0.055, 0.03, 0xf4f1e6, 0, 0.66, 0.612, 0, 0, -0.78);
    addFuse(g, { x: 0.03, y: HEAD + 0.015, z: 0, len: 0.62, rx: 0.3, rz: -0.25 });
    B.build(MAT.lit, MAT.glow, MAT.metal, kegWoodMat());
    return g;
  } else if (kind === 'drone') {
    // 海盗船长的无人机：四轴飞行器 + 木质护板 + 机身炮管 + 红色独眼
    B.sph(0.26, 0x3a3f46, 0, 0, 0, 1, 0.55, 1.25);
    B.box(0.34, 0.09, 0.5, 0x7a5230, 0, -0.11, 0);
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      B.box(0.06, 0.04, 0.66, 0x555b66, sx * 0.24, 0.02, sz * 0.3, 0, sx * sz * 0.66, 0);
      B.cyl(0.05, 0.05, 0.12, 0x2a2a2e, sx * 0.44, 0.06, sz * 0.52, 0, 0, 0, 8);
      B.torus(0.2, 0.018, 0x9aa3ad, sx * 0.44, 0.1, sz * 0.52, H);
    }
    B.cyl(0.045, 0.06, 0.42, 0x2a2a2e, 0, -0.17, 0.26, H, 0, 0, 8);
    B.sph(0.07, 0xff3a2a, 0, 0.02, 0.3, 1, 1, 1, 'glow');
    // 四副桨叶各自原地旋转
    const rotors = [];
    for (const sx of [-1, 1]) for (const sz of [-1, 1]) {
      const S = new Part(g, sx * 0.44, 0.13, sz * 0.52);
      S.box(0.36, 0.012, 0.05, 0xdfe6ee, 0, 0, 0);
      S.box(0.05, 0.012, 0.36, 0xdfe6ee, 0, 0, 0);
      S.build(MAT.lit);
      rotors.push(S.group);
    }
    g.userData.spin = (dt) => { for (const r of rotors) r.rotation.y += dt * 45; };
    B.build(MAT.lit);
    return g;
  } else if (kind === 'onion') {
    // 仙人掌的洋葱飞行器：一颗紫红大洋葱——顶部三片绿叶像旋翼一样旋转，底部垂着一撮根须（无人驾驶，没有脸）
    const S = new Part(g); // 洋葱本体，整体压扁一点
    S.group.scale.set(1, 0.9, 1);
    const R = 1.25, SKIN = 0x8f2d4c, LINE = 0xb04a6c;
    S.sph(R, SKIN, 0, 0, 0);
    for (let i = 0; i < 8; i++) S.torus(R, 0.022, LINE, 0, 0, 0, 0, i / 8 * PI, 0); // 竖向的表皮纹路
    S.sph(0.74, SKIN, 0, 0.86, 0); // 肩部
    S.cone(0.34, 0.7, SKIN, 0, 1.72, 0, 0, 0, 0, 12); // 收尖的葱颈
    S.cyl(0.06, 0.1, 0.42, 0x5b2a3a, 0, 2.2, 0, 0, 0, 0, 8); // 茎
    // 翘起的干表皮：几片边缘不规则的薄皮，略微掀起
    for (let i = 0; i < 7; i++) {
      const a = i * 2.39996 + 0.4, lat = -0.35 + (i % 4) * 0.28, cl = Math.cos(lat);
      _d.set(Math.sin(a) * cl, Math.sin(lat) + 0.12, Math.cos(a) * cl).normalize();
      _q.setFromUnitVectors(UP, _d);
      S.q(G.lump[i % 3], i % 2 ? 0xdba79c : 0xc98a8f, Math.sin(a) * cl * R, Math.sin(lat) * R, Math.cos(a) * cl * R, _q, 0.95 - (i % 3) * 0.14, 0.05, 0.8 - (i % 2) * 0.18);
    }
    // 底部根须：每根都是根粗尖细的锥体，向外撇着往下垂
    S.cyl(0.3, 0.18, 0.1, 0xb89a6a, 0, -R + 0.03, 0, 0, 0, 0, 10);
    for (let i = 0; i < 16; i++) {
      const a = i / 16 * TAU + (i % 2) * 0.2, r0 = 0.08 + (i % 4) * 0.1, len = 0.75 + (i % 5) * 0.13, out = 0.35 + (i % 3) * 0.22;
      const y0 = -Math.sqrt(R * R - r0 * r0) + 0.04;
      _d.set(Math.sin(a) * out, -1, Math.cos(a) * out).normalize();
      _q.setFromUnitVectors(UP, _d);
      S.q(G.cone6, i % 2 ? 0xdcc8a0 : 0xc9b184, Math.sin(a) * r0 + _d.x * len * 0.5, y0 + _d.y * len * 0.5, Math.cos(a) * r0 + _d.z * len * 0.5, _q, 0.1, len, 0.1);
    }
    S.build(MAT.lit);
    // 顶部三片大绿叶：绕竖轴旋转
    const Rotor = new Part(g, 0, 2.15, 0);
    for (let i = 0; i < 3; i++) {
      const a = i / 3 * TAU;
      _d.set(Math.sin(a), 0.2, Math.cos(a)).normalize();
      Rotor.q(G.sph, i % 2 ? 0x5aa83a : 0x6fbf45, _d.x * 1.75, _d.y * 1.75, _d.z * 1.75, leafQuat(_d.x, _d.y, _d.z), 0.52, 3.1, 0.06);
    }
    Rotor.build(MAT.lit);
    g.userData.spin = (dt) => { Rotor.group.rotation.y += dt * 26; };
    return g;
  } else if (kind === 'sunpot') {
    // 向日葵的阳光花盆：陶盆 + 泥土 + 一株小向日葵
    B.cyl(0.36, 0.26, 0.42, 0xc46a3a, 0, 0.21, 0, 0, 0, 0, 14);
    B.cyl(0.4, 0.4, 0.08, 0xb05a2e, 0, 0.44, 0, 0, 0, 0, 14);
    B.cyl(0.33, 0.33, 0.04, 0x4a3222, 0, 0.47, 0, 0, 0, 0, 12);
    B.cyl(0.035, 0.045, 0.62, 0x5fb84a, 0, 0.8, 0, 0, 0, 0, 6);
    for (const sx of [-1, 1]) B.q(G.sph, sx > 0 ? 0x8fd66a : 0x5fb84a, sx * 0.17, 0.74, 0, leafQuat(sx, 0.5, 0.1), 0.15, 0.32, 0.05);
    B.cyl(0.2, 0.2, 0.08, 0xb5762f, 0, 1.22, 0.04, H, 0, 0, 14);
    B.cyl(0.16, 0.16, 0.09, 0xd99a45, 0, 1.22, 0.045, H, 0, 0, 12);
    for (let i = 0; i < 10; i++) {
      const a = i / 10 * TAU;
      _d.set(Math.sin(a), Math.cos(a), 0).normalize();
      _q.setFromUnitVectors(UP, _d);
      B.q(G.sph, i % 2 ? 0xffd23a : 0xffb81f, Math.sin(a) * 0.3, 1.22 + Math.cos(a) * 0.3, 0.03, _q, 0.13, 0.28, 0.05);
    }
    for (const sx of [-1, 1]) {
      B.sph(0.035, 0x1a1a1a, sx * 0.07, 1.25, 0.095, 1, 1.25, 0.5);
      B.sph(0.014, 0xffffff, sx * 0.062, 1.27, 0.11, 1, 1, 1, 'glow');
    }
    B.torus(0.06, 0.014, 0x5a3a16, 0, 1.21, 0.095, 0, 0, PI, PI);
  } else if (kind === 'heal') {
    B.cyl(0.07, 0.1, 0.7, 0x5fb84a, 0, 0.35, 0);
    for (let i = 0; i < 6; i++) {
      const a = i / 6 * TAU;
      B.sph(0.26, 0x8fe8a0, Math.cos(a) * 0.3, 0.75, Math.sin(a) * 0.3, 1, 0.35, 1);
    }
    B.sph(0.2, 0xfff3a8, 0, 0.82, 0, 1, 0.7, 1, 'glow');
  } else if (kind === 'mine') {
    B.sph(0.28, 0x4fa35a, 0, 0.22, 0, 1, 0.75, 1);
    for (let i = 0; i < 10; i++) {
      const y = 1 - (i + 0.5) / 10 * 1.4, rad = Math.sqrt(Math.max(0, 1 - y * y)), a = i * 2.39996;
      _d.set(Math.cos(a) * rad, y, Math.sin(a) * rad).normalize();
      _q.setFromUnitVectors(UP, _d);
      B.q(G.cone6, 0xf4f1e6, Math.cos(a) * rad * 0.3, 0.22 + y * 0.22, Math.sin(a) * rad * 0.3, _q, 0.07, 0.2, 0.07);
    }
    B.sph(0.07, 0xff4a3a, 0, 0.44, 0, 1, 1, 1, 'glow');
  } else if (kind === 'pickup') {
    B.box(0.5, 0.16, 0.16, 0xff5a7a, 0, 0, 0, 0, 0, 0, 'glow');
    B.box(0.16, 0.5, 0.16, 0xff5a7a, 0, 0, 0, 0, 0, 0, 'glow');
    B.torus(0.42, 0.03, 0xffffff, 0, 0, 0, H, 0, 0, TAU, 'glow');
  }
  B.build(MAT.lit);
  return g;
}
