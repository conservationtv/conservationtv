//! How the agent learns what to run. Whenever its organisation's controller says to (system/controller.rs), which is
//! whenever something that concerns it changed, and otherwise only every [`ASK_EVERY`], it:
//!
//!   1. asks the studio API for its configuration (`deviceConfiguration.get` v6, signed as the agent's device): a section
//!      for each part of the agent it is to run, and none for those it isn't;
//!   2. has each part turn its section into its keys' specs (each domain crate's `specs`, wired in system/mod.rs);
//!   3. hands them to converge, where each key changes what runs only when its spec changed, and is finalised when its
//!      section is left out.
//!
//! Between asks, the specs are made again from the configuration last answered every [`REMAKE_EVERY`], and as soon as
//! a relay goes down or comes back: making them is what renews a credential shortly before it expires (each part's
//! leases, kept between times so the spec, and the processes run from it, stay the same between renewals), asks again
//! where a failing push should go, and names the relays that answer. None of that needs the configuration asked for.
//!
//! Asked to through the agent API (`configuration.refresh`, through [`Refresh`]), it asks at once, as when the
//! controller says to.

use std::sync::Arc;
use std::time::{Duration, Instant};

use conservationtv_studio_sdk::versions::device_configuration_get_v6::DeviceConfiguration;
use ctv_agent_core::converge::System;
use ctv_agent_core::{Cancel, Ctx};
use tokio::sync::Notify;

use super::{Leases, STUDIO_KEYS, studio_specs};

/// How often the agent asks for its configuration when nothing tells it to: the backstop for word from the controller
/// that never arrived, and for the few changes it is not told of (a gateway's certificate renewed).
const ASK_EVERY: Duration = Duration::from_secs(5 * 60);

/// How often the specs are made again from the configuration last answered.
const REMAKE_EVERY: Duration = Duration::from_secs(30);

/// [`ASK_EVERY`], or `AGENT_CONFIGURATION_INTERVAL_MS` from the environment, for trying others.
fn ask_every() -> Duration {
    std::env::var("AGENT_CONFIGURATION_INTERVAL_MS")
        .ok()
        .and_then(|ms| ms.parse().ok())
        .map_or(ASK_EVERY, Duration::from_millis)
}

/// Has the configuration asked for again now, as the controller's word does. Cloned, it is the same one.
#[derive(Clone)]
pub struct Refresh(Arc<Notify>);

impl Refresh {
    /// A refresh that wakes whoever waits on `told`.
    pub fn new(told: Arc<Notify>) -> Self {
        Self(told)
    }

    /// Ask again as soon as the ask in flight, if there is one, has been answered. Asked any number of times before
    /// then, it asks once more.
    pub fn now(&self) {
        self.0.notify_one();
    }
}

/// Ask for the configuration now, whenever `told` and every [`ASK_EVERY`] until `stop`, applying each answer to
/// `system`, and what it comes to again every [`REMAKE_EVERY`]. A failed ask keeps the spec as it was, and is made
/// again at the next remake.
pub async fn watch_studio_configuration(
    ctx: Ctx,
    system: System,
    mut leases: Leases,
    told: Arc<Notify>,
    stop: Cancel,
) {
    let mut reach = ctx.reach.subscribe();
    let mut answered: Option<(DeviceConfiguration, Instant)> = None;
    let mut ask = true;
    while !stop.is_cancelled() {
        let applied = stop
            .run_until_cancelled(async {
                let due = answered
                    .as_ref()
                    .is_none_or(|(_, at)| at.elapsed() >= ask_every());
                if ask || due {
                    answered = Some((ask_configuration(&ctx).await?, Instant::now()));
                }
                let Some((configuration, _)) = &answered else {
                    return Ok(());
                };
                let specs = studio_specs(configuration, &ctx, &mut leases).await?;
                system
                    .update(|draft| {
                        // A runtime the configuration leaves out is finalised: its key is absent.
                        for key in STUDIO_KEYS {
                            match specs.get(key).cloned().flatten() {
                                Some(spec) => draft.insert(key.to_owned(), spec),
                                None => draft.remove(key),
                            };
                        }
                    })
                    .await
            })
            .await;
        // Stopping cuts short whatever is in flight: that is no failure. One that failed asks again next time.
        ask = match applied {
            Some(Err(error)) => {
                tracing::error!(error = %format!("{error:#}"), "Applying the configuration failed");
                true
            }
            _ => false,
        };
        // Until the specs are next made: in a while, as soon as the controller says to ask, or as soon as a relay goes
        // down or comes back, since what dials it is named in the specs.
        reach.borrow_and_update();
        tokio::select! {
            () = stop.cancelled() => return,
            () = tokio::time::sleep(REMAKE_EVERY) => {}
            () = told.notified() => ask = true,
            _ = reach.changed() => {}
        }
    }
}

/// One answer from the studio API, signed as the agent's device, at version 6: what the plan has it do. Which versions
/// the API serves is read when the controller's socket opens (system/controller.rs), and by the first call of any
/// kind; a call the API refuses as no longer served reads them again itself.
async fn ask_configuration(ctx: &Ctx) -> anyhow::Result<DeviceConfiguration> {
    let get = ctx.studio.device_configuration();
    let get = get.get();
    if get.version().is_err() {
        ctx.studio.handshake().await?;
    }
    if get.version()?.is_none_or(|version| version != 6) {
        anyhow::bail!(
            "The studio API doesn't serve deviceConfiguration.get at version 6, the only one this connector asks for"
        );
    }
    Ok(get.v6().await?)
}
