//! The `cameras` key (control.ts): the cameras the agent reaches, controlled through their drivers for whoever presents
//! a grant the studio API signed (grants.rs). The drivers only translate; everything about who may move a camera, and
//! what happens when they stop, is here:
//!
//! - grants: a command must be one its grant admits, for this camera; a grant for one command admits it once;
//! - holding: a person at the controls holds the camera while their commands keep coming, and for a little after.
//!   While they do, automation (a chat command, say) is turned away; another person takes it over;
//! - driving: a `drive` keeps the camera moving only while it is repeated. One that goes quiet is stopped, so a lost
//!   connection never leaves a camera turning, and neither does a command that fails meanwhile.
//!
//! Only an `enabled` camera is controlled. What a camera can do is asked of it once, and again after it didn't answer.
//!
//! What is known of each camera, and every change to it, is its store (machine.rs, store.rs, where its machines are
//! drawn); the grants already used are a ledger. [`CameraControl`] is the shell around them: it checks what a caller
//! hands it, turns each call into the store's events, and waits for the store to say how it came out. It keeps no
//! state of its own beyond which cameras it controls: the status, the watch's pace and the timers are all read off
//! the stores.

use std::collections::{BTreeMap, HashMap};
use std::sync::{Arc, Weak};

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_spec_v3::{
    SystemCameras, SystemCamerasCamerasItem, SystemCamerasCamerasItemState,
};
use ctv_agent_core::{Cancel, Runtime};
use futures_util::future::join_all;
use parking_lot::Mutex;
use serde::Serialize;
use tokio::sync::watch;

use crate::contract::{
    CameraCapabilities, CameraCommand, CameraCredentials, CameraSettings, move_of, recast,
};
use crate::driver::{CameraError, camera_driver};
use crate::grants::{Admitted, CameraGrantScope, GrantRefused, admits};
use crate::machine::{
    CAMERA_TIMEOUT, CameraContext, CameraControlState, CameraEvent, Capabilities, Hold, Life,
    Outcome, held_against, now_ms, state_of, told_of,
};
use crate::store::{CameraStore, within};

/// What the camera routes turn a call away with, each with the agent API's code and status for it.
#[derive(Debug, Clone, thiserror::Error)]
pub enum CameraControlError {
    /// A camera the agent doesn't control: not one of its cameras, or not `enabled`.
    #[error("No camera {0} is controlled here")]
    UnknownCamera(String),
    #[error(transparent)]
    GrantRefused(#[from] GrantRefused),
    /// A command turned away because someone is at the camera's controls.
    #[error("Someone is at the camera’s controls")]
    CameraHeld,
    /// A command the camera's driver has no way to carry out: the camera's capabilities never offered it.
    #[error("The camera cannot {0}")]
    UnsupportedCommand(String),
    /// A camera that did not do what it was asked: unreachable, or it refused.
    #[error("{0}")]
    CameraFailed(String),
}

impl CameraControlError {
    /// The agent API's error code for it.
    pub fn code(&self) -> &'static str {
        match self {
            Self::UnknownCamera(_) => "not_found",
            Self::GrantRefused(_) => "grant_refused",
            Self::CameraHeld => "camera_held",
            Self::UnsupportedCommand(_) => "unsupported_command",
            Self::CameraFailed(_) => "camera_failed",
        }
    }

    /// The HTTP status the agent API answers it with.
    pub fn status(&self) -> u16 {
        match self {
            Self::UnknownCamera(_) => 404,
            Self::GrantRefused(_) => 403,
            Self::CameraHeld => 409,
            Self::UnsupportedCommand(_) => 422,
            Self::CameraFailed(_) => 502,
        }
    }
}

impl From<CameraError> for CameraControlError {
    fn from(error: CameraError) -> Self {
        match error {
            CameraError::Unsupported(what) => Self::UnsupportedCommand(what),
            CameraError::Failure(message) | CameraError::Refused(message) => {
                Self::CameraFailed(message)
            }
        }
    }
}

