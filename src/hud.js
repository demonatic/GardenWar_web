// 界面：准星、生命/弹药、技能冷却、比分与计时、击杀播报、小地图、计分板、阵亡与结算提示
import { CLASSES, TEAMS, uiClasses } from './classes.js';
import { MECH } from './mech.js';
import { PORTRAITS, MECH_PORTRAIT } from './portraits.js';
import { WEAPON_ICONS, MECH_ICONS } from './weapons.js';
import { ABILITY_ICONS, CLASS_ICONS, VITALS_ICONS, TEAM_ICONS } from './icons.js';
import { JOIN_WAIT } from './modes.js';
import { clamp, fmtTime } from './util.js';
import { renderMapImage } from './minimap.js';

const $ = (id) => document.getElementById(id);
/** 图片图标（<img> 标签）：技能栏与职业详情里铺满格子，击杀播报、状态栏、选人列表里按各自的尺寸显示 */
const pic = (src) => '<img alt="" src="' + src + '">';
/** 技能图标：职业 id → { 技能 id: <img> 标签 }（提前拼好，界面刷新时不用再拼） */
const ABIL_PIC = {};
for (const cid in ABILITY_ICONS) { ABIL_PIC[cid] = {}; for (const aid in ABILITY_ICONS[cid]) ABIL_PIC[cid][aid] = pic(ABILITY_ICONS[cid][aid]); }
const abilPic = (cls, a) => (cls && a && ABIL_PIC[cls.id] ? ABIL_PIC[cls.id][a.id] : undefined);
/** 职业图标（只有电爆豌豆有）：职业 id → <img> 标签 */
const CLASS_PIC = {};
for (const cid in CLASS_ICONS) CLASS_PIC[cid] = pic(CLASS_ICONS[cid]);
const STATUS = [
  ['burnT', '🔥', '灼烧'], ['slowT', '❄️', '减速'], ['stunT', '💫', '眩晕'], ['blindT', '🌫️', '致盲'],
  ['shieldT', '🛡️', '减伤'], ['hasteT', '💨', '加速'], ['powerT', '💪', '强化'], ['rateT', '⚡', '射速'], ['infT', '♾️', '无限弹药'],
  ['jumpT', '🦘', '高跳'], ['linkT', '🌈', '彩虹'],
];
const MM_W = 184, MM_H = 136, MM_S = 2; // 小地图：每米 2 像素
const MM_X0 = -46, MM_Z0 = -34; // 小地图左上角对应的世界坐标（与 world.js 的 bounds 一致）
const TAU = Math.PI * 2;
const RING_C = 2 * Math.PI * 24; // 准星换弹进度环的周长（半径与 index.html 里 #xring 的圆一致）
// 机甲的准星（见 index.html 的 #crosshair .circ）：待机外径与扩张后的外径（像素），以及扩张 / 缩回时向目标逼近的快慢（每秒，指数逼近：越大越快）。待机时 4 像素的圆正好被 2 像素的边框填满，看起来是一个实心小白点
const MC_MIN = 4, MC_MAX = 48, MC_OUT = 9, MC_IN = 6;
// 界面里用到的头像：职业头像原图是 1024×1024，直接放进界面的话每次重绘都要重新解码一遍；启动时各缩一张 128 像素的小图，之后击杀播报、计分板都用它
const THUMB = {}; // 职业 id → 小头像（data URL）；生成好之前用 emoji 顶上
let thumbsStarted = false;
function makeThumbs() {
  thumbsStarted = true;
  const half = document.createElement('canvas'), c = document.createElement('canvas');
  half.width = half.height = 256; c.width = c.height = 128;
  const hx = half.getContext('2d'), x = c.getContext('2d');
  hx.imageSmoothingQuality = x.imageSmoothingQuality = 'high';
  for (const id in PORTRAITS) {
    const im = new Image();
    im.onload = () => {
      hx.drawImage(im, 0, 0, 256, 256); // 分两步缩小（1024 → 256 → 128），比一步到位干净
      x.drawImage(half, 0, 0, 128, 128);
      THUMB[id] = c.toDataURL('image/jpeg', 0.88);
    };
    im.src = PORTRAITS[id];
  }
}

/** 角色头像：圆形小图，外圈是阵营色；小头像还没生成好、或者对象没有职业（建筑）时退回 emoji */
export const face = (ch) => {
  const c = ch && ch.cls, f = c && THUMB[c.id];
  return '<span class="fp' + (ch && ch.team ? ' ' + ch.team : '') + '">' + (f ? '<img alt="" src="' + f + '">' : c ? CLASS_PIC[c.id] || c.icon : '🌳') + '</span>';
};

// 击杀方式图标：爆头优先，其次按伤害类型；带专属图标的技能投射物（樱桃炸弹、柑橘炮弹……）直接用技能的图标，普通的枪炮射击是一把水枪
const HOW = {
  explosion: '💥', shock: '⚡', burn: '🔥', zone: '🌀', dash: '🐂', spin: pic(ABILITY_ICONS.imp.spin), flash: '✨', melee: '🔨',
  cherry: '🍒', citron: '🍊', cobBig: '🌽', cobSmall: '🚀', spud: '🥔', orb: '🔮', pot: '🪴', rocket: '🚀', void: pic(ABILITY_ICONS.imp.void), barrel: '🛢️', grenade: '💣', onion: '🧅',
};
const howIcon = (killer, info) => {
  if (info && info.head) return '🎯';
  const k = info && info.kind;
  if (k === 'laser') return killer && killer.cls && killer.cls.weapon.type === 'beam' ? '🔦' : '🛸'; // 香橼的激光是武器，海盗无人机的激光是技能
  if (k === 'stream') return '🔥';
  if (k && HOW[k]) return HOW[k];
  return info && info.dot ? '🔥' : '🔫';
};
// 计分板表头与结算面板共用的四个数据图标
const STAT = [['💀', '击杀'], ['⚰️', '阵亡'], ['💥', '伤害'], ['💚', '治疗']];

