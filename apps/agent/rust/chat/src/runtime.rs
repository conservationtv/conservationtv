//! The `chat` key: listening to the chat of the channels the spec lists (those the output goes out to, and those whose
//! chat controls its broadcast), for the standard commands and the organisation's own. The agent only listens. When a
//! command's word is used it tells the studio API (`organisations.chatCommands.uses.create`), which decides whether it
//! runs, what it does, and what is said back in chat; the agent then carries out whatever camera commands came of it,
//! in order ([`ChatEffects`]), and says what came of them (`organisations.chatCommands.uses.settle`). Listening here,
//! not in the studio API, keeps a connection open only where a show is going out, and costs the studio a request only
//! when a command is used.
//!
//! A use that would come to nothing isn't told to the studio API: one by someone outside the command's audience, or of
//! a command resting until the time the studio API last said. And a command is told of at most once at a time, and no
//! more often than every second and a half: a standard command per camera or per show, as it rests (uses.rs). That is
//! all the agent decides itself, to keep a busy chat from becoming a busy API; the studio API decides it all again, and
//! its answer is the one that counts.
//!
//! Two state machines hold it all: the connection to Twitch's chat (twitch.rs) and the uses of the commands (uses.rs),
//! where they are drawn. One task owns both: it turns each call into their events, passes each message heard on to the
//! uses, wakes them when their state says to, and reads the status off both. The runtime itself keeps no state.

use std::collections::BTreeMap;
use std::sync::Arc;
use std::time::Duration;

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::system_get_v3::SystemChatRuntime;
use conservationtv_agent_sdk::versions::system_spec_v3::SystemChat;
use ctv_agent_core::{Cancel, Ctx, Runtime};
use tokio::sync::{mpsc, watch};

use crate::twitch::{Twitch, TwitchEvent};
use crate::uses::{Uses, UsesEvent, UsesIo, Wake};
use crate::{ChatEffects, now_ms};

/// What the runtime's task takes: the runtime's calls, and the machines' own events.
#[derive(Debug)]
enum Event {
    Apply(Box<SystemChat>),
    Teardown,
    Dispose,
    Twitch(TwitchEvent),
    Uses(UsesEvent),
}

/// Listens to the spec's channels for the spec's commands, and tells the studio API when one is used.
pub struct ChatRuntime {
    events: mpsc::UnboundedSender<Event>,
    status: watch::Receiver<SystemChatRuntime>,
}

impl ChatRuntime {
    /// A chat runtime, listening to nothing until it is given a spec: the studio API through `ctx`, the cameras through
    /// `effects`. Starts its task, so it is made inside a Tokio runtime.
    pub fn new(ctx: Ctx, effects: Arc<dyn ChatEffects>) -> Self {
        let (events, received) = mpsc::unbounded_channel();
        // The machines' effects hold the way back weakly: once the runtime is gone, so is its task.
        let weak = events.downgrade();
        let twitch = Twitch::new(Arc::new(move |event| {
            if let Some(events) = weak.upgrade() {
                let _ = events.send(Event::Twitch(event));
            }
        }));
        let weak = events.downgrade();
        let post = Arc::new(move |event| {
            if let Some(events) = weak.upgrade() {
                let _ = events.send(Event::Uses(event));
            }
        });
        // Cancelled when the runtime is disposed of: everything in flight is called off.
        let ends = Cancel::new();
        let uses = Uses::new(UsesIo {
            ctx,
            effects,
            ends: ends.clone(),
            post,
        });
        let (status_tx, status) = watch::channel(status_of(&twitch, &uses));
        tokio::spawn(run(received, twitch, uses, ends, status_tx));
        Self { events, status }
    }

    fn send(&self, event: Event) {
        // Disposed of, the task is gone, and there is nothing left to tell.
        let _ = self.events.send(event);
    }
}

