// 天空与云。
// 云是体积云：云层是一块有厚度的板（云底到云顶），板里每个位置有一个「云量」，云量沿竖直方向收束成圆鼓鼓的团块。
// 加载时分三步烘焙成立方体贴图，之后每帧天空只取一次样：
//   1. 密度场：云量（域扭曲的梯度噪声定云团 + Worley 噪声做菜花状团块）烘进一张 R8 立方体贴图；
//   2. 光照：沿每条视线穿过云层做光线步进，每一步再朝太阳方向步进几次算自遮挡，累加出这条视线上的散射光与遮挡率
//      （颜色开方编码后存进 RGBA8）。云顶被太阳照亮，云底与背光面落在自己的影子里，团块之间有明暗交界，
//      所以从地面仰视也能看出云的厚度；
//   3. 模糊：3×3 高斯，把步进抖动留下的颗粒抹平。
// 没有渲染器或烘焙失败时，退回天空贴图（uSkyMix）或 three 自带的程序化云。
import * as THREE from 'three';

/** 天空的蓝色渐变（线性空间，数值按色调映射后的观感调过）：地平线淡、天顶深。天空穹顶与玻璃倒影共用 */
export const SKY_BLUE_GLSL = `
vec3 skyBlue( float el ) {
	vec3 b = mix( vec3( 0.30, 0.58, 1.0 ), vec3( 0.04, 0.23, 0.92 ), smoothstep( 0.03, 0.28, el ) );
	b = mix( b, vec3( 0.010, 0.145, 0.86 ), smoothstep( 0.22, 0.6, el ) );
	return mix( b, vec3( 0.005, 0.09, 0.68 ), smoothstep( 0.55, 1.0, el ) );
}`;

/** Preetham 模型的原始辐亮度比场景其它部分高一个量级，用它统一缩放到与太阳光同一曝光档位 */
export const SKY_EXPOSURE = 0.15;

/** 云的外形与光照参数（调试用：可在控制台里改完后调用 world.cloudRebake(...) 重新烘焙） */
export const CLOUD_P = {
  // ---- 外形：云层平面上的云量 ----
  th: 0.06, // 覆盖阈值：越大云越少
  F: 4.0, // 云团频率（云层平面坐标）
  lf: 15.0, // 团块频率
  warp: 0.06, // 域扭曲强度
  lumpK: 0.5, // 团块强度：云体由大尺度噪声定形，团块只在表面鼓出起伏（太大云会被切碎成一粒粒小尖塔）
  detK: 0.02, // 絮状细节
  thick: 2.5, // 云量增益
  scale: 0.22, // 云层平面坐标的尺度（越大云越小）
  off: [0.13, 0.41],
  // ---- 天气：植物方（西）是晴天，僵尸方（东）雨过天晴 ----
  wxN: [0.97, 0.24], // 分界线的法线（云层平面坐标，指向僵尸方）
  wxA: 1.2, wxB: 1.75, // 沿法线从晴天过渡到雨后的距离：分界推到东边低空，喷泉上空放晴
  sunWx: 1.0, sunWxR: [0.55, 0.95], // 太阳周围单独一片乌云：强度、从内半径到外半径渐隐（云层平面坐标）
  bankTh: 0.17, bankGain: 2.1, // 云堤：覆盖门槛的相反数（越大云越连片）、云量增益（越小云顶越起伏）
  bankSun: 0.9, bankAmb: 1.2, bankTop: 0.5, // 云堤压暗：直射光压暗多少、天光随高度回升多少、云顶少压暗多少
  patchSun: 0.6, // 太阳周围那片乌云：云体中上部的直射光压暗多少
  thFair: 0.10, // 晴天一侧的覆盖阈值（越大云越少）
  thStorm: 0.0, // 雨后一侧的覆盖阈值（越小云越多）：留出缝隙，阳光才透得下来
  thickFair: 2.5, // 晴天一侧的云量增益
  thickStorm: 4.6, // 雨后一侧的云量增益（云体更厚、云顶更高）
  ambStorm: [0.07, 0.08, 0.105], // 雨后一侧云底的天光（更暗、更灰）
  // ---- 丁达尔光束：从地面到云底这一段水雾里，被阳光照到的部分（烘进同一张立方体贴图） ----
  sunHole: 0.5, sunHoleR: 0.05, // 太阳方向上留一个很小的云洞：日面从洞里露出来（云层平面坐标）
  rayK: 0.55, // 光束强度（整段水雾都被照亮时的亮度）
  rayG: 0.6, // 前向散射：逆光看光束更亮
  rayIso: 0.15, // 各向同性的底：偏离太阳方向时光束也不会完全消失
  raySoft: 0.5, // 云影边缘的柔和程度（云量的开方编码 0 ~ 1）
  rayH: 1.0, // 水雾的厚度（云底高度 = 1）：贴着地面更浓
  rayR: 0.6, // 只算太阳落点周围这么远（云底平面坐标）以内的水雾：云缝下面的那一段空气
  // 太阳附近的碎云缝：按 Worley 噪声在云底上开小孔（云量烘焙里做，光束积分时自然就成了遮挡）
  gapTh: [0.90, 0.98], // 孔的阈值（1 - 到特征点距离的平方）
  gapF: 24, // 孔的密度（云层噪声坐标）
  gapK: 0.6, // 孔的强度（云量被压下去多少）
  gapR: 0.45, // 只在太阳落点周围这么远（云层平面坐标）以内开孔
  plateK: 0.2, // 太阳周围补一层云（只填空隙；0 = 不补，只在已有的云上开孔）
  raySteps: 32,
  // ---- 体积：云层的厚度与光照 ----
  y0: 1.0, // 云底高度（相机在原点；云层平面里 1 个单位对应的长度）
  y1: 1.4, // 云顶高度（云层厚度 = 云底高度的 40%：太厚的话，从地面仰视时云的侧壁会被透视拉成指向天顶的竖条）
  profK: 0.95, // 穹形剖面：云顶高度正比于云量（云团边缘陡、云心平，圆鼓鼓的）
  profBase: 0.02, // 云底需要的云量
  profB: 0.2, // 云底一圈的收圆（云底不是一刀切）
  densK: 30.0, // 云量 → 密度的增益（越大云的边缘越利落）
  sigma: 12.0, // 消光系数（每单位长度）
  sunK: 0.9, // 阳光在云里的衰减（越小云越透亮）
  multi: 0.22, // 多次散射的近似：让云体内部不至于发黑
  step: 0.03, // 视线方向的步长（世界单位）
  steps: 64, // 视线方向的最大步数
  rays: 2, // 每个纹素追几条视线（错开半步，颗粒更少）
  light: 5, // 朝太阳方向取几次样算自遮挡
  sunCol: [1.22, 1.14, 0.98], // 直射阳光
  ambTop: [0.40, 0.45, 0.56], // 云顶一侧的天光
  ambBot: [0.20, 0.27, 0.46], // 云底一侧的天光（更暗、更蓝）
};

