// 点对点连接：两台浏览器借公共 MQTT 中转（信令）交换一次连接信息，之后游戏数据走 WebRTC 直连，不再经过任何服务器。
// 拓扑是星形：客人只连房主，客人之间不连——房主开着的那个网页就是房间。
import { MqttLite } from './mqtt.js';

/** 房间里最多几个人（含房主） */
export const MAX_ROOM = 16;

/**
 * 公共 MQTT 中转（只在握手时用）：连上任意一个就能用。消息会往每个连上的中转各发一遍，收到时去重——
 * 这样房主和客人即使连的是不同的中转也能碰上；某个中转连不上也不影响。
 */
export const SIGNAL_URLS = [
  'wss://broker-cn.emqx.io:8084/mqtt',
  'wss://broker.emqx.io:8084/mqtt',
  'wss://broker.hivemq.com:8884/mqtt',
];

/** STUN：让浏览器查出自己在公网上的地址（两台设备在同一个局域网里时用不上它也能连） */
export const STUN_URLS = [
  'stun:stun.miwifi.com:3478',
  'stun:stun.cloudflare.com:3478',
  'stun:stun.l.google.com:19302',
  'stun:stun1.l.google.com:19302',
];

/**
 * TURN：两台设备之间直连不通时（手机网络、部分公司网络）借它转发。默认留空——公共的 TURN 服务要么要账号，
 * 要么流量有限。要用就往里加 { urls: 'turn:主机:端口', username: '账号', credential: '密码' }。
 * 注意：这里填的账号密码会随网页公开给所有人。
 */
export const TURN_SERVERS = [];

const SIGNAL_FAIL = '连不上公共信令服务器，请检查网络后重试';
const MAX_SIG = 32 * 1024; // 一条信令消息最多这么多字符
const ICE_SERVERS = [...STUN_URLS.map((urls) => ({ urls })), ...TURN_SERVERS];
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
let seq = 0;
/** 随机的一串字符（n 位） */
const uid = (n) => (Date.now().toString(36) + (seq++).toString(36) + Math.random().toString(36).slice(2)).slice(-n);

/**
 * 信令：连上公共 MQTT 中转，订阅一个主题，在上面收发 JSON 消息。
 * 每条消息都带 m（编号，去重）、from（发送者的令牌）、to（收件人的令牌，不写就是发给房间里所有人）。
 */
