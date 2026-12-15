//! JSON as the TypeScript agent writes it (`JSON.stringify`): compact, members in the order they were inserted, and
//! numbers as JavaScript prints them. serde_json writes a whole `f64` with a fraction (`1.0`) and an exponent without a
//! sign (`1e21`); JavaScript writes `1` and `1e+21`, and every number in the agent's statuses is a JavaScript number,
//! so each is written as JavaScript would.

use std::io;

use serde::Serialize;
use serde_json::ser::{Formatter, Serializer};

/// Writes floats as `Number.prototype.toString` does; everything else as `Formatter`'s defaults, which are compact.
struct JsFormatter;

pub use ctv_agent_core::json::js_number;

impl Formatter for JsFormatter {
    fn write_f64<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f64) -> io::Result<()> {
        if !value.is_finite() {
            // As `JSON.stringify` writes NaN and the infinities.
            return writer.write_all(b"null");
        }
        writer.write_all(js_number(value).as_bytes())
    }

    fn write_f32<W: ?Sized + io::Write>(&mut self, writer: &mut W, value: f32) -> io::Result<()> {
        self.write_f64(writer, f64::from(value))
    }
}

/// `value` as `JSON.stringify` would write it.
pub fn to_string(value: &impl Serialize) -> String {
    let mut bytes = Vec::with_capacity(256);
    let mut serializer = Serializer::with_formatter(&mut bytes, JsFormatter);
    if let Err(error) = value.serialize(&mut serializer) {
        tracing::error!(error = %error, "A response couldn't be written as JSON");
        return "null".to_owned();
    }
    // serde_json writes only UTF-8.
    String::from_utf8(bytes).unwrap_or_else(|_| "null".to_owned())
}
