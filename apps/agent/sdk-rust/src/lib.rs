//! A generated version-aware SDK for the conservation.tv agent API: the Rust counterpart of
//! `@conservationtv/agent-sdk`, generated from the agent's contracts with the same names (see `../sdk`). An agent calls
//! another through it over iroh: give the Client an `iroh_http::Client` with `ClientConfig::from_service`.

// Formatted by the generator (prettyplease), not rustfmt.
#[rustfmt::skip]
mod generated;

pub use generated::client::{self, Client, SUPPORTED};
pub use generated::{current, versions};
pub use versioned_api_client::{
    Authenticate, BoxError, ClientConfig, Error, HandshakeError, HandshakeRequiredError, HttpError,
    HttpRequest, RequestOptions, ResponseBody, ServiceTransport, Transport, bearer,
};
