//! The output's keys, from the configuration's `output` and `show` sections, the output the agent sends out:
//!
//! ```text
//!   obs       the `output` section as it is, but for each preview, with where to publish it from
//!             `organisations.outputs.previews.connect`, asked with every protocol the agent can send
//!             (`PUBLISH_PROTOCOLS`), kept until shortly before it expires: by MoQ, or pushed by URL as a forward of
//!             the programme;
//!   channels  its forwards whose channels have stats, each channel once, which the runtime reads with
//!             `organisations.channels.stats.get` as it reports, so no credential is kept for them;
//!   show      the `show` section as it is: the show driving OBS's scenes, absent when nothing in the studio does.
//! ```
//!
//! Without an `output` section there are none of them, and the leases kept for it are forgotten.

use std::collections::{BTreeMap, HashMap};

use conservationtv_agent_sdk::versions::system_spec_v4::{
    SystemChannels, SystemChannelsChannelsItem, SystemShow, SystemShowLayersItem,
    SystemShowLayersItemTransport,
};
use conservationtv_schema::protocols::Protocol;
use conservationtv_studio_sdk::versions::device_configuration_get_v7::{
    DeviceConfiguration, DeviceConfigurationOutput, DeviceConfigurationOutputOutputControl,
    DeviceConfigurationOutputPreviewsItem, DeviceConfigurationOutputRenderer,
    DeviceConfigurationShowLayersItemTransport,
};
use conservationtv_studio_sdk::versions::organisations_outputs_previews_connect_v3::{
    PreviewConnectV3Action, PreviewConnectV3Params, PreviewConnectV3ProtocolsItem,
    PreviewConnectV3Response, PreviewConnectV3ResponseVariant0TokenIn,
};
use ctv_agent_core::Ctx;
use ctv_agent_core::binaries::manifests::PUBLISH_PROTOCOLS;
use ctv_agent_core::relays::Relayed;
use ctv_agent_core::studio::{Expiring, MoqDial, keep_leases, leased};
use ctv_mediamtx::push_destination;

use crate::spec::{
    Control, Encoding, Forward, MoqPreviewPublish, MoqTag, ObsSpec, OutputRef, PreviewPublish,
    ProgramPreview, ProgramRef, PushedPreviewPublish, Recording, Renderer,
};
use ctv_agent_core::moq_cli::peer_dialing;

/// The output's keys' specs: each absent without an `output` section; `channels` absent with no channel to read,
/// `show` absent with no show to follow.
#[derive(Debug, Clone, Default)]
pub struct OutputSpecs {
    pub obs: Option<ObsSpec>,
    pub channels: Option<SystemChannels>,
    pub show: Option<SystemShow>,
}

/// What `organisations.outputs.previews.connect` gave for a preview: kept until shortly before it expires.
#[derive(Debug, Clone)]
pub struct PreviewLease(pub PreviewConnectV3Response);

impl Expiring for PreviewLease {
    fn expires_at(&self) -> Option<&str> {
        match &self.0 {
            PreviewConnectV3Response::Variant0 { expires_at, .. }
            | PreviewConnectV3Response::Variant1 { expires_at, .. } => expires_at.as_deref(),
        }
    }
}

/// The credentials kept between asks, each until shortly before it expires or another agent signs for its gateway:
/// to publish each preview, by its ID and signer (`<previewId>@<signer>`).
#[derive(Debug, Default)]
pub struct OutputLeases {
    pub previews: HashMap<String, PreviewLease>,
}

/// The `obs`, `channels` and `show` specs of the configuration.
pub async fn specs(
    configuration: &DeviceConfiguration,
    ctx: &Ctx,
    leases: &mut OutputLeases,
) -> anyhow::Result<OutputSpecs> {
    let Some(output) = &configuration.output else {
        leases.previews.clear();
        return Ok(OutputSpecs::default());
    };
    // The show is followed into whichever renderer the `obs` key draws with.
    let show = configuration.show.as_ref().map(|show| SystemShow {
        id: show.id.clone(),
        url: show.url.clone(),
        layers: show
            .layers
            .iter()
            .map(|layer| SystemShowLayersItem {
                id: layer.id.clone(),
                url: layer.url.clone(),
                transport: transport_of(layer.transport),
                external: layer.external,
            })
            .collect(),
    });
    Ok(OutputSpecs {
        obs: Some(obs_spec(output, ctx, leases).await),
        channels: channels_spec(output),
        show,
    })
}

