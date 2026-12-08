// 职业头像：由生图模型按游戏内的职业模型生成（参考图见 tests/portrait-ref.mjs），构建时内联成 data URL
import puff from '../assets/portraits/puff.jpg';
import spike from '../assets/portraits/spike.jpg';
import lumen from '../assets/portraits/lumen.jpg';
import shell from '../assets/portraits/shell.jpg';
import corn from '../assets/portraits/corn.jpg';
import office from '../assets/portraits/office.jpg';
import chef from '../assets/portraits/chef.jpg';
import fire from '../assets/portraits/fire.jpg';
import wrestler from '../assets/portraits/wrestler.jpg';
import imp from '../assets/portraits/imp.jpg';
import boss from '../assets/portraits/boss.jpg';
import mech from '../assets/portraits/mech.jpg';

/** 职业 id → 头像（data URL）；没有头像的职业在界面上退回 emoji 图标 */
export const PORTRAITS = { puff, spike, lumen, shell, corn, office, chef, fire, wrestler, imp, boss };
/** 机甲的头像（骑上机甲时生命面板左边的头像；参考图是机甲的技能图标和职业头像的画风） */
export const MECH_PORTRAIT = mech;
