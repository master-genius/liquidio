//! LiquidIO Tauri 后端：应用状态、command 注册、窗口毛玻璃效果。

pub mod diag;
pub mod error;
pub mod fs;
pub mod minibrowser;
pub mod mbdata;
pub mod notes;
pub mod photos;
pub mod settings;
pub mod ssh;
mod cache;
mod local;
// 页面缩略图截图（OffscreenWindow + WebKitGTK）：依赖 Linux 专属 crate（gtk/webkit2gtk/glib），
// 非 Linux 目标上这些 crate 不存在 —— 必须整体 cfg 门控，否则 Windows / macOS 构建失败。
#[cfg(target_os = "linux")]
mod mbthumb;
// Channel 消息投递修复（Linux/WebKitGTK：固定脚本 + 参数化数据，避免唯一 eval 源驻留）。
// 模块本身跨平台可编译：非 Linux 上 intercept 直接返回 false（走 tauri 默认投递）。
mod chan;
mod slot;
mod sshcfg;
mod sysstat;

use std::collections::HashMap;
use std::sync::atomic::Ordering;
use std::sync::Arc;

use base64::Engine;
use tauri::Manager;
use tokio::sync::{mpsc, Mutex};

use error::{Error, Result};
use settings::{Profile, SessionTab, Settings, WallpaperSource};
use ssh::conn::{ConnInfo, ConnParams, Connection};
use ssh::lease::{self, Lease};
use ssh::pane::{PaneCmd, PaneCtl};

/// 全局状态：连接注册表 + pane 注册表 + 设置 + 连接项 + 传输控制表
pub struct AppState {
    conns: Mutex<HashMap<String, Arc<Connection>>>,
    panes: Mutex<HashMap<String, PaneCtl>>,
    settings: Mutex<Settings>,
    /// settings.json 上次加载时的 mtime；settings_get 对比它判断是否被其他实例改过
    settings_mtime: Mutex<Option<std::time::SystemTime>>,
    /// 连接项存于独立文件 profiles.json，与 settings 分离
    profiles: Mutex<Vec<Profile>>,
    /// 进行中的传输：transfer_id → 控制句柄（暂停/继续/取消），传输结束即移除
    transfers: Mutex<HashMap<String, Arc<ssh::sftp::TransferCtl>>>,
    /// 多实例 slot：持有对应 slots/<N>.lock 的 flock 到进程退出。
    /// None = 未分配（session_acquire 前）；Some((slot, file)) = 已分配。
    /// file drop 即释放锁，进程退出/崩溃内核自动回收。
    slot: Mutex<Option<(usize, std::fs::File)>>,
    /// 系统占用采样器（顶栏 CPU/内存）。
    /// ⚠ 必须长期持有：CPU 占用是两次采样之差，每次新建实例永远拿不到有效值。
    /// 初始化失败时内部为 None，采样返回 ok=false，前端隐藏显示 —— 不影响任何功能。
    /// ⚠ 用 Arc 包一层：`sys_stats` 要把采样搬进 spawn_blocking 的闭包，
    /// 需要一份可移动的句柄（State 的引用不能跨线程移入 'static 闭包）。
    /// 采样是**阻塞**的，绝不能直接在 async worker 线程上跑。
    sysstat: sysstat::SharedSampler,
}

type State<'a> = tauri::State<'a, AppState>;

impl AppState {
    /// 按 conn_id 取已建立的连接句柄
    pub async fn get_conn(&self, conn_id: &str) -> Result<Arc<Connection>> {
        self.conns
            .lock()
            .await
            .get(conn_id)
            .cloned()
            .ok_or_else(|| Error::msg("连接不存在或已关闭"))
    }
}

async fn get_conn(state: &AppState, conn_id: &str) -> Result<Arc<Connection>> {
    state.get_conn(conn_id).await
}

// ---------- 设置 ----------

#[tauri::command]
async fn settings_get(state: State<'_>) -> Result<Settings> {
    // 多实例共享同一份 settings.json：对比文件 mtime，若被其他实例改过则重新加载
    let stale = {
        let mtime = state.settings_mtime.lock().await;
        match settings::settings_path().ok().and_then(|p| std::fs::metadata(&p).ok().and_then(|m| m.modified().ok())) {
            Some(current) => mtime.map_or(true, |last| current != last),
            None => false,
        }
    };
    if stale {
        let s = settings::load();
        let m = settings::settings_path().ok().and_then(|p| std::fs::metadata(&p).ok().and_then(|m| m.modified().ok()));
        *state.settings.lock().await = s.clone();
        *state.settings_mtime.lock().await = m;
        return Ok(s);
    }
    Ok(state.settings.lock().await.clone())
}

#[tauri::command]
async fn settings_set(state: State<'_>, mut settings: Settings) -> Result<()> {
    // 连接项已独立到 profiles.json，settings 不再包含它们，无需特殊保护
    // 覆盖层参数落盘前归一：材质是枚举，非法值在反序列化阶段已收敛；
    // 这里只剩半径需要钳制（不是枚举，无法在类型层表达区间）。
    settings.overlay_blur = settings::clamp_overlay_blur(settings.overlay_blur);
    let auto = settings.auto_reconnect;
    // 跨进程文件锁保护写入，防多进程同时改设置互相覆盖
    let s = settings.clone();
    settings::update_locked::<Settings, _>(&settings::settings_path()?, |v| {
        *v = s;
        Ok(())
    })?;
    *state.settings.lock().await = settings;
    // 记录本次写入后的 mtime，避免下次 settings_get 误判为被其他实例改过
    *state.settings_mtime.lock().await =
        settings::settings_path().ok().and_then(|p| std::fs::metadata(&p).ok().and_then(|m| m.modified().ok()));
    // 自动重连开关改动后同步到所有存活连接（否则仅对新建连接生效）
    for conn in state.conns.lock().await.values() {
        conn.auto_reconnect.store(auto, Ordering::SeqCst);
    }
    Ok(())
}

// ---------- 连接配置（独立文件 profiles.json）----------

/// 手动保存的 profile + ~/.ssh/config 导入的 profile 合并列表
#[tauri::command]
async fn profiles_list(state: State<'_>) -> Result<Vec<Profile>> {
    let mut list = state.profiles.lock().await.clone();
    list.extend(sshcfg::import());
    Ok(list)
}

/// liossh 把这三个裸词当子命令，它们占用「首个位置参数」的名空间——同名连接项会被静默抢占，
/// 用户只会看到"连不上"而不知原因，故在写盘前拒绝。
/// 刻意保留裸词写法（不改 liossh 解析），也不做大小写折叠：liossh 的子命令匹配本就是大小写敏感的，
/// `Listconn` 不会被抢占，拒绝它属于误伤。
const RESERVED_PROFILE_NAMES: &[&str] = &["listconn", "killconn", "dump", "list"];

/// 另拒一切以 `-` 开头的名字：liossh 的解析是「选项优先」，`-p`/`--port` 这类名字作位置参数
/// 必然被当选项吃掉（开发者点的正是 -c/-p/-u/-w/-i；长选项同理，逐个列举必漏）。
/// 显式 `-n '-p'` 仍能取到值，但没必要留一个「裸名永远用不了」的连接项。
fn reserved_profile_name(name: &str) -> bool {
    name.starts_with('-') || RESERVED_PROFILE_NAMES.contains(&name)
}

#[cfg(test)]
mod profile_name_tests {
    use super::reserved_profile_name;

    /// 保留字校验锁：四个裸词子命令名不得能存成连接项。
    #[test]
    fn liossh_subcommand_names_are_reserved() {
        assert!(reserved_profile_name("listconn"), "listconn 必须被拒");
        assert!(reserved_profile_name("killconn"), "killconn 必须被拒");
        assert!(reserved_profile_name("dump"), "dump 必须被拒");
        assert!(reserved_profile_name("list"), "list 必须被拒");
    }

    /// 选项名一律被拒（开发者点的 -c/-p/-u/-w/-i 只是其中一部分，长选项同理）。
    #[test]
    fn option_like_names_are_reserved() {
        for bad in ["-c", "-p", "-u", "-w", "-i", "-n", "--port", "--new"] {
            assert!(reserved_profile_name(bad), "{bad:?} 会被选项解析吞掉，必须拒");
        }
    }

    /// 反向锁（防误伤扩权）：只有真会抢占位置参数的裸词才拒。
    /// `Listconn`/`Lists` 大小写不同、liossh 的子命令匹配本就大小写敏感 → 不会被抢占，不该拒绝；
    /// `kill` 不是子命令（子命令是 `killconn`），同样不该拒绝。
    #[test]
    fn legitimate_names_are_not_blocked() {
        for ok in [
            "Listconn", "listconnx", "xlistconn", "Dump", "dumpx", "xdump", "Lists", "listx", "kill",
            "web", "",
        ] {
            assert!(!reserved_profile_name(ok), "{ok:?} 不该被误判为保留字");
        }
    }
}

#[tauri::command]
async fn profile_save(state: State<'_>, profile: Profile) -> Result<()> {
    if reserved_profile_name(&profile.name) {
        return Err(Error::msg(format!(
            "连接项名称「{}」与 liossh 子命令冲突，请换一个名字",
            profile.name
        )));
    }
    // 跨进程文件锁保护的读-改-写：从磁盘读最新值再改再写，防多进程并发增删互覆盖
    let updated = settings::update_locked_return::<Vec<Profile>, _>(
        &settings::profiles_path()?,
        |profiles| {
            profiles.retain(|p| p.id != profile.id);
            profiles.push(profile);
            Ok(())
        },
    )?;
    *state.profiles.lock().await = updated;
    Ok(())
}

#[tauri::command]
async fn profile_delete(state: State<'_>, id: String) -> Result<()> {
    let updated = settings::update_locked_return::<Vec<Profile>, _>(
        &settings::profiles_path()?,
        |profiles| {
            profiles.retain(|p| p.id != id);
            Ok(())
        },
    )?;
    *state.profiles.lock().await = updated;
    Ok(())
}

// ---------- 会话（按 slot 分片：session-<slot>.json）----------

#[tauri::command]
async fn session_acquire(state: State<'_>) -> Result<usize> {
    let mut guard = state.slot.lock().await;
    if let Some((slot, _)) = *guard {
        // 已分配：返回现有 slot，防前端 bug 重复调用导致旧锁 fd 被覆盖释放
        return Ok(slot);
    }
    let (slot, file) = slot::acquire_slot()?;
    *guard = Some((slot, file));
    Ok(slot)
}

#[tauri::command]
async fn session_release(state: State<'_>) -> Result<()> {
    // 显式释放（进程退出时内核也会自动释放 flock，此处供前端关闭流程调用）
    *state.slot.lock().await = None;
    Ok(())
}

#[tauri::command]
async fn session_get(state: State<'_>) -> Result<settings::SessionSnapshot> {
    let guard = state.slot.lock().await;
    let slot = guard
        .as_ref()
        .ok_or_else(|| Error::msg("slot 未分配"))?
        .0;
    // ⚠ 必须归一为 Current 再返回：SessionSnapshot 是 untagged 枚举，
    //   Legacy 变体序列化出去是**裸数组**，前端 snapshot.tabs 取不到 ⇒
    //   会话被当成空、只开一个新本地终端（旧配置升级即丢会话）。
    //   读兼容两代、写只出一代，形状收敛在这一个出口。
    let snap = settings::load_session(slot);
    Ok(settings::SessionSnapshot::Current {
        tabs: snap.tabs().to_vec(),
        active: snap.active(),
    })
}

#[tauri::command]
async fn session_set(tabs: Vec<SessionTab>, active: Option<usize>, state: State<'_>) -> Result<()> {
    let guard = state.slot.lock().await;
    let slot = guard
        .as_ref()
        .ok_or_else(|| Error::msg("slot 未分配"))?
        .0;
    settings::save_session(slot, &tabs, active)
}

// ---------- 侧面板配置（按 slot 分片：sidepanel-<slot>.json）----------

#[tauri::command]
async fn sidepanel_get(state: State<'_>) -> Result<settings::SidePanelConfig> {
    let guard = state.slot.lock().await;
    let slot = guard
        .as_ref()
        .ok_or_else(|| Error::msg("slot 未分配"))?
        .0;
    Ok(settings::load_side_panel(slot))
}

#[tauri::command]
async fn sidepanel_patch(patch: settings::SidePanelPatch, state: State<'_>) -> Result<settings::SidePanelConfig> {
    let guard = state.slot.lock().await;
    let slot = guard
        .as_ref()
        .ok_or_else(|| Error::msg("slot 未分配"))?
        .0;
    settings::patch_side_panel(slot, &patch)
}

// ---------- 连接生命周期 ----------

#[tauri::command]
async fn ssh_connect(state: State<'_>, params: ConnParams) -> Result<String> {
    // 发起方标记在此复核：by 会被 liossh listconn 原样输出到宿主终端与 AI 上下文，
    // 前端/脚本传入不可直接信任（CLI 已校验，但 Webview 是另一条入口）。None 不动。
    let params = match params.by.as_deref() {
        Some(tag) => ConnParams {
            by: Some(ssh::conn::valid_tag(tag).map_err(Error::msg)?),
            ..params
        },
        None => params,
    };
    let handle = ssh::conn::establish(&params).await?;
    let conn_id = uuid::Uuid::new_v4().to_string();
    let auto = state.settings.lock().await.auto_reconnect;
    let conn = Arc::new(Connection::new(conn_id.clone(), params, auto));
    *conn.handle.lock().await = Some(handle);
    state.conns.lock().await.insert(conn_id.clone(), conn);
    Ok(conn_id)
}

/// 按**权威表**统计某连接当前的阻碍量。
///
/// 阻碍量是状态机判断「能否拆除」的唯一依据（`Obstacles`）。由本函数从
/// `AppState.transfers` / `AppState.panes` 现算，而不是让 `Connection` 自己维护计数 ——
/// 避免「两处计数不同步」这类经典缺陷（旧实现在前端 `connInUse` 与后端 pane 表之间
/// 各判一次，正是混乱来源）。
///
/// `panes` 取 `state.panes`（后端权威），**不取**前端 `connInUse`：前端 gc 只负责
/// 发 `AbandonRequested`，由后端按真实引用决定拆不拆。
async fn obstacles_of(state: &AppState, conn_id: &str) -> ssh::conn::Obstacles {
    let transfers = {
        let tr = state.transfers.lock().await;
        tr.values().filter(|t| t.conn_id() == conn_id).count()
    };
    let panes = {
        let p = state.panes.lock().await;
        p.values().filter(|c| c.conn_id == conn_id).count()
    };
    ssh::conn::Obstacles { transfers, panes }
}

/// 执行状态机给出的拆除动作：出表、断 handle、清 pane。
///
/// 幂等：连接已不在表内时什么也不做（重复结算安全）。
/// 调用方不得持有 conns / transfers / panes 任一锁。
async fn teardown_conn(state: &AppState, conn_id: &str) {
    let conn = {
        let mut conns = state.conns.lock().await;
        conns.remove(conn_id)
    };
    if let Some(conn) = conn {
        conn.auto_reconnect.store(false, Ordering::SeqCst);
        if let Some(handle) = conn.handle.lock().await.take() {
            let _ = handle
                .disconnect(russh::Disconnect::ByApplication, "bye", "zh")
                .await;
        }
    }
    // 清掉该连接下所有 pane（此时已无引用，留着只会变僵尸）
    state
        .panes
        .lock()
        .await
        .retain(|_, ctl| ctl.conn_id != conn_id);
}

/// 结算一条连接：按最新阻碍量推进状态机，返回是否已拆除。
///
/// 这是**唯一的拆除入口**。所有「可能改变阻碍量」的路径（传输注册/摘除、pane 打开/关闭）
/// 结束时都调它，因此不存在「某条路径忘了拆」或「在错误的时机拆」的问题 ——
/// 拆不拆由状态机按计数决定，不由调用点决定。
///
/// 关键特性：批量传输两项之间的空档（本条已摘除、下条未注册）里，阻碍量仍 >0
/// （因为 front-end 是逐项串行、整批尚未结束），因此不会误拆。
async fn settle_conn(state: &AppState, conn_id: &str) -> bool {
    use ssh::conn::{ConnState, Effect};

    let conn = {
        let conns = state.conns.lock().await;
        conns.get(conn_id).cloned()
    };
    let Some(conn) = conn else {
        return true; // 已不在表内 = 已拆除，幂等
    };
    // 先看状态：只有 Draining 才可能因阻碍归零而拆除。
    // Alive/Reconnecting 收到 ObstaclesChanged 是 no-op（转移表如此定义），提前返回
    // 省掉一次加锁。
    let cur = conn.state().await;
    if !matches!(cur, ConnState::Draining) {
        return false;
    }
    let obstacles = obstacles_of(state, conn_id).await;
    let effects = conn.notify_obstacles(obstacles).await;
    if effects.iter().any(|e| matches!(e, Effect::Teardown)) {
        teardown_conn(state, conn_id).await;
        return true;
    }
    false
}

