// 纯逻辑单元测试（不需要浏览器）：node tests/unit.mjs
import assert from 'node:assert/strict';
import * as THREE from 'three';
import { Colliders, raycast, raySphere, rayCylinder, resolveMove, groundAt, ceilAt, overlaps, roofTop } from '../src/physics.js';
import { NavGrid } from '../src/nav.js';
import { randInCone, angleDelta, dirFromYawPitch } from '../src/util.js';
import { GI, buildLightGrid, LG_U, LG_K, LG_CELL, LAMP_U, FT_U, LAN_U } from '../src/gi.js';
import { createMode, PLAYER_RESPAWN, JOIN_WAIT } from '../src/modes.js';
import { overviewPose, introDur, introEndTurn, introEndPlan, INTRO_T, INTRO_END } from '../src/player.js';
import { CLASSES, TEAMS } from '../src/classes.js';
import { Character, Structure, mechAllowed, FLY_CEIL, MECH_T_LAND, MECH_T_SEAT, MECH_LAND_T, MECH_BOOT_T, MECH_BOOT_RATE, MECH_WAKE_T, mechNod } from '../src/character.js';
import { BotBrain } from '../src/ai.js';
import { AtomicBreath } from '../src/atomic.js';
import { MECH } from '../src/mech.js';
import { MechShield } from '../src/mechshield.js';
import { PhotoMode, shotName } from '../src/photo.js';
import { looksLikeBadgeText, inCorner, badgeSvg } from '../src/badge.js';
import { AudioSys, MECH_VOL } from '../src/audio.js';
import { acceptKey, encodeFrame, decodeFrames, createRelay } from '../relay.mjs';
import { Net, cleanName, cleanRoom, ROOM_DEFAULT, lossOf, ProbeCounter } from '../src/net.js';
import { looksLikeVpn, dial } from '../src/p2p.js';
import { HUD } from '../src/hud.js';
import { SpectateMode } from '../src/spectate.js';

let n = 0;
const ok = (cond, msg) => { n++; assert.ok(cond, msg); };
const near = (a, b, eps, msg) => { n++; assert.ok(Math.abs(a - b) < eps, msg + '  got ' + a + ' want ' + b); };

// --- 射线 vs 轴对齐盒 ---
{
  const C = new Colliders();
  C.box(0, 0, 1, 1, 0, 2);
  let h = raycast(C, -5, 1, 0, 1, 0, 0, 100);
  near(h.t, 4, 1e-6, 'box t');
  near(h.nx, -1, 1e-6, 'box normal');
  h = raycast(C, -5, 3, 0, 1, 0, 0, 100);
  ok(h === null, 'ray above box misses');
  h = raycast(C, 0, 5, 0, 0, -1, 0, 100);
  near(h.t, 3, 1e-6, 'box top t'); near(h.ny, 1, 1e-6, 'box top normal');
}

// --- 射线 vs 旋转 45° 的盒 ---
{
  const C = new Colliders();
  C.box(0, 0, 1, 1, 0, 2, Math.PI / 4);
  const h = raycast(C, -5, 1, 0, 1, 0, 0, 100);
  near(h.t, 5 - Math.SQRT2, 1e-6, 'rotated box t');
  near(h.nx, -Math.SQRT1_2, 1e-6, 'rotated normal x'); near(h.nz, Math.SQRT1_2, 1e-6, 'rotated normal z');
  // 与 three.js 的 rotation.y 约定一致：局部 +X 轴 → 世界 (cos, 0, -sin)
  const v = new THREE.Vector3(1, 0, 0).applyAxisAngle(new THREE.Vector3(0, 1, 0), Math.PI / 4);
  near(h.nz, -v.z, 1e-6, 'normal matches three rotation');
}

// --- 射线 vs 圆柱 ---
{
  const C = new Colliders();
  C.cyl(0, 0, 2, 0, 3);
  let h = raycast(C, -10, 1, 0, 1, 0, 0, 100);
  near(h.t, 8, 1e-6, 'cyl side t'); near(h.nx, -1, 1e-6, 'cyl normal');
  h = raycast(C, -10, 5, 0, 1, 0, 0, 100);
  ok(h === null, 'ray above cyl misses');
  h = raycast(C, 0, 10, 0, 0, -1, 0, 100);
  near(h.t, 7, 1e-6, 'cyl cap t'); near(h.ny, 1, 1e-6, 'cyl cap normal');
  h = raycast(C, -10, 1, 2.5, 1, 0, 0, 100);
  ok(h === null, 'ray beside cyl misses');
}

// --- 地面 ---
{
  const C = new Colliders();
  const h = raycast(C, 0, 5, 0, 0, -1, 0, 100);
  near(h.t, 5, 1e-6, 'ground t'); ok(h.col.ground, 'ground col');
}

// --- 射线起点在盒内 ---
{
  const C = new Colliders();
  C.box(0, 0, 1, 1, 0, 2);
  ok(raycast(C, 0, 1, 0, 1, 0, 0, 100).t === 0, 'inside hit');
  ok(raycast(C, 0, 1, 0, 1, 0, 0, 100, 0, 0, null, false) === null, 'inside skip');
}

// --- 阵营护盾 ---
{
  const C = new Colliders();
  C.box(0, 0, 1, 1, 0, 2, 0, { team: 'plants' });
  ok(raycast(C, -5, 1, 0, 1, 0, 0, 100, 0, 'plants') === null, 'own shield passes');
  ok(raycast(C, -5, 1, 0, 1, 0, 0, 100, 0, 'zombies') !== null, 'enemy shield blocks');
}

// --- 球 / 圆柱（角色命中体） ---
near(raySphere(-5, 0, 0, 1, 0, 0, 0, 0, 0, 1), 4, 1e-6, 'sphere t');
ok(raySphere(-5, 2, 0, 1, 0, 0, 0, 0, 0, 1) < 0, 'sphere miss');
near(rayCylinder(-5, 1, 0, 1, 0, 0, 0, 0, 0.5, 0, 2, 100), 4.5, 1e-6, 'char cyl t');

// --- 角色移动解算 ---
{
  const C = new Colliders();
  C.box(0, 0, 1, 1, 0, 2);
  const p = new THREE.Vector3(1.2, 0, 0);
  resolveMove(C, p, 0.45, 1.8, 0);
  near(p.x, 1.45, 1e-6, 'pushed out of box');
  const q = new THREE.Vector3(0.2, 0, 0.1);
  resolveMove(C, q, 0.45, 1.8, 0);
  ok(Math.abs(q.x) >= 1.45 - 1e-6 || Math.abs(q.z) >= 1.45 - 1e-6, 'pushed out from inside');
  // 矮台阶不阻挡
  C.box(3, 0, 1, 1, 0, 0.3);
  const r = new THREE.Vector3(1.8, 0, 0);
  resolveMove(C, r, 0.45, 1.8, 0);
  near(r.x, 1.8, 1e-9, 'low step not blocking');
  near(groundAt(C, 3, 0, 0, 0.45, 0), 0.3, 1e-9, 'ground on step');
  near(groundAt(C, 0, 0, 0, 0.45, 0), 0, 1e-9, 'crate too high to stand');
  near(groundAt(C, 0, 0, 2, 0.45, 0), 2, 1e-9, 'standing on crate');
  near(groundAt(C, 0, 0, 1.7, 0.45, 0), 2, 1e-9, 'ledge assist within step height');
  near(groundAt(C, 0, 0, 1.0, 0.45, 0), 0, 1e-9, 'cannot stand on crate from below');
  // 每帧先加重力再解算，落地角色的脚底会瞬时低一点点（低帧率时能到 -0.07），台阶高度不能被这截吃掉
  C.box(6, 0, 1, 1, 0, 0.38);
  const s = new THREE.Vector3(4.6, -0.05, 0);
  resolveMove(C, s, 0.45, 1.8, 0);
  near(s.x, 4.6, 1e-9, 'step 0.38 not blocking while sinking');
  near(groundAt(C, 6, 0, -0.05, 0.45, 0), 0.38, 1e-9, 'step 0.38 standable while sinking');
}

// --- 旋转盒的移动解算 ---
{
  const C = new Colliders();
  C.box(0, 0, 2, 0.5, 0, 2, Math.PI / 2); // 长边转到 Z 方向
  const p = new THREE.Vector3(0.6, 0, 0);
  resolveMove(C, p, 0.45, 1.8, 0);
  near(p.x, 0.95, 1e-6, 'rotated box push x');
  ok(overlaps(C, 0.2, 0, 0.1), 'overlap rotated'); ok(!overlaps(C, 3, 0, 0.1), 'no overlap far');
}

// --- 寻路 ---
{
  const nav = new NavGrid(-10, -10, 10, 10, 1);
  const C = new Colliders();
  C.box(0, 0, 0.5, 6, 0, 2); // x=0 处一堵墙，z∈[-6,6]，两端留口
  nav.build(C, 0.62);
  ok(!nav.free(0, 0), 'wall cell blocked');
  ok(nav.free(5, 5), 'open cell free');
  const path = nav.findPath(-5, 0, 5, 0);
  ok(path && path.length >= 2, 'path found');
  let px = -5, pz = 0, len = 0;
  for (const w of path) {
    ok(nav.free(w.x, w.z), 'waypoint free');
    ok(nav.lineFree(px, pz, w.x, w.z), 'segment free');
    len += Math.hypot(w.x - px, w.z - pz); px = w.x; pz = w.z;
  }
  ok(len > 10 && len < 40, 'path length sane: ' + len);
  near(px, 5, 1e-6, 'path reaches goal'); near(pz, 0, 1e-6, 'path reaches goal z');
  // 封闭区域不可达
  C.box(8, 0, 0.5, 10, 0, 2); C.box(-8, 0, 0.5, 10, 0, 2); C.box(0, 8, 10, 0.5, 0, 2); C.box(0, -8, 10, 0.5, 0, 2);
  nav.build(C, 0.62);
  ok(nav.findPath(-3, 0, 3, 0) === null, 'unreachable returns null');
  ok(nav.findPath(-3, 0, -1, 0) !== null, 'same room reachable');
  // 起点在障碍内也能找到路
  const p2 = nav.findPath(-0.9, 0, -3, 0);
  ok(p2 !== null, 'path from blocked start');
}

// --- 工具函数 ---
near(angleDelta(3, -3), 2 * Math.PI - 6, 1e-9, 'angle delta wrap');
{
  const d = new THREE.Vector3(), o = new THREE.Vector3();
  for (let i = 0; i < 2000; i++) {
    randInCone(o, d.set(0, 0, 1), 0.1);
    ok(o.length() - 1 < 1e-6, 'unit'); ok(o.z >= Math.cos(0.1) - 1e-6, 'within cone');
  }
  n -= 4000;
  dirFromYawPitch(o, Math.PI / 2, 0);
  near(o.x, 1, 1e-9, 'yaw 90 → +X');
}

// --- 全局光照：体素代理 + 辐照度探针体 ---
{
  const gi = new GI();
  gi.setGround((x, z, out) => { out[0] = 0.2; out[1] = 0.2; out[2] = 0.2; });
  gi.setSky(new Array(33 * 3).fill(1)); // 均匀天空，辐亮度 1 → 水平面辐照度 π
  const box = new THREE.BoxGeometry(1, 1, 1);
  const at = (x, y, z, sx, sy, sz) => new THREE.Matrix4().compose(new THREE.Vector3(x, y, z), new THREE.Quaternion(), new THREE.Vector3(sx, sy, sz));
  gi.add(box, 0xff0000, at(0, 3, 0, 2, 6, 20), 'lit');        // 红墙
  gi.add(box, 0x808080, at(-20, 3, 0, 10, 0.5, 10), 'lit');   // 屋顶板
  gi.add(box, 0xffffff, at(-40, 0.2, 20, 0.3, 0.3, 0.3), 'lit'); // 小物件不参与
  ok(gi.stats.prims === 2, '小物件被忽略，只体素化 2 个大图元');
  ok(gi.bake({ sunDir: new THREE.Vector3(0.5, 0.68, 0.54).normalize(), sunE: new THREE.Color(3.3, 2.87, 2.26) }), '烘焙成功');
  const E = [0, 0, 0];
  gi.irradianceAt(-40, 1, 0, 0, 1, 0, E);
  near(E[0], Math.PI, 0.15, '开阔处朝上的辐照度 = 天空辐照度');
  gi.irradianceAt(-40, 1, 0, 0, -1, 0, E);
  ok(E[0] > 0.2 && E[1] > 0.2 && E[2] > 0.2, '朝下能看到被照亮的地面');
  const toward = [0, 0, 0], away = [0, 0, 0];
  gi.irradianceAt(-2, 1, 0, 1, 0, 0, toward);
  gi.irradianceAt(-2, 1, 0, -1, 0, 0, away);
  ok(toward[0] > 2 * toward[1] && toward[0] > 2 * toward[2], '红墙把红色光反弹到面向它的表面');
  ok(toward[0] - toward[1] > 1 && toward[0] - toward[1] > 3 * (away[0] - away[1]), '红色只出现在朝向红墙的一侧');
  gi.irradianceAt(-20, 1, 0, 0, 1, 0, E);
  ok(E[0] < 1.2 && gi.skyVisAt(-20, 0.6, 0) < 0.5, '屋顶下变暗、天空被遮挡');
  ok(gi.stats.probes === 43 * 5 * 33 && gi.stats.rays === gi.stats.probes * 112, '探针数量');
}

// --- 灯光网格：每格登记的灯必须覆盖这一格里所有照得到的片元 ---
{
  const RR = { lamp: 11, ft: 8.5, lan: 6.5 }, w = (r) => 1 / (r * r);
  const lights = [
    [-30, 3.74, -20, w(RR.lamp)], [30, 3.74, -20, w(RR.lamp)], [0, 3.74, 25, w(RR.lamp)],
    [2.9, 1.5, 0, w(RR.ft)], [-2.9, 1.5, 0, w(RR.ft)], [0, 1.5, 2.9, w(RR.ft)], [0, 1.5, -2.9, w(RR.ft)],
    [-10, 0.44, 8, w(RR.lan)], [-9, 0.44, 9, w(RR.lan)], [12, 0.44, -6, w(RR.lan)], [40, 9.84, 5, w(RR.lan)], [-40, 5.77, -5, w(RR.lan)],
  ];
  const info = buildLightGrid(lights);
  ok(info.dropped === 0 && info.max <= LG_K && info.max >= 3, '没有灯被丢掉');
  const img = LG_U.uLgGrid.value.image, d = img.data, T = img.width / info.nx;
  ok(T === 3 && img.height === info.nz && LG_U.uLgMax.value.x === info.nx - 1 && LG_U.uLgMax.value.y === info.nz - 1, '网格贴图尺寸与格子数一致');
  near(LG_U.uLgMin.value.z, 1 / LG_CELL, 1e-9, '格子边长的倒数');
  const cellOf = (x, z) => [
    Math.min(info.nx - 1, Math.max(0, Math.floor((x - LG_U.uLgMin.value.x) * LG_U.uLgMin.value.z))),
    Math.min(info.nz - 1, Math.max(0, Math.floor((z - LG_U.uLgMin.value.y) * LG_U.uLgMin.value.w))),
  ];
  const listed = (i, j) => {
    const o = (j * img.width + i * T) * 4, n = d[o], out = [];
    for (let k = 0; k < n; k++) out.push(d[o + (k < 3 ? 1 + k : 4 * (1 + Math.floor((k - 3) / 4)) + ((k - 3) % 4))]);
    return out;
  };
  // 随机 2 万个点：凡是照得到的灯（三维距离 < 半径）都必须在所在格子里
  let seed = 12345; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  let miss = 0, hits = 0, sorted = true;
  for (let n = 0; n < 20000; n++) {
    const x = (rnd() - 0.5) * 140, z = (rnd() - 0.5) * 100, y = rnd() * 3;
    const [i, j] = cellOf(x, z), list = listed(i, j);
    for (let a = 0; a < list.length - 1; a++) if (list[a] >= list[a + 1]) sorted = false;
    for (let k = 0; k < lights.length; k++) {
      const [lx, ly, lz, lw] = lights[k];
      if (Math.hypot(x - lx, y - ly, z - lz) < 1 / Math.sqrt(lw)) { hits++; if (!list.includes(k)) miss++; }
    }
  }
  ok(hits > 1000 && miss === 0, '照得到的灯都在格子里（' + hits + ' 次命中）');
  ok(sorted, '格子里按索引排序（各组灯的累加顺序与原来一致）');
  const data = LG_U.uLgData.value.image.data;
  near(data[0], -30, 1e-6, '灯的数据按索引存进贴图（x）'); near(data[3], w(RR.lamp), 1e-9, '灯的数据按索引存进贴图（1 / 半径²）');
  near(data[4 * 10 + 1], 9.84, 1e-6, '第 11 盏灯的高度'); near(data[4 * 11 + 1], 5.77, 1e-6, '第 12 盏灯的高度');
  // 超过每格上限：保留离格心最近的 LG_K 盏
  const many = Array.from({ length: 14 }, (_, k) => [k * 0.3, 0.44, 0, w(RR.lan)]);
  const info2 = buildLightGrid(many);
  ok(info2.dropped > 0 && info2.max === LG_K, '超过每格上限时保留最近的 ' + LG_K + ' 盏');
  // 默认从 uniform 读灯：y < -50 的空槽位不登记
  const saved = LAMP_U.uLampPos.value.map((v) => v.clone());
  LAMP_U.uLampPos.value.forEach((v, k) => v.set(k * 30, 3.74, 0, w(RR.lamp))); // 相隔 30 米：每格最多碰到一盏
  LAMP_U.uLampPos.value[15].set(5, -100, 5, 1);
  FT_U.uFtPos.value.forEach((v) => v.set(0, -100, 0, 1));
  LAN_U.uLanPos.value.forEach((v) => v.set(0, -100, 0, 1));
  const info3 = buildLightGrid(), dat = LG_U.uLgData.value.image.data;
  ok(info3.max === 1 && dat[15 * 4 + 1] === 0 && dat[16 * 4 + 1] === 0 && dat[20 * 4 + 1] === 0, '空槽位不登记');
  near(dat[1], 3.74, 1e-6, '登记的灯写进数据贴图');
  LAMP_U.uLampPos.value.forEach((v, k) => v.copy(saved[k]));
}
// --- 屋顶：棱锥顶（凉亭） ---
{
  const C = new Colliders();
  const R = 3.6, y0 = 2.96, y1 = 4.66, a = R * Math.cos(Math.PI / 6); // 顶点在 30°+k·60°，边心距 a
  C.pyramid(0, 0, R, y0, y1, 6, Math.PI / 6);
  let h = raycast(C, 0, 10, 0, 0, -1, 0, 100);
  near(h.t, 10 - y1, 1e-6, 'pyramid apex t');
  h = raycast(C, a / 2, 10, 0, 0, -1, 0, 100);
  near(h.t, 10 - (y0 + (y1 - y0) * 0.5), 1e-6, 'pyramid face t');
  ok(h.nx > 0.4 && h.ny > 0.8, 'pyramid face normal outward and up');
  h = raycast(C, 1, 0.5, 0, 0, 1, 0, 100);
  near(h.t, y0 - 0.5, 1e-6, 'pyramid base t'); near(h.ny, -1, 1e-6, 'pyramid base normal');
  ok(raycast(C, -10, 2, 0, 1, 0, 0, 100) === null, 'ray under eave misses');
  ok(raycast(C, -10, 3.5, 0, 1, 0, 0, 100) !== null, 'ray at roof height hits');
  near(groundAt(C, 0, 0, y1, 0.45, 0), y1, 1e-6, 'stand at apex');
  near(groundAt(C, a / 2, 0, y0 + (y1 - y0) * 0.5, 0.45, 0), y0 + (y1 - y0) * 0.5, 1e-6, 'stand mid slope');
  near(groundAt(C, 1, 0, 0, 0.45, 0), 0, 1e-6, 'ground under roof');
  near(groundAt(C, a / 2, 0, y0 + (y1 - y0) * 0.5 - 0.8, 0.45, 0), 0, 1e-6, 'too far below slope to stand');
  const p = new THREE.Vector3(1, 0.16, 0);
  resolveMove(C, p, 0.45, 1.8, 0);
  near(p.x, 1, 1e-9, 'under roof not pushed');
  const q = new THREE.Vector3(a + 0.2, y0, 0);
  resolveMove(C, q, 0.45, 1.8, 0);
  near(q.x, a + 0.2, 1e-9, 'eave steppable');
  const s = new THREE.Vector3(a * 0.3, y0, 0);
  resolveMove(C, s, 0.45, 1.8, 0);
  ok(s.x > a * 0.3, 'pushed out of slope');
  ok(groundAt(C, s.x, 0, s.y, 0.45, 0) <= s.y + 0.4 && groundAt(C, s.x, 0, s.y, 0.45, 0) > s.y + 0.39, 'pushed back to standable');
  ok(ceilAt(C, 1, 0, 0.16, 1.96, 0) === Infinity, 'no ceiling when below');
  near(ceilAt(C, 1, 0, 1.5, 3.3, 0), y0, 1e-9, 'ceiling when head pokes');
  ok(ceilAt(C, 5, 0, 1.5, 3.3, 0) === Infinity, 'no ceiling outside');
}

// --- 屋顶：人字顶（阳光房） ---
{
  const C = new Colliders();
  C.gable(0, -28.5, 7.2, 4.5, 3, 4.7, 0, { sight: false });
  let h = raycast(C, 0, 10, -28.5, 0, -1, 0, 100);
  near(h.t, 10 - 4.7, 1e-6, 'gable ridge t');
  h = raycast(C, 0, 10, -26.25, 0, -1, 0, 100);
  near(h.t, 10 - 3.85, 1e-6, 'gable slope t'); ok(h.nz > 0.3 && h.ny > 0.9, 'gable slope normal');
  h = raycast(C, 0, 1, -28.5, 0, 1, 0, 100);
  near(h.t, 2, 1e-6, 'gable base t'); near(h.ny, -1, 1e-6, 'gable base normal');
  h = raycast(C, 20, 4.2, -28.5, -1, 0, 0, 100);
  near(h.t, 20 - 7.2, 1e-6, 'gable end wall t'); near(h.nx, 1, 1e-6, 'gable end normal');
  ok(raycast(C, 0, 2, -20, 0, 0, -1, 100, 1) === null, 'glass roof does not block sight');
  near(groundAt(C, 0, -26.25, 3.85, 0.45, 0), 3.85, 1e-6, 'stand on gable slope');
  near(groundAt(C, 0, -28.5, 4.7, 0.45, 0), 4.7, 1e-6, 'stand on ridge');
  near(groundAt(C, 0, -28.5, 1, 0.45, 0), 0, 1e-6, 'ground inside');
  const p = new THREE.Vector3(0, 0, -28.5);
  resolveMove(C, p, 0.45, 1.8, 0);
  near(p.z, -28.5, 1e-9, 'inside not pushed');
  const q = new THREE.Vector3(0, 3.2, -28.5); // 脚在屋顶高度、身体却陷在屋脊下面：被推到能站的坡面上
  resolveMove(C, q, 0.45, 1.8, 0);
  ok(groundAt(C, q.x, q.z, q.y, 0.45, 0) <= q.y + 0.4 && groundAt(C, q.x, q.z, q.y, 0.45, 0) > q.y + 0.39, 'pushed back onto slope');
  const e = new THREE.Vector3(7.5, 3.2, -28.5); // 从山墙外侧往里走：被山墙挡在外面
  resolveMove(C, e, 0.45, 1.8, 0);
  ok(e.x > 7.2 + 0.45, 'pushed out of gable end');
  ok(ceilAt(C, 0, -28.5, 1.2, 3.0, 0) === Infinity, 'head exactly at roof bottom');
  near(ceilAt(C, 0, -28.5, 1.3, 3.1, 0), 3, 1e-9, 'ceiling inside sunroom');
}

