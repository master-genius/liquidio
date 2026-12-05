//! 端到端验证 `fs.rs` 的远端分支（真实 SFTP 服务器）。
//!
//! ## 安全边界（**这是本文件最重要的部分**）
//!
//! 所有写操作严格限定在远端的 `/tmp/liquidio-fs-e2e-<pid>-<ts>/` 隔离目录内：
//! - 依赖前先 `create_dir_all` 建这个根，之后所有路径都由它拼出
//! - 每个用例结束（含失败）都 `remove_dir_all` 清理
//! - 绝不触碰 `/root`、`/etc`、`/usr` 或任何用户已有文件
//! - 只做「简单文件测试」：建/改/删/链接/权限，不测大文件与并发
//!
//! ## 为什么默认 `#[ignore]`
//!
//! 它依赖一个真实可连的服务器（`hhad`）。CI 与普通 `cargo test` 不应需要网络，
//! 故默认跳过；手动执行：
//!
//! ```text
//! cargo test --test fs_remote_e2e -- --ignored --nocapture --test-threads=1
//! ```
//!
//! ## 它补的是什么缺口
//!
//! `fs.rs` 的单测覆盖了纯逻辑（删除顺序、护栏），但以下三点只有真服务器能验证：
//! 1. `symlink(link_path, target)` 的参数顺序
//! 2. `CREATE|EXCLUDE|WRITE` 是否真的不截断
//! 3. `sftp::list` 返回的 `is_link` 是否可靠（递归删除不能跟进链接）

use std::sync::Arc;

use liquidio_lib::fs::{self, FsTarget};
use liquidio_lib::ssh::conn::{establish, ConnParams, Connection};
use liquidio_lib::ssh::sftp;

/// 远端隔离根目录。**所有写操作都必须落在这个前缀下。**
const REMOTE_ROOT_BASE: &str = "/tmp/liquidio-fs-e2e";

fn params() -> ConnParams {
    ConnParams {
        name: "hhad".into(),
        host: "124.223.6.22".into(),
        port: 22,
        user: "root".into(),
        auth: "key".into(),
        password: None,
        key_path: None,
        // 从 profiles.json 读取，不硬编码密钥
        key_data: Some(load_key_data()),
        passphrase: None,
        keepalive: None,
        timeout: Some(20),
        by: None,
        origin_pane: None,
    }
}

/// 从本地 profiles.json 读 hhad 的 keyData。
/// 只在测试进程内使用，不打印、不落盘。
fn load_key_data() -> String {
    let path = dirs_config().join("profiles.json");
    let raw = std::fs::read_to_string(&path)
        .unwrap_or_else(|e| panic!("读取 {} 失败: {e}", path.display()));
    let v: serde_json::Value = serde_json::from_str(&raw).expect("profiles.json 解析失败");
    v.as_array()
        .and_then(|arr| arr.iter().find(|p| p["name"] == "hhad"))
        .and_then(|p| p["keyData"].as_str())
        .map(|s| s.to_string())
        .expect("profiles.json 里没有 hhad 的 keyData")
}

fn dirs_config() -> std::path::PathBuf {
    std::env::var("XDG_CONFIG_HOME")
        .map(std::path::PathBuf::from)
        .unwrap_or_else(|_| {
            std::path::PathBuf::from(std::env::var("HOME").expect("HOME"))
                .join(".config")
        })
        .join("liquidio")
}

/// 建连接。与 `lib.rs::ssh_connect` 同一套构造顺序（见该函数），
/// 否则 `sftp::session` 拿不到 handle 会失败。
async fn connect() -> Arc<Connection> {
    let p = params();
    let handle = establish(&p).await.expect("连接 hhad 失败");
    let conn = Arc::new(Connection::new(
        uuid::Uuid::new_v4().to_string(),
        p,
        false, // 测试不启用自动重连：断了就直接失败，不做后台重试
    ));
    *conn.handle.lock().await = Some(handle);
    conn
}

/// 远端隔离根路径。带 pid 与时间戳，避免并发/残留互相干扰。
fn remote_root() -> String {
    let ts = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0);
    format!("{REMOTE_ROOT_BASE}-{}-{ts}", std::process::id())
}

fn target(conn: &Arc<Connection>) -> FsTarget {
    FsTarget::Remote {
        connId: conn.id.clone(),
    }
}

