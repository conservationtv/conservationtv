//! JSON as JavaScript writes it, where the agent must match the TypeScript agent byte for byte: in the API's
//! responses, and in the spec revisions it reports, which TypeScript hashes from `JSON.stringify`.

/// A finite `f64` as JavaScript prints it: positional from 1e-6 up to 1e21, exponential otherwise, and never `-0`.
pub fn js_number(value: f64) -> String {
    if value == 0.0 {
        return "0".to_owned();
    }
    let magnitude = value.abs();
    if (1e-6..1e21).contains(&magnitude) {
        // Rust's `Display` is the shortest round-trip, positional, without a fraction when there is none: JavaScript's.
        return format!("{value}");
    }
    // Rust's `LowerExp` is the shortest round-trip too; JavaScript signs a positive exponent.
    let exponential = format!("{value:e}");
    match exponential.split_once('e') {
        Some((mantissa, exponent)) if !exponent.starts_with('-') => {
            format!("{mantissa}e+{exponent}")
        }
        _ => exponential,
    }
}

/// A JSON number as JavaScript writes it: integers as they are, floats as [`js_number`].
pub fn js_json_number(number: &serde_json::Number) -> String {
    if number.is_f64() {
        number
            .as_f64()
            .map(js_number)
            .unwrap_or_else(|| number.to_string())
    } else {
        number.to_string()
    }
}
