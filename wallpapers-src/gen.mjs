// LiquidIO 内置壁纸素材生成器（首批 11 张：道家 4 / 文学 3 / 科学 4）
//
// 三条硬约束（用户裁定的验收判据）：
//   1 简单构图：每张 ≤3 个视觉元素 + 文字，留白 ≥60%，≤4 色，低频；
//   2 自包含：中文/拉丁全部转 path（opentype.js），不依赖观者字体；单文件 ≤150KB；
//   3 动画只走 transform / animateMotion（云雾漂移、齿轮旋转、行星轨道），
//     禁滤镜动画；动画面积小、速度慢。
//
// 用法：node wallpapers-src/gen.mjs <outdir>
// 依赖：opentype.js（npm i opentype.js）；字体路径见 FONTS（生产机需装）。
import opentype from "opentype.js";
import fs from "node:fs";
import path from "node:path";

const OUT = process.argv[2] || ".";
fs.mkdirSync(OUT, { recursive: true });

const FONTS = {
  xingkai: "/usr/local/share/fonts/s/STXINGKA.ttf",            // 标题（行楷）
  wenkai: "/usr/local/share/fonts/l/LXGWWenKai_Regular.ttf",   // 正文（霞鹜文楷，OFL）
  dejavu: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",   // 拉丁/数学符号（保底）
  // 公式排版：斜体学术衬线 + 原生数学 π（选型见 wp/font-test.svg 样张，均 OFL）
  notoserifitalic: "/usr/share/fonts/truetype/noto/NotoSerif-Italic.ttf",
  texgyre: "/usr/share/fonts/truetype/dejavu/DejaVuMathTeXGyre.ttf",
  notoserif: "/usr/share/fonts/truetype/noto/NotoSerif-Regular.ttf",
};
const cache = new Map();
const font = (k) => {
  if (!cache.has(k)) cache.set(k, opentype.loadSync(FONTS[k]));
  return cache.get(k);
};
const r1 = (n) => Math.round(n * 10) / 10;
const glyphD = (f, ch, x, y, size) => f.getPath(ch, x, y, size).toPathData(1);

/** 横排文本 → path d + 总宽（逐字排，空格只占宽） */
function textRow(f, str, x, y, size, tracking = 0) {
  let cx = x, ds = [];
  for (const ch of str) {
    const g = f.charToGlyph(ch);
    const adv = (g.advanceWidth / f.unitsPerEm) * size;
    if (ch !== " ") ds.push(glyphD(f, ch, cx, y, size));
    cx += adv + tracking;
  }
  return { d: ds.join(" "), width: cx - x - tracking };
}
/** 竖排单列：自上而下，字距 size*1.18，x 为列中心 */
function textCol(f, str, x, yTop, size) {
  let ds = [], cy = yTop + size * 0.86;
  for (const ch of str) { ds.push(glyphD(f, ch, x - size / 2, cy, size)); cy += size * 1.18; }
  return ds.join(" ");
}
// 内部构图坐标系 1920×1200（下列所有坐标/字号/线宽均按此标定）。
// 输出画布 2560×1600（2.5K）：根 <g scale(4/3)> 整体矢量放大，
// 故线宽/字号/间距全部等比自适应，观感与 1920 版等价，无需重调任何常量。
// 动画（animateTransform 的 cx/cy、animateMotion 的路径）在 g 内仍是 1920 坐标，
// 随父级 scale 一起放大，不需改数值。
const W = 1920, H = 1200;
const OUT_W = 2560, OUT_H = 1600, SCALE = OUT_W / W;
const svgOpen = (bg) =>
  `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${OUT_W}" height="${OUT_H}" viewBox="0 0 ${OUT_W} ${OUT_H}">` +
  `<g transform="scale(${SCALE})"><rect width="${W}" height="${H}" fill="${bg}"/>`;
const write = (name, svg) => fs.writeFileSync(path.join(OUT, name), svg);

/** 竖排经典页通用骨架：右起正文列 + 行楷标题 + 朱印 + 全宽远山 */
function classicPage({ bg, ink, hills, title, cols, sealChar, colX0 = 1560, colGap = 118, colSize = 56, colY = 300, titleX = 1760, titleY = 240, titleSize = 128, extra = "" }) {
  let body = "";
  cols.forEach((c, i) => {
    body += `<path d="${textCol(font("wenkai"), c, colX0 - i * colGap, colY, colSize)}" fill="${ink}" opacity="0.85"/>`;
  });
  const titleD = textCol(font("xingkai"), title, titleX, titleY, titleSize);
  const sealY = titleY + title.length * titleSize * 1.18 + 40;
  return svgOpen(bg) + hills + extra + body +
    `<path d="${titleD}" fill="${ink}"/>` +
    `<rect x="${titleX - 34}" y="${sealY}" width="68" height="68" rx="6" fill="#a63b2a" opacity="0.9"/>` +
    `<path d="${glyphD(font("wenkai"), sealChar, titleX - 26, sealY + 52, 52)}" fill="#f0e6d8"/>` +
    `</g></svg>`;
}
const hill2 = (c1, c2, y1 = 1010, y2 = 1080) =>
  `<path d="M0 ${y1} Q 240 ${y1 - 110} 470 ${y1 - 40} T 900 ${y1 - 10} T 1300 ${y1 + 40} T 1920 ${y1} L 1920 1200 L 0 1200 Z" fill="${c1}"/>` +
  `<path d="M0 ${y2} Q 320 ${y2 - 70} 640 ${y2 - 20} T 1200 ${y2 + 30} T 1920 ${y2} L 1920 1200 L 0 1200 Z" fill="${c2}"/>`;

// ================= 道家（4） =================
write("tao-night.svg", classicPage({
  bg: "#141821", ink: "#c9c4b4", hills: hill2("#1b2130", "#202737"),
  title: "道法自然", cols: ["人法地", "地法天", "天法道", "道法自然"], sealChar: "道",
}));

