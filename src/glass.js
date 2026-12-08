// 窗玻璃：室内视差（interior mapping）+ 花园环境反射 + 菲涅尔 + 太阳高光 + 窗帘 / 百叶 / 薄纱。
// 反射用一张加载时在房子正前方拍下的立方体贴图（静态场景，六个面各渲染一次）：
// 取样方向按「地面 / 树篱墙」做视差校正，射向天空的方向原样使用，所以走近窗户时倒影会跟着滑动。
// 玻璃后面没有真实房间：着色器把视线投进一个虚拟的房间盒子（墙纸、护墙板、地板、画框、地毯），
// 阳光穿过窗格在地板和墙上投下带窗棂影子的光斑，窗帘被照得半透明发亮。
import * as THREE from 'three';
import { SKY_BLUE_GLSL } from './sky.js';

const GLASS_NOISE_GLSL = `
float gHash( vec2 p ) {
	vec3 p3 = fract( vec3( p.xyx ) * 0.1031 );
	p3 += dot( p3, p3.yzx + 33.33 );
	return fract( ( p3.x + p3.y ) * p3.z );
}
float gNoise( vec2 p ) {
	vec2 i = floor( p ), f = fract( p );
	f = f * f * ( 3.0 - 2.0 * f );
	return mix( mix( gHash( i ), gHash( i + vec2( 1.0, 0.0 ) ), f.x ), mix( gHash( i + vec2( 0.0, 1.0 ) ), gHash( i + vec2( 1.0, 1.0 ) ), f.x ), f.y );
}
`;
// 反射方向 → 立方体贴图方向：先与地面、树篱墙求交（视差校正），射向天空的方向原样使用
const GLASS_ENV_GLSL = `
vec3 envDir( vec3 P, vec3 R ) {
	vec3 inv = 1.0 / ( R + vec3( 1e-5 ) );
	vec3 tm = max( ( uBoxMax - P ) * inv, ( uBoxMin - P ) * inv );
	vec3 hit = P + R * min( tm.x, tm.z );
	if ( hit.y < 0.0 ) hit = P + R * ( - P.y / min( R.y, - 1e-5 ) );
	else if ( hit.y > uWallH ) return R;
	return normalize( hit - uEnvPos );
}
vec3 envSample( vec3 P, vec3 R, float lod ) {
	vec3 d = envDir( P, R );
	return textureLod( uEnv, vec3( uFlip * d.x, d.y, d.z ), lod ).rgb;
}
`;

const VS = `
attribute vec2 aLocal;
attribute vec2 aSize;
attribute vec4 aRoom;
attribute vec4 aMisc;
varying vec3 vWPos;
varying vec3 vWNrm;
varying vec2 vLocal;
varying vec2 vSize;
varying vec4 vRoom;
varying vec4 vMisc;
#include <common>
#include <fog_pars_vertex>
void main() {
	vec4 wp = modelMatrix * vec4( position, 1.0 );
	vWPos = wp.xyz;
	vWNrm = normalize( mat3( modelMatrix ) * normal );
	vLocal = aLocal; vSize = aSize; vRoom = aRoom; vMisc = aMisc;
	vec4 mvPosition = viewMatrix * wp;
	gl_Position = projectionMatrix * mvPosition;
	#include <fog_vertex>
}`;

