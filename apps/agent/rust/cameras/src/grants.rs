//! Checking the grants that admit commands to the agent's cameras (`@conservationtv/cameras`, grants.ts, and the
//! agent's cameras/grants.ts). Being able to connect to an agent is not being allowed to move its cameras: every
//! command carries a grant saying which camera, what may be done to it, and for whom.
//!
//! A grant is a JWT the studio API signs with this agent's own identity, as it does the gateway's tokens, so the agent
//! checks it against its own public key and fetches nothing. It is issued by the studio API (`iss`), for this agent's
//! endpoint ID (`aud`), to the endpoint ID of the device that will present it (`sub`), which is checked against the peer
//! the connection authenticated: a copied grant is of no use to anyone else. Its `camera_grant` claim says what it
//! admits ([`CameraGrant`]).

use std::collections::HashSet;

use base64::Engine as _;
use conservationtv_schema::cameras::CAMERA_GRANT_CLAIM;
pub use conservationtv_schema::types::{CameraGrant, CameraGrantScope};
use conservationtv_studio_sdk::DeviceIdentity;
use jsonwebtoken::{Algorithm, DecodingKey, Validation};
use serde::Deserialize;

use crate::contract::{CameraCommand, CameraGrantPriority, recast};

/// A grant that admits nothing here: missing, forged, expired, another agent's, presented by another device, for
/// another camera or command, or used already.
#[derive(Debug, Clone, thiserror::Error)]
#[error("The grant does not admit this: {0}")]
pub struct GrantRefused(pub String);

impl GrantRefused {
    fn new(reason: &str) -> Self {
        Self(reason.to_owned())
    }
}

/// A grant that checked out: what it admits, for whom, and until when.
#[derive(Debug, Clone)]
pub struct Admitted {
    pub grant: CameraGrant,
    /// The endpoint ID of the device it was given to, which presented it.
    pub holder: String,
    /// Its own ID, by which one admitting a single command is told from a second use of itself.
    pub id: String,
    /// Epoch milliseconds.
    pub expires_at: i64,
}

impl Admitted {
    /// Whose command it is, when two would move the same camera.
    pub fn priority(&self) -> CameraGrantPriority {
        self.grant.priority
    }
}

/// What a grant is checked against.
pub struct GrantCheck<'a> {
    /// Who signs grants: the studio API's URL.
    pub issuer: &'a str,
    /// The agent's own identity, which they are signed as and issued for.
    pub identity: &'a DeviceIdentity,
    /// The endpoint ID of the peer presenting it.
    pub peer: &'a str,
}

/// The claims read off a grant.
#[derive(Deserialize)]
struct Claims {
    sub: Option<String>,
    jti: Option<String>,
    exp: Option<f64>,
    #[serde(flatten)]
    rest: serde_json::Map<String, serde_json::Value>,
}

/// The grant the token carries, checked: [`GrantRefused`] otherwise.
pub fn verify_grant(token: Option<&str>, check: &GrantCheck<'_>) -> Result<Admitted, GrantRefused> {
    let token = token
        .filter(|token| !token.is_empty())
        .ok_or_else(|| GrantRefused::new("none was presented"))?;
    let public = check.identity.verifying_key();
    let x = base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(public.as_bytes());
    let forged = || {
        GrantRefused::new("it is not one the studio signed for this connector, or it has expired")
    };
    let key = DecodingKey::from_ed_components(&x).map_err(|_| forged())?;
    let mut validation = Validation::new(Algorithm::EdDSA);
    validation.set_issuer(&[check.issuer]);
    validation.set_audience(&[check.identity.public_id()]);
    validation.leeway = 0;
    validation.validate_nbf = true;
    // `exp` is checked whenever it is there; one without it is malformed, below.
    validation.required_spec_claims = HashSet::new();
    let claims = jsonwebtoken::decode::<Claims>(token, &key, &validation)
        .map_err(|_| forged())?
        .claims;
    if claims.sub.as_deref() != Some(check.peer) {
        return Err(GrantRefused::new("it was given to another device"));
    }
    let grant = claims
        .rest
        .get(CAMERA_GRANT_CLAIM)
        .and_then(|claim| serde_json::from_value::<CameraGrant>(claim.clone()).ok());
    let (Some(grant), Some(id), Some(exp)) = (grant, claims.jti, claims.exp) else {
        return Err(GrantRefused::new("it is malformed"));
    };
    Ok(Admitted {
        grant,
        holder: check.peer.to_owned(),
        id,
        expires_at: (exp * 1000.0) as i64,
    })
}

/// Whether the grant admits the command: any, for a session at the controls; exactly the one it names, otherwise.
pub fn admits(grant: &CameraGrant, command: &CameraCommand) -> bool {
    match &grant.scope {
        CameraGrantScope::Control => true,
        CameraGrantScope::Command(named) => {
            recast::<_, CameraCommand>(named).is_ok_and(|named| named == *command)
        }
    }
}
