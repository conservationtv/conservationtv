//! The moving camera's frame on the GPU, through wgpu: Vulkan on Linux (a Raspberry Pi 5's V3D
//! included), Metal on macOS, DX12 or Vulkan on Windows, whichever the machine has. It draws
//! fullscreen fragment passes into render targets. Performance leaves animation and settled
//! refinement on the CPU. Enhanced modes upload only the changed clip frames.
//! Without a usable GPU, or if it fails, the CPU renders everything as before.
use super::{DepthOfField, Frame, Scene, original_tiers, smooth_tiers};
use crate::Quality;
use crate::camera::Camera;
use anyhow::{Context, Result, bail, ensure};
use rayon::prelude::*;
use std::sync::{Mutex, OnceLock, mpsc};

/// Which renderer draws a moving camera's frames.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Renderer {
    /// The GPU when the machine has one wgpu can use and it's faster, else the CPU.
    #[default]
    Auto,
    /// The CPU alone, on the render threads.
    Cpu,
    /// The GPU, failing to start without one.
    Gpu,
}
impl std::str::FromStr for Renderer {
    type Err = String;
    fn from_str(s: &str) -> Result<Self, String> {
        match s {
            "auto" => Ok(Self::Auto),
            "cpu" => Ok(Self::Cpu),
            "gpu" => Ok(Self::Gpu),
            _ => Err("expected auto, cpu or gpu".into()),
        }
    }
}

/// Foreground layers (16) and the vehicle.
const SLOTS: usize = 17;
const CUTS: usize = 96;
const NONE: u32 = u32::MAX;
const RGBA16F: wgpu::TextureFormat = wgpu::TextureFormat::Rgba16Float;
const RG32F: wgpu::TextureFormat = wgpu::TextureFormat::Rg32Float;
const R32F: wgpu::TextureFormat = wgpu::TextureFormat::R32Float;
const RGBA8: wgpu::TextureFormat = wgpu::TextureFormat::Rgba8Unorm;

pub(super) fn supports_detail() -> bool {
    device().is_ok_and(|dev| dev.limits.max_texture_dimension_2d >= 4096)
}

/// The process's one GPU device, shared by every scene (the app hosts many cameras).
struct Device {
    device: wgpu::Device,
    queue: wgpu::Queue,
    limits: wgpu::Limits,
    name: String,
}

fn device() -> Result<&'static Device, String> {
    static DEVICE: OnceLock<Result<Device, String>> = OnceLock::new();
    DEVICE
        .get_or_init(|| open().map_err(|e| format!("{e:#}")))
        .as_ref()
        .map_err(Clone::clone)
}

fn open() -> Result<Device> {
    let backends = if std::env::var_os("WGPU_BACKEND").is_none() {
        // The platform's own API (Vulkan, Metal, DX12), not GL.
        wgpu::Backends::PRIMARY
    } else {
        wgpu::Backends::from_env().unwrap_or(wgpu::Backends::PRIMARY)
    };
    let mut desc = wgpu::InstanceDescriptor::new_without_display_handle_from_env();
    desc.backends = backends;
    let instance = wgpu::Instance::new(desc);
    let adapters = pollster::block_on(instance.enumerate_adapters(backends));
    // A software rasteriser (llvmpipe, WARP) would only race the CPU renderer for the same cores.
    let rank = |t: wgpu::DeviceType| match t {
        wgpu::DeviceType::DiscreteGpu => 0,
        wgpu::DeviceType::IntegratedGpu => 1,
        wgpu::DeviceType::VirtualGpu | wgpu::DeviceType::Other => 2,
        wgpu::DeviceType::Cpu => 3,
    };
    let mut usable: Vec<_> = adapters
        .into_iter()
        .filter(|a| {
            let limits = a.limits();
            a.get_info().device_type != wgpu::DeviceType::Cpu
                && limits.max_sampled_textures_per_shader_stage >= 12
                && limits.max_bindings_per_bind_group >= 23
                && limits.max_color_attachments >= 2
                && limits.max_color_attachment_bytes_per_sample >= 16
                && limits.max_storage_buffers_per_shader_stage >= 1
                && limits.max_texture_array_layers >= SLOTS as u32
        })
        .collect();
    usable.sort_by_key(|a| rank(a.get_info().device_type));
    let adapter = usable.into_iter().next().context("No usable GPU")?;
    let info = adapter.get_info();
    let limits = adapter.limits();
    let (device, queue) = pollster::block_on(adapter.request_device(&wgpu::DeviceDescriptor {
        label: Some("axis-simulator"),
        required_features: wgpu::Features::empty(),
        required_limits: limits.clone(),
        ..Default::default()
    }))
    .context("Open the GPU")?;
    // Errors are taken from error scopes where they matter; anything else is logged, not a panic
    // in the renderer.
    device.on_uncaptured_error(std::sync::Arc::new(|e: wgpu::Error| eprintln!("GPU: {e}")));
    Ok(Device {
        device,
        queue,
        limits,
        name: format!("{} ({:?})", info.name, info.backend),
    })
}

