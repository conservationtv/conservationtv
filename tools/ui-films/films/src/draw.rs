//! Draws a laid-out page (`take::Node`) as the browser paints it.

use crate::take::{
    Background, Drawing, Edge, Gradient, Node, Rect, Rgba, Shadow, Stop, Take, Text,
};
use crate::{FilmsMedia, brand};
use fframes::{Svgr, svgr};

/// What drawing needs beside the page itself.
pub struct Painter<'a> {
    pub media: &'a FilmsMedia,
    pub take: &'a Take,
    pub dark: bool,
    /// Counts up, so clips, filters and gradients each have an ID of their own.
    pub ids: usize,
    /// On a white ground, how large a page pixel is drawn: what is as good as white is then given an edge.
    pub edged: Option<f64>,
    /// How much of what is behind things is there: their fills, borders and shadows.
    pub surfaces: f64,
}

pub fn css(c: Rgba) -> String {
    format!("rgb({},{},{})", c[0].round(), c[1].round(), c[2].round())
}

/// A rectangle with its own radius at each corner, from the top left clockwise.
pub fn rounded(r: Rect, radii: [f64; 4]) -> String {
    let Rect { x, y, w, h } = r;
    let most = (w.min(h) / 2.).max(0.);
    let [a, b, c, d] = radii.map(|radius| radius.clamp(0., most));
    if a + b + c + d == 0. {
        return format!("M{x} {y}h{w}v{h}h{}Z", -w);
    }
    format!(
        "M{} {y}H{}A{b} {b} 0 0 1 {} {}V{}A{c} {c} 0 0 1 {} {}H{}A{d} {d} 0 0 1 {x} {}V{}A{a} {a} 0 0 1 {} {y}Z",
        x + a,
        x + w - b,
        x + w,
        y + b,
        y + h - c,
        x + w - c,
        y + h,
        x + d,
        y + h - d,
        y + a,
        x + a,
    )
}

/// Whether it is a surface, not a detail of one, that white behind it would hide, pale border and all.
fn lost_on_white(node: &Node) -> bool {
    let paler = |color: Rgba, than: f64| color[..3].iter().all(|part| *part > than);
    let white = |fill: Rgba| fill[3] > 0.9 && paler(fill, 244.);
    let shaded = |gradient: &Gradient| gradient.stops.iter().all(|stop| white(stop.c));
    let bordered = |edge: &Edge| edge.w > 0. && edge.c[3] > 0.05 && !paler(edge.c, 225.);
    (node.f.is_some_and(white) || (!node.g.is_empty() && node.g.iter().all(shaded)))
        && node.r[0] > 0.
        && node.b[2] >= 60.
        && node.b[3] >= 28.
        && node.sh.is_empty()
        && !node
            .e
            .as_ref()
            .is_some_and(|edges| edges.iter().any(bordered))
}

fn radii_by(radii: [f64; 4], by: f64) -> [f64; 4] {
    radii.map(|radius| {
        if radius > 0. {
            (radius + by).max(0.)
        } else {
            0.
        }
    })
}

impl<'a> Painter<'a> {
    fn id(&mut self, what: &str) -> String {
        self.ids += 1;
        format!("{what}{}", self.ids)
    }