// --- 屋顶：屋脊沿 z 轴的人字顶（房子主屋顶，yaw = π/2） ---
{
  const C = new Colliders();
  C.box(-40, 0, 6, 13, 0, 8); // 墙体
  const r = C.gable(-40, 0, 13.15, 6.9, 7.95, 13.74, Math.PI / 2);
  const top = (x) => 13.74 - (13.74 - 7.95) * Math.min(1, Math.abs(x + 40) / 6.9);
  near(roofTop(r, -36.5, 0), top(-36.5), 1e-9, 'rotated gable: front slope');
  near(roofTop(r, -40, 10), 13.74, 1e-9, 'rotated gable: ridge');
  near(roofTop(r, -43.5, -10), top(-43.5), 1e-9, 'rotated gable: back slope');
  ok(roofTop(r, -33.0, 0) === -Infinity, 'rotated gable: beyond the eave is not roof');
  near(roofTop(r, -33.0, 0, 0.27), 7.95, 1e-9, 'rotated gable: margin ring is eave height');
  ok(roofTop(r, -40, 13.5) === -Infinity, 'rotated gable: beyond the gable end is not roof');
  near(groundAt(C, -36.5, 0, top(-36.5), 0.45, 0), top(-36.5), 1e-9, 'stand on the front slope');
  near(groundAt(C, -36.5, 0, 0, 0.45, 0), 0, 1e-9, 'ground in front of the house');
  let h = raycast(C, -20, 10.8, 0, -1, 0, 0, 100);
  near(h.t, 20 - (13.74 - 10.8) * 6.9 / 5.79, 1e-6, 'bullet hits the front slope'); // 射线从 x = −20 出发，坡面在 10.8 米高处是 x = −36.5
  ok(h.nx > 0.6 && h.ny > 0.7 && Math.abs(h.nz) < 1e-9, 'front slope normal faces the garden');
  h = raycast(C, -36.5, 10, 30, 0, 0, -1, 100);
  near(h.t, 30 - 13.15, 1e-6, 'gable end wall t'); near(h.nz, 1, 1e-6, 'gable end wall normal');
  ok(raycast(C, -36.5, 11.2, 30, 0, 0, -1, 100) === null, 'over the gable end is open air');
  h = raycast(C, -33.5, 5, 0, 0, 1, 0, 100);
  near(h.t, 2.95, 1e-6, 'eave underside t'); near(h.ny, -1, 1e-6, 'eave underside normal');
  near(ceilAt(C, -33.5, 0, 6, 8.5, 0), 7.95, 1e-9, 'eave is a ceiling for a head poking in');
  const q = new THREE.Vector3(-36.5, 9, 0); // 脚陷在屋面里：顺着坡被推到脚够得着的高度
  resolveMove(C, q, 0.45, 1.8, 0);
  ok(q.x > -36.5 && Math.abs(roofTop(r, q.x, 0) - (q.y + 0.398)) < 1e-6, 'inside the roof: pushed down the slope to standable');
}

// --- 屋顶：单坡顶（披屋、房车遮阳棚）——人字顶的屋脊放在高处，朝里那一坡藏在实心墙体里 ---
{
  const C = new Colliders();
  C.box(-39.2, 17.2, 4.2, 4.2, 0, 4.81); // 披屋墙体：顶面就是外侧檐口的高度
  const m = C.gable(-39.2, 12.75, 4.5, 8.9, 4.81, 6.71, 0); // 屋脊在靠主屋的 z = 12.75
  const top = (z) => 6.71 - (6.71 - 4.81) * Math.min(1, Math.abs(z - 12.75) / 8.9);
  near(roofTop(m, -39.2, 21.4), top(21.4), 1e-9, 'mono-pitch: outer wall line');
  near(roofTop(m, -39.2, 13.2), top(13.2), 1e-9, 'mono-pitch: beside the main wall');
  ok(roofTop(m, -39.2, 21.9) === -Infinity, 'mono-pitch: beyond the outer eave');
  near(groundAt(C, -39.2, 17.2, top(17.2), 0.45, 0), top(17.2), 1e-9, 'stand on the shed roof');
  near(groundAt(C, -39.2, 17.2, 0, 0.45, 0), 0, 1e-9, 'inside the shed is the ground');
  let h = raycast(C, -39.2, 5.5, 25, 0, 0, -1, 100); // 5.5 米高的平射：撞在朝外的那一坡上
  near(h.t, 25 - (12.75 + 8.9 * (6.71 - 5.5) / 1.9), 1e-6, 'ray hits the shed roof slope');
  ok(h.ny > 0.9 && h.nz > 0.1, 'shed slope normal faces up and outward');
  ok(raycast(C, -39.2, 8, 25, 0, 0, -1, 100) === null, 'ray above the ridge passes over the shed roof');
}

// --- 屋顶：平顶板（门廊顶） ---
{
  const C = new Colliders();
  C.box(-32, 0, 2, 7, 0, 0.6); // 门廊地板
  const r = C.gable(-31.75, 0, 2.25, 7.5, 3.5, 3.9, 0, { flat: true });
  near(r.y0, 3.5, 1e-9, 'flat keeps its underside');
  near(roofTop(r, -31.75, 6), 3.9, 1e-9, 'flat top near the edge');
  near(roofTop(r, -34, -7.5), 3.9, 1e-9, 'flat top at the corner');
  ok(roofTop(r, -29.4, 0) === -Infinity, 'flat outside is not a roof');
  near(groundAt(C, -31, 3, 3.9, 0.45, 0), 3.9, 1e-9, 'stand on flat top');
  near(groundAt(C, -31, 3, 3.55, 0.45, 0), 3.9, 1e-9, 'step up from underside height');
  near(groundAt(C, -31, 3, 0.6, 0.45, 0), 0.6, 1e-9, 'porch floor below');
  ok(ceilAt(C, -31, 3, 0.6, 3.4, 0) === Infinity, 'no ceiling under the slab');
  near(ceilAt(C, -31, 3, 0.6, 4.0, 0), 3.5, 1e-9, 'ceiling when jumping on the porch');
  ok(ceilAt(C, -31, 3, 3.9, 5.6, 0) === Infinity, 'no ceiling when standing on top');
  let h = raycast(C, -31, 10, 3, 0, -1, 0, 100);
  near(h.t, 6.1, 1e-6, 'flat top t'); near(h.ny, 1, 1e-6, 'flat top normal');
  h = raycast(C, -31, 1, 3, 0, 1, 0, 100);
  near(h.t, 2.5, 1e-6, 'flat underside t'); near(h.ny, -1, 1e-6, 'flat underside normal');
  h = raycast(C, -20, 3.7, 0, -1, 0, 0, 100);
  near(h.t, 9.5, 1e-6, 'flat side t'); near(h.nx, 1, 1e-6, 'flat side normal');
  ok(raycast(C, -20, 3.2, 0, -1, 0, 0, 100) === null, 'ray under the slab misses');
  const p = new THREE.Vector3(-31, 0.6, 3);
  resolveMove(C, p, 0.45, 1.65, 0);
  near(p.x, -31, 1e-9, 'under slab not pushed x'); near(p.z, 3, 1e-9, 'under slab not pushed z');
  const q = new THREE.Vector3(-29.4, 3.6, 0); // 脚在底面和顶面之间、贴着前檐：不算障碍，直接跨上去
  resolveMove(C, q, 0.45, 1.65, 0);
  near(q.x, -29.4, 1e-9, 'slab edge not pushed');
  near(groundAt(C, q.x, q.z, q.y, 0.45, 0), 3.9, 1e-9, 'slab edge steps onto the top');
  const C2 = new Colliders(); // 只有一块板：贴地的摆放检查不受它影响，板的高度范围内才算重叠
  C2.gable(0, 0, 2, 2, 3.5, 3.9, 0, { flat: true });
  ok(overlaps(C2, 0, 0, 0.3, 0, 0.5) === false, 'slab does not block ground placement');
  ok(overlaps(C2, 0, 0, 0.3, 3.6, 4.2) === true, 'slab overlaps at its own height');
  // 厚度超过台阶高度：底面抬到离顶面一个台阶高度处
  const thick = C.gable(0, 0, 2, 2, 2, 4, 0, { flat: true });
  near(thick.y0, 3.6, 1e-9, 'thick slab underside clamped');
}

// --- 屋顶：十边形伞面（遮阳伞） ---
{
  const C = new Colliders();
  const R = 1.5, y0 = 2.05, y1 = 2.55, a = R * Math.cos(Math.PI / 10);
  const c = C.pyramid(0, 0, R, y0, y1, 10, Math.PI / 2); // 一个顶点在 +z：沿 z 方向是顶点，沿 x 方向是边的中点
  near(roofTop(c, 0, 0.9), y0 + (y1 - y0) * 0.4, 1e-9, 'canopy toward a vertex');
  near(roofTop(c, a * 0.5, 0), y0 + (y1 - y0) * 0.5, 1e-9, 'canopy toward an edge');
  ok(roofTop(c, a + 0.1, 0) === -Infinity, 'beyond the edge is not canopy');
  near(roofTop(c, a + 0.1, 0, 0.27), y0, 1e-9, 'margin ring counts as eave height');
}

// --- 重生时间：玩家固定 4 秒（前 3 秒尸体镜头 + 最后 1 秒俯瞰），电脑沿用各模式自己的时间 ---
{
  const g = { teamSize: 5, world: { points: [] } };
  const me = { isHuman: true, team: 'plants' }, bot = { isHuman: false, team: 'plants' }, zom = { isHuman: false, team: 'zombies' };
  ok(PLAYER_RESPAWN === 4, 'player respawn is 4 s');
  ok(JOIN_WAIT === 5, 'player has 5 s to press Space before joining automatically');
  for (const id of ['tdm', 'conquest', 'garden']) ok(createMode(g, id).respawnTime(me) === 4, id + ' player respawn 4 s');
  near(createMode(g, 'tdm').respawnTime(bot), 4, 1e-9, 'tdm bot respawn unchanged');
  near(createMode(g, 'conquest').respawnTime(bot), 5, 1e-9, 'conquest bot respawn unchanged');
  near(createMode(g, 'garden').respawnTime(bot), 5, 1e-9, 'garden bot respawn unchanged');
  ok(createMode(g, 'garden').respawnTime(zom) === Infinity, 'garden zombies never respawn');
}

// --- 俯瞰全图的机位：任何屏幕比例下都把整张地图（x ∈ [-46, 46]、z ∈ [-34, 34]）装进画面 ---
{
  for (const aspect of [21 / 9, 16 / 9, 16 / 10, 4 / 3, 1, 9 / 16]) {
    const o = overviewPose(aspect), halfH = o.y * Math.tan(o.fov * Math.PI / 360);
    ok(halfH >= 34, 'overview covers map depth @' + aspect.toFixed(2));
    ok(halfH * aspect >= 46, 'overview covers map width @' + aspect.toFixed(2));
    ok(o.x === 0 && o.z > 0 && o.z < 1, 'overview is straight above the centre, nudged south so the top of the screen is north');
  }
  near(overviewPose(16 / 9).y, 97.6, 0.1, 'overview height at 16:9');
}

// --- 开场镜头：俯瞰 → 俯冲到对手方面前 → 边转身边飞回己方 → 直接停在操作视角；巡航速度固定，路线越长飞得越久 ---
{
  near(introDur(60), 6.89, 0.05, 'intro over a 60 m route lasts about 6.9 s');
  ok(introDur(20) >= 4.9, 'shortest intro is at least 4.9 s');
  ok(introDur(90) <= 8, 'longest intro is at most 8 s');
  ok(introDur(20) < introDur(30) && introDur(30) < introDur(40) && introDur(40) < introDur(50), 'longer route takes longer');
}

// --- 开场镜头最后一段：边减速边转——转速先从巡航时的角速度线性拉到 500°/秒，保持 2 帧，再线性回落，最后跟着车速一起收住；机位到位（u = 1）时正好转完 ---
{
  const h = 1e-5, h2 = 1e-3, P = (u) => 2 * u - 2 * u ** 3 + u ** 4; // 减速段的路程进度（收尾段里 E = 常数 + k·P，所以 h2 取 1e-3：再小 1 − P 就接近双精度的下限了）
  for (const [a, deg] of [[-0.3, 180], [-0.12, 159], [0, 150], [0.12, 159], [0.5, 160], [1, 150]]) {
    const q = introEndPlan(a, deg * Math.PI / 180), E = (u) => introEndTurn(u, q);
    near(E(0), 0, 1e-12, 'end turn starts from zero @a=' + a);
    near(E(1), 1, 1e-9, 'end turn is complete when the camera arrives @a=' + a);
    near(E(h) / h, 2 * a, 1e-3, 'end turn starts at the cruising yaw rate @a=' + a);
    near((1 - E(1 - h2)) / (1 - P(1 - h2)), q.k, 1e-6, 'end turn ends in proportion to the remaining distance @a=' + a);
    near(q.gmax * deg * 2 / INTRO_T.turn2, INTRO_END.peak, 1e-6, 'end turn peaks at ' + INTRO_END.peak + '°/s @a=' + a);
    near((E(q.ua + 1 / 48) - E(q.ua)) * deg * 48 / INTRO_T.turn2, INTRO_END.peak, 1e-6, 'two frames at the peak turn exactly ' + INTRO_END.peak + '°/s @a=' + a);
    let lag = 0, lead = 0, mono = true;
    for (let i = 1; i <= 480; i++) {
      const u = i / 480, g = E(u), d = P(u) - g;
      lag = Math.max(lag, d); lead = Math.max(lead, -d);
      if (a >= 0 && g < E(u - 1 / 480) - 1e-12) mono = false;
    }
    ok(lag < 0.26 && lead < 0.26, 'remaining turn stays close to the remaining distance @a=' + a + ' (lag ' + lag.toFixed(3) + ', lead ' + lead.toFixed(3) + ')');
    if (a >= 0) ok(mono, 'end turn never reverses @a=' + a);
  }
  // 转身很小（不到 114°）时峰值压低，保证收尾阶段仍在正转
  const q = introEndPlan(0.12, 60 * Math.PI / 180);
  ok(q.k === INTRO_END.kMin && q.gmax > 0 && q.gmax * 60 * 2 / INTRO_T.turn2 < INTRO_END.peak, 'a small turn keeps a positive tail and a lower peak');
  near(introEndTurn(1, q), 1, 1e-9, 'a small turn still completes on arrival');
  // 起步转速已经高过峰值（a = 1、转身 205°：起步就有 512°/秒）时按起步转速走，峰值不低于起步
  const q1 = introEndPlan(1, 205 * Math.PI / 180);
  ok(q1.gmax === 1 && q1.k > INTRO_END.kMin, 'a start rate above the peak keeps the start rate');
  near(introEndTurn(1, q1), 1, 1e-9, 'the clamped start rate still completes on arrival');
}

// --- 开局站位：两队都排成 V 形（尖端站在路的正中线上，其余的人在他身后向两侧排开），不挤在基地里 ---
{
  const mk = (teamSize, id, world) => {
    const g = {
      teamSize, chars: [], player: { onSpawn() {} }, onPlayerSpawn: null,
      world: { points: [], nav: { free: () => true }, cols: new Colliders(), pools: [], pickups: [], canopies: [], ...world },
    };
    for (const team of ['plants', 'zombies']) for (let i = 0; i < teamSize; i++) {
      g.chars.push({ team, isPlayer: team === 'plants' && i === 0, alive: false, spawn(x, z, yaw) { this.x = x; this.z = z; this.yaw = yaw; this.alive = true; } });
    }
    g.player.ch = g.chars[0]; // 开局站位时玩家已经选好角色（见 game.js）：两队都要排成以路正中为尖端的 V 形
    const mode = createMode(g, id);
    mode.spawnAll();
    return { chars: g.chars, mode };
  };
  const gap = (list) => {
    let d = 1e9;
    for (let i = 0; i < list.length; i++) for (let j = i + 1; j < list.length; j++) d = Math.min(d, Math.hypot(list[i].x - list[j].x, list[i].z - list[j].z));
    return d;
  };
  const pts = [{ id: 'A', x: -16, z: 0, r: 6 }, { id: 'B', x: 0, z: 0, r: 8 }, { id: 'C', x: 16, z: 0, r: 6 }];
  for (const id of ['tdm', 'conquest', 'garden']) {
    const { chars, mode } = mk(5, id, { points: pts });
    ok(chars.every((c) => c.alive), id + ' 所有人开局都站在场上');
    const pl = chars.filter((c) => c.team === 'plants'), zm = chars.filter((c) => c.team === 'zombies');
    ok(pl.every((c) => c.x >= -19.5 && c.x <= -7.5 && Math.abs(c.z) <= 24.5), id + ' 植物方站在本方半场靠中间');
    ok(zm.every((c) => c.x >= 34.5 && c.x <= 45.5 && Math.abs(c.z) <= 29.5), id + ' 僵尸方站在东侧的沥青街道上');
    // 两队都排成 V 形：尖端站在路的正中线上，其余的人在他身后向两侧排开；玩家是自己这一队的尖端
    for (const [list, nm, front] of [[pl, '植物方', mode.area('plants')[1] - 1.5], [zm, '僵尸方', mode.area('zombies')[0] + 1.5]]) {
      ok(gap(list) >= 3.4, id + ' ' + nm + '彼此隔开（' + gap(list).toFixed(1) + ' 米）');
      const tips = list.filter((c) => Math.abs(c.z) < 1e-9);
      ok(tips.length === 1, id + ' ' + nm + '恰有一人站在路的正中');
      const tip = tips[0], s = Math.sign(front); // s：尖端往自己基地那边退的方向（植物 -1、僵尸 +1）
      // 尖端站在最前面：默认在开局区域前沿往里 1.5 米；那里站不了人（据点争夺：路的正中是本方据点）就沿路正中线往地图中间挪（最多 6 米）
      ok(tip.x * s <= Math.abs(front) + 1e-9 && tip.x * s >= Math.abs(front) - 6.01, id + ' ' + nm + '的尖端站在最前面（x = ' + tip.x.toFixed(1) + '）');
      ok(list.every((c) => c === tip || (c.x - tip.x) * s > 0), id + ' ' + nm + '其余的人都在尖端身后');
    }
    ok(pl[0].z === 0, id + ' 玩家站在红砖路的正中线上');
    near(pl[0].yaw, Math.PI / 2, 1e-9, id + ' 玩家面朝对手方');
    if (id === 'garden') ok(pl.every((c) => Math.abs(c.z) <= 15.5), '花园保卫：植物方收窄到生命之树前后');
    if (id === 'conquest') ok(pl.every((c) => Math.hypot(c.x + 16, c.z) >= 6.8) && zm.every((c) => Math.hypot(c.x - 16, c.z) >= 6.8), '据点争夺：开局不站在本方据点里');
  }
  const big = mk(7, 'tdm').chars;
  ok(gap(big.filter((c) => c.team === 'plants')) >= 3.4 && gap(big.filter((c) => c.team === 'zombies')) >= 3.4, '7 v 7 也隔得开');
  // 障碍、泳池、补给点、树冠、屋顶下面都不能站人
  const cols = new Colliders();
  cols.pyramid(-14.5, 14, 3.6, 2.96, 4.66, 6, Math.PI / 6);
  const hard = mk(7, 'tdm', {
    cols, nav: { free: (x, z) => !(x > -16 && x < -13 && z > 2 && z < 8) },
    pools: [{ x: 14, z: -10, hw: 3, hd: 2, y: 0.22 }], pickups: [[-12, -10]], canopies: [[-14.5, -20, 4, 5, 7]],
  }).chars;
  ok(hard.every((c) => !(c.x > -16 && c.x < -13 && c.z > 2 && c.z < 8)), '不站在障碍里');
  ok(hard.every((c) => !(Math.abs(c.x - 14) < 4 && Math.abs(c.z + 10) < 3)), '不站在泳池里');
  ok(hard.every((c) => Math.hypot(c.x + 12, c.z + 10) >= 3), '不压着补给点');
  ok(hard.every((c) => Math.hypot(c.x + 14.5, c.z + 20) >= 5.6), '不站在树冠下');
  ok(hard.every((c) => ceilAt(cols, c.x, c.z, 0.4, 4.5, 0) === Infinity), '不站在屋顶下'); // 六棱锥屋顶：按实际覆盖范围查，不按外接圆半径量
  ok(hard.every((c) => c.alive), '有障碍时也人人有位置');
}
// --- 职业数据表 ---
{
  for (const t of Object.values(TEAMS)) for (const id of t.classes) ok(CLASSES[id] && CLASSES[id].team === t.id && !CLASSES[id].boss, '队伍里的职业都已注册：' + id);
  const c = CLASSES.corn, w = c.weapon;
  ok(c.team === 'plants' && c.abilities.length === 2 && c.ult && c.ult.id === 'barrage', '玉米投手：两个技能、大招是玉米火箭炮');
  ok(c.abilities[0].id === 'cannon' && c.abilities[1].id === 'rocket', '玉米投手：1 技能玉米加农炮、2 技能火箭跳');
  ok(c.ultCharge === 1.15 && /18 发/.test(c.ult.desc), '玉米投手：大招充能速度 ×1.15、一次抛射 18 发');
  // 造成伤害换来的充能：玉米投手 ×1.15（玩家与电脑都算），其他职业不变
  const gg = { settings: { ultRate: 1 }, audio: { play: () => {} } };
  const mkc = (id, isPlayer) => Object.assign(Object.create(Character.prototype), { game: gg, cls: CLASSES[id], isPlayer, isHuman: isPlayer, ult: 0 });
  const k1 = mkc('corn', true), k2 = mkc('office', true), k3 = mkc('corn', false);
  k1.addUlt(10); k2.addUlt(10); k3.addUlt(10);
  ok(Math.abs(k1.ult - 11.5) < 1e-9 && k2.ult === 10 && Math.abs(k3.ult - 11.5) < 1e-9, '玉米投手：伤害换来的大招充能 ×1.15，其他职业不变');
  ok(w.dual === true && w.kind === 'kernel', '玉米加特林：双持、发射玉米粒');
  ok(w.spinUp > 0 && w.spinDown > 0 && w.intervalHot < w.interval, '玉米加特林：预热后射速更高');
  ok([...c.desc].length <= 60, '玉米投手：简介两行以内放得下（职业详情框每行约 30 字）');
}

