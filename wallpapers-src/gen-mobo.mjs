// LiquidIO 壁纸 · 计算机主板系列 v2（3 视角 × 2 色系 = 6 张）
//   视角：product 产品照立体（yaw -18° / 俯角 55°）
//         slight  微立体（yaw -7° / 俯角 76°）
//         top     正交纯 2D（俯角 90°）
//   色系：dark 暗底亮彩 / light 浅色中性
//
// v2 修正（用户反馈）：
//   · 弃用等距/斜切投影（观感变形）→ yaw+俯角正交投影，产品照视角
//   · 去掉右下角演示文字
//   · 投影包围盒自动适配画布 ~90%，仅留裁剪余量
//   · 按真实 ATX（305×244mm）布局：VRM 电感/鳍片、LGA 插座压杆、DIMM 金手指卡扣、
//     DDR 蛇形等长走线、装甲 PCIe、三风扇 GPU、M.2 散热+裸 SSD、芯片组、CR2032、
//     音频分割线、24pin/EPS/SATA/针脚、后置 I/O、过孔丝印
//
// 实现要点：正交投影是仿射变换 → 板面细节（走线/丝印/pattern）整体放在一个
// matrix 组里按板面坐标绘制；挤出部件按深度排序画侧面+顶面（顶面再套同矩阵抬高）。
// 动画仅风扇 rotate（板面坐标内旋转，经仿射后自然呈椭圆轨迹），transform-only。
//
// 用法：node gen-mobo.mjs <outdir>   依赖：opentype.js + 本机字体
import opentype from "opentype.js";
import fs from "node:fs";
import path from "node:path";

const OUT = process.argv[2] || ".";
fs.mkdirSync(OUT, { recursive: true });
const FONTS = {
  dejavu: "/usr/share/fonts/truetype/dejavu/DejaVuSans.ttf",
  wenkai: "/usr/local/share/fonts/l/LXGWWenKai_Regular.ttf",
};
const fcache = new Map();
// opentype.js 2.x 的 loadSync 已废弃且对路径字符串返回 undefined；
// 用 parse(读到的 Buffer) 才对（新版推荐写法）。
const font = (k) => {
  if (!fcache.has(k)) fcache.set(k, opentype.parse(fs.readFileSync(FONTS[k]).buffer));
  return fcache.get(k);
};
const r2 = (n) => Math.round(n * 100) / 100;
const glyphD = (f, ch, x, y, s) => f.getPath(ch, x, y, s).toPathData(1);
function text(f, str, x, y, size, tracking = 0) {
  let cx = x, ds = [];
  for (const ch of str) {
    const g = f.charToGlyph(ch);
    if (ch !== " ") ds.push(glyphD(f, ch, cx, y, size));
    cx += (g.advanceWidth / f.unitsPerEm) * size + tracking;
  }
  return `<path d="${ds.join(" ")}"/>`;
}
/** 按**实际字宽**水平居中：返回应传给 text() 的起始 x。
 *  必须用 advanceWidth 实算，不能用「字符数×字号」估算 ——
 *  首版 LIQUIDIOX 手填 x=806 而正确值是 811.59（偏 5.6 单位），肉眼可见不居中。 */
function textCenteredX(f, str, centerX, size, tracking = 0) {
  let w = 0;
  for (const ch of str) w += (f.charToGlyph(ch).advanceWidth / f.unitsPerEm) * size + tracking;
  return r2(centerX - (w - tracking) / 2);
}
// 画布尺寸由命令行指定，默认 2560×1600（2.5K 基准）。
//   node gen-mobo.mjs <outdir>            → 2560×1600
//   node gen-mobo.mjs <outdir> 1920x1200  → 1920×1200
// 构图始终在板面单位（BW×BH）内，由 makeProj 的 fit 统一映射到画布 ⇒
// 走线宽/字号/脉冲长度等「板面单位」常量全部自动等比缩放，相对占比恒定，
// 两种尺寸观感逐像素等价，无需为尺寸重调任何常量。
// MARGIN 按画布短边等比取 4%（2560→64 / 1920→48），维持边距占比一致。
const [OUTDIR_ARG, SIZE_ARG] = [process.argv[2], process.argv[3]];
const [W, H] = (SIZE_ARG ?? "2560x1600").split("x").map(Number);
if (!W || !H) throw new Error(`画布尺寸无效: ${SIZE_ARG}（期望 宽x高，如 1920x1200）`);
const MARGIN = Math.round(Math.min(W, H) * 0.04);
const BW = 1000, BH = 800;           // 板面：305×244mm → 3.28px/mm
const mm = (v) => v * 3.28;

const PALETTES = {
  dark: {
    bg: "#0c1016", pcb: "#141a22", pcbEdge: "#0a0e13", pcbSide: "#0d1219",
    silk: "#4d5766", trace: "#2a3648", via: "#3d4a5e", pad: "#232c3a",
    metal: "#2b3342", metalTop: "#333c4d", metalSide: "#1a212c", metalSide2: "#202836",
    gold: "#c9a227", goldDim: "#8a701f",
    cpu: "#88c0d0", gpu: "#c678dd", ram: "#98c379", chip: "#e5c07b",
    m2: "#56b6c2", io: "#e06c75", atx: "#d19a66", fan: "#61afef", audio: "#e5c07b",
    onAccent: "#0c1016", silkHi: "#6b7686",
    // 信号脉冲色：每条走线束一个独立色（与走线同宽、2px 长的流动光点）
    sig: ["#ff5f56", "#ffbd2e", "#27c93f", "#00cfff", "#ff6ac1", "#b18cff", "#ff9e64", "#4dffd2", "#f5f6fa", "#ffe066", "#7aa2f7", "#ff7a93"],
  },
  light: {
    bg: "#e8e5de", pcb: "#d7d3c8", pcbEdge: "#b3aea1", pcbSide: "#bdb8ab",
    silk: "#8b8678", trace: "#918a79", via: "#857e6d", pad: "#c4bfb2",
    metal: "#c2bdb0", metalTop: "#ccc7ba", metalSide: "#a09b8d", metalSide2: "#aca799",
    gold: "#a8842a", goldDim: "#8a6d20",
    cpu: "#2e7f96", gpu: "#8a4fb0", ram: "#4f8a3d", chip: "#b07d2a",
    m2: "#2b8a95", io: "#c04a42", atx: "#a86a30", fan: "#3a7fc0", audio: "#b07d2a",
    onAccent: "#f4f1e8", silkHi: "#7a7568",
    sig: ["#c0392b", "#b07d2a", "#2e7d32", "#1f6fa8", "#a83a78", "#6a4fb0", "#c05621", "#00897b", "#5d6d7e", "#8a8a1f", "#3a6ea5", "#b03a5b"],
  },
};

