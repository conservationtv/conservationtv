//! Loopback programme harness. Runs the real native controller and its MediaMTX in a fresh directory.
//! No studio connection, forwards or external relays. See tools/native-renderer/README.md.
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use ctv_agent_core::binaries::Installed;
use ctv_agent_core::binaries::manifests::binary_store;
use ctv_agent_core::config::{AgentConfig, NativeVideoCodec, ObsConnection};
use ctv_agent_core::converge::Cancel;
use ctv_agent_core::process::ProcessState;
use ctv_agent_core::relays::RelayReach;
use ctv_agent_output::native::{NativeRenderer, source};
use ctv_agent_output::program::{PROGRAM_KEY, ProgramMediamtx, ProgramPorts};
use ctv_agent_output::renderer::{ProgramRenderer, ProgramTarget, RecordingTarget, RenderPlan};
use ctv_agent_output::spec::{Encoding, MoqPreviewPublish, MoqTag, PreviewPublish, ProgramPreview};
use serde_json::json;
use tokio::io::{AsyncBufReadExt, BufReader};
use vignette_target::status::ConnectionPhase;

fn main() -> Result<ExitCode> {
    if source::requested(&std::env::args().collect::<Vec<_>>()) {
        return Ok(source::run());
    }
    run()?;
    Ok(ExitCode::SUCCESS)
}

fn binary(var: &str) -> Result<PathBuf> {
    let path = PathBuf::from(std::env::var_os(var).with_context(|| format!("set {var}"))?);
    ensure!(path.is_file(), "missing {var}");
    Ok(path.canonicalize()?)
}

#[tokio::main(flavor = "current_thread")]
async fn run() -> Result<()> {
    let mut args = std::env::args_os().skip(1);
    let directory = PathBuf::from(args.next().context("expected a new directory")?);
    std::fs::create_dir(&directory)?;
    let directory = directory.canonicalize()?;
    let encoding: Encoding = serde_json::from_str(
        &args
            .next()
            .context("expected an encoding")?
            .to_string_lossy(),
    )?;
    let pages = args
        .map(|path| PathBuf::from(path).canonicalize())
        .collect::<std::io::Result<Vec<_>>>()?;
    ensure!(
        !pages.is_empty() && pages.iter().all(|p| p.is_file()),
        "expected local pages"
    );
    let codec = NativeVideoCodec::from_env()?;
    let moq = binary("MOQ")?;
    let mtx = binary("MEDIAMTX")?;
    let installed = Installed {
        name: "mediamtx".into(),
        version: "local".into(),
        id: "local".into(),
        directory: mtx.parent().unwrap().to_owned(),
        path: mtx,
        installed_at: String::new(),
    };
    let config = AgentConfig {
        name: "lab".into(),
        directory: directory.clone(),
        binary_cache: std::env::var_os("AGENT_BINARY_CACHE").map(PathBuf::from),
        secret_key: [0; 32],
        studio_url: "http://127.0.0.1".into(),
        peers: None,
        mediamtx_ports: None,
        moq: Some(moq.clone()),
        vignette_native: std::env::var_os("AGENT_VIGNETTE_NATIVE")
            .filter(|path| !path.is_empty())
            .map(|_| binary("AGENT_VIGNETTE_NATIVE"))
            .transpose()?,
        native_video_codec: codec,
        obs: ObsConnection::default(),
    };
    let program = Arc::new(ProgramMediamtx::new(
        directory.join("program"),
        ProgramPorts {
            rtmp: 39350,
            rtsp: 39554,
            api: 39997,
            metrics: 39998,
        },
        RelayReach::new(),
    ));
    let renderer = NativeRenderer::new(&config, directory.join("native"), program.clone());
    if !renderer.prepared() {
        vignette_target::tls::install_default_provider();
        renderer
            .prepare(&binary_store(&config), Cancel::new())
            .await?;
    }
    let result: Result<()> = async {
        // The harness supplies the publishers directly. Register the usual input
        // paths without launching the studio's on-demand relay command.
        program.set_demand(Some(String::new())).await?;
        program
            .ensure(&installed, moq.clone(), codec, Cancel::new())
            .await?;
        tokio::time::timeout(
            Duration::from_secs(12),
            program
                .status()
                .wait_for(|s| s.process.state == ProcessState::Running),
        )
        .await??;
        println!("{}", json!({"ready":program.ports()}));
        let mut lines = BufReader::new(tokio::io::stdin()).lines();
        while let Some(command) = lines.next_line().await? {
            match command.as_str() {
                "start" | "start 1" | "start 4" => {
                    let cameras = match command.as_str() {
                        "start 1" => 1,
                        "start 4" => 4,
                        _ => 0,
                    };
                    let plan = RenderPlan {
                        target: ProgramTarget {
                            server: program.server(),
                            key: PROGRAM_KEY.into(),
                        },
                        encoding,
                        recording: Some(RecordingTarget {
                            recorder_id: "lab".into(),
                            directory: directory.join("record"),
                        }),
                    };
                    renderer.render(plan).await?;
                    start_layers(&renderer, &pages, &encoding, cameras).await?;
                }
                "stats" => {
                    let (_, process) = renderer.processes().borrow().clone().context("stopped")?;
                    let mut stats = process.stats();
                    tokio::time::timeout(Duration::from_secs(10), stats.changed()).await??;
                    println!("{}", json!({"stats":*stats.borrow()}));
                    continue;
                }
                "stop" => renderer.stop().await,
                cmd if cmd.starts_with("preview ") => {
                    let port = cmd["preview ".len()..].parse::<u16>()?;
                    let preview = ProgramPreview {
                        preview_id: "lab".into(),
                        publish: PreviewPublish::Moq(MoqPreviewPublish {
                            protocol: MoqTag::Moq,
                            connect: format!("tcp://127.0.0.1:{port}"),
                            token: None,
                            standby: None,
                            broadcast: "lab".into(),
                        }),
                    };
                    program.set_previews(vec![preview]).await?;
                }
                "unpreview" => program.set_previews(vec![]).await?,
                "standby" | "native" => {
                    ensure!(
                        renderer.processes().borrow().is_none(),
                        "stop the renderer first"
                    );
                    let tracks = if command == "standby" {
                        NativeVideoCodec::H264
                    } else {
                        codec
                    };
                    program
                        .ensure(&installed, moq.clone(), tracks, Cancel::new())
                        .await?;
                }
                "exit" => break,
                _ => anyhow::bail!("unknown command"),
            }
            println!("{}", json!({"done":command, "ports":program.ports()}));
        }
        Ok(())
    }
    .await;
    renderer.stop().await;
    program.dispose().await;
    result
}

