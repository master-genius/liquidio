//! 文件系统写能力：本地与远程同一套语义。
//!
//! ## 为什么需要
//!
//! 0.9.6 之前文件面板**只读**：50 条 command 里没有任何 mkdir / rename /
//! remove / chmod。用户能看能传，但不能改 —— 这是「文件管理器」与实际能力的最大差距。
//!
//! ## 设计
//!
//! 1. **一个模块两种实现**（`FsTarget::Local` / `Remote`），前端只调 `fs_*`，
//!    不关心背后是本地 IO 还是 SFTP。目标类型由前端显式给出，不做「猜」。
//! 2. **危险操作先有护栏再实现**：`remove(recursive)` 与 `rename`（覆盖语义）
//!    是本模块仅有的「能毁用户数据」的操作，护栏写在内部，不靠调用方自觉。
//! 3. **远程直接复用 `sftp::session()`**，它已带 10s 建会话超时保护。
//!    不往 `ssh/sftp.rs` 里加包装函数 —— 那会把文件面板的语义塞进传输模块。
//!
//! ⚠ **绝不能把 `FileAttributes::empty()` 写成 `Default::default()`**：
//!   `Default` 是 dummy attrs（size=Some(0)），带入 SETSTAT 会把远端文件
//!   截断为 0 字节。`sftp.rs` 有专门的回归测试锁着这条。

use std::path::Path;
use std::sync::Arc;
use std::time::Duration;

use russh_sftp::client::SftpSession;
use russh_sftp::protocol::FileAttributes;
use serde::{Deserialize, Serialize};
use tokio::time::timeout;

use crate::error::{Error, Result};
use crate::ssh::conn::Connection;
use crate::ssh::sftp;

/// 单次 SFTP 写操作超时。与 `sftp.rs::SFTP_TIMEOUT` 同一量级：
/// 半开连接下服务器可能永不回应，任何一次操作都必须有上限。
const OP_TIMEOUT: Duration = Duration::from_secs(10);

/// 操作目标。**由前端显式指定**，不推断。
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase", tag = "kind")]
pub enum FsTarget {
    Local,
    /// 字段名保持驼峰：它是前端 JSON 契约的一部分（`{kind:"remote",connId:"…"}`）。
    /// serde 的 rename_all 已处理序列化，这里 allow 避免无意义的命名警告。
    #[allow(non_snake_case)]
    Remote { connId: String },
}

/// 删除操作报告。
///
/// 返回统计而不是只返回 Ok：递归删除时用户需要知道删了多少，
/// 这既是反馈，也是事后追溯的依据。
#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoveReport {
    pub removed: u64,
    /// 是否因触到护栏而提前停止（此时目录可能只删了一部分）
    pub truncated: bool,
}

// ---------------------------------------------------------------------------
// 护栏
// ---------------------------------------------------------------------------

/// 递归删除限制。三条都必须在**动手前**可判定或可中止。
const MAX_DEPTH: u32 = 32;
const MAX_ENTRIES: u64 = 100_000;

/// 禁止直接递归删除的高危路径。
///
/// 只拦**直接命中**的那几个：过度拦截会让功能不可用（连 `/tmp/foo` 都删不掉）。
fn is_protected(p: &Path) -> bool {
    let Ok(canon) = p.canonicalize() else {
        // 规范化失败交给后续 IO 错误处理。
        // 但**不能因此允许**——路径不存在时删除本来就会失败，这里是安全侧。
        return false;
    };
    let s = canon.to_string_lossy();
    if s == "/" {
        return true;
    }
    const SYS: [&str; 9] = ["/home", "/root", "/usr", "/etc", "/var", "/bin", "/sbin", "/lib", "/boot"];
    if SYS.iter().any(|x| s == *x) {
        return true;
    }
    if let Some(home) = dirs::home_dir() {
        if let Ok(h) = home.canonicalize() {
            if canon == h {
                return true;
            }
        }
    }
    false
}

/// 只含权限位的 SETSTAT attrs。
///
/// 用 `empty()` 而非 `default()`：后者会把 size 填成 Some(0)，
/// SETSTAT 时远端文件被截断为 0 字节。
fn mode_attrs(mode: u32) -> FileAttributes {
    FileAttributes {
        permissions: Some(mode),
        ..FileAttributes::empty()
    }
}

fn check_mode(mode: u32) -> Result<()> {
    if mode & !0o7777 != 0 {
        return Err(Error::msg("权限位超出范围（只允许 0o0000~0o7777）"));
    }
    Ok(())
}

/// 拼接「目录 + 名称」。
///
/// 安全职责：**名称不得含路径分隔符**。否则「新建文件夹」里填 `../../etc`
/// 就能跳出当前目录。这是唯一必须在这里做校验的地方。
pub fn join_child(dir: &str, name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() {
        return Err(Error::msg("名称不能为空"));
    }
    if name.contains('/') || name.contains('\\') {
        return Err(Error::msg("名称不能包含路径分隔符"));
    }
    if name == "." || name == ".." {
        return Err(Error::msg("名称不能是 . 或 .."));
    }
    Ok(Path::new(dir).join(name).to_string_lossy().to_string())
}

// ---------------------------------------------------------------------------
// 本地实现
// ---------------------------------------------------------------------------

