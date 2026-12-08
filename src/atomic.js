// 哥斯拉式「原子吐息」特效：只依赖 three.js，不依赖游戏本体。
// 组成：
//   · 光束本体：一个代理圆柱 + 解析着色器（由视线到光束轴线的最近距离决定亮度），
//     叠出白热核心、蓝色管状等离子鞘、螺旋能量丝、宽幅蓝色辉光，以及嘴部与命中点的光球；
//   · 火花粒子（沿速度方向拉长的加色条）与蒸汽 / 烟团粒子；
//   · 嘴部与命中点两盏点光源（给用标准材质的环境照亮用）。
// 用法：
//   const fx = new AtomicBreath({ radius: 2.5 });   // 另有 charge / speed / proxy / glow / lights / surface 等选项，见构造函数
//   scene.add(fx.group);
//   fx.setOrigin(mouth); fx.setDirection(dir); fx.setLength(360);
//   fx.fire();               // 蓄力 → 喷射
//   fx.update(dt, camera);   // 每帧
//   fx.stop();               // 收束
// 环境（海面、云、雾）要跟着发光时，把 fx.uniforms 传给环境着色器并在着色器里包含 BEAM_GLSL。
// 颜色按 HDR 线性输出：渲染器建议用 NeutralToneMapping（ACES 会把高亮的蓝洗成灰白），泛光偏蓝。
import * as THREE from "three";

// ---------- GLSL 公共片段 ----------
export const NOISE_GLSL = `
// 三维 simplex 噪声（Ian McEwan / Ashima Arts，MIT）
vec3 mod289(vec3 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 mod289(vec4 x) { return x - floor(x * (1.0 / 289.0)) * 289.0; }
vec4 permute(vec4 x) { return mod289(((x * 34.0) + 1.0) * x); }
vec4 taylorInvSqrt(vec4 r) { return 1.79284291400159 - 0.85373472095314 * r; }
float snoise(vec3 v) {
  const vec2 C = vec2(1.0 / 6.0, 1.0 / 3.0);
  const vec4 D = vec4(0.0, 0.5, 1.0, 2.0);
  vec3 i = floor(v + dot(v, C.yyy));
  vec3 x0 = v - i + dot(i, C.xxx);
  vec3 g = step(x0.yzx, x0.xyz);
  vec3 l = 1.0 - g;
  vec3 i1 = min(g.xyz, l.zxy);
  vec3 i2 = max(g.xyz, l.zxy);
  vec3 x1 = x0 - i1 + C.xxx;
  vec3 x2 = x0 - i2 + C.yyy;
  vec3 x3 = x0 - D.yyy;
  i = mod289(i);
  vec4 p = permute(permute(permute(i.z + vec4(0.0, i1.z, i2.z, 1.0)) + i.y + vec4(0.0, i1.y, i2.y, 1.0)) + i.x + vec4(0.0, i1.x, i2.x, 1.0));
  float n_ = 0.142857142857;
  vec3 ns = n_ * D.wyz - D.xzx;
  vec4 j = p - 49.0 * floor(p * ns.z * ns.z);
  vec4 x_ = floor(j * ns.z);
  vec4 y_ = floor(j - 7.0 * x_);
  vec4 x = x_ * ns.x + ns.yyyy;
  vec4 y = y_ * ns.x + ns.yyyy;
  vec4 h = 1.0 - abs(x) - abs(y);
  vec4 b0 = vec4(x.xy, y.xy);
  vec4 b1 = vec4(x.zw, y.zw);
  vec4 s0 = floor(b0) * 2.0 + 1.0;
  vec4 s1 = floor(b1) * 2.0 + 1.0;
  vec4 sh = -step(h, vec4(0.0));
  vec4 a0 = b0.xzyw + s0.xzyw * sh.xxyy;
  vec4 a1 = b1.xzyw + s1.xzyw * sh.zzww;
  vec3 p0 = vec3(a0.xy, h.x);
  vec3 p1 = vec3(a0.zw, h.y);
  vec3 p2 = vec3(a1.xy, h.z);
  vec3 p3 = vec3(a1.zw, h.w);
  vec4 norm = taylorInvSqrt(vec4(dot(p0, p0), dot(p1, p1), dot(p2, p2), dot(p3, p3)));
  p0 *= norm.x;
  p1 *= norm.y;
  p2 *= norm.z;
  p3 *= norm.w;
  vec4 m = max(0.6 - vec4(dot(x0, x0), dot(x1, x1), dot(x2, x2), dot(x3, x3)), 0.0);
  m = m * m;
  return 42.0 * dot(m * m, vec4(dot(p0, x0), dot(p1, x1), dot(p2, x2), dot(p3, x3)));
}
`;

