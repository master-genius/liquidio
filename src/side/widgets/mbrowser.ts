/**
 * 迷你浏览器（侧栏叶子组件）。
 *
 * 结构：
 *   标签条（多 tab、可关、+ 新标签页，宽度不足时横向滚动）
 *   ├─ 导航条（← → ↻ / 地址栏 / ⚙ 设置）
 *   └─ 视口（DOM 占位 + 原生子 WebView 贴合其上；主页 = 快速拨号九宫格）
 *
 * 关键设计：
 *   · 真实网页用 Tauri 子 WebView（label `mb-<tabId>`）渲染 —— 普通站点禁止 iframe 嵌入
 *     （X-Frame-Options / CSP frame-ancestors），只有原生 webview 能加载任意站点。
 *   · 子 WebView 是原生 GTK 控件，不在 DOM 树里：其矩形由前端 `getBoundingClientRect()`
 *     算出后经 `mb_view_bounds` 同步；拖侧栏宽 / 滚侧栏 / 窗口缩放都会重新同步。
 *   · 有模态层（`.modal-overlay` / `.ctx-menu`）打开时自动隐藏子 WebView，否则原生控件
 *     会盖在浮层之上。编辑态同样隐藏（编辑控件要可点）。
 *   · 状态（tabs / active / 拨号编辑态）存模块级 store：侧栏编辑态切换会销毁重建组件，
 *     store 保留后重建时能恢复（带 URL 的 tab 重新创建 WebView 并加载）。
 *   · 组件不可见（功能容器切走页签 / 侧栏隐藏）时隐藏 WebView，重新可见时恢复。
 */

import { listen } from "@tauri-apps/api/event";
import { api, type MbStateEvent } from "../../ipc";
import type {
  MbConfig,
  MbDataKind,
  MbDataOverview,
  MbDataSite,
  MbList,
  MbSiteMeta,
  MbSnapshot,
  MbSpeedDialItem,
} from "../../types";
import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { confirmDialog, formatSize, toast } from "../../ui";

/* ---------------- 模块级 store（跨重建保留） ---------------- */

interface MbTab {
  id: string;
  /** 当前地址（"" = 主页） */
  url: string;
  title: string;
  /** 站点 favicon（data URL，来自 mb_site_meta；"" = 无） */
  icon: string;
  /** 已为哪个 URL 请求过 meta（避免同一 URL 反复请求；URL 变化时重取） */
  iconFor: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** 是否已创建原生 WebView */
  hasView: boolean;
}

const store = {
  tabs: [] as MbTab[],
  activeId: null as string | null,
  /** 九宫格当前页（0-based，真实页下标） */
  dialPage: 0,
  /** 当前是否停在「尚未落盘的草稿新页」上（点 + 新建但还没添加任何站点） */
  dialDraft: false,
  /** 主页编辑态（显示删除按钮，编辑的是当前页） */
  dialEditing: false,
  /** 放大浮层（透明玻璃背景 + 82vw × 86vh 舞台） */
  expanded: false,
  /** 最近一次拉到的后端快照（配置 + 列表 + 过滤状态） */
  snapshot: null as MbSnapshot | null,
};

function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

/* ---------------- 站点元信息（title / icon / thumb）缓存 ---------------- */

const EMPTY_META: MbSiteMeta = { title: "", icon: "", thumb: "", fetchedAt: 0 };
const metaCache = new Map<string, MbSiteMeta>();
const metaPending = new Map<string, Promise<MbSiteMeta>>();
/** 自动重试闸门：某 key 抓取失败后不再自动重试（手动点刷新才解除） */
const metaFailed = new Set<string>();
/** 每个 key 的请求代次：force 刷新会 ++，旧的在途请求回来时作废（不覆盖新结果） */
const metaEpoch = new Map<string, number>();

/** 九宫格视觉来源（"page" = 抓页面缩略图 / "icon" = 只抓图标），两种模式产物不同 → 缓存分开 */
function metaKey(url: string, mode: "page" | "icon"): string {
  return `${mode}|${url}`;
}

/** 「有效缓存」判据：必须抓取成功过（fetchedAt>0）且有内容；icon 模式必须真拿到 icon */
function metaOk(m: MbSiteMeta, mode: "page" | "icon"): boolean {
  if (!(m.fetchedAt > 0)) return false;
  if (mode === "icon") return !!m.icon;
  return !!(m.title || m.icon || m.thumb);
}

/**
 * 拉取站点元信息（后端带磁盘缓存）。
 *
 * 缓存策略（用户裁定：不手动更新就不重复同步）：
 *   · 内存里已有有效结果 → 直接返回，绝不再请求；
 *   · 失败不写缓存，但记入 metaFailed 闸门 → 不在每次 render 里自动重试；
 *   · force=true（手动点刷新）→ 清掉内存缓存与失败闸门，让后端跳过磁盘缓存重抓。
 */
function loadSiteMeta(
  url: string,
  mode: "page" | "icon",
  force = false,
): Promise<MbSiteMeta> {
  const key = metaKey(url, mode);
  if (!force) {
    const hit = metaCache.get(key);
    if (hit && metaOk(hit, mode)) return Promise.resolve(hit);
    if (metaFailed.has(key)) return Promise.resolve(EMPTY_META);
  } else {
    // 强制刷新：作废该 key 的内存缓存与失败闸门（pending 也一并作废，起新请求）
    metaCache.delete(key);
    metaFailed.delete(key);
    metaPending.delete(key);
  }
  let p = metaPending.get(key);
  if (!p) {
    const epoch = (metaEpoch.get(key) ?? 0) + 1;
    metaEpoch.set(key, epoch);
    p = api
      .mbSiteMeta(url, mode, force)
      .then((m) => {
        if (metaEpoch.get(key) !== epoch) return m; // 已被更新的 force 请求取代
        metaPending.delete(key);
        if (metaOk(m, mode)) {
          metaCache.set(key, m);
          metaFailed.delete(key);
        } else {
          metaFailed.add(key); // 失败/空结果：不缓存、不自动重试
        }
        return m;
      })
      .catch(() => {
        if (metaEpoch.get(key) !== epoch) return EMPTY_META;
        metaPending.delete(key);
        metaFailed.add(key);
        return EMPTY_META;
      });
    metaPending.set(key, p);
  }
  return p;
}

/** 取主机名（去掉 www. 前缀），解析失败返回原串 */
function hostOf(url: string): string {
  try {
    return new URL(url).hostname.replace(/^www\./, "");
  } catch {
    return url;
  }
}

/** 九宫格缺省头像的字母 */
function dialLetter(it: MbSpeedDialItem): string {
  const s = (it.title || it.url || "?").trim();
  return (s[0] ?? "?").toUpperCase();
}

/** 模块级事件订阅只装一次（多实例共享同一批 webview）；处理器随实例替换 */
let evReady = false;
/** 打开的设置弹窗的实时刷新回调（后台过滤任务完成时由 onUpdated 调用；弹窗关闭置 null） */
let settingsRefresh: (() => void) | null = null;
let currentHandlers: {
  onState: (p: MbStateEvent) => void;
  onNewTab: (url: string) => void;
  onUpdated: (snap: MbSnapshot) => void;
} | null = null;

function wireEvents(): void {
  if (evReady) return;
  evReady = true;
  void listen<MbStateEvent>("mb-state", (e) => currentHandlers?.onState(e.payload));
  void listen<{ url: string }>("mb-new-tab", (e) => {
    if (e.payload?.url) currentHandlers?.onNewTab(e.payload.url);
  });
  void listen<MbSnapshot>("mb-updated", (e) => currentHandlers?.onUpdated(e.payload));
}

function defaultHomeUrl(cfg: MbConfig): string {
  if (cfg.homeMode === "url" && cfg.homeUrl.trim()) return cfg.homeUrl.trim();
  return "";
}

function normalizeInputToUrl(input: string, cfg: MbConfig): string {
  const s = input.trim();
  if (!s) return "";
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) return s;
  // 含空白或 CJK → 当搜索词
  if (/[\s\u4e00-\u9fff]/.test(s)) return searchUrl(cfg, s);
  // 本机地址用 http，其余像主机名的一律补 https
  const host = s.split("/")[0]!;
  const isLocal = /^(localhost|\d{1,3}(\.\d{1,3}){3})(:\d+)?$/i.test(host);
  if (s.includes(".") || isLocal) return `${isLocal ? "http" : "https"}://${s}`;
  return searchUrl(cfg, s);
}

function searchUrl(cfg: MbConfig, q: string): string {
  const tpl = cfg.searchTemplate || "https://www.bing.com/search?q={q}";
  const enc = encodeURIComponent(q);
  return tpl.includes("{q}") ? tpl.replace("{q}", enc) : `${tpl}${enc}`;
}

/* ---------------- 组件 ---------------- */

