//! What the agent finds on its network, for the studio to offer when a camera is added (`neighbours.list`). For now,
//! Axis cameras, found three ways at once, since a camera may answer any of them and not the others:
//!
//! - Bonjour (mdns.rs): the `_axis-video._tcp` service every Axis camera advertises, with its MAC address;
//! - UPnP (ssdp.rs): an SSDP search, then each answering device's description, kept when its manufacturer is Axis;
//! - WS-Discovery (ws_discovery.rs): an ONVIF probe for video transmitters, kept when its scopes name Axis.
//!
//! What each says of a camera is merged by where its web server is (its address and port: one machine may serve several
//! cameras, as a simulator does), and then by its serial number, since a machine on more than one network answers on
//! each, and the address kept is the one on a private network. Nothing runs between requests: a request
//! sweeps the network for a few seconds unless one just did, and the answer is everything heard in the last few
//! minutes, each with when it was last heard, so a camera that missed one sweep isn't dropped from the list.

mod mdns;
mod multicast;
mod ssdp;
mod ws_discovery;
mod xml;

use std::collections::{BTreeSet, HashMap};
use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use chrono::{DateTime, Utc};
use url::Url;

/// How long a sweep listens for answers.
const SWEEP: Duration = Duration::from_millis(2_500);
/// A sweep this recent answers a request without another: the studio asks every agent at once, and may ask again.
const FRESH: Duration = Duration::from_secs(10);
/// How long something heard is remembered without being heard again.
const REMEMBERED: Duration = Duration::from_secs(5 * 60);

/// What a device found is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Axis,
}

/// How a device was found.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
pub enum Via {
    Mdns,
    Ssdp,
    WsDiscovery,
}

/// A device on the network, as everything that found it describes it.
#[derive(Debug, Clone, PartialEq)]
pub struct Found {
    pub kind: Kind,
    /// The address it answered from.
    pub address: Ipv4Addr,
    /// Its web server, as it advertised it: `http://192.168.1.10`.
    pub web_url: Url,
    /// Its own host name on the link, without the trailing dot: `axis-accc8e123456.local`.
    pub hostname: Option<String>,
    /// What it calls itself.
    pub name: Option<String>,
    pub model: Option<String>,
    /// An Axis camera's serial number, which is its MAC address: `ACCC8E123456`.
    pub serial_number: Option<String>,
    /// Its RTSP server's port, when it said (ONVIF's `GetNetworkProtocols`).
    pub rtsp_port: Option<u16>,
    pub via: BTreeSet<Via>,
    pub seen_at: DateTime<Utc>,
}

impl Found {
    /// What it is told apart by: its serial number, or else its web server.
    fn identity(&self) -> String {
        match &self.serial_number {
            Some(serial) => serial.clone(),
            None => self.web_url.to_string(),
        }
    }
}

/// What one way of finding things heard of one device.
#[derive(Debug, Clone, Default)]
struct Sighting {
    address: Option<Ipv4Addr>,
    web_url: Option<Url>,
    hostname: Option<String>,
    name: Option<String>,
    model: Option<String>,
    serial_number: Option<String>,
    rtsp_port: Option<u16>,
}

/// How much an address is preferred for a device that answered on several: one on a private network over a
/// link-local one, and either over anything else (a VPN's, a public one).
fn address_rank(address: Ipv4Addr) -> u8 {
    if address.is_private() {
        0
    } else if address.is_link_local() {
        1
    } else {
        2
    }
}

/// `other`'s word, wherever `kept` has none; `other`'s address too, if it is preferred.
fn absorb(kept: &mut Found, other: Found) {
    if address_rank(other.address) < address_rank(kept.address) {
        kept.address = other.address;
        kept.web_url = other.web_url;
    }
    kept.via.extend(other.via);
    kept.hostname = kept.hostname.take().or(other.hostname);
    kept.name = kept.name.take().or(other.name);
    kept.model = kept.model.take().or(other.model);
    kept.serial_number = kept.serial_number.take().or(other.serial_number);
    kept.rtsp_port = kept.rtsp_port.take().or(other.rtsp_port);
}

