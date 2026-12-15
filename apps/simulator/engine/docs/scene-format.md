# Scene bundle contract

A bundle is a directory containing `scene.json` and all referenced runtime assets. No `.blend` file, Python installation, or network access is needed to load it. Additional authoring metadata is allowed; the Rust loader consumes only the runtime fields below.

## Manifest

```json
{
  "version": 2,
  "depth_convention": "cube_face_axial_metres",
  "camera_origin": [0, 0, 2.5],
  "vehicle_enabled": false,
  "faces": [
    { "name": "px", "forward": [1, 0, 0], "up": [0, 0, 1] },
    { "name": "nx", "forward": [-1, 0, 0], "up": [0, 0, 1] },
    { "name": "py", "forward": [0, 1, 0], "up": [0, 0, 1] },
    { "name": "ny", "forward": [0, -1, 0], "up": [0, 0, 1] },
    { "name": "pz", "forward": [0, 0, 1], "up": [0, 1, 0] },
    { "name": "nz", "forward": [0, 0, -1], "up": [0, 1, 0] }
  ],
  "layers": []
}
```

Version 1 supports background faces only; version 2 adds foreground layers. Omitted `camera_origin` defaults to `[0,0,2.5]`; other origins are rejected because world-Y layer planes and the legacy animation use this fixed optical centre. Translate the authored scene around this origin. Omitted `vehicle_enabled` defaults to `true` for old harbor bundles, so new scenes should explicitly set it to `false`.

There must be six uniquely named faces, with finite orthonormal forward/up vectors. Forward vectors must form three opposite, perpendicular pairs. Right is `forward × up`. The standard camera home view looks along +Y; positive pan turns toward +X and positive tilt turns upward. Units are metres.

## Background files

For every face named `py`, supply:

| File           | Encoding                                                                    |
| -------------- | --------------------------------------------------------------------------- |
| `py.png`       | Display-referred RGB/RGBA PNG; color is interpreted as sRGB                 |
| `py_depth.exr` | Float EXR; red channel is optical-axis Z depth in metres for that cube face |
| `py_ids.exr`   | Float EXR; red channel contains integral object IDs in 0..65535             |

All three images must have matching square dimensions, between 2 and 16384 pixels. Faces may have different sizes. The depth pass is **axial**, not Euclidean distance along the ray. The loader converts it to radial distance before projecting the PTZ view. Positive infinity or a positive depth above 1e6 denotes sky/no surface. Zero, negative and NaN depth are rejected. Numeric passes must not receive display color transforms. IDs are not antialiased or normalized; 0 conventionally denotes unlabelled geometry.

## Foreground layers

```json
{
  "name": "near_deck",
  "plane_y": 8.0,
  "object_id": 21,
  "faces": [
    {
      "name": "py",
      "size": 4096,
      "crop": [388, 2212, 950, 562],
      "rgba": "near_deck_py.rgba",
      "depth": "near_deck_py.depth"
    }
  ]
}
```

`layers` contains at most 16 entries. Names and nonzero IDs must be unique. ID 100 is reserved for the procedural vehicle when enabled. Each layer needs at least one distinct known face. `plane_y` is a finite positive world-Y proxy plane, used for stable back-to-front ordering and depth outside silhouettes. Place isolated objects close to that plane; intersecting or widely distributed 3D geometry should not be grouped into one layer.

`size` must match the background face resolution. `crop` is `[left, top, width, height]` in top-down image coordinates, wholly inside the face. Files are headerless, row-major and exactly `width × height × 4` bytes each:

- `.rgba`: straight (unpremultiplied) sRGB RGBA8. Keep a transparent border around the crop.
- `.depth`: little-endian float32 axial depth, one value per pixel. Visible pixels need positive, non-NaN depth. Transparent pixel depths are ignored.

Bake the opaque background with foreground objects hidden from **camera rays only**, retaining their lighting and shadows. Then bake each layer alone against transparent film with its own depth. The runtime premultiplies and filters each layer before compositing it. Hidden surfaces inside the opaque background cannot be reconstructed by the blur filter.

