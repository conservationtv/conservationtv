//! Gaussian splats: loading a scan (a `.ply` or `.spz` file from a scanning app or a
//! video-to-splat service), drawing it on the CPU, and baking a camera's scene bundle from a
//! point inside it.
//!
//! A splat is a place; a camera is one point in it. `bake` renders the six cube faces of colour
//! and depth around that point, which is everything the simulator needs: the runtime never sees
//! the splat. `render` draws any single view, for an app's preview while the user chooses where
//! the camera goes.
//!
//! Everything here works in the simulator's world: X right, Y forward, Z up, in metres. Files
//! are turned into it as they load (`Up`).
use anyhow::{Context, Result, bail, ensure};
use rayon::prelude::*;
use std::path::Path;

type V3 = [f32; 3];
type M3 = [[f32; 3]; 3];

/// Which way up a file's own axes are. Splat PLY files are conventionally Y down, Z forward (the
/// frame the original 3D Gaussian Splatting code trains in); SPZ files are Y up, Z back.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Up {
    /// The file format's convention: `YDown` for PLY, `YUp` for SPZ.
    #[default]
    Auto,
    YDown,
    YUp,
    ZUp,
}

impl Up {
    /// The rotation taking the file's axes to the simulator's.
    fn matrix(self) -> M3 {
        match self {
            Up::YDown | Up::Auto => [[1., 0., 0.], [0., 0., 1.], [0., -1., 0.]],
            Up::YUp => [[1., 0., 0.], [0., 0., -1.], [0., 1., 0.]],
            Up::ZUp => [[1., 0., 0.], [0., 1., 0.], [0., 0., 1.]],
        }
    }
}

/// View-dependent colour: spherical harmonics above the base colour, `coefficients` per channel
/// (3, 8 or 15 for degrees 1 to 3), stored per gaussian as coefficient then channel. Each is
/// kept in 8 bits, in 128ths, as SPZ stores them: a scan has up to 45 per gaussian, and at full
/// precision they would be most of its memory for a difference nobody can see.
struct Harmonics {
    coefficients: usize,
    data: Vec<i8>,
}

/// A loaded scan. Positions and shapes are in the simulator's world.
pub struct Splat {
    position: Vec<V3>,
    /// The upper triangle of each gaussian's 3 × 3 covariance: xx, xy, xz, yy, yz, zz.
    covariance: Vec<[f32; 6]>,
    opacity: Vec<f32>,
    /// The colour seen from every direction, before any view-dependent part; display-referred.
    base: Vec<V3>,
    harmonics: Option<Harmonics>,
    /// Each gaussian's longest standard deviation, in metres.
    size: Vec<f32>,
    /// The simulator-to-file rotation, for evaluating view-dependent colour in the file's frame.
    to_file: M3,
}

const SH_C0: f32 = 0.282_094_8;
const SH_C1: f32 = 0.488_602_5;
const SH_C2: [f32; 5] = [
    1.092_548_4,
    -1.092_548_4,
    0.315_391_57,
    -1.092_548_4,
    0.546_274_2,
];
const SH_C3: [f32; 7] = [
    -0.590_043_6,
    2.890_611_4,
    -0.457_045_8,
    0.373_176_33,
    -0.457_045_8,
    1.445_305_7,
    -0.590_043_6,
];

fn mul(m: &M3, v: V3) -> V3 {
    [
        m[0][0] * v[0] + m[0][1] * v[1] + m[0][2] * v[2],
        m[1][0] * v[0] + m[1][1] * v[1] + m[1][2] * v[2],
        m[2][0] * v[0] + m[2][1] * v[1] + m[2][2] * v[2],
    ]
}
fn transpose(m: &M3) -> M3 {
    [
        [m[0][0], m[1][0], m[2][0]],
        [m[0][1], m[1][1], m[2][1]],
        [m[0][2], m[1][2], m[2][2]],
    ]
}
fn sub(a: V3, b: V3) -> V3 {
    [a[0] - b[0], a[1] - b[1], a[2] - b[2]]
}
fn cross(a: V3, b: V3) -> V3 {
    [
        a[1] * b[2] - a[2] * b[1],
        a[2] * b[0] - a[0] * b[2],
        a[0] * b[1] - a[1] * b[0],
    ]
}
fn dot(a: V3, b: V3) -> f32 {
    a[0] * b[0] + a[1] * b[1] + a[2] * b[2]
}
fn normalized(v: V3) -> V3 {
    let n = dot(v, v).sqrt().max(1e-12);
    [v[0] / n, v[1] / n, v[2] / n]
}

/// One gaussian as a file gives it, in the file's own frame.
struct Raw {
    position: V3,
    /// Standard deviations along the gaussian's own axes.
    scale: V3,
    /// x, y, z, w.
    rotation: [f32; 4],
    opacity: f32,
    /// The first (direction-free) harmonic per channel.
    dc: V3,
}

impl Splat {
    /// Loads a `.ply` or `.spz` splat. `up` says which way up the file is; `Up::Auto` takes the
    /// format's convention.
    pub fn load(path: &Path, up: Up) -> Result<Self> {
        let bytes =
            std::fs::read(path).with_context(|| format!("Couldn't read {}", path.display()))?;
        Self::from_bytes(&bytes, up).with_context(|| format!("Couldn't load {}", path.display()))
    }

    /// As `load`, from the file's bytes: PLY and SPZ are told apart by how they start.
    pub fn from_bytes(bytes: &[u8], up: Up) -> Result<Self> {
        let ply = bytes.starts_with(b"ply");
        let (raw, harmonics) = if ply {
            read_ply(bytes)?
        } else {
            read_spz(bytes)?
        };
        ensure!(!raw.is_empty(), "The file holds no gaussians");
        let up = match up {
            Up::Auto if ply => Up::YDown,
            Up::Auto => Up::YUp,
            other => other,
        };
        Ok(Self::assemble(raw, harmonics, up.matrix()))
    }

