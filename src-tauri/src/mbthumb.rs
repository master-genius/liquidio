//! 迷你浏览器「页面缩略图」：离屏 GTK 窗口（GtkOffscreenWindow）+ WebKitGTK 视图加载 URL，
//! 截取首屏并压缩成 data URL（JPEG，宽 480px）。仅 Linux（WebKitGTK）可用；其它平台由调用方降级为空。
//!
//! 为什么不再是 og:image：og:image 多是横幅 logo（如 deepmice.png 1306×360），
//! 不是九宫格要的「页面预览」。这里用真实渲染的首屏截图。
//!
//! 为什么用 OffscreenWindow 而不是不可见 Toplevel：
//!   · Toplevel 即使 opacity 0 + skip_taskbar + accept_focus(false)，仍会向 Wayland 合成器
//!     注册 xdg_toplevel；KDE 等合成器不一定采纳这些提示，启动时多个九宫格同时抓图就在
//!     桌面上闪出多个窗口（用户实测）。
//!   · GtkOffscreenWindow 不创建任何 xdg_toplevel（Wayland 协议层实测零 toplevel 请求），
//!     用户完全看不到；WebKitGTK 照常渲染并可 get_snapshot 截首屏。
//!   · OffscreenWindow 无 GL 表面：必须把 WebKit 的硬件加速策略设为 NEVER，否则 WebKit
//!     创建 GL 上下文失败（GDK error: 当前后端不支持 OpenGL）→ 进程崩溃。
//!
//! 约束：
//!   · 只能在 GTK 主线程调用（调用方经 `AppHandle::run_on_main_thread` 调度）；
//!   · 复用调用方传入的 WebContext（主 WebView 的上下文：与所有 mb-* 浏览 WebView 共用同一
//!     data_directory，共享 cookie / localStorage / 站点存储 —— 截图才有「已登录」的会话）；
//!     仅当拿不到共享上下文时才退回 ephemeral 空白上下文；
//!   · 加载 FINISHED 后再等 SETTLE_MS 让首屏绘制稳定再截；总超时 TOTAL_TIMEOUT_SECS，
//!     失败或超时回调 `None`（调用方回退图标）；
//!   · 所有权限请求一律拒绝、只允许 http/https/about 导航、禁止弹新窗。

use std::cell::{Cell, RefCell};
use std::rc::Rc;
use std::time::Duration;

use base64::Engine as _;
use glib::prelude::*;
use gtk::prelude::*;
use webkit2gtk::{
    HardwareAccelerationPolicy, LoadEvent, NavigationPolicyDecision, NavigationPolicyDecisionExt,
    PermissionRequestExt, PolicyDecisionExt, PolicyDecisionType, SettingsExt, SnapshotOptions,
    SnapshotRegion, URIRequestExt, WebContext, WebView, WebViewExt,
};

/// 缩略图输出宽度（px）：九宫格格子最大 ~180px（放大浮层），480 足够清晰且体积小。
const SHOT_W: i32 = 480;
/// 页面 FINISHED 后再等的渲染稳定时间（ms）
const SETTLE_MS: u64 = 900;
/// 整体超时（秒）：从加载开始算，超时放弃并回调 None
const TOTAL_TIMEOUT_SECS: u64 = 12;
/// 离屏视口逻辑尺寸（与桌面浏览器常见首屏一致，宽高比 16:10）
const VIEW_W: i32 = 1280;
const VIEW_H: i32 = 800;

