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
import type { WallpaperSource } from "./types";

let layer: HTMLElement | null = null;
let imgA: HTMLImageElement | null = null;
let imgB: HTMLImageElement | null = null;
let dimLayer: HTMLElement | null = null;
/** 玻璃层：#app 的绝对定位子元素，承担液态玻璃材质（与面板同类型） */
let glassLayer: HTMLElement | null = null;
/** HTML 壁纸层：自带脚本与 WebGL 的动态背景，走 wallpaper:// 协议 */
let htmlFrame: HTMLIFrameElement | null = null;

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

/** SVG 比例安全性缓存：path → 根标签是否带 viewBox（或 width+height） */
const svgHeadCache = new Map<string, boolean>();

/**
 * 扫描 SVG 根标签，判断是否有可靠固有宽高比。
 *
 * 复用 loadImage 已读到的 base64，**不额外发 IPC**：只解开头一小段。
 * 属性顺序无关，故三个特征各自独立匹配即可 —— 不能假设 viewBox 写在最前。
 */
function scanSvgRatio(b64: string): boolean {
  // 4KB 原始字节 ≈ 5462 字符 base64；根标签必在其中
  const head = b64.slice(0, 6000);
  let text: string;
  try {
    text = atob(head);
  } catch {
    return true; // base64 截断解不开：按安全处理，不主动降级
  }
  const tag = text.slice(0, text.indexOf(">") + 1);
  if (!tag) return true;
  const hasViewBox = /viewBox\s*=\s*["'][^"']+["']/i.test(tag);
  const hasW = /\bwidth\s*=\s*["']\s*[\d.]+/.test(tag);
  const hasH = /\bheight\s*=\s*["']\s*[\d.]+/.test(tag);
  // viewBox 单独存在即可等比；只有同时给出 width+height 才有可靠比例
  return hasViewBox || (hasW && hasH);
}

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
  // SVG 走矢量解码：作为 <img> 加载时脚本不执行（SMIL 动画仍会播放），
  // 且解码内存远低于同尺寸位图。必须显式给 image/svg+xml ——
  // 落到 jpeg 兜底会静默变成破图。
  const mime =
    ext === "svg" ? "image/svg+xml"
    : ext === "png" ? "image/png"
    : ext === "webp" ? "image/webp"
    : ext === "gif" ? "image/gif"
    : ext === "avif" ? "image/avif"
    : ext === "bmp" ? "image/bmp"
    : "image/jpeg";
  const url = `data:${mime};base64,${b64}`;
  // SVG 顺手记下比例安全性（内容已在手，不额外发 IPC）
  if (ext === "svg") svgHeadCache.set(path, scanSvgRatio(b64));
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
  if (layer) {
    // ⚠ 复用分支也必须把「壁纸已启用」标记补回去。
    //   这个属性由 teardown() 在关闭时移除，若只在创建路径里设置，
    //   那么「启用 → 关闭 → 再启用」后它会永久缺失：
    //   #app 仍走 background:var(--bg-rgba)、磨砂层不被隐藏、玻璃层拿不到
    //   壁纸模式的定位 —— 表现就是「壁纸图在，但整窗不是玻璃、还盖着磨砂噪点」。
    //   DOM 是复用的，状态标记不能跟着创建路径一起被跳过。
    document.getElementById("app")?.setAttribute("data-wallpaper", "1");
    return;
  }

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

/**
 * 显示第 index 张。gen 用于丢弃过期结果（配置已变时本次加载作废）。
 *
 * first 只影响「用哪层显示」：
 *   true  = 首次显示，固定用 A 层，避免启动瞬间 A/B 各闪一下
 *   false = 轮播切换，走 A/B 双缓冲交替
 *
 * ⚠ 这里没有淡入动画，是刻意的：opacity（以及 will-change）会让图片
 * 成为独立合成层，WebKit 下 glass 层的 backdrop-filter 就采样不到壁纸，
 * 表现为「完全没有模糊」。图片层用 visibility 切换 —— 不创建合成层，
 * 且保留已解码位图。切换是瞬时的，在 10s 级别的轮播里看不出来。
 */
async function showAt(index: number, gen: number, first: boolean): Promise<void> {
  if (!imgA || !imgB || paths.length === 0) return;
  const path = paths[index];
  let url: string;
  try {
    url = await loadImage(path);
  } catch {
    return; // 单张读失败就跳过，不影响其它图
  }
  if (gen !== generation) return; // 配置已变，丢弃

  const incoming = first ? imgA : showA ? imgB : imgA;
  const outgoing = first ? imgB : showA ? imgA : imgB;
  incoming.src = url;

  // SVG 比例护栏：`object-fit: cover` 只对**有固有宽高比**的内容生效。
  // 没有 width/height、也没有 viewBox 的 SVG 固有尺寸会退化成默认的
  // 300x150（或跟随填充），此时 cover 等价于直接拉伸 → 画面比例失真。
  // 这类文件改为 contain（等比放进窗口，宁可留边也不变形）。
  // 位图天然有固有尺寸，不受影响；有 viewBox 的 SVG 也走 cover。
  incoming.style.objectFit = isRatioSafeSvg(path) ? "cover" : "contain";

  // showA 必须**同步**翻转：它决定下一次 showAt 用哪个层。
  // 若放到 decode().then 里翻转，两个重叠的 showAt 会同时选中同一张 incoming。
  const wasFirst = first;
  showA = first ? true : !showA;

  if (wasFirst) {
    // 首帧不做过渡：此时屏幕上什么都还没显示，淡入只会让用户多看 0.9s 空白。
    incoming.classList.add("active");
    outgoing.classList.remove("active", "leaving");
  } else {
    // ⚠ 必须等图片**解码完成**再启动过渡。
    //   incoming.src = url 是异步的：若此刻就启动 animation，动画跑在一块
    //   空白元素上，等解码完真正显示时动画已过半或结束 ⇒ 观感就是瞬切。
    //   lit-mountain.svg 有 1.37MB（base64 后 1.8MB），解码时间足以吃掉整个
    //   0.9s 窗口，这正是「看不出淡入淡出」的原因。
    // 用 decode() 而非 onload：decode() 保证位图已可用、可立即绘制，
    // 不会在过渡第一帧出现空白。decode() 失败（旧引擎不支持）时退回 onload。
    const ready = (async () => {
      try {
        await incoming.decode();
      } catch {
        if (!incoming.complete) {
          await new Promise<void>((res) => {
            const done = () => res();
            incoming.addEventListener("load", done, { once: true });
            incoming.addEventListener("error", done, { once: true });
          });
        }
      }
    })();
    void ready.then(() => {
      // 解码期间配置可能已经变了（用户改了设置），此时丢弃这次过渡
      if (gen !== generation) return;
      startFade(incoming, outgoing);
    });
  }

  cursor = index;

  // 后台预取下一张（不 await，失败无所谓）
  if (paths.length > 1) {
    const nextPath = paths[(index + 1) % paths.length];
    if (!cache.has(nextPath)) void loadImage(nextPath).catch(() => {});
  }
}

/**
 * 交叉淡入淡出（0.9s）。
 *
 * ⚠ 过渡是**临时**的，结束必须清理干净：
 *   静止期只要还留着 opacity < 1 的元素，它就会被当成合成层，
 *   终端玻璃的 backdrop-filter 随之失效（0.1.1 踩过的坑）。
 *   所以 #wallpaper 上的 .fading 类与 outgoing 的 .leaving 类都要摘掉，
 *   让最终状态回到「一张 opacity:1 + 一张 visibility:hidden」。
 *
 * 用 transitionend + 定时器双保险：transitionend 在标签页隐藏、
 * 元素被隐藏等情况下可能不触发，只靠它会导致 .fading 永久残留。
 */
const FADE_MS = 900;
let fadeCleanup: number | null = null;

function startFade(incoming: HTMLImageElement, outgoing: HTMLImageElement): void {
  if (!layer) {
    incoming.classList.add("active");
    outgoing.classList.remove("active", "leaving");
    return;
  }
  // 先把两张图恢复到干净静止态（只留 incoming 的 active），
  // 再开始新的过渡。否则连续快速切换时残留的 leaving/active 会互相叠加，
  // 最终两张都失去 active ⇒ 整屏变黑（纯逻辑推演已复现）。
  if (fadeCleanup !== null) {
    window.clearTimeout(fadeCleanup);
    fadeCleanup = null;
  }
  layer.classList.remove("fading");
  for (const img of [imgA, imgB]) {
    if (!img) continue;
    img.classList.remove("leaving");
    // ⚠ 只摘「既不是 incoming 也不是 outgoing」那一层的 active。
    //   曾在实机上把 outgoing 的 active 也摘掉，后果：
    //   outgoing 随后只带着 .leaving，而 .active 才是启动时的可见依据，
    //   淡出动画虽然还在跑，但旧图已经不可见 ⇒ 观感变成
    //   「新图淡入 + 旧图瞬间消失」，完全看不出交叉淡入淡出（实测复现）。
    if (img !== incoming && img !== outgoing) img.classList.remove("active");
  }

  // ⚠ 强制一次样式重算，否则上面的 remove 与下面的 add 在**同一个任务**里
  //   会被合并成一次样式更新，浏览器认为 animation 声明从未变化 ⇒ 不重播。
  //   表现：第二次及以后的切换没有淡入（第一帧有、后面都像瞬切）。
  //   读一次 offsetWidth 是标准做法，开销可忽略。
  void layer.offsetWidth;

  layer.classList.add("fading");
  outgoing.classList.add("leaving");
  incoming.classList.add("active");

  const done = () => finishFade(incoming);
  // CSS 用的是 animation（@keyframes 两端写死，不依赖前值），
  // 所以监听 animationend 而不是 transitionend。
  outgoing.addEventListener("animationend", done, { once: true });
  // 双保险：即使事件没来也强制收尾（元素被隐藏时事件可能不触发）
  fadeCleanup = window.setTimeout(done, FADE_MS + 120);
}

/**
 * 结束过渡：摘掉 .fading/.leaving，回到无 opacity<1 的静止态。
 *
 * keep 用来排除「本轮即将显示的那张」：连续快速切换时，上一轮的 leaving
 * 可能恰好是本轮的 incoming，无差别清理会把新图一起隐藏掉（花屏）。
 */
function finishFade(keep?: HTMLImageElement | null): void {
  if (fadeCleanup !== null) {
    window.clearTimeout(fadeCleanup);
    fadeCleanup = null;
  }
  // ⚠ 顺序要紧：先摘 leaving/active（让旧图 visibility:hidden），
  //   再摘 .fading。反过来的话，.fading 一移除旧图就恢复 opacity:1，
  //   而它此刻还 visible ⇒ 会闪一帧旧画面。
  //
  // 遍历时不跳过 keep 的 leaving——keep 只保护「不能失去 active」，
  // 但它的 leaving 标记必须清掉，否则下一次它会被当成 outgoing 再叠一层。
  for (const img of [imgA, imgB]) {
    if (!img) continue;
    if (img.classList.contains("leaving")) {
      img.classList.remove("leaving");
      // 只有非 keep 才摘 active：keep 是即将显示的那张，摘了就全黑
      if (img !== keep) img.classList.remove("active");
    }
  }
  if (layer) layer.classList.remove("fading");
}

/** 扩展名是否为 svg（大小写无关） */
function isSvg(path: string): boolean {
  return path.toLowerCase().endsWith(".svg");
}

/**
 * 判断 SVG 能否安全地套用 object-fit: cover（即是否有可靠的固有宽高比）。
 *
 * 判据：文件内容的根 `<svg>` 标签上是否存在 `viewBox`，
 * 或者同时存在 width 与 height。
 *
 * 为什么在**加载时**读内容判断，而不是只信扩展名：
 * 用户自选目录里的 SVG 不受我们控制，缺 viewBox 是极常见的（尤其是
 * 从设计工具「导出为 SVG」时关掉了响应式选项）。这种文件套 cover 会
 * 被拉伸变形，正好违反「比例不能失调」的要求。
 *
 * 代价：每次加载多一次字符串首部扫描。只看前 4KB —— 根标签一定在开头，
 * 而 viewBox 的声明位置与属性顺序无关，4KB 足够覆盖。
 * 非 SVG 直接返回 true（位图有固有尺寸，无需读内容）。
 */
function isRatioSafeSvg(path: string): boolean {
  if (!isSvg(path)) return true;
  const head = svgHeadCache.get(path);
  if (head === undefined) return true; // 尚未读到内容：按安全处理，避免突然留边
  return head;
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
    void showAt((cursor + 1) % paths.length, gen, false);
  }, ms);
}

