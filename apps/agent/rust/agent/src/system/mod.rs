//! The agent's system: a converge of its keys, each fulfilled by a runtime.
//!
//!   machine                            always: the machine the agent runs on (telemetry)
//!   streams, metrics                   the configuration's `gateway` section: the gateway (gateway, telemetry)
//!   relayTraffic                       its `relays` section: what the relays carry of what it covers (telemetry)
//!   probes                             the gateway's cameras, each asked whether it is there (cameras)
//!   cameras                            the configuration's `cameras` section: the cameras it controls (cameras)
//!   obs, channels, show                the configuration's `output` and `show` sections: the output it sends (output)
//!   chat                               the configuration's `chat` section: the chat it listens to for commands (chat)
//!   peers                              the configuration's `peers` section: who it serves over iroh (iroh/peers.rs)
//!
//! It starts from the spec it last accepted, saved in the agent's directory (spec_file.rs), or on a first start from
//! [`initial_spec`]; the studio configuration (configuration.rs) then sets each key's spec, or leaves it out, which
//! finalises its runtime. Each spec it accepts is saved before it is applied.
//!
//! This module is where the domain crates are wired in: [`runtimes`] builds each key's runtime, and [`studio_specs`]
//! asks each crate for its keys' specs.

pub mod configuration;
pub mod controller;
pub mod spec_file;

use std::collections::BTreeMap;
use std::collections::HashMap;
use std::sync::Arc;

use async_trait::async_trait;
use conservationtv_schema::chat::CarryResult;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::DeviceConfiguration;
use ctv_agent_chat::{CarriedCommand, ChatEffects, ChatRuntime};
use ctv_agent_core::converge::{System, SystemBuilder, SystemSpec};
use ctv_agent_core::reporting::REPORT_INTERVAL;
use ctv_agent_core::{Cancel, Ctx, Runtime};
use serde_json::{Value, json};
use tokio::sync::watch;
use tokio::task::JoinHandle;

use crate::api::{CameraApi, CameraError, EncoderReport, EncoderStatus};
use crate::iroh::dial::AgentDialler;
use crate::iroh::peers::{PeerList, PeersRuntime};
use ctv_agent_cameras::{
    CameraClocks, CameraCommand, CameraControl, CameraControlError, CameraCourier, CamerasLeases,
    Courier as _, GrantCheck, ProbesRuntime, recast, verify_grant,
};
use ctv_agent_contract::types::cameras as contract;
use ctv_agent_gateway::{GatewayLeases, GatewaySetup, StreamsRuntime};
use ctv_agent_output::spec::Renderer;
use ctv_agent_output::{ChannelStatsRuntime, ObsRuntime, OutputLeases, ShowRuntime};
use ctv_agent_telemetry::{MachineRuntime, MetricsRuntime, RelayTrafficRuntime};
use futures_util::stream::BoxStream;
use spec_file::SpecFile;

/// Where the spec is saved, in the agent's directory.
const SPEC_FILE: &str = "spec.json";

/// The keys the studio configuration sets, or leaves out: every one but `machine`, which is the agent's own.
pub const STUDIO_KEYS: [&str; 10] = [
    "streams",
    "metrics",
    "relayTraffic",
    "probes",
    "cameras",
    "obs",
    "channels",
    "show",
    "chat",
    "peers",
];

/// The `machine` key's spec: sampling as this build says to, whatever was saved.
fn machine_spec() -> Value {
    json!({ "intervalMs": REPORT_INTERVAL.as_millis() as u64 })
}

/// The spec of an agent that has none saved: sampling its machine, and MediaMTX up, until the studio says more.
fn initial_spec() -> SystemSpec {
    let mut spec = SystemSpec::new();
    spec.insert("machine".to_owned(), machine_spec());
    spec.insert(
        "streams".to_owned(),
        json!({ "paths": [], "previews": [], "publishers": [], "forwards": [] }),
    );
    spec.insert(
        "metrics".to_owned(),
        json!({ "intervalMs": REPORT_INTERVAL.as_millis() as u64, "paths": [] }),
    );
    spec
}

/// What the system's runtimes are built from.
pub struct SystemContext {
    pub ctx: Ctx,
    /// Who the agent serves, which admission reads.
    pub peers: PeerList,
    /// Dials the organisation's other agents, from the agent's endpoint once it is up.
    pub dialler: AgentDialler,
}

