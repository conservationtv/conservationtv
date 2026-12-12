//! Carrying a camera command the studio API resolved to the agent that reaches the camera (courier.ts). The agent that
//! hears a chat command is rarely the one on the camera's network, so it is handed the command with a grant for
//! exactly it, and takes both there over iroh: the same call the studio's controls make (`cameras.commands.run`). When
//! this agent is the one that reaches the camera it runs the command itself, checking the grant all the same.
//!
//! Whatever happens, carrying comes back with what came of it, in the words the studio API settles a use in
//! ([`CarryResult`]), and never fails: each failure is read as one of them here, in one place ([`result_of`]):
//!
//! - carried: the camera took the command;
//! - held: someone is at the camera's controls (`CameraHeld` here, `camera_held` (409) there);
//! - unreachable: the agent that reaches it wasn't: the dial or the request failed, or it took too long;
//! - refused: the grant admits nothing there (`GrantRefused` here, 401 or 403 there);
//! - failed: anything else: the camera didn't take the command, or isn't controlled there.

use std::sync::Arc;

use async_trait::async_trait;
use conservationtv_agent_sdk::versions::cameras_commands_run_v1::{
    CommandRunV1Command, CommandRunV1Params,
};
use conservationtv_agent_sdk::{Client, RequestOptions};
use conservationtv_schema::cameras::CAMERA_GRANT_HEADER;
pub use conservationtv_schema::chat::CarryResult;
use conservationtv_studio_sdk::DeviceIdentity;
use tokio_util::sync::CancellationToken;
use versioned_api_client::http::{HeaderName, HeaderValue};

use crate::contract::{CameraCommand, recast};
use crate::control::{CameraControl, CameraControlError};
use crate::grants::{GrantCheck, verify_grant};

/// Dials the organisation's other agents over iroh, from this agent's own endpoint, so the other agent sees this
/// agent's endpoint ID as the request's peer (iroh/dial.ts). The bin implements it with iroh-http; a dial that takes
/// too long should fail, since an agent that is off never refuses, it just isn't there.
#[async_trait]
pub trait AgentDialler: Send + Sync + 'static {
    /// A client of the agent API of the agent with this endpoint ID, over a connection to it: kept and shared between
    /// calls where the implementation can.
    async fn dial(&self, endpoint_id: &str) -> anyhow::Result<Client>;

    /// A request over the connection to this agent failed: dial it afresh next time.
    fn forget(&self, endpoint_id: &str) {
        let _ = endpoint_id;
    }
}

/// A command for a camera, as the studio API resolved it: where to take it, and what admits it there.
#[derive(Debug, Clone)]
pub struct CarriedCommand {
    /// The endpoint ID of the agent that reaches the camera.
    pub agent: String,
    pub camera_id: String,
    pub command: CameraCommand,
    /// The grant, a JWT, that admits it there.
    pub grant: String,
}

/// What carrying a command can come up against, before what came of it is read ([`result_of`]).
#[derive(Debug)]
pub enum Carrying {
    /// It was carried out here, or the agent that reaches the camera said it was.
    Done,
    /// Carried out here, the camera's control turned it away.
    Refused(CameraControlError),
    /// The agent that reaches the camera answered, turning it away with this status and code.
    Answered {
        status: u16,
        code: Option<String>,
        message: String,
    },
    /// Over iroh, the dial or the request failed: the request never had an answer.
    Unanswered(String),
    /// It was given up on before it ended.
    Abandoned,
}

/// What came of carrying a command, from what it came up against: the one place a failure is given its name.
pub fn result_of(carrying: &Carrying) -> CarryResult {
    match carrying {
        Carrying::Done => CarryResult::Carried,
        // Whatever reaches the camera didn't answer in time.
        Carrying::Abandoned | Carrying::Unanswered(_) => CarryResult::Unreachable,
        Carrying::Refused(CameraControlError::CameraHeld) => CarryResult::Held,
        Carrying::Refused(CameraControlError::GrantRefused(_)) => CarryResult::Refused,
        Carrying::Refused(_) => CarryResult::Failed,
        Carrying::Answered {
            status: 409,
            code: Some(code),
            ..
        } if code == "camera_held" => CarryResult::Held,
        Carrying::Answered {
            status: 401 | 403, ..
        } => CarryResult::Refused,
        Carrying::Answered { .. } => CarryResult::Failed,
    }
}