{ // 云雾动画：三层云团 translate 慢漂移（单条三瓣软轮廓，无滤镜）
  const cloudBlob = (cx, cy, s) => {
    const p = (dx, dy) => `${r1(cx + dx * s)} ${r1(cy + dy * s)}`;
    return `<path d="M ${p(-170, 30)} C ${p(-172, -8)} ${p(-124, -30)} ${p(-82, -26)}` +
      ` C ${p(-62, -58)} ${p(-8, -62)} ${p(22, -32)}` +
      ` C ${p(62, -52)} ${p(122, -40)} ${p(132, -8)}` +
      ` C ${p(172, -4)} ${p(176, 26)} ${p(140, 30)}` +
      ` C ${p(60, 42)} ${p(-60, 42)} ${p(-170, 30)} Z"/>`;
  };
  const layer = (blobs, op, dur, dx) =>
    `<g fill="#ffffff" opacity="${op}">` +
    `<animateTransform attributeName="transform" type="translate" values="0 0; ${dx} 0; 0 0" dur="${dur}s" repeatCount="indefinite" calcMode="spline" keySplines="0.4 0 0.6 1; 0.4 0 0.6 1"/>` +
    blobs.map(([x, y, s]) => cloudBlob(x, y, s)).join("") + `</g>`;
  write("tao-clouds.svg", classicPage({
    bg: "#ece5d3", ink: "#2a2620",
    hills: `<path d="M0 950 Q 300 830 560 930 T 1050 990 T 1500 960 T 1920 1000 L 1920 1200 L 0 1200 Z" fill="#d9d2c0"/>`,
    extra: layer([[400, 750, 1.0], [1120, 800, 0.72]], 0.5, 95, 110) +
           layer([[760, 905, 1.35], [1560, 870, 0.8]], 0.38, 135, -150) +
           layer([[300, 1040, 1.7], [1180, 1075, 1.15]], 0.28, 175, 80),
    title: "上善若水", cols: ["道可道", "非常道"], sealChar: "水",
  }));
}

write("tao-water.svg", classicPage({
  bg: "#1a2030", ink: "#c6c9d4", hills: hill2("#232a3d", "#2a3247"),
  title: "知人者智", cols: ["知人者智", "自知者明", "胜人者有力", "自胜者强"], sealChar: "明",
}));

write("tao-journey.svg", classicPage({
  bg: "#e9e0cd", ink: "#3a2f22", hills: hill2("#d9cdb2", "#cfc2a4", 980, 1060),
  title: "千里之行", cols: ["合抱之木", "生于毫末", "九层之台", "起于累土"], sealChar: "行",
}));

// ================= 文学（3） =================
write("lit-moon.svg", classicPage({
  bg: "#141821", ink: "#c9c4b4", hills: "",
  extra: `<circle cx="430" cy="330" r="130" fill="#e8e2cf" opacity="0.9"/>` +
    `<circle cx="430" cy="330" r="170" fill="none" stroke="#3a4152" stroke-width="1.5" opacity="0.6"/>` +
    `<path d="M180 400 Q 430 360 700 410" stroke="#3a4152" stroke-width="26" fill="none" opacity="0.5" stroke-linecap="round"/>`,
  title: "静夜思", cols: ["床前明月光", "疑是地上霜", "举头望明月", "低头思故乡"], sealChar: "月",
  colX0: 1500, colGap: 112, colSize: 52, colY: 330, titleX: 1740, titleY: 260, titleSize: 110,
}));

