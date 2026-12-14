//! Network discovery, as an Axis camera announces itself:
//!
//! - Bonjour (mDNS/DNS-SD): `_axis-video._tcp` on the HTTP port, instance `AXIS <product> - <MAC>`
//!   (or `Network.Bonjour.FriendlyName`), TXT `macaddress=<MAC>`; off with `Network.Bonjour.Enabled=no`.
//! - UPnP (SSDP): answers M-SEARCH for `urn:axis-com:service:BasicService:1` (and the root device,
//!   `ssdp:all` and its UDN), announces with NOTIFY alive and byebye, and serves `/rootdesc.xml`;
//!   off with `Network.UPnP.Enabled=no`.
//! - ONVIF WS-Discovery: Hello and Bye, and ProbeMatch to probes for a NetworkVideoTransmitter or
//!   Device, with Axis-style scopes and an XAddr at `/onvif/device_service`.
//!
//! Each camera has a MAC under Axis's `AC:CC:8E` OUI; its serial number is that MAC.
use crate::Shared;
use socket2::{Domain, Protocol, Socket, Type};
use std::{
    collections::HashMap,
    net::{IpAddr, Ipv4Addr, SocketAddr, SocketAddrV4},
    sync::{Arc, OnceLock},
    time::Duration,
};
use tokio::{net::UdpSocket, task::JoinSet};

const GROUP: Ipv4Addr = Ipv4Addr::new(239, 255, 255, 250);
const SSDP_PORT: u16 = 1900;
const WSD_PORT: u16 = 3702;
const AXIS_SERVICE: &str = "urn:axis-com:service:BasicService:1";
const BASIC_DEVICE: &str = "urn:schemas-upnp-org:device:Basic:1";
const MDNS_TYPE: &str = "_axis-video._tcp.local.";

/// Who the camera says it is on the network.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Identity {
    pub mac: [u8; 6],
}

impl Identity {
    /// A stable MAC under Axis's `AC:CC:8E` OUI, from any seed (the scene folder, a name).
    pub fn from_seed(seed: &str) -> Self {
        // FNV-1a: stable across runs and platforms, unlike the std hasher.
        let hash = seed.bytes().fold(0xcbf29ce484222325u64, |h, b| {
            (h ^ b as u64).wrapping_mul(0x100000001b3)
        });
        let b = hash.to_be_bytes();
        Identity {
            mac: [0xAC, 0xCC, 0x8E, b[5], b[6], b[7]],
        }
    }
    /// The MAC as Axis prints serial numbers: twelve upper-case hex digits.
    pub fn serial(&self) -> String {
        self.mac.iter().map(|b| format!("{b:02X}")).collect()
    }
    /// The UPnP unique device name.
    pub fn udn(&self) -> String {
        format!("uuid:Upnp-BasicDevice-1_0-{}", self.serial())
    }
    /// The WS-Discovery endpoint address: a fixed UUID prefix and the MAC.
    pub fn endpoint(&self) -> String {
        format!(
            "urn:uuid:5f5a69c2-e0ae-504f-829b-{}",
            self.serial().to_lowercase()
        )
    }
}

/// What discovery reports right now; read on every answer, so renames and model changes show.
pub(crate) struct Device {
    pub friendly_name: String,
    pub product: String,
    pub serial: String,
    pub ptz: bool,
    pub bonjour: bool,
    pub upnp: bool,
    pub http_port: u16,
}

impl Shared {
    pub(crate) fn device(&self) -> Device {
        let camera = self.camera.lock().unwrap();
        let serial = self.identity.serial();
        let product = camera.model.product.clone();
        Device {
            friendly_name: camera
                .settings
                .bonjour_name
                .clone()
                .unwrap_or_else(|| format!("AXIS {product} - {serial}")),
            product,
            serial,
            ptz: camera.model.ptz,
            bonjour: camera.settings.bonjour,
            upnp: camera.settings.upnp,
            http_port: self.http_port.get().copied().unwrap_or(80),
        }
    }
}