/// 兜底清扫：把卡在 `Draining` 且已无任何阻碍的连接拆掉。
///
/// 正常路径下「阻碍归零」会由 `settle_conn` 的调用点（传输摘除、pane 关闭、pane 打开）
/// 驱动。但存在一类边角：进入 `Draining` 时阻碍已为 0（例如前端 gc 早于后端 pane 表
/// 清理，或时序上刚好错过事件），而后端再没有任何事件会触发结算 —— 这条连接就会永远
/// 停在 `Draining`：不出表现在也不拆除，`conns_list` 一直列着它。
///
/// 由 setup 里的低频定时器周期（30s）调用，保证**没有任何状态会永久滞留**。
/// 成本：一次遍历 conns + 每条连接查两张表，连接数是个位数，可忽略。
async fn sweep_draining(state: &AppState) -> usize {
    // 先在锁内只取 Arc 列表，随即放锁：conns 锁与 Connection::state 锁是两把锁，
    // 持着 conns 去 await state 会把两条锁的持有期绑在一起。
    let conns: Vec<Arc<Connection>> = {
        let m = state.conns.lock().await;
        m.values().cloned().collect()
    };
    let mut swept = 0;
    for conn in conns {
        if matches!(conn.state().await, ssh::conn::ConnState::Draining)
            && settle_conn(state, &conn.id).await
        {
            swept += 1;
        }
    }
    swept
}

/// 无 pane 连接的断线巡检判定（**纯函数**，可穷举单测）。
///
/// 背景：`trigger_reconnect` 的唯一调用点是 pane 读任务（ssh/pane.rs）。没有 pane 的
/// 连接（`liofile -r` → ensureRemoteConn 建的纯 SFTP 连接）断线后无人触发重连，会停在
/// 「state=Alive 但 is_alive()=false」的僵尸态；`sweep_draining` 只扫 Draining，扫不到它。
///
/// **只增不改的边界**：本判定只回答「无 pane 且无传输的死连接该怎么办」。调用方
/// （sweep_zombie_conns）已先排除「有 pane / 有传输 / 非 Alive」的连接 —— 那些连接的
/// 恢复/拆除路径（pane 读任务、settle_conn、sweep_draining）原样保留，巡检绝不介入，
/// 杜绝「巡检抢跑状态机、吞掉 Reconnecting/Closed 广播」的回归。
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ZombieVerdict {
    /// auto_reconnect=true：触发重连（幂等）。成功后 sftp 缓存已置 None，浮层下次操作自愈。
    Reconnect,
    /// auto_reconnect=false：按真实阻碍量放弃（无阻碍立即拆，有则进 Draining 由原结算收尾）。
    Abandon,
}

fn zombie_verdict(auto_reconnect: bool) -> ZombieVerdict {
    if auto_reconnect {
        ZombieVerdict::Reconnect
    } else {
        ZombieVerdict::Abandon
    }
}

/// 僵尸连接巡检（纯增，挂在既有 30s 心跳上，零新任务/零新循环）。
///
/// 仅处理「state=Alive 但 is_alive()=false 且无 pane 且无传输」的连接：
/// 这类连接今天没有任何恢复或拆除路径，会永久僵尸化。其余状态一律 Skip，
/// 与 sweep_draining / pane 读任务 / settle_conn 的既有行为完全正交。
async fn sweep_zombie_conns(app: &tauri::AppHandle, state: &AppState) -> usize {
    let conns: Vec<Arc<Connection>> = {
        let m = state.conns.lock().await;
        m.values().cloned().collect()
    };
    let mut handled = 0;
    for conn in conns {
        // 只碰 Alive：Reconnecting/Draining/Terminated 各有既有归属，不介入。
        if !matches!(conn.state().await, ssh::conn::ConnState::Alive) {
            continue;
        }
        // 有 pane 的连接：恢复由 pane 读任务负责，巡检不得抢跑（见 zombie_verdict 注释）。
        let obstacles = obstacles_of(state, &conn.id).await;
        if obstacles.panes > 0 || obstacles.transfers > 0 {
            continue;
        }
        // 活着的连接无需处理。is_alive 读 handle.is_closed，纯内存查询，无网络往返。
        if conn.is_alive().await {
            continue;
        }
        match zombie_verdict(conn.auto_reconnect.load(Ordering::SeqCst)) {
            ZombieVerdict::Reconnect => {
                conn.clone().trigger_reconnect(app.clone());
                handled += 1;
            }
            ZombieVerdict::Abandon => {
                // 按真实阻碍量走既有放弃路径（此处阻碍必为 0 → 立即拆）。
                let _ = request_abandon(state, &conn.id).await;
                handled += 1;
            }
        }
    }
    handled
}

/// 请求放弃一条连接，返回**是否已真正拆除**。
///
/// `true` = 已出表、handle 已断；`false` = 进入 `Draining`，等阻碍（活跃传输 / 剩余
/// pane 引用）归零后由后端自动拆除。调用方据此决定是否立即清理前端元信息。
///
/// 与旧实现的语义差异：**永远成功，不再因有传输而 `Err`**。旧实现遇活跃传输
/// 直接拒绝、请求丢失 → 僵尸重连；现在请求被状态机记为 `Draining`，必然会被兑现。
async fn request_abandon(state: &AppState, conn_id: &str) -> Result<bool> {
    use ssh::conn::{ConnEvent, Effect};

    let conn = {
        let conns = state.conns.lock().await;
        conns.get(conn_id).cloned()
    };
    let Some(conn) = conn else {
        return Ok(true); // 已拆除，幂等
    };
    let obstacles = obstacles_of(state, conn_id).await;
    let effects = conn.apply_event(ConnEvent::AbandonRequested { obstacles }).await;
    if effects.iter().any(|e| matches!(e, Effect::Teardown)) {
        teardown_conn(state, conn_id).await;
        return Ok(true);
    }
    Ok(false)
}

#[tauri::command]
async fn ssh_disconnect(state: State<'_>, conn_id: String) -> Result<bool> {
    request_abandon(&state, &conn_id).await
}

/// 查询某连接是否有进行中的传输（供前端 gcConnections 判断是否可安全断开）
#[tauri::command]
async fn conn_has_transfers(state: State<'_>, conn_id: String) -> Result<bool> {
    Ok(state
        .transfers
        .lock()
        .await
        .values()
        .any(|t| t.conn_id() == conn_id))
}

/// GUI 侧连接采集：脱敏快照（listconn 与后续 killconn 共用同一份锁序，避免各写一遍）。
/// 只出展示与授权判定所需字段；password/keyData/passphrase/keyPath 一律不出
/// （见 `ssh::conn::ConnInfo` 的白名单约束）。排序稳定，多次调用输出可 diff。
async fn collect_gui_conns(state: &AppState) -> Result<Vec<ConnInfo>> {
    let conns: Vec<Arc<Connection>> = state.conns.lock().await.values().cloned().collect();
    // 锁内只建索引、随即放锁：下面的 is_alive 要 await 连接的 handle 锁（重连退避期间
    // 可能长时间持有），跨 await 持有 panes/transfers 锁会阻塞 pane_open 与传输注册。
    let pane_ids = {
        let mut m: HashMap<String, Vec<String>> = HashMap::new();
        for (pid, ctl) in state.panes.lock().await.iter() {
            // "local" 是本地终端的伪 conn_id，不属于任何 SSH 连接
            if ctl.conn_id != "local" {
                m.entry(ctl.conn_id.clone()).or_default().push(pid.clone());
            }
        }
        for v in m.values_mut() {
            v.sort();
        }
        m
    };
    let transfers = {
        let mut m: HashMap<String, usize> = HashMap::new();
        for t in state.transfers.lock().await.values() {
            *m.entry(t.conn_id().to_string()).or_default() += 1;
        }
        m
    };
    let mut out = Vec::with_capacity(conns.len());
    for conn in conns {
        let alive = conn.is_alive().await;
        out.push(conn.view(
            alive,
            pane_ids.get(&conn.id).cloned().unwrap_or_default(),
            transfers.get(&conn.id).copied().unwrap_or_default(),
        ));
    }
    out.sort_by(|a, b| (&a.name, &a.host, &a.id).cmp(&(&b.name, &b.host, &b.id)));
    Ok(out)
}

// ---------- liossh 控制面（listconn / killconn 的数据出口） ----------

/// listconn 的统一行：GUI 连接（本进程 AppState）与 CLI 租约（跨进程文件）合并后的视图。
///
/// 为什么必须在后端合并而不是让 CLI 纯读文件：GUI 连接只活在 AppState 里（刻意不让
/// ssh_connect 写租约，避免为可观测性去动建连/断开的核心路径）。所以「合并两个宇宙」
/// 只能由持有 AppState 的这个进程应答；AI 场景的可用性则由脚本把 OSC 写 /dev/tty、
/// 结果经响应文件回到 stdout 来保证。
#[derive(serde::Serialize, Clone)]
#[serde(rename_all = "camelCase")]
pub struct ConnRow {
    /// "gui" | "cli"
    pub source: &'static str,
    pub id: String,
    pub name: String,
    pub host: String,
    pub port: u16,
    pub user: String,
    /// 发起方标记；渲染时用 `lease::by_label` 归一为「user」
    pub by: Option<String>,
    pub panes: Vec<String>,
    /// CLI 行的操作摘要（`--put … → …`）
    pub detail: String,
    pub alive: bool,
    pub reconnecting: bool,
    pub transfers: usize,
    pub uptime_secs: u64,
    /// CLI 行的持有进程号（killconn 对其发 SIGINT）；GUI 行为 None
    pub pid: Option<u32>,
    /// 按 `lease::kill_allowed` 算出的本请求方可终止性（与 conn_kill 同一规则）
    pub killable: bool,
}

/// 合并两侧数据成稳定排序的统一行。纯函数，便于离线单测。
///
/// 按 id 去重：同一 id 若同时出现在两侧（不应发生，防御代价为零），以 GUI 行为准——
/// 它带 pane 归属与传输计数这些租约没有的信息。
fn rows_from(gui: Vec<ConnInfo>, cli: Vec<Lease>, req_pane: &str) -> Vec<ConnRow> {
    let mut out: Vec<ConnRow> = Vec::with_capacity(gui.len() + cli.len());
    // 拥有所有权而非 &str：下面要 move gui 逐项构建行，借用会与移动冲突
    let mut gui_ids: Vec<String> = gui.iter().map(|g| g.id.clone()).collect();
    gui_ids.sort_unstable();
    for g in gui {
        out.push(ConnRow {
            source: "gui",
            // 展示口径：这一列回答的是「不加 --force 能不能直接杀」，所以 claim/force 恒给
            // None/false——与 conn_kill 用的仍是同一个函数，不存在两套判据。
            killable: lease::kill_allowed(&lease::KillCtx {
                by: &g.by,
                origin_pane: g.origin_pane.as_deref(),
                panes: &g.panes,
                req_pane: Some(req_pane),
                claim: None,
                force: false,
            }),
            id: g.id,
            name: g.name,
            host: g.host,
            port: g.port,
            user: g.user,
            by: g.by,
            panes: g.panes,
            detail: String::new(),
            alive: g.alive,
            reconnecting: g.reconnecting,
            transfers: g.transfers,
            uptime_secs: g.uptime_secs,
            pid: None,
        });
    }
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or_default();
    for c in cli {
        if gui_ids.binary_search(&c.id).is_ok() {
            continue;
        }
        out.push(ConnRow {
            source: "cli",
            // 租约带 pane 归属（来自注入的 $LIOSSH_PANE）：同一条终端起的 CLI 进程可直杀；
            // 旧租约没这字段 → None，只能走 --by + --force，绝不放宽成「谁都杀得掉」。
            // CLI 租约没有「当前挂着它的 pane 列表」（它不是 pane 的显示对象），传空切片。
            killable: lease::kill_allowed(&lease::KillCtx {
                by: &c.by,
                origin_pane: c.pane.as_deref(),
                panes: &[],
                req_pane: Some(req_pane),
                claim: None,
                force: false,
            }),
            id: c.id,
            name: c.profile,
            host: c.host,
            port: c.port,
            user: c.user,
            by: c.by,
            panes: Vec::new(),
            detail: c.detail,
            alive: true, // 活着才会被 scan 列出
            reconnecting: false,
            transfers: 0,
            uptime_secs: now.saturating_sub(c.started_unix),
            pid: Some(c.pid),
        });
    }
    out.sort_by(|a, b| (&a.source, &a.name, &a.id).cmp(&(&b.source, &b.name, &b.id)));
    out
}

/// 渲染人类可读表格。所有用户可控字段一律过 `lease::sanitize`：它们来自 profiles.json
/// 与租约文件，含 ESC/CR 时会被原样 cat 进宿主终端（转义注入）。
fn render_table(rows: &[ConnRow]) -> String {
    if rows.is_empty() {
        return "（当前没有活跃连接）\n".to_string();
    }
    let clean = |s: &str| lease::sanitize(s);
    let pad = |v: &str, n: usize| -> String {
        let t = v.trim_end();
        let len = t.chars().count();
        if len >= n { t.to_string() } else { format!("{t}{}", " ".repeat(n - len)) }
    };
    let width = |s: &str| s.chars().count();
    let name_w = rows.iter().map(|r| width(&clean(&r.name))).max().unwrap_or(4).clamp(4, 24);
    let host_w = rows
        .iter()
        .map(|r| width(&clean(&r.host)) + if r.port == 0 { 0 } else { 1 + r.port.to_string().len() })
        .max()
        .unwrap_or(4)
        .clamp(4, 40);
    let mut s = String::new();
    s.push_str(&format!(
        "{}  {}  {}  {}  {}  {}  {}\n",
        pad("来源", 4), pad("发起", 10), pad("名称", name_w), pad("主机", host_w),
        pad("用户", 8), pad("ID", 8), "状态 / 详情"
    ));
    for r in rows {
        let host = if r.port == 0 {
            clean(&r.host)
        } else {
            format!("{}:{}", clean(&r.host), r.port)
        };
        let state = if r.source == "cli" {
            "CLI 活跃".to_string()
        } else if r.reconnecting {
            "重连中".to_string()
        } else if !r.alive {
            "已断开".to_string()
        } else {
            "已连接".to_string()
        };
        let mut tail = format!("{state} {}m", r.uptime_secs / 60);
        if r.source == "cli" {
            let d = clean(&r.detail);
            if !d.is_empty() {
                tail.push_str(&format!("  {d}"));
            }
        } else if !r.panes.is_empty() {
            tail.push_str(&format!("  {} pane", r.panes.len()));
        }
        if r.transfers > 0 {
            tail.push_str(&format!("  传输×{}", r.transfers));
        }
        if !r.killable {
            // 把「该补什么」直接写进表里：省掉一次「猜参数→被拒→再读错误文案」的往返
            tail.push_str(&format!("  [需 {}]", lease::kill_hint(&r.by)));
        }
        s.push_str(&format!(
            "{}  {}  {}  {}  {}  {}  {}\n",
            pad(if r.source == "gui" { "终端" } else { "CLI" }, 4),
            pad(lease::by_label(&r.by), 10),
            pad(&clean(&r.name), name_w),
            pad(&host, host_w),
            pad(&clean(&r.user), 8),
            // ID 列必须有：killconn 拿的就是它，缺这列等于表可读但不可操作
            pad(lease::short_id(&r.id), 8),
            tail,
        ));
    }
    s
}

/// 校验 liossh 传来的响应文件路径。**必须**限制在本机临时目录下的 `liossh_out.*` 普通文件：
/// 这等于给 webview 一条「写文件」能力，放开任意路径即成为任意覆盖写。
/// 要求目标是已存在的普通文件（脚本 mktemp 建好的空文件），符号链接一律拒绝。
fn guard_out_path(raw: &str) -> Result<std::path::PathBuf> {
    use std::path::Path;
    let p = Path::new(raw);
    let name = p
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| Error::msg("响应文件路径非法"))?;
    if !name.starts_with("liossh_out.") {
        return Err(Error::msg("响应文件名必须以 liossh_out. 开头"));
    }
    let meta = std::fs::symlink_metadata(p).map_err(|_| Error::msg("响应文件不存在"))?;
    if !meta.is_file() {
        return Err(Error::msg("响应文件不是普通文件（拒绝符号链接/目录）"));
    }
    // 父目录必须就是本机临时目录（两侧都 canonicalize，挡掉 ../ 与软链绕道）
    let want = std::env::temp_dir()
        .canonicalize()
        .map_err(|e| Error::msg(format!("无法解析系统临时目录: {e}")))?;
    let got = p
        .parent()
        .and_then(|d| d.canonicalize().ok())
        .ok_or_else(|| Error::msg("响应文件父目录无法解析"))?;
    if got != want {
        return Err(Error::msg("响应文件必须位于系统临时目录"));
    }
    Ok(p.to_path_buf())
}

/// 把渲染结果**原子地**写入已校验的响应文件（0600 + O_EXCL + O_NOFOLLOW + 限长）。
///
/// 为什么必须原子：liossh 脚本靠「轮询文件非空」判断宿主已应答。若直接 `write` 到目标路径，
/// 轮询可能读到半截内容。故写同目录临时文件（O_EXCL 拒绝他人预置的文件）再 rename 覆盖——
/// rename 同目录内原子，脚本见到非空即完整。
fn write_out_file(path: &std::path::Path, content: &str) -> Result<()> {
    if content.len() > 4 << 20 {
        return Err(Error::msg("响应内容过大（上限 4 MiB）"));
    }
    use std::io::Write;
    let dir = path
        .parent()
        .ok_or_else(|| Error::msg("响应文件缺少父目录"))?;
    let name = path
        .file_name()
        .and_then(|s| s.to_str())
        .ok_or_else(|| Error::msg("响应文件名非法"))?;
    let tmp = dir.join(format!("{name}.tmp"));
    {
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true); // 已存在（含他人预置的符号链接）即失败，不覆盖
        #[cfg(unix)]
        {
            // O_NOFOLLOW：校验与打开之间不得跟随符号链接（TOCTOU）
            use std::os::unix::fs::OpenOptionsExt;
            opts.custom_flags(libc::O_NOFOLLOW);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(content.as_bytes())?;
        f.flush()?;
        settings::set_owner_only(&tmp);
    }
    std::fs::rename(&tmp, path).map_err(|e| {
        let _ = std::fs::remove_file(&tmp);
        Error::msg(format!("响应文件落盘失败: {e}"))
    })?;
    Ok(())
}

