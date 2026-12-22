/** 连接对话框（新建标签页选择连接项）、设置对话框与关于弹窗 */

import { api } from "./ipc";
import { getSettings, loadSettings, updateSettings, sanitizeScrollback } from "./settings";
import { getInstanceSlot, getSidePanelConfig, patchSidePanelConfig } from "./side/config-store";
import { allThemes, BUILTIN_THEMES, normalizeOverlayMaterial, resolveTheme } from "./themes";
import { confirmDialog, customSelect, showMenu, toast, baseName, type CSOption } from "./ui";
import {
  ACTIONS, comboToLabel, DEFAULT_KEYBINDINGS, eventToCombo, normalizeQuickSwitchModifier,
  QUICK_SWITCH_MODIFIERS, quickSwitchTarget, resolveBindings, type Action,
} from "./keybindings";
import type { ConnParams, Profile, Settings, ThemeDef, WallpaperSource } from "./types";

// 推荐字体（字重并入名字）；用户可在此基础上从系统字体中另选。
const MONO_FONTS = [
  "JetBrains Mono NL", // 内置（Regular，默认）
  "JetBrains Mono NL Light", // 内置（Light）
  "Cascadia Code",
  "Fira Code",
  "Source Code Pro",
  "Hack",
  "Consolas",
  "Menlo",
  "monospace",
];
const CJK_FONTS = [
  "Noto Sans CJK SC",
  "Noto Sans CJK SC Light",
  "Noto Sans CJK SC Medium",
  "Noto Sans SC",
  "Source Han Sans SC",
  "Microsoft YaHei",
  "PingFang SC",
  "WenQuanYi Micro Hei",
  "sans-serif",
];

// ---------- 关于弹窗 ----------

const REPO_URL = "https://github.com/master-genius/liquidio";

/** 标题栏「？」：软件简要信息（版本 / 开发者 / 许可证 / 仓库，仓库地址点击复制） */
export function showAboutDialog(): void {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal small about">
      <h3>LiquidIO</h3>
      <div class="about-body">
        <p class="about-desc">LiquidIO：终端 + AI/工具链的融合体验，原生支持自实现 SSH。</p>
        <div class="about-grid">
          <span>版本</span><b class="about-version">—</b>
          <span>开发者</span><b>BraveWang</b>
          <span>许可证</span><b>木兰宽松许可证 第2版（Mulan PSL v2）</b>
          <span>仓库</span><b><button type="button" class="about-repo" title="点击复制地址"></button></b>
        </div>
      </div>
      <div class="modal-actions center">
        <button type="button" class="btn primary" data-act="close">关闭</button>
      </div>
    </div>`;
  const repoBtn = overlay.querySelector(".about-repo") as HTMLButtonElement;
  repoBtn.textContent = REPO_URL;
  repoBtn.addEventListener("click", async () => {
    try {
      const { writeText } = await import("@tauri-apps/plugin-clipboard-manager");
      await writeText(REPO_URL);
      toast("仓库地址已复制到剪贴板");
    } catch {
      toast("复制失败", true);
    }
  });
  // 版本号取自 tauri.conf.json（打包元数据），避免前端硬编码不同步
  void import("@tauri-apps/api/app")
    .then(({ getVersion }) => getVersion())
    .then((v) => ((overlay.querySelector(".about-version") as HTMLElement).textContent = `v${v}`))
    .catch(() => {});
  const close = () => overlay.remove();
  overlay.querySelector('[data-act="close"]')!.addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  document.body.appendChild(overlay);
}

// ---------- 连接对话框 ----------

/** 打开连接窗时的预填意图（供 liossh 等场景复用）：选中已保存连接项，或临时主机。 */
export type ConnPrefill =
  | { kind: "profile"; profile: Profile }
  | { kind: "adhoc"; host: string; user?: string; port?: number };

/** 新建按钮的三选一确认：保存 / 保留（不保存也不清空）/ 取消。 */
function saveConfirmDialog(): Promise<"save" | "discard" | "cancel"> {
  return new Promise((resolve) => {
    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal small confirm">
        <h3>表单已修改</h3>
        <p class="modal-msg">当前表单尚未保存。保存则存入连接项并开始新建；保留则维持当前输入不清空。</p>
        <div class="modal-actions center">
          <button class="btn primary" data-act="save">保存</button>
          <button class="btn" data-act="discard">保留</button>
          <button class="btn" data-act="cancel">取消</button>
        </div>
      </div>`;
    const done = (v: "save" | "discard" | "cancel") => {
      overlay.remove();
      resolve(v);
    };
    overlay.querySelector('[data-act="save"]')!.addEventListener("click", () => done("save"));
    overlay.querySelector('[data-act="discard"]')!.addEventListener("click", () => done("discard"));
    overlay.querySelector('[data-act="cancel"]')!.addEventListener("click", () => done("cancel"));
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) done("cancel");
    });
    document.body.appendChild(overlay);
    (overlay.querySelector('[data-act="save"]') as HTMLElement).focus();
  });
}

