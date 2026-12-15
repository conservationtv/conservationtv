//! The camera models a camera can be: the repository's `models/` folder, built in, plus the
//! user's own models and edits, kept as JSON in the app's config folder (`models/<id>.json`).
//! A user file with a built-in's id is that built-in edited; deleting it reverts the built-in.

use axis_simulator::CameraModel;
use std::path::{Path, PathBuf};

pub const DEFAULT_ID: &str = "default";

const BUILT_IN: &[(&str, &str)] = &[
    ("default", include_str!("../../../models/default.json")),
    (
        "outdoor-ptz",
        include_str!("../../../models/outdoor-ptz.json"),
    ),
    (
        "mini-ptz-close-focus",
        include_str!("../../../models/mini-ptz-close-focus.json"),
    ),
    (
        "wall-mount-ptz",
        include_str!("../../../models/wall-mount-ptz.json"),
    ),
    ("fixed", include_str!("../../../models/fixed.json")),
];

#[derive(Clone)]
pub struct Entry {
    pub id: String,
    pub model: CameraModel,
    /// Ships with the app (an edit is a user file over it).
    pub built_in: bool,
    /// The user's file is what's in use: a custom model, or an edited built-in.
    pub user_file: bool,
}

pub struct Models {
    pub entries: Vec<Entry>,
    /// Where user models live; `None` keeps them in memory only (headless runs).
    dir: Option<PathBuf>,
}

impl Default for Models {
    fn default() -> Self {
        Models::load(None)
    }
}

impl Models {
    pub fn load(dir: Option<PathBuf>) -> Self {
        let mut entries: Vec<Entry> = BUILT_IN
            .iter()
            .map(|(id, json)| Entry {
                id: (*id).into(),
                model: CameraModel::from_json(json).expect("built-in camera model"),
                built_in: true,
                user_file: false,
            })
            .collect();
        if let Some(files) = dir.as_deref().and_then(|d| std::fs::read_dir(d).ok()) {
            let mut paths: Vec<PathBuf> = files.filter_map(|f| f.ok().map(|f| f.path())).collect();
            paths.sort();
            for path in paths
                .into_iter()
                .filter(|p| p.extension().is_some_and(|e| e == "json"))
            {
                let Some(id) = path.file_stem().map(|s| s.to_string_lossy().into_owned()) else {
                    continue;
                };
                let model = match std::fs::read_to_string(&path)
                    .map_err(anyhow::Error::from)
                    .and_then(|j| CameraModel::from_json(&j))
                {
                    Ok(model) => model,
                    Err(e) => {
                        tracing::warn!(path = %path.display(), error = %format!("{e:#}"), "Skipping a camera model");
                        continue;
                    }
                };
                match entries.iter_mut().find(|e| e.id == id) {
                    Some(entry) => {
                        entry.model = model;
                        entry.user_file = true;
                    }
                    None => entries.push(Entry {
                        id,
                        model,
                        built_in: false,
                        user_file: true,
                    }),
                }
            }
        }
        Models { entries, dir }
    }

    pub fn get(&self, id: &str) -> Option<&Entry> {
        self.entries.iter().find(|e| e.id == id)
    }

    /// The model for `id`, falling back to the default for an id that's gone.
    pub fn model(&self, id: &str) -> CameraModel {
        self.get(id)
            .or_else(|| self.get(DEFAULT_ID))
            .map(|e| e.model.clone())
            .unwrap_or_default()
    }

    /// Saves `model` as `id`, creating a custom model or editing an existing one.
    pub fn save(&mut self, id: &str, model: CameraModel) -> Result<(), String> {
        if let Some(dir) = &self.dir {
            std::fs::create_dir_all(dir)
                .map_err(|e| format!("Couldn't create {}: {e}", dir.display()))?;
            let json = serde_json::to_string_pretty(&model).map_err(|e| e.to_string())?;
            let path = file(dir, id);
            std::fs::write(&path, json + "\n")
                .map_err(|e| format!("Couldn't save {}: {e}", path.display()))?;
        }
        match self.entries.iter_mut().find(|e| e.id == id) {
            Some(entry) => {
                entry.model = model;
                entry.user_file = true;
            }
            None => self.entries.push(Entry {
                id: id.into(),
                model,
                built_in: false,
                user_file: true,
            }),
        }
        Ok(())
    }

    /// Deletes a custom model, or reverts an edited built-in to the shipped one.
    pub fn remove(&mut self, id: &str) -> Result<(), String> {
        if let Some(dir) = &self.dir {
            let path = file(dir, id);
            if path.exists() {
                std::fs::remove_file(&path)
                    .map_err(|e| format!("Couldn't remove {}: {e}", path.display()))?;
            }
        }
        match BUILT_IN.iter().find(|(b, _)| *b == id) {
            Some((_, json)) => {
                if let Some(entry) = self.entries.iter_mut().find(|e| e.id == id) {
                    entry.model = CameraModel::from_json(json).expect("built-in camera model");
                    entry.user_file = false;
                }
            }
            None => self.entries.retain(|e| e.id != id),
        }
        Ok(())
    }

    /// An id for a new model named `name`, unique among the others.
    pub fn new_id(&self, name: &str) -> String {
        let base: String = name
            .chars()
            .map(|c| {
                if c.is_ascii_alphanumeric() {
                    c.to_ascii_lowercase()
                } else {
                    '-'
                }
            })
            .collect::<String>()
            .split('-')
            .filter(|p| !p.is_empty())
            .collect::<Vec<_>>()
            .join("-");
        let base = if base.is_empty() {
            "camera".to_owned()
        } else {
            base
        };
        let mut id = base.clone();
        let mut n = 2;
        while self.get(&id).is_some() {
            id = format!("{base}-{n}");
            n += 1;
        }
        id
    }
}

fn file(dir: &Path, id: &str) -> PathBuf {
    dir.join(format!("{id}.json"))
}
