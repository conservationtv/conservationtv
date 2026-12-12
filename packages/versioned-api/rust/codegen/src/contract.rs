use crate::manifest::{CURRENT, Field, Location, Manifest, ManifestOperation};
use crate::names::{doc, ident, module_name, pascal, snake};
use crate::order::Shapes;
use proc_macro2::TokenStream;
use quote::{format_ident, quote};
use serde_json::Value;
use std::cell::RefCell;
use std::collections::{BTreeMap, BTreeSet, HashSet};
use typify::{CrateVers, TypeDetails, TypeSpace, TypeSpaceSettings};

pub type Result<T> = std::result::Result<T, String>;

/// One operation as a generated contract module exposes it to the Client.
#[derive(Debug)]
pub struct RenderedOperation {
    pub operation_id: String,
    pub version: Option<u32>,
    pub description: String,
    /// The module under `generated`, like `versions::account_get_v1`.
    pub module: Vec<String>,
    pub params: String,
    pub has_params: bool,
    pub response: String,
}

/// A generated module: the contract's types (by typify), and each operation's flat Params and response alias.
pub struct RenderedContract {
    pub module: String,
    pub tokens: TokenStream,
    pub operations: Vec<RenderedOperation>,
}

fn is_null(schema: &Value) -> bool {
    schema.get("type").and_then(Value::as_str) == Some("null")
}

/// Rewrites the contracts' JSON Schema (as Zod renders it) into what typify renders faithfully.
///
/// - Frozen contracts are exact, so their types reject what they don't describe. Versionless operations have no
///   compatibility guarantees, so their types keep accepting fields the server adds (`additionalProperties: false`
///   is dropped).
/// - Zod renders unions as `anyOf`. typify renders a non-nullable `anyOf` as a struct of optional flattened branches,
///   which can't be a path parameter and loses which branch a value is; its `oneOf` is an untagged enum, which takes
///   the first branch that matches: exactly `anyOf`'s meaning for a union. `anyOf` with a null branch is left to
///   typify, which renders it as an `Option`. Where every branch has a string literal in common (a discriminated
///   union), typify renders an internally tagged enum instead.
/// - typify ignores `const` (Zod's literals), so an untagged union whose branches differ only by one takes the first
///   for everything. String and number literals become one-value enums, which typify enforces; boolean literals
///   become `versioned_api_client::literal::{True, False}`; a union of literals of one type becomes one enum.
/// - typify names an internally tagged variant's members after the enum alone, and takes two types of one name for
///   the same type, so two variants' different inline `payload`s were one type, the first's. A member that differs
///   between variants is given a title (typify's name for it) of the enum's name, its tag and the member's.
/// - Each object schema it returns is recorded, with the name it expects typify to give it, so the structs typify
///   makes of them can be given their properties' order back (order.rs).
/// - Zod's JSON value (`z.json()`, a recursive union of every JSON type) is `serde_json::Value`, which keeps numbers
///   as they were sent, rather than an untagged enum of typify's.
struct Normalizer<'a> {
    lenient: bool,
    /// The components that are Zod's JSON value.
    json_values: &'a BTreeSet<String>,
    /// Every object schema typify is given, which its structs' field order is taken from (order.rs).
    shapes: RefCell<Shapes>,
}

const LITERAL_CRATE: &str = "versioned-api-client";

fn ref_name(reference: &str) -> String {
    reference
        .rsplit('/')
        .next()
        .unwrap_or_default()
        .replace("~1", "/")
        .replace("~0", "~")
}