// --- 镜头外推：peek() 预测的落点必须与 move() 实际走完的位置一致（对不上，镜头与人物之间又会一抽一抽）---
{
  const cols = new Colliders();
  cols.box(6, 0, 1, 2, 0, 2); // 一堵墙：x ∈ [5, 7]
  cols.box(0, -8, 2, 1, 0, 0.2); // 一级 0.2 米高的台阶：z ∈ [-9, -7]
  cols.gable(0, 12, 4, 4, 2.2, 2.6, 0, { flat: true }); // 平顶板：底下能走，顶面 2.6 米
  const noop = () => {};
  const g = { world: { cols, bounds: { minX: -60, maxX: 60, minZ: -60, maxZ: 60 }, pools: null }, audio: { play: noop }, fx: { shock: noop, dust: noop, splash: noop, p: noop, ring: noop, impact: noop, burst: noop } };
  const mk = (id, o = {}) => Object.assign(Object.create(Character.prototype), {
    game: g, cls: CLASSES[id], team: CLASSES[id].team, hitR: CLASSES[id].radius, pos: new THREE.Vector3(), vel: new THREE.Vector3(), kb: new THREE.Vector3(),
    cmd: { move: new THREE.Vector2(), jump: false, sprint: false, fire: false, ads: false, aimYaw: 0 },
    st: { stunT: 0, hasteT: 0, hasteMul: 1, slowT: 0, slowMul: 1, rocketAir: 0, jumpT: 0, jumpMul: 1, launchT: 0, rocketT: 0 },
    dash: null, burrow: false, barrel: false, mount: null, grounded: true, fuel: 0, visY: 0, visV: 0, yaw: 0, pitch: 0, isPlayer: false, stepDist: 0, wadeAcc: 0, inWater: false, groundH: 0, landV: 0, jetOn: false,
  }, o);
  const out = new THREE.Vector3();
  const dts = [1 / 60, 1 / 30, 1 / 144, 0.034, 1 / 45, 0.02, 1 / 75, 0.025]; // 帧时间忽长忽短
  let worst = 0, steps = 0;
  const run = (c, n, each) => {
    for (let i = 0; i < n; i++) {
      if (each) each(i);
      const dt = dts[i % dts.length];
      c.peek(dt, out); c.move(dt, c.st.stunT > 0); c.updateVis(dt);
      worst = Math.max(worst, Math.abs(out.x - c.pos.x), Math.abs(out.y - c.visY), Math.abs(out.z - c.pos.z)); steps++;
    }
  };
  // 起步、匀速、斜走、冲刺、急停
  const a = mk('office');
  a.cmd.move.set(0, 1); run(a, 40);
  a.cmd.move.set(0.7, 0.7); a.cmd.sprint = true; run(a, 40);
  a.cmd.move.set(0, 0); a.cmd.sprint = false; run(a, 40);
  // 撞墙、贴墙滑行
  a.pos.set(2, 0, 0); a.cmd.move.set(1, 0.5); run(a, 60);
  // 上台阶、再走下来
  a.pos.set(0, 0, -5); a.vel.set(0, 0, 0); a.cmd.move.set(0, -1); run(a, 80);
  // 起跳、落地
  a.cmd.move.set(0, 0); a.pos.set(0, 0, 0); run(a, 20, (i) => { a.cmd.jump = i < 3; });
  // 屋顶底下起跳：头撞顶板
  a.pos.set(0, 0, 12); a.grounded = true; a.vel.set(0, 0, 0); run(a, 30, (i) => { a.cmd.jump = i < 3; });
  // 被击退（水平 + 竖直）
  a.pos.set(0, 0, 0); a.grounded = true; a.visY = 0; a.visV = 0; run(a, 30, (i) => { if (i === 0) a.kb.set(9, 3, -4); });
  // 加速、减速、眩晕
  a.st.hasteT = 1; a.st.hasteMul = 1.3; a.cmd.move.set(1, 0); run(a, 20);
  a.st.slowT = 1; a.st.slowMul = 0.5; run(a, 20);
  a.st.stunT = 0.3; run(a, 20); a.st.stunT = 0; a.st.slowT = 0; a.st.hasteT = 0;
  // 贴地冲撞 / 跃起砸地
  a.pos.set(-10, 0, 0); a.cmd.move.set(0, 0); run(a, 5);
  a.dash = { t: 0.18, dx: 0.6, dz: 0.8, speed: 17, leap: false, hit: new Set() }; run(a, 20);
  a.dash = { t: 0.3, dx: 1, dz: 0, speed: 12, leap: true, air: true, hit: new Set() }; a.pos.set(-10, 0.4, 0); a.grounded = false; a.visY = 0.4; run(a, 30);
  // 腾空、火箭跳升空后的空中转向
  a.dash = null; a.pos.set(0, 3, 0); a.grounded = false; a.visY = 3; a.vel.set(2, 1, 0); a.cmd.move.set(1, 1); run(a, 20);
  a.pos.set(0, 3, 0); a.grounded = false; a.visY = 3; a.vel.set(2, 1, 0); a.st.rocketAir = 1; run(a, 20); a.st.rocketAir = 0;
  // 喷气背包：空中按住跳跃键悬浮
  const b = mk('imp', { grounded: false, fuel: 2, visY: 1.5 }); b.pos.set(0, 1.5, 0); b.vel.set(0, -2, 0); b.cmd.move.set(0, 1);
  run(b, 40, () => { b.cmd.jump = true; });
  // 弹射升空（机甲被击毁 / 主动下机）：喷气点火期间重力打折，按住跳跃键不悬浮
  b.ejectT = 0.8; b.pos.set(0, 8, 0); b.grounded = false; b.visY = 8; b.vel.set(0, 11.5, 0); run(b, 40, () => { b.cmd.jump = true; });
  // 机甲展翼爬升：到飞行高度上限就停住，peek 与 move 停在同一个高度
  const m = mk('imp', { mech: { wing: MECH.wing.max, tight: false, thrust: false, glide: false, spread: false, fly: false }, grounded: false, visY: 0 });
  m.pos.set(0, 0, 0); m.vel.set(0, 0, 0); m.cmd.jump = true;
  let top = 0; run(m, 420, () => { top = Math.max(top, m.pos.y); });
  ok(top <= FLY_CEIL + 1e-9 && m.pos.y > FLY_CEIL - 0.05, '机甲展翼爬升：停在飞行高度上限 ' + FLY_CEIL + ' 米（最高 ' + top.toFixed(3) + ' 米，停在 ' + m.pos.y.toFixed(3) + ' 米）');
  // 被弹射到上限之上：压回上限，向上的速度清零
  b.ejectT = 0; b.pos.set(0, 25, 0); b.grounded = false; b.visY = 25; b.vel.set(0, 11.5, 0); run(b, 30, () => { b.cmd.jump = true; });
  ok(b.pos.y <= FLY_CEIL + 1e-9, '弹射到上限之上：脚底不会高过飞行高度上限（' + b.pos.y.toFixed(3) + ' 米）');
  ok(steps > 400, '外推检查的步数太少：' + steps);
  ok(worst < 1e-9, 'peek() 预测的落点与 move() 实际走完的位置不一致：最大误差 ' + worst + ' 米（共 ' + steps + ' 步）');
}

// --- 原子吐息：状态机（待机 → 蓄力 → 喷射 → 收束 → 待机）；lights: false 时不带点光源 ---
{
  const fx = new AtomicBreath({ radius: 0.45, charge: 0.5, lights: false });
  ok(fx.state === 'idle' && fx.power === 0 && !fx.beamMesh.visible, '原子吐息：初始待机');
  ok(!fx.group.children.some((o) => o.isLight), '原子吐息：lights: false 时不建点光源');
  fx.setLength(10);
  fx.fire();
  ok(fx.state === 'charge', '原子吐息：fire() 进入蓄力');
  for (let i = 0; i < 20; i++) fx.update(0.02); // 0.4 秒：还没蓄满
  ok(fx.state === 'charge' && fx.mouth > 0 && fx.power === 0, '原子吐息：蓄力期间只有嘴部光球');
  for (let i = 0; i < 10; i++) fx.update(0.02); // 0.6 秒：蓄满起喷
  ok(fx.state === 'fire' && fx.power >= 1, '原子吐息：蓄满后喷射');
  for (let i = 0; i < 25; i++) fx.update(0.02); // 0.5 秒：光束延伸到位并命中
  ok(fx.impact === 1 && fx.impactAge > 0, '原子吐息：打到尽头有命中光球');
  fx.surface = false;
  for (let i = 0; i < 100; i++) fx.update(0.02);
  ok(fx.impact === 0, '原子吐息：尽头没有东西挡着时不出命中光球');
  fx.surface = true;
  fx.stop();
  ok(fx.state === 'stop', '原子吐息：stop() 进入收束');
  for (let i = 0; i < 100; i++) fx.update(0.02);
  ok(fx.state === 'idle' && fx.power === 0 && fx.impact === 0 && !fx.beamMesh.visible, '原子吐息：收束完回到待机');
  fx.fire();
  fx.update(0.1);
  fx.stop();
  ok(fx.state === 'idle', '原子吐息：蓄力途中松手直接取消');
  // 光束材质固定双面、单遍（只有一个着色器变体）；镜头在代理圆柱里 / 外时只画内壁 / 外壁
  ok(fx.beamMat.side === THREE.DoubleSide && fx.beamMat.forceSinglePass === true, '原子吐息：光束材质固定双面单遍');
  fx.setOrigin(new THREE.Vector3(0, 0, 0)); fx.setDirection(new THREE.Vector3(0, 0, 1)); fx.setLength(10);
  const cam = { p: new THREE.Vector3(0, 2, -5), getWorldPosition(v) { return v.copy(this.p); } };
  fx._face(cam);
  ok(fx.uniforms.uInside.value === 1, '原子吐息：镜头在代理圆柱里时只画内壁');
  cam.p.set(0, 100, 0); fx._face(cam);
  ok(fx.uniforms.uInside.value === 0, '原子吐息：镜头在代理圆柱外时只画外壁');
  // 场景深度软遮挡：默认走解析深度；给了深度贴图就关掉硬件深度测试、按场景深度做软遮挡
  ok(fx.uniforms.uDepthOn.value === 0 && fx.beamMat.depthTest === true, '原子吐息：默认用解析深度');
  const fakeDepth = { isDepthTexture: true };
  fx.setSceneDepth(fakeDepth, 1920, 1080, 0.08, 900);
  ok(fx.uniforms.uDepthOn.value === 1 && fx.beamMat.depthTest === false && fx.uniforms.uDepthTex.value === fakeDepth, '原子吐息：给了场景深度贴图就改用软遮挡');
  ok(Math.abs(fx.uniforms.uInvRes.value.x - 1 / 1920) < 1e-9 && fx.uniforms.uNearFar.value.y === 900, '原子吐息：深度贴图尺寸与相机远近传给着色器');
  fx.setSceneDepth(null);
  ok(fx.uniforms.uDepthOn.value === 0 && fx.beamMat.depthTest === true, '原子吐息：传 null 退回解析深度');
  fx.dispose();
}

// --- 原子吐息的声音接线（audio.js 的 atomic 句柄）：蓄力开始放蓄力段、进入喷射时切到吐息段、松开收声、蓄力途中松手取消、句柄被收掉后补上、下机时释放 ---
{
  ok(MECH.atomic.charge === 2, '原子吐息：蓄力时长 2 秒');
  const CH = 1, FI = 2, ST = 3, DI = 4, calls = [];
  const mkSnd = () => ({ set: () => true, charge: () => calls.push(CH), fire: () => calls.push(FI), stop: () => calls.push(ST), dispose: () => calls.push(DI) });
  const g = { world: { cols: new Colliders() }, camera: new THREE.PerspectiveCamera(), time: 0, raycastTargets: () => null, fx: { flash: () => {}, impact: () => {} }, audio: { atomic: () => mkSnd() } };
  const c = Object.assign(Object.create(Character.prototype), {
    game: g, isPlayer: true, isHuman: true, brain: null, team: 'zombies', dmgScale: 1, st: { powerT: 0, linkT: 0 }, pos: new THREE.Vector3(0, 0, 0), muzzle: new THREE.Vector3(0, 2, 1),
    cmd: { fire: false, aimPoint: new THREE.Vector3(0, 2, 30), aimOrigin: new THREE.Vector3(0, 2, 0) },
    mech: { atomic: new AtomicBreath({ radius: 0.6, charge: MECH.atomic.charge, lights: false }), holdT: 0, lightT: 0, dmgT: 0, atomicSnd: null, atomicState: 'idle', fireT: 0, atomicCd: 0 },
  });
  const step = (n, holding) => { for (let i = 0; i < n; i++) c.atomicFx(1 / 60, holding); };
  const same = (a, b) => a.length === b.length && a.every((v, i) => v === b[i]);
  step(12, true); // 0.2 秒：还没到长按阈值
  ok(calls.length === 0 && c.mech.atomic.state === 'idle', '原子吐息的声音：短按不放蓄力声');
  step(12, true); // 0.4 秒：开始蓄力
  ok(same(calls, [CH]) && c.mech.atomic.state === 'charge', '原子吐息的声音：蓄力开始放蓄力段');
  ok(c.mech.breath === true, '原子吐息：蓄力时张嘴');
  step(Math.round(MECH.atomic.charge * 60) + 6, true); // 蓄满起喷
  ok(same(calls, [CH, FI]) && c.mech.atomic.state === 'fire', '原子吐息的声音：进入喷射时切到吐息段');
  // 暂停期间句柄被收掉（set 返回 false）后恢复：换一个新句柄并补上当前阶段的声音，不重复触发
  const dead = mkSnd(); dead.set = () => false; c.mech.atomicSnd = dead; calls.length = 0;
  step(3, true);
  ok(same(calls, [FI]) && c.mech.atomicSnd !== dead && c.mech.atomic.state === 'fire', '原子吐息的声音：句柄被收掉后重新创建并补上当前阶段');
  step(30, false); // 松开：收束
  ok(same(calls, [FI, ST]), '原子吐息的声音：松开收声');
  ok(c.mech.breath === false, '原子吐息：松开后合嘴');
  step(60, true); step(2, false); // 蓄力途中松手：直接取消
  ok(same(calls, [FI, ST, CH, ST]), '原子吐息的声音：蓄力途中松手取消');
  // 收束阶段句柄被收掉（暂停或卡顿超过 0.3 秒）：恢复时不该补播蓄力声
  step(150, true); // 蓄满起喷
  step(1, false);  // 刚松开：收束阶段
  ok(c.mech.atomic.state === 'stop', '原子吐息的声音：松开后进入收束阶段');
  const dead2 = mkSnd(); dead2.set = () => false; c.mech.atomicSnd = dead2; calls.length = 0;
  step(2, false);
  ok(calls.length === 0 && c.mech.atomicSnd === null, '原子吐息的声音：收束阶段句柄被收掉后不补播蓄力声');
  step(60, true); step(2, false); // 再蓄一次力后松手：句柄重新处于活动状态（下面测下机时释放）
  // 下机：释放声音句柄
  const last = c.mech.atomicSnd; calls.length = 0;
  c.rig = { legL: { group: {} }, legR: { group: {} }, armL: { group: {} }, armR: { group: {} }, root: { scale: { setScalar() {} }, rotation: { set() {} } } };
  c.cls = { mech: { cd: 5 } }; c.mechCd = 0; c.ammo = 0; c.reloadT = 0; c.jetOn = false; c.mech.rig = { dispose() {} }; c.mech.keep = { scale: 1, ammo: 0, reloadT: 0 };
  c.dropMech();
  ok(same(calls, [DI]) && last && c.mech === null, '原子吐息的声音：下机时释放句柄');
}

// --- 香橼激光的声音接线（audio.js 的 laser 句柄）：扣扳机建句柄并每帧更新、松开收声、句柄被收掉后重建、收起装备时收声、采样没解码出来时退回合成音 ---
{
  const played = [], calls = [];
  const mkSnd = () => ({ set: () => { calls.push('set'); return true; }, stop: () => calls.push('stop') });
  const g = { audio: { laser: (pos, vol) => { calls.push('laser:' + vol); return mkSnd(); }, play: (name) => played.push(name) } };
  const c = Object.assign(Object.create(Character.prototype), {
    game: g, mech: null, fireMode: 0, cls: { weapon: { type: 'beam', tick: 0.1, cost: 1, mag: 60, sfx: 'laser' } }, ammo: 60, reloadT: 0, streamT: 0, fireCd: 0, bloom: 0, rapid: null, cannonT: 0,
    burstLeft: 0, burstT: 0, meleeT: -1, dash: null, burrow: null, barrel: null, spin: null, st: { infT: 0 }, rig: { bendT: -1, kick() {} }, beamSnd: null, beamFx: null,
    cmd: { fire: false, reload: false }, pos: null, beam() { calls.push('beam'); }, beamOff() {},
  });
  const step = (n, fire) => { c.cmd.fire = fire; for (let i = 0; i < n; i++) c.weapon(1 / 60, false); };
  step(12, true);
  ok(c.beamSnd && calls.filter((x) => x === 'laser:0.8').length === 1 && calls.filter((x) => x === 'set').length === 12 && !played.includes('laser'), '香橼激光的声音：扣扳机建一次句柄并每帧更新，不叠合成音');
  step(2, false);
  ok(c.beamSnd === null && calls.filter((x) => x === 'stop').length === 1, '香橼激光的声音：松开扳机收声');
  const dead = mkSnd(); dead.set = () => false; c.beamSnd = dead; calls.length = 0;
  step(2, true);
  ok(c.beamSnd && c.beamSnd !== dead && calls.filter((x) => x === 'laser:0.8').length === 1, '香橼激光的声音：句柄被收掉后重新创建');
  c.clearGear();
  ok(c.beamSnd === null && calls.filter((x) => x === 'stop').length === 1, '香橼激光的声音：收起装备时收声');
  g.audio.laser = () => null; played.length = 0;
  step(12, true);
  ok(c.beamSnd === null && played.includes('laser') && played.every((x) => x === 'laser'), '香橼激光的声音：采样没解码出来时退回合成音');
}

// --- 原子吐息的伤害：喷射与收束阶段，光束穿过的每个敌人每 tick 秒掉 dps × tick 血；蓄力与待机时不掉血 ---
{
  ok(MECH.atomic.dps === 90 && MECH.atomic.tick === 0.1 && MECH.atomic.hit === 1.8, '原子吐息：每秒 90 伤害、每 0.1 秒结算一次、命中半径 1.8 米');
  // 沿光束方向（+Z）排三个敌人：10 米、25 米、50 米；再放一个横向偏出 5 米的
  const mk = (x, z) => ({ alive: true, burrow: false, team: 'plants', mount: null, pos: new THREE.Vector3(x, 0, z), bodyR: 0.45, bodyH: 1.5, headY: 1.7, headR: 0.3, dmg: 0, ticks: 0, last: null, takeDamage(a, by, info) { this.dmg += a; this.ticks++; this.last = { a, by, info }; } });
  const near1 = mk(0, 10), mid = mk(0, 25), far = mk(0, 50), side = mk(5, 20);
  const targets = [far, side, mid, near1]; // 故意打乱顺序：结算要沿光束一个个取出，不能漏、不能重复
  const res = { t: 0, target: null, head: false };
  // 与 game.js 的 raycastTargets 同一个约定：返回沿射线最近、还没算过的目标（共享的结果对象），没有就返回 null
  const raycastTargets = (ox, oy, oz, dx, dy, dz, maxT, radius, team, ignore, hitSet) => {
    let best = maxT, bt = null;
    for (const e of targets) {
      if (!e.alive || e.team === team || (hitSet && hitSet.has(e))) continue;
      const ex = e.pos.x - ox, ez = e.pos.z - oz, along = ex * dx + ez * dz;
      if (along < 0 || along > maxT || Math.abs(ex * dz - ez * dx) > e.bodyR + radius) continue;
      if (along < best) { best = along; bt = e; }
    }
    if (!bt) return null;
    res.t = best; res.target = bt;
    return res;
  };
  const impacts = [];
  const g = { world: { cols: new Colliders() }, camera: new THREE.PerspectiveCamera(), time: 0, raycastTargets, fx: { flash: () => {}, impact: (p, n, hex) => impacts.push([p.x, p.y, p.z, n.x, n.y, n.z, hex]) }, audio: { atomic: () => null } };
  const c = Object.assign(Object.create(Character.prototype), {
    game: g, isPlayer: true, isHuman: true, brain: null, team: 'zombies', dmgScale: 1, st: { powerT: 0, linkT: 0 }, pos: new THREE.Vector3(0, 0, 0), muzzle: new THREE.Vector3(0, 2, 1),
    cmd: { fire: false, aimPoint: new THREE.Vector3(0, 2, 30), aimOrigin: new THREE.Vector3(0, 2, 0) },
    mech: { atomic: new AtomicBreath({ radius: 0.6, charge: MECH.atomic.charge, lights: false }), holdT: 0, lightT: 0, dmgT: 0, atomicSnd: null, atomicState: 'idle', fireT: 0, atomicCd: 0 },
  });
  const step = (n, holding, dt = 1 / 60) => { for (let i = 0; i < n; i++) c.atomicFx(dt, holding); };
  const reset = () => { for (const e of targets) { e.dmg = 0; e.ticks = 0; } };
  const cool = () => { c.mech.fireT = 0; c.mech.atomicCd = 0; }; // 测试里直接清掉吐息的喷射计时（游戏里要等冷却结束才清零）
  const all = () => targets.reduce((s, e) => s + e.dmg, 0);
  step(Math.round((MECH.atomic.hold + MECH.atomic.charge) * 60) - 2, true); // 长按到蓄力快结束
  ok(c.mech.atomic.state === 'charge' && all() === 0, '原子吐息：蓄力期间不造成伤害');
  step(40, true); // 起喷，并让光束前端扫到最远处
  ok(c.mech.atomic.state === 'fire' && c.mech.atomic.head >= MECH.atomic.range, '原子吐息：光束前端扫到最远射程');
  ok(near1.ticks > 0 && mid.ticks > 0 && far.ticks > 0 && side.ticks === 0, '原子吐息：光束穿过的敌人都会受伤（穿过去不停），偏出光束的不受伤');
  ok(impacts.some((p) => p[0] === 0 && p[1] === 2 && p[2] === 10 && p[5] === -1 && p[6] === 0x9fdcff), '原子吐息：命中处溅出蓝白色火花');
  near(near1.last.a, 9, 1e-9, '原子吐息：每拍 9 点伤害');
  ok(near1.last.by === c && near1.last.info.kind === 'stream', '原子吐息：伤害算在玩家头上');
  reset(); cool();
  step(240, true); // 稳定喷射 4 秒（上限是 5 秒，见下面的「上限与冷却」）
  ok(near1.ticks === mid.ticks && mid.ticks === far.ticks, '原子吐息：同一拍里每个敌人只结算一次');
  near(near1.ticks, 40, 1, '原子吐息：稳定喷射 4 秒结算 40 拍');
  near(near1.dmg, 360, 9.01, '原子吐息：稳定喷射 4 秒正好掉 360 血（每秒 90）');
  ok(side.dmg === 0 && side.ticks === 0, '原子吐息：偏出光束的敌人不受伤');
  // 帧率很低时（每帧 0.25 秒）一帧里补上欠下的几拍，每秒结算的次数不随帧率变少
  reset(); cool();
  step(8, true, 0.25); // 2 秒
  near(near1.ticks, 20, 1.5, '原子吐息：低帧率下也按 0.1 秒一拍结算（2 秒 20 拍左右，差一拍看计时相位）');
  near(near1.dmg, 180, 9.01, '原子吐息：低帧率下 2 秒掉 180 血左右（每秒 90）');
  // 增伤倍率（老兵「火力全开」这类加成）照常生效
  c.st.powerT = 1; c.st.powerMul = 2; reset(); cool();
  step(60, true);
  near(near1.last.a, 18, 1e-9, '原子吐息：伤害吃增伤倍率');
  near(near1.dmg, 180, 9.01, '原子吐息：增伤 x2 时 1 秒掉 180 血');
  c.st.powerT = 0;
  // 电脑的吐息伤害打折（见 MECH.atomic.aiMul），玩家的不变
  c.isPlayer = false; c.isHuman = false; reset(); cool();
  step(60, true);
  near(near1.last.a, 9 * MECH.atomic.aiMul, 1e-9, '原子吐息：电脑的吐息伤害按 aiMul 打折');
  near(near1.dmg, 90 * MECH.atomic.aiMul, 9.01 * MECH.atomic.aiMul, '原子吐息：电脑的吐息 1 秒掉 90 × aiMul 血');
  ok(Math.round(near1.last.a) === 3, '原子吐息：电脑每拍取整后正好 3 点（原来每拍 2 点，正好 +50%）');
  c.isPlayer = true; c.isHuman = true;
  // 松开：收束阶段光束还剩一截，尾端扫到之前远处的敌人照样受伤；光束收完后不再掉血
  step(1, false);
  ok(c.mech.atomic.state === 'stop', '原子吐息：松开后进入收束');
  const before = { n: near1.ticks, m: mid.ticks, f: far.ticks };
  step(30, false); // 尾端 0.5 秒扫完全程
  ok(c.mech.atomic.state === 'idle', '原子吐息：收束完毕');
  ok(mid.ticks > before.m && far.ticks > before.f, '原子吐息：收束阶段尾端扫到之前，远处的敌人照样受伤');
  const end = { n: near1.ticks, m: mid.ticks, f: far.ticks };
  step(120, false); // 待机 2 秒
  ok(near1.ticks === end.n && mid.ticks === end.m && far.ticks === end.f, '原子吐息：光束收完后不再造成伤害');
}