pub(crate) fn scopes(d: &Device) -> String {
    let mut scopes = vec![
        "onvif://www.onvif.org/type/video_encoder".to_owned(),
        "onvif://www.onvif.org/type/Network_Video_Transmitter".to_owned(),
    ];
    if d.ptz {
        scopes.push("onvif://www.onvif.org/type/ptz".into());
    }
    scopes.push(format!("onvif://www.onvif.org/hardware/{}", d.product));
    scopes.push(format!("onvif://www.onvif.org/name/AXIS%20{}", d.product));
    scopes.push("onvif://www.onvif.org/location/".into());
    scopes.join(" ")
}

/// The IPv4 addresses discovery advertises for a listener bound to `bound`: every non-loopback
/// address for an unspecified bind, that address otherwise, none for loopback.
pub fn addresses(bound: IpAddr) -> Vec<Ipv4Addr> {
    match bound {
        IpAddr::V4(ip) if ip.is_unspecified() => if_addrs::get_if_addrs()
            .unwrap_or_default()
            .into_iter()
            .filter_map(|i| match i.ip() {
                IpAddr::V4(ip) if !ip.is_loopback() && !ip.is_link_local() => Some(ip),
                _ => None,
            })
            .collect(),
        IpAddr::V4(ip) if !ip.is_loopback() => vec![ip],
        _ => Vec::new(),
    }
}

/// The host's own link-local (169.254/16) address, if it has one. An Axis camera always has one
/// beside its routable address, and some clients (the axis-discovery-bonjour package) ignore a
/// camera without it. A made-up one would never reach the wire: mDNS only publishes addresses
/// in an interface's own subnet.
fn link_local() -> Option<Ipv4Addr> {
    if_addrs::get_if_addrs()
        .unwrap_or_default()
        .into_iter()
        .find_map(|i| match i.ip() {
            IpAddr::V4(ip) if ip.is_link_local() => Some(ip),
            _ => None,
        })
}

/// The running responders. `stop` says goodbye on every protocol; dropping aborts silently.
pub(crate) struct Discovery {
    tasks: JoinSet<()>,
    shared: Arc<Shared>,
    addrs: Vec<Ipv4Addr>,
}

impl Discovery {
    pub(crate) fn start(shared: Arc<Shared>, bound: IpAddr) -> Option<Self> {
        let addrs = addresses(bound);
        if addrs.is_empty() {
            eprintln!(
                "Discovery: the simulator listens on {bound}, which no other machine can reach; not advertising"
            );
            return None;
        }
        let mut tasks = JoinSet::new();
        tasks.spawn(mdns(shared.clone(), addrs.clone()));
        match multicast_socket(SSDP_PORT, &addrs) {
            Ok(socket) => {
                tasks.spawn(ssdp(shared.clone(), socket, addrs.clone()));
            }
            Err(e) => eprintln!("Discovery: UPnP unavailable: {e}"),
        }
        match multicast_socket(WSD_PORT, &addrs) {
            Ok(socket) => {
                tasks.spawn(ws_discovery(shared.clone(), socket, addrs.clone()));
            }
            Err(e) => eprintln!("Discovery: WS-Discovery unavailable: {e}"),
        }
        eprintln!(
            "Discovery: advertising {} on {}",
            shared.device().friendly_name,
            addrs
                .iter()
                .map(|a| a.to_string())
                .collect::<Vec<_>>()
                .join(", ")
        );
        Some(Discovery {
            tasks,
            shared,
            addrs,
        })
    }

