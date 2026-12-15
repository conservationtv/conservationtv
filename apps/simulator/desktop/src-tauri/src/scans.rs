//! Scans: Gaussian splat files (from a scanning app, or a video turned into a splat) the app keeps, and the one open
//! to place cameras in.
//!
//! A scan is a place; each camera made in it is an ordinary scene bundle baked from one point, kept in the scan's own
//! folder (`cameras/`) and hosted like any imported bundle. The bundle's `scene.json` remembers where it was baked
//! from, so a camera can be moved later.
//!
//! The window draws the scan itself, from the app's copy of the file, and flies through it. What is done here is what
//! the window can't: one worker thread per open scan copies a new scan into the app's folder, loads it to measure it
//! (where its floor and middle are, and whether it has a roof), and bakes cameras from it.

use axis_simulator::splat::{self, Bake, Cleanup, Splat, Surroundings, Up};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Condvar, Mutex};

use crate::app::{App, Sim};

/// One kept scan.
#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct Scan {
    pub name: String,
    /// The app's own folder for it: the scan file, and `cameras/` with a bundle per camera.
    pub dir: PathBuf,
    pub file: PathBuf,
    #[serde(default)]
    pub up: Up,
}

/// Whether `path` names a splat file the app can import.
pub fn is_scan(path: &Path) -> bool {
    path.is_file()
        && path
            .extension()
            .and_then(|e| e.to_str())
            .is_some_and(|e| e.eq_ignore_ascii_case("ply") || e.eq_ignore_ascii_case("spz"))
}

/// A viewpoint in a scan: metres (X right, Y forward, Z up), degrees right of +Y, degrees up.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct Pose {
    pub position: [f32; 3],
    pub yaw: f32,
    pub pitch: f32,
}

/// What loading a scan found, in the simulator's world.
#[derive(Clone, Copy, Debug, Serialize)]
pub struct Info {
    /// The box holding the scan's dense middle: what the plan frames.
    pub lo: [f32; 3],
    pub hi: [f32; 3],
    pub floor: f32,
    /// Where the scan is densest, on the floor plan.
    pub centre: [f32; 3],
    /// Whether standing at the centre, 1.5 m up, has scan above it, as in a room.
    pub roofed: bool,
}

/// What the open scan's worker tells the app, and which opening of a scan it is about.
pub enum Report {
    /// The scan file is in the app's folder, for the window to read.
    Copied,
    Loaded(Result<Info, String>),
    /// Cube faces the running bake has finished.
    Faces(usize),
    Baked(Result<(), String>),
}

pub type Reporter = Arc<dyn Fn(u64, Report) + Send + Sync>;

struct Load {
    /// Where the file is now, and where the app keeps it (copied there first when they differ).
    source: PathBuf,
    file: PathBuf,
    up: Up,
}

#[derive(Default)]
struct Wanted {
    load: Option<Load>,
    bake: Option<(Bake, PathBuf)>,
    quit: bool,
}

struct Shared {
    wanted: Mutex<Wanted>,
    changed: Condvar,
}

impl Shared {
    fn ask(&self, f: impl FnOnce(&mut Wanted)) {
        f(&mut self.wanted.lock().unwrap());
        self.changed.notify_one();
    }
}

fn work(shared: Arc<Shared>, report: impl Fn(Report)) {
    let mut loaded: Option<Splat> = None;
    loop {
        let (load, bake) = {
            let mut wanted = shared.wanted.lock().unwrap();
            loop {
                if wanted.quit {
                    return;
                }
                if let Some(load) = wanted.load.take() {
                    break (Some(load), None);
                }
                if loaded.is_some()
                    && let Some(bake) = wanted.bake.take()
                {
                    break (None, Some(bake));
                }
                wanted = shared.changed.wait(wanted).unwrap();
            }
        };
        if let Some(load) = load {
            loaded = None;
            let result = read(&load, &report).map(|splat| {
                // Floaters ring a phone scan well past what it scanned; frame the dense middle.
                let (lo, hi) = splat.extent(0.05);
                let (floor, centre) = (splat.floor(), splat.centre());
                let roofed = splat.roofed([centre[0], centre[1], floor + 1.5]);
                loaded = Some(splat);
                Info {
                    lo,
                    hi,
                    floor,
                    centre,
                    roofed,
                }
            });
            report(Report::Loaded(result));
        }
        if let (Some((bake, folder)), Some(splat)) = (bake, &loaded) {
            report(Report::Faces(0));
            let baked = bake_into(splat, &bake, &folder, |faces| report(Report::Faces(faces)));
            report(Report::Baked(baked));
        }
    }
}

