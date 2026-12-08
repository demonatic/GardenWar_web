// 极简 MQTT 3.1.1 客户端（只做 QoS 0 的订阅与发布），走浏览器自带的 WebSocket。
// 用途：点对点联机的「信令」——两台设备借公共 MQTT 中转交换一次连接信息，之后游戏数据浏览器直连，不再经过它。
// 不依赖任何库：MQTT over WebSocket 的报文格式很简单，这里只实现用到的那几种报文。

const enc = new TextEncoder();
const dec = new TextDecoder();

const cat = (...arrs) => {
  let n = 0;
  for (const a of arrs) n += a.length;
  const out = new Uint8Array(n);
  let o = 0;
  for (const a of arrs) { out.set(a, o); o += a.length; }
  return out;
};
const u16 = (n) => new Uint8Array([(n >> 8) & 255, n & 255]);
/** MQTT 里的字符串：2 字节长度 + UTF-8 */
const utf8 = (s) => { const b = enc.encode(s); return cat(u16(b.length), b); };
/** 剩余长度：每字节低 7 位是数据，最高位表示后面还有字节 */
const varLen = (n) => {
  const out = [];
  do { let b = n % 128; n = Math.floor(n / 128); if (n > 0) b |= 0x80; out.push(b); } while (n > 0);
  return new Uint8Array(out);
};
const packet = (type, body) => cat(new Uint8Array([type]), varLen(body.length), body);
/** 读剩余长度：返回 { len, pos }；字节还没收全返回 null；超过 4 字节返回 false */
const readVarLen = (buf, pos) => {
  let mul = 1, len = 0;
  for (let i = 0; i < 4; i++) {
    if (pos >= buf.length) return null;
    const b = buf[pos++];
    len += (b & 0x7f) * mul;
    if ((b & 0x80) === 0) return { len, pos };
    mul *= 128;
  }
  return false;
};

export class MqttLite {
  /**
   * @param {string} url  wss://主机:端口/mqtt
   * @param {{ clientId?: string, keepalive?: number, timeout?: number }} opts
   */
  constructor(url, opts = {}) {
    this.url = url;
    this.clientId = opts.clientId || ("pvzgw" + Math.random().toString(36).slice(2, 12));
    this.keepalive = opts.keepalive || 30;
    this.timeout = opts.timeout || 8000;
    this.ws = null;
    this.buf = new Uint8Array(0);
    this.pid = 0;
    this.pending = new Map(); // 报文编号 → { resolve, reject }
    this.timer = 0;
    this.closed = false;
    this.connected = false;
    this.openP = null;
    /** 收到一条消息：onmessage(主题, 文本) */
    this.onmessage = null;
    /** 连接意外断开（正常关闭不会触发）：onclose() */
    this.onclose = null;
  }
  get ready() { return this.connected && !!this.ws && this.ws.readyState === 1; }
  /** 打开连接：连上并收到 CONNACK 才算成功 */
  open() {
    if (this.openP) return this.openP;
    this.openP = new Promise((resolve, reject) => {
      let ws, done = false;
      const timer = setTimeout(() => fail("信令服务器连接超时"), this.timeout);
      const fail = (msg) => { if (done) return; done = true; clearTimeout(timer); try { if (ws) ws.close(); } catch (e) { /* 已经关了 */ } reject(new Error(msg)); };
      try { ws = new WebSocket(this.url, "mqtt"); } catch (e) { clearTimeout(timer); reject(new Error("信令服务器地址无效")); return; }
      this.ws = ws;
      ws.binaryType = "arraybuffer";
      ws.onopen = () => {
        // CONNECT：协议名 MQTT、版本 4（3.1.1）、清除会话、保活秒数、客户端编号
        ws.send(packet(0x10, cat(utf8("MQTT"), new Uint8Array([4, 0x02, (this.keepalive >> 8) & 255, this.keepalive & 255]), utf8(this.clientId))));
      };
      ws.onmessage = (e) => {
        const chunk = new Uint8Array(e.data);
        this.buf = this.buf.length ? cat(this.buf, chunk) : chunk;
        for (;;) {
          if (this.buf.length < 2) return;
          const r = readVarLen(this.buf, 1);
          if (r === null) return;
          if (r === false) { fail("信令服务器返回了非法报文"); return; }
          const total = r.pos + r.len;
          if (this.buf.length < total) return;
          const type = this.buf[0] >> 4, flags = this.buf[0] & 15, body = this.buf.subarray(r.pos, total);
          this.buf = this.buf.subarray(total);
          this.onPacket(type, flags, body, () => { if (!done) { done = true; clearTimeout(timer); resolve(); } }, fail);
          if (done) return;
        }
      };
      ws.onerror = () => fail("信令服务器连接失败");
      ws.onclose = () => {
        clearInterval(this.timer);
        const was = this.connected;
        this.connected = false;
        if (!done) { fail("信令服务器连接失败"); return; }
        if (!this.closed && was && this.onclose) this.onclose();
      };
    });
    return this.openP;
  }
  onPacket(type, flags, body, ok, fail) {
    if (type === 2) { // CONNACK
      if (body[1] !== 0) { fail("信令服务器拒绝了连接（代码 " + body[1] + "）"); return; }
      this.connected = true;
      this.timer = setInterval(() => { if (this.ws && this.ws.readyState === 1) this.ws.send(new Uint8Array([0xc0, 0])); }, this.keepalive * 500); // 半周期发一次心跳
      ok();
    } else if (type === 3) { // PUBLISH
      const n = (body[0] << 8) | body[1];
      const topic = dec.decode(body.subarray(2, 2 + n));
      let pos = 2 + n;
      if ((flags >> 1) & 3) pos += 2; // QoS > 0 时带报文编号（我们只订 QoS 0，不会走到）
      if (this.onmessage) this.onmessage(topic, dec.decode(body.subarray(pos)));
    } else if (type === 9) { // SUBACK
      const id = (body[0] << 8) | body[1];
      const p = this.pending.get(id);
      if (!p) return;
      this.pending.delete(id);
      if (body.length > 2 && (body[2] & 0x80)) p.reject(new Error("信令服务器拒绝了订阅")); else p.resolve();
    }
  }
  /** 订阅一个主题（QoS 0） */
  subscribe(topic) {
    if (!this.ready) return Promise.reject(new Error("信令服务器还没连上"));
    const id = (++this.pid & 0xffff) || 1;
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      this.ws.send(packet(0x82, cat(u16(id), utf8(topic), new Uint8Array([0]))));
      setTimeout(() => { if (this.pending.delete(id)) reject(new Error("信令服务器订阅超时")); }, this.timeout);
    });
  }
  /** 取消订阅一个主题（不等对方确认） */
  unsubscribe(topic) {
    if (!this.ready) return;
    const id = (++this.pid & 0xffff) || 1;
    this.ws.send(packet(0xa2, cat(u16(id), utf8(topic))));
  }
  /** 发布一条消息（QoS 0，不保留） */
  publish(topic, text) {
    if (!this.ready) return false;
    this.ws.send(packet(0x30, cat(utf8(topic), enc.encode(text))));
    return true;
  }
  /** 关闭连接（不会触发 onclose） */
  close() {
    this.closed = true;
    clearInterval(this.timer);
    const ws = this.ws;
    this.ws = null; this.connected = false; this.openP = null;
    if (!ws) return;
    ws.onopen = ws.onmessage = ws.onerror = ws.onclose = null;
    try { if (ws.readyState === 1) ws.send(new Uint8Array([0xe0, 0])); } catch (e) { /* 已经关了 */ }
    try { ws.close(); } catch (e) { /* 已经关了 */ }
  }
}
