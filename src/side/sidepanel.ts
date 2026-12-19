/**
 * 侧面板外壳（SidePanel）：唯一侧栏槽位。
 *
 * - DOM：index.html 里 #side-panel（含 #side-body、#side-foot/#side-lock）与 #side-divider
 *   （复用 .split-divider 样式）。位置左/右通过 #content-wrap[data-side] 的 flex-direction 镜像。
 * - 宽度：CSS 变量 --side-w（占 #content-wrap 的百分比）；拖拽期间 rAF 合并直接改变量（终端
 *   ResizeObserver 自动 refit），pointerup 才写一次 settings。
 * - 块栈：settings.sidePanelBlocks（走 sanitizeLayout 校验）；每块 = 叶子 / 抽屉 / 功能容器。
 * - 编辑态（锁按钮切换，启动默认锁定、不持久化）：块出现替换/移除/添加控件；组件业务点击由
 *   .side-editing CSS 禁用。
 *
 * 性能预算：
 *   · 不订阅 PaneEvent::Output，不读 xterm buffer；
 *   · 监听 tabs.onTabsChanged / onTabLabelChanged，转发给已挂载 handle（增量更新）；
 *   · 面板无 backdrop-filter（内容层）：材质跟随终端主题统一设置，只消费 --side-opacity 底色；
 *   · 各块 contain: layout style paint。
 */

import type { SideBlock, SidePanelConfig, SidePanelPatch } from "../types";
import type { Tab, TabManager } from "../tabs";
import { showMenu } from "../ui";
import {
  allowedWidgets, getWidget, makeBlock, registerWidget, sanitizeLayout, widgetTitle,
  type SideSlotItem, type SideWidgetCtx, type SideWidgetHandle,
} from "./registry";
import { mountDrawer } from "./widgets/drawer";
import { mountFuncContainer } from "./widgets/funccontainer";
import { tabsWidget } from "./widgets/tabs";
import { mountSymbols } from "./widgets/symbols";
import { mountCalc } from "./widgets/calc";
import { mountNotesList } from "./widgets/notes";
import { mbrowserWidget } from "./widgets/mbrowser";
import { photosWidget } from "./widgets/photos";
import { getInstanceSlot } from "./config-store";

export interface SidePanelHost {
  tabs: TabManager;
  requestCloseTab: (tab: Tab) => void;
  /** 增量写回本实例的侧面板配置（sidepanel-<slot>.json，只发变化的字段） */
  commit: (patch: SidePanelPatch) => void;
}

export class SidePanel {
  private root: HTMLElement;       // #side-panel
  private body: HTMLElement;       // 块栈容器
  private divider: HTMLElement;    // #side-divider
  private lockBtn: HTMLButtonElement;
  private wrap: HTMLElement;       // #content-wrap
  private host: SidePanelHost;

  private blocks: SideBlock[] = [];   // 空 → 首次 apply 必触发一次 renderBlocks
  private handles: SideWidgetHandle[] = [];
  private editing = false;
  private enabled = true;
  private position: "left" | "right" = "left";
  private width = 0.20;
  private opacity = 0.5;
  private widgetTitleSize = 13;
  private widgetTitleColor: string | null = null;

  constructor(host: SidePanelHost) {
    this.host = host;
    this.wrap = document.getElementById("content-wrap")!;
    this.root = document.getElementById("side-panel")!;
    this.body = document.getElementById("side-body")!;
    this.divider = document.getElementById("side-divider")!;
    this.lockBtn = document.getElementById("side-lock") as HTMLButtonElement;

    // 底部实例号（侧栏配置按 slot 分片 → 让用户看见「这是第几个实例」）
    const inst = document.getElementById("side-instance");
    if (inst) {
      const slot = getInstanceSlot();
      inst.textContent = slot === null ? "" : `#${slot}`;
      inst.title = slot === null
        ? "侧栏配置按实例独立保存"
        : `侧栏配置属于实例 #${slot}（sidepanel-${slot}.json）`;
    }

    this.wireDrag();
    this.lockBtn.addEventListener("click", () => this.setEditing(!this.editing));

    // 标签页变化 → 转发给已挂载 handle（标签页列表块增量刷新）
    const prevTabs = host.tabs.onTabsChanged;
    host.tabs.onTabsChanged = () => {
      prevTabs?.();
      this.dispatchTabs();
    };
    const prevLabel = host.tabs.onTabLabelChanged;
    host.tabs.onTabLabelChanged = (tab) => {
      prevLabel?.(tab);
      this.dispatchLabel(tab);
    };
  }

  /** 注册内置叶子组件（main 在构造 SidePanel 之前调用一次） */
  static registerBuiltins(): void {
    registerWidget(tabsWidget);
    registerWidget({ id: "symbols", title: "符号选择器", mount: mountSymbols });
    registerWidget({ id: "calc", title: "计算器", mount: mountCalc });
    registerWidget({ id: "notes", title: "微记录", mount: mountNotesList });
    registerWidget(mbrowserWidget);
    registerWidget(photosWidget);
  }

