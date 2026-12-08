// 联机中转服务端（零依赖，只用 Node 内置模块）：node relay.mjs [端口]  →  http://localhost:8787
// 做三件事：托管 dist/index.html；按房间码建房间 / 加房间；把房间里成员发的消息原样转发给其他成员。
// 不含任何游戏规则——谁是房主、怎么同步，全由浏览器里的游戏自己商量（见 src/net.js）。
import http from 'node:http';
import crypto from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const WS_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';
const MAX_PAYLOAD = 1 << 20; // 单条消息上限 1 MB
const MAX_ROOM = 16; // 一个房间最多多少人
const CODE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789'; // 房间码用的字符：去掉容易看错的 0 / O / 1 / I

/** WebSocket 握手用的应答串：SHA-1(客户端发来的 key + 固定 GUID) 的 base64 */
export function acceptKey(key) {
  return crypto.createHash('sha1').update(key + WS_GUID).digest('base64');
}

/** 把一段数据编码成一个 WebSocket 帧（服务端发出的帧不加掩码）。opcode：1 文本、8 关闭、9 ping、10 pong */
export function encodeFrame(opcode, payload) {
  const data = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), 'utf8');
  const n = data.length;
  let head;
  if (n < 126) { head = Buffer.alloc(2); head[1] = n; }
  else if (n < 65536) { head = Buffer.alloc(4); head[1] = 126; head.writeUInt16BE(n, 2); }
  else { head = Buffer.alloc(10); head[1] = 127; head.writeBigUInt64BE(BigInt(n), 2); }
  head[0] = 0x80 | opcode; // FIN = 1
  return Buffer.concat([head, data]);
}

/**
 * 从 buf 里尽量解析出完整的帧，返回 { frames, rest, ok }：frames 是 [{ fin, opcode, payload }]，rest 是还没拼完整的剩余字节。
 * 客户端发来的帧必须带掩码，不带掩码的、超过 maxPayload 的都判错（ok = false）。
 */
export function decodeFrames(buf, maxPayload = MAX_PAYLOAD) {
  const frames = [];
  let off = 0;
  while (buf.length - off >= 2) {
    const b0 = buf[off], b1 = buf[off + 1];
    const fin = (b0 & 0x80) !== 0, opcode = b0 & 0x0f, masked = (b1 & 0x80) !== 0;
    let len = b1 & 0x7f, p = off + 2;
    if (len === 126) {
      if (buf.length - p < 2) break;
      len = buf.readUInt16BE(p); p += 2;
    } else if (len === 127) {
      if (buf.length - p < 8) break;
      const big = buf.readBigUInt64BE(p);
      if (big > BigInt(maxPayload)) return { frames, rest: buf.subarray(off), ok: false };
      len = Number(big); p += 8;
    }
    if (len > maxPayload) return { frames, rest: buf.subarray(off), ok: false };
    if (!masked) return { frames, rest: buf.subarray(off), ok: false };
    if (buf.length - p < 4) break;
    const mask = buf.subarray(p, p + 4); p += 4;
    if (buf.length - p < len) break;
    const payload = Buffer.allocUnsafe(len);
    for (let i = 0; i < len; i++) payload[i] = buf[p + i] ^ mask[i & 3];
    frames.push({ fin, opcode, payload });
    off = p + len;
  }
  return { frames, rest: buf.subarray(off), ok: true };
}

