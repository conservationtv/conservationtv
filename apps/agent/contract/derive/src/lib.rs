//! `#[derive(Describe)]`: a contract type's JSON Schema, read from the serde attributes that say how it is written, so
//! what the agent API serves and what its contract says are one declaration.
//!
//! - A struct with named fields is an object. Its properties are its fields, in order, named as serde names them
//!   (`rename`, `rename_all`). A field is required unless it has `skip_serializing_if`; an optional `Option<T>` is
//!   described as `T`, and a required one as `T` or null. A required field with serde's `default` has that default on
//!   the input side (`Side::Input`), where it isn't required. `#[schema(strict)]` refuses other members.
//! - An enum of unit variants is a string enum of their names; an untagged enum of one-field variants is the union of
//!   their types (`anyOf`, or `oneOf` with `#[schema(one_of)]`).
//! - `#[schema(...)]` on a field adds keywords to its schema, in the order written: `description`, `minimum`,
//!   `maximum`, `exclusive_minimum`, `min_length`, `max_length`, `format` and `pattern`.

use proc_macro::TokenStream;
use proc_macro2::TokenStream as Tokens;
use quote::quote;
use syn::spanned::Spanned;
use syn::{
    Data, DeriveInput, Error, Expr, Fields, GenericArgument, LitStr, PathArguments, Result, Token,
    Type, parse_macro_input,
};

#[proc_macro_derive(Describe, attributes(schema))]
pub fn derive_describe(input: TokenStream) -> TokenStream {
    let input = parse_macro_input!(input as DeriveInput);
    describe(&input)
        .unwrap_or_else(Error::into_compile_error)
        .into()
}

/// What serde and `#[schema]` say of the type itself.
#[derive(Default)]
struct Container {
    rename_all: Option<String>,
    untagged: bool,
    strict: bool,
    one_of: bool,
}

/// What serde and `#[schema]` say of one field.
#[derive(Default)]
struct Member {
    rename: Option<String>,
    optional: bool,
    /// serde's `default`: `Some(None)` for the type's own, `Some(Some(path))` for a function's.
    default: Option<Option<syn::Path>>,
    keywords: Vec<(String, Expr)>,
}

/// Skips a meta item's value, whatever it is: `= expr`, `(...)`, or nothing.
fn skip(meta: &syn::meta::ParseNestedMeta) -> Result<()> {
    if meta.input.peek(Token![=]) {
        let _: Expr = meta.value()?.parse()?;
    } else if meta.input.peek(syn::token::Paren) {
        let content;
        syn::parenthesized!(content in meta.input);
        let _: Tokens = content.parse()?;
    }
    Ok(())
}

fn container(input: &DeriveInput) -> Result<Container> {
    let mut container = Container::default();
    for attribute in &input.attrs {
        if attribute.path().is_ident("serde") {
            attribute.parse_nested_meta(|meta| {
                if meta.path.is_ident("rename_all") {
                    let value: LitStr = meta.value()?.parse()?;
                    container.rename_all = Some(value.value());
                } else if meta.path.is_ident("untagged") {
                    container.untagged = true;
                } else if meta.path.is_ident("tag") || meta.path.is_ident("content") {
                    return Err(
                        meta.error("describe: use an untagged enum of structs with literal fields")
                    );
                } else {
                    skip(&meta)?;
                }
                Ok(())
            })?;
        } else if attribute.path().is_ident("schema") {
            attribute.parse_nested_meta(|meta| {
                if meta.path.is_ident("strict") {
                    container.strict = true;
                } else if meta.path.is_ident("one_of") {
                    container.one_of = true;
                } else {
                    return Err(meta.error("describe: unknown container keyword"));
                }
                Ok(())
            })?;
        }
    }
    Ok(container)
}

/// The JSON Schema keyword each `#[schema]` field keyword writes.
const KEYWORDS: [(&str, &str); 8] = [
    ("description", "description"),
    ("minimum", "minimum"),
    ("maximum", "maximum"),
    ("exclusive_minimum", "exclusiveMinimum"),
    ("min_length", "minLength"),
    ("max_length", "maxLength"),
    ("format", "format"),
    ("pattern", "pattern"),
];