const HASH_GLSL = `
vec2 skyHash2( vec2 p ) {
	vec3 p3 = fract( vec3( p.xyx ) * vec3( 0.1031, 0.1030, 0.0973 ) );
	p3 += dot( p3, p3.yzx + 33.33 );
	return fract( ( p3.xx + p3.yz ) * p3.zy );
}`;

const NOISE_GLSL = HASH_GLSL + `
// 梯度噪声：约 -0.7 ~ 0.7
float skyGNoise( vec2 p ) {
	vec2 i = floor( p ), f = fract( p );
	vec2 u = f * f * f * ( f * ( f * 6.0 - 15.0 ) + 10.0 );
	float a = dot( skyHash2( i ) * 2.0 - 1.0, f );
	float b = dot( skyHash2( i + vec2( 1.0, 0.0 ) ) * 2.0 - 1.0, f - vec2( 1.0, 0.0 ) );
	float c = dot( skyHash2( i + vec2( 0.0, 1.0 ) ) * 2.0 - 1.0, f - vec2( 0.0, 1.0 ) );
	float d = dot( skyHash2( i + vec2( 1.0, 1.0 ) ) * 2.0 - 1.0, f - vec2( 1.0, 1.0 ) );
	return mix( mix( a, b, u.x ), mix( c, d, u.x ), u.y );
}
// Worley 噪声：1 - 到最近特征点的距离的平方（特征点处为 1）。抛物面圆顶：顶上平滑、团块之间有折痕，
// 再开方之后正好是一颗颗半球形的鼓包
float skyWorley( vec2 p ) {
	vec2 i = floor( p ), f = fract( p );
	float d = 8.0;
	for ( int y = - 1; y <= 1; y ++ ) for ( int x = - 1; x <= 1; x ++ ) {
		vec2 g = vec2( float( x ), float( y ) );
		vec2 r = g + skyHash2( i + g ) - f;
		d = min( d, dot( r, r ) );
	}
	return max( 1.0 - d, 0.0 );
}
// 小于一个纹素的细节淡掉（地平线附近云被压得很扁，不出噪点）
float skyBand( float fr, float fp ) { return 1.0 - smoothstep( 0.3, 0.75, fp * fr ); }
uniform vec4 uCloudA; // x 覆盖阈值 y 云团频率 z 团块频率 w 域扭曲
uniform vec4 uCloudB; // x 团块强度 y 絮状细节 z 保留 w 云量增益
// p：云层平面坐标；fp：一个纹素对应的平面跨度。返回「云量」，大于阈值的地方是云
float cloudField( vec2 p, float fp ) {
	float F = uCloudA.y, lf = uCloudA.z;
	// 域扭曲：打散噪声的网格感，云团轮廓更自然
	vec2 wv = vec2( skyGNoise( p * F * 0.55 + vec2( 3.1, 7.7 ) ), skyGNoise( p * F * 0.55 + vec2( - 5.3, 1.9 ) ) );
	vec2 q = p + wv * uCloudA.w;
	// 大尺度：哪里有云团
	float big = 0.0, amp = 0.6, fr = F;
	for ( int i = 0; i < 3; i ++ ) {
		big += amp * skyBand( fr, fp ) * skyGNoise( q * fr + float( i ) * 19.7 );
		amp *= 0.45; fr *= 2.07;
	}
	// 团块：菜花状的圆弧
	float lump = 0.58 * skyBand( lf, fp ) * skyWorley( q * lf )
		+ 0.28 * skyBand( lf * 2.13, fp ) * skyWorley( q * lf * 2.13 + 7.3 )
		+ 0.14 * skyBand( lf * 4.31, fp ) * skyWorley( q * lf * 4.31 + 3.1 );
	float s = big + ( lump - 0.70 ) * uCloudB.x;
	// 絮状细节：把边缘咬出小缺口
	float det = skyGNoise( q * lf * 8.0 + 1.7 ) * 0.6 + skyGNoise( q * lf * 17.0 + 5.3 ) * 0.4;
	s -= ( 0.5 + det * skyBand( lf * 8.0, fp ) ) * uCloudB.y;
	return s;
}
`;

