/** 后端 command 的类型化封装 */

import { invoke, Channel } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import type {
  ConnParams,
  ConnStateEvent,
  FileMeta,
  LocalEntry,
  NoteItem,
  RemoteEntry,
  PaneEvent,
  Preview,
  Profile,
  SessionTab,
  SessionSnapshot,
  Settings,
  MbConfig,
  MbClearRequest,
  MbClearResult,
  MbDataOverview,
  PhotoConfig,
  MbSnapshot,
  MbSiteMeta,
  MbViewState,
  SidePanelConfig,
  SidePanelPatch,
  TransferProgressEvent,
  WallpaperSource,
} from "./types";

/** 文件操作目标。显式区分本地/远程，不做推断 */
export type FsTarget = { kind: "local" } | { kind: "remote"; connId: string };

/** 递归删除的结果 */
export interface FsRemoveReport {
  removed: number;
  /** 是否因触到护栏（深度/条目上限）而提前停止 */
  truncated: boolean;
}

/** 内置壁纸素材概览（与后端 wallpaper_builtin_info 对应） */
export interface BuiltinMediaInfo {
  /** 内置图片目录（配置域绝对路径） */
  imageDir: string;
  /** 目录里可用的素材张数 */
  imageCount: number;
}

/** 顶栏系统占用采样结果（与后端 sysstat::SysStats 对应）。
 *  ok=false 表示采样不可用（平台不支持/初始化失败），此时其余字段无意义，
 *  调用方应隐藏显示 —— 后端刻意不返回 Err，避免打断前端轮询链。 */
export interface SysStats {
  /** 全局 CPU 占用 0–100 */
  cpu: number;
  /** CPU 是否已就绪：首轮采样是差值基准，无意义，第二轮起才出数 */
  cpuReady: boolean;
  /** 已用物理内存（字节，不含可回收缓存） */
  memUsed: number;
  /** 物理内存总量（字节）；0 表示取不到，不得做除法 */
  memTotal: number;
  ok: boolean;
}

