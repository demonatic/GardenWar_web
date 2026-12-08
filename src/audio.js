// 音效大多用 WebAudio 实时合成；重炮开火、爆炸、击杀、橄榄球出手、脉冲双枪的枪声、能量泡炸开 / 坍缩 / 出膛用内嵌的 MP3 采样（炸开、坍缩解码失败时退回合成音；出膛只放采样）；
// 玉米投手的三个声音（加农炮出膛、火箭跳向下喷玉米粒、主武器连射）与机甲尾喷、原子吐息、启动、脚步、落地也用内嵌采样；
// 香橼激光用内嵌采样循环播放（见 laser()）
import { clamp } from './util.js';
import cannonUrl from '../assets/audio/cannon.mp3';
import explodeUrl from '../assets/audio/explode.mp3';
import killUrl from '../assets/audio/kill.mp3';
import blasterUrl from '../assets/audio/blaster.mp3';
import passUrl from '../assets/audio/pass.mp3';
import cornCannonUrl from '../assets/audio/corn_cannon.mp3';
import cornRocketUrl from '../assets/audio/corn_rocket.mp3';
import cornGatlingUrl from '../assets/audio/corn_gatling.mp3';
import mechJetUrl from '../assets/audio/mech_jet.mp3';
import mechAtomicUrl from '../assets/audio/mech_atomic.mp3';
import mechBootUrl from '../assets/audio/mech_boot.wav';
import mechStepUrl from '../assets/audio/mech_step.wav';
import mechLandUrl from '../assets/audio/mech_land.mp3';
import orbBoomUrl from '../assets/audio/orb_boom.mp3';
import orbCollapseUrl from '../assets/audio/orb_collapse.mp3';
import orbLaunchUrl from '../assets/audio/orb_launch.mp3';
import laserUrl from '../assets/audio/citron_laser.mp3';

const mtof = (m) => 440 * Math.pow(2, (m - 69) / 12);
/**
 * 采样真正起音的位置（秒）：MP3 文件开头都有一小段编码延迟带来的静音，各家解码器补偿得不一样，
 * 写死偏移量会在某些浏览器里切掉起音，所以解码后按波形找——第一个超过峰值 2% 的采样点，再往前留 4 毫秒。结果缓存在 buffer 上。
 */
function onsetOf(buf) {
  if (buf._onset === undefined) {
    const x = buf.getChannelData(0), n = x.length;
    let peak = 0;
    for (let i = 0; i < n; i++) { const a = Math.abs(x[i]); if (a > peak) peak = a; }
    let i = 0;
    while (i < n && Math.abs(x[i]) < peak * 0.02) i++;
    buf._onset = Math.max(0, i / buf.sampleRate - 0.004);
  }
  return buf._onset;
}
/**
 * 某个采样按原速实际要响多久（秒）：解码出来的时长，按 SAMPLE 里的起点（onset / offset）与截取长度（len）算；
 * 采样还没解码好（或没有音频）就用 fallback。召唤流程按这个时长把落地声和启动音首尾相接（见 character.js）。
 */
export function sampleDur(audio, name, fallback) {
  const b = audio && audio.samples && audio.samples[name], c = SAMPLE[name] || {};
  if (!b || !(b.duration > 0)) return fallback;
  const from = c.onset ? onsetOf(b) : (c.offset || 0);
  return Math.min(b.duration - from, c.len || b.duration);
}
/**
 * 吐息段（采样的一半之后）的循环缓冲区：从分界处播到平稳部分的末尾（s1 - x），之后回到循环体 [s0, s1 - x]。
 * 循环体的开头 x 秒把「紧接 s1 - x 之后的那段」淡出、「s0 起的这段」淡入（等功率交叠），所以第一次绕回去和之后每次绕回去都听不出接缝。结果缓存在 buffer 上。
 */
function breathOf(ctx, buf, split, s0, s1, x) {
  if (buf._breath) return buf._breath;
  const rate = buf.sampleRate, sp = Math.round(split * rate), b = Math.round((s1 - x) * rate), a = Math.round(s0 * rate);
  const lead = b - sp, n = b - a, nx = Math.round(x * rate);
  const out = ctx.createBuffer(buf.numberOfChannels, lead + n, rate);
  for (let c = 0; c < buf.numberOfChannels; c++) {
    const src = buf.getChannelData(c), dst = out.getChannelData(c);
    for (let i = 0; i < lead; i++) dst[i] = src[sp + i];
    for (let i = 0; i < n; i++) dst[lead + i] = src[a + i];
    for (let i = 0; i < nx; i++) { const k = i / nx; dst[lead + i] = src[a + i] * Math.sin(k * Math.PI / 2) + src[b + i] * Math.cos(k * Math.PI / 2); }
  }
  out._loopStart = lead / rate;
  return (buf._breath = out);
}
// BGM 相对音效的配比：重炮 / 爆炸 / 击杀换成采样后音效更饱满、尾巴更长，之前把音乐整体提了约 2 dB（1.26），
// 结果音乐又盖过了橄榄球、射钉枪这些偏轻的枪声——现在压回约 +0.5 dB（1.06），枪声和提示音更清楚。
// 增益封顶 0.85：音轨峰值是满刻度，0.85 × 主音量 0.7 ≈ 0.6，再叠加音效峰值才不会削波
const MUSIC_BOOST = 1.06;
const bgmGain = (v) => Math.min(0.85, v * MUSIC_BOOST);
// 机甲尾喷（用户提供的「火箭发射」录音，3.19 秒）：起势 0.7 秒 → 轰鸣 0.8~1.7 秒 → 衰减到结尾。
// 点火时整段放一遍；还在喷的话取轰鸣里最平稳的一段循环。音量 0.45：离线渲染实测循环段 RMS 约 0.046、点火头 1.5 秒冲到 0.09，比重炮、爆炸低一档
const JET_GAIN = 0.45, JET_LOOP = [0.85, 1.75];
// 原子吐息（用户提供的「哥斯拉原子吐息 - 快速充能」录音，9.89 秒）：前半段是蓄力（0.29 秒起音，一路走高，4.9 秒处落到低谷），
// 后半段是吐息（4.95 秒处的一次高频爆发是点火，之后平稳到 8.8 秒再衰减）。以一半（4.947 秒）为界：蓄力放前半段，吐息放后半段。
// 吐息段播到平稳部分后无缝循环（[起点, 终点, 交叠秒数]，见 breathOf），按住不放时声音不会断。
// 音量按主总线压缩后的响度校准（见 atomic()）。按要求只把原子吐息（蓄力段 + 吐息段）放大：先放大一倍 0.6 → 1.2，再放大 50% 到 1.8，其它音效和背景音乐不变。
const ATOMIC_GAIN = 1.8, ATOMIC_LOOP = [5.5, 8.8, 0.3];
// 香橼激光（用户提供的「激光扭曲」录音，1.37 秒、16 kHz 预览版）：起音约 40 毫秒，之后到 0.8 秒是一段平稳的失真嗡鸣
// （电平在峰值 -11~-14 dB 之间），0.8~0.95 秒变暗变闷，然后自然衰减。扣下扳机从起音处放，平稳段无缝循环
// （LASER_LOOP = [起点, 终点, 交叠秒数]，都从起音处算起，接缝的做法同原子吐息，见 breathOf），松开扳机淡出。
// 音量 LASER_GAIN = 0.8：玩家自己开火（音量 0.8）时接上主总线实测短时响度 47，与玉米加特林主武器（47）相当，
// 远低于重炮（132）和爆炸（86）；原来的合成音是 21（增益 0.5 时实测 29，用户要求再大一些）。
const LASER_GAIN = 0.8, LASER_LOOP = [0.05, 0.78, 0.05];
// 原子吐息响的时候把背景音乐压到 ATOMIC_DUCK 倍（见 _setDuck），让蓄力声和吐息声更突出；松开后恢复。
// 压低用 0.12 秒的时间常数、恢复用 0.5 秒：蓄力声一出来音乐就让开，松开后音乐慢慢回来。
const ATOMIC_DUCK = 0.4;
// 机甲音效的响度：口径与原子吐息相同——接上游戏的压缩器和主音量后取最响 50 毫秒的 RMS × 1000（原子吐息喷射段的峰值约 278）。
// 采样音效（启动 / 脚步 / 落地 / 爆炸）直接调增益；合成音（空投呼啸、入座、起跳、践踏、导弹、下机）统一过一道软削波总线（上限 MECH_OUT）：
// 音量可以放心加大到与吐息齐平，峰值又不会失控。喷气类的声音（反推、展翼尾喷、践踏起跳）按用户要求保持原来的音量，不放大。
const MECH_DRIVE = 2.2, MECH_OUT = 0.62;
const mechBus = (a, p) => a._drive(p, MECH_DRIVE, MECH_OUT);
/**
 * 机甲各合成音效的音量：按实测响度（见上面）校准到与原子吐息齐平；改配方或 MECH_OUT 后要重新量。
 * 这是进软削波总线之前的电平，可以远大于 1（实测 1.8~22.8）；采样音效（mechBoot / mechStep / mechLand）的增益在 SAMPLE 里，爆炸在调用处传 vol。
 * 喷气类的声音（反推、展翼尾喷、践踏起跳）不在这里：它们保持原来的音量，不过总线（见 SFX.jet / SFX.wing 与 thruster）。
 */
export const MECH_VOL = { up: 10.98, thud: 2.06, slam: 1.83, down: 9.75, missile: 22.76, boom: 2.66 };

export class AudioSys {
  constructor() {
    this.ctx = null; this.vol = 0.7; this.musicOn = true; this.musicVol = 0.3; this.intensity = 0;
    // 背景音乐：<audio> 元素由构建脚本直接内联在页面里（位于大脚本之前），页面一打开就尝试播放；
    // 这里一上来就接管它，等 AudioContext 建好后再把它接进主总线
    this.track = document.getElementById('bgm') || null;
    this.routed = false; this.bgm = null; this.useSynth = !this.track; this.samples = {};
    this.lx = 0; this.ly = 0; this.lz = 0; this.rx = 1; this.rz = 0;
    this.last = new Map(); this.voices = 0;
    this.motors = new Set(); // 正在响的持续音（加特林电机），见 motor()
    this.jets = new Set(); // 正在响的机甲尾喷（持续音），见 thruster()
    this.breaths = new Set(); // 正在用的原子吐息声音句柄，见 atomic()
    this.beams = new Set(); // 正在响的香橼激光（持续音），见 laser()
    this.ducked = false; // 原子吐息或机甲启动音响着时背景音乐被压低（见 _setDuck）
    this.duckUntil = 0; // 背景音乐保持压低到这个时刻（音频时钟，秒）：机甲启动音的播放期间（见 _duckFor）
    this.onceAt = new WeakMap(); // 各个角色上一次火箭推进点火的时刻，见 thrustOnce() / thruster()
    this.step = 0; this.nextNote = 0; this.timer = null;
  }