fn member(field: &syn::Field) -> Result<Member> {
    let mut member = Member::default();
    for attribute in &field.attrs {
        if attribute.path().is_ident("serde") {
            attribute.parse_nested_meta(|meta| {
                if meta.path.is_ident("rename") {
                    let value: LitStr = meta.value()?.parse()?;
                    member.rename = Some(value.value());
                } else if meta.path.is_ident("skip_serializing_if") {
                    skip(&meta)?;
                    member.optional = true;
                } else if meta.path.is_ident("default") {
                    if meta.input.peek(Token![=]) {
                        let path: LitStr = meta.value()?.parse()?;
                        member.default = Some(Some(path.parse()?));
                    } else {
                        member.default = Some(None);
                    }
                } else if meta.path.is_ident("flatten") || meta.path.is_ident("skip") {
                    return Err(meta.error("describe: a contract type spells out every member"));
                } else {
                    skip(&meta)?;
                }
                Ok(())
            })?;
        } else if attribute.path().is_ident("schema") {
            attribute.parse_nested_meta(|meta| {
                let Some((_, keyword)) = KEYWORDS.iter().find(|(name, _)| meta.path.is_ident(name))
                else {
                    return Err(meta.error("describe: unknown field keyword"));
                };
                let value: Expr = meta.value()?.parse()?;
                member.keywords.push(((*keyword).to_owned(), value));
                Ok(())
            })?;
        }
    }
    Ok(member)
}

/// `T` of `Option<T>`.
fn optioned(ty: &Type) -> Option<&Type> {
    let Type::Path(path) = ty else { return None };
    let last = path.path.segments.last()?;
    if last.ident != "Option" {
        return None;
    }
    let PathArguments::AngleBracketed(arguments) = &last.arguments else {
        return None;
    };
    match arguments.args.first()? {
        GenericArgument::Type(inner) => Some(inner),
        _ => None,
    }
}

/// A snake_case field's name as serde's `rename_all = "camelCase"` writes it.
fn camel(name: &str) -> String {
    let mut out = String::new();
    let mut upper = false;
    for c in name.chars() {
        if c == '_' {
            upper = true;
        } else if upper {
            out.extend(c.to_uppercase());
            upper = false;
        } else {
            out.push(c);
        }
    }
    out
}

/// A PascalCase variant's name as serde's `rename_all` writes it.
fn variant_name(name: &str, rule: Option<&str>) -> Result<String> {
    let separated = |separator: char| {
        let mut out = String::new();
        for (index, c) in name.chars().enumerate() {
            if c.is_uppercase() && index > 0 {
                out.push(separator);
            }
            out.extend(c.to_lowercase());
        }
        out
    };
    Ok(match rule {
        None => name.to_owned(),
        Some("lowercase") => name.to_lowercase(),
        Some("camelCase") => {
            let mut chars = name.chars();
            chars
                .next()
                .map(|first| first.to_lowercase().chain(chars).collect())
                .unwrap_or_default()
        }
        Some("snake_case") => separated('_'),
        Some("kebab-case") => separated('-'),
        Some(other) => {
            return Err(Error::new(
                proc_macro2::Span::call_site(),
                format!("describe: unsupported rename_all = {other:?}"),
            ));
        }
    })
}

fn field_name(field: &syn::Field, member: &Member, container: &Container) -> Result<String> {
    if let Some(rename) = &member.rename {
        return Ok(rename.clone());
    }
    let ident = field
        .ident
        .as_ref()
        .ok_or_else(|| Error::new(field.span(), "describe: fields must be named"))?
        .to_string();
    Ok(match container.rename_all.as_deref() {
        None => ident,
        Some("camelCase") => camel(&ident),
        Some(other) => {
            return Err(Error::new(
                field.span(),
                format!("describe: unsupported rename_all = {other:?}"),
            ));
        }
    })
}