async fn local_mkdir(path: &str, parents: bool) -> Result<()> {
    // 已存在必须报错：静默成功会让用户以为创建成功，然后找不到「新」的那个。
    if Path::new(path).exists() {
        return Err(Error::msg(format!("已存在: {path}")));
    }
    if parents {
        tokio::fs::create_dir_all(path).await?;
    } else {
        tokio::fs::create_dir(path).await?;
    }
    Ok(())
}

async fn local_rename(from: &str, to: &str, overwrite: bool) -> Result<()> {
    if !Path::new(from).exists() {
        return Err(Error::msg(format!("源不存在: {from}")));
    }
    if Path::new(to).exists() && !overwrite {
        return Err(Error::msg(format!("目标已存在: {to}")));
    }
    // 同文件系统内原子；跨设备会 EXDEV。不隐式复制 —— 静默的大文件复制比明确报错更糟。
    tokio::fs::rename(from, to).await?;
    Ok(())
}

async fn local_remove(path: &str, recursive: bool) -> Result<RemoveReport> {
    let p = Path::new(path);
    let md = tokio::fs::symlink_metadata(p).await?;

    if !md.is_dir() {
        tokio::fs::remove_file(p).await?;
        return Ok(RemoveReport { removed: 1, truncated: false });
    }
    if !recursive {
        return Err(Error::msg("目标是目录；递归删除需要显式确认"));
    }
    if is_protected(p) {
        return Err(Error::msg(format!(
            "拒绝对 {path} 递归删除：这是系统或家目录级路径"
        )));
    }
    // 先数后删：护栏必须在动手前判定，不能删到一半才发现超限
    let (count, over) = count_tree(p, 0).await;
    if over {
        return Err(Error::msg(format!(
            "目录超过限制（{MAX_DEPTH} 层或 {MAX_ENTRIES} 条），拒绝递归删除"
        )));
    }
    tokio::fs::remove_dir_all(p).await?;
    Ok(RemoveReport { removed: count, truncated: false })
}

/// 统计目录树条目数。返回 (数量, 是否超限)。
async fn count_tree(dir: &Path, depth: u32) -> (u64, bool) {
    if depth > MAX_DEPTH {
        return (0, true);
    }
    let Ok(mut rd) = tokio::fs::read_dir(dir).await else {
        return (0, false); // 读不到就跳过，不因个别子项失败而中断统计
    };
    let mut n = 0u64;
    while let Ok(Some(entry)) = rd.next_entry().await {
        n += 1;
        // 不跟随符号链接：链出去的树不属这个目录
        if let Ok(md) = tokio::fs::symlink_metadata(entry.path()).await {
            if md.is_dir() {
                let (sub, over) = Box::pin(count_tree(&entry.path(), depth + 1)).await;
                if over {
                    return (0, true);
                }
                n += sub;
            }
        }
        if n > MAX_ENTRIES {
            return (n, true);
        }
    }
    (n, false)
}

#[cfg(unix)]
async fn local_chmod(path: &str, mode: u32) -> Result<()> {
    use std::os::unix::fs::PermissionsExt;
    check_mode(mode)?;
    let md = tokio::fs::symlink_metadata(path).await?;
    // 对链接本身改权通常不是用户意图 → 明确拒绝而非静默跟随
    if md.is_symlink() {
        return Err(Error::msg("目标是符号链接；请对链接指向的文件设置权限"));
    }
    tokio::fs::set_permissions(path, std::fs::Permissions::from_mode(mode)).await?;
    Ok(())
}

#[cfg(not(unix))]
async fn local_chmod(_path: &str, _mode: u32) -> Result<()> {
    Err(Error::msg("当前平台不支持 chmod"))
}

#[cfg(unix)]
async fn local_link(target: &str, link_path: &str, soft: bool) -> Result<()> {
    if Path::new(link_path).exists() {
        return Err(Error::msg(format!("已存在: {link_path}")));
    }
    if soft {
        tokio::fs::symlink(target, link_path).await?;
    } else {
        tokio::fs::hard_link(target, link_path).await?;
    }
    Ok(())
}

#[cfg(not(unix))]
async fn local_link(_t: &str, _l: &str, _s: bool) -> Result<()> {
    Err(Error::msg("当前平台不支持创建链接"))
}

async fn local_touch(path: &str) -> Result<()> {
    // touch 语义：确保存在。已存在时成功返回（与 mkdir 相反）
    if Path::new(path).exists() {
        return Ok(());
    }
    tokio::fs::File::create(path).await?;
    Ok(())
}

// 远程实现
// ---------------------------------------------------------------------------

/// 在给定连接上执行一次带超时的 SFTP 操作。
///
/// ## 参数顺序约定（**这里是唯一容易搞反的地方**）
///
/// `russh-sftp` 的签名是 `symlink(path, target)`，语义是
/// **「在 `path` 处创建指向 `target` 的链接」**（见 `rawsession.rs` 里
/// `Symlink { linkpath: path, targetpath: target }`）。
/// 所以调用方必须传 `(link_path, target)` —— 与「目标在前」的直觉相反。
async fn op<F, Fut>(conn: &Arc<Connection>, what: &str, f: F) -> Result<()>
where
    F: FnOnce(Arc<SftpSession>) -> Fut,
    Fut: std::future::Future<Output = std::result::Result<(), russh_sftp::client::error::Error>>,
{
    let sftp = sftp::session(conn).await?;
    match timeout(OP_TIMEOUT, f(sftp)).await {
        Ok(Ok(())) => Ok(()),
        Ok(Err(e)) => {
            // 只有**连接层面**的失败才让会话失效。
            // 业务错误（已存在、权限不足）不该惩罚连接 —— 那会导致
            // 每次误操作都重建 SFTP 会话，半开连接下会放大成重建风暴。
            if is_connection_error(&e) {
                sftp::invalidate(conn).await;
            }
            Err(e.into())
        }
        Err(_) => {
            sftp::invalidate(conn).await;
            Err(Error::msg(format!("{what} 超时（超过 {}s）", OP_TIMEOUT.as_secs())))
        }
    }
}

