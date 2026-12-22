//! 应用设置与连接配置的持久化（JSON 文件，位于系统配置目录）。

use serde::{de::DeserializeOwned, Deserialize, Serialize};
use std::path::PathBuf;

use crate::error::{Error, Result};

/// 自定义主题：基于某个内置主题（base），覆盖部分颜色。
/// colors 直接透传给 xterm.js 的 ITheme，后端不关心具体键。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ThemeDef {
    pub id: String,
    pub name: String,
    /// "dark" | "light"，决定 UI 底色基调
    pub base: String,
    pub colors: serde_json::Map<String, serde_json::Value>,
}

/// 连接配置。密钥与密码为并列属性（可同时保存，0600 保护）；
/// 连接时按 auth 指定的主方式先尝试，失败后自动回退另一种凭据。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Profile {
    pub id: String,
    pub name: String,
    pub host: String,
    #[serde(default = "default_port")]
    pub port: u16,
    pub user: String,
    /// "key" | "password"（主认证方式；连接时先尝试此方式，失败后回退另一种）
    #[serde(default = "default_auth")]
    pub auth: String,
    #[serde(default)]
    pub key_path: Option<String>,
    /// 私钥内容（PEM 文本），自存于 profiles.json，不依赖外部文件
    #[serde(default)]
    pub key_data: Option<String>,
    /// 密码（持久化，0600 保护；密钥认证失败时自动回退使用）
    #[serde(default)]
    pub password: Option<String>,
    /// "manual" | "ssh_config"
    #[serde(default = "default_source")]
    pub source: String,
    /// 备注/标记，便于查找与展示
    #[serde(default)]
    pub note: Option<String>,
    /// 保活间隔（秒）
    #[serde(default)]
    pub keepalive: Option<u64>,
    /// 连接超时（秒）
    #[serde(default)]
    pub timeout: Option<u64>,
}

fn default_port() -> u16 {
    22
}
fn default_auth() -> String {
    "key".into()
}
fn default_source() -> String {
    "manual".into()
}
fn default_restore_size() -> u16 {
    78
}
fn default_max_image_mb() -> u16 {
    128
}
fn default_cursor_style() -> String {
    "block".to_string()
}
fn default_scrollback() -> u32 {
    12345
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct Settings {
    pub font_family: String,
    pub cjk_font_family: String,
    pub font_size: u16,
    /// CSS font-weight，Light = "300"
    pub font_weight: String,
    /// 当前主题 id（内置主题或自定义主题 id）
    pub theme: String,
    /// 标题栏颜色；None 表示跟随主题背景色
    pub titlebar_color: Option<String>,
    pub custom_themes: Vec<ThemeDef>,
    /// 背景不透明度 0.0 ~ 1.0（仅作用于终端底色）
    pub opacity: f64,
    /// 磨砂质感：终端背景的表面颗粒层（同色系噪点，不采样任何背景）
    pub frosted: bool,
    /// 磨砂程度 0–100（映射颗粒透明度）
    pub frost_strength: u16,
    /// 覆盖层材质：面板/弹窗/菜单/弹出层的材质（终端主体不参与，见 styles.css）
    #[serde(default)]
    pub overlay_material: OverlayMaterial,
    /// 覆盖层模糊半径（px，0–60）。毛玻璃与液态玻璃都消费此项；
    /// 「无」材质不做模糊，该档下滑杆隐藏。
    #[serde(default = "default_overlay_blur")]
    pub overlay_blur: f64,
    /// 面板不透明度 0.0–1.0（默认 0.25）。
    ///
    /// 独立于 `opacity`（背景不透明度，只作用于终端底色）：此项只决定覆盖层
    /// （面板/菜单/弹窗/弹出层）底色的 alpha，三档材质（无/毛玻璃/液态玻璃）都跟随。
    ///
    /// 0 = 面板底色完全透明，只剩模糊（液态/毛玻璃档下仍可辨认边界）；
    /// 1 = 接近实色。范围不做地板钳制 —— 对比度由用户按自己的壁纸自行权衡。
    #[serde(default = "default_overlay_alpha")]
    pub overlay_alpha: f64,
    /// 圆角级别："square" | "xs" | "sm" | "md" | "lg"
    pub corner_radius: String,
    /// 分屏分割线样式："faint"（高透明，默认）| "default"（淡灰细线）| "transparent"（绝对透明，仅保留拖拽命中区）
    #[serde(default = "default_divider_style")]
    pub divider_style: String,
    /// 标签页平分横向宽度
    pub tab_bar_fill: bool,
    /// 标签页字体（空 = 同主字体）
    pub tab_font_family: String,
    /// 标签页字号（0/不填 = 默认 12，不跟随终端字号）
    pub tab_font_size: u16,
    /// 显示终端滚动条（默认显示）
    pub show_scrollbar: bool,
    /// 顶栏显示系统占用（CPU 百分比 + 内存已用/总量）。默认开启。
    /// 关闭时前端不起轮询、不调命令，零开销；窄窗口下自动隐藏（与本开关无关）。
    #[serde(default = "default_true")]
    pub show_sys_stats: bool,
    /// 终端最大回滚行数（范围 5000–100000，默认 12345；非法值由前端回退默认）
    #[serde(default = "default_scrollback")]
    pub scrollback: u32,
    /// WebGL 硬件加速渲染（默认关闭；开启后走 WebGL，软渲染/驱动异常时可回退 Canvas）
    pub webgl: bool,
    /// 新建标签页行为："local"（直接本地终端）| "dialog"（弹出连接选择）
    pub new_tab_mode: String,
    /// 断线自动重连（默认开启）
    pub auto_reconnect: bool,
    pub copy_on_select: bool,
    /// 上传遇同名文件时提示确认；默认 false（直接覆盖）
    pub confirm_overwrite: bool,
    /// 默认下载目录（空 = 自动，系统 Downloads）
    pub download_dir: String,
    /// 每次下载都询问保存位置
    pub ask_download_location: bool,
    /// 追踪远程工作目录（连接时注入隐形 PID 标记，用 /proc 读实时 cwd）
    pub track_remote_cwd: bool,
    /// 记住最后的会话：下次启动自动重开并连接（默认开启，多实例下按 slot 分片恢复）
    pub restore_session: bool,
    /// 窗口还原尺寸（屏幕占比百分比 35-90，默认 78）
    #[serde(default = "default_restore_size")]
    pub restore_size: u16,
    /// 图片预览单张上限（MB），范围 32–512，默认 128
    #[serde(default = "default_max_image_mb")]
    pub max_image_mb: u16,
    /// 光标样式："block" | "bar"
    #[serde(default = "default_cursor_style")]
    pub cursor_style: String,
    /// 光标颜色（#rrggbb）；None 表示跟随主题
    #[serde(default)]
    pub cursor_color: Option<String>,
    /// 自定义快捷键：动作 → 组合键（仅存与默认不同的覆盖项）
    #[serde(default)]
    pub keybindings: std::collections::HashMap<String, String>,
    /// 标签页快速定位（数字键 1–9，0 表示第 10 个）的主修饰键。
    /// 不用单键 Alt：Alt+数字在桌面环境/终端里占用多。
    #[serde(default)]
    pub quick_switch_modifier: QuickSwitchModifier,
    /// 是否启用最小对比度提亮（MCR）
    #[serde(default = "default_mcr_enabled")]
    pub mcr_enabled: bool,
    /// MCR 最大值（1.1–2.0，默认 1.6），暗色高不透明度段使用
    #[serde(default = "default_mcr_max")]
    pub mcr_max: f64,
    /// 本地终端 shell：空/"default"/"默认" 表示自动推断；否则为命令名或路径
    #[serde(default)]
    pub shell: String,
    /// 壁纸轮播：**旧单目录字段**，仅用于读取旧配置做迁移，不再写入 UI。
    /// 保留字段本身是为了让旧 settings.json 能正常反序列化（serde 忽略未知键，
    /// 但保留它才能让 migrate_wallpaper_dirs 读到原值）。
    #[serde(default)]
    pub wallpaper_dir: String,
    /// 壁纸轮播目录列表（最多 5 个，空 = 关闭壁纸，退回纯色底）。
    ///
    /// 每个目录的扫描规则：**本层有图就只用本层，一张都没有才扫一层子目录**。
    /// 这样「一个装满图的目录」不会被其子目录里的图稀释，而「按主题分了子目录
    /// 的父目录」也能直接用。汇总上限 300 张，按目录数均分配额（见 wallpaper_list）。
    #[serde(default)]
    pub wallpaper_dirs: Vec<String>,
    /// 壁纸来源：内置 SVG / 内置图片 / 自选目录 / 组合。
    ///
    /// 用枚举而非 String：非法值在反序列化阶段收敛（同 OverlayMaterial），
    /// 不需要在读取、迁移、前端三处各归一一次 —— 那正是判据漂移的来源。
    #[serde(default)]
    pub wallpaper_source: WallpaperSource,
    /// 内置 HTML 档选中的页面**文件名**（仅 wallpaper_source = builtinHtml 时生效）。
    ///
    /// 存文件名而非全路径：配置域路径随用户/平台变，存全路径换机即失效。
    /// 空串 = 未选，取列表首个。HTML 档不轮播（页面是完整渲染上下文，
    /// 反复重建 iframe 的代价远高于换图），故需要一个显式选择项。
    #[serde(default)]
    pub wallpaper_html: String,
    /// 组合模式：是否纳入内置图片（仅 wallpaper_source = combo 时生效）
    #[serde(default = "default_true")]
    pub wallpaper_combo_image: bool,
    /// 壁纸轮播间隔（秒，5–7200，即最长 2 小时）
    #[serde(default = "default_wallpaper_interval")]
    pub wallpaper_interval: u16,
    /// 壁纸压暗 0.0–1.0：叠在图片上的暗层强度，保证终端文字可读
    #[serde(default = "default_wallpaper_dim")]
    pub wallpaper_dim: f64,
    /// 顶栏不透明度 0.0–1.0（默认 1.0=实色）。语义是「不透明度」：0=全透、1=实色。
    #[serde(default = "default_titlebar_alpha")]
    pub titlebar_alpha: f64,
    /// 终端玻璃的底色不透明度 0.0–1.0（默认 0.5）。
    /// 与全局 `opacity` 独立：`opacity` 影响整体（含面板等），此项只作用于终端玻璃层。
    /// 0 = 彻底透明（只保留模糊），1 = 几乎不透明的实色。
    #[serde(default = "default_glass_alpha")]
    pub glass_alpha: f64,
    /// 终端玻璃的模糊半径 px（0–120，默认 0）。
    /// 独立于面板的 `--mat-backdrop`，因此改这里只影响终端，不波及面板/菜单/弹窗。
    /// 0 = 不模糊（纯半透明），120 = 极模糊。
    #[serde(default = "default_glass_blur")]
    pub glass_blur: u16,
}

fn default_mcr_enabled() -> bool {
    true
}
fn default_true() -> bool {
    true
}

/// 壁纸来源。序列化为 camelCase 字符串，与前端 union 一一对应。
///
/// 内置素材的目录由后端解析（`wallpapers_dir()/images`、`wallpapers_dir()/html`），
/// 不由前端拼路径 —— 否则「配置域" 与 "包内路径" 两套判据会漂移。
///
/// 内置 SVG 档已于 1.1.4 退役（用户裁定）：含 SMIL 的矢量壁纸每帧整图重栅格化，
/// 代价随 path 数放大（P39 实测 lit-mountain p95 119ms vs 位图 23ms）。
/// 旧配置里的 "builtinSvg" 由下方 TryFrom 的 `_ =>` 兜底收敛为默认档（关闭），
/// 用户自选目录里的 .svg 仍然支持（护栏见 lib.rs 的 is_wallpaper_file）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "String", into = "String")]
pub enum WallpaperSource {
    /// 真关闭：不列目录、不轮播、不加载任何壁纸。
    /// 与「目录为空时的隐式退化」不同 —— 那是运行期发现无内容才退回纯色，
    /// 这里在设置层就明确表达意图，连一次目录扫描都不做。
    Off,
    /// 只用内置图片
    BuiltinImage,
    /// 只用内置 HTML（自带脚本与 WebGL 的动态背景）。
    /// 走 wallpaper:// 自定义协议加载 —— file:// 下 ES module 会被 CORS 拒
    /// （实测：Cross-origin script load denied by CORS policy）。
    BuiltinHtml,
    /// 只用用户自选目录
    Directory,
    /// 组合：内置图片 / 自选目录 的并集（按开关取用）
    Combo,
}

impl Default for WallpaperSource {
    fn default() -> Self {
        // 关闭（用户裁定 2026-12-22）：新装默认不显示壁纸，回到纯色背景，
        // 背景不透明度与磨砂质感直接生效，且不再有任何壁纸开销。
        Self::Off
    }
}

impl std::fmt::Display for WallpaperSource {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Off => "off",
            Self::BuiltinImage => "builtinImage",
            Self::BuiltinHtml => "builtinHtml",
            Self::Directory => "directory",
            Self::Combo => "combo",
        })
    }
}

impl From<WallpaperSource> for String {
    fn from(s: WallpaperSource) -> Self {
        s.to_string()
    }
}

impl TryFrom<String> for WallpaperSource {
    type Error = std::convert::Infallible;
    /// 非法值不报错，降级为**默认档**（关闭：新装默认不显示壁纸）。
    /// 用 Infallible 保证损坏的 settings.json 不会让整份配置反序列化失败。
    ///
    /// ⚠ "off" 必须**显式**匹配：下面有 `_ =>` 兜底，漏写会让用户选了「关闭」
    ///    重启后静默变回内置档 —— 表现为「关闭不生效」，且极难归因。
    /// 已退役的 "builtinSvg" 刻意不写分支：落到 `_ =>` 收敛为默认档（关闭），
    /// 不与 "builtinImage" 匹配（该档的素材已不再随包分发）。
    fn try_from(s: String) -> std::result::Result<Self, Self::Error> {
        Ok(match s.as_str() {
            "off" => Self::Off,
            // ⚠ "builtinImage" 必须显式匹配：默认档是 Off 后，漏写会落到 `_ =>`
            //    被静默收敛成「关闭」—— 表现为「选了内置图片、重启后壁纸没了」。
            "builtinImage" => Self::BuiltinImage,
            "builtinHtml" => Self::BuiltinHtml,
            "directory" => Self::Directory,
            "combo" => Self::Combo,
            _ => Self::default(),
        })
    }
}
fn default_mcr_max() -> f64 {
    1.6
}
/// 标签页快速定位（数字键）的主修饰键。
///
/// 与 `OverlayMaterial` 同一套收敛策略：非法值在**反序列化阶段**收敛为 Ctrl，
/// 不让手改坏的 settings.json 拖垮整份配置。序列化为 camelCase 字符串，
/// 与前端 union 一一对应（"ctrl" | "ctrlShift" | "ctrlAlt"）。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", try_from = "String", into = "String")]
pub enum QuickSwitchModifier {
    Ctrl,
    CtrlShift,
    CtrlAlt,
}