// 光束的几何与亮度：环境着色器（海面反射、云层受光）也包含这一段
export const BEAM_GLSL = `
uniform vec3 uO;          // 起点（嘴）
uniform vec3 uD;          // 单位方向
uniform vec3 uE1;         // 垂直于光束的两个基向量
uniform vec3 uE2;
uniform float uTail;      // 光束当前起点（沿轴距离）
uniform float uHead;      // 光束当前终点
uniform float uLen;       // 起点到命中点的距离
uniform float uPow;       // 光束强度
uniform float uMouth;     // 嘴部光球强度
uniform float uImpact;    // 命中点光球强度
uniform float uImpactAge; // 命中已持续的时间（未命中为 -1）
uniform float uR;         // 核心半径
uniform float uCharge;    // 蓄力进度 0..1
uniform float uGlow;      // 外层辉光的强度（镜头贴近光束时调低，免得整屏蓝雾）
uniform float uTime;
// 视线 ro + t·rd 与光束轴线：x 最近距离，y 最近点沿轴坐标，z 最近点在视线上的参数
vec3 beamRay(vec3 ro, vec3 rd) {
  vec3 w0 = ro - uO;
  float a = dot(rd, uD), b = dot(w0, rd), c = dot(w0, uD);
  float k = max(1.0 - a * a, 1e-4);
  float s = (c - a * b) / k;
  float t = (a * c - b) / k;
  float d = abs(dot(w0, cross(rd, uD))) / sqrt(k);
  return vec3(d, s, t);
}
float beamMask(float s) {
  float w = 2.5 * uR;
  return smoothstep(uTail - w, uTail + w, s) * (1.0 - smoothstep(uHead - w, uHead + w, s));
}
// 点到光束线段的最近距离
float beamSegDist(vec3 p) {
  float s = clamp(dot(p - uO, uD), 0.0, uLen);
  return length(p - (uO + uD * s));
}
// 简化版光束亮度（不带噪声）：给海面反射、云层受光这类环境着色器用
vec3 beamGlow(vec3 ro, vec3 rd) {
  vec3 br = beamRay(ro, rd);
  if (br.z < 0.0) return vec3(0.0);
  float r = br.x / (uR * (1.0 + 0.35 * clamp(br.y / uLen, 0.0, 1.0)));
  float m = beamMask(br.y) * uPow;
  float core = exp(-r * r * 1.6) * 6.0;
  float sheath = exp(-r * r * 0.11) * 1.5;
  float glow = 0.3 * uGlow / (1.0 + r * r * 0.05);
  return (vec3(0.85, 0.95, 1.0) * core + vec3(0.12, 0.45, 1.0) * sheath + vec3(0.03, 0.16, 0.9) * glow) * m;
}
`;

// ---------- 光束 ----------
const BEAM_VERT = `
varying vec3 vWorld;
void main() {
  vec4 wp = modelMatrix * vec4(position, 1.0);
  vWorld = wp.xyz;
  gl_Position = projectionMatrix * viewMatrix * wp;
}
`;