// ---------- 投影：yaw(A) + 俯角(e) 正交；z 夸张系数 kz ----------
function makeProj(A, e, kz) {
  const ca = Math.cos(A), sa = Math.sin(A), se = Math.sin(e), ce = Math.cos(e);
  // 板面 (x,y,z) → 未适配屏幕坐标（**透视投影**）
  //
  // 为什么不再用正交：正交是仿射变换，远边与近边严格等长，
  // 画出来是一块平行四边形 —— 观感「变形」（用户指认）。真实的板卡照片是
  // 透视：远端收缩、四角不等长。仿射在数学上无法表达近大远小，必须除深度。
  //   Z = 沿视线方向的深度，相机在 Z = -D 处
  //   k = D / (D + Z)  ⇒ 远处 k 小（缩小）、近处 k 大（放大）
  const D = 2000; // 相机距离（板面单位）。越小透视越强；3200 时上下边差 14%（偏弱），2000 约 20%
  const raw = (x, y, z = 0) => {
    const X = x * ca - y * sa;
    const Y = (x * sa + y * ca) * se - z * kz * ce;
    // 深度取负：让**下侧/右侧**离观察者更近（照片视角里近端在下方、右下方）。
    // 若取正号，投影出来是「上宽下窄」，观感像从下方仰视，不符合产品照习惯
    // （实测：正号上边 1081/下边 909，负号上边 930/下边 1114）。
    const Z = -((x * sa + y * ca) * ce + z * kz * se);
    const k = D / (D + Z);
    return [X * k, Y * k];
  };
  // 包围盒（含板厚与最高部件）→ 适配画布
  const T = 12, ZMAX = 50;
  let minX = 1e9, maxX = -1e9, minY = 1e9, maxY = -1e9;
  for (const x of [0, BW]) for (const y of [0, BH]) for (const z of [-T, ZMAX]) {
    const [u, v] = raw(x, y, z);
    minX = Math.min(minX, u); maxX = Math.max(maxX, u);
    minY = Math.min(minY, v); maxY = Math.max(maxY, v);
  }
  const s = Math.min((W - 2 * MARGIN) / (maxX - minX), (H - 2 * MARGIN) / (maxY - minY));
  const tx = (W - (maxX - minX) * s) / 2 - minX * s;
  const ty = (H - (maxY - minY) * s) / 2 - minY * s;
  const prj = (x, y, z = 0) => { const [u, v] = raw(x, y, z); return [r2(u * s + tx), r2(v * s + ty)]; };
  // 局部仿射：透视不是仿射，一个 matrix 无法表达整块板面；
  // 但**小尺寸顶面**（部件顶、丝印、pattern 细节）可以用该点处的
  // 雅可比矩阵近似 —— 误差与面尺寸成二次关系，几十单位内不可见。
  const localMat = (bx, by, z = 0) => {
    const [u0, v0] = prj(bx, by, z);
    const [u1, v1] = prj(bx + 1, by, z);
    const [u2, v2] = prj(bx, by + 1, z);
    const a = u1 - u0, b = v1 - v0, c = u2 - u0, d2 = v2 - v0;
    return `matrix(${r2(a)} ${r2(b)} ${r2(c)} ${r2(d2)} ${r2(u0 - a * bx - c * by)} ${r2(v0 - b * bx - d2 * by)})`;
  };
  // 四点拟合仿射：给定板面矩形的四角与它们的投影，解出最贴合的 matrix。
  // 单点雅可比对长条面（GPU 660×120）外推误差大，会把右端推出板外；
  // 用四角最小二乘拟合可把误差摊到整面，观感上顶面与侧面能对齐。
  const fitMat = (x, y, w, h, z = 0) => {
    const src = [[x, y], [x + w, y], [x, y + h], [x + w, y + h]];
    const dst = src.map(([sx, sy]) => prj(sx, sy, z));
    // 解 2×3 仿射：[a c e; b d f] 使 dst = M * [sx,sy,1]
    let sx2 = 0, sy2 = 0, sxsy = 0, s1 = 0, sdx = 0, sdy = 0, sxdx = 0, sydx = 0, sxdy = 0, sydy = 0;
    for (let i = 0; i < 4; i++) {
      const [px, py] = dst[i];
      const X = src[i][0], Y = src[i][1];
      s1 += 1; sx2 += X * X; sy2 += Y * Y; sxsy += X * Y;
      sdx += px; sdy += py; sxdx += X * px; sydx += Y * px; sxdy += X * py; sydy += Y * py;
    }
    const A = [[sx2, sxsy, s1], [sxsy, sy2, s1], [s1, s1, 4]];
    const solve = (rhs) => {
      const m = A.map((r, i) => r.concat([rhs[i]]));
      for (let i = 0; i < 3; i++) {
        let piv = i;
        for (let j = i + 1; j < 3; j++) if (Math.abs(m[j][i]) > Math.abs(m[piv][i])) piv = j;
        [m[i], m[piv]] = [m[piv], m[i]];
        if (Math.abs(m[i][i]) < 1e-9) return [0, 0, 0];
        for (let j = i + 1; j < 3; j++) {
          const f = m[j][i] / m[i][i];
          for (let k = i; k < 4; k++) m[j][k] -= f * m[i][k];
        }
      }
      const out = [0, 0, 0];
      for (let i = 2; i >= 0; i--) {
        let v = m[i][3];
        for (let k = i + 1; k < 3; k++) v -= m[i][k] * out[k];
        out[i] = v / m[i][i];
      }
      return out;
    };
    const [a, c, e] = solve([sxdx, sydx, sdx]);
    const [b, d2, f] = solve([sxdy, sydy, sdy]);
    return `matrix(${r2(a)} ${r2(b)} ${r2(c)} ${r2(d2)} ${r2(e)} ${r2(f)})`;
  };
  // ⚠ 不再提供整板仿射 mat()：透视不是仿射，一个 matrix 表达不了整块板面。
  //   板面内容已改为逐点投影，小面用 localMat()。保留注释以免有人加回来。
  // 画家排序键 = 视线方向深度：板面深度×cos(e) + 高度×sin(e)。
  // ⚠ 必须含 z 项：高部件（GPU z46）即使板面位置靠后，投影后仍盖住矮插槽；
  //   首版漏 z 导致倾斜视角下 PCIe 金手指横穿 GPU 风扇（实测可见）。
  const depth = (x, y, z = 0) => (x * sa + y * ca) * ce + z * kz * se;
  const sideVis = { px: sa > 0.02, nx: -sa > 0.02, py: ca > 0.02, ny: -ca > 0.02 };
  const hasSides = ce * kz > 0.01;
  return { prj, localMat, fitMat, depth, sideVis, hasSides, s, D };
}