// --- 原子吐息的上限与冷却：一次最多喷 5 秒，喷满就强制收束并冷却 3 秒（过热）；没喷满就松手不算过热、计时清零，下次吐息照样能喷满；冷却期间按住开火键无效；冷却结束后重新计 ---
{
  ok(MECH.atomic.max === 5 && MECH.atomic.cd === 3, '原子吐息：最多持续 5 秒、冷却 3 秒');
  const g = { world: { cols: new Colliders() }, camera: new THREE.PerspectiveCamera(), time: 0, raycastTargets: () => null, fx: { flash: () => {}, impact: () => {} }, audio: { atomic: () => null } };
  const mk = () => Object.assign(Object.create(Character.prototype), {
    game: g, isPlayer: true, brain: null, team: 'zombies', dmgScale: 1, st: { powerT: 0, linkT: 0 }, pos: new THREE.Vector3(0, 0, 0), muzzle: new THREE.Vector3(0, 2, 1),
    cmd: { fire: false, aimPoint: new THREE.Vector3(0, 2, 30), aimOrigin: new THREE.Vector3(0, 2, 0) },
    mech: { atomic: new AtomicBreath({ radius: 0.6, charge: MECH.atomic.charge, lights: false }), holdT: 0, lightT: 0, dmgT: 0, atomicSnd: null, atomicState: 'idle', fireT: 0, atomicCd: 0 },
  });
  const A = MECH.atomic, dt = 1 / 60;
  // 跟着走 sec 秒：返回这段时间里处于喷射状态多久；记录在角色身上的（跨多次调用累计）有：离开喷射的那一刻 cap、解锁的那一刻 unlock、冷却期间有没有蓄力或喷射 inLock
  const drive = (c, sec, holding, step = dt) => {
    const r = c.rec || (c.rec = { t: 0, fire: 0, cap: -1, unlock: -1, inLock: false });
    let fire = 0;
    for (let k = 0; k < Math.round(sec / step); k++) {
      c.atomicFx(step, holding); r.t += step;
      const st = c.mech.atomic.state;
      if (st === 'fire') { fire += step; r.fire += step; } else if (r.fire > 0 && r.cap < 0) r.cap = r.t;
      if (c.mech.atomicCd > 0 && (st === 'charge' || st === 'fire')) r.inLock = true;
      if (r.cap >= 0 && r.unlock < 0 && c.mech.atomicCd <= 0) r.unlock = r.t;
    }
    return { fire, cap: r.cap, unlock: r.unlock, inLock: r.inLock };
  };
  // 一直按住：蓄满后喷满 5 秒被强制收束，再按 2 秒也没用
  let c = mk(), o = drive(c, A.hold + A.charge + A.max + 2, true);
  ok(o.cap > 0 && c.mech.atomic.state !== 'fire' && c.mech.atomicCd > 0 && c.mech.breath === false, '原子吐息：一直按住，喷满 5 秒后强制收束并进入冷却');
  ok(Math.abs(o.fire - A.max) < 0.04, '原子吐息：喷射时长 5 秒（按帧数出来 ' + o.fire.toFixed(3) + ' 秒）');
  ok(!o.inLock, '原子吐息：冷却期间按住开火键不会蓄力');
  o = drive(c, A.cd - 2 + 1, true); // 冷却剩下的时间走完时还按着（前面已经走掉 2 秒）：立刻重新蓄力，计时从头算
  ok(Math.abs(o.unlock - o.cap - A.cd) <= dt + 1e-9, '原子吐息：冷却 3 秒（实际 ' + (o.unlock - o.cap).toFixed(3) + ' 秒）');
  ok(c.mech.atomic.state === 'charge' && c.mech.fireT === 0, '原子吐息：冷却结束后重新蓄力，计时清零');
  // 没喷满就松手：不算过热，计时清零——喷 3 秒、松开 0.6 秒、再按住：第二段照样能喷满 5 秒才被强制收束
  c = mk(); o = drive(c, A.hold + A.charge + 3, true);
  ok(c.mech.atomicCd === 0 && c.mech.atomic.state === 'fire' && Math.abs(c.mech.fireT - 3) < 0.04, '原子吐息：喷 3 秒（没喷满）不会进冷却');
  o = drive(c, 0.6, false);
  ok(c.mech.fireT === 0 && c.mech.atomicCd === 0, '原子吐息：没喷满就松手，计时清零（不接着算）');
  o = drive(c, A.hold + A.charge + A.max + 2, true);
  ok(c.mech.atomicCd > 0 && c.mech.atomic.state !== 'fire' && Math.abs(o.fire - A.max) < 0.04, '原子吐息：松一下再喷，第二段照样喷满 5 秒才强制收束（第二段喷了 ' + o.fire.toFixed(3) + ' 秒）');
  // 帧率很低时（每帧 0.25 秒）也是 5 秒
  c = mk(); o = drive(c, A.hold + A.charge + A.max + 4, true, 0.25); // 再按 4 秒：冷却 3 秒走完（之后要按住 0.35 秒才开始蓄力，不会再喷出来）
  ok(Math.abs(o.fire - A.max) < 0.26, '原子吐息：低帧率下也是喷满 5 秒（' + o.fire.toFixed(2) + ' 秒）');
  ok(Math.abs(o.unlock - o.cap - A.cd) <= 0.25 + 1e-9, '原子吐息：低帧率下冷却也是 3 秒（' + (o.unlock - o.cap).toFixed(2) + ' 秒）');
}

// --- 电脑骑上机甲后的升空连招（ai.js 的 BotBrain.mechBreath）：看得见敌人、距离合适、飞翼之力够就展翼起飞，同时按住开火键蓄力；
//     第一段朝目标往前飞（推进到离目标 standoff 米）并喷 rand(fire) 秒，第二段绕着目标盘旋（把距离拉回 ring 米）再喷 rand(fire) 秒，然后滑翔落地并进入冷却；
//     喷之前与蓄力期间目标丢失就收手；机甲被收走时清掉状态 ---
{
  const B = MECH.ai.breath, W = MECH.wing, dt = 1 / 60;
  ok(B.after[0] > 0 && B.after[0] < B.after[1] && B.nearMin < B.near && B.near < B.far && B.back > 0 && B.fire[0] <= B.fire[1] && B.wing <= W.max && B.standoff < B.near && B.standoff < B.ring && B.push > 0 && B.push <= 1 && B.orbit > 0 && B.orbit <= 1,
    '升空连招：数值表自洽（骑上后先等 after 秒再第一次升空；起飞距离够往前飞一段；盘旋半径比落点远）');
  ok(W.airRecharge === 0.15 && W.recharge === 3.2, '飞翼之力：空中回充是落地回充速度的 15%（落地每秒 ' + W.recharge + '，空中每秒 ' + (W.recharge * W.airRecharge).toFixed(2) + '）');
  ok(B.cd[0] === 5 && B.cd[1] === 8, '升空连招：落地冷却 5 ~ 8 秒（' + B.cd.join(' ~ ') + '）');
  const ch = { pos: new THREE.Vector3(), vel: new THREE.Vector3(), groundH: 0, grounded: true, dash: null, cmd: { jump: false, fire: false }, mech: null };
  const brain = new BotBrain(ch, { difficulty: 'normal' });
  const tgt = { pos: new THREE.Vector3(10, 0, 0), alive: true };
  brain.target = tgt; brain.seen = true;
  let alt = 0, vy = 0, hold = 0, maxAlt = 0, firedFor = 0, airT = 0, beams = 0, lastSt = 'idle', wingMin = W.max, swept = 0, lastAng = null;
  const mount = (wing = W.max) => {
    ch.mech = { wing, atomic: new AtomicBreath({ radius: 0.6, charge: MECH.atomic.charge, lights: false }), seqT: 99, readyAt: 0 }; // 召唤流程已走完
    ch.grounded = true; ch.pos.set(0, 0, 0); ch.vel.set(0, 0, 0); ch.cmd.jump = false; ch.cmd.fire = false;
    alt = 0; vy = 0; hold = 0; maxAlt = 0; firedFor = 0; airT = 0; beams = 0; lastSt = 'idle'; wingMin = wing; swept = 0; lastAng = null;
  };
  const dist = () => Math.hypot(tgt.pos.x - ch.pos.x, tgt.pos.z - ch.pos.z);
  // 跟着状态机走 n 步：高度按 character.js 的 wingVy 算（空中按住跳跃键爬升、松开滑翔，滑翔不耗能），飞翼之力按 move() 的回充规则算（落地全速、空中松开跳跃键按 airRecharge 倍、按住时不回充），水平按 drive()（空中速度 airSpeed × 走位比例、阻尼 6），吐息按 atomic.js 的 fire / stop / update
  const tick = (n) => {
    for (let i = 0; i < n; i++) {
      ch.cmd.jump = false; ch.cmd.fire = false; // 每帧开头清掉指令（BotBrain.update 就是这么做的）
      brain.mechBreath(dt, brain.target && brain.target.alive ? brain.target : null);
      const m = ch.mech;
      if (!m) return;
      const b = brain.breath, flying = !!b && b.phase !== 'fall';
      const sp = ch.grounded ? MECH.speed : MECH.airSpeed, k = Math.exp(-(ch.grounded ? 13 : 6) * dt);
      const tx = flying ? b.mx * sp : 0, tz = flying ? b.mz * sp : 0;
      ch.vel.x = tx + (ch.vel.x - tx) * k; ch.vel.z = tz + (ch.vel.z - tz) * k;
      ch.pos.x += ch.vel.x * dt; ch.pos.z += ch.vel.z * dt;
      if (ch.grounded) { if (ch.cmd.jump) { vy = 8.4 * MECH.jump; ch.grounded = false; } }
      else {
        if (ch.cmd.jump && m.wing > 0) { vy = W.climb + (vy - W.climb) * Math.exp(-5 * dt); m.wing -= dt; }
        else { vy -= 22 * dt; if (m.wing > 0 && vy < -W.glide) vy = -W.glide; } // 滑翔：下落速度封顶，不再消耗飞翼之力
        alt += vy * dt;
        if (alt <= 0) { alt = 0; vy = 0; ch.grounded = true; }
        ch.pos.y = alt; ch.vel.y = vy; // 状态机读的是角色身上的高度与竖直速度
      }
      if (m.wing < 0) m.wing = 0;
      m.wing = Math.min(W.max, m.wing + W.recharge * (ch.grounded ? 1 : ch.cmd.jump ? 0 : W.airRecharge) * dt); // 回充（character.js 的 move）：落地全速，空中松开跳跃键时按 airRecharge 倍，按住时不回充
      maxAlt = Math.max(maxAlt, alt); if (!ch.grounded) airT += dt;
      wingMin = Math.min(wingMin, m.wing);
      hold = ch.cmd.fire ? hold + dt : 0;
      if (ch.cmd.fire && hold >= MECH.atomic.hold) m.atomic.fire(); else m.atomic.stop();
      m.atomic.update(dt);
      if (m.atomic.state === 'fire') firedFor += dt;
      if (m.atomic.state === 'fire' && lastSt !== 'fire') beams++;
      lastSt = m.atomic.state;
      if (b && b.phase === 'orbit') { // 累加盘旋阶段绕目标转过的角度
        const ang = Math.atan2(ch.pos.z - tgt.pos.z, ch.pos.x - tgt.pos.x);
        if (lastAng !== null) { let da = ang - lastAng; if (da > Math.PI) da -= 2 * Math.PI; if (da < -Math.PI) da += 2 * Math.PI; swept += da; }
        lastAng = ang;
      }
    }
  };
  const untilBreath = () => { for (let i = 0; i < 400 && !brain.breath; i++) tick(1); };
  const untilState = (s) => { for (let i = 0; i < 900 && (!ch.mech || ch.mech.atomic.state !== s); i++) tick(1); };
  const untilLeg = (leg) => { for (let i = 0; i < 1200 && !(brain.breath && brain.breath.leg === leg); i++) tick(1); };
  const untilLanded = () => { for (let i = 0; i < 900 && brain.breath; i++) tick(1); };
  tick(1);
  ok(brain.breath === null && brain.mounted === false && !ch.cmd.jump && !ch.cmd.fire, '升空连招：没骑机甲时什么都不做');
  mount();
  tick(1);
  ok(brain.mounted && brain.breath === null && brain.breathCd >= B.after[0] - 1e-9 && !ch.cmd.jump && !ch.cmd.fire, '升空连招：刚骑上机甲先等一会儿（breathCd 取自 after）');
  // 召唤流程还没走完（落地声 / 启动音还在放，指令锁定）：不出连招；启动音放完才开始
  mount(); ch.mech.seqT = 0; ch.mech.readyAt = 5.2; brain.breathCd = 0;
  tick(1);
  ok(brain.breath === null && !ch.cmd.jump && !ch.cmd.fire, '升空连招：召唤流程没走完（落地声 / 启动音还在放）时不出连招');
  ch.mech.seqT = 5.2;
  tick(1);
  ok(!!brain.breath && ch.cmd.jump && ch.cmd.fire, '升空连招：启动音放完（seqT 到了 readyAt）才开始');
  brain.mounted = false; brain.breath = null; // 复位：下面从头再走一遍
  untilBreath();
  ok(brain.breath && brain.breath.phase === 'push' && brain.breath.leg === 0 && ch.cmd.jump && ch.cmd.fire && !ch.grounded, '升空连招：看得见敌人、距离合适就展翼起飞，同时按住开火键蓄力');
  untilState('fire');
  ok(ch.mech.atomic.state === 'fire' && brain.breath.phase === 'push' && brain.breath.leg === 0, '升空连招：第一段蓄满后在空中喷射');
  ok(alt > B.alt - B.lo && alt < B.alt + B.hi + 0.3, '升空连招：喷射时稳在 alt 上下（离地 ' + alt.toFixed(2) + '）');
  ok(dist() < B.standoff + 0.6 && dist() > B.standoff - 1.2, '升空连招：第一段已经往前飞到离目标 standoff 米左右（实际 ' + dist().toFixed(2) + ' 米）');
  untilLeg(1);
  tick(1);
  ok(brain.breath && brain.breath.phase === 'orbit' && brain.breath.leg === 1 && !brain.breath.done && ch.cmd.fire && ch.mech.atomic.state === 'stop', '升空连招：第一段喷完接着进入盘旋，光束收束的同时重新按住开火键');
  untilState('fire');
  ok(ch.mech.atomic.state === 'fire' && brain.breath.phase === 'orbit' && brain.breath.leg === 1, '升空连招：盘旋中蓄满后第二次喷射');
  ok(Math.abs(swept) > 0.5, '升空连招：进入盘旋到第二次喷射已经绕着目标转过一段（实际 ' + (Math.abs(swept) * 180 / Math.PI).toFixed(0) + '°）');
  ok(dist() > B.ring - 1.5 && dist() < B.ring + 1.5, '升空连招：盘旋时把距离拉回 ring 米左右（实际 ' + dist().toFixed(2) + ' 米）');
  untilLanded();
  ok(brain.breath === null && ch.grounded && ch.mech.atomic.state !== 'fire', '升空连招：第二段喷完就滑翔落地');
  ok(beams === 2, '升空连招：一套连招喷两次（实际 ' + beams + ' 次）');
  ok(firedFor >= 2 * (B.fire[0] - 0.05) && firedFor <= 2 * (B.fire[1] + 0.05), '升空连招：两段喷射时长都在 fire 范围内（合计 ' + firedFor.toFixed(2) + ' 秒）');
  ok(airT > 8 && airT < 13, '升空连招：一次连招在空中待 9 ~ 11 秒左右（实际 ' + airT.toFixed(1) + ' 秒）');
  ok(maxAlt > B.alt - B.lo && maxAlt < B.alt + B.hi + 0.6, '升空连招：最高离地不超过 alt + hi 加一点惯性（实际 ' + maxAlt.toFixed(2) + '）');
  ok(wingMin > 0, '升空连招：全程飞翼之力没耗尽（最低 ' + wingMin.toFixed(2) + ' / ' + W.max + '）');
  ok(brain.breathCd > B.cd[0] * 0.9, '升空连招：落地后进入冷却（' + brain.breathCd.toFixed(1) + ' 秒）');
  // 起飞时飞翼之力刚好只有门槛那么多：整套连招照样打得完
  mount(B.wing); brain.breathCd = 0; brain.seen = true;
  untilBreath();
  ok(!!brain.breath, '升空连招：飞翼之力刚好等于门槛也能起飞');
  untilLanded();
  ok(beams === 2 && wingMin > 0, '升空连招：飞翼之力只有门槛那么多时也能打完两段（最低剩 ' + wingMin.toFixed(2) + '）');
  // 蓄力途中目标丢失：收手，不喷射
  mount(); brain.breathCd = 0; brain.seen = true;
  untilBreath(); untilState('charge');
  ok(ch.mech.atomic.state === 'charge', '升空连招：重新起飞后进入蓄力');
  brain.seen = false;
  tick(60); // 丢失 1 秒
  ok(brain.breath && brain.breath.phase === 'fall' && ch.mech.atomic.state !== 'fire' && firedFor === 0 && !ch.cmd.fire && !ch.cmd.jump, '升空连招：蓄力期间目标丢失就收手，不喷射');
  ch.cmd.jump = true; brain.mechBreath(dt, null); // 模拟电脑的喷气背包逻辑在滑翔途中按了跳跃键
  ok(!ch.cmd.jump && brain.breath && brain.breath.phase === 'fall', '升空连招：滑翔落地途中跳跃键归状态机管，不会又展翼爬升');
  // 第二段蓄力途中目标丢失：第一段已经喷完，第二段不再喷
  mount(); tick(1); // 上一轮收手后落地
  brain.breathCd = 0; brain.seen = true; untilBreath(); untilLeg(1);
  brain.seen = false; tick(60);
  ok(brain.breath && brain.breath.phase === 'fall' && ch.mech.atomic.state !== 'fire' && beams === 1 && !ch.cmd.fire, '升空连招：第二段蓄力期间目标丢失就收手（只喷了一次）');
  // 喷射期间目标丢失：这一段照常喷完，喷完才收手
  mount(); tick(1);
  brain.breathCd = 0; brain.seen = true; untilBreath(); untilState('fire');
  brain.seen = false; tick(60);
  ok(brain.breath && brain.breath.phase === 'push' && ch.mech.atomic.state === 'fire' && ch.cmd.fire, '升空连招：喷射期间目标丢失不影响这一段');
  untilLeg(1); tick(30);
  ok(brain.breath && brain.breath.phase === 'fall' && beams === 1, '升空连招：第一段喷完时目标还丢着，就不再打第二段');
  // 看不见 / 不够远 / 贴脸 / 飞翼之力不够：不升空
  mount(); tick(1); // 上一轮收手后落地
  brain.breathCd = 0; brain.seen = false; brain.breathBack = 0; tick(2);
  ok(!brain.breath, '升空连招：看不见敌人时不升空');
  brain.breathCd = 0; brain.seen = true; tgt.pos.set(B.near - 1, 0, 0); tick(2);
  ok(!brain.breath, '升空连招：离目标不够远时先不升空（等 update() 让它后退拉开距离）');
  brain.breathBack = B.back; tick(2);
  ok(!!brain.breath, '升空连招：退满 back 秒还拉不开距离也起飞');
  mount(); brain.breath = null; brain.breathCd = 5; tick(1);
  brain.breathCd = 0; brain.breathBack = B.back; tgt.pos.set(B.nearMin - 1, 0, 0); tick(2);
  ok(!brain.breath, '升空连招：目标贴脸时不升空');
  tgt.pos.set(10, 0, 0); ch.mech.wing = B.wing - 1; brain.breathCd = 0; tick(2);
  ok(!brain.breath, '升空连招：飞翼之力不够时不升空');
  // 机甲被收走：清掉状态
  brain.breathCd = 0; ch.mech.wing = W.max; untilBreath();
  ok(!!brain.breath, '升空连招：条件恢复后重新起飞');
  ch.mech = null;
  tick(1);
  ok(brain.breath === null && brain.mounted === false, '升空连招：机甲被收走时清掉状态');
  // 吐息喷满上限后的冷却期间：不升空，等冷却结束
  mount(); tick(1); brain.breathCd = 0; brain.seen = true; ch.mech.atomicCd = 3; tick(2);
  ok(!brain.breath, '升空连招：吐息还在冷却时不升空');
  ch.mech.atomicCd = 0; tick(2);
  ok(!!brain.breath, '升空连招：吐息冷却结束后照常升空');
}

// --- 机甲去掉喷火：开火键只触发原子吐息，不再喷火、不耗弹、不换弹、不出声 ---
{
  ok(MECH.weapon.name === '原子吐息' && MECH.weapon.damage === undefined && MECH.weapon.sfx === undefined, '机甲：武器只剩原子吐息，没有火焰吐息的数值');
  const played = [];
  const g = { audio: { play: (name) => played.push(name) } };
  const c = Object.assign(Object.create(Character.prototype), {
    game: g, mech: { breath: false }, cmd: { fire: true, reload: true }, // gun 是取值器：骑在机甲上时返回 MECH.weapon
    ammo: 113, reloadT: 0, reloadDur: 0, reloadSt: 0, fireCd: 0, bloom: 0, streamT: 0, burstLeft: 0, rev: 0, rapid: null, cannonT: 0,
    dash: null, burrow: null, barrel: null, spin: null, mount: null, motorSnd: null, st: { infT: 0 }, rig: { bendT: -1 }, isPlayer: true,
  });
  for (let i = 0; i < 120; i++) c.weapon(1 / 60, false); // 按住开火键 2 秒
  ok(c.ammo === 113 && c.reloadT === 0 && played.length === 0 && c.mech.breath === false, '机甲：按住开火键不再喷火、不耗弹、不换弹');
}

