//! The pointer. On a stage it is drawn at a size of its own, whatever the camera does, as the app would show it: a hand
//! over what can be pressed, an open one over what can be dragged, a closed one dragging it.

use crate::ease::EASE_IN_OUT;
use fframes::{Svgr, svgr};

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Cursor {
    Arrow,
    Hand,
    Open,
    Closed,
    /// Over what can be typed in.
    Beam,
    /// Over an edge that moves sideways, and one that moves up and down.
    Across,
    Down,
    Cross,
}

impl Cursor {
    /// The one CSS names so, or none for `none`.
    pub fn named(css: &str) -> Option<Self> {
        Some(match css {
            "none" => return None,
            "pointer" => Self::Hand,
            "grab" => Self::Open,
            "grabbing" | "move" => Self::Closed,
            "text" => Self::Beam,
            "col-resize" | "ew-resize" | "e-resize" | "w-resize" => Self::Across,
            "row-resize" | "ns-resize" | "n-resize" | "s-resize" => Self::Down,
            "crosshair" => Self::Cross,
            _ => Self::Arrow,
        })
    }
}

const BEAM: &str = "M-3.4 -9.5C-1.6 -9.5 -0.7 -9 -0.7 -7.8V7.8C-0.7 9 -1.6 9.5 -3.4 9.5V10.8C-1.7 10.8 -0.6 10.4 0 9.6C0.6 10.4 1.7 10.8 3.4 10.8V9.5C1.6 9.5 0.7 9 0.7 7.8V-7.8C0.7 -9 1.6 -9.5 3.4 -9.5V-10.8C1.7 -10.8 0.6 -10.4 0 -9.6C-0.6 -10.4 -1.7 -10.8 -3.4 -10.8Z";
const ACROSS: &str = "M-10 0L-5 -5V-1.4H-1.2V-7H1.2V-1.4H5V-5L10 0L5 5V1.4H1.2V7H-1.2V1.4H-5V5Z";
const DOWN: &str = "M0 -10L5 -5H1.4V-1.2H7V1.2H1.4V5H5L0 10L-5 5H-1.4V1.2H-7V-1.2H-1.4V-5H-5Z";
const CROSS: &str = "M-0.9 -10H0.9V-0.9H10V0.9H0.9V10H-0.9V0.9H-10V-0.9H-0.9Z";
const ARROW: &str = "M0 0V17.2L4.2 13.3L6.9 19.6L9.9 18.3L7.2 12.1H13Z";
// The hands' outlines, and the lines between their fingers, after Lucide's pointer, hand and hand-grab (ISC licence).
const HAND: &str = "M6 14V4a2 2 0 0 1 4 0V9a2 2 0 0 1 4 0V10a2 2 0 0 1 4 0V11a2 2 0 0 1 4 0V14a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L6 14Z";
const HAND_LINES: &str = "M10 9V12M14 10V12M18 11V12.5";
const OPEN: &str = "M6 14V6a2 2 0 0 1 4 0V4a2 2 0 0 1 4 0V6a2 2 0 0 1 4 0V8a2 2 0 0 1 4 0V14a8 8 0 0 1-8 8h-2c-2.8 0-4.5-.86-5.99-2.34l-3.6-3.6a2 2 0 0 1 2.83-2.82L6 14Z";
const OPEN_LINES: &str = "M10 6V11M14 6V10.5M18 8V11.5";
const CLOSED: &str = "M6 14V9a2 2 0 0 1 4 0V8a2 2 0 0 1 4 0V9a2 2 0 0 1 4 0V11a2 2 0 0 1 4 0V14a8 8 0 0 1-8 8h-4a8 8 0 0 1-8-8a2 2 0 0 1 4 0Z";
const CLOSED_LINES: &str = "M10 9V12M14 9V12M18 11V12.5";

/// The pointer as the recordings have it: an arrow, its tip at `at` (src/cursor.ts).
pub fn plain<'a>((x, y): (f64, f64)) -> Svgr<'a> {
    let place = format!("translate({x} {y})");
    svgr!(<path transform={place} d={ARROW} fill="#111111" stroke="#ffffff" stroke-width="1.4" stroke-linejoin="round" />)
}

/// The pointer on a stage, `size` times its usual, and `pressed` (0 to 1) into a press, which draws it in a little.
pub fn staged<'a>(cursor: Cursor, (x, y): (f64, f64), size: f64, pressed: f64) -> Svgr<'a> {
    // Each points from a place of its own.
    let (outline, lines, (tx, ty)) = match cursor {
        Cursor::Arrow => (ARROW, "", (0., 0.)),
        Cursor::Hand => (HAND, HAND_LINES, (8., 2.6)),
        Cursor::Open => (OPEN, OPEN_LINES, (12., 11.)),
        Cursor::Closed => (CLOSED, CLOSED_LINES, (12., 11.)),
        Cursor::Beam => (BEAM, "", (0., 0.)),
        Cursor::Across => (ACROSS, "", (0., 0.)),
        Cursor::Down => (DOWN, "", (0., 0.)),
        Cursor::Cross => (CROSS, "", (0., 0.)),
    };
    let scale = size * (1. - 0.12 * pressed);
    let place = format!(
        "translate({x} {y}) scale({scale}) translate({} {})",
        -tx, -ty
    );
    let seams: Svgr<'a> = if lines.is_empty() {
        Svgr::empty()
    } else {
        svgr!(<path d={lines} fill="none" stroke="#ffffff" stroke-opacity="0.75" stroke-width="1" stroke-linecap="round" />)
    };
    // The outline is behind the thin ones, which it would cover.
    let thin: Svgr<'a> = if matches!(cursor, Cursor::Beam | Cursor::Cross) {
        svgr!(<path d={outline} fill="#1c1613" />)
    } else {
        Svgr::empty()
    };
    svgr!(
        <g transform={place}>
            <defs>
                <filter id="cursor-shadow" filterUnits="userSpaceOnUse" x="-18" y="-18" width="54" height="56">
                    <feGaussianBlur stdDeviation="1.6" />
                </filter>
            </defs>
            <path d={outline} transform="translate(0 1.8)" fill="#000000" fill-opacity="0.32" filter="url(#cursor-shadow)" />
            <path d={outline} fill="#1c1613" stroke="#ffffff" stroke-width="1.5" stroke-linejoin="round" />
            {thin}
            {seams}
        </g>
    )
}

/// How far into being pressed the pointer is, where it is down during each of `presses`.
pub fn pressed(presses: &[(f64, f64)], t: f64) -> f64 {
    const QUICK: f64 = 0.09;
    presses
        .iter()
        .map(|(down, up)| {
            EASE_IN_OUT.over(t - down + 0.03, QUICK) * (1. - EASE_IN_OUT.over(t - up, QUICK * 1.6))
        })
        .fold(0., f64::max)
}