const poly = (pts) => "M " + pts.map((p) => p[0] + " " + p[1]).join(" L ") + " Z";

/** 挤出盒：可见侧面 + 顶面（顶面细节经 mat(z) 仿射组绘制） */
function box(P, pj, b, topFill, detail = "") {
  const { x, y, w, h, z, z0 = 0 } = b;
  let out = "";
  if (pj.hasSides) {
    const F = {
      px: [[x + w, y], [x + w, y + h]], nx: [[x, y], [x, y + h]],
      py: [[x, y + h], [x + w, y + h]], ny: [[x, y], [x + w, y]],
    };
    for (const k of ["nx", "px", "ny", "py"]) {
      if (!pj.sideVis[k]) continue;
      const [a, b2] = F[k];
      const fill = k === "py" || k === "ny" ? P.metalSide2 : P.metalSide;
      out += `<path d="${poly([pj.prj(a[0], a[1], z), pj.prj(b2[0], b2[1], z), pj.prj(b2[0], b2[1], z0), pj.prj(a[0], a[1], z0)])}" fill="${fill}"/>`;
    }
  }
  // 顶面：四角**逐点投影**后画成多边形。
  // ⚠ 不能只用 localMat 的单点线性近似：透视对长条部件（GPU 长 400+ 单位）
  //   外推误差可达数十像素，实测会把 GPU 右端推到板外、与 PCIe 插槽错位。
  const c0 = pj.prj(x, y, z), c1 = pj.prj(x + w, y, z);
  const c2 = pj.prj(x + w, y + h, z), c3 = pj.prj(x, y + h, z);
  const topD = `M ${c0[0]} ${c0[1]} L ${c1[0]} ${c1[1]} L ${c2[0]} ${c2[1]} L ${c3[0]} ${c3[1]} Z`;
  out += `<path d="${topD}" fill="${topFill}" stroke="${P.metalSide}" stroke-width="1"/>`;
  // 顶面细节仍走局部仿射，但以**面中心**为原点：中心处雅可比最准，
  // 且细节（.rect/.path）尺寸远小于面本身，误差可控。
  if (detail) {
    out += `<g transform="${pj.localMat(x, y, z)}">${detail}</g>`;
  }
  return out;
}

/** 风扇（板面坐标内旋转 → 仿射后自然椭圆） */
function fan(P, cx, cy, r, dur, phase = 0) {
  let blades = "";
  for (let k = 0; k < 7; k++) {
    const a = (k * 360 / 7 + phase) * Math.PI / 180;
    const p = (rr, aa) => [r2(cx + rr * Math.cos(aa)), r2(cy + rr * Math.sin(aa))];
    blades += `<path d="${poly([p(r * .22, a - .3), p(r * .9, a + .06), p(r * .78, a + .5), p(r * .22, a + .34)])}" fill="${P.fan}" opacity="0.8"/>`;
  }
  return `<circle cx="${cx}" cy="${cy}" r="${r}" fill="${P.pcb}" stroke="${P.metalSide}" stroke-width="2"/>` +
    `<circle cx="${cx}" cy="${cy}" r="${r * .94}" fill="none" stroke="${P.metalSide2}" stroke-width="1"/>` +
    `<g><animateTransform attributeName="transform" type="rotate" from="0 ${cx} ${cy}" to="360 ${cx} ${cy}" dur="${dur}s" repeatCount="indefinite"/>${blades}</g>` +
    `<circle cx="${cx}" cy="${cy}" r="${r * .24}" fill="${P.metalTop}" stroke="${P.metalSide}"/>`;
}