// --- 机甲的使用限制：场上同时只能有一台；人类都能召唤；僵尸方有人类时，电脑僵尸不能用 ---
{
  const mk = (team, isHuman, mech) => ({ team, isHuman: !!isHuman, mech: mech || null });
  const me = mk('zombies', true), zBot = mk('zombies', false), pBot = mk('plants', false), pMan = mk('plants', true);
  const G = (chars) => ({ chars });
  ok(mechAllowed(G([me, zBot, pBot]), me), '机甲限制：人类在僵尸方，自己可以召唤');
  ok(!mechAllowed(G([me, zBot, pBot]), zBot), '机甲限制：人类在僵尸方，电脑僵尸不能召唤');
  ok(mechAllowed(G([pMan, zBot, pBot]), zBot), '机甲限制：人类在植物方，电脑僵尸可以召唤');
  ok(mechAllowed(G([zBot, pBot]), zBot), '机甲限制：没有人类时，电脑僵尸可以召唤');
  const rider = mk('zombies', false, {}), other = mk('zombies', false);
  ok(!mechAllowed(G([rider, other]), other), '机甲限制：场上已有一台，第二个不能召唤');
  ok(mechAllowed(G([rider, other]), rider), '机甲限制：场上那一台自己不受影响');
  ok(!mechAllowed(G([me, rider]), me), '机甲限制：电脑僵尸的机甲还在场上时，谁都不能再召');
}
// --- 机甲空投的冷却：从下机 / 被击毁 / 阵亡 / 换职业那一帧起算（见 character.js 的 dropMech），冷却中按 G 无效 ---
{
  ok(CLASSES.imp.mech.cd === 60, '机甲空投：冷却 60 秒（' + CLASSES.imp.mech.cd + ' 秒）');
}
// --- 机甲的护盾：400 血 + 400 护盾；护盾先于生命吸收伤害，护盾被打破的那一下没吸完的落在生命上；全被护盾挡下时不结算伤害、不给攻击者充能 ---
{
  ok(MECH.hp === 400 && MECH.shield === 400, '机甲：400 血 + 400 护盾');
  const hits = [], fxs = [], dmg = [], ult = [];
  const foe = { pos: new THREE.Vector3(8, 0, 0), isPlayer: false, team: 'plants', dmgDealt: 0, addUlt: (v) => ult.push(v) };
  const g = { time: 1, over: false, onDamage: (v, a, n) => dmg.push(n), player: { logDamage: () => {}, life: { dmg: 0 } }, fx: { burst: () => {}, text: () => {} } };
  const mk = (isPlayer) => {
    const c = Object.assign(Object.create(Character.prototype), {
      game: g, alive: true, invuln: 0, burrow: false, isPlayer, isHuman: isPlayer, grounded: true, team: 'zombies', st: { shieldT: 0, shieldMul: 1, jumpT: 0 },
      pos: new THREE.Vector3(0, 0, 0), yaw: 0, lastHurt: -9, topH: MECH.dim.topH,
      mech: { hp: MECH.hp, max: MECH.hp, shield: MECH.shield, shieldMax: MECH.shield, rig: { flash: 0, shield: { hit: (p, out) => { hits.push([p.x, p.y, p.z]); return out.set(p.x, p.y, p.z); } } } },
    });
    c.shieldHitFx = function (x, y, z, amount, attacker, hex) { fxs.push({ x, y, z, amount, hex }); };
    c.breakMech = function () { this.broke = true; this.mech = null; };
    return c;
  };
  // 电脑的机甲：子弹 100 → 护盾 300，生命不动；波纹落在子弹给的命中点上；反馈走护盾样式；不结算伤害、不充能
  let c = mk(false);
  let r = c.takeDamage(100, foe, { kind: 'pea', x: 1, y: 2, z: 0.5 });
  ok(r === 0 && c.mech.shield === 300 && c.mech.hp === 400 && c.mech.rig.flash === 0, '机甲护盾：子弹 100 全被护盾挡下（护盾 400 → 300，生命不动）');
  ok(hits.length === 1 && hits[0][0] === 1 && hits[0][1] === 2 && hits[0][2] === 0.5, '机甲护盾：波纹从子弹的命中点荡开');
  ok(fxs.length === 1 && fxs[0].amount === 100 && fxs[0].x === 1 && fxs[0].y === 2 && fxs[0].z === 0.5 && fxs[0].hex === 0x8fd8ff, '机甲护盾：受击反馈和打在手臂屏障上一样（护盾样式），数值是被挡下的 100');
  ok(dmg.length === 0 && ult.length === 0 && foe.dmgDealt === 0, '机甲护盾：全被挡下时不结算伤害数字、不给攻击者充能');
  // 爆炸 250：护盾 300 → 50，生命不动；波纹取爆炸中心的方向
  r = c.takeDamage(250, foe, { kind: 'explosion', pos: foe.pos });
  ok(r === 0 && c.mech.shield === 50 && c.mech.hp === 400 && hits.length === 2 && hits[1][0] === 8 && hits[1][1] === 0 && hits[1][2] === 0 && fxs.length === 2 && fxs[1].amount === 250, '机甲护盾：再挨 250 爆炸，护盾 300 → 50、生命不动；波纹朝爆炸中心');
  // 护盾只剩 50 时挨 100：护盾吸完，溢出的 50 落在生命上；护盾反馈只算被挡下的 50
  r = c.takeDamage(100, foe, { kind: 'explosion', pos: foe.pos });
  ok(r === 50 && c.mech.shield === 0 && c.mech.hp === 350 && hits.length === 3 && fxs.length === 3 && fxs[2].amount === 50 && dmg.length === 1 && dmg[0] === 50, '机甲护盾：护盾只剩 50 时挨 100，护盾吸完、溢出的 50 落在生命上（400 → 350）');
  // 护盾没了：近战 50 落在生命上，不再有护盾反馈
  r = c.takeDamage(50, foe, { kind: 'melee' });
  ok(r === 50 && c.mech.hp === 300 && c.mech.rig.flash === 0.1 && dmg.length === 2 && dmg[1] === 50 && ult.length === 2 && Math.abs(ult[0] - 50 / 7) < 1e-9 && hits.length === 3 && fxs.length === 3, '机甲护盾：护盾没了之后伤害照常落在生命上（350 → 300），不再有护盾反馈');
  // 玩家自己的机甲：少受 10%
  c = mk(true);
  r = c.takeDamage(100, foe, { kind: 'pea', x: 0, y: 1, z: 1 });
  ok(r === 0 && c.mech.shield === 310 && c.mech.hp === 400, '机甲护盾：玩家的机甲少受 10%（100 → 90，护盾 400 → 310）');
  // 护盾被打破的那一下：没吸完的那一截落在生命上；护盾反馈只算被挡下的部分
  hits.length = 0; fxs.length = 0; dmg.length = 0; ult.length = 0;
  r = c.takeDamage(500, foe, { kind: 'explosion', pos: foe.pos }); // 450：护盾 310 挡下，剩 140 落在生命上
  ok(r === 140 && c.mech.shield === 0 && c.mech.hp === 260 && fxs.length === 1 && fxs[0].amount === 310 && dmg.length === 1 && dmg[0] === 140, '机甲护盾：护盾被打破的那一下，溢出部分落在生命上（挡下 310，生命 400 → 260）');
  // 生命见底：机甲被击毁
  c.mech.hp = 10;
  r = c.takeDamage(50, foe, { kind: 'melee' });
  ok(r === 45 && c.broke === true && c.mech === null, '机甲护盾：生命见底时照常被击毁');
}

// --- 打在护盾上的反馈（手臂屏障与机甲护盾共用）：三颗火花；玩家攻击者还会看到带护盾标识的灰色数字 ---
{
  const texts = [], bursts = [];
  const g = { fx: { burst: (x, y, z, n) => bursts.push([x, y, z, n]), text: (p, s, cls) => texts.push([p.x, p.y, p.z, s, cls]) } };
  const c = Object.assign(Object.create(Character.prototype), { game: g, pos: new THREE.Vector3(1, 0, 2), topH: MECH.dim.topH });
  const me = { isPlayer: true, pos: new THREE.Vector3() }, bot = { isPlayer: false, pos: new THREE.Vector3() };
  c.shieldHitFx(3, 4, 5, 12, me, 0x8fd8ff);
  ok(bursts.length === 1 && bursts[0].join() === '3,4,5,3' && texts.length === 1 && texts[0][3] === '🛡️ 12' && texts[0][4] === 'shield' && texts[0][1] === MECH.dim.topH + 0.25, '护盾受击反馈：三颗火花 + 玩家攻击者看到「🛡️ 12」样式的灰色数字（飘在头顶上方）');
  c.shieldHitFx(3, 4, 5, 7, bot, 0x8fd8ff); c.shieldHitFx(3, 4, 5, 7, null, 0x8fd8ff);
  ok(bursts.length === 3 && texts.length === 1, '护盾受击反馈：电脑攻击者 / 没有攻击者时只有火花，没有数字');
}

// --- 机甲护盾的蜂窝护盾片（mechshield.js）：椭球壳挂在机甲根节点上，平时不画；被打中时在壳面朝命中点的那一点亮起一片，护盾被打破后淡出 ---
{
  const root = new THREE.Object3D(); root.position.set(10, 1, -4); root.rotation.y = 0.7; root.updateMatrixWorld(true);
  const sh = new MechShield(root), out = new THREE.Vector3(), p = new THREE.Vector3();
  ok(sh.mesh.parent === root && !sh.mesh.visible && sh.k === 1 && sh.hits.length === 12 && sh.hits.every((h) => h.w < -1e8) && sh.mat.depthTest === false && sh.mat.defines.CELLS === '50.0', '护盾：挂在机甲根节点上；没被打过时整个不画；壳面不做深度测试；蜂窝一圈 50 格');
  // 从正侧面（世界 -x 方向）打过来：护盾片亮在壳面朝那一侧的那一点（水平半径 1.75 米）
  sh.update(0.5, true);
  ok(!sh.mesh.visible, '护盾：没被打中时（时间在走）仍然不画');
  sh.hit(p.set(-5, 3.25, -4), out);
  const h = sh.hits[0];
  near(out.x, 8.25, 1e-6, '护盾：命中点投影到壳面朝它的那一点（x）'); near(out.y, 3.25, 1e-6, '护盾：命中点投影到壳面朝它的那一点（y）'); near(out.z, -4, 1e-6, '护盾：命中点投影到壳面朝它的那一点（z）');
  ok(h.w === sh.time && Math.abs(Math.hypot(h.x, h.z) - 1.75) < 1e-6 && Math.abs(h.y) < 1e-6, '护盾：命中记在椭球面上（水平半径 1.75、高度居中），时刻是当前时间');
  ok(sh.mesh.visible, '护盾：被打中的那一刻就开始画（命中点附近亮起一片）');
  // 从正上方打下来：落在壳顶上（中心 2.25 米 + 竖直半径 2.45 米）
  sh.hit(p.set(10, 20, -4), out);
  near(out.x, 10, 1e-6, '护盾：从上方打下来落在顶上（x）'); near(out.y, 1 + 2.25 + 2.45, 1e-6, '护盾：从上方打下来落在顶上（y）'); near(out.z, -4, 1e-6, '护盾：从上方打下来落在顶上（z）');
  ok(Math.abs(sh.hits[1].y - 2.45) < 1e-6, '护盾：顶上的命中在竖直半径 2.45 米处');
  // 命中点就在中心（贴脸、没有方向）：按机甲的正前方算
  sh.hit(p.set(10, 3.25, -4), out);
  near(out.x, 10 + 1.75 * Math.sin(0.7), 1e-6, '护盾：命中点在中心时按正前方算（x）'); near(out.z, -4 + 1.75 * Math.cos(0.7), 1e-6, '护盾：命中点在中心时按正前方算（z）');
  // 12 处命中满了就顶掉最老的一处
  for (let i = 0; i < 10; i++) sh.hit(p.set(10 + i, 3.25, -4), out);
  ok(sh.next === 1 && Math.abs(sh.hits[0].y) < 1e-6 && Math.abs(sh.hits[1].y - 2.45) < 1e-6, '护盾：同时最多 12 处命中，满了顶掉最老的一处');
  // 护盾片 0.6 秒后散尽：之后不再画；护盾被打破：残留的护盾片 0.25 秒内淡出、随后隐藏
  sh.update(0.7, true);
  ok(sh.k === 1 && !sh.mesh.visible, '护盾：命中 0.6 秒后护盾片散尽，不再画');
  sh.hit(p.set(-5, 3.25, -4), out);
  sh.update(0.1, false);
  ok(sh.k > 0.59 && sh.k < 0.61 && sh.mesh.visible && sh.mat.uniforms.uK.value === sh.k, '护盾：护盾被打破后 0.1 秒时淡到六成');
  sh.update(0.2, false);
  ok(sh.k === 0 && !sh.mesh.visible, '护盾：护盾被打破 0.25 秒后完全淡出、隐藏');
  sh.update(0.35, true);
  ok(sh.k === 1 && !sh.mesh.visible, '护盾：重新有护盾时恢复亮度，但护盾片已经散尽，仍然不画');
  sh.dispose();
  ok(sh.mesh.parent === null && sh.mesh.geometry.userData.shared === true, '护盾：销毁时从模型上摘下来；共用的球体不释放');
}

// --- 机甲的声音接线：空投砸地时响落地声 mechLand，小鬼坐进座舱后立刻接启动声 mechBoot（升速 10%），坐进座舱时响 mechThud ---
{
  const played = [];
  const g = { audio: { play: (...a) => played.push(a) }, fx: { flash: () => {}, dust: () => {}, shock: () => {} }, player: { onBlast: () => {} } };
  const c = Object.assign(Object.create(Character.prototype), {
    game: g, pos: { x: 0, y: 0, z: 0 }, isPlayer: true,
    mech: { rig: { root: { position: { y: 0 } }, flash: 0, act: () => {} }, landX: 0, landY: 0, landZ: 0, hopped: true, leapt: true, braked: true, landed: false, seated: true, booted: false, landDur: MECH_LAND_T, bootDur: MECH_BOOT_T, bootAt: 0, readyAt: 0 },
  });
  c.mechSeqFx(MECH_T_LAND);
  // 落地声满音量、按原速播放（第 7 个参数 exact）；启动声排在落地声响完、且小鬼坐进座舱之后（延后到 MECH_T_SEAT），升速 10%（第 4 个参数），带着「自己的声音」标记（第 6 个参数）：播放期间压低背景音乐
  ok(played.length === 2 && played[0][0] === 'mechLand' && played[0][2] === 1 && played[0][6] === true && played[1][0] === 'mechBoot' && played[1][2] === 1 && played[1][3] === MECH_BOOT_RATE && played[1][4] === MECH_T_SEAT - MECH_T_LAND && played[1][5] === true && played[1][6] === true && c.mech.bootAt === MECH_T_SEAT && c.mech.readyAt === MECH_T_SEAT + MECH_BOOT_T / MECH_BOOT_RATE && c.mech.rig.flash === 0, '机甲：空投砸地时响落地声；启动声排在小鬼坐进座舱的那一刻（落地声已经响完），升速 10%，并标记为玩家自己的声音（压低背景音乐）');
  played.length = 0;
  c.mechSeqFx(MECH_T_SEAT - 0.02); // 小鬼还没坐进座舱：启动音还没开始
  ok(played.length === 0 && !c.mech.booted && c.mech.rig.flash === 0, '机甲：小鬼坐进座舱之前不启动');
  c.mechSeqFx(MECH_T_SEAT + 0.01); // 坐进座舱：启动音响起，全身闪一下
  ok(played.length === 0 && c.mech.booted && c.mech.rig.flash === 0.1, '机甲：小鬼坐进座舱后立刻启动（全身闪一下）');
  played.length = 0;
  // 落地声比「砸地 → 坐进座舱」还长时（采样没截短）：仍然等落地声放完才接启动音
  c.mech.landed = false; c.mech.booted = false; c.mech.rig.flash = 0; c.mech.landDur = 1.3;
  c.mechSeqFx(MECH_T_LAND);
  ok(played.length === 2 && Math.abs(played[1][4] - 1.3) < 1e-9 && c.mech.bootAt === MECH_T_LAND + 1.3 && c.mech.readyAt === MECH_T_LAND + 1.3 + MECH_BOOT_T / MECH_BOOT_RATE, '机甲：落地声比坐进座舱晚放完时，启动声仍然排在落地声放完之后');
  played.length = 0;
  c.mech.seated = false;
  c.mechSeqFx(MECH_T_SEAT);
  ok(played.length === 1 && played[0][0] === 'mechThud' && played[0][2] === MECH_VOL.thud, '机甲：坐进座舱时响机甲专用的「咚」（音量取自 MECH_VOL）');
}

// --- 机甲启动前后的头部姿态：启动完成（交还操控）之前头一直低垂，之后用 MECH_WAKE_T 秒抬到准星角度 ---
{
  ok(mechNod(true, 0) === 1 && mechNod(true, 3) === 1 && mechNod(true, 99) === 1, '机甲低头：启动完成（交还操控）之前一直是 1');
  ok(mechNod(false, 0) === 1 && Math.abs(mechNod(false, MECH_WAKE_T / 2) - 0.5) < 1e-9 && mechNod(false, MECH_WAKE_T) === 0 && mechNod(false, MECH_WAKE_T + 5) === 0, '机甲低头：交还操控后 ' + MECH_WAKE_T + ' 秒内从 1 平滑降到 0（中途一半时正好 0.5），之后一直是 0');
  let mono = true, prev = 1;
  for (let i = 0; i <= 60; i++) { const v = mechNod(false, MECH_WAKE_T * i / 60); if (v > prev + 1e-12) mono = false; prev = v; }
  ok(mono && MECH_WAKE_T > 0.2 && MECH_WAKE_T < 1, '机甲低头：抬头的过程单调（不会先抬头再低回去），且抬得既看得见又不拖沓');
}

// --- 机甲音效的音量表与启动音压低背景音乐（audio.js）：音量都按实测响度校准到与原子吐息齐平，这里只核对接线 ---
{
  // 喷气类（反推、展翼尾喷、践踏起跳）不在表里：它们保持原来的音量，不过总线
  ok(Object.keys(MECH_VOL).join() === 'up,thud,slam,down,missile,boom' && Object.values(MECH_VOL).every((v) => Number.isFinite(v) && v > 0), '机甲音效：六个音量都在 MECH_VOL 里，且都是正数；喷气类不在表里');
  // 不建真实的音频上下文：只借用原型上的 _duckFor / _setDuck，背景音乐增益的调整记下来
  const calls = [];
  const a = Object.create(AudioSys.prototype);
  a.ctx = { currentTime: 0 }; a.breaths = new Set(); a.ducked = false; a.duckUntil = 0;
  a._applyMusicGain = (tc) => calls.push([a.ducked, tc]);
  a._duckFor(3.1);
  ok(a.ducked === true && calls.length === 1 && calls[0][0] === true && calls[0][1] === 0.12, '启动音：开始播放就把背景音乐压低（时间常数与原子吐息相同）');
  a.ctx.currentTime = 2; a._setDuck();
  ok(a.ducked === true && calls.length === 1, '启动音：播放期间一直压低');
  a.ctx.currentTime = 3.2; a._setDuck();
  ok(a.ducked === false && calls.length === 2 && calls[1][0] === false && calls[1][1] === 0.5, '启动音：播完后恢复背景音乐');
  // 原子吐息句柄还在出声时压低；启动音的压低时间不会把吐息的压低提前结束
  a.breaths.add({ on: true }); a._duckFor(1); // 当前 3.2 秒，压低到 4.2 秒
  ok(a.ducked === true, '原子吐息与启动音同时响：保持压低');
  a.ctx.currentTime = 4.5; a._setDuck();
  ok(a.ducked === true, '启动音播完但吐息还在喷：继续压低');
  a.breaths.clear(); a._setDuck();
  ok(a.ducked === false, '吐息收声后恢复');
}