    fn assemble(raw: Vec<Raw>, harmonics: Option<Harmonics>, to_sim: M3) -> Self {
        let n = raw.len();
        let mut splat = Splat {
            position: Vec::with_capacity(n),
            covariance: Vec::with_capacity(n),
            opacity: Vec::with_capacity(n),
            base: Vec::with_capacity(n),
            harmonics,
            size: Vec::with_capacity(n),
            to_file: transpose(&to_sim),
        };
        for g in &raw {
            let [x, y, z, w] = g.rotation;
            let r: M3 = [
                [
                    1. - 2. * (y * y + z * z),
                    2. * (x * y - w * z),
                    2. * (x * z + w * y),
                ],
                [
                    2. * (x * y + w * z),
                    1. - 2. * (x * x + z * z),
                    2. * (y * z - w * x),
                ],
                [
                    2. * (x * z - w * y),
                    2. * (y * z + w * x),
                    1. - 2. * (x * x + y * y),
                ],
            ];
            // M = to_sim · R · S; the covariance is M · Mᵀ.
            let mut m = [[0f32; 3]; 3];
            for (i, row) in m.iter_mut().enumerate() {
                for (j, cell) in row.iter_mut().enumerate() {
                    *cell = (0..3).map(|k| to_sim[i][k] * r[k][j]).sum::<f32>() * g.scale[j];
                }
            }
            let c = |i: usize, j: usize| (0..3).map(|k| m[i][k] * m[j][k]).sum::<f32>();
            splat.position.push(mul(&to_sim, g.position));
            splat
                .covariance
                .push([c(0, 0), c(0, 1), c(0, 2), c(1, 1), c(1, 2), c(2, 2)]);
            splat.opacity.push(g.opacity);
            splat.base.push([
                0.5 + SH_C0 * g.dc[0],
                0.5 + SH_C0 * g.dc[1],
                0.5 + SH_C0 * g.dc[2],
            ]);
            splat.size.push(g.scale[0].max(g.scale[1]).max(g.scale[2]));
        }
        splat
    }

    pub fn len(&self) -> usize {
        self.position.len()
    }
    pub fn is_empty(&self) -> bool {
        self.position.is_empty()
    }

    /// Where most of the scan is: the box that leaves out the `trim` share of gaussian centres at
    /// each end of each axis (0.01 drops a far sky shell and a few strays; 0.05 most floaters).
    pub fn extent(&self, trim: f32) -> (V3, V3) {
        let step = (self.len() / 200_000).max(1);
        let (mut lo, mut hi) = ([0f32; 3], [0f32; 3]);
        for axis in 0..3 {
            let mut values: Vec<f32> = self
                .position
                .iter()
                .step_by(step)
                .map(|p| p[axis])
                .collect();
            values.sort_unstable_by(f32::total_cmp);
            let last = values.len() - 1;
            let cut = ((values.len() as f32 * trim.clamp(0., 0.49)) as usize).min(last);
            lo[axis] = values[cut];
            hi[axis] = values[last - cut];
        }
        (lo, hi)
    }

    /// Where the scan is densest: the median gaussian centre on each axis. Unlike the middle of
    /// `extent`, it lies inside what was scanned, so it makes a first viewpoint.
    pub fn centre(&self) -> V3 {
        let step = (self.len() / 200_000).max(1);
        [0, 1, 2].map(|axis| {
            let mut values: Vec<f32> = self
                .position
                .iter()
                .step_by(step)
                .map(|p| p[axis])
                .collect();
            let middle = values.len() / 2;
            *values.select_nth_unstable_by(middle, f32::total_cmp).1
        })
    }

    /// Whether `position` (somewhere a person might stand) is under a ceiling: most of what is
    /// straight above it is scan, all at about one height and clear of the head. Floaters and
    /// foliage cover the sky too, but at every height. A guess at whether the scan is of a room.
    pub fn roofed(&self, position: V3) -> bool {
        const SIDE: usize = 48;
        let focal = SIDE as f32 / 2.;
        let view = View::facing(
            position,
            [0., 0., 1.],
            [0., 1., 0.],
            SIDE,
            SIDE,
            Projection::Perspective {
                fx: focal,
                fy: focal,
            },
        );
        // Without the large soft gaussians: a phone scan's floaters hang close overhead.
        let above = render(self, &view, &Surroundings::Outdoors.filter(Cleanup::Light));
        // Looking straight up, a surface's depth along the view is its height above the eye.
        let mut heights: Vec<f32> = above.depth.iter().copied().filter(|d| *d > 0.).collect();
        if heights.len() < SIDE * SIDE * 2 / 3 {
            return false;
        }
        heights.sort_unstable_by(f32::total_cmp);
        // Clutter hanging within arm's reach of the eye is no ceiling either.
        let (low, high) = (heights[heights.len() / 10], heights[heights.len() * 9 / 10]);
        low > 0.45 && high - low < 0.6
    }

    /// The height of the ground or floor: the lowest well-populated 5 cm layer of the scan (one
    /// holding at least a quarter of what the fullest layer in the lower half does, so furniture
    /// above a plain floor doesn't win). A guess, for showing a viewpoint's height above it.
    pub fn floor(&self) -> f32 {
        let (lo, hi) = self.extent(0.01);
        let top = (lo[2] + hi[2]) / 2.;
        let bins = (((top - lo[2]) / 0.05).ceil() as usize).clamp(1, 4000);
        let mut counts = vec![0u32; bins];
        let step = (self.len() / 400_000).max(1);
        for p in self.position.iter().step_by(step) {
            let bin = (p[2] - lo[2]) / 0.05;
            if bin >= 0. && (bin as usize) < bins {
                counts[bin as usize] += 1;
            }
        }
        let fullest = counts.iter().copied().max().unwrap_or(0);
        let floor = counts.iter().position(|c| *c * 4 >= fullest).unwrap_or(0);
        lo[2] + (floor as f32 + 0.5) * 0.05
    }