  /** 配置应用的唯一入口：由 main 订阅 side config store 后调用 */
  apply(s: SidePanelConfig): void {
    this.enabled = s.enabled ?? true;
    this.position = s.position === "right" ? "right" : "left";
    this.width = Math.min(0.35, Math.max(0.10, Number.isFinite(s.width) ? s.width : 0.20));
    this.opacity = Math.min(1, Math.max(0, Number.isFinite(s.opacity) ? s.opacity : 0));
    this.widgetTitleSize = Math.min(20, Math.max(10, Number.isFinite(s.widgetTitleSize) ? Math.round(s.widgetTitleSize) : 13));
    this.widgetTitleColor = s.widgetTitleColor && /^#[0-9a-fA-F]{6}$/.test(s.widgetTitleColor) ? s.widgetTitleColor : null;
    const nextBlocks = sanitizeLayout(s.blocks);
    const blocksChanged = JSON.stringify(nextBlocks) !== JSON.stringify(this.blocks);

    this.wrap.dataset.side = this.position;
    this.root.hidden = !this.enabled;
    this.divider.hidden = !this.enabled;
    this.root.style.setProperty("--side-w", `${(this.width * 100).toFixed(2)}%`);
    this.root.style.setProperty("--side-opacity", String(this.opacity));
    this.root.style.setProperty("--sp-widget-title-size", `${this.widgetTitleSize}px`);
    // 辅助字号阶梯（编辑态按钮 / 第二行辅助信息 / 块头）：
    // 标题字号 >14 → 12px；>16（不含 16）→ 13px（上限）；否则 11px。
    const auxSize = this.widgetTitleSize > 16 ? 13 : this.widgetTitleSize > 14 ? 12 : 11;
    this.root.style.setProperty("--sp-aux-size", `${auxSize}px`);
    // 抽屉组件标题颜色：有值 → 覆盖；无值 → 移除变量回落到跟随主题的默认色
    if (this.widgetTitleColor) {
      this.root.style.setProperty("--sp-widget-title-color", this.widgetTitleColor);
    } else {
      this.root.style.removeProperty("--sp-widget-title-color");
    }
    // ⚠ 只在内容真的变化时才替换 JSON 引用并重建：
    //   组件（抽屉折叠等）原地改的是 this.blocks 里的对象，若每次 apply 都换成新克隆，
    //   下一次 persist 又会把旧克隆写回去 → 折叠态来回丢。
    if (blocksChanged) {
      this.blocks = nextBlocks;
      this.renderBlocks();
    }
  }

  private ctx(): SideWidgetCtx {
    return {
      tabs: this.host.tabs,
      editing: this.editing,
      requestCloseTab: this.host.requestCloseTab,
    };
  }

  private dispatchTabs(): void {
    for (const h of this.handles) h.onTabs?.();
  }

  private dispatchLabel(tab: Tab): void {
    for (const h of this.handles) h.onTabLabel?.(tab);
  }

  private persistBlocks(): void {
    this.host.commit({ blocks: this.blocks });
  }

  /* ---------------- 拖拽调宽 ---------------- */

  private wireDrag(): void {
    this.divider.addEventListener("pointerdown", (e) => {
      e.preventDefault();
      this.divider.setPointerCapture(e.pointerId);
      document.body.style.userSelect = "none";
      let raf = 0;
      let lastX = e.clientX;

      const move = (ev: PointerEvent) => {
        lastX = ev.clientX;
        if (raf) return;
        raf = requestAnimationFrame(() => {
          raf = 0;
          const rect = this.wrap.getBoundingClientRect();
          const raw = this.position === "left"
            ? (lastX - rect.left) / rect.width
            : (rect.right - lastX) / rect.width;
          const w = Math.min(0.35, Math.max(0.10, raw));
          this.width = w;
          this.root.style.setProperty("--side-w", `${(w * 100).toFixed(2)}%`);
        });
      };
      const up = () => {
        if (raf) cancelAnimationFrame(raf);
        this.divider.releasePointerCapture?.(e.pointerId);
        document.body.style.userSelect = "";
        window.removeEventListener("pointermove", move);
        window.removeEventListener("pointerup", up);
        this.host.commit({ width: this.width });
      };
      window.addEventListener("pointermove", move);
      window.addEventListener("pointerup", up);
    });
  }

  /* ---------------- 编辑态 ---------------- */

