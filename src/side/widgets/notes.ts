/**
 * 微记录（原「便签」）：侧栏叶子组件（列表）+ 编辑弹窗 + 提醒弹窗。
 *
 * 列表：按分类可筛选；每行 = 标题（无标题取正文前 6 字 + "..."）+ 分类小标 + 提醒标记。
 * 编辑弹窗：样式同 .modal 族（居中浮层）：标题、分类（datalist 提示已有分类）、正文、
 *           图片缩略图（添加/移除）、提醒时间与状态；底部 删除（带确认）/ 保存 / 取消。
 * 提醒弹窗：展示标题、正文、图片；按钮「完成」「稍后 10 分钟」「稍后 1 小时」「打开微记录」。
 */

import type { NoteItem, NoteReminder } from "../../types";
import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { api } from "../../ipc";
import {
  deleteNote, getNotes, noteDisplayTitle, onNotesChange, upsertNote,
} from "../notes-store";
import { confirmDialog, toast } from "../../ui";

const REMINDER_SNOOZE_MENU_MS = 10 * 60 * 1000;
const REMINDER_SNOOZE_HOUR_MS = 60 * 60 * 1000;

/* ---------------- 列表 ---------------- */

export function mountNotesList(host: HTMLElement, _ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-notes";

  const bar = document.createElement("div");
  bar.className = "sp-notes-bar";
  const filter = document.createElement("select");
  filter.className = "sp-notes-filter";
  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "sp-notes-add";
  addBtn.textContent = "+ 新建";
  bar.append(filter, addBtn);

  const list = document.createElement("div");
  list.className = "sp-notes-list";
  root.append(bar, list);
  host.appendChild(root);

  let currentCat = "";

  const renderFilter = () => {
    const cats = Array.from(new Set(getNotes().map((n) => n.category.trim()).filter(Boolean))).sort();
    filter.textContent = "";
    const all = document.createElement("option");
    all.value = "";
    all.textContent = "全部分类";
    filter.appendChild(all);
    for (const c of cats) {
      const o = document.createElement("option");
      o.value = c;
      o.textContent = c;
      filter.appendChild(o);
    }
    if (currentCat && !cats.includes(currentCat)) currentCat = "";
    filter.value = currentCat;
  };

  const render = () => {
    renderFilter();
    list.textContent = "";
    const items = getNotes()
      .filter((n) => !currentCat || n.category.trim() === currentCat)
      .sort((a, b) => b.updatedAt - a.updatedAt);
    if (items.length === 0) {
      const empty = document.createElement("div");
      empty.className = "sp-notes-empty";
      empty.textContent = "还没有微记录";
      list.appendChild(empty);
      return;
    }
    for (const n of items) {
      const row = document.createElement("div");
      row.className = "sp-notes-row";
      const title = document.createElement("div");
      title.className = "sp-notes-title";
      title.textContent = noteDisplayTitle(n);
      const meta = document.createElement("div");
      meta.className = "sp-notes-meta";
      const cat = document.createElement("span");
      cat.className = "sp-notes-cat";
      cat.textContent = n.category.trim() || "未分类";
      const flags = document.createElement("span");
      flags.className = "sp-notes-flags";
      if (n.images.length > 0) flags.textContent = `🖼 ${n.images.length}`;
      if (n.reminder) {
        const r = document.createElement("span");
        r.className = "sp-notes-remind " + (n.reminder.state === "done" ? "done" : "pending");
        r.textContent = n.reminder.state === "done" ? "✓" : "⏰";
        r.title = new Date(n.reminder.snoozeUntil ?? n.reminder.dueAt).toLocaleString();
        flags.appendChild(r);
      }
      meta.append(cat, flags);
      row.append(title, meta);
      row.addEventListener("click", () => openNoteEditor(n.id));
      list.appendChild(row);
    }
  };

  filter.addEventListener("change", () => {
    currentCat = filter.value;
    render();
  });
  addBtn.addEventListener("click", () => openNoteEditor(null));

  const off = onNotesChange(render);
  render();

  return {
    dispose() {
      off();
      root.remove();
    },
  };
}

/* ---------------- 编辑弹窗 ---------------- */