fn read(load: &Load, report: &impl Fn(Report)) -> Result<Splat, String> {
    if load.source != load.file {
        let copy = || -> std::io::Result<()> {
            if let Some(dir) = load.file.parent() {
                std::fs::create_dir_all(dir)?;
            }
            std::fs::copy(&load.source, &load.file).map(|_| ())
        };
        copy().map_err(|e| {
            format!(
                "Couldn't copy {} into the app's library: {e}",
                load.source.display()
            )
        })?;
    }
    report(Report::Copied);
    Splat::load(&load.file, load.up).map_err(|e| format!("{e:#}"))
}

/// Bakes beside `folder` and swaps the result in, so a failed bake leaves the old camera whole.
fn bake_into(
    splat: &Splat,
    bake: &Bake,
    folder: &Path,
    progress: impl Fn(usize),
) -> Result<(), String> {
    let name = folder.file_name().unwrap_or_default().to_string_lossy();
    let fresh = folder.with_file_name(format!(".{name}-baking"));
    let _ = std::fs::remove_dir_all(&fresh);
    let result = splat::bake(splat, bake, &fresh, progress)
        .map_err(|e| format!("{e:#}"))
        .and_then(|_| {
            let swap = || -> std::io::Result<()> {
                if folder.exists() {
                    std::fs::remove_dir_all(folder)?;
                }
                std::fs::rename(&fresh, folder)
            };
            swap().map_err(|e| format!("Couldn't write {}: {e}", folder.display()))
        });
    if result.is_err() {
        let _ = std::fs::remove_dir_all(&fresh);
    }
    result
}

/// A bake under way: where it goes and what becomes of it.
pub struct Baking {
    pub faces: usize,
    folder: PathBuf,
    /// The camera being moved, or none for a new one.
    sim: Option<u64>,
    pitch: f32,
    name: String,
}

/// What the last bake made, for the window to say so and move on.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Made {
    pub text: String,
    pub camera: u64,
    pub moved: bool,
    /// Counts up with each bake, so the window can tell one from the next.
    pub serial: u64,
}

/// The open scan.
pub struct Session {
    /// Which opening this is: reports from an earlier one's worker are ignored.
    pub generation: u64,
    pub dir: PathBuf,
    /// Imported just now: if it won't load, it is forgotten again.
    pub fresh: bool,
    /// The app's copy of the file is there to read.
    pub file_ready: bool,
    pub info: Option<Info>,
    pub error: Option<String>,
    pub baking: Option<Baking>,
    pub made: Option<Made>,
    shared: Arc<Shared>,
}

impl Drop for Session {
    fn drop(&mut self) {
        self.shared.ask(|wanted| wanted.quit = true);
    }
}

/// A camera to make where the window's view is.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MakeCamera {
    /// The camera being moved; none for a new one.
    pub camera: Option<u64>,
    pub name: String,
    pub pose: Pose,
    pub surroundings: Surroundings,
    pub cleanup: Cleanup,
    pub face_size: usize,
}

/// A camera made in a scan: where it was baked from, and how.
#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Placed {
    pub id: u64,
    pub title: String,
    pub pose: Pose,
    pub surroundings: Surroundings,
    pub cleanup: Cleanup,
    pub face_size: usize,
}

/// A folder name from a scan's name: its letters and digits, lowercased, joined by dashes.
fn slug(name: &str) -> String {
    let mut slug = String::new();
    for c in name.chars() {
        if c.is_ascii_alphanumeric() {
            slug.push(c.to_ascii_lowercase());
        } else if !slug.ends_with('-') && !slug.is_empty() {
            slug.push('-');
        }
    }
    let slug = slug.trim_end_matches('-');
    if slug.is_empty() {
        "scan".into()
    } else {
        slug.chars().take(40).collect()
    }
}

