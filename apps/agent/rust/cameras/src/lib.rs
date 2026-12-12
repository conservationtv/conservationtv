//! The agent's cameras (`apps/agent/core/src/cameras`, and the `@conservationtv/cameras` logic it relies on): the
//! `probes` key, asking each camera the agent's streams come from whether it is there (probes.rs, over RTSP in rtsp.rs),
//! and the `cameras` key, controlling each for whoever the studio API granted it to (control.rs, grants.rs, through the
//! drivers in driver.rs and axis.rs).
//!
//! # What the bin calls
//!
//! - [`specs`] turns the studio configuration (`deviceConfiguration` v6) into the two keys' specs, every poll.
//! - [`ProbesRuntime::new`]`(ctx, clocks)` is the `probes` key's runtime. It feeds `clocks`, one [`CameraClocks`] for
//!   the agent, whose [`CameraClocks::trusted`] the gateway's MediaMTX config follows (which cameras' own capture times
//!   are passed on; hosts as [`camera_host_of`] names them).
//! - [`CameraControl::new`]`()` is the `cameras` key's runtime, and what the agent API's camera routes call: `list`
//!   (`cameras.list`), `state` (`cameras.state.get`), `run` with a grant checked by [`verify_grant`]
//!   (`cameras.commands.run`, the grant in the [`CAMERA_GRANT_HEADER`] header) and `watch` (`cameras.events`, each
//!   state a `state` event). It is cheap to clone: give one clone to converge and keep another for the API. What it
//!   turns a call away with is a [`CameraControlError`], which says its error code and HTTP status.
//! - [`CameraCourier::new`]`(identity, control, dialler)` carries a chat command's camera command to the agent that
//!   reaches the camera, dialling it through an [`AgentDialler`] the bin implements over iroh-http.
//!
//! The specs are the generated `conservationtv_agent_sdk::versions::system_spec_v3::{SystemProbes, SystemCameras}`,
//! and the statuses serialise as `system_get_v3::{SystemProbesRuntime, SystemCamerasRuntime}`.

mod axis;
mod clock;
mod contract;
mod control;
mod courier;
mod digest;
mod driver;
mod grants;
mod machine;
mod origins;
mod probes;
mod rtsp;
mod store;

use std::collections::HashMap;

use conservationtv_agent_sdk::versions::system_spec_v3::{
    SystemCameras, SystemProbes, SystemProbesCamerasItem,
};
use conservationtv_schema::reports::device_subject;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::DeviceConfiguration;
use ctv_agent_core::Ctx;
use ctv_agent_core::reporting::REPORT_INTERVAL;

pub use clock::{CameraClocks, ClockTrust, camera_host_of, next_clock_trust};
pub use contract::{
    Axes, AxisSettings, CameraAction, CameraAxis, CameraCapabilities, CameraCommand,
    CameraCredentials, CameraMove, CameraOption, CameraOptionValues, CameraPosition,
    CameraSettings, CommandKind, Offset, Point, Range, Region, RtspSettings, driven_axes, move_of,
    moved_axes, recast,
};
pub use control::{
    CameraControl, CameraControlError, CameraWatch, CamerasStatus, ControlledCamera,
};
pub use courier::{
    AgentDialler, CameraCourier, CarriedCommand, CarryResult, Carrying, Courier, result_of,
};
pub use driver::{CameraDriver, CameraError, camera_driver};
pub use grants::{Admitted, CameraGrant, GrantCheck, GrantRefused, admits, verify_grant};
pub use machine::{CameraControlState, CameraHolder};
pub use origins::{
    CameraRung, CameraSize, camera_origin, camera_rung_origin, camera_short_sides,
    camera_size_origin,
};
pub use probes::{ProbeReads, ProbesRuntime, ProbesStatus};
pub use rtsp::{describe_stream, read_camera_clock, sender_report_time};

pub use conservationtv_schema::cameras::CAMERA_GRANT_HEADER;

/// The two keys' specs: `None` for a key the configuration leaves out, whose runtime is finalised.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CamerasSpecs {
    pub probes: Option<SystemProbes>,
    pub cameras: Option<SystemCameras>,
}

/// What is kept between polls: nothing, since neither key carries credentials that expire.
#[derive(Debug, Default)]
pub struct CamerasLeases;

/// The `probes` and `cameras` specs of the configuration (system/configuration.ts):
///
/// - `probes`: each camera the gateway pulls from (`gateway.cameraIds`), asked at the URL its driver gives
///   ([`camera_origin`]), credentials included, and reported about its device's subject, every report interval. A
///   camera the configuration doesn't have is left out, and with none to probe, or no gateway, so is the key;
/// - `cameras`: the `cameras` section as it is, with who signs its grants; left out with it.
pub async fn specs(
    configuration: &DeviceConfiguration,
    _ctx: &Ctx,
    _leases: &mut CamerasLeases,
) -> anyhow::Result<CamerasSpecs> {
    let section = configuration.cameras.as_ref();
    let origins: HashMap<&str, String> = section
        .map(|section| section.cameras.as_slice())
        .unwrap_or_default()
        .iter()
        .filter_map(|camera| {
            let settings: CameraSettings = recast(&camera.settings).ok()?;
            let credentials: Option<CameraCredentials> = camera
                .credentials
                .as_ref()
                .and_then(|credentials| recast(credentials).ok());
            Some((
                camera.id.as_str(),
                camera_origin(&settings, credentials.as_ref())?,
            ))
        })
        .collect();
    let probes = configuration.gateway.as_ref().and_then(|gateway| {
        let cameras: Vec<SystemProbesCamerasItem> = gateway
            .camera_ids
            .iter()
            .filter_map(|camera_id| {
                let url = origins.get(camera_id.as_str())?.clone();
                Some(SystemProbesCamerasItem {
                    subject_id: device_subject(camera_id),
                    url,
                })
            })
            .collect();
        (!cameras.is_empty()).then(|| SystemProbes {
            cameras,
            interval_ms: REPORT_INTERVAL.as_millis() as f64,
        })
    });
    let cameras = match section {
        Some(section) => Some(SystemCameras {
            issuer: section.grants.issuer.clone(),
            cameras: recast(&section.cameras)?,
        }),
        None => None,
    };
    Ok(CamerasSpecs { probes, cameras })
}
