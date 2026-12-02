/**
 * 壁纸轮播：目录内的图片循环播放，作为整窗背景。
 *
 * 层结构（由下到上）：
 *   #wallpaper        两张 <img> 交叉淡入，实现无闪烁切换
 *   #wallpaper-dim    压暗层，保证终端文字可读
 *   #app              （上层）终端与 UI
 *
 * 为什么用 base64 而不是 asset 协议：
 *   实测 asset:// 的自定义协议在本环境里加载 `~/.config/...` 下的文件会被拒
 *   （表现为 img 无 onerror 也无画面，极难排查）。而 read_file_base64 是本项目
 *   已有的 IPC 通道，走的是普通 command 调用，不涉及协议作用域与 CSP，
 *   稳定得多。代价是多一次 base64 编码（约 +33% 传输量），但壁纸是一次性加载，
 *   且解码后的位图才是内存大头，这点开销可接受。
 *
 * 只驻留「当前 + 下一张」：
 *   原图解码后单张可达 46~129MB，全量驻留会吃掉数百 MB。
 *   这里用容量 3 的 LRU 缓存 data URL，并保证切换时只保留必要的两张。
 */

import { api } from "./ipc";

let layer: HTMLElement | null = null;
let imgA: HTMLImageElement | null = null;
let imgB: HTMLImageElement | null = null;
let dimLayer: HTMLElement | null = null;
/** 玻璃层：#app 的绝对定位子元素，承担液态玻璃材质（与面板同类型） */
let glassLayer: HTMLElement | null = null;

/** 图片文件路径（按文件名排序） */
let paths: string[] = [];
let cursor = 0;
/** 当前显示的是 A 还是 B */
let showA = true;
let timer: number | null = null;
/** 当前生效的配置签名，用于判断是否需要真正重建 */
let activeSignature = "";
/** 每次重建递增，用于丢弃过期的异步结果 */
let generation = 0;

/** data URL 缓存（容量 3），避免同一张图反复读盘+编码 */
const MAX_CACHE = 3;
const cache = new Map<string, string>();

/** 加载并缓存一张图的 data URL */
async function loadImage(path: string): Promise<string> {
  const hit = cache.get(path);
  if (hit) {
    // LRU：命中后移到末尾
    cache.delete(path);
    cache.set(path, hit);
    return hit;
  }
  let b64: string;
  try {
    b64 = await api.readFileBase64(path, 64 * 1024 * 1024);
  } catch (e) {
    // 单张读取失败只影响这张图，不该中断整轮轮播
    console.warn("[wallpaper] 读取失败", path, e);
    throw e;
  }
  const ext = path.toLowerCase().split(".").pop() ?? "";
  const mime =
    ext === "png" ? "image/png"
    : ext === "webp" ? "image/webp"
    : ext === "gif" ? "image/gif"
    : ext === "avif" ? "image/avif"
    : ext === "bmp" ? "image/bmp"
    : "image/jpeg";
  const url = `data:${mime};base64,${b64}`;
  cache.set(path, url);
  // 超容量时淘汰最旧的
  while (cache.size > MAX_CACHE) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  return url;
}