export function mountMbrowser(host: HTMLElement, ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "mb-root";

  /* ---- 标签条 ---- */
  const tabbar = document.createElement("div");
  tabbar.className = "mb-tabbar";
  // 标签超过 4 个时出现的矩阵图标（固定在标签条左侧），点开列出全部标签
  const tablistBtn = document.createElement("button");
  tablistBtn.type = "button";
  tablistBtn.className = "mb-tablist-btn";
  tablistBtn.title = "全部标签页";
  tablistBtn.hidden = true;
  tablistBtn.innerHTML = '<svg viewBox="0 0 14 14" width="13" height="13"><path fill="currentColor" d="M2 2h4.2v4.2H2V2zm5.8 0H12v4.2H7.8V2zM2 7.8h4.2V12H2V7.8zm5.8 0H12V12H7.8V7.8z"/></svg>';
  const tabstrip = document.createElement("div");
  tabstrip.className = "mb-tabstrip";
  const newTabBtn = document.createElement("button");
  newTabBtn.type = "button";
  newTabBtn.className = "mb-newtab";
  newTabBtn.title = "新标签页";
  newTabBtn.textContent = "+";
  newTabBtn.addEventListener("click", () => openTab());

  /* ---- 导航条 ---- */
  const navbar = document.createElement("div");
  navbar.className = "mb-navbar";
  const backBtn = iconBtn("mb-nav-btn", "后退", '<path d="M7.5 3L3 7.5 7.5 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>');
  const fwdBtn = iconBtn("mb-nav-btn", "前进", '<path d="M4.5 3L9 7.5 4.5 12" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round"/>');
  const reloadBtn = iconBtn("mb-nav-btn", "刷新", '<path d="M11.2 4.6A5 5 0 1012 7.6" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/><path d="M11.5 2.4v2.6H8.9" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>');
  const addr = document.createElement("input");
  addr.type = "text";
  addr.className = "mb-addr";
  addr.spellcheck = false;
  addr.autocomplete = "off";
  addr.placeholder = "搜索或输入网址";
  const expandBtn = iconBtn("mb-nav-btn", "放大", '<path d="M8.5 2h3.5v3.5M5.5 12H2V8.5M12 2L8 6M2 12l4-4" fill="none" stroke="currentColor" stroke-width="1.4" stroke-linecap="round" stroke-linejoin="round"/>');
  const gearBtn = iconBtn("mb-nav-btn", "迷你浏览器设置", '<circle cx="7" cy="7" r="2.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M7 1.6v1.4M7 11v1.4M1.6 7h1.4M11 7h1.4M3.2 3.2l1 1M9.8 9.8l1 1M10.8 3.2l-1 1M4.2 9.8l-1 1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>');
  navbar.append(backBtn, fwdBtn, reloadBtn, addr, expandBtn, gearBtn);

  /* ---- 视口 ---- */
  const viewport = document.createElement("div");
  viewport.className = "mb-viewport";

  /* ---- 主页（快速拨号）：搜索统一走地址栏，主页不再有独立搜索框 ---- */
  const home = document.createElement("div");
  home.className = "mb-home";
  const homeHead = document.createElement("div");
  homeHead.className = "mb-home-head";
  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "mb-dial-editbtn";
  editBtn.addEventListener("click", () => {
    store.dialEditing = !store.dialEditing;
    renderHome();
  });
  // 顶部左侧：全部刷新九宫格（强制重抓所有站点的图标/缩略图，跳过磁盘缓存）
  const refreshAllBtn = document.createElement("button");
  refreshAllBtn.type = "button";
  refreshAllBtn.className = "mb-dial-refreshall";
  refreshAllBtn.title = "更新全部九宫格";
  refreshAllBtn.textContent = "⟳";
  refreshAllBtn.addEventListener("click", () => void refreshAllDials());
  homeHead.append(refreshAllBtn, editBtn);
  const grid = document.createElement("div");
  grid.className = "mb-dial-grid";
  // 九宫格底部：分页数字（点击切换） + 末尾加号（新建一页，满 9 页后不显示）
  const pager = document.createElement("div");
  pager.className = "mb-dial-pager";
  home.append(homeHead, grid, pager);
  viewport.appendChild(home);

  /* ---- 新标签页右下角：清除浏览数据（图标按钮 → 弹出快速清除选项组件） ---- */
  const clearFab = document.createElement("button");
  clearFab.type = "button";
  clearFab.className = "mb-clear-fab";
  clearFab.title = "清除浏览数据";
  clearFab.hidden = true;
  clearFab.innerHTML =
    '<svg viewBox="0 0 14 14" width="13" height="13">' +
    '<path fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" stroke-linejoin="round" d="M2.6 3.7h8.8M5.4 3.7V2.4h3.2v1.3M3.9 3.7l.45 7.7a.7.7 0 00.7.65h3.9a.7.7 0 00.7-.65l.45-7.7"/>' +
    '<path fill="none" stroke="currentColor" stroke-width="1.25" stroke-linecap="round" d="M5.9 5.9v4.2M8.1 5.9v4.2"/></svg>';
  const clearPop = document.createElement("div");
  clearPop.className = "mb-clear-pop";
  clearPop.tabIndex = -1; // 可聚焦：打开时聚焦，保证 Esc 能关闭（焦点不在子元素时也能收到 keydown）
  clearPop.hidden = true;
  clearPop.innerHTML = `
    <div class="mb-clear-pop-head">
      <span class="mb-clear-pop-title">清除浏览数据</span>
      <button type="button" class="mb-clear-pop-close" title="关闭">×</button>
    </div>
    <div class="mb-clear-pop-body">
      <div class="mb-clear-pop-range">
        <span>时间范围</span>
        <select class="mb-clear-pop-select">
          <option value="0">全部时间</option>
          <option value="1">最近 1 小时</option>
          <option value="24">最近 24 小时</option>
          <option value="168">最近 7 天</option>
          <option value="672">最近 4 周</option>
        </select>
      </div>
      <label class="mb-clear-opt"><input type="checkbox" value="cache" checked> 缓存的图片和文件</label>
      <label class="mb-clear-opt"><input type="checkbox" value="cookies"> Cookie</label>
      <label class="mb-clear-opt"><input type="checkbox" value="localstorage"> localStorage</label>
      <label class="mb-clear-opt"><input type="checkbox" value="indexeddb"> IndexedDB</label>
      <div class="mb-clear-pop-note">Cookie、localStorage、IndexedDB 可能保存登录态与 token，默认不勾选。</div>
      <div class="mb-clear-unsupported" hidden>当前平台只支持在「设置 → 清除浏览数据」中整体清理。</div>
    </div>
    <div class="mb-clear-pop-foot">
      <button type="button" class="btn tiny primary mb-clear-do">清除数据</button>
    </div>`;
  viewport.append(clearFab, clearPop);

  const clearOpts = Array.from(clearPop.querySelectorAll<HTMLInputElement>(".mb-clear-opt input"));
  const clearRange = clearPop.querySelector(".mb-clear-pop-select") as HTMLSelectElement;
  const clearDo = clearPop.querySelector(".mb-clear-do") as HTMLButtonElement;
  const clearClose = clearPop.querySelector(".mb-clear-pop-close") as HTMLButtonElement;
  const clearBody = clearPop.querySelector(".mb-clear-pop-body") as HTMLElement;
  const clearFoot = clearPop.querySelector(".mb-clear-pop-foot") as HTMLElement;
  const clearUnsupported = clearPop.querySelector(".mb-clear-unsupported") as HTMLElement;
  let clearPopOpen = false;
  /** 平台清理能力缓存：null = 尚未确认（首次打开时问后端 overview.granular） */
  let clearGranular: boolean | null = null;

  function onClearOutside(e: MouseEvent): void {
    const n = e.target as Node;
    if (clearPop.contains(n) || clearFab.contains(n)) return;
    closeClearPop();
  }

  function closeClearPop(): void {
    if (!clearPopOpen) return;
    clearPopOpen = false;
    clearPop.hidden = true;
    clearFab.classList.remove("active");
    document.removeEventListener("mousedown", onClearOutside, true);
  }

  function applyClearUnsupported(): void {
    clearBody.hidden = true;
    clearFoot.hidden = true;
    clearUnsupported.hidden = false;
  }

  function openClearPop(): void {
    clearPopOpen = true;
    clearPop.hidden = false;
    clearFab.classList.add("active");
    // 每次打开重置为默认：只勾「缓存」——Cookie / localStorage / IndexedDB 默认不选
    clearRange.value = "0";
    for (const o of clearOpts) o.checked = o.value === "cache";
    clearBody.hidden = false;
    clearFoot.hidden = false;
    clearUnsupported.hidden = true;
    clearPop.focus();
    window.setTimeout(() => document.addEventListener("mousedown", onClearOutside, true), 0);
    // 非 Linux 平台只有「整体清理」能力：quick 组件不可用，提示去设置里操作
    if (clearGranular === null) {
      void api
        .mbDataOverview()
        .then((ov) => {
          clearGranular = ov.granular;
          if (!ov.granular && clearPopOpen) applyClearUnsupported();
        })
        .catch(() => {
          clearGranular = true; // 读概览失败不阻塞快速清理
        });
    } else if (!clearGranular) {
      applyClearUnsupported();
    }
  }

  clearFab.addEventListener("click", () => {
    if (clearPopOpen) closeClearPop();
    else openClearPop();
  });
  clearClose.addEventListener("click", () => closeClearPop());
  clearPop.addEventListener("keydown", (e) => {
    if (e.key === "Escape") {
      e.preventDefault();
      closeClearPop();
    }
  });
  clearDo.addEventListener("click", () => {
    const kinds = clearOpts.filter((o) => o.checked).map((o) => o.value as MbDataKind);
    if (kinds.length === 0) {
      toast("请至少选择一项要清除的数据", true);
      return;
    }
    const hours = Number(clearRange.value) || 0;
    // 快速清理的 IndexedDB 语义 = 全部站点（idbSites 传空数组）
    void api
      .mbDataClear({ kinds, hours, idbSites: [] })
      .then((r) => {
        const parts = [`已清除 ${formatSize(r.freedBytes)}`];
        for (const n of r.notes) parts.push(n);
        toast(parts.join("；"));
        closeClearPop();
      })
      .catch((e) => toast(String(e), true));
  });

  root.append(tabbar, navbar, viewport);
  tabbar.append(tablistBtn, tabstrip, newTabBtn);
  host.appendChild(root);

  /* ---------------- 状态辅助 ---------------- */

  const activeTab = (): MbTab | null => store.tabs.find((t) => t.id === store.activeId) ?? null;

  function newTab(): MbTab {
    return { id: uid(), url: "", title: "新标签页", icon: "", iconFor: "", loading: false, canBack: false, canForward: false, hasView: false };
  }

  function ensureTab(): MbTab {
    let t = activeTab();
    if (!t) {
      t = newTab();
      store.tabs.push(t);
      store.activeId = t.id;
    }
    return t;
  }

  /** 拉取当前 URL 的站点图标（失败/无图标保持空），标题仍以文档标题为准 */
  function ensureTabMeta(t: MbTab): void {
    if (!t.url || t.iconFor === t.url) return;
    t.iconFor = t.url;
    t.icon = "";
    const want = t.url;
    // 标签头只需要图标 → 用 icon 模式（不下载页面大图）
    void loadSiteMeta(want, "icon").then((m) => {
      if (t.iconFor !== want) return;
      let changed = false;
      if (m.icon && t.icon !== m.icon) {
        t.icon = m.icon;
        changed = true;
      }
      if ((!t.title || t.title === "新标签页" || t.title === t.url) && m.title) {
        t.title = m.title;
        changed = true;
      }
      if (changed) {
        renderTabs();
        if (store.activeId === t.id) syncNav();
      }
    });
  }

  /** 标签头的小图标：有 favicon 显示图片，否则用首字回退 */
  function tabIconEl(icon: string, title: string, url: string): HTMLElement {
    const box = document.createElement("span");
    box.className = "mb-tab-icon";
    if (icon) {
      const im = document.createElement("img");
      im.src = icon;
      im.alt = "";
      im.draggable = false;
      box.appendChild(im);
    } else {
      box.classList.add("fallback");
      const s = (title && title !== "新标签页" ? title : url || "新").trim();
      box.textContent = (s[0] ?? "?").toUpperCase();
    }
    return box;
  }

  /* ---------------- 标签列表面板（>4 个标签时从左侧矩阵图标展开） ---------------- */

  let tablistPop: HTMLElement | null = null;

  function onTabListOutside(e: MouseEvent): void {
    if (!tablistPop) return;
    const n = e.target as Node;
    if (tablistPop.contains(n) || tablistBtn.contains(n)) return;
    closeTabList();
  }

  function closeTabList(): void {
    if (!tablistPop) return;
    tablistPop.remove();
    tablistPop = null;
    document.removeEventListener("mousedown", onTabListOutside, true);
    refreshViews();
  }

  function openTabList(): void {
    if (tablistPop) return;
    tablistPop = document.createElement("div");
    tablistPop.className = "mb-tablist-pop";
    tabbar.appendChild(tablistPop);
    renderTabList();
    window.setTimeout(() => document.addEventListener("mousedown", onTabListOutside, true), 0);
    refreshViews();
  }

  tablistBtn.addEventListener("click", () => {
    if (tablistPop) closeTabList();
    else openTabList();
  });

  function renderTabList(): void {
    if (!tablistPop) return;
    tablistPop.textContent = "";
    for (const t of store.tabs) {
      const row = document.createElement("div");
      row.className = "mb-tablist-row" + (t.id === store.activeId ? " active" : "");
      const title = document.createElement("span");
      title.className = "mb-tablist-title";
      title.textContent = t.title || (t.url ? t.url : "新标签页");
      title.title = t.url || "新标签页";
      const close = document.createElement("button");
      close.type = "button";
      close.className = "mb-tablist-close";
      close.title = "关闭标签页";
      close.innerHTML = '<svg viewBox="0 0 12 12" width="9" height="9"><path stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M3 3l6 6M9 3l-6 6"/></svg>';
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        void closeTab(t.id);
      });
      row.addEventListener("click", () => {
        closeTabList();
        activateTab(t.id);
      });
      row.append(tabIconEl(t.icon, t.title, t.url), title, close);
      tablistPop.appendChild(row);
    }
  }

  /* ---------------- 渲染：标签条 ---------------- */

  function renderTabs(): void {
    tabstrip.textContent = "";
    for (const t of store.tabs) {
      const el = document.createElement("div");
      el.className = "mb-tab" + (t.id === store.activeId ? " active" : "");
      const title = document.createElement("span");
      title.className = "mb-tab-title";
      title.textContent = t.title || (t.url ? t.url : "新标签页");
      title.title = t.url || "新标签页";
      const close = document.createElement("button");
      close.type = "button";
      close.className = "mb-tab-close";
      close.title = "关闭标签页";
      close.innerHTML = '<svg viewBox="0 0 12 12" width="9" height="9"><path stroke="currentColor" stroke-width="1.5" stroke-linecap="round" d="M3 3l6 6M9 3l-6 6"/></svg>';
      close.addEventListener("click", (e) => {
        e.stopPropagation();
        closeTab(t.id);
      });
      el.addEventListener("click", () => activateTab(t.id));
      el.append(tabIconEl(t.icon, t.title, t.url), title, close);
      tabstrip.appendChild(el);
    }
    // 标签超过 4 个 → 左侧出现矩阵图标（一键展开全部标签）
    tablistBtn.hidden = store.tabs.length <= 4;
    if (tablistBtn.hidden) closeTabList();
    else if (tablistPop) renderTabList();
    // 活动标签滚进可见区（容器无滚动条，仅程序化保证可见）
    const act = tabstrip.querySelector(".mb-tab.active") as HTMLElement | null;
    act?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }

  /* ---------------- 渲染：导航条 / 主页 ---------------- */

  function syncNav(): void {
    const t = activeTab();
    if (document.activeElement !== addr) {
      addr.value = t ? t.url : "";
    }
    backBtn.disabled = !t?.canBack;
    fwdBtn.disabled = !t?.canForward;
    reloadBtn.disabled = !t || !t.url;
  }

  /** 九宫格格子的站点视觉：优先页面首屏截图（占满整宽、高度按图比例），无图用 favicon，再退回首字圆标 */
  function buildDialVisual(it: MbSpeedDialItem, meta: MbSiteMeta | undefined): HTMLElement {
    // 注意：icon 模式下调用方已把 thumb 清空，这里只看 meta.thumb 是否存在即可。
    const box = document.createElement("div");
    box.className = "mb-dial-visual";
    if (meta?.thumb) {
      box.classList.add("thumb");
      const im = document.createElement("img");
      im.className = "mb-dial-thumb";
      im.src = meta.thumb;
      im.alt = "";
      im.draggable = false;
      im.addEventListener("error", () => {
        // 图片解码失败 → 回退 favicon/首字（清掉 has-thumb，否则格子仍是「图占满整宽」的布局）
        box.closest(".mb-dial-cell")?.classList.remove("has-thumb");
        box.replaceWith(buildDialIcon(it, meta));
      });
      box.appendChild(im);
      return box;
    }
    return buildDialIcon(it, meta);
  }

  function buildDialIcon(it: MbSpeedDialItem, meta: MbSiteMeta | undefined): HTMLElement {
    const box = document.createElement("div");
    box.className = "mb-dial-visual mono";
    if (meta?.icon) {
      const im = document.createElement("img");
      im.className = "mb-dial-icon";
      im.src = meta.icon;
      im.alt = "";
      im.draggable = false;
      im.addEventListener("error", () => {
        box.replaceWith(buildDialLetter(it));
      });
      box.appendChild(im);
    } else {
      return buildDialLetter(it);
    }
    return box;
  }

  function buildDialLetter(it: MbSpeedDialItem): HTMLElement {
    const box = document.createElement("div");
    box.className = "mb-dial-visual mono letter";
    box.textContent = dialLetter(it);
    box.style.setProperty("--hue", String(Math.abs([...it.url].reduce((a, c) => a + c.charCodeAt(0), 0)) % 360));
    return box;
  }

  /** 九宫格视觉来源模式（page = 抓页面缩略图 / icon = 只抓站点图标） */
  function dialVisualMode(): "page" | "icon" {
    return store.snapshot?.config.dialVisual === "icon" ? "icon" : "page";
  }

  /** 强制刷新单个九宫格（跳过缓存重抓；无论成败都重绘一次，把 ⟳ 的 spin 复位） */
  async function refreshDial(url: string): Promise<void> {
    const mode = dialVisualMode();
    try {
      await loadSiteMeta(url, mode, true);
    } finally {
      renderHome();
    }
  }

  /** 强制刷新全部九宫格（顶部左侧总刷新按钮）：覆盖全部分页的所有站点 */
  async function refreshAllDials(): Promise<void> {
    const pages = dialPages();
    const urls = pages.flat().map((it) => it.url).filter((u) => !!u);
    if (urls.length === 0) return;
    refreshAllBtn.classList.add("spin");
    const mode = dialVisualMode();
    try {
      await Promise.all(urls.map((u) => loadSiteMeta(u, mode, true)));
    } finally {
      refreshAllBtn.classList.remove("spin");
      renderHome();
    }
  }

  /* ---------------- 九宫格分页 ---------------- */

  /** 全部分页（无快照时兜底一页空页）：第 1 页固定存在，空页由后端 normalize 去掉 */
  function dialPages(): MbSpeedDialItem[][] {
    const g = store.snapshot?.config.dialGroups;
    return g && g.length > 0 ? g : [[]];
  }

  /** 页内容是否「有已保存的站点」：至少一个带网址的条目（占位空条目不算） */
  function pageHasSite(items: MbSpeedDialItem[]): boolean {
    return items.some((it) => !!it.url);
  }

  /** 当前页的 9 格数据（草稿页 = 空数组） */
  function currentDialItems(): MbSpeedDialItem[] {
    if (store.dialDraft) return [];
    return dialPages()[store.dialPage] ?? [];
  }

  /** 把页码状态钳回合法范围（配置页数变化 / 空页被后端去掉后调用） */
  function normalizePageState(): void {
    const n = dialPages().length;
    if (store.dialDraft) {
      // 草稿页永远挂在最后一个真实页之后（下标 n）；页数变了则草稿作废
      if (store.dialPage === n) return;
      store.dialDraft = false;
    }
    if (store.dialPage >= n) store.dialPage = n - 1;
    if (store.dialPage < 0) store.dialPage = 0;
  }

  /**
   * 底部页码：数字点击直达对应页；未满 9 页时末尾显示 + 新建一页。
   * 新建页要求「当前页已有保存的站点」——空页不能凭空再开一页；最多 9 页。
   */
  function renderPager(): void {
    pager.textContent = "";
    const n = dialPages().length;
    const shown = n + (store.dialDraft ? 1 : 0);
    for (let i = 0; i < shown; i++) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mb-dial-pagebtn" + (i === store.dialPage ? " active" : "");
      b.textContent = String(i + 1);
      b.title = `第 ${i + 1} 页`;
      b.addEventListener("click", () => {
        if (i === store.dialPage) return; // 已在当前页（含草稿页）→ 无动作
        store.dialDraft = false;
        store.dialPage = i;
        renderHome();
      });
      pager.appendChild(b);
    }
    // 未满 9 页：末尾 + 新建一页（草稿页已打开时不重复给 +）
    if (n < 9 && !store.dialDraft) {
      const canNew = pageHasSite(currentDialItems());
      const add = document.createElement("button");
      add.type = "button";
      add.className = "mb-dial-pagenew";
      add.textContent = "+";
      add.title = canNew ? "新建一页" : "当前页还没有保存的站点，先添加一个";
      add.disabled = !canNew;
      add.addEventListener("click", () => {
        if (!canNew) return;
        store.dialDraft = true;
        store.dialPage = dialPages().length; // 草稿页：首次保存站点时才真正落盘
        renderHome();
      });
      pager.appendChild(add);
    }
  }

  function renderHome(): void {
    const t = activeTab();
    const onHome = !t || !t.url;
    home.hidden = !onHome;
    // 右下角清除按钮只在九宫格（新标签页）上显示；离开主页时同时收起弹层
    clearFab.hidden = !onHome;
    if (!onHome) {
      closeClearPop();
      return;
    }
    normalizePageState();
    editBtn.textContent = store.dialEditing ? "完成" : "编辑";
    const items = currentDialItems();
    const mode = dialVisualMode();
    grid.textContent = "";
    for (let i = 0; i < 9; i++) {
      const it = items[i];
      const has = !!it && !!it.url;
      const cell = document.createElement("div");
      cell.className = "mb-dial-cell" + (has ? "" : " empty");
      if (it && has) {
        const key = metaKey(it.url, mode);
        const meta = metaCache.get(key);
        // 仅当没有有效缓存、且不在失败闸门/在途请求里时，才自动拉取一次（拿到后重绘）。
        // 有效缓存命中时绝不重新请求 —— 不手动点更新就不同步。
        if (!meta && !metaPending.has(key) && !metaFailed.has(key)) {
          void loadSiteMeta(it.url, mode).then((m) => {
            if (metaOk(m, mode)) renderHome();
          });
        }
        if ((mode === "page" && (meta?.thumb || meta?.icon)) || (mode === "icon" && meta?.icon)) {
          cell.classList.add("has-visual");
        }
        // 有页面缩略图：图占满整宽、高度按图比例自然撑开（布局与 favicon/首字不同）
        if (mode === "page" && meta?.thumb) {
          cell.classList.add("has-thumb");
        }
        const go = document.createElement("button");
        go.type = "button";
        go.className = "mb-dial-goto";
        go.title = it.title || it.url;
        // icon 模式下即使缓存里有 thumb 也不用（只显示图标）
        go.appendChild(buildDialVisual(it, mode === "icon" && meta ? { ...meta, thumb: "" } : meta));
        const ttl = document.createElement("span");
        ttl.className = "mb-dial-title";
        ttl.textContent = it.title || meta?.title || it.url;
        const hostLine = document.createElement("span");
        hostLine.className = "mb-dial-host";
        hostLine.textContent = hostOf(it.url);
        // 文字放进统一容器：图标/首字态居中排布；截图态（.has-thumb）整块绝对定位成底部浮层
        const metaBox = document.createElement("div");
        metaBox.className = "mb-dial-meta";
        metaBox.append(ttl, hostLine);
        go.append(metaBox);
        go.addEventListener("click", () => {
          if (store.dialEditing) {
            openDialEditor(i, it);
          } else {
            // 九宫格只在主页（空 URL 的新标签页）上显示：点击就在当前页打开，
            // 与地址栏回车同一口径（新标签页本身就是一个主页，直接把它变成目标页）。
            // 不再另建 tab —— 否则每点一次九宫格就多留一个空白主页标签。
            const cur = ensureTab();
            void navigateTab(cur, it.url);
          }
        });
        cell.appendChild(go);
        if (store.dialEditing) {
          const del = document.createElement("button");
          del.type = "button";
          del.className = "mb-dial-del";
          del.title = "删除";
          del.textContent = "×";
          del.addEventListener("click", (e) => {
            e.stopPropagation();
            void removeDial(i);
          });
          cell.appendChild(del);
        } else {
          // 单格更新按钮：hover 格子才显示，点击强制重抓该站点（跳过缓存）
          const ref = document.createElement("button");
          ref.type = "button";
          ref.className = "mb-dial-refresh";
          ref.title = "更新此站点";
          ref.textContent = "⟳";
          ref.addEventListener("click", (e) => {
            e.stopPropagation();
            ref.classList.add("spin");
            void refreshDial(it.url);
          });
          cell.appendChild(ref);
        }
      } else {
        const add = document.createElement("button");
        add.type = "button";
        add.className = "mb-dial-add";
        add.title = "添加站点";
        add.textContent = "+";
        add.addEventListener("click", () => openDialEditor(i, null));
        cell.appendChild(add);
      }
      grid.appendChild(cell);
    }
    renderPager();
  }

  /* ---------------- 拨号编辑 ---------------- */

  /** 保存/删除当前页第 index 格的站点；草稿新页在首次保存成功后才真正落盘 */
  async function saveDial(index: number, item: MbSpeedDialItem | null): Promise<void> {
    const snap = store.snapshot;
    if (!snap) return;
    const wasDraft = store.dialDraft;
    const pages: MbSpeedDialItem[][] = dialPages().map((g) => [...g]);
    if (item && wasDraft) pages.push([]); // 草稿页首次落库：追加到最后一页之后
    const page = pages[store.dialPage];
    if (!page) return;
    if (item) {
      while (page.length <= index) page.push({ title: "", url: "" });
      page[index] = item;
      page.length = Math.min(page.length, 9);
    } else {
      page.splice(index, 1);
    }
    const cfg: MbConfig = { ...snap.config, dialGroups: pages };
    try {
      store.snapshot = await api.mbConfigSet(cfg);
      if (item && wasDraft) store.dialDraft = false; // 落盘成功才离开草稿态（失败可重试）
      // 后端 normalize 会去掉空页（第 1 页除外）→ 页码可能越界，renderHome 内会钳回
      renderHome();
    } catch (e) {
      toast(`保存失败: ${e}`, true);
    }
  }

  async function removeDial(index: number): Promise<void> {
    await saveDial(index, null);
  }

  function openDialEditor(index: number, existing: MbSpeedDialItem | null): void {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal small confirm mb-dial-modal">
        <h3>${existing ? "编辑站点" : "添加站点"}</h3>
        <label class="mb-field"><span>标题</span><input class="mb-in-title" type="text" spellcheck="false" autocomplete="off" placeholder="例如 GitHub"></label>
        <label class="mb-field"><span>网址</span><input class="mb-in-url" type="text" spellcheck="false" autocomplete="off" placeholder="https://github.com"></label>
        <div class="modal-actions center">
          <button class="btn primary" data-act="ok">保存</button>
          <button class="btn" data-act="cancel">取消</button>
        </div>
      </div>`;
    const inTitle = overlay.querySelector(".mb-in-title") as HTMLInputElement;
    const inUrl = overlay.querySelector(".mb-in-url") as HTMLInputElement;
    inTitle.value = existing?.title ?? "";
    inUrl.value = existing?.url ?? "";
    const done = (ok: boolean) => {
      overlay.remove();
      if (!ok) return;
      const url = inUrl.value.trim();
      if (!url) return;
      void saveDial(index, { title: inTitle.value.trim(), url });
    };
    overlay.querySelector('[data-act="ok"]')!.addEventListener("click", () => done(true));
    overlay.querySelector('[data-act="cancel"]')!.addEventListener("click", () => done(false));
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) done(false);
    });
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        e.preventDefault();
        done(true);
      } else if (e.key === "Escape") {
        e.preventDefault();
        done(false);
      }
    });
    document.body.appendChild(overlay);
    refreshViews();
    (existing ? inUrl : inTitle).focus();
  }

  /* ---------------- 设置弹窗 ---------------- */

  function openSettings(): void {
    const snap = store.snapshot;
    if (!snap) return;
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal mb-settings">
        <h3>迷你浏览器设置</h3>
        <div class="mb-set-body">
        <section class="mb-set-sec">
          <h4>默认主页</h4>
          <div class="mb-set-row">
            <label class="mb-radio"><input type="radio" name="mb-home" value="speedDial"> 快速拨号</label>
            <label class="mb-radio"><input type="radio" name="mb-home" value="url"> 指定网址</label>
          </div>
          <input class="mb-set-input mb-home-url" type="text" spellcheck="false" placeholder="https://example.com" />
        </section>
        <section class="mb-set-sec">
          <h4>默认搜索</h4>
          <div class="mb-set-row">
            <select class="mb-set-input mb-search-engine">
              <option value="bing">Bing</option>
              <option value="baidu">百度</option>
              <option value="google">Google</option>
              <option value="ddg">DuckDuckGo</option>
              <option value="custom">自定义</option>
            </select>
          </div>
          <input class="mb-set-input mb-search-tpl" type="text" spellcheck="false" placeholder="https://example.com/search?q={q}" />
          <div class="mb-hint">用 {q} 表示搜索词位置</div>
        </section>
        <section class="mb-set-sec">
          <h4>设备模式</h4>
          <div class="mb-set-row">
            <label class="mb-radio"><input type="radio" name="mb-device" value="pc"> PC</label>
            <label class="mb-radio"><input type="radio" name="mb-device" value="mobile"> 手机</label>
          </div>
          <div class="mb-hint">手机模式使用移动端 UA，站点下发移动版页面（切换后已打开页面会自动刷新）</div>
        </section>
        <section class="mb-set-sec">
          <h4>九宫格视觉</h4>
          <div class="mb-set-row">
            <label class="mb-radio"><input type="radio" name="mb-dial-visual" value="page"> 页面缩略图</label>
            <label class="mb-radio"><input type="radio" name="mb-dial-visual" value="icon"> 站点图标</label>
          </div>
          <div class="mb-hint">页面缩略图用隐藏浏览器截取站点真实首屏并缓存（无则回退图标）；站点图标只抓 favicon、更省流量。图标/缩略图只在首次抓取与手动点更新时拉取</div>
        </section>
        <section class="mb-set-sec mb-data-sec">
          <h4>清除浏览数据</h4>
          <div class="mb-data-summary">正在读取数据占用…</div>
          <div class="mb-data-simple">
            <select class="mb-set-input mb-data-range" title="时间范围只对缓存生效">
              <option value="0">全部时间</option>
              <option value="1">最近 1 小时</option>
              <option value="24">最近 24 小时</option>
              <option value="168">最近 7 天</option>
              <option value="672">最近 4 周</option>
            </select>
            <button type="button" class="btn tiny primary mb-data-quick">清除缓存</button>
          </div>
          <details class="mb-data-more">
            <summary>深度清理（Cookie / localStorage / IndexedDB…）</summary>
            <div class="mb-data-kinds"></div>
            <div class="mb-idb-block" hidden>
              <div class="mb-idb-head">
                <span class="mb-idb-title">IndexedDB 站点</span>
                <button type="button" class="btn tiny mb-idb-all">全选</button>
                <button type="button" class="btn tiny mb-idb-none">全不选</button>
              </div>
              <div class="mb-idb-sites"></div>
            </div>
            <div class="mb-data-warn">Cookie、localStorage、IndexedDB 可能保存登录态与 token，清除后需要重新登录。</div>
            <div class="mb-data-runrow">
              <button type="button" class="btn tiny primary mb-data-run">清除所选数据</button>
            </div>
          </details>
          <div class="mb-data-fallback" hidden>
            <div class="mb-set-row">
              <button type="button" class="btn tiny mb-data-clear-cookies">清除 Cookie</button>
              <button type="button" class="btn tiny primary mb-data-clear-all">清除全部浏览数据</button>
            </div>
            <div class="mb-hint">当前平台只提供整体清理接口：清除全部会同时清掉 Cookie、localStorage 与 IndexedDB，请谨慎操作。</div>
          </div>
          <div class="mb-hint">「清除缓存」只清临时网页缓存（体积最大，不影响登录）。时间范围只对缓存 / 其他站点数据生效；Cookie 与存储类数据总是整体清除。</div>
        </section>
        <section class="mb-set-sec">
          <h4>广告过滤</h4>
          <label class="mb-check"><input type="checkbox" class="mb-adblock-enabled"> 启用广告过滤</label>
          <div class="mb-filter-status"></div>
          <div class="mb-lists"></div>
          <div class="mb-set-row mb-list-addrow">
            <input class="mb-set-input mb-list-src" type="text" spellcheck="false" placeholder="列表地址（URL 或本地文件路径）" />
            <button type="button" class="btn tiny mb-list-add">添加</button>
            <button type="button" class="btn tiny mb-lists-update">立即更新</button>
            <button type="button" class="btn tiny mb-filter-rebuild" title="按当前启用的列表重新编译规则集（后台执行，不阻塞界面）">重新编译</button>
          </div>
          <div class="mb-hint">更新与重编译均为手动：点「立即更新」拉取列表、点「重新编译」重建规则集（后台执行，完成后自动生效）。启动只从编译缓存加载，不自动联网更新</div>
        </section>
        </div>
        <div class="modal-actions">
          <button class="btn primary" data-act="close">关闭</button>
        </div>
      </div>`;
    const q = <T extends HTMLElement>(s: string) => overlay.querySelector(s) as T;
    const homeUrl = q<HTMLInputElement>(".mb-home-url");
    const searchEngine = q<HTMLSelectElement>(".mb-search-engine");
    const searchTpl = q<HTMLInputElement>(".mb-search-tpl");
    const adblock = q<HTMLInputElement>(".mb-adblock-enabled");
    const deviceRadios = overlay.querySelectorAll<HTMLInputElement>('input[name="mb-device"]');
    const dialVisualRadios = overlay.querySelectorAll<HTMLInputElement>('input[name="mb-dial-visual"]');
    const filterStatus = q<HTMLElement>(".mb-filter-status");
    const listsBox = q<HTMLElement>(".mb-lists");
    const listSrc = q<HTMLInputElement>(".mb-list-src");

    /* ---- 清除浏览数据 ---- */
    const dataSummary = q<HTMLElement>(".mb-data-summary");
    const dataRange = q<HTMLSelectElement>(".mb-data-range");
    const dataQuick = q<HTMLButtonElement>(".mb-data-quick");
    const dataMore = q<HTMLDetailsElement>(".mb-data-more");
    const dataKinds = q<HTMLElement>(".mb-data-kinds");
    const idbBlock = q<HTMLElement>(".mb-idb-block");
    const idbSitesBox = q<HTMLElement>(".mb-idb-sites");
    const idbAll = q<HTMLButtonElement>(".mb-idb-all");
    const idbNone = q<HTMLButtonElement>(".mb-idb-none");
    const dataRun = q<HTMLButtonElement>(".mb-data-run");
    const dataFallback = q<HTMLElement>(".mb-data-fallback");
    const dataClearCookies = q<HTMLButtonElement>(".mb-data-clear-cookies");
    const dataClearAll = q<HTMLButtonElement>(".mb-data-clear-all");
    // 深度清理的勾选状态（overview 返回后重建；只由用户动作改写）
    const dataSel = {
      ov: null as MbDataOverview | null,
      kinds: new Set<MbDataKind>(["cache"]),
      idbSites: new Set<string>(),
      sites: [] as MbDataSite[],
      granular: true,
    };
    const KIND_LABEL: { k: MbDataKind; label: string; hint: string; danger?: boolean }[] = [
      { k: "cache", label: "缓存", hint: "网页资源临时缓存（图片/脚本/样式等），体积最大，不清登录态" },
      { k: "other", label: "其他站点数据", hint: "sessionStorage、Service Worker、HSTS、DOM 缓存等" },
      { k: "cookies", label: "Cookie", hint: "登录态常存于此，清除后多数站点需要重新登录", danger: true },
      { k: "localstorage", label: "localStorage", hint: "站点本地键值存储，常存 token；清除后可能需要重新登录", danger: true },
      { k: "indexeddb", label: "IndexedDB", hint: "站点本地数据库；可展开按站点逐一选择", danger: true },
    ];
    const kindBytes = (k: MbDataKind, ov: MbDataOverview): number => {
      switch (k) {
        case "cache": return ov.cacheBytes;
        case "cookies": return ov.cookieBytes;
        case "localstorage": return ov.localStorageBytes;
        case "indexeddb": return ov.indexedDbBytes;
        case "other": return ov.otherBytes;
      }
    };
    const selectedIdbSites = (): string[] => {
      // 只返回「仍存在于当前站点列表」的已勾选项
      return dataSel.sites
        .filter((s) => s.indexedDb > 0 && dataSel.idbSites.has(s.site))
        .map((s) => s.site);
    };
    const renderIdbSites = () => {
      idbSitesBox.textContent = "";
      const sites = dataSel.sites.filter((s) => s.indexedDb > 0).sort((a, b) => b.indexedDb - a.indexedDb);
      if (sites.length === 0) {
        const e = document.createElement("div");
        e.className = "mb-hint";
        e.textContent = "没有 IndexedDB 数据";
        idbSitesBox.appendChild(e);
        return;
      }
      for (const s of sites) {
        const row = document.createElement("label");
        row.className = "mb-idb-row";
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.checked = dataSel.idbSites.has(s.site);
        chk.addEventListener("change", () => {
          if (chk.checked) dataSel.idbSites.add(s.site);
          else dataSel.idbSites.delete(s.site);
        });
        const name = document.createElement("span");
        name.className = "mb-idb-name";
        name.textContent = s.site;
        name.title = s.site;
        const size = document.createElement("span");
        size.className = "mb-idb-size";
        size.textContent = formatSize(s.indexedDb);
        row.append(chk, name, size);
        idbSitesBox.appendChild(row);
      }
    };
    const renderDataKinds = () => {
      dataKinds.textContent = "";
      const ov = dataSel.ov;
      if (!ov) return;
      for (const it of KIND_LABEL) {
        const row = document.createElement("label");
        row.className = "mb-data-kind" + (it.danger ? " danger" : "");
        const chk = document.createElement("input");
        chk.type = "checkbox";
        chk.checked = dataSel.kinds.has(it.k);
        const name = document.createElement("span");
        name.className = "mb-data-kind-name";
        name.textContent = it.label;
        const size = document.createElement("span");
        size.className = "mb-data-kind-size";
        size.textContent = it.k === "cookies" ? `${ov.cookieSites} 个站点` : formatSize(kindBytes(it.k, ov));
        chk.addEventListener("change", () => {
          if (chk.checked) dataSel.kinds.add(it.k);
          else dataSel.kinds.delete(it.k);
          if (it.k === "indexeddb") idbBlock.hidden = !chk.checked;
        });
        const hint = document.createElement("div");
        hint.className = "mb-data-kind-hint";
        hint.textContent = it.hint;
        row.append(chk, name, size, hint);
        dataKinds.appendChild(row);
      }
      idbBlock.hidden = !dataSel.kinds.has("indexeddb");
    };
    const loadDataOverview = async (keepSel = false) => {
      try {
        const ov = await api.mbDataOverview();
        dataSel.ov = ov;
        if (!ov.granular) {
          dataSel.granular = false;
          dataSummary.textContent = "当前平台只提供整体清理，无法列出各站点占用。";
          dataMore.hidden = true;
          dataRange.hidden = true;
          dataQuick.hidden = true;
          dataFallback.hidden = false;
          return;
        }
        dataSel.granular = true;
        dataSummary.textContent =
          `缓存 ${formatSize(ov.cacheBytes)} · Cookie ${ov.cookieSites} 个站点 · ` +
          `localStorage ${formatSize(ov.localStorageBytes)} · IndexedDB ${formatSize(ov.indexedDbBytes)}` +
          (ov.otherBytes > 0 ? ` · 其他 ${formatSize(ov.otherBytes)}` : "");
        dataSel.sites = ov.sites;
        if (!keepSel) dataSel.idbSites.clear(); // 默认不勾选任何 IndexedDB 站点（需用户主动勾选才清）
        // 若之前勾选的站点已不存在（已被清掉），从勾选集里剔除
        const alive = new Set(ov.sites.filter((s) => s.indexedDb > 0).map((s) => s.site));
        for (const name of [...dataSel.idbSites]) {
          if (!alive.has(name)) dataSel.idbSites.delete(name);
        }
        renderDataKinds();
        renderIdbSites();
      } catch (e) {
        dataSummary.textContent = `读取数据占用失败: ${e}`;
        dataSummary.classList.add("error");
      }
    };
    const runClear = async (kinds: MbDataKind[], hours: number, idbSites: string[]) => {
      try {
        const r = await api.mbDataClear({ kinds, hours, idbSites });
        const parts = [`已清除 ${formatSize(r.freedBytes)}`];
        for (const n of r.notes) parts.push(n);
        toast(parts.join("；"));
        await loadDataOverview(true);
      } catch (e) {
        toast(String(e), true);
      }
    };
    // 快速清除缓存：默认路径 —— 只清缓存（+ 时间范围），不碰 Cookie/localStorage/IndexedDB
    dataQuick.addEventListener("click", () => {
      void runClear(["cache"], Number(dataRange.value) || 0, []);
    });
    idbAll.addEventListener("click", () => {
      for (const s of dataSel.sites) if (s.indexedDb > 0) dataSel.idbSites.add(s.site);
      renderIdbSites();
    });
    idbNone.addEventListener("click", () => {
      dataSel.idbSites.clear();
      renderIdbSites();
    });
    dataRun.addEventListener("click", () => {
      const kinds = KIND_LABEL.map((x) => x.k).filter((k) => dataSel.kinds.has(k));
      if (kinds.length === 0) {
        toast("请至少选择一项要清理的数据", true);
        return;
      }
      const deep = kinds.some((k) => ["cookies", "localstorage", "indexeddb"].includes(k));
      let idbSites: string[] = [];
      if (dataSel.kinds.has("indexeddb")) {
        idbSites = selectedIdbSites();
        if (idbSites.length === 0) {
          toast("已勾选 IndexedDB，但未选择任何站点", true);
          return;
        }
      }
      const hours = Number(dataRange.value) || 0;
      const names = kinds.map((k) => KIND_LABEL.find((x) => x.k === k)!.label).join("、");
      const doRun = async () => {
        const ok = await confirmDialog(
          "清除浏览数据",
          `将清除：${names}${hours > 0 ? `（最近 ${hours} 小时）` : "（全部时间）"}。` +
            (deep ? "\nCookie / 存储类数据清除后，相关站点可能需要重新登录。" : ""),
        );
        if (!ok) return;
        await runClear(kinds, hours, idbSites);
      };
      void doRun();
    });
    // 非 Linux 平台兜底按钮：只做 Tauri 跨平台提供的整体清理
    dataClearCookies.addEventListener("click", async () => {
      const ok = await confirmDialog("清除 Cookie", "将清除全部 Cookie，相关站点可能需要重新登录。");
      if (ok) void runClear(["cookies"], 0, []);
    });
    dataClearAll.addEventListener("click", async () => {
      const ok = await confirmDialog(
        "清除全部浏览数据",
        "当前平台只提供整体清理：将清除 Cookie、localStorage、IndexedDB 与缓存，所有站点都需要重新登录。确定继续吗？",
      );
      if (ok) void runClear(["cache", "cookies", "localstorage", "indexeddb", "other"], 0, []);
    });

    const fill = () => {
      const s = store.snapshot!;
      const c = s.config;
      (overlay.querySelector(`input[name="mb-home"][value="${c.homeMode}"]`) as HTMLInputElement).checked = true;
      homeUrl.value = c.homeUrl;
      homeUrl.disabled = c.homeMode !== "url";
      searchEngine.value = c.searchEngine;
      searchTpl.value = c.searchTemplate;
      searchTpl.disabled = c.searchEngine !== "custom";
      adblock.checked = c.adblockEnabled;
      deviceRadios.forEach((r) => {
        r.checked = r.value === (c.deviceMode === "mobile" ? "mobile" : "pc");
      });
      dialVisualRadios.forEach((r) => {
        r.checked = r.value === (c.dialVisual === "icon" ? "icon" : "page");
      });
      const f = s.filter;
      filterStatus.textContent = !c.adblockEnabled
        ? "已关闭"
        : f.compiling
          ? "正在后台编译规则集…（不阻塞界面，完成后自动生效）"
          : f.error
            ? `编译失败：${f.error}`
            : f.compiled
              ? `已生效：${f.rules} 条规则（跳过 ${f.skipped} 条不支持的语法）`
              : "尚未编译（点「重新编译」手动编译）";
      filterStatus.classList.toggle("error", !f.compiling && !!f.error);
      listsBox.textContent = "";
      for (const l of s.lists) renderList(l);
    };

    const fmtTime = (sec: number) => (sec > 0 ? new Date(sec * 1000).toLocaleString() : "从未");
    const renderList = (l: MbList) => {
      const row = document.createElement("div");
      row.className = "mb-list-row";
      const chk = document.createElement("input");
      chk.type = "checkbox";
      chk.checked = l.enabled;
      chk.addEventListener("change", () => void mutate(() => api.mbListToggle(l.id, chk.checked)));
      const info = document.createElement("div");
      info.className = "mb-list-info";
      const ttl = document.createElement("div");
      ttl.className = "mb-list-title";
      ttl.textContent = l.title + (l.builtin ? "（内建）" : "");
      const meta = document.createElement("div");
      meta.className = "mb-list-meta";
      meta.textContent = `${l.rules} 条 · 跳过 ${l.skipped} · 更新于 ${fmtTime(l.lastUpdated)}${l.error ? ` · 失败：${l.error}` : ""}`;
      meta.classList.toggle("error", !!l.error);
      info.append(ttl, meta);
      row.append(chk, info);
      if (!l.builtin) {
        const del = document.createElement("button");
        del.type = "button";
        del.className = "btn tiny mb-list-del";
        del.textContent = "删除";
        del.addEventListener("click", () => void mutate(() => api.mbListRemove(l.id)));
        row.appendChild(del);
      }
      listsBox.appendChild(row);
    };

    const mutate = async (fn: () => Promise<MbSnapshot>) => {
      try {
        store.snapshot = await fn();
        fill();
        renderHome();
      } catch (e) {
        toast(String(e), true);
      }
    };

    // 后台过滤任务（编译/更新）完成时后端会 emit mb-updated → 若设置弹窗开着就实时刷新状态。
    // 用模块级回调挂接（弹窗关闭时在关闭动作里清掉），避免依赖 DOM 观察。
    settingsRefresh = fill;

    overlay.querySelectorAll<HTMLInputElement>('input[name="mb-home"]').forEach((r) =>
      r.addEventListener("change", () => {
        homeUrl.disabled = r.value !== "url" || !r.checked;
      }),
    );
    searchEngine.addEventListener("change", () => {
      searchTpl.disabled = searchEngine.value !== "custom";
    });
    overlay.querySelector(".mb-list-add")!.addEventListener("click", () =>
      void mutate(async () => {
        const r = await api.mbListAdd(listSrc.value);
        listSrc.value = "";
        return r;
      }),
    );
    overlay.querySelector(".mb-lists-update")!.addEventListener("click", () =>
      void mutate(() => api.mbListsUpdate(true)),
    );
    overlay.querySelector(".mb-filter-rebuild")!.addEventListener("click", () =>
      void mutate(() => api.mbFilterRebuild()),
    );
    overlay.querySelector('[data-act="close"]')!.addEventListener("click", () => {
      const chosen = (overlay.querySelector('input[name="mb-home"]:checked') as HTMLInputElement)?.value;
      const device = (overlay.querySelector('input[name="mb-device"]:checked') as HTMLInputElement)?.value;
      const dialVisual = (overlay.querySelector('input[name="mb-dial-visual"]:checked') as HTMLInputElement)?.value;
      const cfg2: MbConfig = {
        ...store.snapshot!.config,
        homeMode: chosen === "url" ? "url" : "speedDial",
        homeUrl: homeUrl.value.trim(),
        searchEngine: searchEngine.value as MbConfig["searchEngine"],
        searchTemplate: searchTpl.value.trim() || "https://www.bing.com/search?q={q}",
        adblockEnabled: adblock.checked,
        deviceMode: device === "mobile" ? "mobile" : "pc",
        dialVisual: dialVisual === "icon" ? "icon" : "page",
      };
      overlay.remove();
      settingsRefresh = null;
      refreshViews();
      void mutate(() => api.mbConfigSet(cfg2));
    });
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) overlay.querySelector<HTMLButtonElement>('[data-act="close"]')?.click();
    });
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") overlay.querySelector<HTMLButtonElement>('[data-act="close"]')?.click();
    });
    document.body.appendChild(overlay);
    fill();
    // 清除浏览数据：打开设置时异步读一次占用概览（不阻塞弹窗显示）
    dataSel.idbSites.clear(); // 默认不勾选任何 IndexedDB 站点（需用户主动勾选才清）
    dataSel.kinds = new Set<MbDataKind>(["cache"]);
    void loadDataOverview(false);
    refreshViews();
  }

  /* ---------------- WebView 生命周期 ---------------- */

  function viewportRect(): { x: number; y: number; w: number; h: number } | null {
    const r = viewport.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return null;
    return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height) };
  }

  let lastBounds = "";
  let lastShown: string | null = null;
  /** 可见时应显示的 tab id（活动 tab 有已创建的 view 且非主页时） */
  function desiredShown(): string | null {
    const t = activeTab();
    if (!t || !t.hasView || !t.url) return null;
    if (ctx.editing || overlayOpen() || !widgetVisible()) return null;
    return t.id;
  }

  function syncBounds(force = false): void {
    const want = lastShown;
    if (!want) return;
    const t = store.tabs.find((x) => x.id === want);
    if (!t || !t.hasView) return;
    const r = viewportRect();
    if (!r) return;
    const key = `${t.id}:${r.x},${r.y},${r.w},${r.h}`;
    if (!force && key === lastBounds) return;
    lastBounds = key;
    void api.mbViewBounds(t.id, r.x, r.y, r.w, r.h).catch(() => {});
  }

  function overlayOpen(): boolean {
    return !!document.querySelector(".modal-overlay, .ctx-menu, .mb-tablist-pop");
  }

  function widgetVisible(): boolean {
    const r = root.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) return false;
    const cs = getComputedStyle(root);
    return cs.visibility !== "hidden";
  }

  /**
   * 把原生 webview 的显隐对齐到 desiredShown()。
   * 隐藏是幂等的（重复调用安全）；切换活动 tab 时先隐藏旧的、再显示新的。
   */
  function syncVisibility(): void {
    const want = desiredShown();
    if (lastShown !== want) {
      if (lastShown) {
        const old = lastShown;
        lastShown = null;
        if (old !== want) void api.mbViewHide(old).catch(() => {});
      }
      if (want) {
        const r = viewportRect();
        if (!r) return;
        lastShown = want;
        lastBounds = `${want}:${r.x},${r.y},${r.w},${r.h}`;
        void api
          .mbViewBounds(want, r.x, r.y, r.w, r.h)
          .then(() => api.mbViewShow(want))
          .catch(() => {});
      }
      return;
    }
    // 同一个 want：只需同步几何
    if (want) syncBounds();
  }

  /* ---------------- 放大浮层（透明玻璃背景 + 82vw × 86vh 舞台） ---------------- */

  let expandOverlay: HTMLElement | null = null;

  /** 是否有任何标签页已打开页面（有 URL —— 含后台标签页；主页/新标签页不算） */
  function hasOpenPage(): boolean {
    return store.tabs.some((t) => !!t.url);
  }

  /** 放大态还原（「关闭」放大）的入口：已打开页面时先确认，未打开页面直接还原。
   *  所有还原路径（放大按钮、点遮罩、Esc）都走这里，保证判据只在一处。 */
  async function requestCollapse(): Promise<void> {
    if (!store.expanded) return;
    if (hasOpenPage()) {
      const ok = await confirmDialog(
        "还原迷你浏览器",
        "当前已打开页面，还原后页面会回到侧栏的小窗口。确定还原吗？",
      );
      if (!ok) return;
    }
    setExpanded(false);
  }

  function setExpanded(on: boolean): void {
    if (store.expanded === on) return;
    store.expanded = on;
    if (on) {
      const ov = document.createElement("div");
      ov.className = "mb-expand-overlay";
      ov.tabIndex = -1;
      const stage = document.createElement("div");
      stage.className = "mb-expand-stage";
      ov.appendChild(stage);
      ov.addEventListener("mousedown", (e) => {
        // 点遮罩空白还原：与放大按钮同一判据（已打开页面要确认）
        if (e.target === ov) void requestCollapse();
      });
      ov.addEventListener("keydown", (e) => {
        const el = e.target as HTMLElement | null;
        if (e.key === "Escape" && !el?.closest?.("input")) {
          e.preventDefault();
          void requestCollapse();
        }
      });
      // 把整棵组件 DOM 搬进舞台：所有事件、状态、已建好的子 webview 引用原样有效
      stage.appendChild(root);
      document.body.appendChild(ov);
      expandOverlay = ov;
      expandBtn.title = "还原";
      expandBtn.classList.add("active");
      ov.focus();
      refreshViews();
      requestAnimationFrame(() => refreshViews());
    } else {
      host.appendChild(root);
      expandOverlay?.remove();
      expandOverlay = null;
      expandBtn.title = "放大";
      expandBtn.classList.remove("active");
      refreshViews();
      requestAnimationFrame(() => refreshViews());
    }
  }

  /** 立即重新计算并同步显隐 + 边界（tab 切换 / 地址变化 / 弹窗开合后调用） */
  function refreshViews(): void {
    // ⚠ 不能在 syncVisibility 前把 lastShown 置空：syncVisibility 靠「lastShown !== want」判断
    // 是否隐藏旧 webview；若先置空且 want 也为 null，二者相等，旧原生控件不会被隐藏 ——
    // 表现为新建标签页（无 URL 的主页）或切回主页 tab 时，上一个页面仍盖在主页 DOM 之上。
    const prev = lastShown;
    syncVisibility();
    // 仍在显示同一视图（放大/还原等）时强制重算一次几何
    if (prev && lastShown === prev) syncBounds(true);
  }

  async function closeTab(id: string): Promise<void> {
    const idx = store.tabs.findIndex((t) => t.id === id);
    if (idx < 0) return;
    const t = store.tabs[idx]!;
    if (t.hasView) {
      if (lastShown === t.id) lastShown = null;
      await api.mbViewClose(t.id).catch(() => {});
    }
    store.tabs.splice(idx, 1);
    if (store.activeId === id) {
      const next = store.tabs[Math.min(idx, store.tabs.length - 1)];
      store.activeId = next ? next.id : null;
    }
    if (store.tabs.length === 0) {
      addTab();
    }
    renderTabs();
    syncNav();
    renderHome();
    refreshViews();
  }

  function addTab(startUrl = ""): MbTab {
    // 上限 30（用户裁定）：每个 tab 是一个真实 WebView
    if (store.tabs.length >= 30) {
      toast("标签页已达上限 30 个", true);
      const t = activeTab();
      if (t) return t;
    }
    const t: MbTab = newTab();
    store.tabs.push(t);
    store.activeId = t.id;
    renderTabs();
    syncNav();
    renderHome();
    if (startUrl) void navigateTab(t, startUrl);
    return t;
  }

  /** 新建标签页：始终建新 tab、切过去、显示新主页（homeMode=url 时直接进入主页网址） */
  function openTab(): void {
    const t = addTab();
    const cfg = store.snapshot?.config;
    const home = cfg ? defaultHomeUrl(cfg) : "";
    if (home) {
      void navigateTab(t, home);
    } else {
      addr.focus();
    }
    refreshViews();
  }

  function activateTab(id: string): void {
    if (store.activeId === id) return;
    store.activeId = id;
    renderTabs();
    syncNav();
    renderHome();
    // 重挂载后旧 webview 已被销毁：切到有地址但无 view 的 tab 时重新创建并加载
    const t = store.tabs.find((x) => x.id === id);
    if (t && t.url && !t.hasView) {
      void navigateTab(t, t.url);
      return;
    }
    refreshViews();
  }

  async function navigateTab(t: MbTab, rawUrl: string): Promise<void> {
    const cfg = store.snapshot?.config ?? ({ searchTemplate: "https://www.bing.com/search?q={q}" } as MbConfig);
    const url = normalizeInputToUrl(rawUrl, cfg);
    if (!url) return;
    // 先落 url：ensureViewForTab 里的 desiredShown() 依赖它（否则新建的 view 会被误隐藏）
    t.url = url;
    t.title = t.title && t.title !== "新标签页" ? t.title : url;
    ensureTabMeta(t);
    const res = await ensureViewForTab(t, url);
    if (!res) {
      t.url = "";
      return;
    }
    // 新建时 mb_view_create 已直接导航到 url；已有 view 才需要再 navigate
    if (!res.created) {
      await api.mbViewNavigate(t.id, url).catch((e) => toast(String(e), true));
    }
    if (store.activeId === t.id) {
      renderTabs();
      syncNav();
      renderHome();
      refreshViews();
    }
  }

  async function ensureViewForTab(t: MbTab, startUrl: string): Promise<{ created: boolean } | null> {
    if (t.hasView) return { created: false };
    const r = viewportRect();
    if (!r) return null;
    try {
      // 先建在视口矩形处并直接导航到目标 URL（首屏不经过 about:blank，避免白闪/双请求）
      await api.mbViewCreate(t.id, startUrl, r.x, r.y, r.w, r.h);
      t.hasView = true;
      // 原生控件创建默认可见：非当前应显示的 tab（后台 tab 恢复 / 非活动 tab 预建）立即隐藏，
      // 否则它会盖在主页面 DOM 之上直到下一次 syncVisibility。
      if (desiredShown() !== t.id) {
        void api.mbViewHide(t.id).catch(() => {});
      }
      return { created: true };
    } catch (e) {
      toast(`打开内嵌页面失败: ${e}`, true);
      return null;
    }
  }

  /* ---------------- 事件 ---------------- */

  // 模块级事件只订阅一次；每次挂载把新实例的处理器登记到这里（旧实例 dispose 时清空）。
  // 不这样做的话，侧栏编辑态重建组件后，事件仍回调到已销毁的旧闭包。
  const mine = {
    onState: (p: MbStateEvent) => {
      const t = store.tabs.find((x) => x.id === p.id);
      if (!t) return;
      if (p.url !== undefined && p.url && p.url.startsWith("http")) t.url = p.url;
      if (p.title !== undefined && p.title) t.title = p.title;
      if (p.loading !== undefined) t.loading = p.loading;
      ensureTabMeta(t);
      renderTabs();
      if (store.activeId === t.id) syncNav();
    },
    onNewTab: (url: string) => addTabWithUrl(url),
    onUpdated: (snap: MbSnapshot) => {
      store.snapshot = snap;
      renderHome();
      // 设置弹窗开着时同步刷新过滤状态/列表（后台编译完成后自动更新文案）
      settingsRefresh?.();
    },
  };
  currentHandlers = mine;
  wireEvents();

  function addTabWithUrl(url: string): void {
    const t = store.tabs[store.tabs.length - 1];
    if (t && !t.url) {
      store.activeId = t.id;
      renderTabs();
      void navigateTab(t, url);
    } else {
      addTab(url);
    }
  }

  /* ---------------- 交互绑定 ---------------- */

  addr.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const v = addr.value.trim();
      if (!v) return;
      // 一律在当前标签内打开：新标签页本身就是一个主页，这里直接把它变成目标页
      // （用户裁定：搜索/输入网址「直接在当前页面展示」就是新标签页的样式）。
      const cur = ensureTab();
      void navigateTab(cur, v);
      addr.blur();
    } else if (e.key === "Escape") {
      addr.blur();
      syncNav();
    }
  });
  addr.addEventListener("focus", () => addr.select());

  expandBtn.addEventListener("click", () => {
    if (!store.expanded) {
      setExpanded(true);
      return;
    }
    // 还原（「关闭」放大）：已打开页面先确认，未打开页面直接还原
    void requestCollapse();
  });

  backBtn.addEventListener("click", () => {
    const t = activeTab();
    if (!t || !t.hasView) return;
    void api.mbViewBack(t.id).catch(() => {});
    window.setTimeout(() => void refreshState(t), 240);
  });
  fwdBtn.addEventListener("click", () => {
    const t = activeTab();
    if (!t || !t.hasView) return;
    void api.mbViewForward(t.id).catch(() => {});
    window.setTimeout(() => void refreshState(t), 240);
  });
  reloadBtn.addEventListener("click", () => {
    const t = activeTab();
    if (!t || !t.hasView) return;
    void api.mbViewReload(t.id).catch(() => {});
  });
  gearBtn.addEventListener("click", () => {
    if (!store.snapshot) {
      toast("正在加载配置，请稍候", true);
      return;
    }
    openSettings();
  });

  async function refreshState(t: MbTab): Promise<void> {
    try {
      const st = await api.mbViewState(t.id);
      t.canBack = st.canBack;
      t.canForward = st.canForward;
      if (st.url) t.url = st.url;
      if (st.title) t.title = st.title;
      t.loading = st.loading;
      renderTabs();
      if (store.activeId === t.id) syncNav();
    } catch {
      /* 页面已关闭等 */
    }
  }

  /* ---------------- 几何 / 可见性监听 ---------------- */

  let raf = 0;
  const schedule = () => {
    if (raf) return;
    raf = requestAnimationFrame(() => {
      raf = 0;
      syncBounds();
      syncVisibility();
    });
  };
  const ro = new ResizeObserver(schedule);
  ro.observe(viewport);
  window.addEventListener("resize", schedule);
  document.addEventListener("scroll", schedule, true);
  const io = new IntersectionObserver(schedule);
  io.observe(viewport);

  // 模态 / 菜单出现时隐藏原生控件
  const mo = new MutationObserver(schedule);
  mo.observe(document.body, { childList: true });

  // 侧栏块内容变化（如折叠/展开）
  const mo2 = new MutationObserver(schedule);
  mo2.observe(root, { attributes: true, subtree: true, childList: true });

  /* ---------------- 启动 ---------------- */

  ensureTab();
  wireEvents();
  renderTabs();
  syncNav();
  renderHome();
  void api
    .mbBoot()
    .then((snap) => {
      store.snapshot = snap;
      renderHome();
      // 重挂载恢复：dispose 时已关闭全部原生 webview；有地址的 tab 重新创建并加载
      for (const tab of store.tabs) {
        if (tab.url) void navigateTab(tab, tab.url);
      }
      // 若默认主页是「指定网址」且当前是空主页 → 直接加载
      const t = activeTab();
      if (t && !t.url && snap.config.homeMode === "url" && snap.config.homeUrl.trim()) {
        void navigateTab(t, snap.config.homeUrl.trim());
      }
    })
    .catch((e) => toast(`迷你浏览器初始化失败: ${e}`, true));

  // 初始（可能尚未拿到 snapshot）也同步一次
  requestAnimationFrame(() => refreshViews());

  return {
    dispose() {
      ro.disconnect();
      io.disconnect();
      mo.disconnect();
      mo2.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("scroll", schedule, true);
      if (raf) cancelAnimationFrame(raf);
      // 关闭所有原生 webview，避免残留孤儿控件
      for (const t of store.tabs) {
        if (t.hasView) {
          void api.mbViewClose(t.id).catch(() => {});
          t.hasView = false;
        }
      }
      lastShown = null;
      if (currentHandlers === mine) currentHandlers = null;
      closeClearPop();
      store.expanded = false;
      expandOverlay?.remove();
      expandOverlay = null;
      root.remove();
    },
  };
}

/* ---------------- 小工具 ---------------- */

function iconBtn(cls: string, title: string, svgInner: string): HTMLButtonElement {
  const b = document.createElement("button");
  b.type = "button";
  b.className = cls;
  b.title = title;
  b.innerHTML = `<svg viewBox="0 0 14 14" width="13" height="13">${svgInner}</svg>`;
  return b;
}

export const mbrowserWidget = { id: "mbrowser" as const, title: "迷你浏览器", mount: mountMbrowser };
