//! 图片轮播（侧栏叶子组件）后端：组件配置 + 目录扫描。
//!
//! 配置文件：`config_dir()/photos.json`（全局一份，与 minibrowser.json 同语义，不进侧栏分片）。
//!
//! 字段（camelCase，前端 `PhotoConfig` 一一对应）：
//!   · dirs          —— 图片目录列表（去空白/去重）
//!   · intervalSec   —— 停留时长（秒，≥1，默认 5，无上限）
//!   · transition    —— 切换方式："fade"（淡入淡出）| "slide"（滑入）
//!   · kenBurns      —— 缓慢放大后缩回动态特效（放大 5 秒 + 缩回 5 秒共 10 秒一轮；
//!                     启用时前端调度会在停留时长上额外加 10 秒，实际停留最少 11 秒）
//!   · scanSubdirs   —— 是否扫描目录的一层子目录（默认 true）
//!   · heightPct     —— 占侧面板高度百分比（5–50，默认 20）
//!
//! 扫描规则（与壁纸不同，壁纸是「本层有图就不扫子目录」）：
//!   · scanSubdirs=true  → 目录本层 + 一层子目录（不递归更深）
//!   · scanSubdirs=false → 只扫目录本层
//!   汇总上限 500 张，多目录按有效目录数均分配额（防第一个大目录吃满配额）。

use std::collections::HashSet;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::error::{Error, Result};
use crate::settings;

/// 图片总数上限
pub const MAX_PHOTOS: usize = 500;

/// 组件高度百分比范围
pub const MIN_HEIGHT_PCT: u32 = 5;
pub const MAX_HEIGHT_PCT: u32 = 50;
/// 默认高度百分比
pub const DEFAULT_HEIGHT_PCT: u32 = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PhotoConfig {
    /// 图片目录列表
    #[serde(default)]
    pub dirs: Vec<String>,
    /// 停留时长（秒，≥1，默认 5）
    #[serde(default = "default_interval_sec")]
    pub interval_sec: u32,
    /// 切换方式："fade" | "slide"
    #[serde(default = "default_transition")]
    pub transition: String,
    /// 缓慢放大后缩回（放大 5 秒 + 缩回 5 秒共 10 秒一轮；启用时实际停留额外加 10 秒）
    #[serde(default)]
    pub ken_burns: bool,
    /// 是否扫描目录的一层子目录（默认 true）
    #[serde(default = "default_true")]
    pub scan_subdirs: bool,
    /// 占侧面板高度百分比（5–50，默认 20）
    #[serde(default = "default_height_pct")]
    pub height_pct: u32,
}

fn default_interval_sec() -> u32 {
    5
}
fn default_transition() -> String {
    "fade".into()
}
fn default_true() -> bool {
    true
}
fn default_height_pct() -> u32 {
    DEFAULT_HEIGHT_PCT
}

impl Default for PhotoConfig {
    fn default() -> Self {
        Self {
            dirs: Vec::new(),
            interval_sec: default_interval_sec(),
            transition: default_transition(),
            ken_burns: false,
            scan_subdirs: true,
            height_pct: default_height_pct(),
        }
    }
}

impl PhotoConfig {
    /// 归一：目录去空白/去重；停留时长 ≥1；切换方式非法回 fade；
    /// 高度夹到 [5, 50]；kenBurns 不受停留时长限制（动态特效固定 10 秒一轮，
    /// 前端调度在启用时会额外加上这 10 秒，实际停留最少 11 秒）。
    pub fn normalize(&mut self) {
        let mut seen = HashSet::new();
        self.dirs = self
            .dirs
            .iter()
            .map(|d| d.trim().to_string())
            .filter(|d| !d.is_empty() && seen.insert(d.clone()))
            .collect();
        self.interval_sec = self.interval_sec.max(1);
        if self.transition != "fade" && self.transition != "slide" {
            self.transition = "fade".into();
        }
        self.height_pct = self
            .height_pct
            .clamp(MIN_HEIGHT_PCT, MAX_HEIGHT_PCT);
    }
}

fn photos_path() -> Result<PathBuf> {
    Ok(settings::config_dir()?.join("photos.json"))
}

