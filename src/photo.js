// 截图模式：从暂停菜单进入。接管相机（与观战模式同一套自由镜头：按住鼠标拖动转视角，WASD 沿视线方向飞，空格 / C 升降，Shift 加速），
// 把画布上当前这一帧存成 PNG。
// 对局保持暂停，画面是冻结的，只有相机在动；HUD 与工具条是页面元素、不在画布里，所以存下来的就是干净的 3D 画面。
// 唯一的例外是托管平台注入页面右下角的「Created by … Code」角标：它此刻显示在画面里的话，会原样画进存下来的图片（见 badge.js）。
import { findCornerBadge, paintCornerBadge } from "./badge.js";
import { FreeCam } from "./freecam.js";
import { isHi } from "./util.js";

// 移动键：与观战模式一致（方向键与 WASD 等效；空格升、C 降；Shift 加速）
const MOVE = new Set(["KeyW", "KeyA", "KeyS", "KeyD", "ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight", "Space", "KeyC", "ShiftLeft", "ShiftRight"]);

/** 截图文件名：garden-warfare-YYYYMMDD-HHMMSS.png */
export function shotName(d = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return "garden-warfare-" + d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + "-" + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + ".png";
}

export class PhotoMode {
  /**
   * @param game 游戏主体（用到 camera / renderer.domElement / world.bounds / player / hud）
   * @param bar  工具条根节点；msg 是屏幕底部的提示文字节点
   * @param dofUi 工具条上的景深控件：{ wrap, on（开关）, k（强度滑块）, v（读数） }；没有就传空
   */
  constructor(game, bar, msg, dofUi = null) {
    this.game = game; this.el = bar; this.msg = msg;
    this.dofUi = dofUi;
    this.outOn = true; this.outK = 0.35; // 地图外景深：开关与强度（0~1，默认 35%）；截图期间可调，下次进入沿用
    this.active = false;
    this.saving = false;
    this.keys = new Set(); // 当前按住的移动键
    this.drag = null;      // 正在进行的拖动：{ id, x, y }
    this.free = new FreeCam(); // 自由镜头：与观战模式共用同一套（见 freecam.js）
    this.mdx = 0; this.mdy = 0; // 拖动攒下的鼠标位移，下一帧换算成视角
    this.home = null;  // 进入时的视角（重置用）
    this.saved = null; // 进入时的相机状态（退出时还原）
    this.dofSaved = null; // 进入时的景深设置（退出时还原）
    this.msgT = 0;
    const cv = game.renderer.domElement;
    cv.addEventListener("pointerdown", (e) => this.onDown(e)); // 按下只认画布：点在工具条上不会动镜头
    window.addEventListener("pointermove", (e) => this.onMove(e)); // 移动与松开挂在 window 上：拖出画布外面也能继续
    window.addEventListener("pointerup", (e) => this.onUp(e));
    window.addEventListener("pointercancel", (e) => this.onUp(e));
    window.addEventListener("keydown", (e) => this.onKey(e));
    window.addEventListener("keyup", (e) => { this.keys.delete(e.code); });
    window.addEventListener("blur", () => { this.keys.clear(); this.endDrag(); });
    if (dofUi) {
      const { on, k } = dofUi;
      on.addEventListener("change", () => { this.outOn = !!on.checked; this.syncDofUi(); this.applyDof(); on.blur(); }); // 失焦：之后按空格不会又拨一次
      k.addEventListener("input", () => { const v = +k.value; this.outK = v >= 0 ? Math.min(1, v) : 0; this.syncDofUi(); this.applyDof(); });
    }
  }

  /** 把开关与强度的状态反映到控件上：关掉时滑块变灰、读数显示「关」 */
  syncDofUi() {
    const u = this.dofUi;
    if (!u) return;
    u.on.checked = this.outOn;
    u.k.disabled = !this.outOn;
    u.v.textContent = this.outOn ? Math.round(this.outK * 100) + "%" : "关";
    u.k.style.setProperty("--r", this.outK);
  }

  /** 地图外景深这一刻会不会真的画出来：后处理创建成功，且画质是「高 / 超高」（低 / 中画质不走后处理，哪怕后处理对象还在） */
  dofWorks() {
    const g = this.game, q = g.settings ? g.settings.quality : null;
    return !!g.post && (q === null || isHi(q));
  }

  /** 按当前的开关与强度设置地图外景深（只在截图模式里生效） */
  applyDof() {
    const g = this.game;
    if (this.active && this.dofWorks()) g.post.setOutsideBlur(this.outOn ? this.outK : 0, g.world.bounds);
  }