/// The passes, in order; each has its own pipeline and bind group.
#[derive(Clone, Copy)]
enum Pass {
    Project,
    Layer,
    Blur,
    LayerBlur,
    Compose,
    ComposePlain,
}
const PASSES: [Pass; 6] = [
    Pass::Project,
    Pass::Layer,
    Pass::Blur,
    Pass::LayerBlur,
    Pass::Compose,
    Pass::ComposePlain,
];
impl Pass {
    fn entry(self) -> &'static str {
        match self {
            Self::Project => "project",
            Self::Layer => "layer",
            Self::Blur => "blur",
            Self::LayerBlur => "layer_blur",
            Self::Compose => "compose",
            Self::ComposePlain => "compose_plain",
        }
    }
    /// What it reads: `gpu.wgsl`'s binding numbers.
    fn bindings(self) -> &'static [u32] {
        match self {
            Self::Project => &[0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14],
            Self::Layer => &[0, 1, 15, 16],
            Self::Blur => &[0, 1, 17],
            Self::LayerBlur => &[0, 1, 19, 20],
            Self::Compose => &[0, 1, 16, 17, 18, 19, 20, 21, 22],
            Self::ComposePlain => &[0, 1, 17, 18],
        }
    }
    /// What it writes.
    fn targets(self) -> &'static [wgpu::TextureFormat] {
        match self {
            Self::Project => &[RGBA16F, RG32F],
            Self::Layer => &[RGBA16F, R32F],
            Self::Blur | Self::LayerBlur => &[RGBA16F],
            Self::Compose => &[RGBA8, RG32F],
            Self::ComposePlain => &[RGBA8],
        }
    }
}

fn layout_entry(binding: u32) -> wgpu::BindGroupLayoutEntry {
    let texture = |filterable, view_dimension| wgpu::BindingType::Texture {
        sample_type: wgpu::TextureSampleType::Float { filterable },
        view_dimension,
        multisampled: false,
    };
    let ty = match binding {
        0 | 1 | 22 => wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Uniform,
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        2..=7 => texture(true, wgpu::TextureViewDimension::D2),
        8 => wgpu::BindingType::Sampler(wgpu::SamplerBindingType::Filtering),
        15 => wgpu::BindingType::Buffer {
            ty: wgpu::BufferBindingType::Storage { read_only: true },
            has_dynamic_offset: false,
            min_binding_size: None,
        },
        19..=21 => texture(false, wgpu::TextureViewDimension::D2Array),
        _ => texture(false, wgpu::TextureViewDimension::D2),
    };
    wgpu::BindGroupLayoutEntry {
        binding,
        visibility: wgpu::ShaderStages::FRAGMENT,
        ty,
        count: None,
    }
}

fn bytes(words: impl IntoIterator<Item = [u8; 4]>) -> Vec<u8> {
    words.into_iter().flatten().collect()
}

/// Rows of a texture copied to a buffer are padded to 256 bytes.
fn padded_row(bytes: u32) -> u32 {
    bytes.div_ceil(wgpu::COPY_BYTES_PER_ROW_ALIGNMENT) * wgpu::COPY_BYTES_PER_ROW_ALIGNMENT
}

/// A scene's textures and pipelines on the GPU, and the targets for the size last drawn.
pub(super) struct GpuScene {
    dev: &'static Device,
    faces: Vec<wgpu::TextureView>,
    data: Vec<wgpu::TextureView>,
    sampler: wgpu::Sampler,
    texels: wgpu::Buffer,
    scene: wgpu::Buffer,
    layouts: Vec<wgpu::BindGroupLayout>,
    pipelines: Vec<wgpu::RenderPipeline>,
    slots: u32,
    vehicle_slot: u32,
    /// Index in the static or decoded animation layers (none for the vehicle).
    slot_layers: Vec<Option<usize>>,
    // Dynamic slots use the same projection, scissor, defocus and composition passes.
    animated: bool,
    cut_offset: u64,
    sized: Mutex<Option<Sized>>,
}

/// What a call to `GpuScene::render` gives back.
pub(super) enum Rendered {
    /// A frame, and whether it's of the view asked for (else of the view asked for before it).
    Frame(Frame, bool),
    /// The view's frame is on its way and no earlier one was: use the last frame there was.
    Submitted,
}

/// A frame submitted to the GPU: the parameters it was drawn with, its readback buffer, its
/// submission and the signal that buffer is mapped.
struct Pending {
    params: Vec<u8>,
    slot: usize,
    index: wgpu::SubmissionIndex,
    mapped: mpsc::Receiver<Result<(), wgpu::BufferAsyncError>>,
}

/// Render targets and bind groups for one render size.
struct Sized {
    key: (usize, usize, bool, usize),
    params: wgpu::Buffer,
    reach: wgpu::Buffer,
    /// Project's two targets, the background blur, compose's picture and depth/IDs.
    bg: wgpu::TextureView,
    dz: wgpu::TextureView,
    dz_texture: wgpu::Texture,
    bg_blur: wgpu::TextureView,
    picture: wgpu::Texture,
    out_dz: wgpu::Texture,
    /// Per layer slot, the layer and layer-blur targets.
    lcol: Vec<wgpu::TextureView>,
    lz: Vec<wgpu::TextureView>,
    lblur: Vec<wgpu::TextureView>,
    groups: Vec<wgpu::BindGroup>,
    /// Two readback buffers, so the GPU draws one frame while the CPU reads the last.
    staging: [wgpu::Buffer; 2],
    /// The frame drawing or drawn but not yet read, and the readback buffer the next one takes.
    pending: Option<Pending>,
    // Reuse decoded cutouts when the lens moves faster than the source animation.
    animation_frames: Vec<usize>,
    animation_layers: Vec<super::Layer>,
    next: usize,
    /// Padded bytes per row of the picture and of the depth/IDs in `staging`, and where the
    /// depth/IDs start.
    rows: (u32, u32),
    dz_at: u64,
    padded: (u32, u32),
    grid: (u32, u32),
    /// Whether this size has drawn a frame yet (its first is checked for errors).
    used: bool,
}

