// 把原始背景音乐（320 kbps）压成游戏内嵌用的 160 kbps MP3：单文件体积从 +11.6 MB 降到 +5.8 MB（base64 后）
// 用法：node tools/encode-bgm.mjs   （需要先用 afconvert 把原始 mp3 解成 16 位 WAV：afconvert -f WAVE -d LEI16@44100 assets/audio/bgm_original.mp3 tests/out/bgm.wav）
import { Mp3Encoder } from '@breezystack/lamejs';
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const SRC = path.join(root, 'tests/out/bgm.wav');
const OUT = path.join(root, 'assets/audio/bgm.mp3');
const KBPS = 160;

const wav = await readFile(SRC);
// 解析 WAV：找到 fmt 与 data 块
let p = 12, fmt = null, data = null;
while (p + 8 <= wav.length) {
  const id = wav.toString('ascii', p, p + 4), size = wav.readUInt32LE(p + 4);
  if (id === 'fmt ') fmt = { ch: wav.readUInt16LE(p + 10), rate: wav.readUInt32LE(p + 12), bits: wav.readUInt16LE(p + 22) };
  else if (id === 'data') { data = wav.subarray(p + 8, Math.min(wav.length, p + 8 + size)); break; }
  p += 8 + size + (size & 1);
}
if (!fmt || !data || fmt.bits !== 16) throw new Error('需要 16 位 PCM 的 WAV');
const n = Math.floor(data.length / 2 / fmt.ch);
const L = new Int16Array(n), R = new Int16Array(n);
for (let i = 0; i < n; i++) { L[i] = data.readInt16LE(i * 2 * fmt.ch); R[i] = fmt.ch > 1 ? data.readInt16LE(i * 2 * fmt.ch + 2) : L[i]; }

const enc = new Mp3Encoder(2, fmt.rate, KBPS);
const chunks = [];
const BLOCK = 1152 * 100;
for (let i = 0; i < n; i += BLOCK) {
  const buf = enc.encodeBuffer(L.subarray(i, i + BLOCK), R.subarray(i, i + BLOCK));
  if (buf.length) chunks.push(Buffer.from(buf));
}
const tail = enc.flush();
if (tail.length) chunks.push(Buffer.from(tail));
const out = Buffer.concat(chunks);
await writeFile(OUT, out);
console.log(`${path.relative(root, OUT)}  ${(out.length / 1024 / 1024).toFixed(2)} MB  ${fmt.rate} Hz  ${KBPS} kbps  ${(n / fmt.rate).toFixed(1)} s`);
