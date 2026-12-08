// 几何合批：把大量静态小几何体按材质合并成少数几个 Mesh（顶点色），大幅减少绘制调用
import * as THREE from 'three';
import { mergeGeometries, mergeVertices } from 'three/addons/utils/BufferGeometryUtils.js';

const _c = new THREE.Color();

/** 复制几何体并写入常量顶点色（线性空间），去掉 uv 等多余属性；keepUV = true 时保留几何体自带的 uv；
 *  alpha ≠ 1 时改写成四分量顶点色，第四个分量就是这个编号 */
export function colored(geo, color, keepUV = false, alpha = 1) {
  const g = geo.index ? geo.toNonIndexed() : geo.clone();
  for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && !(keepUV && k === 'uv')) g.deleteAttribute(k);
  g.clearGroups();
  const n = g.attributes.position.count;
  _c.set(color);
  if (alpha === 1) {
    const a = new Float32Array(n * 3);
    for (let i = 0; i < n; i++) { a[i * 3] = _c.r; a[i * 3 + 1] = _c.g; a[i * 3 + 2] = _c.b; }
    g.setAttribute('color', new THREE.BufferAttribute(a, 3));
  } else {
    // 第四个分量给这块几何体一个编号（屋瓦用它让倒影逐块错开）；不透明材质不会用到透明度
    const a = new Float32Array(n * 4);
    for (let i = 0; i < n; i++) { a[i * 4] = _c.r; a[i * 4 + 1] = _c.g; a[i * 4 + 2] = _c.b; a[i * 4 + 3] = alpha; }
    g.setAttribute('color', new THREE.BufferAttribute(a, 4));
  }
  return g;
}

export const MAT = {
  lit: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.82, metalness: 0 }),
  metal: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.45, metalness: 0.35 }), // 铁皮、镀锌件：带一点天空反射
  glow: new THREE.MeshBasicMaterial({ vertexColors: true, toneMapped: false }),
  glass: new THREE.MeshStandardMaterial({ vertexColors: true, roughness: 0.12, metalness: 0.1, transparent: true, opacity: 0.3, depthWrite: false, side: THREE.DoubleSide }),
};

/** 太阳方向（世界空间）：world.js 建好光照后会写回真实方向，角色边缘光据此决定哪一侧偏暖 */
export const SUN_DIR = new THREE.Vector3(0.5, 0.68, 0.54).normalize();
/** 角色边缘光的整体强度：边缘光按白天的太阳色写死，夜晚要调低（world.js 的 setNight） */
export const RIM_K = { value: 1 };

