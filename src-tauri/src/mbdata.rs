//! 迷你浏览器「清除浏览数据」：按类别 / 时间范围 / 站点清理站点数据。
//!
//! 目标（用户在飞书沟通过的设计约束）：
//!   · 默认**不清 Cookie**、也**不清 localStorage**（两者常存 token）；
//!   · 普通清理（常规缓存）= 只清 HTTP 磁盘/内存缓存，数据量最大但无登录态损失；
//!   · 深度清理才能勾选 Cookie / localStorage / IndexedDB；
//!   · IndexedDB 可按站点逐一勾选（展示各站点名称与大小）；localStorage 只需「清全部」选择，不区分网站；
//!   · 支持时间范围（最近 1 小时 / 24 小时 / 7 天 / 4 周 / 全部）。
//!
//! 平台实现：
//!   · Linux（WebKitGTK 原生，能力完整）：
//!       - 概览：`WebsiteDataManager::fetch(types)` 得到每个站点的数据类型与大小；
//!       - 清理缓存 / 轻数据：`WebsiteDataManager::clear(types, timespan)`；
//!       - 清理 Cookie：`clear(COOKIES, 0)`（timespan=0 清全部，实测可行）；
//!         ⚠ `clear(COOKIES, 非0)` 不支持（只发 warning 不清任何东西 —— 实测确认）；
//!       - 清理「按站点的 localStorage / IndexedDB」：`fetch` 得条目后 `remove(types, entries)`。
//!         ⚠ 不用 `clear(LOCAL_STORAGE)`：实测会连主界面自己的 `tauri.localhost` 一起清掉，
//!         等于把应用 UI 的 localStorage 也清了。`fetch(LOCAL_STORAGE)` 的站点集天然不含
//!         tauri.localhost，`remove` 保留它。
//!   · 非 Linux（Windows WebView2 / macOS WKWebView）：用 Tauri 跨平台 API
//!       `Webview::clear_all_browsing_data()`（整体清空）+ `cookies()/delete_cookie()`（单清 Cookie）。
//!     概览返回 `granular: false`，前端切到「整体清理」UI —— 保证这些平台也能操作
//!     （不是编译不过、也不是静默无反应）。
//!
//! 注意：WebKitGTK 的 `WebsiteDataManager`/`WebsiteData` 不是 Send，全部调用都要
//! 在 GTK 主线程里走 `with_webview` + 内部异步回调（它们本身是异步 API，回调在
//! 主循环里触发），或把结果经 oneshot 通道送回 async command。

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};

/* =========================================================================
 * 数据模型
 * ========================================================================= */

/// 清除类别。前端按此选择；后端按平台能力解释。
#[derive(Serialize, Deserialize, Clone, Copy, Debug, PartialEq, Eq, Hash)]
#[serde(rename_all = "lowercase")]
pub enum DataKind {
    /// HTTP 磁盘缓存 + 内存缓存（「临时缓存」——数据量最大、无登录态）
    Cache,
    /// Cookie（含 HttpOnly）
    Cookies,
    /// localStorage（站点的 key-value；常存 token，默认不勾选）
    LocalStorage,
    /// IndexedDB 数据库
    IndexedDb,
    /// session storage / service worker / HSTS / DOM cache 等「其他站点数据」
    Other,
}

/// 概览中的站点条目（来自 WebKit fetch）。
#[derive(Serialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct DataSite {
    /// 站点名（WebKit 返回的 eTLD+1，如 `github.com`）
    pub site: String,
    /// 各类型字节数（该站点有这个类型才有值，缺省 0）
    pub cache: u64,
    pub local_storage: u64,
    pub indexed_db: u64,
    /// ⚠ WebKit 对 COOKIES 的 size 恒返回 0（实测），所以 Cookie 是否存在于该站点
    /// 用 `has_cookies` 标记；`cookies` 字节数仅作保留。
    pub cookies: u64,
    pub has_cookies: bool,
    pub other: u64,
}

