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
import { baseName } from "./ui";
import type { WallpaperSource } from "./types";

let layer: HTMLElement | null = null;
let imgA: HTMLImageElement | null = null;
let imgB: HTMLImageElement | null = null;
let dimLayer: HTMLElement | null = null;
/** 玻璃层：#app 的绝对定位子元素，承担液态玻璃材质（与面板同类型） */
let glassLayer: HTMLElement | null = null;

/**
 * HTML 壁纸双缓冲槽位：两个 iframe 交替使用，下标 0/1。
 *
 * 为什么需要两个：切换页面时必须让**旧页面保持可见**直到新页面加载完成，
 * 否则加载期间会露出纯色底 —— 用户看到的就是「背景闪一下」甚至
 * 「页面没加载完、整窗全透明」。这与图片档 imgA/imgB 交叉淡入是同一思路。
 *
 * 槽位按需创建、用完即销毁（摘 src + 摘 DOM），同时最多存在 2 个。
 */
const htmlSlots: (HTMLIFrameElement | null)[] = [null, null];
/** 当前可见的槽位下标；-1 = 没有可见的 HTML 页面 */
let htmlSlotActive = -1;
/** 当前生效的来源，用于判定「同档切换」——同档才保留旧画面 */
let activeSource: WallpaperSource | null = null;

/** HTML iframe 加载未完成的超时句柄（null = 无在飞加载） */
let htmlTimer: number | null = null;
/** HTML 加载轮次令牌：自增，用于作废过期的 load/error/超时回调 */
let htmlLoadToken = 0;
/** HTML 页面加载上界：超过即判失败并回退（协议错误未必触发 error 事件） */
const HTML_LOAD_TIMEOUT_MS = 8000;

/**
 * 页面 → 宿主的握手消息。
 *
 * 为什么不能再用 `iframe.onload` 当点亮判据：
 *   onload 只代表文档与子资源加载完毕，不代表**首帧已画出来**。
 *   三维页要在 onload 之后才编译着色器、建几何、上传纹理，这个窗口里
 *   iframe 是空白的。若此时就切到可见，用户看到的是「背景闪一下纯色」。
 *
 * 为什么还要 hello（而不是直接等 ready）：
 *   已有的 4 个 HTML 页没有握手代码。若对它们也一律等 ready 超时，
 *   用户会先盯着 8 秒空白背景 —— 这是**回归**，比原来的「闪一下」更糟。
 *   故设计成**页面主动声明**：支持握手的页面在脚本起始处先发 hello，
 *   宿主据此才转为等 ready；没发的（老页面）完全保持原 onload 行为。
 */
interface WallpaperMsg {
  type: "hello" | "ready" | "fail" | "pong";
  reason?: string;
}

/** 页面首帧就绪的最长等待。超过即按失败处理（与 HTML_LOAD_TIMEOUT_MS 同量级） */
const HTML_READY_TIMEOUT_MS = 8000;

/**
 * onload 已过、等页面 ready 的槽位上下文。
 *
 * 为什么要单独存：onload 回调里拿不到「稍后 ready 时该调用谁」——
 * 那两个回调是 showHtml 的入参，作用域随回调结束就没了。
 * 挂在槽上下标上，receiveMessage 收到 ready 时按 source 反查即可。
 */
interface PendingReady {
  token: number;
  onLoaded: (slot: number) => void;
  onFail: () => void;
}
const pendingReady = new Map<number, PendingReady>();
/**
 * 握手状态按「槽」记录，且**独立于 onload**。
 *
 * 为什么不能挂在 pendingReady 上：页面脚本在 load 事件之前就执行，
 * 所以 `hello` 与 `ready` 都可能**早于 onload** 到达。若以 pendingReady
 * 作闸门，这些消息会被整条丢弃，随后 onload 又去等一个永不再来的 ready
 * ——表现为白等 8 秒才放行。故用两个独立集合记录已收到的信号。
 */
const handshakeSlots = new Set<number>(); // 收到过 hello：该页支持握手
const readySlots = new Set<number>();      // 收到过 ready（可能早于 onload）
/** 等 ready 的超时句柄（与加载超时分开：前者量网络，后者量首帧） */
let readyTimer: number | null = null;

/** 清掉某槽的全部握手状态（销毁/复用时必须调用，否则会串到下一个页面） */
function clearHandshake(slot: number): void {
  handshakeSlots.delete(slot);
  readySlots.delete(slot);
  pendingReady.delete(slot);
}