/// `liossh listconn` 的数据出口：合并 GUI 连接与 CLI 租约，渲染成文本或 JSON 写入响应文件。
/// 返回行数。路径已校验合法后的任何失败都必须落盘一句错误：脚本靠「文件非空」判断
/// 宿主已应答，不给它写东西它就会白等满 10s 轮询超时。
#[tauri::command]
async fn conns_report(
    state: State<'_>,
    out: String,
    req_pane: String,
    json: bool,
) -> Result<u32> {
    let path = guard_out_path(&out)?;
    let built: Result<(String, u32)> = async {
        let gui = collect_gui_conns(&state).await?;
        // 租约读取失败不影响 GUI 侧展示：降级为空列表，连接表仍可用
        let cli = lease::scan().unwrap_or_default();
        let rows = rows_from(gui, cli, &req_pane);
        let text = if json {
            serde_json::to_string_pretty(&rows)
                .map_err(|e| Error::msg(format!("序列化失败: {e}")))?
        } else {
            render_table(&rows)
        };
        Ok((text, rows.len() as u32))
    }
    .await;
    let (text, n) = match built {
        Ok(v) => v,
        Err(e) => {
            // 失败也走同一旁路状态文件（code=1）：脚本据此分流 stderr 并退出非零。
            // 正文写什么都不影响判成败，所以这里可以放心保留可读文案。
            let _ = write_reply(&path, &format!("liossh: 查询失败: {e}\n"), 1);
            return Err(e);
        }
    };
    write_reply(&path, &text, 0)?;
    Ok(n)
}

/// 落一次控制面应答：**单文件、首行状态位**，一次原子 rename 完成。
///
/// 为什么状态是首行而不是正文前缀：前缀要靠"内容像不像错误"来判断，而 `dump` 的正文是
/// 逐字屏幕文本，首行完全可能就是上一轮 liossh 的报错行——用内容判成败必然误判。
/// 首行状态位是按**位置**解释的：脚本无条件剥掉第 1 行，屏幕内容不可能冒充它。
/// 也不用第二个状态文件：那样两次落盘之间有"正文已写、状态未写"的窗口，对端会空等超时。
/// 单文件还有一个附带好处——文件只要非空就必定包含状态行，故「非空即完整」重新成立。
pub fn write_reply(out: &std::path::Path, text: &str, code: u16) -> Result<()> {
    write_out_file(out, &format!("{code}\n{text}"))
}

/// 控制面**唯一**的文本写入口：killconn 的结果、dump 的屏幕文本都走这里。
/// 刻意不复用 `conns_report` 也不另开一条写路径——路径校验只有一处，才不会被后来者写歪。
/// 给 webview 开放写文件能力的风险已由 `guard_out_path` 收敛：只能写系统临时目录下
/// 脚本自己 mktemp 出来的 `liossh_out.*` 普通文件。
#[tauri::command]
async fn liossh_reply(out: String, text: String, code: u16) -> Result<()> {
    let path = guard_out_path(&out)?;
    write_reply(&path, &text, code)
}

#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct KillOutcome {
    /// "gui" = 授权通过、由前端走断开链收尾；"cli" = 后端已对 liosshx 进程发 SIGINT
    pub kind: &'static str,
    /// 解析后的完整 id（前端要按它找 pane；用户给的可能是 listconn 表里的 8 位短 id）
    pub id: String,
}

/// `liossh killconn` 的授权判定与 CLI 侧执行。
///
/// 分工是刻意的：CLI 租约（liosshx 进程）在这里直接 SIGINT；**GUI 连接只判授权、不动手**，
/// 返回 kind="gui" 让前端去走既有断开链（unpark / 切回本地）。
/// 原因：GUI 连接的 pane 归属只在前端，后端单方面 `ssh_disconnect` 会让 pane 收到
/// `Closed(exited=false)` 而永久停在「等待重连」，且 connMeta 残留。
#[tauri::command]
async fn conn_kill(
    state: State<'_>,
    conn_id: String,
    req_pane: String,
    claim: Option<String>,
    force: bool,
) -> Result<KillOutcome> {
    // 1) CLI 租约：find_kill_target 只认 scan() 的存活条目（防 pid 复用误杀无关进程）
    if let Ok(l) = lease::find_kill_target(&conn_id) {
        if !lease::kill_allowed(&lease::KillCtx {
            by: &l.by,
            origin_pane: l.pane.as_deref(),
            panes: &[],
            req_pane: Some(&req_pane),
            claim: claim.as_deref(),
            force,
        }) {
            return Err(Error::msg(format!(
                "拒绝终止 {}（{}）：它不是本终端发起的连接。确认要强杀请补 {}",
                lease::short_id(&l.id),
                l.profile,
                lease::kill_hint(&l.by),
            )));
        }
        lease::signal_int(l.pid)?;
        return Ok(KillOutcome { kind: "cli", id: l.id });
    }
    // 2) 本实例 GUI 连接：短 id 与租约走同一解析策略（否则表里同样的 8 位 id 一半能用一半不能用）
    let ids: Vec<String> = state.conns.lock().await.keys().cloned().collect();
    let id = lease::resolve_id_in(&ids, &conn_id).map_err(Error::msg)?;
    let conn = state.get_conn(&id).await?;
    let busy = state.transfers.lock().await.values().any(|t| t.conn_id() == id);
    if busy {
        return Err(Error::msg("该连接有进行中的传输，请等待完成或取消后再终止"));
    }
    // 面板点击建的连接没有 origin_pane（它开在新建的 tab 里），只能靠「当前挂着它的 pane」
    // 认领；park 的连接由 origin_pane 覆盖。两条合起来才是完整的「本 pane 持有」。
    let panes: Vec<String> = {
        let m = state.panes.lock().await;
        m.iter()
            .filter(|(_, c)| c.conn_id == id)
            .map(|(pid, _)| pid.clone())
            .collect()
    };
    if !lease::kill_allowed(&lease::KillCtx {
        by: &conn.params.by,
        origin_pane: conn.params.origin_pane.as_deref(),
        panes: &panes,
        req_pane: Some(&req_pane),
        claim: claim.as_deref(),
        force,
    }) {
        return Err(Error::msg(format!(
            "拒绝终止「{}」：它不是本终端发起的连接。确认要强杀请补 {}",
            lease::sanitize(&conn.params.name),
            lease::kill_hint(&conn.params.by),
        )));
    }
    Ok(KillOutcome { kind: "gui", id })
}

/// 连接是否仍存活——killconn 的收尾确认用，两个宇宙同一个入口：GUI 查本进程连接表，
/// CLI 查租约锁是否仍被持有（`still_alive`，与判活/回收同一口径，不带回收副作用）。
///
/// 为什么要这个命令：`gcConnections` 内部是 `void tryDisconnect`、后端 SIGINT 也只是发信号，
/// 两者都不等于「已终止」。没有确认就把文案写成「已终止」是谎报（审查发现的第 3 条）。
#[tauri::command]
async fn conn_alive(state: State<'_>, conn_id: String) -> Result<bool> {
    if state.conns.lock().await.contains_key(&conn_id) {
        return Ok(true);
    }
    Ok(lease::still_alive(&conn_id))
}

#[cfg(test)]
mod zombie_sweep_tests {
    use super::*;

    /// 纯判定穷举：auto=true 必重连、auto=false 必放弃，二者互斥且覆盖全部输入。
    #[test]
    fn zombie_verdict_covers_both_preferences() {
        assert_eq!(zombie_verdict(true), ZombieVerdict::Reconnect);
        assert_eq!(zombie_verdict(false), ZombieVerdict::Abandon);
    }

    /// 回归锁：巡检的介入边界必须是「Alive + 无 pane + 无传输 + 已死」。
    /// 这里锁住判定函数本身的语义不漂移；调用方的前置过滤（state/obstacles/is_alive）
    /// 由 sweep_zombie_conns 的 continue 链保证，任何一条被删都会让有 pane 连接被误介入。
    #[test]
    fn verdict_is_a_total_function_over_bool() {
        for auto in [true, false] {
            let v = zombie_verdict(auto);
            // 不允许出现「既不重连也不放弃」的第三态（那会让死连接继续僵尸化）
            assert!(matches!(v, ZombieVerdict::Reconnect | ZombieVerdict::Abandon));
            // 偏好与动作一一对应，不得交叉
            assert_eq!(matches!(v, ZombieVerdict::Reconnect), auto);
        }
    }
}

#[cfg(test)]
mod lioctl_tests {
    use super::*;

    fn gui_row(id: &str, by: Option<&str>, origin: Option<&str>) -> ConnInfo {
        ConnInfo {
            id: id.into(),
            name: "web".into(),
            host: "10.0.0.9".into(),
            port: 22,
            user: "root".into(),
            by: by.map(Into::into),
            origin_pane: origin.map(Into::into),
            panes: vec!["p1".into()],
            alive: true,
            reconnecting: false,
            auto_reconnect: true,
            uptime_secs: 60,
            transfers: 0,
        }
    }

    fn cli_row(id: &str, by: Option<&str>) -> Lease {
        Lease {
            id: id.into(),
            pid: 4242,
            kind: "put".into(),
            profile: "cy2".into(),
            host: "121.28.83.29".into(),
            port: 6004,
            user: "kemove".into(),
            by: by.map(Into::into),
            pane: None,
            detail: "--put ./a → /srv".into(),
            started_unix: 0,
        }
    }

    /// 构造授权判定的输入。六个参数里三个是 `Option<&str>`，测试里直接写易错位，
    /// 与生产调用一样走 `KillCtx`。
    fn kc<'a>(
        by: &'a Option<String>,
        origin: Option<&'a str>,
        panes: &'a [String],
        req: Option<&'a str>,
        claim: Option<&'a str>,
        force: bool,
    ) -> lease::KillCtx<'a> {
        lease::KillCtx { by, origin_pane: origin, panes, req_pane: req, claim, force }
    }

    /// 授权规则（开发者拍板）：本 pane **持有**的连接直接可杀；其余一律 `--force` 且 `--by`
    /// 与目标标记一致。「持有」= 发起 pane 是请求方，或该连接当前挂在这个 pane 里
    /// （面板点击建的连接没有发起 pane，只能靠后者认领）。
    /// 这条锁死权限边界本身——写反就是「AI 能随手杀用户的连接」或「用户杀不掉自己的会话」。
    #[test]
    fn kill_authorization_follows_pane_ownership_or_force_with_matching_tag() {
        let none: Option<String> = None;
        let qwen = Some("qwen".to_string());
        let empty: [String; 0] = [];
        let mounted = vec!["pane-A".to_string()];
        // ① 发起 pane 就是请求方：免确认直杀，且与标记无关
        assert!(lease::kill_allowed(&kc(&none, Some("pane-A"), &empty, Some("pane-A"), None, false)));
        assert!(lease::kill_allowed(&kc(&qwen, Some("pane-A"), &empty, Some("pane-A"), None, false)));
        // ② 连接当前挂在这个 pane 里（面板点击建的那种）：同样免确认；换别家 pane 就不行
        assert!(lease::kill_allowed(&kc(&none, None, &mounted, Some("pane-A"), None, false)));
        assert!(!lease::kill_allowed(&kc(&none, None, &mounted, Some("pane-B"), None, false)));
        // ③ 跨 pane 且没按 --force：一律拒绝，打了 tag 也一样（tag 不再是免确认捷径）
        assert!(!lease::kill_allowed(&kc(&none, Some("pane-B"), &empty, Some("pane-A"), None, false)));
        assert!(!lease::kill_allowed(&kc(&qwen, Some("pane-B"), &empty, Some("pane-A"), Some("qwen"), false)));
        // ④ 跨 pane + --force，--by 省略即按 user 比对：收得掉用户发起的
        assert!(lease::kill_allowed(&kc(&none, Some("pane-B"), &empty, Some("pane-A"), None, true)));
        // ⑤ 跨 pane + --force 但标记不匹配：拒绝——收 AI 的就得连它的 tag 一起给
        assert!(!lease::kill_allowed(&kc(&qwen, Some("pane-B"), &empty, Some("pane-A"), None, true)));
        assert!(!lease::kill_allowed(&kc(&qwen, Some("pane-B"), &empty, Some("pane-A"), Some("ci"), true)));
        assert!(lease::kill_allowed(&kc(&qwen, Some("pane-B"), &empty, Some("pane-A"), Some("qwen"), true)));
        // ⑥ 归属未知（在 LiquidIO 之外跑的 liosshx）：读不到 pane 就等于跨终端，只能走 ④/⑤
        assert!(!lease::kill_allowed(&kc(&none, None, &empty, Some("pane-A"), None, false)));
        assert!(lease::kill_allowed(&kc(&none, None, &empty, Some("pane-A"), None, true)));
    }

    /// 提示文案必须与规则同步：tag 为 user 时 `--force` 就够，带标记的要把标记一起写出来。
    #[test]
    fn kill_hint_matches_what_the_rule_actually_requires() {
        assert_eq!(lease::kill_hint(&None), "--force");
        assert_eq!(lease::kill_hint(&Some("user".into())), "--force");
        assert_eq!(lease::kill_hint(&Some("qwen".into())), "--by qwen --force");
        // 标记里若混入控制字符，提示文案本身不能成为注入点
        let hostile = lease::kill_hint(&Some("q\u{1b}[31mw".into()));
        assert!(!hostile.contains('\u{1b}'), "提示文案泄漏控制字符：{hostile}");
    }

    /// 合并视图：GUI 与 CLI 两侧都要出现，且按 id 去重时以 GUI 行为准。
    #[test]
    fn merged_rows_cover_both_universes_and_dedupe() {
        let rows = rows_from(
            vec![gui_row("dup", Some("qwen"), Some("pane-A"))],
            vec![cli_row("dup", Some("ci")), cli_row("solo", None)],
            "pane-A",
        );
        // 同 id 只留 GUI 行（带 pane 与传输计数）
        let dups: Vec<_> = rows.iter().filter(|r| r.id == "dup").collect();
        assert_eq!(dups.len(), 1, "去重失效");
        assert_eq!(dups[0].source, "gui", "去重必须保留信息更全的 GUI 行");
        assert_eq!(rows.len(), 2);
        assert!(rows.iter().any(|r| r.source == "cli" && r.id == "solo"));
        // 排序确定性：同样输入两次结果一致（listconn 输出要可 diff）
        let again = rows_from(
            vec![gui_row("dup", Some("qwen"), Some("pane-A"))],
            vec![cli_row("dup", Some("ci")), cli_row("solo", None)],
            "pane-A",
        );
        assert_eq!(
            rows.iter().map(|r| &r.id).collect::<Vec<_>>(),
            again.iter().map(|r| &r.id).collect::<Vec<_>>()
        );
    }

    /// 渲染层必须掐断转义序列：name/host/user/detail 来自 profiles.json 与租约文件，
    /// 一旦含 ESC，`liossh listconn` 的输出被 cat 进宿主终端即为转义注入。
    #[test]
    fn rendered_table_never_emits_control_characters() {
        let mut hostile = gui_row("x", Some("qwen"), Some("pane-A"));
        hostile.name = "a\u{1b}[2Jb".into();
        hostile.host = "h\u{7}".into();
        hostile.user = "u\u{8}".into();
        let mut cli = cli_row("c", Some("ci"));
        cli.detail = "d\u{1b}]0;evil\u{7}".into();
        let text = render_table(&rows_from(vec![hostile], vec![cli], "pane-A"));
        for c in ['\u{1b}', '\u{7}', '\u{8}'] {
            assert!(!text.contains(c), "渲染结果泄漏控制字符 {:?}：{}", c, text);
        }
        // 且不得因此丢行（净化是替换而非删除）
        assert!(text.contains('a') && text.contains('b'), "净化把内容删没了：{text}");
    }

    #[test]
    fn empty_report_is_not_blank() {
        let text = render_table(&[]);
        assert!(!text.trim().is_empty(), "空视图也要有内容：脚本靠『非空』判定宿主已应答");
    }

    /// 路径白名单：这是给 webview 开放的一条写文件能力，必须只认
    /// 「系统临时目录下的 liossh_out.* 普通文件」。
    #[test]
    fn out_path_accepts_only_plain_files_in_temp_dir() {
        let ok = std::env::temp_dir().join(format!("liossh_out.allow-std{}", std::process::id()));
        std::fs::write(&ok, b"").unwrap();
        assert!(guard_out_path(&ok.to_string_lossy()).is_ok(), "合法路径被拒");

        // 前缀不对
        let bad_name = std::env::temp_dir().join(format!("evil-{}", std::process::id()));
        std::fs::write(&bad_name, b"").unwrap();
        assert!(guard_out_path(&bad_name.to_string_lossy()).is_err(), "非 liossh_out. 前缀必须拒");

        // 文件不存在（不得凭空建文件）
        let missing = std::env::temp_dir().join(format!("liossh_out.missing-{}", std::process::id()));
        assert!(guard_out_path(&missing.to_string_lossy()).is_err(), "不存在的路径必须拒");

        // 目录冒充
        let dir = std::env::temp_dir().join(format!("liossh_out.dir-{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        assert!(guard_out_path(&dir.to_string_lossy()).is_err(), "目录必须拒");

        // 临时目录的子目录里（父目录不等于 temp dir）
        let sub = dir.join(format!("liossh_out.sub-{}", std::process::id()));
        std::fs::write(&sub, b"").unwrap();
        assert!(guard_out_path(&sub.to_string_lossy()).is_err(), "子目录里的文件必须拒");

        // 穿越写法：/tmp/../etc/liossh_out.x 规范化后父目录不是 /tmp
        assert!(guard_out_path("/tmp/../etc/liossh_out.pwn").is_err(), "路径穿越必须拒");

        let _ = std::fs::remove_file(&ok);
        let _ = std::fs::remove_file(&bad_name);
        let _ = std::fs::remove_dir_all(&dir);
    }

    /// 符号链接必须被拒：否则脚本目录里放一个软链指向 /etc/xxx 就能借道覆盖写。
    #[cfg(unix)]
    #[test]
    fn out_path_rejects_symlink() {
        let victim = std::env::temp_dir().join(format!("liossh_out-victim-{}", std::process::id()));
        let link = std::env::temp_dir().join(format!("liossh_out.lnk-{}", std::process::id()));
        std::fs::write(&victim, b"do-not-overwrite").unwrap();
        let _ = std::fs::remove_file(&link);
        std::os::unix::fs::symlink(&victim, &link).unwrap();
        assert!(guard_out_path(&link.to_string_lossy()).is_err(), "符号链接必须拒");
        // 目标内容未被改动
        assert_eq!(std::fs::read_to_string(&victim).unwrap(), "do-not-overwrite");
        let _ = std::fs::remove_file(&link);
        let _ = std::fs::remove_file(&victim);
    }

    /// 协议锁：状态是响应文件的**首行**（按位置解释），正文从第 2 行起，全程只有一份文件。
    /// 这是「dump 首行恰好像错误标记却被误判成失败」那条审查结论的回归锁——
    /// 一旦有人把判成败改成看正文内容（前缀、关键字），本测试必须失败。
    #[test]
    fn reply_status_is_first_line_not_content() {
        let p = std::env::temp_dir().join(format!("liossh_out.status-{}", std::process::id()));
        std::fs::write(&p, "").unwrap();
        // 正文首行故意长得像错误：状态按**位置**取，它必须被当普通内容原样交付
        write_reply(&p, "liossh: 这不是错误，是屏幕文本\n", 0).expect("应答失败");
        let raw = std::fs::read_to_string(&p).unwrap();
        assert_eq!(raw, "0\nliossh: 这不是错误，是屏幕文本\n");
        // 复算脚本侧读法：首行取码、其余为正文。正文**连自身尾换行一起**交付
        //（脚本是 `tail -n +2`，不做二次加工），所以这里必须带 \n
        let (first, body) = raw.split_once('\n').unwrap();
        assert_eq!(first, "0");
        assert_eq!(body, "liossh: 这不是错误，是屏幕文本\n");

        // 失败路径：码非 0、正文照旧落盘；单文件一次 rename，不存在「半对」状态
        write_reply(&p, "查询失败: x\n", 1).expect("失败应答也得落盘");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), "1\n查询失败: x\n");
        // 只有一份文件：不应产生任何旁路状态文件
        assert!(!std::path::Path::new(&format!("{}.done", p.display())).exists());
        let _ = std::fs::remove_file(&p);
    }

    /// 权限断言（0600）是 Unix 语义，Windows 上没有 `PermissionsExt`，故整条门控；
    /// Linux/macOS 照常跑，覆盖面不减。
    #[cfg(unix)]
    #[test]
    fn out_file_write_is_atomic_and_private() {
        use std::os::unix::fs::PermissionsExt;
        let p = std::env::temp_dir().join(format!("liossh_out.write-std{}", std::process::id()));
        std::fs::write(&p, b"").unwrap();
        let payload = "来源  名称\nCLI   cy2\n";
        write_out_file(&p, payload).expect("写入失败");
        assert_eq!(std::fs::read_to_string(&p).unwrap(), payload);
        let mode = std::fs::metadata(&p).unwrap().permissions().mode() & 0o777;
        assert_eq!(mode, 0o600, "响应文件必须 0600（内容含主机与用户名）");
        // 不得留下 .tmp 残骸
        let tmp = format!("{}.tmp", p.to_string_lossy());
        assert!(!std::path::Path::new(&tmp).exists(), "遗留临时文件: {tmp}");

        // 超限内容必须拒（防被大量连接撑爆磁盘）
        let huge = "x".repeat((4 << 20) + 1);
        assert!(write_out_file(&p, &huge).is_err(), "超过 4 MiB 必须拒绝");
        let _ = std::fs::remove_file(&p);
    }
}

