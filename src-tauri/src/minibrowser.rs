//! 迷你浏览器后端：配置 / 过滤列表订阅 / 子 WebView / 广告过滤（WebKit Content Blocker）。
//!
//! 目录（config_dir()/minibrowser/）：
//!   ├── minibrowser.json      组件设置（默认主页 / 默认搜索 / 过滤总开关 / 九宫格）
//!   ├── lists/registry.json   列表注册表（内建 + 用户添加）
//!   ├── lists/<id>.txt        ABP 语法列表原文
//!   └── filters/              WebKitUserContentFilterStore 编译产物目录
//!
//! 广告过滤：
//!   · 规则源为 ABP 语法列表，由 `convert_list` 转成 WebKit Content Blocker JSON，
//!     交给 `WebKitUserContentFilterStore.save` 编译缓存；每个 `mb-*` 子 webview 的
//!     UserContentManager 上按固定 id（"combined"）挂同一份编译结果。
//!   · 启动只从 filters/ 的编译缓存加载（`load`，毫秒级），**不自动重编译**；
//!     列表更新与重新编译全是手动操作（设置面板按钮/开关），且都在后台任务里跑：
//!     命令立刻返回快照（compiling=true），编译完 emit `mb-updated` 通知前端；
//!     任何网络/解析失败只记 `error` 字段，不抛给 UI，不影响既有过滤。
//!
//! 安全默认：子 webview 只允许 http/https 导航、拒绝所有权限请求、不接管拖放、
//! 远程 Origin 不持有任何 Tauri capability（ACL 默认拒绝 remote）。

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use tauri::{Emitter, Manager};

use crate::error::{Error, Result};
use crate::settings;

/// 内建 EasyList 快照（首次运行 / 无网络时可用；可被更新覆盖）。
const BUNDLED_EASYLIST: &str = include_str!("../resources/easylist.txt");
/// 单份列表大小上限。
const MAX_LIST_BYTES: usize = 16 * 1024 * 1024;
/// 固定 filter 标识：所有启用列表合并成一份规则集，挂到每个 mb-* webview。
const FILTER_ID: &str = "combined";
/// 子 webview label 前缀（用于筛选/清理）。
pub const VIEW_PREFIX: &str = "mb-";
/// 浏览器 User-Agent（PC 端）：Safari 风格，避免站点按未知内核降级或拒绝。
pub(crate) const UA: &str = "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Safari/605.1.15";
/// 手机端 User-Agent（iPhone Safari），站点据此下发移动版页面。
const UA_MOBILE: &str = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1";

fn ua_for(device_mode: &str) -> &'static str {
    if device_mode == "mobile" { UA_MOBILE } else { UA }
}

/* =========================================================================
 * 数据模型
 * ========================================================================= */

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct SpeedDialItem {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub url: String,
}

/// 每页九宫格的格子数。
const DIAL_PAGE_SIZE: usize = 9;
/// 九宫格最多几页（用户裁定）。
const MAX_DIAL_PAGES: usize = 9;

/// 一组九宫格是否为空页：没有任何带网址的站点（占位/仅标题不算内容）。
fn dial_group_empty(g: &[SpeedDialItem]) -> bool {
    !g.iter().any(|it| !it.url.is_empty())
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MbConfig {
    /// "speedDial" | "url"
    #[serde(default = "default_home_mode")]
    pub home_mode: String,
    #[serde(default)]
    pub home_url: String,
    /// "bing" | "baidu" | "google" | "ddg" | "custom"
    #[serde(default = "default_search_engine")]
    pub search_engine: String,
    #[serde(default = "default_search_template")]
    pub search_template: String,
    #[serde(default = "default_true")]
    pub adblock_enabled: bool,
    /// 九宫格分页：每页最多 9 个站点、最多 9 页；第一页固定存在，其余空页由 normalize 去掉。
    #[serde(default)]
    pub dial_groups: Vec<Vec<SpeedDialItem>>,
    /// 旧版单页九宫格字段（只读兼容）：旧 minibrowser.json 只有 speedDial，
    /// 载入时由 normalize 迁移进 dial_groups 的第一页，此后不再写回磁盘。
    #[serde(rename = "speedDial", default, skip_serializing)]
    pub legacy_speed_dial: Vec<SpeedDialItem>,
    /// 设备模式："pc" | "mobile"（仅影响 User-Agent：手机端让站点下发移动版页面）
    #[serde(default = "default_device_mode")]
    pub device_mode: String,
    /// 九宫格视觉来源："page"（默认，隐藏浏览器截首屏缩略图，无则退化图标）
    ///             | "icon"（只抓站点图标，不下载页面大图 —— 更省流量与时间）
    #[serde(default = "default_dial_visual")]
    pub dial_visual: String,
}

fn default_dial_visual() -> String {
    "page".into()
}

fn default_home_mode() -> String {
    "speedDial".into()
}

fn default_device_mode() -> String {
    "pc".into()
}
fn default_search_engine() -> String {
    "bing".into()
}
fn default_search_template() -> String {
    "https://www.bing.com/search?q={q}".into()
}
fn default_true() -> bool {
    true
}

impl Default for MbConfig {
    fn default() -> Self {
        Self {
            home_mode: default_home_mode(),
            home_url: String::new(),
            search_engine: default_search_engine(),
            search_template: default_search_template(),
            adblock_enabled: true,
            dial_groups: Vec::new(),
            legacy_speed_dial: Vec::new(),
            device_mode: default_device_mode(),
            dial_visual: default_dial_visual(),
        }
    }
}

impl MbConfig {
    pub fn normalize(&mut self) {
        if self.home_mode != "url" {
            self.home_mode = "speedDial".into();
        }
        self.home_url = self.home_url.trim().to_string();
        if !matches!(self.search_engine.as_str(), "bing" | "baidu" | "google" | "ddg" | "custom") {
            self.search_engine = default_search_engine();
        }
        self.search_template = self.search_template.trim().to_string();
        if self.search_template.is_empty() {
            self.search_template = default_search_template();
        }
        if !self.search_template.contains("{q}") {
            self.search_template = default_search_template();
        }
        if !matches!(self.device_mode.as_str(), "pc" | "mobile") {
            self.device_mode = default_device_mode();
        }
        if !matches!(self.dial_visual.as_str(), "page" | "icon") {
            self.dial_visual = default_dial_visual();
        }
        // 九宫格分页：旧版单页 speedDial 迁移为 dialGroups 第 1 页（只迁一次，之后该字段恒空）
        if self.dial_groups.is_empty() && !self.legacy_speed_dial.is_empty() {
            self.dial_groups.push(std::mem::take(&mut self.legacy_speed_dial));
        }
        self.legacy_speed_dial.clear();
        self.dial_groups.truncate(MAX_DIAL_PAGES);
        for g in &mut self.dial_groups {
            g.truncate(DIAL_PAGE_SIZE);
            for it in g.iter_mut() {
                it.title = it.title.trim().to_string();
                it.url = it.url.trim().to_string();
            }
        }
        // 空页裁剪：第一页永远保留；其余页面只要没有带网址的站点就自动去掉（保序）
        let mut i = 1;
        while i < self.dial_groups.len() {
            if dial_group_empty(&self.dial_groups[i]) {
                self.dial_groups.remove(i);
            } else {
                i += 1;
            }
        }
        if self.dial_groups.is_empty() {
            self.dial_groups.push(Vec::new());
        }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MbList {
    pub id: String,
    #[serde(default)]
    pub title: String,
    /// 订阅地址：http(s) URL 或本地文件路径
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub builtin: bool,
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 最近一次内容更新成功时间（秒）
    #[serde(default)]
    pub last_updated: i64,
    /// 最近一次检查时间（秒，含 304 / 失败）
    #[serde(default)]
    pub last_checked: i64,
    #[serde(default)]
    pub etag: String,
    #[serde(default)]
    pub last_modified: String,
    /// 该列表转换出的有效规则数
    #[serde(default)]
    pub rules: u32,
    /// 该列表里被跳过的条数（不支持的语法）
    #[serde(default)]
    pub skipped: u32,
    /// 最近一次更新失败原因（成功后清空）
    #[serde(default)]
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MbFilterStatus {
    pub enabled: bool,
    pub compiled: bool,
    pub rules: u32,
    pub skipped: u32,
    pub error: Option<String>,
    /// 后台正在编译（不阻塞 UI；完成后经 mb-updated 事件刷新为 compiled=true）
    #[serde(default)]
    pub compiling: bool,
}

impl Default for MbFilterStatus {
    fn default() -> Self {
        Self { enabled: true, compiled: false, rules: 0, skipped: 0, error: None, compiling: false }
    }
}

#[derive(Serialize, Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct MbSnapshot {
    pub config: MbConfig,
    pub lists: Vec<MbList>,
    pub filter: MbFilterStatus,
}

#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MbViewState {
    pub url: String,
    pub title: String,
    pub loading: bool,
    pub can_back: bool,
    pub can_forward: bool,
}

/// 站点元信息：页面标题 / 站点图标 / 页面缩略图（均由 `mb_site_meta` 抓取并本地缓存）。
/// icon / thumb 为 data URL；抓不到时为空串，前端回退到字母缩略卡片，不报错。
#[derive(Serialize, Deserialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct MbSiteMeta {
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub icon: String,
    #[serde(default)]
    pub thumb: String,
    /// 抓取成功时间（Unix 秒，0 = 未成功抓过）。「有效缓存」的判据：
    /// 至少有一项内容且 fetched_at > 0 —— 失败/全空的结果不落盘，下次可重试。
    #[serde(default)]
    pub fetched_at: i64,
}

/// 按抓取模式判定「有效缓存」：icon 模式必须真拿到图标才算成功；
/// page 模式任一字段有内容即可（缩略图可选，退化到图标/首字是正常路径）。
/// fetched_at == 0 一律视为无效（失败结果/旧格式）。
fn meta_ok(m: &MbSiteMeta, mode: &str) -> bool {
    if m.fetched_at <= 0 {
        return false;
    }
    if mode == "icon" {
        !m.icon.is_empty()
    } else {
        !m.title.is_empty() || !m.icon.is_empty() || !m.thumb.is_empty()
    }
}

/* =========================================================================
 * 路径与 JSON 读写
 * ========================================================================= */

fn now_secs() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_secs() as i64).unwrap_or(0)
}

fn mb_dir() -> Result<PathBuf> {
    let d = settings::config_dir()?.join("minibrowser");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

fn lists_dir() -> Result<PathBuf> {
    let d = mb_dir()?.join("lists");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

fn filters_dir() -> Result<PathBuf> {
    let d = mb_dir()?.join("filters");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

/// 站点元信息缓存目录（`<hash>.json`，内容为 MbSiteMeta 序列化结果）
fn icons_dir() -> Result<PathBuf> {
    let d = mb_dir()?.join("icons");
    std::fs::create_dir_all(&d)?;
    Ok(d)
}

fn config_path() -> Result<PathBuf> {
    Ok(mb_dir()?.join("minibrowser.json"))
}

fn registry_path() -> Result<PathBuf> {
    Ok(lists_dir()?.join("registry.json"))
}

fn list_path(id: &str) -> Result<PathBuf> {
    // id 只允许 [a-z0-9-]：防路径穿越（写入侧 derive_id 保证，读取侧再校验一次）
    if id.is_empty() || !id.chars().all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-') {
        return Err(Error::msg("非法列表 id"));
    }
    Ok(lists_dir()?.join(format!("{id}.txt")))
}

fn write_atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let tmp = path.with_extension(format!(
        "{}.tmp",
        path.extension().and_then(|e| e.to_str()).unwrap_or("bin")
    ));
    std::fs::write(&tmp, bytes)?;
    settings::set_owner_only(&tmp);
    std::fs::rename(&tmp, path)?;
    Ok(())
}

fn write_json_atomic<T: Serialize>(path: &Path, v: &T) -> Result<()> {
    let s = serde_json::to_string_pretty(v).map_err(|e| Error::msg(format!("序列化失败: {e}")))?;
    write_atomic(path, s.as_bytes())
}

pub fn load_config() -> MbConfig {
    let mut c: MbConfig = config_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    c.normalize();
    c
}

fn save_config(c: &MbConfig) -> Result<()> {
    write_json_atomic(&config_path()?, c)
}

fn load_registry() -> Vec<MbList> {
    registry_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default()
}

fn save_registry(reg: &[MbList]) -> Result<()> {
    write_json_atomic(&registry_path()?, &reg)
}

/* =========================================================================
 * 运行时状态
 * ========================================================================= */

struct MbRuntime {
    /// 当前挂在各 webview 上的 WebKitUserContentFilter*（0 = 无）；仅主线程操作
    filter_ptr: AtomicUsize,
    status: Mutex<MbFilterStatus>,
    /// 后台过滤任务（编译 / 列表更新）在飞标记：去重，防止并发重入
    compiling: AtomicBool,
}

fn rt() -> &'static MbRuntime {
    static R: OnceLock<MbRuntime> = OnceLock::new();
    R.get_or_init(|| MbRuntime {
        filter_ptr: AtomicUsize::new(0),
        status: Mutex::new(MbFilterStatus::default()),
        compiling: AtomicBool::new(false),
    })
}

