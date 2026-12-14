//! `/axis-cgi/mjpg/video.cgi`: a multipart JPEG stream, the media URL that needs no FFmpeg or RTSP server.
use crate::{
    Frame,
    server::{App, error, jpeg},
};
use axum::{
    body::{Body, Bytes},
    extract::{RawQuery, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};
use std::{sync::Arc, time::Duration};

const BOUNDARY: &str = "axis-simulator-frame";

/// A picture to send: the output frame, or a variant's RGB at another size.
#[derive(Clone)]
enum Picture {
    Output(Arc<Frame>),
    Variant(Arc<Vec<u8>>),
}

impl Picture {
    fn rgb(&self) -> &[u8] {
        match self {
            Self::Output(f) => &f.rgb,
            Self::Variant(rgb) => rgb,
        }
    }
    fn same(&self, other: &Self) -> bool {
        match (self, other) {
            (Self::Output(a), Self::Output(b)) => Arc::ptr_eq(a, b),
            (Self::Variant(a), Self::Variant(b)) => Arc::ptr_eq(a, b),
            _ => false,
        }
    }
}

/// Streams the latest frame `fps` times a second (default 10; `0` is the camera's full rate, as on
/// an Axis), never faster than the camera renders. A part is encoded only when the renderer has
/// produced a new frame; a still camera repeats the bytes it already has.
///
/// `streamprofile`, `resolution` and `compression` work as on RTSP. A size other than the
/// output's leases a variant: the renderer cuts pictures at that size from its frame, shared by
/// every MJPEG client at the same size.
pub(crate) async fn video(State(app): State<App>, RawQuery(query): RawQuery) -> Response {
    let q: Vec<(String, String)> = match serde_urlencoded::from_str(query.as_deref().unwrap_or(""))
    {
        Ok(q) => q,
        Err(e) => return error(e),
    };
    let mut request = crate::video::Request::default();
    if let Some((_, name)) = q.iter().find(|(k, _)| k == "streamprofile") {
        let profiles = app.shared.profiles.lock().unwrap();
        let Some(profile) = profiles.iter().find(|p| p.name == *name) else {
            return (StatusCode::NOT_FOUND, format!("No stream profile {name}")).into_response();
        };
        request = match crate::video::Request::parse(&profile.parameters) {
            Ok(r) => r,
            Err(e) => return error(format!("{e:#}")),
        };
    }
    // `fps=0` asks for the full rate; `Request` reads it as no rate, which here means the default.
    let mut full = false;
    for (k, v) in &q {
        let known = match k.as_str() {
            "streamprofile" => Ok(true),
            "camera" => Ok(v == "1"),
            "fps" => match v.parse::<u32>() {
                Ok(0) => {
                    full = true;
                    request.set(k, v)
                }
                Ok(f) if f <= 120 => request.set(k, v),
                _ => return error("fps must be 0..120 (0 is the camera's full rate)"),
            },
            _ => request.set(k, v),
        };
        match known {
            Ok(true) => {}
            Ok(false) if k == "camera" => return error("Only camera=1 is supported"),
            Ok(false) => return error(format!("Unsupported parameter: {k}")),
            Err(e) => return error(format!("{k}: {e:#}")),
        }
    }
    // Ticking faster than the renderer would only repeat frames.
    let rate = app.shared.output.fps;
    let fps = if full {
        rate
    } else {
        request.fps.unwrap_or(10).min(rate)
    };
    let quality = (100 - request.compression.unwrap_or(10)).max(1);
    let output = (app.shared.width, app.shared.height);
    let (w, h) = request.resolution.unwrap_or(output);
    let lease = if (w, h) == output {
        None
    } else {
        match app.shared.variants.picture(w, h) {
            Ok(lease) => Some(lease),
            Err(e) if e.is::<crate::video::Busy>() && app.shared.serve_output_when_busy => None,
            Err(e) => return (StatusCode::SERVICE_UNAVAILABLE, format!("{e:#}")).into_response(),
        }
    };
    let mut tick = tokio::time::interval(Duration::from_secs_f64(1. / fps as f64));
    tick.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Skip);
    // The lease rides in the stream's state, so the variant stops when the client goes.
    let state = (app, tick, None::<(Picture, Bytes)>, lease);
    let parts =
        futures_util::stream::unfold(state, move |(app, mut tick, mut last, lease)| async move {
            loop {
                tick.tick().await;
                let picture = match &lease {
                    None => {
                        let latest = app.shared.latest.lock().unwrap().clone();
                        latest.map(|l| Picture::Output(l.full()))
                    }
                    Some(lease) => match &lease.variant.sink {
                        crate::video::Sink::Picture(slot) => {
                            slot.lock().unwrap().clone().map(Picture::Variant)
                        }
                        crate::video::Sink::H264(_) => None,
                    },
                };
                let Some(picture) = picture else { continue };
                let part = match &last {
                    Some((sent, part)) if sent.same(&picture) => part.clone(),
                    _ => {
                        let p = picture.clone();
                        let bytes =
                            match tokio::task::spawn_blocking(move || jpeg(p.rgb(), w, h, quality))
                                .await
                            {
                                Ok(Ok(bytes)) => bytes,
                                _ => {
                                    return Some((
                                        Err(std::io::Error::other("JPEG encoding failed")),
                                        (app, tick, last, lease),
                                    ));
                                }
                            };
                        let mut part = format!(
                        "--{BOUNDARY}\r\nContent-Type: image/jpeg\r\nContent-Length: {}\r\n\r\n",
                        bytes.len()
                    )
                    .into_bytes();
                        part.extend_from_slice(&bytes);
                        part.extend_from_slice(b"\r\n");
                        let part = Bytes::from(part);
                        last = Some((picture, part.clone()));
                        part
                    }
                };
                return Some((Ok::<_, std::io::Error>(part), (app, tick, last, lease)));
            }
        });
    (
        [
            (
                header::CONTENT_TYPE,
                format!("multipart/x-mixed-replace; boundary={BOUNDARY}"),
            ),
            (header::CACHE_CONTROL, "no-store".into()),
        ],
        Body::from_stream(parts),
    )
        .into_response()
}