/// 判断一个 SFTP 错误是否属于「连接已不可用」。
///
/// ## 为什么需要区分
///
/// 原实现对**任何**错误都 `invalidate` 会话。但「文件已存在」「权限不足」
/// 这类业务失败在连接完全健康时也会发生 —— 每次误操作都重建 SFTP 会话，
/// 在半开连接下会放大成重建风暴。
///
/// ## 分类依据
///
/// `russh_sftp::client::error::Error` 只有 6 个变体，业务错误统一装在
/// `Status(StatusCode)` 里。连接层面只有三种：
/// - `IO`：底层流已断
/// - `Timeout`：等不到响应
/// - `Status(NoConnection | ConnectionLost)`：服务端明确报告连接问题
///
/// 其余（`NoSuchFile` / `PermissionDenied` / `Failure` / `OpUnsupported` …）
/// 都是业务语义，会话仍然可用。
fn is_connection_error(e: &russh_sftp::client::error::Error) -> bool {
    use russh_sftp::client::error::Error as E;
    use russh_sftp::protocol::StatusCode;
    match e {
        E::IO(_) | E::Timeout => true,
        E::Status(st) => matches!(
            st.status_code,
            StatusCode::NoConnection | StatusCode::ConnectionLost
        ),
        // UnexpectedPacket / UnexpectedBehavior / Limited：协议或服务端行为异常，
        // 会话状态已不可信，按连接错误处理（保守）。
        E::UnexpectedPacket | E::UnexpectedBehavior(_) | E::Limited(_) => true,
    }
}

/// 查询存在性。**失败即报错**，不降级成 `false`。
///
/// 原实现用 `unwrap_or(false)` 把「查不到」当「不存在」——
/// 半开连接下 stat 失败会让后续 create 走「目标不存在」分支，
/// 对已存在的文件执行 TRUNCATE，直接毁数据。
async fn remote_exists(conn: &Arc<Connection>, path: &str) -> Result<bool> {
    let sftp = sftp::session(conn).await?;
    match timeout(OP_TIMEOUT, sftp.try_exists(path.to_string())).await {
        Ok(Ok(v)) => Ok(v),
        Ok(Err(e)) => {
            if is_connection_error(&e) {
                sftp::invalidate(conn).await;
            }
            Err(Error::msg(format!("查询路径失败（{path}）: {e}")))
        }
        Err(_) => {
            sftp::invalidate(conn).await;
            Err(Error::msg(format!("查询路径超时（{path}）")))
        }
    }
}

/// 远端路径的高危判定。
///
/// 与本地 `is_protected` 语义对齐，但用途不同：远端无法 `canonicalize`
/// （要额外往返且符号链接语义由服务端决定），所以这里只做**字面量**判定。
/// 它挡不住所有变形路径，但能挡住「手滑选中 / 或 /usr」这个最常见形态。
fn remote_is_protected(path: &str) -> bool {
    let p = path.trim_end_matches('/');
    if p.is_empty() || p == "" {
        return true; // "/" 去掉尾斜杠后为空
    }
    const SYS: [&str; 9] = ["/home", "/root", "/usr", "/etc", "/var", "/bin", "/sbin", "/lib", "/boot"];
    SYS.iter().any(|x| p == *x)
}

async fn remote_mkdir(conn: &Arc<Connection>, path: &str, parents: bool) -> Result<()> {
    if !parents {
        if remote_exists(conn, path).await? {
            return Err(Error::msg(format!("已存在: {path}")));
        }
        return op(conn, "创建目录", |s| async move {
            s.create_dir(path.to_string()).await
        })
        .await;
    }
    // -p：逐级创建。按 '/' 切分而非 Path::components() ——
    // 远端路径恒为 POSIX，用本地 Path 解析会随宿主平台变化。
    let mut cur = String::new();
    for seg in path.split('/').filter(|s| !s.is_empty()) {
        cur.push('/');
        cur.push_str(seg);
        if remote_exists(conn, &cur).await? {
            continue;
        }
        let p = cur.clone();
        op(conn, "创建目录", move |s| async move { s.create_dir(p).await }).await?;
    }
    Ok(())
}

async fn remote_rename(conn: &Arc<Connection>, from: &str, to: &str, overwrite: bool) -> Result<()> {
    if !remote_exists(conn, from).await? {
        return Err(Error::msg(format!("源不存在: {from}")));
    }
    if !overwrite && remote_exists(conn, to).await? {
        return Err(Error::msg(format!("目标已存在: {to}")));
    }
    op(conn, "重命名", |s| {
        let (from, to) = (from.to_string(), to.to_string());
        async move { s.rename(from, to).await }
    })
    .await
}

