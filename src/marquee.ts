/**
 * 单行文本横向滚动（marquee）—— 传输面板路径与图片查看器文件名共用。
 *
 * 约定：
 *   · clip  裁剪容器：overflow:hidden + white-space:nowrap + min-width:0，
 *           必须是真正承载可用宽度的那个元素（算溢出量以它为准）；
 *   · inner 文本承载元素：display:inline-block + white-space:nowrap；
 *   · 只有真正溢出（inner.scrollWidth > clip.clientWidth）才滚动，短文本保持静止；
 *   · 距离与时长经 CSS 自定义属性交给 CSS 动画（@keyframes text-marquee），
 *     JS 只在文本变化 / 容器尺寸变化时测量一次；
 *   · 裁剪容器用 overflow:hidden 彻底掐掉滚动条（不用 scrollbar-width:none ——
 *     WebKitGTK 对横向滚动条的支持不一致，仍可能露出细条）；
 *   · 滚动采用「停 1.2s → 匀速到末尾 → 停 1.2s → 回到起点」的往返式（alternate），
 *     既不会让用户追不上起点，也能读到结尾那段。
 */

/** 横向滚动的像素速度（px/s）与时长上下限：兼顾短文本不闪烁、超长文本不至于爬到天荒地老 */
const MARQUEE_SPEED = 45;
const MARQUEE_MIN_SECS = 3;
const MARQUEE_MAX_SECS = 20;

/** 停掉滚动并清干净上一轮注入的距离，回到静止的起点状态 */
export function stopMarquee(inner: HTMLElement): void {
  inner.style.animation = "none";
  inner.style.transform = "";
  inner.style.removeProperty("--mq-distance");
  inner.style.removeProperty("--mq-duration");
}

/** 测量并给超宽文本装横向滚动；返回是否真的溢出（没溢出时已清回静止态） */
export function armMarquee(clip: HTMLElement, inner: HTMLElement): boolean {
  // 容器不可见（display:none / 尚未布局，clientWidth 为 0）时量出的溢出量是伪值：
  // 直接清回静止态，连 inner 的整段文本宽度都不要拿来当距离
  if (clip.clientWidth <= 0) {
    stopMarquee(inner);
    return false;
  }
  // 先清掉上一次动画与其位移，避免快速回填时叠加上一轮的 transform
  stopMarquee(inner);
  // 测量必须在「无动画、已渲染」的状态下做；强制读一次布局即可（每次回填只发生一次）
  // clip 必须是真正 overflow:hidden 的容器，否则算出的距离与实际可见宽度不符
  const overflow = inner.scrollWidth - clip.clientWidth;
  if (overflow <= 0) return false;
  const secs = Math.min(MARQUEE_MAX_SECS, Math.max(MARQUEE_MIN_SECS, overflow / MARQUEE_SPEED));
  inner.style.setProperty("--mq-distance", `-${overflow}px`);
  inner.style.setProperty("--mq-duration", `${secs.toFixed(2)}s`);
  inner.style.animation = "text-marquee var(--mq-duration) ease-in-out 1.2s infinite alternate";
  return true;
}
