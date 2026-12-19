/**
 * 侧栏默认组件：标签页列表块。
 *
 * 每行两行信息（标题 + 辅助信息，同 dock 卡片语义）：
 *   第一行：tab.fullTitle（本地为 `目录:进程`，远程为连接名），单行省略
 *   第二行：左侧 = 本地/主机 + 分屏数；右侧 = 序号数字
 * 关闭按钮 hover 才出现，位于第一行右侧（不与第二行右侧的数字重叠）。
 * 最多展示 5 行，超出自动滚动。
 * 关闭统一走 ctx.requestCloseTab（内含 busy / SSH 连接确认）。
 */

import type { Tab } from "../../tabs";
import type { SideWidgetCtx, SideWidgetDef, SideWidgetHandle } from "../registry";

const MAX_ROWS = 5;

export function mountTabsList(host: HTMLElement, ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-tabs";
  const list = document.createElement("div");
  list.className = "sp-tabs-list";
  root.appendChild(list);
  host.appendChild(root);

  const rows = new Map<string, HTMLElement>();

  const metaOf = (tab: Tab): string => {
    const panes = tab.layout.panes();
    const isLocal = panes.length > 0 && panes[0].isLocal;
    const kind = isLocal ? "本地" : tab.connParams.host;
    return panes.length > 1 ? `${kind} · ${panes.length} 格` : kind;
  };

  const buildRow = (tab: Tab): HTMLElement => {
    const row = document.createElement("div");
    row.className = "sp-tab-row";
    row.dataset.tabId = tab.id;

    const closeBtn = document.createElement("button");
    closeBtn.type = "button";
    closeBtn.className = "sp-tab-close";
    closeBtn.title = "关闭此标签页";
    closeBtn.innerHTML =
      '<svg viewBox="0 0 12 12" width="10" height="10">' +
      '<path stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M3 3l6 6M9 3l-6 6"/>' +
      "</svg>";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      ctx.requestCloseTab(tab);
    });

    const title = document.createElement("div");
    title.className = "sp-tab-title";
    title.textContent = tab.fullTitle || tab.title;

    const metaLine = document.createElement("div");
    metaLine.className = "sp-tab-meta-line";
    const meta = document.createElement("span");
    meta.className = "sp-tab-meta";
    meta.textContent = metaOf(tab);
    const num = document.createElement("span");
    num.className = "sp-tab-num";
    metaLine.append(meta, num);

    row.append(closeBtn, title, metaLine);

    row.addEventListener("click", () => {
      if (ctx.editing) return;
      ctx.tabs.activate(tab.id);
    });
    row.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      ctx.tabs.onTabContextMenu?.(e, tab);
    });
    return row;
  };

  const rebuild = () => {
    const all = ctx.tabs.tabs;
    const activeId = ctx.tabs.activeTabId;
    const seen = new Set<string>();
    for (const tab of all) {
      seen.add(tab.id);
      let row = rows.get(tab.id);
      if (!row) {
        row = buildRow(tab);
        rows.set(tab.id, row);
        list.appendChild(row);
      }
      row.classList.toggle("active", tab.id === activeId);
      const titleEl = row.querySelector(".sp-tab-title") as HTMLElement;
      const text = tab.fullTitle || tab.title;
      if (titleEl.textContent !== text) titleEl.textContent = text;
      const metaEl = row.querySelector(".sp-tab-meta") as HTMLElement;
      const metaText = metaOf(tab);
      if (metaEl.textContent !== metaText) metaEl.textContent = metaText;
      const numEl = row.querySelector(".sp-tab-num") as HTMLElement;
      numEl.textContent = String(all.indexOf(tab) + 1);
    }
    for (const [id, row] of rows) {
      if (!seen.has(id)) {
        row.remove();
        rows.delete(id);
      }
    }
    // 保持 DOM 顺序与 tabs 数组一致（拖拽重排后也跟随）
    for (const tab of all) {
      const row = rows.get(tab.id);
      if (row && row !== list.children[all.length - 1]) list.appendChild(row);
    }
    remeasureCap();
  };

  /** 按实测行高设置「最多 5 行」的 max-height（行高随 tab 字号变化，不能写死） */
  const remeasureCap = () => {
    const first = list.firstElementChild as HTMLElement | null;
    if (!first) {
      list.style.maxHeight = "";
      return;
    }
    const rowH = first.offsetHeight;
    if (rowH <= 0) return;   // 侧栏隐藏（display:none）时测不到，保留上次值
    const cs = getComputedStyle(list);
    const gap = parseFloat(cs.rowGap) || 0;
    const padY = (parseFloat(cs.paddingTop) || 0) + (parseFloat(cs.paddingBottom) || 0);
    list.style.maxHeight = `${rowH * MAX_ROWS + gap * (MAX_ROWS - 1) + padY}px`;
  };

  const updateRow = (tab: Tab) => {
    const row = rows.get(tab.id);
    if (!row) return;
    const titleEl = row.querySelector(".sp-tab-title") as HTMLElement;
    const text = tab.fullTitle || tab.title;
    if (titleEl.textContent !== text) titleEl.textContent = text;
  };

  rebuild();

  // 侧栏显示/隐藏或窗口缩放会改变实测行高（侧栏隐藏时 offsetHeight=0 测不到），
  // 用 ResizeObserver 在尺寸真正变化时重新量一次上限。
  const ro = new ResizeObserver(() => remeasureCap());
  ro.observe(list);
  // 字号设置（侧栏组件标题字号 widgetTitleSize / 辅助字号 --sp-aux-size / 标签字号
  // --tab-font-size）变化时行高变，若 list 已被 max-height 钳住，其高度不变 →
  // ResizeObserver 不触发；监听根元素与 #side-panel 的 style 变化补一次重测，
  // 避免 max-height 按旧行高算导致行被截断（标题字号变量挂在 #side-panel 上）。
  // ⚠ 根元素 style 每帧都可能被写（main.ts 的 pointermove 光标、主题变量等），
  //   不能每次 mutation 都去读 offsetHeight（强制布局）。只在与行高有关的
  //   字号/字体变量真的变了才重测；其余 style 变更（如 cursor）直接跳过。
  const panelRoot = root.closest("#side-panel") as HTMLElement | null;
  const fontKey = (): string => {
    const r = document.documentElement.style;
    const p = panelRoot?.style;
    return (
      `${r.getPropertyValue("--tab-font-size")}|${r.getPropertyValue("--tab-font")}|` +
      `${p?.getPropertyValue("--sp-widget-title-size") ?? ""}|${p?.getPropertyValue("--sp-aux-size") ?? ""}`
    );
  };
  let lastFontKey = fontKey();
  const mo = new MutationObserver(() => {
    const k = fontKey();
    if (k === lastFontKey) return;
    lastFontKey = k;
    remeasureCap();
  });
  mo.observe(document.documentElement, { attributes: true, attributeFilter: ["style"] });
  if (panelRoot) mo.observe(panelRoot, { attributes: true, attributeFilter: ["style"] });

  return {
    dispose() {
      ro.disconnect();
      mo.disconnect();
      root.remove();
      rows.clear();
    },
    onTabs: rebuild,
    onTabLabel: updateRow,
  };
}

export const tabsWidget: SideWidgetDef = {
  id: "tabs",
  title: "标签页列表",
  mount: mountTabsList,
};
export { MAX_ROWS as SIDE_TABS_MAX_ROWS };