    /// The colour of gaussian `i` seen along `direction` (unit, simulator world, from the eye).
    fn colour(&self, i: usize, direction: V3) -> V3 {
        let mut colour = self.base[i];
        let Some(h) = &self.harmonics else {
            return colour;
        };
        let [x, y, z] = mul(&self.to_file, direction);
        let sh = &h.data[i * h.coefficients * 3..(i + 1) * h.coefficients * 3];
        let mut add = |j: usize, weight: f32| {
            for c in 0..3 {
                colour[c] += weight * (sh[j * 3 + c] as f32 / 128.);
            }
        };
        add(0, -SH_C1 * y);
        add(1, SH_C1 * z);
        add(2, -SH_C1 * x);
        if h.coefficients >= 8 {
            let (xx, yy, zz, xy, yz, xz) = (x * x, y * y, z * z, x * y, y * z, x * z);
            add(3, SH_C2[0] * xy);
            add(4, SH_C2[1] * yz);
            add(5, SH_C2[2] * (2. * zz - xx - yy));
            add(6, SH_C2[3] * xz);
            add(7, SH_C2[4] * (xx - yy));
            if h.coefficients >= 15 {
                add(8, SH_C3[0] * y * (3. * xx - yy));
                add(9, SH_C3[1] * xy * z);
                add(10, SH_C3[2] * y * (4. * zz - xx - yy));
                add(11, SH_C3[3] * z * (2. * zz - 3. * xx - 3. * yy));
                add(12, SH_C3[4] * x * (4. * zz - xx - yy));
                add(13, SH_C3[5] * z * (xx - yy));
                add(14, SH_C3[6] * x * (xx - 3. * yy));
            }
        }
        colour.map(|c| c.max(0.))
    }
}

/// The scalar type sizes a PLY header can name.
fn ply_size(kind: &str) -> Option<usize> {
    Some(match kind {
        "char" | "uchar" | "int8" | "uint8" => 1,
        "short" | "ushort" | "int16" | "uint16" => 2,
        "int" | "uint" | "float" | "int32" | "uint32" | "float32" => 4,
        "double" | "float64" => 8,
        _ => return None,
    })
}

fn read_ply(bytes: &[u8]) -> Result<(Vec<Raw>, Option<Harmonics>)> {
    const END: &[u8] = b"end_header\n";
    let header_end = bytes
        .windows(END.len())
        .position(|w| w == END)
        .context("Not a PLY file: its header never ends")?
        + END.len();
    let header = std::str::from_utf8(&bytes[..header_end]).context("The PLY header isn't text")?;
    let mut count = None;
    // Each vertex property's name, byte offset and whether it is a 32-bit float.
    let mut properties: Vec<(&str, usize, bool)> = Vec::new();
    let mut stride = 0;
    let mut in_vertex = false;
    for line in header.lines() {
        let words: Vec<&str> = line.split_whitespace().collect();
        match words.as_slice() {
            ["format", format, ..] => ensure!(
                *format == "binary_little_endian",
                "Only binary little-endian PLY files are supported (this one is {format})"
            ),
            ["element", "vertex", n] => {
                count = Some(
                    n.parse::<usize>()
                        .context("The PLY vertex count isn't a number")?,
                );
                in_vertex = true;
            }
            ["element", ..] => {
                // Elements before the vertices would shift where they start.
                ensure!(
                    count.is_some(),
                    "This PLY puts other elements before its vertices"
                );
                in_vertex = false;
            }
            ["property", "list", ..] if in_vertex => {
                bail!("This PLY has list properties on its vertices")
            }
            ["property", kind, name] if in_vertex => {
                let size =
                    ply_size(kind).with_context(|| format!("Unknown PLY property type {kind}"))?;
                properties.push((name, stride, matches!(*kind, "float" | "float32")));
                stride += size;
            }
            _ => {}
        }
    }
    let count = count.context("The PLY has no vertices")?;
    let find = |name: &str| properties.iter().find(|p| p.0 == name).copied();
    let need = |name: &str| -> Result<usize> {
        let (_, offset, float) = find(name).with_context(|| {
            format!("This PLY is a point cloud or mesh, not a Gaussian splat: it has no `{name}` field. Export the scan as a splat (in Scaniverse, scan in Splat mode)")
        })?;
        ensure!(float, "The PLY field `{name}` isn't a 32-bit float");
        Ok(offset)
    };
    let position = [need("x")?, need("y")?, need("z")?];
    let dc = [need("f_dc_0")?, need("f_dc_1")?, need("f_dc_2")?];
    let opacity = need("opacity")?;
    let scale = [need("scale_0")?, need("scale_1")?, need("scale_2")?];
    let rotation = [
        need("rot_0")?,
        need("rot_1")?,
        need("rot_2")?,
        need("rot_3")?,
    ];
    let rest: Vec<usize> = (0..)
        .map_while(|i| find(&format!("f_rest_{i}")).filter(|p| p.2).map(|p| p.1))
        .collect();
    let body = &bytes[header_end..];
    ensure!(
        count.checked_mul(stride).is_some_and(|n| body.len() >= n),
        "The PLY is cut short: {count} gaussians of {stride} bytes don't fit in it"
    );
    let float = |row: &[u8], offset: usize| {
        f32::from_le_bytes([
            row[offset],
            row[offset + 1],
            row[offset + 2],
            row[offset + 3],
        ])
    };
    // PLY stores the harmonics channel by channel; keep whole degrees only (3, 8 or 15 each).
    let per_channel = match rest.len() / 3 {
        n if n >= 15 => 15,
        n if n >= 8 => 8,
        n if n >= 3 => 3,
        _ => 0,
    };
    let file_per_channel = rest.len() / 3;
    let mut raw = Vec::with_capacity(count);
    let mut harmonics = Vec::with_capacity(if per_channel > 0 {
        count * per_channel * 3
    } else {
        0
    });
    for row in body.chunks_exact(stride).take(count) {
        let p = position.map(|o| float(row, o));
        let s = scale.map(|o| float(row, o).exp());
        // PLY quaternions are w, x, y, z.
        let [w, x, y, z] = rotation.map(|o| float(row, o));
        let norm = (w * w + x * x + y * y + z * z).sqrt();
        if !(p.iter().all(|v| v.is_finite())
            && s.iter().all(|v| v.is_finite() && *v > 0.)
            && norm > 0.)
        {
            continue;
        }
        raw.push(Raw {
            position: p,
            scale: s,
            rotation: [x / norm, y / norm, z / norm, w / norm],
            // An infinite logit is simply fully opaque.
            opacity: 1. / (1. + (-float(row, opacity)).exp()),
            dc: dc.map(|o| float(row, o)),
        });
        for j in 0..per_channel {
            for c in 0..3 {
                harmonics.push(
                    (float(row, rest[c * file_per_channel + j]) * 128.)
                        .round()
                        .clamp(-128., 127.) as i8,
                );
            }
        }
    }
    Ok((
        raw,
        (per_channel > 0).then_some(Harmonics {
            coefficients: per_channel,
            data: harmonics,
        }),
    ))
}

