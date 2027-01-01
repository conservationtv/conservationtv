//! Setting the app up, which always makes a new agent for this computer:
//!
//! 1. sign in to the environment the menu has chosen with a device code, confirmed in the browser;
//! 2. the organisation, and then the network, to make it on: the only one, or the one the person chooses;
//! 3. make the agent, named after this computer, and fetch its key (administrators only);
//! 4. keep the key, a new password for OBS's WebSocket server and the settings, sign the session out, and start it.
//!
//! The window shows each step (main.rs's `view`); cancelling, or quitting, ends it and signs out a session it has.

use anyhow::{Context as _, anyhow, bail};
use tauri::{AppHandle, Manager as _};
use tauri_plugin_opener::OpenerExt as _;
use tokio::sync::oneshot;
use tokio_util::sync::CancellationToken;

use crate::signin::{self, Choice};
use crate::store::Settings;
use crate::{App, changed};

const CANCELLED: &str = "Cancelled";

/// Setting up, while it is under way, and how the last attempt ended.
#[derive(Default)]
pub struct Setup {
    /// The step the window shows, while setting up.
    pub step: Option<Step>,
    /// Why the last attempt failed.
    pub error: Option<String>,
    cancel: Option<CancellationToken>,
    /// The studio API and the session's token, once signed in: signed out when setting up ends, however it ends.
    session: Option<(String, String)>,
}

pub enum Step {
    /// The device code to confirm in the browser.
    Code(String),
    Working(String),
    Choose {
        prompt: String,
        options: Vec<Choice>,
        answer: Option<oneshot::Sender<String>>,
    },
}

/// Start setting up, unless it is under way or the app is set up already.
pub fn start(handle: &AppHandle) {
    let app = handle.state::<App>();
    let cancel = {
        let mut setup = app.setup.lock();
        if setup.cancel.is_some() || app.store().settings().is_some() {
            return;
        }
        let cancel = CancellationToken::new();
        setup.cancel = Some(cancel.clone());
        setup.error = None;
        setup.step = Some(Step::Working("Signing in…".to_owned()));
        cancel
    };
    changed(handle);
    let handle = handle.clone();
    tauri::async_runtime::spawn(async move {
        let result = tokio::select! {
            result = set_up(&handle, &cancel) => result,
            () = cancel.cancelled() => Err(anyhow!(CANCELLED)),
        };
        let app = handle.state::<App>();
        sign_out(&app).await;
        // Abandoned: abandon has put it back as it was.
        if cancel.is_cancelled() {
            return;
        }
        {
            let mut setup = app.setup.lock();
            setup.cancel = None;
            setup.step = None;
            setup.error = match &result {
                Ok(()) => None,
                Err(error) if error.to_string() == CANCELLED => None,
                Err(error) => {
                    tracing::warn!(error = %format!("{error:#}"), "Setting up failed");
                    Some(error.to_string())
                }
            };
        }
        changed(&handle);
        if result.is_ok() {
            app.runner.start().await;
        }
    });
}

/// End setting up, if it is under way: stop it, and sign out a session it has.
pub async fn abandon(app: &App) {
    let cancel = {
        let mut setup = app.setup.lock();
        setup.step = None;
        setup.error = None;
        setup.cancel.take()
    };
    if let Some(cancel) = cancel {
        cancel.cancel();
    }
    sign_out(app).await;
}

/// The organisation or network the person chose.
pub fn answer(app: &App, id: String) -> anyhow::Result<()> {
    let mut setup = app.setup.lock();
    let Some(Step::Choose { answer, .. }) = &mut setup.step else {
        bail!("Nothing is being chosen");
    };
    let answer = answer.take().context("Already chosen")?;
    let _ = answer.send(id);
    Ok(())
}

fn show(handle: &AppHandle, step: Step) {
    handle.state::<App>().setup.lock().step = Some(step);
    changed(handle);
}

async fn sign_out(app: &App) {
    let Some((api, token)) = app.setup.lock().session.take() else {
        return;
    };
    if let Err(error) = signin::sign_out(&app.http, &api, &token).await {
        tracing::warn!(error = %format!("{error:#}"), "The studio session could not be signed out");
    }
}

async fn set_up(handle: &AppHandle, cancel: &CancellationToken) -> anyhow::Result<()> {
    let app = handle.state::<App>();
    let environment = app.store().environment();
    let api = environment.api_url();
    let code = signin::request_code(&app.http, api).await?;
    // The studio web app is where the code is confirmed: the agent's page is there too.
    let web = url::Url::parse(&code.verification_uri)
        .ok()
        .map(|page| page.origin().ascii_serialization())
        .filter(|origin| origin != "null")
        .unwrap_or_else(|| environment.web_url().to_owned());
    show(handle, Step::Code(code.user_code.clone()));
    let page = code
        .verification_uri_complete
        .clone()
        .unwrap_or_else(|| code.verification_uri.clone());
    if let Err(error) = handle.opener().open_url(&page, None::<&str>) {
        tracing::warn!(%error, "The browser can't be opened");
    }

    let token = signin::wait_for_token(&app.http, api, &code, cancel).await?;
    app.setup.lock().session = Some((api.to_owned(), token.clone()));
    tracing::info!(api, "Signed in to the studio");
    show(handle, Step::Working("Signing in…".to_owned()));
    let studio = signin::studio(api, token).await?;

    let organisations = signin::organisations(&studio).await?;
    if organisations.is_empty() {
        bail!("This account isn't a member of any organisation.");
    }
    let organisation = choose(handle, "Choose an organisation", organisations).await?;

    show(handle, Step::Working("Finding networks…".to_owned()));
    let networks = signin::networks(&studio, &organisation.id).await?;
    if networks.is_empty() {
        bail!(
            "{} has no networks yet. Make one in the studio, then log in again.",
            organisation.name
        );
    }
    let network = choose(handle, "Choose a network", networks).await?;

    let name = signin::computer_name();
    show(handle, Step::Working(format!("Setting up {name}…")));
    let id = signin::create_agent(&studio, &organisation.id, &network.id, &name).await?;
    tracing::info!(%id, %name, network = %network.name, "Made a new connector");
    let key = signin::agent_key(&studio, &organisation.id, &id).await?;

    let store = app.store();
    store.set_agent_key(&id, &key)?;
    let settings = Settings {
        id,
        name,
        api_url: api.to_owned(),
        web_url: Some(web),
        organisation_id: organisation.id,
        organisation_name: organisation.name,
    };
    // Made now, so OBS can be set up with it before the agent first starts.
    store.obs_password(&settings.id)?;
    store.write_settings(&settings)?;
    tracing::info!(name = %settings.name, api = %settings.api_url, "Set up as the connector");
    Ok(())
}

/// The only option, or the one the person chooses.
async fn choose(handle: &AppHandle, prompt: &str, options: Vec<Choice>) -> anyhow::Result<Choice> {
    if let [only] = options.as_slice() {
        return Ok(only.clone());
    }
    let (answer, answered) = oneshot::channel();
    show(
        handle,
        Step::Choose {
            prompt: prompt.to_owned(),
            options: options.clone(),
            answer: Some(answer),
        },
    );
    let id = answered.await.map_err(|_| anyhow!(CANCELLED))?;
    options
        .into_iter()
        .find(|option| option.id == id)
        .context("That isn't one of the options")
}