export function showConnectDialog(
  onConnect: (params: ConnParams, profileId?: string) => Promise<void>,
  onLocal?: () => Promise<void>,
  prefill?: ConnPrefill,
) {
  const overlay = document.createElement("div");
  overlay.className = "modal-overlay";
  overlay.innerHTML = `
    <div class="modal connect">
      <h3>新建连接</h3>
      <div class="connect-layout">
        <div class="profile-panel">
          <div class="profile-list">
            <div class="profile-list-head">连接项（含 ~/.ssh/config 导入）</div>
            <div class="profile-items"></div>
          </div>
          <button type="button" class="btn new-conn-btn">+ 新建</button>
        </div>
        <form class="connect-form">
          <label>名称 <input name="name" placeholder="my-server" required></label>
          <div class="row">
            <label class="grow">主机 <input name="host" placeholder="example.com" required></label>
            <label class="port">端口 <input name="port" type="number" value="22" min="1" max="65535"></label>
          </div>
          <label>用户名 <input name="user" placeholder="root" required></label>
          <div class="auth-tabs">
            <button type="button" class="auth-tab active" data-tab="key">密钥</button>
            <button type="button" class="auth-tab" data-tab="password">密码</button>
          </div>
          <div class="auth-key">
            <input name="keyPath" type="hidden">
            <label>
              <span class="key-label-row">私钥内容
                <button type="button" class="btn tiny browse-key">从文件导入</button>
              </span>
              <textarea name="keyData" class="key-area" spellcheck="false" autocomplete="off"
                placeholder="粘贴私钥内容（-----BEGIN OPENSSH PRIVATE KEY----- …），或点「从文件导入」"></textarea>
            </label>
            <label>私钥口令（可选）<input name="passphrase" type="password" autocomplete="off"></label>
            <p class="hint">私钥内容随连接项保存到应用配置（profiles.json，权限 0600），不依赖你的文件路径。</p>
          </div>
          <div class="auth-pass" style="display:none">
            <label>密码 <input name="password" type="password" autocomplete="off"></label>
            <p class="hint">密码随连接项保存（0600）；密钥认证失败时自动回退使用密码。</p>
          </div>
          <details class="advanced">
            <summary>高级选项</summary>
            <label>备注 / 标记 <input name="note" placeholder="生产环境 · 华东节点" spellcheck="false"></label>
            <div class="row">
              <label class="grow">保活间隔（秒）<input name="keepalive" type="number" min="1" max="3600" placeholder="15"></label>
              <label class="grow">连接超时（秒）<input name="timeout" type="number" min="1" max="600" placeholder="20"></label>
            </div>
          </details>
          <div class="modal-actions">
            <button type="button" class="btn save-profile">保存连接项</button>
            <span class="grow"></span>
            <button type="button" class="btn" data-act="cancel">取消</button>
            <button type="submit" class="btn primary">连接</button>
          </div>
          <p class="hint">口令不保存，仅用于本次连接。</p>
        </form>
      </div>
    </div>`;
  document.body.appendChild(overlay);

  const form = overlay.querySelector(".connect-form") as HTMLFormElement;
  const field = (n: string) => form.elements.namedItem(n) as HTMLInputElement;

  // 认证 Tab：密钥 / 密码并列，两者值独立保留，切换不丢失。
  // activeAuth 决定连接时先尝试哪种方式（主方式），失败后后端自动回退。
  let activeAuth: "key" | "password" = "key";
  const syncAuthUI = () => {
    overlay.querySelectorAll(".auth-tab").forEach((t) => {
      t.classList.toggle("active", (t as HTMLElement).dataset.tab === activeAuth);
    });
    (overlay.querySelector(".auth-key") as HTMLElement).style.display =
      activeAuth === "key" ? "" : "none";
    (overlay.querySelector(".auth-pass") as HTMLElement).style.display =
      activeAuth === "password" ? "" : "none";
  };
  overlay.querySelectorAll(".auth-tab").forEach((tab) => {
    tab.addEventListener("click", () => {
      activeAuth = (tab as HTMLElement).dataset.tab as "key" | "password";
      connectProfileId = null;
      formDirty = true;
      syncAuthUI();
    });
  });

  let selectedProfileId: string | null = null;
  // 连接来源的连接项 id（供会话恢复）：仅当表单未被用户改动、直接来自某连接项时有效。
  // 一旦手动编辑任一字段即清空 → 视为临时连接，不参与会话恢复。
  let connectProfileId: string | null = null;
  // 表单是否被用户改动过（相对 fillForm / resetForm 后的干净状态）
  let formDirty = false;
  form.addEventListener("input", () => {
    connectProfileId = null;
    formDirty = true;
  });
  form.addEventListener("change", () => {
    connectProfileId = null;
    formDirty = true;
  });

  const fillForm = (p: Profile) => {
    selectedProfileId = p.id;
    connectProfileId = p.id;
    formDirty = false;
    field("name").value = p.name;
    field("host").value = p.host;
    field("port").value = String(p.port);
    field("user").value = p.user;
    activeAuth = (p.auth as "key" | "password") || "key";
    field("keyPath").value = p.keyPath ?? "";
    field("keyData").value = p.keyData ?? "";
    field("password").value = p.password ?? "";
    field("passphrase").value = "";
    field("note").value = p.note ?? "";
    field("keepalive").value = p.keepalive != null ? String(p.keepalive) : "";
    field("timeout").value = p.timeout != null ? String(p.timeout) : "";
    syncAuthUI();
  };

  const resetForm = () => {
    selectedProfileId = null;
    connectProfileId = null;
    formDirty = false;
    form.reset();
    field("port").value = "22";
    activeAuth = "key";
    syncAuthUI();
    itemsEl.querySelectorAll(".profile-item").forEach((i) => i.classList.remove("selected"));
  };

  const itemsEl = overlay.querySelector(".profile-items") as HTMLElement;
  const renderProfiles = (profiles: Profile[]) => {
    itemsEl.textContent = "";
    // 最上方固定：本地终端（不建立 SSH 连接，直接运行本机 shell）
    if (onLocal) {
      const local = document.createElement("div");
      local.className = "profile-item local";
      local.innerHTML = `<b>本地终端</b><small>直接运行本机 shell（bash）</small><span class="badge">local</span>`;
      local.addEventListener("click", async () => {
        await onLocal();
        close();
      });
      itemsEl.appendChild(local);
    }
    if (profiles.length === 0) {
      itemsEl.insertAdjacentHTML(
        "beforeend",
        `<p class="hint">暂无 SSH 连接项，请在右侧手动填写。</p>`,
      );
    }
    for (const p of profiles) {
      const item = document.createElement("div");
      item.className = "profile-item";
      item.innerHTML = `<b></b><small></small><em class="note"></em><span class="badge"></span>`;
      item.querySelector("b")!.textContent = p.name;
      item.querySelector("small")!.textContent = `${p.user}@${p.host}:${p.port}`;
      const noteEl = item.querySelector(".note") as HTMLElement;
      if (p.note) noteEl.textContent = p.note;
      else noteEl.remove();
      item.querySelector(".badge")!.textContent = p.source === "ssh_config" ? "ssh config" : "已保存";
      // 列表重渲染后恢复选中态：删除其他项后，当前编辑项仍应高亮
      if (p.id === selectedProfileId) item.classList.add("selected");
      item.addEventListener("click", () => {
        itemsEl.querySelectorAll(".profile-item").forEach((i) => i.classList.remove("selected"));
        item.classList.add("selected");
        fillForm(p);
      });
      item.addEventListener("dblclick", () => form.requestSubmit());
      // 右键菜单删除：删除属非常用操作，不做常驻按钮。
      // ssh_config 导入项是只读来源（列表每次重新合并），不可删除，故不提供菜单。
      if (p.source !== "ssh_config") {
        item.addEventListener("contextmenu", (e) => {
          e.preventDefault();
          showMenu(e.clientX, e.clientY, [
            { label: "删除连接项", danger: true, action: () => void deleteProfile(p) },
          ]);
        });
      }
      itemsEl.appendChild(item);
    }
  };

  const deleteProfile = async (p: Profile) => {
    const label = p.name || `${p.user}@${p.host}`;
    if (!(await confirmDialog("删除连接项", `确定删除「${label}」？该操作不可撤销。`))) return;
    try {
      await api.profileDelete(p.id);
    } catch (err) {
      toast(`删除连接项失败: ${err}`, true);
      return;
    }
    // 若删除的正是当前选中的连接项，同步清空右侧表单
    if (selectedProfileId === p.id) resetForm();
    toast("连接项已删除");
    void api.profilesList().then(renderProfiles);
  };
  void api.profilesList().then(renderProfiles).catch(() => renderProfiles([]));

  // 新建按钮：解除当前连接项绑定，回到自由编辑状态。
  // - 表单有未保存数据：保存则入库后清空开始新建；保留则数据不动仅解除绑定；取消则无操作。
  // - 表单干净（未修改）：直接清空为空白表单（数据无损失）。
  overlay.querySelector(".new-conn-btn")!.addEventListener("click", async () => {
    if (formDirty && field("host").value.trim() && field("user").value.trim()) {
      const choice = await saveConfirmDialog();
      if (choice === "cancel") return;
      if (choice === "save") {
        const ok = await saveProfile();
        if (!ok) return; // 保存失败：保留用户输入，不重置
        resetForm(); // 已入库，清空开始新建
        return;
      }
      // 保留：不清空数据，仅解除与连接项的绑定（连接不再参与会话恢复）
      selectedProfileId = null;
      connectProfileId = null;
      itemsEl.querySelectorAll(".profile-item").forEach((i) => i.classList.remove("selected"));
      return;
    }
    resetForm();
  });

  // 预填（liossh 无密码时复用）：填好字段并聚焦密码/口令框，让用户直接输入后回车连接。
  if (prefill?.kind === "profile") {
    fillForm(prefill.profile);
    // 若 profile 未存密码且主方式是密码 → 聚焦密码；否则若密钥 tab → 聚焦口令
    requestAnimationFrame(() => {
      if (prefill.profile.auth === "password" && !prefill.profile.password) {
        field("password").focus();
      } else if (prefill.profile.auth === "key" && !(prefill.profile.keyData || prefill.profile.keyPath)) {
        field("keyData").focus();
      }
    });
  } else if (prefill?.kind === "adhoc") {
    field("name").value = prefill.host;
    field("host").value = prefill.host;
    if (prefill.user) field("user").value = prefill.user;
    if (prefill.port) field("port").value = String(prefill.port);
    activeAuth = "password";
    syncAuthUI();
    connectProfileId = null;
    formDirty = true;
    requestAnimationFrame(() => field("password").focus());
  }

  // 从文件导入：读取私钥内容填入文本框（随后随连接项自存，不再依赖该文件路径）
  overlay.querySelector(".browse-key")!.addEventListener("click", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ multiple: false, title: "选择私钥文件" });
    if (typeof picked !== "string") return;
    try {
      const content = await api.readKeyFile(picked);
      field("keyData").value = content;
      field("keyPath").value = ""; // 已内联内容，清除路径依赖
      // 程序化赋值不触发 input 事件，需手动视作"表单已改动"：置空来源连接项，
      // 否则会话恢复会误用连接项里原来的密钥而非刚导入的这把。
      connectProfileId = null;
      toast("已导入私钥内容");
    } catch (err) {
      toast(`读取私钥失败: ${err}`, true);
    }
  });

  const numOrUndef = (n: string): number | undefined => {
    const v = parseInt(field(n).value, 10);
    return Number.isFinite(v) && v > 0 ? v : undefined;
  };

  const paramsFromForm = (): ConnParams | null => {
    const name = field("name").value.trim() || field("host").value.trim();
    const host = field("host").value.trim();
    const user = field("user").value.trim();
    if (!host || !user) return null;
    return {
      name,
      host,
      port: parseInt(field("port").value, 10) || 22,
      user,
      auth: activeAuth,
      keyPath: field("keyPath").value.trim() || undefined,
      keyData: field("keyData").value.trim() || undefined,
      passphrase: field("passphrase").value || undefined,
      password: field("password").value || undefined,
      keepalive: numOrUndef("keepalive"),
      timeout: numOrUndef("timeout"),
    };
  };

  // 保存当前表单为连接项；成功返回 true。供「保存连接项」按钮与「新建」按钮共用。
  const saveProfile = async (): Promise<boolean> => {
    const p = paramsFromForm();
    if (!p) {
      toast("请先填写主机与用户名", true);
      return false;
    }
    const profile: Profile = {
      id: selectedProfileId?.startsWith("sshcfg:") || !selectedProfileId
        ? crypto.randomUUID()
        : selectedProfileId,
      name: p.name,
      host: p.host,
      port: p.port,
      user: p.user,
      auth: p.auth,
      keyPath: p.keyPath ?? null,
      keyData: p.keyData ?? null,
      password: p.password ?? null,
      source: "manual",
      note: field("note").value.trim() || null,
      keepalive: p.keepalive ?? null,
      timeout: p.timeout ?? null,
    };
    try {
      await api.profileSave(profile);
    } catch (err) {
      toast(`保存连接项失败: ${err}`, true);
      return false;
    }
    // 保存后表单即代表该连接项，随后「连接」可参与会话恢复
    selectedProfileId = profile.id;
    connectProfileId = profile.id;
    formDirty = false;
    toast("连接项已保存");
    void api.profilesList().then(renderProfiles);
    return true;
  };
  overlay.querySelector(".save-profile")!.addEventListener("click", () => void saveProfile());

  const close = () => overlay.remove();
  overlay.querySelector('[data-act="cancel"]')!.addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });

  form.addEventListener("submit", async (e) => {
    e.preventDefault();
    const p = paramsFromForm();
    if (!p) return;
    if (!p.keyData && !p.keyPath && !p.password) {
      toast("请填写密钥或密码（至少一项）", true);
      return;
    }
    const submitBtn = form.querySelector('[type="submit"]') as HTMLButtonElement;
    submitBtn.disabled = true;
    submitBtn.textContent = "连接中…";
    try {
      await onConnect(p, connectProfileId ?? undefined);
      close();
    } catch (err) {
      toast(String(err), true);
      submitBtn.disabled = false;
      submitBtn.textContent = "连接";
    }
  });
}

// ---------- 设置对话框 ----------

/** 自定义主题中可编辑的颜色键（与 xterm ITheme 对齐） */
const THEME_COLOR_KEYS = [
  "foreground", "background", "cursor",
  "black", "red", "green", "yellow", "blue", "magenta", "cyan", "white",
  "brightBlack", "brightRed", "brightGreen", "brightYellow",
  "brightBlue", "brightMagenta", "brightCyan", "brightWhite",
];

/** 把秒数翻译成人类可读（7200 → "2 小时"，5400 → "1 小时 30 分"）。
 *  输入框只收秒数，但这个提示能避免用户对 7200 这类大值失去时间感。 */
function fmtInterval(sec: number): string {
  const s = Math.max(0, Math.round(sec));
  if (s < 60) return `约 ${s} 秒`;
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const rest = s % 60;
  const parts: string[] = [];
  if (h) parts.push(`${h} 小时`);
  if (m) parts.push(`${m} 分`);
  if (rest) parts.push(`${rest} 秒`);
  return `约 ${parts.join(" ")}`;
}