/** 职业详情（主菜单与游戏内选人界面共用）：名称、定位、简介、属性条、武器与技能。inGame：游戏内选人界面用（主菜单会把标题里的 emoji 换成头像，电爆豌豆在这里换成图片图标） */
export function classDetail(c, inGame = false) {
  const bar = (n) => { let s = ''; for (let i = 1; i <= 5; i++) s += '<s class="' + (i <= n ? 'on' : '') + '"></s>'; return '<i>' + s + '</i>'; };
  const skills = c.passive ? [['被动', c.passive]] : [];
  skills.push(...c.abilities.map((a, i) => [i === 0 ? 'Shift' : 'E', a]), ['Q', c.ult]);
  if (c.hover) skills.push(['空格', c.hover]); // 喷气背包：没有技能栏，在职业说明里列出按键
  if (c.mech) skills.push(['G', c.mech]); // 机甲空投：步行时是 G 键的技能，骑上去之后换成 Shift 震地践踏与 E 下机
  return '<h3>' + (inGame && CLASS_PIC[c.id] ? CLASS_PIC[c.id] : c.icon) + ' ' + c.name + '<small>' + c.role + ' · ' + TEAMS[c.team].name + '阵营</small></h3>' +
    '<p>' + c.desc + '</p>' +
    '<div class="bars"><div>生命' + bar(c.stats.hp) + '</div><div>火力' + bar(c.stats.power) + '</div><div>机动' + bar(c.stats.speed) + '</div><div>武器：' + c.weapon.name + '</div></div>' +
    '<div class="sk">' + skills.filter((s) => s[1]).map(([k, a]) =>
      '<div class="k">' + (abilPic(c, a) || a.icon || '◆') + '</div><div><b>' + a.name + (k === '被动' ? '' : ' [' + k + ']') + '</b><span>' + a.desc + '</span></div>').join('') + '</div>';
}

/** 骑在机甲上时技能栏的三格（武器与技能）：图标是铺满格子的图片，见 index.html 的 .ab .ico img */
/** 骑在机甲上时 E 键的图标（没有冷却） */
const DISMOUNT = { name: '下机', icon: pic(MECH_ICONS.dismount) };
/** 骑在机甲上时左键的提示（原子吐息没有冷却）：按住蓄力，蓄满后喷射 */
const ATOMIC = { name: MECH.weapon.name, icon: pic(MECH_ICONS.atomic) };
/** 骑在机甲上时 Shift 的震地践踏 */
const STOMP = { ...MECH.skills[0], icon: pic(MECH_ICONS.stomp) };

export class HUD {
  constructor(game) {
    this.game = game;
    this.root = $('hud');
    this.e = {};
    for (const id of ['fxlayer', 'vignette', 'lowhp', 'blind', 'scope', 'dmgdir', 'crosshair', 'xring', 'xringfg', 'xhint', 'hitmarker', 'scoreP', 'scoreZ', 'timer', 'modeName', 'objinfo',
      'capbar', 'treebar', 'treefill', 'bossbar', 'bossfill', 'bossname', 'killfeed', 'killpop', 'announce', 'annMain', 'annSub', 'mm', 'clsIcon', 'clsName', 'hpfill', 'hpghost',
      'hpv', 'shv', 'shfill', 'wname', 'ammoNow', 'ammoMax', 'reloadbar', 'abilities', 'status', 'scoreboard', 'pick', 'pickTitle', 'pickSub', 'pickJoin', 'pickAuto', 'pickList', 'pickDetail', 'pickTip', 'dmgrecap', 'topP', 'topZ', 'hpHeart', 'hpShield', 'logoP', 'logoZ', 'wicon', 'wing', 'wingfill']) this.e[id] = $(id);
    this.e.hpHeart.src = VITALS_ICONS.heart; this.e.hpShield.src = VITALS_ICONS.shield; // 生命 / 护盾条前面的图标
    this.e.logoP.src = TEAM_ICONS.plants; this.e.logoZ.src = TEAM_ICONS.zombies; // 计分板两端的队徽
    // 小地图画布：后备尺寸按屏幕像素比放大（显示尺寸不变），标记在高分辨率屏上才清晰
    this.mmK = Math.min(2, Math.max(1, window.devicePixelRatio || 1));
    this.e.mm.width = Math.round(MM_W * this.mmK); this.e.mm.height = Math.round(MM_H * this.mmK);
    this.mmCtx = this.e.mm.getContext('2d');
    this.mmCtx.imageSmoothingQuality = 'high'; // 底图缩小时用高质量过滤
    if (!thumbsStarted) makeThumbs(); // 职业头像的小图：击杀播报与计分板用
    this.e.xringfg.style.strokeDasharray = RING_C.toFixed(1);
    this.mmBg = null; this.mmT = 0;
    this.feed = []; this.pops = []; this.annT = 0; this.hitT = 0; this.hurtT = 0; this.hurtDir = 0;
    this.mcK = 0; // 机甲准星小圆圈的张开程度 0~1（待机 0，开火时向 1 逼近）
    this.ghost = 1; this.sbT = 0; this.sbOn = false;
    this.abil = []; this.ch = null;
    this.last = {};
    this.recapOn = false;
    // 选人界面：只在阵亡时出现；pickOpen 表示阵亡时鼠标是否已释放（按 H 切换，好点选职业）。onPick 是点选职业时的回调（由入口脚本接上）
    this.pickOpen = false; this.pickFor = null; this.pickCur = ''; this.pickMode = ''; this.deathBy = ''; this.onPick = null;
  }

  show(v) { this.root.classList.toggle('hidden', !v); }
  /** 开场镜头期间整个界面淡出（镜头切到操作视角时再淡入） */
  setIntro(on) { this.root.classList.toggle('intro', on); }

