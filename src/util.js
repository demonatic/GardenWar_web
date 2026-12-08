// 通用数学工具
import * as THREE from 'three';

export const TAU = Math.PI * 2;
export const DEG = Math.PI / 180;
export const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
export const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
export const lerp = (a, b, t) => a + (b - a) * t;
export const damp = (a, b, lambda, dt) => a + (b - a) * (1 - Math.exp(-lambda * dt));
export const rand = (a = 1, b) => (b === undefined ? Math.random() * a : a + Math.random() * (b - a));
export const randInt = (a, b) => Math.floor(a + Math.random() * (b - a + 1));
export const pick = (arr) => arr[(Math.random() * arr.length) | 0];
/**
 * 爆炸分档衰减：每档 [距离上限（占爆炸半径的比例）, 伤害与击退系数]。
 * 土豆地雷与樱桃炸弹用这一套：内圈满伤害、中圈 70%、外圈 40%；其它爆炸仍是线性衰减。
 */
export const BLAST_TIERS = [[0.35, 1], [0.7, 0.7], [1, 0.4]];
/** 「高」与「超高」共用同一套渲染特性（阴影、后处理、倒影、植被密度）；超高只是在此基础上把像素比、遮蔽采样和闪光灯数量拉满 */
export const isHi = (q) => q === 'high' || q === 'ultra';
export const chance = (p) => Math.random() < p;
export const smooth = (t) => { t = clamp01(t); return t * t * (3 - 2 * t); };
export const easeOut = (t) => 1 - (1 - t) * (1 - t);
export const angleDelta = (from, to) => {
  let d = (to - from) % TAU;
  if (d > Math.PI) d -= TAU; else if (d < -Math.PI) d += TAU;
  return d;
};
export const turnToward = (a, b, maxStep) => {
  const d = angleDelta(a, b);
  return Math.abs(d) <= maxStep ? b : a + Math.sign(d) * maxStep;
};
export const yawOf = (x, z) => Math.atan2(x, z);
export const dist2D = (ax, az, bx, bz) => Math.hypot(ax - bx, az - bz);

/** 由偏航角/俯仰角得到单位方向。yaw=0 朝 +Z，yaw 增大向右转；pitch 为正表示抬头。 */
export function dirFromYawPitch(out, yaw, pitch) {
  const c = Math.cos(pitch);
  return out.set(Math.sin(yaw) * c, Math.sin(pitch), Math.cos(yaw) * c);
}

export function fmtTime(sec) {
  sec = Math.max(0, Math.ceil(sec));
  const m = Math.floor(sec / 60), s = sec % 60;
  return m + ':' + (s < 10 ? '0' : '') + s;
}

const _u = new THREE.Vector3(), _w = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);
/** 在以 dir 为轴、半角为 angle 的圆锥内均匀取一个单位方向 */
export function randInCone(out, dir, angle) {
  if (angle <= 0) return out.copy(dir);
  const cosA = 1 - Math.random() * (1 - Math.cos(angle));
  const sinA = Math.sqrt(1 - cosA * cosA);
  const phi = Math.random() * TAU;
  if (Math.abs(dir.y) < 0.99) _u.crossVectors(dir, _up).normalize(); else _u.set(1, 0, 0);
  _w.crossVectors(dir, _u);
  out.copy(dir).multiplyScalar(cosA).addScaledVector(_u, sinA * Math.cos(phi)).addScaledVector(_w, sinA * Math.sin(phi));
  return out.normalize();
}

/** 随机单位向量 */
export function randUnit(out) {
  const y = Math.random() * 2 - 1, a = Math.random() * TAU, r = Math.sqrt(1 - y * y);
  return out.set(Math.cos(a) * r, y, Math.sin(a) * r);
}
