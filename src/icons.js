// 技能图标：机甲小鬼、老兵、建筑工三个职业整栏的卡通图标，以及电爆豌豆的职业图标（生图模型按武器图标的风格生成，构建时内联成 data URL）
import impRocket from '../assets/abilities/imp-rocket.jpg';
import impSpin from '../assets/abilities/imp-spin.jpg';
import impMech from '../assets/abilities/imp-mech.jpg';
import impVoid from '../assets/abilities/imp-void.jpg';
import officeRocket from '../assets/abilities/office-rocket.jpg';
import officeOvertime from '../assets/abilities/office-overtime.jpg';
import fireTurret from '../assets/abilities/fire-turret.jpg';
import fireDrill from '../assets/abilities/fire-drill.jpg';
import fireBlast from '../assets/abilities/fire-blast.jpg';
import classPuff from '../assets/classes/class-puff.jpg';
import heart from '../assets/ui/icon-heart.png';
import shield from '../assets/ui/icon-shield.png';
import plantsLogo from '../assets/ui/logo-plants.jpg';
import zombiesLogo from '../assets/ui/logo-zombies.jpg';

/** 职业 id → { 技能 id: 图标（data URL） }；技能栏、职业详情、击杀播报、状态栏里替换掉原来的 emoji */
export const ABILITY_ICONS = {
  imp: { rocket: impRocket, spin: impSpin, mech: impMech, void: impVoid },
  office: { rocket: officeRocket, overtime: officeOvertime },
  fire: { turret: fireTurret, drill: fireDrill, blast: fireBlast },
};
/** 职业 id → 职业图标（data URL）；只在选人列表、阵亡面板等原来是 emoji 的地方用 */
export const CLASS_ICONS = { puff: classPuff };
/** 生命面板里数字前面的两个图标（data URL）：爱心 = 生命，盾牌 = 护盾 */
export const VITALS_ICONS = { heart, shield };
/** 顶部计分板两端的队徽（data URL）：植物、僵尸 */
export const TEAM_ICONS = { plants: plantsLogo, zombies: zombiesLogo };
