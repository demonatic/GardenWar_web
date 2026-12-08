// 持续区域（治疗/水雾/风暴）、可部署物（地雷、盾墙）与补给品
import * as THREE from 'three';
import { buildProp, addFuse } from './rigs.js';
import { cherryMesh, spudProp, dynamiteMesh } from './projectiles.js';
import { raycast, groundAt } from './physics.js';
import { rand, clamp, TAU, BLAST_TIERS } from './util.js';
import { C } from './fx.js';

const _v = new THREE.Vector3(), _a = new THREE.Vector3(), _b = new THREE.Vector3(), _c = new THREE.Vector3(), _d = new THREE.Vector3(), _t = new THREE.Vector3(), _s = new THREE.Vector3();
const ZC = { mist: 0x8fe0ff, heal: 0x8fe8a0 };
// 无人机盘旋参数：环绕半径、离目标脚下的高度、角速度（弧度/秒）、最高飞行速度（米/秒）
const ORB_R = 5.5, ORB_H = 4.2, ORB_W = 1.15, DRONE_V = 11;
// 无人机：血量（打光就炸）；命中体是一个跟着机身走的竖直圆柱（半径、向下 / 向上的半高）。
// 只挡敌方的子弹和光束（shoot），不挡视线（sight）和走位（move），同队的子弹直接穿过
const DRONE_HP = 60, DRONE_HIT_R = 0.55, DRONE_HIT_DN = 0.32, DRONE_HIT_UP = 0.3;
// 洋葱飞行器：巡航速度（米/秒）、巡航高度（高于屋脊）、投下土豆地雷的间隔（秒）
const ONION_V = 13, ONION_ALT = 15.5, ONION_DROP = 0.5;
// 土豆地雷：本体中心离地高度（米，土堆正好埋住下半截）、落地后多久引爆（秒）；
// 爆炸半径、伤害、击退、颜色，以及冲击波（屏幕折射）的强度
const SPUD_REST = 0.2, SPUD_FUSE = 1, SPUD_SPLASH = { r: 4.5, dmg: 85, knock: 7, up: 6, hex: 0xffb040, shock: 0.03, tiers: BLAST_TIERS };

// 彩虹连接：7 条色带组成的一条面向镜头的弧形光带（二次贝塞尔），每帧更新顶点
const RAINBOW = [0xff3b30, 0xff9500, 0xffd60a, 0x34c759, 0x32ade6, 0x4f5bd5, 0xaf52de];
const LINK_SEG = 14, LINK_W = 0.06;
const LINK_MAT = new THREE.MeshBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide, toneMapped: false });

class RainbowLink {
  constructor(scene) {
    const n = (LINK_SEG + 1) * 7 * 2;
    this.pos = new Float32Array(n * 3);
    const col = new Float32Array(n * 3), idx = [], c = new THREE.Color();
    for (let i = 0; i <= LINK_SEG; i++) {
      for (let k = 0; k < 7; k++) {
        c.set(RAINBOW[k]);
        for (let s = 0; s < 2; s++) { const v = ((i * 7 + k) * 2 + s) * 3; col[v] = c.r; col[v + 1] = c.g; col[v + 2] = c.b; }
        if (i < LINK_SEG) { const a = (i * 7 + k) * 2; idx.push(a, a + 1, a + 14, a + 1, a + 15, a + 14); }
      }
    }
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.BufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage));
    g.setAttribute('color', new THREE.BufferAttribute(col, 3));
    g.setIndex(idx);
    this.mesh = new THREE.Mesh(g, LINK_MAT);
    this.mesh.frustumCulled = false; this.mesh.renderOrder = 5;
    scene.add(this.mesh);
  }
  /** a→b 的弧线，拱高 h；time 用来做流动的波浪 */
  update(ax, ay, az, bx, by, bz, cam, time, h) {
    const mx = (ax + bx) / 2, my = (ay + by) / 2 + h, mz = (az + bz) / 2;
    for (let i = 0; i <= LINK_SEG; i++) {
      const t = i / LINK_SEG, u = 1 - t;
      const px = u * u * ax + 2 * u * t * mx + t * t * bx, py = u * u * ay + 2 * u * t * my + t * t * by, pz = u * u * az + 2 * u * t * mz + t * t * bz;
      // 切线
      let tx = 2 * u * (mx - ax) + 2 * t * (bx - mx), ty = 2 * u * (my - ay) + 2 * t * (by - my), tz = 2 * u * (mz - az) + 2 * t * (bz - mz);
      // 面向镜头：side = tangent × (cam - p)
      const vx = cam.x - px, vy = cam.y - py, vz = cam.z - pz;
      let sx = ty * vz - tz * vy, sy = tz * vx - tx * vz, sz = tx * vy - ty * vx;
      const sl = Math.hypot(sx, sy, sz) || 1;
      sx /= sl; sy /= sl; sz /= sl;
      const wave = Math.sin(t * 9 - time * 5) * 0.05 * Math.sin(t * Math.PI);
      for (let k = 0; k < 7; k++) {
        for (let s = 0; s < 2; s++) {
          const o = (k - 3.5 + s) * LINK_W + wave;
          const v = ((i * 7 + k) * 2 + s) * 3;
          this.pos[v] = px + sx * o; this.pos[v + 1] = py + sy * o; this.pos[v + 2] = pz + sz * o;
        }
      }
    }
    this.mesh.geometry.attributes.position.needsUpdate = true;
  }
  dispose() { this.mesh.removeFromParent(); this.mesh.geometry.dispose(); }
}

