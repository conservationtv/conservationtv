//! Whether a camera's clock is trusted (clock.ts): whether the agent's MediaMTX passes on the camera's own capture
//! times (`useAbsoluteTimestamp` on its paths, the gateway's config) rather than stamping frames as they reach it. A
//! camera with no NTP is common, and one hours out would publish a catalog clock (`sync.clock`) hours out, so a camera
//! is trusted only once its clock has agreed with the agent's for a while, as its sender reports say (rtsp.rs,
//! `read_camera_clock`, read by the probes in probes.rs).
//!
//! A changed flag rewrites the camera's paths, which restarts their publishers, so trust is sticky: a camera is trusted
//! once it has been within `CLOCK_TRUSTED_WITHIN_MS` for `CLOCK_TRUSTED_AFTER_MS` running, and only stops being trusted
//! once it has been beyond `CLOCK_UNTRUSTED_BEYOND_MS` for `CLOCK_UNTRUSTED_AFTER_MS` running. In between it stays as it
//! was, so a camera at the line never flaps.

use std::collections::{BTreeSet, HashMap};

use parking_lot::Mutex;
use tokio::sync::watch;
use url::Url;

/// A camera's own capture times are passed on only while its clock agrees with the agent's: within this, for this
/// long.
pub const CLOCK_TRUSTED_WITHIN_MS: f64 = 150.0;
pub const CLOCK_TRUSTED_AFTER_MS: i64 = 10 * 60_000;
/// A trusted camera stops being trusted only once its clock has been this far out, for this long.
pub const CLOCK_UNTRUSTED_BEYOND_MS: f64 = 500.0;
pub const CLOCK_UNTRUSTED_AFTER_MS: i64 = 60_000;

/// Where a camera's clock trust is: trusted or not, and since when the readings have pointed the other way.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct ClockTrust {
    pub trusted: bool,
    /// Epoch milliseconds since which every reading has pointed the other way (within, when not trusted; beyond, when
    /// trusted); `None` while the last did not.
    pub turning_since: Option<i64>,
}

const UNTRUSTED: ClockTrust = ClockTrust {
    trusted: false,
    turning_since: None,
};

/// The camera's trust after a reading of its clock's offset taken `at` (epoch milliseconds), or after a probe that read
/// none (`None`). An untrusted camera's readings must run on unbroken to trust it: one missing starts it again. A
/// trusted camera's missing one changes nothing, as its paths would otherwise restart whenever a report was late.
pub fn next_clock_trust(trust: ClockTrust, offset_ms: Option<f64>, at: i64) -> ClockTrust {
    if !trust.trusted {
        // Untrusted: a reading within the line extends the run (or starts it), anything else ends it.
        if !offset_ms.is_some_and(|offset| offset.abs() <= CLOCK_TRUSTED_WITHIN_MS) {
            return UNTRUSTED;
        }
        let since = trust.turning_since.unwrap_or(at);
        if at - since >= CLOCK_TRUSTED_AFTER_MS {
            return ClockTrust {
                trusted: true,
                turning_since: None,
            };
        }
        return ClockTrust {
            trusted: false,
            turning_since: Some(since),
        };
    }
    let Some(offset) = offset_ms else {
        return trust;
    };
    if offset.abs() <= CLOCK_UNTRUSTED_BEYOND_MS {
        return ClockTrust {
            trusted: true,
            turning_since: None,
        };
    }
    let since = trust.turning_since.unwrap_or(at);
    if at - since >= CLOCK_UNTRUSTED_AFTER_MS {
        return UNTRUSTED;
    }
    ClockTrust {
        trusted: true,
        turning_since: Some(since),
    }
}

/// The RTSP port a URL without one is reached on, by its scheme.
fn default_port(scheme: &str) -> &'static str {
    match scheme {
        "rtsp" => "554",
        "rtsps" => "322",
        _ => "",
    }
}

/// The camera a URL reaches, as `host:port`: what its clock is known by. The probe's URL and each of the camera's
/// streams' are on the same host, whatever their paths and credentials. `None` for a URL that isn't one.
pub fn camera_host_of(url: &str) -> Option<String> {
    let parsed = Url::parse(url).ok()?;
    let host = parsed.host_str().unwrap_or("");
    let port = parsed
        .port()
        .map(|port| port.to_string())
        .unwrap_or_else(|| default_port(parsed.scheme()).to_owned());
    Some(format!("{host}:{port}"))
}

/// Every camera's clock trust, by its host ([`camera_host_of`]): the probes feed it their readings, and the gateway's
/// MediaMTX config reads which are trusted ([`CameraClocks::trusted`]), re-rendered whenever that changes.
pub struct CameraClocks {
    trusts: Mutex<HashMap<String, ClockTrust>>,
    trusted: watch::Sender<BTreeSet<String>>,
}

impl Default for CameraClocks {
    fn default() -> Self {
        Self::new()
    }
}

impl CameraClocks {
    pub fn new() -> Self {
        let (trusted, _) = watch::channel(BTreeSet::new());
        Self {
            trusts: Mutex::new(HashMap::new()),
            trusted,
        }
    }

    /// The hosts of the cameras whose clocks are trusted, live: changed only when which are changes.
    pub fn trusted(&self) -> watch::Receiver<BTreeSet<String>> {
        self.trusted.subscribe()
    }

    /// A probe's reading of the camera at `host`, `at` (epoch milliseconds): its clock's offset, or none read.
    pub fn observe(&self, host: &str, offset_ms: Option<f64>, at: i64) {
        let mut trusts = self.trusts.lock();
        let next = next_clock_trust(
            trusts.get(host).copied().unwrap_or(UNTRUSTED),
            offset_ms,
            at,
        );
        trusts.insert(host.to_owned(), next);
        self.publish(&trusts);
    }

    /// Forget every camera but those at `hosts`: one no longer probed is no longer trusted.
    pub fn keep(&self, hosts: &BTreeSet<String>) {
        let mut trusts = self.trusts.lock();
        trusts.retain(|host, _| hosts.contains(host));
        self.publish(&trusts);
    }

    /// Says which are trusted, only when that has changed.
    fn publish(&self, trusts: &HashMap<String, ClockTrust>) {
        let trusted: BTreeSet<String> = trusts
            .iter()
            .filter(|(_, trust)| trust.trusted)
            .map(|(host, _)| host.clone())
            .collect();
        self.trusted.send_if_modified(|current| {
            if *current == trusted {
                return false;
            }
            *current = trusted;
            true
        });
    }
}