const clean = (s) => String(s || '').replace(/[<>&"'\u0000-\u001f\u007f]/g, '').trim().slice(0, 16); // 昵称：去掉会破坏界面的字符

/** 建一个中转服务端（返回 http.Server，调用方自己 listen） */
export function createRelay() {
  const rooms = new Map(); // 房间码 → { code, host, members: Map(编号 → 客户端) }
  const clients = new Set();
  let nextId = 1;

  const sendRaw = (c, text) => { if (c.socket.writable && !c.socket.destroyed) c.socket.write(encodeFrame(1, text)); };
  const send = (c, obj) => sendRaw(c, JSON.stringify(obj));
  const announce = (room) => {
    const msg = { t: 'members', code: room.code, host: room.host, list: [...room.members.values()].map((c) => ({ id: c.id, name: c.name, cls: c.cls })) };
    for (const c of room.members.values()) send(c, msg);
  };
  /** 离开房间：人走了通知房间；房主走了房间解散 */
  function leaveRoom(c) {
    const room = c.room;
    if (!room) return;
    c.room = null;
    room.members.delete(c.id);
    if (!room.members.size) { rooms.delete(room.code); return; }
    if (room.host === c.id) {
      for (const o of room.members.values()) { send(o, { t: 'closed', msg: '房主已离开，房间已关闭' }); o.room = null; }
      rooms.delete(room.code);
      return;
    }
    announce(room);
  }
  function newCode() {
    for (;;) {
      let s = '';
      for (let i = 0; i < 4; i++) s += CODE_CHARS[crypto.randomInt(CODE_CHARS.length)];
      if (!rooms.has(s)) return s;
    }
  }
  function onMessage(c, text) {
    let msg;
    try { msg = JSON.parse(text); } catch { return; }
    if (!msg || typeof msg !== 'object') return;
    if (msg.t === 'create') {
      leaveRoom(c);
      const code = newCode();
      c.id = nextId++; c.name = clean(msg.name); c.cls = clean(msg.cls);
      c.room = { code, host: c.id, members: new Map([[c.id, c]]) };
      rooms.set(code, c.room);
      send(c, { t: 'created', code, id: c.id });
      announce(c.room);
    } else if (msg.t === 'join') {
      leaveRoom(c);
      const room = rooms.get(String(msg.code || '').trim().toUpperCase());
      if (!room) { send(c, { t: 'error', msg: '房间不存在' }); return; }
      if (room.members.size >= MAX_ROOM) { send(c, { t: 'error', msg: '房间已满' }); return; }
      c.id = nextId++; c.name = clean(msg.name); c.cls = clean(msg.cls);
      c.room = room; room.members.set(c.id, c);
      send(c, { t: 'joined', code: room.code, id: c.id, host: room.host });
      announce(room);
    } else if (msg.t === 'hello') {
      if (!c.room) return;
      if (msg.name !== undefined) c.name = clean(msg.name);
      if (msg.cls !== undefined) c.cls = clean(msg.cls);
      announce(c.room);
    } else if (msg.t === 'leave') {
      leaveRoom(c);
    } else {
      // 其余消息一律原样转发：发给指定的人（msg.to），或者房间里的其他所有人
      const room = c.room;
      if (!room) return;
      msg.from = c.id; // 发送者由服务端填，客户端不能冒名
      const out = JSON.stringify(msg);
      if (msg.to !== undefined && msg.to !== null) {
        const o = room.members.get(msg.to);
        if (o && o !== c) sendRaw(o, out);
      } else {
        for (const o of room.members.values()) if (o !== c) sendRaw(o, out);
      }
    }
  }

  const server = http.createServer(async (req, res) => {
    const p = new URL(req.url, 'http://x').pathname;
    if (p === '/health') { res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' }).end('ok'); return; }
    if (p === '/favicon.ico') { res.writeHead(204).end(); return; } // 浏览器会自动请求这个图标：没有就安静地回一个空响应，别在控制台留 404
    if (p !== '/' && p !== '/index.html') { res.writeHead(404).end('not found'); return; }
    try {
      const data = await readFile(path.join(root, 'dist/index.html'));
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
      res.end(data);
    } catch {
      res.writeHead(500).end('dist/index.html 还没生成：先运行 node build.mjs');
    }
  });
  server.on('upgrade', (req, socket) => {
    const key = req.headers['sec-websocket-key'];
    if (!key || String(req.headers.upgrade || '').toLowerCase() !== 'websocket') { socket.destroy(); return; }
    socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ' + acceptKey(key) + '\r\n\r\n');
    socket.setNoDelay(true);
    const c = { socket, buf: Buffer.alloc(0), parts: [], id: 0, name: '', cls: '', room: null, seen: Date.now() };
    clients.add(c);
    const close = () => { if (clients.delete(c)) leaveRoom(c); };
    socket.on('data', (d) => {
      c.seen = Date.now();
      c.buf = c.buf.length ? Buffer.concat([c.buf, d]) : d;
      const r = decodeFrames(c.buf);
      c.buf = r.rest;
      if (!r.ok) { socket.destroy(); close(); return; }
      for (const f of r.frames) {
        if (f.opcode === 8) { socket.end(encodeFrame(8, f.payload.subarray(0, 2))); close(); return; } // 关闭：回一个关闭帧
        if (f.opcode === 9) { socket.write(encodeFrame(10, f.payload)); continue; } // ping → pong
        if (f.opcode === 10) continue;
        if (f.opcode === 1 || f.opcode === 0) {
          c.parts.push(f.payload);
          if (!f.fin) continue; // 分片：拼齐了再处理
          const text = Buffer.concat(c.parts).toString('utf8');
          c.parts = [];
          onMessage(c, text);
        }
      }
    });
    socket.on('close', close);
    socket.on('error', close);
  });
  // 心跳：每 15 秒 ping 一次，45 秒没有任何数据就断开（拔网线、关标签页时靠它收尾）
  const timer = setInterval(() => {
    const now = Date.now();
    for (const c of clients) {
      if (now - c.seen > 45000) { c.socket.destroy(); continue; }
      if (c.socket.writable && !c.socket.destroyed) c.socket.write(encodeFrame(9, Buffer.alloc(0)));
    }
  }, 15000);
  server.on('close', () => clearInterval(timer));
  return server;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const port = Number(process.argv[2] || process.env.PORT || 8787);
  createRelay().listen(port, () => console.log('联机中转服务端已启动： http://localhost:' + port + '  （两个浏览器窗口都打开这个地址）'));
}