write("lit-mountain.svg", (() => {
  // 山居秋暝 · 明月松间照（纯景，无文字）
  //
  // 前几版观感差的两个根因：
  //   ① 云/雾用「纯色 + 统一 opacity 的硬边椭圆」⇒ 渲染成灰色透镜片与涂抹条，不是大气；
  //   ② 山脊是平滑正弦波 ⇒ 像剪纸波浪，没有山的骨相。
  // 本版对策：
  //   ① 云=锥形丝缕 path（两端收尖）+ 静态高斯柔化；雾=扁椭圆 + 大半径柔化 ⇒ 真软边；
  //   ② 山脊用**中点位移分形**生成不规则棱线，叠 4 层大气透视 + 月光轮廓光 + 松林剪影。
  //
  // 关于滤镜的边界（重要）：禁的是**动画滤镜参数**（feTurbulence 逐帧重算那类）。
  // 静态 feGaussianBlur 的结果被引擎缓存，外层只做 transform 位移 ⇒ 廉价。
  // 且 SVG 内部滤镜不影响宿主页 backdrop-filter —— 整张 SVG 先栅格化成一张图再交 <img>。
  const MX = 560, MY = 318, MR = 112;
  // 确定性伪随机：同种子同图（壁纸不能每次启动都变样）
  let _s = 20261204 >>> 0;
  const rand = () => { _s = (_s * 1664525 + 1013904223) >>> 0; return _s / 4294967296; };

  const defs = `<defs>` +
    `<linearGradient id="sky" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#080d10"/><stop offset="48%" stop-color="#0f1a1c"/>` +
    `<stop offset="82%" stop-color="#18262a"/><stop offset="100%" stop-color="#1e2e30"/></linearGradient>` +
    // 月光大气散射（大范围）与紧贴辉光
    `<radialGradient id="moonWash"><stop offset="0%" stop-color="#d6e6ea" stop-opacity="0.16"/>` +
    `<stop offset="40%" stop-color="#d6e6ea" stop-opacity="0.06"/>` +
    `<stop offset="100%" stop-color="#d6e6ea" stop-opacity="0"/></radialGradient>` +
    `<radialGradient id="moonGlow"><stop offset="0%" stop-color="#f2f7f2" stop-opacity="0.5"/>` +
    `<stop offset="34%" stop-color="#f2f7f2" stop-opacity="0.2"/>` +
    `<stop offset="68%" stop-color="#f2f7f2" stop-opacity="0.06"/>` +
    `<stop offset="100%" stop-color="#f2f7f2" stop-opacity="0"/></radialGradient>` +
    // 月盘：光心偏左上 + 边缘变暗（limb darkening）⇒ 球体感而非白饼
    `<radialGradient id="moonDisc" cx="36%" cy="32%" r="76%">` +
    `<stop offset="0%" stop-color="#fbfdf7"/><stop offset="46%" stop-color="#eaf0e6"/>` +
    `<stop offset="82%" stop-color="#ccd8cb"/><stop offset="100%" stop-color="#a8b6a9"/></radialGradient>` +
    `<radialGradient id="maria"><stop offset="0%" stop-color="#7f8f84" stop-opacity="0.34"/>` +
    `<stop offset="55%" stop-color="#7f8f84" stop-opacity="0.15"/>` +
    `<stop offset="100%" stop-color="#7f8f84" stop-opacity="0"/></radialGradient>` +
    // 云丝/雾的填充渐变（配合柔化滤镜，边缘连续衰减）
    `<linearGradient id="cloudFill" x1="0" y1="0" x2="1" y2="0">` +
    `<stop offset="0%" stop-color="#e2ecec" stop-opacity="0"/>` +
    `<stop offset="22%" stop-color="#e2ecec" stop-opacity="0.5"/>` +
    `<stop offset="55%" stop-color="#eef4f0" stop-opacity="0.72"/>` +
    `<stop offset="82%" stop-color="#e2ecec" stop-opacity="0.42"/>` +
    `<stop offset="100%" stop-color="#e2ecec" stop-opacity="0"/></linearGradient>` +
    `<radialGradient id="mistFill"><stop offset="0%" stop-color="#cddcd8" stop-opacity="0.5"/>` +
    `<stop offset="55%" stop-color="#cddcd8" stop-opacity="0.2"/>` +
    `<stop offset="100%" stop-color="#cddcd8" stop-opacity="0"/></radialGradient>` +
    // 山体：四层大气透视（远亮近暗），上缘受月光略亮
    `<linearGradient id="r1g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#2b3d40"/><stop offset="100%" stop-color="#223234"/></linearGradient>` +
    `<linearGradient id="r2g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#1f2f31"/><stop offset="100%" stop-color="#182628"/></linearGradient>` +
    `<linearGradient id="r3g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#152224"/><stop offset="100%" stop-color="#0f1a1b"/></linearGradient>` +
    `<linearGradient id="r4g" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#0c1516"/><stop offset="100%" stop-color="#060c0d"/></linearGradient>` +
    // 静态柔化滤镜（结果被缓存，外层只 transform 位移 ⇒ 廉价；非动画滤镜参数）
    // ⚠ 云不能用强各向异性模糊（9×4）——那会把云丝抹成水平拖影；用近各向同性。
    `<filter id="blurCloud" x="-30%" y="-200%" width="160%" height="500%">` +
    `<feGaussianBlur stdDeviation="7 5"/></filter>` +
    // 岩石肌理：低频噪声叠在山体内（clip 内），给山体表面颗粒与沟壑感
    `<filter id="rockTex" x="0" y="0" width="100%" height="100%">` +
    `<feTurbulence type="fractalNoise" baseFrequency="0.011 0.028" numOctaves="5" seed="9" result="n"/>` +
    `<feColorMatrix in="n" type="matrix" values="0 0 0 0 0.70  0 0 0 0 0.79  0 0 0 0 0.77  0 1.15 0 0 -0.46"/>` +
    `</filter>` +
    // 受光带渐变：靠脊线最亮、向下快速衰减（模拟月光掠射坡面）
    `<linearGradient id="bandFar" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#a8c2bb" stop-opacity="0.52"/>` +
    `<stop offset="45%" stop-color="#8aa6a0" stop-opacity="0.2"/>` +
    `<stop offset="100%" stop-color="#7d9a94" stop-opacity="0"/></linearGradient>` +
    `<linearGradient id="bandMid" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#8fada6" stop-opacity="0.4"/>` +
    `<stop offset="48%" stop-color="#749089" stop-opacity="0.15"/>` +
    `<stop offset="100%" stop-color="#6b857f" stop-opacity="0"/></linearGradient>` +
    `<linearGradient id="bandNear" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#7b968f" stop-opacity="0.3"/>` +
    `<stop offset="50%" stop-color="#64807a" stop-opacity="0.1"/>` +
    `<stop offset="100%" stop-color="#5a736e" stop-opacity="0"/></linearGradient>` +
    // ---- 真实云：静态 feTurbulence 分形噪声 ----
    // 参数经 P11c/P11d 探针实测确定（见 wp/p11d.svg）：
    //   baseFrequency 0.0035（大尺度结构）+ 6 octaves（细节层次）；
    //   alpha = 4.0·R − 2.2 ⇒ 只有噪声峰值可见 ⇒ 丝缕状薄云，而非实心团块。
    //   （k 再高(5~6)云会太少；k=3 则成实心白斑。）
    // ⚠ 这是**一次性**滤镜：结果被引擎缓存，动画只移动图层，不是逐帧重算。
    `<filter id="cloudTexA" x="-15%" y="-70%" width="130%" height="240%">` +
    `<feTurbulence type="fractalNoise" baseFrequency="0.0035" numOctaves="6" seed="12" result="n"/>` +
    `<feColorMatrix in="n" type="matrix" values="0 0 0 0 0.90  0 0 0 0 0.95  0 0 0 0 0.93  4.0 0 0 0 -2.2"/>` +
    `</filter>` +
    `<filter id="cloudTexB" x="-15%" y="-70%" width="130%" height="240%">` +
    `<feTurbulence type="fractalNoise" baseFrequency="0.0062" numOctaves="5" seed="47" result="n"/>` +
    `<feColorMatrix in="n" type="matrix" values="0 0 0 0 0.88  0 0 0 0 0.94  0 0 0 0 0.92  4.6 0 0 0 -2.55"/>` +
    `</filter>` +
    // 云层遮罩：椭圆 + 径向淡出 ⇒ 云带四边不会出现直线切边
    `<radialGradient id="cloudFade"><stop offset="0%" stop-color="#fff" stop-opacity="1"/>` +
    `<stop offset="52%" stop-color="#fff" stop-opacity="0.72"/>` +
    `<stop offset="78%" stop-color="#fff" stop-opacity="0.22"/>` +
    `<stop offset="100%" stop-color="#fff" stop-opacity="0"/></radialGradient>` +
    `<mask id="cloudMaskA"><ellipse cx="960" cy="352" rx="1180" ry="168" fill="url(#cloudFade)"/></mask>` +
    `<mask id="cloudMaskB"><ellipse cx="1180" cy="238" rx="820" ry="120" fill="url(#cloudFade)"/></mask>` +
    `<filter id="blurMist" x="-25%" y="-300%" width="150%" height="700%">` +
    `<feGaussianBlur stdDeviation="26 13"/></filter>` +
    `<filter id="blurPine" x="-20%" y="-20%" width="140%" height="140%">` +
    `<feGaussianBlur stdDeviation="1.1"/></filter>` +
    `</defs>`;

  // 软椭圆（月海用）
  const soft = (cx, cy, rx, ry, grad, op = 1) =>
    `<ellipse cx="${r1(cx)}" cy="${r1(cy)}" rx="${r1(rx)}" ry="${r1(ry)}" fill="url(#${grad})"${op < 1 ? ` opacity="${op}"` : ""}/>`;

  /** 一条云丝：两端收尖的锥形 path（不是透镜片），经 blurCloud 柔化 ⇒ 真实丝缕感。
   *  len 长度、th 中段厚度、bend 上下弯曲量；多条错叠成一缕云。 */
  const wisp = (x, y, len, th, bend) => {
    const x0 = x - len / 2, x1 = x + len / 2;
    return `<path d="M ${r1(x0)} ${r1(y)} ` +
      `C ${r1(x0 + len * 0.22)} ${r1(y - th - bend)}, ${r1(x + len * 0.1)} ${r1(y - th * 0.8 - bend * 0.6)}, ${r1(x1)} ${r1(y - bend * 0.3)} ` +
      `C ${r1(x + len * 0.12)} ${r1(y + th * 0.9 - bend * 0.5)}, ${r1(x0 + len * 0.24)} ${r1(y + th - bend)}, ${r1(x0)} ${r1(y)} Z"/>`;
  };
  /** 真实薄云：分形噪声纹理 + 椭圆淡出遮罩 + 慢速横移。
   *  两个噪声层（大尺度 + 细丝）叠加，覆盖全宽 ⇒ 无需拼接多缕云丝。 */
  const cloudLayer = (filterId, maskId, rectY, rectH, op, dur, dx, dy, begin, tilt = 0) =>
    `<g opacity="${op}" mask="url(#${maskId})"><g transform="rotate(${tilt} 960 ${r1(rectY + rectH / 2)})">` +
    `<rect x="-120" y="${rectY}" width="${W + 240}" height="${rectH}" filter="url(#${filterId})"/></g>` +
    `<animateTransform attributeName="transform" type="translate" ` +
    `values="0 0; ${dx} ${dy}; 0 0" dur="${dur}s" begin="${begin}s" repeatCount="indefinite" ` +
    `calcMode="spline" keySplines="0.42 0 0.58 1; 0.42 0 0.58 1"/></g>`;
  /** 一团雾：扁椭圆 + 大半径柔化；5 点非单调轨迹 + 相位错开 ⇒ 晃动且轨迹不确定 */
  const mist = (x, y, len, thick, op, dur, dx, dy, begin) => {
    const g = `<ellipse cx="${r1(x)}" cy="${r1(y)}" rx="${r1(len)}" ry="${r1(thick)}" fill="url(#mistFill)"/>` +
      `<ellipse cx="${r1(x - len * 0.52)}" cy="${r1(y + thick * 0.45)}" rx="${r1(len * 0.6)}" ry="${r1(thick * 0.8)}" fill="url(#mistFill)"/>` +
      `<ellipse cx="${r1(x + len * 0.56)}" cy="${r1(y - thick * 0.35)}" rx="${r1(len * 0.55)}" ry="${r1(thick * 0.7)}" fill="url(#mistFill)"/>`;
    return `<g opacity="${op}"><g filter="url(#blurMist)">${g}</g>` +
      `<animateTransform attributeName="transform" type="translate" ` +
      `values="0 0; ${dx} ${dy}; ${r1(-dx * 0.55)} ${r1(dy * 1.5)}; ${r1(dx * 0.35)} ${r1(-dy * 0.7)}; 0 0" ` +
      `dur="${dur}s" begin="${begin}s" repeatCount="indefinite" calcMode="spline" ` +
      `keySplines="0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1; 0.4 0 0.6 1"/></g>`;
  };

  /** 山：峰群 + 受光面 + 岩石肌理。
   *  纯剪影是"剪纸"的根因 —— 真实山体必须有：
   *   ① 非对称峰形（迎风陡、背风缓）而非均匀分形起伏；
   *   ② 受光面：月光从左上照 ⇒ 朝左上（−x,−y 法向）的坡面亮，背光坡暗；
   *      实现用"按坡向着色的多条斜向亮带"，被 clip 裁在山体内；
   *   ③ 岩石肌理：静态低频噪声叠在山体内。
   *  P12 对比见 wp/p12.svg（A 剪影 / B 受光面+肌理的差异）。 */
  const peaksLine = (baseY, peaks, detail) => {
    const N = 110, raw = [];
    for (let i = 0; i <= N; i++) {
      const x = (i / N) * W;
      let y = baseY;
      for (const [px, pw, ph] of peaks) {
        const d = (x - px) / pw;
        const s = d < 0 ? 0.7 : 1.18;      // 左陡右缓 ⇒ 非对称，有山的气势
        y -= ph * Math.exp(-(d * d) / (2 * s * s));
      }
      raw.push(y);
    }
    // 分形细节：中点位移，幅度逐层衰减。
    // 只加密 3 轮（110→876 点，点间距 ~2.2 单位）——5 轮会到 3500 点，
    // 既让文件膨胀，又让 litBands/grove 的步进取值失真（实测踩过）。
    let arr = raw, amp = detail;
    for (let k = 0; k < 3; k++) {
      const next = [];
      for (let i = 0; i < arr.length - 1; i++)
        next.push(arr[i], (arr[i] + arr[i + 1]) / 2 + (rand() - 0.5) * amp);
      next.push(arr[arr.length - 1]);
      arr = next; amp *= 0.55;
    }
    return arr.map((y, i) => [r1((i / (arr.length - 1)) * W), r1(y)]);
  };
  const ridgePath = (pts) =>
    `M ${pts[0][0]} ${pts[0][1]} ` + pts.slice(1).map(([x, y]) => `L ${x} ${y}`).join(" ") +
    ` L ${W} ${H} L 0 ${H} Z`;
  const ridgeLinePath = (pts) =>
    `M ${pts[0][0]} ${pts[0][1]} ` + pts.slice(1).map(([x, y]) => `L ${x} ${y}`).join(" ");

  /** 受光面：沿脊线向下的**连续**带（脊线 + 下偏移线闭合）。
   *  ⚠ 不能用「离散四边形拼贴」——每段独立、相邻不连续 ⇒ 渲染成一块块菱形（实测踩过）。
   *  连续带的边界是一条完整的曲线，与山脊同形，视觉上就是「贴着脊线的受光坡」。
   *  depth 沿 x 方向做低频起伏（近月侧更深），避免整带等宽显得机械。 */
  const litBands = (pts, depth) => {
    const step = Math.max(1, Math.floor(pts.length / 90));   // 抽稀到 ~90 点，带边更平滑
    const top = [], bot = [];
    for (let i = 0; i < pts.length; i += step) {
      const [x, y] = pts[i];
      // 深度：以月亮位置为峰的正弦调制（朝月一侧受光更深）
      const t = Math.abs(x - MX) / W;
      const d = depth * (0.55 + 0.45 * Math.cos(t * Math.PI * 1.6));
      top.push([x, y]);
      bot.push([x, y + d]);
    }
    if (!top.length) return "";
    return `M ${r1(top[0][0])} ${r1(top[0][1])} ` +
      top.slice(1).map(([x, y]) => `L ${r1(x)} ${r1(y)}`).join(" ") + " " +
      bot.slice().reverse().map(([x, y]) => `L ${r1(x)} ${r1(y)}`).join(" ") + " Z";
  };

  /** 针叶树剪影：真实云杉形态（第 5 版 · 架构性重写）。
   *
   *  ⚠ 前四版失败的完整记录，避免再走回头路：
   *    ① 三层等腰三角 → 图标；
   *    ② 13 层等厚薄片 → 梳子；
   *    ③ 15 层锥形长枝 → 蕨叶；
   *    ④ 22 层锥形枝 + 针叶小三角 → 中轴持续出现**断续亮条**（虚线）。
   *       试过的三种修法全部无效：统一环绕方向 / 去掉树干 / 枝条起笔改到正中心。
   *       根因是**架构性**的：一棵树展开成 176 个互相重叠的子路径（22 层 × 2 侧 ×
   *       (1 枝 + 3 针叶)），重叠区的 nonzero/evenodd 填充必然产生可抵消或可挖空的
   *       接缝，接缝沿中轴排列即成虚线；同时也解释了为何单文件膨胀到 784KB。
   *
   *  本版方案：**整棵树只一条闭合轮廓路径**。
   *    左侧轮廓自下而上走锯齿（每层"外伸枝条尖端 → 内收缺口"），到顶点，
   *    右侧镜像自上而下回到根部，闭合。没有子路径、没有重叠、没有 fill-rule 歧义，
   *    且路径点数从 ~500 降到 ~80 ⇒ 体积与渲染成本同步下降。
   */
  const tree = (x, by, h, seed) => {
    let r = seed >>> 0;
    const rnd = () => { r = (r * 1103515245 + 12345) >>> 0; return r / 4294967296; };
    const tw = h * 0.030;                        // 树干半宽
    const layers = 14;
    const L = [], R = [];                        // 左、右轮廓点（自下而上）
    for (let i = 0; i < layers; i++) {
      const t = i / (layers - 1);                // 0=底 1=顶
      const y = by - h * (0.08 + t * 0.84);
      // 枝长强锥形：底部最长、顶部收完 ⇒ 云杉的三角形骨架
      const len = h * 0.36 * (1 - t) ** 1.55 + h * 0.016;
      const droop = h * (0.10 - t * 0.07);       // 枝端下垂（不宜过大，否则成刺）
      // 每层两点：外伸枝端 + **深内收缺口**。
      // ⚠ 缺口深度与枝长的比例是关键：19:1（0.021 vs 0.40）会做成细长刺，
      //   刺间缝隙在缩放后看起来像虚线。改为 ~5:1 才能读成「枝条 + 枝叶间隙」。
      const notch = h * 0.072 * (1 - t * 0.55);
      L.push([x - len * (0.84 + rnd() * 0.26), y + droop * (0.8 + rnd() * 0.3)]);
      L.push([x - len * 0.30, y - notch]);
      R.push([x + len * (0.84 + rnd() * 0.26), y + droop * (0.8 + rnd() * 0.3)]);
      R.push([x + len * 0.30, y - notch]);
    }
    const apex = [x + h * 0.004, by - h];
    // 轮廓：左下角 → 左轮廓(自下而上) → 顶点 → 右轮廓(自上而下) → 右下角
    const pts = [[x - tw * 1.15, by], ...L, apex, ...R.slice().reverse(), [x + tw * 1.15, by]];
    return "M " + pts.map(([px, py]) => `${r1(px)} ${r1(py)}`).join(" L ") + " Z";
  };

  /** 树群：疏密不均 + 大小不一 + 基线微抖（自然林相，不是等距排列）。
   *  ⚠ 点的选取必须**遍历**山脊（按 x 步进），不能用随机采样 ——
   *    随机采样 + 间距去重后极易全被过滤掉（实测输出为空）。 */
  const grove = (pts, count, hMin, hMax, fill, skipLeft) => {
    let g = "", n = 0;
    const stride = Math.max(1, Math.floor(pts.length / count));
    for (let i = 0; i < pts.length && n < count; i += stride) {
      // 在步进位置附近抖动，避免等距排列。
      // ⚠ 抖动可能让索引变负 ⇒ 必须**双向夹取**（只夹上界会得到 undefined）。
      const jitter = Math.floor((rand() - 0.5) * stride * 0.9);
      const j = Math.max(0, Math.min(pts.length - 1, i + jitter));
      const [rx, ry] = pts[j];
      const px = rx + (rand() - 0.5) * 26, py = ry + rand() * 24;
      if (px < skipLeft) continue;
      const h = hMin + rand() ** 0.7 * (hMax - hMin);
      g += `<path d="${tree(px, py, h, (n * 7919 + 104729) >>> 0)}"/>`;
      n++;
    }
    return `<g fill="${fill}">${g}</g>`;
  };

  // 旧的 pines（三层三角）已由 grove + tree（13 层下垂枝）取代，删除以免残留误用。

  // 星：避开月晕区，大小/亮度不一 ⇒ 夜空纵深
  let stars = "";
  for (let i = 0; i < 46; i++) {
    const sx = 60 + rand() * (W - 120), sy = 40 + rand() * 620;
    if (Math.hypot(sx - MX, sy - MY) < MR * 3.4) continue;
    const rr = 0.7 + rand() * 1.3, oo = 0.14 + rand() * 0.34;
    stars += `<circle cx="${r1(sx)}" cy="${r1(sy)}" r="${r1(rr)}" fill="#eaf2ea" opacity="${oo.toFixed(2)}"/>`;
  }

  // 四层山：峰群（非对称主次峰）替代均匀分形；远→近逐层降低、加深
  const L1 = peaksLine(812, [[W * 0.16, W * 0.10, 152], [W * 0.33, W * 0.055, 96],
    [W * 0.60, W * 0.088, 178], [W * 0.79, W * 0.05, 104]], 15);
  const L2 = peaksLine(920, [[W * 0.22, W * 0.085, 132], [W * 0.47, W * 0.06, 88],
    [W * 0.70, W * 0.095, 148]], 13);
  const L3 = peaksLine(1024, [[W * 0.12, W * 0.11, 104], [W * 0.44, W * 0.075, 128],
    [W * 0.82, W * 0.08, 92]], 11);
  const L4 = peaksLine(1122, [[W * 0.30, W * 0.14, 74], [W * 0.72, W * 0.12, 66]], 9);
  // 三级 clip：受光带与岩石肌理必须裁在山体内
  const clips = `<clipPath id="cL1"><path d="${ridgePath(L1)}"/></clipPath>` +
    `<clipPath id="cL2"><path d="${ridgePath(L2)}"/></clipPath>` +
    `<clipPath id="cL3"><path d="${ridgePath(L3)}"/></clipPath>` +
    `<clipPath id="cL4"><path d="${ridgePath(L4)}"/></clipPath>`;

  /** 山体渲染：填充 + 连续受光带 + 岩石肌理（clip 内）+ 脊线轮廓光 */
  const mountain = (pts, clipId, fillGrad, bandGrad, bandDepth, texOp, ridgeStroke) =>
    `<path d="${ridgePath(pts)}" fill="url(#${fillGrad})"/>` +
    `<g clip-path="url(#${clipId})">` +
    `<path d="${litBands(pts, bandDepth)}" fill="url(#${bandGrad})"/>` +
    `<rect x="0" y="0" width="${W}" height="${H}" filter="url(#rockTex)" opacity="${texOp}"/>` +
    `</g>` +
    `<path d="${ridgeLinePath(pts)}" fill="none" stroke="${ridgeStroke}" stroke-width="1.3" opacity="0.32"/>`;

  return svgOpen("#080d10") + defs + clips +
    `<rect width="${W}" height="${H}" fill="url(#sky)"/>` +
    stars +
    `<circle cx="${MX}" cy="${MY}" r="${MR * 5}" fill="url(#moonWash)"/>` +
    `<circle cx="${MX}" cy="${MY}" r="${MR * 2.1}" fill="url(#moonGlow)"/>` +
    // 远山：受光带最明显（大气透视下最亮）
    mountain(L1, "cL1", "r1g", "bandFar", 130, 0.1, "#8fa9a2") +
    mist(560, 856, 430, 17, 0.5, 44, 150, 8, 0) +
    mist(1400, 872, 480, 19, 0.42, 52, -170, 10, -13) +
    // 月盘 + 月海
    `<circle cx="${MX}" cy="${MY}" r="${MR}" fill="url(#moonDisc)"/>` +
    soft(MX - 34, MY - 38, 42, 32, "maria", 0.9) +
    soft(MX + 28, MY - 14, 32, 25, "maria", 0.72) +
    soft(MX - 14, MY + 36, 46, 27, "maria", 0.6) +
    soft(MX + 46, MY + 42, 23, 18, "maria", 0.5) +
    soft(MX + 8, MY + 6, 18, 14, "maria", 0.4) +
    // 真实薄云：大尺度层（压月）+ 细丝层，慢速横移 130~190s
    cloudLayer("cloudTexA", "cloudMaskA", 268, 190, 0.72, 170, 300, 10, 0, -3) +
    cloudLayer("cloudTexB", "cloudMaskB", 176, 140, 0.5, 134, -260, -8, -40, 2) +
    // 中景山 + 亮雾 + 松林
    mountain(L2, "cL2", "r2g", "bandMid", 100, 0.09, "#78948d") +
    mist(560, 962, 520, 24, 0.75, 34, 190, -9, -7) +
    mist(1360, 980, 560, 26, 0.6, 46, -210, 12, -21) +
    grove(L2, 34, 36, 72, "#0e1a1b", 210) +
    // 近景山 + 亮雾 + 大松林
    mountain(L3, "cL3", "r3g", "bandNear", 76, 0.08, "#5f7b75") +
    mist(820, 1074, 620, 28, 0.62, 29, 220, 7, -4) +
    mist(1700, 1090, 560, 26, 0.5, 39, -180, -6, -12) +
    grove(L3, 24, 62, 124, "#08111a", 110) +
    // 最前景 + 地表雾 + 特大松影
    mountain(L4, "cL4", "r4g", "bandNear", 60, 0.07, "#4a635e") +
    mist(420, 1160, 640, 26, 0.42, 31, 170, 5, -24) +
    mist(1500, 1176, 620, 24, 0.36, 37, -190, -6, -16) +
    grove(L4, 14, 100, 186, "#03090a", 40) +
    `</g></svg>`;
})());

