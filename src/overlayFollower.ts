/**
 * 浮层几何跟随器：让浮层的像素矩形始终等于宿主元素的像素矩形。
 *
 * ## 为什么需要它
 *
 * `liofile -w` / `lioimage -w` 的浮层是 `position: fixed` 的独立节点 —— 不参与文档流，
 * 浏览器不会因为宿主终端格变大变小而移动它。此前两处实现都只在**创建瞬间**取一次
 * `getBoundingClientRect()` 写进内联样式，此后窗口最大化/还原、拖边框、拖分割线
 * 都只改变 pane 的几何，浮层留在原地（尺寸也一并冻结）。
 *
 * ## 为什么不改用纯 CSS 跟随
 *
 * 把浮层挂进 `pane.element`，用 `position: absolute; inset: 0` 能让浏览器免费维护几何
 * （`.pane` 本身就是 `position: relative`）。但 `.pane` 上挂着 **capture 阶段**的
 * wheel / contextmenu 监听（见 pane.ts）：capture 在祖先先于子元素执行，子元素无法
 * 阻止它，结果是文件列表在 vim/less/claude code 这类 alternate buffer 下完全滚不动。
 * 故浮层继续留在 `layout-root` 里，几何由本模块显式维护。
 *
 * ## 设计要点
 *
 * 1. **一份监听**：所有浮层共用一个 `ResizeObserver` 与一个 `window.resize`，
 *    注册表集中管理，监听器数量不随浮层数量增长。
 * 2. **一帧一次**：回调只置脏 + 排一个 rAF，一帧内多次变化合并成一次重排。
 * 3. **写入幂等**：重排前与上次矩形逐分量比较，全等则跳过。拖分割线时
 *    ResizeObserver 每帧都触发，若不比较会每帧重写 4 个内联样式。
 * 4. **自愈**：宿主或浮层已随 DOM 销毁（关标签页、layout 重建）时自动注销，
 *    不依赖调用方在每条销毁路径上记得清理。
 */

/** 跟随句柄 */
export interface RectFollower {
  /** 立即重排一次（挂载后调用，保证首帧位置正确） */
  sync(): void;
  /** 解除跟随。浮层关闭时必须调用，否则注册表会持有死节点 */
  release(): void;
}

interface Entry {
  readonly target: HTMLElement;
  readonly el: HTMLElement;
  readonly apply: (rect: DOMRect) => void;
  /** 浮层被外部从 DOM 摘除时回调（见 watchContainer） */
  readonly onDetach: (() => void) | null;
  /** 挂载时记录的容器：render() 清空它时感知摘除；detach 时据此解除观察 */
  readonly container: Node | null;
  last: { left: number; top: number; width: number; height: number } | null;
}

const entries = new Set<Entry>();
let observer: ResizeObserver | null = null;
let rafId: number | null = null;
/**
 * 每个被观察容器一个 MutationObserver + 引用计数。
 *
 * 为什么不是全局单例：`MutationObserver` 没有 `unobserve`，全局单例在某个容器
 * 计数归零时只能 `disconnect()` 再对其余容器重新 `observe()` —— 而 `disconnect()`
 * 会**丢弃已入队但尚未投递**的 mutation record（实测确认）。若此时别的容器刚好
 * 被 `render()` 清空，那次摘除就永远收不到通知。
 * 一容器一个实例互不干扰；实例数 = 有浮层的标签页数，量级极小。
 */
const watchedContainers = new Map<Node, { mo: MutationObserver; count: number }>();

/** 观察容器子节点变化：浮层被 `Layout.render()` 整份清空时立刻感知摘除 */
function watchContainer(container: Node | null): void {
  if (!container) return;
  const hit = watchedContainers.get(container);
  if (hit) {
    hit.count++;
    return;
  }
  const mo = new MutationObserver(collectOrphans);
  // 只观察 childList：render 的结构性改动只有清空 + 重建两步
  mo.observe(container, { childList: true });
  watchedContainers.set(container, { mo, count: 1 });
}