/// 数据概览：给清理弹窗展示（按类型汇总 + 站点明细）。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct DataOverview {
    pub cache_bytes: u64,
    pub cookie_bytes: u64,
    /// 含 Cookie 的站点数（WebKit 不给 Cookie 字节数，用站点数展示）
    pub cookie_sites: u32,
    pub local_storage_bytes: u64,
    pub indexed_db_bytes: u64,
    pub other_bytes: u64,
    /// 所有站点明细（含只有 Cookie 的条目）
    pub sites: Vec<DataSite>,
    /// 平台能力标记：true = 支持按站点/按时间精细清理；false = 只支持整体清理兜底
    pub granular: bool,
}

/// 清理请求。
#[derive(Deserialize, Clone, Debug)]
#[serde(rename_all = "camelCase")]
pub struct ClearRequest {
    pub kinds: Vec<DataKind>,
    /// 时间范围（小时）：0 = 全部；1 / 24 / 168 / 672 等
    /// （只对支持按时间清理的类型生效：缓存 / 其他；Cookie、localStorage、IndexedDB 不支持）。
    #[serde(default)]
    pub hours: u32,
    /// IndexedDB 深度清理时勾选的站点（空 = 全部站点）。
    /// localStorage 不区分站点（选中即清全部站点，fetch 天然不含主界面 tauri.localhost）。
    #[serde(default)]
    pub idb_sites: Vec<String>,
}

/// 清理结果。
#[derive(Serialize, Clone, Debug, Default)]
#[serde(rename_all = "camelCase")]
pub struct ClearResult {
    /// 实际清掉的字节数（能算出来的部分：WebKit 按类型清后重新 fetch 差值）
    pub freed_bytes: u64,
    /// 本次清掉的站点名（IndexedDB/localStorage 用）
    pub cleared_sites: Vec<String>,
    /// 给用户的提示（非致命说明，如某些平台不支持按时间清理 Cookie）
    #[serde(default)]
    pub notes: Vec<String>,
}

/* =========================================================================
 * 跨平台命令
 * ========================================================================= */

/// 读取数据概览。Linux 下走 WebKitGTK fetch（按站点）；其他平台返回空概览 + granular=false。
#[tauri::command]
pub async fn mb_data_overview(app: tauri::AppHandle) -> Result<DataOverview> {
    #[cfg(target_os = "linux")]
    {
        linux::overview(&app).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        let _ = app;
        Ok(nonlinux::overview())
    }
}

/// 执行清理。
#[tauri::command]
pub async fn mb_data_clear(app: tauri::AppHandle, req: ClearRequest) -> Result<ClearResult> {
    if req.kinds.is_empty() {
        return Err(Error::msg("请至少选择一项要清理的数据"));
    }
    #[cfg(target_os = "linux")]
    {
        linux::clear(&app, req).await
    }
    #[cfg(not(target_os = "linux"))]
    {
        nonlinux::clear(&app, req).await
    }
}

/* =========================================================================
 * Linux：WebKitGTK 精细清理
 * ========================================================================= */

#[cfg(target_os = "linux")]
mod linux {
    use super::*;
    use std::time::Duration;
    use tauri::Manager;
    use webkit2gtk::{
        gio, WebsiteDataManagerExt, WebsiteDataManagerExtManual, WebsiteDataTypes, WebViewExt,
    };

    /// 把 DataKind 翻译成 WebKit 的 WebsiteDataTypes 位掩码（可组合）。
    fn mask_for(kinds: &[DataKind]) -> WebsiteDataTypes {
        let mut m = WebsiteDataTypes::empty();
        for k in kinds {
            match k {
                DataKind::Cache => m |= WebsiteDataTypes::DISK_CACHE | WebsiteDataTypes::MEMORY_CACHE,
                DataKind::Cookies => m |= WebsiteDataTypes::COOKIES,
                DataKind::LocalStorage => m |= WebsiteDataTypes::LOCAL_STORAGE,
                DataKind::IndexedDb => m |= WebsiteDataTypes::INDEXEDDB_DATABASES,
                DataKind::Other => {
                    m |= WebsiteDataTypes::SESSION_STORAGE
                        | WebsiteDataTypes::WEBSQL_DATABASES
                        | WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS
                        | WebsiteDataTypes::DOM_CACHE
                        | WebsiteDataTypes::HSTS_CACHE
                        | WebsiteDataTypes::OFFLINE_APPLICATION_CACHE
                }
            }
        }
        m
    }