  init() {
    if (this.ctx) { if (this.ctx.state === 'suspended') this.ctx.resume(); return; }
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    try { this.ctx = new AC(); } catch (e) { return; }
    const ctx = this.ctx;
    this.master = ctx.createGain(); this.master.gain.value = this.vol;
    const comp = ctx.createDynamicsCompressor();
    comp.threshold.value = -14; comp.ratio.value = 6;
    this.comp = comp;
    this.sfx = ctx.createGain(); this.sfx.gain.value = 0.9;
    this.mus = ctx.createGain(); this.mus.gain.value = 0.29;
    this.sfx.connect(comp); this.mus.connect(comp); comp.connect(this._limiter(ctx, this.master)); this.master.connect(ctx.destination); // 软限幅接在压缩器之后、总音量之前
    const len = ctx.sampleRate;
    this.noiseBuf = ctx.createBuffer(1, len, ctx.sampleRate);
    const d = this.noiseBuf.getChannelData(0);
    for (let i = 0; i < len; i++) d[i] = Math.random() * 2 - 1;
    this.timer = setInterval(() => this._tick(), 70);
    this._startTrack();
    this._loadSamples();
  }
  /** 采样音效：把内嵌的 MP3 解码成 AudioBuffer（重炮开火、爆炸、脉冲双枪的枪声）；解码完成前先退回合成音 */
  _loadSamples() {
    const decode = (url, names) => {
      if (!url) return;
      try {
        const bin = atob(url.slice(url.indexOf(',') + 1));
        const u8 = new Uint8Array(bin.length);
        for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
        this.ctx.decodeAudioData(u8.buffer, (buf) => { for (const n of names) this.samples[n] = buf; }, () => {});
      } catch (e) { /* 保持合成音 */ }
    };
    decode(cannonUrl, ['cannon']);
    decode(explodeUrl, ['explode', 'boom', 'boomlet']); // 樱桃炸弹降速播放、玉米火箭炮的小口径爆炸升速播放，共用同一段采样
    decode(killUrl, ['kill']);
    decode(blasterUrl, ['blaster']);
    decode(passUrl, ['pass']);
    decode(cornCannonUrl, ['cornCannon']);
    decode(cornRocketUrl, ['cornRocket']);
    decode(cornGatlingUrl, ['cornGatling']);
    decode(mechJetUrl, ['mechJet']);
    decode(mechAtomicUrl, ['mechAtomic']);
    decode(mechBootUrl, ['mechBoot']);
    decode(mechStepUrl, ['mechStep']);
    decode(mechLandUrl, ['mechLand']);
    decode(orbBoomUrl, ['orbGrow']); // 能量泡炸开的那一声；解码完成前先放合成音
    decode(orbCollapseUrl, ['orbCollapse']);
    decode(orbLaunchUrl, ['orb']); // 光球出膛：只放这段采样（原来的合成音已去掉，没有退路）
    decode(laserUrl, ['laserBeam']);
  }
  /**
   * 播放采样音效。rate 为播放速率（音高）；cfg.gain 基准音量、cfg.len 截取时长（秒）、
   * cfg.fade 收尾淡出时长——采样本身是满刻度的，尾巴又长，截短并淡出可以避免多次爆炸叠成一团；cfg.onset 为真时从起音处开始播。
   * cfg.offset 从采样的第几秒开始放；when 为延后多少秒再响（同一帧里打出两发时，让第二发的声音错后一个射击间隔）。
   * cfg.endAt：倒着对齐——采样正好在从现在起这么多秒后播完（让蓄力音在技能生效的那一帧收住）。
   * cfg.pick 是一组起点（秒），每次随机挑一个（各提前 cfg.lead 秒）只播一小段：连射时每一发都是录音里的另一发；
   * cfg.hp 高通截止频率、cfg.shelf [频率, dB] 高架提升：滤掉录音里的低频轰隆、提亮击发瞬态。
   */
  _sample(buf, v, pan, rate = 1, cfg = {}, when = 0) {
    const ctx = this.ctx, s = ctx.createBufferSource();
    s.buffer = buf; s.playbackRate.value = rate;
    // pick：从一组起点里随机挑一个（连射时每一发都是录音里的另一发）；onset：跳过文件开头的一小段静音（MP3 编码延迟）；offset：从指定的秒数开始放
    const from = cfg.pick ? Math.max(0, cfg.pick[(Math.random() * cfg.pick.length) | 0] - (cfg.lead || 0)) : cfg.onset ? onsetOf(buf) : (cfg.offset || 0);
    const len = Math.min(buf.duration - from, cfg.len || buf.duration), g = ctx.createGain(), g0 = v * (cfg.gain || 1);
    const t = cfg.endAt ? Math.max(ctx.currentTime + when, ctx.currentTime + cfg.endAt - len / rate) : ctx.currentTime + when, end = t + len / rate;
    g.gain.setValueAtTime(g0, t);
    g.gain.setValueAtTime(g0, Math.max(t, end - (cfg.fade || 0.25)));
    g.gain.linearRampToValueAtTime(0.0001, end);
    let head = s;
    if (cfg.hp) { const f = ctx.createBiquadFilter(); f.type = 'highpass'; f.frequency.value = cfg.hp; f.Q.value = 0.7; head.connect(f); head = f; }
    if (cfg.shelf) { const f = ctx.createBiquadFilter(); f.type = 'highshelf'; f.frequency.value = cfg.shelf[0]; f.gain.value = cfg.shelf[1]; head.connect(f); head = f; }
    head.connect(g); this._out(g, pan);
    s.start(t, from, len);
    this.voices++; s.onended = () => { this.voices--; };
  }
  setVolume(v) { this.vol = v; if (this.master) this.master.gain.value = v; this._applyMusicGain(); }
  /** 页面不可见时静音（房主的页面在后台继续推进模拟时，别让看不见的窗口出声）；回到前台恢复原来的音量 */
  setHidden(h) {
    const m = this.master;
    if (!m) return;
    const now = this.ctx.currentTime;
    m.gain.cancelScheduledValues(now);
    m.gain.setTargetAtTime(h ? 0 : this.vol, now, 0.03);
  }
  setMusicVolume(v) { this.musicVol = v; this._applyMusicGain(); }
  /** 音乐音量：接进 WebAudio 之后由增益节点控制；接进去之前直接用 <audio> 元素自己的音量。tc 是过渡的时间常数（秒），用来压低 / 恢复（见 _setDuck） */
  _applyMusicGain(tc = 0) {
    const g = bgmGain(this.musicVol) * (this.ducked ? ATOMIC_DUCK : 1);
    if (this.bgm) {
      const p = this.bgm.gain, now = this.ctx.currentTime;
      p.cancelScheduledValues(now);
      if (tc > 0) p.setTargetAtTime(g, now, tc); else p.value = g;
    } else if (this.track && !this.routed) this.track.volume = clamp(g * this.vol, 0, 1);
  }
  /**
   * 原子吐息或机甲启动音响着时压低背景音乐：只要还有吐息句柄在出声（charge / fire）、或启动音还没播完（duckUntil），
   * 就把音乐增益降到 ATOMIC_DUCK 倍，全部收声后恢复。曲目不可用时退回的合成乐句走 this.mus，不在这里压低。
   */
  _setDuck() {
    let on = !!this.ctx && this.ctx.currentTime < this.duckUntil;
    if (!on) for (const x of this.breaths) if (x.on) { on = true; break; }
    if (this.ducked === on) return;
    this.ducked = on;
    this._applyMusicGain(on ? 0.12 : 0.5);
  }
  /** 让背景音乐在 seconds 秒内保持压低：机甲启动音播放期间与原子吐息一样把音乐压到 ATOMIC_DUCK 倍（见 _setDuck） */
  _duckFor(seconds) {
    if (!this.ctx) return;
    this.duckUntil = Math.max(this.duckUntil, this.ctx.currentTime + seconds);
    this._setDuck();
  }
  /** 开关背景音乐（M 键） */
  setMusic(on) {
    this.musicOn = on;
    if (this.track) { if (on) this.track.play().catch(() => {}); else this.track.pause(); }
  }
  /**
   * 背景音乐：内嵌的 MP3 曲目（文档里提供的「植物大战僵尸花园战争背景音乐」）。
   * 曲目的 <audio> 元素写在页面里（构建时内联），页面一打开就开始播放；这里把它接进主总线：
   * 用 <audio> 流式解码，避免把整首曲子解码成 PCM 占内存。曲目不可用时退回程序合成的循环乐句。
   */
  _startTrack() {
    if (!this.track) { this.useSynth = true; return; }
    if (this.routed) return;
    try {
      const el = this.track;
      el.addEventListener('error', () => { this.useSynth = true; });
      const src = this.ctx.createMediaElementSource(el);
      this.bgm = this.ctx.createGain(); this.bgm.gain.value = bgmGain(this.musicVol);
      src.connect(this.bgm); this.bgm.connect(this.comp);
      this.routed = true;
      el.volume = 1; // 音量改由增益节点控制
      if (this.musicOn) el.play().catch(() => {});
    } catch (e) { this.useSynth = true; }
  }
  setListener(pos, yaw) { this.lx = pos.x; this.ly = pos.y; this.lz = pos.z; this.rx = -Math.cos(yaw); this.rz = Math.sin(yaw); }