fn update_lock() -> &'static tokio::sync::Mutex<()> {
    static L: OnceLock<tokio::sync::Mutex<()>> = OnceLock::new();
    L.get_or_init(|| tokio::sync::Mutex::new(()))
}

fn snapshot() -> MbSnapshot {
    let mut st = rt().status.lock().unwrap().clone();
    if st.error.is_none() && st.compiled && !st.enabled {
        st.enabled = false;
    }
    MbSnapshot { config: load_config(), lists: load_registry(), filter: st }
}

/// 首次运行播种：无 easylist 条目时写入内置快照与注册表条目。
fn ensure_seeded() -> Result<()> {
    let mut reg = load_registry();
    if reg.iter().any(|l| l.id == "easylist") {
        return Ok(());
    }
    let p = list_path("easylist")?;
    if !p.exists() {
        write_atomic(&p, BUNDLED_EASYLIST.as_bytes())?;
    }
    let (rules, skipped) = convert_list(BUNDLED_EASYLIST);
    reg.insert(
        0,
        MbList {
            id: "easylist".into(),
            title: "EasyList".into(),
            url: "https://easylist.to/easylist/easylist.txt".into(),
            builtin: true,
            enabled: true,
            last_updated: 0,
            last_checked: 0,
            etag: String::new(),
            last_modified: String::new(),
            rules: rules.len() as u32,
            skipped,
            error: None,
        },
    );
    save_registry(&reg)
}

/* =========================================================================
 * ABP 语法 → WebKit Content Blocker JSON 转换（纯函数，可单测）
 * ========================================================================= */

#[derive(Serialize, Clone, Debug, PartialEq)]
struct MbTrigger {
    #[serde(rename = "url-filter")]
    url_filter: String,
    #[serde(rename = "url-filter-is-case-sensitive", skip_serializing_if = "Option::is_none")]
    case_sensitive: Option<bool>,
    #[serde(rename = "resource-type", skip_serializing_if = "Option::is_none")]
    resource_type: Option<Vec<String>>,
    #[serde(rename = "load-type", skip_serializing_if = "Option::is_none")]
    load_type: Option<Vec<String>>,
    #[serde(rename = "if-domain", skip_serializing_if = "Option::is_none")]
    if_domain: Option<Vec<String>>,
    #[serde(rename = "unless-domain", skip_serializing_if = "Option::is_none")]
    unless_domain: Option<Vec<String>>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
struct MbAction {
    #[serde(rename = "type")]
    kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    selector: Option<String>,
}

#[derive(Serialize, Clone, Debug, PartialEq)]
pub struct MbRule {
    trigger: MbTrigger,
    action: MbAction,
}

impl MbTrigger {
    fn bare(url_filter: String) -> Self {
        Self {
            url_filter,
            case_sensitive: None,
            resource_type: None,
            load_type: None,
            if_domain: None,
            unless_domain: None,
        }
    }
}

/// WebKit 支持的 resource-type 全集（与 ContentExtensionParser 一致）。
const ALL_TYPES: &[&str] = &["document", "image", "style-sheet", "script", "font", "raw", "svg-document", "media", "popup"];

fn abp_type_to_wk(t: &str) -> Option<&'static str> {
    match t {
        "script" => Some("script"),
        "image" => Some("image"),
        "stylesheet" => Some("style-sheet"),
        "subdocument" => Some("document"),
        "xmlhttprequest" => Some("raw"),
        "font" => Some("font"),
        "media" => Some("media"),
        "popup" => Some("popup"),
        "document" => Some("document"),
        "other" | "object" | "ping" | "websocket" | "webrtc" | "csp_report" | "xbl" => None,
        _ => None,
    }
}

fn esc_regex_char(c: char, out: &mut String) {
    if c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '=' | '%' | '~' | ':') {
        out.push(c);
    } else {
        out.push('\\');
        out.push(c);
    }
}

/// 把 ABP 的 URL 模式串片段（`^` / `*` / 末尾 `|` / 字面量）翻译成 WebKit 正则片段。
fn translate_tail(s: &str, out: &mut String) {
    let chars: Vec<char> = s.chars().collect();
    let n = chars.len();
    for (i, &c) in chars.iter().enumerate() {
        match c {
            '^' => out.push_str("[^a-z0-9_.%-]"),
            '*' => out.push_str(".*"),
            '|' => {
                if i == n - 1 {
                    out.push('$');
                } else {
                    out.push_str("\\|");
                }
            }
            _ => esc_regex_char(c, out),
        }
    }
}

/// 返回 None = 该模式含 WebKit url-filter 不支持的字符（非 ASCII）或为空。
fn translate_url_pattern(pat: &str) -> Option<String> {
    if pat.is_empty() || !pat.is_ascii() {
        return None;
    }
    let mut out = String::new();
    if let Some(rest) = pat.strip_prefix("||") {
        // 域名锚：host 段到第一个 '/' '^' '|' 为止；host 内 '*' 视为通配
        let host_end = rest.find(|c| c == '/' || c == '^' || c == '|').unwrap_or(rest.len());
        let host = &rest[..host_end];
        if host.is_empty() {
            return None;
        }
        out.push_str("^https?://([a-z0-9-]+\\.)*");
        for c in host.chars() {
            if c == '*' {
                out.push_str(".*");
            } else {
                esc_regex_char(c, &mut out);
            }
        }
        translate_tail(&rest[host_end..], &mut out);
        return Some(out);
    }
    if let Some(body) = pat.strip_prefix('|') {
        out.push('^');
        translate_tail(body, &mut out);
        return if out.len() > 1 { Some(out) } else { None };
    }
    translate_tail(pat, &mut out);
    if out.is_empty() {
        None
    } else {
        Some(out)
    }
}

/// 元素隐藏选择器里出现这些扩展语法就跳过（WebKit 的 CSS 解析器不认识，整份规则集会编译失败）。
const BAD_SELECTOR_TOKENS: &[&str] = &[
    ":has(", ":not(", ":xpath(", ":has-text(", ":contains(", ":upward(", ":style(", ":-abp-",
    ":matches-css", ":min-text-length", ":watch-attr", ":remove(",
];

fn convert_elemhide(line: &str) -> Option<MbRule> {
    let pos = line.find("##")?;
    let doms = &line[..pos];
    let sel = line[pos + 2..].trim();
    if sel.is_empty() || sel.len() > 4000 {
        return None;
    }
    if BAD_SELECTOR_TOKENS.iter().any(|t| sel.contains(t)) {
        return None;
    }
    let mut if_dom: Vec<String> = Vec::new();
    let mut unless: Vec<String> = Vec::new();
    for d in doms.split(',').map(str::trim).filter(|d| !d.is_empty()) {
        if let Some(neg) = d.strip_prefix('~') {
            let neg = neg.trim();
            if !neg.is_empty() {
                unless.push(format!("*{}", neg.to_ascii_lowercase()));
            }
        } else {
            if_dom.push(format!("*{}", d.to_ascii_lowercase()));
        }
    }
    if !if_dom.is_empty() && !unless.is_empty() {
        return None; // WebKit 一次只允许一种条件
    }
    let mut trig = MbTrigger::bare(".*".into());
    if !if_dom.is_empty() {
        trig.if_domain = Some(if_dom);
    } else if !unless.is_empty() {
        trig.unless_domain = Some(unless);
    }
    Some(MbRule {
        trigger: trig,
        action: MbAction { kind: "css-display-none".into(), selector: Some(sel.to_string()) },
    })
}

struct NetOpts {
    types_pos: Vec<&'static str>,
    types_neg: Vec<&'static str>,
    load_type: Option<&'static str>,
    if_domain: Vec<String>,
    unless_domain: Vec<String>,
    case_sensitive: bool,
}

/// 解析 `$` 后的修饰选项。返回 None = 含不支持选项（整条跳过）。
fn parse_options(opt_str: &str) -> Option<NetOpts> {
    let mut o = NetOpts {
        types_pos: vec![],
        types_neg: vec![],
        load_type: None,
        if_domain: vec![],
        unless_domain: vec![],
        case_sensitive: false,
    };
    if opt_str.is_empty() {
        return Some(o);
    }
    for raw in opt_str.split(',') {
        let tok = raw.trim();
        if tok.is_empty() {
            continue;
        }
        let (neg, name) = match tok.strip_prefix('~') {
            Some(n) => (true, n),
            None => (false, tok),
        };
        let (key, val) = match name.find('=') {
            Some(i) => (&name[..i], Some(&name[i + 1..])),
            None => (name, None),
        };
        match key {
            "script" | "image" | "stylesheet" | "subdocument" | "xmlhttprequest" | "font"
            | "media" | "popup" | "document" => {
                let wk = abp_type_to_wk(key)?;
                if neg {
                    o.types_neg.push(wk);
                } else {
                    o.types_pos.push(wk);
                }
            }
            "third-party" | "3p" => {
                o.load_type = Some(if neg { "first-party" } else { "third-party" });
            }
            "first-party" | "1p" => {
                o.load_type = Some(if neg { "third-party" } else { "first-party" });
            }
            "domain" => {
                let list = val?;
                for d in list.split('|').map(str::trim).filter(|d| !d.is_empty()) {
                    if let Some(n) = d.strip_prefix('~') {
                        if !n.is_empty() {
                            o.unless_domain.push(format!("*{}", n.to_ascii_lowercase()));
                        }
                    } else {
                        o.if_domain.push(format!("*{}", d.to_ascii_lowercase()));
                    }
                }
            }
            "match-case" => {
                o.case_sensitive = true;
            }
            "important" => { /* 顺序语义不影响单条规则 */ }
            // 其余一律视为不支持：宁可漏一条，不可整份规则集编译失败
            _ => return None,
        }
    }
    if !o.if_domain.is_empty() && !o.unless_domain.is_empty() {
        return None;
    }
    Some(o)
}

fn convert_network(line: &str) -> Option<MbRule> {
    let (exception, rest) = match line.strip_prefix("@@") {
        Some(r) => (true, r),
        None => (false, line),
    };
    if rest.is_empty() {
        return None;
    }
    let (body, opts_str) = match rest.rfind('$') {
        Some(i) if i + 1 <= rest.len() => (&rest[..i], &rest[i + 1..]),
        _ => (rest, ""),
    };
    if body.is_empty() {
        return None;
    }
    // /regex/ 规则（ABP 正则语法）不转换
    if body.starts_with('/') && body.len() > 1 && body.ends_with('/') {
        return None;
    }
    let opts = parse_options(opts_str)?;
    let filter = translate_url_pattern(body)?;

    // 资源类型：先算 positive - negative；没有 positive 就「全集 - negative」
    let mut types: Vec<String> = if !opts.types_pos.is_empty() {
        let mut v: Vec<String> = opts.types_pos.iter().map(|s| s.to_string()).collect();
        v.retain(|t| !opts.types_neg.iter().any(|n| n == t));
        v
    } else if !opts.types_neg.is_empty() {
        ALL_TYPES
            .iter()
            .filter(|t| !opts.types_neg.iter().any(|n| n == *t))
            .map(|t| t.to_string())
            .collect()
    } else {
        vec![]
    };
    types.sort();
    types.dedup();

    let mut trig = MbTrigger::bare(filter);
    if opts.case_sensitive {
        trig.case_sensitive = Some(true);
    }
    if !types.is_empty() {
        trig.resource_type = Some(types);
    }
    if let Some(lt) = opts.load_type {
        trig.load_type = Some(vec![lt.to_string()]);
    }
    if !opts.if_domain.is_empty() {
        trig.if_domain = Some(opts.if_domain);
    } else if !opts.unless_domain.is_empty() {
        trig.unless_domain = Some(opts.unless_domain);
    }
    Some(MbRule {
        trigger: trig,
        action: MbAction {
            kind: if exception { "ignore-previous-rules".into() } else { "block".into() },
            selector: None,
        },
    })
}