const BEAM_FRAG = `
varying vec3 vWorld;
uniform mat4 projectionMatrix;   // three 只在顶点着色器的前缀里声明它，片元里要自己声明（同一个程序级 uniform，渲染器照样赋值）
uniform float uProxy;     // 代理圆柱的半径
uniform float uInside;    // 镜头在代理圆柱里面（1）还是外面（0）
uniform sampler2D uDepthTex;   // 场景里不透明物体的深度（game.js 在光束可见时预渲染）；没有时 uDepthOn = 0，退回解析深度
uniform vec2 uInvRes;           // 深度贴图尺寸的倒数（与主画面缓冲同尺寸）
uniform vec2 uNearFar;          // 相机 near / far
uniform float uDepthOn;
// 视线被场景挡住的软系数：t0 = 光晕中心在视线上的位置，ts = 场景表面在视线上的位置，b = 旧解析深度往镜头方向让出的量
// 窄成分：在旧硬切位置（ts = t0 - b）两侧各留 b 的平滑过渡
float cut(float t0, float ts, float b) {
  return smoothstep(-2.0 * b, 0.0, ts - max(t0, 0.0));
}
// 宽辉光 / 光球：光晕沿视线按洛伦兹分布（半宽 1/q）积分，取 ts 之前那部分占「旧硬切位置到中心」的比例。
// ts >= t0 - b 时正好是 1（旧代码看得见的部分原样保留），再往前平滑淡出，没有硬边
float soft(float t0, float ts, float q, float b) {
  if (t0 <= b) return 1.0;
  return clamp((atan((ts - t0) * q) + atan(t0 * q)) / (atan(t0 * q) - atan(b * q)), 0.0, 1.0);
}
void main() {
  // 代理圆柱两面都画：镜头在里面只留内壁，在外面只留外壁（见 _face）
  if (uInside > 0.5 ? gl_FrontFacing : !gl_FrontFacing) discard;
  vec3 rd = normalize(vWorld - cameraPosition);
  vec3 br = beamRay(cameraPosition, rd);
  // 镜头贴近光束时，背向轴线的视线最近点落在镜头身后：平滑过渡到「镜头自己到轴线的距离」，
  // 否则辉光会在一条分界线上被硬截断
  vec3 w0 = cameraPosition - uO;
  float sc = dot(w0, uD);
  float wt = smoothstep(0.0, 3.0 * uR, br.z);
  float d = mix(length(w0 - uD * sc), br.x, wt);
  float s = mix(sc, br.y, wt);
  float R = uR * (1.0 + 0.35 * clamp(s / uLen, 0.0, 1.0));   // 光束随距离略微变粗
  float r = d / R;
  // 视线上离轴线最近的点：分解成截面坐标 xy 与屏幕横向偏移 rs
  vec3 P = cameraPosition + rd * max(br.z, 0.0);
  vec3 W = P - (uO + uD * s);
  vec2 xy = vec2(dot(W, uE1), dot(W, uE2)) / R;
  vec3 cx = cross(rd, uD);
  float cl = length(cx);
  vec3 e3 = cl > 1e-4 ? cx / cl : uE1;
  float rs = dot(W, e3) / R;
  // 沿光束向外奔流的噪声。离轴线远的地方（r ≥ 4.5：等离子鞘与能量丝都到不了）只留一个低频噪声给外层辉光，细节噪声与能量丝整段跳过
  float z = s / R - uTime * 60.0;
  float n3 = snoise(vec3(xy * 0.12 + 5.0, z * 0.012));
  float n1 = 0.0, n2 = 0.0, n4 = 0.0;
  if (r < 4.5) {
    n1 = snoise(vec3(xy * 0.45, z * 0.06));
    n2 = snoise(vec3(xy * 1.3 + 17.0, z * 0.16 + 3.0));
    n4 = snoise(vec3(xy * 2.4, z * 0.035 + 9.0));
  }
  float kw = clamp(d / uProxy, 0.0, 1.0);
  float win = (1.0 - kw * kw) * (1.0 - kw * kw);              // 辉光在代理体边缘平滑收尾
  float bm = beamMask(s) * uPow;

  // 窄成分（贴着轴线：核心、内层等离子、等离子鞘、螺旋能量丝），被场景挡住时用 cut 做软切
  // 核心：白热、边缘锐利（只让这一小段过曝，鞘与辉光保持饱和的蓝）
  float rc = 0.6;
  float core = sqrt(max(0.0, 1.0 - (r * r) / (rc * rc)));
  float flick = 1.0 + 0.06 * sin(uTime * 71.0 + s * 0.05) * sin(uTime * 37.0 + 1.7);
  vec3 colN = vec3(0.82, 0.94, 1.0) * core * 8.0 * flick;
  // 核心外的内层等离子：青蓝色，带沿光束奔流的细纹
  colN += vec3(0.1, 0.42, 1.0) * exp(-r * r * 1.3) * (1.5 + 0.7 * n4);

  // 等离子鞘：蓝色管状，边缘被噪声搅动，靠近边缘更亮（像一根发光的管子）
  float rs0 = 2.5 * (1.0 + 0.2 * n1);
  float q = r / rs0;
  float e = (q - 0.82) / 0.13;
  float rim = exp(-e * e);
  float sh = pow(clamp(1.0 - q, 0.0, 1.0), 0.8);
  colN += vec3(0.03, 0.24, 1.0) * (sh * 0.55 + rim * 1.5) * (0.45 + 0.55 * (0.5 + 0.5 * n2)) * (0.8 + 0.3 * n4);

  // 螺旋能量丝：每根丝绕光束旋转前进，断断续续
  if (r < 4.5) {
    float strands = 0.0;
    vec2 ex = vec2(dot(uE1, e3), dot(uE2, e3));
    for (int i = 0; i < 6; i++) {
      float fi = float(i);
      float rh = 1.2 + 0.4 * fi;
      float ph = s / R * (0.11 + 0.025 * fi) - uTime * (7.0 + 1.5 * fi) + fi * 2.4 + n1 * 1.6;
      vec2 sp = rh * vec2(cos(ph), sin(ph)) * (1.0 + 0.25 * n3);
      float off = dot(sp, ex);
      float gate = smoothstep(-0.1, 0.5, snoise(vec3(s / R * 0.035 - uTime * 1.3, fi * 7.3, 0.0)));
      float de = (rs - off) / 0.11;
      strands += exp(-de * de) * gate;
    }
    colN += vec3(0.3, 0.62, 1.0) * strands * 3.0;
  }
  colN *= bm;

  // 外层辉光：很宽、很淡的蓝色晕
  vec3 colW = (vec3(0.02, 0.13, 0.85) * (1.0 / (1.0 + r * r * 0.05)) * (0.8 + 0.2 * n3) * 0.55 * win * uGlow
    + vec3(0.04, 0.24, 1.0) * exp(-r * r * 0.14) * 0.55 * uGlow) * bm;

  // 嘴部光球（蓄力时变大）+ 绕着它跳动的电弧
  vec3 pm = uO - cameraPosition;
  float tm = dot(pm, rd);
  float grow = 1.0 + 1.2 * uCharge;
  float wm = 0.0, rm = 1e3;
  vec3 colM = vec3(0.0);
  if (tm > 0.0 && uMouth > 0.001) {
    vec3 qm = pm - rd * tm;
    float dm = length(qm);
    float km = clamp(dm / uProxy, 0.0, 1.0);
    wm = (1.0 - km * km) * (1.0 - km * km);
    rm = dm / (uR * grow);
    float halo = 1.0 / (1.0 + rm * rm * 0.35);
    colM = uMouth * wm * (vec3(0.82, 0.94, 1.0) * exp(-rm * rm * 3.0) * 8.0 + vec3(0.06, 0.34, 1.0) * halo * halo * 1.6 + vec3(0.02, 0.13, 0.85) * halo * 0.4);
    vec3 ax = normalize(cross(rd, abs(rd.y) > 0.9 ? vec3(1.0, 0.0, 0.0) : vec3(0.0, 1.0, 0.0)));
    vec3 ay = cross(rd, ax);
    vec2 pa = vec2(dot(qm, ax), dot(qm, ay)) / (uR * grow);
    float rr = length(pa);
    if (rr < 3.0) {   // 电弧最长 2.8，更远的地方整段跳过
      float ang = atan(pa.y, pa.x + 1e-6);
      float arcs = 0.0;
      for (int i = 0; i < 6; i++) {
        float fi = float(i);
        float a0 = fi * 1.0472 + 0.6 * snoise(vec3(fi * 3.1, uTime * 3.0, 0.0));          // 每根的大致方向，缓慢摆动
        float len = 1.1 + 1.7 * (0.5 + 0.5 * snoise(vec3(fi * 5.7, uTime * 7.0, 2.0)));  // 长度
        float jit = 0.35 * snoise(vec3(rr * 1.3 + fi * 9.0, uTime * 11.0, fi));          // 沿长度方向抖动
        float da = atan(sin(ang - a0 - jit), cos(ang - a0 - jit));
        float wdt = 0.07 / max(rr, 0.3);
        float along = smoothstep(0.45, 0.8, rr) * (1.0 - smoothstep(len * 0.6, len, rr));
        arcs += exp(-da * da / (wdt * wdt)) * along;
      }
      colM += uMouth * wm * vec3(0.35, 0.66, 1.0) * arcs * 2.2;
    }
  }
  // 命中点光球
  vec3 pi = uO + uD * uLen - cameraPosition;
  float ti = dot(pi, rd);
  float wi = 0.0, ri = 1e3;
  vec3 colI = vec3(0.0);
  if (ti > 0.0 && uImpact > 0.001) {
    float di = length(pi - rd * ti);
    float ki = clamp(di / uProxy, 0.0, 1.0);
    wi = (1.0 - ki * ki) * (1.0 - ki * ki);
    ri = di / uR;
    float halo = 1.0 / (1.0 + ri * ri * 0.06);
    float burst = 1.0 + 1.5 * exp(-max(uImpactAge, 0.0) * 5.0);      // 刚命中时闪一下
    colI = uImpact * wi * burst * (vec3(0.82, 0.94, 1.0) * exp(-ri * ri * 1.2) * 8.0 + vec3(0.06, 0.36, 1.0) * halo * halo * 2.0 + vec3(0.02, 0.13, 0.85) * halo * 0.45);
  }
  // 光束前端：延伸过程中领头的一团白热等离子
  float th = -1.0;
  vec3 colH = vec3(0.0);
  if (uHead < uLen - 0.5) {
    vec3 ph = uO + uD * uHead - cameraPosition;
    th = dot(ph, rd);
    if (th > 0.0) {
      float dh = length(ph - rd * th) / uR;
      colH = uPow * (vec3(0.82, 0.94, 1.0) * exp(-dh * dh * 1.5) * 3.5 + vec3(0.08, 0.4, 1.0) * exp(-dh * dh * 0.18) * 0.8);
    }
  }
  vec3 col;
  if (uDepthOn > 0.5) {
    // 软遮挡：按场景深度算每种成分还剩多少（此时材质关掉了硬件深度测试，见 setSceneDepth）
    float zb = texture2D(uDepthTex, gl_FragCoord.xy * uInvRes).x;
    float zv = uNearFar.x * uNearFar.y / (uNearFar.y - zb * (uNearFar.y - uNearFar.x));   // 沿镜头前向的距离
    vec3 fwd = -vec3(viewMatrix[0][2], viewMatrix[1][2], viewMatrix[2][2]);
    float ts = zv / max(dot(rd, fwd), 1e-3);
    float bias = mix(0.4, 2.5, smoothstep(0.0, 3.0, s / R)) * R;
    float ad = dot(rd, uD);
    float k = sqrt(max(1.0 - ad * ad, 1e-4));               // 视线与轴线夹角的正弦：辉光沿视线的半宽 = 4.5R / k
    col = colN * cut(br.z, ts, bias) + colW * soft(br.z, ts, k / (4.5 * R), bias)
      + colM * soft(tm, ts, 1.0 / (uR * grow), 0.4 * uR)
      + colI * soft(ti, ts, 1.0 / (2.5 * uR), 2.5 * uR)
      + colH * soft(th, ts, 1.0 / (1.5 * uR), 2.0 * uR);
  } else {
    // 解析深度：光束取视线上离轴线最近的那一点，再往镜头方向让出一点——光束有粗细，贴着它的墙面不会把光束切掉；
    // 嘴部那一段只让出一小点，头部装甲才能挡住嘴里的光。代理圆柱只是「画在哪」的载体，它自己的表面深度不算数
    float bias = mix(0.4, 2.5, smoothstep(0.0, 3.0, s / R)) * R;
    float tz = max(br.z - bias, 1e-3);
    // 光球按自己的位置算深度（离光球中心越近越用它自己的）：否则光球的辉光会跟着「轴线最近点」跑到镜头跟前，盖住挡在前面的人物
    tz = mix(tz, max(tm - 0.4 * uR, 1e-3), wm * (1.0 - smoothstep(1.0, 3.0, rm)));
    tz = mix(tz, max(ti - 2.5 * uR, 1e-3), wi * (1.0 - smoothstep(1.0, 3.0, ri)));
    vec4 cp = projectionMatrix * viewMatrix * vec4(cameraPosition + rd * tz, 1.0);
    gl_FragDepth = clamp(cp.z / cp.w * 0.5 + 0.5, 0.0, 1.0);
    col = colN + colW + colM + colI + colH;
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// ---------- 粒子 ----------
const SPARK_VERT = `
attribute vec3 iPos;
attribute vec3 iVel;
attribute vec4 iData;     // x 寿命进度 0..1，y 大小，z 随机种子，w 亮度
uniform float uStreak;    // 拖尾时间（秒）
varying vec2 vUv;
varying vec2 vData;
void main() {
  vec4 mv = viewMatrix * vec4(iPos, 1.0);
  vec3 vv = (viewMatrix * vec4(iVel, 0.0)).xyz;
  float sp = length(vv.xy);
  vec2 dir = sp > 1e-4 ? vv.xy / sp : vec2(1.0, 0.0);
  float w = iData.y;
  float len = w + min(sp * uStreak, w * 30.0);     // 沿屏幕上的速度方向拉长
  mv.xy += dir * position.x * len + vec2(-dir.y, dir.x) * position.y * w;
  vUv = position.xy + 0.5;
  vData = iData.xz;
  gl_Position = projectionMatrix * mv;
}
`;
const SPARK_FRAG = `
varying vec2 vUv;
varying vec2 vData;
void main() {
  float a = 1.0 - abs(vUv.y - 0.5) * 2.0;
  float l = smoothstep(0.0, 0.2, vUv.x) * (1.0 - smoothstep(0.55, 1.0, vUv.x));
  float k = 1.0 - vData.x;
  vec3 c = mix(vec3(0.75, 0.9, 1.0), vec3(0.15, 0.45, 1.0), smoothstep(0.0, 0.6, vData.x)) * (1.5 + 4.0 * k * k);
  gl_FragColor = vec4(c * a * a * l * k, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

const PUFF_VERT = `
attribute vec3 iPos;
attribute vec4 iData;     // x 寿命进度 0..1，y 大小，z 随机种子，w 亮度
varying vec2 vUv;
varying vec3 vData;
void main() {
  vec4 mv = viewMatrix * vec4(iPos, 1.0);
  float a = iData.z * 6.2831 + iData.x * (iData.z - 0.5) * 3.0;    // 缓慢自转
  vec2 q = vec2(cos(a), sin(a)) * position.x + vec2(-sin(a), cos(a)) * position.y;
  mv.xy += q * iData.y;
  vUv = position.xy * 2.0;
  vData = iData.xzw;
  gl_Position = projectionMatrix * mv;
}
`;
const PUFF_FRAG = NOISE_GLSL + BEAM_GLSL + `
varying vec2 vUv;
varying vec3 vData;
void main() {
  float r2 = dot(vUv, vUv);
  if (r2 > 1.0) discard;
  float n = 0.5 + 0.5 * snoise(vec3(vUv * 1.7, vData.y * 37.0 + uTime * 0.3));
  float fall = (1.0 - r2) * (1.0 - r2);
  float dens = fall * smoothstep(0.1, 0.7, n + fall * 0.7);
  float age = vData.x;
  float fade = smoothstep(0.0, 0.1, age) * (1.0 - smoothstep(0.4, 1.0, age));
  // 蒸汽被光束照亮，随时间冷却成烟
  vec3 steam = vec3(0.3, 0.56, 1.0) * vData.z * (0.3 + 0.9 * uImpact) * (0.45 + 0.75 * n);
  vec3 c = mix(steam, vec3(0.015, 0.02, 0.03), smoothstep(0.2, 0.85, age));
  float alpha = dens * fade * 0.7;
  gl_FragColor = vec4(c * alpha, alpha);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
}
`;

// 实例化粒子：CPU 上积分，寿命到了就用最后一个粒子填位
class Particles {
  constructor(max, material) {
    this.max = max;
    this.count = 0;
    this.pos = new Float32Array(max * 3);
    this.vel = new Float32Array(max * 3);
    this.data = new Float32Array(max * 4);
    this.age = new Float32Array(max);
    this.life = new Float32Array(max);
    this.grow = new Float32Array(max);
    const g = new THREE.InstancedBufferGeometry();
    g.setAttribute("position", new THREE.Float32BufferAttribute([-0.5, -0.5, 0, 0.5, -0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 0], 3));
    g.setIndex([0, 1, 2, 0, 2, 3]);
    this.aPos = new THREE.InstancedBufferAttribute(this.pos, 3).setUsage(THREE.DynamicDrawUsage);
    this.aVel = new THREE.InstancedBufferAttribute(this.vel, 3).setUsage(THREE.DynamicDrawUsage);
    this.aData = new THREE.InstancedBufferAttribute(this.data, 4).setUsage(THREE.DynamicDrawUsage);
    g.setAttribute("iPos", this.aPos);
    g.setAttribute("iVel", this.aVel);
    g.setAttribute("iData", this.aData);
    g.instanceCount = 0;
    this.geo = g;
    this.mesh = new THREE.Mesh(g, material);
    this.mesh.frustumCulled = false;
  }
  spawn(x, y, z, vx, vy, vz, life, size, bright, grow) {
    if (this.count >= this.max) return;
    const i = this.count++, j = i * 3, k = i * 4;
    this.pos[j] = x; this.pos[j + 1] = y; this.pos[j + 2] = z;
    this.vel[j] = vx; this.vel[j + 1] = vy; this.vel[j + 2] = vz;
    this.data[k] = 0; this.data[k + 1] = size; this.data[k + 2] = Math.random(); this.data[k + 3] = bright;
    this.age[i] = 0; this.life[i] = life; this.grow[i] = grow;
  }
  update(dt, gravity, drag) {
    const pos = this.pos, vel = this.vel, data = this.data, age = this.age, life = this.life, grow = this.grow;
    const kd = Math.max(0, 1 - drag * dt);
    let n = this.count;
    for (let i = 0; i < n;) {
      age[i] += dt;
      if (age[i] >= life[i]) {
        n--;
        if (i !== n) {
          const a = i * 3, b = n * 3, c = i * 4, d = n * 4;
          pos[a] = pos[b]; pos[a + 1] = pos[b + 1]; pos[a + 2] = pos[b + 2];
          vel[a] = vel[b]; vel[a + 1] = vel[b + 1]; vel[a + 2] = vel[b + 2];
          data[c] = data[d]; data[c + 1] = data[d + 1]; data[c + 2] = data[d + 2]; data[c + 3] = data[d + 3];
          age[i] = age[n]; life[i] = life[n]; grow[i] = grow[n];
        }
        continue;
      }
      const j = i * 3, k = i * 4;
      vel[j] *= kd; vel[j + 1] = vel[j + 1] * kd - gravity * dt; vel[j + 2] *= kd;
      pos[j] += vel[j] * dt; pos[j + 1] += vel[j + 1] * dt; pos[j + 2] += vel[j + 2] * dt;
      data[k] = age[i] / life[i];
      data[k + 1] += grow[i] * dt;
      i++;
    }
    this.count = n;
    this.geo.instanceCount = n;
    this.aPos.needsUpdate = true;
    this.aVel.needsUpdate = true;
    this.aData.needsUpdate = true;
  }
  clear() { this.count = 0; this.geo.instanceCount = 0; }
}

const UP = new THREE.Vector3(0, 1, 0);
const _a = new THREE.Vector3(), _b = new THREE.Vector3(), _m = new THREE.Matrix4();
const rnd = (a, b) => a + Math.random() * (b - a);
const randUnit = (v) => v.set(rnd(-1, 1), rnd(-1, 1), rnd(-1, 1)).normalize();

export class AtomicBreath {
  constructor(opts = {}) {
    const R = this.radius = opts.radius ?? 1;
    this.chargeTime = opts.charge ?? 1.3;                       // 蓄力时长（秒）
    this.speed = (opts.speed ?? 320) * R;                       // 光束延伸速度（单位 / 秒）
    this.surfaceNormal = (opts.surfaceNormal ?? UP).clone().normalize();   // 命中面的法线（火花反弹、蒸汽上升用）
    this.lightScale = opts.lightIntensity ?? 3000 * R * R;      // 点光源强度 = 光球强度 × 这个值
    this.hasLights = opts.lights !== false;                     // lights: false 时不建点光源（接入自带光照系统的游戏用，免得场景光源数量变化、全部材质重编译）
    this.surface = opts.surface ?? true;                        // 光束尽头有没有东西挡着：没有就不出命中光球、火花与蒸汽
    this.origin = new THREE.Vector3();
    this.direction = new THREE.Vector3(0, 0, 1);
    this.end = new THREE.Vector3();
    this.length = 1;
    this.time = 0; this.state = "idle"; this.t = 0; this.tail = 0; this.head = 0;
    this.pow = 0; this.mouth = 0; this.impact = 0; this.flash = 0; this.impactAge = -1; this.charge = 0;
    this.acc = [0, 0, 0, 0, 0];
    const u = this.uniforms = {
      uO: { value: this.origin }, uD: { value: this.direction },
      uE1: { value: new THREE.Vector3() }, uE2: { value: new THREE.Vector3() },
      uTail: { value: 0 }, uHead: { value: 0 }, uLen: { value: 1 },
      uPow: { value: 0 }, uMouth: { value: 0 }, uImpact: { value: 0 }, uImpactAge: { value: -1 },
      uR: { value: R }, uTime: { value: 0 }, uProxy: { value: R * (opts.proxy ?? 30) }, uCharge: { value: 0 }, uGlow: { value: opts.glow ?? 1 }, uInside: { value: 0 },
      uDepthTex: { value: null }, uInvRes: { value: new THREE.Vector2(1, 1) }, uNearFar: { value: new THREE.Vector2(0.1, 1000) }, uDepthOn: { value: 0 },
    };
    this.group = new THREE.Group();
    this.beam = new THREE.Group();
    this.group.add(this.beam);
    this.beamMat = new THREE.ShaderMaterial({
      uniforms: u, vertexShader: BEAM_VERT, fragmentShader: NOISE_GLSL + BEAM_GLSL + BEAM_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
      // 固定双面、单遍：镜头在代理圆柱里只画内壁、在外面只画外壁（见 _face），由着色器按 gl_FrontFacing 丢掉另一半。
      // 这样整个模块只有一个着色器变体，隐藏实例在加载阶段预编译一次就够（按正反面切换 side 的话，three 会分成两个变体）
      side: THREE.DoubleSide, forceSinglePass: true,
    });
    this.beamMesh = new THREE.Mesh(new THREE.CylinderGeometry(1, 1, 1, 40, 1, false), this.beamMat);   // 两端封口：镜头在圆柱里顺着光束看时，视线不会从开口穿出去
    this.beamMesh.frustumCulled = false;
    this.beamMesh.renderOrder = 10;
    this.beamMesh.rotation.x = Math.PI / 2;
    this.beamMesh.visible = false;   // 待机时不画（见 update）
    this.beam.add(this.beamMesh);
    this.sparkMat = new THREE.ShaderMaterial({
      uniforms: { uStreak: { value: 0.03 } }, vertexShader: SPARK_VERT, fragmentShader: SPARK_FRAG,
      transparent: true, depthWrite: false, blending: THREE.AdditiveBlending,
    });
    this.sparks = new Particles(1600, this.sparkMat);
    this.sparks.mesh.renderOrder = 11;
    this.puffMat = new THREE.ShaderMaterial({
      uniforms: u, vertexShader: PUFF_VERT, fragmentShader: PUFF_FRAG,
      transparent: true, depthWrite: false,
      blending: THREE.CustomBlending, blendEquation: THREE.AddEquation, blendSrc: THREE.OneFactor, blendDst: THREE.OneMinusSrcAlphaFactor,
    });
    this.puffs = new Particles(260, this.puffMat);
    this.puffs.mesh.renderOrder = 9;
    this.group.add(this.puffs.mesh, this.sparks.mesh);
    if (this.hasLights) {
      this.lightMouth = new THREE.PointLight(0x5aa8ff, 0, 0, 2);
      this.lightImpact = new THREE.PointLight(0x5aa8ff, 0, 0, 2);
      this.group.add(this.lightMouth, this.lightImpact);
    }
    this.setOrigin(opts.origin ?? new THREE.Vector3());
    this.setDirection(opts.direction ?? new THREE.Vector3(0, 0, 1));
    this.setLength(opts.length ?? 100 * R);
  }

  /** 当前光束强度（0 待机，1 稳定喷射，起喷瞬间略高） */
  get power() { return this.pow; }

  setOrigin(v) { this.origin.copy(v); this._place(); return this; }

  setDirection(dir) {
    const d = this.direction, e1 = this.uniforms.uE1.value, e2 = this.uniforms.uE2.value;
    d.copy(dir).normalize();
    _a.set(1, 0, 0);
    if (Math.abs(d.x) > 0.9) _a.set(0, 0, 1);
    e1.crossVectors(d, _a).normalize();
    e2.crossVectors(d, e1).normalize();
    this._place();
    return this;
  }

  setLength(len) { this.length = Math.max(1e-3, len); this._place(); return this; }

  /**
   * 场景深度贴图（不透明物体的深度预渲染，尺寸与主画面缓冲一致）：给了就按它做软遮挡——光束自己的解析深度只够挡住贴着它的墙面，
   * 稍远一点就会被地面整片切出一个硬边圆洞；传 null 退回解析深度 + 硬件深度测试（独立预览页、单元测试用）。
   */
  setSceneDepth(tex, w, h, near, far) {
    const u = this.uniforms;
    u.uDepthTex.value = tex || null;
    u.uDepthOn.value = tex ? 1 : 0;
    if (tex) { u.uInvRes.value.set(1 / w, 1 / h); u.uNearFar.value.set(near, far); }
    this.beamMat.depthTest = !tex;
    return this;
  }

  _place() {
    const pr = this.uniforms.uProxy.value;
    this.end.copy(this.origin).addScaledVector(this.direction, this.length);
    this.uniforms.uLen.value = this.length;
    this.beam.position.copy(this.origin);
    this.beam.quaternion.setFromRotationMatrix(_m.makeBasis(this.uniforms.uE1.value, this.uniforms.uE2.value, this.direction));
    this.beamMesh.scale.set(pr, this.length + 2 * pr, pr);
    this.beamMesh.position.z = this.length / 2;
    if (this.lightMouth) { this.lightMouth.position.copy(this.origin); this.lightImpact.position.copy(this.end); }
  }

  /** 开始：蓄力 → 喷射。喷射中再调用无效 */
  fire() {
    if (this.state === "idle" || this.state === "stop") { this.state = "charge"; this.t = 0; }
    return this;
  }

  /** 收束：光束从嘴部开始收回，命中点在尾端到达后熄灭 */
  stop() {
    if (this.state === "fire") this.state = "stop";
    else if (this.state === "charge") this.state = "idle";
    return this;
  }

  update(dt, camera) {
    const u = this.uniforms, R = this.radius, L = this.length;
    this.time += dt;
    this.t += dt;
    u.uTime.value = this.time;
    let pow = 0, mouth = 0, hitting = false;
    this.charge = Math.max(0, this.charge - dt * 3);
    if (this.state === "charge") {
      const k = Math.min(1, this.t / this.chargeTime), e = k * k;
      this.charge = e;
      mouth = e * (0.8 + 0.2 * Math.sin(this.time * 47) * Math.sin(this.time * 19.3));
      this._emit(dt, 0, 150 * (0.25 + e), 0);
      if (this.t >= this.chargeTime) { this.state = "fire"; this.t = 0; this.head = 0; this.tail = 0; this.flash = 1; }
    } else if (this.state === "fire") {
      this.head = Math.min(L, this.head + this.speed * dt);
      pow = 1 + 0.4 * Math.exp(-this.t * 7);
      mouth = 0.55 + 2.2 * this.flash;
      this.flash = Math.max(0, this.flash - dt * 9);
      hitting = this.head >= L && this.surface;
      this._emit(dt, 1, 150, 1);
      this._emit(dt, 2, 90, 2);
    } else if (this.state === "stop") {
      this.tail += this.speed * dt;
      pow = 1;
      mouth = 0.55;
      hitting = this.tail < L && this.surface;
      if (this.tail >= this.head) { this.state = "idle"; this.head = 0; this.tail = 0; pow = 0; }
    }
    if (hitting) {
      this.impact = 1;
      if (this.impactAge < 0) {
        this.impactAge = 0;
        for (let i = 0; i < 90; i++) this._spawn(3);      // 刚命中：一次迸发
        for (let i = 0; i < 14; i++) this._spawn(4);
      }
      this._emit(dt, 3, 320, 3);
      this._emit(dt, 4, 44, 4);
    } else {
      this.impact = Math.max(0, this.impact - dt * 3.5);
      if (this.impact <= 0.01) this.impactAge = -1;
    }
    pow *= 1 + 0.05 * Math.sin(this.time * 53) * Math.sin(this.time * 31.7);     // 整体轻微闪烁
    // 强度只做单向平滑：起喷直接到位，收束 / 待机时衰减
    this.pow = pow >= this.pow ? pow : Math.max(pow, this.pow - dt * 5);
    this.mouth = mouth >= this.mouth ? mouth : Math.max(mouth, this.mouth - dt * 5);
    if (this.impactAge >= 0) this.impactAge += dt;
    u.uTail.value = this.tail; u.uHead.value = this.head;
    u.uPow.value = this.pow; u.uMouth.value = this.mouth; u.uCharge.value = this.charge;
    u.uImpact.value = this.impact; u.uImpactAge.value = this.impactAge;
    // 全部熄灭后不再画光束：代理圆柱罩住的屏幕面积很大，空转也要跑一遍着色器
    this.beamMesh.visible = this.state !== "idle" || this.pow > 0 || this.mouth > 0 || this.impact > 0;
    this.sparks.update(dt, 9.8 * R, 1.0);
    this.puffs.update(dt, -2.5 * R, 0.6);
    if (this.lightMouth) {
      this.lightMouth.intensity = this.mouth * this.lightScale;
      this.lightImpact.intensity = this.impact * this.lightScale * 1.5;
    }
    if (camera) this._face(camera);
  }

  // 镜头在代理圆柱里面就改画内壁（封了口的圆柱从里面看，每个方向都盖得住），否则画外壁
  _face(camera) {
    camera.getWorldPosition(_a).sub(this.origin);
    const pr = this.uniforms.uProxy.value, ax = _a.dot(this.direction);
    const inside = ax > -pr && ax < this.length + pr && _a.addScaledVector(this.direction, -ax).lengthSq() < pr * pr;
    this.uniforms.uInside.value = inside ? 1 : 0;
  }

  _emit(dt, slot, rate, kind) {
    this.acc[slot] += rate * dt;
    while (this.acc[slot] >= 1) { this.acc[slot] -= 1; this._spawn(kind); }
  }

  _spawn(kind) {
    const R = this.radius, O = this.origin, D = this.direction, n = this.surfaceNormal;
    if (kind === 0) {
      // 蓄力：火花从四周向嘴部汇聚
      randUnit(_a);
      const dist = rnd(6, 16) * R, life = rnd(0.25, 0.45);
      _b.copy(O).addScaledVector(_a, dist);
      this.sparks.spawn(_b.x, _b.y, _b.z, -_a.x * dist / life, -_a.y * dist / life, -_a.z * dist / life, life, rnd(0.05, 0.12) * R, 1, 0);
    } else if (kind === 1) {
      // 喷射：火花从嘴部沿光束方向喷出
      randUnit(_a).addScaledVector(D, 9).normalize();
      const sp = rnd(50, 150) * R;
      this.sparks.spawn(O.x + D.x * R, O.y + D.y * R, O.z + D.z * R, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0.25, 0.7), rnd(0.05, 0.12) * R, 1, 0);
    } else if (kind === 2) {
      // 喷射：光束表面甩出的火花
      const s = rnd(this.tail, this.head);
      randUnit(_a);
      _a.addScaledVector(D, -_a.dot(D)).normalize();
      const rr = rnd(1.5, 3.5) * R, sp = rnd(6, 24) * R, fw = rnd(10, 40) * R;
      this.sparks.spawn(O.x + D.x * s + _a.x * rr, O.y + D.y * s + _a.y * rr, O.z + D.z * s + _a.z * rr,
        _a.x * sp + D.x * fw, _a.y * sp + D.y * fw, _a.z * sp + D.z * fw, rnd(0.2, 0.5), rnd(0.04, 0.09) * R, 1, 0);
    } else if (kind === 3) {
      // 命中：火花沿反射方向溅开
      const E = this.end;
      _a.copy(D).addScaledVector(n, -2 * D.dot(n));
      randUnit(_b);
      _a.multiplyScalar(0.9).addScaledVector(_b, 0.9).addScaledVector(n, 0.35).normalize();
      const sp = rnd(20, 110) * R;
      this.sparks.spawn(E.x + n.x * R * 0.5, E.y + n.y * R * 0.5, E.z + n.z * R * 0.5, _a.x * sp, _a.y * sp, _a.z * sp, rnd(0.5, 1.3), rnd(0.06, 0.16) * R, 1, 0);
    } else {
      // 命中：蒸汽与烟团上升
      const E = this.end;
      randUnit(_a).multiplyScalar(4 * R).addScaledVector(n, rnd(4, 13) * R);
      _b.copy(E).addScaledVector(n, rnd(0, 2) * R);
      _b.x += rnd(-3, 3) * R;
      _b.z += rnd(-3, 3) * R;
      this.puffs.spawn(_b.x, _b.y, _b.z, _a.x, _a.y, _a.z, rnd(2.2, 4.2), rnd(2.5, 5) * R, rnd(0.5, 1.2), rnd(1.5, 3.5) * R);
    }
  }

  dispose() {
    this.group.removeFromParent();
    this.beamMesh.geometry.dispose();
    this.beamMat.dispose();
    this.sparks.geo.dispose();
    this.sparkMat.dispose();
    this.puffs.geo.dispose();
    this.puffMat.dispose();
  }
}