    pub fn node(&mut self, node: &Node) -> Svgr<'a> {
        let opacity = node.o.unwrap_or(1.);
        if opacity <= 0. {
            return Svgr::empty();
        }
        let rect = node.rect();
        let mut parts: Vec<Svgr<'a>> = Vec::new();
        if node.lifted {
            parts.push(lift(rect, node.r[0], self.dark));
        }
        if let Some(scale) = self.edged.filter(|_| lost_on_white(node)) {
            parts.push(self.edge(rect, node.r, scale));
        }
        for shadow in node.sh.iter().rev() {
            if !shadow.inset {
                parts.push(self.shadow(rect, node.r, shadow));
            }
        }
        if let Some(fill) = node.f {
            let [top, right, bottom, left] = node.fi.unwrap_or_default();
            let inner = Rect {
                x: rect.x + left,
                y: rect.y + top,
                w: rect.w - left - right,
                h: rect.h - top - bottom,
            };
            if inner.w > 0. && inner.h > 0. {
                parts.push(svgr!(<path d={rounded(inner, radii_by(node.r, -top))} fill={css(fill)} fill-opacity={fill[3]} />));
            }
        }
        for gradient in &node.g {
            parts.push(self.gradient(rect, node.r, gradient));
        }
        for picture in &node.bg {
            parts.push(self.background(rect, node.r, picture));
        }
        for shadow in node.sh.iter().filter(|shadow| shadow.inset) {
            let ring = format!(
                "{}{}",
                rounded(rect, node.r),
                rounded(rect.grown(-shadow.spread), radii_by(node.r, -shadow.spread))
            );
            parts.push(svgr!(<path d={ring} fill-rule="evenodd" fill={css(shadow.c)} fill-opacity={shadow.c[3]} />));
        }
        if let Some(edges) = &node.e {
            let inked = edges.clone().map(|edge| Edge {
                c: self.inked(edge.c),
                ..edge
            });
            parts.extend(borders(rect, node.r, &inked));
        }
        if self.surfaces < 1. && !parts.is_empty() {
            parts = vec![svgr!(<g opacity={self.surfaces}>{parts}</g>)];
        }
        match node.special.as_deref() {
            Some("brand-mark") => parts.push(brand::swaying(rect, node.at, &self.id("mark"))),
            Some("brushed") => parts.push(brand::brushed(rect, node.at, &self.id("brushed"))),
            Some("grain") => parts.push(self.grain(rect, 180.)),
            _ => {}
        }
        let mut inside: Vec<Svgr<'a>> = Vec::new();
        if let Some(picture) = node
            .img
            .as_ref()
            .and_then(|img| self.take.pictures.get(&img.id))
        {
            let fit = node.img.as_ref().map_or("none", |img| &img.fit).to_owned();
            inside.push(svgr!(
                <image href={picture.href()} x={rect.x} y={rect.y} width={rect.w} height={rect.h} preserveAspectRatio={fit} />
            ));
        }
        inside.extend(node.v.iter().map(|drawing| self.drawing(drawing)));
        inside.extend(node.t.iter().map(text));
        inside.extend(node.kids.iter().map(|child| self.node(child)));
        if node.clip && !inside.is_empty() {
            let id = self.id("clip");
            parts.push(svgr!(
                <g>
                    <defs><clipPath id={id.clone()}><path d={rounded(rect, node.r)} /></clipPath></defs>
                    <g clip-path={format!("url(#{id})")}>{inside}</g>
                </g>
            ));
        } else {
            parts.extend(inside);
        }
        if !node.m.is_empty() {
            let id = self.id("mask");
            let through: Vec<Svgr<'a>> = node
                .m
                .iter()
                .map(|gradient| self.gradient(rect, [0.; 4], &whitened(gradient)))
                .collect();
            parts = vec![svgr!(
                <g>
                    <defs><mask id={id.clone()} maskUnits="userSpaceOnUse" x={rect.x} y={rect.y} width={rect.w} height={rect.h}>{through}</mask></defs>
                    <g mask={format!("url(#{id})")}>{parts}</g>
                </g>
            )];
        }
        self.posed(node, rect, opacity, parts)
    }

    /// The element where its film moves it: blurred, then clipped, then faded, then moved, as CSS orders them.
    fn posed(&mut self, node: &Node, rect: Rect, opacity: f64, parts: Vec<Svgr<'a>>) -> Svgr<'a> {
        let pose = &node.p;
        let mut drawn: Svgr<'a> = parts.into_iter().collect();
        // Chrome draws a blur this slight as none.
        if pose.blur > 0.5 {
            let id = self.id("blur");
            let room = rect.grown(48_f64.max(pose.blur * 3.));
            drawn = svgr!(
                <g>
                    <defs>
                        <filter id={id.clone()} filterUnits="userSpaceOnUse" x={room.x} y={room.y} width={room.w} height={room.h} color-interpolation-filters="sRGB">
                            <feGaussianBlur stdDeviation={pose.blur} />
                        </filter>
                    </defs>
                    <g filter={format!("url(#{id})")}>{drawn}</g>
                </g>
            );
        }
        if let Some(([top, right, bottom, left], radius)) = pose.inset {
            let id = self.id("inset");
            let cut = Rect {
                x: rect.x + left,
                y: rect.y + top,
                w: rect.w - left - right,
                h: rect.h - top - bottom,
            };
            drawn = svgr!(
                <g>
                    <defs><clipPath id={id.clone()}><path d={rounded(cut, [radius; 4])} /></clipPath></defs>
                    <g clip-path={format!("url(#{id})")}>{drawn}</g>
                </g>
            );
        }
        if opacity < 1. {
            drawn = svgr!(<g opacity={opacity}>{drawn}</g>);
        }
        if let Some([a, b, c, d]) = pose.m {
            let (cx, cy) = rect.centre();
            let place = format!(
                "translate({cx} {cy}) matrix({a} {b} {c} {d} 0 0) translate({} {})",
                -cx, -cy
            );
            drawn = svgr!(<g transform={place}>{drawn}</g>);
        }
        drawn
    }

    /// A line pale enough to be lost on white, darker. White ones are for what they are over.
    fn inked(&self, color: Rgba) -> Rgba {
        let (least, most) = color[..3].iter().fold((255_f64, 0_f64), |(a, b), part| {
            (a.min(*part), b.max(*part))
        });
        if self.edged.is_none() || least < 215. || most > 248. {
            return color;
        }
        [color[0] - 45., color[1] - 45., color[2] - 45., color[3]]
    }

    /// A hairline and a soft shadow, as thick on the screen however large the page is drawn.
    fn edge(&mut self, rect: Rect, radii: [f64; 4], scale: f64) -> Svgr<'a> {
        let cast = |y: f64, blur: f64, spread: f64, alpha: f64| Shadow {
            x: 0.,
            y: y / scale,
            blur: blur / scale,
            spread: spread / scale,
            c: [70., 45., 30., alpha],
            inset: false,
        };
        let soft = self.shadow(rect, radii, &cast(3., 14., 0., 0.13));
        let hairline = self.shadow(rect, radii, &cast(0., 0., 1.25, 0.1));
        svgr!(<g>{soft}{hairline}</g>)
    }

    /// A box shadow, which is never drawn under the box itself.
    fn shadow(&mut self, rect: Rect, radii: [f64; 4], shadow: &Shadow) -> Svgr<'a> {
        let moved = Rect {
            x: rect.x + shadow.x,
            y: rect.y + shadow.y,
            ..rect
        };
        let cast = rounded(moved.grown(shadow.spread), radii_by(radii, shadow.spread));
        let own = rounded(rect, radii);
        let (color, alpha) = (css(shadow.c), shadow.c[3]);
        if shadow.blur == 0. && shadow.x == 0. && shadow.y == 0. {
            return svgr!(<path d={format!("{cast}{own}")} fill-rule="evenodd" fill={color} fill-opacity={alpha} />);
        }
        let (filter, clip) = (self.id("cast"), self.id("around"));
        let room = moved.grown(shadow.spread + shadow.blur * 2. + 2.);
        let far = rect.grown(400.);
        svgr!(
            <g>
                <defs>
                    <filter id={filter.clone()} filterUnits="userSpaceOnUse" x={room.x} y={room.y} width={room.w} height={room.h} color-interpolation-filters="sRGB">
                        <feGaussianBlur stdDeviation={(shadow.blur / 2.).max(0.01)} />
                    </filter>
                    <clipPath id={clip.clone()}><path clip-rule="evenodd" d={format!("{}{own}", rounded(far, [0.; 4]))} /></clipPath>
                </defs>
                <g clip-path={format!("url(#{clip})")}>
                    <path d={cast} fill={color} fill-opacity={alpha} filter={format!("url(#{filter})")} />
                </g>
            </g>
        )
    }

    /// A picture behind a box, only as far as the box goes.
    fn background(&mut self, rect: Rect, radii: [f64; 4], own: &Background) -> Svgr<'a> {
        let Some(picture) = self.take.pictures.get(&own.id) else {
            return Svgr::empty();
        };
        let [x, y, w, h] = own.at;
        // Where the first that reaches into the box starts, and each after it.
        let along = |from: f64, side: f64, start: f64, length: f64| -> Vec<f64> {
            if !own.repeat {
                return vec![from];
            }
            let first = from - ((from - start) / side).ceil() * side;
            let count = ((start + length - first) / side).ceil().max(0.) as usize;
            (0..count).map(|i| first + i as f64 * side).collect()
        };
        let downs = along(y, h, rect.y, rect.h);
        let tiles: Vec<Svgr<'a>> = along(x, w, rect.x, rect.w)
            .into_iter()
            .flat_map(|left| downs.iter().map(move |top| (left, *top)))
            .map(|(left, top)| {
                svgr!(<image href={picture.href()} x={left} y={top} width={w} height={h} preserveAspectRatio="xMidYMid slice" />)
            })
            .collect();
        let id = self.id("behind");
        svgr!(
            <g>
                <defs><clipPath id={id.clone()}><path d={rounded(rect, radii)} /></clipPath></defs>
                <g clip-path={format!("url(#{id})")}>{tiles}</g>
            </g>
        )
    }

    fn gradient(&mut self, rect: Rect, radii: [f64; 4], gradient: &Gradient) -> Svgr<'a> {
        let id = self.id("gradient");
        let [a, b, c, d] = gradient.at;
        let paint: Svgr<'a> = if gradient.kind == "linear" {
            linear(gradient, &id)
        } else {
            let squash = format!("translate({a} {b}) scale(1 {})", d / c);
            svgr!(
                <radialGradient id={id.clone()} gradientUnits="userSpaceOnUse" cx="0" cy="0" r={c} gradientTransform={squash}>{stops(gradient)}</radialGradient>
            )
        };
        svgr!(<g><defs>{paint}</defs><path d={rounded(rect, radii)} fill={format!("url(#{id})")} /></g>)
    }

    fn drawing(&mut self, drawing: &Drawing) -> Svgr<'a> {
        let [a, b, c, d, e, f] = drawing.m;
        let paint = |color: Option<Rgba>| color.map_or_else(|| "none".to_owned(), css);
        let alpha = |color: Option<Rgba>| color.map_or(1., |color| color[3]);
        let dash = if drawing.dash.is_empty() {
            "none".to_owned()
        } else {
            drawing
                .dash
                .iter()
                .map(f64::to_string)
                .collect::<Vec<_>>()
                .join(" ")
        };
        let (defs, fill) = match &drawing.g {
            Some(gradient) => {
                let id = self.id("fill");
                (
                    svgr!(<defs>{linear(gradient, &id)}</defs>),
                    format!("url(#{id})"),
                )
            }
            None => (Svgr::empty(), paint(drawing.fill)),
        };
        svgr!(
            <g>
                {defs}
                <path
                    transform={format!("matrix({a} {b} {c} {d} {e} {f})")}
                    d={drawing.d.clone()}
                    fill={fill}
                    fill-opacity={alpha(drawing.fill)}
                    stroke={paint(drawing.stroke.map(|color| self.inked(color)))}
                    stroke-opacity={alpha(drawing.stroke)}
                    stroke-width={drawing.sw}
                    stroke-linecap={drawing.cap.clone()}
                    stroke-linejoin={drawing.join.clone()}
                    stroke-dasharray={dash}
                    stroke-dashoffset={drawing.off}
                    opacity={drawing.o}
                />
            </g>
        )
    }

    /// The canvas's grain, tiled `side` square from the box's corner.
    pub fn grain(&mut self, rect: Rect, side: f64) -> Svgr<'a> {
        grain(self.media, self.id("grain"), rect, side)
    }
}

