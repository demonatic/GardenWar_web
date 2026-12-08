// 联机层：开房间 / 加房间（客人只连房主，两台浏览器之间点对点直连）、操作指令复制、房主权威快照、事件广播与回放。
//
// 怎么连：页面是纯静态的，没有联机服务器。房主和客人借公共 MQTT 中转交换一次连接信息（信令，见 p2p.js），
//   之后游戏数据走浏览器之间的 WebRTC 直连通道——客人只连房主，客人之间不连；房主开着的那个网页就是房间。
// 怎么分工：
//   房主（开房间的那台浏览器）跑完整的模拟：所有电脑、伤害、生死、比分、重生都由它说了算，并把结果广播给客人。
//   客人只对自己的角色说了算：操作与位置在本机即时生效，同时把操作发给房主；
//   别的角色（电脑、房主、其他客人）按房主广播的指令在本地重跑一遍——动画、特效、弹道自然就出来了——
//   位置与血量再被房主的快照盖回去；伤害数字、击杀、重生、炮击这些以事件的形式由房主发来。
//   人数不够的位置由电脑补齐：客人加入时顶掉一个电脑，客人离开时由电脑接管。
import { CLASSES, TEAMS } from './classes.js';
import { Signal, PeerLink, dial, MAX_ROOM } from './p2p.js';

const SNAP_DT = 1 / 20; // 房主广播快照的间隔（秒）
const INTERP = 0.1; // 客人把别的角色画在房主时间轴的哪个时刻（比最新快照早这么多，约两个快照间隔）
const CMD_DT = 1 / 30; // 客人发操作给房主的最小间隔（秒）
// 连接质量（客人到房主）：延迟靠 ping / pong 量，丢包靠一条不重传的探测通道数
const PROBE_MS = 100; // 客人：每隔这么久往探测通道发一个带编号的小包
const PING_MS = 1000; // 客人：每隔这么久发一次 ping
const REPORT_MS = 1000; // 房主：每隔这么久把探测统计发给客人
const PROBE_GUARD = 500; // 房主：最新一个探测包到了这么久之后才算数（还在路上的不算丢）
const LOSS_WIN = 5000; // 客人：丢包率按最近这么多毫秒算
const RTT_N = 5; // 客人：延迟取最近这么多次 ping 的平均
/** 客人自己身上由房主拍板的状态计时：快照里带上，客人取较大值（都是「还剩多久」，取大不取小） */
const ST = ['stunT', 'slowT', 'burnT', 'blindT', 'shieldT', 'hasteT', 'powerT', 'rateT', 'infT', 'jumpT', 'linkT', 'launchT', 'rocketT'];
/** 快照里每个角色的状态位 */
const B = { alive: 1, grounded: 2, stun: 4, burrow: 8, mount: 16, barrel: 32, shield: 64, mech: 128 };
/** 指令里的开关位：前四个是长按型，后七个是一次性的（收到一次算一次） */
const E = { jump: 1, sprint: 2, fire: 4, ads: 8, reload: 16, ab0: 32, ab1: 64, ult: 128, mech: 256, join: 512, sw: 1024 };
/** 房间设置：模式 / 队伍人数 / 电脑难度。房主在房间里改，广播给客人（见 setRoom） */
export const ROOM_DEFAULT = { mode: 'tdm', teamSize: 5, difficulty: 'normal' };
const ROOM_MODES = ['tdm', 'conquest', 'garden'], ROOM_SIZES = [3, 5, 7], ROOM_DIFFS = ['easy', 'normal', 'hard'];
/** 房间设置：只认这三个值，别的回落成默认（客人收到的设置是房主发来的，同样要过这一遍） */
export function cleanRoom(cfg) {
  const c = cfg && typeof cfg === 'object' ? cfg : {};
  return {
    mode: ROOM_MODES.includes(c.mode) ? c.mode : ROOM_DEFAULT.mode,
    teamSize: ROOM_SIZES.includes(+c.teamSize) ? +c.teamSize : ROOM_DEFAULT.teamSize,
    difficulty: ROOM_DIFFS.includes(c.difficulty) ? c.difficulty : ROOM_DEFAULT.difficulty,
  };
}

/**
 * 滑动窗口丢包率（纯计算）。samples 是房主按时间顺序报来的 { at, n, g }：
 * at 客人收到的时间，n 房主收到的最大探测编号，g 房主累计收到的探测个数。
 * 窗口里应该收到 b.n - a.n 个、实际收到 b.g - a.g 个；窗口里的包太少（不到 minProbes 个）时返回 null。
 */
export function lossOf(samples, now, win = LOSS_WIN, minProbes = 10) {
  if (!Array.isArray(samples) || samples.length < 2) return null;
  const b = samples[samples.length - 1];
  let a = samples[0];
  for (const s of samples) { if (s.at > now - win) break; a = s; }
  const expect = b.n - a.n;
  if (expect < minProbes) return null;
  return Math.min(1, Math.max(0, (expect - (b.g - a.g)) / expect));
}

/**
 * 房主：数一个客人发来的探测包（带编号 n 和客人发包的时间 t，可能丢、可能乱序）。
 * feed 收一个包；settle 把统计结算到「已经尘埃落定」的位置：只算比最新收到的包早 guard 毫秒以上发出去的编号——
 * 它们已经等了这么久，只是晚到一会儿的可能性很小，不会被误算成丢包。
 */
export class ProbeCounter {
  constructor() { this.last = -1; this.lastT = 0; this.recent = []; this.sn = -1; this.sg = 0; }
  feed(n, t) {
    if (n > this.last) { this.last = n; this.lastT = t; }
    if (n <= this.sn) { this.sg++; return; } // 迟到：编号已经结算过了，补进累计个数
    if (!this.recent.some((e) => e.n === n)) this.recent.push({ n, t });
  }
  settle(guard) {
    const cut = this.lastT - guard;
    let k = 0, hi = this.sn;
    for (const e of this.recent) if (e.t <= cut) { k++; if (e.n > hi) hi = e.n; }
    if (hi <= this.sn) return;
    this.sn = hi; this.sg += k;
    this.recent = this.recent.filter((e) => e.t > cut);
  }
}

const NO_CD = [1e9, 1e9, 1e9, 0]; // 没带冷却信息时的占位：技能键按「不强制」处理
const r1 = (v) => Math.round(v * 10) / 10;
const r2 = (v) => Math.round(v * 100) / 100;
const r3 = (v) => Math.round(v * 1000) / 1000;
const levelBits = (c) => (c.jump ? E.jump : 0) | (c.sprint ? E.sprint : 0) | (c.fire ? E.fire : 0) | (c.ads ? E.ads : 0);
const edgeBits = (c) => (c.reload ? E.reload : 0) | (c.ab[0] ? E.ab0 : 0) | (c.ab[1] ? E.ab1 : 0) | (c.ult ? E.ult : 0) | (c.mech ? E.mech : 0);

/** 房间码用的字符：去掉容易看错的 0 / O / 1 / I */
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
const TOPIC = 'pvzgw3d/s1/'; // 信令主题：房间码接在后面
const MAX_MSG = 1024 * 1024; // 直连通道上一条消息最多这么多字符
const SNAP_HIGH = 64 * 1024; // 某个客人的缓冲堆了这么多字节：这一包快照先不发给它，等它消化
const JOIN_WAIT = 8000; // 客人：通道开了之后等房主回话的时间（毫秒）
const LINK_WAIT = 15000; // 房主：客人连上通道后多久没来「加入」就算掉线（毫秒）
const PENDING_MAX = 8; // 房主：同时最多几个连上通道但还没加入的客人
/** 职业编号清洗：只认游戏里有的、不是首领的职业，别的都当没选 */
const cleanCls = (s) => { const c = typeof s === 'string' && Object.prototype.hasOwnProperty.call(CLASSES, s) ? CLASSES[s] : null; return c && !c.boss ? c.id : ''; };
/** 随机一个 4 位房间码 */
const makeCode = () => { let s = ''; for (let i = 0; i < 4; i++) s += CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]; return s; };

