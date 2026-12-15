//! Where a camera's stream is pulled from, by its driver (`@conservationtv/cameras`, origins.ts): the camera's own
//! picture, which every driver has, and a smaller one where the camera can encode it itself. A delivery carries the
//! camera's picture, and, where its protocol can, the smaller sizes chosen for it beside it (docs/shows.md, Sizes): the
//! agent sending it pulls each from the camera where it can make that size ([`camera_size_origin`]), and makes the rest
//! itself. The probes ask the camera's own picture ([`camera_origin`]) whether it is there.

use url::Url;

use crate::contract::{AxisSettings, CameraCredentials, CameraSettings, RtspSettings};

/// A smaller picture than the camera's own: the largest it has within a width, at most a bitrate.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct CameraRung {
    pub max_width: u32,
    pub max_bitrate_kbps: u32,
}

/// A picture a camera encodes itself at a size asked for: how large it is, and where to pull it from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CameraSize {
    pub width: u32,
    pub height: u32,
    /// Credentials included.
    pub url: String,
}

/// The URL with the credentials as its userinfo, which RTSP clients such as MediaMTX read.
fn with_credentials(mut url: Url, credentials: Option<&CameraCredentials>) -> String {
    if let Some(credentials) = credentials {
        let _ = url.set_username(&credentials.username);
        let _ = url.set_password(Some(&credentials.password));
    }
    url.to_string()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Size {
    width: u32,
    height: u32,
}

/// The camera's resolutions in the aspect ratio of its largest, largest first: only those, so a smaller picture is
/// never letterboxed apart from the camera's.
fn axis_sizes(resolutions: &[String]) -> Vec<Size> {
    let mut sizes: Vec<Size> = resolutions
        .iter()
        .map(|resolution| {
            let mut parts = resolution
                .split('x')
                .map(|part| part.parse::<u32>().unwrap_or(0));
            Size {
                width: parts.next().unwrap_or(0),
                height: parts.next().unwrap_or(0),
            }
        })
        .collect();
    sizes.sort_by_key(|size| std::cmp::Reverse(size.width));
    let Some(largest) = sizes.first().copied() else {
        return sizes;
    };
    sizes
        .into_iter()
        .filter(|size| {
            u64::from(size.width) * u64::from(largest.height)
                == u64::from(largest.width) * u64::from(size.height)
        })
        .collect()
}

/// The largest of the camera's resolutions within the width, in the aspect ratio of its largest (Axis lists 4:3 and
/// 16:9 alike), or its smallest in that ratio when none is within it.
fn axis_resolution(resolutions: &[String], max_width: u32) -> String {
    let matching = axis_sizes(resolutions);
    let chosen = matching
        .iter()
        .find(|size| size.width <= max_width)
        .or(matching.last());
    chosen
        .map(|size| format!("{}x{}", size.width, size.height))
        .unwrap_or_default()
}

/// An Axis camera's stream: its own settings, in H.264, or a smaller encode it makes per request (VAPIX `resolution`,
/// `videomaxbitrate`). Audio is AAC, which RTMP carries to MoQ publishers, though MediaMTX's WebRTC cannot send it.
fn axis_origin(
    settings: &AxisSettings,
    credentials: Option<&CameraCredentials>,
    rung: Option<CameraRung>,
) -> Option<String> {
    // Its RTSP server is on the same host, on its own port (554 unless set), under the same base path (a proxy may
    // serve several cameras, each under its own). Built anew: a web URL's scheme cannot become `rtsp:`.
    let host = Url::parse(&settings.host).ok()?;
    let base = host.path().trim_end_matches('/');
    let mut url = Url::parse(&format!(
        "rtsp://{}{base}/axis-media/media.amp",
        host.host_str()?
    ))
    .ok()?;
    if let Some(port) = settings.rtsp_port {
        let _ = url.set_port(Some(port as u16));
    }
    {
        let mut query = url.query_pairs_mut();
        query.append_pair("videocodec", "h264");
        query.append_pair("audiocodec", "aac");
        if let Some(rung) = rung {
            query.append_pair(
                "resolution",
                &axis_resolution(&settings.resolutions, rung.max_width),
            );
            query.append_pair("videobitratemode", "mbr");
            query.append_pair("videomaxbitrate", &rung.max_bitrate_kbps.to_string());
        }
    }
    Some(with_credentials(url, credentials))
}

/// A plain RTSP camera's one stream, as it is.
fn rtsp_origin(settings: &RtspSettings, credentials: Option<&CameraCredentials>) -> Option<String> {
    Some(with_credentials(
        Url::parse(&settings.url).ok()?,
        credentials,
    ))
}

/// Where to pull the camera's own picture from, credentials included: `None` for settings whose URL isn't one.
pub fn camera_origin(
    settings: &CameraSettings,
    credentials: Option<&CameraCredentials>,
) -> Option<String> {
    match settings {
        CameraSettings::Axis(axis) => axis_origin(axis, credentials, None),
        CameraSettings::Rtsp(rtsp) => rtsp_origin(rtsp, credentials),
    }
}

/// Where to pull a smaller picture the camera encodes itself, credentials included: `None` when it cannot, as a plain
/// RTSP camera, which has its one stream.
pub fn camera_rung_origin(
    settings: &CameraSettings,
    credentials: Option<&CameraCredentials>,
    rung: CameraRung,
) -> Option<String> {
    match settings {
        CameraSettings::Axis(axis) => axis_origin(axis, credentials, Some(rung)),
        CameraSettings::Rtsp(_) => None,
    }
}

/// The shorter sides of every picture the camera encodes itself, its own included, largest first: each a size
/// [`camera_size_origin`] gives. None for a plain RTSP camera, whose one picture's size is not known until it is read.
pub fn camera_short_sides(settings: &CameraSettings) -> Vec<u32> {
    match settings {
        CameraSettings::Axis(axis) => {
            let mut sides = Vec::new();
            for size in axis_sizes(&axis.resolutions) {
                let side = size.width.min(size.height);
                if !sides.contains(&side) {
                    sides.push(side);
                }
            }
            sides
        }
        CameraSettings::Rtsp(_) => Vec::new(),
    }
}

/// Where to pull a picture the camera encodes itself whose shorter side is `short_side`, at most `max_bitrate_kbps`,
/// in the aspect ratio of its largest, credentials included: `None` when it has no such resolution, or encodes no
/// picture but its own, as a plain RTSP camera.
pub fn camera_size_origin(
    settings: &CameraSettings,
    credentials: Option<&CameraCredentials>,
    short_side: u32,
    max_bitrate_kbps: u32,
) -> Option<CameraSize> {
    match settings {
        CameraSettings::Axis(axis) => {
            let size = axis_sizes(&axis.resolutions)
                .into_iter()
                .find(|size| size.width.min(size.height) == short_side)?;
            // The largest within its width is itself, since every size listed has its aspect ratio.
            let rung = CameraRung {
                max_width: size.width,
                max_bitrate_kbps,
            };
            let url = axis_origin(axis, credentials, Some(rung))?;
            Some(CameraSize {
                width: size.width,
                height: size.height,
                url,
            })
        }
        CameraSettings::Rtsp(_) => None,
    }
}