  /** 进入截图模式：当前这一帧的视角原样接管，HUD 让开，只留工具条（暂停面板由入口脚本隐藏） */
  open() {
    if (this.active) return;
    const g = this.game, cam = g.camera;
    this.active = true;
    this.saved = { pos: cam.position.clone(), quat: cam.quaternion.clone(), fov: cam.fov };
    this.free.adopt(cam); // 机位与朝向原样接手：刚进入时画面与暂停时一模一样
    this.mdx = 0; this.mdy = 0;
    this.home = { pos: this.free.pos.clone(), yaw: this.free.yaw, pitch: this.free.pitch };
    // 截图期间按所选分辨率档位的满分辨率渲染（自适应分辨率降过的档位先还原）
    this.adaptive = g.adaptive;
    g.adaptive = false;
    if (g.resScale !== 1) { g.resScale = 1; g._applyPR(); g.resize(); }
    // 地图外的区域（树篱外侧的草皮、远景的树和盒子房）用很强的景深糊掉：高机位截图里它们只是背景，不该抢眼；
    // 强度由工具条上的开关与滑块决定（见 applyDof）。
    // 进入前的对焦距离是按当时的镜头定的，自由镜头里没有意义，所以截图期间关掉按深度的景深。
    // 只有「高 / 超高」画质走后处理；其余画质不画这一层（见 dofWorks）。
    const post = g.post, works = this.dofWorks();
    this.dofSaved = null;
    if (post) {
      this.dofSaved = { amount: post.cinema.dof.amount, focus: post.cinema.dof.focus };
      post.setDof(0);
      post.setOutsideBlur(works ? (this.outOn ? this.outK : 0) : 0, g.world.bounds);
    }
    if (this.dofUi) { this.dofUi.wrap.classList.toggle("hidden", !works); this.syncDofUi(); } // 这一帧不走后处理时不显示这个控件
    g.hud.show(false);
    this.el.classList.remove("hidden");
    g.renderer.domElement.style.cursor = "grab";
    this.say("");
  }

  /** 退出：相机还原成进入时的状态，HUD 回来（暂停面板由入口脚本重新显示） */
  close() {
    if (!this.active) return;
    const g = this.game, cam = g.camera;
    this.active = false;
    this.keys.clear(); this.endDrag(); this.mdx = 0; this.mdy = 0;
    cam.position.copy(this.saved.pos); cam.quaternion.copy(this.saved.quat);
    if (cam.fov !== this.saved.fov) { cam.fov = this.saved.fov; cam.updateProjectionMatrix(); }
    g.adaptive = this.adaptive;
    if (this.dofSaved) {
      if (g.post) { g.post.setOutsideBlur(0); g.post.setDof(this.dofSaved.amount, this.dofSaved.focus); }
      this.dofSaved = null;
    }
    g.hud.show(true);
    this.el.classList.add("hidden");
    g.renderer.domElement.style.cursor = "";
    this.msg.textContent = ""; this.msgT = 0;
  }

  /** 回到进入时的视角 */
  reset() {
    const h = this.home;
    if (!this.active || !h) return;
    this.free.pos.copy(h.pos); this.free.yaw = h.yaw; this.free.pitch = h.pitch; this.free.vel.set(0, 0, 0);
    this.mdx = 0; this.mdy = 0;
  }

  /** 每帧：拖动转视角、按住的移动键让镜头飞行（主循环在渲染前调用）。操作方式与观战模式完全一样 */
  update(dt) {
    if (!this.active) return;
    const g = this.game, k = this.keys, p = g.player;
    if (this.mdx || this.mdy) { this.free.look(this.mdx, this.mdy, p && p.sens ? p.sens : 1, !!(p && p.invertY)); this.mdx = 0; this.mdy = 0; }
    const f = (k.has("KeyW") || k.has("ArrowUp") ? 1 : 0) - (k.has("KeyS") || k.has("ArrowDown") ? 1 : 0);
    const r = (k.has("KeyD") || k.has("ArrowRight") ? 1 : 0) - (k.has("KeyA") || k.has("ArrowLeft") ? 1 : 0);
    const u = (k.has("Space") ? 1 : 0) - (k.has("KeyC") ? 1 : 0);
    this.free.fly(dt, f, r, u, k.has("ShiftLeft") || k.has("ShiftRight"), g.world.bounds);
    if (this.msgT > 0) { this.msgT -= dt; if (this.msgT <= 0) this.msg.textContent = ""; }
    this.free.apply(g.camera);
  }

  /** 按住任何一个键拖动都是转视角：画面跟着鼠标走 */
  onDown(e) {
    if (!this.active || this.drag || e.button > 2) return;
    this.drag = { id: e.pointerId, x: e.clientX, y: e.clientY };
    try { this.game.renderer.domElement.setPointerCapture(e.pointerId); } catch (err) { /* 捕获失败不影响拖动 */ }
    this.game.renderer.domElement.style.cursor = "grabbing";
    e.preventDefault();
  }