    /// Stops answering and announces the camera's departure: mDNS goodbye, SSDP byebye, WS-Discovery Bye.
    pub(crate) async fn stop(mut self) {
        self.tasks.abort_all();
        let device = self.shared.device();
        if let Some(daemon) = daemon() {
            let _ = daemon.unregister(&format!(
                "{}.{MDNS_TYPE}",
                escape_instance(&device.friendly_name)
            ));
        }
        let identity = self.shared.identity;
        for iface in &self.addrs {
            if let Ok(socket) = sender(*iface) {
                for (nt, usn) in ssdp_types(&identity) {
                    let msg = format!(
                        "NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nNT: {nt}\r\nNTS: ssdp:byebye\r\nUSN: {usn}\r\n\r\n"
                    );
                    let _ = socket.send_to(msg.as_bytes(), (GROUP, SSDP_PORT)).await;
                }
                let _ = socket
                    .send_to(
                        wsd_announce("Bye", &identity, &device, None).as_bytes(),
                        (GROUP, WSD_PORT),
                    )
                    .await;
            }
        }
        // Give the mDNS daemon a moment to send its goodbye before the process may exit.
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
}

fn daemon() -> Option<&'static mdns_sd::ServiceDaemon> {
    static DAEMON: OnceLock<Option<mdns_sd::ServiceDaemon>> = OnceLock::new();
    DAEMON
        .get_or_init(|| match mdns_sd::ServiceDaemon::new() {
            Ok(d) => Some(d),
            Err(e) => {
                eprintln!("Discovery: Bonjour unavailable: {e}");
                None
            }
        })
        .as_ref()
}

/// mdns-sd's escaping of an instance name in a full service name, for unregistering.
fn escape_instance(name: &str) -> String {
    name.replace('\\', "\\\\").replace('.', "\\.")
}

/// Keeps the Bonjour registration in step with the camera's name and its Bonjour setting.
async fn mdns(shared: Arc<Shared>, addrs: Vec<Ipv4Addr>) {
    let Some(daemon) = daemon() else { return };
    let mut current: Option<String> = None;
    loop {
        let device = shared.device();
        let wanted = device.bonjour.then(|| device.friendly_name.clone());
        if wanted != current {
            if let Some(old) = current.take() {
                let _ = daemon.unregister(&format!("{}.{MDNS_TYPE}", escape_instance(&old)));
            }
            if let Some(name) = &wanted {
                let host = format!("axis-{}.local.", device.serial.to_lowercase());
                let mut ips: Vec<IpAddr> = addrs.iter().map(|a| IpAddr::V4(*a)).collect();
                ips.extend(link_local().map(IpAddr::V4));
                let txt = HashMap::from([("macaddress".to_owned(), device.serial.clone())]);
                match mdns_sd::ServiceInfo::new(
                    MDNS_TYPE,
                    name,
                    &host,
                    &ips[..],
                    device.http_port,
                    txt,
                ) {
                    Ok(info) => {
                        if let Err(e) = daemon.register(info) {
                            eprintln!("Discovery: Bonjour registration failed: {e}");
                        }
                    }
                    Err(e) => eprintln!("Discovery: Bonjour registration failed: {e}"),
                }
            }
            current = wanted;
        }
        tokio::time::sleep(Duration::from_secs(1)).await;
    }
}

/// A UDP socket on `port` that hears the SSDP/WS-Discovery group on each interface, shared with
/// other listeners on the port (other simulators, the OS's own).
fn multicast_socket(port: u16, ifaces: &[Ipv4Addr]) -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_reuse_address(true)?;
    #[cfg(unix)]
    socket.set_reuse_port(true)?;
    socket.bind(&SocketAddrV4::new(Ipv4Addr::UNSPECIFIED, port).into())?;
    for iface in ifaces {
        let _ = socket.join_multicast_v4(&GROUP, iface);
    }
    socket.set_nonblocking(true)?;
    UdpSocket::from_std(socket.into())
}

/// A socket that sends multicast out of one interface.
fn sender(iface: Ipv4Addr) -> std::io::Result<UdpSocket> {
    let socket = Socket::new(Domain::IPV4, Type::DGRAM, Some(Protocol::UDP))?;
    socket.set_multicast_if_v4(&iface)?;
    socket.set_multicast_ttl_v4(2)?;
    socket.bind(&SocketAddrV4::new(iface, 0).into())?;
    socket.set_nonblocking(true)?;
    UdpSocket::from_std(socket.into())
}