  _out(node, pan, bus) {
    if (pan && this.ctx.createStereoPanner) { const p = this.ctx.createStereoPanner(); p.pan.value = pan; node.connect(p); p.connect(bus || this.sfx); }
    else node.connect(bus || this.sfx);
  }
  _tone(type, f0, f1, dur, vol, when = 0, pan = 0, bus, attack = 0.004) {
    const ctx = this.ctx, t = ctx.currentTime + when;
    const o = ctx.createOscillator(); o.type = type;
    o.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) o.frequency.exponentialRampToValueAtTime(Math.max(1, f1), t + dur);
    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(Math.max(0.0002, vol), t + attack); g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
    o.connect(g); this._out(g, pan, bus);
    o.start(t); o.stop(t + dur + 0.03);
    this.voices++; o.onended = () => { this.voices--; };
  }
  /** hold：到达音量后保持多少秒再开始衰减（默认 0：起音后立刻开始衰减）；tail：衰减到 dur 时还剩峰值的多大比例（默认 0：一直衰减到底） */
  _noise(dur, vol, ftype, f0, f1, q = 1, when = 0, pan = 0, bus, attack = 0.006, hold = 0, tail = 0) {
    const ctx = this.ctx, t = ctx.currentTime + when;
    const s = ctx.createBufferSource(); s.buffer = this.noiseBuf; s.loop = true;
    const f = ctx.createBiquadFilter(); f.type = ftype; f.Q.value = q;
    f.frequency.setValueAtTime(f0, t);
    if (f1 !== f0) f.frequency.exponentialRampToValueAtTime(Math.max(20, f1), t + dur);
    const g = ctx.createGain(), peak = Math.max(0.0002, vol), at = Math.min(attack, dur * 0.5);
    g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak, t + at);
    if (hold > 0) g.gain.setValueAtTime(peak, Math.min(t + dur - 0.02, t + at + hold));
    g.gain.exponentialRampToValueAtTime(tail > 0 ? peak * tail : 0.0001, t + dur);
    if (tail > 0) g.gain.linearRampToValueAtTime(0, t + dur + 0.03); // 尾巴再用 30 毫秒收到 0，不会被一刀切断
    s.connect(f); f.connect(g); this._out(g, pan, bus);
    s.start(t, Math.random() * 0.6); s.stop(t + dur + 0.03);
    this.voices++; s.onended = () => { this.voices--; };
  }
  /**
   * 软削波总线：tanh 曲线，输出上限为 out，小信号增益为 amount × out。
   * 给爆炸、重炮这类以低频为主的声音用——低频带出泛音，笔记本小喇叭也能听出「轰」，
   * 瞬态被压成密实的一块而不会盖过其他声音。返回输入节点，传给 _tone / _noise 的 bus 参数。
   */
  _drive(pan, amount = 1.6, out = 0.8) {
    const ctx = this.ctx, g = ctx.createGain(), ws = ctx.createWaveShaper(), o = ctx.createGain();
    const n = 1024, c = new Float32Array(n);
    for (let i = 0; i < n; i++) c[i] = Math.tanh(((i / (n - 1)) * 2 - 1) * amount);
    ws.curve = c; ws.oversample = '2x';
    o.gain.value = out;
    g.connect(ws); ws.connect(o); this._out(o, pan);
    return g;
  }

  /**
   * 软限幅（接在压缩器之后、总音量之前）：0.8 以下原样通过，超过的部分按 tanh 平滑收向 0.98——
   * 采样增益给得很足、或几个很响的声音叠在一起时，峰值不会顶到满刻度被一刀削掉（削波是硬失真，听起来发刺）。
   * WaveShaper 的输入范围是 ±1，所以前面先乘 0.5：±2 以内的信号都映射得进去，再大的就钳在曲线两端（0.98）。
   * 返回入口节点（上游接它）；出口已经接到 out 上。
   */
  _limiter(ctx, out) {
    const pre = ctx.createGain(), ws = ctx.createWaveShaper(), n = 4097, c = new Float32Array(n), knee = 0.8, room = 0.18;
    for (let i = 0; i < n; i++) { const x = (i / (n - 1) * 2 - 1) * 2, a = Math.abs(x); c[i] = a <= knee ? x : Math.sign(x) * (knee + room * Math.tanh((a - knee) / room)); }
    pre.gain.value = 0.5; ws.curve = c;
    pre.connect(ws); ws.connect(out);
    return pre;
  }

  /** 音频上下文能不能出声。离线渲染（测试用，见 renderOffline）时不受浏览器自动播放策略的状态限制 */
  _live() { return !!this.ctx && (this.offline || this.ctx.state === 'running'); }
  /** 距离衰减与左右声像（pos 为空时原样返回） */
  _spatial(pos) {
    if (!pos) return { v: 1, pan: 0 };
    const dx = pos.x - this.lx, dy = pos.y - this.ly, dz = pos.z - this.lz;
    const d = Math.sqrt(dx * dx + dy * dy + dz * dz);
    return { v: 1 / (1 + (d / 12) * (d / 12)), pan: clamp((dx * this.rx + dz * this.rz) / (d + 0.001), -1, 1) * 0.8 };
  }
  /** 播放音效。pos 为世界坐标时按距离衰减并做左右声像；when 为延后多少秒再响（只对采样音效有效）；own 为真表示这是玩家自己发出的声音（启动音播放期间压低背景音乐，见 _duckFor）；
   *  exact 为真时不做随机变调、按原速播放（时长固定：召唤流程里落地声要和启动音首尾相接） */
  play(name, pos, vol = 1, pitch = 1, when = 0, own = false, exact = false) {
    if (!this._live()) return;
    const sp = this._spatial(pos), v = vol * sp.v;
    if (pos && v < 0.015) return;
    const now = this.ctx.currentTime + when;
    const gap = GAP[name] === undefined ? 0.03 : GAP[name];
    if (now - (this.last.get(name) || -1) < gap) return;
    if (this.voices > 72 && !UI.has(name)) return;
    this.last.set(name, now);
    this._sfx(name, v, sp.pan, pitch, exact ? 0 : 0.04, when, own);
  }
  /** 按给定音量 / 声像直接发声（跳过距离衰减、最小间隔与发声数上限）。jitter 是采样的随机音高幅度；when 只对采样音效有效；own 见 play() */
  _sfx(name, v = 1, pan = 0, pitch = 1, jitter = 0, when = 0, own = false) {
    const smp = this.samples[name];
    // 采样音效：每次随机微调音高，连续开火 / 爆炸不会像复读机
    if (smp) {
      const c = SAMPLE[name] || {};
      this._sample(smp, v, pan, pitch * (c.rate || 1) * (1 + (Math.random() * 2 - 1) * jitter), c, when);
      if (c.layer) c.layer(this, v, pan, pitch); // 采样之上再叠一层合成音
      if (own && c.duck) this._duckFor(smp.duration / pitch + when); // 自己的机甲启动音：整段播放期间压低背景音乐
      return;
    }
    const f = SFX[name];
    if (f) f(this, v, pan, pitch);
    if (own && DUCK_SYNTH[name]) this._duckFor(DUCK_SYNTH[name]); // 采样没解码出来时的合成启动音
  }

  /**
   * 加特林电机（持续音）。返回句柄 { set(spin, pos), stop() }，发不出声时返回 null。
   * spin 是转速 0~1：电机啸叫的音高、枪管转动的「哒哒」节奏都跟着它走；pos 用来做距离衰减和声像。
   * 三层：① 枪管转动——带通噪声被窄脉冲门控成一下一下的「哒」，转速越高越密，密到连成一片「嗡嗡」；
   *       ② 电机与气流的「呼」——中频带通噪声，跟着脉冲一起起伏；③ 电机啸叫——很轻的三角波，给转速一个音高线索。
   * （最初用锯齿波 + 方波做电机本体，离线渲染后被听成「人声滑音」，改成了现在这套以噪声为主的结构。）
   * 调用方每帧调一次 set()（返回 false 表示已经关掉，需要重新创建）；
   * 超过 0.3 秒没人调用会被 _sweepMotors 收掉——暂停、阵亡、角色被移除时游戏循环不再调用 set()，电机不能一直响。
   */
  motor(pos, vol = 1) {
    if (!this._live()) return null;
    const ctx = this.ctx, t = ctx.currentTime;
    const whine = ctx.createOscillator(), lfo = ctx.createOscillator(), noise = ctx.createBufferSource();
    const lp = ctx.createBiquadFilter(), bp = ctx.createBiquadFilter(), bb = ctx.createBiquadFilter();
    const tone = ctx.createGain(), tick = ctx.createGain(), bed = ctx.createGain(), gate = ctx.createGain(), bedPulse = ctx.createGain(), out = ctx.createGain();
    const pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const pulse = ctx.createWaveShaper(), curve = new Float32Array(256);
    for (let i = 0; i < 256; i++) curve[i] = i > 204 ? 1 : 0; // 锯齿波最后 20% 输出 1：枪管每转一圈「哒」一下
    pulse.curve = curve;
    whine.type = 'triangle'; lfo.type = 'sawtooth';
    lp.type = 'lowpass'; lp.Q.value = 0.7; bp.type = 'bandpass'; bp.Q.value = 2.2; bb.type = 'bandpass'; bb.Q.value = 0.8;
    noise.buffer = this.noiseBuf; noise.loop = true;
    tone.gain.value = 0; tick.gain.value = 0; bed.gain.value = 0; gate.gain.value = 0; bedPulse.gain.value = 0; out.gain.value = 0;
    whine.connect(lp); lp.connect(tone); tone.connect(out);
    noise.connect(bp); bp.connect(tick); tick.connect(gate); gate.connect(out);
    noise.connect(bb); bb.connect(bed); bed.connect(out);
    lfo.connect(pulse); pulse.connect(gate.gain); pulse.connect(bedPulse); bedPulse.connect(bed.gain);
    if (pan) { out.connect(pan); pan.connect(this.sfx); } else out.connect(this.sfx);
    out.gain.setTargetAtTime(1, t, 0.015);
    whine.start(t); lfo.start(t); noise.start(t, Math.random() * 0.6);
    this.voices++;
    const h = {
      t, dead: false,
      set: (spin, p) => {
        if (h.dead) return false;
        const now = ctx.currentTime, s = clamp(spin, 0, 1), k = vol * this._spatial(p).v;
        h.t = now;
        whine.frequency.setTargetAtTime(60 + 140 * s, now, 0.04);
        lp.frequency.setTargetAtTime(300 + 700 * s, now, 0.06);
        lfo.frequency.setTargetAtTime(12 + 55 * s, now, 0.05);
        bp.frequency.setTargetAtTime(900 + 700 * s, now, 0.06);
        bb.frequency.setTargetAtTime(500 + 700 * s, now, 0.06);
        // 音量随转速只涨 4 dB 左右：预热时听得见电机在转，转速拉满后又不会盖过枪声（实测比开火声低 11 dB）
        tone.gain.setTargetAtTime((0.6 + 0.4 * s) * 0.018 * k, now, 0.05);
        tick.gain.setTargetAtTime((0.5 + 0.5 * s) * 0.25 * k, now, 0.05);
        bed.gain.setTargetAtTime((0.4 + 0.6 * s) * 0.07 * 0.45 * k, now, 0.05);
        bedPulse.gain.setTargetAtTime((0.4 + 0.6 * s) * 0.07 * 0.55 * k, now, 0.05);
        if (pan) pan.pan.setTargetAtTime(this._spatial(p).pan, now, 0.05);
        return true;
      },
      stop: () => {
        if (h.dead) return;
        h.dead = true; this.motors.delete(h);
        const now = ctx.currentTime;
        out.gain.setTargetAtTime(0, now, 0.03);
        for (const n of [whine, lfo, noise]) n.stop(now + 0.2);
        noise.onended = () => { this.voices--; out.disconnect(); if (pan) pan.disconnect(); };
      },
    };
    this.motors.add(h);
    return h;
  }
  /**
   * 机甲尾喷（持续音）：内嵌的火箭发射采样——点火时从起音处放整段（起势 → 轰鸣 → 衰减）；
   * 还在喷的话，采样里最平稳的一段（JET_LOOP）从轰鸣处接上来循环，直到停喷后淡出。
   * 调用方每帧调一次 set(pos)（返回 false 表示已经关掉，需要重新创建）；超过 0.3 秒没人调用会被 _sweepMotors 收掉。
   * who 是发起喷气的角色：它刚用 thrustOnce 点过火、采样里的轰鸣还没放完时，只接上循环段，不再从头点一次火。
   * mech 为真时是机甲展翼的尾喷：音量与小鬼的喷气背包一样（都是 JET_GAIN，不放大），循环段接上来时点火段同步淡出，全程保持同一响度
   * （小鬼的喷气背包点火段照旧播完）。
   * 采样还没解码出来时返回 null，调用方退回合成音。
   */
  thruster(pos, vol = 1, who = null, mech = false) {
    const buf = this.samples.mechJet;
    if (!buf || !this._live()) return null;
    const ctx = this.ctx, t = ctx.currentTime, out = ctx.createGain(), pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const sp = this._spatial(pos);
    out.gain.value = 0; out.gain.setTargetAtTime(vol * JET_GAIN * sp.v, t, 0.02);
    if (pan) { pan.pan.value = sp.pan; out.connect(pan); pan.connect(this.sfx); } else out.connect(this.sfx);
    // who 刚用 thrustOnce 点过火、采样里的轰鸣还没放完：只接上循环段（免得两段同样的录音叠在一起）
    const since = who ? this.onceAt.get(who) : undefined, loopOnly = since !== undefined && t - since < JET_LOOP[1];
    const on = onsetOf(buf), b = ctx.createBufferSource(), bg = ctx.createGain();
    const t1 = loopOnly ? t : t + Math.max(0, JET_LOOP[0] - 0.1 - on); // 循环段比点火那段提前 0.1 秒接入，用 0.25 秒交叠上来（两路放的是同一段录音，听不出接缝）
    let a = null;
    if (!loopOnly) {
      a = ctx.createBufferSource(); a.buffer = buf; a.start(t, on); // 点火：整段放一遍
      if (mech) { // 机甲展翼：循环段接上来时点火段同步淡出——两路是同一段录音的同一位置，相干相加后音量不变，不会出现「头一秒更响」
        const ag = ctx.createGain(); ag.gain.setValueAtTime(1, t1); ag.gain.linearRampToValueAtTime(0, t1 + 0.25);
        a.connect(ag); ag.connect(out); a.stop(t1 + 0.3);
      } else a.connect(out);
    }
    b.buffer = buf; b.loop = true; b.loopStart = JET_LOOP[0]; b.loopEnd = JET_LOOP[1]; b.connect(bg); bg.connect(out);
    bg.gain.value = 0; bg.gain.setValueAtTime(0, t1); bg.gain.linearRampToValueAtTime(1, t1 + 0.25);
    b.start(t1, JET_LOOP[0] - 0.1);
    this.voices += loopOnly ? 1 : 2;
    const h = {
      t, dead: false,
      set: (p) => {
        if (h.dead) return false;
        const now = ctx.currentTime, s = this._spatial(p);
        h.t = now;
        out.gain.setTargetAtTime(vol * JET_GAIN * s.v, now, 0.05);
        if (pan) pan.pan.setTargetAtTime(s.pan, now, 0.05);
        return true;
      },
      stop: () => {
        if (h.dead) return;
        h.dead = true; this.jets.delete(h);
        const now = ctx.currentTime;
        out.gain.setTargetAtTime(0, now, 0.1);
        if (a) a.stop(now + 0.6); b.stop(now + 0.6);
        b.onended = () => { this.voices -= loopOnly ? 1 : 2; out.disconnect(); if (pan) pan.disconnect(); };
      },
    };
    this.jets.add(h);
    return h;
  }
  /**
   * 香橼激光（持续音）：内嵌的「激光扭曲」采样——扣下扳机从起音处放，平稳段（LASER_LOOP）无缝循环，松开扳机淡出。
   * 调用方每帧调一次 set(pos)（返回 false 表示已经关掉，需要重新创建）；超过 0.3 秒没人调用会被 _sweepMotors 收掉。
   * 采样还没解码出来时返回 null，调用方退回合成音（见 SFX.laser）。
   */
  laser(pos, vol = 1) {
    const buf = this.samples.laserBeam;
    if (!buf || !this._live()) return null;
    const ctx = this.ctx, t = ctx.currentTime, out = ctx.createGain(), pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const sp = this._spatial(pos), on = onsetOf(buf), [l0, l1, lx] = LASER_LOOP;
    out.gain.value = 0; out.gain.setTargetAtTime(vol * LASER_GAIN * sp.v, t, 0.02);
    if (pan) { pan.pan.value = sp.pan; out.connect(pan); pan.connect(this.sfx); } else out.connect(this.sfx);
    const s = ctx.createBufferSource();
    s.buffer = breathOf(ctx, buf, on, on + l0, on + l1, lx); // 起音 → 平稳段，随后在 [l0, l1 - lx] 上循环（接缝处已交叠，见 breathOf）
    s.loop = true; s.loopStart = s.buffer._loopStart; s.loopEnd = s.buffer.duration;
    s.connect(out); s.start(t);
    this.voices++;
    const h = {
      t, dead: false,
      set: (p) => {
        if (h.dead) return false;
        const now = ctx.currentTime, s2 = this._spatial(p);
        h.t = now;
        out.gain.setTargetAtTime(vol * LASER_GAIN * s2.v, now, 0.05);
        if (pan) pan.pan.setTargetAtTime(s2.pan, now, 0.05);
        return true;
      },
      stop: () => {
        if (h.dead) return;
        h.dead = true; this.beams.delete(h);
        const now = ctx.currentTime;
        out.gain.setTargetAtTime(0, now, 0.035); // 约 0.1 秒收到听不见，和光束的 0.05 秒淡出对得上
        s.stop(now + 0.25);
        s.onended = () => { this.voices--; out.disconnect(); if (pan) pan.disconnect(); };
      },
    };
    this.beams.add(h);
    return h;
  }
  /**
   * 原子吐息的声音：用户提供的录音以一半为界，前半段是蓄力、后半段是吐息（见 ATOMIC_GAIN 上面的说明）。
   * charge() 从起音处放蓄力段；fire() 切到吐息段（蓄力段没放完就淡出；吐息段播到平稳部分后无缝循环）；
   * stop() 收声。蓄力 / 喷射期间背景音乐压低（duck 为 false 的句柄——电脑的吐息——不压低），收声后恢复（见 _setDuck）。调用方每帧调一次 set(pos)（返回 false 表示已经关掉，需要重新创建）；超过 0.3 秒没人调用会被 _sweepMotors 收掉。
   */
  atomic(pos, vol = 1, duck = true) {
    if (!this.ctx) return null;
    const ctx = this.ctx, out = ctx.createGain(), pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const sp = this._spatial(pos);
    const h = { t: ctx.currentTime, dead: false, on: false, phase: null, cur: null, v: vol * ATOMIC_GAIN * sp.v, pan: sp.pan };
    out.gain.value = 0;
    if (pan) { out.connect(pan); pan.connect(this.sfx); } else out.connect(this.sfx);
    let live = 0;
    const off = () => { if (h.dead && live === 0) { out.disconnect(); if (pan) pan.disconnect(); } };
    const track = (s) => { live++; this.voices++; s.onended = () => { live--; this.voices--; off(); }; };
    const fade = (sec) => {                      // 淡出正在响的这一路
      const c = h.cur;
      if (!c) return;
      h.cur = null;
      const now = ctx.currentTime;
      c.g.gain.setTargetAtTime(0, now, sec / 3);
      for (const s of c.src) s.stop(now + sec + 0.05);
    };
    const level = (now) => {                     // 阶段切换时音量立刻到位，免得蓄力声的头被淡入吃掉
      out.gain.cancelScheduledValues(now); out.gain.setValueAtTime(h.v, now);
      if (pan) { pan.pan.cancelScheduledValues(now); pan.pan.setValueAtTime(h.pan, now); }
    };
    h.set = (p) => {
      if (h.dead) return false;
      const now = ctx.currentTime, s2 = this._spatial(p);
      h.t = now; h.v = vol * ATOMIC_GAIN * s2.v; h.pan = s2.pan;
      out.gain.setTargetAtTime(h.v, now, 0.05);
      if (pan) pan.pan.setTargetAtTime(s2.pan, now, 0.05);
      return true;
    };
    h.charge = () => {
      const buf = this.samples.mechAtomic;
      if (h.dead || !buf || !this._live()) return;
      fade(0.08);
      const now = ctx.currentTime, from = onsetOf(buf), s = ctx.createBufferSource(), g = ctx.createGain();
      s.buffer = buf; s.connect(g); g.connect(out);
      s.start(now, from, buf.duration / 2 - from);      // 蓄力段：从起音到一半
      track(s); level(now);
      h.cur = { g, src: [s] }; h.phase = 'charge'; h.on = true; if (duck) this._setDuck();
    };
    h.fire = () => {
      const buf = this.samples.mechAtomic;
      if (h.dead || !buf || !this._live()) return;
      fade(0.08);
      const now = ctx.currentTime, [l0, l1, lx] = ATOMIC_LOOP, s = ctx.createBufferSource(), g = ctx.createGain();
      s.buffer = breathOf(ctx, buf, buf.duration / 2, l0, l1, lx);
      s.loop = true; s.loopStart = s.buffer._loopStart; s.loopEnd = s.buffer.duration;   // 播到平稳部分后回到循环体（接缝处已交叠，见 breathOf）
      s.connect(g); g.connect(out);
      s.start(now);
      track(s); level(now);
      h.cur = { g, src: [s] }; h.phase = 'fire'; h.on = true; if (duck) this._setDuck();
    };
    h.stop = () => { fade(0.2); h.on = false; if (duck) this._setDuck(); };
    h.dispose = () => {
      if (h.dead) return;
      h.dead = true; this.breaths.delete(h);
      fade(0.2); off();
      h.on = false; if (duck) this._setDuck();
    };
    this.breaths.add(h);
    return h;
  }
  /**
   * 火箭发射采样整段放一遍（不循环、不留句柄）：小鬼的火箭推进用——推进只有 0.65 秒，采样里的轰鸣在 0.8 秒之后，
   * 所以起手时点着，让它自己播完、衰减到结尾。who 是发起推进的角色（记下点火时刻，见 thruster）。
   * 返回 false 表示采样还没解码出来或音频没在响，调用方退回合成音。
   */
  thrustOnce(pos, vol = 1, who = null) {
    const buf = this.samples.mechJet;
    if (!buf || !this._live()) return false;
    const ctx = this.ctx, t = ctx.currentTime, out = ctx.createGain(), pan = ctx.createStereoPanner ? ctx.createStereoPanner() : null;
    const sp = this._spatial(pos);
    out.gain.value = vol * JET_GAIN * sp.v;
    if (pan) { pan.pan.value = sp.pan; out.connect(pan); pan.connect(this.sfx); } else out.connect(this.sfx);
    const a = ctx.createBufferSource();
    a.buffer = buf; a.connect(out); a.start(t, onsetOf(buf));
    this.voices++;
    a.onended = () => { this.voices--; out.disconnect(); if (pan) pan.disconnect(); };
    if (who) this.onceAt.set(who, t);
    return true;
  }
  _sweepMotors() {
    if (this.offline || !this.ctx || (!this.motors.size && !this.jets.size && !this.breaths.size && !this.beams.size)) return;
    const now = this.ctx.currentTime;
    for (const h of this.motors) if (now - h.t > 0.3) h.stop();
    for (const h of this.jets) if (now - h.t > 0.3) h.stop();
    for (const h of this.breaths) if (now - h.t > 0.3) h.dispose();
    for (const h of this.beams) if (now - h.t > 0.3) h.stop();
  }
  /**
   * 测试用：把一段声音离线渲染成 AudioBuffer。fn(audio, at) 在渲染开始前调用：
   * audio 是换成离线上下文的副本（可以直接调 _sfx / motor），at(秒, 回调) 用来在渲染途中安排事件。
   * o.chain 为真时接上与游戏相同的压缩器和主音量，用来检查多个声音叠在一起会不会削波；
   * 这时还会接上背景音乐总线 a.bgm（位置同游戏里的 this.bgm），往里接声源就能量到原子吐息压低音乐后的结果。
   */
  renderOffline(seconds, fn, o = {}) {
    const OC = window.OfflineAudioContext || window.webkitOfflineAudioContext;
    const rate = o.rate || 44100, ctx = new OC(2, Math.ceil(seconds * rate), rate);
    const a = Object.create(this);
    a.ctx = ctx; a.offline = true; a.voices = 0; a.last = new Map(); a.motors = new Set(); a.jets = new Set(); a.breaths = new Set(); a.beams = new Set(); a.ducked = false;
    a.sfx = ctx.createGain(); a.sfx.gain.value = 0.9;
    if (o.chain) {
      const comp = ctx.createDynamicsCompressor(), master = ctx.createGain();
      comp.threshold.value = -14; comp.ratio.value = 6; master.gain.value = this.vol;
      a.sfx.connect(comp); comp.connect(a._limiter(ctx, master)); master.connect(ctx.destination);
      a.bgm = ctx.createGain(); a.bgm.gain.value = bgmGain(this.musicVol); a.bgm.connect(comp);   // 背景音乐总线
    } else a.sfx.connect(ctx.destination);
    a.noiseBuf = ctx.createBuffer(1, rate, rate);
    const d = a.noiseBuf.getChannelData(0);
    for (let i = 0; i < rate; i++) d[i] = Math.random() * 2 - 1;
    const at = (time, cb) => { if (time > 0 && time < seconds) ctx.suspend(time).then(() => { cb(); ctx.resume(); }); };
    fn(a, at);
    return ctx.startRendering();
  }

  // ---- 背景音乐：Am–F–C–G 循环，八分音符步进 ----
  _tick() {
    const ctx = this.ctx;
    if (this.ducked && ctx.currentTime >= this.duckUntil) this._setDuck(); // 启动音播完：背景音乐恢复
    this._sweepMotors();
    if (!this.useSynth) return; // 有内嵌曲目时不用合成乐句
    if (!ctx || ctx.state !== 'running' || !this.musicOn) { if (ctx) this.nextNote = ctx.currentTime + 0.1; return; }
    const spb = 60 / 104 / 2;
    if (this.nextNote < ctx.currentTime) this.nextNote = ctx.currentTime + 0.05;
    while (this.nextNote < ctx.currentTime + 0.3) {
      const w = this.nextNote - ctx.currentTime, s = this.step, bar = (s >> 3) % 4, i = s & 7;
      const root = [57, 53, 48, 55][bar];
      const k = this.intensity;
      if (i === 0 || i === 3 || i === 6) this._tone('triangle', mtof(root - 12), mtof(root - 12), spb * 1.7, 0.2, w, 0, this.mus, 0.01);
      const arp = [0, 7, 12, 16, 12, 7, 19, 12][i];
      this._tone('triangle', mtof(root + arp), mtof(root + arp), spb * 0.95, 0.055 + 0.03 * k, w, (i % 2 ? 0.3 : -0.3), this.mus, 0.008);
      if (i === 0) { this._tone('sine', mtof(root + 12), mtof(root + 12), spb * 7, 0.035, w, 0, this.mus, 0.3); this._tone('sine', mtof(root + 19), mtof(root + 19), spb * 7, 0.025, w, 0, this.mus, 0.3); }
      if (k > 0.3) {
        if (i === 0 || i === 4) this._tone('sine', 120, 42, 0.16, 0.32 * k, w, 0, this.mus);
        if (i % 2 === 1) this._noise(0.04, 0.05 * k, 'highpass', 7000, 7000, 1, w, 0, this.mus);
        if (i === 4) this._noise(0.1, 0.1 * k, 'bandpass', 1800, 1200, 1, w, 0, this.mus);
      }
      this.nextNote += spb; this.step++;
    }
  }
}

