//! The one place the agent turns the plan's words into what it runs.
//!
//! From version 6 the studio API tells the agent its duties (`gateway.duties`): hold this delivery at the gateway it
//! runs, or send that one to a gateway someone else runs, from a camera, a publisher or another delivery it has. It
//! names nothing the agent runs. What a gateway serves to do them is one rule shared with the studio API
//! (`agent.serve`, @conservationtv/duties): a place for each delivery it has, and a sending for each it sends on.
//!
//! Here those become what the agent's gateway works from, which happens to be MediaMTX: a place is a path, a sending
//! is a publisher reading one, a camera to probe is reported about its device's subject, and a preview held for an
//! output has a path of its own. Each camera a path is pulled from, and each a probe asks, becomes the URL the camera's
//! driver gives (origins.rs), credentials included; a path or probe naming a camera the configuration doesn't have is
//! left out. Everything after this (configuration.rs) is as it was for the versions that named paths and publishers
//! themselves.

use std::collections::{BTreeSet, HashMap};

use conservationtv_agent_sdk::versions::system_spec_v3::SystemProbesCamerasItem;
use conservationtv_schema::reports::device_subject;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::{
    DeviceConfiguration, DeviceConfigurationCamerasCamerasItem as Camera,
    DeviceConfigurationGateway, DeviceConfigurationGatewayDutiesItem as Duty,
    DeviceConfigurationGatewayDutiesItemDoes as Does,
    DeviceConfigurationGatewayDutiesItemSizesItem as SizesItem,
    DeviceConfigurationGatewayDutiesItemSourceKind as SourceKind, MediamtxAuth, MediamtxTls,
};

use crate::origins::camera_origin;
use crate::sizes::{SourceCamera, sizes_of};
use crate::spec::{MediamtxPath, MediamtxPreviewPath, PathSource, Sizes};

/// Where a delivery is on the gateway that has it, as the agent running it names the place.
pub fn place_of(delivery_id: &str) -> String {
    format!("{delivery_id}/live")
}

/// What fills a place.
#[derive(Debug, Clone, PartialEq, Eq)]
enum PlaceSource {
    /// Pulled from a camera while it is read.
    Camera(String),
    /// Read from another place on the same gateway.
    Place(String),
    /// Pushed to by the stream's publisher.
    Push,
}

/// A place a gateway serves a delivery at, and what fills it.
struct ServedPlace {
    name: String,
    delivery_id: String,
    source: PlaceSource,
}

/// A delivery an agent sends to a gateway someone else runs, read from a place on its own.
struct Sending {
    delivery_id: String,
    stream_id: String,
    /// The gateway it is sent to.
    gateway_id: String,
    /// The place on its own gateway the agent reads to send it.
    reads: String,
}

/// `agent.serve`: a delivery the agent serves has a place on its gateway, filled from the camera, by the publisher, or
/// from the place of the delivery it copies. A delivery it sends has a sending, which reads a place: the place of the
/// delivery it copies, or, sent straight from a camera or a publisher, a place of its own made for it. So a copy that
/// is only sent on costs no place, and nothing is sent that is not first somewhere to be read.
fn serve_duties(duties: &[Duty]) -> (Vec<ServedPlace>, Vec<Sending>) {
    let mut places = Vec::new();
    let mut sendings = Vec::new();
    for duty in duties {
        let source_id = duty.source.id.clone().unwrap_or_default();
        let copied = duty.source.kind == SourceKind::Delivery;
        let holds = duty.does == Does::Hold;
        if holds || !copied {
            let source = match duty.source.kind {
                SourceKind::Camera => PlaceSource::Camera(source_id.clone()),
                SourceKind::Delivery => PlaceSource::Place(place_of(&source_id)),
                SourceKind::Publisher => PlaceSource::Push,
            };
            places.push(ServedPlace {
                name: place_of(&duty.delivery_id),
                delivery_id: duty.delivery_id.clone(),
                source,
            });
        }
        if holds {
            continue;
        }
        sendings.push(Sending {
            delivery_id: duty.delivery_id.clone(),
            stream_id: duty.stream_id.clone(),
            gateway_id: duty.gateway_id.clone(),
            reads: place_of(if copied {
                &source_id
            } else {
                &duty.delivery_id
            }),
        });
    }
    (places, sendings)
}

/// How a publisher's credentials are asked for (`organisations.streams.exposures.connect`): its organisation, stream
/// and exposure, to publish.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PublishConnect {
    pub id: String,
    pub stream_id: String,
    pub exposure_id: String,
}

/// A publisher as the agent works from it: the exposure it sends, read from a path of its gateway, to the gateway it is
/// sent to, with the revision of what admits it there, and the sizes it carries beside its source's picture.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentPublisher {
    pub exposure_id: String,
    pub gateway_id: String,
    pub connect: PublishConnect,
    pub path: String,
    /// The revision of what admits the exposure at the gateway: a lease asked for another is no use.
    pub credentials: String,
    /// Who makes each size it carries beside its source's picture (sizes.rs); none, and it carries that alone.
    pub made: Option<Sizes>,
}

