//! How a film is shown: as it was recorded, or on a stage, where only the parts that matter are, on a lit ground.

use crate::cursor::{self, Cursor};
use crate::draw::{Painter, css, lift, rounded};
use crate::ease::{Bezier, lerp};
use crate::take::{self, Node, Rect, Take};
use fframes::{Svgr, svgr};

/// How the camera glides between two looks, and for how long.
const GLIDE: Bezier = Bezier(0.6, 0., 0.2, 1.);
const GLIDES: f64 = 0.8;
/// How much closer the camera creeps over a whole film, so a still moment isn't frozen.
const CREEP: f64 = 0.02;
/// How long the last frame holds.
const TAIL: f64 = 0.6;
/// How much of the frame what the camera looks at fills, and how close it comes to it at most.
const FILLS: f64 = 0.86;
const CLOSEST: f64 = 4.2;

/// What the camera is on: a point of the page, and how many times its size.
#[derive(Debug, Clone, Copy)]
struct Look {
    on: (f64, f64),
    zoom: f64,
}

#[derive(Debug, Clone, Copy, PartialEq)]
pub enum Shot {
    /// The page alone, filling the frame: what its recording is compared with.
    Plain,
    /// 16:9, for guides and marketing.
    Stage,
    /// A stage's parts and pointer with nothing behind them, to lay over something else. The camera stays where all of it
    /// is in the frame, as what a move cut off would show there.
    Clear,
}

/// A take, ready to be shown.
#[derive(Debug)]
pub struct Showing {
    pub take: Take,
    pub shot: Shot,
    pub dark: bool,
    /// How fast it plays: 0.5 is half as fast as it was.
    pub speed: f64,
    /// Around everywhere its parts go, and around where they start.
    extent: Rect,
    first: Rect,
}

impl Showing {
    pub fn new(take: Take, shot: Shot, dark: bool, speed: f64) -> Self {
        let mut showing = Self {
            take,
            shot,
            dark,
            speed,
            extent: Rect::default(),
            first: Rect::default(),
        };
        let take = &showing.take;
        showing.extent = if shot == Shot::Clear {
            // Only what is left of them.
            take.extent(|mut page| {
                showing.stage(&mut page);
                page.painted()
            })
        } else {
            take.extent(|page| take.parts_in(&page))
        };
        showing.first = if take.staging.sheet_all {
            take.extent(|page| take.grounds_in(&page))
        } else {
            take.parts_in(&take.page(0.)).unwrap_or(showing.extent)
        };
        showing
    }

    pub fn seconds(&self) -> f64 {
        self.take.seconds() / self.speed + if self.shot == Shot::Plain { 0. } else { TAIL }
    }

