// 电脑角色的大脑：感知目标 → 走位（接近 / 保持距离 / 侧移 / 撤退）→ 瞄准 → 开火 → 使用技能
import * as THREE from 'three';
import { rand, chance, clamp, turnToward, angleDelta } from './util.js';
import { AB } from './abilities.js';
import { MECH } from './mech.js';

const _v = new THREE.Vector3(), _t = new THREE.Vector3(), _d = new THREE.Vector3();
const _mv = { x: 0, z: 0 };

// err 瞄准误差（弧度，越大越打不准）、react 换目标后的反应时间（秒）、turn 转身速度（弧度/秒）、duty 连发武器的开火占空比（越大开火越密）、abil 放技能的概率
const SKILL = {
  easy: { err: 0.125, react: 0.75, turn: 3.2, duty: 0.33, abil: 0.3 },
  normal: { err: 0.055, react: 0.38, turn: 5.5, duty: 0.6, abil: 0.75 },
  hard: { err: 0.03, react: 0.22, turn: 8.0, duty: 0.82, abil: 1 },
};

export class BotBrain {
  constructor(ch, game) {
    this.ch = ch; this.game = game;
    const s = SKILL[game.difficulty] || SKILL.normal;
    this.s = { err: s.err * rand(0.8, 1.25), react: s.react * rand(0.8, 1.2), turn: s.turn * rand(0.9, 1.1), duty: s.duty, abil: s.abil };
    this.structBias = 14;
    this.target = null; this.seen = false; this.seenT = 99; this.reactT = 0; this.aimOff = 0;
    this.lastKnown = new THREE.Vector3(); this.hasLast = false;
    this.thinkT = rand(0.25); this.abilT = rand(0.5);
    this.path = null; this.pathI = 0; this.repathT = 0; this.pathGoal = new THREE.Vector3(1e9, 0, 1e9);
    this.strafe = chance(0.5) ? 1 : -1; this.strafeT = rand(0.5, 1.5);
    this.err = new THREE.Vector2(); this.errGoal = new THREE.Vector2(); this.errT = 0;
    this.burstT = 0; this.pauseT = 0;
    this.stuckT = 0; this.stuckPos = new THREE.Vector3(); this.sideT = 0; this.sideDir = 1;
    this.goal = new THREE.Vector3(); this.goalT = 0; this.hasGoal = false;
    this.jumpT = rand(1, 4);
    this.holdT = 0; // 喷气背包：起跳后按住跳跃键悬浮的剩余时间
    this.breath = null; // 机甲升空连招进行中：{ phase: 'push' | 'orbit' | 'fall', t, leg, fireT, fired, lost, on, done, up, dir, mx, mz, base }
    this.breathCd = 0; // 距离下一次升空连招还有多久（骑上机甲时重置）
    this.breathBack = 0; // 连招准备好了但目标太近：已经后退了多久（秒）
    this.mounted = false; // 上一帧是否骑着机甲
    this.airErr = 2.5; // 玩家腾空时的额外瞄准误差倍数：跳起来时电脑更难打中（真无敌只给豌豆高跳）
  }
  reset() {
    this.target = null; this.seen = false; this.seenT = 99; this.path = null; this.repathT = 0; this.hasLast = false;
    this.hasGoal = false; this.goalT = 0; this.reactT = 0; this.stuckPos.copy(this.ch.pos); this.stuckT = 0; this.sideT = 0; this.holdT = 0;
    this.breath = null; this.mounted = false; this.breathBack = 0;
  }

  /** 感知：挑一个最值得打的目标（优先看得见的、离得近的、正在打我的） */
  think() {
    const ch = this.ch, g = this.game;
    let best = null, bestScore = Infinity, bestVis = false;
    const range = ch.st.blindT > 0 ? 6 : 75;
    ch.eye(_v);
    for (const e of g.targets) {
      if (e.team === ch.team || !e.alive || e.burrow) continue;
      const d = Math.hypot(e.pos.x - ch.pos.x, e.pos.z - ch.pos.z);
      if (d > range) continue;
      e.chest(_t);
      const vis = g.hasLOS(_v, _t, ch.team, 1);
      let score = d + (vis ? 0 : 45) + (e.isStructure ? this.structBias : 0);
      if (e === this.target) score -= 9;
      if (e === ch.lastAttacker && g.time - ch.lastHurt < 3) score -= 12;
      if (score < bestScore) { bestScore = score; best = e; bestVis = vis; }
    }
    if (best !== this.target) {
      this.target = best;
      if (best && bestVis) this.reactT = this.s.react;
    }
    if (best && bestVis) { this.seen = true; this.seenT = 0; this.lastKnown.copy(best.pos); this.hasLast = true; }
    else this.seen = false;
  }