/// A camera the agent controls, and what it can do: `None` (null) while it hasn't answered.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ControlledCamera {
    pub id: String,
    pub capabilities: Option<CameraCapabilities>,
}

/// The runtime's status: how many cameras it controls, and who holds each that is held (`system.get`'s
/// `SystemCamerasRuntime`).
#[derive(Debug, Clone, Default, PartialEq, Serialize)]
pub struct CamerasStatus {
    pub cameras: usize,
    pub held: BTreeMap<String, String>,
}

/// One camera the agent controls.
#[derive(Clone)]
struct Controlled {
    id: String,
    /// What it was built from, to tell a changed registration from the same one.
    registration: String,
    /// Everything known of it, and every change to it.
    store: CameraStore,
}

#[derive(Default)]
struct ControlState {
    issuer: String,
    /// In the order they were first controlled, which `cameras.list` keeps, as the TypeScript agent's `Map` does.
    cameras: indexmap::IndexMap<String, Controlled>,
    /// Cameras let go of while they may be moving, by ID: still being sent stops (machine.rs), or given up on. One that
    /// comes back under a new registration is stopped by its new driver instead.
    let_go: HashMap<String, Controlled>,
}

struct ControlInner {
    status: watch::Sender<CamerasStatus>,
    state: Mutex<ControlState>,
    /// The single-command grants already used, by ID, each until it would have expired anyway (epoch milliseconds).
    /// One that has expired is turned away before it gets here (grants.rs), so it is forgotten the next time any grant
    /// is spent.
    ledger: Mutex<HashMap<String, i64>>,
}

/// Controls the agent's cameras: the `cameras` key's runtime, and what the agent API's camera routes call. Cloning it
/// is cheap, and clones share everything.
#[derive(Clone)]
pub struct CameraControl {
    inner: Arc<ControlInner>,
}

impl Default for CameraControl {
    fn default() -> Self {
        Self::new()
    }
}

/// A camera's registration as one string, to compare two of them.
fn registration_of(camera: &SystemCamerasCamerasItem) -> String {
    serde_json::to_string(&(&camera.settings, &camera.credentials)).unwrap_or_default()
}

/// Whether a camera let go of has been stopped, or wasn't moving.
fn stopped(context: &CameraContext) -> bool {
    matches!(&context.life, Life::Released { moving } if moving.is_empty())
}

/// Whether a camera let go of is no longer being sent stops: stopped, or given up on.
fn stopped_trying(context: &CameraContext) -> bool {
    matches!(context.life, Life::Released { .. })
}

impl CameraControl {
    pub fn new() -> Self {
        let (status, _) = watch::channel(CamerasStatus::default());
        Self {
            inner: Arc::new(ControlInner {
                status,
                state: Mutex::new(ControlState::default()),
                ledger: Mutex::new(HashMap::new()),
            }),
        }
    }

    /// The status, live.
    pub fn status(&self) -> watch::Receiver<CamerasStatus> {
        self.inner.status.subscribe()
    }

    /// Who signs the grants that admit commands here: the studio API's URL.
    pub fn grant_issuer(&self) -> String {
        self.inner.state.lock().issuer.clone()
    }

