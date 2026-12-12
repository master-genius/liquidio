/** 顶栏系统占用显示（CPU 一位小数% · MEM 已用/总量G）+ 窄窗口降级。
 *  分级色（>60% 橙 / >80% 红）只染两个「用量」数字：CPU% 与内存已用量；
 *  标签与内存总量恒为常规色 —— 总量是机器常量，报警色对它没有语义。
 *
 *  ## 设计要点
 *  1. **同步纯函数渲染**：采样（异步）与渲染（同步）分离，渲染只由最新一次
 *     采样结果驱动，天然幂等，不需要序号守卫/防重入标志。
 *  2. **失败一律降级为隐藏**：这是装饰性信息。IPC 失败、平台不支持、
 *     数值非法 —— 任何情况都只是不显示，绝不影响终端等其它功能。
 *     故所有 await 都带 catch，且不向外抛异常。
 *  3. **入口幂等**：本函数被 applySettings 在每次设置变更时调用（拖滑杆时
 *     约 90ms 一次），状态未变时必须直接返回，否则定时器被反复重置、
 *     永远走不到轮询周期。
 *  4. **窄窗口降级看窗口宽度**，不看剩余空间 —— 详见下方 NARROW_STATS 的
 *     反馈环说明。
 */

import { api, type SysStats } from "./ipc";

/** 采样周期。sysinfo 的 CPU 最小采样间隔是 200ms，2s 远高于该下限；
 *  与 main.ts 的 pollLocalTitles 同频，不额外增加 IPC 节拍。 */
const POLL_MS = 2000;

/** 窄窗口阈值（作用于**窗口宽度**，不是 #drag-space 剩余宽度）。
 *
 *  ⚠ 必须用窗口宽度，不能用 drag-space 的宽度 —— 后者是 flex:1 被两侧
 *    挤压后的剩余量，用它判档会形成**反馈环**：隐藏占用 → drag 回收百来 px
 *    → 超过阈值 → 又显示 → 又被挤没 → 无限振荡。实测 700px 窗口下
 *    隐藏前 drag=0、隐藏后 drag=124，正是这个环。
 *
 *  阈值由真实顶栏实测算出（11 个工具按钮 + 4 个窗口按钮）：
 *    toolbar 335px + win-controls 406px = 741px 固定占宽
 *    留 ≥220px 拖拽区需 ≥961px ⇒ 取 960
 *    留 ≥ 80px 拖拽区需 ≥821px ⇒ 取 820
 *  < 960 隐藏占用（保留 [i/n]）；< 820 两者都隐藏。 */
const NARROW_STATS = 960;
const NARROW_ALL = 820;

/** 数值分级：>80% 危急、>60% 警告、其余常规。
 *  用严格大于 —— 恰好 60/80 属于「正常范围的上界」，不该报警。 */
function levelOf(pct: number): "ok" | "warn" | "crit" {
  if (pct > 80) return "crit";
  if (pct > 60) return "warn";
  return "ok";
}

/** 字节 → GiB 文本，一位小数。总量为 0 时调用方不得进入此函数。 */
function gib(bytes: number): string {
  return (bytes / 1073741824).toFixed(1);
}

/** 渲染一次采样结果到 DOM。同步纯函数：同样的输入必得同样的 DOM。
 *  ok=false / 总量为 0 / 数值非法 → 隐藏（宁可不显示，也不显示错的）。
 *
 *  ⚠ 数值合法性必须在这里再验一次，不能只依赖后端钳制：
 *    后端与本函数之间隔着 IPC + JSON，任何一环出问题（旧版本后端、
 *    字段缺失、类型不符）都可能送来 NaN/undefined。实测未验时会渲染出
 *    "CPU NaN%" —— 那比不显示更糟。 */