  update(dt) {
    const ch = this.ch, g = this.game, c = ch.cmd;
    c.move.set(0, 0); c.jump = false; c.sprint = false; c.fire = false; c.ads = false; c.reload = false; c.mech = false;
    if (ch.st.stunT > 0) { c.aimYaw = ch.yaw; c.aimPitch = ch.pitch; return; }

    this.thinkT -= dt;
    if (this.thinkT <= 0) { this.thinkT = 0.2 + rand(0.1); this.think(); }
    if (!this.seen) this.seenT += dt;
    this.abilT -= dt;
    if (this.abilT <= 0) { this.abilT = 0.3; this.useAbilities(); }

    const t = this.target && this.target.alive ? this.target : null;
    if (!t) { this.target = null; this.seen = false; }
    let mvx = 0, mvz = 0;
    const w = ch.gun;

    if (t && this.seen) {
      const dx = t.pos.x - ch.pos.x, dz = t.pos.z - ch.pos.z, d = Math.hypot(dx, dz) || 0.001;
      const pref = ch.mech ? MECH.ai.range : ch.cls.ai.range;
      const low = (ch.mech ? ch.mech.hp < ch.mech.max * 0.3 : ch.hp < ch.maxHp * 0.3) && !ch.cls.ai.noFlee; // 骑在机甲上：按机甲的血量算
      this.strafeT -= dt;
      if (this.strafeT <= 0) { this.strafeT = rand(0.6, 1.7); this.strafe = chance(0.5) ? 1 : -1; }
      const nx = dx / d, nz = dz / d;
      // 连招准备好了（冷却到了、飞翼之力够）但目标太近：先后退拉开距离（不侧移），好让第一段有距离往前飞；退满 back 秒还拉不开就原地起飞（见 mechBreath）
      const B = MECH.ai.breath, back = !!ch.mech && !this.breath && this.breathCd <= 0 && ch.mech.wing >= B.wing && d < B.near;
      if (back) this.breathBack += dt; else if (!this.breath) this.breathBack = 0;
      let radial, side = this.strafe * 0.8;
      if (ch.barrel) radial = 1;
      else if (low) radial = -1;
      else if (back && this.breathBack < B.back) { radial = -1; side = 0; }
      else if (d > pref[1]) radial = 1;
      else if (d < pref[0]) radial = -1;
      else radial = (d - (pref[0] + pref[1]) / 2) * 0.15;
      mvx = nx * radial - nz * side;
      mvz = nz * radial + nx * side;
      if (radial > 0.5 && d > 7) { const pv = this.followPath(t.pos, dt); if (pv) { mvx = pv.x; mvz = pv.z; } }
      if (low) c.sprint = true;
      this.jumpT -= dt;
      if (this.jumpT <= 0) {
        this.jumpT = rand(1.5, 5);
        if (!ch.mech && chance(0.35)) { c.jump = true; if (ch.cls.hover && chance(0.5)) this.holdT = rand(0.5, 1.4); } // 骑在机甲上不乱跳：翅膀留给升空连招
      }
      if (this.holdT > 0) { this.holdT -= dt; if (!ch.mech) c.jump = true; } // 喷气背包：起跳后按住跳跃键，在空中悬浮一会儿
    } else {
      let goal = null;
      if (this.hasLast && this.seenT < 5 && !(t && t.isStructure)) goal = this.lastKnown;
      else goal = g.mode.botGoal(this, dt);
      if (!goal) goal = this.idle(dt);
      const pv = this.followPath(goal, dt);
      if (pv) { mvx = pv.x; mvz = pv.z; }
      c.sprint = true;
      if (!t) c.reload = ch.ammo < ch.mag * 0.5;
    }

    // 卡住检测：想走却没动 → 跳一下、侧移、重新寻路
    this.stuckT += dt;
    if (this.stuckT > 0.8) {
      const moved = Math.hypot(ch.pos.x - this.stuckPos.x, ch.pos.z - this.stuckPos.z);
      if (moved < 0.35 && Math.hypot(mvx, mvz) > 0.3) {
        c.jump = true; this.sideT = 0.7; this.sideDir = chance(0.5) ? 1 : -1; this.repathT = 0; this.path = null;
      }
      this.stuckPos.copy(ch.pos); this.stuckT = 0;
    }
    if (this.sideT > 0) {
      this.sideT -= dt;
      const l = Math.hypot(mvx, mvz) || 1;
      const ox = mvx / l, oz = mvz / l;
      mvx = -oz * this.sideDir; mvz = ox * this.sideDir;
    }

    this.mechBreath(dt, t); // 机甲升空连招：接管跳跃键、开火键与水平移动
    this.aim(dt, t);
    this.fireControl(dt, t);

    if (this.breath && this.breath.phase !== 'fall') { mvx = this.breath.mx; mvz = this.breath.mz; } // 升空连招期间按状态机的走位飞（往前推进 / 盘旋），落地阶段恢复正常移动
    const l = Math.hypot(mvx, mvz);
    if (l > 1) { mvx /= l; mvz /= l; }
    c.move.set(mvx, mvz);
  }

