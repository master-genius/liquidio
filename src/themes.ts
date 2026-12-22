/** 内置主题库（暗色 25 / 亮色·中性 18，收录主流配色与 Sweet 糖果系列）+ 自定义主题解析。
 *  colors 键与 xterm ITheme 对齐。 */

import type { ThemeDef } from "./types";

/** 内置默认暗色主题（id="dark"）顶栏底色：固定值，不走 darken 派生
 *  （2026-12-22 用户裁定「顶栏底默认改为 #0a0b0c」）。 */
const DEFAULT_DARK_TITLEBAR = "#0a0b0c";

/** 紧凑构造：ansi 依次为 black red green yellow blue magenta cyan white × 普通/明亮 */
function t(
  id: string,
  name: string,
  base: "dark" | "light",
  fg: string,
  bg: string,
  cursor: string,
  selection: string,
  ansi: string[],
): ThemeDef {
  const keys = ["black", "red", "green", "yellow", "blue", "magenta", "cyan", "white"];
  const colors: Record<string, string> = {
    foreground: fg,
    background: bg,
    cursor,
    cursorAccent: bg,
    selectionBackground: selection,
  };
  keys.forEach((k, i) => {
    colors[k] = ansi[i];
    colors[`bright${k[0].toUpperCase()}${k.slice(1)}`] = ansi[i + 8];
  });
  return { id, name, base, colors };
}

// ---------- 暗色（16） ----------