function render(el: HTMLElement, s: SysStats | null): void {
  const bad =
    !s ||
    !s.ok ||
    !Number.isFinite(s.memTotal) ||
    !Number.isFinite(s.memUsed) ||
    !(s.memTotal > 0) ||
    s.memUsed < 0 ||
    s.memUsed > s.memTotal;
  if (bad) {
    el.hidden = true;
    el.textContent = "";
    el.removeAttribute("title");
    return;
  }
  const memPct = (s.memUsed / s.memTotal) * 100;
  // CPU 首轮是差值基准，无意义：那一轮只显示内存，避免闪一个假数字。
  // 非有限值同样按「未就绪」处理，绝不把 NaN 写进文本。
  const cpuOk = s.cpuReady && Number.isFinite(s.cpu);
  const cpu = cpuOk ? Math.min(100, Math.max(0, s.cpu)) : 0;
  // 一位小数（用户裁定）：整数档在低负载时长期停在 0%/1%，看不出变化。
  // 与 title 里的精度一致；tabular-nums 保证字宽不抖。
  const cpuText = cpuOk ? `${cpu.toFixed(1)}%` : "—";
  const cpuLevel = cpuOk ? levelOf(cpu) : "ok";

  el.hidden = false;
  // 用 DOM API 而非 innerHTML：数值来自后端，虽已钳制但仍不走 HTML 解析路径
  el.textContent = "";
  const frag = document.createDocumentFragment();
  const label = (t: string) => frag.appendChild(document.createTextNode(t));
  const num = (t: string, level: string) => {
    const span = document.createElement("span");
    span.className = "stat-num";
    span.dataset.level = level;
    span.textContent = t;
    frag.appendChild(span);
  };
  label("CPU ");
  num(cpuText, cpuLevel);
  label(" · MEM ");
  // 分级色只染「已用量」：总量是机器常量，报警色对它没有语义（用户裁定）。
  // 分隔符与总量走 label（常规色），故这里拆成 span + 文本两段。
  num(gib(s.memUsed), levelOf(memPct));
  label(`/${gib(s.memTotal)}G`);
  el.appendChild(frag);
  el.title =
    `CPU 占用 ${cpuOk ? cpu.toFixed(1) + "%" : "采样中"}\n` +
    `内存占用 ${memPct.toFixed(1)}%（${gib(s.memUsed)} / ${gib(s.memTotal)} GiB）\n` +
    "内存为实际占用，不含可回收缓存（同 htop）";
}

/** 按窗口宽度设置窄窗口档位。
 *  只在档位变化时写 dataset —— 每次 resize 都写会触发无谓的样式重算。
 *  用 window.innerWidth 而非任何元素宽度：见 NARROW_STATS 处的反馈环说明。 */
function syncNarrow(): void {
  const root = document.documentElement;
  const w = window.innerWidth || Infinity;
  const level = w < NARROW_ALL ? "2" : w < NARROW_STATS ? "1" : "0";
  if (root.dataset.titlebarNarrow !== level) root.dataset.titlebarNarrow = level;
}

/** 当前轮询状态。null = 从未配置过，用于让首次调用走完整流程。 */
let running: boolean | null = null;
let timer: number | null = null;
let onResize: (() => void) | null = null;

export function startSysStats(enabled: boolean): void {
  const el = document.getElementById("sys-stats");

  // 窄窗口监听与占用开关无关：[i/n] 也要跟着降级，故只装一次。
  // 用 window resize 而不是 ResizeObserver(drag-space)：后者会因自身显隐
  // 改变被观察元素的尺寸而自激（见 NARROW_STATS 的反馈环说明）。
  if (!onResize) {
    onResize = () => syncNarrow();
    window.addEventListener("resize", onResize, { passive: true });
  }
  // 每次都要重算：设置变更不必然来自窗口尺寸变化，但窗口尺寸可能已变
  syncNarrow();

  if (!el) return;

  // ⚠ 幂等守卫是必须的，不是优化：
  //   applySettings 会在**任何**设置变更时调用本函数 —— 拖动不透明度等滑杆时
  //   约每 90ms 一次。若无条件重启，定时器会被反复 clearInterval 而永远走不到
  //   2s 周期，同时每次调用立即发起一次 IPC 采样（实测拖动 1 秒约 11 次，
  //   其中大部分被 sysinfo 的 200ms 阈值节流成旧值，纯属浪费）。
  if (running === enabled) {
    // 状态没变：仍确保开启时显示、关闭时隐藏（防御外部直接改过 DOM）
    if (!enabled) {
      el.hidden = true;
      el.textContent = "";
    }
    return;
  }

  // 状态变化：先停掉上一轮，再按新状态起
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }

  if (!enabled) {
    el.hidden = true;
    el.textContent = "";
    running = false;
    return;
  }

  const tick = async () => {
    // ⚠ catch 必须在这里：IPC 失败（后端未注册/进程忙）不得让定时器链断掉，
    //   也不得把异常抛到全局。失败即隐藏，下一轮照常重试。
    const s = await api.sysStats().catch(() => null);
    // 关闭后可能仍有在飞的 tick 落地，此时不能再写 DOM
    if (running !== true) return;
    render(el, s);
  };
  running = true;
  void tick();
  timer = window.setInterval(() => void tick(), POLL_MS);
}

/** 停掉轮询与监听（供热重载/卸载用）。 */
export function stopSysStats(): void {
  if (timer !== null) {
    window.clearInterval(timer);
    timer = null;
  }
  if (onResize) {
    window.removeEventListener("resize", onResize);
    onResize = null;
  }
  running = null;
}