impl Default for QuickSwitchModifier {
    fn default() -> Self {
        Self::Ctrl
    }
}

impl std::fmt::Display for QuickSwitchModifier {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::Ctrl => "ctrl",
            Self::CtrlShift => "ctrlShift",
            Self::CtrlAlt => "ctrlAlt",
        })
    }
}

impl From<QuickSwitchModifier> for String {
    fn from(m: QuickSwitchModifier) -> Self {
        m.to_string()
    }
}

impl TryFrom<String> for QuickSwitchModifier {
    type Error = std::convert::Infallible;
    /// 非法值不报错，降级为默认档 Ctrl（最常用、且不依赖 Shift/Alt 组合）。
    fn try_from(s: String) -> std::result::Result<Self, Self::Error> {
        Ok(match s.as_str() {
            "ctrlShift" => Self::CtrlShift,
            "ctrlAlt" => Self::CtrlAlt,
            _ => Self::Ctrl,
        })
    }
}
/// 覆盖层材质。用枚举而非 String：非法值在**反序列化阶段**就收敛为 None，
/// 而不是散落在读路径/写路径/前端三处各归一一次（那正是漂移的来源）。
/// 序列化仍是 "none"/"blur"/"liquid" 三个字符串，与前端 union 一一对应。
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase", try_from = "String", into = "String")]
pub enum OverlayMaterial {
    None,
    Blur,
    Liquid,
}

impl Default for OverlayMaterial {
    fn default() -> Self {
        Self::Liquid
    }
}

impl std::fmt::Display for OverlayMaterial {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(match self {
            Self::None => "none",
            Self::Blur => "blur",
            Self::Liquid => "liquid",
        })
    }
}

impl From<OverlayMaterial> for String {
    fn from(m: OverlayMaterial) -> Self {
        m.to_string()
    }
}

impl TryFrom<String> for OverlayMaterial {
    type Error = std::convert::Infallible;
    /// 非法值不报错，一律降级为 None（可读性最高的一档）。
    /// 用 Infallible 是为了让损坏的 settings.json 不至于整份反序列化失败、
    /// 连带丢掉用户的其它设置。
    fn try_from(s: String) -> std::result::Result<Self, Self::Error> {
        Ok(match s.as_str() {
            "blur" => Self::Blur,
            "liquid" => Self::Liquid,
            _ => Self::None,
        })
    }
}

fn default_overlay_blur() -> f64 {
    // 9px（用户裁定 2026-12-22）：覆盖层默认模糊半径。
    9.0
}

fn default_overlay_alpha() -> f64 {
    // 0.25（用户裁定 2026-12-22）：面板要明显透出背后的模糊，而不是一块实板。
    // 该值只决定覆盖层底色 alpha，终端底色由 `opacity` 独立控制。
    0.25
}

/// 分割线默认样式：高透明（用户裁定 2026-12-22）。非法值在读取路径收敛到此。
fn default_divider_style() -> String {
    "faint".into()
}

impl Default for Settings {
    fn default() -> Self {
        Settings {
            // 字重并入字体名，不再全局强制字重；内置等宽/CJK 默认均用 Regular（常规），
            // 配合各自内置的真 Bold 字形，避免 xterm(canvas) 渲染下 Light 过细、CJK 伪粗。
            font_family: "JetBrains Mono NL".into(),
            cjk_font_family: "Noto Sans CJK SC".into(),
            font_size: 16,
            // 保留字段仅为兼容；终端一律用 normal，字重由所选字体名承载
            font_weight: "normal".into(),
            // 默认：暗色主题 + 不透明背景
            theme: "dark".into(),
            titlebar_color: None,
            custom_themes: Vec::new(),
            opacity: 1.0,
            frosted: true,
            frost_strength: 20,
            overlay_material: OverlayMaterial::Liquid,
            overlay_blur: default_overlay_blur(),
            overlay_alpha: default_overlay_alpha(),
            corner_radius: "md".into(),
            divider_style: default_divider_style(),
            tab_bar_fill: true,
            tab_font_family: String::new(),
            tab_font_size: 12,
            show_scrollbar: true,
            show_sys_stats: true,
            scrollback: 12345,
            webgl: false,
            new_tab_mode: "local".into(),
            auto_reconnect: true,
            copy_on_select: true,
            confirm_overwrite: false,
            download_dir: String::new(),
            ask_download_location: false,
            track_remote_cwd: true,
            restore_session: true,
            restore_size: 78,
            max_image_mb: 128,
            cursor_style: "block".into(),
            cursor_color: None,
            keybindings: std::collections::HashMap::new(),
            quick_switch_modifier: QuickSwitchModifier::default(),
            mcr_enabled: true,
            mcr_max: 1.6,
            shell: String::new(),
            // 壁纸默认指向项目自带的 images/（仓库内路径）。
            // 用编译期 CARGO_MANIFEST_DIR 定位仓库根，避免写死绝对路径 ——
            // 换机器、换检出目录都不用改配置；找不到就静默退回纯色底。
            // 旧字段留空：新装直接走 wallpaper_dirs，不再产生需要迁移的旧值
            wallpaper_dir: String::new(),
            wallpaper_dirs: {
                let d = default_wallpaper_dir();
                if d.is_empty() { Vec::new() } else { vec![d] }
            },
            wallpaper_source: WallpaperSource::default(),
            wallpaper_html: String::new(),
            wallpaper_combo_image: true,
            wallpaper_interval: default_wallpaper_interval(),
            wallpaper_dim: default_wallpaper_dim(),
            titlebar_alpha: default_titlebar_alpha(),
            glass_alpha: default_glass_alpha(),
            glass_blur: default_glass_blur(),
        }
    }
}

/// 侧面板配置，**按 slot 分片**（sidepanel-<slot>.json）—— 与 session 同一套多实例语义：
/// 每个实例各持一份，互不覆盖（不同实例可有不同的侧栏布局/宽度/位置）。
///
/// 1.3.8/1.3.9 曾把这些字段放在统一的 settings.json 里（多实例共享，改一处全实例变），
/// 现改为实例级：`load_side_panel` 在 slot 0 首次读取时从旧 settings.json 迁移一次。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidePanelConfig {
    /// 是否显示（默认开启）
    #[serde(default = "default_true")]
    pub enabled: bool,
    /// 位置："left" | "right"（默认 "left"）
    #[serde(default = "default_side_panel_position")]
    pub position: String,
    /// 宽度占内容区比例（0.10–0.35，默认 0.20）
    #[serde(default = "default_side_panel_width")]
    pub width: f64,
    /// 不透明度 0–1（默认 0 = 不铺底色、与终端一致；>0 额外叠一层主题底色）
    #[serde(default = "default_side_panel_opacity")]
    pub opacity: f64,
    /// 组件布局：blocks 数组，后端不解释结构、原样透传；
    /// 前端 `sanitizeLayout` 负责校验（唯一判据），缺省回默认 [{kind:"tabs"}]。
    #[serde(default = "default_side_panel_blocks")]
    pub blocks: serde_json::Value,
    /// 侧栏组件标题字号（px，10–20，默认 13 = 比正文字号大一号以突出标题）。
    /// 作用于抽屉折叠头标题与「标签页列表」块的每行标题首行。
    #[serde(default = "default_side_panel_widget_title_size")]
    pub widget_title_size: u16,
    /// 抽屉组件标题颜色（`#rrggbb`；None = 跟随主题，默认）。
    #[serde(default)]
    pub widget_title_color: Option<String>,
}

impl Default for SidePanelConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            position: default_side_panel_position(),
            width: default_side_panel_width(),
            opacity: default_side_panel_opacity(),
            blocks: default_side_panel_blocks(),
            widget_title_size: default_side_panel_widget_title_size(),
            widget_title_color: None,
        }
    }
}

impl SidePanelConfig {
    /// 归一：位置非法→left；宽度夹到 [0.10, 0.35]；不透明度夹到 [0, 1]（非有限值回默认）；
    /// 组件标题字号夹到 [10, 20]；标题颜色非法（不是 `#rrggbb`）→ None（跟随主题）。
    pub fn normalize(&mut self) {
        self.position = normalize_side_panel_position(&self.position);
        self.width = clamp_side_panel_width(self.width);
        self.opacity = clamp_side_panel_opacity(self.opacity);
        self.widget_title_size = clamp_side_panel_widget_title_size(self.widget_title_size);
        self.widget_title_color = self.widget_title_color.take().and_then(|c| normalize_hex_color(&c));
    }
}

/// 侧面板的**增量补丁**：只覆盖出现的字段（None = 不改）。
/// 拖宽度只发 width、设置弹窗只发四个基础项，互不覆盖对方刚改的字段。
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SidePanelPatch {
    pub enabled: Option<bool>,
    pub position: Option<String>,
    pub width: Option<f64>,
    pub opacity: Option<f64>,
    pub blocks: Option<serde_json::Value>,
    pub widget_title_size: Option<u16>,
    pub widget_title_color: Option<String>,
}

impl SidePanelConfig {
    pub fn apply_patch(&mut self, p: &SidePanelPatch) {
        if let Some(v) = p.enabled {
            self.enabled = v;
        }
        if let Some(v) = &p.position {
            self.position = v.clone();
        }
        if let Some(v) = p.width {
            self.width = v;
        }
        if let Some(v) = p.opacity {
            self.opacity = v;
        }
        if let Some(v) = &p.blocks {
            self.blocks = v.clone();
        }
        if let Some(v) = p.widget_title_size {
            self.widget_title_size = v;
        }
        if let Some(v) = &p.widget_title_color {
            self.widget_title_color = Some(v.clone());
        }
        self.normalize();
    }
}

fn default_side_panel_position() -> String {
    "left".into()
}

fn default_side_panel_width() -> f64 {
    0.20
}

fn default_side_panel_opacity() -> f64 {
    0.0
}

/// 侧栏组件标题字号默认值：13px（比侧栏正文字号 12px 大一号，突出组件标题）。
fn default_side_panel_widget_title_size() -> u16 {
    13
}

/// 默认侧栏布局：只有一个「标签页列表块」。
fn default_side_panel_blocks() -> serde_json::Value {
    serde_json::json!([{ "kind": "tabs" }])
}

fn default_wallpaper_interval() -> u16 {
    10
}

fn default_wallpaper_dim() -> f64 {
    0.35
}

fn default_titlebar_alpha() -> f64 {
    // 1.0（2026-12-22 用户裁定「顶栏默认改到 100% 不透明度」）：顶栏默认实色，
    // 不被下层的终端底色冲淡（此前 0.95 会把 #0a0b0c 混向终端底色，观感变浅）。
    1.0
}

fn default_glass_alpha() -> f64 {
    // 50%：用户裁定的默认观感（原先 0.55 偏实，壁纸存在感不足）
    0.5
}

fn default_glass_blur() -> u16 {
    // 25px：用户裁定的默认观感（原为 0 = 只保留半透明底色，
    // 玻璃在壁纸上缺乏「材质感」，与液态玻璃档的 20px 观感割裂）。
    // 取值理由：与 LIQUID_BLUR_PX（20）同量级，略高以补偿终端整屏面积的观感衰减；
    // 仍在 0–120 全量程内，用户可自行调低到 0 退回旧行为。
    25
}

/// 默认壁纸目录：~/.config/liquidio/wallpapers/（由包内素材首次启动播种而来）。
///
/// 为什么不再用编译期仓库路径：那样只在开发机有效 —— 装成 deb 到别的机器时
/// 该路径不存在，壁纸会静默消失。改为配置域后，包内素材在 setup 阶段被播种到这里，
/// 用户也可以直接往该目录增删图片。
fn default_wallpaper_dir() -> String {
    // 这里不能返回 Result（Default 实现里不好处理）；失败就给空串 = 关闭壁纸
    wallpapers_dir()
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 会话中一个标签页的可持久化描述（不含任何机密）。
/// 远程连接只记录来源连接项 id，恢复时据此从 profiles.json 取回完整参数（含密钥）；
/// 临时/手输、或未保存为连接项的连接 profile_id 为 None，不予恢复。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SessionTab {
    /// 是否本地终端
    pub local: bool,
    pub name: String,
    #[serde(default)]
    pub profile_id: Option<String>,
    /// 分屏结构快照（结构+比例的递归 JSON）。后端不解释其形状，原样透传给前端重放；
    /// 缺省 = 单 pane。
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub layout: Option<serde_json::Value>,
    /// 本地终端首个 pane 的起始工作目录，恢复时传给 shell 启动
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cwd: Option<String>,
    /// liossh park 模式的连接项 ID：本地终端 + liossh 进入的 SSH 连接，恢复时自动重连
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub liossh_profile: Option<String>,
    /// liossh 自动恢复连续失败次数；成功连接后归零，超过阈值（12）则放弃重试
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub liossh_retries: Option<u32>,
}

/// 会话快照：标签列表 + 关闭时的活动标签序号。
///
/// 落盘格式兼容两代：旧版是裸数组 `[SessionTab]`，新版是 `{tabs, active}`。
/// 用 untagged 枚举承接，读旧写新，无需迁移步骤。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(untagged)]
pub enum SessionSnapshot {
    /// 旧格式：只有标签列表，活动序号未知（恢复时回退首个）
    Legacy(Vec<SessionTab>),
    /// 新格式：active 为关闭时活动标签在列表中的序号；None = 未记录
    Current {
        tabs: Vec<SessionTab>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        active: Option<usize>,
    },
}

impl SessionSnapshot {
    pub fn tabs(&self) -> &[SessionTab] {
        match self {
            Self::Legacy(t) => t,
            Self::Current { tabs, .. } => tabs,
        }
    }
    pub fn active(&self) -> Option<usize> {
        match self {
            Self::Legacy(_) => None,
            Self::Current { active, .. } => *active,
        }
    }
}

