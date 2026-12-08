// 海盗船长的终极技能「定点炮击」：标点 → 2 秒后舰炮开火 → 炮弹 1 秒落地 → 以落点为中心的大范围爆炸（越靠近中心伤害越高）。
// 玩家先进入俯瞰模式（见 player.js 的 updateOverview），用鼠标移动光标、左键标点；这里负责地面光圈与光幕、炮弹与落地结算。
import * as THREE from 'three';
import { raycast } from './physics.js';
import { rand, clamp, TAU } from './util.js';
import { wrapMaterial } from './gi.js';
import { FLAME_U, FLAME_ROOT, FLAME_LEN as FLAME_L0, FLAME_HALO_LEN, FLAME_CORE_LEN, flameMat, flameCoreGeo, flameOuterGeo, flameHaloGeo } from './flame.js';

/** 技能数值（想调手感只改这一处） */
export const BARRAGE = {
  R: 9.1, // 爆炸半径（米）；地面光圈先按这个半径放出，再收向爆心
  DMG: 130, // 爆心伤害；按到爆心的距离线性衰减，边缘剩 40%
  DELAY: 2, // 标点后多久开火（秒）
  FALL: 1, // 炮弹从出现到落地（秒）
  KNOCK: 9, UP: 7, // 击退：水平 / 向上的初速度（米/秒），同样随距离衰减
};
/** 同时存在的炮击上限（两队各两个船长、每次 3 秒，6 个足够）；超过时顶掉最早的一个 */
const MAX_CALLS = 6;
/** 一次炮击：1 发主炮弹（结算伤害）+ 几发只管画面的副炮弹，落点散布在爆心周围 */
const SMALL = 4, SMALL_R = 3.2;
/** 炮弹出现时比落点高多少、水平偏出多少（米）：从地图外斜着打进来，俯瞰时能看见一条划过来的弹道 */
const SHELL_H = 70, SHELL_OUT = 24;
const MARK_HEX = 0xff3a2a, AIM_HEX = 0xff4a3a; // 瞄准光标、地面光圈与光幕都是红色
/** 光幕高度（米）：比人物高出一截，贴地看是一圈往上冒的光 */
const WALL_H = 5.5;
/** 尾焰火舌：根部半径与长度（米，主炮弹；副炮弹随弹丸一起按 0.6 缩放），长度还会随热量伸缩。外形见 flame.js（越往后越宽、末端收成圆头） */
const FLAME_R = 0.5, FLAME_LEN = 7;
/** 光圈收拢后剩下的半径（占爆炸半径的比例）与地面光圈网格的最小尺寸（米）：最后收成一根细光柱，脚下留一团光 */
const K_MIN = 0.035, GROUND_MIN = 2.4;
/** 地面光圈网格比爆炸半径大一圈：亮线外沿 = 爆炸半径，外侧还要留一圈柔光（瞄准光标的荧光） */
const EDGE = 1.16;

const _v = new THREE.Vector3(), _up = new THREE.Vector3(0, 1, 0);