// 角色边缘光：菲涅尔项在轮廓处叠一圈光，朝太阳一侧偏暖、背光侧偏冷的天空色，让角色从背景里「跳」出来；
// 再给朝下的面补一点草地反光。材质克隆不会带上 onBeforeCompile，所以做成工厂函数。
const RIM_GLSL = `
	{
		vec3 rimN = transformDirectionByInverseViewMatrix( normal, viewMatrix );
		float rimF = pow( 1.0 - saturate( dot( normal, normalize( vViewPosition ) ) ), 3.0 );
		float rimS = saturate( dot( rimN, uRimSun ) * 0.6 + 0.4 );
		vec3 rimC = mix( vec3( 0.40, 0.62, 1.0 ), vec3( 1.0, 0.90, 0.70 ), rimS );
		outgoingLight += rimC * rimF * ( 0.2 + 0.58 * rimS ) * uRimK * mix( vec3( 1.0 ), diffuseColor.rgb * 1.8, 0.5 );
		outgoingLight += diffuseColor.rgb * vec3( 0.20, 0.34, 0.10 ) * saturate( 0.15 - rimN.y ) * 0.4 * uRimK;
	}
`;
// 头顶阳光漫反射：太阳直射时，给角色头顶朝上的面再补一层柔和的暖光，像被晒得发亮；
// 走进树荫、屋檐下，或云影飘过头顶时，这层光跟着消失（阴影贴图与云影照常压暗）。
// 只对太阳光生效（方向与太阳重合的那盏平行光）；菜单预览里那盏灯方向不同，不会触发。
// uHead：x 脚底的世界高度，y / z 遮罩起止高度（世界坐标），w 强度（0 = 关闭）。
const HEAD_GLSL = `
#undef RE_Direct
#define RE_Direct RE_Direct_Char
void RE_Direct_Char( const in IncidentLight directLight, const in vec3 geometryPosition, const in vec3 geometryNormal, const in vec3 geometryViewDir, const in vec3 geometryClearcoatNormal, const in PhysicalMaterial material, inout ReflectedLight reflectedLight ) {
	RE_Direct_Physical( directLight, geometryPosition, geometryNormal, geometryViewDir, geometryClearcoatNormal, material, reflectedLight );
	float sunK = step( 0.9995, dot( directLight.direction, normalize( ( viewMatrix * vec4( uRimSun, 0.0 ) ).xyz ) ) );
	vec3 headN = transformDirectionByInverseViewMatrix( geometryNormal, viewMatrix );
	// 遮罩：头顶高度 × 朝上程度（头的上半部）；再乘一个「朝向太阳」的分量——太阳仰角 36°，头顶正上方始终被照到，
	// 亮斑偏向受光的一侧，背光一侧自然收掉
	float headK = smoothstep( uHead.y, uHead.z, vGiPos.y ) * smoothstep( 0.0, 0.65, headN.y ) * saturate( dot( headN, uRimSun ) * 1.2 + 0.45 );
	// 漫反射：乘在角色底色上，再混入一点暖白——深色的部件（花盘、帽子）被晒到时也会亮起来
	reflectedLight.directDiffuse += directLight.color * ( sunK * headK * uHead.w * RECIPROCAL_PI ) * mix( material.diffuseContribution, vec3( 1.0, 0.95, 0.84 ), 0.25 );
}`;
/** 角色材质；headU：头顶阳光漫反射的 uniform（可省略）；opts 可带 map / normalMap（火药桶的木纹用），其余与角色相同：顶点色 + 边缘光 */
export function charMaterial(headU, opts = {}) {
  const { physical, ...rest } = opts; // physical：需要清漆层（clearcoat）等物理材质特性时传 true
  const m = new (physical ? THREE.MeshPhysicalMaterial : THREE.MeshStandardMaterial)({ vertexColors: true, roughness: 0.72, metalness: 0, ...rest });
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uRimSun = { value: SUN_DIR };
    sh.uniforms.uRimK = RIM_K;
    sh.uniforms.uHead = headU || { value: new THREE.Vector4(0, 1e9, 2e9, 0) };
    sh.fragmentShader = sh.fragmentShader
      .replace('#include <common>', '#include <common>\nuniform vec3 uRimSun;\nuniform vec4 uHead;\nuniform float uRimK;')
      .replace('#include <lights_physical_pars_fragment>', '#include <lights_physical_pars_fragment>\n' + HEAD_GLSL)
      .replace('#include <opaque_fragment>', RIM_GLSL + '\n#include <opaque_fragment>');
  };
  m.customProgramCacheKey = () => 'char';
  return m;
}

const _m = new THREE.Matrix4(), _q = new THREE.Quaternion(), _e = new THREE.Euler(), _p = new THREE.Vector3(), _s = new THREE.Vector3();
export function compose(x, y, z, rx = 0, ry = 0, rz = 0, sx = 1, sy = 1, sz = 1) {
  return _m.compose(_p.set(x, y, z), _q.setFromEuler(_e.set(rx, ry, rz)), _s.set(sx, sy, sz));
}

/**
 * 给几何体建顶点索引：属性逐位相同的顶点只保留一份，三角形不变，渲染结果逐像素相同。
 * 合批后的静态场景有近四百万个顶点，其中大半是同一个三角形网格里重复出现的同一个顶点；建索引后顶点着色器的调用次数
 * 降到原来的三分之一左右（实测 2880×1800：整帧省 2.7 ~ 4.2 ms，阴影 / 倒影 / 预通道 / 主通道 / 环境光遮蔽五遍都受益）。
 * 只处理普通的逐顶点属性：带实例属性、交错属性的几何体原样跳过。返回 { before, after }（索引前后的顶点数）。
 */