export const api = {
  settingsGet: () => invoke<Settings>("settings_get"),
  settingsSet: (settings: Settings) => invoke<void>("settings_set", { settings }),

  profilesList: () => invoke<Profile[]>("profiles_list"),
  profileSave: (profile: Profile) => invoke<void>("profile_save", { profile }),
  profileDelete: (id: string) => invoke<void>("profile_delete", { id }),

  sessionAcquire: () => invoke<number>("session_acquire"),
  sessionRelease: () => invoke<void>("session_release"),
  sessionGet: () => invoke<SessionSnapshot>("session_get"),
  sessionSet: (tabs: SessionTab[], active: number | null) =>
    invoke<void>("session_set", { tabs, active }),

  /** 侧面板配置（按实例 slot 分片，与 session 同语义） */
  sidePanelGet: () => invoke<SidePanelConfig>("sidepanel_get"),
  /** 增量更新：只发要改的字段，返回合并后的最新配置（后端 flock+归一） */
  sidePanelPatch: (patch: SidePanelPatch) =>
    invoke<SidePanelConfig>("sidepanel_patch", { patch }),

  sshConnect: (params: ConnParams) => invoke<string>("ssh_connect", { params }),
  /** 请求放弃连接。返回 true=已拆除；false=已记账，等传输结束/引用归零后自动拆除 */
  sshDisconnect: (connId: string) => invoke<boolean>("ssh_disconnect", { connId }),
  /** listconn 数据出口：后端合并 GUI 连接与 CLI 租约，渲染后写入脚本预先建好的响应文件。
   *  返回行数；路径校验与写入全在后端（webview 无 fs 权限，也不该有）。 */
  connsReport: (out: string, reqPane: string, json: boolean) =>
    invoke<number>("conns_report", { out, reqPane, json }),
  /** killconn 授权判定。kind="cli" 时后端已对 liosshx 进程发 SIGINT；kind="gui" 时后端
   *  只判授权、不动手，必须由前端走既有断开链收尾（后端单断会让 pane 永久停在等待重连）。
   *  id 是后端解析后的完整 id（用户可给 listconn 表里的 8 位短 id）。
   *  claim/force 是命令行给的确认位（claim 空串按 user 归一），判定全在 lease::kill_allowed。 */
  connKill: (connId: string, reqPane: string, claim: string, force: boolean) =>
    invoke<{ kind: "gui" | "cli"; id: string }>("conn_kill", { connId, reqPane, claim, force }),
  /** 控制面唯一的文本写入口（killconn 结果与 dump 文本共用）；路径白名单在后端。
   *  code 作为响应文件的**首行**传给脚本当退出码——状态按位置走、不看正文内容，
   *  否则 dump 导出的屏幕文本若首行像错误标记就会被误判成失败。 */
  liosshReply: (out: string, text: string, code: number) =>
    invoke<void>("liossh_reply", { out, text, code }),
  /** 连接是否仍存活（killconn 收尾确认用）：GUI 查本进程连接表、CLI 查租约锁，两宇宙同一判据 */
  connAlive: (connId: string) => invoke<boolean>("conn_alive", { connId }),
  /** 查询连接是否有进行中的传输（gcConnections 判断是否可安全断开） */
  connHasTransfers: (connId: string) => invoke<boolean>("conn_has_transfers", { connId }),

  paneOpen: (connId: string, paneId: string, cols: number, rows: number, onEvent: Channel<PaneEvent>) =>
    invoke<void>("pane_open", { connId, paneId, cols, rows, onEvent }),
  paneOpenLocal: (paneId: string, cols: number, rows: number, cwd: string | null, liosshToken: string, onEvent: Channel<PaneEvent>) =>
    invoke<void>("pane_open_local", { paneId, cols, rows, cwd: cwd ?? null, liosshToken, onEvent }),
  paneInput: (paneId: string, data: string) => invoke<void>("pane_input", { paneId, data }),
  paneResize: (paneId: string, cols: number, rows: number) =>
    invoke<void>("pane_resize", { paneId, cols, rows }),
  paneClose: (paneId: string) => invoke<void>("pane_close", { paneId }),

  sftpStat: (connId: string, path: string) => invoke<FileMeta>("sftp_stat", { connId, path }),
  sftpPreview: (connId: string, path: string, maxBytes: number) =>
    invoke<Preview>("sftp_preview", { connId, path, maxBytes }),
  /** 图片整读预览：本地直接读文件；远端经磁盘缓存（connId 传 "local" 表示本机） */
  imagePreview: (connId: string, path: string) =>
    invoke<{ data: string; size: number }>("image_preview", { connId, path }),
  sftpDownload: (connId: string, remotePath: string, localPath: string, transferId: string) =>
    invoke<void>("sftp_download", { connId, remotePath, localPath, transferId }),
  sftpUpload: (connId: string, localPath: string, remoteDir: string, transferId: string) =>
    invoke<string>("sftp_upload", { connId, localPath, remoteDir, transferId }),
  /** 远程→远程复制：同连接走服务器内 cp，跨连接经客户端流式中转；返回目标端根路径 */
  sftpCopyRemote: (srcConnId: string, srcPath: string, dstConnId: string, dstDir: string, transferId: string) =>
    invoke<string>("sftp_copy_remote", { srcConnId, srcPath, dstConnId, dstDir, transferId }),
  transferPause: (transferId: string) => invoke<void>("transfer_pause", { transferId }),
  transferResume: (transferId: string) => invoke<void>("transfer_resume", { transferId }),
  transferCancel: (transferId: string) => invoke<void>("transfer_cancel", { transferId }),
  remoteHome: (connId: string) => invoke<string>("remote_home", { connId }),
  remoteList: (connId: string, path: string) =>
    invoke<RemoteEntry[]>("sftp_list", { connId, path }),
  remoteCwd: (connId: string, pid: number) => invoke<string>("remote_cwd", { connId, pid }),
  defaultDownloadDir: () => invoke<string>("default_download_dir"),

  listFonts: () => invoke<string[]>("list_fonts"),
  /** 重新枚举本机字体并重建后端缓存（设置面板的「重新加载字体」） */
  reloadFonts: () => invoke<string[]>("reload_fonts"),
  localList: (dir: string) => invoke<LocalEntry[]>("local_list", { dir }),
  /** 壁纸轮播：按来源收集素材（已全局排序、去重、上限 300）。
   *  source: builtinImage | directory | combo
   *  combo 模式下 combo_image 决定是否纳入内置图片档。
   *  目录规则：每目录本层有图只用本层，无图才扫一层子目录。目录无效时返回空数组而非报错 */
  wallpaperList: (source: WallpaperSource, comboImage: boolean, dirs: string[]) =>
    invoke<string[]>("wallpaper_list", { source, comboImage, dirs }),
  /** 内置素材概览（目录路径 + 张数），供设置面板显示与排查空目录 */
  wallpaperBuiltinInfo: () => invoke<BuiltinMediaInfo>("wallpaper_builtin_info"),
  localHome: () => invoke<string>("local_home"),

  // ---------- 文件系统写操作（本地 / 远程同一套语义） ----------
  //
  // `target` 是 `FsTarget`：`{kind:"local"}` 或 `{kind:"remote",connId}`。
  // 前端不需要为本地与远程写两套分支 —— 后端用同一个 trait 分派。
  // mkdir / rename 收 (dir, name) 而非完整 path：
  // 名称校验必须在后端执行（前端可被绕过），见 fs::join_child。
  fsMkdir: (target: FsTarget, dir: string, name: string, parents = false) =>
    invoke<void>("fs_mkdir", { target, dir, name, parents }),
  fsRename: (target: FsTarget, from: string, name: string, overwrite = false) =>
    invoke<void>("fs_rename", { target, from, name, overwrite }),
  fsRemove: (target: FsTarget, path: string, recursive = false) =>
    invoke<FsRemoveReport>("fs_remove", { target, path, recursive }),
  fsChmod: (target: FsTarget, path: string, mode: number) =>
    invoke<void>("fs_chmod", { target, path, mode }),
  fsLink: (target: FsTarget, linkTarget: string, linkPath: string, soft = true) =>
    invoke<void>("fs_link", { target, linkTarget, linkPath, soft }),
  fsTouch: (target: FsTarget, path: string) =>
    invoke<void>("fs_touch", { target, path }),
  /** 本地终端 pane 的实时工作目录（经其 shell 的 /proc/<pid>/cwd） */
  localCwd: (paneId: string) => invoke<string>("local_cwd", { paneId }),
  /** 本地终端标签页信息：工作目录 + 前台进程名（标签标题 `目录:进程`） */
  localTabInfo: (paneId: string) =>
    invoke<{ cwd: string; process: string }>("local_tab_info", { paneId }),
  readKeyFile: (path: string) => invoke<string>("read_key_file", { path }),
  /** 读取 liossh 自动化喂入临时文件（读完即删） */
  readFeedFile: (path: string) => invoke<string>("read_feed_file", { path }),
  /** 用系统默认浏览器打开外部 http/https 链接 */
  openExternal: (url: string) => invoke<void>("open_external", { url }),
  /** 用系统默认应用打开本地文件 */
  openPath: (path: string) => invoke<void>("open_path", { path }),
  /** 返回连接专属缓存目录（自动创建） */
  cacheDir: (connId: string) => invoke<string>("cache_dir", { connId }),
  /** 从最大化还原窗口尺寸（后端直接获取屏幕尺寸 + 设置窗口） */
  restoreWindowSize: () => invoke<void>("restore_window_size"),
  /** 本实例渲染进程（WebKitWebProcess）内存信息：RSS + WebKit 自杀阈值（字节） */
  webprocessRss: () => invoke<{ rss: number; threshold: number }>("webprocess_rss"),
  sysStats: () => invoke<SysStats>("sys_stats"),

  /** 以 base64 读取文件内容（壁纸图片加载使用） */
  readFileBase64: (path: string, maxBytes: number) => invoke<string>("read_file_base64", { path, maxBytes }),

  paneSetCwd: (paneId: string, cwd: string) =>
    invoke<void>("pane_set_cwd", { paneId, cwd }),

  /** 微记录（独立目录 ~/.config/liquidio/notes/，不进 settings.json） */
  notesLoad: () => invoke<NoteItem[]>("notes_load"),
  notesSave: (notes: NoteItem[]) => invoke<void>("notes_save", { notes }),
  /** 把外部图片复制进 notes/images/，返回落点绝对路径 */
  notesImportImage: (src: string) => invoke<string>("notes_import_image", { src }),
  /** 删除 notes/images/ 内的图片（后端做路径校验） */
  notesRemoveImage: (path: string) => invoke<void>("notes_remove_image", { path }),

  // ---------- 迷你浏览器（src-tauri/src/minibrowser.rs） ----------
  mbBoot: () => invoke<MbSnapshot>("mb_boot"),
  mbConfigSet: (config: MbConfig) => invoke<MbSnapshot>("mb_config_set", { config }),
  mbListAdd: (source: string) => invoke<MbSnapshot>("mb_list_add", { source }),
  mbListRemove: (id: string) => invoke<MbSnapshot>("mb_list_remove", { id }),
  mbListToggle: (id: string, enabled: boolean) =>
    invoke<MbSnapshot>("mb_list_toggle", { id, enabled }),
  mbListsUpdate: (force: boolean) => invoke<MbSnapshot>("mb_lists_update", { force }),
  mbFilterRebuild: () => invoke<MbSnapshot>("mb_filter_rebuild"),
  mbViewCreate: (id: string, url: string, x: number, y: number, width: number, height: number) =>
    invoke<void>("mb_view_create", { id, url, x, y, width, height }),
  mbViewNavigate: (id: string, url: string) => invoke<void>("mb_view_navigate", { id, url }),
  mbViewReload: (id: string) => invoke<void>("mb_view_reload", { id }),
  mbViewBack: (id: string) => invoke<void>("mb_view_back", { id }),
  mbViewForward: (id: string) => invoke<void>("mb_view_forward", { id }),
  mbViewBounds: (id: string, x: number, y: number, width: number, height: number) =>
    invoke<void>("mb_view_bounds", { id, x, y, width, height }),
  mbViewShow: (id: string) => invoke<void>("mb_view_show", { id }),
  mbViewHide: (id: string) => invoke<void>("mb_view_hide", { id }),
  mbViewFocus: (id: string) => invoke<void>("mb_view_focus", { id }),
  mbViewClose: (id: string) => invoke<void>("mb_view_close", { id }),
  mbViewState: (id: string) => invoke<MbViewState>("mb_view_state", { id }),
  /** 站点元信息（title / icon / 页面首屏截图缩略图，data URL）。
   *  mode: "page" 抓完整（含首屏截图缩略图）| "icon" 只抓图标；
   *  force: true 跳过缓存重新抓取（手动刷新） */
  mbSiteMeta: (url: string, mode: "page" | "icon", force: boolean) =>
    invoke<MbSiteMeta>("mb_site_meta", { url, mode, force }),
  /** 清除浏览数据：读取按类型汇总 + 按站点明细（Linux 走 WebKitGTK fetch） */
  mbDataOverview: () => invoke<MbDataOverview>("mb_data_overview"),
  /** 清除浏览数据：按类别 / 时间范围(小时) / IndexedDB 站点集合清理 */
  mbDataClear: (req: MbClearRequest) => invoke<MbClearResult>("mb_data_clear", { req }),

  // ---------- 图片轮播（src-tauri/src/photos.rs） ----------
  photosGet: () => invoke<PhotoConfig>("photos_get"),
  /** 保存配置（后端归一：目录去重/时长≥1/方式非法回 fade/高度 5–50），返回归一后的配置 */
  photosSet: (config: PhotoConfig) => invoke<PhotoConfig>("photos_set", { config }),
  /** 扫描目录收集图片（去重、全局排序、上限 500、多目录均分配额） */
  photosList: (dirs: string[], scanSubdirs: boolean) =>
    invoke<string[]>("photos_list", { dirs, scanSubdirs }),
};

/** 迷你浏览器后端事件载荷 */
export interface MbStateEvent {
  id: string;
  url?: string;
  title?: string;
  loading?: boolean;
}

export const events = {
  onConnState: (fn: (e: ConnStateEvent) => void): Promise<UnlistenFn> =>
    listen<ConnStateEvent>("conn-state", (e) => fn(e.payload)),
  onTransferProgress: (fn: (e: TransferProgressEvent) => void): Promise<UnlistenFn> =>
    listen<TransferProgressEvent>("transfer-progress", (e) => fn(e.payload)),
};

/** base64 → Uint8Array（终端输出解码） */
export function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** Uint8Array/string → base64（终端输入编码，兼容多字节字符） */
export function b64encode(s: string): string {
  const bytes = new TextEncoder().encode(s);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}