impl Default for SessionSnapshot {
    fn default() -> Self {
        Self::Current { tabs: Vec::new(), active: None }
    }
}

pub(crate) fn config_dir() -> Result<PathBuf> {
    let dir = dirs::config_dir()
        .ok_or_else(|| Error::msg("无法定位系统配置目录"))?
        .join("liquidio");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub(crate) fn settings_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("settings.json"))
}

/// 壁纸目录：~/.config/liquidio/wallpapers/
///
/// 为什么用配置域而不是包里直接读：装到只读位置（/usr/lib/...）时无法写，
/// 且用户要能自行增删图片。故包内只作为**素材来源**，首次启动播种到这里，
/// 之后一切以本目录为准 —— 用户换图、加图都只需动这一个目录。
pub fn wallpapers_dir() -> Result<PathBuf> {
    let dir = config_dir()?.join("wallpapers");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// 内置 SVG 档**已退役**（1.1.4）。此函数只用于回收老用户的遗留目录，
/// 刻意**不做 create_dir_all** —— 那个副作用会让「删掉的目录被自己建回来」。
fn builtin_svgs_legacy_dir() -> Result<PathBuf> {
    Ok(wallpapers_dir()?.join("svgs"))
}

/// 内置图片素材目录：~/.config/liquidio/wallpapers/images/
pub fn builtin_image_dir() -> Result<PathBuf> {
    let dir = wallpapers_dir()?.join("images");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// 内置 HTML 素材目录：~/.config/liquidio/wallpapers/html/
///
/// 与 images 不同，这里**含子目录**（three/ 等脚本资源）：
/// HTML 用相对路径 import 它们，故播种必须递归，否则页面加载即失败。
pub fn builtin_html_dir() -> Result<PathBuf> {
    let dir = wallpapers_dir()?.join("html");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

/// 内置素材播种的版本戳文件：`<配置域>/wallpapers/.seeded-version`
///
/// 为什么不靠「目录是否为空」判断：内置素材会随版本增删（本次新增 tao-flow2.html
/// 就是例子），只看目录非空会把**新版本新增的素材永久挡在门外** —— 升级用户的
/// 设置面板里根本列不出新页面。用版本戳记录「上次按哪一版同步过」，版本一变
/// 就重新对比一次，才是可随版本演进收敛的做法。
///
/// 为什么不是每档一个戳：内置档（images/html）由同一次安装一起播种，
/// 共用一个戳能保证它们始终处于同一版本，不会出现「图片更新了、HTML 没更新」
/// 的半新半旧状态。
/// 的半新半旧状态。
fn seed_version_path() -> Result<PathBuf> {
    Ok(wallpapers_dir()?.join(".seeded-version"))
}

/// 读取已播种版本。读不到 / 内容非法 → None（视为从未播种过）。
fn read_seed_version() -> Option<String> {
    let p = seed_version_path().ok()?;
    let s = std::fs::read_to_string(p).ok()?;
    let s = s.trim();
    if s.is_empty() {
        None
    } else {
        Some(s.to_string())
    }
}

/// 把包内自带的壁纸同步到配置目录。
///
/// 判据是**版本戳文本**（`wallpapers/.seeded-version`）：
///   · 文本一致 → 直接返回，什么都不做。**用户删掉的素材不会被补回**，
///     删除是用户的正当意图；想拿回内置素材，删掉版本戳文件再重启即可。
///   · 文本不同 / 文件不存在 → 同步一次，然后写入新版本。
///
/// 同步规则（只在版本变化时发生）：
///   · 包内有的文件 → 一律**直接覆盖**到配置域。版本变化即素材换代，
///     内置页面/图片/脚本都是产品资产，以包内为准；
///   · 配置域有、包内没有 → **保留**（用户自加的东西绝不动）。
///
/// 为什么不做内容比对：版本戳已经决定了「要不要同步」，没必要再逐字节比；
/// 同一个版本只在升级后同步一次，写盘量本来就很小。
///
/// ⚠ 1.1.4 起内置 SVG 档退役，本函数多了一项**一次性回收**：版本变化时把
///   配置域的 `wallpapers/svgs/` 整目录删掉（用户裁定）。删除只在「版本变化」
///   这一分支里发生一次，绝不在每次启动都执行 —— 否则用户后来自己新建的
///   svgs/ 会被无声清空，那是数据损失而不是退役。
///
/// 任何失败都静默（壁纸是装饰，不能因此让应用起不来）；返回实际写下的文件数。
pub fn seed_bundled_wallpapers(bundled: &std::path::Path) -> usize {
    if !bundled.is_dir() {
        return 0;
    }

    let want = env!("CARGO_PKG_VERSION");
    if read_seed_version().as_deref() == Some(want) {
        return 0;
    }

    let mut n = 0usize;
    for (sub, dest) in [
        ("images", builtin_image_dir()),
        ("html", builtin_html_dir()),
    ] {
        let src = bundled.join(sub);
        let (Ok(src), Ok(dst)) = (src.canonicalize(), dest) else {
            continue;
        };
        if src.is_dir() {
            n += copy_tree(&src, &dst);
        }
    }

    // 退役回收：内置 SVG 档已不存在，配置域里那份遗留目录一并清掉。
    // 放在播种之后：万一回收失败，至少新素材已经到位。
    if let Ok(dir) = builtin_svgs_legacy_dir() {
        if dir.is_dir() {
            let _ = std::fs::remove_dir_all(&dir);
        }
    }

    // 改名回收（1.2.3）：旧的 lit-mountain.html 已被 moon-light.html 取代。
    // copy_tree 只增不删，不显式删掉它就会在配置域永久留一份僵尸页面 ——
    // 它仍会出现在选择器列表里，点开是同一幅画，用户无从分辨哪个是活的。
    // 只在「版本变化」分支执行一次（同 svgs 的规矩），不碰用户自加的文件：
    // 只删这一个确切文件名，不删目录。
    if let Ok(dir) = builtin_html_dir() {
        let _ = std::fs::remove_file(dir.join("lit-mountain.html"));
    }

    // 版本戳最后写：中途失败就不写，下次启动重试（同步幂等，重试无副作用）
    if let Ok(p) = seed_version_path() {
        let _ = std::fs::write(p, want);
    }
    n
}

/// 把 `src` 整树复制进 `dst`，同名文件直接覆盖，返回写下的文件数。
///
/// 只往 `dst` 里加/改，从不删除 —— 用户在配置域自加的文件因此天然被保留。
fn copy_tree(src: &std::path::Path, dst: &std::path::Path) -> usize {
    let Ok(entries) = std::fs::read_dir(src) else {
        return 0;
    };
    let mut n = 0usize;
    for entry in entries.flatten() {
        let p = entry.path();
        let Some(name) = p.file_name() else { continue };
        let out = dst.join(name);

        if p.is_dir() {
            if std::fs::create_dir_all(&out).is_ok() {
                n += copy_tree(&p, &out);
            }
        } else if p.is_file() && std::fs::copy(&p, &out).is_ok() {
            n += 1;
        }
    }
    n
}

pub(crate) fn profiles_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("profiles.json"))
}

/// 多实例分片：每个进程的 session 存于 session-<slot>.json，互不覆盖
pub(crate) fn session_path(slot: usize) -> Result<PathBuf> {
    Ok(config_dir()?.join(format!("session-{}.json", slot)))
}

/// 旧版扁平 session.json 路径（仅迁移到分片格式时使用）
fn legacy_session_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("session.json"))
}

/// 已知主机指纹存储路径（TOFU 模型）
pub fn known_hosts_path() -> Result<PathBuf> {
    Ok(config_dir()?.join("known_hosts.json"))
}

/// liosshx 活跃连接的租约目录（跨进程可见）。
///
/// 为什么需要：liosshx 是独立二进制，它的连接不进 Tauri 进程的 AppState.conns，GUI 侧
/// 看不见，也就无法被 `liossh listconn` 列出或被终止。此目录把「GUI 连接」与「CLI 连接」
/// 两个宇宙拼成一张视图。pub 是因为 liosshx bin 只能通过库 crate 访问路径。
pub fn conns_dir() -> Result<PathBuf> {
    let dir = config_dir()?.join("conns");
    std::fs::create_dir_all(&dir)?;
    // 目录 0700（同 bin_dir，不能用 set_owner_only——那是 0600，会抹掉目录 x 权限
    // 导致后续 open 全部失败）；目录里是本人连接的主机/用户清单，不给其他用户读
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// 随应用注入本地 shell 的辅助命令目录（config/liquidio/bin），如 liossh。
/// 仅本地终端会把它追加到 PATH 末尾；远程连接不注入。目录置 0700，避免他人写入植入可执行。
pub fn bin_dir() -> Result<PathBuf> {
    let dir = config_dir()?.join("bin");
    std::fs::create_dir_all(&dir)?;
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700));
    }
    Ok(dir)
}

/// 读取 JSON 文件为某类型；文件缺失或损坏返回默认值（损坏时备份原文件）。
fn read_json_or_default<T: serde::de::DeserializeOwned + Default>(path: &PathBuf) -> T {
    let content = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(_) => return T::default(),
    };
    match serde_json::from_str(&content) {
        Ok(v) => v,
        Err(_) => {
            let _ = std::fs::rename(path, path.with_extension("json.bak"));
            T::default()
        }
    }
}

/// 仅属主可读写（0600）。私钥等机密以文件形式存于配置目录，用权限而非加密保护。
#[cfg(unix)]
pub fn set_owner_only(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}
#[cfg(not(unix))]
pub fn set_owner_only(_path: &std::path::Path) {}

