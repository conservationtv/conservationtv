//! A small RTSP/1.0 server for the camera's own stream, at the Axis path `/axis-media/media.amp`.
//!
//! It answers OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN and GET/SET_PARAMETER, and sends
//! H.264 (RFC 6184, single NAL and FU-A packets) as RTP, interleaved on the RTSP connection
//! (`RTP/AVP/TCP`) or as unicast UDP to the client's ports (`RTP/AVP`). Multicast is declined
//! with 461.
//!
//! The URL's query picks the video, as on a camera: `streamprofile=NAME` and any of
//! `resolution`, `fps`, `videokeyframeinterval`, `videomaxbitrate` and `compression`, which
//! override the profile's. A request that comes to the camera's own output shares its encoder;
//! anything else leases a variant for as long as the connection lasts. An unknown profile is
//! 404, an invalid value 400, and no free variant slot 453 Not Enough Bandwidth (or the output,
//! with `serve_output_when_busy`).
//!
//! A camera with audio adds a second track, `trackID=2`: AAC (RFC 3640, `mpeg4-generic`,
//! AAC-hbr, payload type 97), as an Axis camera sends it. `audio=0` in the URL leaves it out of the description, as on an
//! Axis camera; a client that never sets it up gets video alone.
use crate::{
    Shared, audio,
    h264::{AccessUnit, Feed},
    video::{self, Busy, Lease},
};
use std::{
    collections::HashMap,
    net::{IpAddr, SocketAddr},
    sync::Arc,
};
use tokio::{
    io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
    net::{TcpListener, TcpStream, UdpSocket},
    sync::{broadcast, mpsc},
    task::JoinSet,
};

pub const PATH: &str = "/axis-media/media.amp";
/// RTP payload kept under a typical Ethernet MTU, as a camera sends it.
const MAX_PAYLOAD: usize = 1400;

/// Accepts connections until dropped; dropping it also closes every session.
pub(crate) async fn serve(
    listener: TcpListener,
    feed: Arc<Feed>,
    audio: Option<Arc<audio::Feed>>,
    shared: Arc<Shared>,
) {
    let mut sessions = JoinSet::new();
    let mut next: u64 = 1;
    loop {
        tokio::select! {
            accepted = listener.accept() => match accepted {
                Ok((socket, _)) => {
                    let _ = socket.set_nodelay(true);
                    let id = format!("{:08X}{:04X}", std::process::id().wrapping_mul(2654435761), next);
                    next += 1;
                    sessions.spawn(session(socket, feed.clone(), audio.clone(), shared.clone(), id));
                }
                Err(e) => eprintln!("RTSP accept failed: {e}"),
            },
            Some(_) = sessions.join_next() => {}
        }
    }
}

/// Where a session's RTP goes.
#[derive(Clone)]
enum Sink {
    /// Interleaved on the RTSP connection, on this channel.
    Tcp(u8),
    /// From our RTP port to the client's.
    Udp { rtp: Arc<UdpSocket>, to: SocketAddr },
}

/// A session's transport once SETUP agreed it. The RTCP socket is held so its port stays ours.
struct Transport {
    sink: Sink,
    _rtcp: Option<UdpSocket>,
}

struct Request {
    method: String,
    url: String,
    headers: HashMap<String, String>,
}

impl Request {
    fn header(&self, name: &str) -> Option<&str> {
        self.headers
            .get(&name.to_ascii_lowercase())
            .map(String::as_str)
    }
}

/// The video a session gets: its feed, and the lease that keeps a variant's encoder running;
/// and whether it may have the audio (`audio=0` says not).
struct Chosen {
    feed: Arc<Feed>,
    _lease: Option<Lease>,
    audio: bool,
}

/// Which of the stream's tracks a SETUP is for, from the control URL the SDP gave it.
#[derive(Clone, Copy, PartialEq)]
enum Track {
    Video,
    Audio,
}

impl Track {
    fn of(url: &str) -> Self {
        if url.trim_end_matches('/').ends_with("trackID=2") {
            Track::Audio
        } else {
            Track::Video
        }
    }
}