// ---------- 板面细节（全部板面坐标，进 mat(0) 组） ----------
let boardClipSeq = 0;
function boardPlane(P, pj) {
  // 圆 → 透视下的椭圆：小圆用局部雅可比的线性近似即可（误差 O(r^2)）。
  // 直接画 circle 在透视下会保持正圆，观感是「贴纸」而非印在板上。
  const ring = (cx, cy, r, fill) => {
    const [u, v] = pj.prj(cx, cy);
    const [u1, v1] = pj.prj(cx + r, cy);
    const [u2, v2] = pj.prj(cx, cy + r);
    const rx = Math.hypot(u1 - u, v1 - v);
    const ry = Math.hypot(u2 - u, v2 - v);
    const rot = Math.atan2(v1 - v, u1 - u) * 180 / Math.PI;
    return `<ellipse cx="${u}" cy="${v}" rx="${r2(rx)}" ry="${r2(ry)}" transform="rotate(${r2(rot)} ${u} ${v})" fill="${fill}"/>`;
  };
  // 带 pattern 针阵的座子：pattern 必须在**板面坐标**里平铺，
  // 故用局部仿射组包住，再让 pattern 跟着一起变换。
  const pins = (x, y, w, h, inset, Q) => {
    const m = pj.localMat(x, y);
    return `<g transform="${m}"><rect x="${x}" y="${y}" width="${w}" height="${h}" fill="${Q.pad}" stroke="${Q.metalSide}"/><rect x="${x + inset}" y="${y + inset}" width="${w - inset * 2}" height="${h - inset * 2}" fill="url(#pins)"/></g>`;
  };
  // 底板：透视下四条边不等长，矩形必须改成四角路径（rect 无法表达透视）
  const q0 = pj.prj(0, 0), q1 = pj.prj(BW, 0), q2 = pj.prj(BW, BH), q3 = pj.prj(0, BH);
  const boardD = `M ${q0[0]} ${q0[1]} L ${q1[0]} ${q1[1]} L ${q2[0]} ${q2[1]} L ${q3[0]} ${q3[1]} Z`;
  let s = `<path d="${boardD}" fill="${P.pcb}" stroke="${P.pcbEdge}" stroke-width="2"/>`;
  // 安装孔（金环）
  for (const [hx, hy] of [[450, 18], [20, 400], [20, 780], [250, 780], [500, 782], [980, 780], [980, 400], [980, 18]])
    s += ring(hx, hy, 10, P.goldDim) + ring(hx, hy, 5, P.bg);
  // 路径逐点投影：透视下板面上的一条直线在屏幕上是曲线，必须把折线顶点
  // 逐个投影（段内仍按直线画，步长 1~2 单位时肉眼无差异）。
  const projD = (d) => {
    let out = "";
    const re = /([ML])\s*(-?[\d.]+)[ ,]+(-?[\d.]+)/g;
    let m, first = true;
    while ((m = re.exec(d))) {
      const [u, v] = pj.prj(parseFloat(m[2]), parseFloat(m[3]));
      out += (first ? "M" : "L") + " " + u + " " + v + " ";
      first = false;
    }
    return out.trim();
  };
  // DDR 蛇形等长走线：CPU 右缘 → 4 条 DIMM，每组 5 根，中段方波蛇形。
  // 每束一个信号脉冲（同宽、2px 长、异色流动光点，animate stroke-dashoffset）。
  // 信号脉冲 v4（用户裁定）：更短 + 真·闪烁。
  //   · 长度 L=5 板面单位（≈7px 屏幕，比 v3 的 10 再短一半），与走线严格同宽、无光晕；
  //   · 闪烁 = opacity 方波（discrete）：亮相位=带色短段，灭相位=整条回落默认走线色。
  //     灭时彩色 path 完全不可见 ⇒ 「消失就是默认线条」由叠加关系天然保证；
  //   · 流动 = dashoffset 仍保留（信号沿走线行进），与闪烁叠加=边流边闪；
  //   · 首帧（静态 PNG/看图器定格帧）必须处于亮相位且停在开放走廊：
  //     dash 相位由 openAt 标定；blink 相位 bb 取 0.1~0.4s（< 半周期 0.8s）保证 t=0 亮。
  // dash 周期 400 > 最长走线 ⇒ 任一时刻线上至多一段。SMIL，非滤镜。
  const pulse = (d, w, color, dur, openAt) => {
    const L = 5, period = 400;
    const b = (-(dur * openAt) / (period + L)).toFixed(2);
    const bb = (-(0.1 + (openAt % 4) * 0.1)).toFixed(2);
    return `<path d="${projD(d)}" fill="none" stroke="${color}" stroke-width="${w}" stroke-linecap="round" stroke-dasharray="${L} ${period}">` +
      `<animate attributeName="stroke-dashoffset" from="${period + L}" to="0" dur="${dur}s" begin="${b}s" repeatCount="indefinite"/>` +
      `<animate attributeName="opacity" values="1;0" calcMode="discrete" dur="1.6s" begin="${bb}s" repeatCount="indefinite"/></path>`;
  };
  for (let g = 0; g < 4; g++) {
    const sx = 474, ex = 560 + g * 40;
    for (let i = 0; i < 5; i++) {
      const y0 = 216 + g * 26 + i * 4;
      let d = `M ${sx} ${y0} L ${sx + 18} ${y0}`;
      let x = sx + 18;
      for (let k = 0; k < 4; k++) { d += ` L ${x + 4} ${y0 - 5} L ${x + 10} ${y0 - 5} L ${x + 14} ${y0} L ${x + 20} ${y0}`; x += 20; }
      d += ` L ${ex - 4} ${y0} L ${ex} ${y0 + 6}`;
      // ⚠ 必须走 projD：板面已改为透视，直接写原始坐标的 d 会让这束走线
      //   停在「无投影」的位置（实测表现为整束线跑到板子上方）。
      s += `<path d="${projD(d)}" fill="none" stroke="${P.trace}" stroke-width="1.2"/>`;
      s += pulse(d, 1.2, P.sig[(g * 5 + i) % 12], 2.6 + ((g * 5 + i) % 5) * 0.2, 25 + ((g * 5 + i) * 11) % 60);
    }
  }
  // 蛇形等长绕线（长度匹配是真实 DDR/PCIe 布线的特征）：垂直/水平两种方波 bumps
  const vMeander = (x, yFrom, yTo, amp = 4, step = 12) => {
    let d = "", y = yFrom;
    while (y + step <= yTo) { d += ` L ${x + amp} ${y + 3} L ${x + amp} ${y + step - 3} L ${x} ${y + step}`; y += step; }
    return { d, y };
  };
  const hMeander = (y, xFrom, xTo, amp = 4, step = 12) => {
    let d = "", x = xFrom;
    while (x - step >= xTo) { d += ` L ${x - 3} ${y + amp} L ${x - step + 3} ${y + amp} L ${x - step} ${y}`; x -= step; }
    return { d, x };
  };
  const tr = (d) => { s += `<path d="${projD(d)}" fill="none" stroke="${P.trace}" stroke-width="1.2"/>`; };
  // ⚠ 绕线必须落在「开放走廊」才可见：首版把蛇形画在 M2_1/SSD/GPU footprint 内，
  //   被部件盖住 ⇒ 观感仍是稀疏直線（用户反馈"不够复杂"的根因）。
  // CPU → PCIEX16_1：16 根差分对，在 CPU 下方开放带 y356..416 做垂直蛇形等长，
  // 再 45° 扇入插槽（入槽段被散热片/卡身遮挡属物理正确）。束中第 8 根带信号脉冲。
  for (let i = 0; i < 16; i++) {
    const sx = 344 + i * 8, ex = 150 + i * 16;
    let p = `M ${sx} 352` + vMeander(sx, 356, 420).d;
    p += ` L ${sx} 424 L ${ex + 10} 548 L ${ex} 556`;
    tr(p);
    s += pulse(p, 1.2, P.sig[(4 + i) % 12], 3.4 + (i % 4) * 0.25, 8 + (i * 9) % 55);
  }
  // CPU → M2_1（CPU 直连 Gen5 M.2）：走 CPU 左侧开放走廊 x280，避开 PCIe 线束
  for (let i = 0; i < 4; i++) {
    const sy = 220 + i * 10, ex = 200 + i * 30;
    const p = `M 330 ${sy} L 280 ${sy} L 280 ${396 + i * 6} L ${ex} ${396 + i * 6} L ${ex} 430`;
    tr(p);
    s += pulse(p, 1.2, P.sig[(5 + i) % 12], 2.9 + (i % 3) * 0.2, 60 + (i * 37) % 140);
  }
  // GPU 12VHPWR 供电：ATX 24pin → 卡顶供电座，4 根粗线走右缘开放走廊 x780..798
  for (let k = 0; k < 4; k++) {
    const x = 780 + k * 6;
    const p = `M 936 ${250 + k * 8} L ${x + 30} ${250 + k * 8} L ${x} ${286 + k * 8} L ${x} 500 L ${704 + k * 10} 516 L ${704 + k * 10} 522`;
    s += `<path d="${projD(p)}" fill="none" stroke="${P.atx}" stroke-width="2.5" opacity="0.8"/>`;
    s += pulse(p, 2.5, P.sig[(6 + k) % 12], 2.2 + (k % 3) * 0.2, 200 + (k * 45) % 160);
  }
  // PCH → PCIEX16_2：4 根，走 SSD 下方 / 电池上方的开放缝 y720..729，尾段入槽右缘
  for (let j = 0; j < 4; j++) {
    const y = 720 + j * 3;
    let p = `M 760 ${y}` + hMeander(y, 740, 500, 2, 8).d;
    p += ` L 480 ${y} L 420 ${708 + j * 3}`;
    tr(p);
    s += pulse(p, 1.2, P.sig[(7 + j) % 12], 3.1 + (j % 3) * 0.2, 40 + (j * 53) % 180);
  }
  // PCH → M2_2 / PCIEX1：SSD 右侧开放缝隙内的短绕线束
  for (let i = 0; i < 3; i++) {
    const y = 660 + i * 8;
    const p = `M 760 ${y}` + hMeander(y, 756, 726, 3, 10).d + ` L 722 ${y}`;
    tr(p);
    s += pulse(p, 1.2, P.sig[(8 + i) % 12], 1.8 + (i % 3) * 0.15, 8 + (i * 9) % 24);
  }
  // PCH → SATA×4：右缘通道（x912..922）垂直上行，避开 SYS_FAN 座
  for (let i = 0; i < 4; i++) {
    const y0 = 660 + i * 10, x = 912 + i * 3;
    const p = `M 910 ${y0} L ${x} ${y0 - 4} L ${x} ${470 + i * 34} L 930 ${466 + i * 34}`;
    tr(p);
    s += pulse(p, 1.2, P.sig[(9 + i) % 12], 2.4 + (i % 3) * 0.2, 40 + (i * 41) % 130);
  }
  // PCH → F_PANEL 不画走线：底部开放带已被电池/型号丝印/针脚座占满，
  // 硬塞会压字（首版竖线穿过型号丝印）。保留丝印与座子即可。
  // EPS → VRM 粗供电（两路各带脉冲）
  {
    const p1 = `M 878 48 L 810 48`, p2 = `M 936 250 L 900 250 L 880 230 L 810 230`;
    s += `<path d="${projD(p1)}" stroke="${P.trace}" stroke-width="4" fill="none"/>`;
    s += `<path d="${projD(p2)}" stroke="${P.trace}" stroke-width="3" fill="none"/>`;
    s += pulse(p1, 4, P.sig[10], 1.6, 30);
    s += pulse(p2, 3, P.sig[11], 2.0, 80);
  }
  // 过孔
  for (const [vx, vy] of [[492, 216], [492, 320], [556, 240], [556, 344], [356, 430], [300, 490], [900, 640], [926, 500], [660, 700], [810, 48], [880, 230], [474, 268]])
    s += ring(vx, vy, 2.4, P.via);
  // 音频分割线（发光琥珀折线）+ 丝印
  s += `<path d="${projD("M 24 656 L 208 656 L 208 788")}" fill="none" stroke="${P.audio}" stroke-width="2" stroke-dasharray="6 4" opacity="0.8"/>`;
  // 丝印标号
  // 丝印：文字小、位置固定，用该点局部雅可比承成仿射组即可（透视近似误差可忽略）
  const silk = (t, x, y, sz = 13) => `<g transform="${pj.localMat(x, y)}" fill="${P.silk}">${text(font("dejavu"), t, x, y, sz, 1)}</g>`;
  // 每槽独立短标号、按槽中心对齐：整串 "DIMM_A1" 宽 ~67px > 槽距 40px，
  // 与下一槽 "A2" 必然叠字（用户实测指出 A1/A2 混叠）。DIMM 前缀单独放左侧空带。
  s += silk("DIMM", 500, 102) + silk("A1", 562, 102) + silk("A2", 602, 102) + silk("B1", 642, 102) + silk("B2", 682, 102);
  // 丝印避让规则：基线带必须落在「上下部件 footprint 之间的开放缝」，
  // 否则字被盖（首版 PCIEX16_2 被 SSD 截成 "PCIE"、PCIEX1 被 GPU 压顶）。
  s += silk("PCIEX1", 122, 690) + silk("PCIEX16_2", 122, 756);
  s += silk("M2_1", 152, 424);
  s += silk("ATX_PWR", 930, 164) + silk("F_PANEL", 700, 750);
  s += silk("CPU_FAN", 812, 106) + silk("SYS_FAN1", 848, 588) + silk("AAFP", 40, 650);
  s += silk("CR2032", 444, 732) + silk("USB", 934, 356) + silk("EPS_12V", 872, 24);
  s += `<g transform="${pj.localMat(607, 788)}" fill="${P.silkHi}">${text(font("dejavu"), "LIQUIDIOX", textCenteredX(font("dejavu"), "LIQUIDIOX", 607, 15, 2), 788, 15, 2)}</g>`;
  // 前面板 / USB2 针脚座（pattern 针阵）
  s += pins(700, 776, 92, 20, 2, P) + pins(800, 776, 60, 20, 2, P);
  s += pins(812, 110, 42, 14, 2, P) + pins(852, 560, 42, 14, 2, P);
  // 板面内容统一裁剪到板形内。
  // 透视下逐点投影的折线端点若有舍入/外推，会露出板外碎屑（实测左上角出现残片）；
  // 正交时代靠 matrix 组天然包在板内，改成逐点投影后必须显式裁。
  // id 必须全局唯一：一个文件里只有一个板面，但保留自增以防将来拼多块板。
  const cid = `boardClip${++boardClipSeq}`;
  return `<clipPath id="${cid}"><path d="${boardD}"/></clipPath>` +
         `<g clip-path="url(#${cid})">${s}</g>`;
}