  aim(dt, t) {
    const ch = this.ch, c = ch.cmd;
    let wantYaw = ch.yaw, wantPitch = 0;
    if (t) {
      const w = ch.gun;
      t.chest(_t);
      if (ch.cls.ai.head) _t.y = t.pos.y + t.headY - 0.1;
      const d = _t.distanceTo(ch.pos);
      if (w.type === 'proj') {
        const tt = d / w.speed;
        if (t.vel) { _t.x += t.vel.x * tt * 0.7; _t.z += t.vel.z * tt * 0.7; }
        if (w.gravity) _t.y += 0.5 * w.gravity * tt * tt; // 弹道下坠：抬高准星
      }
      this.errT -= dt;
      if (this.errT <= 0) {
        this.errT = rand(0.25, 0.6);
        const tv = t.vel ? Math.hypot(t.vel.x, t.vel.z) : 0;
        // 玩家腾空时瞄准误差放大 airErr 倍：跳起来时子弹会明显打偏
        const e = this.s.err * (1 + tv / 7) * (ch.st.blindT > 0 ? 3 : 1) * (1 + Math.hypot(ch.vel.x, ch.vel.z) * 0.06) * (t.isHuman && !t.grounded ? this.airErr : 1);
        const a = rand(Math.PI * 2), r = e * Math.sqrt(Math.random());
        this.errGoal.set(Math.cos(a) * r, Math.sin(a) * r * 0.6);
      }
      this.err.lerp(this.errGoal, Math.min(1, dt * 6));
      const dx = _t.x - ch.pos.x, dz = _t.z - ch.pos.z, dy = _t.y - (ch.pos.y + ch.bodyH * 0.72);
      const ty = Math.atan2(dx, dz);
      wantYaw = ty + this.err.x;
      wantPitch = Math.atan2(dy, Math.hypot(dx, dz)) + this.err.y;
      this.aimOff = Math.abs(angleDelta(ch.yaw, ty));
    } else if (ch.cmd.move.lengthSq() > 0.04) {
      wantYaw = Math.atan2(ch.cmd.move.x, ch.cmd.move.y);
    }
    const step = this.s.turn * dt;
    ch.yaw = turnToward(ch.yaw, wantYaw, step);
    ch.pitch += clamp(wantPitch - ch.pitch, -step, step);
    c.aimYaw = ch.yaw; c.aimPitch = ch.pitch;
    ch.chest(c.aimOrigin);
    ch.aimDir(_d);
    // 瞄准点：机甲在空中俯视目标时俯角很大，水平距离比实际距离短得多，瞄准点会落在目标身前、光束打空——机甲按胸口到目标的直线距离算
    const dist = t ? (ch.mech ? _t.distanceTo(c.aimOrigin) : Math.hypot(t.pos.x - ch.pos.x, t.pos.z - ch.pos.z)) : 30;
    c.aimPoint.copy(c.aimOrigin).addScaledVector(_d, Math.max(2, dist));
  }

  fireControl(dt, t) {
    const ch = this.ch, c = ch.cmd, w = ch.gun;
    if (ch.mech) return; // 机甲：开火键只归升空连招管（见 mechBreath）
    this.reactT -= dt;
    if (!t || !this.seen || this.reactT > 0 || this.aimOff > 0.14) return;
    const d = Math.hypot(t.pos.x - ch.pos.x, t.pos.z - ch.pos.z);
    const maxR = w.type === 'melee' ? w.range + t.hitR * 0.6 : w.type === 'stream' ? w.range * 0.95 : (w.range || 60) * 0.9;
    if (d > maxR) return;
    if (w.auto) {
      if (this.burstT > 0) { c.fire = true; this.burstT -= dt; }
      else if (this.pauseT > 0) this.pauseT -= dt;
      else { this.burstT = rand(0.5, 1.3); this.pauseT = rand(0.15, 0.5) / this.s.duty; }
    } else c.fire = true;
  }