const SPZ_MAGIC: u32 = 0x5053_474e;

/// Niantic's SPZ: versions 2 and 3 are one gzip stream, version 4 a header and one zstd stream
/// per attribute. Positions are 24-bit fixed point, everything else a byte per value (rotations
/// three bytes in version 2, four from version 3).
fn read_spz(bytes: &[u8]) -> Result<(Vec<Raw>, Option<Harmonics>)> {
    let u32_at = |b: &[u8], at: usize| u32::from_le_bytes([b[at], b[at + 1], b[at + 2], b[at + 3]]);
    let sh_dim = |degree: u8| -> Result<usize> {
        Ok(match degree {
            0 => 0,
            1 => 3,
            2 => 8,
            3 => 15,
            4 => 24,
            d => bail!("SPZ with spherical harmonics of degree {d} isn't supported"),
        })
    };
    // The attribute blocks in file order: positions, alphas, colours, scales, rotations, harmonics.
    let (version, n, degree, fractional, blocks): (u32, usize, u8, u8, Vec<Vec<u8>>);
    if bytes.starts_with(&[0x1f, 0x8b]) {
        let mut data = Vec::new();
        std::io::Read::read_to_end(&mut flate2::read::MultiGzDecoder::new(bytes), &mut data)
            .context("The SPZ file's gzip data is damaged")?;
        ensure!(
            data.len() >= 16 && u32_at(&data, 0) == SPZ_MAGIC,
            "Not an SPZ file"
        );
        version = u32_at(&data, 4);
        ensure!(
            (2..=3).contains(&version),
            "SPZ version {version} isn't supported"
        );
        n = u32_at(&data, 8) as usize;
        degree = data[12];
        fractional = data[13];
        let rotation_bytes = if version >= 3 { 4 } else { 3 };
        let sizes = [
            n * 9,
            n,
            n * 3,
            n * 3,
            n * rotation_bytes,
            n * sh_dim(degree)? * 3,
        ];
        ensure!(
            data.len() >= 16 + sizes.iter().sum::<usize>(),
            "The SPZ file is cut short"
        );
        let mut at = 16;
        blocks = sizes
            .iter()
            .map(|size| {
                at += size;
                data[at - size..at].to_vec()
            })
            .collect();
    } else {
        ensure!(
            bytes.len() >= 32 && u32_at(bytes, 0) == SPZ_MAGIC,
            "Not a splat file: it is neither PLY nor SPZ"
        );
        version = u32_at(bytes, 4);
        ensure!(version == 4, "SPZ version {version} isn't supported");
        n = u32_at(bytes, 8) as usize;
        degree = bytes[12];
        fractional = bytes[13];
        let (streams, toc) = (bytes[15] as usize, u32_at(bytes, 16) as usize);
        let sizes = [n * 9, n, n * 3, n * 3, n * 4, n * sh_dim(degree)? * 3];
        let wanted: Vec<usize> = sizes.iter().copied().filter(|s| *s > 0).collect();
        ensure!(
            streams == wanted.len() && toc >= 32 && toc + streams * 16 <= bytes.len(),
            "The SPZ file's table of contents is damaged"
        );
        let mut at = toc + streams * 16;
        let mut decoded = Vec::new();
        for (i, size) in wanted.iter().enumerate() {
            let entry = toc + i * 16;
            let compressed =
                u64::from_le_bytes(bytes[entry..entry + 8].try_into().unwrap()) as usize;
            ensure!(
                at.checked_add(compressed)
                    .is_some_and(|end| end <= bytes.len()),
                "The SPZ file is cut short"
            );
            // Extension frames may follow the last stream's own frame; only its bytes are wanted.
            let mut stream = zstd::stream::decode_all(&bytes[at..at + compressed])
                .context("The SPZ file's zstd data is damaged")?;
            ensure!(
                stream.len() >= *size,
                "An SPZ stream is shorter than its header says"
            );
            stream.truncate(*size);
            decoded.push(stream);
            at += compressed;
        }
        let mut decoded = decoded.into_iter();
        blocks = sizes
            .iter()
            .map(|size| {
                if *size > 0 {
                    decoded.next().unwrap()
                } else {
                    Vec::new()
                }
            })
            .collect();
    }
    let [positions, alphas, colours, scales, rotations, sh] = &blocks[..] else {
        unreachable!()
    };
    let fixed = 1. / (1u32 << fractional.min(23)) as f32;
    let mut raw = Vec::with_capacity(n);
    for i in 0..n {
        let coordinate = |axis: usize| {
            let b = &positions[i * 9 + axis * 3..];
            let mut v = b[0] as i32 | (b[1] as i32) << 8 | (b[2] as i32) << 16;
            if v & 0x80_0000 != 0 {
                v -= 0x100_0000;
            }
            v as f32 * fixed
        };
        let rotation = if version >= 3 {
            // The three smallest components, 10 bits each (9 of magnitude and a sign), and
            // which one was dropped in the top two bits.
            let mut packed = u32_at(rotations, i * 4);
            let largest = (packed >> 30) as usize;
            let mut q = [0f32; 4];
            let mut sum = 0.;
            for (k, value) in q.iter_mut().enumerate().rev() {
                if k != largest {
                    let magnitude = std::f32::consts::FRAC_1_SQRT_2 * (packed & 511) as f32 / 511.;
                    *value = if packed >> 9 & 1 == 1 {
                        -magnitude
                    } else {
                        magnitude
                    };
                    sum += magnitude * magnitude;
                    packed >>= 10;
                }
            }
            q[largest] = (1. - sum).max(0.).sqrt();
            q
        } else {
            let [x, y, z] = [0, 1, 2].map(|k| rotations[i * 3 + k] as f32 / 127.5 - 1.);
            [x, y, z, (1. - x * x - y * y - z * z).max(0.).sqrt()]
        };
        raw.push(Raw {
            position: [coordinate(0), coordinate(1), coordinate(2)],
            scale: [0, 1, 2].map(|k| (scales[i * 3 + k] as f32 / 16. - 10.).exp()),
            rotation,
            opacity: alphas[i] as f32 / 255.,
            dc: [0, 1, 2].map(|k| (colours[i * 3 + k] as f32 / 255. - 0.5) / 0.15),
        });
    }
    // SPZ already stores harmonics coefficient by coefficient; degree 4's extra nine are unused.
    let file = sh_dim(degree)?;
    let used = file.min(15);
    let harmonics = (used > 0).then(|| Harmonics {
        coefficients: used,
        data: sh
            .chunks_exact(file * 3)
            .flat_map(|g| g[..used * 3].iter().map(|v| (*v as i16 - 128) as i8))
            .collect(),
    });
    Ok((raw, harmonics))
}