/// What the gateway runs to do its duties: a path for each place, a publisher for each sending, the cameras to probe and
/// the previews held for outputs.
#[derive(Debug, Clone, PartialEq)]
pub struct ServedGateway {
    pub gateway_id: String,
    pub auth: MediamtxAuth,
    pub tls: Option<MediamtxTls>,
    pub paths: Vec<MediamtxPath>,
    pub previews: Vec<MediamtxPreviewPath>,
    pub publishers: Vec<AgentPublisher>,
    pub probes: Vec<SystemProbesCamerasItem>,
}

/// The configuration's `gateway` section as what the gateway runs, if it has one.
pub fn served_gateway(configuration: &DeviceConfiguration) -> Option<ServedGateway> {
    let gateway = configuration.gateway.as_ref()?;
    let cameras: HashMap<&str, &Camera> = configuration
        .cameras
        .iter()
        .flat_map(|cameras| &cameras.cameras)
        .map(|camera| (camera.id.as_str(), camera))
        .collect();
    Some(serve(gateway, &cameras))
}

fn serve(gateway: &DeviceConfigurationGateway, cameras: &HashMap<&str, &Camera>) -> ServedGateway {
    let admissions: HashMap<&str, &Duty> = gateway
        .duties
        .iter()
        .map(|duty| (duty.delivery_id.as_str(), duty))
        .collect();
    let (places, sendings) = serve_duties(&gateway.duties);
    let origin = |camera_id: &str| -> Option<String> {
        let camera = cameras.get(camera_id)?;
        match camera_origin(&camera.settings, camera.credentials.as_ref()) {
            Ok(url) => Some(url),
            Err(error) => {
                tracing::warn!(%camera_id, "The camera's URL could not be made, so it is left out: {error:#}");
                None
            }
        }
    };
    let mut paths = Vec::new();
    for place in &places {
        let (source, key_sha256) = match &place.source {
            PlaceSource::Camera(camera_id) => match origin(camera_id) {
                Some(url) => (Some(PathSource::Url(url)), None),
                None => continue,
            },
            PlaceSource::Place(name) => (Some(PathSource::Path(name.clone())), None),
            PlaceSource::Push => {
                let key = admissions
                    .get(place.delivery_id.as_str())
                    .and_then(|duty| duty.admission.key_sha256.clone());
                (None, key)
            }
        };
        paths.push(MediamtxPath {
            name: place.name.clone(),
            exposure_id: place.delivery_id.clone(),
            source,
            key_sha256,
        });
    }
    let publishers = sendings
        .iter()
        .map(|sending| {
            let duty = admissions.get(sending.delivery_id.as_str());
            let sizes: Vec<u32> = duty
                .map(|duty| duty.sizes.iter().map(short_side).collect())
                .unwrap_or_default();
            let camera =
                camera_of_place(&places, &sending.reads).and_then(|id| cameras.get(id.as_str()));
            let source = camera.map(|camera| SourceCamera {
                settings: &camera.settings,
                credentials: camera.credentials.as_ref(),
            });
            AgentPublisher {
                exposure_id: sending.delivery_id.clone(),
                gateway_id: sending.gateway_id.clone(),
                connect: PublishConnect {
                    id: gateway.organisation_id.clone(),
                    stream_id: sending.stream_id.clone(),
                    exposure_id: sending.delivery_id.clone(),
                },
                path: sending.reads.clone(),
                credentials: duty
                    .map_or_else(|| "none".to_owned(), |duty| duty.admission.revision.clone()),
                made: sizes_of(&sizes, source),
            }
        })
        .collect();
    let probes = gateway
        .camera_ids
        .iter()
        .filter_map(|camera_id| {
            Some(SystemProbesCamerasItem {
                subject_id: device_subject(camera_id),
                url: origin(camera_id)?,
            })
        })
        .collect();
    let previews = gateway
        .preview_ids
        .iter()
        .map(|preview_id| MediamtxPreviewPath {
            name: place_of(preview_id),
            preview_id: preview_id.clone(),
        })
        .collect();
    ServedGateway {
        gateway_id: gateway.gateway_id.clone(),
        auth: gateway.auth.clone(),
        tls: gateway.tls.clone(),
        paths,
        previews,
        publishers,
        probes,
    }
}

/// A size's shorter side, as the duty names it.
fn short_side(size: &SizesItem) -> u32 {
    **size as u32
}

/// The camera a place's picture comes from: its own source, or that of the place it is read from, and so on. None for
/// a pushed place, or one whose chain loops or leaves the gateway.
fn camera_of_place(places: &[ServedPlace], name: &str) -> Option<String> {
    let mut seen = BTreeSet::new();
    let mut name = name.to_owned();
    loop {
        let place = places.iter().find(|place| place.name == name)?;
        if !seen.insert(name.clone()) {
            return None;
        }
        match &place.source {
            PlaceSource::Camera(camera_id) => return Some(camera_id.clone()),
            PlaceSource::Place(from) => name = from.clone(),
            PlaceSource::Push => return None,
        }
    }
}
