//! MediaMTX's control API (`apiAddress`, on loopback), as far as the agent uses it: whether a MediaMTX is up and which
//! version it is (`/v3/info`), which paths its loaded config names (`/v3/config/paths/list`), whether a path is
//! available (`/v3/paths/get/<name>`), and how a path's forwards are doing (`/v3/paths/forward-dests/list`).

use std::collections::BTreeSet;
use std::time::Duration;

use serde::Deserialize;

/// A MediaMTX's control API at a base URL, such as `http://127.0.0.1:9997`.
#[derive(Debug, Clone)]
pub struct MediamtxApi {
    base: String,
    http: reqwest::Client,
}

#[derive(Deserialize)]
struct Info {
    version: Option<String>,
}

#[derive(Deserialize)]
struct ConfigPath {
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ConfigPaths {
    #[serde(default)]
    page_count: u32,
    #[serde(default)]
    items: Vec<ConfigPath>,
}

#[derive(Deserialize)]
struct PathInfo {
    #[serde(default)]
    available: bool,
}

/// One of a path's forward destinations, as the control API says it.
#[derive(Debug, Clone, Deserialize)]
pub struct ForwardDestState {
    /// `idle`, `forwarding` or `error`.
    pub state: String,
}

#[derive(Deserialize)]
struct ForwardDests {
    #[serde(default)]
    items: Vec<ForwardDestState>,
}

impl MediamtxApi {
    pub fn new(base: impl Into<String>) -> Self {
        Self {
            base: base.into(),
            http: reqwest::Client::new(),
        }
    }

    /// The API at `base`, sending with `http`.
    pub fn with_client(base: impl Into<String>, http: reqwest::Client) -> Self {
        Self {
            base: base.into(),
            http,
        }
    }

    pub fn base(&self) -> &str {
        &self.base
    }

    async fn get<T: for<'de> Deserialize<'de>>(
        &self,
        path: &str,
        timeout: Duration,
    ) -> anyhow::Result<T> {
        let response = self
            .http
            .get(format!("{}{path}", self.base))
            .timeout(timeout)
            .send()
            .await?;
        let status = response.status();
        if !status.is_success() {
            anyhow::bail!("MediaMTX's API answered {} to {path}", status.as_u16());
        }
        Ok(response.json().await?)
    }

    /// The paths its loaded config names, patterns included (`/v3/config/paths/list`), page by page.
    pub async fn config_path_names(&self, timeout: Duration) -> anyhow::Result<BTreeSet<String>> {
        let mut names = BTreeSet::new();
        let mut page = 0;
        // Every page from the first, until the last MediaMTX says there is.
        loop {
            let list = self
                .get::<ConfigPaths>(
                    &format!("/v3/config/paths/list?page={page}&itemsPerPage=1000"),
                    timeout,
                )
                .await?;
            names.extend(list.items.into_iter().map(|item| item.name));
            page += 1;
            if page >= list.page_count {
                return Ok(names);
            }
        }
    }

    /// Whether a MediaMTX answers on the API within `timeout`.
    pub async fn alive(&self, timeout: Duration) -> bool {
        self.get::<serde_json::Value>("/v3/info", timeout)
            .await
            .is_ok()
    }

    /// The version the MediaMTX answering says it is, if it says.
    pub async fn version(&self, timeout: Duration) -> anyhow::Result<Option<String>> {
        Ok(self.get::<Info>("/v3/info", timeout).await?.version)
    }

    /// Whether the path `name` is available: published, or pulled from its source.
    pub async fn path_available(&self, name: &str, timeout: Duration) -> anyhow::Result<bool> {
        Ok(self
            .get::<PathInfo>(&format!("/v3/paths/get/{name}"), timeout)
            .await?
            .available)
    }

    /// The path's forward destinations, each with how it is doing.
    pub async fn forward_dests(
        &self,
        path: &str,
        timeout: Duration,
    ) -> anyhow::Result<Vec<ForwardDestState>> {
        let query: String = url::form_urlencoded::Serializer::new(String::new())
            .append_pair("path", path)
            .finish();
        Ok(self
            .get::<ForwardDests>(&format!("/v3/paths/forward-dests/list?{query}"), timeout)
            .await?
            .items)
    }
}