    /// Control the spec's enabled cameras from now on: one whose registration changed gets a new driver.
    pub fn apply(&self, spec: &SystemCameras) -> anyhow::Result<()> {
        let enabled: Vec<&SystemCamerasCamerasItem> = spec
            .cameras
            .iter()
            .filter(|camera| camera.state == SystemCamerasCamerasItemState::Enabled)
            .collect();
        let released: Vec<Controlled> = {
            let mut state = self.inner.state.lock();
            state.issuer = spec.issuer.clone();
            let gone: Vec<String> = state
                .cameras
                .values()
                .filter(|camera| {
                    !enabled.iter().any(|next| {
                        next.id == camera.id && registration_of(next) == camera.registration
                    })
                })
                .map(|camera| camera.id.clone())
                .collect();
            gone.iter()
                .filter_map(|id| state.cameras.shift_remove(id))
                .collect()
        };
        for camera in released {
            self.release(camera);
        }
        let at = now_ms();
        let mut adopted = Vec::new();
        {
            let mut state = self.inner.state.lock();
            for camera in &enabled {
                if state.cameras.contains_key(&camera.id) {
                    continue;
                }
                let controlled = self.controlled(camera)?;
                state.cameras.insert(camera.id.clone(), controlled.clone());
                // One let go of while it may be moving, back under a new registration: stopped at once by its new
                // driver, which may reach it where the last one didn't, and no longer by the last.
                if let Some(left) = state.let_go.remove(&camera.id) {
                    adopted.push((controlled.store, left.store));
                }
            }
        }
        for (store, left) in adopted {
            left.send(CameraEvent::Abandoned);
            if let Life::Released { moving } = left.snapshot().life
                && !moving.is_empty()
            {
                store.send(CameraEvent::Adopted { axes: moving, at });
            }
        }
        self.derive();
        Ok(())
    }

    /// Stop controlling every camera, stopping any that is being driven: waiting up to `CAMERA_TIMEOUT` for the stops
    /// to be taken. Those that aren't are sent stops again for a while after (machine.rs).
    pub async fn teardown(&self) {
        let cameras: Vec<Controlled> = std::mem::take(&mut self.inner.state.lock().cameras)
            .into_values()
            .collect();
        for camera in cameras {
            self.release(camera);
        }
        self.inner.ledger.lock().clear();
        self.derive();
        let stores: Vec<CameraStore> = self
            .inner
            .state
            .lock()
            .let_go
            .values()
            .map(|camera| camera.store.clone())
            .collect();
        let stopping = join_all(stores.iter().map(|store| store.until(stopped_trying)));
        let _ = tokio::time::timeout(CAMERA_TIMEOUT, stopping).await;
    }

    /// Stop everything at once: nothing more is said to any camera, and no timer is left set.
    pub fn end(&self) {
        let cameras: Vec<Controlled> = {
            let mut state = self.inner.state.lock();
            let mut cameras: Vec<Controlled> = state.cameras.values().cloned().collect();
            cameras.extend(state.let_go.drain().map(|(_, camera)| camera));
            cameras
        };
        for camera in cameras {
            camera.store.send(CameraEvent::Disposed);
            camera.store.end();
        }
    }

    /// The cameras controlled here, each with what it can do.
    pub async fn list(&self) -> Vec<ControlledCamera> {
        let cameras: Vec<Controlled> = self.inner.state.lock().cameras.values().cloned().collect();
        join_all(cameras.into_iter().map(|camera| async move {
            let capabilities = capabilities(&camera.store).await;
            ControlledCamera {
                id: camera.id,
                capabilities,
            }
        }))
        .await
    }

    /// The camera as it is now, asked of the camera.
    pub async fn state(&self, camera_id: &str) -> Result<CameraControlState, CameraControlError> {
        let camera = self.require(camera_id)?;
        let driver = camera.store.driver();
        let (position, options) = within(camera.store.ends(), async {
            let position = driver.position().await?;
            let options = driver.options().await?;
            Ok((position, options))
        })
        .await?;
        let context = camera.store.snapshot();
        Ok(state_of(position, options, &context.hold, now_ms()))
    }

    /// The camera's state from now on, each time it changes, starting with what it is: until the watch is dropped,
    /// or the camera is no longer controlled here.
    pub fn watch(&self, camera_id: &str) -> Result<CameraWatch, CameraControlError> {
        let camera = self.require(camera_id)?;
        CameraWatch::start(camera.store)
    }