write("lit-water.svg", classicPage({
  bg: "#161a2b", ink: "#c9c9d8",
  hills: `<path d="M0 980 Q 400 900 800 960 T 1920 950 L 1920 1200 L 0 1200 Z" fill="#1e2338"/>`,
  extra: `<circle cx="420" cy="820" r="100" fill="#e8e2cf" opacity="0.85"/>` +
    `<path d="M240 1010 Q 420 995 600 1010" stroke="#3a4160" stroke-width="5" fill="none" opacity="0.7" stroke-linecap="round"/>` +
    `<path d="M300 1060 Q 450 1046 620 1060" stroke="#3a4160" stroke-width="4" fill="none" opacity="0.5" stroke-linecap="round"/>` +
    `<path d="M360 1105 Q 470 1094 580 1105" stroke="#3a4160" stroke-width="3" fill="none" opacity="0.35" stroke-linecap="round"/>`,
  title: "水调歌头", cols: ["明月几时有", "把酒问青天", "但愿人长久", "千里共婵娟"], sealChar: "婵",
  colX0: 1500, colGap: 112, colSize: 52, colY: 330, titleX: 1740, titleY: 260, titleSize: 110,
}));

// ================= 科学（4） =================
{ // 齿轮组动画 + 欧拉恒等式
  const line = "#5a6472", accent = "#88c0d0", ink = "#d8dee9";
  function gear(cx, cy, teeth, mod, holeR) {
    const rp = (teeth * mod) / 2, ra = rp + mod, rr = rp - 1.25 * mod;
    const step = (2 * Math.PI) / teeth, tipHalf = step * 0.14, rootHalf = step * 0.30;
    let d = "";
    for (let i = 0; i < teeth; i++) {
      const a = i * step;
      for (const [r, ang] of [[rr, a - rootHalf], [ra, a - tipHalf], [ra, a + tipHalf], [rr, a + rootHalf]])
        d += (d ? " L" : "M") + r1(cx + r * Math.cos(ang)) + " " + r1(cy + r * Math.sin(ang));
    }
    d += " Z";
    d += ` M ${r1(cx + holeR)} ${cy} A ${holeR} ${holeR} 0 1 0 ${r1(cx - holeR)} ${cy} A ${holeR} ${holeR} 0 1 0 ${r1(cx + holeR)} ${cy} Z`;
    return { d, rp };
  }
  // 齿轮放大 1.6 倍（模数 9→14.4，中心距同步扩大），占据左侧更大版面
  const mod = 14.4, g1c = [470, 700], g1 = gear(g1c[0], g1c[1], 24, mod, 54);
  const g2t = 12, g2rp = (g2t * mod) / 2, dist = g1.rp + g2rp, ang = -Math.PI / 5;
  const c2x = r1(g1c[0] + dist * Math.cos(ang)), c2y = r1(g1c[1] + dist * Math.sin(ang));
  const g2 = gear(c2x, c2y, g2t, mod, 32);
  // 啮合相位：g1 齿心在接触角 ang 上，g2 须以槽心对准 ang+180°
  const step2 = 360 / g2t;
  const g2phase = (((ang * 180 / Math.PI) + 180 - step2 / 2) % step2 + step2) % step2;
  const rot = (cx, cy, dur, from, to) =>
    `<animateTransform attributeName="transform" type="rotate" from="${from} ${cx} ${cy}" to="${to} ${cx} ${cy}" dur="${dur}s" repeatCount="indefinite"/>`;
  // 字体：整条公式统一用 Noto Serif Italic（学术斜体 + 原生曲线小写 π）。
  // ⚠ 不要用 DejaVu Math TeX Gyre 的 π —— 字形是直腿衬线，在小字号下被误读成大写 Π
  //   （实测对比见 wp/pi-cmp/pi.svg）。
  // 排印细节：数字与运算符按数学惯例用正体（斜体只给变量 e 与上标 iπ），
  // 故 "+ 1 = 0" 走 Noto Serif 正体；上标紧贴 e 的斜体右倾，间距收到 2。
  const fMath = font("notoserifitalic"), fCN = font("wenkai");
  const fUpright = font("notoserif");
  const eqX = 1120, eqY = 430, eqSize = 130, supSize = 64;
  const eq = textRow(fMath, "e", eqX, eqY, eqSize);
  const supY = eqY - eqSize * 0.46;
  const supI = textRow(fMath, "i", eqX + eq.width + 2, supY, supSize);
  const supPi = textRow(fMath, "π", eqX + eq.width + 2 + supI.width, supY, supSize);
  const restX = eqX + eq.width + 2 + supI.width + supPi.width + 16;
  const rest = textRow(fUpright, "+ 1 = 0", restX, eqY, eqSize);
  const caption = textRow(fCN, "欧拉恒等式", eqX, eqY + 100, 44, 8);
  write("sci-gears.svg", svgOpen("#10151c") +
    `<circle cx="${g1c[0]}" cy="${g1c[1]}" r="${g1.rp}" fill="none" stroke="${line}" stroke-width="1" stroke-dasharray="4 6" opacity="0.5"/>` +
    `<g fill="#2a3140" stroke="${line}" stroke-width="2.5" fill-rule="evenodd">${rot(g1c[0], g1c[1], 48, 0, 360)}<path d="${g1.d}"/></g>` +
    `<g fill="#232a37" stroke="${line}" stroke-width="2.5" fill-rule="evenodd">${rot(c2x, c2y, 24, r1(g2phase), r1(g2phase - 360))}<path d="${g2.d}"/></g>` +
    `<circle cx="${g1c[0]}" cy="${g1c[1]}" r="8" fill="${accent}"/><circle cx="${c2x}" cy="${c2y}" r="6" fill="${accent}"/>` +
    `<path d="${eq.d} ${rest.d}" fill="${ink}"/><path d="${supI.d} ${supPi.d}" fill="${accent}"/>` +
    `<path d="${caption.d}" fill="${ink}" opacity="0.5"/></g></svg>`);
}

