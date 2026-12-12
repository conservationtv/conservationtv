//! WS-Discovery: an ONVIF probe for video transmitters (`dn:NetworkVideoTransmitter`). A match names the device's
//! services (`XAddrs`) and what it is (`Scopes`: `onvif://www.onvif.org/name/AXIS`,
//! `onvif://www.onvif.org/hardware/M3045-V`); one is kept when a scope names Axis. Each is then asked, at its device
//! service, for its network protocols (`GetNetworkProtocols`), for its RTSP port. That is asked without credentials,
//! which an Axis camera usually wants for it: one that refuses says no port, and the default (554) is assumed.

use std::net::{Ipv4Addr, SocketAddrV4};
use std::time::Duration;

use futures_util::future::join_all;
use percent_encoding::percent_decode_str;
use url::Url;

use crate::xml::{contents, text_of};
use crate::{Sighting, multicast, origin_at};

const GROUP: SocketAddrV4 = SocketAddrV4::new(Ipv4Addr::new(239, 255, 255, 250), 3702);
const SCOPE_PREFIX: &str = "onvif://www.onvif.org/";
/// How long a device gets to say its network protocols, after the probe.
const PROTOCOLS_TIMEOUT: Duration = Duration::from_millis(1_000);
const GET_NETWORK_PROTOCOLS: &str = concat!(
    r#"<?xml version="1.0" encoding="UTF-8"?>"#,
    r#"<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl">"#,
    r#"<s:Body><tds:GetNetworkProtocols/></s:Body>"#,
    r#"</s:Envelope>"#
);

fn probe_message() -> Vec<u8> {
    let message_id = uuid::Uuid::new_v4();
    format!(
        concat!(
            r#"<?xml version="1.0" encoding="UTF-8"?>"#,
            r#"<s:Envelope xmlns:s="http://www.w3.org/2003/05/soap-envelope" xmlns:a="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:d="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl">"#,
            r#"<s:Header>"#,
            r#"<a:Action s:mustUnderstand="1">http://schemas.xmlsoap.org/ws/2005/04/discovery/Probe</a:Action>"#,
            r#"<a:MessageID>urn:uuid:{message_id}</a:MessageID>"#,
            r#"<a:ReplyTo><a:Address>http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous</a:Address></a:ReplyTo>"#,
            r#"<a:To s:mustUnderstand="1">urn:schemas-xmlsoap-org:ws:2005:04:discovery</a:To>"#,
            r#"</s:Header>"#,
            r#"<s:Body><d:Probe><d:Types>dn:NetworkVideoTransmitter</d:Types></d:Probe></s:Body>"#,
            r#"</s:Envelope>"#
        ),
        message_id = message_id
    )
    .into_bytes()
}

/// A scope's value, decoded: `name` of `onvif://www.onvif.org/name/AXIS%20M3045` is `AXIS M3045`.
fn scope(scopes: &[String], key: &str) -> Option<String> {
    let prefix = format!("{SCOPE_PREFIX}{key}/");
    scopes.iter().find_map(|scope| {
        let value = scope.strip_prefix(&prefix)?;
        Some(percent_decode_str(value).decode_utf8_lossy().into_owned())
    })
}

/// The Axis device a probe match from `from` describes, and its device service, at that address.
fn sighting_of(from: Ipv4Addr, answer: &[u8]) -> Option<(Sighting, Option<Url>)> {
    let text = std::str::from_utf8(answer).ok()?;
    let scopes: Vec<String> = text_of(text, "Scopes")?
        .split_whitespace()
        .map(str::to_owned)
        .collect();
    let axis = scopes.iter().any(|scope| {
        percent_decode_str(scope)
            .decode_utf8_lossy()
            .to_ascii_lowercase()
            .contains("axis")
    });
    if !axis {
        return None;
    }
    let device_service = text_of(text, "XAddrs").and_then(|addresses| {
        addresses
            .split_whitespace()
            .filter_map(|address| Url::parse(address).ok())
            .find(|url| origin_at(url, from).is_some())
    });
    let web_url = device_service.as_ref().and_then(|url| origin_at(url, from));
    let hardware = scope(&scopes, "hardware");
    let name = scope(&scopes, "name");
    // Axis's name scope is the brand alone, and its hardware scope the model without it: put them together.
    let model = match (&name, &hardware) {
        (Some(name), Some(hardware)) if !hardware.to_ascii_lowercase().contains("axis") => {
            Some(format!("{name} {hardware}"))
        }
        (_, hardware) => hardware.clone(),
    };
    let sighting = Sighting {
        address: Some(from),
        web_url,
        hostname: None,
        name: None,
        model,
        serial_number: None,
        rtsp_port: None,
    };
    Some((sighting, device_service))
}

/// The RTSP port a `GetNetworkProtocols` response names, when RTSP isn't turned off.
fn rtsp_port_of(response: &str) -> Option<u16> {
    contents(response, "NetworkProtocols").find_map(|protocol| {
        let rtsp = text_of(protocol, "Name")?.eq_ignore_ascii_case("rtsp");
        let enabled = text_of(protocol, "Enabled").is_none_or(|enabled| enabled != "false");
        if !rtsp || !enabled {
            return None;
        }
        text_of(protocol, "Port")?.parse().ok()
    })
}

/// The RTSP port the device service says, asked without credentials.
async fn rtsp_port(client: &reqwest::Client, device_service: Url) -> Option<u16> {
    let response = client
        .post(device_service)
        .header(
            reqwest::header::CONTENT_TYPE,
            "application/soap+xml; charset=utf-8",
        )
        .body(GET_NETWORK_PROTOCOLS)
        .send()
        .await
        .ok()?;
    let body = response.error_for_status().ok()?.text().await.ok()?;
    rtsp_port_of(&body)
}

/// The Axis devices that answer an ONVIF probe within `within`, each with its RTSP port if it says.
pub async fn probe(within: Duration) -> Vec<Sighting> {
    let listening = within
        .saturating_sub(PROTOCOLS_TIMEOUT)
        .max(Duration::from_millis(1_000));
    let answers = multicast::ask(GROUP, &[probe_message()], listening).await;
    let matches: Vec<(Sighting, Option<Url>)> = answers
        .into_iter()
        .filter_map(|(from, answer)| sighting_of(from, &answer))
        .collect();
    let client = match reqwest::Client::builder()
        .timeout(PROTOCOLS_TIMEOUT)
        .no_proxy()
        .build()
    {
        Ok(client) => client,
        Err(error) => {
            tracing::warn!(%error, "Couldn't ask ONVIF devices their protocols");
            return matches.into_iter().map(|(sighting, _)| sighting).collect();
        }
    };
    join_all(matches.into_iter().map(|(mut sighting, device_service)| {
        let client = &client;
        async move {
            if let Some(device_service) = device_service {
                sighting.rtsp_port = rtsp_port(client, device_service).await;
            }
            sighting
        }
    }))
    .await
}