  /**
   * 机甲升空连招（数值见 MECH.ai.breath）：骑在机甲上、看得见敌人、距离合适、飞翼之力够，就按住跳跃键展翼起飞，同时按住开火键蓄力；
   * 第一段「往前飞 + 原子吐息」：朝目标推进到 standoff 米，蓄满后喷射 rand(fire) 秒；
   * 第二段「盘旋 + 原子吐息」：绕着目标转（把距离拉回 ring 米），再蓄一次、喷 rand(fire) 秒；喷完滑翔落地，落地后进入冷却。
   * 起飞时离目标至少 near 米：太近就先后退拉开距离（见 update），退满 back 秒还拉不开（目标一直贴上来）就原地起飞；比 nearMin 还近不升空。
   * 升到 alt 米后靠开关跳跃键把高度稳在 alt 上下（按起飞时的地面高度算，飞过抬高的平台不会误以为掉高度而乱爬）；
   * 蓄力或喷射被打断（眩晕、践踏）、吐息喷满上限被强制收束、喷之前与蓄力期间目标躲进掩体、飞翼之力耗尽都会提前收手；
   * 机甲被收走时清掉状态。期间跳跃键、开火键与水平移动都归这里管。
   */
  mechBreath(dt, t) {
    const ch = this.ch, c = ch.cmd, m = ch.mech, B = MECH.ai.breath;
    if (!m) { if (this.mounted || this.breath) { this.mounted = false; this.breath = null; } return; } // 没骑机甲（被击毁 / 下机 / 重生）
    if (!this.mounted) { this.mounted = true; this.breath = null; this.breathCd = rand(B.after[0], B.after[1]); } // 刚骑上：等召唤动画结束
    let b = this.breath;
    if (!b) {
      this.breathCd -= dt;
      if (m.seqT < m.readyAt || this.breathCd > 0 || m.atomicCd > 0 || !t || !this.seen || !ch.grounded || ch.dash) return; // 召唤流程还没走完（落地声 / 启动音还在放，指令锁定）或吐息还在冷却（喷满上限之后）就再等一等
      const d = Math.hypot(t.pos.x - ch.pos.x, t.pos.z - ch.pos.z);
      if (d > B.far || d < B.nearMin || m.wing < B.wing || (d < B.near && this.breathBack < B.back)) return;
      b = this.breath = { phase: 'push', t: 0, leg: 0, fireT: rand(B.fire[0], B.fire[1]), fired: 0, lost: 0, on: false, done: false, up: true, dir: chance(0.5) ? 1 : -1, mx: 0, mz: 0, base: ch.groundH };
      this.breathBack = 0;
    }
    b.t += dt;
    if (b.phase === 'fall') { // 松开两个键滑翔落地（跳跃键仍归这里管：不然电脑的喷气背包逻辑会按上去，机甲又展翼爬升）
      c.jump = false;
      if (ch.grounded || b.t > 8) { this.breath = null; this.breathCd = rand(B.cd[0], B.cd[1]) / (0.6 + 0.4 * this.s.abil); }
      return;
    }
    const st = m.atomic.state;
    if (st === 'charge' || st === 'fire') b.on = true;
    b.lost = t && this.seen ? 0 : b.lost + dt;
    // 收手：这一段蓄力或喷射被打断、喷之前与蓄力期间目标丢失、目标没了、飞翼之力耗尽、自己在冲刺、总时长超了
    if ((!b.done && b.on && st !== 'charge' && st !== 'fire') || (!b.done && st !== 'fire' && b.lost > 0.8) || !t || m.wing <= 0 || ch.dash || b.t > MECH.atomic.hold + MECH.atomic.charge + b.fireT + 3) { b.phase = 'fall'; b.t = 0; return; }
    if (b.done) { // 这一段喷完了
      if (b.leg === 0) { b.leg = 1; b.phase = 'orbit'; b.t = 0; b.done = false; b.on = false; b.fired = 0; b.fireT = rand(B.fire[0], B.fire[1]); } // 接着盘旋，再吐一次
      else { b.phase = 'fall'; b.t = 0; return; } // 连招打完：滑翔落地
    } else {
      if (st === 'fire') { b.fired += dt; if (b.fired >= b.fireT) b.done = true; } // 喷够了：这一帧起松开开火键
      if (!b.done) c.fire = true; // 这一段还没喷完：按住开火键（蓄力 → 喷射）
    }
    // 水平移动：写进 b.mx / b.mz，由 update() 交给移动指令
    const dx = t.pos.x - ch.pos.x, dz = t.pos.z - ch.pos.z, d = Math.hypot(dx, dz) || 0.001, nx = dx / d, nz = dz / d;
    if (b.phase === 'push') { // 往前飞：朝目标推进，进了 standoff 米就停（最后两米逐渐减速，不会急刹冲过头）
      const k = B.push * clamp((d - B.standoff) / 2, 0, 1);
      b.mx = nx * k; b.mz = nz * k;
    } else { // 盘旋：绕着目标转，同时把距离拉回 ring 米
      const radial = clamp((d - B.ring) / 3, -1, 1) * 0.6;
      const mx = -nz * b.dir + nx * radial, mz = nx * b.dir + nz * radial, l = Math.hypot(mx, mz) || 1;
      b.mx = mx / l * B.orbit; b.mz = mz / l * B.orbit;
    }
    // 高度：按预计位置（当前高度 + 竖直速度 × look）开关跳跃键——预计会掉到 alt - lo 以下就爬升，预计会升到 alt + hi 以上就松开滑翔
    const alt = ch.pos.y - b.base, p = alt + ch.vel.y * B.look;
    if (p > B.alt + B.hi) b.up = false; else if (p < B.alt - B.lo) b.up = true;
    c.jump = b.up;
  }