// ---------- Pane（PTY channel）----------

/// pane_id 由前端生成并持有；断线重连后前端用同一 id 重开 pane。
#[tauri::command]
async fn pane_open(
    app: tauri::AppHandle,
    state: State<'_>,
    conn_id: String,
    pane_id: String,
    cols: u32,
    rows: u32,
    on_event: tauri::ipc::Channel<ssh::pane::PaneEvent>,
) -> Result<()> {
    let conn = get_conn(&state, &conn_id).await?;
    let (tx, rx) = mpsc::unbounded_channel();
    // conn_id 要 move 进 PaneCtl，先留一份给后面的结算用。
    let conn_id_keep = conn_id.clone();
    // 先登记 PaneCtl 再启动任务：既避免任务在插入前就 emit pane-closed 造成漏删，
    // 也在重连复用同一 pane_id 时先关闭旧 channel 任务，杜绝两个任务并发向同一 pane 推流。
    if let Some(old) = state
        .panes
        .lock()
        .await
        .insert(
            pane_id.clone(),
            PaneCtl {
                tx,
                conn_id,
                local_pid: None,
                cwd: tokio::sync::Mutex::new(None),
            },
        )
    {
        let _ = old.tx.send(PaneCmd::Close);
    }
    // 打开成功与否都要恢复引用计数，故先留一份 Arc（只增计数，不复制连接）
    let conn_keep = conn.clone();
    if let Err(e) = ssh::pane::open(app, conn, cols, rows, rx, on_event).await {
        state.panes.lock().await.remove(&pane_id); // 打开失败，回收占位
        // 占位已回收，引用数未增，无需 Reacquired；但失败路径同样要让状态机看到最新阻碍量
        settle_conn(&state, &conn_id_keep).await;
        return Err(e);
    }
    // 打开成功 = 这条连接重新被 pane 引用：撤销可能存在的放弃请求。
    // `Reacquired` 让状态机从 Draining 回到 Alive —— 否则后续结算会把刚建好的
    // pane 连同连接一起拆掉（旧实现靠手动 store(false) 一个标志，现在由状态机负责）。
    conn_keep.apply_event(ssh::conn::ConnEvent::Reacquired).await;
    // 引用数增加也是阻碍量变化，顺手结算一次
    settle_conn(&state, &conn_id_keep).await;
    Ok(())
}

/// 打开本地终端 pane（不经 SSH，直接本机 PTY 跑用户 shell）。
/// conn_id 记为 "local"，输入/resize/关闭与 SSH pane 共用同一套 command。
#[tauri::command]
async fn pane_open_local(
    state: State<'_>,
    pane_id: String,
    cols: u32,
    rows: u32,
    cwd: Option<String>,
    liossh_token: String,
    on_event: tauri::ipc::Channel<ssh::pane::PaneEvent>,
) -> Result<()> {
    let (tx, rx) = mpsc::unbounded_channel();
    // 同 pane_open：先登记占位（必要时关闭旧任务），再启动本地 PTY
    if let Some(old) = state.panes.lock().await.insert(
        pane_id.clone(),
        PaneCtl {
            tx,
            conn_id: "local".into(),
            local_pid: None,
            cwd: tokio::sync::Mutex::new(None),
        },
    ) {
        let _ = old.tx.send(PaneCmd::Close);
    }
    match local::open(
        cols,
        rows,
        cwd,
        liossh_token,
        pane_id.clone(),
        state.settings.lock().await.shell.clone(),
        rx,
        on_event,
    ) {
        // 启动成功后回填 shell PID，供 local_cwd 读实时工作目录
        Ok(pid) => {
            if let Some(ctl) = state.panes.lock().await.get_mut(&pane_id) {
                ctl.local_pid = pid;
            }
            Ok(())
        }
        Err(e) => {
            state.panes.lock().await.remove(&pane_id);
            Err(e)
        }
    }
}

/// 读取本地终端 pane 的实时工作目录（经其 shell 的 /proc/<pid>/cwd）。
/// 用于「Ctrl+拖远端文件到本地终端」时确定下载落点。
#[tauri::command]
async fn local_cwd(state: State<'_>, pane_id: String) -> Result<String> {
    let pid = {
        let panes = state.panes.lock().await;
        panes
            .get(&pane_id)
            .and_then(|c| c.local_pid)
            .ok_or_else(|| Error::msg("本地终端未就绪"))?
    };
    local::cwd(pid)
}

/// 本地终端标签页信息（工作目录 + 前台进程名），供标签标题展示 `目录:进程`。
#[tauri::command]
async fn local_tab_info(state: State<'_>, pane_id: String) -> Result<local::TabInfo> {
    let pid = {
        let panes = state.panes.lock().await;
        panes
            .get(&pane_id)
            .and_then(|c| c.local_pid)
            .ok_or_else(|| Error::msg("本地终端未就绪"))?
    };
    local::tab_info(pid)
}

#[tauri::command]
async fn pane_input(state: State<'_>, pane_id: String, data: String) -> Result<()> {
    let bytes = base64::engine::general_purpose::STANDARD
        .decode(data)
        .map_err(|_| Error::msg("输入数据编码错误"))?;
    let panes = state.panes.lock().await;
    let ctl = panes.get(&pane_id).ok_or_else(|| Error::msg("pane 不存在"))?;
    ctl.tx
        .send(PaneCmd::Data(bytes))
        .map_err(|_| Error::msg("pane 已关闭"))
}

#[tauri::command]
async fn pane_resize(state: State<'_>, pane_id: String, cols: u32, rows: u32) -> Result<()> {
    let panes = state.panes.lock().await;
    if let Some(ctl) = panes.get(&pane_id) {
        let _ = ctl.tx.send(PaneCmd::Resize { cols, rows });
    }
    Ok(())
}

#[tauri::command]
async fn pane_close(state: State<'_>, pane_id: String) -> Result<()> {
    let ctl = state.panes.lock().await.remove(&pane_id);
    if let Some(ctl) = ctl {
        let conn_id = ctl.conn_id.clone();
        let _ = ctl.tx.send(PaneCmd::Close);
        // pane 引用减少 → 阻碍量变化 → 结算。
        // 若该连接正处于 Draining 且这是最后一个引用，会在此真正拆除 ——
        // 这是「关掉最后一个分屏后连接自动回收」的实现点。
        if conn_id != "local" {
            settle_conn(&state, &conn_id).await;
        }
    }
    Ok(())
}

/// 远程 pane 的 cwd 同步（OSC 7 → 前端 → 后端）
#[tauri::command]
async fn pane_set_cwd(state: State<'_>, pane_id: String, cwd: String) -> Result<()> {
    let panes = state.panes.lock().await;
    if let Some(ctl) = panes.get(&pane_id) {
        *ctl.cwd.lock().await = Some(cwd);
    }
    Ok(())
}

// ---------- SFTP ----------

#[tauri::command]
async fn sftp_stat(state: State<'_>, conn_id: String, path: String) -> Result<ssh::sftp::FileMeta> {
    let conn = get_conn(&state, &conn_id).await?;
    ssh::sftp::stat(&conn, &path).await
}

#[tauri::command]
async fn sftp_preview(
    state: State<'_>,
    conn_id: String,
    path: String,
    max_bytes: u64,
) -> Result<ssh::sftp::Preview> {
    let conn = get_conn(&state, &conn_id).await?;
    ssh::sftp::preview(&conn, &path, max_bytes).await
}

/// 图片整读预览（文件面板右键 / lioimage 命令）：本地直接读文件；远端经磁盘缓存。
/// 单张上限由设置 max_image_mb 决定（默认 128MB，范围 32–512，非法值回退 64MB）。
#[tauri::command]
async fn image_preview(state: State<'_>, conn_id: String, path: String) -> Result<cache::ImageData> {
    let max_bytes = cache::resolve_max_bytes(state.settings.lock().await.max_image_mb);
    if conn_id == "local" {
        // 同步文件读取放到阻塞线程池，不占用异步执行器
        tokio::task::spawn_blocking(move || cache::local_image(&path, max_bytes))
            .await
            .map_err(|e| Error::msg(format!("预览任务失败: {e}")))?
    } else {
        let conn = get_conn(&state, &conn_id).await?;
        cache::remote_image(&conn, &path, max_bytes).await
    }
}

/// 注册一次传输的控制句柄，返回它；传输结束务必调用 unregister_transfer 清理。
async fn register_transfer(state: &AppState, id: &str, conn_id: &str) -> Arc<ssh::sftp::TransferCtl> {
    let ctl = Arc::new(ssh::sftp::TransferCtl::new(conn_id.to_string()));
    state.transfers.lock().await.insert(id.to_string(), ctl.clone());
    ctl
}

/// 摘除传输句柄。
///
/// **刻意不在这里拆连接**，尽管此刻看起来是「最后一个传输结束」的天然时机。
/// 原因：批量上传/下载是**前端逐项串行、每项独立 transfer_id**，两项之间存在
/// 「本条已摘除、下条尚未注册」的空档。若在这里依据「当前有无活跃传输」决定拆除，
/// 会命中该空档而误拆，第二项起全部 `get_conn` 失败。
///
/// 拆除判据现在由状态机承担：调用方（sftp_download/upload/copy）在摘除后调
/// `settle_conn`，它按**计数**推进 —— 空档期计数仍 >0（整批未结束），不会误判。
/// 本函数只做纯粹的书签摘除。
async fn unregister_transfer(state: &AppState, id: &str) {
    state.transfers.lock().await.remove(id);
}

#[tauri::command]
async fn sftp_download(
    app: tauri::AppHandle,
    state: State<'_>,
    conn_id: String,
    remote_path: String,
    local_path: String,
    transfer_id: String,
) -> Result<()> {
    let conn = get_conn(&state, &conn_id).await?;
    let ctl = register_transfer(&state, &transfer_id, &conn_id).await;
    let r = ssh::sftp::download(&app, &conn, &ctl, &remote_path, &local_path, &transfer_id).await;
    unregister_transfer(&state, &transfer_id).await;
    // 阻碍量变化 → 结算。若该连接处于 Draining 且这是最后一个传输，这里就会真正拆除。
    settle_conn(&state, &conn_id).await;
    r
}

#[tauri::command]
async fn sftp_upload(
    app: tauri::AppHandle,
    state: State<'_>,
    conn_id: String,
    local_path: String,
    remote_dir: String,
    transfer_id: String,
) -> Result<String> {
    let conn = get_conn(&state, &conn_id).await?;
    let ctl = register_transfer(&state, &transfer_id, &conn_id).await;
    let r = ssh::sftp::upload(&app, &conn, &ctl, &local_path, &remote_dir, &transfer_id).await;
    unregister_transfer(&state, &transfer_id).await;
    // 阻碍量变化 → 结算（Draining 且传输归零时在此拆除）
    settle_conn(&state, &conn_id).await;
    r
}

/// 远程 → 远程复制（面板条目拖到远程终端）：同连接走服务器内 cp 快路径，
/// 否则经客户端流式中转。返回目标端根路径。
#[tauri::command]
async fn sftp_copy_remote(
    app: tauri::AppHandle,
    state: State<'_>,
    src_conn_id: String,
    src_path: String,
    dst_conn_id: String,
    dst_dir: String,
    transfer_id: String,
) -> Result<String> {
    let src = get_conn(&state, &src_conn_id).await?;
    let dst = get_conn(&state, &dst_conn_id).await?;
    let ctl = register_transfer(&state, &transfer_id, &src_conn_id).await;
    let r = ssh::sftp::copy_remote(&app, &src, &dst, &ctl, &src_path, &dst_dir, &transfer_id).await;
    unregister_transfer(&state, &transfer_id).await;
    // 远程复制占用源与目标两条连接，两端都要结算（任一端可能处于 Draining）
    settle_conn(&state, &src_conn_id).await;
    settle_conn(&state, &dst_conn_id).await;
    r
}

/// 对指定传输的控制句柄执行一个操作；句柄已移除（传输结束）时静默忽略，前端幂等。
async fn with_transfer(state: &AppState, id: &str, f: impl FnOnce(&ssh::sftp::TransferCtl)) {
    if let Some(ctl) = state.transfers.lock().await.get(id) {
        f(ctl);
    }
}

/// 暂停 / 继续 / 取消一个进行中的传输（按 transfer_id 定位控制句柄）。
#[tauri::command]
async fn transfer_pause(state: State<'_>, transfer_id: String) -> Result<()> {
    with_transfer(&state, &transfer_id, |c| c.pause()).await;
    Ok(())
}

#[tauri::command]
async fn transfer_resume(state: State<'_>, transfer_id: String) -> Result<()> {
    with_transfer(&state, &transfer_id, |c| c.resume()).await;
    Ok(())
}

