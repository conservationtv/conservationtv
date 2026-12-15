//! Packed animation clips (`.anim`): a moving object as per-frame cube-face cutouts, stored compactly
//! so a long loop stays small in memory and costs little to play.
//!
//! Each frame has one cutout per cube face the object appears on: straight-alpha sRGB colour and an
//! axial depth, inside a crop rectangle of that face. Every frame stands alone, so playback can
//! start anywhere. (Predicting from the previous frame was tried: on a turning, stepping animal
//! rendered with noise, whole-pixel motion compensation won 1 frame in 200.)
//!
//! A cutout stores, at reduced fidelity where the output can't show the difference:
//! - alpha at full resolution, losslessly: edges and soft shadows live there;
//! - colour as YCbCr with chroma at half resolution in each direction (4:2:0, as the H.264 output
//!   already has it), averaged over the object's own pixels so transparent or shadow pixels can't
//!   tint its edges; or, with `Colour::Jpeg`, as a JPEG of the colour grown outwards past the
//!   alpha edge, so its artefacts fall where nothing is drawn;
//! - depth at quarter resolution (one 16-bit code per 4x4 block of visible pixels, 0 for none),
//!   over the clip's [near, ...] range in steps of `quantum` metres: depth only drives defocus,
//!   autofocus and occlusion, and is smooth across an animal.
//!
//! The planes are left-predicted (PNG's Sub filter) when that compresses smaller, then zstd.
//!
//! Layout, little-endian: magic `AXANIM03`; u32 frames, f32 fps, f32 near, f32 quantum, u8 colour
//! (0 YCbCr 4:2:0, 1 JPEG), 3 zero bytes, u32 cutout count; per frame (u32 first cutout, u32 count);
//! per cutout (u8 face, u8 left-predicted, u16 zero, u32 face size, u32 x, y, w, h, u32 offset,
//! u32 zstd length, u32 JPEG length); then the payload: each cutout's zstd planes, then its JPEG.
use anyhow::{Context, Result, bail, ensure};

const MAGIC: &[u8; 8] = b"AXANIM03";

/// How a clip stores colour.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Colour {
    /// Lossless luma, 4:2:0 chroma.
    Ycbcr420,
    /// JPEG at this quality (1-100).
    Jpeg(u8),
}

/// One frame's cutout on one face, as the packer reads it and the decoder returns it.
#[derive(Clone, Debug, PartialEq)]
pub struct Cut {
    pub face: u8,
    pub size: u32,
    /// x, y, w, h in the face's top-down pixels.
    pub crop: [u32; 4],
    /// Straight-alpha sRGB, w * h * 4.
    pub rgba: Vec<u8>,
    /// Depth code per pixel, w * h: 0 none, else near + (code - 1) * quantum metres.
    pub depth: Vec<u16>,
}

#[derive(Clone, Copy, Debug)]
struct Entry {
    face: u8,
    left: bool,
    size: u32,
    crop: [u32; 4],
    offset: u32,
    planes: u32,
    jpeg: u32,
}

/// A clip in memory, still compressed.
pub struct Clip {
    pub fps: f32,
    pub near: f32,
    pub quantum: f32,
    pub colour: Colour,
    frames: Vec<(u32, u32)>,
    entries: Vec<Entry>,
    payload: Vec<u8>,
}

impl Clip {
    pub fn frames(&self) -> usize {
        self.frames.len()
    }
    pub fn compressed_bytes(&self) -> usize {
        self.payload.len()
    }
    /// The depth in metres for a code.
    pub fn depth(&self, code: u16) -> f32 {
        self.near + (code - 1) as f32 * self.quantum
    }