const FS = `
uniform samplerCube uEnv;
uniform float uFlip;
uniform vec3 uEnvPos;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uWallH;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyAmb;
uniform float uF0;
uniform float uTrans;
uniform float uPaneTilt;
uniform samplerCube uCloudCube;
uniform float uCloudOn;
uniform float uNight;
varying vec3 vWPos;
varying vec3 vWNrm;
varying vec2 vLocal;
varying vec2 vSize;
varying vec4 vRoom;
varying vec4 vMisc;
#include <common>
${SKY_BLUE_GLSL}
#include <fog_pars_fragment>

${GLASS_NOISE_GLSL}
${GLASS_ENV_GLSL}
// 窗棂的遮光：p 是玻璃平面上的点，返回「没被窗棂挡住」的比例
float muntin( vec2 p, vec2 hw, vec2 grid ) {
	vec2 d = abs( fract( p / hw * 0.5 * grid + 0.5 ) - 0.5 ) * hw / ( 0.5 * grid );
	return 1.0 - 0.7 * ( 1.0 - smoothstep( 0.02, 0.06, min( d.x, d.y ) ) );
}
float muntinRound( vec2 p, float R ) {
	float r = length( p );
	float da = abs( fract( atan( p.y, p.x ) / 1.5707963 + 0.5 ) - 0.5 ) * 1.5707963 * r;
	return 1.0 - 0.7 * ( 1.0 - smoothstep( 0.02, 0.06, min( da, abs( r - R * 0.5 ) ) ) );
}
float paneMask( vec2 p, vec2 hw, vec2 grid, float kind ) {
	return kind > 0.5 && kind < 1.5 ? muntinRound( p, hw.x ) : muntin( p, hw, grid );
}
float curtainEdge( vec2 hw, float seed ) {
	return hw.x - ( 0.24 + 0.2 * gHash( vec2( seed, 1.3 ) ) );
}
float curtainMask( float x, vec2 hw, float seed ) {
	float e = curtainEdge( hw, seed );
	return smoothstep( e - 0.02, e + 0.02, abs( x ) );
}
vec3 wallTint( float seed ) {
	float k = floor( fract( seed * 5.31 ) * 5.0 );
	if ( k < 0.5 ) return vec3( 0.62, 0.52, 0.36 );
	if ( k < 1.5 ) return vec3( 0.36, 0.47, 0.34 );
	if ( k < 2.5 ) return vec3( 0.34, 0.43, 0.55 );
	if ( k < 3.5 ) return vec3( 0.62, 0.44, 0.40 );
	return vec3( 0.66, 0.58, 0.36 );
}
// 屋里那盏灯的亮度（0 = 没开灯）。白天过半的普通窗亮着灯；夜晚大部分窗户都亮，灯也更亮
float roomLamp( float seed, float kind, float night ) {
	if ( kind < 0.5 ) return gHash( vec2( seed, 9.1 ) ) > mix( 0.45, 0.12, night ) ? mix( 1.5, 5.5, night ) : 0.0;
	if ( abs( kind - 2.0 ) < 0.5 ) return mix( 1.5, 5.5, night );
	return night > 0.5 && gHash( vec2( seed, 6.3 ) ) > 0.35 ? 5.5 : 0.0;
}
// 虚拟房间：ro 为玻璃平面上的局部坐标（u 右、v 上、z 朝外），rd 为射入房间的方向（rd.z < 0）
vec3 roomColor( vec3 ro, vec3 rd, vec2 hw, vec4 room, float seed, vec3 Sl, vec2 grid, float kind ) {
	float rx = hw.x + room.x, ryU = hw.y + room.y, ryD = hw.y + room.z, dep = room.w;
	float tx = rd.x > 1e-4 ? ( rx - ro.x ) / rd.x : ( rd.x < - 1e-4 ? ( - rx - ro.x ) / rd.x : 1e6 );
	float ty = rd.y > 1e-4 ? ( ryU - ro.y ) / rd.y : ( rd.y < - 1e-4 ? ( - ryD - ro.y ) / rd.y : 1e6 );
	float tz = - dep / rd.z;
	float t = min( tx, min( ty, tz ) );
	vec3 h = ro + rd * t;
	vec3 n, alb;
	vec3 wall = wallTint( seed );
	if ( t == tz ) {
		n = vec3( 0.0, 0.0, 1.0 );
		alb = wall * ( 0.9 + 0.1 * smoothstep( 0.4, 0.5, abs( fract( h.x * 4.5 + seed * 3.0 ) - 0.5 ) ) );
		vec2 pc = vec2( ( gHash( vec2( seed, 3.1 ) ) - 0.5 ) * rx, ryD * - 0.35 + ( gHash( vec2( seed, 7.7 ) ) - 0.5 ) * 0.5 );
		vec2 q = abs( h.xy - pc ) - vec2( 0.34, 0.26 );
		float dfr = max( q.x, q.y );
		if ( dfr < 0.0 ) alb = mix( vec3( 0.16, 0.22, 0.36 ), vec3( 0.62, 0.42, 0.2 ), smoothstep( - 0.06, 0.06, h.y - pc.y + 0.07 * sin( h.x * 11.0 ) ) );
		else if ( dfr < 0.045 ) alb = vec3( 0.2, 0.13, 0.08 );
	} else if ( t == tx ) {
		n = vec3( - sign( rd.x ), 0.0, 0.0 );
		alb = wall * 0.9;
	} else if ( rd.y > 0.0 ) {
		n = vec3( 0.0, - 1.0, 0.0 );
		alb = vec3( 0.72, 0.7, 0.66 );
	} else {
		n = vec3( 0.0, 1.0, 0.0 );
		alb = vec3( 0.3, 0.19, 0.1 ) * ( 0.75 + 0.5 * gHash( vec2( floor( h.x * 3.4 ), seed * 13.0 ) ) ) * ( 0.8 + 0.2 * smoothstep( 0.0, 0.05, abs( fract( h.x * 3.4 ) - 0.5 ) ) );
		vec2 rg = ( h.xz - vec2( 0.0, - dep * 0.55 ) ) / vec2( rx * 0.6, dep * 0.3 );
		float rk = max( abs( rg.x ), abs( rg.y ) );
		float rug = ( 1.0 - smoothstep( 0.9, 1.0, rk ) ) * step( 0.35, fract( seed * 9.7 ) );
		alb = mix( alb, mix( vec3( 0.42, 0.1, 0.08 ), vec3( 0.66, 0.56, 0.38 ), step( 0.5, fract( rk * 4.0 ) ) ), rug );
	}
	// 护墙板：墙面的下半截
	if ( n.y == 0.0 && h.y < - ryD + 0.8 ) {
		float along = n.z != 0.0 ? h.x : h.z;
		alb = vec3( 0.7, 0.68, 0.62 ) * ( 0.84 + 0.16 * smoothstep( 0.03, 0.07, abs( fract( along * 1.7 ) - 0.5 ) ) );
		alb = mix( alb, vec3( 0.78, 0.76, 0.7 ), smoothstep( 0.74, 0.78, h.y + ryD ) );
	}
	// 光照：窗口进来的天光（越往里越暗）+ 穿过窗格的阳光（带窗棂与窗帘的影子）+ 屋里的灯
	vec3 light = uSkyAmb * ( 0.85 / ( 1.0 + 0.6 * t * t / ( hw.x * hw.y + 0.3 ) ) );
	float ndl = max( dot( n, Sl ), 0.0 );
	if ( Sl.z > 0.0 && ndl > 0.0 ) {
		vec2 pw = h.xy + Sl.xy * ( - h.z / Sl.z );
		float vis = ( 1.0 - smoothstep( hw.x - 0.05, hw.x + 0.03, abs( pw.x ) ) ) * ( 1.0 - smoothstep( hw.y - 0.05, hw.y + 0.03, abs( pw.y ) ) );
		vis *= paneMask( pw, hw, grid, kind );
		if ( kind < 0.5 ) vis *= 1.0 - curtainMask( h.x + Sl.x * ( ( - 0.14 - h.z ) / Sl.z ), hw, seed );
		light += uSunCol * ( RECIPROCAL_PI * 0.7 * ndl * vis );
	}
	if ( roomLamp( seed, kind, uNight ) > 0.0 ) {
		vec3 L = vec3( ( gHash( vec2( seed, 4.4 ) ) - 0.5 ) * rx * 1.2, ryU - 0.45, - dep * 0.55 ) - h;
		light += vec3( 1.0, 0.68, 0.36 ) * ( roomLamp( seed, kind, uNight ) * max( dot( n, normalize( L ) ), 0.0 ) / ( 1.0 + 1.1 * dot( L, L ) ) );
	}
	return alb * light;
}

void main() {
	vec3 N0 = normalize( vWNrm );
	vec3 Rt = vec3( N0.z, 0.0, - N0.x );
	vec3 Up = vec3( 0.0, 1.0, 0.0 );
	vec3 V = normalize( cameraPosition - vWPos );
	vec2 hw = vSize * 0.5;
	float seed = vMisc.x, kind = vMisc.w;
	vec2 grid = vMisc.yz;
	// 窗格：每块玻璃略微歪斜（反射在窗格之间断开），再叠一层老玻璃的波纹
	vec2 pane = kind > 0.5 && kind < 1.5 ? vec2( floor( atan( vLocal.y, vLocal.x ) / 0.7853982 + 8.0 ), 0.0 ) : floor( ( vLocal / vSize + 0.5 ) * grid );
	float p1 = gHash( pane * 1.37 + seed * 17.0 ), p2 = gHash( pane * 2.11 + seed * 29.0 + 3.7 );
	vec2 wav = vec2( gNoise( vLocal * 2.3 + seed * 9.0 ), gNoise( vLocal * 2.3 + seed * 9.0 + 31.7 ) ) - 0.5;
	// 阁楼窗（kind 3）：玻璃更亮（镀膜），每块窗格歪得更开，倒影在窗格之间明显断开
	float tilt = kind > 2.5 ? uPaneTilt * 4.0 : uPaneTilt;
	float f0 = kind > 2.5 ? uF0 * 2.5 : uF0;
	vec3 N = normalize( N0 + Rt * ( ( p1 - 0.5 ) * tilt + wav.x * 0.012 ) + Up * ( ( p2 - 0.5 ) * tilt + wav.y * 0.012 ) );
	float NdV = clamp( dot( N, V ), 0.0, 1.0 );
	float F = f0 + ( 1.0 - f0 ) * pow( 1.0 - NdV, 5.0 );
	// 玻璃上的浮灰：越靠下越多（反射变糊、叠一层被照亮的灰）
	float dust = clamp( smoothstep( 0.3, - 0.6, vLocal.y / hw.y ) * 0.5 + 0.35 * gNoise( vLocal * 5.0 + seed * 3.0 ) - 0.12, 0.0, 1.0 );
	if ( kind > 2.5 ) dust *= 0.4;
	// 室内
	vec3 rd = vec3( - dot( V, Rt ), - dot( V, Up ), - dot( V, N0 ) );
	vec3 Sl = vec3( dot( uSunDir, Rt ), dot( uSunDir, Up ), dot( uSunDir, N0 ) );
	vec3 ro = vec3( vLocal, 0.0 );
	vec3 inner = roomColor( ro, rd, hw, vRoom, seed, Sl, grid, kind );
	float sunIn = Sl.z > 0.0 ? 1.0 : 0.0;
	if ( kind < 0.5 ) {
		float r1 = gHash( vec2( seed, 2.7 ) );
		vec3 lampBack = vec3( 1.0, 0.72, 0.42 ) * ( roomLamp( seed, kind, uNight ) * 0.085 * uNight ); // 夜里屋里的灯把窗帘照得半透亮（白天为 0，不改变原来的画面）
		// 窗帘：两侧束起，被窗外的阳光照得半透明发亮，窗棂的影子也落在上面
		vec3 pc = ro + rd * ( - 0.14 / rd.z );
		float cm = curtainMask( pc.x, hw, seed ) * step( abs( pc.y ), hw.y + 0.3 );
		float fold = 0.68 + 0.32 * sin( pc.x * 46.0 + seed * 11.0 + 0.5 * sin( pc.y * 3.0 ) );
		float sm = sunIn * paneMask( pc.xy + Sl.xy * ( 0.14 / max( Sl.z, 1e-3 ) ), hw, grid, kind );
		vec3 cc = mix( vec3( 0.78, 0.74, 0.64 ), mix( vec3( 0.74, 0.66, 0.42 ), vec3( 0.6, 0.68, 0.76 ), step( 0.5, fract( seed * 6.3 ) ) ), step( 0.4, fract( seed * 4.1 ) ) );
		inner = mix( inner, cc * fold * ( uSkyAmb * 1.2 + uSunCol * 0.1 * sm + lampBack ), cm );
		// 百叶帘：拉下一部分
		if ( r1 > 0.62 ) {
			vec3 pb = ro + rd * ( - 0.09 / rd.z );
			float drop = vSize.y * ( 0.25 + 0.6 * gHash( vec2( seed, 5.9 ) ) );
			float ib = smoothstep( hw.y - drop - 0.01, hw.y - drop + 0.01, pb.y ) * step( abs( pb.x ), hw.x + 0.06 );
			float fr = fract( pb.y * 26.0 );
			float smb = sunIn * paneMask( pb.xy + Sl.xy * ( 0.09 / max( Sl.z, 1e-3 ) ), hw, grid, kind );
			inner = mix( inner, vec3( 0.66, 0.64, 0.58 ) * ( 0.45 + 0.55 * fr ) * ( uSkyAmb * 1.15 + uSunCol * 0.05 * smb + lampBack ), ib * ( 1.0 - smoothstep( 0.68, 0.8, fr ) ) );
		}
		// 薄纱帘：整窗罩一层
		if ( r1 < 0.3 ) {
			vec3 ps = ro + rd * ( - 0.05 / rd.z );
			float fs = 0.8 + 0.2 * sin( ps.x * 62.0 + seed * 5.0 );
			float sms = sunIn * paneMask( ps.xy + Sl.xy * ( 0.05 / max( Sl.z, 1e-3 ) ), hw, grid, kind );
			inner = mix( inner, vec3( 0.72, 0.7, 0.64 ) * fs * ( uSkyAmb * 1.25 + uSunCol * 0.09 * sms + lampBack ), 0.72 );
		}
	}
	// 洞口边缘的暗角：玻璃凹在墙里，靠近窗框的地方更暗
	float edge = kind > 0.5 && kind < 1.5 ? hw.x - length( vLocal ) : min( hw.x - abs( vLocal.x ), hw.y - abs( vLocal.y ) );
	inner *= 0.5 + 0.5 * smoothstep( 0.0, 0.16, edge );
	// 反射：外表面 + 中空玻璃内表面的一层重影
	vec3 R = reflect( - V, N );
	vec3 N2 = normalize( N + Rt * ( 0.022 * ( p2 - 0.3 ) ) + Up * ( 0.022 * ( p1 - 0.3 ) ) );
	vec3 R2 = reflect( - V, N2 );
	vec3 refl, refl2;
	if ( kind > 2.5 ) {
		// 阁楼窗在屋顶上、正对门前的大树：从地面看，倒影方向只会映到树冠的暗面。把方向抬到树冠之上，映出天空与云；
		// 体积云与天空里是同一片云（带光照），所以倒影里的云是清晰的，会随视角在玻璃上滑动
		vec3 Rs = normalize( vec3( R.x, R.y * 0.5 + 0.5, R.z ) );
		vec3 Rs2 = normalize( vec3( R2.x, R2.y * 0.5 + 0.5, R2.z ) );
		if ( uCloudOn > 0.5 ) {
			vec4 cl = textureCube( uCloudCube, Rs ) * 0.6 + textureCube( uCloudCube, Rs2 ) * 0.4;
			vec3 skyc = mix( skyBlue( Rs.y ), cl.rgb * cl.rgb * 4.0, cl.a * smoothstep( 0.015, 0.2, Rs.y ) );
			refl = skyc;
			refl2 = skyc * 0.6;
		} else {
			refl = envSample( vWPos, Rs, dust * 3.0 );
			refl2 = envSample( vWPos, Rs2, dust * 3.0 + 1.0 );
		}
	} else {
		refl = envSample( vWPos, R, dust * 3.0 );
		refl2 = envSample( vWPos, R2, dust * 3.0 + 1.0 );
	}
	// 夜晚：反射贴图是白天拍的，整体压暗成夜色
	float envK = mix( 1.0, 0.1, uNight );
	refl *= envK; refl2 *= envK;
	// 太阳高光：窄的镜面核 + 两圈柔和的光晕（只有太阳在玻璃正面时才出现）
	float sd = max( dot( R, uSunDir ), 0.0 );
	vec3 glint = uSunCol * sunIn * ( pow( sd, 1800.0 ) * 26.0 + pow( sd, 150.0 ) * 0.8 + pow( sd, 12.0 ) * 0.045 );
	vec3 col = inner * ( 1.0 - F ) * uTrans * vec3( 0.92, 0.98, 0.95 ) + ( refl + refl2 * 0.3 ) * F * vec3( 0.93, 0.98, 1.0 ) + glint * F;
	col += dust * 0.05 * ( uSkyAmb + uSunCol * 0.06 * max( dot( N0, uSunDir ), 0.0 ) );
	gl_FragColor = vec4( col, 1.0 );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	#include <fog_fragment>
}`;

