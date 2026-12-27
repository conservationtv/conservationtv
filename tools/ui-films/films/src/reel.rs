//! Many films in one: pieces of them on a timeline, each moving from place to place, under one pointer that goes from each
//! film's own to the next's. `--reel` names the JSON that says what is where, when.

use crate::canvas::canvas;
use crate::cursor::{self, Cursor};
use crate::draw::{Painter, grain, rounded};
use crate::ease::{Bezier, EASE_IN_OUT, lerp};
use crate::shot::{Shot, Showing};
use crate::take::{Rect, Take};
use crate::{FilmsMedia, draw::css};
use fframes::{AudioMap, Color, Duration, FFramesContext, Frame, Svgr, Video, svgr};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::Path;

/// How a piece goes from one place to the next, unless it says otherwise: off at once, and long in settling.
const GLIDE: [f64; 4] = [0.5, 0., 0.1, 1.];
/// How much the pointer bows out of a straight line between two films, for how far it goes.
const BOW: f64 = 0.08;
/// The longest the pointer takes between two films: where there is more time, it rests first.
const REACH: f64 = 0.6;
const WHOLE: Rect = Rect {
    x: 0.,
    y: 0.,
    w: 1920.,
    h: 1080.,
};

/// Where a piece is at a moment. It is there from its first to its last.
#[derive(Debug, Clone, Deserialize)]
struct Key {
    t: f64,
    x: f64,
    y: f64,
    w: f64,
    #[serde(default = "one")]
    o: f64,
    /// How much of its width is there, from the left.
    #[serde(default = "one")]
    wipe: f64,
    /// How much of what is behind its words is there: its fills, borders and shadows.
    #[serde(default = "one")]
    surfaces: f64,
    /// How it gets here from the one before.
    ease: Option<[f64; 4]>,
}

fn one() -> f64 {
    1.
}

#[derive(Debug, Clone, Deserialize)]
struct Crop {
    x: f64,
    y: f64,
    w: f64,
    h: f64,
    #[serde(default)]
    radius: f64,
}

#[derive(Debug, Clone, Deserialize)]
struct Piece {
    film: String,
    /// What of the film's 1920 × 1080 it is.
    crop: Option<Crop>,
    /// Only what the film draws specially by this name (`brushed`, the logo), without the page around it.
    only: Option<String>,
    /// It goes with the reel's own words, which are the same size whatever `scale` the rest is.
    #[serde(default)]
    unscaled: bool,
    keys: Vec<Key>,
    /// When in the reel it is when in the film. Two at one moment of the reel are a cut.
    time: Vec<(f64, f64)>,
}

/// The pointer is as the piece's film has it, for this long.
#[derive(Debug, Clone, Deserialize)]
struct Hand {
    from: f64,
    to: f64,
    piece: usize,
    /// Whether it comes in, or goes out, by fading where it is, rather than from or to its neighbour's place.
    #[serde(default)]
    comes: bool,
    #[serde(default)]
    goes: bool,
}

/// What is said, written along the bottom for as long as it is.
#[derive(Debug, Clone, Deserialize)]
struct Subtitle {
    from: f64,
    to: f64,
    text: String,
    /// How wide its words are, which is for whoever has the font to measure.
    width: f64,
}

/// Words of the reel's own, as on its title: from their left, on their line.
#[derive(Debug, Clone, Deserialize)]
struct Words {
    from: f64,
    to: f64,
    text: String,
    x: f64,
    y: f64,
    size: f64,
    weight: u16,
    /// What is between its letters, over their own.
    #[serde(default)]
    tracking: f64,
    color: [f64; 4],
}

#[derive(Debug, Deserialize)]
pub struct Reel {
    seconds: f64,
    background: [f64; 4],
    /// How much of the videos' canvas is over the background, by when.
    #[serde(default)]
    canvas: Vec<(f64, f64)>,
    theme: String,
    pieces: Vec<Piece>,
    pointer: Vec<Hand>,
    #[serde(default)]
    words: Vec<Words>,
    #[serde(default)]
    subtitles: Vec<Subtitle>,
    /// How large everything but the subtitles is, from the top: less than whole leaves them room beneath.
    #[serde(default = "one")]
    scale: f64,
    #[serde(skip)]
    films: HashMap<String, Showing>,
}

