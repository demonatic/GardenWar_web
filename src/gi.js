// 全局光照（GI）：体素代理 + 辐照度探针体。
//
// 1. 世界搭建时，把大块静态几何体（墙、屋顶、树冠、树篱、箱子、车……）体素化成 0.75 m 的占用网格；
// 2. 加载时在 CPU 上做一次光线追踪烘焙：每个探针向全球面发射 112 条光线，
//    命中表面时取该表面「太阳直射 + 天空光 + 二次反弹」的出射辐亮度，未命中时取天空辐亮度；
// 3. 结果投影成一阶球谐（a0 + a1·n）存进 4 张半浮点 3D 纹理；
// 4. 所有受光材质在片元着色器里按世界坐标采样探针体，替换原来「处处相同」的环境光漫反射，
//    环境光的高光部分按探针体里的天空可见度衰减。
//
// 效果：树荫下、门廊里、巷子里会自然变暗并带上周围表面的颜色（草地绿、砖墙暖色），
// 阳光照到地面再反弹到墙上，物体不再像「浮」在均匀的环境光里。
import * as THREE from 'three';

const CELL = 0.75;          // 体素边长（米）
const FOL_T = 0.62;         // 光线每穿过一个树冠体素后保留的比例
const MAXD = 60;            // 光线最长追踪距离（米）
const PS = 2.4, PYS = 2.2;  // 探针水平 / 垂直间距
const PX0 = -50.4, PY0 = 0.6, PZ0 = -38.4;
const NPX = 43, NPY = 5, NPZ = 33;
const RAYS = 112;
const SKY_EL = [4, 18, 38, 62].map((d) => (d * Math.PI) / 180).concat([Math.PI / 2]);
const SKY_AZ = 8;
const P2 = 2 * Math.PI / 3; // 一阶球谐的辐照度系数 2π/3

/** 所有材质共用的 GI uniform（值在烘焙后填入） */
export const GI_U = {
  giTexR: { value: null }, giTexG: { value: null }, giTexB: { value: null }, giTexV: { value: null },
  giMin: { value: new THREE.Vector3(PX0 - PS / 2, PY0 - PYS / 2, PZ0 - PS / 2) },
  giInvSize: { value: new THREE.Vector3(1 / (NPX * PS), 1 / (NPY * PYS), 1 / (NPZ * PS)) },
  // x: 强度, y: 开关（0 = 烘焙失败时退回环境光）, z: 沿法线外推的距离, w: 高光遮蔽下限
  giParams: { value: new THREE.Vector4(0.48, 0, 0.6, 0.3) },
  // 太阳（世界空间方向、未被遮挡的颜色 × 强度）：叶片透光用
  uSunDirW: { value: new THREE.Vector3(0, 1, 0) },
  uSunCol: { value: new THREE.Color(0, 0, 0) },
};

// 云影：按世界坐标采样天空贴图（云多的地方挡掉一部分直射光），随风缓慢飘过。只压直射光，环境光与阴影贴图不变。
export const CLOUD_U = {
  uCloudMap: { value: null },
  uCloudSun: { value: new THREE.Vector2(88, 95) }, // 沿太阳方向把地面点推到云层高度的水平偏移（米）
  uCloudScale: { value: 1 / 260 },                 // 天空贴图一次重复对应的米数（一格 260 米，云影斑块约 20~30 米）
  uCloudOff: { value: new THREE.Vector2() },
  uCloudAmt: { value: 0 },                          // 云影强度（没有天空贴图时为 0）
};
const CLOUD_PARS = `
uniform sampler2D uCloudMap;
uniform vec2 uCloudSun;
uniform float uCloudScale;
uniform vec2 uCloudOff;
uniform float uCloudAmt;
`;
const cloudFrag = (pos) => `
{
	vec2 csUv = ( ${pos}.xz + uCloudSun ) * uCloudScale + uCloudOff;
	float csL = dot( texture2D( uCloudMap, csUv ).rgb, vec3( 0.2126, 0.7152, 0.0722 ) );
	// 植物方（西）是晴天：云影很淡；僵尸方（东）雨过天晴：云影更重
	float csE = smoothstep( 0.0, 24.0, ${pos}.x );
	float csK = 1.0 - uCloudAmt * mix( 0.3, 1.7, csE ) * smoothstep( 0.26, 0.58, csL ); // 天空贴图里云层的线性亮度大约在 0.45~0.9
	reflectedLight.directDiffuse *= csK;
	reflectedLight.directSpecular *= csK;
}
`;
// 泳池四周的接地阴影：池沿只有 0.375 米高，太阳投下的影子又窄、又被半影抹平，池子看着像「贴」在草地上。
// 这里按「到池沿外沿的距离」给池沿外侧一圈压一层柔和的暗带：四面都有，越靠池沿越暗、离得越远越淡，
// 越往上越淡（只压贴地的东西）。池沿自身只有外壁的脚下被压暗，池内不受影响。
export const POOL_SHADOW_U = {
  // xy = 池心 xz，zw = 池沿外沿的半宽 / 半深（米）；没用到的槽位放在很远的地方
  uPoolRect: { value: [new THREE.Vector4(1e5, 1e5, 0, 0), new THREE.Vector4(1e5, 1e5, 0, 0)] },
  // x = 强度（最暗处压掉的比例），y = 暗带宽度（米），z = 池沿外壁的高度衰减上限（米，池沿顶面及以上不受影响），w = 外侧地面与草叶的高度衰减上限（米）
  uPoolShadow: { value: new THREE.Vector4(0.62, 1.5, 0.36, 0.62) },
};
const POOL_PARS = `
uniform vec4 uPoolRect[ 2 ];
uniform vec4 uPoolShadow;
float poolShade( vec3 wp ) {
	float k = 1.0;
	for ( int i = 0; i < 2; i ++ ) {
		vec2 q = abs( wp.xz - uPoolRect[ i ].xy ) - uPoolRect[ i ].zw;
		// 到池沿外沿的有符号距离：外侧为正，四角是圆角过渡
		float d = length( max( q, 0.0 ) ) + min( max( q.x, q.y ), 0.0 );
		float f = clamp( 1.0 - d / uPoolShadow.y, 0.0, 1.0 ) * step( - 0.001, d );
		// 高度衰减：池沿外壁只压脚下（到池沿顶面为止），外侧的地面与草叶压得更高一些
		float cap = mix( uPoolShadow.z, uPoolShadow.w, smoothstep( 0.0, 0.05, d ) );
		k *= 1.0 - uPoolShadow.x * f * f * ( 1.0 - smoothstep( 0.0, cap, wp.y ) );
	}
	return k;
}
`;
const poolFrag = (pos) => `
{
	float psK = poolShade( ${pos} );
	reflectedLight.directDiffuse *= psK;
	reflectedLight.directSpecular *= psK;
	#if defined( RE_IndirectDiffuse )
		irradiance *= psK;
	#endif
	#if defined( RE_IndirectSpecular )
		radiance *= psK;
	#endif
}
`;

