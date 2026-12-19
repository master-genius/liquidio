/**
 * 侧面板配置的实例级状态（按 slot 分片，sidepanel-<slot>.json，与 session 同语义）。
 *
 * 与 settings 不同：这些字段每个 liquidio 实例各一份，互不覆盖 ——
 * 读写全部走 Rust 命令 sidepanel_get / sidepanel_patch（flock + 归一 + 原子写），
 * 前端只在这里缓存并在变更时通知（SidePanel 与设置弹窗都监听同一份）。
 */

import { api } from "../ipc";
import type { SidePanelConfig, SidePanelPatch } from "../types";

export const DEFAULT_SIDE_PANEL: SidePanelConfig = {
  enabled: true,
  position: "left",
  width: 0.20,
  opacity: 0,
  blocks: [{ kind: "tabs" }],
  widgetTitleSize: 13,
  widgetTitleColor: null,
};

let current: SidePanelConfig = DEFAULT_SIDE_PANEL;
const listeners = new Set<(c: SidePanelConfig) => void>();

/** 本实例的 slot 号（sessionAcquire 分配；null = 未取到） */
let instanceSlot: number | null = null;

export function setInstanceSlot(slot: number | null): void {
  instanceSlot = slot;
}

export function getInstanceSlot(): number | null {
  return instanceSlot;
}

export function getSidePanelConfig(): SidePanelConfig {
  return current;
}

export function onSidePanelChange(fn: (c: SidePanelConfig) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(): void {
  for (const fn of listeners) fn(current);
}

/** 加载本实例的侧面板配置（slot 未分配 / 读取失败时退回默认，不阻塞启动）。 */
export async function loadSidePanelConfig(): Promise<SidePanelConfig> {
  try {
    current = await api.sidePanelGet();
  } catch {
    current = DEFAULT_SIDE_PANEL;
  }
  emit();
  return current;
}

/**
 * 增量更新（只发要改的字段）：本地先合并让滑杆即时反馈，落盘以后端返回的归一结果为准。
 * 失败时保留本地值（不回滚——UI 已按新值渲染，回滚会闪）。
 */
export async function patchSidePanelConfig(patch: SidePanelPatch): Promise<SidePanelConfig> {
  current = { ...current, ...patch } as SidePanelConfig;
  emit();
  try {
    const merged = await api.sidePanelPatch(patch);
    current = merged;
    emit();
    return merged;
  } catch {
    return current;
  }
}