export function indexGeometry(g) {
  const names = Object.keys(g.attributes), attrs = names.map((k) => g.attributes[k]);
  const n = g.attributes.position.count;
  for (const a of attrs) {
    if (!a || !a.array || a.count !== n || a.isInterleavedBufferAttribute || a.isInstancedBufferAttribute || a.isInstancedInterleavedBufferAttribute || !ArrayBuffer.isView(a.array) || a.array instanceof DataView) return { before: n, after: n };
  }
  // float32 属性按位模式取哈希（同样按位比较），其它类型的属性按整数值取哈希、逐个比较
  const views = attrs.map((a) => (a.array instanceof Float32Array ? new Uint32Array(a.array.buffer, a.array.byteOffset, a.array.length) : null));
  let cap = 16;
  while (cap < n * 2) cap <<= 1;
  const table = new Int32Array(cap).fill(-1); // 开放寻址哈希表：存唯一顶点的编号
  const first = new Uint32Array(n);            // 唯一顶点编号 → 它第一次出现的下标
  const remap = new Uint32Array(n);            // 原下标 → 唯一顶点编号
  let m = 0;
  const same = (a, b) => {
    for (let j = 0; j < attrs.length; j++) {
      const A = attrs[j].array, is = attrs[j].itemSize, oa = a * is, ob = b * is;
      for (let k = 0; k < is; k++) if (A[oa + k] !== A[ob + k]) return false;
    }
    return true;
  };
  for (let i = 0; i < n; i++) {
    let h = 0x811c9dc5;
    for (let j = 0; j < attrs.length; j++) {
      const is = attrs[j].itemSize, o = i * is, v = views[j];
      if (v) for (let k = 0; k < is; k++) h = (Math.imul(h, 16777619) ^ v[o + k]) | 0;
      else { const A = attrs[j].array; for (let k = 0; k < is; k++) h = (Math.imul(h, 16777619) ^ (A[o + k] | 0)) | 0; }
    }
    h ^= h >>> 15; h = Math.imul(h, 0x2c1b3c6d); h ^= h >>> 12;
    let s = (h >>> 0) & (cap - 1);
    for (;;) {
      const u = table[s];
      if (u < 0) { table[s] = m; first[m] = i; remap[i] = m; m++; break; }
      if (same(first[u], i)) { remap[i] = u; break; }
      s = (s + 1) & (cap - 1);
    }
  }
  if (m === n) return { before: n, after: m }; // 没有重复顶点：不建索引
  for (let j = 0; j < attrs.length; j++) {
    const a = attrs[j], is = a.itemSize, src = a.array, out = new src.constructor(m * is);
    for (let u = 0; u < m; u++) { const o = first[u] * is; for (let k = 0; k < is; k++) out[u * is + k] = src[o + k]; }
    // float32 用基类（带类型的子类会再拷贝一遍数组）；其它类型保留原来的属性类，半浮点之类的特殊语义才不会丢
    const C = src instanceof Float32Array && !a.isFloat16BufferAttribute ? THREE.BufferAttribute : a.constructor;
    const na = new C(out, is, a.normalized);
    if (a.usage !== THREE.StaticDrawUsage) na.setUsage(a.usage);
    g.setAttribute(names[j], na);
  }
  g.setIndex(new THREE.BufferAttribute(m > 65535 ? remap : new Uint16Array(remap), 1));
  return { before: n, after: m };
}

function merged(list, material, cast, receive) {
  const g = mergeGeometries(list, false);
  for (const x of list) x.dispose();
  indexGeometry(g);
  const mesh = new THREE.Mesh(g, material);
  mesh.castShadow = cast; mesh.receiveShadow = receive;
  mesh.matrixAutoUpdate = false;
  return mesh;
}

/**
 * 按世界坐标做盒式投影生成 uv：每个三角形按面法线的主轴选投影平面，贴图密度处处一致。
 * tile = 贴图每次重复对应的米数。几何体必须是非索引的（colored 的输出即是）。
 */