/** 收集所有窗玻璃面片，最后合成一个 Mesh（一次绘制调用） */
export class GlassBuilder {
  constructor() { this.pos = []; this.nrm = []; this.loc = []; this.size = []; this.room = []; this.misc = []; this.idx = []; this.n = 0; }
  _v(p, nx, nz, u, v, w, h, o) {
    this.pos.push(p[0], p[1], p[2]); this.nrm.push(nx, 0, nz);
    this.loc.push(u, v); this.size.push(w, h);
    this.room.push(o.side, o.up, o.down, o.depth);
    this.misc.push(o.seed, o.cols, o.rows, o.kind || 0);
  }
  /** 矩形窗：中心 (cx, cy, cz)，法线 (nx, 0, nz) 水平朝外；o：side/up/down/depth 房间尺寸，seed 随机种子，cols/rows 窗格，kind（0 普通窗 / 2 门厅玻璃） */
  quad(cx, cy, cz, nx, nz, w, h, o) {
    const rx = nz, rz = -nx, i = this.n;
    for (const [su, sv] of [[-1, -1], [1, -1], [1, 1], [-1, 1]]) this._v([cx + rx * su * w / 2, cy + sv * h / 2, cz + rz * su * w / 2], nx, nz, su * w / 2, sv * h / 2, w, h, o);
    this.idx.push(i, i + 1, i + 2, i, i + 2, i + 3);
    this.n += 4;
  }
  /** 圆窗：kind = 1（阁楼：十字窗棂 + 内圈，没有窗帘） */
  disc(cx, cy, cz, nx, nz, r, o, seg = 28) {
    const rx = nz, rz = -nx, i = this.n;
    this._v([cx, cy, cz], nx, nz, 0, 0, r * 2, r * 2, o);
    for (let k = 0; k < seg; k++) {
      const a = (k / seg) * Math.PI * 2, u = Math.cos(a) * r, v = Math.sin(a) * r;
      this._v([cx + rx * u, cy + v, cz + rz * u], nx, nz, u, v, r * 2, r * 2, o);
    }
    for (let k = 0; k < seg; k++) this.idx.push(i, i + 1 + k, i + 1 + ((k + 1) % seg));
    this.n += seg + 1;
  }
  build() {
    const g = new THREE.BufferGeometry();
    g.setAttribute('position', new THREE.Float32BufferAttribute(this.pos, 3));
    g.setAttribute('normal', new THREE.Float32BufferAttribute(this.nrm, 3));
    g.setAttribute('aLocal', new THREE.Float32BufferAttribute(this.loc, 2));
    g.setAttribute('aSize', new THREE.Float32BufferAttribute(this.size, 2));
    g.setAttribute('aRoom', new THREE.Float32BufferAttribute(this.room, 4));
    g.setAttribute('aMisc', new THREE.Float32BufferAttribute(this.misc, 4));
    g.setIndex(this.idx);
    return g;
  }
}