/// Resolves the URL's stream parameters to the output's feed or a variant's; Err is the status.
fn choose(shared: &Shared, output: &Arc<Feed>, url: &str) -> Result<Chosen, &'static str> {
    let query = url.split_once('?').map_or("", |(_, q)| q);
    // A client may append the track to the query (`…?streamprofile=hq/trackID=1`).
    let query = query.split("/trackID=").next().unwrap_or(query);
    let pairs: Vec<(String, String)> =
        serde_urlencoded::from_str(query).map_err(|_| "400 Bad Request")?;
    let mut request = video::Request::default();
    let mut audio = true;
    if let Some((_, name)) = pairs.iter().find(|(k, _)| k == "streamprofile") {
        let profiles = shared.profiles.lock().unwrap();
        let profile = profiles
            .iter()
            .find(|p| p.name == *name)
            .ok_or("404 Not Found")?;
        request = video::Request::parse(&profile.parameters).map_err(|_| "400 Bad Request")?;
    }
    // Parameters that don't shape the video (camera, audio, overlay text…) are accepted as given.
    for (k, v) in pairs.iter().filter(|(k, _)| k != "streamprofile") {
        if k == "audio" {
            audio = match v.as_str() {
                "0" => false,
                "1" => true,
                _ => return Err("400 Bad Request"),
            };
            continue;
        }
        request.set(k, v).map_err(|_| "400 Bad Request")?;
    }
    let video = request.resolve(&shared.output);
    if video == shared.output {
        return Ok(Chosen {
            feed: output.clone(),
            _lease: None,
            audio,
        });
    }
    match shared.variants.h264(video) {
        Ok(lease) => match &lease.variant.sink {
            crate::video::Sink::H264(stream) => Ok(Chosen {
                feed: stream.feed.clone(),
                _lease: Some(lease),
                audio,
            }),
            crate::video::Sink::Picture(_) => Err("500 Internal Server Error"),
        },
        Err(e) if e.is::<Busy>() && shared.serve_output_when_busy => Ok(Chosen {
            feed: output.clone(),
            _lease: None,
            audio,
        }),
        Err(e) if e.is::<Busy>() => Err("453 Not Enough Bandwidth"),
        Err(e) => {
            eprintln!("RTSP variant {video:?} failed: {e:#}");
            Err("500 Internal Server Error")
        }
    }
}

