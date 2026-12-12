//! What typify's output loses of the schemas it was given, put back.
//!
//! - **Field order.** typify sorts a struct's fields by name, and serde writes them in field order, where JavaScript
//!   writes an object's keys in the order its Zod shape declares them. Each struct (and struct variant) is matched to
//!   the schema it was made from by its keys, its wire names (with its tag, for an internally tagged variant), and its
//!   fields are put in that schema's property order. Where schemas of different orders have the same keys, the one the
//!   Normalizer expected typify to give the struct's name is taken. A struct whose keys match no schema, or whose name
//!   doesn't settle which, fails the generation rather than being written in either order.
//! - **Defaults are written.** typify skips serializing a property whose default is its type's own (`[]`, `{}`,
//!   `null`) when it holds that. Zod's output always has it, so a property with a `default` always is serialized; the
//!   default only applies when deserializing.

use crate::contract::Result;
use crate::names::pascal;
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};
use syn::punctuated::Punctuated;
use syn::{Field, Fields, FieldsNamed, Item, Meta, Token};

/// One object schema's properties: their order, and which have a default.
#[derive(Debug, Clone, PartialEq)]
struct Shape {
    order: Vec<String>,
    defaults: BTreeSet<String>,
}

/// A shape, and the names the schemas of that shape are expected to be given.
#[derive(Debug)]
struct Candidate {
    shape: Shape,
    names: BTreeSet<String>,
}

/// Every object schema typify was given, by its property names.
#[derive(Debug, Default)]
pub struct Shapes(BTreeMap<BTreeSet<String>, Vec<Candidate>>);

impl Shapes {
    /// Records an object schema's `properties` (which must be in order: `serde_json`'s `preserve_order`), and `name`,
    /// roughly what typify will call its type.
    pub fn record(&mut self, properties: &serde_json::Map<String, Value>, name: Option<&str>) {
        let shape = Shape {
            order: properties.keys().cloned().collect(),
            defaults: properties
                .iter()
                .filter(|(_, property)| property.get("default").is_some())
                .map(|(name, _)| name.clone())
                .collect(),
        };
        let candidates = self
            .0
            .entry(shape.order.iter().cloned().collect())
            .or_default();
        let index = match candidates
            .iter()
            .position(|candidate| candidate.shape == shape)
        {
            Some(index) => index,
            None => {
                candidates.push(Candidate {
                    shape,
                    names: BTreeSet::new(),
                });
                candidates.len() - 1
            }
        };
        candidates[index].names.extend(name.map(pascal));
    }

    /// `items` (typify's output), with every struct's fields in their schema's order.
    pub fn apply(&self, items: &mut [Item]) -> Result<()> {
        for item in items {
            match item {
                Item::Struct(item) => {
                    if let Fields::Named(fields) = &mut item.fields {
                        let name = item.ident.to_string();
                        self.arrange(&name, &[&name], None, fields)?;
                    }
                }
                Item::Enum(item) => {
                    let tag = serde_metas(&item.attrs)?
                        .into_iter()
                        .find_map(|meta| string_value(&meta, "tag"));
                    for variant in &mut item.variants {
                        if let Fields::Named(fields) = &mut variant.fields {
                            let what = format!("{}::{}", item.ident, variant.ident);
                            // A tagged variant's schema is named after its enum; an untagged one's after its variant.
                            let names = [
                                item.ident.to_string(),
                                format!("{}{}", item.ident, variant.ident),
                            ];
                            let names = [names[0].as_str(), names[1].as_str()];
                            self.arrange(&what, &names, tag.as_deref(), fields)?;
                        }
                    }
                }
                Item::Mod(item) => {
                    if let Some((_, items)) = &mut item.content {
                        self.apply(items)?;
                    }
                }
                _ => {}
            }
        }
        Ok(())
    }

