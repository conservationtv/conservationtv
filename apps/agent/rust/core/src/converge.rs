//! Converge: keys, each converged by a runtime to the spec it is given, as `@conservationtv/converge` does it.
//!
//! The system's spec is a JSON object, a spec per key, present or absent. One change at a time is saved (`sink`) and
//! then handed to the keys; each key's loop calls its runtime, one call at a time, always with the latest spec:
//!
//! - present: `execute(spec)`, which resolves once the runtime has accepted the spec, letting long work carry on and
//!   reporting through its status;
//! - absent: `finalize()`, which tears the runtime down (called when there may be nothing to tear down).
//!
//! A newer spec cancels the call in flight and is taken up once that call has settled, so any spec in between is
//! skipped. A failed call is retried after a backoff, which a newer spec cuts short. Each key's status is the
//! runtime's own beside how far its loop has got (`apply`), which is what the agent API's `system.get` serves.

use std::collections::BTreeMap;
use std::future::Future;
use std::sync::Arc;
use std::time::Duration;

use anyhow::Context as _;
use async_trait::async_trait;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use sha2::{Digest, Sha256};
use tokio::sync::{Mutex, watch};
use tokio::task::JoinHandle;
pub use tokio_util::sync::CancellationToken as Cancel;

const RETRY_BASE: Duration = Duration::from_secs(1);
const RETRY_MAX: Duration = Duration::from_secs(300);

/// One key's runtime: what converges to the key's spec. It owns its status; the system only tells it what the spec is.
#[async_trait]
pub trait Runtime: Send + Sync + 'static {
    /// The key's spec, as the studio configuration (or the agent itself) gives it.
    type Spec: Serialize + DeserializeOwned + Send + Sync + 'static;
    /// The runtime's status, as the agent API serves it: shaped as the agent contract's `system.get` says.
    type Status: Serialize + Send + Sync + 'static;

    /// The runtime's live status.
    fn status(&self) -> watch::Receiver<Self::Status>;

    /// Converge to `spec`. Resolve once the runtime has accepted it, and let long work carry on. `cancel` fires when a
    /// newer spec supersedes this one or the system stops: give up promptly, since both wait for the call to settle.
    async fn execute(&self, spec: Self::Spec, cancel: Cancel) -> anyhow::Result<()>;

    /// The key is absent: removed, or missing at boot. Called when there may be nothing to remove.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        Ok(())
    }

    /// The system has stopped: release what the runtime holds. Not a removal: what it runs is left running.
    async fn dispose(&self) {}
}

/// The revision of a key's spec: a stable hash of it, `None` while the key is absent.
pub type Revision = Option<String>;

/// A stable hash of a JSON value, whatever order its objects' members were written in: converge's `revisionOf`, the
/// same bytes hashed the same way, so a spec's revision is the TypeScript agent's for it.
pub fn revision_of(value: &Value) -> String {
    let mut hasher = Sha256::new();
    hasher.update(canonical(value).as_bytes());
    hex::encode(hasher.finalize())
}

/// Names in the order `String.prototype.localeCompare` puts them in (ICU's root collation), for names as specs have
/// them: letters compared without case first, digits before letters, then lowercase before uppercase.
fn locale_order(a: &str, b: &str) -> std::cmp::Ordering {
    let primary = |text: &str| {
        text.chars()
            .flat_map(char::to_lowercase)
            .collect::<Vec<char>>()
    };
    primary(a).cmp(&primary(b)).then_with(|| {
        let tertiary = |text: &str| {
            text.chars()
                .map(|c| c.is_uppercase())
                .collect::<Vec<bool>>()
        };
        tertiary(a).cmp(&tertiary(b))
    })
}

/// A JSON value as `JSON.stringify` writes it, with each object's members in `localeCompare` order of their names.
pub fn canonical(value: &Value) -> String {
    match value {
        Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort_by(|a, b| locale_order(a, b));
            let members: Vec<String> = keys
                .into_iter()
                .map(|key| format!("{}:{}", Value::String(key.clone()), canonical(&map[key])))
                .collect();
            format!("{{{}}}", members.join(","))
        }
        Value::Array(items) => format!(
            "[{}]",
            items.iter().map(canonical).collect::<Vec<_>>().join(",")
        ),
        Value::Number(number) => crate::json::js_json_number(number),
        other => other.to_string(),
    }
}