fn stops<'a>(gradient: &Gradient) -> Vec<Svgr<'a>> {
    let stop = |stop: &Stop| svgr!(<stop offset={stop.o} stop-color={css(stop.c)} stop-opacity={stop.c[3]} />);
    gradient.stops.iter().map(stop).collect()
}

fn linear<'a>(gradient: &Gradient, id: &str) -> Svgr<'a> {
    let [a, b, c, d] = gradient.at;
    svgr!(<linearGradient id={id.to_owned()} gradientUnits="userSpaceOnUse" x1={a} y1={b} x2={c} y2={d}>{stops(gradient)}</linearGradient>)
}

fn text<'a>(text: &Text) -> Svgr<'a> {
    let xs: Vec<String> = text.xs.iter().map(|x| format!("{x:.3}")).collect();
    let line = text.uc.unwrap_or(text.c);
    let under: Svgr<'a> = match text.u {
        Some([x, y, w, h]) if text.dots => {
            let d = format!("M{} {}H{}", x + h / 2., y + h / 2., x + w);
            let dash = format!("0 {}", h * 2.);
            svgr!(<path d={d} fill="none" stroke={css(line)} stroke-opacity={line[3]} stroke-width={h} stroke-linecap="round" stroke-dasharray={dash} />)
        }
        Some([x, y, w, h]) => {
            svgr!(<rect x={x} y={y} width={w} height={h} fill={css(line)} fill-opacity={line[3]} />)
        }
        None => Svgr::empty(),
    };
    // Behind the letters, where half of its stroke is seen.
    let outline: Svgr<'a> = match (text.o, text.oc) {
        (Some(width), Some(color)) => svgr!(
            <text
                x={xs.join(" ")}
                y={text.y}
                font-family={if text.mono { "Liberation Mono" } else { "Figtree" }}
                font-size={text.size}
                font-weight={text.weight.to_string()}
                fill={css(color)}
                stroke={css(color)}
                stroke-width={width * 2.}
                stroke-linejoin="round"
                stroke-opacity={color[3]}
            >
                {text.s.clone()}
            </text>
        ),
        _ => Svgr::empty(),
    };
    svgr!(
        <g>
        {under}
        {outline}
        <text
            x={xs.join(" ")}
            y={text.y}
            font-family={if text.mono { "Liberation Mono" } else { "Figtree" }}
            font-size={text.size}
            font-weight={text.weight.to_string()}
            fill={css(text.c)}
            fill-opacity={text.c[3]}
        >
            {text.s.clone()}
        </text>
        </g>
    )
}

