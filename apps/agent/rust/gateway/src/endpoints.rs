//! Where readers on the network reach the gateway's servers, as this agent's MediaMTX actually serves them, registered
//! with the studio API (`gatewayEndpoints.replace`) so `connect` hands out URLs that work. For each protocol, the base
//! URL: the gateway's hostname when it has a certificate, or else the address the agent prefers ([`preferred_address`]);
//! the scheme TLS makes it; and the port MediaMTX listens on.
//!
//! A registration is a lease, which the studio API lets lapse unless it is renewed. While its MediaMTX serves, the
//! agent finds its endpoints every [`CHECK_EVERY`], which asks only its own MediaMTX, and registers them when they are
//! not what it last registered, when [`RENEW_EVERY`] has passed, and when its organisation's controller hears it again
//! ([`EndpointRegistration::renew`]: another agent may have held the gateway meanwhile, and registered its own). It
//! withdraws them when that stops: when the agent is no longer to run the gateway, and when the agent stops. What ends
//! a dead agent's registration is the controller making a standby the gateway's agent, not the lease, which is long. Withdrawing on stopping is a courtesy, given [`CLOSE_WITHIN`] so a slow studio API
//! never holds up the rest of shutdown; an agent that runs out of time, or dies outright, leaves its lease to lapse.

use std::net::{IpAddr, UdpSocket};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use conservationtv_studio_sdk::Client;
use conservationtv_studio_sdk::versions::gateway_endpoints_replace_v1::{
    GatewayEndpointReplaceV1EndpointsItem as EndpointItem,
    GatewayEndpointReplaceV1EndpointsItemProtocol as Protocol, GatewayEndpointReplaceV1Params,
};
use futures_util::future::BoxFuture;
use parking_lot::Mutex;
use tokio::task::JoinHandle;

use crate::ports::MediamtxPorts;

/// How often a registration is renewed when nothing about it changed: well within the lease the studio API grants.
pub const RENEW_EVERY: Duration = Duration::from_secs(5 * 60);
/// How often the endpoints are found, to register them if they changed.
const CHECK_EVERY: Duration = Duration::from_secs(30);
/// How long after a renewal that registered nothing the next is tried.
const RETRY_AFTER: Duration = Duration::from_secs(2);

/// How long withdrawing on stopping may take, behind any renewal in flight, before the lease is left to lapse.
pub const CLOSE_WITHIN: Duration = Duration::from_secs(2);

/// A protocol the gateway serves, and the base URL of its server.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RealisedEndpoint {
    pub protocol: Protocol,
    pub url: String,
}

/// The base URL of each protocol MediaMTX serves on `ports`, at `host`. With TLS, RTSP and RTMP serve their secure
/// listeners beside the plain ones, and HLS and WebRTC are served over HTTPS instead of HTTP.
pub fn realised_endpoints(ports: &MediamtxPorts, host: &str, tls: bool) -> Vec<RealisedEndpoint> {
    let authority = if host.contains(':') {
        format!("[{host}]")
    } else {
        host.to_owned()
    };
    let http = if tls { "https" } else { "http" };
    let at = |protocol, url: String| RealisedEndpoint { protocol, url };
    let mut endpoints = vec![
        at(Protocol::Rtsp, format!("rtsp://{authority}:{}", ports.rtsp)),
        at(Protocol::Rtmp, format!("rtmp://{authority}:{}", ports.rtmp)),
        at(Protocol::Hls, format!("{http}://{authority}:{}", ports.hls)),
        at(
            Protocol::Webrtc,
            format!("{http}://{authority}:{}", ports.webrtc),
        ),
    ];
    if tls {
        endpoints.push(at(
            Protocol::Rtsps,
            format!("rtsps://{authority}:{}", ports.rtsps),
        ));
        endpoints.push(at(
            Protocol::Rtmps,
            format!("rtmps://{authority}:{}", ports.rtmps),
        ));
    }
    endpoints
}