/// The address of ours a peer reaches us on: the source the OS would use to reply.
fn local_for(peer: SocketAddr, addrs: &[Ipv4Addr]) -> Ipv4Addr {
    let probe = std::net::UdpSocket::bind("0.0.0.0:0")
        .and_then(|s| s.connect(peer).map(|_| s))
        .and_then(|s| s.local_addr());
    match probe {
        Ok(SocketAddr::V4(a)) if addrs.contains(a.ip()) || a.ip().is_loopback() => *a.ip(),
        _ => addrs[0],
    }
}

/// The SSDP notification types this device answers for, with their USNs.
fn ssdp_types(identity: &Identity) -> Vec<(String, String)> {
    let udn = identity.udn();
    vec![
        ("upnp:rootdevice".into(), format!("{udn}::upnp:rootdevice")),
        (udn.clone(), udn.clone()),
        (BASIC_DEVICE.into(), format!("{udn}::{BASIC_DEVICE}")),
        (AXIS_SERVICE.into(), format!("{udn}::{AXIS_SERVICE}")),
    ]
}

fn headers(text: &str) -> HashMap<String, String> {
    text.lines()
        .skip(1)
        .filter_map(|l| l.split_once(':'))
        .map(|(k, v)| (k.trim().to_ascii_uppercase(), v.trim().to_owned()))
        .collect()
}

const SERVER: &str = "Linux/5.15, UPnP/1.0, AXIS Simulator/1.0";

async fn ssdp(shared: Arc<Shared>, socket: UdpSocket, addrs: Vec<Ipv4Addr>) {
    let socket = Arc::new(socket);
    let identity = shared.identity;
    let announcer = {
        let (shared, addrs) = (shared.clone(), addrs.clone());
        async move {
            loop {
                if shared.device().upnp {
                    for iface in &addrs {
                        let Ok(out) = sender(*iface) else { continue };
                        let location =
                            format!("http://{iface}:{}/rootdesc.xml", shared.device().http_port);
                        for (nt, usn) in ssdp_types(&identity) {
                            let msg = format!(
                                "NOTIFY * HTTP/1.1\r\nHOST: 239.255.255.250:1900\r\nCACHE-CONTROL: max-age=1800\r\nLOCATION: {location}\r\nNT: {nt}\r\nNTS: ssdp:alive\r\nSERVER: {SERVER}\r\nUSN: {usn}\r\n\r\n"
                            );
                            let _ = out.send_to(msg.as_bytes(), (GROUP, SSDP_PORT)).await;
                        }
                    }
                }
                tokio::time::sleep(Duration::from_secs(60)).await;
            }
        }
    };
    let answers = async move {
        let mut buf = vec![0u8; 4096];
        loop {
            let Ok((n, peer)) = socket.recv_from(&mut buf).await else {
                continue;
            };
            let text = String::from_utf8_lossy(&buf[..n]);
            if !text.starts_with("M-SEARCH * HTTP/1.1") || !shared.device().upnp {
                continue;
            }
            let h = headers(&text);
            if h.get("MAN")
                .is_none_or(|m| m.trim_matches('"') != "ssdp:discover")
            {
                continue;
            }
            let st = h.get("ST").cloned().unwrap_or_default();
            let matches: Vec<(String, String)> = ssdp_types(&identity)
                .into_iter()
                .filter(|(nt, _)| st == "ssdp:all" || *nt == st)
                .collect();
            if matches.is_empty() {
                continue;
            }
            let mx: u64 = h
                .get("MX")
                .and_then(|m| m.parse().ok())
                .unwrap_or(1)
                .clamp(1, 5);
            let (socket, shared, addrs) = (socket.clone(), shared.clone(), addrs.clone());
            tokio::spawn(async move {
                // Spread replies over the MX window, as the spec asks, but keep them prompt.
                tokio::time::sleep(Duration::from_millis(random() % (mx * 200))).await;
                let ip = local_for(peer, &addrs);
                let location = format!("http://{ip}:{}/rootdesc.xml", shared.device().http_port);
                for (nt, usn) in matches {
                    let msg = format!(
                        "HTTP/1.1 200 OK\r\nCACHE-CONTROL: max-age=1800\r\nEXT:\r\nLOCATION: {location}\r\nSERVER: {SERVER}\r\nST: {nt}\r\nUSN: {usn}\r\n\r\n"
                    );
                    let _ = socket.send_to(msg.as_bytes(), peer).await;
                }
            });
        }
    };
    tokio::join!(announcer, answers);
}