    /// 取当前 WebKit WebsiteDataManager（主 WebView 与全部 mb-* 子浏览 WebView 共用
    /// 同一个 WebContext/data_directory，见 minibrowser 的 data_directory 说明）。
    /// ⚠ !Send：必须在 GTK 主线程回调里用。
    pub(super) fn with_wdm<F>(app: &tauri::AppHandle, f: F) -> Result<()>
    where
        F: FnOnce(webkit2gtk::WebsiteDataManager) + Send + 'static,
    {
        let wv = app
            .get_webview("main")
            .ok_or_else(|| Error::msg("主窗口不存在"))?;
        let (tx, rx) = std::sync::mpsc::channel::<std::result::Result<(), String>>();
        wv.with_webview(move |pw| {
            let inner = pw.inner();
            match inner.website_data_manager() {
                Some(mgr) => {
                    f(mgr);
                    let _ = tx.send(Ok(()));
                }
                None => {
                    let _ = tx.send(Err("WebKit 数据管理器不可用".into()));
                }
            }
        })
        .map_err(|e| Error::msg(format!("调度主线程失败: {e}")))?;
        let r = rx
            .recv_timeout(Duration::from_secs(3))
            .map_err(|_| Error::msg("主线程无响应（超时）"))?;
        r.map_err(Error::msg)
    }

    /// 把 fetch 的结果打包成 DataSite 列表（按站点名排序）。
    /// 注意：`WebsiteData::size(types)` 只统计「该类型」，`types()` 是它含有的类型位。
    fn collect_sites(data: &[webkit2gtk::WebsiteData]) -> Vec<DataSite> {
        let mut out: Vec<DataSite> = data
            .iter()
            .filter_map(|d| {
                let site = d.name()?.to_string();
                if site.is_empty() {
                    return None;
                }
                let t = d.types();
                let has = |flag: WebsiteDataTypes| t.contains(flag);
                let sz = |flag: WebsiteDataTypes| -> u64 {
                    if has(flag) { d.size(flag) } else { 0 }
                };
                let cache = sz(WebsiteDataTypes::DISK_CACHE) + sz(WebsiteDataTypes::MEMORY_CACHE);
                let local_storage = sz(WebsiteDataTypes::LOCAL_STORAGE);
                let indexed_db = sz(WebsiteDataTypes::INDEXEDDB_DATABASES);
                let has_cookies = has(WebsiteDataTypes::COOKIES);
                let cookies = sz(WebsiteDataTypes::COOKIES);
                let mut other = 0u64;
                for flag in [
                    WebsiteDataTypes::SESSION_STORAGE,
                    WebsiteDataTypes::WEBSQL_DATABASES,
                    WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS,
                    WebsiteDataTypes::DOM_CACHE,
                    WebsiteDataTypes::HSTS_CACHE,
                    WebsiteDataTypes::OFFLINE_APPLICATION_CACHE,
                ] {
                    if has(flag) {
                        other += d.size(flag);
                    }
                }
                Some(DataSite {
                    site,
                    cache,
                    local_storage,
                    indexed_db,
                    cookies,
                    has_cookies,
                    other,
                })
            })
            .collect();
        out.sort_by(|a, b| a.site.cmp(&b.site));
        out
    }

    fn summarize(sites: &[DataSite]) -> DataOverview {
        let mut ov = DataOverview { granular: true, ..Default::default() };
        for s in sites {
            ov.cache_bytes += s.cache;
            ov.cookie_bytes += s.cookies;
            if s.has_cookies {
                ov.cookie_sites += 1;
            }
            ov.local_storage_bytes += s.local_storage;
            ov.indexed_db_bytes += s.indexed_db;
            ov.other_bytes += s.other;
        }
        ov.sites = sites.to_vec();
        ov
    }

