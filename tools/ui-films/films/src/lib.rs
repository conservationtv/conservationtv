//! The studio's, the agent's and the simulator's interactions, drawn rather than filmed: each film is the real app's
//! own layout in every frame (`take`), drawn as shapes and text (`draw`) at any size, on a stage (`shot`).

pub mod brand;
pub mod canvas;
pub mod cursor;
pub mod draw;
pub mod ease;
pub mod reel;
pub mod shot;
pub mod take;

use fframes::{
    AudioMap, Color, Duration, FFramesContext, Frame, Svgr, Video, include_media_dir, svgr,
};
use shot::Showing;

include_media_dir!(pub struct FilmsMedia, "media");

/// One film, `W` by `H`, with nothing behind it where `CLEAR`.
#[derive(Debug)]
pub struct UiFilm<'a, const W: usize, const H: usize, const CLEAR: bool> {
    pub media: &'a FilmsMedia,
    pub showing: Showing,
}

impl<const W: usize, const H: usize, const CLEAR: bool> Video for UiFilm<'_, W, H, CLEAR> {
    const FPS: usize = 60;
    const WIDTH: usize = W;
    const HEIGHT: usize = H;
    const BACKGROUND_COLOR: Color = if CLEAR {
        Color::TRANSPARENT
    } else {
        Color::WHITE
    };

    fn duration(&self) -> Duration<'_> {
        Duration::Frames((self.showing.seconds() * Self::FPS as f64).round() as usize)
    }

    fn audio(&self) -> AudioMap<'_> {
        AudioMap::none()
    }

    fn render_frame<'a>(&'a self, frame: Frame, _ctx: &FFramesContext<'a, '_>) -> Svgr<'a> {
        // A hair on, so a moment that falls on a frame isn't just short of it.
        let shown = frame.index as f64 / Self::FPS as f64 + 1e-9;
        let mut painter = draw::Painter {
            media: self.media,
            take: &self.showing.take,
            dark: self.showing.dark,
            ids: 0,
            surfaces: 1.,
            edged: None,
        };
        let shot = self.showing.draw(shown, (W as f64, H as f64), &mut painter);
        svgr!(<svg xmlns="http://www.w3.org/2000/svg" viewBox={format!("0 0 {W} {H}")} width={W} height={H}>{shot}</svg>)
    }
}
