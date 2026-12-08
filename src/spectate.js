// 阵亡后的观战模式：镜头自由飞行；画面两侧列出双方玩家，点击某个玩家切成第三人称跟随；可以隐藏全部界面，单击画面再叫回来
// 观战期间不重生；满 10 秒后角色交给 AI 托管（读秒接着走，复活后由电脑大脑代打），退出观战即可由玩家接管
import * as THREE from 'three';
import { raycast } from './physics.js';
import { angleDelta, clamp, damp, dirFromYawPitch, smooth } from './util.js';
import { FreeCam, FREE_LOOK } from './freecam.js';
import { face } from './hud.js';

const $ = (id) => (typeof document !== 'undefined' ? document.getElementById(id) : null);
/** 按钮点完就失焦：否则之后按空格 / 回车会再点一次 */
const blur = () => { const a = typeof document !== 'undefined' ? document.activeElement : null; if (a && a.blur) a.blur(); };

const FREE_FOV = 64; // 自由镜头的视野
// 跟随镜头：越肩取景（与 player.camera() 同一套：先向一侧平移，再向后拉，撞墙时缩短距离）
const FOLLOW_SIDE = 0.62, FOLLOW_BACK = 3.3, FOLLOW_UP = 0.3;
const ORBIT_HOLD = 1.5; // 鼠标绕看之后停手多久，镜头开始回到目标身后（秒）
const BLEND = 0.35;     // 自由镜头 → 跟随镜头的过渡时长（秒）
const DRAG_PX = 4;      // 按下到松开之间鼠标移动超过这么多像素算拖动，不算单击
const AI_TAKEOVER = 10; // 观战满这么多秒后，角色交给 AI 托管（见 manage）

const _d = new THREE.Vector3(), _p = new THREE.Vector3(), _t = new THREE.Vector3();
const _q = new THREE.Quaternion(), _m = new THREE.Matrix4(), _up = new THREE.Vector3(0, 1, 0);

export class SpectateMode {
  constructor(game) {
    this.g = game;
    this.active = false;
    this.noui = false;   // 全部界面已隐藏
    this.target = null;  // 正在跟随的角色；null = 自由镜头
    this.free = new FreeCam(); // 自由镜头（与截图模式共用同一套，见 freecam.js）
    this.zoom = 1;       // 跟随距离倍率（滚轮）
    this.fyaw = 0; this.fpitch = 0;     // 跟随镜头的朝向：跟着目标的瞄准方向转
    this.oyaw = 0; this.opitch = 0; this.orbitT = 0; // 鼠标绕看的偏移，以及停手了多久
    this.back = FOLLOW_BACK;           // 镜头实际后退的距离：被墙挤近时立刻缩短，离开后慢慢放回
    this.blend = 1;                    // 自由 → 跟随的过渡进度
    this.fromPos = new THREE.Vector3(); this.fromQuat = new THREE.Quaternion();
    this.mdx = 0; this.mdy = 0;        // 鼠标没锁定时拖动攒下的位移
    this.drag = null;
    this.syncT = 0;
    this.t = 0;                        // 已经观战了多久（秒）
    this.managed = false;              // 角色已交给 AI 托管（观战满 AI_TAKEOVER 秒）
    this.rows = new Map();             // 角色 id → 名单里的那一行
    this.root = $('spec');
    if (!this.root) return;
    this.eTop = $('specTop'); this.eTip = $('specTip'); this.eFree = $('specFree');
    this.eP = $('specP'); this.eZ = $('specZ');
    $('specFree').addEventListener('click', () => { blur(); this.setTarget(null); });
    $('specHide').addEventListener('click', () => { blur(); this.setNoui(true); });
    $('specExit').addEventListener('click', () => { blur(); this.exit(); });
    for (const box of [this.eP, this.eZ]) box.addEventListener('click', (ev) => {
      const row = ev.target.closest('.sp-row');
      const c = row && this.g.chars.find((x) => String(x.id) === row.dataset.id);
      if (c && c.alive) this.setTarget(c);
    });
    window.addEventListener('mousemove', (e) => this.onMove(e));
    window.addEventListener('mouseup', () => this.onUp());
    window.addEventListener('wheel', (e) => { if (this.active && this.target) this.zoom = clamp(this.zoom * (e.deltaY > 0 ? 1.12 : 1 / 1.12), 0.55, 3); }, { passive: true });
  }

  get pos() { return this.free.pos; }
  get vel() { return this.free.vel; }
  get yaw() { return this.free.yaw; }
  get pitch() { return this.free.pitch; }

