/**
 * Tab 卡片矩阵浮层（Dock）。
 *
 * 设计依据 liquid-design.md §3.2 / §4.4（L1：Tab 选择器）：
 *   「就在顶部菜单有个网格类图标点击即可出现可以选择的 tabs，快捷键也有」
 *   —— tab 概念与数据结构完全不变，只是**呈现**从「常驻标签条」换成
 *      「顶栏网格图标 / 快捷键唤出的卡片网格浮层」。卡片 = 一个 tab。
 *
 * 本文件只做 L1（tab 级）。L2（进入某 tab 后的格子下钻）属于后续阶段。
 *
 * 交互约定：
 *   · 打开：网格图标 / Ctrl+Shift+Space（见 keybindings）；关闭：Esc / 点击遮罩 / 再按一次快捷键
 *   · 方向键移动焦点，Enter 或单击 = 切到该 tab，Delete / Ctrl+W = 关闭该 tab
 *   · 卡片按 tab 顺序排布，当前 tab 高亮描边
 *
 * 缩略图：本阶段用「标题 + 连接标识 + 分屏数」的文本卡片，
 * 不做 §2 的 buffer 色热图（那需要逐 pane 读 xterm buffer，属独立一阶）。
 */

import type { Tab, TabManager } from "./tabs";

export class TabDock {
  private overlay: HTMLElement | null = null;
  private grid: HTMLElement | null = null;
  private tabs: TabManager;
  private visible = false;
  /** 当前键盘焦点索引 */
  private focusIndex = 0;
  /** 打开时缓存的卡片元素，用于键盘导航 */
  private cards: HTMLElement[] = [];

  /** 关闭某个 tab 的请求（由 main.ts 注入：它掌握 busy 确认等逻辑） */
  onRequestCloseTab: ((tab: Tab) => void) | null = null;

  constructor(tabs: TabManager) {
    this.tabs = tabs;
  }

  get isOpen(): boolean {
    return this.visible;
  }

  /** 切换显示状态 */
  toggle(): void {
    if (this.visible) this.hide();
    else this.show();
  }

  show(): void {
    if (this.visible) return;
    this.visible = true;
    this.build();
    this.overlay!.classList.add("open");
    // 让遮罩可接收键盘
    this.overlay!.focus();
  }

  hide(): void {
    if (!this.visible) return;
    this.visible = false;
    this.overlay?.classList.remove("open");
    // 焦点还给终端：把焦点交回当前活动 pane
    this.tabs.active?.layout.panes().forEach((p) => p.focus());
  }

  /** 重建卡片列表（打开时调用，保证反映最新 tab 状态） */
  private build(): void {
    if (!this.overlay) {
      this.overlay = document.createElement("div");
      this.overlay.className = "dock-overlay";
      this.overlay.tabIndex = -1;
      this.grid = document.createElement("div");
      this.grid.className = "dock-grid";
      this.overlay.appendChild(this.grid);

      // 点遮罩关闭（点卡片自身不关，由卡片自己的 handler 处理）
      this.overlay.addEventListener("mousedown", (e) => {
        if (e.target === this.overlay) this.hide();
      });
      this.overlay.addEventListener("keydown", (e) => this.onKey(e));
      document.body.appendChild(this.overlay);
    }

    const grid = this.grid!;
    grid.innerHTML = "";
    this.cards = [];

    const all = this.tabs.tabs;
    const activeId = this.tabs.active?.id ?? null;
    this.focusIndex = Math.max(0, all.findIndex((t) => t.id === activeId));

    all.forEach((tab, i) => {
      const card = this.buildCard(tab, tab.id === activeId, i);
      grid.appendChild(card);
      this.cards.push(card);
    });

    // 应用焦点态
    this.applyFocus();
  }