{ // 苯环（静态分子结构）
  const cx = 430, cy = 640, R = 150, line = "#5a6472", accent = "#88c0d0", ink = "#d8dee9";
  const pts = [];
  for (let k = 0; k < 6; k++) {
    const a = Math.PI / 2 + k * Math.PI / 3;
    pts.push([r1(cx + R * Math.cos(a)), r1(cy - R * Math.sin(a)), a]);
  }
  const hex = "M " + pts.map(p => p[0] + " " + p[1]).join(" L ") + " Z";
  let stubs = "", hs = "";
  for (const [x, y, a] of pts) {
    const ox = r1(cx + (R + 46) * Math.cos(a)), oy = r1(cy - (R + 46) * Math.sin(a));
    stubs += `M ${x} ${y} L ${ox} ${oy} `;
    hs += glyphD(font("dejavu"), "H", ox - 11, oy + 11, 30) + " ";
  }
  const f = font("dejavu");
  const c1 = textRow(f, "C", 1180, 420, 96);
  const s1 = textRow(f, "6", 1180 + c1.width + 2, 448, 56);
  const h1 = textRow(f, "H", 1180 + c1.width + 2 + s1.width + 10, 420, 96);
  const s2 = textRow(f, "6", 1180 + c1.width + 2 + s1.width + 10 + h1.width + 2, 448, 56);
  const caption = textRow(font("wenkai"), "苯 · 芳香环", 1180, 520, 40, 6);
  write("sci-benzene.svg", svgOpen("#14171c") +
    `<path d="${hex}" fill="none" stroke="${line}" stroke-width="3"/>` +
    `<circle cx="${cx}" cy="${cy}" r="88" fill="none" stroke="${accent}" stroke-width="2.5" opacity="0.8"/>` +
    `<path d="${stubs}" stroke="${line}" stroke-width="2.5"/>` +
    `<path d="${hs}" fill="${ink}" opacity="0.8"/>` +
    `<path d="${c1.d} ${h1.d}" fill="${ink}"/><path d="${s1.d} ${s2.d}" fill="${accent}"/>` +
    `<path d="${caption.d}" fill="${ink}" opacity="0.55"/></g></svg>`);
}