export class ZoneSystem {
  constructor(game) {
    this.game = game; this.list = [];
    const geo = new THREE.RingGeometry(0.94, 1, 56).rotateX(-Math.PI / 2);
    this.rings = [];
    for (let i = 0; i < 16; i++) {
      const m = new THREE.Mesh(geo, new THREE.MeshBasicMaterial({
        color: 0xffffff, transparent: true, opacity: 0.5, depthWrite: false, toneMapped: false, side: THREE.DoubleSide, blending: THREE.AdditiveBlending,
      }));
      m.visible = false; m.renderOrder = 3;
      game.scene.add(m);
      this.rings.push(m);
    }
  }
  add(o) {
    const z = {
      kind: o.kind, x: o.x || 0, y: o.y || 0, z: o.z || 0, r: o.r, t: o.t, t0: o.t, team: o.team, owner: o.owner,
      dps: o.dps || 0, hps: o.hps || 0, slow: o.slow || null, noSelf: !!o.noSelf,
      follow: o.follow || null, acc: 0, emit: 0, pulse: 0, ring: null, mesh: null,
    };
    // 豌豆风暴不要硬边的地面环：改用周期性向外扩散的软边气浪（见 update）
    if (z.kind !== 'storm') {
      z.ring = this.rings.find((m) => !m.visible) || null;
      if (z.ring) { z.ring.visible = true; z.ring.material.color.set(ZC[z.kind] || 0xffffff); }
    }
    if (o.mesh) { z.mesh = buildProp(o.mesh); z.mesh.position.set(z.x, z.y, z.z); this.game.scene.add(z.mesh); }
    this.list.push(z);
    return z;
  }
  update(dt) {
    const g = this.game;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const z = this.list[i];
      z.t -= dt;
      if (z.follow) {
        if (!z.follow.alive) z.t = 0;
        else { z.x = z.follow.pos.x; z.z = z.follow.pos.z; z.y = z.follow.pos.y; }
      }
      if (z.t <= 0) { this.end(z); this.remove(i); continue; }
      z.acc += dt;
      if (z.acc >= 0.25) { z.acc -= 0.25; this.tick(z); }
      this.emit(z, dt);
      if (z.kind === 'storm') {
        // 风暴的边界：一圈圈向外扩散的软边气浪
        z.pulse -= dt;
        if (z.pulse <= 0) { z.pulse = 1.1; g.fx.shock(_v.set(z.x, z.y, z.z), 0.5, z.r, 0.9, 0x8fe05a, 0.5); }
      }
      if (z.ring) {
        const k = Math.min(1, z.t / 0.6, (z.t0 - z.t) / 0.25);
        z.ring.position.set(z.x, z.y + 0.07, z.z);
        z.ring.scale.set(z.r, 1, z.r);
        z.ring.material.opacity = 0.42 * k * (0.8 + 0.2 * Math.sin(g.time * 5));
      }
      if (z.mesh) { z.mesh.rotation.y += dt * 0.8; z.mesh.scale.setScalar(1 + 0.06 * Math.sin(g.time * 4)); }
    }
  }
  tick(z) {
    const g = this.game, r2 = z.r * z.r;
    for (const c of g.chars) {
      if (!c.alive) continue;
      const dx = c.pos.x - z.x, dz = c.pos.z - z.z;
      if (dx * dx + dz * dz > r2 || Math.abs(c.pos.y - z.y) > 4) continue;
      if (c.team === z.team) {
        if (z.hps && !(z.noSelf && c === z.owner)) { c.heal(z.hps * 0.25, z.owner); if (z.kind === 'storm') g.fx.heal(c.pos, 0x8fe05a, 1); }
      } else {
        if (z.dps) c.takeDamage(z.dps * 0.25, z.owner, { kind: 'zone' });
        if (z.slow) c.slow(0.4, z.slow);
      }
    }
  }
  emit(z, dt) {
    const fx = this.game.fx, t = this.game.time;
    z.emit += dt * (z.kind === 'storm' ? 130 : 40);
    while (z.emit >= 1) {
      z.emit -= 1;
      const a = rand(TAU), r = Math.sqrt(Math.random()) * z.r;
      const x = z.x + Math.cos(a) * r, zz = z.z + Math.sin(a) * r;
      if (z.kind === 'mist') {
        fx.p({ add: true, x, y: z.y + rand(0.1, 1.4), z: zz, vy: rand(0.6, 1.6), life: rand(0.6, 1.1), s0: 0.4, s1: 0.05, c0: [0.55, 0.9, 1, 0.7] });
      } else if (z.kind === 'heal') {
        fx.p({ add: true, x, y: z.y + rand(0.1, 1), z: zz, vy: rand(0.8, 2), life: rand(0.6, 1), s0: 0.28, s1: 0.02, c0: [0.55, 1, 0.65, 0.9] });
      } else if (z.kind === 'storm') {
        // 豌豆风暴：一圈绕着主人旋转的豌豆和叶片（实体的浅豌豆绿：和草坪同色的深绿在草地上根本看不见），外加几道亮绿的光
        const rr = z.r * (0.45 + 0.5 * Math.random()), c = Math.cos(a), s = Math.sin(a), y = z.y + rand(0.2, 2.2);
        if (Math.random() < 0.55) fx.p({ add: false, x: z.x + c * rr, y, z: z.z + s * rr, vx: -s * 7.5, vz: c * 7.5, vy: rand(-0.3, 0.6), life: rand(0.5, 0.8), s0: rand(0.2, 0.34), s1: 0.08, c0: Math.random() < 0.5 ? [0.66, 0.94, 0.36, 0.95] : [0.86, 0.97, 0.46, 0.95] });
        else fx.p({ add: true, x: z.x + c * rr, y, z: z.z + s * rr, vx: -s * 7.5, vz: c * 7.5, vy: rand(-0.3, 0.6), life: 0.55, s0: 0.5, s1: 0.05, c0: [0.6, 1, 0.4, 0.85] });
      }
    }
  }
  /** 区域自然结束时的收尾：风暴在主人身上飘起一小团光点并响一声提示音 */
  end(z) {
    if (z.kind === 'storm') { if (z.follow && z.follow.alive) z.follow.endCue(0x8fe05a); }
  }


  remove(i) {
    const z = this.list[i];
    // 风暴结束（自然结束、主人阵亡或对局重置）：身上的雷电跟着熄灭；同一主人还有别的风暴区域时先留着
    if (z.kind === 'storm' && z.follow && !this.list.some((x) => x !== z && x.kind === 'storm' && x.follow === z.follow)) z.follow.charged = false;
    if (z.ring) z.ring.visible = false;
    if (z.mesh) { z.mesh.removeFromParent(); z.mesh.traverse((o) => { if (o.isMesh) o.geometry.dispose(); }); }
    this.list.splice(i, 1);
  }
  clear() { while (this.list.length) this.remove(this.list.length - 1); }
}

