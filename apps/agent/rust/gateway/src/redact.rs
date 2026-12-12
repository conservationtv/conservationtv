//! Keeping credentialed URLs out of logs. A URL the agent pushes to, or pulls from, carries what admits it: a token as
//! `?jwt=`, a stream key in its path, query or after `#`, SRT's stream ID and passphrase, a password. MediaMTX has to be
//! given them whole, and may name a destination as it connects to it, so each line it writes is filtered on its way to
//! its log (converge's `redact`): every secret part of every URL it was given, and anything after such a URL's
//! authority, is replaced.

use std::collections::BTreeSet;
use std::sync::Arc;

use parking_lot::RwLock;
use percent_encoding::percent_decode_str;

/// What a secret is written as.
const REDACTED: &str = "[redacted]";

/// Parts of a URL too short to be secrets are left alone: a port, `live`, an empty query value.
const SHORTEST_SECRET: usize = 6;

/// The URLs among relay dials (`(connect, token)`) that are themselves credentials: those with no token beside them.
pub fn credentialed_urls<'a>(
    dials: impl IntoIterator<Item = (&'a str, Option<&'a str>)>,
) -> Vec<String> {
    dials
        .into_iter()
        .filter(|(_, token)| token.is_none())
        .map(|(connect, _)| connect.to_owned())
        .collect()
}

/// A relay URL as it may be read back: its last path segment, the token of a relay that reads it from the path, hidden
/// where no token is beside it; still a URL.
pub fn spoken_connect(connect: &str, token: Option<&str>) -> String {
    if token.is_some() {
        return connect.to_owned();
    }
    let Ok(mut url) = url::Url::parse(connect) else {
        return connect.to_owned();
    };
    let path = url.path().to_owned();
    let trimmed = path.trim_end_matches('/');
    if let Some(slash) = trimmed.rfind('/')
        && slash + 1 < trimmed.len()
    {
        url.set_path(&format!("{}redacted", &trimmed[..=slash]));
    }
    url.set_query(None);
    url.set_fragment(None);
    url.to_string()
}

/// A URL's scheme and authority, as it is written: `rtmps://live.example.com:443`.
fn authority_of(url: &str) -> Option<&str> {
    let (scheme, rest) = url.split_once("://")?;
    let mut chars = scheme.chars();
    let first = chars.next()?;
    if !first.is_ascii_alphabetic()
        || !chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'))
    {
        return None;
    }
    let end = rest
        .find(|c: char| matches!(c, '/' | '?' | '#') || c.is_whitespace())
        .unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    Some(&url[..scheme.len() + 3 + end])
}

fn decoded(text: &str) -> String {
    percent_decode_str(text).decode_utf8_lossy().into_owned()
}

/// Every part of the URL that may admit it: its query's values, its fragment, its password and user, its path's
/// segments.
fn secrets_of(url: &str) -> Vec<String> {
    let Ok(parsed) = url::Url::parse(url) else {
        return vec![url.to_owned()];
    };
    let mut parts: Vec<String> = parsed
        .query_pairs()
        .map(|(_, value)| value.into_owned())
        .collect();
    parts.push(parsed.fragment().unwrap_or_default().to_owned());
    parts.push(decoded(parsed.password().unwrap_or_default()));
    parts.push(decoded(parsed.username()));
    parts.extend(parsed.path().split('/').map(decoded));
    parts
        .into_iter()
        .filter(|part| part.chars().count() >= SHORTEST_SECRET)
        .collect()
}

#[derive(Default)]
struct Secrets {
    /// Longest first, so a secret that contains another is hidden whole.
    secrets: Vec<String>,
    authorities: Vec<String>,
}

/// The secrets of the URLs a process was given, as they are now, and each line it writes with them hidden: set again
/// whenever what it is given changes, without starting it again. Clones share them.
#[derive(Clone, Default)]
pub struct Redactor {
    inner: Arc<RwLock<Secrets>>,
}

impl Redactor {
    pub fn new() -> Self {
        Self::default()
    }

    /// The URLs, and any other secrets (a bearer token), the process is given now.
    pub fn set(&self, urls: &[String], secrets: &[String]) {
        let mut all: BTreeSet<String> = urls.iter().flat_map(|url| secrets_of(url)).collect();
        all.extend(
            secrets
                .iter()
                .filter(|secret| secret.chars().count() >= SHORTEST_SECRET)
                .cloned(),
        );
        let mut secrets: Vec<String> = all.into_iter().collect();
        secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
        let authorities: BTreeSet<String> = urls
            .iter()
            .filter_map(|url| authority_of(url))
            .map(str::to_owned)
            .collect();
        *self.inner.write() = Secrets {
            secrets,
            authorities: authorities.into_iter().collect(),
        };
    }

    /// The line, with every URL given cut at its authority, and every secret replaced.
    pub fn redact(&self, line: &str) -> String {
        let secrets = self.inner.read();
        let mut redacted = line.to_owned();
        for authority in &secrets.authorities {
            redacted = cut_at(&redacted, authority);
        }
        for secret in &secrets.secrets {
            redacted = redacted.replace(secret.as_str(), REDACTED);
        }
        redacted
    }

    /// As converge's process takes it.
    pub fn as_redact(&self) -> ctv_agent_core::process::Redact {
        let redactor = self.clone();
        Arc::new(move |line| redactor.redact(line))
    }
}

/// `line` with each occurrence of `authority` and what follows it up to whitespace or a quote replaced by the
/// authority it begins with and `/[redacted]`.
fn cut_at(line: &str, authority: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(start) = rest.find(authority) {
        out.push_str(&rest[..start]);
        let tail = &rest[start..];
        let end = tail
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(tail.len());
        let matched = &tail[..end];
        out.push_str(authority_of(matched).unwrap_or(authority));
        out.push('/');
        out.push_str(REDACTED);
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}
