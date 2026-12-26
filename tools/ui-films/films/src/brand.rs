//! The conservation.tv mark: swaying (packages/ui's brand-mark.tsx) and being painted on (brushed-brand-mark.tsx).

use crate::ease::{Bezier, EASE_IN_OUT};
use crate::take::Rect;
use fframes::{Svgr, svgr};

const WAVES: [&str; 3] = [
    "M0 32.3948C8.12718 20.2284 19.5443 11.0589 31.222 11.0589C41.3851 11.0589 49.7729 17.1665 56.988 24.1536C63.8285 30.9127 70.6364 36.6294 79.6268 37.7532C74.3824 40.0985 69.3497 41.2874 64.4311 41.2874C55.4081 41.2874 49.1051 37.7369 42.8835 34.2026C36.1081 30.2775 29.235 26.4338 19.8701 26.4338C13.453 26.4338 6.61249 28.4371 0 32.3948Z",
    "M33.2253 7.70372C39.9356 2.57334 47.2647 0 54.5286 0C64.6265 0 71.5159 5.55384 78.2099 12.1012C85.5553 19.414 93.4707 27.1666 105.23 27.1666C106.777 27.1666 108.243 27.0526 109.644 26.906C101.858 32.3296 93.9267 35.0658 86.9396 35.0658C76.4509 35.0658 68.6006 28.7301 61.8252 22.1665C53.926 14.3325 44.8542 7.21511 33.2253 7.70372Z",
    "M84.2033 12.3779C88.0307 9.42998 92.2653 8.04559 96.5162 8.04559C102.103 8.04559 106.288 10.4723 109.937 13.6646C113.08 16.4822 116.37 19.0881 120.311 20.2445C115.686 22.5898 111.093 23.6322 106.875 23.6322C100.23 23.6322 94.8712 21.0914 90.5063 17.5246C88.3076 15.7004 86.1903 13.8926 84.2033 12.3779Z",
];

/// Each wave's brush: the way along it, and how wide it is.
const BRUSHES: [(&str, f64); 3] = [
    (
        "-3 34.6 1.6 30.8 7.1 26.2 12.5 22.9 18 20.7 23.4 19.5 28.9 19.4 34.4 20.5 39.8 22.5 45.3 25.3 50.7 28.5 56.2 31.8 61.7 34.9 67.1 37 72.6 38 78 38 84 37.9",
        25.,
    ),
    (
        "28.9 8.5 34.8 7.1 40 5.9 45.2 5.7 50.5 6.5 55.7 8.3 61 11.1 66.2 14.5 71.4 18.1 76.7 21.8 81.9 25.1 87.2 27.7 92.4 29.2 97.6 29.6 102.9 29 108.1 27.5 113.9 25.8",
        28.,
    ),
    (
        "79 11.8 84.9 12.4 87.4 12.6 89.9 13.1 92.4 13.7 94.8 14.3 97.3 14.9 99.8 15.5 102.3 16.1 104.7 16.8 107.2 17.6 109.7 18.5 112.2 19.3 114.6 20 117.1 20.3 119.6 20.3 125.6 20.3",
        18.,
    ),
];

const WIDTH: f64 = 121.;
/// How long the gradient takes one way.
const SWAY: f64 = 6.;

/// The logo's gradient, 30% wider than it and `t` seconds into drifting from one end to the other and back.
fn paint<'a>(id: &str, t: f64) -> Svgr<'a> {
    let turn = (t.max(0.) / SWAY) % 2.;
    let x = -0.3 * WIDTH * EASE_IN_OUT.at(if turn > 1. { 2. - turn } else { turn });
    svgr!(
        <linearGradient id={id.to_owned()} gradientUnits="userSpaceOnUse" x1={x} y1="0" x2={x + 1.3 * WIDTH} y2="0">
            <stop offset="0" stop-color="#ffce51" />
            <stop offset="0.5" stop-color="#ff715b" />
            <stop offset="1" stop-color="#c43f98" />
        </linearGradient>
    )
}

/// From the logo's own units to its place on the page.
fn place(rect: Rect) -> String {
    format!("translate({} {}) scale({})", rect.x, rect.y, rect.w / WIDTH)
}

pub fn swaying<'a>(rect: Rect, t: f64, id: &str) -> Svgr<'a> {
    let waves: Vec<Svgr<'a>> = WAVES
        .iter()
        .map(|wave| svgr!(<path d={*wave} fill={format!("url(#{id})")} />))
        .collect();
    svgr!(<g transform={place(rect)}><defs>{paint(id, t)}</defs>{waves}</g>)
}

/// The logo `t` seconds into being painted on, one wave after another.
pub fn brushed<'a>(rect: Rect, t: f64, id: &str) -> Svgr<'a> {
    let bristles = format!("{id}-bristles");
    let waves: Vec<Svgr<'a>> = WAVES
        .iter()
        .zip(BRUSHES)
        .enumerate()
        .map(|(i, (wave, (spine, width)))| {
            let since = t - 0.15 - 0.225 * i as f64;
            if since <= 0. {
                return Svgr::empty();
            }
            let mask = format!("{id}-wave{i}");
            let drawn = along(spine, Bezier(0.3, 0.6, 0.35, 1.).over(since, 0.6));
            let landed = (since / 0.05).min(1.);
            svgr!(
                <g>
                    <defs>
                        <mask id={mask.clone()} maskUnits="userSpaceOnUse" x="-20" y="-20" width="161" height="82">
                            <path d={drawn} fill="none" stroke="#ffffff" stroke-width={width} stroke-linecap="round" stroke-linejoin="round" opacity={landed} filter={format!("url(#{bristles})")} />
                        </mask>
                    </defs>
                    <path d={*wave} fill={format!("url(#{id})")} mask={format!("url(#{mask})")} />
                </g>
            )
        })
        .collect();
    svgr!(
        <g transform={place(rect)}>
            <defs>
                {paint(id, t)}
                <filter id={bristles} filterUnits="userSpaceOnUse" x="-20" y="-20" width="161" height="82">
                    <feTurbulence type="fractalNoise" baseFrequency="0.8" numOctaves="2" seed="4" result="noise" />
                    <feDisplacementMap in="SourceGraphic" in2="noise" scale="4" xChannelSelector="R" yChannelSelector="G" />
                </filter>
            </defs>
            {waves}
        </g>
    )
}

/// The first `part` of a line through `points`.
fn along(points: &str, part: f64) -> String {
    let numbers: Vec<f64> = points
        .split(' ')
        .map(|n| n.parse().expect("a number"))
        .collect();
    let points: Vec<(f64, f64)> = numbers.chunks(2).map(|p| (p[0], p[1])).collect();
    let length = |a: (f64, f64), b: (f64, f64)| (b.0 - a.0).hypot(b.1 - a.1);
    let whole: f64 = points.windows(2).map(|p| length(p[0], p[1])).sum();
    let mut left = whole * part;
    let mut d = format!("M{} {}", points[0].0, points[0].1);
    for pair in points.windows(2) {
        let step = length(pair[0], pair[1]);
        let p = (left / step).min(1.);
        d += &format!(
            "L{} {}",
            pair[0].0 + (pair[1].0 - pair[0].0) * p,
            pair[0].1 + (pair[1].1 - pair[0].1) * p
        );
        left -= step;
        if left <= 0. {
            break;
        }
    }
    d
}
