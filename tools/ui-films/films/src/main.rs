use fframes::cli::{self, Renderer, clap};
use fframes::{
    AVPixelFormat, EncoderOptions, RenderOptions, StaticMediaProvider, Video, YuvMatrix,
};
#[cfg(all(
    not(test),
    feature = "dynamic-linking",
    any(target_os = "macos", target_os = "linux"),
    not(target_feature = "crt-static"),
))]
use fframes_dylib as _;
use fframes_skia_renderer::{SkiaPipelineConfig, cli::SkiaRenderers};
use films::{
    FilmsMedia, UiFilm,
    reel::{Reel, ReelVideo},
    shot::{Shot, Showing},
    take::Take,
};
use std::path::Path;
use std::process::ExitCode;

/// Which film, and how it is shown, next to fframes' own flags.
#[derive(Debug, Clone, clap::Args)]
struct FilmArgs {
    /// Which film: src/films/ has them all.
    #[arg(long, default_value = "new-menu", global = true)]
    film: String,
    /// light or dark.
    #[arg(long, default_value = "light", global = true)]
    theme: String,
    /// stage (1920×1080, the interaction by itself), clear (the same with a transparent background, as ProRes 4444 for a
    /// .mov) or plain (the whole page, as recorded).
    #[arg(long, default_value = "stage", global = true)]
    shot: String,
    /// How fast it plays: 0.5 is half as fast as it was.
    #[arg(long, default_value_t = 1., global = true)]
    speed: f64,
    /// Many films on one timeline instead of one, as this file says (src/reel.rs).
    #[arg(long, global = true)]
    reel: Option<String>,
    /// Where the takes are.
    #[arg(long, default_value = concat!(env!("CARGO_MANIFEST_DIR"), "/../out"), global = true)]
    takes: String,
}

fn run<const W: usize, const H: usize, const CLEAR: bool>(
    args: cli::Cli<FilmArgs>,
    showing: Showing,
) -> ExitCode {
    let media = FilmsMedia::prepare().expect("media");
    let video = UiFilm::<W, H, CLEAR> {
        media: &media,
        showing,
    };
    play(args, &video, &media, CLEAR)
}

fn play(
    args: cli::Cli<FilmArgs>,
    video: &(impl Video + Send),
    media: &FilmsMedia,
    clear: bool,
) -> ExitCode {
    let encoder = if clear {
        EncoderOptions {
            preferred_encoder: Some("prores_ks"),
            pixel_format: AVPixelFormat::AV_PIX_FMT_YUVA444P10LE,
            color_matrix: YuvMatrix::Bt709,
            // The same quality throughout (4, in FFmpeg's units of 118): a cap on size smears small words instead.
            codec_params: Some(&[
                ("profile", "4444"),
                ("alpha_bits", "8"),
                ("vendor", "apl0"),
                ("flags", "+qscale"),
                ("global_quality", "472"),
            ]),
            ..Default::default()
        }
    } else {
        EncoderOptions {
            preferred_encoder: Some("libx264"),
            // What players take HD video to be in.
            color_matrix: YuvMatrix::Bt709,
            // With its grain, which softly lit parts show in steps and blocks without.
            codec_params: Some(&[("crf", "13"), ("preset", "medium"), ("tune", "grain")]),
            ..Default::default()
        }
    };
    cli::new(
        video,
        RenderOptions {
            media: Some(media),
            video_encoder_options: encoder,
            ..Default::default()
        },
    )
    .args(args)
    .renderers(SkiaRenderers {
        default: Some(Renderer::SkiaCpu),
        pipeline: SkiaPipelineConfig::default(),
    })
    .preview(fframes_native_player::cli_preview)
    .run()
}

fn main() -> ExitCode {
    let args = cli::parse::<FilmArgs>();
    let FilmArgs {
        film,
        theme,
        shot,
        speed,
        reel,
        takes,
    } = args.app.clone();
    if let Some(file) = reel {
        let reel = Reel::read(Path::new(&file), Path::new(&takes))
            .unwrap_or_else(|error| panic!("{file}: {error}"));
        let media = FilmsMedia::prepare().expect("media");
        let video = ReelVideo {
            media: &media,
            reel,
        };
        return play(args, &video, &media, false);
    }
    let folder = Path::new(&takes).join(format!("{film}-{theme}"));
    let take = Take::read(&folder).unwrap_or_else(|error| {
        panic!(
            "{}: {error} (record it with `pnpm record {film}`)",
            folder.display()
        )
    });
    let size = (take.width as usize, take.height as usize);
    let show = |shot| Showing::new(take, shot, theme == "dark", speed);
    match (shot.as_str(), size) {
        ("stage", _) => run::<1920, 1080, false>(args, show(Shot::Stage)),
        ("clear", _) => run::<1920, 1080, true>(args, show(Shot::Clear)),
        // Only for comparing with a recording, so only at the sizes those checked are.
        (_, (330, 520)) => run::<660, 1040, false>(args, show(Shot::Plain)),
        (_, (800, 760)) => run::<1600, 1520, false>(args, show(Shot::Plain)),
        (_, (480, 420)) => run::<960, 840, false>(args, show(Shot::Plain)),
        (_, (640, 520)) => run::<1280, 1040, false>(args, show(Shot::Plain)),
        (_, (700, 520)) => run::<1400, 1040, false>(args, show(Shot::Plain)),
        (_, (390, 844)) => run::<780, 1688, false>(args, show(Shot::Plain)),
        (_, (800, 520)) => run::<1600, 1040, false>(args, show(Shot::Plain)),
        (_, (560, 480)) => run::<1120, 960, false>(args, show(Shot::Plain)),
        (_, (560, 520)) => run::<1120, 1040, false>(args, show(Shot::Plain)),
        (_, (640, 460)) => run::<1280, 920, false>(args, show(Shot::Plain)),
        (_, (1000, 660)) => run::<2000, 1320, false>(args, show(Shot::Plain)),
        (_, (900, 620)) => run::<1800, 1240, false>(args, show(Shot::Plain)),
        (_, (760, 640)) => run::<1520, 1280, false>(args, show(Shot::Plain)),
        (_, (760, 760)) => run::<1520, 1520, false>(args, show(Shot::Plain)),
        (_, (580, 620)) => run::<1160, 1240, false>(args, show(Shot::Plain)),
        (_, (1060, 640)) => run::<2120, 1280, false>(args, show(Shot::Plain)),
        (_, (1024, 560)) => run::<2048, 1120, false>(args, show(Shot::Plain)),
        (_, (1000, 640)) => run::<2000, 1280, false>(args, show(Shot::Plain)),
        (_, (860, 560)) => run::<1720, 1120, false>(args, show(Shot::Plain)),
        (_, (980, 560)) => run::<1960, 1120, false>(args, show(Shot::Plain)),
        (_, (1280, 480)) => run::<2560, 960, false>(args, show(Shot::Plain)),
        (_, (1280, 560)) => run::<2560, 1120, false>(args, show(Shot::Plain)),
        (_, (1280, 720)) => run::<2560, 1440, false>(args, show(Shot::Plain)),
        _ => run::<2880, 1800, false>(args, show(Shot::Plain)),
    }
}