  /** 切换职业时重建技能栏与静态文字 */
  setClass(ch) {
    this.ch = ch;
    this.mechOn = null;
    this.e.abilities.innerHTML = '';
    this.abil = [];
    this.ghost = 1;
    this.last = {};
    if (ch) this.buildAbil(ch);
  }
  /** 重建技能栏与左下角的名字 / 头像：骑在机甲上时换成原子吐息的提示（左键）、机甲的技能（Shift 震地践踏）与下机键（E），平时是职业自己的技能 */
  buildAbil(ch) {
    const on = !!ch.mech, cls = ch.cls;
    this.mechOn = on;
    this.e.abilities.innerHTML = '';
    this.abil = [];
    const face = PORTRAITS[cls.id];
    this.e.clsIcon.innerHTML = on ? (MECH_PORTRAIT ? '<img alt="" src="' + MECH_PORTRAIT + '">' : MECH.icon) : face ? '<img alt="" src="' + face + '">' : cls.icon; // 有头像用头像（骑机甲用机甲的头像），没有就退回 emoji
    this.e.clsName.textContent = on ? MECH.name : cls.name;
    const wi = on ? WEAPON_ICONS.mech : WEAPON_ICONS[cls.id]; // 武器图标按职业取，骑上机甲换成原子吐息；仙人掌的连发 / 狙击是同一把枪，共用一张
    this.e.wicon.style.display = wi ? '' : 'none';
    if (wi) this.e.wicon.src = wi;
    this.e.ammoMax.textContent = '/' + ch.mag;
    this.e.ammoNow.parentElement.style.display = on ? 'none' : ''; // 机甲的原子吐息不耗弹：武器面板只留名字，不显示弹药数
    // 大招排在最后：它的光晕是按技能栏容器的右下角定位的（见 index.html 的 .halo）
    const list = on
      ? [{ a: ATOMIC, key: '左键', mech: -1, pic: true }, { a: STOMP, key: 'Shift', mech: 0, pic: true }, { a: DISMOUNT, key: 'E', mech: -1, pic: true }]
      : [...cls.abilities.map((a, i) => ({ a, key: i === 0 ? 'Shift' : 'E', i })), ...(cls.mech ? [{ a: cls.mech, key: 'G', summon: true }] : []), { a: cls.ult, key: 'Q', ult: true }].map((it) => {
        const ic = it.a && abilPic(cls, it.a); // 有图片图标的技能：整格铺满（见 index.html 的 .ab.pic）
        return ic ? { ...it, a: { ...it.a, icon: ic }, pic: true } : it;
      });
    for (const it of list) {
      if (!it.a) continue;
      const el = document.createElement('div');
      el.className = 'ab' + (it.ult ? ' ult' : '') + (it.pic ? ' pic' : '');
      el.innerHTML = '<div class="ico">' + it.a.icon + '</div><div class="cd"></div><div class="cdt"></div><div class="key">' + it.key + '</div><div class="nm">' + it.a.name + '</div>';
      this.e.abilities.appendChild(el);
      // 大招的光晕单独一层：技能格子 overflow:hidden 会裁掉伸到格子外的部分
      let halo = null;
      if (it.ult) { halo = document.createElement('div'); halo.className = 'halo'; this.e.abilities.appendChild(halo); }
      this.abil.push({ el, cd: el.querySelector('.cd'), cdt: el.querySelector('.cdt'), a: it.a, ic: it.a.icon, ult: !!it.ult, mech: it.mech, summon: !!it.summon, i: it.i, halo });
    }
  }

  reset() {
    this.feed.forEach((f) => f.el.remove()); this.feed.length = 0;
    this.pops.forEach((f) => f.el.remove()); this.pops.length = 0;
    this.e.announce.className = ''; this.annT = 0;
    this.e.pick.classList.add('hidden'); this.e.pick.classList.remove('detail');
    this.pickOpen = false; this.pickFor = null; this.pickMode = ''; this.deathBy = '';
    this.e.dmgrecap.classList.add('hidden'); this.recapOn = false;
    this.e.scoreboard.classList.add('hidden'); this.sbOn = false;
    this.e.capbar.innerHTML = ''; this.e.capbar.classList.add('hidden'); this.caps = null;
    this.e.treebar.classList.add('hidden'); this.e.bossbar.classList.add('hidden');
    this.e.vignette.style.opacity = 0; this.e.lowhp.style.opacity = 0; this.e.blind.style.opacity = 0; this.e.scope.style.opacity = 0;
    this.hitT = 0; this.hurtT = 0; this.mcK = 0;
  }

  set(id, v) { if (this.last[id] !== v) { this.last[id] = v; this.e[id].textContent = v; } }
  // 自定义属性（-- 开头）必须走 setProperty：style['--x'] = v 在浏览器里只是往 style 对象上挂了一个同名属性，CSS 变量不会变
  style(id, prop, v) { const k = id + '.' + prop; if (this.last[k] !== v) { this.last[k] = v; if (prop.startsWith('--')) this.e[id].style.setProperty(prop, v); else this.e[id].style[prop] = v; } }
  cls(id, name, on) { const k = id + '#' + name; if (this.last[k] !== on) { this.last[k] = on; this.e[id].classList.toggle(name, on); } }

  announce(main, sub = '', dur = 2.4, kind = '') {
    this.e.annMain.textContent = main; this.e.annSub.textContent = sub;
    this.e.announce.className = 'on ' + kind;
    this.annT = dur;
  }
  hit(head, kill) {
    this.hitT = kill ? 0.5 : 0.28;
    this.e.hitmarker.className = 'on' + (kill ? ' kill' : head ? ' head' : '');
  }
  hurt(dir) { this.hurtT = 0.7; if (dir !== undefined) this.hurtDir = dir; }
  onDeath(ch, killer) {
    this.deathBy = killer && killer !== ch
      ? '你被 <b class="' + killer.team + '">' + killer.name + '</b> 击倒'
      : '你倒下了';
    this.renderRecap();
    this.pickFor = null; // 职业卡片在下一帧重新生成（当前职业可能刚换过）
  }