/// `/rootdesc.xml`: the UPnP device description. `host` is the address the client used.
pub(crate) fn root_description(shared: &Shared, host: &str) -> String {
    let d = shared.device();
    let base = format!(
        "http://{}:{}/",
        host.rsplit_once(':').map_or(host, |(h, _)| h),
        d.http_port
    );
    format!(
        r#"<?xml version="1.0"?>
<root xmlns="urn:schemas-upnp-org:device-1-0">
<specVersion><major>1</major><minor>0</minor></specVersion>
<URLBase>{base}</URLBase>
<device>
<deviceType>{BASIC_DEVICE}</deviceType>
<friendlyName>{name}</friendlyName>
<manufacturer>AXIS</manufacturer>
<manufacturerURL>http://www.axis.com/</manufacturerURL>
<modelDescription>AXIS {product} Network Camera (simulated)</modelDescription>
<modelName>AXIS {product}</modelName>
<modelNumber>{product}</modelNumber>
<serialNumber>{serial}</serialNumber>
<UDN>{udn}</UDN>
<serviceList>
<service>
<serviceType>{AXIS_SERVICE}</serviceType>
<serviceId>urn:axis-com:serviceId:BasicServiceId</serviceId>
<controlURL>/upnp/control/BasicServiceId</controlURL>
<eventSubURL>/upnp/event/BasicServiceId</eventSubURL>
<SCPDURL>/scpd_basic.xml</SCPDURL>
</service>
</serviceList>
<presentationURL>{base}</presentationURL>
</device>
</root>
"#,
        name = xml(&d.friendly_name),
        product = xml(&d.product),
        serial = d.serial,
        udn = shared.identity.udn(),
    )
}

pub(crate) fn xml(s: &str) -> String {
    s.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
}

async fn ws_discovery(shared: Arc<Shared>, socket: UdpSocket, addrs: Vec<Ipv4Addr>) {
    let identity = shared.identity;
    let device = shared.device();
    for iface in &addrs {
        if let Ok(out) = sender(*iface) {
            let hello = wsd_announce("Hello", &identity, &device, Some(*iface));
            let _ = out.send_to(hello.as_bytes(), (GROUP, WSD_PORT)).await;
        }
    }
    let mut buf = vec![0u8; 16384];
    loop {
        let Ok((n, peer)) = socket.recv_from(&mut buf).await else {
            continue;
        };
        let text = String::from_utf8_lossy(&buf[..n]);
        if !text.contains("Probe>") && !text.contains("Probe ") || text.contains("ProbeMatches") {
            continue;
        }
        let types = element(&text, "Types").unwrap_or_default();
        if !(types.trim().is_empty()
            || types.contains("NetworkVideoTransmitter")
            || types.contains("Device"))
        {
            continue;
        }
        let Some(relates) = element(&text, "MessageID") else {
            continue;
        };
        let device = shared.device();
        let ip = local_for(peer, &addrs);
        let reply = envelope(
            "http://schemas.xmlsoap.org/ws/2005/04/discovery/ProbeMatches",
            "http://schemas.xmlsoap.org/ws/2004/08/addressing/role/anonymous",
            Some(&relates),
            &format!(
                "<wsd:ProbeMatches><wsd:ProbeMatch>{}</wsd:ProbeMatch></wsd:ProbeMatches>",
                endpoint_body(&identity, &device, Some(ip))
            ),
        );
        let _ = socket.send_to(reply.as_bytes(), peer).await;
    }
}

