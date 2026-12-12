//! A request checked against the schema its contract describes, and turned away as the TypeScript agent's validators
//! turned it away (`@conservationtv/versioned-api/server`'s `validator`, on Hono's and Zod's): each issue
//! `path: message`, in Zod's words, in the order Zod finds them. The schema is the one the contract publishes, so what
//! a request is checked against is what its clients are told.
//!
//! It covers what the contract's request schemas use: strict objects, discriminated unions (each branch an object with
//! the same literal member), numbers with bounds, and strings with lengths.

use serde_json::{Map, Value};

/// Where an issue is: the members' names from the root, joined by dots (`command.pan`), as `getDotPath` writes them.
#[derive(Clone, Default)]
pub struct Path(Vec<String>);

impl Path {
    pub fn root() -> Self {
        Self::default()
    }

    pub fn member(&self, name: &str) -> Self {
        let mut path = self.0.clone();
        path.push(name.to_owned());
        Self(path)
    }
}

/// The issues found so far.
#[derive(Default)]
pub struct Issues(Vec<String>);

/// What Zod says it received, for a value that isn't what it expected; `None` is `undefined`, an absent member.
fn received(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

impl Issues {
    pub fn push(&mut self, at: &Path, message: impl Into<String>) {
        let message = message.into();
        if at.0.is_empty() {
            self.0.push(message);
        } else {
            self.0.push(format!("{}: {message}", at.0.join(".")));
        }
    }

    pub fn expected(&mut self, at: &Path, expected: &str, value: Option<&Value>) {
        self.push(
            at,
            format!(
                "Invalid input: expected {expected}, received {}",
                received(value)
            ),
        );
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    /// Every issue, joined as one description.
    pub fn describe(&self) -> String {
        self.0.join("; ")
    }

    /// A strict object's members it doesn't know, in the order they came.
    fn unrecognized(&mut self, at: &Path, object: &Map<String, Value>, known: &Map<String, Value>) {
        let unknown: Vec<String> = object
            .keys()
            .filter(|key| !known.contains_key(key.as_str()))
            .map(|key| Value::String(key.clone()).to_string())
            .collect();
        match unknown.len() {
            0 => {}
            1 => self.push(at, format!("Unrecognized key: {}", unknown[0])),
            _ => self.push(at, format!("Unrecognized keys: {}", unknown.join(", "))),
        }
    }
}

/// A number as JavaScript prints it in a message: whole numbers without a fraction.
fn bound(value: &Value) -> String {
    match value.as_f64() {
        Some(number) if number.fract() == 0.0 && number.abs() < 1e21 => format!("{number:.0}"),
        _ => value.to_string(),
    }
}

/// `value`, checked against `schema`, at `at`: its issues added to `issues`.
pub fn check(schema: &Value, value: Option<&Value>, at: &Path, issues: &mut Issues) {
    let branches = schema
        .get("oneOf")
        .or_else(|| schema.get("anyOf"))
        .and_then(Value::as_array);
    if let Some(branches) = branches {
        union(branches, value, at, issues);
        return;
    }
    match schema.get("type").and_then(Value::as_str) {
        Some("object") => object(schema, value, at, issues),
        Some("number" | "integer") => number(schema, value, at, issues),
        Some("string") => string(schema, value, at, issues),
        _ => {}
    }
}

/// A union whose branches are told apart by one literal member: the branch it names, or an issue naming them all.
fn union(branches: &[Value], value: Option<&Value>, at: &Path, issues: &mut Issues) {
    let Some(object) = value.and_then(Value::as_object) else {
        issues.expected(at, "object", value);
        return;
    };
    let literal = |branch: &Value, key: &str| {
        branch
            .get("properties")?
            .get(key)?
            .get("const")?
            .as_str()
            .map(str::to_owned)
    };
    let first = branches.first().and_then(|branch| branch.get("properties"));
    let discriminator = first
        .and_then(Value::as_object)
        .into_iter()
        .flat_map(|properties| properties.keys())
        .find(|key| branches.iter().all(|branch| literal(branch, key).is_some()))
        .expect("a request union is discriminated by a literal member");
    let given = object.get(discriminator).and_then(Value::as_str);
    let chosen = branches
        .iter()
        .find(|branch| given.is_some() && literal(branch, discriminator).as_deref() == given);
    match chosen {
        Some(branch) => check(branch, value, at, issues),
        None => {
            let expected: Vec<String> = branches
                .iter()
                .filter_map(|branch| literal(branch, discriminator))
                .map(|name| format!("'{name}'"))
                .collect();
            issues.push(
                &at.member(discriminator),
                format!(
                    "Invalid discriminator value. Expected {}",
                    expected.join(" | ")
                ),
            );
        }
    }
}

fn object(schema: &Value, value: Option<&Value>, at: &Path, issues: &mut Issues) {
    let Some(object) = value.and_then(Value::as_object) else {
        issues.expected(at, "object", value);
        return;
    };
    let empty = Map::new();
    let properties = schema
        .get("properties")
        .and_then(Value::as_object)
        .unwrap_or(&empty);
    let required: Vec<&str> = schema
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    for (name, property) in properties {
        let member = object.get(name);
        if member.is_none() && !required.contains(&name.as_str()) {
            continue;
        }
        check(property, member, &at.member(name), issues);
    }
    if schema.get("additionalProperties") == Some(&Value::Bool(false)) {
        issues.unrecognized(at, object, properties);
    }
}

fn number(schema: &Value, value: Option<&Value>, at: &Path, issues: &mut Issues) {
    let Some(number) = value.and_then(Value::as_f64) else {
        issues.expected(at, "number", value);
        return;
    };
    let limit = |keyword: &str| {
        schema
            .get(keyword)
            .and_then(|limit| Some((limit.as_f64()?, bound(limit))))
    };
    if let Some((minimum, written)) = limit("minimum")
        && number < minimum
    {
        issues.push(at, format!("Too small: expected number to be >={written}"));
    }
    if let Some((minimum, written)) = limit("exclusiveMinimum")
        && number <= minimum
    {
        issues.push(at, format!("Too small: expected number to be >{written}"));
    }
    if let Some((maximum, written)) = limit("maximum")
        && number > maximum
    {
        issues.push(at, format!("Too big: expected number to be <={written}"));
    }
}

fn string(schema: &Value, value: Option<&Value>, at: &Path, issues: &mut Issues) {
    let Some(text) = value.and_then(Value::as_str) else {
        issues.expected(at, "string", value);
        return;
    };
    // As JavaScript counts a string's length: in UTF-16 code units.
    let length = text.encode_utf16().count() as u64;
    if let Some(minimum) = schema.get("minLength").and_then(Value::as_u64)
        && length < minimum
    {
        issues.push(
            at,
            format!("Too small: expected string to have >={minimum} characters"),
        );
    }
    if let Some(maximum) = schema.get("maxLength").and_then(Value::as_u64)
        && length > maximum
    {
        issues.push(
            at,
            format!("Too big: expected string to have <={maximum} characters"),
        );
    }
}