const RVS = `varying vec2 vP;
void main(){ vP = (uv * 2.0 - 1.0) * ${EDGE.toFixed(2)}; gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0); }`;
// 瞄准光标（标点前）：红色外圈 = 爆炸范围；圈中心像被一盏灯照亮（越靠近中心越亮 = 伤害越高）。
// 外圈是一根「霓虹灯管」：正中一条偏亮的芯，两侧是饱和的红，紧贴着再压两道深色描边（亮地面、红砖上也看得清），描边外面罩一圈柔光（很亮，铺到约 1 米开外）。
// 输出是预乘 alpha：柔光与中心的灯光叠加在地面上（像光），描边压暗，亮线不透明
const AFS = `
uniform vec3 uColor; uniform float uAlpha; varying vec2 vP;
void main(){
  float r = length(vP);
  if (r > ${EDGE.toFixed(2)}) discard;
  float w = fwidth(r) * 1.25 + 1e-4;
  float d = abs(r - 1.0);
  float line = 1.0 - smoothstep(0.019 - w, 0.019 + w, d); // 亮线
  float hot = 1.0 - smoothstep(0.001, 0.006 + w, d); // 芯：亮线正中更亮的一条
  float band = (1.0 - smoothstep(0.027, 0.041 + w, d)) * (1.0 - line); // 深色描边：紧贴亮线两侧
  float glow = exp(-d * 15.0) * (1.0 - smoothstep(1.03, ${EDGE.toFixed(2)}, r)) * (1.0 - band) * (1.0 - line); // 柔光：贴着描边向两侧衰减（铺得比之前远），到网格边缘淡出
  float c = max(0.0, 1.0 - r);
  float fill = r < 1.0 ? 0.05 + 0.22 * pow(c, 1.6) : 0.0; // 圈内一层红
  float spot = (1.0 - smoothstep(0.0, 1.0, r)) * (0.65 + 0.35 * exp(-r * r * 12.0)); // 圈中心的灯光：中间一片亮，往圈边平滑地暗下去
  float a = min(1.0, max(max(line, fill), max(band * 0.5, glow * 0.5))) * uAlpha;
  if (a < 0.004 && glow < 0.01) discard;
  vec3 cLine = linearToOutputTexel(vec4(mix(uColor, vec3(1.0, 0.40, 0.28), hot * 0.7), 1.0)).rgb;
  vec3 cSpot = linearToOutputTexel(vec4(vec3(1.0, 0.62, 0.46), 1.0)).rgb;
  gl_FragColor = vec4((cLine * (line * 1.25 + fill + glow * 1.0) + cSpot * spot * 0.62) * uAlpha, a);
}`;
// 标点后的地面光圈：半径 uRing（1 = 爆炸半径），一条亮线 + 内外两侧的柔光；光圈收向爆心时中心亮起一团光（uCore）
const RFS = `
uniform vec3 uColor; uniform float uAlpha; uniform float uRing; uniform float uCore; varying vec2 vP;
void main(){
  float r = length(vP);
  float w = fwidth(r) * 1.25 + 1e-4;
  float line = smoothstep(uRing - 0.032 - w, uRing - 0.032, r) * (1.0 - smoothstep(uRing - w, uRing, r));
  // 圈内的柔光（光从地面冒出来的那一圈）与圈外一点点
  float d = (r - (uRing - 0.016)) / 0.09, e = (r - uRing) / 0.035;
  float glow = r < uRing - 0.016 ? exp(-d * d) * 0.6 : exp(-e * e) * 0.55;
  float c = r / max(uRing, 0.3);
  // 亮线内侧一圈深色描边（和瞄准光标一样）：红砖地面上也看得清；描边处柔光让开
  float band = smoothstep(uRing - 0.062 - w, uRing - 0.062, r) * (1.0 - smoothstep(uRing - 0.032 - w, uRing - 0.032, r));
  float lit = max(line, max(glow, uCore * exp(-c * c * 1.2)) * (1.0 - band)) * uAlpha; // 亮的部分：亮线 + 柔光
  float under = band * 0.5 * uAlpha; // 描边
  float a = clamp(max(lit, under), 0.0, 1.0);
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor * 1.3 * (lit / max(lit + under, 1e-4)), a); // 颜色略微提亮：看起来像光，而不是一层红漆
  #include <colorspace_fragment>
}`;
// 光幕：贴着爆炸范围的圆周一圈、从地面往上冒的红光，贴着地面最亮、往上渐变到消失。uT = 标点后经过的秒数，uRise = 刚出现时从地面升起的进度
/** 周期值噪声（光幕用） */
const VN_GLSL = `
// 周期值噪声：沿圆周方向首尾相接（per = 圆周上的格数），接缝处不会断开
float h21(vec2 p) { p = fract(p * vec2(123.34, 456.21)); p += dot(p, p + 45.32); return fract(p.x * p.y); }
float vn(vec2 p, float per) {
  vec2 i = floor(p), f = fract(p); f = f * f * (3.0 - 2.0 * f);
  float x0 = mod(i.x, per), x1 = mod(i.x + 1.0, per);
  return mix(mix(h21(vec2(x0, i.y)), h21(vec2(x1, i.y)), f.x), mix(h21(vec2(x0, i.y + 1.0)), h21(vec2(x1, i.y + 1.0)), f.x), f.y);
}`;
const WVS = `varying vec2 vUV; varying vec3 vN; varying vec3 vV;
void main(){
  vUV = vec2(uv.x, position.y + 0.5); // x：绕圆周一圈；y：0 = 地面，1 = 顶
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vN = normalize(mat3(modelMatrix) * normal);
  vV = cameraPosition - wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}`;