/// The running agent's system, and what of its runtimes the agent API reads.
pub struct AgentSystem {
    pub system: System,
    /// The agent's camera control, which its API calls too.
    pub cameras: Option<Arc<dyn CameraApi>>,
    /// Which encoder the gateway's publishers make sizes with, which the agent's status says.
    pub encoder: Option<Arc<dyn EncoderStatus>>,
    /// Which renderer draws the output's programme, as the `obs` key's spec last said: none until one has.
    pub renderer: watch::Receiver<Option<Renderer>>,
    /// Has the studio configuration asked for again now, which the agent API does when asked to.
    pub refresh: configuration::Refresh,
    gateway: Option<GatewaySetup>,
    stop: Cancel,
    polling: JoinHandle<()>,
    attending: JoinHandle<()>,
}

impl AgentSystem {
    /// Withdraws the gateway's endpoints from the studio API, so readers are no longer sent here while the agent stops,
    /// for as long as that may take.
    pub async fn withdraw(&self) {
        if let Some(gateway) = &self.gateway {
            gateway.registration.close().await;
        }
    }

    /// Stops asking for the configuration and attending the controller, then stops the runtimes (without finalising them).
    pub async fn stop(self) {
        self.stop.cancel();
        let _ = self.polling.await;
        let _ = self.attending.await;
        self.system.stop().await;
    }
}

/// Converge the runtimes, from the spec last saved, to what the studio configuration says from then on.
pub fn start_system(context: &SystemContext) -> anyhow::Result<AgentSystem> {
    let wired = runtimes(context)?;
    let file = SpecFile::new(context.ctx.config.directory.join(SPEC_FILE));
    let restored = match file.restore(|key, value| wired.keys.parses(key, value)) {
        // The studio never sets `machine`: the agent does, so it samples as this build says to, whatever was saved.
        Some(mut saved) => {
            saved.insert("machine".to_owned(), machine_spec());
            saved
        }
        None => initial_spec(),
    };
    let system = wired.keys.builder.start(restored, Some(file.sink()));
    let stop = Cancel::new();
    let leases = Leases::new(wired.gateway.as_ref());
    let asked = Arc::new(tokio::sync::Notify::new());
    let refresh = configuration::Refresh::new(asked.clone());
    let polling = tokio::spawn(configuration::watch_studio_configuration(
        context.ctx.clone(),
        system.clone(),
        leases,
        asked.clone(),
        stop.clone(),
    ));
    // Whenever the controller hears the agent again: everything is reported afresh, since what it reported was ended
    // if it was away long, and the gateway's endpoints are registered again, since another agent may have held them.
    let reporter = context.ctx.reporter.clone();
    let registration = wired
        .gateway
        .as_ref()
        .map(|gateway| gateway.registration.clone());
    let attended: controller::Attended = Arc::new(move || {
        reporter.renew();
        if let Some(registration) = &registration {
            registration.renew();
        }
    });
    let attending = tokio::spawn(controller::attend_controller(
        context.ctx.clone(),
        asked,
        attended,
        stop.clone(),
    ));
    Ok(AgentSystem {
        system,
        cameras: wired.cameras,
        encoder: wired.encoder,
        renderer: wired.renderer,
        refresh,
        gateway: wired.gateway,
        stop,
        polling,
        attending,
    })
}

/// The system's keys as they are added: the builder, and how each key's spec is parsed, so a saved spec is restored
/// only where its key's runtime still takes it.
#[derive(Default)]
struct Keys {
    builder: SystemBuilder,
    parsers: HashMap<String, fn(&Value) -> bool>,
}

fn parses<Spec: serde::de::DeserializeOwned>(value: &Value) -> bool {
    Spec::deserialize(value).is_ok()
}

impl Keys {
    fn key<R: Runtime>(mut self, name: &str, runtime: Arc<R>) -> Self {
        self.parsers.insert(name.to_owned(), parses::<R::Spec>);
        self.builder = self.builder.key(name, runtime);
        self
    }

    /// Whether the key's runtime takes `value`; `None` without such a key.
    fn parses(&self, key: &str, value: &Value) -> Option<bool> {
        self.parsers.get(key).map(|parse| parse(value))
    }
}

/// The runtimes, and what of them the agent API reads.
struct Wired {
    keys: Keys,
    cameras: Option<Arc<dyn CameraApi>>,
    encoder: Option<Arc<dyn EncoderStatus>>,
    renderer: watch::Receiver<Option<Renderer>>,
    gateway: Option<GatewaySetup>,
}

