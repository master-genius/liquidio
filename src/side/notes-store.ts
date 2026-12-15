/**
 * 微记录（原「便签」）数据层 + 应用级提醒调度器。
 *
 * 存储走 Rust 命令（~/.config/liquidio/notes/ 独立目录，不进 settings.json）：
 *   notes_load / notes_save / notes_import_image / notes_remove_image
 *
 * ⚠ 提醒调度器必须在应用级（main.ts 启动时 initNotesScheduler），不能挂在侧栏组件上：
 *    侧栏关闭/切走时提醒仍要生效。
 *
 * 提醒状态机（纯函数，可单测）：
 *   有效时间 = reminder.snoozeUntil ?? reminder.dueAt
 *   触发条件：state === "pending" && now >= 有效时间 &&
 *             (lastFiredAt === null || lastFiredAt < 有效时间)
 *   触发后写 lastFiredAt = now；「完成」→ state="done"；「稍后 Δ」→ snoozeUntil = now + Δ
 *   （因为 lastFiredAt < 新有效时间，到点会再次触发）
 */

import { api } from "../ipc";
import type { NoteItem, NoteReminder } from "../types";

type Listener = (notes: NoteItem[]) => void;

let notes: NoteItem[] = [];
let loaded = false;
const listeners = new Set<Listener>();

export function getNotes(): NoteItem[] {
  return notes;
}

export function onNotesChange(fn: Listener): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

function emit(): void {
  for (const fn of listeners) fn(notes);
}

export async function loadNotes(): Promise<void> {
  try {
    notes = await api.notesLoad();
  } catch {
    notes = [];
  }
  loaded = true;
  emit();
}

export function notesLoaded(): boolean {
  return loaded;
}

function persist(): void {
  void api.notesSave(notes).catch(() => {});
}

export function newNoteId(): string {
  return crypto.randomUUID();
}

export function upsertNote(n: NoteItem): void {
  const i = notes.findIndex((x) => x.id === n.id);
  if (i >= 0) {
    notes = notes.map((x) => (x.id === n.id ? n : x));
  } else {
    notes = [n, ...notes];
  }
  emit();
  persist();
}

export function deleteNote(id: string): void {
  const target = notes.find((x) => x.id === id);
  notes = notes.filter((x) => x.id !== id);
  emit();
  persist();
  if (target) {
    for (const p of target.images) {
      void api.notesRemoveImage(p).catch(() => {});
    }
  }
}

/** 列表显示标题：有标题用标题，否则正文前 6 个字符 + "..."（换行压空格） */
export function noteDisplayTitle(n: NoteItem): string {
  const t = n.title.trim();
  if (t) return t;
  const flat = n.content.trim().replace(/\s+/g, " ");
  const chars = [...flat];
  if (chars.length === 0) return "（空记录）";
  return chars.slice(0, 6).join("") + "...";
}

/* ---------------- 提醒调度 ---------------- */

export function reminderEffectiveAt(r: NoteReminder): number {
  return r.snoozeUntil ?? r.dueAt;
}

/** 纯函数：这条提醒此刻是否该弹（未完成 + 到点 + 本轮未提醒过） */
export function reminderDue(r: NoteReminder | null, now: number): boolean {
  if (!r || r.state !== "pending") return false;
  const eff = reminderEffectiveAt(r);
  if (now < eff) return false;
  if (r.lastFiredAt !== null && r.lastFiredAt >= eff) return false;
  return true;
}

/** 当前所有到点的记录（按到期时间升序） */
export function dueNotes(now: number): NoteItem[] {
  return notes
    .filter((n) => reminderDue(n.reminder, now))
    .sort((a, b) => reminderEffectiveAt(a.reminder!) - reminderEffectiveAt(b.reminder!));
}

/** 标记已提醒（lastFiredAt = now），返回更新后的记录（不落盘由调用方统一） */
export function markReminderFired(n: NoteItem, now: number): NoteItem {
  if (!n.reminder) return n;
  return { ...n, reminder: { ...n.reminder, lastFiredAt: now } };
}

export function completeReminder(n: NoteItem): NoteItem {
  if (!n.reminder) return n;
  return { ...n, reminder: { ...n.reminder, state: "done" } };
}

export function snoozeReminder(n: NoteItem, until: number): NoteItem {
  if (!n.reminder) return n;
  return { ...n, reminder: { ...n.reminder, snoozeUntil: until } };
}

/**
 * 应用级提醒调度器。由 main.ts 在 bootstrap 里调用一次。
 * 每 20s 轮询一次（粗粒度即可，提醒不是硬实时）；到点逐条弹窗（由 onFire 提供）。
 * ⚠ 首次加载后立刻检查一次，覆盖「关机期间错过提醒，启动后补弹」。
 */
export function startNotesScheduler(onFire: (n: NoteItem) => void, intervalMs = 20_000): () => void {
  const timer = window.setInterval(async () => {
    if (!loaded) return;
    const now = Date.now();
    const due = dueNotes(now);
    for (const n of due) {
      // 立即写 lastFiredAt 并落盘：防止弹窗期间下一轮又弹同一张
      upsertNote(markReminderFired(n, now));
      onFire(notes.find((x) => x.id === n.id) ?? n);
    }
  }, intervalMs);
  return () => window.clearInterval(timer);
}