fn convert_line(line: &str) -> Option<MbRule> {
    let s = line.trim();
    if s.is_empty() || s.starts_with('!') || s.starts_with('[') {
        return None;
    }
    // 元素隐藏例外（#@#）与扩展语法（#?#/#$#）：不支持
    if s.contains("#@#") || s.contains("#?#") || s.contains("#$#") {
        return None;
    }
    if s.contains("##") {
        return convert_elemhide(s);
    }
    convert_network(s)
}

/// 转换整份列表，返回 (规则, 被跳过的非注释行数)。
pub fn convert_list(text: &str) -> (Vec<MbRule>, u32) {
    let mut out = Vec::new();
    let mut skipped = 0u32;
    for line in text.lines() {
        let t = line.trim();
        if t.is_empty() || t.starts_with('!') || t.starts_with('[') {
            continue;
        }
        match convert_line(t) {
            Some(r) => out.push(r),
            None => skipped += 1,
        }
    }
    (out, skipped)
}

/// 合并所有启用列表 → 规则 JSON 串（顺序：block 全部 → ignore 全部 → css 全部，
/// 这样网络例外不会取消元素隐藏）。
fn build_combined(reg: &[MbList]) -> std::result::Result<(String, u32, u32, Vec<(String, u32, u32)>), String> {
    let mut blocks: Vec<MbRule> = Vec::new();
    let mut ignores: Vec<MbRule> = Vec::new();
    let mut hides: Vec<MbRule> = Vec::new();
    let mut per_list: Vec<(String, u32, u32)> = Vec::new();
    let mut skipped_total: u32 = 0;
    for e in reg.iter().filter(|l| l.enabled) {
        let p = list_path(&e.id).map_err(|er| er.to_string())?;
        let text = std::fs::read_to_string(&p)
            .map_err(|er| format!("读取列表「{}」失败: {er}", e.title))?;
        let (rules, skipped) = convert_list(&text);
        let n = rules.len() as u32;
        for r in rules {
            match r.action.kind.as_str() {
                "block" => blocks.push(r),
                "ignore-previous-rules" => ignores.push(r),
                _ => hides.push(r),
            }
        }
        skipped_total += skipped;
        per_list.push((e.id.clone(), n, skipped));
    }
    let total = blocks.len() as u32 + ignores.len() as u32 + hides.len() as u32;
    blocks.extend(ignores);
    blocks.extend(hides);
    let json = serde_json::to_string(&blocks).map_err(|e| e.to_string())?;
    Ok((json, total, skipped_total, per_list))
}

/* =========================================================================
 * 列表抓取（soup3；可在工作线程自有 GMainContext 中同步执行）
 * ========================================================================= */

struct Fetched {
    bytes: Vec<u8>,
    etag: String,
    last_modified: String,
    not_modified: bool,
}

fn fetch_list_blocking(src: &str, etag: &str, lm: &str) -> std::result::Result<Fetched, String> {
    if src.starts_with("http://") || src.starts_with("https://") {
        fetch_list_http(src, etag, lm)
    } else {
        let path = src.strip_prefix("file://").unwrap_or(src);
        let bytes = std::fs::read(path).map_err(|e| format!("读取失败: {e}"))?;
        if bytes.len() > MAX_LIST_BYTES {
            return Err("列表文件过大".into());
        }
        Ok(Fetched { bytes, etag: String::new(), last_modified: String::new(), not_modified: false })
    }
}

/// 在线列表抓取：仅 Linux / WebKitGTK 的 soup3 通路提供。soup3 / glib 是
/// `[target.'cfg(target_os = "linux")'.dependencies]` 里的平台专属依赖，非 Linux
/// 目标上这两个 crate 根本不存在 —— 必须整体 cfg 门控，否则 macOS / Windows 构建
/// 直接编译失败（与本文件广告过滤、UA 切换同一口径：平台不支持时优雅降级）。
#[cfg(target_os = "linux")]
fn fetch_list_http(src: &str, etag: &str, lm: &str) -> std::result::Result<Fetched, String> {
    let ctx = glib::MainContext::new();
    ctx.with_thread_default(|| http_fetch(src, etag, lm))
        .map_err(|e| format!("网络上下文错误: {e}"))?
}

#[cfg(not(target_os = "linux"))]
fn fetch_list_http(_src: &str, _etag: &str, _lm: &str) -> std::result::Result<Fetched, String> {
    Err("当前平台不支持在线列表获取（仅 Linux / WebKitGTK）".into())
}

#[cfg(target_os = "linux")]
fn http_fetch(url: &str, etag: &str, lm: &str) -> std::result::Result<Fetched, String> {
    use soup::prelude::*;
    let session = soup::Session::builder()
        .timeout(25)
        .idle_timeout(25)
        .user_agent(UA)
        .build();
    let msg = soup::Message::new("GET", url).map_err(|e| e.to_string())?;
    if let Some(h) = msg.request_headers() {
        if !etag.is_empty() {
            h.replace("If-None-Match", etag);
        }
        if !lm.is_empty() {
            h.replace("If-Modified-Since", lm);
        }
    }
    let bytes = session
        .send_and_read(&msg, None::<&soup::gio::Cancellable>)
        .map_err(|e| format!("网络错误: {e}"))?;
    let status = msg.status_code();
    let mut new_etag = String::new();
    let mut new_lm = String::new();
    if let Some(h) = msg.response_headers() {
        if let Some(v) = h.one("ETag") {
            new_etag = v.to_string();
        }
        if let Some(v) = h.one("Last-Modified") {
            new_lm = v.to_string();
        }
    }
    if status == 304 {
        return Ok(Fetched {
            bytes: Vec::new(),
            etag: if new_etag.is_empty() { etag.to_string() } else { new_etag },
            last_modified: if new_lm.is_empty() { lm.to_string() } else { new_lm },
            not_modified: true,
        });
    }
    if status != 200 {
        return Err(format!("服务器返回 {status}"));
    }
    let b: &[u8] = &bytes;
    if b.len() > MAX_LIST_BYTES {
        return Err("列表文件过大".into());
    }
    Ok(Fetched { bytes: b.to_vec(), etag: new_etag, last_modified: new_lm, not_modified: false })
}

async fn fetch_list(src: &str, etag: &str, lm: &str) -> std::result::Result<Fetched, String> {
    let s = src.trim().to_string();
    let e = etag.to_string();
    let l = lm.to_string();
    tauri::async_runtime::spawn_blocking(move || fetch_list_blocking(&s, &e, &l))
        .await
        .map_err(|e| format!("抓取任务失败: {e}"))?
}

/* =========================================================================
 * WebKit Content Blocker 编译与挂载（FFI，仅 Linux / WebKitGTK）
 * ========================================================================= */

#[cfg(target_os = "linux")]
mod wk {
    use std::ffi::CString;

    use glib::translate::ToGlibPtr;
    use webkit2gtk::ffi as wkf;

    type SaveCb = Box<dyn FnOnce(Result<usize, String>) + Send>;

    unsafe extern "C" fn on_saved(
        store: *mut std::ffi::c_void,
        res: *mut std::ffi::c_void,
        user_data: *mut std::ffi::c_void,
    ) {
        let cb: SaveCb = Box::from_raw(user_data as *mut SaveCb);
        let mut err: *mut glib::ffi::GError = std::ptr::null_mut();
        let filter = wkf::webkit_user_content_filter_store_save_finish(
            store as *mut wkf::WebKitUserContentFilterStore,
            res as *mut _,
            &mut err,
        );
        let out = if !err.is_null() {
            let msg = std::ffi::CStr::from_ptr((*err).message).to_string_lossy().into_owned();
            glib::ffi::g_error_free(err);
            Err(format!("规则集编译失败: {msg}"))
        } else if filter.is_null() {
            Err("规则集编译失败".into())
        } else {
            Ok(filter as usize)
        };
        cb(out);
    }

    type LoadCb = Box<dyn FnOnce(Result<usize, String>) + Send>;

    unsafe extern "C" fn on_loaded(
        store: *mut std::ffi::c_void,
        res: *mut std::ffi::c_void,
        user_data: *mut std::ffi::c_void,
    ) {
        let cb: LoadCb = Box::from_raw(user_data as *mut LoadCb);
        let mut err: *mut glib::ffi::GError = std::ptr::null_mut();
        let filter = wkf::webkit_user_content_filter_store_load_finish(
            store as *mut wkf::WebKitUserContentFilterStore,
            res as *mut _,
            &mut err,
        );
        let out = if !err.is_null() {
            let msg = std::ffi::CStr::from_ptr((*err).message).to_string_lossy().into_owned();
            glib::ffi::g_error_free(err);
            Err(msg)
        } else if filter.is_null() {
            Err("过滤器缓存缺失".into())
        } else {
            Ok(filter as usize)
        };
        cb(out);
    }

    /// 必须在主线程调用。从 WebKitUserContentFilterStore 的磁盘缓存加载已编译过滤器
    /// （毫秒级；不重新编译）。返回的 usize 是 WebKitUserContentFilter*（调用方持有一个引用）。
    pub fn load_filter_async(
        store_dir: &str,
        identifier: &str,
        cb: impl FnOnce(Result<usize, String>) + Send + 'static,
    ) {
        let Ok(dir_c) = CString::new(store_dir) else { cb(Err("存储路径非法".into())); return };
        let Ok(id_c) = CString::new(identifier) else { cb(Err("标识非法".into())); return };
        let user = Box::into_raw(Box::new(Box::new(cb) as LoadCb)) as *mut std::ffi::c_void;
        unsafe {
            let store = wkf::webkit_user_content_filter_store_new(dir_c.as_ptr());
            if store.is_null() {
                let cb: LoadCb = Box::from_raw(user as *mut LoadCb);
                cb(Err("创建过滤器存储失败".into()));
                return;
            }
            let tramp: unsafe extern "C" fn(
                *mut std::ffi::c_void,
                *mut std::ffi::c_void,
                *mut std::ffi::c_void,
            ) = on_loaded;
            let f = std::mem::transmute::<
                unsafe extern "C" fn(*mut std::ffi::c_void, *mut std::ffi::c_void, *mut std::ffi::c_void),
                _,
            >(tramp);
            wkf::webkit_user_content_filter_store_load(store, id_c.as_ptr(), std::ptr::null_mut(), f, user);
            // 异步操作自己持有 store 引用
            glib::gobject_ffi::g_object_unref(store as *mut _);
        }
    }

    /// 必须在主线程调用。异步编译 `json` 为内容过滤器；完成后在主线程回调。
    /// 返回的 usize 是 WebKitUserContentFilter*（调用方持有一个引用）。
    pub fn save_filter_async(
        store_dir: &str,
        identifier: &str,
        json: Vec<u8>,
        cb: impl FnOnce(Result<usize, String>) + Send + 'static,
    ) {
        let Ok(dir_c) = CString::new(store_dir) else { cb(Err("存储路径非法".into())); return };
        let Ok(id_c) = CString::new(identifier) else { cb(Err("标识非法".into())); return };
        // bytes 随闭包存活到回调结束（save 的 source 参数 transfer-ownership=none）
        let bytes: glib::Bytes = glib::Bytes::from(&json[..]);
        let bytes_keep = bytes.clone();
        let cb_box: SaveCb = Box::new(move |r| {
            drop(bytes_keep);
            cb(r);
        });
        let user = Box::into_raw(Box::new(cb_box)) as *mut std::ffi::c_void;
        unsafe {
            let store = wkf::webkit_user_content_filter_store_new(dir_c.as_ptr());
            if store.is_null() {
                let cb: SaveCb = Box::from_raw(user as *mut SaveCb);
                cb(Err("创建过滤器存储失败".into()));
                return;
            }
            let raw_bytes = ToGlibPtr::<*mut glib::ffi::GBytes>::to_glib_none(&bytes).0;
            let tramp: unsafe extern "C" fn(
                *mut std::ffi::c_void,
                *mut std::ffi::c_void,
                *mut std::ffi::c_void,
            ) = on_saved;
            let f = std::mem::transmute::<
                unsafe extern "C" fn(*mut std::ffi::c_void, *mut std::ffi::c_void, *mut std::ffi::c_void),
                _,
            >(tramp);
            wkf::webkit_user_content_filter_store_save(store, id_c.as_ptr(), raw_bytes, std::ptr::null_mut(), f, user);
            // 异步操作自己持有 store 引用
            glib::gobject_ffi::g_object_unref(store as *mut _);
        }
    }