/// How a layer's stream is followed.
fn transport_of(
    transport: DeviceConfigurationShowLayersItemTransport,
) -> SystemShowLayersItemTransport {
    match transport {
        DeviceConfigurationShowLayersItemTransport::Sse => SystemShowLayersItemTransport::Sse,
        DeviceConfigurationShowLayersItemTransport::Websocket => {
            SystemShowLayersItemTransport::Websocket
        }
        DeviceConfigurationShowLayersItemTransport::Poll => SystemShowLayersItemTransport::Poll,
    }
}

/// The `channels` key's spec: each channel the `output` section forwards to that has stats, once; absent for none.
/// What draws the output's programme.
fn renderer_of(output: &DeviceConfigurationOutput) -> Renderer {
    match output.renderer {
        DeviceConfigurationOutputRenderer::Obs => Renderer::Obs,
        DeviceConfigurationOutputRenderer::Native => Renderer::Native,
    }
}

fn channels_spec(output: &DeviceConfigurationOutput) -> Option<SystemChannels> {
    let mut channels: BTreeMap<&str, SystemChannelsChannelsItem> = BTreeMap::new();
    let mut order = Vec::new();
    for forward in output.forwards.iter().filter(|forward| forward.stats) {
        if !channels.contains_key(forward.channel_id.as_str()) {
            order.push(forward.channel_id.as_str());
        }
        channels.insert(
            forward.channel_id.as_str(),
            SystemChannelsChannelsItem {
                channel_id: forward.channel_id.clone(),
                organisation_id: forward.organisation_id.clone(),
            },
        );
    }
    if order.is_empty() {
        return None;
    }
    Some(SystemChannels {
        channels: order
            .into_iter()
            .filter_map(|channel| channels.remove(channel))
            .collect(),
    })
}

/// The `obs` key's spec from the `output` section: as it is, but for each preview, with where to publish it.
async fn obs_spec(
    output: &DeviceConfigurationOutput,
    ctx: &Ctx,
    leases: &mut OutputLeases,
) -> ObsSpec {
    let kept: Vec<String> = output
        .previews
        .iter()
        .map(|preview| preview_key(&preview.connect.preview_id, preview.signer.as_deref()))
        .collect();
    keep_leases(&mut leases.previews, &kept);
    let mut previews = Vec::new();
    for preview in &output.previews {
        // One whose credentials cannot be had is left out, and tried again next time.
        match preview_target(ctx, leases, preview).await {
            Ok(publish) => previews.push(ProgramPreview {
                preview_id: preview.preview_id.clone(),
                publish,
            }),
            Err(error) => {
                tracing::error!(preview = %preview.preview_id, "Preview {} is unavailable: {error:#}", preview.preview_id);
            }
        }
    }
    let encoding = &output.encoding;
    ObsSpec {
        output: OutputRef {
            id: output.output.id.clone(),
            organisation_id: output.output.organisation_id.clone(),
            control: match output.output.control {
                DeviceConfigurationOutputOutputControl::Show => Control::Show,
                DeviceConfigurationOutputOutputControl::External => Control::External,
            },
            renderer: renderer_of(output),
        },
        encoding: Encoding {
            width: encoding.width as u32,
            height: encoding.height as u32,
            fps: encoding.fps as u32,
            bitrate_kbps: encoding.bitrate_kbps as u32,
            keyframe_seconds: encoding.keyframe_seconds as u32,
        },
        forwards: output
            .forwards
            .iter()
            .map(|forward| Forward {
                organisation_id: forward.organisation_id.clone(),
                channel_id: forward.channel_id.clone(),
                forward_id: forward.forward_id.clone(),
            })
            .collect(),
        previews,
        recording: output.recording.as_ref().map(|recording| Recording {
            recorder_id: recording.recorder_id.clone(),
            kind: recording.kind.clone(),
        }),
        program: ProgramRef {
            subject_id: output.program.subject_id.clone(),
        },
    }
}