const DARK: ThemeDef[] = [
  t("dark", "LiquidIO 暗色（默认）", "dark", "#d8dee9", "#111213", "#88c0d0", "#3b4a5a80", [
    "#7a7f86", "#eb616b", "#96d26a", "#eec372", "#61afef", "#cd6bea", "#45c3d3", "#c8ccd4",
    "#8c949c", "#f3a0a8", "#bee3a3", "#f6dfb2", "#9bcff9", "#e3a8f3", "#83d7e2", "#eceff4",
  ]),
  t("one-dark", "One Dark", "dark", "#c5cbd3", "#282c34", "#46a1ec", "#3e445180", [
    "#909397", "#ed6a73", "#96d26a", "#eec372", "#61afef", "#cf72eb", "#45c3d3", "#abb2bf",
    "#a4a8af", "#f18e95", "#acdb89", "#f2c396", "#86c2f3", "#db96f0", "#66cedb", "#ffffff",
  ]),
  t("dracula", "Dracula", "dark", "#f8f8f2", "#282a36", "#bd93f9", "#44475a90", [
    "#909196", "#ff5555", "#50fa7b", "#f1fa8c", "#bd93f9", "#ff79c6", "#8be9fd", "#f8f8f2",
    "#8390b7", "#ff6e6e", "#69ff94", "#ffffa5", "#d6acff", "#ff92df", "#a4ffff", "#ffffff",
  ]),
  t("nord", "Nord", "dark", "#d8dee9", "#2e3440", "#88c0d0", "#434c5e90", [
    "#989ca4", "#de818b", "#a2cb7e", "#f0cd86", "#75a2d0", "#c689bc", "#7cc7dc", "#e5e9f0",
    "#acb1ba", "#e6a1a8", "#b7d79c", "#f4dcaa", "#93b7da", "#d3a5cc", "#9ce5e3", "#f2f4f7",
  ]),
  t("gruvbox-dark", "Gruvbox Dark", "dark", "#ebdbb2", "#282828", "#83a598", "#50494580", [
    "#8e8e8e", "#eb625b", "#9e9d14", "#dd9b1b", "#4eaaad", "#ce729c", "#55b059", "#a89984",
    "#aea297", "#fc8173", "#e0e426", "#fbca57", "#88c9b0", "#dfa3b3", "#a5ce96", "#f4ecd7",
  ]),
  t("solarized-dark", "Solarized Dark", "dark", "#bcc5c5", "#002b36", "#839496", "#07364280", [
    "#789198", "#eb5f5d", "#859900", "#b58900", "#2797e4", "#ea579d", "#1bb0a5", "#eee8d5",
    "#95a3a7", "#efa281", "#a8c200", "#dea800", "#4ba8e9", "#888ff0", "#73eaea", "#fdf6e3",
  ]),
  t("tokyo-night", "Tokyo Night", "dark", "#c0caf5", "#1a1b26", "#7aa2f7", "#33467c80", [
    "#828387", "#f7768e", "#9fdd5b", "#ebb15d", "#7aa2f7", "#bb9af7", "#7dcfff", "#a9b1d6",
    "#9598aa", "#f99dae", "#b2e47d", "#efc281", "#a0bdf9", "#d4c0fa", "#a6deff", "#d3daf8",
  ]),
  t("catppuccin-mocha", "Catppuccin Mocha", "dark", "#cdd6f4", "#1e1e2e", "#89b4fa", "#585b7080", [
    "#848692", "#f38ba8", "#9eec98", "#f9e2af", "#89b4fa", "#f7c2e9", "#8aecdc", "#bac2de",
    "#999ba8", "#f7b0c4", "#bff2ba", "#fcf0d5", "#b0cdfc", "#fbe4f5", "#adf2e6", "#dfe2ec",
  ]),
  t("monokai", "Monokai", "dark", "#f8f8f2", "#272822", "#66d9ef", "#49483e90", [
    "#8d8e8a", "#fa4988", "#a7e52b", "#ede16d", "#66d9ef", "#ae81ff", "#9df3e7", "#f8f8f2",
    "#a8a699", "#fb71a2", "#b6e94f", "#f1e891", "#8be2f3", "#c8aaff", "#c1f7f0", "#fdfdfc",
  ]),
  t("github-dark", "GitHub Dark", "dark", "#c9d1d9", "#0d1117", "#58a6ff", "#1f6feb50", [
    "#777c83", "#ff7b72", "#3fb950", "#d29922", "#58a6ff", "#bc8cff", "#39c5cf", "#b1bac4",
    "#757d87", "#ffa198", "#56d364", "#e3b341", "#79c0ff", "#d2a8ff", "#56d4dd", "#f0f6fc",
  ]),
  t("ayu-dark", "Ayu Dark", "dark", "#b3b1ad", "#0a0e14", "#59c2ff", "#273747a0", [
    "#787a7f", "#ed6b73", "#94c451", "#f9af4f", "#53bdfa", "#fae994", "#85ecca", "#c7c7c7",
    "#909090", "#f4969b", "#cde06e", "#ffc67d", "#82d1ff", "#fff5c2", "#b1f3dd", "#ffffff",
  ]),
  t("rose-pine", "Rosé Pine", "dark", "#e0def4", "#191724", "#9ccfd8", "#40384990", [
    "#817f8d", "#ed6f93", "#3d90b1", "#f6c177", "#92d6e2", "#c7a6f0", "#f3bab7", "#e0def4",
    "#9794a8", "#f293ae", "#53a3c4", "#f9d29d", "#b2e2eb", "#ddc9f6", "#f9dbda", "#eeedf9",
  ]),
  t("rose-pine-moon", "Rosé Pine Moon", "dark", "#e0def4", "#232136", "#9ccfd8", "#44415a90", [
    "#8a8899", "#ed6f93", "#329bc4", "#f6c177", "#92d6e2", "#c7a6f0", "#f29795", "#e0def4",
    "#a19eb0", "#f293ae", "#4dacd2", "#f9d29d", "#b2e2eb", "#ddc9f6", "#f6bcb9", "#eeedf9",
  ]),
  t("kanagawa", "Kanagawa", "dark", "#dcd7ba", "#1f1f28", "#7e9cd8", "#2d4f6780", [
    "#868689", "#df5c5f", "#6ea757", "#d0a85e", "#779de6", "#9a7bcb", "#57a891", "#c8c093",
    "#9f9f99", "#f07474", "#acc888", "#edd4a6", "#99d4ec", "#aa98d7", "#89c2b7", "#eeebdd",
  ]),
  t("everforest-dark", "Everforest Dark", "dark", "#ded5c0", "#2d353b", "#7fbbb3", "#47525890", [
    "#969da0", "#ef7b7c", "#aace72", "#e7c073", "#70cabe", "#e394b9", "#75ce8b", "#d3c6aa",
    "#a9b1b5", "#f39fa1", "#bcd990", "#edd096", "#8ed5cc", "#ebb4cf", "#93d9a4", "#fdf6e3",
  ]),
  t("night-owl", "Night Owl", "dark", "#d6deeb", "#011627", "#80a4c2", "#1d3b5380", [
    "#748089", "#ef5350", "#1ce06d", "#b0e959", "#82aaff", "#ca90f2", "#1acead", "#ffffff",
    "#939393", "#f27875", "#3ee784", "#fff3be", "#abc6ff", "#dcb5f6", "#92f1e0", "#ffffff",
  ]),
  t("palenight", "Palenight", "dark", "#c8cde1", "#292d3e", "#6b9aff", "#44425880", [
    "#92949c", "#f07178", "#c4f085", "#ffcb6b", "#82aaff", "#ca90f2", "#89ddff", "#d0d0d0",
    "#a5aac1", "#f4969b", "#d6f4a9", "#ffd994", "#abc6ff", "#dcb5f6", "#b2e9ff", "#ffffff",
  ]),
  t("tomorrow-night", "Tomorrow Night", "dark", "#c5c8c6", "#1d1f21", "#81a2be", "#37383980", [
    "#848687", "#dd5d5d", "#c2cd58", "#f0c674", "#75a4cd", "#bd8ecb", "#7cccc1", "#c5c8c6",
    "#abacab", "#e47f7f", "#cdd677", "#f4d599", "#93b8d8", "#cdaad8", "#99d7cf", "#ffffff",
  ]),
  t("oceanic-next", "Oceanic Next", "dark", "#c3c8d0", "#1b2b34", "#6699cc", "#33455080", [
    "#889195", "#ec6269", "#8fd388", "#fac863", "#599adb", "#d28cd2", "#4dc5c5", "#c0c5ce",
    "#9ba5ac", "#f0868c", "#abdea6", "#fbd68b", "#7baee2", "#dda9dd", "#6ccfcf", "#dee3ed",
  ]),
  t("snazzy", "Snazzy", "dark", "#eff0eb", "#282a36", "#97979b", "#44475a90", [
    "#8f9197", "#ff5c57", "#5af78e", "#f3f99d", "#57c7ff", "#ff6ac1", "#9aedfe", "#f1f1f0",
    "#a7a7a7", "#ff8480", "#81f9a9", "#f8fbc3", "#80d5ff", "#ff93d2", "#c2f4fe", "#fbfbfa",
  ]),
  t("cobalt2", "Cobalt2", "dark", "#ffffff", "#193549", "#ffc600", "#0d3a5880", [
    "#9a9a9a", "#ff6868", "#34e31c", "#ffe50a", "#669ced", "#ff619a", "#00bbbb", "#bbbbbb",
    "#aeaeae", "#ff9195", "#5ce740", "#ffde33", "#b7b7ff", "#ff8aff", "#8eedff", "#ffffff",
  ]),
  t("zenburn", "Zenburn", "dark", "#e8e8de", "#3f3f3f", "#93e0e3", "#5f5f5f90", [
    "#aaaaaa", "#dd9898", "#88bf88", "#ebd0a3", "#80dbdf", "#ea8bcc", "#89e9ed", "#dcdccc",
    "#b6c7be", "#eabebe", "#def5de", "#f6edd1", "#bae8ee", "#f2b6e1", "#dcffff", "#ffffff",
  ]),
  // ——— Sweet 系列（糖果风：深蓝紫底 + 粉紫霓虹强调）———
  t("sweet", "Sweet 糖果", "dark", "#e3e6f0", "#222235", "#df5da0", "#6a5cdc55", [
    "#8a8a8e", "#f14f70", "#71f79f", "#f9dc5c", "#7cb7ff", "#ca56ee", "#00c1e4", "#dbe1e8",
    "#9e9faa", "#f58497", "#bafcd0", "#fdefa8", "#c3deff", "#e0a4f6", "#68e5ff", "#f2f4fa",
  ]),
  t("sweet-mars", "Sweet Mars 蜜桃", "dark", "#eadfe4", "#231a20", "#ff5c8a", "#a4506c55", [
    "#868386", "#ff5c8a", "#9ff28f", "#ffcc66", "#7aa5ff", "#e07dce", "#6cd8d0", "#e5dae0",
    "#8e808a", "#ff7ca1", "#b8f7ab", "#ffd985", "#98baff", "#ea9cdc", "#8ce4dd", "#f6edf2",
  ]),
  t("sweet-grape", "Sweet 葡萄", "dark", "#e6e0f2", "#1d1728", "#a06ef5", "#7a4fd655", [
    "#838189", "#f2568c", "#7ee8a2", "#f5d76e", "#8f9bff", "#b07df2", "#5cd6e8", "#ddd6ee",
    "#847f96", "#f677a3", "#9ceeb8", "#f8e18d", "#a8b2ff", "#c298f6", "#7fe0ef", "#f1edf9",
  ]),
];

