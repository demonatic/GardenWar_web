// 入口：创建设置、主菜单、暂停与结算界面，并把输入事件接到游戏上
import { Game } from './game.js';
import { CLASSES, TEAMS, uiClasses } from './classes.js';
import { loadTextures } from './tex.js';
import { ClassPreview } from './preview.js';
import { buildRig } from './rigs.js';
import { classDetail } from './hud.js';
import { PORTRAITS } from './portraits.js';
import { PhotoMode } from './photo.js';
import { Net, cleanName, ROOM_DEFAULT } from './net.js';
import { probePublicAddrs, looksLikeVpn } from './p2p.js';

async function boot() {
  const $ = (id) => document.getElementById(id);
  // ---------- 加载进度 ----------
  // 各阶段占的百分比按实测耗时分配：场景构建约 2 秒、贴图解码约 0.7 秒、着色器编译随显卡差别最大（快的 0.3 秒，慢的几秒）
  const LOAD = { tex: [0, 18], world: [18, 80], sys: [80, 83], match: [83, 86], shader: [86, 100] };
  const ldBar = $('loading').querySelector('.ld-bar i'), ldTxt = $('loading').querySelector('.ld-txt'), ldPct = $('loading').querySelector('.ld-pct');
  /** 让出一帧：等浏览器把刚改的加载页画出来再继续。页面在后台时没有帧可画，直接继续；这一帧迟迟不来（窗口被挡住等）也不能卡住加载 */
  const paint = () => new Promise((r) => {
    if (document.visibilityState !== 'visible') return r();
    let done = false;
    const fin = () => { if (!done) { done = true; r(); } };
    requestAnimationFrame(() => setTimeout(fin, 0));
    setTimeout(fin, 120);
  });
  let ldMax = 0, ldText = '', ldShown = -1;
  /** 更新加载页：key 阶段的进度 f（0~1）、当前在做什么（label）、可选的细节（detail）。返回的 Promise 在这一帧画完后完成 */
  const stage = (key, f, label, detail = '') => {
    const [a, b] = LOAD[key];
    ldMax = Math.max(ldMax, a + (b - a) * Math.min(1, Math.max(0, f || 0))); // 只增不减：预编译补第二轮时会从头再报一次
    const text = label + (detail ? ' ' + detail : ''), pct = Math.round(ldMax);
    if (text === ldText && pct === ldShown) return Promise.resolve(); // 没有变化就不用让出帧
    ldText = text; ldShown = pct;
    ldTxt.textContent = text;
    ldPct.textContent = pct + '%';
    ldBar.style.width = ldMax.toFixed(1) + '%';
    return paint();
  };
  // 入口主视觉（内嵌的生成图）由构建脚本直接写进 <head> 的样式里（--menu-bg）：脚本还没解析完，加载页第一帧就有背景图
  // 先把内嵌的贴图解码好再创建场景：地面不会出现「先无贴图、后突然出现」的闪变
  await stage('tex', 0, '解码贴图');
  try { await loadTextures((done, total) => stage('tex', done / total, '解码贴图', done + ' / ' + total)); } catch (err) { console.warn('贴图解码失败，改用程序化贴图', err); }
  const KEY = 'sprout-strike-settings-v1';
  const DEF = { sens: 1, volume: 0.7, music: 0.7 * 2 / 3, quality: 'high', difficulty: 'normal', teamSize: 5, mode: 'tdm', classId: 'puff', ultRate: 2, hpMul: 1, adaptive: false, msaa: 0, time: 'day' };
  const MODE_INFO = {
    tdm: { icon: '⚔️', name: '团队死斗', desc: '两队正面对决，短时间内连杀得分更高，率先达到分数的队伍获胜', meta: '约 10–11 分钟 · 无限重生' },
    conquest: { icon: '🚩', name: '据点争夺', desc: '占领并守住 A / B / C 三个据点，占领越多得分越快', meta: '8 分钟 · 无限重生' },
    garden: { icon: '🌳', name: '花园保卫', desc: '僵尸从街道一波波涌来，守住生命之树撑过 6 波进攻', meta: '6 波 · 仅植物阵营' },
  };

  const settings = { ...DEF };
  let stored = {};
  try { stored = JSON.parse(localStorage.getItem(KEY) || '{}') || {}; } catch (e) { /* 无本地存储时用默认值 */ }
  Object.assign(settings, stored);
  if (!MODE_INFO[settings.mode]) settings.mode = DEF.mode;
  if (settings.time !== 'night') settings.time = 'day'; // 时间只有「白天 / 夜晚」两档
  if (!CLASSES[settings.classId] || CLASSES[settings.classId].boss) settings.classId = DEF.classId;
  if (![1, 2, 4].includes(+settings.ultRate)) settings.ultRate = DEF.ultRate; // 大招充能速度只有 x1 / x2 / x4 三档
  if (![1, 2, 4].includes(+settings.hpMul)) settings.hpMul = DEF.hpMul; // 人物生命倍率只有 x1 / x2 / x4 三档
  // 分辨率：原生像素的 50% / 75% / 100%，默认 100%，与画质无关。
  // 只有玩家自己点过「分辨率」（settings.resPicked）才认存下来的档位：旧版本首次访问时会按画质档自动换算一个档位写进本地存储，
  // 不加这个标记的话，那些自动换算出来的 50% / 75% 会一直压着已经访问过的玩家。
  if (!settings.resPicked) settings.res = 1;
  // 自适应分辨率：默认关。只有玩家自己开过（存下来的就是 true）才算开——旧版本没有这一项，存下来的设置里也没有它。
  settings.adaptive = settings.adaptive === true;
  // 抗锯齿（MSAA）：关 / 2× / 4× 三档，默认关——只对走完后处理的「高 / 超高」有效；「中 / 低」直接画到画布，用的是画布自带的抗锯齿
  if (![0, 2, 4].includes(+settings.msaa)) settings.msaa = DEF.msaa;
  // 设置版本：改了默认值就 +1，并在 RESET 里列出要跟着重置的项。旧版本存下来的设置会一直压着新的默认值
  // （每次开局都会把整份设置存一遍），所以版本号对不上时把这几项重置成默认值一次；之后玩家自己改的值照常保存。
  // 画质默认一直是「高」，这里一并重置是为了让之前在菜单里选过别的档位的玩家也回到「高」。
  // 音乐默认音量调成原来 0.7 的三分之二：同样只重置一次（之前把音乐调到别的音量的玩家也会被带回默认一次）。
  const SETTINGS_VER = 2, RESET = ['quality', 'msaa', 'ultRate', 'music'];
  if (stored.ver !== SETTINGS_VER) for (const k of RESET) settings[k] = DEF[k];
  settings.ver = SETTINGS_VER;
  const save = () => { try { localStorage.setItem(KEY, JSON.stringify(settings)); } catch (e) { /* 忽略 */ } };

  const game = await Game.create($('game'), settings, (key, label, f) => stage(key, f, label));
  window.__game = game;
  const ui = { mode: settings.mode, classId: settings.classId };
  // 职业形象预览（独立的小渲染器；创建失败就隐藏，不影响菜单）
  let preview = null;
  try { preview = new ClassPreview($('clsPreview')); window.__preview = preview; } catch (e) { $('clsPrev').classList.add('hidden'); console.warn('职业预览不可用', e); }

  // ---------- 主菜单 ----------

  function buildMenu() {
    $('modeList').innerHTML = Object.keys(MODE_INFO).map((id) => {
      const m = MODE_INFO[id];
      return '<button class="mc" data-id="' + id + '"><span class="mi">' + m.icon + '</span><span class="mx"><b>' + m.name + '</b><span>' + m.desc + '</span><em>' + m.meta + '</em></span></button>';
    }).join('');
    // 卡片封面用职业头像（和游戏内左上角同一张），没有头像的职业退回 emoji 图标；头像地址在脚本里赋值，不重复写进页面
    $('classGrid').innerHTML = uiClasses().map((c) =>
      '<button class="cc ' + c.team + '" data-id="' + c.id + '"><span class="ci">' + (PORTRAITS[c.id] ? '<img alt="" decoding="async">' : c.icon) + '</span><b>' + c.short + '</b><span class="cr">' + c.role + '</span></button>').join('');
    $('modeList').querySelectorAll('.mc').forEach((b) => b.addEventListener('click', () => { ui.mode = b.dataset.id; refreshMenu(); click(); }));
    $('classGrid').querySelectorAll('.cc').forEach((b) => {
      const face = PORTRAITS[b.dataset.id];
      if (face) b.querySelector('img').src = face;
      b.addEventListener('click', () => {
        if (b.classList.contains('off')) return;
        ui.classId = b.dataset.id; refreshMenu(); click();
      });
    });
  }
  function refreshMenu() {
    const garden = ui.mode === 'garden';
    if (garden && CLASSES[ui.classId].team !== 'plants') ui.classId = 'puff';
    $('modeList').querySelectorAll('.mc').forEach((b) => b.classList.toggle('sel', b.dataset.id === ui.mode));
    $('classGrid').querySelectorAll('.cc').forEach((b) => {
      b.classList.toggle('sel', b.dataset.id === ui.classId);
      b.classList.toggle('off', garden && CLASSES[b.dataset.id].team !== 'plants');
    });
    // 详情：头像与阵营色（植物绿 / 僵尸紫）跟着所选职业走；标题开头的 emoji 换成头像
    const cls = CLASSES[ui.classId], d = $('classDetail');
    d.innerHTML = classDetail(cls);
    d.dataset.team = cls.team;
    $('clsPrev').dataset.team = cls.team;
    const h3 = d.querySelector('h3');
    if (h3 && h3.firstChild && h3.firstChild.nodeType === 3 && PORTRAITS[cls.id]) {
      h3.firstChild.nodeValue = h3.firstChild.nodeValue.replace(/^\S+\s+/, '');
      const im = new Image(); im.alt = ''; im.className = 'face'; im.src = PORTRAITS[cls.id];
      h3.insertBefore(im, h3.firstChild);
    }
    if (preview) preview.show(ui.classId);
  }
  function click() { game.audio.init(); game.audio.play('ui'); }

  // ---------- 设置控件 ----------
  function seg(id, get, set) {
    const el = $(id);
    const refresh = () => el.querySelectorAll('button').forEach((b) => b.classList.toggle('on', b.dataset.v === String(get())));
    el.querySelectorAll('button').forEach((b) => b.addEventListener('click', () => { set(b.dataset.v); refresh(); click(); }));
    refresh();
    return refresh;
  }
  /** 把滑块的进度比例写进 CSS 变量 --r（轨道左侧的绿色填充靠它画） */
  function fill(el) { el.style.setProperty('--r', (el.value - el.min) / (el.max - el.min)); }
  function slider(id, label, get, set, fmt) {
    const el = $(id), lb = $(label);
    el.value = get(); lb.textContent = fmt(+el.value); fill(el);
    el.addEventListener('input', () => { set(+el.value); lb.textContent = fmt(+el.value); fill(el); });
  }
  const refreshDiff = seg('segDiff', () => settings.difficulty, (v) => { settings.difficulty = v; save(); });
  seg('segTime', () => settings.time, (v) => { settings.time = v; save(); game.setNight(v === 'night'); $('menu').classList.toggle('night', v === 'night'); }); // 白天 / 夜晚：菜单背景跟着压成夜色（背景是固定截图），开局后才是真正的夜晚地图
  const refreshSize = seg('segSize', () => settings.teamSize, (v) => { settings.teamSize = +v; save(); });
  seg('segUlt', () => settings.ultRate, (v) => { settings.ultRate = +v; save(); }); // 大招充能速度：改了立刻生效（对局中也能改）
  seg('segHp', () => settings.hpMul, (v) => { settings.hpMul = +v; save(); }); // 人物生命倍率：角色按出生时的倍率定血量上限，下一局起生效
  const refreshQ1 = seg('segQuality', () => settings.quality, (v) => { settings.quality = v; game.setQuality(v); save(); refreshQ2(); });
  const refreshQ2 = seg('pQuality', () => settings.quality, (v) => { settings.quality = v; game.setQuality(v); save(); refreshQ1(); });
  const pickRes = (v) => { settings.res = +v; settings.resPicked = true; game.setRes(+v); save(); }; // 点过才算数（见文件开头的说明）
  const refreshR1 = seg('segRes', () => settings.res, (v) => { pickRes(v); refreshR2(); });
  const refreshR2 = seg('pRes', () => settings.res, (v) => { pickRes(v); refreshR1(); });
  const pickAdapt = (v) => { settings.adaptive = v === '1'; game.setAdaptive(settings.adaptive); save(); }; // 关掉时立刻回到满分辨率
  const refreshA1 = seg('segAdapt', () => (settings.adaptive ? 1 : 0), (v) => { pickAdapt(v); refreshA2(); });
  const refreshA2 = seg('pAdapt', () => (settings.adaptive ? 1 : 0), (v) => { pickAdapt(v); refreshA1(); });
  const pickMsaa = (v) => { settings.msaa = +v; game.setMsaa(+v); save(); };
  const refreshM1 = seg('segMsaa', () => settings.msaa, (v) => { pickMsaa(v); refreshM2(); });
  const refreshM2 = seg('pMsaa', () => settings.msaa, (v) => { pickMsaa(v); refreshM1(); });
  slider('vol', 'volV', () => settings.volume, (v) => { settings.volume = v; game.audio.setVolume(v); save(); }, (v) => Math.round(v * 100) + '%');
  slider('mus', 'musV', () => settings.music, (v) => { settings.music = v; game.audio.setMusicVolume(v); save(); }, (v) => Math.round(v * 100) + '%');
  slider('sens', 'sensV', () => settings.sens, (v) => { settings.sens = v; game.player.sens = v; save(); }, (v) => v.toFixed(2));
  slider('pVol', 'pVolV', () => settings.volume, (v) => { settings.volume = v; game.audio.setVolume(v); $('vol').value = v; $('volV').textContent = Math.round(v * 100) + '%'; fill($('vol')); save(); }, (v) => Math.round(v * 100) + '%');
  slider('pMus', 'pMusV', () => settings.music, (v) => { settings.music = v; game.audio.setMusicVolume(v); $('mus').value = v; $('musV').textContent = Math.round(v * 100) + '%'; fill($('mus')); save(); }, (v) => Math.round(v * 100) + '%');
  slider('pSens', 'pSensV', () => settings.sens, (v) => { settings.sens = v; game.player.sens = v; $('sens').value = v; $('sensV').textContent = v.toFixed(2); fill($('sens')); save(); }, (v) => v.toFixed(2));
  game.audio.setMusicVolume(settings.music);

  // ---------- 流程 ----------
  function start() {
    game.audio.init();
    if (net.role === 'host') { hostStart(); return; } // 联机：房主开一局 / 重开一局，名单与站位发给客人
    if (net.role === 'guest') return; // 联机：客人只能等房主开局
    settings.mode = ui.mode; settings.classId = ui.classId; save();
    $('menu').classList.add('hidden'); $('end').classList.add('hidden'); $('pause').classList.add('hidden');
    game.startMatch({ mode: ui.mode, classId: ui.classId, difficulty: settings.difficulty, teamSize: settings.teamSize, night: settings.time === 'night' });
    game.input.lock();
    // 模式与目标的播报放在开场镜头结束、所有人开始行动的那一刻（排不出开场镜头时立即播报）
    const m = MODE_INFO[ui.mode];
    game.onIntroEnd = () => game.announce(m.name, ui.mode === 'garden' ? '守住生命之树，击退 6 波僵尸' : ui.mode === 'conquest' ? '占领并守住 A / B / C 据点' : '率先达到击杀数的队伍获胜', 3.2);
    if (!game.introPending) game.endIntro();
  }
  function pause(v) {
    if (game.state !== 'playing' || game.over) return;
    // 联机对局不暂停：房主那边的模拟照常跑，客人这边的画面也照常跑；按 Esc 只是开菜单，并告诉房主「我不动了」
    const online = net.role === 'host' || net.role === 'guest';
    game.paused = v && !online;
    $('pause').classList.toggle('hidden', !v);
    $('pauseTitle').textContent = online ? '菜单' : '已暂停';
    if (v) { game.input.unlock(); net.sendIdle(); } else game.input.lock();
  }
  function toMenu() {
    net.leave(); // 联机：离开房间（房主走了房间解散；客人走了由电脑接管他的位置）
    $('pause').classList.add('hidden'); $('end').classList.add('hidden'); $('menu').classList.remove('hidden');
    $('shotBtn').classList.remove('hidden'); $('restartBtn').classList.remove('hidden'); $('againBtn').classList.remove('hidden');
    game.input.unlock();
    game.restartAttract();
  }
  // 左栏：模式面板、「开始战斗」「联机对战」上下排在一列（按钮原来在底栏最底下，离模式选择太远）。
  // 只有左栏是「面板 + 按钮」几项，所以把它们包进一个 .mcol；中间和右边两栏仍由 .mgrid 直接撑满
  { const sec = document.querySelector('#menu .mgrid > section'), col = document.createElement('div'); col.className = 'mcol'; sec.before(col); col.append(sec, $('startBtn'), $('netBtn')); }
  // 「联机对战」和「开始战斗」一样大：字号、行高、内边距已经相同，但联机按钮的文字多一个图标，按内容算会宽出三十多像素；
  // 所以量「开始战斗」的实际宽度，套到联机按钮上（窗口大小或字号变化时自动跟着变）
  { const a = $('startBtn'), b = $('netBtn');
    const sync = () => { const w = a.getBoundingClientRect().width; if (w > 0) b.style.width = w + 'px'; };
    sync(); if (typeof ResizeObserver !== 'undefined') new ResizeObserver(sync).observe(a); }
  $('startBtn').addEventListener('click', start);
  $('fsBtn').addEventListener('click', () => { if (document.fullscreenElement) document.exitFullscreen(); else if (document.documentElement.requestFullscreen) document.documentElement.requestFullscreen().catch(() => {}); });
  setInterval(() => {
    const show = game.state === 'playing' && !game.paused && !game.over && !game.input.locked && !game.testMode && !game.hud.pickOpen && !game.player.view.active && !game.player.intro && $('pause').classList.contains('hidden');
    $('lockhint').classList.toggle('hidden', !show);
  }, 250);
  $('resumeBtn').addEventListener('click', () => pause(false));
  $('restartBtn').addEventListener('click', start);
  $('quitBtn').addEventListener('click', toMenu);
  $('againBtn').addEventListener('click', start);
  $('menuBtn').addEventListener('click', toMenu);

  // ---------- 联机 ----------
  const netPanel = $('net');
  /** 面板里的提示行（红字）。两段拼在一起显示：报错（netErrText）和 VPN 提示（vpnHint），各清各的 */
  let vpnHint = '', netErrText = ''; // vpnHint：正在显示的 VPN 提示；netErrText：正在显示的报错
  function netRender() {
    const text = [netErrText, vpnHint].filter(Boolean).join('。');
    const el = $('netMsg'); el.textContent = text; el.classList.toggle('bad', !!text);
  }
  /** 换掉报错（空串 = 清掉） */
  function netMsg(text) { netErrText = text || ''; netRender(); }
  /** 换掉 VPN 提示（空串 = 清掉）。客人已经在房间里就不再提示：连接已经通了，提示没有意义 */
  function setVpnHint(text) { vpnHint = text && !(net.role === 'guest' && net.state !== 'off') ? text : ''; netRender(); }
  /** 联机面板里填的昵称（没填就是空串） */
  function netName() { return cleanName($('netName').value); }
  /** 本机在房间里选的出生角色：点阵营里的哪张卡片就是哪个（它决定阵营）；没选就是空串 */
  let netCls = '';
  /** 房间页当前能不能开始（所有人都选了角色、每边人数都没超）：每次刷新面板时重算 */
  let netReady = false;
  /** 这个职业在当前模式下能不能选：花园保卫只有植物阵营 */
  const roomOk = (id, room) => { const c = CLASSES[id]; return !!c && !c.boss && !(room.mode === 'garden' && c.team !== 'plants'); };
  /** 阵营与出生角色：植物在左、僵尸在右，各列出本阵营的角色。点一张卡片就是选这个阵营、这个出生角色 */
  function buildNetTeams() {
    const wrap = $('netTeams');
    for (const col of wrap.querySelectorAll('.nt')) {
      col.querySelector('.ntl').innerHTML = uiClasses(col.dataset.team).map((c) => {
        const face = PORTRAITS[c.id];
        return '<button class="nk" data-id="' + c.id + '"><span>' + (face ? '<img alt="" decoding="async">' : c.icon) + '</span><b>' + c.short + '</b><em>' + c.role + '</em></button>';
      }).join('');
      for (const b of col.querySelectorAll('.nk')) {
        const face = PORTRAITS[b.dataset.id];
        if (face) b.querySelector('img').src = face;
        b.addEventListener('click', () => pickNet(b.dataset.id));
      }
    }
  }
  /** 在房间里点了一张角色卡片：选这个阵营、这个出生角色（人数已经满了的阵营选不了） */
  function pickNet(id) {
    const room = net.room || ROOM_DEFAULT, c = CLASSES[id];
    if (net.state === 'off' || !c) return;
    if (!roomOk(id, room)) { netMsg('花园保卫只能选植物阵营的角色'); return; }
    if (id !== netCls) {
      let n = 0, mine = false;
      for (const m of net.members.values()) {
        if (!roomOk(m.cls, room) || CLASSES[m.cls].team !== c.team) continue;
        n++; if (m.id === net.id) mine = true;
      }
      if (!mine && n >= room.teamSize) { netMsg(TEAMS[c.team].name + '阵营已经满员（' + room.teamSize + ' 人），选另一阵营吧'); return; }
      netCls = id;
      net.pick(id); // 告诉房主，房主把新名单广播给房间里的所有人
    }
    click(); netMsg(''); refreshNet();
  }
  /** 按房间里的名单刷新面板：第一页只填昵称与房间码；进了房间显示房间码、房间设置（房主可改）、左右两栏——
   *  每栏上面是这一方的人（带头像，自己高亮，空位是电脑），下面是本阵营的角色卡片 */
  function refreshNet() {
    const inRoom = net.state !== 'off', room = net.room || ROOM_DEFAULT;
    netPanel.classList.toggle('room', inRoom);
    $('netSetup').classList.toggle('hidden', inRoom);
    $('netRoom').classList.toggle('hidden', !inRoom);
    $('netGo').classList.toggle('hidden', net.role !== 'host');
    $('netWait').classList.toggle('hidden', net.role !== 'guest');
    if (!inRoom) { netCls = ''; netReady = false; return; }
    $('netCodeShow').textContent = net.code;
    const host = net.role === 'host', garden = room.mode === 'garden', cap = room.teamSize;
    for (const [id, key] of [['netMode', 'mode'], ['netSize', 'teamSize'], ['netDiff', 'difficulty']]) {
      for (const b of $(id).querySelectorAll('button')) { b.classList.toggle('on', b.dataset.v === String(room[key])); b.disabled = !host; }
    }
    // 名单：选了角色的人按阵营进左右两栏；没选的人（以及花园模式里选了僵尸的人）单列在提示行里
    const sides = { plants: [], zombies: [] }, waiting = [];
    for (const m of net.members.values()) (roomOk(m.cls, room) ? sides[CLASSES[m.cls].team] : waiting).push(m);
    if (!net.members.has(net.id)) waiting.push({ id: net.id, name: netName() || '玩家' }); // 名单还没同步回来
    const row = (m) => {
      const c = CLASSES[m.cls];
      return '<li class="' + (m.id === net.id ? 'me' : '') + '" data-id="' + c.id + '"><span class="f">' + (PORTRAITS[c.id] ? '<img alt="" decoding="async">' : c.icon) + '</span><b>' + (cleanName(m.name) || '玩家') + '</b><em>' + c.name + (m.id === net.hostId ? ' · 房主' : '') + '</em></li>';
    };
    const fill = (id, list) => {
      const rows = list.map(row);
      for (let i = list.length; i < cap; i++) rows.push('<li class="bot"><span class="f">🤖</span><b>电脑</b><em>随机角色</em></li>'); // 人数不够的位置由电脑补
      $(id).innerHTML = rows.join('');
    };
    fill('netListP', sides.plants);
    if (garden) $('netListZ').innerHTML = '<li class="note">僵尸由电脑按波次进攻</li>';
    else fill('netListZ', sides.zombies);
    for (const li of $('netRoom').querySelectorAll('li[data-id]')) { const face = PORTRAITS[li.dataset.id]; if (face) li.querySelector('img').src = face; }
    // 卡片：自己选的那张描白边、自己那一栏亮起；花园保卫里僵尸的卡片不能点
    const mine = roomOk(netCls, room) ? netCls : '';
    const wrap = $('netTeams');
    wrap.classList.toggle('has', !!mine);
    for (const col of wrap.querySelectorAll('.nt')) {
      const team = col.dataset.team, off = garden && team !== 'plants';
      col.classList.toggle('sel', !!mine && CLASSES[mine].team === team);
      for (const b of col.querySelectorAll('.nk')) { b.classList.toggle('cur', b.dataset.id === mine); b.classList.toggle('off', off); }
    }
    // 提示行：谁还没选、哪一边超员；都就绪了房主才能开始
    const over = ['plants', 'zombies'].filter((t) => sides[t].length > cap);
    const others = waiting.filter((m) => m.id !== net.id).map((m) => cleanName(m.name) || '玩家');
    const hint = $('netHint');
    if (over.length) { hint.textContent = TEAMS[over[0]].name + '阵营超过 ' + cap + ' 人：让其中一位改选另一阵营，或把队伍人数调大'; hint.classList.add('bad'); }
    else if (waiting.some((m) => m.id === net.id)) { hint.textContent = '请在下方选择你的阵营和出生角色' + (others.length ? '；等待 ' + others.join('、') + ' 选择' : ''); hint.classList.remove('bad'); }
    else if (others.length) { hint.textContent = '等待 ' + others.join('、') + ' 选择阵营和角色'; hint.classList.remove('bad'); }
    else { hint.textContent = host ? '全员已就绪，可以开始战斗' : '全员已就绪，等待房主开始'; hint.classList.remove('bad'); }
    netReady = !over.length && !waiting.length;
    $('netGo').disabled = !netReady;
  }
  /** 进对局：收起菜单与面板。联机对局里没有暂停，截图模式用不了；客人不能自己重开。cfg 是这一局的设置（用来播报模式与目标） */
  function enterMatch(cfg) {
    game.audio.init();
    game.paused = false;
    $('menu').classList.add('hidden'); $('end').classList.add('hidden'); $('pause').classList.add('hidden'); netPanel.classList.add('hidden');
    $('shotBtn').classList.add('hidden');
    $('restartBtn').classList.toggle('hidden', net.role === 'guest');
    $('againBtn').classList.toggle('hidden', net.role === 'guest');
    game.input.lock();
    const id = cfg && cfg.mode, m = MODE_INFO[id] || MODE_INFO.tdm;
    game.announce(m.name, id === 'garden' ? '守住生命之树，击退 6 波僵尸' : id === 'conquest' ? '占领并守住 A / B / C 据点' : '率先达到击杀数的队伍获胜', 3.2);
  }
  /** 房主开一局：人类玩家按各自选的角色分阵营，其余位置由电脑补齐 */
  function hostStart() {
    const ch = game.player.ch, lobby = net.state !== 'match', room = net.room || ROOM_DEFAULT;
    // 对局中重开：沿用当前职业；在大厅里开局：用房间里选的出生角色（所有人都选好、每边人数都没超才能开）
    if (lobby && (!netReady || !roomOk(netCls, room))) { netMsg('还不能开始：' + $('netHint').textContent); netPanel.classList.remove('hidden'); refreshNet(); return; }
    net.hostStart({ classId: lobby || !ch ? netCls : ch.classId, mode: room.mode, teamSize: room.teamSize, difficulty: room.difficulty });
    enterMatch({ mode: room.mode });
  }
  const net = new Net(game, {
    onChange: refreshNet,
    onError: (msg) => netMsg(msg),
    onStart: (cfg) => enterMatch(cfg),
    onClosed(msg, was) {
      if (was === 'match') toMenu(); // 对局中掉线：回到主菜单
      netPanel.classList.remove('hidden');
      netMsg(msg);
    },
  });
  game.net = net;
  // 关页面等于离开房间：房主走了房间解散，客人走了由电脑接管他的位置
  addEventListener('pagehide', () => net.leave());
  let netBusy = false; // 连接中：不让连点把连接开两次
  /** 跑一次开房 / 加房间：出错就把报错显示在提示行。客人进房成功后清掉 VPN 提示（连接已经通了） */
  const netRun = async (fn, guest = false) => { if (netBusy) return; netBusy = true; netMsg(''); try { await fn(); if (guest) setVpnHint(''); } catch (err) { netMsg(err.message); } finally { netBusy = false; } };
  buildNetTeams();
  refreshNet();
  /** 房间设置：只有房主能改，改完广播给客人 */
  const roomSeg = (id, key, num) => {
    for (const b of $(id).querySelectorAll('button')) b.addEventListener('click', () => {
      if (net.role !== 'host' || !net.room) return;
      const v = num ? +b.dataset.v : b.dataset.v;
      if (net.room[key] === v) return;
      net.setRoom({ [key]: v }); click(); netMsg('');
    });
  };
  roomSeg('netMode', 'mode', false); roomSeg('netSize', 'teamSize', true); roomSeg('netDiff', 'difficulty', false);
  $('netBtn').addEventListener('click', () => { click(); netMsg(''); netPanel.classList.remove('hidden'); refreshNet(); if (net.state === 'off') $('netName').focus(); });
  $('netBack').addEventListener('click', () => { click(); netPanel.classList.add('hidden'); });
  /** 开房间 / 加房间前的检查：先填昵称；加入还要填房间码。通过了返回昵称，没通过返回空串 */
  function netCheck(join) {
    const name = netName();
    if (!name) { netMsg('请先输入昵称'); $('netName').focus(); return ''; }
    if (join && !$('netCode').value.trim()) { netMsg('请先填写房间码'); $('netCode').focus(); return ''; }
    return name;
  }
  /**
   * 点「创建房间」（房主）或「加入房间」（客人）时跑：检测到 VPN 就提示必须申请麦克风权限，并立刻弹出浏览器的授权框。
   * 原因：开 VPN 时，浏览器在网页没有麦克风权限的情况下只把默认路由那张网卡交给网页——房主那边，客人拿不到房主的局域网地址、连不上；
   * 客人那边，客人只会拿到自己的隧道地址，房主的回包到不了客人。拿到麦克风权限后浏览器才会报出全部网卡。
   * 授权只是为了这个：拿到后立刻停掉音轨，不录音。
   * 探测和开房 / 找房主同时进行，不拖慢开房；客人的拨号会等授权有了结果再开始（授权框一直开着就一直等）。
   */
  async function vpnCheck(guest) {
    const must = '检测到 VPN：' + (guest ? '客人也' : '房主') + '必须申请麦克风权限';
    let granted = false;
    try { granted = (await navigator.permissions.query({ name: 'microphone' })).state === 'granted'; } catch (e) { /* 不支持查询：当作没授权 */ }
    if (granted) { setVpnHint(''); return; }
    let addrs = [];
    try { addrs = await probePublicAddrs(); } catch (e) { /* 探测失败：当作没检测到 */ }
    if (!looksLikeVpn(addrs)) { setVpnHint(''); return; }
    setVpnHint(must + (guest ? '，否则房主连不上你' : '，否则客人连不上'));
    const md = navigator.mediaDevices;
    if (!md || !md.getUserMedia) { setVpnHint(must + '，但当前页面不是 https 或本地文件，浏览器不给麦克风授权；请改用 https 打开，或关掉 VPN'); return; }
    try {
      const stream = await md.getUserMedia({ audio: true });
      stream.getTracks().forEach((t) => t.stop()); // 不录音
      setVpnHint('');
    } catch (err) {
      setVpnHint(must + '。请在地址栏左侧图标里把「麦克风」改成允许' + (guest ? '后重新加入' : '') + '，或关掉 VPN');
    }
  }
  $('netCreate').addEventListener('click', () => {
    const name = netCheck(false);
    if (!name) return;
    vpnCheck(false);
    netRun(() => net.create(name, '', { mode: 'tdm', teamSize: settings.teamSize, difficulty: settings.difficulty }));
  });
  $('netJoin').addEventListener('click', () => {
    const name = netCheck(true);
    if (!name) return;
    const gate = vpnCheck(true); // 拨号前等授权有结果：授权框一直开着就一直等
    netRun(() => net.join($('netCode').value, name, '', gate), true);
  });
  $('netGo').addEventListener('click', hostStart);
  $('netLeave').addEventListener('click', () => { net.leave(); netMsg(''); });
  // 到房主的延迟与丢包（客人）：大厅面板和游戏内各显示一行，每半秒刷新一次
  const netStatText = () => {
    const q = net.quality();
    const rtt = q.rtt === null ? '测量中' : (q.rtt < 10 ? q.rtt.toFixed(1) : Math.round(q.rtt)) + ' ms'; // 不到 10 毫秒留一位小数（本机直连时是零点几毫秒）
    const loss = q.loss === null ? '测量中' : Math.round(q.loss * 100) + '%';
    return { room: '到房主：延迟 ' + rtt + ' · 丢包 ' + loss, hud: '延迟 ' + rtt + ' · 丢包 ' + loss };
  };
  setInterval(() => {
    const t = net.role === 'guest' && net.state !== 'off' ? netStatText() : null;
    $('netLink').textContent = t ? t.room : '';
    $('netStat').textContent = t ? t.hud : '';
  }, 500);

  // ---------- 截图模式 ----------
  const photo = new PhotoMode(game, $('shotbar'), $('shotMsg'), { wrap: $('shotDofWrap'), on: $('shotDof'), k: $('shotDofK'), v: $('shotDofV') });
  game.photo = photo;
  const blur = () => { const a = document.activeElement; if (a && a.blur) a.blur(); }; // 按钮点完就失焦：否则之后按空格 / 回车会再点一次
  $('shotBtn').addEventListener('click', () => { blur(); if (game.paused && !game.over) { photo.open(); $('pause').classList.add('hidden'); click(); } });
  $('shotSave').addEventListener('click', () => { blur(); photo.save(); });
  $('shotReset').addEventListener('click', () => { blur(); photo.reset(); click(); });
  $('shotBack').addEventListener('click', () => { blur(); photo.close(); pause(true); click(); });
  window.addEventListener('pointerdown', () => game.audio.init());

  game.onEnd = (r) => {
    game.player.view.close(); // 对局结束：观战收掉
    game.input.unlock();
    game.hud.pickOpen = false;
    $('endTitle').textContent = r.draw ? '平局' : r.win ? '胜利！' : '失败';
    $('endTitle').className = r.draw ? 'draw' : r.win ? 'win' : 'lose';
    $('endSub').textContent = r.reason + (r.winner ? ' · ' + TEAMS[r.winner].name + '阵营获胜' : '');
    $('endStats').innerHTML = game.hud.end();
    game.hud.renderScoreboard();
    $('endSb').innerHTML = $('scoreboard').innerHTML.replace(/<h3>(.*?)<\/h3>/g, '');
    setTimeout(() => { if (game.over && game.state === 'playing') $('end').classList.remove('hidden'); }, 1500);
  };

  // ---------- 游戏内选人界面（阵亡时出现） ----------
  /** 阵亡后按 H：释放 / 锁定鼠标以便点选职业。活着没有选人界面——所有模式都是阵亡后才能换人 */
  function pick(open) {
    const h = game.hud, ch = game.player.ch;
    if (open === undefined) { if (!ch || ch.alive) return; open = !h.pickOpen; } // 没指定开还是关（按了 H）：活着没有选人界面
    if (open === h.pickOpen) return;
    h.pickOpen = open;
    if (open) { game.input.btn.fill(false); game.input.unlock(); } else game.input.lock();
  }
  function choose(id) {
    const ch = game.player.ch;
    if (game.state !== 'playing' || game.over || game.paused || game.player.intro || !ch || ch.alive) return; // 活着不能换
    if (net.role === 'guest') { if (net.switchClass(id)) game.audio.play('ui'); return; } // 客人：把想换的职业发给房主，房主换人并安排重生
    if (game.switchClass(id)) { game.audio.play('ui'); pick(false); }
  }
  game.hud.onPick = choose;
  game.onPlayerSpawn = () => { if (spec.active) return; pick(false); if (!game.input.locked && $('pause').classList.contains('hidden')) game.input.lock(); }; // 重生时界面自动收起；观战期间鼠标是放出来的，重生后直接锁回去

  // ---------- 阵亡观战（见 spectate.js） ----------
  const spec = game.player.view;
  $('specBtn').addEventListener('click', () => { blur(); if (spec.enter()) click(); });

  game.input.onKey = (code) => {
    const playing = game.state === 'playing' && !game.over, ch = game.player.ch;
    if (spec.active) { spec.onKey(code); return; } // 观战中：只认观战自己的按键
    if (photo.active) { if (code === 'Escape') { photo.close(); pause(true); } return; } // 截图模式里只认 Esc：退回暂停菜单
    if (!netPanel.classList.contains('hidden')) { if (code === 'Escape') netPanel.classList.add('hidden'); return; } // 联机面板开着：只认 Esc（在里面打字不会触发游戏按键）
    if (code === 'Escape' && playing) { if (game.hud.pickOpen) pick(false); else if (!$('pause').classList.contains('hidden')) pause(false); else pause(true); } // 联机时不暂停，按 Esc 也能关菜单
    else if (code === 'KeyH' && playing && !game.paused && !game.player.intro && $('pause').classList.contains('hidden')) pick(); // 阵亡后：释放 / 锁定鼠标（开场镜头期间不行）
    else if (code === 'KeyV' && playing && !game.paused && !game.player.intro && ch && !ch.alive && $('pause').classList.contains('hidden')) spec.enter(); // 阵亡后按 V：观战
    else if (code === 'Tab' && game.state === 'playing') game.hud.scoreboard(true);
    else if (code === 'KeyM') { game.audio.setMusic(!game.audio.musicOn); game.announce(game.audio.musicOn ? '音乐：开' : '音乐：关', '', 1, 'small'); }
    else if (code === 'Enter' && game.state === 'menu') start();
    // 阵亡时按数字键更换职业
    const m = /^Digit([1-8])$/.exec(code);
    if (m && playing && !game.paused && ch && !ch.alive) {
      const c = uiClasses(ch.team)[+m[1] - 1];
      if (c) choose(c.id);
    }
  };
  game.input.onKeyUp = (code) => { if (code === 'Tab') game.hud.scoreboard(false); };
  game.input.onLock = (locked) => { if (spec.active) { if (locked) spec.onLock(); else spec.onUnlock(); return; } if (!locked && game.state === 'playing' && !game.paused && !game.over && !game.testMode && !game.hud.pickOpen) pause(true); };
  game.input.onMouseDown = (e) => {
    if (spec.active) { spec.onCanvasDown(e); return; } // 观战中：隐藏界面时单击恢复界面，否则按住拖动转视角
    if (game.state !== 'playing' || game.paused || game.over || game.input.locked) return;
    if (game.hud.pickOpen) pick(false); else game.input.lock(); // 点在界面外：收起界面并锁定鼠标
  };

  // ---------- 启动 ----------
  buildMenu();
  refreshMenu();
  // 启动时预编译会跑两轮（开局时一次、这里再要一次），进度只在第一轮显示
  let shaderDone = false;
  game.onWarmup = (f, done, total) => {
    if (shaderDone) return Promise.resolve();
    if (f >= 1) shaderDone = true;
    return stage('shader', f, '编译着色器', total ? done + ' / ' + total : '');
  };
  await stage('match', 0, '布置开场阵容');
  game.setNight(settings.time === 'night');
  $('menu').classList.toggle('night', settings.time === 'night');
  game.restartAttract();
  await game.warmup(); // 加载阶段把着色器全部编译好，对局中途不会再因为第一次用到某个材质而卡顿
  game.onWarmup = null;
  game.start(); // 主循环：预编译完再启动（见 Game.start）
  await stage('shader', 1, '加载完成');
  requestAnimationFrame(() => requestAnimationFrame(() => $('loading').classList.add('hidden')));

  // 调试 / 自动化测试接口
  window.__view = (x, y, z, tx, ty, tz, fov = 40) => {
    game.freeCam = true; game.adaptive = false;
    game.resScale = 1; game._applyPR(); game.resize(); // 软件渲染下自适应分辨率可能已经降过档，截图一律用满分辨率
    if (game.post) game.post.setDof(0); // 菜单背景开着景深，截图工具接管镜头时关掉
    const c = game.camera;
    c.fov = fov; c.updateProjectionMatrix();
    c.position.set(x, y, z); c.lookAt(tx, ty, tz);
    game.render();
  };
  // 调试：把任意模型摆进场景里（预览还没做成职业的模型），并把姿势稳定下来
  window.__rig = (id, x = 0, z = 0, yaw = 0) => {
    const rig = buildRig(id);
    rig.root.position.set(x, 0, z); rig.root.rotation.y = yaw;
    game.scene.add(rig.root);
    for (let i = 0; i < 40; i++) rig.update(1 / 60, { speed: 0, grounded: true, pitch: 0, dead: false, time: i / 60, stun: false });
    return rig;
  };
  window.__test = {
    start(cfg) { game.adaptive = false; $('menu').classList.add('hidden'); $('end').classList.add('hidden'); game.startMatch({ difficulty: 'normal', teamSize: 5, ...cfg, test: true }); return game.stats(); },
    ff(sec) { game.fastForward(sec); return game.stats(); },
    stats() { return game.stats(); },
  };
  // 预览只在主菜单可见时渲染
  let lastT = performance.now();
  const tick = (now) => {
    requestAnimationFrame(tick);
    const dt = Math.min(0.05, Math.max(0, (now - lastT) / 1000)); lastT = now; // 主线程被长任务卡住时 rAF 时间戳可能早于上一次记录，不能出现负步长
    if (preview && game.state === 'menu' && !$('menu').classList.contains('hidden')) preview.frame(dt, now / 1000);
  };
  requestAnimationFrame(tick);

  window.__ready = true;
}
boot();