  /** 进入观战：阵亡面板收起，从当前机位接手成自由镜头。活着、对局已结束、暂停或开场镜头期间不行 */
  enter() {
    const g = this.g, p = g.player, ch = p.ch;
    if (this.active || !ch || ch.alive || g.state !== 'playing' || g.over || g.paused || p.intro) return false;
    this.active = true;
    g.hud.pickOpen = false; // 阵亡面板收起：观战期间不显示读秒与职业卡片
    p.joinNow = false;      // 进来之前按过空格（读秒结束后立即加入）不算数
    this.free.adopt(g.camera);
    this.target = null; this.zoom = 1; this.oyaw = 0; this.opitch = 0; this.orbitT = 0; this.blend = 1;
    this.mdx = 0; this.mdy = 0; this.drag = null; this.syncT = 0;
    this.t = 0; this.managed = false;
    if (g.post) g.post.setDof(0);
    g.hud.root.classList.add('spec');
    if (this.root) this.root.classList.remove('hidden');
    if (g.input.locked) g.input.unlock(); // 放出鼠标好点两侧的名字（main.js 的 onLock 不会因此暂停）
    this.sync();
    return true;
  }

  /** 退出观战（V / Esc / 按钮）：角色还在阵亡就回到阵亡面板（鼠标已经放出来了，直接点选职业）；AI 正在代打就由玩家接管 */
  exit() {
    if (!this.active) return;
    const g = this.g, p = g.player, live = this.managed && p.ch && p.ch.alive;
    this.close();
    if (live) { p.takeOver(); g.input.lock(); return; } // 接管：镜头推到人物身后，鼠标锁回来接着打
    g.hud.pickOpen = true;
    g.input.unlock();
  }

  /** 观战满 10 秒：角色交给 AI 托管——读秒接着走，复活后由电脑大脑代打；观战镜头照旧，退出观战就能接管 */
  manage() {
    const g = this.g;
    if (this.managed || !this.active || g.guest) return; // 联机客人：角色由房主驱动，这边没法让电脑代打
    this.managed = true;
    g.autopilot(true);
    this.sync();
  }

  /** 收掉观战（任何原因：退出、重生、换人、对局结束）。鼠标的锁定 / 释放由调用方自己决定 */
  close() {
    if (!this.active) return;
    this.active = false;
    this.noui = false;
    if (typeof document !== 'undefined' && document.body) document.body.classList.remove('noui');
    this.target = null; this.drag = null; this.mdx = 0; this.mdy = 0;
    const g = this.g;
    if (this.managed) { // AI 托管中收掉观战：角色交还给玩家
      this.managed = false;
      g.autopilot(false);
      g.player.joinNow = false;
    }
    g.hud.root.classList.remove('spec');
    if (this.root) this.root.classList.add('hidden');
    // 复活推镜的注视点：当前机位正前方 10 米（见 PlayerController.onSpawn）
    g.camera.getWorldDirection(_d);
    g.player.focus.copy(g.camera.position).addScaledVector(_d, 10);
  }

  /** 隐藏 / 恢复全部界面。隐藏时锁定鼠标：移动鼠标直接转视角，单击画面恢复 */
  setNoui(on) {
    if (!this.active || on === this.noui) return;
    this.noui = on;
    if (typeof document !== 'undefined' && document.body) document.body.classList.toggle('noui', on);
    this.drag = null; this.mdx = 0; this.mdy = 0;
    if (on) this.g.input.lock(); else this.g.input.unlock();
  }

  /** 鼠标被放出来了（隐藏界面时按了 Esc）：界面跟着回来 */
  onUnlock() { if (this.active && this.noui) this.setNoui(false); }
  /** 鼠标被锁住了，但界面是显示着的（隐藏界面时发出的锁定请求迟到，界面已经先被单击叫回来了）：放出来 */
  onLock() { if (this.active && !this.noui && this.g.input.locked) this.g.input.unlock(); }

  /** 观战期间的按键（由 main.js 转过来）：其余按键一律不认 */
  onKey(code) {
    if (code === 'KeyV') this.exit();
    else if (code === 'KeyH') this.setNoui(!this.noui);
    else if (code === 'Escape') { if (this.noui) this.setNoui(false); else this.exit(); }
    else if (code === 'Tab') this.g.hud.scoreboard(true);
  }

  /** 在画面上按下鼠标（main.js 的 onMouseDown 转过来） */
  onCanvasDown(e) {
    if (!this.active) return;
    if (this.noui) {
      if (this.g.input.locked) { this.setNoui(false); return; } // 单击画面：界面回来
      this.drag = { x: e.clientX, y: e.clientY, travel: 0, click: true }; // 没能锁定鼠标：拖动转视角，没拖动的单击恢复界面
      return;
    }
    this.drag = { x: e.clientX, y: e.clientY, travel: 0, click: false };
  }
  onMove(e) {
    const d = this.drag;
    if (!d || !this.active || this.g.input.locked) return;
    const dx = e.clientX - d.x, dy = e.clientY - d.y;
    d.x = e.clientX; d.y = e.clientY; d.travel += Math.abs(dx) + Math.abs(dy);
    this.mdx += dx; this.mdy += dy;
  }
  onUp() {
    const d = this.drag;
    this.drag = null;
    if (d && d.click && d.travel <= DRAG_PX && this.active && this.noui) this.setNoui(false);
  }