// ---------- 亮色（11） ----------

const LIGHT: ThemeDef[] = [
  t("light", "LiquidIO 亮色（默认）", "light", "#383a42", "#fafafa", "#3a52c4", "#c4d2e880", [
    "#383a42", "#e45649", "#4c984b", "#b67d01", "#4078f2", "#a626a4", "#0184bc", "#87878d",
    "#696c77", "#db6356", "#4f984e", "#b27f0f", "#5284f0", "#bb40b8", "#0691cc", "#878787",
  ]),
  t("solarized-light", "Solarized Light", "light", "#576970", "#fdf6e3", "#2075b1", "#eee8d5b0", [
    "#073642", "#dc322f", "#7b8d00", "#a87f00", "#268bd2", "#d33682", "#27948c", "#89857b",
    "#586e75", "#cb4b16", "#7b8d00", "#a87f00", "#268bd2", "#6c71c4", "#7c8787", "#89857b",
  ]),
  t("github-light", "GitHub Light", "light", "#24292f", "#ffffff", "#0969da", "#b6e3ff80", [
    "#24292f", "#cf222e", "#116329", "#4d2d00", "#0969da", "#8250df", "#1b7c83", "#6e7781",
    "#57606a", "#a40e26", "#1a7f37", "#633c01", "#218bff", "#a072f4", "#3192aa", "#848c96",
  ]),
  t("gruvbox-light", "Gruvbox Light", "light", "#3c3836", "#fbf1c7", "#076678", "#d5c4a180", [
    "#87816b", "#cc241d", "#868517", "#a9781a", "#458588", "#b16286", "#5d8c5f", "#7c6f64",
    "#8d7f70", "#9d0006", "#79740e", "#b27414", "#076678", "#8f3f71", "#427b58", "#3c3836",
  ]),
  t("catppuccin-latte", "Catppuccin Latte", "light", "#4c4f69", "#eff1f5", "#1560f5", "#acb0be60", [
    "#5c5f77", "#d20f39", "#3b9328", "#b47317", "#1e66f5", "#bf60a5", "#179097", "#7e818c",
    "#6c6f85", "#d20f39", "#3b9328", "#b47317", "#1e66f5", "#bf60a5", "#179097", "#7f818a",
  ]),
  t("ayu-light", "Ayu Light", "light", "#5c6773", "#fafafa", "#1776ba", "#d1e4f480", [
    "#000000", "#d66565", "#6f9400", "#b07e35", "#338ecf", "#9f77c7", "#3c9779", "#878787",
    "#686868", "#d66565", "#6f9400", "#b07e35", "#338ecf", "#9f77c7", "#3c9779", "#878787",
  ]),
  t("tokyo-night-day", "Tokyo Night Day", "light", "#3054a8", "#e1e2e7", "#3760bf", "#b7c1e380", [
    "#76777a", "#e3275e", "#587539", "#8c6c3e", "#2b75db", "#9452eb", "#007197", "#6172b0",
    "#72768c", "#e3275e", "#587539", "#8c6c3e", "#2b75db", "#9452eb", "#007197", "#3760bf",
  ]),
  t("rose-pine-dawn", "Rosé Pine Dawn", "light", "#575279", "#faf4ed", "#286983", "#dfdad980", [
    "#89837f", "#b4637a", "#286983", "#b37828", "#528d98", "#907aa9", "#ba706d", "#575279",
    "#868191", "#b4637a", "#286983", "#b37828", "#528d98", "#907aa9", "#ba706d", "#575279",
  ]),
  t("everforest-light", "Everforest Light", "light", "#5b6870", "#fdf6e3", "#2e769e", "#e0dcc780", [
    "#5c6a72", "#e9504d", "#7c8d01", "#ae7d00", "#378dbc", "#c95fa8", "#2f956f", "#888579",
    "#80877b", "#e9504d", "#7c8d01", "#ae7d00", "#378dbc", "#c95fa8", "#2f956f", "#89857b",
  ]),
  t("material-lighter", "Material Lighter", "light", "#546d79", "#fafafa", "#272727", "#cfd8dc90", [
    "#000000", "#e53935", "#739247", "#b87b27", "#6182b8", "#7c4dff", "#31959b", "#878787",
    "#546e7a", "#e53935", "#739247", "#b87b27", "#6182b8", "#7c4dff", "#31959b", "#878787",
  ]),
  t("one-light", "One Light", "light", "#383a42", "#f9f9f9", "#3a52c4", "#e5e5e690", [
    "#696c77", "#e45649", "#4b984b", "#b67c01", "#4078f2", "#a626a4", "#0184bc", "#86868c",
    "#383a42", "#e45649", "#4b984b", "#b67c01", "#4078f2", "#a626a4", "#0184bc", "#878787",
  ]),
  // ——— 经典亮色 ———
  t("tomorrow", "Tomorrow", "light", "#4d4d4c", "#ffffff", "#4271ae", "#d6d6d6b0", [
    "#000000", "#c82829", "#718c00", "#ac8600", "#4271ae", "#8959a8", "#3e989e", "#8b8b8b",
    "#8b8c89", "#c82829", "#718c00", "#ac8600", "#4271ae", "#8959a8", "#3e989e", "#8b8b8b",
  ]),
  t("papercolor-light", "PaperColor Light", "light", "#444444", "#eeeeee", "#005faf", "#c6c6c680", [
    "#7f7f7f", "#af0000", "#008700", "#5f8700", "#0087af", "#7f7f7f", "#005f87", "#444444",
    "#7f7f7f", "#d70000", "#5f8700", "#d15d00", "#0087af", "#8700af", "#005faf", "#005f87",
  ]),
  t("selenized-light", "Selenized Light", "light", "#53676d", "#fbf3db", "#006dce", "#ece3ccb0", [
    "#898376", "#d2212d", "#489100", "#a17f00", "#0072d4", "#ca4898", "#009387", "#7d8582",
    "#898375", "#cc1729", "#428b00", "#a17f00", "#006dce", "#c44392", "#009387", "#3a4d53",
  ]),
  // ——— 中性（介于暗色与亮色之间的雾灰亮色）———
  t("neutral-gray", "中性灰 Neutral Gray", "light", "#2f3338", "#cfd2d6", "#2f56a2", "#b3b8be90", [
    "#3b3f45", "#b23b3b", "#3c773c", "#81681a", "#3f66b2", "#8a4fa0", "#287676", "#666b71",
    "#2f3338", "#b44646", "#427642", "#806823", "#476aad", "#8b569f", "#307575", "#666b70",
  ]),
  t("warm-gray", "暖灰 Warm Gray", "light", "#3a352f", "#d6d0c8", "#3a5690", "#bcb5aa90", [
    "#453f36", "#b04030", "#57722b", "#82651a", "#4a66a0", "#8a5090", "#2a7571", "#6f6960",
    "#2f2a24", "#b0493b", "#597133", "#806623", "#506a9d", "#8b5791", "#317370", "#6e6960",
  ]),
  t("cool-slate", "青灰 Cool Slate", "light", "#2b3138", "#c9d0d4", "#1f6166", "#aeb8bf90", [
    "#363d45", "#a83b46", "#3a7358", "#746928", "#3f66aa", "#775c9c", "#277277", "#626971",
    "#232a31", "#ad4751", "#40725a", "#73692f", "#4668a5", "#755e96", "#2f7277", "#64696f",
  ]),
  // ——— Sweet 系列亮色 ———
  t("sweet-milkshake", "Sweet 奶昔", "light", "#4a3a50", "#faf1f6", "#b02a75", "#f0c2dc80", [
    "#4a3a50", "#d6336c", "#2c9459", "#a97b0a", "#4a63d9", "#a63bbf", "#0f90a3", "#907e8e",
    "#6d5a72", "#df4f7e", "#36945e", "#a67d16", "#5a73e9", "#b64bcf", "#1b90a1", "#8b808a",
  ]),
];