const WFS = `
uniform vec3 uColor; uniform float uAlpha; uniform float uT; uniform float uRise; varying vec2 vUV; varying vec3 vN; varying vec3 vV;
${VN_GLSL}
void main(){
  float h = vUV.y / max(uRise, 0.001); // 光幕刚出现时从地面升起来
  if (h > 1.0) discard;
  // 往上流动的光丝：两层，都是竖向拉长的条纹（粗的慢、细的快）
  float s1 = vn(vec2(vUV.x * 64.0, vUV.y * 1.2 - uT * 0.6), 64.0);
  float s2 = vn(vec2(vUV.x * 140.0 + 17.0, vUV.y * 2.5 - uT * 2.5), 140.0);
  float streak = smoothstep(0.25, 0.75, s1 * 0.6 + s2 * 0.4);
  streak = mix(0.75, streak, 1.0 - smoothstep(0.35, 1.0, fwidth(vUV.x) * 64.0)); // 光圈收成一根光柱时条纹细到看不见了，就不画了（免得闪）
  float fade = pow(1.0 - h, 1.2); // 越高越淡，到顶完全消失
  float foot = 1.0 - smoothstep(0.0, 0.16, h); // 贴着地面的那一截最亮
  // 侧着看过去的地方更亮（光幕的厚度）
  float ndv = abs(dot(normalize(vN), normalize(vV)));
  float a = clamp((fade * (0.3 + 0.75 * streak) + foot * 0.45) * mix(1.0, 0.72, ndv) * uAlpha, 0.0, 1.0);
  if (a < 0.004) discard;
  gl_FragColor = vec4(uColor * 1.35, a);
  #include <colorspace_fragment>
}`;
/** 贴在地面上的光圈（半径 1，缩放到爆炸半径）。深度测试由 update 按视角开关：俯瞰时不测（隔着屋顶、树冠也看得见） */
function disc(geo, hex, frag, more = {}) {
  const m = new THREE.Mesh(geo, new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(hex) }, uAlpha: { value: 1 }, ...more },
    vertexShader: RVS, fragmentShader: frag,
    transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide, toneMapped: false,
  }));
  m.visible = false; m.renderOrder = 30; m.userData.noAO = true;
  return m;
}
/** 贴着地面圆周的光幕（半径 1、高 1 的开口圆柱，缩放到爆炸半径 × 光幕高度） */
function wall(geo, hex) {
  const m = new THREE.Mesh(geo, new THREE.ShaderMaterial({
    uniforms: { uColor: { value: new THREE.Color(hex) }, uAlpha: { value: 1 }, uT: { value: 0 }, uRise: { value: 1 } },
    vertexShader: WVS, fragmentShader: WFS,
    transparent: true, depthWrite: false, depthTest: false, side: THREE.DoubleSide, toneMapped: false,
  }));
  m.visible = false; m.renderOrder = 29; m.userData.noAO = true;
  return m;
}

/** 尾焰火舌：挂在弹丸身后的一组火舌（柔光 + 外焰 + 焰心三层，弹丸隐藏时一起隐藏）：根部藏在弹丸里，往后越飘越宽、末端收成圆头，白热焰心贯穿前半段 */
function flame() {
  const g = new THREE.Group();
  const layer = (geo, kind, len, c0, c1, c2) => {
    const m = new THREE.Mesh(geo, flameMat(kind, len, 0, c0, c1, c2, FLAME_L0));
    m.renderOrder = 28; m.userData.noAO = true;
    g.add(m);
  };
  layer(flameHaloGeo(), 2, FLAME_HALO_LEN, 0xff8a2a, 0xff5a14, 0xc82a08); // 柔光：外面一大圈橘色光晕
  layer(flameOuterGeo(), 1, FLAME_L0, 0xffc860, 0xff7a14, 0xe0340c); // 外焰：半透明火舌，越往后越宽
  layer(flameCoreGeo(), 0, FLAME_CORE_LEN, 0xffffff, 0xffe890, 0xffa030); // 焰心：白热 → 亮黄 → 橙（最后加，画在最上面）
  return g;
}

