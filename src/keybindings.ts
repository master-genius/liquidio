/**
 * 快捷键系统：动作 ↔ 组合键映射，可在设置中自定义。
 * 组合键字符串格式：修饰键(Ctrl/Alt/Shift/Meta) + e.code，如 "Ctrl+Alt+KeyR"、"Shift+Tab"、"Ctrl+ArrowLeft"。
 * 另含「标签页快速定位」：主修饰键 + 数字键（1–9，0 表示第 10 个），键位族见文件末尾。
 */

import type { QuickSwitchModifier } from "./types";

export type Action =
  | "newTab"
  | "splitRight"
  | "splitDown"
  | "closePane"
  | "cycleTab"
  | "prevTab"
  | "nextTab"
  | "focusLeft"
  | "focusRight"
  | "focusUp"
  | "focusDown"
  | "resizeLeft"
  | "resizeRight"
  | "resizeUp"
  | "resizeDown"
  | "copy"
  | "paste"
  | "showDock"
  | "rebuildRenderer";

/** 动作的展示名（设置界面用），顺序即展示顺序 */
export const ACTIONS: Array<{ action: Action; label: string }> = [
  { action: "newTab", label: "新建标签页" },
  { action: "cycleTab", label: "循环切换标签页" },
  { action: "prevTab", label: "上一个标签页" },
  { action: "nextTab", label: "下一个标签页" },
  { action: "splitRight", label: "向右切分" },
  { action: "splitDown", label: "向下切分" },
  { action: "closePane", label: "关闭当前分屏" },
  { action: "focusLeft", label: "焦点移到左侧分屏" },
  { action: "focusRight", label: "焦点移到右侧分屏" },
  { action: "focusUp", label: "焦点移到上方分屏" },
  { action: "focusDown", label: "焦点移到下方分屏" },
  { action: "resizeLeft", label: "调整左侧分割线（左移）" },
  { action: "resizeRight", label: "调整右侧分割线（右移）" },
  { action: "resizeUp", label: "调整上方分割线（上移）" },
  { action: "resizeDown", label: "调整下方分割线（下移）" },
  { action: "copy", label: "复制" },
  { action: "paste", label: "粘贴" },
  { action: "showDock", label: "标签页卡片矩阵" },
  { action: "rebuildRenderer", label: "重建渲染缓存" },
];

export const DEFAULT_KEYBINDINGS: Record<Action, string> = {
  newTab: "Ctrl+Shift+KeyT",
  splitRight: "Ctrl+Alt+KeyR",
  splitDown: "Ctrl+Alt+KeyD",
  closePane: "Ctrl+Shift+KeyW",
  cycleTab: "Shift+Tab",
  prevTab: "Ctrl+ArrowLeft",
  nextTab: "Ctrl+ArrowRight",
  focusLeft: "Alt+ArrowLeft",
  focusRight: "Alt+ArrowRight",
  focusUp: "Alt+ArrowUp",
  focusDown: "Alt+ArrowDown",
  resizeLeft: "Ctrl+Shift+ArrowLeft",
  resizeRight: "Ctrl+Shift+ArrowRight",
  resizeUp: "Ctrl+Shift+ArrowUp",
  resizeDown: "Ctrl+Shift+ArrowDown",
  copy: "Ctrl+Shift+KeyC",
  paste: "Ctrl+Shift+KeyV",
  showDock: "Ctrl+Shift+Space",
  rebuildRenderer: "Ctrl+Shift+KeyR",
};

/** 键盘事件 → 组合键字符串（修饰键固定顺序） */
export function eventToCombo(e: KeyboardEvent): string {
  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (e.metaKey) parts.push("Meta");
  // 纯修饰键本身不作为触发键
  if (!["ControlLeft", "ControlRight", "AltLeft", "AltRight", "ShiftLeft", "ShiftRight", "MetaLeft", "MetaRight"].includes(e.code)) {
    parts.push(e.code);
  }
  return parts.join("+");
}

/** 组合键字符串 → 人类可读（KeyT→T，ArrowLeft→←，Digit1→1 等） */
export function comboToLabel(combo: string): string {
  return combo
    .split("+")
    .map((p) => {
      if (p.startsWith("Key")) return p.slice(3);
      if (p.startsWith("Digit")) return p.slice(5);
      const map: Record<string, string> = {
        ArrowLeft: "←", ArrowRight: "→", ArrowUp: "↑", ArrowDown: "↓",
        Tab: "Tab", Escape: "Esc", Space: "Space", Enter: "Enter",
        Ctrl: "Ctrl", Alt: "Alt", Shift: "Shift", Meta: "Meta",
      };
      return map[p] ?? p;
    })
    .join(" + ");
}

/** 合并默认与用户覆盖 */
export function resolveBindings(overrides: Record<string, string> | undefined): Record<Action, string> {
  return { ...DEFAULT_KEYBINDINGS, ...(overrides ?? {}) } as Record<Action, string>;
}

/** 事件命中哪个动作（无则 null） */
export function matchAction(e: KeyboardEvent, bindings: Record<Action, string>): Action | null {
  const combo = eventToCombo(e);
  for (const a of Object.keys(bindings) as Action[]) {
    if (bindings[a] === combo) return a;
  }
  return null;
}

// ---------- 标签页快速定位（主修饰键 + 数字键）----------

/** 设置界面展示的几个主修饰键选项（不提供单独 Alt：Alt+数字被桌面/终端大量占用） */
export const QUICK_SWITCH_MODIFIERS: Array<{ value: QuickSwitchModifier; label: string }> = [
  { value: "ctrl", label: "Ctrl" },
  { value: "ctrlShift", label: "Ctrl+Shift" },
  { value: "ctrlAlt", label: "Ctrl+Alt" },
];

/** 非法/缺失值收敛为默认 ctrl（与后端反序列化同一判据，防两处漂移） */
export function normalizeQuickSwitchModifier(v: unknown): QuickSwitchModifier {
  return v === "ctrlShift" || v === "ctrlAlt" ? v : "ctrl";
}

/**
 * 事件是否命中「主修饰键 + 数字键」，命中返回 0 起始的标签页序号（1–9 → 0..8，0 → 9），
 * 否则 null。修饰键是**精确匹配**：不允许多余的 Shift/Alt/Meta（否则 Ctrl+Shift+1
 * 与 Ctrl+1 会混作一谈）。主键盘 Digit 与小键盘 Numpad 同义。
 */
export function quickSwitchTarget(e: KeyboardEvent, modifier: QuickSwitchModifier): number | null {
  if (!e.ctrlKey || e.metaKey) return null;
  const wantShift = modifier === "ctrlShift";
  const wantAlt = modifier === "ctrlAlt";
  if (e.shiftKey !== wantShift || e.altKey !== wantAlt) return null;
  let digit: string | null = null;
  if (/^Digit[0-9]$/.test(e.code) || /^Numpad[0-9]$/.test(e.code)) {
    digit = e.code.slice(-1);
  }
  if (digit === null) return null;
  return digit === "0" ? 9 : Number(digit) - 1;
}
