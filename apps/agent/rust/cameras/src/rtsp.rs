//! Asking a camera's RTSP server to describe a stream (`DESCRIBE`), which is all a probe needs (rtsp.ts): the camera
//! answers with what it would send, without sending any of it, so nothing is encoded or pulled. And, less often,
//! reading its clock off one of its streams ([`read_camera_clock`], below). Answers a challenge for credentials once,
//! by Digest (which Axis cameras ask for) or Basic, with those in the URL.

use std::collections::HashMap;
use std::io;
use std::sync::{Arc, OnceLock};
use std::time::{Duration, Instant};

use percent_encoding::percent_decode_str;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};
use tokio::net::TcpStream;
use url::{Host, Url};

use crate::digest::{basic, challenge_of, is_scheme, md5_hex};
use crate::machine::now_ms;

const DEFAULT_PORT: u16 = 554;

/// Why a camera said nothing, in a few words: `connection refused`, `timed out`, `401 Unauthorized`.
pub type Reason = String;

/// One RTSP response's status, headers (by lowercase name) and body: a `DESCRIBE`'s body is its stream description
/// (SDP).
struct Response {
    status: u16,
    text: String,
    headers: HashMap<String, String>,
    body: String,
}

/// A message read off the connection: a response, or a frame the server interleaves on the connection once the stream
/// plays (`$`, RFC 2326 §10.12), with its channel and payload.
enum Message {
    Response(Response),
    Interleaved { channel: u8, payload: Vec<u8> },
}

trait Socket: AsyncRead + AsyncWrite + Unpin + Send {}
impl<T: AsyncRead + AsyncWrite + Unpin + Send> Socket for T {}

/// Why a connection failed, in a few words.
fn reason_of(error: &io::Error) -> Reason {
    match error.kind() {
        io::ErrorKind::ConnectionRefused => "connection refused".to_owned(),
        io::ErrorKind::HostUnreachable | io::ErrorKind::NetworkUnreachable => {
            "no route to it".to_owned()
        }
        io::ErrorKind::ConnectionReset => "connection reset".to_owned(),
        io::ErrorKind::TimedOut => "timed out".to_owned(),
        _ => error.to_string(),
    }
}

/// A response's status line and headers, from everything before the blank line that ends them.
fn parse_head(head: &str) -> Option<(u16, String, HashMap<String, String>)> {
    let mut lines = head.split("\r\n");
    let status_line = lines.next().unwrap_or("");
    let rest = status_line.strip_prefix("RTSP/")?;
    let bytes = rest.as_bytes();
    if bytes.len() < 7
        || !bytes[0].is_ascii_digit()
        || bytes[1] != b'.'
        || !bytes[2].is_ascii_digit()
        || bytes[3] != b' '
    {
        return None;
    }
    let code = &rest[4..7];
    if !code.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    let text = rest[7..].strip_prefix(' ').unwrap_or(&rest[7..]).to_owned();
    let mut headers = HashMap::new();
    for line in lines {
        if let Some(colon) = line.find(':')
            && colon > 0
        {
            headers.insert(
                line[..colon].trim().to_lowercase(),
                line[colon + 1..].trim().to_owned(),
            );
        }
    }
    Some((code.parse().ok()?, text, headers))
}

/// One RTSP connection's messages, read in order off its socket: responses (status line, headers and a body of their
/// `Content-Length`), and the frames interleaved between them once a stream plays over the connection.
struct Connection {
    socket: Box<dyn Socket>,
    received: Vec<u8>,
}

impl Connection {
    async fn write(&mut self, text: &str) -> Result<(), Reason> {
        self.socket
            .write_all(text.as_bytes())
            .await
            .map_err(|error| reason_of(&error))
    }

    /// The next message, waiting for it to arrive whole.
    async fn next(&mut self) -> Result<Message, Reason> {
        let mut chunk = [0u8; 16 * 1024];
        loop {
            if let Some(message) = self.take()? {
                return Ok(message);
            }
            match self.socket.read(&mut chunk).await {
                Ok(0) => return Err("connection closed".to_owned()),
                Ok(read) => self.received.extend_from_slice(&chunk[..read]),
                Err(error) => return Err(reason_of(&error)),
            }
        }
    }

    /// The next response, passing over any frame interleaved before it.
    async fn response(&mut self) -> Result<Response, Reason> {
        loop {
            if let Message::Response(response) = self.next().await? {
                return Ok(response);
            }
        }
    }