async fn start_layers(
    renderer: &NativeRenderer,
    pages: &[PathBuf],
    encoding: &Encoding,
    cameras: usize,
) -> Result<()> {
    let (_, process) = renderer
        .processes()
        .borrow()
        .clone()
        .context("no renderer")?;
    let canvas =
        json!({"width":encoding.width, "height":encoding.height, "frameRate": encoding.fps});
    let mut layers: Vec<_> = (0..pages.len()).map(|i| format!("layer-{i}")).collect();
    if cameras > 0 {
        layers.insert(0, "cameras".into());
    }
    process.set_layers(layers);
    let publish = |layer: &str,
                   sources: Vec<serde_json::Value>,
                   items: Vec<serde_json::Value>|
     -> Result<()> {
        let setup = json!({"kind":"setup","id":layer,"canvas":canvas,"assets":{"version":"v","entries":[]},"serve":{}});
        let update = json!({"kind":"update","snapshot":{"id":layer,"revision":1,"canvas":canvas,
            "activeScene":"main","sources":sources,"scenes":[{"id":"main","items":items,"audio":[]}]}});
        process.apply_layer(layer, serde_json::from_value(setup)?);
        process.apply_layer(layer, serde_json::from_value(update)?);
        Ok(())
    };
    let item = |id: &str, frame: serde_json::Value| {
        let placement = json!({"destination":frame,"fit":"stretch","sourceCrop":{"top":0,"left":0,"bottom":0,"right":0},
                                "alignment":{"horizontal":"center","vertical":"center"}});
        json!({"id":id,"sourceId":id,"frame":frame,"placement":placement,
                "visible":true,"opacity":1,"rotation":0})
    };
    if cameras > 0 {
        let side = if cameras == 1 { 1 } else { 2 };
        let (width, height) = (encoding.width / side, encoding.height / side);
        let size = json!({"width":width,"height":height});
        let mut sources = Vec::new();
        let mut items = Vec::new();
        for i in 0..cameras {
            let id = format!("camera-{i}");
            let props = json!({"streamId":format!("00000000-0000-4000-8000-{i:012}"),
                        "organisationId":"00000000-0000-4000-8000-000000000000","size":size,"video":true});
            let mut source = json!({"id":id,"kind":"ctv-stream","size":size,"props":props});
            if i == 0 {
                source["audio"] = json!({"balance":0,"filters":[],"monitor":"off","mono":false,
                    "muted":false,"syncOffsetMs":0,"tracks":[1],"volumeDb":0});
            }
            sources.push(source);
            let frame = json!({"x":i as u32 % side * width,"y":i as u32 / side * height,"width":width,"height":height});
            items.push(item(&id, frame));
        }
        publish("cameras", sources, items)?;
    }
    for (i, page) in pages.iter().enumerate() {
        let url =
            url::Url::from_file_path(page).map_err(|_| anyhow::anyhow!("expected a local file"))?;
        let page = json!({"id":"page","kind":"browser","size":{"width":encoding.width,"height":encoding.height},
                          "props":{"url":url.as_str()}});
        let frame = json!({"x":0, "y":0, "width":encoding.width, "height":encoding.height});
        publish(&format!("layer-{i}"), vec![page], vec![item("page", frame)])?;
    }
    let mut outputs = process.outputs();
    let opened = outputs.wait_for(|outputs| {
        ["program", "record"].iter().all(|&key| {
            outputs
                .get(key)
                .is_some_and(|o| o.phase == ConnectionPhase::Open)
        })
    });
    tokio::time::timeout(Duration::from_secs(15), opened)
        .await
        .context("waiting for outputs")??;
    Ok(())
}