  /** 阵亡时在右侧列出这条命的战绩（造成伤害 / 击杀 / 助攻），以及最近 20 秒受到的伤害：按来源分组，组内按伤害类型拆分 */
  renderRecap() {
    const p = this.game.player, L = p.lifeStats(), r = p.damageRecap(), el = this.e.dmgrecap;
    this.recapOn = true;
    el.classList.remove('hidden');
    const life = '<div class="dr-lt">本次你</div><div class="dr-ls"><div><b>' + L.dmg + '</b>造成伤害</div><div><b>' + L.kills + '</b>击杀</div><div><b>' + L.assists + '</b>助攻</div></div>';
    if (r.total <= 0) { el.innerHTML = life; return; } // 20 秒窗口里没挨过打：只显示这条命的战绩
    el.innerHTML = life + '<div class="dr-h">最近 20 秒受到<b>' + r.total + '</b>点伤害</div>' + r.list.map((s) => {
      const w = s.who;
      const nm = w ? '<b class="' + w.team + '">' + w.name + '</b>' : '<b class="env">环境</b>';
      const pct = Math.round(s.total / r.total * 100);
      const kinds = [...s.kinds].sort((a, b) => b[1] - a[1]).map((k) => k[0] + ' ' + k[1]).join(' · ');
      return '<div class="dr"><div class="dr-t"><span>' + (w && w.cls ? CLASS_PIC[w.cls.id] || w.cls.icon : '') + '</span>' + nm
        + '<em>' + s.total + '<small>' + pct + '%</small></em></div><div class="dr-s">' + kinds
        + '</div><div class="dr-b"><i style="width:' + pct + '%"></i></div></div>';
    }).join('');
  }

  /** 选人界面的职业卡片：按 1–5 编号，当前职业高亮；鼠标悬停展开详情，点击直接换人 */
  renderPick(ch) {
    const list = uiClasses(ch.team);
    this.pickFor = ch; this.pickCur = ch.classId;
    this.e.pick.classList.remove('detail');
    this.e.pickList.innerHTML = list.map((c, i) => '<div class="pk' + (c.id === ch.classId ? ' cur' : '') + '" data-id="' + c.id + '"><i>' + (i + 1) + '</i><span>' + (CLASS_PIC[c.id] || c.icon) + '</span><b>' + c.short + '</b><em>' + c.role + '</em></div>').join('');
    for (const el of this.e.pickList.children) {
      const c = CLASSES[el.dataset.id];
      el.addEventListener('mouseenter', () => { this.e.pickDetail.innerHTML = classDetail(c, true); this.e.pick.classList.add('detail'); });
      el.addEventListener('mouseleave', () => this.e.pick.classList.remove('detail'));
      el.addEventListener('click', () => { if (this.onPick) this.onPick(c.id); });
    }
  }

  /** 击杀播报：凶手头像 → 名字 → 击杀方式图标 → 受害者头像 → 名字 */
  kill(killer, victim, info) {
    const el = document.createElement('div');
    el.className = 'kf';
    const k = killer && killer !== victim ? killer : null;
    const kn = k ? '<b class="' + k.team + '">' + (k.isPlayer ? '你' : k.name) + '</b>' : '<b class="env">环境</b>';
    const vn = '<b class="' + victim.team + '">' + (victim.isPlayer ? '你' : victim.name) + '</b>';
    el.innerHTML = (k ? face(k) : '<span class="fp env">⚠️</span>') + kn + '<span class="how">' + howIcon(k, info) + '</span>' + face(victim) + vn;
    this.e.killfeed.appendChild(el);
    this.feed.push({ el, t: 6 });
    while (this.feed.length > 5) this.feed.shift().el.remove();
  }

  /** 击杀 / 助攻提示：画面中间下方。大图标是击杀方式（爆头、爆炸、技能……），下面带受害者头像；pts 为本次为队伍贡献的分数（连杀时更高） */
  pop(kind, title, sub, pts = 0, victim = null, info = null) {
    const el = document.createElement('div');
    el.className = 'kp ' + kind;
    const ic = kind === 'assist' ? '🤝' : howIcon(this.ch, info);
    el.innerHTML = '<span class="ic">' + ic + '</span><span class="tx"><b>' + title + '</b><i>' + (victim && kind !== 'assist' ? face(victim) : '') + sub + '</i></span>'
      + (pts > 0 ? '<span class="pt">+' + pts + '</span>' : '');
    this.e.killpop.appendChild(el);
    this.pops.push({ el, t: 2.6 });
    while (this.pops.length > 3) this.pops.shift().el.remove();
  }