/// What to log of what carrying came up against.
fn detail_of(carrying: &Carrying) -> String {
    match carrying {
        Carrying::Done => "done".to_owned(),
        Carrying::Abandoned => "given up on".to_owned(),
        Carrying::Refused(error) => error.to_string(),
        Carrying::Answered {
            status, message, ..
        } => {
            format!(
                "HTTP {status} {}",
                message.chars().take(200).collect::<String>()
            )
        }
        Carrying::Unanswered(message) => message.clone(),
    }
}

/// Carries resolved camera commands to the agent that serves each camera.
#[async_trait]
pub trait Courier: Send + Sync {
    /// Carry out the command, here or at the agent it names, giving up once `cancel` fires: what came of it.
    async fn carry(&self, carried: CarriedCommand, cancel: CancellationToken) -> CarryResult;
}

/// Takes resolved camera commands to the agent that serves each camera.
pub struct CameraCourier {
    identity: DeviceIdentity,
    control: CameraControl,
    dialler: Arc<dyn AgentDialler>,
}

impl CameraCourier {
    pub fn new(
        identity: DeviceIdentity,
        control: CameraControl,
        dialler: Arc<dyn AgentDialler>,
    ) -> Self {
        Self {
            identity,
            control,
            dialler,
        }
    }

    /// Run the command here, checking its grant as the agent API's route would.
    async fn run_here(&self, carried: &CarriedCommand) -> Carrying {
        let issuer = self.control.grant_issuer();
        let public_id = self.identity.public_id();
        let check = GrantCheck {
            issuer: &issuer,
            identity: &self.identity,
            peer: &public_id,
        };
        let admitted = match verify_grant(Some(&carried.grant), &check) {
            Ok(admitted) => admitted,
            Err(refused) => return Carrying::Refused(refused.into()),
        };
        match self
            .control
            .run(&carried.camera_id, carried.command.clone(), &admitted)
            .await
        {
            Ok(()) => Carrying::Done,
            Err(error) => Carrying::Refused(error),
        }
    }

    /// Send the command to the agent that reaches the camera, over iroh.
    async fn take_there(&self, carried: &CarriedCommand) -> Carrying {
        let (Ok(camera_id), Ok(command)) = (
            uuid::Uuid::parse_str(&carried.camera_id),
            recast::<_, CommandRunV1Command>(&carried.command),
        ) else {
            return Carrying::Answered {
                status: 400,
                code: None,
                message: "the command does not parse".to_owned(),
            };
        };
        let Ok(grant) = HeaderValue::from_str(&carried.grant) else {
            return Carrying::Answered {
                status: 403,
                code: None,
                message: "the grant is no header".to_owned(),
            };
        };
        let client = match self.dialler.dial(&carried.agent).await {
            Ok(client) => client,
            Err(error) => return Carrying::Unanswered(error.to_string()),
        };
        let mut options = RequestOptions::default();
        let header =
            HeaderName::try_from(CAMERA_GRANT_HEADER).expect("the grant's header is a header name");
        options.headers.insert(header, grant);
        let ran = client
            .with_options(options)
            .cameras()
            .commands()
            .run()
            .v1(CommandRunV1Params::new(camera_id, command))
            .await;
        use versioned_api_client::Error;
        match ran {
            // A body that didn't parse still came with a success.
            Ok(()) | Err(Error::Decode { .. }) => Carrying::Done,
            Err(
                Error::Validation(http)
                | Error::NotAuthorized(http)
                | Error::Forbidden(http)
                | Error::NotFound(http)
                | Error::Http(http),
            ) => Carrying::Answered {
                status: http.status.as_u16(),
                code: http.code.clone(),
                message: http.message.clone(),
            },
            Err(error) => {
                self.dialler.forget(&carried.agent);
                Carrying::Unanswered(error.to_string())
            }
        }
    }
}

#[async_trait]
impl Courier for CameraCourier {
    async fn carry(&self, carried: CarriedCommand, cancel: CancellationToken) -> CarryResult {
        let local = carried.agent == self.identity.public_id();
        let attempt = async {
            if local {
                self.run_here(&carried).await
            } else {
                self.take_there(&carried).await
            }
        };
        let carrying = tokio::select! {
            carrying = attempt => carrying,
            () = cancel.cancelled() => Carrying::Abandoned,
        };
        let result = result_of(&carrying);
        if result != CarryResult::Carried {
            tracing::warn!(
                target: "agent::cameras",
                "The command for camera {} at {} came to {}: {}",
                carried.camera_id,
                carried.agent,
                result,
                detail_of(&carrying)
            );
        }
        result
    }
}