    /// The next whole message in what has arrived, taken off it; none while it is not all there.
    fn take(&mut self) -> Result<Option<Message>, Reason> {
        let received = &self.received;
        if received.is_empty() {
            return Ok(None);
        }
        if received[0] == 0x24 {
            if received.len() < 4 {
                return Ok(None);
            }
            let length = usize::from(u16::from_be_bytes([received[2], received[3]]));
            if received.len() < 4 + length {
                return Ok(None);
            }
            let channel = received[1];
            let payload = received[4..4 + length].to_vec();
            self.received.drain(..4 + length);
            return Ok(Some(Message::Interleaved { channel, payload }));
        }
        let Some(end) = received.windows(4).position(|window| window == b"\r\n\r\n") else {
            return Ok(None);
        };
        let head: String = received[..end]
            .iter()
            .map(|byte| char::from(*byte))
            .collect();
        let (status, text, headers) =
            parse_head(&head).ok_or_else(|| "not an RTSP server".to_owned())?;
        let length: usize = headers
            .get("content-length")
            .and_then(|length| length.trim().parse().ok())
            .unwrap_or(0);
        let body_start = end + 4;
        if received.len() < body_start + length {
            return Ok(None);
        }
        let body = String::from_utf8_lossy(&received[body_start..body_start + length]).into_owned();
        self.received.drain(..body_start + length);
        Ok(Some(Message::Response(Response {
            status,
            text,
            headers,
            body,
        })))
    }
}

/// The `Authorization` a challenge asks for of a request (`method` and `uri`), with the URL's credentials; `None` for a
/// scheme that isn't known.
fn authorization(challenge: &str, url: &Url, method: &str, uri: &str) -> Option<String> {
    let username = percent_decode_str(url.username())
        .decode_utf8_lossy()
        .into_owned();
    let password = percent_decode_str(url.password().unwrap_or(""))
        .decode_utf8_lossy()
        .into_owned();
    if is_scheme(challenge, "basic") {
        return Some(basic(&username, &password));
    }
    if !is_scheme(challenge, "digest") {
        return None;
    }
    let parameters = challenge_of(challenge);
    let realm = parameters.get("realm").map(String::as_str).unwrap_or("");
    let nonce = parameters.get("nonce").map(String::as_str).unwrap_or("");
    let response = md5_hex(&format!(
        "{}:{nonce}:{}",
        md5_hex(&format!("{username}:{realm}:{password}")),
        md5_hex(&format!("{method}:{uri}"))
    ));
    Some(format!(
        "Digest username=\"{username}\", realm=\"{realm}\", nonce=\"{nonce}\", uri=\"{uri}\", response=\"{response}\""
    ))
}

/// Requests on the connection, and the responses to them, answering a challenge for credentials once when the URL has
/// them: by Digest (which Axis cameras ask for) or Basic. A Digest answer is for the method and URI it is sent with.
struct Requests {
    connection: Connection,
    target: Url,
    sequence: u32,
    challenge: Option<String>,
}

impl Requests {
    fn new(connection: Connection, target: Url) -> Self {
        Self {
            connection,
            target,
            sequence: 0,
            challenge: None,
        }
    }

    async fn send(
        &mut self,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
    ) -> Result<Response, Reason> {
        // Asked again only when refused for credentials, the URL has some, and the server said how to give them.
        let response = self.request(method, uri, headers).await?;
        let challenge = response.headers.get("www-authenticate");
        if response.status != 401 || challenge.is_none() || self.target.username().is_empty() {
            return Ok(response);
        }
        self.challenge = challenge.cloned();
        self.request(method, uri, headers).await
    }

    async fn request(
        &mut self,
        method: &str,
        uri: &str,
        headers: &[(&str, &str)],
    ) -> Result<Response, Reason> {
        self.sequence += 1;
        let mut lines = vec![
            format!("{method} {uri} RTSP/1.0"),
            format!("CSeq: {}", self.sequence),
        ];
        for (name, value) in headers {
            lines.push(format!("{name}: {value}"));
        }
        let authorized = self
            .challenge
            .as_deref()
            .and_then(|challenge| authorization(challenge, &self.target, method, uri));
        if let Some(authorized) = authorized {
            lines.push(format!("Authorization: {authorized}"));
        }
        self.connection
            .write(&format!("{}\r\n\r\n", lines.join("\r\n")))
            .await?;
        self.connection.response().await
    }
}

/// What verifies an `rtsps:` camera: the system's roots, as Node's TLS uses.
fn tls() -> tokio_rustls::TlsConnector {
    static CONNECTOR: OnceLock<tokio_rustls::TlsConnector> = OnceLock::new();
    CONNECTOR
        .get_or_init(|| {
            let mut roots = rustls::RootCertStore::empty();
            for certificate in rustls_native_certs::load_native_certs().certs {
                let _ = roots.add(certificate);
            }
            let provider = Arc::new(rustls::crypto::ring::default_provider());
            let config = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .expect("ring supports the safe default protocol versions")
                .with_root_certificates(roots)
                .with_no_client_auth();
            tokio_rustls::TlsConnector::from(Arc::new(config))
        })
        .clone()
}