impl Piece {
    /// Through each of its times, never backwards between two, and changing speed gradually but at a cut.
    fn film_time(&self, t: f64) -> f64 {
        let times = &self.time;
        let after = times.partition_point(|(at, _)| *at <= t);
        let Some(before) = after.checked_sub(1) else {
            return times.first().map_or(0., |(_, film)| *film);
        };
        let Some((b, to)) = times.get(after) else {
            return times[before].1;
        };
        let (a, from) = times[before];
        let rate = |i: usize| -> Option<f64> {
            let ((a, from), (b, to)) = (times.get(i)?, times.get(i + 1)?);
            (b > a).then(|| (to - from) / (b - a))
        };
        // The harmonic mean of the speeds either side, which keeps it from going past a point it is to stop at.
        let through = |one: Option<f64>, other: Option<f64>| match (one, other) {
            (Some(one), Some(other)) if one * other > 0. => 2. * one * other / (one + other),
            (Some(_), Some(_)) => 0.,
            (one, other) => one.or(other).unwrap_or(0.),
        };
        let along = rate(before);
        let long = b - a;
        let leaves = through(before.checked_sub(1).and_then(rate), along) * long;
        let arrives = through(along, rate(after)) * long;
        let p = (t - a) / long;
        let (p2, p3) = (p * p, p * p * p);
        from * (2. * p3 - 3. * p2 + 1.)
            + leaves * (p3 - 2. * p2 + p)
            + to * (3. * p2 - 2. * p3)
            + arrives * (p3 - p2)
    }

    /// Where it is, if it is there at all.
    fn at(&self, t: f64) -> Option<Key> {
        let after = self.keys.partition_point(|key| key.t <= t);
        let (from, to) = (self.keys.get(after.checked_sub(1)?)?, self.keys.get(after)?);
        let [a, b, c, d] = to.ease.unwrap_or(GLIDE);
        let p = Bezier(a, b, c, d).over(t - from.t, to.t - from.t);
        // What goes is nearly gone as what comes in its place is seen, so words are hardly read through others.
        let even = (t - from.t) / (to.t - from.t);
        let faded = if to.o < from.o {
            EASE_IN_OUT.at(even / 0.55)
        } else {
            EASE_IN_OUT.at((even - 0.1) / 0.65)
        };
        Some(Key {
            t,
            x: lerp(from.x, to.x, p),
            y: lerp(from.y, to.y, p),
            w: lerp(from.w, to.w, p),
            o: lerp(from.o, to.o, faded),
            wipe: lerp(from.wipe, to.wipe, p),
            surfaces: lerp(from.surfaces, to.surfaces, p),
            ease: None,
        })
    }

    fn cut(&self) -> Rect {
        self.crop.as_ref().map_or(WHOLE, |crop| Rect {
            x: crop.x,
            y: crop.y,
            w: crop.w,
            h: crop.h,
        })
    }
}

impl Reel {
    pub fn read(file: &Path, takes: &Path) -> Result<Self, Box<dyn std::error::Error>> {
        let mut reel: Self = serde_json::from_reader(std::fs::File::open(file)?)?;
        for piece in &reel.pieces {
            if reel.films.contains_key(&piece.film) {
                continue;
            }
            let folder = takes.join(format!("{}-{}", piece.film, reel.theme));
            let take = Take::read(&folder).map_err(|error| format!("{}: {error}", piece.film))?;
            let dark = reel.theme == "dark";
            reel.films.insert(
                piece.film.clone(),
                Showing::new(take, Shot::Clear, dark, 1.),
            );
        }
        Ok(reel)
    }

    /// The film's own pointer, where the piece puts it: what it looks like, its tip, and how far it is pressed.
    fn own_hand(&self, hand: &Hand, t: f64) -> Option<(Cursor, (f64, f64), f64)> {
        let piece = &self.pieces[hand.piece];
        // Where the piece is just before it is there, or just after, is where it comes or goes.
        let (first, last) = (piece.keys.first()?.t, piece.keys.last()?.t);
        let place = piece.at(t.clamp(first, last - 1e-6))?;
        let (cursor, (x, y), pressed) = self.films[&piece.film].hand(piece.film_time(t))?;
        let (cut, k) = (piece.cut(), place.w / piece.cut().w);
        Some((
            cursor,
            (place.x + (x - cut.x) * k, place.y + (y - cut.y) * k),
            pressed,
        ))
    }

