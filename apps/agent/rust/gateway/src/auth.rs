//! Who MediaMTX admits, answered by the agent itself: MediaMTX asks over HTTP (`authMethod: http`) before every read
//! and publish. A reader or publisher on this machine is admitted as it is: anything running here already has the
//! camera's credentials (in MediaMTX's config) and the agent's identity, so a token would add nothing. That is how the
//! moq CLI publishers read their paths, over RTSP, without one. Anyone else needs a token the studio API signed for
//! this gateway with the agent's own identity, admitting that action on that path, checked as MediaMTX's own JWT method
//! would against the agent's public key: the agent holds it, so nothing is fetched from anywhere. It serves that key as
//! a JWKS beside the answers, for a MediaMTX that checks tokens itself (`authJWTJWKS`).
//!
//! An encoder that only takes a URL (OBS, a phone's streaming app) cannot be given a token that lasts, so a pushed
//! stream's path also admits a publisher presenting the stream's key: as `key` in the URL's query (RTMP's stream key
//! `live?key=<key>`), as a bearer token (WHIP), or as the password. The configuration gives the agent only the key's
//! SHA-256 (`keySha256`, spec.rs), so neither it nor its logs ever hold the key itself, and a key offered is compared
//! by its digest. A key admits publishing that one path and nothing else; a replaced key's digest is gone with the next
//! configuration. The answers say only yes or no, and log nothing of what was offered.
//!
//! MediaMTX lives and dies with the agent (runtime.rs), so it is never running without these answers.

use std::collections::HashMap;
use std::sync::Arc;

use axum::Router;
use axum::extract::State;
use axum::http::StatusCode;
use axum::routing::{get, post};
use base64::Engine as _;
use conservationtv_studio_sdk::DeviceIdentity;
use conservationtv_studio_sdk::versions::device_configuration_get_v6::MediamtxAuth;
use ed25519_dalek::{Signature, VerifyingKey};
use parking_lot::RwLock;
use serde::Deserialize;
use sha2::{Digest as _, Sha256};
use tokio::task::JoinHandle;
use tokio_util::sync::CancellationToken;

/// Where on its loopback port (`ports.auth`) the agent answers.
pub const MEDIAMTX_AUTH_PATH: &str = "/mediamtx/auth";

/// Where on its loopback port (`ports.auth`) the agent serves the JWKS of its identity.
pub const MEDIAMTX_JWKS_PATH: &str = "/mediamtx/jwks";

/// Each pushed path's key digest now, by the path's name: read at every ask, as the configuration changes.
pub type KeyDigests = Arc<RwLock<HashMap<String, String>>>;

/// What MediaMTX asks about: who is doing what, to which path, and whatever credentials they offered.
#[derive(Debug, Deserialize)]
struct AuthRequest {
    ip: String,
    action: String,
    #[serde(default)]
    path: Option<String>,
    #[serde(default)]
    password: Option<String>,
    #[serde(default)]
    token: Option<String>,
    #[serde(default)]
    query: Option<String>,
}

impl AuthRequest {
    fn path(&self) -> &str {
        self.path.as_deref().unwrap_or_default()
    }

    fn query_value(&self, name: &str) -> Option<String> {
        let query = self.query.as_deref().unwrap_or_default();
        url::form_urlencoded::parse(query.as_bytes())
            .find(|(key, _)| key == name)
            .map(|(_, value)| value.into_owned())
    }
}

/// The first of `candidates` that is there and not empty, as JavaScript's `||` takes it.
fn first_given(candidates: impl IntoIterator<Item = Option<String>>) -> String {
    candidates
        .into_iter()
        .flatten()
        .find(|value| !value.is_empty())
        .unwrap_or_default()
}

/// What a token admits, as MediaMTX's JWT method reads it: an empty path is any path.
#[derive(Debug, Deserialize)]
struct Permission {
    action: String,
    #[serde(default)]
    path: String,
}

const LOOPBACK: [&str; 3] = ["127.0.0.1", "::1", "::ffff:127.0.0.1"];