/// The status, as the machines say it: zeroes while there is no spec.
fn status_of(twitch: &Twitch, uses: &Uses) -> SystemChatRuntime {
    let spec = uses.spec();
    let commands = spec.map_or(0, |spec| spec.commands.len() + spec.standard.len());
    SystemChatRuntime {
        connected: twitch.connected(),
        channels: spec.map_or(0, |spec| spec.channels.len()) as f64,
        commands: commands as f64,
        triggered: uses.triggered as f64,
        last_triggered_at: uses.last_triggered_at.clone(),
    }
}

/// The earliest either machine is to be woken, in epoch milliseconds.
fn next_alarm(twitch: &Twitch, alarms: &BTreeMap<(Wake, String), i64>) -> Option<i64> {
    alarms.values().copied().chain(twitch.alarm()).min()
}

/// Wake each machine whose alarm has come.
fn ring(twitch: &mut Twitch, uses: &mut Uses) {
    let at = now_ms();
    if twitch.alarm().is_some_and(|until| until <= at) {
        twitch.handle(TwitchEvent::RetryDue { at });
    }
    for ((wake, key), until) in uses.alarms() {
        if until > at {
            continue;
        }
        uses.handle(match wake {
            Wake::Gap => UsesEvent::GapEnded { key, at },
            Wake::Rest => UsesEvent::RestEnded { key, at },
        });
    }
}

/// The runtime's task: each event to its machine, each message heard to the uses, and each alarm rung, until disposed
/// of or forgotten.
async fn run(
    mut events: mpsc::UnboundedReceiver<Event>,
    mut twitch: Twitch,
    mut uses: Uses,
    ends: Cancel,
    status: watch::Sender<SystemChatRuntime>,
) {
    loop {
        let alarm = next_alarm(&twitch, &uses.alarms());
        let wait = alarm.map(|at| Duration::from_millis(u64::try_from(at - now_ms()).unwrap_or(0)));
        tokio::select! {
            event = events.recv() => {
                let Some(event) = event else { return };
                match event {
                    Event::Apply(spec) => {
                        let at = now_ms();
                        let logins = spec.channels.iter().map(|channel| channel.login.clone()).collect();
                        uses.handle(UsesEvent::Applied { spec, at });
                        twitch.handle(TwitchEvent::Listened { channels: logins });
                    }
                    Event::Teardown => {
                        uses.handle(UsesEvent::Stopped { at: now_ms() });
                        twitch.handle(TwitchEvent::Stopped);
                    }
                    Event::Dispose => {
                        uses.handle(UsesEvent::Disposed);
                        ends.cancel();
                        twitch.handle(TwitchEvent::Closed);
                        publish(&status, &twitch, &uses);
                        return;
                    }
                    Event::Twitch(event) => {
                        for heard in twitch.handle(event) {
                            uses.handle(UsesEvent::Heard { message: heard.message, at: heard.at });
                        }
                    }
                    Event::Uses(event) => uses.handle(event),
                }
            }
            () = tokio::time::sleep(wait.unwrap_or_default()), if wait.is_some() => ring(&mut twitch, &mut uses),
        }
        publish(&status, &twitch, &uses);
    }
}

/// Publish the status when it changed.
fn publish(status: &watch::Sender<SystemChatRuntime>, twitch: &Twitch, uses: &Uses) {
    let next = status_of(twitch, uses);
    status.send_if_modified(|current| {
        if *current == next {
            return false;
        }
        *current = next;
        true
    });
}

#[async_trait]
impl Runtime for ChatRuntime {
    type Spec = SystemChat;
    type Status = SystemChatRuntime;

    fn status(&self) -> watch::Receiver<SystemChatRuntime> {
        self.status.clone()
    }

    /// Listen to the spec's channels for its commands from now on.
    async fn execute(&self, spec: SystemChat, _cancel: Cancel) -> anyhow::Result<()> {
        self.send(Event::Apply(Box::new(spec)));
        Ok(())
    }

    /// Stop listening, seeing through what is already in flight. Safe when it never started.
    async fn finalize(&self, _cancel: Cancel) -> anyhow::Result<()> {
        self.send(Event::Teardown);
        Ok(())
    }

    /// Stop everything at once: what is in flight is called off, and no timer is left set.
    async fn dispose(&self) {
        self.send(Event::Dispose);
    }
}
