/** 设置存取 + 应用（字体/主题/透明度）到 UI 与所有终端 */

import { api } from "./ipc";
import { applyThemeToUI, frostNoiseUrl, resolveTheme } from "./themes";
import { applyWallpaper } from "./wallpaper";
import { startSysStats } from "./sysstats";
import type { Settings, ThemeDef } from "./types";

let current: Settings | null = null;
const listeners = new Set<(s: Settings) => void>();

export async function loadSettings(): Promise<Settings> {
  current = await api.settingsGet();
  applySettings();
  return current;
}

export function getSettings(): Settings {
  if (!current) throw new Error("settings not loaded");
  return current;
}

export async function updateSettings(patch: Partial<Settings>): Promise<void> {
  current = { ...getSettings(), ...patch };
  await api.settingsSet(current);
  applySettings();
}

export function onSettingsChange(fn: (s: Settings) => void): void {
  listeners.add(fn);
}

export function activeTheme(): ThemeDef {
  const s = getSettings();
  return resolveTheme(s.theme, s.customThemes);
}

/** 组合完整字体栈：主字体 + CJK 回退 */
export function fontStack(): string {
  const s = getSettings();
  return `${s.fontFamily}, ${s.cjkFontFamily}, monospace`;
}

function applySettings() {
  const s = getSettings();
  const root = document.documentElement;
  applyThemeToUI(
    activeTheme(),
    s.opacity,
    s.overlayMaterial,
    s.overlayBlur,
    s.overlayAlpha ?? 0.28,
    s.titlebarColor,
  );
  root.style.setProperty("--ui-font", fontStack());
  // 圆角级别（CSS 按 data-radius 提供各级 --radius 变量）
  root.dataset.radius = s.cornerRadius;
  // 分屏分割线样式（CSS 按 data-divider 切换；faint/transparent 档只改可见底色，
  // 命中区与拖拽光标保持不变）。默认档为 faint（用户裁定 2026-12-22）。
  root.dataset.divider =
    s.dividerStyle === "default" || s.dividerStyle === "transparent" ? s.dividerStyle : "faint";
  // 标签栏平分宽度
  root.dataset.tabFill = s.tabBarFill ? "1" : "0";
  // 标签页字体/字号：字体空则同主字体；字号不填（0）固定默认 12，不跟随终端字号
  const tabFont = s.tabFontFamily.trim() ? `${s.tabFontFamily}, ${fontStack()}` : fontStack();
  const tabSize = s.tabFontSize > 0 ? s.tabFontSize : 12;
  root.style.setProperty("--tab-font", tabFont);
  root.style.setProperty("--tab-font-size", `${tabSize}px`);
  // 终端滚动条显隐（CSS 按 data-scrollbar 开关 .xterm-viewport 的滚动条）
  root.dataset.scrollbar = s.showScrollbar ? "1" : "0";
  // 顶栏系统占用：开关变化时重启轮询（内部先停旧的，不会叠定时器）。
  // 缺字段按 true —— 与后端 default_true 一致，老配置升级后默认显示。
  startSysStats(s.showSysStats ?? true);
  // 文件面板列表字号：跟随终端字号自动取「小一号」，钳制在 [11, 19]，不提供独立选项
  const exSize = Math.min(19, Math.max(11, s.fontSize - 1));
  root.style.setProperty("--ex-font-size", `${exSize}px`);
  // 磨砂质感：独立于毛玻璃的表面颗粒层（同色系噪点，随主题背景取色）。
  // 程度 0–100 → 贴图 alpha 0–45（上限 ≈18% 透明度）
  const frosted = s.frosted && s.frostStrength > 0;
  root.dataset.frost = frosted ? "1" : "0";
  if (frosted) {
    const bg = activeTheme().colors.background ?? "#10151c";
    // 贴图恒不透明，强度由 --frost-alpha 表达（0–100 → 0–0.45 ≈ 原 alpha 0–115/255）。
    // ⚠ 不要把强度再烧回贴图：那会让缓存 key 随滑杆每格变化、每格重编码，
    //   P37 实测每格 45.8ms（掉 2.7 帧），是设置面板卡顿的元凶。
    const alpha = Math.round(Math.min(100, Math.max(0, s.frostStrength)) * 0.45);
    root.style.setProperty("--frost-noise", frostNoiseUrl(bg));
    root.style.setProperty("--frost-alpha", String(alpha / 255));
  }
  for (const fn of listeners) fn(s);
  // 壁纸：目录/间隔变化才重载图片，压暗与顶栏透明度是纯 CSS 每次同步。
  // 放在 listeners 之后 —— 它内部是异步的（要等 IPC 列目录），不阻塞其它设置生效。
  void applyWallpaper({
    source: s.wallpaperSource ?? "off",
    comboImage: s.wallpaperComboImage ?? true,
    dirs: s.wallpaperDirs ?? [],
    interval: s.wallpaperInterval ?? 10,
    dim: s.wallpaperDim ?? 0.35,
    titlebarAlpha: s.titlebarAlpha ?? 1.0,
    glassAlpha: s.glassAlpha ?? 0.5,
    glassBlur: s.glassBlur ?? 25,
    html: s.wallpaperHtml ?? "",
  });
}

/** 计算当前 MCR 值。
 *  关闭 → 1.0；亮色 → 1.1；暗色高透明(<0.4) → 1.1；暗色中透明 → round(max×0.975, 2)；暗色高不透明 → max。
 *  max 非法时回退 1.6。 */
export function computeMcr(s: Settings, themeBase: "dark" | "light"): number {
  if (!s.mcrEnabled) return 1.0;
  if (themeBase !== "dark") return 1.1;
  const max = (s.mcrMax >= 1.1 && s.mcrMax <= 2.0) ? s.mcrMax : 1.6;
  if (s.opacity < 0.4) return 1.1;
  if (s.opacity < 0.85) return Math.round(max * 0.975 * 100) / 100;
  return max;
}

/** 终端最大回滚行数：范围 5000–100000，缺失/非法回退默认 12345 */
export function sanitizeScrollback(v: number | undefined | null): number {
  return v !== undefined && v !== null && v >= 5000 && v <= 100000 ? Math.round(v) : 12345;
}