/// Whether what MediaMTX asked about comes from someone trusted as they are, without a token: anything on MediaMTX's
/// own machine, which already has the cameras' credentials and the agent's identity. MediaMTX runs beside the agent,
/// so that is anything from loopback. This is the one place that says who is trusted so: a MediaMTX elsewhere changes
/// it.
fn is_trusted_locally(request: &AuthRequest) -> bool {
    LOOPBACK.contains(&request.ip.as_str())
}

/// The token offered: as a bearer token or the password, or in the URL's query, as `jwt` or `token`.
fn offered_token(request: &AuthRequest) -> String {
    first_given([
        request.token.clone(),
        request.password.clone(),
        request.query_value("jwt"),
        request.query_value("token"),
    ])
}

/// What was offered as a stream key: `key` in the query, else the bearer token, else the password.
fn offered_key(request: &AuthRequest) -> String {
    first_given([
        request.query_value("key"),
        request.token.clone(),
        request.password.clone(),
    ])
}

/// Whether `key` is the one whose SHA-256 is `digest`, compared in constant time.
fn is_key(key: &str, digest: &str) -> bool {
    let offered = Sha256::digest(key.as_bytes());
    let Ok(expected) = hex::decode(digest) else {
        return false;
    };
    offered.len() == expected.len()
        && offered
            .iter()
            .zip(&expected)
            .fold(0u8, |diff, (a, b)| diff | (a ^ b))
            == 0
}

/// Whether the request publishes a pushed path with its stream's key: the only thing a key admits.
fn key_admits(request: &AuthRequest, digests: &KeyDigests) -> bool {
    if request.action != "publish" {
        return false;
    }
    let Some(digest) = digests.read().get(request.path()).cloned() else {
        return false;
    };
    let key = offered_key(request);
    !key.is_empty() && is_key(&key, &digest)
}

fn base64url(text: &str) -> Option<Vec<u8>> {
    base64::engine::general_purpose::URL_SAFE_NO_PAD
        .decode(text.trim_end_matches('='))
        .ok()
}

/// The claims of `token` if it is a JWT signed by `key` with EdDSA, issued by `auth.issuer` for `auth.audience`, and
/// in date now: as jose's `jwtVerify` checks it.
fn verified_claims(
    token: &str,
    key: &VerifyingKey,
    auth: &MediamtxAuth,
) -> Option<serde_json::Value> {
    let mut parts = token.split('.');
    let (header, payload, signature) = (parts.next()?, parts.next()?, parts.next()?);
    if parts.next().is_some() {
        return None;
    }
    let header: serde_json::Value = serde_json::from_slice(&base64url(header)?).ok()?;
    if !matches!(
        header.get("alg").and_then(|alg| alg.as_str()),
        Some("EdDSA" | "Ed25519")
    ) {
        return None;
    }
    let signature = Signature::from_slice(&base64url(signature)?).ok()?;
    let signed = &token[..token.len() - parts_len(token)];
    key.verify_strict(signed.as_bytes(), &signature).ok()?;
    let claims: serde_json::Value = serde_json::from_slice(&base64url(payload)?).ok()?;
    let now = chrono::Utc::now().timestamp() as f64;
    if claims.get("iss").and_then(|iss| iss.as_str()) != Some(auth.issuer.as_str()) {
        return None;
    }
    let audience = match claims.get("aud")? {
        serde_json::Value::String(audience) => audience == &auth.audience,
        serde_json::Value::Array(audiences) => audiences
            .iter()
            .any(|audience| audience.as_str() == Some(&auth.audience)),
        _ => false,
    };
    if !audience {
        return None;
    }
    if let Some(exp) = claims.get("exp")
        && exp.as_f64()? <= now
    {
        return None;
    }
    if let Some(nbf) = claims.get("nbf")
        && nbf.as_f64()? > now
    {
        return None;
    }
    Some(claims)
}

/// The length of a JWT's signature part, with its dot.
fn parts_len(token: &str) -> usize {
    token
        .rsplit_once('.')
        .map_or(0, |(_, signature)| signature.len() + 1)
}

