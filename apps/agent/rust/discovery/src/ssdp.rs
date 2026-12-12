//! UPnP: an SSDP search, for Axis's own service type and for every root device (not every Axis camera answers the
//! first), and then each answering device's description, at the `LOCATION` it gave. A device is kept when its
//! description names Axis as its manufacturer; its serial number is its MAC address.

use std::collections::HashSet;
use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;

use futures_util::future::join_all;
use url::Url;

use crate::xml::text_of;
use crate::{Sighting, multicast, origin_at};

const GROUP: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 1900);
const SEARCH_TARGETS: [&str; 2] = ["urn:axis-com:service:BasicService:1", "upnp:rootdevice"];
/// How long a device's description gets to arrive, after the search.
const DESCRIPTION_TIMEOUT: Duration = Duration::from_millis(1_500);

fn search_message(target: &str) -> Vec<u8> {
    format!(
        "M-SEARCH * HTTP/1.1\r\nHOST: {GROUP}\r\nMAN: \"ssdp:discover\"\r\nMX: 1\r\nST: {target}\r\n\r\n"
    )
    .into_bytes()
}

/// The `LOCATION` header of an SSDP answer.
fn location_of(answer: &[u8]) -> Option<Url> {
    let text = std::str::from_utf8(answer).ok()?;
    text.lines().find_map(|line| {
        let (name, value) = line.split_once(':')?;
        name.trim()
            .eq_ignore_ascii_case("location")
            .then(|| Url::parse(value.trim()).ok())
            .flatten()
    })
}

/// The Axis device a description describes, from `from`.
async fn describe(client: &reqwest::Client, from: Ipv4Addr, location: Url) -> Option<Sighting> {
    let response = client.get(location.clone()).send().await.ok()?;
    let description = response.error_for_status().ok()?.text().await.ok()?;
    let manufacturer = text_of(&description, "manufacturer")?;
    if !manufacturer.to_ascii_lowercase().contains("axis") {
        return None;
    }
    let presentation = text_of(&description, "presentationURL")
        .and_then(|url| location.join(&url).ok())
        .and_then(|url| origin_at(&url, from));
    Some(Sighting {
        address: Some(from),
        web_url: presentation,
        hostname: None,
        name: text_of(&description, "friendlyName"),
        model: text_of(&description, "modelName"),
        serial_number: text_of(&description, "serialNumber"),
        rtsp_port: None,
    })
}

/// The Axis devices that answer an SSDP search within `within`, described.
pub async fn search(within: Duration) -> Vec<Sighting> {
    let messages: Vec<Vec<u8>> = SEARCH_TARGETS
        .iter()
        .map(|target| search_message(target))
        .collect();
    let listening = within
        .saturating_sub(DESCRIPTION_TIMEOUT)
        .max(Duration::from_millis(1_000));
    let answers = multicast::ask(GROUP, &messages, listening).await;
    let mut asked = HashSet::new();
    let locations: Vec<(Ipv4Addr, Url)> = answers
        .into_iter()
        .filter_map(|(from, answer)| Some((from, location_of(&answer)?)))
        .filter(|(_, location)| asked.insert(location.clone()))
        .collect();
    let client = match reqwest::Client::builder()
        .timeout(DESCRIPTION_TIMEOUT)
        .no_proxy()
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            tracing::warn!(%error, "Couldn't read UPnP descriptions");
            return Vec::new();
        }
    };
    join_all(
        locations
            .into_iter()
            .map(|(from, location)| describe(&client, from, location)),
    )
    .await
    .into_iter()
    .flatten()
    .collect()
}