// 物件脚下的接地阴影（环境光遮蔽贴图）：太阳投下的影子有方向——从泳池这边看过去，躺椅、遮阳伞的影子都落在物件背后，
// 物件看着像「浮」在草地上。这里把每个物件脚下的软影烘进一张世界坐标贴图，地面与草叶按世界坐标查表压暗：
// 四面都有、贴着物件最暗、离得越远越淡、越往上越淡（只压贴地的东西，床面、斗沿这些不受影响）。
export const AO_RECT = { x0: -36, z0: -36, span: 72, size: 1024 }; // 贴图覆盖的世界范围（米）与边长（像素）
export const AO_U = {
  uAoMap: { value: null },
  // xy = 贴图覆盖区域的最小角 xz（米），zw = 1 / 覆盖边长（米）
  uAoRect: { value: new THREE.Vector4(AO_RECT.x0, AO_RECT.z0, 1 / AO_RECT.span, 1 / AO_RECT.span) },
  // x = 整体强度，y = 高度衰减上限（米）
  uAoK: { value: new THREE.Vector2(1.3, 0.42) },
};
const AO_PARS = `
uniform sampler2D uAoMap;
uniform vec4 uAoRect;
uniform vec2 uAoK;
float aoShade( vec3 wp ) {
	if ( wp.y >= uAoK.y ) return 1.0;
	float aoS = texture2D( uAoMap, ( wp.xz - uAoRect.xy ) * uAoRect.zw ).r * uAoK.x;
	return 1.0 - aoS * ( 1.0 - smoothstep( 0.0, uAoK.y, wp.y ) );
}
`;
const aoFrag = (pos) => `
{
	float aoK = aoShade( ${pos} );
	reflectedLight.directDiffuse *= aoK;
	reflectedLight.directSpecular *= aoK;
	#if defined( RE_IndirectDiffuse )
		irradiance *= aoK;
	#endif
	#if defined( RE_IndirectSpecular )
		radiance *= aoK;
	#endif
}
`;
// 路灯（只在夜晚亮）：十六盏路灯的位置与颜色（北边树旁与泳池躺椅旁各一盏、广场南侧那一对、东西大路两侧成对的八盏，加僵尸街道两侧的四盏）。所有受光材质在片元里按世界坐标加一层只带漫反射的点光
// （不算高光、不投影、不会被云影压暗）。灯的数量固定、不走 three 的光源列表：白天整段被跳过，
// 切换昼夜也不会因为光源数量变化而让材质重新编译。盏数必须和 world.js 登记进 LAMPS 的路灯数一致。
export const LAMP_N = 16;
export const LAMP_U = {
  // xyz = 灯头位置（米），w = 1 / 照射半径²；没用到的槽位放在地面以下
  uLampPos: { value: Array.from({ length: LAMP_N }, () => new THREE.Vector4(0, -100, 0, 1)) },
  uLampCol: { value: new THREE.Color(0, 0, 0) }, // 颜色 × 强度；黑色 = 关
};
// 喷泉的水下灯（只在夜晚亮）：四盏暖色点光藏在池内、贴着水面，往上打亮上层水盘的底面与中心柱，光再溢到池外的花坛和红砖上。
// 与路灯同一套做法（数量固定、不走 three 的光源列表、白天整段被跳过），只是衰减更软（分母里的 9 而不是 1）：
// 灯就贴着池底，硬的衰减会在池底烧出四个刺眼的亮斑。
export const FT_N = 4;
export const FT_GAIN = 1.5; // 喷泉夜间灯光的总增益：水下灯点光、水面与池底的暖光、水幕、水花与发光水柱一起乘这个倍数（按要求调高）
export const FT_U = {
  // xyz = 灯的位置（米），w = 1 / 照射半径²
  uFtPos: { value: Array.from({ length: FT_N }, () => new THREE.Vector4(0, -100, 0, 1)) },
  uFtCol: { value: new THREE.Color(0, 0, 0) }, // 颜色 × 强度；黑色 = 关
};
// 提灯（白天黑夜都亮）：放在小路与广场路缘内侧的地上，离路灯有一段距离。每盏是一盏贴地的暖色点光，
// 与路灯同一套做法（数量固定、不走 three 的光源列表），但不随昼夜开关：白天在晒得发亮的路面上也能看出一圈暖光。
// 衰减比路灯更软（分母里的 5）：灯就贴着地面，硬的衰减只会在脚边烧出一个小亮点，照不出一片路面；
// 每盏灯只照比自己高不到 3 米的东西：地面上的提灯照的是 3.4 米以下的路面、路缘、矮墙和角色，高处的树冠和屋顶不用白算；
// 屋顶上的提灯照的是它脚边那一片屋面。
export const LAN_N = 26;
export const LAN_U = {
  // xyz = 灯的位置（米），w = 1 / 照射半径²；没用到的槽位放在地面以下
  uLanPos: { value: Array.from({ length: LAN_N }, () => new THREE.Vector4(0, -100, 0, 1)) },
  uLanCol: { value: new THREE.Color(0, 0, 0) }, // 颜色 × 强度；黑色 = 关
};
// ---------- 提灯 / 路灯 / 喷泉灯：按格子只算附近的几盏 ----------
// 这三组点光原来在每个片元里各跑一遍完整的循环（16 + 4 + 26 盏），离灯很远、根本照不到的片元也在白算。
// 现在把世界按 LG_CELL 米切成一张平面网格，每格登记「照射半径碰到这一格」的灯（最多 LG_K 盏）；片元先查自己所在的格子，只对登记的灯算光照。
// 灯的照射半径是有限的（半径外权重恒为 0），所以每格登记的灯与原来逐盏算的结果完全相同：画面逐像素不变。
// 索引约定：0..LAMP_N-1 是路灯，之后 FT_N 盏是喷泉灯，最后 LAN_N 盏是提灯；着色器按索引所在的区间取衰减参数与颜色。
export const LG_CELL = 1; // 格子边长（米）
export const LG_K = 11;   // 每格最多登记几盏灯：第一个纹素放「数量 + 3 个索引」，之后每个纹素 4 个索引
const LG_T = 3;           // 每格占几个纹素
const LG_N = LAMP_N + FT_N + LAN_N;
export const LG_U = {
  // RGBA8：宽 = 格子数 × LG_T，高 = 格子数；每格第一个纹素是 ( 数量, 索引 0, 索引 1, 索引 2 )，后面是 4 个一组
  uLgGrid: { value: null },
  // RGBA32F：每盏灯 ( x, y, z, 1 / 照射半径² )，宽 LG_N、高 1
  uLgData: { value: null },
  // xy = 网格最小角（米），zw = 1 / 格子边长
  uLgMin: { value: new THREE.Vector4(0, 0, 1 / LG_CELL, 1 / LG_CELL) },
  // 格子下标的上限（两个方向都是 格子数 - 1）
  uLgMax: { value: new THREE.Vector2(0, 0) },
};
const lgTex = (data, w, h, type) => {
  const t = new THREE.DataTexture(data, w, h, THREE.RGBAFormat, type);
  t.minFilter = t.magFilter = THREE.NearestFilter; t.generateMipmaps = false; t.needsUpdate = true;
  return t;
};
// 占位贴图：网格建好之前（搭建场景时拍环境贴图的那几帧）查到的格子是空的
const LG_EMPTY = () => ({ grid: lgTex(new Uint8Array(4), 1, 1, THREE.UnsignedByteType), data: lgTex(new Float32Array(4), 1, 1, THREE.FloatType) });
{
  const e = LG_EMPTY();
  LG_U.uLgGrid.value = e.grid; LG_U.uLgData.value = e.data;
}

/**
 * 按当前登记的灯重建灯光网格。lights 是 [ x, y, z, 1 / 半径² ] 的数组，顺序即索引（路灯、喷泉灯、提灯）；y < -50 的槽位视为空。
 * 返回 { nx, nz, max, dropped }：两个方向的格子数、单格最多几盏、因为超过 LG_K 而被丢掉的灯的个数（正常为 0）。
 */
export function buildLightGrid(lights = [...LAMP_U.uLampPos.value, ...FT_U.uFtPos.value, ...LAN_U.uLanPos.value].filter((p) => p.y > -50 && p.w > 0).map((p) => [p.x, p.y, p.z, p.w])) {
  if (!lights.length) { const e = LG_EMPTY(); LG_U.uLgGrid.value = e.grid; LG_U.uLgData.value = e.data; LG_U.uLgMax.value.set(0, 0); return { nx: 1, nz: 1, max: 0, dropped: 0 }; }
  const rad = (l) => 1 / Math.sqrt(l[3]);
  const minX = Math.floor(Math.min(...lights.map((l) => l[0] - rad(l)))) - 1;
  const minZ = Math.floor(Math.min(...lights.map((l) => l[2] - rad(l)))) - 1;
  const nx = Math.ceil((Math.max(...lights.map((l) => l[0] + rad(l))) + 1 - minX) / LG_CELL);
  const nz = Math.ceil((Math.max(...lights.map((l) => l[2] + rad(l))) + 1 - minZ) / LG_CELL);
  const grid = new Uint8Array(nx * LG_T * nz * 4);
  let max = 0, dropped = 0;
  for (let j = 0; j < nz; j++) for (let i = 0; i < nx; i++) {
    const ax = minX + i * LG_CELL, az = minZ + j * LG_CELL;
    let list = [];
    for (let k = 0; k < lights.length; k++) {
      const [x, , z, w] = lights[k], R = 1 / Math.sqrt(w);
      const dx = Math.max(ax - x, 0, x - (ax + LG_CELL)), dz = Math.max(az - z, 0, z - (az + LG_CELL));
      if (dx * dx + dz * dz < R * R) list.push(k); // 灯的照射球碰到这一格（按整根柱子算，高度上偏保守）
    }
    if (list.length > LG_K) { // 极少见：留下离格心最近的几盏
      const d2 = (k) => (lights[k][0] - ax - LG_CELL / 2) ** 2 + (lights[k][2] - az - LG_CELL / 2) ** 2;
      dropped += list.length - LG_K;
      list = list.sort((p, q) => d2(p) - d2(q)).slice(0, LG_K).sort((p, q) => p - q);
    }
    if (list.length > max) max = list.length;
    const o = (j * nx * LG_T + i * LG_T) * 4;
    grid[o] = list.length;
    // 前 3 个在第一个纹素的 gba；第 4 个起每 4 个一个纹素
    list.forEach((k, n) => { grid[o + (n < 3 ? 1 + n : 4 * (1 + Math.floor((n - 3) / 4)) + ((n - 3) % 4))] = k; });
  }
  const data = new Float32Array(LG_N * 4);
  lights.forEach((l, k) => data.set(l, k * 4));
  const old = [LG_U.uLgGrid.value, LG_U.uLgData.value];
  LG_U.uLgGrid.value = lgTex(grid, nx * LG_T, nz, THREE.UnsignedByteType);
  LG_U.uLgData.value = lgTex(data, LG_N, 1, THREE.FloatType);
  LG_U.uLgMin.value.set(minX, minZ, 1 / LG_CELL, 1 / LG_CELL);
  LG_U.uLgMax.value.set(nx - 1, nz - 1);
  for (const t of old) if (t && t.image && t.image.width > 1) t.dispose();
  if (dropped) console.warn('灯光网格：有 ' + dropped + ' 处格子里的灯超过了每格 ' + LG_K + ' 盏的上限，远的几盏没登记');
  return { nx, nz, max, dropped };
}

