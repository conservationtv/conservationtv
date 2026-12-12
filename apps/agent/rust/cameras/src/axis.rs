//! An Axis camera, controlled by VAPIX's PTZ API (`/axis-cgi/com/ptz.cgi`) on its web server
//! (`@conservationtv/cameras/control`, axis.ts). Pan and tilt are degrees there too; zoom and focus are steps of the
//! camera's own range (1 to 9999 on most), which `query=limits` gives, and continuous moves are speeds from -100 to
//! 100. What it can do is asked of the camera, since a fixed camera and a PTZ one are registered alike: a camera whose
//! limits give no travel on an axis doesn't have it.
//!
//! Each axis moves on its own (checked on an AXIS M5074): a continuous move on one carries on through a move to a place
//! on another, and a continuous speed of 0 stops that axis's move to a place too. So a request names only the axes it
//! means to change. Pan and tilt share one continuous parameter, so a drive naming either sets both.

use std::collections::HashMap;

use async_trait::async_trait;
use parking_lot::Mutex;
use url::Url;

use crate::contract::{
    Axes, AxisSettings, CameraAxis, CameraCapabilities, CameraCredentials, CameraMove,
    CameraOption, CameraOptionValues, CameraPosition, Offset, Point, Range, Region,
};
use crate::digest::{ChallengeAnswerer, fetch_with_credentials};
use crate::driver::{CameraDriver, CameraError};

const PTZ_PATH: &str = "/axis-cgi/com/ptz.cgi";
const PARAM_PATH: &str = "/axis-cgi/param.cgi";

/// The picture `center` and `areazoom` coordinates are given in: any size does, since the camera scales from it.
const PICTURE_WIDTH: f64 = 1920.0;
const PICTURE_HEIGHT: f64 = 1080.0;

/// The most `areazoom` zooms in by at once, as a percentage: a region a hundredth of the picture's width.
const MAX_AREA_ZOOM: f64 = 10_000.0;

/// VAPIX's fastest continuous move.
const FULL_SPEED: f64 = 100.0;

const AUTOFOCUS: &str = "autofocus";
const IR_CUT_FILTER: &str = "ircutfilter";
const IR_CUT_FILTER_PARAMETER: &str = "PTZ.Various.V1.IrCutFilter";
const IR_CUT_SUPPORT_GROUP: &str = "PTZ.Support.S1";

/// `Math.round`: halves rounded up, as the TypeScript driver rounds.
fn js_round(value: f64) -> f64 {
    (value + 0.5).floor()
}

/// A number as JavaScript's `String()` writes it, for the ones VAPIX is sent.
fn js_string(value: f64) -> String {
    if value == 0.0 {
        "0".to_owned()
    } else {
        format!("{value}")
    }
}

/// JavaScript's `Number()` of what VAPIX said: NaN for nothing, nought for blank.
fn js_number(value: Option<&String>) -> f64 {
    match value.map(|value| value.trim()) {
        None => f64::NAN,
        Some("") => 0.0,
        Some(value) => value.parse().unwrap_or(f64::NAN),
    }
}

/// VAPIX's `name=value` lines, by lowercase name: a `root.` prefix, as `param.cgi` gives, is dropped.
fn parse_lines(body: &str) -> HashMap<String, String> {
    let mut values = HashMap::new();
    for line in body.lines() {
        let Some(equals) = line.find('=') else {
            continue;
        };
        if equals == 0 {
            continue;
        }
        let name = line[..equals].trim();
        let name = name.strip_prefix("root.").unwrap_or(name);
        values.insert(name.to_lowercase(), line[equals + 1..].trim().to_owned());
    }
    values
}

/// The range between two of the camera's limits, when it has both and they are apart.
fn range_of(limits: &HashMap<String, String>, axis: &str) -> Option<Range> {
    let min = js_number(limits.get(&format!("min{axis}")));
    let max = js_number(limits.get(&format!("max{axis}")));
    if !min.is_finite() || !max.is_finite() || max <= min {
        return None;
    }
    Some(Range { min, max })
}

/// How far each axis the camera has travels: pan and tilt in degrees, zoom and focus in its own steps.
#[derive(Debug, Clone, Copy)]
struct Limits {
    pan: Option<Range>,
    tilt: Option<Range>,
    zoom: Option<Range>,
    focus: Option<Range>,
}

impl Limits {
    fn get(&self, axis: CameraAxis) -> Option<Range> {
        match axis {
            CameraAxis::Pan => self.pan,
            CameraAxis::Tilt => self.tilt,
            CameraAxis::Zoom => self.zoom,
            CameraAxis::Focus => self.focus,
        }
    }
}

