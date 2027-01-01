//! Serving the agent API as HTTP over iroh, on an endpoint whose identity is the agent's secret key, renewing the
//! endpoint's lease on its relay. Each incoming connection is admitted as admission.rs decides: a peer allowed only
//! through the relay is accepted without NAT traversal (the iroh fork's `Incoming::accept_with` with
//! `disable_nat_traversal`), so it never learns the agent's addresses. Each request is then checked against the
//! peers the agent serves, since a peer that dialled the agent's address directly was admitted unseen.

use std::convert::Infallible;
use std::sync::Arc;

use anyhow::bail;
use axum::Router;
use axum::body::Body as AxumBody;
use axum::response::{IntoResponse, Response};
use ctv_agent_core::{Cancel, Ctx};
use http::{Request, StatusCode};
use iroh::Endpoint;
use iroh::endpoint::{Incoming, IncomingAddr, QuicTransportConfig, ServerConfig};
use tokio_util::task::TaskTracker;
use tower::ServiceExt;

use super::admission::{Admission, decide};
use super::dial::AgentDialler;
use super::endpoint::create_endpoint;
use super::lease::LeaseRenewal;
use super::peers::PeerList;

/// The agent API being served over iroh, and what keeps its endpoint leased on the relay.
pub struct Serving {
    endpoint: Endpoint,
    stop: Cancel,
    connections: TaskTracker,
    lease: LeaseRenewal,
}

/// Serve `app` over iroh, admitting the peers `peers` says. Resolves once the endpoint is online and requests are being
/// accepted. `dialler` is given the endpoint, to dial other agents from.
pub async fn serve_over_iroh(
    ctx: &Ctx,
    app: Router,
    peers: PeerList,
    dialler: &AgentDialler,
) -> anyhow::Result<Serving> {
    let bound = create_endpoint(ctx).await?;
    let endpoint = bound.endpoint;
    dialler.attach(endpoint.clone(), Some(bound.relay_url.clone()));

    // Who is admitted only through the relay is accepted with holepunching off.
    let transport = QuicTransportConfig::builder()
        .disable_nat_traversal()
        .build();
    let relayed = Arc::new(
        endpoint
            .create_server_config_builder(vec![iroh_http::ALPN.to_vec()])
            .set_transport_config(transport)
            .build(),
    );

    let stop = Cancel::new();
    let connections = TaskTracker::new();
    let accepting = Accepting {
        peers,
        relayed,
        app,
        connections: connections.clone(),
    };
    {
        let endpoint = endpoint.clone();
        let stop = stop.clone();
        tokio::spawn(async move {
            loop {
                let incoming = tokio::select! {
                    () = stop.cancelled() => return,
                    incoming = endpoint.accept() => incoming,
                };
                let Some(incoming) = incoming else { return };
                let accepting = accepting.clone();
                accepting.connections.clone().spawn(async move {
                    if let Err(error) = accepting.admit(incoming).await {
                        tracing::debug!(error = %format!("{error:#}"), "An incoming connection was not served");
                    }
                });
            }
        });
    }

    let lease = LeaseRenewal::start(ctx.studio.clone(), bound.relay_url, bound.session);
    tracing::info!(name = %ctx.config.name, endpoint_id = %endpoint.id(), "Started the connector");
    Ok(Serving {
        endpoint,
        stop,
        connections,
        lease,
    })
}

impl Serving {
    /// Stop accepting, close the connections and the endpoint, and stop renewing the lease.
    pub async fn close(self) {
        self.lease.dispose();
        self.stop.cancel();
        self.connections.close();
        // Closing the endpoint closes every connection, which ends what each was serving.
        self.endpoint.close().await;
        self.connections.wait().await;
    }
}

/// What each incoming connection is admitted and served with.
#[derive(Clone)]
struct Accepting {
    peers: PeerList,
    relayed: Arc<ServerConfig>,
    app: Router,
    connections: TaskTracker,
}

impl Accepting {
    /// Admit `incoming` as admission decides, complete its handshake, and serve every request on it.
    async fn admit(self, incoming: Incoming) -> anyhow::Result<()> {
        let remote = incoming.remote_addr();
        let (kind, relay_id) = match &remote {
            IncomingAddr::Ip(_) => ("ip", None),
            IncomingAddr::Relay { endpoint_id, .. } => ("relay", Some(endpoint_id.to_string())),
            _ => ("custom", None),
        };
        // A peer on the relay that isn't known may be a browser signed in since the agent last asked: it asks again.
        if let Some(id) = &relay_id {
            self.peers.admits(Some(id)).await;
        }
        let admission = decide(self.peers.current().as_deref(), &remote);
        tracing::info!(
            endpoint_id = relay_id.as_deref().unwrap_or("unknown"),
            kind,
            admission = admission.as_str(),
            "A peer connected"
        );
        let accepting = match admission {
            Admission::Refuse => {
                incoming.refuse();
                bail!("The connection was refused");
            }
            Admission::Relayed => incoming.accept_with(self.relayed.clone())?,
            Admission::Direct => incoming.accept()?,
        };
        let connection = accepting.await?;
        // The relay authenticated the ID the decision was made on, and the handshake the ID the connection is from:
        // they match unless something is badly wrong, and then it must not be served.
        if let Some(id) = &relay_id
            && connection.remote_id().to_string() != *id
        {
            connection.close(iroh_http::wire::ERROR_CODE, b"");
            bail!("The handshake authenticated a different endpoint than the relay");
        }
        let peers = self.peers.clone();
        let app = self.app.clone();
        let service = tower::service_fn(move |request: Request<iroh_http::Body>| {
            let peers = peers.clone();
            let app = app.clone();
            async move { Ok::<_, Infallible>(answer(peers, app, request).await) }
        });
        iroh_http::serve_connection(connection, service).await;
        Ok(())
    }
}

/// The app's answer to `request`, if its peer is one the agent serves.
async fn answer(peers: PeerList, app: Router, request: Request<iroh_http::Body>) -> Response {
    let peer = request
        .extensions()
        .get::<iroh_http::PeerInfo>()
        .map(|peer| peer.endpoint_id.to_string());
    if !peers.admits(peer.as_deref()).await {
        return (StatusCode::FORBIDDEN, AxumBody::empty()).into_response();
    }
    match app.oneshot(request.map(AxumBody::new)).await {
        Ok(response) => response,
        Err(never) => match never {},
    }
}