    /// Carry out a command its grant admits: `GrantRefused`, `CameraHeld` or `UnsupportedCommand` otherwise, and
    /// `CameraFailed` when the camera didn't do it.
    pub async fn run(
        &self,
        camera_id: &str,
        command: CameraCommand,
        admitted: &Admitted,
    ) -> Result<(), CameraControlError> {
        let camera = self.require(camera_id)?;
        let Admitted { grant, holder, .. } = admitted;
        if uuid::Uuid::parse_str(camera_id).ok() != Some(grant.camera_id) {
            return Err(GrantRefused("it is for another camera".to_owned()).into());
        }
        if !admits(grant, &command) {
            return Err(GrantRefused("it is for another command".to_owned()).into());
        }
        require_capable(&camera.store, &command).await?;
        // From here to the command being sent is one step: the store checks the hold again as it takes it.
        let at = now_ms();
        let store = &camera.store;
        let context = store.snapshot();
        if !context.controlled() {
            return Err(CameraControlError::UnknownCamera(camera_id.to_owned()));
        }
        if held_against(&context.hold, holder, grant.priority, at) {
            return Err(CameraControlError::CameraHeld);
        }
        if matches!(grant.scope, CameraGrantScope::Command(_)) {
            self.spend(admitted, at)?;
        }
        let id = uuid::Uuid::new_v4().to_string();
        let settled = store.settlement(&id);
        store.send(CameraEvent::Commanded {
            id,
            command,
            peer: holder.clone(),
            priority: grant.priority,
            at,
        });
        match settled.await {
            Ok(Outcome::Done) => Ok(()),
            Ok(Outcome::Held) => Err(CameraControlError::CameraHeld),
            Ok(Outcome::Failed(error)) => Err(error.into()),
            Ok(Outcome::Gone) | Err(_) => {
                Err(CameraControlError::UnknownCamera(camera_id.to_owned()))
            }
        }
    }

    fn require(&self, camera_id: &str) -> Result<Controlled, CameraControlError> {
        let state = self.inner.state.lock();
        state
            .cameras
            .get(camera_id)
            .cloned()
            .ok_or_else(|| CameraControlError::UnknownCamera(camera_id.to_owned()))
    }

    fn controlled(&self, camera: &SystemCamerasCamerasItem) -> anyhow::Result<Controlled> {
        let settings: CameraSettings = recast(&camera.settings)?;
        let credentials: Option<CameraCredentials> =
            camera.credentials.as_ref().map(recast).transpose()?;
        let store = CameraStore::new(&camera.id, camera_driver(&settings, credentials.as_ref()));
        // The status follows the store until it is let go of; its timers follow it for good, in the store itself.
        let control: Weak<ControlInner> = Arc::downgrade(&self.inner);
        store.follow(move || {
            if let Some(inner) = control.upgrade() {
                CameraControl { inner }.derive();
            }
        });
        Ok(Controlled {
            id: camera.id.clone(),
            registration: registration_of(camera),
            store,
        })
    }

    /// Stop the camera if it may be moving, and forget it. One that may be moving is kept among those let go of until
    /// it has been stopped, which nothing here waits for: its stops go on in its store, without holding up the next
    /// apply. Called with the camera already out of `cameras`, and no lock held.
    fn release(&self, camera: Controlled) {
        let store = camera.store.clone();
        store.send(CameraEvent::Released { at: now_ms() });
        store.cancel_reads();
        store.unfollow();
        if stopped(&store.snapshot()) {
            return;
        }
        let id = camera.id.clone();
        self.inner.state.lock().let_go.insert(id.clone(), camera);
        // Kept while it may still be moving, given up on, so a new registration of it still stops it.
        let control = Arc::downgrade(&self.inner);
        tokio::spawn(async move {
            let context = store.until(stopped_trying).await;
            let Some(inner) = control.upgrade() else {
                return;
            };
            let mut state = inner.state.lock();
            if stopped(&context)
                && state
                    .let_go
                    .get(&id)
                    .is_some_and(|left| left.store.same(&store))
            {
                state.let_go.remove(&id);
            }
        });
    }

