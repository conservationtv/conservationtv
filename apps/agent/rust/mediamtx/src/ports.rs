//! Whether a port on this machine is free for a server about to listen on it, and a free one when it is not: for the
//! MediaMTXs the agent runs (the gateway's and the program's), checked just before each is started.
//!
//! A port is tried as the server will bind it. One on every interface, as MediaMTX's `:<port>` is, binds IPv6's
//! wildcard taking IPv4's too (Go's dual stack, on macOS, Linux and Windows alike); it is free only if that, IPv4's
//! wildcard and IPv4's loopback each bind, one after another, since a program holding any of them would fail the server
//! or take some of its connections (the agent's own, on loopback, among them). A machine without IPv6 skips that one,
//! as Go does. Binding is done with the options Go uses (SO_REUSEADDR for TCP on Unix only, nothing for UDP), so where
//! this can bind, so can MediaMTX. Checking then starting can still lose a race to another program: whoever starts the
//! server tries again (the run's `prepare`, converge's process).

use std::collections::{BTreeMap, BTreeSet};
use std::io;
use std::net::{IpAddr, Ipv4Addr, Ipv6Addr, SocketAddr};

use socket2::{Domain, Protocol, Socket, Type};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Transport {
    Tcp,
    Udp,
}

/// Where a server listens: on loopback alone, or on every interface.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Scope {
    Loopback,
    Any,
}

/// How a server listens on its port, and whether it takes the next one too, from an even one: RTP's RTCP, say.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PortUse {
    pub transport: Transport,
    pub scope: Scope,
    pub pair: bool,
}

/// Where a port is chosen from: one an operator set, used as given, or else the first free of `preferred`.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct PortWish {
    pub pinned: Option<u16>,
    pub preferred: Vec<u16>,
}

/// A server to choose a port for: its role, how it listens, and where its port is chosen from.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortWanted {
    pub role: String,
    pub port_use: PortUse,
    pub wish: PortWish,
}

#[derive(Debug, Clone, Default)]
pub struct ChooseOptions {
    /// Ports not to choose but for a pin: those a server could not bind as it last started, say.
    pub avoid: BTreeSet<u16>,
    /// Who pins a port, as the failure to have one says.
    pub pinned_by: Option<String>,
}

/// A server's port that is not the one it wanted first: taken, or not bound when it was last tried.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct PortMove {
    pub role: String,
    pub wanted: u16,
    pub chosen: u16,
}

/// The port chosen for each role, and those that moved.
#[derive(Debug, Clone, Default)]
pub struct PortChoice {
    pub ports: BTreeMap<String, u16>,
    pub moved: Vec<PortMove>,
}

impl PortChoice {
    /// The port chosen for `role`.
    pub fn port(&self, role: &str) -> anyhow::Result<u16> {
        self.ports
            .get(role)
            .copied()
            .ok_or_else(|| anyhow::anyhow!("No port was chosen for {role}"))
    }
}

/// How many ports the system offers are tried for one server before giving up.
const OFFERS: usize = 32;

/// What binding once said.
enum Binding {
    Bound(u16),
    Taken,
    Unsupported,
}

/// The hosts a server listening on `scope` binds, tried in turn.
fn hosts(scope: Scope) -> &'static [IpAddr] {
    const LOOPBACK: [IpAddr; 1] = [IpAddr::V4(Ipv4Addr::LOCALHOST)];
    const ANY: [IpAddr; 3] = [
        IpAddr::V6(Ipv6Addr::UNSPECIFIED),
        IpAddr::V4(Ipv4Addr::UNSPECIFIED),
        IpAddr::V4(Ipv4Addr::LOCALHOST),
    ];
    match scope {
        Scope::Loopback => &LOOPBACK,
        Scope::Any => &ANY,
    }
}

/// Whether binding IPv6's wildcard failed for want of IPv6 rather than because the port is taken.
fn no_ipv6(host: IpAddr, error: &io::Error) -> bool {
    host.is_ipv6()
        && !matches!(
            error.kind(),
            io::ErrorKind::AddrInUse | io::ErrorKind::PermissionDenied
        )
}

fn try_bind(transport: Transport, host: IpAddr, port: u16) -> io::Result<u16> {
    let address = SocketAddr::new(host, port);
    let domain = Domain::for_address(address);
    let socket = match transport {
        Transport::Tcp => Socket::new(domain, Type::STREAM, Some(Protocol::TCP))?,
        Transport::Udp => Socket::new(domain, Type::DGRAM, Some(Protocol::UDP))?,
    };
    if host.is_ipv6() {
        socket.set_only_v6(false)?;
    }
    if transport == Transport::Tcp && cfg!(unix) {
        socket.set_reuse_address(true)?;
    }
    socket.bind(&address.into())?;
    if transport == Transport::Tcp {
        socket.listen(1)?;
    }
    let bound = socket
        .local_addr()?
        .as_socket()
        .map_or(port, |address| address.port());
    Ok(bound)
}

fn bind(transport: Transport, host: IpAddr, port: u16) -> Binding {
    match try_bind(transport, host, port) {
        Ok(port) => Binding::Bound(port),
        Err(error) if no_ipv6(host, &error) => Binding::Unsupported,
        Err(_) => Binding::Taken,
    }
}