impl GpuScene {
    /// The scene's faces, layers and pipelines on the GPU, or why it can't be drawn there.
    pub(super) fn new(scene: &Scene) -> Result<Self> {
        let dev = device().map_err(|e| anyhow::anyhow!(e))?;
        let n = scene
            .faces
            .iter()
            .map(|f| f.color.width())
            .max()
            .unwrap_or(0);
        ensure!(
            n <= dev.limits.max_texture_dimension_2d,
            "Cube faces of {n} pixels are larger than the GPU's textures"
        );
        let validation = dev.device.push_error_scope(wgpu::ErrorFilter::Validation);
        let memory = dev.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
        let made = Self::build(scene, dev);
        let oom = pollster::block_on(memory.pop());
        let invalid = pollster::block_on(validation.pop());
        if let Some(e) = oom.or(invalid) {
            bail!("Prepare the scene on the GPU: {e}");
        }
        made
    }

    fn build(scene: &Scene, dev: &'static Device) -> Result<Self> {
        let (device, queue) = (&dev.device, &dev.queue);
        let texture = |label: &str, n: u32, levels: u32, format| {
            device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width: n,
                    height: n,
                    depth_or_array_layers: 1,
                },
                mip_level_count: levels,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::TEXTURE_BINDING | wgpu::TextureUsages::COPY_DST,
                view_formats: &[],
            })
        };
        let write = |texture: &wgpu::Texture, level: u32, size: u32, texel: u32, data: &[u8]| {
            queue.write_texture(
                wgpu::TexelCopyTextureInfo {
                    texture,
                    mip_level: level,
                    origin: wgpu::Origin3d::ZERO,
                    aspect: wgpu::TextureAspect::All,
                },
                data,
                wgpu::TexelCopyBufferLayout {
                    offset: 0,
                    bytes_per_row: Some(texel * size),
                    rows_per_image: Some(size),
                },
                wgpu::Extent3d {
                    width: size,
                    height: size,
                    depth_or_array_layers: 1,
                },
            );
        };
        // Each face is its own texture: a scene may give the face it looks at most more pixels.
        // The mips are the CPU renderer's own (box-filtered in linear light); sampling an sRGB
        // texture filters in linear light, as the CPU does. Depth and IDs share a second texture.
        let mut uniform = Vec::new();
        for f in &scene.faces {
            for v in [f.f, f.u, f.r] {
                uniform.extend(bytes([v[0], v[1], v[2], 0f32].map(f32::to_le_bytes)));
            }
        }
        let (mut faces, mut data) = (Vec::new(), Vec::new());
        for face in &scene.faces {
            let n = face.color.width();
            let levels = 1 + face.mips.len() as u32;
            let color = texture(&face.name, n, levels, wgpu::TextureFormat::Rgba8UnormSrgb);
            for level in 0..levels {
                let image = if level == 0 {
                    &face.color
                } else {
                    &face.mips[level as usize - 1]
                };
                let rgba: Vec<u8> = image
                    .pixels()
                    .flat_map(|p| [p[0], p[1], p[2], 255])
                    .collect();
                write(&color, level, image.width(), 4, &rgba);
            }
            faces.push(color.create_view(&Default::default()));
            let depth_ids = texture("depth and ids", n, 1, RG32F);
            let texels: Vec<u8> = face
                .depth
                .iter()
                .zip(&face.ids)
                .flat_map(|(z, &id)| [z.to_le_bytes(), f32::from(id).to_le_bytes()])
                .flatten()
                .collect();
            write(&depth_ids, 0, n, 8, &texels);
            data.push(depth_ids.create_view(&Default::default()));
            uniform.extend(bytes(
                [n, 0, 0, ((levels - 1) as f32).to_bits()].map(u32::to_le_bytes),
            ));
        }
        let taps: Vec<[f32; 2]> = original_tiers()
            .iter()
            .chain(smooth_tiers())
            .flat_map(|(_, taps)| taps.iter().copied())
            .collect();
        ensure!(
            taps.len() == 308,
            "The fast blur's discs changed; update gpu.wgsl"
        );
        for [x, y] in taps {
            uniform.extend(bytes([x, y, 0., 0.].map(f32::to_le_bytes)));
        }
        // Layer slots back to front, as `render_base` sorts them: the foreground layers, then the
        // vehicle at 14 m.
        let mut slots: Vec<(f32, u16, Option<usize>)> = scene
            .layers
            .iter()
            .enumerate()
            .map(|(i, l)| (l.plane_y, l.id, Some(i)))
            .collect();
        let animated = scene.quality != Quality::Performance && !scene.animations.is_empty();
        if animated {
            slots.extend(
                scene
                    .animations
                    .iter()
                    .enumerate()
                    .map(|(i, a)| (a.plane_y, a.id, Some(i))),
            );
        }
        if scene.vehicle_enabled {
            slots.push((14., 100, None));
        }
        slots.sort_by(|a, b| b.0.total_cmp(&a.0));
        ensure!(slots.len() <= SLOTS, "Too many layers for the GPU renderer");
        let mut cut_of = [-1i32; SLOTS * 8];
        let mut cuts: Vec<[u32; 8]> = Vec::new();
        let mut texels: Vec<u8> = Vec::new();
        if animated {
            let capacity = scene.animations.iter().map(|a| a.max_pixels).sum::<usize>() * 8;
            ensure!(
                capacity as u64 <= dev.limits.max_storage_buffer_binding_size,
                "Animation exceeds GPU buffer limit"
            );
            texels.resize(capacity, 0);
        }
        let fixed_slots = if animated { &[][..] } else { slots.as_slice() };
        for (s, &(_, _, layer)) in fixed_slots.iter().enumerate() {
            let Some(layer) = layer else { continue };
            for cut in &scene.layers[layer].faces {
                // The CPU takes a layer's first cut on a face.
                if cut_of[s * 8 + cut.face] >= 0 {
                    continue;
                }
                ensure!(
                    cuts.len() < CUTS,
                    "Too many layer cutouts for the GPU renderer"
                );
                cut_of[s * 8 + cut.face] = cuts.len() as i32;
                let [x, y, w, h] = cut.crop.map(|v| v as u32);
                cuts.push([x, y, w, h, (texels.len() / 8) as u32, cut.size as u32, 0, 0]);
                for (px, z) in cut.rgba.as_chunks::<4>().0.iter().zip(&cut.depth) {
                    texels.extend_from_slice(px);
                    texels.extend_from_slice(&z.to_le_bytes());
                }
            }
        }
        if texels.is_empty() {
            texels.resize(8, 0);
        }
        ensure!(
            texels.len() as u64 <= dev.limits.max_storage_buffer_binding_size,
            "Layer cutouts too large for the GPU"
        );
        for s in 0..SLOTS {
            let (plane_y, id) = slots.get(s).map_or((0., 0), |s| (s.0, s.1));
            uniform.extend(bytes(
                [plane_y, f32::from(id), if animated { 1. } else { 0. }, 0.].map(f32::to_le_bytes),
            ));
        }
        let cut_offset = uniform.len() as u64;
        uniform.extend(bytes(cut_of.map(i32::to_le_bytes)));
        for c in (0..CUTS).map(|i| cuts.get(i).copied().unwrap_or_default()) {
            uniform.extend(bytes(c.map(u32::to_le_bytes)));
        }
        let buffer = |label, data: &[u8], usage| {
            let buffer = device.create_buffer(&wgpu::BufferDescriptor {
                label: Some(label),
                size: data.len() as u64,
                usage,
                mapped_at_creation: true,
            });
            buffer
                .slice(..)
                .get_mapped_range_mut()
                .expect("a buffer mapped at creation")
                .copy_from_slice(data);
            buffer.unmap();
            buffer
        };
        let scene_buffer = buffer(
            "scene",
            &uniform,
            wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
        );
        let texel_buffer = buffer(
            "texels",
            &texels,
            wgpu::BufferUsages::STORAGE | wgpu::BufferUsages::COPY_DST,
        );
        // Specialise away the extra gathers and supersampling on low-power devices.
        let enhanced = if scene.quality == Quality::Performance {
            0.
        } else {
            1.
        };
        let shader = device.create_shader_module(wgpu::ShaderModuleDescriptor {
            label: Some("render"),
            source: wgpu::ShaderSource::Wgsl(include_str!("gpu.wgsl").into()),
        });
        let (mut layouts, mut pipelines) = (Vec::new(), Vec::new());
        for pass in PASSES {
            let layout = device.create_bind_group_layout(&wgpu::BindGroupLayoutDescriptor {
                label: Some(pass.entry()),
                entries: &pass
                    .bindings()
                    .iter()
                    .map(|&b| layout_entry(b))
                    .collect::<Vec<_>>(),
            });
            let pipeline_layout = device.create_pipeline_layout(&wgpu::PipelineLayoutDescriptor {
                label: Some(pass.entry()),
                bind_group_layouts: &[Some(&layout)],
                immediate_size: 0,
            });
            let targets: Vec<_> = pass
                .targets()
                .iter()
                .map(|&format| {
                    Some(wgpu::ColorTargetState {
                        format,
                        blend: None,
                        write_mask: wgpu::ColorWrites::ALL,
                    })
                })
                .collect();
            pipelines.push(
                device.create_render_pipeline(&wgpu::RenderPipelineDescriptor {
                    label: Some(pass.entry()),
                    layout: Some(&pipeline_layout),
                    vertex: wgpu::VertexState {
                        module: &shader,
                        entry_point: Some("vs"),
                        compilation_options: Default::default(),
                        buffers: &[],
                    },
                    primitive: Default::default(),
                    depth_stencil: None,
                    multisample: Default::default(),
                    fragment: Some(wgpu::FragmentState {
                        module: &shader,
                        entry_point: Some(pass.entry()),
                        compilation_options: wgpu::PipelineCompilationOptions {
                            constants: &[("enhanced", enhanced)],
                            ..Default::default()
                        },
                        targets: &targets,
                    }),
                    multiview_mask: None,
                    cache: None,
                }),
            );
            layouts.push(layout);
        }
        let sampler = device.create_sampler(&wgpu::SamplerDescriptor {
            label: Some("faces"),
            address_mode_u: wgpu::AddressMode::ClampToEdge,
            address_mode_v: wgpu::AddressMode::ClampToEdge,
            mag_filter: wgpu::FilterMode::Linear,
            min_filter: wgpu::FilterMode::Linear,
            mipmap_filter: wgpu::MipmapFilterMode::Linear,
            ..Default::default()
        });
        Ok(Self {
            dev,
            faces,
            data,
            sampler,
            texels: texel_buffer,
            scene: scene_buffer,
            layouts,
            pipelines,
            animated,
            cut_offset,
            slots: slots.len() as u32,
            vehicle_slot: slots
                .iter()
                .position(|s| s.2.is_none())
                .map_or(NONE, |i| i as u32),
            slot_layers: slots.iter().map(|s| s.2).collect(),
            sized: Mutex::new(None),
        })
    }

    fn upload(&self, layers: &[super::Layer]) -> Result<()> {
        let mut lookup = [-1i32; SLOTS * 8];
        let mut cuts = Vec::new();
        let mut data = Vec::new();
        for (slot, index) in self.slot_layers.iter().enumerate() {
            let Some(index) = index else { continue };
            for cut in &layers[*index].faces {
                ensure!(cuts.len() < CUTS, "Too many animated cutouts");
                let key = slot * 8 + cut.face;
                if lookup[key] >= 0 {
                    continue;
                }
                lookup[key] = cuts.len() as i32;
                let [x, y, w, h] = cut.crop.map(|v| v as u32);
                cuts.push([x, y, w, h, (data.len() / 8) as u32, cut.size as u32, 0, 0]);
                data.reserve(cut.depth.len() * 8);
                for (px, z) in cut.rgba.as_chunks::<4>().0.iter().zip(&cut.depth) {
                    data.extend_from_slice(px);
                    data.extend_from_slice(&z.to_le_bytes());
                }
            }
        }
        let mut table = bytes(lookup.map(i32::to_le_bytes));
        for cut in cuts {
            table.extend(bytes(cut.map(u32::to_le_bytes)));
        }
        self.dev
            .queue
            .write_buffer(&self.scene, self.cut_offset, &table);
        if !data.is_empty() {
            self.dev.queue.write_buffer(&self.texels, 0, &data);
        }
        Ok(())
    }

    /// The GPU's name and API, for logs and stats.
    pub(super) fn name(&self) -> &str {
        &self.dev.name
    }

    fn sized(&self, w: usize, h: usize, focus: bool, pad: usize, step: usize) -> Sized {
        let device = &self.dev.device;
        let (sw, sh) = ((w + 2 * pad) as u32, (h + 2 * pad) as u32);
        let (cw, ch) = (sw.div_ceil(step as u32), sh.div_ceil(step as u32));
        let (w, h) = (w as u32, h as u32);
        let target = |label, width: u32, height: u32, layers: u32, format, extra| {
            device.create_texture(&wgpu::TextureDescriptor {
                label: Some(label),
                size: wgpu::Extent3d {
                    width,
                    height,
                    depth_or_array_layers: layers,
                },
                mip_level_count: 1,
                sample_count: 1,
                dimension: wgpu::TextureDimension::D2,
                format,
                usage: wgpu::TextureUsages::RENDER_ATTACHMENT
                    | wgpu::TextureUsages::TEXTURE_BINDING
                    | extra,
                view_formats: &[],
            })
        };
        let none = wgpu::TextureUsages::empty();
        let copy = wgpu::TextureUsages::COPY_SRC;
        let view = |t: &wgpu::Texture| t.create_view(&Default::default());
        let layers = self.slots.max(1);
        // A layer array is drawn one slot at a time and read whole.
        let slices = |t: &wgpu::Texture| -> Vec<wgpu::TextureView> {
            (0..layers)
                .map(|s| {
                    t.create_view(&wgpu::TextureViewDescriptor {
                        dimension: Some(wgpu::TextureViewDimension::D2),
                        base_array_layer: s,
                        array_layer_count: Some(1),
                        ..Default::default()
                    })
                })
                .collect()
        };
        let array = |t: &wgpu::Texture| {
            t.create_view(&wgpu::TextureViewDescriptor {
                dimension: Some(wgpu::TextureViewDimension::D2Array),
                ..Default::default()
            })
        };
        let bg = target("bg", sw, sh, 1, RGBA16F, none);
        // Without layers, depth and IDs are copied out of project's own target.
        let dz = target("dz", sw, sh, 1, RG32F, copy);
        let bg_blur = target("blur", cw, ch, 1, RGBA16F, none);
        let lcol = target("layer colour", sw, sh, layers, RGBA16F, none);
        let lz = target("layer depth", sw, sh, layers, R32F, none);
        let lblur = target("layer blur", cw, ch, layers, RGBA16F, none);
        let picture = target("picture", w, h, 1, RGBA8, copy);
        let out_dz = target("depth and ids", w, h, 1, RG32F, copy);
        let params = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("params"),
            size: 128,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let reach = device.create_buffer(&wgpu::BufferDescriptor {
            label: Some("reach"),
            size: SLOTS as u64 * 16,
            usage: wgpu::BufferUsages::UNIFORM | wgpu::BufferUsages::COPY_DST,
            mapped_at_creation: false,
        });
        let (bg_view, dz_view, blur_view) = (view(&bg), view(&dz), view(&bg_blur));
        let (lcol_all, lz_all, lblur_all) = (array(&lcol), array(&lz), array(&lblur));
        let resource = |binding: u32| -> wgpu::BindingResource<'_> {
            use wgpu::BindingResource::TextureView as T;
            match binding {
                0 => params.as_entire_binding(),
                1 => self.scene.as_entire_binding(),
                22 => reach.as_entire_binding(),
                2..=7 => T(&self.faces[binding as usize - 2]),
                8 => wgpu::BindingResource::Sampler(&self.sampler),
                9..=14 => T(&self.data[binding as usize - 9]),
                15 => self.texels.as_entire_binding(),
                16 => T(&dz_view),
                17 => T(&bg_view),
                18 => T(&blur_view),
                19 => T(&lcol_all),
                20 => T(&lz_all),
                _ => T(&lblur_all),
            }
        };
        let groups = PASSES
            .iter()
            .zip(&self.layouts)
            .map(|(pass, layout)| {
                device.create_bind_group(&wgpu::BindGroupDescriptor {
                    label: Some(pass.entry()),
                    layout,
                    entries: &pass
                        .bindings()
                        .iter()
                        .map(|&b| wgpu::BindGroupEntry {
                            binding: b,
                            resource: resource(b),
                        })
                        .collect::<Vec<_>>(),
                })
            })
            .collect();
        let rows = (padded_row(w * 4), padded_row(w * 8));
        let dz_at = rows.0 as u64 * h as u64;
        let staging = std::array::from_fn(|_| {
            device.create_buffer(&wgpu::BufferDescriptor {
                label: Some("readback"),
                size: dz_at + rows.1 as u64 * h as u64,
                usage: wgpu::BufferUsages::MAP_READ | wgpu::BufferUsages::COPY_DST,
                mapped_at_creation: false,
            })
        });
        Sized {
            key: (w as usize, h as usize, focus, step),
            params,
            reach,
            lcol: slices(&lcol),
            lz: slices(&lz),
            lblur: slices(&lblur),
            bg: bg_view,
            dz: dz_view,
            dz_texture: dz,
            bg_blur: blur_view,
            picture,
            out_dz,
            groups,
            staging,
            pending: None,
            animation_frames: Vec::new(),
            animation_layers: Vec::new(),
            next: 0,
            rows,
            dz_at,
            padded: (sw, sh),
            grid: (cw, ch),
            used: false,
        }
    }

    /// A moving camera's frame (the fast blur), as `render_base` would draw it; `coarse` evaluates
    /// the blur on a quarter-spaced grid at 640 wide or more, as the CPU does while moving.
    ///
    /// Frames are pipelined: this submits `cam`'s frame and returns the one submitted before it, so
    /// the GPU draws one frame while the CPU reads back and sends the last. A call for the view
    /// already submitted returns that frame itself.
    #[allow(clippy::too_many_arguments)]
    pub(super) fn render(
        &self,
        scene: &Scene,
        cam: &Camera,
        w: usize,
        h: usize,
        focus: bool,
        aa: bool,
        coarse: bool,
        settings: (Quality, DepthOfField),
    ) -> Result<Rendered> {
        let start = std::time::Instant::now();
        let dev = self.dev;
        let (sp, cp) = cam.actual.pan.to_radians().sin_cos();
        let (st, ct) = cam.actual.tilt.to_radians().sin_cos();
        let f = [sp * ct, cp * ct, st];
        let r = [cp, -sp, 0.];
        let u = super::cross(r, f);
        let tan = (cam.actual.fov().to_radians() * 0.5).tan();
        let max_radius = (12. * w as f32 / 640.).min(48.);
        let pad = if focus {
            max_radius.ceil() as usize + 2
        } else {
            0
        };
        let (quality, dof) = settings;
        let full = matches!(quality, Quality::High | Quality::Ultra);
        let half = focus && w >= 320 && !full;
        let step = if coarse && w >= 640 && quality == Quality::Performance {
            4
        } else {
            2
        };
        let scale = cam.actual.optics.defocus_scale
            * (cam.actual.optics.wide_fov_degrees / cam.actual.fov())
            * w as f32
            / 640.;
        let mut guard = self.sized.lock().unwrap();
        if guard.as_ref().is_none_or(|s| s.key != (w, h, focus, step)) {
            // A frame of the old size is no use to the caller; finish it before freeing its buffers.
            if let Some(p) = guard.as_mut().and_then(|s| s.pending.take()) {
                let _ = dev.device.poll(wgpu::PollType::Wait {
                    submission_index: Some(p.index),
                    timeout: Some(std::time::Duration::from_secs(5)),
                });
            }
            *guard = None;
            let memory = dev.device.push_error_scope(wgpu::ErrorFilter::OutOfMemory);
            let made = self.sized(w, h, focus, pad, step);
            if let Some(e) = pollster::block_on(memory.pop()) {
                bail!("Allocate {w}x{h} targets on the GPU: {e}");
            }
            *guard = Some(made);
        }
        let s = guard.as_mut().unwrap();
        let (sw, sh) = s.padded;
        let (cw, ch) = s.grid;
        let mut params = Vec::with_capacity(128);
        for v in [f, r, u] {
            params.extend(bytes([v[0], v[1], v[2], 0.].map(f32::to_le_bytes)));
        }
        let footprint = if aa { tan / w as f32 } else { 0. };
        // Include source frame indices in the pending key even for a stationary camera.
        let time = if self.animated {
            f32::from_bits(scene.animations[0].index(cam.time) as u32)
        } else if self.vehicle_slot == NONE {
            0.
        } else {
            cam.time as f32
        };
        let mode = match quality {
            Quality::Ultra => 3.,
            Quality::High => 2.,
            Quality::Balanced => 1.,
            _ => 0.,
        };
        let flags =
            u32::from(dof.highlights) + 2 * u32::from(dof.spread) + 4 * u32::from(dof.smooth);
        if self.animated && scene.animations.len() > 1 {
            params[12..16]
                .copy_from_slice(&(scene.animations[1].index(cam.time) as u32).to_le_bytes());
        }
        params.extend(bytes(
            [
                tan,
                footprint,
                1. / cam.actual.focus_distance(),
                scale,
                max_radius,
                time,
                mode,
                flags as f32,
            ]
            .map(f32::to_le_bytes),
        ));
        params.extend(bytes(
            [
                w as u32,
                h as u32,
                pad as u32,
                sw,
                sh,
                cw,
                ch,
                step as u32,
                self.slots,
                self.vehicle_slot,
                u32::from(focus),
                u32::from(half),
            ]
            .map(u32::to_le_bytes),
        ));
        if s.pending.as_ref().is_some_and(|p| p.params == params) {
            let p = s.pending.take().unwrap();
            return Ok(Rendered::Frame(self.collect(s, p, w, h, start)?, true));
        }
        let queue = &dev.queue;
        queue.write_buffer(&s.params, 0, &params);
        // Where each layer can show, in the padded view: its cutouts' screen rectangles (with
        // room for blur) or, for the vehicle, everywhere. Its passes are cut to that, and compose
        // skips it elsewhere.
        let view = super::View::new(cam, w, h, focus);
        let layers = if self.animated {
            let frames: Vec<_> = scene.animations.iter().map(|a| a.index(cam.time)).collect();
            if frames != s.animation_frames {
                let layers = scene
                    .animations
                    .iter()
                    .zip(&frames)
                    .map(|(a, &f)| a.decode(f))
                    .collect::<Result<Vec<_>>>()?;
                self.upload(&layers)?;
                s.animation_layers = layers;
                s.animation_frames = frames;
            }
            &s.animation_layers
        } else {
            &scene.layers
        };
        let reach: Vec<[u32; 4]> = self
            .slot_layers
            .iter()
            .map(|layer| {
                let Some(layer) = layer else {
                    return [0, 0, sw, sh];
                };
                let rects = layers[*layer]
                    .faces
                    .iter()
                    .filter_map(|cut| view.rect(&scene.faces[cut.face], cut, w, h));
                rects
                    .map(|[x0, y0, x1, y1]| {
                        [
                            x0 as u32,
                            y0 as u32,
                            (x1 + 2 * pad).min(sw as usize) as u32,
                            (y1 + 2 * pad).min(sh as usize) as u32,
                        ]
                    })
                    .reduce(|a, b| {
                        [
                            a[0].min(b[0]),
                            a[1].min(b[1]),
                            a[2].max(b[2]),
                            a[3].max(b[3]),
                        ]
                    })
                    .unwrap_or([0; 4])
            })
            .collect();
        let mut words: Vec<u8> = reach
            .iter()
            .flat_map(|r| bytes(r.map(u32::to_le_bytes)))
            .collect();
        words.resize(SLOTS * 16, 0);
        queue.write_buffer(&s.reach, 0, &words);
        // A size's first frame is checked: an error there means the GPU can't draw this.
        let validation =
            (!s.used).then(|| dev.device.push_error_scope(wgpu::ErrorFilter::Validation));
        let mut encoder = dev
            .device
            .create_command_encoder(&wgpu::CommandEncoderDescriptor {
                label: Some("frame"),
            });
        let draw = |encoder: &mut wgpu::CommandEncoder,
                    pass: Pass,
                    targets: &[&wgpu::TextureView],
                    slot: u32,
                    scissor: Option<[u32; 4]>| {
            let attachments: Vec<_> = targets
                .iter()
                .map(|view| {
                    Some(wgpu::RenderPassColorAttachment {
                        view,
                        depth_slice: None,
                        resolve_target: None,
                        // Every pixel is written: nothing to load.
                        ops: wgpu::Operations {
                            load: wgpu::LoadOp::Clear(wgpu::Color::TRANSPARENT),
                            store: wgpu::StoreOp::Store,
                        },
                    })
                })
                .collect();
            let mut render = encoder.begin_render_pass(&wgpu::RenderPassDescriptor {
                label: Some(pass.entry()),
                color_attachments: &attachments,
                depth_stencil_attachment: None,
                timestamp_writes: None,
                occlusion_query_set: None,
                multiview_mask: None,
            });
            if let Some([x0, y0, x1, y1]) = scissor {
                render.set_scissor_rect(x0, y0, x1 - x0, y1 - y0);
            }
            render.set_pipeline(&self.pipelines[pass as usize]);
            render.set_bind_group(0, &s.groups[pass as usize], &[]);
            render.draw(0..3, slot..slot + 1);
        };
        draw(&mut encoder, Pass::Project, &[&s.bg, &s.dz], 0, None);
        // A layer off screen is cleared and not drawn.
        for slot in 0..self.slots {
            let r = reach[slot as usize];
            let rect = if r[2] > r[0] && r[3] > r[1] {
                r
            } else {
                [0, 0, 1, 1]
            };
            draw(
                &mut encoder,
                Pass::Layer,
                &[&s.lcol[slot as usize], &s.lz[slot as usize]],
                slot,
                Some(rect),
            );
        }
        if half {
            draw(&mut encoder, Pass::Blur, &[&s.bg_blur], 0, None);
            for slot in 0..self.slots {
                let r = reach[slot as usize];
                let st = step as u32;
                let grid = [
                    r[0] / st,
                    r[1] / st,
                    (r[2].div_ceil(st) + 1).min(cw),
                    (r[3].div_ceil(st) + 1).min(ch),
                ];
                let rect = if grid[2] > grid[0] && grid[3] > grid[1] {
                    grid
                } else {
                    [0, 0, 1, 1]
                };
                draw(
                    &mut encoder,
                    Pass::LayerBlur,
                    &[&s.lblur[slot as usize]],
                    slot,
                    Some(rect),
                );
            }
        }
        let picture = s.picture.create_view(&Default::default());
        let extent = wgpu::Extent3d {
            width: w as u32,
            height: h as u32,
            depth_or_array_layers: 1,
        };
        // Without layers, project's depth and IDs are the frame's.
        let dz_source = if self.slots == 0 {
            draw(&mut encoder, Pass::ComposePlain, &[&picture], 0, None);
            wgpu::TexelCopyTextureInfo {
                origin: wgpu::Origin3d {
                    x: pad as u32,
                    y: pad as u32,
                    z: 0,
                },
                ..s.dz_texture.as_image_copy()
            }
        } else {
            let out_dz = s.out_dz.create_view(&Default::default());
            draw(&mut encoder, Pass::Compose, &[&picture, &out_dz], 0, None);
            s.out_dz.as_image_copy()
        };
        let slot = s.next;
        s.next ^= 1;
        for (source, offset, row) in [
            (s.picture.as_image_copy(), 0, s.rows.0),
            (dz_source, s.dz_at, s.rows.1),
        ] {
            encoder.copy_texture_to_buffer(
                source,
                wgpu::TexelCopyBufferInfo {
                    buffer: &s.staging[slot],
                    layout: wgpu::TexelCopyBufferLayout {
                        offset,
                        bytes_per_row: Some(row),
                        rows_per_image: Some(h as u32),
                    },
                },
                extent,
            );
        }
        let index = queue.submit([encoder.finish()]);
        if let Some(scope) = validation {
            if let Some(e) = pollster::block_on(scope.pop()) {
                bail!("Draw a {w}x{h} frame on the GPU: {e}");
            }
            s.used = true;
        }
        let (send, mapped) = mpsc::channel();
        s.staging[slot]
            .slice(..)
            .map_async(wgpu::MapMode::Read, move |r| {
                let _ = send.send(r);
            });
        let submitted = Pending {
            params,
            slot,
            index,
            mapped,
        };
        if self.animated && !coarse {
            if let Some(previous) = s.pending.take() {
                self.collect(s, previous, w, h, start)?;
            }
            return Ok(Rendered::Frame(
                self.collect(s, submitted, w, h, start)?,
                true,
            ));
        }
        match s.pending.replace(submitted) {
            Some(previous) => Ok(Rendered::Frame(
                self.collect(s, previous, w, h, start)?,
                false,
            )),
            None => Ok(Rendered::Submitted),
        }
    }

    /// Waits for a submitted frame and reads it back.
    fn collect(
        &self,
        s: &Sized,
        p: Pending,
        w: usize,
        h: usize,
        start: std::time::Instant,
    ) -> Result<Frame> {
        let dev = self.dev;
        dev.device
            .poll(wgpu::PollType::Wait {
                submission_index: Some(p.index),
                timeout: Some(std::time::Duration::from_secs(5)),
            })
            .context("Wait for the GPU")?;
        p.mapped
            .recv()
            .context("The GPU dropped the frame")?
            .context("Read the frame back from the GPU")?;
        let staging = &s.staging[p.slot];
        let view = staging
            .slice(..)
            .get_mapped_range()
            .context("Read the frame back from the GPU")?;
        let data: &[u8] = &view;
        let (row0, row1, dz_at) = (s.rows.0 as usize, s.rows.1 as usize, s.dz_at as usize);
        let mut rgb = vec![0u8; w * h * 3];
        let mut depth = vec![0f32; w * h];
        let mut ids = vec![0u16; w * h];
        // Rows in parallel, each copied out of the mapping whole: on some GPUs (a Pi's) it's
        // write-combined memory, slow to read a little at a time.
        rgb.par_chunks_mut(w * 3)
            .zip(depth.par_chunks_mut(w))
            .zip(ids.par_chunks_mut(w))
            .enumerate()
            .for_each_init(
                || vec![0u8; w * 8],
                |row, (y, ((rgb, depth), ids))| {
                    row[..w * 4].copy_from_slice(&data[y * row0..][..w * 4]);
                    for (out, px) in rgb
                        .as_chunks_mut::<3>()
                        .0
                        .iter_mut()
                        .zip(row[..w * 4].as_chunks::<4>().0)
                    {
                        out.copy_from_slice(&px[..3]);
                    }
                    row.copy_from_slice(&data[dz_at + y * row1..][..w * 8]);
                    for ((z, id), px) in depth
                        .iter_mut()
                        .zip(ids.iter_mut())
                        .zip(row.as_chunks::<8>().0)
                    {
                        *z = f32::from_le_bytes([px[0], px[1], px[2], px[3]]);
                        *id = f32::from_le_bytes([px[4], px[5], px[6], px[7]]) as u16;
                    }
                },
            );
        drop(view);
        staging.unmap();
        let af_distance = super::af_median(
            &depth,
            w,
            [w * 9 / 20, h * 9 / 20, w * 11 / 20, h * 11 / 20],
        );
        Ok(Frame {
            rgb,
            depth,
            ids,
            af_distance,
            render_ms: start.elapsed().as_secs_f64() * 1000.,
            since: None,
        })
    }
}
