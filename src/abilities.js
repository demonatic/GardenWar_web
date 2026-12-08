// 各职业技能的实现。约定：fn(ch, g)，ch 为施放者，g 为 Game。
import * as THREE from 'three';
import { C } from './fx.js';
import { groundAt } from './physics.js';
import { VOID } from './singularity.js';
import { rand, clamp, TAU, BLAST_TIERS } from './util.js';

const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _t = new THREE.Vector3(), _w = new THREE.Vector3();
const G = 22;
/** 樱桃炸弹落地后引信还要烧多久才炸（秒） */
const CHERRY_FUSE = 1.0;
/** 建筑工的黄色炸药：丢下后引信烧多久才炸（秒）；爆炸半径、伤害、击退、颜色（按 BLAST_TIERS 分档衰减），以及屏幕扭曲的强度、时长与扩散范围 */
const DYNAMITE_FUSE = 2.0, DYNAMITE_SPLASH = { r: 8.4, dmg: 165, knock: 10, up: 9, hex: 0xffb030, sfx: 'boom', tiers: BLAST_TIERS, shock: 0.04, shockDur: 0.9, shockReach: 0.75 };
/** 小鬼僵尸「火箭推进」：持续时间（秒）与速度（米/秒），算下来约 11 米 */
const ROCKET_T = 0.65, ROCKET_SPEED = 17;
/** 小鬼僵尸「旋转扫射」：持续时间（秒）、转速（弧度/秒，约每秒 2.5 圈）、射击间隔（秒，每秒 80 发）、单发伤害与弹速（米/秒，比普通射击慢，一粒粒看得清）。单发伤害按间隔折半：每秒总输出与原先每秒 40 发时相同，只是弹幕更密 */
const SPIN_T = 3, SPIN_RATE = 15.7, SPIN_INTERVAL = 0.0125, SPIN_DMG = 7.875, SPIN_SPEED = 60;
/** 旋转扫射的持续伤害：半径（米）、间隔（秒）、近处满伤害的范围（米）、近处每次伤害与光环边缘的伤害——中间线性衰减 */
const SPIN_AURA_R = 4, SPIN_AURA_T = 0.25, SPIN_AURA_NEAR = 1, SPIN_AURA_DMG = 27, SPIN_AURA_FAR = 4.5;

/** 从 from（默认枪口）沿抛物线投向 target 点；o.tmax 是最长飞行时间（越久抛得越高） */
function lob(ch, g, o, target, from) {
  const m = from || ch.muzzle;
  const dx = target.x - m.x, dy = target.y - m.y, dz = target.z - m.z;
  const t = clamp(Math.hypot(dx, dz) / (o.speed || 18), 0.45, o.tmax || 2.4);
  const vx = dx / t, vz = dz / t, vy = dy / t + 0.5 * G * t;
  const s = Math.hypot(vx, vy, vz);
  g.projectiles.spawn({
    kind: o.kind, x: m.x, y: m.y, z: m.z, dx: vx / s, dy: vy / s, dz: vz / s, speed: s, gravity: G, life: t + 1.6,
    damage: o.damage || 0, team: ch.team, owner: ch, radius: o.radius || 0.25, splash: o.splash, bounce: o.bounce || 0, onEnd: o.onEnd, trail: o.trail,
  });
}

/** 准星落在地面上的点（最远 maxDist）；电脑角色直接取目标脚下 */
function aimGround(ch, maxDist, out) {
  if (!ch.isPlayer && ch.brain && ch.brain.target && ch.brain.target.alive) {
    const t = ch.brain.target;
    return out.set(t.pos.x, t.pos.y, t.pos.z);
  }
  const o = ch.cmd.aimOrigin, p = ch.cmd.aimPoint;
  _d.subVectors(p, o).normalize();
  let t = _d.y < -0.05 ? -o.y / _d.y : 1e9;
  const hl = Math.hypot(_d.x, _d.z);
  if (t * hl > maxDist) t = maxDist / Math.max(0.01, hl);
  return out.set(o.x + _d.x * t, Math.max(0, o.y + _d.y * t), o.z + _d.z * t);
}

/** 玉米火箭炮的落点：电脑取目标脚下；人类取准星实际命中的位置——压在敌人身上就取那人的脚下，否则取命中点（地面 / 屋顶 / 墙）。
 *  不用 aimGround 是因为它拿射线去和 y=0 平面求交：准星压在敌人身上时，落点会跑到敌人身后十几米甚至几十米 */
