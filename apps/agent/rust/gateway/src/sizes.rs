//! The smaller pictures an exposure the agent sends by MoQ carries beside its source's own, which the studio API names
//! on its duty by their shorter side (`sizes`, docs/shows.md, Sizes). Each is the camera's own encode where its driver
//! can make that size (an Axis camera listing it among its resolutions): a path of this MediaMTX pulls it from the
//! camera while it is read, and the publisher (the moq CLI, `import rtsp --camera-size`) reads that path over RTSP for
//! as long as it runs, into the same broadcast. The rest (`transcoded`) are made apart from the publisher, by upstream's
//! `moq transcode` decoding the source's picture and encoding each size only while it is watched.

use conservationtv_studio_sdk::versions::device_configuration_get_v6::{
    DeviceConfigurationCamerasCamerasItemCredentials as CameraCredentials,
    DeviceConfigurationCamerasCamerasItemSettings as CameraSettings,
};

use crate::origins::camera_size_origin;
use crate::spec::{CameraSize, Sizes, TranscodedSize};

/// The most each size is encoded at, by its shorter side: about what Go live's ladder sends from a camera, but 360p,
/// the size for a small tile or a poor connection, held to 300 kb/s. A camera making the size is held to it as its
/// maximum (an Axis's `videomaxbitrate`).
const BITRATES: [(u32, u32); 4] = [
    (1080, 6_000_000),
    (720, 3_000_000),
    (540, 1_800_000),
    (360, 300_000),
];

/// A size not in the table: in step with the pixels of 720p's.
fn bitrate_of(short_side: u32) -> u32 {
    if let Some((_, bitrate)) = BITRATES.iter().find(|(side, _)| *side == short_side) {
        return *bitrate;
    }
    let scaled = 3_000_000.0 * (f64::from(short_side) / 720.0).powi(2);
    ((scaled / 1000.0).round() * 1000.0) as u32
}

/// The camera an exposure's picture comes from, as the configuration has it.
#[derive(Debug, Clone, Copy)]
pub struct SourceCamera<'a> {
    pub settings: &'a CameraSettings,
    pub credentials: Option<&'a CameraCredentials>,
}

/// Who makes each of `sizes` (shorter sides) for an exposure whose picture comes from `camera`, if it comes from one:
/// the camera, where it can make the size, otherwise the publisher. None when `sizes` is empty.
pub fn sizes_of(sizes: &[u32], camera: Option<SourceCamera<'_>>) -> Option<Sizes> {
    if sizes.is_empty() {
        return None;
    }
    let mut made = Sizes::default();
    for &short_side in sizes {
        let bitrate = bitrate_of(short_side);
        let own = camera.and_then(|camera| {
            camera_size_origin(
                camera.settings,
                camera.credentials,
                short_side,
                bitrate / 1000,
            )
        });
        match own {
            None => made.transcoded.push(TranscodedSize {
                short_side,
                bitrate,
            }),
            Some(own) => {
                made.camera.push(CameraSize {
                    short_side,
                    width: own.width,
                    height: own.height,
                    bitrate,
                    url: own.url,
                });
            }
        }
    }
    Some(made)
}

/// Where MediaMTX serves the size the camera makes for an exposure, beside the exposure's own path.
pub fn camera_size_path(exposure_id: &str, short_side: u32) -> String {
    format!("{exposure_id}/size-{short_side}")
}