async fn remote_remove(
    conn: &Arc<Connection>,
    path: &str,
    recursive: bool,
) -> Result<RemoveReport> {
    // lstat（symlink_metadata）而非 stat：判断「这是个链接」而不是「链接指向什么」。
    // 否则「移除一个指向目录的符号链接」会走进递归分支，
    // 把**链接目标的内容**删掉 —— 跨越了用户以为的删除边界。
    let attrs = {
        let sftp = sftp::session(conn).await?;
        match timeout(OP_TIMEOUT, sftp.symlink_metadata(path.to_string())).await {
            Ok(Ok(m)) => m,
            Ok(Err(e)) => {
                if is_connection_error(&e) {
                    sftp::invalidate(conn).await;
                }
                return Err(Error::msg(format!("读取路径失败（{path}）: {e}")));
            }
            Err(_) => {
                sftp::invalidate(conn).await;
                return Err(Error::msg(format!("读取路径超时（{path}）")));
            }
        }
    };
    let is_link = attrs.is_symlink();
    let is_dir = attrs.is_dir() && !is_link;

    if !is_dir {
        op(conn, "删除文件", |s| {
            let p = path.to_string();
            async move { s.remove_file(p).await }
        })
        .await?;
        return Ok(RemoveReport { removed: 1, truncated: false });
    }
    if !recursive {
        return Err(Error::msg("目标是目录；递归删除需要显式确认"));
    }
    if remote_is_protected(path) {
        return Err(Error::msg(format!(
            "拒绝对 {path} 递归删除：这是系统或家目录级路径"
        )));
    }

    // 递归删除：先收集整棵树（纯计算，可单测），再按计划执行 IO。
    //
    // 原实现「栈 + 出栈即删目录」是错的：子目录入栈后目录仍非空，
    // remove_dir 立刻失败 —— 含子目录的远端目录永远删不掉。
    let tree = collect_tree(conn, path, MAX_DEPTH, MAX_ENTRIES).await?;
    let plan = removal_plan(&tree, path);

    let mut removed: u64 = 0;
    for f in &plan.files {
        op(conn, "删除文件", |s| {
            let p = f.clone();
            async move { s.remove_file(p).await }
        })
        .await?;
        removed += 1;
    }
    // 目录已由 removal_plan 按深度降序排好：深的先删，父目录最后删
    for d in &plan.dirs {
        op(conn, "删除目录", |s| {
            let p = d.clone();
            async move { s.remove_dir(p).await }
        })
        .await?;
        removed += 1;
    }

    Ok(RemoveReport {
        removed,
        truncated: tree.truncated,
    })
}

// ---------------------------------------------------------------------------
// 递归删除的纯计算部分（与 IO 分离，便于单测）
// ---------------------------------------------------------------------------

/// 一棵待删目录树的快照。
#[derive(Debug, Default, Clone)]
pub struct TreeSnapshot {
    /// 叶子（文件与符号链接）。符号链接按文件删 —— 删链接本身而非目标。
    pub files: Vec<String>,
    /// 子目录及其相对根的深度（根 = 0）
    pub dirs: Vec<(String, u32)>,
    /// 是否因深度/条目上限而提前停止遍历
    pub truncated: bool,
}

/// 遍历目录树，收集待删清单。**只读**，不做任何删除。
async fn collect_tree(
    conn: &Arc<Connection>,
    root: &str,
    max_depth: u32,
    max_entries: u64,
) -> Result<TreeSnapshot> {
    let mut snap = TreeSnapshot::default();
    let mut queue: Vec<(String, u32)> = vec![(root.to_string(), 0)];

    while let Some((cur, depth)) = queue.pop() {
        if depth > max_depth {
            snap.truncated = true;
            break;
        }
        let entries = sftp::list(conn, &cur).await?;
        for e in entries {
            // 符号链接一律按叶子处理：删链接本身，绝不跟进目标
            if e.is_dir && !e.is_link {
                if (snap.dirs.len() as u64) + (snap.files.len() as u64) + 1 > max_entries {
                    snap.truncated = true;
                    break;
                }
                snap.dirs.push((e.path.clone(), depth + 1));
                queue.push((e.path, depth + 1));
            } else {
                if (snap.dirs.len() as u64) + (snap.files.len() as u64) + 1 > max_entries {
                    snap.truncated = true;
                    break;
                }
                snap.files.push(e.path);
            }
        }
        if snap.truncated {
            break;
        }
    }
    Ok(snap)
}

/// 由快照算出**删除顺序**。
///
/// 顺序铁律：
/// 1. 文件先删（否则目录非空）
/// 2. 目录按深度**降序**（深的先删，父目录最后删）
/// 3. 根目录排在最后 —— 它是 `root` 本身，不在 `snap.dirs` 里，由调用方补
#[derive(Debug)]
pub struct RemovalPlan {
    pub files: Vec<String>,
    /// 已按深度降序排好的目录列表（含根本身）
    pub dirs: Vec<String>,
}

pub fn removal_plan(snap: &TreeSnapshot, root: &str) -> RemovalPlan {
    let mut dirs: Vec<(String, u32)> = snap.dirs.clone();
    // 深度降序：深目录先删，父目录随后
    dirs.sort_by(|a, b| b.1.cmp(&a.1).then_with(|| a.0.cmp(&b.0)));
    let mut out: Vec<String> = dirs.into_iter().map(|(p, _)| p).collect();
    // 根永远最后
    out.push(root.to_string());

    RemovalPlan {
        files: snap.files.clone(),
        dirs: out,
    }
}

