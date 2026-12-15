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
import { confirmDialog, customSelect, promptDialog, showImageViewer, showMenu, toast, type CSOption } from "../../ui";
import { renderMarkdown } from "../markdown";

const REMINDER_SNOOZE_MENU_MS = 10 * 60 * 1000;
const REMINDER_SNOOZE_HOUR_MS = 60 * 60 * 1000;

/* ---------------- 列表 ---------------- */

export function mountNotesList(host: HTMLElement, _ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-notes";

  const bar = document.createElement("div");
  bar.className = "sp-notes-bar";
  const filterMount = document.createElement("span");
  filterMount.className = "sp-notes-filter-cs";
  const addBtn = document.createElement("button");
  addBtn.type = "button";
  addBtn.className = "sp-notes-add";
  addBtn.textContent = "+ 新建";
  bar.append(filterMount, addBtn);

  const list = document.createElement("div");
  list.className = "sp-notes-list";
  root.append(bar, list);
  host.appendChild(root);

  let currentCat = "";
  const filterSel = customSelect(
    [{ value: "", label: "全部分类" }],
    "",
    (v) => {
      currentCat = v;
      render();
    },
    240,
  );
  filterMount.appendChild(filterSel.el);

  const renderFilter = () => {
    const cats = Array.from(new Set(getNotes().map((n) => n.category.trim()).filter(Boolean))).sort();
    if (currentCat && !cats.includes(currentCat)) currentCat = "";
    filterSel.setOptions([
      { value: "", label: "全部分类" },
      ...cats.map((c) => ({ value: c, label: c })),
    ]);
    filterSel.setValue(currentCat);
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
      // 点击先看预览（渲染后的正文 + 图片），要改点预览窗口里的「编辑」
      row.addEventListener("click", () => openNotePreview(n.id));
      list.appendChild(row);
    }
  };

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

/* ---------------- 预览弹窗（点击记录先看这个） ---------------- */

export function openNotePreview(id: string): void {
  const note = getNotes().find((n) => n.id === id);
  if (!note) {
    toast("这条微记录已不存在", true);
    return;
  }
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  const modal = document.createElement("div");
  modal.className = "modal note-preview";
  modal.innerHTML = `
    <div class="np-head">
      <h3 class="np-title"></h3>
      <button type="button" class="np-edit btn">编辑</button>
    </div>
    <div class="np-meta"></div>
    <div class="np-images"></div>
    <div class="np-body md"></div>
    <div class="np-remind"></div>`;
  overlay.appendChild(modal);
  document.body.appendChild(overlay);

  const titleEl = modal.querySelector(".np-title") as HTMLElement;
  titleEl.textContent = noteDisplayTitle(note);

  const metaEl = modal.querySelector(".np-meta") as HTMLElement;
  const cat = note.category.trim() || "未分类";
  const updated = new Date(note.updatedAt).toLocaleString();
  metaEl.textContent = `${cat} · 更新于 ${updated}`;

  const imagesBox = modal.querySelector(".np-images") as HTMLElement;
  if (note.images.length > 0) {
    imagesBox.hidden = false;
    note.images.forEach((p) => {
      const img = document.createElement("img");
      img.className = "np-img";
      img.title = "点击查看大图";
      img.addEventListener("click", () => {
        // 复用通用图片查看器（缩放/旋转/适应窗口）
        showImageViewer(p.split("/").pop() ?? "图片", api.imagePreview("local", p).then((r) => {
          const ext = p.split(".").pop()?.toLowerCase() ?? "png";
          return `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${r.data}`;
        }));
      });
      void api.imagePreview("local", p).then((r) => {
        const ext = p.split(".").pop()?.toLowerCase() ?? "png";
        img.src = `data:image/${ext === "jpg" ? "jpeg" : ext};base64,${r.data}`;
      }).catch(() => {
        img.remove();
      });
      imagesBox.appendChild(img);
    });
  } else {
    imagesBox.hidden = true;
  }

  const bodyEl = modal.querySelector(".np-body") as HTMLElement;
  if (note.content.trim()) {
    bodyEl.innerHTML = renderMarkdown(note.content);
    // 链接：不在 webview 里导航，交给系统浏览器
    bodyEl.addEventListener("click", (e) => {
      const a = (e.target as HTMLElement).closest("a.md-link") as HTMLElement | null;
      if (!a) return;
      e.preventDefault();
      const href = a.dataset.href;
      if (href) void api.openExternal(href).catch(() => {});
    });
  } else {
    bodyEl.innerHTML = '<p class="np-empty">（无正文）</p>';
  }

  const remEl = modal.querySelector(".np-remind") as HTMLElement;
  if (note.reminder) {
    const eff = note.reminder.snoozeUntil ?? note.reminder.dueAt;
    remEl.textContent = note.reminder.state === "done"
      ? `提醒已完成 · ${new Date(eff).toLocaleString()}`
      : `提醒：${new Date(eff).toLocaleString()}`;
    remEl.hidden = false;
  } else {
    remEl.hidden = true;
  }

  const close = () => {
    overlay.remove();
    document.removeEventListener("keydown", onKey);
  };
  const onKey = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      close();
    }
  };
  document.addEventListener("keydown", onKey);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  (modal.querySelector(".np-edit") as HTMLButtonElement).addEventListener("click", () => {
    close();
    openNoteEditor(note.id);
  });

  modal.tabIndex = -1;
  modal.focus();
}