/// The agent's runtimes, by the key of the spec each converges to.
fn runtimes(context: &SystemContext) -> anyhow::Result<Wired> {
    let ctx = &context.ctx;
    let mut keys = Keys::default();

    // The machine the agent runs on.
    keys = keys.key("machine", Arc::new(MachineRuntime::new(ctx)));

    // The cameras: one clock trust shared by the probes and the gateway's MediaMTX; one control, which the agent API
    // calls too; and the courier, carrying chat's camera commands to the agent that reaches each camera.
    let clocks = Arc::new(CameraClocks::new());
    let control = CameraControl::new();
    let courier = Arc::new(CameraCourier::new(
        ctx.identity.clone(),
        control.clone(),
        Arc::new(context.dialler.clone()),
    ));
    keys = keys.key("probes", Arc::new(ProbesRuntime::new(ctx, clocks.clone())));
    keys = keys.key("cameras", Arc::new(control.clone()));
    let cameras: Option<Arc<dyn CameraApi>> = Some(Arc::new(Cameras {
        control,
        ctx: ctx.clone(),
    }));

    // The gateway: its setup is made once, and shared by `streams` and (later) `metrics`.
    let gateway = GatewaySetup::new(ctx)?;
    keys = keys.key(
        "streams",
        Arc::new(StreamsRuntime::new(ctx, &gateway, Some(clocks.trusted()))?),
    );
    keys = keys.key("metrics", Arc::new(MetricsRuntime::new(ctx, &gateway)));
    keys = keys.key("relayTraffic", Arc::new(RelayTrafficRuntime::new(ctx)));
    let encoder: Option<Arc<dyn EncoderStatus>> = Some(Arc::new(Encoder(gateway.encoder.clone())));

    // The output, to the OBS the agent connects to (`ctx.config.obs`), which it doesn't manage.
    let obs = ObsRuntime::new(ctx.clone());
    let show = ShowRuntime::new(ctx.clone(), &obs);
    let renderer = obs.renderer_choice();
    keys = keys.key("obs", Arc::new(obs));
    keys = keys.key("show", Arc::new(show));
    keys = keys.key("channels", Arc::new(ChannelStatsRuntime::new(ctx)));

    keys = keys.key(
        "chat",
        Arc::new(ChatRuntime::new(ctx.clone(), Arc::new(Carrier(courier)))),
    );
    keys = keys.key("peers", Arc::new(PeersRuntime::new(context.peers.clone())));
    Ok(Wired {
        keys,
        cameras,
        encoder,
        renderer,
        gateway: Some(gateway),
    })
}

/// The gateway's encoder probe, as the agent's status reads it.
struct Encoder(Arc<ctv_agent_core::binaries::manifests::EncoderProbe>);

impl EncoderStatus for Encoder {
    fn current(&self) -> Option<EncoderReport> {
        self.0.current().map(|report| EncoderReport {
            encoder: report.encoder,
            hardware: report.hardware,
        })
    }
}

/// The agent API's camera routes, over the camera control.
struct Cameras {
    control: CameraControl,
    ctx: Ctx,
}

fn camera_error(error: CameraControlError) -> CameraError {
    let message = error.to_string();
    match error {
        CameraControlError::UnknownCamera(_) => CameraError::UnknownCamera(message),
        CameraControlError::GrantRefused(_) => CameraError::GrantRefused(message),
        CameraControlError::CameraHeld => CameraError::CameraHeld(message),
        CameraControlError::UnsupportedCommand(_) => CameraError::UnsupportedCommand(message),
        CameraControlError::CameraFailed(_) => CameraError::CameraFailed(message),
    }
}

#[async_trait]
impl CameraApi for Cameras {
    async fn list(&self) -> Result<Vec<contract::Camera>, CameraError> {
        let cameras = self.control.list().await;
        cameras
            .iter()
            .map(|camera| recast(camera).map_err(CameraError::Other))
            .collect()
    }

    async fn state(&self, camera_id: &str) -> Result<contract::CameraState, CameraError> {
        let state = self.control.state(camera_id).await.map_err(camera_error)?;
        recast(&state).map_err(CameraError::Other)
    }

    async fn run(
        &self,
        camera_id: &str,
        command: contract::CameraCommand,
        grant: Option<&str>,
        peer: &str,
    ) -> Result<(), CameraError> {
        let issuer = self.control.grant_issuer();
        let check = GrantCheck {
            issuer: &issuer,
            identity: &self.ctx.identity,
            peer,
        };
        let admitted = verify_grant(grant, &check)
            .map_err(|refused| camera_error(CameraControlError::from(refused)))?;
        let command: CameraCommand = recast(&command).map_err(CameraError::Other)?;
        self.control
            .run(camera_id, command, &admitted)
            .await
            .map_err(camera_error)
    }

    fn watch(
        &self,
        camera_id: &str,
    ) -> Result<BoxStream<'static, contract::CameraState>, CameraError> {
        let watch = self.control.watch(camera_id).map_err(camera_error)?;
        let states = futures_util::stream::unfold(watch, |mut watch| async move {
            loop {
                let state = watch.next().await?;
                match recast(&state) {
                    Ok(state) => return Some((state, watch)),
                    Err(error) => {
                        tracing::warn!("A camera state the contract doesn't describe: {error:#}")
                    }
                }
            }
        });
        Ok(Box::pin(states))
    }
}