    /// 把 filter（或 0 = 清空）挂到某个 UserContentManager 上（主线程）。
    pub unsafe fn attach_filter_to_inner(inner: &webkit2gtk::WebView, ptr: usize) {
        use webkit2gtk::WebViewExt;
        let Some(ucm) = inner.user_content_manager() else { return };
        let ucm_ptr: *mut wkf::WebKitUserContentManager = ToGlibPtr::to_glib_none(&ucm).0;
        wkf::webkit_user_content_manager_remove_filter_by_id(
            ucm_ptr,
            b"combined\0".as_ptr() as *const std::ffi::c_char,
        );
        if ptr != 0 {
            let f = wkf::webkit_user_content_filter_ref(ptr as *mut wkf::WebKitUserContentFilter);
            wkf::webkit_user_content_manager_add_filter(ucm_ptr, f);
            wkf::webkit_user_content_filter_unref(f);
        }
    }

    pub unsafe fn unref_filter(ptr: usize) {
        if ptr != 0 {
            wkf::webkit_user_content_filter_unref(ptr as *mut wkf::WebKitUserContentFilter);
        }
    }
}

/// 给指定 label 的 webview（目前只需 mb-*）挂/换过滤器。可从任意线程调用。
#[cfg(target_os = "linux")]
fn apply_filter_to_webview(app: &tauri::AppHandle, label: &str, ptr: usize) {
    if let Some(wv) = app.get_webview(label) {
        let _ = wv.with_webview(move |pw| unsafe {
            let inner = pw.inner();
            wk::attach_filter_to_inner(&inner, ptr);
        });
    }
}

#[cfg(not(target_os = "linux"))]
fn apply_filter_to_webview(_app: &tauri::AppHandle, _label: &str, _ptr: usize) {}

fn clear_filter_on_all(app: &tauri::AppHandle) {
    let old = rt().filter_ptr.swap(0, Ordering::SeqCst);
    let app_c = app.clone();
    let _ = app.run_on_main_thread(move || {
        let labels: Vec<String> = app_c
            .webviews()
            .into_keys()
            .filter(|l| l.starts_with(VIEW_PREFIX))
            .collect();
        for l in labels {
            apply_filter_to_webview(&app_c, &l, 0);
        }
        #[cfg(target_os = "linux")]
        unsafe {
            wk::unref_filter(old);
        }
        #[cfg(not(target_os = "linux"))]
        let _ = old;
    });
}

/// 广播「过滤/列表状态变了」给前端（后台任务完成时用）。
fn emit_updated(app: &tauri::AppHandle) {
    let _ = app.emit("mb-updated", snapshot());
}

/// 从 filters/ 的编译缓存加载已编译过滤器（毫秒级，不重新编译），并挂到所有 mb-* webview。
/// 成功 = 设置 status(compiled=true) 并返回 Ok；缓存缺失/损坏 = Err（调用方决定是否后台重编译）。
#[cfg(target_os = "linux")]
async fn load_cached_filter(app: &tauri::AppHandle) -> std::result::Result<(), String> {
    let dir = filters_dir().map(|d| d.to_string_lossy().into_owned()).map_err(|e| e.to_string())?;
    let (tx, rx) = tokio::sync::oneshot::channel::<std::result::Result<usize, String>>();
    let call = app.run_on_main_thread(move || {
        wk::load_filter_async(&dir, FILTER_ID, move |r| {
            let _ = tx.send(r);
        });
    });
    if let Err(e) = call {
        return Err(format!("调度加载失败: {e}"));
    }
    let ptr = rx.await.map_err(|_| "加载回调丢失".to_string())??;
    let labels: Vec<String> = app
        .webviews()
        .into_keys()
        .filter(|l| l.starts_with(VIEW_PREFIX))
        .collect();
    for l in labels {
        apply_filter_to_webview(app, &l, ptr);
    }
    let old = rt().filter_ptr.swap(ptr, Ordering::SeqCst);
    unsafe {
        if old != 0 {
            wk::unref_filter(old);
        }
    }
    // 规则统计从注册表汇总（上次编译成功时已回写）
    let reg = load_registry();
    let rules: u32 = reg.iter().filter(|l| l.enabled).map(|l| l.rules).sum();
    let skipped: u32 = reg.iter().filter(|l| l.enabled).map(|l| l.skipped).sum();
    *rt().status.lock().unwrap() = MbFilterStatus {
        enabled: true,
        compiled: true,
        rules,
        skipped,
        error: None,
        compiling: false,
    };
    Ok(())
}

#[cfg(not(target_os = "linux"))]
async fn load_cached_filter(_app: &tauri::AppHandle) -> std::result::Result<(), String> {
    Err("仅 Linux / WebKitGTK 支持广告过滤".into())
}

/// 后台过滤任务类型。
#[derive(Clone, Copy, PartialEq)]
enum FilterWork {
    /// 只从编译缓存加载（毫秒级，不重新编译）；缓存缺失/损坏 = 保持「尚未编译」，等用户手动重编译。
    /// 用于：启动（mb_boot）、开关重新打开。
    LoadCacheOnly,
    /// 完整重编译（读列表 → 转 JSON → WebKit 编译 → 落盘 + 挂载）。
    /// 用于：用户手动「重新编译」、列表增删/开关后。
    Rebuild,
}

/// 在后台启动一次过滤任务（**不阻塞调用方/UI**，完成经 mb-updated 通知）。
/// 同一时刻只允许一个后台过滤任务（`rt().compiling` 去重）。
fn spawn_filter_work(app: &tauri::AppHandle, mode: FilterWork) {
    if rt().compiling.swap(true, Ordering::SeqCst) {
        return; // 已有后台任务在跑
    }
    {
        let mut st = rt().status.lock().unwrap();
        st.compiling = true;
    }
    emit_updated(app);
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        {
            let _g = update_lock().lock().await;
            match mode {
                FilterWork::LoadCacheOnly => {
                    let _ = load_cached_filter(&app).await;
                }
                FilterWork::Rebuild => {
                    let _ = rebuild_filter_impl(&app).await;
                }
            }
        }
        rt().compiling.store(false, Ordering::SeqCst);
        rt().status.lock().unwrap().compiling = false;
        emit_updated(&app);
    });
}

async fn rebuild_filter_impl(app: &tauri::AppHandle) -> MbFilterStatus {
    let cfg = load_config();
    if !cfg.adblock_enabled {
        clear_filter_on_all(app);
        let st = MbFilterStatus { enabled: false, compiled: false, rules: 0, skipped: 0, error: None, compiling: false };
        *rt().status.lock().unwrap() = st.clone();
        return st;
    }
    let mut reg = load_registry();
    let (json, total, skipped, per_list) = match build_combined(&reg) {
        Ok(v) => v,
        Err(e) => {
            let st = MbFilterStatus { enabled: true, compiled: false, rules: 0, skipped: 0, error: Some(e), compiling: false };
            *rt().status.lock().unwrap() = st.clone();
            return st;
        }
    };
    if total == 0 {
        clear_filter_on_all(app);
        let st = MbFilterStatus {
            enabled: true,
            compiled: false,
            rules: 0,
            skipped,
            error: Some("没有可用的过滤规则".into()),
            compiling: false,
        };
        *rt().status.lock().unwrap() = st.clone();
        return st;
    }
    // 回写每份列表的规则统计
    if !per_list.is_empty() {
        for l in reg.iter_mut() {
            if let Some((_, r, s)) = per_list.iter().find(|(id, _, _)| id == &l.id) {
                l.rules = *r;
                l.skipped = *s;
            }
        }
        let _ = save_registry(&reg);
    }

    #[cfg(target_os = "linux")]
    let res: std::result::Result<(), String> = {
        let dir = match filters_dir() {
            Ok(d) => d.to_string_lossy().into_owned(),
            Err(e) => return finish_status(Err(e.to_string()), total, skipped),
        };
        let (tx, rx) = tokio::sync::oneshot::channel::<std::result::Result<(), String>>();
        let app_m = app.clone();
        let call = app.run_on_main_thread(move || {
            let app_m2 = app_m.clone();
            wk::save_filter_async(&dir, FILTER_ID, json.into_bytes(), move |r| {
                match r {
                    Ok(ptr) => {
                        let labels: Vec<String> = app_m2
                            .webviews()
                            .into_keys()
                            .filter(|l| l.starts_with(VIEW_PREFIX))
                            .collect();
                        for l in labels {
                            apply_filter_to_webview(&app_m2, &l, ptr);
                        }
                        let old = rt().filter_ptr.swap(ptr, Ordering::SeqCst);
                        if old != 0 {
                            unsafe { wk::unref_filter(old); }
                        }
                        let _ = tx.send(Ok(()));
                    }
                    Err(e) => {
                        let _ = tx.send(Err(e));
                    }
                }
            });
        });
        if let Err(e) = call {
            Err(format!("调度编译失败: {e}"))
        } else {
            rx.await.unwrap_or_else(|_| Err("编译回调丢失".into()))
        }
    };

    #[cfg(not(target_os = "linux"))]
    let res: std::result::Result<(), String> = Err("仅 Linux/WebKitGTK 支持广告过滤".into());

    finish_status(res, total, skipped)
}

fn finish_status(res: std::result::Result<(), String>, total: u32, skipped: u32) -> MbFilterStatus {
    let st = match res {
        Ok(()) => MbFilterStatus { enabled: true, compiled: true, rules: total, skipped, error: None, compiling: false },
        Err(e) => MbFilterStatus { enabled: true, compiled: false, rules: 0, skipped, error: Some(e), compiling: false },
    };
    *rt().status.lock().unwrap() = st.clone();
    st
}

/* =========================================================================
 * 列表更新（仅手动：设置面板「立即更新」）
 * ========================================================================= */

/// 手动更新全部启用的列表（由 `mb_lists_update` 在后台调起）。
/// 拉取成功且内容变化时才重编译；没有变化则不动编译缓存。
async fn update_lists_impl(app: &tauri::AppHandle, _force: bool) {
    let mut reg = load_registry();
    let now = now_secs();
    let mut any_checked = false;
    let mut content_changed = false;
    for entry in reg.iter_mut() {
        if !entry.enabled {
            continue;
        }
        any_checked = true;
        match fetch_list(&entry.url, &entry.etag, &entry.last_modified).await {
            Ok(f) if f.not_modified => {
                entry.last_checked = now;
                entry.error = None;
            }
            Ok(f) => {
                let text = String::from_utf8_lossy(&f.bytes).to_string();
                let (rules, skipped) = convert_list(&text);
                if rules.is_empty() {
                    entry.last_checked = now;
                    entry.error = Some("列表内容无效（没有可用规则）".into());
                } else {
                    match list_path(&entry.id).and_then(|p| write_atomic(&p, text.as_bytes())) {
                        Ok(()) => {
                            entry.last_checked = now;
                            entry.last_updated = now;
                            if !f.etag.is_empty() {
                                entry.etag = f.etag;
                            }
                            if !f.last_modified.is_empty() {
                                entry.last_modified = f.last_modified;
                            }
                            entry.rules = rules.len() as u32;
                            entry.skipped = skipped;
                            entry.error = None;
                            content_changed = true;
                        }
                        Err(e) => {
                            entry.last_checked = now;
                            entry.error = Some(format!("写入失败: {e}"));
                        }
                    }
                }
            }
            Err(e) => {
                entry.last_checked = now;
                entry.error = Some(e);
            }
        }
    }
    if any_checked {
        let _ = save_registry(&reg);
    }
    if content_changed {
        let _ = rebuild_filter_impl(app).await;
    }
}

