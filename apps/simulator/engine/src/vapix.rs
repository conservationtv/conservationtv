//! `param.cgi`, `imagesize.cgi`, `streamprofile.cgi` and `lightcontrol.cgi`, answered in the
//! camera's own formats.
//!
//! Like an Axis camera, `param.cgi` reports a failure as a `# Error:` line with status 200;
//! clients written against real cameras read the body, not the status.
use crate::camera::PARAMETERS;
use crate::server::{App, error};
use axum::{
    body::Bytes,
    extract::{RawQuery, State},
    http::header,
    response::{IntoResponse, Response},
};
use std::collections::BTreeMap;

fn text(body: String) -> Response {
    (
        [
            (header::CONTENT_TYPE, "text/plain; charset=utf-8"),
            (header::CACHE_CONTROL, "no-store"),
        ],
        body,
    )
        .into_response()
}

/// `action=list&group=G` lists the parameters under G (a full name or a prefix, with or
/// without `root.`); `action=update&Name=value…` sets them, all or none.
pub(crate) async fn param(
    State(app): State<App>,
    RawQuery(query): RawQuery,
    body: Bytes,
) -> Response {
    let mut q: Vec<(String, String)> =
        match serde_urlencoded::from_str(query.as_deref().unwrap_or("")) {
            Ok(q) => q,
            Err(e) => return error(e),
        };
    match serde_urlencoded::from_bytes::<Vec<(String, String)>>(&body) {
        Ok(b) => q.extend(b),
        Err(e) => return error(e),
    }
    let action = q
        .iter()
        .find(|(k, _)| k == "action")
        .map(|(_, v)| v.as_str());
    if q.iter().any(|(k, v)| k == "camera" && v != "1") {
        return error("Only camera=1 is supported");
    }
    let rest: Vec<&(String, String)> = q
        .iter()
        .filter(|(k, _)| !matches!(k.as_str(), "action" | "usergroup" | "camera"))
        .collect();
    match action {
        Some("list") => {
            let groups: Vec<&str> = rest
                .iter()
                .filter(|(k, _)| k == "group")
                .flat_map(|(_, v)| v.split(','))
                .map(|g| g.strip_prefix("root.").unwrap_or(g))
                .collect();
            let mut all: Vec<(String, String)> = {
                let camera = app.shared.camera.lock().unwrap();
                PARAMETERS
                    .iter()
                    .map(|p| (p.to_string(), camera.parameter(p).unwrap_or_default()))
                    .collect()
            };
            // The stream profiles, read-only here: `S0`… in order, as the camera numbers them.
            for (i, p) in app.shared.profiles.lock().unwrap().iter().enumerate() {
                all.push((format!("StreamProfile.S{i}.Name"), p.name.clone()));
                all.push((
                    format!("StreamProfile.S{i}.Description"),
                    p.description.clone(),
                ));
                all.push((
                    format!("StreamProfile.S{i}.Parameters"),
                    p.parameters.clone(),
                ));
            }
            all.push((
                "StreamProfile.MaxGroups".into(),
                crate::video::MAX_PROFILES.to_string(),
            ));
            // Where the built-in RTSP server listens, or RTSP's own port when an external server streams.
            let rtsp_port = app.shared.rtsp_port.get().copied().unwrap_or(554);
            all.push(("Network.RTSP.Port".into(), rtsp_port.to_string()));
            let mut out = String::new();
            for group in if groups.is_empty() { vec![""] } else { groups } {
                let matches: Vec<&(String, String)> = all
                    .iter()
                    .filter(|(p, _)| {
                        group.is_empty() || p == group || p.starts_with(&format!("{group}."))
                    })
                    .collect();
                if matches.is_empty() {
                    out.push_str(&format!(
                        "# Error: Error -1 getting param in group '{group}'\r\n"
                    ));
                }
                for (name, value) in matches {
                    out.push_str(&format!("root.{name}={value}\r\n"));
                }
            }
            text(out)
        }
        Some("update") => {
            let mut camera = app.shared.camera.lock().unwrap();
            let mut next = camera.clone();
            for (k, v) in &rest {
                let name = k.strip_prefix("root.").unwrap_or(k);
                if next.set_parameter(name, v).is_err() {
                    return text(format!("# Error: Error setting '{k}' to '{v}'!\r\n"));
                }
            }
            *camera = next;
            text("OK\r\n".into())
        }
        _ => error("action must be list or update"),
    }
}

/// The output size, as `image width = W` / `image height = H` lines.
pub(crate) async fn imagesize(State(app): State<App>, RawQuery(query): RawQuery) -> Response {
    let q: BTreeMap<String, String> =
        serde_urlencoded::from_str(query.as_deref().unwrap_or("")).unwrap_or_default();
    if q.get("camera").is_some_and(|c| c != "1") {
        return error("Only camera=1 is supported");
    }
    text(format!(
        "image width = {}\r\nimage height = {}\r\n",
        app.shared.width, app.shared.height
    ))
}

