//! Machine metrics: on an interval, sample the machine the agent runs on and queue the samples for the agent's
//! reporter to send to the studio API as metrics about the agent's device. Each sample also finds the machine's
//! addresses ([`super::addresses`]), reported whenever they change.
//!
//! Each sample is queued as it is, a gauge, rather than summarised per interval as the other monitors' are, so this
//! runtime keeps its own timer rather than a sampler's: it shares only the agent's reporter.
//!
//! The machine's clock offset, as its time service says ([`super::clock`]), is asked at most every [`CLOCK_CHECK`],
//! since Windows asks its time server each time; it is submitted beside the sample it was asked with, where there is
//! one.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, Instant};

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_get_v3::{
    SystemMachineRuntime, SystemMachineRuntimeLatest, SystemMachineRuntimeLatestAddressesItem,
    SystemMachineRuntimeLatestDisk, SystemMachineRuntimeLatestMemory,
};
use conservationtv_agent_sdk::versions::system_spec_v3::SystemMachine;
use conservationtv_schema::reports::metrics::machine as metric;
use ctv_agent_core::reporting::{
    Dimensions, MetricPayload, MetricQueue, QueueListener, Submission, gauge,
};
use ctv_agent_core::{Cancel, Ctx, Runtime};
use parking_lot::Mutex;
use sysinfo::{Disks, Pid, ProcessesToUpdate, System};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use super::addresses::{AddressReporter, LanAddress, lan_addresses};
use super::clock::machine_clock_offset_ms;
use super::memory::available_memory;
use crate::now_iso;

/// How often the machine's clock offset is asked, at most.
pub const CLOCK_CHECK: Duration = Duration::from_secs(60);

/// The shortest interval a spec may sample at.
const MIN_INTERVAL_MS: f64 = 1_000.0;

/// A store's capacity and what is left of it, in bytes.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Capacity {
    pub total: u64,
    pub free: u64,
}

/// One sample of the machine. Byte counts are bytes; utilisation is a percentage of every core.
#[derive(Debug, Clone, PartialEq)]
pub struct MachineSample {
    /// ISO 8601.
    pub observed_at: String,
    /// Busy time across every core since the previous sample; none when there is nothing to compare.
    pub cpu_utilisation: Option<f64>,
    pub cpu_count: usize,
    /// The kernel's 1-minute load average. Its 5- and 15-minute averages are not reported: sampled every 15 seconds,
    /// this one is a record of load that longer windows can be computed from when it is read.
    pub load: f64,
    pub memory_total: u64,
    pub memory_free: u64,
    /// What the machine can give programs without swapping, counting the cache it would drop for them, as the OS
    /// judges it ([`super::memory`]). What to judge memory by: free memory is what is unused outright, which macOS keeps
    /// near nothing.
    pub memory_available: u64,
    /// The filesystem the agent's directory is on; none when it cannot be read.
    pub disk: Option<Capacity>,
    pub uptime_seconds: u64,
    /// The agent's own resident memory.
    pub agent_rss: u64,
    /// Where the machine can be reached on its network, the default route's first.
    pub addresses: Vec<LanAddress>,
}

impl MachineSample {
    /// The sample as the agent contract's status gives it.
    fn spoken(&self) -> SystemMachineRuntimeLatest {
        SystemMachineRuntimeLatest {
            addresses: self
                .addresses
                .iter()
                .map(|each| SystemMachineRuntimeLatestAddressesItem {
                    address: each.address.clone(),
                    interface: each.interface.clone(),
                    preferred: each.preferred,
                })
                .collect(),
            agent_rss: self.agent_rss as f64,
            cpu_count: self.cpu_count as f64,
            cpu_utilisation: self.cpu_utilisation,
            disk: self.disk.map(|disk| SystemMachineRuntimeLatestDisk {
                free: disk.free as f64,
                total: disk.total as f64,
            }),
            load: self.load,
            memory: SystemMachineRuntimeLatestMemory {
                available: self.memory_available as f64,
                free: self.memory_free as f64,
                total: self.memory_total as f64,
            },
            observed_at: self.observed_at.clone(),
            uptime_seconds: self.uptime_seconds as f64,
        }
    }