/** 任何一条路径决定「加载成功」时都从这里走，保证清理一致且幂等 */
function settleHtmlLoad(
  slot: number,
  onLoaded: (slot: number) => void,
  _onFail: () => void,
  viaTimeout: boolean
): void {
  if (readyTimer !== null) {
    window.clearTimeout(readyTimer);
    readyTimer = null;
  }
  // 幂等闸门：pendingReady 里没有这个槽，说明已经裁决过了（ready 与超时
  // 可能接连触发）。重复调用会把同一个槽「点亮两次」，而第二次会去销毁
  // 另一个槽 —— 表现为可见画面莫名消失。
  if (!pendingReady.delete(slot)) return;
  if (viaTimeout) {
    // 超时放行：页面没实现握手，但仍可能已经画好了（老页面）。
    // 宁可显示出来，也不要停在空白。
    htmlLoadToken++; // 作废后续迟到的 ready
  }
  if (htmlTimer !== null) {
    window.clearTimeout(htmlTimer);
    htmlTimer = null;
  }
  onLoaded(slot);
}

/**
 * 接收页面消息（hello / ready / fail）。
 *
 * 时序要点：这三条都可能**早于 iframe.onload** 到达（页面脚本先于 load 执行）。
 * 所以本函数不依赖 pendingReady 存在，只把「到了什么」记进集合；
 * onload 时才据此决定「立即放行」还是「继续等 ready」。
 *
 * 安全边界：只处理来自**当前槽位 contentWindow** 的消息。壁纸页与宿主
 * 不同源（wallpaper://），不能用 origin 白名单精确匹配，因此改按
 * 「消息来自哪个 iframe」判定 —— 这比 origin 更严，因为只有我们自己
 * 创建的那两个 iframe 才可能命中。
 */
function onWallpaperMessage(e: MessageEvent): void {
  const data = e.data as WallpaperMsg | undefined;
  if (!data || typeof data !== "object" || typeof data.type !== "string") return;

  // 反查消息来自哪个槽
  let slot = -1;
  for (let i = 0; i < htmlSlots.length; i++) {
    const f = htmlSlots[i];
    if (f && f.contentWindow === e.source) {
      slot = i;
      break;
    }
  }
  if (slot < 0) return;

  if (data.type === "hello") {
    handshakeSlots.add(slot);
    return;
  }

  if (data.type === "ready") {
    readySlots.add(slot);
    const pend = pendingReady.get(slot);
    // pendingReady 还没建立 ⇒ onload 尚未触发 ⇒ 什么都不用做，
    // onload 回头会看到 readySlots 里已有本槽，直接放行。
    if (!pend || pend.token !== htmlLoadToken) return;
    settleHtmlLoad(slot, pend.onLoaded, pend.onFail, false);
    // 点亮后立刻同步一次当前的暂停态：页面在加载期间无从得知窗口已失焦
    postToActive({ type: pagePaused ? "pause" : "resume" });
    return;
  }

  if (data.type === "fail") {
    // 失败原因要打到控制台：否则「背景是空的」无从排查
    console.warn("[wallpaper] 页面报告失败", data.reason ?? "(无原因)");
    const pend = pendingReady.get(slot);
    if (!pend || pend.token !== htmlLoadToken) return;
    if (readyTimer !== null) {
      window.clearTimeout(readyTimer);
      readyTimer = null;
    }
    clearHandshake(slot);
    failHtmlLoad(slot, pend.onFail);
  }
}

let messageBound = false;
function bindMessages(): void {
  if (messageBound) return;
  messageBound = true;
  window.addEventListener("message", onWallpaperMessage);
}

/** 作废当前在飞的 HTML 加载（不改变 DOM，只让旧回调失效） */
function cancelHtmlLoad(): void {
  if (htmlTimer !== null) {
    window.clearTimeout(htmlTimer);
    htmlTimer = null;
  }
  // ready 计时器必须一并作废：它属于「上一轮那次加载」，
  // 留着会在新一轮里提前放行，把还没画好的槽点亮（表现为闪一下纯色）。
  if (readyTimer !== null) {
    window.clearTimeout(readyTimer);
    readyTimer = null;
  }
  pendingReady.clear();
  handshakeSlots.clear();
  readySlots.clear();
  htmlLoadToken++;
}

/** 图片文件路径（按文件名排序） */
let paths: string[] = [];
let cursor = 0;
/** 当前显示的是 A 还是 B */
let showA = true;
let timer: number | null = null;
/** 当前生效的配置签名，用于判断是否需要真正重建 */
let activeSignature = "";
/** generation 每次重建递增，用于丢弃过期的异步结果 */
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

