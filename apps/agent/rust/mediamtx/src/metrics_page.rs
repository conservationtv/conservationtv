//! Reading a MediaMTX's metrics page, whichever MediaMTX it is: the gateway's, for the `metrics` key, and the program
//! MediaMTX's, for the program's reports. A read is each path's counters, each of the agent's MoQ publishers'
//! connections, each forward destination, and the paths something publishes to over RTMP; the rates between two reads
//! are worked out here too.
//!
//! The page (`metricsAddress`, `/metrics`) is Prometheus text, one sample per line, in sections under comment headers
//! such as `# Paths` and `# Paths (deprecated)`. No TYPE or HELP lines: the deprecated sections are how it says which
//! samples are kept only for compatibility.

use std::collections::{BTreeMap, BTreeSet};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const SCRAPE_TIMEOUT: Duration = Duration::from_secs(5);

/// One sample on a metrics page.
#[derive(Debug, Clone, PartialEq)]
pub struct PrometheusSample {
    pub name: String,
    pub labels: BTreeMap<String, String>,
    pub value: f64,
    /// The comment the sample is under, such as `Paths`, or none before the first one.
    pub section: Option<String>,
    /// Whether the section is one MediaMTX marks `(deprecated)`.
    pub deprecated: bool,
}

/// Whether `c` may start a metric name, and whether it may be in one.
fn name_start(c: char) -> bool {
    c.is_ascii_alphabetic() || c == '_' || c == ':'
}
fn name_char(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == ':'
}

/// A label set's text, `a="1",b="x\"y"`, as its labels: escapes undone (`\n` a newline, any other the character).
fn labels_of(text: &str) -> BTreeMap<String, String> {
    let mut labels = BTreeMap::new();
    let mut chars = text.chars().peekable();
    loop {
        // Skip to a label's name, then read it, `="`, and its value up to the closing quote.
        while chars
            .peek()
            .is_some_and(|c| !(c.is_ascii_alphabetic() || *c == '_'))
        {
            chars.next();
        }
        let mut name = String::new();
        while let Some(&c) = chars.peek() {
            if c.is_ascii_alphanumeric() || c == '_' {
                name.push(c);
                chars.next();
            } else {
                break;
            }
        }
        if name.is_empty() {
            return labels;
        }
        if chars.next() != Some('=') || chars.next() != Some('"') {
            continue;
        }
        let mut value = String::new();
        let mut closed = false;
        while let Some(c) = chars.next() {
            match c {
                '\\' => match chars.next() {
                    Some('n') => value.push('\n'),
                    Some(escaped) => value.push(escaped),
                    None => break,
                },
                '"' => {
                    closed = true;
                    break;
                }
                other => value.push(other),
            }
        }
        if closed {
            labels.insert(name, value);
        }
    }
}

/// One line as a sample's name, label text and value text, if it is one.
fn sample_line(line: &str) -> Option<(&str, Option<&str>, &str)> {
    let mut chars = line.char_indices();
    let (_, first) = chars.next()?;
    if !name_start(first) {
        return None;
    }
    let name_end = line
        .char_indices()
        .find(|(_, c)| !name_char(*c))
        .map_or(line.len(), |(index, _)| index);
    let name = &line[..name_end];
    let mut rest = &line[name_end..];
    let mut labels = None;
    if let Some(after) = rest.strip_prefix('{') {
        // The label set ends at the last `}` on the line: a value may hold one.
        let close = after.rfind('}')?;
        labels = Some(&after[..close]);
        rest = &after[close + 1..];
    }
    if !rest.starts_with(char::is_whitespace) {
        return None;
    }
    let value = rest.split_whitespace().next()?;
    Some((name, labels, value))
}

/// A sample's value as Prometheus writes it: a float, or `+Inf`, `-Inf`, `NaN`.
fn value_of(text: &str) -> Option<f64> {
    match text {
        "+Inf" | "Inf" => Some(f64::INFINITY),
        "-Inf" => Some(f64::NEG_INFINITY),
        "NaN" => Some(f64::NAN),
        other => other.parse().ok(),
    }
}

/// The samples on a metrics page. Lines that aren't samples, and samples whose value isn't a finite number, are
/// skipped.
pub fn parse_metrics(text: &str) -> Vec<PrometheusSample> {
    let mut samples = Vec::new();
    let mut section: Option<String> = None;
    for line in text.split('\n') {
        // A comment opens a section when it names one, as `# Paths` does and `# The remoteAddr label is deprecated.`
        // doesn't. Anything else is a sample, or skipped.
        if let Some(comment) = line.strip_prefix('#') {
            let comment = comment.trim();
            if !comment.is_empty() && !comment.starts_with("The ") {
                section = Some(comment.to_owned());
            }
            continue;
        }
        let Some((name, labels, value)) = sample_line(line) else {
            continue;
        };
        let Some(value) = value_of(value).filter(|value| value.is_finite()) else {
            continue;
        };
        samples.push(PrometheusSample {
            name: name.to_owned(),
            labels: labels.map(labels_of).unwrap_or_default(),
            value,
            deprecated: section
                .as_deref()
                .is_some_and(|section| section.contains("(deprecated)")),
            section: section.clone(),
        });
    }
    samples
}

