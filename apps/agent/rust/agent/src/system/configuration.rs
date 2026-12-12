//! How the agent learns what to run. Every [`INTERVAL`] it:
//!
//!   1. asks the studio API for its configuration (`deviceConfiguration.get` v6, signed as the agent's device): a section
//!      for each part of the agent it is to run, and none for those it isn't;
//!   2. has each part turn its section into its keys' specs (each domain crate's `specs`, wired in system/mod.rs);
//!   3. hands them to converge, where each key changes what runs only when its spec changed, and is finalised when its
//!      section is left out.
//!
//! The credentials a section's specs carry are kept between asks until shortly before they expire (each part's
//! leases), so the spec, and the processes run from it, stay the same between renewals.
//!
//! TODO: Be told of changes rather than polling, once the studio API can push them.

use std::time::Duration;

use conservationtv_studio_sdk::versions::device_configuration_get_v6::DeviceConfiguration;
use ctv_agent_core::converge::System;
use ctv_agent_core::{Cancel, Ctx};

use super::{Leases, STUDIO_KEYS, studio_specs};

/// How often the agent asks for its configuration.
const INTERVAL: Duration = Duration::from_secs(30);

/// Ask for the configuration now and every [`INTERVAL`] until `stop`, applying each answer to `system`. A failed ask
/// keeps the spec as it was, and is tried again next time.
pub async fn watch_studio_configuration(
    ctx: Ctx,
    system: System,
    mut leases: Leases,
    stop: Cancel,
) {
    let mut reach = ctx.reach.subscribe();
    while !stop.is_cancelled() {
        let asked = stop
            .run_until_cancelled(async {
                let configuration = ask_configuration(&ctx).await?;
                let specs = studio_specs(&configuration, &ctx, &mut leases).await?;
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
        // Stopping cuts short whatever ask is in flight: that is no failure.
        if let Some(Err(error)) = asked {
            tracing::error!(error = %format!("{error:#}"), "Asking for the configuration failed");
        }
        // Until the next ask is due: the interval from now, or as soon as a relay goes down or comes back, since what
        // dials it is named in the specs, which are made again with each ask.
        reach.borrow_and_update();
        tokio::select! {
            () = stop.cancelled() => return,
            () = tokio::time::sleep(INTERVAL) => {}
            _ = reach.changed() => {}
        }
    }
}

/// One answer from the studio API, signed as the agent's device, at version 6: what the plan has it do.
async fn ask_configuration(ctx: &Ctx) -> anyhow::Result<DeviceConfiguration> {
    ctx.studio.handshake().await?;
    let get = ctx.studio.device_configuration();
    let get = get.get();
    if get.version()?.is_none_or(|version| version != 6) {
        anyhow::bail!(
            "The studio API doesn't serve deviceConfiguration.get at version 6, the only one this agent asks for"
        );
    }
    Ok(get.v6().await?)
}