/** 构建（或复用）DOM 结构。只在首次调用时创建。
 *
 * ⚠ 本函数**不设置 data-wallpaper 属性** —— 模式（"1"/"html"）由调用方决定。
 *   曾在这里无条件写 "1"，把 HTML 分支先设的 "html" 覆写掉：CSS 按图片档
 *   隐藏磨砂、保留玻璃模糊，而图片层是空的 ⇒ 玻璃采样空白、整窗全透明。
 *   职责分离：ensureDom 只管 DOM 存在，模式标记归调用方（且在它之后设）。 */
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
function showHtml(
  files: string[],
  picked: string,
  onLoaded: (slot: number) => void,
  onFail: () => void
): void {
  // 按文件名匹配（配置里存的是文件名，不是全路径 —— 换机/换配置域仍有效）。
  // 找不到就退回首个：用户删了那个页面时不该整档黑屏。
  // 用 baseName 而非 split("/")：Windows 下后端给的是 `C:\...\tao-flow.html`，
  // 只认 `/` 会把整条绝对路径当成文件名，导致匹配恒失败、永远退回首个页面。
  const hit = picked ? files.find((p) => baseName(p) === picked) : undefined;
  const target = hit ?? files[0];
  if (!target) {
    onFail();
    return;
  }
  // 绝对路径 → 相对 wallpapers/ 的路径（后端协议以 wallpapers/ 为根）。
  // 两条归一化都要认两种分隔符：
  //   · marker 匹配：Windows 的绝对路径形如 `C:\...\wallpapers\html\x.html`，
  //     其中分隔符是 `\`，按 `/wallpapers/` 是找不到的；
  //   · 折叠连续分隔符：`C:\a\\b` 这类（Windows 允许、某些 API 会产出）展开后是
  //     `//`，会让 rel 出现空段 → URL 变成 `.../html//x.html`，协议侧解析成空目录名；
  //   · 兜底分支：baseName 保证至少能拿到文件名（协议会解析到 html/ 下要找的页面）。
  const normalized = target.replace(/\\/g, "/").replace(/\/{2,}/g, "/");
  const marker = "/wallpapers/";
  const idx = normalized.lastIndexOf(marker);
  const rel = idx >= 0 ? normalized.slice(idx + marker.length) : baseName(target);
  const url = "wallpaper://localhost/" + rel.split("/").map(encodeURIComponent).join("/");

  // 同一 URL 已在可见槽里：无需重建（避免重复加载同一页面白烧一个 WebGL 上下文）。
  // 但要顺手作废在飞的加载 —— 用户已经切回当前页，那个待切换的页面不该再上屏。
  if (htmlSlotActive >= 0) {
    const cur = htmlSlots[htmlSlotActive];
    if (cur && cur.dataset.url === url) {
      cancelHtmlLoad();
      destroySlot(htmlSlotActive === 0 ? 1 : 0);
      onLoaded(htmlSlotActive);
      return;
    }
  }

  // 上一轮未完成的加载作废：它的 load/error/超时回调不得再影响本轮状态。
  cancelHtmlLoad();
  const token = htmlLoadToken;

  // 选一个空闲槽位：**绝不能复用当前可见的那个槽**，否则摘 src 的瞬间
  // 旧画面就没了 —— 双缓冲的意义正在于此。
  //   可见槽 = 0 → 用 1
  //   可见槽 = 1 → 用 0
  //   无可见槽 → 用 0（首次启用）
  // 若目标槽里残留着上次未成功的加载，destroySlot 会先彻底回收再复用。
  const slot = htmlSlotActive === 0 ? 1 : 0;
  destroySlot(slot);

  const frame = document.createElement("iframe");
  frame.className = "wallpaper-html-frame";
  frame.setAttribute("aria-hidden", "true");
  frame.dataset.url = url;
  // 加载期间不可见：靠 CSS 的 .active 控制，这里保持「未激活」。
  // 不加 sandbox：内置页面都是自己的代码，且 sandbox 会连带禁掉脚本与同源，
  // 那样 three.js 直接跑不起来。
  htmlSlots[slot] = frame;

  frame.onload = () => {
    if (token !== htmlLoadToken) return; // 已被新一轮加载取代
    frame.onload = null;
    frame.onerror = null;
    if (htmlTimer !== null) {
      window.clearTimeout(htmlTimer);
      htmlTimer = null;
    }
    /* 两种情形，判定依据是「页面有没有声明握手」：
       · 没发 hello（现有 4 个页面）→ 立即放行，行为与改动前完全一致。
         对它们等 ready 会白等 8 秒空白，那是回归，不是改进。
       · 发了 hello（新的三维页）→ 等 ready。若 ready 已提前到达
         （页面脚本先于 load 执行，很常见），这里立刻放行，不必等。 */
    if (!handshakeSlots.has(slot)) {
      clearHandshake(slot);
      onLoaded(slot);
      return;
    }
    // 登记待裁决上下文。此后 ready / 超时都从 settleHtmlLoad 走，
    // 由它用 pendingReady.delete 做幂等闸门（两次放行会毁掉另一个槽）
    pendingReady.set(slot, { token, onLoaded, onFail });
    if (readySlots.has(slot)) {
      settleHtmlLoad(slot, onLoaded, onFail, false);
      postToActive({ type: pagePaused ? "pause" : "resume" });
      return;
    }
    // 超时兜底：页面声明了握手却发不出 ready（脚本异常），也必须能收敛
    readyTimer = window.setTimeout(() => {
      if (token !== htmlLoadToken) return;
      console.warn("[wallpaper] 页面未发 ready，按超时放行", url);
      settleHtmlLoad(slot, onLoaded, onFail, true);
    }, HTML_READY_TIMEOUT_MS);
  };
  frame.onerror = () => {
    if (token !== htmlLoadToken) return;
    failHtmlLoad(slot, onFail);
  };

  // 超时兜底：协议/资源错误在部分引擎里只表现为「一直空白」，
  // error 事件可能永不触发，故必须有时间上界。
  htmlTimer = window.setTimeout(() => {
    if (token !== htmlLoadToken) return;
    failHtmlLoad(slot, onFail);
  }, HTML_LOAD_TIMEOUT_MS);

  // ⚠ 顺序：**先设 src、后插入 DOM**。
  //   新建的 iframe 一插入就会先加载 about:blank 并触发一次 load —— 若此时
  //   处理器已挂上，那次 load 会被误判成「页面加载成功」，把空白 iframe 点亮，
  //   于是又回到全透明。先设 src 再插入，整个过程只有一次导航（到目标 URL）。
  frame.setAttribute("src", url);
  const app = document.getElementById("app");
  if (app) app.insertBefore(frame, app.firstChild);
  else document.body.appendChild(frame);
}