export function boxUV(g, tile, swap = false) {
  const p = g.attributes.position, n = p.count, uv = new Float32Array(n * 2), s = 1 / tile;
  for (let i = 0; i < n; i += 3) {
    const ax = p.getX(i), ay = p.getY(i), az = p.getZ(i);
    const e1x = p.getX(i + 1) - ax, e1y = p.getY(i + 1) - ay, e1z = p.getZ(i + 1) - az;
    const e2x = p.getX(i + 2) - ax, e2y = p.getY(i + 2) - ay, e2z = p.getZ(i + 2) - az;
    const nx = Math.abs(e1y * e2z - e1z * e2y), ny = Math.abs(e1z * e2x - e1x * e2z), nz = Math.abs(e1x * e2y - e1y * e2x);
    for (let k = i; k < i + 3; k++) {
      const x = p.getX(k), y = p.getY(k), z = p.getZ(k);
      let u, v;
      if (ny >= nx && ny >= nz) { u = x; v = z; } else if (nx >= nz) { u = z; v = y; } else { u = x; v = y; }
      if (swap) { const t = u; u = v; v = t; } // 贴图转 90°：让木纹沿板长方向
      uv[k * 2] = u * s; uv[k * 2 + 1] = v * s;
    }
  }
  g.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
}

let _tileK = 0;
/** 屋瓦的逐块编号（0~254）：写进顶点色的第四个分量，着色器据此给每块瓦一个固定的微小歪斜 */
function tileAlpha() { _tileK = (_tileK * 73 + 41) % 255; return (_tileK + 0.25) / 255; }

export class Batcher {
  constructor() { this.map = new Map(); this.tiles = new Map(); this.swaps = new Set(); }
  /** 声明某种合批材质带贴图：tile 为贴图每次重复对应的米数 */
  textured(kind, tile, swap = false) { this.tiles.set(kind, tile); if (swap) this.swaps.add(kind); }
  /** m: THREE.Matrix4（会被立即使用，不会被保留） */
  add(geo, color, m, kind = 'lit') {
    if (this.onAdd) this.onAdd(geo, color, m, kind);
    let a = this.map.get(kind);
    if (!a) this.map.set(kind, (a = []));
    const g = colored(geo, color, kind === 'tile', kind === 'tile' ? tileAlpha() : 1);
    g.applyMatrix4(m);
    const tile = this.tiles.get(kind);
    if (tile) boxUV(g, tile, this.swaps.has(kind));
    a.push(g);
  }
  /** 同 add，但保留几何体自带的 uv（调用方已按「贴图每次重复对应的米数」缩放好）：圆柱、圆环这类曲面上盒式投影会把瓷砖拉长 */
  addUV(geo, color, m, kind) {
    if (this.onAdd) this.onAdd(geo, color, m, kind);
    let a = this.map.get(kind);
    if (!a) this.map.set(kind, (a = []));
    const g = colored(geo, color, true);
    g.applyMatrix4(m);
    a.push(g);
  }
  /** 同 addUV，但保留几何体自带的逐顶点色（沙袋：缝隙压暗、沾泥渐变都烘在顶点色里）；
   *  geo.userData.avg 是这堆顶点的平均色，交给 GI 代理体素化时用 */
  addVC(geo, m, kind) {
    if (this.onAdd) this.onAdd(geo, geo.userData.avg, m, kind);
    let a = this.map.get(kind);
    if (!a) this.map.set(kind, (a = []));
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    g.applyMatrix4(m);
    a.push(g);
  }
  build(parent, mats = {}) {
    const out = [];
    for (const [kind, list] of this.map) {
      // 自定义的标准材质（屋瓦等）同样受光、投影
      const lit = kind === 'lit' || kind === 'metal' || this.tiles.has(kind) || (mats[kind] && mats[kind].isMeshStandardMaterial);
      const mesh = merged(list, mats[kind] || MAT[kind], lit, lit);
      if (!lit) mesh.renderOrder = 2;
      parent.add(mesh);
      out.push(mesh);
    }
    this.map.clear();
    return out;
  }
}

/** 常用单位几何体（直径/边长为 1，用矩阵缩放） */
/** 极小装饰（花心、花瓣、浆果）用的 20 面球：法线取顶点方向，着色仍是平滑的 */
function tinySphere() {
  const g = new THREE.IcosahedronGeometry(0.5, 0);
  const p = g.attributes.position, n = g.attributes.normal;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i), l = Math.hypot(x, y, z) || 1;
    n.setXYZ(i, x / l, y / l, z / l);
  }
  return g;
}

