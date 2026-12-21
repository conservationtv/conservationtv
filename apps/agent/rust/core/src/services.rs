//! The services every runtime is given: what the TypeScript agent kept in its `use*()` stores (`useStudio`,
//! `useMetricReporter`, `useJournal`, `useRelayReach`, ...), here one value passed down explicitly.

use std::sync::Arc;

use conservationtv_studio_sdk::{Client, DeviceIdentity};

use crate::binaries::Downloads;
use crate::config::AgentConfig;
use crate::relays::RelayReach;
use crate::reporting::{Journal, LogTail, Reporter};

/// The services in scope for every runtime and request.
pub struct Services {
    pub config: AgentConfig,
    /// The agent's device identity: what it signs the studio API's requests with, and its iroh endpoint's key.
    pub identity: DeviceIdentity,
    /// The studio API, signed as the device.
    pub studio: Client,
    /// Metrics to the studio API (`reports.submit`): one reporter, a queue per monitor.
    pub reporter: Reporter,
    /// What the agent did and said, to the studio API.
    pub journal: Journal,
    /// The agent's latest log lines, which the agent API serves.
    pub logs: LogTail,
    /// Which MoQ relays answer.
    pub reach: RelayReach,
    /// What the agent's binary stores are installing, and what failed lately, which the agent API serves: each store a
    /// runtime makes reports to it.
    pub downloads: Downloads,
}

/// The services, shared.
pub type Ctx = Arc<Services>;