/** 销毁一个槽位：摘处理器 → 摘 src（释放 WebGL/rAF）→ 摘 DOM → 清引用 */
function destroySlot(index: number): void {
  const frame = htmlSlots[index];
  if (!frame) {
    htmlSlots[index] = null;
    clearHandshake(index);
    return;
  }
  frame.onload = null;
  frame.onerror = null;
  // 必须先摘 src：留着 src 的隐藏 iframe 仍在跑 rAF 与 WebGL，
  // 那是「切走了但 GPU 还在烧」的典型泄漏。
  frame.removeAttribute("src");
  frame.remove();
  htmlSlots[index] = null;
  // 握手状态必须随槽一起清：否则同一个下标复用给新页面时，
  // readySlots 里残留的旧记录会让新页面「未就绪就被放行」。
  clearHandshake(index);
  if (htmlSlotActive === index) htmlSlotActive = -1;
}

/** 销毁全部槽位（切换档 / 关闭壁纸时必须调用，确保不残留 WebGL 上下文） */
function destroyAllSlots(): void {
  cancelHtmlLoad();
  destroySlot(0);
  destroySlot(1);
  htmlSlotActive = -1;
}

/**
 * HTML 加载失败：只销毁**本次**的槽位，**不碰可见槽**。
 *
 * 这是「失败要保住旧画面」的关键：若把可见槽一起销毁，切换页面失败时
 * 用户会突然失去背景（旧的也没了）—— 那正是要避免的退化。
 * 无可见槽（首次启用即失败）时才真正回退到内置图片。
 */
function failHtmlLoad(slot: number, onFail: () => void): void {
  cancelHtmlLoad();
  destroySlot(slot);
  onFail();
}

/** 卸载 HTML 壁纸：销毁全部槽位，释放 WebGL 上下文与 rAF 循环 */
function teardownHtml(): void {
  // 在飞加载必须一并作废：否则它的超时回调会在切走几秒后突然触发回退，
  // 把用户已经切好的其它档顶掉。
  if (readyTimer !== null) {
    window.clearTimeout(readyTimer);
    readyTimer = null;
  }
  pendingReady.clear();
  handshakeSlots.clear();
  readySlots.clear();
  destroyAllSlots();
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
  //   · #app[data-wallpaper] 的 background:transparent / isolation:auto
  //   · 磨砂颗粒层 ::before 的 display:none
  //   全靠这个属性。模式值（"1"/"html"）由各启用分支在 ensureDom 之后设置，
  //   此处统一清除；漏清会导致「启用过一次壁纸就永久透明」，纯色底与磨砂回不来。
  document.getElementById("app")?.removeAttribute("data-wallpaper");
}

