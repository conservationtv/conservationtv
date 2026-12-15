//! Reading elements out of the small XML documents devices answer with (a UPnP description, a WS-Discovery match, an
//! ONVIF response), by their local name: a namespace prefix, whatever it is, is ignored.

/// The raw content of each element named `name`, in order: its children's markup included.
pub fn contents<'a>(xml: &'a str, name: &'a str) -> impl Iterator<Item = &'a str> + 'a {
    let mut rest = xml;
    std::iter::from_fn(move || {
        while let Some(open) = rest.find('<') {
            let after = &rest[open + 1..];
            let end = after.find('>')?;
            let tag = &after[..end];
            rest = &after[end + 1..];
            if tag.starts_with(['/', '?', '!']) || tag.ends_with('/') {
                continue;
            }
            let qualified = tag.split(char::is_whitespace).next().unwrap_or_default();
            let local = qualified.rsplit(':').next().unwrap_or(qualified);
            if local != name {
                continue;
            }
            let close = format!("</{qualified}>");
            let length = rest.find(&close)?;
            let content = &rest[..length];
            rest = &rest[length + close.len()..];
            return Some(content);
        }
        None
    })
}

/// The text of the first element named `name`, trimmed and unescaped; `None` when there is none.
pub fn text_of(xml: &str, name: &str) -> Option<String> {
    contents(xml, name)
        .next()
        .map(|content| unescape(content.trim()))
}

/// XML's predefined entities and character references, as their characters.
fn unescape(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(amp) = rest.find('&') {
        out.push_str(&rest[..amp]);
        let after = &rest[amp + 1..];
        let Some(semi) = after.find(';') else {
            out.push_str(&rest[amp..]);
            return out;
        };
        let entity = &after[..semi];
        let resolved = match entity {
            "amp" => Some('&'),
            "lt" => Some('<'),
            "gt" => Some('>'),
            "quot" => Some('"'),
            "apos" => Some('\''),
            _ => entity
                .strip_prefix("#x")
                .or_else(|| entity.strip_prefix("#X"))
                .and_then(|hex| u32::from_str_radix(hex, 16).ok())
                .or_else(|| entity.strip_prefix('#').and_then(|dec| dec.parse().ok()))
                .and_then(char::from_u32),
        };
        match resolved {
            Some(c) => out.push(c),
            None => {
                out.push('&');
                out.push_str(entity);
                out.push(';');
            }
        }
        rest = &after[semi + 1..];
    }
    out.push_str(rest);
    out
}