/// How a view projects.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Projection {
    /// A pinhole with these focal lengths in pixels.
    Perspective { fx: f32, fy: f32 },
    /// Parallel rays, at this many pixels per metre: a plan or elevation.
    Orthographic { pixels_per_metre: f32 },
}

/// One picture of the splat: where from, which way, how big.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct View {
    pub origin: V3,
    /// World-to-view rows: the view's right, down and forward directions.
    pub rotation: M3,
    pub width: usize,
    pub height: usize,
    pub projection: Projection,
}

impl View {
    /// A view looking along `forward` with `up` roughly upward in the picture.
    pub fn facing(
        origin: V3,
        forward: V3,
        up: V3,
        width: usize,
        height: usize,
        projection: Projection,
    ) -> Self {
        let forward = normalized(forward);
        let right = normalized(cross(forward, up));
        View {
            origin,
            rotation: [right, cross(forward, right), forward],
            width,
            height,
            projection,
        }
    }

    /// A camera's view: `yaw` turns right from +Y, `pitch` tilts up, both in degrees, with a
    /// horizontal field of view of `fov` degrees.
    pub fn looking(
        origin: V3,
        yaw: f32,
        pitch: f32,
        fov: f32,
        width: usize,
        height: usize,
    ) -> Self {
        let f = 0.5 * width as f32 / (fov.to_radians() / 2.).tan();
        Self::facing(
            origin,
            direction(yaw, pitch),
            [0., 0., 1.],
            width,
            height,
            Projection::Perspective { fx: f, fy: f },
        )
    }

    /// The unit direction, in the world, that pixel `(x, y)` looks along.
    pub fn ray(&self, x: usize, y: usize) -> V3 {
        let [right, down, ahead] = self.rotation;
        match self.projection {
            Projection::Perspective { fx, fy } => {
                let (u, v) = (
                    (x as f32 + 0.5 - self.width as f32 / 2.) / fx,
                    (y as f32 + 0.5 - self.height as f32 / 2.) / fy,
                );
                normalized([0, 1, 2].map(|c| ahead[c] + u * right[c] + v * down[c]))
            }
            Projection::Orthographic { .. } => ahead,
        }
    }

    /// Straight down onto the square of `metres` a side centred on `centre`, north (+Y) up, seen
    /// from `height`.
    pub fn plan(centre: [f32; 2], height: f32, metres: f32, size: usize) -> Self {
        Self::facing(
            [centre[0], centre[1], height],
            [0., 0., -1.],
            [0., 1., 0.],
            size,
            size,
            Projection::Orthographic {
                pixels_per_metre: size as f32 / metres,
            },
        )
    }
}

/// The unit direction `yaw` degrees right of +Y and `pitch` degrees above level.
pub fn direction(yaw: f32, pitch: f32) -> V3 {
    let (yaw, pitch) = (yaw.to_radians(), pitch.to_radians());
    [
        yaw.sin() * pitch.cos(),
        yaw.cos() * pitch.cos(),
        pitch.sin(),
    ]
}