/// `root/stem`, or `root/stem-2` and on, whichever doesn't exist yet.
fn unused(root: &Path, stem: &str) -> PathBuf {
    (1..)
        .map(|n| {
            root.join(if n == 1 {
                stem.to_owned()
            } else {
                format!("{stem}-{n}")
            })
        })
        .find(|p| !p.exists())
        .unwrap()
}

/// `overrides` with the camera's home facing straight out of the bake, tilted `tilt` degrees.
fn with_home(mut overrides: Value, tilt: f32) -> Value {
    if !overrides.is_object() {
        overrides = json!({});
    }
    let home = &mut overrides["home"];
    if !home.is_object() {
        *home = json!({});
    }
    home["pan"] = json!(0.0);
    home["tilt"] = json!((tilt * 10.0).round() / 10.0);
    overrides
}

impl App {
    /// Whether the app made `path` (it lies in its scans folder) and so may delete it.
    fn owned(&self, path: &Path) -> bool {
        let root = self.paths.scans();
        path.starts_with(&root) && path != root
    }

    /// The scan a camera was made in, if any.
    pub fn scan_of(&self, sim: &Sim) -> Option<&Scan> {
        self.scans
            .iter()
            .find(|scan| sim.folder.starts_with(&scan.dir))
    }

    /// The cameras made in the scan kept at `dir`.
    pub fn scan_cameras<'a>(&'a self, dir: &'a Path) -> impl Iterator<Item = &'a Sim> {
        self.sims
            .iter()
            .filter(move |sim| sim.folder.starts_with(dir))
    }

    /// Whether the open scan is part-way through making a camera, which closing it would orphan.
    pub fn scan_busy(&self) -> bool {
        self.scan
            .as_ref()
            .is_some_and(|session| session.baking.is_some())
    }

    /// Keeps a copy of the splat at `source` and opens it to place cameras in.
    pub fn import_scan(&mut self, source: &Path) {
        if self.scan_busy() {
            self.notice = Some(
                "The open scan is still making a camera. Import the next one once it has finished."
                    .into(),
            );
            return;
        }
        if !is_scan(source) {
            self.notice = Some(format!(
                "{} isn't a scan: choose a .ply or .spz Gaussian splat",
                source.display()
            ));
            return;
        }
        let name = source
            .file_stem()
            .unwrap_or_default()
            .to_string_lossy()
            .into_owned();
        let dir = unused(&self.paths.scans(), &slug(&name));
        let extension = source
            .extension()
            .unwrap_or_default()
            .to_string_lossy()
            .to_ascii_lowercase();
        let file = dir.join(format!("scan.{extension}"));
        self.scans.push(Scan {
            name,
            dir: dir.clone(),
            file,
            up: Up::Auto,
        });
        self.notice = None;
        self.edit_scan(&dir, source.to_path_buf(), true);
    }

    /// Opens a kept scan to place cameras in or move them.
    pub fn open_scan(&mut self, dir: &Path) {
        if self.scan_busy() {
            return;
        }
        if let Some(file) = self
            .scans
            .iter()
            .find(|scan| scan.dir == dir)
            .map(|s| s.file.clone())
        {
            self.edit_scan(dir, file, false);
        }
    }

    fn edit_scan(&mut self, dir: &Path, source: PathBuf, fresh: bool) {
        let Some(scan) = self.scans.iter().find(|scan| scan.dir == dir) else {
            return;
        };
        let generation = self.scan.as_ref().map_or(0, |session| session.generation) + 1;
        let shared = Arc::new(Shared {
            wanted: Mutex::new(Wanted {
                load: Some(Load {
                    source,
                    file: scan.file.clone(),
                    up: scan.up,
                }),
                ..Wanted::default()
            }),
            changed: Condvar::new(),
        });
        let worker = shared.clone();
        let reporter = self.reporter.clone();
        let spawned = std::thread::Builder::new()
            .name("scan".into())
            .spawn(move || work(worker, move |report| reporter(generation, report)));
        if let Err(e) = spawned {
            self.notice = Some(format!("Couldn't open the scan: {e}"));
            return;
        }
        // Dropping a session already open stops its worker.
        self.scan = Some(Session {
            generation,
            dir: dir.to_path_buf(),
            fresh,
            file_ready: false,
            info: None,
            error: None,
            baking: None,
            made: None,
            shared,
        });
    }