export function showSettingsDialog() {
  const overlay = document.createElement("div");
  // peek：设置弹窗遮罩更淡，方便实时预览主题/透明度/模糊改动
  overlay.className = "modal-overlay peek";
  // 先展示轻量骨架（标题 + loading），让用户立即看到点击反馈，
  // 再用 rAF 延后填充完整内容（7 个 section + 33 张主题卡片 + 快捷键列表），
  // 避免大 innerHTML 解析 + backdrop-filter 合成阻塞主线程导致点击无响应感。
  overlay.innerHTML = `
    <div class="modal settings">
      <h3>设置</h3>
      <div class="settings-loading" style="padding:40px;text-align:center;opacity:0.6">加载中…</div>
    </div>`;
  document.body.appendChild(overlay);

  const fillContent = () => {
    const s = getSettings();
    const slot = getInstanceSlot();
    const slotText = slot === null ? "?" : String(slot);
    const modal = overlay.querySelector(".modal")!;
    modal.innerHTML = `
      <h3>设置 <span class="settings-instance-tag" title="当前实例槽位号；侧面板配置按它分片（sidepanel-${slotText}.json），各实例独立">实例 #${slotText}</span></h3>
      <div class="settings-layout">
        <nav class="settings-nav" role="tablist" aria-label="设置分组">
          <button type="button" class="settings-nav-item active" data-pane="basic" role="tab">基本设置</button>
          <button type="button" class="settings-nav-item" data-pane="terminal" role="tab">终端窗口</button>
          <button type="button" class="settings-nav-item" data-pane="behavior" role="tab">行为使用</button>
          <button type="button" class="settings-nav-item" data-pane="keys" role="tab">快捷键</button>
        </nav>
        <div class="settings-body">
        <section data-pane="basic">
          <h4>字体</h4>
          <p class="section-desc">字重并入字体名（如 JetBrains Mono NL Light）。列表顶部为推荐字体，分隔线下为本机已装字体；等宽与 CJK 可各自选择。</p>
          <div class="row">
            <label class="grow">主字体（英文 / 代码）<span class="cs-mount" data-cs="fontFamily"></span></label>
            <label class="grow">CJK 字体（中日韩）<span class="cs-mount" data-cs="cjkFontFamily"></span></label>
          </div>
          <div class="row">
            <label class="narrow">字号 <input name="fontSize" type="number" min="8" max="32"></label>
            <button type="button" class="btn font-reload" title="重新扫描本机已安装字体（新装了字体后点这里）">重新加载字体</button>
          </div>
          <div class="row">
            <label class="grow">标签页字体（空=同主字体）<input name="tabFontFamily" spellcheck="false" placeholder="同主字体"></label>
            <label class="narrow">标签字号 <input name="tabFontSize" type="number" min="0" max="24" placeholder="12"></label>
          </div>
        </section>
        <section data-pane="basic">
          <h4>主题</h4>
          <p class="section-desc">内置 25 套暗色、18 套亮色/中性（含 Sweet 糖果系列，按名称排序），可基于任一主题派生自定义配色。点击色板即可切换。</p>
          <div class="theme-picker-head">
            <span>配色主题</span>
            <button type="button" class="btn new-theme">基于当前新建</button>
          </div>
          <div class="theme-groups"></div>
          <div class="row" style="margin-top:10px">
            <label class="check grow"><input name="titlebarFollow" type="checkbox"> 标题栏颜色跟随主题</label>
            <label class="narrow">自定义 <input name="titlebarColor" type="color"></label>
          </div>
          <div class="theme-editor" style="display:none"></div>
        </section>
        <section data-pane="basic">
          <h4>侧面板（本实例）</h4>
          <p class="section-desc">以下设置只属于当前实例（每个实例各存一份 sidepanel-&lt;slot&gt;.json，与标签页会话同语义，互不影响）。侧栏只有一个槽位：可显示在终端左侧或右侧，宽度 10%–35%（也可拖拽分割条调整）。</p>
          <label class="check"><input name="sidePanelEnabled" type="checkbox"> 显示侧面板</label>
          <div class="settings-field">
            <span>显示位置</span>
            <div class="side-pos-picker"></div>
          </div>
          <label>宽度 <span class="side-width-val"></span>
            <input name="sidePanelWidth" type="range" min="0.10" max="0.35" step="0.01"></label>
          <label>不透明度 <span class="side-opacity-val"></span>
            <input name="sidePanelOpacity" type="range" min="0" max="1" step="0.01"></label>
          <label>组件标题字号 <span class="side-widget-title-size-val"></span>
            <input name="sidePanelWidgetTitleSize" type="range" min="10" max="20" step="1"></label>
          <div class="cursor-field-row">
            <span class="cursor-sub-label">抽屉标题颜色</span>
            <input name="sidePanelWidgetTitleColor" type="color" class="color-input">
            <button type="button" class="btn cursor-reset side-widget-title-color-reset" title="重置为跟随主题">重置</button>
          </div>
          <p class="section-desc">背景与配色跟随终端主题（统一设置，不再单独区分）。不透明度 0 = 侧栏不铺自己的底色、与终端完全一致；调高会在侧栏上再叠一层主题底色，使侧栏比终端更实。组件组合在侧栏底部的锁按钮解锁后编辑，随本实例配置一起保存。</p>
        </section>
        <section data-pane="terminal">
          <h4>窗口</h4>
          <p class="section-desc">终端背景只有底色不透明度与磨砂颗粒（其背后是窗口外桌面，无法被采样）；面板、菜单、弹窗等覆盖层的材质在下方单独选择。</p>
          <label>背景不透明度 <span class="opacity-val"></span>
            <input name="opacity" type="range" min="0.3" max="1" step="0.01"></label>
          <label class="check"><input name="frosted" type="checkbox"> 磨砂质感（终端背景的同色系细颗粒）</label>
          <label>磨砂程度 <span class="frost-val"></span>
            <input name="frostStrength" type="range" min="0" max="100" step="1"></label>
          <div class="settings-field">
            <span>覆盖层材质（面板 / 菜单 / 弹窗 / 弹出层）</span>
            <div class="mat-picker"></div>
            <p class="section-desc">终端主体的背后是窗口外桌面，无法采样，故只由上面的不透明度与磨砂决定；覆盖层背后是终端内容，可以做真实模糊。</p>
          </div>
          <label>面板不透明度 <span class="overlay-alpha-val"></span>
            <input name="overlayAlpha" type="range" min="0" max="1" step="0.01"></label>
          <label class="overlay-blur-field">模糊程度 <span class="blur-val"></span>
            <input name="overlayBlur" type="range" min="0" max="60" step="1"></label>
          <p class="section-desc overlay-mat-desc">面板不透明度作用于下方三档材质，与「背景不透明度」互不影响：
            0 = 底色全透明（只剩模糊），100% = 接近实色。模糊程度在毛玻璃与液态玻璃下都生效。</p>
          <label>还原尺寸 <span class="restore-size-val"></span>
            <input name="restoreSize" type="range" min="50" max="90" step="1"></label>
          <label>图片预览上限 <span class="max-image-mb-val"></span>
            <input name="maxImageMb" type="range" min="32" max="512" step="1"></label>
          <div class="settings-field">
            <span>壁纸来源</span>
            <div class="wp-source-picker"></div>
            <p class="section-desc wp-source-desc"></p>
          </div>
          <div class="settings-field wp-dirs-field">
            <span>壁纸目录（最多 5 个）</span>
            <div class="wp-dirs"></div>
            <button type="button" class="wp-add">+ 添加目录</button>
            <p class="section-desc">每个目录：本层有图片就只用本层，一张都没有才扫一层子目录。
              全部目录汇总最多 300 张，按目录数均分配额。</p>
          </div>
          <div class="settings-field wp-combo-field">
            <span>组合内容</span>
            <div class="wp-combo-box"></div>
            <p class="section-desc">勾选的档位与上方目录一起轮播；全部不勾且无目录时退回纯色底。</p>
          </div>
          <div class="settings-field wp-html-field">
            <span>选择页面</span>
            <div class="wp-html-picker"></div>
            <p class="section-desc">HTML 背景不参与轮播，选定一个长期显示。</p>
          </div>
          <div class="settings-field">
            <span>轮播间隔（秒，最长 7200 = 2 小时）</span>
            <div class="wp-interval-row">
              <input name="wallpaperInterval" type="number" min="5" max="7200" step="1"
                     class="wp-interval-input">
              <span class="wp-interval-hint"></span>
            </div>
          </div>
          <label>壁纸压暗 <span class="wp-dim-val"></span>
            <input name="wallpaperDim" type="range" min="0" max="1" step="0.05"></label>
          <label>顶栏不透明度 <span class="wp-titlebar-val"></span>
            <input name="titlebarAlpha" type="range" min="0" max="1" step="0.01"></label>
          <label>终端玻璃不透明度 <span class="wp-glass-alpha-val"></span>
            <input name="glassAlpha" type="range" min="0" max="1" step="0.01"></label>
          <label>终端玻璃模糊 <span class="wp-glass-blur-val"></span>
            <input name="glassBlur" type="range" min="0" max="120" step="1"></label>
          <p class="section-desc">终端玻璃的不透明度与模糊是独立设置：不影响面板/菜单/弹窗。
            不透明度 0 = 彻底透明（只保留模糊）；模糊 0 = 不模糊（只有半透明底色）。</p>
          <div class="settings-field">
            <span>界面圆角</span>
            <div class="radius-picker"></div>
          </div>
          <div class="settings-field">
            <div class="cursor-field-header">
              <span>光标样式</span>
              <button type="button" class="btn cursor-reset" title="重置为跟随主题">重置</button>
            </div>
            <div class="cursor-field-row">
              <span class="cursor-sub-label">形状</span>
              <div class="cursor-picker"></div>
              <span class="cursor-sub-label">颜色</span>
              <input name="cursorColor" type="color" class="color-input">
            </div>
          </div>
        </section>
        <section data-pane="terminal">
          <h4>标签页</h4>
          <label class="check"><input name="tabBarFill" type="checkbox"> 标签页平分横向宽度</label>
          <p class="section-desc">仅一个标签页时不显示标签栏；新建标签页用工具栏“+”或 Ctrl+Shift+T。</p>
          <div class="settings-field">
            <span>分屏分割线</span>
            <div class="divider-picker"></div>
            <p class="section-desc">绝对透明时分割线不可见，但仍可拖拽：鼠标移到分屏交界处会变成拖拽光标。</p>
          </div>
        </section>
        <section data-pane="behavior">
          <h4>行为</h4>
          <label>点击“+”新建标签页时 <span class="cs-mount" data-cs="newTabMode"></span></label>
          <label class="check"><input name="autoReconnect" type="checkbox"> 连接断开后自动重连</label>
          <label class="check"><input name="showScrollbar" type="checkbox"> 显示终端滚动条</label>
          <label class="check"><input name="showSysStats" type="checkbox"> 顶栏显示 CPU 与内存占用</label>
          <p class="section-desc">在顶栏右侧显示「CPU 6.2% · MEM 10.4/30.6G」。内存为实际占用（不含可回收缓存，同 htop）；用量超过 60% 转橙、超过 80% 转红，只染 CPU 与已用内存两个数字。窗口过窄时自动隐藏。</p>
          <label>终端回滚行数 <input name="scrollback" type="number" min="5000" max="100000" step="100" style="width:120px;margin-left:8px"></label>
          <p class="section-desc">终端最多可回看的历史行数（5000–100000，默认 12345）；调小会裁剪已有历史。</p>
          <label class="check"><input name="webgl" type="checkbox"> WebGL 硬件加速渲染（默认关闭；开启可提升渲染性能，但软渲染/驱动异常时可能乱码，按 Ctrl+Shift+R 重建）</label>
          <label class="check"><input name="mcrEnabled" type="checkbox"> 最小对比度提亮（MCR）<input name="mcrMax" type="number" min="1.1" max="2" step="0.01" placeholder="1.6" style="width:120px;margin-left:8px"></label>
          <p class="section-desc">按透明度自适应提亮前景色对比度，值越高文字越清晰但颜色偏移也越大（1.1–2.0）。</p>
          <label class="check"><input name="confirmOverwrite" type="checkbox"> 上传遇同名文件时提示确认（默认直接覆盖）</label>
          <label class="check"><input name="restoreSession" type="checkbox"> 记住最后的会话（下次启动自动重开并连接）</label>
          <label class="check"><input name="trackRemoteCwd" type="checkbox"> 追踪远程工作目录（连接时注入隐形标记，经 /proc 读实时目录）</label>
          <label>本地终端 Shell
            <div class="row">
              <input name="shell" class="grow" spellcheck="false" placeholder="默认（自动推断）">
              <button type="button" class="btn browse-shell">浏览</button>
            </div>
          </label>
          <p class="section-desc">空或"默认"按平台自动选择（Linux/macOS 用 $SHELL，Windows 用 PowerShell）；可填命令名（如 zsh）或绝对路径。启动失败时自动回退到默认。</p>
        </section>
        <section data-pane="behavior">
          <h4>下载</h4>
          <label>默认下载目录（空 = 系统 Downloads）
            <div class="row">
              <input name="downloadDir" class="grow" spellcheck="false" placeholder="留空自动">
              <button type="button" class="btn browse-dl">浏览</button>
            </div>
          </label>
          <label class="check"><input name="askDownloadLocation" type="checkbox"> 每次下载都询问保存位置</label>
          <p class="section-desc">右键或 Ctrl+单击终端里的文件即可下载；Ctrl+拖到右侧文件管理器则下载到对应目录。</p>
        </section>
        <section data-pane="keys">
          <h4>快捷键</h4>
          <p class="section-desc">点击右侧组合键即可修改；按下新组合键生效，Esc 取消。终端聚焦时快捷键优先于 shell。</p>
          <div class="settings-field">
            <span>标签页快速定位（数字键 1–9，0 表示第 10 个）</span>
            <div class="quick-switch-picker"></div>
            <p class="section-desc">按住所选修饰键再按数字键，直接切到第 N 个标签页；超出当前标签数不切换也不提示。仅在 LiquidIO 窗口聚焦时生效，不注册系统全局热键。不提供单独 Alt（Alt+数字在桌面与终端中占用较多）。</p>
          </div>
          <div class="keybind-list"></div>
          <div class="modal-actions" style="margin-top:8px">
            <button type="button" class="btn kb-reset">恢复默认快捷键</button>
          </div>
        </section>
        </div>
      </div>
      <div class="modal-actions">
        <button type="button" class="btn" data-act="close">关闭</button>
      </div>
    </div>`;

  const q = <T extends HTMLElement>(sel: string) => overlay.querySelector(sel) as T;
  const input = (n: string) => overlay.querySelector(`[name="${n}"]`) as HTMLInputElement;

  // ---------- 左侧菜单（分组切换）----------
  // 只切换 section 的可见性，**不重建 DOM**：设置项的事件绑定、
  // 主题卡片、快捷键列表都在 fillContent 里一次性建好，
  // 重建会让「正在改的输入框」丢焦点、也会让实时预览闪一下。
  const navItems = Array.from(overlay.querySelectorAll<HTMLElement>(".settings-nav-item"));
  const paneSections = Array.from(overlay.querySelectorAll<HTMLElement>(".settings-body section"));

  const showPane = (pane: string) => {
    for (const btn of navItems) {
      const on = btn.dataset.pane === pane;
      btn.classList.toggle("active", on);
      btn.setAttribute("aria-selected", on ? "true" : "false");
    }
    for (const sec of paneSections) {
      sec.classList.toggle("visible", sec.dataset.pane === pane);
    }
    // 切换分组后回到该组的顶部，否则会停在上一个分组滚到的位置
    const body = overlay.querySelector(".settings-body");
    if (body) body.scrollTop = 0;
  };

  for (const btn of navItems) {
    btn.addEventListener("click", () => showPane(btn.dataset.pane ?? "basic"));
  }
  // 默认落在「基本设置」
  showPane("basic");

  input("fontSize").value = String(s.fontSize);
  input("opacity").value = String(s.opacity);
  q<HTMLElement>(".opacity-val").textContent = `${Math.round(s.opacity * 100)}%`;
  input("frosted").checked = s.frosted;
  input("frostStrength").value = String(s.frostStrength);
  q<HTMLElement>(".frost-val").textContent = `${s.frostStrength}%`;
  input("overlayBlur").value = String(s.overlayBlur);
  q<HTMLElement>(".blur-val").textContent = `${Math.round(s.overlayBlur)}px`;
  input("overlayAlpha").value = String(s.overlayAlpha ?? 0.35);
  q<HTMLElement>(".overlay-alpha-val").textContent =
    `${Math.round((s.overlayAlpha ?? 0.35) * 100)}%`;
  input("restoreSize").value = String(s.restoreSize);
  q<HTMLElement>(".restore-size-val").textContent = `${s.restoreSize}%`;
  input("maxImageMb").value = String(s.maxImageMb ?? 128);
  q<HTMLElement>(".max-image-mb-val").textContent = `${s.maxImageMb ?? 128} MB`;

  // ---------- 壁纸 ----------
  // 来源：四选一互斥。组合模式才显示「内置图片」复选框与目录列表。
  // 目录列表最多 5 行，每行「路径 + 选择… + 移除」；
  // 始终至少渲染 1 行（空行 = 该档没有目录），否则用户清空后没有入口再填。
  const WP_MAX_DIRS = 5;
  // 白名单必须含 "off"：这里原先是四档显式列举，漏掉新档位会让用户选了
  // 「关闭」后重开设置面板又显示成「内置图片」，看着像设置没保存。
  let wpSource: WallpaperSource =
    s.wallpaperSource === "off" ||
    s.wallpaperSource === "builtinHtml" ||
    s.wallpaperSource === "builtinImage" || s.wallpaperSource === "directory" ||
    s.wallpaperSource === "combo" ? s.wallpaperSource : "builtinImage";
  let wpComboImage = s.wallpaperComboImage ?? true;
  const wpDirsBox = q<HTMLElement>(".wp-dirs");
  const wpAddBtn = q<HTMLButtonElement>(".wp-add");
  // 目录行内容变化时，组合区的「所选目录（N 个）」要跟着变。
  // 前置声明：makeWpRow 在下方立即引用它，晚于用例会踩 TDZ。
  let refreshComboDirCount = () => {};
  /** 读当前 UI 上的目录（去空白/空串/重复，截到 5 个）——commit 与渲染共用同一判据 */
  const readWpDirs = (): string[] => {
    const out: string[] = [];
    wpDirsBox.querySelectorAll<HTMLInputElement>(".wp-dir-input").forEach((el) => {
      const v = el.value.trim();
      if (v && !out.includes(v)) out.push(v);
    });
    return out.slice(0, WP_MAX_DIRS);
  };
  const syncWpAddBtn = () => {
    const rows = wpDirsBox.querySelectorAll(".wallpaper-row").length;
    wpAddBtn.disabled = rows >= WP_MAX_DIRS;
    wpAddBtn.textContent = rows >= WP_MAX_DIRS ? `已达上限 ${WP_MAX_DIRS} 个` : "+ 添加目录";
  };
  const makeWpRow = (value: string): HTMLElement => {
    const row = document.createElement("div");
    row.className = "wallpaper-row";
    const inp = document.createElement("input");
    inp.type = "text";
    inp.className = "wp-dir-input";
    inp.spellcheck = false;
    inp.placeholder = wpSource === "combo" ? "留空则只用内置档" : "留空则关闭壁纸，使用纯色背景";
    inp.value = value;
    // 输入即提交（走 debounce，与其它设置项一致）
    inp.addEventListener("input", () => {
      refreshComboDirCount();
      debouncedCommit();
    });
    const pick = document.createElement("button");
    pick.type = "button";
    pick.className = "wp-pick";
    pick.textContent = "选择…";
    pick.addEventListener("click", async () => {
      try {
        const { open } = await import("@tauri-apps/plugin-dialog");
        const picked = await open({ directory: true, multiple: false, title: "选择壁纸目录" });
        if (typeof picked === "string" && picked) {
          inp.value = picked;
          commit();
        }
      } catch {
        // 用户取消或对话框不可用：什么都不做
      }
    });
    const del = document.createElement("button");
    del.type = "button";
    del.className = "wp-del";
    del.textContent = "移除";
    del.addEventListener("click", () => {
      row.remove();
      // 删到 0 行时补一个空行，保证仍有入口
      if (wpDirsBox.querySelectorAll(".wallpaper-row").length === 0) {
        wpDirsBox.append(makeWpRow(""));
      }
      syncWpAddBtn();
      refreshComboDirCount();
      commit();
    });
    row.append(inp, pick, del);
    return row;
  };
  const renderWpDirs = (dirs: string[]) => {
    wpDirsBox.textContent = "";
    const list = dirs.length > 0 ? dirs.slice(0, WP_MAX_DIRS) : [""];
    for (const d of list) wpDirsBox.append(makeWpRow(d));
    syncWpAddBtn();
  };
  renderWpDirs(s.wallpaperDirs ?? []);

  // ---- 来源选择器 ----
  const wpSourcePicker = q<HTMLElement>(".wp-source-picker");
  const wpSourceDesc = q<HTMLElement>(".wp-source-desc");
  const wpDirsField = q<HTMLElement>(".wp-dirs-field");
  const wpComboField = q<HTMLElement>(".wp-combo-field");
  const wpComboBox = q<HTMLElement>(".wp-combo-box");
  const wpHtmlField = q<HTMLElement>(".wp-html-field");
  const wpHtmlPicker = q<HTMLElement>(".wp-html-picker");
  // 选中的 HTML 文件名（存文件名而非全路径，换配置域仍有效）
  let wpHtml = s.wallpaperHtml ?? "";
  // HTML 页面清单：**只取一次**，随弹窗生命周期固定。
  // 取数据（异步）与渲染（同步）分开，渲染就成了纯函数 —— 幂等、无竞态，
  // 不需要序号守卫那类补丁。清单变化只可能来自用户改目录，而那要重开面板。
  let wpHtmlFiles: string[] = [];

  /**
   * 渲染 HTML 页面选择器：**同步纯函数**，输入 (清单, 选中项) → DOM。
   *
   * 配置变量 wpHtml 与显示高亮分离：
   *   · 高亮回退到首个只影响观感；
   *   · wpHtml 只由用户点击改写。
   * 否则 commit 的全量提交会把「用户从未选过的文件名」写进配置，
   * 使 applyWallpaper 签名变化 → teardown → iframe 摘 src → 背景消失。
   */
  const renderWpHtml = () => {
    wpHtmlPicker.textContent = "";
    if (wpHtmlFiles.length === 0) {
      const p = document.createElement("p");
      p.className = "section-desc";
      p.textContent = "内置 HTML 目录为空。";
      wpHtmlPicker.appendChild(p);
      return;
    }
    const names = wpHtmlFiles;
    const shown = wpHtml && names.includes(wpHtml) ? wpHtml : names[0];
    for (const name of names) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (name === shown ? " selected" : "");
      b.title = name;
      b.textContent = name.replace(/\.html$/i, "");
      b.addEventListener("click", () => {
        wpHtml = name; // 只有用户点击才写配置
        renderWpHtml();
        commit();
      });
      wpHtmlPicker.appendChild(b);
    }
  };

  const WP_SOURCES: Array<{ v: WallpaperSource; label: string; hint: string }> = [
    {
      v: "off",
      label: "关闭",
      hint: "不显示壁纸，回到纯色背景 —— 背景不透明度与磨砂质感重新生效，且不再有任何壁纸开销",
    },
    { v: "builtinImage", label: "内置图片", hint: "只用应用自带的位图壁纸" },
    { v: "directory", label: "选择目录", hint: "只用你指定的目录里的图片" },
    { v: "combo", label: "组合", hint: "内置图片与目录任意搭配，一起轮播" },
    { v: "builtinHtml", label: "内置 HTML", hint: "应用自带的动态网页背景（WebGL / 着色器，取首个页面，不轮播）" },
  ];

  // 内置素材读数：张数为 0 时给出明确提示，否则用户只会看到「壁纸没了」
  let builtinHint = "";
  let wpDialogClosed = false;
  void api
    .wallpaperBuiltinInfo()
    .then((info) => {
      // 异步回来时弹窗可能已关：此时 DOM 已脱离文档，再改它没有意义
      if (wpDialogClosed) return;
      builtinHint =
        info.imageCount === 0
          ? `（内置图片目录为空，请把素材放进 ${info.imageDir}）`
          : `（内置图片 ${info.imageCount} 张）`;
      syncWpSourceUI();
    })
    .catch(() => {});

  const renderWpCombo = () => {
    wpComboBox.textContent = "";
    const opts: Array<{ label: string; checked: boolean; on: (v: boolean) => void; key: string }> = [
      { label: "内置图片", checked: wpComboImage, on: (v) => (wpComboImage = v), key: "image" },
    ];
    for (const { label, checked, on, key } of opts) {
      const row = document.createElement("label");
      row.className = "wp-combo-item";
      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = checked;
      cb.dataset.combo = key;
      cb.addEventListener("change", () => {
        on(cb.checked);
        commit();
      });
      row.append(cb, document.createTextNode(" " + label));
      wpComboBox.appendChild(row);
    }
    // 目录（组合模式下与内置档并列，是第三条来源）
    const dirRow = document.createElement("div");
    dirRow.className = "wp-combo-dirs";
    const dirLabel = document.createElement("div");
    dirLabel.className = "wp-combo-item wp-combo-dir-label";
    dirLabel.textContent = `所选目录（${readWpDirs().length} 个）`;
    dirRow.appendChild(dirLabel);
    wpComboBox.appendChild(dirRow);
  };

  const renderWpSources = () => {
    wpSourcePicker.textContent = "";
    for (const { v, label, hint } of WP_SOURCES) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (v === wpSource ? " selected" : "");
      b.title = hint;
      b.textContent = label;
      b.addEventListener("click", () => {
        wpSource = v;
        renderWpSources();
        syncWpSourceUI();
        commit();
      });
      wpSourcePicker.appendChild(b);
    }
  };

  /**
   * 按来源切换下方控件的显隐。规则（用户裁定）：
   *   内置图片 —— 不需要额外控件，只显示间隔
   *   选择目录            —— 显示目录列表
   *   组合                —— 显示内置两个复选框 + 目录列表
   * 轮播间隔在**任何**来源下都显示（它是共用项，不该随来源忽隐忽现）。
   */
  // 前置声明：syncWpSourceUI 在下方立即调用它，晚于用例会踩 TDZ
  // （与上面 refreshComboDirCount 同一手法）。
  let syncWpDisabled = () => {};

  const syncWpSourceUI = () => {
    const showDirs = wpSource === "directory" || wpSource === "combo";
    const showCombo = wpSource === "combo";
    wpDirsField.style.display = showDirs ? "" : "none";
    wpComboField.style.display = showCombo ? "" : "none";
    if (showCombo) renderWpCombo();
    const showHtml = wpSource === "builtinHtml";
    wpHtmlField.style.display = showHtml ? "" : "none";
    if (showHtml) renderWpHtml();
    const cur = WP_SOURCES.find((x) => x.v === wpSource);
    wpSourceDesc.textContent = (cur?.hint ?? "") + (builtinHint ? " " + builtinHint : "");
    syncWpDisabled();
  };

  /**
   * 关闭壁纸时，把只对壁纸有意义的滑杆**置灰**（保留数值可见，不可拖）。
   *
   * 为什么是置灰而不是隐藏：用户可能只是想暂时关掉壁纸看看经典纯色效果，
   * 隐藏会让他丢失已调好的值、也不知道回来该调哪一项；灰掉则既表达
   * 「当前不生效」，又保留了上下文。
   *
   * ⚠ 置灰范围严格限定在「壁纸专属」：
   *   · 轮播间隔 / 壁纸压暗 / 终端玻璃不透明度 / 终端玻璃模糊
   * **不**包括背景不透明度与磨砂质感 —— 那两项正是关闭壁纸后**重新生效**的
   * 主角（壁纸模式下它们被 #app[data-wallpaper] 的 transparent 覆盖），
   * 灰掉它们等于把用户要调的对象锁住，逻辑正好相反。
   * 顶栏不透明度也不置灰（2026-12-22 用户裁定）：它作用于 `#titlebar` 的底色
   * alpha，无壁纸时顶栏仍叠在终端底色之上，关掉壁纸后照样要能调 —— 只是此时
   * 透出来的是终端底色而非壁纸。
   */
  const syncWpDisabledImpl = () => {
    const off = wpSource === "off";
    const targets: Array<HTMLInputElement | null> = [
      input("wallpaperInterval"),
      input("wallpaperDim"),
      input("glassAlpha"),
      input("glassBlur"),
    ];
    for (const el of targets) {
      if (!el) continue;
      el.disabled = off;
      // 沿到 label：range/number 的禁用态只改控件本身，文字标签仍是正常色，
      // 看起来会像「能拖但拖不动」。整行一起淡化才读得出「当前不可用」。
      el.closest("label, .settings-field")?.classList.toggle("is-disabled", off);
    }
    // 目录与组合区在 off 档本就整体隐藏（见上），但仍显式禁用其输入，
    // 防止隐藏元素被键盘 Tab 聚焦后修改到已失效的配置。
    for (const box of [wpDirsBox, wpComboBox, wpHtmlPicker]) {
      box.querySelectorAll<HTMLInputElement>("input, button").forEach((el) => {
        el.disabled = off;
      });
    }
  };

  // 把实现挂到前置声明上，之后 syncWpSourceUI 才能调用到它
  syncWpDisabled = syncWpDisabledImpl;

  renderWpSources();
  syncWpSourceUI();

  // HTML 页面清单：面板初始化时取一次，同步进 wpHtmlFiles 后重渲染。
  // 取数据与渲染分离后，renderWpHtml 就是纯同步函数 —— 可以任意多次调用，
  // 结果恒等于当前状态，不存在重复插入。
  void api
    .wallpaperList("builtinHtml", true, [])
    .then((files) => {
      if (wpDialogClosed) return;
      // baseName 同时认 `/` 与 `\`：Windows 下后端给的是 `C:\...\tao-flow.html`，
      // 只按 `/` 切会把整条绝对路径塞进选择器，按钮上显示的就是 C 盘路径。
      wpHtmlFiles = files.map((f) => baseName(f));
      renderWpHtml();
    })
    .catch(() => {});

  // 目录行内容变化时，组合区的「所选目录（N 个）」要跟着变
  refreshComboDirCount = () => {
    if (wpSource !== "combo") return;
    const label = wpComboBox.querySelector(".wp-combo-dir-label");
    if (label) label.textContent = `所选目录（${readWpDirs().length} 个）`;
  };
  wpAddBtn.addEventListener("click", () => {
    if (wpDirsBox.querySelectorAll(".wallpaper-row").length >= WP_MAX_DIRS) return;
    wpDirsBox.append(makeWpRow(""));
    syncWpAddBtn();
  });
  input("wallpaperInterval").value = String(s.wallpaperInterval ?? 10);
  q<HTMLElement>(".wp-interval-hint").textContent = fmtInterval(s.wallpaperInterval ?? 10);
  input("wallpaperDim").value = String(s.wallpaperDim ?? 0.35);
  q<HTMLElement>(".wp-dim-val").textContent =
    `${Math.round((s.wallpaperDim ?? 0.35) * 100)}%`;
  input("titlebarAlpha").value = String(s.titlebarAlpha ?? 1.0);
  q<HTMLElement>(".wp-titlebar-val").textContent =
    `${Math.round((s.titlebarAlpha ?? 1.0) * 100)}%`;
  input("glassAlpha").value = String(s.glassAlpha ?? 0.5);
  q<HTMLElement>(".wp-glass-alpha-val").textContent =
    `${Math.round((s.glassAlpha ?? 0.5) * 100)}%`;
  input("glassBlur").value = String(s.glassBlur ?? 25);
  q<HTMLElement>(".wp-glass-blur-val").textContent = `${s.glassBlur ?? 25} px`;
  input("autoReconnect").checked = s.autoReconnect;
  input("showScrollbar").checked = s.showScrollbar;
  input("showSysStats").checked = s.showSysStats ?? true;
  input("scrollback").value = String(sanitizeScrollback(s.scrollback));
  input("webgl").checked = s.webgl;
  input("mcrEnabled").checked = s.mcrEnabled;
  input("mcrMax").value = String(s.mcrMax ?? 1.6);
  input("confirmOverwrite").checked = s.confirmOverwrite;
  input("restoreSession").checked = s.restoreSession;
  input("tabFontFamily").value = s.tabFontFamily;
  input("tabFontSize").value = s.tabFontSize ? String(s.tabFontSize) : "";
  input("tabBarFill").checked = s.tabBarFill;
  input("trackRemoteCwd").checked = s.trackRemoteCwd;

  // ---------- 侧面板（基本设置末尾；按实例 slot 分片：sidepanel-<slot>.json） ----------
  // 这一组不进 settings.json —— 每个实例各自一份，改这里只影响当前窗口。
  const sp = getSidePanelConfig();
  let sidePanelPosition: "left" | "right" = sp.position === "right" ? "right" : "left";
  const sidePosPicker = q<HTMLElement>(".side-pos-picker");
  // 抽屉标题颜色：null = 跟随主题；有值 = 自定义 #rrggbb。重置按钮清回跟随主题。
  const sideTitleColorInput = input("sidePanelWidgetTitleColor") as HTMLInputElement;
  const sideTitleColorReset = q<HTMLElement>(".side-widget-title-color-reset");
  let sideTitleColor: string | null =
    sp.widgetTitleColor && /^#[0-9a-fA-F]{6}$/.test(sp.widgetTitleColor) ? sp.widgetTitleColor : null;
  sideTitleColorInput.value = sideTitleColor ?? "#d8dee9"; // 无自定义时显示占位色（实际跟随主题）
  const commitSidePanel = () => {
    void patchSidePanelConfig({
      enabled: input("sidePanelEnabled").checked,
      position: sidePanelPosition,
      width: Math.max(0.10, Math.min(0.35, parseFloat(input("sidePanelWidth").value) || 0.20)),
      opacity: Math.max(0, Math.min(1, parseFloat(input("sidePanelOpacity").value) || 0)),
      widgetTitleSize: Math.max(10, Math.min(20, Math.round(parseFloat(input("sidePanelWidgetTitleSize").value) || 13))),
      // 空串 = 重置为跟随主题（后端 normalize：非法/空 → None）
      widgetTitleColor: sideTitleColor ?? "",
    });
  };
  let sideCommitTimer: number | undefined;
  const debouncedSideCommit = () => {
    window.clearTimeout(sideCommitTimer);
    sideCommitTimer = window.setTimeout(commitSidePanel, 90);
  };
  const renderSidePos = () => {
    sidePosPicker.textContent = "";
    const opts: Array<{ v: "left" | "right"; label: string }> = [
      { v: "left", label: "左侧" },
      { v: "right", label: "右侧" },
    ];
    for (const { v, label } of opts) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (v === sidePanelPosition ? " selected" : "");
      b.textContent = label;
      b.addEventListener("click", () => {
        sidePanelPosition = v;
        renderSidePos();
        commitSidePanel();
      });
      sidePosPicker.appendChild(b);
    }
  };
  renderSidePos();
  input("sidePanelEnabled").checked = sp.enabled ?? true;
  input("sidePanelWidth").value = String(sp.width ?? 0.20);
  q<HTMLElement>(".side-width-val").textContent =
    `${Math.round((sp.width ?? 0.20) * 100)}%`;
  input("sidePanelOpacity").value = String(sp.opacity ?? 0);
  q<HTMLElement>(".side-opacity-val").textContent =
    `${Math.round((sp.opacity ?? 0) * 100)}%`;
  input("sidePanelWidgetTitleSize").value = String(sp.widgetTitleSize ?? 13);
  q<HTMLElement>(".side-widget-title-size-val").textContent =
    `${sp.widgetTitleSize ?? 13}px`;
  input("sidePanelWidth").addEventListener("input", () => {
    q<HTMLElement>(".side-width-val").textContent =
      `${Math.round(parseFloat(input("sidePanelWidth").value) * 100)}%`;
    debouncedSideCommit();
  });
  input("sidePanelOpacity").addEventListener("input", () => {
    q<HTMLElement>(".side-opacity-val").textContent =
      `${Math.round(parseFloat(input("sidePanelOpacity").value) * 100)}%`;
    debouncedSideCommit();
  });
  input("sidePanelWidgetTitleSize").addEventListener("input", () => {
    q<HTMLElement>(".side-widget-title-size-val").textContent =
      `${input("sidePanelWidgetTitleSize").value}px`;
    debouncedSideCommit();
  });
  // 抽屉标题颜色：选色即时生效（input 事件去抖提交），重置按钮清回跟随主题
  sideTitleColorInput.addEventListener("input", () => {
    sideTitleColor = /^#[0-9a-fA-F]{6}$/.test(sideTitleColorInput.value) ? sideTitleColorInput.value : null;
    debouncedSideCommit();
  });
  sideTitleColorInput.addEventListener("change", commitSidePanel);
  sideTitleColorReset.addEventListener("click", () => {
    sideTitleColor = null;
    sideTitleColorInput.value = "#d8dee9";
    commitSidePanel();
  });
  // 这两个控件的 change 事件不广播到 settings 的 commit（它们不在 settings 里）
  input("sidePanelEnabled").addEventListener("change", commitSidePanel);
  input("sidePanelWidth").addEventListener("change", commitSidePanel);
  input("sidePanelOpacity").addEventListener("change", commitSidePanel);
  input("sidePanelWidgetTitleSize").addEventListener("change", commitSidePanel);

  input("shell").value = s.shell ?? "";
  input("downloadDir").value = s.downloadDir;
  input("askDownloadLocation").checked = s.askDownloadLocation;
  overlay.querySelector(".browse-dl")!.addEventListener("click", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ directory: true, title: "选择默认下载目录" });
    if (typeof picked === "string") {
      input("downloadDir").value = picked;
      commit();
    }
  });
  overlay.querySelector(".browse-shell")!.addEventListener("click", async () => {
    const { open } = await import("@tauri-apps/plugin-dialog");
    const picked = await open({ title: "选择终端 Shell 可执行文件" });
    if (typeof picked === "string") {
      input("shell").value = picked;
      commit();
    }
  });

  // 覆盖层材质选择器：三选一互斥（无 / 毛玻璃 / 液态玻璃），选中项显示模糊程度
  // 归一化用与渲染侧同一判据（themes.ts），否则会出现「按钮高亮某材质、
    // 实际渲染却是另一材质」的不一致。判据只有一处定义，此处只调用。
    let overlayMaterial = normalizeOverlayMaterial(s.overlayMaterial);
  const matPicker = q<HTMLElement>(".mat-picker");
  const MATS: Array<{ v: Settings["overlayMaterial"]; label: string; hint: string }> = [
    { v: "none", label: "无", hint: "覆盖层用接近不透明的主题底色，可读性最高" },
    { v: "blur", label: "毛玻璃", hint: "覆盖层背景做均匀模糊，可调模糊程度" },
    { v: "liquid", label: "液态玻璃", hint: "真模糊 + 饱和度增益，模糊程度可调（与毛玻璃共用同一滑杆）" },
  ];
  const renderMats = () => {
    matPicker.textContent = "";
    for (const { v, label, hint } of MATS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (v === overlayMaterial ? " selected" : "");
      b.title = hint;
      b.textContent = label;
      b.addEventListener("click", () => {
        overlayMaterial = v;
        renderMats();
        syncOverlayBlurVisibility();
        commit();
      });
      matPicker.appendChild(b);
    }
  };
  // 模糊程度对「无」以外的两档都有效：none 下隐藏（无材质不做模糊，避免
