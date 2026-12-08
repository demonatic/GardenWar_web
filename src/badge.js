// 截图角标：已发布的站点会被托管平台在页面末尾注入一个「Created by … Code」的水印胶囊（固定在画面右下角）。
// 它是页面自己的 DOM 元素、不在 WebGL 画布里，所以截图模式存下来的 PNG 里没有它。
// 这里做两件事：
//   findCornerBadge  —— 判断它此刻是否真的显示在画布的右下角（没有、被关掉、淡出中、跑到别处，都算没有）；
//   paintCornerBadge —— 把它按屏幕上的实时样式（位置、尺寸、颜色、字体、透明度）光栅化到 2D 画布上。
// 角标的外观全部从 DOM 现读（计算样式 + 背景图），不写死尺寸、颜色或文案：平台改了样式，截图里也跟着变。

/** 角标文案：「Created by 品牌名 Code」（大小写不敏感；空白按一个空格算） */
export function looksLikeBadgeText(text) {
  return /^Created by\s+\S.*\s+Code$/i.test(String(text == null ? "" : text).trim().replace(/\s+/g, " "));
}

/** 矩形是否在画布的右下角：中心落在右半边与下半边，并且整块都在画布里面 */
export function inCorner(r, c) {
  if (!(r.width > 1 && r.height > 1)) return false;
  const cx = r.left + r.width / 2, cy = r.top + r.height / 2;
  return cx > c.left + c.width / 2 && cy > c.top + c.height / 2
    && r.left >= c.left - 0.5 && r.top >= c.top - 0.5 && r.right <= c.right + 0.5 && r.bottom <= c.bottom + 0.5;
}

/**
 * 把一段 XHTML 包成 SVG 图像：图像 W × H 像素，1 个用户单位就是 1 个画布像素。
 * 角标的内容按排版尺寸（CSS 像素，w × h）排版，再缩放 (sx, sy)、平移 (fx, fy) 摆到图像里——
 * 小数位置也照原样光栅化，这样和屏幕上逐像素对齐，文字不会被二次插值弄糊。
 */
export function badgeSvg(markup, w, h, W, H, fx = 0, fy = 0, sx = 1, sy = 1) {
  return '<svg xmlns="http://www.w3.org/2000/svg" width="' + W + '" height="' + H + '" viewBox="0 0 ' + W + " " + H + '">'
    + '<g transform="translate(' + fx + " " + fy + ") scale(" + sx + " " + sy + ')">'
    + '<foreignObject x="0" y="0" width="' + w + '" height="' + h + '">' + markup + "</foreignObject></g></svg>";
}

/** 元素自己有没有铺底色或背景图（用来从一行字往上摸到胶囊本体） */
function painted(el) {
  const cs = getComputedStyle(el);
  return (cs.backgroundColor !== "rgba(0, 0, 0, 0)" && cs.backgroundColor !== "transparent") || cs.backgroundImage !== "none";
}

/** 元素连同祖先这一路是否真的画出来了：display:none、visibility 不是 visible、透明度接近 0 都算没画 */
function shown(el) {
  for (let n = el; n && n.nodeType === 1; n = n.parentElement) {
    const cs = getComputedStyle(n);
    if (cs.display === "none" || cs.visibility !== "visible" || +cs.opacity < 0.02) return false;
  }
  return true;
}

/** 祖先（不含自己）的透明度乘积：角标自身与内部的透明度已经写进快照，这里只补外面那几层 */
function outerOpacity(el) {
  let o = 1;
  for (let n = el.parentElement; n && n.nodeType === 1; n = n.parentElement) o *= +getComputedStyle(n).opacity;
  return o;
}

/** 页面上可能是角标的元素：先按平台注入的 id 找，找不到再按文案找 */
function* candidates() {
  for (const el of document.querySelectorAll('[id$="-floating-ball"]')) yield el;
  for (const el of document.querySelectorAll("body *")) {
    if (el.childElementCount || !looksLikeBadgeText(el.textContent)) continue;
    let root = el; // 这行字往上，直到碰到第一层铺了底色的祖先——那就是胶囊本体
    for (let p = root.parentElement; p && p !== document.body; p = root.parentElement) {
      if (painted(p)) { root = p; break; }
      root = p;
    }
    yield root;
  }
}