/* =========================================================================
 * Tauri 命令：配置 / 列表 / 状态
 * ========================================================================= */

#[tauri::command]
pub async fn mb_boot(app: tauri::AppHandle) -> Result<MbSnapshot> {
    let _g = update_lock().lock().await;
    ensure_seeded()?;
    // 启动即清一次：清掉 og:image 时代的 *-page.json 残留，并把缓存文件数钳回上限
    prune_meta_cache();
    // 广告过滤：**只从编译缓存加载（毫秒级），绝不阻塞、也绝不自动重编译**。
    // ① 已加载过（本进程）直接返回；② 有缓存 → 后台 load（2ms 级，完成后 emit mb-updated）；
    // ③ 缓存缺失/损坏 → 保持「尚未编译」，由用户手动点「重新编译」。
    let cfg = load_config();
    let loaded = rt().status.lock().unwrap().compiled;
    if cfg.adblock_enabled && !loaded {
        spawn_filter_work(&app, FilterWork::LoadCacheOnly);
    }
    Ok(snapshot())
}

/// 切换设备模式后：更新已存在子 webview 的 User-Agent 并重载，使站点立即下发对应版本页面。
fn apply_ua_to_views(app: &tauri::AppHandle, ua: &'static str) {
    #[cfg(target_os = "linux")]
    {
        let labels: Vec<String> = app
            .webviews()
            .into_keys()
            .filter(|l| l.starts_with(VIEW_PREFIX))
            .collect();
        for l in labels {
            if let Some(wv) = app.get_webview(&l) {
                let _ = wv.with_webview(move |pw| {
                    use webkit2gtk::{SettingsExt, WebViewExt};
                    let inner = pw.inner();
                    if let Some(s) = inner.settings() {
                        s.set_user_agent(Some(ua));
                    }
                    inner.reload();
                });
            }
        }
    }
    #[cfg(not(target_os = "linux"))]
    let _ = (app, ua);
}

#[tauri::command]
pub async fn mb_config_set(app: tauri::AppHandle, mut config: MbConfig) -> Result<MbSnapshot> {
    let _g = update_lock().lock().await;
    config.normalize();
    let prev = load_config();
    save_config(&config)?;
    if prev.adblock_enabled != config.adblock_enabled {
        if config.adblock_enabled {
            // 重新打开：只从编译缓存加载（毫秒级，不重编译、不阻塞）
            spawn_filter_work(&app, FilterWork::LoadCacheOnly);
        } else {
            // 关闭：立刻摘掉过滤器（廉价），状态直接置为未启用
            clear_filter_on_all(&app);
            let st = MbFilterStatus { enabled: false, compiled: false, rules: 0, skipped: 0, error: None, compiling: false };
            *rt().status.lock().unwrap() = st;
        }
    }
    if prev.device_mode != config.device_mode {
        apply_ua_to_views(&app, ua_for(&config.device_mode));
    }
    Ok(snapshot())
}

#[tauri::command]
pub async fn mb_list_add(app: tauri::AppHandle, source: String) -> Result<MbSnapshot> {
    let _g = update_lock().lock().await;
    let src = source.trim().to_string();
    if src.is_empty() {
        return Err(Error::msg("请输入列表地址或文件路径"));
    }
    let fetched = fetch_list(&src, "", "").await.map_err(Error::msg)?;
    if fetched.not_modified {
        return Err(Error::msg("无效响应"));
    }
    let text = String::from_utf8_lossy(&fetched.bytes).to_string();
    let (rules, skipped) = convert_list(&text);
    if rules.is_empty() {
        return Err(Error::msg("列表中没有可用规则（不是有效的 ABP 列表）"));
    }
    let mut reg = load_registry();
    let id = derive_id(&src, &reg);
    let title = parse_list_title(&text).unwrap_or_else(|| derive_title(&src));
    write_atomic(&list_path(&id)?, text.as_bytes())?;
    let now = now_secs();
    reg.push(MbList {
        id,
        title,
        url: src,
        builtin: false,
        enabled: true,
        last_updated: now,
        last_checked: now,
        etag: fetched.etag,
        last_modified: fetched.last_modified,
        rules: rules.len() as u32,
        skipped,
        error: None,
    });
    save_registry(&reg)?;
    // 列表变了 → 后台重编译（不阻塞 UI；完成经 mb-updated 通知）
    spawn_filter_work(&app, FilterWork::Rebuild);
    Ok(snapshot())
}

#[tauri::command]
pub async fn mb_list_remove(app: tauri::AppHandle, id: String) -> Result<MbSnapshot> {
    let _g = update_lock().lock().await;
    let mut reg = load_registry();
    let Some(idx) = reg.iter().position(|l| l.id == id) else {
        return Ok(snapshot());
    };
    if reg[idx].builtin {
        return Err(Error::msg("内建列表不可删除"));
    }
    reg.remove(idx);
    if let Ok(p) = list_path(&id) {
        let _ = std::fs::remove_file(p);
    }
    save_registry(&reg)?;
    spawn_filter_work(&app, FilterWork::Rebuild);
    Ok(snapshot())
}

#[tauri::command]
pub async fn mb_list_toggle(app: tauri::AppHandle, id: String, enabled: bool) -> Result<MbSnapshot> {
    let _g = update_lock().lock().await;
    let mut reg = load_registry();
    let Some(e) = reg.iter_mut().find(|l| l.id == id) else {
        return Ok(snapshot());
    };
    e.enabled = enabled;
    save_registry(&reg)?;
    spawn_filter_work(&app, FilterWork::Rebuild);
    Ok(snapshot())
}

#[tauri::command]
pub async fn mb_lists_update(app: tauri::AppHandle, force: bool) -> Result<MbSnapshot> {
    // 手动「立即更新」：后台拉取+必要时重编译，命令立刻返回（不阻塞 UI）
    if rt().compiling.swap(true, Ordering::SeqCst) {
        return Ok(snapshot()); // 已有后台任务在跑
    }
    rt().status.lock().unwrap().compiling = true;
    emit_updated(&app);
    let app_bg = app.clone();
    tauri::async_runtime::spawn(async move {
        {
            let _g = update_lock().lock().await;
            update_lists_impl(&app_bg, force).await;
        }
        rt().compiling.store(false, Ordering::SeqCst);
        rt().status.lock().unwrap().compiling = false;
        emit_updated(&app_bg);
    });
    Ok(snapshot())
}

#[tauri::command]
pub async fn mb_filter_rebuild(app: tauri::AppHandle) -> Result<MbSnapshot> {
    // 手动「重新编译」：后台完整编译，立刻返回
    spawn_filter_work(&app, FilterWork::Rebuild);
    Ok(snapshot())
}

fn derive_id(src: &str, reg: &[MbList]) -> String {
    let base = if let Ok(u) = tauri::Url::parse(src) {
        if matches!(u.scheme(), "http" | "https") {
            u.host_str().unwrap_or("list").to_string()
        } else {
            "list".into()
        }
    } else {
        Path::new(src)
            .file_stem()
            .and_then(|s| s.to_str())
            .unwrap_or("list")
            .to_string()
    };
    let mut clean: String = base
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c.to_ascii_lowercase() } else { '-' })
        .collect();
    while clean.contains("--") {
        clean = clean.replace("--", "-");
    }
    let mut clean = clean.trim_matches('-').to_string();
    if clean.is_empty() {
        clean = "list".into();
    }
    clean.truncate(24);
    let mut id = clean.clone();
    let mut i = 2;
    while reg.iter().any(|l| l.id == id) {
        id = format!("{clean}-{i}");
        i += 1;
    }
    id
}

fn derive_title(src: &str) -> String {
    if let Ok(u) = tauri::Url::parse(src) {
        if let Some(h) = u.host_str() {
            return h.to_string();
        }
    }
    Path::new(src)
        .file_stem()
        .and_then(|s| s.to_str())
        .unwrap_or(src)
        .to_string()
}

fn parse_list_title(text: &str) -> Option<String> {
    for line in text.lines().take(60) {
        let t = line.trim();
        if let Some(rest) = t.strip_prefix('!') {
            let r = rest.trim();
            if let Some(v) = r.strip_prefix("Title:") {
                let v = v.trim();
                if !v.is_empty() {
                    return Some(v.to_string());
                }
            }
        }
    }
    None
}

/* =========================================================================
 * 站点元信息（快速拨号缩略图 / 标题）：HTTP 抓取 + 本地缓存
 * ========================================================================= */

fn meta_cache_key(url: &str) -> String {
    use std::hash::{Hash, Hasher};
    let mut h = std::collections::hash_map::DefaultHasher::new();
    url.hash(&mut h);
    format!("{:016x}", h.finish())
}

/// 缓存文件名里的模式分片：icon 模式沿用 `icon`；page 模式（页面缩略图）用 `shot`。
/// page 模式的 thumb 已从「og:image」改为「WebKit 真实首屏截图」，换分片名让旧的
/// `<hash>-page.json`（内含 og:image 横幅，多数不是页面预览）自然失效，不做一次性迁移。
fn meta_cache_tag(mode: &str) -> &'static str {
    if mode == "icon" { "icon" } else { "shot" }
}

/// 缓存键：url 的哈希 + 抓取模式分片（"icon" / "shot"）。
fn meta_cache_path(url: &str, mode: &str) -> Result<PathBuf> {
    Ok(icons_dir()?.join(format!("{}-{}.json", meta_cache_key(url), meta_cache_tag(mode))))
}

/// 读缓存：只有「有效缓存」才算命中（见 `meta_ok`）。
/// 文件损坏、fetched_at=0、或内容全空（旧版失败不落盘、但旧缓存可能为空）→ None，
/// 调用方据此重新抓取。
fn load_cached_meta(url: &str, mode: &str) -> Option<MbSiteMeta> {
    // 旧版只有 `<hash>.json`（无模式后缀，内容即 page 模式的完整结果）：
    // 仅 icon 模式回落读旧文件（icon 语义未变）；page 模式（shot）的 thumb 语义
    // 已改为真实首屏截图，旧缓存不可复用，也不回落。
    let new_path = meta_cache_path(url, mode).ok()?;
    let p = if new_path.exists() {
        new_path
    } else if mode == "icon" {
        let old = icons_dir().ok()?.join(format!("{}.json", meta_cache_key(url)));
        if old.exists() { old } else { return None }
    } else {
        return None
    };
    let t = std::fs::read_to_string(&p).ok()?;
    let mut m: MbSiteMeta = serde_json::from_str(&t).ok()?;
    // 旧缓存（fetched_at 字段缺失=0）若已有内容：视为有效并补时间戳，避免升级后全量重抓
    if m.fetched_at == 0 && (!m.title.is_empty() || !m.icon.is_empty() || !m.thumb.is_empty()) {
        m.fetched_at = now_secs();
    }
    if meta_ok(&m, mode) { Some(m) } else { None }
}

/// 站点元信息缓存的文件数上限。九宫格最多 9 个站点 × 2 文件（shot/icon）= 18，
/// 余量留给换站点；上限把 icons/ 的总体积钉死（每文件约 10–90KB，64 个 ≤ ~6MB）。
const META_CACHE_MAX_FILES: usize = 64;

/// 清理 icons/ 目录：① 删除已废弃的 `*-page.json`（og:image 时代产物，已无读取方）；
/// ② 文件数超上限时按 mtime 从旧到新删除，保留最新 `META_CACHE_MAX_FILES` 个。
fn prune_meta_cache() {
    if let Ok(dir) = icons_dir() {
        prune_meta_cache_in(&dir, META_CACHE_MAX_FILES);
    }
}

/// `prune_meta_cache` 的实际逻辑（目录作参数，供单测注入临时目录）。
fn prune_meta_cache_in(dir: &Path, max: usize) {
    let Ok(rd) = std::fs::read_dir(dir) else { return };
    let mut kept: Vec<(std::time::SystemTime, PathBuf)> = Vec::new();
    for e in rd.flatten() {
        let p = e.path();
        let Some(name) = p.file_name().and_then(|n| n.to_str()) else { continue };
        if !name.ends_with(".json") {
            continue;
        }
        if name.ends_with("-page.json") {
            let _ = std::fs::remove_file(&p);
            continue;
        }
        let mt = e
            .metadata()
            .and_then(|m| m.modified())
            .unwrap_or(std::time::SystemTime::UNIX_EPOCH);
        kept.push((mt, p));
    }
    if kept.len() <= max {
        return;
    }
    // 新 → 旧，超出上限的旧文件删掉
    kept.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, p) in kept.into_iter().skip(max) {
        let _ = std::fs::remove_file(&p);
    }
}

