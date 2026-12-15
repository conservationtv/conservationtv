//! What the studio and the agent share, generated at build time from `packages/schema/json`, which is emitted from the
//! TypeScript that defines it (`pnpm --filter @conservationtv/schema generate`). The data is generated; the few small
//! functions over it are written here, as their TypeScript counterparts are written beside the data there.

#![allow(clippy::all)]

/// Delivery protocols: `@conservationtv/protocols`.
pub mod protocols {
    include!(concat!(env!("OUT_DIR"), "/protocols.rs"));

    /// How a connection by a protocol is made.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Transport {
        /// A relay, a path and a broadcast.
        Moq,
        /// One URL.
        Url,
    }

    /// How MediaMTX names a protocol's URLs, where that differs from the URL itself.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct MediamtxNames {
        /// As a path's `source`, which it pulls.
        pub source: &'static str,
        /// As a path's `forward` destination, which it pushes to.
        pub destination: &'static str,
    }

    /// What is true of a protocol wherever it is used.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct ProtocolFacts {
        pub label: &'static str,
        pub transport: Transport,
        /// Its servers' URL scheme with TLS (or its own encryption), without the colon.
        pub secure_scheme: Option<&'static str>,
        /// Its servers' URL scheme without.
        pub plain_scheme: Option<&'static str>,
        /// The protocol that is this one over TLS.
        pub secured: Option<Protocol>,
        pub mediamtx: Option<MediamtxNames>,
    }

    /// A URL's scheme, lowercased, without its colon.
    fn scheme_of(url: &str) -> Option<String> {
        let (scheme, _) = url.split_once(':')?;
        let mut chars = scheme.chars();
        let first = chars.next()?;
        let valid = first.is_ascii_alphabetic()
            && chars.all(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '.' | '-'));
        valid.then(|| scheme.to_ascii_lowercase())
    }

    impl Protocol {
        /// What the protocol is called.
        pub const fn label(self) -> &'static str {
            self.facts().label
        }

        /// Whether a connection by it is one URL, rather than MoQ's relay, path and broadcast.
        pub const fn is_url(self) -> bool {
            matches!(self.facts().transport, Transport::Url)
        }

        /// The URL schemes its servers have, without colons: none for MoQ.
        pub fn schemes(self) -> Vec<&'static str> {
            let facts = self.facts();
            facts
                .secure_scheme
                .into_iter()
                .chain(facts.plain_scheme)
                .collect()
        }

        /// Whether a connection by it at `url` is encrypted: MoQ always is; a URL when its scheme is the secure one.
        pub fn is_encrypted(self, url: &str) -> bool {
            let facts = self.facts();
            if matches!(facts.transport, Transport::Moq) {
                return true;
            }
            facts
                .secure_scheme
                .is_some_and(|secure| scheme_of(url).as_deref() == Some(secure))
        }

        /// The URL as MediaMTX takes it as a path's `source` (`destination: false`) or a `forward` destination:
        /// WebRTC's `https:` WHEP endpoint as `wheps:`, and so on. Any other URL as it is.
        pub fn mediamtx_url(self, url: &str, destination: bool) -> String {
            let facts = self.facts();
            let (Some(names), Some(scheme)) = (facts.mediamtx, scheme_of(url)) else {
                return url.to_owned();
            };
            let name = if destination {
                names.destination
            } else {
                names.source
            };
            let rest = &url[scheme.len()..];
            if Some(scheme.as_str()) == facts.secure_scheme {
                return format!("{name}s{rest}");
            }
            if Some(scheme.as_str()) == facts.plain_scheme {
                return format!("{name}{rest}");
            }
            url.to_owned()
        }
    }

    /// The protocols as they are, without each that is another's TLS form (RTSPS, RTMPS).
    pub fn without_secured(protocols: &[Protocol]) -> Vec<Protocol> {
        let secured: Vec<Protocol> = Protocol::ALL
            .iter()
            .filter_map(|protocol| protocol.facts().secured)
            .collect();
        protocols
            .iter()
            .copied()
            .filter(|protocol| !secured.contains(protocol))
            .collect()
    }
}

/// Reports: subjects and the metric catalogue, `@conservationtv/reports`.
pub mod reports {
    include!(concat!(env!("OUT_DIR"), "/reports.rs"));

