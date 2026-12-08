// 游戏模式：团队死斗 / 花园保卫 / 据点争夺
import * as THREE from 'three';
import { TEAMS } from './classes.js';
import { Structure } from './character.js';
import { rand, pick, clamp, fmtTime } from './util.js';
import { groundAt, ceilAt, raycast } from './physics.js';

const _c = new THREE.Color();
const NEUTRAL = 0xf2f2f2;
/** 团队死斗：累计给队友治疗多少点换 1 分（击杀 1 分相当于约 100～200 点伤害，治疗略低于伤害） */
const HEAL_PER_PT = 200;
/** 玩家的重生时间固定 4 秒：前 3 秒镜头留在尸体处，最后 1 秒切成俯瞰全图的视角；电脑沿用各模式自己的时间 */
export const PLAYER_RESPAWN = 4;
/** 复活读秒结束后，玩家要按空格键才加入战场；最多再等这么久，超时自动加入 */
export const JOIN_WAIT = 5;

/** 模式基类：负责出生点、重生时间与胜负判定 */
class BaseMode {
  constructor(game, id) {
    this.game = game; this.id = id;
    this.name = ''; this.desc = '';
    this.over = false; this.winner = null; this.reason = '';
    this.score = { plants: 0, zombies: 0 };
    this.timeLimit = 0; this.timeLeft = 0; this.limit = 0;
  }
  init() {}
  update(dt) {}
  dispose() {}
  botGoal() { return null; }
  onKill() {}
  /** 治疗队友：各模式自己决定要不要换成分数 */
  onHeal() {}
  onStructureDestroyed() {}
  /** 联机：房主把模式状态放进快照（见 net.js 的 broadcast），客人用 applyNet 套用 */
  netState() { return null; }
  applyNet() {}
  /** 联机：房主新建了一个电脑（花园的波次僵尸、首领召来的援军），让客人也建一个木偶。名字与血量定下来之后再调用 */
  syncBot(ch) { const net = this.game.net; if (net && net.role === 'host') net.emit(['a', net.fullState(ch)]); }
  /** 玩家的重生时间固定 4 秒（见 PLAYER_RESPAWN）；电脑沿用各模式自己的时间 */
  respawnTime(ch) { return ch && ch.isHuman ? PLAYER_RESPAWN : 4; }
  canRespawn() { return !this.over; }

