use crate::{Shared, camera::Camera};
use axum::{
    Json, Router,
    body::Bytes,
    extract::{DefaultBodyLimit, RawQuery, State},
    http::{StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use std::{
    collections::BTreeMap,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
};
#[derive(Clone)]
pub(crate) struct App {
    pub(crate) shared: Arc<Shared>,
    encoder: Option<Arc<AtomicBool>>,
}
pub fn router(shared: Arc<Shared>, encoder: Option<Arc<AtomicBool>>) -> Router {
    Router::new().route("/",get(||async{"PTZ simulator\nGET /axis-cgi/jpg/image.cgi\nGET /axis-cgi/mjpg/video.cgi\nGET /axis-cgi/com/ptz.cgi?query=position\nGET /sim/state\nGET /sim/daynight\n"}))
        .route("/axis-cgi/com/ptz.cgi",get(ptz).post(ptz))
        .route("/axis-cgi/com/ptzconfig.cgi",get(ptz).post(ptz))
        .route("/axis-cgi/jpg/image.cgi",get(snapshot))
        .route("/axis-cgi/mjpg/video.cgi",get(crate::mjpeg::video))
        .route("/axis-cgi/param.cgi",get(crate::vapix::param).post(crate::vapix::param))
        .route("/axis-cgi/imagesize.cgi",get(crate::vapix::imagesize))
        .route("/axis-cgi/mdnssd.cgi",post(crate::vapix::mdnssd))
        .route("/axis-cgi/streamprofile.cgi",post(crate::vapix::streamprofile))
        .route("/axis-cgi/lightcontrol.cgi",post(crate::vapix::lightcontrol))
        .route("/sim/daynight",get(daynight).put(set_daynight).post(set_daynight))
        .route("/rootdesc.xml",get(root_description))
        .route("/onvif/device_service",post(crate::onvif::device_service))
        .route("/axis-cgi/wssession.cgi",get(crate::events::session))
        .route("/vapix/ws-data-stream",get(crate::events::stream))
        .route("/sim/state",get(state)).route("/sim/reset",post(reset)).route("/sim/clock",post(clock))
        .route("/sim/pixel",get(pixel)).route("/sim/model",get(model).put(set_model).post(set_model)).route("/health",get(health))
        .layer(DefaultBodyLimit::max(8192)).with_state(App{shared,encoder})
}
pub(crate) fn error(s: impl ToString) -> Response {
    (StatusCode::BAD_REQUEST, s.to_string()).into_response()
}
async fn ptz(State(app): State<App>, RawQuery(query): RawQuery, body: Bytes) -> Response {
    let parse = || -> anyhow::Result<BTreeMap<String, String>> {
        let mut q: BTreeMap<String, String> =
            serde_urlencoded::from_str(query.as_deref().unwrap_or(""))?;
        let b: BTreeMap<String, String> = serde_urlencoded::from_bytes(&body)?;
        for (k, v) in b {
            if q.insert(k.clone(), v).is_some() {
                anyhow::bail!("Duplicate parameter: {k}");
            }
        }
        Ok(q)
    };
    match parse().and_then(|q| {
        app.shared
            .camera
            .lock()
            .unwrap()
            .command(&q, (app.shared.width, app.shared.height))
    }) {
        Ok(v) => (
            [
                (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            v,
        )
            .into_response(),
        Err(e) => error(e),
    }
}
async fn state(State(app): State<App>) -> Json<serde_json::Value> {
    let c = app.shared.camera.lock().unwrap().clone();
    let stats = app.shared.stats.lock().unwrap();
    Json(
        serde_json::json!({"camera":c,"horizontal_fov_degrees":c.actual.fov(),"focus_distance_m":c.actual.focus_distance(),"stats":*stats,"width":app.shared.width,"height":app.shared.height,"stream_writer_alive":app.encoder.as_ref().map(|f|f.load(Ordering::Relaxed))}),
    )
}
async fn reset(State(app): State<App>) -> StatusCode {
    let mut camera = app.shared.camera.lock().unwrap();
    // The light and IR settings are the scene's surroundings, not the camera's state: they stay.
    let daynight = camera.daynight;
    *camera = Camera::new(camera.model.clone(), app.shared.scene_optics);
    camera.daynight = daynight;
    StatusCode::NO_CONTENT
}
#[derive(serde::Deserialize)]
struct Clock {
    paused: bool,
    #[serde(default)]
    step_seconds: f32,
}
async fn clock(State(app): State<App>, Json(clock): Json<Clock>) -> Response {
    if !clock.step_seconds.is_finite()
        || !(0.0..=60.).contains(&clock.step_seconds)
        || (!clock.paused && clock.step_seconds != 0.)
    {
        return error("step_seconds must be 0..60 and requires paused=true");
    }
    let mut c = app.shared.camera.lock().unwrap();
    c.paused = clock.paused;
    // Fixed substeps keep focus/motion integration bounded for deterministic manual stepping.
    let steps = (clock.step_seconds * 120.).ceil() as u32;
    for _ in 0..steps {
        c.tick(clock.step_seconds / steps as f32);
    }
    StatusCode::NO_CONTENT.into_response()
}
/// `resolution=WxH` scales the picture and `compression` (0–100, lower is better) sets its
/// JPEG quality, as an Axis camera reads them; `camera` must be 1.
async fn snapshot(State(app): State<App>, RawQuery(query): RawQuery) -> Response {
    let q: BTreeMap<String, String> =
        match serde_urlencoded::from_str(query.as_deref().unwrap_or("")) {
            Ok(q) => q,
            Err(e) => return error(e),
        };
    let options = (|| -> anyhow::Result<(Option<(u32, u32)>, u8)> {
        if q.get("camera").is_some_and(|c| c != "1") {
            anyhow::bail!("Only camera=1 is supported");
        }
        let size = q
            .get("resolution")
            .map(|r| -> anyhow::Result<(u32, u32)> {
                let (w, h) = r
                    .split_once('x')
                    .ok_or_else(|| anyhow::anyhow!("resolution must be WIDTHxHEIGHT"))?;
                let (w, h): (u32, u32) = (w.parse()?, h.parse()?);
                anyhow::ensure!(
                    (16..=4096).contains(&w) && (16..=4096).contains(&h),
                    "resolution must be 16..4096 a side"
                );
                Ok((w, h))
            })
            .transpose()?;
        let compression = q
            .get("compression")
            .map(|c| c.parse::<u8>())
            .transpose()?
            .unwrap_or(10);
        anyhow::ensure!(compression <= 100, "compression must be 0..100");
        Ok((size, (100 - compression).max(1)))
    })();
    let (size, quality) = match options {
        Ok(o) => o,
        Err(e) => return error(e),
    };
    let Some(latest) = app.shared.latest.lock().unwrap().clone() else {
        return (StatusCode::SERVICE_UNAVAILABLE, "First frame not ready").into_response();
    };
    let (w, h) = (app.shared.width, app.shared.height);
    let encoded = tokio::task::spawn_blocking(move || {
        let frame = latest.full();
        match size {
            Some((sw, sh)) if (sw as usize, sh as usize) != (w, h) => {
                let image =
                    image::RgbImage::from_raw(w as u32, h as u32, frame.rgb.clone()).unwrap();
                let scaled =
                    image::imageops::resize(&image, sw, sh, image::imageops::FilterType::Triangle);
                encode(scaled.as_raw(), sw, sh, quality)
            }
            _ => encode(&frame.rgb, w as u32, h as u32, quality),
        }
    });
    match encoded.await {
        Ok(Ok(bytes)) => (
            [
                (header::CONTENT_TYPE, "image/jpeg"),
                (header::CACHE_CONTROL, "no-store"),
            ],
            bytes,
        )
            .into_response(),
        _ => StatusCode::INTERNAL_SERVER_ERROR.into_response(),
    }
}
fn encode(rgb: &[u8], w: u32, h: u32, quality: u8) -> image::ImageResult<Vec<u8>> {
    let mut bytes = Vec::new();
    image::codecs::jpeg::JpegEncoder::new_with_quality(&mut bytes, quality).encode(
        rgb,
        w,
        h,
        image::ExtendedColorType::Rgb8,
    )?;
    Ok(bytes)
}
/// An MJPEG part: w×h RGB at this JPEG quality.
pub(crate) fn jpeg(rgb: &[u8], w: usize, h: usize, quality: u8) -> image::ImageResult<Vec<u8>> {
    encode(rgb, w as u32, h as u32, quality)
}
async fn model(State(app): State<App>) -> Json<crate::CameraModel> {
    Json(app.shared.camera.lock().unwrap().model.clone())
}
/// Replaces the camera model, or with `?merge=1` lays the body over the current one.
async fn set_model(
    State(app): State<App>,
    axum::extract::Query(q): axum::extract::Query<BTreeMap<String, String>>,
    Json(body): Json<serde_json::Value>,
) -> Response {
    let mut camera = app.shared.camera.lock().unwrap();
    let model = if q.get("merge").is_some_and(|v| v == "1") {
        camera.model.with_overrides(&body)
    } else {
        serde_json::from_value::<crate::CameraModel>(body)
            .map_err(anyhow::Error::from)
            .and_then(|m| m.validate().map(|_| m))
    };
    match model {
        Ok(model) => {
            camera.set_model(model, app.shared.scene_optics);
            Json(camera.model.clone()).into_response()
        }
        Err(e) => error(format!("{e:#}")),
    }
}
async fn daynight(State(app): State<App>) -> Json<crate::DayNight> {
    Json(app.shared.camera.lock().unwrap().daynight)
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct DayNightChange {
    light: Option<f32>,
    ir_cut_filter: Option<crate::IrCutFilter>,
    /// Fields of `IrLight`; those left out keep their values.
    ir_light: Option<serde_json::Map<String, serde_json::Value>>,
}
/// Changes any of the light level, the IR cut filter and the IR illuminator; the rest stays.
async fn set_daynight(State(app): State<App>, Json(change): Json<DayNightChange>) -> Response {
    let mut camera = app.shared.camera.lock().unwrap();
    let mut next = camera.daynight;
    if let Some(light) = change.light
        && let Err(e) = next.set_light(light)
    {
        return error(e);
    }
    if let Some(filter) = change.ir_cut_filter {
        next.set_ir_cut_filter(filter);
    }
    if let Some(fields) = change.ir_light {
        let mut ir = serde_json::to_value(next.ir_light).unwrap_or_default();
        for (k, v) in fields {
            if ir.get(&k).is_none() {
                return error(format!("Unknown ir_light field: {k}"));
            }
            ir[k] = v;
        }
        match serde_json::from_value::<crate::IrLight>(ir) {
            Ok(ir) if ir.intensity <= 100 => next.ir_light = ir,
            Ok(_) => return error("ir_light.intensity must be 0..100"),
            Err(e) => return error(e),
        }
    }
    camera.daynight = next;
    Json(next).into_response()
}
async fn pixel(
    State(app): State<App>,
    axum::extract::Query(q): axum::extract::Query<BTreeMap<String, usize>>,
) -> Response {
    let (x, y) = (
        *q.get("x").unwrap_or(&(app.shared.width / 2)),
        *q.get("y").unwrap_or(&(app.shared.height / 2)),
    );
    if x >= app.shared.width || y >= app.shared.height {
        return error("Pixel out of bounds");
    }
    let latest = app.shared.latest.lock().unwrap().clone();
    match latest.map(|l| l.full()) {
        Some(f) => {
            let i = y * app.shared.width + x;
            Json(serde_json::json!({"x":x,"y":y,"optical_depth_m":f.depth[i],"object_id":f.ids[i]}))
                .into_response()
        }
        None => StatusCode::SERVICE_UNAVAILABLE.into_response(),
    }
}
async fn health(State(app): State<App>) -> Response {
    let ready = app.shared.latest.lock().unwrap().is_some();
    let ok = ready
        && app
            .encoder
            .as_ref()
            .is_none_or(|f| f.load(Ordering::Relaxed));
    (if ok{StatusCode::OK}else{StatusCode::SERVICE_UNAVAILABLE},Json(serde_json::json!({"ready":ready,"stream_writer_alive":app.encoder.as_ref().map(|f|f.load(Ordering::Relaxed))}))).into_response()
}
async fn root_description(State(app): State<App>, headers: axum::http::HeaderMap) -> Response {
    let host = headers
        .get(header::HOST)
        .and_then(|h| h.to_str().ok())
        .unwrap_or("127.0.0.1");
    (
        [(header::CONTENT_TYPE, "text/xml; charset=utf-8")],
        crate::discovery::root_description(&app.shared, host),
    )
        .into_response()
}