// 天气分区：云层平面坐标 pp（= dir.xz / ( dir.y + 0.12 )）。东侧低空是雨后的云堤（沿分界线法线从晴天过渡过来），
// 太阳周围另有一片乌云（阳光从它的缝隙里透下来）
const WX_GLSL = `
uniform vec4 uWx;  // xy 分界线法线 zw 过渡带
uniform vec4 uWxT; // x 晴天阈值 y 雨后阈值 z 晴天增益 w 雨后增益
uniform vec4 uWxH; // xy 太阳方向在云层平面上的位置 z 云洞强度 w 云洞半径
uniform vec4 uWxG; // 碎云缝：x y 阈值 z 密度 w 强度
uniform float uWxN; // 碎云缝的作用半径
uniform float uWxP; // 太阳周围补云的强度
uniform vec4 uWxS; // 太阳周围那片乌云：x 强度 y 内半径 z 外半径
uniform vec4 uWxB; // 云堤压暗：x 云堤的直射光压暗 y 云堤天光随高度回升 z 太阳乌云片的直射光压暗 w 云顶少压暗多少
uniform vec4 uWxD; // 云堤：y 覆盖门槛的相反数 z 云量增益
float wxBank( vec2 pp ) { return smoothstep( uWx.z, uWx.w, dot( pp, uWx.xy ) ); }
float wxMask( vec2 pp ) {
	float sun = uWxS.x * ( 1.0 - smoothstep( uWxS.y, uWxS.z, length( pp - uWxH.xy ) ) );
	return max( wxBank( pp ), sun );
}
// 云层里的真实平面位置（云底高度 = 1）→ 立方体贴图里的平面坐标
vec2 ppOf( vec2 Q ) { return Q / ( 1.0 + 0.12 * sqrt( 1.0 + dot( Q, Q ) ) ); }
`;
const BAKE_VS = `
varying vec3 vDir;
void main() {
	vDir = position;
	gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
}`;

// 第一步：把云量烘焙进立方体贴图：R 通道 = 云量（开方编码，0 ~ 1）
const BAKE_FS = `
varying vec3 vDir;
uniform float uSize;
uniform float uSkyScale;
uniform vec2 uSkyOffset;
${NOISE_GLSL}
${WX_GLSL}
void main() {
	vec3 dir = normalize( vDir );
	if ( dir.y <= 0.001 ) { gl_FragColor = vec4( 0.0, 0.0, 0.0, 1.0 ); return; }
	float cy = dir.y, den = cy + 0.12;
	vec2 pp = dir.xz / den;
	vec2 p = pp * uSkyScale + uSkyOffset;
	// 一个纹素对应的平面跨度：径向（越靠近地平线越大）与切向取大者
	float fp = max( uSkyScale * ( 1.0 + 0.12 * cy ) / ( den * den ), length( pp ) * uSkyScale ) * ( 1.5708 / uSize );
	float wx = wxMask( pp );
	float bk = wxBank( pp );
	// 太阳方向上留一个很小的云洞：日面从洞里露出来
	vec2 hd = pp - uWxH.xy;
	float hd2 = dot( hd, hd );
	// 太阳附近再撕开一个个小缝隙（云团之间的碎缝，噪声把孔的边缘咬得不规则）：
	// 每条从太阳落点出发的视线上只碰到少数几个孔，被照亮与被挡住的方向才分得开
	float nearS = exp( - hd2 / ( 2.0 * uWxN * uWxN ) );
	vec2 gw = vec2( skyGNoise( p * 37.0 + 3.1 ), skyGNoise( p * 37.0 - 7.7 ) );
	float gap = smoothstep( uWxG.x, uWxG.y, skyWorley( p * uWxG.z + 17.3 + gw * 0.35 ) ) * nearS;
	// 太阳周围补一层带团块的云（只填空隙，不加厚已有的云，边缘被噪声咬得不规则）：
	// 阳光得先被云挡住，才谈得上「从缝里透出来」
	float pn = skyGNoise( p * 9.0 + 5.1 ) * 0.6 + skyGNoise( p * 21.0 + 1.3 ) * 0.4;
	float plate = uWxP * ( 1.0 + pn ) * smoothstep( 0.25, 0.6, nearS + 0.6 * pn );
	float cf = cloudField( p, fp );
	// 东侧低空的云堤：门槛放低（云连成片）、增益调小（云顶随云量起伏，才看得出团块）
	float e = mix( max( cf - mix( uWxT.x, uWxT.y, wx ), plate ), max( cf + uWxD.y, plate ), bk ) - uWxH.z * exp( - hd2 / ( 2.0 * uWxH.w * uWxH.w ) ) - uWxG.w * gap;
	// 云量开方编码：云团边缘附近变化快、云心附近变化慢，8 位精度下边缘不出台阶
	float d = sqrt( clamp( e * mix( mix( uWxT.z, uWxT.w, wx ), uWxD.z, bk ), 0.0, 1.0 ) );
	d += ( skyHash2( gl_FragCoord.xy ).x - 0.5 ) / 255.0; // 抖动
	gl_FragColor = vec4( d, 0.0, 0.0, 1.0 );
}`;