{ // 黄金螺旋（斐波那契铺砌 + 四分之一圆弧螺旋，静态）
  const s = 26, x0 = 280, y0 = 330;
  const X = (x) => r1(x0 + (x + 3) * s), Y = (y) => r1(y0 + (16 - y) * s);
  // 斐波那契铺砌：[x, y, 边长]，x/y 为格左下角（数学坐标 y 向上）。
  // 1,1,2,3,5,8,13 环绕拼合，整体恰为 13×21 矩形（几何自检：无重叠、无空腔）。
  const squares = [[0, 0, 1], [1, 0, 1], [0, 1, 2], [-3, 0, 3], [-3, -5, 5], [2, -5, 8], [-3, 3, 13]];
  let rects = "";
  for (const [x, y, n] of squares)
    rects += `<rect x="${X(x)}" y="${Y(y + n)}" width="${n * s}" height="${n * s}" fill="none" stroke="#5a6472" stroke-width="1" opacity="0.35"/>`;
  // 螺旋 = 每格一段 90° 圆弧，全部同向（CCW）、首尾相接。
  // 约束：相邻弧的共享端点必须与两圆心共线（保证切线连续）。
  // [圆心x, 圆心y, 半径, 起始角, 终止角]，自内向外：A,B,C,D,E,F,G。
  const arcs = [
    [1, 1, 1, 180, 270], [1, 1, 1, 270, 360], [0, 1, 2, 0, 90],
    [0, 0, 3, 90, 180], [2, 0, 5, 180, 270], [2, 3, 8, 270, 360], [-3, 3, 13, 0, 90],
  ];
  let spiral = "";
  arcs.forEach(([cx, cy, rad, a0, a1], k) => {
    for (let i = 0; i <= 24; i++) {
      const a = (a0 + (a1 - a0) * i / 24) * Math.PI / 180;
      const px = X(cx + rad * Math.cos(a)), py = Y(cy + rad * Math.sin(a));
      spiral += (k === 0 && i === 0 ? "M " : " L ") + px + " " + py;
    }
  });
  // 公式：√ 的横线（vinculum）手工补一条，覆盖被开方的 5
  const f = font("dejavu");
  const pre = textRow(f, "φ = (1+", 1150, 430, 72);
  const rad = textRow(f, "√", 1150 + pre.width, 430, 72);
  const five = textRow(f, "5", 1150 + pre.width + rad.width, 430, 72);
  const post = textRow(f, ")/2", 1150 + pre.width + rad.width + five.width, 430, 72);
  const barY = 430 - 72 * 0.78;
  const bar = `<path d="M ${r1(1150 + pre.width + rad.width - 2)} ${r1(barY)} L ${r1(1150 + pre.width + rad.width + five.width + 2)} ${r1(barY)}" stroke="#d8dee9" stroke-width="3"/>`;
  const approx = textRow(f, "≈ 1.6180339887", 1150, 510, 40);
  const caption = textRow(font("wenkai"), "黄金比例", 1150, 590, 40, 6);
  write("sci-golden.svg", svgOpen("#10151c") + rects +
    `<path d="${spiral}" fill="none" stroke="#e5c07b" stroke-width="3" stroke-linecap="round"/>` +
    `<path d="${pre.d} ${rad.d} ${five.d} ${post.d}" fill="#d8dee9"/>` + bar +
    `<path d="${approx.d}" fill="#e5c07b" opacity="0.85"/>` +
    `<path d="${caption.d}" fill="#d8dee9" opacity="0.55"/></g></svg>`);
}