export const BUILTIN_THEMES: ThemeDef[] = [...DARK, ...LIGHT];

/** 将 hex 颜色向黑色混合（factor=0.2 → 80%原色+20%黑），用于浅色主题提对比度 */
function darken(hex: string, factor: number): string {
  const m = hex.replace("#", "");
  if (m.length !== 6) return hex;
  const r = Math.round(parseInt(m.slice(0, 2), 16) * (1 - factor));
  const g = Math.round(parseInt(m.slice(2, 4), 16) * (1 - factor));
  const b = Math.round(parseInt(m.slice(4, 6), 16) * (1 - factor));
  return `#${r.toString(16).padStart(2, "0")}${g.toString(16).padStart(2, "0")}${b.toString(16).padStart(2, "0")}`;
}

/** 浅色主题对比度增强：前景色和 ANSI 色统一加深（不动背景/选区/光标） */
function boostLightContrast(theme: ThemeDef): ThemeDef {
  if (theme.base !== "light") return theme;
  const c = { ...theme.colors };
  const FG = 0.18;  // 前景色加深幅度
  const ANSI = 0.15; // ANSI 色加深幅度
  if (c.foreground) c.foreground = darken(c.foreground, FG);
  const names = ["black","red","green","yellow","blue","magenta","cyan","white"];
  for (const n of names) {
    if (c[n]) c[n] = darken(c[n], ANSI);
    const bright = `bright${n[0].toUpperCase()}${n.slice(1)}`;
    if (c[bright]) c[bright] = darken(c[bright], ANSI);
  }
  return { ...theme, colors: c };
}