fn describe_struct(fields: &syn::FieldsNamed, container: &Container) -> Result<Tokens> {
    let mut properties = Vec::new();
    for field in &fields.named {
        let member = member(field)?;
        let name = field_name(field, &member, container)?;
        let ty = &field.ty;
        let described = match (member.optional, optioned(ty)) {
            (true, Some(inner)) => inner,
            _ => ty,
        };
        let keywords = member.keywords.iter().map(|(keyword, value)| {
            quote! { (#keyword, ::ctv_agent_contract::schema::Value::from(#value)) }
        });
        // An optional member defaults to its absence, which says nothing more.
        let default = match &member.default {
            _ if member.optional => quote! { ::core::option::Option::None },
            None => quote! { ::core::option::Option::None },
            Some(None) => quote! {
                ::core::option::Option::Some(::ctv_agent_contract::schema::default_of(
                    &<#ty as ::core::default::Default>::default(),
                ))
            },
            Some(Some(path)) => quote! {
                ::core::option::Option::Some(::ctv_agent_contract::schema::default_of(&#path()))
            },
        };
        let optional = member.optional;
        properties.push(quote! {
            object.property(
                #name,
                <#described as ::ctv_agent_contract::Describe>::describe(side),
                &[#(#keywords),*],
                #optional,
                #default,
            );
        });
    }
    let strict = container.strict;
    Ok(quote! {
        let mut object = ::ctv_agent_contract::schema::Object::new(side);
        #(#properties)*
        object.finish(#strict)
    })
}

fn describe_enum(data: &syn::DataEnum, container: &Container) -> Result<Tokens> {
    if data
        .variants
        .iter()
        .all(|variant| matches!(variant.fields, Fields::Unit))
    {
        let mut names = Vec::new();
        for variant in &data.variants {
            let mut rename = None;
            for attribute in &variant.attrs {
                if attribute.path().is_ident("serde") {
                    attribute.parse_nested_meta(|meta| {
                        if meta.path.is_ident("rename") {
                            let value: LitStr = meta.value()?.parse()?;
                            rename = Some(value.value());
                        } else {
                            skip(&meta)?;
                        }
                        Ok(())
                    })?;
                }
            }
            let name = match rename {
                Some(rename) => rename,
                None => variant_name(&variant.ident.to_string(), container.rename_all.as_deref())?,
            };
            names.push(name);
        }
        return Ok(quote! { ::ctv_agent_contract::schema::string_enum(&[#(#names),*]) });
    }
    if !container.untagged {
        return Err(Error::new(
            proc_macro2::Span::call_site(),
            "describe: an enum with data must be untagged",
        ));
    }
    let mut branches = Vec::new();
    for variant in &data.variants {
        let Fields::Unnamed(fields) = &variant.fields else {
            return Err(Error::new(
                variant.span(),
                "describe: one unnamed field per variant",
            ));
        };
        if fields.unnamed.len() != 1 {
            return Err(Error::new(
                variant.span(),
                "describe: one unnamed field per variant",
            ));
        }
        let ty = &fields.unnamed[0].ty;
        branches.push(quote! { <#ty as ::ctv_agent_contract::Describe>::describe(side) });
    }
    let one_of = container.one_of;
    Ok(quote! { ::ctv_agent_contract::schema::union(::std::vec![#(#branches),*], #one_of) })
}

fn describe(input: &DeriveInput) -> Result<Tokens> {
    let container = container(input)?;
    let body = match &input.data {
        Data::Struct(data) => match &data.fields {
            Fields::Named(fields) => describe_struct(fields, &container)?,
            _ => {
                return Err(Error::new(
                    input.span(),
                    "describe: a struct needs named fields",
                ));
            }
        },
        Data::Enum(data) => describe_enum(data, &container)?,
        Data::Union(_) => {
            return Err(Error::new(
                input.span(),
                "describe: unions aren't described",
            ));
        }
    };
    let ident = &input.ident;
    let mut generics = input.generics.clone();
    let parameters: Vec<_> = generics
        .type_params()
        .map(|param| param.ident.clone())
        .collect();
    if !parameters.is_empty() {
        let clause = generics.make_where_clause();
        for parameter in parameters {
            clause
                .predicates
                .push(syn::parse_quote! { #parameter: ::ctv_agent_contract::Describe });
        }
    }
    let (impl_generics, type_generics, where_clause) = generics.split_for_impl();
    Ok(quote! {
        impl #impl_generics ::ctv_agent_contract::Describe for #ident #type_generics #where_clause {
            fn describe(side: ::ctv_agent_contract::Side) -> ::ctv_agent_contract::schema::Value {
                #body
            }
        }
    })
}