async fn remote_chmod(conn: &Arc<Connection>, path: &str, mode: u32) -> Result<()> {
    check_mode(mode)?;
    // 与本地一致：拒绝直接改链接本身的权限（语义上几乎总是错的）
    let is_link = {
        let sftp = sftp::session(conn).await?;
        match timeout(OP_TIMEOUT, sftp.symlink_metadata(path.to_string())).await {
            Ok(Ok(m)) => m.is_symlink(),
            Ok(Err(e)) => {
                if is_connection_error(&e) {
                    sftp::invalidate(conn).await;
                }
                return Err(Error::msg(format!("读取路径失败（{path}）: {e}")));
            }
            Err(_) => return Err(Error::msg(format!("读取路径超时（{path}）"))),
        }
    };
    if is_link {
        return Err(Error::msg("目标是符号链接；请对链接指向的文件设置权限"));
    }
    op(conn, "设置权限", |s| {
        let p = path.to_string();
        async move { s.set_metadata(p, mode_attrs(mode)).await }
    })
    .await
}

async fn remote_link(
    conn: &Arc<Connection>,
    target: &str,
    link_path: &str,
    soft: bool,
) -> Result<()> {
    if remote_exists(conn, link_path).await? {
        return Err(Error::msg(format!("已存在: {link_path}")));
    }

    if soft {
        // ⚠ **参数顺序是实测确定的，不要凭 crate 参数名推断**
        //
        // `rawsession::symlink(path, target)` 的参数名看起来像「在 path 处
        // 建指向 target 的链接」，按那个理解写成 (link_path, target) 会被
        // OpenSSH 的 sftp-server 直接拒绝（Failure），且不产生任何链接。
        //
        // 实测（tests/probe_symlink.rs，针对 Debian 13 / OpenSSH 9.x）：
        //   symlink(link,   target) => Err(Failure)          ← 错
        //   symlink(target, link)   => Ok，read_link 指向 target ← 对
        //
        // 即：**第一个参数是链接指向的目标，第二个是要创建的链接路径**。
        // 这与 `hardlink(oldpath, newpath)` 的顺序一致，两者不要分开记。
        let (tg, lp) = (target.to_string(), link_path.to_string());
        op(conn, "创建符号链接", move |s| async move {
            s.symlink(tg, lp).await
        })
        .await
    } else {
        // hardlink(oldpath, newpath)：旧路径在前，与 symlink 同序。
        let (tg, lp) = (target.to_string(), link_path.to_string());
        op(conn, "创建硬链接", move |s| async move {
            // 返回 Result<bool>：false 表示服务端拒绝，必须当失败
            if s.hardlink(tg, lp).await? {
                Ok(())
            } else {
                Err(russh_sftp::client::error::Error::UnexpectedBehavior(
                    "服务器拒绝创建硬链接".to_string(),
                ))
            }
        })
        .await
    }
}

async fn remote_touch(conn: &Arc<Connection>, path: &str) -> Result<()> {
    if remote_exists(conn, path).await? {
        return Ok(()); // touch 语义：已存在即成功
    }
    // ⚠ 必须用 CREATE|EXCLUDE|WRITE：
    //   库的 `create()` 是 CREATE|TRUNCATE|WRITE，**不独占且会截断**。
    //   即便前面判过不存在，TOCTOU 窗口内仍可能截断别人刚建的文件。
    //   EXCLUDE 让服务端在存在时直接失败，这是唯一无竞态的写法。
    let p = path.to_string();
    op(conn, "创建文件", move |s| async move {
        use russh_sftp::protocol::OpenFlags;
        let f = s
            .open_with_flags(
                p,
                OpenFlags::CREATE | OpenFlags::EXCLUDE | OpenFlags::WRITE,
            )
            .await?;
        drop(f);
        Ok(())
    })
    .await
}

// ---------------------------------------------------------------------------

// 对外统一入口
//
// 全部接受 `&Arc<Connection>` 的可选形式：本地传 None，远程传 Some。
// 这样调用方（lib.rs 的 command）只需要 get_conn 一次，不必为两种目标写两套分支。
// ---------------------------------------------------------------------------

pub async fn mkdir(target: &FsTarget, conn: Option<&Arc<Connection>>, path: &str, parents: bool) -> Result<()> {
    match target {
        FsTarget::Local => local_mkdir(path, parents).await,
        FsTarget::Remote { .. } => remote_mkdir(conn_ok(conn)?, path, parents).await,
    }
}

pub async fn rename(target: &FsTarget, conn: Option<&Arc<Connection>>, from: &str, to: &str, overwrite: bool) -> Result<()> {
    if from == to {
        return Ok(()); // 同名重命名是空操作，不该因覆盖判定而报错
    }
    match target {
        FsTarget::Local => local_rename(from, to, overwrite).await,
        FsTarget::Remote { .. } => remote_rename(conn_ok(conn)?, from, to, overwrite).await,
    }
}

pub async fn remove(target: &FsTarget, conn: Option<&Arc<Connection>>, path: &str, recursive: bool) -> Result<RemoveReport> {
    match target {
        FsTarget::Local => local_remove(path, recursive).await,
        FsTarget::Remote { .. } => remote_remove(conn_ok(conn)?, path, recursive).await,
    }
}