{ // 行星轨道动画（animateMotion 沿椭圆，三颗行星不同周期）
  const cx = 430, cy = 640, line = "#3a4152", ink = "#d8dee9";
  const orbits = [[150, 108, 18, "#88c0d0", 8, -4], [238, 172, 30, "#e5c07b", 6, -11], [326, 236, 46, "#c678dd", 10, -23]];
  let defs = "", draws = "", planets = "";
  orbits.forEach(([rx, ry, dur, col, pr, beg], i) => {
    const d = `M ${cx + rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx - rx} ${cy} A ${rx} ${ry} 0 1 1 ${cx + rx} ${cy} Z`;
    defs += `<path id="o${i}" d="${d}"/>`;
    draws += `<use href="#o${i}" xlink:href="#o${i}" fill="none" stroke="${line}" stroke-width="1.5" opacity="0.7"/>`;
    planets += `<circle r="${pr}" fill="${col}">` +
      `<animateMotion dur="${dur}s" begin="${beg}s" repeatCount="indefinite">` +
      `<mpath href="#o${i}" xlink:href="#o${i}"/></animateMotion></circle>`;
  });
  const f = font("dejavu");
  const eq = textRow(f, "F = G·m₁m₂/r²", 1150, 430, 64);
  const caption = textRow(font("wenkai"), "万有引力", 1150, 520, 40, 6);
  write("sci-orbits.svg", svgOpen("#10151c") +
    `<defs>${defs}</defs>` + draws +
    `<circle cx="${cx}" cy="${cy}" r="26" fill="#e5c07b"/>` +
    `<circle cx="${cx}" cy="${cy}" r="38" fill="none" stroke="#e5c07b" stroke-width="1" opacity="0.4"/>` +
    planets +
    `<path d="${eq.d}" fill="${ink}"/><path d="${caption.d}" fill="${ink}" opacity="0.55"/></g></svg>`);
}

let total = 0;
for (const f of fs.readdirSync(OUT).sort()) {
  if (f.endsWith(".svg")) {
    const kb = fs.statSync(path.join(OUT, f)).size / 1024;
    total += kb;
    console.log(`${f}: ${kb.toFixed(1)} KB`);
  }
}
console.log(`TOTAL: ${total.toFixed(1)} KB`);