  update(dt) {
    const g = this.game, p = g.player, ch = p.ch, m = g.mode, e = this.e;
    if (!ch || !m) return;
    const alive = ch.alive, mc = ch.mech;
    if (!!mc !== this.mechOn) { this.buildAbil(ch); this.ghost = 1; } // 上机甲 / 下机甲：技能栏、名字与头像跟着换

    // ---- 顶部比分 ----
    const me = g.playerTeam;
    this.set('scoreP', String(Math.floor(m.score.plants)));
    this.set('scoreZ', String(Math.floor(m.score.zombies)));
    this.set('timer', m.timerText());
    this.set('modeName', m.name);
    this.set('objinfo', m.objective());
    this.cls('topP', 'lead', m.score.plants > m.score.zombies);
    this.cls('topZ', 'lead', m.score.zombies > m.score.plants);

    // ---- 生命 / 护盾 ----
    const hp = mc ? mc.hp : ch.hp, max = mc ? mc.max : ch.maxHp, k = hp / max; // 骑在机甲上：显示机甲的血量
    const as = ch.armShield, sh = mc ? mc.shield : as ? as.hp : 0, shMax = mc ? mc.shieldMax : as ? as.max : 1; // 护盾：机甲护盾 / 手臂屏障（香橼的能量屏障、橄榄球运动员的铁盾）；没有护盾时是 0
    this.style('hpfill', 'width', (k * 100).toFixed(1) + '%');
    this.ghost = k > this.ghost ? k : Math.max(k, this.ghost - dt * 0.35);
    this.style('hpghost', 'width', (this.ghost * 100).toFixed(1) + '%');
    this.style('shfill', 'width', (sh > 0 ? sh / shMax * 100 : 0).toFixed(1) + '%');
    this.set('hpv', String(Math.ceil(hp)));
    this.set('shv', String(Math.ceil(sh)));
    this.cls('hpv', 'low', k < 0.35);
    this.cls('hpfill', 'low', k < 0.35);

    // ---- 弹药 ----
    const w = ch.gun;
    this.set('wname', w.name); // 仙人掌切换连发 / 狙击时武器名跟着变
    this.set('ammoMax', '/' + ch.mag);
    this.set('ammoNow', String(Math.ceil(ch.ammo)));
    this.cls('ammoNow', 'low', ch.ammo <= ch.mag * 0.2);
    const reloading = ch.reloadT > 0;
    this.style('reloadbar', 'opacity', reloading ? '1' : '0');
    if (reloading) e.reloadbar.firstElementChild.style.width = ((1 - ch.reloadT / (w.reload / ch.rateMul())) * 100).toFixed(0) + '%';
    // 准星提示：换弹时准星外圈走一圈进度环并显示「换弹中」。弹药打完后会自动换弹，不再提示按 R
    const hint = reloading ? '换弹中' : '';
    this.cls('xring', 'on', reloading);
    this.cls('crosshair', 'rl', reloading);
    if (reloading) this.style('xringfg', 'strokeDashoffset', (RING_C * ch.reloadT / (w.reload / ch.rateMul())).toFixed(1));
    this.set('xhint', hint);
    this.cls('xhint', 'on', hint !== '');

    // ---- 技能 ----
    for (let i = 0; i < this.abil.length; i++) {
      const it = this.abil[i];
      // 仙人掌的 E 图标跟着开火模式变：狙击 🎯 / 连发 ⚡（图标缓存在 it.ic，it.i 留给技能下标）
      const ico = !it.ult && it.a.iconAlt && ch.fireMode ? it.a.iconAlt : it.a.icon;
      if (it.ic !== ico) { it.ic = ico; it.el.firstElementChild.innerHTML = ico; } // 图标可能是图片（机甲的技能），用 innerHTML 写入
      let frac, txt, ready;
      if (it.ult) { frac = 1 - ch.ult / 100; txt = ch.ult >= 100 ? '' : Math.floor(ch.ult) + '%'; ready = ch.ult >= 100; }
      else {
        // 冷却来源：机甲的技能（it.mech，-1 是左键提示与下机键，永远就绪）、机甲空投（it.summon）、职业自己的技能（it.i）
        const cd = it.mech !== undefined ? (it.mech < 0 || !mc ? 0 : mc.cd[it.mech]) : it.summon ? ch.mechCd : ch.abCd[it.i], max = it.a.cd || 1;
        frac = cd / max; txt = cd > 0 ? (cd >= 1 ? Math.ceil(cd) : cd.toFixed(1)) : ''; ready = cd <= 0;
      }
      const f = frac.toFixed(2);
      if (it.f !== f) { it.f = f; it.cd.style.height = (clamp(frac, 0, 1) * 100).toFixed(0) + '%'; }
      if (it.t !== txt) { it.t = txt; it.cdt.textContent = txt; }
      if (it.r !== ready) { it.r = ready; it.el.classList.toggle('ready', ready); if (it.halo) it.halo.classList.toggle('ready', ready); }
    }

    // ---- 状态 ----
    let st = '';
    for (const [key, ico, name] of STATUS) if (ch.st[key] > 0) st += '<span>' + ico + name + ' ' + ch.st[key].toFixed(1) + '</span>';
    if (ch.rapid) st += '<span>🌧️针雨 ' + Math.max(0, ch.rapid.t).toFixed(1) + '</span>';
    const storm = g.zones.list.find((z) => z.kind === 'storm' && z.owner === ch);
    if (storm) st += '<span>🌪️风暴 ' + Math.max(0, storm.t).toFixed(1) + '</span>';
    if (ch.mount) st += '<span>🔫炮台·减伤 ' + ch.mount.t.toFixed(1) + '</span>';
    if (ch.burrow) st += '<span>' + ABIL_PIC.fire.drill + '钻地 ' + ch.burrow.t.toFixed(1) + '</span>';
    if (ch.barrel) st += '<span>🛢️火药桶 ' + Math.max(0, ch.barrel.t).toFixed(1) + ' 秒</span>';
    if (alive && ch.airImmune()) st += '<span>🕊️腾空·无敌</span>';
    if (ch.maxFuel && !ch.dash && (ch.jetOn || ch.fuel < ch.maxFuel - 0.05)) st += '<span>🚀喷气 ' + ch.fuel.toFixed(1) + '</span>'; // 喷气背包：只在喷气中或燃料回充时显示（火箭推进不耗燃料，不显示）
    if (ch.spin) st += '<span>' + ABIL_PIC.imp.spin + '旋转扫射 ' + Math.max(0, ch.spin.t).toFixed(1) + '</span>'; // 小鬼的旋转扫射：和其它持续型技能一样，在状态栏里倒计时
    if (mc && mc.overT > 0) st += '<span>☢️熔核吐息 ' + mc.overT.toFixed(1) + '</span>'; // 机甲的大招：火焰吐息升级为蓝白色的熔核火焰，在状态栏里倒计时
    if (st !== this.last.st) { this.last.st = st; e.status.innerHTML = st; }

    // ---- 飞翼之力（只在骑机甲时显示）----
    this.cls('wing', 'hidden', !mc);
    if (mc) this.style('wingfill', 'width', (mc.wing / MECH.wing.max * 100).toFixed(0) + '%');

    // ---- 准星 ----
    const showX = alive && !p.auto && !p.ov; // 俯瞰瞄准时没有准星：改用地面上的光标
    this.style('crosshair', 'display', showX ? 'block' : 'none');
    this.cls('crosshair', 'mech', !!mc); // 骑上机甲才换成小圆圈，步行时仍是四根线（见 index.html 的 #crosshair）
    if (showX) {
      // 复活推镜时准星最后才淡入：镜头还在半空时，屏幕中心并不是子弹的落点
      this.style('crosshair', 'opacity', clamp((p.zoomK - 0.6) / 0.4, 0, 1).toFixed(2));
      if (mc) {
        // 准星：待机是一个小白点；吐息蓄力、喷射时从白点扩张成圆圈，松开、吐息结束或进入冷却时缩回白点；两边都按帧逼近目标大小，过渡是渐变的
        const cooling = mc.atomicCd > 0; // 吐息喷满后的冷却（见 mech.js 的 MECH.atomic.cd）
        const to = mc.breath ? 1 : 0; // 蓄力与喷射时张嘴（见 character.js 里吐息的更新）
        this.mcK += (to - this.mcK) * (1 - Math.exp(-(to > this.mcK ? MC_OUT : MC_IN) * dt));
        if (Math.abs(to - this.mcK) < 0.002) this.mcK = to;
        const mcSize = MC_MIN + (MC_MAX - MC_MIN) * this.mcK;
        this.style('crosshair', '--mc', mcSize.toFixed(1) + 'px');
        // 圆里面的填充：外径 6 像素以内是实心白点，12 像素起完全镂空成圆圈，中间按外径渐变——缩回时圆圈先收拢成白点，扩张时白点撑开成圆圈（见 index.html 的 #crosshair .circ）
        this.style('crosshair', '--mcf', clamp((12 - mcSize) / 6, 0, 1).toFixed(2));
        // 冷却期间：白点外面出现一个红圈，白色按已冷却的比例从 12 点方向顺时针盖回来，盖满就是冷却结束（见 index.html 的 #crosshair .cdring / .cdw）；冷却结束后圈淡出时是全白的
        this.cls('crosshair', 'cooling', cooling);
        this.style('crosshair', '--cd', cooling ? (1 - mc.atomicCd / MECH.atomic.cd).toFixed(3) : '1');
      } else { this.mcK = 0; this.cls('crosshair', 'cooling', false); }
      this.cls('crosshair', 'enemy', p.aimEnemy);
      const scoped = ch.classId === 'spike' && ch.fireMode === 0 && p.adsT > 0.55; // 连发模式不开狙击镜
      this.style('scope', 'opacity', scoped ? '1' : '0');
      this.cls('crosshair', 'thin', scoped);
    } else this.style('scope', 'opacity', '0');

    if (this.hitT > 0) { this.hitT -= dt; if (this.hitT <= 0) e.hitmarker.className = ''; }
    if (p.hurtT > 0) {
      e.vignette.style.opacity = clamp(p.hurtT / 0.6, 0, 1) * 0.85;
      let rel = p.yaw - p.hurtDir;
      rel = Math.atan2(Math.sin(rel), Math.cos(rel));
      e.dmgdir.style.transform = 'rotate(' + rel.toFixed(3) + 'rad)';
      e.dmgdir.style.opacity = clamp(p.hurtT / 0.6, 0, 1);
      this.last.vig = 1;
    } else if (this.last.vig !== 0) { e.vignette.style.opacity = 0; e.dmgdir.style.opacity = 0; this.last.vig = 0; }
    const low = alive && k < 0.35 ? (0.35 - k) / 0.35 * (0.55 + 0.25 * Math.sin(g.time * 7)) : 0;
    this.style('lowhp', 'opacity', low.toFixed(2));
    this.style('blind', 'opacity', ch.st.blindT > 0 ? Math.min(0.92, ch.st.blindT * 0.8).toFixed(2) : '0');

    // ---- 播报 / 击杀信息 ----
    if (this.annT > 0) { this.annT -= dt; if (this.annT <= 0) e.announce.className = ''; }
    for (let i = this.feed.length - 1; i >= 0; i--) {
      const f = this.feed[i];
      f.t -= dt;
      if (f.t <= 0) { f.el.remove(); this.feed.splice(i, 1); } else if (f.t < 1) f.el.style.opacity = f.t;
    }
    for (let i = this.pops.length - 1; i >= 0; i--) {
      const f = this.pops[i];
      f.t -= dt;
      if (f.t <= 0) { f.el.remove(); this.pops.splice(i, 1); } else if (f.t < 0.5) f.el.style.opacity = (f.t / 0.5).toFixed(2);
    }

    // ---- 选人界面：只在阵亡时出现（所有模式都是阵亡后才能换人，只能换本阵营的角色）----
    const showPick = !alive;
    this.cls('pick', 'hidden', !showPick);
    if (showPick) {
      if (this.pickFor !== ch || this.pickCur !== ch.classId) this.renderPick(ch);
      const mode = this.pickOpen ? 'do' : 'dc';
      if (this.pickMode !== mode) {
        this.pickMode = mode;
        this.e.pickTitle.innerHTML = this.deathBy;
        this.e.pickTip.textContent = this.pickOpen ? '点击或按数字键更换职业重生 · 按 V 观战 · 再按 H 锁定鼠标' : '按数字键更换职业重生 · 按 V 观战 · 按 H 释放鼠标点选';
      }
      // 读秒结束、等待加入：提示按空格键立即加入战场，并显示自动加入的倒计时
      const joining = ch.respawnT <= 0 && m.canRespawn(ch);
      this.cls('pick', 'join', joining);
      if (joining) this.set('pickAuto', Math.max(1, Math.ceil(JOIN_WAIT + ch.respawnT)) + ' 秒后自动加入战场');
      this.set('pickSub', ch.respawnT > 0 && isFinite(ch.respawnT) ? Math.ceil(ch.respawnT) + ' 秒后重生' : '等待重生…');
    } else if (this.pickMode !== '') { this.pickMode = ''; this.e.pick.classList.remove('detail'); }
    if (this.recapOn && alive) { this.recapOn = false; this.e.dmgrecap.classList.add('hidden'); } // 重生后收起伤害来源面板
    // ---- 模式专属 ----
    if (m.id === 'conquest') this.updateCaps(m);
    else if (m.id === 'garden') this.updateGarden(m);

    // ---- 小地图 ----
    this.mmT -= dt;
    if (this.mmT <= 0) { this.mmT = 0.1; this.drawMinimap(); }

    // ---- 计分板 ----
    if (this.sbOn) { this.sbT -= dt; if (this.sbT <= 0) { this.sbT = 0.5; this.renderScoreboard(); } }
  }