fn write_json<T: Serialize>(path: &PathBuf, value: &T) -> Result<()> {
    let json =
        serde_json::to_string_pretty(value).map_err(|e| Error::msg(format!("序列化失败: {e}")))?;
    // 原子写入：先写临时文件并设 0600，再 rename，避免半写损坏与短暂的宽松权限窗口
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    set_owner_only(&tmp);
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// 跨进程文件锁保护的读-改-写事务：flock 独占锁 → 读 → 改 → 写 → 释放。
/// 防多进程并发修改共享配置（settings/profiles/known_hosts）导致 lost update。
/// 原子写入已防"半写"，但 read-modify-write 仍需文件锁串行化，否则后写覆盖先写。
pub(crate) fn update_locked<T, F>(path: &PathBuf, f: F) -> Result<()>
where
    T: DeserializeOwned + Default + Serialize,
    F: FnOnce(&mut T) -> Result<()>,
{
    let lock_path = path.with_extension("json.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&lock_path)?;
    fs2::FileExt::lock_exclusive(&lock_file)?;
    let result = (|| {
        let mut v: T = read_json_or_default(path);
        f(&mut v)?;
        write_json(path, &v)
    })();
    fs2::FileExt::unlock(&lock_file)?;
    result
}

/// 同 update_locked，但返回修改后的值，供调用方同步内存缓存。
pub(crate) fn update_locked_return<T, F>(path: &PathBuf, f: F) -> Result<T>
where
    T: DeserializeOwned + Default + Serialize,
    F: FnOnce(&mut T) -> Result<()>,
{
    let lock_path = path.with_extension("json.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&lock_path)?;
    fs2::FileExt::lock_exclusive(&lock_file)?;
    let result = (|| {
        let mut v: T = read_json_or_default(path);
        f(&mut v)?;
        write_json(path, &v)?;
        Ok(v)
    })();
    fs2::FileExt::unlock(&lock_file)?;
    result
}

// ---------- 连接项（独立文件 profiles.json）----------

pub fn load_profiles() -> Vec<Profile> {
    match profiles_path() {
        Ok(p) => read_json_or_default(&p),
        Err(_) => Vec::new(),
    }
}

// ---------- 会话（按 slot 分片：session-<slot>.json）----------

pub fn load_session(slot: usize) -> SessionSnapshot {
    match session_path(slot) {
        Ok(p) => {
            // 首次升级到多实例分片：slot 0 且 session-0.json 不存在时，
            // 从旧版扁平 session.json 迁移内容，原文件改名 .bak 保留
            if slot == 0 && !p.exists() {
                if let Ok(legacy) = legacy_session_path() {
                    if legacy.exists() {
                        if let Ok(content) = std::fs::read_to_string(&legacy) {
                            // 旧扁平文件是裸数组，SessionSnapshot::Legacy 直接承接
                            if let Ok(snap) = serde_json::from_str::<SessionSnapshot>(&content) {
                                let _ = write_json(&p, &snap);
                                let _ = std::fs::rename(&legacy, legacy.with_extension("json.bak"));
                                return snap;
                            }
                        }
                    }
                }
            }
            read_json_or_default(&p)
        }
        Err(_) => SessionSnapshot::default(),
    }
}

pub fn save_session(slot: usize, tabs: &[SessionTab], active: Option<usize>) -> Result<()> {
    let snap = SessionSnapshot::Current { tabs: tabs.to_vec(), active };
    write_json(&session_path(slot)?, &snap)
}

// ---------- 侧面板配置（按 slot 分片：sidepanel-<slot>.json）----------

/// 侧面板配置路径：每个实例 slot 各一份，语义与 session-<slot>.json 一致。
pub(crate) fn sidepanel_path(slot: usize) -> Result<PathBuf> {
    Ok(config_dir()?.join(format!("sidepanel-{}.json", slot)))
}

/// 从旧版 settings.json 迁移侧面板字段（1.3.8/1.3.9 曾把它们放在统一 settings.json 里）。
/// 返回 None 表示旧文件里没有这些字段（新装 / 未用过侧栏）→ 用默认值。
fn legacy_side_panel_from_settings() -> Option<SidePanelConfig> {
    let p = settings_path().ok()?;
    let raw = read_json_value(&p)?;
    let has_any = [
        "sidePanelEnabled",
        "sidePanelPosition",
        "sidePanelWidth",
        "sidePanelOpacity",
        "sidePanelBlocks",
    ]
    .iter()
    .any(|k| raw.get(*k).is_some());
    if !has_any {
        return None;
    }
    let mut cfg = SidePanelConfig::default();
    if let Some(v) = raw.get("sidePanelEnabled").and_then(|v| v.as_bool()) {
        cfg.enabled = v;
    }
    if let Some(v) = raw.get("sidePanelPosition").and_then(|v| v.as_str()) {
        cfg.position = v.to_string();
    }
    if let Some(v) = raw.get("sidePanelWidth").and_then(|v| v.as_f64()) {
        cfg.width = v;
    }
    if let Some(v) = raw.get("sidePanelOpacity").and_then(|v| v.as_f64()) {
        cfg.opacity = v;
    }
    if let Some(v) = raw.get("sidePanelBlocks") {
        if !v.is_null() {
            cfg.blocks = v.clone();
        }
    }
    // 旧 default 0.5 的语义迁移（与 migrate_side_panel_opacity 同一判据）
    if (cfg.opacity - 0.5).abs() < f64::EPSILON {
        cfg.opacity = 0.0;
    }
    cfg.normalize();
    Some(cfg)
}

/// 读取该 slot 的侧面板配置。
/// 文件不存在时：slot 0 尝试从旧 settings.json 迁移（仅一次，迁完写盘）；
/// 其它 slot 用默认值（首次写盘后即独立）。损坏文件同 session 策略：.bak 保留 + 回默认。
pub fn load_side_panel(slot: usize) -> SidePanelConfig {
    let Ok(p) = sidepanel_path(slot) else {
        return SidePanelConfig::default();
    };
    if !p.exists() {
        if slot == 0 {
            if let Some(legacy) = legacy_side_panel_from_settings() {
                let _ = write_json(&p, &legacy);
                return legacy;
            }
        }
        return SidePanelConfig::default();
    }
    let mut cfg: SidePanelConfig = read_json_or_default(&p);
    cfg.normalize();
    cfg
}

/// 增量更新该 slot 的侧面板配置（flock 串行化 + 原子写），返回合并后的最新值。
pub fn patch_side_panel(slot: usize, patch: &SidePanelPatch) -> Result<SidePanelConfig> {
    let p = sidepanel_path(slot)?;
    let out = update_locked_return::<SidePanelConfig, _>(&p, |v| {
        v.apply_patch(patch);
        Ok(())
    })?;
    Ok(out)
}

pub fn load() -> Settings {
    let Ok(p) = settings_path() else {
        return Settings::default();
    };
    // 读原始 JSON 与 Settings 一次到位：迁移判据要看字段是否**出现过**，
    // 而反序列化后「缺失字段」与「默认值」无法区分，这是唯一需要原始 JSON 的地方。
    let Some(raw) = read_json_value(&p) else {
        return Settings::default();
    };
    let mut s = serde_json::from_value::<Settings>(raw.clone()).unwrap_or_default();

    if migrate(&mut s, &raw) {
        // 迁移是一次性动作（升级首启），结果必须落盘：否则旧字段永远留在文件里，
        // 每次 load 重新生效，把用户此后显式选择的材质压回去。
        // 锁内重新读原始 JSON 再判一次——闭包拿到的是最新文件，若已被别的进程
        // 升级过则 migrate 返回 false，不会覆盖。
        let _ = update_locked::<Settings, _>(&p, |v| {
            if let Some(locked) = read_json_value(&p) {
                migrate(v, &locked);
            }
            Ok(())
        });
    }
    // 材质非法值已在反序列化阶段由 OverlayMaterial 的 TryFrom 收敛，这里只剩
    // 半径与不透明度需要钳制（它们不是枚举，无法在类型层表达区间）。
    s.overlay_blur = clamp_overlay_blur(s.overlay_blur);
    s.overlay_alpha = clamp_overlay_alpha(s.overlay_alpha);
    s.divider_style = normalize_divider_style(&s.divider_style);
    s
}

/// 读 settings.json 为原始 JSON。损坏时按既有策略备份为 .bak 并返回 None。
fn read_json_value(path: &std::path::Path) -> Option<serde_json::Value> {
    let text = std::fs::read_to_string(path).ok()?;
    match serde_json::from_str(&text) {
        Ok(v) => Some(v),
        Err(_) => {
            let _ = std::fs::rename(path, path.with_extension("json.bak"));
            None
        }
    }
}

/// 旧配置迁移。返回 true 表示做了改动，调用方据此落盘。
fn migrate(s: &mut Settings, raw: &serde_json::Value) -> bool {
    // 用 `|` 而非 `||`：各迁移互不依赖，都必须执行。
    // 顺序有意义：wallpaper_source 的判据要看 dirs 迁移后的结果，必须排在它之后。
    (migrate_legacy_blur(s, raw) | migrate_font_weight(s) | migrate_wallpaper_dirs(s, raw))
        | migrate_wallpaper_source(s, raw)
        | migrate_wallpaper_html_rename(s, raw)
}

/// 内置 HTML 页面改名（1.2.3）：`lit-mountain.html` → `moon-light.html`。
///
/// 只改**配置值**，不碰文件 —— 配置域里那份旧页面由播种的退役回收处理。
/// 判据是「值恰好等于旧文件名」，因此对任何其它值都无副作用：
///   · 用户选的是别的页面 → 不动；
///   · 用户已在面板里选过新名字 → 不动（幂等）；
///   · 空串（未选，取首个）→ 不动。
///
/// 不做这个迁移的后果不是报错而是**静默换壁纸**：showHtml 找不到匹配项时
/// 退回列表首个页面，用户会以为壁纸被重置了，且界面上看不出原因。
fn migrate_wallpaper_html_rename(s: &mut Settings, _raw: &serde_json::Value) -> bool {
    const OLD: &str = "lit-mountain.html";
    const NEW: &str = "moon-light.html";
    if s.wallpaper_html == OLD {
        s.wallpaper_html = NEW.to_string();
        return true;
    }
    false
}

/// 旧配置（只有目录列表、没有来源概念）→ 来源 = 自选目录。
///
/// **判据完全来自原始 JSON**，不看反序列化后的值：`Settings::default()` 本身
/// 就带一个默认目录，用值判断会把「从没配过目录的新装/极老配置」也误判成
/// 目录档，把用户拽到内置素材之外（实测踩过）。
///
/// 两条依据任一成立即视为「用户过去在用目录」：
///   · `wallpaperDirs` 存在且非空；
///   · 旧字段 `wallpaperDir` 存在且非空（此时 migrate_wallpaper_dirs 已把它迁成列表）。
///
/// 铁律同 migrate_wallpaper_dirs：原始 JSON 已有 wallpaperSource 就绝不覆写，
/// 否则用户此后显式选回内置档会被残留旧目录每次 load 拖回目录档。
fn migrate_wallpaper_source(s: &mut Settings, raw: &serde_json::Value) -> bool {
    if raw.get("wallpaperSource").is_some() {
        return false;
    }
    let non_empty_arr = |key: &str| {
        raw.get(key)
            .and_then(|v| v.as_array())
            .map(|a| a.iter().any(|x| x.as_str().is_some_and(|s| !s.trim().is_empty())))
            .unwrap_or(false)
    };
    let non_empty_str = |key: &str| {
        raw.get(key)
            .and_then(|v| v.as_str())
            .is_some_and(|s| !s.trim().is_empty())
    };
    if !(non_empty_arr("wallpaperDirs") || non_empty_str("wallpaperDir")) {
        return false;
    }
    s.wallpaper_source = WallpaperSource::Directory;
    true
}

/// 单目录 → 目录列表（最多 5 个）。
///
/// 判据与 migrate_legacy_blur 一致，两条铁律：
/// - **原始 JSON 已有 wallpaperDirs → 视为已迁移，绝不覆写**。否则用户此后
///   显式清空列表（只留 wallpaperDir 残值）会被每次 load 重新塞回去。
/// - 只在旧 wallpaperDir 非空时迁移，且迁完把旧字段清空，避免下次重复迁。
///
/// 迁移后旧字段清空是安全的：UI 已不再读它，且新字段已承载其值。
fn migrate_wallpaper_dirs(s: &mut Settings, raw: &serde_json::Value) -> bool {
    if raw.get("wallpaperDirs").is_some() {
        return false;
    }
    let old = s.wallpaper_dir.trim().to_string();
    if old.is_empty() {
        return false;
    }
    s.wallpaper_dirs = vec![old];
    s.wallpaper_dir.clear();
    true
}

/// 3.4.0 → 3.5.0：终端侧「背景虚化」整条链路删除（终端背景是窗口外桌面，
/// backdrop-filter 采样不到，开关从未生效），改为覆盖层材质 overlay_material。
///
/// 判据全部来自原始 JSON，规则只有两条：
/// - **已有新字段 → 视为已迁移，绝不覆写**。否则只要文件里同时残留旧字段
///   （手改、从备份还原、旧版本文件被复制回来），用户此后显式选择的材质就会被
///   每次 load 压回旧映射值，且界面上看不出任何异常。
/// - 旧「毛玻璃虚化」开关即新「毛玻璃」材质；缺 blur 键时退到 bgBlur
///   （两者都是「虚化」开关），都没有才沿用旧默认「开」。旧 blurAmount 钳到 [0,60]
///   （它标定的是终端级模糊，直接拿来会把覆盖层糊成纯色）。
fn migrate_legacy_blur(s: &mut Settings, raw: &serde_json::Value) -> bool {
    if raw.get("overlayMaterial").is_some() || raw.get("overlayBlur").is_some() {
        return false;
    }
    let blur = raw.get("blur").and_then(|v| v.as_bool());
    let bg_blur = raw.get("bgBlur").and_then(|v| v.as_bool());
    let amount = raw.get("blurAmount").and_then(|v| v.as_f64());
    if blur.is_none() && bg_blur.is_none() && amount.is_none() {
        return false; // 全新配置，无旧字段可迁
    }
    s.overlay_material = if blur.or(bg_blur).unwrap_or(true) {
        OverlayMaterial::Blur
    } else {
        OverlayMaterial::None
    };
    if let Some(v) = amount.filter(|v| v.is_finite()) {
        s.overlay_blur = clamp_overlay_blur(v);
    }
    true
}

/// 分割线样式白名单：非法值收敛为默认，避免 CSS 拿到未知 data 值后静默无样式。
pub(crate) fn normalize_divider_style(v: &str) -> String {
    match v {
        "default" => "default".into(),
        "faint" => "faint".into(),
        "transparent" => "transparent".into(),
        _ => default_divider_style(),
    }
}

/// 侧面板位置非法值收敛为 "left"（与前端 union 一致）。
pub(crate) fn normalize_side_panel_position(v: &str) -> String {
    match v {
        "right" => "right".into(),
        _ => "left".into(),
    }
}

/// 合法十六进制颜色 `#rrggbb`（大小写均可）：通过则原样返回（转小写），否则 None（= 跟随主题）。
pub(crate) fn normalize_hex_color(v: &str) -> Option<String> {
    let s = v.trim();
    let hex = s.strip_prefix('#')?;
    if hex.len() == 6 && hex.chars().all(|c| c.is_ascii_hexdigit()) {
        Some(format!("#{}", hex.to_ascii_lowercase()))
    } else {
        None
    }
}

/// 侧面板宽度合法范围 [0.10, 0.35]；非有限值回默认 0.20。
pub(crate) fn clamp_side_panel_width(v: f64) -> f64 {
    if !v.is_finite() {
        return default_side_panel_width();
    }
    v.clamp(0.10, 0.35)
}

/// 侧面板不透明度合法范围 [0, 1]；非有限值回默认 0（= 与终端一致，不叠底色）。
pub(crate) fn clamp_side_panel_opacity(v: f64) -> f64 {
    if !v.is_finite() {
        return default_side_panel_opacity();
    }
    v.clamp(0.0, 1.0)
}

/// 组件标题字号合法范围 [10, 20]（px）；越界收敛到区间内（u16 无 NaN）。
pub(crate) fn clamp_side_panel_widget_title_size(v: u16) -> u16 {
    v.clamp(10, 20)
}

/// 覆盖层模糊半径合法范围 [0, 60]，非法回退默认 9
pub(crate) fn clamp_overlay_blur(v: f64) -> f64 {
    if !v.is_finite() {
        return default_overlay_blur();
    }
    v.clamp(0.0, 60.0)
}

/// 面板不透明度合法范围 [0, 1]，非法（NaN/±Inf）回退默认 0.25。
///
/// 与 `clamp_overlay_blur` 同一套语义：区间钳制 + 非有限值回默认。
/// 负数必须收敛到 0 而不是透传 —— 否则 rgba(...,-0.3) 是非法颜色，
/// 浏览器会丢弃整条声明，面板底色变回「无 material」的兜底值，
/// 表现为「拖到 0 以下面板反而变实」，是典型的静默错误。
pub(crate) fn clamp_overlay_alpha(v: f64) -> f64 {
    if !v.is_finite() {
        return default_overlay_alpha();
    }
    v.clamp(0.0, 1.0)
}

/// 兼容旧配置：1.0.0 以 font_weight="300" 存储全局字重，据此唯一识别旧配置
/// （新版本一律存 "normal"，故不会误伤新用户主动选择的字体）。仅当旧配置的等宽/CJK
/// 仍是 1.0.0 默认（未定制）时，升级到「字重并入名字」的新 Light 默认；随后归一化字重。
/// 返回 true 表示做了改动。
fn migrate_font_weight(s: &mut Settings) -> bool {
    if s.font_weight != "300" {
        return false; // 新配置（weight=normal）不动，避免反复覆盖用户选择
    }
    if s.font_family == "JetBrains Mono NL" && s.cjk_font_family == "Noto Sans SC" {
        let d = Settings::default();
        s.font_family = d.font_family;
        s.cjk_font_family = d.cjk_font_family;
    }
    // 终端不再全局施加字重，字重由字体名承载；归一化后此分支不再匹配
    s.font_weight = "normal".into();
    true
}

// 供同 crate 的其它测试模块引用（壁纸来源测试需要共用同一把环境变量锁）
#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    /// 单目录 → 目录列表迁移：旧值成为第一项，旧字段清空
    #[test]
    fn wallpaper_dirs_migrated_from_legacy_single() {
        let mut s = Settings {
            wallpaper_dir: "/pics".into(),
            wallpaper_dirs: Vec::new(),
            ..Settings::default()
        };
        let raw = json(r#"{"wallpaperDir":"/pics"}"#);
        assert!(migrate_wallpaper_dirs(&mut s, &raw));
        assert_eq!(s.wallpaper_dirs, vec!["/pics".to_string()]);
        assert!(s.wallpaper_dir.is_empty(), "迁完必须清空旧字段，避免重复迁移");
    }

    /// 铁律：原始 JSON 已有 wallpaperDirs 就绝不覆写 ——
    /// 否则用户显式清空列表后，会被残留的旧字段每次 load 重新塞回去。
    #[test]
    fn wallpaper_dirs_never_overwritten_when_present() {
        for raw in [
            r#"{"wallpaperDir":"/pics","wallpaperDirs":[]}"#,
            r#"{"wallpaperDir":"/pics","wallpaperDirs":["/a","/b"]}"#,
        ] {
            let mut s = Settings {
                wallpaper_dir: "/pics".into(),
                wallpaper_dirs: vec!["/a".into()],
                ..Settings::default()
            };
            assert!(!migrate_wallpaper_dirs(&mut s, &json(raw)), "{raw}");
            assert_eq!(s.wallpaper_dirs, vec!["/a".to_string()], "用户的选择必须保留");
        }
    }

    /// 空旧值不迁移（新装路径）：wallpaper_dirs 保持默认，不被清空
    #[test]
    fn wallpaper_dirs_no_migration_when_legacy_empty() {
        let mut s = Settings::default();
        let before = s.wallpaper_dirs.clone();
        assert!(!migrate_wallpaper_dirs(&mut s, &json(r#"{"opacity":0.8}"#)));
        assert_eq!(s.wallpaper_dirs, before);
    }

    /// 新装默认：旧字段为空、新字段承载默认目录（不产生需迁移的旧值）
    #[test]
    fn defaults_put_dir_into_list_not_legacy() {
        let d = Settings::default();
        assert!(d.wallpaper_dir.is_empty(), "新装不应再写旧单目录字段");
        assert!(d.wallpaper_dirs.len() <= 1);
    }

    /// 新装默认来源 = 关闭（用户裁定 2026-12-22：默认不显示壁纸）
    #[test]
    fn defaults_to_wallpaper_off() {
        let d = Settings::default();
        assert_eq!(d.wallpaper_source, WallpaperSource::Off);
        assert!(d.wallpaper_combo_image);
    }

    /// 旧配置（有目录、无来源）→ 来源迁为 Directory，画面不变
    #[test]
    fn legacy_dirs_migrate_source_to_directory() {
        let mut s = Settings::default();
        let raw = json(r#"{"wallpaperDirs":["/pics"]}"#);
        assert!(migrate_wallpaper_source(&mut s, &raw));
        assert_eq!(s.wallpaper_source, WallpaperSource::Directory);
    }

    /// 从未配过目录 → 保持默认档（新装语义，不该被拽到目录档）
    #[test]
    fn no_dirs_keeps_default_source() {
        let mut s = Settings::default();
        let raw = json(r#"{"opacity":0.8}"#);
        assert!(!migrate_wallpaper_source(&mut s, &raw));
        assert_eq!(s.wallpaper_source, WallpaperSource::Off);
    }

    /// 铁律：原始 JSON 已有 wallpaperSource 就绝不覆写。
    /// 否则用户显式选回内置档后，会被残留的旧目录每次 load 拖回目录档。
    #[test]
    fn source_never_overwritten_when_present() {
        let mut s = Settings {
            wallpaper_dirs: vec!["/pics".into()],
            wallpaper_source: WallpaperSource::BuiltinHtml,
            ..Settings::default()
        };
        let raw = json(r#"{"wallpaperDirs":["/pics"],"wallpaperSource":"builtinHtml"}"#);
        assert!(!migrate_wallpaper_source(&mut s, &raw));
        assert_eq!(s.wallpaper_source, WallpaperSource::BuiltinHtml, "用户选择必须保留");
    }

    /// 非法来源字符串不得让整份配置反序列化失败，降级为默认档（关闭）
    #[test]
    fn invalid_source_degrades_not_fails() {
        let s: Settings =
            serde_json::from_str(r#"{"wallpaperSource":"no-such-source"}"#).unwrap();
        assert_eq!(s.wallpaper_source, WallpaperSource::Off);
    }

    /// 序列化用 camelCase，与前端 union 一字不差
    #[test]
    fn source_serializes_camel_case() {
        for (v, want) in [
            (WallpaperSource::Off, "\"off\""),
            (WallpaperSource::BuiltinImage, "\"builtinImage\""),
            (WallpaperSource::BuiltinHtml, "\"builtinHtml\""),
            (WallpaperSource::Directory, "\"directory\""),
            (WallpaperSource::Combo, "\"combo\""),
        ] {
            assert_eq!(serde_json::to_string(&v).unwrap(), want);
        }
    }

    /// 「关闭」必须能完整往返：序列化出去是 "off"，读回来还是 Off。
    ///
    /// 这条专盯 TryFrom 的 `_ =>` 兜底 —— 那里漏掉 "off" 分支的话，
    /// 用户在界面选了关闭、重启后又变回内置 SVG，且**没有任何报错**，
    /// 是最难归因的一类缺陷（看起来像「设置没保存」）。
    #[test]
    fn off_source_round_trips() {
        let json = serde_json::to_string(&WallpaperSource::Off).unwrap();
        assert_eq!(json, "\"off\"");
        let back: WallpaperSource = serde_json::from_str(&json).unwrap();
        assert_eq!(back, WallpaperSource::Off, "读回后退化成 {:?}", back);
        // TryFrom 的直路也要验：反序列化走的是它
        assert_eq!(WallpaperSource::try_from("off".to_string()).unwrap(), WallpaperSource::Off);
    }

    /// 全部五档都必须能由字符串反序列化回自身。
    ///
    /// 回归锁：默认档从 BuiltinImage 改为 Off 时，TryFrom 里缺 "builtinImage"
    /// 显式分支会让它落到 `_ =>` 被静默收敛成 Off —— 表现为「选了内置图片、
    /// 重启后壁纸没了」，且不报任何错。这条按「所有档位逐一往返」把这类
    /// 依赖默认值的漏洞整体锁死。
    #[test]
    fn all_sources_round_trip_via_try_from() {
        for (s, expects) in [
            (WallpaperSource::Off, "off"),
            (WallpaperSource::BuiltinImage, "builtinImage"),
            (WallpaperSource::BuiltinHtml, "builtinHtml"),
            (WallpaperSource::Directory, "directory"),
            (WallpaperSource::Combo, "combo"),
        ] {
            assert_eq!(s.to_string(), expects);
            assert_eq!(
                WallpaperSource::try_from(expects.to_string()).unwrap(),
                s,
                "字符串 {expects} 反序列化后必须仍是 {s:?}"
            );
        }
    }

    /// 端到端迁移：真实旧 JSON → load → 落盘 → 再 load 幂等 → 用户清空不被覆写。
    /// 隔离在临时 XDG_CONFIG_HOME，绝不触碰用户真实配置。
    /// ⚠ 会改进程环境变量，故与其它读配置的测试串行化（用同一把锁）。
    #[test]
    fn wallpaper_migration_end_to_end() {
        let _guard = env_lock();
        let tmp = std::env::temp_dir().join(format!(
            "liquidio-mig-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        let prev = std::env::var("XDG_CONFIG_HOME").ok();
        std::fs::create_dir_all(tmp.join("liquidio")).unwrap();
        std::env::set_var("XDG_CONFIG_HOME", &tmp);

        let p = tmp.join("liquidio").join("settings.json");
        // 真实旧配置形态：只有 wallpaperDir，没有 wallpaperDirs
        std::fs::write(
            &p,
            r#"{"opacity":0.55,"wallpaperDir":"/pics/liquidio","wallpaperInterval":900}"#,
        )
        .unwrap();

        let s1 = load();
        assert_eq!(s1.wallpaper_dirs, vec!["/pics/liquidio".to_string()], "旧值应迁为第一项");
        assert!(s1.wallpaper_dir.is_empty(), "迁完旧字段应清空");
        assert_eq!(s1.wallpaper_interval, 900, "其它字段不得受影响");

        let text = std::fs::read_to_string(&p).unwrap();
        assert!(text.contains("wallpaperDirs"), "迁移结果必须落盘");

        let s2 = load();
        assert_eq!(s2.wallpaper_dirs, s1.wallpaper_dirs, "二次 load 必须幂等");

        // 用户显式清空列表后，不得被残留旧字段塞回
        update_locked::<Settings, _>(&settings_path().unwrap(), |v| {
            v.wallpaper_dirs.clear();
            Ok(())
        })
        .unwrap();
        assert!(load().wallpaper_dirs.is_empty(), "用户清空后不得被迁移覆写");

        match prev {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 进程级环境变量锁：凡改 XDG_CONFIG_HOME 的测试都要拿它，避免并行互相污染。
    fn env_lock() -> std::sync::MutexGuard<'static, ()> {
        static LOCK: std::sync::Mutex<()> = std::sync::Mutex::new(());
        LOCK.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// 供其它模块（如 lib.rs 的壁纸来源测试）共用同一把锁。
    /// 各模块各自持有一把同名锁是无效的 —— 必须是同一个 static 才有互斥意义。
    pub(crate) fn env_lock_public() -> std::sync::MutexGuard<'static, ()> {
        env_lock()
    }

    /// 在隔离的 XDG_CONFIG_HOME 里跑一段逻辑（结束后恢复环境、清理临时目录）。
    /// 所有涉及配置域写入的测试都必须走它，绝不触碰用户真实配置。
    fn with_isolated_config<F: FnOnce(&std::path::Path)>(
        tag: &str,
        f: F,
    ) {
        let _guard = env_lock();
        let tmp = std::env::temp_dir().join(format!(
            "liquidio-{}-{}-{}",
            tag,
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(tmp.join("liquidio")).unwrap();
        let prev = std::env::var("XDG_CONFIG_HOME").ok();
        std::env::set_var("XDG_CONFIG_HOME", &tmp);
        f(&tmp);
        match prev {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 造一个「包内素材目录」：bundled/images
    /// （内置 SVG 档已于 1.1.4 退役，包内不再有 svgs/）
    fn fake_bundle(root: &std::path::Path, images: &[&str]) -> PathBuf {
        let b = root.join("bundle");
        std::fs::create_dir_all(b.join("images")).unwrap();
        for n in images {
            std::fs::write(b.join("images").join(n), n.as_bytes()).unwrap();
        }
        b
    }

    /// 分割线样式白名单：非法值必须收敛为默认，否则 CSS 拿到未知 data 值会静默无样式。
    /// 默认档已改为「高透明」（用户裁定 2026-12-22）。
    #[test]
    fn divider_style_normalized() {
        assert_eq!(normalize_divider_style("default"), "default");
        assert_eq!(normalize_divider_style("faint"), "faint");
        assert_eq!(normalize_divider_style("transparent"), "transparent");
        assert_eq!(normalize_divider_style("bogus"), "faint");
        assert_eq!(normalize_divider_style(""), "faint");
        // 旧配置无此字段 → serde default 补默认（高透明），不得反序列化失败
        let s: Settings = serde_json::from_str(r#"{"opacity":0.8}"#).unwrap();
        assert_eq!(s.divider_style, "faint");
        assert_eq!(Settings::default().divider_style, "faint");
    }

    /// 快速定位修饰键：三个合法值原样往返；非法值降级 Ctrl；
    /// 旧配置缺字段走默认；序列化为前端 union 一字不差的 camelCase 字符串。
    #[test]
    fn quick_switch_modifier_round_trips() {
        for (raw, want, ser) in [
            (r#""ctrl""#, QuickSwitchModifier::Ctrl, r#""ctrl""#),
            (r#""ctrlShift""#, QuickSwitchModifier::CtrlShift, r#""ctrlShift""#),
            (r#""ctrlAlt""#, QuickSwitchModifier::CtrlAlt, r#""ctrlAlt""#),
        ] {
            let m: QuickSwitchModifier = serde_json::from_str(raw).expect("合法值应能反序列化");
            assert_eq!(m, want, "输入={raw}");
            assert_eq!(serde_json::to_string(&m).unwrap(), ser, "序列化必须与前端 union 一致");
        }
        for bad in [r#""alt""#, r#""Ctrl""#, r#""ctrl shift""#, r#""""#, r#""bogus""#] {
            let m: QuickSwitchModifier = serde_json::from_str(bad).expect("非法值不应导致反序列化失败");
            assert_eq!(m, QuickSwitchModifier::Ctrl, "非法输入必须降级 Ctrl: {bad}");
        }
        // 旧配置缺字段 → serde default 补默认
        let s: Settings = serde_json::from_str(r#"{"opacity":0.8}"#).unwrap();
        assert_eq!(s.quick_switch_modifier, QuickSwitchModifier::Ctrl);
        assert_eq!(Settings::default().quick_switch_modifier, QuickSwitchModifier::Ctrl);
        // 非法值不得拖垮整份配置
        let s: Settings = serde_json::from_str(r#"{"opacity":0.71,"quickSwitchModifier":"glass"}"#).unwrap();
        assert_eq!(s.opacity, 0.71);
        assert_eq!(s.quick_switch_modifier, QuickSwitchModifier::Ctrl);
    }

    /// 会话快照必须兼容旧裸数组格式：升级后首次启动不能丢会话。
    #[test]
    fn session_legacy_array_still_loads() {
        let legacy: SessionSnapshot =
            serde_json::from_str(r#"[{"local":true,"name":"本地终端"}]"#).unwrap();
        assert_eq!(legacy.tabs().len(), 1);
        assert_eq!(legacy.active(), None, "旧格式无活动序号，恢复时回退首个");
    }

    /// 铁律：**对外序列化恒为 Current 形状**。
    /// untagged 枚举的 Legacy 变体直接序列化会输出裸数组，前端 .tabs 取不到
    /// ⇒ 会话被当成空、只开一个新本地终端（旧配置升级即丢会话，实测踩过）。
    /// 故 session_get 出口必须归一；本测试守住「归一后形状正确」这一半。
    #[test]
    fn session_normalized_shape_has_tabs_key() {
        let legacy: SessionSnapshot = serde_json::from_str(
            r#"[{"local":true,"name":"A"},{"local":true,"name":"B"},{"local":true,"name":"C"}]"#,
        )
        .unwrap();
        // 直接序列化 Legacy 是裸数组 —— 这正是不能直接返回给前端的原因
        assert!(serde_json::to_string(&legacy).unwrap().starts_with('['));
        // 归一后必须是对象且带 tabs
        let normalized = SessionSnapshot::Current {
            tabs: legacy.tabs().to_vec(),
            active: legacy.active(),
        };
        let j = serde_json::to_string(&normalized).unwrap();
        assert!(j.starts_with('{'), "归一后必须是对象: {j}");
        let v: serde_json::Value = serde_json::from_str(&j).unwrap();
        assert_eq!(v["tabs"].as_array().unwrap().len(), 3, "三个标签一个都不能丢");
    }

    /// 活动标签序号完整往返；缺失时不得凭空补 0（0 是合法序号，与「未记录」不同）。
    #[test]
    fn session_active_index_round_trips() {
        let snap = SessionSnapshot::Current {
            tabs: vec![SessionTab {
                local: true,
                name: "a".into(),
                profile_id: None,
                layout: None,
                cwd: None,
                liossh_profile: None,
                liossh_retries: None,
            }],
            active: Some(2),
        };
        let json = serde_json::to_string(&snap).unwrap();
        let back: SessionSnapshot = serde_json::from_str(&json).unwrap();
        assert_eq!(back.active(), Some(2));
        assert_eq!(back.tabs().len(), 1);

        // active 缺省 → None，且序列化时省略该键（保持文件精简）
        let none = SessionSnapshot::Current { tabs: vec![], active: None };
        let j = serde_json::to_string(&none).unwrap();
        assert!(!j.contains("active"), "None 不应落盘: {j}");
        assert_eq!(serde_json::from_str::<SessionSnapshot>(&j).unwrap().active(), None);
    }

    /// HTML 档必须**递归**播种：页面用相对路径 import three/ 里的模块，
    /// 只复制一层 .html 会让页面加载即失败（白屏且无报错，极难归因）。
    #[test]
    fn seeds_html_with_script_subdirs() {
        with_isolated_config("seed-html", |tmp| {
            let b = tmp.join("bundle");
            std::fs::create_dir_all(b.join("html/three/addons/controls")).unwrap();
            std::fs::write(b.join("html/a.html"), b"<html>").unwrap();
            std::fs::write(b.join("html/three/three.module.min.js"), b"//m").unwrap();
            std::fs::write(b.join("html/three/addons/controls/OrbitControls.js"), b"//o").unwrap();

            let n = seed_bundled_wallpapers(&b);
            assert_eq!(n, 3, "1 个页面 + 2 个脚本，目录不计数");

            let h = builtin_html_dir().unwrap();
            assert!(h.join("a.html").is_file());
            assert!(h.join("three/three.module.min.js").is_file(), "子目录必须递归复制");
            assert!(h.join("three/addons/controls/OrbitControls.js").is_file(), "多层子目录同样");

            // 幂等
            assert_eq!(seed_bundled_wallpapers(&b), 0);
        });
    }

    /// html 档：配置域只剩脚本、没有页面时，页面必须补回来。
    #[test]
    fn html_seed_not_blocked_by_leftover_scripts() {
        with_isolated_config("seed-html-leftover", |tmp| {
            let b = tmp.join("bundle");
            std::fs::create_dir_all(b.join("html/three")).unwrap();
            std::fs::write(b.join("html/a.html"), b"<html>").unwrap();
            std::fs::write(b.join("html/three/m.js"), b"//m").unwrap();

            // 预置：配置域只有脚本、没有页面
            let h = builtin_html_dir().unwrap();
            std::fs::create_dir_all(h.join("three")).unwrap();
            std::fs::write(h.join("three/m.js"), b"//old").unwrap();

            let n = seed_bundled_wallpapers(&b);
            assert!(n >= 1, "只剩脚本时仍应补种页面，实际 n={n}");
            assert!(h.join("a.html").is_file());
            // 脚本内容与包内不同 → 按版本同步覆盖（这正是「随版本更新」）
            assert_eq!(std::fs::read(h.join("three/m.js")).unwrap(), b"//m");
        });
    }

    /// 回归锁：**新版本新增的页面必须能到达老用户**。
    ///
    /// 旧实现「html 目录里已有任意 .html 就整目录跳过」会让升级用户永远看不到
    /// 新页面 —— 配置域里躺着旧页面，新页面被一并跳过，设置面板里也就列不出来
    /// （列表是扫配置目录得出的）。改为版本戳 + 内容对比后此用例必须通过。
    #[test]
    fn new_html_page_reaches_user_with_existing_pages() {
        with_isolated_config("seed-html-incremental", |tmp| {
            let b = tmp.join("bundle");
            std::fs::create_dir_all(b.join("html")).unwrap();
            std::fs::write(b.join("html/old.html"), b"<old>").unwrap();
            std::fs::write(b.join("html/new.html"), b"<new>").unwrap();

            // 老用户：配置域已有 old.html（内容与包内一致）
            let h = builtin_html_dir().unwrap();
            std::fs::write(h.join("old.html"), b"<old>").unwrap();

            let n = seed_bundled_wallpapers(&b);
            assert_eq!(n, 2, "两个页面都写（覆盖 old + 新增 new），实际 n={n}");
            assert!(h.join("new.html").is_file(), "新页面必须到达老用户");

            // 幂等：版本戳已写，再播一次不再动手
            assert_eq!(seed_bundled_wallpapers(&b), 0);
        });
    }

    /// 内置页面在版本变化时以包内为准覆盖（素材换代）。
    #[test]
    fn changed_builtin_page_is_overwritten_on_reseed() {
        with_isolated_config("seed-html-overwrite", |tmp| {
            let b = tmp.join("bundle");
            std::fs::create_dir_all(b.join("html")).unwrap();
            std::fs::write(b.join("html/page.html"), b"<v2>").unwrap();

            let h = builtin_html_dir().unwrap();
            std::fs::create_dir_all(&h).unwrap();
            std::fs::write(h.join("page.html"), b"<v1>").unwrap();

            let n = seed_bundled_wallpapers(&b);
            assert_eq!(n, 1, "同名页面应被覆盖");
            assert_eq!(std::fs::read(h.join("page.html")).unwrap(), b"<v2>");
        });
    }

    /// html 整树复制：页面与脚本资源都到位。
    #[test]
    fn html_seed_copies_pages_and_scripts() {
        with_isolated_config("seed-html-stray", |tmp| {
            let b = tmp.join("bundle");
            std::fs::create_dir_all(b.join("html")).unwrap();
            std::fs::write(b.join("html/p.html"), b"<p>").unwrap();
            std::fs::write(b.join("html/s.js"), b"//s").unwrap();

            let n = seed_bundled_wallpapers(&b);
            assert_eq!(n, 2, "页面与脚本都复制");
            let h = builtin_html_dir().unwrap();
            assert!(h.join("p.html").is_file());
            assert!(h.join("s.js").is_file());
        });
    }

    /// 核心诉求：配置目录还空着 → 自动把内置素材放进去。
    #[test]
    fn seeds_builtin_media_into_empty_config() {
        with_isolated_config("seed-empty", |tmp| {
            let bundle = fake_bundle(tmp, &["c.webp", "d.jpg"]);
            let n = seed_bundled_wallpapers(&bundle);
            assert_eq!(n, 2, "空目录应全量播种");

            let img_dir = builtin_image_dir().unwrap();
            assert_eq!(std::fs::read_dir(&img_dir).unwrap().count(), 2);
            assert!(img_dir.join("c.webp").is_file());
            assert!(img_dir.join("d.jpg").is_file());

            // 版本戳已写入 → 再播一次直接短路，不再写盘
            assert!(seed_version_path().unwrap().is_file(), "必须记录版本戳");
            assert_eq!(seed_bundled_wallpapers(&bundle), 0, "版本一致时应跳过");
            assert_eq!(std::fs::read_dir(&img_dir).unwrap().count(), 2);
        });
    }

    /// 用户自加的文件绝不被删除，内置素材照常同步。
    ///
    /// 旧语义是「见用户有图就整档跳过」，那会让新版本素材永远到不了用户；
    /// 现语义改为按版本对比同步，但**只能新增/覆盖同名内置文件**，
    /// 用户自加的文件必须原样保留。
    #[test]
    fn user_files_survive_reseed() {
        with_isolated_config("seed-user", |tmp| {
            let bundle = fake_bundle(tmp, &["builtin.webp"]);
            let img_dir = builtin_image_dir().unwrap();
            std::fs::write(img_dir.join("mine.webp"), b"user").unwrap();

            let n = seed_bundled_wallpapers(&bundle);
            assert!(img_dir.join("builtin.webp").is_file(), "内置素材必须播种");
            assert_eq!(
                std::fs::read(img_dir.join("mine.webp")).unwrap(),
                b"user",
                "用户自加文件绝不被删改"
            );
            assert_eq!(n, 1, "内置文件写一次");
        });
    }

    /// 版本变化 → images 直接覆盖为包内版本。
    #[test]
    fn reseed_on_version_change_overwrites_content() {
        with_isolated_config("seed-verupdate", |tmp| {
            let bundle = fake_bundle(tmp, &["i.webp"]);
            seed_bundled_wallpapers(&bundle);
            let img = builtin_image_dir().unwrap().join("i.webp");
            assert_eq!(std::fs::read(&img).unwrap(), b"i.webp");

            // 改包内内容并抹掉版本戳，模拟「新版本带来不同素材」
            std::fs::write(bundle.join("images/i.webp"), b"NEW-CONTENT").unwrap();
            std::fs::remove_file(seed_version_path().unwrap()).unwrap();

            let n = seed_bundled_wallpapers(&bundle);
            assert_eq!(n, 1, "images 覆盖一次");
            assert_eq!(std::fs::read(&img).unwrap(), b"NEW-CONTENT", "必须覆盖为新版");
        });
    }

    /// 版本戳缺失（老用户升级）→ 即使目录已有全部内置素材，也要补齐新增的。
    #[test]
    fn missing_version_stamp_reseeds_even_when_dir_not_empty() {
        with_isolated_config("seed-nostamp", |tmp| {
            let bundle = fake_bundle(tmp, &["i.webp"]);
            let img_dir = builtin_image_dir().unwrap();
            // 模拟老用户：已有旧素材，但从没有版本戳
            std::fs::write(img_dir.join("old.webp"), b"old").unwrap();
            assert!(!seed_version_path().unwrap().exists());

            // 新版本包内多了一个文件
            std::fs::write(bundle.join("images/new.webp"), b"new").unwrap();

            let n = seed_bundled_wallpapers(&bundle);
            assert_eq!(n, 2, "i.webp 新增 + new.webp 新增");
            assert!(img_dir.join("new.webp").is_file(), "老用户必须收到新增素材");
            assert_eq!(
                std::fs::read(img_dir.join("old.webp")).unwrap(),
                b"old",
                "包内没有的旧文件必须保留"
            );
            assert!(seed_version_path().unwrap().is_file());
        });
    }

    /// 版本戳一致时不做任何写盘（正常启动的零开销路径）。
    #[test]
    fn same_version_is_a_noop() {
        with_isolated_config("seed-noop", |tmp| {
            let bundle = fake_bundle(tmp, &["i.webp"]);
            assert_eq!(seed_bundled_wallpapers(&bundle), 1);
            // 连跑三次都应短路
            assert_eq!(seed_bundled_wallpapers(&bundle), 0);
            assert_eq!(seed_bundled_wallpapers(&bundle), 0);
        });
    }

    /// 内置 SVG 档退役：版本变化时把配置域遗留的 svgs/ 整目录删掉。
    /// 这是用户裁定的一次性行为，必须真有断言锁住 —— 否则老用户盘上会永久
    /// 留着一份 1.5MB、且已无任何入口能显示到的僵尸素材。
    #[test]
    fn legacy_svgs_dir_removed_on_version_change() {
        with_isolated_config("seed-drop-svgs", |tmp| {
            let bundle = fake_bundle(tmp, &["i.webp"]);
            // 老用户现状：配置域里已有 svgs/ 与历史内置文件
            let legacy = builtin_svgs_legacy_dir().unwrap();
            std::fs::create_dir_all(&legacy).unwrap();
            std::fs::write(legacy.join("lit-mountain.svg"), b"old").unwrap();
            std::fs::write(legacy.join("mobo-product.svg"), b"old").unwrap();

            seed_bundled_wallpapers(&bundle);

            assert!(!legacy.exists(), "退役后遗留 svgs/ 目录必须被移除");
            assert!(builtin_image_dir().unwrap().join("i.webp").is_file());
        });
    }

    /// 改名回收（1.2.3）：版本变化时删掉配置域里那份旧页面，且只删这一个文件名。
    ///
    /// copy_tree 只增不删，不显式回收的话旧页面会永久留在配置域，
    /// 且仍出现在 HTML 选择器列表里 —— 同一幅画两份入口，用户无从分辨。
    #[test]
    fn legacy_html_page_removed_on_version_change() {
        with_isolated_config("seed-drop-lm", |tmp| {
            let bundle = fake_bundle(tmp, &["i.webp"]);
            std::fs::create_dir_all(bundle.join("html")).unwrap();
            std::fs::write(bundle.join("html/moon-light.html"), b"<new>").unwrap();

            // 老用户现状：配置域里是旧名页面
            let h = builtin_html_dir().unwrap();
            std::fs::write(h.join("lit-mountain.html"), b"<old>").unwrap();
            std::fs::write(h.join("mine.html"), b"<user>").unwrap();

            seed_bundled_wallpapers(&bundle);

            assert!(!h.join("lit-mountain.html").exists(), "改名前那份必须被回收");
            assert!(h.join("moon-light.html").is_file(), "新页面必须到位");
            assert!(h.join("mine.html").is_file(), "用户自加的页面绝不能被删");
        });
    }

    /// 反向保护：同版本重播种不得删除用户后来自己建的 svgs/。
    /// 若把回收写成「每次启动都 remove_dir_all」，用户新建的目录会被无声清空 ——
    /// 那是数据损失，不是退役。
    #[test]
    fn legacy_svgs_dir_kept_when_version_unchanged() {
        with_isolated_config("seed-keep-svgs", |tmp| {
            let bundle = fake_bundle(tmp, &["i.webp"]);
            seed_bundled_wallpapers(&bundle); // 写版本戳

            let svgs = builtin_svgs_legacy_dir().unwrap();
            std::fs::create_dir_all(&svgs).unwrap();
            std::fs::write(svgs.join("mine.svg"), b"user").unwrap();

            assert_eq!(seed_bundled_wallpapers(&bundle), 0, "版本一致应短路");
            assert!(
                svgs.join("mine.svg").is_file(),
                "同版本重播种不得删除用户自加文件"
            );
        });
    }

    /// 包内素材缺失（未打包/装到精简环境）时静默返回 0，不影响启动。
    #[test]
    fn missing_bundle_is_silent() {
        with_isolated_config("seed-missing", |tmp| {
            let n = seed_bundled_wallpapers(&tmp.join("no-such-dir"));
            assert_eq!(n, 0);
            // 包内目录不存在时不得写版本戳，否则以后永远不再尝试
            assert!(!seed_version_path().unwrap().exists(), "失败时不得记录版本");
        });
    }

    /// 旧配置迁移：blur=true → overlay_material="blur"，blurAmount 钳到 [0,60]
    #[test]
    fn clamp_overlay_blur_bounds() {
        assert_eq!(clamp_overlay_blur(82.0), 60.0);
        assert_eq!(clamp_overlay_blur(24.0), 24.0);
        assert_eq!(clamp_overlay_blur(-5.0), 0.0);
        assert_eq!(clamp_overlay_blur(f64::NAN), default_overlay_blur());
        assert_eq!(clamp_overlay_blur(f64::INFINITY), default_overlay_blur());
    }

    /// 面板不透明度钳制：负数必须收敛到 0，不能被透传下去。
    /// 透传会造成 rgba(...,-0.3) 非法 → 整条声明被浏览器丢弃 → 面板底色退回兜底，
    /// 表现为「拖过 0 反而更实」，属于静默错误。
    #[test]
    fn clamp_overlay_alpha_bounds() {
        assert_eq!(clamp_overlay_alpha(-0.5), 0.0, "负数必须收敛到 0");
        assert_eq!(clamp_overlay_alpha(-100.0), 0.0);
        assert_eq!(clamp_overlay_alpha(0.0), 0.0, "0 是合法下限");
        assert_eq!(clamp_overlay_alpha(0.35), 0.35);
        assert_eq!(clamp_overlay_alpha(1.0), 1.0, "1 是合法上限");
        assert_eq!(clamp_overlay_alpha(1.5), 1.0);
        assert_eq!(clamp_overlay_alpha(f64::NAN), default_overlay_alpha());
        assert_eq!(clamp_overlay_alpha(f64::INFINITY), default_overlay_alpha());
        assert_eq!(clamp_overlay_alpha(f64::NEG_INFINITY), default_overlay_alpha());
    }

    /// 默认值：新装用户拿到液态玻璃 + 9px + 面板不透明度 25%
    #[test]
    fn defaults_use_liquid_material() {
        let d = Settings::default();
        assert_eq!(d.overlay_material, OverlayMaterial::Liquid);
        assert_eq!(d.overlay_blur, 9.0);
        // 面板不透明度默认 25%（用户裁定 2026-12-22）：面板要明显透出背后的模糊，
        // 而不是一块实板。与 opacity（终端底色）彻底解耦。
        assert_eq!(d.overlay_alpha, 0.25);
        // 顶栏默认 1.0（2026-12-22 用户裁定「顶栏默认改到 100% 不透明度」）
        assert_eq!(d.titlebar_alpha, 1.0);
        // 终端侧只保留不透明度 + 磨砂（默认不透明，用户裁定 2026-12-22）
        assert_eq!(d.opacity, 1.0);
        assert!(d.frosted);
    }

    /// 新结构反序列化：缺失 overlay_* 时回落到默认（serde default）
    #[test]
    fn missing_overlay_fields_fall_back_to_default() {
        let json = r#"{"fontFamily":"X","cjkFontFamily":"Y","fontSize":16,
            "fontWeight":"normal","theme":"dark","customThemes":[],
            "opacity":0.8,"frosted":true,"frostStrength":30,
            "cornerRadius":"md","tabBarFill":true,"tabFontFamily":"",
            "tabFontSize":12,"showScrollbar":true,"webgl":false,
            "newTabMode":"local","autoReconnect":true,"copyOnSelect":true,
            "confirmOverwrite":false,"downloadDir":"","askDownloadLocation":false,
            "trackRemoteCwd":true,"restoreSession":true}"#;
        let s: Settings = serde_json::from_str(json).expect("应能反序列化缺失新字段的配置");
        assert_eq!(s.overlay_material, OverlayMaterial::Liquid);
        assert_eq!(s.overlay_blur, 9.0);
        // 面板不透明度：独立于 opacity（本例 opacity=0.8），缺字段时取 0.25，
        // 不能被 opacity 的推导值污染 —— 这正是把它独立出来的目的
        assert_eq!(s.overlay_alpha, 0.25);
        assert_ne!(s.overlay_alpha, s.opacity);
    }

    /// 面板不透明度是独立设置项：显式给了就按给的存，不因 opacity 变化而被改写。
    /// 回归锁：改造前该值由 opacity ± 0.04 推导且液态玻璃另有 0.65 地板，
    /// 用户把滑杆拖到 0.3 以下时面板毫无反应。
    #[test]
    fn overlay_alpha_is_independent_of_opacity() {
        let json = r#"{"opacity":0.30,"overlayAlpha":0.35}"#;
        let s: Settings = serde_json::from_str(json).unwrap();
        assert_eq!(s.opacity, 0.30);
        assert_eq!(s.overlay_alpha, 0.35, "面板不透明度不得被 opacity 改写");

        // 下限为 0（用户裁定）：允许全透明，不设地板
        let s2: Settings = serde_json::from_str(r#"{"overlayAlpha":0.0}"#).unwrap();
        assert_eq!(s2.overlay_alpha, 0.0);

        // 上限 1
        let s3: Settings = serde_json::from_str(r#"{"overlayAlpha":1.0}"#).unwrap();
        assert_eq!(s3.overlay_alpha, 1.0);
    }

    /// 序列化往返：overlayAlpha 写盘后再读回必须一字不差。
    /// 回归锁：前端 commit 对象里该字段曾整行丢失，滑杆拖了不生效且不报错。
    #[test]
    fn overlay_alpha_survives_json_roundtrip() {
        let mut s = Settings::default();
        s.overlay_alpha = 0.35;
        let json = serde_json::to_string(&s).expect("序列化失败");
        // 字段名必须是 camelCase（前端按此消费）
        assert!(json.contains("\"overlayAlpha\":0.35"), "实际 JSON: {json}");
        let back: Settings = serde_json::from_str(&json).expect("反序列化失败");
        assert_eq!(back.overlay_alpha, 0.35);
    }

    /// 顶栏系统占用开关：默认开启、camelCase 往返、旧配置缺字段时补 true。
    ///
    /// 三条都要锁：默认值决定老用户升级后的观感；字段名决定前端能否读到；
    /// 缺字段回退决定旧 settings.json 不会因新增项而反序列化失败或静默关闭。
    #[test]
    fn show_sys_stats_default_and_roundtrip() {
        assert!(Settings::default().show_sys_stats, "默认应开启");

        let mut s = Settings::default();
        s.show_sys_stats = false;
        let json = serde_json::to_string(&s).expect("序列化失败");
        assert!(json.contains("\"showSysStats\":false"), "实际 JSON: {json}");
        let back: Settings = serde_json::from_str(&json).expect("反序列化失败");
        assert!(!back.show_sys_stats, "显式关闭必须能往返（不被默认值压回）");

        // 旧配置无此字段 → serde default 补 true，而不是 false
        let old: Settings = serde_json::from_str(r#"{"showScrollbar":true}"#).expect("旧配置应能解析");
        assert!(old.show_sys_stats, "缺字段时应回退为开启");
    }

    /// 迁移决策（纯函数，无环境依赖）：三条规则一次覆盖
    #[test]
    fn legacy_blur_migration_rules() {
        // blur=true → "blur"，blurAmount 超上限被钳住
        let mut s = Settings::default();
        assert!(migrate_legacy_blur(&mut s, &json(r#"{"blur":true,"blurAmount":82.0}"#)));
        assert_eq!(s.overlay_material, OverlayMaterial::Blur);
        assert_eq!(s.overlay_blur, 60.0);

        // blur=false（用户显式关掉毛玻璃）→ "none"，合法的 blurAmount 保留
        let mut s = Settings::default();
        assert!(migrate_legacy_blur(&mut s, &json(r#"{"blur":false,"blurAmount":30.0}"#)));
        assert_eq!(s.overlay_material, OverlayMaterial::None);
        assert_eq!(s.overlay_blur, 30.0);

        // blurAmount 缺失 / 非法（类型错、null）→ 保留默认
        for raw in [
            r#"{"blur":true}"#,
            r#"{"blur":true,"blurAmount":"oops"}"#,
            r#"{"blur":true,"blurAmount":null}"#,
        ] {
            let mut s = Settings::default();
            assert!(migrate_legacy_blur(&mut s, &json(raw)));
            assert_eq!(s.overlay_blur, default_overlay_blur(), "输入={raw}");
        }
    }

    /// 缺 blur 键时以 bgBlur 为准：不能把 bgBlur 只当「存在标记」而丢掉它的布尔值。
    /// 否则这份配置里唯一的反证信号被忽略，材质会被静默置成 blur。
    #[test]
    fn legacy_bg_blur_decides_when_blur_absent() {
        let mut s = Settings::default();
        assert!(migrate_legacy_blur(&mut s, &json(r#"{"blurAmount":30.0,"bgBlur":false}"#)));
        assert_eq!(s.overlay_material, OverlayMaterial::None, "bgBlur=false 是唯一的反证信号，不应被忽略");

        // 两个开关都没有 → 无法判断用户意图，沿用旧默认「开」
        let mut s = Settings::default();
        assert!(migrate_legacy_blur(&mut s, &json(r#"{"blurAmount":30.0}"#)));
        assert_eq!(s.overlay_material, OverlayMaterial::Blur);
    }

    /// 【核心回归】旧字段与新字段并存时，新字段必须胜出。
    /// 路径真实可达：从备份还原、手改文件补回旧字段、旧版本文件被复制回来。
    /// 若判据只看「有没有旧字段」，用户此后显式选择的材质会被每次 load 压回旧映射值，
    /// 且界面上看不出任何异常 —— 这是本重构最隐蔽的一条缺陷。
    #[test]
    fn new_field_always_beats_legacy_fields() {
        for raw in [
            r#"{"blur":true,"blurAmount":82.0,"overlayMaterial":"liquid","overlayBlur":12.0}"#,
            r#"{"bgBlur":false,"overlayMaterial":"none"}"#,
            r#"{"blur":false,"overlayBlur":40.0}"#,
        ] {
            let mut s = Settings::default();
            s.overlay_material = OverlayMaterial::Liquid.into();
            s.overlay_blur = 12.0;
            assert!(!migrate_legacy_blur(&mut s, &json(raw)), "含新字段的配置不得被旧字段覆写：{raw}");
            assert_eq!(s.overlay_material, OverlayMaterial::Liquid, "新字段值必须原样保留：{raw}");
            assert_eq!(s.overlay_blur, 12.0, "新字段值必须原样保留：{raw}");
        }
    }

    /// 全新配置（无旧字段）不触发迁移，也就不产生写盘
    #[test]
    fn fresh_config_needs_no_migration() {
        let mut s = Settings::default();
        assert!(!migrate_legacy_blur(&mut s, &json(r#"{"opacity":0.8}"#)));
    }

    /// 端到端：旧文件 → load() 迁移并**落盘**（D-1 的关键：不落盘则旧字段永不消失、
    /// 每次 load 重放迁移，会把用户此后显式设置的新材质一路压回去）。
    ///
    /// 本用例改 XDG_CONFIG_HOME（进程级全局态），与并行用例有竞争风险。
    /// ⚠ 现在模块内有**两个**读配置目录的用例（本用例 + wallpaper_migration_end_to_end），
    /// 必须都拿 env_lock() 串行化 —— 否则并行时一方把 XDG 指回真实目录，
    /// 另一方就会 load 到用户真实配置并触发迁移写盘（实测踩过，会改用户配置）。
    #[test]
    fn legacy_file_migrates_and_persists() {
        let _guard = env_lock();
        let tmp = std::env::temp_dir().join(format!("lio-mig-{}", std::process::id()));
        let dir = tmp.join("liquidio");
        std::fs::create_dir_all(&dir).expect("建临时配置目录");
        let path = dir.join("settings.json");
        std::fs::write(&path, r#"{"opacity":0.83,"blur":true,"blurAmount":82.0,
            "frosted":true,"frostStrength":64}"#).expect("写旧配置");

        let prev = std::env::var_os("XDG_CONFIG_HOME");
        std::env::set_var("XDG_CONFIG_HOME", &tmp);
        let s = load();
        let after = std::fs::read_to_string(&path).unwrap_or_default();
        let s2 = load();
        match prev {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }

        // 终端侧观感原样保留（升级不得动用户已有设置）
        assert_eq!(s.opacity, 0.83);
        assert!(s.frosted);
        assert_eq!(s.frost_strength, 64);
        // 迁移结果落在合法域
        assert_eq!(s.overlay_material, OverlayMaterial::Blur);
        assert_eq!(s.overlay_blur, 60.0);
        // 关键：旧字段已被写盘消除，第二次 load 读到的是新结构。
        // 注意不能用 contains("\"blur\"") 判断 —— 新字段 overlayBlur 也含该子串。
        // 按 JSON 键存在性判断才准确。
        let after_json: serde_json::Value = serde_json::from_str(&after).expect("落盘内容应是合法 JSON");
        for legacy_key in ["blur", "blurAmount", "bgBlur"] {
            assert!(after_json.get(legacy_key).is_none(), "迁移后文件不应再含旧字段 {legacy_key}，实际={after}");
        }
        assert_eq!(after_json.get("overlayMaterial").and_then(|v| v.as_str()), Some("blur"),
                   "迁移后文件应含新字段，实际={after}");
        assert_eq!(s2.overlay_material, s.overlay_material);

        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 材质类型层归一：非法值在**反序列化阶段**收敛为 None，且不连带丢失其它设置。
    /// 这是把归一从「三处各写一遍」收敛到「类型本身」的验证点。
    #[test]
    fn overlay_material_rejects_unknown_values() {
        // 合法值原样通过，且三个字符串与前端 union 一致
        for (raw, want) in [
            (r#""blur""#, OverlayMaterial::Blur),
            (r#""liquid""#, OverlayMaterial::Liquid),
            (r#""none""#, OverlayMaterial::None),
        ] {
            let m: OverlayMaterial = serde_json::from_str(raw).expect("合法值应能反序列化");
            assert_eq!(m, want, "输入={raw}");
        }
        // 手改配置 / 大小写差异 / 空串 / 多余空格，一律降级为 None
        for bad in [r#""glass""#, r#""Blur""#, r#""LIQUID""#, r#""""#, r#""liquid ""#] {
            let m: OverlayMaterial = serde_json::from_str(bad).expect("非法值不应导致反序列化失败");
            assert_eq!(m, OverlayMaterial::None, "输入={bad}");
        }
        // 序列化回字符串（决定 settings.json 里存什么）
        assert_eq!(serde_json::to_string(&OverlayMaterial::Liquid).unwrap(), r#""liquid""#);
        assert_eq!(serde_json::to_string(&OverlayMaterial::None).unwrap(), r#""none""#);
    }

    /// 非法材质不得拖垮整份配置的反序列化：用户其它设置必须保住。
    /// 这是用 Infallible + try_from（而非让 serde 报错）的全部理由。
    #[test]
    fn bad_material_does_not_drop_other_settings() {
        let raw = r#"{"opacity":0.71,"frostStrength":42,"overlayMaterial":"glass"}"#;
        let s: Settings = serde_json::from_str(raw).expect("非法材质不应导致整份配置解析失败");
        assert_eq!(s.opacity, 0.71);
        assert_eq!(s.frost_strength, 42);
        assert_eq!(s.overlay_material, OverlayMaterial::None);
    }

    /// 测试辅助：JSON 字面量 → Value（迁移判据看的是原始 JSON，不是反序列化结果）
    fn json(raw: &str) -> serde_json::Value {
        serde_json::from_str(raw).expect("测试 JSON 应合法")
    }

    /// 内置 HTML 页面改名（1.2.3）：旧值必须迁到新名字，其它值一律不动。
    ///
    /// 不做这个迁移的后果是**静默换壁纸**而不是报错：showHtml 在清单里找不到
    /// 匹配项时退回首个页面，用户看到的是另一幅画，界面上却毫无提示。
    #[test]
    fn wallpaper_html_rename_migrated() {
        let mut s = Settings::default();
        s.wallpaper_html = "lit-mountain.html".into();
        assert!(migrate(&mut s, &json(r#"{}"#)), "旧文件名必须触发迁移");
        assert_eq!(s.wallpaper_html, "moon-light.html");

        // 幂等：迁移后的值不再变动（否则每次 load 都写盘）
        assert!(!migrate(&mut s, &json(r#"{}"#)), "已改名后必须短路");

        // 其它值一律不动：用户选的别的页面、空串（未选，取首个）
        for keep in ["milky-way.html", "tao-flow.html", ""] {
            let mut s = Settings::default();
            s.wallpaper_html = keep.into();
            migrate(&mut s, &json(r#"{}"#));
            assert_eq!(s.wallpaper_html, keep, "非旧名必须原样保留：{keep:?}");
        }
    }

    /// glassBlur 默认 25，但 0 是**合法取值**，必须能往返。
    ///
    /// 这两件事容易混淆：默认值只回答「字段缺失时取什么」，
    /// 不回答「0 该不该被当成没设置」。serde 的 `#[serde(default)]`
    /// 只在键不存在时生效，显式的 0 走正常反序列化 —— 本测试锁死该语义，
    /// 防止后人把默认值实现成「0 也算没设置」（如 `if v == 0 { default }`）。
    #[test]
    fn glass_blur_zero_is_a_real_value_not_missing() {
        // ① 显式 0：保留 0，不得被默认值顶替
        let s: Settings = serde_json::from_str(r#"{"glassBlur":0}"#).expect("应能解析");
        assert_eq!(s.glass_blur, 0, "显式 0 必须保留：0 = 不模糊，是合法选择");

        // ② 键缺失：才取默认 25
        let s: Settings = serde_json::from_str(r#"{}"#).expect("应能解析");
        assert_eq!(s.glass_blur, 25, "字段缺失才回落默认值");

        // ③ 往返：0 → 序列化 → 反序列化，仍是 0
        let mut s = Settings::default();
        s.glass_blur = 0;
        let text = serde_json::to_string(&s).expect("应能序列化");
        let back: Settings = serde_json::from_str(&text).expect("应能反序列化");
        assert_eq!(back.glass_blur, 0, "0 必须原样往返，不能在落盘/重载间漂移");

        // ④ 上界方向同样不应被默认值干扰（对照组，确认默认值没覆盖合法值）
        let s: Settings = serde_json::from_str(r#"{"glassBlur":120}"#).expect("应能解析");
        assert_eq!(s.glass_blur, 120, "非默认的合法值同样必须保留");
    }

    /// 侧面板配置（实例级）：默认值、camelCase 往返、缺字段回退。
    #[test]
    fn side_panel_config_default_and_roundtrip() {
        let d = SidePanelConfig::default();
        assert!(d.enabled, "默认应开启侧面板");
        assert_eq!(d.position, "left");
        assert_eq!(d.width, 0.20);
        assert_eq!(d.opacity, 0.0, "默认 0 = 不叠底色、与终端完全一致");
        assert_eq!(d.blocks, serde_json::json!([{ "kind": "tabs" }]));
        assert_eq!(d.widget_title_size, 13, "组件标题字号默认 13（比正文大一号）");
        assert!(d.widget_title_color.is_none(), "默认标题颜色 = 跟随主题（None）");

        let mut c = SidePanelConfig::default();
        c.enabled = false;
        c.position = "right".into();
        c.width = 0.33;
        c.opacity = 0.8;
        c.widget_title_color = Some("#aabbcc".into());
        let json = serde_json::to_string(&c).expect("序列化失败");
        assert!(json.contains("\"enabled\":false"), "实际 JSON: {json}");
        assert!(json.contains("\"position\":\"right\""));
        assert!(json.contains("\"widgetTitleColor\":\"#aabbcc\""), "实际 JSON: {json}");
        let back: SidePanelConfig = serde_json::from_str(&json).expect("反序列化失败");
        assert!(!back.enabled);
        assert_eq!(back.position, "right");
        assert_eq!(back.width, 0.33);
        assert_eq!(back.opacity, 0.8);
        assert_eq!(back.widget_title_color.as_deref(), Some("#aabbcc"));

        // 缺字段 → serde default
        let old: SidePanelConfig = serde_json::from_str(r#"{}"#).expect("空配置应能解析");
        assert!(old.enabled, "缺字段回退为开启");
        assert_eq!(old.position, "left");
        assert_eq!(old.width, 0.20);
        assert_eq!(old.opacity, 0.0);
        assert_eq!(old.widget_title_size, 13, "缺字段的旧配置回退默认字号 13");
        assert!(old.widget_title_color.is_none(), "缺字段回退跟随主题");
    }

    /// 抽屉标题颜色归一：合法 #rrggbb 保留（小写），其它一律 None（跟随主题）。
    #[test]
    fn side_panel_widget_title_color_normalizes() {
        assert_eq!(normalize_hex_color("#AABBCC").as_deref(), Some("#aabbcc"), "大写归一为小写");
        assert_eq!(normalize_hex_color("#88c0d0").as_deref(), Some("#88c0d0"));
        assert_eq!(normalize_hex_color(" #123456 ").as_deref(), Some("#123456"), "容忍首尾空格");
        assert_eq!(normalize_hex_color("#abc"), None, "三位短码不接受");
        assert_eq!(normalize_hex_color("88c0d0"), None, "缺 # 不接受");
        assert_eq!(normalize_hex_color("#zzzzzz"), None, "非十六进制不接受");
        assert_eq!(normalize_hex_color(""), None);
        // normalize 后非法颜色变 None；补丁里传非法色 → 回到跟随主题
        let mut c = SidePanelConfig::default();
        c.widget_title_color = Some("red".into());
        c.normalize();
        assert!(c.widget_title_color.is_none());
        let p: SidePanelPatch =
            serde_json::from_str(r##"{"widgetTitleColor":"#ffcc00"}"##).expect("补丁应能解析");
        c.apply_patch(&p);
        assert_eq!(c.widget_title_color.as_deref(), Some("#ffcc00"));
        let p: SidePanelPatch =
            serde_json::from_str(r#"{"widgetTitleColor":"bogus"}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert!(c.widget_title_color.is_none(), "非法颜色归一为 None（跟随主题）");
    }

    /// 侧面板归一化：位置非法→left；宽度夹到 [0.10, 0.35]；非有限值回默认。
    #[test]
    fn side_panel_normalization_bounds() {
        assert_eq!(normalize_side_panel_position("right"), "right");
        assert_eq!(normalize_side_panel_position("left"), "left");
        assert_eq!(normalize_side_panel_position("top"), "left");
        assert_eq!(normalize_side_panel_position(""), "left");

        assert_eq!(clamp_side_panel_width(0.05), 0.10, "低于下限夹到 10%");
        assert_eq!(clamp_side_panel_width(0.20), 0.20);
        assert_eq!(clamp_side_panel_width(0.35), 0.35);
        assert_eq!(clamp_side_panel_width(0.9), 0.35, "高于上限夹到 35%");
        assert_eq!(clamp_side_panel_width(f64::NAN), 0.20);
        assert_eq!(clamp_side_panel_width(f64::INFINITY), 0.20);

        assert_eq!(clamp_side_panel_opacity(-0.2), 0.0);
        assert_eq!(clamp_side_panel_opacity(0.5), 0.5);
        assert_eq!(clamp_side_panel_opacity(1.4), 1.0);
        assert_eq!(clamp_side_panel_opacity(f64::NAN), 0.0);

        assert_eq!(clamp_side_panel_widget_title_size(5), 10, "低于下限夹到 10");
        assert_eq!(clamp_side_panel_widget_title_size(13), 13);
        assert_eq!(clamp_side_panel_widget_title_size(30), 20, "高于上限夹到 20");
    }

    /// 补丁合并：只覆盖出现的字段、其余保持；归一在合并后生效。
    #[test]
    fn side_panel_patch_merges_and_normalizes() {
        let mut c = SidePanelConfig::default();
        c.position = "right".into();
        c.width = 0.30;
        c.opacity = 0.4;
        c.blocks = serde_json::json!([{ "kind": "calc" }]);

        // 只发宽度 → 其它字段不动
        let p: SidePanelPatch = serde_json::from_str(r#"{"width":0.25}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert_eq!(c.width, 0.25);
        assert_eq!(c.position, "right");
        assert_eq!(c.opacity, 0.4);
        assert_eq!(c.blocks, serde_json::json!([{ "kind": "calc" }]));

        // 只发组件标题字号 → 其它字段不动；越界值归一
        let p: SidePanelPatch =
            serde_json::from_str(r#"{"widgetTitleSize":16}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert_eq!(c.widget_title_size, 16);
        assert_eq!(c.width, 0.25, "补丁只应改它给出的字段");
        let p: SidePanelPatch =
            serde_json::from_str(r#"{"widgetTitleSize":99}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert_eq!(c.widget_title_size, 20, "越界字号夹到上限");

        // 超界宽度 + 非法位置 → 归一
        let p: SidePanelPatch =
            serde_json::from_str(r#"{"width":9.0,"position":"bottom"}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert_eq!(c.width, 0.35);
        assert_eq!(c.position, "left");

        // 空补丁（null 字段）不动任何东西
        let p: SidePanelPatch =
            serde_json::from_str(r#"{"enabled":null,"blocks":null}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert!(c.enabled);
        assert_eq!(c.blocks, serde_json::json!([{ "kind": "calc" }]));

        // blocks 显式传入 → 覆盖
        let p: SidePanelPatch = serde_json::from_str(r#"{"blocks":[{"kind":"notes"}]}"#).expect("补丁应能解析");
        c.apply_patch(&p);
        assert_eq!(c.blocks, serde_json::json!([{ "kind": "notes" }]));
    }

    /// 侧面板配置按 slot 分片：两 slot 互不覆盖；slot 0 首次读时从旧 settings.json 迁一次。
    #[test]
    fn side_panel_per_slot_isolation_and_legacy_migration() {
        with_isolated_config("sidepanel", |tmp| {
            let cfg_dir = tmp.join("liquidio");
            // 旧版把侧栏字段放在统一 settings.json 里
            std::fs::write(
                cfg_dir.join("settings.json"),
                r#"{"sidePanelEnabled":false,"sidePanelPosition":"right","sidePanelWidth":0.30,"sidePanelOpacity":0.8,"sidePanelBlocks":[{"kind":"calc"}]}"#,
            )
            .unwrap();

            // slot 0 首次读 → 从旧 settings 迁移（opacity 0.8 不是旧默认 0.5，应原样保留）
            let c0 = load_side_panel(0);
            assert!(!c0.enabled);
            assert_eq!(c0.position, "right");
            assert_eq!(c0.width, 0.30);
            assert_eq!(c0.opacity, 0.8);
            assert_eq!(c0.blocks, serde_json::json!([{ "kind": "calc" }]));
            assert!(cfg_dir.join("sidepanel-0.json").exists(), "迁移结果应落盘为 sidepanel-0.json");

            // slot 1 首次读 → 不继承旧 settings，用默认
            let c1 = load_side_panel(1);
            assert!(c1.enabled);
            assert_eq!(c1.position, "left");
            assert_eq!(c1.width, 0.20);
            assert_eq!(c1.blocks, serde_json::json!([{ "kind": "tabs" }]));

            // 改 slot 1 宽度 → 只写 sidepanel-1.json，slot 0 不受影响
            let p: SidePanelPatch = serde_json::from_str(r#"{"width":0.25}"#).unwrap();
            let after1 = patch_side_panel(1, &p).unwrap();
            assert_eq!(after1.width, 0.25);
            assert_eq!(load_side_panel(0).width, 0.30, "slot 0 的宽度不得被 slot 1 的写入影响");
            assert_eq!(load_side_panel(1).width, 0.25);
            assert!(cfg_dir.join("sidepanel-1.json").metadata().unwrap().len() > 0);

            // 改 slot 0 的 blocks → 不影响 slot 1
            let p: SidePanelPatch =
                serde_json::from_str(r#"{"blocks":[{"kind":"notes"}]}"#).unwrap();
            patch_side_panel(0, &p).unwrap();
            assert_eq!(load_side_panel(0).blocks, serde_json::json!([{ "kind": "notes" }]));
            assert_eq!(load_side_panel(1).blocks, serde_json::json!([{ "kind": "tabs" }]));

            // 二次 load 幂等（不再走迁移）
            assert_eq!(load_side_panel(0).blocks, serde_json::json!([{ "kind": "notes" }]));
        });
    }
}
