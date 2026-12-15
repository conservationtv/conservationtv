//! The camera simulator as a desktop app: AXIS-style PTZ cameras hosted in this process (the `axis-simulator` lib),
//! each with its own RTSP, MJPEG, snapshot and PTZ URLs, made from scene bundle folders or from scans of real places.
//!
//! The window (src/) is the studio web app's look. It asks for the app's view (view.rs) and changes the app through
//! the commands here; the app tells it when the view has changed. It loads each camera's picture from the camera's own
//! snapshot URL, and draws an open scan itself, from the app's copy of the file, with Spark: neither passes through
//! here. What it can't do, this does: host the cameras, keep the library, measure a scan and bake cameras from it.
//!
//! Closing the window quits, stopping every camera.

// No console window on Windows.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

mod app;
mod editor;
mod host;
mod library;
mod models;
mod scans;
mod view;

use axis_simulator::IrCutFilter;
use axis_simulator::splat::Up;
use parking_lot::Mutex;
use serde::Serialize;
use std::path::PathBuf;
use std::sync::Arc;
use tauri::{AppHandle, Emitter as _, Manager as _, RunEvent, State};
use tracing_subscriber::EnvFilter;

use app::{App, VideoInput};
use editor::{Draft, Scope};
use scans::MakeCamera;

/// The app's state, which commands and the cameras reach.
struct Shared {
    app: Mutex<App>,
}

/// Every command's error is shown in the window as text.
type Result<T> = std::result::Result<T, String>;

fn main() {
    tracing_subscriber::fmt()
        .with_env_filter(
            EnvFilter::try_from_default_env().unwrap_or_else(|_| EnvFilter::new("info")),
        )
        .init();

    let app = tauri::Builder::default()
        // First, so a second launch only shows this one's window.
        .plugin(tauri_plugin_single_instance::init(|app, _arguments, _cwd| {
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.unminimize();
                let _ = window.show();
                let _ = window.set_focus();
            }
        }))
        .plugin(tauri_plugin_dialog::init())
        .setup(|app| {
            let handle = app.handle().clone();
            let paths = library::Paths {
                data: app.path().app_data_dir()?,
                config: app.path().app_config_dir()?,
            };
            tracing::info!(version = env!("CARGO_PKG_VERSION"), data = %paths.data.display(), "The app started");
            let events = handle.clone();
            let notify: host::Notify = Arc::new(move |event| {
                events.state::<Shared>().app.lock().apply(event);
                changed(&events);
            });
            let reports = handle.clone();
            let reporter: scans::Reporter = Arc::new(move |generation, report| {
                reports.state::<Shared>().app.lock().scan_report(generation, report);
                changed(&reports);
            });
            let (state, cameras) = App::new(paths, notify, reporter);
            app.manage(Shared { app: Mutex::new(state) });
            // Once the state is in place, as the cameras report to it.
            app.state::<Shared>().app.lock().restore(cameras);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            view,
            dismiss_notice,
            import_paths,
            remove_camera,
            set_camera_enabled,
            set_share,
            set_quality,
            render_stats,
            set_light,
            set_ir_cut_filter,
            set_ir_light,
            set_highlights,
            set_audio,
            save_video,
            default_profiles,
            camera_editor,
            model_draft,
            save_camera_model,
            remove_model,
            open_scan,
            close_scan,
            rename_scan,
            set_scan_up,
            make_camera,
            remove_scan,
        ])
        .build(tauri::generate_context!())
        .expect("the app builds");

    app.run(|app, event| {
        if let RunEvent::Exit = event
            && let Some(state) = app.try_state::<Shared>()
        {
            state.app.lock().shutdown();
        }
    });
}

/// Something the window shows has changed: it asks for the view again.
fn changed(app: &AppHandle) {
    let _ = app.emit("changed", ());
}

/// Runs a change to the app, then tells the window.
fn change<T>(handle: &AppHandle, state: &State<Shared>, f: impl FnOnce(&mut App) -> T) -> T {
    let result = f(&mut state.app.lock());
    changed(handle);
    result
}

#[tauri::command]
fn view(state: State<Shared>) -> view::View {
    view::view(&state.app.lock())
}

#[tauri::command]
fn dismiss_notice(handle: AppHandle, state: State<Shared>) {
    change(&handle, &state, |app| app.notice = None);
}

/// Folders of scene bundles and splat scans, from the pickers or dropped on the window.
#[tauri::command]
fn import_paths(handle: AppHandle, state: State<Shared>, paths: Vec<PathBuf>) {
    change(&handle, &state, |app| {
        for path in paths {
            if scans::is_scan(&path) {
                app.import_scan(&path);
            } else if path.is_dir() {
                app.import(&path);
            } else {
                app.notice = Some(format!(
                    "{} is neither a folder of scenes nor a .ply or .spz scan",
                    path.display()
                ));
            }
        }
    });
}

#[tauri::command]
fn remove_camera(handle: AppHandle, state: State<Shared>, id: u64) {
    change(&handle, &state, |app| app.remove(id));
}

#[tauri::command]
fn set_camera_enabled(handle: AppHandle, state: State<Shared>, id: u64, enabled: bool) {
    change(&handle, &state, |app| app.set_enabled(id, enabled));
}

#[tauri::command]
fn set_share(handle: AppHandle, state: State<Shared>, share: bool) {
    change(&handle, &state, |app| app.set_share(share));
}