// 出现「调了没反应」的控件）；毛玻璃与液态玻璃都显示，两档共用同一个半径。
  const syncOverlayBlurVisibility = () => {
    q<HTMLElement>(".overlay-blur-field").style.display =
      overlayMaterial === "none" ? "none" : "";
    q<HTMLElement>(".overlay-mat-desc").textContent =
      overlayMaterial === "none"
        ? "面板不透明度作用于下方三档材质，与「背景不透明度」互不影响：0 = 底色全透明（无模糊垫底，面板内容会看不清），100% = 接近实色。「无」材质不做模糊，故不提供模糊程度。"
        : "面板不透明度作用于下方三档材质，与「背景不透明度」互不影响：0 = 底色全透明（只剩模糊），100% = 接近实色。模糊程度在毛玻璃与液态玻璃下都生效。";
  };
  renderMats();
  syncOverlayBlurVisibility();

  // 圆角级别选择器：小图标（方形 → 大圆角），不显示文字
  let cornerRadius = s.cornerRadius;
  const radiusPicker = q<HTMLElement>(".radius-picker");
  // 用宽于高的圆角矩形（而非正方形）呈现，rx 远小于半高，五级都清晰可辨、不会退化成圆
  const RADII: Array<{ v: Settings["cornerRadius"]; r: number }> = [
    { v: "square", r: 0 }, { v: "xs", r: 2 }, { v: "sm", r: 4 }, { v: "md", r: 6 }, { v: "lg", r: 8 },
  ];
  const renderRadius = () => {
    radiusPicker.textContent = "";
    for (const { v, r } of RADII) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "radius-opt" + (v === cornerRadius ? " selected" : "");
      b.title = v;
      b.innerHTML = `<svg viewBox="0 0 30 24" width="26" height="21"><rect x="3" y="4" width="24" height="16" rx="${r}" fill="none" stroke="currentColor" stroke-width="2.2"/></svg>`;
      b.addEventListener("click", () => {
        cornerRadius = v;
        renderRadius();
        commit();
      });
      radiusPicker.appendChild(b);
    }
  };
  renderRadius();

  // 分屏分割线样式（复用材质选择器的文字按钮组）
  let dividerStyle: Settings["dividerStyle"] =
    s.dividerStyle === "faint" || s.dividerStyle === "transparent" ? s.dividerStyle : "default";
  const dividerPicker = q<HTMLElement>(".divider-picker");
  const DIVIDERS: Array<{ v: Settings["dividerStyle"]; label: string; hint: string }> = [
    { v: "default", label: "默认", hint: "淡灰细线，悬停稍亮" },
    { v: "faint", label: "高透明", hint: "90% 透明度，隐约可见；悬停稍亮便于定位" },
    { v: "transparent", label: "绝对透明", hint: "完全不可见，仍可凭拖拽光标找到并拖动" },
  ];
  const renderDivider = () => {
    dividerPicker.textContent = "";
    for (const { v, label, hint } of DIVIDERS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (v === dividerStyle ? " selected" : "");
      b.title = hint;
      b.textContent = label;
      b.addEventListener("click", () => {
        dividerStyle = v;
        renderDivider();
        commit();
      });
      dividerPicker.appendChild(b);
    }
  };
  renderDivider();

  // 光标样式选择器（复用 radius-picker 的按钮组模式）
  const cursorPicker = q<HTMLElement>(".cursor-picker");
  let cursorStyle: "block" | "bar" = s.cursorStyle === "bar" ? "bar" : "block";
  const renderCursor = () => {
    cursorPicker.textContent = "";
    const opts: Array<{ v: "block" | "bar"; label: string; svg: string }> = [
      { v: "block", label: "方块", svg: '<rect x="8" y="4" width="14" height="16" fill="currentColor"/>' },
      { v: "bar", label: "竖线", svg: '<rect x="12" y="4" width="3" height="16" fill="currentColor"/>' },
    ];
    for (const { v, label, svg } of opts) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "radius-opt" + (v === cursorStyle ? " selected" : "");
      b.title = label;
      b.innerHTML = `<svg viewBox="0 0 30 24" width="26" height="21">${svg}</svg>`;
      b.addEventListener("click", () => {
        cursorStyle = v;
        renderCursor();
        commit();
      });
      cursorPicker.appendChild(b);
    }
  };
  renderCursor();

  // 光标颜色选择器
  const cursorColorInput = input("cursorColor") as HTMLInputElement;
  const cursorResetBtn = q<HTMLElement>(".cursor-reset");
  // null = 跟随主题；有值 = 自定义颜色
  let cursorColor: string | null = s.cursorColor ?? null;
  if (cursorColor && /^#[0-9a-fA-F]{6}$/.test(cursorColor)) {
    cursorColorInput.value = cursorColor;
  } else {
    cursorColorInput.value = "#88c0d0"; // 占位颜色，实际跟随主题
  }
  cursorColorInput.addEventListener("input", () => {
    const v = cursorColorInput.value.trim();
    cursorColor = /^#[0-9a-fA-F]{6}$/.test(v) ? v : null;
    debouncedCommit();
  });
  cursorResetBtn.addEventListener("click", () => {
    cursorColor = null;
    cursorColorInput.value = "#88c0d0";
    debouncedCommit();
  });
  const toOpts = (names: string[]) => names.map((n) => ({ value: n, label: n }));
  // 字体列表可能很长：限高 280px 可滚动，弹框紧凑、顶部内置默认字体始终可见
  const monoFontSel = customSelect(toOpts(MONO_FONTS), s.fontFamily, () => commit(), 280);
  const cjkFontSel = customSelect(toOpts(CJK_FONTS), s.cjkFontFamily, () => commit(), 280);
  q<HTMLElement>('.cs-mount[data-cs="fontFamily"]').appendChild(monoFontSel.el);
  q<HTMLElement>('.cs-mount[data-cs="cjkFontFamily"]').appendChild(cjkFontSel.el);
  // 异步注入系统字体：推荐组 + 分隔线 + 系统字体（去掉与推荐重复者）。
  // 抽成函数供「重新加载字体」复用：自动加载与手动重载必须走同一份实现，
  // 否则两条路径的下拉内容迟早漂移（一处加了去重、另一处没加）。
  const applySystemFonts = (sys: string[]) => {
    const build = (defaults: string[]): CSOption[] => {
      const extra = sys.filter((f) => !defaults.includes(f));
      return extra.length
        ? [...toOpts(defaults), { separator: true }, ...toOpts(extra)]
        : toOpts(defaults);
    };
    monoFontSel.setOptions(build(MONO_FONTS));
    cjkFontSel.setOptions(build(CJK_FONTS));
  };
  // 首次打开走缓存（后端 listFonts 有进程内缓存，枚举只发生一次）
  void api
    .listFonts()
    .then((sys) => {
      if (wpDialogClosed) return;
      applySystemFonts(sys);
    })
    .catch(() => {});
  // 「重新加载字体」：显式重建后端缓存后刷新两个下拉。
  // setOptions 只重算实例的选项表、不动已选中的 value（见 ui.ts 的 customSelect），
  // 因此刷新列表不会把用户当前选的字体冲掉。
  const fontReloadBtn = q<HTMLButtonElement>(".font-reload");
  fontReloadBtn.addEventListener("click", () => {
    fontReloadBtn.disabled = true;
    void api
      .reloadFonts()
      .then((sys) => {
        if (wpDialogClosed) return;
        applySystemFonts(sys);
        toast(sys.length ? `已重新加载 ${sys.length} 个字体族` : "未扫描到字体", sys.length === 0);
      })
      .catch((e) => {
        if (!wpDialogClosed) toast(`重新加载字体失败: ${e}`, true);
      })
      .finally(() => {
        fontReloadBtn.disabled = false;
      });
  });
  const newTabModeSel = customSelect(
    [
      { value: "local", label: "直接打开本地终端" },
      { value: "dialog", label: "弹出连接选择" },
    ],
    s.newTabMode,
    () => commit(),
  );
  q<HTMLElement>('.cs-mount[data-cs="newTabMode"]').appendChild(newTabModeSel.el);

  // ---------- 标签页快速定位：主修饰键三选一 ----------
  let quickSwitchModifier = normalizeQuickSwitchModifier(s.quickSwitchModifier);
  // 主修饰键选择器：分段按钮组（复用 .mat-opt 观感）
  const qsPicker = q<HTMLElement>(".quick-switch-picker");
  const renderQuickSwitch = () => {
    qsPicker.textContent = "";
    for (const opt of QUICK_SWITCH_MODIFIERS) {
      const b = document.createElement("button");
      b.type = "button";
      b.className = "mat-opt" + (opt.value === quickSwitchModifier ? " selected" : "");
      b.textContent = opt.label;
      b.addEventListener("click", () => {
        quickSwitchModifier = opt.value;
        renderQuickSwitch();
        commit();
      });
      qsPicker.appendChild(b);
    }
  };
  renderQuickSwitch();

  // ---------- 快捷键编辑 ----------
  let kbOverrides: Record<string, string> = { ...s.keybindings };
  const kbList = q<HTMLElement>(".keybind-list");
  // 当前正在捕获时的清理函数：关闭弹窗时必须调用，否则捕获监听器泄漏、吞掉全部键盘输入
  let cancelCapture: (() => void) | null = null;
  // 允许作为触发键的功能键（无修饰键时也可用，如 Shift+Tab、F5、方向键）
  const SPECIAL_KEYS = new Set([
    "Tab", "Escape", "Enter", "Space", "Backspace",
    "ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown",
    "Home", "End", "PageUp", "PageDown", "Insert", "Delete",
    "F1", "F2", "F3", "F4", "F5", "F6", "F7", "F8", "F9", "F10", "F11", "F12",
  ]);
  const renderKeybinds = () => {
    const eff = resolveBindings(kbOverrides);
    kbList.textContent = "";
    for (const { action, label } of ACTIONS) {
      const row = document.createElement("div");
      row.className = "keybind-row";
      const name = document.createElement("span");
      name.textContent = label;
      const keyBtn = document.createElement("button");
      keyBtn.type = "button";
      keyBtn.className = "btn kb-key";
      keyBtn.textContent = eff[action] ? comboToLabel(eff[action]) : "未绑定";
      keyBtn.addEventListener("click", () => captureKey(action, keyBtn));
      row.append(name, keyBtn);
      kbList.appendChild(row);
    }
  };
  const captureKey = (action: Action, btn: HTMLButtonElement) => {
    cancelCapture?.(); // 同一时刻只允许一个捕获
    btn.textContent = "按下组合键…";
    btn.classList.add("capturing");
    const onKey = (ev: KeyboardEvent) => {
      ev.preventDefault();
      ev.stopPropagation();
      // 纯修饰键不作为触发键，等待完整组合
      if (["Control", "Alt", "Shift", "Meta"].includes(ev.key)) return;
      if (ev.code === "Escape") {
        cleanup();
        renderKeybinds();
        return;
      }
      // 拒绝无修饰键的普通字符（否则会吞掉终端里正常打字）
      const hasMod = ev.ctrlKey || ev.altKey || ev.metaKey;
      if (!hasMod && !SPECIAL_KEYS.has(ev.code)) {
        toast("请使用带 Ctrl/Alt 修饰键，或功能键（Tab/方向键/F 键）的组合", true);
        cleanup();
        renderKeybinds();
        return;
      }
      // 数字键 + 主修饰键是「标签页快速定位」的保留键位；绑定到其它动作会被分发层抢先拦截，
      // 表现为「设了却永不触发」—— 在捕获阶段直接拒绝，避免静默失效。
      if (
        quickSwitchTarget(ev, "ctrl") !== null ||
        quickSwitchTarget(ev, "ctrlShift") !== null ||
        quickSwitchTarget(ev, "ctrlAlt") !== null
      ) {
        toast("数字键 1–9 / 0 已用于标签页快速定位，请换一个组合键", true);
        cleanup();
        renderKeybinds();
        return;
      }
      const combo = eventToCombo(ev);
      // 该组合若已被其它动作占用，先解绑对方（避免两动作同组合导致其一永久失效）
      const eff = resolveBindings(kbOverrides);
      for (const other of Object.keys(eff) as Action[]) {
        if (other !== action && eff[other] === combo) kbOverrides[other] = "";
      }
      // 与默认相同则移除覆盖，否则记录覆盖
      if (DEFAULT_KEYBINDINGS[action] === combo) delete kbOverrides[action];
      else kbOverrides[action] = combo;
      cleanup();
      void updateSettings({ keybindings: kbOverrides });
      renderKeybinds();
    };
    const cleanup = () => {
      window.removeEventListener("keydown", onKey, true);
      btn.classList.remove("capturing");
      cancelCapture = null;
    };
    cancelCapture = cleanup;
    window.addEventListener("keydown", onKey, true);
  };
  // 重内容延后一帧渲染，让弹窗外壳先瞬间出现（消除卡顿感）
  requestAnimationFrame(renderKeybinds);
  q<HTMLButtonElement>(".kb-reset").addEventListener("click", () => {
    kbOverrides = {};
    // 恢复默认快捷键同时把快速定位的修饰键归位（用户明确的选择：一并重置为 Ctrl）
    quickSwitchModifier = "ctrl";
    void updateSettings({ keybindings: {}, quickSwitchModifier });
    renderKeybinds();
    renderQuickSwitch();
  });

  // 当前选中主题 id（由色板卡片维护，切换主题仅 patch theme，不动透明度/模糊）
  let selectedThemeId = s.theme;

  const groupsEl = overlay.querySelector(".theme-groups") as HTMLElement;
  const renderThemeGroups = () => {
    groupsEl.textContent = "";
    const themes = allThemes(getSettings().customThemes);
    const groups: Array<[string, (t: ThemeDef) => boolean]> = [
      ["暗色", (t) => t.base === "dark" && BUILTIN_THEMES.includes(t)],
      ["亮色", (t) => t.base === "light" && BUILTIN_THEMES.includes(t)],
      ["自定义", (t) => !BUILTIN_THEMES.includes(t)],
    ];
    for (const [label, filter] of groups) {
      const matched = themes.filter(filter);
      if (matched.length === 0) continue;
      const groupLabel = document.createElement("div");
      groupLabel.className = "theme-group-label";
      groupLabel.textContent = label;
      groupsEl.appendChild(groupLabel);
      const grid = document.createElement("div");
      grid.className = "theme-grid";
      const custom = label === "自定义";
      // 按名称排序展示
      const sorted = [...matched].sort((a, b) => a.name.localeCompare(b.name, "zh"));
      for (const t of sorted) {
        const card = makeThemeCard(
          t,
          t.id === selectedThemeId,
          () => selectTheme(t.id),
          custom ? () => deleteTheme(t.id) : undefined,
          custom ? () => editTheme(t) : undefined,
        );
        card.dataset.themeId = t.id;
        grid.appendChild(card);
      }
      groupsEl.appendChild(grid);
    }
  };

  const selectTheme = (id: string) => {
    selectedThemeId = id;
    // 仅切主题，opacity/blur/其它设置保持不变
    void updateSettings({ theme: id });
    // 只切换选中态高亮，不重建整个卡片网格（避免每次点击闪烁/卡顿）
    groupsEl.querySelectorAll(".theme-card").forEach((c) => {
      c.classList.toggle("selected", (c as HTMLElement).dataset.themeId === id);
    });
    syncTitlebarUI();
  };

  const deleteTheme = (id: string) => {
    const custom = getSettings().customThemes.filter((t) => t.id !== id);
    // 若删的是当前主题，回落到其归一化的明暗默认主题（base 可能是某内置主题 id）
    let theme = getSettings().theme;
    if (theme === id) {
      const removed = getSettings().customThemes.find((t) => t.id === id);
      const baseBuiltin = BUILTIN_THEMES.find((t) => t.id === removed?.base);
      theme = baseBuiltin?.base === "light" ? "light" : "dark";
      selectedThemeId = theme;
    }
    void updateSettings({ customThemes: custom, theme });
    renderThemeGroups();
    syncTitlebarUI();
  };

  // 编辑已保存的自定义主题：用其副本打开逐色编辑器，保存后原地更新（id 不变）。
  // 不改变当前启用的主题——仅当被编辑的正是当前主题时，applySettings 会自动重应用新配色。
  const editTheme = (theme: ThemeDef) => {
    const editor = q<HTMLElement>(".theme-editor");
    const draft: ThemeDef = { ...theme, colors: { ...theme.colors } };
    renderThemeEditor(editor, draft, async () => {
      const custom = getSettings().customThemes.map((t) => (t.id === draft.id ? draft : t));
      await updateSettings({ customThemes: custom });
      renderThemeGroups();
      syncTitlebarUI();
      editor.style.display = "none";
      toast("主题已更新");
    });
    editor.style.display = "";
  };

  // 标题栏颜色：默认跟随主题，取消勾选后可单独取色
  const followInput = input("titlebarFollow");
  const titlebarPicker = input("titlebarColor");
  const syncTitlebarUI = () => {
    followInput.checked = !getSettings().titlebarColor;
    titlebarPicker.value =
      getSettings().titlebarColor ??
      (resolveTheme(selectedThemeId, getSettings().customThemes).colors.background ?? "#10151c").slice(0, 7);
    titlebarPicker.disabled = followInput.checked;
  };
  requestAnimationFrame(renderThemeGroups); // 33 张色板卡片延后一帧，弹窗先出现
  syncTitlebarUI();
  followInput.addEventListener("change", () => {
    titlebarPicker.disabled = followInput.checked;
  });

  const commit = () => {
    void updateSettings({
      fontFamily: monoFontSel.getValue(),
      cjkFontFamily: cjkFontSel.getValue(),
      fontSize: parseInt(input("fontSize").value, 10) || 16,
      fontWeight: "normal",
      theme: selectedThemeId,
      titlebarColor: input("titlebarFollow").checked ? null : input("titlebarColor").value,
      opacity: parseFloat(input("opacity").value),
      frosted: input("frosted").checked,
      frostStrength: parseInt(input("frostStrength").value, 10) || 0,
      overlayMaterial,
      overlayBlur: Math.max(0, Math.min(60, parseFloat(input("overlayBlur").value) || 0)),
      // 下限 0：允许面板底色全透明（只剩模糊）。负数/NaN 在此收敛，
      // 后端 clamp_overlay_alpha 再钳一次，双层防护。
      overlayAlpha: Math.max(0, Math.min(1, parseFloat(input("overlayAlpha").value) || 0)),
      restoreSize: parseInt(input("restoreSize").value, 10) || 78,
      maxImageMb: Math.max(32, Math.min(512, parseInt(input("maxImageMb").value, 10) || 128)),
      wallpaperDirs: readWpDirs(),
      wallpaperSource: wpSource,
      wallpaperHtml: wpHtml,
      wallpaperComboImage: wpComboImage,
      // 轮播间隔：5 秒 ~ 2 小时（7200 秒）。上限按需求放到 2 小时，
// 长时间停留在一张图上时轮播几乎无感，但用户可以这么做。
      wallpaperInterval: Math.max(5, Math.min(7200, parseInt(input("wallpaperInterval").value, 10) || 10)),
      wallpaperDim: Math.max(0, Math.min(1, parseFloat(input("wallpaperDim").value) || 0)),
      titlebarAlpha: Math.max(0, Math.min(1, parseFloat(input("titlebarAlpha").value) || 0)),
      glassAlpha: Math.max(0, Math.min(1, parseFloat(input("glassAlpha").value) || 0)),
      glassBlur: Math.max(0, Math.min(120, Math.round(parseFloat(input("glassBlur").value) || 0))),
      cursorStyle,
      cursorColor,
      quickSwitchModifier,
      newTabMode: newTabModeSel.getValue() as "local" | "dialog",
      autoReconnect: input("autoReconnect").checked,
      showScrollbar: input("showScrollbar").checked,
      showSysStats: input("showSysStats").checked,
      scrollback: Math.max(5000, Math.min(100000, parseInt(input("scrollback").value, 10) || 12345)),
      webgl: input("webgl").checked,
      mcrEnabled: input("mcrEnabled").checked,
      mcrMax: Math.max(1.1, Math.min(2, parseFloat(input("mcrMax").value) || 1.6)),
      confirmOverwrite: input("confirmOverwrite").checked,
      restoreSession: input("restoreSession").checked,
      cornerRadius,
      dividerStyle,
      tabBarFill: input("tabBarFill").checked,
      tabFontFamily: input("tabFontFamily").value,
      tabFontSize: parseInt(input("tabFontSize").value, 10) || 0,
      trackRemoteCwd: input("trackRemoteCwd").checked,
      shell: input("shell").value.trim(),
      downloadDir: input("downloadDir").value.trim(),
      askDownloadLocation: input("askDownloadLocation").checked,
    });
  };

  overlay.querySelectorAll("input, select").forEach((el) => {
    // 侧面板控件走实例级 sidepanel_patch（不进 settings.json），不参与整份 settings 提交
    if ((el as HTMLInputElement).name?.startsWith("sidePanel")) return;
    el.addEventListener("change", commit);
  });
  // 滑条拖动时 input 事件高频触发：每次 commit 都会 IPC 写盘 + 遍历所有终端
  // refit()，导致拖动卡顿。debounce 90ms，change（松手）时已有通用绑定立即 commit。
  let commitTimer: number | undefined;
  const debouncedCommit = () => {
    window.clearTimeout(commitTimer);
    commitTimer = window.setTimeout(commit, 90);
  };
  input("opacity").addEventListener("input", () => {
    q<HTMLElement>(".opacity-val").textContent =
      `${Math.round(parseFloat(input("opacity").value) * 100)}%`;
    debouncedCommit();
  });
  input("overlayBlur").addEventListener("input", () => {
    q<HTMLElement>(".blur-val").textContent = `${Math.round(parseFloat(input("overlayBlur").value))}px`;
    debouncedCommit();
  });
  input("overlayAlpha").addEventListener("input", () => {
    q<HTMLElement>(".overlay-alpha-val").textContent =
      `${Math.round(parseFloat(input("overlayAlpha").value) * 100)}%`;
    debouncedCommit();
  });
  input("frostStrength").addEventListener("input", () => {
    q<HTMLElement>(".frost-val").textContent = `${input("frostStrength").value}%`;
    debouncedCommit();
  });
  input("restoreSize").addEventListener("input", () => {
    q<HTMLElement>(".restore-size-val").textContent = `${input("restoreSize").value}%`;
    debouncedCommit();
  });
  input("maxImageMb").addEventListener("input", () => {
    q<HTMLElement>(".max-image-mb-val").textContent = `${input("maxImageMb").value} MB`;
    debouncedCommit();
  });

  // ---------- 壁纸交互 ----------
  input("wallpaperInterval").addEventListener("input", () => {
    const v = parseInt(input("wallpaperInterval").value, 10);
    q<HTMLElement>(".wp-interval-hint").textContent =
      Number.isFinite(v) && v > 0 ? fmtInterval(v) : "";
    debouncedCommit();
  });
  input("wallpaperDim").addEventListener("input", () => {
    q<HTMLElement>(".wp-dim-val").textContent =
      `${Math.round(parseFloat(input("wallpaperDim").value) * 100)}%`;
    debouncedCommit();
  });
  input("titlebarAlpha").addEventListener("input", () => {
    q<HTMLElement>(".wp-titlebar-val").textContent =
      `${Math.round(parseFloat(input("titlebarAlpha").value) * 100)}%`;
    debouncedCommit();
  });
  input("glassAlpha").addEventListener("input", () => {
    q<HTMLElement>(".wp-glass-alpha-val").textContent =
      `${Math.round(parseFloat(input("glassAlpha").value) * 100)}%`;
    debouncedCommit();
  });
  input("glassBlur").addEventListener("input", () => {
    q<HTMLElement>(".wp-glass-blur-val").textContent = `${input("glassBlur").value} px`;
    debouncedCommit();
  });
  // 目录选择/移除已改为每行自带（见 makeWpRow），此处不再有全局 .wp-pick/.wp-clear

  // 基于当前主题新建自定义主题
  const editor = q<HTMLElement>(".theme-editor");
  overlay.querySelector(".new-theme")!.addEventListener("click", () => {
    const base = resolveTheme(selectedThemeId, getSettings().customThemes);
    const draft: ThemeDef = {
      id: crypto.randomUUID(),
      name: `${base.name} · 自定义`,
      base: BUILTIN_THEMES.some((t) => t.id === base.id) ? (base.id as "dark" | "light") : base.base,
      colors: { ...base.colors },
    };
    renderThemeEditor(editor, draft, async () => {
      const custom = [...getSettings().customThemes, draft];
      selectedThemeId = draft.id;
      await updateSettings({ customThemes: custom, theme: draft.id });
      renderThemeGroups();
      syncTitlebarUI();
      editor.style.display = "none";
      toast("自定义主题已保存并启用");
    });
    editor.style.display = "";
  });

  const close = () => {
    cancelCapture?.(); // 关闭前解除可能仍在进行的快捷键捕获，防止监听器泄漏
    wpDialogClosed = true; // 让在途的内置素材读数回调失效
    overlay.remove();
  };
  overlay.querySelector('[data-act="close"]')!.addEventListener("click", close);
  overlay.addEventListener("mousedown", (e) => {
    if (e.target === overlay) close();
  });
  };

  // 先展示骨架，下一帧拉取最新设置（多实例共享时检测磁盘变更）再填充内容
  requestAnimationFrame(() => { void loadSettings().then(fillContent); });
}