    /// The sample's metrics, as the studio API takes them.
    fn metrics(&self) -> Vec<MetricPayload> {
        let none = Dimensions::new;
        let window = Dimensions::from([("window".to_owned(), "1m".to_owned())]);
        let mut metrics = vec![
            gauge(metric::CPU_COUNT, self.cpu_count as f64, none()),
            gauge(metric::LOAD, self.load, window),
            gauge(metric::MEMORY_TOTAL, self.memory_total as f64, none()),
            gauge(
                metric::MEMORY_AVAILABLE,
                self.memory_available as f64,
                none(),
            ),
            gauge(metric::UPTIME, self.uptime_seconds as f64, none()),
            gauge(metric::AGENT_MEMORY, self.agent_rss as f64, none()),
        ];
        if let Some(utilisation) = self.cpu_utilisation {
            metrics.push(gauge(metric::CPU_UTILISATION, utilisation, none()));
        }
        if let Some(disk) = self.disk {
            metrics.push(gauge(metric::DISK_TOTAL, disk.total as f64, none()));
            metrics.push(gauge(metric::DISK_FREE, disk.free as f64, none()));
        }
        metrics
    }
}

const STOPPED: SystemMachineRuntime = SystemMachineRuntime {
    interval_ms: None,
    last_error: None,
    last_submitted_at: None,
    latest: None,
    pending: 0.0,
    running: false,
    subject_id: None,
    submitted: 0.0,
};

/// The filesystem `directory` is on: the disk mounted deepest above it.
fn disk_usage(directory: &Path) -> Option<Capacity> {
    let directory = std::fs::canonicalize(directory).ok()?;
    let disks = Disks::new_with_refreshed_list();
    disks
        .list()
        .iter()
        .filter(|disk| directory.starts_with(disk.mount_point()))
        .max_by_key(|disk| disk.mount_point().as_os_str().len())
        .map(|disk| Capacity {
            total: disk.total_space(),
            free: disk.available_space(),
        })
}

/// What the runtime and its timer share.
struct Shared {
    ctx: Ctx,
    queue: MetricQueue,
    addresses: AddressReporter,
    status: watch::Sender<SystemMachineRuntime>,
    /// When the clock's offset was last asked.
    clock_asked_at: Mutex<Option<Instant>>,
}

impl Shared {
    /// Changes the status, with the device it is about and what is pending as they are now.
    fn update(&self, change: impl FnOnce(&mut SystemMachineRuntime)) {
        let subject_id = self.ctx.reporter.subject_id();
        let pending = self.queue.queued() as f64;
        self.status.send_modify(|status| {
            change(status);
            status.subject_id = subject_id;
            status.pending = pending;
        });
    }

    /// The clock's offset in milliseconds, when it was not asked in the last [`CLOCK_CHECK`] and the machine says.
    async fn clock_offset(&self) -> Option<f64> {
        {
            let mut asked = self.clock_asked_at.lock();
            if asked.is_some_and(|at| at.elapsed() < CLOCK_CHECK) {
                return None;
            }
            *asked = Some(Instant::now());
        }
        machine_clock_offset_ms().await
    }

    /// Samples the machine with `system`, whose CPU usage was last refreshed at the previous sample.
    async fn sample(
        &self,
        system: System,
        directory: PathBuf,
    ) -> anyhow::Result<(System, MachineSample)> {
        let (system, sample) = tokio::task::spawn_blocking(move || {
            let mut system = system;
            system.refresh_cpu_usage();
            system.refresh_memory();
            let pid = Pid::from_u32(std::process::id());
            system.refresh_processes(ProcessesToUpdate::Some(&[pid]), false);
            let utilisation = f64::from(system.global_cpu_usage());
            let sample = MachineSample {
                observed_at: now_iso(),
                cpu_utilisation: utilisation.is_finite().then_some(utilisation),
                cpu_count: std::thread::available_parallelism().map_or(1, usize::from),
                load: System::load_average().one,
                memory_total: system.total_memory(),
                memory_free: system.free_memory(),
                memory_available: 0,
                disk: disk_usage(&directory),
                uptime_seconds: System::uptime(),
                agent_rss: system.process(pid).map_or(0, sysinfo::Process::memory),
                addresses: lan_addresses(),
            };
            (system, sample)
        })
        .await?;
        let mut sample = sample;
        sample.memory_available = available_memory(sample.memory_total, sample.memory_free).await;
        Ok((system, sample))
    }