/// Whether `schema` is Zod's JSON value, `name` being its own component: string, number, boolean, null, an array of
/// itself, or an object of itself.
fn is_json_value(name: &str, schema: &Value) -> bool {
    let Some(branches) = schema.get("anyOf").and_then(Value::as_array) else {
        return false;
    };
    let itself = |value: Option<&Value>| {
        value
            .and_then(|value| value.get("$ref"))
            .and_then(Value::as_str)
            .is_some_and(|reference| ref_name(reference) == name)
    };
    let mut kinds = BTreeSet::new();
    for branch in branches {
        let kind = branch
            .get("type")
            .and_then(Value::as_str)
            .unwrap_or_default();
        let fits = match kind {
            "string" | "number" | "boolean" | "null" => {
                branch.as_object().is_some_and(|o| o.len() == 1)
            }
            "array" => itself(branch.get("items")),
            "object" => {
                itself(branch.get("additionalProperties")) && branch.get("properties").is_none()
            }
            _ => false,
        };
        if !fits || !kinds.insert(kind) {
            return false;
        }
    }
    kinds.len() == 6
}

/// The components that are Zod's JSON value.
pub(crate) fn json_values(components: &serde_json::Map<String, Value>) -> BTreeSet<String> {
    components
        .iter()
        .filter(|(name, schema)| is_json_value(name, schema))
        .map(|(name, _)| name.clone())
        .collect()
}

/// A literal: `const`, or an `enum` of one value.
fn literal(schema: &Value) -> Option<&Value> {
    schema.get("const").or_else(|| {
        schema
            .get("enum")
            .and_then(Value::as_array)
            .filter(|values| values.len() == 1)
            .and_then(|values| values.first())
    })
}

/// The JSON Schema type of a literal value.
fn literal_type(value: &Value) -> Option<&'static str> {
    match value {
        Value::String(_) => Some("string"),
        Value::Number(number) if number.is_i64() || number.is_u64() => Some("integer"),
        Value::Number(_) => Some("number"),
        Value::Bool(_) => Some("boolean"),
        _ => None,
    }
}

/// The keys that only describe a schema, which a rewritten literal keeps.
const METADATA: [&str; 4] = ["title", "description", "deprecated", "examples"];

/// `{"type": "string", "const": "x"}` and the like, enforced; anything else as it was.
fn enforce_literal(object: &serde_json::Map<String, Value>) -> Option<Value> {
    let value = object.get("const")?;
    let metadata = METADATA.iter().filter_map(|key| {
        object
            .get(*key)
            .map(|value| ((*key).to_owned(), value.clone()))
    });
    let mut rewritten: serde_json::Map<String, Value> = metadata.collect();
    match value {
        Value::Bool(value) => {
            let path = format!(
                "versioned_api_client::literal::{}",
                if *value { "True" } else { "False" }
            );
            rewritten.insert(
                "x-rust-type".to_owned(),
                serde_json::json!({ "crate": LITERAL_CRATE, "version": "*", "path": path }),
            );
        }
        Value::String(_) | Value::Number(_) => {
            let ty = object
                .get("type")
                .cloned()
                .unwrap_or_else(|| Value::from(literal_type(value).unwrap_or("number")));
            rewritten.insert("type".to_owned(), ty);
            rewritten.insert("enum".to_owned(), Value::Array(vec![value.clone()]));
        }
        _ => return None,
    }
    Some(Value::Object(rewritten))
}

/// A union of literals of one type (`z.union([z.literal(360), z.literal(720)])`), as one enum of them.
fn literal_union(branches: &[Value]) -> Option<Value> {
    let values = branches
        .iter()
        .map(|branch| {
            let object = branch.as_object()?;
            let value = literal(branch)?;
            let plain = object.keys().all(|key| {
                matches!(key.as_str(), "type" | "const" | "enum")
                    || METADATA.contains(&key.as_str())
            });
            plain.then_some(value)
        })
        .collect::<Option<Vec<_>>>()?;
    // The branches' own type where they say one, so `z.number()` literals stay numbers.
    let kinds: BTreeSet<&str> = branches
        .iter()
        .zip(&values)
        .map(|(branch, value)| {
            branch
                .get("type")
                .and_then(Value::as_str)
                .or_else(|| literal_type(value))
        })
        .collect::<Option<_>>()?;
    let kind = match kinds.into_iter().collect::<Vec<_>>().as_slice() {
        [kind] if *kind != "boolean" => *kind,
        ["integer", "number"] => "number",
        _ => return None,
    };
    Some(serde_json::json!({ "type": kind, "enum": values }))
}