/// How far a key's loop has got applying its latest spec.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "state", rename_all = "camelCase")]
pub enum Apply {
    /// The runtime has not yet accepted `revision`.
    Applying { revision: Revision },
    /// The runtime accepted `revision`; `None` means the key was finalized.
    Applied { revision: Revision },
    /// The last attempt failed; another follows after a backoff unless a newer spec arrives first.
    Failed {
        revision: Revision,
        error: String,
        attempt: u32,
    },
}

/// The whole system's spec: each key's, present or absent.
pub type SystemSpec = Map<String, Value>;

/// What a key's loop needs of its runtime, with the spec and status as JSON.
#[async_trait]
trait ErasedRuntime: Send + Sync {
    fn status(&self) -> watch::Receiver<Value>;
    async fn execute(&self, spec: Value, cancel: Cancel) -> anyhow::Result<()>;
    async fn finalize(&self, cancel: Cancel) -> anyhow::Result<()>;
    async fn dispose(&self);
}

struct Erased<R: Runtime> {
    runtime: Arc<R>,
    status: watch::Receiver<Value>,
    _watching: JoinHandle<()>,
}

impl<R: Runtime> Erased<R> {
    fn new(runtime: Arc<R>) -> Self {
        let mut typed = runtime.status();
        let first = to_json(&*typed.borrow_and_update());
        let (sender, status) = watch::channel(first);
        let watching = tokio::spawn(async move {
            while typed.changed().await.is_ok() {
                let value = to_json(&*typed.borrow_and_update());
                if sender.send(value).is_err() {
                    return;
                }
            }
        });
        Self {
            runtime,
            status,
            _watching: watching,
        }
    }
}

fn to_json<T: Serialize>(value: &T) -> Value {
    serde_json::to_value(value)
        .unwrap_or_else(|error| Value::String(format!("unserialisable status: {error}")))
}

#[async_trait]
impl<R: Runtime> ErasedRuntime for Erased<R> {
    fn status(&self) -> watch::Receiver<Value> {
        self.status.clone()
    }

    async fn execute(&self, spec: Value, cancel: Cancel) -> anyhow::Result<()> {
        let spec: R::Spec = serde_json::from_value(spec).context("The spec doesn't parse")?;
        self.runtime.execute(spec, cancel).await
    }

    async fn finalize(&self, cancel: Cancel) -> anyhow::Result<()> {
        self.runtime.finalize(cancel).await
    }

    async fn dispose(&self) {
        self.runtime.dispose().await;
    }
}

/// What a key should be: its spec and revision.
#[derive(Clone)]
struct Target {
    spec: Option<Value>,
    revision: Revision,
}

impl Target {
    fn of(spec: Option<Value>) -> Self {
        let revision = spec.as_ref().map(revision_of);
        Self { spec, revision }
    }
}

/// One key's loop, and what it reports.
struct KeyLoop {
    target: watch::Sender<Target>,
    apply: watch::Receiver<Apply>,
    task: Mutex<Option<JoinHandle<()>>>,
}

impl KeyLoop {
    fn start(runtime: Arc<dyn ErasedRuntime>, spec: Option<Value>, stop: Cancel) -> Self {
        let target = Target::of(spec);
        let (apply_tx, apply) = watch::channel(Apply::Applying {
            revision: target.revision.clone(),
        });
        let (target_tx, target_rx) = watch::channel(target);
        let task = tokio::spawn(run(runtime, target_rx, apply_tx, stop));
        Self {
            target: target_tx,
            apply,
            task: Mutex::new(Some(task)),
        }
    }

    fn want(&self, spec: Option<Value>) {
        let next = Target::of(spec);
        self.target.send_if_modified(|current| {
            if current.revision == next.revision {
                return false;
            }
            *current = next;
            true
        });
    }
}