/// What one read of the metrics page says of a path. Byte and error counts are MediaMTX's running totals.
#[derive(Debug, Clone, Copy, Default, PartialEq)]
pub struct PathReading {
    pub ready: f64,
    pub readers: f64,
    pub inbound_bytes: f64,
    pub outbound_bytes: f64,
    pub frames_in_error: f64,
}

/// One of the agent's MoQ publishers reading: the path it publishes, and the bytes sent it so far on this connection.
#[derive(Debug, Clone, PartialEq)]
pub struct PublisherReading {
    pub path: String,
    pub outbound_bytes: f64,
}

/// One of a path's forward destinations (its config's `forward`): the path, its place in that list (from 1),
/// MediaMTX's state for it (`idle`, `forwarding` or `error`), and the bytes sent it so far.
#[derive(Debug, Clone, PartialEq)]
pub struct ForwardReading {
    pub path: String,
    pub pos: u32,
    pub state: String,
    pub outbound_bytes: f64,
}

/// A read of the metrics page, at a time (milliseconds since the epoch): each path's reading, each publisher
/// connection's and each forward destination's, by its ID, and the paths something publishes to over RTMP.
#[derive(Debug, Clone, Default, PartialEq)]
pub struct Read {
    pub at: f64,
    pub paths: BTreeMap<String, PathReading>,
    pub publishers: BTreeMap<String, PublisherReading>,
    pub forwards: BTreeMap<String, ForwardReading>,
    pub rtmp_published: BTreeSet<String>,
}

/// The field of a path's reading a per-path sample adds to, by the sample's name.
fn path_field<'a>(reading: &'a mut PathReading, name: &str) -> Option<&'a mut f64> {
    match name {
        "paths" => Some(&mut reading.ready),
        "paths_readers" => Some(&mut reading.readers),
        "paths_inbound_bytes" => Some(&mut reading.inbound_bytes),
        "paths_outbound_bytes" => Some(&mut reading.outbound_bytes),
        "paths_inbound_frames_in_error" => Some(&mut reading.frames_in_error),
        _ => None,
    }
}

const PATH_SAMPLES: [&str; 5] = [
    "paths",
    "paths_readers",
    "paths_inbound_bytes",
    "paths_outbound_bytes",
    "paths_inbound_frames_in_error",
];

/// Each path's reading, adding up the samples MediaMTX gives it per label, such as one per reader type.
pub fn readings_of(samples: &[PrometheusSample]) -> BTreeMap<String, PathReading> {
    let mut paths: BTreeMap<String, PathReading> = BTreeMap::new();
    for sample in samples {
        // A per-path sample adds to its path's reading, under the field its name gives. MediaMTX gives `paths` under
        // the path's state, so only a ready path's counts as ready, but every path gets a reading.
        let Some(path) = sample.labels.get("name") else {
            continue;
        };
        if sample.deprecated || !PATH_SAMPLES.contains(&sample.name.as_str()) {
            continue;
        }
        let reading = paths.entry(path.clone()).or_default();
        if sample.name == "paths" && sample.labels.get("state").map(String::as_str) != Some("ready")
        {
            continue;
        }
        if let Some(field) = path_field(reading, &sample.name) {
            *field += sample.value;
        }
    }
    paths
}

/// Which paths only the agent's MoQ publishers read, each by the path the reading is counted to: given a path a reader
/// reads, the path its publisher publishes, or none for a path anyone else may read. Told by the path's name, which
/// the MediaMTX's config gives each publisher a path of its own under, since nothing else in a read says who a reader
/// is.
pub type PublisherPaths<'a> = &'a (dyn Fn(&str) -> Option<String> + Send + Sync);

/// The readings of a path's readers, whichever protocol they read it by: one per connection or session.
const READER_OUTBOUND: [&str; 2] = ["rtmp_conns_outbound_bytes", "rtsp_sessions_outbound_bytes"];

/// Each of the agent's MoQ publishers' connections (`publisher_paths`), by connection or session ID.
fn publishers_of(
    samples: &[PrometheusSample],
    publisher_paths: PublisherPaths,
) -> BTreeMap<String, PublisherReading> {
    let mut publishers = BTreeMap::new();
    for sample in samples {
        // A reader of a path only a publisher reads counts as publisher egress of the path it publishes; every other
        // reader is one on the network, counted with the path's total.
        if sample.deprecated || !READER_OUTBOUND.contains(&sample.name.as_str()) {
            continue;
        }
        if sample.labels.get("state").map(String::as_str) != Some("read") {
            continue;
        }
        let (Some(id), Some(path)) = (sample.labels.get("id"), sample.labels.get("path")) else {
            continue;
        };
        let Some(published) = publisher_paths(path) else {
            continue;
        };
        publishers.insert(
            id.clone(),
            PublisherReading {
                path: published,
                outbound_bytes: sample.value,
            },
        );
    }
    publishers
}