/** applyWallpaper 的入参。抽成具名类型：编排层与两个挂载单元共用同一份形状，
 *  回退路径（fallbackToBuiltinImage）也要把整份配置传下去。 */
export interface ApplyOpts {
  source: WallpaperSource;
  comboImage: boolean;
  dirs: string[];
  interval: number;
  dim: number;
  titlebarAlpha: number;
  glassAlpha: number;
  glassBlur: number;
  html: string;
}

/**
 * 应用壁纸设置。幂等：配置未变时直接返回，不重载图片。
 *
 * 签名只含「会影响加载」的字段（目录 + 间隔）。压暗与顶栏透明度是纯 CSS，
 * 每次调用都同步应用，不触发图片重载。
 */
export async function applyWallpaper(opts: ApplyOpts): Promise<void> {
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
    `${source}\u0000${opts.comboImage ? 1 : 0}` +
    `\u0000${dirs.join("\u0000")}\u0000${opts.interval}\u0000${opts.html ?? ""}`;
  if (signature === activeSignature) return;
  activeSignature = signature;

  // 切换档（来源变了）才彻底拆除；同档（如 HTML 换另一页）保留旧画面。
  //
  // 这是双缓冲的前提：teardown() 会销毁全部槽位，同档换页时若调用它，
  // 旧页面在新页面加载完成前就被移除 —— 用户看到纯色底闪一下，
  // 正是「页面没加载完、背景消失」的观感来源。同档时把旧画面的清理
  // 推迟到新页面 load 成功的那一刻（由 showHtml 的交换逻辑完成）。
  const sameHtmlSource =
    activeSource === "builtinHtml" && source === "builtinHtml" && htmlSlotActive >= 0;
  if (!sameHtmlSource) {
    teardown(); // 内部已 generation++
  } else {
    // 同档换页不走 teardown()，但 generation 必须照常递增：
    // 它承担「作废所有在飞的异步结果（图片解码、列目录、旧回退）」的职责。
    // 漏掉这一步会让上一轮的 await 在返回后误判自己是当前轮，
    // 把已经过期的画面/定时器种回来。
    generation++;
    stopTimer(); // 轮播表属于旧页面，换页后必须停掉
  }
  activeSource = source;
  const gen = generation;

  // 真关闭：teardown() 已把壁纸/压暗/玻璃三层退场、摘掉 data-wallpaper、
  // 释放 data URL 缓存并停掉了轮播表。这里直接返回，**不调用 wallpaper_list** ——
  // 「关闭」不该为了算一张空列表去扫 5 个目录。
  // 返回前不再给 document.title 打调试标记：这是用户的正常选择，不是异常。
  if (source === "off") return;

  // 关闭条件按来源分：内置档永远有素材可试；目录/组合档若一个目录都没有，
  // 且组合里没勾内置图片，则确实无内容可放。
  const hasBuiltin =
    source === "builtinImage" ||
    source === "builtinHtml" ||
    (source === "combo" && opts.comboImage);
  if (!hasBuiltin && dirs.length === 0) {
    document.title = "LiquidIO [wp:off]";
    // 同档路径没走 teardown()：旧 HTML 画面此时必须显式销毁，
    // 否则 iframe 留在 DOM 里继续跑 WebGL/rAF，成为无人回收的泄漏。
    if (sameHtmlSource) teardown();
    return; // 关闭壁纸
  }

  let files: string[] = [];
  try {
    files = await api.wallpaperList(source, opts.comboImage, dirs);
  } catch (e) {
    files = [];
    document.title = "LiquidIO [wp:listErr]";
    console.warn("[wallpaper] 列目录失败", e);
  }
  if (gen !== generation) return;
  if (files.length === 0) {
    document.title = "LiquidIO [wp:empty]";
    // 同上：列表为空时旧画面也在泄漏，显式收掉再退回纯色底。
    if (sameHtmlSource) teardown();
    return; // 目录空/无效 → 静默退回纯色底
  }

  // 分派到对应渲染路径。两条路径各自闭环，编排层不关心它们的内部状态。
  if (source === "builtinHtml") {
    mountHtmlWallpaper(files, opts, gen);
    return;
  }
  await mountImageWallpaper(files, opts, gen);
}