/**
 * 找到此刻显示在画布右下角的角标；没有就返回 null。
 * @param canvas 游戏的画布（角标必须落在它里面）
 */
export function findCornerBadge(canvas) {
  try {
    if (typeof document === "undefined" || typeof document.querySelectorAll !== "function" || typeof getComputedStyle !== "function") return null;
    const c = canvas.getBoundingClientRect();
    if (!(c.width > 0 && c.height > 0)) return null;
    for (const el of candidates()) if (shown(el) && inCorner(el.getBoundingClientRect(), c)) return el;
  } catch (err) { /* 读不到页面元素（被嵌在受限环境里等）：不带角标 */ }
  return null;
}

/** 把元素连同每一层的计算样式抄成一段独立的 XHTML（放进 SVG 的 foreignObject 里能原样渲染，不依赖页面的样式表） */
function snapshot(el) {
  const copy = el.cloneNode(true);
  const from = [el, ...el.querySelectorAll("*")], to = [copy, ...copy.querySelectorAll("*")];
  for (let i = 0; i < from.length; i++) {
    const cs = getComputedStyle(from[i]), st = to[i].style;
    for (let k = 0; k < cs.length; k++) st.setProperty(cs[k], cs.getPropertyValue(cs[k]));
  }
  // 角标靠 fixed 定位挂在视口右下角；放进 foreignObject 后改成贴着原点，位置由调用方按它的屏幕矩形摆放。
  // transform 也去掉：位移已经算进屏幕矩形，缩放由「排版尺寸 → 出图尺寸」完成。
  Object.assign(copy.style, { position: "absolute", left: "0", top: "0", right: "auto", bottom: "auto", margin: "0", transform: "none" });
  return new XMLSerializer().serializeToString(copy);
}

function loadImage(src) {
  return new Promise((res, rej) => {
    const im = new Image();
    im.onload = () => res(im);
    im.onerror = () => rej(new Error("角标图像解码失败"));
    im.src = src;
  });
}

/**
 * 把角标按它在屏幕上的位置画到 2D 画布上（画布的尺寸是 WebGL 画布的像素尺寸）。
 * @param ctx    2D 上下文
 * @param canvas 游戏的画布
 * @param badge  findCornerBadge 返回的元素
 */
export async function paintCornerBadge(ctx, canvas, badge) {
  const c = canvas.getBoundingClientRect(), r = badge.getBoundingClientRect();
  const s = canvas.width / c.width; // 画布像素 / CSS 像素
  const cs = getComputedStyle(badge);
  const w = parseFloat(cs.width) || r.width, h = parseFloat(cs.height) || r.height; // 不含 transform 的排版尺寸
  // 角标左上角落在画布上的位置（画布像素，可以带小数）：图像从它的整数部分画起，小数部分留给 SVG 里的平移
  const X = (r.left - c.left) * s, Y = (r.top - c.top) * s;
  const ix = Math.floor(X), iy = Math.floor(Y);
  const W = Math.max(1, Math.ceil(X + r.width * s) - ix), H = Math.max(1, Math.ceil(Y + r.height * s) - iy);
  // 排版尺寸 → 画布像素的缩放（角标自己带缩放动画时，屏幕矩形会比排版尺寸小，比例也在这里）
  const sx = s * r.width / w, sy = s * r.height / h;
  const img = await loadImage("data:image/svg+xml;charset=utf-8," + encodeURIComponent(badgeSvg(snapshot(badge), w, h, W, H, X - ix, Y - iy, sx, sy)));
  ctx.save();
  ctx.globalAlpha = outerOpacity(badge);
  ctx.drawImage(img, ix, iy);
  ctx.restore();
}
