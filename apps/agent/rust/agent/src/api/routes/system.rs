//! The agent's runtimes (`system.get`) and the spec they converge to (`system.spec`), at each version the contract
//! serves. Each is read into the contract's current version, and the older ones are made from it
//! (`ctv_agent_contract::types::{system, spec}`), so every version is answered as the contract describes it.
//!
//! No version says a pushed path's key digest (`keySha256`): it admits nothing, but nothing reading the spec needs it
//! either. Nor does any say a token the spec carries beside a relay URL (a publisher's, a stats source's, a watched
//! exposure's, a MoQ preview's): a credential is never read back. Nor a MoQ publisher's or preview's standby relay,
//! which goes with its token. None of them is in the contract's types, so reading the spec into them leaves them out;
//! but a relay URL with no token beside it carries its token in its path (`tokenIn: 'path'`, Cloudflare's): it is read
//! back with that hidden (`spoken_connect`), still a URL, before the token beside it is dropped.

use axum::extract::State;
use axum::response::Response;
use ctv_agent_contract::types::spec::{SystemSpecV1, SystemSpecV2, SystemSpecV3};
use ctv_agent_contract::types::system::{SystemStatusV1, SystemStatusV2, SystemStatusV3};
use http::HeaderMap;
use serde::de::DeserializeOwned;
use serde_json::Value;

use crate::api::ApiState;
use crate::api::errors::ApiError;
use crate::api::routes::no_store;
use crate::api::versions::{SYSTEM_GET, SYSTEM_SPEC};

/// `value` as the contract's type, or a 500 for one that isn't: the agent answers only with what its contract says.
fn read<T: DeserializeOwned>(value: Value, what: &str) -> Result<T, ApiError> {
    serde_json::from_value(value).map_err(|error| {
        ApiError::server_error(
            &anyhow::Error::from(error).context(format!("{what} isn't the contract's")),
        )
    })
}

/// `system.get`: each runtime's live status, and whether it has accepted its latest spec.
pub async fn get(State(state): State<ApiState>, headers: HeaderMap) -> Result<Response, ApiError> {
    let version = SYSTEM_GET.select(&headers)?;
    let status = state.system.status().borrow().clone();
    let status: SystemStatusV3 = read(status, "The system's status")?;
    Ok(match version {
        1 => no_store(SystemStatusV1::from(status)),
        2 => no_store(SystemStatusV2::from(status)),
        _ => no_store(status),
    })
}

/// `system.spec`: the spec the runtimes converge to, without its credentials.
pub async fn spec(State(state): State<ApiState>, headers: HeaderMap) -> Result<Response, ApiError> {
    let version = SYSTEM_SPEC.select(&headers)?;
    let mut spec = Value::Object(state.system.spec().await);
    speak_connects(&mut spec);
    let spec: SystemSpecV3 = read(spec, "The system's spec")?;
    Ok(match version {
        1 => no_store(SystemSpecV1::from(spec)),
        2 => no_store(SystemSpecV2::from(spec)),
        _ => no_store(spec),
    })
}

/// A relay URL as it may be read back: its last path segment, the token of a relay that reads it from the path,
/// hidden where no token is beside it; still a URL.
fn spoken_connect(connect: &str, token: Option<&Value>) -> String {
    if token.is_some_and(|token| !token.is_null()) {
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

fn items<'a>(value: &'a mut Value, key: &str) -> impl Iterator<Item = &'a mut Value> {
    value
        .get_mut(key)
        .and_then(Value::as_array_mut)
        .into_iter()
        .flatten()
}

/// A dial's `connect` as it may be read back, by the token beside it.
fn speak_connect(dial: &mut Value) {
    let Some(object) = dial.as_object_mut() else {
        return;
    };
    if let Some(Value::String(connect)) = object.get("connect") {
        let spoken = spoken_connect(connect, object.get("token"));
        object.insert("connect".to_owned(), Value::String(spoken));
    }
}

/// Every relay URL in the spec as it may be read back: each publisher's, stats source's, watched exposure's and MoQ
/// preview's.
fn speak_connects(spec: &mut Value) {
    if let Some(streams) = spec.get_mut("streams") {
        items(streams, "publishers").for_each(speak_connect);
    }
    if let Some(relay_traffic) = spec.get_mut("relayTraffic") {
        items(relay_traffic, "sources").for_each(speak_connect);
        items(relay_traffic, "watched").for_each(speak_connect);
    }
    if let Some(obs) = spec.get_mut("obs") {
        for preview in items(obs, "previews") {
            if let Some(publish) = preview.get_mut("publish")
                && publish.get("protocol").and_then(Value::as_str) == Some("moq")
            {
                speak_connect(publish);
            }
        }
    }
}
