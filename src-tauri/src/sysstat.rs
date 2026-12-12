//! 系统占用采样（顶栏 CPU / 内存显示）。
//!
//! ## 口径：与 htop 一致，**不含可回收缓存**
//! `sysinfo::System::used_memory()` 各平台实现（已核对源码）：
//!   · Linux   = MemTotal − MemAvailable（扣掉可回收的 page cache）
//!   · Windows = TotalPhys − AvailPhys（GlobalMemoryStatusEx）
//!   · macOS   = internal − purgeable + wire + compressor（同活动监视器）
//! 三者都是「真实占用」，但**互不可比**，这是平台语义差异而非缺陷。
//!
//! ## 三条硬约束
//! 1. **实例必须长期持有**：CPU 占用是两次采样之差，每次新建 System
//!    永远拿不到有效值（首次采样必然无意义）。故实例放 AppState。
//! 2. **200ms 最小采样间隔**：三平台的 MINIMUM_CPU_UPDATE_INTERVAL 都是 200ms，
//!    间隔不足时 sysinfo 内部直接返回上次值。调用方按 ≥1s 轮询即可。
//! 3. **失败只降级、绝不 panic**：这是装饰性信息，采样失败/平台不支持
//!    一律返回 ok=false，让前端隐藏该节点。任何异常都不得影响终端功能。

use std::sync::Arc;
use sysinfo::{CpuRefreshKind, MemoryRefreshKind, RefreshKind, System};
use tokio::sync::Mutex;

/// 一次采样结果。`ok=false` 时前端不显示，其余字段无意义。
#[derive(serde::Serialize, Clone, Copy, Debug)]
#[serde(rename_all = "camelCase")]
pub struct SysStats {
    /// 全局 CPU 占用百分比 0–100（已钳制）。首轮采样前为 0 且 cpu_ready=false。
    pub cpu: f32,
    /// CPU 是否已可用：首次 refresh 的差值无意义，需第二轮才出数。
    pub cpu_ready: bool,
    /// 已用物理内存（字节，不含可回收缓存）
    pub mem_used: u64,
    /// 物理内存总量（字节）；0 表示取不到，前端不得做除法
    pub mem_total: u64,
    /// 本次采样是否成功。false = 平台不支持或初始化失败，前端隐藏显示。
    pub ok: bool,
}

impl SysStats {
    /// 采样不可用时的空结果。刻意不是 Err —— 调用方无需处理错误分支。
    pub const UNAVAILABLE: SysStats = SysStats {
        cpu: 0.0,
        cpu_ready: false,
        mem_used: 0,
        mem_total: 0,
        ok: false,
    };
}

/// 采样器：持有 System 实例与「是否已完成首轮」标记。
///
/// 用 Option 包 System 而不是直接持有：初始化可能失败（不受支持的平台），
/// 失败后保持 None，后续每次采样直接返回 UNAVAILABLE，不反复重试初始化。
pub struct Sampler {
    sys: Option<System>,
    /// 已完成至少一次 refresh_cpu_usage。false 时 cpu 字段无意义。
    primed: bool,
    /// 最近一次 sample() 实际执行的线程 id。仅供契约测试断言
    /// 「采样发生在 spawn_blocking 线程而非 async 调用线程」，生产路径不读。
    #[cfg(test)]
    last_thread: Option<std::thread::ThreadId>,
}

impl Default for Sampler {
    fn default() -> Self {
        Self::new()
    }
}

impl Sampler {
    /// 尝试初始化。只刷 CPU 占用 + RAM，不碰进程/磁盘/网络/温度 ——
    /// 那些是 sysinfo 里最贵的部分（要遍历 /proc 或调 WMI），本功能一概不需要。
    pub fn new() -> Self {
        let sys = System::new_with_specifics(
            RefreshKind::nothing()
                .with_cpu(CpuRefreshKind::nothing().with_usage())
                .with_memory(MemoryRefreshKind::nothing().with_ram()),
        )
        .ok();
        Sampler {
            sys,
            primed: false,
            #[cfg(test)]
            last_thread: None,
        }
    }

    /// 采一次。任何内部异常都收敛为 UNAVAILABLE，不向上抛错。
    pub fn sample(&mut self) -> SysStats {
        #[cfg(test)]
        {
            self.last_thread = Some(std::thread::current().id());
        }
        let Some(sys) = self.sys.as_mut() else {
            return SysStats::UNAVAILABLE;
        };

        // 首轮：CPU 差值无意义，只取内存；标记 primed 供下一轮出 CPU。
        // ⚠ 必须在 refresh 之前记录 was_primed：refresh 后 primed 已置真，
        //   若读新值会把首轮那个无意义的 CPU 值当成有效值显示出去。
        let was_primed = self.primed;
        sys.refresh_cpu_usage();
        sys.refresh_memory_specifics(MemoryRefreshKind::nothing().with_ram());
        self.primed = true;

        let total = sys.total_memory();
        if total == 0 {
            // 取不到总量：百分比无从计算，整个显示降级（宁可不显示也不显示错的）
            return SysStats::UNAVAILABLE;
        }
        let used = sys.used_memory().min(total);
        let cpu = sys.global_cpu_usage();
        // NaN/Inf 会让前端 toFixed 出 "NaN"，这里一并挡掉
        let cpu = if cpu.is_finite() { cpu.clamp(0.0, 100.0) } else { 0.0 };

        SysStats { cpu, cpu_ready: was_primed, mem_used: used, mem_total: total, ok: true }
    }
}