/// 只把「有效结果」落盘：抓取失败（内容为空）不写盘，下次还有机会重试。
/// page 模式另有门槛：首屏截图（thumb）没截到就不落盘 —— 否则一次超时会把
/// 「无图」钉死在缓存里，连重启都不再重试；本次仍照常返回 title/icon 供 UI 回退。
fn save_cached_meta(url: &str, mode: &str, meta: &MbSiteMeta) {
    if !meta_ok(meta, mode) {
        return;
    }
    if mode == "page" && meta.thumb.is_empty() {
        return;
    }
    if let Ok(p) = meta_cache_path(url, mode) {
        if write_json_atomic(&p, meta).is_ok() {
            // 每次写入后清一次：废弃 page 缓存 + 超上限的旧文件，缓存体积有界
            prune_meta_cache();
        }
    }
}

/// 限长 HTTP GET（soup3，仅 Linux / WebKitGTK）。非 200 或超限返回 Err。
#[cfg(target_os = "linux")]
fn http_get_bytes(url: &str, limit: usize, ua: &str) -> std::result::Result<Vec<u8>, String> {
    use soup::prelude::*;
    let ctx = glib::MainContext::new();
    ctx.with_thread_default(|| {
        let session = soup::Session::builder()
            .timeout(15)
            .idle_timeout(15)
            .user_agent(ua)
            .build();
        let msg = soup::Message::new("GET", url).map_err(|e| e.to_string())?;
        let bytes = session
            .send_and_read(&msg, None::<&soup::gio::Cancellable>)
            .map_err(|e| format!("网络错误: {e}"))?;
        let status = msg.status_code();
        if status != 200 {
            return Err(format!("服务器返回 {status}"));
        }
        let b: &[u8] = &bytes;
        if b.len() > limit {
            return Err("响应过大".into());
        }
        Ok(b.to_vec())
    })
    .map_err(|e| format!("网络上下文错误: {e}"))?
}

/// 非 Linux 兜底：soup3 是 Linux 平台专属依赖，站点元信息抓取（图标/缩略图）
/// 在 macOS / Windows 上优雅降级为「空结果」（前端回退首字圆标），不阻塞构建。
#[cfg(not(target_os = "linux"))]
fn http_get_bytes(_url: &str, _limit: usize, _ua: &str) -> std::result::Result<Vec<u8>, String> {
    Err("当前平台不支持站点元信息抓取".into())
}

fn decode_entities(s: &str) -> String {
    s.replace("&amp;", "&")
        .replace("&lt;", "<")
        .replace("&gt;", ">")
        .replace("&quot;", "\"")
        .replace("&#39;", "'")
        .replace("&#x27;", "'")
}

/// 解析一个标签内的属性（属性值保留原大小写，属性名转小写）。
fn parse_attrs(tag: &str) -> Vec<(String, String)> {
    let b = tag.as_bytes();
    let mut i = 0;
    // 跳过 `<` 和标签名
    while i < b.len() && b[i] != b' ' && b[i] != b'\t' && b[i] != b'\n' && b[i] != b'\r' && b[i] != b'>' {
        i += 1;
    }
    let mut out = Vec::new();
    while i < b.len() {
        while i < b.len() && (b[i].is_ascii_whitespace() || b[i] == b'>' || b[i] == b'/') {
            i += 1;
        }
        if i >= b.len() {
            break;
        }
        let start = i;
        while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'=' && b[i] != b'>' && b[i] != b'/' {
            i += 1;
        }
        let name = String::from_utf8_lossy(&b[start..i]).to_ascii_lowercase();
        while i < b.len() && b[i].is_ascii_whitespace() {
            i += 1;
        }
        let mut val = String::new();
        if i < b.len() && b[i] == b'=' {
            i += 1;
            while i < b.len() && b[i].is_ascii_whitespace() {
                i += 1;
            }
            if i < b.len() && (b[i] == b'"' || b[i] == b'\'') {
                let q = b[i];
                i += 1;
                let vs = i;
                while i < b.len() && b[i] != q {
                    i += 1;
                }
                val = String::from_utf8_lossy(&b[vs..i]).into_owned();
                if i < b.len() {
                    i += 1;
                }
            } else {
                let vs = i;
                while i < b.len() && !b[i].is_ascii_whitespace() && b[i] != b'>' {
                    i += 1;
                }
                val = String::from_utf8_lossy(&b[vs..i]).into_owned();
            }
        }
        if !name.is_empty() {
            out.push((name, decode_entities(&val)));
        }
    }
    out
}

/// 按名取标签：`<meta ...>` / `<link ...>` 等。`low` 必须是 `html` 的 ASCII 小写副本（字节偏移一致）。
fn tag_attrs(html: &str, low: &str, tag: &str) -> Vec<Vec<(String, String)>> {
    let mut out = Vec::new();
    let needle = format!("<{tag}");
    let lb = low.as_bytes();
    let mut from = 0usize;
    while let Some(i) = low[from..].find(&needle) {
        let start = from + i;
        let after = start + needle.len();
        if after < lb.len() && !(lb[after].is_ascii_whitespace() || lb[after] == b'>') {
            from = after;
            continue;
        }
        let mut j = after;
        while j < lb.len() && lb[j] != b'>' {
            j += 1;
        }
        if j >= lb.len() {
            break;
        }
        out.push(parse_attrs(&html[start..=j]));
        from = j + 1;
    }
    out
}

fn extract_title(html: &str, low: &str) -> Option<String> {
    let s = low.find("<title")?;
    let rest = &low[s..];
    let gt = rest.find('>')? + s + 1;
    let end = low[gt..].find("</title>")? + gt;
    let t = decode_entities(html[gt..end].trim());
    if t.is_empty() { None } else { Some(t) }
}

fn sniff_image_mime(b: &[u8]) -> Option<&'static str> {
    if b.starts_with(b"\x89PNG\r\n\x1a\n") {
        Some("image/png")
    } else if b.starts_with(&[0xFF, 0xD8, 0xFF]) {
        Some("image/jpeg")
    } else if b.starts_with(b"GIF87a") || b.starts_with(b"GIF89a") {
        Some("image/gif")
    } else if b.len() > 12 && b.starts_with(b"RIFF") && &b[8..12] == b"WEBP" {
        Some("image/webp")
    } else if b.starts_with(&[0, 0, 1, 0]) {
        Some("image/x-icon")
    } else if b.len() > 32 {
        let s = String::from_utf8_lossy(&b[..b.len().min(256)]);
        if s.contains("<svg") {
            Some("image/svg+xml")
        } else {
            None
        }
    } else {
        None
    }
}

fn fetch_image_data_url(url: &str) -> Option<String> {
    use base64::Engine as _;
    let bytes = http_get_bytes(url, 600 * 1024, UA).ok()?;
    if bytes.is_empty() {
        return None;
    }
    let mime = sniff_image_mime(&bytes)?;
    Some(format!(
        "data:{mime};base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}

/// 从 webmanifest 的 icons 里挑最大的一个（解析失败返回 None）。
fn icon_from_manifest(manifest_url: &str) -> Option<String> {
    let bytes = http_get_bytes(manifest_url, 128 * 1024, UA).ok()?;
    let v: serde_json::Value = serde_json::from_slice(&bytes).ok()?;
    let arr = v.get("icons")?.as_array()?;
    let base = tauri::Url::parse(manifest_url).ok()?;
    let mut best: Option<(i64, String)> = None;
    for it in arr {
        let Some(src) = it.get("src").and_then(|s| s.as_str()) else { continue };
        let Ok(u) = base.join(src.trim()) else { continue };
        let score = it
            .get("sizes")
            .and_then(|s| s.as_str())
            .unwrap_or("")
            .split_whitespace()
            .filter_map(|sz| sz.split('x').next().and_then(|n| n.parse::<i64>().ok()))
            .max()
            .unwrap_or(0);
        match &best {
            Some((bs, _)) if *bs >= score => {}
            _ => best = Some((score, u.to_string())),
        }
    }
    best.map(|(_, u)| u)
}

/// 抓取一个站点的元信息：title / icon(data URL)。
/// 任何一步失败都只是该字段为空，不报错。
///
/// 页面缩略图（thumb）不在这里抓：它由 `capture_page_thumb` 用隐藏 WebKitGTK 页面
/// 截取真实首屏（og:image 多是横幅 logo，不是页面预览）。
fn fetch_site_meta_blocking(url: &str) -> MbSiteMeta {
    let mut meta = MbSiteMeta::default();
    let Ok(html_bytes) = http_get_bytes(url, 512 * 1024, UA) else {
        return meta;
    };
    let html = String::from_utf8_lossy(&html_bytes).into_owned();
    let low = html.to_ascii_lowercase();
    meta.title = extract_title(&html, &low).unwrap_or_default();

    let base = tauri::Url::parse(url).ok();
    let resolve = |h: &str| -> Option<String> {
        let h = h.trim();
        if h.is_empty() {
            return None;
        }
        base.as_ref().and_then(|b| b.join(h).ok()).map(|u| u.to_string())
    };

    let mut icon_candidates: Vec<String> = Vec::new();
    let mut manifest_url: Option<String> = None;

    for attrs in tag_attrs(&html, &low, "meta") {
        let get = |k: &str| attrs.iter().find(|(n, _)| n.as_str() == k).map(|(_, v)| v.as_str());
        let key = get("property").or_else(|| get("name")).unwrap_or("").to_ascii_lowercase();
        if icon_candidates.is_empty() && key == "msapplication-tileimage" {
            if let Some(c) = get("content") {
                if let Some(u) = resolve(c) {
                    icon_candidates.push(u);
                }
            }
        }
    }
    for attrs in tag_attrs(&html, &low, "link") {
        let get = |k: &str| attrs.iter().find(|(n, _)| n.as_str() == k).map(|(_, v)| v.as_str());
        let rel = get("rel").unwrap_or("").to_ascii_lowercase();
        let href = get("href");
        let toks: Vec<&str> = rel.split_whitespace().collect();
        if toks.iter().any(|r| *r == "icon" || *r == "apple-touch-icon" || *r == "apple-touch-icon-precomposed") {
            if let Some(h) = href {
                if let Some(u) = resolve(h) {
                    icon_candidates.push(u);
                }
            }
        } else if toks.iter().any(|r| *r == "manifest") {
            if let Some(h) = href {
                manifest_url = resolve(h);
            }
        }
    }

    // 优先 apple-touch-icon（高分辨率），再普通 icon，再 manifest，最后 /favicon.ico
    icon_candidates.sort_by_key(|u| if u.contains("apple-touch-icon") { 0 } else { 1 });
    for u in icon_candidates {
        if let Some(d) = fetch_image_data_url(&u) {
            meta.icon = d;
            break;
        }
    }
    if meta.icon.is_empty() {
        if let Some(mu) = manifest_url {
            if let Some(iu) = icon_from_manifest(&mu) {
                if let Some(d) = fetch_image_data_url(&iu) {
                    meta.icon = d;
                }
            }
        }
    }
    if meta.icon.is_empty() {
        if let Some(u) = resolve("/favicon.ico") {
            if let Some(d) = fetch_image_data_url(&u) {
                meta.icon = d;
            }
        }
    }
    meta
}

/// 页面截图并发上限：九宫格 9 个站点同时触发时，最多 2 个隐藏 WebView 同时渲染
/// （每个 WebView 都有自己的 WebProcess，并发太多瞬时内存/CPU 尖峰明显）。
/// 仅 Linux 用到（capture_page_thumb 的 Linux 分支），非 Linux 加门控避免 dead_code 警告。
#[cfg(target_os = "linux")]
fn shot_slots() -> &'static tokio::sync::Semaphore {
    static S: OnceLock<tokio::sync::Semaphore> = OnceLock::new();
    S.get_or_init(|| tokio::sync::Semaphore::const_new(2))
}

/// Linux：在主线程用离屏（OffscreenWindow）WebKitGTK 页面截取首屏，异步回调 data URL。
/// 非 Linux：直接回调 None（`mbthumb` 仅 Linux 编译）。
#[cfg(target_os = "linux")]
async fn capture_page_thumb(app: &tauri::AppHandle, url: String) -> Option<String> {
    // 并发闸门：排队等一个截图名额（持到截图完成）
    let _permit = shot_slots().acquire().await.ok()?;
    let (tx, rx) = tokio::sync::oneshot::channel::<Option<String>>();
    let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
    let ua = ua_for(&load_config().device_mode);
    // 共享上下文：主 WebView 的 WebContext 与所有 mb-* 浏览 WebView 是同一个
    // （共用 data_directory = 应用数据目录），cookie / localStorage / 站点存储共享。
    // 截图 WebView 挂在同一上下文上 → 截到的是用户已登录的页面，而不是空白会话的登录页。
    // WebContext 是 !Send 的 GTK 对象，取用与建视图必须在同一次主线程回调里完成：
    // with_webview 本身就是把闭包投递到 GTK 主线程执行。
    let dispatch = match app.get_webview("main") {
        Some(mwv) => mwv.with_webview(move |pw| {
            use webkit2gtk::WebViewExt;
            let ctx = pw.inner().context();
            crate::mbthumb::start_shot(&url, &ua, ctx.as_ref(), move |res| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(res);
                }
            });
        }),
        None => app.run_on_main_thread(move || {
            // 拿不到主 WebView（异常路径）：退回 ephemeral 空白上下文，照常截但不带登录态
            crate::mbthumb::start_shot(&url, &ua, None, move |res| {
                if let Some(tx) = tx.lock().unwrap().take() {
                    let _ = tx.send(res);
                }
            });
        }),
    };
    if dispatch.is_err() {
        return None;
    }
    // 兜底超时略长于 mbthumb 内部总超时（12s），正常情况由它自己回调 None
    tokio::time::timeout(std::time::Duration::from_secs(16), rx)
        .await
        .ok()
        .and_then(|r| r.ok())
        .flatten()
}