/// What a preview's lease is kept under: the preview, and who signs it.
fn preview_key(preview_id: &str, signer: Option<&str>) -> String {
    format!("{preview_id}@{}", signer.unwrap_or_default())
}

/// Where to publish the preview: by MoQ, the relay URL to dial at its path, its token apart, the standby relay's URL
/// held beside it, and the broadcast under it; by any other protocol the agent can send, the URL to push to as
/// MediaMTX's `forward` names it, carrying its token as `?jwt=` (or, for WebRTC's WHIP, as its bearer token). From the
/// lease `previews.connect` v3 gives, asked with every protocol the agent can send; kept for the agent that signs it:
/// when another agent takes the gateway over, the token it kept would be refused, so it is asked for again. Fails if
/// the API refuses, or offers a protocol the agent can't push by.
async fn preview_target(
    ctx: &Ctx,
    leases: &mut OutputLeases,
    preview: &DeviceConfigurationOutputPreviewsItem,
) -> anyhow::Result<PreviewPublish> {
    let ask = &preview.connect;
    let key = preview_key(&ask.preview_id, preview.signer.as_deref());
    // A relay refused its credential as expired (crate::program tells it by the preview): asked for again at once.
    if ctx.reach.take_expired(&ask.preview_id) {
        leases.previews.remove(&key);
    }
    let organisation = uuid::Uuid::parse_str(&ask.id)?;
    let output = uuid::Uuid::parse_str(&ask.output_id)?;
    let preview_id = uuid::Uuid::parse_str(&ask.preview_id)?;
    let protocols: Vec<PreviewConnectV3ProtocolsItem> = PUBLISH_PROTOCOLS
        .iter()
        .filter_map(|protocol| protocol.as_str().parse().ok())
        .collect();
    let studio = ctx.studio.clone();
    let renew = || async move {
        let params = PreviewConnectV3Params::new(
            organisation,
            output,
            preview_id,
            PreviewConnectV3Action::Publish,
            protocols,
        );
        let connection = studio
            .organisations()
            .outputs()
            .previews()
            .connect()
            .v3(params)
            .await?;
        Ok(PreviewLease(connection))
    };
    let PreviewLease(connection) = leased(&mut leases.previews, &ctx.reach, &key, renew).await?;
    match connection {
        PreviewConnectV3Response::Variant0 {
            broadcast,
            fallbacks,
            path,
            relay,
            token,
            token_in,
            ..
        } => {
            let dial = MoqDial {
                path,
                token,
                token_in_path: token_in == Some(PreviewConnectV3ResponseVariant0TokenIn::Path),
            };
            let dialing = peer_dialing(&Relayed { relay, fallbacks }, &dial, &ctx.reach)?;
            Ok(PreviewPublish::Moq(MoqPreviewPublish {
                protocol: MoqTag::Moq,
                connect: dialing.connect,
                token: dialing.token,
                standby: dialing.standby,
                broadcast,
            }))
        }
        PreviewConnectV3Response::Variant1 {
            protocol,
            token,
            url,
            ..
        } => {
            let pushed = Protocol::parse(&protocol)
                .filter(|parsed| *parsed != Protocol::Moq && PUBLISH_PROTOCOLS.contains(parsed));
            let Some(protocol) = pushed else {
                anyhow::bail!(
                    "Preview {} is published by {protocol}, which the agent cannot push by",
                    ask.preview_id
                );
            };
            let destination = push_destination(protocol, &url, token.as_deref()).map_err(|_| {
                anyhow::anyhow!(
                    "Preview {} is pushed to a URL that can't be read",
                    ask.preview_id
                )
            })?;
            Ok(PreviewPublish::Pushed(PushedPreviewPublish {
                protocol,
                url: destination.dest,
                whip_bearer_token: destination.whip_bearer_token,
            }))
        }
    }
}