    fn pointer<'a>(&self, t: f64) -> Svgr<'a> {
        let hands = &self.pointer;
        let next = hands.partition_point(|hand| hand.from <= t);
        let last = next.checked_sub(1).map(|i| &hands[i]);
        let next = hands.get(next);
        const FADE: f64 = 0.2;
        let (hand, opacity) = match (last, next) {
            (Some(own), _) if t <= own.to => (self.own_hand(own, t), 1.),
            (Some(from), Some(to)) if !from.goes && !to.comes => {
                let ends = (self.own_hand(from, from.to), self.own_hand(to, to.from));
                let (Some((shape, a, _)), Some((other, b, _))) = ends else {
                    return Svgr::empty();
                };
                let long = (to.from - from.to).min(REACH);
                let p = ((t - (to.from - long)) / long).max(0.);
                // As a hand moves: slow, quick, slow.
                let q = p * p * p * (10. - 15. * p + 6. * p * p);
                let bow = (p * std::f64::consts::PI).sin() * BOW;
                let at = (
                    lerp(a.0, b.0, q) + (b.1 - a.1) * bow,
                    lerp(a.1, b.1, q) - (b.0 - a.0) * bow,
                );
                let way = if p < 0.15 {
                    shape
                } else if p > 0.85 {
                    other
                } else {
                    Cursor::Arrow
                };
                (Some((way, at, 0.)), 1.)
            }
            (Some(from), _) if from.goes && t < from.to + FADE => {
                (self.own_hand(from, from.to), 1. - (t - from.to) / FADE)
            }
            (_, Some(to)) if to.comes && t > to.from - FADE => {
                (self.own_hand(to, to.from), 1. - (to.from - t) / FADE)
            }
            _ => (None, 0.),
        };
        let Some((cursor, tip, pressed)) = hand else {
            return Svgr::empty();
        };
        let drawn = cursor::staged(cursor, tip, 2.5, pressed);
        svgr!(<g opacity={opacity}>{drawn}</g>)
    }

    fn ground<'a>(&'a self, t: f64, media: &'a FilmsMedia) -> Svgr<'a> {
        let after = self.canvas.partition_point(|(at, _)| *at <= t);
        let before = after.checked_sub(1).and_then(|i| self.canvas.get(i));
        let there = match (before, self.canvas.get(after)) {
            (Some((a, from)), Some((b, to))) => lerp(*from, *to, EASE_IN_OUT.at((t - a) / (b - a))),
            (Some((_, only)), None) | (None, Some((_, only))) => *only,
            (None, None) => 0.,
        };
        if there <= 0. {
            return Svgr::empty();
        }
        // Too fine to see, it keeps such soft light from showing in steps.
        let grain = grain(media, "canvas-grain".to_owned(), WHOLE, 360.);
        svgr!(<g opacity={there}>{canvas(t)}<g opacity="0.15">{grain}</g></g>)
    }

    /// They rise a little into place, and go where they are.
    fn written<'a>(&self, t: f64) -> Vec<Svgr<'a>> {
        let there = self
            .words
            .iter()
            .filter(|words| words.from <= t && t < words.to);
        there
            .map(|words| {
                let comes = EASE_IN_OUT.at((t - words.from) / 0.45);
                let goes = EASE_IN_OUT.at((words.to - t) / 0.25);
                let y = words.y + (1. - comes) * 24.;
                svgr!(
                    <text x={words.x} y={y} opacity={comes.min(goes)} font-family="Figtree" font-size={words.size} font-weight={words.weight.to_string()} letter-spacing={words.tracking} fill={css(words.color)}>{words.text.clone()}</text>
                )
            })
            .collect()
    }

    fn subtitle<'a>(&self, t: f64) -> Svgr<'a> {
        const FADE: f64 = 0.18;
        let Some(said) = self
            .subtitles
            .iter()
            .find(|said| said.from <= t && t < said.to)
        else {
            return Svgr::empty();
        };
        let opacity = ((t - said.from) / FADE).min((said.to - t) / FADE).min(1.);
        let (w, h) = (said.width + 64., 74.);
        let behind = Rect {
            x: 960. - w / 2.,
            y: 970.,
            w,
            h,
        };
        svgr!(
            <g opacity={opacity}>
                <path d={rounded(behind, [16.; 4])} fill="rgb(46,38,33)" />
                <text x="960" y="1021" text-anchor="middle" font-family="Figtree" font-size="40" font-weight="500" fill="#ffffff">{said.text.clone()}</text>
            </g>
        )
    }

