//! The built-in H.264 encoder (OpenH264, compiled from source) that feeds the RTSP server.
//!
//! The renderer leaves its newest I420 frame in a slot; this thread encodes the slot at the
//! configured rate, repeating the latest view while rendering is slow, as the FFmpeg path does.
//! It encodes only while an RTSP client is playing, plus once at start to learn the SPS and PPS
//! that DESCRIBE advertises.
use anyhow::{Context, Result};
use openh264::{
    OpenH264API,
    encoder::{
        BitRate, Encoder, EncoderConfig, FrameRate, IntraFramePeriod, RateControlMode, UsageType,
    },
    formats::YUVSlices,
};
use std::{
    sync::{
        Arc, Mutex,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::{broadcast, watch};

/// One encoded picture: its NAL units without start codes, on the 90 kHz RTP clock.
pub struct AccessUnit {
    pub nals: Vec<Vec<u8>>,
    pub timestamp: u32,
    pub key: bool,
}

/// The stream's sequence and picture parameter sets, for the SDP.
#[derive(Clone)]
pub struct Params {
    pub sps: Vec<u8>,
    pub pps: Vec<u8>,
}

/// What the renderer, the encoder thread and RTSP sessions share.
pub struct Feed {
    /// The renderer's newest frame as I420.
    pub latest: Mutex<Option<Arc<Vec<u8>>>>,
    pub units: broadcast::Sender<Arc<AccessUnit>>,
    pub params: watch::Receiver<Option<Params>>,
    /// Set by a session that needs a keyframe to start or recover; the next encode is an IDR.
    pub keyframe: AtomicBool,
    pub video: crate::video::Video,
}

pub struct Stream {
    pub feed: Arc<Feed>,
    running: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Stream {
    /// An encoder for `video`. The camera's own output (`Video::output`) has a 720p camera's
    /// budget, near what a real Axis sends, and a keyframe every two seconds, so a client that
    /// joins mid-stream starts quickly; a profile may ask for others.
    pub fn start(video: crate::video::Video) -> Result<Self> {
        let crate::video::Video {
            width, height, fps, ..
        } = video;
        let config = EncoderConfig::new()
            .usage_type(UsageType::CameraVideoRealTime)
            .rate_control_mode(RateControlMode::Bitrate)
            .bitrate(BitRate::from_bps(video.bitrate))
            .max_frame_rate(FrameRate::from_hz(fps as f32))
            .intra_frame_period(IntraFramePeriod::from_num_frames(video.keyframe_interval))
            .skip_frames(false);
        let mut encoder = Encoder::with_api_config(OpenH264API::from_source(), config)
            .context("Start the H.264 encoder")?;
        let (units, _) = broadcast::channel(32);
        let (params_tx, params) = watch::channel(None);
        let feed = Arc::new(Feed {
            latest: Mutex::new(None),
            units,
            params,
            keyframe: AtomicBool::new(false),
            video,
        });
        let running = Arc::new(AtomicBool::new(true));
        let (f, run) = (feed.clone(), running.clone());
        let thread = std::thread::Builder::new()
            .name("axis-h264".into())
            .spawn(move || {
                let ticks_per_frame = 90_000 / fps as u64;
                let start = Instant::now();
                // Frame slots since `start`, so the media clock is wall time, as a camera's is, and
                // the audio's (its sample count, paced from its own start) stays with it.
                let mut frame_index: u64 = 0;
                while run.load(Ordering::Relaxed) {
                    let frame = f.latest.lock().unwrap().clone();
                    let watching = f.units.receiver_count() > 0;
                    if let Some(yuv) = frame
                        && (watching || params_tx.borrow().is_none())
                    {
                        if f.keyframe.swap(false, Ordering::Relaxed) {
                            encoder.force_intra_frame();
                        }
                        match encode(&mut encoder, &yuv, width, height) {
                            Ok((nals, key)) => {
                                if params_tx.borrow().is_none() {
                                    let find = |t: u8| {
                                        nals.iter()
                                            .find(|n| n.first().is_some_and(|b| b & 0x1f == t))
                                            .cloned()
                                    };
                                    if let (Some(sps), Some(pps)) = (find(7), find(8)) {
                                        params_tx.send_replace(Some(Params { sps, pps }));
                                    }
                                }
                                let timestamp = frame_index.wrapping_mul(ticks_per_frame) as u32;
                                let _ = f.units.send(Arc::new(AccessUnit {
                                    nals,
                                    timestamp,
                                    key,
                                }));
                            }
                            Err(e) => eprintln!("H.264 encode failed: {e:#}"),
                        }
                    }
                    // The media clock keeps running while nobody watches, so timestamps stay monotonic.
                    // An encode that ran late skips the slots it overran, as a busy camera drops
                    // frames: waiting them out instead would leave the video behind the audio for good.
                    let due = (start.elapsed().as_secs_f64() * fps as f64) as u64;
                    frame_index = (frame_index + 1).max(due);
                    let next = start + Duration::from_secs_f64(frame_index as f64 / fps as f64);
                    let now = Instant::now();
                    if next > now {
                        std::thread::sleep(next - now);
                    }
                }
            })?;
        Ok(Self {
            feed,
            running,
            thread: Some(thread),
        })
    }

    pub fn stop(&mut self) {
        self.running.store(false, Ordering::Relaxed);
        if let Some(thread) = self.thread.take() {
            let _ = thread.join();
        }
    }
}

impl Drop for Stream {
    fn drop(&mut self) {
        self.stop();
    }
}

fn encode(encoder: &mut Encoder, yuv: &[u8], w: usize, h: usize) -> Result<(Vec<Vec<u8>>, bool)> {
    let (luma, chroma) = (w * h, (w / 2) * (h / 2));
    anyhow::ensure!(yuv.len() >= luma + 2 * chroma, "Short I420 frame");
    let planes = (
        &yuv[..luma],
        &yuv[luma..luma + chroma],
        &yuv[luma + chroma..luma + 2 * chroma],
    );
    let source = YUVSlices::new(planes, (w, h), (w, w / 2, w / 2));
    let bitstream = encoder.encode(&source)?;
    let key = matches!(bitstream.frame_type(), openh264::encoder::FrameType::IDR);
    let mut nals = Vec::new();
    for l in 0..bitstream.num_layers() {
        let layer = bitstream.layer(l).unwrap();
        for n in 0..layer.nal_count() {
            let nal = strip_start_code(layer.nal_unit(n).unwrap());
            if !nal.is_empty() {
                nals.push(nal.to_vec());
            }
        }
    }
    Ok((nals, key))
}

fn strip_start_code(nal: &[u8]) -> &[u8] {
    nal.strip_prefix(&[0, 0, 0, 1])
        .or_else(|| nal.strip_prefix(&[0, 0, 1]))
        .unwrap_or(nal)
}
