//! `neighbours.list`: what the agent finds on its network (the discovery crate), in the contract's types.

use axum::extract::State;
use axum::response::Response;
use chrono::SecondsFormat;
use ctv_agent_contract::types::neighbours::{
    Neighbour, NeighbourKind, NeighbourList, NeighbourVia,
};
use ctv_agent_discovery::{Found, Kind, Via};
use http::HeaderMap;

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::routes::no_store;
use crate::api::versions::NEIGHBOURS_LIST;

fn neighbour(found: Found) -> Neighbour {
    Neighbour {
        kind: match found.kind {
            Kind::Axis => NeighbourKind::Axis,
        },
        address: found.address.to_string(),
        web_url: found.web_url.to_string(),
        hostname: found.hostname,
        name: found.name,
        model: found.model,
        serial_number: found.serial_number,
        rtsp_port: found.rtsp_port.map(u64::from),
        via: found
            .via
            .into_iter()
            .map(|via| match via {
                Via::Mdns => NeighbourVia::Mdns,
                Via::Ssdp => NeighbourVia::Ssdp,
                Via::WsDiscovery => NeighbourVia::WsDiscovery,
            })
            .collect(),
        seen_at: found.seen_at.to_rfc3339_opts(SecondsFormat::Millis, true),
    }
}

/// `neighbours.list`.
pub async fn list(State(state): State<ApiState>, headers: HeaderMap) -> Result<Response, ApiError> {
    NEIGHBOURS_LIST.select(&headers)?;
    let neighbours = state.discovery.neighbours().await;
    Ok(no_store(NeighbourList {
        neighbours: neighbours.into_iter().map(neighbour).collect(),
    }))
}