// 第二步：体积光照。沿每条视线穿过云层做光线步进，每一步朝太阳方向再步进几次算自遮挡，
// 累加出这条视线上的散射光（开方编码，范围 0 ~ 4）与遮挡率
const LIT_FS = `
varying vec3 vDir;
uniform samplerCube uBase;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uAmbTop;
uniform vec3 uAmbBot;
uniform vec4 uLayer; // x 云底高度 y 云顶高度 z 消光系数 w 最大步数
uniform vec4 uProf; // x 穹形收束 y 云底云量 z 云底收圆 w 阳光衰减
uniform vec4 uMarch; // x 步长 y 多次散射 z 密度增益 w 每个纹素的视线数
uniform float uLightN; // 朝太阳方向取几次样算自遮挡
uniform vec3 uAmbStorm; // 雨后一侧云底的天光
uniform vec4 uRay; // x 光束强度 y 前向散射 g z 云影边缘柔和度 w 步数
uniform vec3 uRayB; // x 水雾厚度 y 各向同性的底 z 水雾的作用半径
${HASH_GLSL}
${WX_GLSL}
// P 处的云密度；rel 输出这一点在所在团块里的相对高度（0 云底 … 1 云顶）
float cloudDens( vec3 P, out float rel ) {
	float h = ( P.y - uLayer.x ) / ( uLayer.y - uLayer.x );
	// 云量按「这一列的云底点」的方向取：同一列的云从下到上共用一份云量
	float a = textureCube( uBase, normalize( vec3( P.x, uLayer.x, P.z ) ) ).r;
	// 穹形剖面：云底是完整的云团轮廓，越往云顶越收进云心，云底一圈再收一点圆
	float rb = max( 1.0 - h * 6.0, 0.0 );
	float need = uProf.y + uProf.x * h + uProf.z * rb * rb;
	float top = clamp( ( a - uProf.y ) / uProf.x, 0.0, 1.0 ); // 这一列的云顶高度
	rel = clamp( h / max( top, 1e-3 ), 0.0, 1.0 );
	return clamp( ( a - need ) * uMarch.z, 0.0, 1.0 );
}
void main() {
	vec3 dir = normalize( vDir );
	if ( dir.y < 0.004 ) { gl_FragColor = vec4( 0.0 ); return; }
	float t0 = uLayer.x / dir.y, t1 = uLayer.y / dir.y;
	float len = t1 - t0;
	int n = int( clamp( len / uMarch.x, 12.0, uLayer.w ) );
	float dt = len / float( n );
	float jit = skyHash2( gl_FragCoord.xy + 37.0 ).x; // 抖动起点：步数有限时不出等高线
	// 逆光时（视线朝向太阳）云边更亮
	float ph = 0.85 + 0.3 * pow( max( dot( dir, uSunDir ), 0.0 ), 6.0 );
	int rays = int( uMarch.w );
	vec3 col = vec3( 0.0 );
	float T = 0.0;
	for ( int k = 0; k < 2; k ++ ) {
		if ( k >= rays ) break;
		float j = fract( jit + float( k ) * 0.5 ); // 两条视线错开半步
		vec3 c = vec3( 0.0 );
		float t = 1.0;
		for ( int i = 0; i < 128; i ++ ) {
			if ( i >= n ) break;
			vec3 P = dir * ( t0 + ( float( i ) + j ) * dt );
			float rel;
			float dens = cloudDens( P, rel );
			if ( dens > 0.002 ) {
				// 朝太阳方向步进几次：阳光到这里之前穿过了多少云
				float tau = 0.0, lt = 0.03, ldt = 0.05, r2;
				int ln = int( uLightN );
				for ( int m = 0; m < 5; m ++ ) {
					if ( m >= ln ) break;
					vec3 Q = P + uSunDir * ( lt + ldt * 0.5 );
					if ( Q.y >= uLayer.y ) break;
					tau += cloudDens( Q, r2 ) * ldt;
					lt += ldt; ldt *= 1.5;
				}
				// 雨后一侧：云体更厚，阳光更难穿透、多次散射更少，云底更暗更灰
				vec2 ppP = ppOf( P.xz );
				float wx = wxMask( ppP );
				float bk = wxBank( ppP ); // 云堤：低仰角看到的是云的中上部，直射光要另外压暗才像乌云
				tau *= uLayer.z * uProf.w * ( 1.0 + 0.7 * wx );
				float ms = uMarch.y * ( 1.0 - 0.5 * wx );
				float sunT = ( exp( - tau ) + ms * exp( - tau * 0.2 ) ) / ( 1.0 + ms );
				sunT *= 1.0 - uWxB.x * bk * ( 1.0 - uWxB.w * rel ) - uWxB.z * max( wx - bk, 0.0 ) * rel;
				float a = 1.0 - exp( - dens * uLayer.z * dt );
				vec3 amb = mix( mix( uAmbBot, uAmbTop, rel ), mix( uAmbStorm, uAmbTop * 0.6, rel ), wx );
				amb = mix( amb, uAmbStorm * ( 1.0 + uWxB.y * rel ), bk );
				c += t * a * ( uSunCol * ( sunT * ph ) + amb );
				t *= 1.0 - a;
				if ( t < 0.015 ) { t = 0.0; break; }
			}
		}
		col += c; T += t;
	}
	// 丁达尔光束：沿视线从地面走到云底，累加这一段水雾里被阳光照到的部分。
	// 视线上的一点 P 被不被照到，取决于「从 P 朝太阳走、云底上哪里有云」：Q(t) = S + V·t
	// （S = 太阳方向在云底平面上的落点，V = dir.xz - dir.y·S，t 从 0 走到云底）。
	// 于是 Q 从太阳落点出发沿 V 扫过云底：被云挡住的那几段空气与透光的缝隙，
	// 在天空里排成一把从太阳放射出来的光束——每条缝是一束，缝与缝之间是云的影子。
	vec3 air = vec3( 0.0 );
	if ( dir.y > 0.02 && uRay.x > 0.0 ) {
		float wxD = wxMask( dir.xz / ( dir.y + 0.12 ) );
		if ( wxD > 0.001 ) {
			vec2 sXZ = uSunDir.xz / uSunDir.y;
			vec2 V = dir.xz - dir.y * sXZ;
			float jit = skyHash2( gl_FragCoord.xy + 91.0 ).x;
			float lit = 0.0, tot = 0.0;
			for ( int i = 0; i < 64; i ++ ) {
				if ( float( i ) >= uRay.w ) break;
				// 采样点按 h = u² 分布：靠近太阳落点的地方密（那里的水雾最浓）
				float u = ( float( i ) + jit ) / uRay.w, h = u * u;
				vec2 qd = V * ( h / dir.y );
				float cd = textureCube( uBase, normalize( vec3( sXZ.x + qd.x, 1.0, sXZ.y + qd.y ) ) ).r;
				// 水雾：贴着地面更浓，并且只算太阳落点周围这一片（云缝下面的那一段空气）
				float m = exp( - h / uRayB.x - dot( qd, qd ) / ( 2.0 * uRayB.z * uRayB.z ) ) * 2.0 * u;
				lit += ( 1.0 - smoothstep( 0.0, uRay.z, cd ) ) * m;
				tot += m;
			}
			// 被照亮的水雾占比；相位函数按「正对太阳 = 1」归一
			float cs = dot( dir, uSunDir ), g = uRay.y;
			float hg = ( 1.0 - g * g ) / pow( 1.0 + g * g - 2.0 * g * cs, 1.5 );
			float phA = mix( uRayB.y, hg * ( 1.0 - g ) * ( 1.0 - g ) / ( 1.0 + g ), 1.0 - uRayB.y );
			air = uSunCol * ( lit / tot * phA * uRay.x * wxD );
		}
	}
	gl_FragColor = vec4( sqrt( clamp( ( col / float( rays ) + air ) * 0.25, 0.0, 1.0 ) ), 1.0 - T / float( rays ) );
}`;