/// The property a discriminated union's branches are told apart by, as typify picks it: required in every branch, a
/// string literal in each, a different one in each.
fn discriminator(branches: &[Value]) -> Option<String> {
    let mut common: Option<BTreeMap<String, BTreeSet<String>>> = None;
    for branch in branches {
        let properties = branch.get("properties")?.as_object()?;
        let required: BTreeSet<&str> = branch
            .get("required")
            .and_then(Value::as_array)
            .map(|required| required.iter().filter_map(Value::as_str).collect())
            .unwrap_or_default();
        let tags: BTreeMap<String, String> = properties
            .iter()
            .filter(|(name, _)| required.contains(name.as_str()))
            .filter_map(|(name, schema)| {
                literal(schema)
                    .and_then(Value::as_str)
                    .map(|value| (name.clone(), value.to_owned()))
            })
            .collect();
        common = Some(match common {
            None => tags
                .into_iter()
                .map(|(name, value)| (name, BTreeSet::from([value])))
                .collect(),
            Some(previous) => previous
                .into_iter()
                .filter_map(|(name, mut values)| {
                    let value = tags.get(&name)?;
                    values.insert(value.clone()).then_some((name, values))
                })
                .collect(),
        });
    }
    common?.into_keys().next()
}

fn join(name: Option<&str>, part: &str) -> Option<String> {
    name.map(|name| format!("{name}_{part}"))
}

impl Normalizer<'_> {
    /// `schema`, rewritten; `name` is roughly what typify will call it, which the names given to variants start from.
    fn normalize(&self, schema: &Value, name: Option<&str>) -> Value {
        match schema {
            Value::Object(object) => self.normalize_object(object, name),
            Value::Array(items) => Value::Array(
                items
                    .iter()
                    .map(|item| self.normalize(item, name))
                    .collect(),
            ),
            other => other.clone(),
        }
    }

    fn normalize_object(
        &self,
        object: &serde_json::Map<String, Value>,
        name: Option<&str>,
    ) -> Value {
        // typify names a schema with a title by it.
        let name = object.get("title").and_then(Value::as_str).or(name);
        if let Some(Value::String(reference)) = object.get("$ref")
            && self.json_values.contains(&ref_name(reference))
        {
            let mut rest = object.clone();
            rest.remove("$ref");
            return self.normalize(&Value::Object(rest), name);
        }
        if let Some(rewritten) = enforce_literal(object) {
            return rewritten;
        }
        let mut normalized = serde_json::Map::new();
        for (key, value) in object {
            if self.lenient && key == "additionalProperties" && *value == Value::Bool(false) {
                continue;
            }
            let value = match (key.as_str(), value) {
                ("properties", Value::Object(properties)) => Value::Object(
                    properties
                        .iter()
                        .map(|(property, schema)| {
                            let child = join(name, property);
                            (property.clone(), self.normalize(schema, child.as_deref()))
                        })
                        .collect(),
                ),
                ("items", _) => self.normalize(value, join(name, "item").as_deref()),
                ("additionalProperties", _) => {
                    self.normalize(value, join(name, "value").as_deref())
                }
                ("anyOf" | "oneOf", Value::Array(branches)) => {
                    if let Some(merged) = literal_union(branches) {
                        normalized.extend(
                            merged
                                .as_object()
                                .into_iter()
                                .flatten()
                                .map(|(k, v)| (k.clone(), v.clone())),
                        );
                        continue;
                    }
                    let union = key == "anyOf"
                        && !object.contains_key("oneOf")
                        && branches.len() > 1
                        && !branches.iter().any(is_null);
                    let key = if union { "oneOf" } else { key.as_str() };
                    normalized.insert(key.to_owned(), self.normalize_branches(branches, name));
                    continue;
                }
                _ => self.normalize(value, name),
            };
            normalized.insert(key.clone(), value);
        }
        if let Some(Value::Object(properties)) = normalized.get("properties") {
            self.shapes.borrow_mut().record(properties, name);
        }
        Value::Object(normalized)
    }

    fn normalize_branches(&self, branches: &[Value], name: Option<&str>) -> Value {
        let Some(tag) = discriminator(branches) else {
            return Value::Array(
                branches
                    .iter()
                    .enumerate()
                    .map(|(index, branch)| {
                        self.normalize(branch, join(name, &format!("variant{index}")).as_deref())
                    })
                    .collect(),
            );
        };
        // typify names an internally tagged variant's members after the enum alone: a member that differs between
        // variants is named after its variant too, so each is a type of its own.
        let mut members: BTreeMap<&str, Vec<&Value>> = BTreeMap::new();
        for branch in branches {
            for (property, schema) in branch
                .get("properties")
                .and_then(Value::as_object)
                .into_iter()
                .flatten()
            {
                members.entry(property).or_default().push(schema);
            }
        }
        let differ: BTreeSet<&str> = members
            .into_iter()
            .filter(|(property, schemas)| {
                *property != tag && schemas.iter().any(|schema| *schema != schemas[0])
            })
            .map(|(property, _)| property)
            .collect();
        Value::Array(
            branches
                .iter()
                .map(|branch| {
                    let mut branch = branch.clone();
                    let value = branch
                        .get("properties")
                        .and_then(|properties| properties.get(&tag))
                        .and_then(literal)
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_owned();
                    if let (Some(name), Some(properties)) = (
                        name,
                        branch.get_mut("properties").and_then(Value::as_object_mut),
                    ) {
                        for (property, schema) in properties.iter_mut() {
                            if let Some(object) = schema.as_object_mut()
                                && differ.contains(property.as_str())
                                && !object.contains_key("title")
                            {
                                let title = pascal(&format!("{name}_{value}_{property}"));
                                object.insert("title".to_owned(), Value::from(title));
                            }
                        }
                    }
                    self.normalize(&branch, name)
                })
                .collect(),
        )
    }
}