export class Signal {
  /** 连上公共信令（至少一个中转可用才算成功） */
  static async connect() {
    const s = new Signal();
    try { await s.open(); } catch (err) { s.close(); throw err; }
    return s;
  }
  constructor() {
    this.token = uid(12); // 本机在信令上的名字：别人发消息时用它指定收件人
    this.topic = ''; // 当前订阅的主题
    this.conns = []; // 连上的中转
    this.seen = new Set(); // 收到过的消息编号（同一个中转不会重复发，但多个中转会）
    this.waiters = []; // 等某条消息的人
    this.tries = new Map(); // 中转地址 → 断线后重连过几次
    this.closed = false;
    /** 收到一条发给本机的消息：onmessage(msg) */
    this.onmessage = null;
  }
  /** 同时连所有中转：哪个先连上就先用哪个，其余的在后台接着连；全都连不上才算失败 */
  open() {
    const jobs = SIGNAL_URLS.map((url) => this.add(url));
    return new Promise((resolve, reject) => {
      let left = jobs.length, done = false, timer = 0;
      const finish = (err) => { if (done) return; done = true; clearTimeout(timer); if (err) reject(err); else resolve(); };
      timer = setTimeout(() => finish(new Error(SIGNAL_FAIL)), 9000);
      for (const p of jobs) p.then(() => finish(), () => { if (--left === 0) finish(new Error(SIGNAL_FAIL)); });
    });
  }
  async add(url) {
    const m = new MqttLite(url, { clientId: 'pvzgw' + uid(12), timeout: 7000 });
    try { await m.open(); } catch (err) { m.close(); throw err; }
    if (this.closed) { m.close(); return; }
    m.onmessage = (topic, text) => this.onText(topic, text);
    m.onclose = () => this.onDown(m);
    this.conns.push(m);
    if (this.topic) { try { await m.subscribe(this.topic); } catch (e) { /* 订阅失败：这个中转用不了 */ } }
  }
  onDown(m) {
    const i = this.conns.indexOf(m);
    if (i >= 0) this.conns.splice(i, 1);
    if (this.closed) return;
    // 中转偶尔会断：过几秒重连几次（房主需要一直挂着等人来）
    const n = this.tries.get(m.url) || 0;
    if (n >= 3) return;
    this.tries.set(m.url, n + 1);
    setTimeout(() => { if (!this.closed) this.add(m.url).catch(() => {}); }, 4000);
  }
  /** 订阅房间主题（一次只订一个） */
  async watch(topic) {
    this.topic = topic;
    const res = await Promise.all(this.conns.map((m) => m.subscribe(topic).then(() => true, () => false)));
    if (!res.some(Boolean)) { this.topic = ''; throw new Error(SIGNAL_FAIL); }
  }
  unwatch() {
    const t = this.topic;
    if (!t) return;
    this.topic = '';
    for (const m of this.conns) m.unsubscribe(t);
  }
  /** 发一条消息：往每个连上的中转各发一遍 */
  publish(msg) {
    if (!this.topic) return false;
    const text = JSON.stringify({ ...msg, m: uid(10), from: this.token });
    let sent = 0;
    for (const c of this.conns) { try { if (c.publish(this.topic, text)) sent++; } catch (e) { /* 这个中转刚断 */ } }
    return sent > 0;
  }
  /** 等一条符合条件的消息，超时返回 null */
  waitFor(pred, ms) {
    return new Promise((resolve) => {
      const w = { pred, resolve, timer: 0 };
      w.timer = setTimeout(() => { const i = this.waiters.indexOf(w); if (i >= 0) this.waiters.splice(i, 1); resolve(null); }, ms);
      this.waiters.push(w);
    });
  }
  onText(topic, text) {
    if (topic !== this.topic || text.length > MAX_SIG) return;
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object' || typeof msg.from !== 'string' || typeof msg.m !== 'string') return;
    if (msg.from === this.token || msg.from.length > 32) return; // 自己发的 / 胡乱填的
    if (msg.to && msg.to !== this.token) return; // 发给别人的
    if (this.seen.has(msg.m)) return; // 别的中转已经送过同一条
    this.seen.add(msg.m);
    if (this.seen.size > 300) this.seen.clear();
    for (let i = this.waiters.length - 1; i >= 0; i--) {
      const w = this.waiters[i];
      if (!w.pred(msg)) continue;
      this.waiters.splice(i, 1);
      clearTimeout(w.timer);
      w.resolve(msg);
    }
    if (this.onmessage) this.onmessage(msg);
  }
  close() {
    this.closed = true;
    for (const w of this.waiters) { clearTimeout(w.timer); w.resolve(null); }
    this.waiters.length = 0;
    this.onmessage = null;
    for (const c of this.conns) c.close();
    this.conns.length = 0;
  }
}

/**
 * 一条点对点直连连接（WebRTC）：游戏数据走一条有序、可靠的数据通道，和原来那条 WebSocket 一样用，只是两端是浏览器自己；
 * 另有一条不排序、不重传的探测通道，只用来数丢包。
 */