/**
 * 挂载图片/SVG 档：让出底色 → 点亮三层 → 随机起点 → 起轮播。
 *
 * 为什么抽成独立单元而不是留在 applyWallpaper 里：
 *   · HTML 档加载失败要复用它做回退，而回退**不能**递归调用 applyWallpaper ——
 *     那会把 activeSignature 改成内置图片的签名，「配置里选的是 HTML」与
 *     「实际显示的是图片」两个真相从此纠缠，用户下次改任意字段都会被
 *     误判成签名未变而静默失效；
 *   · 与 mountHtmlWallpaper 并列，两条渲染路径对称，编排层只做分派。
 */
async function mountImageWallpaper(
  files: string[],
  opts: ApplyOpts,
  gen: number
): Promise<void> {
  ensureDom();
  // 模式属性在 ensureDom 之后设（它只管 DOM，不碰模式）——
  // teardown 会清掉该属性，故每次启用都要补回，不能只在首次创建时设。
  document.getElementById("app")?.setAttribute("data-wallpaper", "1");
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
  if (gen !== generation) return; // 等解码期间配置已变：不再起表
  startTimer(opts.interval);

  // 启用汇总日志：壁纸失败时表现为「静默无图」，留一条带尺寸的日志便于排查
  // （起始图尺寸为 0 就说明解码失败，是最常见的故障形态）。
  const w = imgA?.naturalWidth ?? 0;
  const h = imgA?.naturalHeight ?? 0;
  console.info("[wallpaper] 已启用", paths.length, "张，起始", start, `${w}x${h}`);
}

/**
 * 挂载 HTML 档。状态机（本档核心，也是历史 bug 的所在）：
 *
 *   空闲 ──showHtml──▶ 加载中 ──load──▶ 已启用
 *                        │                │
 *                        │                └─ 再次切页 ──▶ 加载中（旧页仍可见）
 *                        └──error/超时──▶ 有旧页：保持不动 ／ 无旧页：回退图片
 *
 * 两条铁律：
 *  ① 「加载中」绝不点亮新 iframe、也绝不设 data-wallpaper="html"。
 *     旧实现跳过这一步直接进入「已启用」，于是 #app 让出底色而 iframe 还空白
 *     ⇒ 整窗全透明（用户看到的「选择后失效、页面没加载完」）。
 *  ② 同档换页时旧画面保留到新画面就绪（双缓冲）。这由 showHtml 的槽位
 *     交换逻辑完成，本函数不参与。
 */
function mountHtmlWallpaper(files: string[], opts: ApplyOpts, gen: number): void {
  ensureDom();
  // 三条通道在此绑定（幂等）：ready 握手、指针转发、可见性暂停。
  // 绑在挂载处而非模块顶层，是为了让「从未启用 HTML 档」的进程
  // 完全不注册这些监听 —— 图片档不需要它们。
  bindMessages();
  bindPointer();
  bindVisibility();
  // ⚠ 此处**不**设 data-wallpaper="html"：要等 iframe 真正 load 成功。
  // 也不写 paths：HTML 档不参与轮播（页面是完整渲染上下文，重建代价高），
  // 写进去会让 resumeWallpaper 对 .html 路径起一个无意义的轮播表。
  showHtml(
    files,
    opts.html ?? "",
    (slot) => {
      // 加载成功的唯一出口：这里才原子地「激活新槽 + 销毁旧槽 + 让出底色」。
      // 三件事必须同处一个函数且中间无 await，否则任何一次 gen 失效都会
      // 留下「画面已换但状态没换」或反过来的半截状态。
      if (gen !== generation) {
        // 迟到的成功回调：配置已变，本轮作废。
        // 新槽是刚加载好的、从未上屏，直接回收即可（别让它成为隐形的
        // WebGL 泄漏）；可见槽保持原样，用户不会看到任何闪动。
        destroySlot(slot);
        return;
      }
      const prev = htmlSlotActive;
      htmlSlotActive = slot;
      htmlSlots[slot]?.classList.add("active");
      if (prev >= 0 && prev !== slot) destroySlot(prev);

      document.getElementById("app")?.setAttribute("data-wallpaper", "html");
      // 玻璃层是 --glass-alpha 的唯一消费者，两档都要启用；
      // HTML 档仅由 CSS 去掉 backdrop-filter，调节语义与图片档一致。
      if (glassLayer) glassLayer.classList.add("enabled");
      // 压暗层同样作用于 HTML 背景（z-index:1 在 iframe 之上、玻璃之下），
      // 否则「壁纸压暗」滑杆在本档悬空 —— 与图片档行为不一致。
      if (dimLayer && opts.dim > 0) dimLayer.classList.add("enabled");
      console.info("[wallpaper] HTML 已启用", files.length, "个页面，选中", opts.html || "(首个)");
    },
    () => {
      // 加载失败/超时。
      // 若还有可见页面（同档换页失败），旧画面仍完好 —— 保持不动即可，
      // 绝不能回退成内置图片，那会把用户正在看的内容顶掉。
      if (gen !== generation) return;
      if (htmlSlotActive >= 0) {
        console.warn("[wallpaper] HTML 页面加载失败，保留当前页面", opts.html || "(首个)");
        return;
      }
      // 首次启用就没有可用画面 ⇒ 必须回退，不能停在「无壁纸」。
      console.warn("[wallpaper] HTML 页面加载失败，回退到内置图片", opts.html || "(首个)");
      void fallbackToBuiltinImage(opts);
    }
  );
}

