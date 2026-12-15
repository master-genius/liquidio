/**
 * 侧栏组件注册表 + 槽位候选 + 布局校验。
 *
 * 三件事收口在这一个文件里（唯一判据点）：
 *   1. 叶子组件注册：id → SideWidgetDef（title / mount）
 *   2. 嵌套规则：allowedWidgets(slot) —— 编辑态选择器只从这里取候选
 *   3. 布局校验：sanitizeLayout(raw) —— 不信任 settings 里的任何结构
 *
 * 容器型组件（drawer / funccontainer）由外壳 sidepanel.ts 直接挂载，不注册在这里；
 * 它们只是「可被选择的槽位项」，allowedWidgets 按槽位把它们并入候选。
 */

import type {
  SideBlock, SideDrawerChild, SideFuncPage, SideLeafKind,
} from "../types";
import type { Tab, TabManager } from "../tabs";

/** 侧栏槽位：顶层 / 功能容器的小页签 / 抽屉容器内部 */
export type SideSlot = "side" | "funcpage" | "drawer";

/** 组件挂载上下文。编辑态（editing=true）下组件自身的业务点击由外壳 CSS 禁用。 */
export interface SideWidgetCtx {
  tabs: TabManager;
  editing: boolean;
  requestCloseTab: (tab: Tab) => void;
}

export interface SideWidgetHandle {
  dispose(): void;
  /** 标签页集合/激活变化（仅「标签页列表块」消费） */
  onTabs?: () => void;
  /** 某标签页标题变化（仅「标签页列表块」消费） */
  onTabLabel?: (tab: Tab) => void;
}

export interface SideWidgetDef {
  id: SideLeafKind;
  title: string;
  mount(host: HTMLElement, ctx: SideWidgetCtx): SideWidgetHandle;
}

const REGISTRY = new Map<string, SideWidgetDef>();

export function registerWidget(def: SideWidgetDef): void {
  REGISTRY.set(def.id, def);
}

export function getWidget(id: string): SideWidgetDef | undefined {
  return REGISTRY.get(id);
}

/** 容器型组件的显示名（它们不在 REGISTRY 里） */
const CONTAINER_TITLES: Record<string, string> = {
  drawer: "抽屉",
  funccontainer: "功能容器",
};

export function widgetTitle(id: string): string {
  return REGISTRY.get(id)?.title ?? CONTAINER_TITLES[id] ?? id;
}

export function isLeafId(v: unknown): v is SideLeafKind {
  return typeof v === "string" && REGISTRY.has(v);
}

/** 可选的槽位项（叶子 id + 容器名） */
export type SideSlotItem = SideLeafKind | "drawer" | "funccontainer";

/**
 * 某个槽位允许放入的组件 id。
 * 规则：
 *   · 侧栏顶层：叶子 / 抽屉 / 功能容器
 *   · 功能容器的页签：叶子 / 抽屉（不能放功能容器自身）
 *   · 抽屉内部：只能是叶子（不能再放抽屉或功能容器）
 */
export function allowedWidgets(slot: SideSlot): SideSlotItem[] {
  const leaves = [...REGISTRY.keys()] as SideLeafKind[];
  if (slot === "side") return [...leaves, "drawer", "funccontainer"];
  if (slot === "funcpage") return [...leaves, "drawer"];
  return leaves;
}

export const MAX_DRAWER_CHILDREN = 5;
export const MAX_FUNC_PAGES = 3;

/** 「添加/替换」菜单里选中的 id → 顶层块（叶子 / 抽屉 / 功能容器） */
export function makeBlock(kind: SideSlotItem): SideBlock {
  if (kind === "drawer") return { kind: "drawer", children: [] };
  if (kind === "funccontainer") {
    const first = [...REGISTRY.keys()].find((id) => id !== "tabs") ?? "tabs";
    return { kind: "funccontainer", pages: [{ kind: first as SideLeafKind }], active: 0 };
  }
  return { kind };
}

/** 「添加/替换」菜单里选中的 id → 功能容器页签（叶子或抽屉；功能容器自身返回 null） */
export function makeFuncPage(kind: SideSlotItem): SideFuncPage | null {
  if (kind === "drawer") return { kind: "drawer", children: [] };
  if (kind === "funccontainer") return null;
  return { kind };
}

/* ---------------- 布局校验 ---------------- */

function sanitizeChildren(raw: unknown): SideDrawerChild[] {
  if (!Array.isArray(raw)) return [];
  const out: SideDrawerChild[] = [];
  for (const it of raw) {
    if (out.length >= MAX_DRAWER_CHILDREN) break;
    if (typeof it === "string") {
      if (isLeafId(it)) out.push({ kind: it });
      continue;
    }
    if (it && typeof it === "object") {
      const kind = (it as { kind?: unknown }).kind;
      if (isLeafId(kind)) {
        const collapsed = (it as { collapsed?: unknown }).collapsed === true;
        out.push(collapsed ? { kind, collapsed } : { kind });
      }
    }
  }
  return out;
}

function sanitizePage(raw: unknown): SideFuncPage | null {
  if (typeof raw === "string") return isLeafId(raw) ? { kind: raw } : null;
  if (!raw || typeof raw !== "object") return null;
  const kind = (raw as { kind?: unknown }).kind;
  if (kind === "funccontainer") return null; // 功能容器不能放进自己
  if (kind === "drawer") {
    return { kind: "drawer", children: sanitizeChildren((raw as { children?: unknown }).children) };
  }
  return isLeafId(kind) ? { kind } : null;
}

function sanitizeBlock(raw: unknown): SideBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const kind = (raw as { kind?: unknown }).kind;
  if (kind === "drawer") {
    return { kind: "drawer", children: sanitizeChildren((raw as { children?: unknown }).children) };
  }
  if (kind === "funccontainer") {
    const rawPages = (raw as { pages?: unknown }).pages;
    if (!Array.isArray(rawPages)) return null;
    const pages: SideFuncPage[] = [];
    for (const p of rawPages) {
      if (pages.length >= MAX_FUNC_PAGES) break;
      const page = sanitizePage(p);
      if (page) pages.push(page);
    }
    if (pages.length === 0) return null;
    let active = Number.isInteger((raw as { active?: unknown }).active)
      ? ((raw as { active: number }).active | 0)
      : 0;
    if (active < 0 || active >= pages.length) active = 0;
    return { kind: "funccontainer", pages, active };
  }
  return isLeafId(kind) ? { kind } : null;
}

/** 校验并规范化整个侧栏布局；空/非法时回默认「只有一个标签页列表块」。 */
export function sanitizeLayout(raw: unknown): SideBlock[] {
  const out: SideBlock[] = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      const b = sanitizeBlock(item);
      if (b) out.push(b);
    }
  }
  return out.length > 0 ? out : [{ kind: "tabs" }];
}