/** 建筑工的黄色炸药：三根黄色炸药棒捆成一捆 + 一根会烧短的引信（白棉线） */
function dynamiteProp() {
  const g = new THREE.Group();
  g.add(dynamiteMesh());
  addFuse(g, { x: 0, y: 0.72, z: 0, len: 0.6, rx: 0.3, rz: 0.25, color: 0xe9e6dc });
  return g;
}

/** 落地后的樱桃炸弹：和飞行时一模一样的樱桃 + 一根会烧短的引信 */
function cherryProp() {
  const g = new THREE.Group();
  g.add(cherryMesh());
  addFuse(g, { x: 0, y: 0.63, z: 0, len: 0.56, rx: 0.35, rz: 0.3 });
  return g;
}

/** 土豆地雷落地：埋进土里，原地等 1 秒再炸。砸在墙上（或没撞到东西就超时了）就落到下面的地面 */
function spudLand(g, p, team, owner, why, nx, ny, nz) {
  let x = p.x, y = p.y, z = p.z;
  if (why !== 'world') y = groundAt(g.world.cols, x, z, p.y, 0.2, team);
  else if (ny < 0.5) { x += nx * 0.5; z += nz * 0.5; y = groundAt(g.world.cols, x, z, p.y, 0.2, team); }
  y = Math.max(0, y);
  g.deploy.add({ kind: 'spud', x, y, z, team, owner, t: SPUD_FUSE, splash: SPUD_SPLASH });
  g.fx.dust(_v.set(x, y, z), 5);
  g.audio.play('mine', _v.set(x, y + 0.5, z), 0.7);
}

