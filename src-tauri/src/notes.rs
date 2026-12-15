//! 微记录（原「便签」）：独立存储目录，不进 settings.json。
//!
//!   ~/.config/liquidio/notes/
//!   ├── notes.json        — 全部微记录（JSON 数组）
//!   └── images/           — 上传的图片（<uuid>.<ext>，原图被删不影响）
//!
//! 写入一律「临时名 + rename」原子写；文件锁与 settings 同源（fs2 flock）。
//! 图片导入只做复制入库，删除只允许删 images/ 目录内的文件（防路径穿越）。

use serde::{Deserialize, Serialize};
use std::path::PathBuf;

use crate::error::{Error, Result};
use crate::settings;

/// 单条微记录。字段全部 camelCase，与前端 `NoteItem` 一一对应。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Note {
    pub id: String,
    #[serde(default)]
    pub title: String,
    #[serde(default)]
    pub content: String,
    #[serde(default)]
    pub category: String,
    #[serde(default)]
    pub images: Vec<String>,
    #[serde(default)]
    pub created_at: i64,
    #[serde(default)]
    pub updated_at: i64,
    #[serde(default)]
    pub reminder: Option<NoteReminder>,
}

/// 提醒状态机数据（见前端 notes-store 的触发判据）。
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NoteReminder {
    /// 设定的提醒时间（毫秒时间戳）
    pub due_at: i64,
    /// "pending"（继续提醒）| "done"（已完成）
    #[serde(default = "default_state")]
    pub state: String,
    /// 「稍后」的下次时间；None = 用 dueAt
    #[serde(default)]
    pub snooze_until: Option<i64>,
    /// 本轮是否已提醒过（> 有效时间即视为已提醒）
    #[serde(default)]
    pub last_fired_at: Option<i64>,
}

fn default_state() -> String {
    "pending".into()
}

pub fn notes_dir() -> Result<PathBuf> {
    let dir = settings::config_dir()?.join("notes");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

pub fn images_dir() -> Result<PathBuf> {
    let dir = notes_dir()?.join("images");
    std::fs::create_dir_all(&dir)?;
    Ok(dir)
}

fn notes_path() -> Result<PathBuf> {
    Ok(notes_dir()?.join("notes.json"))
}

fn read_notes(path: &PathBuf) -> Vec<Note> {
    std::fs::read_to_string(path)
        .ok()
        .and_then(|s| serde_json::from_str::<Vec<Note>>(&s).ok())
        .unwrap_or_default()
}

fn write_notes(path: &PathBuf, notes: &[Note]) -> Result<()> {
    let json = serde_json::to_string_pretty(notes)
        .map_err(|e| Error::msg(format!("序列化失败: {e}")))?;
    let tmp = path.with_extension("json.tmp");
    std::fs::write(&tmp, json)?;
    settings::set_owner_only(&tmp);
    std::fs::rename(&tmp, path)?;
    Ok(())
}

/// 读取全部微记录（文件不存在/损坏 → 空数组，不报错）。
#[tauri::command]
pub fn notes_load() -> Result<Vec<Note>> {
    let p = notes_path()?;
    Ok(read_notes(&p))
}

/// 覆写全部微记录（flock 串行化 + 原子写）。
#[tauri::command]
pub fn notes_save(notes: Vec<Note>) -> Result<()> {
    let p = notes_path()?;
    let lock_path = p.with_extension("json.lock");
    let lock_file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .open(&lock_path)?;
    fs2::FileExt::lock_exclusive(&lock_file)?;
    let res = write_notes(&p, &notes);
    fs2::FileExt::unlock(&lock_file)?;
    res
}

/// 把外部图片复制进 notes/images/，返回落点绝对路径。
///
/// 只接受常规文件；扩展名保留（小写，未知扩展名回退 .img）。
#[tauri::command]
pub fn notes_import_image(src: String) -> Result<String> {
    let meta = std::fs::metadata(&src)?;
    if !meta.is_file() {
        return Err(Error::msg("不是常规文件，无法导入图片"));
    }
    let ext = std::path::Path::new(&src)
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_lowercase())
        .filter(|s| !s.is_empty() && s.len() <= 8 && s.chars().all(|c| c.is_ascii_alphanumeric()))
        .unwrap_or_else(|| "img".into());
    let dir = images_dir()?;
    let name = format!("{}.{}", uuid::Uuid::new_v4(), ext);
    let dst = dir.join(name);
    std::fs::copy(&src, &dst)?;
    settings::set_owner_only(&dst);
    Ok(dst.to_string_lossy().into_owned())
}

/// 删除一张微记录图片：只允许删 notes/images/ 内的文件。
#[tauri::command]
pub fn notes_remove_image(path: String) -> Result<()> {
    let dir = images_dir()?.canonicalize()?;
    let target = std::path::Path::new(&path)
        .canonicalize()
        .map_err(|e| Error::msg(format!("图片不存在: {e}")))?;
    if !target.starts_with(&dir) {
        return Err(Error::msg("拒绝删除微记录目录之外的图片"));
    }
    std::fs::remove_file(&target)?;
    Ok(())
}