    pub fn parse(bytes: Vec<u8>, faces: usize) -> Result<Self> {
        let mut r = Reader {
            bytes: &bytes,
            at: 0,
        };
        ensure!(
            r.take(8)? == MAGIC,
            "Not an animation clip (or an older format: repack it)"
        );
        let frames = r.u32()? as usize;
        let fps = r.f32()?;
        let (near, quantum) = (r.f32()?, r.f32()?);
        let colour = r.take(4)?[0];
        let count = r.u32()? as usize;
        ensure!(
            (1..=100_000).contains(&frames) && count <= frames * faces,
            "Invalid clip header"
        );
        ensure!(
            fps.is_finite() && fps > 0. && fps <= 120.,
            "Clip fps must be 0..120"
        );
        ensure!(
            near.is_finite() && quantum.is_finite() && near > 0. && quantum > 0.,
            "Invalid clip depth range"
        );
        let colour = match colour {
            0 => Colour::Ycbcr420,
            1 => Colour::Jpeg(0),
            c => bail!("Unknown clip colour encoding {c}"),
        };
        let mut table = Vec::with_capacity(frames);
        for _ in 0..frames {
            table.push((r.u32()?, r.u32()?));
        }
        let mut entries = Vec::with_capacity(count);
        for _ in 0..count {
            let head = r.take(4)?;
            let (face, left) = (head[0], head[1] != 0);
            let size = r.u32()?;
            let crop = [r.u32()?, r.u32()?, r.u32()?, r.u32()?];
            let (offset, planes, jpeg) = (r.u32()?, r.u32()?, r.u32()?);
            ensure!((face as usize) < faces, "Clip cutout on an unknown face");
            let [x, y, w, h] = crop;
            ensure!(
                (2..=16384).contains(&size)
                    && w > 0
                    && h > 0
                    && x.checked_add(w).is_some_and(|v| v <= size)
                    && y.checked_add(h).is_some_and(|v| v <= size),
                "Invalid clip crop"
            );
            entries.push(Entry {
                face,
                left,
                size,
                crop,
                offset,
                planes,
                jpeg,
            });
        }
        let payload = bytes[r.at..].to_vec();
        let mut expect = 0u32;
        for (i, &(first, n)) in table.iter().enumerate() {
            ensure!(
                first == expect && (first + n) as usize <= count,
                "Invalid clip frame table"
            );
            expect = first + n;
            let es = &entries[first as usize..(first + n) as usize];
            for (j, e) in es.iter().enumerate() {
                ensure!(
                    es[..j].iter().all(|o| o.face != e.face),
                    "Two cutouts on one face in frame {i}"
                );
                let end = e.offset as u64 + e.planes as u64 + e.jpeg as u64;
                ensure!(end <= payload.len() as u64, "Clip payload out of range");
                ensure!(
                    (e.jpeg > 0) == matches!(colour, Colour::Jpeg(_)),
                    "Cutout colour doesn't match the clip's"
                );
            }
        }
        ensure!(expect as usize == count, "Clip has unreferenced cutouts");
        Ok(Self {
            fps,
            near,
            quantum,
            colour,
            frames: table,
            entries,
            payload,
        })
    }

    /// Decodes one frame's cutouts.
    pub fn frame(&self, frame: usize) -> Result<Vec<Cut>> {
        ensure!(frame < self.frames(), "Frame {frame} is past the clip");
        let (first, count) = self.frames[frame];
        self.entries[first as usize..(first + count) as usize]
            .iter()
            .map(|e| self.decode(e))
            .collect()
    }

    fn decode(&self, e: &Entry) -> Result<Cut> {
        let [_, _, w, h] = e.crop.map(|v| v as usize);
        let at = e.offset as usize;
        let mut planes = Planes::sized(w, h, self.colour);
        let raw = zstd::bulk::decompress(&self.payload[at..at + e.planes as usize], planes.len())
            .context("Corrupt animation payload")?;
        ensure!(
            raw.len() == planes.len(),
            "Animation cutout has the wrong size"
        );
        planes.read(&raw);
        if e.left {
            planes.unleft();
        }
        let rgba = match self.colour {
            Colour::Ycbcr420 => planes.ycbcr_to_rgba(),
            Colour::Jpeg(_) => {
                let jpeg = &self.payload[at + e.planes as usize..at + (e.planes + e.jpeg) as usize];
                let rgb =
                    image::load_from_memory_with_format(jpeg, image::ImageFormat::Jpeg)?.to_rgb8();
                ensure!(
                    rgb.dimensions() == (w as u32, h as u32),
                    "Animation JPEG has the wrong size"
                );
                planes.with_rgb(rgb.as_raw())
            }
        };
        Ok(Cut {
            face: e.face,
            size: e.size,
            crop: e.crop,
            rgba,
            depth: planes.depth_full(),
        })
    }
}