/// A fraction of a range, as one of the camera's steps.
fn to_steps(fraction: f64, range: Range) -> f64 {
    js_round(range.min + fraction * (range.max - range.min))
}

/// One of the camera's steps, as a fraction of its range.
fn to_fraction(steps: f64, range: Range) -> f64 {
    ((steps - range.min) / (range.max - range.min)).clamp(0.0, 1.0)
}

/// A velocity as VAPIX's speed, -100 to 100: an axis left out is not moved.
fn speed(velocity: Option<f64>) -> String {
    js_string(js_round(velocity.unwrap_or(0.0) * FULL_SPEED))
}

/// The moves a camera with these limits takes.
fn moves_of(limits: &Limits) -> Vec<CameraMove> {
    let turns = limits.pan.is_some() || limits.tilt.is_some();
    if !turns && limits.zoom.is_none() {
        return Vec::new();
    }
    let mut moves = vec![
        CameraMove::Absolute,
        CameraMove::Relative,
        CameraMove::Continuous,
    ];
    // Centring on a point of the picture needs both axes.
    if limits.pan.is_some() && limits.tilt.is_some() {
        moves.push(CameraMove::Point);
        moves.push(CameraMove::Region);
    }
    moves
}

/// The axis's range, for a command that needs it.
fn required(range: Option<Range>, axis: &str) -> Result<Range, CameraError> {
    range.ok_or_else(|| CameraError::Unsupported(axis.to_owned()))
}

/// A request's parameters, in order, each name once.
#[derive(Default)]
struct Parameters(Vec<(String, String)>);

impl Parameters {
    fn set(&mut self, name: &str, value: impl Into<String>) {
        let value = value.into();
        match self.0.iter_mut().find(|(existing, _)| existing == name) {
            Some(entry) => entry.1 = value,
            None => self.0.push((name.to_owned(), value)),
        }
    }

    fn with(name: &str, value: impl Into<String>) -> Self {
        let mut parameters = Self::default();
        parameters.set(name, value);
        parameters
    }

    /// The picture `center` and `areazoom` coordinates are in.
    fn picture() -> Self {
        let mut parameters = Self::default();
        parameters.set("imagewidth", js_string(PICTURE_WIDTH));
        parameters.set("imageheight", js_string(PICTURE_HEIGHT));
        parameters
    }
}

/// What `query=position` reported, in the contract's units, on the axes the camera has.
fn position_of(reported: &HashMap<String, String>, limits: &Limits) -> CameraPosition {
    let mut position = CameraPosition::default();
    for axis in CameraAxis::ALL {
        let value = js_number(reported.get(axis.as_str()));
        let Some(range) = limits.get(axis) else {
            continue;
        };
        if !value.is_finite() {
            continue;
        }
        let value = match axis {
            CameraAxis::Pan | CameraAxis::Tilt => value,
            CameraAxis::Zoom | CameraAxis::Focus => to_fraction(value, range),
        };
        position.set(axis, Some(value));
    }
    position
}

/// An Axis camera, as VAPIX reaches it.
pub struct AxisDriver {
    base: Url,
    http: reqwest::Client,
    answerer: ChallengeAnswerer,
    /// The camera's limits, once it has given them: they don't change while it runs.
    limits: Mutex<Option<Limits>>,
}

impl AxisDriver {
    pub fn new(
        settings: &AxisSettings,
        credentials: Option<&CameraCredentials>,
    ) -> Result<Self, url::ParseError> {
        Ok(Self {
            base: Url::parse(&settings.host)?,
            http: reqwest::Client::new(),
            answerer: ChallengeAnswerer::new(credentials.cloned()),
            limits: Mutex::new(None),
        })
    }

    /// The camera's limits, asked once: a camera with no PTZ API at all has none.
    async fn read_limits(&self) -> Result<Limits, CameraError> {
        if let Some(limits) = *self.limits.lock() {
            return Ok(limits);
        }
        let reported = match self.query("limits").await {
            Ok(reported) => reported,
            // A camera that answers, but not to this, is a fixed one; one that doesn't answer isn't known yet.
            Err(CameraError::Refused(_)) => HashMap::new(),
            Err(error) => return Err(error),
        };
        let limits = Limits {
            pan: range_of(&reported, "pan"),
            tilt: range_of(&reported, "tilt"),
            zoom: range_of(&reported, "zoom"),
            focus: range_of(&reported, "focus"),
        };
        *self.limits.lock() = Some(limits);
        Ok(limits)
    }

