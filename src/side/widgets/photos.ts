/**
 * 图片轮播（侧栏叶子组件）。
 *
 * 结构：
 *   .sp-photos
 *   ├─ .sp-photo-stage（绝对定位舞台）
 *   │   ├─ .sp-photo-layer × 2（交叉淡入 / 滑入的双层缓冲）
 *   │   └─ .sp-photo-empty（空态提示）
 *   └─ .sp-photo-gear（右上角设置按钮 → 独立设置弹窗）
 *
 * 关键设计：
 *   · 配置全局一份（后端 photos.json，不进侧栏分片）：目录列表、停留时长、切换方式、
 *     动态特效（缓慢放大后缩回，放大 5 秒 + 缩回 5 秒共 10 秒一轮）、是否扫描一层
 *     子目录、占据高度（5–50%）。
 *   · 图片经 read_file_base64（api.imagePreview）读成 data URL；只驻留少量 LRU（4 张），
 *     避免 500 张原图解压驻留吃内存。
 *   · 双层缓冲：新图先放进离屏层（.prep 作为过渡起点）→ load 完成后切 .active，
 *     旧层降为 .leaving（滑入）或去掉 .active（淡出）；过渡由 CSS 完成。
 *   · 动态特效是 .active 层 img 上的 CSS 动画（scale 1 → 1.08 → 1，线性，共 10 秒：
 *     前 5 秒放大、后 5 秒缩回默认比例，播完即停）；启用时实际轮播间隔会在配置
 *     停留时长上额外加上这 10 秒（数字设置仍最小 1 秒，实际最少 11 秒）。
 *   · 列表只有一张图片时不轮播、不排下一次切换，并禁用切换过渡（data-single="1"）。
 *   · 不可见（侧栏隐藏 / 抽屉折叠）时用 IntersectionObserver 停表，重新可见恢复。
 *   · 配置变更经模块级 listeners 广播给所有已挂载实例（多个侧栏块各自同步）。
 */

import { api } from "../../ipc";
import type { PhotoConfig } from "../../types";
import type { SideWidgetCtx, SideWidgetHandle } from "../registry";
import { toast } from "../../ui";

/** 默认配置（与后端 PhotoConfig::default 一致） */
const DEFAULT_CONFIG: PhotoConfig = {
  dirs: [],
  intervalSec: 5,
  transition: "fade",
  kenBurns: false,
  scanSubdirs: true,
  heightPct: 20,
};

/** 过渡时长（必须与 styles.css 中的 transition 时长一致）：淡入淡出 0.9s / 滑入 0.7s */
const FADE_MS = 900;
const SLIDE_MS = 700;

/**
 * 动态特效一轮的总时长：放大 5 秒 + 缩回 5 秒 = 10 秒（styles.css 的 keyframes 在 50% 处折返，
 * linear 匀速，放大段速度与 1.6.4 的 5 秒线性放大完全一致）。
 * 启用动态特效时，调度器（dwellMs）会在配置的停留时长上额外加上这 10 秒，
 * 因此实际停留最少 11 秒（设置值最低 1 秒 + 10 秒动画）。
 */
const KB_MS = 10000;

/** data URL 缓存容量：当前 + 下一张 + 上两张，500 张也只需少量常驻 */
const CACHE_MAX = 4;
const imgCache = new Map<string, string>();

/** 模块级运行时状态：跨侧栏编辑重建保留，避免每次重建都重扫目录 */
interface PhotoRuntime {
  config: PhotoConfig | null;
  files: string[];
}
const rt: PhotoRuntime = { config: null, files: [] };

/** 配置保存后广播给所有已挂载实例 */
const listeners = new Set<(cfg: PhotoConfig, files: string[]) => void>();

function mimeOf(path: string): string {
  const ext = path.toLowerCase().split(".").pop() ?? "";
  switch (ext) {
    case "jpg":
    case "jpeg":
      return "image/jpeg";
    case "svg":
      return "image/svg+xml";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "avif":
      return "image/avif";
    default:
      return "image/png";
  }
}

