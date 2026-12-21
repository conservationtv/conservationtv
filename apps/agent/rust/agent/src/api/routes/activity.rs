//! `activity.events`: what the agent is doing, followed: what its binary stores are installing (core's `Downloads`,
//! which they report to), and its runtimes (`system.get`'s), together in each `activity` event, sent as either changes.

use std::time::Duration;

use axum::extract::State;
use axum::response::Response;
use ctv_agent_contract::types::activity::ActivitySnapshot;
use ctv_agent_contract::types::downloads::{Download, DownloadStage};
use ctv_agent_core::binaries::{self, DownloadStage as Stage, Downloads};
use futures_util::stream;
use http::HeaderMap;
use serde_json::Value;
use tokio::sync::watch;
use tokio::time::Instant;

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::event_stream::{ServerSentEvent, event_stream};
use crate::api::json;
use crate::api::routes::system;
use crate::api::versions::ACTIVITY_EVENTS;

/// The least time between two events: changes that come closer together are told together.
const EVERY: Duration = Duration::from_millis(250);

fn download(download: binaries::Download) -> Download {
    Download {
        name: download.name,
        version: download.version,
        stage: match download.stage {
            Stage::Downloading => DownloadStage::Downloading,
            Stage::Unpacking => DownloadStage::Unpacking,
            Stage::Checking => DownloadStage::Checking,
            Stage::Failed => DownloadStage::Failed,
        },
        received_bytes: download.received_bytes,
        total_bytes: download.total_bytes,
        started_at: download.started_at,
        error: download.error,
    }
}

/// `activity.events`: an `activity` event at once, then another each time the downloads or the runtimes change.
pub async fn events(
    State(state): State<ApiState>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    ACTIVITY_EVENTS.select(&headers)?;
    // Following first, so nothing that changes while the first event is made is missed.
    let following = Following {
        status: state.system.status(),
        changes: state.downloads.changes(),
        downloads: state.downloads,
        last: None,
        sent_at: None,
    };
    // Checked once before the stream starts, so a status the contract doesn't describe is a 500, not an empty stream.
    following.snapshot()?;
    let events = stream::unfold(following, |mut following| async move {
        let data = following.next().await?;
        Some((
            ServerSentEvent {
                event: "activity",
                data,
            },
            following,
        ))
    });
    Ok(event_stream(events))
}

/// What a follower is sent: the whole of what the agent is doing, at once, then as it changes, [`EVERY`] apart at
/// most, and never the same twice in a row.
struct Following {
    status: watch::Receiver<Value>,
    downloads: Downloads,
    changes: watch::Receiver<()>,
    /// The data last sent.
    last: Option<String>,
    sent_at: Option<Instant>,
}

impl Following {
    fn snapshot(&self) -> Result<ActivitySnapshot, ApiError> {
        let system = system::current(&self.status.borrow())?;
        let downloads = self.downloads.list().into_iter().map(download).collect();
        Ok(ActivitySnapshot { downloads, system })
    }

    /// The next event's data; none once the runtimes are gone, or say what the contract doesn't.
    async fn next(&mut self) -> Option<String> {
        loop {
            if let Some(sent_at) = self.sent_at {
                tokio::select! {
                    changed = self.status.changed() => changed.ok()?,
                    changed = self.changes.changed() => changed.ok()?,
                }
                tokio::time::sleep_until(sent_at + EVERY).await;
            }
            // Whatever changed until now is in this one.
            self.status.mark_unchanged();
            self.changes.mark_unchanged();
            let data = json::to_string(&self.snapshot().ok()?);
            if self.last.as_ref() == Some(&data) {
                continue;
            }
            self.sent_at = Some(Instant::now());
            self.last = Some(data.clone());
            return Some(data);
        }
    }
}
