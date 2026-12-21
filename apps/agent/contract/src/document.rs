//! The agent contract's published documents, generated from [`crate::api`]: the OpenAPI release bundle, the operation
//! manifest a handshake reads, and the spec's input schema the Rust SDK reads its defaults from. Each is written as
//! `@conservationtv/versioned-api`'s `api-contracts generate` writes an API's bundle (`JSON.stringify(_, null, 2)`),
//! and laid out as it lays one out:
//!
//! - the top level describes each operation's latest version, for plain clients, and lists every version served
//!   (`x-operation-versions`);
//! - `x-operation-contracts` holds one standalone document per served version, which requires that version in its
//!   `Operation-Version` header;
//! - a JSON response's type is named in `components.schemas` after its resource (`cameras.list` → `Camera`): the type a
//!   `.get` operation answers with, or failing one the first answered with. A body of that type refers to it; another
//!   of the same resource is written inline;
//! - a stream's events whose data are named types (`Content::Events`) are listed by its response (`x-events`), and
//!   each type, with the parts named with it, is in `components.schemas` as named, referring to every other named type
//!   within it.

use indexmap::IndexMap;
use serde_json::{Map, Value, json};

use crate::api::{Content, OPERATIONS, Operation};
use crate::types::error::ErrorBody;
use crate::types::spec::SystemSpecV3;
use crate::{Describe, Side};

/// The header that selects an operation's version.
pub const OPERATION_VERSION_HEADER: &str = "Operation-Version";

/// The documents, as their files hold them.
pub struct Documents {
    /// `openapi.json`: the release bundle.
    pub bundle: String,
    /// `operations.json`: each operation's served versions.
    pub manifest: String,
    /// `inputs.json`: the responses an SDK also reads as input, by operation, as input schemas.
    pub inputs: String,
}

/// Each operation's served versions, ascending, in the order operations were first registered.
pub fn served() -> IndexMap<&'static str, Vec<u32>> {
    let mut served: IndexMap<&'static str, Vec<u32>> = IndexMap::new();
    for operation in OPERATIONS {
        served
            .entry(operation.id)
            .or_default()
            .push(operation.version);
    }
    for versions in served.values_mut() {
        versions.sort_unstable();
    }
    served
}

fn pretty(value: &Value) -> String {
    let mut text = serde_json::to_string_pretty(value).expect("a document is JSON");
    text.push('\n');
    text
}

/// The release bundle: the latest version of each operation, and every served version's own contract.
pub fn bundle() -> Value {
    let served = served();
    let mut latest: IndexMap<&'static str, &Operation> = IndexMap::new();
    for operation in OPERATIONS {
        match latest.get(operation.id) {
            Some(previous) if previous.version >= operation.version => {}
            _ => {
                latest.insert(operation.id, operation);
            }
        }
    }
    let top: Vec<&Operation> = latest.values().copied().collect();
    let mut bundle = document(&top, Some(&served));
    let contracts: Vec<Value> = OPERATIONS
        .iter()
        .map(|operation| document(&[operation], None))
        .collect();
    bundle
        .as_object_mut()
        .expect("a document is an object")
        .insert("x-operation-contracts".to_owned(), Value::Array(contracts));
    bundle
}

/// The operation manifest: each operation's served versions.
pub fn manifest() -> Value {
    json!({ "operations": served() })
}

/// The responses an SDK also reads as input, by operation: `system.spec`'s, as each key's spec is taken.
pub fn inputs() -> Value {
    json!({ "system.spec": SystemSpecV3::describe(Side::Input) })
}

/// Every document, as its file holds it.
pub fn generate() -> Documents {
    Documents {
        bundle: pretty(&bundle()),
        manifest: pretty(&manifest()),
        inputs: pretty(&inputs()),
    }
}

fn error_reference() -> Value {
    json!({ "$ref": "#/components/schemas/Error" })
}