#[cfg(not(target_os = "linux"))]
async fn capture_page_thumb(_app: &tauri::AppHandle, _url: String) -> Option<String> {
    None
}

/// 抓取 / 读取站点元信息。
///
/// `mode`:  "page"（默认）= title + 图标 + 页面首屏缩略图（真实渲染截图）；"icon" = 只抓图标。
/// `force`: true = 跳过缓存重新抓取（用户在九宫格点刷新）。
///
/// 缓存策略（用户裁定）：
///   · 命中「有效缓存」（见 `meta_ok`）直接返回，**不重新抓取**；
///   · 只有缓存缺失 / 无效（上次抓取失败、全空）/ `force` 时才真正出网；
///   · 抓取失败不落盘（避免失败结果把缓存钉死，下次仍可重试）。
#[tauri::command]
pub async fn mb_site_meta(
    app: tauri::AppHandle,
    url: String,
    mode: Option<String>,
    force: Option<bool>,
) -> Result<MbSiteMeta> {
    let u = parse_url(&url)?;
    let key = u.to_string();
    let m = if mode.as_deref() == Some("icon") { "icon" } else { "page" };
    if !force.unwrap_or(false) {
        if let Some(hit) = load_cached_meta(&key, m) {
            return Ok(hit);
        }
    }
    let k2 = key.clone();
    let mut meta = tauri::async_runtime::spawn_blocking(move || fetch_site_meta_blocking(&k2))
        .await
        .map_err(|e| Error::msg(format!("抓取任务失败: {e}")))?;
    meta.fetched_at = now_secs();
    // page 模式：页面缩略图 = 隐藏 WebKitGTK 视图截取的真实首屏（取代 og:image）
    if m == "page" && meta.thumb.is_empty() {
        if let Some(shot) = capture_page_thumb(&app, key.clone()).await {
            meta.thumb = shot;
        }
    }
    if !meta_ok(&meta, m) {
        // 失败：不落盘；若是 force 刷新失败，回退到旧缓存（有的话），避免把已有图标刷没。
        // 返回空 meta（fetched_at=0）时前端会标记为「失败」，下次仍可重试。
        if let Some(old) = load_cached_meta(&key, m) {
            return Ok(old);
        }
        meta.fetched_at = 0;
        return Ok(meta);
    }
    save_cached_meta(&key, m, &meta);
    Ok(meta)
}

/* =========================================================================
 * Tauri 命令：子 WebView
 * ========================================================================= */

fn view_label(id: &str) -> String {
    format!("{VIEW_PREFIX}{id}")
}

fn parse_url(input: &str) -> Result<tauri::Url> {
    let s = input.trim();
    if s.is_empty() {
        return Err(Error::msg("网址为空"));
    }
    let with_scheme = if s.contains("://") { s.to_string() } else { format!("https://{s}") };
    let u = tauri::Url::parse(&with_scheme).map_err(|e| Error::msg(format!("无效网址: {e}")))?;
    match u.scheme() {
        "http" | "https" => Ok(u),
        _ => Err(Error::msg("仅支持 http/https 网址")),
    }
}

