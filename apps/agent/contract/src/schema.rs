//! The JSON Schema of a contract type, as the TypeScript agent's contract wrote it: the subset its inferred response
//! types and Zod request schemas used. Objects list their properties in the order they are declared (serialized), and
//! leave out `required` when nothing is.

use std::collections::BTreeMap;

use indexmap::IndexMap;
use serde::Serialize;
pub use serde_json::{Map, Value};

/// Which side of a type is described. They differ only in defaults: on the input side, a member with a default may be
/// left out and says what it defaults to, as Zod's input schemas do; on the output side it is always written.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Side {
    Output,
    Input,
}

/// A type the contract describes.
pub trait Describe {
    fn describe(side: Side) -> Value;
}

fn typed(name: &str) -> Value {
    let mut schema = Map::new();
    schema.insert("type".to_owned(), Value::from(name));
    Value::Object(schema)
}

/// `{ type: "string", const: value }`.
pub fn literal(value: &str) -> Value {
    let mut schema = Map::new();
    schema.insert("type".to_owned(), Value::from("string"));
    schema.insert("const".to_owned(), Value::from(value));
    Value::Object(schema)
}

/// A string that is one of `names`, in their order.
pub fn string_enum(names: &[&str]) -> Value {
    let mut schema = Map::new();
    schema.insert("type".to_owned(), Value::from("string"));
    schema.insert(
        "enum".to_owned(),
        Value::Array(names.iter().map(|name| Value::from(*name)).collect()),
    );
    Value::Object(schema)
}

/// Any of `branches` (`anyOf`), or exactly one (`oneOf`).
pub fn union(branches: Vec<Value>, one_of: bool) -> Value {
    let mut schema = Map::new();
    let keyword = if one_of { "oneOf" } else { "anyOf" };
    schema.insert(keyword.to_owned(), Value::Array(branches));
    Value::Object(schema)
}

/// A default as the contract writes it.
pub fn default_of(value: &impl Serialize) -> Value {
    serde_json::to_value(value).expect("a contract default is JSON")
}

/// An object's schema, built a property at a time.
pub struct Object {
    side: Side,
    properties: Map<String, Value>,
    required: Vec<Value>,
}

impl Object {
    pub fn new(side: Side) -> Self {
        Self {
            side,
            properties: Map::new(),
            required: Vec::new(),
        }
    }

    /// A property: its schema with `keywords` added, required unless `optional` or, on the input side, defaulted.
    pub fn property(
        &mut self,
        name: &str,
        mut schema: Value,
        keywords: &[(&str, Value)],
        optional: bool,
        default: Option<Value>,
    ) {
        let object = schema
            .as_object_mut()
            .expect("a property's schema is an object");
        for (keyword, value) in keywords {
            object.insert((*keyword).to_owned(), value.clone());
        }
        let defaulted = match default {
            Some(default) if self.side == Side::Input => {
                object.insert("default".to_owned(), default);
                true
            }
            _ => false,
        };
        if !optional && !defaulted {
            self.required.push(Value::from(name));
        }
        self.properties.insert(name.to_owned(), schema);
    }

    /// The object's schema; `strict` refuses members it doesn't name.
    pub fn finish(self, strict: bool) -> Value {
        let mut schema = Map::new();
        schema.insert("type".to_owned(), Value::from("object"));
        schema.insert("properties".to_owned(), Value::Object(self.properties));
        if !self.required.is_empty() {
            schema.insert("required".to_owned(), Value::Array(self.required));
        }
        if strict {
            schema.insert("additionalProperties".to_owned(), Value::Bool(false));
        }
        Value::Object(schema)
    }
}

impl Describe for String {
    fn describe(_side: Side) -> Value {
        typed("string")
    }
}

/// Every number is a JavaScript number, as the TypeScript agent wrote it.
impl Describe for f64 {
    fn describe(_side: Side) -> Value {
        typed("number")
    }
}

/// A whole number, where the contract says one: a query's.
impl Describe for u64 {
    fn describe(_side: Side) -> Value {
        typed("integer")
    }
}

impl Describe for bool {
    fn describe(_side: Side) -> Value {
        typed("boolean")
    }
}

impl<T: Describe> Describe for Vec<T> {
    fn describe(side: Side) -> Value {
        let mut schema = Map::new();
        schema.insert("type".to_owned(), Value::from("array"));
        schema.insert("items".to_owned(), T::describe(side));
        Value::Object(schema)
    }
}

/// A required member that may be null; an optional one is described as `T` itself (`skip_serializing_if`).
impl<T: Describe> Describe for Option<T> {
    fn describe(side: Side) -> Value {
        union(vec![T::describe(side), typed("null")], false)
    }
}

fn map_of(values: Value) -> Value {
    let mut schema = Map::new();
    schema.insert("type".to_owned(), Value::from("object"));
    schema.insert("additionalProperties".to_owned(), values);
    Value::Object(schema)
}

/// A record by string keys, in the order they were added.
impl<T: Describe> Describe for IndexMap<String, T> {
    fn describe(side: Side) -> Value {
        map_of(T::describe(side))
    }
}

impl<T: Describe> Describe for BTreeMap<String, T> {
    fn describe(side: Side) -> Value {
        map_of(T::describe(side))
    }
}