/// One document: `operations`, with every served version listed when it is the top level (`served`), or the
/// `Operation-Version` each requires when it is one contract.
fn document(operations: &[&Operation], served: Option<&IndexMap<&'static str, Vec<u32>>>) -> Value {
    // Each JSON response's schema, by operation and response, then named after its resource where it is one.
    let mut bodies: Vec<Vec<Option<Value>>> = operations
        .iter()
        .map(|operation| {
            operation
                .responses
                .iter()
                .map(|response| match response.content {
                    Content::Json(schema) => Some(schema(Side::Output)),
                    _ => None,
                })
                .collect()
        })
        .collect();
    let resources = name_resources(operations, &mut bodies);

    let mut paths = Map::new();
    for (operation, bodies) in operations.iter().zip(bodies) {
        let mut entry = operation_object(operation, bodies, served.is_none());
        if let Some(versions) = served.and_then(|served| served.get(operation.id)) {
            entry.insert("x-operation-versions".to_owned(), json!(versions));
        }
        let item = paths
            .entry(operation.path.to_owned())
            .or_insert_with(|| Value::Object(Map::new()));
        item.as_object_mut()
            .expect("a path item is an object")
            .insert(operation.method.to_owned(), Value::Object(entry));
    }

    let mut schemas = Map::new();
    schemas.insert("Error".to_owned(), ErrorBody::describe(Side::Output));
    schemas.extend(resources);
    name_events(operations, &mut schemas);
    json!({
        "openapi": "3.1.0",
        "info": {
            "title": "Agent API",
            "description": "The conservation.tv agent API, served by the agent itself.",
            "version": "0.1.0",
        },
        "components": {
            "responses": {
                "InvalidRequest": {
                    "description": "The request is invalid",
                    "content": { "application/json": { "schema": error_reference() } },
                },
            },
            "schemas": schemas,
        },
        "paths": paths,
    })
}

/// `notes.get` → `Note`: the resource an operation is of, singular, as the SDK generators name it.
fn resource_name(id: &str) -> String {
    let parts: Vec<&str> = id.split('.').collect();
    let resource = if parts.len() >= 2 {
        parts[parts.len() - 2]
    } else {
        id
    };
    // The plurals these operations use: `cameras`, `logs`; `status` is already singular.
    let singular = if let Some(stem) = resource.strip_suffix("ies") {
        format!("{stem}y")
    } else if resource.ends_with('s') && !resource.ends_with("ss") && !resource.ends_with("us") {
        resource[..resource.len() - 1].to_owned()
    } else {
        resource.to_owned()
    };
    let mut words: Vec<String> = Vec::new();
    for c in singular.chars() {
        if !c.is_ascii_alphanumeric() {
            words.push(String::new());
        } else if c.is_ascii_uppercase() || words.is_empty() {
            words.push(c.to_string());
        } else {
            words.last_mut().expect("a word").push(c);
        }
    }
    words
        .iter()
        .filter(|word| !word.is_empty())
        .map(|word| {
            let mut chars = word.chars();
            let first = chars.next().expect("a word").to_ascii_uppercase();
            std::iter::once(first)
                .chain(chars.map(|c| c.to_ascii_lowercase()))
                .collect::<String>()
        })
        .collect()
}

/// The object a body is of: its items', when it is a list.
fn item_of(schema: &Value) -> &Value {
    match (schema.get("type"), schema.get("items")) {
        (Some(Value::String(kind)), Some(items)) if kind == "array" => items,
        _ => schema,
    }
}

/// Names each resource's object, and points every body of exactly that object (or a list of it) at it.
fn name_resources(
    operations: &[&Operation],
    bodies: &mut [Vec<Option<Value>>],
) -> Map<String, Value> {
    let mut resources: IndexMap<String, Value> = IndexMap::new();
    for (operation, bodies) in operations.iter().zip(bodies.iter()) {
        for body in bodies.iter().flatten() {
            let item = item_of(body);
            let name = resource_name(operation.id);
            let is_object = item.get("type") == Some(&Value::from("object"));
            if is_object && (!resources.contains_key(&name) || operation.id.ends_with(".get")) {
                resources.insert(name, item.clone());
            }
        }
    }
    for (operation, bodies) in operations.iter().zip(bodies.iter_mut()) {
        let name = resource_name(operation.id);
        let Some(resource) = resources.get(&name) else {
            continue;
        };
        let written = resource.to_string();
        for body in bodies.iter_mut().flatten() {
            // Compared as written, so a schema whose keys are in another order stays inline.
            let candidate = item_of(body).to_string();
            if candidate != written {
                continue;
            }
            let reference = json!({ "$ref": format!("#/components/schemas/{name}") });
            *body = if body.get("type") == Some(&Value::from("array")) {
                json!({ "type": "array", "items": reference })
            } else {
                reference
            };
        }
    }
    resources.into_iter().collect()
}

/// Names each stream's event types, after their parts, each referring to the types named before it.
fn name_events(operations: &[&Operation], named: &mut Map<String, Value>) {
    for operation in operations {
        for response in operation.responses {
            let Content::Events(events) = response.content else {
                continue;
            };
            for event in events {
                let types = event
                    .parts
                    .iter()
                    .copied()
                    .chain(std::iter::once((event.name, event.schema)));
                for (name, schema) in types {
                    let mut schema = schema(Side::Output);
                    refer(&mut schema, named);
                    named.insert(name.to_owned(), schema);
                }
            }
        }
    }
}

