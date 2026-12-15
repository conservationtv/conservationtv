//! A minimal ONVIF device service at `/onvif/device_service`, so the XAddr WS-Discovery hands
//! out answers the first calls a discovery tool makes: GetDeviceInformation,
//! GetSystemDateAndTime, GetScopes, GetServices and GetNetworkProtocols. Like the rest, they
//! answer without credentials. Anything else is an `ActionNotSupported`
//! fault: the simulator speaks VAPIX, not ONVIF media or PTZ.
use crate::discovery::{scopes, xml};
use crate::server::App;
use axum::{
    body::Bytes,
    extract::State,
    http::{StatusCode, header},
    response::{IntoResponse, Response},
};

fn soap(status: StatusCode, body: String) -> Response {
    let envelope = format!(
        r#"<?xml version="1.0" encoding="UTF-8"?><SOAP-ENV:Envelope xmlns:SOAP-ENV="http://www.w3.org/2003/05/soap-envelope" xmlns:tds="http://www.onvif.org/ver10/device/wsdl" xmlns:tt="http://www.onvif.org/ver10/schema" xmlns:ter="http://www.onvif.org/ver10/error"><SOAP-ENV:Body>{body}</SOAP-ENV:Body></SOAP-ENV:Envelope>"#
    );
    (
        status,
        [(header::CONTENT_TYPE, "application/soap+xml; charset=utf-8")],
        envelope,
    )
        .into_response()
}

/// The operation a SOAP request body asks for: the first element inside `Body`.
fn operation(text: &str) -> Option<String> {
    let body = text.split_once("Body")?.1;
    let body = body.split_once('>')?.1;
    let start = body.find('<')?;
    let tag = body[start + 1..]
        .split(|c: char| c.is_whitespace() || c == '>' || c == '/')
        .next()?;
    Some(tag.rsplit(':').next()?.to_owned())
}

pub(crate) async fn device_service(State(app): State<App>, body: Bytes) -> Response {
    let text = String::from_utf8_lossy(&body);
    let d = app.shared.device();
    match operation(&text).as_deref() {
        Some("GetDeviceInformation") => soap(
            StatusCode::OK,
            format!(
                "<tds:GetDeviceInformationResponse><tds:Manufacturer>AXIS</tds:Manufacturer><tds:Model>{product}</tds:Model><tds:FirmwareVersion>simulator</tds:FirmwareVersion><tds:SerialNumber>{serial}</tds:SerialNumber><tds:HardwareId>{product}</tds:HardwareId></tds:GetDeviceInformationResponse>",
                product = xml(&d.product),
                serial = d.serial
            ),
        ),
        Some("GetSystemDateAndTime") => {
            let now = std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map_or(0, |t| t.as_secs()) as i64;
            let (days, secs) = (now.div_euclid(86_400), now.rem_euclid(86_400));
            let (y, m, dd) = civil(days);
            soap(
                StatusCode::OK,
                format!(
                    "<tds:GetSystemDateAndTimeResponse><tds:SystemDateAndTime><tt:DateTimeType>NTP</tt:DateTimeType><tt:DaylightSavings>false</tt:DaylightSavings><tt:TimeZone><tt:TZ>UTC0</tt:TZ></tt:TimeZone><tt:UTCDateTime><tt:Time><tt:Hour>{}</tt:Hour><tt:Minute>{}</tt:Minute><tt:Second>{}</tt:Second></tt:Time><tt:Date><tt:Year>{y}</tt:Year><tt:Month>{m}</tt:Month><tt:Day>{dd}</tt:Day></tt:Date></tt:UTCDateTime></tds:SystemDateAndTime></tds:GetSystemDateAndTimeResponse>",
                    secs / 3600,
                    secs % 3600 / 60,
                    secs % 60
                ),
            )
        }
        Some("GetScopes") => {
            let items: String = scopes(&d)
                .split(' ')
                .map(|s| format!("<tds:Scopes><tt:ScopeDef>Fixed</tt:ScopeDef><tt:ScopeItem>{}</tt:ScopeItem></tds:Scopes>", xml(s)))
                .collect();
            soap(StatusCode::OK, format!("<tds:GetScopesResponse>{items}</tds:GetScopesResponse>"))
        }
        Some("GetServices") => soap(
            StatusCode::OK,
            "<tds:GetServicesResponse><tds:Service><tds:Namespace>http://www.onvif.org/ver10/device/wsdl</tds:Namespace><tds:XAddr>/onvif/device_service</tds:XAddr><tds:Version><tt:Major>2</tt:Major><tt:Minor>0</tt:Minor></tds:Version></tds:Service></tds:GetServicesResponse>".into(),
        ),
        // HTTP and RTSP, on the ports this camera listens on; the simulator serves no HTTPS.
        Some("GetNetworkProtocols") => {
            // RTSP's own port when an external server streams, as `Network.RTSP.Port` reports it.
            let rtsp_port = app.shared.rtsp_port.get().copied().unwrap_or(554);
            let items: String = [("HTTP", d.http_port), ("RTSP", rtsp_port)]
                .iter()
                .map(|(name, port)| format!("<tds:NetworkProtocols><tt:Name>{name}</tt:Name><tt:Enabled>true</tt:Enabled><tt:Port>{port}</tt:Port></tds:NetworkProtocols>"))
                .collect();
            soap(StatusCode::OK, format!("<tds:GetNetworkProtocolsResponse>{items}</tds:GetNetworkProtocolsResponse>"))
        }
        other => soap(
                StatusCode::BAD_REQUEST,
                format!(
                    "<SOAP-ENV:Fault><SOAP-ENV:Code><SOAP-ENV:Value>SOAP-ENV:Sender</SOAP-ENV:Value><SOAP-ENV:Subcode><SOAP-ENV:Value>ter:ActionNotSupported</SOAP-ENV:Value></SOAP-ENV:Subcode></SOAP-ENV:Code><SOAP-ENV:Reason><SOAP-ENV:Text xml:lang=\"en\">{} is not supported by this simulator; it implements VAPIX</SOAP-ENV:Text></SOAP-ENV:Reason></SOAP-ENV:Fault>",
                xml(other.unwrap_or("This request"))
            ),
        ),
    }
}

/// Year, month and day of a day count since 1970-01-01 (Howard Hinnant's civil_from_days).
fn civil(days: i64) -> (i64, i64, i64) {
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z - era * 146_097;
    let yoe = (doe - doe / 1460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    (yoe + era * 400 + i64::from(m <= 2), m, d)
}