  /** 沿寻路结果走向 goal，返回单位方向 {x,z}；已到达或无路时返回 null */
  followPath(goal, dt) {
    const ch = this.ch, nav = this.game.world.nav;
    this.repathT -= dt;
    const moved = Math.hypot(goal.x - this.pathGoal.x, goal.z - this.pathGoal.z);
    if (!this.path || this.repathT <= 0 || moved > 3) {
      this.repathT = rand(0.7, 1.2);
      this.pathGoal.set(goal.x, 0, goal.z);
      this.path = nav.lineFree(ch.pos.x, ch.pos.z, goal.x, goal.z)
        ? [{ x: goal.x, z: goal.z }]
        : nav.findPath(ch.pos.x, ch.pos.z, goal.x, goal.z);
      this.pathI = 0;
    }
    if (!this.path || !this.path.length) return null;
    let wp = this.path[this.pathI];
    let dx = wp.x - ch.pos.x, dz = wp.z - ch.pos.z, d = Math.hypot(dx, dz);
    const last = this.pathI === this.path.length - 1;
    if (d < (last ? this.arrive || 1.0 : 0.9)) {
      this.pathI++;
      if (this.pathI >= this.path.length) { this.path = null; return null; }
      wp = this.path[this.pathI];
      dx = wp.x - ch.pos.x; dz = wp.z - ch.pos.z; d = Math.hypot(dx, dz) || 1;
    }
    _mv.x = dx / (d || 1); _mv.z = dz / (d || 1);
    return _mv;
  }

  idle(dt) {
    const ch = this.ch, nav = this.game.world.nav;
    this.goalT -= dt;
    if (!this.hasGoal || this.goalT <= 0 || Math.hypot(this.goal.x - ch.pos.x, this.goal.z - ch.pos.z) < 1.3) {
      for (let i = 0; i < 6; i++) {
        const x = ch.pos.x + rand(-7, 7), z = ch.pos.z + rand(-7, 7);
        if (nav.free(x, z)) { this.goal.set(x, 0, z); break; }
      }
      this.hasGoal = true; this.goalT = rand(2, 4);
    }
    return this.goal;
  }