    pub fn draw<'a>(
        &'a self,
        shown: f64,
        (w, h): (f64, f64),
        painter: &mut Painter<'a>,
    ) -> Svgr<'a> {
        let take = &self.take;
        let t = self.within(shown * self.speed);
        let mut page = take.page(t);
        if self.shot == Shot::Plain {
            let drawn = painter.node(&page);
            return svgr!(<g transform={format!("scale({})", w / take.width)}>{drawn}{cursor::plain(take.pointer_at(t))}</g>);
        }
        self.stage(&mut page);
        let look = self.look(shown, t, (w, h));
        let place = format!(
            "translate({} {}) scale({}) translate({} {})",
            w / 2.,
            h / 2.,
            look.zoom,
            -look.on.0,
            -look.on.1
        );
        let mut behind = Vec::new();
        if self.shot == Shot::Stage {
            behind.push(ground(shown, (w, h), self.dark, painter));
            if let Some(room) = take.staging.sheet {
                let sheet = sheet(self.first.grown(room), self.dark);
                behind.push(svgr!(<g transform={place.clone()}>{sheet}</g>));
            }
        }
        let parts = painter.node(&page);
        svgr!(<g>{behind}<g transform={place}>{parts}</g>{self.pointer(t, look, (w, h))}</g>)
    }

    /// Its parts at `t` as a clear film has them, 1920 by 1080, without the pointer: for a reel. `only` keeps nothing but
    /// what is drawn specially by that name.
    pub fn parts<'a>(&'a self, t: f64, only: Option<&str>, painter: &mut Painter<'a>) -> Svgr<'a> {
        let t = self.within(t);
        let mut page = self.take.page(t);
        self.stage(&mut page);
        if let Some(only) = only {
            page.each(&mut |node| {
                if node.special.as_deref() != Some(only) {
                    node.strip();
                }
            });
        }
        let look = self.look(t, t, (1920., 1080.));
        let place = format!(
            "translate(960 540) scale({}) translate({} {})",
            look.zoom, -look.on.0, -look.on.1
        );
        let parts = painter.node(&page);
        svgr!(<g transform={place}>{parts}</g>)
    }

    /// How large those have a page pixel.
    pub fn scale(&self) -> f64 {
        self.look(0., 0., (1920., 1080.)).zoom
    }

    /// The pointer over those: what it looks like, its tip, and how far it is pressed.
    pub fn hand(&self, t: f64) -> Option<(Cursor, (f64, f64), f64)> {
        let t = self.within(t);
        let cursor =
            Cursor::named(self.take.cursor_at(t)).filter(|_| !self.take.staging.no_pointer)?;
        let tip = self.tip(t, self.look(t, t, (1920., 1080.)), (1920., 1080.));
        Some((cursor, tip, cursor::pressed(&self.take.presses, t)))
    }

    fn within(&self, t: f64) -> f64 {
        t.min(self.take.seconds() - 1. / self.take.fps + 1e-9)
    }

    /// Leaves only the film's parts on the page: on a stage with their backgrounds, and in a clear film without any that
    /// are only surfaces.
    fn stage(&self, page: &mut Node) {
        self.keep_parts(page);
        if self.shot == Shot::Clear {
            page.give_way(0.);
        }
    }

    fn keep_parts(&self, node: &mut Node) {
        let Some(part) = node.part() else {
            node.strip();
            node.kids
                .iter_mut()
                .for_each(|child| self.keep_parts(child));
            return;
        };
        let (kind, whole) = (self.take.staging.parts[part].kind.as_deref(), node.rect());
        let clear = self.shot == Shot::Clear;
        node.lifted = matches!(kind, Some("card" | "over")) && !clear;
        if clear {
            node.each(&mut Node::unground);
        }
        if kind == Some("page") {
            node.each(&mut |inner| {
                if inner.rect() == whole {
                    (inner.f, inner.clip, inner.special) = (None, false, None);
                    inner.g.clear();
                }
            });
        } else if kind == Some("card") && clear {
            node.e = None;
            node.sh.clear();
            // The card's own, and the tint of any part of it as wide.
            node.each(&mut |inner| {
                if inner.b[2] > whole.w * 0.95 {
                    (inner.f, inner.special) = (None, None);
                    inner.g.clear();
                }
            });
        }
    }

    /// Where the camera is: it sets off for each look as that begins.
    fn look(&self, shown: f64, t: f64, frame: (f64, f64)) -> Look {
        let (_, h) = frame;
        let closest = self.take.staging.closest.unwrap_or(CLOSEST) * h / 1080.;
        let fit = |around: Rect| Look {
            on: around.centre(),
            zoom: (FILLS * frame.0 / around.w)
                .min(FILLS * h / around.h)
                .min(closest),
        };
        let sheet = self.first.grown(self.take.staging.sheet.unwrap_or(0.));
        let all = fit(if self.shot == Shot::Clear {
            self.extent
        } else {
            self.extent.with(&sheet)
        });
        if self.shot == Shot::Clear {
            return all;
        }
        let aim = |look: &take::Look| match (look.fit, look.on) {
            (Some([x, y, w, h]), _) => fit(Rect { x, y, w, h }),
            (None, Some(on)) => Look {
                on,
                zoom: look.zoom.unwrap_or(1.) * h / 1080.,
            },
            _ => all,
        };
        let mut looks = self.take.looks.iter();
        let mut look = match self.take.looks.first() {
            Some(first) if first.at == 0. => looks.next().map_or(all, aim),
            _ => all,
        };
        for next in looks {
            let p = GLIDE.over((t - next.at) / self.speed, GLIDES);
            let to = aim(next);
            look.on = (lerp(look.on.0, to.on.0, p), lerp(look.on.1, to.on.1, p));
            look.zoom = lerp(look.zoom, to.zoom, p);
        }
        look.zoom *= 1. + CREEP * (shown / self.seconds() - 0.5);
        look
    }

    fn pointer<'a>(&self, t: f64, look: Look, (w, h): (f64, f64)) -> Svgr<'a> {
        let staging = &self.take.staging;
        let Some(cursor) = Cursor::named(self.take.cursor_at(t)).filter(|_| !staging.no_pointer)
        else {
            return Svgr::empty();
        };
        cursor::staged(
            cursor,
            self.tip(t, look, (w, h)),
            2.5 * h / 1080.,
            cursor::pressed(&self.take.presses, t),
        )
    }

    fn tip(&self, t: f64, look: Look, (w, h): (f64, f64)) -> (f64, f64) {
        let (x, y) = self.take.pointer_at(t);
        let (dx, dy) = self.take.staging.nudge;
        (
            w / 2. + (x + dx - look.on.0) * look.zoom,
            h / 2. + (y + dy - look.on.1) * look.zoom,
        )
    }
}