#[tauri::command]
async fn transfer_cancel(state: State<'_>, transfer_id: String) -> Result<()> {
    with_transfer(&state, &transfer_id, |c| c.cancel()).await;
    Ok(())
}

#[tauri::command]
async fn sftp_list(
    state: State<'_>,
    conn_id: String,
    path: String,
) -> Result<Vec<ssh::sftp::RemoteEntry>> {
    let conn = get_conn(&state, &conn_id).await?;
    ssh::sftp::list(&conn, &path).await
}

#[tauri::command]
async fn remote_home(state: State<'_>, conn_id: String) -> Result<String> {
    let conn = get_conn(&state, &conn_id).await?;
    ssh::sftp::home(&conn).await
}

/// 通过 /proc/<pid>/cwd 读取远端 shell 实时工作目录
#[tauri::command]
async fn remote_cwd(state: State<'_>, conn_id: String, pid: u32) -> Result<String> {
    let conn = get_conn(&state, &conn_id).await?;
    ssh::sftp::proc_cwd(&conn, pid).await
}

/// 系统默认下载目录（Linux 尊重 XDG，macOS/Windows 为各自 Downloads），兜底 ~/Downloads
#[tauri::command]
fn default_download_dir() -> String {
    dirs::download_dir()
        .or_else(|| dirs::home_dir().map(|h| h.join("Downloads")))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_default()
}

/// 系统已安装字体族列表的进程内缓存。
///
/// 为什么需要：枚举一次要起一个外部进程（见 `collect_fonts`）。设置面板每次打开都会
/// 重新 invoke `list_fonts`（前端 `fillContent` 里一次性调用，切换分组不会重跑），
/// 没有缓存就是「每开一次设置起一次进程」。
///
/// 存 `Option` 而非直接 `OnceLock<Vec<String>>`：枚举失败时得到的是**空表**，而空表
/// 可能是真失败（fc-list 缺失 / PowerShell 被策略拦截），也可能是机器真没装字体。
/// 用 `None` 表示「还没成功枚举过」，允许失败后下次再试，避免一次瞬态故障被永久固化。
static FONT_CACHE: std::sync::RwLock<Option<Vec<String>>> = std::sync::RwLock::new(None);

/// 枚举本机字体族（去重、排序）。取不到时返回空表，前端仍展示内置默认字体分组。
///
/// 这是**阻塞**函数，调用方必须在阻塞线程池里跑（见 `list_fonts` 的 `spawn_blocking`）。
fn collect_fonts() -> Vec<String> {
    use std::collections::BTreeSet;
    let mut set: BTreeSet<String> = BTreeSet::new();

    #[cfg(not(target_os = "windows"))]
    {
        if let Ok(out) = std::process::Command::new("fc-list").args([":", "family"]).output() {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    // 每行形如 "Fam1,Fam2"（多语言别名）；逐一去空白收集
                    for fam in line.split(',') {
                        let f = fam.trim();
                        if !f.is_empty() {
                            set.insert(f.to_string());
                        }
                    }
                }
            }
        }
    }

    #[cfg(target_os = "windows")]
    {
        use std::os::windows::process::CommandExt;
        // CREATE_NO_WINDOW：子进程不分配控制台窗口。
        // 没有它时，release 构建（GUI 子系统，见 main.rs）的父进程没有可继承的控制台，
        // 控制台程序 powershell.exe 会自己新建一个 —— 表现为打开设置面板时闪出黑窗。
        // debug 构建本身是控制台子系统、子进程继承父控制台，所以只在打包版复现。
        const CREATE_NO_WINDOW: u32 = 0x0800_0000;

        let script = "[void][System.Reflection.Assembly]::LoadWithPartialName('System.Drawing');\
            (New-Object System.Drawing.Text.InstalledFontCollection).Families|ForEach-Object{$_.Name}";
        let mut cmd = std::process::Command::new("powershell");
        cmd.args(["-NoProfile", "-NonInteractive", "-Command", script])
            .creation_flags(CREATE_NO_WINDOW);
        if let Ok(out) = cmd.output() {
            if out.status.success() {
                for line in String::from_utf8_lossy(&out.stdout).lines() {
                    let f = line.trim();
                    if !f.is_empty() {
                        set.insert(f.to_string());
                    }
                }
            }
        }
    }

    set.into_iter().collect()
}

/// 取缓存的字体族列表；未命中则在阻塞线程池里枚举一次并写回缓存。
///
/// 为什么是 async + spawn_blocking，而不是同步 command：
/// 同步 `#[tauri::command]` 的函数体在 IPC 派发回调栈上直接执行（tauri-macros 生成的
/// `let result = f(...)`，无任何线程切换），枚举期间会占住 IPC 通路，后续 invoke 全部
/// 排队。Linux 的 `fc-list` 只需 ~20ms 所以无感；Windows 的 PowerShell 冷启动可达数百
/// 毫秒到数秒，就会表现为「点开设置后界面僵一下」。
///
/// Linux/macOS 的收益：那 20ms 不再阻塞 IPC 通路。
/// 语义保持一致：仍是同一份 `fc-list` 解析逻辑，只是搬到阻塞线程池并及时缓存。
#[tauri::command]
async fn list_fonts() -> Result<Vec<String>> {
    // 读缓存（只读锁，命中的绝大多数情况）
    if let Some(cached) = FONT_CACHE.read().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return Ok(cached.clone());
    }
    // 未命中：在阻塞线程池枚举，避免占用 IPC 通路
    let listed =
        tauri::async_runtime::spawn_blocking(collect_fonts).await.map_err(|e| Error::msg(format!("字体枚举任务失败: {e}")))?;

    // 仅在**成功且非空**时写回缓存：空表多半是瞬态失败（缺 fc-list、被策略拦截），
    // 不该被固化，否则用户装好字体后必须重启应用才能看到。
    if !listed.is_empty() {
        *FONT_CACHE.write().unwrap_or_else(|e| e.into_inner()) = Some(listed.clone());
    }
    Ok(listed)
}

/// 清空字体缓存并重新枚举（用户点的「重新加载字体」）。
///
/// 与 `list_fonts` 分开成独立命令，而不是加一个 `force` 参数：读取是幂等查询，
/// 重建是显式副作用动作，混在一条命令里会让缓存失效时机变得难以推理。
///
/// 顺序上**先枚举、成功后才覆盖缓存**，而不是「先清空再枚举」：后者在枚举失败时
/// 会把一份本来可用的旧缓存也丢掉，用户点一次「重新加载」反而让字体列表变空。
#[tauri::command]
async fn reload_fonts() -> Result<Vec<String>> {
    let listed = tauri::async_runtime::spawn_blocking(collect_fonts)
        .await
        .map_err(|e| Error::msg(format!("字体枚举任务失败: {e}")))?;
    // 空表视为瞬态失败，保留旧缓存不动（与 list_fonts 的写回策略一致）
    if !listed.is_empty() {
        *FONT_CACHE.write().unwrap_or_else(|e| e.into_inner()) = Some(listed.clone());
    }
    Ok(listed)
}

// ---------- 本地文件系统（文件管理器面板） ----------

#[tauri::command]
fn local_list(dir: String) -> Result<Vec<local::LocalEntry>> {
    local::list_dir(&dir)
}

// ---------- 文件系统写操作（本地 / 远程同一套语义，见 fs.rs） ----------
//
// 六条命令共用 `FsTarget` 判别目标，前端不必为本地与远程写两套分支。
// 远程需要连接对象，故统一先 get_conn —— 连接不在时给出明确错误，
// 而不是让 fs 层去猜。

/// 解析目标：本地返回 None，远程返回该连接（不存在则报错）。
async fn resolve_target<'a>(
    state: &AppState,
    target: &fs::FsTarget,
) -> Result<Option<Arc<Connection>>> {
    match target {
        fs::FsTarget::Local => Ok(None),
        fs::FsTarget::Remote { connId } => Ok(Some(get_conn(state, connId).await?)),
    }
}

/// 新建目录。`parents` 为 true 时逐级创建。
///
/// ## 为什么用 (dir, name) 而不是单个完整 path
///
/// 若只接受完整 path，前端拼出 `../../x` 就能在面板目录之外创建 ——
/// 而「名称不含分隔符」这条校验必须有一个**不可绕过**的执行点。
/// 后端是唯一可信的位置（前端可被 devtools 绕过），
/// 所以签名为 `dir + name`，由 `fs::join_child` 在服务端拼接并校验。
#[tauri::command]
async fn fs_mkdir(
    state: State<'_>,
    target: fs::FsTarget,
    dir: String,
    name: String,
    parents: bool,
) -> Result<()> {
    let path = fs::join_child(&dir, &name)?;
    let conn = resolve_target(&state, &target).await?;
    fs::mkdir(&target, conn.as_ref(), &path, parents).await
}

/// 重命名：把 `from` 改名为同目录下的 `name`。
///
/// 只允许**同目录改名**，不提供任意目标路径 —— 这消除了
/// 「重命名时把文件移出当前目录」的所有路径穿越可能。
/// 将来若要做「移动到指定目录」，应单独一条命令并显式校验收件方。
#[tauri::command]
async fn fs_rename(
    state: State<'_>,
    target: fs::FsTarget,
    from: String,
    name: String,
    overwrite: bool,
) -> Result<()> {
    let dir = std::path::Path::new(&from)
        .parent()
        .map(|p| p.to_string_lossy().to_string())
        .ok_or_else(|| Error::msg("无法确定源文件所在目录"))?;
    let to = fs::join_child(&dir, &name)?;
    let conn = resolve_target(&state, &target).await?;
    fs::rename(&target, conn.as_ref(), &from, &to, overwrite).await
}

/// 删除。目录必须显式 `recursive=true`，且受深度/条目/高危路径三重护栏约束。
#[tauri::command]
async fn fs_remove(
    state: State<'_>,
    target: fs::FsTarget,
    path: String,
    recursive: bool,
) -> Result<fs::RemoveReport> {
    let conn = resolve_target(&state, &target).await?;
    fs::remove(&target, conn.as_ref(), &path, recursive).await
}

/// 修改权限位（0o0000~0o7777）。
#[tauri::command]
async fn fs_chmod(
    state: State<'_>,
    target: fs::FsTarget,
    path: String,
    mode: u32,
) -> Result<()> {
    let conn = resolve_target(&state, &target).await?;
    fs::chmod(&target, conn.as_ref(), &path, mode).await
}

/// 创建链接。`soft` 为 true 建符号链接，否则建硬链接。
#[tauri::command]
async fn fs_link(
    state: State<'_>,
    target: fs::FsTarget,
    #[allow(non_snake_case)] linkTarget: String,
    #[allow(non_snake_case)] linkPath: String,
    soft: bool,
) -> Result<()> {
    let conn = resolve_target(&state, &target).await?;
    fs::link(&target, conn.as_ref(), &linkTarget, &linkPath, soft).await
}

/// 创建空文件（touch 语义：已存在时成功返回）。
#[tauri::command]
async fn fs_touch(
    state: State<'_>,
    target: fs::FsTarget,
    path: String,
) -> Result<()> {
    let conn = resolve_target(&state, &target).await?;
    fs::touch(&target, conn.as_ref(), &path).await
}

/// 壁纸图片扩展名（小写比较）。与 local_list 的判据分开：壁纸只认这几种。
/// URL 百分号解码（路径可能含中文/空格）。
///
/// 非法十六进制（%zz）原样保留；解码结果不是合法 UTF-8 时**整体退回原串**，
/// 不用 from_utf8_lossy —— 那会把截断的多字节序列（如 "%E4%B8"）悄悄变成
/// 替换字符 U+FFFD，路径就此损坏且无从察觉。退回原串至少让后续文件查找
/// 明确失败，而不是去打开一个名字被改写的文件。
fn percent_decode(s: &str) -> String {
    let b = s.as_bytes();
    let mut out: Vec<u8> = Vec::with_capacity(b.len());
    let mut i = 0;
    while i < b.len() {
        if b[i] == b'%' && i + 2 < b.len() {
            let hex = |c: u8| -> Option<u8> {
                match c {
                    b'0'..=b'9' => Some(c - b'0'),
                    b'a'..=b'f' => Some(c - b'a' + 10),
                    b'A'..=b'F' => Some(c - b'A' + 10),
                    _ => None,
                }
            };
            if let (Some(h), Some(l)) = (hex(b[i + 1]), hex(b[i + 2])) {
                out.push(h * 16 + l);
                i += 3;
                continue;
            }
        }
        out.push(b[i]);
        i += 1;
    }
    match String::from_utf8(out) {
        Ok(s) => s,
        Err(_) => s.to_string(),
    }
}

pub(crate) fn is_wallpaper_file(p: &std::path::Path) -> bool {
    if !p.is_file() {
        return false;
    }
    let Some(ext) = p.extension().and_then(|e| e.to_str()) else { return false };
    matches!(
        ext.to_ascii_lowercase().as_str(),
        // svg：矢量壁纸（含 SMIL 动画）。作为 <img src="data:image/svg+xml;..."> 加载时
        // 脚本不执行，不引入 XSS 面；且解码内存远低于同尺寸位图（实测 2560x1600 为 16MB
        // vs 63MB），适合常驻背景。
        "jpg" | "jpeg" | "png" | "webp" | "avif" | "gif" | "bmp" | "svg"
    )
}

/// 列出**一层**目录内的图片（不递归），按路径排序。目录不可读时返回空表。
/// （图片轮播组件 photos.rs 复用同一判据与扫描函数）
pub(crate) fn images_in_dir(dir: &std::path::Path) -> Vec<String> {
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    for entry in rd.flatten() {
        let p = entry.path();
        if is_wallpaper_file(&p) {
            out.push(p.to_string_lossy().into_owned());
        }
    }
    out.sort();
    out
}

/// 收集一个壁纸目录的图片，规则：**本层有图就只用本层；一张都没有才扫一层子目录**。
///
/// 为什么这样分：
/// - 「一个装满图的目录」不该被子目录里的图稀释（用户把精选图放本层、
///   杂物归档到子目录，是很常见的组织方式）；
/// - 「按主题分了子目录的父目录」本层没有图，此时扫一层正好把各主题的图收进来。
/// 只扫**一层**，不做无限递归：深递归在用户误选 $HOME 这类目录时会扫穿整盘。
fn collect_wallpaper_dir(dir: &std::path::Path) -> Vec<String> {
    let own = images_in_dir(dir);
    if !own.is_empty() {
        return own;
    }
    // 本层无图 → 扫一层子目录（子目录自身不再往下递归）
    let mut out = Vec::new();
    let Ok(rd) = std::fs::read_dir(dir) else { return out };
    let mut subdirs: Vec<std::path::PathBuf> = rd
        .flatten()
        .map(|e| e.path())
        .filter(|p| p.is_dir())
        .collect();
    subdirs.sort(); // 稳定顺序：同一配置每次得到同一批图
    for sub in subdirs {
        out.extend(images_in_dir(&sub));
    }
    out
}

/// 壁纸轮播：按来源收集素材，汇总上限 300 张。
///
/// 来源：
///   · builtinImage —— 只用内置图片目录
///   · directory    —— 只用用户自选目录
///   · combo        —— 内置图片 / 自选目录 的并集（按开关取用）
///
/// 内置目录由后端解析（settings::builtin_image_dir），
/// 不让前端拼路径 —— 否则「包内路径」与「配置域路径」两套判据必然漂移。
///
/// 与 local_list 分开而不复用：壁纸要的是「排序稳定 + 只含图片」，
/// 且必须容忍目录不存在（用户配了无效路径时应静默退回纯色底，而不是报错弹窗）。
///
/// 配额策略：**按有效目录数均分**（300 / N），而不是先到先得。
/// 先到先得会让第一个大目录吃满 300 张，后面的目录一张也轮不到 ——
/// 用户配了 5 个目录却只看到 1 个目录的图，那是功能失效。
///
/// 去重按**完整路径**：同一目录被配置两次、或父子目录同时配置且都命中同一张图时，
/// 只保留一份，避免轮播里连续出现同一张。
#[tauri::command]
fn wallpaper_list(
    source: WallpaperSource,
    combo_image: Option<bool>,
    dirs: Vec<String>,
) -> Result<Vec<String>> {
    const MAX_DIRS: usize = 5;
    const MAX_IMAGES: usize = 300;

    // 真关闭：连目录都不扫，直接空列表。
    // 放在归一化之前短路 —— 「关闭」的语义就是「什么都不做」，
    // 此时还去 trim 5 个目录、拼 PathBuf 纯属浪费。
    if source == WallpaperSource::Off {
        return Ok(Vec::new());
    }

    // HTML 档：只列 .html 页面（脚本资源不是壁纸），一层不递归。
    if source == WallpaperSource::BuiltinHtml {
        let dir = settings::builtin_html_dir()?;
        let mut out: Vec<String> = Vec::new();
        if let Ok(rd) = std::fs::read_dir(&dir) {
            for e in rd.flatten() {
                let p = e.path();
                if p.is_file()
                    && p.extension().and_then(|x| x.to_str()).map(|x| x.eq_ignore_ascii_case("html")).unwrap_or(false)
                {
                    out.push(p.to_string_lossy().into_owned());
                }
            }
        }
        out.sort();
        return Ok(out);
    }

    // 组合模式下内置图片的开关缺省为 true：前端漏传时按「全都要」处理，
    // 总比静默变成空列表好（空列表 = 壁纸直接消失，用户看不出原因）。
    let want_image = combo_image.unwrap_or(true);

    // 归一：去空白、去空串、去重复目录，截到 5 个
    let mut uniq: Vec<String> = Vec::new();
    for d in dirs {
        let d = d.trim().to_string();
        if d.is_empty() || uniq.iter().any(|x| x == &d) {
            continue;
        }
        uniq.push(d);
        if uniq.len() >= MAX_DIRS {
            break;
        }
    }

    // 按来源组装待扫描目录。元组的 bool 表示「是否内置目录」——
    // 内置目录是应用自己播种的扁平目录，语义是**本层即全部**；
    // 自选目录仍走 collect_wallpaper_dir 的「本层有图才不扫子目录」规则。
    // 两者混用会让用户往内置目录里加子目录时污染内置档。
    let mut targets: Vec<(std::path::PathBuf, bool)> = Vec::new();
    // 单档来源不看组合开关；组合模式才由复选框决定内置图片的取舍。
    let want_builtin_image = match source {
        // Off / BuiltinHtml 已在函数开头短路返回，这里给 false 只为让 match 穷举成立
        WallpaperSource::Off | WallpaperSource::BuiltinHtml => false,
        WallpaperSource::BuiltinImage => true,
        WallpaperSource::Directory => false,
        WallpaperSource::Combo => want_image,
    };

    if want_builtin_image {
        if let Ok(d) = settings::builtin_image_dir() {
            targets.push((d, true));
        }
    }
    if matches!(source, WallpaperSource::Directory | WallpaperSource::Combo) {
        targets.extend(uniq.iter().map(|d| (std::path::PathBuf::from(d), false)));
    }

    let collected: Vec<Vec<String>> = targets
        .iter()
        .map(|(d, builtin)| {
            if *builtin {
                images_in_dir(d)
            } else {
                collect_wallpaper_dir(d)
            }
        })
        .filter(|v| !v.is_empty())
        .collect();
    if collected.is_empty() {
        return Ok(Vec::new());
    }
    let quota = (MAX_IMAGES / collected.len()).max(1);

    let mut seen = std::collections::HashSet::new();
    let mut out: Vec<String> = Vec::new();
    for group in collected {
        let mut taken = 0usize;
        for p in group {
            if taken >= quota || out.len() >= MAX_IMAGES {
                break;
            }
            if seen.insert(p.clone()) {
                out.push(p);
                taken += 1;
            }
        }
    }
    out.sort(); // 全局排序：轮播顺序稳定，与目录配置顺序无关
    Ok(out)
}