/// The loop: until the runtime has accepted the latest spec, call it, one call at a time; then wait for the next.
async fn run(
    runtime: Arc<dyn ErasedRuntime>,
    mut target: watch::Receiver<Target>,
    apply: watch::Sender<Apply>,
    stop: Cancel,
) {
    let mut accepted: Option<Revision> = None;
    let mut tried: Option<Revision> = None;
    let mut attempt = 0u32;
    while !stop.is_cancelled() {
        let wanted = target.borrow_and_update().clone();
        if accepted.as_ref() == Some(&wanted.revision) {
            publish(
                &apply,
                Apply::Applied {
                    revision: wanted.revision.clone(),
                },
            );
            tokio::select! {
                changed = target.changed() => if changed.is_err() { return },
                () = stop.cancelled() => return,
            }
            continue;
        }
        attempt = if tried.as_ref() == Some(&wanted.revision) {
            attempt + 1
        } else {
            1
        };
        tried = Some(wanted.revision.clone());
        publish(
            &apply,
            Apply::Applying {
                revision: wanted.revision.clone(),
            },
        );
        let call = stop.child_token();
        let outcome = {
            let given = call.clone();
            let runtime = runtime.clone();
            let spec = wanted.spec.clone();
            let work = async move {
                match spec {
                    Some(spec) => runtime.execute(spec, given).await,
                    None => runtime.finalize(given).await,
                }
            };
            settle(work, &call, &mut target).await
        };
        match outcome {
            Ok(()) => accepted = Some(wanted.revision),
            Err(error) => {
                accepted = None;
                let superseded = target.borrow().revision != wanted.revision;
                if stop.is_cancelled() || superseded {
                    continue;
                }
                tracing::warn!(error = %format!("{error:#}"), attempt, "applying a spec failed");
                let failed = Apply::Failed {
                    revision: wanted.revision.clone(),
                    error: format!("{error:#}"),
                    attempt,
                };
                apply.send_replace(failed);
                let backoff = RETRY_BASE
                    .saturating_mul(2u32.saturating_pow(attempt - 1))
                    .min(RETRY_MAX);
                tokio::select! {
                    () = tokio::time::sleep(backoff) => {}
                    changed = target.changed() => if changed.is_err() { return },
                    () = stop.cancelled() => return,
                }
            }
        }
    }
}

/// Runs one call to the end, cancelling it when a newer spec arrives (it still has to settle).
async fn settle(
    work: impl Future<Output = anyhow::Result<()>>,
    call: &Cancel,
    target: &mut watch::Receiver<Target>,
) -> anyhow::Result<()> {
    tokio::pin!(work);
    let mut watching = true;
    loop {
        tokio::select! {
            outcome = &mut work => return outcome,
            changed = target.changed(), if watching => {
                if changed.is_err() { watching = false; }
                call.cancel();
            }
        }
    }
}

fn publish(apply: &watch::Sender<Apply>, next: Apply) {
    apply.send_if_modified(|current| {
        if *current == next {
            return false;
        }
        *current = next;
        true
    });
}

/// Where an accepted spec is kept before it is applied. An error rejects the change, and nothing changes.
pub type Sink = Arc<dyn Fn(&SystemSpec) -> anyhow::Result<()> + Send + Sync>;

/// Builds a system: each key's runtime, by name.
#[derive(Default)]
pub struct SystemBuilder {
    keys: Vec<(String, Arc<dyn ErasedRuntime>)>,
}

impl SystemBuilder {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a key, converged by `runtime`.
    pub fn key<R: Runtime>(mut self, name: impl Into<String>, runtime: Arc<R>) -> Self {
        self.keys
            .push((name.into(), Arc::new(Erased::new(runtime))));
        self
    }

    /// Starts converging every key to `restored`, the spec last saved, keeping each accepted spec with `sink`. Keys
    /// absent from it are finalized, so a key removed while nothing ran is still torn down.
    pub fn start(self, restored: SystemSpec, sink: Option<Sink>) -> System {
        let stop = Cancel::new();
        let names: Vec<String> = self.keys.iter().map(|(name, _)| name.clone()).collect();
        let restored: SystemSpec = restored
            .into_iter()
            .filter(|(key, _)| names.contains(key))
            .collect();
        let mut loops = BTreeMap::new();
        let mut statuses = Map::new();
        for (name, runtime) in self.keys {
            let key = KeyLoop::start(runtime.clone(), restored.get(&name).cloned(), stop.clone());
            statuses.insert(
                name.clone(),
                key_status(&runtime.status().borrow(), &key.apply.borrow()),
            );
            loops.insert(name, (key, runtime));
        }
        // Every key's status is there before any watcher starts: a key that settled since its snapshot (a removal
        // finalized at once, say) is then written over it by its watcher, rather than the snapshot over the change.
        let (status_tx, status) = watch::channel(Value::Object(statuses));
        let status_tx = Arc::new(status_tx);
        let watchers = loops
            .iter()
            .map(|(name, (key, runtime))| {
                watch_key(
                    name.clone(),
                    runtime.status(),
                    key.apply.clone(),
                    status_tx.clone(),
                )
            })
            .collect();
        System {
            inner: Arc::new(Inner {
                loops,
                committed: Mutex::new(restored),
                sink,
                stop,
                watchers,
                status,
            }),
        }
    }
}