/// A connection to the camera at `target`, by TLS for `rtsps:`.
async fn connect_to(target: &Url) -> Result<Connection, Reason> {
    let port = target.port().unwrap_or(DEFAULT_PORT);
    let (host, name) = match target.host() {
        Some(Host::Domain(domain)) => (domain.to_owned(), domain.to_owned()),
        Some(Host::Ipv4(address)) => (address.to_string(), address.to_string()),
        Some(Host::Ipv6(address)) => (address.to_string(), address.to_string()),
        None => return Err("it has no host".to_owned()),
    };
    let mut addresses = tokio::net::lookup_host((host.as_str(), port))
        .await
        .map_err(|_| "its hostname does not resolve".to_owned())?;
    let address = addresses
        .next()
        .ok_or_else(|| "its hostname does not resolve".to_owned())?;
    let tcp = TcpStream::connect(address)
        .await
        .map_err(|error| reason_of(&error))?;
    let socket: Box<dyn Socket> = if target.scheme() == "rtsps" {
        let server =
            rustls::pki_types::ServerName::try_from(name).map_err(|error| error.to_string())?;
        Box::new(
            tls()
                .connect(server, tcp)
                .await
                .map_err(|error| reason_of(&error))?,
        )
    } else {
        Box::new(tcp)
    };
    Ok(Connection {
        socket,
        received: Vec::new(),
    })
}

/// What the camera is asked for: the URL without its credentials, which go in the `Authorization` header.
fn request_uri(target: &Url) -> String {
    let host = target.host_str().unwrap_or("");
    let port = target
        .port()
        .map(|port| format!(":{port}"))
        .unwrap_or_default();
    let search = target
        .query()
        .map(|query| format!("?{query}"))
        .unwrap_or_default();
    format!(
        "{}://{host}{port}{}{search}",
        target.scheme(),
        target.path()
    )
}

/// A response other than `200 OK`, failing what asked for it with its status as the reason.
fn expect_ok(response: Response) -> Result<Response, Reason> {
    if response.status != 200 {
        return Err(format!("{} {}", response.status, response.text)
            .trim()
            .to_owned());
    }
    Ok(response)
}

/// Ask the camera at `url` (`rtsp://` or `rtsps://`, credentials included) to describe its stream, giving up after
/// `timeout`. It is there when it answers with a description, in how many seconds; anything else says why not.
pub async fn describe_stream(url: &str, timeout: Duration) -> Result<f64, Reason> {
    let target = Url::parse(url).map_err(|error| error.to_string())?;
    let uri = request_uri(&target);
    let started = Instant::now();
    let described = tokio::time::timeout(timeout, async {
        let mut requests = Requests::new(connect_to(&target).await?, target.clone());
        let response = requests
            .send("DESCRIBE", &uri, &[("Accept", "application/sdp")])
            .await?;
        if response.status != 200 {
            return Err(format!("{} {}", response.status, response.text)
                .trim()
                .to_owned());
        }
        Ok(())
    })
    .await;
    // Giving up drops the connection, and whatever read was waiting on it: that is the timeout, not its cause.
    match described {
        Err(_) => Err("timed out".to_owned()),
        Ok(Err(reason)) => Err(reason),
        Ok(Ok(())) => Ok(started.elapsed().as_secs_f64()),
    }
}

// A camera's clock, from its RTCP sender reports (RFC 3550 §6.4.1): each says what its NTP clock read as it sent the
// report. The agent reads the first off one of the camera's streams, played over the probe's own connection
// (interleaved, RFC 2326 §10.12), and compares it with its own clock as it arrived. The sound's stream is chosen where
// there is one, as the cheaper to be sent; the camera encodes nothing it would not for any other reader.

/// Seconds from the NTP epoch (1900) to the Unix epoch (1970).
const NTP_UNIX_OFFSET_SECONDS: f64 = 2_208_988_800.0;

/// The RTCP packet type of a sender report.
const SENDER_REPORT: u8 = 200;

/// The NTP time of the first sender report in an RTCP compound packet, in Unix epoch milliseconds: none when it holds
/// none, or is not RTCP.
pub fn sender_report_time(packet: &[u8]) -> Option<f64> {
    let word = |at: usize| {
        u32::from_be_bytes([packet[at], packet[at + 1], packet[at + 2], packet[at + 3]])
    };
    let mut offset = 0;
    while offset + 4 <= packet.len() {
        if packet[offset] >> 6 != 2 {
            return None;
        }
        let kind = packet[offset + 1];
        let length =
            (usize::from(u16::from_be_bytes([packet[offset + 2], packet[offset + 3]])) + 1) * 4;
        if kind == SENDER_REPORT && offset + 16 <= packet.len() {
            let seconds = f64::from(word(offset + 8));
            let fraction = f64::from(word(offset + 12));
            return Some(
                (seconds - NTP_UNIX_OFFSET_SECONDS) * 1000.0 + fraction / 4_294_967_296.0 * 1000.0,
            );
        }
        offset += length;
    }
    None
}

