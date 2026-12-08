// 打包脚本：把 src/main.js（含 three.js）打成单文件 IIFE，内联进 src/index.html 模板，输出 dist/index.html
// 用法：node build.mjs          （压缩）
//       node build.mjs --dev    （不压缩，便于调试）
import { build } from 'esbuild';
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.dirname(fileURLToPath(import.meta.url));
const dev = process.argv.includes('--dev');

const result = await build({
  entryPoints: [path.join(root, 'src/main.js')],
  bundle: true,
  format: 'iife',
  target: 'es2020',
  loader: { '.jpg': 'dataurl', '.png': 'dataurl', '.mp3': 'dataurl', '.wav': 'dataurl' }, // 贴图与背景音乐以 data URL 内联进单文件
  minify: !dev,
  write: false,
  legalComments: 'none',
  logLevel: 'warning',
});
let js = result.outputFiles[0].text;
js = js.replace(/<\/script/gi, '<\\/script');
const tpl = await readFile(path.join(root, 'src/index.html'), 'utf8');
if (!tpl.includes('/*__BUNDLE__*/')) throw new Error('src/index.html 缺少 /*__BUNDLE__*/ 占位符');
for (const k of ['/*__MENU_BG__*/', '/*__BGM__*/', '/*__SETTINGS_KEY__*/']) if (!tpl.includes(k)) throw new Error('src/index.html 缺少 ' + k + ' 占位符');
// 背景音乐：同样内联成 <audio> 的 data URL（位于大脚本之前），页面一打开就能开始播放；
// 设置存储键从 src/main.js 里读出来，内联脚本据此按上次保存的音量播放
const bgm = await readFile(path.join(root, 'assets/audio/bgm.mp3'));
const bgmUrl = 'data:audio/mpeg;base64,' + bgm.toString('base64');
const km = /const KEY = ('[^']*')/.exec(await readFile(path.join(root, 'src/main.js'), 'utf8'));
if (!km) throw new Error('src/main.js 里找不到设置存储键');
// 入口主视觉直接内联进 <head> 的样式：15 MB 的脚本还在解析时，加载页第一帧就能显示背景图（不再依赖脚本执行）
const bg = await readFile(path.join(root, 'assets/ui/menu_bg.jpg'));
const bgCss = ':root{--menu-bg:url(data:image/jpeg;base64,' + bg.toString('base64') + ')}';
const html = tpl.replace('/*__MENU_BG__*/', () => bgCss).replace('/*__BGM__*/', () => bgmUrl).replace('/*__SETTINGS_KEY__*/', () => km[1]).replace('/*__BUNDLE__*/', () => js);
await mkdir(path.join(root, 'dist'), { recursive: true });
await writeFile(path.join(root, 'dist/index.html'), html);
console.log('dist/index.html  ' + (html.length / 1024).toFixed(0) + ' KB' + (dev ? '  (dev)' : ''));