async fn session(
    socket: TcpStream,
    output: Arc<Feed>,
    sound: Option<Arc<audio::Feed>>,
    shared: Arc<Shared>,
    id: String,
) {
    let local = socket.local_addr().ok();
    let peer = socket.peer_addr().ok();
    let (read, mut write) = socket.into_split();
    let (out, mut outgoing) = mpsc::channel::<Vec<u8>>(512);
    let writer = tokio::spawn(async move {
        while let Some(bytes) = outgoing.recv().await {
            if write.write_all(&bytes).await.is_err() {
                break;
            }
        }
    });
    let mut reader = BufReader::new(read);
    let (ssrc, audio_ssrc) = (rand_u32(), rand_u32() ^ 0x5bd1_e995);
    let mut transport: Option<Transport> = None;
    let mut audio_transport: Option<Transport> = None;
    let mut chosen: Option<Chosen> = None;
    let mut playing: Vec<tokio::task::JoinHandle<()>> = Vec::new();
    loop {
        let request = match read_request(&mut reader).await {
            Ok(Some(r)) => r,
            _ => break,
        };
        let cseq = request.header("cseq").unwrap_or("0").to_owned();
        let mut headers = vec![("CSeq".to_owned(), cseq)];
        let mut body = String::new();
        // SETUP without DESCRIBE: the SETUP URL's own query picks the video.
        let mut refused = None;
        if request.method == "SETUP" && chosen.is_none() {
            match choose(&shared, &output, &request.url) {
                Ok(picked) => chosen = Some(picked),
                Err(status) => refused = Some(status),
            }
        }
        let status = match request.method.as_str() {
            "OPTIONS" => {
                headers.push((
                    "Public".into(),
                    "OPTIONS, DESCRIBE, SETUP, PLAY, PAUSE, TEARDOWN, GET_PARAMETER, SET_PARAMETER"
                        .into(),
                ));
                "200 OK"
            }
            "DESCRIBE" if !is_stream(&request.url) => "404 Not Found",
            "DESCRIBE" => match choose(&shared, &output, &request.url) {
                Err(status) => status,
                Ok(picked) => {
                    let feed = picked.feed.clone();
                    let audio = sound.as_deref().filter(|_| picked.audio);
                    // A new DESCRIBE replaces the session's video (and lets go of any old variant).
                    chosen = Some(picked);
                    let ip = local.map(|a| a.ip().to_string());
                    match sdp(&feed, audio, ip.as_deref().unwrap_or("0.0.0.0"), &id).await {
                        Some(sdp) => {
                            headers.push((
                                "Content-Base".into(),
                                format!(
                                    "{}/",
                                    request
                                        .url
                                        .split('?')
                                        .next()
                                        .unwrap_or(&request.url)
                                        .trim_end_matches('/')
                                ),
                            ));
                            headers.push(("Content-Type".into(), "application/sdp".into()));
                            body = sdp;
                            "200 OK"
                        }
                        None => "503 Service Unavailable",
                    }
                }
            },
            "SETUP" if refused.is_some() => refused.unwrap_or("400 Bad Request"),
            "SETUP" => {
                let track = Track::of(&request.url);
                let audible = sound.is_some() && chosen.as_ref().is_none_or(|c| c.audio);
                // Interleaved audio defaults to the channels after the video's, as clients pick.
                let (track_ssrc, channel) = match track {
                    Track::Video => (ssrc, 0),
                    Track::Audio => (audio_ssrc, 2),
                };
                if track == Track::Audio && !audible {
                    "404 Not Found"
                } else {
                    match setup(
                        request.header("transport").unwrap_or(""),
                        local,
                        peer,
                        track_ssrc,
                        channel,
                    )
                    .await
                    {
                        Some((agreed, reply)) => {
                            match track {
                                Track::Video => transport = Some(agreed),
                                Track::Audio => audio_transport = Some(agreed),
                            }
                            headers.push(("Transport".into(), reply));
                            headers.push(("Session".into(), format!("{id};timeout=60")));
                            "200 OK"
                        }
                        None => "461 Unsupported Transport",
                    }
                }
            }
            "PLAY" if transport.is_none() && audio_transport.is_none() => {
                "455 Method Not Valid in This State"
            }
            "PLAY" => {
                if playing.iter().all(|p| p.is_finished()) {
                    playing.clear();
                    if let Some(t) = &transport {
                        let feed = chosen
                            .as_ref()
                            .map_or_else(|| output.clone(), |c| c.feed.clone());
                        playing.push(tokio::spawn(forward(
                            feed,
                            out.clone(),
                            t.sink.clone(),
                            ssrc,
                        )));
                    }
                    if let (Some(t), Some(feed)) = (&audio_transport, &sound) {
                        playing.push(tokio::spawn(forward_audio(
                            feed.clone(),
                            out.clone(),
                            t.sink.clone(),
                            audio_ssrc,
                        )));
                    }
                }
                headers.push(("Session".into(), id.clone()));
                headers.push(("Range".into(), "npt=0.000-".into()));
                "200 OK"
            }
            "PAUSE" => {
                for p in playing.drain(..) {
                    p.abort();
                }
                headers.push(("Session".into(), id.clone()));
                "200 OK"
            }
            "GET_PARAMETER" | "SET_PARAMETER" => {
                headers.push(("Session".into(), id.clone()));
                "200 OK"
            }
            "TEARDOWN" => {
                headers.push(("Session".into(), id.clone()));
                let _ = out.send(response("200 OK", &headers, "")).await;
                break;
            }
            _ => "501 Not Implemented",
        };
        if out.send(response(status, &headers, &body)).await.is_err() {
            break;
        }
    }
    for p in playing {
        p.abort();
    }
    drop(out);
    let _ = writer.await;
}

fn is_stream(url: &str) -> bool {
    let path = url.split('?').next().unwrap_or(url);
    let path = path
        .split_once("://")
        .map_or(path, |(_, rest)| rest.find('/').map_or("/", |i| &rest[i..]));
    // A proxy may put the camera under a prefix (`/serval/axis-media/media.amp`).
    path.trim_end_matches('/').ends_with(PATH)
}