/// Which gaussians a picture leaves out.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Filter {
    /// Gaussians centred within this many metres of the eye: with the eye inside or beside
    /// something, they would smear across the whole picture.
    pub near: f32,
    /// Gaussians centred further than this from the eye (a scanning app's far sky shell).
    pub far: f32,
    /// Gaussians whose longest standard deviation exceeds this many metres. Phone scans hang
    /// large soft ones in the air where they saw too little: floaters.
    pub largest: f32,
    /// Gaussians centred above this height: lifts the ceiling off for a plan.
    pub ceiling: f32,
}

impl Default for Filter {
    fn default() -> Self {
        Filter {
            near: 0.3,
            far: f32::INFINITY,
            largest: f32::INFINITY,
            ceiling: f32::INFINITY,
        }
    }
}

/// A drawn view: colour not yet laid over a background, the depth of the first surface, and how
/// much shows through.
pub struct Raster {
    pub width: usize,
    pub height: usize,
    /// Accumulated colour per pixel, display-referred and weighted by coverage.
    pub colour: Vec<V3>,
    /// The distance along the view's axis at which each pixel became half covered, in metres;
    /// 0 where it never did.
    pub depth: Vec<f32>,
    /// The share of the background still showing, 1 (nothing drawn) to 0.
    pub through: Vec<f32>,
}

impl Raster {
    /// The picture as RGBA8, over `background` (given the pixel's x and y).
    pub fn rgba(&self, background: impl Fn(usize, usize) -> V3 + Sync) -> Vec<u8> {
        let mut out = vec![255u8; self.width * self.height * 4];
        out.par_chunks_mut(self.width * 4)
            .enumerate()
            .for_each(|(y, row)| {
                for x in 0..self.width {
                    let i = y * self.width + x;
                    let through = self.through[i];
                    let back = if through > 0.002 {
                        background(x, y)
                    } else {
                        [0.; 3]
                    };
                    for c in 0..3 {
                        row[x * 4 + c] = ((self.colour[i][c] + through * back[c]).clamp(0., 1.)
                            * 255.
                            + 0.5) as u8;
                    }
                }
            });
        out
    }
}

/// A gaussian as it lands on the picture.
#[derive(Clone, Copy)]
struct Projected {
    x: f32,
    y: f32,
    /// The conic: a pixel `(dx, dy)` from the centre has weight `exp(-(a dx² + 2 b dx dy + c dy²) / 2)`.
    a: f32,
    b: f32,
    c: f32,
    /// How large that quadratic may grow before the gaussian adds under 1/255.
    reach: f32,
    radius: f32,
    depth: f32,
    opacity: f32,
    colour: V3,
}

/// Rows per band: bands are drawn in parallel, each over the gaussians that reach it.
const BAND: usize = 16;
/// A pixel this covered takes no more.
const COVERED: f32 = 1e-3;