export function resolveTheme(id: string, custom: ThemeDef[]): ThemeDef {
  const c = custom.find((th) => th.id === id);
  let result: ThemeDef;
  if (c) {
    // base 允许指向任意内置主题 id；归一化出 dark/light 基调供 UI 使用
    const base = BUILTIN_THEMES.find((th) => th.id === c.base) ?? BUILTIN_THEMES[0];
    result = { ...c, base: base.base, colors: { ...base.colors, ...c.colors } };
  } else {
    result = BUILTIN_THEMES.find((th) => th.id === id) ?? BUILTIN_THEMES[0];
  }
  return boostLightContrast(result);
}

export function allThemes(custom: ThemeDef[]): ThemeDef[] {
  return [...BUILTIN_THEMES, ...custom];
}

/** 主题色应用到 UI 层 CSS 变量。titlebarColor 为空时标题栏跟随主题背景色。 */
/**
 * 磨砂颗粒贴图：运行时 Canvas 生成的白噪声（逐像素独立随机，无低频结构，
 * 平铺天然无缝，不会出现分形噪声那种斑块拼接感）。
 *
 * 颗粒**同色系**：每个像素围绕主题背景色小幅抖动（±26/通道）——暗色主题出
 * 深色系颗粒、亮色主题出浅色系颗粒，绝不会在暗底上冒出发亮的灰白点。
 *
 * ⚠ 贴图恒为**不透明**（alpha=255），强度由 CSS 的 --frost-alpha 表达。
 *   这是性能关键，不是风格选择：早先把「磨砂程度」换算出的 alpha 烧进像素，
 *   缓存 key 是 `${bg}:${alpha}`，于是拖滑杆每一格都 cache miss、重新编码。
 *   P37 实测（WebKitGTK）：单次 79ms、拖 20 格 962ms（每格 45.8ms，
 *   单帧预算 16.7ms 的 2.7 倍）—— 这就是「打开设置就卡、关掉玻璃也卡」的元凶。
 *   alpha 本质是合成期参数，交给 ::before 的 opacity 即可，没有任何理由烘焙进纹理。
 *   改后每格 0.095ms（P37 实测），约 480 倍。
 *
 * 编码用 **WebP quality=1.0**：本引擎在该取值下走无损路径。
 *   P38 实测同一份噪点数据：
 *     png            40ms / 185842 字节 / MAE 0
 *     webp q=1.0      3ms /  16599 字节 / MAE 0      ← 无损且最快，选它
 *     webp q=0.95    17ms /  46343 字节 / MAE 1.215
 *     webp q=0.7     13ms /  23003 字节 / MAE 3.990
 *   随机噪点是最大熵数据，PNG 的预测滤波完全失效、熵编码做大量无用功；
 *   有损 WebP 反而更慢（要做 DCT+量化）且会衰减高频 —— 而高频正是噪点本身。
 *   故无损 WebP 在速度与保真上同时占优，不存在取舍。
 *
 * 按背景色缓存：同一主题只生成一次，换主题才重算。
 */

const frostCache = new Map<string, string>();
export function frostNoiseUrl(bg: string): string {
  const key = bg;
  const hit = frostCache.get(key);
  if (hit) return hit;
  const m = bg.replace("#", "");
  const br = parseInt(m.slice(0, 2), 16) || 0;
  const bgc = parseInt(m.slice(2, 4), 16) || 0;
  const bb = parseInt(m.slice(4, 6), 16) || 0;
  // 256×256 贴图以 128px 显示（styles.css background-size）：每个噪点仅占
  // 0.5 CSS 像素，亚像素滤波互相平均 → 细密平滑的哑光面；DPR 2 下对齐物理像素。
  const size = 256;
  const c = document.createElement("canvas");
  c.width = c.height = size;
  const ctx = c.getContext("2d");
  if (!ctx) return "none";
  const img = ctx.createImageData(size, size);
  const clamp = (v: number) => (v < 0 ? 0 : v > 255 ? 255 : v | 0);
  for (let i = 0; i < img.data.length; i += 4) {
    const j = (Math.random() * 2 - 1) * 26; // 同一像素三通道同步抖动，保持同色系
    img.data[i] = clamp(br + j);
    img.data[i + 1] = clamp(bgc + j);
    img.data[i + 2] = clamp(bb + j);
    img.data[i + 3] = 255; // 恒不透明：强度交给 CSS --frost-alpha（见函数头注释）
  }
  ctx.putImageData(img, 0, 0);
  // WebP q=1.0 在本引擎为无损（P38 实测 MAE=0），3ms vs PNG 40ms。
  // 若某引擎不支持 WebP 编码，toDataURL 会静默退回 image/png —— 仍然正确，只是慢，
  // 因此不需要能力探测分支。
  const url = `url(${c.toDataURL("image/webp", 1.0)})`;
  // 缓存键只剩背景色：条目数 = 用过的主题数。留 6 条足够覆盖常用主题来回切换，
  // 超出时淘汰最早插入的一条（避免长期使用后无限累积 data URL）。
  if (frostCache.size >= 6) frostCache.delete(frostCache.keys().next().value as string);
  frostCache.set(key, url);
  return url;
}

export type OverlayMaterial = "none" | "blur" | "liquid";

/**
 * 材质归一 —— 前端唯一判据。
 *
 * 权威定义在 Rust 的 OverlayMaterial 枚举（serde try_from），正常路径上送到
 * 前端的一定已是三个合法值之一，这里只是渲染前的最后一道兜底：dataset 一旦
 * 写成非法值，CSS 的 [data-overlay-mat] 规则会全部失配，得到「有模糊、无厚度
 * 高光」的半成品。dialogs.ts 也调本函数，避免两处判据漂移。
 */
export function normalizeOverlayMaterial(m: string): OverlayMaterial {
  return m === "liquid" || m === "blur" || m === "none" ? m : "none";
}