// 第三步：3×3 高斯模糊，抹平步进抖动留下的颗粒
const BLUR_FS = `
varying vec3 vDir;
uniform samplerCube uSrc;
uniform float uTexel;
void main() {
	vec3 d = normalize( vDir );
	vec3 t = normalize( cross( d, vec3( 0.0, 1.0, 0.0 ) ) + vec3( 1e-5, 0.0, 0.0 ) );
	vec3 b = cross( t, d );
	vec4 c = textureCube( uSrc, d ) * 0.25;
	c += ( textureCube( uSrc, normalize( d + t * uTexel ) ) + textureCube( uSrc, normalize( d - t * uTexel ) )
		+ textureCube( uSrc, normalize( d + b * uTexel ) ) + textureCube( uSrc, normalize( d - b * uTexel ) ) ) * 0.125;
	c += ( textureCube( uSrc, normalize( d + ( t + b ) * uTexel ) ) + textureCube( uSrc, normalize( d - ( t + b ) * uTexel ) )
		+ textureCube( uSrc, normalize( d + ( t - b ) * uTexel ) ) + textureCube( uSrc, normalize( d - ( t - b ) * uTexel ) ) ) * 0.0625;
	gl_FragColor = c;
}`;

/**
 * 烘焙体积云。返回立方体贴图（RGB = 散射光，开方编码；A = 遮挡率），texture.rebake(参数) 可按新参数重烘。失败时返回 null。
 * o.size：每个面的边长（纹素）；o.sunDir：太阳方向（世界空间）；
 * o.rays：每个纹素追几条视线（2 条错开半步，颗粒更少）；o.step / o.steps：视线方向的步长与步数上限；
 * o.light：朝太阳方向取几次样算自遮挡；o.blur：是否做 3×3 模糊（抹平步进抖动留下的颗粒）。
 * 整套烘焙在软件渲染器上很慢，调用方会给一组小得多的参数（算法相同，只是分辨率与步数降低）。
 */
