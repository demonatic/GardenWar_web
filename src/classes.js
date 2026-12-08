// 职业数据表：属性、武器、技能、终极技能，以及电脑角色的技能使用规则
import { AB } from './abilities.js';

/** 换弹时间统一系数：所有武器的换弹时间统一减少 20%。武器表里写的仍是原始秒数，proj() 与下面唯一的非 proj 武器（香橼的橙色激光）各自乘一次 */
const RELOAD_K = 0.8;
/** 原始秒数 → 实际换弹秒数；保留三位小数，免得 2.2 × 0.8 算成 1.7600000000000002 */
const reloadSec = (s) => Math.round(s * RELOAD_K * 1000) / 1000;

/** 弹道武器的默认值。falloff: [起始距离, 结束距离, 最低倍率] —— 直击伤害按飞行距离从 100% 线性降到最低倍率（见 projectiles.js 的 hitTarget）；溅射与灼烧不跟着衰减 */
const proj = (o) => {
  const w = {
    type: 'proj', damage: 10, pellets: 1, spread: 0.01, bloom: 0.003, maxBloom: 0.04, interval: 0.2, auto: true, mag: 20, reload: 1.8,
    speed: 90, range: 60, radius: 0.08, headMul: 1.5, recoil: 0.4, kind: 'pea', color: 0xffffff, sfx: 'shot', flash: 1, ...o,
  };
  w.reload = reloadSec(w.reload);
  return w;
};

export const TEAMS = {
  plants: { id: 'plants', name: '植物', color: '#6fdc4a', hex: 0x6fdc4a, classes: ['puff', 'spike', 'lumen', 'shell', 'corn'] },
  zombies: { id: 'zombies', name: '僵尸', color: '#b58cff', hex: 0xb58cff, classes: ['office', 'chef', 'fire', 'wrestler', 'imp'] },
};

/** 界面里职业卡片的排列顺序（菜单、选人界面与数字键编号都按它）；电脑阵容的分配顺序仍是 TEAMS[team].classes */
export const UI_ORDER = ['puff', 'corn', 'spike', 'lumen', 'shell', 'imp', 'office', 'chef', 'wrestler', 'fire'];

/** 界面里可选的职业（按 UI_ORDER 排好、去掉首领）；给了阵营就只返回该阵营的 */
export const uiClasses = (team) => UI_ORDER.map((id) => CLASSES[id]).filter((c) => !c.boss && (!team || c.team === team));

const seen = (t) => !!t && t.alive;
const allyHurt = (ch, g) => g.chars.some((a) => a.alive && a.team === ch.team && a !== ch && a.hp < a.maxHp * 0.7 && a.pos.distanceTo(ch.pos) < 12);

const _la = { x: 0, y: 0, z: 0 }, _lb = { x: 0, y: 0, z: 0 };
/** 贴地的弹道（从约 0.9 米高到目标脚下 0.6 米）有没有被矮掩体挡住：抛掷物飞得低，眼睛看得见不代表扔得过去 */
const lowPathClear = (ch, g, t) => {
  _la.x = ch.pos.x; _la.y = ch.pos.y + 0.9; _la.z = ch.pos.z;
  _lb.x = t.pos.x; _lb.y = t.pos.y + 0.6; _lb.z = t.pos.z;
  return g.hasLOS(_la, _lb, ch.team, 0);
};

