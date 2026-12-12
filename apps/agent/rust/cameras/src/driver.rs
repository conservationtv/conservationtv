//! What a driver does for one camera (`@conservationtv/cameras/control`, driver.ts and index.ts): the contract's
//! commands, in the contract's units, translated to whatever the camera speaks. A driver holds no session and decides
//! nothing about who may move the camera: the agent does both, above it (control.rs). A call is given up on by
//! dropping its future.

use std::sync::Arc;

use async_trait::async_trait;

use crate::axis::AxisDriver;
use crate::contract::{
    Axes, CameraAxis, CameraCapabilities, CameraCredentials, CameraOptionValues, CameraPosition,
    CameraSettings, Offset, Point, Region,
};

/// What a camera's driver came up against.
#[derive(Debug, Clone, thiserror::Error)]
pub enum CameraError {
    /// A command the camera's driver has no way to carry out: the camera's capabilities never offered it.
    #[error("The camera cannot {0}")]
    Unsupported(String),
    /// The camera did not do what it was asked: unreachable, or too slow.
    #[error("{0}")]
    Failure(String),
    /// The camera answered, and refused what it was asked: a failure too, told apart from not answering.
    #[error("{0}")]
    Refused(String),
}

/// One camera, as its driver reaches it.
#[async_trait]
pub trait CameraDriver: Send + Sync + 'static {
    /// What the camera can do, asked of the camera itself.
    async fn capabilities(&self) -> Result<CameraCapabilities, CameraError>;
    /// Where it points now, on the axes it reports.
    async fn position(&self) -> Result<CameraPosition, CameraError>;
    /// What each of its options is set to now.
    async fn options(&self) -> Result<CameraOptionValues, CameraError>;
    async fn move_to(&self, target: &Axes) -> Result<(), CameraError>;
    async fn move_by(&self, offset: &Offset) -> Result<(), CameraError>;
    async fn move_to_point(&self, point: &Point) -> Result<(), CameraError>;
    async fn move_to_region(&self, region: &Region) -> Result<(), CameraError>;
    /// Keep moving at these velocities until told otherwise, on the axes named and no others: an axis left out keeps
    /// doing whatever it was, such as a move to a place. The agent names only the axes moving, or being stopped, and
    /// stops the camera when its driver goes quiet.
    async fn drive(&self, velocity: &Axes) -> Result<(), CameraError>;
    /// Stop moving on these axes, whether driven or moving to a place. Stopping focus takes the camera off focusing
    /// itself, so the agent names it only when it drove focus.
    async fn stop(&self, axes: &[CameraAxis]) -> Result<(), CameraError>;
    async fn configure(&self, key: &str, value: &str) -> Result<(), CameraError>;
    async fn run(&self, action: &str) -> Result<(), CameraError>;
}

/// A camera whose driver only reads its stream: it reports nothing, and takes no command.
struct Uncontrolled;

fn refuse() -> Result<(), CameraError> {
    Err(CameraError::Unsupported("be controlled".to_owned()))
}

#[async_trait]
impl CameraDriver for Uncontrolled {
    async fn capabilities(&self) -> Result<CameraCapabilities, CameraError> {
        Ok(CameraCapabilities::none())
    }
    async fn position(&self) -> Result<CameraPosition, CameraError> {
        Ok(CameraPosition::default())
    }
    async fn options(&self) -> Result<CameraOptionValues, CameraError> {
        Ok(CameraOptionValues::new())
    }
    async fn move_to(&self, _: &Axes) -> Result<(), CameraError> {
        refuse()
    }
    async fn move_by(&self, _: &Offset) -> Result<(), CameraError> {
        refuse()
    }
    async fn move_to_point(&self, _: &Point) -> Result<(), CameraError> {
        refuse()
    }
    async fn move_to_region(&self, _: &Region) -> Result<(), CameraError> {
        refuse()
    }
    async fn drive(&self, _: &Axes) -> Result<(), CameraError> {
        refuse()
    }
    async fn stop(&self, _: &[CameraAxis]) -> Result<(), CameraError> {
        Ok(())
    }
    async fn configure(&self, _: &str, _: &str) -> Result<(), CameraError> {
        refuse()
    }
    async fn run(&self, _: &str) -> Result<(), CameraError> {
        refuse()
    }
}

/// The driver that controls a camera registered with these settings.
pub fn camera_driver(
    settings: &CameraSettings,
    credentials: Option<&CameraCredentials>,
) -> Arc<dyn CameraDriver> {
    match settings {
        CameraSettings::Axis(axis) => match AxisDriver::new(axis, credentials) {
            Ok(driver) => Arc::new(driver),
            // A host that isn't a URL reaches nothing: the camera answers nothing, and takes no command.
            Err(_) => Arc::new(Uncontrolled),
        },
        CameraSettings::Rtsp(_) => Arc::new(Uncontrolled),
    }
}