/// How chat's uses carry a camera command: through the cameras crate's courier.
struct Carrier(Arc<CameraCourier>);

#[async_trait]
impl ChatEffects for Carrier {
    async fn carry(&self, command: CarriedCommand, cancel: Cancel) -> CarryResult {
        let camera_command = match recast(&command.command) {
            Ok(camera_command) => camera_command,
            Err(error) => {
                tracing::warn!(camera_id = %command.camera_id, "A camera command the connector can't read: {error}");
                return CarryResult::Failed;
            }
        };
        let carried = ctv_agent_cameras::CarriedCommand {
            agent: command.agent.public_id,
            camera_id: command.camera_id,
            command: camera_command,
            grant: command.grant,
        };
        self.0.carry(carried, cancel).await
    }
}

/// The credentials kept between asks, by the part of the agent they are for.
pub struct Leases {
    pub gateway: GatewayLeases,
    pub cameras: CamerasLeases,
    pub output: OutputLeases,
}

impl Leases {
    pub fn new(gateway: Option<&GatewaySetup>) -> Self {
        Self {
            gateway: gateway.map(GatewaySetup::leases).unwrap_or_default(),
            cameras: CamerasLeases,
            output: OutputLeases::default(),
        }
    }
}

/// The spec the configuration gives each studio key: `None` for a runtime it leaves out.
pub type StudioSpecs = BTreeMap<&'static str, Option<Value>>;

/// The spec of each key the configuration has a section for.
pub async fn studio_specs(
    configuration: &DeviceConfiguration,
    ctx: &Ctx,
    leases: &mut Leases,
) -> anyhow::Result<StudioSpecs> {
    let mut specs = StudioSpecs::new();

    // `streams`, `metrics` and `relayTraffic`, from the `gateway` and `relays` sections.
    let gateway = ctv_agent_gateway::specs(configuration, ctx, &mut leases.gateway).await?;
    specs.insert("streams", to_json(gateway.streams)?);
    specs.insert("metrics", to_json(gateway.metrics)?);
    specs.insert("relayTraffic", to_json(gateway.relay_traffic)?);

    // `probes` and `cameras`.
    let cameras = ctv_agent_cameras::specs(configuration, ctx, &mut leases.cameras).await?;
    specs.insert("probes", to_json(cameras.probes)?);
    specs.insert("cameras", to_json(cameras.cameras)?);

    // `obs`, `channels` and `show`, from the `output` and `show` sections.
    let output = ctv_agent_output::specs(configuration, ctx, &mut leases.output).await?;
    specs.insert("obs", to_json(output.obs)?);
    specs.insert("channels", to_json(output.channels)?);
    // With its `layers` even when there are none, as the TypeScript agent keeps them: the generated type leaves out an
    // empty list.
    let mut show = to_json(output.show)?;
    if let Some(Value::Object(show)) = &mut show {
        show.entry("layers")
            .or_insert_with(|| Value::Array(Vec::new()));
    }
    specs.insert("show", show);

    // The `chat` and `peers` specs, of the sections of the same names, as they are.
    specs.insert("chat", to_json(ctv_agent_chat::spec(configuration)?)?);
    specs.insert("peers", Some(json!({ "peers": configuration.peers })));
    Ok(specs)
}

/// A key's spec as converge keeps it, its numbers as JavaScript has them: the contract's numbers are `f64`s, and a
/// whole one is kept as an integer (`15000`, not `15000.0`), as the TypeScript agent keeps it in `spec.json`. Otherwise
/// a spec it saved would not equal the same spec made here, and would be applied again for nothing.
fn to_json<Spec: serde::Serialize>(spec: Option<Spec>) -> anyhow::Result<Option<Value>> {
    let Some(spec) = spec else { return Ok(None) };
    let mut value = serde_json::to_value(spec)?;
    integral(&mut value);
    Ok(Some(value))
}

/// The largest integer every JavaScript number up to it is exactly (`Number.MAX_SAFE_INTEGER`).
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// Each whole `f64` in `value`, as an integer.
fn integral(value: &mut Value) {
    match value {
        Value::Number(number) => {
            let Some(float) = number.as_f64().filter(|_| number.is_f64()) else {
                return;
            };
            if float.fract() != 0.0 || float.abs() > MAX_SAFE_INTEGER {
                return;
            }
            // Exact: a whole number no larger than 2^53.
            *number = if float < 0.0 {
                (float as i64).into()
            } else {
                (float as u64).into()
            };
        }
        Value::Array(items) => items.iter_mut().for_each(integral),
        Value::Object(members) => members.values_mut().for_each(integral),
        _ => {}
    }
}