/// A card's edge and its shadow on a stage's ground, for the card to be drawn over.
pub fn lift<'a>(rect: Rect, radius: f64, dark: bool) -> Svgr<'a> {
    let edge = rounded(rect, [radius; 4]);
    let (rim, rim_alpha, shade) = if dark {
        ("#ffffff", 0.09, 0.45)
    } else {
        ("#7a3a20", 0.08, 0.16)
    };
    // One of its own for each card, as each is as large as its card.
    let id = format!(
        "lift-{:.0}-{:.0}-{:.0}-{:.0}",
        rect.x, rect.y, rect.w, rect.h
    );
    svgr!(
        <g>
            <defs>
                <filter id={id.clone()} filterUnits="userSpaceOnUse" x={rect.x - 60.} y={rect.y - 60.} width={rect.w + 120.} height={rect.h + 140.}>
                    <feGaussianBlur stdDeviation="13" />
                </filter>
            </defs>
            <path d={edge.clone()} transform="translate(0 10)" fill={if dark { "#000000" } else { "#6b2a12" }} fill-opacity={shade} filter={format!("url(#{id})")} />
            <path d={edge} fill="none" stroke={rim} stroke-opacity={rim_alpha} stroke-width="1" />
        </g>
    )
}

/// The borders: one outline where all four sides are alike, else each side with the corners it shares.
fn borders<'a>(rect: Rect, radii: [f64; 4], edges: &[Edge; 4]) -> Vec<Svgr<'a>> {
    let seen = |edge: &Edge| edge.w > 0. && edge.c[3] > 0.;
    let first = &edges[0];
    let alike = edges
        .iter()
        .all(|edge| edge.w == first.w && edge.c == first.c && edge.dashed == first.dashed);
    if alike && seen(first) {
        let w = first.w;
        if first.dashed {
            let middle = rounded(rect.grown(-w / 2.), radii_by(radii, -w / 2.));
            let dash = format!("{} {}", w * 3., w * 3.);
            return vec![
                svgr!(<path d={middle} fill="none" stroke={css(first.c)} stroke-opacity={first.c[3]} stroke-width={w} stroke-dasharray={dash} />),
            ];
        }
        let ring = format!(
            "{}{}",
            rounded(rect, radii),
            rounded(rect.grown(-w), radii_by(radii, -w))
        );
        return vec![
            svgr!(<path d={ring} fill-rule="evenodd" fill={css(first.c)} fill-opacity={first.c[3]} />),
        ];
    }
    let Rect { x, y, w, h } = rect;
    // Each side runs from the middle of its first corner to the middle of its last, clockwise.
    let [tl, tr, br, bl] = radii;
    let sides = [
        (0, 3, 1, (x, y), (x + w, y), tl, tr),
        (1, 0, 2, (x + w, y), (x + w, y + h), tr, br),
        (2, 1, 3, (x + w, y + h), (x, y + h), br, bl),
        (3, 2, 0, (x, y + h), (x, y), bl, tl),
    ];
    let mut drawn = Vec::new();
    for (side, before, after, (x1, y1), (x2, y2), r1, r2) in sides {
        let edge = &edges[side];
        if !seen(edge) {
            continue;
        }
        let half = edge.w / 2.;
        let length = (x2 - x1).hypot(y2 - y1);
        let (ux, uy) = ((x2 - x1) / length, (y2 - y1) / length);
        // Inwards, to the right of the way round.
        let (nx, ny) = (-uy, ux);
        let point = |along: f64, inwards: f64| {
            (
                x1 + ux * along + nx * inwards,
                y1 + uy * along + ny * inwards,
            )
        };
        let turn = std::f64::consts::FRAC_1_SQRT_2;
        let mut d = String::new();
        let shared = |other: usize| seen(&edges[other]);
        if r1 > 0. && shared(before) {
            let (sx, sy) = point(r1 - (r1 - half) * turn, r1 - (r1 - half) * turn);
            let (ex, ey) = point(r1, half);
            d += &format!("M{sx} {sy}A{0} {0} 0 0 1 {ex} {ey}", r1 - half);
        } else {
            let (sx, sy) = point(if r1 > 0. { r1 } else { 0. }, half);
            d += &format!("M{sx} {sy}");
        }
        let (lx, ly) = point(if r2 > 0. { length - r2 } else { length }, half);
        d += &format!("L{lx} {ly}");
        if r2 > 0. && shared(after) {
            let (ex, ey) = point(length - r2 + (r2 - half) * turn, r2 - (r2 - half) * turn);
            d += &format!("A{0} {0} 0 0 1 {ex} {ey}", r2 - half);
        }
        let dash = if edge.dashed {
            format!("{0} {0}", edge.w * 3.)
        } else {
            "none".to_string()
        };
        drawn.push(svgr!(<path d={d} fill="none" stroke={css(edge.c)} stroke-opacity={edge.c[3]} stroke-width={edge.w} stroke-dasharray={dash} />));
    }
    drawn
}

/// CSS masks by how opaque a gradient is, SVG by how light too: in white, the two agree.
fn whitened(gradient: &Gradient) -> Gradient {
    let mut white = gradient.clone();
    for stop in &mut white.stops {
        stop.c = [255., 255., 255., stop.c[3]];
    }
    white
}

/// The canvas's grain, tiled `side` square from the box's corner.
pub fn grain<'a>(media: &'a FilmsMedia, id: String, rect: Rect, side: f64) -> Svgr<'a> {
    let image = &media.grain_png;
    let mut tiles: Vec<Svgr<'a>> = Vec::new();
    let mut y = rect.y;
    while y < rect.y + rect.h {
        let mut x = rect.x;
        while x < rect.x + rect.w {
            tiles.push(svgr!(<image href={image.href()} x={x} y={y} width={side} height={side} />));
            x += side;
        }
        y += side;
    }
    svgr!(
        <g>
            <defs><clipPath id={id.clone()}><path d={rounded(rect, [0.; 4])} /></clipPath></defs>
            <g clip-path={format!("url(#{id})")}>{tiles}</g>
        </g>
    )
}
