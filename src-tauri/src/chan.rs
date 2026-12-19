//! Channel 消息投递修复（Linux / WebKitGTK）。
//!
//! 背景（实测 2026-12-19）：WebKitGTK 对每次 `run_javascript(源码)` 的唯一脚本源码
//! 有驻留（JSC 为唯一源码生成的代码块不回收）。终端输出经 Tauri Channel 推送时，
//! tauri 把**每条**消息拼成唯一的 JS 源码
//! （`window.__TAURI_INTERNALS__.runCallback(<id>, { message: <json>, index: N })`）
//! 再 `webview.eval()` → 每条源码都留在 WebProcess 堆里、GC 不回收。
//! 一个 4 小时的会话累积 40 万条脚本（+ 每条的 JSC 代码块），RSS 涨到数 GB、
//! GC 抖动卡死（实测：`JSC::Heap::collect` 占满主线程）。
//!
//! 修法：`tauri::Builder::channel_interceptor` 接管 Channel 消息投递，改用
//! WebKitGTK 2.40+ 的 `webkit_web_view_call_async_javascript_function`：
//! 脚本文本**恒定**（不含任何数据），数据经 GVariant 参数传入 JS 作用域。
//! 探针实测：恒定 body + 参数化数据 4 万次后 RSS 平稳（+8MB），
//! 而逐条 eval 同规模涨 +63MB 且不回落。
//!
//! 行为等价：JS 侧收到的东西与 tauri 默认投递完全一致 ——
//! `window.__TAURI_INTERNALS__.runCallback(callbackId, { message: <json 解析结果>, index })`；
//! 前端 `Channel` 类的按 index 保序/乱序缓冲逻辑原样生效。
//!
//! 非 Linux 目标返回 false（走 tauri 默认投递，行为不变）。

/// 恒定脚本文本：`cb` / `idx` / `msg` 是 `call_async_javascript_function` 注入的
/// JS 作用域变量（来自 GVariant dict 参数），脚本自身不含任何数据。
#[cfg(target_os = "linux")]
const JS_BODY: &str =
    "window.__TAURI_INTERNALS__.runCallback(cb, { message: JSON.parse(msg), index: idx });";

/// channel_interceptor：把一条 Channel 消息用参数化方式投递到前端。
/// 返回 true = 已投递（tauri 跳过默认的 eval 路径）；false = 交给默认路径。
#[cfg(target_os = "linux")]
pub fn intercept(
    webview: &tauri::Webview<tauri::Wry>,
    callback: tauri::ipc::CallbackFn,
    index: usize,
    body: &tauri::ipc::InvokeResponseBody,
) -> bool {
    use tauri::ipc::InvokeResponseBody;
    use webkit2gtk::WebViewExt;

    // Channel<PaneEvent> 走 JSON；Raw 载荷（当前没有使用方）仍走 tauri 默认路径。
    let InvokeResponseBody::Json(json) = body else { return false };

    let cb = callback.0;
    let idx = index as u64;
    let json = json.clone();
    // with_webview 把闭包投递到 GTK 主线程执行（与 tauri 默认 eval 同一条主线程路径）。
    let _ = webview.with_webview(move |pw| {
        let inner = pw.inner();
        let dict = glib::VariantDict::new(None);
        dict.insert("cb", cb); // u32 → JS number
        dict.insert("idx", idx); // u64 → JS number
        dict.insert("msg", json); // String → JS string
        let args = dict.end();
        inner.call_async_javascript_function(
            JS_BODY,
            Some(&args),
            None,
            None,
            None::<&webkit2gtk::gio::Cancellable>,
            |_res| {},
        );
    });
    true
}

/// 非 Linux 目标：不做接管，走 tauri 默认投递（行为不变）。
#[cfg(not(target_os = "linux"))]
pub fn intercept(
    _webview: &tauri::Webview<tauri::Wry>,
    _callback: tauri::ipc::CallbackFn,
    _index: usize,
    _body: &tauri::ipc::InvokeResponseBody,
) -> bool {
    false
}
