/** 与 Rust 后端 serde(camelCase) 对应的共享类型 */

/** 壁纸来源。与后端 settings::WallpaperSource 的序列化字符串一一对应。
 *
 *  "off" 是**真关闭**，不是"目录为空"那种隐式退化：
 *    · 不列目录（省一次 IPC 扫描）
 *    · 不建轮播表、不启定时器
 *    · 释放 data URL 缓存（单张解码后 46~129MB）
 *    · 移除玻璃层的 backdrop-filter 全屏卷积
 *    · 清除 #app[data-wallpaper]，让「背景不透明度 + 磨砂」重新接管终端底色 */
export type WallpaperSource = "off" | "builtinImage" | "builtinHtml" | "directory" | "combo";

/** 标签页快速定位（数字键 1–9，0 表示第 10 个）的主修饰键。
 *  与后端 settings::QuickSwitchModifier 的序列化字符串一一对应（camelCase）。 */
export type QuickSwitchModifier = "ctrl" | "ctrlShift" | "ctrlAlt";

export interface Profile {
  id: string;
  name: string;
  host: string;
  port: number;
  user: string;
  auth: "key" | "password";
  keyPath?: string | null;
  /** 私钥内容（PEM），自存于 profiles.json，不依赖外部文件 */
  keyData?: string | null;
  /** 密码（持久化，0600 保护；密钥认证失败时自动回退） */
  password?: string | null;
  source: "manual" | "ssh_config";
  /** 备注/标记，便于查找与展示 */
  note?: string | null;
  /** 保活间隔（秒） */
  keepalive?: number | null;
  /** 连接超时（秒） */
  timeout?: number | null;
}

export interface ThemeDef {
  id: string;
  name: string;
  base: "dark" | "light";
  colors: Record<string, string>;
}

