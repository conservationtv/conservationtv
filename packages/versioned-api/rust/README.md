# versioned-api (Rust)

The Rust counterparts of `@conservationtv/versioned-api`'s client runtime and SDK generator.

- [`client`](client): `versioned-api-client`, the runtime behind a generated `Client`, ported from `src/client`:
  the handshake against `/openapi.json` (conditional once negotiated, one in flight at a time), per-operation
  negotiation, the `Operation-Version` header, the single refresh-and-retry on a 412 version mismatch, errors
  classified by status, and `Authenticate` (`bearer`, or a signer of your own). Requests go through a `Transport`:
  `reqwest` by default, or any `tower::Service` over `http` types (`ServiceTransport`, `ClientConfig::from_service`),
  such as `iroh_http::Client`.
- [`codegen`](codegen): `versioned-api-codegen`, which renders an SDK's `src/generated` from the manifests the
  `rustManifest` Hey API plugin (`src/codegen/rust-manifest.plugin.ts`) writes. Hey API parses the contracts and the
  shared `operationParams`/`flatFields` name them; this renders types with [typify](https://github.com/oxidecomputer/typify)
  and everything else with `quote`/`prettyplease`.

## typify and these contracts

typify 0.8 takes OpenAPI 3.1 component schemas as they are (it resolves `#/components/schemas/<name>` by name), after
a few rewrites (`Normalizer` in `codegen/src/contract.rs`) for what it would otherwise render unfaithfully:

- **Unions.** Zod renders unions as `anyOf`, which typify turns into a struct of optional flattened branches, unusable
  as a path parameter and blind to which branch a value is. A non-nullable `anyOf` is rendered as `oneOf` instead,
  which typify makes an untagged enum taking the first branch that matches: `anyOf`'s meaning for a union. A nullable
  `anyOf` (`X | null`) is left alone and becomes an `Option`. Where every branch has a different string literal in one
  required property (a discriminated union), typify makes an internally tagged enum.
- **Literals.** typify ignores `const`, so an untagged union whose branches differ only by a literal took the first
  branch for every value. String and number literals become one-value enums, which typify enforces; boolean literals
  become `versioned_api_client::literal::{True, False}`; a union of literals of one type is one enum of them.
- **Variant members.** typify names an internally tagged variant's members after the enum alone and takes a second
  type of the same name for the first, so variants with different inline members of one name shared the first's type.
  A member that differs between variants is titled after its variant (`ReportSubmitV1ReportsItemMetricPayload`).
- **JSON values.** Zod's `z.json()` (a recursive union of every JSON type) is `serde_json::Value`.
- **Maps** are `BTreeMap`s, so they serialize the same way every time.

Frozen contracts keep `additionalProperties: false` (`deny_unknown_fields`); versionless operations drop it, so they
keep accepting fields the server adds. What typify still drops: string formats it has no type for (`uri`, `email`).
Lengths and patterns become validating newtypes.
