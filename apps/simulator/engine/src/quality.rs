//! Per-camera rendering policy. The CLI and library preserve the original path by default.
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize, clap::ValueEnum)]
#[serde(rename_all = "lowercase")]
pub enum Quality {
    #[default]
    Auto,
    Performance,
    Balanced,
    High,
    Ultra,
}

impl Quality {
    pub fn label(self) -> &'static str {
        match self {
            Self::Auto => "Auto",
            Self::Performance => "Performance",
            Self::Balanced => "Balanced",
            Self::High => "High",
            Self::Ultra => "Ultra",
        }
    }

    pub(crate) fn initial(self) -> Self {
        match self {
            Self::Auto
                if cfg!(all(
                    target_os = "linux",
                    any(target_arch = "arm", target_arch = "aarch64")
                )) =>
            {
                Self::Performance
            }
            Self::Auto => Self::Balanced,
            other => other,
        }
    }
}

/// Count only frames that actually required rendering. Idle repeats of a 10 Hz
/// animation are not evidence that a more expensive shader will fit.
#[derive(Default)]
pub(crate) struct Budget {
    count: usize,
    mean: f64,
    slow: usize,
}

impl Budget {
    pub fn measure(&mut self, current: Quality, ms: f64, budget: f64) -> Quality {
        self.count += 1;
        if self.count <= 3 {
            return current;
        }
        self.mean += (ms - self.mean) / (self.count - 3).min(12) as f64;
        self.slow = if ms > budget * 0.85 { self.slow + 1 } else { 0 };
        let next = match current {
            Quality::High if self.slow >= 3 || (self.count >= 15 && self.mean > budget * 0.75) => {
                Quality::Balanced
            }
            Quality::Balanced if self.count >= 60 && self.mean < budget * 0.30 => Quality::High,
            _ => return current,
        };
        *self = Self::default();
        next
    }
}