    /// `what`'s fields in the order of the schema it was made from: the one with its keys, or where schemas of
    /// different shapes have them, the one of those expected to be given one of `names`.
    fn arrange(
        &self,
        what: &str,
        names: &[&str],
        tag: Option<&str>,
        fields: &mut FieldsNamed,
    ) -> Result<()> {
        let mut keyed = Vec::new();
        // typify's flattened `extra` (a map of the properties not named) stays last.
        let mut flattened = Vec::new();
        for field in std::mem::take(&mut fields.named) {
            if is_flattened(&field)? {
                flattened.push(field);
            } else {
                keyed.push((wire_name(&field)?, field));
            }
        }
        if keyed.is_empty() {
            fields.named = flattened.into_iter().collect();
            return Ok(());
        }
        let mut keys: BTreeSet<String> = keyed.iter().map(|(name, _)| name.clone()).collect();
        keys.extend(tag.map(str::to_owned));
        let Some(candidates) = self.0.get(&keys) else {
            let keys: Vec<&str> = keys.iter().map(String::as_str).collect();
            return Err(format!("{what}: no schema has its keys {keys:?}"));
        };
        let shape = match candidates.as_slice() {
            [candidate] => &candidate.shape,
            _ => {
                let named: Vec<&Candidate> = candidates
                    .iter()
                    .filter(|candidate| names.iter().any(|name| candidate.names.contains(*name)))
                    .collect();
                match named.as_slice() {
                    [candidate] => &candidate.shape,
                    _ => {
                        let shapes: Vec<String> = candidates
                            .iter()
                            .map(|candidate| {
                                let names: Vec<&str> =
                                    candidate.names.iter().map(String::as_str).collect();
                                format!("{} as {names:?}", candidate.shape.order.join(", "))
                            })
                            .collect();
                        return Err(format!(
                            "{what}: schemas with its keys differ in their order or defaults, and their names don't tell which it is: [{}]",
                            shapes.join("] [")
                        ));
                    }
                }
            }
        };
        let mut ordered = Vec::with_capacity(keyed.len() + flattened.len());
        for name in &shape.order {
            if Some(name.as_str()) == tag {
                continue;
            }
            let index = keyed
                .iter()
                .position(|(key, _)| key == name)
                .ok_or_else(|| format!("{what}: no field for {name}"))?;
            let (_, mut field) = keyed.swap_remove(index);
            if shape.defaults.contains(name) {
                write_always(&mut field)?;
            }
            ordered.push(field);
        }
        ordered.extend(flattened);
        fields.named = ordered.into_iter().collect();
        Ok(())
    }
}

fn is_serde(attribute: &syn::Attribute) -> bool {
    attribute.path().is_ident("serde")
}

fn parse_serde(attribute: &syn::Attribute) -> Result<Punctuated<Meta, Token![,]>> {
    attribute
        .parse_args_with(Punctuated::<Meta, Token![,]>::parse_terminated)
        .map_err(|error| format!("typify's serde attribute: {error}"))
}

fn serde_metas(attributes: &[syn::Attribute]) -> Result<Vec<Meta>> {
    let mut metas = Vec::new();
    for attribute in attributes.iter().filter(|attribute| is_serde(attribute)) {
        metas.extend(parse_serde(attribute)?);
    }
    Ok(metas)
}

/// `name = "value"`'s value.
fn string_value(meta: &Meta, name: &str) -> Option<String> {
    let Meta::NameValue(pair) = meta else {
        return None;
    };
    if !pair.path.is_ident(name) {
        return None;
    }
    match &pair.value {
        syn::Expr::Lit(syn::ExprLit {
            lit: syn::Lit::Str(value),
            ..
        }) => Some(value.value()),
        _ => None,
    }
}

fn is_flattened(field: &Field) -> Result<bool> {
    Ok(serde_metas(&field.attrs)?
        .iter()
        .any(|meta| matches!(meta, Meta::Path(path) if path.is_ident("flatten"))))
}

/// The key a field is serialized under.
fn wire_name(field: &Field) -> Result<String> {
    if let Some(renamed) = serde_metas(&field.attrs)?
        .iter()
        .find_map(|meta| string_value(meta, "rename"))
    {
        return Ok(renamed);
    }
    let ident = field.ident.as_ref().ok_or("a named field without a name")?;
    let ident = ident.to_string();
    Ok(ident.strip_prefix("r#").unwrap_or(&ident).to_owned())
}

/// Drops `skip_serializing_if` from a field's serde attributes.
fn write_always(field: &mut Field) -> Result<()> {
    let mut attributes = Vec::with_capacity(field.attrs.len());
    for attribute in std::mem::take(&mut field.attrs) {
        if !is_serde(&attribute) {
            attributes.push(attribute);
            continue;
        }
        let metas: Punctuated<Meta, Token![,]> = parse_serde(&attribute)?
            .into_iter()
            .filter(|meta| !meta.path().is_ident("skip_serializing_if"))
            .collect();
        if !metas.is_empty() {
            attributes.push(syn::parse_quote!(#[serde(#metas)]));
        }
    }
    field.attrs = attributes;
    Ok(())
}