async function loadImageUrl(path: string): Promise<string> {
  const hit = imgCache.get(path);
  if (hit) {
    imgCache.delete(path);
    imgCache.set(path, hit);
    return hit;
  }
  const r = await api.imagePreview("local", path);
  const url = `data:${mimeOf(path)};base64,${r.data}`;
  imgCache.set(path, url);
  while (imgCache.size > CACHE_MAX) {
    const oldest = imgCache.keys().next().value;
    if (oldest === undefined) break;
    imgCache.delete(oldest);
  }
  return url;
}

function gearSvg(): string {
  return '<svg viewBox="0 0 14 14" width="13" height="13"><circle cx="7" cy="7" r="2.4" fill="none" stroke="currentColor" stroke-width="1.3"/><path d="M7 1.6v1.4M7 11v1.4M1.6 7h1.4M11 7h1.4M3.2 3.2l1 1M9.8 9.8l1 1M10.8 3.2l-1 1M4.2 9.8l-1 1" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
}

export function mountPhotos(host: HTMLElement, _ctx: SideWidgetCtx): SideWidgetHandle {
  const root = document.createElement("div");
  root.className = "sp-photos";

  const stage = document.createElement("div");
  stage.className = "sp-photo-stage";

  const layers: HTMLDivElement[] = [];
  const imgs: HTMLImageElement[] = [];
  for (let i = 0; i < 2; i++) {
    const layer = document.createElement("div");
    layer.className = "sp-photo-layer";
    const img = document.createElement("img");
    img.className = "sp-photo-img";
    img.alt = "";
    img.draggable = false;
    img.decoding = "async";
    layer.appendChild(img);
    stage.appendChild(layer);
    layers.push(layer);
    imgs.push(img);
  }

  const empty = document.createElement("div");
  empty.className = "sp-photo-empty";
  empty.textContent = "点击右上角 ⚙ 选择图片目录";
  stage.appendChild(empty);

  const gear = document.createElement("button");
  gear.type = "button";
  gear.className = "sp-photo-gear";
  gear.title = "图片轮播设置";
  gear.innerHTML = gearSvg();

  root.append(stage, gear);
  host.appendChild(root);

  let cfg: PhotoConfig | null = null;
  let files: string[] = [];
  let index = -1;
  let activeLayer = -1;
  let timer: number | null = null;
  let disposed = false;
  let switching = false;
  let visible = true;
  /** 代次：重启时递增，作废旧的 advance / showLayer 回调 */
  let gen = 0;

  function clearTimer(): void {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  function placeholder(text: string | null): void {
    if (text === null) {
      empty.hidden = true;
      return;
    }
    empty.textContent = text;
    empty.hidden = false;
  }

  function applyHeight(): void {
    const pct = Math.min(50, Math.max(5, Math.round(cfg?.heightPct ?? DEFAULT_CONFIG.heightPct)));
    const block = host.closest<HTMLElement>(".side-block");
    if (block && block.dataset.kind === "photos") {
      // 顶层块：百分比相对 #side-body（定高 flex 项，百分比可解析）
      block.style.setProperty("--sp-photos-height", `${pct}%`);
      root.style.height = "";
    } else {
      // 抽屉 / 功能容器内：按侧面板实际高度折算 px
      const panel = document.getElementById("side-panel");
      const total = panel ? panel.clientHeight : window.innerHeight;
      root.style.height = `${Math.round((total * pct) / 100)}px`;
    }
  }

  /** 当前切换方式的过渡时长（ms） */
  function transMs(): number {
    return cfg?.transition === "slide" ? SLIDE_MS : FADE_MS;
  }

  /**
   * 有效停留时长（ms）：配置的停留时长 + 动态特效一轮的时长。
   * 数字设置仍可从 1 秒起，但启用动态特效后内部强制加上 KB_MS（10 秒），
   * 实际停留最少 1 + 10 = 11 秒，保证「放大 5 秒 → 缩回 5 秒」整轮播完才切换。
   */
  function dwellMs(): number {
    return Math.max(1, cfg?.intervalSec ?? 1) * 1000 + (cfg?.kenBurns ? KB_MS : 0);
  }

  /**
   * 安排下一次切换。
   * waitMs 缺省 = 有效停留时长（从当前时刻起算）；advance 成功后会传入
   * 「有效停留时长 + 过渡时长」——过渡结束时才开始计停留，保证每张图有完整的展示时间。
   */
  function scheduleNext(waitMs?: number): void {
    clearTimer();
    // 只有一张图片不轮播（没有「下一张」可切）：不排计时器
    if (disposed || !visible || !cfg || files.length <= 1) return;
    const ms = waitMs ?? dwellMs();
    timer = window.setTimeout(() => {
      timer = null;
      void advance();
    }, ms);
  }

  function prefetchNext(): void {
    if (files.length <= 1) return;
    const p = files[(index + 1) % files.length];
    if (p) void loadImageUrl(p).catch(() => {});
  }

  /** 把 url 放进非活动层，load 完成后切 active；返回是否成功 */
  function showLayer(url: string, myGen: number): Promise<boolean> {
    const nextIdx = activeLayer === 0 ? 1 : 0;
    const el = layers[nextIdx]!;
    const img = imgs[nextIdx]!;
    el.classList.remove("active", "leaving");
    el.classList.add("prep");
    // 强制样式刷新：让 .prep 成为过渡起点（否则 prep 与 active 合并成一次样式计算，过渡不触发）
    void el.offsetWidth;
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const settle = (ok: boolean) => {
        if (settled) return;
        settled = true;
        img.onload = null;
        img.onerror = null;
        if (!ok || disposed || myGen !== gen) {
          el.classList.remove("prep");
          img.removeAttribute("src");
          resolve(false);
          return;
        }
        el.classList.remove("prep");
        el.classList.add("active");
        const old = activeLayer >= 0 ? layers[activeLayer] : null;
        if (old && old !== el) {
          if (cfg?.transition === "slide") {
            old.classList.remove("active");
            old.classList.add("leaving");
          } else {
            old.classList.remove("active");
          }
        }
        activeLayer = nextIdx;
        resolve(true);
      };
      img.onload = () => settle(true);
      img.onerror = () => settle(false);
      img.src = url;
    });
  }

  async function advance(): Promise<void> {
    if (disposed || switching || !cfg || files.length === 0) return;
    const myGen = gen;
    switching = true;
    try {
      const total = files.length;
      const maxTries = Math.min(total, 50);
      let ok = false;
      for (let attempt = 0; attempt < maxTries; attempt++) {
        index = (index + 1) % total;
        const path = files[index]!;
        let url: string;
        try {
          url = await loadImageUrl(path);
        } catch {
          continue; // 单张读取失败 → 跳过尝试下一张
        }
        if (disposed || myGen !== gen) return;
        const shown = await showLayer(url, myGen);
        if (disposed || myGen !== gen) return;
        if (shown) {
          ok = true;
          break;
        }
      }
      if (disposed || myGen !== gen) return;
      if (ok) {
        placeholder(null);
        prefetchNext();
      } else {
        placeholder("图片加载失败");
      }
      // 停留时长从过渡结束起算：间隔 = 过渡时长 + 有效停留时长（含动态特效的 10 秒），
      // 避免 1 秒档几乎一直在滑，也保证动态特效整轮播完才切换
      scheduleNext(dwellMs() + transMs());
    } finally {
      if (myGen === gen) switching = false;
    }
  }

  function restart(): void {
    gen++;
    clearTimer();
    switching = false;
    activeLayer = -1;
    index = -1;
    for (let i = 0; i < 2; i++) {
      layers[i]!.classList.remove("active", "leaving", "prep");
      imgs[i]!.removeAttribute("src");
    }
    if (files.length === 0) {
      placeholder("点击右上角 ⚙ 选择图片目录");
      return;
    }
    placeholder(null);
    void advance();
  }

  function applyConfig(c: PhotoConfig, f: string[]): void {
    cfg = c;
    files = f;
    root.dataset.transition = c.transition === "slide" ? "slide" : "fade";
    // 动态特效：固定 10 秒完成一轮（放大 5 秒 → 缩回 5 秒，播完停在原比例）。
    // 启用后调度时长另加 KB_MS（见 dwellMs），因此设置停留时长再短也能完整播完一轮。
    root.dataset.kb = c.kenBurns ? "1" : "0";
    root.style.setProperty("--ph-kb-dur", `${KB_MS / 1000}s`);
    // 只有一张图片：不轮播、不体现切换过渡（CSS 按 data-single 关掉 transition）
    root.dataset.single = f.length <= 1 ? "1" : "0";
    applyHeight();
    restart();
  }

  /* ---------------- 可见性 / 尺寸监听 ---------------- */

  let ro: ResizeObserver | null = null;
  const panelEl = document.getElementById("side-panel");
  if (typeof ResizeObserver !== "undefined" && panelEl) {
    ro = new ResizeObserver(() => applyHeight());
    ro.observe(panelEl);
  }

  let io: IntersectionObserver | null = null;
  if (typeof IntersectionObserver !== "undefined") {
    io = new IntersectionObserver((entries) => {
      const e = entries[entries.length - 1];
      const nowVisible = !!e && e.isIntersecting && e.intersectionRatio > 0;
      if (nowVisible === visible) return;
      visible = nowVisible;
      if (!visible) {
        clearTimer();
      } else if (files.length > 0) {
        if (activeLayer < 0 && !switching) void advance();
        else if (!switching) scheduleNext();
      }
    });
    io.observe(root);
  }

  /* ---------------- 设置弹窗 ---------------- */

  async function openSettings(): Promise<void> {
    let cur = rt.config ?? cfg;
    if (!cur) {
      try {
        cur = await api.photosGet();
      } catch (e) {
        toast(`读取图片轮播配置失败: ${e}`, true);
        return;
      }
    }
    const startCfg: PhotoConfig = { ...DEFAULT_CONFIG, ...cur };

    const overlay = document.createElement("div");
    overlay.className = "modal-overlay";
    overlay.innerHTML = `
      <div class="modal photo-settings">
        <h3>图片轮播设置</h3>
        <section class="mb-set-sec">
          <h4>图片目录</h4>
          <div class="wp-dirs ph-dirs"></div>
          <button type="button" class="wp-add ph-add-dir">+ 添加目录</button>
          <label class="mb-check"><input type="checkbox" class="ph-scan-subdirs"> 扫描子目录（一层）</label>
          <div class="mb-hint">默认扫描所选目录及其一层子目录；关闭后只扫描目录本身。最多 500 张，多个目录均分名额。</div>
        </section>
        <section class="mb-set-sec">
          <h4>切换方式</h4>
          <div class="mb-set-row">
            <label class="mb-radio"><input type="radio" name="ph-transition" value="fade"> 淡入淡出</label>
            <label class="mb-radio"><input type="radio" name="ph-transition" value="slide"> 滑入</label>
          </div>
        </section>
        <section class="mb-set-sec">
          <h4>停留时长</h4>
          <div class="mb-set-row">
            <input class="mb-set-input ph-num ph-interval" type="number" min="1" step="1">
            <span>秒（最低 1 秒，无上限）</span>
          </div>
          <label class="mb-check"><input type="checkbox" class="ph-kenburns"> 动态特效（缓慢放大后缩回）</label>
          <div class="mb-hint ph-kb-hint"></div>
        </section>
        <section class="mb-set-sec">
          <h4>占据高度</h4>
          <div class="mb-set-row">
            <input class="mb-set-input ph-num ph-height" type="number" min="5" max="50" step="1">
            <span>%（占侧面板高度，5–50，默认 20）</span>
          </div>
        </section>
        <div class="mb-hint ph-count"></div>
        <div class="modal-actions">
          <button type="button" class="btn primary" data-act="save">保存</button>
          <button type="button" class="btn" data-act="cancel">取消</button>
        </div>
      </div>`;

    const q = <T extends HTMLElement>(s: string) => overlay.querySelector(s) as T;
    const dirsBox = q<HTMLElement>(".ph-dirs");
    const addBtn = q<HTMLButtonElement>(".ph-add-dir");
    const scanChk = q<HTMLInputElement>(".ph-scan-subdirs");
    const intervalInput = q<HTMLInputElement>(".ph-interval");
    const kbChk = q<HTMLInputElement>(".ph-kenburns");
    const kbHint = q<HTMLElement>(".ph-kb-hint");
    const heightInput = q<HTMLInputElement>(".ph-height");
    const countEl = q<HTMLElement>(".ph-count");

    const readDirs = (): string[] => {
      const out: string[] = [];
      dirsBox.querySelectorAll<HTMLInputElement>(".ph-dir-input").forEach((el) => {
        const v = el.value.trim();
        if (v && !out.includes(v)) out.push(v);
      });
      return out;
    };

    let countSeq = 0;
    const refreshCount = async (): Promise<void> => {
      const seq = ++countSeq;
      const dirs = readDirs();
      if (dirs.length === 0) {
        countEl.textContent = "未选择目录";
        return;
      }
      try {
        const list = await api.photosList(dirs, scanChk.checked);
        if (seq !== countSeq) return;
        countEl.textContent = list.length === 0
          ? "未找到图片"
          : `找到 ${list.length} 张图片${list.length >= 500 ? "（已达上限 500）" : ""}`;
      } catch (e) {
        if (seq !== countSeq) return;
        countEl.textContent = `扫描失败：${e}`;
      }
    };

    const makeDirRow = (value: string): HTMLElement => {
      const row = document.createElement("div");
      row.className = "wallpaper-row";
      const inp = document.createElement("input");
      inp.type = "text";
      inp.className = "ph-dir-input";
      inp.spellcheck = false;
      inp.placeholder = "图片目录路径";
      inp.value = value;
      const pick = document.createElement("button");
      pick.type = "button";
      pick.textContent = "选择…";
      pick.addEventListener("click", async () => {
        try {
          const { open } = await import("@tauri-apps/plugin-dialog");
          const picked = await open({ directory: true, multiple: false, title: "选择图片目录" });
          if (typeof picked === "string" && picked) {
            inp.value = picked;
            void refreshCount();
          }
        } catch {
          // 用户取消或对话框不可用
        }
      });
      const del = document.createElement("button");
      del.type = "button";
      del.textContent = "移除";
      del.addEventListener("click", () => {
        row.remove();
        if (dirsBox.querySelectorAll(".wallpaper-row").length === 0) {
          dirsBox.append(makeDirRow(""));
        }
        void refreshCount();
      });
      row.append(inp, pick, del);
      return row;
    };

    const renderDirs = (dirs: string[]): void => {
      dirsBox.textContent = "";
      const list = dirs.length > 0 ? dirs : [""];
      for (const d of list) dirsBox.append(makeDirRow(d));
    };

    addBtn.addEventListener("click", () => {
      dirsBox.append(makeDirRow(""));
      const inputs = dirsBox.querySelectorAll<HTMLInputElement>(".ph-dir-input");
      inputs[inputs.length - 1]?.focus();
    });

    // ---- 回填 ----
    renderDirs(startCfg.dirs);
    scanChk.checked = startCfg.scanSubdirs;
    const tr = overlay.querySelector<HTMLInputElement>(
      `input[name="ph-transition"][value="${startCfg.transition === "slide" ? "slide" : "fade"}"]`,
    );
    if (tr) tr.checked = true;
    intervalInput.value = String(startCfg.intervalSec);
    kbChk.checked = startCfg.kenBurns;
    heightInput.value = String(startCfg.heightPct);

    // 动态特效不受停留时长限制：放大 5 秒 + 缩回 5 秒共 10 秒一轮；
    // 启用后调度会在停留时长外额外加上这 10 秒（实际最少 11 秒）
    kbHint.textContent = "放大 5 秒 → 缩回 5 秒共 10 秒一轮；启用后实际停留 = 设定时长 + 10 秒（设 1 秒也至少 11 秒）";
    kbChk.disabled = false;
    scanChk.addEventListener("change", () => void refreshCount());
    void refreshCount();

    const close = (): void => overlay.remove();

    const save = async (): Promise<void> => {
      const intervalRaw = parseInt(intervalInput.value, 10);
      const intervalSec = Number.isFinite(intervalRaw) ? Math.max(1, intervalRaw) : 5;
      const heightRaw = parseInt(heightInput.value, 10);
      const heightPct = Number.isFinite(heightRaw) ? Math.min(50, Math.max(5, heightRaw)) : 20;
      const picked = overlay.querySelector<HTMLInputElement>('input[name="ph-transition"]:checked');
      const transition: PhotoConfig["transition"] = picked?.value === "slide" ? "slide" : "fade";
      const next: PhotoConfig = {
        dirs: readDirs(),
        intervalSec,
        transition,
        kenBurns: kbChk.checked,
        scanSubdirs: scanChk.checked,
        heightPct,
      };
      let saved: PhotoConfig;
      try {
        saved = await api.photosSet(next);
      } catch (e) {
        toast(`保存失败: ${e}`, true);
        return;
      }
      let list: string[] = [];
      if (saved.dirs.length > 0) {
        try {
          list = await api.photosList(saved.dirs, saved.scanSubdirs);
        } catch {
          list = [];
        }
      }
      rt.config = saved;
      rt.files = list;
      close();
      for (const fn of listeners) fn(saved, list);
    };

    q<HTMLButtonElement>('[data-act="save"]').addEventListener("click", () => void save());
    q<HTMLButtonElement>('[data-act="cancel"]').addEventListener("click", close);
    overlay.addEventListener("mousedown", (e) => {
      if (e.target === overlay) close();
    });
    overlay.addEventListener("keydown", (e) => {
      if (e.key === "Escape") {
        e.preventDefault();
        close();
      }
    });
    document.body.appendChild(overlay);
    intervalInput.focus();
  }

  gear.addEventListener("click", () => void openSettings());

  const onUpdate = (c: PhotoConfig, f: string[]): void => {
    applyConfig(c, f);
  };
  listeners.add(onUpdate);

  /* ---------------- 启动 ---------------- */

  if (rt.config) {
    applyConfig(rt.config, rt.files);
  } else {
    placeholder("加载中…");
    void (async () => {
      try {
        const c = await api.photosGet();
        const f = c.dirs.length > 0 ? await api.photosList(c.dirs, c.scanSubdirs) : [];
        if (disposed) return;
        rt.config = c;
        rt.files = f;
        applyConfig(c, f);
      } catch {
        if (!disposed) placeholder("加载失败");
      }
    })();
  }

  return {
    dispose() {
      disposed = true;
      gen++;
      clearTimer();
      listeners.delete(onUpdate);
      ro?.disconnect();
      io?.disconnect();
      root.remove();
    },
  };
}

export const photosWidget = { id: "photos" as const, title: "图片轮播", mount: mountPhotos };