/** 构建（或复用）DOM 结构。只在首次调用时创建。 */
function ensureDom(): void {
  if (layer) return;

  layer = document.createElement("div");
  layer.id = "wallpaper";
  layer.setAttribute("aria-hidden", "true");

  imgA = document.createElement("img");
  imgB = document.createElement("img");
  for (const img of [imgA, imgB]) {
    img.className = "wallpaper-img";
    img.alt = "";
    img.decoding = "async";
    img.draggable = false;
    layer.appendChild(img);
  }

  dimLayer = document.createElement("div");
  dimLayer.id = "wallpaper-dim";

  // 玻璃层：#app 的绝对定位子元素，位于壁纸之上、所有内容之下。
  //
  // 为什么单独一层，而不是把 backdrop-filter 加在 #content-wrap 上：
  // 面板（#explorer-panel）能生效，它是 position:absolute 且背后是自己兄弟
  // #content；而 #content-wrap 是 flex 布局里的 position:relative 元素，
  // 在 WebKitGTK 上对它施加 backdrop-filter 时采样不到父级链上的壁纸
  // （实测表现就是「完全通透、看不出模糊」）。
  // 用一个与面板同类型（absolute）的独立层，采样关系与面板一致，最可靠。
  glassLayer = document.createElement("div");
  glassLayer.id = "wallpaper-glass";

  // 壁纸作为 #app 的**第一个子节点**插入（而不是兄弟节点）。
  //
  // 为什么必须在 #app 内部：玻璃层的 backdrop-filter 只采样「同一合成上下文内、
  // 且在其背后绘制」的像素。壁纸若放在 #app 之外作兄弟节点，即使解除
  // isolation，仍会被 #app 的 overflow/层叠边界挡在采样范围外 ——
  // 表现就是「终端高透、没有玻璃」。放进 #app 内部后，壁纸与 #content-wrap
  // 同属一个合成上下文，采样链是干净的，这也是「终端 = 一块铺在壁纸上的玻璃」
  // 这一语义在 DOM 上的直接对应。
  const app = document.getElementById("app");
  if (app) {
    // 顺序（从下到上）：壁纸 → 压暗 → 玻璃 → 内容
    app.insertBefore(dimLayer, app.firstChild);
    app.insertBefore(layer, dimLayer);
    app.insertBefore(glassLayer, app.children[2] ?? null);
    // 标记「壁纸已启用」：CSS 靠这个属性切换到玻璃模式。
    // ⚠ 不能用 #wallpaper.enabled ~ #app 兄弟选择器 —— 壁纸现在是 #app 的子节点，
    // 兄弟关系已不存在，那样的规则会静默失效（踩过）。
    app.dataset.wallpaper = "1";
  } else {
    document.body.appendChild(layer);
    document.body.appendChild(dimLayer);
    document.body.appendChild(glassLayer);
  }
  imgA.classList.add("active");
}

/** 显示第 index 张（带交叉淡入）；gen 用于丢弃过期结果 */
async function showAt(index: number, gen: number, fade: boolean): Promise<void> {
  if (!imgA || !imgB || paths.length === 0) return;
  const path = paths[index];
  let url: string;
  try {
    url = await loadImage(path);
  } catch {
    return; // 单张读失败就跳过，不影响其它图
  }
  if (gen !== generation) return; // 配置已变，丢弃

  if (!fade) {
    // 首帧直接给 A，避免启动时闪一下
    imgA.src = url;
    imgA.classList.add("active");
    imgB.classList.remove("active");
    showA = true;
  } else {
    const incoming = showA ? imgB : imgA;
    const outgoing = showA ? imgA : imgB;
    incoming.src = url;
    incoming.classList.add("active");
    outgoing.classList.remove("active");
    showA = !showA;
  }
  cursor = index;

  // 后台预取下一张（不 await，失败无所谓）
  if (paths.length > 1) {
    const nextPath = paths[(index + 1) % paths.length];
    if (!cache.has(nextPath)) void loadImage(nextPath).catch(() => {});
  }
}

function stopTimer(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
}

function startTimer(intervalSec: number): void {
  stopTimer();
  if (paths.length <= 1) return; // 单张无需轮播
  // 5 秒 ~ 2 小时：上限按需求放到 7200 秒，不设更短的天花板
  const ms = Math.max(5, Math.min(7200, intervalSec)) * 1000;
  const gen = generation;
  timer = window.setInterval(() => {
    if (gen !== generation) return;
    void showAt((cursor + 1) % paths.length, gen, true);
  }, ms);
}

/** 清空壁纸层（目录为空/无效时） */
function teardown(): void {
  stopTimer();
  generation++;
  paths = [];
  cursor = 0;
  if (imgA) {
    imgA.removeAttribute("src");
    imgA.classList.remove("active");
  }
  if (imgB) {
    imgB.removeAttribute("src");
    imgB.classList.remove("active");
  }
  if (layer) layer.classList.remove("enabled");
  if (dimLayer) dimLayer.classList.remove("enabled");
}