export function applyThemeToUI(
  theme: ThemeDef,
  opacity: number,
  overlayMaterial: OverlayMaterial,
  overlayBlur: number,
  overlayAlpha: number,
  titlebarColor?: string | null,
) {
  const root = document.documentElement;
  const bg = theme.colors.background ?? "#10151c";
  const fg = theme.colors.foreground ?? "#d8dee9";
  const chromeAlpha = Math.min(1, opacity + 0.05);
  root.dataset.base = theme.base;
  // 让原生控件（下拉列表、复选框、滚动条）跟随明暗，修正 select/option 白底看不清
  root.style.colorScheme = theme.base;
  root.style.setProperty("--term-bg", bg);
  root.style.setProperty("--term-fg", fg);
  root.style.setProperty("--accent", theme.colors.cursor ?? "#88c0d0");
  root.style.setProperty("--bg-alpha", String(opacity));
  root.style.setProperty("--bg-rgba", hexToRgba(bg, opacity));
  root.style.setProperty("--chrome-rgba", hexToRgba(bg, chromeAlpha));
  // 顶栏底色：**只下发颜色，不带 alpha**。
  //
  // 历史：这里曾下发 --titlebar-rgba（= hexToRgba(titlebarColor || bg, chromeAlpha)），
  // 但 #titlebar 的 background 后来改成了 color-mix(var(--term-bg), --titlebar-alpha)，
  // 该令牌从此零消费点 —— 设置里「标题栏颜色跟随主题 / 自定义取色」静默失效了
  // 整整几个版本（本次实测确认）。根因是「颜色」与「不透明度」被压进同一个
  // rgba 令牌，任一方的消费者改用别的变量，另一方就跟着死。
  // 现在拆开：颜色走本令牌，透明度只走 --titlebar-alpha（wallpaper.ts 下发），
  // 两者在 CSS 里相乘，互不覆写。
  //
  // chromeAlpha 与 opacity 的耦合在此一并去掉：顶栏不再从终端不透明度推导，
  // 它有自己的独立滑杆（settings.rs::default_titlebar_alpha）。
  //
  // 压暗：跟随主题时把底色朝黑压暗一档，让顶栏比终端底色更深、拉开层次
  // （2026-12-20 用户裁定「顶栏更深一点」）。用户自定义取色（titlebarColor
  // 非空）按原色下发，不替用户改写所选颜色。亮色主题压暗幅度小得多 ——
  // 白底大幅压暗会发灰。
  // 例外：内置默认暗色主题的顶栏底用固定值 #0a0b0c（2026-12-22 用户裁定
  // 「顶栏底默认改为 #0a0b0c」）—— 由新底色 #111213 按 0.3 压暗得到的是
  // #0c0d0d，不是这个色，故单独定值；其余主题仍沿用 darken 派生。
  const tbBase = titlebarColor
    ? titlebarColor
    : theme.id === "dark"
      ? DEFAULT_DARK_TITLEBAR
      : darken(bg, theme.base === "light" ? 0.06 : 0.3);
  root.style.setProperty("--titlebar-base", tbBase);
  // 磨砂质感由 settings.ts 独立下发（frosted / frostStrength），此处不参与。
  //
  // 终端主体不做任何背景模糊：它的背后是窗口外桌面，不在本窗口合成上下文内，
  // backdrop-filter 永远采样不到。终端背景只有「底色不透明度」与磨砂颗粒层。
  // 覆盖层材质（面板/弹窗/菜单/弹出层）在这里下发，作用面见 styles.css 的 overlays 段。
  applyOverlayMaterial(root, theme, overlayMaterial, overlayBlur, overlayAlpha);
}

/**
 * 覆盖层材质令牌下发。
 *
 * 注意：backdrop-filter 中引用**未定义**的 CSS 变量会导致整条声明被静默丢弃
 * （WebKitGTK 实测），因此下面每个令牌都必须写入具体值，且 styles.css 的
 * :root 里也要给出兜底默认值——两处都不可省。
 */