/**
 * 加载 HTML 壁纸。
 *
 * 为什么用 wallpaper:// 而不是 file://：
 *   页面用 ES module + importmap 引 three.js，WebKitGTK 把 file:// 下的模块脚本
 *   按跨域拒载（P43 实测："Cross-origin script load denied by CORS policy"）。
 *   自定义协议是同源资源，模块与 importmap 均正常（后端已注册，作用域限 wallpapers/）。
 *
 * 只取列表第一张：HTML 是完整渲染上下文（WebGL/着色器），
 * 反复重建 iframe 的代价远高于换一张图，故本档不参与轮播。
 */
function showHtml(paths: string[], picked: string): void {
  // 按文件名匹配（配置里存的是文件名，不是全路径 —— 换机/换配置域仍有效）。
  // 找不到就退回首个：用户删了那个页面时不该整档黑屏。
  const hit = picked
    ? paths.find((p) => (p.split("/").pop() ?? "") === picked)
    : undefined;
  const target = hit ?? paths[0];
  if (!target) return;
  // 绝对路径 → 相对 wallpapers/ 的路径（后端协议以 wallpapers/ 为根）
  const marker = "/wallpapers/";
  const idx = target.lastIndexOf(marker);
  const rel = idx >= 0 ? target.slice(idx + marker.length) : target.split("/").pop() ?? "";
  const url = "wallpaper://localhost/" + rel.split("/").map(encodeURIComponent).join("/");

  if (!htmlFrame) {
    htmlFrame = document.createElement("iframe");
    htmlFrame.id = "wallpaper-html";
    htmlFrame.setAttribute("aria-hidden", "true");
    // 不加 sandbox：内置页面都是自己的代码，且 sandbox 会连带禁掉脚本与同源，
    // 那样 three.js 直接跑不起来。
    const app = document.getElementById("app");
    if (app) app.insertBefore(htmlFrame, app.firstChild);
    else document.body.appendChild(htmlFrame);
  }
  if (htmlFrame.src !== url) htmlFrame.src = url;
  htmlFrame.classList.add("enabled");
}