## Validation and portability

All asset paths must be relative to the bundle, contain no `..`/absolute components, and resolve to files within the directory. Symlinks escaping the directory are rejected. Face and layer names use letters, digits, `_` or `-`. Validation checks versions, bases, names, crops, file containment, dimensions, exact raw lengths, depth values and ID ranges before rendering.

```sh
axis-simulator --assets path/to/bundle --validate
```

This is the authoritative full-payload check. The Blender exporter also checks authoring configuration, but its success does not replace runtime validation.

Authoring fields such as `name`, `reference`, `face_sizes`, `dimensions_m`, `bake_layers` and `splat_bake` are tolerated metadata. `splat_bake` is what a bundle baked from a Gaussian splat scan (`--bake-splat`, or the app's scan editor) was baked with: the camera's `position` and `yaw` in the scan, `face_size`, `surroundings` and `cleanup`. The app reads it to reopen the scan at that camera. `bake_layers` is consumed by the Blender toolkit, while the renderer uses the resulting `layers`. A source/export manifest may describe images that have not been baked yet; only the completed output directory is a loadable runtime bundle.

## Optional scene optics

`optics` configures the simulator lens without changing existing scene defaults:

```json
"optics": {
  "wide_fov_degrees": 71,
  "tele_fov_degrees": 14,
  "min_focus_m": 0.1,
  "max_focus_m": 1000,
  "defocus_scale": 0.3
}
```

Zoom values 1 and 9999 select the wide and tele horizontal fields of view. Focus interpolates in reciprocal metres, including autofocus, so small scenes can focus below one metre. `defocus_scale` controls the scene's blur coefficient. Values must be finite; FOVs must satisfy `0 < tele <= wide < 179`, focus must satisfy `0.01 <= min < max <= 1000`, and the blur scale must be in 0–100. Omitted fields retain the legacy defaults (70°–70°/12, 1–1000 m focus, blur scale 22). Reset retains the scene optics. These settings describe a simulated lens, not full hardware emulation.

## Animations

A bundle can carry moving objects (an animal walking) as packed clips:

```json
"animations": [{"name": "tortoise", "object_id": 40, "plane_y": 6.85, "file": "tortoise.anim"}]
```

The background must be baked without the object (and without its shadow). A clip (`anim.rs` documents the format) holds, per frame, a cutout on each cube face the object appears on: alpha, colour and a quarter-resolution axial depth, cropped to the object and the shadow it casts. Everything else in the scene was a holdout when the frames were rendered, so anything in front of the object is already cut out of its alpha. Clips loop on the simulation clock, so `/sim/clock` pauses and steps them. `object_id` labels the object's pixels for `/sim/pixel`; `plane_y` is a rough world-Y distance used where a pixel has no depth.

The runtime draws only what changes. While the camera holds still it keeps the static frame, and on each animation frame it restores the rectangles the last frame covered and composites the new cutout into its own, with the scene's defocus; depth, IDs and autofocus follow. A moving camera renders as before, plus the cutout.

Author and bake with `tools/blender/` (see its README), then pack the PNG frames it writes:

```sh
axis-simulator --pack-animations path/to/bundle [--anim-colour ycbcr|jpeg:90]
```

`ycbcr` stores luma losslessly and chroma at 4:2:0; `jpeg:Q` stores colour as JPEG. The packer checks every frame decodes back as intended and prints the size, colour PSNR, depth error and decode time.

### Optional detail assets

A bundle can supply a higher-resolution forward face in `detail/py.png`, `detail/py_depth.exr` and `detail/py_ids.exr`. Keep the same projection, world units and IDs. Put a corresponding version of every packed animation in `detail/` under its original filename, with matching timing and crops calculated at the new face size. The root manifest and remaining faces are shared. Keep the standard files at the root for older builds and constrained hosts. Run `axis-simulator --assets DIR --validate` to check both sets, including clip decoding. If detailed assets fail to load at runtime, the renderer logs the error and retries the standard bundle.