function applyOverlayMaterial(
  root: HTMLElement,
  theme: ThemeDef,
  material: OverlayMaterial,
  overlayBlur: number,
  overlayAlpha: number,
) {
  const bg = theme.colors.background ?? "#10151c";
  const fg = theme.colors.foreground ?? "#d8dee9";

  // 归一化：渲染前的最后兜底，判据见 normalizeOverlayMaterial
  const mat = normalizeOverlayMaterial(material);

  // 材质分支标记：CSS 据此决定背景图层（厚度/高光/渐变）与边框强度
  root.dataset.overlayMat = mat;

  // 面板不透明度：**独立设置项**，不再从全局 opacity 推导。
  //
  // 历史：此处曾用 opacity ± 0.04 推导 panelAlpha，并给液态玻璃加 0.65 地板
  // （理由是「低于它压不住壁纸上的小字」）。2026-12-06 用户裁定改为独立项，
  // 默认 0.35、下限 0，地板随之移除 —— 对比度改由用户按自己的壁纸权衡，
  // 不再由代码替用户设下限。`opacity` 从此只作用于终端底色。
  const panelAlpha = Math.min(1, Math.max(0, overlayAlpha));

  // 模糊半径：毛玻璃与液态玻璃**共用**这一项。
  //
  // 历史：液态玻璃曾硬编码 LIQUID_BLUR_PX=20 并刻意不读本值，理由是
  // 「滑杆只在 blur 档显示，若 liquid 吃这个值，用户把滑杆拖到 0 再切到 liquid
  //  会得到无模糊的玻璃，而滑杆此时隐藏、无法从 UI 修复」。
  // 该前提已被推翻：模糊程度在 liquid 档现在也显示（见 dialogs.ts 的
  // syncOverlayBlurVisibility），任何时候都能从 UI 调回来，故改为共享。
  const px = Number.isFinite(overlayBlur)
    ? Math.max(0, Math.min(60, Math.round(overlayBlur)))
    : 24;

  // 各材质在 panelAlpha 基准上的固定偏移：无材质更实、液态玻璃更透。
  const tint = (delta: number) => Math.min(1, Math.max(0, panelAlpha + delta));

  if (mat === "none") {
    // 无材质：不做模糊，底色即面板不透明度本身（不再额外 +0.15 加实）。
    // 三档统一跟随 --mat-alpha，避免用户切材质时看到透明度突变。
    root.style.setProperty("--mat-backdrop", "none");
    // 顶栏用独立令牌：只模糊、不带 saturate —— saturate 会把纯色底也「加饱和」
    // 出蓝偏（背后只是主题底色时，saturate(1.9) 让 B/R 从 2.1 变 3.0，顶栏
    // 看着比终端蓝）。2026-12-20 用户裁定「顶部菜单不能偏向蓝色」。
    root.style.setProperty("--titlebar-backdrop", "none");
    root.style.setProperty("--mat-tint", hexToRgba(bg, tint(0)));
  } else if (mat === "liquid") {
    // 液态玻璃：真模糊（质感靠高光与厚度撑起）。
    //
    // 刻意不加 brightness()：它会把「背后透出的内容」整体提亮，视觉上与
    // 「玻璃更亮」无法区分，实测让面板亮度从 10 涨到 37（3.6×）——那主要是
    // 背景内容被提亮，而不是玻璃质感。亮度交由边缘光路（--mat-hi）表达。
    // 同样刻意不加 saturate：它会把中性纯色底染蓝（见下方 --mat-backdrop 处注释）。
    //
    // 底色走**独立公式**，语义是「比基准更通透的玻璃」：
    // 基准偏移 -0.07（玻璃比实心面板透），再额外 -0.02（液态玻璃比毛玻璃更透），
    // 合计 -0.09。两个数分开写而不是合并成 -0.09，是为了让「哪一部分属于玻璃
    // 的共性、哪一部分属于液态玻璃的特性」在代码里可读、可单独调整。
    //
    // 地板已移除（2026-12-06）：原 0.65 地板会让「面板不透明度拖到 0」无效，
    // 与新增的独立滑杆语义直接冲突。
    const LIQUID_TINT_BASE = -0.07;
    const LIQUID_TINT_EXTRA = -0.02;
    const liquidTint = Math.min(1, Math.max(0, panelAlpha + LIQUID_TINT_BASE + LIQUID_TINT_EXTRA));
    // 底色**不是**背景色的半透明复制，而是朝白抬高一档的独立颜色 —— 见
    // liftToward 的实测数据：用背景色会让面板在终端空白区完全隐形（差 0.2/255），
    // 「色透上来、亮不透上来」说的是**背景内容**不要被提亮，不是材料本身
    // 不能比背景亮。材料必须有亮度差才成其为材料。
    //
    // 0.06 → 0.02（2026-12-20 用户裁定）：深底色下 6% 的线性抬升经 gamma 放大
    // 后是 1.4~1.5× 的合成亮度，面板比终端明显浅；0.02 只保留极轻的亮度差
    // （现默认 #111213 → #161718；旧默认 #0b1017 → #0e141c），材料感主要交给切边与投影。
    const LIQUID_LIFT = 0.02;
    // ⚠ liftToward 返回的是 `rgb(r, g, b)`（无 alpha），不能塞进 hexToRgba ——
    // 后者按 #rrggbb 解析，收到 rgb(...) 会算出 rgba(NaN, ...) 这种非法颜色，
    // 浏览器直接丢弃整条声明，结果玻璃底色变成全透明（表现为「没有材料、只有模糊」）。
    // 这里直接拼 rgba()，alpha 用算好的 liquidTint。
    root.style.setProperty(
      "--mat-tint",
      liftToward(bg, LIQUID_LIFT, theme.base === "light" ? "light" : "dark")
        .replace(/^rgb\((.+)\)$/, `rgba($1, ${liquidTint})`),
    );
    // 模糊半径取「模糊程度」滑杆（与毛玻璃共用）。
    // ⚠ 不带 saturate（2026-12-20 用户裁定「文件/设置等面板偏蓝，去掉」）：
    // saturate 会把纯色底也「加饱和」出蓝偏 —— 旧默认主题底 #0b1017 的 B/R 是 2.09，
    // saturate(1.9) 把面板合成色的 B/R 推到 2.93（设置弹窗 2.86），蓝得明显。
    // 之前 saturate 用于让背后 ANSI 彩色文字更鲜，代价是中性底色被染蓝，不值。
    root.style.setProperty("--mat-backdrop", `blur(${px}px)`);
    root.style.setProperty("--titlebar-backdrop", `blur(${px}px)`);
  } else {
    // 毛玻璃：底色取面板不透明度基准，模糊负责消除鬼影：
    // 实测 blur=0 时面板内残留 8.6 的高频方差（背后终端文字锐利透出），
    // blur=24 时降到 1.9（消除约 78%），这是旧「背景虚化」从未提供的能力。
    // 同样不带 saturate：理由见 liquid 分支同处注释。
    root.style.setProperty("--mat-backdrop", `blur(${px}px)`);
    root.style.setProperty("--titlebar-backdrop", `blur(${px}px)`);
    root.style.setProperty("--mat-tint", hexToRgba(bg, tint(0)));
  }
  // 边缘光路强度基准。**已无消费者**：styles.css 里面板与终端玻璃都改为
  // 「平玻璃板」，不再画 inset 光路（那会在边缘造出 7px 渐变带，读成弧面屏）。
  // 令牌与下发保留，是为了不动既有调用结构；恒置 0 表达「当前无边缘发光」。
  // 若将来要恢复光路，需先在 styles.css 重新写入消费点，再改这里的值。
  root.style.setProperty("--mat-hi", "0");
  // 边框 = 玻璃**切边**，不是发光线。取前景色 5%（原 18%）。
  //
  // ⚠ 18% 时实测边缘亮度 63.3 而面板内部 28.3（2.24×），视觉上就是一条
  // 明显白线 —— 用户明确不要。逐档实测（暗色 liquid / opacity 0.55）：
  //   18% → 63.3 (2.24×)   12% → 51.6 (1.82×)
  //    8% → 43.3 (1.53×)    5% → 38.4 (1.36×)   0% → 28.3 (1.00×)
  // 取 5%：仍能看出玻璃板的边界（不至于在浅色背景上轮廓消失），
  // 但不再抢眼。轮廓的主要表达交给 --mat-shadow 的双层投影。
  //
  // 三档材质统一取 5%：既然都不画边缘光路，切边强度就没有分档的理由。
  root.style.setProperty("--mat-rim", colorMixAlpha(fg, 0.05));
  // 外阴影 = **双层**：近影（接触阴影）+ 远影（浮起高度）。
  //
  // ⚠ 旧实现是单层大投影 `0 14px 42px`，观感上「看不出浮起来」。根因不是 alpha
  // 不够，而是**单层投影缺少接触段**：真实景深由两部分构成 —— 物体与表面接触处
  // 的窄而实的暗环（锚定「它在哪」），加上离开表面后的宽而淡的渐隐（表达「离多远」）。
  // 只有一层 42px 扩散时，紧贴边缘处就已经是稀释后的淡影，没有锚点，读起来是
  // 「一圈灰雾」而不是「一块悬空的板」。加大 alpha 只会让整圈更黑，仍无层次。
  //
  // 实测（WebKitGTK 2.54.3，MiniBrowser 截内层窗口逐像素读亮度剖面；
  // 暗色 liquid / opacity 0.55 / 600×300 设置弹窗）：
  //            左沿落差  底沿落差  接触段梯度/远段梯度
  //   旧单层      3.93      5.65       3.6×
  //   新双层      6.72      8.79       6.3×
  // 「接触段梯度 / 远段梯度」是层离判据：比值越大，越读得出「先陡后缓」两段，
  // 也就越像浮起。3.6× → 6.3× 是本次改动的实际收益。
  //
  // 亮色必须**单独定值**，不能套用暗色系数：白底上黑阴影会发脏。曾试过把亮色
  // 一起减淡（0.10/0.16），实测落差反而下降 —— 是退步，已否决。
  // 亮色要的是「近影更轻、远影更足」：近影 0.16 避免贴边黑线，远影 0.28 撑浮起。
  // 亮色遮罩是**白色提亮层**（styles.css :root[data-base=light] .modal-overlay，
  // rgba(255,255,255,0.28)），语义与暗色压暗相反，故不参与上面那条减淡，保持原值。
  // 实测亮色（同引擎，背景 L=251）：左沿落差 46→49、底沿 59→71，
  // 跨度 10→18 / 23→31，全面优于旧值。
  const light = theme.base === "light";
  const near = light ? "0 2px 6px rgba(0, 0, 0, 0.16)" : "0 2px 6px rgba(0, 0, 0, 0.42)";
  const far = light ? "0 14px 36px rgba(0, 0, 0, 0.28)" : "0 12px 34px rgba(0, 0, 0, 0.56)";
  root.style.setProperty("--mat-shadow", `${near}, ${far}`);
}

