// 寻路网格：把地图栅格化后做 A*，并用视线检查拉直路径
export class NavGrid {
  constructor(minX, minZ, maxX, maxZ, cell = 1) {
    this.minX = minX; this.minZ = minZ; this.cell = cell;
    this.cols = Math.ceil((maxX - minX) / cell);
    this.rows = Math.ceil((maxZ - minZ) / cell);
    const n = this.cols * this.rows;
    this.blocked = new Uint8Array(n);
    this.g = new Float32Array(n);
    this.f = new Float32Array(n);
    this.came = new Int32Array(n);
    this.mark = new Uint32Array(n);
    this.closed = new Uint32Array(n);
    this.gen = 0;
    this.heap = [];
    this.maxExpand = 20000;
  }

  cx(i) { return this.minX + (i + 0.5) * this.cell; }
  cz(j) { return this.minZ + (j + 0.5) * this.cell; }
  idx(x, z) {
    const i = Math.floor((x - this.minX) / this.cell), j = Math.floor((z - this.minZ) / this.cell);
    if (i < 0 || j < 0 || i >= this.cols || j >= this.rows) return -1;
    return j * this.cols + i;
  }
  free(x, z) { const k = this.idx(x, z); return k >= 0 && !this.blocked[k]; }

  /** 根据碰撞体标记不可通行格子（顶面高于 0.45 的碰撞体才算障碍，按 inflate 向外扩张） */
  build(cols, inflate = 0.62, maxTop = 0.45) {
    this.blocked.fill(0);
    for (const c of cols.list) {
      if (!c.move || c.kind >= 2 || c.y1 <= maxTop || c.y0 > 1.6) continue;
      const br = c.kind === 0 ? Math.hypot(c.hx, c.hz) : c.r;
      const i0 = Math.max(0, Math.floor((c.x - br - inflate - this.minX) / this.cell));
      const i1 = Math.min(this.cols - 1, Math.floor((c.x + br + inflate - this.minX) / this.cell));
      const j0 = Math.max(0, Math.floor((c.z - br - inflate - this.minZ) / this.cell));
      const j1 = Math.min(this.rows - 1, Math.floor((c.z + br + inflate - this.minZ) / this.cell));
      for (let j = j0; j <= j1; j++) {
        for (let i = i0; i <= i1; i++) {
          const x = this.cx(i), z = this.cz(j);
          if (c.kind === 0) {
            const rx = x - c.x, rz = z - c.z;
            const lx = c.c * rx - c.s * rz, lz = c.s * rx + c.c * rz;
            const ex = Math.max(0, Math.abs(lx) - c.hx), ez = Math.max(0, Math.abs(lz) - c.hz);
            if (ex * ex + ez * ez < inflate * inflate) this.blocked[j * this.cols + i] = 1;
          } else {
            const ex = x - c.x, ez = z - c.z, rr = c.r + inflate;
            if (ex * ex + ez * ez < rr * rr) this.blocked[j * this.cols + i] = 1;
          }
        }
      }
    }
  }

  /** 离 (x,z) 最近的可通行格子的下标 */
  nearestFreeIdx(x, z) {
    const k = this.idx(x, z);
    if (k >= 0 && !this.blocked[k]) return k;
    const i0 = Math.floor((x - this.minX) / this.cell), j0 = Math.floor((z - this.minZ) / this.cell);
    for (let r = 1; r < 14; r++) {
      let best = -1, bd = Infinity;
      for (let j = j0 - r; j <= j0 + r; j++) {
        for (let i = i0 - r; i <= i0 + r; i++) {
          if (Math.max(Math.abs(i - i0), Math.abs(j - j0)) !== r) continue;
          if (i < 0 || j < 0 || i >= this.cols || j >= this.rows) continue;
          const n = j * this.cols + i;
          if (this.blocked[n]) continue;
          const d = (this.cx(i) - x) ** 2 + (this.cz(j) - z) ** 2;
          if (d < bd) { bd = d; best = n; }
        }
      }
      if (best >= 0) return best;
    }
    return -1;
  }