    /// fetch 全部类型（用于概览 / 清理前后统计）。异步调用 → 经 oneshot 回 async。
    async fn fetch_all(app: &tauri::AppHandle) -> Result<Vec<DataSite>> {
        let (tx, rx) = tokio::sync::oneshot::channel::<std::result::Result<Vec<DataSite>, String>>();
        let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
        let types = WebsiteDataTypes::DISK_CACHE
            | WebsiteDataTypes::MEMORY_CACHE
            | WebsiteDataTypes::COOKIES
            | WebsiteDataTypes::LOCAL_STORAGE
            | WebsiteDataTypes::INDEXEDDB_DATABASES
            | WebsiteDataTypes::SESSION_STORAGE
            | WebsiteDataTypes::WEBSQL_DATABASES
            | WebsiteDataTypes::SERVICE_WORKER_REGISTRATIONS
            | WebsiteDataTypes::DOM_CACHE
            | WebsiteDataTypes::HSTS_CACHE
            | WebsiteDataTypes::OFFLINE_APPLICATION_CACHE;
        with_wdm(app, move |mgr| {
            let tx2 = tx.clone();
            mgr.fetch(types, None::<&gio::Cancellable>, move |res| {
                let r = match res {
                    Ok(data) => Ok(collect_sites(&data)),
                    Err(e) => Err(e.to_string()),
                };
                if let Some(tx) = tx2.lock().unwrap().take() {
                    let _ = tx.send(r);
                }
            });
        })?;
        rx.await
            .map_err(|_| Error::msg("读取数据超时"))?
            .map_err(Error::msg)
    }

    /// 概览入口。
    pub async fn overview(app: &tauri::AppHandle) -> Result<DataOverview> {
        let sites = fetch_all(app).await?;
        Ok(summarize(&sites))
    }

    /// 按站点 remove（localStorage / IndexedDB）。entries 过滤出 site 在目标集合中（空集合 = 全部）。
    ///
    /// ⚠ `webkit2gtk::WebsiteData` 不是 Send（内含 NonNull/PhantomData），不能经 oneshot 送回
    /// 异步线程 —— 所以 fetch → filter → remove 整条链必须放在同一次 GTK 主线程回调里完成，
    /// 只有结果 `Vec<String>`（站点名）跨线程送回。
    async fn remove_sites(
        app: &tauri::AppHandle,
        types: WebsiteDataTypes,
        want: Vec<String>,
    ) -> Result<Vec<String>> {
        let (tx, rx) = tokio::sync::oneshot::channel::<std::result::Result<Vec<String>, String>>();
        let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
        with_wdm(app, move |mgr| {
            let tx2 = tx.clone();
            let want2 = want.clone();
            let mgr2 = mgr.clone(); // glib 对象：clone = 增引用计数，供回调里 remove 用
            mgr.fetch(types, None::<&gio::Cancellable>, move |res| {
                let send = |r: std::result::Result<Vec<String>, String>| {
                    if let Some(tx) = tx2.lock().unwrap().take() {
                        let _ = tx.send(r);
                    }
                };
                let data = match res {
                    Ok(d) => d,
                    Err(e) => return send(Err(e.to_string())),
                };
                let target: Vec<webkit2gtk::WebsiteData> = data
                    .into_iter()
                    .filter(|d| {
                        let name = d.name().map(|n| n.to_string()).unwrap_or_default();
                        !name.is_empty() && (want2.is_empty() || want2.iter().any(|s| s == &name))
                    })
                    .collect();
                if target.is_empty() {
                    return send(Ok(Vec::new()));
                }
                let names: Vec<String> = target
                    .iter()
                    .filter_map(|d| d.name().map(|n| n.to_string()))
                    .collect();
                let refs: Vec<&webkit2gtk::WebsiteData> = target.iter().collect();
                let tx3 = tx2.clone();
                mgr2.remove(types, &refs, None::<&gio::Cancellable>, move |res| {
                    let r = match res {
                        Ok(()) => Ok(names),
                        Err(e) => Err(e.to_string()),
                    };
                    if let Some(tx) = tx3.lock().unwrap().take() {
                        let _ = tx.send(r);
                    }
                });
            });
        })?;
        rx.await
            .map_err(|_| Error::msg("清理超时"))?
            .map_err(Error::msg)
    }

