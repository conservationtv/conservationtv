//! Timing functions, as CSS defines them.

/// `cubic-bezier(x1, y1, x2, y2)`.
#[derive(Debug, Clone, Copy)]
pub struct Bezier(pub f64, pub f64, pub f64, pub f64);

pub const EASE_IN_OUT: Bezier = Bezier(0.42, 0., 0.58, 1.);

impl Bezier {
    pub fn at(self, x: f64) -> f64 {
        if x <= 0. {
            return 0.;
        }
        if x >= 1. {
            return 1.;
        }
        let curve = |a: f64, b: f64, s: f64| {
            let r = 1. - s;
            3. * r * r * s * a + 3. * r * s * s * b + s * s * s
        };
        // x rises all the way along, so halving finds where it is x.
        let (mut low, mut high) = (0., 1.);
        for _ in 0..40 {
            let middle = (low + high) / 2.;
            if curve(self.0, self.2, middle) < x {
                low = middle
            } else {
                high = middle
            }
        }
        curve(self.1, self.3, (low + high) / 2.)
    }

    /// How far a transition `elapsed` seconds in is, of one that takes `duration`.
    pub fn over(self, elapsed: f64, duration: f64) -> f64 {
        self.at(elapsed / duration)
    }
}

pub fn lerp(a: f64, b: f64, p: f64) -> f64 {
    a + (b - a) * p
}