/**
 * 昵称清洗：去掉会破坏界面的字符（尖括号、引号、& 与控制字符），再去掉首尾空格、截到 16 个字符。
 * 角色名会直接拼进击杀播报、计分板这些界面里，而联机时名字是别的玩家发来的，所以进界面之前统一在这里洗干净。
 */
export function cleanName(s) {
  return String(s || '').replace(/[<>&"'\u0000-\u001f\u007f]/g, '').trim().slice(0, 16);
}

export class Net {
  constructor(game, ui = {}) {
    this.game = game;
    this.ui = ui; // 界面回调：onChange() 房间成员变了；onError(msg)；onClosed(msg) 房间没了；onStart() 房主开了一局
    this.role = null; // null | 'host' | 'guest'
    this.state = 'off'; // 'off' | 'lobby' | 'match'
    this.id = 0; this.hostId = 0; this.code = '';
    this.name = ''; this.cls = '';
    this.room = cleanRoom(null); // 房间设置 { mode, teamSize, difficulty }：房主改，客人跟着变
    this.members = new Map(); // 编号 → { id, name, cls }
    this.sig = null; // 信令：房主全程开着等人来；客人只在握手时用
    this.link = null; // 客人：与房主的直连通道
    this.links = new Map(); // 房主：客人令牌 → { link, id, a, timer }
    this.linkOf = new Map(); // 房主：客人编号 → 上面那个条目
    this.nextId = 2; // 房主：下一个客人的编号（房主自己是 1）
    this.joinP = null; // 客人：正在等房主回「加入成功」
    this.guests = new Set(); // 房主：房间里除自己以外的成员编号
    this.events = []; // 房主：攒着要广播的事件
    this.buf = []; // 客人：最近的快照
    this.renderK = 0; this.latestK = 0; this.lastUlt = -1;
    this.snapAcc = 0; this.cmdAcc = 0; this.seq = 0;
    this.myLevel = null; this.myEdges = 0; this.myMark = null;
    this.snaps = 0; this.cmds = 0;
    this.hadMech = false; // 客人：房主上一次说自己的角色在不在机甲上
    this.myDead = false; // 客人：这一包快照里自己的角色刚倒下
    this.myCd = null; // 客人：按下技能键那一刻的冷却与充能
    this.wantCls = null; // 客人：阵亡后想换的职业（夹在下一条操作里发给房主）
    this.q = null; // 客人：到房主的连接质量 { seq, pingN, waiting, pingAt, rtts, rtt, samples, loss, freshAt }
    this.probeTimer = 0; this.pingTimer = 0; this.repTimer = 0; // 探测 / ping / 汇报的定时器
  }

  // ---------- 连接与房间 ----------
  /** 开房间（自己当房主）。room 是初始的房间设置（模式 / 队伍人数 / 电脑难度），之后由房主在房间里改 */
  async create(name, cls, room = null) {
    this.name = name; this.cls = cleanCls(cls); this.room = cleanRoom(room);
    const sig = await Signal.connect();
    this.sig = sig;
    try {
      sig.onmessage = (m) => this.onSignal(m);
      for (let i = 0; i < 8 && !this.code; i++) {
        const code = makeCode();
        await sig.watch(TOPIC + code);
        sig.publish({ t: 'who' }); // 这个房间码要是已经有人在用，对方会应一声
        if (await sig.waitFor((m) => m.t === 'here', 800)) sig.unwatch(); else this.code = code;
      }
      if (!this.code) throw new Error('没找到空闲的房间码，请再试一次');
    } catch (err) {
      this.closeSig();
      throw err;
    }
    this.role = 'host'; this.state = 'lobby'; this.id = 1; this.hostId = 1;
    this.members.set(1, { id: 1, name, cls: this.cls });
    this.startReports();
    if (this.ui.onChange) this.ui.onChange();
  }
  /** 加房间（房主是别人）：房间设置等房主广播过来 */
  async join(code, name, cls, gate = null) {
    code = String(code || '').trim().toUpperCase();
    if (code.length !== 4 || [...code].some((ch) => !CODE_CHARS.includes(ch))) throw new Error('房间码不对：请填 4 位字母或数字');
    this.name = name; this.cls = cleanCls(cls); this.room = cleanRoom(null);
    const sig = await Signal.connect();
    this.sig = sig;
    try {
      await sig.watch(TOPIC + code);
      const link = await dial(sig, { gate });
      sig.close(); this.sig = null; // 通道通了：信令用不着了
      this.link = link;
      link.onmessage = (text) => this.onMessage(text);
      link.onclose = () => { if (this.link === link) this.drop('与房主的连接已断开'); };
      const joined = new Promise((resolve, reject) => {
        this.joinP = (v) => { this.joinP = null; if (v instanceof Error) reject(v); else resolve(v); };
        setTimeout(() => { if (this.joinP) this.joinP(new Error('房主没有响应')); }, JOIN_WAIT);
      });
      this.send({ t: 'join', name, cls: this.cls });
      await joined;
    } catch (err) {
      this.drop(null);
      throw err;
    }
  }
  /** 离开房间 / 断开：清空联机状态，回到单机 */
  leave() {
    const all = this.takeLinks();
    const host = this.role === 'host' && this.state !== 'off';
    // 房主走之前先告诉客人，稍等一下再关通道，免得这句话还没发出去
    if (host) for (const l of all) l.send(JSON.stringify({ t: 'closed', from: this.id, msg: '房主已离开，房间已关闭' }));
    this.drop(null);
    if (host) setTimeout(() => { for (const l of all) l.close(); }, 400); else for (const l of all) l.close();
  }
  /** 取出并清空所有直连通道 */
  takeLinks() {
    const all = [...this.links.values()].map((e) => e.link);
    if (this.link) all.push(this.link);
    for (const e of this.links.values()) clearTimeout(e.timer);
    this.links.clear(); this.linkOf.clear(); this.link = null;
    return all;
  }
  closeLinks() { for (const l of this.takeLinks()) l.close(); }
  closeSig() { const s = this.sig; this.sig = null; if (s) s.close(); }
  /** 回到单机：关掉所有连接、清空联机状态。msg 非空时告诉界面「房间没了」 */
  drop(msg) {
    const was = this.state;
    this.stopQuality();
    this.closeLinks(); this.closeSig();
    this.role = null; this.state = 'off'; this.code = ''; this.hostId = 0; this.id = 0;
    this.members.clear(); this.guests.clear(); this.events.length = 0; this.buf.length = 0;
    this.wantCls = null; this.nextId = 2;
    this.room = cleanRoom(null);
    if (this.joinP) this.joinP(new Error(msg || '连接已断开'));
    if (msg) { if (this.ui.onClosed) this.ui.onClosed(msg, was); }
    else if (this.ui.onChange) this.ui.onChange();
  }
  /** 发消息：客人发给房主；房主发给某个客人（带 to）或所有客人。发送者编号由房主填上（原来由中转服务器填） */
  send(obj) {
    if (this.link) { if (this.link.ready) this.link.send(JSON.stringify(obj)); return; }
    if (this.role !== 'host') return;
    const text = JSON.stringify({ ...obj, from: this.id }), snap = obj.t === 's';
    const push = (ent) => { const l = ent.link; if (l.ready && !(snap && l.bufferedAmount > SNAP_HIGH)) l.send(text); };
    if (obj.to) { const ent = this.linkOf.get(obj.to); if (ent) push(ent); return; }
    for (const ent of this.links.values()) if (ent.id) push(ent);
  }

  // ---------- 房主：信令与客人的通道 ----------
  /** 房主：信令上有人问「这个房间有人吗」（客人来找房间；别的房主来确认这个房间码有没有被占用） */
  onSignal(msg) {
    const sig = this.sig;
    if (!sig || this.role !== 'host') return;
    if (msg.t === 'who') { sig.publish({ to: msg.from, t: 'here', n: this.members.size }); return; }
    if (msg.t !== 'offer' && msg.t !== 'ice') return;
    let ent = this.links.get(msg.from);
    if (msg.t === 'ice') { if (ent && ent.a === msg.a) ent.link.addCandidate(msg.c); return; }
    // 新客人拨号（同一客人重拨的话，旧的那条通道作废）
    if (!Number.isInteger(msg.a) || [...this.links.values()].filter((e) => !e.id).length >= PENDING_MAX) return;
    this.dropLink(msg.from);
    const link = new PeerLink({ initiator: false });
    const token = msg.from, a = msg.a;
    ent = { link, id: 0, a, timer: 0 };
    this.links.set(token, ent);
    link.onmessage = (text) => this.onLinkMsg(token, text);
    link.onprobe = (text) => this.onProbe(token, text);
    link.onclose = () => this.onLinkClosed(token);
    link.oncandidate = (c) => { if (this.sig === sig) sig.publish({ to: token, t: 'ice', a, c }); };
    ent.timer = setTimeout(() => { if (!ent.id) this.dropLink(token); }, LINK_WAIT);
    link.acceptOffer(msg.sdp).then(
      (sdp) => { if (this.links.get(token) === ent) sig.publish({ to: token, t: 'answer', a, sdp }); },
      () => this.dropLink(token),
    );
  }
  /** 房主：客人从直连通道发来的消息 */
  onLinkMsg(token, text) {
    const ent = this.links.get(token);
    if (!ent || text.length > MAX_MSG) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'join') { this.onJoin(token, msg); return; }
    if (!ent.id) return; // 还没加入房间：别的不理
    if (msg.t === 'ping') { if (Number.isInteger(msg.n)) this.send({ t: 'pong', to: ent.id, n: msg.n }); return; } // 量延迟：立刻回话
    if (msg.t === 'hello') { // 换了出生角色
      const m = this.members.get(ent.id), cls = cleanCls(msg.cls);
      if (m && m.cls !== cls) { m.cls = cls; this.announce(); }
      return;
    }
    msg.from = ent.id;
    this.onHostMsg(msg);
  }
  onJoin(token, msg) {
    const ent = this.links.get(token);
    if (!ent || ent.id) return;
    if (this.members.size >= MAX_ROOM) {
      ent.link.send(JSON.stringify({ t: 'error', from: this.id, msg: '房间已满' }));
      setTimeout(() => this.dropLink(token), 300);
      return;
    }
    const id = this.nextId++;
    ent.id = id; clearTimeout(ent.timer);
    this.linkOf.set(id, ent);
    this.members.set(id, { id, name: cleanName(msg.name) || '玩家', cls: cleanCls(msg.cls) });
    ent.link.send(JSON.stringify({ t: 'joined', from: this.id, code: this.code, id, host: this.id }));
    this.announce();
  }
  /** 房主：客人走了（通道断了）——从名单里去掉；正在对局的话由电脑接管他的位置 */
  onLinkClosed(token) {
    const ent = this.links.get(token);
    if (!ent) return;
    this.dropLink(token);
    if (!ent.id || !this.members.has(ent.id)) return;
    this.members.delete(ent.id);
    this.announce();
  }
  dropLink(token) {
    const ent = this.links.get(token);
    if (!ent) return;
    this.links.delete(token);
    if (ent.id) this.linkOf.delete(ent.id);
    clearTimeout(ent.timer);
    ent.link.close();
  }
  /** 房主：把成员名单发给所有客人，自己这边也走一遍 */
  announce() {
    const msg = { t: 'members', code: this.code, host: this.id, list: [...this.members.values()] };
    this.send(msg);
    this.onMembers(msg);
  }

  /** 客人：房主发来的消息 */
  onMessage(text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    const t = msg.t;
    if (t === 'joined') {
      this.role = 'guest'; this.state = 'lobby'; this.id = msg.id; this.hostId = msg.host; this.code = msg.code;
      if (this.joinP) this.joinP(msg);
      this.startQuality();
      if (this.ui.onChange) this.ui.onChange();
    } else if (t === 'error') {
      if (this.joinP) this.joinP(new Error(msg.msg || '联机出错')); else if (this.ui.onError) this.ui.onError(msg.msg || '联机出错');
    } else if (t === 'members') {
      this.onMembers(msg);
    } else if (t === 'closed' || t === 'bye') {
      this.drop(msg.msg || '房间已关闭');
    } else if (this.role === 'guest' && msg.from === this.hostId) {
      this.onGuestMsg(msg);
    }
  }
  onMembers(msg) {
    if (!Array.isArray(msg.list) || !Number.isInteger(msg.host)) return;
    this.members = new Map(msg.list.filter((m) => m && Number.isInteger(m.id) && typeof m.name === 'string' && typeof m.cls === 'string').map((m) => [m.id, m]));
    this.hostId = msg.host;
    if (this.role === 'host') {
      // 对局中：房间里还没进这局的人（刚加入、或之前没选角色）试着让他顶掉一个电脑；走了的人由电脑接管
      if (this.state === 'match') {
        for (const m of this.members.values()) if (m.id !== this.id && !this.guests.has(m.id)) this.addGuest(m);
        for (const id of [...this.guests]) if (!this.members.has(id)) this.removeGuest(id);
      }
      this.send({ t: 'room', cfg: this.room }); // 房间设置：每次名单变化都再发一遍，新加入的人也能拿到
    }
    if (this.ui.onChange) this.ui.onChange();
  }
  byId(id) { return this.game.chars.find((c) => c.id === id); }
  /** 房间里选自己的出生角色（它决定阵营）：告诉房主，房主把新名单广播给房间里的所有人 */
  pick(classId) {
    if (this.state === 'off') return;
    this.cls = cleanCls(classId);
    const me = this.members.get(this.id);
    if (me) me.cls = this.cls; // 先在本机生效：名单广播回来之前面板上就能看到
    if (this.role === 'host') { this.announce(); return; }
    this.send({ t: 'hello', cls: this.cls });
  }
  /** 房主：改房间设置并广播给客人 */
  setRoom(patch) {
    if (this.role !== 'host' || this.state === 'off') return;
    this.room = cleanRoom({ ...this.room, ...patch });
    this.send({ t: 'room', cfg: this.room });
    if (this.ui.onChange) this.ui.onChange();
  }

  // ---------- 房主：开局、名单、广播 ----------
  /** 房主开一局：人类玩家按所选角色分阵营，其余位置由电脑补齐；名单与站位发给所有客人。cfg: { classId, mode, teamSize, difficulty } */
  hostStart(cfg) {
    const g = this.game, teamSize = cfg.teamSize || 5;
    const mode = cfg.mode === 'conquest' || cfg.mode === 'garden' ? cfg.mode : 'tdm';
    const garden = mode === 'garden'; // 花园保卫：只有植物一方，僵尸由波次生成
    if (!this.name) this.name = '房主';
    const ok = (id) => { const c = CLASSES[id]; return !!c && !c.boss && !(garden && c.team !== 'plants'); };
    const humans = ok(cfg.classId) ? [{ id: this.id, name: this.name, cls: cfg.classId }] : [];
    for (const m of this.members.values()) if (m.id !== this.id && ok(m.cls)) humans.push({ id: m.id, name: m.name, cls: m.cls });
    const roster = [], dropped = [];
    for (const team of garden ? ['plants'] : ['plants', 'zombies']) {
      const mine = humans.filter((h) => CLASSES[h.cls].team === team);
      for (const h of mine.slice(teamSize)) dropped.push(h);
      for (const h of mine.slice(0, teamSize)) roster.push({ id: g.nextId++, cls: h.cls, team, name: h.name, human: h.id });
      // 电脑：先把每个职业各上一个，不够再随机补
      const ids = TEAMS[team].classes.slice();
      for (let i = ids.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const x = ids[i]; ids[i] = ids[j]; ids[j] = x; }
      const n = teamSize - Math.min(mine.length, teamSize);
      while (ids.length < n) ids.push(TEAMS[team].classes[Math.floor(Math.random() * TEAMS[team].classes.length)]);
      for (let i = 0; i < n; i++) roster.push({ id: g.nextId++, cls: ids[i], team, name: g.botName(team), human: 0 });
    }
    g.startMatch({ ...cfg, mode, intro: false, net: { role: 'host', me: this.id, roster } });
    this.state = 'match';
    this.guests = new Set(humans.map((h) => h.id).filter((id) => id !== this.id)); // 只有真正进了这一局的人；其他人选好角色后由 onMembers 补进来
    this.events.length = 0; this.snapAcc = 0;
    this.send({ t: 'start', cfg: { mode, teamSize, difficulty: g.difficulty }, roster: g.chars.map((c) => this.fullState(c)) });
    for (const h of dropped) this.send({ t: 'bye', to: h.id, msg: '你选的阵营人数已满' });
  }
  /** 一个角色的完整状态（开局的名单、中途加入、援军到场时用） */
  fullState(c) {
    return {
      id: c.id, cls: c.classId, team: c.team, name: c.name, human: c.isPlayer ? this.id : c.netId || 0,
      x: r2(c.pos.x), z: r2(c.pos.z), yaw: r3(c.yaw), alive: c.alive, hp: Math.round(c.hp),
      ult: Math.round(c.ult), ab0: r1(c.abCd[0]), ab1: r1(c.abCd[1]), epoch: c.epoch || 0, k: c.kills, d: c.deaths,
      remove: !!c.remove, mhp: c.maxHp ? Math.round(c.maxHp) : 0,
    };
  }
  /** 客人：按名单摆好一个角色（活着的原地出生，死着的保持阵亡） */
  applyFullState(ch, r) {
    if (!ch) return;
    ch.epoch = r.epoch || 0; ch.kills = r.k || 0; ch.deaths = r.d || 0;
    if (r.remove) { ch.remove = true; ch.respawnT = Infinity; } // 援军：倒下后直接撤掉，不重生
    if (r.mhp) ch.maxHp = r.mhp;
    if (!r.alive) { ch.pos.set(r.x, 0, r.z); ch.yaw = r.yaw; return; } // 阵亡的：放到它倒下的地方（模型是藏着的），等房主发「出生」再活过来
    ch.spawn(r.x, r.z, r.yaw);
    ch.hp = Math.max(1, r.hp); ch.ult = r.ult || 0; ch.abCd[0] = r.ab0 || 0; ch.abCd[1] = r.ab1 || 0;
  }
  /** 客人加入：顶掉他那一队的一个电脑，其他人收到「移除 + 新增」 */
  addGuest(m) {
    const g = this.game;
    if (g.over) return; // 这一局已经打完：下一局再算他
    const cls = CLASSES[m.cls];
    if (!cls || cls.boss || (g.mode.id === 'garden' && cls.team !== 'plants')) return; // 还没选角色 / 花园保卫只有植物一方
    this.guests.add(m.id);
    const bot = g.chars.find((c) => !c.isHuman && !c.remove && c.team === cls.team);
    if (!bot) {
      this.guests.delete(m.id);
      this.send({ t: 'bye', to: m.id, msg: TEAMS[cls.team].name + '阵营已经满员' });
      return;
    }
    bot.alive = false; bot.hp = 0;
    g.removeChar(bot);
    const ch = g.addRosterChar({ id: g.nextId++, cls: cls.id, team: cls.team, name: m.name, human: m.id });
    g.mode.spawn(ch);
    this.events = this.events.filter((e) => !(e[0] === 's' && e[1] === ch.id)); // 他的「出生」不用再广播：名单里带着位置
    for (const id of this.guests) {
      if (id === m.id) continue;
      this.send({ t: 'rm', to: id, id: bot.id });
      this.send({ t: 'add', to: id, ch: this.fullState(ch) });
    }
    this.send({ t: 'start', to: m.id, cfg: { mode: g.mode.id, teamSize: g.teamSize, difficulty: g.difficulty }, roster: g.chars.map((c) => this.fullState(c)) });
    g.announce(m.name + ' 加入了战斗', '', 1.8, 'small');
  }
  /** 客人离开：电脑接管他的位置，其他人收到「移除 + 新增」 */
  removeGuest(id) {
    this.guests.delete(id);
    const g = this.game;
    if (this.state !== 'match') return;
    const ch = g.chars.find((c) => c.netId === id);
    if (!ch) return;
    const name = ch.name, alive = ch.alive, x = ch.pos.x, z = ch.pos.z, yaw = ch.yaw;
    ch.alive = false; ch.hp = 0; ch.netId = 0;
    g.removeChar(ch);
    const bot = g.addRosterChar({ id: g.nextId++, cls: ch.classId, team: ch.team, name: g.botName(ch.team), human: 0 });
    if (alive) bot.spawn(x, z, yaw); else g.mode.spawn(bot);
    for (const o of this.guests) {
      this.send({ t: 'rm', to: o, id: ch.id });
      this.send({ t: 'add', to: o, ch: this.fullState(bot) });
    }
    g.announce(name + ' 离开了战斗，电脑接管', '', 1.8, 'small');
  }
  /**
   * 房主：客人阵亡后换职业——把他的角色换成新职业（还是他这个人、还是这个阵营，战绩保留），立刻重生，
   * 并通知所有客人把旧角色撤掉、换成新的。
   */
  switchGuest(ch, classId) {
    const g = this.game, cls = CLASSES[classId];
    if (!cls || cls.boss || cls.team !== ch.team || cls.id === ch.classId) return false;
    const keep = { kills: ch.kills, deaths: ch.deaths, dmgDealt: ch.dmgDealt, healing: ch.healing, assists: ch.assists || 0, ult: ch.ult, streak: ch.streak, multiN: ch.multiN, multiAt: ch.multiAt, mechCd: ch.mechCd };
    const who = ch.netId, name = ch.name, id = ch.id;
    ch.alive = false; ch.hp = 0;
    g.removeChar(ch);
    const next = g.addRosterChar({ id: g.nextId++, cls: cls.id, team: cls.team, name, human: who });
    Object.assign(next, keep);
    g.mode.spawn(next);
    this.events = this.events.filter((e) => !(e[0] === 's' && e[1] === next.id)); // 他的「出生」不用再广播：名单里带着位置与第几世
    for (const o of this.guests) { this.send({ t: 'rm', to: o, id }); this.send({ t: 'add', to: o, ch: this.fullState(next) }); }
    return true;
  }
  /** 房主：记一个要广播给所有客人的事件 */
  emit(ev) { if (this.role === 'host') this.events.push(ev); }
  /**
   * 房主：记下一个角色这一拍按下的技能键，连同此刻的冷却与充能（客人据此判断这个技能放不放得出来）。
   * 由 Character.update 在放技能之前调用——电脑的键是它自己的大脑刚按下的，preStep 里看不到。
   */
  noteEdges(ch) {
    const f = ch.netOut, eb = edgeBits(ch.cmd);
    if (eb && !f.edges) f.cd = [r1(ch.abCd[0]), r1(ch.abCd[1]), r1(ch.mechCd), Math.round(ch.ult)];
    f.edges |= eb;
  }

  onHostMsg(msg) {
    if (msg.t !== 'c' || !Array.isArray(msg.f) || msg.f.length < 12 || !msg.f.every(Number.isFinite)) return;
    const ch = this.game.chars.find((c) => c.netId === msg.from);
    if (!ch) return;
    const p = ch.netIn || (ch.netIn = { level: null, edges: 0, pos: null, e: -1, tg: 0, mark: null, cd: null, cls: null, fresh: false });
    const ok = msg.e === ch.epoch; // 重生 / 换职业之前发的包：位置与按键都作废
    p.level = msg.f; p.pos = [msg.x, msg.y, msg.z, msg.vx, msg.vy, msg.vz]; p.e = msg.e; p.tg = msg.tg || 0; p.fresh = ok;
    if (!ok) return;
    p.edges |= msg.f[11];
    if ((msg.f[11] & E.sw) && typeof msg.cls === 'string' && CLASSES[msg.cls]) p.cls = msg.cls; // 阵亡后想换的职业
    p.cd = Array.isArray(msg.cd) && msg.cd.length === 4 && msg.cd.every(Number.isFinite) ? msg.cd : null;
    if (Array.isArray(msg.mk) && msg.mk.length === 3 && msg.mk.every(Number.isFinite)) p.mark = msg.mk;
  }
  /** 房主：把客人发来的操作套到这个客人的角色上（位置由客人说了算） */
  applyRemote(ch) {
    const g = this.game, p = ch.netIn, cmd = ch.cmd;
    if (!p || !p.level || p.e !== ch.epoch) return; // 还没收到他「这一世」的操作
    const f = p.level, L = f[10], b = g.world.bounds, q = p.pos;
    // 位置以客人发来的为准：只在新包到达的那一步覆盖，两包之间由本机的物理接着算，画面上不会一顿一顿
    if (p.fresh) {
      p.fresh = false;
      if (q && q[0] > b.minX && q[0] < b.maxX && q[2] > b.minZ && q[2] < b.maxZ && Math.abs(q[1]) < 300) { ch.pos.set(q[0], q[1], q[2]); ch.vel.set(q[3], q[4], q[5]); }
    }
    cmd.move.set(f[0], f[1]);
    cmd.jump = (L & E.jump) !== 0; cmd.sprint = (L & E.sprint) !== 0; cmd.fire = (L & E.fire) !== 0; cmd.ads = (L & E.ads) !== 0;
    cmd.aimYaw = f[2]; cmd.aimPitch = f[3];
    cmd.aimOrigin.set(f[4], f[5], f[6]); cmd.aimPoint.set(f[7], f[8], f[9]);
    const e = p.edges, cd = p.cd || NO_CD; p.edges = 0; p.cd = null;
    // 阵亡后换职业：把这个客人的角色换成新职业并立刻重生（活着的不能换）
    if ((e & E.sw) && p.cls) { const cls = p.cls; p.cls = null; if (!ch.alive && this.switchGuest(ch, cls)) return; }
    cmd.reload = (e & E.reload) !== 0; cmd.ab[0] = (e & E.ab0) !== 0; cmd.ab[1] = (e & E.ab1) !== 0; cmd.ult = (e & E.ult) !== 0; cmd.mech = (e & E.mech) !== 0;
    // 技能以客人那边的冷却为准（两边开始冷却的时刻差了一个网络延迟）：他那边转好了，这边就当也转好了
    if ((e & E.ab0) && cd[0] <= 0 && ch.abCd[0] > 0) ch.abCd[0] = 0;
    if ((e & E.ab1) && cd[1] <= 0 && ch.abCd[1] > 0) ch.abCd[1] = 0;
    if ((e & E.mech) && cd[2] <= 0 && ch.mechCd > 0) ch.mechCd = 0;
    if ((e & E.ult) && cd[3] >= 100 && ch.ult < 100) ch.ult = 100;
    if (e & E.join) ch.joinNow = true;
    if (p.mark) { g.barrage.mark(ch, p.mark[0], p.mark[1], p.mark[2]); ch.ult = 0; ch.rig.cast = 1; p.mark = null; }
  }
  /** 房主：广播快照——每个角色一行状态 + 一行操作；客人自己的角色那一行换成权威量（血量、冷却、状态） */
  broadcast() {
    const g = this.game, m = g.mode;
    if (!m) return;
    const ev = this.events;
    this.events = [];
    for (const c of g.chars) c.netOut.edges = 0;
    if (!this.guests.size) return;
    this.snaps++;
    let pk = 0;
    g.pickups.list.forEach((p, i) => { if (p.active) pk |= 1 << i; });
    const base = { t: 's', k: r3(g.time), m: [m.score.plants, m.score.zombies, Math.max(0, r1(m.timeLeft)), m.netState()], p: pk, e: ev }; // m[3]：模式状态（据点 / 波次 / 生命之树）
    for (const id of this.guests) {
      const c = [], q = [];
      for (const ch of g.chars) {
        const st = ch.st;
        const fl = (ch.alive ? B.alive : 0) | (ch.grounded ? B.grounded : 0) | (st.stunT > 0 ? B.stun : 0) | (ch.burrow ? B.burrow : 0) | (ch.mount ? B.mount : 0)
          | (ch.barrel ? B.barrel : 0) | (ch.armShield ? B.shield : 0) | (ch.mech ? B.mech : 0);
        const kd = [ch.kills, ch.deaths, Math.round(ch.dmgDealt), Math.round(ch.healing)]; // 战绩：计分板用
        const mm = ch.mech ? Math.round(ch.mech.max) : 0; // 机甲的血量上限：放在每条记录的最后，客人按「最后一个」取（见 applyOwn / applyPuppet），血量上限以房主的设置为准
        if (ch.netId === id) {
          const x = [Math.round(ch.ult), r1(ch.abCd[0]), r1(ch.abCd[1]), r1(ch.mechCd), ch.mech ? Math.max(1, Math.round(ch.mech.hp)) : -1];
          for (const k of ST) x.push(st[k] > 0 ? r1(st[k]) : 0);
          c.push([ch.id, Math.round(ch.hp), fl].concat(x, kd, [mm]));
        } else {
          const hp = ch.mech ? ch.mech.hp : ch.hp, o = ch.netOut;
          c.push([ch.id, r2(ch.pos.x), r2(ch.pos.y), r2(ch.pos.z), r1(ch.vel.x), r1(ch.vel.y), r1(ch.vel.z), Math.round(hp), fl].concat(kd, [mm]));
          q.push([ch.id].concat(o.level, [o.edges], o.cd));
        }
      }
      this.send({ ...base, to: id, c, q });
    }
  }

  // ---------- 客人：开局、快照、事件 ----------
  onGuestMsg(msg) {
    const t = msg.t;
    if (t === 'start') this.onStart(msg);
    else if (t === 's') this.onSnap(msg);
    else if (t === 'add') this.onAdd(msg.ch);
    else if (t === 'rm') this.onRemove(msg.id);
    else if (t === 'room') { this.room = cleanRoom(msg.cfg); if (this.ui.onChange) this.ui.onChange(); } // 房主改了房间设置
    else if (t === 'pong') this.onPong(msg);
    else if (t === 'pq') this.onProbeReport(msg);
  }
  onStart(msg) {
    const g = this.game;
    this.state = 'match';
    this.buf.length = 0; this.myEdges = 0; this.myMark = null; this.myLevel = null; this.myCd = null; this.lastUlt = -1; this.renderK = 0; this.latestK = 0;
    this.hadMech = false; this.myDead = false; this.wantCls = null;
    g.startMatch({ mode: msg.cfg.mode, teamSize: msg.cfg.teamSize, difficulty: msg.cfg.difficulty, intro: false, net: { role: 'guest', me: this.id, roster: msg.roster } });
    if (this.ui.onStart) this.ui.onStart(msg.cfg);
  }
  onAdd(r) {
    const g = this.game;
    if (!r || this.byId(r.id)) return;
    const ch = g.addRosterChar(r);
    this.applyFullState(ch, r);
    if (ch.isPlayer) {
      // 自己阵亡后换了职业：房主把旧角色撤掉、换成新的（见 switchGuest），这里跟着换过来
      const old = g.player.ch;
      g.player.setCharacter(ch);
      if (old && old !== ch) g.removeChar(old);
      g.player.onSpawn(ch);
      g.hud.setClass(ch);
      g.player.joinNow = false; this.wantCls = null; this.hadMech = false; this.lastUlt = -1; this.myDead = false;
      if (r.cls !== this.cls) { this.cls = r.cls; this.send({ t: 'hello', cls: r.cls }); } // 房主那边的名单也改成新职业：下一局沿用
      if (g.onPlayerSpawn) g.onPlayerSpawn(ch);
    }
    g.warmup();
  }
  onRemove(id) {
    const ch = this.byId(id);
    if (ch && !ch.isPlayer) this.game.removeChar(ch);
  }
  onSnap(msg) {
    const g = this.game, m = g.mode;
    const map = new Map();
    for (const e of msg.c) map.set(e[0], e);
    this.buf.push({ k: msg.k, map });
    if (this.buf.length > 12) this.buf.shift();
    this.latestK = msg.k;
    if (m) { m.score.plants = msg.m[0]; m.score.zombies = msg.m[1]; m.timeLeft = msg.m[2]; if (msg.m.length > 3 && msg.m[3]) m.applyNet(msg.m[3]); }
    const list = g.pickups.list;
    for (let i = 0; i < list.length; i++) { const on = (msg.p & (1 << i)) !== 0; list[i].active = on; list[i].mesh.visible = on; }
    for (const q of msg.q) {
      const ch = this.byId(q[0]);
      if (!ch || ch.isPlayer) continue;
      ch.netCmd = q;
      ch.netEdges = (ch.netEdges || 0) | (q[9] || 0); // q[9] 是一次性按键位（后面还跟着按下时的冷却与充能）
    }
    const me = g.player.ch;
    this.myDead = false;
    if (me) { const o = map.get(me.id); if (o) this.applyOwn(me, o); }
    // 击杀事件：先把倒下的角色挪到房主那边倒下的位置，再放倒下的表现（特效、伤害数字都落在那个位置上）
    for (const e of msg.e) {
      if (e[0] !== 'k') continue;
      const v = this.byId(e[2]), o = v && !v.isPlayer && map.get(v.id);
      if (o && !(o[8] & B.alive)) v.pos.set(o[1], o[2], o[3]);
    }
    for (const e of msg.e) this.onEvent(e);
    // 自己的角色倒下了、但房主没发来击杀事件（少见）：至少把阵亡界面打开
    if (this.myDead && me && !msg.e.some((e) => e[0] === 'k' && e[2] === me.id)) g.player.onDeath(null);
  }
  /** 客人：自己的角色——血量、生死、冷却与状态以房主为准 */
  applyOwn(ch, o) {
    const g = this.game;
    ch.kills = o[21]; ch.deaths = o[22]; ch.dmgDealt = o[23]; ch.healing = o[24]; // 战绩：倒下时也要更新（阵亡数正是倒下之后才变的）
    if (!(o[2] & B.alive)) {
      if (ch.alive) { ch.dieLocal(); this.myDead = true; }
      return;
    }
    // 机甲：房主那边上了 / 下了机甲，这里跟着改（两边开始冷却的时刻差了一个延迟，偶尔会不同步）
    const mech = (o[2] & B.mech) !== 0;
    if (this.hadMech && !mech && ch.mech) ch.breakMech();
    else if (!this.hadMech && mech && !ch.mech && ch.cls.mech) { ch.mechCd = 0; ch.mountMech(); }
    this.hadMech = mech;
    if (ch.mech && o[7] > 0) ch.mech.hp = o[7];
    if (ch.mech && o[25] > 0) ch.mech.max = o[25];
    ch.hp = Math.max(0, o[1]);
    if (o[3] < this.lastUlt) ch.ult = o[3]; else if (o[3] > ch.ult) ch.ult = o[3]; // 房主那边用掉了就跟着降，充上来了就跟着升
    this.lastUlt = o[3];
    if (o[4] < ch.abCd[0]) ch.abCd[0] = o[4];
    if (o[5] < ch.abCd[1]) ch.abCd[1] = o[5];
    if (o[6] < ch.mechCd) ch.mechCd = o[6];
    const st = ch.st;
    for (let i = 0; i < ST.length; i++) { const v = o[8 + i]; if (v > st[ST[i]]) st[ST[i]] = v; }
  }
  /** 客人：把快照套到别的角色上（位置在两个快照之间插值，操作取最新一帧） */
  stepPuppets(dt) {
    const g = this.game, buf = this.buf;
    if (!buf.length) return;
    // 渲染时刻：跟着本机的步长往前走，落在「最新快照之前 INTERP 秒」附近
    this.renderK += dt;
    const target = this.latestK - INTERP;
    if (this.renderK > this.latestK) this.renderK = this.latestK;
    else if (Math.abs(this.renderK - target) > 0.15) this.renderK = target;
    else this.renderK += (target - this.renderK) * Math.min(1, dt * 3);
    const t = this.renderK;
    let i = buf.length - 1;
    while (i > 0 && buf[i - 1].k > t) i--;
    const b = buf[i], a = i > 0 ? buf[i - 1] : null;
    const u = a && b.k > a.k ? Math.min(1, Math.max(0, (t - a.k) / (b.k - a.k))) : 1;
    for (const ch of g.chars) {
      if (ch.isPlayer) continue;
      const e = b.map.get(ch.id);
      if (e) this.applyPuppet(ch, a ? a.map.get(ch.id) : null, e, u);
    }
  }
  applyPuppet(ch, a, b, u) {
    const q = ch.netCmd, c = ch.cmd, e = ch.netEdges || 0;
    ch.netEdges = 0;
    ch.kills = b[9]; ch.deaths = b[10]; ch.dmgDealt = b[11]; ch.healing = b[12]; // 战绩：倒下时也要更新（阵亡数正是倒下之后才变的）
    if (!(b[8] & B.alive)) {
      // 阵亡：挪到房主那边倒下的位置再倒下（两包快照之间倒下的，这一步原本还按上一包的位置在走）
      ch.pos.set(b[1], b[2], b[3]);
      if (ch.alive) ch.dieLocal();
      return; // 阵亡期间收到的按键作废
    }
    // 位置在两包快照之间插值；重生那一下是瞬移（上一包还倒在原地），不能插值，直接用新位置
    const live = a && (a[8] & B.alive) !== 0;
    const x = live ? a[1] + (b[1] - a[1]) * u : b[1], y = live ? a[2] + (b[2] - a[2]) * u : b[2], z = live ? a[3] + (b[3] - a[3]) * u : b[3];
    if (!ch.alive) ch.spawn(x, z, q && q.length > 4 ? q[3] : ch.yaw);
    ch.pos.set(x, y, z);
    ch.vel.set(b[4], b[5], b[6]);
    ch.grounded = (b[8] & B.grounded) !== 0;
    // 机甲：房主那边上了 / 下了机甲，这里跟着改
    const mech = (b[8] & B.mech) !== 0;
    if (ch.netMech && !mech && ch.mech) ch.breakMech();
    else if (!ch.netMech && mech && !ch.mech && ch.cls.mech) { ch.mechCd = 0; ch.mountMech(); }
    ch.netMech = mech;
    if (ch.mech) ch.mech.hp = b[7]; else ch.hp = b[7];
    if (ch.mech && b[13] > 0) ch.mech.max = b[13];
    if ((b[8] & B.stun) && ch.st.stunT < 0.2) ch.st.stunT = 0.2;
    if (q && q.length >= 9) {
      c.move.set(q[1], q[2]);
      c.jump = (q[8] & E.jump) !== 0; c.sprint = (q[8] & E.sprint) !== 0; c.fire = (q[8] & E.fire) !== 0; c.ads = (q[8] & E.ads) !== 0;
      c.aimYaw = q[3]; c.aimPitch = q[4];
      c.aimPoint.set(q[5], q[6], q[7]);
    }
    ch.chest(c.aimOrigin);
    c.reload = (e & E.reload) !== 0; c.ab[0] = (e & E.ab0) !== 0; c.ab[1] = (e & E.ab1) !== 0; c.ult = (e & E.ult) !== 0; c.mech = (e & E.mech) !== 0;
    // 房主那边按下了技能键、而且冷却确实到了：木偶这边只差一点点就当已经转好（两边开始冷却的时刻差了一个延迟）
    if (q && q.length >= 14) {
      if ((e & E.ab0) && q[10] <= 0) ch.abCd[0] = 0;
      if ((e & E.ab1) && q[11] <= 0) ch.abCd[1] = 0;
      if ((e & E.mech) && q[12] <= 0) ch.mechCd = 0;
      if ((e & E.ult) && q[13] >= 100) ch.ult = 100;
    }
  }
  /** 客人：回放房主发来的事件 */
  onEvent(e) {
    const g = this.game;
    switch (e[0]) {
      case 'd': { // 受伤：[d, 受害者, 攻击者, 伤害, 爆头, 类型, 持续伤害]
        const v = this.byId(e[1]), a = this.byId(e[2]);
        if (!v) break;
        if (v.alive) v.rig.flash = 0.1;
        g.damageFx(v, a, e[3], { head: !!e[4], kind: e[5], dot: !!e[6] });
        break;
      }
      case 'k': { // 击杀：[k, 击杀者, 阵亡者, 得分, 连杀数, 爆头, 助攻名单, 伤害类型]
        const k = this.byId(e[1]), v = this.byId(e[2]);
        if (!v) break;
        if (v.alive) v.dieLocal();
        g.onKill(k, v, { head: !!e[5], kind: e[7] || '' }, e[4], e[3], (e[6] || []).map((id) => this.byId(id)).filter(Boolean), true);
        break;
      }
      case 's': { // 出生：[s, 角色, x, z, 朝向, 第几世]（发给房间里所有人，只有本人会处理）
        const v = this.byId(e[1]);
        if (!v || !v.isPlayer) break;
        v.spawn(e[2], e[3], e[4]);
        v.epoch = e[5];
        g.player.onSpawn(v);
        g.player.joinNow = false;
        if (g.onPlayerSpawn) g.onPlayerSpawn(v);
        break;
      }
      case 'b': { // 定点炮击：[b, 发起者, x, y, z]
        const v = this.byId(e[1]);
        if (v && !v.isPlayer) g.barrage.mark(v, e[2], e[3], e[4]);
        break;
      }
      case 'n': { // 模式播报：[n, 主标题, 副标题, 时长, 类型, 音效]（房主那边播的，客人跟着播）
        g.announce(e[1], e[2], e[3], e[4]);
        if (e[5]) g.audio.play(e[5]);
        break;
      }
      case 'a': { // 援军到场：[a, 角色状态]（花园的波次僵尸、首领召来的援军）
        this.onAdd(e[1]);
        break;
      }
      case 'o': { // 对局结束：[o, 胜方, 原因]
        const m = g.mode;
        if (m && !m.over) {
          m.over = true; m.winner = e[1]; m.reason = e[2];
          if (m.id === 'garden' && e[1] === 'zombies' && m.tree) g.onStructureDestroyed(m.tree); // 花园被毁：补播生命之树倒下的表现（血量以房主为准，客人这边没触发过）
          g.onMatchEnd(e[1], e[2]);
        }
        break;
      }
    }
  }
  /** 客人：阵亡后换职业——把想换的职业夹在下一条操作里发给房主，由房主换人并安排重生（见 applyRemote / switchGuest） */
  switchClass(classId) {
    if (this.role !== 'guest' || this.state !== 'match') return false;
    const ch = this.game.player.ch, cls = CLASSES[classId];
    if (!ch || ch.alive || !cls || cls.boss || cls.team !== ch.team || cls.id === ch.classId) return false;
    this.wantCls = cls.id;
    this.game.player.joinNow = false; // 已经在换职业了：别再按空格加入
    return true;
  }
  /** 客人：把自己的操作与位置发给房主 */
  sendCmd() {
    const g = this.game, ch = g.player.ch;
    if (!ch || !this.link) return;
    const L = this.myLevel;
    // 阵亡时只报「按了空格加入」；活着时报完整操作
    const f = ch.alive && L ? [L[0], L[1], L[2], L[3], L[4], L[5], L[6], L[7], L[8], L[9], L[10], this.myEdges] : [0, 0, r3(ch.yaw), 0, 0, 0, 0, 0, 0, 0, 0, (g.player.joinNow ? E.join : 0) | (this.wantCls ? E.sw : 0)];
    const edges = this.myEdges, cd = this.myCd;
    this.myEdges = 0; this.cmds++;
    const t = g.player.aimTarget;
    const msg = { t: 'c', n: ++this.seq, e: ch.epoch || 0, f, tg: t && t.alive ? t.id : 0, x: r3(ch.pos.x), y: r3(ch.pos.y), z: r3(ch.pos.z), vx: r1(ch.vel.x), vy: r1(ch.vel.y), vz: r1(ch.vel.z) };
    if (edges && cd) msg.cd = cd; // 按下技能键那一刻的冷却与充能
    if (this.myMark) { msg.mk = this.myMark; this.myMark = null; }
    if (this.wantCls) { msg.cls = this.wantCls; this.wantCls = null; } // 阵亡后想换的职业：只发一次
    this.send(msg);
  }
  /** 客人暂停时告诉房主「我不动了」，免得房主那边的角色还按暂停前的操作跑 */
  sendIdle() {
    const ch = this.game.player.ch;
    if (this.role !== 'guest' || !ch || !this.link) return;
    this.myEdges = 0;
    this.send({ t: 'c', n: ++this.seq, e: ch.epoch || 0, f: [0, 0, r3(ch.yaw), 0, 0, 0, 0, 0, 0, 0, 0, 0], tg: 0, x: r3(ch.pos.x), y: r3(ch.pos.y), z: r3(ch.pos.z), vx: 0, vy: 0, vz: 0 });
  }

  // ---------- 连接质量：延迟与丢包（客人到房主） ----------
  /**
   * 客人：开始测量到房主的延迟与丢包。延迟 = ping 出去到 pong 回来（往返，毫秒）；丢包 = 房主在探测通道上
   * （不重传）实际收到多少个带编号的小包、少了几个。游戏数据那条通道是可靠的，丢了的包会重传，
   * 所以它自己「收不到」的情况看不到——丢包率量的是这条线路本身的丢包。
   */
  startQuality() {
    if (this.probeTimer) return;
    this.q = { seq: 0, pingN: 0, waiting: false, pingAt: 0, rtts: [], rtt: null, samples: [], loss: null, freshAt: performance.now() };
    this.probeTimer = setInterval(() => this.sendProbe(), PROBE_MS);
    this.pingTimer = setInterval(() => this.sendPing(), PING_MS);
  }
  /** 停掉测量（客人）与汇报（房主） */
  stopQuality() {
    clearInterval(this.probeTimer); clearInterval(this.pingTimer); clearInterval(this.repTimer);
    this.probeTimer = this.pingTimer = this.repTimer = 0;
    this.q = null;
  }
  /** 房主：开始每秒汇报一次每个客人的探测统计 */
  startReports() { if (!this.repTimer) this.repTimer = setInterval(() => this.reportProbes(), REPORT_MS); }
  sendProbe() {
    const q = this.q;
    if (!q || !this.link || !this.link.probeReady) return;
    this.link.sendProbe(JSON.stringify({ n: q.seq++, t: performance.now() })); // t 只用来比较先后（房主不拿它对表）
  }
  sendPing() {
    const q = this.q;
    if (!q || !this.link || !this.link.ready) return;
    q.pingN++; q.waiting = true; q.pingAt = performance.now();
    this.send({ t: 'ping', n: q.pingN });
  }
  /** 客人：房主回话了——只有最新那一次 ping 算数（之前的没回音就当它还在路上） */
  onPong(msg) {
    const q = this.q;
    if (!q || !q.waiting || msg.n !== q.pingN) return;
    q.waiting = false;
    q.rtts.push(performance.now() - q.pingAt);
    if (q.rtts.length > RTT_N) q.rtts.shift();
    q.rtt = q.rtts.reduce((a, b) => a + b, 0) / q.rtts.length;
  }
  /** 客人：房主报来的探测统计 { n: 收到的最大编号, g: 累计收到个数 } */
  onProbeReport(msg) {
    const q = this.q;
    if (!q || !Number.isInteger(msg.n) || !Number.isInteger(msg.g) || msg.n < 0 || msg.g < 0) return;
    const now = performance.now(), last = q.samples[q.samples.length - 1];
    q.samples.push({ at: now, n: msg.n, g: msg.g });
    while (q.samples.length > 2 && q.samples[1].at <= now - LOSS_WIN - 1000) q.samples.shift(); // 留一个比窗口还老的样本当起点
    if (last && msg.n <= last.n) return; // 房主只是把同一份统计又发了一遍（它那边忙，没结算出新的包）：保持上一次的结果
    q.freshAt = now;
    q.loss = lossOf(q.samples, now);
  }
  /** 房主：客人在探测通道上发来的一个包（带编号 n 和客人发包的时间 t） */
  onProbe(token, text) {
    const ent = this.links.get(token);
    if (!ent || !ent.id || text.length > 128) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    const n = msg && msg.n, t = msg && msg.t;
    if (!Number.isInteger(n) || n < 0 || n > 1e9 || !Number.isFinite(t)) return;
    (ent.probe || (ent.probe = new ProbeCounter())).feed(n, t);
  }
  /**
   * 房主：把每个客人的探测统计发给本人。只报「已经尘埃落定」的那部分（见 ProbeCounter.settle）：
   * 刚发出去、还在路上的包不算丢。
   */
  reportProbes() {
    for (const ent of this.links.values()) {
      const p = ent.probe;
      if (!ent.id || !p) continue;
      p.settle(PROBE_GUARD);
      if (p.sn >= 0) this.send({ t: 'pq', to: ent.id, n: p.sn, g: p.sg });
    }
  }
  /**
   * 到房主的连接质量：{ rtt: 往返延迟（毫秒，最近几次 ping 的平均）| null, loss: 最近 5 秒的丢包率 0~1 | null }。
   * 房主那边忙得顾不上结算探测包（好几秒没有新的统计）时丢包率算过期，返回 null；房主或没连上时两个都是 null。
   */
  quality() {
    const q = this.q;
    if (!q) return { rtt: null, loss: null };
    const stale = performance.now() - q.freshAt > LOSS_WIN + 2000;
    return { rtt: q.rtt, loss: stale ? null : q.loss };
  }

  // ---------- 每一步（由 Game.step 调用） ----------
  /** 角色更新之前：房主把客人的操作套到角色上并记下每个角色这一拍的操作；客人把快照套到别的角色上并记下自己的操作 */
  preStep(dt) {
    const g = this.game;
    if (this.role === 'host') {
      for (const c of g.chars) {
        if (c.netId) this.applyRemote(c);
        const cmd = c.cmd, f = c.netOut || (c.netOut = { level: [], edges: 0, cd: [0, 0, 0, 0] });
        f.level = [r2(cmd.move.x), r2(cmd.move.y), r3(cmd.aimYaw), r3(cmd.aimPitch), r2(cmd.aimPoint.x), r2(cmd.aimPoint.y), r2(cmd.aimPoint.z), levelBits(cmd)];
      }
    } else if (this.role === 'guest') {
      this.stepPuppets(dt);
      const ch = g.player.ch;
      if (ch) {
        const cmd = ch.cmd;
        this.myLevel = [r2(cmd.move.x), r2(cmd.move.y), r3(cmd.aimYaw), r3(cmd.aimPitch), r3(cmd.aimOrigin.x), r3(cmd.aimOrigin.y), r3(cmd.aimOrigin.z), r3(cmd.aimPoint.x), r3(cmd.aimPoint.y), r3(cmd.aimPoint.z), levelBits(cmd)];
        const eb = edgeBits(cmd);
        if (eb && !this.myEdges) this.myCd = [r1(ch.abCd[0]), r1(ch.abCd[1]), r1(ch.mechCd), Math.round(ch.ult)]; // 按下技能键那一刻的冷却与充能
        this.myEdges |= eb;
      }
    }
  }
  /** 角色更新之后：房主按固定间隔广播快照；客人按固定间隔发操作 */
  postStep(dt) {
    if (this.role === 'host') {
      for (const c of this.game.chars) if (c.netId) c.cmd.reload = false; // 换弹是一次性的：这一拍用完就清
      this.snapAcc += dt;
      if (this.snapAcc >= SNAP_DT) { this.snapAcc = 0; this.broadcast(); }
    } else if (this.role === 'guest') {
      this.cmdAcc += dt;
      if (this.cmdAcc >= CMD_DT) { this.cmdAcc = 0; this.sendCmd(); }
    }
  }

  /** 调试 / 测试用 */
  stats() {
    return { role: this.role, state: this.state, code: this.code, id: this.id, members: this.members.size, guests: this.guests.size, snaps: this.snaps, cmds: this.cmds };
  }
}
