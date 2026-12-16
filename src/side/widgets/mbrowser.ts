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
import type { MbConfig, MbList, MbSnapshot, MbSpeedDialItem } from "../../types";
import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { toast } from "../../ui";

/* ---------------- 模块级 store（跨重建保留） ---------------- */

interface MbTab {
  id: string;
  /** 当前地址（"" = 主页） */
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
  /** 是否已创建原生 WebView */
  hasView: boolean;
}

const store = {
  tabs: [] as MbTab[],
  activeId: null as string | null,
  /** 主页编辑态（显示删除按钮） */
  dialEditing: false,
  /** 最近一次拉到的后端快照（配置 + 列表 + 过滤状态） */
  snapshot: null as MbSnapshot | null,
};

function uid(): string {
  return Math.random().toString(36).slice(2, 10);
}

/** 模块级事件订阅只装一次（多实例共享同一批 webview）；处理器随实例替换 */
let evReady = false;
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
  // 有空格或没有点 → 当搜索词
  if (/\s/.test(s) || !/[.\u4e00-\u9fff]/.test(s) || s.includes(" ")) {
    return searchUrl(cfg, s);
  }
  if (s.includes(".")) return `https://${s}`;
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
  const tabstrip = document.createElement("div");
  tabstrip.className = "mb-tabstrip";
  const newTabBtn = document.createElement("button");
  newTabBtn.type = "button";
  newTabBtn.className = "mb-newtab";
  newTabBtn.title = "新标签页";
  newTabBtn.textContent = "+";
  newTabBtn.addEventListener("click", () => openTab(homeStartUrl()));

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
  const gearBtn = iconBtn("mb-nav-btn", "迷你浏览器设置", '<circle cx="7" cy="7" r="2.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M7 1.6v1.4M7 11v1.4M1.6 7h1.4M11 7h1.4M3.2 3.2l1 1M9.8 9.8l1 1M10.8 3.2l-1 1M4.2 9.8l-1 1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/>');
  navbar.append(backBtn, fwdBtn, reloadBtn, addr, gearBtn);

  /* ---- 视口 ---- */
  const viewport = document.createElement("div");
  viewport.className = "mb-viewport";

  /* ---- 主页（快速拨号） ---- */
  const home = document.createElement("div");
  home.className = "mb-home";
  const homeHead = document.createElement("div");
  homeHead.className = "mb-home-head";
  const searchInput = document.createElement("input");
  searchInput.type = "text";
  searchInput.className = "mb-home-search";
  searchInput.placeholder = "搜索";
  searchInput.spellcheck = false;
  const editBtn = document.createElement("button");
  editBtn.type = "button";
  editBtn.className = "mb-dial-editbtn";
  editBtn.addEventListener("click", () => {
    store.dialEditing = !store.dialEditing;
    renderHome();
  });
  homeHead.append(searchInput, editBtn);
  const grid = document.createElement("div");
  grid.className = "mb-dial-grid";
  home.append(homeHead, grid);
  viewport.appendChild(home);

  root.append(tabbar, navbar, viewport);
  tabbar.append(tabstrip, newTabBtn);
  host.appendChild(root);

  /* ---------------- 状态辅助 ---------------- */

  const activeTab = (): MbTab | null => store.tabs.find((t) => t.id === store.activeId) ?? null;

  function homeStartUrl(): string {
    const cfg = store.snapshot?.config;
    if (!cfg) return "";
    return defaultHomeUrl(cfg);
  }

  function ensureTab(): MbTab {
    let t = activeTab();
    if (!t) {
      t = { id: uid(), url: "", title: "新标签页", loading: false, canBack: false, canForward: false, hasView: false };
      store.tabs.push(t);
      store.activeId = t.id;
    }
    return t;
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
      el.append(title, close);
      tabstrip.appendChild(el);
    }
    // 活动标签滚进可见区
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

  function renderHome(): void {
    const t = activeTab();
    const onHome = !t || !t.url;
    home.hidden = !onHome;
    if (!onHome) return;
    editBtn.textContent = store.dialEditing ? "完成" : "编辑";
    const items = store.snapshot?.config.speedDial ?? [];
    grid.textContent = "";
    for (let i = 0; i < 9; i++) {
      const it = items[i];
      const cell = document.createElement("div");
      cell.className = "mb-dial-cell" + (it ? "" : " empty");
      if (it) {
        const go = document.createElement("button");
        go.type = "button";
        go.className = "mb-dial-goto";
        const ttl = document.createElement("span");
        ttl.className = "mb-dial-title";
        ttl.textContent = it.title || it.url;
        const hostLine = document.createElement("span");
        hostLine.className = "mb-dial-host";
        hostLine.textContent = it.url;
        go.append(ttl, hostLine);
        go.addEventListener("click", () => {
          if (store.dialEditing) {
            openDialEditor(i, it);
          } else {
            navigateActive(it.url);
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
  }

  /* ---------------- 拨号编辑 ---------------- */

  async function saveDial(index: number, item: MbSpeedDialItem | null): Promise<void> {
    const snap = store.snapshot;
    if (!snap) return;
    const cfg: MbConfig = { ...snap.config, speedDial: [...snap.config.speedDial] };
    if (item) {
      while (cfg.speedDial.length <= index) cfg.speedDial.push({ title: "", url: "" });
      cfg.speedDial[index] = item;
      cfg.speedDial = cfg.speedDial.slice(0, 9);
    } else {
      cfg.speedDial.splice(index, 1);
    }
    try {
      store.snapshot = await api.mbConfigSet(cfg);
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
          <h4>广告过滤</h4>
          <label class="mb-check"><input type="checkbox" class="mb-adblock-enabled"> 启用广告过滤</label>
          <div class="mb-filter-status"></div>
          <div class="mb-lists"></div>
          <div class="mb-set-row mb-list-addrow">
            <input class="mb-set-input mb-list-src" type="text" spellcheck="false" placeholder="列表地址（URL 或本地文件路径）" />
            <button type="button" class="btn tiny mb-list-add">添加</button>
            <button type="button" class="btn tiny mb-lists-update">立即更新</button>
          </div>
          <div class="mb-hint">更新策略：仅手动触发，或在打开组件时自动检查超过 30 天未检查的列表</div>
        </section>
        <div class="modal-actions">
          <button class="btn primary" data-act="close">关闭</button>
        </div>
      </div>`;
    const q = <T extends HTMLElement>(s: string) => overlay.querySelector(s) as T;
    const homeUrl = q<HTMLInputElement>(".mb-home-url");
    const searchEngine = q<HTMLSelectElement>(".mb-search-engine");
    const searchTpl = q<HTMLInputElement>(".mb-search-tpl");
    const adblock = q<HTMLInputElement>(".mb-adblock-enabled");
    const filterStatus = q<HTMLElement>(".mb-filter-status");
    const listsBox = q<HTMLElement>(".mb-lists");
    const listSrc = q<HTMLInputElement>(".mb-list-src");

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
      const f = s.filter;
      filterStatus.textContent = !c.adblockEnabled
        ? "已关闭"
        : f.error
          ? `编译失败：${f.error}`
          : f.compiled
            ? `已生效：${f.rules} 条规则（跳过 ${f.skipped} 条不支持的语法）`
            : "尚未编译";
      filterStatus.classList.toggle("error", !!f.error);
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
    overlay.querySelector('[data-act="close"]')!.addEventListener("click", () => {
      const chosen = (overlay.querySelector('input[name="mb-home"]:checked') as HTMLInputElement)?.value;
      const cfg2: MbConfig = {
        ...store.snapshot!.config,
        homeMode: chosen === "url" ? "url" : "speedDial",
        homeUrl: homeUrl.value.trim(),
        searchEngine: searchEngine.value as MbConfig["searchEngine"],
        searchTemplate: searchTpl.value.trim() || "https://www.bing.com/search?q={q}",
        adblockEnabled: adblock.checked,
      };
      overlay.remove();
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
    return !!document.querySelector(".modal-overlay, .ctx-menu");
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

  /** 立即重新计算并同步显隐 + 边界（tab 切换 / 地址变化 / 弹窗开合后调用） */
  function refreshViews(): void {
    if (!lastShown) {
      syncVisibility();
      return;
    }
    if (!desiredShown()) {
      // 不再应显示（编辑态 / 弹窗 / 切到主页）→ 隐藏
      lastShown = null;
      syncVisibility();
      return;
    }
    syncVisibility();
    syncBounds(true);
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
    const t: MbTab = { id: uid(), url: "", title: "新标签页", loading: false, canBack: false, canForward: false, hasView: false };
    store.tabs.push(t);
    store.activeId = t.id;
    renderTabs();
    syncNav();
    renderHome();
    if (startUrl) void navigateTab(t, startUrl);
    return t;
  }

  function openTab(startUrl = ""): void {
    const active = activeTab();
    // 当前 tab 本来就是空主页 → 复用，不再叠一个空白页
    if (active && !active.url && !startUrl) return;
    addTab(startUrl);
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
    const res = await ensureViewForTab(t, url);
    if (!res) return;
    t.url = url;
    t.title = t.title && t.title !== "新标签页" ? t.title : url;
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

  function navigateActive(rawUrl: string): void {
    const t = ensureTab();
    void navigateTab(t, rawUrl);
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
      renderTabs();
      if (store.activeId === t.id) syncNav();
    },
    onNewTab: (url: string) => addTabWithUrl(url),
    onUpdated: (snap: MbSnapshot) => {
      store.snapshot = snap;
      renderHome();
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
      const t = ensureTab();
      void navigateTab(t, v);
      addr.blur();
    } else if (e.key === "Escape") {
      addr.blur();
      syncNav();
    }
  });
  addr.addEventListener("focus", () => addr.select());

  searchInput.addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      e.preventDefault();
      const v = searchInput.value.trim();
      if (!v) return;
      const cfg = store.snapshot?.config;
      const url = cfg ? searchUrl(cfg, v) : `https://www.bing.com/search?q=${encodeURIComponent(v)}`;
      searchInput.value = "";
      navigateActive(url);
    }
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
