// 由 tests/assets.mjs 注册的模块加载钩子：把 .jpg / .png / .mp3 / .wav 的 import 变成「默认导出 data URL」的小模块，
// 和 build.mjs 的 dataurl loader 行为一致，这样测试脚本可以直接 import 源码（不必先打包）。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';

const MIME = { jpg: 'image/jpeg', png: 'image/png', mp3: 'audio/mpeg', wav: 'audio/wav' };

export async function load(url, context, nextLoad) {
  const m = /^file:.*\.(jpg|png|mp3|wav)$/.exec(url);
  if (!m) return nextLoad(url, context);
  const data = await readFile(fileURLToPath(url));
  const src = 'export default ' + JSON.stringify('data:' + MIME[m[1]] + ';base64,' + data.toString('base64')) + ';';
  return { format: 'module', source: src, shortCircuit: true };
}