/// 在当前（GTK 主）线程启动一次截图任务；完成后在主线程回调 `done`（成功 = data URL）。
///
/// `ua`：User-Agent（调用方按设备模式取，截图页与用户实际浏览的一致）。
/// `ctx`：复用调用方的 WebContext（主 WebView 上下文 = 与 mb-* 浏览 WebView 共享
/// cookie / localStorage 的已登录会话）；`None` 时退回临时 ephemeral 空白上下文。
pub fn start_shot(
    url: &str,
    ua: &str,
    ctx: Option<&WebContext>,
    done: impl FnOnce(Option<String>) + 'static,
) {
    // 共享上下文由调用方持有并存活；拿不到时才新建 ephemeral（空白会话，无登录态）。
    let eph;
    let wv = match ctx {
        Some(c) => WebView::with_context(c),
        None => {
            eph = WebContext::new_ephemeral();
            WebView::with_context(&eph)
        }
    };

    if let Some(s) = WebViewExt::settings(&wv) {
        // OffscreenWindow 没有 GL 表面：WebKit 必须走软件渲染，否则 GL 上下文创建失败直接崩溃。
        s.set_hardware_acceleration_policy(HardwareAccelerationPolicy::Never);
        // 截图只要首屏版式与文字，不需要重型能力（省 CPU / 避免自动播放/弹权限）
        s.set_enable_webgl(false);
        s.set_enable_webaudio(false);
        s.set_enable_media_stream(false);
        s.set_enable_webrtc(false);
        s.set_user_agent(Some(ua));
    }
    wv.set_is_muted(true);
    wv.connect_permission_request(|_wv, req| {
        req.deny();
        true
    });
    wv.connect_create(|_wv, _action| None);
    wv.connect_decide_policy(|_wv, decision, ptype| {
        if ptype == PolicyDecisionType::NavigationAction {
            if let Some(p) = decision.downcast_ref::<NavigationPolicyDecision>() {
                if let Some(action) = p.navigation_action() {
                    if let Some(req) = action.request() {
                        let uri = req.uri().map(|u| u.to_string()).unwrap_or_default();
                        let allow = uri.starts_with("http://")
                            || uri.starts_with("https://")
                            || uri.starts_with("about:");
                        if !allow {
                            decision.ignore();
                            return true;
                        }
                    }
                }
            }
        }
        false
    });

    // OffscreenWindow：不创建任何桌面窗口（Wayland 协议层零 xdg_toplevel），用户完全看不见。
    let win = gtk::OffscreenWindow::new();
    win.set_default_size(VIEW_W, VIEW_H);
    wv.set_size_request(VIEW_W, VIEW_H);
    win.add(&wv);

    // 一次性收口：无论成功 / 失败 / 超时，只回调一次、销毁窗口（连同子 WebView）
    let slot: Rc<RefCell<Option<Box<dyn FnOnce(Option<String>)>>>> =
        Rc::new(RefCell::new(Some(Box::new(done))));
    let finished = Rc::new(Cell::new(false));
    let finish: Rc<dyn Fn(Option<String>)> = {
        let win = win.clone();
        let slot = slot.clone();
        let finished = finished.clone();
        Rc::new(move |res: Option<String>| {
            if finished.replace(true) {
                return;
            }
            // OffscreenWindow 无真实窗口：用 close() 触发 destroy（实测 destroy 信号照常到达）
            win.close();
            if let Some(cb) = slot.borrow_mut().take() {
                cb(res);
            }
        })
    };

    // 总超时兜底
    {
        let f = finish.clone();
        glib::timeout_add_local_once(Duration::from_secs(TOTAL_TIMEOUT_SECS), move || f(None));
    }

    // 加载完成 → 等 SETTLE_MS → 截图
    {
        let weak = wv.downgrade();
        let f = finish.clone();
        wv.connect_load_changed(move |_wv, ev| {
            if ev != LoadEvent::Finished {
                return;
            }
            let weak = weak.clone();
            let f = f.clone();
            glib::timeout_add_local_once(Duration::from_millis(SETTLE_MS), move || {
                let Some(wv) = weak.upgrade() else {
                    f(None);
                    return;
                };
                let f_cb = f.clone();
                wv.snapshot(
                    SnapshotRegion::Visible,
                    SnapshotOptions::NONE,
                    None::<&gtk::gio::Cancellable>,
                    move |res| {
                        let out = res.ok().and_then(surface_to_data_url);
                        f_cb(out);
                    },
                );
            });
        });
    }

    // 主文档加载失败 → 直接失败（不再等超时）
    {
        let f = finish.clone();
        wv.connect_load_failed(move |_wv, _ev, _uri, _err| {
            f(None);
            true
        });
    }

    // OffscreenWindow 也需要 show_all 让子控件（WebView）被分配尺寸；它不会出现在任何屏幕上。
    win.show_all();
    wv.load_uri(url);
}

/// cairo 截图表面 → 缩到 SHOT_W 宽的 JPEG data URL
fn surface_to_data_url(surface: gtk::cairo::Surface) -> Option<String> {
    let img = gtk::cairo::ImageSurface::try_from(surface).ok()?;
    let (w, h) = (img.width(), img.height());
    if w <= 0 || h <= 0 {
        return None;
    }
    let pb = gtk::gdk::pixbuf_get_from_surface(img.as_ref(), 0, 0, w, h)?;
    let pb = if w > SHOT_W {
        let th = ((h as f64) * (SHOT_W as f64) / (w as f64)).round().max(1.0) as i32;
        pb.scale_simple(SHOT_W, th, gtk::gdk_pixbuf::InterpType::Bilinear)?
    } else {
        pb
    };
    let bytes = pb.save_to_bufferv("jpeg", &[("quality", "82")]).ok()?;
    Some(format!(
        "data:image/jpeg;base64,{}",
        base64::engine::general_purpose::STANDARD.encode(&bytes)
    ))
}