/** 主题配色示例卡片：背景 + 前景示意文字 + 一排 ANSI 色板；自定义主题带删除按钮 */
function makeThemeCard(
  theme: ThemeDef,
  selected: boolean,
  onClick: () => void,
  onDelete?: () => void,
  onEdit?: () => void,
): HTMLElement {
  const c = theme.colors;
  const card = document.createElement("button");
  card.type = "button";
  card.className = "theme-card" + (selected ? " selected" : "");
  card.style.background = c.background ?? "#000";
  card.style.color = c.foreground ?? "#fff";
  card.title = theme.name;

  if (onEdit || onDelete) {
    const bar = document.createElement("div");
    bar.className = "tc-actions";
    if (onEdit) {
      const edit = document.createElement("span");
      edit.className = "tc-act tc-edit";
      edit.textContent = "✎";
      edit.title = "编辑此自定义主题";
      edit.addEventListener("click", (e) => {
        e.stopPropagation();
        onEdit();
      });
      bar.appendChild(edit);
    }
    if (onDelete) {
      const del = document.createElement("span");
      del.className = "tc-act tc-del";
      del.textContent = "×";
      del.title = "删除此自定义主题";
      del.addEventListener("click", (e) => {
        e.stopPropagation();
        onDelete();
      });
      bar.appendChild(del);
    }
    card.appendChild(bar);
  }

  const preview = document.createElement("div");
  preview.className = "tc-preview";
  // 提示符 + 命令样例，用前景/绿/蓝色呈现，直观看出对比度
  preview.innerHTML =
    `<span style="color:${c.green ?? c.foreground}">➜</span> ` +
    `<span style="color:${c.blue ?? c.foreground}">~/lio</span> ` +
    `<span style="color:${c.foreground}">ls</span>`;

  const chips = document.createElement("div");
  chips.className = "tc-chips";
  for (const key of ["red", "green", "yellow", "blue", "magenta", "cyan"]) {
    const chip = document.createElement("span");
    chip.style.background = c[key] ?? "#888";
    chips.appendChild(chip);
  }

  const name = document.createElement("div");
  name.className = "tc-name";
  name.textContent = theme.name;

  card.append(preview, chips, name);
  card.addEventListener("click", onClick);
  return card;
}