// ---------- 部件（挤出盒，按深度排序） ----------
function components(P, pj) {
  const B = [];
  // 遮挡排序键 = 前缘深度（footprint 四角+顶面的最大视线深度）。
  // 用中心深度会让「矮但中心更深」的插槽压过「高但中心较浅」的 GPU（product 实测金手指横穿风扇）。
  const frontDepth = (b) => {
    let m = -1e9;
    for (const x of [b.x, b.x + b.w]) for (const y of [b.y, b.y + b.h])
      m = Math.max(m, pj.depth(x, y, b.z));
    return m;
  };
  const add = (b, fill, detail = "") => B.push({ b, fill, detail, d: frontDepth(b) });
  const finsV = (x, y, w, h) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#finsV)"/>`;
  const finsH = (x, y, w, h) => `<rect x="${x}" y="${y}" width="${w}" height="${h}" fill="url(#finsH)"/>`;

  // 后置 I/O（顶缘一排）
  add({ x: 30, y: 22, w: 70, h: 58, z: 12 }, P.metalTop,
    `<circle cx="52" cy="51" r="7" fill="${P.gold}"/><circle cx="78" cy="51" r="7" fill="${P.gold}"/><g fill="${P.silk}">${text(font("dejavu"), "WiFi", 44, 40, 11)}</g>`);
  add({ x: 110, y: 22, w: 56, h: 64, z: 18 }, P.metalTop,
    `<rect x="116" y="30" width="20" height="12" fill="${P.fan}"/><rect x="140" y="30" width="20" height="12" fill="${P.fan}"/><rect x="116" y="50" width="20" height="12" fill="${P.pad}"/><rect x="140" y="50" width="20" height="12" fill="${P.pad}"/>`);
  add({ x: 176, y: 22, w: 64, h: 64, z: 16 }, P.metalTop,
    `<path d="M 184 34 L 212 34 L 208 46 L 188 46 Z" fill="${P.pad}" stroke="${P.m2}"/><rect x="184" y="56" width="26" height="12" fill="${P.pad}" stroke="${P.m2}"/><rect x="216" y="34" width="16" height="34" fill="${P.pad}"/>`);
  add({ x: 250, y: 22, w: 60, h: 70, z: 20 }, P.metalTop,
    `<rect x="256" y="30" width="30" height="26" fill="${P.pad}" stroke="${P.metalSide}"/><circle cx="262" cy="62" r="3" fill="${P.ram}"/><circle cx="280" cy="62" r="3" fill="${P.chip}"/><rect x="292" y="30" width="14" height="12" fill="${P.io}"/><rect x="292" y="48" width="14" height="12" fill="${P.io}"/>`);
  add({ x: 320, y: 22, w: 44, h: 58, z: 12 }, P.metalTop,
    `<rect x="328" y="32" width="28" height="10" rx="5" fill="${P.pad}" stroke="${P.m2}"/><circle cx="342" cy="60" r="7" fill="${P.metalSide}" stroke="${P.io}"/>`);
  add({ x: 374, y: 22, w: 56, h: 64, z: 14 }, P.metalTop,
    `<circle cx="390" cy="40" r="7" fill="${P.ram}"/><circle cx="412" cy="40" r="7" fill="${P.io}"/><circle cx="390" cy="62" r="7" fill="${P.fan}"/><rect x="404" y="54" width="16" height="16" fill="${P.pad}" stroke="${P.chip}"/>`);
  // VRM 散热（鳍片）+ 电感阵列
  add({ x: 470, y: 24, w: 330, h: 64, z: 24 }, P.metalTop,
    finsV(476, 30, 318, 52) + `<path d="M 476 84 L 794 84" stroke="${P.cpu}" stroke-width="2" opacity="0.7"/>` +
    `<g fill="${P.silkHi}">${text(font("dejavu"), "LIQUIDIO", textCenteredX(font("dejavu"), "LIQUIDIO", 635, 20, 3), 62, 20, 3)}</g>`);
  add({ x: 28, y: 120, w: 70, h: 210, z: 24 }, P.metalTop, finsH(34, 126, 58, 198));
  for (let i = 0; i < 10; i++)
    add({ x: 480 + i * 32, y: 106, w: 26, h: 26, z: 9 }, P.metal, `<circle cx="${493 + i * 32}" cy="119" r="4" fill="${P.metalSide}"/>`);
  for (let i = 0; i < 6; i++)
    add({ x: 110, y: 130 + i * 32, w: 26, h: 26, z: 9 }, P.metal, `<circle cx="123" cy="${143 + i * 32}" r="4" fill="${P.metalSide}"/>`);
  // CPU 输出电容群
  for (const [cx, cy] of [[352, 156], [372, 156], [392, 156], [412, 156], [432, 156], [452, 156], [306, 200], [306, 224], [306, 248], [306, 272], [306, 296], [306, 320]])
    add({ x: cx - 6, y: cy - 6, w: 12, h: 12, z: 7 }, P.metalTop, `<circle cx="${cx}" cy="${cy}" r="4" fill="${P.chip}" opacity="0.7"/>`);
  // EPS 8pin
  add({ x: 878, y: 28, w: 76, h: 40, z: 15 }, P.pad, `<rect x="882" y="32" width="68" height="32" fill="url(#pins8)"/>`);
  // LGA 插座：框 + IHS + 压杆 作为一个复合项（嵌套 footprint 必须内部定序：
  // 框顶面是实心矩形，若按 frontDepth 单独排序会盖住更高的 IHS）。
  {
    const stack =
      box(P, pj, { x: 330, y: 190, w: 140, h: 160, z: 8 }, P.metal,
        `<rect x="336" y="196" width="128" height="148" fill="none" stroke="${P.metalSide}" stroke-width="2"/><circle cx="340" cy="200" r="3" fill="${P.metalSide}"/><circle cx="460" cy="200" r="3" fill="${P.metalSide}"/><circle cx="340" cy="340" r="3" fill="${P.metalSide}"/><circle cx="460" cy="340" r="3" fill="${P.metalSide}"/>`) +
      box(P, pj, { x: 348, y: 206, w: 104, h: 128, z: 15 }, P.cpu,
        `<path d="M 352 210 L 364 210 L 352 222 Z" fill="${P.gold}"/><g fill="${P.onAccent}">${text(font("dejavu"), "LIQUIDIO", textCenteredX(font("dejavu"), "LIQUIDIO", 400, 15, 1), 262, 15, 1)}${text(font("dejavu"), "CORE", textCenteredX(font("dejavu"), "CORE", 400, 13, 2), 284, 13, 2)}</g>`) +
      box(P, pj, { x: 474, y: 200, w: 8, h: 140, z: 10 }, P.metalTop, "");
    B.push({ raw: stack, d: frontDepth({ x: 330, y: 190, w: 152, h: 160, z: 15 }) });
  }
  // DIMM ×4：槽体 + 金手指 + 卡扣
  for (let i = 0; i < 4; i++) {
    const x = 560 + i * 40, tint = i % 2 === 0 ? P.metal : P.metalTop;
    add({ x, y: 110, w: 22, h: 436, z: 13 }, tint,
      `<rect x="${x + 7}" y="118" width="8" height="420" fill="url(#dimm)"/><rect x="${x - 2}" y="104" width="26" height="10" fill="${P.metalSide}"/><rect x="${x - 2}" y="542" width="26" height="10" fill="${P.metalSide}"/><path d="M ${x + 11} 300 L ${x + 11} 316" stroke="${P.ram}" stroke-width="3"/>`);
  }
  // ATX 24pin / USB3 / SATA×4
  add({ x: 936, y: 170, w: 44, h: 170, z: 15 }, P.pad, `<rect x="940" y="174" width="36" height="162" fill="url(#pins24)"/>`);
  add({ x: 936, y: 360, w: 44, h: 60, z: 11 }, P.fan, `<rect x="942" y="366" width="32" height="48" fill="${P.pad}"/>`);
  for (let i = 0; i < 4; i++)
    add({ x: 930, y: 440 + i * 34, w: 50, h: 26, z: 11 }, P.metal, `<path d="M 936 ${446 + i * 34} L 968 ${446 + i * 34} L 968 ${458 + i * 34} L 944 ${458 + i * 34} L 944 ${462 + i * 34} L 936 ${462 + i * 34} Z" fill="${P.atx}" opacity="0.8"/>`);
  // M.2_1 散热片
  add({ x: 150, y: 430, w: 280, h: 64, z: 11 }, P.metalTop,
    finsV(156, 436, 268, 52) + `<g fill="${P.silkHi}">${text(font("dejavu"), "M.2_1 HEATSINK", 200, 468, 14, 1)}</g>`);
  // PCIe 装甲槽 ×2 + x1
  add({ x: 120, y: 560, w: 300, h: 34, z: 13 }, P.metalTop,
    `<rect x="126" y="566" width="288" height="22" fill="${P.pad}"/><rect x="126" y="566" width="288" height="22" fill="url(#pcie)"/><rect x="420" y="562" width="14" height="30" fill="${P.metalSide}"/>`);
  add({ x: 120, y: 652, w: 120, h: 24, z: 10 }, P.metal, `<rect x="126" y="657" width="108" height="14" fill="url(#pcie)"/>`);
  add({ x: 120, y: 706, w: 300, h: 34, z: 13 }, P.metalTop,
    `<rect x="126" y="712" width="288" height="22" fill="${P.pad}"/><rect x="126" y="712" width="288" height="22" fill="url(#pcie)"/><rect x="420" y="708" width="14" height="30" fill="${P.metalSide}"/>`);
  // M.2_2 裸 SSD：PCB + 主控 + NAND×2 + 金手指（2280 比例 80×22mm → 262×72）
  add({ x: 460, y: 646, w: 262, h: 72, z: 4 }, P.pcbSide,
    `<rect x="464" y="650" width="10" height="64" fill="url(#dimm)"/><rect x="486" y="662" width="34" height="40" fill="${P.metal}" stroke="${P.m2}"/><rect x="530" y="660" width="52" height="44" fill="${P.metalTop}"/><rect x="590" y="660" width="52" height="44" fill="${P.metalTop}"/><circle cx="706" cy="682" r="6" fill="${P.goldDim}"/><g fill="${P.silk}">${text(font("dejavu"), "2280", 652, 686, 12)}</g>`);
  // 芯片组散热（真实 ATX：右下、PCIe 槽之下；SATA/前面板/PCIe 走线由它引出）
  add({ x: 760, y: 650, w: 150, h: 130, z: 18 }, P.metalTop,
    finsV(766, 656, 138, 118) + `<circle cx="835" cy="715" r="30" fill="${P.metal}" stroke="${P.chip}" stroke-width="2"/><g fill="${P.chip}">${text(font("dejavu"), "LIQUIDIOX", textCenteredX(font("dejavu"), "LIQUIDIOX", 835, 9), 719, 9, 0)}</g>`);
  // CR2032（圆柱：底椭圆+侧+顶）—— 置于 PCIEX16_2 右端空区，避免与 M.2 SSD 重叠
  {
    const cx = 470, cy = 760, r = 26, z = 7;
    const c0 = pj.prj(cx, cy, 0), c1 = pj.prj(cx, cy, z);
    const pL0 = pj.prj(cx - r, cy, 0), pR0 = pj.prj(cx + r, cy, 0);
    const pL1 = pj.prj(cx - r, cy, z), pR1 = pj.prj(cx + r, cy, z);
    let cyl = "";
    if (pj.hasSides)
      cyl = `<path d="M ${pL1[0]} ${pL1[1]} L ${pL0[0]} ${pL0[1]} Q ${c0[0]} ${c0[1] + r * pj.s * 0.6} ${pR0[0]} ${pR0[1]} L ${pR1[0]} ${pR1[1]} Q ${c1[0]} ${c1[1] + r * pj.s * 0.6} ${pL1[0]} ${pL1[1]} Z" fill="${P.metalSide}"/>`;
    cyl += `<g transform="${pj.localMat(cx - r, cy - r, z)}"><circle cx="${cx}" cy="${cy}" r="${r}" fill="${P.metalTop}" stroke="${P.metalSide}" stroke-width="1.5"/><circle cx="${cx}" cy="${cy}" r="${r - 6}" fill="none" stroke="${P.metalSide2}"/><g fill="${P.silkHi}">${text(font("dejavu"), "+", cx - 5, cy - 8, 16)}${text(font("dejavu"), "CR2032", cx - 22, cy + 12, 10)}</g></g>`;
    B.push({ b: { x: cx - r, y: cy - r, w: 2 * r, h: 2 * r, z }, raw: cyl, d: frontDepth({ x: cx - r, y: cy - r, w: 2 * r, h: 2 * r, z }) });
  }
  // 音频电容 + 芯片
  for (const [cx, cy] of [[60, 700], [92, 700], [124, 700], [156, 700]])
    add({ x: cx - 9, y: cy - 9, w: 18, h: 18, z: 10 }, P.gold, `<circle cx="${cx}" cy="${cy}" r="6" fill="${P.goldDim}"/>`);
  add({ x: 52, y: 730, w: 30, h: 30, z: 6 }, P.metal, `<g fill="${P.silk}">${text(font("dejavu"), "ALC", 58, 750, 10)}</g>`);
  // GPU（装机三风扇卡，覆盖 x16_1）
  add({ x: 100, y: 520, w: 660, h: 120, z: 46 }, P.metalTop,
    `<rect x="106" y="526" width="648" height="108" rx="6" fill="${P.metal}" stroke="${P.gpu}" stroke-width="1.5"/>` +
    `<path d="M 106 530 L 754 530" stroke="${P.gpu}" stroke-width="2" opacity="0.6"/>` +
    fan(P, 210, 580, 46, 0.5, 0) + fan(P, 430, 580, 46, 0.5, 20) + fan(P, 650, 580, 46, 0.5, 40) +
    `<rect x="700" y="522" width="44" height="14" fill="${P.pad}" stroke="${P.chip}"/>` +
    `<g fill="${P.silkHi}">${text(font("dejavu"), "LIQUIDIO GPU", textCenteredX(font("dejavu"), "LIQUIDIO GPU", 430, 13, 2), 636, 13, 2)}</g>`);
  add({ x: 88, y: 520, w: 12, h: 120, z: 46 }, P.metalSide, `<rect x="90" y="528" width="8" height="104" fill="url(#finsH)"/>`);

  B.sort((a, b) => a.d - b.d);
  return B.map((it) => it.raw ?? box(P, pj, it.b, it.fill, it.detail)).join("");
}