export class DeploySystem {
  constructor(game) {
    this.game = game; this.list = [];
    // 彩虹光带是「向日葵花盆」用到时才创建的：先在场景里放一条隐藏的，着色器在加载阶段就编译好（见 game.warmup）
    this.linkWarm = new RainbowLink(game.scene);
    this.linkWarm.mesh.visible = false;
  }
  add(o) {
    const g = this.game;
    const d = { kind: o.kind, x: o.x, y: o.y || 0, z: o.z, team: o.team, owner: o.owner, t: o.t || 0, hp: o.hp || 0, col: null, mesh: null, arm: o.arm || 0, trigger: o.trigger || 0, r: o.r || 0, dmg: o.dmg || 0, hps: o.hps || 0, mul: o.mul || 1, acc: 0, who: [], links: new Map() };
    if (o.kind === 'mine') {
      const mine = this.list.filter((e) => e.kind === 'mine' && e.owner === o.owner);
      if (mine.length >= 3) this.remove(mine[0]);
      d.mesh = buildProp('mine');
      d.mesh.position.set(d.x, d.y, d.z);
    } else if (o.kind === 'sunpot') {
      // 同一个向日葵最多同时存在 2 盆
      const pots = this.list.filter((e) => e.kind === 'sunpot' && e.owner === o.owner);
      if (pots.length >= 2) this.remove(pots[0]);
      d.mesh = buildProp('sunpot');
      d.mesh.position.set(d.x, d.y, d.z);
    } else if (o.kind === 'drone') {
      // 同一个船长最多同时有 1 架无人机
      for (const e of this.list.filter((x) => x.kind === 'drone' && x.owner === o.owner)) this.remove(e);
      d.mesh = buildProp('drone');
      d.mesh.position.set(d.x, d.y, d.z);
      d.mesh.rotation.order = 'YXZ';
      // 从手边沿弧线丢到悬停点 (hx,hy,hz)；悬停点只是没有目标时的待命位置
      d.sx = d.x; d.sy = d.y; d.sz = d.z;
      d.hx = o.hx === undefined ? d.x : o.hx; d.hy = o.hy === undefined ? d.y : o.hy; d.hz = o.hz === undefined ? d.z : o.hz;
      d.bx = d.hx; d.by = d.hy; d.bz = d.hz;
      d.arm = 0.7; d.armT = 0.7; d.acc = 0.2; d.who = null;
      d.orbT = null; d.orb = 0; d.dir = Math.random() < 0.5 ? -1 : 1; d.blk = 0; d.lost = 0; d.tiltX = 0; d.tiltZ = 0;
      // 可以被打爆：血量 + 命中体（弹道撞上命中体时调用 d.damage）
      d.hp = d.max = DRONE_HP; d.flash = 0;
      d.col = g.world.cols.cyl(d.x, d.z, DRONE_HIT_R, d.y - DRONE_HIT_DN, d.y + DRONE_HIT_UP, { move: false, sight: false, team: d.team, ref: d });
      d.damage = (amount) => this.hurtDrone(d, amount);
    } else if (o.kind === 'cherry') {
      // 落地后不会立刻爆炸：原地点燃引信，t 秒后炸（引信长度 = 剩余时间比例）
      d.mesh = cherryProp();
      d.mesh.position.set(d.x, d.y, d.z);
      d.t0 = d.t; d.splash = o.splash;
    } else if (o.kind === 'dynamite') {
      // 原地丢下的黄色炸药：和樱桃一样点燃引信，t 秒后炸（引信长度 = 剩余时间比例）
      d.mesh = dynamiteProp();
      d.mesh.position.set(d.x, d.y + 0.9, d.z);
      d.t0 = d.t; d.splash = o.splash;
    } else if (o.kind === 'onion') {
      // 洋葱飞行器：从仙人掌头顶出发，沿 (dx,dz) 笔直飞到地图尽头
      d.mesh = buildProp('onion');
      d.mesh.position.set(d.x, d.y, d.z);
      d.mesh.rotation.y = Math.atan2(o.dx, o.dz);
      d.dx = o.dx; d.dz = o.dz; d.age = 0; d.drop = 0.5;
    } else if (o.kind === 'spud') {
      // 土豆地雷：落地后不会立刻爆炸，原地等 t 秒（引信灯越闪越快）再炸
      d.mesh = spudProp();
      d.mesh.position.set(d.x, d.y, d.z);
      d.mesh.rotation.y = rand(TAU);
      d.t0 = d.t; d.splash = o.splash;
    }
    g.scene.add(d.mesh);
    this.list.push(d);
    return d;
  }
  update(dt) {
    const g = this.game;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const d = this.list[i];
      if (d.kind === 'mine') {
        d.arm -= dt;
        if (d.arm <= 0) {
          d.mesh.scale.setScalar(1 + 0.12 * Math.sin(g.time * 9));
          for (const c of g.chars) {
            if (!c.alive || c.team === d.team) continue;
            const dx = c.pos.x - d.x, dz = c.pos.z - d.z;
            if (dx * dx + dz * dz < d.trigger * d.trigger) {
              g.explode(_v.set(d.x, d.y + 0.2, d.z), d.r, d.dmg, d.team, d.owner, { knock: 6, up: 4 });
              this.remove(d);
              break;
            }
          }
        }
      } else if (d.kind === 'sunpot') {
        d.t -= dt;
        if (d.t <= 0) { g.fx.burst(d.x, d.y + 0.8, d.z, 14, { speed: [1, 4], up: 1, life: [0.3, 0.7], size: [0.2, 0.45], c0: C(0xffd23a, 0.9), grav: 6 }); this.remove(d); continue; }
        d.mesh.rotation.y += dt * 0.9;
        d.mesh.position.y = d.y + Math.abs(Math.sin(g.time * 2.2 + d.x)) * 0.05;
        d.acc += dt;
        if (d.acc >= 0.25) {
          d.acc -= 0.25;
          d.who.length = 0;
          for (const c of g.chars) {
            if (!c.alive || c.team !== d.team) continue;
            const dx = c.pos.x - d.x, dz = c.pos.z - d.z;
            if (dx * dx + dz * dz > d.r * d.r || Math.abs(c.pos.y - d.y) > 4) continue;
            d.who.push(c);
            c.heal(d.hps * 0.25, d.owner);
            c.link(0.6, d.mul);
            g.fx.heal(c.pos, 0x8fe8a0, 1);
          }
          if (d.who.length && Math.random() < 0.7) g.audio.play('heal', _v.set(d.x, d.y + 1, d.z), 0.35, 1.4);
        }
        // 彩虹光带：连到花盆里的向日葵与每个队友
        for (const c of d.who) {
          if (!c.alive) continue;
          let l = d.links.get(c);
          if (!l) { l = new RainbowLink(g.scene); d.links.set(c, l); }
          c.chest(_b);
          l.update(d.x, d.y + 1.3, d.z, _b.x, _b.y, _b.z, g.camera.position, g.time, 0.7 + Math.hypot(_b.x - d.x, _b.z - d.z) * 0.1);
        }
        for (const [c, l] of d.links) {
          if (c.alive && d.who.includes(c)) continue;
          l.dispose(); d.links.delete(c);
        }
        if (Math.random() < dt * 14) {
          g.fx.p({ add: true, x: d.x + rand(-0.5, 0.5), y: d.y + 1.1, z: d.z + rand(-0.5, 0.5), vy: rand(0.5, 1.3), life: 0.8, s0: 0.22, s1: 0.02, c0: [1, 0.85, 0.3, 0.9] });
        }
        if (d.t < 2) d.mesh.visible = Math.sin(d.t * 14) > -0.4;
      } else if (d.kind === 'cherry') {
        d.t -= dt;
        const k = Math.max(0, d.t / d.t0);
        // 刚落地时弹一下；越接近爆炸，抖得越明显
        const age = d.t0 - d.t, hop = Math.min(1, age / 0.3);
        d.mesh.position.y = d.y + Math.abs(Math.sin(hop * Math.PI)) * 0.22 * (1 - hop);
        d.mesh.rotation.z = Math.sin(g.time * 30) * 0.06 * (1 - k);
        // 引信燃烧：绳子跟着倒计时烧短，火星 / 火苗 / 烟跟着绳头走
        g.fx.fuse(d.mesh, k, dt);
        if (d.t <= 0) {
          const s = d.splash;
          g.explode(_v.set(d.x, d.y + 0.2, d.z), s.r, s.dmg, d.team, d.owner, { knock: s.knock, up: s.up, hex: s.hex, sfx: s.sfx, tiers: s.tiers, zap: s.zap });
          this.remove(d);
          continue;
        }
      } else if (d.kind === 'dynamite') {
        d.t -= dt;
        const k = Math.max(0, d.t / d.t0), age = d.t0 - d.t;
        // 刚从手里丢下：落地前自由下落；越接近爆炸，抖得越明显
        const fall = Math.max(0, 1 - age / 0.22);
        d.mesh.position.y = d.y + fall * fall * 0.9;
        d.mesh.rotation.z = Math.sin(g.time * 34) * 0.07 * (1 - k);
        // 引信燃烧：绳子跟着倒计时烧短，火星 / 火苗 / 烟跟着绳头走
        g.fx.fuse(d.mesh, k, dt);
        if (d.t <= 0) {
          const s = d.splash;
          g.explode(_v.set(d.x, d.y + 0.3, d.z), s.r, s.dmg, d.team, d.owner, { knock: s.knock, up: s.up, hex: s.hex, sfx: s.sfx, tiers: s.tiers, zap: s.zap, shock: s.shock, shockDur: s.shockDur, shockReach: s.shockReach });
          this.remove(d);
          continue;
        }
      } else if (d.kind === 'onion') {
        d.t -= dt; d.age += dt;
        const m = d.mesh.position, b = g.world.bounds;
        // 飞到地图尽头（或主人阵亡）就冒一团烟消失
        if (d.t <= 0 || !d.owner || !d.owner.alive || m.x < b.minX - 1.5 || m.x > b.maxX + 1.5 || m.z < b.minZ - 1.5 || m.z > b.maxZ + 1.5) {
          g.fx.burst(m.x, m.y, m.z, 16, { speed: [1, 5], life: [0.3, 0.7], size: [0.4, 0.9], c0: [0.95, 0.9, 0.85, 0.7], drag: 2 });
          g.audio.play('poof', m, 0.8, 0.8);
          this.remove(d);
          continue;
        }
        // 巡航高度高于屋脊；起飞先爬升，前方被房子 / 树挡住就原地抬高
        const step = ONION_V * dt;
        const blocked = !!raycast(g.world.cols, m.x, m.y, m.z, d.dx, 0, d.dz, step + 1.8, 0, d.team);
        if (m.y < ONION_ALT) m.y = Math.min(ONION_ALT, m.y + (blocked ? 24 : 11) * dt);
        if (!blocked) { m.x += d.dx * step; m.z += d.dz * step; }
        d.x = m.x; d.y = m.y; d.z = m.z;
        if (d.mesh.userData.spin) d.mesh.userData.spin(dt, g.time);
        d.mesh.rotation.x = 0.1 + Math.sin(g.time * 3.1) * 0.03;
        // 一路投下土豆地雷
        d.drop -= dt;
        if (d.drop <= 0) {
          d.drop += ONION_DROP;
          g.projectiles.spawn({
            kind: 'spud', x: m.x, y: m.y - 1.7, z: m.z, dx: 0, dy: -1, dz: 0, speed: 3, gravity: 16, life: 4,
            damage: 0, team: d.team, owner: d.owner, radius: 0.3, worldOnly: true, trail: 0xf5e6b8,
            onEnd: (p, why, nx, ny, nz) => spudLand(g, p, d.team, d.owner, why, nx, ny, nz),
          });
        }
      } else if (d.kind === 'spud') {
        d.t -= dt;
        const k = Math.max(0, 1 - d.t / d.t0), age = d.t0 - d.t;
        // 刚落地时从土里弹起来；越接近引爆抖得越厉害，引信灯越闪越快
        const up = Math.min(1, age / 0.14);
        d.mesh.position.y = d.y + SPUD_REST * up + Math.abs(Math.sin(up * Math.PI)) * 0.14;
        d.mesh.rotation.z = Math.sin(g.time * 46) * 0.05 * k;
        d.mesh.userData.lamp.scale.setScalar(1 + 0.4 * Math.max(0, Math.sin(k * k * 44)));
        if (d.t <= 0) {
          const s = d.splash;
          g.explode(_v.set(d.x, d.y + 0.3, d.z), s.r, s.dmg, d.team, d.owner, { knock: s.knock, up: s.up, hex: s.hex, shock: s.shock, tiers: s.tiers });
          g.fx.shock(_v.set(d.x, d.y, d.z), 0.5, s.r * 1.6, 0.5, 0xfff0c8, 0.7); // 冲击波：贴地扩散的一圈软边气浪
          this.remove(d);
          continue;
        }
      } else if (d.kind === 'drone') {
        d.t -= dt;
        const o = d.owner, m = d.mesh.position;
        if (d.t <= 0 || !o || !o.alive) {
          g.fx.burst(m.x, m.y, m.z, 12, { speed: [1, 4], life: [0.2, 0.5], size: [0.15, 0.35], c0: [1, 0.75, 0.4, 0.9], add: true, grav: 5 });
          g.audio.play('poof', m, 0.7);
          this.remove(d);
          continue;
        }
        // 锁敌：咬住当前目标，直到它阵亡 / 超出 24 米 / 被掩体挡住超过 1.2 秒，再找最近的
        let tgt = d.who && d.who.alive && !d.who.burrow && d.who.team !== d.team ? d.who : null, los = false;
        if (tgt) {
          tgt.chest(_t);
          los = _t.distanceToSquared(m) <= 576 && g.hasLOS(m, _t, d.team, 0);
          d.lost = los ? 0 : d.lost + dt;
          if (d.lost > 1.2) tgt = null;
        }
        if (!tgt) {
          let bd = 576;
          for (const c of g.chars) {
            if (!c.alive || c.burrow || c.team === d.team) continue;
            const dx = c.pos.x - m.x, dy = c.pos.y + 1 - m.y, dz = c.pos.z - m.z, dd = dx * dx + dy * dy + dz * dz;
            if (dd >= bd) continue;
            if (!g.hasLOS(m, c.chest(_t), d.team, 0)) continue;
            bd = dd; tgt = c;
          }
          d.who = tgt; d.lost = 0;
          if (tgt) { tgt.chest(_t); los = true; }
        }
        // 丢出阶段沿弧线飞到悬停点；之后有目标就飞到它身边绕着它盘旋，没有目标就回悬停点待命
        let vx = 0, vz = 0;
        if (d.arm > 0) {
          d.arm -= dt;
          const k = 1 - Math.max(0, d.arm) / d.armT, e = 1 - (1 - k) * (1 - k);
          m.set(d.sx + (d.hx - d.sx) * e, d.sy + (d.hy - d.sy) * e + Math.sin(k * Math.PI) * 1.3, d.sz + (d.hz - d.sz) * e);
          d.bx = m.x; d.by = m.y; d.bz = m.z;
        } else {
          let px = d.hx, py = d.hy, pz = d.hz;
          if (tgt) {
            // 换目标时从当前所在的方位开始绕，飞过去正好是「迎面」贴上敌人
            if (d.orbT !== tgt) { d.orbT = tgt; d.orb = Math.atan2(d.bx - tgt.pos.x, d.bz - tgt.pos.z); }
            px = tgt.pos.x + Math.sin(d.orb) * ORB_R; pz = tgt.pos.z + Math.cos(d.orb) * ORB_R; py = tgt.pos.y + ORB_H;
            // 环绕点落进房子 / 树篱里就沿弧线退回来（一次退 1.5 秒 ≈ 100°），在空旷的一侧来回盘旋
            if (g.hasLOS(_v.set(px, py - 0.17, pz), _t, d.team, 0) && d.blk <= 0) { d.orb += d.dir * ORB_W * dt; d.blk = 0; }
            else { if (d.blk <= 0) d.blk = 1.5; d.blk -= dt; d.orb -= d.dir * ORB_W * dt; }
            // 航线被挡住就抬高越过去（最多抬高 7.5 米），还是过不去就原地等
            let lift = 0, ok = g.hasLOS(_b.set(d.bx, d.by, d.bz), _v.set(px, py, pz), d.team, 0);
            for (let i = 0; i < 3 && !ok; i++) { lift += 2.5; ok = g.hasLOS(_b, _v.set(px, py + lift, pz), d.team, 0); }
            if (ok) py += lift; else { px = d.bx; py = d.by; pz = d.bz; }
          } else d.orbT = null;
          // 指数逼近 + 限速
          const k = 1 - Math.exp(-dt * 3.2);
          let nx = d.bx + (px - d.bx) * k, ny = d.by + (py - d.by) * k, nz = d.bz + (pz - d.bz) * k;
          const sx = nx - d.bx, sy = ny - d.by, sz = nz - d.bz, sl = Math.hypot(sx, sy, sz), cap = DRONE_V * dt;
          if (sl > cap) { const s = cap / sl; nx = d.bx + sx * s; ny = d.by + sy * s; nz = d.bz + sz * s; }
          vx = (nx - d.bx) / dt; vz = (nz - d.bz) / dt;
          d.bx = nx; d.by = ny; d.bz = nz;
          m.set(nx, ny + Math.sin(g.time * 2.4 + d.hx) * 0.12, nz);
        }
        d.x = m.x; d.y = m.y; d.z = m.z;
        if (d.col) { d.col.x = m.x; d.col.z = m.z; d.col.y0 = m.y - DRONE_HIT_DN; d.col.y1 = m.y + DRONE_HIT_UP; } // 命中体跟着机身走
        if (d.flash > 0) { d.flash = Math.max(0, d.flash - dt); d.mesh.scale.setScalar(1 + d.flash * 0.6); } // 挨打时机身鼓一下
        if (d.mesh.userData.spin) d.mesh.userData.spin(dt, g.time);
        // 姿态：机头始终对着目标，飞行时前倾、绕行时侧倾
        const sm = Math.min(1, dt * 6);
        if (tgt) {
          const yaw = Math.atan2(_t.x - m.x, _t.z - m.z), sn = Math.sin(yaw), cs = Math.cos(yaw);
          d.mesh.rotation.y = yaw;
          d.tiltX += (clamp((vx * sn + vz * cs) * 0.045, -0.3, 0.3) - d.tiltX) * sm;
          d.tiltZ += (clamp((vz * sn - vx * cs) * 0.045, -0.3, 0.3) - d.tiltZ) * sm;
        } else {
          d.mesh.rotation.y += dt * 1.2; // 没有目标时缓慢自转
          d.tiltX -= d.tiltX * sm; d.tiltZ -= d.tiltZ * sm;
        }
        d.mesh.rotation.x = d.tiltX; d.mesh.rotation.z = d.tiltZ;
        d.acc -= dt;
        if (tgt && los && d.arm <= 0) {
          // 持续激光：外层红色光束 + 亮芯，每 0.25 秒结算一次低伤害
          const ey = m.y - 0.17;
          g.fx.tracer(m.x, ey, m.z, _t.x, _t.y, _t.z, 0xff4a3a, 0.09, 0.05);
          g.fx.tracer(m.x, ey, m.z, _t.x, _t.y, _t.z, 0xffd2b0, 0.03, 0.05);
          if (d.acc <= 0) {
            d.acc = 0.25;
            tgt.takeDamage(2 * o.dmgMul(), o, { kind: 'laser', x: _t.x, y: _t.y, z: _t.z });
            g.fx.p({ add: true, x: _t.x, y: _t.y, z: _t.z, life: 0.08, s0: 0.4, s1: 0.15, c0: [1, 0.6, 0.4, 0.9] });
            g.audio.play('drone', m, 0.45);
          }
        } else if (!tgt) {
          if (d.acc < 0.2) d.acc = 0.2;
        }
        if (d.t < 1.5) d.mesh.visible = Math.sin(d.t * 14) > -0.4;
      }
    }
  }
  /** 无人机挨打：扣血、机身鼓一下；血量打光就当场炸掉（只是特效，不伤周围的人） */
  hurtDrone(d, amount) {
    if (d.hp <= 0) return;
    const g = this.game, m = d.mesh.position;
    d.hp -= Math.max(1, Math.round(amount));
    d.flash = 0.14;
    g.fx.burst(m.x, m.y, m.z, 3, { speed: [1, 4], life: [0.15, 0.3], size: [0.12, 0.28], c0: C(0xffd08a, 0.9), add: true });
    if (d.hp > 0) return;
    g.fx.explosion(m, 1.5, 0xffa030);
    g.fx.burst(m.x, m.y, m.z, 10, { speed: [2, 6], life: [0.5, 1], size: [0.12, 0.26], c0: [0.25, 0.25, 0.27, 1], grav: 12 }); // 碎片
    g.audio.play('explode', m, 0.6);
    this.remove(d);
  }
  remove(d) {
    const i = this.list.indexOf(d);
    if (i < 0) return;
    if (d.col) this.game.world.cols.remove(d.col);
    if (d.links) for (const l of d.links.values()) l.dispose();
    if (d.mesh) { d.mesh.removeFromParent(); d.mesh.traverse((o) => { if (o.isMesh) o.geometry.dispose(); }); }
    this.list.splice(i, 1);
  }
  clear() { while (this.list.length) this.remove(this.list[this.list.length - 1]); }
}