export interface Settings {
  fontFamily: string;
  cjkFontFamily: string;
  fontSize: number;
  fontWeight: string;
  theme: string;
  /** 标题栏颜色；null 表示跟随主题 */
  titlebarColor: string | null;
  customThemes: ThemeDef[];
  opacity: number;
  /** 磨砂质感：终端背景的表面颗粒层（同色系噪点，不采样任何背景） */
  frosted: boolean;
  /** 磨砂程度 0–100（映射颗粒透明度） */
  frostStrength: number;
  /** 覆盖层材质："none" 无 | "blur" 毛玻璃 | "liquid" 液态玻璃
   *  作用面为面板/弹窗/菜单/弹出层——它们的背后是应用自己绘制的内容，可被采样；
   *  终端主体不参与（背后是窗口外桌面，backdrop-filter 采样不到）。 */
  overlayMaterial: "none" | "blur" | "liquid";
  /** 覆盖层模糊半径（px，0–60）。毛玻璃与液态玻璃共用；「无」材质不做模糊 */
  overlayBlur: number;
  /** 面板不透明度 0–1（默认 0.28）。
   *  独立于 opacity（那项只管终端底色）：此项决定面板/菜单/弹窗等覆盖层的底色 alpha，
   *  三档材质都跟随。0 = 底色全透明只剩模糊，1 = 接近实色。 */
  overlayAlpha: number;
  /** 圆角级别 */
  cornerRadius: "square" | "xs" | "sm" | "md" | "lg";
  /** 分屏分割线样式：default = 淡灰细线；faint = 高透明（默认，隐约可见）；transparent = 绝对透明（仍可拖拽） */
  dividerStyle: "default" | "faint" | "transparent";
  /** 标签页平分横向宽度 */
  tabBarFill: boolean;
  /** 标签页字体（空 = 同主字体） */
  tabFontFamily: string;
  /** 标签页字号（0/不填 = 默认 12，不跟随终端字号） */
  tabFontSize: number;
  /** 显示终端滚动条 */
  showScrollbar: boolean;
  /** 顶栏显示系统占用（CPU% + 内存已用/总量，不含缓存，同 htop）。默认开启。
   *  关闭时不起轮询；窄窗口下自动隐藏，与本开关无关。 */
  showSysStats: boolean;
  /** 终端最大回滚行数（5000–100000，默认 12345；非法值回退默认） */
  scrollback: number;
  /** WebGL 硬件加速渲染（默认关；开启后使用 WebGL 渲染器，关闭回退 Canvas） */
  webgl: boolean;
  /** 新建标签页行为："local" 直接本地终端 | "dialog" 弹出连接选择 */
  newTabMode: "local" | "dialog";
  autoReconnect: boolean;
  /** 上传遇同名文件时提示确认；false 表示直接覆盖 */
  confirmOverwrite: boolean;
  /** 默认下载目录（空 = 自动，系统 Downloads） */
  downloadDir: string;
  /** 每次下载都询问保存位置 */
  askDownloadLocation: boolean;
  /** 追踪远程工作目录（注入隐形 PID 标记 + /proc 读实时 cwd） */
  trackRemoteCwd: boolean;
  /** 记住最后的会话：下次启动自动重开并连接 */
  restoreSession: boolean;
  /** 窗口还原尺寸（屏幕占比百分比 35-90，默认 78） */
  restoreSize: number;
  /** 图片预览单张上限（MB），范围 32–512，默认 128 */
  maxImageMb: number;
  /** 光标样式："block" | "bar" */
  cursorStyle: "block" | "bar";
  /** 光标颜色（#rrggbb）；null 表示跟随主题 */
  cursorColor: string | null;
  /** 自定义快捷键：动作 → 组合键（仅存覆盖项） */
  keybindings: Record<string, string>;
  /** 标签页快速定位（数字键）的主修饰键，默认 "ctrl" */
  quickSwitchModifier: QuickSwitchModifier;
  /** 是否启用最小对比度提亮（MCR） */
  mcrEnabled: boolean;
  /** MCR 最大值（1.1–2.0，默认 1.6） */
  mcrMax: number;
  /** 本地终端 shell：空/"default"/"默认" 表示自动推断 */
  shell: string;
  /** 壁纸轮播目录（**旧单目录字段**，仅供后端迁移读取；前端不再使用） */
  wallpaperDir: string;
  /** 壁纸轮播目录列表（最多 5 个，空 = 关闭壁纸）。
   *  每个目录：本层有图只用本层，无图才扫一层子目录；汇总上限 300 张、按目录均分配额 */
  wallpaperDirs: string[];
  /** 壁纸来源：关闭 / 内置图片 / 内置 HTML / 自选目录 / 组合（默认关闭）。
   *  内置 SVG 档已于 1.1.4 退役，旧配置里的 "builtinSvg" 由后端收敛为默认档（关闭） */
  wallpaperSource: WallpaperSource;
  /** 内置 HTML 档选中的页面文件名（空 = 取首个）。本档不轮播，故需显式选择 */
  wallpaperHtml: string;
  /** 组合模式：是否纳入内置图片（仅 wallpaperSource = "combo" 时生效） */
  wallpaperComboImage: boolean;
  /** 壁纸轮播间隔（秒，5–7200，即最长 2 小时） */
  wallpaperInterval: number;
  /** 壁纸压暗 0.0–1.0（叠在图片上的暗层强度，保证终端文字可读） */
  wallpaperDim: number;
  /** 顶栏不透明度 0.0–1.0（默认 1.0 = 实色）。0 = 全透、1 = 实色 */
  titlebarAlpha: number;
  /** 终端玻璃底色不透明度 0.0–1.0（默认 0.5）。0 = 彻底透明 */
  glassAlpha: number;
  /** 终端玻璃模糊半径 px（0–120，默认 25）。只影响终端，不动面板 */
  glassBlur: number;
}

/**
 * 侧面板配置：**按实例（slot）分片**（sidepanel-<slot>.json），与 session 同一套语义。
 * 后端 `SidePanelConfig` 序列化为 camelCase；各实例互不覆盖。
 */