#[tauri::command]
fn set_quality(handle: AppHandle, state: State<Shared>, quality: axis_simulator::Quality) {
    change(&handle, &state, |app| app.set_quality(quality));
}

/// What a running camera's renderer is doing; none until it has drawn a frame.
#[tauri::command]
fn render_stats(state: State<Shared>, id: u64) -> Option<view::RenderStats> {
    state.app.lock().render_stats(id).map(Into::into)
}

#[tauri::command]
fn set_light(handle: AppHandle, state: State<Shared>, id: u64, light: f32) {
    change(&handle, &state, |app| app.set_light(id, light));
}

#[tauri::command]
fn set_ir_cut_filter(
    handle: AppHandle,
    state: State<Shared>,
    id: u64,
    filter: String,
) -> Result<()> {
    let filter = match filter.as_str() {
        "auto" => IrCutFilter::Auto,
        "on" => IrCutFilter::On,
        "off" => IrCutFilter::Off,
        other => return Err(format!("No IR cut filter setting {other}")),
    };
    change(&handle, &state, |app| app.set_ir_cut_filter(id, filter));
    Ok(())
}

#[tauri::command]
fn set_ir_light(handle: AppHandle, state: State<Shared>, id: u64, on: bool) {
    change(&handle, &state, |app| app.set_ir_light(id, on));
}

#[tauri::command]
fn set_highlights(handle: AppHandle, state: State<Shared>, id: u64, on: bool) {
    change(&handle, &state, |app| app.set_highlights(id, on));
}

#[tauri::command]
fn set_audio(handle: AppHandle, state: State<Shared>, id: u64, audio: Option<PathBuf>) {
    change(&handle, &state, |app| app.set_audio(id, audio));
}

#[tauri::command]
fn save_video(handle: AppHandle, state: State<Shared>, id: u64, video: VideoInput) -> Result<()> {
    change(&handle, &state, |app| app.save_video(id, video))
}

/// The profiles a camera with this output serves unless told otherwise.
#[tauri::command]
fn default_profiles(width: usize, height: usize, fps: u32) -> Vec<axis_simulator::StreamProfile> {
    axis_simulator::StreamProfile::defaults(width, height, fps)
}

/// One camera model to choose from.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct ModelChoice {
    id: String,
    name: String,
    built_in: bool,
    user_file: bool,
    /// How many cameras use it.
    cameras: usize,
}

/// What the camera editor opens on: the models, the camera's own, and the scene's lens.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct CameraEditor {
    models: Vec<ModelChoice>,
    model_id: String,
    /// Model scope unless the camera already changes its model.
    scope: Scope,
    scene_optics: axis_simulator::camera::Optics,
}

#[tauri::command]
fn camera_editor(state: State<Shared>, id: u64) -> Result<CameraEditor> {
    let app = state.app.lock();
    let sim = app.sim(id)?;
    Ok(CameraEditor {
        models: app
            .models
            .entries
            .iter()
            .map(|entry| ModelChoice {
                id: entry.id.clone(),
                name: entry.model.name.clone(),
                built_in: entry.built_in,
                user_file: entry.user_file,
                cameras: app.sims.iter().filter(|s| s.model_id == entry.id).count(),
            })
            .collect(),
        model_id: sim.model_id.clone(),
        scope: if editor::count(&sim.overrides) == 0 {
            Scope::Model
        } else {
            Scope::Camera
        },
        scene_optics: sim.scene_optics,
    })
}

#[tauri::command]
fn model_draft(state: State<Shared>, id: u64, model_id: String, scope: Scope) -> Result<Draft> {
    state.app.lock().model_draft(id, &model_id, scope)
}

#[tauri::command]
fn save_camera_model(
    handle: AppHandle,
    state: State<Shared>,
    id: u64,
    model_id: String,
    scope: Scope,
    draft: serde_json::Value,
    as_new: bool,
) -> Result<()> {
    change(&handle, &state, |app| {
        app.save_camera_model(id, &model_id, scope, draft, as_new)
    })
}

/// Answers the model the editor shows next.
#[tauri::command]
fn remove_model(handle: AppHandle, state: State<Shared>, model_id: String) -> Result<String> {
    change(&handle, &state, |app| app.remove_model(&model_id))
}

#[tauri::command]
fn open_scan(handle: AppHandle, state: State<Shared>, dir: PathBuf) {
    change(&handle, &state, |app| app.open_scan(&dir));
}

#[tauri::command]
fn close_scan(handle: AppHandle, state: State<Shared>) {
    change(&handle, &state, App::close_scan);
}

#[tauri::command]
fn rename_scan(handle: AppHandle, state: State<Shared>, dir: PathBuf, name: String) {
    change(&handle, &state, |app| app.rename_scan(&dir, &name));
}

#[tauri::command]
fn set_scan_up(handle: AppHandle, state: State<Shared>, up: Up) -> Result<()> {
    change(&handle, &state, |app| app.set_scan_up(up))
}

#[tauri::command]
fn make_camera(handle: AppHandle, state: State<Shared>, request: MakeCamera) -> Result<()> {
    change(&handle, &state, |app| app.make_camera(request))
}

#[tauri::command]
fn remove_scan(handle: AppHandle, state: State<Shared>, dir: PathBuf) {
    change(&handle, &state, |app| app.remove_scan(&dir));
}
