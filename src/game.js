// 游戏主体：渲染器、场景、各系统的更新循环，以及伤害/击杀/爆炸等全局规则
import * as THREE from 'three';
import { createWorld } from './world.js';
import { PostFX } from './post.js';
import { OutputPass } from 'three/addons/postprocessing/OutputPass.js';
import { GI, installGI } from './gi.js';

installGI();
import { FX } from './fx.js';
import { createRain } from './rain.js';
import { AudioSys } from './audio.js';
import { Input, PlayerController } from './player.js';
import { HUD } from './hud.js';
import { SpectateMode } from './spectate.js';
import { ProjectileSystem } from './projectiles.js';
import { ZoneSystem, DeploySystem, Pickups } from './effects.js';
import { SingularitySystem } from './singularity.js';
import { OrbSystem } from './orb.js';
import { BarrageSystem } from './barrage.js';
import { Character, MOUNT_RAISE, MOUNT_HIT_R, MOUNT_HIT_H } from './character.js';
import { buildMech } from './mech.js';
import { AtomicBreath } from './atomic.js';
import { buildProp } from './rigs.js';
import { CLASSES, TEAMS } from './classes.js';
import { cleanName } from './net.js';
import { createMode, JOIN_WAIT } from './modes.js';
import { raycast, raySphere, rayCylinder, groundAt } from './physics.js';
import { rand, pick, clamp, damp, isHi, TAU } from './util.js';