// ---------- pattern 定义（针阵/鳍片/金手指） ----------
function defs(P) {
  return `<defs>` +
    `<pattern id="pins" width="8" height="8" patternUnits="userSpaceOnUse"><rect x="2" y="2" width="3" height="3" fill="${P.gold}"/></pattern>` +
    `<pattern id="pins8" width="17" height="16" patternUnits="userSpaceOnUse"><rect x="3" y="3" width="10" height="10" fill="${P.pad}" stroke="${P.goldDim}"/></pattern>` +
    `<pattern id="pins24" width="18" height="13.5" patternUnits="userSpaceOnUse"><rect x="3" y="2.5" width="11" height="8" fill="${P.pad}" stroke="${P.goldDim}"/></pattern>` +
    `<pattern id="finsV" width="10" height="10" patternUnits="userSpaceOnUse"><rect width="10" height="10" fill="${P.metalTop}"/><rect x="3" width="4" height="10" fill="${P.metalSide2}"/></pattern>` +
    `<pattern id="finsH" width="10" height="10" patternUnits="userSpaceOnUse"><rect width="10" height="10" fill="${P.metalTop}"/><rect y="3" width="10" height="4" fill="${P.metalSide2}"/></pattern>` +
    `<pattern id="dimm" width="8" height="6" patternUnits="userSpaceOnUse"><rect width="8" height="6" fill="${P.goldDim}"/><rect x="1" width="6" height="4" fill="${P.gold}"/></pattern>` +
    `<pattern id="pcie" width="6" height="22" patternUnits="userSpaceOnUse"><rect width="6" height="22" fill="${P.pad}"/><rect x="1.5" y="4" width="3" height="14" fill="${P.goldDim}"/></pattern>` +
    `</defs>`;
}