const UI = new Set(['ui', 'announce', 'win', 'lose', 'wave']);
// 采样没解码出来时退回的合成启动音：压低背景音乐多久（秒，见 _sfx）
const DUCK_SYNTH = { mechBoot: 0.6 };

// 采样音效的参数。采样本身是满刻度的，gain 按主总线压缩后的短时响度校准：重炮约 116、普通爆炸约 110、
// 樱桃炸弹约 135（参照：合成枪声 18~35、大招 52、震地 68）——响度控制在这些事件里偏上，但不会盖过其他声音
const SAMPLE = {
  cannon: { gain: 0.2 },
  explode: { gain: 0.17, len: 1.7, fade: 0.3 },
  boom: { gain: 0.2, len: 2.5, fade: 0.4, rate: 0.88 },
  // 玉米火箭炮的小口径爆炸：同一段采样升速、截短、压低——12 发连爆不能糊成一片；
  // 再叠一层合成的「咔」、火球和碎屑：采样本身偏闷，听起来像一声低频撞击，缺了爆炸该有的爆裂感
  boomlet: { gain: 0.17, len: 1.1, fade: 0.3, rate: 1.2, layer: (a, v, p) => {
    const bus = a._drive(p, 2.0, 0.26);
    a._noise(0.05, 0.85 * v, 'highpass', 1400, 600, 0.7, 0, p, bus, 0.001);
    a._noise(0.28, 1.2 * v, 'lowpass', 3600, 300, 0.8, 0.004, p, bus, 0.002);
    for (let i = 0; i < 3; i++) a._noise(0.03 + Math.random() * 0.03, (0.16 - i * 0.03) * v, 'bandpass', (2400 - i * 380) * (0.9 + Math.random() * 0.2), 1000, 2.5, 0.06 + i * 0.08 + Math.random() * 0.04, p, undefined, 0.002);
  } },
  // 击杀铃声：文件本身很轻（峰值 0.156），尾巴从 1.0 秒起已在 -28 dB 以下，在 1.0~1.25 秒之间淡出截掉。
  // 铃声能量集中在 2~8 kHz（耳朵最敏感的频段），所以响度定得比合成击杀音（42）还低一档
  kill: { gain: 1.2, len: 1.25, fade: 0.25 },
  // 脉冲双枪的枪声（普通射击与旋转扫射共用）：用户提供的 blaster 采样整段是约 10 发/秒的连射，这里只切出第一发（从 0.13 秒起、0.085 秒长、0.03 秒淡出）逐发播放。
  // 旋转扫射每秒 80 发会叠 6~8 层（每发音量减半），按原先合成枪声的总响度折算，gain 取 0.1
  blaster: { gain: 0.1, offset: 0.13, len: 0.085, fade: 0.03 },
  // 橄榄球出手：0.47 秒的发射声采样（峰值 0.758），从起音处开始播（跳过文件开头的一小段静音）；主体在前 0.2 秒，
  // 之后尾巴已在 -26 dB 以下，按默认的 0.25 秒收尾淡出自然收掉。
  // 增益按主总线后的响度对齐原来的合成音：压缩器进入稳态后实测（最响的 50 毫秒 RMS × 1000）合成音约 77、
  // 采样约 269 × 增益（重炮 135 作参照），取 0.28 → 单发约 75；连发时前后两发会叠一点，持续响度略高于合成音
  pass: { gain: 0.28, onset: true },
  // 玉米加农炮出膛：用户提供的「加农炮发射爆炸声」。一声爆响加约 1.5 秒的衰减尾，能量集中在 250 Hz 以下（实测 88%，低频轰鸣为主）。
  // 尾巴收到 1.3 秒（最后 0.45 秒淡出，截掉的部分已比峰值低 20 dB 以上）：命中后的爆炸紧跟着响起，两条长尾巴叠在一起会糊成一片。
  // 音量 0.65：实测短时响度 161，比重炮（132）高约 1.7 dB、远高于爆炸（86）——两者都远在压缩器阈值之上，输出被压到同一档
  cornCannon: { gain: 0.65, len: 1.3, fade: 0.45 },
  // 火箭跳向下喷玉米粒：用户提供的「加特林机枪 .58 口径 速射」（6 发，每发间隔约 0.33 秒）。
  // 推进只持续 1 秒：整段升速 1.6 倍压进去，第 6 发正好落在推进结束处，再留 80 毫秒淡出。
  // 音量 0.26：实测短时响度 29，低于主武器连射（47）和起飞那一声的喷流（103）——它和主武器用的是同一类机枪录音，不能盖过主武器
  cornRocket: { gain: 0.26, rate: 1.6, len: 1.72, fade: 0.08 },
  // 玉米加特林主武器：用户提供的「MG42 机枪连射」。整段循环播放会变成一堵低频噪声墙（实测 81% 的能量在 250 Hz 以下、
  // 四分之三的时间都在响），所以改成逐发切片：每发从录音里最长的一段连射（27 发，每发间隔约 64 毫秒）里随机挑一发的起点，
  // 只播 30 毫秒、尾部 22 毫秒淡出——满转速每 60 毫秒一发，发与发之间留得出空隙，听感是一下一下的「哒哒哒」而不是一片嗡鸣
  // （实测 12 dB 以内的占空比 0.35，与原来的合成声 0.34 一致；循环方案是 0.75）。
  // 录音本身偏闷（16 kHz 预览版），切片再过一道 380 Hz 高通滤掉低频轰隆、3 kHz 高架提 5 dB 提亮击发瞬态，
  // 频段分布向原来的合成「啪」靠拢（实测 250 Hz 以下 8.5%，合成声 0.9%）。
  // 音量按主总线压缩后的短时响度对齐原来的合成声（实测 47，合成声 48；参照：重炮 132、爆炸 86、命中 38）
  cornGatling: { gain: 0.38, len: 0.030, fade: 0.022, lead: 0.002, hp: 380, shelf: [3000, 5], pick: [
    16.561, 16.625, 16.691, 16.752, 16.819, 16.884, 16.95, 17.016, 17.084, 17.144, 17.208, 17.276, 17.339, 17.4,
    17.464, 17.532, 17.591, 17.654, 17.719, 17.782, 17.845, 17.907, 17.97, 18.035, 18.098, 18.163, 18.226,
  ] },
  // 机甲启动（用户提供的「机甲被激活」录音的前 3.2 秒）：召唤动画结束、交还操控时响，尾部 0.1 秒淡出。
  // 录音是持续 3 秒的低频轰鸣（81% 的能量在 250 Hz 以下）。增益 1.68：短时响度与原子吐息喷射段的峰值齐平（原先 0.55 时约 102）。
  // duck：玩家自己的启动音播放期间把背景音乐压低，和原子吐息一样（见 _duckFor）
  mechBoot: { gain: 1.68, fade: 0.1, duck: true },
  // 机甲脚步（用户提供的「机甲走路」录音里的四步）：每步 0.5 秒，每次随机挑一步，尾部 0.16 秒淡出。
  // 增益 1.35：四步的短时响度都落在原子吐息齐平的范围里（原先 0.25 时约 44~50）
  mechStep: { gain: 1.35, pick: [0, 0.5, 1, 1.5], len: 0.5, fade: 0.16 },
  // 机甲落地（用户提供的「从天空砸向地面的落地声」，解码后 1.3 秒）：空投砸地、重重落地与滑翔后轻落地共用。
  // 整段是约 0.3 秒满电平的撞击（实测 −3～−9 dB）加 0.7 秒低 12～25 dB 的隆隆尾音；只要「砰」的那一下：
  // 从起音处开始播（跳过文件开头 25 毫秒的编码静音），保持 0.1 秒后用 0.2 秒线性收到 0，尾音整段截掉。
  // 增益 0.66：截短后最响 50 毫秒比整段播放低 0.57 dB（实测 630 对 673），乘 1.068 补回来，仍与原子吐息齐平；三种落地都是满音量
  mechLand: { gain: 0.66, onset: true, len: 0.3, fade: 0.2 },
  // 能量泡炸开（用户提供的「冲击 能量爆炸层01」）：一记低频冲击（实测 85% 的能量在 250 Hz 以下），主体约 0.4 秒、峰值在起音后 0.2 秒，
  // 尾巴一路衰减、0.8 秒后基本听不见。从起音处开始播（跳过文件开头 0.07 秒的编码静音），整段放完。
  // 增益 1.76 + 高通 150 Hz + 1.2 kHz 以上提 6 dB：这三段录音的能量大半在低频（过 500 Hz 的只占一成上下），笔记本 / 手机外放几乎放不出来，
  // 所以滤掉低频轰隆、把中高频提起来。实测（压缩器、软限幅、主音量之后；全频 / 过 500 Hz）354 / 322，8 米外 278 / 262；重炮 132 / 98。
  // 量的时候要在压缩器热起来之后起播（0 秒起播会被冷启动压低开头，量出来偏小）。峰值由软限幅收在 0.98 以内（见 _limiter）。
  orbGrow: { gain: 1.76, onset: true, hp: 150, shelf: [1200, 6] },
  // 能量泡坍缩（用户提供的「未来-机器-设备-科幻-故障音效 85」）：1.1 秒的故障音，音量一路涨上去、0.9 秒处到峰值后戛然而止。
  // endAt 1.5：倒着对齐——让采样正好在坍缩结束、炸开的那一帧播完（时长与 orb.js 的 ORB.collapse 一致），蓄力音和爆炸连得上。
  // 增益 1.92 + 高通 150 Hz + 1 kHz 以上提 6 dB：实测 194 / 132（8 米外 139 / 95），低于炸开的那一声，高于重炮（132 / 98）。
  orbCollapse: { gain: 1.92, onset: true, endAt: 1.5, hp: 150, shelf: [1000, 6] },
  // 光球出膛（用户提供的「科幻快速嗖嗖声」）：一声由弱到强的「嗖」，0.6 秒处到峰值。offset 0.3：跳过开头那段很轻的铺垫，出膛的同时就响起来；
  // 只播 0.75 秒、最后 0.4 秒淡出——光球飞 7 米只要 0.17 秒就落地开始坍缩了，嗖声拖得太长会和坍缩音叠在一起。
  // 增益 0.8 + 高通 200 Hz + 1.5 kHz 以上提 6 dB：实测 187 / 141（8 米外 135 / 102）。发射时只有这一声（合成音和通用的施放音都去掉了），所以给得比原来足。
  orb: { gain: 0.8, offset: 0.3, len: 0.75, fade: 0.4, hp: 200, shelf: [1500, 6] },
};