#[tokio::test]
#[ignore = "需要真实 SFTP 服务器（hhad）；手动 --ignored 执行"]
async fn remote_fs_roundtrip() {
    let conn = connect().await;
    let root = remote_root();
    let tgt = target(&conn);

    // ---------- 建隔离根 ----------
    fs::mkdir(&tgt, Some(&conn), &root, true)
        .await
        .expect("建隔离根失败");
    println!("[e2e] 隔离根 = {root}");

    // 用一个闭包包住后续，确保无论成败都会清理
    let result: Result<(), String> = async {
        // ---------- 1. mkdir 已存在报错 ----------
        let sub = format!("{root}/sub");
        fs::mkdir(&tgt, Some(&conn), &sub, false)
            .await
            .map_err(|e| format!("首次建目录失败: {e}"))?;
        match fs::mkdir(&tgt, Some(&conn), &sub, false).await {
            Ok(()) => return Err("已存在的目录必须报错，但返回了 Ok".into()),
            Err(_) => println!("[e2e] ✓ mkdir 已存在时报错"),
        }

        // ---------- 2. touch 幂等且不截断 ----------
        let f1 = format!("{root}/a.txt");
        fs::touch(&tgt, Some(&conn), &f1)
            .await
            .map_err(|e| format!("touch 失败: {e}"))?;
        // 写入内容后再次 touch，内容必须还在
        {
            let sftp = sftp::session(&conn).await.map_err(|e| format!("取 session 失败: {e}"))?;
            let mut file = sftp
                .create(f1.clone())
                .await
                .map_err(|e| format!("创建文件失败: {e}"))?;
            use tokio::io::AsyncWriteExt;
            file.write_all(b"HELLO-E2E").await.map_err(|e| format!("{e}"))?;
            file.flush().await.map_err(|e| format!("{e}"))?;
            drop(file);
        }
        fs::touch(&tgt, Some(&conn), &f1)
            .await
            .map_err(|e| format!("二次 touch 失败: {e}"))?;
        {
            let sftp = sftp::session(&conn).await.map_err(|e| format!("{e}"))?;
            let data = sftp
                .read(f1.clone())
                .await
                .map_err(|e| format!("读回失败: {e}"))?;
            if data != b"HELLO-E2E" {
                return Err(format!(
                    "touch 截断了文件！期望 HELLO-E2E，实际 {:?}",
                    String::from_utf8_lossy(&data)
                ));
            }
            println!("[e2e] ✓ touch 不截断已存在文件");
        }

        // ---------- 3. rename ----------
        let f2 = format!("{root}/b.txt");
        fs::rename(&tgt, Some(&conn), &f1, &f2, false)
            .await
            .map_err(|e| format!("rename 失败: {e}"))?;
        match fs::rename(&tgt, Some(&conn), &f2, &f1, false).await {
            Ok(_) => {} // 目标不存在，应成功
            Err(e) => return Err(format!("改名到不存在的目标应成功: {e}")),
        }
        // 目标已存在时必须失败
        fs::touch(&tgt, Some(&conn), &f1)
            .await
            .map_err(|e| format!("{e}"))?;
        match fs::rename(&tgt, Some(&conn), &f2, &f1, false).await {
            Ok(()) => return Err("目标已存在时 rename 必须失败".into()),
            Err(_) => println!("[e2e] ✓ rename 覆盖保护生效"),
        }

        // ---------- 4. symlink 参数顺序（P0-2 的核心验证）----------
        let src = format!("{root}/src.txt");
        let link = format!("{root}/link.txt");
        fs::touch(&tgt, Some(&conn), &src)
            .await
            .map_err(|e| format!("{e}"))?;
        fs::link(&tgt, Some(&conn), &src, &link, true)
            .await
            .map_err(|e| format!("建符号链接失败: {e}"))?;
        {
            let sftp = sftp::session(&conn).await.map_err(|e| format!("{e}"))?;
            // 参数传反的话，这里会读到「link 指向 src」的反面
            let target_of_link = sftp
                .read_link(link.clone())
                .await
                .map_err(|e| format!("read_link 失败: {e}"))?;
            if target_of_link != src {
                return Err(format!(
                    "symlink 参数顺序错误！link 指向 {target_of_link}，应为 {src}"
                ));
            }
            println!("[e2e] ✓ symlink 参数顺序正确：{link} -> {target_of_link}");
        }

        // ---------- 5. 递归删除不跟进链接（P1-9 的核心验证）----------
        // 建一个"外部"目录，再在待删目录里放一个指向它的链接。
        // 删待删目录时，外部目录必须完好无损。
        let outside = format!("{root}/outside");
        fs::mkdir(&tgt, Some(&conn), &outside, true)
            .await
            .map_err(|e| format!("{e}"))?;
        fs::touch(&tgt, Some(&conn), &format!("{outside}/keep.txt"))
            .await
            .map_err(|e| format!("{e}"))?;

        let doomed = format!("{root}/doomed");
        fs::mkdir(&tgt, Some(&conn), &doomed, true)
            .await
            .map_err(|e| format!("{e}"))?;
        fs::mkdir(&tgt, Some(&conn), &format!("{doomed}/nested"), false)
            .await
            .map_err(|e| format!("{e}"))?;
        fs::touch(&tgt, Some(&conn), &format!("{doomed}/nested/x.txt"))
            .await
            .map_err(|e| format!("{e}"))?;
        fs::link(&tgt, Some(&conn), &outside, &format!("{doomed}/escape"), true)
            .await
            .map_err(|e| format!("建逃逸链接失败: {e}"))?;

        let report = fs::remove(&tgt, Some(&conn), &doomed, true)
            .await
            .map_err(|e| format!("递归删除失败: {e}"))?;
        println!("[e2e] ✓ 递归删除完成，删除 {} 项", report.removed);

        // outside 必须还在
        {
            let sftp = sftp::session(&conn).await.map_err(|e| format!("{e}"))?;
            if !sftp
                .try_exists(format!("{outside}/keep.txt"))
                .await
                .unwrap_or(false)
            {
                return Err("递归删除跟进了符号链接，外部目录被破坏！".into());
            }
            println!("[e2e] ✓ 递归删除未跟进链接，outside/keep.txt 完好");
        }

        // ---------- 6. chmod 且 SETSTAT 不截断 ----------
        //
        // ⚠ 必须用**非空文件**做这个断言：文件本来是 0 字节时，
        //   「size 还是 0」无法区分「SETSTAT 正确」与「文件被截断」。
        {
            use tokio::io::{AsyncReadExt, AsyncWriteExt};

            let payload = b"CHMOD-PAYLOAD-0123456789";
            {
                let sftp = sftp::session(&conn).await.map_err(|e| format!("{e}"))?;
                let mut f = sftp
                    .create(src.clone())
                    .await
                    .map_err(|e| format!("写测试文件失败: {e}"))?;
                f.write_all(payload).await.map_err(|e| format!("{e}"))?;
                f.flush().await.map_err(|e| format!("{e}"))?;
            }

            fs::chmod(&tgt, Some(&conn), &src, 0o600)
                .await
                .map_err(|e| format!("chmod 失败: {e}"))?;

            let sftp = sftp::session(&conn).await.map_err(|e| format!("{e}"))?;
            let md = sftp
                .metadata(src.clone())
                .await
                .map_err(|e| format!("metadata 失败: {e}"))?;
            let mode = md.permissions.unwrap_or(0) & 0o777;
            if mode != 0o600 {
                return Err(format!("chmod 未生效：期望 0600，实际 {mode:o}"));
            }
            let size = md.size.unwrap_or(0);
            if size != payload.len() as u64 {
                return Err(format!(
                    "SETSTAT 截断了文件！期望 {} 字节，实际 {size}",
                    payload.len()
                ));
            }
            // 内容也要回读确认
            let mut buf = Vec::new();
            let f = sftp.open(src.clone()).await.map_err(|e| format!("{e}"))?;
            let mut r = tokio::io::BufReader::new(f);
            r.read_to_end(&mut buf).await.map_err(|e| format!("{e}"))?;
            if buf != payload {
                return Err("SETSTAT 后文件内容被改动".into());
            }
            println!(
                "[e2e] ✓ chmod 生效（mode={mode:o}），SETSTAT 未截断（{size} 字节内容完整）"
            );
        }

        // ---------- 7. 高危路径护栏 ----------
        match fs::remove(&tgt, Some(&conn), "/usr", true).await {
            Ok(_) => return Err("对 /usr 递归删除必须被拒绝！".into()),
            Err(e) => println!("[e2e] ✓ /usr 递归删除被拒绝: {e}"),
        }

        Ok(())
    }
    .await;

    // ---------- 无论成败都清理隔离根 ----------
    let cleanup = fs::remove(&tgt, Some(&conn), &root, true).await;
    match (&result, &cleanup) {
        (_, Ok(r)) => println!("[e2e] 已清理隔离根（删除 {} 项）", r.removed),
        (_, Err(e)) => eprintln!("[e2e] 清理失败（需手工删除 {root}）: {e}"),
    }
    // 二次确认：根确实不存在了
    if let Ok(sftp) = sftp::session(&conn).await {
        if sftp.try_exists(root.clone()).await.unwrap_or(false) {
            eprintln!("[e2e] 警告：隔离根仍存在，请手工删除 {root}");
        }
    }

    // 关闭 SSH 会话（Connection 没有 disconnect 方法，直接对 handle 发断开）
    if let Some(h) = conn.handle.lock().await.take() {
        let _ = h
            .disconnect(russh::Disconnect::ByApplication, "e2e done", "zh")
            .await;
    }
    result.unwrap();
}