#[tauri::command]
pub async fn mb_view_create(
    app: tauri::AppHandle,
    id: String,
    url: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<()> {
    let label = view_label(&id);
    if app.get_webview(&label).is_some() {
        return Ok(());
    }
    let target = parse_url(&url)?;
    let window = app.get_window("main").ok_or_else(|| Error::msg("主窗口不存在"))?;

    let app_newtab = app.clone();
    let app_page = app.clone();
    let app_title = app.clone();
    let id_page = id.clone();
    let id_title = id.clone();

    let builder = tauri::webview::WebviewBuilder::new(
        &label,
        tauri::WebviewUrl::External(tauri::Url::parse("about:blank").unwrap()),
    )
    .user_agent(ua_for(&load_config().device_mode))
    .focused(false)
    .disable_drag_drop_handler()
    .on_navigation(|u| matches!(u.scheme(), "http" | "https" | "about"))
    .on_new_window(move |u, _features| {
        let _ = app_newtab.emit("mb-new-tab", serde_json::json!({ "url": u.to_string() }));
        tauri::webview::NewWindowResponse::Deny
    })
    .on_page_load(move |_wv, payload| {
        let started = payload.event() == tauri::webview::PageLoadEvent::Started;
        let _ = app_page.emit(
            "mb-state",
            serde_json::json!({
                "id": id_page,
                "url": payload.url().to_string(),
                "loading": started,
            }),
        );
    })
    .on_document_title_changed(move |_wv, title| {
        let _ = app_title.emit("mb-state", serde_json::json!({ "id": id_title, "title": title }));
    })
    .on_permission_request(|_wv, _kind| tauri::webview::PermissionResponse::Deny);

    let wv = window
        .add_child(
            builder,
            tauri::LogicalPosition::new(x, y),
            tauri::LogicalSize::new(width.max(1.0), height.max(1.0)),
        )
        .map_err(|e| Error::msg(format!("创建内嵌页面失败: {e}")))?;

    // 挂广告过滤（若已有编译结果），再开始导航 —— 先挂后导航，首屏请求即被过滤
    let ptr = rt().filter_ptr.load(Ordering::SeqCst);
    #[cfg(target_os = "linux")]
    {
        let lbl = label.clone();
        let app_f = app.clone();
        let _ = wv.with_webview(move |pw| unsafe {
            let inner = pw.inner();
            let _ = (&app_f, &lbl);
            wk::attach_filter_to_inner(&inner, ptr);
        });
    }
    #[cfg(not(target_os = "linux"))]
    let _ = ptr;

    wv.navigate(target).map_err(|e| Error::msg(format!("打开网址失败: {e}")))?;
    Ok(())
}

fn get_view(app: &tauri::AppHandle, id: &str) -> Result<tauri::Webview<tauri::Wry>> {
    app.get_webview(&view_label(id)).ok_or_else(|| Error::msg("内嵌页面不存在"))
}

#[tauri::command]
pub async fn mb_view_navigate(app: tauri::AppHandle, id: String, url: String) -> Result<()> {
    let wv = get_view(&app, &id)?;
    let target = parse_url(&url)?;
    wv.navigate(target).map_err(|e| Error::msg(format!("打开网址失败: {e}")))
}

#[tauri::command]
pub async fn mb_view_reload(app: tauri::AppHandle, id: String) -> Result<()> {
    let wv = get_view(&app, &id)?;
    wv.reload().map_err(|e| Error::msg(format!("刷新失败: {e}")))
}

#[tauri::command]
pub async fn mb_view_back(app: tauri::AppHandle, id: String) -> Result<()> {
    let wv = get_view(&app, &id)?;
    #[cfg(target_os = "linux")]
    {
        wv.with_webview(|pw| {
            use webkit2gtk::WebViewExt;
            pw.inner().go_back();
        })
        .map_err(|e| Error::msg(format!("后退失败: {e}")))
    }
    #[cfg(not(target_os = "linux"))]
    {
        // 非 Linux：Tauri 的 Webview 句柄不暴露 back/forward，退而用页面内 history API
        wv.eval("history.back()").map_err(|e| Error::msg(format!("后退失败: {e}")))
    }
}

#[tauri::command]
pub async fn mb_view_forward(app: tauri::AppHandle, id: String) -> Result<()> {
    let wv = get_view(&app, &id)?;
    #[cfg(target_os = "linux")]
    {
        wv.with_webview(|pw| {
            use webkit2gtk::WebViewExt;
            pw.inner().go_forward();
        })
        .map_err(|e| Error::msg(format!("前进失败: {e}")))
    }
    #[cfg(not(target_os = "linux"))]
    {
        wv.eval("history.forward()").map_err(|e| Error::msg(format!("前进失败: {e}")))
    }
}

#[tauri::command]
pub async fn mb_view_bounds(
    app: tauri::AppHandle,
    id: String,
    x: f64,
    y: f64,
    width: f64,
    height: f64,
) -> Result<()> {
    let wv = get_view(&app, &id)?;
    let rect = tauri::Rect {
        position: tauri::Position::Logical(tauri::LogicalPosition::new(x, y)),
        size: tauri::Size::Logical(tauri::LogicalSize::new(width.max(1.0), height.max(1.0))),
    };
    wv.set_bounds(rect).map_err(|e| Error::msg(format!("调整内嵌页面失败: {e}")))
}

#[tauri::command]
pub async fn mb_view_show(app: tauri::AppHandle, id: String) -> Result<()> {
    get_view(&app, &id)?.show().map_err(|e| Error::msg(format!("显示内嵌页面失败: {e}")))
}

#[tauri::command]
pub async fn mb_view_hide(app: tauri::AppHandle, id: String) -> Result<()> {
    get_view(&app, &id)?.hide().map_err(|e| Error::msg(format!("隐藏内嵌页面失败: {e}")))
}

#[tauri::command]
pub async fn mb_view_focus(app: tauri::AppHandle, id: String) -> Result<()> {
    get_view(&app, &id)?.set_focus().map_err(|e| Error::msg(format!("聚焦内嵌页面失败: {e}")))
}

#[tauri::command]
pub async fn mb_view_close(app: tauri::AppHandle, id: String) -> Result<()> {
    if let Some(wv) = app.get_webview(&view_label(&id)) {
        let _ = wv.close();
    }
    Ok(())
}

#[tauri::command]
pub async fn mb_view_state(app: tauri::AppHandle, id: String) -> Result<MbViewState> {
    let wv = get_view(&app, &id)?;
    #[cfg(target_os = "linux")]
    {
        let (tx, rx) = std::sync::mpsc::channel::<MbViewState>();
        wv.with_webview(move |pw| {
            use webkit2gtk::WebViewExt;
            let inner = pw.inner();
            let _ = tx.send(MbViewState {
                url: inner.uri().map(|u| u.to_string()).unwrap_or_default(),
                title: inner.title().map(|t| t.to_string()).unwrap_or_default(),
                loading: inner.is_loading(),
                can_back: inner.can_go_back(),
                can_forward: inner.can_go_forward(),
            });
        })
        .map_err(|e| Error::msg(format!("查询页面状态失败: {e}")))?;
        rx.recv_timeout(std::time::Duration::from_secs(2))
            .map_err(|e| Error::msg(format!("查询页面状态超时: {e}")))
    }
    #[cfg(not(target_os = "linux"))]
    {
        // 非 Linux 没有 WebKitGTK 句柄：url 走 Tauri API，标题/加载态用页面内 JS 查询。
        // 非 Linux 的 Webview 句柄不暴露 can_go_back/can_go_forward —— canBack 用
        // history.length > 1 近似，canForward 无法可靠判定（置 true：无前进历史时
        // history.forward() 本就是 no-op，无害）。
        let url = wv.url().map(|u| u.to_string()).unwrap_or_default();
        let (tx, rx) = std::sync::mpsc::channel::<MbViewState>();
        let js = "({title: document.title, loading: document.readyState !== 'complete', canBack: history.length > 1})";
        wv.eval_with_callback(js, move |res| {
            let mut st = MbViewState::default();
            st.can_forward = true;
            if let Ok(v) = serde_json::from_str::<serde_json::Value>(&res) {
                st.title = v.get("title").and_then(|x| x.as_str()).unwrap_or("").to_string();
                st.loading = v.get("loading").and_then(|x| x.as_bool()).unwrap_or(false);
                st.can_back = v.get("canBack").and_then(|x| x.as_bool()).unwrap_or(false);
            }
            let _ = tx.send(st);
        })
        .map_err(|e| Error::msg(format!("查询页面状态失败: {e}")))?;
        let mut st = rx.recv_timeout(std::time::Duration::from_secs(2)).unwrap_or_default();
        st.can_forward = true;
        st.url = url;
        Ok(st)
    }
}

/* =========================================================================
 * 单元测试
 * ========================================================================= */

#[cfg(test)]
mod tests {
    use super::*;

    fn parse_one(line: &str) -> MbRule {
        convert_line(line).unwrap_or_else(|| panic!("应当转换成功: {line}"))
    }

    #[test]
    fn converts_domain_anchor_block() {
        let r = parse_one("||doubleclick.net^");
        assert_eq!(r.action.kind, "block");
        assert_eq!(r.trigger.url_filter, "^https?://([a-z0-9-]+\\.)*doubleclick\\.net[^a-z0-9_.%-]");
        assert!(r.trigger.resource_type.is_none());
    }

    #[test]
    fn converts_path_pattern_and_wildcard() {
        let r = parse_one("/ads/banners/*$image");
        assert_eq!(r.trigger.url_filter, "\\/ads\\/banners\\/.*");
        assert_eq!(r.trigger.resource_type.as_deref(), Some(&["image".to_string()][..]));
    }

    #[test]
    fn converts_type_and_third_party_options() {
        let r = parse_one("-ads/assets/$script,third-party");
        assert_eq!(r.trigger.resource_type.as_deref(), Some(&["script".to_string()][..]));
        assert_eq!(r.trigger.load_type.as_deref(), Some(&["third-party".to_string()][..]));
    }

    #[test]
    fn negated_type_expands_to_all_minus() {
        let r = parse_one("-ads/assets/$~xmlhttprequest");
        let rt = r.trigger.resource_type.unwrap();
        assert!(!rt.iter().any(|t| t == "raw"));
        assert_eq!(rt.len(), ALL_TYPES.len() - 1);
    }

    #[test]
    fn domain_option_maps_to_if_domain() {
        // 混合正负 → 跳过
        assert!(convert_line("/ad/*$domain=example.com|~foo.example.com").is_none());
        let r2 = parse_one("/ad/*$domain=example.com|sub.org");
        assert_eq!(
            r2.trigger.if_domain.as_deref(),
            Some(&["*example.com".to_string(), "*sub.org".to_string()][..])
        );
    }

    #[test]
    fn negated_domain_maps_to_unless_domain() {
        let r = parse_one("-ads-manager/$domain=~wordpress.org");
        assert_eq!(r.trigger.unless_domain.as_deref(), Some(&["*wordpress.org".to_string()][..]));
        assert!(r.trigger.if_domain.is_none());
    }

    #[test]
    fn exception_rule_maps_to_ignore_previous() {
        let r = parse_one("@@||example.com/ok^$script");
        assert_eq!(r.action.kind, "ignore-previous-rules");
        assert_eq!(r.trigger.resource_type.as_deref(), Some(&["script".to_string()][..]));
    }

    #[test]
    fn converts_generic_and_domain_elemhide() {
        let g = parse_one("##.ad-banner");
        assert_eq!(g.action.kind, "css-display-none");
        assert_eq!(g.action.selector.as_deref(), Some(".ad-banner"));
        assert_eq!(g.trigger.url_filter, ".*");
        assert!(g.trigger.if_domain.is_none());

        let d = parse_one("example.com##.ad-top");
        assert_eq!(d.trigger.if_domain.as_deref(), Some(&["*example.com".to_string()][..]));

        let u = parse_one("~example.com##.ad-top");
        assert_eq!(u.trigger.unless_domain.as_deref(), Some(&["*example.com".to_string()][..]));
    }

    #[test]
    fn skips_unsupported_syntax() {
        assert!(convert_line("! comment").is_none());
        assert!(convert_line("[Adblock Plus 2.0]").is_none());
        assert!(convert_line("example.com#@#.ad").is_none());
        assert!(convert_line("example.com#?#div:-abp-has(.ad)").is_none());
        assert!(convert_line("##div:has(.ad)").is_none());
        assert!(convert_line("/ads/$ping").is_none());
        assert!(convert_line("/re/gex/").is_none());
        assert!(convert_line("||例子.中国^").is_none());
        assert!(convert_line("/ads/$redirect=noopjs").is_none());
    }

    #[test]
    fn start_anchor_and_end_anchor() {
        let r = parse_one("|http://example.com/x|");
        assert_eq!(r.trigger.url_filter, "^http:\\/\\/example\\.com\\/x$");
    }

    #[test]
    fn convert_list_counts_skipped_non_comment_lines() {
        let text = "[Adblock Plus 2.0]\n! comment\n||ads.example.com^\n##.ad\nfoo#@#.x\n";
        let (rules, skipped) = convert_list(text);
        assert_eq!(rules.len(), 2);
        assert_eq!(skipped, 1);
    }

    #[test]
    fn config_normalize_clamps() {
        let mut c = MbConfig {
            home_mode: "bogus".into(),
            home_url: "  https://x.com  ".into(),
            search_engine: "nope".into(),
            search_template: "https://e.com/?q={q}".into(),
            adblock_enabled: true,
            dial_groups: Vec::new(),
            legacy_speed_dial: (0..12).map(|i| SpeedDialItem { title: format!(" t{i} "), url: " u ".into() }).collect(),
            device_mode: "tablet".into(),
            dial_visual: "video".into(),
        };
        c.normalize();
        assert_eq!(c.home_mode, "speedDial");
        assert_eq!(c.home_url, "https://x.com");
        assert_eq!(c.search_engine, "bing");
        assert_eq!(c.dial_groups.len(), 1);
        assert_eq!(c.dial_groups[0].len(), 9);
        assert_eq!(c.dial_groups[0][0].title, "t0");
        assert!(c.legacy_speed_dial.is_empty());
        assert_eq!(c.device_mode, "pc", "非法设备模式回退 pc");
        assert_eq!(c.dial_visual, "page", "非法九宫格视觉来源回退 page");
        assert_eq!(ua_for("mobile"), UA_MOBILE);
        assert_eq!(ua_for("pc"), UA);
    }

    #[test]
    fn dial_groups_normalize_pages() {
        let item = |u: &str| SpeedDialItem { title: String::new(), url: u.into() };
        // 10 页 → 截到 9 页；第 2 页整体超 9 → 截到 9；空页（无任一有效网址）在该页之后被去掉
        let mut groups: Vec<Vec<SpeedDialItem>> = (0..10)
            .map(|p| (0..10).map(|i| item(&format!("https://p{p}.x/{i}"))).collect())
            .collect();
        groups[2] = vec![SpeedDialItem { title: " 只填标题 ".into(), url: "  ".into() }];
        let mut c = MbConfig { dial_groups: groups, ..MbConfig::default() };
        c.normalize();
        assert_eq!(c.dial_groups.len(), 8, "空页去掉 + 超 9 页被截断: {}", c.dial_groups.len());
        assert_eq!(c.dial_groups[0].len(), 9);
        assert_eq!(c.dial_groups[1].len(), 9);
        assert_eq!(c.dial_groups[1][3].url, "https://p1.x/3");
        // 原第 3 页（占位空页）被删 → 原第 4 页顺位到下标 2
        assert_eq!(c.dial_groups[2][0].url, "https://p3.x/0");

        // 第一页固定存在：全空配置 normalize 后留下一个空页（不是 0 页）
        let mut empty = MbConfig { dial_groups: vec![Vec::new(), Vec::new()], ..MbConfig::default() };
        empty.normalize();
        assert_eq!(empty.dial_groups.len(), 1);
        assert!(empty.dial_groups[0].is_empty());
    }

    #[test]
    fn legacy_speed_dial_migrates_into_first_group_and_is_not_rewritten() {
        // 旧版 minibrowser.json：只有 speedDial 字段，没有 dialGroups
        let old = r#"{"homeMode":"speedDial","speedDial":[{"title":"A","url":"https://a.com"}],"dialVisual":"page"}"#;
        let mut c: MbConfig = serde_json::from_str(old).unwrap();
        assert_eq!(c.dial_groups.len(), 0);
        assert_eq!(c.legacy_speed_dial.len(), 1);
        c.normalize();
        assert_eq!(c.dial_groups.len(), 1);
        assert_eq!(c.dial_groups[0][0].url, "https://a.com");
        // 写回格式：只有 dialGroups，不再输出旧 speedDial 字段
        let out = serde_json::to_string(&c).unwrap();
        assert!(out.contains("\"dialGroups\""));
        assert!(!out.contains("\"speedDial\":"), "旧字段不应再写回: {out}");
        // 再读一次（round-trip）：不会再被当旧数据
        let mut c2: MbConfig = serde_json::from_str(&out).unwrap();
        c2.normalize();
        assert_eq!(c2.dial_groups.len(), 1);
        assert_eq!(c2.dial_groups[0][0].title, "A");
    }

    #[test]
    fn site_meta_validity_by_mode() {
        let mut m = MbSiteMeta::default();
        assert!(!meta_ok(&m, "page"), "空结果无效");
        m.fetched_at = 1;
        assert!(!meta_ok(&m, "page"), "时间戳有但内容空 → 无效");
        m.title = "x".into();
        assert!(meta_ok(&m, "page"), "page 模式 title 即可");
        assert!(!meta_ok(&m, "icon"), "icon 模式必须有真图标");
        m.icon = "data:image/png;base64,AAA".into();
        assert!(meta_ok(&m, "icon"));
    }

    #[test]
    fn meta_cache_tag_page_is_shot_and_icon_kept() {
        // page 模式的 thumb 从 og:image 换成真实首屏截图 → 缓存分片必须换名（旧 page 缓存失效）
        assert_eq!(meta_cache_tag("page"), "shot");
        assert_eq!(meta_cache_tag("icon"), "icon");
    }

    #[test]
    fn prune_meta_cache_removes_legacy_page_and_caps_files() {
        let dir = std::env::temp_dir().join(format!("lio-prune-test-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        // 旧 og:image 时代残留 + 6 个 shot/icon 文件
        std::fs::write(dir.join("aaaa-page.json"), "{}").unwrap();
        for i in 0..6 {
            std::fs::write(dir.join(format!("k{i}-shot.json")), "{}").unwrap();
        }
        std::fs::write(dir.join("note.txt"), "keep").unwrap();
        prune_meta_cache_in(&dir, 4);
        let mut names: Vec<String> = std::fs::read_dir(&dir)
            .unwrap()
            .flatten()
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .collect();
        names.sort();
        assert!(!names.contains(&"aaaa-page.json".to_string()), "旧 -page 缓存必须被清掉");
        assert!(names.contains(&"note.txt".to_string()), "非 json 文件不动");
        let json_cnt = names.iter().filter(|n| n.ends_with(".json")).count();
        assert_eq!(json_cnt, 4, "超过上限的旧文件被裁剪，剩 {json_cnt}");
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn bundled_easylist_snapshot_converts() {
        let (rules, skipped) = convert_list(BUNDLED_EASYLIST);
        assert!(rules.len() > 10_000, "内建 EasyList 应产出大量规则，实际 {}", rules.len());
        assert!(skipped < 3000, "跳过条数异常多: {skipped}");
    }
}