/// Every schema within `schema` (not itself) that is exactly one of the `named`, as written, referred to.
fn refer(schema: &mut Value, named: &Map<String, Value>) {
    let written: Vec<(&String, String)> = named
        .iter()
        .map(|(name, schema)| (name, schema.to_string()))
        .collect();
    fn within(value: &mut Value, written: &[(&String, String)]) {
        let children: Vec<&mut Value> = match value {
            Value::Object(object) => object.values_mut().collect(),
            Value::Array(items) => items.iter_mut().collect(),
            _ => return,
        };
        for child in children {
            let text = child.to_string();
            match written.iter().find(|(_, schema)| *schema == text) {
                Some((name, _)) => {
                    *child = json!({ "$ref": format!("#/components/schemas/{name}") })
                }
                None => within(child, written),
            }
        }
    }
    within(schema, &written);
}

/// A path or query parameter for each of the object's properties.
fn parameters(location: &str, object: &Value, into: &mut Vec<Value>) {
    let required: Vec<&str> = object
        .get("required")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let properties = object
        .get("properties")
        .and_then(Value::as_object)
        .into_iter()
        .flatten();
    for (name, schema) in properties {
        let mut schema = schema.clone();
        let description = schema
            .as_object_mut()
            .and_then(|schema| schema.shift_remove("description"));
        let mut parameter = Map::new();
        parameter.insert("in".to_owned(), Value::from(location));
        parameter.insert("name".to_owned(), Value::from(name.as_str()));
        parameter.insert("schema".to_owned(), schema);
        // A path parameter is always required.
        if location == "path" || required.contains(&name.as_str()) {
            parameter.insert("required".to_owned(), Value::Bool(true));
        }
        if let Some(description) = description {
            parameter.insert("description".to_owned(), description);
        }
        into.push(Value::Object(parameter));
    }
}

fn operation_object(
    operation: &Operation,
    bodies: Vec<Option<Value>>,
    contract: bool,
) -> Map<String, Value> {
    let mut entry = Map::new();
    entry.insert("operationId".to_owned(), Value::from(operation.id));
    entry.insert(
        "x-operation-version".to_owned(),
        Value::from(operation.version),
    );
    entry.insert("summary".to_owned(), Value::from(operation.summary));
    if let Some(description) = operation.description {
        entry.insert("description".to_owned(), Value::from(description));
    }

    let mut responses = Map::new();
    for (response, body) in operation.responses.iter().zip(bodies) {
        let content = match (&response.content, body) {
            (Content::Json(_), Some(schema)) => {
                Some(json!({ "application/json": { "schema": schema } }))
            }
            // A stream's events are described in prose: the contract has never named a media type for them.
            (Content::EventStream | Content::Events(_), _) => None,
            (Content::Error, _) => {
                Some(json!({ "application/json": { "schema": error_reference() } }))
            }
            _ => None,
        };
        let mut object = Map::new();
        object.insert("description".to_owned(), Value::from(response.description));
        if let Some(content) = content {
            object.insert("content".to_owned(), content);
        }
        if let Content::Events(events) = response.content {
            let events: Map<String, Value> = events
                .iter()
                .map(|event| {
                    let reference =
                        json!({ "$ref": format!("#/components/schemas/{}", event.name) });
                    (event.event.to_owned(), reference)
                })
                .collect();
            object.insert("x-events".to_owned(), Value::Object(events));
        }
        responses.insert(response.status.to_string(), Value::Object(object));
    }
    entry.insert("responses".to_owned(), Value::Object(responses));

    let mut list = Vec::new();
    if let Some(params) = operation.params {
        parameters("path", &params(Side::Input), &mut list);
    }
    if let Some(query) = operation.query {
        parameters("query", &query(Side::Input), &mut list);
    }
    if contract {
        list.push(json!({
            "in": "header",
            "name": OPERATION_VERSION_HEADER,
            "required": true,
            "description": "Selects this immutable operation contract.",
            "schema": { "type": "string", "const": operation.version.to_string() },
        }));
    }
    if !list.is_empty() {
        entry.insert("parameters".to_owned(), Value::Array(list));
    }
    if let Some(body) = operation.body {
        entry.insert(
            "requestBody".to_owned(),
            json!({
                "required": true,
                "content": { "application/json": { "schema": body(Side::Input) } },
            }),
        );
    }
    entry
}