/** 卸载 HTML 壁纸：移除 src 让页面销毁，释放 WebGL 上下文与 rAF 循环 */
function teardownHtml(): void {
  if (!htmlFrame) return;
  htmlFrame.classList.remove("enabled");
  // 必须先摘 src 再谈复用：留着 src 的隐藏 iframe 仍在跑 rAF 与 WebGL，
  // 那是「切走了但 GPU 还在烧」的典型泄漏。
  //
  // 摘 src 会让页面重建，所以**上游必须保证只在签名真变时才走到这里**。
  // 若把「与加载无关的字段」混进 applyWallpaper 的签名，拖个透明度滑杆
  // 就会让背景闪一下甚至消失 —— 那正是本模块签名注释反复强调的边界。
  htmlFrame.removeAttribute("src");
}

/** 清空壁纸层（目录为空/无效/关闭时） */
function teardown(): void {
  stopTimer();
  teardownHtml(); // HTML 档：摘 src 释放 WebGL 上下文，否则切走后 GPU 仍在跑
  finishFade(); // 关键：清掉 .fading/.leaving，否则静止态残留 opacity<1 会毁掉玻璃模糊
  generation++;
  paths = [];
  cursor = 0;
  // 比例判定表与 data URL 缓存同生共死：换了来源/目录后旧的 path 永不再用，
  // 留着只会让两条 Map 随配置切换不断变长（各自内容不大，但没必要留）。
  svgHeadCache.clear();
  // ⚠ data URL 缓存必须一并清掉：单张解码后 46~129MB，关闭壁纸却留着 base64
  //   字符串等于「关了但内存还占着」。这是「关闭要真省资源」的必要一步。
  cache.clear();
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
  // 玻璃层必须显式摘掉：它没有自己的 .enabled 类（靠 #app[data-wallpaper] 选择器定位），
  // 但 backdrop-filter 的合成开销是真金白银 —— 关闭壁纸后必须让它退场。
  if (glassLayer) glassLayer.classList.remove("enabled");
  // ⚠ 这一行是「关闭后终端设置与磨砂重新生效」的总开关：
  //   · #app[data-wallpaper="1"] 的 background:transparent / isolation:auto
  //   · 磨砂颗粒层 ::before 的 display:none
  //   全靠这个属性。只在 ensureDom() 里设、从不清除，会导致「启用过一次壁纸
  //   就永久透明」，纯色底与磨砂再也回不来。
  document.getElementById("app")?.removeAttribute("data-wallpaper");
}

