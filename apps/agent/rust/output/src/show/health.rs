//! Whether the renderer draws the show as the show's object last sent it, layer by layer. Each layer's stream says
//! which revision of it arrived (`received`), and its target which it drew (`settled`): a layer whose drawn revision
//! is older than the one received is behind, and once it has been for longer than a change takes to draw
//! ([`BEHIND_GRACE`]), the programme is showing an old version of the show, which the `show` key reports as its
//! `behind` phase, logs, and the programme's reports carry (crate::program::metrics).
//!
//! Revisions are the show's object's, which only go up, so a layer is judged by the newest revision received, never
//! by whether its target is still working on one: a target that says it settled while drawing an older revision than
//! arrived is behind all the same.

use std::collections::BTreeMap;
use std::time::{Duration, Instant};

/// How long a layer may draw an older revision than received before it is behind: far longer than any change takes
/// to draw, a camera's first frames included.
pub const BEHIND_GRACE: Duration = Duration::from_secs(30);

/// One layer, as far as being behind goes.
#[derive(Debug, Default)]
struct Track {
    /// The newest revision received.
    received: Option<i64>,
    /// Since when it has drawn an older revision than received: when, and the same as ISO 8601.
    behind_since: Option<(Instant, String)>,
    /// Whether that has been reported, so it is reported once, and its end too.
    reported: bool,
}

/// One layer as judged now.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Judgement {
    pub received: Option<i64>,
    /// Since when (ISO 8601) it has drawn an older revision than received, while it has.
    pub behind_since: Option<String>,
    /// Whether it has done so for longer than [`BEHIND_GRACE`].
    pub behind: bool,
    /// Whether it has just become behind, or just stopped being: to be told once each way.
    pub turned: Option<Turn>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Turn {
    Behind,
    CaughtUp,
}

fn now_iso() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

/// Every layer followed, by its ID.
#[derive(Debug, Default)]
pub struct LayersHealth {
    layers: BTreeMap<String, Track>,
}

impl LayersHealth {
    /// Layer `id`'s stream delivered `revision`.
    pub fn received(&mut self, id: &str, revision: i64) {
        self.layers.entry(id.to_owned()).or_default().received = Some(revision);
    }

    /// Forgets every layer but `ids`: those no longer followed.
    pub fn keep(&mut self, ids: &[&str]) {
        self.layers.retain(|id, _| ids.contains(&id.as_str()));
    }

    pub fn clear(&mut self) {
        self.layers.clear();
    }

    /// Layer `id`, whose target drew `settled`, as of `now`.
    pub fn judge(&mut self, id: &str, settled: Option<i64>, now: Instant) -> Judgement {
        let track = self.layers.entry(id.to_owned()).or_default();
        let trailing = track
            .received
            .is_some_and(|received| settled.is_none_or(|settled| settled < received));
        if !trailing {
            track.behind_since = None;
        } else if track.behind_since.is_none() {
            track.behind_since = Some((now, now_iso()));
        }
        let behind = track
            .behind_since
            .as_ref()
            .is_some_and(|(since, _)| now.duration_since(*since) >= BEHIND_GRACE);
        let turned = match (behind, track.reported) {
            (true, false) => Some(Turn::Behind),
            (false, true) => Some(Turn::CaughtUp),
            _ => None,
        };
        track.reported = behind;
        Judgement {
            received: track.received,
            behind_since: track.behind_since.as_ref().map(|(_, iso)| iso.clone()),
            behind,
            turned,
        }
    }
}