/// The component schema names `schema` refers to, directly or through other components.
fn collect_refs(
    schema: &Value,
    components: &serde_json::Map<String, Value>,
    found: &mut BTreeSet<String>,
) {
    match schema {
        Value::Object(object) => {
            if let Some(Value::String(reference)) = object.get("$ref") {
                let name = ref_name(reference);
                if found.insert(name.clone())
                    && let Some(target) = components.get(&name)
                {
                    collect_refs(target, components, found);
                }
            }
            for value in object.values() {
                collect_refs(value, components, found);
            }
        }
        Value::Array(items) => items
            .iter()
            .for_each(|item| collect_refs(item, components, found)),
        _ => {}
    }
}

struct Located<'a> {
    item: &'a Value,
    operation: &'a Value,
}

fn locate<'a>(document: &'a Value, operation: &ManifestOperation) -> Result<Located<'a>> {
    let item = document
        .pointer(&format!(
            "/paths/{}",
            operation.path.replace('~', "~0").replace('/', "~1")
        ))
        .ok_or_else(|| format!("{}: no path {}", operation.operation_id, operation.path))?;
    let found = item.get(&operation.method).ok_or_else(|| {
        format!(
            "{}: no {} {}",
            operation.operation_id, operation.method, operation.path
        )
    })?;
    Ok(Located {
        item,
        operation: found,
    })
}