    pub fn close_scan(&mut self) {
        if !self.scan_busy() {
            // A scan that never loaded isn't kept.
            if let Some(dir) = self
                .scan
                .as_ref()
                .filter(|s| s.fresh)
                .map(|s| s.dir.clone())
            {
                self.scan = None;
                self.remove_scan(&dir);
            }
            self.scan = None;
        }
    }

    /// Takes in what the open scan's worker finished.
    pub fn scan_report(&mut self, generation: u64, report: Report) {
        let Some(session) = self.scan.as_mut().filter(|s| s.generation == generation) else {
            return;
        };
        match report {
            Report::Copied => session.file_ready = true,
            Report::Loaded(Ok(info)) => {
                session.info = Some(info);
                session.error = None;
                if std::mem::take(&mut session.fresh) {
                    self.save();
                }
            }
            Report::Loaded(Err(e)) if session.fresh => {
                // It never loaded, so there is nothing to keep.
                let dir = session.dir.clone();
                self.scan = None;
                self.remove_scan(&dir);
                self.notice = Some(e);
            }
            Report::Loaded(Err(e)) => session.error = Some(e),
            Report::Faces(faces) => {
                if let Some(baking) = session.baking.as_mut() {
                    baking.faces = faces;
                }
            }
            Report::Baked(result) => {
                let Some(baking) = session.baking.take() else {
                    return;
                };
                match result {
                    Ok(()) => self.scan_baked(baking),
                    Err(e) => session.error = Some(e),
                }
            }
        }
    }

    /// Where a camera made in a scan was baked from and what with, as its bundle remembers.
    pub fn placed(&self, sim: &Sim) -> Option<Placed> {
        let json = std::fs::read_to_string(sim.folder.join("scene.json")).ok()?;
        let manifest: Value = serde_json::from_str(&json).ok()?;
        let bake: Bake = serde_json::from_value(manifest.get("splat_bake")?.clone()).ok()?;
        // Its home may have been turned since, in the camera editor.
        let home = self.resolved(sim).home;
        Some(Placed {
            id: sim.id,
            title: sim.title.clone(),
            pose: Pose {
                position: bake.position,
                yaw: bake.yaw + home.pan,
                pitch: home.tilt,
            },
            surroundings: bake.surroundings,
            cleanup: bake.cleanup,
            face_size: bake.face_size,
        })
    }

    /// The name a new camera in the scan at `dir` starts with.
    pub fn next_camera_name(&self, dir: &Path) -> String {
        let scan = self
            .scans
            .iter()
            .find(|scan| scan.dir == dir)
            .map_or("Scan", |scan| scan.name.as_str());
        let taken: Vec<&str> = self
            .scan_cameras(dir)
            .map(|sim| sim.title.as_str())
            .collect();
        (1..)
            .map(|n| format!("{scan} · camera {n}"))
            .find(|name| !taken.contains(&name.as_str()))
            .unwrap()
    }

    pub fn rename_scan(&mut self, dir: &Path, name: &str) {
        let name = name.trim();
        if name.is_empty() {
            return;
        }
        if let Some(scan) = self.scans.iter_mut().find(|scan| scan.dir == dir) {
            scan.name = name.to_owned();
        }
        self.save();
    }

    /// Reloads the open scan another way up, for a file that doesn't follow its format's habit. Only before it has
    /// cameras: turning it would leave them where they no longer are.
    pub fn set_scan_up(&mut self, up: Up) -> Result<(), String> {
        let Some(session) = self.scan.as_mut() else {
            return Ok(());
        };
        if session.baking.is_some() {
            return Err("Wait for the camera being made".into());
        }
        let dir = session.dir.clone();
        if self.scan_cameras(&dir).next().is_some() {
            return Err("The scan has cameras: turning it would move them".into());
        }
        let Some(scan) = self.scans.iter_mut().find(|scan| scan.dir == dir) else {
            return Ok(());
        };
        if scan.up == up {
            return Ok(());
        }
        scan.up = up;
        let load = Load {
            source: scan.file.clone(),
            file: scan.file.clone(),
            up,
        };
        if let Some(session) = self.scan.as_mut() {
            session.info = None;
            session.error = None;
            session.shared.ask(|wanted| wanted.load = Some(load));
        }
        self.save();
        Ok(())
    }