pub fn load_config() -> PhotoConfig {
    let mut c: PhotoConfig = photos_path()
        .ok()
        .and_then(|p| std::fs::read_to_string(p).ok())
        .and_then(|t| serde_json::from_str(&t).ok())
        .unwrap_or_default();
    c.normalize();
    c
}

fn save_config(c: &PhotoConfig) -> Result<()> {
    let p = photos_path()?;
    let lock_path = p.with_extension("json.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&lock_path)?;
    fs2::FileExt::lock_exclusive(&lock_file)?;
    let res = (|| {
        let json = serde_json::to_string_pretty(c)
            .map_err(|e| Error::msg(format!("序列化失败: {e}")))?;
        let tmp = p.with_extension("json.tmp");
        std::fs::write(&tmp, json)?;
        settings::set_owner_only(&tmp);
        std::fs::rename(&tmp, &p)?;
        Ok(())
    })();
    fs2::FileExt::unlock(&lock_file)?;
    res
}

/* =========================================================================
 * 目录扫描
 * ========================================================================= */

/// 收集单个目录的图片。
/// scan_subdirs=true：本层 + 一层子目录（不递归更深）；false：只本层。
fn collect_dir(dir: &Path, scan_subdirs: bool) -> Vec<String> {
    let mut out = crate::images_in_dir(dir);
    if scan_subdirs {
        let Ok(rd) = std::fs::read_dir(dir) else {
            return out;
        };
        let mut subdirs: Vec<PathBuf> = rd
            .flatten()
            .map(|e| e.path())
            .filter(|p| p.is_dir())
            .collect();
        subdirs.sort(); // 稳定顺序
        for sub in subdirs {
            out.extend(crate::images_in_dir(&sub));
        }
    }
    out.sort();
    out
}

/// 汇总多个目录的图片：去重、全局排序、上限 500。
/// 配额按「有图的有效目录数」均分（不是先到先得：否则第一个大目录吃满 500，
/// 后面的目录一张也轮不到）。
pub fn collect_photos(dirs: &[String], scan_subdirs: bool) -> Vec<String> {
    let mut uniq: Vec<String> = Vec::new();
    for d in dirs {
        let d = d.trim().to_string();
        if d.is_empty() || uniq.iter().any(|x| x == &d) {
            continue;
        }
        uniq.push(d);
    }
    let groups: Vec<Vec<String>> = uniq
        .iter()
        .map(|d| collect_dir(Path::new(d), scan_subdirs))
        .filter(|v| !v.is_empty())
        .collect();
    if groups.is_empty() {
        return Vec::new();
    }
    let quota = (MAX_PHOTOS / groups.len()).max(1);

    let mut seen: HashSet<String> = HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for group in groups {
        let mut taken = 0usize;
        for p in group {
            if taken >= quota || out.len() >= MAX_PHOTOS {
                break;
            }
            if seen.insert(p.clone()) {
                out.push(p);
                taken += 1;
            }
        }
    }
    out.sort(); // 全局排序：轮播顺序稳定
    out
}

/* =========================================================================
 * Tauri 命令
 * ========================================================================= */

#[tauri::command]
pub fn photos_get() -> Result<PhotoConfig> {
    Ok(load_config())
}

#[tauri::command]
pub fn photos_set(mut config: PhotoConfig) -> Result<PhotoConfig> {
    config.normalize();
    save_config(&config)?;
    Ok(config)
}

#[tauri::command]
pub fn photos_list(dirs: Vec<String>, scan_subdirs: bool) -> Result<Vec<String>> {
    Ok(collect_photos(&dirs, scan_subdirs))
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Tmp(std::path::PathBuf);
    impl Tmp {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "liquidio-photos-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            std::fs::create_dir_all(&p).unwrap();
            Tmp(p)
        }
        fn file(&self, rel: &str) {
            let p = self.0.join(rel);
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(&p, b"x").unwrap();
        }
        fn s(&self, rel: &str) -> String {
            self.0.join(rel).to_string_lossy().into_owned()
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn names(v: &[String]) -> Vec<String> {
        v.iter()
            .map(|p| Path::new(p).file_name().unwrap().to_string_lossy().into_owned())
            .collect()
    }

    #[test]
    fn defaults() {
        let d = PhotoConfig::default();
        assert_eq!(d.interval_sec, 5);
        assert_eq!(d.transition, "fade");
        assert!(!d.ken_burns);
        assert!(d.scan_subdirs);
        assert_eq!(d.height_pct, 20);
        assert!(d.dirs.is_empty());
    }

    #[test]
    fn normalize_clamps() {
        let mut c = PhotoConfig {
            dirs: vec![" /a ".into(), "/a".into(), "".into(), "  ".into(), "/b".into()],
            interval_sec: 0,
            transition: "weird".into(),
            ken_burns: true,
            scan_subdirs: false,
            height_pct: 99,
        };
        c.normalize();
        assert_eq!(c.dirs, vec!["/a".to_string(), "/b".to_string()]);
        assert_eq!(c.interval_sec, 1);
        assert_eq!(c.transition, "fade");
        assert!(c.ken_burns, "1 秒，kenBurns 允许");
        assert_eq!(c.height_pct, 50);

        let mut c2 = PhotoConfig {
            height_pct: 1,
            ken_burns: true,
            interval_sec: 7,
            ..PhotoConfig::default()
        };
        c2.normalize();
        assert_eq!(c2.height_pct, 5);
        assert!(c2.ken_burns, "任意停留时长都允许动态特效（前端调度自动加 10 秒动画时长）");

        let mut c3 = PhotoConfig {
            ken_burns: true,
            interval_sec: 60,
            ..PhotoConfig::default()
        };
        c3.normalize();
        assert!(c3.ken_burns, "60 秒也不再强制关闭 kenBurns");
    }

    #[test]
    fn scan_subdirs_toggle() {
        let t = Tmp::new("subdirs");
        t.file("a.png");
        t.file("s1/b.jpg");
        t.file("s1/deep/c.png"); // 第二层：永远不扫
        let with_sub = collect_photos(&[t.s("")], true);
        assert_eq!(names(&with_sub), vec!["a.png", "b.jpg"], "一层子目录要扫、二层不扫");
        let without_sub = collect_photos(&[t.s("")], false);
        assert_eq!(names(&without_sub), vec!["a.png"], "关闭后只扫本层");
    }

    #[test]
    fn quota_even_and_cap_500() {
        let big = Tmp::new("big");
        let small = Tmp::new("small");
        for i in 0..600 {
            big.file(&format!("b{i:04}.png"));
        }
        for i in 0..3 {
            small.file(&format!("s{i}.png"));
        }
        let got = collect_photos(&[big.s(""), small.s("")], false);
        let n_small = names(&got).iter().filter(|n| n.starts_with('s')).count();
        assert_eq!(n_small, 3, "小目录必须全部在场");
        assert_eq!(got.len(), 253, "500/2=250 + 3");

        let huge = Tmp::new("cap");
        for i in 0..700 {
            huge.file(&format!("x{i:04}.png"));
        }
        let all = collect_photos(&[huge.s("")], false);
        assert_eq!(all.len(), MAX_PHOTOS);
    }

    #[test]
    fn invalid_and_dup_dirs_are_ignored() {
        let t = Tmp::new("dup");
        t.file("a.png");
        let got = collect_photos(
            &[t.s(""), t.s(""), t.s("nope"), "  ".into()],
            true,
        );
        assert_eq!(got.len(), 1);
    }

    #[test]
    fn roundtrip_normalizes_on_save() {
        let _guard = settings::tests::env_lock_public();
        let tmp = std::env::temp_dir().join(format!(
            "liquidio-photos-cfg-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(tmp.join("liquidio")).unwrap();
        let prev = std::env::var("XDG_CONFIG_HOME").ok();
        std::env::set_var("XDG_CONFIG_HOME", &tmp);

        let mut c = PhotoConfig {
            dirs: vec![" /x ".into()],
            interval_sec: 9,
            transition: "slide".into(),
            ken_burns: true,
            scan_subdirs: false,
            height_pct: 33,
        };
        c.normalize();
        save_config(&c).unwrap();
        let back = load_config();
        assert_eq!(back.dirs, vec!["/x".to_string()]);
        assert_eq!(back.interval_sec, 9);
        assert_eq!(back.transition, "slide");
        assert!(back.ken_burns, "9 秒也保留 kenBurns（不再按停留时长强制关闭）");
        assert!(!back.scan_subdirs);
        assert_eq!(back.height_pct, 33);

        match prev {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }
}