fn parameter_schema<'a>(located: &Located<'a>, field: &Field) -> Result<&'a Value> {
    let location = match field.location {
        Location::Header => "header",
        Location::Path => "path",
        Location::Query => "query",
        Location::Body => unreachable!(),
    };
    // Operation parameters override path-item ones of the same name and location.
    [located.operation, located.item]
        .iter()
        .filter_map(|owner| owner.get("parameters").and_then(Value::as_array))
        .flatten()
        .find(|parameter| {
            parameter.get("in").and_then(Value::as_str) == Some(location)
                && parameter
                    .get("name")
                    .and_then(Value::as_str)
                    .is_some_and(|name| name.eq_ignore_ascii_case(&field.key))
        })
        .and_then(|parameter| parameter.get("schema"))
        .ok_or_else(|| format!("no {location} parameter {}", field.key))
}

fn body_schema<'a>(located: &Located<'a>) -> Result<&'a Value> {
    located
        .operation
        .pointer("/requestBody/content/application~1json/schema")
        .ok_or_else(|| "a body field without a JSON request body".to_owned())
}

/// The lowest 2xx response's JSON schema, or `None` for one without content (such as a 204). A WebSocket upgrade
/// (only a 101) has none either: its call is the plain request, which a WebSocket client makes itself.
fn success_schema<'a>(located: &Located<'a>, operation_id: &str) -> Result<Option<&'a Value>> {
    let responses = located
        .operation
        .get("responses")
        .and_then(Value::as_object)
        .ok_or_else(|| format!("{operation_id}: no responses"))?;
    if responses.contains_key("101") && !responses.keys().any(|status| status.starts_with('2')) {
        return Ok(None);
    }
    let success = responses
        .iter()
        .filter(|(status, _)| status.starts_with('2'))
        .min_by_key(|(status, _)| status.as_str())
        .ok_or_else(|| format!("{operation_id}: no success response"))?
        .1;
    if success
        .get("content")
        .is_some_and(|content| content.get("application/json").is_none())
    {
        return Err(format!("{operation_id}: only JSON responses are supported"));
    }
    Ok(success.pointer("/content/application~1json/schema"))
}

impl Normalizer<'_> {
    /// `value` as typify takes it; `name` is roughly what typify will call it.
    fn schema(&self, value: &Value, name: &str) -> Result<schemars::schema::Schema> {
        serde_json::from_value(self.normalize(value, Some(name)))
            .map_err(|error| format!("unreadable schema: {error}"))
    }
}

