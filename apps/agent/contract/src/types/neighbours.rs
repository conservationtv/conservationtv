//! `neighbours.list`: what the agent finds on its network, for the studio to offer when a camera is added.

use serde::{Deserialize, Serialize};

use crate::Describe;

/// `neighbours.list`.
#[derive(Debug, Clone, Default, PartialEq, Serialize, Deserialize, Describe)]
pub struct NeighbourList {
    pub neighbours: Vec<Neighbour>,
}

/// A device on the agent's network, as everything that found it describes it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub struct Neighbour {
    #[schema(description = "What it is: `axis`, an Axis camera.")]
    pub kind: NeighbourKind,
    #[schema(description = "The IPv4 address it answered from.")]
    pub address: String,
    #[schema(description = "Its web server, as it advertised it, such as `http://192.168.1.10/`.")]
    pub web_url: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(description = "Its own host name on the link, such as `axis-accc8e123456.local`.")]
    pub hostname: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(description = "What it calls itself.")]
    pub name: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(
        description = "An Axis camera's serial number, which is its MAC address: `ACCC8E123456`."
    )]
    pub serial_number: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[schema(
        minimum = 1,
        maximum = 65_535,
        description = "Its RTSP server's port, as ONVIF's `GetNetworkProtocols` says it, asked without credentials: absent when it didn't say."
    )]
    pub rtsp_port: Option<u64>,
    #[schema(description = "How it was found.")]
    pub via: Vec<NeighbourVia>,
    #[schema(description = "When it was last heard from.")]
    pub seen_at: String,
}

/// What a neighbour is.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "lowercase")]
pub enum NeighbourKind {
    Axis,
}

/// How a neighbour was found: Bonjour, UPnP or WS-Discovery.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Describe)]
#[serde(rename_all = "camelCase")]
pub enum NeighbourVia {
    Mdns,
    Ssdp,
    WsDiscovery,
}