/**
 * 应用壁纸设置。幂等：配置未变时直接返回，不重载图片。
 *
 * 签名只含「会影响加载」的字段（目录 + 间隔）。压暗与顶栏透明度是纯 CSS，
 * 每次调用都同步应用，不触发图片重载。
 */
export async function applyWallpaper(opts: {
  source: WallpaperSource;
  comboSvg: boolean;
  comboImage: boolean;
  dirs: string[];
  interval: number;
  dim: number;
  titlebarAlpha: number;
  glassAlpha: number;
  glassBlur: number;
  html: string;
}): Promise<void> {
  applyDim(opts.dim);
  applyTitlebarAlpha(opts.titlebarAlpha);
  applyGlassAlpha(opts.glassAlpha);
  applyGlassBlur(opts.glassBlur);

  // 归一：去空白/空串、去重、最多 5 个（与后端同规则，避免两侧判据漂移）
  const dirs: string[] = [];
  for (const d of opts.dirs ?? []) {
    const t = (d ?? "").trim();
    if (!t || dirs.includes(t)) continue;
    dirs.push(t);
    if (dirs.length >= 5) break;
  }

  const source: WallpaperSource = opts.source ?? "builtinImage";

  // 签名必须含**全部会影响加载的字段**：
  //   · 只取第一个目录的话，改第 2~5 个目录不会触发重载；
  //   · 漏掉 source / 组合开关则切换来源后画面纹丝不动（踩过的同类坑）。
  // 用 \u0000 分隔（路径里不可能出现），避免 "a|b" 与 "a" + "|b" 撞签名。
  const signature =
    `${source}\u0000${opts.comboSvg ? 1 : 0}\u0000${opts.comboImage ? 1 : 0}` +
    `\u0000${dirs.join("\u0000")}\u0000${opts.interval}\u0000${opts.html ?? ""}`;
  if (signature === activeSignature) return;
  activeSignature = signature;

  teardown();
  const gen = generation;

  // 真关闭：teardown() 已把壁纸/压暗/玻璃三层退场、摘掉 data-wallpaper、
  // 释放 data URL 缓存并停掉了轮播表。这里直接返回，**不调用 wallpaper_list** ——
  // 「关闭」不该为了算一张空列表去扫 5 个目录。
  // 返回前不再给 document.title 打调试标记：这是用户的正常选择，不是异常。
  if (source === "off") return;

  // 关闭条件按来源分：内置档永远有素材可试；目录/组合档若一个目录都没有，
  // 且组合里没勾内置档，则确实无内容可放。
  const hasBuiltin =
    source === "builtinSvg" ||
    source === "builtinImage" ||
    source === "builtinHtml" ||
    (source === "combo" && (opts.comboSvg || opts.comboImage));
  if (!hasBuiltin && dirs.length === 0) {
    document.title = "LiquidIO [wp:off]";
    return; // 关闭壁纸
  }

  let files: string[] = [];
  try {
    files = await api.wallpaperList(source, opts.comboSvg, opts.comboImage, dirs);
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

  // HTML 档：走 iframe，不建 img/玻璃层、不起轮播。
  // 页面自己是完整渲染上下文（WebGL/着色器），与图片档是两套渲染路径。
  if (source === "builtinHtml") {
    paths = files;
    showHtml(files, opts.html ?? "");
    // 与图片档共用同一个属性，只是取值不同（"html" vs "1"）：
    // 该属性回答的唯一问题是「#app 要不要让出底色」，值则表明有没有模糊。
    // 底色两档都由玻璃层以 --glass-alpha 承接（「终端玻璃不透明度」），
    // HTML 档仅由 CSS 去掉 backdrop-filter —— 调节语义与图片档完全一致。
    document.getElementById("app")?.setAttribute("data-wallpaper", "html");
    // 玻璃层必须创建并启用：它是 --glass-alpha 的唯一消费者。
    // ensureDom 会连带建 img/压暗层，但它们无 .enabled 即 display:none，无开销。
    ensureDom();
    if (glassLayer) glassLayer.classList.add("enabled");
    console.info("[wallpaper] HTML 已启用", files.length, "个页面，选中", opts.html || "(首个)");
    return;
  }

  ensureDom();
  paths = files;

  if (layer) layer.classList.add("enabled");
  if (glassLayer) glassLayer.classList.add("enabled");
  if (dimLayer && opts.dim > 0) dimLayer.classList.add("enabled");

  // 起点随机：固定从第 0 张开始会让每次启动都看到同一张（目录按文件名排序，
  // 图多时靠后的几乎轮不到）。**只随机起点**，轮播仍按 +1 环绕顺序推进 ——
  // 于是一轮内每张恰好看到一次，不跳过也不重复；换成「每次 tick 都随机」
  // 反而会连续撞同一张、且有的图长期不出现。
  const start = Math.floor(Math.random() * paths.length);
  await showAt(start, gen, true);
  startTimer(opts.interval);

  // 启用汇总日志：壁纸失败时表现为「静默无图」，留一条带尺寸的日志便于排查
  // （起始图尺寸为 0 就说明解码失败，是最常见的故障形态）。
  const w = imgA?.naturalWidth ?? 0;
  const h = imgA?.naturalHeight ?? 0;
  console.info("[wallpaper] 已启用", paths.length, "张，起始", start, `${w}x${h}`);
}

/** 压暗强度：只写 CSS 变量，不擅自启用暗层（由 applyWallpaper 在有图时决定） */
export function applyDim(dim: number): void {
  const v = Number.isFinite(dim) ? Math.max(0, Math.min(1, dim)) : 0;
  document.documentElement.style.setProperty("--wallpaper-dim-amount", String(v));
}

/** 顶栏不透明度（0=全透、1=实色；默认 0.95，接近实色以与内容区拉开层次） */
export function applyTitlebarAlpha(alpha: number): void {
  const v = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0.95;
  document.documentElement.style.setProperty("--titlebar-alpha", String(v));
}

/** 终端玻璃的底色不透明度（0~1，0 = 彻底透明、只剩模糊） */
export function applyGlassAlpha(alpha: number): void {
  const v = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0.5;
  document.documentElement.style.setProperty("--glass-alpha", String(v));
}

/** 终端玻璃的模糊半径（0~120px）。只作用于终端，不影响面板/菜单/弹窗 */
export function applyGlassBlur(px: number): void {
  const v = Number.isFinite(px) ? Math.max(0, Math.min(120, Math.round(px))) : 0;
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