  /** 选一个离敌人最远的出生点。僵尸玩家改用 playerSpawnPoint（同样从东侧马路上的那几个点里挑，但靠马路正中的概率大得多）；植物一律回基地——家里白色篱笆前面的那几个点，不随机刷到半场各处（否则会复活在屋子侧面） */
  spawnPoint(ch) {
    if (ch && ch.isHuman && ch.team !== 'plants') return this.playerSpawnPoint(ch);
    const g = this.game, pts = g.world.spawns[ch.team];
    let best = pts[0], bs = -1;
    for (const p of pts) {
      let d = 1e9;
      for (const e of g.chars) if (e.alive && e.team !== ch.team) d = Math.min(d, Math.hypot(e.pos.x - p[0], e.pos.z - p[1]));
      const s = Math.min(d, 40) + rand(0, 4);
      if (s > bs) { bs = s; best = p; }
    }
    return { x: best[0] + rand(-0.7, 0.7), z: best[1] + rand(-0.7, 0.7), yaw: ch.team === 'plants' ? Math.PI / 2 : -Math.PI / 2 };
  }
  /**
   * 僵尸玩家复活的出生点（植物一律回基地，见 spawnPoint）：和电脑僵尸一样，从东侧马路上的那几个点里挑（world.spawns.zombies），
   * 但每个点的概率不一样——离马路正中越近越容易被选中（每远 8 米降到 1/e），正中那三个点合计约 87%。
   * 不看敌人在哪：马路正中被压到家门口时，玩家照样大概率从正中出来。
   */
  playerSpawnPoint(ch) {
    const pts = this.game.world.spawns.zombies, [x0, x1, z0, z1] = this.area('zombies'), cx = (x0 + x1) / 2, cz = (z0 + z1) / 2; // 马路正中 = 僵尸开局区域 [35, 45, -29, 29] 的中心 (40, 0)
    const w = pts.map((p) => Math.exp(-Math.hypot(p[0] - cx, p[1] - cz) / 8));
    let sum = 0;
    for (const v of w) sum += v;
    let r = rand(0, sum);
    for (let i = 0; i < pts.length; i++) {
      r -= w[i];
      if (r > 0) continue;
      return { x: pts[i][0] + rand(-0.7, 0.7), z: pts[i][1] + rand(-0.7, 0.7), yaw: -Math.PI / 2 };
    }
    const last = pts[pts.length - 1];
    return { x: last[0] + rand(-0.7, 0.7), z: last[1] + rand(-0.7, 0.7), yaw: -Math.PI / 2 };
  }
  spawn(ch) {
    const p = this.spawnPoint(ch);
    ch.spawn(p.x, p.z, p.yaw);
    if (ch.isPlayer) { this.game.player.onSpawn(ch); if (this.game.onPlayerSpawn) this.game.onPlayerSpawn(ch); }
  }
  /** 开局站位的区域 [x0, x1, z0, z1]：植物在本方半场靠中间的一片空地，沿 z 铺开；僵尸在东侧的沥青街道（僵尸基地）上 */
  area(team) { return team === 'plants' ? [-19, -10, -24, 24] : [35, 45, -29, 29]; }
  /** 开局站位时额外不能站的位置（各模式自己加的限制） */
  blocked() { return false; }
  /**
   * (x, z) 能不能站人：自己和周围一圈都没有障碍，地面是平的，不在泳池里，不压着补给点，头顶没有屋顶 / 树冠；
   * sky：还要求正上方一路到天都是空的（越肩机位用）。开局站位再叠加各模式自己的限制（blocked）。
   */
  openSpot(x, z, team, sky) {
    const w = this.game.world, nav = w.nav, cols = w.cols;
    for (let i = 0; i < 8; i++) if (!nav.free(x + Math.cos(i * Math.PI / 4) * 1.3, z + Math.sin(i * Math.PI / 4) * 1.3)) return false;
    if (groundAt(cols, x, z, 0, 0.6, 0) > 0.05 || ceilAt(cols, x, z, 0.4, 4.5, 0) < Infinity) return false;
    for (const p of w.pools) if (Math.abs(x - p.x) < p.hw + 1 && Math.abs(z - p.z) < p.hd + 1) return false;
    for (const p of w.pickups) if (Math.hypot(x - p[0], z - p[1]) < 3) return false;
    for (const c of w.canopies || []) if (Math.hypot(x - c[0], z - c[1]) < c[2] * 1.15 + 1) return false;
    // 越肩机位头顶不能有屋檐 / 屋顶：开场镜头要一路落到那里，机位上方有东西的话最后一段只能穿过它
    if (sky) { const h = raycast(cols, x, 60, z, 0, -1, 0, 60, 0, team); if (h && 60 - h.t > 0.05) return false; }
    return true;
  }
  /**
   * 开局站位：两队都排成 V 形——尖端站在路的正中线上，其余的人在他身后向两侧排开（点位站不了人就近挪一个能站的位置）；
   * 排不进的人再逐个挑离队友最远的位置分散展开。玩家是自己这一队的尖端。重生仍然回基地（spawnPoint；僵尸玩家见 playerSpawnPoint）。
   */
  spawnAll() {
    const g = this.game;
    const open = (x, z, team, sky) => this.openSpot(x, z, team, sky) && !this.blocked(x, z, team);
    for (const team of ['plants', 'zombies']) {
      const list = g.chars.filter((c) => !c.alive && c.team === team);
      if (!list.length) continue;
      const [x0, x1, z0, z1] = this.area(team), yaw = team === 'plants' ? Math.PI / 2 : -Math.PI / 2, cands = [], placed = [];
      for (let x = x0; x <= x1 + 1e-6; x += 1.5) for (let z = z0; z <= z1 + 1e-6; z += 1.5) {
        const px = x + rand(-0.5, 0.5), pz = z + rand(-0.5, 0.5);
        if (open(px, pz, team)) cands.push({ x: px, z: pz });
      }
      const player = list.find((c) => c.isPlayer), bots = list.filter((c) => !c.isPlayer);
      // —— 两队都排成 V 形：尖端站在路的正中线上（z = 0），其余的人在他身后向两侧排开 ——
      // 开场镜头固定落在路中间、正对对手方那段路的正中（见 player.js 的 startIntro）：有人站在路正中，镜头一落地就看得到人
      const dir = team === 'zombies' ? 1 : -1, base = team === 'zombies' ? x0 + 1.5 : x1 - 1.5; // 尖端站在最前面（靠地图中间），其余人往自己基地那边退
      // 尖端默认站在开局区域前沿往里 1.5 米；那里站不了人（据点争夺：路的正中是本方据点）就沿路正中线往地图中间找第一个能站的位置（最多 6 米）
      // 玩家在的那一队，尖端就是玩家：他身后的越肩机位也要是空地、头顶开阔（开场镜头要落到那里）。
      // 机位 = 先向玩家左手侧平移，再向后退，与 player.camera() 的算法一致。机位不是角色站位，不受各模式「开局不能站」的规则限制
      const k = player ? Math.max(1, (player.hitR || 0.45) / 0.45) : 1, side = 0.62 * k, back = 3.3 * (0.72 + 0.28 * k);
      const fits = (x, z = 0) => this.openSpot(x + Math.cos(yaw) * side - Math.sin(yaw) * back, z - Math.sin(yaw) * side - Math.cos(yaw) * back, team, true);
      let tipX = null;
      for (let s = 0; s <= 12; s++) {
        const x = base - dir * s * 0.5;
        if (open(x, 0, team) && (!player || fits(x))) { tipX = x; break; }
      }
      // 开场镜头飞回己方时，是从越肩机位那一侧斜着切进来的（进场角 0.7 弧度，见 player.js 的 startIntro）：机位前方这条斜线附近
      // 不能站人，否则镜头会贴着队友飞过去。走廊 = 从越肩机位沿「朝对手方偏 0.7 弧度」的方向往回 8 米的一段，队友离它至少 2.2 米
      // （水平距离；镜头在这段路上有 2 ~ 4 米高，实际隔得更远）。对手那一队镜头不会飞过去，不受限制
      let offCorridor = null;
      if (player && tipX !== null) {
        const sgn = team === 'plants' ? -1 : 1, ca = Math.cos(0.7), sa = Math.sin(0.7);
        offCorridor = (x, z) => {
          const u = (x - tipX) * dir - back, w = z * sgn - side; // 相对越肩机位：u 往自己基地为正，w 往机位那一侧为正
          const along = sa * w - ca * u, across = sa * u + ca * w; // 沿走廊往回走了多远、离走廊多远
          return Math.hypot(across, along < 0 ? -along : along > 8 ? along - 8 : 0) >= 2.2;
        };
      }
      const rest = bots.slice();
      if (tipX !== null) {
        const tip = player || rest.shift();
        placed.push({ x: tipX, z: 0 });
        tip.spawn(tipX, 0, yaw);
        if (tip.isPlayer) { if (g.player.onSpawn) g.player.onSpawn(tip); if (g.onPlayerSpawn) g.onPlayerSpawn(tip); }
        // 联机：同队的其他玩家站在本机玩家身旁（越肩镜头的视野里），开局就能互相看到。
        // 排在身后的话两边的镜头都朝着对手，谁也看不见谁；联机不开场镜头，不用让开进场走廊。
        if (tip.isPlayer) {
          const mates = rest.filter((c) => c.isHuman);
          for (const c of mates) rest.splice(rest.indexOf(c), 1);
          const beside = (x, z) => x >= x0 - 0.5 && x <= x1 + 0.5 && z >= z0 - 0.5 && z <= z1 + 0.5 && open(x, z, team) && placed.every((p) => Math.hypot(x - p.x, z - p.z) >= 1.7);
          for (let i = 0; i < mates.length; i++) {
            const z = (team === 'plants' ? -1 : 1) * (i % 2 ? -1 : 1) * (1.9 + 1.9 * Math.floor(i / 2)); // 先站机位那一侧（离镜头近），再站另一侧
            let at = beside(tipX, z) ? { x: tipX, z } : null;
            for (let r = 0.5; r <= 4 && !at; r += 0.5) for (let k = 0; k < 16 && !at; k++) {
              const x = tipX + Math.cos(k * Math.PI / 8) * r, zz = z + Math.sin(k * Math.PI / 8) * r;
              if (beside(x, zz)) at = { x, z: zz };
            }
            if (!at) { rest.push(mates[i]); continue; } // 身旁站不下：还回去，按普通点位排
            mates[i].spawn(at.x, at.z, yaw);
            placed.push(at);
          }
        }
        // 队形点位（相对尖端：往自己基地那边退 dx、横向 z）。点位是按地图定的——植物那边路两旁摆着盆栽、垃圾桶、割草机，
        // 僵尸那边是街道上的路锥、轿车和墓地，两边能站人的位置不一样，所以两队各有一组
        // 僵尸这边街道东侧是木板围栏（x ≥ 44 站不了人）、南侧停着一辆蓝色轿车：最后一个点位只能落在右翼身后 (43, 4.5)
        // 第一排要让开开场镜头的进场走廊（见上面 offCorridor）：机位那一侧（植物 -z、僵尸 +z）的侧翼退到尖端身后 3 米、横向 4.5 ~ 5.5 米
        const slots = team === 'zombies' ? [[3.0, 4.5], [3.0, -4.5], [6.0, -7.0], [6.5, 4.5]] : [[3.0, -5.5], [3.5, 5.5], [6.0, -2.5], [6.0, 8.0]];
        // 点位站不了人（据点争夺：尖端挪到了据点前方，点位大多落在据点圈里）就在它附近找一个能站的位置：
        // 必须在尖端身后（不能跑到尖端前面去）、留在开局区域内、离已落位的人至少 3.4 米、不挡进场走廊；找不到就跳过这个人，剩下的人照旧分散展开
        const far = (x, z) => placed.every((p) => Math.hypot(x - p.x, z - p.z) >= 3.4);
        const standable = (x, z) => (x - tipX) * dir >= 0.5 && x >= x0 - 0.5 && x <= x1 + 0.5 && z >= z0 - 0.5 && z <= z1 + 0.5 && open(x, z, team) && far(x, z) && (!offCorridor || offCorridor(x, z));
        for (const [dx, z] of slots) {
          if (!rest.length) break;
          const px = tipX + dir * dx;
          let at = standable(px, z) ? { x: px, z } : null;
          for (let r = 0.5; r <= 6 && !at; r += 0.5) for (let i = 0; i < 16 && !at; i++) {
            const x = px + Math.cos(i * Math.PI / 8) * r, zz = z + Math.sin(i * Math.PI / 8) * r;
            if (standable(x, zz)) at = { x, z: zz };
          }
          if (!at) continue;
          rest.shift().spawn(at.x, at.z, yaw + rand(-0.3, 0.3));
          placed.push(at);
        }
      } else if (player) {
        // 路的正中线上找不到能站的位置（理论上不会）：玩家退回阵型中间
        let best = null, bs = -Infinity;
        for (const c of cands) {
          if (!fits(c.x, c.z)) continue;
          const d = -Math.hypot(c.x - (x0 + x1) / 2, c.z);
          if (d > bs) { bs = d; best = c; }
        }
        if (best) {
          placed.push(best);
          player.spawn(best.x, best.z, yaw);
          if (g.player.onSpawn) g.player.onSpawn(player);
          if (g.onPlayerSpawn) g.onPlayerSpawn(player);
        } else this.spawn(player); // 一个候选都没有：退回出生点
      }
      // 电脑：先随机试 48 次「每次都挑离已落位的人最远的位置」，再对最开的那一次做交换改进——
      // 逐个把某个人换到别的候选位置，只要最近的一对变远了就换。只试一次的话，窄场地里先落位的人常把后面的人堵在 5–7 米外；
      // 离所有人 16 米以上就算够开，优先把四个角占住，其余随机落位（排不进 V 形的人）
      const pool = offCorridor ? cands.filter((c) => offCorridor(c.x, c.z)) : cands; // 玩家这一队还要避开进场走廊
      if (!pool.length) { for (const ch of rest) this.spawn(ch); continue; }
      const near = (c, taken) => {
        let d = 1e9;
        for (const p of taken) d = Math.min(d, Math.hypot(c.x - p.x, c.z - p.z));
        return d;
      };
      /** 一组位置里最近的一对有多远；一样远时比第二近的那一对 */
      const score = (pts) => {
        let d1 = 1e9, d2 = 1e9;
        for (let i = 0; i < pts.length; i++) for (let j = i + 1; j < pts.length; j++) {
          const d = Math.hypot(pts[i].x - pts[j].x, pts[i].z - pts[j].z);
          if (d < d1) { d2 = d1; d1 = d; } else if (d < d2) d2 = d;
        }
        return d1 + 0.001 * d2;
      };
      let layout = null, widest = -1;
      for (let t = 0; t < 48; t++) {
        const taken = placed.slice(), spots = [];
        for (const ch of rest) {
          let bc = null, bs = -Infinity;
          for (const c of pool) { const s = Math.min(near(c, taken), 16) + rand(0, 1.5); if (s > bs) { bs = s; bc = c; } }
          taken.push(bc); spots.push([ch, bc]);
        }
        const s = score(taken);
        if (s > widest) { widest = s; layout = spots; }
      }
      for (let pass = 0, moved = true; moved && pass < 12; pass++) {
        moved = false;
        for (let i = 0; i < layout.length; i++) {
          const others = placed.concat(layout.filter((_, k) => k !== i).map((s) => s[1]));
          let bc = layout[i][1], bs = score(others.concat([bc]));
          for (const c of pool) {
            if (layout.some((s) => s[1] === c)) continue;
            const s = score(others.concat([c]));
            if (s > bs + 1e-9) { bs = s; bc = c; }
          }
          if (bc !== layout[i][1]) { layout[i] = [layout[i][0], bc]; moved = true; }
        }
      }
      for (const [ch, c] of layout) ch.spawn(c.x, c.z, yaw + rand(-0.3, 0.3));
    }
  }
  /** Boss 召唤援军 */
  spawnZombie(classId, x, z) {
    if (this.over) return null;
    const g = this.game;
    const ch = g.addBot(classId, 'zombies', { x, z, yaw: -Math.PI / 2 });
    if (ch) { ch.remove = true; ch.respawnT = Infinity; ch.brain.structBias = this.id === 'garden' ? 6 : 14; }
    return ch;
  }
  finish(winner, reason) {
    if (this.over) return;
    this.over = true; this.winner = winner; this.reason = reason;
    this.game.onMatchEnd(winner, reason);
  }
  timerText() { return this.timeLimit > 0 ? fmtTime(this.timeLeft) : '∞'; }
  /** HUD 顶部目标说明 */
  objective() { return ''; }
}

