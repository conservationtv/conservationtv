//! What a film is drawn from (`out/<film>-<theme>/`, written by `pnpm record`): the real app's layout in every frame,
//! where the pointer went, and how the film is framed. `src/extract.ts` and `src/stage.ts` write it.

use crate::ease::lerp;
use fframes::media::ImageData;
use flate2::read::GzDecoder;
use serde::Deserialize;
use std::collections::HashMap;
use std::fs;
use std::path::Path;

pub type Rgba = [f64; 4];

#[derive(Debug, Clone, Deserialize)]
pub struct Text {
    pub s: String,
    /// Where each character starts.
    pub xs: Vec<f64>,
    /// The baseline.
    pub y: f64,
    pub size: f64,
    pub weight: u16,
    pub mono: bool,
    pub c: Rgba,
    /// How thick an outline is around its letters, and its colour.
    pub o: Option<f64>,
    pub oc: Option<Rgba>,
    /// The line under it or through it, its colour, unless the text's, and whether it is dots.
    pub u: Option<[f64; 4]>,
    pub uc: Option<Rgba>,
    #[serde(default)]
    pub dots: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Drawing {
    pub d: String,
    pub m: [f64; 6],
    pub fill: Option<Rgba>,
    pub stroke: Option<Rgba>,
    pub sw: f64,
    pub cap: String,
    pub join: String,
    pub o: f64,
    #[serde(default)]
    pub dash: Vec<f64>,
    #[serde(default)]
    pub off: f64,
    pub g: Option<Gradient>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Shadow {
    pub x: f64,
    pub y: f64,
    pub blur: f64,
    pub spread: f64,
    pub c: Rgba,
    pub inset: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Stop {
    pub o: f64,
    pub c: Rgba,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Gradient {
    pub kind: String,
    pub at: [f64; 4],
    pub stops: Vec<Stop>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Edge {
    pub w: f64,
    pub c: Rgba,
    pub dashed: bool,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Picture {
    pub id: String,
    pub fit: String,
}

/// A picture behind a box: where it goes, and whether it is laid again and again from there.
#[derive(Debug, Clone, Deserialize)]
pub struct Background {
    pub id: String,
    pub at: [f64; 4],
    pub repeat: bool,
}

/// A box, in page pixels.
#[derive(Debug, Clone, Copy, PartialEq, Default)]
pub struct Rect {
    pub x: f64,
    pub y: f64,
    pub w: f64,
    pub h: f64,
}

impl Rect {
    pub fn centre(&self) -> (f64, f64) {
        (self.x + self.w / 2., self.y + self.h / 2.)
    }

    /// The smallest box around both.
    pub fn with(&self, other: &Self) -> Self {
        let (x, y) = (self.x.min(other.x), self.y.min(other.y));
        let (right, bottom) = (
            (self.x + self.w).max(other.x + other.w),
            (self.y + self.h).max(other.y + other.h),
        );
        Self {
            x,
            y,
            w: right - x,
            h: bottom - y,
        }
    }

    /// What of it is inside the other.
    pub fn within(&self, other: &Self) -> Option<Self> {
        let (x, y) = (self.x.max(other.x), self.y.max(other.y));
        let w = (self.x + self.w).min(other.x + other.w) - x;
        let h = (self.y + self.h).min(other.y + other.h) - y;
        (w > 0. && h > 0.).then_some(Self { x, y, w, h })
    }

    pub fn grown(&self, by: f64) -> Self {
        Self {
            x: self.x - by,
            y: self.y - by,
            w: self.w + by * 2.,
            h: self.h + by * 2.,
        }
    }
}

/// How an element is moved from where it is laid out, about its middle.
#[derive(Debug, Clone, Default, Deserialize)]
pub struct Pose {
    /// CSS's `matrix(a, b, c, d, 0, 0)`.
    pub m: Option<[f64; 4]>,
    #[serde(default)]
    pub blur: f64,
    /// `clip-path: inset(top right bottom left round radius)`.
    pub inset: Option<([f64; 4], f64)>,
}

#[derive(Debug, Clone, Default, Deserialize)]
pub struct Node {
    pub n: Option<String>,
    pub b: [f64; 4],
    #[serde(default)]
    pub r: [f64; 4],
    pub f: Option<Rgba>,
    pub fi: Option<[f64; 4]>,
    #[serde(default)]
    pub g: Vec<Gradient>,
    #[serde(default)]
    pub bg: Vec<Background>,
    /// What it is seen through.
    #[serde(default)]
    pub m: Vec<Gradient>,
    pub e: Option<[Edge; 4]>,
    #[serde(default)]
    pub sh: Vec<Shadow>,
    pub o: Option<f64>,
    /// What it is to those on it: a `panel`, or a `modal` that opens over all the rest.
    pub s: Option<String>,
    #[serde(default)]
    pub clip: bool,
    #[serde(default)]
    pub t: Vec<Text>,
    #[serde(default)]
    pub v: Vec<Drawing>,
    pub img: Option<Picture>,
    pub special: Option<String>,
    /// How far into its own animation a special is, in seconds.
    #[serde(default)]
    pub at: f64,
    #[serde(default)]
    pub p: Pose,
    /// What it holds, by number among the take's nodes.
    #[serde(default)]
    k: Vec<usize>,
    /// The same, themselves.
    #[serde(skip)]
    pub kids: Vec<Node>,
    /// Whether it is lifted off the stage's ground.
    #[serde(skip)]
    pub lifted: bool,
}

impl Node {
    pub fn rect(&self) -> Rect {
        let [x, y, w, h] = self.b;
        Rect { x, y, w, h }
    }

    /// Which of the film's parts it is, by number.
    pub fn part(&self) -> Option<usize> {
        self.n
            .as_ref()?
            .strip_prefix("part.")?
            .split('.')
            .next()?
            .parse()
            .ok()
    }

    /// Takes its own paint away, but not what it holds.
    pub fn strip(&mut self) {
        self.f = None;
        self.g.clear();
        self.bg.clear();
        self.e = None;
        self.sh.clear();
        self.special = None;
        self.clip = false;
        self.t.clear();
        self.v.clear();
        self.img = None;
    }

    /// Everything under it, itself included.
    pub fn each(&mut self, change: &mut impl FnMut(&mut Node)) {
        change(self);
        for child in &mut self.kids {
            child.each(change);
        }
    }

    /// The box around what can be seen of it: all of it, or for a page only its words, drawings and pictures.
    pub fn extent(&self, contents: bool) -> Option<Rect> {
        if self.o == Some(0.) {
            return None;
        }
        let leaf = !self.t.is_empty()
            || !self.v.is_empty()
            || self.img.is_some()
            || !self.bg.is_empty()
            || matches!(self.special.as_deref(), Some("brushed" | "brand-mark"))
            // A frame all the way round, as a button or a panel has.
            || self.e.as_ref().is_some_and(|edges| edges.iter().all(|edge| edge.w > 0. && edge.c[3] > 0.));
        if !contents || leaf {
            return Some(self.rect());
        }
        self.kids
            .iter()
            .filter_map(|child| child.extent(true))
            .reduce(|a, b| a.with(&b))
    }

    /// Takes its background away, where it is only a surface that others lie on.
    pub fn unground(&mut self) {
        if self.s.is_some() {
            (self.f, self.e) = (None, None);
            self.g.clear();
            self.sh.clear();
            self.special.take_if(|special| special == "grain");
        }
    }

    fn opens_over(&self) -> bool {
        self.s.as_deref() == Some("modal") || self.kids.iter().any(Node::opens_over)
    }

    /// Fades what a modal opens over as it comes, as with no background they would show through each other. `under` is
    /// how much of one is over this; gives the same for what is behind it.
    pub fn give_way(&mut self, under: f64) -> f64 {
        let own = self.o.unwrap_or(1.);
        if self.s.as_deref() != Some("modal") && self.opens_over() {
            return self
                .kids
                .iter_mut()
                .rev()
                .fold(under, |under, child| child.give_way(under));
        }
        if under > 0. {
            self.o = Some(own * (1. - under));
        }
        if self.s.as_deref() == Some("modal") {
            under.max(own)
        } else {
            under
        }
    }

    /// The box around just what is painted of it, and not cut off.
    pub fn painted(&self) -> Option<Rect> {
        if self.o == Some(0.) {
            return None;
        }
        let whole = self.f.is_some_and(|fill| fill[3] > 0.)
            || !self.g.is_empty()
            || !self.v.is_empty()
            || self.img.is_some()
            || !self.bg.is_empty()
            || self.special.is_some()
            || self
                .e
                .as_ref()
                .is_some_and(|edges| edges.iter().any(|edge| edge.w > 0. && edge.c[3] > 0.));
        let words = self.t.iter().filter_map(|line| {
            let (first, last) = (line.xs.first()?, line.xs.last()?);
            Some(Rect {
                x: *first,
                y: line.y - line.size,
                w: last - first + line.size * 0.6,
                h: line.size * 1.3,
            })
        });
        let all = whole
            .then(|| self.rect())
            .into_iter()
            .chain(words)
            .chain(self.kids.iter().filter_map(Node::painted))
            .reduce(|a, b| a.with(&b))?;
        if self.clip {
            // Cut down to a point is how words only for screen readers are put away.
            all.within(&self.rect())
                .filter(|left| left.w > 1. && left.h > 1.)
        } else {
            Some(all)
        }
    }

    /// Between this frame's and the next's, for a film slowed down: `p` of the way there, where both hold the same.
    fn towards(&mut self, next: &Node, p: f64) {
        mix_all(&mut self.b, &next.b, p);
        mix_all(&mut self.r, &next.r, p);
        self.at = lerp(self.at, next.at, p);
        if self.o.is_some() || next.o.is_some() {
            self.o = Some(lerp(self.o.unwrap_or(1.), next.o.unwrap_or(1.), p));
        }
        if let (Some(a), Some(b)) = (&mut self.f, &next.f) {
            *a = mix_color(*a, *b, p);
        }
        self.p.blur = lerp(self.p.blur, next.p.blur, p);
        if self.p.m.is_some() || next.p.m.is_some() {
            let mut m = self.p.m.unwrap_or([1., 0., 0., 1.]);
            mix_all(&mut m, &next.p.m.unwrap_or([1., 0., 0., 1.]), p);
            self.p.m = Some(m);
        }
        if let (Some((a, r)), Some((b, s))) = (&mut self.p.inset, &next.p.inset) {
            mix_all(a, b, p);
            *r = lerp(*r, *s, p);
        }
        for (a, b) in self.t.iter_mut().zip(&next.t).filter(|(a, b)| a.s == b.s) {
            mix_all(&mut a.xs, &b.xs, p);
            a.y = lerp(a.y, b.y, p);
            a.c = mix_color(a.c, b.c, p);
        }
        for (a, b) in self.v.iter_mut().zip(&next.v).filter(|(a, b)| a.d == b.d) {
            mix_all(&mut a.m, &b.m, p);
            mix_all(&mut a.dash, &b.dash, p);
            a.off = lerp(a.off, b.off, p);
        }
        if self.kids.len() == next.kids.len() {
            self.kids
                .iter_mut()
                .zip(&next.kids)
                .for_each(|(a, b)| a.towards(b, p));
        }
    }
}

fn mix_all(a: &mut [f64], b: &[f64], p: f64) {
    a.iter_mut().zip(b).for_each(|(a, b)| *a = lerp(*a, *b, p));
}

/// Between two colours as CSS transitions them, with premultiplied alpha.
fn mix_color(a: Rgba, b: Rgba, p: f64) -> Rgba {
    let alpha = lerp(a[3], b[3], p);
    if alpha <= 0. {
        return [b[0], b[1], b[2], 0.];
    }
    let channel = |i: usize| lerp(a[i] * a[3], b[i] * b[3], p) / alpha;
    [channel(0), channel(1), channel(2), alpha]
}

#[derive(Debug, Clone, Deserialize)]
pub struct Waypoint {
    pub from: f64,
    pub to: f64,
    pub x: f64,
    pub y: f64,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Part {
    /// `card`: its background is lifted off the ground, and left out of a clear film. `over`: only lifted.
    /// `page`: it has none.
    #[serde(rename = "as")]
    pub kind: Option<String>,
}

#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Staging {
    pub parts: Vec<Part>,
    pub sheet: Option<f64>,
    /// Whether that is around everywhere its parts are over the film, rather than where they start.
    #[serde(default)]
    pub sheet_all: bool,
    pub closest: Option<f64>,
    #[serde(default)]
    pub nudge: (f64, f64),
    #[serde(default)]
    pub no_pointer: bool,
}

/// From a moment on, what the camera looks at: a box to fit in the frame, or a point at so many times its size.
#[derive(Debug, Clone, Deserialize)]
pub struct Look {
    pub at: f64,
    #[serde(rename = "box")]
    pub fit: Option<[f64; 4]>,
    pub on: Option<(f64, f64)>,
    pub zoom: Option<f64>,
}

#[derive(Debug, Clone, Deserialize)]
pub struct Take {
    pub width: f64,
    pub height: f64,
    pub fps: f64,
    pub frames: usize,
    pub start: (f64, f64),
    pub pointer: Vec<Waypoint>,
    pub cursors: Vec<(usize, String)>,
    pub presses: Vec<(f64, f64)>,
    pub looks: Vec<Look>,
    pub staging: Staging,
    nodes: Vec<Node>,
    track: Vec<usize>,
    #[serde(skip)]
    pub pictures: HashMap<String, ImageData<'static>>,
}

impl Take {
    pub fn read(folder: &Path) -> Result<Self, Box<dyn std::error::Error>> {
        let mut take: Self =
            serde_json::from_reader(GzDecoder::new(fs::File::open(folder.join("take.json.gz"))?))?;
        for entry in fs::read_dir(folder.join("pictures"))? {
            let path = entry?.path();
            let id = path
                .file_stem()
                .unwrap_or_default()
                .to_string_lossy()
                .into_owned();
            // Kept for as long as the program runs, as the frames drawn from it are.
            let bytes: &'static [u8] = Vec::leak(fs::read(&path)?);
            let picture = ImageData::new_from_bytes(&format!("{id}.png"), bytes)
                .map_err(|error| format!("{id}: {error:?}"))?;
            take.pictures.insert(id, picture);
        }
        Ok(take)
    }

    pub fn seconds(&self) -> f64 {
        self.frames as f64 / self.fps
    }

    fn whole(&self, number: usize) -> Node {
        let mut node = self.nodes[number].clone();
        node.kids = node.k.iter().map(|child| self.whole(*child)).collect();
        node
    }

    /// The page as it is at `t`. Between two frames, it is between what it is in each.
    pub fn page(&self, t: f64) -> Node {
        let last = self.track.len() - 1;
        let at = (t * self.fps + 1e-6).clamp(0., last as f64);
        let (frame, p) = (at as usize, at.fract());
        let mut page = self.whole(self.track[frame]);
        if p > 1e-3 && frame < last && self.track[frame] != self.track[frame + 1] {
            page.towards(&self.whole(self.track[frame + 1]), p);
        }
        page
    }

    /// The box around everywhere the film's parts go, `around` giving it for a page.
    pub fn extent(&self, around: impl Fn(Node) -> Option<Rect>) -> Rect {
        let mut seen: Vec<usize> = self.track.clone();
        seen.sort_unstable();
        seen.dedup();
        let around = seen
            .iter()
            .filter_map(|number| around(self.whole(*number)))
            .reduce(|a, b| a.with(&b));
        around.unwrap_or(Rect {
            x: 0.,
            y: 0.,
            w: self.width,
            h: self.height,
        })
    }

    /// The box around the film's parts, as they are on a page.
    pub fn parts_in(&self, node: &Node) -> Option<Rect> {
        if node.o == Some(0.) {
            return None;
        }
        match node.part() {
            Some(part) => node.extent(self.staging.parts[part].kind.as_deref() == Some("page")),
            None => node
                .kids
                .iter()
                .filter_map(|child| self.parts_in(child))
                .reduce(|a, b| a.with(&b)),
        }
    }

    /// The same, without what opens over the others.
    pub fn grounds_in(&self, node: &Node) -> Option<Rect> {
        match node.part() {
            Some(part) if self.staging.parts[part].kind.as_deref() == Some("over") => None,
            Some(_) => self.parts_in(node),
            None if node.o == Some(0.) => None,
            None => node
                .kids
                .iter()
                .filter_map(|child| self.grounds_in(child))
                .reduce(|a, b| a.with(&b)),
        }
    }

    /// Where the pointer is.
    pub fn pointer_at(&self, t: f64) -> (f64, f64) {
        let mut at = self.start;
        for way in &self.pointer {
            if t <= way.from {
                break;
            }
            let p = ((t - way.from) / (way.to - way.from)).min(1.);
            let p = p * p * p * (10. - 15. * p + 6. * p * p);
            at = (lerp(at.0, way.x, p), lerp(at.1, way.y, p));
        }
        at
    }

    /// The pointer's look, as CSS's `cursor` names it.
    pub fn cursor_at(&self, t: f64) -> &str {
        let frame = (t * self.fps + 1e-6) as usize;
        self.cursors
            .iter()
            .rev()
            .find(|(from, _)| *from <= frame)
            .map_or("default", |(_, cursor)| cursor)
    }
}