    fn draw<'a>(&'a self, t: f64, media: &'a FilmsMedia) -> Svgr<'a> {
        let mut ids = 0;
        let mut drawn: Vec<Svgr<'a>> = Vec::new();
        let mut unscaled: Vec<Svgr<'a>> = Vec::new();
        for (number, piece) in self.pieces.iter().enumerate() {
            let Some(place) = piece.at(t).filter(|place| place.o > 0. && place.wipe > 0.) else {
                continue;
            };
            let showing = &self.films[&piece.film];
            let mut painter = Painter {
                media,
                take: &showing.take,
                dark: showing.dark,
                ids,
                surfaces: place.surfaces,
                edged: (self.background[..3] == [255.; 3])
                    .then(|| showing.scale() * place.w / piece.cut().w),
            };
            let parts = showing.parts(piece.film_time(t), piece.only.as_deref(), &mut painter);
            ids = painter.ids;
            let cut = piece.cut();
            let k = place.w / cut.w;
            let put = format!(
                "translate({} {}) scale({k}) translate({} {})",
                place.x, place.y, -cut.x, -cut.y
            );
            let mut within = if piece.crop.is_some() {
                let id = format!("piece{number}");
                let radius = piece.crop.as_ref().map_or(0., |crop| crop.radius);
                svgr!(
                    <g>
                        <defs><clipPath id={id.clone()}><path d={rounded(cut, [radius; 4])} /></clipPath></defs>
                        <g clip-path={format!("url(#{id})")}>{parts}</g>
                    </g>
                )
            } else {
                parts
            };
            if place.wipe < 1. {
                let id = format!("wipe{number}");
                // Its edge is soft, and all of it is past either end when nothing or everything is there.
                let soft = cut.w * 0.15;
                let edge = cut.x + (cut.w + soft) * place.wipe;
                within = svgr!(
                    <g>
                        <defs>
                            <linearGradient id={format!("{id}-edge")} gradientUnits="userSpaceOnUse" x1={edge - soft} y1="0" x2={edge} y2="0">
                                <stop offset="0" stop-color="#ffffff" />
                                <stop offset="1" stop-color="#ffffff" stop-opacity="0" />
                            </linearGradient>
                            <mask id={id.clone()} maskUnits="userSpaceOnUse" x={cut.x} y={cut.y} width={cut.w} height={cut.h}>
                                <rect x={cut.x} y={cut.y} width={cut.w} height={cut.h} fill={format!("url(#{id}-edge)")} />
                            </mask>
                        </defs>
                        <g mask={format!("url(#{id})")}>{within}</g>
                    </g>
                );
            }
            let layer = if piece.unscaled {
                &mut unscaled
            } else {
                &mut drawn
            };
            layer.push(svgr!(<g opacity={place.o} transform={put}>{within}</g>));
        }
        let ground = css(self.background);
        let smaller = format!(
            "translate({} 0) scale({})",
            960. * (1. - self.scale),
            self.scale
        );
        svgr!(<g><rect width="1920" height="1080" fill={ground} />{self.ground(t, media)}<g transform={smaller}>{drawn}{self.pointer(t)}</g>{unscaled}{self.written(t)}{self.subtitle(t)}</g>)
    }
}

#[derive(Debug)]
pub struct ReelVideo<'a> {
    pub media: &'a FilmsMedia,
    pub reel: Reel,
}

impl Video for ReelVideo<'_> {
    const FPS: usize = 60;
    const WIDTH: usize = 1920;
    const HEIGHT: usize = 1080;
    const BACKGROUND_COLOR: Color = Color::WHITE;

    fn duration(&self) -> Duration<'_> {
        Duration::Frames((self.reel.seconds * Self::FPS as f64).round() as usize)
    }

    fn audio(&self) -> AudioMap<'_> {
        AudioMap::none()
    }

    fn render_frame<'a>(&'a self, frame: Frame, _ctx: &FFramesContext<'a, '_>) -> Svgr<'a> {
        let shot = self
            .reel
            .draw(frame.index as f64 / Self::FPS as f64 + 1e-9, self.media);
        svgr!(<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1920 1080" width="1920" height="1080">{shot}</svg>)
    }
}