export interface SidePanelConfig {
  /** 是否显示（默认开启） */
  enabled: boolean;
  /** 位置：左侧还是右侧（默认 "left"） */
  position: "left" | "right";
  /** 宽度占内容区比例（0.10–0.35，默认 0.20） */
  width: number;
  /** 不透明度 0–1（默认 0 = 不铺底色、与终端完全一致；>0 额外叠一层主题底色） */
  opacity: number;
  /** 组件布局（后端不解释结构，前端 sanitizeLayout 校验） */
  blocks: SideBlock[];
  /** 抽屉组件标题字号（px，10–20，默认 13 = 比正文大一号以突出标题） */
  widgetTitleSize: number;
  /** 抽屉组件标题颜色（#rrggbb；null = 跟随主题） */
  widgetTitleColor: string | null;
}

/** 侧面板配置增量补丁：只发要改的字段（undefined = 不改） */
export interface SidePanelPatch {
  enabled?: boolean;
  position?: "left" | "right";
  width?: number;
  opacity?: number;
  blocks?: SideBlock[];
  widgetTitleSize?: number;
  /** #rrggbb；空串 "" = 重置为跟随主题 */
  widgetTitleColor?: string;
}

/** 微记录提醒状态。有效时间 = snoozeUntil ?? dueAt；
 *  触发条件：state==="pending" && now>=有效时间 && (lastFiredAt===null || lastFiredAt < 有效时间) */
export interface NoteReminder {
  /** 设定的提醒时间（毫秒时间戳） */
  dueAt: number;
  /** "pending" 继续提醒 | "done" 已完成 */
  state: "pending" | "done";
  /** 「稍后」的下次时间；null = 用 dueAt */
  snoozeUntil: number | null;
  /** 本轮是否已提醒过 */
  lastFiredAt: number | null;
}

/** 一条微记录（对应 Rust notes::Note，camelCase） */
export interface NoteItem {
  id: string;
  title: string;
  content: string;
  category: string;
  /** notes/images/ 下的文件绝对路径 */
  images: string[];
  createdAt: number;
  updatedAt: number;
  reminder: NoteReminder | null;
}

/** 叶子组件 id（与 src/side/registry.ts 注册表一致） */
export type SideLeafKind = "tabs" | "symbols" | "calc" | "notes" | "mbrowser" | "photos";

/* ---------- 图片轮播（后端 src-tauri/src/photos.rs 的类型镜像） ---------- */

export interface PhotoConfig {
  /** 图片目录列表（多个，去空白/去重） */
  dirs: string[];
  /** 停留时长（秒，≥1，默认 5，无上限） */
  intervalSec: number;
  /** 切换方式：fade = 淡入淡出 | slide = 滑入 */
  transition: "fade" | "slide";
  /** 放大后缩回特效（放大 5 秒 + 缩回 5 秒共 10 秒一轮；启用时实际停留额外加 10 秒，最少 11 秒） */
  kenBurns: boolean;
  /** 是否扫描目录的一层子目录（默认 true） */
  scanSubdirs: boolean;
  /** 占侧面板高度百分比（5–50，默认 20） */
  heightPct: number;
}

/* ---------- 迷你浏览器（后端 src-tauri/src/minibrowser.rs 的类型镜像） ---------- */

export interface MbSpeedDialItem {
  title: string;
  url: string;
}

export interface MbConfig {
  homeMode: "speedDial" | "url";
  homeUrl: string;
  searchEngine: "bing" | "baidu" | "google" | "ddg" | "custom";
  searchTemplate: string;
  adblockEnabled: boolean;
  /** 九宫格分页：每页最多 9 个站点、最多 9 页；第 1 页固定存在，其余空页由后端 normalize 去掉 */
  dialGroups: MbSpeedDialItem[][];
  /** 设备模式：pc | mobile（只影响 User-Agent，让站点下发 PC 版或手机版页面） */
  deviceMode: "pc" | "mobile";
  /** 九宫格视觉来源：page = 页面首屏截图缩略图（隐藏浏览器截取，缓存；无则回退图标）；icon = 只抓站点图标 */
  dialVisual: "page" | "icon";
}

export interface MbList {
  id: string;
  title: string;
  url: string;
  builtin: boolean;
  enabled: boolean;
  lastUpdated: number;
  lastChecked: number;
  etag: string;
  lastModified: string;
  rules: number;
  skipped: number;
  error: string | null;
}