/// A lifted panel in the page's own colour (packages/ui's `--background`).
fn sheet<'a>(rect: Rect, dark: bool) -> Svgr<'a> {
    let fill = if dark { [30., 30., 28., 1.] } else { [255.; 4] };
    svgr!(<g>{lift(rect, 16., dark)}<path d={rounded(rect, [16.; 4])} fill={css(fill)} /></g>)
}

/// The studio's own canvas (packages/ui's canvas.css), spread over the frame: its light from the top left, drifting a
/// little, through its grain.
fn ground<'a>(shown: f64, (w, h): (f64, f64), dark: bool, painter: &mut Painter<'a>) -> Svgr<'a> {
    let base = if dark { "#1f1d1a" } else { "#fbf3ee" };
    let glows = if dark {
        [
            ("#eb8700", 0.17, 0.04, 0.0, 0.62),
            ("#eb3c28", 0.14, 0.0, 0.62, 0.66),
            ("#b9197d", 0.13, 1.0, 1.0, 0.6),
        ]
    } else {
        [
            ("#ffe2a0", 0.95, 0.04, 0.0, 0.62),
            ("#ffb9a8", 0.7, 0.0, 0.66, 0.66),
            ("#f0b4d4", 0.5, 1.0, 1.0, 0.6),
        ]
    };
    let lights: Vec<Svgr<'a>> = glows
        .iter()
        .enumerate()
        .map(|(i, (color, strength, x, y, reach))| {
            let id = format!("glow{i}");
            let turn = shown * 0.35 + i as f64 * 2.1;
            let (cx, cy) = (w * x + turn.sin() * w * 0.03, h * y + turn.cos() * h * 0.04);
            svgr!(
                <g>
                    <defs>
                        <radialGradient id={id.clone()} gradientUnits="userSpaceOnUse" cx={cx} cy={cy} r={w * reach}>
                            <stop offset="0" stop-color={*color} stop-opacity={*strength} />
                            <stop offset="0.35" stop-color={*color} stop-opacity={strength * 0.52} />
                            <stop offset="0.7" stop-color={*color} stop-opacity={strength * 0.13} />
                            <stop offset="1" stop-color={*color} stop-opacity="0" />
                        </radialGradient>
                    </defs>
                    <rect width={w} height={h} fill={format!("url(#{id})")} />
                </g>
            )
        })
        .collect();
    let grain = painter.grain(Rect { x: 0., y: 0., w, h }, 360. * h / 1080.);
    svgr!(<g><rect width={w} height={h} fill={base} />{lights}<g opacity={if dark { 0.07 } else { 0.4 }}>{grain}</g></g>)
}
