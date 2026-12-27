//! The videos' own canvas: warm, with four soft lights that each drift on their own. It is the same as the one in the
//! video style's crate (`tools/videos`, `canvas.rs`), without what its ripples do to it.

use fframes::{Svgr, svgr};

/// One soft light: where it rests, how far it wanders, and how fast.
struct Light {
    fill: &'static str,
    rest: (f64, f64),
    radius: f64,
    wander: f64,
    pace: f64,
    phase: f64,
}

const LIGHTS: [Light; 4] = [
    Light {
        fill: "url(#cFar)",
        rest: (1780., -120.),
        radius: 760.,
        wander: 170.,
        pace: 0.55,
        phase: 0.4,
    },
    Light {
        fill: "url(#cMid)",
        rest: (980., 1330.),
        radius: 700.,
        wander: 260.,
        pace: 0.47,
        phase: 2.1,
    },
    Light {
        fill: "url(#cNear)",
        rest: (220., 1150.),
        radius: 880.,
        wander: 150.,
        pace: 0.6,
        phase: 4.4,
    },
    Light {
        fill: "url(#cMid)",
        rest: (-180., 380.),
        radius: 560.,
        wander: 190.,
        pace: 0.52,
        phase: 5.3,
    },
];

impl Light {
    /// It wanders on two slow sines per axis, so it never visibly repeats, and swells a little as it goes.
    fn at<'a>(&self, t: f64) -> Svgr<'a> {
        let (s, phase) = (t * self.pace, self.phase);
        let x = self.rest.0
            + self.wander
                * (0.62 * (s * 0.83 + phase).sin() + 0.38 * (s * 1.71 + phase * 2.3).sin());
        let y = self.rest.1
            + self.wander
                * 0.7
                * (0.62 * (s * 1.07 + phase * 1.7).cos() + 0.38 * (s * 1.93 + phase).sin());
        let swell = 1. + 0.07 * (s * 0.61 + phase * 3.1).sin();
        svgr!(<circle cx={x} cy={y} r={self.radius * swell} fill={self.fill} />)
    }
}

/// The canvas `t` seconds into the video, 1920 by 1080.
pub fn canvas<'a>(t: f64) -> Svgr<'a> {
    let lights: Vec<Svgr<'a>> = LIGHTS.iter().map(|light| light.at(t)).collect();
    svgr!(
        <g>
            <defs>
                <linearGradient id="cBg" x1="0" y1="0" x2="0" y2="1">
                    <stop offset="0" stop-color="#fbf4f2" />
                    <stop offset="1" stop-color="#f8efef" />
                </linearGradient>
                <radialGradient id="cNear">
                    <stop offset="0" stop-color="#ffe8ba" stop-opacity="0.95" />
                    <stop offset="0.35" stop-color="#ffd9b8" stop-opacity="0.55" />
                    <stop offset="0.7" stop-color="#ffc2b5" stop-opacity="0.16" />
                    <stop offset="1" stop-color="#ffc2b5" stop-opacity="0" />
                </radialGradient>
                <radialGradient id="cMid">
                    <stop offset="0" stop-color="#ffc2b5" stop-opacity="0.5" />
                    <stop offset="0.45" stop-color="#ffc2b5" stop-opacity="0.2" />
                    <stop offset="1" stop-color="#ffc2b5" stop-opacity="0" />
                </radialGradient>
                <radialGradient id="cFar">
                    <stop offset="0" stop-color="#fcd3b9" stop-opacity="0.6" />
                    <stop offset="0.5" stop-color="#ffc2b5" stop-opacity="0.2" />
                    <stop offset="1" stop-color="#ffc2b5" stop-opacity="0" />
                </radialGradient>
            </defs>
            <rect width="1920" height="1080" fill="url(#cBg)" />
            {lights}
        </g>
    )
}