struct Reader<'a> {
    bytes: &'a [u8],
    at: usize,
}
impl Reader<'_> {
    fn take(&mut self, n: usize) -> Result<&[u8]> {
        let end = self
            .at
            .checked_add(n)
            .filter(|&e| e <= self.bytes.len())
            .context("Truncated clip")?;
        let s = &self.bytes[self.at..end];
        self.at = end;
        Ok(s)
    }
    fn u32(&mut self) -> Result<u32> {
        Ok(u32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
    fn f32(&mut self) -> Result<f32> {
        Ok(f32::from_le_bytes(self.take(4)?.try_into().unwrap()))
    }
}

/// A cutout's stored planes: alpha (w x h), luma (w x h, YCbCr only), chroma (cw x ch each, YCbCr
/// only) and depth (dw x dh), each with its own row width.
#[derive(Clone, PartialEq)]
struct Planes {
    w: usize,
    h: usize,
    a: Vec<u8>,
    y: Vec<u8>,
    cb: Vec<u8>,
    cr: Vec<u8>,
    d: Vec<u16>,
}

impl Planes {
    fn sized(w: usize, h: usize, colour: Colour) -> Self {
        let (cn, yn) = match colour {
            Colour::Ycbcr420 => (w.div_ceil(2) * h.div_ceil(2), w * h),
            Colour::Jpeg(_) => (0, 0),
        };
        Self {
            w,
            h,
            a: vec![0; w * h],
            y: vec![0; yn],
            cb: vec![0; cn],
            cr: vec![0; cn],
            d: vec![0; w.div_ceil(4) * h.div_ceil(4)],
        }
    }
    fn len(&self) -> usize {
        self.a.len() + self.y.len() + self.cb.len() + self.cr.len() + self.d.len() * 2
    }
    fn bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.len());
        for p in [&self.a, &self.y, &self.cb, &self.cr] {
            out.extend_from_slice(p);
        }
        out.extend(self.d.iter().map(|d| d.to_le_bytes()[0]));
        out.extend(self.d.iter().map(|d| d.to_le_bytes()[1]));
        out
    }
    fn read(&mut self, raw: &[u8]) {
        let mut at = 0;
        for p in [&mut self.a, &mut self.y, &mut self.cb, &mut self.cr] {
            let n = p.len();
            p.copy_from_slice(&raw[at..at + n]);
            at += n;
        }
        let n = self.d.len();
        for i in 0..n {
            self.d[i] = u16::from_le_bytes([raw[at + i], raw[at + n + i]]);
        }
    }
    /// The width of each plane's rows, in the order bytes() writes them.
    fn widths(&self) -> [usize; 5] {
        [
            self.w,
            self.w,
            self.w.div_ceil(2),
            self.w.div_ceil(2),
            self.w.div_ceil(4),
        ]
    }
    fn left(&mut self) {
        let [aw, yw, cw, _, dw] = self.widths();
        sub(&mut self.a, aw);
        sub(&mut self.y, yw);
        sub(&mut self.cb, cw);
        sub(&mut self.cr, cw);
        sub16(&mut self.d, dw);
    }
    fn unleft(&mut self) {
        let [aw, yw, cw, _, dw] = self.widths();
        add(&mut self.a, aw);
        add(&mut self.y, yw);
        add(&mut self.cb, cw);
        add(&mut self.cr, cw);
        add16(&mut self.d, dw);
    }

    /// Splits a cutout into planes (the lossy step), colour as YCbCr 4:2:0 or left out for JPEG.
    fn from_cut(cut: &Cut, colour: Colour) -> Self {
        let [_, _, w, h] = cut.crop.map(|v| v as usize);
        let mut p = Self::sized(w, h, colour);
        for i in 0..w * h {
            p.a[i] = cut.rgba[i * 4 + 3];
        }
        if colour == Colour::Ycbcr420 {
            let ycc: Vec<[f32; 3]> = cut
                .rgba
                .as_chunks::<4>()
                .0
                .iter()
                .map(|c| ycbcr(c[0], c[1], c[2]))
                .collect();
            for (y, c) in p.y.iter_mut().zip(&ycc) {
                *y = q(c[0]);
            }
            let cw = w.div_ceil(2);
            for by in 0..h.div_ceil(2) {
                for bx in 0..cw {
                    let (mut sum, mut weight) = ([0f32; 2], 0f32);
                    for (x, y) in [
                        (2 * bx, 2 * by),
                        (2 * bx + 1, 2 * by),
                        (2 * bx, 2 * by + 1),
                        (2 * bx + 1, 2 * by + 1),
                    ] {
                        if x < w && y < h {
                            let i = y * w + x;
                            // The object's own pixels only: shadow pixels are black, empty ones nothing.
                            let wt = if ycc[i][0] > 0. {
                                cut.rgba[i * 4 + 3] as f32
                            } else {
                                0.
                            };
                            sum = [sum[0] + ycc[i][1] * wt, sum[1] + ycc[i][2] * wt];
                            weight += wt;
                        }
                    }
                    let (cb, cr) = if weight > 0. {
                        (sum[0] / weight, sum[1] / weight)
                    } else {
                        (128., 128.)
                    };
                    p.cb[by * cw + bx] = q(cb);
                    p.cr[by * cw + bx] = q(cr);
                }
            }
        }
        let dw = w.div_ceil(4);
        for by in 0..h.div_ceil(4) {
            for bx in 0..dw {
                let codes: Vec<u16> = (0..16)
                    .map(|k| (4 * bx + k % 4, 4 * by + k / 4))
                    .filter(|&(x, y)| x < w && y < h)
                    .map(|(x, y)| cut.depth[y * w + x])
                    .filter(|&d| d > 0)
                    .collect();
                p.d[by * dw + bx] = if codes.is_empty() {
                    0
                } else {
                    (codes.iter().map(|&d| d as u64).sum::<u64>() / codes.len() as u64) as u16
                };
            }
        }
        p
    }

    fn ycbcr_to_rgba(&self) -> Vec<u8> {
        let (w, cw) = (self.w, self.w.div_ceil(2));
        let mut out = vec![0; self.w * self.h * 4];
        for i in 0..self.w * self.h {
            if self.a[i] == 0 {
                continue;
            }
            let (x, y) = (i % w, i / w);
            let c = (y / 2) * cw + x / 2;
            let [r, g, b] = rgb(self.y[i] as f32, self.cb[c] as f32, self.cr[c] as f32);
            out[i * 4..i * 4 + 4].copy_from_slice(&[r, g, b, self.a[i]]);
        }
        out
    }
    fn with_rgb(&self, rgb: &[u8]) -> Vec<u8> {
        let mut out = vec![0; self.w * self.h * 4];
        for i in 0..self.w * self.h {
            if self.a[i] > 0 {
                out[i * 4..i * 4 + 4].copy_from_slice(&[
                    rgb[i * 3],
                    rgb[i * 3 + 1],
                    rgb[i * 3 + 2],
                    self.a[i],
                ]);
            }
        }
        out
    }
    /// Depth per pixel: its 4x4 block's code where the pixel is visible.
    fn depth_full(&self) -> Vec<u16> {
        let dw = self.w.div_ceil(4);
        (0..self.w * self.h)
            .map(|i| {
                if self.a[i] == 0 {
                    0
                } else {
                    self.d[(i / self.w / 4) * dw + (i % self.w) / 4]
                }
            })
            .collect()
    }
}