export interface MbFilterStatus {
  enabled: boolean;
  compiled: boolean;
  rules: number;
  skipped: number;
  error: string | null;
  /** 后台正在编译（不阻塞 UI，完成后经 mb-updated 刷新） */
  compiling: boolean;
}

export interface MbSnapshot {
  config: MbConfig;
  lists: MbList[];
  filter: MbFilterStatus;
}

export interface MbViewState {
  url: string;
  title: string;
  loading: boolean;
  canBack: boolean;
  canForward: boolean;
}

/** 站点元信息（后端抓取并缓存）：icon/thumb 为 data URL，抓不到为空串 */
export interface MbSiteMeta {
  title: string;
  icon: string;
  thumb: string;
  /** 抓取成功时间（Unix 秒，0 = 从未成功抓取）。有效缓存判据：fetchedAt > 0 且有内容 */
  fetchedAt: number;
}

/** 清除浏览数据：可选类别（后端 DataKind） */
export type MbDataKind = "cache" | "cookies" | "localstorage" | "indexeddb" | "other";

/** 清除浏览数据：按站点的数据明细（来自 WebKit WebsiteDataManager.fetch） */
export interface MbDataSite {
  site: string;
  cache: number;
  localStorage: number;
  indexedDb: number;
  cookies: number;
  /** WebKit 对 COOKIES 的 size 恒为 0 → 用该标记表示此站点有 Cookie */
  hasCookies: boolean;
  other: number;
}

/** 清除浏览数据：概览 */
export interface MbDataOverview {
  cacheBytes: number;
  cookieBytes: number;
  /** 含 Cookie 的站点数（WebKit 不提供 Cookie 字节数） */
  cookieSites: number;
  localStorageBytes: number;
  indexedDbBytes: number;
  otherBytes: number;
  sites: MbDataSite[];
  /** true = 支持按类型/时间/站点精细清理（Linux WebKitGTK）；false = 只支持整体清理 */
  granular: boolean;
}

/** 清除浏览数据：请求 */
export interface MbClearRequest {
  kinds: MbDataKind[];
  /** 时间范围（小时，0 = 全部；仅对缓存/其他类型生效） */
  hours: number;
  /** IndexedDB 深度清理勾选的站点（空 = 全部） */
  idbSites: string[];
}

/** 清除浏览数据：结果 */
export interface MbClearResult {
  freedBytes: number;
  clearedSites: string[];
  notes: string[];
}

/** 抽屉容器子项：叶子组件 + 折叠态（仅 side/funcpage 槽位） */
export interface SideDrawerChild {
  kind: SideLeafKind;
  collapsed?: boolean;
}

/** 功能容器的一个小页签（与终端标签页完全无关）：叶子或抽屉，不能是功能容器自身 */
export type SideFuncPage =
  | { kind: SideLeafKind }
  | { kind: "drawer"; children: SideDrawerChild[] };

/** 侧栏布局块（见 src/side/registry.ts allowedWidgets） */
export type SideBlock =
  | { kind: SideLeafKind }
  | { kind: "drawer"; children: SideDrawerChild[] }
  | { kind: "funccontainer"; pages: SideFuncPage[]; active?: number };

/** 分屏布局快照：结构 + 比例 + 每个 leaf 的连接来源，随会话持久化。
 *  local/profileId/name 为可选字段：旧版 session.json 的 leaf 不携带这些字段，
 *  恢复时回退到 tab 级信息（向后兼容）。 */
/**
 * `liofile -w` 浮层的可持久化状态。
 *
 * 为什么挂在 leaf（终端）上而不是 tab 上：
 * 浮层精确覆盖**某个 pane** 的矩形，而 leaf 就是 pane 在快照里的唯一表示。
 * 恢复时 `applySessionLayout` 用前序遍历把 `leaves[i]` 与新建的 `panes[i]`
 * 一一配对 —— 把状态挂在 leaf 上与该配对**天然同构**，不需要第二套坐标。
 *
 * 字段缺省 = 该终端没有浮层（不用 open 布尔：布尔 + 对象两级会引出
 * 「关闭但保留配置」这种不存在的状态）。
 */
