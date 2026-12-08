// 武器图标：每个可选职业一张卡通图标（生图模型按游戏里武器的造型与配色生成，构建时内联成 data URL）
import puff from '../assets/weapons/weapon-puff.jpg';
import spike from '../assets/weapons/weapon-spike.jpg';
import lumen from '../assets/weapons/weapon-lumen.jpg';
import shell from '../assets/weapons/weapon-shell.jpg';
import corn from '../assets/weapons/weapon-corn.jpg';
import office from '../assets/weapons/weapon-office.jpg';
import chef from '../assets/weapons/weapon-chef.jpg';
import fire from '../assets/weapons/weapon-fire.jpg';
import wrestler from '../assets/weapons/weapon-wrestler.jpg';
import imp from '../assets/weapons/weapon-imp.jpg';
import mechAtomic from '../assets/weapons/mech-atomic.jpg';
import mechStomp from '../assets/weapons/mech-stomp.jpg';
import mechDismount from '../assets/weapons/mech-dismount.jpg';

/** 职业 id → 武器图标（data URL）；没有图标的职业不显示。mech 是骑上机甲后的原子吐息 */
export const WEAPON_ICONS = { puff, spike, lumen, shell, corn, office, chef, fire, wrestler, imp, mech: mechAtomic };
/** 机甲技能栏用的图标（data URL）：原子吐息（左键提示）、震地践踏（Shift）、下机（E） */
export const MECH_ICONS = { atomic: mechAtomic, stomp: mechStomp, dismount: mechDismount };