fn q(v: f32) -> u8 {
    v.round().clamp(0., 255.) as u8
}
/// Full-range BT.601, as JPEG uses.
fn ycbcr(r: u8, g: u8, b: u8) -> [f32; 3] {
    let (r, g, b) = (r as f32, g as f32, b as f32);
    let y = 0.299 * r + 0.587 * g + 0.114 * b;
    [y, 128. + (b - y) * 0.564, 128. + (r - y) * 0.713]
}
fn rgb(y: f32, cb: f32, cr: f32) -> [u8; 3] {
    [
        q(y + 1.402 * (cr - 128.)),
        q(y - 0.344136 * (cb - 128.) - 0.714136 * (cr - 128.)),
        q(y + 1.772 * (cb - 128.)),
    ]
}
fn sub(p: &mut [u8], w: usize) {
    for row in p.chunks_mut(w) {
        for x in (1..row.len()).rev() {
            row[x] = row[x].wrapping_sub(row[x - 1]);
        }
    }
}
fn add(p: &mut [u8], w: usize) {
    for row in p.chunks_mut(w) {
        for x in 1..row.len() {
            row[x] = row[x].wrapping_add(row[x - 1]);
        }
    }
}
fn sub16(p: &mut [u16], w: usize) {
    for row in p.chunks_mut(w) {
        for x in (1..row.len()).rev() {
            row[x] = row[x].wrapping_sub(row[x - 1]);
        }
    }
}
fn add16(p: &mut [u16], w: usize) {
    for row in p.chunks_mut(w) {
        for x in 1..row.len() {
            row[x] = row[x].wrapping_add(row[x - 1]);
        }
    }
}