/// Agrees a transport from the client's `Transport` header, in its order of preference:
/// TCP interleaved (on `channel` unless it names its own), or unicast UDP to its
/// `client_port`s. Returns the reply header too.
async fn setup(
    header: &str,
    local: Option<SocketAddr>,
    peer: Option<SocketAddr>,
    ssrc: u32,
    channel: u8,
) -> Option<(Transport, String)> {
    for spec in header.split(',') {
        let params: Vec<&str> = spec.split(';').map(str::trim).collect();
        let value = |key: &str| {
            params
                .iter()
                .find_map(|p| p.strip_prefix(key)?.strip_prefix('='))
        };
        if params.contains(&"multicast") {
            continue;
        }
        match params.first().copied() {
            Some("RTP/AVP/TCP") => {
                let rtp: u8 = value("interleaved")
                    .and_then(|c| c.split('-').next()?.parse().ok())
                    .unwrap_or(channel);
                let reply = format!(
                    "RTP/AVP/TCP;unicast;interleaved={}-{}",
                    rtp,
                    rtp.saturating_add(1)
                );
                return Some((
                    Transport {
                        sink: Sink::Tcp(rtp),
                        _rtcp: None,
                    },
                    reply,
                ));
            }
            Some("RTP/AVP" | "RTP/AVP/UDP") => {
                let (Some(local), Some(peer)) = (local, peer) else {
                    continue;
                };
                let Some(ports) = value("client_port") else {
                    continue;
                };
                let mut ports = ports.split('-').map(|p| p.parse::<u16>().ok());
                let Some(Some(client_rtp)) = ports.next() else {
                    continue;
                };
                let client_rtcp = ports
                    .next()
                    .flatten()
                    .unwrap_or(client_rtp.saturating_add(1));
                let Some((rtp, rtcp)) = udp_pair(local.ip()).await else {
                    continue;
                };
                let (server_rtp, server_rtcp) = (
                    rtp.local_addr().ok()?.port(),
                    rtcp.local_addr().ok()?.port(),
                );
                let reply = format!(
                    "RTP/AVP;unicast;client_port={client_rtp}-{client_rtcp};server_port={server_rtp}-{server_rtcp};ssrc={ssrc:08X}"
                );
                let to = SocketAddr::new(peer.ip(), client_rtp);
                return Some((
                    Transport {
                        sink: Sink::Udp {
                            rtp: Arc::new(rtp),
                            to,
                        },
                        _rtcp: Some(rtcp),
                    },
                    reply,
                ));
            }
            _ => continue,
        }
    }
    None
}

/// An even RTP port and the odd RTCP port above it, as RFC 3550 asks.
async fn udp_pair(ip: IpAddr) -> Option<(UdpSocket, UdpSocket)> {
    for _ in 0..16 {
        let rtp = UdpSocket::bind((ip, 0)).await.ok()?;
        let port = rtp.local_addr().ok()?.port();
        if port % 2 != 0 || port == u16::MAX {
            continue;
        }
        if let Ok(rtcp) = UdpSocket::bind((ip, port + 1)).await {
            return Some((rtp, rtcp));
        }
    }
    None
}

fn response(status: &str, headers: &[(String, String)], body: &str) -> Vec<u8> {
    let mut s = format!("RTSP/1.0 {status}\r\nServer: axis-simulator\r\n");
    for (k, v) in headers {
        s.push_str(&format!("{k}: {v}\r\n"));
    }
    if !body.is_empty() {
        s.push_str(&format!("Content-Length: {}\r\n", body.len()));
    }
    s.push_str("\r\n");
    s.push_str(body);
    s.into_bytes()
}

/// Reads the next request, skipping interleaved RTCP the client sends on the same connection.
async fn read_request<R: AsyncBufReadExt + Unpin>(
    reader: &mut R,
) -> std::io::Result<Option<Request>> {
    loop {
        let buf = reader.fill_buf().await?;
        if buf.is_empty() {
            return Ok(None);
        }
        if buf[0] == b'$' {
            let mut head = [0u8; 4];
            reader.read_exact(&mut head).await?;
            let len = u16::from_be_bytes([head[2], head[3]]) as u64;
            tokio::io::copy(&mut reader.take(len), &mut tokio::io::sink()).await?;
            continue;
        }
        let mut line = String::new();
        if reader.read_line(&mut line).await? == 0 {
            return Ok(None);
        }
        let mut parts = line.split_whitespace();
        let (Some(method), Some(url)) = (parts.next(), parts.next()) else {
            continue;
        };
        let (method, url) = (method.to_owned(), url.to_owned());
        let mut headers = HashMap::new();
        loop {
            line.clear();
            if reader.read_line(&mut line).await? == 0 {
                return Ok(None);
            }
            let header = line.trim_end();
            if header.is_empty() {
                break;
            }
            if let Some((k, v)) = header.split_once(':') {
                headers.insert(k.trim().to_ascii_lowercase(), v.trim().to_owned());
            }
        }
        let length: u64 = headers
            .get("content-length")
            .and_then(|v| v.parse().ok())
            .unwrap_or(0);
        tokio::io::copy(&mut reader.take(length.min(65536)), &mut tokio::io::sink()).await?;
        return Ok(Some(Request {
            method,
            url,
            headers,
        }));
    }
}