export function bakeCloud(renderer, o) {
  try {
    const { size, sunDir, blur = true } = o;
    Object.assign(CLOUD_P, { rays: o.rays ?? 2, step: o.step ?? CLOUD_P.step, steps: o.steps ?? CLOUD_P.steps, light: o.light ?? 5, raySteps: o.raySteps ?? CLOUD_P.raySteps });
    const opt = { generateMipmaps: false, minFilter: THREE.LinearFilter, magFilter: THREE.LinearFilter, depthBuffer: false };
    const base = new THREE.WebGLCubeRenderTarget(size, { ...opt, format: THREE.RedFormat, type: THREE.UnsignedByteType });
    const raw = blur ? new THREE.WebGLCubeRenderTarget(size, { ...opt, format: THREE.RGBAFormat, type: THREE.UnsignedByteType }) : null;
    const out = new THREE.WebGLCubeRenderTarget(size, { ...opt, format: THREE.RGBAFormat, type: THREE.UnsignedByteType });
    const ub = {
      uSize: { value: size },
      uSkyScale: { value: CLOUD_P.scale },
      uSkyOffset: { value: new THREE.Vector2() },
      uCloudA: { value: new THREE.Vector4() },
      uCloudB: { value: new THREE.Vector4() },
      uWx: { value: new THREE.Vector4() },
      uWxT: { value: new THREE.Vector4() },
      uWxH: { value: new THREE.Vector4() },
      uWxG: { value: new THREE.Vector4() },
      uWxN: { value: 0 },
      uWxP: { value: 0 },
      uWxS: { value: new THREE.Vector4() },
      uWxB: { value: new THREE.Vector4() },
      uWxD: { value: new THREE.Vector4() },
    };
    const ul = {
      uBase: { value: base.texture },
      uSunDir: { value: sunDir.clone().normalize() },
      uSunCol: { value: new THREE.Vector3() },
      uAmbTop: { value: new THREE.Vector3() },
      uAmbBot: { value: new THREE.Vector3() },
      uLayer: { value: new THREE.Vector4() },
      uProf: { value: new THREE.Vector4() },
      uMarch: { value: new THREE.Vector4() },
      uLightN: { value: CLOUD_P.light },
      uAmbStorm: { value: new THREE.Vector3() },
      uRay: { value: new THREE.Vector4() },
      uRayB: { value: new THREE.Vector3() },
      // 天气分区的 uniform 与烘焙云量那一遍共用同一组对象（少了这一组，光照阶段读到的天气掩码恒为 0）
      uWx: ub.uWx, uWxT: ub.uWxT, uWxH: ub.uWxH, uWxS: ub.uWxS, uWxB: ub.uWxB,
    };
    const uf = { uSrc: { value: raw ? raw.texture : null }, uTexel: { value: 1.5708 / size } };
    const geo = new THREE.SphereGeometry(10, 64, 32);
    const mk = (u, fs) => {
      const s = new THREE.Scene();
      s.add(new THREE.Mesh(geo, new THREE.ShaderMaterial({ uniforms: u, vertexShader: BAKE_VS, fragmentShader: fs, side: THREE.BackSide, depthTest: false, depthWrite: false })));
      return s;
    };
    const sceneB = mk(ub, BAKE_FS), sceneL = mk(ul, LIT_FS), sceneF = mk(uf, BLUR_FS);
    const camB = new THREE.CubeCamera(0.1, 100, base), camL = new THREE.CubeCamera(0.1, 100, raw || out), camF = new THREE.CubeCamera(0.1, 100, out);
    const apply = (P) => {
      Object.assign(CLOUD_P, P || {});
      ub.uSkyScale.value = CLOUD_P.scale;
      ub.uSkyOffset.value.set(CLOUD_P.off[0], CLOUD_P.off[1]);
      ub.uCloudA.value.set(CLOUD_P.th, CLOUD_P.F, CLOUD_P.lf, CLOUD_P.warp);
      ub.uCloudB.value.set(CLOUD_P.lumpK, CLOUD_P.detK, 0, CLOUD_P.thick);
      ub.uWx.value.set(CLOUD_P.wxN[0], CLOUD_P.wxN[1], CLOUD_P.wxA, CLOUD_P.wxB);
      ub.uWxT.value.set(CLOUD_P.thFair, CLOUD_P.thStorm, CLOUD_P.thickFair, CLOUD_P.thickStorm);
      const sd = ul.uSunDir.value; // 太阳方向在云层平面上的位置（与烘焙着色器里的投影一致）
      ub.uWxH.value.set(sd.x / (sd.y + 0.12), sd.z / (sd.y + 0.12), CLOUD_P.sunHole, CLOUD_P.sunHoleR);
      ub.uWxG.value.set(CLOUD_P.gapTh[0], CLOUD_P.gapTh[1], CLOUD_P.gapF, CLOUD_P.gapK);
      ub.uWxN.value = CLOUD_P.gapR;
      ub.uWxP.value = CLOUD_P.plateK;
      ub.uWxS.value.set(CLOUD_P.sunWx, CLOUD_P.sunWxR[0], CLOUD_P.sunWxR[1], 0);
      ub.uWxB.value.set(CLOUD_P.bankSun, CLOUD_P.bankAmb, CLOUD_P.patchSun, CLOUD_P.bankTop);
      ub.uWxD.value.set(0, CLOUD_P.bankTh, CLOUD_P.bankGain, 0);
      ul.uSunCol.value.fromArray(CLOUD_P.sunCol);
      ul.uAmbTop.value.fromArray(CLOUD_P.ambTop);
      ul.uAmbBot.value.fromArray(CLOUD_P.ambBot);
      ul.uAmbStorm.value.fromArray(CLOUD_P.ambStorm);
      ul.uRay.value.set(CLOUD_P.rayK, CLOUD_P.rayG, CLOUD_P.raySoft, CLOUD_P.raySteps);
      ul.uRayB.value.set(CLOUD_P.rayH, CLOUD_P.rayIso, CLOUD_P.rayR);
      ul.uLayer.value.set(CLOUD_P.y0, CLOUD_P.y1, CLOUD_P.sigma, CLOUD_P.steps);
      ul.uProf.value.set(CLOUD_P.profK, CLOUD_P.profBase, CLOUD_P.profB, CLOUD_P.sunK);
      ul.uMarch.value.set(CLOUD_P.step, CLOUD_P.multi, CLOUD_P.densK, CLOUD_P.rays);
      ul.uLightN.value = CLOUD_P.light;
      const t0 = performance.now();
      camB.update(renderer, sceneB);
      camL.update(renderer, sceneL);
      if (blur) camF.update(renderer, sceneF);
      // 读回一个像素，逼显卡把烘焙做完，计时才准（读不到也不影响结果）
      try { renderer.readRenderTargetPixels(out, 0, 0, 1, 1, new Uint8Array(4), 2); } catch (e) { /* 只是计时 */ }
      out.texture.userData.ms = performance.now() - t0; // 烘焙耗时（毫秒）
    };
    apply();
    out.texture.userData.size = size;
    out.texture.rebake = apply;
    return out.texture;
  } catch (err) {
    console.warn('体积云烘焙失败，退回天空贴图', err);
    return null;
  }
}

/** 软件渲染器（SwiftShader / llvmpipe）：烘焙分辨率减半 */
export function isSoftwareGL(renderer) {
  try {
    const gl = renderer.getContext();
    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    const name = ext ? String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL)) : '';
    return /swiftshader|llvmpipe|software|basic render/i.test(name);
  } catch (err) { return false; }
}