const LG_PARS = `
#define LAMP_N ${LAMP_N}
#define FT_N ${FT_N}
#define LG_T ${LG_T}
uniform sampler2D uLgGrid;
uniform sampler2D uLgData;
uniform vec4 uLgMin;
uniform vec2 uLgMax;
uniform vec3 uLampCol;
uniform vec3 uFtCol;
uniform vec3 uLanCol;
`;
// k：提灯的强度系数（草叶紧贴着灯，被照得比路面亮得多：压到七成）
const lgFrag = (pos, k = 1) => `
if ( uLampCol.r + uFtCol.r + uLanCol.r > 0.0 ) {
	vec3 lgN = inverseTransformDirection( geometryNormal, viewMatrix );
	float lgLamp = 0.0, lgFt = 0.0, lgLan = 0.0;
	ivec2 lgC = ivec2( clamp( ( ${pos}.xz - uLgMin.xy ) * uLgMin.zw, vec2( 0.0 ), uLgMax ) );
	vec4 lgA = texelFetch( uLgGrid, ivec2( lgC.x * LG_T, lgC.y ), 0 );
	int lgCnt = int( lgA.x * 255.0 + 0.5 );
	vec4 lgB = vec4( 0.0 ), lgD = vec4( 0.0 );
	if ( lgCnt > 3 ) {
		lgB = texelFetch( uLgGrid, ivec2( lgC.x * LG_T + 1, lgC.y ), 0 );
		if ( lgCnt > 7 ) lgD = texelFetch( uLgGrid, ivec2( lgC.x * LG_T + 2, lgC.y ), 0 );
	}
	for ( int lgS = 0; lgS < lgCnt; lgS ++ ) {
		int lgI = lgS < 3 ? int( lgA[ lgS + 1 ] * 255.0 + 0.5 ) : ( lgS < 7 ? int( lgB[ lgS - 3 ] * 255.0 + 0.5 ) : int( lgD[ lgS - 7 ] * 255.0 + 0.5 ) );
		vec4 lgP = texelFetch( uLgData, ivec2( lgI, 0 ), 0 );
		vec3 lgL = lgP.xyz - ${pos};
		float lgD2 = dot( lgL, lgL );
		float lgW = max( 1.0 - lgD2 * lgP.w, 0.0 );
		float lgC0 = lgW * lgW * max( dot( lgN, lgL ), 0.0 );
		float lgSq = sqrt( lgD2 + 1e-4 );
		if ( lgI < LAMP_N ) lgLamp += lgC0 / ( ( 1.0 + lgD2 ) * lgSq );
		else if ( lgI < LAMP_N + FT_N ) lgFt += lgC0 / ( ( 9.0 + lgD2 ) * lgSq );
		// 灯的位置比灯脚高 0.43 米：加 2.97 就是原来地面提灯的 3.4 米上限
		else if ( ${pos}.y <= lgP.y + 2.97 ) lgLan += lgC0 / ( ( 5.0 + lgD2 ) * lgSq );
	}
	reflectedLight.directDiffuse += uLampCol * material.diffuseColor * ( lgLamp * RECIPROCAL_PI );
	reflectedLight.directDiffuse += uFtCol * material.diffuseColor * ( lgFt * RECIPROCAL_PI );
	reflectedLight.directDiffuse += uLanCol * material.diffuseColor * ( lgLan * ${k.toFixed(2)} * RECIPROCAL_PI ); // k 必须写成浮点字面量：JS 的 1 插进 GLSL 是 int
}
`;

// 泳池壁灯（只在夜晚亮）：两个泳池内侧池壁上一圈小灯，各带一圈暖色点光，照亮池壁、池底、水面和池沿。
// 与喷泉的水下灯同一套做法（数量固定、不走 three 的光源列表、白天整段被跳过、衰减偏软），多了一步包围盒判断：
// 盒子外的片元连循环都不进——壁灯只照得到泳池周围几米，全图每个片元都白算一遍不划算。
export const PL_N = 24;
export const PL_R = 6; // 壁灯照射半径（米）
export const PL_U = {
  // xyz = 灯的位置（米），w = 1 / 照射半径²；没用到的槽位放在地面以下。前一半是第一个泳池的灯，后一半是第二个的
  uPlPos: { value: Array.from({ length: PL_N }, () => new THREE.Vector4(0, -100, 0, 1)) },
  uPlCol: { value: new THREE.Color(0, 0, 0) }, // 颜色 × 强度；黑色 = 关
  // 每个泳池一个包围盒（中心 x、z，池内半宽、半深）；没建泳池的槽位是空盒子
  uPlBox: { value: [new THREE.Vector4(1e5, 1e5, 0, 0), new THREE.Vector4(1e5, 1e5, 0, 0)] },
};
const PL_PARS = `
#define PL_N ${PL_N}
#define PL_R ${PL_R.toFixed(1)}
uniform vec4 uPlPos[ PL_N ];
uniform vec3 uPlCol;
uniform vec4 uPlBox[ 2 ];
`;
const plFrag = (pos, k = 1) => `
if ( uPlCol.r > 0.0 ) {
	vec3 plN = inverseTransformDirection( geometryNormal, viewMatrix );
	float plE = 0.0;
	for ( int p = 0; p < 2; p ++ ) {
		vec2 plQ = abs( ${pos}.xz - uPlBox[ p ].xy ) - uPlBox[ p ].zw; // 到池壁的距离：池里为负
		if ( plQ.x > PL_R || plQ.y > PL_R ) continue;
		// 灯装在池壁内侧、朝池心照：池里照足，池沿上渐渐收掉，出了池沿外沿就没了（草地和树篱不该被壁灯照亮）
		float plM = 1.0 - smoothstep( 0.0, 0.6, max( plQ.x, plQ.y ) );
		if ( plM <= 0.0 ) continue;
		for ( int i = 0; i < PL_N / 2; i ++ ) {
			vec4 plP = uPlPos[ p * ( PL_N / 2 ) + i ];
			vec3 plL = plP.xyz - ${pos};
			float plD2 = dot( plL, plL );
			float plW = max( 1.0 - plD2 * plP.w, 0.0 );
			plE += plM * plW * plW * max( dot( plN, plL ), 0.0 ) / ( ( 9.0 + plD2 ) * sqrt( plD2 + 1e-4 ) );
		}
	}
	reflectedLight.directDiffuse += uPlCol * material.diffuseColor * ( plE * ${k.toFixed(2)} * RECIPROCAL_PI );
}
`;
// 激光束的线光（只在夜晚亮）：香橼的持续光束与仙人掌狙击激光的弹道各算一段「线光」——片元离光束最近的那一点当作光源，
// 光束扫过的地面、墙和角色都被照亮，光束熄灭后跟着淡出。与路灯同一套做法（数量固定、不走 three 的光源列表、没有激光时整段被跳过），
// 衰减按线光源来（∝ 1 / 距离）：用「到最近点的向量」代替归一化方向，dot( N, L ) 里自带一个距离因子。
export const BEAM_N = 6;
export const BEAM_U = {
  // xyz = 光束起点（米），w = 1 / 照射半径²
  uBeamA: { value: Array.from({ length: BEAM_N }, () => new THREE.Vector4(0, -100, 0, 1)) },
  // xyz = 光束终点（米），w = 强度（0 = 空槽）
  uBeamB: { value: Array.from({ length: BEAM_N }, () => new THREE.Vector4(0, -100, 0, 0)) },
  // 颜色（线性空间）
  uBeamC: { value: Array.from({ length: BEAM_N }, () => new THREE.Vector3(0, 0, 0)) },
  uBeamOn: { value: 0 }, // 0 = 没有任何激光：整段跳过
};
const BEAM_PARS = `
#define BEAM_N ${BEAM_N}
uniform vec4 uBeamA[ BEAM_N ];
uniform vec4 uBeamB[ BEAM_N ];
uniform vec3 uBeamC[ BEAM_N ];
uniform float uBeamOn;
`;
const beamFrag = (pos, k = 1) => `
if ( uBeamOn > 0.0 ) {
	vec3 bmN = inverseTransformDirection( geometryNormal, viewMatrix );
	vec3 bmE = vec3( 0.0 );
	for ( int i = 0; i < BEAM_N; i ++ ) {
		if ( uBeamB[ i ].w <= 0.0 ) continue;
		vec3 bmAB = uBeamB[ i ].xyz - uBeamA[ i ].xyz;
		vec3 bmAP = ${pos} - uBeamA[ i ].xyz;
		float bmH = clamp( dot( bmAP, bmAB ) / max( dot( bmAB, bmAB ), 1e-4 ), 0.0, 1.0 );
		vec3 bmL = uBeamA[ i ].xyz + bmAB * bmH - ${pos};
		float bmD2 = dot( bmL, bmL );
		float bmW = max( 1.0 - bmD2 * uBeamA[ i ].w, 0.0 );
		bmE += uBeamC[ i ] * ( bmW * bmW * max( dot( bmN, bmL ), 0.0 ) / ( 1.0 + bmD2 ) * uBeamB[ i ].w );
	}
	reflectedLight.directDiffuse += bmE * material.diffuseColor * ( ${k.toFixed(2)} * RECIPROCAL_PI );
}
`;
// 野餐棚与温室的壁灯（只在夜晚亮）：两座野餐棚中间两根立柱上各一盏，灯挂在柱子朝棚外的一面，照亮棚下的野餐桌、台基与棚外的草地；
// 温室北墙内侧的两根立柱上各一盏，照亮温室里的花槽、地面和屋外的草地。
// 与泳池壁灯同一套做法（数量固定、不走 three 的光源列表、白天整段被跳过、衰减偏软），多了一步包围盒判断：
// 衰减用 1 / (d² + 5)^1.5（球面光源的软化点光）：灯离柱面只有 0.26 米，平方反比会在柱面上烧出一块刺眼的亮斑；
// 软化之后，紧贴灯的柱面受光只有灯脚地面的 2.6 倍（原来 10.7 倍），加亮度时亮的是两米开外的地面、桌面和台基，柱面不会跟着变刺眼。
// 盒子外的片元连循环都不进——壁灯只照得到棚子周围几米，全图每个片元都白算一遍不划算。
// 包围盒按棚子的朝向写死：两座棚的朝向是 0 与 π，盒子与坐标轴平行。
// 每个包围盒两盏灯：两座野餐棚 + 温室。
export const PV_N = 6;
export const PV_B = 3;
export const PV_R = 10; // 壁灯照射半径（米）
export const PV_SOFT = 5; // 近场软化（米²）：衰减分母里的 d² + PV_SOFT
export const PV_U = {
  // xyz = 灯的位置（米），w = 1 / 照射半径²；没用到的槽位放在地面以下。按包围盒分：前两盏是第一座棚的，中间两盏是第二座的，最后两盏是温室的
  uPvPos: { value: Array.from({ length: PV_N }, () => new THREE.Vector4(0, -100, 0, 1)) },
  uPvCol: { value: new THREE.Color(0, 0, 0) }, // 颜色 × 强度；黑色 = 关
  // 每处一个包围盒（中心 x、z，半长、半宽）：两座棚、温室；没建的槽位是空盒子
  uPvBox: { value: Array.from({ length: PV_B }, () => new THREE.Vector4(1e5, 1e5, 0, 0)) },
};
const PV_PARS = `
#define PV_N ${PV_N}
#define PV_B ${PV_B}
#define PV_R ${PV_R.toFixed(1)}
#define PV_S2 ${PV_SOFT.toFixed(1)}
uniform vec4 uPvPos[ PV_N ];
uniform vec3 uPvCol;
uniform vec4 uPvBox[ PV_B ];
`;
const pvFrag = (pos, k = 1) => `
if ( uPvCol.r > 0.0 ) {
	vec3 pvN = inverseTransformDirection( geometryNormal, viewMatrix );
	float pvE = 0.0;
	for ( int p = 0; p < PV_B; p ++ ) {
		vec2 pvQ = abs( ${pos}.xz - uPvBox[ p ].xy ) - uPvBox[ p ].zw; // 到棚子 / 温室边沿的距离：里面为负
		if ( pvQ.x > PV_R || pvQ.y > PV_R ) continue;
		for ( int i = 0; i < PV_N / PV_B; i ++ ) {
			vec4 pvP = uPvPos[ p * ( PV_N / PV_B ) + i ];
			vec3 pvL = pvP.xyz - ${pos};
			float pvD2 = dot( pvL, pvL );
			float pvW = max( 1.0 - pvD2 * pvP.w, 0.0 );
			pvE += pvW * pvW * max( dot( pvN, pvL ), 0.0 ) / ( ( PV_S2 + pvD2 ) * sqrt( PV_S2 + pvD2 ) );
		}
	}
	reflectedLight.directDiffuse += uPvCol * material.diffuseColor * ( pvE * ${k.toFixed(2)} * RECIPROCAL_PI );
}
`;
const GI_PARS = `
uniform sampler3D giTexR;
uniform sampler3D giTexG;
uniform sampler3D giTexB;
uniform sampler3D giTexV;
uniform vec3 giMin;
uniform vec3 giInvSize;
uniform vec4 giParams;
varying vec3 vGiPos;
`;