/// The session description, once the encoder knows its parameter sets (up to five seconds),
/// with the audio track after the video when there is one.
async fn sdp(feed: &Feed, audio: Option<&audio::Feed>, ip: &str, id: &str) -> Option<String> {
    let mut params = feed.params.clone();
    let params = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        params.wait_for(Option::is_some),
    )
    .await
    .ok()?
    .ok()?
    .clone()?;
    let profile = params
        .sps
        .get(1..4)
        .map(|b| format!("{:02X}{:02X}{:02X}", b[0], b[1], b[2]))
        .unwrap_or_else(|| "42C01F".into());
    let mut sdp = format!(
        "v=0\r\no=- {id} 1 IN IP4 {ip}\r\ns=AXIS-style simulator\r\nc=IN IP4 0.0.0.0\r\nt=0 0\r\na=control:*\r\na=range:npt=0-\r\n\
         m=video 0 RTP/AVP 96\r\na=rtpmap:96 H264/90000\r\n\
         a=fmtp:96 packetization-mode=1;profile-level-id={profile};sprop-parameter-sets={},{}\r\n\
         a=framerate:{}\r\na=framesize:96 {}-{}\r\na=control:trackID=1\r\n",
        base64(&params.sps),
        base64(&params.pps),
        feed.video.fps,
        feed.video.width,
        feed.video.height,
    );
    if let Some(audio) = audio {
        sdp.push_str(&format!(
            "m=audio 0 RTP/AVP 97\r\na=rtpmap:97 mpeg4-generic/{}/{}\r\n\
             a=fmtp:97 streamtype=5;profile-level-id=15;mode=AAC-hbr;config={:02X}{:02X};sizelength=13;indexlength=3;indexdeltalength=3\r\n\
             a=control:trackID=2\r\n",
            audio.sample_rate, audio.channels, audio.config[0], audio.config[1],
        ));
    }
    Some(sdp)
}

/// Sends one RTP packet down a session's sink; false once the session has gone.
async fn deliver(out: &mpsc::Sender<Vec<u8>>, sink: &Sink, packet: Vec<u8>) -> bool {
    match sink {
        Sink::Tcp(channel) => {
            let mut frame = Vec::with_capacity(packet.len() + 4);
            frame.extend_from_slice(&[b'$', *channel]);
            frame.extend_from_slice(&(packet.len() as u16).to_be_bytes());
            frame.extend_from_slice(&packet);
            out.send(frame).await.is_ok()
        }
        // A lost datagram is the client's to conceal; only a closed session ends this.
        Sink::Udp { rtp, to } => {
            let _ = rtp.send_to(&packet, to).await;
            !out.is_closed()
        }
    }
}

/// Sends the looping audio to one session, as AAC over RTP (RFC 3640, AAC-hbr): each frame in a
/// packet of its own behind one AU header (13-bit size, 3-bit index), split over several packets
/// with the same header if it's over the payload size, the marker on the last.
async fn forward_audio(feed: Arc<audio::Feed>, out: mpsc::Sender<Vec<u8>>, sink: Sink, ssrc: u32) {
    let mut units = feed.units.subscribe();
    let mut seq: u16 = rand_u32() as u16;
    let offset = rand_u32();
    loop {
        let unit = match units.recv().await {
            Ok(unit) => unit,
            Err(broadcast::error::RecvError::Lagged(_)) => continue,
            Err(broadcast::error::RecvError::Closed) => return,
        };
        let timestamp = unit.timestamp.wrapping_add(offset);
        // AU-headers-length in bits, then the AU header: size << 3, index 0.
        let size = ((unit.bytes.len() as u16) << 3).to_be_bytes();
        let headers = [0, 16, size[0], size[1]];
        let chunks: Vec<&[u8]> = unit.bytes.chunks(MAX_PAYLOAD - headers.len()).collect();
        for (i, chunk) in chunks.iter().enumerate() {
            let packet = rtp(
                97,
                ssrc,
                &mut seq,
                timestamp,
                i == chunks.len() - 1,
                &[&headers, chunk],
            );
            if !deliver(&out, &sink, packet).await {
                return;
            }
        }
    }
}