fn key_status(runtime: &Value, apply: &Apply) -> Value {
    serde_json::json!({ "runtime": runtime, "apply": apply })
}

fn watch_key(
    name: String,
    mut runtime: watch::Receiver<Value>,
    mut apply: watch::Receiver<Apply>,
    status: Arc<watch::Sender<Value>>,
) -> JoinHandle<()> {
    tokio::spawn(async move {
        loop {
            tokio::select! {
                changed = runtime.changed() => if changed.is_err() { return },
                changed = apply.changed() => if changed.is_err() { return },
            }
            let value = key_status(&runtime.borrow_and_update(), &apply.borrow_and_update());
            status.send_modify(|status| {
                if let Value::Object(keys) = status {
                    keys.insert(name.clone(), value);
                }
            });
        }
    })
}

struct Inner {
    loops: BTreeMap<String, (KeyLoop, Arc<dyn ErasedRuntime>)>,
    committed: Mutex<SystemSpec>,
    sink: Option<Sink>,
    stop: Cancel,
    watchers: Vec<JoinHandle<()>>,
    status: watch::Receiver<Value>,
}

/// A running system.
#[derive(Clone)]
pub struct System {
    inner: Arc<Inner>,
}

impl System {
    /// Changes the spec: `change` edits the one last accepted. Saved, then applied; a change that changes nothing
    /// is neither. One change at a time, each reading what the one before it left.
    pub async fn update(&self, change: impl FnOnce(&mut SystemSpec)) -> anyhow::Result<()> {
        if self.inner.stop.is_cancelled() {
            anyhow::bail!("Converge is stopping");
        }
        let mut committed = self.inner.committed.lock().await;
        let mut next = committed.clone();
        change(&mut next);
        next.retain(|key, _| self.inner.loops.contains_key(key));
        if revision_of(&Value::Object(next.clone()))
            == revision_of(&Value::Object(committed.clone()))
        {
            return Ok(());
        }
        if let Some(sink) = &self.inner.sink {
            sink(&next)?;
        }
        for (name, (key, _)) in &self.inner.loops {
            key.want(next.get(name).cloned());
        }
        *committed = next;
        Ok(())
    }

    /// The spec last accepted: the one the runtimes are converging to.
    pub async fn spec(&self) -> SystemSpec {
        self.inner.committed.lock().await.clone()
    }

    /// Every key's status, `{ key: { runtime, apply } }`, live.
    pub fn status(&self) -> watch::Receiver<Value> {
        self.inner.status.clone()
    }

    /// The keys, in order.
    pub fn keys(&self) -> Vec<String> {
        self.inner.loops.keys().cloned().collect()
    }

    /// Stops taking changes and cancels the calls in flight; resolves once each has settled and every runtime is
    /// disposed. Never finalizes: what runs is left running, for the agent's own shutdown to stop.
    pub async fn stop(&self) {
        self.inner.stop.cancel();
        // Every loop settles, then every runtime is disposed, all at once (as converge's `halt`): one slow to stop
        // never holds up the others, MediaMTX's graceful stop least of all.
        let loops = self.inner.loops.values().map(|(key, _)| async move {
            if let Some(task) = key.task.lock().await.take() {
                let _ = task.await;
            }
        });
        futures_util::future::join_all(loops).await;
        futures_util::future::join_all(
            self.inner
                .loops
                .values()
                .map(|(_, runtime)| runtime.dispose()),
        )
        .await;
        for watcher in &self.inner.watchers {
            watcher.abort();
        }
    }
}
