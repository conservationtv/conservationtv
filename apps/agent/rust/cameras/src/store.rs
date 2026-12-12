//! One camera's store: its context (machine.rs), changed only by events, one at a time; the effects each change asks
//! for, run once it is made, each reporting back as another event; and the one timer it is woken by, kept to what its
//! state wants (`alarms_of`). What the TypeScript agent had `@xstate/store` and `Alarms` (time.ts) do.

use std::collections::HashMap;
use std::future::Future;
use std::sync::{Arc, Weak};
use std::time::Duration;

use parking_lot::Mutex;
use tokio::sync::{oneshot, watch};
use tokio_util::sync::CancellationToken;

use crate::contract::{CameraAxis, CameraCommand};
use crate::driver::{CameraDriver, CameraError};
use crate::machine::{
    CAMERA_TIMEOUT, CameraContext, CameraEvent, Effect, Emitted, Outcome, Step, alarms_of, now_ms,
    transition,
};

/// Run `work`, giving up after `CAMERA_TIMEOUT`, or when `also` is cancelled.
pub(crate) async fn within<T>(
    also: &CancellationToken,
    work: impl Future<Output = Result<T, CameraError>>,
) -> Result<T, CameraError> {
    tokio::select! {
        result = work => result,
        () = tokio::time::sleep(CAMERA_TIMEOUT) => Err(CameraError::Failure("The camera took too long".to_owned())),
        () = also.cancelled() => Err(CameraError::Failure("The camera is no longer controlled here".to_owned())),
    }
}

/// Send the command, as it is sent, to the camera: a stop stops `moved`.
async fn carry(
    driver: &dyn CameraDriver,
    command: &CameraCommand,
    moved: &[CameraAxis],
) -> Result<(), CameraError> {
    match command {
        CameraCommand::MoveTo(target) => driver.move_to(target).await,
        CameraCommand::MoveBy(offset) => driver.move_by(offset).await,
        CameraCommand::MoveToPoint(point) => driver.move_to_point(point).await,
        CameraCommand::MoveToRegion(region) => driver.move_to_region(region).await,
        CameraCommand::Drive(velocity) => driver.drive(velocity).await,
        CameraCommand::Stop => driver.stop(moved).await,
        CameraCommand::Configure { key, value } => driver.configure(key, value).await,
        CameraCommand::Run { action } => driver.run(action).await,
    }
}

type Follower = Box<dyn Fn() + Send + Sync>;

struct StoreInner {
    driver: Arc<dyn CameraDriver>,
    /// Calls off what is being asked of the camera, when it is let go of.
    reads: CancellationToken,
    /// Calls off everything it has in hand, when the control is disposed of.
    ends: CancellationToken,
    context: Mutex<CameraContext>,
    /// The context after each change, for whoever follows it.
    published: watch::Sender<CameraContext>,
    /// Who waits on how each command comes out, by its ID.
    settlements: Mutex<HashMap<String, oneshot::Sender<Outcome>>>,
    /// Told after each change, until it is let go of: the control's status follows it.
    follower: Mutex<Option<Follower>>,
    runtime: tokio::runtime::Handle,
}

/// One camera's store, shared: everything known of it, and every change to it.
#[derive(Clone)]
pub(crate) struct CameraStore {
    inner: Arc<StoreInner>,
}

impl CameraStore {
    /// A store for camera `id`, its effects reaching the camera through `driver`. Must be made inside the runtime.
    pub fn new(id: &str, driver: Arc<dyn CameraDriver>) -> Self {
        let context = CameraContext::initial(id);
        let (published, following) = watch::channel(context.clone());
        let inner = Arc::new(StoreInner {
            driver,
            reads: CancellationToken::new(),
            ends: CancellationToken::new(),
            context: Mutex::new(context),
            published,
            settlements: Mutex::new(HashMap::new()),
            follower: Mutex::new(None),
            runtime: tokio::runtime::Handle::current(),
        });
        spawn_alarms(
            Arc::downgrade(&inner),
            following,
            inner.ends.clone(),
            &inner.runtime,
        );
        Self { inner }
    }

    pub fn driver(&self) -> Arc<dyn CameraDriver> {
        self.inner.driver.clone()
    }

    /// What cancels everything it has in hand.
    pub fn ends(&self) -> &CancellationToken {
        &self.inner.ends
    }