/** 天空渐变小立方体贴图：环境贴图烘焙失败时的退路（此时 uFlip = -1） */
function skyCubeFallback() {
  const mk = (top, bottom) => {
    const c = document.createElement('canvas');
    c.width = c.height = 16;
    const x = c.getContext('2d'), g = x.createLinearGradient(0, 0, 0, 16);
    g.addColorStop(0, top); g.addColorStop(1, bottom);
    x.fillStyle = g; x.fillRect(0, 0, 16, 16);
    return c;
  };
  const sky = mk('#3f74d8', '#cfe0f4'), gnd = mk('#a8b890', '#5c7a3a');
  const t = new THREE.CubeTexture([sky, sky, mk('#5b8fe6', '#7fb0f0'), gnd, sky, sky]);
  t.colorSpace = THREE.SRGBColorSpace;
  t.needsUpdate = true;
  return t;
}

/** 玻璃材质。o：sunDir、sunCol（颜色 × 强度）、skyAmb（天光）、envPos（环境贴图的拍摄点）、cloudCube（云的密度场，阁楼窗映天用） */
export function createGlassMaterial(o) {
  return new THREE.ShaderMaterial({
    // fog: true 的自定义着色器必须自带雾的 uniform（three 在渲染时直接往里写值）
    uniforms: Object.assign({}, THREE.UniformsUtils.clone(THREE.UniformsLib.fog), {
      uEnv: { value: skyCubeFallback() },
      uFlip: { value: -1 },
      uEnvPos: { value: o.envPos.clone() },
      uBoxMin: { value: new THREE.Vector3(-34, 0, -34) },
      uBoxMax: { value: new THREE.Vector3(46, 0, 34) },
      uWallH: { value: 4.2 },
      uSunDir: { value: o.sunDir.clone() },
      uSunCol: { value: o.sunCol.clone() },
      uSkyAmb: { value: o.skyAmb.clone() },
      uF0: { value: 0.14 },
      uTrans: { value: 0.55 },
      uPaneTilt: { value: 0.03 },
      uCloudCube: { value: o.cloudCube || null },
      uCloudOn: { value: o.cloudCube ? 1 : 0 },
      uNight: { value: 0 }, // 1 = 夜晚：大部分窗户亮起灯，倒影压暗
    }),
    vertexShader: VS, fragmentShader: FS, fog: true,
  });
}

