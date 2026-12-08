// 碰撞世界：带偏航的有向盒（OBB）+ 竖直圆柱 + 可站立的屋顶（棱锥顶 / 人字顶 / 平顶板）。提供射线检测、角色移动解算、地面与天花板高度查询。
export const STEP_H = 0.4; // 可直接跨上的台阶高度
export const GROUND = { kind: 2, ground: true, id: 0, team: 0, move: true, shoot: true, sight: true, ref: null };

export class Colliders {
  constructor() { this.list = []; this._id = 1; }
  /** 以 (cx,cz) 为中心、半尺寸 (hx,hz)、高度区间 [y0,y1]、绕 Y 轴偏航 yaw 的盒子 */
  box(cx, cz, hx, hz, y0, y1, yaw = 0, o = {}) {
    const c = {
      id: this._id++, kind: 0, x: cx, z: cz, hx, hz, y0, y1, yaw, c: Math.cos(yaw), s: Math.sin(yaw), r: 0,
      move: o.move !== false, shoot: o.shoot !== false, sight: o.sight !== false, team: o.team || 0, ref: o.ref || null,
    };
    this.list.push(c);
    return c;
  }
  cyl(x, z, r, y0, y1, o = {}) {
    const c = {
      id: this._id++, kind: 1, x, z, r, hx: r, hz: r, y0, y1, yaw: 0, c: 1, s: 0,
      move: o.move !== false, shoot: o.shoot !== false, sight: o.sight !== false, team: o.team || 0, ref: o.ref || null,
    };
    this.list.push(c);
    return c;
  }
  /** 屋顶：正 n 边形棱锥（n=0 为圆锥）。底面在 y0，尖顶在 y1；r 是外接圆半径，rot 是其中一个顶点的方位角 */
  pyramid(x, z, r, y0, y1, n = 6, rot = 0, o = {}) {
    const c = {
      id: this._id++, kind: 2, x, z, r, hx: r, hz: r, y0, y1, n, rot, yaw: 0, c: 1, s: 0,
      move: o.move !== false, shoot: o.shoot !== false, sight: o.sight !== false, team: o.team || 0, ref: o.ref || null,
    };
    this.list.push(c);
    return c;
  }
  /** 屋顶：人字顶。屋脊沿局部 X 轴、高 y1，两侧檐口在局部 Z=±hz、高 y0。
   *  o.flat = 平顶板：y0 是底面（对脚下的角色来说是天花板）、y1 是整块一样高的顶面；厚度超过台阶高度时，底面抬到离顶面一个台阶高度处 */
  gable(cx, cz, hx, hz, y0, y1, yaw = 0, o = {}) {
    if (o.flat) y0 = Math.max(y0, y1 - STEP_H);
    const c = {
      id: this._id++, kind: 3, x: cx, z: cz, r: Math.hypot(hx, hz), hx, hz, y0, y1, yaw, c: Math.cos(yaw), s: Math.sin(yaw), flat: !!o.flat,
      move: o.move !== false, shoot: o.shoot !== false, sight: o.sight !== false, team: o.team || 0, ref: o.ref || null,
    };
    this.list.push(c);
    return c;
  }
  remove(c) {
    const i = this.list.indexOf(c);
    if (i >= 0) this.list.splice(i, 1);
  }
}

const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const TAU = Math.PI * 2;

/** 棱锥（kind 2）在方向 (px,pz) 上的边界半径：正 n 边形的顶点半径为 c.r，c.rot 是其中一个顶点的方位角；n=0 时为圆 */
function edgeR(c, px, pz) {
  if (!c.n) return c.r;
  const seg = TAU / c.n;
  let m = (Math.atan2(pz, px) - c.rot) % seg;
  if (m < 0) m += seg;
  return c.r * Math.cos(Math.PI / c.n) / Math.cos(m - Math.PI / c.n);
}