/**
 * HTML 档加载失败的回退：改用内置图片，再不行才退回纯色底。
 *
 * 刻意不改 activeSignature：用户的配置选择仍是 HTML，这里只是「本次渲染
 * 降级」。否则配置与呈现会出现两个互相矛盾的真相（详见 mountImageWallpaper）。
 * 用户重新选中另一页时签名自然会变，届时会重新尝试真正的 HTML 渲染。
 */
async function fallbackToBuiltinImage(opts: ApplyOpts): Promise<void> {
  const gen = generation;
  let files: string[] = [];
  try {
    files = await api.wallpaperList("builtinImage", true, []);
  } catch (e) {
    console.warn("[wallpaper] 回退时列内置图片失败", e);
  }
  if (gen !== generation) return;

  if (files.length === 0) {
    // 内置图片也没了：收干净 iframe，退回纯色底。
    // 纯色底（--bg-rgba）与磨砂层在摘掉 data-wallpaper 后本就会生效。
    teardown();
    console.warn("[wallpaper] 内置图片为空，退回纯色底");
    return;
  }

  // ⚠ 先销毁 HTML 槽位再挂图片：两条渲染路径互斥，同时存活等于
  //   让一个看不见的 WebGL 上下文继续跑 rAF（GPU 持续占用）。这是本模块
  //   最容易漏掉的一处回收 —— 回退路径绕过了 applyWallpaper 的 teardown()。
  teardownHtml();
  console.info("[wallpaper] 已回退到内置图片", files.length, "张");
  await mountImageWallpaper(files, opts, gen);
}

/** 压暗强度：只写 CSS 变量，不擅自启用暗层（由 applyWallpaper 在有图时决定） */
export function applyDim(dim: number): void {
  const v = Number.isFinite(dim) ? Math.max(0, Math.min(1, dim)) : 0;
  document.documentElement.style.setProperty("--wallpaper-dim-amount", String(v));
}

/** 顶栏不透明度（0=全透、1=实色；默认 0.95，接近实色以与内容区拉开层次）
 *
 *  ⚠ 本函数同时负责「顶栏模糊的开关」，因为它已经是 --titlebar-alpha 的
 *  唯一写入点，把阈值判断放在这里，状态与值永远同步，不需要第二个调用点。
 *
 *  阈值 0.2（用户裁定）：低于它时摘掉顶栏的 backdrop-filter。
 *  理由：模糊半径无法随 alpha 插值 —— alpha 拖到 0 时若仍挂着 blur，
 *  看到的是「糊掉的壁纸」而不是壁纸本身，「全透明」就名存实亡。
 *  ≥ 0.2 时恢复模糊，观感与之前完全一致（同一块液态玻璃，只是含卷积层）。
 *
 *  ⚠ 只摘 backdrop-filter（CSS 里由 :root[data-titlebar-blur="0"] 承担），
 *  不摘底色、不改任何 --mat-* 令牌 —— 材料的其余部分原样保留。
 *  CSS 侧的对应选择器与这里的阈值必须同步修改。
 */
const TITLEBAR_BLUR_OFF_BELOW = 0.2;

export function applyTitlebarAlpha(alpha: number): void {
  const v = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0.95;
  const root = document.documentElement;
  root.style.setProperty("--titlebar-alpha", String(v));
  root.dataset.titlebarBlur = v < TITLEBAR_BLUR_OFF_BELOW ? "0" : "1";
}

/** 终端玻璃的底色不透明度（0~1，0 = 彻底透明、只剩模糊） */
export function applyGlassAlpha(alpha: number): void {
  const v = Number.isFinite(alpha) ? Math.max(0, Math.min(1, alpha)) : 0.5;
  document.documentElement.style.setProperty("--glass-alpha", String(v));
}

/** 终端玻璃的模糊半径（0~120px）。只作用于终端，不影响面板/菜单/弹窗 */
export function applyGlassBlur(px: number): void {
  const v = Number.isFinite(px) ? Math.max(0, Math.min(120, Math.round(px))) : 25;
  document.documentElement.style.setProperty("--glass-blur", `${v}px`);
}

