//! The `channels` key: what the platforms say of the channels a show goes out to. Every few seconds, each channel the
//! spec names is read with `organisations.channels.stats.get`, signed as the device, which reads the platform
//! (Twitch's Helix) itself, so the connection's tokens never reach the agent; every interval, each channel's samples
//! are summarised and submitted about `channel:<channelId>` (core's sampler):
//!
//! ```text
//!   channel.live     whether the platform says the channel is live;
//!   channel.viewers  how many watch it, as the platform counts them, 0 while it is offline;
//!   channel.uptime   how long it has been live, by the platform's start time, only while it is.
//! ```
//!
//! The spec is the channels the show forwards to that have stats (crate::configuration). Nothing here needs OBS, so
//! the channels are read whether or not the `obs` key's OBS answers.
//!
//! A read that fails samples nothing: a gap, not zeroes. The platform counts viewers itself, so a channel reads as
//! live with its viewers whoever sends to it.

use std::sync::{Arc, OnceLock, Weak};
use std::time::Duration;

use conservationtv_agent_sdk::versions::system_spec_v3::{
    SystemChannels, SystemChannelsChannelsItem,
};
use conservationtv_schema::reports::metrics::channel;
use conservationtv_schema::reports::{SubjectKind, subject};
use conservationtv_studio_sdk::Client;
use conservationtv_studio_sdk::versions::organisations_channels_stats_get_v1::{
    StatGetV1Params, StatGetV1Response,
};
use ctv_agent_core::Ctx;
use ctv_agent_core::converge::{Cancel, Runtime};
use ctv_agent_core::reporting::{IntervalSamples, Monitor, SampledStatus, Sampler};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;

/// How often each channel is read. Twitch updates a stream's viewer count about once a minute, and each read is a
/// call to the studio API and one from it to Twitch, so more often than this learns nothing.
const SAMPLE_INTERVAL: Duration = Duration::from_secs(30);

/// How often each channel's summary is submitted: two reads, so slower than the rest of the agent reports, since a
/// read learns nothing new sooner.
const REPORT_INTERVAL: Duration = Duration::from_secs(60);

/// What the channels' reads add to their sampler's status.
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ChannelReads {
    /// How many channels are read.
    pub channels: usize,
    /// ISO 8601: when a channel was last read.
    pub last_read_at: Option<String>,
}

/// The key's status, as `system.get` serves it (`SystemChannelsRuntime`).
pub type ChannelStatsStatus = SampledStatus<ChannelReads>;

struct ChannelMonitor {
    studio: Client,
    channels: Mutex<Vec<SystemChannelsChannelsItem>>,
    sampler: OnceLock<Weak<Sampler<ChannelReads>>>,
}

/// The `channels` key's runtime.
pub struct ChannelStatsRuntime {
    monitor: Arc<ChannelMonitor>,
    sampler: Arc<Sampler<ChannelReads>>,
}

impl ChannelStatsRuntime {
    pub fn new(ctx: &Ctx) -> Self {
        let monitor = Arc::new(ChannelMonitor {
            studio: ctx.studio.clone(),
            channels: Mutex::new(Vec::new()),
            sampler: OnceLock::new(),
        });
        let sampler = Arc::new(Sampler::new(
            &ctx.reporter,
            monitor.clone(),
            ChannelReads::default(),
        ));
        let _ = monitor.sampler.set(Arc::downgrade(&sampler));
        Self { monitor, sampler }
    }

    /// Stop reading, and drop what was not submitted. Safe when it never started.
    fn teardown(&self) {
        self.monitor.channels.lock().clear();
        self.sampler.stop();
        self.sampler.update(|reads| reads.channels = 0);
    }
}

#[async_trait::async_trait]
impl Runtime for ChannelStatsRuntime {
    type Spec = SystemChannels;
    type Status = ChannelStatsStatus;

    fn status(&self) -> watch::Receiver<ChannelStatsStatus> {
        self.sampler.status()
    }

    /// Read the spec's channels from now on: the timer starts for some, and stops for none.
    async fn execute(&self, spec: SystemChannels, _cancel: Cancel) -> anyhow::Result<()> {
        let count = spec.channels.len();
        *self.monitor.channels.lock() = spec.channels;
        self.sampler.update(|reads| reads.channels = count);
        if count == 0 {
            self.teardown();
            return Ok(());
        }
        if !self.sampler.running() {
            self.sampler.start(SAMPLE_INTERVAL, REPORT_INTERVAL);
        }
        Ok(())
    }

    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.teardown();
        Ok(())
    }

    /// Stop the timer for good when the agent stops.
    async fn dispose(&self) {
        self.sampler.stop();
    }
}

impl Monitor for ChannelMonitor {
    /// Read each channel in turn into its interval: one that can't be read samples nothing this time.
    fn sample<'a>(&'a self, samples: &'a mut IntervalSamples) -> BoxFuture<'a, anyhow::Result<()>> {
        Box::pin(async move {
            let channels = self.channels.lock().clone();
            let sampler = self.sampler.get().and_then(Weak::upgrade);
            for item in channels {
                match self.read(&item).await {
                    Ok(stats) => {
                        sample_channel(
                            samples,
                            &subject(SubjectKind::Channel, &item.channel_id),
                            &stats,
                        );
                        if let Some(sampler) = &sampler {
                            sampler.update(|reads| {
                                reads.last_read_at = Some(observed_at(&stats).to_owned())
                            });
                        }
                    }
                    Err(error) => {
                        if let Some(sampler) = &sampler {
                            sampler.failed(format!("{error:#}"));
                        }
                    }
                }
            }
            Ok(())
        })
    }
}

impl ChannelMonitor {
    /// What the channel's platform says now, as the device.
    async fn read(&self, item: &SystemChannelsChannelsItem) -> anyhow::Result<StatGetV1Response> {
        let organisation = uuid::Uuid::parse_str(&item.organisation_id)?;
        let channel = uuid::Uuid::parse_str(&item.channel_id)?;
        let params = StatGetV1Params::new(organisation, channel);
        let organisations = self.studio.organisations();
        let channels = organisations.channels();
        let stats = channels.stats();
        let get = stats.get();
        Ok(get.v1(params).await?)
    }
}

/// When a read of a channel was taken (ISO 8601).
fn observed_at(stats: &StatGetV1Response) -> &str {
    match stats {
        StatGetV1Response::Variant0 { observed_at, .. }
        | StatGetV1Response::Variant1 { observed_at, .. } => observed_at,
    }
}

/// One read of a channel: live, its viewers (none while offline), and how long it has been live while it is.
fn sample_channel(samples: &mut IntervalSamples, subject: &str, stats: &StatGetV1Response) {
    let StatGetV1Response::Variant1 {
        observed_at,
        started_at,
        viewers,
        ..
    } = stats
    else {
        samples.add(subject, channel::LIVE, 0.0);
        samples.add(subject, channel::VIEWERS, 0.0);
        return;
    };
    samples.add(subject, channel::LIVE, 1.0);
    samples.add(subject, channel::VIEWERS, *viewers);
    let parse = |at: &str| chrono::DateTime::parse_from_rfc3339(at).ok();
    let (Some(observed), Some(started)) = (parse(observed_at), parse(started_at)) else {
        return;
    };
    let seconds = (observed - started).num_milliseconds() as f64 / 1000.0;
    samples.add(subject, channel::UPTIME, seconds.max(0.0));
}