/** 容器引用计数 -1，归零时只拆自己那一个观察器，不影响其它容器 */
function unwatchContainer(container: Node | null): void {
  if (!container) return;
  const hit = watchedContainers.get(container);
  if (!hit) return;
  if (hit.count > 1) {
    hit.count--;
    return;
  }
  hit.mo.disconnect();
  watchedContainers.delete(container);
}

/** 注销已失联的浮层，并通知其宿主执行真正的关闭（解监听、清定时器、回收连接） */
function collectOrphans(): void {
  for (const e of Array.from(entries)) {
    // 浮层被摘除（render 重建），或宿主 pane 已销毁 —— 两者都意味着这块浮层没了归属
    if (e.el.isConnected && e.target.isConnected) continue;
    detach(e);
    e.onDetach?.();
  }
}

/** 一帧内的所有几何变化合并为一次重排 */
function schedule(): void {
  if (rafId !== null) return;
  rafId = requestAnimationFrame(() => {
    rafId = null;
    flush();
  });
}

/** 注销单项；无人再观察该 target 时才停止观察（同一 pane 上可能有两个浮层） */
function detach(e: Entry): void {
  // 幂等闸门：`Set.delete` 的返回值即「本次是否真的注销」。
  // 必须据此提前返回 —— 容器引用计数不能重复递减：`collectOrphans` 调来一次，
  // 随后 `onDetach`（生产代码里就是 closeOverlay / close）内部又会 `release()`
  // 再来一次，不减闸门就会把仍存活浮层的容器观察提前拆掉。
  if (!entries.delete(e)) return;
  unwatchContainer(e.container);
  for (const other of entries) if (other.target === e.target) return;
  observer?.unobserve(e.target);
}

function flush(): void {
  if (entries.size === 0) return;
  // 宿主或浮层已随 DOM 销毁 → 交给 collectOrphans 统一收尾
  collectOrphans();
  // 复制后再遍历：apply 之外若有回调间接触发 release，不会打断本轮遍历
  for (const e of Array.from(entries)) {
    const r = e.target.getBoundingClientRect();
    // 尚未布局、或宿主被压到 0 尺寸：保留上次几何，等有效尺寸再落
    if (r.width <= 0 || r.height <= 0) continue;
    const p = e.last;
    if (p && p.left === r.left && p.top === r.top && p.width === r.width && p.height === r.height) continue;
    e.last = { left: r.left, top: r.top, width: r.width, height: r.height };
    e.apply(r);
  }
}

/**
 * 让 `el` 的像素矩形始终跟随 `target`。
 *
 * `apply` 是唯一的几何出口 —— 首次定位与后续跟随走同一段代码，不会各写一份而漂移。
 *
 * `onDetach`：浮层被外部从 DOM 摘除时调用（`Layout.render()` 会整份清空容器，
 * 把挂载其中的浮层一并删掉）。**必须**在这里执行真正的关闭 —— 否则 ESC 监听、
 * 幻灯片定时器、`liofile -r` 自动建立的连接都失去回收路径，`pane.liofileW`
 * 也会残留非 null 使会话快照写出一条用户已看不见的浮层。
 */
export function followRect(
  target: HTMLElement,
  el: HTMLElement,
  apply: (rect: DOMRect) => void,
  onDetach: (() => void) | null = null,
): RectFollower {
  const entry: Entry = { target, el, apply, onDetach, container: el.parentNode, last: null };
  entries.add(entry);

  // 懒创建：第一次真正用到时才建立观察器。
  // window.resize 与 observer 都是进程级单例，不随浮层开关反复创建/销毁。
  if (!observer) {
    observer = new ResizeObserver(schedule);
    // 兜底：pane 尺寸不变而视口位移（少见，但零成本）
    window.addEventListener("resize", schedule);
  }
  observer.observe(target);
  // 浮层所在的容器：render() 清空它时立即感知，不依赖「下一次几何变化」
  watchContainer(entry.container);

  return {
    sync(): void {
      if (!target.isConnected) return;
      const r = target.getBoundingClientRect();
      if (r.width <= 0 || r.height <= 0) return;
      entry.last = { left: r.left, top: r.top, width: r.width, height: r.height };
      apply(r);
    },
    release(): void {
      detach(entry);
    },
  };
}