    /// Samples, queues the sample's metrics, and submits the addresses.
    async fn tick(&self, system: System) -> System {
        let directory = self.ctx.config.directory.clone();
        let (system, sample) = match self.sample(system, directory).await {
            Ok(sampled) => sampled,
            Err(error) => {
                self.update(|status| status.last_error = Some(format!("{error:#}")));
                return System::new();
            }
        };
        let clock = self.clock_offset().await;
        let mut metrics = sample.metrics();
        if let Some(clock) = clock {
            metrics.push(gauge(metric::CLOCK_OFFSET, clock, Dimensions::new()));
        }
        self.queue.queue(sample.observed_at.clone(), metrics, None);
        let latest = sample.spoken();
        self.update(|status| status.latest = Some(latest));
        self.submit(&sample.addresses).await;
        system
    }

    /// Submits the addresses if they changed, tried again next tick if that fails.
    async fn submit(&self, addresses: &[LanAddress]) {
        if let Err(error) = self.addresses.submit(&self.ctx.studio, addresses).await {
            self.update(|status| status.last_error = Some(format!("{error:#}")));
        }
    }
}

/// What became of the samples' metrics, which the reporter sends with everything else.
impl QueueListener for Shared {
    fn accepted(&self, submission: &Submission) {
        self.update(|status| {
            status.submitted += submission.accepted as f64;
            status.last_submitted_at = Some(submission.submitted_at.clone());
            status.last_error = None;
        });
    }

    fn failed(&self, reason: &str) {
        self.update(|status| status.last_error = Some(reason.to_owned()));
    }
}

/// Samples the machine on an interval, and submits each sample to the studio API as metrics about the agent's device.
pub struct MachineRuntime {
    shared: Arc<Shared>,
    timer: Mutex<Option<JoinHandle<()>>>,
}

impl MachineRuntime {
    pub fn new(ctx: &Ctx) -> Self {
        let (status, _) = watch::channel(STOPPED);
        let shared = Shared {
            ctx: ctx.clone(),
            queue: ctx.reporter.queue(),
            addresses: AddressReporter::new(),
            status,
            clock_asked_at: Mutex::new(None),
        };
        let shared = Arc::new(shared);
        let listener: Arc<dyn QueueListener> = shared.clone();
        let listener: Weak<dyn QueueListener> = Arc::downgrade(&listener);
        shared.queue.listen(listener);
        Self {
            shared,
            timer: Mutex::new(None),
        }
    }

    fn clear(&self) {
        if let Some(timer) = self.timer.lock().take() {
            timer.abort();
        }
    }
}

#[async_trait]
impl Runtime for MachineRuntime {
    type Spec = SystemMachine;
    type Status = SystemMachineRuntime;

    fn status(&self) -> watch::Receiver<SystemMachineRuntime> {
        self.shared.status.subscribe()
    }

    /// Sample at the spec's interval from now on. Accepted as soon as the timer is set; the studio API is asked later.
    async fn execute(&self, spec: SystemMachine, _cancel: Cancel) -> anyhow::Result<()> {
        anyhow::ensure!(
            spec.interval_ms.is_finite()
                && spec.interval_ms >= MIN_INTERVAL_MS
                && spec.interval_ms.fract() == 0.0,
            "The machine's interval must be a whole number of milliseconds, at least {MIN_INTERVAL_MS}"
        );
        self.clear();
        let interval = Duration::from_millis(spec.interval_ms as u64);
        self.shared.update(|status| {
            status.running = true;
            status.interval_ms = Some(spec.interval_ms);
        });
        let shared = self.shared.clone();
        let timer = tokio::spawn(async move {
            // The CPU's usage is measured from now: the first tick has something to compare.
            let mut system = System::new();
            system.refresh_cpu_usage();
            let mut ticks =
                tokio::time::interval_at(tokio::time::Instant::now() + interval, interval);
            // A slow submission skips the ticks it overlaps rather than piling up.
            ticks.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
            loop {
                ticks.tick().await;
                system = shared.tick(system).await;
            }
        });
        *self.timer.lock() = Some(timer);
        Ok(())
    }

    /// Stop sampling, and drop what was not submitted. Safe when it never started.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.clear();
        self.shared.queue.clear();
        self.shared.addresses.clear();
        self.shared.update(|status| {
            status.running = false;
            status.interval_ms = None;
        });
        Ok(())
    }

    /// Stop the timer for good when the agent stops; not a removal, so the status is left as it was.
    async fn dispose(&self) {
        self.clear();
    }
}

impl Drop for MachineRuntime {
    fn drop(&mut self) {
        self.clear();
    }
}