/** 屋顶（kind 2 / 3）在 (x,z) 处的顶面高度；超出覆盖范围（可外扩 margin）返回 -Infinity */
export function roofTop(c, x, z, margin = 0) {
  const rx = x - c.x, rz = z - c.z;
  if (c.kind === 2) {
    const rho = Math.hypot(rx, rz), R = edgeR(c, rx, rz);
    if (rho >= R + margin) return -Infinity;
    return c.y0 + (c.y1 - c.y0) * (1 - Math.min(1, rho / R)); // 檐口外的一圈按檐口高度算
  }
  const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
  if (Math.abs(lx) > c.hx + margin || Math.abs(lz) > c.hz + margin) return -Infinity;
  if (c.flat) return c.y1; // 平顶板：整块一样高
  return c.y1 - (c.y1 - c.y0) * Math.min(1, Math.abs(lz) / c.hz);
}

/** 角色与屋顶的水平解算：脚底低于屋顶底面时屋顶只是天花板（不推），否则「能跨上就放行、跨不上就推到外面」 */
function pushRoof(c, p, radius, height, fy) {
  if (fy + height <= c.y0 || fy < c.y0) return false;
  // m 与 groundAt 的外扩一致；lim 比台阶高度低 2 毫米：推回的位置留一点余量，浮点误差不会让它变成「站不上去」
  const rx = p.x - c.x, rz = p.z - c.z, m = radius * 0.6, lim = fy + STEP_H - 0.002;
  if (c.kind === 2) {
    const rho = Math.hypot(rx, rz), R = edgeR(c, rx, rz);
    if (rho >= R + m + radius) return false;
    if (c.y0 + (c.y1 - c.y0) * (1 - Math.min(1, rho / R)) <= fy + STEP_H) return false;
    const k = Math.min(R + m + radius, R * (1 - (lim - c.y0) / (c.y1 - c.y0)));
    if (rho < 1e-6) { p.x = c.x + k; return true; }
    p.x = c.x + rx * (k / rho); p.z = c.z + rz * (k / rho);
    return true;
  }
  const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
  const ex = Math.abs(lx) - c.hx - m, ez = Math.abs(lz) - c.hz - m, H = c.y1 - c.y0;
  if (ex >= radius || ez >= radius) return false;
  const ox = ex > 0 ? ex : 0, oz = ez > 0 ? ez : 0;
  if (ox * ox + oz * oz >= radius * radius) return false;
  if (c.flat || c.y1 - H * Math.min(1, Math.abs(lz) / c.hz) <= fy + STEP_H) return false; // 平顶板：脚到了底面高度就一定跨得上
  let nlx, nlz;
  if (ex <= 0 && ez <= 0) {
    nlx = lx;
    nlz = (lz >= 0 ? 1 : -1) * Math.min(c.hz + m + radius, Math.max(Math.abs(lz), c.hz * (1 - (lim - c.y0) / H)));
  } else {
    const qx = clamp(lx, -c.hx - m, c.hx + m), qz = clamp(lz, -c.hz - m, c.hz + m), ddx = lx - qx, ddz = lz - qz, d = Math.hypot(ddx, ddz);
    if (d < 1e-6) return false;
    nlx = qx + ddx * (radius / d); nlz = qz + ddz * (radius / d);
  }
  p.x = c.x + c.c * nlx + c.s * nlz;
  p.z = c.z - c.s * nlx + c.c * nlz;
  return true;
}
let _nx = 0, _ny = 0, _nz = 0;

