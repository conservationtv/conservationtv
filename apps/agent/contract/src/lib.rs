//! The agent API's contract, in Rust: every operation the agent serves at each version it serves it, and the types
//! each takes and answers with. The agent's handlers take and answer with these types, and the OpenAPI bundle the agent
//! publishes (`contracts/openapi.json`) and its operation manifest are generated from the same declarations
//! (`cargo run -p ctv-agent-contract`), so what is served is what is described.
//!
//! Each type's schema comes from its serde attributes (`#[derive(Describe)]`, [`schema`]), written as the TypeScript
//! agent's contract wrote them: the response types are what its handlers' types inferred, member for member, and the
//! request types are its Zod schemas.

// The derive names this crate by its path, which inside it is `crate`.
extern crate self as ctv_agent_contract;

pub mod api;
pub mod document;
pub mod schema;
pub mod types;
pub mod validate;

pub use ctv_agent_contract_derive::Describe;
pub use schema::{Describe, Side};

/// A string type with one value, written and read as that string, and described as its `const`.
#[macro_export]
macro_rules! literal {
    ($(#[$meta:meta])* $vis:vis $name:ident = $value:literal) => {
        $(#[$meta])*
        #[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Hash)]
        $vis struct $name;

        impl $name {
            pub const VALUE: &'static str = $value;
        }

        impl ::serde::Serialize for $name {
            fn serialize<S: ::serde::Serializer>(&self, serializer: S) -> ::core::result::Result<S::Ok, S::Error> {
                serializer.serialize_str($value)
            }
        }

        impl<'de> ::serde::Deserialize<'de> for $name {
            fn deserialize<D: ::serde::Deserializer<'de>>(deserializer: D) -> ::core::result::Result<Self, D::Error> {
                let value = <::std::string::String as ::serde::Deserialize>::deserialize(deserializer)?;
                if value == $value {
                    ::core::result::Result::Ok($name)
                } else {
                    ::core::result::Result::Err(<D::Error as ::serde::de::Error>::invalid_value(
                        ::serde::de::Unexpected::Str(&value),
                        &concat!("\"", $value, "\""),
                    ))
                }
            }
        }

        impl $crate::Describe for $name {
            fn describe(_side: $crate::Side) -> $crate::schema::Value {
                $crate::schema::literal($value)
            }
        }
    };
}