  useAbilities() {
    const ch = this.ch, g = this.game, c = ch.cmd, t = this.target;
    const vis = !!(t && t.alive && this.seen);
    const d = t ? Math.hypot(t.pos.x - ch.pos.x, t.pos.z - ch.pos.z) : 999;
    const low = ch.hp < ch.maxHp * 0.6;
    if (ch.mech) {
      // 骑在机甲上：Shift 震地践踏（出招规则在 mech.js 的 MECH.ai）与升空连招（见 mechBreath）；不会主动下机
      if (this.breath) return; // 正在升空连招：不出践踏
      const B = MECH.ai.breath;
      if (vis && this.breathCd <= 0 && ch.mech.wing >= B.wing && this.breathBack < B.back) return; // 连招准备好了、正在拉开距离：先不出践踏
      const ma = MECH.ai, cd = ch.mech.cd;
      if (cd[0] <= 0 && chance(this.s.abil * 0.55) && ma.ab[0](ch, g, vis ? t : null, d, vis, low)) c.ab[0] = true;
      return;
    }
    const ai = ch.cls.ai;
    for (let i = 0; i < 2; i++) {
      if (ch.abCd[i] > 0 || (i === 0 && ch.barrel) || !chance(this.s.abil * 0.55)) continue;
      const rule = ai.ab && ai.ab[i];
      if (rule && rule(ch, g, vis ? t : null, d, vis, low)) c.ab[i] = true;
    }
    if (ch.ult >= 100 && ai.ult && ai.ult(ch, g, vis ? t : null, d, vis, low)) c.ult = true;
    if (ai.mech && ch.mechCd <= 0 && !ch.dash && ai.mech(ch, g, vis ? t : null, d, vis, low)) c.mech = true; // 机甲空投
  }
}

/** Boss：缓慢逼近生命之树，抡锤近战、投掷炸药桶、血量降到 2/3 与 1/3 时召唤援军 */
export class BossBrain extends BotBrain {
  constructor(ch, game) { super(ch, game); this.structBias = -6; this.barrelT = 6; this.summons = 0; }
  reset() { super.reset(); this.barrelT = 6; }
  update(dt) {
    const ch = this.ch, g = this.game, c = ch.cmd;
    c.move.set(0, 0); c.jump = false; c.sprint = false; c.fire = false; c.ads = false; c.reload = false;
    if (ch.st.stunT > 0) { c.aimYaw = ch.yaw; c.aimPitch = ch.pitch; return; }
    this.thinkT -= dt;
    if (this.thinkT <= 0) { this.thinkT = 0.25; this.think(); }
    if (!this.seen) this.seenT += dt;
    const frac = ch.hp / ch.maxHp;
    if ((this.summons === 0 && frac < 0.66) || (this.summons === 1 && frac < 0.33)) { this.summons++; AB.bossSummon(ch, g); }
    const t = this.target && this.target.alive ? this.target : null;
    let mvx = 0, mvz = 0;
    if (t) {
      const dx = t.pos.x - ch.pos.x, dz = t.pos.z - ch.pos.z, d = Math.hypot(dx, dz) || 1;
      const reach = 3.2 + t.hitR;
      if (d > reach) {
        const pv = this.followPath(t.pos, dt);
        if (pv) { mvx = pv.x; mvz = pv.z; } else { mvx = dx / d; mvz = dz / d; }
      }
      const ty = Math.atan2(dx, dz);
      ch.yaw = turnToward(ch.yaw, ty, 2.4 * dt);
      if (d < 5.2 + t.hitR && Math.abs(angleDelta(ch.yaw, ty)) < 0.4) c.fire = true;
      this.barrelT -= dt;
      if (this.barrelT <= 0 && this.seen && d > 8 && d < 48) { this.barrelT = 5.5; AB.bossBarrels(ch, g, t); }
    }
    ch.pitch = 0;
    c.aimYaw = ch.yaw; c.aimPitch = 0;
    ch.chest(c.aimOrigin);
    ch.aimDir(_d);
    const dist = t ? Math.hypot(t.pos.x - ch.pos.x, t.pos.z - ch.pos.z) : 10;
    c.aimPoint.copy(c.aimOrigin).addScaledVector(_d, Math.max(2, dist));
    this.stuckT += dt;
    if (this.stuckT > 1) {
      if (Math.hypot(ch.pos.x - this.stuckPos.x, ch.pos.z - this.stuckPos.z) < 0.3 && Math.hypot(mvx, mvz) > 0.3) { this.sideT = 1; this.sideDir = chance(0.5) ? 1 : -1; this.repathT = 0; this.path = null; }
      this.stuckPos.copy(ch.pos); this.stuckT = 0;
    }
    if (this.sideT > 0) { this.sideT -= dt; const l = Math.hypot(mvx, mvz) || 1, ox = mvx / l, oz = mvz / l; mvx = -oz * this.sideDir; mvz = ox * this.sideDir; }
    c.move.set(mvx, mvz);
  }
}