/// Each forward destination, by its ID, which MediaMTX gives it anew whenever it starts forwarding afresh.
fn forwards_of(samples: &[PrometheusSample]) -> BTreeMap<String, ForwardReading> {
    let mut forwards = BTreeMap::new();
    for sample in samples {
        // Each destination's byte count, labelled with its path, its place in the path's list, and its state;
        // anything else, or one missing a label, is skipped.
        if sample.deprecated || sample.name != "forward_dests_outbound_bytes" {
            continue;
        }
        let labels = &sample.labels;
        let (Some(id), Some(path), Some(pos)) =
            (labels.get("id"), labels.get("path"), labels.get("pos"))
        else {
            continue;
        };
        forwards.insert(
            id.clone(),
            ForwardReading {
                path: path.clone(),
                pos: pos.parse().unwrap_or(0),
                state: labels.get("state").cloned().unwrap_or_default(),
                outbound_bytes: sample.value,
            },
        );
    }
    forwards
}

/// The paths an RTMP connection publishes to: OBS's stream to the program, say.
fn rtmp_published_of(samples: &[PrometheusSample]) -> BTreeSet<String> {
    samples
        .iter()
        .filter(|sample| !sample.deprecated && sample.name == "rtmp_conns")
        .filter(|sample| sample.labels.get("state").map(String::as_str) == Some("publish"))
        .filter_map(|sample| sample.labels.get("path").cloned())
        .collect()
}

/// A read of the metrics page, and how many samples it had.
#[derive(Debug, Clone, PartialEq)]
pub struct MetricsPage {
    pub read: Read,
    pub samples: usize,
}

/// A read of the page `text` as of `at` (milliseconds since the epoch), its publishers known by `publisher_paths`.
pub fn read_of(text: &str, at: f64, publisher_paths: PublisherPaths) -> MetricsPage {
    let samples = parse_metrics(text);
    let read = Read {
        at,
        paths: readings_of(&samples),
        publishers: publishers_of(&samples, publisher_paths),
        forwards: forwards_of(&samples),
        rtmp_published: rtmp_published_of(&samples),
    };
    MetricsPage {
        read,
        samples: samples.len(),
    }
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs_f64() * 1000.0)
        .unwrap_or_default()
}

/// Reads MediaMTX's metrics page at `url`, as of now, its publishers known by `publisher_paths`. Fails if it doesn't
/// answer within a few seconds, or answers with an error.
pub async fn read_metrics_page(
    http: &reqwest::Client,
    url: &str,
    publisher_paths: PublisherPaths<'_>,
) -> anyhow::Result<MetricsPage> {
    let response = http.get(url).timeout(SCRAPE_TIMEOUT).send().await?;
    let status = response.status();
    if !status.is_success() {
        anyhow::bail!("MediaMTX's metrics page answered {}", status.as_u16());
    }
    let text = response.text().await?;
    Ok(read_of(&text, now_ms(), publisher_paths))
}

/// How many bits a second each forward destination was sent between two reads, by its ID. One the previous read did
/// not have counts from zero, as one started since; one whose count went back was reset, and gives no rate.
pub fn forward_rates(read: &Read, previous: &Read, seconds: f64) -> BTreeMap<String, f64> {
    let mut rates = BTreeMap::new();
    for (id, reading) in &read.forwards {
        let before = previous
            .forwards
            .get(id)
            .map_or(0.0, |before| before.outbound_bytes);
        let moved = reading.outbound_bytes - before;
        if moved >= 0.0 {
            rates.insert(id.clone(), moved * 8.0 / seconds);
        }
    }
    rates
}

/// How many bits a second each path sent its publishers between two reads. A connection counts from zero when the
/// previous read did not have it, as one opened since; one whose count went back was reset, and gives no rate.
pub fn publisher_rates(read: &Read, previous: &Read, seconds: f64) -> BTreeMap<String, f64> {
    let mut rates: BTreeMap<String, f64> = BTreeMap::new();
    for (id, reading) in &read.publishers {
        // Each connection adds what it moved to its path's rate: from zero if it is new, nothing if its count went back.
        let before = previous
            .publishers
            .get(id)
            .map_or(0.0, |before| before.outbound_bytes);
        let moved = reading.outbound_bytes - before;
        if moved < 0.0 {
            continue;
        }
        *rates.entry(reading.path.clone()).or_default() += moved * 8.0 / seconds;
    }
    rates
}