/// The address this machine prefers on its network: the one it sends from toward the internet (no packet is sent to
/// find it). None while it has no route.
pub fn preferred_address() -> Option<IpAddr> {
    let probe = |bind: &str, to: &str| -> Option<IpAddr> {
        let socket = UdpSocket::bind(bind).ok()?;
        socket.connect(to).ok()?;
        let address = socket.local_addr().ok()?.ip();
        (!address.is_unspecified() && !address.is_loopback()).then_some(address)
    };
    probe("0.0.0.0:0", "1.1.1.1:53").or_else(|| probe("[::]:0", "[2606:4700:4700::1111]:53"))
}

/// Finds the endpoints each time they are checked: none while there are none.
pub type FindEndpoints =
    Arc<dyn Fn() -> BoxFuture<'static, anyhow::Result<Vec<RealisedEndpoint>>> + Send + Sync>;

/// What is being registered: the gateway, and how to find its endpoints each time.
#[derive(Clone)]
struct Registering {
    gateway_id: String,
    find: FindEndpoints,
}

/// What was last registered: the gateway, its endpoints, and when.
#[derive(Clone)]
struct Registered {
    gateway_id: String,
    endpoints: Vec<RealisedEndpoint>,
    at: Instant,
}

struct Inner {
    studio: Client,
    registering: Mutex<Option<Registering>>,
    /// What was last registered, so a check knows whether anything changed, and withdrawing knows whose, and whether
    /// it has anything to do. Held across each call to the studio API, so they happen one at a time, in order: a
    /// renewal in flight never re-registers what a withdrawal after it removed.
    registered: tokio::sync::Mutex<Option<Registered>>,
    /// Whether the next check registers whatever it finds, changed or not.
    renewing: AtomicBool,
    /// Wakes the timer for a check now.
    check: tokio::sync::Notify,
    timer: Mutex<Option<JoinHandle<()>>>,
    closed: AtomicBool,
}

/// Keeps one gateway's endpoints registered with the studio API: checked every [`CHECK_EVERY`] against whatever `find`
/// says then, and registered when that changed or is due, until withdrawn. A failed call is logged, and the next renewal tries again. Cloning it is cheap.
#[derive(Clone)]
pub struct EndpointRegistration {
    inner: Arc<Inner>,
}

impl EndpointRegistration {
    pub fn new(studio: Client) -> Self {
        Self {
            inner: Arc::new(Inner {
                studio,
                registering: Mutex::new(None),
                registered: tokio::sync::Mutex::new(None),
                renewing: AtomicBool::new(false),
                check: tokio::sync::Notify::new(),
                timer: Mutex::new(None),
                closed: AtomicBool::new(false),
            }),
        }
    }

    /// Register whatever is found at a check made now, changed or not. Nothing to do while nothing is being registered.
    pub fn renew(&self) {
        self.inner.renewing.store(true, Ordering::SeqCst);
        self.inner.check.notify_one();
    }

    /// Register the gateway's endpoints from `find`, now and as they change or fall due until withdrawn.
    pub fn register(&self, gateway_id: &str, find: FindEndpoints) {
        if self.inner.closed.load(Ordering::SeqCst) {
            return;
        }
        *self.inner.registering.lock() = Some(Registering {
            gateway_id: gateway_id.to_owned(),
            find,
        });
        let inner = self.inner.clone();
        let timer = tokio::spawn(async move {
            loop {
                // Each renewal apart from the timer, so stopping the timer never cuts one off halfway.
                let renewing = inner.clone();
                let renewed = tokio::spawn(async move { renewing.renew().await });
                // One that registered nothing (MediaMTX not answering yet, or the studio API refusing) is tried again
                // shortly: readers are refused the gateway until it is registered.
                let wait = match renewed.await {
                    Ok(true) => CHECK_EVERY,
                    _ => RETRY_AFTER,
                };
                tokio::select! {
                    () = tokio::time::sleep(wait) => {}
                    () = inner.check.notified() => {}
                }
            }
        });
        if let Some(before) = self.inner.timer.lock().replace(timer) {
            before.abort();
        }
    }

    /// Stop renewing, and withdraw whatever is registered. Returns once the studio API has been told, or failed to be.
    pub async fn withdraw(&self) {
        *self.inner.registering.lock() = None;
        if let Some(timer) = self.inner.timer.lock().take() {
            timer.abort();
        }
        let mut registered = self.inner.registered.lock().await;
        let gateway = registered.as_ref().map(|was| was.gateway_id.clone());
        self.inner
            .replace(&mut registered, gateway.as_deref(), Vec::new())
            .await;
    }