    /// Whether this is the same store as `other`.
    pub fn same(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.inner, &other.inner)
    }

    pub fn snapshot(&self) -> CameraContext {
        self.inner.context.lock().clone()
    }

    pub fn subscribe(&self) -> watch::Receiver<CameraContext> {
        self.inner.published.subscribe()
    }

    /// Tell `follower` after each change from now on, until [`Self::unfollow`].
    pub fn follow(&self, follower: impl Fn() + Send + Sync + 'static) {
        *self.inner.follower.lock() = Some(Box::new(follower));
    }

    pub fn unfollow(&self) {
        self.inner.follower.lock().take();
    }

    /// Call off what is being asked of the camera.
    pub fn cancel_reads(&self) {
        self.inner.reads.cancel();
    }

    /// Call off everything: nothing more is said to the camera.
    pub fn end(&self) {
        self.inner.ends.cancel();
        self.inner.reads.cancel();
    }

    /// How command `id` comes out, once it is sent: to be asked before it is sent, since a refusal is told at once.
    pub fn settlement(&self, id: &str) -> oneshot::Receiver<Outcome> {
        let (sender, receiver) = oneshot::channel();
        self.inner.settlements.lock().insert(id.to_owned(), sender);
        receiver
    }

    /// The context once it satisfies `done`: at once if it already does.
    pub async fn until(&self, done: impl Fn(&CameraContext) -> bool) -> CameraContext {
        let mut following = self.subscribe();
        loop {
            {
                let context = following.borrow_and_update();
                if done(&context) {
                    return context.clone();
                }
            }
            if following.changed().await.is_err() {
                return self.snapshot();
            }
        }
    }

    /// Make the change `event` says, then tell whoever waits on it, start what it asks for, and tell the follower.
    pub fn send(&self, event: CameraEvent) {
        let mut step = Step::default();
        let changed = {
            let mut context = self.inner.context.lock();
            let next = transition(&context, event, &mut step);
            let changed = next != *context;
            if changed {
                *context = next.clone();
                self.inner.published.send_replace(next);
            }
            changed
        };
        for emitted in step.emitted {
            let Emitted::Settled { id, outcome } = emitted;
            let waiting = self.inner.settlements.lock().remove(&id);
            if let Some(waiting) = waiting {
                let _ = waiting.send(outcome);
            }
        }
        for effect in step.effects {
            self.start(effect);
        }
        if changed && let Some(follower) = &*self.inner.follower.lock() {
            follower();
        }
    }

    fn start(&self, effect: Effect) {
        match effect {
            Effect::Error(message) => tracing::error!(target: "agent::cameras", "{message}"),
            Effect::Warn(message) => tracing::warn!(target: "agent::cameras", "{message}"),
            effect => {
                let store = self.clone();
                self.inner
                    .runtime
                    .spawn(async move { store.carry_out(effect).await });
            }
        }
    }

    /// Carry out an effect that reaches the camera, and report how it went.
    async fn carry_out(self, effect: Effect) {
        let driver = self.driver();
        let StoreInner { reads, ends, .. } = &*self.inner;
        let event = match effect {
            Effect::Carry {
                id,
                seq,
                kind,
                sent,
                moved,
            } => {
                let carried = within(ends, carry(&*driver, &sent, &moved)).await;
                let at = now_ms();
                match carried {
                    Ok(()) => CameraEvent::CommandSucceeded {
                        id,
                        seq,
                        kind,
                        moved,
                        at,
                    },
                    Err(error) => CameraEvent::CommandFailed {
                        id,
                        seq,
                        kind,
                        error,
                        at,
                    },
                }
            }
            Effect::Halt { seq, axes } => match within(ends, driver.stop(&axes)).await {
                Ok(()) => CameraEvent::HaltSucceeded { seq },
                Err(error) => CameraEvent::HaltFailed {
                    seq,
                    error,
                    at: now_ms(),
                },
            },
            Effect::Ask { seq, options } => {
                let read = within(reads, async {
                    let options = if options {
                        Some(driver.options().await?)
                    } else {
                        None
                    };
                    let position = driver.position().await?;
                    Ok((position, options))
                })
                .await;
                let at = now_ms();
                match read {
                    Ok((position, options)) => CameraEvent::Answered {
                        seq,
                        position,
                        options,
                        at,
                    },
                    Err(_) => CameraEvent::Unanswered { seq, at },
                }
            }
            Effect::AskCapabilities => match within(reads, driver.capabilities()).await {
                Ok(capabilities) => CameraEvent::CapabilitiesAnswered { capabilities },
                Err(error) => CameraEvent::CapabilitiesUnanswered { error },
            },
            Effect::Error(_) | Effect::Warn(_) => return,
        };
        self.send(event);
    }
}

/// The store's timer: set for the earliest alarm its state wants, and set again each time the state changes. When it
/// rings, every alarm due wakes the store with its event, at the time it rang; each event checks its own time, so one
/// that rang early changes nothing and is set again. It stops with the store.
fn spawn_alarms(
    store: Weak<StoreInner>,
    mut following: watch::Receiver<CameraContext>,
    ends: CancellationToken,
    runtime: &tokio::runtime::Handle,
) {
    runtime.spawn(async move {
        loop {
            let alarms = alarms_of(&following.borrow_and_update());
            let rings = async {
                match alarms.earliest() {
                    Some(at) => {
                        tokio::time::sleep(Duration::from_millis((at - now_ms()).max(0) as u64))
                            .await
                    }
                    None => std::future::pending().await,
                }
            };
            tokio::select! {
                changed = following.changed() => {
                    if changed.is_err() {
                        return;
                    }
                }
                () = rings => {
                    let Some(inner) = store.upgrade() else { return };
                    let store = CameraStore { inner };
                    let at = now_ms();
                    for event in alarms.due(at) {
                        store.send(event);
                    }
                }
                () = ends.cancelled() => return,
            }
        }
    });
}