// ============================== 团队死斗 ==============================
const HOT = [[-16, 0], [0, 0], [16, 0], [9, -15], [9, 15], [-8, -15], [-8, 15], [24, 0], [-24, 0], [0, -26], [0, 26]];

class TeamDeathmatch extends BaseMode {
  constructor(game) {
    super(game, 'tdm');
    this.name = '团队死斗'; this.desc = '两队正面对决，短时间内连杀得分更高，治疗队友也能得分，率先达到分数的队伍获胜';
    this.healBank = { plants: 0, zombies: 0 }; // 还没凑够 1 分的治疗量
    const n = game.teamSize;
    // 7 v 7 先达 100 分获胜，其余人数按比例减（5 v 5 → 71，3 v 3 → 43）
    this.limit = Math.round(100 * n / 7);
    // 限时按与分数上限相同的比例放宽（原 6 分钟对应旧上限 25 / 40 / 55 → 约 619 / 639 / 655 秒）
    const oldLimit = n >= 7 ? 55 : n <= 3 ? 25 : 40;
    this.timeLimit = Math.round(360 * this.limit / oldLimit); this.timeLeft = this.timeLimit;
  }
  update(dt) {
    if (this.over) return;
    this.timeLeft -= dt;
    const s = this.score;
    if (s.plants >= this.limit || s.zombies >= this.limit) this.finish(s.plants >= this.limit ? 'plants' : 'zombies', '率先达到 ' + this.limit + ' 分');
    else if (this.timeLeft <= 0) this.finish(s.plants === s.zombies ? null : s.plants > s.zombies ? 'plants' : 'zombies', '时间到');
  }
  /** pts：本次击杀的得分——短时间内连杀，链上每多一次 +1（1 → 2 → 3 → 4 封顶） */
  onKill(killer, victim, info, pts) {
    if (killer && killer !== victim && pts > 0) { this.score[killer.team] += pts; return pts; }
    return 0;
  }
  /** 治疗队友也得分：每累计 HEAL_PER_PT 点治疗给队伍加 1 分 */
  onHeal(healer, amount) {
    if (this.over || !healer || !(amount > 0)) return 0;
    const bank = this.healBank[healer.team] + amount;
    const pts = Math.floor(bank / HEAL_PER_PT);
    if (pts > 0) this.score[healer.team] += pts;
    this.healBank[healer.team] = bank - pts * HEAL_PER_PT;
    return pts;
  }
  objective() { return '先达 ' + this.limit + ' 分'; }
  /** 没有目标时前往交火热点：优先敌人多、队友少、离得近的位置 */
  botGoal(bot, dt) {
    const ch = bot.ch, g = this.game;
    bot.objT = (bot.objT || 0) - dt;
    if (bot.objT > 0 && bot.obj) return bot.obj;
    bot.objT = rand(3, 6);
    let best = HOT[0], bs = -1e9;
    for (const h of HOT) {
      const d = Math.hypot(h[0] - ch.pos.x, h[1] - ch.pos.z);
      let en = 0, al = 0;
      for (const c of g.chars) {
        if (!c.alive || c === ch) continue;
        if (Math.hypot(c.pos.x - h[0], c.pos.z - h[1]) < 13) { if (c.team === ch.team) al++; else en++; }
      }
      const s = en * 3 - al * 2 - d * 0.12 + rand(0, 2.5);
      if (s > bs) { bs = s; best = h; }
    }
    bot.obj = { x: best[0] + rand(-3, 3), z: best[1] + rand(-3, 3) };
    return bot.obj;
  }
}