    /// Withdraw for good: the agent is stopping. Returns once withdrawn, or after [`CLOSE_WITHIN`] whether or not it
    /// has been, leaving the lease to lapse.
    pub async fn close(&self) {
        self.inner.closed.store(true, Ordering::SeqCst);
        if tokio::time::timeout(CLOSE_WITHIN, self.withdraw())
            .await
            .is_err()
        {
            tracing::warn!("Withdrawing the endpoints took too long; their lease will lapse");
        }
    }
}

impl Inner {
    /// Registers what `find` gives now, unless it is what is registered and not yet due again. False when nothing is
    /// registered after it: none found, or the studio API refused.
    async fn renew(&self) -> bool {
        let mut registered = self.registered.lock().await;
        let Some(registering) = self.registering.lock().clone() else {
            return true;
        };
        // Another gateway's go first: the studio API keeps one set per agent anyway.
        if let Some(before) = registered.as_ref().map(|was| was.gateway_id.clone())
            && before != registering.gateway_id
        {
            self.replace(&mut registered, Some(&before), Vec::new())
                .await;
        }
        let endpoints = match (registering.find)().await {
            Ok(endpoints) => endpoints,
            Err(error) => {
                let gateway_id = &registering.gateway_id;
                tracing::error!(%gateway_id, "Finding the endpoints of the gateway failed: {error:#}");
                Vec::new()
            }
        };
        // Withdrawn while they were found: nothing to register.
        if self
            .registering
            .lock()
            .as_ref()
            .is_none_or(|now| now.gateway_id != registering.gateway_id)
        {
            return true;
        }
        // None found while some are registered: MediaMTX didn't answer this once (busy, or being started again). What
        // is registered stays, and lapses with its lease if MediaMTX stays down: withdrawing it would refuse every
        // new reader until the next renewal, for a server that is back in seconds.
        if endpoints.is_empty() && registered.is_some() {
            tracing::warn!(
                gateway_id = %registering.gateway_id,
                "MediaMTX did not answer, so the gateway's endpoints are left as registered and found again shortly"
            );
            return false;
        }
        if endpoints.is_empty() {
            return false;
        }
        // As registered, and not long ago: nothing to say, unless told to say it anyway.
        let renewing = self.renewing.swap(false, Ordering::SeqCst);
        let current = registered.as_ref().is_some_and(|was| {
            was.gateway_id == registering.gateway_id
                && was.endpoints == endpoints
                && was.at.elapsed() < RENEW_EVERY
        });
        if current && !renewing {
            return true;
        }
        self.replace(&mut registered, Some(&registering.gateway_id), endpoints)
            .await;
        registered.is_some()
    }

    /// Tell the studio API the gateway's endpoints are `endpoints`: with none, withdrawn.
    async fn replace(
        &self,
        registered: &mut Option<Registered>,
        gateway_id: Option<&str>,
        endpoints: Vec<RealisedEndpoint>,
    ) {
        let Some(gateway_id) = gateway_id else { return };
        if endpoints.is_empty() && registered.is_none() {
            return;
        }
        let withdrawing = endpoints.is_empty();
        match self.ask_replace(gateway_id, endpoints.clone()).await {
            Ok(()) => {
                *registered = (!withdrawing).then(|| Registered {
                    gateway_id: gateway_id.to_owned(),
                    endpoints,
                    at: Instant::now(),
                });
            }
            Err(error) => {
                tracing::error!(%gateway_id, "Registering the endpoints of the gateway failed: {error:#}");
            }
        }
    }

    async fn ask_replace(
        &self,
        gateway_id: &str,
        endpoints: Vec<RealisedEndpoint>,
    ) -> anyhow::Result<()> {
        let items = endpoints.into_iter().map(|endpoint| EndpointItem {
            protocol: endpoint.protocol,
            url: endpoint.url,
        });
        let params = GatewayEndpointReplaceV1Params::new(gateway_id.parse()?, items.collect());
        self.studio.gateway_endpoints().replace().v1(params).await?;
        Ok(())
    }
}