    /// A metric a reporter ships: the name and unit its series are stored under, and what to call it.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct Metric {
        pub name: &'static str,
        pub unit: &'static str,
        pub label: &'static str,
    }

    /// A topology entity as a subject: `<kind>:<id>`, the ID lowercased.
    pub fn subject(kind: SubjectKind, id: &str) -> String {
        format!("{kind}:{}", id.to_ascii_lowercase())
    }

    /// A device, as a subject or a reporter.
    pub fn device_subject(id: &str) -> String {
        subject(SubjectKind::Device, id)
    }

    /// Whether `value` is a subject ID the studio API takes.
    pub fn is_subject_id(value: &str) -> bool {
        if let Some(name) = value.strip_prefix("external:") {
            let mut chars = name.chars();
            return chars.next().is_some_and(|c| !c.is_whitespace()) && name.chars().count() <= 500;
        }
        let Some((kind, id)) = value.split_once(':') else {
            return false;
        };
        SubjectKind::parse(kind).is_some() && is_uuid(id)
    }

    fn is_uuid(id: &str) -> bool {
        let groups: Vec<&str> = id.split('-').collect();
        groups.len() == 5
            && groups.iter().zip([8, 4, 4, 4, 12]).all(|(group, length)| {
                group.len() == length
                    && group
                        .chars()
                        .all(|c| c.is_ascii_digit() || ('a'..='f').contains(&c))
            })
    }
}

/// The windows and thresholds a reporter's opinion of a subject is formed by: `@conservationtv/health`'s
/// `HEALTH_RULES`. How each is used is the evaluators' (the agent's `ctv-health`).
pub mod health {
    pub use super::reports::Metric;

    /// Where a value turns degraded, and where unhealthy. Whether worse is above or below is the check's.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct Band {
        pub degraded: Option<f64>,
        pub unhealthy: Option<f64>,
    }

    /// How a check judges its metric: how much of the window it held (a share, worse below), a ceiling (worse above)
    /// or a floor (worse below).
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum CheckKind {
        Share,
        Ceiling,
        Floor,
    }

    /// Which of a summary's values a check judges.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub enum Statistic {
        Min,
        Max,
        Avg,
        Last,
    }

    /// A check of one metric against a band, over `over` seconds; `whole` judges all of it even while recovering.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct CheckRule {
        pub kind: CheckKind,
        pub metric: Metric,
        pub over: f64,
        pub of: Statistic,
        pub whole: bool,
        pub band: Band,
    }

    /// A capacity's free share, from two metrics' last values, against a floor.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct FreeShareRule {
        pub label: &'static str,
        pub free: Metric,
        pub total: Metric,
        pub band: Band,
    }

    /// A metric and the band an evaluator judges it by, in its own way.
    #[derive(Debug, Clone, Copy, PartialEq)]
    pub struct MetricBand {
        pub metric: Metric,
        pub band: Band,
    }

    include!(concat!(env!("OUT_DIR"), "/health.rs"));
}

/// Chat commands: `@conservationtv/chat`.
pub mod chat {
    include!(concat!(env!("OUT_DIR"), "/chat.rs"));

    /// One standard command, as it is when its organisation hasn't changed it.
    #[derive(Debug, Clone, Copy, PartialEq, Eq)]
    pub struct StandardCommand {
        pub name: &'static str,
        pub aliases: &'static [&'static str],
        pub group: StandardGroup,
        pub target: StandardTarget,
        /// How it is used, after its `!`.
        pub usage: &'static str,
        pub description: &'static str,
        pub audience: ChatAudience,
        pub cooldown_seconds: u32,
    }

    /// Whether someone who is these things in a channel is in the audience: being any one of them, or more, is enough.
    pub fn in_audience(audience: ChatAudience, roles: &[ChatAudience]) -> bool {
        audience == ChatAudience::Everyone || roles.iter().any(|role| *role >= audience)
    }

    /// The standard command a word is, by its name or one of its aliases.
    pub fn standard_command(word: &str) -> Option<&'static StandardCommand> {
        let wanted = word.to_lowercase();
        STANDARD_COMMANDS
            .iter()
            .find(|command| command.name == wanted || command.aliases.contains(&wanted.as_str()))
    }
}

/// Cameras: the grant and alias vocabulary of `@conservationtv/cameras`.
pub mod cameras {
    include!(concat!(env!("OUT_DIR"), "/cameras.rs"));
}

/// The MoQ generation every part of the platform runs: `@conservationtv/moq-generation`.
pub mod moq {
    include!(concat!(env!("OUT_DIR"), "/moq.rs"));
}

/// Values that cross no API contract, from their JSON Schemas: a camera grant's claim, and a `ctv-stream` source's
/// props.
pub mod types {
    #![allow(missing_docs, clippy::all)]
    include!(concat!(env!("OUT_DIR"), "/types.rs"));
}