function rayBox(c, ox, oy, oz, dx, dy, dz, maxT, insideHit) {
  const rx = ox - c.x, rz = oz - c.z;
  const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
  const ldx = c.c * dx - c.s * dz, ldz = c.s * dx + c.c * dz;
  const ly = oy - (c.y0 + c.y1) * 0.5, hy = (c.y1 - c.y0) * 0.5;
  let tmin = 0, tmax = maxT, axis = -1, sign = 0;
  if (Math.abs(ldx) < 1e-9) { if (lx < -c.hx || lx > c.hx) return -1; }
  else {
    const inv = 1 / ldx; let t1 = (-c.hx - lx) * inv, t2 = (c.hx - lx) * inv, s = -1;
    if (t1 > t2) { const q = t1; t1 = t2; t2 = q; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = 0; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  if (Math.abs(dy) < 1e-9) { if (ly < -hy || ly > hy) return -1; }
  else {
    const inv = 1 / dy; let t1 = (-hy - ly) * inv, t2 = (hy - ly) * inv, s = -1;
    if (t1 > t2) { const q = t1; t1 = t2; t2 = q; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = 1; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  if (Math.abs(ldz) < 1e-9) { if (lz < -c.hz || lz > c.hz) return -1; }
  else {
    const inv = 1 / ldz; let t1 = (-c.hz - lz) * inv, t2 = (c.hz - lz) * inv, s = -1;
    if (t1 > t2) { const q = t1; t1 = t2; t2 = q; s = 1; }
    if (t1 > tmin) { tmin = t1; axis = 2; sign = s; }
    if (t2 < tmax) tmax = t2;
    if (tmin > tmax) return -1;
  }
  if (axis < 0) {
    if (!insideHit) return -1;
    _nx = -dx; _ny = -dy; _nz = -dz;
    return 0;
  }
  if (axis === 0) { _nx = c.c * sign; _ny = 0; _nz = -c.s * sign; }
  else if (axis === 1) { _nx = 0; _ny = sign; _nz = 0; }
  else { _nx = c.s * sign; _ny = 0; _nz = c.c * sign; }
  return tmin;
}

function rayCyl(c, ox, oy, oz, dx, dy, dz, maxT, insideHit) {
  const rx = ox - c.x, rz = oz - c.z;
  const a = dx * dx + dz * dz;
  let best = Infinity;
  if (a > 1e-9) {
    const b = rx * dx + rz * dz;
    const cc = rx * rx + rz * rz - c.r * c.r;
    if (cc <= 0) {
      if (oy >= c.y0 && oy <= c.y1) {
        if (!insideHit) return -1;
        _nx = -dx; _ny = -dy; _nz = -dz;
        return 0;
      }
    } else {
      const disc = b * b - a * cc;
      if (disc >= 0) {
        const t = (-b - Math.sqrt(disc)) / a;
        if (t >= 0 && t <= maxT) {
          const y = oy + dy * t;
          if (y >= c.y0 && y <= c.y1) {
            best = t;
            _nx = (rx + dx * t) / c.r; _ny = 0; _nz = (rz + dz * t) / c.r;
          }
        }
      }
    }
  }
  if (Math.abs(dy) > 1e-9) {
    let t = (c.y1 - oy) / dy;
    if (t >= 0 && t < best && t <= maxT) {
      const px = rx + dx * t, pz = rz + dz * t;
      if (px * px + pz * pz <= c.r * c.r) { best = t; _nx = 0; _ny = 1; _nz = 0; }
    }
    t = (c.y0 - oy) / dy;
    if (t >= 0 && t < best && t <= maxT) {
      const px = rx + dx * t, pz = rz + dz * t;
      if (px * px + pz * pz <= c.r * c.r) { best = t; _nx = 0; _ny = -1; _nz = 0; }
    }
  }
  return best <= maxT ? best : -1;
}

function rayPyramid(c, ox, oy, oz, dx, dy, dz, maxT, insideHit) {
  const rx = ox - c.x, rz = oz - c.z, H = c.y1 - c.y0;
  const rho = Math.hypot(rx, rz), R0 = edgeR(c, rx, rz);
  if (rho < R0 && oy >= c.y0 && oy <= c.y0 + H * (1 - rho / R0)) {
    if (!insideHit) return -1;
    _nx = -dx; _ny = -dy; _nz = -dz;
    return 0;
  }
  let best = -1, nx = 0, ny = 0, nz = 0;
  if (c.n) {
    const a = c.r * Math.cos(Math.PI / c.n), k = a / H, seg = TAU / c.n, half = a * Math.tan(Math.PI / c.n);
    for (let i = 0; i < c.n; i++) {
      const ang = c.rot + (i + 0.5) * seg, fx = Math.cos(ang), fz = Math.sin(ang);
      const den = fx * dx + k * dy + fz * dz;
      if (Math.abs(den) < 1e-9) continue;
      const t = (a - fx * rx - k * (oy - c.y0) - fz * rz) / den;
      if (t < 0 || t > maxT || (best >= 0 && t >= best)) continue;
      const py = oy + dy * t;
      if (py < c.y0 - 1e-6 || py > c.y1 + 1e-6) continue;
      const px = rx + dx * t, pz = rz + dz * t;
      if (Math.abs(-fz * px + fx * pz) > half * (c.y1 - py) / H + 1e-6) continue;
      const l = Math.hypot(1, k);
      best = t; nx = fx / l; ny = k / l; nz = fz / l;
    }
  }
  if (Math.abs(dy) > 1e-9) {
    const t = (c.y0 - oy) / dy;
    if (t >= 0 && t <= maxT && (best < 0 || t < best)) {
      const px = rx + dx * t, pz = rz + dz * t;
      if (Math.hypot(px, pz) <= edgeR(c, px, pz) + 1e-6) { best = t; nx = 0; ny = -1; nz = 0; }
    }
  }
  if (best < 0) return -1;
  _nx = nx; _ny = ny; _nz = nz;
  return best;
}

function rayGable(c, ox, oy, oz, dx, dy, dz, maxT, insideHit) {
  if (c.flat) return rayBox(c, ox, oy, oz, dx, dy, dz, maxT, insideHit); // 平顶板就是一块有厚度的板
  const rx = ox - c.x, rz = oz - c.z;
  const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz, ldx = c.c * dx - c.s * dz, ldz = c.s * dx + c.c * dz;
  const H = c.y1 - c.y0, m = H / c.hz;
  if (Math.abs(lx) <= c.hx && Math.abs(lz) <= c.hz && oy >= c.y0 && oy <= c.y1 - m * Math.abs(lz)) {
    if (!insideHit) return -1;
    _nx = -dx; _ny = -dy; _nz = -dz;
    return 0;
  }
  let best = -1, nlx = 0, ny = 0, nlz = 0;
  for (let sg = -1; sg <= 1; sg += 2) {
    const den = dy + sg * m * ldz;
    if (Math.abs(den) < 1e-9) continue;
    const t = (c.y1 - oy - sg * m * lz) / den;
    if (t < 0 || t > maxT || (best >= 0 && t >= best)) continue;
    const py = oy + dy * t, plz = lz + ldz * t, plx = lx + ldx * t;
    if (py < c.y0 - 1e-6 || plz * sg < -1e-6 || Math.abs(plx) > c.hx + 1e-6) continue;
    const l = Math.hypot(1, m);
    best = t; nlx = 0; ny = 1 / l; nlz = sg * m / l;
  }
  if (Math.abs(ldx) > 1e-9) {
    for (let sg = -1; sg <= 1; sg += 2) {
      const t = (sg * c.hx - lx) / ldx;
      if (t < 0 || t > maxT || (best >= 0 && t >= best)) continue;
      const py = oy + dy * t, plz = lz + ldz * t;
      if (py < c.y0 - 1e-6 || py > c.y1 - m * Math.abs(plz) + 1e-6 || Math.abs(plz) > c.hz + 1e-6) continue;
      best = t; nlx = sg; ny = 0; nlz = 0;
    }
  }
  if (Math.abs(dy) > 1e-9) {
    const t = (c.y0 - oy) / dy;
    if (t >= 0 && t <= maxT && (best < 0 || t < best)) {
      const plx = lx + ldx * t, plz = lz + ldz * t;
      if (Math.abs(plx) <= c.hx + 1e-6 && Math.abs(plz) <= c.hz + 1e-6) { best = t; nlx = 0; ny = -1; nlz = 0; }
    }
  }
  if (best < 0) return -1;
  _nx = c.c * nlx + c.s * nlz; _ny = ny; _nz = -c.s * nlx + c.c * nlz;
  return best;
}

/** 射线检测结果（共享对象，用完即取值，不要长期持有） */
export const hit = { t: 0, nx: 0, ny: 0, nz: 0, col: null };

/**
 * 对碰撞世界（含 y=0 地面）做射线检测。
 * mode: 0=子弹（看 shoot 标记） 1=视线（看 sight 标记） 2=移动（看 move 标记）
 * team: 射线所属阵营；team 标记的碰撞体（护盾）只阻挡敌对阵营
 * 返回共享的 hit 对象或 null
 */
export function raycast(cols, ox, oy, oz, dx, dy, dz, maxT, mode = 0, team = 0, ignore = null, insideHit = true) {
  let best = maxT, bc = null, bnx = 0, bny = 0, bnz = 0;
  if (dy < -1e-9) {
    const t = -oy / dy;
    if (t >= 0 && t < best) { best = t; bc = GROUND; bnx = 0; bny = 1; bnz = 0; }
  }
  const list = cols.list;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c === ignore) continue;
    if (mode === 0 ? !c.shoot : mode === 1 ? !c.sight : !c.move) continue;
    if (c.team && team && c.team === team) continue;
    // 粗筛：射线在 XZ 平面上到碰撞体中心的距离
    const ex = c.x - ox, ez = c.z - oz;
    const br = c.kind === 0 ? Math.sqrt(c.hx * c.hx + c.hz * c.hz) : c.r;
    const perp = Math.abs(ex * dz - ez * dx);
    const along = ex * dx + ez * dz;
    if (perp > br || along < -br || along > best + br) continue;
    const t = c.kind === 0 ? rayBox(c, ox, oy, oz, dx, dy, dz, best, insideHit)
      : c.kind === 1 ? rayCyl(c, ox, oy, oz, dx, dy, dz, best, insideHit)
      : c.kind === 2 ? rayPyramid(c, ox, oy, oz, dx, dy, dz, best, insideHit)
      : rayGable(c, ox, oy, oz, dx, dy, dz, best, insideHit);
    if (t >= 0 && t < best) { best = t; bc = c; bnx = _nx; bny = _ny; bnz = _nz; }
  }
  if (!bc) return null;
  hit.t = best; hit.col = bc; hit.nx = bnx; hit.ny = bny; hit.nz = bnz;
  return hit;
}

/** 射线与球相交，返回最近的 t（>=0）或 -1 */
export function raySphere(ox, oy, oz, dx, dy, dz, cx, cy, cz, r) {
  const mx = ox - cx, my = oy - cy, mz = oz - cz;
  const b = mx * dx + my * dy + mz * dz;
  const c = mx * mx + my * my + mz * mz - r * r;
  if (c > 0 && b > 0) return -1;
  const disc = b * b - c;
  if (disc < 0) return -1;
  const t = -b - Math.sqrt(disc);
  return t < 0 ? 0 : t;
}

const _tmpCyl = { kind: 1, x: 0, z: 0, r: 0, y0: 0, y1: 0 };
/** 射线与竖直圆柱（角色躯干）相交，返回 t 或 -1 */
export function rayCylinder(ox, oy, oz, dx, dy, dz, cx, cz, r, y0, y1, maxT) {
  _tmpCyl.x = cx; _tmpCyl.z = cz; _tmpCyl.r = r; _tmpCyl.y0 = y0; _tmpCyl.y1 = y1;
  return rayCyl(_tmpCyl, ox, oy, oz, dx, dy, dz, maxT, false);
}

/** 把半径为 radius、高度为 height 的角色（脚底在 p）从碰撞体中推出。只改 p.x / p.z */
export function resolveMove(cols, p, radius, height, team) {
  const list = cols.list;
  // 脚底高度按「不低于地面」算：每帧先加重力再解算，落地角色的 y 会瞬时低一点点，
  // 不夹住的话台阶高度会被白白吃掉一截（低帧率时能吃掉 0.03~0.07 米）
  const fy = p.y > 0 ? p.y : 0;
  for (let it = 0; it < 2; it++) {
    let any = false;
    for (let i = 0; i < list.length; i++) {
      const c = list[i];
      if (!c.move) continue;
      if (c.team && c.team === team) continue;
      if (c.kind >= 2) { if (pushRoof(c, p, radius, height, fy)) any = true; continue; }
      if (c.y1 <= fy + STEP_H || c.y0 >= fy + height) continue;
      if (c.kind === 0) {
        const rx = p.x - c.x, rz = p.z - c.z;
        const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
        const ex = lx - clamp(lx, -c.hx, c.hx), ez = lz - clamp(lz, -c.hz, c.hz);
        const d2 = ex * ex + ez * ez;
        if (d2 >= radius * radius) continue;
        let nlx, nlz;
        if (d2 > 1e-10) {
          const d = Math.sqrt(d2), k = (radius - d) / d;
          nlx = lx + ex * k; nlz = lz + ez * k;
        } else {
          const px = c.hx - Math.abs(lx), pz = c.hz - Math.abs(lz);
          if (px < pz) { nlx = lx + (lx >= 0 ? 1 : -1) * (px + radius); nlz = lz; }
          else { nlx = lx; nlz = lz + (lz >= 0 ? 1 : -1) * (pz + radius); }
        }
        p.x = c.x + c.c * nlx + c.s * nlz;
        p.z = c.z - c.s * nlx + c.c * nlz;
        any = true;
      } else if (c.kind === 1) {
        const ex = p.x - c.x, ez = p.z - c.z;
        const rr = radius + c.r, d2 = ex * ex + ez * ez;
        if (d2 >= rr * rr) continue;
        const d = Math.sqrt(d2);
        if (d > 1e-6) { p.x = c.x + (ex / d) * rr; p.z = c.z + (ez / d) * rr; }
        else p.x = c.x + rr;
        any = true;
      }
    }
    if (!any) break;
  }
}

/** 角色脚下可站立的最高表面高度（只考虑顶面不高于 feetY+STEP_H 的碰撞体） */
export function groundAt(cols, x, z, feetY, radius, team) {
  let g = 0;
  const r = radius * 0.6;
  const list = cols.list;
  const fy = feetY > 0 ? feetY : 0; // 同 resolveMove：脚底不低于地面
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c.move) continue;
    if (c.team && c.team === team) continue;
    if (c.kind >= 2) {
      const h = roofTop(c, x, z, r);
      if (h > g && h <= fy + STEP_H + 1e-9) g = h;
      continue;
    }
    if (c.y1 <= g || c.y1 > fy + STEP_H) continue;
    if (c.kind === 0) {
      const rx = x - c.x, rz = z - c.z;
      const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
      if (Math.abs(lx) <= c.hx + r && Math.abs(lz) <= c.hz + r) g = c.y1;
    } else {
      const ex = x - c.x, ez = z - c.z, rr = c.r + r;
      if (ex * ex + ez * ez <= rr * rr) g = c.y1;
    }
  }
  return g;
}

