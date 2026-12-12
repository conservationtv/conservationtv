//! Boolean literals (`z.literal(true)`), which generated types use where a contract fixes a boolean: a value of the
//! other one doesn't deserialize, so an untagged union whose branches differ by one (`live: false` or `live: true`)
//! takes the branch the value is.

use serde::de::{Deserializer, Error as _, Unexpected};
use serde::ser::Serializer;
use serde::{Deserialize, Serialize};

macro_rules! literal {
    ($name:ident, $value:literal) => {
        #[doc = concat!("`", stringify!($value), "`, and only that.")]
        #[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Hash, PartialOrd, Ord)]
        pub struct $name;

        impl $name {
            pub const VALUE: bool = $value;
        }

        impl From<$name> for bool {
            fn from(_: $name) -> bool {
                $value
            }
        }

        impl Serialize for $name {
            fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
                serializer.serialize_bool($value)
            }
        }

        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
                match bool::deserialize(deserializer)? {
                    $value => Ok($name),
                    other => Err(D::Error::invalid_value(
                        Unexpected::Bool(other),
                        &stringify!($value),
                    )),
                }
            }
        }
    };
}

literal!(True, true);
literal!(False, false);