    /// The IR cut filter as an option, when the camera says it has one: with `auto` when it can switch it itself.
    async fn ir_cut_filter_option(&self) -> Option<CameraOption> {
        let support = self.parameters(IR_CUT_SUPPORT_GROUP).await.ok()?;
        let prefix = IR_CUT_SUPPORT_GROUP.to_lowercase();
        if support
            .get(&format!("{prefix}.ircutfilter"))
            .map(String::as_str)
            != Some("true")
        {
            return None;
        }
        let automatic = support
            .get(&format!("{prefix}.autoircutfilter"))
            .map(String::as_str)
            == Some("true");
        let values = if automatic {
            vec!["auto", "on", "off"]
        } else {
            vec!["on", "off"]
        };
        Some(CameraOption {
            key: IR_CUT_FILTER.to_owned(),
            label: "IR cut filter".to_owned(),
            values: values.into_iter().map(str::to_owned).collect(),
        })
    }

    async fn query(&self, what: &str) -> Result<HashMap<String, String>, CameraError> {
        self.ptz(Parameters::with("query", what)).await
    }

    /// One call to the PTZ API, with nothing to send when there is nothing to ask.
    async fn ptz(
        &self,
        mut parameters: Parameters,
    ) -> Result<HashMap<String, String>, CameraError> {
        if parameters.0.is_empty() {
            return Ok(HashMap::new());
        }
        parameters.set("camera", "1");
        self.call(PTZ_PATH, parameters).await
    }

    async fn parameters(&self, group: &str) -> Result<HashMap<String, String>, CameraError> {
        let mut parameters = Parameters::with("action", "list");
        parameters.set("group", group);
        self.call(PARAM_PATH, parameters).await
    }

    /// One request to the camera's web server, under the path it is registered at, to the lines it answers with.
    async fn call(
        &self,
        path: &str,
        parameters: Parameters,
    ) -> Result<HashMap<String, String>, CameraError> {
        let mut url = self.base.clone();
        url.set_path(&format!("{}{path}", self.base.path().trim_end_matches('/')));
        url.set_query(None);
        url.query_pairs_mut().extend_pairs(parameters.0.iter());
        let unanswered = |error: reqwest::Error| {
            CameraError::Failure(format!("The camera did not answer: {error}"))
        };
        let response = fetch_with_credentials(&self.http, &self.answerer, &url)
            .await
            .map_err(unanswered)?;
        let status = response.status();
        let body = response.text().await.map_err(unanswered)?;
        // VAPIX says some failures in the body of a `200`, as an `Error:` line.
        let refusal = refusal_of(&body);
        if !status.is_success() || refusal.is_some() {
            let detail = refusal.unwrap_or(body.as_str()).trim();
            let detail: String = detail.chars().take(200).collect();
            let message = format!("The camera refused: HTTP {} {detail}", status.as_u16());
            return Err(CameraError::Refused(message.trim().to_owned()));
        }
        Ok(parse_lines(&body))
    }
}

/// The detail of an `Error:` line, as VAPIX says some failures in a `200`'s body: `# Error: …` or `Error …`.
fn refusal_of(body: &str) -> Option<&str> {
    body.lines().find_map(|line| {
        let rest = line.strip_prefix('#').unwrap_or(line).trim_start();
        if rest.len() < 5 || !rest[..5].eq_ignore_ascii_case("error") {
            return None;
        }
        let rest = &rest[5..];
        Some(rest.strip_prefix(':').unwrap_or(rest).trim_start())
    })
}

#[async_trait]
impl CameraDriver for AxisDriver {
    async fn capabilities(&self) -> Result<CameraCapabilities, CameraError> {
        let limits = self.read_limits().await?;
        let mut options = Vec::new();
        if limits.focus.is_some() {
            options.push(CameraOption {
                key: AUTOFOCUS.to_owned(),
                label: "Autofocus".to_owned(),
                values: vec!["on".to_owned(), "off".to_owned()],
            });
        }
        if let Some(ir_cut_filter) = self.ir_cut_filter_option().await {
            options.push(ir_cut_filter);
        }
        Ok(CameraCapabilities {
            moves: moves_of(&limits),
            pan: limits.pan,
            tilt: limits.tilt,
            zoom: limits.zoom.is_some(),
            focus: limits.focus.is_some(),
            options,
            actions: Vec::new(),
        })
    }

    async fn position(&self) -> Result<CameraPosition, CameraError> {
        let limits = self.read_limits().await?;
        let reported = self.query("position").await?;
        Ok(position_of(&reported, &limits))
    }

    async fn options(&self) -> Result<CameraOptionValues, CameraError> {
        let mut values = CameraOptionValues::new();
        let reported = self.query("position").await?;
        if let Some(autofocus) = reported.get(AUTOFOCUS) {
            values.insert(AUTOFOCUS.to_owned(), autofocus.clone());
        }
        if let Ok(ir_cut_filter) = self.parameters(IR_CUT_FILTER_PARAMETER).await
            && let Some(filter) = ir_cut_filter.get(&IR_CUT_FILTER_PARAMETER.to_lowercase())
        {
            values.insert(IR_CUT_FILTER.to_owned(), filter.clone());
        }
        Ok(values)
    }