  onMove(e) {
    const d = this.drag;
    if (!this.active || !d || d.id !== e.pointerId) return;
    this.mdx += e.clientX - d.x; this.mdy += e.clientY - d.y;
    d.x = e.clientX; d.y = e.clientY;
  }

  onUp(e) { if (this.drag && this.drag.id === e.pointerId) this.endDrag(); }

  endDrag() {
    this.drag = null;
    if (this.active) this.game.renderer.domElement.style.cursor = "grab";
  }

  onKey(e) {
    if (!this.active || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.code === "Escape") return; // Esc 交给入口脚本：退回暂停菜单
    if (e.code === "KeyR") { if (!e.repeat) this.reset(); return; }
    if (MOVE.has(e.code)) { this.keys.add(e.code); e.preventDefault(); }
  }

  /** 屏幕底部提示一条消息（bad = 出错，红色），几秒后自动消失 */
  say(text, bad = false, sec = 4.5) {
    if (!this.active) return; // 已经退出截图模式：保存还在收尾时不要再弹提示
    this.msg.textContent = text;
    this.msg.classList.toggle("bad", bad);
    this.msgT = text ? sec : 0;
  }

  /**
   * 保存当前画面：弹出「另存为」对话框让用户选保存位置，再把画布这一帧编码成 PNG 写进去。
   * 必须在点击事件里调用（对话框要求用户手势）。每次保存都弹一次对话框。
   * 不用目录选择框：Chrome 不允许直接选桌面 / 文稿 / 下载 / 用户主目录本身（提示「含有系统文件」），
   * 但允许把文件存进这些目录——「另存为」对话框走的正是后者。
   */
  async save() {
    if (!this.active || this.saving) return;
    this.saving = true;
    this.el.classList.add("saving");
    let handle = null; // 用户在「另存为」对话框里选定的文件
    try {
      if (typeof window.showSaveFilePicker === "function") {
        try {
          handle = await window.showSaveFilePicker({ suggestedName: shotName(), types: [{ description: "PNG 图片", accept: { "image/png": [".png"] } }] });
        } catch (err) {
          if (err && err.name === "AbortError") { this.say("未保存：已取消选择，或该位置受浏览器保护"); return; }
          // 另存为对话框被浏览器拒绝（例如页面被嵌在跨源框架里）：退到普通下载
        }
      }
      if (!this.active) return; // 等选择框的时候已经退出截图模式：不保存
      this.say("正在保存…", false, 30);
      const blob = await this.grab();
      if (handle) {
        const w = await handle.createWritable();
        await w.write(blob); await w.close();
        this.say("已保存：" + handle.name);
      } else {
        this.download(blob, shotName());
        this.say("浏览器不支持选择保存位置，已保存到默认下载目录");
      }
    } catch (err) {
      console.warn("截图保存失败", err);
      this.say("保存失败：" + (err && err.message ? err.message : err), true, 8);
    } finally {
      this.saving = false;
      this.el.classList.remove("saving");
    }
  }

  /** 渲染一帧并把画布内容取成 PNG：必须在同一个任务里完成（画布不保留绘图缓冲，隔一帧再取就是空的） */
  grab() {
    this.game.render(0);
    const cv = this.game.renderer.domElement;
    const png = (c) => new Promise((res, rej) => {
      c.toBlob((b) => (b ? res(b) : rej(new Error("无法读取画面"))), "image/png");
    });
    const badge = findCornerBadge(cv);
    if (!badge) return png(cv);
    // 右下角有角标：它不在 WebGL 画布里。先在这个任务里把画面原样拷到 2D 画布（WebGL 画布不保留绘图缓冲，
    // 必须紧跟着 render 取），再把角标按屏幕上的位置画上去；角标画不出来时仍然存下不带角标的画面。
    const out = document.createElement("canvas");
    out.width = cv.width; out.height = cv.height;
    const g = out.getContext("2d");
    if (!g) return png(cv);
    g.drawImage(cv, 0, 0);
    return paintCornerBadge(g, cv, badge)
      .catch((err) => { console.warn("角标没能画进截图", err); })
      .then(() => png(out))
      // 极少数浏览器会把画了 foreignObject 的画布当成跨源内容、拒绝导出：退回不带角标的画面，不让整次保存失败
      .catch((err) => { console.warn("带角标的画面导出失败，改存不带角标的画面", err); return png(cv); });
  }

  /** 退路：浏览器不支持「另存为」对话框时，走普通下载（落到默认下载目录） */
  download(blob, name) {
    const a = document.createElement("a"), url = URL.createObjectURL(blob);
    a.href = url; a.download = name; a.style.display = "none";
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
  }
}