/// Sends access units to one session from its next keyframe on. A session that falls behind
/// skips to the next keyframe rather than sending a picture with missing references.
async fn forward(feed: Arc<Feed>, out: mpsc::Sender<Vec<u8>>, sink: Sink, ssrc: u32) {
    let mut units = feed.units.subscribe();
    feed.keyframe
        .store(true, std::sync::atomic::Ordering::Relaxed);
    let mut seq: u16 = rand_u32() as u16;
    let offset = rand_u32();
    let mut started = false;
    loop {
        let unit = match units.recv().await {
            Ok(unit) => unit,
            Err(broadcast::error::RecvError::Lagged(_)) => {
                started = false;
                feed.keyframe
                    .store(true, std::sync::atomic::Ordering::Relaxed);
                continue;
            }
            Err(broadcast::error::RecvError::Closed) => return,
        };
        if !started && !unit.key {
            continue;
        }
        started = true;
        for packet in packetize(&unit, ssrc, &mut seq, unit.timestamp.wrapping_add(offset)) {
            if !deliver(&out, &sink, packet).await {
                return;
            }
        }
    }
}

fn packetize(unit: &AccessUnit, ssrc: u32, seq: &mut u16, timestamp: u32) -> Vec<Vec<u8>> {
    let mut packets = Vec::new();
    let last_nal = unit.nals.len().saturating_sub(1);
    for (i, nal) in unit.nals.iter().enumerate() {
        let last = i == last_nal;
        if nal.len() <= MAX_PAYLOAD {
            packets.push(rtp(96, ssrc, seq, timestamp, last, &[nal]));
            continue;
        }
        let (header, payload) = (nal[0], &nal[1..]);
        let indicator = (header & 0xe0) | 28;
        let chunks: Vec<&[u8]> = payload.chunks(MAX_PAYLOAD - 2).collect();
        for (j, chunk) in chunks.iter().enumerate() {
            let (first, end) = (j == 0, j == chunks.len() - 1);
            let fu = (u8::from(first) << 7) | (u8::from(end) << 6) | (header & 0x1f);
            packets.push(rtp(
                96,
                ssrc,
                seq,
                timestamp,
                last && end,
                &[&[indicator, fu], chunk],
            ));
        }
    }
    packets
}

fn rtp(
    payload_type: u8,
    ssrc: u32,
    seq: &mut u16,
    timestamp: u32,
    marker: bool,
    parts: &[&[u8]],
) -> Vec<u8> {
    let mut packet = Vec::with_capacity(12 + parts.iter().map(|p| p.len()).sum::<usize>());
    packet.extend_from_slice(&[0x80, (u8::from(marker) << 7) | payload_type]);
    packet.extend_from_slice(&seq.to_be_bytes());
    packet.extend_from_slice(&timestamp.to_be_bytes());
    packet.extend_from_slice(&ssrc.to_be_bytes());
    for part in parts {
        packet.extend_from_slice(part);
    }
    *seq = seq.wrapping_add(1);
    packet
}

fn rand_u32() -> u32 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u64(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos() as u64),
    );
    h.finish() as u32
}

fn base64(bytes: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
    let mut out = String::with_capacity(bytes.len().div_ceil(3) * 4);
    for chunk in bytes.chunks(3) {
        let n = (chunk[0] as u32) << 16
            | (*chunk.get(1).unwrap_or(&0) as u32) << 8
            | *chunk.get(2).unwrap_or(&0) as u32;
        for i in 0..4 {
            if i <= chunk.len() {
                out.push(TABLE[(n >> (18 - 6 * i) & 63) as usize] as char);
            } else {
                out.push('=');
            }
        }
    }
    out
}