    /// 按时间范围 clear（缓存 / 其他）。
    /// `span_secs == 0` 表示全部；>0 表示「最近 span_secs 秒内修改过的数据」。
    async fn clear_span(app: &tauri::AppHandle, types: WebsiteDataTypes, span_secs: u64) -> Result<()> {
        let (tx, rx) = tokio::sync::oneshot::channel::<std::result::Result<(), String>>();
        let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));
        with_wdm(app, move |mgr| {
            let tx2 = tx.clone();
            let span = gio::glib::TimeSpan::from_seconds(span_secs as i64);
            mgr.clear(types, span, None::<&gio::Cancellable>, move |res| {
                let r = match res {
                    Ok(()) => Ok(()),
                    Err(e) => Err(e.to_string()),
                };
                if let Some(tx) = tx2.lock().unwrap().take() {
                    let _ = tx.send(r);
                }
            });
        })?;
        rx.await
            .map_err(|_| Error::msg("清理超时"))?
            .map_err(Error::msg)
    }

    /// 总字节数（给定类型掩码，从站点汇总算）。
    fn total_of(sites: &[DataSite], kind: DataKind) -> u64 {
        match kind {
            DataKind::Cache => sites.iter().map(|s| s.cache).sum(),
            DataKind::Cookies => sites.iter().map(|s| s.cookies).sum(),
            DataKind::LocalStorage => sites.iter().map(|s| s.local_storage).sum(),
            DataKind::IndexedDb => sites.iter().map(|s| s.indexed_db).sum(),
            DataKind::Other => sites.iter().map(|s| s.other).sum(),
        }
    }

    pub async fn clear(app: &tauri::AppHandle, req: ClearRequest) -> Result<ClearResult> {
        let mut out = ClearResult::default();
        let span_secs: u64 = req.hours as u64 * 3600;
        // 清理前快照（只用于估算 freed；失败不影响清理）
        let before = fetch_all(app).await.unwrap_or_default();

        let want_kind = |k: DataKind| req.kinds.iter().any(|x| *x == k);

        // ① 缓存 + 其他：走按时间 clear
        let span_mask = mask_for(
            &req.kinds
                .iter()
                .copied()
                .filter(|k| matches!(k, DataKind::Cache | DataKind::Other))
                .collect::<Vec<_>>(),
        );
        if !span_mask.is_empty() {
            clear_span(app, span_mask, span_secs).await?;
        }

        // ② localStorage：绝不走 clear(LOCAL_STORAGE)（会清掉主界面 tauri.localhost）。
        //    走 fetch → 按站点 remove；时间范围对 localStorage 不做细分（WebKit 不按时间清）。
        let mut cleared_sites: Vec<String> = Vec::new();
        if want_kind(DataKind::LocalStorage) {
            let names = remove_sites(app, WebsiteDataTypes::LOCAL_STORAGE, Vec::new()).await?;
            cleared_sites.extend(names);
            if span_secs > 0 {
                out.notes.push("localStorage 不支持按时间范围清理，已按所选站点整体清除".into());
            }
        }

        // ③ IndexedDB：可深度清理（按站点勾选）；WebKit 的按时间 clear 不支持，整体或按站点删。
        if want_kind(DataKind::IndexedDb) {
            let names = remove_sites(app, WebsiteDataTypes::INDEXEDDB_DATABASES, req.idb_sites.clone()).await?;
            cleared_sites.extend(names);
            if span_secs > 0 {
                out.notes.push("IndexedDB 不支持按时间范围清理，已按所选站点整体清除".into());
            }
        }

        // ④ Cookie：clear(COOKIES, 0) 实测可行（全部清除）；非零 timespan WebKitGTK 不支持
        //    （只发 warning，不清任何东西）→ 用户选了时间范围时明说「已清除全部 Cookie」。
        if want_kind(DataKind::Cookies) {
            clear_span(app, WebsiteDataTypes::COOKIES, 0).await?;
            if span_secs > 0 {
                out.notes.push("WebKitGTK 不支持按时间范围清理 Cookie，已清除全部 Cookie".into());
            }
        }

        cleared_sites.sort();
        cleared_sites.dedup();
        out.cleared_sites = cleared_sites;

        // 清理后快照 → freed 差值
        if let Ok(after) = fetch_all(app).await {
            let sum = |sites: &[DataSite]| -> u64 {
                req.kinds.iter().map(|k| total_of(sites, *k)).sum()
            };
            let b = sum(&before);
            let a = sum(&after);
            out.freed_bytes = b.saturating_sub(a);
        }
        Ok(out)
    }
}

