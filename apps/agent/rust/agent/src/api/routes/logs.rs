//! The agent's own log lines, as it keeps them in memory (core's `LogTail`): read at once, or followed as they are
//! logged. Any peer the agent serves may read them, as it may read the agent's runtimes.

use axum::extract::{RawQuery, State};
use axum::response::Response;
use ctv_agent_contract::types::logs::{LogList, LogsQuery};
use ctv_agent_contract::validate::{Issues, Path};
use ctv_agent_core::reporting::{LogLine, LogTail};
use futures_util::stream;
use http::HeaderMap;
use tokio::sync::broadcast::error::RecvError;

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::event_stream::{ServerSentEvent, event_stream};
use crate::api::json;
use crate::api::routes::no_store;
use crate::api::validation::{QueryValue, js_number_of, non_finite, query};
use crate::api::versions::{LOGS_EVENTS, LOGS_LIST};

/// `Number.MAX_SAFE_INTEGER`, the largest `z.int()` takes.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// The query, `LogsQuery`, checked as Zod checks it with `after` coerced
/// (`z.object({ run: z.string().optional(), after: z.coerce.number().int().min(0).optional() })`): a repeated parameter
/// is every value, which `run` can't be, and which `after` coerces to `NaN`.
fn parse_query(raw: Option<&str>) -> Result<LogsQuery, ApiError> {
    let parameters = query(raw);
    let named = |name: &str| {
        parameters
            .iter()
            .find(|(seen, _)| seen == name)
            .map(|(_, value)| value)
    };
    // In the schema's order, as Zod reports them: `run`, then `after`.
    let mut issues = Issues::default();
    let run = match named("run") {
        None => None,
        Some(QueryValue::One(run)) => Some(run.clone()),
        Some(QueryValue::Many(_)) => {
            issues.push(
                &Path::root().member("run"),
                "Invalid input: expected string, received array",
            );
            None
        }
    };
    let after = match named("after") {
        None => None,
        Some(QueryValue::One(after)) => sequence(&mut issues, js_number_of(after)),
        Some(QueryValue::Many(_)) => sequence(&mut issues, f64::NAN),
    };
    if !issues.is_empty() {
        return Err(ApiError::invalid_request(issues.describe()));
    }
    Ok(LogsQuery { run, after })
}

/// Where the query says its reader has got to, if it says both the run and the line.
fn position(query: &LogsQuery) -> Option<(&str, u64)> {
    Some((query.run.as_deref()?, query.after?))
}

/// Lines as the contract says them.
fn spoken(run: String, lines: Vec<LogLine>) -> Result<LogList, ApiError> {
    let lines = serde_json::to_value(lines)
        .and_then(serde_json::from_value)
        .map_err(|error| ApiError::server_error(&anyhow::Error::from(error)))?;
    Ok(LogList { run, lines })
}

/// `after`, as `z.coerce.number().int().min(0)` takes it.
fn sequence(issues: &mut Issues, number: f64) -> Option<u64> {
    let at = Path::root().member("after");
    if !number.is_finite() {
        issues.push(
            &at,
            format!(
                "Invalid input: expected number, received {}",
                non_finite(number)
            ),
        );
        return None;
    }
    if number.fract() != 0.0 {
        issues.push(&at, "Invalid input: expected int, received number");
        return None;
    }
    let mut valid = true;
    if number > MAX_SAFE_INTEGER {
        issues.push(&at, "Too big: expected int to be <=9007199254740991");
        valid = false;
    }
    if number < -MAX_SAFE_INTEGER {
        issues.push(&at, "Too small: expected int to be >=-9007199254740991");
        valid = false;
    }
    if number < 0.0 {
        issues.push(&at, "Too small: expected number to be >=0");
        valid = false;
    }
    // Exact: a whole number from 0 to 2^53.
    valid.then_some(number as u64)
}

/// `logs.list`: the lines kept, oldest first, after the position given.
pub async fn list(
    State(state): State<ApiState>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result<Response, ApiError> {
    LOGS_LIST.select(&headers)?;
    let query = parse_query(raw.as_deref())?;
    let lines = state.logs.latest(position(&query));
    Ok(no_store(spoken(state.logs.run(), lines)?))
}

/// `logs.events`: a `lines` event with every line kept after the position given, then one for each line as it is
/// logged.
pub async fn events(
    State(state): State<ApiState>,
    headers: HeaderMap,
    RawQuery(raw): RawQuery,
) -> Result<Response, ApiError> {
    LOGS_EVENTS.select(&headers)?;
    let query = parse_query(raw.as_deref())?;
    let tail = state.logs;
    // Following first, so nothing logged between the first batch and the next is missed.
    let following = tail.follow();
    let first = tail.latest(position(&query));
    let last = first.last().map(|line| line.sequence);
    let run = tail.run();
    let batches = stream::unfold(
        Following {
            tail,
            run,
            following,
            first: Some(first),
            last,
        },
        |mut following| async move {
            let lines = following.next().await?;
            let data = match spoken(following.run.clone(), lines) {
                Ok(batch) => json::to_string(&batch),
                // Never: every line the tail keeps is one the contract describes.
                Err(_) => return None,
            };
            Some((
                ServerSentEvent {
                    event: "lines",
                    data,
                },
                following,
            ))
        },
    );
    Ok(event_stream(batches))
}

/// The batches of lines a follower is sent: what was kept, then each line as it is logged, never one twice.
struct Following {
    tail: LogTail,
    run: String,
    following: tokio::sync::broadcast::Receiver<LogLine>,
    first: Option<Vec<LogLine>>,
    /// The sequence of the last line sent.
    last: Option<u64>,
}

impl Following {
    async fn next(&mut self) -> Option<Vec<LogLine>> {
        if let Some(first) = self.first.take() {
            return Some(first);
        }
        loop {
            match self.following.recv().await {
                Ok(line) if self.last.is_some_and(|last| line.sequence <= last) => continue,
                Ok(line) => {
                    self.last = Some(line.sequence);
                    return Some(vec![line]);
                }
                // Fallen behind: what was missed, from the tail itself.
                Err(RecvError::Lagged(_)) => {
                    let missed = match self.last {
                        Some(last) => self.tail.latest(Some((&self.run, last))),
                        None => self.tail.latest(None),
                    };
                    if let Some(line) = missed.last() {
                        self.last = Some(line.sequence);
                    }
                    if !missed.is_empty() {
                        return Some(missed);
                    }
                }
                Err(RecvError::Closed) => return None,
            }
        }
    }
}
