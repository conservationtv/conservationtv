//! The agent's system as events: each change of a key's status that says something happened, written to the journal as
//! it happens (the TypeScript agent's reporting/events.ts). The system's status is live and never stored, so without
//! these a process that died and was started again, or a spec that failed to apply, leaves nothing behind once it has
//! recovered.
//!
//!   spec.applied / spec.failed                            a key's runtime accepted a changed spec, or threw applying one
//!   process.started / process.crashed / process.stopped   a key's process, such as MediaMTX
//!   runtime.error                                         a key's runtime said why something of its own failed
//!
//! What the agent does as it starts isn't news: each key's first accepted spec, and a process that was never running
//! being stopped, say only what `agent.started` already does.

use std::collections::HashMap;

use ctv_agent_core::reporting::Journal;
use serde_json::{Map, Value, json};
use tokio::sync::watch;
use tokio::task::JoinHandle;

/// One key's status, as far as the events read it: all a runtime may lack.
#[derive(Default, Clone, PartialEq)]
struct KeyState {
    apply_state: Option<String>,
    revision: Option<String>,
    error: Option<String>,
    attempt: Option<f64>,
    state: Option<String>,
    pid: Option<f64>,
    restarts: Option<f64>,
    last_error: Option<String>,
}

impl KeyState {
    fn of(status: &Value) -> Self {
        let apply = &status["apply"];
        let runtime = &status["runtime"];
        let text = |value: &Value| value.as_str().map(str::to_owned);
        Self {
            apply_state: text(&apply["state"]),
            revision: text(&apply["revision"]),
            error: text(&apply["error"]),
            attempt: apply["attempt"].as_f64(),
            state: text(&runtime["state"]),
            pid: runtime["pid"].as_f64(),
            restarts: runtime["restarts"].as_f64(),
            last_error: text(&runtime["lastError"]),
        }
    }
}

type Event = (&'static str, Map<String, Value>);

fn data(value: Value) -> Map<String, Value> {
    match value {
        Value::Object(map) => map,
        _ => Map::new(),
    }
}

/// The event of a key's spec being accepted or refused, when that is news.
fn spec_events(
    key: &str,
    now: &KeyState,
    before: Option<&KeyState>,
    accepted: &mut HashMap<String, Option<String>>,
) -> Vec<Event> {
    let moved = before.is_none_or(|before| {
        now.apply_state != before.apply_state || now.revision != before.revision
    });
    if !moved {
        return Vec::new();
    }
    match now.apply_state.as_deref() {
        Some("failed") => {
            vec![(
                "spec.failed",
                data(json!({ "key": key, "error": now.error, "attempt": now.attempt })),
            )]
        }
        Some("applied") => {
            // The first spec a key accepts is the one the agent started with; only a different one after it is news.
            let previous = accepted.insert(key.to_owned(), now.revision.clone());
            match previous {
                Some(previous) if previous != now.revision => {
                    vec![(
                        "spec.applied",
                        data(json!({ "key": key, "revision": now.revision })),
                    )]
                }
                _ => Vec::new(),
            }
        }
        _ => Vec::new(),
    }
}

/// The event of a key's process starting, dying or stopping, when it did.
fn process_events(key: &str, now: &KeyState, before: Option<&KeyState>) -> Vec<Event> {
    let kind = match now.state.as_deref() {
        Some("running") => "process.started",
        Some("crashed") => "process.crashed",
        Some("stopped") => "process.stopped",
        _ => return Vec::new(),
    };
    // A process that was never running is `stopped` from the start, which says nothing.
    let moved = match before {
        None => now.state.as_deref() != Some("stopped"),
        Some(before) => now.state != before.state || now.pid != before.pid,
    };
    if !moved {
        return Vec::new();
    }
    vec![(
        kind,
        data(
            json!({ "key": key, "pid": now.pid, "restarts": now.restarts, "error": now.last_error }),
        ),
    )]
}

/// The event of a key's runtime saying why something failed, when it newly does; a crash says so itself.
fn error_events(key: &str, now: &KeyState, before: Option<&KeyState>) -> Vec<Event> {
    let Some(error) = &now.last_error else {
        return Vec::new();
    };
    let said = before.and_then(|before| before.last_error.as_ref());
    if said == Some(error) || now.state.as_deref() == Some("crashed") {
        return Vec::new();
    }
    vec![("runtime.error", data(json!({ "key": key, "error": error })))]
}

/// Writes each change of the system's status to the journal as events, until the task is aborted.
pub fn journal_system(mut status: watch::Receiver<Value>, journal: Journal) -> JoinHandle<()> {
    tokio::spawn(async move {
        let mut previous: HashMap<String, KeyState> = HashMap::new();
        let mut accepted: HashMap<String, Option<String>> = HashMap::new();
        loop {
            let current = status.borrow_and_update().clone();
            if let Value::Object(keys) = current {
                for (key, value) in keys {
                    let now = KeyState::of(&value);
                    let before = previous.get(&key);
                    let mut events = spec_events(&key, &now, before, &mut accepted);
                    events.extend(process_events(&key, &now, before));
                    events.extend(error_events(&key, &now, before));
                    for (kind, data) in events {
                        journal.event(kind, data, None);
                    }
                    previous.insert(key, now);
                }
            }
            if status.changed().await.is_err() {
                return;
            }
        }
    })
}
