/**
 * 符号选择器（侧栏叶子组件）。
 *
 * 交互（用户裁定）：
 *   · 鼠标悬停 → 提示介绍信息（中文名 · LaTeX 关键词）
 *   · 单击 → 直接复制到剪贴板（不发送到终端）
 * 结构：搜索框 → 分类 chip 条（含「最近」）→ 符号网格。
 * 最近使用存 localStorage（使用痕迹，不是侧栏配置 —— 侧栏配置才进 settings.json）。
 */

import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { SYMBOL_GROUPS, searchSymbols, type SymbolItem } from "../symbols-data";
import { copyToClipboard, toast } from "../../ui";

const RECENT_KEY = "liquidio-symbols-recent:v1";
const RECENT_MAX = 12;

function loadRecent(): SymbolItem[] {
  try {
    const raw = JSON.parse(localStorage.getItem(RECENT_KEY) ?? "[]") as unknown;
    if (!Array.isArray(raw)) return [];
    return raw
      .filter((x): x is SymbolItem => !!x && typeof (x as SymbolItem).ch === "string")
      .slice(0, RECENT_MAX);
  } catch {
    return [];
  }
}

function saveRecent(items: SymbolItem[]): void {
  try {
    localStorage.setItem(RECENT_KEY, JSON.stringify(items.slice(0, RECENT_MAX)));
  } catch {
    /* 忽略配额/隐私模式失败 */
  }
}

export function mountSymbols(host: HTMLElement, _ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-symbols";

  const search = document.createElement("input");
  search.type = "text";
  search.className = "sp-sym-search";
  search.placeholder = "搜索符号（名称 / latex）";
  search.spellcheck = false;

  const chips = document.createElement("div");
  chips.className = "sp-sym-chips";

  const gridWrap = document.createElement("div");
  gridWrap.className = "sp-sym-gridwrap";
  const grid = document.createElement("div");
  grid.className = "sp-sym-grid";
  gridWrap.appendChild(grid);

  const tip = document.createElement("div");
  tip.className = "sp-sym-tip";
  tip.hidden = true;

  root.append(search, chips, gridWrap);
  document.body.appendChild(tip);   // fixed 定位，挂在 body 下不被侧栏 overflow 裁剪
  host.appendChild(root);

  let recent = loadRecent();
  let currentGroup = "recent";
  let query = "";
  let tipFor: HTMLElement | null = null;

  const describe = (it: SymbolItem): string => {
    const k = it.keys.filter(Boolean).join(" · ");
    return k ? `${it.label} · ${k}` : it.label;
  };

  const showTip = (el: HTMLElement, it: SymbolItem) => {
    tipFor = el;
    tip.textContent = `${it.ch}  ${describe(it)}`;
    tip.hidden = false;
    const r = el.getBoundingClientRect();
    tip.style.left = `${Math.max(8, Math.min(innerWidth - tip.offsetWidth - 8, r.left))}px`;
    tip.style.top = `${Math.min(innerHeight - tip.offsetHeight - 8, r.bottom + 4)}px`;
  };

  const hideTip = (el: HTMLElement) => {
    if (tipFor !== el) return;
    tip.hidden = true;
    tipFor = null;
  };

  const pick = async (it: SymbolItem) => {
    try {
      await copyToClipboard(it.ch);
      toast(`已复制 ${it.ch}`);
    } catch {
      toast("复制失败", true);
      return;
    }
    recent = [it, ...recent.filter((x) => x.ch !== it.ch)].slice(0, RECENT_MAX);
    saveRecent(recent);
    if (currentGroup === "recent") renderGrid();
  };

  const makeCell = (it: SymbolItem): HTMLElement => {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "sp-sym-cell";
    b.textContent = it.ch;
    b.addEventListener("mouseenter", () => showTip(b, it));
    b.addEventListener("mouseleave", () => hideTip(b));
    b.addEventListener("focus", () => showTip(b, it));
    b.addEventListener("blur", () => hideTip(b));
    b.addEventListener("click", () => void pick(it));
    return b;
  };

  const renderGrid = () => {
    grid.textContent = "";
    let items: SymbolItem[] = [];
    if (query.trim()) {
      items = searchSymbols(query);
    } else if (currentGroup === "recent") {
      items = recent;
    } else {
      items = SYMBOL_GROUPS.find((g) => g.id === currentGroup)?.items ?? [];
    }
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sp-sym-empty";
      empty.textContent = query.trim() ? "无匹配符号" : "还没有最近使用的符号";
      grid.appendChild(empty);
      return;
    }
    for (const it of items) grid.appendChild(makeCell(it));
  };

  const renderChips = () => {
    chips.textContent = "";
    const mk = (id: string, label: string) => {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "sp-sym-chip" + (currentGroup === id && !query.trim() ? " active" : "");
      b.textContent = label;
      b.addEventListener("click", () => {
        query = "";
        search.value = "";
        currentGroup = id;
        renderChips();
        renderGrid();
      });
      chips.appendChild(b);
    };
    mk("recent", "最近");
    for (const g of SYMBOL_GROUPS) mk(g.id, g.title);
  };

  search.addEventListener("input", () => {
    query = search.value;
    renderGrid();
  });

  renderChips();
  renderGrid();

  return {
    dispose() {
      tip.remove();
      root.remove();
    },
  };
}