const GAP = {
  shot: 0.04, hit: 0.045, head: 0.05, kill: 0.1, impact: 0.05, step: 0.12, hurt: 0.12, explode: 0.05, boom: 0.08, sun: 0.05, pea: 0.05, laser: 0.08,
  void: 0.3, assist: 0.2, bow: 0.05, snipe: 0.1, cannon: 0.1, rocket: 0.1, fuse: 0.3, drone: 0.09, nail: 0.035, pass: 0.06, drill: 0.09, splat: 0.05, bounce: 0.1, splash: 0.12, orb: 0.2, orbCollapse: 0.3, orbGrow: 0.2, orbPop: 0.1, shieldbreak: 0.1, turret: 0.1, burrow: 0.2, pulse: 0.045, jet: 0.11, blaster: 0.005, // 脉冲双枪：普通射击每秒 20 发、旋转扫射每秒 80 发（间隔 12.5 毫秒）；同一帧打出几发时后面的靠 when 错开
  reload: 0.12, magin: 0.12, rack: 0.08, switch: 0.15, end: 0.2, thump: 0.06, poof: 0.1, zap: 0.07,
  // 玉米投手：加农炮出膛、火箭跳（起飞 rocketJump、向下喷玉米粒 cornRocket / 合成声 eject、落地 thud）、加特林（玉米粒 kernel，采样 cornGatling）、玉米粒落地爆裂 pop、火箭炮出膛 launch / 小口径爆炸 boomlet
  cornCannon: 0.1, cornRocket: 0.06, cornGatling: 0.012, kernel: 0.03, eject: 0.04, pop: 0.04, launch: 0.06, boomlet: 0.06, rocketJump: 0.1, thud: 0.15,
  // 机甲：导弹齐射、咆哮、上下机、展翼
  missile: 0.05, roar: 0.5, mechUp: 0.3, mechDown: 0.3, wing: 0.16, mechBoot: 0.5, mechStep: 0.2, mechLand: 0.25, mechThud: 0.15, mechSlam: 0.1,
};

/**
 * 爆炸声合成（explode / boom 共用）。爆炸的听感是五层叠出来的，少一层就退化成一声「咚」：
 * ① 起爆「咔」——1 毫秒起音的宽带噪声，没有它只是闷响；
 * ② 冲击「咚」——快速下坠的低频正弦，胸口那一下；
 * ③ 火球「轰」——亮度迅速塌陷的低通噪声（几 kHz → 一百多 Hz），爆炸最标志性的部分；
 * ④ 碎屑噼啪——几粒随机时间的窄带噪声；
 * ⑤ 余震 + 回声——拖长的低频隆隆声，再加一层稍晚、更闷的回声。
 * 整体过一道软削波：低频带出泛音，小喇叭也能听出「轰」。每次随机微调音高，连续爆炸不会像复读机。
 */
function blast(a, v, p, o) {
  const k = o.k * (0.92 + Math.random() * 0.16), L = o.len, bus = a._drive(p, o.drive, o.out);
  a._noise(0.04 * L, 0.85 * v, 'highpass', 600 * k, 300, 0.7, 0, p, bus, 0.001);
  a._tone('sine', 170 * k, 36, 0.5 * L, 0.85 * v, 0, p, bus, 0.002);
  a._tone('triangle', 84 * k, 30, 0.36 * L, 0.4 * v, 0, p, bus, 0.002);
  a._noise(0.75 * L, 0.8 * v, 'lowpass', 5200 * k, 150, 0.8, 0.003, p, bus, 0.002);
  a._noise(0.4 * L, 0.7 * v, 'bandpass', 700 * k, 200, 0.7, 0.002, p, bus, 0.002);
  for (let i = 0; i < 4; i++) a._noise(0.03 + Math.random() * 0.04, (0.15 - i * 0.025) * v, 'bandpass', (2200 - i * 340) * k, 900, 2.5, (0.07 + i * 0.09 + Math.random() * 0.05) * L, p, bus, 0.002);
  a._noise(2.0 * L, 0.45 * v, 'lowpass', 480, 55, 1, 0.04, p, bus, 0.025);
  a._noise(0.9 * L, 0.3 * v, 'lowpass', 1000, 90, 1, (0.17 + Math.random() * 0.06) * L, p, bus, 0.03);
}