// --- 截图模式 ---
{
  // 不依赖浏览器的假环境：画布、工具条、提示文字都只记录状态
  const cam = new THREE.PerspectiveCamera(64, 16 / 9, 0.08, 900);
  cam.position.set(3, 2.2, -4); cam.lookAt(0, 1, 0);
  const pos0 = cam.position.clone(), quat0 = cam.quaternion.clone();
  const cv = { style: {}, addEventListener() {}, toBlob(cb) { cb(new Blob([1, 2, 3], { type: 'image/png' })); } };
  const cls = () => ({ add() {}, remove() {}, toggle() {} });
  const game = {
    camera: cam, h: 720, adaptive: true, resScale: 0.7,
    renderer: { domElement: cv }, world: { cols: new Colliders(), bounds: { minX: -46, maxX: 46, minZ: -34, maxZ: 34 } }, player: { ch: { pos: new THREE.Vector3(0, 0, 0) }, sens: 1, invertY: false },
    post: {
      cinema: { dof: { amount: 0.65, focus: 9 } }, outside: 0, bounds: null,
      setDof(a, f) { this.cinema.dof.amount = a; if (f !== undefined) this.cinema.dof.focus = f; },
      setOutsideBlur(k, b) { this.outside = k; if (b) this.bounds = b; },
    },
    hud: { show(v) { game.hudShown = v; } }, render() { game.rendered = (game.rendered || 0) + 1; },
    _applyPR() { game.pr = (game.pr || 0) + 1; }, resize() { game.rs = (game.rs || 0) + 1; },
  };
  const msg = { textContent: '', classList: cls() }, bar = { classList: cls() }, listeners = {};
  globalThis.window = { addEventListener(t, f) { listeners[t] = f; } };
  // 工具条上的景深控件：开关、强度滑块、读数各记各的状态
  const evs = {}, mkCls = () => { const s = new Set(); return { add: (c) => s.add(c), remove: (c) => s.delete(c), toggle: (c, v) => { (v === undefined ? !s.has(c) : !!v) ? s.add(c) : s.delete(c); }, has: (c) => s.has(c) }; };
  const mkEl = (o) => Object.assign({ style: { setProperty() {} }, classList: mkCls(), addEventListener(t, f) { evs[o.id + ':' + t] = f; }, blur() { this.blurred = true; } }, o);
  const dofUi = { wrap: mkEl({ id: 'wrap' }), on: mkEl({ id: 'on', checked: true }), k: mkEl({ id: 'k', value: '0.35', disabled: false }), v: mkEl({ id: 'v', textContent: '' }) };
  const photo = new PhotoMode(game, bar, msg, dofUi);
  const ev = (o) => ({ preventDefault() {}, ...o });
  try {
    photo.open();
    ok(photo.active, '截图模式：已开启');
    ok(game.hudShown === false, '截图模式：HUD 隐藏');
    ok(game.adaptive === false && game.resScale === 1 && game.pr === 1 && game.rs === 1, '截图模式：按满分辨率渲染');
    ok(game.post.outside === 0.35 && game.post.bounds === game.world.bounds && game.post.cinema.dof.amount === 0, '截图模式：开启地图外模糊（默认 35%），关掉按深度的景深');
    ok(dofUi.v.textContent === '35%' && dofUi.k.disabled === false && !dofUi.wrap.classList.has('hidden'), '截图模式：景深控件默认开启、35%');
    // 景深开关与强度：关掉开关地图外就不糊；开关关着时拖强度不生效；打开后按强度设置
    dofUi.on.checked = false; evs['on:change']();
    ok(game.post.outside === 0 && dofUi.k.disabled === true && dofUi.v.textContent === '关' && dofUi.on.blurred === true, '截图模式：关掉景深开关后地图外不糊');
    dofUi.k.value = '0.4'; evs['k:input']();
    ok(game.post.outside === 0, '截图模式：开关关着时拖强度不生效');
    dofUi.on.checked = true; evs['on:change']();
    ok(game.post.outside === 0.4 && dofUi.k.disabled === false && dofUi.v.textContent === '40%', '截图模式：打开开关后按强度设置');
    dofUi.k.value = '1'; evs['k:input']();
    ok(game.post.outside === 1 && dofUi.v.textContent === '100%', '截图模式：强度拉满 100%');
    photo.update(0);
    near(cam.position.distanceTo(pos0), 0, 1e-6, '截图模式：刚进入时相机位置不变');
    ok(cam.quaternion.angleTo(quat0) < 1e-6, '截图模式：刚进入时相机朝向不变');
    // 按住鼠标拖动转视角（和观战模式一样）：画面跟着鼠标走，机位不动
    const yaw0 = photo.free.yaw, pitch0 = photo.free.pitch;
    photo.onDown(ev({ button: 0, pointerId: 1, clientX: 400, clientY: 300 }));
    photo.onMove(ev({ pointerId: 1, clientX: 460, clientY: 340 }));
    photo.onUp(ev({ pointerId: 1 }));
    photo.update(0); // 鼠标位移攒到下一帧才换算成视角（和观战模式一样）
    ok(photo.free.yaw < yaw0 && photo.free.pitch < pitch0, '截图模式：按住鼠标拖动转视角');
    near(cam.position.distanceTo(pos0), 0, 1e-6, '截图模式：转视角不移动机位');
    near(cam.getWorldDirection(new THREE.Vector3()).y, Math.sin(photo.free.pitch), 1e-6, '截图模式：俯仰角生效');
    // 右键拖动同样是转视角（没有单独的平移）
    const yaw1 = photo.free.yaw;
    photo.onDown(ev({ button: 2, pointerId: 1, clientX: 400, clientY: 300 }));
    photo.onMove(ev({ pointerId: 1, clientX: 340, clientY: 300 }));
    photo.onUp(ev({ pointerId: 1 }));
    photo.update(0);
    ok(photo.free.yaw > yaw1, '截图模式：右键拖动同样转视角');
    // 俯仰有上限：不会翻过正上方
    photo.onDown(ev({ button: 0, pointerId: 1, clientX: 400, clientY: 900 }));
    photo.onMove(ev({ pointerId: 1, clientX: 400, clientY: -3000 }));
    photo.onUp(ev({ pointerId: 1 }));
    photo.update(0);
    ok(photo.free.pitch > 0 && photo.free.pitch <= 1.5 + 1e-9, '截图模式：俯仰角封顶');
    // 自由镜头里没有滚轮缩放（和观战模式一样）
    ok(!('wheel' in listeners), '截图模式：自由镜头不监听滚轮');
    // 键盘：W 沿视线方向飞，空格升、C 降，Shift 加速
    photo.reset(); photo.update(0);
    near(cam.position.distanceTo(pos0), 0, 1e-6, '截图模式：重置回到进入时的机位');
    ok(cam.quaternion.angleTo(quat0) < 1e-6, '截图模式：重置回到进入时的朝向');
    const look = cam.getWorldDirection(new THREE.Vector3()), p1 = cam.position.clone();
    photo.onKey(ev({ code: 'KeyW' })); photo.update(0.5); listeners.keyup(ev({ code: 'KeyW' }));
    ok(cam.position.clone().sub(p1).normalize().distanceTo(look) < 1e-6, '截图模式：W 沿视线方向移动');
    photo.update(1); // 停稳
    const y2 = cam.position.y;
    photo.onKey(ev({ code: 'Space' })); photo.update(0.3); listeners.keyup(ev({ code: 'Space' }));
    ok(cam.position.y > y2 + 0.5, '截图模式：空格上升');
    photo.update(1);
    const y3 = cam.position.y;
    photo.onKey(ev({ code: 'KeyC' })); photo.update(0.3); listeners.keyup(ev({ code: 'KeyC' }));
    ok(cam.position.y < y3 - 0.5, '截图模式：C 下降');
    photo.update(1);
    const p2 = cam.position.clone();
    photo.onKey(ev({ code: 'KeyW' })); photo.update(0.5); listeners.keyup(ev({ code: 'KeyW' }));
    const d1 = cam.position.distanceTo(p2);
    photo.update(1);
    const p3 = cam.position.clone();
    photo.onKey(ev({ code: 'KeyW' })); photo.onKey(ev({ code: 'ShiftLeft' })); photo.update(0.5); listeners.keyup(ev({ code: 'KeyW' })); listeners.keyup(ev({ code: 'ShiftLeft' }));
    ok(cam.position.distanceTo(p3) > d1 * 2, '截图模式：Shift 加速');
    // 相机不会钻到地面以下
    photo.free.pos.y = -5; photo.free.vel.set(0, 0, 0); photo.update(0);
    ok(cam.position.y >= 0.4 - 1e-9, '截图模式：相机不低于地面');
    // 退出：相机与 HUD 还原
    photo.reset(); photo.update(0);
    photo.close();
    ok(!photo.active && game.hudShown === true && game.adaptive === true, '截图模式：退出后还原');
    ok(game.post.outside === 0 && game.post.cinema.dof.amount === 0.65 && game.post.cinema.dof.focus === 9, '截图模式：退出后还原景深');
    // 低 / 中画质没有后处理（post 为空）：照样能进能出，景深控件不显示，拨它也不会出错
    const plain = new PhotoMode(Object.assign({}, game, { post: null }), bar, msg, dofUi);
    plain.open();
    ok(dofUi.wrap.classList.has('hidden'), '截图模式：没有后处理时不显示景深控件');
    dofUi.on.checked = false; evs['on:change']();
    dofUi.k.value = '0.4'; evs['k:input']();
    plain.close();
    ok(!plain.active && game.post.outside === 0, '截图模式：没有后处理时也能进出');
    // 后处理对象还在、但画质调回了低 / 中（这一帧不走后处理）：控件不显示，也不去动它的设置
    const low = new PhotoMode(Object.assign({}, game, { settings: { quality: 'low' } }), bar, msg, dofUi);
    low.open(); low.close();
    ok(dofUi.wrap.classList.has('hidden') && game.post.outside === 0, '截图模式：低 / 中画质不显示景深控件');
    near(cam.position.distanceTo(pos0), 0, 1e-9, '截图模式：退出后相机位置还原');
    ok(cam.quaternion.angleTo(quat0) < 1e-9, '截图模式：退出后相机朝向还原');
    // 保存：先弹目录选择框，再把这一帧写进选中的目录
    photo.open();
    const calls = [], files = [];
    let written = null;
    window.showSaveFilePicker = async (o) => { calls.push(o); return { name: o.suggestedName, async createWritable() { return { async write(b) { written = b; }, async close() { files.push(1); } }; } }; };
    await photo.save();
    ok(calls[0] && new RegExp('^garden-warfare-[0-9]{8}-[0-9]{6}[.]png$').test(calls[0].suggestedName), '截图保存：弹出另存为对话框并预填文件名');
    ok(calls[0].types && calls[0].types[0].accept['image/png'][0] === '.png', '截图保存：文件类型限定为 PNG');
    ok(written && written.type === 'image/png' && written.size === 3 && files.length === 1, '截图保存：写入画布导出的 PNG 并关闭文件');
    ok(game.rendered === 1, '截图保存：导出前重新渲染一帧');
    ok(msg.textContent === '已保存：' + calls[0].suggestedName, '截图保存：提示保存的文件名');
    // 取消目录选择框：什么都不写
    window.showSaveFilePicker = async () => { const e = new Error('cancel'); e.name = 'AbortError'; throw e; };
    await photo.save();
    ok(msg.textContent.startsWith('未保存') && files.length === 1 && game.rendered === 1, '截图保存：取消选择框后不写文件');
    // 浏览器不支持「另存为」对话框：退到普通下载
    delete window.showSaveFilePicker;
    let dl = null;
    const timer = globalThis.setTimeout;
    globalThis.setTimeout = () => 0; // 不让下载链接的回收定时器拖住测试进程
    globalThis.document = { createElement: () => ({ style: {}, click() { dl = this.download; }, remove() {} }), body: { appendChild() {} } };
    await photo.save();
    delete globalThis.document;
    globalThis.setTimeout = timer;
    ok(dl && new RegExp('^garden-warfare-[0-9]{8}-[0-9]{6}[.]png$').test(dl) && game.rendered === 2, '截图保存：退到普通下载');
    // 等选择框的时候退出了截图模式：不再保存，也不再弹提示
    window.showSaveFilePicker = async () => { photo.close(); return null; };
    await photo.save();
    ok(!photo.active && files.length === 1 && msg.textContent === '', '截图保存：退出截图模式后不再保存');
  } finally {
    delete globalThis.window;
  }
}

ok(shotName(new Date(2026, 11, 4, 22, 15, 30)) === 'garden-warfare-20261204-221530.png', '截图文件名带时间戳');

// --- 截图角标：识别文案、判定位置、拼图像（只测不依赖浏览器的部分；渲染在无头浏览器里实测） ---
{
  ok(looksLikeBadgeText('Created by Acme Code'), '角标文案：Created by 品牌名 Code');
  ok(looksLikeBadgeText('  Created  by\nAcme  Code  '), '角标文案：首尾空白与换行不算数');
  ok(!looksLikeBadgeText('Created by Code'), '角标文案：品牌名不能为空');
  ok(!looksLikeBadgeText('Created by Acme'), '角标文案：没有 Code 不算');
  ok(!looksLikeBadgeText('点击任意处开始音乐'), '角标文案：游戏自己的文字不算');
  const c = { left: 0, top: 0, right: 1000, bottom: 800, width: 1000, height: 800 };
  const at = (left, top, w = 217, h = 40) => ({ left, top, right: left + w, bottom: top + h, width: w, height: h });
  ok(inCorner(at(763, 740), c), '角标位置：右下角');
  ok(!inCorner(at(20, 740), c), '角标位置：左下角不算');
  ok(!inCorner(at(763, 20), c), '角标位置：右上角不算');
  ok(!inCorner(at(900, 790), c), '角标位置：探出画布下沿不算');
  ok(!inCorner(at(763, 740, 0, 0), c), '角标位置：没有尺寸不算');
  const svg = badgeSvg('<div xmlns="http://www.w3.org/1999/xhtml">x</div>', 217, 40, 434, 80);
  ok(svg.includes('viewBox="0 0 434 80"') && svg.includes('<foreignObject x="0" y="0" width="217" height="40">') && svg.includes('translate(0 0) scale(1 1)'), '角标图像：按排版尺寸排版、1 个单位 1 个画布像素');
  const svg2 = badgeSvg('x', 217, 40, 453, 81, 0.5, 0.25, 2, 2);
  ok(svg2.includes('width="453" height="81"') && svg2.includes('translate(0.5 0.25) scale(2 2)'), '角标图像：小数位置与缩放写进变换');
}
// --- 昵称清洗：角色名会直接拼进击杀播报、计分板这些界面，联机时名字是别的玩家发来的 ---
{
  ok(cleanName('  玩家123  ') === '玩家123', '昵称：去掉首尾空格');
  ok(cleanName('<b>O\'Brien</b> & "x"') === 'bOBrien/b  x', '昵称：去掉尖括号、引号与 &');
  ok(cleanName('<img src=x onerror=alert(1)>') === 'img src=x onerro', '昵称：图片标签只剩文字（并截到 16 个字符）');
  ok(cleanName('a\nb\tc') === 'abc', '昵称：去掉控制字符');
  ok(cleanName('一二三四五六七八九十一二三四五六七八九十').length === 16, '昵称：最多 16 个字符');
  ok(cleanName('') === '' && cleanName(null) === '' && cleanName(undefined) === '', '昵称：空值返回空串');
}

// --- 客人同步战绩：角色倒下时也要更新（阵亡数正是倒下之后才变的） ---
{
  const net = new Net({});
  const mkCh = () => ({ alive: true, kills: 0, deaths: 0, dmgDealt: 0, healing: 0, st: {}, mech: null, cls: {}, abCd: [0, 0], mechCd: 0, ult: 0, hp: 100, cmd: {}, pos: { set() {} }, dieLocal() { this.alive = false; } });
  const own = mkCh();
  net.applyOwn(own, [7, 0, 0].concat(new Array(18).fill(0), [3, 2, 50, 7])); // 自己的角色：快照里已经倒下
  ok(!own.alive && own.kills === 3 && own.deaths === 2 && own.dmgDealt === 50 && own.healing === 7, '战绩同步：自己的角色倒下时，击杀 / 阵亡 / 伤害 / 治疗照样更新');
  const pup = mkCh();
  net.applyPuppet(pup, null, [8, 0, 0, 0, 0, 0, 0, 0, 0, 1, 4, 60, 9], 1); // 别人的角色：快照里已经倒下
  ok(!pup.alive && pup.kills === 1 && pup.deaths === 4 && pup.dmgDealt === 60 && pup.healing === 9, '战绩同步：别人的角色倒下时，战绩照样更新');
}

// --- 客人木偶：阵亡 / 重生是瞬移，不能在两包快照之间插值 ---
{
  const net = new Net({});
  const mk = () => ({
    alive: true, kills: 0, deaths: 0, dmgDealt: 0, healing: 0, st: {}, mech: null, cls: {}, abCd: [0, 0], mechCd: 0, ult: 0, hp: 100, cmd: { ab: [false, false] }, grounded: true, yaw: 0, netMech: false,
    pos: { x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; } }, vel: { set() {} }, chest() {},
    dieLocal() { this.alive = false; }, spawn(x, z) { this.alive = true; this.pos.set(x, 0, z); },
  });
  const row = (x, z, alive) => [1, x, 0, z, 0, 0, 0, 100, alive ? 1 : 0, 0, 0, 0, 0];
  const c1 = mk();
  net.applyPuppet(c1, row(0, 0, 1), row(10, 0, 1), 0.25);
  near(c1.pos.x, 2.5, 1e-9, '木偶：两包快照之间按比例插值');
  const c2 = mk(); c2.alive = false;
  net.applyPuppet(c2, row(5, 5, 0), row(40, -30, 1), 0.5); // 上一包还倒在原地，这一包已经在出生点
  ok(c2.alive && c2.pos.x === 40 && c2.pos.z === -30, '木偶：重生是瞬移，直接用新位置，不从倒下的位置插值过来');
  const c3 = mk(); c3.pos.set(3, 0, 3);
  net.applyPuppet(c3, row(5, 5, 1), row(8, 8, 0), 0.5); // 这一包刚倒下
  ok(!c3.alive && c3.pos.x === 8 && c3.pos.z === 8, '木偶：倒下时挪到房主那边倒下的位置');
  const c4 = mk(); c4.alive = false; c4.pos.set(8, 0, 8);
  net.applyPuppet(c4, row(8, 8, 0), row(9, 9, 0), 0.5); // 已经倒下的：位置跟着房主那边
  ok(!c4.alive && c4.pos.x === 9 && c4.pos.z === 9, '木偶：倒下的位置以房主为准');
}

