//! An optional audio track: an AAC file (ADTS, as `.aac`), looped for as long as the camera runs
//! and sent over RTSP alongside the video, as an Axis camera sends its microphone.
//!
//! The file's frames go out as they are, as AAC over RTP (RFC 3640, `mpeg4-generic`, AAC-hbr,
//! on the sample-rate clock), so nothing is decoded or re-encoded. The loop restarts at the first
//! frame; a file encoded as a loop (each frame encoded after the audio that precedes it in the
//! loop, as the examples' are) joins without a gap.
use anyhow::{Context, Result, ensure};
use std::{
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
    },
    time::{Duration, Instant},
};
use tokio::sync::broadcast;

/// One raw AAC frame (an access unit, its ADTS header removed): 1024 samples.
#[derive(Clone)]
pub struct Frame {
    pub bytes: Arc<[u8]>,
}

/// Samples in every AAC-LC frame.
pub const SAMPLES_PER_FRAME: u32 = 1024;

/// A file's frames, read once.
pub struct Track {
    pub frames: Vec<Frame>,
    pub sample_rate: u32,
    pub channels: u8,
    /// The MPEG-4 AudioSpecificConfig for the SDP's `config=`: object type, rate and channels.
    pub config: [u8; 2],
    pub seconds: f64,
}

impl Track {
    pub fn load(path: &Path) -> Result<Self> {
        let bytes = std::fs::read(path).with_context(|| format!("Read {}", path.display()))?;
        Self::parse(&bytes).with_context(|| format!("Audio {}", path.display()))
    }

    pub fn parse(bytes: &[u8]) -> Result<Self> {
        let mut at = id3v2_len(bytes);
        let mut frames = Vec::new();
        let mut first: Option<Header> = None;
        while at + 7 <= bytes.len() {
            let Some(header) = Header::parse(&bytes[at..]) else {
                at += 1;
                continue;
            };
            let end = at + header.len;
            // A frame counts when the next one starts where it ends (or the file does), so a
            // stray sync pattern inside a tag or junk isn't taken for one.
            let follows = end + 7 > bytes.len() || Header::parse(&bytes[end..]).is_some();
            if end > bytes.len() || !follows {
                at += 1;
                continue;
            }
            let format = *first.get_or_insert(header);
            ensure!(
                (header.object, header.rate_index, header.channels)
                    == (format.object, format.rate_index, format.channels),
                "The audio changes format partway through"
            );
            ensure!(
                header.blocks == 1,
                "Each ADTS frame must hold one AAC frame"
            );
            frames.push(Frame {
                bytes: bytes[at + header.header_len..end].into(),
            });
            at = end;
        }
        let first = first.context("No AAC frames found: use an AAC file in ADTS form (.aac)")?;
        ensure!(
            first.object == 2,
            "Use AAC-LC audio (this file is MPEG-4 audio object type {})",
            first.object
        );
        let sample_rate = RATES[first.rate_index as usize];
        let seconds = frames.len() as f64 * SAMPLES_PER_FRAME as f64 / sample_rate as f64;
        ensure!(
            seconds >= 0.1,
            "The audio is too short to loop ({seconds:.3} s)"
        );
        let config = ((first.object as u16) << 11
            | (first.rate_index as u16) << 7
            | (first.channels as u16) << 3)
            .to_be_bytes();
        Ok(Self {
            frames,
            sample_rate,
            channels: first.channels,
            config,
            seconds,
        })
    }
}

const RATES: [u32; 13] = [
    96_000, 88_200, 64_000, 48_000, 44_100, 32_000, 24_000, 22_050, 16_000, 12_000, 11_025, 8_000,
    7_350,
];

#[derive(Clone, Copy)]
struct Header {
    /// The whole frame, header included.
    len: usize,
    header_len: usize,
    /// MPEG-4 audio object type: 2 is AAC-LC.
    object: u8,
    rate_index: u8,
    channels: u8,
    blocks: u8,
}

impl Header {
    /// An ADTS header (ISO/IEC 14496-3, 1.A.2): 7 bytes, or 9 with a CRC.
    fn parse(b: &[u8]) -> Option<Self> {
        if b.len() < 7 || b[0] != 0xff || b[1] & 0xf6 != 0xf0 {
            return None;
        }
        let header_len = if b[1] & 1 == 1 { 7 } else { 9 };
        let object = (b[2] >> 6) + 1;
        let rate_index = (b[2] >> 2) & 0xf;
        let channels = ((b[2] & 1) << 2) | (b[3] >> 6);
        let len = (((b[3] & 3) as usize) << 11) | ((b[4] as usize) << 3) | (b[5] >> 5) as usize;
        let blocks = (b[6] & 3) + 1;
        (rate_index < 13 && channels > 0 && len > header_len).then_some(Self {
            len,
            header_len,
            object,
            rate_index,
            channels,
            blocks,
        })
    }
}

/// The length of an ID3v2 tag at the start of the file, footer included; 0 without one.
fn id3v2_len(b: &[u8]) -> usize {
    if b.len() < 10 || &b[..3] != b"ID3" {
        return 0;
    }
    let size = b[6..10]
        .iter()
        .fold(0usize, |n, &x| (n << 7) | (x & 0x7f) as usize);
    10 + size + if b[5] & 0x10 != 0 { 10 } else { 0 }
}

/// One frame on its way out, with its time on the track's sample clock.
pub struct Unit {
    pub bytes: Arc<[u8]>,
    pub timestamp: u32,
}

/// What the player thread and RTSP sessions share.
pub struct Feed {
    pub units: broadcast::Sender<Arc<Unit>>,
    pub sample_rate: u32,
    pub channels: u8,
    pub config: [u8; 2],
}

/// Plays a track on a loop at its own rate, while anyone listens.
pub struct Stream {
    pub feed: Arc<Feed>,
    running: Arc<AtomicBool>,
    thread: Option<std::thread::JoinHandle<()>>,
}

impl Stream {
    pub fn start(track: Arc<Track>) -> Result<Self> {
        let (units, _) = broadcast::channel(64);
        let feed = Arc::new(Feed {
            units,
            sample_rate: track.sample_rate,
            channels: track.channels,
            config: track.config,
        });
        let running = Arc::new(AtomicBool::new(true));
        let (f, run) = (feed.clone(), running.clone());
        let thread = std::thread::Builder::new()
            .name("axis-audio".into())
            .spawn(move || {
                let start = Instant::now();
                // The media clock (in samples) keeps running while nobody listens, so timestamps stay
                // monotonic.
                let mut samples: u64 = 0;
                for frame in track.frames.iter().cycle() {
                    if !run.load(Ordering::Relaxed) {
                        return;
                    }
                    if f.units.receiver_count() > 0 {
                        let _ = f.units.send(Arc::new(Unit {
                            bytes: frame.bytes.clone(),
                            timestamp: samples as u32,
                        }));
                    }
                    samples += SAMPLES_PER_FRAME as u64;
                    let due =
                        start + Duration::from_secs_f64(samples as f64 / track.sample_rate as f64);
                    let now = Instant::now();
                    if due > now {
                        std::thread::sleep(due - now);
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