export const G = {
  box: new THREE.BoxGeometry(1, 1, 1),
  sph: new THREE.SphereGeometry(0.5, 16, 12),
  sphLo: new THREE.SphereGeometry(0.5, 8, 6),
  sphTiny: tinySphere(),
  cyl: new THREE.CylinderGeometry(0.5, 0.5, 1, 14),
  cyl8: new THREE.CylinderGeometry(0.5, 0.5, 1, 8),
  cone: new THREE.ConeGeometry(0.5, 1, 10),
  cone6: new THREE.ConeGeometry(0.5, 1, 6),
  hemi: new THREE.SphereGeometry(0.5, 14, 7, 0, Math.PI * 2, 0, Math.PI / 2),
  plane: new THREE.PlaneGeometry(1, 1),
  // 起伏的团块（树冠、灌木）：三种形状各一组，高低面数各一组
  lump: [lumpGeo(2, 1.3), lumpGeo(2, 5.7), lumpGeo(2, 9.1)],
  lumpLo: [lumpGeo(1, 2.9), lumpGeo(1, 6.3), lumpGeo(1, 11.7)],
};
// ---------- 不规则团块 ----------
function hash3(x, y, z) {
  const h = Math.sin(x * 127.1 + y * 311.7 + z * 74.7) * 43758.5453;
  return h - Math.floor(h);
}
/** 三维值噪声（0~1） */
function vnoise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z);
  const xf = x - xi, yf = y - yi, zf = z - zi;
  const u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf), w = zf * zf * (3 - 2 * zf);
  const l = (a, b, t) => a + (b - a) * t;
  return l(
    l(l(hash3(xi, yi, zi), hash3(xi + 1, yi, zi), u), l(hash3(xi, yi + 1, zi), hash3(xi + 1, yi + 1, zi), u), v),
    l(l(hash3(xi, yi, zi + 1), hash3(xi + 1, yi, zi + 1), u), l(hash3(xi, yi + 1, zi + 1), hash3(xi + 1, yi + 1, zi + 1), u), v),
    w);
}
/**
 * 半径约 0.5 的不规则团块：细分二十面体的顶点沿径向做两层噪声位移，轮廓像一团团树叶那样凹凸不平。
 * 位移只依赖顶点方向，同一位置的顶点位移相同，所以不会裂开；位移后重算法线，仍是平滑着色。
 * detail 2 = 320 面，detail 1 = 80 面。
 */
export function lumpGeo(detail, seed, amp = 0.2) {
  let g = new THREE.IcosahedronGeometry(0.5, detail);
  g.deleteAttribute('uv'); g.deleteAttribute('normal');
  g = mergeVertices(g, 1e-4);
  const p = g.attributes.position;
  for (let i = 0; i < p.count; i++) {
    const x = p.getX(i), y = p.getY(i), z = p.getZ(i);
    const n1 = vnoise(x * 3.1 + seed, y * 3.1 + seed * 1.7, z * 3.1 - seed * 0.6) - 0.5;
    const n2 = vnoise(x * 7.3 - seed, y * 7.3 + seed * 2.3, z * 7.3 + seed) - 0.5;
    const k = 1 + n1 * 2 * amp + n2 * amp * 0.7;
    p.setXYZ(i, x * k, y * k, z * k);
  }
  g.computeVertexNormals();
  return g;
}

const _cylCache = new Map();

/** 上下半径分别为 rt/rb、高度为 1 的圆柱/圆台 */
export function cylGeo(rt, rb, seg = 10) {
  const k = rt + '_' + rb + '_' + seg;
  let g = _cylCache.get(k);
  if (!g) { g = new THREE.CylinderGeometry(rt, rb, 1, seg); _cylCache.set(k, g); }
  return g;
}
const _torCache = new Map();
export function torusGeo(R, r, arc = Math.PI * 2, seg = 16) {
  const k = R + '_' + r + '_' + arc + '_' + seg;
  let g = _torCache.get(k);
  if (!g) { g = new THREE.TorusGeometry(R, r, 6, seg, arc); _torCache.set(k, g); }
  return g;
}