/// A media section of a stream description: its kind (`audio`, `video`) and its control URL (`a=control`).
struct MediaSection {
    kind: String,
    control: Option<String>,
}

/// A stream description's media sections.
fn media_of(sdp: &str) -> Vec<MediaSection> {
    let mut media: Vec<MediaSection> = Vec::new();
    for line in sdp.split('\n') {
        let line = line.strip_suffix('\r').unwrap_or(line);
        // An `m=` line starts a section; an `a=control:` line after it is that section's control URL.
        if let Some(rest) = line.strip_prefix("m=") {
            let kind: String = rest
                .chars()
                .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
                .collect();
            if !kind.is_empty() {
                media.push(MediaSection {
                    kind,
                    control: None,
                });
            }
        }
        if let Some(control) = line.trim().strip_prefix("a=control:")
            && !control.is_empty()
            && let Some(last) = media.last_mut()
        {
            last.control = Some(control.to_owned());
        }
    }
    media
}

/// A media section's control URL resolved against where the description came from (`Content-Base`, else the URL).
fn control_uri(control: Option<&str>, base: &str) -> String {
    let Some(control) = control.filter(|control| *control != "*") else {
        return base.to_owned();
    };
    let lower = control.to_ascii_lowercase();
    if lower.starts_with("rtsp://") || lower.starts_with("rtsps://") {
        return control.to_owned();
    }
    if base.ends_with('/') {
        format!("{base}{control}")
    } else {
        format!("{base}/{control}")
    }
}

/// Play the camera's sound's stream over the connection, or its picture's without one, interleaved: its sender reports
/// come on channel 1. Fails when the camera refuses any step.
async fn play(requests: &mut Requests, uri: &str) -> Result<(), Reason> {
    let described = expect_ok(
        requests
            .send("DESCRIBE", uri, &[("Accept", "application/sdp")])
            .await?,
    )?;
    let media = media_of(&described.body);
    let chosen = media
        .iter()
        .find(|section| section.kind == "audio")
        .or_else(|| media.iter().find(|section| section.kind == "video"));
    let Some(chosen) = chosen else {
        return Err("it describes no stream".to_owned());
    };
    let base = described
        .headers
        .get("content-base")
        .cloned()
        .unwrap_or_else(|| uri.to_owned());
    let transport = "RTP/AVP/TCP;unicast;interleaved=0-1";
    let setup = expect_ok(
        requests
            .send(
                "SETUP",
                &control_uri(chosen.control.as_deref(), &base),
                &[("Transport", transport)],
            )
            .await?,
    )?;
    let session = setup
        .headers
        .get("session")
        .and_then(|session| session.split(';').next())
        .map(str::to_owned);
    let Some(session) = session else {
        return Err("it gave no session".to_owned());
    };
    expect_ok(
        requests
            .send(
                "PLAY",
                &base,
                &[("Session", &session), ("Range", "npt=0.000-")],
            )
            .await?,
    )?;
    Ok(())
}

/// The first sender report on channel 1, as the camera's clock less the agent's when it arrived, in milliseconds.
async fn first_sender_report(connection: &mut Connection) -> Result<f64, Reason> {
    loop {
        // Only RTCP (channel 1) is looked at, and only a compound packet holding a sender report ends the wait.
        let Message::Interleaved {
            channel: 1,
            payload,
        } = connection.next().await?
        else {
            continue;
        };
        let arrived_at = now_ms() as f64;
        if let Some(sent) = sender_report_time(&payload) {
            return Ok(sent - arrived_at);
        }
    }
}

/// Read one RTCP sender report off a stream of the camera at `url`, giving up after `timeout`, and compare its NTP time
/// with the agent's clock as it arrived: the camera's clock less the agent's, in milliseconds, positive when the
/// camera's is ahead. A camera that sends none in time says nothing of its clock. Dropping the connection, as it does
/// once it has one, ends the session played over it.
pub async fn read_camera_clock(url: &str, timeout: Duration) -> Result<f64, Reason> {
    let target = Url::parse(url).map_err(|error| error.to_string())?;
    let read = tokio::time::timeout(timeout, async {
        let uri = request_uri(&target);
        let mut requests = Requests::new(connect_to(&target).await?, target.clone());
        play(&mut requests, &uri).await?;
        first_sender_report(&mut requests.connection).await
    })
    .await;
    read.unwrap_or_else(|_| Err("timed out".to_owned()))
}