/** (x,z) 处半径 r、高度区间 [y0,y1] 是否与任何碰撞体重叠；except：不算这一个碰撞体（树根最内圈的草和花要贴着自己那棵树长） */
export function overlaps(cols, x, z, r, y0 = 0, y1 = 0.5, team = 0, except = null) {
  const list = cols.list;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c.move || c === except) continue;
    if (c.team && team && c.team === team) continue;
    if (c.y1 <= y0 || c.y0 >= y1) continue;
    if (c.kind >= 2) {
      if (roofTop(c, x, z, r) > -Infinity) return true;
      continue;
    }
    if (c.kind === 0) {
      const rx = x - c.x, rz = z - c.z;
      const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
      const ex = lx - clamp(lx, -c.hx, c.hx), ez = lz - clamp(lz, -c.hz, c.hz);
      if (ex * ex + ez * ez < r * r) return true;
    } else {
      const ex = x - c.x, ez = z - c.z, rr = r + c.r;
      if (ex * ex + ez * ez < rr * rr) return true;
    }
  }
  return false;
}

/** 身体穿过屋顶底面时返回该底面高度（最低的一个），否则 Infinity。屋顶对脚下的角色来说是天花板 */
export function ceilAt(cols, x, z, feetY, headY, team) {
  let best = Infinity;
  const list = cols.list;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (c.kind < 2 || !c.move) continue;
    if (c.team && c.team === team) continue;
    if (c.y0 <= feetY || c.y0 >= headY || c.y0 >= best) continue;
    if (roofTop(c, x, z, 0) > -Infinity) best = c.y0;
  }
  return best;
}