// --- 联机中转服务端：握手应答、帧编解码、房间与转发 ---
{
  ok(acceptKey('dGhlIHNhbXBsZSBub25jZQ==') === 's3pPLMBiTxaQ9kYGzzhZRbK+xOo=', '中转：握手应答串与 RFC 6455 的例子一致');
  // 客户端发来的帧都带掩码：自己造一个带掩码的帧来验证解码
  const masked = (opcode, payload, fin = true) => {
    const data = Buffer.from(payload, 'utf8'), n = data.length, mask = Buffer.from([0x12, 0x34, 0x56, 0x78]);
    let head;
    if (n < 126) { head = Buffer.alloc(2); head[1] = 0x80 | n; }
    else if (n < 65536) { head = Buffer.alloc(4); head[1] = 0x80 | 126; head.writeUInt16BE(n, 2); }
    else { head = Buffer.alloc(10); head[1] = 0x80 | 127; head.writeBigUInt64BE(BigInt(n), 2); }
    head[0] = (fin ? 0x80 : 0) | opcode;
    const body = Buffer.alloc(n);
    for (let i = 0; i < n; i++) body[i] = data[i] ^ mask[i & 3];
    return Buffer.concat([head, mask, body]);
  };
  const text = (f) => f.payload.toString('utf8');
  const one = (s) => { const r = decodeFrames(masked(1, s)); return r.ok && r.frames.length === 1 && r.rest.length === 0 && text(r.frames[0]) === s; };
  ok(one('hi'), '中转帧：短消息往返');
  ok(one('x'.repeat(125)), '中转帧：125 字节（7 位长度的上限）');
  ok(one('y'.repeat(126)), '中转帧：126 字节（16 位长度）');
  ok(one('z'.repeat(70000)), '中转帧：70000 字节（64 位长度）');
  ok(one('房间码 ABCD 🌱'), '中转帧：中文与表情（UTF-8）');
  let r = decodeFrames(masked(1, 'ab').subarray(0, 3));
  ok(r.ok && r.frames.length === 0 && r.rest.length === 3, '中转帧：数据不够时先等着');
  r = decodeFrames(Buffer.concat([masked(1, 'a'), masked(1, 'bb')]));
  ok(r.ok && r.frames.length === 2 && text(r.frames[0]) === 'a' && text(r.frames[1]) === 'bb' && r.rest.length === 0, '中转帧：一次收到两帧');
  r = decodeFrames(Buffer.concat([masked(1, 'ab', false), masked(0, 'cd', true)]));
  ok(r.ok && r.frames.length === 2 && !r.frames[0].fin && r.frames[1].fin && r.frames[1].opcode === 0, '中转帧：分片');
  ok(decodeFrames(encodeFrame(1, 'x')).ok === false, '中转帧：客户端的帧不带掩码判错');
  ok(decodeFrames(masked(1, 'x'.repeat(2000)), 1000).ok === false, '中转帧：超过上限判错');
  const srv = encodeFrame(1, 'hello');
  ok(srv[0] === 0x81 && srv[1] === 5 && srv.subarray(2).toString() === 'hello', '中转帧：服务端编码（不带掩码）');
  ok(encodeFrame(1, 'a'.repeat(300))[1] === 126 && encodeFrame(1, 'a'.repeat(70000))[1] === 127, '中转帧：服务端编码的长度前缀');

  // 端到端：用 Node 自带的 WebSocket 客户端连真实的服务端
  const server = createRelay();
  await new Promise((res) => server.listen(0, '127.0.0.1', res));
  const url = 'ws://127.0.0.1:' + server.address().port + '/ws';
  const base = 'http://127.0.0.1:' + server.address().port;
  ok((await fetch(base + '/health')).status === 200, '中转：/health 返回 200');
  ok((await fetch(base + '/favicon.ico')).status === 204, '中转：浏览器自动请求的图标返回 204，不在控制台留 404');
  ok((await fetch(base + '/nope')).status === 404, '中转：其他路径返回 404');
  const link = () => {
    const ws = new WebSocket(url), queue = [];
    let waiting = null;
    ws.onmessage = (e) => { const m = JSON.parse(e.data); if (waiting && waiting.t === m.t) { const w = waiting; waiting = null; w.resolve(m); } else queue.push(m); };
    const ready = new Promise((res, rej) => { ws.onopen = res; ws.onerror = () => rej(new Error('连接失败')); });
    const take = (t, ms = 4000) => {
      const i = queue.findIndex((m) => m.t === t);
      if (i >= 0) return Promise.resolve(queue.splice(i, 1)[0]);
      return new Promise((resolve, reject) => {
        const timer = setTimeout(() => { waiting = null; reject(new Error('等 ' + t + ' 超时')); }, ms);
        waiting = { t, resolve: (m) => { clearTimeout(timer); resolve(m); } };
      });
    };
    return { ws, ready, take, send: (o) => ws.send(JSON.stringify(o)) };
  };
  const A = link(), B = link(), C = link();
  try {
    await Promise.all([A.ready, B.ready, C.ready]);
    A.send({ t: 'create', name: '房主', cls: 'puff' });
    const created = await A.take('created');
    ok(/^[A-HJ-NP-Z2-9]{4}$/.test(created.code) && created.id > 0, '中转：创建房间拿到 4 位房间码');
    let mem = await A.take('members');
    ok(mem.host === created.id && mem.list.length === 1 && mem.list[0].name === '房主' && mem.list[0].cls === 'puff', '中转：房主收到成员名单');
    B.send({ t: 'join', code: created.code.toLowerCase(), name: '<b>客人</b>', cls: 'office' });
    const joined = await B.take('joined');
    ok(joined.code === created.code && joined.host === created.id && joined.id !== created.id, '中转：按房间码加入（不分大小写）');
    mem = await B.take('members');
    ok(mem.list.length === 2 && mem.list.some((m) => m.id === joined.id && m.name === 'b客人/b' && m.cls === 'office'), '中转：客人收到成员名单');
    mem = await A.take('members');
    ok(mem.list.length === 2, '中转：房主收到新成员');
    C.send({ t: 'join', code: 'ZZZZ', name: '路人', cls: 'spike' });
    ok((await C.take('error')).msg === '房间不存在', '中转：房间码不存在时返回错误');
    C.send({ t: 'join', code: created.code, name: '路人', cls: 'spike' });
    const c3 = await C.take('joined');
    await C.take('members'); await A.take('members'); await B.take('members');
    // 转发：发给房间里其他所有人；带 to 的只发给那个人
    A.send({ t: 's', k: 7, c: [[1, 2, 3]] });
    const s1 = await B.take('s'), s2 = await C.take('s');
    ok(s1.k === 7 && s2.k === 7 && s1.from === created.id && s1.c[0][2] === 3, '中转：房主的消息转发给所有客人，发送者由服务端填');
    B.send({ t: 'rm', to: c3.id, id: 42 });
    const rm = await C.take('rm');
    ok(rm.id === 42 && rm.from === joined.id, '中转：带 to 的消息只发给指定的人');
    B.send({ t: 'hello', name: '改名字' });
    mem = await A.take('members');
    ok(mem.list.find((m) => m.id === joined.id).name === '改名字', '中转：改昵称后名单更新');
    C.send({ t: 'leave' });
    mem = await A.take('members');
    ok(mem.list.length === 2 && !mem.list.some((m) => m.id === c3.id), '中转：客人离开后名单更新');
    A.ws.close();
    ok((await B.take('closed')).msg === '房主已离开，房间已关闭', '中转：房主离开后房间解散');
    B.send({ t: 'join', code: created.code, name: '客人', cls: 'office' });
    ok((await B.take('error')).msg === '房间不存在', '中转：房间解散后房间码失效');
  } finally {
    for (const l of [A, B, C]) { try { l.ws.close(); } catch (e) { /* 已关闭 */ } }
    server.closeAllConnections();
    await new Promise((res) => server.close(res));
  }
}
// --- 联机开局站位：同队的其他玩家站在本机玩家身旁（两边镜头都朝前，排在身后的话谁也看不见谁） ---
{
  const mk = (team, o = {}) => ({ team, alive: false, isPlayer: !!o.isPlayer, isHuman: !!o.isPlayer || !!o.human, hitR: 0.45, at: null, spawn(x, z, yaw) { this.at = { x, z, yaw }; this.alive = true; } });
  const game = (chars) => ({ chars, player: { onSpawn() {} }, world: { nav: { free: () => true }, cols: new Colliders(), pools: [], pickups: [], canopies: [] } });
  const dist = (a, b) => Math.hypot(a.x - b.x, a.z - b.z);
  const me = mk('plants', { isPlayer: true }), mate = mk('plants', { human: true }), mate2 = mk('plants', { human: true });
  const bots = [mk('plants'), mk('plants')], foes = [mk('zombies'), mk('zombies'), mk('zombies'), mk('zombies'), mk('zombies')];
  createMode(game([me, mate, mate2, ...bots, ...foes]), 'tdm').spawnAll();
  ok([me, mate, mate2, ...bots, ...foes].every((c) => c.at), '开局站位：所有人都落位');
  near(me.at.z, 0, 1e-9, '开局站位：本机玩家站在路的正中线上');
  ok(Math.abs(mate.at.x - me.at.x) < 0.5 && dist(mate.at, me.at) >= 1.7 && dist(mate.at, me.at) <= 2.2, '开局站位：同队的其他玩家站在本机玩家身旁');
  ok(Math.abs(mate2.at.x - me.at.x) < 0.5 && dist(mate2.at, me.at) >= 1.7 && dist(mate2.at, mate.at) >= 1.7 && mate.at.z * mate2.at.z < 0, '开局站位：第二个玩家站在另一侧');
  ok(bots.every((b) => dist(b.at, me.at) >= 3.4 && dist(b.at, mate.at) >= 3.4 && dist(b.at, mate2.at) >= 3.4), '开局站位：电脑离每个玩家至少 3.4 米');
  // 单人：没有其他玩家，站位与从前一样（本机玩家在尖端，其余人在身后两侧分散开）
  const solo = mk('plants', { isPlayer: true }), sb = [mk('plants'), mk('plants'), mk('plants'), mk('plants')], sf = [mk('zombies'), mk('zombies'), mk('zombies'), mk('zombies'), mk('zombies')];
  createMode(game([solo, ...sb, ...sf]), 'tdm').spawnAll();
  ok(solo.at && sb.every((b) => b.at && dist(b.at, solo.at) >= 3.4), '开局站位：单人时其余的人仍然分散在身后');
  // 客人在对面那一队：他是那一队的尖端（两队面对面）
  const h2 = mk('plants', { isPlayer: true }), z = mk('zombies', { human: true }), zb = [mk('zombies'), mk('zombies'), mk('zombies'), mk('zombies')], pb = [mk('plants'), mk('plants'), mk('plants'), mk('plants')];
  createMode(game([h2, z, ...zb, ...pb]), 'tdm').spawnAll();
  ok(z.at && Math.abs(z.at.z) < 1e-9 && z.at.x > h2.at.x, '开局站位：对面的人类站在对面那一队的尖端');
}
// --- 阵亡后换职业：活着不能换；联机时客人把想换的职业发给房主，房主换人并通知所有客人 ---
{
  const vec = () => ({ x: 0, y: 0, z: 0, set(x, y, z) { this.x = x; this.y = y; this.z = z; } });
  const mk = (o = {}) => ({
    id: o.id || 0, classId: o.cls || 'puff', team: o.team || 'plants', name: o.name || '客人', netId: o.netId || 0, isPlayer: false, alive: !!o.alive, hp: o.alive ? 100 : 0,
    kills: 3, deaths: 2, dmgDealt: 50, healing: 7, assists: 1, ult: 40, streak: 0, multiN: 0, multiAt: 0, mechCd: 5, epoch: 1,
    pos: vec(), vel: vec(), yaw: 0, abCd: [0, 0], cmd: { move: vec(), aimOrigin: vec(), aimPoint: vec(), ab: [false, false] }, removed: false,
  });
  const g = {
    chars: [], nextId: 10, world: { bounds: { minX: -50, maxX: 50, minZ: -40, maxZ: 40 } },
    mode: { spawn(ch) { ch.alive = true; ch.hp = 100; net.emit(['s', ch.id, 1, 2, 0, 1]); } },
    addRosterChar(r) { const ch = mk({ id: r.id, cls: r.cls, team: r.team, name: r.name, netId: r.human }); this.chars.push(ch); return ch; },
    removeChar(ch) { ch.removed = true; const i = this.chars.indexOf(ch); if (i >= 0) this.chars.splice(i, 1); },
    player: { ch: null, joinNow: false, aimTarget: null },
  };
  const net = new Net(g);
  net.role = 'host'; net.state = 'match'; net.id = 1; net.guests = new Set([2, 3]);
  const sent = [];
  net.send = (m) => sent.push(m);
  const cmd = (cls, e = 1) => ({ t: 'c', from: 2, e, f: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 1024], cls, x: 1, y: 0, z: 2, vx: 0, vy: 0, vz: 0 });
  const dead = mk({ id: 5, cls: 'puff', team: 'plants', netId: 2 });
  g.chars.push(dead);
  net.onHostMsg(cmd('shell')); net.applyRemote(dead);
  const now = g.chars[0];
  ok(dead.removed && g.chars.length === 1 && now !== dead, '客人换职业：房主把旧角色撤掉，换上新的');
  ok(now.classId === 'shell' && now.team === 'plants' && now.netId === 2 && now.name === '客人' && now.alive, '客人换职业：还是他这个人、这个阵营，用新职业立刻重生');
  ok(now.kills === 3 && now.deaths === 2 && now.dmgDealt === 50 && now.healing === 7 && now.ult === 40 && now.mechCd === 5, '客人换职业：战绩、大招进度与机甲冷却保留');
  ok(sent.length === 4 && sent[0].t === 'rm' && sent[0].to === 2 && sent[0].id === 5 && sent[1].t === 'add' && sent[1].to === 2 && sent[1].ch.cls === 'shell' && sent[1].ch.human === 2 && sent[1].ch.alive && sent[2].to === 3 && sent[3].to === 3, '客人换职业：所有客人都收到「撤掉旧的 + 换上新的」');
  ok(!net.events.some((e) => e[0] === 's' && e[1] === now.id), '客人换职业：出生事件不再单独广播（名单里带着位置）');
  // 活着的不能换；上一世发的、阵营不对的、不存在的职业都作废
  const live = mk({ id: 6, cls: 'shell', team: 'plants', netId: 2, alive: true });
  g.chars = [live];
  net.onHostMsg(cmd('corn')); net.applyRemote(live);
  ok(g.chars.length === 1 && g.chars[0] === live && live.classId === 'shell' && sent.length === 4, '客人换职业：活着的时候不能换');
  const dead2 = mk({ id: 7, cls: 'shell', team: 'plants', netId: 2 });
  g.chars = [dead2];
  net.onHostMsg(cmd('office')); net.applyRemote(dead2);
  net.onHostMsg(cmd('shell')); net.applyRemote(dead2);
  net.onHostMsg(cmd('boss')); net.applyRemote(dead2);
  net.onHostMsg(cmd('nope')); net.applyRemote(dead2);
  net.onHostMsg(cmd('corn', 0)); net.applyRemote(dead2);
  ok(g.chars.length === 1 && g.chars[0] === dead2 && sent.length === 4, '客人换职业：对面阵营 / 同一个职业 / 首领 / 不存在的职业 / 上一世的请求都不换');
  // 客人这边：只有阵亡时能发请求，发出去的包里带着想换的职业
  net.role = 'guest'; net.state = 'match'; net.link = { ready: true };
  g.player.ch = dead2; g.player.joinNow = true;
  ok(net.switchClass('corn') && net.wantCls === 'corn' && g.player.joinNow === false, '客人换职业：阵亡时发出请求，并取消「按空格加入」');
  ok(!net.switchClass('office') && !net.switchClass('shell') && !net.switchClass('boss') && net.wantCls === 'corn', '客人换职业：对面阵营 / 同一个职业 / 首领不发请求');
  g.player.ch = live;
  ok(!net.switchClass('corn'), '客人换职业：活着的时候不发请求');
  g.player.ch = dead2;
  net.sendCmd();
  ok(sent.length === 5 && sent[4].t === 'c' && sent[4].cls === 'corn' && (sent[4].f[11] & 1024) !== 0 && (sent[4].f[11] & 512) === 0 && net.wantCls === null, '客人换职业：请求夹在下一条操作里，只发一次');
  net.sendCmd();
  ok(sent.length === 6 && sent[5].cls === undefined && sent[5].f[11] === 0, '客人换职业：下一条操作里不再带着');
}
// --- 联机房间（点对点）：房主自己管名单——客人经直连通道加入 / 选角色 / 离开；房主离开时通知客人 ---
{
  const g = { chars: [], nextId: 1, botName: () => '电脑', mode: { id: 'tdm' }, startMatch() {} };
  const host = new Net(g);
  host.role = 'host'; host.state = 'lobby'; host.id = 1; host.hostId = 1; host.code = 'AB23'; host.name = '房主';
  host.members.set(1, { id: 1, name: '房主', cls: '' });
  let changes = 0; host.ui = { onChange: () => changes++ };
  // 假通道：记下房主发出去的消息
  const link = () => { const out = []; return { out, ready: true, bufferedAmount: 0, closed: false, send(t) { out.push(JSON.parse(t)); }, close() { this.closed = true; } }; };
  const dial = (token) => { const l = link(); host.links.set(token, { link: l, id: 0, a: 1, timer: 0 }); return l; };
  const a = dial('ta'), b = dial('tb'), c = dial('tc');
  const say = (token, m) => host.onLinkMsg(token, JSON.stringify(m));
  const last = (l, t) => l.out.filter((m) => m.t === t).at(-1);
  const seen = []; host.onHostMsg = (m) => seen.push(m);
  // 还没加入的通道：别的话都不理
  say('tc', { t: 'c', f: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] });
  ok(seen.length === 0 && host.members.size === 1, '房间：没加入的客人说什么都不理');
  say('ta', { t: 'join', name: '<b>客人</b>', cls: 'office' });
  const joined = last(a, 'joined');
  ok(joined && joined.code === 'AB23' && joined.host === 1 && joined.id === 2 && joined.from === 1, '房间：客人加入，房主回「加入成功」（带房间码与编号）');
  ok(host.members.size === 2 && host.members.get(2).name === 'b客人/b' && host.members.get(2).cls === 'office', '房间：客人进了名单（昵称洗干净）');
  ok(last(a, 'members').list.length === 2 && last(a, 'room').cfg.mode === 'tdm' && changes === 1, '房间：新客人拿到成员名单与房间设置');
  say('tb', { t: 'join', name: '路人', cls: 'boss' });
  ok(host.members.get(3).cls === '' && last(a, 'members').list.length === 3, '房间：第二个客人加入；首领职业当没选');
  // 房主自己选角色、客人换角色：名单都更新并广播
  host.pick('puff');
  ok(host.members.get(1).cls === 'puff' && last(b, 'members').list.find((m) => m.id === 1).cls === 'puff', '房间：房主选角色后名单广播给所有客人');
  say('ta', { t: 'hello', cls: 'shell' });
  ok(host.members.get(2).cls === 'shell' && last(b, 'members').list.find((m) => m.id === 2).cls === 'shell', '房间：客人换角色后名单广播给所有客人');
  say('ta', { t: 'hello', cls: '__proto__' });
  ok(host.members.get(2).cls === '', '房间：乱填的职业当没选');
  // 客人发来的消息由房主盖上发送者编号
  say('ta', { t: 'x' });
  ok(seen.length === 1 && seen[0].from === 2, '房间：客人消息的发送者由房主填');
  // 带 to 的只发给那个人；不带 to 的发给所有客人；都盖上房主编号
  a.out.length = 0; b.out.length = 0;
  host.send({ t: 'rm', to: 3, id: 9 });
  ok(a.out.length === 0 && b.out.length === 1 && b.out[0].id === 9 && b.out[0].from === 1, '房间：带 to 的消息只发给那个客人');
  host.send({ t: 'room', cfg: { mode: 'garden' } });
  ok(a.out.length === 1 && b.out.length === 2 && a.out[0].from === 1 && a.out[0].cfg.mode === 'garden', '房间：不带 to 的消息发给所有客人');
  // 客人走了：名单里去掉
  host.onLinkClosed('tb');
  ok(!host.members.has(3) && !host.links.has('tb') && b.closed && last(a, 'members').list.length === 2, '房间：客人通道断开后从名单里去掉');
  // 房间满了
  for (let i = host.members.size; i < 16; i++) host.members.set(100 + i, { id: 100 + i, name: '占位', cls: '' });
  const d = dial('td');
  say('td', { t: 'join', name: '第十七个人', cls: 'puff' });
  ok(last(d, 'error').msg === '房间已满' && !host.members.has(17), '房间：满员后新客人收到「房间已满」');
  // 房主离开：先告诉客人
  a.out.length = 0;
  host.leave();
  ok(last(a, 'closed').msg === '房主已离开，房间已关闭' && host.state === 'off' && host.links.size === 0, '房间：房主离开时通知客人，房间解散');
  // 房间码：只认 4 位合法字符（不碰网络）
  let bad = '';
  try { await new Net(g).join('a+b+', '客人', ''); } catch (e) { bad = e.message; }
  ok(/房间码/.test(bad), '房间：房间码里有非法字符时直接报错');
  let short = '';
  try { await new Net(g).join('ab', '客人', ''); } catch (e) { short = e.message; }
  ok(/房间码/.test(short), '房间：房间码位数不够也报错');
}
// --- 客人：房主发来的房间消息 ---
{
  const guest = new Net({ chars: [] });
  let closedMsg = '', changes = 0;
  guest.ui = { onChange: () => changes++, onClosed: (m) => { closedMsg = m; } };
  guest.onMessage(JSON.stringify({ t: 'joined', from: 1, id: 2, host: 1, code: 'AB23' }));
  ok(guest.role === 'guest' && guest.state === 'lobby' && guest.id === 2 && guest.hostId === 1 && guest.code === 'AB23' && changes === 1, '客人：收到「加入成功」后进入房间');
  guest.onMessage(JSON.stringify({ t: 'members', host: 1, list: [{ id: 1, name: '房主', cls: 'puff' }, { id: 2, name: '客人', cls: '' }, { id: 'x' }, null] }));
  ok(guest.members.size === 2 && guest.hostId === 1, '客人：收到成员名单（残缺的条目丢掉）');
  guest.onMessage('not json'); guest.onMessage('null'); guest.onMessage('5');
  ok(guest.state === 'lobby', '客人：乱发的消息不崩不乱');
  guest.onMessage(JSON.stringify({ t: 'closed', from: 1, msg: '房主已离开，房间已关闭' }));
  ok(guest.state === 'off' && closedMsg === '房主已离开，房间已关闭', '客人：房主离开后回到单机并提示');
}
// --- 房间页：房间设置由房主改并广播，客人收到后跟着变；选角色发 hello 给房主 ---
{
  const g = { chars: [], nextId: 1, botName: () => '电脑', mode: { id: 'tdm' }, startMatch() {} };
  const host = new Net(g);
  host.role = 'host'; host.state = 'lobby'; host.id = 1; host.name = '房主';
  host.members = new Map([[1, { id: 1, name: '房主', cls: '' }], [2, { id: 2, name: '客人', cls: '' }]]);
  const sent = [];
  host.send = (m) => sent.push(m);
  let changes = 0; host.ui = { onChange: () => changes++ };
  const d0 = cleanRoom(null), d1 = cleanRoom({ mode: 'garden', teamSize: 7, difficulty: 'hard' }), d2 = cleanRoom({ mode: 'nope', teamSize: 4, difficulty: 'x' });
  ok(d0.mode === 'tdm' && d0.teamSize === 5 && d0.difficulty === 'normal' && d0 !== ROOM_DEFAULT, '房间设置：没给就用默认值（各自一份）');
  ok(d1.mode === 'garden' && d1.teamSize === 7 && d1.difficulty === 'hard', '房间设置：合法值原样保留');
  ok(d2.mode === 'tdm' && d2.teamSize === 5 && d2.difficulty === 'normal', '房间设置：非法值回落成默认');
  host.setRoom({ mode: 'conquest' });
  ok(host.room.mode === 'conquest' && sent.length === 1 && sent[0].t === 'room' && sent[0].cfg.mode === 'conquest' && changes === 1, '房间设置：房主改完广播给客人');
  host.setRoom({ teamSize: 9 });
  ok(host.room.teamSize === 5 && host.room.mode === 'conquest', '房间设置：房主也不能改成非法值');
  const guest = new Net({ chars: [] });
  guest.role = 'guest'; guest.state = 'lobby'; guest.id = 2; guest.hostId = 1;
  let gchanges = 0; guest.ui = { onChange: () => gchanges++ };
  guest.onGuestMsg({ t: 'room', from: 1, cfg: { mode: 'garden', teamSize: 3, difficulty: 'easy' } });
  ok(guest.room.mode === 'garden' && guest.room.teamSize === 3 && guest.room.difficulty === 'easy' && gchanges === 1, '房间设置：客人收到房主发来的设置');
  guest.onGuestMsg({ t: 'room', from: 1, cfg: { mode: 'x', teamSize: 'y' } });
  ok(guest.room.mode === 'tdm' && guest.room.teamSize === 5, '房间设置：客人收到的非法值也回落成默认');
  guest.members = new Map([[1, { id: 1, name: '房主', cls: 'puff' }], [2, { id: 2, name: '客人', cls: '' }]]);
  const gs = []; guest.send = (m) => gs.push(m);
  guest.pick('shell');
  ok(gs.length === 1 && gs[0].t === 'hello' && gs[0].cls === 'shell' && guest.members.get(2).cls === 'shell' && guest.cls === 'shell', '房间页：选角色发 hello 给房主，本机名单立刻更新');
  guest.pick('boss'); guest.pick('nope');
  ok(guest.cls === '' && gs.length === 3 && gs[2].cls === '', '房间页：首领 / 不存在的职业不能选');
  sent.length = 0;
  host.onMembers({ host: 1, list: [{ id: 1, name: '房主', cls: 'puff' }, { id: 2, name: '客人', cls: 'shell' }, { id: 3, name: '新来的', cls: '' }] });
  ok(sent.some((m) => m.t === 'room' && m.cfg.mode === 'conquest') && host.members.size === 3, '房间设置：名单变化时房主再发一遍（新人进房也能拿到）');
}
// --- 联机开局：按房间设置的模式开；花园保卫只有植物一方；没选角色的人不进这一局 ---
{
  const mkGame = () => ({
    chars: [], nextId: 1, difficulty: 'normal', botName: () => '电脑', mode: { id: 'tdm' },
    startMatch(cfg) {
      this.cfg = cfg; this.difficulty = cfg.difficulty; this.mode = { id: cfg.mode };
      this.chars = cfg.net.roster.map((r) => ({ id: r.id, classId: r.cls, team: r.team, name: r.name, isPlayer: r.human === cfg.net.me, netId: r.human, pos: { x: 0, z: 0 }, yaw: 0, alive: true, hp: 100, ult: 0, abCd: [0, 0], epoch: 0, kills: 0, deaths: 0, remove: false, maxHp: 100 }));
    },
  });
  const mkNet = (g, members) => { const net = new Net(g); net.role = 'host'; net.state = 'lobby'; net.id = 1; net.name = '房主'; net.members = new Map(members.map((m) => [m.id, m])); net.sent = []; net.send = (m) => net.sent.push(m); return net; };
  let g = mkGame(), net = mkNet(g, [{ id: 1, name: '房主', cls: 'puff' }, { id: 2, name: '客人', cls: 'office' }]);
  net.hostStart({ classId: 'puff', mode: 'tdm', teamSize: 3, difficulty: 'hard' });
  let r = g.cfg.net.roster;
  ok(g.cfg.mode === 'tdm' && r.filter((x) => x.team === 'plants').length === 3 && r.filter((x) => x.team === 'zombies').length === 3, '联机开局：按队伍人数补齐两队');
  ok(r.find((x) => x.human === 2).cls === 'office' && r.filter((x) => x.human === 0).length === 4, '联机开局：人类按各自选的角色分阵营，其余是电脑');
  ok(net.sent[0].t === 'start' && net.sent[0].cfg.mode === 'tdm' && net.sent[0].cfg.teamSize === 3 && net.sent[0].cfg.difficulty === 'hard', '联机开局：开局的名单带着真实模式与设置');
  ok(net.guests.has(2) && !net.guests.has(1), '联机开局：进了这一局的客人才算');
  g = mkGame(); net = mkNet(g, [{ id: 1, name: '房主', cls: 'corn' }]);
  net.hostStart({ classId: 'corn', mode: 'conquest', teamSize: 3, difficulty: 'normal' });
  ok(g.cfg.mode === 'conquest' && net.sent[0].cfg.mode === 'conquest', '联机开局：据点争夺按据点争夺开');
  g = mkGame(); net = mkNet(g, [{ id: 1, name: '房主', cls: 'puff' }, { id: 2, name: '客人', cls: 'shell' }, { id: 3, name: '僵尸客', cls: 'office' }]);
  net.hostStart({ classId: 'puff', mode: 'garden', teamSize: 3, difficulty: 'easy' });
  r = g.cfg.net.roster;
  ok(g.cfg.mode === 'garden' && r.every((x) => x.team === 'plants') && r.length === 3, '联机开局：花园保卫只有植物一方');
  ok(r.find((x) => x.human === 2).cls === 'shell' && !r.some((x) => x.human === 3) && !net.guests.has(3), '联机开局：花园保卫里选了僵尸的人不进这一局');
  g = mkGame(); net = mkNet(g, [{ id: 1, name: '房主', cls: 'puff' }, { id: 2, name: '没选', cls: '' }, { id: 3, name: '首领', cls: 'boss' }, { id: 4, name: '乱填', cls: 'zzz' }]);
  net.hostStart({ classId: 'puff', mode: 'tdm', teamSize: 3, difficulty: 'normal' });
  r = g.cfg.net.roster;
  ok(r.filter((x) => x.human !== 0).length === 1 && !net.guests.has(2) && !net.guests.has(3) && !net.guests.has(4), '联机开局：没选角色 / 首领 / 乱填职业的人不进这一局');
  g = mkGame(); net = mkNet(g, [{ id: 1, name: '房主', cls: 'puff' }]);
  net.hostStart({ classId: 'puff', mode: 'nope', teamSize: 3, difficulty: 'normal' });
  ok(g.cfg.mode === 'tdm' && net.sent[0].cfg.mode === 'tdm', '联机开局：不认识的模式按团队死斗开');
}
// --- 模式状态同步：据点争夺 / 花园保卫 / 援军 ---
{
  const mkGame = () => {
    const ann = [];
    return {
      teamSize: 5, playerTeam: 'plants', time: 0, chars: [], ann, announce: (...a) => ann.push(a),
      world: { points: [{ id: 'A', x: -16, z: 0, r: 8 }, { id: 'B', x: 0, z: 0, r: 8 }, { id: 'C', x: 16, z: 0, r: 8 }], tree: { x: -22, z: -6.5, r: 1.1, h: 4.7 }, tree2: { x: -22, z: 6.5, r: 1.1, h: 4.7 } },
    };
  };
  const g = mkGame(), m = createMode(g, 'conquest');
  ok(m.netState().length === 3 && m.netState()[0][1] === 0 && m.netState()[0][0] === 0.5, '据点同步：开局三个据点都是中立');
  m.pts[0].prog = 1; m.pts[0].owner = 'plants'; m.pts[0].np = 2; m.pts[0].nz = 0;
  m.pts[2].prog = 0; m.pts[2].owner = 'zombies'; m.pts[2].np = 0; m.pts[2].nz = 1;
  const st = m.netState();
  ok(st[0][1] === 1 && st[0][2] === 2 && st[2][1] === 2 && st[2][3] === 1, '据点同步：房主的状态里带着归属与人数');
  const g2 = mkGame(), m2 = createMode(g2, 'conquest');
  m2.applyNet(st); // 第一包快照：不播报
  ok(m2.pts[0].owner === 'plants' && m2.pts[0].prog === 1 && m2.pts[0].np === 2 && m2.pts[2].owner === 'zombies' && m2.pts[2].nz === 1 && m2.pts[1].owner === null, '据点同步：客人照着房主的状态改');
  ok(g2.ann.length === 0, '据点同步：第一包快照不播报占领');
  const st2 = JSON.parse(JSON.stringify(st)); st2[1] = [1, 1, 1, 0];
  m2.applyNet(st2);
  ok(m2.pts[1].owner === 'plants' && g2.ann.length === 1 && g2.ann[0][0] === '我方占领了 B 据点' && g2.ann[0][3] === 'good', '据点同步：客人这边也播报占领');
  m2.applyNet([[0.2, 0, 0, 0], [0.3, 0, 0, 0], [0.4, 2, 0, 0]]);
  ok(m2.pts[0].owner === null && m2.pts[2].owner === 'zombies' && g2.ann.length === 1, '据点同步：归属变回中立 / 敌方');
  const g3 = mkGame(), m3 = createMode(g3, 'garden');
  m3.tree = { hp: 2600, maxHp: 2600 };
  m3.wave = 2; m3.state = 'wave'; m3.timer = 0; m3.queue = ['office', 'chef']; m3.kills = 7;
  const s = m3.netState();
  ok(s[0] === 2 && s[1] === 'wave' && s[3] === 2 && s[4] === 2600 && s[5] === 7, '花园同步：房主的状态里有波次、队列、生命之树与击杀数');
  const g4 = mkGame(), m4 = createMode(g4, 'garden');
  m4.tree = { hp: 2600, maxHp: 2600 };
  m4.applyNet(s);
  ok(m4.wave === 2 && m4.state === 'wave' && m4.queue.length === 2 && m4.tree.hp === 2600 && m4.kills === 7, '花园同步：客人照着房主的状态改');
  m4.applyNet([3, 'intermission', 8.5, 0, 1234, 9]);
  ok(m4.wave === 3 && m4.state === 'intermission' && m4.timer === 8.5 && m4.queue.length === 0 && m4.tree.hp === 1234 && m4.kills === 9, '花园同步：波次间歇与生命之树掉血');
  m4.applyNet([3, 'wave', 0, 4, 99999, 9]);
  ok(m4.tree.hp === 2600 && m4.queue.length === 4, '花园同步：生命之树的血量不会超过上限');
  const g5 = mkGame(), m5 = createMode(g5, 'garden');
  const net = { role: 'host', events: [], emit(e) { this.events.push(e); }, fullState: (c) => ({ id: c.id, cls: c.classId, name: c.name, remove: !!c.remove, mhp: c.maxHp, hp: c.hp }) };
  g5.net = net;
  m5.syncBot({ id: 9, classId: 'office', name: '办公室僵尸', remove: true, maxHp: 180, hp: 180 });
  ok(net.events.length === 1 && net.events[0][0] === 'a' && net.events[0][1].id === 9 && net.events[0][1].name === '办公室僵尸' && net.events[0][1].remove === true && net.events[0][1].mhp === 180, '援军同步：房主把援军的状态发给客人');
  const ev = [], g6 = mkGame(), m6 = createMode(g6, 'garden');
  g6.net = { role: 'guest', emit: (e) => ev.push(e) };
  m6.syncBot({ id: 9 });
  const g7 = mkGame(), m7 = createMode(g7, 'garden');
  m7.syncBot({ id: 9 });
  ok(ev.length === 0 && g7.ann.length === 0, '援军同步：客人与单机都不发');
}
// --- 生命之树：客人的血量以房主为准（只出警告），房主那边照常掉血、归零就倒 ---
{
  const mk = (guest) => ({ time: 0, guest, hits: [], destroyed: [], onDamage(v, a, amt) { this.hits.push(amt); }, onStructureDestroyed(s) { this.destroyed.push(s); } });
  const tree = (g) => { const s = new Structure(g, { team: 'plants', name: '生命之树', x: -22, z: -6.5, r: 1.45, h: 4.7, hp: 100 }); s.vulnerable = true; return s; };
  const gh = mk(false), th = tree(gh);
  ok(th.takeDamage(30, null, {}) === 30 && th.hp === 70 && gh.hits.length === 1, '生命之树：房主这边照常掉血');
  ok(th.takeDamage(80, null, {}) === 80 && th.hp === 0 && !th.alive && gh.destroyed.length === 1, '生命之树：血量归零就倒');
  ok(th.takeDamage(10, null, {}) === 0 && gh.hits.length === 2, '生命之树：倒了之后不再受伤');
  const gg = mk(true), tg = tree(gg);
  ok(tg.takeDamage(30, null, {}) === 0 && tg.hp === 100 && tg.alive && gg.hits.length === 1 && gg.destroyed.length === 0, '生命之树：客人这边不掉血（血量以房主的快照为准），只出警告');
}
// --- VPN 检测：几个 STUN 服务器看到的公网地址不止一个（同类的），就认为本机在走 VPN 或多条线路 ---
{
  ok(!looksLikeVpn([]) && !looksLikeVpn(null) && !looksLikeVpn(undefined) && !looksLikeVpn('1.2.3.4'), 'VPN：一个地址都没查到不算');
  ok(!looksLikeVpn(['203.0.113.7']), 'VPN：只有一个公网地址不算');
  ok(!looksLikeVpn(['203.0.113.7', '203.0.113.7']), 'VPN：同一个地址出现两次不算');
  ok(looksLikeVpn(['203.0.113.7', '198.51.100.9']), 'VPN：两个不同的 IPv4 算');
  ok(looksLikeVpn(['2001:db8::1', '2001:db8::2']), 'VPN：两个不同的 IPv6 算');
  ok(!looksLikeVpn(['203.0.113.7', '2001:db8::1']), 'VPN：一个 IPv4 加一个 IPv6 是双栈，不算');
  ok(!looksLikeVpn([null, '', 123, {}]), 'VPN：不是地址的东西不算');
}
// --- 客人拨号前的等待（gate）：找不到房主时不等待，找到房主后才等 ---
{
  const sig = (host) => ({ publish() {}, waitFor: () => Promise.resolve(host), onmessage: null });
  const never = new Promise(() => {});
  await assert.rejects(dial(sig(null), { gate: never }), /房间不存在/, 'gate：找不到房主时不等待，直接报错');
  await assert.rejects(dial(sig({ from: 'x', n: 16 }), { gate: never }), /房间已满/, 'gate：房间满了不等待，直接报错');
  let open = null;
  const gate = new Promise((resolve) => { open = resolve; });
  const p = dial(sig({ from: 'x', n: 1 }), { gate });
  let settled = false;
  p.then(() => { settled = true; }, () => { settled = true; });
  await new Promise((resolve) => setTimeout(resolve, 150));
  ok(!settled, 'gate：找到房主后要等 gate 放行才拨号');
  open();
  await assert.rejects(p, /RTCPeerConnection/, 'gate：放行后开始拨号');
}