    /// Use up a grant that admits one command: `GrantRefused` if it already was.
    fn spend(&self, admitted: &Admitted, at: i64) -> Result<(), GrantRefused> {
        let mut used = self.inner.ledger.lock();
        if used
            .get(&admitted.id)
            .is_some_and(|expires_at| *expires_at > at)
        {
            return Err(GrantRefused("it has been used".to_owned()));
        }
        used.retain(|_, until| *until > at);
        used.insert(admitted.id.clone(), admitted.expires_at);
        Ok(())
    }

    /// The status, as the stores say it: published when it changes.
    fn derive(&self) {
        let status = {
            let state = self.inner.state.lock();
            let mut held = BTreeMap::new();
            for (id, camera) in &state.cameras {
                if let Hold::Held { peer, .. } = camera.store.snapshot().hold {
                    held.insert(id.clone(), peer);
                }
            }
            CamerasStatus {
                cameras: state.cameras.len(),
                held,
            }
        };
        self.inner.status.send_if_modified(|current| {
            if *current == status {
                return false;
            }
            *current = status;
            true
        });
    }
}

/// What the camera can do: asked once, and again each time until it answers.
async fn capabilities(store: &CameraStore) -> Option<CameraCapabilities> {
    store.send(CameraEvent::CapabilitiesWanted);
    let context = store
        .until(|context| context.capabilities != Capabilities::Asking)
        .await;
    match context.capabilities {
        Capabilities::Known(capabilities) => Some(capabilities),
        _ => None,
    }
}

/// Refuses a move the camera never offered, before anything is sent to it.
async fn require_capable(
    store: &CameraStore,
    command: &CameraCommand,
) -> Result<(), CameraControlError> {
    let Some(wanted) = move_of(command) else {
        return Ok(());
    };
    match capabilities(store).await {
        Some(capabilities) if !capabilities.moves.contains(&wanted) => Err(
            CameraControlError::UnsupportedCommand(command.kind_name().to_owned()),
        ),
        _ => Ok(()),
    }
}

/// A camera's state while it is watched, as its store tells it: the latest replayed at once, then each that differs,
/// until the camera is no longer controlled here. The store asks the camera once however many watch, and stops when
/// the last one leaves: dropping the watch leaves.
pub struct CameraWatch {
    /// The store watched: `None` for a camera no longer controlled when the watch began.
    store: Option<CameraStore>,
    following: watch::Receiver<CameraContext>,
    /// What this watcher was last told, so it is told each state once.
    last: Option<CameraControlState>,
}

impl CameraWatch {
    fn start(store: CameraStore) -> Result<Self, CameraControlError> {
        let following = store.subscribe();
        if !store.snapshot().controlled() {
            return Ok(Self {
                store: None,
                following,
                last: None,
            });
        }
        store.send(CameraEvent::WatcherJoined);
        Ok(Self {
            store: Some(store),
            following,
            last: None,
        })
    }

    /// The camera's next state: `None` once it is no longer controlled here.
    pub async fn next(&mut self) -> Option<CameraControlState> {
        self.store.as_ref()?;
        loop {
            {
                let context = self.following.borrow_and_update();
                if !context.controlled() {
                    return None;
                }
                if let Some(told) = told_of(&context)
                    && self.last.as_ref() != Some(told)
                {
                    self.last = Some(told.clone());
                    return Some(told.clone());
                }
            }
            if self.following.changed().await.is_err() {
                return None;
            }
        }
    }
}

impl Drop for CameraWatch {
    fn drop(&mut self) {
        if let Some(store) = self.store.take() {
            store.send(CameraEvent::WatcherLeft);
        }
    }
}

#[async_trait]
impl Runtime for CameraControl {
    type Spec = SystemCameras;
    type Status = CamerasStatus;

    fn status(&self) -> watch::Receiver<CamerasStatus> {
        self.inner.status.subscribe()
    }

    async fn execute(&self, spec: SystemCameras, _cancel: Cancel) -> anyhow::Result<()> {
        self.apply(&spec)
    }

    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.teardown().await;
        Ok(())
    }

    async fn dispose(&self) {
        self.end();
    }
}