/// `/axis-cgi/mdnssd.cgi`: the JSON API for the Bonjour name and switch (getMdnssdInfo,
/// setMdnssdConfiguration, getSupportedVersions). `discover` is answered with no devices: the
/// simulator advertises itself but doesn't browse.
pub(crate) async fn mdnssd(State(app): State<App>, body: Bytes) -> Response {
    let reply = |context: &serde_json::Value,
                 method: &str,
                 result: Result<serde_json::Value, (u32, &str)>| {
        let mut out =
            serde_json::json!({"apiVersion": "1.0", "context": context, "method": method});
        match result {
            Ok(data) => out["data"] = data,
            Err((code, message)) => {
                out["error"] = serde_json::json!({"code": code, "message": message})
            }
        }
        (
            [(header::CONTENT_TYPE, "application/json")],
            out.to_string(),
        )
            .into_response()
    };
    let request: serde_json::Value = match serde_json::from_slice(&body) {
        Ok(r) => r,
        Err(_) => {
            return reply(
                &serde_json::Value::Null,
                "",
                Err((3000, "Invalid JSON data")),
            );
        }
    };
    let context = request
        .get("context")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let method = request.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let device = app.shared.device();
    let result = match method {
        "getSupportedVersions" => Ok(serde_json::json!({"apiVersions": ["1.0"]})),
        "getMdnssdInfo" => {
            Ok(serde_json::json!({"enabled": device.bonjour, "friendlyName": device.friendly_name}))
        }
        "setMdnssdConfiguration" => {
            let params = request.get("params").cloned().unwrap_or_default();
            let mut camera = app.shared.camera.lock().unwrap();
            let mut next = camera.clone();
            let enabled = params
                .get("enabled")
                .map(|e| e.as_bool().ok_or((4004, "Invalid parameter(s)")));
            let name = params
                .get("friendlyName")
                .map(|n| n.as_str().ok_or((4004, "Invalid parameter(s)")));
            (|| {
                if let Some(enabled) = enabled {
                    next.settings.bonjour = enabled?;
                }
                if let Some(name) = name {
                    next.set_parameter("Network.Bonjour.FriendlyName", name?)
                        .map_err(|_| (4004, "Invalid parameter(s)"))?;
                }
                *camera = next;
                Ok(serde_json::json!({}))
            })()
        }
        "discover" => Ok(serde_json::json!({"devices": []})),
        _ => Err((4000, "Method does not exist")),
    };
    reply(&context, method, result)
}

/// A VAPIX JSON API reply: `data` on success, `error` (code, message) otherwise, status 200
/// either way, as the camera answers.
fn json_reply(
    context: &serde_json::Value,
    method: &str,
    result: Result<serde_json::Value, (u32, &str)>,
) -> Response {
    let mut out = serde_json::json!({"apiVersion": "1.0", "context": context, "method": method});
    match result {
        Ok(data) => out["data"] = data,
        Err((code, message)) => {
            out["error"] = serde_json::json!({"code": code, "message": message})
        }
    }
    (
        [(header::CONTENT_TYPE, "application/json")],
        out.to_string(),
    )
        .into_response()
}

/// `/axis-cgi/streamprofile.cgi`: `list` (all profiles, or those named in
/// `streamProfileName`) and `getSupportedVersions`. Profiles are changed through the simulator
/// (`SimulatorConfig::profiles`, the app, `--stream-profile`), so create, update and remove are
/// refused as unsupported.
pub(crate) async fn streamprofile(State(app): State<App>, body: Bytes) -> Response {
    let Ok(request) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return json_reply(&serde_json::Value::Null, "", Err((2001, "Invalid format")));
    };
    let context = request
        .get("context")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let method = request.get("method").and_then(|m| m.as_str()).unwrap_or("");
    let result = match method {
        "getSupportedVersions" => Ok(serde_json::json!({"apiVersions": ["1.0"]})),
        "list" => {
            let profiles = app.shared.profiles.lock().unwrap();
            let names: Vec<&str> = request
                .pointer("/params/streamProfileName")
                .and_then(|n| n.as_array())
                .map(|a| a.iter().filter_map(|n| n.get("name")?.as_str()).collect())
                .unwrap_or_default();
            if names.iter().any(|n| !profiles.iter().any(|p| p.name == *n)) {
                Err((2006, "Profile does not exist"))
            } else {
                let listed: Vec<serde_json::Value> = profiles
                    .iter()
                    .filter(|p| names.is_empty() || names.contains(&p.name.as_str()))
                    .map(|p| serde_json::json!({"name": p.name, "description": p.description, "parameters": p.parameters}))
                    .collect();
                Ok(
                    serde_json::json!({"streamProfile": listed, "maxProfiles": crate::video::MAX_PROFILES}),
                )
            }
        }
        _ => Err((2005, "Unsupported method")),
    };
    json_reply(&context, method, result)
}