export interface LiofileWSnapshot {
  /**
   * 当前浏览到的目录（**不是**启动参数）。
   * 用户可能已经在面板里导航过，恢复到启动参数会丢掉这段操作。
   */
  dir: string | null;
  /** `-r` 的连接名；null = 本地 */
  remote: string | null;
  /** `-a` 覆盖值；null = 跟随终端玻璃（--glass-alpha） */
  alpha: number | null;
}

export type SessionLayout =
  | {
      type: "leaf";
      local?: boolean;
      profileId?: string | null;
      name?: string;
      cwd?: string | null;
      /** liofile -w 浮层状态；null/缺省 = 没有浮层 */
      liofileW?: LiofileWSnapshot | null;
    }
  | { type: "split"; dir: "row" | "col"; ratio: number; a: SessionLayout; b: SessionLayout };

/** 会话中一个标签页的可持久化描述（不含任何机密） */
/** 会话快照：标签列表 + 关闭时的活动标签序号（恢复聚焦用）。
 *  后端落盘兼容旧裸数组格式，读出来恒为此形状；active 缺省 = 未记录。 */
export interface SessionSnapshot {
  tabs: SessionTab[];
  active?: number | null;
}

export interface SessionTab {
  local: boolean;
  name: string;
  /** 来源连接项 id；无（临时/手输连接）则不恢复 */
  profileId?: string | null;
  /** 分屏结构快照；缺省/叶子 = 单 pane，不切分 */
  layout?: SessionLayout | null;
  /** 本地终端首个 pane 的起始工作目录（OSC7 上报），恢复时传给 shell 启动 */
  cwd?: string | null;
  /** liossh park 模式的连接项 ID：本地终端 + liossh 进入的 SSH 连接，恢复时自动重连 */
  liosshProfile?: string | null;
  /** liossh 自动恢复连续失败次数；成功连接后归零，超过 12 次则放弃 */
  liosshRetries?: number | null;
}

export interface ConnParams {
  name: string;
  host: string;
  port: number;
  user: string;
  auth: "key" | "password";
  password?: string;
  keyPath?: string;
  keyData?: string;
  passphrase?: string;
  keepalive?: number;
  timeout?: number;
  /** 发起方标记（liossh/liosshx 的 --by）：缺省即 user 发起，供 listconn 区分归属 */
  by?: string;
  /** 发起该连接的本地 pane id（仅 liossh 路径有值），killconn 授权判据之一 */
  originPane?: string;
}

export interface FileMeta {
  path: string;
  size: number | null;
  isDir: boolean;
  isLink: boolean;
  perms: string;
  mtime: number | null;
  uid: number | null;
  gid: number | null;
  owner: string | null;
  group: string | null;
}

export interface Preview {
  data: string; // base64
  size: number;
  truncated: boolean;
  kind: "text" | "image" | "binary";
}

/** per-pane 事件：通过 Tauri Channel 点对点推送，取代全局 pane-output/exit/closed 事件 */
export type PaneEvent =
  | { type: "output"; data: string }
  | { type: "exit"; status: number }
  /** resumable=true：连接仍活着，仅该 channel 被关，用同一 connId 重开即可恢复 */
  | { type: "closed"; exited: boolean; resumable: boolean };

export interface ConnStateEvent {
  connId: string;
  state: "connected" | "reconnecting" | "waiting" | "closed";
  error?: string;
  /** 下一次重试的等待秒数；=0 表示不会再有下一次（已达尝试上限） */
  retryIn?: number;
  /** closed 专用：true = 尝试次数用尽（auto_reconnect 仍为 true），false/缺省 = 自动重连被关 */
  retryExhausted?: boolean;
  /** 已发起的建连尝试次数（waiting / closed 时给出） */
  attempts?: number;
  /** 尝试次数上限（waiting 时给出，供前端显示「已达上限（N 次）」） */
  maxAttempts?: number;
}

export interface LocalEntry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  size: number;
  mtime: number | null;
}

export interface RemoteEntry {
  name: string;
  path: string;
  isDir: boolean;
  isLink: boolean;
  size: number;
  mtime: number | null;
}

export interface TransferProgressEvent {
  id: string;
  name: string;
  done: number;
  total: number;
  direction: "upload" | "download";
}
