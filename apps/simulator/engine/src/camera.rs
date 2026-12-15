use crate::model::CameraModel;
use anyhow::{Result, bail, ensure};
use serde::Serialize;
use std::collections::BTreeMap;

#[derive(Clone, Copy, Debug, PartialEq, Serialize, serde::Deserialize)]
#[serde(default)]
pub struct Optics {
    pub wide_fov_degrees: f32,
    pub tele_fov_degrees: f32,
    pub min_focus_m: f32,
    pub max_focus_m: f32,
    pub defocus_scale: f32,
}
impl Default for Optics {
    fn default() -> Self {
        Self {
            wide_fov_degrees: 70.,
            tele_fov_degrees: 70. / 12.,
            min_focus_m: 1.,
            max_focus_m: 1000.,
            defocus_scale: 22.,
        }
    }
}
impl Optics {
    pub fn validate(self) -> Result<()> {
        let o = self;
        ensure!(
            [
                o.wide_fov_degrees,
                o.tele_fov_degrees,
                o.min_focus_m,
                o.max_focus_m,
                o.defocus_scale
            ]
            .into_iter()
            .all(f32::is_finite)
                && o.tele_fov_degrees > 0.
                && o.wide_fov_degrees < 179.
                && o.wide_fov_degrees >= o.tele_fov_degrees
                && o.min_focus_m >= 0.01
                && o.max_focus_m > o.min_focus_m
                && o.max_focus_m <= 1000.
                && o.defocus_scale >= 0.
                && o.defocus_scale <= 100.,
            "Invalid optics: need 0 < tele <= wide < 179 degrees, 0.01 <= min focus < max focus <= 1000 m, and defocus 0..100"
        );
        Ok(())
    }
    fn focus_value(self, distance: f32) -> f32 {
        1. + 9998.
            * (1. / self.min_focus_m - 1. / distance.clamp(self.min_focus_m, self.max_focus_m))
            / (1. / self.min_focus_m - 1. / self.max_focus_m)
    }
}
#[derive(Clone, Copy, Serialize)]
pub struct Pose {
    pub pan: f32,
    pub tilt: f32,
    pub zoom: f32,
    pub focus: f32,
    pub optics: Optics,
}
impl Default for Pose {
    fn default() -> Self {
        Self {
            pan: 0.,
            tilt: 0.,
            zoom: 1.,
            focus: 9000.,
            optics: Optics::default(),
        }
    }
}
impl Pose {
    pub fn fov(self) -> f32 {
        self.optics.wide_fov_degrees
            / (1.
                + (self.zoom - 1.) / 9998.
                    * (self.optics.wide_fov_degrees / self.optics.tele_fov_degrees - 1.))
    }
    pub fn focus_distance(self) -> f32 {
        1. / (1. / self.optics.min_focus_m
            - (self.focus - 1.) / 9998.
                * (1. / self.optics.min_focus_m - 1. / self.optics.max_focus_m))
    }
}
#[derive(Clone, Serialize)]
pub struct Camera {
    pub actual: Pose,
    pub target: Pose,
    pub autofocus: bool,
    pub speed: f32,
    pub velocity: [f32; 4],
    pub time: f64,
    pub paused: bool,
    pub presets: BTreeMap<String, Pose>,
    pub af_distance: f32,
    /// VAPIX parameters a client reads and writes through `param.cgi`.
    pub settings: Settings,
    /// The hardware: speeds, limits, home, and whether it pans, tilts and zooms.
    pub model: CameraModel,
    /// The scene's light, the IR cut filter and the IR illuminator.
    pub daynight: crate::daynight::DayNight,
}
/// The `param.cgi` parameters the simulator keeps. `MaxProportionalSpeed` is the PTZ speed
/// ×10 (the simulator has no separate proportional-speed model), so either sets the other.
/// `QuickZoom` and `FocusAutoType` are stored and reported; they don't change rendering.
#[derive(Clone, Serialize)]
pub struct Settings {
    pub quick_zoom: bool,
    pub focus_auto_type: &'static str,
    /// Advertise over Bonjour (mDNS), and under which name (`None`: `AXIS <product> - <MAC>`).
    pub bonjour: bool,
    pub bonjour_name: Option<String>,
    /// Answer UPnP (SSDP) searches and announce over it.
    pub upnp: bool,
}
impl Default for Settings {
    fn default() -> Self {
        Self {
            quick_zoom: false,
            // What nearly every Axis PTZ ships with.
            focus_auto_type: "assisted",
            bonjour: true,
            bonjour_name: None,
            upnp: true,
        }
    }
}
pub const PARAMETERS: [&str; 9] = [
    "PTZ.Various.V1.MaxProportionalSpeed",
    "PTZ.UserAdv.U1.QuickZoom",
    "PTZ.UserAdv.U1.FocusAutoType",
    "Network.Bonjour.Enabled",
    "Network.Bonjour.FriendlyName",
    "Network.UPnP.Enabled",
    "PTZ.Support.S1.IrCutFilter",
    "PTZ.Support.S1.AutoIrCutFilter",
    "PTZ.Various.V1.IrCutFilter",
];
impl Default for Camera {
    fn default() -> Self {
        Self {
            actual: Pose::default(),
            target: Pose::default(),
            autofocus: true,
            speed: 50.,
            velocity: [0.; 4],
            time: 0.,
            paused: false,
            presets: BTreeMap::new(),
            af_distance: 20.,
            settings: Settings::default(),
            model: CameraModel::default(),
            daynight: Default::default(),
        }
    }
}
fn approach(a: f32, b: f32, d: f32) -> f32 {
    a + (b - a).clamp(-d, d)
}
pub fn wrap(a: f32) -> f32 {
    (a + 180.).rem_euclid(360.) - 180.
}
impl Camera {
    /// A camera of `model` at its home pose, with the model's lens or else the scene's.
    pub fn new(model: CameraModel, scene_optics: Optics) -> Self {
        let optics = model.lens.unwrap_or(scene_optics);
        let mut camera = Self::default();
        camera.actual.optics = optics;
        if optics != Optics::default() {
            camera.actual.focus = optics.focus_value(1.);
            camera.af_distance = 1.;
        }
        camera.actual.pan = model.home.pan;
        camera.actual.tilt = model.home.tilt;
        camera.actual.zoom = model.home.zoom;
        camera.target = camera.actual;
        camera.model = model;
        camera
    }
    /// Swaps the hardware while the camera runs: a new lens takes effect at once, and the
    /// pose is brought inside the new limits (a fixed camera goes straight to home).
    pub fn set_model(&mut self, model: CameraModel, scene_optics: Optics) {
        let optics = model.lens.unwrap_or(scene_optics);
        self.actual.optics = optics;
        self.target.optics = optics;
        self.model = model;
        if !self.model.ptz {
            let home = self.home_pose();
            self.velocity[..3].fill(0.);
            for pose in [&mut self.actual, &mut self.target] {
                pose.pan = home.pan;
                pose.tilt = home.tilt;
                pose.zoom = home.zoom;
            }
        }
        for pose in [&mut self.actual, &mut self.target] {
            pose.pan = self.model.clamp_pan(pose.pan);
            pose.tilt = pose
                .tilt
                .clamp(self.model.tilt.min_degrees, self.model.tilt.max_degrees);
        }
    }
    fn home_pose(&self) -> Pose {
        Pose {
            pan: self.model.home.pan,
            tilt: self.model.home.tilt,
            zoom: self.model.home.zoom,
            ..self.actual
        }
    }
    pub fn tick(&mut self, dt: f32) {
        self.time += dt as f64;
        let m = &self.model;
        let rates = [
            m.pan.max_speed_dps * self.speed / 100.,
            m.tilt.max_speed_dps * self.speed / 100.,
            9998. / m.zoom_seconds,
            9998. / m.focus_seconds,
        ];
        let (tilt_lo, tilt_hi) = (m.tilt.min_degrees, m.tilt.max_degrees);
        let continuous = m.continuous_pan();
        let mut a = [
            self.actual.pan,
            self.actual.tilt,
            self.actual.zoom,
            self.actual.focus,
        ];
        let mut t = [
            self.target.pan,
            self.target.tilt,
            self.target.zoom,
            self.target.focus,
        ];
        if self.autofocus {
            t[3] = self.actual.optics.focus_value(self.af_distance);
        }
        for i in 0..4 {
            if self.velocity[i] != 0. {
                a[i] += self.velocity[i] / 100. * rates[i] * dt;
                t[i] = a[i];
            } else if i == 0 && continuous {
                a[i] += wrap(t[i] - a[i]).clamp(-rates[i] * dt, rates[i] * dt);
            } else {
                a[i] = approach(a[i], t[i], rates[i] * dt);
            }
        }
        a[0] = self.model.clamp_pan(a[0]);
        a[1] = a[1].clamp(tilt_lo, tilt_hi);
        a[2] = a[2].clamp(1., 9999.);
        a[3] = a[3].clamp(1., 9999.);
        t[0] = self.model.clamp_pan(t[0]);
        t[1] = t[1].clamp(tilt_lo, tilt_hi);
        t[2] = t[2].clamp(1., 9999.);
        t[3] = t[3].clamp(1., 9999.);
        self.actual = Pose {
            pan: a[0],
            tilt: a[1],
            zoom: a[2],
            focus: a[3],
            optics: self.actual.optics,
        };
        self.target = Pose {
            pan: t[0],
            tilt: t[1],
            zoom: t[2],
            focus: t[3],
            optics: self.target.optics,
        };
    }
    /// Applies a `ptz.cgi` request. `frame` is the output size, which `areazoom` and `center`
    /// coordinates refer to unless the request gives `imagewidth` and `imageheight`.
    pub fn command(
        &mut self,
        q: &BTreeMap<String, String>,
        frame: (usize, usize),
    ) -> Result<String> {
        // Work on a clone so malformed multi-parameter requests cannot partially move a camera.
        let mut next = self.clone();
        let reply = next.apply(q, frame)?;
        *self = next;
        Ok(reply)
    }
    /// Whether pan, tilt or zoom is moving or still travelling to a target (focus isn't PTZ).
    pub fn is_moving(&self) -> bool {
        self.velocity[..3].iter().any(|v| *v != 0.)
            || wrap(self.target.pan - self.actual.pan).abs() > 0.01
            || (self.target.tilt - self.actual.tilt).abs() > 0.01
            || (self.target.zoom - self.actual.zoom).abs() > 0.5
    }
    /// A `param.cgi` value, by name without `root.`.
    pub fn parameter(&self, name: &str) -> Option<String> {
        Some(match name {
            "PTZ.Various.V1.MaxProportionalSpeed" => format!("{}", (self.speed * 10.).round()),
            "PTZ.UserAdv.U1.QuickZoom" => self.settings.quick_zoom.to_string(),
            "PTZ.UserAdv.U1.FocusAutoType" => self.settings.focus_auto_type.into(),
            "Network.Bonjour.Enabled" => yes_no(self.settings.bonjour),
            "Network.Bonjour.FriendlyName" => {
                self.settings.bonjour_name.clone().unwrap_or_default()
            }
            "Network.UPnP.Enabled" => yes_no(self.settings.upnp),
            "PTZ.Support.S1.IrCutFilter" | "PTZ.Support.S1.AutoIrCutFilter" => "true".into(),
            "PTZ.Various.V1.IrCutFilter" => self.daynight.ir_cut_filter.as_str().into(),
            _ => return None,
        })
    }
    /// Sets a `param.cgi` value, by name without `root.`, validating it as the camera would.
    pub fn set_parameter(&mut self, name: &str, value: &str) -> Result<()> {
        match name {
            "PTZ.Various.V1.MaxProportionalSpeed" => {
                let v: f32 = value.parse()?;
                ensure!(
                    v.is_finite() && (1. ..=1000.).contains(&v),
                    "MaxProportionalSpeed must be 1..1000"
                );
                self.speed = (v / 10.).round().clamp(1., 100.);
            }
            "PTZ.UserAdv.U1.QuickZoom" => {
                self.settings.quick_zoom = match value {
                    "true" | "yes" => true,
                    "false" | "no" => false,
                    _ => bail!("QuickZoom must be true or false"),
                }
            }
            "PTZ.UserAdv.U1.FocusAutoType" => {
                self.settings.focus_auto_type = match value {
                    "normal" => "normal",
                    "assisted" => "assisted",
                    _ => bail!("FocusAutoType must be normal or assisted"),
                }
            }
            "Network.Bonjour.Enabled" => self.settings.bonjour = boolean(value)?,
            "Network.UPnP.Enabled" => self.settings.upnp = boolean(value)?,
            "PTZ.Various.V1.IrCutFilter" => self
                .daynight
                .set_ir_cut_filter(crate::daynight::IrCutFilter::parse(value)?),
            "Network.Bonjour.FriendlyName" => {
                ensure!(
                    value.len() <= 48 && !value.chars().any(char::is_control),
                    "FriendlyName must be at most 48 bytes"
                );
                self.settings.bonjour_name = (!value.is_empty()).then(|| value.to_owned());
            }
            _ => bail!("Unknown parameter {name}"),
        }
        Ok(())
    }
    fn apply(&mut self, q: &BTreeMap<String, String>, frame: (usize, usize)) -> Result<String> {
        let allowed = [
            "camera",
            "query",
            "pan",
            "tilt",
            "zoom",
            "focus",
            "rpan",
            "rtilt",
            "rzoom",
            "rfocus",
            "autofocus",
            "continuouspantiltmove",
            "continuouszoommove",
            "continuousfocusmove",
            "move",
            "speed",
            "setserverpresetname",
            "removeserverpresetname",
            "gotoserverpresetname",
            "areazoom",
            "center",
            "imagewidth",
            "imageheight",
            "ircutfilter",
        ];
        for k in q.keys() {
            if !allowed.contains(&k.as_str()) {
                bail!("Unsupported parameter: {k}");
            }
        }
        if q.get("camera").is_some_and(|v| v != "1") {
            bail!("Only camera=1 is supported");
        }
        const MOVES: [&str; 13] = [
            "pan",
            "tilt",
            "zoom",
            "rpan",
            "rtilt",
            "rzoom",
            "continuouspantiltmove",
            "continuouszoommove",
            "areazoom",
            "center",
            "move",
            "gotoserverpresetname",
            "setserverpresetname",
        ];
        if !self.model.ptz
            && let Some(k) = MOVES.iter().find(|k| q.contains_key(**k))
        {
            bail!("{k}: this camera ({}) has no PTZ", self.model.name);
        }
        let (pan_lo, pan_hi) = if self.model.continuous_pan() {
            (-180., 180.)
        } else {
            (self.model.pan.min_degrees, self.model.pan.max_degrees)
        };
        let (tilt_lo, tilt_hi) = (self.model.tilt.min_degrees, self.model.tilt.max_degrees);
        let num = |k: &str, lo: f32, hi: f32| -> Result<Option<f32>> {
            q.get(k)
                .map(|v| {
                    let n = v.parse::<f32>()?;
                    if !n.is_finite() || !(lo..=hi).contains(&n) {
                        bail!("{k} must be between {lo} and {hi}");
                    }
                    Ok(n)
                })
                .transpose()
        };
        if let Some(n) = num("speed", 1., 100.)? {
            self.speed = n;
        }
        if let Some(n) = q.get("autofocus") {
            match n.as_str() {
                "on" => {
                    self.autofocus = true;
                    self.velocity[3] = 0.;
                }
                "off" => self.autofocus = false,
                _ => bail!("autofocus must be on or off"),
            };
        }
        for (i, (abs, rel, lo, hi)) in [
            ("pan", "rpan", pan_lo, pan_hi),
            ("tilt", "rtilt", tilt_lo, tilt_hi),
            ("zoom", "rzoom", 1., 9999.),
            ("focus", "rfocus", 1., 9999.),
        ]
        .into_iter()
        .enumerate()
        {
            let n = num(abs, lo, hi)?;
            let r = num(rel, -(hi - lo), hi - lo)?;
            if n.is_some() && r.is_some() {
                bail!("Cannot combine {abs} and {rel}");
            }
            let a = [
                self.actual.pan,
                self.actual.tilt,
                self.actual.zoom,
                self.actual.focus,
            ][i];
            if let Some(v) = n.or(r.map(|v| a + v)) {
                let v = if i == 0 {
                    self.model.clamp_pan(v)
                } else {
                    v.clamp(lo, hi)
                };
                match i {
                    0 => self.target.pan = v,
                    1 => self.target.tilt = v,
                    2 => self.target.zoom = v,
                    _ => {
                        self.target.focus = v;
                        self.autofocus = false;
                    }
                }
                self.velocity[i] = 0.;
            }
        }
        if let Some(v) = q.get("ircutfilter") {
            self.daynight
                .set_ir_cut_filter(crate::daynight::IrCutFilter::parse(v)?);
        }
        self.area(q, frame)?;
        if let Some(v) = q.get("continuouspantiltmove") {
            let v = v
                .split(',')
                .map(str::parse::<f32>)
                .collect::<std::result::Result<Vec<_>, _>>()?;
            if v.len() != 2 || v.iter().any(|n| !n.is_finite() || n.abs() > 100.) {
                bail!("continuouspantiltmove needs two speeds in -100..100");
            }
            self.velocity[0] = v[0];
            self.velocity[1] = v[1];
            self.target.pan = self.actual.pan;
            self.target.tilt = self.actual.tilt;
        }
        for (key, i) in [("continuouszoommove", 2), ("continuousfocusmove", 3)] {
            if let Some(v) = num(key, -100., 100.)? {
                self.velocity[i] = v;
                if i == 2 {
                    self.target.zoom = self.actual.zoom;
                } else {
                    self.target.focus = self.actual.focus;
                    self.autofocus = false;
                }
            }
        }
        if let Some(v) = q.get("move") {
            match v.as_str() {
                "stop" => {
                    self.velocity = [0.; 4];
                    self.target = self.actual;
                }
                "home" => {
                    self.target = Pose {
                        focus: self.target.focus,
                        ..self.home_pose()
                    };
                    self.velocity = [0.; 4];
                }
                _ => bail!("Supported move values: home, stop"),
            }
        }
        for key in [
            "setserverpresetname",
            "removeserverpresetname",
            "gotoserverpresetname",
        ] {
            if let Some(n) = q.get(key) {
                if n.is_empty()
                    || n.chars().count() > 31
                    || n.chars().any(|c| c.is_control() || "\"<>~:".contains(c))
                {
                    bail!("Invalid preset name");
                }
                match key {
                    "setserverpresetname" => {
                        if self.presets.len() >= 64 && !self.presets.contains_key(n) {
                            bail!("Maximum 64 presets");
                        }
                        self.presets.insert(n.clone(), self.actual);
                    }
                    "removeserverpresetname" => {
                        if self.presets.remove(n).is_none() {
                            bail!("Unknown preset");
                        }
                    }
                    _ => {
                        self.target = *self
                            .presets
                            .get(n)
                            .ok_or_else(|| anyhow::anyhow!("Unknown preset"))?;
                        self.velocity = [0.; 4];
                    }
                }
            }
        }
        Ok(match q.get("query").map(String::as_str) {
            None => String::new(),
            Some("position") => format!(
                "pan={:0.4}\ntilt={:0.4}\nzoom={:0.0}\nfocus={:0.0}\nautofocus={}\n",
                self.actual.pan,
                self.actual.tilt,
                self.actual.zoom,
                self.actual.focus,
                if self.autofocus { "on" } else { "off" }
            ),
            Some("limits") if !self.model.ptz => "MinFocus=1\nMaxFocus=9999\n".into(),
            Some("limits") => format!(
                "MinPan={pan_lo}\nMaxPan={pan_hi}\nMinTilt={tilt_lo}\nMaxTilt={tilt_hi}\nMinZoom=1\nMaxZoom=9999\nMinFocus=1\nMaxFocus=9999\nMinFieldAngle={:.2}\nMaxFieldAngle={:.2}\n",
                self.actual.optics.tele_fov_degrees, self.actual.optics.wide_fov_degrees
            ),
            Some("presetposall" | "presetposcam") => self
                .presets
                .keys()
                .enumerate()
                .map(|(i, n)| format!("presetposno.{}={}\n", i + 1, n))
                .collect(),
            Some("speed") => format!("speed={}\n", self.speed),
            Some(v) => bail!("Unsupported query: {v}"),
        })
    }
    /// `areazoom=x,y,z` centres on pixel (x, y) and zooms by z/100 (above 100 zooms in);
    /// `center=x,y` only centres. Pixels refer to `imagewidth` × `imageheight`, else the output
    /// frame. The pixel's ray is turned exactly through the current tilt, not approximated.
    fn area(&mut self, q: &BTreeMap<String, String>, frame: (usize, usize)) -> Result<()> {
        let request = match (q.get("areazoom"), q.get("center")) {
            (Some(_), Some(_)) => bail!("Cannot combine areazoom and center"),
            (Some(v), None) => Some((v, 3, "areazoom")),
            (None, Some(v)) => Some((v, 2, "center")),
            (None, None) => None,
        };
        let Some((value, count, key)) = request else {
            ensure!(
                !q.contains_key("imagewidth") && !q.contains_key("imageheight"),
                "imagewidth and imageheight need areazoom or center"
            );
            return Ok(());
        };
        for other in ["pan", "tilt", "zoom", "rpan", "rtilt", "rzoom"] {
            ensure!(!q.contains_key(other), "Cannot combine {key} and {other}");
        }
        let n: Vec<f32> = value
            .split(',')
            .map(str::parse)
            .collect::<std::result::Result<_, _>>()?;
        ensure!(
            n.len() == count && n.iter().all(|v| v.is_finite()),
            "{key} needs {count} numbers"
        );
        let size = |k: &str, default: usize| -> Result<f32> {
            match q.get(k) {
                None => Ok(default as f32),
                Some(v) => {
                    let v: f32 = v.parse()?;
                    ensure!(
                        v.is_finite() && (1. ..=65535.).contains(&v),
                        "{k} must be 1..65535"
                    );
                    Ok(v)
                }
            }
        };
        let (w, h) = (size("imagewidth", frame.0)?, size("imageheight", frame.1)?);
        let (x, y) = (n[0], n[1]);
        ensure!(
            (0. ..=w).contains(&x) && (0. ..=h).contains(&y),
            "{key} point must lie inside the image"
        );
        let tan_h = (self.actual.fov().to_radians() / 2.).tan();
        let a = (2. * x / w - 1.) * tan_h;
        let b = -(2. * y / h - 1.) * tan_h * h / w;
        let t = self.actual.tilt.to_radians();
        // The ray in the pan's own frame: +Y ahead, +X right, +Z up.
        let (dx, dy, dz) = (a, t.cos() - b * t.sin(), t.sin() + b * t.cos());
        self.target.pan = self
            .model
            .clamp_pan(self.actual.pan + dx.atan2(dy).to_degrees());
        self.target.tilt = dz
            .atan2(dx.hypot(dy))
            .to_degrees()
            .clamp(self.model.tilt.min_degrees, self.model.tilt.max_degrees);
        self.target.zoom = self.actual.zoom;
        if count == 3 {
            ensure!(n[2] > 0., "areazoom zoom factor must be positive");
            let optics = self.actual.optics;
            let range = optics.wide_fov_degrees / optics.tele_fov_degrees - 1.;
            if range > 0. {
                let magnification = optics.wide_fov_degrees / self.actual.fov() * n[2] / 100.;
                self.target.zoom = (1. + (magnification - 1.) / range * 9998.).clamp(1., 9999.);
            }
        }
        self.velocity[0] = 0.;
        self.velocity[1] = 0.;
        self.velocity[2] = 0.;
        Ok(())
    }
}
fn yes_no(on: bool) -> String {
    if on { "yes" } else { "no" }.into()
}
fn boolean(value: &str) -> Result<bool> {
    match value {
        "yes" | "true" => Ok(true),
        "no" | "false" => Ok(false),
        _ => bail!("Expected yes or no"),
    }
}