/// 内置素材概览：设置面板据此显示「内置图片（8 张）」这类读数，
/// 并在目录为空时给出明确提示（否则用户只会看到「壁纸没了」）。
///
/// 内置 SVG 档已于 1.1.4 退役，故不再有 svgDir / svgCount。
#[derive(serde::Serialize)]
#[serde(rename_all = "camelCase")]
struct BuiltinMediaInfo {
    image_dir: String,
    image_count: usize,
}

#[tauri::command]
fn wallpaper_builtin_info() -> Result<BuiltinMediaInfo> {
    let image_dir = settings::builtin_image_dir()?;
    Ok(BuiltinMediaInfo {
        image_count: images_in_dir(&image_dir).len(),
        image_dir: image_dir.to_string_lossy().into_owned(),
    })
}

/// 壁纸目录收集的回归测试。用真实临时目录（不是 mock）——
/// 「本层有图就不扫子目录」这类规则只有真实文件系统才能验准。
#[cfg(test)]
mod wallpaper_tests {
    /// wallpaper:// 的路径穿越防护：规范化后必须仍在 wallpapers/ 内。
    /// 这是新增的攻击面（协议直接读文件），必须固化 ——
    /// 一旦失守，../ 就能读到 profiles.json（含 SSH 密码）。
    #[test]
    fn protocol_scope_rejects_traversal() {
        let root = std::env::temp_dir().join("liquidio-proto-scope");
        let wp = root.join("wallpapers");
        std::fs::create_dir_all(wp.join("html")).unwrap();
        std::fs::write(wp.join("html/a.html"), b"<html>").unwrap();
        // root 下、wallpapers 外的敏感文件
        std::fs::write(root.join("profiles.json"), b"secret").unwrap();

        let canon_root = wp.canonicalize().unwrap();
        let check = |rel: &str| -> bool {
            let t = wp.join(rel);
            match t.canonicalize() {
                Ok(c) => c.starts_with(&canon_root),
                Err(_) => false,
            }
        };
        assert!(check("html/a.html"), "正常相对路径应放行");
        assert!(!check("../profiles.json"), "../ 穿越必须拒绝");
        assert!(!check("html/../../profiles.json"), "多层穿越必须拒绝");
        assert!(!check("no-such.html"), "不存在的文件应拒绝");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// percent_decode：路径含中文/空格时协议要能正确还原；非法序列不得 panic。
    #[test]
    fn percent_decode_handles_utf8_and_bad_sequences() {
        assert_eq!(super::percent_decode("a%20b"), "a b");
        assert_eq!(super::percent_decode("%E4%B8%AD"), "中");
        assert_eq!(super::percent_decode("plain"), "plain");
        assert_eq!(super::percent_decode("%zz"), "%zz", "非法十六进制原样保留");
        assert_eq!(super::percent_decode("%E4%B8"), "%E4%B8", "截断序列原样保留");
    }
    use super::*;
    use std::fs;
    use std::path::{Path, PathBuf};

    /// 每个测试用独立临时目录，避免相互影响；Drop 时清理。
    struct Tmp(PathBuf);
    impl Tmp {
        fn new(tag: &str) -> Self {
            let p = std::env::temp_dir().join(format!(
                "liquidio-wp-{}-{}-{}",
                tag,
                std::process::id(),
                std::time::SystemTime::now()
                    .duration_since(std::time::UNIX_EPOCH)
                    .unwrap()
                    .as_nanos()
            ));
            fs::create_dir_all(&p).unwrap();
            Tmp(p)
        }
        fn path(&self) -> &Path {
            &self.0
        }
        /// 造一个文件（父目录自动创建）
        fn file(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(p.parent().unwrap()).unwrap();
            fs::write(&p, b"x").unwrap();
            p
        }
        fn dir(&self, rel: &str) -> PathBuf {
            let p = self.0.join(rel);
            fs::create_dir_all(&p).unwrap();
            p
        }
        fn s(&self, rel: &str) -> String {
            self.0.join(rel).to_string_lossy().into_owned()
        }
    }
    impl Drop for Tmp {
        fn drop(&mut self) {
            let _ = fs::remove_dir_all(&self.0);
        }
    }

    fn names(v: &[String]) -> Vec<String> {
        v.iter()
            .map(|p| Path::new(p).file_name().unwrap().to_string_lossy().into_owned())
            .collect()
    }

    /// 只测「自选目录」路径的简写：组合开关传 None（= 全要），
    /// 内置档靠 source=Directory 排除，故这里不依赖真实配置目录里的素材。
    fn list_dirs(dirs: Vec<String>) -> Result<Vec<String>> {
        super::wallpaper_list(WallpaperSource::Directory, None, dirs)
    }

    #[test]
    fn own_images_win_over_subdirs() {
        let t = Tmp::new("own");
        t.file("a.png");
        t.file("sub/b.png");
        t.file("sub/deep/c.png");
        let got = list_dirs(vec![t.s("")]).unwrap();
        assert_eq!(names(&got), vec!["a.png"], "本层有图时不得引入子目录的图");
    }

    #[test]
    fn empty_own_scans_one_level_only() {
        let t = Tmp::new("sub");
        t.file("s1/a.png");
        t.file("s2/b.jpg");
        t.file("s1/deep/c.png"); // 第二层：必须被忽略
        let got = list_dirs(vec![t.s("")]).unwrap();
        assert_eq!(names(&got), vec!["a.png", "b.jpg"], "只扫一层子目录");
    }

    #[test]
    fn non_image_and_dirs_excluded() {
        let t = Tmp::new("ext");
        t.file("a.PNG"); // 大写扩展名应识别
        t.file("b.txt");
        t.file("c.mp4");
        t.dir("d.png"); // 目录名带 .png 不算图
        let got = list_dirs(vec![t.s("")]).unwrap();
        assert_eq!(names(&got), vec!["a.PNG"]);
    }

    #[test]
    fn invalid_dirs_are_silent() {
        let t = Tmp::new("invalid");
        let got = list_dirs(vec![
            t.s("nope"),
            String::new(),
            "   ".into(),
        ])
        .unwrap();
        assert!(got.is_empty(), "无效目录应静默返回空表，不报错");
    }

    #[test]
    fn quota_split_evenly_not_first_come() {
        let big = Tmp::new("big");
        let small = Tmp::new("small");
        for i in 0..400 {
            big.file(&format!("b{i:04}.png"));
        }
        for i in 0..3 {
            small.file(&format!("s{i}.png"));
        }
        let got = list_dirs(vec![big.s(""), small.s("")]).unwrap();
        // 均分：300/2 = 150，大目录取 150，小目录只有 3 张
        let n_small = names(&got).iter().filter(|n| n.starts_with('s')).count();
        assert_eq!(n_small, 3, "小目录的图必须全部在场，不能被大目录挤掉");
        assert_eq!(got.len(), 153);
    }

    #[test]
    fn empty_dirs_do_not_consume_quota() {
        let full = Tmp::new("full");
        let empty = Tmp::new("empty");
        for i in 0..400 {
            full.file(&format!("f{i:04}.png"));
        }
        let got = list_dirs(vec![empty.s(""), full.s("")]).unwrap();
        assert_eq!(got.len(), 300, "空目录不占配额，有图目录应能拿满 300");
    }

    #[test]
    fn total_cap_300() {
        let t = Tmp::new("cap");
        for i in 0..500 {
            t.file(&format!("x{i:04}.png"));
        }
        assert_eq!(list_dirs(vec![t.s("")]).unwrap().len(), 300);
    }

    #[test]
    fn max_five_dirs() {
        let mut ts = Vec::new();
        let mut dirs = Vec::new();
        for i in 0..7 {
            let t = Tmp::new(&format!("d{i}"));
            t.file("only.png");
            dirs.push(t.path().to_string_lossy().into_owned());
            ts.push(t);
        }
        let got = list_dirs(dirs).unwrap();
        // 7 个目录各 1 张，但只取前 5 个
        assert_eq!(got.len(), 5, "目录数上限 5");
    }

    #[test]
    fn duplicate_dirs_and_paths_deduped() {
        let t = Tmp::new("dup");
        t.file("a.png");
        let d = t.s("");
        let got = list_dirs(vec![d.clone(), d.clone(), d]).unwrap();
        assert_eq!(got.len(), 1, "同一目录配置多次只算一次");
    }

    #[test]
    fn parent_and_child_overlap_deduped() {
        let t = Tmp::new("overlap");
        t.file("sub/a.png"); // 父目录本层无图 → 扫一层拿到 sub/a.png
        let got = list_dirs(vec![t.s(""), t.s("sub")]).unwrap();
        assert_eq!(got.len(), 1, "父子目录命中同一张图时去重");
    }

    #[test]
    fn output_globally_sorted() {
        let t1 = Tmp::new("s1");
        let t2 = Tmp::new("s2");
        t1.file("z.png");
        t2.file("a.png");
        let got = list_dirs(vec![t1.s(""), t2.s("")]).unwrap();
        let mut sorted = got.clone();
        sorted.sort();
        assert_eq!(got, sorted, "输出必须全局排序，与目录配置顺序无关");
    }

    #[test]
    fn empty_input_returns_empty() {
        assert!(list_dirs(vec![]).unwrap().is_empty());
    }

    /// 「关闭」必须连内置素材都不返回 —— 它不是「某一路为空」，
    /// 而是整体关停。若这里返回了内置图，前端就会照常建轮播、起定时器、
    /// 开玻璃层，「关闭」形同虚设。
    #[test]
    fn off_source_returns_nothing_even_with_builtin_and_dirs() {
        let t = Tmp::new("off");
        t.file("a.png");
        // 传入真实存在的目录 + 组合开关为 true：最容易「漏出来」的组合
        let got = super::wallpaper_list(
            WallpaperSource::Off,
            Some(true),
            vec![t.s("")],
        )
        .unwrap();
        assert!(got.is_empty(), "Off 来源必须返回空列表，实际 {:?}", got);
    }

    /// 用户自选目录里的 SVG 必须与位图一样被识别为壁纸素材。
    ///
    /// 内置 SVG **档**已于 1.1.4 退役，但这条保留：退役的是「内置素材」，
    /// 不是「SVG 格式」。用户把 .svg 放进自己选的目录仍要能用。
    #[test]
    fn svg_is_wallpaper_media() {
        let t = Tmp::new("svg");
        t.file("a.svg");
        t.file("b.png");
        t.file("c.txt");
        let got = list_dirs(vec![t.s("")]).unwrap();
        assert_eq!(names(&got), vec!["a.svg", "b.png"]);
    }

    /// 内置档只认自己的目录：给 Directory 来源传空 dirs 时，
    /// 无论配置域里有多少内置素材，都不该被带出来。
    #[test]
    fn directory_source_excludes_builtin() {
        let got = super::wallpaper_list(WallpaperSource::Directory, Some(true), vec![]).unwrap();
        assert!(got.is_empty(), "Directory 来源不得混入内置素材");
    }

    /// 组合模式下「内置图片」开关必须有实际效果：
    /// 关掉后结果里不得出现 svgs 目录之外的任何内置图片。此用例依赖真实配置域里
    /// 已播种的素材，故仅在目录非空时校验集合约束，不硬编码张数。
    #[test]
    fn combo_switch_filters_builtin_image() {
        let all = super::wallpaper_list(WallpaperSource::Combo, Some(true), vec![]).unwrap();
        if all.is_empty() {
            return; // 本机未播种素材，跳过硬编码断言
        }
        let none = super::wallpaper_list(WallpaperSource::Combo, Some(false), vec![]).unwrap();
        assert!(none.is_empty(), "关掉内置图片且无自选目录时应为空");
    }

    /// 四个来源在**隔离的真实配置域**里各自取到该取的素材。
    /// 这才是「内置图片 / 目录 / 组合」真正可用的证据 ——
    /// 前面的用例都用 Directory 绕开了内置目录，覆盖不到这条主干。
    ///
    /// ⚠ 必须改 XDG_CONFIG_HOME 并与 settings 模块的测试串行（同一把进程级锁），
    /// 否则会污染用户真实配置、也会与并行测试互相踩。
    #[test]
    fn four_sources_resolve_against_real_dirs() {
        let _guard = crate::settings::tests::env_lock_public();
        let tmp = std::env::temp_dir().join(format!(
            "liquidio-src-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(tmp.join("liquidio")).unwrap();
        let prev = std::env::var("XDG_CONFIG_HOME").ok();
        std::env::set_var("XDG_CONFIG_HOME", &tmp);

        // 造一个「包内素材」并播种到配置域。
        // svgs/ 刻意保留一份以便验证退役回收（见下方断言）。
        let bundle = tmp.join("bundle");
        std::fs::create_dir_all(bundle.join("images")).unwrap();
        std::fs::write(bundle.join("images").join("b.webp"), b"x").unwrap();
        // 模拟老用户配置域里遗留的 svgs 目录（1.1.4 之前播种的）
        let legacy = tmp.join("liquidio/wallpapers/svgs");
        std::fs::create_dir_all(&legacy).unwrap();
        std::fs::write(legacy.join("old.svg"), b"x").unwrap();

        let seeded = crate::settings::seed_bundled_wallpapers(&bundle);
        assert_eq!(seeded, 1, "只有图片档有文件应被播种");
        assert!(
            !legacy.exists(),
            "版本变化时必须回收遗留的 svgs 目录（内置 SVG 档已退役）"
        );

        // 自选目录：另放一张，验证它只在自己档出现
        let user_dir = tmp.join("userpics");
        std::fs::create_dir_all(&user_dir).unwrap();
        std::fs::write(user_dir.join("u.png"), b"x").unwrap();
        let user = user_dir.to_string_lossy().into_owned();

        let img_only =
            super::wallpaper_list(WallpaperSource::BuiltinImage, None, vec![]).unwrap();
        assert_eq!(names(&img_only), vec!["b.webp"], "内置图片档只取 images/");

        let dir_only =
            super::wallpaper_list(WallpaperSource::Directory, None, vec![user.clone()])
                .unwrap();
        assert_eq!(names(&dir_only), vec!["u.png"], "目录档不混入内置素材");

        // 组合：内置图片 + 自选目录 的并集
        let combo = super::wallpaper_list(
            WallpaperSource::Combo,
            Some(true),
            vec![user.clone()],
        )
        .unwrap();
        let mut got = names(&combo);
        got.sort();
        assert_eq!(got, vec!["b.webp", "u.png"], "组合应是两者并集");

        // 组合里去掉内置图片档 → b.webp 消失
        let combo_no_img =
            super::wallpaper_list(WallpaperSource::Combo, Some(false), vec![user]).unwrap();
        assert!(
            !names(&combo_no_img).contains(&"b.webp".to_string()),
            "取消勾选内置图片后不得出现 b.webp"
        );

        match prev {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }

    /// 退役回收必须只在**版本变化**时发生一次。
    /// 若每次启动都删，用户后来自己新建的 svgs/ 会被无声清空 —— 那是数据损失。
    #[test]
    fn legacy_svgs_dir_survives_same_version_reseed() {
        let _guard = crate::settings::tests::env_lock_public();
        let tmp = std::env::temp_dir().join(format!(
            "liquidio-legacy-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        std::fs::create_dir_all(tmp.join("liquidio")).unwrap();
        let prev = std::env::var("XDG_CONFIG_HOME").ok();
        std::env::set_var("XDG_CONFIG_HOME", &tmp);

        let bundle = tmp.join("bundle");
        std::fs::create_dir_all(bundle.join("images")).unwrap();
        std::fs::write(bundle.join("images").join("b.webp"), b"x").unwrap();

        // 第一次播种：版本戳写当前版本
        let _ = crate::settings::seed_bundled_wallpapers(&bundle);

        // 用户随后自己建了 svgs/ 放图（合法用途：老版本曾在 UI 暴露该目录）
        let svgs = tmp.join("liquidio/wallpapers/svgs");
        std::fs::create_dir_all(&svgs).unwrap();
        std::fs::write(svgs.join("mine.svg"), b"user").unwrap();

        // 同版本再播种：版本戳一致 → 直接短路，绝不能动用户的文件
        let n = crate::settings::seed_bundled_wallpapers(&bundle);
        assert_eq!(n, 0, "版本一致应跳过");
        assert!(
            svgs.join("mine.svg").is_file(),
            "同版本重播种不得删除用户自加的文件"
        );

        match prev {
            Some(v) => std::env::set_var("XDG_CONFIG_HOME", v),
            None => std::env::remove_var("XDG_CONFIG_HOME"),
        }
        let _ = std::fs::remove_dir_all(&tmp);
    }
}

#[tauri::command]
fn local_home() -> String {
    local::home_dir()
}

/// 读取用户选择的私钥文件内容（填入连接对话框的密钥文本框，随后自存到 profiles.json）。
/// 限制 256KB，避免误选大文件。
#[tauri::command]
fn read_key_file(path: String) -> Result<String> {
    let meta = std::fs::metadata(&path)?;
    if meta.len() > 256 * 1024 {
        return Err(Error::msg("文件过大，看起来不是私钥文件"));
    }
    Ok(std::fs::read_to_string(&path)?)
}

/// 读取 liossh --exec/--file/--stdin 写入的临时喂入文件，读完即删。
/// 限制 1MB；无论读取成功与否都尝试删除临时文件，避免残留。
#[tauri::command]
fn read_feed_file(path: String) -> Result<String> {
    let meta = std::fs::metadata(&path)?;
    if meta.len() > 1024 * 1024 {
        let _ = std::fs::remove_file(&path);
        return Err(Error::msg("喂入文件过大（上限 1MB）"));
    }
    let result = std::fs::read_to_string(&path);
    let _ = std::fs::remove_file(&path);
    Ok(result?)
}

/// 以 base64 读取任意文件内容（壁纸图片加载等场景使用）。
/// 限制 max_bytes（默认建议 10MB），返回 data: URL 格式的字符串。
#[tauri::command]
fn read_file_base64(path: String, max_bytes: u64) -> Result<String> {
    let meta = std::fs::metadata(&path)?;
    if meta.len() > max_bytes {
        return Err(Error::msg(format!(
            "文件过大（{}MB，上限 {}MB）",
            meta.len() / 1024 / 1024,
            max_bytes / 1024 / 1024
        )));
    }
    let data = std::fs::read(&path)?;
    Ok(base64::engine::general_purpose::STANDARD.encode(&data))
}

/// 用系统默认浏览器打开外部链接（终端里 Ctrl+单击 URL 触发）。
/// 仅放行 http/https，杜绝把任意字符串当命令参数注入到系统 opener。
#[tauri::command]
fn open_external(url: String) -> Result<()> {
    let lower = url.to_ascii_lowercase();
    if !(lower.starts_with("http://") || lower.starts_with("https://")) {
        return Err(Error::msg("仅支持打开 http/https 链接"));
    }
    open_with_system(&url)
}

/// 用系统默认应用打开本地文件（双击终端中的文件路径触发）。
/// 经下载缓存后打开的远程文件也走此命令。
fn open_with_system(path: &str) -> Result<()> {
    #[cfg(target_os = "linux")]
    {
        // xdg-open 是 freedesktop 标准分发器（GNOME/KDE/XFCE 等各桌面均会路由到默认应用），
        // 再以 gio open 兜底，覆盖个别缺 xdg-utils 但装了 glib 的环境。
        let attempts: [(&str, &[&str]); 2] = [("xdg-open", &[]), ("gio", &["open"])];
        let mut last = String::from("无可用打开器");
        for (bin, pre) in attempts {
            match std::process::Command::new(bin).args(pre).arg(path).spawn() {
                Ok(_) => return Ok(()),
                Err(e) => last = format!("{bin}: {e}"),
            }
        }
        return Err(Error::msg(format!("打开失败（xdg-open/gio 均不可用）: {last}")));
    }
    #[cfg(not(target_os = "linux"))]
    {
        #[cfg(target_os = "macos")]
        let mut cmd = {
            let mut c = std::process::Command::new("open");
            c.arg(path);
            c
        };
        #[cfg(target_os = "windows")]
        let mut cmd = {
            // start 是 cmd 内建命令；空标题占位 "" 避免带引号的路径被当成窗口标题
            let mut c = std::process::Command::new("cmd");
            c.args(["/C", "start", "", path]);
            c
        };
        cmd.spawn().map_err(|e| Error::msg(format!("打开失败: {e}")))?;
        Ok(())
    }
}

/// 用系统默认应用打开本地文件路径。
#[tauri::command]
fn open_path(path: String) -> Result<()> {
    if !std::path::Path::new(&path).exists() {
        return Err(Error::msg("文件不存在"));
    }
    open_with_system(&path)
}

/// 返回连接专属缓存目录（/tmp/liquidio_cache/<conn_id>），自动创建。
#[tauri::command]
async fn cache_dir(conn_id: String) -> Result<String> {
    let dir = std::env::temp_dir().join("liquidio_cache").join(&conn_id);
    tokio::fs::create_dir_all(&dir).await?;
    Ok(dir.to_string_lossy().into_owned())
}

// ---------- 应用入口 ----------

/// 从最大化还原：在后端直接获取屏幕尺寸并设置窗口大小，避免前端 IPC 竞态。
/// 按设置中的 restore_size 百分比计算，兜底 1280×820（与窗口初始配置一致）。
#[tauri::command]
async fn restore_window_size(app: tauri::AppHandle) -> Result<()> {
    let window = app.get_window("main").ok_or_else(|| Error::msg("主窗口不存在"))?;
    let settings = settings::load();
    let pct = (settings.restore_size.max(50).min(90)) as f64 / 100.0;

    let (mut lw, mut lh) = (1280.0_f64, 820.0_f64);
    if let Ok(Some(monitor)) = window.current_monitor() {
        let sf = monitor.scale_factor();
        let size = monitor.size();
        let mw = size.width as f64 / sf;
        let mh = size.height as f64 / sf;
        if mw >= 700.0 && mh >= 500.0 {
            lw = mw;
            lh = mh;
        }
    }

    let w = (lw * pct).round() as u32;
    let h = (lh * pct).round() as u32;
    window
        .set_size(tauri::LogicalSize::new(w, h))
        .map_err(|e| Error::msg(format!("设置窗口大小失败: {e}")))?;
    Ok(())
}

/// 自研窗口状态：保存/恢复窗口尺寸、位置与最大化状态（替代 tauri-plugin-window-state）。
///
/// 为什么自研：插件 restore 把 set_size→maximize→show 在窗口尚未映射时排队，窗口管理器把
/// 「最大化前几何」记录为排队中的中间值，拖拽标题栏（WM 标准行为=取消最大化并还原到该
/// 几何）时窗口塌缩成错乱尺寸。自研恢复在窗口几何稳定后再 maximize，「最大化前几何」即为
/// 稳定后的合法尺寸——「启动恢复最大化」体验与拖拽不塌缩两者兼得。
mod window_state {
    use serde_json::Value;
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
    use std::sync::Arc;
    use tauri::{Manager, PhysicalPosition, PhysicalSize, Window};

    const FILE: &str = ".window-state.json";

    /// 可信尺寸下限：短边小于此值的几何无法交互（标题栏与内容区均不可用），判为不可信。
    const MIN_SIDE: u64 = 100;

    /// 与其他持久化配置同目录（~/.config/liquidio/）：config_dir() 自带 create_dir_all，
    /// 全新安装也能落盘。此前用 app_config_dir()（~/.config/dev.liquidio.app/）时该目录
    /// 已无任何代码创建，写盘静默 ENOENT，导致新装系统「最大化后关闭仍不恢复」必现。
    fn state_path() -> Option<PathBuf> {
        crate::settings::config_dir().ok().map(|d| d.join(FILE))
    }

    /// 按设置中的 restore_size 百分比算出的物理尺寸；拿不到显示器信息时兜底 1280×820
    /// （与窗口初始配置一致）。
    fn size_by_settings(window: &Window) -> (u32, u32) {
        if let Ok(Some(monitor)) = window.current_monitor() {
            let s = monitor.size();
            if s.width > 0 && s.height > 0 {
                let pct = crate::settings::load().restore_size.clamp(50, 90) as f64 / 100.0;
                return (
                    (s.width as f64 * pct).round() as u32,
                    (s.height as f64 * pct).round() as u32,
                );
            }
        }
        (1280, 820)
    }

    /// 恢复窗口尺寸/位置；返回 true 表示需要恢复最大化（由调用方延迟探测执行）。
    /// 无历史状态（全新安装）时按 restore_size 设定稳定尺寸并同样尝试最大化——先给 WM
    /// 一个合法的「最大化前几何」，新装首次拖拽标题栏也不会塌缩。
    /// 尺寸小于交互下限或超过所有显示器并集边界（跨会话缩放错位）时回退为 restore_size
    /// 百分比；位置仅在可信（非退化读数）且目标点位于某个显示器内时恢复；位置不可用时
    /// 不写位置并强制尝试最大化——最大化几何由 WM 分配，是不依赖坐标也能保证可操作的落点。
    pub fn restore(window: &Window) -> bool {
        let saved = state_path()
            .and_then(|p| std::fs::read_to_string(p).ok())
            .and_then(|t| serde_json::from_str::<Value>(&t).ok())
            .and_then(|v| v.get("main").cloned());
        let Some(main) = saved else {
            let (w, h) = size_by_settings(window);
            let _ = window.set_size(PhysicalSize::new(w, h));
            return true;
        };

        let should_maximize = main.get("maximized").and_then(Value::as_bool) == Some(true);

        let (mut w, mut h) = (1280_u32, 820_u32);
        if let (Some(wv), Some(hv)) = (
            main.get("width").and_then(Value::as_u64),
            main.get("height").and_then(Value::as_u64),
        ) {
            if within_union(window, wv, hv) {
                w = wv.min(u32::MAX as u64) as u32;
                h = hv.min(u32::MAX as u64) as u32;
            } else {
                (w, h) = size_by_settings(window);
            }
        }
        // ①先定尺寸：它随后成为窗口管理器的「最大化前几何」(geometryRestore)
        let _ = window.set_size(PhysicalSize::new(w, h));

        // ②位置可信性优先于位置本身。(0,0) 在 Wayland 下是退化读数而非真实摆位：
        // tao 的 outer_position 只回读内部缓存，其初值取自 X11 专属的 root_origin，
        // 且缓存仅由 configure-event 更新（Wayland 不触发），故恒为 (0,0) 且返回 Ok。
        // 无边框窗口（decorations:false）唯一可拖的是 36px 标题栏，落在显示器原点
        // 即被桌面面板盖住 → 窗口存在却无法操作；该值还会污染 geometryRestore，使
        // 「拖标题栏取消最大化」「从最小化恢复」每次都回到这个不可操作位置。
        // 不可信时不写位置，交给窗口管理器放置，并强制走一次最大化——最大化几何由
        // 窗口管理器分配、天然避开面板，是不依赖 x/y 也能保证可用的落点。
        let pos = match (
            main.get("x").and_then(Value::as_i64),
            main.get("y").and_then(Value::as_i64),
        ) {
            (Some(x), Some(y)) if x != 0 || y != 0 => Some((x, y)),
            _ => None,
        };
        let placed = pos.filter(|(x, y)| on_screen(window, *x, *y));
        if let Some((x, y)) = placed {
            let _ = window.set_position(PhysicalPosition::new(x as i32, y as i32));
        }

        // ③尺寸与位置稳定后再由调用方延迟 maximize（顺序保持，保护 geometryRestore）
        should_maximize || placed.is_none()
    }

    /// 点 (x,y) 是否落在某个显示器内：换显示器布局后不把窗口甩出屏幕。
    /// 注意 available_monitors 在 tao/Linux 上返回的是整屏 geometry（无 work_area 概念），
    /// 面板遮挡无法在此表达，因此面板带内的贴边坐标仍可能被判可用——这是可接受的
    /// 宽松方向：误判「可用」只损失一次摆位，误判「不可用」会白丢一次最大化。
    fn on_screen(window: &Window, x: i64, y: i64) -> bool {
        window.available_monitors().is_ok_and(|monitors| {
            monitors.iter().any(|m| {
                let p = m.position();
                let s = m.size();
                x >= p.x as i64
                    && x < (p.x + s.width as i32) as i64
                    && y >= p.y as i64
                    && y < (p.y + s.height as i32) as i64
            })
        })
    }

    /// 窗口尺寸 (w,h) 是否在可信区间内：不小于交互下限，且不超过所有显示器并集边界
    /// （允许合法的多屏跨屏布局）。
    /// 拿不到显示器信息时判为不可信——没有基准就不放行未知尺寸，退回派生值；
    /// 读写两侧共用 window.scale_factor，百分比在本基准内自洽，无需额外换算。
    fn within_union(window: &Window, w: u64, h: u64) -> bool {
        if w < MIN_SIDE || h < MIN_SIDE {
            return false;
        }
        let Ok(monitors) = window.available_monitors() else {
            return false;
        };
        if monitors.is_empty() {
            return false;
        }
        let mut min_x = i32::MAX;
        let mut min_y = i32::MAX;
        let mut max_x = i32::MIN;
        let mut max_y = i32::MIN;
        for m in monitors {
            let p = m.position();
            let s = m.size();
            min_x = min_x.min(p.x);
            min_y = min_y.min(p.y);
            max_x = max_x.max(p.x + s.width as i32);
            max_y = max_y.max(p.y + s.height as i32);
        }
        let union_w = (max_x - min_x) as u64;
        let union_h = (max_y - min_y) as u64;
        union_w > 0 && w <= union_w && h <= union_h
    }

    /// 延迟恢复最大化：等窗口几何稳定（Resized 静默 300ms）后 maximize，
    /// 让 WM 把「最大化前几何」记录为稳定后的合法尺寸。2s 兜底覆盖
    /// 「恢复尺寸 == 初始尺寸、无 Resized 事件」的情况。done 保证只探测一轮。
    pub fn restore_maximize(window: &Window) {
        let done = Arc::new(AtomicBool::new(false));
        let gen = Arc::new(AtomicU32::new(0));
        let w = window.clone();
        let w1 = w.clone();
        let done1 = done.clone();
        let gen1 = gen.clone();
        w.on_window_event(move |event| {
            if !matches!(event, tauri::WindowEvent::Resized(_)) {
                return;
            }
            // 已恢复最大化后不再处理后续 resize（窗口生命周期内零开销）
            if done1.load(Ordering::SeqCst) {
                return;
            }
            let g = gen1.fetch_add(1, Ordering::SeqCst) + 1;
            let w = w1.clone();
            let gen = gen1.clone();
            let done = done1.clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_millis(300)).await;
                if gen.load(Ordering::SeqCst) != g {
                    return; // 期间尺寸继续变化，等待下一轮
                }
                if done.swap(true, Ordering::SeqCst) {
                    return;
                }
                probe_maximize(w).await;
            });
        });
        tauri::async_runtime::spawn(async move {
            tokio::time::sleep(std::time::Duration::from_millis(2000)).await;
            if done.swap(true, Ordering::SeqCst) {
                return;
            }
            probe_maximize(w).await;
        });
    }

    /// 下发 maximize 并回读校验窗口管理器是否真的接受了它，未接受则退避重试。
    /// Wayland 下 maximize 是需 compositor 确认的异步请求（tao 还要经 channel 转主线程、
    /// 拆成 3 个 idle 步骤执行），一次被吞即永久失败且无痕迹。成功即停——正常路径只多
    /// 一次原子读；全部失败则保持已设定的还原尺寸，不比不探测更差。
    async fn probe_maximize(window: Window) {
        const BACKOFF: [u64; 4] = [0, 200, 400, 800];
        for delay in BACKOFF {
            if delay > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(delay)).await;
            }
            let _ = window.maximize();
            // 请求跨线程投递 + compositor 往返，留一拍再回读
            tokio::time::sleep(std::time::Duration::from_millis(120)).await;
            if window.is_maximized().unwrap_or(false) {
                return;
            }
        }
        eprintln!("[window_state] maximize 请求未被窗口管理器接受，保持还原尺寸");
    }

    /// 保存窗口状态（应用退出时）。最大化时不覆盖尺寸/位置（保留上次普通尺寸，
    /// 还原后回到该尺寸），只更新 maximized=true。
    pub fn save(app: &tauri::AppHandle) {
        let Some(path) = state_path() else {
            return;
        };
        let Some(window) = app.get_window("main") else {
            return;
        };
        let Ok(maximized) = window.is_maximized() else {
            return;
        };

        let mut v: Value = std::fs::read_to_string(&path)
            .ok()
            .and_then(|t| serde_json::from_str(&t).ok())
            .unwrap_or_else(|| Value::Object(Default::default()));
        if v.get("main").is_none() {
            v["main"] = Value::Object(Default::default());
        }
        if let Some(main) = v.get_mut("main") {
            main["maximized"] = Value::Bool(maximized);
            if !maximized {
                if let Ok(size) = window.inner_size() {
                    main["width"] = Value::from(size.width);
                    main["height"] = Value::from(size.height);
                }
                // 退化读数不落盘：Wayland 下 outer_position 恒 (0,0)，写进文件等于把
                // 「标题栏被面板盖住」的不可操作位置持久化成下次启动的摆位。读侧同样
                // 拒绝 (0,0)，两侧语义一致——(0,0) 统一表示「未定位」。
                if let Ok(pos) = window.outer_position() {
                    if pos.x != 0 || pos.y != 0 {
                        main["x"] = Value::from(pos.x);
                        main["y"] = Value::from(pos.y);
                    }
                }
            }
        }
        // 写盘失败必须可见：原先的 `let _ =` 把 ENOENT（父目录不存在）静默吞掉，
        // 导致新装系统上「最大化存不下来」完全无从排查。目录现由 state_path →
        // config_dir() 保证存在，剩下的都是真实异常（权限/只读/磁盘满）。
        if let Ok(json) = serde_json::to_string_pretty(&v) {
            if let Err(e) = std::fs::write(&path, json) {
                eprintln!("[window_state] 状态写入失败 {}: {e}", path.display());
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        /// 回归锁：状态文件必须落在「与其余配置同目录、且写前一定已存在」的位置。
        /// v3.2.5 曾写往 app_config_dir()（已无任何代码创建该目录）并用 `let _ =` 吞掉
        /// ENOENT，导致全新安装上窗口状态永远存不下来——新装系统「最大化后关闭仍不恢复」。
        #[test]
        fn state_path_is_writable_on_fresh_install() {
            let path = state_path().expect("无法定位配置目录");
            let dir = path.parent().expect("状态文件必须有父目录");
            assert_eq!(
                dir,
                crate::settings::config_dir().unwrap().as_path(),
                "必须与其他持久化配置同目录（该目录由 config_dir 自建）"
            );
            assert!(dir.exists(), "写盘前父目录必须存在，否则 write 静默 ENOENT");
        }
    }
}

/// 渲染进程内存信息：RSS + 系统内存的一半（字节）。
/// WebProcess 的 PPid 是本 UI 进程，据此精确匹配当前实例（多实例并存时互不干扰）。
/// 前端定期采样，RSS 过高时提示用户（仅预警，WebKit 自杀机制已禁用）。
#[derive(serde::Serialize)]
struct WebProcessMem {
    rss: u64,
    /// WebKit 默认内存压力阈值（≈ 系统内存一半）；该自杀机制已禁用，仅作系统总量参考
    threshold: u64,
}

#[tauri::command]
fn webprocess_rss() -> WebProcessMem {
    let self_pid = std::process::id();
    let mut max_rss = 0u64;
    if let Ok(entries) = std::fs::read_dir("/proc") {
        for entry in entries.flatten() {
            let name = entry.file_name();
            if name.to_string_lossy().parse::<u32>().is_err() {
                continue;
            }
            let Ok(status) = std::fs::read_to_string(entry.path().join("status")) else {
                continue;
            };
            let mut is_web = false;
            let mut is_child = false;
            let mut rss_kb: Option<u64> = None;
            for line in status.lines() {
                if let Some(v) = line.strip_prefix("Name:") {
                    if v.trim().starts_with("WebKitWebProcess") {
                        is_web = true;
                    }
                } else if let Some(v) = line.strip_prefix("PPid:") {
                    if v.trim().parse::<u32>().ok() == Some(self_pid) {
                        is_child = true;
                    }
                } else if let Some(v) = line.strip_prefix("VmRSS:") {
                    rss_kb = v.trim().trim_end_matches("kB").trim().parse::<u64>().ok();
                }
            }
            if is_web && is_child {
                if let Some(kb) = rss_kb {
                    max_rss = max_rss.max(kb.saturating_mul(1024));
                }
            }
        }
    }
    // 仍按「系统内存一半」返回，仅供前端按总量分档预警（WebKit 自杀机制已禁用）
    let threshold = system_memory_kb().saturating_mul(1024) / 2;
    WebProcessMem { rss: max_rss, threshold }
}

/// 读取系统物理内存（MemTotal，单位 kB），失败返回 0。
fn system_memory_kb() -> u64 {
    if let Ok(s) = std::fs::read_to_string("/proc/meminfo") {
        for line in s.lines() {
            if let Some(rest) = line.strip_prefix("MemTotal:") {
                if let Ok(kb) = rest.trim().trim_end_matches("kB").trim().parse::<u64>() {
                    return kb;
                }
            }
        }
    }
    0
}

/// 顶栏系统占用：CPU 百分比 + 内存已用/总量（字节，不含可回收缓存，同 htop）。
///
/// **永不返回 Err**：这是装饰性信息，采样失败一律 ok=false 让前端隐藏。
/// 若这里返回 Err，前端的 await 会抛异常，一旦漏了 catch 就会打断整条轮询链。
///
/// 异步采样的实现集中在 `sysstat::sample_async`（spawn_blocking + blocking_lock），
/// 命令与契约测试共用同一份 —— 见该函数注释里「为什么必须 spawn_blocking」。
#[tauri::command]
async fn sys_stats(state: State<'_>) -> Result<sysstat::SysStats> {
    Ok(sysstat::sample_async(Arc::clone(&state.sysstat)).await)
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // 关闭 WebKitGTK 内存压力监控：其默认在 WebProcess RSS ≈ 系统内存一半时直接
    // 杀死渲染进程，导致窗口全透明假死、正常运行的子进程随应用重启被终止。
    // 关闭后不再有该人为上限，极端内存压力交由系统 OOM 兜底；前端采样预警保留。
    // 必须在创建 WebView 前设置，WebProcess 继承本进程环境变量。
    #[cfg(target_os = "linux")]
    std::env::set_var("WEBKIT_DISABLE_MEMORY_PRESSURE_MONITOR", "1");
    tauri::Builder::default()
        // Channel 消息投递修复（Linux/WebKitGTK）：tauri 默认把每条 Channel 消息拼成
        // 唯一的 JS 源码 eval，WebKitGTK 对唯一 eval 源的代码块不回收 → 长期会话
        // 堆膨胀卡死（实测 4 小时 40 万条、RSS 数 GB）。这里改用固定脚本 + GVariant
        // 参数（call_async_javascript_function）投递，脚本文本恒定、数据走参数。
        // 非 Linux 上 chan::intercept 恒返回 false，走 tauri 默认投递，行为不变。
        .channel_interceptor(chan::intercept)
        // wallpaper:// 协议：把配置域 wallpapers/ 映射为同源资源。
        //
        // 为什么必须自定义协议而不是 file://：
        //   内置 HTML 壁纸用 ES module + importmap 引 three.js，而 WebKitGTK 对
        //   file:// 下的模块脚本按跨域处理，直接拒载（P43 实测原文：
        //   "Cross-origin script load denied by Cross-Origin Resource Sharing policy"）。
        //   同一份文件走 http 则正常（P44 实测 three r181 + OrbitControls 均加载成功），
        //   证明是协议策略问题，不是路径问题。
        //
        // 作用域严格限制在 wallpapers/ 之内：解析后的真实路径必须仍在该目录下，
        // 否则 ../ 穿越就能读到 profiles.json（含密码）。
        .register_uri_scheme_protocol("wallpaper", |_ctx, request| {
            let url = request.uri().to_string();
            // wallpaper://localhost/<相对路径> 或 wallpaper:///<相对路径>
            let rel = url
                .trim_start_matches("wallpaper://")
                .splitn(2, '/')
                .nth(1)
                .unwrap_or("")
                .split(['?', '#'])
                .next()
                .unwrap_or("");
            let rel = percent_decode(rel);
            let deny = |msg: &str| {
                tauri::http::Response::builder()
                    .status(403)
                    .body(msg.as_bytes().to_vec())
                    .unwrap()
            };
            let root = match settings::wallpapers_dir() {
                Ok(d) => d,
                Err(_) => return deny("no wallpapers dir"),
            };
            let target = root.join(&rel);
            // 规范化后必须仍在 root 内（挡 ../ 穿越与符号链接逃逸）
            let (Ok(canon_root), Ok(canon_target)) =
                (root.canonicalize(), target.canonicalize())
            else {
                return deny("not found");
            };
            if !canon_target.starts_with(&canon_root) {
                return deny("out of scope");
            }
            let Ok(bytes) = std::fs::read(&canon_target) else {
                return deny("read failed");
            };
            let mime = match canon_target
                .extension()
                .and_then(|e| e.to_str())
                .unwrap_or("")
                .to_ascii_lowercase()
                .as_str()
            {
                "html" => "text/html; charset=utf-8",
                "js" | "mjs" => "text/javascript; charset=utf-8",
                "css" => "text/css; charset=utf-8",
                "json" => "application/json; charset=utf-8",
                "svg" => "image/svg+xml",
                "png" => "image/png",
                "jpg" | "jpeg" => "image/jpeg",
                "webp" => "image/webp",
                "wasm" => "application/wasm",
                _ => "application/octet-stream",
            };
            tauri::http::Response::builder()
                .status(200)
                .header("Content-Type", mime)
                // 同源即可，无需放开 CORS；模块脚本要求正确的 JS MIME（上面已给）
                .body(bytes)
                .unwrap()
        })
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(AppState {
            conns: Mutex::new(HashMap::new()),
            panes: Mutex::new(HashMap::new()),
            settings: Mutex::new(settings::load()),
            settings_mtime: Mutex::new(
                settings::settings_path().ok().and_then(|p| std::fs::metadata(&p).ok().and_then(|m| m.modified().ok()))
            ),
            profiles: Mutex::new(settings::load_profiles()),
            transfers: Mutex::new(HashMap::new()),
            slot: Mutex::new(None),
            sysstat: sysstat::shared(),
        })
        .setup(|app| {
            let window = app.get_window("main").expect("main window");

            // 内置素材播种：包内 wallpapers/{svgs,images}/ → 配置域 wallpapers/{svgs,images}/
            // （幂等；目标子目录已有素材则整档跳过，绝不覆盖用户自己的图）。
            // 必须在 settings::load() 之前完成 —— 内置来源默认就指向这两个目录，
            // 若此时还空着，首启画面就是纯色底，用户会以为壁纸坏了。
            {
                use tauri::Manager;
                if let Ok(res) = app.path().resource_dir() {
                    let bundled = res.join("wallpapers");
                    let n = crate::settings::seed_bundled_wallpapers(&bundled);
                    if n > 0 {
                        eprintln!("[wallpaper] 已播种 {n} 个内置素材");
                    }
                }
            }
            // 原生毛玻璃：macOS vibrancy；Linux 依赖合成器(KDE 等)对透明窗口的模糊规则，
            // 应用内另有 CSS backdrop 层保证可读性。
            // Windows 刻意不启用原生 acrylic：系统背景铺在整个 HWND 矩形上、不理解
            // 应用内 CSS 圆角 —— Win10（SWCA 丙烯酸）四角露出方形灰底，Win11（DWM
            // system backdrop）圆角半径与 CSS 不一致、留下一圈细灰边；且壁纸档的
            // 液态玻璃全部由 CSS backdrop-filter 在应用内采样，不依赖它。
            #[cfg(target_os = "macos")]
            let _ = window_vibrancy::apply_vibrancy(
                &window,
                window_vibrancy::NSVisualEffectMaterial::HudWindow,
                None,
                None,
            );

            // 恢复窗口尺寸/位置（自研，尺寸钳制到显示器并集内）；需要最大化时（上次退出为
            // 最大化，或全新安装无历史状态）在窗口几何稳定后探测恢复最大化——避免 WM 把
            // 「最大化前几何」记为恢复序列中间值导致拖拽标题栏塌缩，并回读校验请求是否被接受。
            // 无系统/WM 特定代码，仅 tauri 跨平台 API + serde_json。
            if window_state::restore(&window) {
                window_state::restore_maximize(&window);
            }
            // 关闭请求时保存窗口状态（此时窗口一定可用，能读到 is_maximized 等状态）；
            // 用户取消关闭（prevent_close）也无害——下次启动恢复当前状态。
            let app_handle = app.handle().clone();
            window.on_window_event(move |event| {
                if let tauri::WindowEvent::CloseRequested { .. } = event {
                    window_state::save(&app_handle);
                }
            });
            let _ = window;
            // WebProcess 崩溃自动恢复：渲染进程（WebKitWebProcess）承载全部前端 JS，
            // 异常崩溃会导致窗口全透明假死（内存压力自杀已禁用，此为兜底路径）。
            // 连接 web-process-terminated 信号（v2_20 起替代已弃用的 web-process-crashed），
            // 崩溃后自动 reload 恢复界面。
            #[cfg(target_os = "linux")]
            {
                use webkit2gtk::WebViewExt;
                if let Some(webview) = app.get_webview("main") {
                    let _ = webview.with_webview(|wv| {
                        let inner = wv.inner(); // webkit2gtk::WebView（引用计数句柄）
                        inner.connect_web_process_terminated(move |wv, _reason| {
                            // 延迟一帧执行 reload，避免在信号分发中直接重入
                            let wv = wv.clone();
                            glib::timeout_add_local_once(
                                std::time::Duration::from_millis(100),
                                move || {
                                    wv.reload();
                                },
                            );
                        });
                    });
                }
            }
            // 预览缓存清理：应用内后台任务（启动 30s 后首次、之后每 30 分钟），
            // 随应用退出自动结束。文件操作走 spawn_blocking，不占用异步执行器。
            tauri::async_runtime::spawn(async {
                tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                loop {
                    let _ = tokio::task::spawn_blocking(cache::sweep).await;
                    tokio::time::sleep(std::time::Duration::from_secs(30 * 60)).await;
                }
            });
            // Draining 兜底清扫：正常路径下阻碍归零会由 settle_conn 的调用点驱动，
            // 但边角时序（进入 Draining 时阻碍已为 0，之后再无任何事件）会让连接
            // 永久停在 Draining —— 不出表也不拆除，连接面板一直列着一条幽灵。
            // 周期取 30s：足够短到用户察觉不到残留，又足够长到不构成负担
            // （每次只是遍历个小表 + 各查两张表）。
            {
                let handle = app.handle().clone();
                tauri::async_runtime::spawn(async move {
                    loop {
                        tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                        let state = handle.state::<AppState>();
                        let _ = sweep_draining(&state).await;
                        // 纯增：无 pane 死连接的自愈/回收（与 sweep_draining 正交，不介入有 pane 连接）
                        let _ = sweep_zombie_conns(&handle, &state).await;
                    }
                });
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            settings_get,
            settings_set,
            profiles_list,
            profile_save,
            profile_delete,
            session_acquire,
            session_release,
            session_get,
            session_set,
            sidepanel_get,
            sidepanel_patch,
            minibrowser::mb_boot,
            minibrowser::mb_config_set,
            minibrowser::mb_list_add,
            minibrowser::mb_list_remove,
            minibrowser::mb_list_toggle,
            minibrowser::mb_lists_update,
            minibrowser::mb_filter_rebuild,
            minibrowser::mb_view_create,
            minibrowser::mb_view_navigate,
            minibrowser::mb_view_reload,
            minibrowser::mb_view_back,
            minibrowser::mb_view_forward,
            minibrowser::mb_view_bounds,
            minibrowser::mb_view_show,
            minibrowser::mb_view_hide,
            minibrowser::mb_view_focus,
            minibrowser::mb_view_close,
            minibrowser::mb_view_state,
            minibrowser::mb_site_meta,
            mbdata::mb_data_overview,
            mbdata::mb_data_clear,
            ssh_connect,
            ssh_disconnect,
            conn_has_transfers,
            conns_report,
            liossh_reply,
            conn_kill,
            conn_alive,
            pane_open,
            pane_open_local,
            pane_input,
            pane_resize,
            pane_close,
            pane_set_cwd,
            sftp_stat,
            sftp_list,
            sftp_preview,
            image_preview,
            sftp_download,
            sftp_upload,
            transfer_pause,
            transfer_resume,
            transfer_cancel,
            sftp_copy_remote,
            remote_home,
            remote_cwd,
            default_download_dir,
            list_fonts,
            reload_fonts,
            local_list,
            fs_mkdir,
            fs_rename,
            fs_remove,
            fs_chmod,
            fs_link,
            fs_touch,
            wallpaper_list,
            wallpaper_builtin_info,
            local_home,
            local_cwd,
            local_tab_info,
            read_key_file,
            read_feed_file,
            read_file_base64,
            open_external,
            open_path,
            cache_dir,
            restore_window_size,
            webprocess_rss,
            sys_stats,
            notes::notes_load,
            notes::notes_save,
            notes::notes_import_image,
            notes::notes_remove_image,
            photos::photos_get,
            photos::photos_set,
            photos::photos_list,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // 兜底：CloseRequested 未触发时（如 SIGTERM/进程被杀前的优雅退出）尝试保存。
            // 窗口可能已销毁，save 内部 get_webview_window 返回 None 时安全跳过。
            if let tauri::RunEvent::ExitRequested { .. } = event {
                window_state::save(app);
            }
        });
}
