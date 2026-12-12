//! Where a camera's stream is pulled from, by its driver (`@conservationtv/cameras`' origins.ts): the camera's own
//! picture, which every driver has, and a smaller one where the camera can encode it itself. The agent that reaches the
//! camera builds these from its settings and credentials; and which camera a URL reaches, as its clock is known by
//! (cameras/clock.ts, `cameraHostOf`).

use conservationtv_studio_sdk::versions::device_configuration_get_v6::{
    DeviceConfigurationCamerasCamerasItemCredentials as CameraCredentials,
    DeviceConfigurationCamerasCamerasItemSettings as CameraSettings,
};

/// A smaller picture than the camera's own: the largest it has within a width, at most a bitrate.
#[derive(Debug, Clone, Copy, PartialEq)]
pub struct CameraRung {
    pub max_width: u32,
    pub max_bitrate_kbps: u32,
}

/// A picture a camera encodes itself at a size asked for: how large it is, and where to pull it from (credentials
/// included).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CameraSizeOrigin {
    pub width: u32,
    pub height: u32,
    pub url: String,
}

/// The URL with the credentials as its userinfo, which RTSP clients such as MediaMTX read.
fn with_credentials(mut url: url::Url, credentials: Option<&CameraCredentials>) -> String {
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

/// The largest of the camera's resolutions within the width, in the aspect ratio of its largest, or its smallest in
/// that ratio when none is within it.
fn axis_resolution(resolutions: &[String], max_width: u32) -> String {
    let matching = axis_sizes(resolutions);
    let chosen = matching
        .iter()
        .find(|size| size.width <= max_width)
        .or(matching.last())
        .copied()
        .unwrap_or(Size {
            width: 0,
            height: 0,
        });
    format!("{}x{}", chosen.width, chosen.height)
}

/// An Axis camera's stream: its own settings, in H.264, or a smaller encode it makes per request (VAPIX `resolution`,
/// `videomaxbitrate`). Its RTSP server is on the same host, on its own port (554 unless set), under the same base path
/// (a proxy may serve several cameras, each under its own). Built anew: a web URL's scheme cannot become `rtsp:`.
fn axis_origin(
    host: &str,
    resolutions: &[String],
    rtsp_port: Option<f64>,
    credentials: Option<&CameraCredentials>,
    rung: Option<CameraRung>,
) -> anyhow::Result<String> {
    let web = url::Url::parse(host)?;
    let hostname = web.host_str().unwrap_or_default();
    let base = web.path().trim_end_matches('/');
    let mut url = url::Url::parse(&format!("rtsp://{hostname}{base}/axis-media/media.amp"))?;
    if let Some(port) = rtsp_port {
        let _ = url.set_port(Some(port as u16));
    }
    {
        let mut query = url.query_pairs_mut();
        query
            .append_pair("videocodec", "h264")
            .append_pair("audiocodec", "aac");
        if let Some(rung) = rung {
            query
                .append_pair("resolution", &axis_resolution(resolutions, rung.max_width))
                .append_pair("videobitratemode", "mbr")
                .append_pair("videomaxbitrate", &rung.max_bitrate_kbps.to_string());
        }
    }
    Ok(with_credentials(url, credentials))
}

/// Where to pull the camera's own picture from, credentials included.
pub fn camera_origin(
    settings: &CameraSettings,
    credentials: Option<&CameraCredentials>,
) -> anyhow::Result<String> {
    match settings {
        CameraSettings::Axis {
            host,
            resolutions,
            rtsp_port,
        } => axis_origin(host, resolutions, *rtsp_port, credentials, None),
        CameraSettings::Rtsp { url } => Ok(with_credentials(url::Url::parse(url)?, credentials)),
    }
}

/// Where to pull a picture the camera encodes itself whose shorter side is `short_side`, at most `max_bitrate_kbps`,
/// in the aspect ratio of its largest, credentials included: none when it has no such resolution, or encodes no picture
/// but its own, as a plain RTSP camera.
pub fn camera_size_origin(
    settings: &CameraSettings,
    credentials: Option<&CameraCredentials>,
    short_side: u32,
    max_bitrate_kbps: u32,
) -> Option<CameraSizeOrigin> {
    let CameraSettings::Axis {
        host,
        resolutions,
        rtsp_port,
    } = settings
    else {
        return None;
    };
    let size = axis_sizes(resolutions)
        .into_iter()
        .find(|size| size.width.min(size.height) == short_side)?;
    // The largest within its width is itself, since every size listed has its aspect ratio.
    let rung = CameraRung {
        max_width: size.width,
        max_bitrate_kbps,
    };
    let url = axis_origin(host, resolutions, *rtsp_port, credentials, Some(rung)).ok()?;
    Some(CameraSizeOrigin {
        width: size.width,
        height: size.height,
        url,
    })
}

/// The camera a URL reaches, as `host:port`: what its clock is known by. The probe's URL and each of the camera's
/// streams' are on the same host, whatever their paths and credentials. None for a URL that isn't one.
pub fn camera_host_of(url: &str) -> Option<String> {
    let parsed = url::Url::parse(url).ok()?;
    let port = match parsed.port() {
        Some(port) => port.to_string(),
        None => match parsed.scheme() {
            "rtsp" => "554".to_owned(),
            "rtsps" => "322".to_owned(),
            _ => String::new(),
        },
    };
    Some(format!("{}:{port}", parsed.host_str().unwrap_or_default()))
}