/// Colour grown outwards from visible pixels into empty ones (a few passes of neighbour averaging),
/// so a lossy codec's ringing at the alpha edge mixes in the object's colour, not black.
fn grow(cut: &Cut) -> Vec<u8> {
    let [_, _, w, h] = cut.crop.map(|v| v as usize);
    let mut rgb: Vec<[f32; 3]> = cut
        .rgba
        .as_chunks::<4>()
        .0
        .iter()
        .map(|c| [c[0] as f32, c[1] as f32, c[2] as f32])
        .collect();
    // Every visible pixel keeps its own colour, shadows (black) included; only empty ones are filled.
    let mut known: Vec<bool> = cut
        .rgba
        .as_chunks::<4>()
        .0
        .iter()
        .map(|c| c[3] > 0)
        .collect();
    for _ in 0..8 {
        let (prev, was) = (rgb.clone(), known.clone());
        for i in 0..w * h {
            if was[i] {
                continue;
            }
            let (x, y) = ((i % w) as i64, (i / w) as i64);
            let (mut sum, mut n) = ([0f32; 3], 0f32);
            for (dx, dy) in [(-1, 0), (1, 0), (0, -1), (0, 1)] {
                let (nx, ny) = (x + dx, y + dy);
                if nx >= 0
                    && ny >= 0
                    && nx < w as i64
                    && ny < h as i64
                    && was[(ny * w as i64 + nx) as usize]
                {
                    let j = (ny * w as i64 + nx) as usize;
                    sum = [
                        sum[0] + prev[j][0],
                        sum[1] + prev[j][1],
                        sum[2] + prev[j][2],
                    ];
                    n += 1.;
                }
            }
            if n > 0. {
                rgb[i] = sum.map(|v| v / n);
                known[i] = true;
            }
        }
    }
    rgb.into_iter().flat_map(|c| c.map(q)).collect()
}

/// How a packed clip compares with its source frames.
#[derive(Debug)]
pub struct Stats {
    pub source_bytes: usize,
    pub packed_bytes: usize,
    /// Colour PSNR over visible pixels, weighted by alpha, in dB.
    pub colour_psnr: f64,
    /// Mean absolute depth error over visible object pixels, in millimetres.
    pub depth_error_mm: f64,
    /// Mean time to decode one frame.
    pub decode_ms: f64,
}

