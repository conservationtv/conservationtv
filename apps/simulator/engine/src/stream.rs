use anyhow::{Context, Result};
use std::{
    io::Write,
    process::{Child, Command, Stdio},
    sync::{
        Arc,
        atomic::{AtomicBool, Ordering},
        mpsc::{RecvTimeoutError, SyncSender, TryRecvError, sync_channel},
    },
};
pub struct Encoder {
    child: Child,
    pub tx: SyncSender<Arc<Vec<u8>>>,
    pub alive: Arc<AtomicBool>,
}
impl Encoder {
    /// `audio`, an AAC file, is looped and sent as the stream's audio track.
    #[allow(clippy::too_many_arguments)]
    pub fn start(
        bin: &str,
        url: &str,
        w: usize,
        h: usize,
        fps: u32,
        bitrate: u32,
        preset: &str,
        audio: Option<&std::path::Path>,
    ) -> Result<Self> {
        // Capped at half as much again over each second.
        let (average, cap) = (bitrate.to_string(), (bitrate / 2 * 3).to_string());
        let mut command = Command::new(bin);
        command.args([
            "-hide_banner",
            "-loglevel",
            "warning",
            "-nostdin",
            "-f",
            "rawvideo",
            // The renderer converts each new frame once (Frame::yuv420p), so FFmpeg doesn't per frame.
            "-pixel_format",
            "yuv420p",
            "-video_size",
            &format!("{w}x{h}"),
            "-framerate",
            &fps.to_string(),
            "-i",
            "pipe:0",
        ]);
        match audio {
            // Read at its own rate, from the start again at the end. FFmpeg's RTSP output can't
            // copy ADTS AAC (it needs the config up front), so it's encoded again: AAC-LC at the
            // file's own rate and channels, at 48 kbit/s like the example loops.
            Some(file) => {
                command
                    .args(["-re", "-stream_loop", "-1", "-i"])
                    .arg(file)
                    .args(["-map", "0:v", "-map", "1:a", "-c:a", "aac", "-b:a", "48k"]);
            }
            None => {
                command.arg("-an");
            }
        }
        let mut child = command
            .args([
                "-c:v",
                "libx264",
                // Most frames repeat while the camera is still, so a slower preset costs little CPU and
                // spends the bitrate far better than ultrafast.
                "-preset",
                preset,
                "-tune",
                "zerolatency",
                "-threads",
                "2",
                "-pix_fmt",
                "yuv420p",
                // A keyframe every two seconds, nearer a real Axis camera than every second.
                "-g",
                &(fps * 2).to_string(),
                // An average, capped over each second: the output's budget (`Video::output`).
                "-b:v",
                &average,
                "-maxrate",
                &cap,
                "-bufsize",
                &cap,
                "-f",
                "rtsp",
                "-rtsp_transport",
                "tcp",
                url,
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .spawn()
            .context("Start FFmpeg (install it or set --ffmpeg)")?;
        let mut stdin = child.stdin.take().unwrap();
        let (tx, rx) = sync_channel::<Arc<Vec<u8>>>(1);
        let alive = Arc::new(AtomicBool::new(true));
        let flag = alive.clone();
        std::thread::spawn(move || {
            let mut frame = loop {
                if !flag.load(Ordering::Relaxed) {
                    return;
                }
                match rx.recv_timeout(std::time::Duration::from_millis(100)) {
                    Ok(frame) => break frame,
                    Err(RecvTimeoutError::Timeout) => continue,
                    Err(RecvTimeoutError::Disconnected) => {
                        flag.store(false, Ordering::Relaxed);
                        return;
                    }
                }
            };
            let period = std::time::Duration::from_secs_f64(1. / fps as f64);
            let mut deadline = std::time::Instant::now();
            // Raw video carries no timestamps: supply frames at the declared rate,
            // repeating the latest view while rendering is busy. Otherwise a slow
            // PTZ render makes the stream's media clock fall behind wall time.
            'publish: while flag.load(Ordering::Relaxed) {
                loop {
                    match rx.try_recv() {
                        Ok(newest) => frame = newest,
                        Err(TryRecvError::Empty) => break,
                        Err(TryRecvError::Disconnected) => break 'publish,
                    }
                }
                if let Err(e) = stdin.write_all(&frame) {
                    eprintln!("RTSP encoder stopped: {e}");
                    break;
                }
                deadline += period;
                let now = std::time::Instant::now();
                if deadline > now {
                    std::thread::sleep(deadline - now);
                } else {
                    deadline = now;
                }
            }
            flag.store(false, Ordering::Relaxed);
        });
        Ok(Self { child, tx, alive })
    }
    pub fn stop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
        self.alive.store(false, Ordering::Relaxed);
    }
}
impl Drop for Encoder {
    fn drop(&mut self) {
        self.stop();
    }
}