/**
 * 角色模型的一个可动部件：几何体先攒起来，最后按「受光 / 自发光 / 金属 / 木纹」合并成最多四个 Mesh
 */
export class Part {
  constructor(parent, x = 0, y = 0, z = 0) {
    this.group = new THREE.Group();
    this.group.position.set(x, y, z);
    parent.add(this.group);
    // 四类图元各合并成一个 Mesh：受光（默认）/ 自发光 / 金属（铁箍、铆钉）/ 木纹贴图（wood：几何体自带 uv，颜色由顶点色校正）
    this.lit = []; this.glow = []; this.metal = []; this.wood = [];
  }
  _add(geo, color, m, kind) {
    const g = colored(geo, color, kind === 'wood');
    g.applyMatrix4(m);
    (kind === 'glow' ? this.glow : kind === 'metal' ? this.metal : kind === 'wood' ? this.wood : this.lit).push(g);
    return this;
  }
  box(w, h, d, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, kind) { return this._add(G.box, color, compose(x, y, z, rx, ry, rz, w, h, d), kind); }
  /** 半径 r 的球，sx/sy/sz 为各轴缩放 */
  sph(r, color, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, kind) { return this._add(G.sph, color, compose(x, y, z, 0, 0, 0, r * 2 * sx, r * 2 * sy, r * 2 * sz), kind); }
  cyl(rt, rb, h, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, seg = 10, kind) { return this._add(cylGeo(rt, rb, seg), color, compose(x, y, z, rx, ry, rz, 1, h, 1), kind); }
  cone(r, h, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, seg = 8, kind) { return this._add(seg <= 6 ? G.cone6 : G.cone, color, compose(x, y, z, rx, ry, rz, r * 2, h, r * 2), kind); }
  hemi(r, color, x = 0, y = 0, z = 0, sx = 1, sy = 1, sz = 1, kind) { return this._add(G.hemi, color, compose(x, y, z, 0, 0, 0, r * 2 * sx, r * 2 * sy, r * 2 * sz), kind); }
  torus(R, r, color, x = 0, y = 0, z = 0, rx = 0, ry = 0, rz = 0, arc = Math.PI * 2, kind) { return this._add(torusGeo(R, r, arc), color, compose(x, y, z, rx, ry, rz), kind); }
  /** 用四元数定向（用于把圆锥/花瓣指向任意方向） */
  q(geo, color, x, y, z, quat, sx = 1, sy = 1, sz = 1, kind) {
    return this._add(geo, color, _m.compose(_p.set(x, y, z), quat, _s.set(sx, sy, sz)), kind);
  }
  /** 原样加入一块自带逐顶点色的几何体（不刷成单色）：颜色渐变、烘进顶点的做旧都靠它。几何体带 position / normal / color 即可 */
  addVC(geo, m, kind) {
    const g = geo.index ? geo.toNonIndexed() : geo.clone();
    for (const k of Object.keys(g.attributes)) if (k !== 'position' && k !== 'normal' && k !== 'color') g.deleteAttribute(k);
    g.clearGroups();
    g.applyMatrix4(m);
    (kind === 'glow' ? this.glow : kind === 'metal' ? this.metal : kind === 'wood' ? this.wood : this.lit).push(g);
    return this;
  }
  build(litMat, glowMat = MAT.glow, metalMat = MAT.metal, woodMat = litMat) {
    if (this.lit.length) {
      const m = merged(this.lit, litMat, true, true); // 角色也接收阴影（自身与队友的影子会落在身上）
      m.matrixAutoUpdate = false;
      this.group.add(m);
    }
    if (this.metal.length) {
      const m = merged(this.metal, metalMat, true, true);
      m.matrixAutoUpdate = false;
      this.group.add(m);
    }
    if (this.wood.length) {
      const m = merged(this.wood, woodMat, true, true);
      m.matrixAutoUpdate = false;
      this.group.add(m);
    }
    if (this.glow.length) {
      const m = merged(this.glow, glowMat, false, false);
      m.matrixAutoUpdate = false;
      this.group.add(m);
    }
    this.lit = this.glow = this.metal = this.wood = null;
  }
}