// 顶点着色器：把世界坐标传给片元（支持实例化）
const GI_VERT = `
{
	vec4 giWp = vec4( transformed, 1.0 );
	#ifdef USE_BATCHING
		giWp = batchingMatrix * giWp;
	#endif
	#ifdef USE_INSTANCING
		giWp = instanceMatrix * giWp;
	#endif
	vGiPos = ( modelMatrix * giWp ).xyz;
}
`;

// 片元着色器：辐照度 E(n) = π·a0 + (2π/3)·(a1·n)，与 three 的 irradiance 同单位
const GI_FRAG = `
#if defined( RE_IndirectDiffuse ) || defined( RE_IndirectSpecular )
	vec3 giN = inverseTransformDirection( geometryNormal, viewMatrix );
	vec3 giUvw = clamp( ( vGiPos + giN * giParams.z - giMin ) * giInvSize, 0.0, 1.0 );
	vec4 giR = texture( giTexR, giUvw );
	vec4 giG = texture( giTexG, giUvw );
	vec4 giB = texture( giTexB, giUvw );
	#if defined( RE_IndirectDiffuse )
		vec3 giE = PI * vec3( giR.x, giG.x, giB.x ) + 2.0943951 * ( vec3( giR.y, giG.y, giB.y ) * giN.x + vec3( giR.z, giG.z, giB.z ) * giN.y + vec3( giR.w, giG.w, giB.w ) * giN.z );
		#ifndef FOLIAGE
			// 朝下的面只看得到地面：草地反照率很饱和，白色天花板会被染成一片翠绿，按亮度往中性色收一点（植被不受影响，保持通透）
			giE = mix( giE, vec3( dot( giE, vec3( 0.2126, 0.7152, 0.0722 ) ) ), saturate( - giN.y ) * 0.4 );
		#endif
		irradiance += max( giE, vec3( 0.0 ) ) * ( giParams.x * giParams.y );
	#endif
	#if defined( RE_IndirectSpecular )
		radiance *= mix( texture( giTexV, giUvw ).r, 1.0, max( giParams.w, 1.0 - giParams.y ) );
	#endif
#endif
`;

// 叶片透光（材质上带 defines.FOLIAGE 时启用）：阴影贴图把树冠当成不透明的实心体，背光面一律是黑的；
// 真实的树叶会把一部分阳光透到背面——背光面按「阳光穿过一层叶子」补一层黄绿色的光，
// 逆光看时叶簇的边缘（法线与视线垂直的地方最薄）更亮，树冠因此有通透感。
/** 二维值噪声（世界坐标上的大尺度色斑用） */
export const NOISE2_GLSL = `
float vnHash( vec2 p ) {
	vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
	p3 += dot( p3, p3.yzx + 33.33 );
	return fract( ( p3.x + p3.y ) * p3.z );
}
float vnoise2( vec2 p ) {
	vec2 i = floor( p ), f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	return mix( mix( vnHash( i ), vnHash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( vnHash( i + vec2( 0.0, 1.0 ) ), vnHash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}
`;
const FOLIAGE_PARS = `
#ifdef FOLIAGE
uniform vec3 uSunDirW;
uniform vec3 uSunCol;
` + NOISE2_GLSL + `
#endif
`;
// 植被的大尺度色相变化：一片深绿、一片黄绿，再叠一层细一些的斑驳；树篱和树冠不再是一整块均匀的绿
const FOLIAGE_COLOR = `
#ifdef FOLIAGE
{
	vec2 folP = vGiPos.xz + vGiPos.y * 0.7;
	float folA = vnoise2( folP * 0.17 );
	float folB = vnoise2( folP * 0.83 + 17.3 );
	diffuseColor.rgb *= mix( vec3( 0.72, 0.9, 0.74 ), vec3( 1.22, 1.08, 0.72 ), folA ) * ( 0.86 + 0.28 * folB );
}
#endif
`;
const FOLIAGE_FRAG = `
#if defined( FOLIAGE ) && defined( RE_Direct )
{
	vec3 folL = normalize( ( viewMatrix * vec4( uSunDirW, 0.0 ) ).xyz );
	float folBack = saturate( dot( - geometryNormal, folL ) );
	float folView = pow( saturate( dot( geometryViewDir, - folL ) ), 2.0 );
	float folThin = pow( 1.0 - saturate( dot( geometryNormal, geometryViewDir ) ), 2.0 );
	reflectedLight.directDiffuse += uSunCol * material.diffuseColor * vec3( 0.85, 1.0, 0.32 ) * ( ( 0.2 * folBack + 0.55 * folThin * folView ) * RECIPROCAL_PI );
}
#endif
`;

/** 给一个着色器对象打上 GI 补丁（非受光材质没有这些片段，会原样跳过） */
export function giPatch(sh) {
  const fs = sh.fragmentShader, vs = sh.vertexShader;
  if (!fs || !vs || !fs.includes('#include <lights_fragment_maps>') || !vs.includes('#include <project_vertex>')) return;
  // 已经单独接过云影的材质（cloudPatch）：云影的 uniform 与采样不要再加一遍，否则重复定义
  const pre = fs.includes('uniform sampler2D uCloudMap;');
  const prePool = fs.includes('uniform vec4 uPoolShadow;');
  const preAo = fs.includes('uniform vec4 uAoRect;');
  const preLg = fs.includes('uniform sampler2D uLgGrid;');
  const prePl = fs.includes('uniform vec4 uPlPos[ PL_N ];');
  const prePv = fs.includes('uniform vec4 uPvPos[ PV_N ];');
  const preBeam = fs.includes('uniform vec4 uBeamA[ BEAM_N ];');
  Object.assign(sh.uniforms, GI_U, CLOUD_U, POOL_SHADOW_U, AO_U, LAMP_U, FT_U, LAN_U, LG_U, PL_U, PV_U, BEAM_U);
  sh.vertexShader = vs
    .replace('#include <common>', '#include <common>\nvarying vec3 vGiPos;')
    .replace('#include <project_vertex>', '#include <project_vertex>\n' + GI_VERT);
  sh.fragmentShader = fs
    .replace('#include <common>', '#include <common>\nprecision highp sampler3D;\n' + GI_PARS + (pre ? '' : CLOUD_PARS) + (prePool ? '' : POOL_PARS) + (preAo ? '' : AO_PARS) + FOLIAGE_PARS + (preLg ? '' : LG_PARS) + (prePl ? '' : PL_PARS) + (prePv ? '' : PV_PARS) + (preBeam ? '' : BEAM_PARS))
    // 探针体已经包含了天空光（带遮挡）与反弹光，环境光的漫反射部分必须关掉，否则会算两遍
    .replace('iblIrradiance += getIBLIrradiance( geometryNormal );', 'iblIrradiance += getIBLIrradiance( geometryNormal ) * ( 1.0 - giParams.y );')
    .replace('#include <color_fragment>', '#include <color_fragment>\n' + FOLIAGE_COLOR)
    .replace('#include <lights_fragment_maps>', '#include <lights_fragment_maps>\n' + GI_FRAG + (pre ? '' : cloudFrag('vGiPos')) + (prePool ? '' : poolFrag('vGiPos')) + (preAo ? '' : aoFrag('vGiPos')) + FOLIAGE_FRAG + lgFrag('vGiPos') + plFrag('vGiPos') + pvFrag('vGiPos') + beamFrag('vGiPos'));
}

