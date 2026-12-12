//! Requests to a camera that asks for credentials by challenge (`@conservationtv/cameras/control`, digest.ts): Digest
//! (RFC 7616, which Axis cameras ask for) or Basic. A request is sent bare first, and again once with the
//! `Authorization` its challenge asks for; the challenge is kept, so the requests after it are answered at the first
//! try until the camera gives a new one. The RTSP probes (rtsp.rs) answer challenges with the same pieces.

use std::collections::HashMap;

use base64::Engine as _;
use md5::{Digest as _, Md5};
use parking_lot::Mutex;
use rand::RngCore as _;

use crate::contract::CameraCredentials;

pub(crate) fn md5_hex(value: &str) -> String {
    format!("{:x}", Md5::digest(value.as_bytes()))
}

/// A challenge's parameters: `Digest realm="AXIS", nonce="…"` as `realm` and `nonce`, by lowercase name.
pub(crate) fn challenge_of(header: &str) -> HashMap<String, String> {
    let mut parameters = HashMap::new();
    let chars: Vec<char> = header.chars().collect();
    let word = |c: char| c.is_ascii_alphanumeric() || c == '_';
    let mut index = 0;
    while index < chars.len() {
        if !word(chars[index]) {
            index += 1;
            continue;
        }
        let start = index;
        while index < chars.len() && word(chars[index]) {
            index += 1;
        }
        if chars.get(index) != Some(&'=') {
            continue;
        }
        let name: String = chars[start..index]
            .iter()
            .collect::<String>()
            .to_lowercase();
        index += 1;
        // `"quoted"`, or anything up to a comma or a space.
        if chars.get(index) == Some(&'"')
            && let Some(close) = chars[index + 1..].iter().position(|c| *c == '"')
        {
            let value: String = chars[index + 1..index + 1 + close].iter().collect();
            parameters.insert(name, value);
            index += close + 2;
            continue;
        }
        let from = index;
        while index < chars.len() && chars[index] != ',' && !chars[index].is_whitespace() {
            index += 1;
        }
        if index > from {
            parameters.insert(name, chars[from..index].iter().collect());
        }
    }
    parameters
}

/// Whether a challenge is of `scheme` (`basic`, `digest`), whatever its case.
pub(crate) fn is_scheme(challenge: &str, scheme: &str) -> bool {
    challenge.len() >= scheme.len() && challenge[..scheme.len()].eq_ignore_ascii_case(scheme)
}

/// A Basic `Authorization`.
pub(crate) fn basic(username: &str, password: &str) -> String {
    format!(
        "Basic {}",
        base64::engine::general_purpose::STANDARD.encode(format!("{username}:{password}"))
    )
}

/// What one request is, to a challenge: its method, and its path with its query.
pub(crate) struct Asked<'a> {
    pub method: &'a str,
    pub uri: &'a str,
}

#[derive(Default)]
struct Challenged {
    challenge: Option<String>,
    count: u32,
}

/// Answers a camera's challenges with one set of credentials, remembering the last challenge.
pub(crate) struct ChallengeAnswerer {
    credentials: Option<CameraCredentials>,
    state: Mutex<Challenged>,
}

impl ChallengeAnswerer {
    pub fn new(credentials: Option<CameraCredentials>) -> Self {
        Self {
            credentials,
            state: Mutex::new(Challenged::default()),
        }
    }

    /// The `Authorization` for the request, from the challenge last seen; `None` before one, or without credentials.
    pub fn authorization(&self, asked: &Asked<'_>) -> Option<String> {
        let credentials = self.credentials.as_ref()?;
        let mut state = self.state.lock();
        let challenge = state.challenge.clone()?;
        if is_scheme(&challenge, "basic") {
            return Some(basic(&credentials.username, &credentials.password));
        }
        if !is_scheme(&challenge, "digest") {
            return None;
        }
        let parameters = challenge_of(&challenge);
        let realm = parameters.get("realm").map(String::as_str).unwrap_or("");
        let nonce = parameters.get("nonce").map(String::as_str).unwrap_or("");
        let first = md5_hex(&format!(
            "{}:{realm}:{}",
            credentials.username, credentials.password
        ));
        let second = md5_hex(&format!("{}:{}", asked.method, asked.uri));
        let mut fields = vec![
            format!("username=\"{}\"", credentials.username),
            format!("realm=\"{realm}\""),
            format!("nonce=\"{nonce}\""),
            format!("uri=\"{}\"", asked.uri),
        ];
        // With `qop=auth` the response also covers a count of the requests answered from this nonce, and a nonce of
        // ours.
        let qop = parameters.get("qop").map(String::as_str).unwrap_or("");
        if qop.split(',').any(|option| option.trim() == "auth") {
            state.count += 1;
            let nc = format!("{:08x}", state.count);
            let mut bytes = [0u8; 8];
            rand::rng().fill_bytes(&mut bytes);
            let cnonce: String = bytes.iter().map(|byte| format!("{byte:02x}")).collect();
            fields.push("qop=auth".to_owned());
            fields.push(format!("nc={nc}"));
            fields.push(format!("cnonce=\"{cnonce}\""));
            fields.push(format!(
                "response=\"{}\"",
                md5_hex(&format!("{first}:{nonce}:{nc}:{cnonce}:auth:{second}"))
            ));
        } else {
            fields.push(format!(
                "response=\"{}\"",
                md5_hex(&format!("{first}:{nonce}:{second}"))
            ));
        }
        if let Some(opaque) = parameters.get("opaque") {
            fields.push(format!("opaque=\"{opaque}\""));
        }
        Some(format!("Digest {}", fields.join(", ")))
    }

    /// Keep the challenge a `401` carried; false when it carried none, or there are no credentials to answer with.
    pub fn challenged(&self, challenge: Option<&str>) -> bool {
        let Some(challenge) = challenge else {
            return false;
        };
        if self.credentials.is_none() {
            return false;
        }
        let mut state = self.state.lock();
        state.challenge = Some(challenge.to_owned());
        state.count = 0;
        true
    }
}

/// A GET to the camera, answering its challenge once when it gives one.
pub(crate) async fn fetch_with_credentials(
    client: &reqwest::Client,
    answerer: &ChallengeAnswerer,
    url: &url::Url,
) -> reqwest::Result<reqwest::Response> {
    let uri = match url.query() {
        Some(query) => format!("{}?{query}", url.path()),
        None => url.path().to_owned(),
    };
    let asked = Asked {
        method: "GET",
        uri: &uri,
    };
    let send = || {
        let mut request = client.get(url.clone());
        if let Some(authorization) = answerer.authorization(&asked) {
            request = request.header(reqwest::header::AUTHORIZATION, authorization);
        }
        request.send()
    };
    let response = send().await?;
    let challenge = response
        .headers()
        .get(reqwest::header::WWW_AUTHENTICATE)
        .and_then(|value| value.to_str().ok());
    if response.status() != reqwest::StatusCode::UNAUTHORIZED || !answerer.challenged(challenge) {
        return Ok(response);
    }
    // The body of the refusal is of no use: dropping the response lets its connection go.
    drop(response);
    send().await
}
