/**
 * 功能容器：侧栏专用的小页签容器（≤3 页签）—— 与终端标签页（TabManager）完全无关。
 *
 * - 哪怕只有 1 个页签也显示页签栏（有意与终端标签栏的 .single 隐藏行为不同）
 * - 页签内容：叶子组件或抽屉容器；不能放功能容器自身（allowedWidgets("funcpage")）
 * - 切页签只切 hidden，不销毁/不重建子组件（滚动/输入状态保留）
 * - 删掉最后一个页签 = 移除整个功能容器
 * - 页签标题取自组件名（不可自定义）
 *
 * 本文件不 import tabs.ts 的任何东西；类型名 FuncPage，CSS 前缀 .fc-*。
 */

import type { SideBlock, SideFuncPage } from "../../types";
import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import {
  getWidget, widgetTitle, allowedWidgets, makeFuncPage, MAX_FUNC_PAGES,
  type SideSlotItem,
} from "../registry";
import { mountDrawer } from "./drawer";
import { showMenu } from "../../ui";

export interface FuncContainerCtx extends SideWidgetCtx {
  persist(): void;
  rebuild(): void;
  /** 删光页签时：请外壳把整个功能容器移除 */
  removeSelf(): void;
  /** 编辑态下抽屉页签的「+ 添加到抽屉」弹菜单（由外壳统一弹） */
  pickDrawerChild(onPick: (kind: SideSlotItem) => void): void;
}

function pageTitle(page: SideFuncPage): string {
  return page.kind === "drawer" ? widgetTitle("drawer") : widgetTitle(page.kind);
}

export function mountFuncContainer(
  host: HTMLElement,
  block: Extract<SideBlock, { kind: "funccontainer" }>,
  ctx: FuncContainerCtx,
): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "fc-root";
  const bar = document.createElement("div");
  bar.className = "fc-pagebar";
  const body = document.createElement("div");
  body.className = "fc-body";
  root.append(bar, body);
  host.appendChild(root);

  const pageHandles = new Map<number, SideWidgetHandle>();

  const pickKind = (anchor: HTMLElement, onPick: (kind: SideSlotItem) => void) => {
    const rect = anchor.getBoundingClientRect();
    showMenu(
      rect.left,
      rect.bottom + 2,
      allowedWidgets("funcpage").map((id) => ({
        label: widgetTitle(id),
        action: () => onPick(id),
      })),
      Math.max(140, rect.width),
    );
  };

  let active = Number.isInteger(block.active) ? (block.active as number) : 0;
  if (active < 0 || active >= block.pages.length) active = 0;
  block.active = active;

  const ensureMounted = (idx: number) => {
    if (pageHandles.has(idx)) return;
    const page = block.pages[idx];
    const hostEl = body.children[idx] as HTMLElement | undefined;
    if (!page || !hostEl) return;
    let h: SideWidgetHandle;
    if (page.kind === "drawer") {
      h = mountDrawer(
        hostEl,
        ctx,
        page.children,
        {
          persist: ctx.persist,
          rebuild: () => ctx.rebuild(),
          addChild: ctx.editing
            ? () => ctx.pickDrawerChild((kind) => {
              if (kind === "drawer" || kind === "funccontainer") return;
              page.children.push({ kind });
              ctx.persist();
              ctx.rebuild();
            })
            : undefined,
        },
      );
    } else {
      const def = getWidget(page.kind);
      if (!def) return;
      h = def.mount(hostEl, ctx);
    }
    pageHandles.set(idx, h);
  };

  const syncActive = () => {
    Array.from(bar.querySelectorAll<HTMLElement>(".fc-pagetab")).forEach((el, i) => {
      el.classList.toggle("active", i === active);
    });
    Array.from(body.children).forEach((el, i) => {
      (el as HTMLElement).hidden = i !== active;
    });
    ensureMounted(active);
    block.active = active;
    ctx.persist();
  };

  block.pages.forEach((page, i) => {
    const wrap = document.createElement("div");
    wrap.className = "fc-pagetab" + (i === active ? " active" : "");
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "fc-page";
    btn.textContent = pageTitle(page);
    btn.addEventListener("click", () => {
      if (ctx.editing) return;
      active = i;
      syncActive();
    });
    wrap.appendChild(btn);

    if (ctx.editing) {
      const rep = document.createElement("button");
      rep.type = "button";
      rep.className = "side-edit-btn replace";
      rep.textContent = "替换";
      rep.title = "替换此页签的组件";
      rep.addEventListener("click", (e) => {
        e.stopPropagation();
        pickKind(rep, (kind) => {
          const p = makeFuncPage(kind);
          if (!p) return;
          block.pages[i] = p;
          ctx.persist();
          ctx.rebuild();
        });
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "side-edit-btn danger";
      del.textContent = "×";
      del.title = "移除此页签";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        block.pages.splice(i, 1);
        if (block.pages.length === 0) {
          ctx.removeSelf();
          return;
        }
        block.active = Math.min(active, block.pages.length - 1);
        ctx.persist();
        ctx.rebuild();
      });
      wrap.append(rep, del);
    }
    bar.appendChild(wrap);
  });

  if (ctx.editing) {
    const add = document.createElement("button");
    add.type = "button";
    add.className = "fc-add";
    add.textContent = "+";
    add.title = block.pages.length >= MAX_FUNC_PAGES ? `已达上限 ${MAX_FUNC_PAGES} 个页签` : "添加页签";
    add.disabled = block.pages.length >= MAX_FUNC_PAGES;
    add.addEventListener("click", () => {
      if (block.pages.length >= MAX_FUNC_PAGES) return;
      pickKind(add, (kind) => {
        const p = makeFuncPage(kind);
        if (!p) return;
        block.pages.push(p);
        block.active = block.pages.length - 1;
        ctx.persist();
        ctx.rebuild();
      });
    });
    bar.appendChild(add);
  }

  block.pages.forEach((_, i) => {
    const el = document.createElement("div");
    el.className = "fc-pageslot";
    el.hidden = i !== active;
    body.appendChild(el);
  });
  ensureMounted(active);

  return {
    dispose() {
      for (const h of pageHandles.values()) h.dispose();
      pageHandles.clear();
      root.remove();
    },
    onTabs() {
      for (const h of pageHandles.values()) h.onTabs?.();
    },
    onTabLabel(tab) {
      for (const h of pageHandles.values()) h.onTabLabel?.(tab);
    },
  };
}