/// `/axis-cgi/lightcontrol.cgi` for the one IR illuminator, `led0`: information and status,
/// enable/disable (may it be used at all), activate/deactivate (on or off by hand, which ends
/// day/night synchronisation), synchronisation itself, and intensity.
pub(crate) async fn lightcontrol(State(app): State<App>, body: Bytes) -> Response {
    let Ok(request) = serde_json::from_slice::<serde_json::Value>(&body) else {
        return json_reply(&serde_json::Value::Null, "", Err((4002, "Invalid JSON")));
    };
    let context = request
        .get("context")
        .cloned()
        .unwrap_or(serde_json::Value::Null);
    let method = request
        .get("method")
        .and_then(|m| m.as_str())
        .unwrap_or("")
        .to_owned();
    let params = request.get("params").cloned().unwrap_or_default();
    let mut camera = app.shared.camera.lock().unwrap();
    let dn = &mut camera.daynight;
    let light_id = params.get("lightID").and_then(|l| l.as_str());
    let needs_light = !matches!(
        method.as_str(),
        "getSupportedVersions" | "getServiceCapabilities" | "getLightInformation"
    );
    if needs_light && light_id != Some("led0") {
        return json_reply(&context, &method, Err((1002, "Invalid lightID")));
    }
    let flag = |key: &str| params.get(key).and_then(|v| v.as_bool());
    let result = match method.as_str() {
        "getSupportedVersions" => Ok(serde_json::json!({"apiVersions": ["1.0"]})),
        "getServiceCapabilities" => Ok(serde_json::json!({
            "automaticIntensitySupport": true, "manualIntensitySupport": true, "individualIntensitySupport": false,
            "getCurrentIntensitySupport": true, "manualAngleOfIlluminationSupport": false,
            "automaticAngleOfIlluminationSupport": false, "dayNightSynchronizeSupport": true,
        })),
        "getLightInformation" => Ok(serde_json::json!({"items": [{
            "lightID": "led0", "lightType": "IR", "enabled": dn.ir_light.enabled,
            "synchronizeDayNightMode": dn.ir_light.synchronize_day_night, "lightState": dn.ir_lit(),
            "automaticIntensityMode": dn.ir_light.automatic_intensity, "automaticAngleOfIlluminationMode": false,
            "nrOfLEDs": 8, "error": false, "errorInfo": "",
        }]})),
        "enableLight" => {
            dn.ir_light.enabled = true;
            Ok(serde_json::json!({}))
        }
        "disableLight" => {
            dn.ir_light.enabled = false;
            Ok(serde_json::json!({}))
        }
        "activateLight" | "deactivateLight" if !dn.ir_light.enabled => {
            Err((1009, "Light is disabled"))
        }
        "activateLight" | "deactivateLight" => {
            dn.ir_light.synchronize_day_night = false;
            dn.ir_light.active = method == "activateLight";
            Ok(serde_json::json!({}))
        }
        "getLightStatus" => Ok(serde_json::json!({"status": dn.ir_lit()})),
        "setLightSynchronizeDayNightMode" | "setLightSynchronizationDayNightMode" => {
            match flag("enabled") {
                Some(on) => {
                    dn.ir_light.synchronize_day_night = on;
                    Ok(serde_json::json!({}))
                }
                None => Err((4004, "Invalid parameter(s)")),
            }
        }
        "getLightSynchronizeDayNightMode" | "getLightSynchronizationDayNightMode" => {
            Ok(serde_json::json!({"synchronize": dn.ir_light.synchronize_day_night}))
        }
        "setAutomaticIntensityMode" => match flag("enabled") {
            Some(on) => {
                dn.ir_light.automatic_intensity = on;
                Ok(serde_json::json!({}))
            }
            None => Err((4004, "Invalid parameter(s)")),
        },
        "getValidIntensity" => Ok(serde_json::json!({"ranges": [{"low": 0, "high": 100}]})),
        "setManualIntensity" => match params
            .get("intensity")
            .and_then(|i| i.as_u64())
            .filter(|i| *i <= 100)
        {
            Some(i) => {
                dn.ir_light.intensity = i as u8;
                Ok(serde_json::json!({}))
            }
            None => Err((1003, "Invalid intensity")),
        },
        "getManualIntensity" => Ok(serde_json::json!({"intensity": dn.ir_light.intensity})),
        "getCurrentIntensity" => {
            Ok(serde_json::json!({"intensity": (dn.ir_power() * 100.).round() as u32}))
        }
        _ => Err((1001, "Method not supported")),
    };
    json_reply(&context, &method, result)
}