/// Whether a server could listen on `port` for `transport` on `scope` now.
pub fn port_free(port: u16, transport: Transport, scope: Scope) -> bool {
    hosts(scope)
        .iter()
        .all(|host| !matches!(bind(transport, *host, port), Binding::Taken))
}

/// A port the system offers for `transport` on `scope`: nothing listens on it, though it is not yet checked as a
/// server would bind it.
fn offered(transport: Transport, scope: Scope) -> anyhow::Result<u16> {
    for host in hosts(scope) {
        if let Binding::Bound(port) = bind(transport, *host, 0) {
            return Ok(port);
        }
    }
    anyhow::bail!("This machine offers no {transport:?} port to listen on")
}

/// The ports a server takes from `port`: it, and the next for a pair.
fn ports_from(port: u16, port_use: PortUse) -> Vec<u32> {
    if port_use.pair {
        vec![u32::from(port), u32::from(port) + 1]
    } else {
        vec![u32::from(port)]
    }
}

/// The ports claimed so far in one choice, so no two servers share one, and those to keep off.
struct Claims<'a> {
    claimed: BTreeSet<u32>,
    avoid: &'a BTreeSet<u16>,
}

impl Claims<'_> {
    /// `pinned`, as given, or a failure naming it if it is not free.
    fn pin(
        &mut self,
        role: &str,
        pinned: u16,
        port_use: PortUse,
        pinned_by: &str,
    ) -> anyhow::Result<u16> {
        if !self.fits(pinned, port_use) {
            anyhow::bail!(
                "The {role} port {pinned}, set by {pinned_by}, is in use by another program"
            );
        }
        Ok(self.claim(pinned, port_use))
    }

    /// The first of `preferred` that is free, else one the system offers that is; none in `avoid`.
    fn pick(&mut self, role: &str, port_use: PortUse, preferred: &[u16]) -> anyhow::Result<u16> {
        for candidate in preferred {
            if self.usable(*candidate, port_use) {
                return Ok(self.claim(*candidate, port_use));
            }
        }
        for _ in 0..OFFERS {
            let candidate = offered(port_use.transport, port_use.scope)?;
            let port = if port_use.pair {
                candidate - candidate % 2
            } else {
                candidate
            };
            if self.usable(port, port_use) {
                return Ok(self.claim(port, port_use));
            }
        }
        anyhow::bail!("No free port was found for {role}")
    }

    fn usable(&self, port: u16, port_use: PortUse) -> bool {
        !self.avoid.contains(&port) && self.fits(port, port_use)
    }

    /// Whether `port` (a pair's even one) and its pair's next are in range, unclaimed, and free.
    fn fits(&self, port: u16, port_use: PortUse) -> bool {
        if port_use.pair && !port.is_multiple_of(2) {
            return false;
        }
        let ports = ports_from(port, port_use);
        if ports
            .iter()
            .any(|each| *each < 1 || *each > u32::from(u16::MAX) || self.claimed.contains(each))
        {
            return false;
        }
        ports
            .iter()
            .all(|each| port_free(*each as u16, port_use.transport, port_use.scope))
    }

    fn claim(&mut self, port: u16, port_use: PortUse) -> u16 {
        self.claimed.extend(ports_from(port, port_use));
        port
    }
}

/// Each server's port: a pinned one as given, failing if it is not free; else the first of its preferred that is
/// free and not avoided; else one the system offers. No two share a port, a pair's second included. Binds as it
/// checks, so it runs on a blocking thread.
pub async fn choose_ports(
    wanted: Vec<PortWanted>,
    options: ChooseOptions,
) -> anyhow::Result<PortChoice> {
    tokio::task::spawn_blocking(move || choose_ports_now(&wanted, &options)).await?
}

fn choose_ports_now(wanted: &[PortWanted], options: &ChooseOptions) -> anyhow::Result<PortChoice> {
    let mut claims = Claims {
        claimed: BTreeSet::new(),
        avoid: &options.avoid,
    };
    let pinned_by = options.pinned_by.as_deref().unwrap_or("its configuration");
    let mut choice = PortChoice::default();
    // Pins first, so no other server takes one; then the rest in order, each said to have moved when it is not on the
    // first port it preferred.
    for PortWanted {
        role,
        port_use,
        wish,
    } in wanted
    {
        if let Some(pinned) = wish.pinned {
            choice.ports.insert(
                role.clone(),
                claims.pin(role, pinned, *port_use, pinned_by)?,
            );
        }
    }
    for PortWanted {
        role,
        port_use,
        wish,
    } in wanted
    {
        if choice.ports.contains_key(role) {
            continue;
        }
        let chosen = claims.pick(role, *port_use, &wish.preferred)?;
        choice.ports.insert(role.clone(), chosen);
        if let Some(first) = wish.preferred.first()
            && *first != chosen
        {
            choice.moved.push(PortMove {
                role: role.clone(),
                wanted: *first,
                chosen,
            });
        }
    }
    Ok(choice)
}