/// Packs frames of cutouts into a clip, checks every frame decodes from the bytes to exactly the
/// reconstruction it intended, and measures that reconstruction against the source.
pub fn pack(
    frames: &[Vec<Cut>],
    faces: usize,
    fps: f32,
    near: f32,
    quantum: f32,
    colour: Colour,
) -> Result<(Vec<u8>, Stats)> {
    ensure!(!frames.is_empty(), "An animation needs frames");
    let mut table = Vec::new();
    let mut entries = Vec::new();
    let mut payload = Vec::new();
    for (fi, cuts) in frames.iter().enumerate() {
        table.push((entries.len() as u32, cuts.len() as u32));
        for cut in cuts {
            let [x, y, w, h] = cut.crop;
            ensure!(
                (cut.face as usize) < faces
                    && w > 0
                    && h > 0
                    && x + w <= cut.size
                    && y + h <= cut.size,
                "Invalid cutout in frame {fi}"
            );
            ensure!(
                cut.rgba.len() == (w * h * 4) as usize && cut.depth.len() == (w * h) as usize,
                "Cutout data doesn't match its crop in frame {fi}"
            );
            let planes = Planes::from_cut(cut, colour);
            let plain = zstd::bulk::compress(&planes.bytes(), 19)?;
            let mut l = planes.clone();
            l.left();
            let predicted = zstd::bulk::compress(&l.bytes(), 19)?;
            let (left, packed) = if predicted.len() < plain.len() {
                (true, predicted)
            } else {
                (false, plain)
            };
            let jpeg =
                match colour {
                    Colour::Jpeg(quality) => {
                        let mut out = Vec::new();
                        image::codecs::jpeg::JpegEncoder::new_with_quality(&mut out, quality)
                            .encode(&grow(cut), w, h, image::ExtendedColorType::Rgb8)?;
                        out
                    }
                    Colour::Ycbcr420 => Vec::new(),
                };
            entries.push(Entry {
                face: cut.face,
                left,
                size: cut.size,
                crop: cut.crop,
                offset: payload.len() as u32,
                planes: packed.len() as u32,
                jpeg: jpeg.len() as u32,
            });
            payload.extend_from_slice(&packed);
            payload.extend_from_slice(&jpeg);
        }
    }
    let mut out = Vec::new();
    out.extend_from_slice(MAGIC);
    out.extend_from_slice(&(frames.len() as u32).to_le_bytes());
    out.extend_from_slice(&fps.to_le_bytes());
    out.extend_from_slice(&near.to_le_bytes());
    out.extend_from_slice(&quantum.to_le_bytes());
    out.extend_from_slice(&[u8::from(matches!(colour, Colour::Jpeg(_))), 0, 0, 0]);
    out.extend_from_slice(&(entries.len() as u32).to_le_bytes());
    for (first, count) in &table {
        out.extend_from_slice(&first.to_le_bytes());
        out.extend_from_slice(&count.to_le_bytes());
    }
    for e in &entries {
        out.extend_from_slice(&[e.face, u8::from(e.left), 0, 0]);
        for v in [
            e.size, e.crop[0], e.crop[1], e.crop[2], e.crop[3], e.offset, e.planes, e.jpeg,
        ] {
            out.extend_from_slice(&v.to_le_bytes());
        }
    }
    out.extend_from_slice(&payload);

    // Every frame must decode from the bytes to the reconstruction the planes describe (for JPEG,
    // the alpha and depth exactly; colour is the codec's). Then measure against the source.
    let clip = Clip::parse(out.clone(), faces)?;
    let (mut err, mut weight, mut depth_err, mut depth_n, mut decode) =
        (0f64, 0f64, 0f64, 0u64, 0f64);
    for (fi, cuts) in frames.iter().enumerate() {
        let start = std::time::Instant::now();
        let mut got = clip.frame(fi)?;
        decode += start.elapsed().as_secs_f64();
        let mut want = cuts.clone();
        got.sort_by_key(|c| c.face);
        want.sort_by_key(|c| c.face);
        ensure!(
            got.len() == want.len(),
            "Frame {fi} decoded {} cutouts, packed {}",
            got.len(),
            want.len()
        );
        for (g, s) in got.iter().zip(&want) {
            let planes = Planes::from_cut(s, colour);
            ensure!(
                g.crop == s.crop && g.face == s.face,
                "Frame {fi} cutout moved"
            );
            ensure!(
                g.depth == planes.depth_full(),
                "Frame {fi} depth doesn't decode back"
            );
            if colour == Colour::Ycbcr420 && g.rgba != planes.ycbcr_to_rgba() {
                bail!("Frame {fi} colour doesn't decode back");
            }
            for i in 0..s.depth.len() {
                let a = s.rgba[i * 4 + 3] as f64 / 255.;
                if a == 0. {
                    continue;
                }
                for k in 0..3 {
                    err += a * (g.rgba[i * 4 + k] as f64 - s.rgba[i * 4 + k] as f64).powi(2);
                }
                weight += 3. * a;
                if s.depth[i] > 0
                    && g.depth[i] > 0
                    && (s.rgba[i * 4] | s.rgba[i * 4 + 1] | s.rgba[i * 4 + 2]) > 0
                {
                    depth_err +=
                        (g.depth[i] as f64 - s.depth[i] as f64).abs() * quantum as f64 * 1000.;
                    depth_n += 1;
                }
            }
        }
    }
    let mse = err / weight.max(1.);
    let stats = Stats {
        source_bytes: frames.iter().flatten().map(|c| c.depth.len() * 8).sum(),
        packed_bytes: out.len(),
        colour_psnr: if mse > 0. {
            10. * (255f64 * 255. / mse).log10()
        } else {
            f64::INFINITY
        },
        depth_error_mm: depth_err / depth_n.max(1) as f64,
        decode_ms: decode * 1000. / frames.len() as f64,
    };
    Ok((out, stats))
}
