//! Loopback programme harness. Runs the real native controller and its MediaMTX in a fresh directory.
//! No studio connection, forwards or external relays. See tools/native-renderer/README.md.
use std::path::PathBuf;
use std::process::ExitCode;
use std::sync::Arc;
use std::time::Duration;

use anyhow::{Context, Result, ensure};
use ctv_agent_core::binaries::Installed;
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
        binary_cache: None,
        secret_key: [0; 32],
        studio_url: "http://127.0.0.1".into(),
        peers: None,
        mediamtx_ports: None,
        moq: Some(moq.clone()),
        vignette_native: Some(binary("AGENT_VIGNETTE_NATIVE")?),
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
    let result: Result<()> = async {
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
                "start" => {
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
                    start_pages(&renderer, &pages, &encoding).await?;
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

async fn start_pages(
    renderer: &NativeRenderer,
    pages: &[PathBuf],
    encoding: &Encoding,
) -> Result<()> {
    let (_, process) = renderer
        .processes()
        .borrow()
        .clone()
        .context("no renderer")?;
    let canvas =
        json!({"width":encoding.width, "height":encoding.height, "frameRate": encoding.fps});
    let frame = json!({"x":0, "y":0, "width":encoding.width, "height":encoding.height});
    let layers: Vec<_> = (0..pages.len()).map(|i| format!("layer-{i}")).collect();
    process.set_layers(layers.clone());
    for (layer, page) in layers.iter().zip(pages) {
        let url =
            url::Url::from_file_path(page).map_err(|_| anyhow::anyhow!("expected a local file"))?;
        let setup = json!({"kind":"setup","id":layer,"canvas":canvas,"assets":{"version":"v","entries":[]},"serve":{}});
        let placement = json!({"destination":frame,"fit":"stretch","sourceCrop":{"top":0,"left":0,"bottom":0,"right":0},
                                "alignment":{"horizontal":"center","vertical":"center"}});
        let item = json!({"id":"picture","sourceId":"page","frame":frame,"placement":placement,
                          "visible":true,"opacity":1,"rotation":0});
        let page = json!({"id":"page","kind":"browser","size":{"width":encoding.width,"height":encoding.height},
                          "props":{"url":url.as_str()}});
        let update = json!({"kind":"update","snapshot":{"id":layer,"revision":1,"canvas":canvas,
            "activeScene":"main","sources":[page],"scenes":[{"id":"main","items":[item],"audio":[]}]}});
        process.apply_layer(layer, serde_json::from_value(setup)?);
        process.apply_layer(layer, serde_json::from_value(update)?);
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
