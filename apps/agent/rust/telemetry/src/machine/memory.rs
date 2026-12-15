//! How much memory the machine can give programs without swapping: what each OS itself says is available, counting
//! the cache it would drop for them. Not the memory that is unused outright (free memory on macOS), which an OS keeps
//! low on purpose by filling it with cache: on a Mac that is well short of a hundredth of its memory, however little it
//! is under pressure.
//!
//!   - Linux: `MemAvailable` in /proc/meminfo, the kernel's estimate of it.
//!   - macOS: `kern.memorystatus_level`, the share of memory the kernel counts as free when it judges pressure, as
//!     `memory_pressure` reports it.
//!   - Windows: free memory, which is already the available physical memory there.
//!
//! When an OS's own figure can't be read, the free memory stands in.

use std::time::Duration;

/// Bytes of memory the machine can give programs without swapping, given its `total` and `free` memory.
pub async fn available_memory(total: u64, free: u64) -> u64 {
    let own = if cfg!(target_os = "linux") {
        linux_available().await
    } else if cfg!(target_os = "macos") {
        mac_available(total).await
    } else {
        Err(anyhow::anyhow!("no figure of its own"))
    };
    own.unwrap_or(free)
}

async fn linux_available() -> anyhow::Result<u64> {
    let meminfo = tokio::fs::read_to_string("/proc/meminfo").await?;
    for line in meminfo.lines() {
        let Some(rest) = line.strip_prefix("MemAvailable:") else {
            continue;
        };
        let Some(kilobytes) = rest.trim().strip_suffix(" kB") else {
            continue;
        };
        return Ok(kilobytes.trim().parse::<u64>()? * 1024);
    }
    anyhow::bail!("/proc/meminfo has no MemAvailable")
}

async fn mac_available(total: u64) -> anyhow::Result<u64> {
    let mut command = tokio::process::Command::new("sysctl");
    command
        .args(["-n", "kern.memorystatus_level"])
        .kill_on_drop(true);
    let output = tokio::time::timeout(Duration::from_secs(2), command.output()).await??;
    anyhow::ensure!(output.status.success(), "sysctl failed");
    let text = String::from_utf8_lossy(&output.stdout);
    let level: f64 = text.trim().parse()?;
    anyhow::ensure!(
        (0.0..=100.0).contains(&level),
        "kern.memorystatus_level is not a percentage: {text}"
    );
    Ok((total as f64 * level / 100.0).round() as u64)
}