  /** 两点连线是否全程可通行 */
  lineFree(x0, z0, x1, z1) {
    const d = Math.hypot(x1 - x0, z1 - z0);
    const n = Math.max(1, Math.ceil(d / (this.cell * 0.35)));
    for (let i = 0; i <= n; i++) {
      const t = i / n;
      if (!this.free(x0 + (x1 - x0) * t, z0 + (z1 - z0) * t)) return false;
    }
    return true;
  }

  _push(n) {
    const h = this.heap, f = this.f;
    let i = h.length; h.push(n);
    while (i > 0) {
      const p = (i - 1) >> 1;
      if (f[h[p]] <= f[n]) break;
      h[i] = h[p]; i = p;
    }
    h[i] = n;
  }
  _pop() {
    const h = this.heap, f = this.f;
    const top = h[0], last = h.pop();
    if (h.length) {
      let i = 0;
      const n = h.length;
      for (;;) {
        let c = i * 2 + 1;
        if (c >= n) break;
        if (c + 1 < n && f[h[c + 1]] < f[h[c]]) c++;
        if (f[h[c]] >= f[last]) break;
        h[i] = h[c]; i = c;
      }
      h[i] = last;
    }
    return top;
  }

  /** A* 寻路，返回拉直后的路点数组 [{x,z},...]（不含起点），不可达时返回 null */
  findPath(sx, sz, gx, gz) {
    const s = this.nearestFreeIdx(sx, sz), g = this.nearestFreeIdx(gx, gz);
    if (s < 0 || g < 0) return null;
    if (s === g) return [{ x: gx, z: gz }];
    const gen = ++this.gen, cols = this.cols, rows = this.rows;
    const G = this.g, F = this.f, came = this.came, mark = this.mark, closed = this.closed, blocked = this.blocked;
    const gi = g % cols, gj = (g / cols) | 0;
    const hfn = (n) => {
      const dx = Math.abs((n % cols) - gi), dz = Math.abs(((n / cols) | 0) - gj);
      return (dx + dz + (Math.SQRT2 - 2) * Math.min(dx, dz)) * 1.001;
    };
    this.heap.length = 0;
    G[s] = 0; F[s] = hfn(s); came[s] = -1; mark[s] = gen;
    this._push(s);
    let found = false, expanded = 0;
    while (this.heap.length) {
      const cur = this._pop();
      if (cur === g) { found = true; break; }
      if (closed[cur] === gen) continue;
      closed[cur] = gen;
      if (++expanded > this.maxExpand) break;
      const ci = cur % cols, cj = (cur / cols) | 0;
      for (let dj = -1; dj <= 1; dj++) {
        const nj = cj + dj;
        if (nj < 0 || nj >= rows) continue;
        for (let di = -1; di <= 1; di++) {
          if (!di && !dj) continue;
          const ni = ci + di;
          if (ni < 0 || ni >= cols) continue;
          const n = nj * cols + ni;
          if (blocked[n] || closed[n] === gen) continue;
          if (di && dj && (blocked[cj * cols + ni] || blocked[nj * cols + ci])) continue;
          const ng = G[cur] + (di && dj ? Math.SQRT2 : 1);
          if (mark[n] !== gen || ng < G[n]) {
            G[n] = ng; F[n] = ng + hfn(n); came[n] = cur; mark[n] = gen;
            this._push(n);
          }
        }
      }
    }
    if (!found) return null;
    const cells = [];
    for (let n = g; n !== -1; n = came[n]) cells.push(n);
    cells.reverse();
    const pts = cells.map((n) => ({ x: this.cx(n % cols), z: this.cz((n / cols) | 0) }));
    pts[0] = { x: sx, z: sz };
    if (this.free(gx, gz)) pts[pts.length - 1] = { x: gx, z: gz };
    // 拉直：从当前锚点出发，跳到视线可达的最远路点
    const out = [];
    let i = 0;
    while (i < pts.length - 1) {
      let j = pts.length - 1;
      while (j > i + 1 && !this.lineFree(pts[i].x, pts[i].z, pts[j].x, pts[j].z)) j--;
      out.push(pts[j]);
      i = j;
    }
    return out;
  }
}