/**
 * 在 pos 处拍一张静态场景的立方体贴图（半浮点、带 mipmap，供玻璃反射取样）。
 * 拍摄时隐藏半透明物体（粒子、水面、光柱、玻璃本身）与 noReflect 标记的物体。
 */
export function bakeGlassEnv(renderer, scene, pos, size, hide = []) {
  const rt = new THREE.WebGLCubeRenderTarget(size, { type: THREE.HalfFloatType, generateMipmaps: true, minFilter: THREE.LinearMipmapLinearFilter, magFilter: THREE.LinearFilter });
  const cam = new THREE.CubeCamera(0.2, 30000, rt);
  cam.position.copy(pos);
  const hidden = [];
  scene.traverse((o) => {
    const m = o.material;
    if (o.visible && (o.isPoints || o.isSprite || o.isLine || o.userData.noReflect || (m && !Array.isArray(m) && m.transparent) || hide.includes(o))) { o.visible = false; hidden.push(o); }
  });
  const prev = renderer.getRenderTarget();
  renderer.shadowMap.needsUpdate = true; // 第一面渲染时更新一次阴影贴图，其余五面复用
  cam.update(renderer, scene);
  renderer.setRenderTarget(prev);
  for (const o of hidden) o.visible = true;
  return rt.texture;
}