  /** 单张卡片：标题 + 副信息 + 序号徽标 */
  private buildCard(tab: Tab, isActive: boolean, index: number): HTMLElement {
    const card = document.createElement("div");
    card.className = "dock-card" + (isActive ? " active" : "");
    card.dataset.index = String(index);

    // 序号徽标（①②③…，与设计稿的「格子编号徽标」同一语义）
    const badge = document.createElement("span");
    badge.className = "dock-badge";
    badge.textContent = String(index + 1);
    card.appendChild(badge);

    // 关闭按钮：直接在这里关掉该 tab（不走右键菜单）。
    // 必须 stopPropagation —— 否则点击会冒泡到卡片的 click，先把 tab 激活再关，闪一下。
    const closeBtn = document.createElement("button");
    closeBtn.className = "dock-close";
    closeBtn.type = "button";
    closeBtn.title = "关闭此标签页";
    closeBtn.innerHTML =
      '<svg viewBox="0 0 12 12" width="10" height="10">' +
      '<path stroke="currentColor" stroke-width="1.4" stroke-linecap="round" d="M3 3l6 6M9 3l-6 6"/>' +
      "</svg>";
    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      // 复用宿主注入的关闭逻辑（main.ts requestCloseTab：含 busy 确认）。
      // ⚠ 它是异步的（可能要弹确认），所以不能在这里立刻 rebuild ——
      // 此刻 tab 还没被移除，重建出来的还是同一批卡片。
      // 由 show() 时重建 + 关闭后延时兜底重建双保险：
      // 绝大多数情况用户关完就切走了；若留在浮层里，下面延时到 400ms
      // 再读一次真实状态，那时异步关闭通常已完成。
      this.onRequestCloseTab?.(tab);
      for (const delay of [120, 400]) {
        window.setTimeout(() => {
          if (!this.visible) return;
          if (this.tabs.tabs.length === 0) this.hide();
          else this.build();
        }, delay);
      }
    });
    card.appendChild(closeBtn);

    // 标题：用 fullTitle（与标签头同源：本地为 `目录:进程`，远程为连接名）
    const title = document.createElement("div");
    title.className = "dock-title";
    title.textContent = tab.fullTitle || tab.title;
    card.appendChild(title);

    // 副信息：本地/远程 + 分屏数
    const meta = document.createElement("div");
    meta.className = "dock-meta";
    const panes = tab.layout.panes();
    // 本地性由 Pane.isLocal 决定（ConnParams 没有该字段）
    const isLocal = panes.length > 0 && panes[0].isLocal;
    const kind = isLocal ? "本地" : tab.connParams.host;
    meta.textContent = panes.length > 1 ? `${kind} · ${panes.length} 格` : kind;
    card.appendChild(meta);

    card.addEventListener("click", () => {
      this.tabs.activate(tab.id);
      this.hide();
    });
    card.addEventListener("contextmenu", (e) => {
      e.preventDefault();
      // 右键关闭（与标签头右键菜单一致的语义，这里简化成直接关闭）
      this.onRequestCloseTab?.(tab);
      this.hide();
    });

    return card;
  }

  private applyFocus(): void {
    this.cards.forEach((c, i) => c.classList.toggle("focus", i === this.focusIndex));
    this.cards[this.focusIndex]?.scrollIntoView({ block: "nearest" });
  }

  private onKey(e: KeyboardEvent): void {
    const n = this.cards.length;
    if (n === 0) {
      if (e.key === "Escape") this.hide();
      return;
    }
    // 网格列数由 CSS grid 决定，这里按「一行 3 列」估算移动步长；
    // 若将来改成自适应列数，应改为读取 computedStyle 的 grid-template-columns。
    const COLS = this.estimateCols();
    switch (e.key) {
      case "Escape":
        e.preventDefault();
        this.hide();
        return;
      case "ArrowRight":
        e.preventDefault();
        this.focusIndex = (this.focusIndex + 1) % n;
        break;
      case "ArrowLeft":
        e.preventDefault();
        this.focusIndex = (this.focusIndex - 1 + n) % n;
        break;
      case "ArrowDown":
        e.preventDefault();
        this.focusIndex = Math.min(n - 1, this.focusIndex + COLS);
        break;
      case "ArrowUp":
        e.preventDefault();
        this.focusIndex = Math.max(0, this.focusIndex - COLS);
        break;
      case "Enter": {
        e.preventDefault();
        const tab = this.tabs.tabs[this.focusIndex];
        if (tab) {
          this.tabs.activate(tab.id);
          this.hide();
        }
        return;
      }
      case "Delete": {
        e.preventDefault();
        const tab = this.tabs.tabs[this.focusIndex];
        if (tab) {
          this.onRequestCloseTab?.(tab);
          this.hide();
        }
        return;
      }
      default:
        return;
    }
    this.applyFocus();
  }

  private estimateCols(): number {
    if (!this.grid) return 3;
    const cols = getComputedStyle(this.grid).gridTemplateColumns;
    const n = cols.split(" ").filter((s) => s && s !== "none").length;
    return n > 0 ? n : 3;
  }
}