export class PeerLink {
  /**
   * @param {{ initiator: boolean }} opts  initiator：拨号的一方（客人），自己建数据通道；另一方（房主）等对方建
   */
  constructor({ initiator }) {
    this.pc = new RTCPeerConnection({ iceServers: ICE_SERVERS });
    this.dc = null;
    this.probe = null; // 探测通道：不排序、不重传（丢了的包不会补发），专门用来数丢包
    this.remote = false; // 对方的连接信息（SDP）设好了没有
    this.cands = []; // 对方的候选地址：比连接信息先到的话先存着
    this.timer = 0;
    this.closed = false;
    /** 收到一条消息：onmessage(文本) */
    this.onmessage = null;
    /** 数据通道打开了：onopen() */
    this.onopen = null;
    /** 通道断了（对端离开、网络断了、连接失败都会走到这里）：onclose() */
    this.onclose = null;
    /** 本机新查到一个候选地址，要发给对方：oncandidate(候选) */
    this.oncandidate = null;
    /** 探测通道收到一条消息：onprobe(文本) */
    this.onprobe = null;
    const pc = this.pc;
    // 两条通道：game 走游戏数据（有序、可靠，丢了会重传）；probe 只发带编号的小包，用来数丢包
    if (initiator) {
      this.bind(pc.createDataChannel('game', { ordered: true }));
      this.bindProbe(pc.createDataChannel('probe', { ordered: false, maxRetransmits: 0 }));
    } else pc.ondatachannel = (e) => { if (e.channel.label === 'probe') this.bindProbe(e.channel); else this.bind(e.channel); };
    pc.onicecandidate = (e) => { if (e.candidate && this.oncandidate) this.oncandidate(e.candidate.toJSON()); };
    pc.oniceconnectionstatechange = () => this.watch();
    pc.onconnectionstatechange = () => this.watch();
  }
  bind(dc) {
    this.dc = dc;
    dc.onopen = () => { if (this.onopen) this.onopen(); };
    dc.onmessage = (e) => { if (this.onmessage && typeof e.data === 'string') this.onmessage(e.data); };
    dc.onclose = () => this.down();
    dc.onerror = () => {}; // 出错后通道会自己关掉，走 onclose
  }
  /** 探测通道：它断了只影响丢包统计，不影响游戏，所以不走 down() */
  bindProbe(dc) {
    this.probe = dc;
    dc.onmessage = (e) => { if (this.onprobe && typeof e.data === 'string') this.onprobe(e.data); };
    dc.onclose = () => {};
    dc.onerror = () => {};
  }
  /** 连接状态：彻底失败就关掉；短暂断开先等等（网络抖动常能自己恢复） */
  watch() {
    const pc = this.pc;
    const st = pc.iceConnectionState === 'failed' || pc.connectionState === 'failed' ? 'failed' : pc.iceConnectionState;
    if (st === 'failed' || st === 'closed') { this.down(); return; }
    if (st !== 'disconnected') { clearTimeout(this.timer); this.timer = 0; return; }
    if (!this.timer) this.timer = setTimeout(() => { this.timer = 0; if (this.pc.iceConnectionState === 'disconnected') this.down(); }, 20000);
  }
  down() {
    if (this.closed) return;
    const cb = this.onclose;
    this.close();
    if (cb) cb();
  }
  close() {
    this.closed = true;
    clearTimeout(this.timer);
    const pc = this.pc, dc = this.dc, probe = this.probe;
    this.onmessage = this.onopen = this.onclose = this.oncandidate = this.onprobe = null;
    if (dc) { dc.onopen = dc.onmessage = dc.onclose = dc.onerror = null; try { dc.close(); } catch (e) { /* 已经关了 */ } }
    if (probe) { probe.onmessage = probe.onclose = probe.onerror = null; try { probe.close(); } catch (e) { /* 已经关了 */ } }
    this.probe = null;
    if (pc) { pc.onicecandidate = pc.ondatachannel = pc.oniceconnectionstatechange = pc.onconnectionstatechange = null; try { pc.close(); } catch (e) { /* 已经关了 */ } }
  }
  get ready() { return !!this.dc && this.dc.readyState === 'open'; }
  get probeReady() { return !!this.probe && this.probe.readyState === 'open'; }
  /** 还没发出去的数据量（字节）：堆太多说明对方收不过来 */
  get bufferedAmount() { return this.dc ? this.dc.bufferedAmount : 0; }
  send(text) { if (this.ready) this.dc.send(text); }
  /** 往探测通道发一个包：不会重传，丢了就是丢了 */
  sendProbe(text) { if (this.probeReady) this.probe.send(text); }
  async makeOffer() {
    await this.pc.setLocalDescription(await this.pc.createOffer());
    return this.pc.localDescription;
  }
  async acceptOffer(offer) {
    await this.pc.setRemoteDescription(offer);
    this.remote = true;
    await this.flush();
    await this.pc.setLocalDescription(await this.pc.createAnswer());
    return this.pc.localDescription;
  }
  async acceptAnswer(answer) {
    await this.pc.setRemoteDescription(answer);
    this.remote = true;
    await this.flush();
  }
  /** 对方的候选地址：连接信息还没设好就先存着 */
  async addCandidate(c) {
    if (!c || typeof c.candidate !== 'string') return;
    if (!this.remote) { this.cands.push(c); return; }
    try { await this.pc.addIceCandidate(c); } catch (e) { /* 过期的候选地址：忽略 */ }
  }
  async flush() {
    const list = this.cands;
    this.cands = [];
    for (const c of list) { try { await this.pc.addIceCandidate(c); } catch (e) { /* 过期的候选地址：忽略 */ } }
  }
}

