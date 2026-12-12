//! What the agent API reads a request's body and query from, as Hono reads them before its validators check them
//! (`@conservationtv/versioned-api/server`'s `validator`): the checks themselves are the contract's
//! (`ctv_agent_contract::validate`), in Zod's words.

use http::{HeaderMap, header};
use serde_json::{Map, Value};

use super::errors::ApiError;

/// Whether a `Content-Type` is JSON, as Hono's validator decides: `application/json` or `application/…+json`, with
/// only `; name=value` parameters after it.
fn is_json(content_type: &str) -> bool {
    let (essence, parameters) = match content_type.find(';') {
        Some(semicolon) => content_type.split_at(semicolon),
        None => (content_type, ""),
    };
    let essence = essence.to_ascii_lowercase();
    let Some(subtype) = essence.strip_prefix("application/") else {
        return false;
    };
    let json = subtype == "json"
        || subtype.strip_suffix("+json").is_some_and(|suffix| {
            !suffix.is_empty()
                && suffix
                    .chars()
                    .all(|c| c.is_ascii_lowercase() || c == '-' || c == '.')
        });
    if !json {
        return false;
    }
    if parameters.is_empty() {
        return true;
    }
    // Each `;` starts a parameter: whitespace, a name, `=`, and a value without `;`.
    parameters[1..].split(';').all(|parameter| {
        let parameter = parameter.trim_start();
        let Some((name, value)) = parameter.split_once('=') else {
            return false;
        };
        !name.is_empty()
            && name.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
            && !value.is_empty()
    })
}

/// A JSON body as Hono's `json` validator reads it: `{}` when it is not sent as JSON, and the text parsed when it is,
/// refused as malformed when it isn't JSON.
pub fn json_body(headers: &HeaderMap, body: &[u8]) -> Result<Value, ApiError> {
    let content_type = headers
        .get(header::CONTENT_TYPE)
        .and_then(|value| value.to_str().ok());
    if !content_type.is_some_and(is_json) {
        return Ok(Value::Object(Map::new()));
    }
    // Decoded as `Request.text()` decodes it: UTF-8, any byte-order mark dropped.
    let text = String::from_utf8_lossy(body);
    let text = text.strip_prefix('\u{feff}').unwrap_or(&text);
    serde_json::from_str(text)
        .map_err(|_| ApiError::invalid_request("Malformed JSON in request body"))
}

/// A query's parameters as Hono's validator reads them: each name once, with one value, or every value when the name
/// is repeated.
pub enum QueryValue {
    One(String),
    Many(Vec<String>),
}

/// The query's parameters, by name, in the order they first came.
pub fn query(raw: Option<&str>) -> Vec<(String, QueryValue)> {
    let mut parameters: Vec<(String, QueryValue)> = Vec::new();
    for (name, value) in url::form_urlencoded::parse(raw.unwrap_or_default().as_bytes()) {
        let value = value.into_owned();
        match parameters.iter_mut().find(|(seen, _)| *seen == name) {
            Some((_, QueryValue::One(first))) => {
                let first = std::mem::take(first);
                let index = parameters
                    .iter()
                    .position(|(seen, _)| *seen == name)
                    .expect("found above");
                parameters[index].1 = QueryValue::Many(vec![first, value]);
            }
            Some((_, QueryValue::Many(values))) => values.push(value),
            None => parameters.push((name.into_owned(), QueryValue::One(value))),
        }
    }
    parameters
}

/// A string as JavaScript's `Number()` reads it: `NaN` for what isn't a number.
pub fn js_number_of(text: &str) -> f64 {
    let text = text.trim_matches(|c: char| c.is_whitespace() || c == '\u{feff}');
    if text.is_empty() {
        return 0.0;
    }
    match text {
        "Infinity" | "+Infinity" => return f64::INFINITY,
        "-Infinity" => return f64::NEG_INFINITY,
        _ => {}
    }
    for (prefix, radix) in [
        ("0x", 16),
        ("0X", 16),
        ("0o", 8),
        ("0O", 8),
        ("0b", 2),
        ("0B", 2),
    ] {
        if let Some(digits) = text.strip_prefix(prefix) {
            if digits.is_empty() || !digits.chars().all(|c| c.is_digit(radix)) {
                return f64::NAN;
            }
            return digits.chars().fold(0.0, |number, digit| {
                number * f64::from(radix) + f64::from(digit.to_digit(radix).expect("a digit"))
            });
        }
    }
    // A decimal literal: a sign, digits with perhaps a point (at least one digit), perhaps an exponent.
    let unsigned = text.strip_prefix(['+', '-']).unwrap_or(text);
    let (mantissa, exponent) = match unsigned.find(['e', 'E']) {
        Some(e) => (&unsigned[..e], Some(&unsigned[e + 1..])),
        None => (unsigned, None),
    };
    let (whole, fraction) = mantissa.split_once('.').unwrap_or((mantissa, ""));
    let digits = |part: &str| part.chars().all(|c| c.is_ascii_digit());
    let mantissa_ok =
        digits(whole) && digits(fraction) && !(whole.is_empty() && fraction.is_empty());
    let exponent_ok = exponent.is_none_or(|exponent| {
        let exponent = exponent.strip_prefix(['+', '-']).unwrap_or(exponent);
        !exponent.is_empty() && digits(exponent)
    });
    if !(mantissa_ok && exponent_ok) {
        return f64::NAN;
    }
    text.parse().unwrap_or(f64::NAN)
}

/// What zod says it received of a number it can't take: `NaN`, `Infinity` or `-Infinity`.
pub fn non_finite(number: f64) -> &'static str {
    if number.is_nan() {
        "NaN"
    } else if number > 0.0 {
        "Infinity"
    } else {
        "-Infinity"
    }
}
