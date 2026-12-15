/**
 * 抽屉容器：最多 5 项，每项一个折叠头（标题 + chevron），点击展开/折叠。
 * 子项只能是叶子组件（allowedWidgets("drawer") 约束）。
 * 折叠状态存于 children[i].collapsed；子组件懒挂载（首次展开才 mount，折叠只隐藏不销毁）。
 *
 * 容器自身不注册进「叶子组件」注册表：外壳 sidepanel.ts / funccontainer.ts 直接调 mountDrawer。
 */

import type { SideDrawerChild } from "../../types";
import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { getWidget, widgetTitle, MAX_DRAWER_CHILDREN } from "../registry";

export interface DrawerHooks {
  /** 折叠状态变化 → 外壳写回布局（settings.json） */
  persist(): void;
  /** 编辑态下删除某项 / 添加组件后，请外壳重建 */
  rebuild(): void;
  /** 编辑态下「+ 添加到抽屉」的候选选择器（由外壳弹菜单后回调） */
  addChild?(): void;
}

export function mountDrawer(
  host: HTMLElement,
  ctx: SideWidgetCtx,
  children: SideDrawerChild[],
  hooks: DrawerHooks,
): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-drawer";
  host.appendChild(root);

  const handles = new Map<number, SideWidgetHandle>();

  const mountChild = (idx: number, body: HTMLElement) => {
    if (handles.has(idx)) return;
    const child = children[idx];
    if (!child) return;
    const def = getWidget(child.kind);
    if (!def) return;
    handles.set(idx, def.mount(body, ctx));
  };

  children.slice(0, MAX_DRAWER_CHILDREN).forEach((child, idx) => {
    const item = document.createElement("div");
    item.className = "sp-drawer-item";
    item.dataset.kind = child.kind;

    const head = document.createElement("div");
    head.className = "sp-drawer-head";
    const title = document.createElement("span");
    title.className = "sp-drawer-title";
    title.textContent = widgetTitle(child.kind);
    const chevron = document.createElement("span");
    chevron.className = "sp-drawer-chevron";
    chevron.textContent = "▾";
    head.append(title, chevron);

    const body = document.createElement("div");
    body.className = "sp-drawer-body";

    const syncCollapsed = () => {
      const collapsed = child.collapsed === true;
      item.classList.toggle("collapsed", collapsed);
      body.hidden = collapsed;
      if (!collapsed) mountChild(idx, body);
    };

    head.addEventListener("click", () => {
      if (ctx.editing) return;
      child.collapsed = !child.collapsed;
      syncCollapsed();
      hooks.persist();
    });
    syncCollapsed();

    if (ctx.editing) {
      const tools = document.createElement("span");
      tools.className = "side-edit-tools";
      const del = document.createElement("button");
      del.type = "button";
      del.className = "side-edit-btn danger";
      del.textContent = "×";
      del.title = "移除此组件";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        children.splice(idx, 1);
        hooks.rebuild();
      });
      tools.appendChild(del);
      head.appendChild(tools);
    }

    item.append(head, body);
    root.appendChild(item);
  });

  if (ctx.editing && hooks.addChild) {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "side-edit-btn sp-drawer-add";
    add.textContent = children.length >= MAX_DRAWER_CHILDREN
      ? `已达上限 ${MAX_DRAWER_CHILDREN} 项`
      : "+ 添加到抽屉";
    add.disabled = children.length >= MAX_DRAWER_CHILDREN;
    add.addEventListener("click", (e) => {
      e.stopPropagation();
      if (children.length >= MAX_DRAWER_CHILDREN) return;
      hooks.addChild?.();
    });
    root.appendChild(add);
  }

  return {
    dispose() {
      for (const h of handles.values()) h.dispose();
      handles.clear();
      root.remove();
    },
    onTabs() {
      for (const h of handles.values()) h.onTabs?.();
    },
    onTabLabel(tab) {
      for (const h of handles.values()) h.onTabLabel?.(tab);
    },
  };
}