/** 给草叶这类自己改写了顶点着色器、拿不到 GI 补丁的材质单独接上云影与泳池接地阴影（顶点着色器需提供 vCloudPos） */
export function cloudPatch(sh) {
  Object.assign(sh.uniforms, CLOUD_U, POOL_SHADOW_U, AO_U, LAMP_U, FT_U, LAN_U, LG_U, PL_U, PV_U, BEAM_U);
  sh.fragmentShader = sh.fragmentShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vCloudPos;\n' + CLOUD_PARS + POOL_PARS + AO_PARS + LG_PARS + PL_PARS + PV_PARS + BEAM_PARS)
    .replace('#include <lights_fragment_maps>', '#include <lights_fragment_maps>\n' + cloudFrag('vCloudPos'))
    // 草叶自己的逆光提亮写在 lights_fragment_end 之后，接地阴影要接在它后面，整片草叶才一起变暗
    .replace('#include <lights_fragment_end>', '#include <lights_fragment_end>\n' + poolFrag('vCloudPos') + aoFrag('vCloudPos') + lgFrag('vCloudPos', 0.7) + plFrag('vCloudPos', 0.7) + pvFrag('vCloudPos', 0.7) + beamFrag('vCloudPos', 0.7)); // 草叶紧贴着灯，被照得比路面亮得多：压到七成
}

/** 给自己带 onBeforeCompile 的材质接上 GI（保留原有补丁与程序缓存键） */
export function wrapMaterial(m) {
  const own = Object.prototype.hasOwnProperty.call(m, 'onBeforeCompile');
  const prev = own ? m.onBeforeCompile : null;
  const key = Object.prototype.hasOwnProperty.call(m, 'customProgramCacheKey')
    ? m.customProgramCacheKey.call(m)
    : (prev ? prev.toString() : '');
  m.onBeforeCompile = function (sh, r) { if (prev) prev.call(this, sh, r); giPatch(sh); };
  m.customProgramCacheKey = () => key + '|gi';
  return m;
}

/** 全局安装：所有没有自定义 onBeforeCompile 的材质（合批材质、角色、道具……）自动获得 GI */
export function installGI() {
  const proto = THREE.Material.prototype;
  if (proto.onBeforeCompile.__gi) return;
  const base = proto.onBeforeCompile;
  const fn = function (sh, r) { base.call(this, sh, r); giPatch(sh); };
  fn.__gi = true;
  proto.onBeforeCompile = fn;
}

// ---------------------------------------------------------------- 核心烘焙

let _r = 0, _g = 0, _b = 0, _vis = 0, _kind = 0, _idx = -1, _sr = 0, _sg = 0, _sb = 0;

function fibDirs(n) {
  const out = new Float32Array(n * 3), ga = Math.PI * (3 - Math.sqrt(5));
  for (let k = 0; k < n; k++) {
    const y = 1 - (2 * k + 1) / n, r = Math.sqrt(Math.max(0, 1 - y * y)), a = k * ga;
    out[k * 3] = Math.cos(a) * r; out[k * 3 + 1] = y; out[k * 3 + 2] = Math.sin(a) * r;
  }
  return out;
}

/** 8 组随机旋转：相邻探针用不同的方向集合，采样噪声不会连成一片 */
function rotSet(n) {
  const out = [];
  let sd = 12345;
  const rnd = () => ((sd = (sd * 16807) % 2147483647) / 2147483647);
  const q = new THREE.Quaternion(), m = new THREE.Matrix4();
  for (let i = 0; i < n; i++) {
    const u1 = rnd(), u2 = rnd() * Math.PI * 2, u3 = rnd() * Math.PI * 2, a = Math.sqrt(1 - u1), b = Math.sqrt(u1);
    q.set(a * Math.sin(u2), a * Math.cos(u2), b * Math.sin(u3), b * Math.cos(u3));
    const e = m.makeRotationFromQuaternion(q).elements;
    out.push([e[0], e[4], e[8], e[1], e[5], e[9], e[2], e[6], e[10]]);
  }
  return out;
}

/** 天空辐亮度查表：4 圈仰角 × 8 个方位 + 天顶，方位角环绕、仰角夹紧 */
function skyL(g, dx, dy, dz) {
  const el = Math.asin(dy < 0 ? 0 : dy);
  let a = Math.atan2(dz, dx) * (SKY_AZ / (2 * Math.PI));
  if (a < 0) a += SKY_AZ;
  const a0 = Math.floor(a) % SKY_AZ, fa = a - Math.floor(a), a1 = (a0 + 1) % SKY_AZ;
  let e0 = 0;
  while (e0 < 3 && el > SKY_EL[e0 + 1]) e0++;
  const fe = Math.min(1, Math.max(0, (el - SKY_EL[e0]) / (SKY_EL[e0 + 1] - SKY_EL[e0])));
  const S = g.sky;
  const i00 = (e0 * SKY_AZ + a0) * 3, i01 = (e0 * SKY_AZ + a1) * 3, i10 = ((e0 + 1) * SKY_AZ + a0) * 3, i11 = ((e0 + 1) * SKY_AZ + a1) * 3;
  const w00 = (1 - fa) * (1 - fe), w01 = fa * (1 - fe), w10 = (1 - fa) * fe, w11 = fa * fe;
  _sr = S[i00] * w00 + S[i01] * w01 + S[i10] * w10 + S[i11] * w11;
  _sg = S[i00 + 1] * w00 + S[i01 + 1] * w01 + S[i10 + 1] * w10 + S[i11 + 1] * w11;
  _sb = S[i00 + 2] * w00 + S[i01 + 2] * w01 + S[i10 + 2] * w10 + S[i11 + 2] * w11;
}

/**
 * 从 (px,py,pz) 沿 (dx,dy,dz) 追踪一条光线，累计到达的辐亮度。
 * withB: 命中表面时加上二次反弹的辐亮度。结果写入 _r/_g/_b/_vis/_kind/_idx。
 */
function trace(g, px, py, pz, dx, dy, dz, withB) {
  const occ = g.occ, nx = g.nx, ny = g.ny, nz = g.nz, inv = 1 / CELL;
  const L = withB ? g.voxLB : g.voxL, GL = withB ? g.gLB : g.gL;
  const gx = (px - g.minX) * inv, gy = (py - g.minY) * inv, gz = (pz - g.minZ) * inv;
  let ix = gx | 0, iy = gy | 0, iz = gz | 0;
  const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1, sz = dz > 0 ? 1 : -1;
  const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy, adz = dz < 0 ? -dz : dz;
  const tdx = adx > 1e-9 ? CELL / adx : 1e30, tdy = ady > 1e-9 ? CELL / ady : 1e30, tdz = adz > 1e-9 ? CELL / adz : 1e30;
  let tmx = adx > 1e-9 ? (dx > 0 ? ix + 1 - gx : gx - ix) * tdx : 1e30;
  let tmy = ady > 1e-9 ? (dy > 0 ? iy + 1 - gy : gy - iy) * tdy : 1e30;
  let tmz = adz > 1e-9 ? (dz > 0 ? iz + 1 - gz : gz - iz) * tdz : 1e30;
  let T = 1, r = 0, gg = 0, b = 0, t = 0, kind = 0, idx = -1;
  for (let s = 0; s < 240; s++) {
    if (tmx < tmy) {
      if (tmx < tmz) { t = tmx; tmx += tdx; ix += sx; } else { t = tmz; tmz += tdz; iz += sz; }
    } else if (tmy < tmz) { t = tmy; tmy += tdy; iy += sy; } else { t = tmz; tmz += tdz; iz += sz; }
    if (t > MAXD) { if (dy < -1e-3) kind = 2; break; }
    if (iy < 0) { kind = 2; break; }
    if (iy >= ny) break;
    if (ix < 0 || ix >= nx || iz < 0 || iz >= nz) { if (dy < -1e-3) { t = py / -dy; kind = 2; } break; }
    const o = ix + nx * (iy + ny * iz), c = occ[o];
    if (c === 1) { const k = o * 3; r += T * L[k]; gg += T * L[k + 1]; b += T * L[k + 2]; kind = 1; idx = o; break; }
    if (c === 2) { const k = o * 3; r += T * L[k]; gg += T * L[k + 1]; b += T * L[k + 2]; T *= FOL_T; kind = 3; if (T < 0.02) break; }
  }
  if (kind === 2) {
    const gi = Math.floor((px + dx * t - g.minX) * inv), gk = Math.floor((pz + dz * t - g.minZ) * inv);
    if (gi >= 0 && gi < nx && gk >= 0 && gk < nz) {
      const k = (gi + nx * gk) * 3;
      r += T * GL[k]; gg += T * GL[k + 1]; b += T * GL[k + 2]; idx = gi + nx * gk;
    } else { r += T * g.grassL[0]; gg += T * g.grassL[1]; b += T * g.grassL[2]; }
  } else if (kind === 0) {
    skyL(g, dx, dy, dz);
    r += T * _sr; gg += T * _sg; b += T * _sb;
  }
  _r = r; _g = gg; _b = b; _vis = kind === 0 ? T : 0; _kind = kind; _idx = idx;
}

const _p = new THREE.Vector3(), _q = new THREE.Quaternion(), _s = new THREE.Vector3(), _m = new THREE.Matrix4(), _c = new THREE.Color();