/**
 * 客人：经信令找到房主并拨通直连通道。找不到房主、拨不通都会抛错（带原因）。
 * 握手分两步：先问「这个房间有人吗」（房主应答），再交换连接信息直到数据通道打开。
 * gate：拨号前要等的 Promise（客人页面检测到 VPN 时用来等麦克风授权）；找不到房主时不等待，直接报错。
 */
export async function dial(sig, { tries = 3, gate = null } = {}) {
  // 1) 找房主：隔一会儿问一次，直到有人应答
  let host = null;
  for (let i = 0; i < 6 && !host; i++) {
    sig.publish({ t: 'who' });
    host = await sig.waitFor((m) => m.t === 'here', 2200);
  }
  if (!host) throw new Error('房间不存在，或房主不在线');
  if (host.n >= MAX_ROOM) throw new Error('房间已满');
  if (gate) await gate; // 客人页面检测到 VPN 时：等麦克风授权有了结果再拨号（授权框一直开着就一直等）
  // 2) 拨号：交换连接信息，直到数据通道打开；超时没通就换一条新的重拨
  const to = host.from;
  for (let a = 1; a <= tries; a++) {
    const link = new PeerLink({ initiator: true });
    const opened = new Promise((resolve) => { link.onopen = () => resolve(true); link.onclose = () => resolve(false); });
    link.oncandidate = (c) => sig.publish({ to, t: 'ice', a, c });
    sig.onmessage = (m) => {
      if (m.from !== to || m.a !== a) return; // 上一轮重拨留下的
      if (m.t === 'answer') link.acceptAnswer(m.sdp).catch(() => {});
      else if (m.t === 'ice') link.addCandidate(m.c);
    };
    try { sig.publish({ to, t: 'offer', a, sdp: await link.makeOffer() }); }
    catch (err) { link.close(); continue; }
    if (await Promise.race([opened, sleep(6500).then(() => false)])) { sig.onmessage = null; return link; }
    link.close();
  }
  sig.onmessage = null;
  throw new Error('连不上房主：网络可能不允许两台设备直连');
}

/**
 * 探测本机在公网上的地址：临时建一条连接，问几个 STUN 服务器「我是什么地址」，把答案去重后返回。
 * 网页看不到网卡本身，只能这样间接判断自己是不是走了两条线路上网（开 VPN 时常见）。
 * 一旦能判定为 VPN 就提前结束，最多等 timeout 毫秒；查不到返回空数组。
 */
export function probePublicAddrs({ timeout = 2000 } = {}) {
  const found = new Set();
  if (typeof RTCPeerConnection !== 'function') return Promise.resolve([]);
  let pc;
  try { pc = new RTCPeerConnection({ iceServers: STUN_URLS.map((urls) => ({ urls })) }); } catch (e) { return Promise.resolve([]); }
  return new Promise((resolve) => {
    const finish = () => { clearTimeout(timer); pc.onicecandidate = null; try { pc.close(); } catch (e) { /* 已经关了 */ } resolve([...found]); };
    const timer = setTimeout(finish, timeout);
    pc.onicecandidate = (e) => {
      const c = e.candidate;
      if (!c || c.type !== 'srflx' || !c.address) return;
      found.add(c.address);
      if (looksLikeVpn([...found])) finish();
    };
    try { pc.createDataChannel('probe'); pc.createOffer().then((offer) => pc.setLocalDescription(offer)).catch(finish); } catch (e) { finish(); }
  });
}

/**
 * 纯判断：查到的公网地址里，同一类（IPv4 / IPv6）有两个以上不同的，就认为本机在走 VPN 或多条线路。
 * 一个 IPv4 加一个 IPv6 不算——那是普通的双栈网络。
 */
export function looksLikeVpn(addrs) {
  const v4 = new Set(), v6 = new Set();
  for (const a of Array.isArray(addrs) ? addrs : []) {
    if (typeof a !== 'string' || !a) continue;
    (a.includes(':') ? v6 : v4).add(a);
  }
  return v4.size >= 2 || v6.size >= 2;
}