fn permits(permissions: &[Permission], request: &AuthRequest) -> bool {
    permissions.iter().any(|permission| {
        permission.action == request.action
            && (permission.path.is_empty() || permission.path == request.path())
    })
}

struct Answering {
    auth: MediamtxAuth,
    key: VerifyingKey,
    digests: KeyDigests,
    jwks: serde_json::Value,
}

/// Whether MediaMTX should admit what it asked about: anything from this machine, a publisher with a pushed path's
/// stream key, or what a token admits.
fn admits(request: &AuthRequest, answering: &Answering) -> bool {
    if is_trusted_locally(request) || key_admits(request, &answering.digests) {
        return true;
    }
    let token = offered_token(request);
    if token.is_empty() {
        return false;
    }
    let Some(claims) = verified_claims(&token, &answering.key, &answering.auth) else {
        return false;
    };
    let Some(permissions) = claims.get("mediamtx_permissions") else {
        return false;
    };
    serde_json::from_value::<Vec<Permission>>(permissions.clone())
        .is_ok_and(|permissions| permits(&permissions, request))
}

async fn answer(State(answering): State<Arc<Answering>>, body: axum::body::Bytes) -> StatusCode {
    let Ok(request) = serde_json::from_slice::<AuthRequest>(&body) else {
        return StatusCode::UNAUTHORIZED;
    };
    if admits(&request, &answering) {
        StatusCode::OK
    } else {
        StatusCode::UNAUTHORIZED
    }
}

async fn jwks(State(answering): State<Arc<Answering>>) -> axum::Json<serde_json::Value> {
    axum::Json(answering.jwks.clone())
}

/// The JWK of `identity`'s public key, as the TypeScript `DeviceIdentity.publicJwk` is.
fn public_jwk(identity: &DeviceIdentity) -> serde_json::Value {
    let key = identity.verifying_key();
    serde_json::json!({
        "kty": "OKP",
        "crv": "Ed25519",
        "x": base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(key.as_bytes()),
        "kid": hex::encode(key.as_bytes()),
        "alg": "EdDSA",
        "use": "sig",
    })
}

/// The answering of MediaMTX's authentication requests, by which `auth`, until closed.
pub struct AuthServer {
    pub auth: MediamtxAuth,
    stop: CancellationToken,
    task: JoinHandle<()>,
}

impl AuthServer {
    /// Answers MediaMTX's authentication requests by tokens signed as `identity`, issued and scoped as `auth` says,
    /// and by the stream keys whose digests `digests` gives now, and serves `identity`'s JWKS, on `address` (such as
    /// `127.0.0.1:9996`: loopback, since only MediaMTX asks). Anything malformed or failing is refused, as is anything
    /// asked elsewhere (404).
    pub async fn serve(
        address: &str,
        auth: MediamtxAuth,
        identity: &DeviceIdentity,
        digests: KeyDigests,
    ) -> anyhow::Result<Self> {
        let answering = Arc::new(Answering {
            auth: auth.clone(),
            key: identity.verifying_key(),
            digests,
            jwks: serde_json::json!({ "keys": [public_jwk(identity)] }),
        });
        let app = Router::new()
            .route(MEDIAMTX_JWKS_PATH, get(jwks))
            .route(MEDIAMTX_AUTH_PATH, post(answer))
            .with_state(answering);
        let listener = tokio::net::TcpListener::bind(address).await?;
        let stop = CancellationToken::new();
        let stopped = stop.clone();
        let task = tokio::spawn(async move {
            let serving = axum::serve(listener, app)
                .with_graceful_shutdown(async move { stopped.cancelled().await });
            if let Err(error) = serving.await {
                tracing::error!(%error, "Answering MediaMTX's authentication requests failed");
            }
        });
        Ok(Self { auth, stop, task })
    }

    /// Stops answering: MediaMTX admits no one after.
    pub async fn close(self) {
        self.stop.cancel();
        let _ = self.task.await;
    }
}
