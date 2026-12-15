//! `logs.list` and `logs.events`: the agent's own log lines.

use serde::{Deserialize, Serialize};

use crate::Describe;

/// Where a reader has got to: the query `logs.list` and `logs.events` take.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
pub struct LogsQuery {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(
        description = "The run `after` is a sequence number of, as the last answer named it."
    )]
    pub run: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(
        minimum = 0,
        maximum = 9_007_199_254_740_991_i64,
        description = "Only the lines after this sequence number: the last one heard, to carry on from it. Ignored unless `run` is the agent’s current run."
    )]
    pub after: Option<u64>,
}

/// The lines kept, oldest first: what `logs.list` answers, and each of `logs.events`'s `lines` events.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct LogList {
    /// Which run of the agent the lines' sequence numbers are of.
    pub run: String,
    pub lines: Vec<LogLine>,
}

/// One line the agent logged.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
pub struct LogLine {
    pub sequence: f64,
    /// Milliseconds since the epoch.
    pub timestamp: f64,
    pub level: LogLevel,
    /// The target, as dotted parts: `agent.cameras`.
    pub category: String,
    pub message: String,
}

/// How severe a line is, as logtape names it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum LogLevel {
    Error,
    Trace,
    Warning,
    Fatal,
    Debug,
    Info,
}
