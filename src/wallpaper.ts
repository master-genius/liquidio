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
  const b64 = await api.readFileBase64(path, 64 * 1024 * 1024);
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
    // 壁纸 + 压暗层插到最前，内容自然叠在其上
    app.insertBefore(dimLayer, app.firstChild);
    app.insertBefore(layer, dimLayer);
    // 标记「壁纸已启用」：CSS 靠这个属性切换到玻璃模式。
    // ⚠ 不能用 #wallpaper.enabled ~ #app 兄弟选择器 —— 壁纸现在是 #app 的子节点，
    // 兄弟关系已不存在，那样的规则会静默失效（踩过）。
    app.dataset.wallpaper = "1";
  } else {
    document.body.appendChild(layer);
    document.body.appendChild(dimLayer);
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
  const ms = Math.max(5, Math.min(600, intervalSec)) * 1000;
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
}): Promise<void> {
  applyDim(opts.dim);
  applyTitlebarAlpha(opts.titlebarAlpha);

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

  // 启动自检：壁纸是本轮新增能力，失败时表现为「静默无图」很难排查。
  // 把关键状态写进 window.__lioWallpaperStatus，供外部读取
  // （无窗口管理器的环境下无法截图，这是唯一能验证真实状态的通道）。
  const st = {
    count: paths.length,
    names: paths.map((p) => p.split("/").pop()),
    interval: opts.interval,
    dim: opts.dim,
    imgSrc: (imgA?.src ?? "").slice(0, 40),
    imgLoaded: !!imgA?.complete && (imgA?.naturalWidth ?? 0) > 0,
    naturalW: imgA?.naturalWidth ?? 0,
    naturalH: imgA?.naturalHeight ?? 0,
    layerEnabled: !!layer?.classList.contains("enabled"),
  };
  (window as unknown as { __lioWallpaperStatus?: unknown }).__lioWallpaperStatus = st;
  console.info("[wallpaper] 状态", st);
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

/** 窗口隐藏时停表省电 */
export function pauseWallpaper(): void {
  stopTimer();
}

/** 窗口重新可见时恢复 */
export function resumeWallpaper(intervalSec: number): void {
  if (timer === null) startTimer(intervalSec);
}