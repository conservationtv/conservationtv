//! The camera editor's side here: which model a camera is, editing that model (for every camera using it), or
//! overriding fields for this camera alone. The window edits the model as JSON; this validates and keeps it.

use axis_simulator::CameraModel;
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};

use crate::app::{App, Sim};
use crate::models;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Scope {
    /// Edit the model itself: every camera using it changes.
    Model,
    /// Override fields for this camera only.
    Camera,
}

/// The model to edit: `base` is the chosen model, `draft` that model with this camera's overrides in camera scope.
#[derive(Serialize)]
pub struct Draft {
    pub base: Value,
    pub draft: Value,
}

impl App {
    pub fn model_draft(&self, sim: u64, model_id: &str, scope: Scope) -> Result<Draft, String> {
        let camera = self.sim(sim)?;
        let model = self.models.model(model_id);
        let effective = match scope {
            Scope::Camera => model
                .with_overrides(&camera.overrides)
                .unwrap_or_else(|_| model.clone()),
            Scope::Model => model.clone(),
        };
        let json = |model: &CameraModel| serde_json::to_value(model).map_err(|e| e.to_string());
        Ok(Draft {
            base: json(&model)?,
            draft: json(&effective)?,
        })
    }

    /// Saves the editor: the model for every camera using it (or a new model, `as_new`), or this camera's overrides.
    pub fn save_camera_model(
        &mut self,
        sim: u64,
        model_id: &str,
        scope: Scope,
        draft: Value,
        as_new: bool,
    ) -> Result<(), String> {
        self.sim(sim)?;
        let mut model_id = model_id.to_owned();
        match scope {
            Scope::Model => {
                let mut model: CameraModel =
                    serde_json::from_value(draft).map_err(|e| e.to_string())?;
                if model.name.trim().is_empty() {
                    return Err("The model needs a name".into());
                }
                model.validate().map_err(|e| e.to_string())?;
                if as_new {
                    if self
                        .models
                        .entries
                        .iter()
                        .any(|e| e.model.name == model.name)
                    {
                        model.name = format!("{} copy", model.name);
                    }
                    model_id = self.models.new_id(&model.name);
                }
                self.models.save(&model_id, model)?;
            }
            Scope::Camera => {
                let base = self.models.model(&model_id);
                let base_json = serde_json::to_value(&base).map_err(|e| e.to_string())?;
                let overrides = diff(&draft, &base_json).unwrap_or(Value::Object(Map::new()));
                base.with_overrides(&overrides)
                    .map_err(|e| format!("{e:#}"))?;
                if let Some(camera) = self.sims.iter_mut().find(|s| s.id == sim) {
                    camera.overrides = overrides;
                }
            }
        }
        if let Some(camera) = self.sims.iter_mut().find(|s| s.id == sim) {
            camera.model_id = model_id.clone();
        }
        // Every camera on this model picks the change up, the edited one included.
        let affected: Vec<u64> = self
            .sims
            .iter()
            .filter(|s| s.model_id == model_id || s.id == sim)
            .map(|s| s.id)
            .collect();
        for id in affected {
            self.push_model(id);
        }
        self.save();
        Ok(())
    }

    /// Deletes a custom model (cameras on it fall back to the default), or reverts an edited built-in. Answers the
    /// model the editor shows next.
    pub fn remove_model(&mut self, model_id: &str) -> Result<String, String> {
        self.models.remove(model_id)?;
        let gone = self.models.get(model_id).is_none();
        let affected: Vec<u64> = self
            .sims
            .iter()
            .filter(|s| s.model_id == model_id)
            .map(|s| s.id)
            .collect();
        for camera in self
            .sims
            .iter_mut()
            .filter(|s| gone && s.model_id == model_id)
        {
            camera.model_id = models::DEFAULT_ID.into();
        }
        for camera in affected {
            self.push_model(camera);
        }
        self.save();
        Ok(if gone {
            models::DEFAULT_ID.into()
        } else {
            model_id.into()
        })
    }
}

/// What `value` changes from `base`, as a partial model; `None` when nothing does. Numbers compare at the model's own
/// precision (f32), so a value typed back unchanged isn't an override.
pub fn diff(value: &Value, base: &Value) -> Option<Value> {
    match (value, base) {
        (Value::Object(a), Value::Object(b)) => {
            let out: Map<String, Value> = a
                .iter()
                .filter_map(|(k, v)| match b.get(k) {
                    Some(bv) => diff(v, bv).map(|d| (k.clone(), d)),
                    None => Some((k.clone(), v.clone())),
                })
                .collect();
            (!out.is_empty()).then_some(Value::Object(out))
        }
        (Value::Number(a), Value::Number(b)) => {
            (a.as_f64().map(|n| n as f32) != b.as_f64().map(|n| n as f32)).then(|| value.clone())
        }
        _ => (value != base).then(|| value.clone()),
    }
}

/// How many values a camera's overrides change.
pub fn count(overrides: &Value) -> usize {
    match overrides {
        Value::Object(m) if m.is_empty() => 0,
        Value::Object(m) => m
            .values()
            .map(|v| if v.is_object() { count(v).max(1) } else { 1 })
            .sum(),
        _ => 0,
    }
}

/// A number as a person would type it: no float noise, no trailing zeros.
pub fn format_number(n: f32) -> String {
    let s = format!("{n:.3}");
    s.trim_end_matches('0').trim_end_matches('.').to_owned()
}

/// One line for a card: the model's name, what it is, and how many fields this camera changes.
pub fn summary(app: &App, sim: &Sim) -> (String, String) {
    let model = app.resolved(sim);
    let name = app
        .models
        .get(&sim.model_id)
        .map(|e| e.model.name.clone())
        .unwrap_or_else(|| model.name.clone());
    let overrides = count(&sim.overrides);
    let mut parts = vec![describe(&model, sim)];
    if overrides > 0 {
        parts.push(format!(
            "{overrides} change{} for this camera",
            if overrides == 1 { "" } else { "s" }
        ));
    }
    (name, parts.join(" · "))
}

fn describe(model: &CameraModel, sim: &Sim) -> String {
    let short = format_number;
    let lens = model.lens.unwrap_or(sim.scene_optics);
    let fov = format!(
        "{}–{}°",
        short(lens.wide_fov_degrees),
        short((lens.tele_fov_degrees * 10.).round() / 10.)
    );
    if !model.ptz {
        return format!("Fixed, {}°", short(lens.wide_fov_degrees));
    }
    let pan = if model.continuous_pan() {
        "360° pan".to_owned()
    } else {
        format!(
            "pan {}…{}°",
            short(model.pan.min_degrees),
            short(model.pan.max_degrees)
        )
    };
    format!(
        "{fov} · {pan} at {}°/s · tilt {}…{}°",
        short(model.pan.max_speed_dps),
        short(model.tilt.min_degrees),
        short(model.tilt.max_degrees)
    )
}