  updateCaps(m) {
    const e = this.e;
    if (!this.caps) {
      e.capbar.classList.remove('hidden');
      e.capbar.innerHTML = m.pts.map((p) => '<div class="cap" data-id="' + p.id + '"><b>' + p.id + '</b><i></i></div>').join('');
      this.caps = m.pts.map((p, i) => e.capbar.children[i]);
    }
    m.pts.forEach((p, i) => {
      const el = this.caps[i];
      const key = p.owner + '|' + (p.prog * 20 | 0) + '|' + (p.np + p.nz > 0 ? 1 : 0);
      if (el._k === key) return;
      el._k = key;
      el.className = 'cap ' + (p.owner || 'none') + (p.np + p.nz > 0 ? ' hot' : '');
      el.lastElementChild.style.height = (p.prog * 100).toFixed(0) + '%';
    });
  }

  updateGarden(m) {
    const e = this.e, t = m.tree;
    e.treebar.classList.remove('hidden');
    const k = t ? t.hp / t.maxHp : 0;
    this.style('treefill', 'width', (k * 100).toFixed(1) + '%');
    this.cls('treefill', 'low', k < 0.35);
    let boss = null;
    for (const c of this.game.chars) if (c.isBoss && c.alive) { boss = c; break; }
    this.cls('bossbar', 'hidden', !boss);
    if (boss) {
      this.style('bossfill', 'width', (boss.hp / boss.maxHp * 100).toFixed(1) + '%');
      this.set('bossname', boss.cls.name + '  ' + Math.ceil(boss.hp) + ' / ' + boss.maxHp);
    }
  }