/** 铸铁弹丸：乌黑；摩擦生热时迎风面从暗红烧到白热。uHeat = 热量（0~1），uHeatDir = 飞行方向（世界坐标）。每发炮弹一份材质，各自记自己的热量 */
function shellMat() {
  const m = new THREE.MeshStandardMaterial({ color: 0x15151a, roughness: 0.55, metalness: 0.4 });
  const heat = { uHeat: { value: 0 }, uHeatDir: { value: new THREE.Vector3(0, -1, 0) } };
  m.userData.heat = heat;
  m.onBeforeCompile = (sh) => {
    sh.uniforms.uHeat = heat.uHeat; sh.uniforms.uHeatDir = heat.uHeatDir;
    sh.fragmentShader = 'uniform float uHeat; uniform vec3 uHeatDir;\n' + sh.fragmentShader.replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
      {
        float hd = dot(normal, normalize((viewMatrix * vec4(uHeatDir, 0.0)).xyz)) * 0.5 + 0.5; // 1 = 迎风面，0 = 背面
        float ht = uHeat * (0.14 + 0.86 * hd * hd);
        totalEmissiveRadiance = mix(vec3(0.8, 0.06, 0.0), vec3(1.0, 0.82, 0.42), smoothstep(0.3, 1.0, ht)) * ht * 3.4;
      }`);
  };
  return wrapMaterial(m);
}

export class BarrageSystem {
  constructor(game) {
    this.game = game; this.list = [];
    // 瞄准光标（玩家俯瞰时跟着鼠标）与已标定的落点标记（地面光圈 + 光幕）；炮弹也一样先隐藏着挂在场景里，着色器在加载阶段就编译好（见 game.warmup）
    const discGeo = new THREE.PlaneGeometry(2, 2).rotateX(-Math.PI / 2);
    this.reticle = disc(discGeo, AIM_HEX, AFS);
    this.reticle.material.premultipliedAlpha = true; // 预乘 alpha：柔光与中心的灯光叠加在地面上（像光），描边压暗，亮线不透明
    this.reticle.scale.set(BARRAGE.R * EDGE, 1, BARRAGE.R * EDGE);
    game.scene.add(this.reticle);
    this.markers = []; this.walls = [];
    const wallGeo = new THREE.CylinderGeometry(1, 1, 1, 72, 1, true);
    for (let i = 0; i < MAX_CALLS; i++) {
      const m = disc(discGeo, MARK_HEX, RFS, { uRing: { value: 1 }, uCore: { value: 0 } });
      m.scale.set(BARRAGE.R * EDGE, 1, BARRAGE.R * EDGE);
      game.scene.add(m);
      this.markers.push(m);
      const wl = wall(wallGeo, MARK_HEX); // 光幕和地面光圈成对使用（同一个下标）
      wl.scale.set(BARRAGE.R, WALL_H, BARRAGE.R);
      game.scene.add(wl);
      this.walls.push(wl);
    }
    const shellGeo = new THREE.SphereGeometry(0.6, 16, 12);
    this.shells = []; this.flames = [];
    for (let i = 0; i < MAX_CALLS * (1 + SMALL); i++) {
      const m = new THREE.Mesh(shellGeo, shellMat()); // 每发一份材质（共用同一个着色器程序）：各自记自己的热量
      m.visible = false; m.userData.noAO = true;
      const fl = flame(); m.add(fl); this.flames.push(fl); // 尾焰挂在弹丸下面
      game.scene.add(m);
      this.shells.push(m);
    }
  }

  /** 玩家俯瞰时的瞄准光标：跟着鼠标落在 (x, y, z) 上；传 null 隐藏 */
  aim(x, y, z) {
    const m = this.reticle;
    if (x === null || x === undefined) { if (m.visible) m.visible = false; return; }
    m.position.set(x, y + 0.06, z);
    if (!m.visible) m.visible = true;
  }

  /** (x, z) 处最高的表面高度（屋顶、地面） */
  topAt(x, z, team) {
    const h = raycast(this.game.world.cols, x, 80, z, 0, -1, 0, 80, 0, team);
    return h ? 80 - h.t : 0;
  }

  /** 标定一次炮击：DELAY 秒后开火，炮弹 FALL 秒落地。返回这次炮击（done 表示已落地） */
  mark(owner, x, y, z) {
    if (this.list.length >= MAX_CALLS) this.drop(this.list.shift());
    let i = this.markers.findIndex((m) => !m.visible);
    if (i < 0) { this.drop(this.list.shift()); i = this.markers.findIndex((m) => !m.visible); }
    const marker = this.markers[i], wall = this.walls[i], R = BARRAGE.R;
    marker.position.set(x, y + 0.06, z); marker.visible = true;
    marker.scale.set(R * EDGE, 1, R * EDGE);
    marker.material.uniforms.uAlpha.value = 0; marker.material.uniforms.uRing.value = 1; marker.material.uniforms.uCore.value = 0;
    wall.position.set(x, y + WALL_H / 2, z); wall.visible = true;
    wall.scale.set(R, WALL_H, R);
    wall.material.uniforms.uAlpha.value = 0; wall.material.uniforms.uT.value = 0; wall.material.uniforms.uRise.value = 0;
    const b = { owner, team: owner.team, x, y, z, t: 0, t0: -1, done: false, kills: 0, marker, wall, shells: [] }; // kills：这一发炸倒了几个敌人（落地时结算）
    this.list.push(b);
    const net = this.game.net;
    if (net && net.role === 'host') net.emit(['b', owner.id, x, y, z]); // 联机：告诉客人这次炮击（发起者自己那边已经标过了）
    this.game.audio.play('barrage_mark', _v.set(x, y + 1, z)); // 「嘀嘀」：坐标已锁定（对手听得见自己被瞄准了）
    return b;
  }

  /** 收回一次炮击占用的光圈、光幕与炮弹（落地后、或被新的炮击顶掉时） */
  drop(b) {
    b.done = true;
    b.marker.visible = false; b.wall.visible = false;
    for (const s of b.shells) s.mesh.visible = false;
    b.shells.length = 0;
  }

  clear() {
    for (const b of this.list) this.drop(b);
    this.list.length = 0;
    this.aim(null);
  }

  /** 开火：主炮弹落在爆心，副炮弹散布在周围；全部从落点斜上方出现，FALL 秒后落地 */
  summon(b) {
    const g = this.game, az = rand(TAU);
    b.t0 = b.t;
    const add = (main, tx, tz, a, out) => {
      const mesh = this.shells.find((m) => !m.visible);
      const s = {
        main, mesh, big: main ? 1 : 0.6, acc: 0, px: 0, py: 0, pz: 0, heat: mesh.material.userData.heat,
        flame: this.flames[this.shells.indexOf(mesh)], seed: rand(10),
        to: new THREE.Vector3(tx, main ? b.y : this.topAt(tx, tz, b.team), tz),
        from: new THREE.Vector3(tx + Math.cos(a) * out, b.y + SHELL_H, tz + Math.sin(a) * out),
      };
      s.heat.uHeat.value = 0; s.heat.uHeatDir.value.copy(s.to).sub(s.from).normalize();
      // 尾焰顺着弹道指向弹丸身后（弹道是直线，方向全程不变）：火舌从根部往 -y 喷出，+y 轴 = 飞行方向
      const back = _v.copy(s.heat.uHeatDir.value).negate();
      s.flame.position.copy(back).multiplyScalar(0.2); s.flame.quaternion.setFromUnitVectors(_up, s.heat.uHeatDir.value);
      for (const f of s.flame.children) f.material.uniforms.uSeed.value = s.seed; // 每发火舌的晃动相位各不相同
      mesh.scale.setScalar(s.big); mesh.position.copy(s.from); mesh.visible = true;
      s.px = s.from.x; s.py = s.from.y; s.pz = s.from.z;
      // 出膛的一团硝烟和火光
      for (let i = 0; i < 6; i++) g.fx.p({ add: false, x: s.from.x + rand(-0.5, 0.5) * s.big, y: s.from.y + rand(-0.5, 0.5) * s.big, z: s.from.z + rand(-0.5, 0.5) * s.big, vx: rand(-2.5, 2.5), vy: rand(-2.5, 2.5), vz: rand(-2.5, 2.5),
        life: rand(0.9, 1.4), s0: 0.8 * s.big, s1: 2.4 * s.big, c0: [0.82, 0.8, 0.76, 0.6], c1: [0.62, 0.62, 0.62, 0], drag: 1.6 });
      g.fx.p({ add: true, x: s.from.x, y: s.from.y, z: s.from.z, life: 0.1, s0: 2.2 * s.big, s1: 0.8 * s.big, c0: [1, 0.86, 0.55, 0.9], c1: [1, 0.5, 0.15, 0] });
      b.shells.push(s);
    };
    add(true, b.x, b.z, az, SHELL_OUT);
    for (let i = 0; i < SMALL; i++) {
      const a = rand(TAU), r = BARRAGE.R * rand(0.3, 0.8);
      add(false, b.x + Math.cos(a) * r, b.z + Math.sin(a) * r, az + rand(-0.8, 0.8), SHELL_OUT * rand(0.7, 1.2));
    }
    // 远处的舰炮开火声 + 炮弹下落的呼啸（1 秒，落地时正好到最低点）
    if (b.owner && b.owner.isPlayer) { g.audio.play('ult_broadside'); g.announce('定点炮击！'); }
    else g.audio.play('ult_broadside', _v.set(b.x, b.y + 20, b.z));
    g.audio.play('barrage_whistle', _v.set(b.x, b.y + 1, b.z));
  }

  /** 落地：主炮弹结算伤害（范围大、越靠近中心越高、不受掩体遮挡），副炮弹只炸出画面 */
  impact(b) {
    const g = this.game;
    for (const s of b.shells) {
      if (s.main) {
        const k0 = b.owner.kills || 0;
        g.explode(s.to, BARRAGE.R, BARRAGE.DMG, b.team, b.owner, { knock: BARRAGE.KNOCK, up: BARRAGE.UP, hex: 0xffa030, sfx: 'boom', noLos: true });
        b.kills = (b.owner.kills || 0) - k0; // 这一发炸倒了几个敌人：玩家在俯瞰里多停留一会儿看战果（见 player.js 的 updateOverview）
      }
      else { g.fx.explosion(s.to, SMALL_R, 0xffb040); g.audio.play('boomlet', s.to); }
    }
    if (b.owner && b.owner.isPlayer && g.player.ov) g.fx.shake(0.5); // 俯瞰时镜头离得远，爆炸自带的震动算出来是 0，这里补一点
  }

  update(dt) {
    const g = this.game, fx = g.fx, R = BARRAGE.R;
    FLAME_U.value = g.time;
    if (this.reticle.visible) this.reticle.material.uniforms.uAlpha.value = 0.86 + 0.14 * Math.sin(g.time * 7);
    // 玩家在俯瞰时标记不做深度测试（隔着屋顶、树冠也看得见）；第三人称下贴在地上，会被人和树挡住
    const flat = !(g.player && g.player.ov);
    for (const m of this.markers) m.material.depthTest = flat;
    for (const m of this.walls) m.material.depthTest = flat;
    for (let i = this.list.length - 1; i >= 0; i--) {
      const b = this.list[i], u = b.marker.material.uniforms, w = b.wall.material.uniforms;
      b.t += dt;
      // 光圈在倒计时的 2 秒里从爆炸半径收向爆心：先慢后快，最后收成一根光柱；开火后光柱留在爆心急闪
      const ks = b.t0 < 0 ? Math.max(K_MIN, Math.pow(1 - Math.min(1, b.t / BARRAGE.DELAY), 1.4)) : K_MIN;
      const gs = Math.max(R * EDGE * ks, GROUND_MIN);
      b.marker.scale.set(gs, 1, gs);
      b.wall.scale.set(R * ks, WALL_H * (1 + 0.5 * (1 - ks)), R * ks);
      b.wall.position.y = b.y + b.wall.scale.y / 2;
      u.uRing.value = R * ks * EDGE / gs; u.uCore.value = 1 - ks;
      if (b.t0 < 0) {
        // 倒计时：光圈淡入、光幕从地面升起；越收越急，脉动也跟着加快
        const al = Math.min(1, b.t / 0.15) * (0.82 + 0.18 * Math.sin(b.t * 16 + b.t * b.t * 6));
        u.uAlpha.value = al; w.uAlpha.value = al; w.uT.value = b.t; w.uRise.value = Math.min(1, b.t / 0.4);
        if (b.t >= BARRAGE.DELAY) this.summon(b);
        continue;
      }
      // 炮弹下落：水平匀速、竖直方向越落越快；摩擦生热：出膛时还是冷的铸铁，越落越烫（迎风面烧红、身后拖出火舌）
      const k = clamp((b.t - b.t0) / BARRAGE.FALL, 0, 1), kh = 1 - k, kv = 1 - (0.3 * k + 0.7 * k * k);
      const heat = 1 - (1 - k) * (1 - k);
      const al = 0.7 + 0.3 * Math.sin(b.t * 44); // 炮弹在飞：光柱急闪
      u.uAlpha.value = al; w.uAlpha.value = al; w.uT.value = b.t; w.uRise.value = 1;
      for (const s of b.shells) {
        const x = s.to.x + (s.from.x - s.to.x) * kh, y = s.to.y + (s.from.y - s.to.y) * kv, z = s.to.z + (s.from.z - s.to.z) * kh;
        s.mesh.position.set(x, y, z);
        s.heat.uHeat.value = heat;
        // 尾焰：热量越大火舌越长；条纹顺着气流往后窜
        const fw = FLAME_R / FLAME_ROOT;
        s.flame.scale.set(fw, FLAME_LEN * (0.3 + 0.7 * heat) / FLAME_L0, fw);
        // 硝烟：从火舌末端开始一路黑烟（夹着几团灰的），越往后越粗、越淡。烟从火舌末端才布——烟先画、火舌后画，
        // 布在火舌下面的烟会被火舌盖住、还会被柔光染成一片红，黑烟就断了
        const hd = s.heat.uHeatDir.value, seg = Math.hypot(x - s.px, y - s.py, z - s.pz), back = (0.2 + FLAME_LEN * (0.3 + 0.7 * heat) * 1.1) * s.big; // 火舌末端在弹丸身后多远（米）
        s.acc += dt * (s.main ? 200 : 130);
        while (s.acc >= 1) {
          s.acc -= 1;
          const f = Math.random() * 0.85, px = x - hd.x * (back + f * seg), py = y - hd.y * (back + f * seg), pz = z - hd.z * (back + f * seg), big = s.big, born = 0.6 + 0.4 * big; // born：刚冒出来那一团的大小系数——火舌末端是一颗圆头，烟要够大够密才接得上，是一条黑烟而不是一串黑点
          if (Math.random() < 0.75) fx.p({ add: false, x: px + rand(-0.25, 0.25) * big, y: py + rand(-0.25, 0.25) * big, z: pz + rand(-0.25, 0.25) * big, vx: rand(-0.7, 0.7), vy: rand(-0.3, 0.9), vz: rand(-0.7, 0.7),
            life: rand(0.8, 1.3), s0: rand(0.9, 1.3) * born, s1: rand(2.8, 4.0) * big, c0: [0.1, 0.1, 0.1, 0.85], c1: [0.22, 0.22, 0.22, 0], drag: 1.4 });
          else fx.p({ add: false, x: px + rand(-0.25, 0.25) * big, y: py + rand(-0.25, 0.25) * big, z: pz + rand(-0.25, 0.25) * big, vx: rand(-0.5, 0.5), vy: rand(-0.2, 0.7), vz: rand(-0.5, 0.5),
            life: rand(0.7, 1.1), s0: rand(0.9, 1.3) * born, s1: rand(2.6, 3.6) * big, c0: [0.3, 0.3, 0.3, 0.75], c1: [0.4, 0.4, 0.4, 0], drag: 1.4 });
        }
        s.px = x; s.py = y; s.pz = z;
        // 迸出的火星
        if (Math.random() < dt * (s.main ? 14 : 6)) fx.s({ x, y, z, vx: rand(-3.5, 3.5), vy: rand(-3.5, 3.5), vz: rand(-3.5, 3.5), life: rand(0.3, 0.6), s0: rand(0.08, 0.14), s1: 0.02, c0: [1, 0.8, 0.45, 1], c1: [1, 0.3, 0.05, 0], grav: 9, drag: 0.6 });
      }
      if (k >= 1) { this.impact(b); this.drop(b); this.list.splice(i, 1); }
    }
  }
}