// ============================== 据点争夺 ==============================
class Conquest extends BaseMode {
  constructor(game) {
    super(game, 'conquest');
    this.name = '据点争夺'; this.desc = '占领并守住 A / B / C 三个据点，占领越多得分越快';
    this.limit = 200; this.timeLimit = 480; this.timeLeft = this.timeLimit;
    this.pts = game.world.points.map((p) => ({ id: p.id, x: p.x, z: p.z, r: p.r, pole: p.pole || [p.x, p.z - p.r * 0.78], prog: 0.5, owner: null, np: 0, nz: 0, vis: null }));
  }
  init() {
    const g = this.game;
    for (const p of this.pts) {
      const ring = new THREE.Mesh(new THREE.RingGeometry(p.r - 0.3, p.r, 72).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: NEUTRAL, transparent: true, opacity: 0.6, depthWrite: false, toneMapped: false, side: THREE.DoubleSide }));
      ring.position.set(p.x, 0.07, p.z); ring.renderOrder = 2;
      const disc = new THREE.Mesh(new THREE.CircleGeometry(p.r, 56).rotateX(-Math.PI / 2),
        new THREE.MeshBasicMaterial({ color: NEUTRAL, transparent: true, opacity: 0.08, depthWrite: false, toneMapped: false }));
      disc.position.set(p.x, 0.05, p.z); disc.renderOrder = 1;
      const [fx, fz] = p.pole;
      const pole = new THREE.Mesh(new THREE.CylinderGeometry(0.07, 0.07, 5.4, 8), new THREE.MeshStandardMaterial({ color: 0xe6e6e6, roughness: 0.45, metalness: 0.3 }));
      pole.position.set(fx, 2.7, fz); pole.castShadow = true;
      const flag = new THREE.Mesh(new THREE.BoxGeometry(1.8, 1.05, 0.06), new THREE.MeshStandardMaterial({ color: NEUTRAL, roughness: 0.85 }));
      flag.position.set(fx + 0.95, 1.2, fz); flag.castShadow = true;
      const cv = document.createElement('canvas'); cv.width = cv.height = 128;
      const cx = cv.getContext('2d');
      cx.font = 'bold 104px sans-serif'; cx.textAlign = 'center'; cx.textBaseline = 'middle';
      cx.lineWidth = 12; cx.strokeStyle = 'rgba(0,0,0,0.75)'; cx.strokeText(p.id, 64, 70);
      cx.fillStyle = '#ffffff'; cx.fillText(p.id, 64, 70);
      const tex = new THREE.CanvasTexture(cv);
      tex.colorSpace = THREE.SRGBColorSpace;
      const label = new THREE.Sprite(new THREE.SpriteMaterial({ map: tex, color: NEUTRAL, depthTest: false, toneMapped: false }));
      label.scale.set(1.6, 1.6, 1); label.position.set(fx, 6.3, fz); label.renderOrder = 20;
      g.scene.add(ring, disc, pole, flag, label);
      p.vis = { ring, disc, pole, flag, label, tex };
    }
  }
  dispose() {
    for (const p of this.pts) {
      if (!p.vis) continue;
      for (const k of ['ring', 'disc', 'pole', 'flag', 'label']) { const m = p.vis[k]; m.removeFromParent(); m.geometry.dispose(); m.material.dispose(); }
      p.vis.tex.dispose(); p.vis = null;
    }
  }
  update(dt) {
    if (this.over) return;
    const g = this.game;
    this.timeLeft -= dt;
    for (const p of this.pts) {
      let np = 0, nz = 0;
      for (const c of g.chars) {
        if (!c.alive || c.pos.y > 3.2) continue;
        const dx = c.pos.x - p.x, dz = c.pos.z - p.z;
        if (dx * dx + dz * dz < p.r * p.r) { if (c.team === 'plants') np++; else nz++; }
      }
      p.np = np; p.nz = nz;
      const diff = np - nz;
      const before = p.owner;
      if (diff !== 0) {
        const rate = 0.2 * (1 + 0.5 * (Math.min(3, Math.abs(diff)) - 1));
        p.prog = clamp(p.prog + Math.sign(diff) * rate * dt, 0, 1);
      } else if (np === 0) {
        const target = p.owner === 'plants' ? 1 : p.owner === 'zombies' ? 0 : 0.5;
        p.prog += clamp(target - p.prog, -0.06 * dt, 0.06 * dt);
      }
      p.owner = p.prog >= 1 ? 'plants' : p.prog <= 0 ? 'zombies' : null;
      if (p.owner !== before) {
        if (p.owner) {
          const mine = p.owner === g.playerTeam;
          g.announce((mine ? '我方占领了 ' : '敌方占领了 ') + p.id + ' 据点', '', 2.2, mine ? 'good' : 'bad');
        }
      }
      if (p.owner) this.score[p.owner] += dt / 1.5;
      this.paint(p);
    }
    const s = this.score;
    if (s.plants >= this.limit || s.zombies >= this.limit) this.finish(s.plants >= this.limit ? 'plants' : 'zombies', '率先达到 ' + this.limit + ' 分');
    else if (this.timeLeft <= 0) this.finish(s.plants === s.zombies ? null : s.plants > s.zombies ? 'plants' : 'zombies', '时间到');
  }
  onKill() {}
  /** 据点的视觉：圆环 / 圆盘 / 旗帜 / 标签的颜色，旗帜高度（占领进度），圆盘明暗（有人在占）。房主每一步都更新，客人收到快照时更新 */
  paint(p) {
    const v = p.vis;
    if (!v) return;
    const col = p.owner ? TEAMS[p.owner].hex : NEUTRAL;
    _c.set(col);
    v.ring.material.color.copy(_c);
    v.disc.material.color.copy(_c);
    v.flag.material.color.copy(_c);
    v.label.material.color.copy(_c);
    v.flag.position.y = 1.0 + p.prog * 3.5;
    v.disc.material.opacity = p.np + p.nz > 0 ? 0.12 + 0.1 * Math.sin(this.game.time * 6) : 0.08;
  }
  /** 联机：每个据点 [占领进度, 归属（0 中立 / 1 植物 / 2 僵尸）, 圈内的植物数, 圈内的僵尸数] */
  netState() { return this.pts.map((p) => [Math.round(p.prog * 100) / 100, p.owner === 'plants' ? 1 : p.owner === 'zombies' ? 2 : 0, p.np, p.nz]); }
  applyNet(st) {
    if (!Array.isArray(st)) return;
    const first = !this.netSeen; this.netSeen = true; // 第一包快照不播报占领（中途加入的人一进来就看到已经占好的据点）
    for (let i = 0; i < this.pts.length && i < st.length; i++) {
      const p = this.pts[i], s = st[i], before = p.owner;
      p.prog = +s[0] || 0; p.owner = s[1] === 1 ? 'plants' : s[1] === 2 ? 'zombies' : null; p.np = s[2] | 0; p.nz = s[3] | 0;
      if (!first && p.owner !== before && p.owner) {
        const mine = p.owner === this.game.playerTeam;
        this.game.announce((mine ? '我方占领了 ' : '敌方占领了 ') + p.id + ' 据点', '', 2.2, mine ? 'good' : 'bad');
      }
      this.paint(p);
    }
  }
  objective() { return '先达 ' + this.limit + ' 分'; }
  /** 开局站位避开本方的据点：它开局是中立的，要靠走进去占 */
  blocked(x, z, team) {
    const p = this.pts.find((q) => q.x * (team === 'plants' ? -1 : 1) > 0);
    return !!p && Math.hypot(x - p.x, z - p.z) < p.r + 0.8;
  }
  respawnTime(ch) { return ch && ch.isHuman ? PLAYER_RESPAWN : 5; }
  botGoal(bot, dt) {
    const ch = bot.ch, g = this.game;
    bot.objT = (bot.objT || 0) - dt;
    if (bot.objT > 0 && bot.obj) return bot.obj;
    bot.objT = rand(2.5, 4.5);
    let best = this.pts[0], bs = 1e9;
    for (const p of this.pts) {
      const d = Math.hypot(p.x - ch.pos.x, p.z - ch.pos.z);
      const mine = p.owner === ch.team;
      const enemyIn = ch.team === 'plants' ? p.nz : p.np;
      let s = d * 0.9;
      if (mine) s += enemyIn ? -24 : 16;
      else s -= 6;
      let mates = 0;
      for (const c of g.chars) if (c !== ch && c.alive && c.team === ch.team && c.brain && c.brain.objP === p) mates++;
      s += mates * 7;
      if (s < bs) { bs = s; best = p; }
    }
    bot.objP = best;
    const a = rand(Math.PI * 2), r = Math.sqrt(Math.random()) * best.r * 0.6;
    bot.obj = { x: best.x + Math.cos(a) * r, z: best.z + Math.sin(a) * r };
    return bot.obj;
  }
}