const _v = new THREE.Vector3(), _d = new THREE.Vector3(), _p = new THREE.Vector3();
const _sz = new THREE.Vector2();
const _hc = { t: 0, target: null, head: false };
/** 分档衰减：f = 到爆心的距离 / 爆炸半径，落进哪一档就取哪一档的系数（超出最后一档按最后一档算） */
function tierK(tiers, f) {
  for (const [lim, k] of tiers) if (f <= lim) return k;
  return tiers[tiers.length - 1][1];
}
// 连杀窗口：在这个时间内再次击杀，链上计数 +1，本次为队伍贡献的分数也 +1（1 → 2 → 3 → 4 封顶）
const MULTI_WIN = 4.5;
// ---------- 深度预通道 ----------
// 主通道里被挡住的像素也在算完整的光照（实测 2880×1800、超高：平均每个像素算了 1.6 遍）。先只画一遍深度，
// 主通道用默认的 LEQUAL 深度测试，被挡住的像素在跑光照之前就被丢掉。预通道的位置运算与 three 的 project_vertex
// 逐条相同，深度与主通道逐位一致，所以画面逐像素不变（实测主通道 24.4 → 14.6 ms，预通道本身 1.6 ms）。
// 顶点被着色器挪动过（树篱随风摆、草叶）或片元里有自定义 discard（积水）的材质不进预通道：它们的深度对不上。
const PP_VS = `void main() {
	vec4 mvPosition = vec4( position, 1.0 );
#ifdef USE_INSTANCING
	mvPosition = instanceMatrix * mvPosition;
#endif
	mvPosition = modelViewMatrix * mvPosition;
	gl_Position = projectionMatrix * mvPosition;
}`;
const PP_FS = 'void main() { gl_FragColor = vec4( 0.0 ); }';
// three（r187）标准写法里对 transformed / mvPosition / gl_Position 的赋值；除此之外的任何赋值都算「挪动过位置」
const PP_STD_ASSIGN = [
  /^transformed = vec3\( position \)/,
  /^transformed \*= morphTargetBaseInfluence/,
  /^transformed \+= getMorph\(/,
  /^transformed = \( bindMatrixInverse \* skinned \)\.xyz/,
  /^transformed \+= normalize\( objectNormal \) \* \( texture2D\( displacementMap/,
  /^mvPosition = vec4\( transformed, 1\.0 \)/,
  /^mvPosition = batchingMatrix \* mvPosition/,
  /^mvPosition = instanceMatrix \* mvPosition/,
  /^mvPosition = modelViewMatrix \* mvPosition/,
  /^gl_Position = projectionMatrix \* mvPosition/,
];
const PP_ASSIGN = /(^|[^A-Za-z0-9_.])(transformed|mvPosition|gl_Position)\s*(\.\s*[xyzw]+\s*)?(\[[^\]]*\]\s*)?[+\-*/%&|^]?=[^=]/g;
// three 标准写法里的 discard / gl_FragDepth
const PP_STD_DISCARD = /^(if \( (diffuseColor\.a == 0\.0|clipped|diffuseColor\.a < alphaTest|diffuseColor\.a < getAlphaHashThreshold\( vPosition \)|clipOpacity == 0\.0|dot\( vClipPosition, plane\.xyz \) > plane\.w) \) )?discard;/;
const PP_STD_FRAGDEPTH = /^gl_FragDepth = vIsPerspective == 0\.0 \? gl_FragCoord\.z : log2\( vFragDepth \)/;
/** 顶点着色器有没有在 three 的标准写法之外改过位置 */
function ppVertexOk(vs) {
  for (const raw of vs.split('\n')) {
    const l = raw.trim();
    if (!/transformed|mvPosition|gl_Position/.test(l)) continue;
    PP_ASSIGN.lastIndex = 0;
    let m;
    while ((m = PP_ASSIGN.exec(l))) {
      if (!PP_STD_ASSIGN.some((re) => re.test(l.slice(m.index + m[1].length)))) return false;
    }
  }
  return true;
}
/** 片元着色器有没有自定义 discard 或改写深度 */
function ppFragmentOk(fs) {
  for (const raw of fs.split('\n')) {
    const l = raw.trim();
    if (l.startsWith('#') || l.startsWith('//')) continue; // 宏定义（three 的前缀里有 #define gl_FragDepthEXT gl_FragDepth）与注释
    if (l.includes('discard') && !PP_STD_DISCARD.test(l)) return false;
    if (/gl_FragDepth\s*=[^=]/.test(l) && !PP_STD_FRAGDEPTH.test(l)) return false;
  }
  return true;
}
/** 屏幕折射（爆炸冲击波）的强度：按原来的 60% 算——大爆炸仍然比小爆炸强，但不至于把整幅画面推歪 */
const SHOCK_SCALE = 0.6;
const NAMES = {
  plants: ['小芽', '藤藤', '葵葵', '豆豆', '果果', '叶叶', '苗苗', '朵朵'],
  zombies: ['老王', '阿强', '大壮', '胖虎', '阿珍', '老李', '小钢', '阿福'],
};

export class Game {
  constructor(container, settings) {
    this.settings = settings;
    // 画布自带的抗锯齿只有「中 / 低」直出时用得上：「高 / 超高」最后一步只是把一张全屏图贴到画布上，多重采样对画面
    // 没有任何影响，却要让显卡每帧多做一次整幅画面的 resolve（实测 2880×1800 约 2.7 ms）。所以启动时是高 / 超高就不开；
    // 之后切到「中 / 低」时由 _directMsaa 画进带 MSAA 的离屏目标再输出，抗锯齿照旧。
    this._canvasAA = !isHi(settings.quality);
    const r = this.renderer = new THREE.WebGLRenderer({ antialias: this._canvasAA, stencil: true, powerPreference: 'high-performance' }); // 模板缓冲：击杀者轮廓只画最外面一圈（见 player.js 的 maskMaterial）
    r.shadowMap.enabled = settings.quality !== 'low';
    r.shadowMap.type = THREE.PCFShadowMap;
    r.shadowMap.autoUpdate = false; // 阴影每帧只在主渲染前更新一次（后处理链里还有额外的场景渲染）
    // 不透明物体按「包围球中心到镜头的距离」从近到远画：three 默认先按材质 id 再按 z 排序，而静态世界的网格原点都在
    // (0,0,0)，z 完全相同，等于按创建顺序画，被挡住的像素白算一遍光照与阴影采样。实测（2880×1800、超高）主通道 31.8 → 30.3 ms。
    // 只在没有深度预通道的帧里用（开抗锯齿、中 / 低）：有预通道时主通道的先后不影响开销，改用 three 默认顺序（见 render）。
    // 注意：共面处的深度平局由绘制顺序决定，这个顺序会让极少量像素换一个赢家（实测 12 个视角 0.005%–0.64%，都是共面的
    // 贴花、栅栏底座这类地方），所以它不是逐像素不变的。
    const sortDist = (o) => {
      let c = o._wc;
      if (!c) {
        c = [0, 0, 0];
        const geo = o.geometry;
        const bs = (o.isInstancedMesh && o.boundingSphere) || (geo && (geo.boundingSphere || (geo.computeBoundingSphere(), geo.boundingSphere)));
        if (bs) c = [bs.center.x, bs.center.y, bs.center.z];
        o._wc = c;
      }
      const m = o.matrixWorld.elements, p = this.camera.position;
      const x = m[0] * c[0] + m[4] * c[1] + m[8] * c[2] + m[12] - p.x;
      const y = m[1] * c[0] + m[5] * c[1] + m[9] * c[2] + m[13] - p.y;
      const z = m[2] * c[0] + m[6] * c[1] + m[10] * c[2] + m[14] - p.z;
      return Math.sqrt(x * x + y * y + z * z);
    };
    this._distSort = (a, b) => {
      if (a.groupOrder !== b.groupOrder) return a.groupOrder - b.groupOrder;
      if (a.renderOrder !== b.renderOrder) return a.renderOrder - b.renderOrder;
      const da = sortDist(a.object), db = sortDist(b.object);
      if (da !== db) return da - db;
      if (a.material.id !== b.material.id) return a.material.id - b.material.id;
      return a.id - b.id;
    };
    r.setOpaqueSort(this._distSort);
    // Khronos PBR Neutral：亮部不会像 ACES 那样被压灰、偏色，鲜艳的卡通配色能原样保留；曝光相应调低
    r.toneMapping = THREE.NeutralToneMapping;
    r.toneMappingExposure = 1.0;
    container.appendChild(r.domElement);

    this.scene = new THREE.Scene();
    this.camera = new THREE.PerspectiveCamera(64, 16 / 9, 0.08, 900);
    this.w = window.innerWidth; this.h = window.innerHeight;
    this.gi = new GI();
    /** 加载页显示着色器编译进度用的回调（见 warmup）：只在启动阶段设置，之后为 null */
    this.onWarmup = null;
  }

  /**
   * 异步创建游戏：场景构建（createWorld）要一两秒，分成几段、每段之间让出一帧，加载页才能显示当前在做什么。
   * step（可选）：(stage, label, f) => Promise；stage 是 'world'（场景构建）或 'sys'（渲染与界面初始化），f 是该阶段完成的比例。
   */
  static async create(container, settings, step = null) {
    const g = new Game(container, settings);
    await g.init(step);
    return g;
  }

  async init(step = null) {
    const settings = this.settings, r = this.renderer;
    const tick = (stage, label, f) => (step ? step(stage, label, f) : null);
    this.world = await createWorld(this.scene, { quality: settings.quality, renderer: r, gi: this.gi, step: (label, f) => tick('world', label, f) });
    await tick('sys', '初始化渲染与界面', 0);
    this.post = null;
    if (isHi(settings.quality)) this.enablePost();
    this.fx = new FX(this.scene, this.camera, document.getElementById('fxlayer'));
    this.fx.setQuality(settings.quality);
    // 僵尸老家的小雨（雨丝 / 水花 / 涟漪，全部由 GPU 按时间算出来）
    this.rain = createRain(this.scene, { quality: settings.quality, puddleAt: this.world.puddleAt });
    // 特效要查「爆炸点正下方的表面」，让气浪和扬尘贴在地面上而不是悬在爆炸点的高度
    this.fx.groundAt = (x, z, y) => groundAt(this.world.cols, x, z, y, 0.3, 0);
    this.audio = new AudioSys();
    this.audio.setVolume(settings.volume);
    this.input = new Input(r.domElement);
    this.hud = new HUD(this);
    this.player = new PlayerController(this);
    this.player.sens = settings.sens;
    this.player.view = new SpectateMode(this); // 阵亡后的观战模式
    this.projectiles = new ProjectileSystem(this);
    this.zones = new ZoneSystem(this);
    this.deploy = new DeploySystem(this);
    this.orbs = new OrbSystem(this); // 老兵的「震荡光球」
    this.holes = new SingularitySystem(this); // 小鬼的终极技能「坍缩奇点」
    this.barrage = new BarrageSystem(this); // 海盗船长的终极技能「定点炮击」
    this.pickups = new Pickups(this, this.world.pickups);
    // 能量屏障是「举盾时才创建」的：先在场景里放一块隐藏的，着色器在加载阶段就编译好（见 warmup）
    const shieldWarm = buildProp('armShield');
    shieldWarm.visible = false;
    this.scene.add(shieldWarm);
    const mechWarm = buildMech(this.scene.environment); // 机甲：开场前预编译着色器（不可见地挂在场景里；骑乘时另建一台）
    mechWarm.root.visible = false;
    this.scene.add(mechWarm.root);
    const atomicWarm = new AtomicBreath({ radius: 1, lights: false }); // 原子吐息：同样先挂一个隐藏的，着色器在加载阶段就编译好（骑乘时另建一个）
    atomicWarm.group.visible = false;
    this.scene.add(atomicWarm.group);

    this.chars = []; this.structures = []; this.targets = []; this.timers = [];
    this.time = 0; this.over = false; this.nextId = 1;
    this.difficulty = 'normal'; this.teamSize = 5; this.playerTeam = 'plants';
    this.mode = null; this.state = 'menu'; this.attract = true; this.testMode = false; this.paused = false;
    this.onEnd = null; this.onPlayerSpawn = null; this.onIntroEnd = null;
    this.photo = null; // 截图模式控制器（入口脚本创建；主循环在渲染前调用它的 update）
    this.introPending = false; // 开场镜头正在播放（见 startMatch / step）
    this.nameI = { plants: 0, zombies: 0 };
    this.heat = 0; this.treeWarnT = -99;
    // 自适应分辨率：resScale 是「所选分辨率档位」的倍数，掉帧时下调、跑稳后再试着升回去。默认关（见 setAdaptive）
    this.adaptive = settings.adaptive === true; this.resScale = 1; this.ftEma = 1 / 60; this.slowT = 0; this.okT = 0; this.raiseWait = 6; this.lastRaise = -99;
    this._applyPR();

    this.resize();
    window.addEventListener('resize', () => this.resize());
  }

  /** 启动主循环：加载阶段（着色器预编译）结束后再调用——提前启动的话，第一帧会在预编译之前就开始同步编译着色器，白白多等一会儿 */
  start() {
    this.last = performance.now();
    this.frame = this.frame.bind(this);
    requestAnimationFrame(this.frame);
    this.startHiddenTicker();
  }

  /**
   * 页面看不见的时候（切到别的标签页、窗口被别的窗口完全盖住）浏览器会停掉 requestAnimationFrame：
   * 房主的模拟会跟着冻住，客人那边所有人都不动，自己被击倒后也等不到重生。
   * 这里用 Worker 里的定时器在这段时间接着推进模拟（只算不画）；页面看得见时主循环照常跑，这里什么都不做。
   */
  startHiddenTicker() {
    this.frameAt = performance.now();
    let w;
    try {
      // 主线程每处理完一拍才约下一拍（worker 里先等 33 毫秒再回话）：主线程再忙，消息也不会积压
      const url = URL.createObjectURL(new Blob(['onmessage=function(){setTimeout(function(){postMessage(0)},33)}'], { type: 'text/javascript' }));
      w = new Worker(url);
    } catch (err) { return; } // 用不了 Worker：退回「后台就冻住」
    let pending = false;
    const kick = () => { if (!pending) { pending = true; w.postMessage(0); } };
    w.onmessage = () => {
      pending = false;
      if (!document.hidden) return; // 页面看得见：主循环在管，不再约下一拍
      try {
        const now = performance.now();
        // 刚回到前台、主循环还没接上：等它；只有房主需要（客人自己的模拟停不停只影响他自己）
        if (now - this.frameAt >= 250 && !this.freeCam && !this._warming && !this.paused && this.state === 'playing' && this.net && this.net.role === 'host') {
          const dt = Math.min(0.25, (now - this.last) / 1000); // 定时器被拖慢时一次补几步，别让对局变成慢动作
          if (dt > 0) { const n = Math.max(1, Math.ceil(dt / 0.034)); for (let i = 0; i < n; i++) this.step(dt / n, true); }
          this.last = performance.now(); // 回到前台时主循环不会一次补一大步
        }
      } finally { kick(); } // 出了错也接着约下一拍：和主循环一样，单次出错不会让模拟停摆
    };
    document.addEventListener('visibilitychange', () => {
      if (document.hidden) kick();
      // 对局中的房主在后台不出声：模拟还在跑，枪炮声会一直响
      if (this.net && this.net.role === 'host' && this.state === 'playing') this.audio.setHidden(document.hidden);
    });
    if (document.hidden) kick();
  }

  // ---------- 渲染设置 ----------
  /** 屏幕原生像素比（最多 2 倍）；实际像素比 = 原生 × 分辨率档位 × resScale。分辨率档位与画质无关 */
  _basePR() { return Math.min(window.devicePixelRatio || 1, 2); }
  _applyPR() { this.renderer.setPixelRatio(this._basePR() * (this.settings.res || 1) * this.resScale); }
  /** 自适应分辨率的下限：所选档位的 60%，但不低于原生像素的 50%——选了 50% 档就不再自动往下调 */
  _adaptFloor() { return Math.max(0.6, 0.5 / (this.settings.res || 1)); }
  /**
   * 自适应分辨率（设置里默认关，打开后才生效）：连续 0.8 秒低于约 54 帧，就把内部分辨率按「耗时 ∝ 像素数」一步降到位（下限 0.6 倍）；
   * 之后跑稳一段时间再试着升回去，升上去又掉帧就退回来并把重试间隔翻倍（6 秒起，最长 60 秒）。
   * 帧耗时低于刷新间隔时（开着垂直同步）测不出余量，所以只能靠「升回去试试」来恢复清晰度。
   * 「超高」画质不做自适应：选了它就是要满分辨率，自动降分辨率会悄悄把画质拉回去。
   */
  _adapt(dt, now) {
    if (!this.adaptive || this.freeCam || this.settings.quality === 'ultra') return;
    this.ftEma += (dt - this.ftEma) * (1 - Math.exp(-dt / 0.25));
    if (this.ftEma > 0.0185) { this.okT = 0; this.slowT += dt; } else { this.slowT = 0; if (this.ftEma < 0.0172) this.okT += dt; }
    const floor = this._adaptFloor();
    if (this.slowT > 0.8 && this.resScale > floor) {
      if (now / 1000 - this.lastRaise < 3) this.raiseWait = Math.min(60, this.raiseWait * 2);
      this.resScale = Math.max(floor, this.resScale * clamp(Math.sqrt(0.0167 / this.ftEma), 0.7, 0.95));
      this._applyPR(); this.resize();
      this.slowT = 0; this.okT = 0; this.ftEma = 1 / 60;
    } else if (this.okT > this.raiseWait && this.resScale < 1) {
      this.resScale = Math.min(1, this.resScale * 1.08);
      this._applyPR(); this.resize();
      this.okT = 0; this.lastRaise = now / 1000;
    }
  }
  resize() {
    this.w = window.innerWidth; this.h = window.innerHeight;
    this.renderer.setSize(this.w, this.h);
    this.camera.aspect = this.w / this.h;
    this.camera.updateProjectionMatrix();
    if (this.post) this.post.setSize(this.w, this.h, this.renderer.getPixelRatio());
    if (this.world.resize) this.world.resize(this.w, this.h, this.renderer.getPixelRatio());
  }
  setQuality(q) {
    this.settings.quality = q;
    const r = this.renderer, sun = this.world.sun;
    this.resScale = 1; this.slowT = 0; this.okT = 0; this.raiseWait = 6;
    this._applyPR();
    const on = q !== 'low';
    if (sun) {
      sun.castShadow = on;
      const size = isHi(q) ? 2048 : 1024;
      if (sun.shadow.mapSize.x !== size) { sun.shadow.mapSize.set(size, size); if (sun.shadow.map) { sun.shadow.map.dispose(); sun.shadow.map = null; } }
    }
    if (r.shadowMap.enabled !== on) {
      r.shadowMap.enabled = on;
      this.scene.traverse((o) => { if (o.material) { const ms = Array.isArray(o.material) ? o.material : [o.material]; for (const m of ms) m.needsUpdate = true; } });
    }
    if (this.world.setQuality) this.world.setQuality(q);
    if (isHi(q) && !this.post) this.enablePost();
    if (this.post) this.post.setQuality(q);
    this.fx.setQuality(q);
    this.rain.setQuality(q);
    this.resize();
    this.warmup(); // 画质变了：阴影开关、灯光数量、是否走后处理都变了，着色器要重新编译
  }

  /** 分辨率档位（原生像素的 0.5 / 0.75 / 1）：只改像素比，不动阴影、后处理这些特效；帧数不够时仍会在这个档位之下再自动降 */
  setRes(r) {
    this.settings.res = r;
    this.resScale = 1; this.slowT = 0; this.okT = 0; this.raiseWait = 6;
    this._applyPR();
    this.resize();
  }

  /** 白天 / 夜晚：只换光照、天空与夜景物件，不重开对局（主菜单里切换时，藏在菜单背景后面的演示对局会跟着变） */
  setNight(on) {
    on = !!on;
    if (this.night === on) return;
    this.night = on;
    this.world.setNight(on);
    if (this.fx) this.fx.night = on; // 激光的线光只在夜晚生效
    if (this.post) this.post.setNight(on);
    this.hud.mmBg = null; // 小地图底图按当前光照重画
  }

  /** 抗锯齿（MSAA）采样数：只对走完后处理的「高 / 超高」有效；「中 / 低」直接画到画布，用的是画布自带的抗锯齿 */
  setMsaa(n) {
    this.settings.msaa = +n;
    if (this.post) this.post.setMsaa(n);
  }

  /** 自适应分辨率开关（设置里可改，默认关）：关掉立刻回到所选档位的满分辨率；打开后从满分辨率开始，掉帧才往下调 */
  setAdaptive(on) {
    this.adaptive = !!on;
    this.resScale = 1; this.slowT = 0; this.okT = 0; this.raiseWait = 6; this.ftEma = 1 / 60;
    this._applyPR();
    this.resize();
  }

  /** 开启后处理；个别设备创建失败时静默退回直接渲染 */
  enablePost() {
    try {
      const sun = this.world.sun;
      this.post = new PostFX(this.renderer, {
        scene: this.scene, camera: this.camera, quality: this.settings.quality, msaa: this.settings.msaa,
        sunDir: sun.position, sunColor: sun.color, staticRoot: this.world.root,
        cloud: this.world.cloud, cloudCube: this.world.skyU.uCloudCube.value,
      });
      if (this.night) this.post.setNight(true);
      this._installDepthPrepass();
    } catch (err) {
      console.warn('后处理不可用，改用直接渲染', err);
      this.post = null;
    }
  }

  // ---------- 深度预通道 ----------
  /** 这一帧会不会做深度预通道：走高 / 超高的后处理管线、关抗锯齿、渲染器没有改过深度的算法 */
  _ppActive() { return !!(this.post && isHi(this.settings.quality) && this._ppOn && this.post.msaa === 0); }

  /** 给后处理管线的场景通道装上深度预通道（只对走完后处理的「高 / 超高」生效） */
  _installDepthPrepass() {
    const r = this.renderer, cap = r.capabilities || {};
    // 对数深度 / 反向深度 / 全局裁剪面会改变深度的算法，预通道的深度对不上：直接不做
    this._ppOn = !cap.logarithmicDepthBuffer && !cap.reversedDepthBuffer && !(r.clippingPlanes && r.clippingPlanes.length);
    this._ppCache = new WeakMap();
    const rp = this.post.renderPass, orig = rp.render.bind(rp);
    rp.render = (renderer, wb, rb, dt, mask) => {
      // 多重采样目标每画一遍都会 resolve 并作废多重采样的深度缓冲：只在关抗锯齿时做预通道
      if (!this._ppActive() || !this._depthPrepass(renderer, rb)) return orig(renderer, wb, rb, dt, mask);
      const ac = renderer.autoClearColor, ad = renderer.autoClearDepth, as = renderer.autoClearStencil;
      renderer.autoClearColor = renderer.autoClearDepth = renderer.autoClearStencil = false; // 预通道已经清过屏、写过深度
      orig(renderer, wb, rb, dt, mask);
      renderer.autoClearColor = ac; renderer.autoClearDepth = ad; renderer.autoClearStencil = as;
    };
  }

  /**
   * 深度预通道：把不透明物体只画一遍深度（不写颜色），主通道随后用默认的 LEQUAL 深度测试，
   * 被挡住的像素在算光照之前就被丢掉。返回 false 表示这一帧没做预通道（主通道照常清屏）。
   */
  _depthPrepass(r, target) {
    const scene = this.scene, hidden = this._ppHidden || (this._ppHidden = []);
    hidden.length = 0;
    let n = 0;
    scene.traverseVisible((o) => {
      const m = o.material;
      if (!m) return;
      if (o.isMesh && !Array.isArray(m) && !o.isSkinnedMesh && !o.isBatchedMesh && this._ppOk(o, m)) { n++; return; }
      hidden.push(o);
    });
    if (n < 2) return false; // 几乎没有可预画的物体
    for (let i = 0; i < hidden.length; i++) hidden[i].visible = false;
    const om = scene.overrideMaterial, sh = r.shadowMap.needsUpdate;
    scene.overrideMaterial = this._ppMat || (this._ppMat = new THREE.ShaderMaterial({ vertexShader: PP_VS, fragmentShader: PP_FS, colorWrite: false }));
    r.shadowMap.needsUpdate = false; // 阴影贴图留给倒影通道或主通道更新
    r.setRenderTarget(target);
    r.render(scene, this.camera);
    r.shadowMap.needsUpdate = sh;
    scene.overrideMaterial = om;
    for (let i = 0; i < hidden.length; i++) hidden[i].visible = true;
    return true;
  }

  /** 这个物体的材质能不能进深度预通道（材质自身的开关；着色器文本的检查在 _ppShaderOk） */
  _ppOk(o, m) {
    if (m.transparent || m.depthWrite === false || m.depthTest === false || m.visible === false) return false;
    if (m.alphaTest > 0 || m.alphaHash || m.alphaToCoverage || m.polygonOffset || m.wireframe || m.side === THREE.BackSide) return false;
    if (m.displacementMap || m.userData.noPrepass || (m.clippingPlanes && m.clippingPlanes.length)) return false;
    const g = o.geometry;
    if (g && g.morphAttributes && g.morphAttributes.position) return false;
    return this._ppShaderOk(m);
  }

  /** 材质已编译的着色器里有没有在 three 的标准写法之外改过顶点位置 / 自定义 discard / 改写深度（按程序缓存） */
  _ppShaderOk(m) {
    const mp = this.renderer.properties.get(m);
    if (!mp || !mp.programs || mp.programs.size === 0) return false; // 还没编译过：这一帧先不进
    const gl = this._ppGl || (this._ppGl = this.renderer.getContext());
    for (const prog of mp.programs.values()) {
      let ok = this._ppCache.get(prog);
      if (ok === undefined) {
        const vs = gl.getShaderSource(prog.vertexShader), fs = gl.getShaderSource(prog.fragmentShader);
        ok = !!vs && !!fs && ppVertexOk(vs) && ppFragmentOk(fs);
        this._ppCache.set(prog, ok);
      }
      if (!ok) return false;
    }
    return true;
  }

  /** 当前画面缓冲的像素高度（雨丝按像素限宽用） */
  _bufH() { return this.post && isHi(this.settings.quality) ? this.post.composer.readBuffer.height : this.renderer.domElement.height; }

  /**
   * 原子吐息可见时：把场景里不透明物体的深度先画进一张离屏深度贴图，交给光束着色器做软遮挡。
   * 光束自己的解析深度只够挡住贴着它的墙面：命中点附近的光晕会被地面整片切出一个硬边圆洞（见 atomic.js 的 cut / soft）。
   * 草叶、粒子、玻璃、天空这些不进深度：草叶会把光晕切成麻点，其余的本来就不挡光。
   */
  _beamDepth() {
    let fx = null;
    for (const c of this.chars) {
      const a = c.mech && c.mech.atomic;
      if (a && a.beamMesh.visible && this._shown(a.group)) { fx = a; break; }
    }
    if (!fx) return;
    const r = this.renderer, cam = this.camera;
    let w, h;
    if (this.post && isHi(this.settings.quality)) { const b = this.post.composer.readBuffer; w = b.width; h = b.height; }
    else { r.getDrawingBufferSize(_sz); w = _sz.x; h = _sz.y; }
    if (!w || !h) return;
    let rt = this._beamRT;
    if (!rt || rt.width !== w || rt.height !== h) {
      if (rt) { rt.depthTexture.dispose(); rt.dispose(); }
      rt = this._beamRT = new THREE.WebGLRenderTarget(w, h, { depthBuffer: true });
      rt.depthTexture = new THREE.DepthTexture(w, h, THREE.UnsignedIntType);
      rt.depthTexture.minFilter = rt.depthTexture.magFilter = THREE.NearestFilter;
    }
    const rec = this._beamSwap(false);
    const rt0 = r.getRenderTarget(), ac = r.autoClear, sh = r.shadowMap.needsUpdate;
    r.shadowMap.needsUpdate = false; // 材质被换成了深度材质：这一遍不能顺带更新阴影贴图
    r.autoClear = true;
    r.setRenderTarget(rt);
    r.render(this.scene, cam);
    r.setRenderTarget(rt0);
    r.autoClear = ac; r.shadowMap.needsUpdate = sh;
    this._beamRestore(rec);
    fx.setSceneDepth(rt.depthTexture, w, h, cam.near, cam.far);
  }

  /**
   * 把场景里不透明物体的材质临时换成深度材质，返回还原用的记录（交给 _beamRestore）。
   * all = false：画深度那一遍用。不透明的换成深度材质，其余的（草叶、粒子、玻璃、天空等）整棵隐藏。
   * all = true ：预编译用，场景里每个物体都过一遍。不透明的（含当前不可见的）换成深度材质，其余的把材质摘掉，
   *              这样 compile 只看得到深度材质，不会顺带把别的材质的离屏变体也编译一遍。
   * 草叶不进深度：它的位置是顶点着色器按实例属性算的，深度材质画不对；而且草叶会把光晕切成麻点。
   */
  _beamSwap(all) {
    const mats = this._beamMats || (this._beamMats = new Map());
    const basic = (side) => { let d = mats.get(side); if (!d) { d = new THREE.MeshBasicMaterial({ colorWrite: false, side }); mats.set(side, d); } return d; };
    const alpha = (m) => {
      const key = m.map.uuid + m.alphaTest + m.side;
      let d = mats.get(key);
      if (!d) { d = new THREE.MeshBasicMaterial({ colorWrite: false, side: m.side, map: m.map, alphaTest: m.alphaTest }); mats.set(key, d); }
      return d;
    };
    const rec = { all, swapped: [], hidden: [], grass: this.world.grassShow ? this.world.grassShow(false) : true };
    const visit = (o) => {
      const m = o.material;
      if (!m) return;
      if (Array.isArray(m) || o.isSprite || o.isPoints || o.isLine || m.visible === false || m.transparent || m.depthWrite === false || m.isShaderMaterial) {
        if (all) o.material = null; else o.visible = false;
        rec.hidden.push(o, m);
        return;
      }
      rec.swapped.push(o, m);
      o.material = m.alphaTest > 0 && m.map ? alpha(m) : basic(m.side);
    };
    if (all) this.scene.traverse(visit); else this.scene.traverseVisible(visit);
    return rec;
  }

  /** 还原 _beamSwap 换掉的材质、可见性和草叶 */
  _beamRestore(rec) {
    for (let i = 0; i < rec.swapped.length; i += 2) rec.swapped[i].material = rec.swapped[i + 1];
    for (let i = 0; i < rec.hidden.length; i += 2) { rec.hidden[i].material = rec.hidden[i + 1]; if (!rec.all) rec.hidden[i].visible = true; }
    if (this.world.grassShow) this.world.grassShow(rec.grass);
  }

  /**
   * 深度材质预编译：第一次喷吐息时深度材质要现编译，会卡一下，所以在预编译阶段先把它们连同实例化 / 蒙皮等变体编译好。
   * 着色器程序按渲染目标区分（离屏 = 线性输出），所以挂一个 1×1 的离屏目标再编译。
   * compile 是同步的：换材质、编译、还原在同一个任务里做完；随后等驱动链接完，再把每个变体的 uniform 表取出来。
   */
  async _beamDepthWarm() {
    const r = this.renderer, props = r.properties;
    const rt = new THREE.WebGLRenderTarget(1, 1, { depthBuffer: true });
    const rec = this._beamSwap(true);
    const rt0 = r.getRenderTarget();
    try {
      r.setRenderTarget(rt);
      r.compile(this.scene, this.camera);
    } finally {
      r.setRenderTarget(rt0);
      this._beamRestore(rec);
      rt.dispose();
    }
    const list = this._beamMats ? [...this._beamMats.values()] : [];
    const pending = () => {
      for (const m of list) {
        const p = props.get(m);
        if (p && p.programs) for (const prog of p.programs.values()) if (!prog.isReady()) return true;
      }
      return false;
    };
    for (let i = 0; i < 300 && pending(); i++) await new Promise((res) => setTimeout(res, 10)); // 最多等 3 秒
    for (const m of list) {
      const p = props.get(m);
      if (p && p.programs) for (const prog of p.programs.values()) prog.getUniforms();
    }
  }

  /** 物体连同各级父节点是否都可见 */
  _shown(o) { for (let p = o; p; p = p.parent) if (!p.visible) return false; return true; }

  /** 直出画质用的离屏目标：与画布后备缓冲同样大小、带 4×MSAA 与模板缓冲（画布没有自带抗锯齿时用，见 _directMsaa） */
  _directTarget() {
    const r = this.renderer;
    r.getDrawingBufferSize(_sz);
    let rt = this._directRT;
    if (!rt || rt.width !== _sz.x || rt.height !== _sz.y) {
      if (rt) rt.dispose();
      rt = this._directRT = new THREE.WebGLRenderTarget(_sz.x, _sz.y, { type: THREE.HalfFloatType, samples: 4, stencilBuffer: true });
    }
    return rt;
  }

  /**
   * 直出画质（「中 / 低」）但画布没有自带抗锯齿（启动时是「高 / 超高」）：场景画进带 4×MSAA 的离屏目标，
   * 再由 OutputPass 做色调映射与 sRGB 输出到画布。抗锯齿照旧，差别只在边缘的混合发生在色调映射之前。
   */
  _directMsaa() {
    const r = this.renderer, rt = this._directTarget();
    r.setRenderTarget(rt);
    r.render(this.scene, this.camera);
    const out = this._directOut || (this._directOut = new OutputPass());
    out.renderToScreen = true;
    out.render(r, null, rt);
  }

  /** 渲染一帧：阴影贴图每帧只更新一次；高 / 超高画质走 HDR 后处理管线，其它画质直接渲染到屏幕 */
  render(dt = 0) {
    const r = this.renderer;
    // 有深度预通道的帧：主通道的先后不影响开销（深度已经铺好，被挡住的像素照样在算光照之前被丢掉），所以整帧用 three
    // 默认的绘制顺序——共面处的深度平局与原来一致，画面逐像素不变，还省掉比较器本身的开销（实测整帧 31.4 → 31.05 ms）。
    // 没有预通道的帧（开抗锯齿、中 / 低）才需要由近到远画。
    r.setOpaqueSort(this._ppActive() ? null : this._distSort);
    // 小地图底图：等第一帧画完再生成（首帧要上传贴图、编译后处理着色器，已经够慢）；主菜单背景演示时界面是隐藏的，晚一帧没有任何影响。
    // 直出画质下俯视图画在画布一角再读回来，同一次调用里随后就被主画面盖掉，不会被看到。
    const n = this._renderN = (this._renderN || 0) + 1;
    if (!this.hud.mmBg && n > 1) this.hud.buildMinimap();
    this.rain.update(this.time, this.camera, this._bufH()); // 小雨：每帧只改两个 uniform
    r.shadowMap.needsUpdate = true;
    if (this.world.beforeRender) this.world.beforeRender(this.camera, r); // 积水倒影
    this._beamDepth(); // 原子吐息可见时：先画一遍不透明物体的深度（光束的软遮挡要用）
    if (this.post && isHi(this.settings.quality)) this.post.render(dt);
    else if (this._canvasAA) r.render(this.scene, this.camera);
    else this._directMsaa();
  }

  /**
   * 预编译场景里全部材质的着色器（含当前不可见的物体），避免第一次用到某个材质时卡一下：
   * 着色器的编译 / 链接在驱动线程里并行进行，期间主循环暂停（不更新、不渲染），编译完自动继续。
   * 后处理画质下场景画进离屏目标；直出画质下主画面画到屏幕（中画质还有倒影画进离屏目标），两种状态各编译一次。
   * 只覆盖「已经在场景里」的材质：透明 + 双面的材质 three 自己会按背面 / 正面两个变体各编译一次（prepareMaterial）；
   * 但「用到才创建」的材质（例如彩虹光带）必须在场景里放一个隐藏的占位对象，否则这里扫不到，第一次出现时照样卡一下。
   */
  warmup() {
    if (this._warming) { this._warmAgain = true; return this._warming; } // 预编译期间画质 / 对局又变了：这一轮结束后补一轮
    const r = this.renderer, w = this.world, jobs = [];
    if (this.post && isHi(this.settings.quality)) jobs.push(this.post.composer.readBuffer);
    else {
      if (w.reflect && w.reflect.enabled && w.reflect.target) jobs.push(w.reflect.target);
      jobs.push(this._canvasAA ? null : this._directTarget());
    }
    const report = this.onWarmup; // 加载页的进度回调（只在启动阶段有）：(f, done, total)，f 是这一轮预编译完成的比例
    const props = r.properties;
    /** 场景里用到的全部材质（去重） */
    const materials = () => {
      const set = new Set();
      this.scene.traverse((o) => { const m = o.material; if (m) for (const x of Array.isArray(m) ? m : [m]) set.add(x); });
      return [...set];
    };
    const units = jobs.length + 1; // 每个渲染目标算一份，最后取 uniform 表再算一份
    this._warming = (async () => {
      try {
        if (report) await report(0, 0, 0);
        for (let j = 0; j < jobs.length; j++) {
          const rt = jobs[j];
          r.setRenderTarget(rt);
          const p = r.compileAsync(this.scene, this.camera); // compile() 是同步的：立刻把渲染目标恢复，再等编译完成
          r.setRenderTarget(null);
          if (!report) { await p; continue; }
          // compileAsync 自己在轮询编译状态；这里跟着数「已经编译好的材质」，每 60 毫秒报一次
          const list = materials(), N = list.length;
          const count = () => { let k = 0; for (const m of list) { const pr = props.get(m), prog = pr && pr.currentProgram; if (prog && prog.isReady()) k++; } return k; };
          let last = -1;
          const timer = setInterval(() => { const k = count(); if (k !== last) { last = k; report((j + k / N) / units, k, N); } }, 60);
          await p;
          clearInterval(timer);
        }
        try { await this._beamDepthWarm(); } catch (err) { console.warn('深度材质预编译失败，改为按需编译', err); }
        // compileAsync 只等每个材质「最后一个」着色器变体（currentProgram），而一个材质往往有好几个变体：
        // 透明双面的背面 / 正面、不同几何或实例化、离屏 / 屏幕两种输出。这里把每个变体都取一次 uniform 表：
        // 既等它们链接完，也把首次使用时的同步查询（getProgramInfoLog / getUniformLocation）提前做掉，
        // 否则对局中途第一次用到某个变体时，主线程要停下来等 GPU 队列排空。
        const list = materials();
        for (let i = 0; i < list.length; i++) {
          const p = props.get(list[i]);
          if (p && p.programs) for (const prog of p.programs.values()) prog.getUniforms();
          if (report && (i % 48 === 47 || i === list.length - 1)) await report((jobs.length + (i + 1) / list.length) / units); // 这一段只走百分比：计数是「编译好的材质」，和上一段不是一回事
        }
      } catch (err) { console.warn('着色器预编译失败，改为按需编译', err); }
      this._warming = null;
      if (this._warmAgain) { this._warmAgain = false; await this.warmup(); }
    })();
    return this._warming;
  }

  // ---------- 对局管理 ----------
  addChar(ch) { this.chars.push(ch); this.targets.push(ch); return ch; }
  removeChar(ch) {
    ch.dispose();
    let i = this.chars.indexOf(ch); if (i >= 0) this.chars.splice(i, 1);
    i = this.targets.indexOf(ch); if (i >= 0) this.targets.splice(i, 1);
  }
  /** 电脑的名字：两队各有一组，按顺序循环取 */
  botName(team) { const pool = NAMES[team]; return pool[this.nameI[team]++ % pool.length]; }
  addBot(classId, team, o = {}) {
    const ch = new Character(this, classId, team, { name: o.name || this.botName(team), enemy: team !== this.playerTeam, hpMul: o.hpMul, dmgMul: o.dmgMul });
    this.addChar(ch);
    if (o.x !== undefined) ch.spawn(o.x, o.z, o.yaw || 0);
    return ch;
  }
  /**
   * 联机：按名单建一个角色。r = { id, cls, team, name, human }，human 是操控它的人的联机编号（0 = 电脑）；
   * 编号等于本机编号的那一个就是自己的角色（isPlayer）。客人这边所有角色都由房主的指令驱动（puppet）。
   */
  addRosterChar(r) {
    const me = this.net ? this.net.id : 0, guest = this.guest;
    const ch = new Character(this, r.cls, r.team, { id: r.id, name: cleanName(r.name), human: r.human, isPlayer: !!r.human && r.human === me, puppet: guest, enemy: r.team !== this.playerTeam });
    this.addChar(ch);
    return ch;
  }
  /** 联机时本机是不是客人（客人只做表现，伤害 / 生死 / 比分以房主为准） */
  get guest() { return !!this.net && this.net.role === 'guest'; }

  clearMatch() {
    for (const c of this.chars) c.dispose();
    this.chars.length = 0; this.targets.length = 0; this.structures.length = 0;
    this.projectiles.clear(); this.zones.clear(); this.deploy.clear(); this.orbs.clear(); this.holes.clear(); this.barrage.clear(); this.pickups.reset(); this.fx.clear();
    if (this.mode) { this.mode.dispose(); this.mode = null; }
    this.timers.length = 0;
    this.player.setCharacter(null);
    this.over = false; this.introPending = false;
  }

  /**
   * 开始一局。cfg: { mode, classId, difficulty, teamSize, night, attract, test }
   * attract=true 时全部由电脑控制（主菜单背景演示）
   */
  startMatch(cfg) {
    this.clearMatch();
    this.cfg = cfg;
    this.difficulty = cfg.difficulty || 'normal';
    this.teamSize = cfg.teamSize || 5;
    this.attract = !!cfg.attract;
    if (cfg.night !== undefined) this.setNight(cfg.night); // 白天 / 夜晚；不传就沿用当前状态
    this.testMode = !!cfg.test;
    this.time = 0; this.heat = 0;
    const cls = CLASSES[cfg.classId] || CLASSES.puff;
    this.playerTeam = cls.team;
    this.mode = createMode(this, cfg.mode);
    this.nameI.plants = 0; this.nameI.zombies = 0;

    if (cfg.net) {
      // 联机：名单由房主定好（角色编号、职业、阵营、开局站位），这里照着建；人数不够的位置房主已经用电脑补齐了
      const roster = cfg.net.roster, own = roster.find((r) => r.human === cfg.net.me) || roster[0];
      this.playerTeam = own.team;
      for (const r of roster) this.addRosterChar(r);
      const mine = this.chars.find((c) => c.isPlayer) || null; // 自己的角色：名单里编号等于本机编号的那一个（此时 this.player.ch 还是空的）
      this.player.setCharacter(mine);
      this.mode.init();
      if (cfg.net.role === 'host') this.mode.spawnAll(); // 房主：按常规阵型摆开，站位随名单发给客人
      else {
        for (let i = 0; i < roster.length; i++) this.net.applyFullState(this.chars[i], roster[i]); // 客人：照房主给的站位摆
        if (mine && mine.alive) this.player.onSpawn(mine);
      }
    } else {
      if (!this.attract) {
        const p = new Character(this, cls.id, cls.team, { isPlayer: true, name: '你' });
        this.addChar(p);
        this.player.setCharacter(p);
      }
      const fill = (team, n) => {
        const ids = TEAMS[team].classes.slice();
        for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = ids[i]; ids[i] = ids[j]; ids[j] = t; }
        while (ids.length < n) ids.push(pick(TEAMS[team].classes));
        for (let i = 0; i < n; i++) this.addBot(ids[i], team);
      };
      const n = Math.max(1, this.teamSize - (this.attract ? 0 : 1));
      if (this.mode.id === 'garden') fill('plants', n);
      else { fill(this.playerTeam, n); fill(this.playerTeam === 'plants' ? 'zombies' : 'plants', this.teamSize); }

      this.mode.init();
      this.mode.spawnAll(); // 开局：两队各自在本方半场靠中间的空地上分散展开
    }
    this.hud.reset();
    this.hud.setClass(this.player.ch);
    this.hud.show(!this.attract);
    // 开场镜头：先展示对手方，再低空扫过地图回到己方，最后推到操作视角；播放期间所有人原地待命。
    // 自动化测试默认跳过（cfg.test），要测镜头时传 cfg.intro = true
    this.introPending = !this.attract && (cfg.intro ?? !cfg.test) && this.player.startIntro();
    this.hud.setIntro(this.introPending);
    this.state = this.attract ? 'menu' : 'playing';
    this.paused = false;
    this.warmup(); // 这一局新建的角色、据点等材质
  }

  restartAttract() {
    this.startMatch({ mode: Math.random() < 0.5 ? 'tdm' : 'conquest', classId: pick(TEAMS.plants.classes), difficulty: 'normal', teamSize: 5, attract: true });
  }

  /**
   * 阵亡后更换职业：用新职业立即重生，战绩与终极技能进度保留。
   * 活着不能换——所有模式（单人与联机）都是阵亡后才能换人；只能换本阵营的角色。
   */
  switchClass(classId) {
    const old = this.player.ch, cls = CLASSES[classId];
    if (!old || old.alive || this.over || this.player.intro || !cls || cls.boss || cls.team !== old.team || cls.id === old.classId) return false;
    const keep = { kills: old.kills, deaths: old.deaths, dmgDealt: old.dmgDealt, healing: old.healing, assists: old.assists || 0, ult: old.ult, streak: old.streak, multiN: old.multiN, multiAt: old.multiAt, mechCd: old.mechCd };
    // 换下来的旧角色立刻作废：还拿着它当目标的电脑、它放出去的无人机都会随之收手
    old.alive = false; old.hp = 0;
    this.removeChar(old);
    const ch = new Character(this, cls.id, cls.team, { isPlayer: true, name: old.name }); // 名字沿用原来的：联机时房主的角色显示的是昵称，不是「你」
    Object.assign(ch, keep);
    this.addChar(ch);
    this.player.setCharacter(ch);
    this.mode.spawn(ch);
    this.hud.setClass(ch);
    this.warmup();
    this.announce('已更换为 ' + cls.name, '', 1.6, 'small');
    // 联机：房主换了人，客人那边还留着旧角色——通知他们把旧的撤掉、换成新的
    const net = this.net;
    if (net && net.role === 'host' && net.state === 'match') for (const id of net.guests) { net.send({ t: 'rm', to: id, id: old.id }); net.send({ t: 'add', to: id, ch: net.fullState(ch) }); }
    return true;
  }

  autopilot(on) {
    const ch = this.player.ch;
    this.player.auto = !!on;
    if (ch && !on) ch.brain = null;
  }

  // ---------- 主循环 ----------
  frame(now) {
    requestAnimationFrame(this.frame);
    this.frameAt = now;
    let dt = (now - this.last) / 1000;
    this.last = now;
    if (dt > 0.25) dt = 0.25;
    if (this.freeCam) return; // 截图工具接管镜头时暂停自动渲染（main.js 的 __view）
    if (this._warming) return; // 着色器预编译期间暂停（见 warmup）
    if (dt > 0) this._adapt(dt, now);
    if (dt > 0) {
      if (!this.paused) {
        const n = Math.max(1, Math.ceil(dt / 0.034));
        for (let i = 0; i < n; i++) this.step(dt / n);
      } else this.input.endFrame();
    }
    if (this.photo) this.photo.update(dt); // 截图模式：自由镜头（与观战模式同一套，见 freecam.js）
    this.render(dt);
  }

  /** lean：只算不画——页面不可见时（见 startHiddenTicker）不刷新界面与头顶名牌；特效照常老化，不会越攒越多 */
  step(dt, lean = false) {
    this.time += dt;
    // 开场镜头播放期间：所有人原地待命（不计时、不移动、不开火），只推进镜头与场景动画
    const intro = this.introPending;
    if (!intro) {
      for (let i = this.timers.length - 1; i >= 0; i--) {
        const t = this.timers[i];
        t.t -= dt;
        if (t.t <= 0) { this.timers.splice(i, 1); t.fn(); }
      }
    }
    this.player.update(dt);
    if (!intro) {
      const net = this.net, online = !!net && !!net.role, guest = online && net.role === 'guest';
      if (online) net.preStep(dt); // 联机：房主套上客人的操作并记下这一拍的操作；客人套上快照并记下自己的操作
      for (let i = this.chars.length - 1; i >= 0; i--) {
        const c = this.chars[i];
        c.update(dt);
        if (!c.alive) {
          if (c.remove) { if (c.deadT > 3) this.removeChar(c); }
          else if (c.isHuman) this.playerRespawn(c, dt); // 人类：读秒 → 俯瞰 → 按空格 / 超时后重生（客人只走读秒，重生由房主发话）
          else if (!guest && c.respawnT > 0) { // 客人：电脑的生死跟着房主的快照走
            c.respawnT -= dt;
            if (c.respawnT <= 0 && this.mode.canRespawn(c)) this.mode.spawn(c);
          }
        }
      }
      if (this.player.view && this.player.view.active) this.player.view.update(dt); // 观战镜头：放在角色更新之后算，镜头和人物是同一帧的位置
      this.projectiles.update(dt);
      this.zones.update(dt);
      this.deploy.update(dt);
      this.orbs.update(dt);
      this.holes.update(dt);
      this.barrage.update(dt);
      this.pickups.update(dt);
      if (!guest) this.mode.update(dt); // 客人：比分与倒计时来自房主的快照，胜负由房主发话
      if (this.attract && this.mode.over) this.restartAttract();
      if (online) net.postStep(dt); // 联机：房主按固定间隔广播快照；客人按固定间隔发操作
    } else if (!this.player.intro) this.endIntro();
    this.world.update(dt, this.fx, this.camera.position);
    this.fx.update(dt, this.w, this.h);
    this.audio.setListener(this.player.ear(_v), this.player.earYaw());
    if (!lean) {
      for (const c of this.chars) c.updateVisual(this.camera);
      if (!this.attract) this.hud.update(dt);
    }
    // 背景音乐的紧张程度：玩家是否正在交火
    const ch = this.player.ch;
    const hot = ch && ch.alive && (this.time - ch.lastHurt < 3 || this.time - ch.revealT < 2) ? 1 : 0.25;
    this.heat = damp(this.heat, hot, 1.5, dt);
    this.audio.intensity = this.heat;
    this.input.endFrame();
  }

  /** 开场镜头播完：界面淡入，所有人开始行动；onIntroEnd 由入口脚本接上（播报模式与目标） */
  endIntro() {
    this.introPending = false;
    this.hud.setIntro(false);
    if (this.onIntroEnd) this.onIntroEnd();
  }

  /**
   * 玩家重生：4 秒读秒结束后不直接复活，而是停在俯瞰画面上等玩家按空格键加入；最多再等 5 秒，超时自动加入。
   * （respawnT 归零后继续往负数走，走到 -JOIN_WAIT 表示等待结束；对局已结束、不能再重生时只走表不复活）
   */
  playerRespawn(c, dt) {
    const v = c.isPlayer ? this.player.view : null, ai = !!(v && v.active && v.managed); // 观战中：读秒冻结，不重生；交给 AI 托管后读秒照常走（见 spectate.js）
    if (v && v.active && !ai) return;
    if (ai) this.player.joinNow = true; // AI 托管：读秒一结束就加入战场，不用按空格
    if (c.respawnT > -JOIN_WAIT) c.respawnT -= dt;
    if (c.respawnT > 0 || !this.mode.canRespawn(c)) return;
    if (this.guest) return; // 客人：按空格加入的请求已经发给房主了，等房主发「出生」事件
    const join = c.isPlayer ? this.player.joinNow : c.joinNow; // 联机时别的玩家：他自己按了空格
    if (c.respawnT <= -JOIN_WAIT || join) { this.player.joinNow = false; c.joinNow = false; this.mode.spawn(c); }
  }

  /** 不渲染地快进若干秒（自动化测试用） */
  fastForward(sec, step = 1 / 30) {
    for (let t = 0; t < sec - 1e-9; t += step) this.step(step);
  }

  // ---------- 查询 ----------
  hasLOS(a, b, team, mode = 1) {
    _d.subVectors(b, a);
    const len = _d.length();
    if (len < 1e-4) return true;
    _d.multiplyScalar(1 / len);
    return !raycast(this.world.cols, a.x, a.y, a.z, _d.x, _d.y, _d.z, len, mode, team);
  }

  /** 射线与敌对目标（角色躯干圆柱 + 头部球；坐在炮台上时整体抬高，并加上炮台本体的矮圆柱）求交，返回共享结果 {t,target,head} 或 null */
  raycastTargets(ox, oy, oz, dx, dy, dz, maxT, radius, team, ignore, hitSet) {
    let best = maxT, bt = null, head = false;
    for (const e of this.targets) {
      if (!e.alive || e.burrow || e.team === team || e === ignore || (hitSet && hitSet.has(e))) continue;
      const ex = e.pos.x - ox, ez = e.pos.z - oz;
      // 坐在炮台上：模型整体抬高 MOUNT_RAISE，躯干与头部跟着抬；炮台本体（底座 + 前盾）另算一个更宽的矮圆柱
      const up = e.mount ? MOUNT_RAISE : 0;
      const br = (e.mount ? MOUNT_HIT_R : e.bodyR) + e.headR + radius + 0.1;
      const along = ex * dx + ez * dz;
      if (along < -br || along > best + br) continue;
      if (Math.abs(ex * dz - ez * dx) > br) continue;
      let t = rayCylinder(ox, oy, oz, dx, dy, dz, e.pos.x, e.pos.z, e.bodyR + radius, e.pos.y + up, e.pos.y + e.bodyH + up, best);
      if (e.mount) {
        const tt = rayCylinder(ox, oy, oz, dx, dy, dz, e.pos.x, e.pos.z, MOUNT_HIT_R + radius, e.pos.y, e.pos.y + MOUNT_HIT_H, best);
        if (tt >= 0 && (t < 0 || tt < t)) t = tt;
      }
      let h = false;
      if (e.headR > 0) {
        const th = raySphere(ox, oy, oz, dx, dy, dz, e.pos.x, e.pos.y + e.headY + up, e.pos.z, e.headR + radius);
        if (th >= 0 && th < best && (t < 0 || th <= t + 0.05)) { t = th; h = true; }
      }
      if (t >= 0 && t < best) { best = t; bt = e; head = h; }
    }
    if (!bt) return null;
    _hc.t = best; _hc.target = bt; _hc.head = head;
    return _hc;
  }

  nearestEnemy(team, x, y, z, range) {
    let best = null, bd = range * range;
    for (const e of this.chars) {
      if (!e.alive || e.burrow || e.team === team) continue;
      const d = (e.pos.x - x) ** 2 + (e.pos.y + e.bodyH * 0.5 - y) ** 2 + (e.pos.z - z) ** 2;
      if (d < bd) { bd = d; best = e; }
    }
    return best;
  }

  /** 对前方扇形内的敌人调用 fn(e, dist)；被墙体遮挡的不算 */
  forEnemiesInCone(team, o, d, range, half, fn) {
    for (const e of this.targets) {
      if (!e.alive || e.burrow || e.team === team) continue;
      e.chest(_v);
      _p.subVectors(_v, o);
      const dist = _p.length();
      if (dist > range + e.bodyR) continue;
      const cosA = dist > 1e-4 ? _p.dot(d) / dist : 1;
      const tol = Math.asin(Math.min(1, e.bodyR / Math.max(dist, e.bodyR)));
      if (cosA < Math.cos(half + tol)) continue;
      if (dist > 1.2 && !this.hasLOS(o, _v, team, 0)) continue;
      fn(e, dist);
    }
  }

  // ---------- 全局规则 ----------
  explode(pos, radius, damage, team, owner, o = {}) {
    // o.noFx：只要伤害，不要爆炸的画面与声音（向日葵的阳光弹命中时不再炸出一团火）
    if (!o.noFx) {
      if (!o.quiet) { this.fx.explosion(pos, radius, o.hex || 0xffa030, o); this.audio.play(o.sfx || 'explode', pos, o.vol || 1); }
      else this.fx.blast(pos, radius, o.hex || 0xffffff, o.wave !== false);
    }
    // 冲击波：屏幕上一圈向外扩散的折射（离镜头太远的就算了）
    // o.shock / o.shockDur / o.shockReach 可以单独指定强度、时长与扩散范围（土豆地雷的冲击波要更明显，黄色炸药要扭曲更大一片）；整体按 SHOCK_SCALE 打折
    if (!o.noFx && this.post && radius >= 3 && pos.distanceToSquared(this.camera.position) < 2500) this.post.addShock(pos, SHOCK_SCALE * (o.shock || (o.quiet ? 0.007 : Math.min(0.036, 0.012 + radius * 0.0025))), o.shockDur || 0.45 + radius * 0.02, o.shockReach);
    // 调用方可能传的是共享的临时向量（弹道系统用 _v），先取出数值再进循环
    const ex = pos.x, ey = pos.y, ez = pos.z;
    const src = { x: ex, y: ey, z: ez };
    const zap = o.zap ? [] : null; // 带电的爆炸（o.zap = 电击伤害）：范围内的敌人除了爆炸伤害还要再挨一下电击
    for (const e of this.targets) {
      if (!e.alive || e.burrow || e.team === team || e === o.skip) continue;
      const dx = e.pos.x - ex, dz = e.pos.z - ez;
      const dh = Math.max(0, Math.hypot(dx, dz) - e.bodyR);
      const y0 = e.pos.y, y1 = e.pos.y + e.bodyH;
      const dv = ey < y0 ? y0 - ey : ey > y1 ? ey - y1 : 0;
      const dist = Math.hypot(dh, dv);
      if (dist > radius) continue;
      // 默认线性衰减（边缘剩 40%）；o.tiers 给出分档表时按档位取系数（土豆地雷、樱桃炸弹）
      const k = o.tiers ? tierK(o.tiers, dist / radius) : 1 - 0.6 * (dist / radius);
      // 正面的爆炸由手臂屏障吸收
      if (e.armShield) {
        const fx = ex - e.pos.x, fz = ez - e.pos.z, fl = Math.hypot(fx, fz) || 1;
        if ((fx * Math.sin(e.yaw) + fz * Math.cos(e.yaw)) / fl > 0.25) { e.absorbShield(damage * k, owner); continue; }
      }
      e.chest(_v);
      _p.set(ex, ey + 0.3, ez);
      if (!o.noLos && dist > 0.8 && !this.hasLOS(_p, _v, team, 0)) continue; // o.noLos：不受掩体遮挡（从天上落下来的炮击）
      if (zap) zap.push([e, k, _v.x, _v.y, _v.z]);
      e.takeDamage(damage * k, owner, { kind: 'explosion', pos: src });
      const l = Math.hypot(dx, dz) || 1;
      if (e.knock) e.knock((dx / l) * (o.knock || 0) * k, (o.up || 0) * k, (dz / l) * (o.knock || 0) * k);
      if (o.stun && e.stun) e.stun(o.stun);
      if (o.burn && e.burn) e.burn(o.burn[0], o.burn[1], owner);
      if (o.slow && e.slow) e.slow(o.slow[0], o.slow[1]);
    }
    // 带电的爆炸：伤害结算完之后，再从爆心向每个挨炸的敌人劈一道电弧，追加电击伤害
    if (zap) {
      for (const [e, k, cx, cy, cz] of zap) {
        if (!e.alive) continue;
        this.fx.bolt(ex, ey + 0.3, ez, cx, cy, cz, { segs: 7, w: 0.05, life: 0.15, jitter: 0.3, minPx: 2.5, maxPx: 6.5, fork: 0.5, glow: 6 });
        e.takeDamage(o.zap * k, owner, { kind: 'shock', pos: src });
      }
      // 四周再乱窜几道电弧，让「带电」这件事一眼看得出来
      for (let i = 0; i < 4; i++) {
        const a = rand(TAU), l = rand(1.2, radius * 0.7);
        this.fx.bolt(ex, ey + 0.3, ez, ex + Math.cos(a) * l, ey + rand(0.2, 1.4), ez + Math.sin(a) * l, { segs: 5, w: 0.042, life: 0.13, jitter: 0.45, minPx: 2, maxPx: 5.5, fork: 0.4, glow: 5 });
      }
      this.audio.play('zap', src, 1, rand(0.9, 1.15));
    }
  }

  /** 受伤的反馈：受击计时、命中提示、伤害数字、受伤提示。房主与客人共用——客人通过房主广播的受伤事件调用（见 net.js 的 onEvent） */
  damageFx(victim, attacker, amount, info) {
    victim.lastHurt = this.time;
    if (attacker && attacker !== victim) victim.lastAttacker = attacker;
    if (victim.isPlayer && this.guest) this.player.logDamage(amount, attacker, info); // 客人：伤害是房主结算的，这里补记阵亡面板用的伤害来源
    if (attacker && attacker.isPlayer && attacker !== victim) {
      this.player.onHit(!!info.head, false);
      this.audio.play(info.head ? 'head' : 'hit');
      if (!info.dot && !this.attract) {
        _v.set(victim.pos.x, victim.pos.y + (victim.topH || victim.cls.height) + (info.kind === 'shock' ? 0.75 : 0.25), victim.pos.z); // 电击数字浮高一点，别和普攻 / 爆炸的数字叠在一起；骑在机甲上时按机甲的高度飘
        this.fx.text(_v, String(amount), info.head ? 'head' : info.kind === 'explosion' ? 'boom' : '');
      }
    }
    if (victim.isPlayer) {
      this.player.onHurt(amount, attacker);
      if (!info.dot || Math.random() < 0.3) this.audio.play('hurt');
    }
  }

  onDamage(victim, attacker, amount, info) {
    if (victim.isStructure) {
      if (!this.attract && this.time - this.treeWarnT > 9) { this.treeWarnT = this.time; this.hud.announce('生命之树正在遭受攻击！', '', 1.8, 'bad'); }
      return;
    }
    if (attacker && attacker !== victim && !attacker.isStructure) {
      if (!victim.dmgBy) victim.dmgBy = new Map();
      victim.dmgBy.set(attacker, this.time);
      victim.revealT = Math.max(victim.revealT, this.time + 3);
    }
    this.damageFx(victim, attacker, amount, info);
    if (this.net && this.net.role === 'host') this.net.emit(['d', victim.id, attacker ? attacker.id : 0, amount, info.head ? 1 : 0, info.kind || '', info.dot ? 1 : 0]);
  }

  /**
   * 击杀。房主 / 单机：记分并（联机时）把结果广播给客人。
   * 客人（fromNet = true）：只做反馈——战绩、比分与助攻名单由房主在快照里下发（见 net.js 的 onEvent）。
   */
  onKill(killer, victim, info, n = 0, pts = 0, assists = null, fromNet = false) {
    const k = killer && killer !== victim ? killer : null;
    const pop = (a) => { if (a.isPlayer && !this.attract) { this.audio.play('assist'); this.hud.pop('assist', '助攻', '帮助击倒 ' + victim.name, 0, victim, info); } };
    if (fromNet) {
      if (k && k.isPlayer) this.player.life.kills++;
      for (const a of assists || []) { if (a.isPlayer) this.player.life.assists++; pop(a); }
    } else {
      if (k) {
        k.kills++; k.streak++; if (k.isPlayer) this.player.life.kills++;
        if (!k.isStructure) {
          n = Math.min(this.time - k.multiAt < MULTI_WIN ? k.multiN + 1 : 1, 4);
          k.multiN = n; k.multiAt = this.time;
        }
      }
      const ids = [];
      if (victim.dmgBy) {
        for (const [a, t] of victim.dmgBy) {
          if (a === k || this.time - t > 8 || a.isStructure) continue;
          a.assists = (a.assists || 0) + 1; if (a.isPlayer) this.player.life.assists++;
          ids.push(a.id);
          pop(a);
        }
        victim.dmgBy = null;
      }
      pts = this.mode.onKill(k, victim, info, n) || 0;
      if (this.net && this.net.role === 'host') this.net.emit(['k', k ? k.id : 0, victim.id, pts, n, info && info.head ? 1 : 0, ids, (info && info.kind) || '']);
    }
    victim.respawnT = this.mode.respawnTime(victim);
    this.audio.play('death', victim.pos, 0.8);
    if (this.attract) return;
    this.hud.kill(k, victim, info);
    if (victim.isPlayer) this.player.onDeath(k);
    if (k && k.isPlayer) {
      this.audio.play('kill');
      this.player.onHit(false, true);
      const head = !!(info && info.head);
      const title = n >= 4 ? '势不可挡！' : n === 3 ? '三连击杀！' : n === 2 ? '双杀！' : head ? '爆头击杀' : '击杀';
      this.hud.pop(head ? 'head' : 'kill', title, victim.name, pts, victim, info);
    }
  }

  onStructureDestroyed(s) {
    this.fx.explosion(s.pos, 8, 0x8fff6a);
    this.audio.play('explode', s.pos, 1.6);
    if (this.post) this.post.addShock(s.pos, SHOCK_SCALE * 0.034, 0.9);
    this.mode.onStructureDestroyed(s);
  }

  onMatchEnd(winner, reason) {
    this.over = true;
    if (this.net && this.net.role === 'host') this.net.emit(['o', winner, reason]); // 客人那边由这个事件收尾
    if (this.attract) return;
    const win = winner === this.playerTeam;
    this.audio.play(win ? 'win' : 'lose');
    if (this.onEnd) this.onEnd({ win, draw: !winner, winner, reason });
  }

  after(t, fn) { this.timers.push({ t, fn }); }
  announce(text, sub = '', dur = 2.4, kind = '') { this.hud.announce(text, sub, dur, kind); }
  /** 模式播报（波次开始 / 击退、首领召唤援军）：联机时由房主发给所有客人一起播（见 net.js 的 onEvent），单机时只在本机播。sfx 是同时播放的音效 */
  announceAll(text, sub = '', dur = 2.4, kind = '', sfx = '') {
    if (this.net && this.net.role === 'host') this.net.emit(['n', text, sub, dur, kind, sfx]);
    this.announce(text, sub, dur, kind);
    if (sfx) this.audio.play(sfx);
  }

  /** 调试 / 测试用的状态快照 */
  stats() {
    const m = this.mode;
    return {
      time: +this.time.toFixed(1), mode: m && m.id, over: this.over, winner: m && m.winner,
      score: m ? { plants: +m.score.plants.toFixed(1), zombies: +m.score.zombies.toFixed(1) } : null,
      chars: this.chars.map((c) => ({ n: c.name, c: c.classId, t: c.team, hp: Math.round(c.hp), alive: c.alive, k: c.kills, d: c.deaths, dmg: Math.round(c.dmgDealt), x: +c.pos.x.toFixed(1), z: +c.pos.z.toFixed(1) })),
      tree: m && m.tree ? Math.round(m.tree.hp) : null,
      wave: m && m.wave, queue: m && m.queue ? m.queue.length : null,
      proj: this.projectiles.list.length, zones: this.zones.list.length, deploy: this.deploy.list.length,
      cols: this.world.cols.list.length,
    };
  }
}