  /** 锁定 / 解除跟随某个玩家。c 为空 = 回到自由镜头（从当前机位接着飞） */
  setTarget(c) {
    if (!this.active) return;
    if (c && (!c.alive || c.isStructure || c.remove)) return;
    if ((c || null) === this.target) return;
    const cam = this.g.camera;
    if (c) {
      this.fromPos.copy(cam.position); this.fromQuat.copy(cam.quaternion);
      this.blend = 0;
      this.fyaw = c.yaw; this.fpitch = c.pitch;
      this.oyaw = 0; this.opitch = 0; this.orbitT = 0; this.zoom = 1; this.back = FOLLOW_BACK;
    } else {
      this.free.adopt(cam);
    }
    this.target = c || null;
    this.sync();
  }

  /** 每帧更新镜头（game.step 在角色更新之后调用，镜头和人物是同一帧的位置） */
  update(dt) {
    if (!this.active) return;
    if (!this.managed && (this.t += dt) >= AI_TAKEOVER) this.manage();
    const g = this.g, inp = g.input;
    const mdx = this.mdx + (inp.locked ? inp.mdx : 0), mdy = this.mdy + (inp.locked ? inp.mdy : 0);
    this.mdx = 0; this.mdy = 0;
    const f = (inp.down('KeyW') || inp.down('ArrowUp') ? 1 : 0) - (inp.down('KeyS') || inp.down('ArrowDown') ? 1 : 0);
    const r = (inp.down('KeyD') || inp.down('ArrowRight') ? 1 : 0) - (inp.down('KeyA') || inp.down('ArrowLeft') ? 1 : 0);
    const u = (inp.down('Space') ? 1 : 0) - (inp.down('KeyC') ? 1 : 0);
    // 跟随期间按了移动键：解除跟随，从当前机位接着飞；目标阵亡 / 离场也一样
    let t = this.target;
    if (t && (f || r || u || !t.alive || t.remove || !g.chars.includes(t))) { this.setTarget(null); t = null; }
    if (t) this.followCam(dt, mdx, mdy); else this.freeCam(dt, mdx, mdy, f, r, u);
    this.syncT -= dt;
    if (this.syncT <= 0) { this.syncT = 0.2; this.sync(); }
  }

  /** 自由镜头：WASD 沿视线方向飞行（左右平移），空格升 / C 降，Shift 加速；鼠标转视角（与截图模式同一套，见 freecam.js） */
  freeCam(dt, mdx, mdy, f, r, u) {
    const g = this.g, p = g.player, inp = g.input;
    if (mdx || mdy) this.free.look(mdx, mdy, p.sens, p.invertY);
    this.free.fly(dt, f, r, u, inp.down('ShiftLeft') || inp.down('ShiftRight'), g.world.bounds);
    this.free.apply(g.camera);
    this.setFov(FREE_FOV, dt);
  }