function toDatetimeLocal(ms: number | null): string {
  if (ms === null) return "";
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fromDatetimeLocal(v: string): number | null {
  if (!v) return null;
  const t = new Date(v).getTime();
  return Number.isFinite(t) ? t : null;
}

export function openNoteEditor(id: string | null): void {
  const existing = id ? getNotes().find((n) => n.id === id) ?? null : null;

  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const modal = document.createElement("div");
  modal.className = "modal note-editor";
  modal.innerHTML = `
    <h3></h3>
    <label class="ne-field">标题 <input class="ne-title" type="text" spellcheck="false" placeholder="留空则用正文前 6 个字符"></label>
    <label class="ne-field">分类 <input class="ne-cat" type="text" list="note-cat-list" spellcheck="false" placeholder="如 工作 / 学习"></label>
    <datalist id="note-cat-list"></datalist>
    <label class="ne-field">正文 <textarea class="ne-content" rows="8" spellcheck="false"></textarea></label>
    <div class="ne-images-head"><span>图片</span><button type="button" class="btn ne-image-add">添加图片</button></div>
    <div class="ne-images"></div>
    <div class="ne-remind">
      <label class="ne-field">提醒时间 <input class="ne-remind-at" type="datetime-local"></label>
      <div class="ne-remind-state"></div>
      <label class="check ne-remind-clear"><input type="checkbox" class="ne-remind-off"> 取消提醒</label>
    </div>
    <div class="modal-actions">
      <button type="button" class="btn danger ne-del">删除</button>
      <span style="flex:1"></span>
      <button type="button" class="btn" data-act="cancel">取消</button>
      <button type="button" class="btn primary" data-act="save">保存</button>
    </div>`;
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const modalH3 = modal.querySelector("h3") as HTMLElement;
  modalH3.textContent = existing ? "编辑微记录" : "新建微记录";
  const titleInput = modal.querySelector(".ne-title") as HTMLInputElement;
  const catInput = modal.querySelector(".ne-cat") as HTMLInputElement;
  const listEl = modal.querySelector("#note-cat-list") as HTMLDataListElement;
  for (const c of new Set(getNotes().map((n) => n.category.trim()).filter(Boolean))) {
    const o = document.createElement("option");
    o.value = c;
    listEl.appendChild(o);
  }
  const contentInput = modal.querySelector(".ne-content") as HTMLTextAreaElement;
  const imagesBox = modal.querySelector(".ne-images") as HTMLElement;
  const imgAdd = modal.querySelector(".ne-image-add") as HTMLButtonElement;
  const remindAt = modal.querySelector(".ne-remind-at") as HTMLInputElement;
  const remindState = modal.querySelector(".ne-remind-state") as HTMLElement;
  const remindOff = modal.querySelector(".ne-remind-off") as HTMLInputElement;

  titleInput.value = existing?.title ?? "";
  catInput.value = existing?.category ?? "";
  contentInput.value = existing?.content ?? "";

  const images: string[] = existing ? [...existing.images] : [];
  let reminder: NoteReminder | null = existing?.reminder ? { ...existing.reminder } : null;

  const renderRemindState = () => {
    if (!reminder) {
      remindState.textContent = "";
      remindOff.checked = true;
      remindAt.disabled = true;
      remindAt.value = "";
      return;
    }
    remindOff.checked = false;
    remindAt.disabled = false;
    remindAt.value = toDatetimeLocal(reminder.dueAt);
    if (reminder.state === "done") {
      remindState.textContent = "状态：已完成（不再提醒）";
    } else {
      const eff = reminder.snoozeUntil ?? reminder.dueAt;
      remindState.textContent = `状态：待提醒 · ${new Date(eff).toLocaleString()}${reminder.snoozeUntil ? "（已稍后）" : ""}`;
    }
  };
  renderRemindState();

  remindOff.addEventListener("change", () => {
    if (remindOff.checked) {
      reminder = null;
    } else {
      reminder = {
        dueAt: fromDatetimeLocal(remindAt.value) ?? Date.now() + 30 * 60 * 1000,
        state: "pending",
        snoozeUntil: null,
        lastFiredAt: null,
      };
    }
    renderRemindState();
  });
  remindAt.addEventListener("change", () => {
    const t = fromDatetimeLocal(remindAt.value);
    if (t === null) return;
    if (!reminder) {
      reminder = { dueAt: t, state: "pending", snoozeUntil: null, lastFiredAt: null };
    } else {
      reminder.dueAt = t;
      reminder.snoozeUntil = null;
      reminder.state = "pending";
      reminder.lastFiredAt = null;
    }
    renderRemindState();
  });

  const renderImages = () => {
    imagesBox.textContent = "";
    for (const p of images) {
      const cell = document.createElement("div");
      cell.className = "ne-img-cell";
      const img = document.createElement("img");
      img.className = "ne-img";
      void api.imagePreview("local", p).then((r) => {
        const ext = p.split(".").pop()?.toLowerCase() ?? "png";
        img.src = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${r.data}`;
      }).catch(() => {
        cell.classList.add("broken");
      });
      const del = document.createElement("button");
      del.type = "button";
      del.className = "ne-img-del";
      del.textContent = "×";
      del.title = "移除图片";
      del.addEventListener("click", () => {
        const i = images.indexOf(p);
        if (i >= 0) images.splice(i, 1);
        if (existing) void api.notesRemoveImage(p).catch(() => {});
        renderImages();
      });
      cell.append(img, del);
      imagesBox.appendChild(cell);
    }
  };
  renderImages();

  imgAdd.addEventListener("click", async () => {
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const picked = await open({
        multiple: true,
        title: "选择图片",
        filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "gif", "webp", "bmp", "svg"] }],
      });
      const paths = (Array.isArray(picked) ? picked : picked ? [picked] : []) as string[];
      for (const p of paths) {
        const saved = await api.notesImportImage(p).catch((e) => {
          toast(`导入图片失败: ${e}`, true);
          return null;
        });
        if (saved) images.push(saved);
      }
      renderImages();
    } catch (e) {
      toast(String(e), true);
    }
  });

  const close = () => overlay.remove();
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  (modal.querySelector('[data-act="cancel"]') as HTMLButtonElement).addEventListener("click", close);
  (modal.querySelector(".ne-del") as HTMLButtonElement).addEventListener("click", async () => {
    if (!existing) {
      close();
      return;
    }
    const ok = await confirmDialog("删除微记录", `确定删除「${noteDisplayTitle(existing)}」吗？`);
    if (!ok) return;
    deleteNote(existing.id);
    close();
  });
  (modal.querySelector('[data-act="save"]') as HTMLButtonElement).addEventListener("click", () => {
    const now = Date.now();
    let r = reminder;
    if (r) {
      const t = fromDatetimeLocal(remindAt.value);
      r = { ...r, dueAt: t ?? r.dueAt };
      if (r.state !== "done") r.state = "pending";
    }
    const item: NoteItem = {
      id: existing?.id ?? crypto.randomUUID(),
      title: titleInput.value.trim(),
      content: contentInput.value,
      category: catInput.value.trim(),
      images: [...images],
      createdAt: existing?.createdAt ?? now,
      updatedAt: now,
      reminder: r,
    };
    upsertNote(item);
    toast("已保存");
    close();
  });

  titleInput.focus();
}

/* ---------------- 提醒弹窗 ---------------- */

export function showNoteReminder(n: NoteItem): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const modal = document.createElement("div");
  modal.className = "modal note-remind-dialog";
  modal.innerHTML = `
    <h3>微记录提醒</h3>
    <div class="nr-title"></div>
    <div class="nr-content"></div>
    <div class="nr-images"></div>
    <div class="nr-due"></div>
    <div class="modal-actions">
      <button type="button" class="btn primary" data-act="done">完成</button>
      <button type="button" class="btn" data-act="later10">稍后 10 分钟</button>
      <button type="button" class="btn" data-act="later60">稍后 1 小时</button>
      <span style="flex:1"></span>
      <button type="button" class="btn" data-act="open">打开微记录</button>
    </div>`;
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const tEl = modal.querySelector(".nr-title") as HTMLElement;
  tEl.textContent = noteDisplayTitle(n);
  const cEl = modal.querySelector(".nr-content") as HTMLElement;
  cEl.textContent = n.content;
  const iEl = modal.querySelector(".nr-images") as HTMLElement;
  for (const p of n.images.slice(0, 6)) {
    const img = document.createElement("img");
    img.className = "ne-img";
    void api.imagePreview("local", p).then((r) => {
      const ext = p.split(".").pop()?.toLowerCase() ?? "png";
      img.src = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${r.data}`;
    }).catch(() => {});
    iEl.appendChild(img);
  }
  const dEl = modal.querySelector(".nr-due") as HTMLElement;
  if (n.reminder) dEl.textContent = `原定时间：${new Date(n.reminder.snoozeUntil ?? n.reminder.dueAt).toLocaleString()}`;

  const cur = () => getNotes().find((x) => x.id === n.id) ?? n;
  const close = () => overlay.remove();
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) {
      // 点遮罩关闭 = 视为稍后 10 分钟（不留无解状态）
      upsertNote({ ...cur(), reminder: cur().reminder ? { ...cur().reminder!, snoozeUntil: Date.now() + REMINDER_SNOOZE_MENU_MS } : null });
      close();
    }
  });
  (modal.querySelector('[data-act="done"]') as HTMLButtonElement).addEventListener("click", () => {
    const c = cur();
    if (c.reminder) upsertNote({ ...c, reminder: { ...c.reminder, state: "done" } });
    close();
  });
  (modal.querySelector('[data-act="later10"]') as HTMLButtonElement).addEventListener("click", () => {
    const c = cur();
    if (c.reminder) upsertNote({ ...c, reminder: { ...c.reminder, snoozeUntil: Date.now() + REMINDER_SNOOZE_MENU_MS } });
    close();
  });
  (modal.querySelector('[data-act="later60"]') as HTMLButtonElement).addEventListener("click", () => {
    const c = cur();
    if (c.reminder) upsertNote({ ...c, reminder: { ...c.reminder, snoozeUntil: Date.now() + REMINDER_SNOOZE_HOUR_MS } });
    close();
  });
  (modal.querySelector('[data-act="open"]') as HTMLButtonElement).addEventListener("click", () => {
    close();
    openNoteEditor(n.id);
  });
}
