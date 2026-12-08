// 让 Node 能直接 import 源码里的贴图 / 音效（.jpg / .png / .mp3 / .wav）。
// 用法：node --import ./tests/assets.mjs tests/unit.mjs
import { register } from 'node:module';
register('./assets-hooks.mjs', import.meta.url);