  scoreboard(on) {
    if (on === this.sbOn) return;
    this.sbOn = on; this.sbT = 0;
    this.e.scoreboard.classList.toggle('hidden', !on);
    if (on) this.renderScoreboard();
  }

  renderScoreboard() {
    const g = this.game;
    const rows = (team) => g.chars.filter((c) => c.team === team).sort((a, b) => b.kills - a.kills || a.deaths - b.deaths)
      .map((c) => '<tr class="' + (c.isPlayer ? 'me' : '') + (c.alive ? '' : ' dead') + '"><td class="ic">' + face(c) + '</td><td class="nm">' + c.name + '</td><td>' + c.kills + '</td><td>' + c.deaths + '</td><td>' + Math.round(c.dmgDealt) + '</td><td>' + Math.round(c.healing) + '</td></tr>').join('');
    const head = '<tr><th></th><th>玩家</th>' + STAT.map((s) => '<th><i>' + s[0] + '</i>' + s[1] + '</th>').join('') + '</tr>';
    this.e.scoreboard.innerHTML = '<div class="sbdev">' +
      '<div class="sb plants"><h3>植物</h3><table>' + head + rows('plants') + '</table></div>' +
      '<div class="sb zombies"><h3>僵尸</h3><table>' + head + rows('zombies') + '</table></div></div>';
  }

  /**
   * 预渲染小地图底图（只做一次，由 Game.render 在第二帧调用）：场景的俯视渲染图，
   * 柔化、降饱和、压暗并加暗角后缩到画布的后备尺寸；渲染失败时退回纯色示意图。
   */
  buildMinimap() {
    const g = this.game, w = MM_W * 4, h = MM_H * 4;
    const c = document.createElement('canvas'), x = c.getContext('2d');
    c.width = w; c.height = h;
    let img = null;
    try { img = renderMapImage(g, w, h); } catch (err) { console.warn('小地图底图渲染失败，改用示意图', err); }
    // 俯视图先轻微柔化（草地的颗粒感太碎），不支持 filter 的浏览器就是原图
    if (img) { x.imageSmoothingQuality = 'high'; x.filter = 'blur(0.7px)'; x.drawImage(img, 0, 0, w, h); x.filter = 'none'; }
    else {
      const nav = g.world.nav, s = MM_S * 4;
      x.fillStyle = '#243a1f'; x.fillRect(0, 0, w, h);
      x.fillStyle = '#3a3d42'; x.fillRect((31.5 - MM_X0) * s, 0, 14.5 * s, h);
      x.fillStyle = '#151b14';
      for (let j = 0; j < nav.rows; j++) for (let i = 0; i < nav.cols; i++) if (nav.blocked[j * nav.cols + i]) x.fillRect(i * s, j * s, s, s);
    }
    // 调色：按比例向灰色靠拢（保持明度）再整体压暗——草地很亮，底图要退到标记后面
    x.globalCompositeOperation = 'color'; x.globalAlpha = 0.4; x.fillStyle = '#808080'; x.fillRect(0, 0, w, h); x.globalAlpha = 1;
    x.globalCompositeOperation = 'multiply'; x.fillStyle = 'rgb(182,194,187)'; x.fillRect(0, 0, w, h);
    x.globalCompositeOperation = 'source-over';
    const vg = x.createRadialGradient(w / 2, h / 2, h * 0.45, w / 2, h / 2, Math.hypot(w, h) * 0.55);
    vg.addColorStop(0, 'rgba(0,0,0,0)'); vg.addColorStop(1, 'rgba(0,0,0,0.3)');
    x.fillStyle = vg; x.fillRect(0, 0, w, h);
    // 缩到画布的后备尺寸（高质量过滤），之后每帧直接贴图、不用再缩放
    const out = document.createElement('canvas'), o = out.getContext('2d');
    out.width = this.e.mm.width; out.height = this.e.mm.height;
    o.imageSmoothingQuality = 'high';
    o.drawImage(c, 0, 0, out.width, out.height);
    this.mmBg = out;
  }