  private setEditing(on: boolean): void {
    if (this.editing === on) return;
    this.editing = on;
    this.root.classList.toggle("side-editing", on);
    this.lockBtn.classList.toggle("unlocked", on);
    this.lockBtn.title = on ? "点击锁定侧栏" : "点击解锁侧栏（可替换组件）";
    this.lockBtn.setAttribute("aria-pressed", on ? "true" : "false");
    this.renderBlocks();
  }

  /** 在 (x,y) 弹槽位候选菜单；slot 决定 allowedWidgets 的候选集 */
  private pick(slot: "side" | "funcpage" | "drawer", x: number, y: number, onPick: (kind: SideSlotItem) => void): void {
    const items = allowedWidgets(slot).map((id) => ({
      label: widgetTitle(id),
      action: () => onPick(id),
    }));
    showMenu(x, y, items, 160);
  }

  /* ---------------- 渲染 ---------------- */

  private renderBlocks(): void {
    for (const h of this.handles) h.dispose();
    this.handles = [];
    this.body.textContent = "";

    this.blocks.forEach((block, idx) => {
      const section = document.createElement("section");
      section.className = "side-block";
      section.dataset.kind = block.kind;

      const header = document.createElement("div");
      header.className = "side-block-head";
      const title = document.createElement("span");
      title.className = "side-block-title";
      title.textContent = widgetTitle(block.kind);
      header.appendChild(title);

      if (this.editing) {
        const tools = document.createElement("span");
        tools.className = "side-edit-tools";
        const rep = document.createElement("button");
        rep.type = "button";
        rep.className = "side-edit-btn replace";
        rep.textContent = "替换";
        rep.title = "替换此块组件";
        rep.addEventListener("click", (e) => {
          e.stopPropagation();
          const r = rep.getBoundingClientRect();
          this.pick("side", r.left, r.bottom + 2, (kind) => {
            this.blocks[idx] = makeBlock(kind);
            this.persistBlocks();
            this.renderBlocks();
          });
        });
        const del = document.createElement("button");
        del.type = "button";
        del.className = "side-edit-btn danger";
        del.textContent = "×";
        del.title = "移除此块";
        del.addEventListener("click", (e) => {
          e.stopPropagation();
          this.blocks.splice(idx, 1);
          if (this.blocks.length === 0) this.blocks.push({ kind: "tabs" });
          this.persistBlocks();
          this.renderBlocks();
        });
        tools.append(rep, del);
        header.appendChild(tools);
      }

      const content = document.createElement("div");
      content.className = "side-block-content";
      section.append(header, content);
      this.body.appendChild(section);

      // 锁定时不显示块头（内容组件自带标题/页签栏/折叠头，块头只在编辑态用于替换/移除）
      if (!this.editing) header.hidden = true;

      this.mountBlock(content, block, idx);
    });

    if (this.editing) {
      const add = document.createElement("button");
      add.type = "button";
      add.className = "side-add-block";
      add.textContent = "+ 添加组件";
      add.addEventListener("click", (e) => {
        e.stopPropagation();
        const r = add.getBoundingClientRect();
        this.pick("side", r.left, r.bottom + 2, (kind) => {
          this.blocks.push(makeBlock(kind));
          this.persistBlocks();
          this.renderBlocks();
        });
      });
      this.body.appendChild(add);
    }
  }

  private mountBlock(content: HTMLElement, block: SideBlock, idx: number): void {
    if (block.kind === "drawer") {
      const h = mountDrawer(
        content,
        this.ctx(),
        block.children,
        {
          persist: () => this.persistBlocks(),
          rebuild: () => this.renderBlocks(),
          addChild: this.editing
            ? () => {
              const b = content.querySelector<HTMLElement>(".sp-drawer-add");
              const r = (b ?? content).getBoundingClientRect();
              this.pick("drawer", r.left, r.bottom + 2, (kind) => {
                if (kind === "drawer" || kind === "funccontainer") return;
                block.children.push({ kind });
                this.persistBlocks();
                this.renderBlocks();
              });
            }
            : undefined,
        },
      );
      this.handles.push(h);
      return;
    }
    if (block.kind === "funccontainer") {
      const self = this;
      const h = mountFuncContainer(content, block, {
        ...this.ctx(),
        persist: () => this.persistBlocks(),
        rebuild: () => this.renderBlocks(),
        removeSelf: () => {
          self.blocks.splice(idx, 1);
          if (self.blocks.length === 0) self.blocks.push({ kind: "tabs" });
          self.persistBlocks();
          self.renderBlocks();
        },
        pickDrawerChild: (onPick) => {
          const r = content.getBoundingClientRect();
          this.pick("drawer", r.left + 8, r.top + 8, (kind) => onPick(kind));
        },
      });
      this.handles.push(h);
      return;
    }
    const def = getWidget(block.kind);
    if (!def) {
      content.textContent = `未知组件: ${block.kind}`;
      return;
    }
    this.handles.push(def.mount(content, this.ctx()));
  }
}