fn wsd_announce(kind: &str, identity: &Identity, device: &Device, ip: Option<Ipv4Addr>) -> String {
    let body = if kind == "Bye" {
        format!(
            "<wsd:Bye><wsa:EndpointReference><wsa:Address>{}</wsa:Address></wsa:EndpointReference></wsd:Bye>",
            identity.endpoint()
        )
    } else {
        format!(
            "<wsd:{kind}>{}</wsd:{kind}>",
            endpoint_body(identity, device, ip)
        )
    };
    envelope(
        &format!("http://schemas.xmlsoap.org/ws/2005/04/discovery/{kind}"),
        "urn:schemas-xmlsoap-org:ws:2005:04:discovery",
        None,
        &body,
    )
}

fn endpoint_body(identity: &Identity, device: &Device, ip: Option<Ipv4Addr>) -> String {
    let xaddrs = ip
        .map(|ip| {
            format!(
                "<wsd:XAddrs>http://{ip}:{}/onvif/device_service</wsd:XAddrs>",
                device.http_port
            )
        })
        .unwrap_or_default();
    format!(
        "<wsa:EndpointReference><wsa:Address>{}</wsa:Address></wsa:EndpointReference><wsd:Types>dn:NetworkVideoTransmitter tds:Device</wsd:Types><wsd:Scopes>{}</wsd:Scopes>{xaddrs}<wsd:MetadataVersion>1</wsd:MetadataVersion>",
        identity.endpoint(),
        scopes(device)
    )
}

fn envelope(action: &str, to: &str, relates: Option<&str>, body: &str) -> String {
    let relates = relates
        .map(|r| format!("<wsa:RelatesTo>{}</wsa:RelatesTo>", xml(r)))
        .unwrap_or_default();
    format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:wsa="http://schemas.xmlsoap.org/ws/2004/08/addressing" xmlns:wsd="http://schemas.xmlsoap.org/ws/2005/04/discovery" xmlns:dn="http://www.onvif.org/ver10/network/wsdl" xmlns:tds="http://www.onvif.org/ver10/device/wsdl"><SOAP-ENV:Header><wsa:MessageID>urn:uuid:{}</wsa:MessageID>{relates}<wsa:To>{to}</wsa:To><wsa:Action>{action}</wsa:Action></SOAP-ENV:Header><SOAP-ENV:Body>{body}</SOAP-ENV:Body></SOAP-ENV:Envelope>"#,
        uuid()
    )
}

/// The text of the first element whose local name is `name`, whatever its namespace prefix.
pub(crate) fn element(text: &str, name: &str) -> Option<String> {
    let mut rest = text;
    while let Some(i) = rest.find('<') {
        rest = &rest[i + 1..];
        let tag_end = rest.find('>')?;
        let tag = &rest[..tag_end];
        let local = tag.split_whitespace().next()?.rsplit(':').next()?;
        if local == name && !tag.ends_with('/') && !tag.starts_with('/') {
            let inner = &rest[tag_end + 1..];
            let close = inner.find("</")?;
            return Some(inner[..close].trim().to_owned());
        }
    }
    None
}

pub(crate) fn uuid() -> String {
    let (a, b) = (random(), random());
    format!(
        "{:08x}-{:04x}-4{:03x}-{:04x}-{:012x}",
        a >> 32,
        (a >> 16) & 0xffff,
        a & 0xfff,
        (b >> 48) & 0x3fff | 0x8000,
        b & 0xffff_ffff_ffff
    )
}

fn random() -> u64 {
    use std::hash::{BuildHasher, Hasher};
    let mut h = std::collections::hash_map::RandomState::new().build_hasher();
    h.write_u128(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map_or(0, |d| d.as_nanos()),
    );
    h.finish()
}