  /** 第三人称跟随：越肩取景，镜头朝向跟着目标的瞄准方向转；鼠标可以临时绕着看，停手后回到目标身后 */
  followCam(dt, mdx, mdy) {
    const g = this.g, p = g.player, cam = g.camera, c = this.target, cols = g.world.cols;
    const s = FREE_LOOK * p.sens;
    if (mdx || mdy) {
      this.oyaw -= mdx * s; this.opitch = clamp(this.opitch - mdy * s * (p.invertY ? -1 : 1), -1.2, 1.2);
      this.orbitT = 0;
    } else if ((this.orbitT += dt) > ORBIT_HOLD) {
      this.oyaw = damp(this.oyaw, 0, 4, dt); this.opitch = damp(this.opitch, 0, 4, dt);
    }
    this.fyaw += angleDelta(this.fyaw, c.yaw) * (1 - Math.exp(-10 * dt));
    this.fpitch = damp(this.fpitch, c.pitch, 10, dt);
    const yaw = this.fyaw + this.oyaw, pitch = clamp(this.fpitch + this.opitch, -1.35, 1.3);
    dirFromYawPitch(_d, yaw, pitch);
    const rx = Math.cos(yaw), rz = -Math.sin(yaw);
    const k = Math.max(1, c.bodyR / 0.45);
    const side = FOLLOW_SIDE * k, back = FOLLOW_BACK * (0.72 + 0.28 * k) * this.zoom;
    const px = c.pos.x, py = c.visY + c.headY + 0.12, pz = c.pos.z;
    let sd = side;
    let h = raycast(cols, px, py, pz, rx, 0, rz, side + 0.3, 2, c.team);
    if (h) sd = Math.max(0, h.t - 0.3);
    const qx = px + rx * sd, qz = pz + rz * sd;
    let b = back;
    h = raycast(cols, qx, py, qz, -_d.x, -_d.y, -_d.z, back + 0.35, 2, c.team);
    if (h) b = Math.max(0.2, h.t - 0.35);
    this.back = b < this.back ? b : damp(this.back, b, 12, dt);
    b = this.back;
    _p.set(qx - _d.x * b, Math.max(0.18, py - _d.y * b + FOLLOW_UP * (b / back)), qz - _d.z * b);
    _t.copy(_p).add(_d);
    _q.setFromRotationMatrix(_m.lookAt(_p, _t, _up));
    if (this.blend < 1) {
      this.blend = Math.min(1, this.blend + dt / BLEND);
      const e = smooth(this.blend);
      cam.position.lerpVectors(this.fromPos, _p, e);
      cam.quaternion.slerpQuaternions(this.fromQuat, _q, e);
    } else { cam.position.copy(_p); cam.quaternion.copy(_q); }
    this.setFov(p.baseFov || FREE_FOV, dt);
  }

  setFov(fov, dt) {
    const cam = this.g.camera, f = dt > 0 ? damp(cam.fov, fov, 8, dt) : fov;
    if (Math.abs(cam.fov - f) > 0.01) { cam.fov = f; cam.updateProjectionMatrix(); }
  }

  /** 镜头的偏航角（听音朝向用） */
  camYaw() { const cam = this.g.camera; cam.getWorldDirection(_d); return Math.atan2(_d.x, _d.z); }

  /** 刷新两侧名单、顶部状态与操作提示 */
  sync() {
    if (!this.root) return;
    const g = this.g, seen = new Set();
    for (const team of ['plants', 'zombies']) {
      const box = team === 'plants' ? this.eP : this.eZ;
      for (const c of g.chars) {
        if (c.team !== team || c.isStructure || c.remove) continue;
        seen.add(c.id);
        let row = this.rows.get(c.id);
        if (!row) {
          const el = document.createElement('div');
          el.className = 'sp-row'; el.dataset.id = String(c.id);
          el.innerHTML = face(c) + '<div class="sp-n"><b></b><small></small></div><div class="sp-hp"><i></i></div>';
          row = { el, hp: el.querySelector('.sp-hp i'), alive: null, cur: null, w: '' };
          el.querySelector('b').textContent = c.name;
          el.querySelector('small').textContent = c.cls ? c.cls.short || c.cls.name : '';
          this.rows.set(c.id, row);
          box.appendChild(el);
        }
        const alive = !!c.alive, cur = c === this.target;
        if (row.alive !== alive) { row.alive = alive; row.el.classList.toggle('dead', !alive); }
        if (row.cur !== cur) { row.cur = cur; row.el.classList.toggle('cur', cur); }
        const hp = c.mech ? c.mech.hp : c.hp, max = c.mech ? c.mech.max : c.maxHp;
        const w = (alive && max > 0 ? clamp(hp / max, 0, 1) * 100 : 0).toFixed(0) + '%';
        if (row.w !== w) { row.w = w; row.hp.style.width = w; }
      }
    }
    for (const [id, row] of this.rows) if (!seen.has(id)) { row.el.remove(); this.rows.delete(id); }
    const t = this.target, free = !t;
    let top = free ? '🎥 观战中 · 自由视角' : '🎥 观战中 · 跟随 ' + t.name;
    if (this.managed) top += '（AI 托管中 · 退出观战即可接管）';
    else if (free) top += g.guest ? '（观战期间不会重生）' : '（' + Math.max(1, Math.ceil(AI_TAKEOVER - this.t)) + ' 秒后由 AI 托管）';
    if (top !== this.topTxt) { this.topTxt = top; this.eTop.textContent = top; }
    const tip = free
      ? '点击两侧玩家锁定观战 · 按住鼠标拖动转视角 · WASD 移动 · 空格 / C 升降 · Shift 加速'
      : '按住鼠标拖动可绕着看 · 滚轮调距离 · 按 WASD 回到自由视角';
    if (tip !== this.tipTxt) { this.tipTxt = tip; this.eTip.textContent = tip; }
    if (this.freeOn !== free) { this.freeOn = free; this.eFree.classList.toggle('on', free); }
  }
}
