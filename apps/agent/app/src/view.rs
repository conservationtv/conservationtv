//! What the UI shows: one screen, each the logo, one line and one button (apps/agent/desktop/src/view.ts).

use serde::Serialize;

use crate::App;
use crate::runner::{Snapshot, Status};
use crate::setup::Step;
use crate::signin::Choice;
use crate::store::{Environment, OBS_PORT};

#[derive(Serialize)]
#[serde(tag = "screen", rename_all = "camelCase")]
pub enum View {
    /// Not set up: "Log in", and why the last attempt failed.
    SignedOut {
        /// The environment, when it isn't prod.
        environment: Option<&'static str>,
        error: Option<String>,
    },
    /// The device code to confirm in the browser.
    Code {
        code: String,
        environment: Option<&'static str>,
    },
    /// A step of setting up under way.
    Working { text: String },
    /// An organisation or a network to choose.
    Choose {
        prompt: String,
        options: Vec<Choice>,
    },
    /// Set up: the agent, what to set OBS's WebSocket server to while OBS draws an output, and whether it runs as a
    /// service.
    Agent {
        name: String,
        status: Status,
        /// The first error, when failing.
        detail: Option<String>,
        obs: Option<Obs>,
        service: bool,
    },
}

/// The port and password to type into OBS's WebSocket server settings: those the agent connects with, and reports to
/// the studio for the output's page.
#[derive(Serialize)]
pub struct Obs {
    port: u16,
    password: String,
}

/// The environment, as the window names it: nothing for prod.
fn environment_hint(environment: Environment) -> Option<&'static str> {
    (environment != Environment::Prod).then(|| environment.label())
}

impl App {
    /// The view, with the agent at a glance as `snapshot` has it, and whether it runs as a `service`.
    pub fn view(&self, snapshot: Snapshot, service: bool) -> View {
        let environment = environment_hint(self.store().environment());
        let setup = self.setup.lock();
        match &setup.step {
            Some(Step::Code(code)) => View::Code {
                code: code.clone(),
                environment,
            },
            Some(Step::Working(text)) => View::Working { text: text.clone() },
            Some(Step::Choose {
                prompt, options, ..
            }) => View::Choose {
                prompt: prompt.clone(),
                options: options.clone(),
            },
            None => match self.runner.name() {
                Some(name) => View::Agent {
                    name,
                    status: snapshot.status,
                    detail: snapshot.detail,
                    obs: snapshot.obs.then(|| self.obs()).flatten(),
                    service,
                },
                None => View::SignedOut {
                    environment,
                    error: setup.error.clone(),
                },
            },
        }
    }

    fn obs(&self) -> Option<Obs> {
        if let Some(given) = self.runner.given() {
            return Some(Obs {
                port: url::Url::parse(&given.obs.url).ok()?.port()?,
                password: given.obs.password.clone().unwrap_or_default(),
            });
        }
        match self.store().obs_password(&self.store().settings()?.id) {
            Ok(password) => Some(Obs {
                port: OBS_PORT,
                password,
            }),
            Err(error) => {
                tracing::warn!(error = %format!("{error:#}"), "OBS's password can't be read");
                None
            }
        }
    }

    /// The agent's page in the studio web app; for a given agent, whose organisation isn't known, the web app itself.
    pub fn studio_page(&self) -> Result<String, &'static str> {
        const UNKNOWN: &str = "The studio's web app isn't known for this agent";
        let web_of = |api: &str| Environment::of_api(api).map(|known| known.web_url().to_owned());
        if let Some(given) = self.runner.given() {
            return web_of(&given.studio_url).ok_or(UNKNOWN);
        }
        let settings = self.store().settings().ok_or("The app is not set up")?;
        let web = settings
            .web_url
            .clone()
            .or_else(|| web_of(&settings.api_url))
            .ok_or(UNKNOWN)?;
        Ok(format!(
            "{}/organisations/{}/agents/{}",
            web.trim_end_matches('/'),
            settings.organisation_id,
            settings.id
        ))
    }
}