// ============================== 花园保卫 ==============================
const WAVES = [
  { office: 5 },
  { office: 4, chef: 3 },
  { office: 4, chef: 2, fire: 3 },
  { office: 3, chef: 3, fire: 3, wrestler: 2 },
  { office: 3, chef: 4, fire: 4, wrestler: 3 },
  { boss: 1, office: 4, chef: 3, fire: 3, wrestler: 2 },
];
const POSTS = [[-13, -5], [-13, 5], [-7, 0], [-10, -12], [-10, 12], [-17, -8], [-17, 8], [-5, -8], [-5, 8]];
const TREE_HP = 2600;
// 难度只影响进攻方：僵尸的血量与伤害倍率
const DIFF = { easy: { hp: 0.7, dmg: 0.6 }, normal: { hp: 1, dmg: 1 }, hard: { hp: 1.3, dmg: 1.3 } };

class GardenDefense extends BaseMode {
  constructor(game) {
    super(game, 'garden');
    this.name = '花园保卫'; this.desc = '僵尸从街道一波波涌来，守住生命之树撑过 6 波进攻';
    this.timeLimit = 0; this.timeLeft = 0;
    this.wave = 0; this.total = WAVES.length; this.queue = []; this.state = 'intermission'; this.timer = 7;
    this.spawnT = 0; this.maxAlive = 6; this.kills = 0; this.tree = null; this.trees = []; this.postI = 0;
  }
  init() {
    const g = this.game;
    // 生命之树有两棵（分立在正门小路两侧），共用一条血量：打哪一棵都掉同一条血，血量归零两棵一起倒下
    const treeHp = Math.round(TREE_HP * ((g.settings && g.settings.hpMul) || 1)); // 人物生命倍率（设置项）同样乘在生命之树上
    const pool = { hp: treeHp, maxHp: treeHp };
    this.trees = [g.world.tree, g.world.tree2].map((t) => {
      const s = new Structure(g, { team: 'plants', name: '生命之树', x: t.x, z: t.z, r: t.r + 0.35, h: t.h, hp: treeHp });
      s.vulnerable = true;
      Object.defineProperty(s, 'hp', { get: () => pool.hp, set: (v) => { pool.hp = v; } });
      Object.defineProperty(s, 'maxHp', { get: () => pool.maxHp, set: (v) => { pool.maxHp = v; } });
      g.structures.push(s); g.targets.push(s);
      return s;
    });
    this.tree = this.trees[0];
    this.posts = POSTS.map(([x, z]) => ({ x, z }));
  }
  respawnTime(ch) { return ch.team !== 'plants' ? Infinity : ch.isHuman ? PLAYER_RESPAWN : 5; }
  /** 植物方守两棵生命之树（z = ±6.5）：开局站位收窄到树的前后 */
  area(team) { return team === 'plants' ? [-19, -8, -15, 15] : super.area(team); }
  spawnZombie(classId, x, z) {
    const ch = super.spawnZombie(classId, x, z);
    if (ch) {
      const d = DIFF[this.game.difficulty] || DIFF.normal;
      ch.maxHp = Math.round(ch.cls.hp * (1 + 0.06 * (Math.max(1, this.wave) - 1)) * d.hp * ((this.game.settings && this.game.settings.hpMul) || 1)); // 再乘上设置里的人物生命倍率
      ch.hp = ch.maxHp;
      ch.dmgScale = d.dmg;
    }
    return ch;
  }
  objective() { return '第 ' + Math.max(1, this.wave) + '/' + this.total + ' 波'; }
  spawnPoint(ch) {
    if (ch.team === 'plants') return super.spawnPoint(ch);
    const pts = this.game.world.spawns.zombies;
    const p = pick(pts);
    return { x: p[0] + rand(-0.7, 0.7), z: p[1] + rand(-0.7, 0.7), yaw: -Math.PI / 2 };
  }
  startWave() {
    const g = this.game;
    this.wave++;
    const w = WAVES[this.wave - 1];
    this.queue = [];
    for (const id in w) for (let i = 0; i < w[id]; i++) this.queue.push(id);
    // 打乱，但 Boss 排在最前
    for (let i = this.queue.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); const t = this.queue[i]; this.queue[i] = this.queue[j]; this.queue[j] = t; }
    this.queue.sort((a, b) => (a === 'boss' ? -1 : 0) - (b === 'boss' ? -1 : 0));
    this.total = WAVES.length;
    this.maxAlive = clamp(4 + this.wave, 5, 9);
    this.state = 'wave'; this.spawnT = 0.5;
    const boss = this.wave === this.total;
    g.announceAll(boss ? '最终波：拆迁者来袭！' : '第 ' + this.wave + ' 波来袭', boss ? '击败拆迁者，守住生命之树' : '僵尸 × ' + this.queue.length, 3.2, 'bad', boss ? 'boss' : 'wave');
  }
  zombiesAlive() {
    let n = 0;
    for (const c of this.game.chars) if (c.team === 'zombies' && c.alive) n++;
    return n;
  }
  update(dt) {
    if (this.over) return;
    const g = this.game;
    this.timeLeft += dt;
    this.score.plants = this.kills;
    this.score.zombies = this.wave;
    if (this.state === 'intermission') {
      this.timer -= dt;
      if (this.timer <= 0) this.startWave();
      return;
    }
    if (this.queue.length) {
      this.spawnT -= dt;
      if (this.spawnT <= 0 && this.zombiesAlive() < this.maxAlive) {
        const id = this.queue.shift();
        const sp = this.spawnPoint({ team: "zombies" });
        const ch = id === "boss" ? this.spawnZombie("boss", 40, 0) : this.spawnZombie(id, sp.x, sp.z);
        if (ch) { ch.name = ch.cls.short; this.syncBot(ch); } // 联机：让客人也建一个木偶（名字定下来之后再发）
        else this.queue.unshift(id);
        this.spawnT = rand(1.0, 2.2);
      }
    } else if (this.zombiesAlive() === 0) {
      if (this.wave >= this.total) { this.finish('plants', '成功守住生命之树'); return; }
      this.state = 'intermission'; this.timer = 9;
      if (this.tree && this.tree.hp < this.tree.maxHp) { this.tree.hp = Math.min(this.tree.maxHp, this.tree.hp + 120); for (const t of this.trees) g.fx.heal(t.pos, 0xb9ff7a, 24); }
      g.announceAll('第 ' + this.wave + ' 波已击退', '下一波即将到来 · 生命之树恢复 120 点', 2.6, 'good');
    }
  }
  onKill(killer, victim, info, pts) { if (victim.team === 'zombies') { const n = pts || 1; this.kills += n; return n; } return 0; }
  onStructureDestroyed() { for (const t of this.trees) t.alive = false; this.finish('zombies', '生命之树被摧毁'); }
  /** 联机：[第几波, 状态, 间歇倒计时, 还没出场的僵尸数, 生命之树血量, 击杀数, 生命之树血量上限（以房主的设置为准）] */
  netState() { return [this.wave, this.state, Math.round(this.timer * 10) / 10, this.queue.length, this.tree ? Math.round(this.tree.hp) : 0, this.kills, this.tree ? Math.round(this.tree.maxHp) : 0]; }
  applyNet(st) {
    if (!Array.isArray(st)) return;
    this.wave = st[0] | 0; this.state = st[1] === 'wave' ? 'wave' : 'intermission'; this.timer = +st[2] || 0;
    const n = st[3] | 0;
    if (this.queue.length !== n) this.queue = new Array(n).fill('office'); // 客人不需要知道具体是哪种僵尸：只留个数
    if (this.tree) { if (st[6] > 0) this.tree.maxHp = st[6]; this.tree.hp = Math.min(this.tree.maxHp, Math.max(0, +st[4] || 0)); } // 生命之树的血量与上限都以房主为准
    this.kills = st[5] | 0;
  }
  botGoal(bot, dt) {
    const ch = bot.ch;
    // 僵尸奔向离自己最近的那棵生命之树
    if (ch.team === 'zombies') {
      let best = null, bd = Infinity;
      for (const t of this.trees) { const d = (t.pos.x - ch.pos.x) ** 2 + (t.pos.z - ch.pos.z) ** 2; if (d < bd) { bd = d; best = t; } }
      return best ? { x: best.pos.x, z: best.pos.z } : null;
    }
    // 植物方：各守一个岗位；被分配的岗位尽量不重复
    bot.objT = (bot.objT || 0) - dt;
    if (bot.objT > 0 && bot.obj) return bot.obj;
    bot.objT = rand(5, 9);
    if (!bot.post) {
      const used = new Set();
      for (const c of this.game.chars) if (c !== ch && c.team === ch.team && c.brain && c.brain.post) used.add(c.brain.post);
      bot.post = this.posts.find((p) => !used.has(p)) || this.posts[this.postI++ % this.posts.length];
    }
    bot.obj = { x: bot.post.x + rand(-1.5, 1.5), z: bot.post.z + rand(-1.5, 1.5) };
    return bot.obj;
  }
}

export const MODES = { tdm: TeamDeathmatch, conquest: Conquest, garden: GardenDefense };
export function createMode(game, id) {
  const M = MODES[id] || TeamDeathmatch;
  return new M(game);
}