/* =========================================================================
 * 非 Linux：Tauri 跨平台兜底
 * ========================================================================= */

#[cfg(not(target_os = "linux"))]
mod nonlinux {
    use super::*;

    pub fn overview() -> DataOverview {
        // 非 Linux 平台原生 WebView 不提供按站点枚举；标 granular=false，前端只展示「整体清理」。
        DataOverview { granular: false, ..Default::default() }
    }

    /// 非 Linux 兜底清理：WebView2 / WKWebView 经 wry 只暴露两个能力 ——
    /// `clear_all_browsing_data()`（整体清空）与 `cookies()` / `delete_cookie()`（单删 cookie）。
    /// 因此 UI 在 granular=false 时只给「清除 Cookie」「清除全部浏览数据」两个按钮；
    /// 后端按 kinds 映射：仅 cookies → 只删 cookie；其余组合 → clear_all_browsing_data()。
    pub async fn clear(app: &tauri::AppHandle, req: ClearRequest) -> Result<ClearResult> {
        use tauri::Manager;
        let wv = app
            .get_webview("main")
            .ok_or_else(|| Error::msg("主窗口不存在"))?;
        let mut out = ClearResult::default();
        let only_cookies = req.kinds.len() == 1 && req.kinds[0] == DataKind::Cookies;
        if only_cookies {
            let cookies = wv.cookies().map_err(|e| Error::msg(format!("读取 Cookie 失败: {e}")))?;
            for c in cookies {
                let _ = wv.delete_cookie(c);
            }
            out.notes.push("已清除全部 Cookie".into());
            return Ok(out);
        }
        wv.clear_all_browsing_data()
            .map_err(|e| Error::msg(format!("清除浏览数据失败: {e}")))?;
        out.notes.push(
            "当前平台仅提供整体清理（无法按类型/时间/站点细分），已清除该 WebView 的全部浏览数据"
                .into(),
        );
        let _ = req;
        Ok(out)
    }
}

/* =========================================================================
 * 单元测试
 * ========================================================================= */

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn clear_request_deserializes() {
        let r: ClearRequest = serde_json::from_str(
            r#"{"kinds":["cache","cookies"],"hours":168,"idbSites":["a.com"]}"#,
        )
        .unwrap();
        assert_eq!(r.kinds, vec![DataKind::Cache, DataKind::Cookies]);
        assert_eq!(r.hours, 168);
        assert_eq!(r.idb_sites, vec!["a.com".to_string()]);
    }

    #[test]
    fn clear_request_defaults() {
        let r: ClearRequest = serde_json::from_str(r#"{"kinds":["indexeddb"]}"#).unwrap();
        assert_eq!(r.hours, 0);
        assert!(r.idb_sites.is_empty());
    }

    #[test]
    fn data_site_serializes_camel_case() {
        let s = DataSite {
            site: "github.com".into(),
            cache: 1,
            local_storage: 2,
            indexed_db: 3,
            cookies: 4,
            has_cookies: true,
            other: 5,
        };
        let j = serde_json::to_string(&s).unwrap();
        assert!(j.contains("\"localStorage\":2"));
        assert!(j.contains("\"indexedDb\":3"));
        assert!(j.contains("\"hasCookies\":true"));
    }
}