/// Draws `view` of the splat, leaving out what `filter` says.
pub fn render(splat: &Splat, view: &View, filter: &Filter) -> Raster {
    let (w, h) = (view.width, view.height);
    let rot = view.rotation;
    let (near2, far2) = (filter.near * filter.near, filter.far * filter.far);
    let mut projected: Vec<Projected> = (0..splat.len())
        .into_par_iter()
        .filter_map(|i| {
            let size = splat.size[i];
            let p = splat.position[i];
            if size > filter.largest || p[2] > filter.ceiling || splat.opacity[i] <= 1. / 255. {
                return None;
            }
            let offset = sub(p, view.origin);
            let t = mul(&rot, offset);
            // The 2 × 3 Jacobian of the projection at the gaussian's centre, and where it lands.
            let (j, x, y) = match view.projection {
                Projection::Perspective { fx, fy } => {
                    let distance2 = dot(offset, offset);
                    if t[2] <= 0.05 || distance2 < near2 || distance2 > far2 {
                        return None;
                    }
                    let z = t[2];
                    let (lim_x, lim_y) = (0.65 * w as f32 / fx, 0.65 * h as f32 / fy);
                    if t[0].abs() > lim_x * z + 3. * size || t[1].abs() > lim_y * z + 3. * size {
                        return None;
                    }
                    let (tx, ty) = (
                        (t[0] / z).clamp(-lim_x, lim_x) * z,
                        (t[1] / z).clamp(-lim_y, lim_y) * z,
                    );
                    (
                        [
                            [fx / z, 0., -fx * tx / (z * z)],
                            [0., fy / z, -fy * ty / (z * z)],
                        ],
                        fx * t[0] / z + w as f32 / 2.,
                        fy * t[1] / z + h as f32 / 2.,
                    )
                }
                Projection::Orthographic {
                    pixels_per_metre: s,
                } => (
                    [[s, 0., 0.], [0., s, 0.]],
                    s * t[0] + w as f32 / 2.,
                    s * t[1] + h as f32 / 2.,
                ),
            };
            // A = J · rotation; the picture-plane covariance is A Σ Aᵀ.
            let a: [[f32; 3]; 2] = [0, 1].map(|r| {
                [0, 1, 2].map(|c| j[r][0] * rot[0][c] + j[r][1] * rot[1][c] + j[r][2] * rot[2][c])
            });
            let s = splat.covariance[i];
            let sigma = |u: &[f32; 3], v: &[f32; 3]| {
                u[0] * (s[0] * v[0] + s[1] * v[1] + s[2] * v[2])
                    + u[1] * (s[1] * v[0] + s[3] * v[1] + s[4] * v[2])
                    + u[2] * (s[2] * v[0] + s[4] * v[1] + s[5] * v[2])
            };
            // 0.3 of a pixel keeps a gaussian smaller than one from vanishing between pixels.
            let (cxx, cxy, cyy) = (
                sigma(&a[0], &a[0]) + 0.3,
                sigma(&a[0], &a[1]),
                sigma(&a[1], &a[1]) + 0.3,
            );
            let det = cxx * cyy - cxy * cxy;
            if det <= 1e-12 || !det.is_finite() {
                return None;
            }
            let opacity = splat.opacity[i];
            let reach = (2. * (255. * opacity).ln()).min(11.);
            let mid = 0.5 * (cxx + cyy);
            let radius = (reach * (mid + (mid * mid - det).max(0.1).sqrt()))
                .sqrt()
                .ceil();
            if x + radius < 0. || x - radius > w as f32 || y + radius < 0. || y - radius > h as f32
            {
                return None;
            }
            let colour = splat.colour(
                i,
                normalized(match view.projection {
                    Projection::Perspective { .. } => offset,
                    Projection::Orthographic { .. } => rot[2],
                }),
            );
            Some(Projected {
                x,
                y,
                a: cyy / det,
                b: -cxy / det,
                c: cxx / det,
                reach,
                radius,
                depth: t[2],
                opacity,
                colour,
            })
        })
        .collect();
    projected.par_sort_unstable_by(|a, b| a.depth.total_cmp(&b.depth));

    // Which gaussians reach each band of rows, nearest first.
    let bands = h.div_ceil(BAND);
    let span = |g: &Projected| {
        let first = ((g.y - g.radius).floor().max(0.) as usize) / BAND;
        let last = (((g.y + g.radius).ceil().max(0.) as usize) / BAND).min(bands - 1);
        (first, last)
    };
    let mut starts = vec![0usize; bands + 1];
    for g in &projected {
        let (first, last) = span(g);
        for band in first..=last {
            starts[band + 1] += 1;
        }
    }
    for band in 0..bands {
        starts[band + 1] += starts[band];
    }
    let mut items = vec![0u32; starts[bands]];
    let mut fill = starts.clone();
    for (index, g) in projected.iter().enumerate() {
        let (first, last) = span(g);
        for band in first..=last {
            items[fill[band]] = index as u32;
            fill[band] += 1;
        }
    }

    let mut colour = vec![[0f32; 3]; w * h];
    let mut depth = vec![0f32; w * h];
    let mut through = vec![1f32; w * h];
    colour
        .par_chunks_mut(w * BAND)
        .zip(depth.par_chunks_mut(w * BAND))
        .zip(through.par_chunks_mut(w * BAND))
        .enumerate()
        .for_each(|(band, ((colour, depth), through))| {
            let top = band * BAND;
            let rows = through.len() / w;
            let mut open = through.len();
            for &index in &items[starts[band]..starts[band + 1]] {
                if open == 0 {
                    break;
                }
                let g = &projected[index as usize];
                let first = ((g.y - g.radius).floor().max(top as f32) as usize).max(top);
                let last = ((g.y + g.radius).ceil().max(0.) as usize).min(top + rows - 1);
                for y in first..=last {
                    let dy = y as f32 + 0.5 - g.y;
                    // Where this row crosses the ellipse the gaussian's reach draws.
                    let bdy = g.b * dy;
                    let inside = bdy * bdy - g.a * (g.c * dy * dy - g.reach);
                    if inside < 0. {
                        continue;
                    }
                    let half = inside.sqrt() / g.a;
                    let mid = g.x - bdy / g.a;
                    let x0 = (mid - half - 0.5).ceil().max(0.) as usize;
                    let x1 = ((mid + half - 0.5).floor()).min(w as f32 - 1.);
                    if x1 < 0. {
                        continue;
                    }
                    let row = (y - top) * w;
                    for x in x0..=x1 as usize {
                        let i = row + x;
                        let t = through[i];
                        if t < COVERED {
                            continue;
                        }
                        let dx = x as f32 + 0.5 - g.x;
                        let alpha = (g.opacity
                            * (-0.5 * (g.a * dx * dx + g.c * dy * dy) - g.b * dx * dy).exp())
                        .min(0.99);
                        if alpha < 1. / 255. {
                            continue;
                        }
                        let weight = alpha * t;
                        let pixel = &mut colour[i];
                        pixel[0] += weight * g.colour[0];
                        pixel[1] += weight * g.colour[1];
                        pixel[2] += weight * g.colour[2];
                        let left = t * (1. - alpha);
                        if t > 0.5 && left <= 0.5 {
                            depth[i] = g.depth;
                        }
                        through[i] = left;
                        if left < COVERED {
                            open -= 1;
                        }
                    }
                }
            }
        });
    Raster {
        width: w,
        height: h,
        colour,
        depth,
        through,
    }
}

/// What lies beyond the scan: what a baked camera sees where the splat has nothing.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Surroundings {
    /// A plain sky, paler toward the horizon. Anything past `SKY_METRES` counts as sky too.
    #[default]
    Outdoors,
    /// Darkness: there is no sky to draw in a room.
    Indoors,
}

impl Surroundings {
    /// What shows behind the splat along `direction` (unit, splat world).
    pub fn background(self, direction: V3) -> V3 {
        match self {
            Surroundings::Indoors => [0.05, 0.05, 0.06],
            Surroundings::Outdoors => {
                const HORIZON: V3 = [0.80, 0.82, 0.84];
                const ZENITH: V3 = [0.50, 0.58, 0.70];
                let up = direction[2].clamp(0., 1.).sqrt();
                [0, 1, 2].map(|c| HORIZON[c] + up * (ZENITH[c] - HORIZON[c]))
            }
        }
    }

    /// The gaussians a camera with these surroundings and this clean-up leaves out: what a bake
    /// drops, and so what a preview of it should.
    pub fn filter(self, cleanup: Cleanup) -> Filter {
        Filter {
            near: NEAR_METRES,
            far: if self == Surroundings::Outdoors {
                SKY_METRES
            } else {
                f32::INFINITY
            },
            largest: cleanup.largest(),
            ceiling: f32::INFINITY,
        }
    }
}