const SFX = {
  shot: (a, v, p, k) => { a._tone('sine', 520 * k, 170 * k, 0.13, 0.34 * v, 0, p); a._noise(0.09, 0.26 * v, 'bandpass', 1900, 900, 1, 0, p); },
  // 仙人掌针刺：高频「嗖」声 + 低频后坐
  needle: (a, v, p, k) => { a._tone('triangle', 2400 * k, 620 * k, 0.09, 0.3 * v, 0, p, undefined, 0.002); a._noise(0.04, 0.26 * v, 'highpass', 3600, 3600, 1, 0, p); a._tone('sine', 180 * k, 55, 0.1, 0.3 * v, 0, p); },
  // 仙人掌狙击（红色激光）：扳机「咔」→ 枪口爆裂 + 低频后坐「咚」（这两层过一道软削波，压成密实的一块）→
  // 激光「咻——」的下坠扫频：两支略微失谐的锯齿波叠出颤动，高八度的方波给一圈金属边，
  // 后面再接一段慢一拍的扫频把音高继续往下带；随后是一声稍远的回声、激光消散的嘶声和高频泛音的余辉。
  // 扫频不过软削波：低频后坐在削波器里会把扫频「吞」掉（实测第一版 95% 的能量都在 250Hz 以下）。
  // 连发模式和针雨仍用轻快的 needle
  snipe: (a, v, p, k) => {
    const bus = a._drive(p, 1.8, 0.4);
    a._noise(0.006, 0.4 * v, 'highpass', 5200, 5200, 1, 0, p, undefined, 0.001); // 扳机
    a._noise(0.035, 0.65 * v, 'highpass', 2200 * k, 700, 0.7, 0, p, bus, 0.001); // 枪口爆裂
    a._tone('sine', 165 * k, 40, 0.28, 0.42 * v, 0, p, bus, 0.003); // 低频后坐
    a._tone('sawtooth', 3600 * k, 260 * k, 0.32, 0.31 * v, 0, p, undefined, 0.002); // 激光下坠扫频
    a._tone('sawtooth', 3640 * k, 248 * k, 0.32, 0.22 * v, 0, p, undefined, 0.002); // 失谐的第二支：带一点颤动
    a._tone('square', 5400 * k, 420 * k, 0.18, 0.08 * v, 0, p, undefined, 0.002); // 高八度的金属边
    a._tone('sawtooth', 1700 * k, 140 * k, 0.5, 0.12 * v, 0.02, p, undefined, 0.004); // 慢一拍的第二段扫频：把音高继续往下带
    a._tone('sawtooth', 1100 * k, 150 * k, 0.45, 0.04 * v, 0.12, p); // 回声
    a._noise(1.1, 0.24 * v, 'bandpass', 5200 * k, 600, 2.2, 0.02, p); // 激光消散的嘶声
    a._tone('sine', 4186 * k, 4186 * k, 1.2, 0.025 * v, 0.06, p, undefined, 0.004); // 泛音余辉
    a._tone('sine', 6272 * k, 6272 * k, 0.8, 0.015 * v, 0.06, p, undefined, 0.004);
  },
  // 向日葵阳光弹：清脆的玻璃质「叮」声，起音极短、衰减快
  sun: (a, v, p, k) => { a._tone('sine', 2093 * k, 2637 * k, 0.075, 0.2 * v, 0, p, undefined, 0.002); a._tone('triangle', 4186 * k, 4186 * k, 0.05, 0.06 * v, 0.004, p, undefined, 0.002); a._noise(0.018, 0.07 * v, 'highpass', 7500, 7500, 1, 0, p); },
  // 豌豆：圆润的「啵」声
  pea: (a, v, p, k) => { a._tone('sine', 540 * k, 190 * k, 0.1, 0.34 * v, 0, p); a._tone('triangle', 270 * k, 120 * k, 0.07, 0.15 * v, 0, p); a._noise(0.05, 0.13 * v, 'bandpass', 1100, 700, 1.5, 0, p); },
  // 脉冲手枪：科幻感的「咻」——锯齿波快速下滑做主体，叠一层更高的正弦，起音带一点高频噪声
  pulse: (a, v, p, k) => { a._tone('sawtooth', 1500 * k, 380 * k, 0.09, 0.16 * v, 0, p, undefined, 0.002); a._tone('sine', 2600 * k, 900 * k, 0.07, 0.2 * v, 0, p, undefined, 0.002); a._noise(0.03, 0.1 * v, 'highpass', 5200, 5200, 1, 0, p); },
  // 脉冲双枪的枪声：采样还没解码好或解码失败时退回合成脉冲音
  blaster: (a, v, p, k) => SFX.pulse(a, v, p, k),
  // 喷气背包：喷流的嘶声 + 低频嗡鸣（每 0.11 秒叠一段，听感连续）
  jet: (a, v, p) => { a._noise(0.15, 0.22 * v, 'bandpass', 1100, 1700, 0.8, 0, p, undefined, 0.02); a._tone('sawtooth', 84, 104, 0.15, 0.07 * v, 0, p, undefined, 0.02); }, // 第 4 个参数是 _sfx 传来的音高，不能用来接总线；机甲的反推与践踏起跳也用它（1.2 倍），喷气声保持原来的音量
  // 玉米粒：短促的「啪」，转速越高音调越高（见 character.js 的预热）。
  // 主体是宽带的击发瞬态，音体压到 40 毫秒以内：满转速时每 60 毫秒一发，发与发之间要留出空隙，否则连射会糊成一片嗡鸣
  kernel: (a, v, p, k) => {
    a._noise(0.02, 0.5 * v, 'bandpass', 2000, 1500, 0.6, 0, p, undefined, 0.0008, 0.005);
    a._noise(0.03, 0.4 * v, 'bandpass', 1500 * k, 900, 1.2, 0, p);
    a._tone('sine', 620 * k, 260 * k, 0.04, 0.26 * v, 0, p);
    a._tone('triangle', 310 * k, 150 * k, 0.03, 0.12 * v, 0, p);
  },
  // 火箭跳起飞（与喷气背包的 jet 是两个声音）：点火「嘶」→ 蹬地「咚」→ 上升气流「呼」→ 喷流主体 → 尾嘶。推进持续 1 秒，喷流主体也跟着拖 1 秒
  rocketJump: (a, v, p) => {
    const bus = a._drive(p, 2.0, 0.3);
    a._noise(0.05, 0.35 * v, 'highpass', 2600, 5200, 0.8, 0, p, undefined, 0.001);
    a._tone('sine', 150, 42, 0.32, 0.7 * v, 0, p, bus, 0.003);
    a._tone('triangle', 76, 30, 0.22, 0.3 * v, 0, p, bus, 0.004);
    a._noise(0.55, 0.6 * v, 'bandpass', 420, 2400, 1.1, 0.01, p, undefined, 0.01, 0.3);
    a._noise(1.1, 0.55 * v, 'bandpass', 1200, 850, 0.9, 0.02, p, undefined, 0.02, 0.75);
    a._noise(1.0, 0.07 * v, 'highpass', 3800, 5200, 0.8, 0.03, p, undefined, 0.02, 0.7);
    a._noise(0.75, 0.5 * v, 'lowpass', 320, 140, 0.8, 0.01, p, bus, 0.01, 0.35); // 低频轰隆：喷流要有分量
  },
  // 火箭跳喷出的玉米粒：很轻的一声「噗」，每 0.05 秒一粒，叠起来是细碎的喷吐声（不能盖过起飞那一声）
  eject: (a, v, p) => {
    const k = 0.85 + Math.random() * 0.3, g = 0.6 + Math.random() * 0.6; // 音高和力度都随机，不然像节拍器
    a._noise(0.035, 0.8 * g * v, 'bandpass', 2400 * k, 1500, 1.2, 0, p, undefined, 0.001);
    a._tone('sine', 620 * k, 300 * k, 0.03, 0.14 * g * v, 0, p, undefined, 0.001);
  },
  // 玉米粒落地爆裂：爆米花式的「啪」——宽带的「咔」+ 壳体的一点共振 + 碎屑 + 砸地的低频。
  // 主体必须是噪声：正弦扫频听起来像激光「咻」，不像爆裂。每次的音高和力度都随机，连续爆裂不会像复读机
  pop: (a, v, p) => {
    const k = 0.75 + Math.random() * 0.6, g = 0.7 + Math.random() * 0.6;
    a._noise(0.04, 0.85 * g * v, 'bandpass', 1500 * k, 1100 * k, 0.45, 0, p, undefined, 0.001, 0.012);
    a._noise(0.03, 0.5 * g * v, 'bandpass', 3200 * k, 2200 * k, 1.2, 0.002, p, undefined, 0.001);
    a._tone('triangle', 780 * k, 420 * k, 0.02, 0.3 * g * v, 0, p, undefined, 0.001);
    a._tone('sine', 190, 85, 0.045, 0.14 * v, 0, p, undefined, 0.002);
  },
  // 玉米火箭炮出膛：炮口「咚」+ 喷气「呼」+ 炮弹飞远时的下坠哨音（12 发连发，每发随机微调音高）
  launch: (a, v, p, k = 1) => {
    const bus = a._drive(p, 2.0, 0.25);
    a._noise(0.025, 0.6 * v, 'highpass', 1800, 900, 0.8, 0, p, bus, 0.001);
    a._tone('sine', 190 * k, 60, 0.2, 0.8 * v, 0, p, bus, 0.002);
    a._noise(0.12, 0.7 * v, 'lowpass', 1200, 300, 0.8, 0, p, bus, 0.001);
    a._noise(0.6, 0.6 * v, 'bandpass', 2200, 700, 1.0, 0.01, p, undefined, 0.008, 0.2);
    a._tone('sine', 2400 * k, 1100 * k, 1.0, 0.025 * v, 0.05, p, undefined, 0.03);
    a._noise(0.9, 0.03 * v, 'bandpass', 2600, 1500, 6, 0.05, p, undefined, 0.03);
  },
  // 火箭跳落地：比普通落地沉得多的「咚」——两把加特林和一身装备砸在地上
  thud: (a, v, p, k, ext) => { // ext：外接的总线（机甲专用版本用，上限更高，见 mechThud）
    const bus = ext || a._drive(p, 1.8, 0.34);
    a._tone('sine', 120, 38, 0.3, 0.7 * v, 0, p, bus, 0.003);
    a._tone('triangle', 240, 90, 0.12, 0.4 * v, 0, p, bus, 0.002); // 泛音：没有低音的小喇叭也听得到
    a._noise(0.14, 0.8 * v, 'lowpass', 700, 180, 0.9, 0, p, bus, 0.002);
    a._noise(0.05, 0.5 * v, 'bandpass', 1900, 900, 1.2, 0.004, p, ext, 0.001); // 装备磕碰：只是「一点」
    a._noise(0.08, 0.35 * v, 'bandpass', 700, 400, 1.2, 0.012, p, ext, 0.002);
  },
  // 香橼激光：切割声。每 0.08 秒叠一段（时长 0.12 秒，听感连续）：
  // 高频锯齿「嗞——」做主体，方波泛音让它更刺，低频嗡鸣是激光器本身，
  // 5~6 kHz 带通噪声是被切开的东西在嘶嘶作响，再随机撒一撮 8 kHz 以上的火花噼啪
  // （内嵌的「激光扭曲」采样没解码出来时的兜底，见 laser()）
  laser: (a, v, p) => {
    const k = 0.94 + Math.random() * 0.12;
    a._tone('sawtooth', 1860 * k, 2260 * k, 0.12, 0.075 * v, 0, p, undefined, 0.006);
    a._tone('square', 3720 * k, 3500 * k, 0.1, 0.03 * v, 0, p, undefined, 0.006);
    a._tone('sawtooth', 310 * k, 332 * k, 0.12, 0.022 * v, 0, p, undefined, 0.01);
    a._noise(0.12, 0.24 * v, 'bandpass', 6400, 5000, 3, 0, p);
    a._noise(0.035, 0.2 * v, 'highpass', 9000, 9000, 1, 0.02 + Math.random() * 0.06, p);
  },
  // 弓弩：扳机「咔」→ 弓弦短促干涩的「嘣」→ 弓弦拍在止弦器上的第二声脆响 → 弩臂木质闷响 → 弩箭破空
  bow: (a, v, p, k) => {
    a._noise(0.007, 0.4 * v, 'highpass', 3800, 3800, 1, 0, p); // 扳机 / 牙发
    a._tone('triangle', 330 * k, 90 * k, 0.07, 0.3 * v, 0.003, p, undefined, 0.001); // 弓弦回弹
    a._tone('sawtooth', 620 * k, 170 * k, 0.05, 0.22 * v, 0.003, p, undefined, 0.001);
    a._noise(0.02, 0.5 * v, 'bandpass', 2300 * k, 1300, 2.2, 0.014, p); // 弓弦拍止弦器
    a._tone('sine', 1250 * k, 820 * k, 0.03, 0.16 * v, 0.014, p, undefined, 0.001);
    a._tone('sine', 190 * k, 80, 0.09, 0.14 * v, 0.006, p); // 弩臂与弩身的木质闷响
    a._noise(0.05, 0.26 * v, 'lowpass', 1100, 380, 1, 0.006, p);
    a._noise(0.14, 0.26 * v, 'bandpass', 3000 * k, 900, 1.4, 0.022, p); // 弩箭破空
  },
  // 船长手炮 / 舷炮：重炮。炮口瞬间的爆裂（宽带冲击 + 中低频的「咔」）→ 深沉绵长的轰鸣 →
  // 三段越来越闷、越来越远的滚雷式余音。重炮的「重」来自这条长尾巴和 60~120 Hz 的主体，而不是单纯加大音量
  cannon: (a, v, p, k = 1) => {
    const L = 1 / Math.sqrt(k), bus = a._drive(p, 2.4, 0.34);
    a._noise(0.03, 0.9 * v, 'highpass', 900 * k, 450, 0.7, 0, p, bus, 0.001);
    a._noise(0.2, 0.9 * v, 'bandpass', 1300 * k, 320, 0.7, 0, p, bus, 0.001);
    a._noise(0.55 * L, 2.2 * v, 'bandpass', 420 * k, 130, 0.8, 0, p, bus, 0.002);
    a._tone('triangle', 200 * k, 76, 0.6 * L, 0.9 * v, 0, p, bus, 0.004);
    a._tone('sine', 98 * k, 25, 1.0 * L, 0.45 * v, 0, p, bus, 0.006);
    a._tone('sine', 58 * k, 22, 0.7 * L, 0.15 * v, 0, p, bus, 0.008);
    a._noise(0.9 * L, 0.9 * v, 'lowpass', 1800 * k, 90, 0.8, 0.004, p, bus, 0.003);
    a._noise(1.4 * L, 0.45 * v, 'lowpass', 620, 70, 1, 0.09 * L, p, bus, 0.02);
    a._noise(1.6 * L, 0.35 * v, 'lowpass', 420, 55, 1, 0.28 * L, p, bus, 0.03);
    a._noise(1.8 * L, 0.25 * v, 'lowpass', 300, 45, 1, 0.55 * L, p, bus, 0.04);
  },
  // 火箭筒：出膛的「嘭」（宽带冲击 + 下坠的低频）→ 发动机轰鸣（带通噪声由低到高，保持 0.45 秒后一路衰减到 1.5 秒，
  // 夹着几粒噼啪）+ 低频隆隆 → 渐远的呼啸尾音。火箭出膛后要在天上飞一秒多，轰鸣和尾音都跟着拉长；
  // 整体过一道软削波，瞬态压成密实的一块，连续发射不会散成一片嘶声
  rocket: (a, v, p, k) => {
    const bus = a._drive(p, 1.6, 0.55);
    a._noise(0.05, 0.8 * v, 'highpass', 1000 * k, 380, 0.7, 0, p, bus, 0.001);
    a._tone('sine', 150 * k, 42, 0.36, 0.8 * v, 0, p, bus, 0.003);
    a._noise(1.5, 1.0 * v, 'bandpass', 420 * k, 1900, 1.1, 0.012, p, bus, 0.02, 0.45, 0.05);
    a._noise(1.3, 0.7 * v, 'lowpass', 260, 90, 0.8, 0.01, p, bus, 0.02, 0.35, 0.05);
    for (let i = 0; i < 5; i++) a._noise(0.03 + Math.random() * 0.04, (0.22 - i * 0.03) * v, 'bandpass', (2400 - i * 260) * k, 1000, 2.2, 0.06 + i * 0.085 + Math.random() * 0.05, p, bus, 0.002);
    a._noise(1.5, 0.12 * v, 'highpass', 2600, 5600, 1, 0.06, p, bus, 0.04, 0.3, 0.04);
  },
  // 射钉枪：气动的「噗嗒」+ 一点排气嘶声
  fuse: (a, v, p) => {
    a._noise(0.7, 0.15 * v, 'highpass', 3600, 6200, 1, 0, p);
    for (let i = 0; i < 5; i++) a._noise(0.03, 0.16 * v, 'bandpass', 5200 + i * 300, 4200, 3, 0.08 + i * 0.13, p);
    a._tone('sine', 150, 90, 0.25, 0.2 * v, 0, p);
  },
  drone: (a, v, p, k) => {
    a._tone('square', 1250 * k, 640 * k, 0.06, 0.11 * v, 0, p);
    a._noise(0.04, 0.2 * v, 'bandpass', 3400, 2000, 2, 0, p);
    a._tone('sine', 320 * k, 180 * k, 0.05, 0.12 * v, 0, p);
  },
  // 整体抬高约 4.5 dB：和别的枪声摆在一起时原来偏小
  nail: (a, v, p, k) => {
    const V = v * 1.7;
    a._noise(0.05, 0.55 * V, 'lowpass', 1900 * k, 600, 1, 0, p);
    a._tone('triangle', 240 * k, 110, 0.06, 0.22 * V, 0, p);
    a._tone('sine', 140 * k, 62, 0.08, 0.15 * V, 0, p);
    a._noise(0.045, 0.22 * V, 'bandpass', 1400, 700, 1.5, 0.01, p);
  },
  // 橄榄球出手：抡臂的破空 + 手掌拍击的闷响。整体抬高约 5.5 dB，并补一层低频「嘭」，让出手更有分量
  pass: (a, v, p, k) => {
    const V = v * 1.9;
    a._noise(0.16, 0.42 * V, 'bandpass', 800, 2600, 1.2, 0, p);
    a._noise(0.03, 0.22 * V, 'highpass', 3200, 3200, 1, 0.06, p);
    a._tone('sine', 210 * k, 95, 0.07, 0.16 * V, 0.02, p);
    a._tone('triangle', 150 * k, 70, 0.09, 0.2 * V, 0.01, p);
  },
  // 钻头：持续的低频嗡鸣 + 泥土翻动
  drill: (a, v, p) => {
    a._tone('sawtooth', 150, 168, 0.12, 0.2 * v, 0, p, undefined, 0.01);
    a._tone('square', 300, 336, 0.12, 0.06 * v, 0, p, undefined, 0.01);
    a._noise(0.12, 0.3 * v, 'bandpass', 1000, 1500, 1.5, 0, p);
  },
  burrow: (a, v, p) => { a._tone('sine', 140, 45, 0.45, 0.4 * v, 0, p); a._noise(0.5, 0.3 * v, 'lowpass', 700, 150, 1, 0, p); },
  turret: (a, v, p) => { a._noise(0.05, 0.44 * v, 'bandpass', 2800, 1500, 2, 0, p); a._tone('square', 420, 700, 0.07, 0.14 * v, 0.02, p); a._tone('sine', 140, 70, 0.06, 0.2 * v, 0, p); },
  // 屏障破裂：玻璃质的高频碎裂 + 几个下坠的泛音
  shieldbreak: (a, v, p) => {
    a._noise(0.26, 0.55 * v, 'highpass', 2800, 6500, 1, 0, p);
    [2093, 2637, 3136, 4186].forEach((f, i) => a._tone('sine', f, f * 0.94, 0.2, 0.13 * v, i * 0.03, p, undefined, 0.002));
    a._tone('sine', 160, 60, 0.2, 0.2 * v, 0, p);
  },
  // 老兵「震荡光球」出膛：只放用户给的「科幻快速嗖嗖声」采样（见 SAMPLE.orb）——原来的合成「咻」已去掉，这里不再有退路
  // 能量泡坍缩（采样没解码出来时的退路）：1.5 秒往里收的「嘶——」——音量一路涨上去、频率一路往上滑，末尾戛然而止（接扩张的那一声）
  orbCollapse: (a, v, p) => {
    const ctx = a.ctx, t = ctx.currentTime, dur = 1.5; // 时长与 orb.js 的 ORB.collapse 一致
    // 音量包络：前四成只有很轻的一点底噪，之后一路涨到顶，最后 20 毫秒收掉
    const env = (g, peak) => { g.gain.setValueAtTime(0.0001, t); g.gain.exponentialRampToValueAtTime(peak * 0.06, t + dur * 0.4); g.gain.exponentialRampToValueAtTime(peak, t + dur * 0.985); g.gain.linearRampToValueAtTime(0.0001, t + dur + 0.02); };
    const osc = (type, f0, f1, peak) => {
      const o = ctx.createOscillator(), g = ctx.createGain();
      o.type = type; o.frequency.setValueAtTime(f0, t); o.frequency.exponentialRampToValueAtTime(f1, t + dur);
      env(g, peak * v); o.connect(g); a._out(g, p); o.start(t); o.stop(t + dur + 0.04);
      a.voices++; o.onended = () => { a.voices--; };
    };
    osc('sine', 70, 620, 0.34); osc('triangle', 210, 1860, 0.08);
    const s = ctx.createBufferSource(), f = ctx.createBiquadFilter(), g = ctx.createGain();
    s.buffer = a.noiseBuf; s.loop = true; f.type = 'bandpass'; f.Q.value = 2.4;
    f.frequency.setValueAtTime(280, t); f.frequency.exponentialRampToValueAtTime(5200, t + dur);
    env(g, 0.34 * v); s.connect(f); f.connect(g); a._out(g, p); s.start(t, Math.random() * 0.6); s.stop(t + dur + 0.04);
    a.voices++; s.onended = () => { a.voices--; };
  },
  // 能量泡扩张（采样没解码出来时的退路）：半秒的「呜——」——带通噪声从低扫到高、正弦从 90 滑到 420（时长与 orb.js 的 ORB.grow 一致），
  // 之后是一串「咔嚓」——泡面一格一格碎裂的细响
  orbGrow: (a, v, p) => {
    a._noise(0.5, 0.5 * v, 'bandpass', 260, 3200, 1.4, 0, p, undefined, 0.04, 0.12);
    a._tone('sine', 90, 420, 0.46, 0.42 * v, 0, p, undefined, 0.03);
    a._tone('triangle', 180, 840, 0.44, 0.14 * v, 0.02, p, undefined, 0.03);
    a._noise(0.3, 0.12 * v, 'highpass', 5200, 8000, 1, 0.22, p, undefined, 0.06);
    for (let i = 0; i < 9; i++) { // 0.1 秒起每 0.07 秒一声，音量不大，频率高低错落
      const f = 2300 + Math.random() * 2600;
      a._noise(0.035, 0.13 * v, 'bandpass', f, f * 0.8, 6, 0.1 + i * 0.07 + Math.random() * 0.03, p, undefined, 0.002);
    }
  },
  // 能量泡消散：低频的「咚」+ 玻璃碎裂似的一串高频泛音
  orbPop: (a, v, p) => {
    a._tone('sine', 150, 42, 0.3, 0.75 * v, 0, p, undefined, 0.002);
    a._noise(0.18, 0.55 * v, 'lowpass', 1400, 240, 0.9, 0, p, undefined, 0.002);
    [1568, 2093, 2637, 3136].forEach((f, i) => a._tone('sine', f, f * 0.92, 0.22, 0.1 * v, i * 0.025, p, undefined, 0.002));
  },
  // 豌豆落地爆裂：湿润的「啪叽」
  splat: (a, v, p) => { const k = 0.9 + Math.random() * 0.2; a._tone('sine', 310 * k, 110, 0.1, 0.26 * v, 0, p); a._noise(0.09, 0.22 * v, 'lowpass', 1300, 400, 1, 0, p); },
  bounce: (a, v, p) => { a._tone('sine', 260, 780, 0.17, 0.22 * v, 0, p); a._noise(0.08, 0.1 * v, 'bandpass', 1500, 2600, 1.5, 0, p); },
  swing: (a, v, p) => { a._noise(0.17, 0.24 * v, 'bandpass', 500, 1700, 1.5, 0, p); },
  slam: (a, v, p, k, ext) => { a._tone('sine', 130, 40, 0.4, 0.6 * v, 0, p, ext); a._noise(0.3, 0.45 * v, 'lowpass', 900, 150, 1, 0, p, ext); }, // ext：外接的总线（机甲专用版本用，见 mechSlam）；第 4 个参数是 _sfx 传来的音高
  explode: (a, v, p) => blast(a, v, p, { k: 1, len: 1, drive: 2.4, out: 0.4 }),
  // 樱桃炸弹：同一套爆炸合成，体量更大、更沉、尾巴更长
  boom: (a, v, p) => blast(a, v, p, { k: 0.86, len: 1.4, drive: 2.6, out: 0.46 }),
  // 玉米火箭炮的小口径爆炸：采样没解码出来时的合成版本（比 explode 快、短、亮）
  boomlet: (a, v, p) => blast(a, v, p, { k: 1.3, len: 0.6, drive: 2.2, out: 0.36 }),
  // 击中：像一头撞在衣服上——闷、软、没有金属感。中低频带通噪声做「噗」的主体，低频正弦给一点体重，
  // 再叠一层很轻的布料沙沙；每次命中随机微调音高，避免连射时像机器一样重复
  hit: (a, v, p) => {
    const k = 0.9 + Math.random() * 0.2;
    a._noise(0.12, 0.9 * v, 'bandpass', 820 * k, 400, 0.7, 0, p);
    a._noise(0.055, 0.16 * v, 'bandpass', 2200 * k, 1300, 0.8, 0.004, p);
    a._tone('sine', 130 * k, 62, 0.08, 0.12 * v, 0, p, undefined, 0.008);
  },
  // 爆头：先「咔」一声脆裂（高频瞬态 + 低频顿挫），再叠一个比击杀更高、更短的小铃音，和闷响的击中拉开区别
  head: (a, v) => {
    a._noise(0.03, 0.26 * v, 'bandpass', 5200, 3000, 1.2);
    a._tone('triangle', 420, 150, 0.05, 0.2 * v, 0, 0, undefined, 0.002);
    a._tone('sine', 3136, 3136, 0.16, 0.15 * v, 0.012, 0, undefined, 0.002);
    a._tone('sine', 4699, 4699, 0.11, 0.07 * v, 0.012, 0, undefined, 0.002);
  },
  // 击杀：清脆的一声「叮」。小铃铛的泛音结构（基频 + 2 倍 + 3 倍 + 非谐 2.76 倍），1.5 毫秒起音，
  // 高次泛音衰减更快所以听着脆；整体比普通命中反馈亮一档、响一档
  kill: (a, v) => {
    const f = 2093;
    a._tone('sine', f, f, 0.4, 0.34 * v, 0, 0, undefined, 0.0015);
    a._tone('sine', f * 2, f * 2, 0.24, 0.24 * v, 0, 0, undefined, 0.0015);
    a._tone('sine', f * 3.01, f * 3.01, 0.13, 0.12 * v, 0, 0, undefined, 0.0015);
    a._tone('sine', f * 2.76, f * 2.76, 0.1, 0.11 * v, 0, 0, undefined, 0.0015);
    a._noise(0.014, 0.22 * v, 'highpass', 9000, 9000, 1, 0);
  },
  // 助攻：两声柔和的木质「笃笃」，上行五度，音量克制——击杀是清脆的铃音，助攻只作轻量回应，不抢戏
  assist: (a, v) => {
    const note = (f, w, g) => {
      a._tone('triangle', f, f * 0.985, 0.12, 0.15 * g * v, w, 0, undefined, 0.005);
      a._tone('sine', f * 2, f * 2, 0.06, 0.045 * g * v, w, 0, undefined, 0.005);
    };
    note(494, 0, 1); note(740, 0.09, 0.9);
    a._noise(0.018, 0.04 * v, 'highpass', 5200, 5200, 1, 0);
  },
  hurt: (a, v, p) => { a._noise(0.12, 0.3 * v, 'lowpass', 420, 200, 1, 0, p); a._tone('sine', 160, 80, 0.13, 0.28 * v, 0, p); },
  heal: (a, v, p) => { [523, 659, 784].forEach((f, i) => a._tone('sine', f, f, 0.16, 0.13 * v, i * 0.06, p)); },
  pickup: (a, v) => { a._tone('sine', 880, 880, 0.08, 0.2 * v); a._tone('sine', 1175, 1175, 0.14, 0.2 * v, 0.07); },
  dash: (a, v, p) => { a._noise(0.26, 0.3 * v, 'bandpass', 500, 2600, 1.2, 0, p); },
  ability: (a, v, p) => { a._tone('sine', 420, 920, 0.18, 0.2 * v, 0, p); },
  // ---- 八个职业的大招各有一套自己的音效（原先七个共用同一声 ult，听不出是谁放的）----
  // 豌豆风暴：旋风呼啸着卷起来 + 四个上行的圆润「啵」声
  ult_storm: (a, v, p) => {
    a._noise(1.1, 0.5 * v, 'bandpass', 320, 1500, 1.4, 0, p, undefined, 0.25, 0.5, 0.05);
    a._noise(0.9, 0.28 * v, 'bandpass', 1500, 520, 2, 0.25, p, undefined, 0.2, 0.3);
    a._tone('sine', 110, 220, 0.5, 0.3 * v, 0, p, undefined, 0.05);
    [392, 494, 587, 784].forEach((f, i) => a._tone('triangle', f, f * 1.03, 0.26, 0.16 * v, 0.08 + i * 0.07, p));
  },
  // 针雨：上膛的「咔」+ 一串越来越密、越来越高的针刺破空声
  ult_rain: (a, v, p) => {
    a._noise(0.03, 0.5 * v, 'highpass', 3000, 3000, 1, 0, p);
    a._tone('square', 220, 440, 0.09, 0.16 * v, 0, p);
    for (let i = 0; i < 9; i++) a._tone('triangle', 2400 + i * 130, 900, 0.05, 0.2 * v, 0.1 + i * 0.045, p, undefined, 0.002);
    a._noise(0.5, 0.2 * v, 'bandpass', 5000, 7500, 2, 0.1, p, undefined, 0.2);
  },
  // 艳阳护佑：温暖的大三和弦铺开 + 顶上清亮的铃音
  ult_sun: (a, v, p) => {
    [523, 659, 784, 1047].forEach((f, i) => a._tone('sine', f, f, 0.9, 0.16 * v, i * 0.04, p, undefined, 0.08));
    a._tone('triangle', 2093, 2093, 0.5, 0.1 * v, 0.1, p, undefined, 0.01);
    a._noise(0.6, 0.12 * v, 'highpass', 5000, 9000, 1, 0, p, undefined, 0.2);
    a._tone('sine', 196, 262, 0.6, 0.22 * v, 0, p, undefined, 0.06);
  },
  // 巨型柑橘炮弹：炮口「咚」的一声闷响（过软削波）+ 炮弹升空的哨音
  ult_citron: (a, v, p) => {
    const bus = a._drive(p, 1.8, 0.5);
    a._noise(0.05, 0.7 * v, 'highpass', 800, 350, 0.7, 0, p, bus, 0.001);
    a._tone('sine', 190, 48, 0.5, 0.8 * v, 0, p, bus, 0.003);
    a._noise(0.4, 0.6 * v, 'lowpass', 2400, 200, 0.8, 0.005, p, bus, 0.003);
    a._tone('sine', 520, 1250, 0.9, 0.1 * v, 0.08, p, undefined, 0.1);
    a._tone('triangle', 784, 1568, 0.35, 0.12 * v, 0, p, undefined, 0.01);
  },
  // 火力全开：冲锋号式的上行扫频 + 军鼓滚奏 + 铜管齐奏
  ult_overtime: (a, v, p) => {
    a._tone('sawtooth', 260, 780, 0.45, 0.14 * v, 0, p, undefined, 0.05);
    a._tone('square', 130, 390, 0.45, 0.08 * v, 0, p, undefined, 0.05);
    for (let i = 0; i < 8; i++) a._noise(0.035, (0.16 + i * 0.02) * v, 'bandpass', 1800, 1200, 1.5, i * 0.05, p);
    [392, 523, 659].forEach((f) => a._tone('sawtooth', f, f, 0.32, 0.1 * v, 0.42, p, undefined, 0.01));
    a._noise(0.012, 0.4 * v, 'highpass', 3000, 3000, 1, 0.42, p);
  },
  // 舷炮齐射：四门炮接连开火（错开约 0.085 秒，音高逐门升高）+ 一条共用的长尾轰鸣
  ult_broadside: (a, v, p) => {
    const bus = a._drive(p, 2.2, 0.4);
    for (let i = 0; i < 4; i++) {
      const w = i * 0.085 + Math.random() * 0.02, k = 0.7 + i * 0.06;
      a._noise(0.03, 0.8 * v, 'highpass', 900 * k, 450, 0.7, w, p, bus, 0.001);
      a._noise(0.2, 0.8 * v, 'bandpass', 1300 * k, 320, 0.7, w, p, bus, 0.001);
      a._tone('triangle', 200 * k, 76, 0.5, 0.8 * v, w, p, bus, 0.004);
    }
    a._tone('sine', 98, 25, 1.3, 0.5 * v, 0, p, bus, 0.006);
    a._noise(1.6, 0.6 * v, 'lowpass', 1500, 80, 0.8, 0.01, p, bus, 0.004);
    a._noise(1.8, 0.3 * v, 'lowpass', 420, 55, 1, 0.35, p, bus, 0.03);
  },
  // 定点炮击：标点时两声短促的「嘀嘀」——坐标已锁定
  barrage_mark: (a, v, p) => { a._tone('square', 1320, 1320, 0.05, 0.09 * v, 0, p, undefined, 0.002); a._tone('square', 1760, 1760, 0.07, 0.09 * v, 0.08, p, undefined, 0.002); },
  // 定点炮击：炮弹下落的呼啸——1 秒内由高到低滑落、越来越响，落地时正好到最低点
  barrage_whistle: (a, v, p) => { a._tone('sine', 1900, 460, 1.0, 0.12 * v, 0, p, undefined, 0.5); a._noise(1.0, 0.15 * v, 'bandpass', 3200, 700, 4, 0, p, undefined, 0.5); },
  // 定向爆破：按下起爆器的「咔」+ 三声越来越急的蜂鸣
  ult_blast: (a, v, p) => {
    a._noise(0.012, 0.5 * v, 'bandpass', 2600, 1800, 2, 0, p, undefined, 0.001);
    a._tone('sine', 160, 70, 0.12, 0.3 * v, 0, p);
    a._tone('square', 880, 880, 0.045, 0.12 * v, 0.05, p);
    a._tone('square', 988, 988, 0.045, 0.12 * v, 0.13, p);
    a._tone('square', 1319, 1319, 0.07, 0.14 * v, 0.21, p);
  },
  // 达阵时刻：球场汽笛三连音 + 看台上的欢呼
  ult_touchdown: (a, v, p) => {
    const horn = (f, w) => { a._tone('sawtooth', f, f, 0.7, 0.13 * v, w, p, undefined, 0.03); a._tone('square', f * 1.005, f * 1.005, 0.7, 0.05 * v, w, p, undefined, 0.03); };
    horn(233, 0); horn(311, 0.16); horn(349, 0.32);
    a._noise(1.3, 0.3 * v, 'bandpass', 700, 1100, 0.8, 0.05, p, undefined, 0.2, 0.6, 0.1);
    a._tone('sine', 2700, 2900, 0.3, 0.05 * v, 0, p, undefined, 0.02);
  },
  // 持续型技能结束：两个下行音，音量克制——只是告诉玩家「效果没了」，不抢戏
  end: (a, v, p) => { a._tone('sine', 660, 440, 0.2, 0.12 * v, 0, p, undefined, 0.01); a._tone('triangle', 330, 220, 0.22, 0.08 * v, 0.03, p, undefined, 0.01); },
  // 没有火球的爆破（定向爆破的每一处）：短促的闷响，八九处接连响起也不至于糊成一片
  thump: (a, v, p) => {
    const bus = a._drive(p, 2, 0.34);
    a._noise(0.03, 0.8 * v, 'highpass', 700, 350, 0.7, 0, p, bus, 0.001);
    a._tone('sine', 160, 42, 0.3, 0.8 * v, 0, p, bus, 0.002);
    a._noise(0.3, 0.7 * v, 'lowpass', 3000, 160, 0.8, 0.003, p, bus, 0.002);
    a._noise(0.5, 0.3 * v, 'lowpass', 500, 70, 1, 0.03, p, bus, 0.02);
  },
  // 无人机 / 洋葱飞行器消失：一声泄气的「噗」
  poof: (a, v, p, k = 1) => { a._tone('sine', 520 * k, 150 * k, 0.2, 0.2 * v, 0, p); a._noise(0.22, 0.2 * v, 'bandpass', 1300 * k, 450, 1.2, 0, p); },
  // 电击：一声短促的「滋啦」——高频噪声的碎裂 + 一个快速下滑的方波；k 是音高，连发电击不至于一个调
  zap: (a, v, p, k = 1) => {
    a._noise(0.1, 0.5 * v, 'highpass', 2400 * k, 5200, 1.2, 0, p, undefined, 0.001);
    a._tone('square', 1900 * k, 380 * k, 0.07, 0.14 * v, 0, p, undefined, 0.001);
    a._tone('sawtooth', 3200 * k, 800 * k, 0.05, 0.08 * v, 0.02, p);
  },
  // 小鬼的「坍缩奇点」出手：沿用原先共用的那声大招提示音（各职业的大招现在各有一套音效，见上）
  ult_void: (a, v, p) => { a._tone('sawtooth', 180, 760, 0.5, 0.16 * v, 0, p); [523, 659, 784, 1047].forEach((f, i) => a._tone('triangle', f, f, 0.3, 0.12 * v, 0.1 + i * 0.05, p)); },
  // 小鬼终极技能「坍缩奇点」：空间塌陷的吸聚声——低频隆隆声里夹着一条越升越高的啸叫（0.6 秒），收尾正好接上湮灭的爆炸
  void: (a, v, p) => {
    a._tone('sine', 46, 150, 0.62, 0.42 * v, 0, p, undefined, 0.25);
    a._tone('sawtooth', 90, 720, 0.6, 0.09 * v, 0, p, undefined, 0.3);
    a._tone('sine', 300, 2400, 0.58, 0.06 * v, 0.02, p, undefined, 0.35);
    a._noise(0.62, 0.28 * v, 'bandpass', 180, 3200, 2.2, 0, p, undefined, 0.3);
  },
  shield: (a, v, p) => { a._tone('sine', 320, 200, 0.22, 0.3 * v, 0, p); a._noise(0.12, 0.2 * v, 'lowpass', 700, 300, 1, 0, p); },
  mine: (a, v, p) => { a._tone('square', 900, 900, 0.05, 0.12 * v, 0, p); a._tone('square', 1200, 1200, 0.05, 0.12 * v, 0.08, p); },
  flash: (a, v, p) => { a._noise(0.3, 0.3 * v, 'highpass', 2000, 6000, 1, 0, p); a._tone('sine', 1800, 2600, 0.25, 0.14 * v, 0, p); },
  jump: (a, v) => { a._tone('sine', 300, 460, 0.08, 0.07 * v); },
  land: (a, v, p) => { a._noise(0.08, 0.16 * v, 'lowpass', 320, 160, 1, 0, p); },
  step: (a, v) => { a._noise(0.04, 0.07 * v, 'lowpass', 520, 300, 1); },
  // 踩水：一声闷的「噗」+ 一片散开的水花声（k 为音高，走动时的小水花调高一些）
  splash: (a, v, p, k) => {
    a._tone('sine', 240 * k, 90, 0.1, 0.14 * v, 0, p);
    a._noise(0.2, 0.2 * v, 'bandpass', 1500 * k, 500, 0.8, 0, p);
    a._noise(0.28, 0.1 * v, 'highpass', 2600, 4200, 0.7, 0.03, p);
  },
  // 换弹分三声，跟着换弹进度响（见 character.js 的 weapon()）：卸弹匣 → 推入新弹匣 → 上膛，
  // 原来只是两下挤在 0.2 秒内的「咔」，而换弹要 1.7~2.5 秒，声音和进度对不上。
  // ① 卸弹匣：卡榫弹开的「咔」+ 弹匣滑出的短促摩擦，按下 R 的瞬间响
  reload: (a, v, p, k = 1) => {
    const j = k * (0.96 + Math.random() * 0.08);
    a._noise(0.016, 0.42 * v, 'bandpass', 3400 * j, 2600 * j, 2.2, 0, p, undefined, 0.001);
    a._tone('triangle', 620 * j, 260 * j, 0.03, 0.17 * v, 0, p, undefined, 0.001);
    a._noise(0.09, 0.3 * v, 'bandpass', 1500 * j, 700 * j, 1.4, 0.03, p, undefined, 0.01);
  },
  // ② 推入新弹匣：一段由低到高的金属摩擦「嚓」，紧跟着卡到位的「嗒」——三声里最实的一下
  magin: (a, v, p, k = 1) => {
    const j = k * (0.96 + Math.random() * 0.08);
    a._noise(0.13, 0.36 * v, 'bandpass', 1300 * j, 3600 * j, 1.3, 0, p, undefined, 0.03);
    a._noise(0.028, 0.46 * v, 'bandpass', 2100 * j, 1300 * j, 1.6, 0.14, p, undefined, 0.001);
    a._tone('sine', 230 * j, 95, 0.07, 0.16 * v, 0.14, p, undefined, 0.001);
  },
  // ③ 上膛：拉栓的「嚓咔」+ 松手回弹的「嗒」，在换弹快结束、弹匣补满的那一刻响
  rack: (a, v, p, k = 1) => {
    const j = k * (0.96 + Math.random() * 0.08);
    a._noise(0.05, 0.42 * v, 'bandpass', 2200 * j, 4200 * j, 1.5, 0, p, undefined, 0.004);
    a._noise(0.014, 0.4 * v, 'bandpass', 3000 * j, 2400 * j, 2.4, 0.045, p, undefined, 0.001);
    a._noise(0.03, 0.48 * v, 'bandpass', 3600 * j, 1800 * j, 1.6, 0.12, p, undefined, 0.001);
    a._tone('triangle', 540 * j, 200 * j, 0.04, 0.16 * v, 0.12, p, undefined, 0.001);
    a._tone('sine', 180, 85, 0.05, 0.1 * v, 0.12, p, undefined, 0.001);
  },
  // 仙人掌切换开火模式：拨杆的「咔哒」，比换弹的动静轻
  switch: (a, v, p) => {
    a._noise(0.014, 0.3 * v, 'bandpass', 4400, 3600, 2.4, 0, p, undefined, 0.001);
    a._tone('triangle', 880, 600, 0.03, 0.1 * v, 0, p, undefined, 0.001);
    a._noise(0.028, 0.42 * v, 'bandpass', 3000, 1700, 1.8, 0.07, p, undefined, 0.001);
    a._tone('sine', 300, 150, 0.05, 0.16 * v, 0.07, p, undefined, 0.001);
  },
  empty: (a, v) => { a._noise(0.02, 0.14 * v, 'highpass', 4000, 4000, 1); },
  ui: (a, v) => { a._tone('sine', 720, 720, 0.05, 0.16 * v); },
  announce: (a, v) => { [784, 988, 1175].forEach((f, i) => a._tone('triangle', f, f, 0.3, 0.16 * v, i * 0.11)); },
  wave: (a, v) => { a._tone('sawtooth', 110, 90, 0.7, 0.2 * v); a._tone('sawtooth', 165, 130, 0.7, 0.14 * v, 0.05); },
  win: (a, v) => { [523, 659, 784, 1047, 1319].forEach((f, i) => a._tone('triangle', f, f, 0.35, 0.18 * v, i * 0.13)); },
  lose: (a, v) => { [523, 466, 392, 311].forEach((f, i) => a._tone('triangle', f, f, 0.4, 0.18 * v, i * 0.18)); },
  boss: (a, v, p) => { a._tone('sawtooth', 70, 48, 0.9, 0.3 * v, 0, p); a._noise(0.7, 0.25 * v, 'lowpass', 400, 120, 1, 0, p); },
  throw: (a, v, p) => { a._noise(0.2, 0.2 * v, 'bandpass', 400, 1200, 1, 0, p); },
  impact: (a, v, p) => { a._noise(0.045, 0.16 * v, 'bandpass', 2800, 1800, 2, 0, p); },
  ready: (a, v) => { [784, 1047, 1319].forEach((f, i) => a._tone('triangle', f, f, 0.22, 0.14 * v, i * 0.07)); },
  death: (a, v, p) => { a._tone('sawtooth', 300, 60, 0.35, 0.16 * v, 0, p); a._noise(0.3, 0.2 * v, 'lowpass', 1200, 200, 1, 0, p); },
  // 机械哥斯拉：导弹出膛、咆哮、上下机。合成音都过机甲总线（mechBus），音量见 MECH_VOL；展翼的兜底喷气声例外（见 wing）
  missile: (a, v, p) => { const bus = mechBus(a, p); a._noise(0.05, 0.3 * v, 'highpass', 1800, 900, 0.8, 0, p, bus, 0.002); a._noise(0.32, 0.24 * v, 'bandpass', 700, 2600, 1.2, 0.02, p, bus, 0.01); a._tone('sawtooth', 220, 90, 0.18, 0.1 * v, 0, p, bus, 0.004); },
  roar: (a, v, p) => { const bus = a._drive(p, 2.6, 0.32); a._tone('sawtooth', 150, 62, 0.9, 0.3 * v, 0, p, bus, 0.03); a._tone('square', 76, 44, 0.9, 0.18 * v, 0.02, p, bus, 0.04); a._noise(0.85, 0.26 * v, 'bandpass', 900, 260, 0.8, 0, p, bus, 0.05); },
  mechUp: (a, v, p) => { const bus = mechBus(a, p); a._noise(0.3, 0.24 * v, 'bandpass', 2400, 500, 0.9, 0, p, bus, 0.01); a._tone('sawtooth', 70, 140, 0.34, 0.18 * v, 0.05, p, bus, 0.02); a._tone('square', 420, 840, 0.2, 0.08 * v, 0.2, p, bus, 0.01); },
  mechDown: (a, v, p) => { const bus = mechBus(a, p); a._tone('sawtooth', 300, 60, 0.36, 0.2 * v, 0, p, bus, 0.01); a._noise(0.3, 0.2 * v, 'bandpass', 1600, 400, 1, 0, p, bus, 0.01); },
  wing: (a, v, p) => { a._noise(0.2, 0.24 * v, 'bandpass', 500, 1500, 0.7, 0, p, undefined, 0.03); a._tone('sine', 90, 130, 0.18, 0.08 * v, 0, p, undefined, 0.03); }, // 尾喷采样没解码出来时的兜底：喷气声保持原来的音量，不过总线
  // 机甲专用版本（名字不能和采样 mechJet 撞）：入座与起跳的「咚」（与共用的 thud 同一套配方，整体过机甲总线）；践踏砸地（与 slam 同一套配方）
  mechThud: (a, v, p, k) => SFX.thud(a, v, p, k, mechBus(a, p)),
  mechSlam: (a, v, p) => SFX.slam(a, v, p, 1, mechBus(a, p)),
  // 采样还没解码好或解码失败时退回合成音（同样走机甲总线）
  mechBoot: (a, v, p) => SFX.mechUp(a, v * MECH_VOL.up, p),
  mechStep: (a, v, p) => SFX.thud(a, v * MECH_VOL.thud, p, 1.25, mechBus(a, p)),
  mechLand: (a, v, p) => SFX.slam(a, v * MECH_VOL.slam, p, 1, mechBus(a, p)),
};