function aimImpact(ch, g, maxDist, out) {
  let t = null;
  if (ch.isPlayer) t = g.player.aimTarget;
  else if (ch.netId && ch.netIn) t = g.chars.find((c) => c.id === ch.netIn.tg) || null; // 联机：别的玩家准星压着的那个人（他发操作时一并报了过来）
  else return aimGround(ch, maxDist, out);
  if (t && t.alive && t.pos.distanceToSquared(ch.pos) < maxDist * maxDist) return out.copy(t.pos);
  const len = _d.subVectors(ch.cmd.aimPoint, ch.cmd.aimOrigin).length();
  if (len < 1e-3 || len > maxDist) return aimGround(ch, maxDist, out); // 打空或打太远：退回按地面算
  return out.copy(ch.cmd.aimPoint);
}

const muzzleOffset = (ch, o) => ({ ox: ch.muzzle.x - o.x, oy: ch.muzzle.y - o.y, oz: ch.muzzle.z - o.z });
const aimDir = (ch, out) => out.subVectors(ch.cmd.aimPoint, ch.cmd.aimOrigin).normalize();
/** 带电的樱桃炸弹爆炸时追加的电击伤害（随 BLAST_TIERS 分档衰减） */
const SHOCK_CHERRY = 35;

export const AB = {
  // ---------------- 豌豆射手 ----------------
  puffBounce(ch, g) {
    ch.highJump(6, 2.5);
    ch.haste(6, 1.3); // 期间移速 +30%
    ch.rig.act('squash', 0.45); // 先下蹲蓄力再弹起
    g.fx.shock(ch.pos, 0.4, 3, 0.35, 0x8fe05a, 0.5); // 贴地的软边气浪（硬边环太像地面上的标记）
    g.fx.burst(ch.pos.x, ch.pos.y + 0.4, ch.pos.z, 16, { speed: [2, 6], up: 1.6, life: [0.3, 0.6], size: [0.25, 0.5], c0: C(0x8fe05a, 0.9), grav: 7 });
    // 底部的叶盘被蹬开：几片深色的叶子翻飞起来
    g.fx.burst(ch.pos.x, ch.pos.y + 0.15, ch.pos.z, 8, { speed: [2.5, 5.5], up: 1.8, life: [0.5, 0.9], size: [0.3, 0.55], s1: 0.2, c0: [0.3, 0.62, 0.18, 0.95], grav: 9, drag: 0.8 });
    g.audio.play('bounce', ch.pos);
    if (ch.isPlayer) g.announce('高跳爆豆！', '', 1.2, 'small');
  },
  puffCherry(ch, g) {
    aimGround(ch, 26, _t);
    const team = ch.team, owner = ch;
    lob(ch, g, {
      kind: 'cherry', speed: 19, radius: 0.36, trail: 0xff5a4a,
      // 落地（或砸到敌人、墙上）都不会立刻爆炸：掉到地上点燃引信，烧完才炸
      onEnd: (p, why, nx, ny, nz) => {
        let x = p.x, z = p.z;
        if (why === 'world' && ny < 0.5) { x += nx * 0.45; z += nz * 0.45; } // 砸在墙上：弹开一点再落到地上
        const y = groundAt(g.world.cols, x, z, p.y + 0.3, 0.3, team);
        g.deploy.add({ kind: 'cherry', x, y, z, team, owner, t: CHERRY_FUSE, splash: { r: 6.4, dmg: 150, knock: 9, up: 7, hex: 0xff3a2a, sfx: 'boom', tiers: BLAST_TIERS, zap: ch.charged ? SHOCK_CHERRY : 0 } });
        g.audio.play('fuse', _v.set(x, y + 0.3, z));
      },
    }, _t);
    ch.rig.swing();
    g.fx.p({ add: true, x: ch.muzzle.x, y: ch.muzzle.y, z: ch.muzzle.z, life: 0.22, s0: 0.9, s1: 0.2, c0: [1, 0.35, 0.25, 0.9] }); // 手上一闪红光
    g.audio.play('throw', ch.pos, 1.3);
  },
  puffStorm(ch, g) {
    // 风暴只负责治疗队友；伤害改由带电的普攻 / 技能和身上环绕的雷电提供
    g.zones.add({ kind: 'storm', follow: ch, r: 7.5, t: 6, team: ch.team, owner: ch, hps: 13, noSelf: true });
    ch.charged = true; ch.zapT = 0.3; // 普攻与技能带电；身上的雷电 0.3 秒后开始电击贴身的敌人
    ch.rig.act('flex', 0.6); // 双臂上举：把风暴召到身边
    g.fx.shock(ch.pos, 0.5, 7.5, 0.6, 0x8fe05a, 0.6);
    g.fx.burst(ch.pos.x, ch.pos.y + 0.9, ch.pos.z, 30, { speed: [3, 8], up: 1.4, life: [0.5, 0.9], size: [0.25, 0.5], c0: C(0x8fe05a, 0.9), add: true, drag: 1.6 });
    // 起手：五道电弧从胸口窜向四周
    for (let i = 0; i < 5; i++) {
      const a = rand(TAU), l = rand(2.2, 3.4);
      g.fx.bolt(ch.pos.x, ch.pos.y + 0.9, ch.pos.z, ch.pos.x + Math.cos(a) * l, ch.pos.y + rand(0.3, 2.2), ch.pos.z + Math.sin(a) * l, { segs: 8, w: 0.055, life: 0.2, jitter: 0.45, minPx: 2.5, maxPx: 7, fork: 0.6, glow: 6 });
    }
    g.audio.play('zap', ch.pos, 0.9, 0.8);
    g.audio.play('ult_storm', ch.pos);
    if (ch.isPlayer) g.announce('豌豆风暴！');
  },

  // ---------------- 仙人掌 ----------------
  /** 放出洋葱飞行器：从头顶出发，沿准星的水平方向笔直飞到地图尽头，一路投下玉米粒 */
  spikeDrone(ch, g) {
    aimDir(ch, _d);
    let hx = _d.x, hz = _d.z;
    const hl = Math.hypot(hx, hz);
    if (hl > 0.05) { hx /= hl; hz /= hl; } else { ch.aimFlat(_d); hx = _d.x; hz = _d.z; } // 准星几乎朝上 / 朝下时改用身体朝向
    g.deploy.add({ kind: 'onion', x: ch.pos.x, y: ch.pos.y + 2.6, z: ch.pos.z, team: ch.team, owner: ch, dx: hx, dz: hz, t: 14 });
    ch.rig.swing();
    g.fx.burst(ch.pos.x, ch.pos.y + 2.2, ch.pos.z, 10, { speed: [1, 3.5], up: 1, life: [0.3, 0.6], size: [0.2, 0.45], c0: [0.9, 0.95, 0.8, 0.6], drag: 2 }); // 起飞时顶出一小团叶屑
    g.audio.play('throw', ch.pos, 0.9, 1.3);
    g.audio.play('drone', ch.pos, 1, 0.8);
    if (ch.isPlayer) g.announce('洋葱飞行器出发！', '', 1.2, 'small');
  },
  /** 在狙击（高伤害、低射速）与连发（低伤害、高射速）之间切换；切换后弹匣是满的 */
  spikeMode(ch, g) {
    ch.fireMode = ch.fireMode ? 0 : 1;
    ch.ammo = ch.mag; ch.reloadT = 0; ch.burstLeft = 0; ch.bloom = 0; ch.fireCd = Math.max(ch.fireCd, 0.2);
    g.audio.play('switch', ch.pos, 0.8);
    ch.rig.act('flip', 0.36); // 持枪的手向上一挑
    ch.aimDir(_d);
    g.fx.muzzle(ch.muzzle, _d, ch.fireMode ? 0xfff0c0 : 0xff3a22, 1.3); // 枪口按新模式的颜色闪一下
    if (ch.isPlayer) g.announce(ch.fireMode ? '连发模式' : '狙击模式', '', 0.9, 'small');
  },
  /** 针雨：3.4 秒内接管武器，自动连射狙击激光——和狙击模式同一发（红色激光、爆头倍率、snipe 音效），每秒 2 发（0.5 秒一发）；
   *  不耗弹药，也不看当前是连发还是狙击模式；接管期间扳机不再另外开火（见 character.js 的 weapon） */
  spikeRain(ch, g) {
    ch.rapid = { ...ch.cls.weapon, t: 3.4, cd: 0, interval: 0.5, takeover: true };
    ch.rig.act('flex', 0.5);
    ch.aimDir(_d);
    g.fx.muzzle(ch.muzzle, _d, 0xfff0c0, 2);
    g.fx.shock(ch.pos, 0.3, 2.6, 0.35, 0xfff0c0, 0.5);
    g.fx.burst(ch.muzzle.x, ch.muzzle.y, ch.muzzle.z, 24, { speed: [5, 14], dir: [_d.x, _d.y, _d.z], life: [0.15, 0.35], size: [0.12, 0.26], c0: [1, 0.94, 0.72, 0.95], add: true, grav: 6 });
    g.audio.play('ult_rain', ch.pos);
    if (ch.isPlayer) g.announce('针雨！');
  },

  // ---------------- 向日葵 ----------------
  lumenPot(ch, g) {
    aimGround(ch, 12, _t);
    // 只能放在自己正前方 2~6 米、左右 3 米以内；落点被掩体占住就往回收
    ch.aimFlat(_d);
    const rx = _d.z, rz = -_d.x;
    const dx = _t.x - ch.pos.x, dz = _t.z - ch.pos.z;
    const side = clamp(dx * rx + dz * rz, -3, 3);
    let fwd = clamp(dx * _d.x + dz * _d.z, 2, 6);
    for (let i = 0; i < 8 && fwd > 2; i++) {
      if (g.world.nav.free(ch.pos.x + _d.x * fwd + rx * side, ch.pos.z + _d.z * fwd + rz * side)) break;
      fwd -= 0.5;
    }
    _t.set(ch.pos.x + _d.x * fwd + rx * side, 0, ch.pos.z + _d.z * fwd + rz * side);
    const team = ch.team, owner = ch;
    lob(ch, g, {
      kind: 'pot', speed: 13, radius: 0.3,
      onEnd: (p) => {
        g.deploy.add({ kind: 'sunpot', x: p.x, y: 0, z: p.z, team, owner, t: 14, r: 9, hps: 22, mul: 1.15 });
        g.fx.dust(_v.set(p.x, 0.1, p.z), 6);
        g.audio.play('heal', _v);
      },
    }, _t);
    ch.rig.swing();
    g.fx.p({ add: true, x: ch.muzzle.x, y: ch.muzzle.y, z: ch.muzzle.z, life: 0.22, s0: 0.9, s1: 0.2, c0: [1, 0.85, 0.3, 0.9] }); // 手上一闪金光
    g.audio.play('throw', ch.pos, 0.8, 1.3);
  },
  lumenFlash(ch, g) {
    ch.rig.act('flex', 0.45); // 花盘一扬，闪光从脸上迸出
    ch.chest(_v); ch.aimDir(_d);
    g.forEnemiesInCone(ch.team, _v, _d, 18, 0.6, (e) => { e.blind(3); e.takeDamage(8, ch, { kind: 'flash' }); });
    g.fx.burst(_v.x + _d.x, _v.y + _d.y, _v.z + _d.z, 30, { speed: [6, 16], dir: [_d.x, _d.y, _d.z], life: [0.2, 0.45], size: [0.5, 1.1], c0: [1, 1, 0.85, 1], add: true, drag: 2 });
    g.fx.flash(_v, 0xffffff, 60, 0.25, 25);
    g.audio.play('flash', ch.pos);
  },
  lumenMoon(ch, g) {
    ch.heal(80, ch); ch.shield(5.5, 0.5);
    for (const a of g.chars) {
      if (a.alive && a.team === ch.team && a !== ch && a.pos.distanceTo(ch.pos) < 17) { a.heal(80, ch); a.shield(5.5, 0.5); }
    }
    ch.rig.act('flex', 0.7); // 高举双臂：把阳光分给身边的队友
    g.fx.shock(ch.pos, 1, 17, 0.9, 0xfff3a8, 0.7); // 阳光像一圈软边的气浪铺开（硬边环太像地面上的标记）
    g.fx.burst(ch.pos.x, ch.pos.y + 1.2, ch.pos.z, 40, { speed: [3, 9], up: 1, life: [0.5, 1], size: [0.3, 0.6], c0: C(0xfff3a8, 1), add: true, drag: 2 });
    // 每个被照到的队友身上升起一柱光点
    for (const a of g.chars) {
      if (a.alive && a.team === ch.team && a !== ch && a.pos.distanceTo(ch.pos) < 17) g.fx.burst(a.pos.x, a.pos.y + 0.6, a.pos.z, 12, { speed: [0.5, 2], up: 2.2, life: [0.5, 0.9], size: [0.2, 0.4], c0: C(0xfff3a8, 1), add: true, drag: 1.5 });
    }
    g.audio.play('ult_sun', ch.pos);
    if (ch.isPlayer) g.announce('艳阳护佑！');
  },

  // ---------------- 香橼 ----------------
  shellShield(ch, g) {
    ch.raiseShield({ slot: 0, kind: 'energy', hp: 420, dur: 12, cd: 13 });
  },
  shellSlam(ch, g) {
    ch.aimFlat(_d);
    ch.rig.act('raise', 0.5); // 双臂高举跃起
    ch.dash = {
      t: 2.5, leap: true, dx: _d.x, dz: _d.z, speed: 13, hit: new Set(), dmg: 0,
      onEnd: () => {
        g.explode(ch.pos, 6.4, 60, ch.team, ch, { knock: 10, up: 7 });
        g.fx.dust(ch.pos, 14);
        g.audio.play('slam', ch.pos);
        ch.rig.act('slam', 0.4); // 落地：双臂砸下
      },
    };
    ch.vel.y = 9.5; ch.grounded = false;
    g.fx.dust(ch.pos, 6);
    g.audio.play('jump', ch.pos, 1.6);
  },
  shellMortar(ch, g) {
    aimGround(ch, 55, _t);
    lob(ch, g, { kind: 'citron', speed: 24, radius: 0.55, splash: { r: 7, dmg: 190 }, trail: 0xff9a3c }, _t);
    ch.rig.act('raise', 0.55); // 双臂把炮弹举过头顶轰出去
    ch.rig.kick(1.5);
    ch.aimDir(_d);
    g.fx.muzzle(ch.muzzle, _d, 0xff8a1e, 2.6); // 发射器口喷出一团橙光
    g.fx.shock(ch.pos, 0.4, 3.2, 0.4, 0xff8a1e, 0.55); // 后坐力震起脚下的一圈气浪
    g.fx.burst(ch.muzzle.x, ch.muzzle.y, ch.muzzle.z, 14, { speed: [2, 7], life: [0.2, 0.45], size: [0.25, 0.5], c0: C(0xff8a1e, 0.9), add: true, drag: 2 });
    g.audio.play('ult_citron', ch.pos);
    if (ch.isPlayer) g.announce('巨型柑橘炮弹！');
  },

  // ---------------- 玉米投手 ----------------
  /** 1 技能：玉米加农炮。先蓄力（前摇，期间不能开加特林），蓄满后由 character.js 的 fireCannon 从枪口平射出去 */
  cornCannon(ch, g) {
    ch.startCannon();
    if (ch.isPlayer) g.announce('玉米加农炮！', '', 1.2, 'small');
  },
  /** 2 技能：火箭跳。向下喷射玉米粒把自己推上天（见 character.js 的 rocketJump / rocketJet），空中可以用方向键划出弧线 */
  cornRocket(ch, g) {
    ch.rocketJump();
    if (ch.isPlayer) g.announce('火箭跳！', '', 1.2, 'small');
  },
  /** 大招：玉米火箭炮。像喀秋莎一样，从头顶上方连续抛射 18 发小玉米加农炮，落地爆炸覆盖一大片区域 */
  cornBarrage(ch, g) {
    aimImpact(ch, g, 55, _t);
    const tx = _t.x, ty = _t.y, tz = _t.z;
    for (let i = 0; i < 18; i++) {
      g.after(i * 0.12, () => {
        if (!ch.alive) return;
        const a = rand(TAU), rr = Math.sqrt(rand()) * 5, side = i % 2 ? 1 : -1; // 落点在准星处 5 米半径内均匀散布
        _v.set(tx + Math.cos(a) * rr, ty, tz + Math.sin(a) * rr); // ty 是落点处的实际高度（屋顶、平台上也按这个高度抛）
        ch.aimFlat(_d); // 头顶上方、左右交替着抛出去
        _w.set(ch.pos.x + _d.z * 0.3 * side, ch.pos.y + 2.35, ch.pos.z - _d.x * 0.3 * side);
        lob(ch, g, { kind: 'cobSmall', speed: 17, tmax: 1.7, radius: 0.28, damage: 25, splash: { r: 3.4, dmg: 38, hex: 0xffc23a, sfx: 'boomlet' }, trail: 0xffd84a }, _v, _w);
        g.fx.burst(_w.x, _w.y, _w.z, 6, { speed: [1, 4], up: 1.5, life: [0.2, 0.4], size: [0.2, 0.4], c0: [1, 0.9, 0.5, 0.9], add: true });
        g.audio.play('launch', _w, 1, rand(0.92, 1.08));
      });
    }
    g.audio.play('ult', ch.pos);
    if (ch.isPlayer) g.announce('玉米火箭炮！');
  },

  // ---------------- 步兵僵尸 ----------------
  /** 1 技能：震荡光球。射出一颗小光球，沿直线飞到落点后逐渐扩张成能量泡；泡壁扫过的敌人受到伤害并被震飞（见 orb.js） */
  officeOrb(ch, g) {
    aimImpact(ch, g, 30, _t); // 玩家：准星实际命中的位置（压在敌人身上就取那人的脚下）；电脑：目标脚下
    g.orbs.add({ x: ch.muzzle.x, y: ch.muzzle.y, z: ch.muzzle.z, tx: _t.x, ty: _t.y + 0.5, tz: _t.z, team: ch.team, owner: ch });
    ch.rig.swing();
    ch.aimDir(_d);
    g.fx.muzzle(ch.muzzle, _d, 0xd8c8ff, 2);
    g.fx.p({ add: true, x: ch.muzzle.x, y: ch.muzzle.y, z: ch.muzzle.z, life: 0.2, s0: 1.1, s1: 0.2, c0: [0.85, 0.8, 1, 0.9] }); // 手上一闪白光
    g.audio.play('orb', ch.pos);
    if (ch.isPlayer) g.announce('震荡光球！', '', 1.2, 'small');
  },
  officeRocket(ch) {
    ch.startRocket(); // 弯腰 → 前摇结束后由 Character.fireRocket 从背上发射
  },
  officeOvertime(ch, g) {
    ch.power(6, 1.5); ch.infAmmo(6);
    ch.abCd[1] = 0; // 开大时清掉火箭筒剩余的冷却：大招期间火箭筒不进冷却（见 Character.useAbility）
    ch.rig.act('flex', 0.6);
    g.fx.shock(ch.pos, 0.4, 4, 0.45, 0xffd84a, 0.7);
    g.fx.burst(ch.pos.x, ch.pos.y + 0.8, ch.pos.z, 26, { speed: [2, 7], up: 1.5, life: [0.4, 0.8], size: [0.2, 0.42], c0: [1, 0.6, 0.2, 0.95], c1: [1, 0.2, 0.05, 0], add: true, drag: 1.5 });
    g.audio.play('ult_overtime', ch.pos);
    if (ch.isPlayer) g.announce('火力全开！');
  },

  // ---------------- 海盗船长 ----------------
  pirateBarrel(ch, g) {
    ch.startBarrel(100, 5);
  },
  pirateDrone(ch, g) {
    // 向前丢出，落在 9 米外、离地 4.2 米处悬停（被掩体占住、或落进树冠 / 屋檐里就收近一点）
    ch.aimFlat(_d);
    ch.chest(_v);
    let dist = 9;
    for (let i = 0; i < 6 && dist > 4; i++) {
      const x = ch.pos.x + _d.x * dist, z = ch.pos.z + _d.z * dist;
      if (g.world.nav.free(x, z) && g.hasLOS(_v, _t.set(x, 4.2, z), ch.team, 0)) break;
      dist -= 0.8;
    }
    g.deploy.add({ kind: 'drone', x: _v.x, y: _v.y, z: _v.z, team: ch.team, owner: ch, t: 14, hx: ch.pos.x + _d.x * dist, hy: 4.2, hz: ch.pos.z + _d.z * dist });
    ch.rig.swing();
    g.audio.play('throw', ch.pos, 0.9, 1.4);
    g.audio.play('drone', ch.pos, 1, 0.7);
    if (ch.isPlayer) g.announce('无人机升空！', '', 1.2, 'small');
  },
  /**
   * 海盗船长的终极技能「定点炮击」（数值见 barrage.js 的 BARRAGE）。
   * 玩家：进入俯瞰模式，在地图上标点（见 player.js 的 updateOverview）——这里返回 false，表示「只是进入瞄准」，
   *       充能不扣、也不播放施放动作；标点之后由 BarrageSystem 计时、落弹、结算。
   * 电脑：直接标在目标脚下（按它当前的速度提前一点），返回 true 扣充能。
   */
  pirateBarrage(ch, g) {
    const p = g.player;
    if (ch.isPlayer && !p.auto) return p.enterBarrage(ch);
    const t = ch.brain && ch.brain.target;
    if (!t || !t.alive) return false; // 目标刚倒下：这次不放，充能留着
    const b = g.world.bounds, lead = 2, v = t.vel;
    const x = clamp(t.pos.x + (v ? v.x * lead : 0), b.minX, b.maxX), z = clamp(t.pos.z + (v ? v.z * lead : 0), b.minZ, b.maxZ);
    g.barrage.mark(ch, x, Math.max(0, t.pos.y), z);
    ch.rig.act('raise', 0.55); // 高举手炮：呼叫炮击
    return true;
  },

  // ---------------- 建筑工 ----------------
  builderTurret(ch, g) {
    ch.mountTurret(9);
  },
  builderDrill(ch, g) {
    ch.startBurrow(4.5);
  },
  builderBlast(ch, g) {
    // 原地丢下一捆黄色炸药：引线烧 2 秒后引爆（引线随燃烧缩短，见 DeploySystem 的 dynamite）
    ch.aimFlat(_d);
    const x = ch.pos.x + _d.x * 0.8, z = ch.pos.z + _d.z * 0.8, team = ch.team;
    const y = groundAt(g.world.cols, x, z, ch.pos.y + 0.3, 0.3, team);
    g.deploy.add({ kind: 'dynamite', x, y, z, team, owner: ch, t: DYNAMITE_FUSE, splash: DYNAMITE_SPLASH });
    ch.rig.act('slam', 0.5); // 弯腰把炸药放到脚边
    g.fx.shock(ch.pos, 0.4, 2.6, 0.35, 0xffc040, 0.55);
    g.fx.burst(ch.pos.x, ch.pos.y + 0.5, ch.pos.z, 14, { speed: [2, 6], up: 1.4, life: [0.3, 0.6], size: [0.2, 0.45], c0: [1, 0.8, 0.4, 0.9], add: true, grav: 6 });
    g.audio.play('ult_blast', ch.pos);
    g.audio.play('fuse', _v.set(x, y + 0.4, z), 0.9);
    if (ch.isPlayer) g.announce('黄色炸药！');
  },

  // ---------------- 橄榄球运动员 ----------------
  footballCharge(ch, g) {
    ch.aimFlat(_d);
    ch.dash = { t: 0.8, dx: _d.x, dz: _d.z, speed: 18, hit: new Set(), dmg: 50, knock: 17, knockUp: 6, launch: 9.5, radius: 0.75 };
    ch.rig.act('lean', 0.8); // 压低重心往前冲
    g.fx.shock(ch.pos, 0.3, 2.4, 0.3, 0xffffff, 0.5);
    g.fx.dust(ch.pos, 8);
    g.fx.burst(ch.pos.x, ch.pos.y + 0.6, ch.pos.z, 12, { speed: [2, 6], life: [0.3, 0.6], size: [0.3, 0.6], c0: C(0xffffff, 0.9), drag: 3 });
    g.audio.play('dash', ch.pos);
  },
  footballShield(ch, g) {
    ch.raiseShield({ slot: 1, kind: 'riot', hp: 380, dur: 10, cd: 12 });
  },
  footballTouchdown(ch, g) {
    ch.power(8, 2); ch.haste(8, 1.35); ch.shield(8, 0.5);
    ch.rig.act('flex', 0.7);
    g.fx.shock(ch.pos, 0.4, 4.5, 0.45, 0xff4a3a, 0.7);
    // 球场的彩带：红白两色的纸屑炸开再落下
    g.fx.burst(ch.pos.x, ch.pos.y + 1.6, ch.pos.z, 22, { speed: [3, 8], up: 1.6, life: [0.8, 1.4], size: [0.14, 0.26], s1: 0.1, c0: [0.95, 0.25, 0.2, 0.95], grav: 6, drag: 1.4 });
    g.fx.burst(ch.pos.x, ch.pos.y + 1.6, ch.pos.z, 18, { speed: [3, 8], up: 1.6, life: [0.8, 1.4], size: [0.14, 0.26], s1: 0.1, c0: [1, 1, 1, 0.95], grav: 6, drag: 1.4 });
    g.audio.play('ult_touchdown', ch.pos);
    if (ch.isPlayer) g.announce('达阵时刻！');
  },

  // ---------------- 小鬼僵尸 · 宇航员 ----------------
  /** 火箭推进：朝方向键所指的方向冲出一段距离；没按方向键就朝正前方。推进期间喷口全开，腾空时也不下坠 */
  impRocket(ch, g) {
    let dx = ch.cmd.move.x, dz = ch.cmd.move.y;
    const l = Math.hypot(dx, dz);
    if (l > 0.2) { dx /= l; dz /= l; } else { ch.aimFlat(_d); dx = _d.x; dz = _d.z; }
    ch.dash = { t: ROCKET_T, dx, dz, speed: ROCKET_SPEED, rocket: true };
    g.fx.shock(ch.pos, 0.4, 2.4, 0.3, 0xff8a2a, 0.6); // 脚下荡开一圈橙色软边气浪
    g.audio.play('dash', ch.pos);
    if (!g.audio.thrustOnce(ch.pos, 0.75, ch)) g.audio.play('jet', ch.pos, 1.2); // 尾喷：和机甲同一段火箭发射采样，整段放一遍，音量 0.75（没解码出来时退回合成音）
    if (ch.isPlayer) g.announce('火箭推进！', '', 0.9, 'small');
  },
  /** 旋转扫射：几秒内张开双臂、仰着身子一圈圈转（照常移动、跳跃、喷气），双枪朝各自枪口的方向泼洒脉冲弹，周围持续掉血（越近越疼），不耗弹药 */
  impSpin(ch, g) {
    ch.spin = { t: SPIN_T, a: 0, cd: 0, rate: SPIN_RATE, interval: SPIN_INTERVAL, dmg: SPIN_DMG, speed: SPIN_SPEED, auraR: SPIN_AURA_R, auraT: SPIN_AURA_T, auraNear: SPIN_AURA_NEAR, auraDmg: SPIN_AURA_DMG, auraFar: SPIN_AURA_FAR, acd: 0 };
    g.audio.play('flash', ch.pos, 0.5, 1.4); // 起手不画地面光环：表现全靠随后向四周泼出去的弹幕
    if (ch.isPlayer) g.announce('旋转扫射！', '', 0.9, 'small');
  },
  /** 坍缩奇点（终极技能）：朝准星处扔出一颗奇点弹，落地后空间向内塌陷成一团黑洞，瞬间把附近的敌人拽到中心并眩晕，随后湮灭爆炸 */
  impVoid(ch, g) {
    aimGround(ch, VOID.range, _t);
    const team = ch.team, owner = ch;
    lob(ch, g, {
      kind: 'void', speed: VOID.speed, radius: 0.26, trail: 0x9a5cff,
      onEnd: (p, why, nx, ny, nz) => {
        let x = p.x, z = p.z;
        if (why === 'world' && ny < 0.5) { x += nx * 0.45; z += nz * 0.45; } // 砸在墙上：弹开一点再落地
        g.holes.spawn(x, z, team, owner, p.y);
      },
    }, _t);
    ch.rig.swing();
    g.audio.play('throw', ch.pos, 1.3);
    g.audio.play('ult_void', ch.pos);
    if (ch.isPlayer) g.announce('坍缩奇点！');
  },

  /** 机甲空投（召唤键 G）：机械哥斯拉从头顶落到身边，小鬼骑上去（骑乘逻辑见 character.js 的 mountMech） */
  impMech(ch, g) { ch.mountMech(); },

  // ---------------- Boss ----------------
  bossBarrels(ch, g, target) {
    for (let i = 0; i < 3; i++) {
      _t.copy(target.pos); _t.x += rand(-3, 3); _t.z += rand(-3, 3);
      const tx = _t.x, tz = _t.z;
      g.after(i * 0.28, () => lob(ch, g, { kind: 'barrel', speed: 16, radius: 0.5, splash: { r: 4.2, dmg: 45 }, trail: 0xff5a3c }, _v.set(tx, 0, tz)));
    }
    ch.rig.swing();
    g.fx.shock(ch.pos, 0.8, 5, 0.5, 0xff5a3c, 0.5); // 跺一下脚
    g.fx.dust(ch.pos, 10);
    g.audio.play('throw', ch.pos, 1.6, 0.6);
  },
  bossSummon(ch, g) {
    for (let i = 0; i < 3; i++) {
      const a = rand(TAU), x = ch.pos.x + Math.cos(a) * 4.5, z = ch.pos.z + Math.sin(a) * 4.5;
      const mate = g.mode.spawnZombie('office', x, z);
      if (mate) g.mode.syncBot(mate); // 联机：让客人也建一个木偶
      g.fx.burst(x, 0.6, z, 14, { speed: [1, 4], up: 2, life: [0.4, 0.8], size: [0.25, 0.5], c0: C(0xb58cff, 0.9), add: true, drag: 1.5 }); // 援军落地处升起一柱紫光
    }
    ch.rig.act('raise', 0.9); // 高举双臂咆哮
    g.fx.shock(ch.pos, 1, 8, 0.7, 0xb58cff, 0.7);
    g.audio.play('boss', ch.pos);
    g.announceAll('拆迁者召唤了援军！');
  },
};