/** 夜空地平线一带的颜色（线性空间）：world.js 用它推夜晚的雾色，远景与天空才能衔接上 */
export const NIGHT_HORIZON = [0.04, 0.062, 0.115];
/** 月亮：整幅贴图对应的角半径（度）与亮度。贴图里的月面几乎占满整幅，所以圆盘本身略小于这个角半径 */
const MOON_R = 5.5, MOON_SIN = Math.sin(MOON_R * Math.PI / 180).toFixed(5), MOON_GAIN = '1.35';
const NIGHT_GLSL = `
			const vec3 nightHz = vec3( ${NIGHT_HORIZON.map((v) => v.toFixed(4)).join(', ')} );
			const vec3 nightZen = vec3( 0.0070, 0.0130, 0.0400 );
			float skyHash( vec2 p ) {
				vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
				p3 += dot( p3, p3.yzx + 33.33 );
				return fract( ( p3.x + p3.y ) * p3.z );
			}`;
const SKY_PARS = `
			uniform float skyExposure;
			uniform sampler2D uSkyMap;
			uniform float uSkyGain;
			uniform float uSkyScale;
			uniform vec2 uSkyOffset;
			uniform float uSkyMix;
			uniform samplerCube uCloudCube;
			uniform float uCloudOn;
			uniform float uCloudRim;
			uniform vec2 uWxAz;
			uniform vec3 uMist;
			uniform float uNight;
			uniform sampler2D uMoonTex;
${NIGHT_GLSL}
${SKY_BLUE_GLSL}`;