    /// Bakes a camera where the window's view is: the one being moved, or a new one.
    pub fn make_camera(&mut self, request: MakeCamera) -> Result<(), String> {
        let Some(session) = self.scan.as_ref() else {
            return Err("No scan is open".into());
        };
        if session.baking.is_some() {
            return Err("A camera is already being made".into());
        }
        if session.info.is_none() {
            return Err("The scan is still opening".into());
        }
        let moved = request
            .camera
            .and_then(|id| self.sims.iter().find(|sim| sim.id == id));
        let (folder, model) = match moved {
            Some(sim) => (sim.folder.clone(), self.resolved(sim)),
            None => (
                unused(&session.dir.join("cameras"), "camera"),
                self.models.model(crate::models::DEFAULT_ID),
            ),
        };
        let name = match request.name.trim() {
            "" => self.next_camera_name(&session.dir),
            name => name.to_owned(),
        };
        let pose = request.pose;
        let bake = Bake {
            name: name.clone(),
            position: pose.position,
            yaw: pose.yaw,
            face_size: request.face_size,
            surroundings: request.surroundings,
            cleanup: request.cleanup,
        };
        // The camera's home looks where the view does; its tilt can't pass the model's limits.
        let pitch = pose
            .pitch
            .clamp(model.tilt.min_degrees, model.tilt.max_degrees);
        let sim = moved.map(|sim| sim.id);
        let Some(session) = self.scan.as_mut() else {
            return Ok(());
        };
        session.error = None;
        session.made = None;
        session.baking = Some(Baking {
            faces: 0,
            folder: folder.clone(),
            sim,
            pitch,
            name,
        });
        session
            .shared
            .ask(|wanted| wanted.bake = Some((bake, folder)));
        Ok(())
    }

    /// A finished bake becomes a camera, or restarts the one it moved.
    fn scan_baked(&mut self, baking: Baking) {
        let id = match baking
            .sim
            .and_then(|id| self.sims.iter_mut().find(|sim| sim.id == id))
        {
            Some(sim) => {
                sim.title = baking.name.clone();
                sim.overrides = with_home(std::mem::take(&mut sim.overrides), baking.pitch);
                sim.scene_optics = crate::library::scene_optics(&sim.folder);
                let id = sim.id;
                self.restart(id);
                id
            }
            None => {
                self.add_new(baking.folder, with_home(json!({}), baking.pitch));
                self.sims.last().map_or(0, |sim| sim.id)
            }
        };
        self.save();
        let moved = baking.sim.is_some();
        let off = self
            .sims
            .iter()
            .any(|sim| sim.id == id && sim.status == crate::app::Status::Disabled);
        if let Some(session) = self.scan.as_mut() {
            let serial = session.made.as_ref().map_or(0, |made| made.serial) + 1;
            session.made = Some(Made {
                text: if off {
                    format!(
                        "Moved {}. It is off, and has its new view once enabled.",
                        baking.name
                    )
                } else if moved {
                    format!("Moved {}. It has restarted with its new view.", baking.name)
                } else {
                    format!("Made {}. It's running in the camera list.", baking.name)
                },
                camera: id,
                moved,
                serial,
            });
        }
    }

    /// Forgets a scan: its cameras stop and its folder (the app's own copy) is deleted.
    pub fn remove_scan(&mut self, dir: &Path) {
        if self.scan_busy() {
            return;
        }
        if self.scan.as_ref().is_some_and(|session| session.dir == dir) {
            self.scan = None;
        }
        let cameras: Vec<u64> = self.scan_cameras(dir).map(|sim| sim.id).collect();
        for id in cameras {
            self.remove(id);
        }
        self.scans.retain(|scan| scan.dir != dir);
        if self.owned(dir)
            && let Err(e) = std::fs::remove_dir_all(dir)
            && e.kind() != std::io::ErrorKind::NotFound
        {
            self.notice = Some(format!("Couldn't delete {}: {e}", dir.display()));
        }
        self.save();
    }

    /// A removed camera that was made in a scan takes its bundle (the app's own) with it.
    pub(crate) fn forget_bundle(&mut self, folder: &Path) {
        if self
            .scans
            .iter()
            .any(|scan| folder.starts_with(scan.dir.join("cameras")))
            && self.owned(folder)
        {
            let _ = std::fs::remove_dir_all(folder);
        }
    }
}
