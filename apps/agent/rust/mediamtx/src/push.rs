//! Where MediaMTX pushes a path by its `forward`, from a connection by URL the studio API gave: one table for every
//! protocol, as the protocol vocabulary names it for MediaMTX (`conservationtv_schema::protocols`). A WebRTC WHIP
//! endpoint is `whips:` (`whip:` without TLS), its token presented as its bearer token; every other URL is pushed to
//! as it is, carrying the token as `?jwt=`, or a credential of its own in it (a stream key, SRT's stream ID and
//! passphrase).

use conservationtv_schema::protocols::Protocol;

use crate::config::ForwardDest;

/// Where to push by `protocol` to `url`, presenting `token`. Never logged: it carries what admits it. Fails for a URL
/// that can't be read, saying nothing of it.
pub fn push_destination(
    protocol: Protocol,
    url: &str,
    token: Option<&str>,
) -> anyhow::Result<ForwardDest> {
    if protocol == Protocol::Webrtc {
        let dest = protocol.mediamtx_url(url, true);
        return Ok(ForwardDest {
            dest,
            whip_bearer_token: token.map(str::to_owned),
        });
    }
    let mut with_token =
        url::Url::parse(url).map_err(|_| anyhow::anyhow!("The URL to push to can't be read"))?;
    if let Some(token) = token {
        let others: Vec<(String, String)> = with_token
            .query_pairs()
            .filter(|(key, _)| key != "jwt")
            .map(|(key, value)| (key.into_owned(), value.into_owned()))
            .collect();
        with_token
            .query_pairs_mut()
            .clear()
            .extend_pairs(others)
            .append_pair("jwt", token);
    }
    Ok(ForwardDest {
        dest: protocol.mediamtx_url(with_token.as_str(), true),
        whip_bearer_token: None,
    })
}