fn http_method(method: &str) -> Result<TokenStream> {
    let name = match method {
        "get" => "GET",
        "put" => "PUT",
        "post" => "POST",
        "delete" => "DELETE",
        "patch" => "PATCH",
        "options" => "OPTIONS",
        "head" => "HEAD",
        "trace" => "TRACE",
        other => return Err(format!("unsupported method {other}")),
    };
    let name = format_ident!("{name}");
    Ok(quote!(::versioned_api_client::http::Method::#name))
}

struct RenderedField {
    member: TokenStream,
    argument: Option<TokenStream>,
    initializer: TokenStream,
    encode: TokenStream,
}

pub fn render(manifest: &Manifest) -> Result<RenderedContract> {
    let versioned = manifest.source != CURRENT;
    let lenient = !versioned;
    let document = &manifest.document;
    let empty = serde_json::Map::new();
    let components = document
        .pointer("/components/schemas")
        .and_then(Value::as_object)
        .unwrap_or(&empty);

    // Only the components these operations use, like the TypeScript SDK's `orphans: false`.
    let mut used = BTreeSet::new();
    for operation in &manifest.operations {
        let located = locate(document, operation)?;
        for owner in [located.operation, located.item] {
            if let Some(parameters) = owner.get("parameters") {
                collect_refs(parameters, components, &mut used);
            }
        }
        if let Some(body) = located.operation.get("requestBody") {
            collect_refs(body, components, &mut used);
        }
        if let Some(success) = success_schema(&located, &operation.operation_id)? {
            collect_refs(success, components, &mut used);
        }
    }

    // Zod's JSON value is `serde_json::Value` wherever it's used, so its own component isn't rendered.
    let json_values = json_values(components);
    used.retain(|name| !json_values.contains(name));
    let normalizer = Normalizer {
        lenient,
        json_values: &json_values,
        shapes: RefCell::default(),
    };

    let mut settings = TypeSpaceSettings::default();
    settings
        .with_struct_builder(false)
        .with_derive("PartialEq".to_owned())
        // Maps serialize in one order, the keys': a HashMap's would differ from run to run.
        .with_map_type("::std::collections::BTreeMap")
        // Boolean literals (see Normalizer).
        .with_crate(LITERAL_CRATE, CrateVers::Any, None);
    let mut space = TypeSpace::new(&settings);
    let definitions = used
        .iter()
        .map(|name| {
            let value = components
                .get(name)
                .ok_or_else(|| format!("{}: no component {name}", manifest.source))?;
            Ok((
                name.clone(),
                normalizer
                    .schema(value, name)
                    .map_err(|error| format!("{name}: {error}"))?,
            ))
        })
        .collect::<Result<Vec<_>>>()?;
    space
        .add_ref_types(definitions)
        .map_err(|error| format!("{}: {error}", manifest.source))?;

    let module = module_name(&manifest.source);
    let mut declared = BTreeMap::new();
    let mut items = Vec::new();
    let mut operations = Vec::new();
    for operation in &manifest.operations {
        let id = &operation.operation_id;
        let located = locate(document, operation)?;
        let suffix = match (versioned, operation.version) {
            (true, Some(version)) => format!("V{version}"),
            _ => String::new(),
        };
        let params = format!("{}{suffix}Params", operation.base);
        let response = format!("{}{suffix}Response", operation.base);
        for name in [&params, &response] {
            if let Some(previous) = declared.insert(name.clone(), id.clone()) {
                return Err(format!("Name collision: {name}\n  {previous}\n  {id}"));
            }
        }

        let mut members = HashSet::new();
        let mut fields = Vec::new();
        for field in &operation.fields {
            let member = snake(&field.name);
            if !members.insert(member.clone()) {
                return Err(format!("{id}: flat fields {member} collide in Rust"));
            }
            let source = match (field.location, field.whole) {
                (Location::Body, true) => body_schema(&located)?,
                (Location::Body, false) => body_schema(&located)?
                    .pointer(&format!(
                        "/properties/{}",
                        field.key.replace('~', "~0").replace('/', "~1")
                    ))
                    .ok_or_else(|| format!("{id}: no body property {}", field.key))?,
                _ => parameter_schema(&located, field).map_err(|error| format!("{id}: {error}"))?,
            };
            let hint = format!("{}{suffix}{}", operation.base, pascal(&field.name));
            let type_id = space
                .add_type_with_name(&normalizer.schema(source, &hint)?, Some(hint.clone()))
                .map_err(|error| format!("{id}.{}: {error}", field.name))?;
            let ty = space
                .get_type(&type_id)
                .map_err(|error| error.to_string())?;
            let nullable = matches!(ty.details(), TypeDetails::Option(_));
            let ty = ty.ident();
            // An optional body member may also be nullable: absent (`None`) and null (`Some(None)`) mean different things.
            let optional = !field.required && (field.location == Location::Body || !nullable);
            let member_ident = ident(&member);
            let key = &field.key;
            let docs = doc(field.description.as_deref().unwrap_or_default());
            let member_ty = if optional {
                quote!(::std::option::Option<#ty>)
            } else {
                ty.clone()
            };
            let encode = match (field.location, field.whole) {
                (Location::Body, whole) => {
                    let method = if whole {
                        quote!(body)
                    } else {
                        quote!(body_field)
                    };
                    if optional {
                        quote!(.#method(#key, &self.#member_ident)?)
                    } else {
                        quote!(.#method(#key, &::std::option::Option::Some(&self.#member_ident))?)
                    }
                }
                (Location::Path, _) => quote!(.path(#key, &self.#member_ident)?),
                (Location::Query, _) => quote!(.query(#key, &self.#member_ident)?),
                (Location::Header, _) => quote!(.header(#key, &self.#member_ident)?),
            };
            fields.push(RenderedField {
                member: quote!(#docs pub #member_ident: #member_ty,),
                argument: (!optional).then(|| quote!(#member_ident: #ty)),
                initializer: if optional {
                    quote!(#member_ident: ::std::option::Option::None,)
                } else {
                    quote!(#member_ident,)
                },
                encode,
            });
        }

        let response_ty = match success_schema(&located, id)? {
            None => quote!(()),
            Some(success) => {
                let type_id = space
                    .add_type_with_name(
                        &normalizer.schema(success, &response)?,
                        Some(response.clone()),
                    )
                    .map_err(|error| format!("{id} response: {error}"))?;
                space
                    .get_type(&type_id)
                    .map_err(|error| error.to_string())?
                    .ident()
            }
        };
        let response_ident = format_ident!("{response}");
        if response_ty.to_string() != response {
            items.push(quote!(
                #[doc = concat!("What a successful `", #id, "` returns.")]
                pub type #response_ident = #response_ty;
            ));
        }

        let params_ident = format_ident!("{params}");
        let method = http_method(&operation.method)?;
        let path = &operation.path;
        let docs = doc(&format!(
            "The parameters of `{id}`{}.",
            operation
                .version
                .map(|v| format!(" v{v}"))
                .unwrap_or_default()
        ));
        let members = fields.iter().map(|field| &field.member);
        let arguments = fields.iter().filter_map(|field| field.argument.as_ref());
        let initializers = fields.iter().map(|field| &field.initializer);
        let encodes = fields.iter().map(|field| &field.encode);
        let derive_default = fields.iter().all(|field| field.argument.is_none());
        let default = derive_default.then(|| quote!(Default,));
        items.push(quote!(
            #docs
            #[derive(Debug, Clone, PartialEq, #default)]
            pub struct #params_ident { #(#members)* }

            impl #params_ident {
                /// With every required member; the optional ones start unset.
                #[allow(clippy::too_many_arguments)]
                pub fn new(#(#arguments),*) -> Self {
                    Self { #(#initializers)* }
                }

                #[doc(hidden)]
                pub fn request(&self) -> ::std::result::Result<::versioned_api_client::OperationRequest, ::versioned_api_client::Error> {
                    ::std::result::Result::Ok(
                        ::versioned_api_client::OperationRequest::new(#method, #path)
                            #(#encodes)*
                            .finish()
                    )
                }
            }
        ));

        operations.push(RenderedOperation {
            operation_id: id.clone(),
            version: if versioned { operation.version } else { None },
            description: operation.description.clone(),
            module: if versioned {
                vec!["versions".to_owned(), module.clone()]
            } else {
                vec![module.clone()]
            },
            params,
            has_params: !operation.fields.is_empty(),
            response,
        });
    }

    for name in declared.keys() {
        if space
            .iter_types()
            .any(|ty| ty.name() == *name && !name.ends_with("Response"))
        {
            return Err(format!(
                "{}: a schema is also named {name}",
                manifest.source
            ));
        }
    }

    let mut types = syn::parse2::<syn::File>(space.to_stream()).map_err(|error| {
        format!(
            "{}: typify generated invalid Rust: {error}",
            manifest.source
        )
    })?;
    normalizer
        .shapes
        .borrow()
        .apply(&mut types.items)
        .map_err(|error| format!("{}: {error}", manifest.source))?;
    let types = types.items;
    let header = format!(
        " Generated by versioned-api-codegen from the `{}` {}. Do not edit.",
        manifest.source,
        if versioned {
            "operation contract"
        } else {
            "spec's versionless operations"
        }
    );
    let tokens = quote!(
        #![doc = #header]
        #![allow(clippy::all, clippy::pedantic, unused_imports, irrefutable_let_patterns)]
        #(#types)*
        #(#items)*
    );
    Ok(RenderedContract {
        module,
        tokens,
        operations,
    })
}