// 替换 three 天空着色器里输出颜色那一行：蓝色渐变打底，再叠云（体积云 / 天空贴图）
const SKY_FRAG = `
			vec3 skyCol = texColor * skyExposure;
			float cloudAmt = 0.0;
			// 僵尸方（东）雨后：空气潮湿。方位权重只算一次，天空底色与地平线的水雾共用
			float wxAz = smoothstep( -0.25, 0.55, dot( normalize( direction.xz + vec2( 1e-5 ) ), uWxAz ) );
			if ( direction.y > 0.0 ) {
				float el = direction.y;
				vec3 blue = skyBlue( el ) * uSkyGain; // 蓝色渐变打底
				// 蓝色比西边淡一些，越靠近地平线越灰白
				blue = mix( blue, uMist, wxAz * ( 0.07 + 0.36 * ( 1.0 - smoothstep( 0.0, 0.35, el ) ) ) );
				float w = smoothstep( 0.015, 0.2, el );
				if ( uCloudOn > 0.5 ) {
					skyCol = mix( skyCol, blue, w );
					// 体积云：散射光（开方编码）与遮挡率都取自烘焙好的立方体贴图
					vec4 cl = textureCube( uCloudCube, direction );
					float amt = cl.a * w;
					skyCol = skyCol * ( 1.0 - amt ) + cl.rgb * cl.rgb * ( 4.0 * uSkyGain ) * w;
					cloudAmt = amt;
				} else if ( uSkyMix > 0.5 ) {
					// 天空贴图：投影到云层平面；仰角越低云越密，透视自然；取两层不同尺度打散重复感
					vec2 puv = direction.xz / ( el + 0.12 ) * uSkyScale + uSkyOffset;
					vec3 img = texture2D( uSkyMap, puv ).rgb;
					vec3 img2 = texture2D( uSkyMap, puv * 0.43 + vec2( 0.37, 0.61 ) ).rgb;
					// 越白的区域云越厚（蓝天里的红通道很低）
					float c1 = smoothstep( 0.36, 0.9, min( img.r, min( img.g, img.b ) ) );
					float c2 = smoothstep( 0.4, 0.92, min( img2.r, min( img2.g, img2.b ) ) ) * ( 1.0 - c1 ) * 0.8;
					float c = max( c1, c2 );
					// 朝太阳方向再取一次云量：那边云更厚说明这里被云体挡住（背光面），更薄说明正对着太阳（受光面）
					vec2 puvS = puv + normalize( vSunDirection.xz ) * 0.028;
					vec3 imgS = texture2D( uSkyMap, puvS ).rgb;
					vec3 img2S = texture2D( uSkyMap, puvS * 0.43 + vec2( 0.37, 0.61 ) ).rgb;
					float cS = max( smoothstep( 0.36, 0.9, min( imgS.r, min( imgS.g, imgS.b ) ) ), smoothstep( 0.4, 0.92, min( img2S.r, min( img2S.g, img2S.b ) ) ) * 0.8 );
					float shade = clamp( 0.55 + ( c - cS ) * 1.9, 0.0, 1.0 );
					vec3 cloud = mix( img, img2, step( c1, c2 ) ) * mix( vec3( 0.6, 0.7, 0.9 ), vec3( 1.62, 1.57, 1.48 ), shade ) * uSkyGain;
					skyCol = mix( skyCol, mix( blue, cloud, c ), w );
					cloudAmt = c * w;
				}
			}
			// 雨后水雾：地平线附近往灰白里收，越往东越明显
			skyCol = mix( skyCol, uMist, ( 1.0 - smoothstep( 0.0, 0.3, direction.y ) ) * wxAz * 0.55 );
			// 太阳：圆盘 + 三层光晕；被云遮住时变暗，周围的云被照出银边
			float cs = max( cosTheta, 0.0 );
			float sunCore = smoothstep( 0.99933, 0.9997, cosTheta );
			float sunGlow = pow( cs, 900.0 ) * 1.6 + pow( cs, 200.0 ) * 0.4 + pow( cs, 30.0 ) * 0.04;
			float sunVis = showSunDisc * ( 1.0 - cloudAmt * 0.85 );
			vec3 sunTint = vec3( 1.0, 0.93, 0.78 );
			skyCol += sunTint * ( sunCore * 28.0 + sunGlow * 2.6 ) * sunVis;
			skyCol += sunTint * pow( cs, 16.0 ) * cloudAmt * ( 1.0 - cloudAmt ) * uCloudRim * showSunDisc; // 逆光时云的薄边被照出银边
			
			// ---------- 夜晚：夜空、星星、云与月亮（uNight = 1 时整片换掉白天的天空） ----------
			if ( uNight > 0.5 ) {
				float nEl = max( direction.y, 0.0 );
				// 夜空：地平线一带被大气散射照得偏亮，越往天顶越深
				vec3 night = mix( nightHz, nightZen, smoothstep( 0.0, 0.6, nEl ) );
				// 僵尸方（东）雨后的水汽：地平线附近泛一点灰蓝
				night = mix( night, nightHz * vec3( 1.25, 1.0, 0.72 ), ( 1.0 - smoothstep( 0.0, 0.3, nEl ) ) * wxAz * 0.5 );
				// 星星：把天空按立方体网格划分，每格至多一颗；亮度悬殊（少数亮星、多数暗星），带一点闪烁
				vec3 sAbs = abs( direction );
				vec2 sUv; float sFace;
				if ( sAbs.x > sAbs.y && sAbs.x > sAbs.z ) { sUv = direction.yz / sAbs.x; sFace = direction.x > 0.0 ? 0.0 : 1.0; }
				else if ( sAbs.y > sAbs.z ) { sUv = direction.xz / sAbs.y; sFace = direction.y > 0.0 ? 2.0 : 3.0; }
				else { sUv = direction.xy / sAbs.z; sFace = direction.z > 0.0 ? 4.0 : 5.0; }
				vec2 sG = sUv * 48.0;
				vec2 sId = floor( sG ) + sFace * 131.0;
				float sR = skyHash( sId );
				float sD = length( fract( sG ) - 0.5 - ( vec2( skyHash( sId + 7.3 ), skyHash( sId + 19.1 ) ) - 0.5 ) * 0.7 );
				float sB = pow( sR, 9.0 ) * 2.6 + step( 0.8, sR ) * 0.2;
				night += vec3( 0.80, 0.88, 1.0 ) * ( smoothstep( 0.1, 0.0, sD ) * sB * ( 0.7 + 0.3 * sin( time * ( 1.5 + 4.0 * sR ) + sR * 60.0 ) ) * smoothstep( 0.03, 0.3, direction.y ) );
				// 云：月光下的云比夜空亮一些，靠近月亮的一侧被照出银边
				float nCloud = 0.0;
				if ( uCloudOn > 0.5 && direction.y > 0.0 ) {
					vec4 cl = textureCube( uCloudCube, direction );
					nCloud = cl.a * smoothstep( 0.015, 0.2, direction.y );
					night = night * ( 1.0 - nCloud ) + ( cl.rgb * cl.rgb * vec3( 0.20, 0.26, 0.42 ) + vec3( 0.010, 0.016, 0.030 ) ) * nCloud;
				}
				// 月亮：月面贴图（生图模型生成）按切平面坐标采样，整幅贴图对应角半径 MOON_R 的圆；光晕只画在月面之外；被云遮住时变暗
				float nCs = max( cosTheta, 0.0 );
				vec3 mU = normalize( cross( vSunDirection, vec3( 0.0, 1.0, 0.0 ) ) ), mV = cross( mU, vSunDirection );
				vec2 mQ = vec2( dot( direction, mU ), dot( direction, mV ) ) / ${MOON_SIN};
				vec3 moonTex = texture2D( uMoonTex, mQ * 0.5 + 0.5 ).rgb * smoothstep( 1.0, 0.95, length( mQ ) );
				float moonLit = smoothstep( 0.02, 0.25, max( moonTex.r, max( moonTex.g, moonTex.b ) ) );
				float moonGlow = pow( nCs, 140.0 ) * 0.5 + pow( nCs, 30.0 ) * 0.16 + pow( nCs, 8.0 ) * 0.04;
				night += moonTex * vec3( 0.92, 0.96, 1.0 ) * ( ${MOON_GAIN} * ( 1.0 - nCloud * 0.3 ) ) + vec3( 0.82, 0.90, 1.0 ) * ( moonGlow * ( 1.0 - moonLit ) + pow( nCs, 10.0 ) * nCloud * ( 1.0 - nCloud ) * 0.35 ) * ( 1.0 - nCloud * 0.85 );
				skyCol = night;
			}
			gl_FragColor = vec4( skyCol, 1.0 );`;

/** 给 three 的 Sky 材质打补丁：更蓝的渐变 + 云。U：天空与云的 uniform（两个 Sky 实例共用同一组） */
export function patchSky(m, U) {
  Object.assign(m.uniforms, { skyExposure: { value: SKY_EXPOSURE } }, U);
  m.fragmentShader = m.fragmentShader
    .replace('uniform float showSunDisc;', 'uniform float showSunDisc;' + SKY_PARS)
    .replace('* showSunDisc;', '* 0.0;') // 原模型的日面按真实角直径（不到 1°），这里改用下面更大的圆盘 + 光晕
    .replace('if ( direction.y > 0.0 && cloudCoverage > 0.0 ) {', 'if ( direction.y > 0.0 && cloudCoverage > 0.0 && uSkyMix < 0.5 ) {')
    .replace('gl_FragColor = vec4( texColor, 1.0 );', SKY_FRAG);
  m.needsUpdate = true;
}