export class Pickups {
  constructor(game, spots) {
    this.game = game;
    this.list = spots.map(([x, z]) => {
      const mesh = buildProp('pickup');
      mesh.position.set(x, 1, z);
      game.scene.add(mesh);
      return { x, z, mesh, active: true, t: 0 };
    });
  }
  update(dt) {
    const g = this.game;
    for (const p of this.list) {
      if (p.active) {
        p.mesh.rotation.y += dt * 2;
        p.mesh.position.y = 1 + Math.sin(g.time * 3 + p.x) * 0.15;
        if (g.guest) continue; // 客人：补给品的有无由房主的快照决定
        for (const c of g.chars) {
          if (!c.alive || c.hp >= c.maxHp) continue;
          const dx = c.pos.x - p.x, dz = c.pos.z - p.z;
          if (dx * dx + dz * dz < 2.6 && c.pos.y < 2.6) {
            c.heal(c.maxHp * 0.45, null);
            p.active = false; p.t = 22; p.mesh.visible = false;
            g.audio.play('pickup', c.pos);
            g.fx.heal(c.pos, 0xff8fa8, 10);
            break;
          }
        }
      } else {
        p.t -= dt;
        if (p.t <= 0) { p.active = true; p.mesh.visible = true; }
      }
    }
  }
  reset() { for (const p of this.list) { p.active = true; p.t = 0; p.mesh.visible = true; } }
}