/** 把 #rrggbb 转成带 alpha 的 color-mix 表达，用于跟随主题前景色的半透明边框 */
function colorMixAlpha(hex: string, alpha: number): string {
  return `color-mix(in srgb, ${hex} ${Math.round(alpha * 100)}%, transparent)`;
}

export function hexToRgba(hex: string, alpha: number): string {
  const m = hex.replace("#", "");
  const r = parseInt(m.slice(0, 2), 16);
  const g = parseInt(m.slice(2, 4), 16);
  const b = parseInt(m.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

/**
 * 把主题底色朝白色抬起一档，作为覆盖层材质的 tint 色。
 *
 * 为什么必须要抬：覆盖层直接用「背景色 + alpha」时，叠在同色背景上恒等于背景
 * （result = α·bg + (1−α)·blur(bg) = bg），面板在终端空白区**完全隐形**，
 * 只剩一圈边光。实测（Chromium/WebKitGTK，终端空白区）：
 *     背景 L=19.9
 *     同色 tint    → 面板内部 L=20.1   差值 +0.2   不可见
 *     抬亮 5%      → L=29.0            差值 +9.1   清晰
 *     抬亮 6%      → L=30.1            差值 +10.2  清晰
 *     抬亮 9%      → L=35.0            差值 +15.2  偏灰、发闷
 * 5–6% 是「看得见但不发灰」的窗口，取 6%。
 *
 * 亮色主题反向朝黑抬：白底上再提亮只会撞上 255 溢出，需要压暗才显出材料。
 *
 * @param hex   主题背景色
 * @param lift  抬升比例 0–1（暗色朝白 / 亮色朝黑）
 */
function liftToward(hex: string, lift: number, base: "dark" | "light"): string {
  const m = hex.replace("#", "");
  const ch = [0, 2, 4].map((i) => parseInt(m.slice(i, i + 2), 16));
  const target = base === "light" ? 0 : 255;
  return `rgb(${ch.map((v) => Math.round(v + (target - v) * lift)).join(", ")})`;
}
