//! Keeping credentialed URLs out of logs: the TypeScript agent's gateway/streams/redact.ts. A URL the agent pushes to,
//! or pulls from, carries what admits it (a token as `?jwt=`, a stream key, SRT's stream ID and passphrase, a
//! password). MediaMTX and moq have to be given them whole, and may name one as they connect, so each line they write
//! is filtered on its way to their log: every secret part of every URL they were given, and anything after such a
//! URL's authority, is replaced.
//!
//! TODO: shared with the gateway; move to a shared crate once both exist.

use std::sync::Arc;

use parking_lot::RwLock;

/// What a secret is written as.
const REDACTED: &str = "[redacted]";

/// Parts of a URL too short to be secrets are left alone: a port, `live`, an empty query value.
const SHORTEST_SECRET: usize = 6;

/// A URL's scheme and authority, as it is written: `rtmps://live.example.com:443`.
fn authority_of(url: &str) -> Option<&str> {
    let scheme_end = url.find("://")?;
    let scheme = &url[..scheme_end];
    let valid = scheme
        .chars()
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic())
        && scheme
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'));
    if !valid {
        return None;
    }
    let rest = &url[scheme_end + 3..];
    let end = rest
        .find(|c: char| matches!(c, '/' | '?' | '#') || c.is_whitespace())
        .unwrap_or(rest.len());
    if end == 0 {
        return None;
    }
    Some(&url[..scheme_end + 3 + end])
}

/// Every part of the URL that may admit it: its query's values, its fragment, its password and user, its path's
/// segments.
fn secrets_of(url: &str) -> Vec<String> {
    let Ok(parsed) = url::Url::parse(url) else {
        return vec![url.to_owned()];
    };
    let decode = |text: &str| percent_decode(text);
    let mut parts: Vec<String> = parsed
        .query_pairs()
        .map(|(_, value)| value.into_owned())
        .collect();
    parts.push(parsed.fragment().unwrap_or_default().to_owned());
    parts.push(decode(parsed.password().unwrap_or_default()));
    parts.push(decode(parsed.username()));
    parts.extend(parsed.path().split('/').map(decode));
    parts
        .into_iter()
        .filter(|part| part.chars().count() >= SHORTEST_SECRET)
        .collect()
}

fn percent_decode(text: &str) -> String {
    url::form_urlencoded::parse(format!("x={}", text.replace('+', "%2B")).as_bytes())
        .next()
        .map(|(_, value)| value.into_owned())
        .unwrap_or_else(|| text.to_owned())
}

#[derive(Default)]
struct Hidden {
    secrets: Vec<String>,
    authorities: Vec<String>,
}

/// The secrets of the URLs a process was given, as they are now, and each line it writes with them hidden: set again
/// whenever what it is given changes, without starting it again. Clones share what they hide.
#[derive(Clone, Default)]
pub struct Redactor {
    hidden: Arc<RwLock<Hidden>>,
}

impl Redactor {
    pub fn new() -> Self {
        Self::default()
    }

    /// The URLs, and any other secrets (a bearer token), the process is given now.
    pub fn set(&self, urls: &[String], secrets: &[String]) {
        let mut all: Vec<String> = urls.iter().flat_map(|url| secrets_of(url)).collect();
        all.extend(
            secrets
                .iter()
                .filter(|secret| secret.chars().count() >= SHORTEST_SECRET)
                .cloned(),
        );
        all.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
        all.dedup();
        let mut authorities: Vec<String> = urls
            .iter()
            .filter_map(|url| authority_of(url))
            .map(str::to_owned)
            .collect();
        authorities.sort();
        authorities.dedup();
        *self.hidden.write() = Hidden {
            secrets: all,
            authorities,
        };
    }

    /// The line, with every URL given cut at its authority, and every secret replaced.
    pub fn redact(&self, line: &str) -> String {
        let hidden = self.hidden.read();
        let mut redacted = line.to_owned();
        for authority in &hidden.authorities {
            redacted = cut_after(&redacted, authority);
        }
        for secret in &hidden.secrets {
            redacted = redacted.replace(secret.as_str(), REDACTED);
        }
        redacted
    }

    /// The redaction as converge's process takes it.
    pub fn as_redact(&self) -> ctv_agent_core::process::Redact {
        let redactor = self.clone();
        Arc::new(move |line: &str| redactor.redact(line))
    }
}

/// `line` with whatever follows each `authority` (up to whitespace or a quote) replaced.
fn cut_after(line: &str, authority: &str) -> String {
    let mut out = String::with_capacity(line.len());
    let mut rest = line;
    while let Some(found) = rest.find(authority) {
        out.push_str(&rest[..found]);
        let after = &rest[found + authority.len()..];
        let end = after
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(after.len());
        out.push_str(authority);
        out.push('/');
        out.push_str(REDACTED);
        rest = &after[end..];
    }
    out.push_str(rest);
    out
}