/// How hard a bake removes floaters: gaussians larger than `largest()` metres go.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Cleanup {
    #[default]
    Off,
    Light,
    Strong,
}

impl Cleanup {
    pub fn largest(self) -> f32 {
        match self {
            Cleanup::Off => f32::INFINITY,
            Cleanup::Light => 0.25,
            Cleanup::Strong => 0.08,
        }
    }
}

/// Outdoors, surfaces further than this are sky: a phone scan holds nothing real that far out,
/// only the shell some apps wrap the scan in.
pub const SKY_METRES: f32 = 100.;
/// Gaussians centred this close to a camera are left out of its picture.
pub const NEAR_METRES: f32 = 0.3;

/// One camera to bake from a splat.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize)]
pub struct Bake {
    /// Shown as the scene's name.
    pub name: String,
    /// Where the camera's optical centre is, in the splat's world.
    pub position: V3,
    /// Which way the camera's home view faces: degrees right of the splat's +Y.
    pub yaw: f32,
    /// The side of each cube face in pixels: 2048 suits most scans.
    pub face_size: usize,
    #[serde(default)]
    pub surroundings: Surroundings,
    #[serde(default)]
    pub cleanup: Cleanup,
}

/// The six faces a bundle has, in the scene's own frame (home looks along +Y, Z is up).
const FACES: [(&str, V3, V3); 6] = [
    ("px", [1., 0., 0.], [0., 0., 1.]),
    ("nx", [-1., 0., 0.], [0., 0., 1.]),
    ("py", [0., 1., 0.], [0., 0., 1.]),
    ("ny", [0., -1., 0.], [0., 0., 1.]),
    ("pz", [0., 0., 1.], [0., 1., 0.]),
    ("nz", [0., 0., -1.], [0., 1., 0.]),
];

/// Bakes a scene bundle into `folder` (created if need be): six faces of colour, depth and
/// object IDs (all unlabelled) and a `scene.json`. `progress` hears how many faces are done.
pub fn bake(splat: &Splat, settings: &Bake, folder: &Path, progress: impl Fn(usize)) -> Result<()> {
    let size = settings.face_size;
    ensure!(
        (2..=16384).contains(&size),
        "A face must be 2 to 16384 pixels a side"
    );
    ensure!(
        settings.position.iter().all(|v| v.is_finite()) && settings.yaw.is_finite(),
        "The camera position isn't finite"
    );
    std::fs::create_dir_all(folder)
        .with_context(|| format!("Couldn't create {}", folder.display()))?;
    let filter = settings.surroundings.filter(settings.cleanup);
    // The scene's frame is the splat's, turned so home (+Y) faces `yaw`.
    let (sin, cos) = settings.yaw.to_radians().sin_cos();
    let to_splat = |v: V3| [v[0] * cos + v[1] * sin, -v[0] * sin + v[1] * cos, v[2]];
    let sky_depth = if settings.surroundings == Surroundings::Outdoors {
        SKY_METRES
    } else {
        f32::INFINITY
    };
    for (done, (name, forward, up)) in FACES.iter().enumerate() {
        let focal = size as f32 / 2.;
        let view = View::facing(
            settings.position,
            to_splat(*forward),
            to_splat(*up),
            size,
            size,
            Projection::Perspective {
                fx: focal,
                fy: focal,
            },
        );
        let raster = render(splat, &view, &filter);
        let rgba = raster.rgba(|x, y| settings.surroundings.background(view.ray(x, y)));
        let rgb: Vec<u8> = rgba
            .as_chunks::<4>()
            .0
            .iter()
            .flat_map(|p| [p[0], p[1], p[2]])
            .collect();
        image::RgbImage::from_raw(size as u32, size as u32, rgb)
            .context("face size")?
            .save(folder.join(format!("{name}.png")))
            .with_context(|| format!("Couldn't write {name}.png"))?;
        // No surface, or one too far to be real: sky, which the scene format writes as infinity.
        let depth: Vec<f32> = raster
            .depth
            .iter()
            .map(|d| {
                if *d > 0. && *d <= sky_depth {
                    *d
                } else {
                    f32::INFINITY
                }
            })
            .collect();
        write_exr(&folder.join(format!("{name}_depth.exr")), size, |i| {
            depth[i]
        })?;
        write_exr(&folder.join(format!("{name}_ids.exr")), size, |_| 0.)?;
        progress(done + 1);
    }
    let manifest = serde_json::json!({
        "version": 2,
        "name": settings.name,
        "depth_convention": "cube_face_axial_metres",
        "camera_origin": [0, 0, 2.5],
        "vehicle_enabled": false,
        "faces": FACES.iter().map(|(name, forward, up)| serde_json::json!({"name": name, "forward": forward, "up": up})).collect::<Vec<_>>(),
        "layers": [],
        "splat_bake": settings,
    });
    std::fs::write(
        folder.join("scene.json"),
        serde_json::to_string_pretty(&manifest)?,
    )
    .context("Couldn't write scene.json")?;
    Ok(())
}

/// A square float EXR with `value` in its red, green and blue channels, ZIP-compressed: the
/// form the scene loader reads depth and IDs from.
fn write_exr(path: &Path, size: usize, value: impl Fn(usize) -> f32 + Sync) -> Result<()> {
    use exr::prelude::*;
    let channels = SpecificChannels::rgb(|Vec2(x, y)| {
        let v = value(y * size + x);
        (v, v, v)
    });
    let layer = Layer::new(
        (size, size),
        LayerAttributes::default(),
        Encoding::SMALL_LOSSLESS,
        channels,
    );
    Image::from_layer(layer)
        .write()
        .to_file(path)
        .with_context(|| format!("Couldn't write {}", path.display()))
}