// --- Tab 记分板：自己那一行显示昵称（联机时名字随房主的名单带来；单机时角色名就是「你」） ---
{
  const mk = (name, isPlayer, team, kills) => ({ name, isPlayer, team, alive: true, kills, deaths: 0, dmgDealt: 12.4, healing: 0, cls: CLASSES[team === 'plants' ? 'puff' : 'office'] });
  const render = (chars) => { const hud = Object.create(HUD.prototype), el = { innerHTML: '' }; hud.e = { scoreboard: el }; hud.game = { chars }; hud.renderScoreboard(); return el.innerHTML; };
  const online = render([mk('小明', true, 'plants', 3), mk('豌豆甲', false, 'plants', 1), mk('僵尸乙', false, 'zombies', 2)]);
  ok(online.includes('<tr class="me">') && online.includes('<td class="nm">小明</td>'), '记分板：自己那一行显示昵称并保留高亮');
  ok(!online.includes('你'), '记分板：联机时不再出现「你」');
  ok(online.indexOf('小明') < online.indexOf('豌豆甲') && online.indexOf('豌豆甲') < online.indexOf('僵尸乙'), '记分板：两队分栏、按击杀数排序');
  ok(render([mk('你', true, 'plants', 0)]).includes('<td class="nm">你</td>'), '记分板：单机时角色名就是「你」');
}

// --- 联机：客人到房主的丢包率（按最近 5 秒的探测统计算） ---
{
  const S = (at, n, g) => ({ at, n, g });
  ok(lossOf([], 0) === null && lossOf([S(0, 0, 1)], 1000) === null, '丢包率：样本不够时不算');
  ok(lossOf([S(0, 0, 1), S(1000, 8, 9)], 1000) === null, '丢包率：窗口里的包太少时不算');
  near(lossOf([S(0, 0, 1), S(1000, 50, 51)], 1000), 0, 1e-9, '丢包率：一个没丢是 0');
  near(lossOf([S(0, 0, 1), S(1000, 50, 46)], 1000), 0.1, 1e-9, '丢包率：50 个里丢 5 个是 10%');
  near(lossOf([S(0, 0, 1), S(1000, 50, 2)], 1000), 0.98, 1e-9, '丢包率：几乎全丢');
  near(lossOf([S(0, 0, 1), S(1000, 50, 53)], 1000), 0, 1e-9, '丢包率：收到个数比预期多时按 0 算（乱序到达的包在下一份统计里补上）');
  const hist = [S(0, 0, 1), S(1000, 10, 6), S(2000, 20, 16), S(3000, 30, 26), S(4000, 40, 36), S(5000, 50, 46), S(6000, 60, 56)];
  near(lossOf(hist.slice(0, 6), 5000), 0.1, 1e-9, '丢包率：窗口从 5 秒前的样本算起');
  near(lossOf(hist, 6000), 0, 1e-9, '丢包率：更早的丢包滑出窗口后不算');
}

// --- 联机：房主结算探测统计（刚发出去、还在路上的包不算丢） ---
{
  const feed = (p, list) => { for (const e of list) p.feed(e[0], e[1]); };
  const p = new ProbeCounter();
  feed(p, [[0, 0], [1, 100], [2, 200], [3, 300], [4, 400], [5, 500]]);
  p.settle(500); // 最新收到的 5 号是 500 毫秒时发出的：只有 0 号发出去够久了
  ok(p.sn === 0 && p.sg === 1 && p.recent.length === 5, '探测结算：只算比最新包早 500 毫秒以上发出去的');
  feed(p, [[6, 600], [7, 700], [8, 800], [9, 900], [10, 1000]]);
  p.settle(500);
  ok(p.sn === 5 && p.sg === 6 && p.recent.length === 5, '探测结算：再过 500 毫秒，结算到 5 号');
  p.settle(500); // 没有新包：结算结果不变
  ok(p.sn === 5 && p.sg === 6, '探测结算：没有新包时不重复计数');
  // 丢了 5 号；之后 6–15 号都收到
  const q = new ProbeCounter();
  feed(q, [[0, 0], [1, 100], [2, 200], [3, 300], [4, 400], [6, 600], [7, 700], [8, 800], [9, 900], [10, 1000], [11, 1100], [12, 1200], [13, 1300], [14, 1400], [15, 1500]]);
  q.settle(500);
  ok(q.sn === 10 && q.sg === 10, '探测结算：丢掉的包不算进收到个数（到 10 号为止应收 11 个，实收 10 个）');
  q.feed(5, 500); // 5 号迟到了：补进累计个数
  ok(q.sg === 11 && q.recent.length === 5, '探测结算：迟到的包补进累计个数');
  q.feed(12, 1200); // 重复的包不算两次
  ok(q.sg === 11 && q.recent.length === 5, '探测结算：重复的包不重复计数');
  // 一口气发出去的包（主线程卡了一下之后补发）：按发包时间算，不按个数算
  const r = new ProbeCounter();
  feed(r, [[0, 0], [1, 10], [2, 20], [3, 30], [4, 40], [5, 50], [6, 60]]);
  r.settle(500);
  ok(r.sn === -1 && r.sg === 0 && r.recent.length === 7, '探测结算：发出去还不到 500 毫秒的包一个都不结算');
}

// --- 阵亡观战：自由镜头、点击锁定跟随、隐藏全部界面 ---
{
  const cam = new THREE.PerspectiveCamera(64, 16 / 9, 0.1, 500);
  cam.position.set(0, 2, 0); cam.lookAt(0, 2, 10);
  const mkCls = () => { const s = new Set(); return { add: (c) => s.add(c), remove: (c) => s.delete(c), toggle: (c, v) => { (v === undefined ? !s.has(c) : !!v) ? s.add(c) : s.delete(c); }, has: (c) => s.has(c) }; };
  const keys = new Set();
  const input = { locked: false, mdx: 0, mdy: 0, down: (c) => keys.has(c), lock() { this.locked = true; }, unlock() { this.locked = false; } };
  const me = { id: 0, team: 'plants', name: '你', cls: { short: '豌豆' }, alive: true, pos: new THREE.Vector3(0, 0, 0), respawnT: 3 };
  const bot = (id, team, x, z, yaw) => ({ id, team, name: 'n' + id, cls: { short: 's' }, alive: true, pos: new THREE.Vector3(x, 0, z), visY: 0, headY: 1.5, bodyR: 0.45, yaw, pitch: 0, hp: 50, maxHp: 100 });
  const a = bot(1, 'plants', 10, 5, 0), b = bot(2, 'zombies', 20, -5, Math.PI / 2);
  const game = {
    camera: cam, state: 'playing', over: false, paused: false, post: null,
    world: { cols: new Colliders(), bounds: { minX: -46, maxX: 46, minZ: -34, maxZ: 34 } },
    input, chars: [me, a, b],
    hud: { pickOpen: true, root: { classList: mkCls() }, scoreboard(on) { this.sb = on; } },
    player: { ch: me, intro: null, joinNow: true, auto: false, took: 0, takeOver() { this.took++; }, focus: new THREE.Vector3(), sens: 1, invertY: false, baseFov: 64 },
    guest: false, autopilot(on) { this.player.auto = !!on; },
  };
  const sp = new SpectateMode(game);
  ok(!sp.enter(), '观战：活着不能观战');
  me.alive = false;
  ok(sp.enter() && sp.active && game.hud.pickOpen === false && game.hud.root.classList.has('spec') && game.player.joinNow === false, '观战：阵亡后进入，面板收起');
  near(sp.yaw, 0, 1e-6, '观战：从当前机位的朝向接手');
  near(cam.position.distanceTo(sp.pos), 0, 1e-9, '观战：从当前机位起步');
  // 自由镜头：W 沿视线方向飞，D 向屏幕右方平移，空格升 / C 降，Shift 加速
  let p0 = sp.pos.clone();
  keys.add('KeyW'); sp.update(0.5); keys.delete('KeyW');
  ok(sp.pos.z - p0.z > 2 && Math.abs(sp.pos.x - p0.x) < 1e-6, '观战：W 沿视线方向前进');
  sp.update(1);
  p0 = sp.pos.clone();
  keys.add('KeyD'); sp.update(0.3); keys.delete('KeyD');
  ok(sp.pos.x - p0.x < -0.5, '观战：D 向屏幕右方平移');
  sp.update(1);
  p0 = sp.pos.clone();
  keys.add('Space'); sp.update(0.3); keys.delete('Space');
  ok(sp.pos.y - p0.y > 0.5, '观战：空格上升');
  sp.update(1);
  p0 = sp.pos.clone();
  keys.add('KeyC'); sp.update(0.3); keys.delete('KeyC');
  ok(sp.pos.y - p0.y < -0.5, '观战：C 下降');
  sp.update(1);
  p0 = sp.pos.clone();
  keys.add('KeyW'); sp.update(0.5); keys.delete('KeyW');
  const d1 = sp.pos.distanceTo(p0);
  sp.update(1);
  p0 = sp.pos.clone();
  keys.add('KeyW'); keys.add('ShiftLeft'); sp.update(0.5); keys.delete('KeyW'); keys.delete('ShiftLeft');
  ok(sp.pos.distanceTo(p0) > d1 * 2, '观战：Shift 加速');
  sp.update(1);
  // 鼠标拖动转视角
  const yaw0 = sp.yaw;
  sp.onCanvasDown({ clientX: 100, clientY: 100 }); sp.onMove({ clientX: 180, clientY: 100 }); sp.onUp(); sp.update(1 / 60);
  ok(sp.yaw < yaw0 - 0.15, '观战：按住鼠标拖动转视角');
  // 点击玩家：切到第三人称跟随（越肩取景，镜头朝目标的瞄准方向）
  sp.setTarget(a);
  for (let i = 0; i < 60; i++) sp.update(1 / 60);
  ok(sp.target === a, '观战：锁定跟随目标');
  near(cam.position.x, 10.62, 0.02, '观战：跟随机位向一侧平移 0.62 米');
  near(cam.position.z, 5 - 3.3, 0.02, '观战：跟随机位在目标身后 3.3 米');
  near(cam.position.y, 1.62 + 0.3, 0.02, '观战：跟随机位略高于头顶');
  const dir = cam.getWorldDirection(new THREE.Vector3());
  near(dir.z, 1, 1e-3, '观战：镜头朝目标的瞄准方向');
  a.yaw = Math.PI / 2;
  for (let i = 0; i < 60; i++) sp.update(1 / 60);
  near(cam.getWorldDirection(dir).x, 1, 1e-2, '观战：目标转身，镜头跟着转');
  // 鼠标绕看：停手 1.5 秒后回到目标身后
  sp.onCanvasDown({ clientX: 100, clientY: 100 }); sp.onMove({ clientX: 200, clientY: 100 }); sp.onUp(); sp.update(1 / 60);
  ok(cam.getWorldDirection(dir).z > 0.1, '观战：拖动鼠标可以绕着看');
  for (let i = 0; i < 240; i++) sp.update(1 / 60);
  near(cam.getWorldDirection(dir).z, 0, 1e-2, '观战：停手后镜头回到目标身后');
  // 滚轮调距离
  sp.zoom = 2;
  for (let i = 0; i < 60; i++) sp.update(1 / 60);
  ok(cam.position.distanceTo(a.pos) > 6, '观战：滚轮把镜头拉远');
  sp.zoom = 1;
  // 按移动键：解除跟随，从当前机位接着飞
  keys.add('KeyW'); sp.update(1 / 60); keys.delete('KeyW');
  ok(sp.target === null && sp.active, '观战：按移动键解除跟随');
  near(cam.position.distanceTo(sp.pos), 0, 1e-9, '观战：解除跟随后从当前机位接着飞');
  // 目标阵亡：回到自由镜头；阵亡的玩家不能再锁定
  sp.setTarget(b); for (let i = 0; i < 60; i++) sp.update(1 / 60);
  b.alive = false; sp.update(1 / 60);
  ok(sp.target === null && sp.active, '观战：目标阵亡后回到自由镜头');
  sp.setTarget(b);
  ok(sp.target === null, '观战：阵亡的玩家不能再锁定');
  b.alive = true;
  // 隐藏全部界面：锁定鼠标，单击画面恢复
  sp.setNoui(true);
  ok(sp.noui && input.locked, '观战：隐藏界面时锁定鼠标');
  sp.onUnlock();
  ok(!sp.noui && !input.locked, '观战：鼠标被放出（Esc）时界面回来');
  sp.setNoui(true);
  sp.onCanvasDown({ clientX: 5, clientY: 5 });
  ok(!sp.noui && !input.locked, '观战：隐藏界面时单击画面恢复界面');
  sp.setNoui(true); input.locked = false; // 浏览器没给鼠标锁定：拖动转视角，没拖动的单击才恢复界面
  sp.onCanvasDown({ clientX: 5, clientY: 5 }); sp.onMove({ clientX: 60, clientY: 5 }); sp.onUp();
  ok(sp.noui, '观战：没锁定鼠标时拖动不算单击');
  sp.onCanvasDown({ clientX: 5, clientY: 5 }); sp.onUp();
  ok(!sp.noui, '观战：没锁定鼠标时单击恢复界面');
  // 按键
  sp.onKey('KeyH'); ok(sp.noui, '观战：H 隐藏界面');
  sp.onKey('KeyH'); ok(!sp.noui, '观战：再按 H 恢复界面');
  sp.onKey('Tab'); ok(game.hud.sb === true, '观战：Tab 计分板');
  sp.onKey('Digit2'); ok(sp.active, '观战：数字键不换职业');
  sp.onKey('Escape');
  ok(!sp.active && game.hud.pickOpen === true && !game.hud.root.classList.has('spec'), '观战：Esc 退出，回到阵亡面板');
  ok(sp.enter(), '观战：退出后可以再进');
  sp.setNoui(true);
  sp.close();
  ok(!sp.active && !sp.noui && input.locked === true, '观战：close 收掉观战并恢复界面');
  near(game.player.focus.distanceTo(cam.position), 10, 1e-6, '观战：close 把推镜注视点放到镜头正前方 10 米');
  // 观战满 10 秒：角色交给 AI 托管；退出观战时玩家接管
  me.alive = false;
  ok(sp.enter(), '观战：托管测试再次进入');
  for (let i = 0; i < 9 * 60; i++) sp.update(1 / 60);
  ok(!sp.managed && game.player.auto === false, '观战：不到 10 秒不托管');
  for (let i = 0; i < 2 * 60; i++) sp.update(1 / 60);
  ok(sp.managed && game.player.auto === true && sp.active, '观战：满 10 秒交给 AI 托管，观战继续');
  me.alive = true;
  sp.exit();
  ok(!sp.active && !sp.managed && game.player.auto === false && game.player.took === 1 && input.locked && game.hud.pickOpen === false, '观战：AI 代打时退出观战，玩家接管（锁回鼠标、不弹阵亡面板）');
  // 托管中角色还没复活就退出：回到阵亡面板，托管取消
  me.alive = false; input.locked = false;
  ok(sp.enter(), '观战：托管中未复活时退出');
  sp.manage();
  sp.exit();
  ok(!sp.managed && game.player.auto === false && game.hud.pickOpen === true && !input.locked && game.player.took === 1, '观战：托管中还没复活就退出，回到阵亡面板');
  // 联机客人：角色由房主驱动，不托管
  game.guest = true; me.alive = false;
  ok(sp.enter(), '观战：客人进入');
  for (let i = 0; i < 12 * 60; i++) sp.update(1 / 60);
  ok(!sp.managed && game.player.auto === false && sp.active, '观战：联机客人不托管');
  game.guest = false;
  sp.close();
}

// --- 难度：电脑的每一项都是「简单」最弱、「困难」最强；人类在简单难度下少受 20% 伤害，普通 / 困难少受 10% ---
{
  const mkBrain = (difficulty) => new BotBrain({ pos: new THREE.Vector3(), vel: new THREE.Vector3() }, { difficulty });
  let why = '';
  for (let i = 0; i < 80 && !why; i++) { // 每项都带随机浮动（err ×0.8~1.25、react ×0.8~1.2、turn ×0.9~1.1），多取几组确认区间不重叠
    const e = mkBrain('easy').s, n = mkBrain('normal').s, h = mkBrain('hard').s;
    for (const k of ['err', 'react', 'turn', 'duty', 'abil']) {
      const less = k === 'err' || k === 'react'; // 误差、反应时间越大越弱；转身、开火占比、技能概率越小越弱
      const good = less ? e[k] > n[k] && n[k] > h[k] : e[k] < n[k] && n[k] < h[k];
      if (!good) { why = k + ' ' + [e[k], n[k], h[k]].map((v) => v.toFixed(3)).join(' / '); break; }
    }
  }
  ok(!why, '难度：电脑的每一项都是 简单 最弱、困难 最强（瞄准误差 / 反应时间 / 转身速度 / 开火占空比 / 技能概率）' + (why ? '；不满足的是 ' + why : ''));
  const mk = (difficulty, isHuman) => Object.assign(Object.create(Character.prototype), {
    game: { time: 1, over: false, guest: false, difficulty, onDamage: () => {}, player: { logDamage: () => {}, life: { dmg: 0 } } },
    alive: true, invuln: 0, burrow: false, isPlayer: isHuman, isHuman, grounded: true, team: 'zombies', st: { shieldT: 0, shieldMul: 1, jumpT: 0 },
    pos: new THREE.Vector3(0, 0, 0), yaw: 0, lastHurt: -9, topH: 2, mech: null, barrel: null, mount: null, spin: false, armShield: 0, hp: 1000, rig: { flash: 0 },
  });
  ok(mk('easy', true).takeDamage(100, null) === 80, '难度：简单难度下人类少受 20% 伤害（100 → 80）');
  ok(mk('normal', true).takeDamage(100, null) === 90, '难度：普通难度下人类少受 10% 伤害（100 → 90）');
  ok(mk('hard', true).takeDamage(100, null) === 90, '难度：困难难度下人类少受 10% 伤害（100 → 90）');
  ok(mk('easy', false).takeDamage(100, null) === 100, '难度：电脑在任何难度下都不少受伤害（100 → 100）');
}

console.log('unit: ' + n + ' 项断言全部通过');