/**
 * 应用壁纸设置。幂等：配置未变时直接返回，不重载图片。
 *
 * 签名只含「会影响加载」的字段（目录 + 间隔）。压暗与顶栏透明度是纯 CSS，
 * 每次调用都同步应用，不触发图片重载。
 */
export async function applyWallpaper(opts: {
  dir: string;
  interval: number;
  dim: number;
  titlebarAlpha: number;
  glassAlpha: number;
  glassBlur: number;
}): Promise<void> {
  applyDim(opts.dim);
  applyTitlebarAlpha(opts.titlebarAlpha);
  applyGlassAlpha(opts.glassAlpha);
  applyGlassBlur(opts.glassBlur);

  const signature = `${opts.dir}|${opts.interval}`;
  if (signature === activeSignature) return;
  activeSignature = signature;

  teardown();
  const gen = generation;

  const dir = opts.dir.trim();
  if (!dir) {
    document.title = "LiquidIO [wp:off]";
    return; // 关闭壁纸
  }

  let files: string[] = [];
  try {
    files = await api.wallpaperList(dir);
  } catch (e) {
    files = [];
    document.title = "LiquidIO [wp:listErr]";
    console.warn("[wallpaper] 列目录失败", e);
  }
  if (gen !== generation) return;
  if (files.length === 0) {
    document.title = "LiquidIO [wp:empty]";
    return; // 目录空/无效 → 静默退回纯色底
  }

  ensureDom();
  paths = files;

  if (layer) layer.classList.add("enabled");
  if (dimLayer && opts.dim > 0) dimLayer.classList.add("enabled");

  await showAt(0, gen, false);
  startTimer(opts.interval);

  // ---------- 一次性启动自检 ----------
  // 启用日志：壁纸失败时表现为「静默无图」，很难排查，故保留一条汇总。
  // 同时把状态挂到 window 与 <html data-wp-status>，便于外部工具读取
  // （本机 X 环境无合成器、无法截图时，这是唯一能看到真实状态的通道）。
  const st = {
    count: paths.length,
    imgLoaded: !!imgA?.complete && (imgA?.naturalWidth ?? 0) > 0,
    naturalW: imgA?.naturalWidth ?? 0,
    naturalH: imgA?.naturalHeight ?? 0,
  };
  (window as unknown as { __lioWallpaperStatus?: unknown }).__lioWallpaperStatus = st;
  document.documentElement.setAttribute(
    "data-wp-status",
    `n${st.count};loaded${st.imgLoaded ? 1 : 0};${st.naturalW}x${st.naturalH}`,
  );
  console.info("[wallpaper] 已启用", paths.length, "张，首图", `${st.naturalW}x${st.naturalH}`);
}

/** 压暗强度：只写 CSS 变量，不擅自启用暗层（由 applyWallpaper 在有图时决定） */
export function applyDim(dim: number): void {
  const v = Number.isFinite(dim) ? Math.max(0, Math.min(1, dim)) : 0;
  document.documentElement.style.setProperty("--wallpaper-dim-amount", String(v));
}

/** 顶栏不透明度：导航层应比内容层更透 */
export function applyTitlebarAlpha(alpha: number): void {
  const v = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0.05;
  document.documentElement.style.setProperty("--titlebar-alpha", String(v));
}

/** 终端玻璃的底色不透明度（0~1，0 = 彻底透明、只剩模糊） */
export function applyGlassAlpha(alpha: number): void {
  const v = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0.55;
  document.documentElement.style.setProperty("--glass-alpha", String(v));
}

/** 终端玻璃的模糊半径（0~120px）。只作用于终端，不影响面板/菜单/弹窗 */
export function applyGlassBlur(px: number): void {
  const v = Number.isFinite(px) ? Math.max(0, Math.min(120, Math.round(px))) : 25;
  document.documentElement.style.setProperty("--glass-blur", `${v}px`);
}

/** 窗口隐藏时停表省电 */
export function pauseWallpaper(): void {
  stopTimer();
}

/** 窗口重新可见时恢复 */
export function resumeWallpaper(intervalSec: number): void {
  if (timer === null) startTimer(intervalSec);
}