// ---------- 温室的玻璃 ----------
// 通透（基本不挡视线）+ 菲涅尔倒影（与窗玻璃同一张花园环境贴图：天空、云、树）+ 太阳高光 + 每块玻璃各有一点歪斜 + 靠下的一点浮灰。
// 与窗玻璃共用同一组 uniform（环境贴图、太阳、天光、昼夜），昼夜切换时不用另外设置。
// 预乘 alpha 输出：倒影是「加」在背景上的，alpha 只负责压暗背后的景物。
const GH_VS = `
varying vec3 vWPos;
varying vec3 vWNrm;
#include <common>
#include <fog_pars_vertex>
void main() {
	vec4 wp = modelMatrix * vec4( position, 1.0 );
	vWPos = wp.xyz;
	vWNrm = normalize( mat3( modelMatrix ) * normal );
	vec4 mvPosition = viewMatrix * wp;
	gl_Position = projectionMatrix * mvPosition;
	#include <fog_vertex>
}
`;
const GH_FS = `
uniform samplerCube uEnv;
uniform float uFlip;
uniform vec3 uEnvPos;
uniform vec3 uBoxMin;
uniform vec3 uBoxMax;
uniform float uWallH;
uniform vec3 uSunDir;
uniform vec3 uSunCol;
uniform vec3 uSkyAmb;
uniform float uNight;
uniform vec4 uGh; // x 正面反射率, y 每块玻璃的歪斜, z 玻璃本体的雾度, w 倒影强度
uniform vec3 uGhLamp[ 2 ]; // 屋里两盏壁灯的位置（北墙内侧）
uniform vec3 uGhLampCol;   // 灯的颜色 × 强度：与照亮地面的那组点光源同一个 uniform，夜里点亮、白天为 0
varying vec3 vWPos;
varying vec3 vWNrm;
#include <common>
#include <fog_pars_fragment>
${GLASS_NOISE_GLSL}
${GLASS_ENV_GLSL}
void main() {
	vec3 N0 = normalize( vWNrm );
	vec3 V = normalize( cameraPosition - vWPos );
	if ( dot( N0, V ) < 0.0 ) N0 = - N0; // 两面都看得到：法线翻向镜头
	vec3 T = normalize( abs( N0.y ) > 0.9 ? cross( N0, vec3( 1.0, 0.0, 0.0 ) ) : cross( vec3( 0.0, 1.0, 0.0 ), N0 ) );
	vec3 U = cross( N0, T );
	vec2 q = vec2( dot( vWPos, T ), dot( vWPos, U ) );
	// 所在的那一块玻璃（分块跟着立柱 / 椽子走）：屋面与北墙柱距 2.33 米，南墙门洞两边各两块、柱距 2.7 米，两头的山墙柱距 2.25 米
	bool roof = abs( N0.y ) > 0.5;
	bool alongX = roof || abs( N0.z ) > abs( N0.x );
	bool transom = alongX && ! roof && vWPos.z > - 28.5 && abs( vWPos.x ) < 1.6; // 南墙门洞上方的那块横窗
	float cellW = alongX ? 2.3333 : 2.25, col = ( ( alongX ? vWPos.x : vWPos.z ) + ( alongX ? 7.0 : 33.0 ) ) / cellW;
	vec2 pane = vec2( floor( col ), roof ? 3.0 : 0.0 );
	float ey = roof || ! alongX ? min( vWPos.y - 3.0, 4.7 - vWPos.y ) * 2.83 : min( vWPos.y - 0.5, 3.0 - vWPos.y ); // 到上下两边的距离（窗台 / 檐口 / 屋脊）
	if ( alongX && ! roof && vWPos.z > - 28.5 ) { // 南墙
		if ( transom ) { cellW = 3.2; col = ( vWPos.x + 1.6 ) / cellW; pane = vec2( 7.0, 1.0 ); ey = min( vWPos.y - 2.5, 3.0 - vWPos.y ); }
		else { cellW = 2.7; col = ( abs( vWPos.x ) - 1.6 ) / cellW; pane = vec2( floor( col ) + ( vWPos.x > 0.0 ? 2.0 : 0.0 ), 1.0 ); }
	}
	float edge = min( min( fract( col ), 1.0 - fract( col ) ) * cellW, ey ); // 到最近一根立柱 / 椽子 / 上下边的距离（米）
	float p1 = gHash( pane * 1.37 + 3.1 ), p2 = gHash( pane * 2.11 + 7.7 );
	// 每块玻璃各有一点固定的歪斜（倒影在玻璃之间断开），再叠一层老玻璃的波纹
	vec2 wav = vec2( gNoise( q * 2.3 ), gNoise( q * 2.3 + 31.7 ) ) - 0.5;
	vec3 N = normalize( N0 + T * ( ( p1 - 0.5 ) * uGh.y + wav.x * 0.012 ) + U * ( ( p2 - 0.5 ) * uGh.y + wav.y * 0.012 ) );
	float NdV = clamp( dot( N, V ), 0.0, 1.0 );
	float F = uGh.x + ( 1.0 - uGh.x ) * pow( 1.0 - NdV, 5.0 );
	// 倒影：环境贴图是白天拍的，夜里整体压暗
	vec3 R = reflect( - V, N );
	vec3 refl = envSample( vWPos, R, 0.6 ) * mix( 1.0, 0.1, uNight );
	// 太阳高光：窄的镜面核 + 两圈柔和的光晕
	float sd = max( dot( R, uSunDir ), 0.0 );
	vec3 glint = uSunCol * ( pow( sd, 1800.0 ) * 26.0 + pow( sd, 150.0 ) * 0.8 + pow( sd, 12.0 ) * 0.045 );
	// 屋里的两盏壁灯：玻璃上的灯影（镜像处最亮，亮度不随距离变、大小跟着灯罩走）+ 周围两圈光晕（随距离变淡）+ 被灯照亮的浮灰
	vec3 lampSpec = vec3( 0.0 ), lampDust = vec3( 0.0 );
	for ( int i = 0; i < 2; i ++ ) {
		vec3 L = uGhLamp[ i ] - vWPos;
		float d2 = dot( L, L );
		vec3 Ld = L * inversesqrt( d2 );
		float att = 1.0 / ( d2 + 1.5 );
		// 只有灯在镜头这一侧时玻璃才映得出它；灯在另一侧时，从这边只能透过玻璃看到灯本身（靠下面被照亮的浮灰）
		float sdL = max( dot( R, Ld ), 0.0 );
		// 镜像的大小 ≈ 灯罩半宽 / 距离：指数 k = 2·ln2 / 半高宽²（171 = 2·ln2 / 0.09²）；上下限分别防止近处糊成一片、远处被波纹打碎
		float k = clamp( 171.0 * d2, 16.0, 600.0 );
		lampSpec += pow( sdL, k ) * 0.16 + att * ( pow( sdL, 40.0 ) * 0.25 + pow( sdL, 10.0 ) * 0.05 );
		lampDust += att * abs( dot( N0, Ld ) );
	}
	lampSpec *= uGhLampCol; lampDust *= uGhLampCol;
	// 玻璃本体：很淡的一层水绿色；墙面的玻璃越靠下浮灰越多（屋面没有），贴着窗框的一圈再脏一点
	float dust = roof ? 0.0 : clamp( smoothstep( 0.3, - 0.6, ( vWPos.y - 0.5 ) / 2.5 ) * 0.5 + 0.35 * gNoise( q * 5.0 + 3.0 ) - 0.12, 0.0, 1.0 );
	float rim = smoothstep( 0.22, 0.03, edge ) * ( 0.55 + 0.45 * gNoise( q * 9.0 + 11.0 ) );
	float body = uGh.z + 0.07 * dust + 0.1 * rim;
	vec3 haze = vec3( 0.78, 0.92, 0.9 ) * ( uSkyAmb * 0.9 + uSunCol * 0.06 * max( dot( N0, uSunDir ), 0.0 ) );
	gl_FragColor = vec4( ( refl * vec3( 0.93, 0.98, 1.0 ) + glint + lampSpec ) * F * uGh.w + ( haze + lampDust * 0.2 ) * body, clamp( body + F * 0.5, 0.0, 1.0 ) );
	#include <tonemapping_fragment>
	#include <colorspace_fragment>
	// 雾：输出是预乘 alpha，雾色也要乘上 alpha 才不会在远处发白
	#ifdef USE_FOG
		#ifdef FOG_EXP2
			float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
		#else
			float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
		#endif
		gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor * gl_FragColor.a, fogFactor );
	#endif
}
`;
/** 温室玻璃材质。U：窗玻璃材质的 uniform（共用其中的环境贴图、太阳、天光与昼夜） */
export function createGreenhouseGlassMaterial(U, lampCol) {
	return new THREE.ShaderMaterial({
		// fog: true 的自定义着色器必须自带雾的 uniform（three 在渲染时直接往里写值）
		uniforms: Object.assign({}, THREE.UniformsUtils.clone(THREE.UniformsLib.fog), {
			uEnv: U.uEnv, uFlip: U.uFlip, uEnvPos: U.uEnvPos, uBoxMin: U.uBoxMin, uBoxMax: U.uBoxMax, uWallH: U.uWallH,
			uSunDir: U.uSunDir, uSunCol: U.uSunCol, uSkyAmb: U.uSkyAmb, uNight: U.uNight,
			uGh: { value: new THREE.Vector4(0.16, 0.03, 0.05, 1.0) },
			uGhLamp: { value: [new THREE.Vector3(0, -100, 0), new THREE.Vector3(0, -100, 0)] }, // 位置由 world.js 在挂灯时写入
			uGhLampCol: lampCol || { value: new THREE.Color(0, 0, 0) },
		}),
		vertexShader: GH_VS, fragmentShader: GH_FS,
		transparent: true, depthWrite: false, side: THREE.DoubleSide, premultipliedAlpha: true, fog: true,
	});
}