/* ---------------- 编辑弹窗 ---------------- */

/** 日期键（YYYY-MM-DD，本地时区） */
function dayKey(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 日期键 + 时 + 分 → 本地时间戳 */
function composeTime(key: string, hour: number, minute: number): number | null {
  const [y, m, d] = key.split("-").map(Number);
  if (!y || !m || !d) return null;
  const t = new Date(y, m - 1, d, hour, minute, 0, 0).getTime();
  return Number.isFinite(t) ? t : null;
}

function dayLabel(ms: number): string {
  const d = new Date(ms);
  const wd = ["日", "一", "二", "三", "四", "五", "六"][d.getDay()];
  return `${d.getMonth() + 1}月${d.getDate()}日 周${wd}`;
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
    <div class="ne-field">分类 <span class="cs-mount ne-cat-cs"></span></div>
    <label class="ne-field">正文 <textarea class="ne-content" rows="8" spellcheck="false"></textarea></label>
    <div class="ne-images-head"><span>图片</span><button type="button" class="btn ne-image-add">添加图片</button></div>
    <div class="ne-images"></div>
    <div class="ne-remind">
      <div class="ne-remind-head">
        <label class="check ne-remind-clear"><input type="checkbox" class="ne-remind-off"> 设置提醒</label>
        <span class="ne-remind-state"></span>
      </div>
      <div class="ne-remind-row">
        <button type="button" class="ne-remind-day"></button>
        <span class="ne-remind-hm ne-remind-hour"></span>
        <span class="ne-remind-colon">:</span>
        <span class="ne-remind-hm ne-remind-minute"></span>
      </div>
      <div class="ne-remind-presets"></div>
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
  const catMount = modal.querySelector(".ne-cat-cs") as HTMLElement;
  // 分类选择器：自建下拉（原生 select 在 WebKitGTK 下弹出白底列表，与主题割裂）。
  // 选项 = 已有分类 + 「未分类」+ 「新建分类…」（弹出输入框）。
  const existingCats = Array.from(new Set(getNotes().map((n) => n.category.trim()).filter(Boolean))).sort();
  let category = existing?.category?.trim() ?? "";
  const NEW_CAT = "\u0000new";
  const buildCatOptions = (): CSOption[] => {
    const opts: CSOption[] = [{ value: "", label: "未分类" }];
    for (const c of existingCats) opts.push({ value: c, label: c });
    if (category && !existingCats.includes(category)) opts.push({ value: category, label: category });
    opts.push({ separator: true });
    opts.push({ value: NEW_CAT, label: "新建分类…" });
    return opts;
  };
  const catSel = customSelect(buildCatOptions(), category, (v) => {
    if (v === NEW_CAT) {
      void promptDialog("新建分类", "").then((name) => {
        const t = (name ?? "").trim();
        if (!t) {
          catSel.setValue(category);
          return;
        }
        category = t;
        if (!existingCats.includes(t)) {
          existingCats.push(t);
          existingCats.sort();
          catSel.setOptions(buildCatOptions());
        }
        catSel.setValue(t);
      });
      return;
    }
    category = v;
  });
  catMount.appendChild(catSel.el);
  const contentInput = modal.querySelector(".ne-content") as HTMLTextAreaElement;
  const imagesBox = modal.querySelector(".ne-images") as HTMLElement;
  const imgAdd = modal.querySelector(".ne-image-add") as HTMLButtonElement;
  const remindState = modal.querySelector(".ne-remind-state") as HTMLElement;
  const remindOff = modal.querySelector(".ne-remind-off") as HTMLInputElement;
  const dayBtn = modal.querySelector(".ne-remind-day") as HTMLButtonElement;
  const hourMount = modal.querySelector(".ne-remind-hour") as HTMLElement;
  const minuteMount = modal.querySelector(".ne-remind-minute") as HTMLElement;
  const presetsBox = modal.querySelector(".ne-remind-presets") as HTMLElement;
  const remindRow = modal.querySelector(".ne-remind-row") as HTMLElement;

  titleInput.value = existing?.title ?? "";
  contentInput.value = existing?.content ?? "";

  const images: string[] = existing ? [...existing.images] : [];
  let reminder: NoteReminder | null = existing?.reminder ? { ...existing.reminder } : null;

  // ---- 时间选择：日期按钮（菜单选天）+ 时/分自建下拉 ----
  // 不用原生 <select>/<input type=datetime-local>：WebKitGTK 下前者弹出白底列表、
  // 后者根本没有可用控件（点不开），所以全部走 customSelect（.ctx-menu 跟随主题）。
  let pickedDay = dayKey(Date.now());
  let pickedHour = 9;
  let pickedMinute = 0;

  const HOUR_OPTS: CSOption[] = Array.from({ length: 24 }, (_, h) => ({
    value: String(h),
    label: String(h).padStart(2, "0"),
  }));
  const MINUTE_OPTS: CSOption[] = Array.from({ length: 12 }, (_, k) => {
    const m = k * 5;
    return { value: String(m), label: String(m).padStart(2, "0") };
  });
  const hourSel = customSelect(HOUR_OPTS, "9", () => onHourMinuteChange(), 220);
  const minuteSel = customSelect(MINUTE_OPTS, "0", () => onHourMinuteChange(), 220);
  hourMount.appendChild(hourSel.el);
  minuteMount.appendChild(minuteSel.el);

  const currentDue = (): number =>
    composeTime(pickedDay, pickedHour, pickedMinute) ?? Date.now() + 30 * 60 * 1000;

  const syncFromDue = (ms: number) => {
    pickedDay = dayKey(ms);
    const d = new Date(ms);
    pickedHour = d.getHours();
    pickedMinute = Math.floor(d.getMinutes() / 5) * 5;
    syncPickers();
  };

  const syncPickers = () => {
    const t = composeTime(pickedDay, pickedHour, pickedMinute) ?? Date.now();
    dayBtn.textContent = dayLabel(t);
    hourSel.setValue(String(pickedHour));
    minuteSel.setValue(String(pickedMinute));
    if (reminder && reminder.state !== "done") {
      remindState.textContent = `将提醒：${new Date(t).toLocaleString()}`;
    }
  };

  /** 日期按钮：菜单列出今天起 7 天 + 自定义日期（promptDialog 输入 YYYY-MM-DD） */
  dayBtn.addEventListener("click", () => {
    const r = dayBtn.getBoundingClientRect();
    const today = new Date();
    today.setHours(0, 0, 0, 0);
    const items: Array<{ label: string; action?: () => void }> = [];
    for (let i = 0; i < 7; i++) {
      const d = new Date(today.getTime() + i * 24 * 3600 * 1000);
      const key = dayKey(d.getTime());
      const tag = i === 0 ? "（今天）" : i === 1 ? "（明天）" : i === 2 ? "（后天）" : "";
      items.push({
        label: `${d.getMonth() + 1}月${d.getDate()}日 周${["日", "一", "二", "三", "四", "五", "六"][d.getDay()]}${tag}`,
        action: () => {
          pickedDay = key;
          if (reminder) { reminder.dueAt = currentDue(); reminder.snoozeUntil = null; reminder.lastFiredAt = null; }
          syncPickers();
        },
      });
    }
    items.push({
      label: "自定义日期…",
      action: () => {
        void promptDialog("选择日期（YYYY-MM-DD）", pickedDay).then((v) => {
          if (!v) return;
          const m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v.trim());
          if (!m) { toast("日期格式应为 YYYY-MM-DD", true); return; }
          const key = `${m[1]}-${m[2].padStart(2, "0")}-${m[3].padStart(2, "0")}`;
          if (composeTime(key, pickedHour, pickedMinute) === null) { toast("无效日期", true); return; }
          pickedDay = key;
          if (reminder) { reminder.dueAt = currentDue(); reminder.snoozeUntil = null; reminder.lastFiredAt = null; }
          syncPickers();
        });
      },
    });
    showMenu(r.left, r.bottom + 2, items, Math.max(200, r.width));
  });

  const onHourMinuteChange = () => {
    pickedHour = Number(hourSel.getValue()) || 0;
    pickedMinute = Number(minuteSel.getValue()) || 0;
    if (reminder) {
      reminder.dueAt = currentDue();
      reminder.snoozeUntil = null;
      reminder.lastFiredAt = null;
      if (reminder.state !== "done") reminder.state = "pending";
    }
    syncPickers();
  };

  /** 快捷预设：点一下直接选中对应时间并勾上「设置提醒」 */
  const applyPreset = (ms: number) => {
    remindOff.checked = true;
    const d = new Date(ms);
    reminder = {
      dueAt: ms,
      state: "pending",
      snoozeUntil: null,
      lastFiredAt: null,
    };
    pickedDay = dayKey(ms);
    pickedHour = d.getHours();
    pickedMinute = Math.floor(d.getMinutes() / 5) * 5;
    // 分钟向下取到 5 的倍数（select 只有 5 分钟档）
    reminder.dueAt = composeTime(pickedDay, pickedHour, pickedMinute) ?? ms;
    renderRemindState();
    syncPickers();
  };

  const presetDefs: Array<{ label: string; at: () => number }> = [
    { label: "1 小时后", at: () => Date.now() + 60 * 60 * 1000 },
    { label: "今晚 20:00", at: () => composeTime(dayKey(Date.now()), 20, 0) ?? Date.now() },
    { label: "明天 09:00", at: () => composeTime(dayKey(Date.now() + 24 * 3600 * 1000), 9, 0) ?? Date.now() },
  ];
  for (const p of presetDefs) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "ne-remind-preset";
    b.textContent = p.label;
    b.addEventListener("click", () => applyPreset(p.at()));
    presetsBox.appendChild(b);
  }

  const renderRemindState = () => {
    const on = remindOff.checked;
    remindRow.hidden = !on;
    if (!on) {
      remindState.textContent = "未设置提醒";
      return;
    }
    if (!reminder) {
      reminder = { dueAt: currentDue(), state: "pending", snoozeUntil: null, lastFiredAt: null };
    }
    if (reminder.state === "done") {
      remindState.textContent = "状态：已完成（不再提醒）";
    } else {
      remindState.textContent = `将提醒：${new Date(reminder.snoozeUntil ?? reminder.dueAt).toLocaleString()}`;
    }
  };

  remindOff.addEventListener("change", () => {
    if (!remindOff.checked) {
      reminder = null;
    } else {
      reminder = {
        dueAt: currentDue(),
        state: "pending",
        snoozeUntil: null,
        lastFiredAt: null,
      };
    }
    renderRemindState();
  });

  // 初始：已有提醒则按它回填；没有则预填「now+30min」但不勾选
  if (reminder) {
    remindOff.checked = true;
    syncFromDue(reminder.snoozeUntil ?? reminder.dueAt);
  } else {
    remindOff.checked = false;
    syncFromDue(Date.now() + 30 * 60 * 1000);
  }
  renderRemindState();
  if (reminder) syncPickers();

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
      r = { ...r, dueAt: currentDue() };
      if (r.state !== "done") r.state = "pending";
    }
    const item: NoteItem = {
      id: existing?.id ?? crypto.randomUUID(),
      title: titleInput.value.trim(),
      content: contentInput.value,
      category: category.trim(),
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
  // 提醒弹窗的正文也按 Markdown 渲染（与预览弹窗一致）
  cEl.classList.add("md");
  cEl.innerHTML = renderMarkdown(n.content);
  cEl.addEventListener("click", (e) => {
    const a = (e.target as HTMLElement).closest("a.md-link") as HTMLElement | null;
    if (!a) return;
    e.preventDefault();
    const href = a.dataset.href;
    if (href) void api.openExternal(href).catch(() => {});
  });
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
    openNotePreview(n.id);
  });
}