/**
 * 向**可见槽**发一条消息。没有可见槽时静默丢弃。
 *
 * 为什么只发给可见槽：加载中/隐藏的槽还没上屏，给它发暂停指令没意义；
 * 而给它发指针坐标更糟 —— 那个页面一旦被点亮，视差会从一个错误的
 * 起点突然跳过去。
 */
function postToActive(msg: unknown): void {
  if (htmlSlotActive < 0) return;
  const frame = htmlSlots[htmlSlotActive];
  if (!frame || !frame.contentWindow) return;
  // targetOrigin 用 "*"：壁纸页经 wallpaper:// 加载，与宿主不同源。
  // 内容是纯坐标/指令，不含任何秘密；页面侧只接受来自 parent 的消息。
  try {
    frame.contentWindow.postMessage(msg, "*");
  } catch {
    /* 跨源被拒或槽已销毁：属正常时序，不报错 */
  }
}

/**
 * 指针转发：宿主统一收了再转给页面。
 *
 * 为什么必须由宿主转发，而不是让页面自己监听：
 *   `.wallpaper-html-frame` 有 `pointer-events: none`（styles.css）——
 *   这条是**刻意**的，终端要能正常选中文字、点击。代价是 iframe 内
 *   收不到任何鼠标事件，`tao-flow2.html` 里的涟漪/滚轮/快捷键因此
 *   全是死代码（本轮核查确认）。
 *   改为宿主在 window 上监听、归一化后转发，既保住终端的可交互性，
 *   又让页面拿到视差所需的坐标。
 *
 * 节流到 ~30Hz：视差只做指数平滑，没必要每个 mousemove 都投递 ——
 * 高频 postMessage 会与渲染抢主线程。
 */
const POINTER_THROTTLE_MS = 33;
let lastPointerAt = 0;
let pointerBound = false;

function onPointerMove(e: PointerEvent | MouseEvent): void {
  if (htmlSlotActive < 0) return;
  const now = performance.now();
  if (now - lastPointerAt < POINTER_THROTTLE_MS) return;
  lastPointerAt = now;
  const w = window.innerWidth || 1;
  const h = window.innerHeight || 1;
  // 归一化到 [0,1]：页面不该知道窗口像素尺寸（它有自己的 canvas 尺寸）
  postToActive({ type: "pointer", x: e.clientX / w, y: e.clientY / h });
}

function bindPointer(): void {
  if (pointerBound) return;
  pointerBound = true;
  window.addEventListener("pointermove", onPointerMove, { passive: true });
}

/**
 * 页面可见性 → 暂停/恢复。
 *
 * 为什么需要这一条：`pauseWallpaper`/`resumeWallpaper` 此前在 src/ 内
 * **零调用点**（本轮 grep 确认），而且即便调用了也只停轮播表 ——
 * 管不到 iframe 里的 requestAnimationFrame。三维壁纸常驻渲染，
 * 窗口最小化/失焦时 GPU 会一直满载。
 *
 * 判据用 `document.visibilityState` + window blur 两者取或：
 *   在 Tauri 下最小化时 visibilityState 未必翻转（各平台实现不一致），
 *   blur 能补上；而某些窗口管理器只翻转 visibility 不触发 blur。
 */
let pagePaused = false;

function onVisibilityChange(): void {
  const hidden = document.visibilityState === "hidden";
  if (hidden && !pagePaused) {
    pagePaused = true;
    postToActive({ type: "pause" });
  } else if (!hidden && pagePaused) {
    pagePaused = false;
    postToActive({ type: "resume" });
  }
}

function onWindowBlur(): void {
  if (pagePaused) return;
  pagePaused = true;
  postToActive({ type: "pause" });
}

function onWindowFocus(): void {
  if (!pagePaused) return;
  pagePaused = false;
  postToActive({ type: "resume" });
}

let visibilityBound = false;
function bindVisibility(): void {
  if (visibilityBound) return;
  visibilityBound = true;
  document.addEventListener("visibilitychange", onVisibilityChange);
  window.addEventListener("blur", onWindowBlur);
  window.addEventListener("focus", onWindowFocus);
}

/** 窗口隐藏时停表省电 */
export function pauseWallpaper(): void {
  stopTimer();
  postToActive({ type: "pause" });
}

/** 窗口重新可见时恢复 */
export function resumeWallpaper(intervalSec: number): void {
  if (timer === null) startTimer(intervalSec);
  postToActive({ type: "resume" });
}