function renderThemeEditor(container: HTMLElement, draft: ThemeDef, onSave: () => void) {
  container.textContent = "";
  const nameLabel = document.createElement("label");
  nameLabel.textContent = "主题名称 ";
  const nameInput = document.createElement("input");
  nameInput.value = draft.name;
  nameInput.addEventListener("input", () => (draft.name = nameInput.value));
  nameLabel.appendChild(nameInput);
  container.appendChild(nameLabel);

  const grid = document.createElement("div");
  grid.className = "color-grid";
  for (const key of THEME_COLOR_KEYS) {
    const cell = document.createElement("label");
    cell.className = "color-cell";
    const picker = document.createElement("input");
    picker.type = "color";
    picker.value = (draft.colors[key] ?? "#000000").slice(0, 7);
    picker.addEventListener("input", () => (draft.colors[key] = picker.value));
    const span = document.createElement("span");
    span.textContent = key;
    cell.append(picker, span);
    grid.appendChild(cell);
  }
  container.appendChild(grid);

  const actions = document.createElement("div");
  actions.className = "modal-actions";
  const saveBtn = document.createElement("button");
  saveBtn.className = "btn primary";
  saveBtn.textContent = "保存主题";
  saveBtn.addEventListener("click", onSave);
  actions.appendChild(saveBtn);
  container.appendChild(actions);
}