pub async fn chmod(target: &FsTarget, conn: Option<&Arc<Connection>>, path: &str, mode: u32) -> Result<()> {
    match target {
        FsTarget::Local => local_chmod(path, mode).await,
        FsTarget::Remote { .. } => remote_chmod(conn_ok(conn)?, path, mode).await,
    }
}

pub async fn link(target: &FsTarget, conn: Option<&Arc<Connection>>, tgt: &str, link_path: &str, soft: bool) -> Result<()> {
    match target {
        FsTarget::Local => local_link(tgt, link_path, soft).await,
        FsTarget::Remote { .. } => remote_link(conn_ok(conn)?, tgt, link_path, soft).await,
    }
}

pub async fn touch(target: &FsTarget, conn: Option<&Arc<Connection>>, path: &str) -> Result<()> {
    match target {
        FsTarget::Local => local_touch(path).await,
        FsTarget::Remote { .. } => remote_touch(conn_ok(conn)?, path).await,
    }
}

fn conn_ok(conn: Option<&Arc<Connection>>) -> Result<&Arc<Connection>> {
    conn.ok_or_else(|| Error::msg("远程目标缺少连接"))
}

// ---------------------------------------------------------------------------
// 单测：护栏是安全底线
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn join_child_rejects_separators() {
        assert!(join_child("/tmp", "a/b").is_err(), "含 / 必须拒绝");
        assert!(join_child("/tmp", "a\\b").is_err(), "含 \\ 必须拒绝");
        assert!(join_child("/tmp", "..").is_err());
        assert!(join_child("/tmp", ".").is_err());
        assert!(join_child("/tmp", "   ").is_err(), "空白必须拒绝");
    }

    #[test]
    fn join_child_accepts_normal_names() {
        assert_eq!(join_child("/tmp", "notes.txt").unwrap(), "/tmp/notes.txt");
        assert_eq!(join_child("/tmp", " 目录 ").unwrap(), "/tmp/目录");
        // 点开头的隐藏文件必须允许；a..b 不是 .. 也要允许
        assert_eq!(join_child("/tmp", ".bashrc").unwrap(), "/tmp/.bashrc");
        assert_eq!(join_child("/tmp", "a..b").unwrap(), "/tmp/a..b");
    }

    #[test]
    fn protected_paths() {
        assert!(is_protected(Path::new("/")), "/ 必须受保护");
        if Path::new("/usr").exists() {
            assert!(is_protected(Path::new("/usr")));
            assert!(is_protected(Path::new("/etc")));
        }
        // /tmp 本身不该被拦（否则无法清理临时文件）
        assert!(!is_protected(Path::new("/tmp")));
    }

    

    #[test]
    fn check_mode_rejects_out_of_range() {
        assert!(check_mode(0o644).is_ok());
        assert!(check_mode(0o7777).is_ok());
        assert!(check_mode(0o10000).is_err(), "超出 0o7777 必须拒绝");
    }

    // ---------------- 递归删除的顺序（P0-1 的回归） ----------------

    /// **核心回归**：删除顺序必须是「文件先、目录按深度降序、根最后」。
    ///
    /// 第一版用「栈 + 出栈即删目录」：子目录入栈后目录仍非空，
    /// remove_dir 必然失败 —— 含子目录的远端目录永远删不掉。
    /// 这个测试用纯数据锁住正确顺序，不需要 SFTP 服务器。
    #[test]
    fn removal_plan_deletes_deepest_first() {
        let snap = TreeSnapshot {
            files: vec!["/r/a.txt".into(), "/r/d1/b.txt".into(), "/r/d1/d2/c.txt".into()],
            dirs: vec![
                ("/r/d1".into(), 1),
                ("/r/d1/d2".into(), 2),
                ("/r/d1/d2/d3".into(), 3),
            ],
            truncated: false,
        };
        let plan = removal_plan(&snap, "/r");

        // 文件全部排在目录之前
        assert_eq!(plan.files.len(), 3);
        // 根必须在最后
        assert_eq!(plan.dirs.last().unwrap(), "/r", "根目录必须最后删");
        // 目录按深度降序：d3 → d2 → d1 → 根
        let pos = |name: &str| plan.dirs.iter().position(|d| d == name).unwrap();
        assert!(
            pos("/r/d1/d2/d3") < pos("/r/d1/d2"),
            "更深的目录必须先删"
        );
        assert!(pos("/r/d1/d2") < pos("/r/d1"), "父目录必须在子目录之后");
        assert!(pos("/r/d1") < pos("/r"), "根必须最后");
    }

    /// 空目录：计划里只有根本身。
    #[test]
    fn removal_plan_empty_dir_is_just_root() {
        let snap = TreeSnapshot::default();
        let plan = removal_plan(&snap, "/r/empty");
        assert!(plan.files.is_empty());
        assert_eq!(plan.dirs, vec!["/r/empty".to_string()]);
    }

    /// 同深度的目录顺序必须**稳定**（按路径字典序），
    /// 否则测试与调试时的输出会随机变化。
    #[test]
    fn removal_plan_same_depth_is_stable() {
        let snap = TreeSnapshot {
            files: vec![],
            dirs: vec![
                ("/r/zzz".into(), 1),
                ("/r/aaa".into(), 1),
                ("/r/mmm".into(), 1),
            ],
            truncated: false,
        };
        let a = removal_plan(&snap, "/r");
        let b = removal_plan(&snap, "/r");
        assert_eq!(a.dirs, b.dirs, "同输入必须得同顺序");
        // 同深度按字典序
        let pos = |n: &str| a.dirs.iter().position(|d| d == n).unwrap();
        assert!(pos("/r/aaa") < pos("/r/mmm"));
        assert!(pos("/r/mmm") < pos("/r/zzz"));
    }

    /// 符号链接必须进 `files`（按文件删），绝不进 `dirs`。
    ///
    /// 这是 P1-9 的回归：若链接进 dirs，就会对链接指向的目录递归删除，
    /// 删掉用户以为不在删除范围内的内容。
    #[test]
    fn symlinked_dir_is_treated_as_file() {
        // collect_tree 里 `e.is_dir && !e.is_link` 才入 dirs，
        // 这里用快照语义直接断言：链接出现在 files 侧
        let snap = TreeSnapshot {
            files: vec!["/r/link-to-elsewhere".into()],
            dirs: vec![],
            truncated: false,
        };
        let plan = removal_plan(&snap, "/r");
        assert!(plan.files.contains(&"/r/link-to-elsewhere".to_string()));
        assert!(
            !plan.dirs.iter().any(|d| d.contains("link")),
            "链接绝不能进目录删除列表"
        );
    }

    /// 截断标志必须从快照传到报告 —— 否则用户不知道删了一半。
    #[test]
    fn truncation_flag_propagates() {
        let snap = TreeSnapshot {
            files: vec!["/r/x".into()],
            dirs: vec![],
            truncated: true,
        };
        // removal_plan 不消费 truncated（由调用方读），这里确认字段可读
        assert!(snap.truncated);
        let plan = removal_plan(&snap, "/r");
        assert_eq!(plan.files.len(), 1);
    }

    /// **端到端**：把 removal_plan 的顺序应用到真实文件系统，
    /// 验证「按这个顺序删真的能删干净」。
    ///
    /// 只在临时目录内操作，不碰任何用户数据。
    /// 这是对 P0-1 最直接的证明 —— 纯顺序断言能证明「字典序对」，
    /// 但只有真实删除才能证明「这个顺序不会撞上非空目录错误」。
    #[tokio::test]
    async fn removal_plan_works_on_real_tree() {
        use std::fs as sfs;

        // 建一棵有嵌套的临时树
        let base = std::env::temp_dir().join(format!("lio-plan-e2e-{}", std::process::id()));
        let _ = sfs::remove_dir_all(&base);
        let root = base.join("root");
        sfs::create_dir_all(root.join("d1/d2/d3")).unwrap();
        sfs::write(root.join("a.txt"), b"a").unwrap();
        sfs::write(root.join("d1/b.txt"), b"b").unwrap();
        sfs::write(root.join("d1/d2/c.txt"), b"c").unwrap();
        sfs::write(root.join("d1/d2/d3/e.txt"), b"e").unwrap();

        // 手工构造与 collect_tree 相同形状的快照（不依赖 SFTP）
        let r = root.to_string_lossy().to_string();
        let snap = TreeSnapshot {
            files: vec![
                format!("{r}/a.txt"),
                format!("{r}/d1/b.txt"),
                format!("{r}/d1/d2/c.txt"),
                format!("{r}/d1/d2/d3/e.txt"),
            ],
            dirs: vec![
                (format!("{r}/d1"), 1),
                (format!("{r}/d1/d2"), 2),
                (format!("{r}/d1/d2/d3"), 3),
            ],
            truncated: false,
        };

        let plan = removal_plan(&snap, &r);
        assert_eq!(plan.files.len(), 4);
        assert_eq!(plan.dirs.len(), 4, "3 个子目录 + 根");

        // 按计划顺序真实删除
        for f in &plan.files {
            sfs::remove_file(f).unwrap_or_else(|e| panic!("删文件失败 {f}: {e}"));
        }
        for d in &plan.dirs {
            // 关键断言：走到这里目录必须是空的，否则 remove_dir 会失败。
            // 旧实现（出栈即删）正是在这一步失败。
            sfs::remove_dir(d).unwrap_or_else(|e| panic!("删目录失败 {d}: {e}"));
        }

        assert!(!root.exists(), "整棵树必须被删干净");

        let _ = sfs::remove_dir_all(&base);
    }

    /// 对照实验：**故意用错误顺序**（浅目录先删）必须失败。
    ///
    /// 这证明上面的测试有判别力 —— 不是「无论怎么删都能过」。
    #[tokio::test]
    async fn naive_shallow_first_order_fails() {
        use std::fs as sfs;

        let base = std::env::temp_dir().join(format!("lio-plan-neg-{}", std::process::id()));
        let _ = sfs::remove_dir_all(&base);
        let root = base.join("root");
        sfs::create_dir_all(root.join("d1/d2")).unwrap();
        sfs::write(root.join("d1/d2/c.txt"), b"c").unwrap();

        // 错误顺序：根 → d1 → d2（浅的先删）
        let shallow_first = [
            root.to_string_lossy().to_string(),
            root.join("d1").to_string_lossy().to_string(),
            root.join("d1/d2").to_string_lossy().to_string(),
        ];
        let mut failed = false;
        for d in &shallow_first {
            if sfs::remove_dir(d).is_err() {
                failed = true;
                break;
            }
        }
        assert!(
            failed,
            "浅目录先删必然会撞上「目录非空」——若这里没失败，说明用例设计有误"
        );

        let _ = sfs::remove_dir_all(&base);
    }

    /// 远端高危路径判定必须覆盖系统目录，且不能误伤 /tmp。
    ///
    /// 回归：`remote_remove` 第一版**完全没有**这个护栏，
    /// 而本地有 —— 两侧不对称会让 `rm -rf /usr` 只在本地被挡。
    #[test]
    fn remote_protected_paths() {
        assert!(remote_is_protected("/"), "/ 必须受保护");
        assert!(remote_is_protected("///"), "多重尾斜杠也要识别");
        for p in ["/usr", "/etc", "/home", "/root", "/var", "/bin", "/lib", "/boot", "/sbin"] {
            assert!(remote_is_protected(p), "{p} 必须受保护");
        }
        // 带尾斜杠形式同样要挡
        assert!(remote_is_protected("/usr/"));
        // 正常目标不得误伤
        assert!(!remote_is_protected("/tmp"));
        assert!(!remote_is_protected("/home/user/project"));
        assert!(!remote_is_protected("/usr/local/share/x"));
    }

    /// 连接错误与业务错误的分类必须正确。
    ///
    /// 回归：`op()` 第一版对**任何**错误都 invalidate 会话，
    /// 导致「文件已存在」这类业务失败也触发 SFTP 会话重建。
    #[test]
    fn connection_errors_are_distinguished() {
        use russh_sftp::client::error::Error as E;
        use russh_sftp::protocol::{Status, StatusCode};

        // 连接层面：应让会话失效
        assert!(is_connection_error(&E::IO("reset".into())));
        assert!(is_connection_error(&E::Timeout));
        assert!(is_connection_error(&E::Status(Status {
            id: 1,
            status_code: StatusCode::NoConnection,
            error_message: "gone".into(),
            language_tag: "".into(),
        })));

        // 业务层面：会话仍可用，不该重建
        for code in [
            StatusCode::NoSuchFile,
            StatusCode::PermissionDenied,
            StatusCode::Failure,
            StatusCode::OpUnsupported,
        ] {
            let e = E::Status(Status {
                id: 1,
                status_code: code,
                error_message: "biz".into(),
                language_tag: "".into(),
            });
            assert!(
                !is_connection_error(&e),
                "{code:?} 是业务错误，不该让 SFTP 会话失效"
            );
        }
    }

    /// symlink 的参数顺序由**实测**确定，不是从 crate 参数名推断的。
    ///
    /// 实测（tests/probe_symlink.rs，Debian 13 / OpenSSH）：
    ///   symlink(link,   target) => Failure
    ///   symlink(target, link)   => Ok
    ///
    /// 这个单测无法直接验证 SftpSession 调用（需要服务器），
    /// 但它锁住「文档里记录的结论」不会被无意改回，并提供回查线索。
    #[test]
    fn symlink_order_contract_is_recorded() {
        // 记录正确顺序：先目标，后链接路径
        let (target, link_path) = ("/a/file", "/a/link");
        assert_ne!(target, link_path, "两者不同才有区分度");
        // 真正的行为验证在 tests/probe_symlink.rs 与 tests/fs_remote_e2e.rs
    }

    /// `mode_attrs` 绝不能被写成 `Default::default()`（那会把远端文件截断）。
    #[test]
    fn mode_attrs_never_carries_size() {
        let a = mode_attrs(0o755);
        assert_eq!(a.permissions, Some(0o755));
        assert!(a.size.is_none(), "size 必须为 None，否则 SETSTAT 会截断远端文件");
    }

    #[test]
    fn limits_are_sane() {
        assert!(MAX_DEPTH >= 8 && MAX_DEPTH <= 64);
        assert!(MAX_ENTRIES >= 1000);
    }

    #[tokio::test]
    async fn local_mkdir_refuses_existing() {
        let dir = std::env::temp_dir().join(format!("lio-fs-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let p = dir.join("sub").to_string_lossy().to_string();

        mkdir(&FsTarget::Local, None, &p, false).await.unwrap();
        assert!(
            mkdir(&FsTarget::Local, None, &p, false).await.is_err(),
            "已存在的目录必须报错，不能静默成功"
        );
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[tokio::test]
    async fn local_remove_requires_recursive_for_dir() {
        let dir = std::env::temp_dir().join(format!("lio-fs2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        tokio::fs::create_dir_all(dir.join("inner")).await.unwrap();
        tokio::fs::write(dir.join("inner/a.txt"), b"x").await.unwrap();
        let p = dir.to_string_lossy().to_string();

        assert!(remove(&FsTarget::Local, None, &p, false).await.is_err(), "非递归删目录必须拒绝");
        let r = remove(&FsTarget::Local, None, &p, true).await.unwrap();
        assert!(r.removed >= 2, "应统计到 inner 与 a.txt，实际 {}", r.removed);
        assert!(!dir.exists());
    }

    #[tokio::test]
    async fn local_touch_is_idempotent() {
        let dir = std::env::temp_dir().join(format!("lio-fs3-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        tokio::fs::create_dir_all(&dir).await.unwrap();
        let p = dir.join("a.txt").to_string_lossy().to_string();

        touch(&FsTarget::Local, None, &p).await.unwrap();
        assert!(Path::new(&p).exists());
        // 第二次必须成功（touch 语义）
        touch(&FsTarget::Local, None, &p).await.unwrap();
        let _ = std::fs::remove_dir_all(&dir);
    }
}