export const CLASSES = {
  puff: {
    id: 'puff', team: 'plants', name: '电爆豌豆', short: '电爆豌豆', role: '突击', icon: '🟢',
    desc: '射速略慢于向日葵的单发连射射手。豌豆一发一发稳定命中，高跳爆豆让豌豆落地开花。',
    hp: 100, speed: 6.7, radius: 0.45, height: 1.65, bodyH: 1.0, headY: 1.45, headR: 0.46,
    stats: { hp: 2, power: 4, speed: 5 },
    weapon: proj({ name: '豌豆连射', damage: 17, spread: 0.006, bloom: 0.002, maxBloom: 0.03, interval: 0.18, auto: true, mag: 28, playerMag: 30, reload: 1.7, speed: 80, range: 55, falloff: [25, 50, 0.6], kind: 'pea', color: 0x8fe05a, recoil: 0.35, flash: 1.1, sfx: 'pea', ground: { r: 2.8, dmg: 9, g: 7 } }),
    abilities: [
      { id: 'bounce', name: '高跳爆豆', icon: '💥', cd: 10, desc: '6 秒内可以跳得很高、移速 +30%，豌豆落地会爆裂并溅射伤害', fn: AB.puffBounce },
      { id: 'cherry', name: '樱桃炸弹', icon: '🍒', cd: 11, desc: '扔出樱桃炸弹，落地后点燃引信，约 1 秒后大范围爆炸：正中 150 伤害，中圈 70%、外圈 40%', fn: AB.puffCherry },
    ],
    ult: { id: 'storm', name: '豌豆风暴', icon: '🌪️', desc: '6 秒内风暴环绕自身、治疗队友；普攻和技能带雷电，电击命中的敌人，靠近的敌人也会被身上的雷电电击', fn: AB.puffStorm },
    ai: {
      range: [6, 16],
      ab: [
        (ch, g, t, d, vis) => vis && d < 18 && ch.grounded,
        (ch, g, t, d, vis) => vis && d > 4 && d < 26,
      ],
      ult: (ch, g, t, d, vis) => vis && d < 9,
    },
  },

  spike: {
    id: 'spike', team: 'plants', name: '激光刺刺', short: '激光刺刺', role: '狙击', icon: '🌵',
    desc: '远距离一击致命的针刺狙击手。爆头伤害极高；可以切换成连发模式泼洒针刺，还能放出洋葱飞行器沿直线一路轰炸。',
    hp: 90, speed: 6.3, radius: 0.42, height: 2.1, bodyH: 1.4, headY: 1.88, headR: 0.36,
    stats: { hp: 2, power: 5, speed: 3 },
    // 狙击模式：弹道是一道红色激光——外层红色光束（两侧带一圈柔光晕）+ 亮白内芯，整条弹道停留片刻再淡出；音效是单独的 snipe
    // 像素限宽 10~24 是含光晕的带子宽度：远处也看得清，枪口附近又不会粗得糊住画面
    weapon: proj({ name: '针刺狙击枪', damage: 44, spread: 0.0015, bloom: 0.004, maxBloom: 0.03, interval: 0.8, auto: false, mag: 8, reload: 2.0, speed: 220, range: 130, kind: 'needle', color: 0xff3a22, headMul: 1.9, recoil: 2, flash: 3.2, fx: 'spike', streak: 0.5, streakW: 0.29, streakColor: 0xff2a1a, coreW: 0.055, coreColor: 0xffd9cf, minPx: 10, maxPx: 24, solid: 0.92, sfx: 'snipe' }),
    // 连发模式（按 E 切换）：伤害低、射速快、弹匣大
    weaponAlt: proj({ name: '针刺连射', damage: 7, spread: 0.011, bloom: 0.0012, maxBloom: 0.03, interval: 0.12, auto: true, mag: 30, reload: 2.0, speed: 200, range: 90, falloff: [25, 55, 0.8], kind: 'needle', color: 0xfff0c0, headMul: 1.5, recoil: 0.45, flash: 1.3, fx: 'spike', streak: 0.3, streakW: 0.04, sfx: 'needle' }),
    abilities: [
      { id: 'onion', name: '洋葱飞行器', icon: '🧅', cd: 14, desc: '放出洋葱飞行器：沿准星方向笔直飞到地图尽头，一路投下土豆地雷，落地 1 秒后引爆（正中 85 伤害，中圈 70%、外圈 40%）', fn: AB.spikeDrone },
      { id: 'mode', name: '连发 / 狙击', icon: '🎯', iconAlt: '⚡', cd: 1, desc: '在连发（低伤害、高射速）与狙击（高伤害、低射速）之间切换', fn: AB.spikeMode },
    ],
    ult: { id: 'rain', name: '针雨', icon: '🌧️', desc: '3.4 秒内不耗弹药地自动连射狙击激光，每秒 2 发', fn: AB.spikeRain },
    ai: {
      range: [16, 38], head: true,
      ab: [
        (ch, g, t, d, vis) => vis && d > 5 && d < 40,
        // 敌人贴近了切连发，拉开了再切回狙击
        (ch, g, t, d, vis) => vis && ((d < 13 && ch.fireMode === 0) || (d > 19 && ch.fireMode === 1)),
      ],
      ult: (ch, g, t, d, vis) => vis && d > 8,
    },
  },

  lumen: {
    id: 'lumen', team: 'plants', name: '彩虹葵葵', short: '彩虹葵葵', role: '支援', icon: '🌻',
    desc: '团队的治疗核心。阳光花盆会与靠近的队友连起彩虹，持续回血并提升伤害。阳光弹命中后会灼烧敌人 3 秒。',
    hp: 110, speed: 6.1, radius: 0.42, height: 2.2, bodyH: 1.15, headY: 1.5, headR: 0.42,
    stats: { hp: 3, power: 2, speed: 3 },
    weapon: proj({ name: '阳光弹', damage: 9, spread: 0.014, interval: 0.13, mag: 40, reload: 1.7, speed: 85, range: 55, kind: 'sun', color: 0xffd23a, splash: { r: 1.5, dmg: 3, noFx: true }, burn: [3, 5], recoil: 0.25, flash: 1.2, sfx: 'sun' }),
    passive: { name: '阳光恩泽', desc: '持续治疗 8 米内的队友（每秒 7 点）', radius: 8, hps: 7 },
    abilities: [
      { id: 'pot', name: '阳光花盆', icon: '🪴', cd: 14, desc: '在面前 6 米内放下种着小向日葵的花盆，14 秒内与靠近的队友连起彩虹：持续回血并增加 15% 伤害', fn: AB.lumenPot },
      { id: 'flash', name: '致盲闪光', icon: '✨', cd: 11, desc: '致盲前方扇形范围内的敌人 3 秒', fn: AB.lumenFlash },
    ],
    ult: { id: 'moon', name: '艳阳护佑', icon: '☀️', desc: '治疗自己与 17 米内队友 80 点，并减伤 50% 持续 5.5 秒', fn: AB.lumenMoon },
    ai: {
      range: [9, 20],
      ab: [
        (ch, g, t, d, vis, low) => low || allyHurt(ch, g),
        (ch, g, t, d, vis) => vis && d < 14,
      ],
      ult: (ch, g, t, d, vis) => vis && (ch.hp < ch.maxHp * 0.5 || allyHurt(ch, g)),
    },
  },

  shell: {
    id: 'shell', team: 'plants', name: '香橼', short: '香橼', role: '重装', icon: '🍊',
    desc: '皮糙肉厚的激光压制者。橙色激光持续灼烧对手，手臂能量屏障可以边走边挡。',
    hp: 180, speed: 5.2, radius: 0.68, height: 1.5, bodyH: 0.92, headY: 0.9, headR: 0.55,
    scale: 1.15, // 模型整体放大 15%：命中判定（躯干圆柱、头部球）跟着放大，更容易被打中；移动碰撞半径与身高不变，不影响寻路
    stats: { hp: 5, power: 4, speed: 2 },
    weapon: { type: 'beam', name: '橙色激光', damage: 10, tick: 0.1, cost: 1, mag: 60, reload: reloadSec(2.4), auto: true, range: 26, radius: 0.1, headMul: 1.2, color: 0xff8a1e, sfx: 'laser' },
    abilities: [
      { id: 'shield', name: '能量屏障', icon: '🛡️', cd: 13, desc: '一只手臂展开随你移动的能量屏障，抵挡 420 点伤害，破裂后进入冷却', fn: AB.shellShield },
      { id: 'slam', name: '震地猛击', icon: '💥', cd: 9, desc: '跃起后砸向地面，击飞并伤害周围敌人', fn: AB.shellSlam },
    ],
    ult: { id: 'mortar', name: '巨型柑橘炮弹', icon: '🍊', desc: '向准星处发射巨型柑橘，造成大范围爆炸', fn: AB.shellMortar },
    ai: {
      range: [5, 13],
      ab: [
        (ch, g, t, d, vis) => vis && !ch.armShield && d < 22 && (g.time - ch.lastHurt < 2 || d > 7),
        (ch, g, t, d, vis) => vis && d < 7,
      ],
      ult: (ch, g, t, d, vis) => vis && d > 7 && d < 45,
    },
  },

  corn: {
    id: 'corn', team: 'plants', name: '炸炸玉米', short: '炸炸玉米', role: '压制', icon: '🌽',
    desc: '双手各握一把玉米加特林：按住扳机先预热，转速起来后玉米粒暴雨般泼出。玉米加农炮平射轰击，火箭跳喷着玉米粒升空并可转向。',
    hp: 120, speed: 6.0, radius: 0.46, height: 2.1, bodyH: 1.25, headY: 1.55, headR: 0.38,
    stats: { hp: 3, power: 4, speed: 3 },
    ultCharge: 1.15, // 大招充能速度倍率：自然充能与造成伤害换来的充能都乘上它（见 character.js 的 update / addUlt）
    // 双持加特林：dual = 两把枪各打一发；interval 是冷枪的射速，intervalHot 是转速拉满后的射速，
    // spinUp / spinDown 是转速从 0 到 1、从 1 到 0 各要多少秒（见 character.js 的 weapon()）
    weapon: proj({ name: '双持玉米加特林', damage: 5, spread: 0.01, bloom: 0.0006, maxBloom: 0.022, interval: 0.16, intervalHot: 0.06, spinUp: 0.9, spinDown: 1.4, dual: true, auto: true, mag: 64, reload: 2.6, speed: 95, range: 60, falloff: [22, 45, 0.55], radius: 0.07, kind: 'kernel', color: 0xffd84a, headMul: 1.4, recoil: 0.16, flash: 0.9, sfx: 'kernel', sfxSample: 'cornGatling', pitchSpin: [0.92, 1.08] }),
    abilities: [
      { id: 'cannon', name: '玉米加农炮', icon: '🌽', cd: 12, desc: '平射一发玉米加农炮：沿准星方向直线飞行，命中后大范围爆炸', fn: AB.cornCannon },
      { id: 'rocket', name: '火箭跳', icon: '💨', cd: 10, desc: '向下喷射玉米粒把自己推上天，空中可以用方向键划出弧线；玉米粒砸到地面会爆炸', fn: AB.cornRocket },
    ],
    ult: { id: 'barrage', name: '玉米火箭炮', icon: '🚀', desc: '向准星处连续抛射 18 发小玉米加农炮，落地爆炸覆盖一大片区域', fn: AB.cornBarrage },
    ai: {
      range: [7, 18],
      ab: [
        (ch, g, t, d, vis) => vis && d > 5 && d < 45,
        // 敌人贴脸时火箭跳：脚下喷出的玉米粒正好炸到对方，自己还能拉开距离
        (ch, g, t, d, vis) => vis && d < 6 && ch.grounded,
      ],
      ult: (ch, g, t, d, vis) => vis && d > 7 && d < 45,
    },
  },

  office: {
    id: 'office', team: 'zombies', name: '步兵僵尸 · 老兵', short: '老兵', role: '突击', icon: '🧟',
    desc: '诸葛连弩三连发的中距离射手。震荡光球能把扎堆的敌人震飞，背上的火箭筒负责轰击远处的敌人。',
    hp: 100, speed: 6.4, radius: 0.42, height: 1.95, bodyH: 1.4, headY: 1.7, headR: 0.28,
    stats: { hp: 2, power: 4, speed: 4 },
    weapon: proj({ name: '诸葛连弩', damage: 15, spread: 0.008, interval: 0.8, burst: 3, burstGap: 0.085, mag: 30, playerMag: 30, reload: 1.9, speed: 120, range: 70, falloff: [30, 60, 0.6], kind: 'bolt', color: 0xffe9a0, headMul: 1.8, recoil: 0.55, flash: 1.2, streak: 0.3, streakW: 0.045, sfx: 'bow' }), // playerMag：玩家的弹匣固定 30 发，不吃 +25% 的加成（电脑本来就是 30 发）
    abilities: [
      { id: 'orb', name: '震荡光球', icon: '🔮', cd: 12, desc: '射出一颗小光球，飞到落点后先坍缩 1.5 秒，再扩张成能量泡：泡壁扫过的敌人受到 45 点伤害并被震飞', fn: AB.officeOrb },
      { id: 'rocket', name: '火箭筒', icon: '🚀', cd: 8, desc: '弯腰从背上发射火箭弹：沿直线平飞，命中后爆炸造成范围伤害', fn: AB.officeRocket },
    ],
    ult: { id: 'overtime', name: '火力全开', icon: '🔥', desc: '6 秒内伤害 +50%、不消耗弹药，火箭筒也不进冷却', fn: AB.officeOvertime },
    ai: {
      range: [8, 22],
      ab: [
        (ch, g, t, d, vis) => vis && d > 6 && d < 30,
        (ch, g, t, d, vis) => vis && d > 6 && d < 24,
      ],
      ult: (ch, g, t, d, vis) => vis && d < 30,
    },
  },

  chef: {
    id: 'chef', team: 'zombies', name: '海盗船长', short: '海盗船长', role: '炮击', icon: '🏴‍☠️',
    desc: '手拿大炮的远距离炮手。炮弹飞得慢，但落地会炸开一片；能变成火药桶冲进敌阵，引爆后把自己炸上天再从空中轰击，也能放出无人机持续支援。',
    hp: 130, speed: 5.9, radius: 0.45, height: 2.2, bodyH: 1.4, headY: 1.7, headR: 0.3,
    stats: { hp: 3, power: 5, speed: 3 },
    weapon: proj({ name: '船长手炮', damage: 85, spread: 0.006, bloom: 0, interval: 1.5, auto: true, mag: 5, reload: 2.5, speed: 80, gravity: 4, range: 70, kind: 'ball', color: 0x2a2a2e, headMul: 1.0, splash: { r: 4.4, dmg: 58, knock: 5, up: 4 }, recoil: 2.4, flash: 3, sfx: 'cannon' }),
    abilities: [
      { id: 'barrel', name: '火药桶', icon: '🛢️', cd: 12, desc: '自己变成火药桶：不能开火、移速降到 80%，敌人打的是桶；5 秒后自动引爆（不能提前引爆，桶有 100 点血，被打爆也会提前炸），爆炸伤害 50 并把自己炸到约 8 米高，方便从空中用手炮向下轰击', fn: AB.pirateBarrel },
      { id: 'drone', name: '无人机', icon: '🛸', cd: 20, desc: '向前丢出一架无人机：自动锁定附近敌人，绕着它盘旋并持续发射激光，14 秒后消失；只有 60 点血，可以被打爆', fn: AB.pirateDrone },
    ],
    ult: { id: 'barrage', name: '定点炮击', icon: '🎯', desc: '进入俯瞰，在地图上标点（移动鼠标选位置，WASD 平移视野，左键确认，右键或再按 Q 取消）：2 秒后舰炮开火，炮弹 1 秒后落地；爆炸范围大，越靠近中心伤害越高', aim: true, fn: AB.pirateBarrage },
    ai: {
      range: [7, 18],
      ab: [
        (ch, g, t, d, vis) => vis && d > 3.5 && d < 12 && !ch.barrel,
        (ch, g, t, d, vis) => vis && d < 26,
      ],
      ult: (ch, g, t, d, vis) => vis && d < 30, // 定点炮击：30 米内看得见目标就标点
    },
  },

  fire: {
    id: 'fire', team: 'zombies', name: '建筑工', short: '建筑工', role: '炮台', icon: '👷',
    desc: '射钉枪的弹道会下坠，需要抬高准星。炮台提供原地高射速，钻头可以钻地穿行。',
    hp: 125, speed: 6.0, radius: 0.45, height: 2.05, bodyH: 1.4, headY: 1.72, headR: 0.3,
    stats: { hp: 3, power: 3, speed: 4 },
    weapon: proj({ name: '射钉枪', damage: 20, spread: 0.012, bloom: 0.002, maxBloom: 0.03, interval: 0.2, mag: 28, reload: 1.7, speed: 95, gravity: 5, range: 62, falloff: [28, 55, 0.7], kind: 'nail', color: 0xdfe6ee, headMul: 1.5, recoil: 0.5, flash: 1.3, streak: 0.25, streakW: 0.035, sfx: 'nail' }),
    abilities: [
      { id: 'turret', name: '架设炮台', icon: '🔫', cd: 14, desc: '原地坐上炮台 9 秒：射速翻倍、单发伤害 −15%、不耗弹药、受到伤害减少 40%，再按一次下炮台', fn: AB.builderTurret },
      { id: 'drill', name: '钻地', icon: '🔩', cd: 12, desc: '化身钻头钻入地下移动 4.5 秒：无法被击中，破土时击飞周围敌人', fn: AB.builderDrill },
    ],
    ult: { id: 'blast', name: '黄色炸药', icon: '🧨', desc: '原地丢下一捆黄色炸药，引线烧 2 秒后引爆：正中 165 伤害，中圈 70%、外圈 40%', fn: AB.builderBlast },
    ai: {
      range: [8, 18],
      ab: [
        (ch, g, t, d, vis) => vis && !ch.mount && d > 7 && d < 28,
        (ch, g, t, d, vis, low) => (low && d < 14) || (vis && d > 17),
      ],
      ult: (ch, g, t, d, vis) => vis && d < 6, // 炸药丢在脚边：敌人贴到 6 米内才丢
    },
  },

  wrestler: {
    id: 'wrestler', team: 'zombies', name: '橄榄球运动员', short: '橄榄球', role: '重装', icon: '🏈',
    desc: '高血量的球场霸主。橄榄球投掷又快又密，擒抱冲撞能把敌人撞飞，铁盾可挡住正面伤害。',
    hp: 200, speed: 5.9, radius: 0.62, height: 2.35, bodyH: 1.7, headY: 2.1, headR: 0.32,
    stats: { hp: 5, power: 4, speed: 4 },
    weapon: proj({ name: '橄榄球', damage: 8, spread: 0.01, bloom: 0.002, maxBloom: 0.028, interval: 0.14, auto: true, mag: 30, playerMag: 40, reload: 2.2, speed: 90, range: 55, falloff: [18, 40, 0.5], kind: 'football', color: 0x8a4a22, headMul: 1.5, recoil: 0.6, flash: 1, sfx: 'pass' }),
    abilities: [
      { id: 'charge', name: '擒抱冲撞', icon: '🐂', cd: 8, desc: '向前冲锋，把沿途的敌人撞飞', fn: AB.footballCharge },
      { id: 'shield', name: '铁盾', icon: '🛡️', cd: 12, desc: '在面前举起铁盾，抵挡 380 点伤害，破裂后进入冷却', fn: AB.footballShield },
    ],
    ult: { id: 'touchdown', name: '达阵时刻', icon: '🏆', desc: '8 秒内伤害翻倍、移速 +35%、减伤 50%', fn: AB.footballTouchdown },
    ai: {
      range: [5, 14],
      ab: [
        (ch, g, t, d, vis) => vis && d > 6 && d < 20,
        (ch, g, t, d, vis) => vis && !ch.armShield && d < 26 && g.time - ch.lastHurt < 2,
      ],
      ult: (ch, g, t, d, vis) => vis && d < 10,
    },
  },

  imp: {
    id: 'imp', team: 'zombies', name: '机甲小鬼', short: '机甲小鬼', role: '游击/机甲', icon: '👨‍🚀',
    desc: '背着喷气背包的小个子宇航员。跳得更高，空中长按空格喷气悬浮；双手各握一把脉冲手枪轮流开火。个子小、血量低；还能呼叫机械哥斯拉空投，骑上去喷原子吐息、震地践踏。',
    hp: 75, speed: 6.9, radius: 0.36, height: 1.44, bodyH: 0.8, headY: 1.02, headR: 0.3,
    stats: { hp: 1, power: 3, speed: 5 },
    weapon: proj({ name: '脉冲双枪', damage: 10.8, spread: 0.011, bloom: 0.0013, maxBloom: 0.026, interval: 0.05, carry: true, auto: true, mag: 36, reload: 1.6, speed: 110, range: 60, falloff: [15, 45, 0.5], kind: 'pulse', color: 0x4fe8ff, headMul: 1.5, recoil: 0.3, flash: 1.1, sfx: 'blaster' }), // 不带曳光线：一粒粒发亮的蓝色弹丸；枪声用内嵌的 blaster 采样（普通射击与旋转扫射共用）；每秒 20 发，冷却的零头结转（见 character.js 的 shoot）
    jump: 1.4, // 起跳速度是普通角色的 1.4 倍：跳起约 3.1 米（普通角色约 1.6 米）
    // 喷气背包：fuel 燃料（秒）、v0 上升速度降到多少以下才点火（接近最高点）、brake 刹车力度、recharge 落地后每秒回充
    hover: { name: '喷气背包', icon: '🎒', desc: '空中长按空格喷气悬浮，最多 2.6 秒；落地后燃料自动回充', fuel: 2.6, v0: 1.5, brake: 8, recharge: 1.8 },
    mech: { id: 'mech', name: '机甲空投', icon: '🦖', cd: 60, desc: '召唤一台带翅膀的机械哥斯拉空投到身边并骑上去（400 血 + 400 护盾，护盾先于生命吸收伤害；伤害全部由机甲承受）：骑乘期间武器换成原子吐息（按住开火键蓄力后喷射，光束穿过的敌人每秒 90 伤害，一次最多喷 5 秒，喷满后冷却 3 秒；没喷满就松手不进冷却），Shift 震地践踏、E 下机，空格改成翅膀（按住展翼爬升，消耗飞翼之力；松开后滑翔并慢慢回充，落地回满），自己的技能与喷气背包停用', fn: AB.impMech },
    abilities: [
      { id: 'rocket', name: '火箭推进', icon: '🚀', cd: 7, desc: '朝方向键所指的方向火箭推进约 11 米；不按方向键时默认向前。腾空时也能用，推进期间不下坠', fn: AB.impRocket },
      { id: 'spin', name: '旋转扫射', icon: '💃', cd: 12, desc: '3 秒内仰着身子张开双臂快速转圈（每秒约 2.5 圈），双枪以每秒 80 发向四周泼洒脉冲弹，周围 4 米内的敌人持续掉血，越近越疼（1 米内每 0.25 秒 27 血，4 米处 4.5 血），自己少受 20% 伤害；期间可以照常移动、跳跃和喷气，不耗弹药', fn: AB.impSpin },
    ],
    ult: { id: 'void', name: '坍缩奇点', icon: '🕳️', desc: '朝准星处扔出一颗奇点弹，落地后空间向内塌陷成一团黑洞，瞬间把 10 米内的敌人拽到身边并眩晕约 1 秒，随后湮灭爆炸（中心 110 伤害）', fn: AB.impVoid },
    ai: {
      range: [6, 16],
      ab: [
        // 火箭推进：血量低又被贴住时朝移动方向冲出去脱身；敌人不远不近时冲上去
        (ch, g, t, d, vis, low) => !ch.dash && ((low && d < 12) || (vis && d > 8 && d < 15)),
        // 旋转扫射：敌人贴近时边转边扫
        (ch, g, t, d, vis) => vis && d < 11,
      ],
      // 坍缩奇点：敌人在 5~24 米内、看得见，而且贴地的弹道没被矮掩体挡住时才扔（砸在掩体上黑洞就开在半路）
      ult: (ch, g, t, d, vis) => vis && d > 5 && d < 24 && lowPathClear(ch, g, t),
      // 机甲空投：看得见敌人且在 18 米内就召唤；没看见敌人时偶尔也召（每 0.3 秒判定一次，大约 5 秒内）
      mech: (ch, g, t, d, vis) => (vis && d < 18) || (!vis && Math.random() < 0.06),
    },
  },

  boss: {
    id: 'boss', team: 'zombies', name: '拆迁者', short: '拆迁者', role: '首领', icon: '👷', boss: true,
    desc: '戴着安全帽的巨型僵尸，抡起大锤砸向一切。',
    hp: 3200, speed: 2.7, radius: 1.25, height: 4.6, bodyH: 3.1, headY: 3.95, headR: 0.6,
    stats: { hp: 5, power: 5, speed: 1 },
    weapon: { type: 'melee', name: '大锤', damage: 70, interval: 2.6, range: 4.6, angle: 1.0, sfx: 'swing' },
    abilities: [], ult: null,
    ai: { range: [0, 4], noFlee: true },
  },
};
