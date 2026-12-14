//! Runs the simulators in this process: one Tokio runtime, and per camera an HTTP listener and the library's built-in
//! RTSP server, as a real camera has. Nothing else needs installing. The window shows each camera's picture from its
//! own snapshot URL, so pictures never pass through here.

use axis_simulator::{CameraModel, Controls, Simulator, SimulatorConfig};
use std::{collections::HashMap, net::TcpListener, path::PathBuf, sync::Arc, time::Duration};
use tokio::sync::oneshot;

/// What to start: a camera's scene, ports, model, whether it's shared, and its settings.
pub struct Camera {
    pub id: u64,
    /// Which start of the camera this is, so the app can tell an earlier start's events from this one's.
    pub generation: u64,
    pub folder: PathBuf,
    pub http: u16,
    pub rtsp: u16,
    pub model: CameraModel,
    pub share: bool,
    pub video: crate::library::Video,
    /// How finely the GPU draws it: its own choice, or the app's.
    pub quality: axis_simulator::Quality,
    pub daynight: axis_simulator::DayNight,
    /// An AAC file to loop as the stream's audio.
    pub audio: Option<PathBuf>,
    pub depth_of_field: axis_simulator::DepthOfField,
}

/// What a camera tells the app, with its id and the generation it was started as. Ids the app has since removed are
/// ignored, as are generations it has since moved on from.
pub enum Event {
    Running(u64, u64, Controls),
    Failed(u64, u64, String),
}

pub type Notify = Arc<dyn Fn(Event) + Send + Sync>;

pub struct Host {
    rt: tokio::runtime::Runtime,
    notify: Notify,
    stops: HashMap<u64, oneshot::Sender<()>>,
}

/// The first port at or above `from` that binds on loopback right now, skipping `except`.
pub fn free_port(from: u16, except: &[u16]) -> Option<u16> {
    (from..=u16::MAX).find(|p| !except.contains(p) && TcpListener::bind(("127.0.0.1", *p)).is_ok())
}

impl Host {
    /// `notify` hears each camera start or fail, on one of the host's threads.
    pub fn new(notify: Notify) -> Self {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .thread_name("simulator-host")
            .enable_all()
            .build()
            .expect("Tokio runtime");
        Host {
            rt,
            notify,
            stops: HashMap::new(),
        }
    }

    /// Loads and serves a camera in the background. `share` listens on every interface and advertises it (Bonjour,
    /// UPnP, WS-Discovery); otherwise it stays on loopback.
    pub fn start(&mut self, camera: Camera) {
        let Camera {
            id,
            generation,
            folder,
            http,
            rtsp,
            model,
            share,
            video,
            quality,
            daynight,
            audio,
            depth_of_field,
        } = camera;
        let host = if share { "0.0.0.0" } else { "127.0.0.1" };
        let (stop, mut stopped) = oneshot::channel::<()>();
        self.stops.insert(id, stop);
        let notify = self.notify.clone();
        let mut config = SimulatorConfig::new(&folder);
        config.listen = format!("{host}:{http}");
        // Several cameras share one machine, so 2 unless this camera opted into more.
        config.threads = video.threads;
        config.quality = quality;
        config.model = model;
        config.discovery = share;
        config.width = video.width;
        config.height = video.height;
        config.fps = video.fps;
        config.profiles = video.profiles;
        config.daynight = daynight;
        config.audio = audio;
        config.depth_of_field = depth_of_field;
        self.rt.spawn(async move {
            let startup = async {
                // A camera restarting (sharing switched) may find its old listeners still closing.
                let listeners = tokio::try_join!(bind(host, http), bind(host, rtsp))?;
                let simulator = tokio::task::spawn_blocking(move || Simulator::load(config))
                    .await
                    .map_err(|e| e.to_string())?
                    .map_err(|e| format!("{e:#}"))?;
                Ok::<_, String>((simulator, listeners))
            };
            // A camera stopped while it starts gives its ports up at once: the scene finishes loading on its own
            // thread, and is then dropped.
            let started = tokio::select! {
                biased;
                _ = &mut stopped => return,
                started = startup => started,
            };
            let (simulator, (http_listener, rtsp_listener)) = match started {
                Ok(started) => started,
                Err(e) => return notify(Event::Failed(id, generation, e)),
            };
            notify(Event::Running(id, generation, simulator.controls()));
            let result = simulator
                .serve_with(http_listener, Some(rtsp_listener), async move {
                    let _ = stopped.await;
                })
                .await;
            if let Err(e) = result {
                notify(Event::Failed(id, generation, format!("{e:#}")));
            }
        });
    }

    /// Stops a camera: its listeners close and its renderer and encoder stop.
    pub fn stop(&mut self, id: u64) {
        if let Some(stop) = self.stops.remove(&id) {
            let _ = stop.send(());
        }
    }

    /// Stops every camera. Safe to call more than once.
    pub fn shutdown(&mut self) {
        for (_, stop) in self.stops.drain() {
            let _ = stop.send(());
        }
    }
}

impl Drop for Host {
    fn drop(&mut self) {
        self.shutdown();
    }
}

/// Binds `host:port`, retrying for up to three seconds while the port is still in use.
async fn bind(host: &str, port: u16) -> Result<tokio::net::TcpListener, String> {
    let mut tries = 0;
    loop {
        match tokio::net::TcpListener::bind((host, port)).await {
            Ok(listener) => return Ok(listener),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 30 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            Err(e) => return Err(format!("Port {port}: {e}")),
        }
    }
}