  drawMinimap() {
    const g = this.game, x = this.mmCtx, me = g.playerTeam, ch = g.player.ch;
    if (!this.mmBg) return; // 底图要等第一次渲染场景之后才有
    x.setTransform(this.mmK, 0, 0, this.mmK, 0, 0);
    x.drawImage(this.mmBg, 0, 0, MM_W, MM_H);
    x.lineJoin = 'round';
    const mx = (v) => (v - MM_X0) * MM_S, mz = (v) => (v - MM_Z0) * MM_S;
    // 当前路径描两遍：先宽一号的暗边，再是亮色本身——亮色标记在草地、沥青、屋顶上都看得清
    const line = (w, col) => { x.lineWidth = w + 1.6; x.strokeStyle = 'rgba(0,0,0,0.6)'; x.stroke(); x.lineWidth = w; x.strokeStyle = col; x.stroke(); };
    // 当前路径：暗边 + 白边 + 填色（角色标记）
    const dot = (col) => { x.lineWidth = 3.6; x.strokeStyle = 'rgba(0,0,0,0.6)'; x.stroke(); x.lineWidth = 1.8; x.strokeStyle = '#ffffff'; x.stroke(); x.fillStyle = col; x.fill(); };
    if (g.mode.id === 'conquest') {
      for (const p of g.mode.pts) {
        const col = p.owner ? TEAMS[p.owner].color : '#ffffff';
        x.beginPath(); x.arc(mx(p.x), mz(p.z), p.r * MM_S, 0, TAU);
        x.globalAlpha = 0.22; x.fillStyle = col; x.fill(); x.globalAlpha = 1;
        line(1.5, col);
      }
    }
    // 补给点：粉色十字；被捡走后还在冷却的画淡
    const spots = g.pickups ? g.pickups.list : g.world.pickups.map(([px, pz]) => ({ x: px, z: pz, active: true }));
    for (const p of spots) {
      const px = mx(p.x), pz = mz(p.z);
      x.globalAlpha = p.active ? 1 : 0.35;
      x.beginPath(); x.moveTo(px - 3, pz); x.lineTo(px + 3, pz); x.moveTo(px, pz - 3); x.lineTo(px, pz + 3);
      line(2, '#ff8fa8');
    }
    x.globalAlpha = 1;
    if (g.mode.id === 'garden' && g.mode.tree) {
      for (const t of g.mode.trees) { // 两棵生命之树各画一圈标记
        x.beginPath(); x.arc(mx(t.pos.x), mz(t.pos.z), 6, 0, TAU);
        line(1.8, '#b9ff7a');
      }
    }
    // 友方先画、敌方后画：两个标记叠在一起时敌方不会被盖住
    for (const pass of [true, false]) {
      for (const c of g.chars) {
        if (!c.alive || c === ch || (c.burrow && c.team !== me) || (c.team === me) !== pass) continue;
        if (!pass && c.revealT < g.time) continue;
        const px = mx(c.pos.x), pz = mz(c.pos.z);
        x.beginPath();
        if (pass) x.arc(px, pz, c.isHuman ? 4.6 : 3.2, 0, TAU); // 友方：圆点（其他玩家画大一号，一眼找得到）
        else { const s = c.isBoss ? 6 : 4.4; x.moveTo(px, pz - s); x.lineTo(px + s, pz); x.lineTo(px, pz + s); x.lineTo(px - s, pz); x.closePath(); } // 敌方：菱形（首领更大）
        dot(pass ? TEAMS[c.team].color : c.isBoss ? '#ffb020' : '#ff4a4a');
      }
    }
    if (ch && ch.alive) {
      const px = mx(ch.pos.x), pz = mz(ch.pos.z), a = g.player.yaw;
      x.save(); x.translate(px, pz); x.rotate(Math.atan2(Math.sin(a), -Math.cos(a)));
      // 视野扇形：从箭头向前张开，淡淡的
      const cone = x.createRadialGradient(0, 0, 3, 0, 0, 26);
      cone.addColorStop(0, 'rgba(255,255,255,0.5)'); cone.addColorStop(1, 'rgba(255,255,255,0)');
      x.beginPath(); x.moveTo(0, 0); x.arc(0, 0, 26, -Math.PI / 2 - 0.6, -Math.PI / 2 + 0.6); x.closePath();
      x.fillStyle = cone; x.fill();
      // 自己：白色箭头
      x.beginPath(); x.moveTo(0, -6.5); x.lineTo(4.8, 4.6); x.lineTo(0, 2.2); x.lineTo(-4.8, 4.6); x.closePath();
      x.lineWidth = 3; x.strokeStyle = 'rgba(0,0,0,0.7)'; x.stroke();
      x.fillStyle = '#ffffff'; x.fill();
      x.restore();
    }
  }

  /** 结算面板：本局个人数据 */
  end() {
    const ch = this.game.player.ch;
    if (!ch) return '';
    const v = [ch.kills, ch.deaths, Math.round(ch.dmgDealt), Math.round(ch.healing)];
    return '<div class="stats">' + STAT.map((s, i) => '<div><i>' + s[0] + '</i><b>' + v[i] + '</b>' + s[1] + '</div>').join('') + '</div>';
  }
}
