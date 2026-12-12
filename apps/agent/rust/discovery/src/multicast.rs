//! Asking a multicast group a question on every network the machine is on, and hearing the answers sent back. A socket
//! that isn't told otherwise sends multicast out of one interface only, so there is one socket for each IPv4 address
//! the machine has, sending from it; answers come back to that socket, unicast.

use std::net::{Ipv4Addr, SocketAddr, SocketAddrV4};
use std::time::Duration;

use futures_util::future::join_all;
use socket2::{Domain, Protocol, Socket, Type};
use tokio::net::UdpSocket;
use tokio::time::Instant;

/// How far a question travels: past a router or two, as Axis's own tools send theirs.
const TTL: u32 = 2;
/// When the question is asked again, since a datagram may be lost.
const AGAIN_AFTER: Duration = Duration::from_millis(500);

/// A socket sending from `address`, out of its interface.
fn socket_on(address: Ipv4Addr) -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.bind(&SocketAddr::from((address, 0)).into())?;
    if !address.is_unspecified() {
        socket.set_multicast_if_v4(&address)?;
    }
    socket.set_multicast_ttl_v4(TTL)?;
    socket.set_nonblocking(true)?;
    UdpSocket::from_std(socket.into())
}

/// A socket for each of the machine's IPv4 addresses, loopback aside; one on any address if it has none.
fn sockets() -> Vec<UdpSocket> {
    let mut addresses: Vec<Ipv4Addr> = if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .filter(|interface| !interface.is_loopback())
        .filter_map(|interface| match interface.ip() {
            std::net::IpAddr::V4(address) => Some(address),
            std::net::IpAddr::V6(_) => None,
        })
        .collect();
    addresses.sort_unstable();
    addresses.dedup();
    if addresses.is_empty() {
        addresses.push(Ipv4Addr::UNSPECIFIED);
    }
    addresses
        .into_iter()
        .filter_map(|address| match socket_on(address) {
            Ok(socket) => Some(socket),
            Err(error) => {
                tracing::debug!(%address, %error, "Couldn't ask from this address");
                None
            }
        })
        .collect()
}

async fn send_all(socket: &UdpSocket, group: SocketAddrV4, messages: &[Vec<u8>]) {
    for message in messages {
        if let Err(error) = socket.send_to(message, group).await {
            tracing::debug!(%group, %error, "Couldn't send a discovery message");
        }
    }
}

/// Asks `group` each of `messages` from every address, twice, and returns every answer heard within `within`, with the
/// address it came from.
pub async fn ask(
    group: SocketAddrV4,
    messages: &[Vec<u8>],
    within: Duration,
) -> Vec<(Ipv4Addr, Vec<u8>)> {
    let deadline = Instant::now() + within;
    let listening = sockets().into_iter().map(|socket| async move {
        let mut answers = Vec::new();
        let mut buffer = vec![0_u8; 65_536];
        send_all(&socket, group, messages).await;
        let again = Instant::now() + AGAIN_AFTER;
        let mut asked_again = false;
        loop {
            let wake = if asked_again {
                deadline
            } else {
                again.min(deadline)
            };
            match tokio::time::timeout_at(wake, socket.recv_from(&mut buffer)).await {
                Ok(Ok((length, SocketAddr::V4(from)))) => {
                    answers.push((*from.ip(), buffer[..length].to_vec()));
                }
                Ok(Ok(_)) => {}
                Ok(Err(error)) => {
                    tracing::debug!(%error, "Couldn't hear a discovery answer");
                    break;
                }
                Err(_) if !asked_again && Instant::now() < deadline => {
                    asked_again = true;
                    send_all(&socket, group, messages).await;
                }
                Err(_) => break,
            }
        }
        answers
    });
    join_all(listening).await.into_iter().flatten().collect()
}
