//! The `obs` key's spec, as the TypeScript agent's `ObsSpecSchema` (output/obs/runtime.ts) shapes it.
//!
//! Hand-written rather than the generated `system_spec_v3::SystemObs`: that contract leaves out what admits a MoQ
//! preview (`token`, `standby`), which the agent needs and the TypeScript agent writes into `spec.json`. It serialises
//! exactly as the contract's shape otherwise, so a spec either agent saved restores into the other.

use conservationtv_schema::protocols::Protocol;
use serde::{Deserialize, Serialize};

/// Who drives OBS's scenes: the agent's `show` key, or something outside the studio.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Control {
    Show,
    External,
}

/// The output being sent out, its organisation, and who drives its scenes.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputRef {
    pub id: String,
    pub organisation_id: String,
    pub control: Control,
    /// What draws the programme: a spec saved before outputs had a renderer draws through OBS.
    #[serde(default)]
    pub renderer: Renderer,
}

/// What draws the programme: OBS, or vignette's experimental native renderer (vignette#49, stacking in #52;
/// crate::native). An output under `external` control is always drawn by OBS.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Renderer {
    #[default]
    Obs,
    Native,
}

/// What the programme is encoded as, as the studio API plans it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Encoding {
    pub width: u32,
    pub height: u32,
    pub fps: u32,
    pub bitrate_kbps: u32,
    pub keyframe_seconds: u32,
}

/// A channel the programme is forwarded to, by the forward that says so.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Forward {
    pub organisation_id: String,
    pub channel_id: String,
    pub forward_id: String,
}

/// The one value a MoQ preview's `protocol` takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum MoqTag {
    #[serde(rename = "moq")]
    Moq,
}

/// A preview published by MoQ: to `connect`, the relay URL, admitted by `token`, as `broadcast`; and to `standby`, the
/// same at a second relay, held at once beside it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct MoqPreviewPublish {
    pub protocol: MoqTag,
    pub connect: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub token: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub standby: Option<String>,
    pub broadcast: String,
}

/// A preview pushed by URL, as a forward of the programme: to `url`, as MediaMTX's `forward` names it, carrying its
/// token as `?jwt=`, or for WHIP the token to present as `whipBearerToken`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PushedPreviewPublish {
    pub protocol: Protocol,
    pub url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub whip_bearer_token: Option<String>,
}

/// Where a preview is published.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(untagged)]
pub enum PreviewPublish {
    Moq(MoqPreviewPublish),
    Pushed(PushedPreviewPublish),
}

/// A preview of the programme, and where it is published.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramPreview {
    pub preview_id: String,
    pub publish: PreviewPublish,
}

/// The recorder recording the programme, and its kind (`obs`, the only one there is).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Recording {
    pub recorder_id: String,
    pub kind: String,
}

/// The subject the programme's reports are about.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ProgramRef {
    pub subject_id: String,
}

/// The output to send out (src/configuration in the studio API): the output, its organisation, and who drives its
/// scenes; how to encode its programme, the channels to forward it to, the previews to publish it to, the recorder
/// recording it, and the subject its reports are about. What the channels' platforms say of them is the `channels`
/// key's to report; following a show is the `show` key's.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ObsSpec {
    pub output: OutputRef,
    pub encoding: Encoding,
    pub forwards: Vec<Forward>,
    pub previews: Vec<ProgramPreview>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub recording: Option<Recording>,
    pub program: ProgramRef,
}