    async fn move_to(&self, target: &Axes) -> Result<(), CameraError> {
        let limits = self.read_limits().await?;
        // Each axis the target names, in the camera's units: pan and tilt as they are, zoom and focus as its steps.
        let mut parameters = Parameters::default();
        if let Some(pan) = target.pan {
            parameters.set("pan", js_string(pan));
        }
        if let Some(tilt) = target.tilt {
            parameters.set("tilt", js_string(tilt));
        }
        if let Some(zoom) = target.zoom {
            parameters.set(
                "zoom",
                js_string(to_steps(zoom, required(limits.zoom, "zoom")?)),
            );
        }
        if let Some(focus) = target.focus {
            parameters.set(
                "focus",
                js_string(to_steps(focus, required(limits.focus, "focus")?)),
            );
        }
        self.ptz(parameters).await.map(drop)
    }

    async fn move_by(&self, offset: &Offset) -> Result<(), CameraError> {
        let limits = self.read_limits().await?;
        let mut parameters = Parameters::default();
        if let Some(pan) = offset.pan {
            parameters.set("rpan", js_string(pan));
        }
        if let Some(tilt) = offset.tilt {
            parameters.set("rtilt", js_string(tilt));
        }
        if let Some(zoom) = offset.zoom {
            let range = required(limits.zoom, "zoom")?;
            parameters.set("rzoom", js_string(js_round(zoom * (range.max - range.min))));
        }
        self.ptz(parameters).await.map(drop)
    }

    async fn move_to_point(&self, point: &Point) -> Result<(), CameraError> {
        let mut parameters = Parameters::picture();
        let x = js_round(point.x * PICTURE_WIDTH);
        let y = js_round(point.y * PICTURE_HEIGHT);
        parameters.set("center", format!("{},{}", js_string(x), js_string(y)));
        self.ptz(parameters).await.map(drop)
    }

    async fn move_to_region(&self, region: &Region) -> Result<(), CameraError> {
        let x = js_round((region.x + region.width / 2.0) * PICTURE_WIDTH);
        let y = js_round((region.y + region.height / 2.0) * PICTURE_HEIGHT);
        // Zoom in by however much makes the region's longer side fill the picture, as a percentage.
        let zoom = MAX_AREA_ZOOM.min(js_round(100.0 / region.width.max(region.height)));
        let mut parameters = Parameters::picture();
        parameters.set(
            "areazoom",
            format!("{},{},{}", js_string(x), js_string(y), js_string(zoom)),
        );
        self.ptz(parameters).await.map(drop)
    }

    async fn drive(&self, velocity: &Axes) -> Result<(), CameraError> {
        // Only the axes named: one left out keeps doing what it was, such as zooming to where the slider sent it.
        let mut parameters = Parameters::default();
        if velocity.pan.is_some() || velocity.tilt.is_some() {
            parameters.set(
                "continuouspantiltmove",
                format!("{},{}", speed(velocity.pan), speed(velocity.tilt)),
            );
        }
        if velocity.zoom.is_some() {
            parameters.set("continuouszoommove", speed(velocity.zoom));
        }
        if velocity.focus.is_some() {
            parameters.set("continuousfocusmove", speed(velocity.focus));
        }
        self.ptz(parameters).await.map(drop)
    }

    async fn stop(&self, axes: &[CameraAxis]) -> Result<(), CameraError> {
        let limits = self.read_limits().await?;
        // Only the axes asked for that the camera has: it refuses a request naming one it doesn't, without stopping
        // the others.
        let has = |axis: CameraAxis| axes.contains(&axis) && limits.get(axis).is_some();
        let mut parameters = Parameters::default();
        if has(CameraAxis::Pan) || has(CameraAxis::Tilt) {
            parameters.set("continuouspantiltmove", "0,0");
        }
        if has(CameraAxis::Zoom) {
            parameters.set("continuouszoommove", "0");
        }
        if has(CameraAxis::Focus) {
            parameters.set("continuousfocusmove", "0");
        }
        self.ptz(parameters).await.map(drop)
    }

    async fn configure(&self, key: &str, value: &str) -> Result<(), CameraError> {
        if key != AUTOFOCUS && key != IR_CUT_FILTER {
            return Err(CameraError::Unsupported(format!("set `{key}`")));
        }
        self.ptz(Parameters::with(key, value)).await.map(drop)
    }

    async fn run(&self, action: &str) -> Result<(), CameraError> {
        Err(CameraError::Unsupported(format!("run `{action}`")))
    }
}