// 只出 product 与 top。
// slight（yaw -7° / 俯角 76°）保留在下面注释里：用户已裁定不要，
// 且删除了产物；留着参数以备将来需要时一行恢复，避免重跑生成器又把它带回来。
const STYLES = [
  ["product", -18 * Math.PI / 180, 55 * Math.PI / 180, 1.5],
  // ["slight", -7 * Math.PI / 180, 76 * Math.PI / 180, 1.2],
  ["top", 0, Math.PI / 2, 0],
];
// 只出暗色：亮色版未采用（用户已删），保留 palette 与 -light 分支以便随时恢复。
// 需要亮色时：MOBO_THEME=light node gen-mobo.mjs <outdir>
const ONLY_THEME = process.env.MOBO_THEME || "dark";
for (const [theme, P] of Object.entries(PALETTES)) {
  if (theme !== ONLY_THEME) continue;
  for (const [name, A, e, kz] of STYLES) {
    const pj = makeProj(A, e, kz);
    // 板厚侧面（先画）
    let thick = "";
    if (pj.hasSides) {
      const T = 12;
      const F = { px: [[BW, 0], [BW, BH]], nx: [[0, 0], [0, BH]], py: [[0, BH], [BW, BH]], ny: [[0, 0], [BW, 0]] };
      for (const k of ["nx", "px", "ny", "py"]) {
        if (!pj.sideVis[k]) continue;
        const [a, b] = F[k];
        thick += `<path d="${poly([pj.prj(a[0], a[1], 0), pj.prj(b[0], b[1], 0), pj.prj(b[0], b[1], -T), pj.prj(a[0], a[1], -T)])}" fill="${P.pcbSide}"/>`;
      }
    }
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}">` +
      `<rect width="${W}" height="${H}" fill="${P.bg}"/>` + defs(P) + thick +
      boardPlane(P, pj) +
      components(P, pj) + `</svg>`;
    const file = `mobo-${name}${theme === "light" ? "-light" : ""}.svg`;
    fs.writeFileSync(path.join(OUT, file), svg);
    console.log(`${file}: ${(svg.length / 1024).toFixed(1)} KB`);
  }
}