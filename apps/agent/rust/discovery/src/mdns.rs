//! Bonjour: browsing for `_axis-video._tcp`, which every Axis camera advertises. Its instance name is the camera's
//! friendly name (`AXIS M3045-V - ACCC8E123456`, its model and its MAC address unless renamed), and its TXT record
//! carries its MAC address (`macaddress`), which is also its serial number.

use std::time::Duration;

use mdns_sd::{ServiceDaemon, ServiceEvent, instance_name_unescaped};

use crate::{Sighting, web_url_of};

const AXIS_VIDEO: &str = "_axis-video._tcp.local.";

/// What browsing for `_axis-video._tcp` hears within `within`.
pub async fn browse(within: Duration) -> Vec<Sighting> {
    let daemon = match ServiceDaemon::new() {
        Ok(daemon) => daemon,
        Err(error) => {
            tracing::warn!(%error, "Couldn't browse Bonjour");
            return Vec::new();
        }
    };
    let mut found = Vec::new();
    match daemon.browse(AXIS_VIDEO) {
        Ok(events) => {
            let deadline = tokio::time::Instant::now() + within;
            while let Ok(Ok(event)) = tokio::time::timeout_at(deadline, events.recv_async()).await {
                if let ServiceEvent::ServiceResolved(service) = event {
                    let name = instance_name_unescaped(service.get_fullname());
                    let mac = service
                        .get_property_val_str("macaddress")
                        .map(str::to_owned);
                    // Its model, when it still has the name it came with: the model, then its MAC address.
                    let model = mac.as_deref().and_then(|mac| {
                        name.strip_suffix(mac)
                            .and_then(|rest| rest.strip_suffix(" - "))
                            .map(str::to_owned)
                    });
                    let hostname = service.get_hostname().trim_end_matches('.').to_owned();
                    let port = service.get_port();
                    for address in service.get_addresses_v4() {
                        found.push(Sighting {
                            address: Some(address),
                            web_url: Some(web_url_of(address, Some(port))),
                            hostname: (!hostname.is_empty()).then(|| hostname.clone()),
                            name: Some(name.clone()),
                            model: model.clone(),
                            serial_number: mac.clone(),
                            rtsp_port: None,
                        });
                    }
                }
            }
        }
        Err(error) => tracing::warn!(%error, "Couldn't browse Bonjour"),
    }
    if let Err(error) = daemon.shutdown() {
        tracing::debug!(%error, "Couldn't stop browsing Bonjour");
    }
    found
}