export class GI {
  constructor() {
    this.minX = -51; this.minY = 0; this.minZ = -39;
    this.nx = 136; this.ny = 18; this.nz = 104; // 102 × 13.5 × 78 m
    const N = this.nx * this.ny * this.nz;
    this.occ = new Uint8Array(N);        // 0 空气 / 1 实心 / 2 树冠（半透）
    this.alb = new Float32Array(N * 3);  // 反照率（线性）
    this.voxL = this.voxLB = this.gL = this.gLB = null;
    this.grassL = [0, 0, 0];
    this.sky = null; this.esky = [0, 0, 0];
    this.groundFn = null; this.avg = {};
    this.dirs = fibDirs(RAYS); this.rots = rotSet(8);
    this.stats = { prims: 0, ms: 0, probes: 0, rays: 0, surf: 0 };
  }

  /** 贴图材质的「顶点色 × 贴图平均色」才是真正的反照率 */
  setAlbedoKinds(map) { this.avg = map || {}; }

  /** 地面反照率：fn(x, z, out[3]) 写入线性空间的 RGB */
  setGround(fn) { this.groundFn = fn; }

  /** 收集一个静态图元（只保留足够大的盒 / 球 / 圆柱；玻璃与自发光不参与遮挡） */
  add(geo, color, m, kind) {
    if (kind === 'glow' || kind === 'glass' || kind === 'cglass' || kind === 'winglow') return;
    const t = geo.type;
    if (t !== 'BoxGeometry' && t !== 'SphereGeometry' && t !== 'CylinderGeometry') return;
    m.decompose(_p, _q, _s);
    const sx = Math.abs(_s.x), sy = Math.abs(_s.y), sz = Math.abs(_s.z);
    let r = 0, hw, hh, hd;
    if (t === 'CylinderGeometry') {
      const pr = geo.parameters;
      r = Math.max(pr.radiusTop, pr.radiusBottom) * sx; hw = r; hh = 0.5 * sy; hd = r;
    } else { hw = 0.5 * sx; hh = 0.5 * sy; hd = 0.5 * sz; }
    const dims = [hw * 2, hh * 2, hd * 2].sort((a, b) => b - a);
    if (dims[0] < 1.0 || dims[1] < 0.5) return; // 栅栏、灯柱、花草、窗框之类的小物件不参与
    const e = _m.makeRotationFromQuaternion(_q).elements;
    const ehw = Math.max(hw, 0.5 * CELL), ehh = Math.max(hh, 0.5 * CELL), ehd = Math.max(hd, 0.5 * CELL);
    let ex, ey, ez;
    if (t === 'CylinderGeometry') {
      ex = (Math.abs(e[0]) + Math.abs(e[8])) * r + Math.abs(e[4]) * hh;
      ey = (Math.abs(e[1]) + Math.abs(e[9])) * r + Math.abs(e[5]) * hh;
      ez = (Math.abs(e[2]) + Math.abs(e[10])) * r + Math.abs(e[6]) * hh;
    } else { ex = ehw; ey = ehh; ez = ehd; }
    const { nx, ny, nz, minX, minY, minZ, occ, alb } = this;
    const i0 = Math.max(0, Math.floor((_p.x - ex - minX) / CELL)), i1 = Math.min(nx - 1, Math.floor((_p.x + ex - minX) / CELL));
    const j0 = Math.max(0, Math.floor((_p.y - ey - minY) / CELL)), j1 = Math.min(ny - 1, Math.floor((_p.y + ey - minY) / CELL));
    const k0 = Math.max(0, Math.floor((_p.z - ez - minZ) / CELL)), k1 = Math.min(nz - 1, Math.floor((_p.z + ez - minZ) / CELL));
    _c.set(color);
    const av = this.avg[kind];
    const ar = av ? _c.r * av.r : _c.r, ag = av ? _c.g * av.g : _c.g, ab = av ? _c.b * av.b : _c.b;
    const type = kind === 'hedge' && t === 'SphereGeometry' ? 2 : 1;
    const cx = _p.x, cy = _p.y, cz = _p.z;
    for (let k = k0; k <= k1; k++) for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const dx = minX + (i + 0.5) * CELL - cx, dy = minY + (j + 0.5) * CELL - cy, dz = minZ + (k + 0.5) * CELL - cz;
      const lx = (e[0] * dx + e[1] * dy + e[2] * dz) / sx, ly = (e[4] * dx + e[5] * dy + e[6] * dz) / sy, lz = (e[8] * dx + e[9] * dy + e[10] * dz) / sz;
      let inside;
      if (t === 'BoxGeometry') inside = Math.abs(lx) <= ehw / sx && Math.abs(ly) <= ehh / sy && Math.abs(lz) <= ehd / sz;
      else if (t === 'SphereGeometry') { const a = lx * sx / ehw, b = ly * sy / ehh, c = lz * sz / ehd; inside = a * a + b * b + c * c <= 1; }
      else {
        const pr = geo.parameters, yy = Math.min(0.5, Math.max(-0.5, ly));
        const rr = Math.max(pr.radiusBottom + (pr.radiusTop - pr.radiusBottom) * (yy + 0.5), 0.5 * CELL / sx);
        inside = Math.abs(ly) <= ehh / sy && lx * lx + lz * lz <= rr * rr;
      }
      if (!inside) continue;
      const o = i + nx * (j + ny * k);
      if (occ[o] === 1) continue; // 实心优先
      occ[o] = type; alb[o * 3] = ar; alb[o * 3 + 1] = ag; alb[o * 3 + 2] = ab;
    }
    this.stats.prims++;
  }

  /** 用一个小相机朝 33 个方向拍天空，把辐亮度存成查找表（与烘焙环境光贴图用的是同一片天空） */
  captureSky(renderer, scene) {
    const N = 8, buf = new Uint16Array(N * N * 4), out = [];
    const rt = new THREE.WebGLRenderTarget(N, N, { type: THREE.HalfFloatType, depthBuffer: false });
    const cam = new THREE.PerspectiveCamera(12, 1, 0.1, 50000);
    cam.position.set(0, 2, 0);
    const prev = renderer.getRenderTarget();
    const dirs = [];
    for (let e = 0; e < 4; e++) for (let a = 0; a < SKY_AZ; a++) {
      const el = SKY_EL[e], az = (a * Math.PI * 2) / SKY_AZ;
      dirs.push([Math.cos(el) * Math.cos(az), Math.sin(el), Math.cos(el) * Math.sin(az)]);
    }
    dirs.push([0, 1, 0]);
    for (const d of dirs) {
      cam.lookAt(d[0], 2 + d[1], d[2]);
      renderer.setRenderTarget(rt);
      renderer.render(scene, cam);
      renderer.readRenderTargetPixels(rt, 0, 0, N, N, buf);
      let r = 0, g = 0, b = 0;
      for (let i = 0; i < N * N; i++) { r += THREE.DataUtils.fromHalfFloat(buf[i * 4]); g += THREE.DataUtils.fromHalfFloat(buf[i * 4 + 1]); b += THREE.DataUtils.fromHalfFloat(buf[i * 4 + 2]); }
      out.push(r / (N * N), g / (N * N), b / (N * N));
    }
    renderer.setRenderTarget(prev);
    rt.dispose();
    this.setSky(out);
  }

  /** 天空辐亮度表：传入 33 个采样（4 圈仰角 × 8 方位 + 天顶），展开成 5 圈 × 8 方位 × RGB */
  setSky(samples) {
    const S = this.sky = new Float32Array(SKY_EL.length * SKY_AZ * 3);
    for (let i = 0; i < 4; i++) for (let a = 0; a < SKY_AZ; a++) for (let c = 0; c < 3; c++) S[(i * SKY_AZ + a) * 3 + c] = samples[(i * SKY_AZ + a) * 3 + c];
    for (let a = 0; a < SKY_AZ; a++) for (let c = 0; c < 3; c++) S[(4 * SKY_AZ + a) * 3 + c] = samples[32 * 3 + c];
    let r = 0, g = 0, b = 0, w = 0;
    for (let i = 0; i < SKY_EL.length; i++) {
      const c = Math.cos(SKY_EL[i]);
      for (let a = 0; a < SKY_AZ; a++) { const k = (i * SKY_AZ + a) * 3; r += S[k] * c; g += S[k + 1] * c; b += S[k + 2] * c; w += c; }
    }
    this.esky = [(Math.PI * r) / w, (Math.PI * g) / w, (Math.PI * b) / w]; // 水平面接收的天空辐照度
  }

  /** 烘焙：sunDir 为指向太阳的单位向量，sunE 为垂直入射时的太阳辐照度（颜色 × 强度） */
  bake({ sunDir, sunE }) {
    if (!this.sky || !this.groundFn) return false;
    const t0 = performance.now();
    const { nx, ny, nz, minX, minY, minZ, occ, alb } = this, N = nx * ny * nz, inv = 1 / CELL;
    const SX = sunDir.x, SY = sunDir.y, SZ = sunDir.z;
    const er = sunE.r, eg = sunE.g, eb = sunE.b, kr = this.esky[0], kg = this.esky[1], kb = this.esky[2];

    // 占用光线：返回到达 maxT 之前的透过率（实心 → 0）
    const occRay = (x, y, z, dx, dy, dz, maxT) => {
      const gx = (x - minX) * inv, gy = (y - minY) * inv, gz = (z - minZ) * inv;
      let ix = gx | 0, iy = gy | 0, iz = gz | 0, T = 1, t = 0;
      const sx = dx > 0 ? 1 : -1, sy = dy > 0 ? 1 : -1, sz = dz > 0 ? 1 : -1;
      const adx = dx < 0 ? -dx : dx, ady = dy < 0 ? -dy : dy, adz = dz < 0 ? -dz : dz;
      const tdx = adx > 1e-9 ? CELL / adx : 1e30, tdy = ady > 1e-9 ? CELL / ady : 1e30, tdz = adz > 1e-9 ? CELL / adz : 1e30;
      let tmx = adx > 1e-9 ? (dx > 0 ? ix + 1 - gx : gx - ix) * tdx : 1e30;
      let tmy = ady > 1e-9 ? (dy > 0 ? iy + 1 - gy : gy - iy) * tdy : 1e30;
      let tmz = adz > 1e-9 ? (dz > 0 ? iz + 1 - gz : gz - iz) * tdz : 1e30;
      for (let s = 0; s < 160; s++) {
        if (tmx < tmy) {
          if (tmx < tmz) { t = tmx; tmx += tdx; ix += sx; } else { t = tmz; tmz += tdz; iz += sz; }
        } else if (tmy < tmz) { t = tmy; tmy += tdy; iy += sy; } else { t = tmz; tmz += tdz; iz += sz; }
        if (t > maxT) return T;
        if (iy < 0) return 0;
        if (iy >= ny || ix < 0 || ix >= nx || iz < 0 || iz >= nz) return T;
        const c = occ[ix + nx * (iy + ny * iz)];
        if (c === 1) return 0;
        if (c === 2) { T *= FOL_T; if (T < 0.02) return 0; }
      }
      return T;
    };
    // 天空可见度：法线方向 + 周围 6 条 55° 方向
    const skyVis = (x, y, z, ax, ay, az) => {
      let ux, uy, uz;
      if (Math.abs(ay) < 0.9) { ux = az; uy = 0; uz = -ax; } else { ux = 1; uy = 0; uz = 0; }
      const l = Math.hypot(ux, uy, uz); ux /= l; uy /= l; uz /= l;
      const vx = ay * uz - az * uy, vy = az * ux - ax * uz, vz = ax * uy - ay * ux;
      let s = occRay(x, y, z, ax, ay, az, 16);
      for (let a = 0; a < 6; a++) {
        const c = Math.cos((a * Math.PI) / 3), sn = Math.sin((a * Math.PI) / 3);
        s += occRay(x, y, z, ax * 0.57 + (ux * c + vx * sn) * 0.82, ay * 0.57 + (uy * c + vy * sn) * 0.82, az * 0.57 + (uz * c + vz * sn) * 0.82, 16);
      }
      return s / 7;
    };

    // ---- 1. 表面体素：法线、太阳 / 天空可见度、直射辐亮度 ----
    const nrm = new Float32Array(N * 3), surf = new Uint8Array(N), L = this.voxL = new Float32Array(N * 3);
    const D = new Float32Array(N * 3); // 已经算进 L 的直射 + 天空辐照度（÷π），二次反弹时不能重复计算
    const NB = [[1, 0, 0], [-1, 0, 0], [0, 1, 0], [0, -1, 0], [0, 0, 1], [0, 0, -1]];
    let nSurf = 0;
    for (let k = 0; k < nz; k++) for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const o = i + nx * (j + ny * k), c = occ[o];
      if (!c) continue;
      let ax = 0, ay = 0, az = 0;
      if (c === 2) ay = 1;
      else {
        for (let d = 0; d < 6; d++) {
          const jx = i + NB[d][0], jy = j + NB[d][1], jz = k + NB[d][2];
          if (jy < 0) continue; // 地面以下算实心
          if (jx < 0 || jx >= nx || jz < 0 || jz >= nz || jy >= ny || occ[jx + nx * (jy + ny * jz)] === 0) { ax += NB[d][0]; ay += NB[d][1]; az += NB[d][2]; }
        }
        const l = Math.hypot(ax, ay, az);
        if (l < 1e-6) continue; // 内部体素：光线到不了
        ax /= l; ay /= l; az /= l;
      }
      surf[o] = 1; nSurf++;
      const q = o * 3, off = c === 2 ? 0 : 0.5 * CELL;
      nrm[q] = ax; nrm[q + 1] = ay; nrm[q + 2] = az;
      const x = minX + (i + 0.5) * CELL + ax * off, y = minY + (j + 0.5) * CELL + ay * off, z = minZ + (k + 0.5) * CELL + az * off;
      const sv = occRay(x, y, z, SX, SY, SZ, 90), kv = skyVis(x, y, z, ax, ay, az);
      let ndl = c === 2 ? 0.55 : Math.max(0, ax * SX + ay * SY + az * SZ); // 树冠按叶片散射处理
      D[q] = (er * ndl * sv + kr * kv) / Math.PI; D[q + 1] = (eg * ndl * sv + kg * kv) / Math.PI; D[q + 2] = (eb * ndl * sv + kb * kv) / Math.PI;
      L[q] = alb[q] * D[q]; L[q + 1] = alb[q + 1] * D[q + 1]; L[q + 2] = alb[q + 2] * D[q + 2];
    }

    // ---- 2. 地面格点 ----
    const G = nx * nz, gAlb = new Float32Array(G * 3), gL = this.gL = new Float32Array(G * 3), gD = new Float32Array(G * 3), tmp = [0, 0, 0];
    for (let k = 0; k < nz; k++) for (let i = 0; i < nx; i++) {
      const g = i + nx * k, x = minX + (i + 0.5) * CELL, z = minZ + (k + 0.5) * CELL, q = g * 3;
      this.groundFn(x, z, tmp);
      gAlb[q] = tmp[0]; gAlb[q + 1] = tmp[1]; gAlb[q + 2] = tmp[2];
      const sv = occRay(x, 0.06, z, SX, SY, SZ, 90), kv = skyVis(x, 0.06, z, 0, 1, 0);
      gD[q] = (er * SY * sv + kr * kv) / Math.PI; gD[q + 1] = (eg * SY * sv + kg * kv) / Math.PI; gD[q + 2] = (eb * SY * sv + kb * kv) / Math.PI;
      gL[q] = tmp[0] * gD[q]; gL[q + 1] = tmp[1] * gD[q + 1]; gL[q + 2] = tmp[2] * gD[q + 2];
    }
    this.groundFn(1e5, 1e5, tmp); // 网格之外一律是草地
    this.grassL = [tmp[0] * (er * SY + kr) / Math.PI, tmp[1] * (eg * SY + kg) / Math.PI, tmp[2] * (eb * SY + kb) / Math.PI];

    // ---- 3. 第一遍采集：天空 + 太阳直射 + 天空光照亮的表面 ----
    const np = NPX * NPY * NPZ, dirs = this.dirs, rots = this.rots;
    const A0 = new Float32Array(np * 3), A1 = new Float32Array(np * 9), VIS = new Float32Array(np);
    const hk = new Uint8Array(np * RAYS), hi = new Int32Array(np * RAYS), ok = new Uint8Array(np);
    const a1 = new Float64Array(9);
    const gather = (second) => {
      for (let p = 0; p < np; p++) {
        if (!ok[p]) continue;
        const px = PX0 + (p % NPX) * PS, py = PY0 + (((p / NPX) | 0) % NPY) * PYS, pz = PZ0 + ((p / (NPX * NPY)) | 0) * PS;
        const R = rots[p % rots.length], base = p * RAYS;
        let a0r = 0, a0g = 0, a0b = 0, v = 0, nu = 0;
        a1.fill(0);
        for (let k = 0; k < RAYS; k++) {
          const k3 = k * 3, d0 = dirs[k3], d1 = dirs[k3 + 1], d2 = dirs[k3 + 2];
          const dx = R[0] * d0 + R[1] * d1 + R[2] * d2, dy = R[3] * d0 + R[4] * d1 + R[5] * d2, dz = R[6] * d0 + R[7] * d1 + R[8] * d2;
          let r, g, b;
          const kind = hk[base + k];
          if (kind === 3) { trace(this, px, py, pz, dx, dy, dz, true); r = _r; g = _g; b = _b; }
          else if (second && kind === 1) { const q = hi[base + k] * 3; r = this.voxLB[q]; g = this.voxLB[q + 1]; b = this.voxLB[q + 2]; }
          else if (second && kind === 2) {
            const id = hi[base + k];
            if (id >= 0) { const q = id * 3; r = this.gLB[q]; g = this.gLB[q + 1]; b = this.gLB[q + 2]; } else { r = this.grassL[0]; g = this.grassL[1]; b = this.grassL[2]; }
          } else {
            trace(this, px, py, pz, dx, dy, dz, false); r = _r; g = _g; b = _b;
            if (!second) { hk[base + k] = _kind; hi[base + k] = _idx; if (dy > 0) { nu++; v += _vis; } }
          }
          a0r += r; a0g += g; a0b += b;
          a1[0] += r * dx; a1[1] += r * dy; a1[2] += r * dz;
          a1[3] += g * dx; a1[4] += g * dy; a1[5] += g * dz;
          a1[6] += b * dx; a1[7] += b * dy; a1[8] += b * dz;
        }
        const s = 1 / RAYS, s3 = 3 / RAYS, q = p * 3, q9 = p * 9;
        A0[q] = a0r * s; A0[q + 1] = a0g * s; A0[q + 2] = a0b * s;
        for (let j = 0; j < 9; j++) A1[q9 + j] = a1[j] * s3;
        if (!second) VIS[p] = nu ? v / nu : 0;
      }
    };
    for (let p = 0; p < np; p++) {
      const px = PX0 + (p % NPX) * PS, py = PY0 + (((p / NPX) | 0) % NPY) * PYS, pz = PZ0 + ((p / (NPX * NPY)) | 0) * PS;
      const o = Math.floor((px - minX) * inv) + nx * (Math.floor((py - minY) * inv) + ny * Math.floor((pz - minZ) * inv));
      ok[p] = occ[o] === 1 ? 0 : 1;
    }
    gather(false);

    // ---- 4. 二次反弹：表面再接收一次探针辐照度 ----
    const sampleP = (x, y, z, ax, ay, az, out) => {
      let fx = (x - PX0) / PS, fy = (y - PY0) / PYS, fz = (z - PZ0) / PS;
      fx = fx < 0 ? 0 : fx > NPX - 1 ? NPX - 1 : fx; fy = fy < 0 ? 0 : fy > NPY - 1 ? NPY - 1 : fy; fz = fz < 0 ? 0 : fz > NPZ - 1 ? NPZ - 1 : fz;
      const x0 = Math.min(NPX - 2, fx | 0), y0 = Math.min(NPY - 2, fy | 0), z0 = Math.min(NPZ - 2, fz | 0);
      const tx = fx - x0, ty = fy - y0, tz = fz - z0;
      let r = 0, g = 0, b = 0;
      for (let c = 0; c < 8; c++) {
        const ox = c & 1, oy = (c >> 1) & 1, oz = (c >> 2) & 1;
        const w = (ox ? tx : 1 - tx) * (oy ? ty : 1 - ty) * (oz ? tz : 1 - tz);
        if (w < 1e-6) continue;
        const p = x0 + ox + NPX * (y0 + oy + NPY * (z0 + oz)), q = p * 3, q9 = p * 9;
        r += w * (A0[q] + (P2 / Math.PI) * (A1[q9] * ax + A1[q9 + 1] * ay + A1[q9 + 2] * az));
        g += w * (A0[q + 1] + (P2 / Math.PI) * (A1[q9 + 3] * ax + A1[q9 + 4] * ay + A1[q9 + 5] * az));
        b += w * (A0[q + 2] + (P2 / Math.PI) * (A1[q9 + 6] * ax + A1[q9 + 7] * ay + A1[q9 + 8] * az));
      }
      out[0] = r; out[1] = g; out[2] = b;
    };
    const LB = this.voxLB = new Float32Array(L), gLB = this.gLB = new Float32Array(gL), s3 = [0, 0, 0];
    for (let o = 0; o < N; o++) {
      if (!surf[o]) continue;
      const q = o * 3;
      sampleP(minX + ((o % nx) + 0.5) * CELL + nrm[q] * 0.5, minY + ((((o / nx) | 0) % ny) + 0.5) * CELL + nrm[q + 1] * 0.5, minZ + (((o / (nx * ny)) | 0) + 0.5) * CELL + nrm[q + 2] * 0.5, nrm[q], nrm[q + 1], nrm[q + 2], s3);
      LB[q] += alb[q] * Math.max(0, s3[0] - D[q]); LB[q + 1] += alb[q + 1] * Math.max(0, s3[1] - D[q + 1]); LB[q + 2] += alb[q + 2] * Math.max(0, s3[2] - D[q + 2]);
    }
    for (let g = 0; g < G; g++) {
      const q = g * 3;
      sampleP(minX + ((g % nx) + 0.5) * CELL, 0.45, minZ + (((g / nx) | 0) + 0.5) * CELL, 0, 1, 0, s3);
      gLB[q] += gAlb[q] * Math.max(0, s3[0] - gD[q]); gLB[q + 1] += gAlb[q + 1] * Math.max(0, s3[1] - gD[q + 1]); gLB[q + 2] += gAlb[q + 2] * Math.max(0, s3[2] - gD[q + 2]);
    }
    gather(true);

    // ---- 5. 落在实心物体内部的探针：用周围有效探针的平均值填上，避免墙面上出现黑斑 ----
    for (let pass = 0; pass < 8; pass++) {
      const fill = [];
      for (let p = 0; p < np; p++) {
        if (ok[p]) continue;
        const ix = p % NPX, iy = ((p / NPX) | 0) % NPY, iz = (p / (NPX * NPY)) | 0;
        let n = 0; const acc = new Float64Array(13);
        for (let dz = -1; dz <= 1; dz++) for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const jx = ix + dx, jy = iy + dy, jz = iz + dz;
          if (jx < 0 || jx >= NPX || jy < 0 || jy >= NPY || jz < 0 || jz >= NPZ) continue;
          const q = jx + NPX * (jy + NPY * jz);
          if (!ok[q]) continue;
          for (let t = 0; t < 3; t++) acc[t] += A0[q * 3 + t];
          for (let t = 0; t < 9; t++) acc[3 + t] += A1[q * 9 + t];
          acc[12] += VIS[q]; n++;
        }
        if (n) fill.push([p, acc, n]);
      }
      if (!fill.length) break;
      for (const [p, acc, n] of fill) {
        for (let t = 0; t < 3; t++) A0[p * 3 + t] = acc[t] / n;
        for (let t = 0; t < 9; t++) A1[p * 9 + t] = acc[3 + t] / n;
        VIS[p] = acc[12] / n; ok[p] = 1;
      }
    }

    // ---- 6. 打包成 3D 纹理 ----
    const h = THREE.DataUtils.toHalfFloat;
    const tR = new Uint16Array(np * 4), tG = new Uint16Array(np * 4), tB = new Uint16Array(np * 4), tV = new Uint16Array(np);
    for (let p = 0; p < np; p++) {
      const q = p * 3, q9 = p * 9, o = p * 4;
      tR[o] = h(A0[q]); tR[o + 1] = h(A1[q9]); tR[o + 2] = h(A1[q9 + 1]); tR[o + 3] = h(A1[q9 + 2]);
      tG[o] = h(A0[q + 1]); tG[o + 1] = h(A1[q9 + 3]); tG[o + 2] = h(A1[q9 + 4]); tG[o + 3] = h(A1[q9 + 5]);
      tB[o] = h(A0[q + 2]); tB[o + 1] = h(A1[q9 + 6]); tB[o + 2] = h(A1[q9 + 7]); tB[o + 3] = h(A1[q9 + 8]);
      tV[p] = h(VIS[p]);
    }
    const mk = (data, ch) => {
      const t = new THREE.Data3DTexture(data, NPX, NPY, NPZ);
      t.format = ch === 1 ? THREE.RedFormat : THREE.RGBAFormat;
      t.type = THREE.HalfFloatType;
      t.minFilter = t.magFilter = THREE.LinearFilter;
      t.wrapS = t.wrapT = t.wrapR = THREE.ClampToEdgeWrapping;
      t.unpackAlignment = 1;
      t.needsUpdate = true;
      return t;
    };
    for (const k of ['giTexR', 'giTexG', 'giTexB', 'giTexV']) if (GI_U[k].value) GI_U[k].value.dispose();
    GI_U.giTexR.value = mk(tR, 4); GI_U.giTexG.value = mk(tG, 4); GI_U.giTexB.value = mk(tB, 4); GI_U.giTexV.value = mk(tV, 1);
    GI_U.giParams.value.y = 1;
    this.stats.ms = performance.now() - t0;
    this.stats.probes = np; this.stats.rays = np * RAYS; this.stats.surf = nSurf;
    this.A0 = A0; this.A1 = A1; this.VIS = VIS;
    return true;
  }

  /** 调试 / 测试：在世界坐标处按法线取辐照度（与着色器里的公式一致） */
  irradianceAt(x, y, z, ax, ay, az, out) {
    const A0 = this.A0, A1 = this.A1;
    if (!A0) return false;
    let fx = (x - PX0) / PS, fy = (y - PY0) / PYS, fz = (z - PZ0) / PS;
    fx = fx < 0 ? 0 : fx > NPX - 1 ? NPX - 1 : fx; fy = fy < 0 ? 0 : fy > NPY - 1 ? NPY - 1 : fy; fz = fz < 0 ? 0 : fz > NPZ - 1 ? NPZ - 1 : fz;
    const x0 = Math.min(NPX - 2, fx | 0), y0 = Math.min(NPY - 2, fy | 0), z0 = Math.min(NPZ - 2, fz | 0);
    const tx = fx - x0, ty = fy - y0, tz = fz - z0;
    const acc = [0, 0, 0];
    for (let c = 0; c < 8; c++) {
      const ox = c & 1, oy = (c >> 1) & 1, oz = (c >> 2) & 1;
      const w = (ox ? tx : 1 - tx) * (oy ? ty : 1 - ty) * (oz ? tz : 1 - tz);
      const p = x0 + ox + NPX * (y0 + oy + NPY * (z0 + oz)), q = p * 3, q9 = p * 9;
      for (let t = 0; t < 3; t++) acc[t] += w * (Math.PI * A0[q + t] + P2 * (A1[q9 + t * 3] * ax + A1[q9 + t * 3 + 1] * ay + A1[q9 + t * 3 + 2] * az));
    }
    out[0] = acc[0]; out[1] = acc[1]; out[2] = acc[2];
    return true;
  }

  /** 天空可见度（0~1），用于测试与调试 */
  skyVisAt(x, y, z) {
    const x0 = Math.round((x - PX0) / PS), y0 = Math.round((y - PY0) / PYS), z0 = Math.round((z - PZ0) / PS);
    if (x0 < 0 || x0 >= NPX || y0 < 0 || y0 >= NPY || z0 < 0 || z0 >= NPZ) return 1;
    return this.VIS[x0 + NPX * (y0 + NPY * z0)];
  }

  setIntensity(v) { GI_U.giParams.value.x = v; }
  /** 临时开关（对比截图 / 调试用）：关闭后退回原来的环境光漫反射 */
  setOn(on) { GI_U.giParams.value.y = on ? 1 : 0; }
  get intensity() { return GI_U.giParams.value.x; }
}

export const GI_GRID = { CELL, PS, PYS, PX0, PY0, PZ0, NPX, NPY, NPZ, RAYS };