/// 采样句柄：长期持有的采样器，用 Arc 包以便移入 spawn_blocking 的 'static 闭包。
/// AppState 与命令、测试共用此类型，保证「异步采样」的实现只有一份。
pub type SharedSampler = Arc<Mutex<Sampler>>;

/// 构造一个共享采样器。AppState 初始化用它。
pub fn shared() -> SharedSampler {
    Arc::new(Mutex::new(Sampler::new()))
}

/// **异步**采样：把阻塞的 `Sampler::sample` 搬进 spawn_blocking 专用线程池。
///
/// 这是 `sys_stats` 命令与契约测试**共用**的唯一实现 —— 命令不再内联
/// spawn_blocking，否则测试只能验证一份同构副本，无法守护真实命令路径。
///
/// ⚠ 为什么必须 spawn_blocking：`sample()` 是同步阻塞的（读 /proc 或调系统
///   API），直接在 async worker 上跑会占住 Tokio 线程，连累 SSH/PTY I/O。
/// ⚠ 闭包内用 `blocking_lock()`：我们已在阻塞线程池里，阻塞等待是正确的；
///   绝不能在 async fn 里直接调 blocking_lock（会 panic）。
/// ⚠ JoinError（任务 panic/取消）收敛为 UNAVAILABLE，不向上抛 —— 采样失败
///   不得影响任何其它功能。
pub async fn sample_async(sampler: SharedSampler) -> SysStats {
    tauri::async_runtime::spawn_blocking(move || sampler.blocking_lock().sample())
        .await
        .unwrap_or(SysStats::UNAVAILABLE)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 空结果的契约：ok=false 且所有数值为 0，前端据此隐藏。
    #[test]
    fn unavailable_is_all_zero_and_not_ok() {
        let s = SysStats::UNAVAILABLE;
        assert!(!s.ok);
        assert_eq!(s.mem_total, 0);
        assert_eq!(s.mem_used, 0);
        assert!(!s.cpu_ready);
    }

    /// 首轮 CPU 必须标记为「未就绪」——否则会把无意义的首次差值显示给用户。
    /// 第二轮起才允许出数。这是 sysinfo 的差值语义决定的，不是可选优化。
    #[test]
    fn first_sample_marks_cpu_not_ready() {
        let mut s = Sampler::new();
        let a = s.sample();
        if !a.ok {
            // 不受支持的平台：降级路径本身也要成立
            assert_eq!(a.mem_total, 0);
            return;
        }
        assert!(!a.cpu_ready, "首轮 CPU 不得标为就绪");
        assert!(a.mem_total > 0, "受支持平台应能取到内存总量");
        assert!(a.mem_used <= a.mem_total, "已用内存不得超过总量");

        std::thread::sleep(sysinfo::MINIMUM_CPU_UPDATE_INTERVAL);
        let b = s.sample();
        assert!(b.ok);
        assert!(b.cpu_ready, "第二轮起 CPU 应就绪");
        assert!((0.0..=100.0).contains(&b.cpu), "CPU 必须钳在 0–100，实际 {}", b.cpu);
    }

    /// 连续采样不得 panic，且内存总量稳定（它是硬件常量）。
    #[test]
    fn repeated_sampling_is_stable() {
        let mut s = Sampler::new();
        let first = s.sample();
        if !first.ok {
            return;
        }
        for _ in 0..3 {
            let x = s.sample();
            assert!(x.ok);
            assert_eq!(x.mem_total, first.mem_total, "内存总量不应在采样间变化");
        }
    }

    /// 【契约·确定性】真实命令路径 `sample_async` 的 sample() 必须执行在
    /// **与 async 调用者不同的线程**上（即 spawn_blocking 线程）。
    ///
    /// 这是最硬的判据：不依赖调度时序。current_thread 运行时下 async 调用者
    /// 固定在测试线程；sample_async 内部 spawn_blocking 必在别的线程跑 sample()。
    /// 通过 Sampler 记录的 last_thread 直接比对 —— 若有人把命令改回
    /// `sampler.lock().await.sample()`（在 async 线程同步执行），last_thread
    /// 会等于 caller，本测试立即失败。
    #[tokio::test(flavor = "current_thread")]
    async fn sample_async_executes_on_a_different_thread() {
        let caller = std::thread::current().id();
        let sampler = shared();

        let s = sample_async(Arc::clone(&sampler)).await;
        // 受支持平台应产出有效结果；不受支持平台 ok=false 也允许（线程仍被记录）
        let _ = s;

        let recorded = sampler.lock().await.last_thread;
        assert!(recorded.is_some(), "sample() 应已执行并记录线程");
        assert_ne!(
            recorded.unwrap(),
            caller,
            "sample() 执行在 async 调用线程上 —— 说明没走 spawn_blocking，阻塞了运行时"
        );
    }
}