/// The sightings of one sweep, merged by web server, then by serial number: what an earlier way said is kept over a
/// later one's, so they are passed richest first.
fn merge(sightings: Vec<(Via, Sighting)>, seen_at: DateTime<Utc>) -> Vec<Found> {
    let mut by_server: Vec<Found> = Vec::new();
    for (via, sighting) in sightings {
        let Some(address) = sighting.address else {
            continue;
        };
        let found = Found {
            kind: Kind::Axis,
            address,
            web_url: sighting
                .web_url
                .unwrap_or_else(|| web_url_of(address, None)),
            hostname: sighting.hostname,
            name: sighting.name,
            model: sighting.model,
            serial_number: sighting
                .serial_number
                .map(|serial| serial_number_of(&serial)),
            rtsp_port: sighting.rtsp_port,
            via: BTreeSet::from([via]),
            seen_at,
        };
        match by_server
            .iter_mut()
            .find(|kept| kept.web_url == found.web_url)
        {
            Some(kept) => absorb(kept, found),
            None => by_server.push(found),
        }
    }
    let mut merged: Vec<Found> = Vec::new();
    for found in by_server {
        let same = merged
            .iter_mut()
            .find(|kept| kept.serial_number.is_some() && kept.serial_number == found.serial_number);
        match same {
            Some(kept) => absorb(kept, found),
            None => merged.push(found),
        }
    }
    merged
}

/// A serial number as Axis writes it: a MAC address's digits, uppercase, without separators.
fn serial_number_of(serial: &str) -> String {
    serial
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .map(|c| c.to_ascii_uppercase())
        .collect()
}

/// The web server at `address`, on `port` when it isn't 80.
fn web_url_of(address: Ipv4Addr, port: Option<u16>) -> Url {
    let text = match port {
        Some(port) if port != 80 => format!("http://{address}:{port}"),
        _ => format!("http://{address}"),
    };
    Url::parse(&text).expect("an address and a port are a URL")
}

/// The origin of `url` (scheme, host and port), if its host is `address`.
fn origin_at(url: &Url, address: Ipv4Addr) -> Option<Url> {
    if url.host_str()? != address.to_string() {
        return None;
    }
    Url::parse(&url.origin().ascii_serialization()).ok()
}

/// One sweep: every way at once, for [`SWEEP`].
async fn sweep() -> Vec<Found> {
    let started = Utc::now();
    let (ssdp, mdns, ws) = tokio::join!(
        ssdp::search(SWEEP),
        mdns::browse(SWEEP),
        ws_discovery::probe(SWEEP)
    );
    let sightings = ssdp
        .into_iter()
        .map(|sighting| (Via::Ssdp, sighting))
        .chain(mdns.into_iter().map(|sighting| (Via::Mdns, sighting)))
        .chain(ws.into_iter().map(|sighting| (Via::WsDiscovery, sighting)))
        .collect();
    let found = merge(sightings, started);
    tracing::debug!(found = found.len(), "Swept the network");
    found
}

#[derive(Default)]
struct Memory {
    known: HashMap<String, Found>,
    swept_at: Option<Instant>,
}

/// What the agent has found on its network. Cheap to share; requests made while a sweep runs wait for it.
#[derive(Default)]
pub struct Discovery {
    memory: tokio::sync::Mutex<Memory>,
}

impl Discovery {
    pub fn new() -> Self {
        Self::default()
    }

    /// Everything heard in the last few minutes, by address and port: sweeping first unless a sweep just ran.
    pub async fn neighbours(&self) -> Vec<Found> {
        let mut memory = self.memory.lock().await;
        if memory.swept_at.is_none_or(|at| at.elapsed() > FRESH) {
            let found = sweep().await;
            memory.swept_at = Some(Instant::now());
            for device in found {
                memory.known.insert(device.identity(), device);
            }
        }
        let forgotten = Utc::now() - REMEMBERED;
        memory.known.retain(|_, device| device.seen_at > forgotten);
        let mut known: Vec<Found> = memory.known.values().cloned().collect();
        known.sort_by_key(|device| (device.address, device.web_url.port()));
        known
    }
}
