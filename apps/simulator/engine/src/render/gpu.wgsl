// The moving camera's frame on the GPU: `Scene::render_base` with the fast blur, as fullscreen
// fragment passes. Intermediates live in render targets rather than storage buffers: on a
// Raspberry Pi 5's V3D every storage write (and read of a writable one) is a slow, serialised
// memory access, while render targets go through the tile buffer.
//
//   project       -> bg (linear colour, depth as a half) + dz (exact depth, object id)
//   layer, each   -> lcol[s] (premultiplied colour) + lz[s] (depth)
//   blur          -> bg_blur, on a half-spaced grid (quarter-spaced while moving at 640+)
//   layer_blur    -> lblur[s], on the same grid
//   compose       -> picture (sRGB bytes) + out depth and object id; without layers,
//                    compose_plain writes the picture and project's dz is copied out
//
// The maths follows render.rs function for function; see there for the why.

override enhanced: bool = false;

struct Params {
    f: vec4f,
    r: vec4f,
    u: vec4f,
    tan: f32,
    footprint: f32,
    inv_focal: f32,
    scale: f32,
    max_radius: f32,
    time: f32,
    quality: f32,
    effects: f32,
    w: u32,
    h: u32,
    pad: u32,
    sw: u32,
    sh: u32,
    cw: u32,
    ch: u32,
    step: u32,
    n_layers: u32,
    vehicle_slot: u32,
    focus: u32,
    half_blur: u32,
};

struct Cut {
    // x, y, width, height of the crop within its face
    crop: vec4u,
    // first texel in `texels` (each texel is two words: RGBA8, then depth), face size
    info: vec4u,
};

struct SceneU {
    // Per face: forward, up, right.
    faces: array<vec4f, 18>,
    // Per face: size, -, -, last mip level (f32 bits).
    face_meta: array<vec4u, 6>,
    // Fast discs (8,12,24), then smooth discs (16,24,32,64,128).
    taps: array<vec4f, 308>,
    // Per layer slot (back to front): plane_y, object id.
    slots: array<vec4f, 17>,
    // [slot * 8 + face]: the cut that slot has on that face, or -1.
    cut_of: array<vec4i, 34>,
    cuts: array<Cut, 96>,
};

@group(0) @binding(0) var<uniform> P: Params;
@group(0) @binding(1) var<uniform> S: SceneU;
@group(0) @binding(2) var face0: texture_2d<f32>;
@group(0) @binding(3) var face1: texture_2d<f32>;
@group(0) @binding(4) var face2: texture_2d<f32>;
@group(0) @binding(5) var face3: texture_2d<f32>;
@group(0) @binding(6) var face4: texture_2d<f32>;
@group(0) @binding(7) var face5: texture_2d<f32>;
@group(0) @binding(8) var color_samp: sampler;
// Per face: depth in r, object id in g.
@group(0) @binding(9) var data0: texture_2d<f32>;
@group(0) @binding(10) var data1: texture_2d<f32>;
@group(0) @binding(11) var data2: texture_2d<f32>;
@group(0) @binding(12) var data3: texture_2d<f32>;
@group(0) @binding(13) var data4: texture_2d<f32>;
@group(0) @binding(14) var data5: texture_2d<f32>;
@group(0) @binding(15) var<storage, read> texels: array<u32>;
@group(0) @binding(16) var dz: texture_2d<f32>;
@group(0) @binding(17) var bg: texture_2d<f32>;
@group(0) @binding(18) var bg_blur: texture_2d<f32>;
@group(0) @binding(19) var lcol: texture_2d_array<f32>;
@group(0) @binding(20) var lz: texture_2d_array<f32>;
@group(0) @binding(21) var lblur: texture_2d_array<f32>;
// Per layer slot, the padded-view rectangle (x0, y0, x1, y1) it and its blur can reach.
struct Reach {
    rects: array<vec4u, 17>,
};
@group(0) @binding(22) var<uniform> R: Reach;

struct Vertex {
    @builtin(position) pos: vec4f,
    // The layer slot a per-layer pass draws (its instance).
    @location(0) @interpolate(flat) slot: u32,
};

// One triangle over the whole target.
@vertex
fn vs(@builtin(vertex_index) i: u32, @builtin(instance_index) slot: u32) -> Vertex {
    let x = f32(i32(i & 1u) * 4 - 1);
    let y = f32(i32(i >> 1u) * 4 - 1);
    return Vertex(vec4f(x, y, 0.0, 1.0), slot);
}

struct Ray {
    d: vec3f,
    inv: f32,
    face: u32,
    u: f32,
    v: f32,
    lod: f32,
};

struct Px {
    c: vec4f,
    z: f32,
};

fn s2l(c: f32) -> f32 {
    if (c <= 0.04045) {
        return c / 12.92;
    }
    return pow((c + 0.055) / 1.055, 2.4);
}

fn l2s(l: f32) -> f32 {
    if (l <= 0.0031308) {
        return l * 12.92;
    }
    return 1.055 * pow(l, 1.0 / 2.4) - 0.055;
}

// The view direction through padded pixel (px, py), normalised, and its normalising factor.
fn view_dir(px: f32, py: f32) -> vec4f {
    let x = px - f32(P.pad);
    let y = py - f32(P.pad);
    let w = f32(P.w);
    let h = f32(P.h);
    let a = (2.0 * (x + 0.5) / w - 1.0) * P.tan;
    let b = (1.0 - 2.0 * (y + 0.5) / h) * P.tan * h / w;
    let inv = 1.0 / sqrt(1.0 + a * a + b * b);
    return vec4f((P.f.xyz + a * P.r.xyz + b * P.u.xyz) * inv, inv);
}

fn make_ray(px: u32, py: u32) -> Ray {
    return ray_at(f32(px), f32(py));
}

fn ray_at(px: f32, py: f32) -> Ray {
    let dv = view_dir(px, py);
    let d = dv.xyz;
    var face = 0u;
    var den = dot(S.faces[0].xyz, d);
    for (var i = 1u; i < 6u; i++) {
        let c = dot(S.faces[i * 3u].xyz, d);
        if (c >= den) {
            face = i;
            den = c;
        }
    }
    let fu = S.faces[face * 3u + 1u].xyz;
    let fr = S.faces[face * 3u + 2u].xyz;
    let fp = f32(S.face_meta[face].x) * P.footprint / (den * den);
    var lod = 0.0;
    if (fp > 1.0) {
        lod = log2(fp);
    }
    return Ray(d, dv.w, face, (dot(fr, d) / den + 1.0) * 0.5, (1.0 - dot(fu, d) / den) * 0.5, lod);
}

fn plane_depth(y: f32, d: vec3f, inv: f32) -> f32 {
    if (d.y > 0.0001) {
        return y / d.y * inv;
    }
    return 1e8;
}

fn sample_face(face: u32, uv: vec2f, lod: f32) -> vec3f {
    switch face {
        case 0u: { return textureSampleLevel(face0, color_samp, uv, lod).rgb; }
        case 1u: { return textureSampleLevel(face1, color_samp, uv, lod).rgb; }
        case 2u: { return textureSampleLevel(face2, color_samp, uv, lod).rgb; }
        case 3u: { return textureSampleLevel(face3, color_samp, uv, lod).rgb; }
        case 4u: { return textureSampleLevel(face4, color_samp, uv, lod).rgb; }
        default: { return textureSampleLevel(face5, color_samp, uv, lod).rgb; }
    }
}

fn load_data(face: u32, at: vec2u) -> vec2f {
    switch face {
        case 0u: { return textureLoad(data0, at, 0).rg; }
        case 1u: { return textureLoad(data1, at, 0).rg; }
        case 2u: { return textureLoad(data2, at, 0).rg; }
        case 3u: { return textureLoad(data3, at, 0).rg; }
        case 4u: { return textureLoad(data4, at, 0).rg; }
        default: { return textureLoad(data5, at, 0).rg; }
    }
}

// ---------------------------------------------------------------- project

struct Projected {
    // Linear colour, and depth as a half (enough for the blur's depth tests; the sky is "far").
    @location(0) bg: vec4f,
    // Exact depth, and the object id where the ray meets the cube.
    @location(1) dz: vec4f,
};

@fragment
fn project(v: Vertex) -> Projected {
    let ray = make_ray(u32(v.pos.x), u32(v.pos.y));
    let m = S.face_meta[ray.face];
    let n = f32(m.x);
    let x = clamp(ray.u * n - 0.5, 0.0, n - 1.0);
    let y = clamp(ray.v * n - 0.5, 0.0, n - 1.0);
    // round(t - 0.5) is floor(t): the depth's texel and the ID's are the same one.
    let data = load_data(ray.face, vec2u(u32(round(x)), u32(round(y))));
    var z = data.r * ray.inv;
    var c = sample_face(ray.face, vec2f(ray.u, ray.v), min(ray.lod, bitcast<f32>(m.w)));
    if (enhanced && P.quality >= 3.0 && P.footprint > 0.0) {
        // Four subpixel rays with their own face and footprint, even across cube seams.
        c = vec3f(0.0);
        for (var k = 0u; k < 4u; k++) {
            let off = vec2f(f32(k & 1u), f32(k >> 1u)) * 0.5 - 0.25;
            let sub = ray_at(f32(u32(v.pos.x)) + off.x, f32(u32(v.pos.y)) + off.y);
            c += sample_face(sub.face, vec2f(sub.u, sub.v), max(sub.lod - 1.0, 0.0)) * 0.25;
        }
    }
    if (!(z <= 1e6)) {
        z = 1e8;
    }
    let id = data.g;
    var optical_z = z;
    if (enhanced && P.quality > 0.0 && z < 60000.0) {
        // Interpolate the focal surface, never the discrete ID or the depth
        // returned to AF, and never across an occluding edge.
        var sum = 0.0;
        var weights = 0.0;
        let f = fract(vec2f(x,y));
        for (var k = 0u; k < 4u; k++) {
            let delta = vec2u(k & 1u, k >> 1u);
            let w = select(1.0 - f, f, delta == vec2u(1u));
            let other = load_data(ray.face, min(vec2u(vec2f(x,y)) + delta, vec2u(m.x-1u)));
            let d = other.x * ray.inv;
            if (other.y == id && compatible(z,d)) {
                sum += d * w.x * w.y;
                weights += w.x * w.y;
            }
        }
        optical_z = sum / max(weights, 0.0001);
    }
    return Projected(vec4f(c, min(optical_z, 60000.0)), vec4f(z, id, 0.0, 0.0));
}

// ---------------------------------------------------------------- layer

// One bilinear tap of a cutout: adds its premultiplied colour to `p` and its depth to `zs`.
fn cut_tap(texel: u32, weight: f32, inv: f32, pz: f32, p: ptr<function, Px>, zs: ptr<function, f32>) {
    let o = texel * 2u;
    let px = unpack4x8unorm(texels[o]);
    let a = px.a * weight;
    (*p).c = vec4f((*p).c.rgb + vec3f(s2l(px.r), s2l(px.g), s2l(px.b)) * a, (*p).c.a + a);
    let z = bitcast<f32>(texels[o + 1u]) * inv;
    if (z <= 1e6) {
        *zs += z * a;
    } else {
        *zs += pz * a;
    }
}

fn cutout(slot: u32, ray: Ray) -> Px {
    let pz = plane_depth(S.slots[slot].x, ray.d, ray.inv);
    var p = Px(vec4f(0.0), pz);
    let k = slot * 8u + ray.face;
    let ci = S.cut_of[k / 4u][k % 4u];
    if (ci < 0) {
        return p;
    }
    let cut = S.cuts[u32(ci)];
    let size = f32(cut.info.y);
    let x = ray.u * size - 0.5 - f32(cut.crop.x);
    let y = ray.v * size - 0.5 - f32(cut.crop.y);
    let w = cut.crop.z;
    let h = cut.crop.w;
    if (x < 0.0 || y < 0.0 || x >= f32(w - 1u) || y >= f32(h - 1u)) {
        return p;
    }
    let x0 = u32(x);
    let y0 = u32(y);
    let tx = x - f32(x0);
    let ty = y - f32(y0);
    let base = cut.info.x + y0 * w + x0;
    var zs = 0.0;
    cut_tap(base, (1.0 - tx) * (1.0 - ty), ray.inv, pz, &p, &zs);
    cut_tap(base + 1u, tx * (1.0 - ty), ray.inv, pz, &p, &zs);
    cut_tap(base + w, (1.0 - tx) * ty, ray.inv, pz, &p, &zs);
    cut_tap(base + w + 1u, tx * ty, ray.inv, pz, &p, &zs);
    if (p.c.a > 0.001) {
        p.z = zs / p.c.a;
    }
    return p;
}

fn vehicle(ray: Ray) -> Px {
    let z = plane_depth(14.0, ray.d, ray.inv);
    var p = Px(vec4f(0.0), z);
    if (ray.d.y <= 0.0001) {
        return p;
    }
    let t = 14.0 / ray.d.y;
    let wx = ray.d.x * t - 16.0 * sin(P.time * 0.22);
    let wz = 2.5 + ray.d.z * t;
    let body = abs(wx) < 2.0 && wz >= 0.55 && wz < 1.5;
    let cab = wx >= -0.8 && wx < 1.5 && wz >= 1.5 && wz < 2.25;
    let wheel = (wx - 1.3) * (wx - 1.3) + (wz - 0.5) * (wz - 0.5) < 0.2
        || (wx + 1.3) * (wx + 1.3) + (wz - 0.5) * (wz - 0.5) < 0.2;
    if (body || cab || wheel) {
        var c = vec3f(235.0, 114.0, 39.0);
        if (wheel) {
            c = vec3f(24.0, 30.0, 36.0);
        } else if (cab && wz > 1.65 && abs(wx) < 1.2) {
            c = vec3f(75.0, 130.0, 150.0);
        }
        p.c = vec4f(s2l(c.x / 255.0), s2l(c.y / 255.0), s2l(c.z / 255.0), 1.0);
    }
    return p;
}

struct Layered {
    @location(0) c: vec4f,
    @location(1) z: vec4f,
};

@fragment
fn layer(v: Vertex) -> Layered {
    let at = vec2u(u32(v.pos.x), u32(v.pos.y));
    let ray = make_ray(at.x, at.y);
    var p: Px;
    if (v.slot == P.vehicle_slot) {
        p = vehicle(ray);
    } else {
        p = cutout(v.slot, ray);
    }
    // Hidden layers stay complete behind other cutouts, but not behind the environment.
    // Animated clips already include the environment holdout. Testing them
    // again against quantised ground depth punches holes in contact shadows.
    if (S.slots[v.slot].z == 0.0 && p.z > textureLoad(dz, at, 0).r + 0.01) {
        p.c = vec4f(0.0);
    }
    return Layered(p.c, vec4f(p.z, 0.0, 0.0, 0.0));
}

// ---------------------------------------------------------------- blur

fn radius(z: f32) -> f32 {
    return min(abs(1.0 / max(z, 0.1) - P.inv_focal) * P.scale, P.max_radius);
}

fn compatible(a: f32, b: f32) -> bool {
    return abs(a - b) <= 0.02 + 0.05 * min(a, b);
}

// The disc for a blur radius: its first tap and how many.
fn tier(r: f32) -> vec2u {
    if (enhanced && P.quality > 0.0 && (u32(P.effects) & 4u) != 0u) {
        if (r <= 2.0) { return vec2u(44u,16u); }
        if (r <= 4.0) { return vec2u(60u,24u); }
        if (r <= 6.0 || P.quality < 2.0) { return vec2u(84u,32u); }
        if (r <= 10.0 || P.quality < 3.0) { return vec2u(116u,64u); }
        return vec2u(180u,128u);
    }
    if (r <= 3.0) {
        return vec2u(0u, 8u);
    }
    if (r <= 8.0) {
        return vec2u(8u, 12u);
    }
    return vec2u(20u, 24u);
}

// The four texels around a sample point, clamped to the padded view: corners and weights.
// Written out rather than looped over, which V3D compiles far better.
struct Taps {
    a: vec2u,
    b: vec2u,
    c: vec2u,
    d: vec2u,
    w: vec4f,
};

fn contributors(at: vec2f) -> Taps {
    let s = clamp(at, vec2f(0.0), vec2f(f32(P.sw - 1u), f32(P.sh - 1u)));
    let p0 = vec2u(s);
    let p1 = min(p0 + vec2u(1u), vec2u(P.sw - 1u, P.sh - 1u));
    let t = s - vec2f(p0);
    return Taps(p0, vec2u(p1.x, p0.y), vec2u(p0.x, p1.y), p1, vec4f((1.0 - t.x) * (1.0 - t.y), t.x * (1.0 - t.y), (1.0 - t.x) * t.y, t.x * t.y));
}

fn highlight(c: vec3f) -> vec3f {
    if ((u32(P.effects) & 1u) == 0u) { return c; }
    let t = saturate((dot(c, vec3f(0.2126, 0.7152, 0.0722)) - 0.7) / 0.3);
    return c * (1.0 + 5.0 * t * t);
}

// Samples behind the focus surface can fill a blurred silhouette. Nearer
// samples only cover this pixel if their own circle reaches it.
fn defocus(at: vec2u, center: vec4f, r: f32) -> vec3f {
    let t = tier(r);
    var back = vec4f(0.0);
    var front = vec4f(0.0);
    let spread = (u32(P.effects) & 2u) != 0u;
    for (var k = 0u; k < t.y; k++) {
        let delta = S.taps[t.x+k].xy * r;
        let xy = clamp(round(vec2f(at) + delta), vec2f(0.0), vec2f(f32(P.sw-1u), f32(P.sh-1u)));
        let tap = textureLoad(bg, vec2u(xy), 0);
        let colour = vec4f(highlight(tap.xyz), 1.0);
        if (compatible(center.w,tap.w)) {
            back += colour;
        } else if (spread && tap.w > center.w) {
            back += colour;
        } else if (spread) {
            let reach = radius(tap.w);
            front += colour * smoothstep(-0.5,0.5,reach-length(delta)) * min(1.0, r*r/max(reach*reach,0.01));
        }
    }
    let base = select(center.xyz, back.xyz/max(back.w,1.0), back.w > 0.0);
    let over = mix(base, front.xyz/max(front.w,0.001), saturate(front.w/f32(t.y)));
    return mix(center.xyz, over, smoothstep(0.35,1.5,r));
}

// Probe across the silhouette so an out-of-focus foreground can cover a
// sharp background. Only edge pixels need the second disc. Weight each
// contribution by the aperture area it represents.
fn foreground_spread(at: vec2u, center: vec4f, base: vec3f, r: f32) -> vec3f {
    var reach = r;
    let dirs = array<vec2i, 4>(vec2i(1,0), vec2i(-1,0), vec2i(0,1), vec2i(0,-1));
    for (var j = 0u; j < 4u; j++) {
        for (var step = 1; step <= min(16,i32(P.pad)); step *= 4) {
            let z = textureLoad(bg, vec2i(at) + dirs[j] * step, 0).w;
            let near_r = radius(z);
            if (z < center.w && !compatible(z,center.w) && near_r >= f32(step)) {
                reach = max(reach,near_r);
            }
        }
    }
    if (reach <= max(1.0,r+0.5)) { return base; }
    let disc = tier(reach);
    var sum = vec4f(0.0);
    for (var k = 0u; k < disc.y; k++) {
        let offset = S.taps[disc.x+k].xy * reach;
        let tap = textureLoad(bg, vec2i(round(vec2f(at)+offset)), 0);
        if (tap.w < center.w && !compatible(center.w,tap.w)) {
            let near_r = radius(tap.w);
            let cover = smoothstep(-0.5,0.5,near_r-length(offset));
            sum += vec4f(highlight(tap.xyz),1.0) * cover * min(4.0,reach*reach/max(near_r*near_r,0.01));
        }
    }
    let alpha = saturate(sum.w/f32(disc.y)) * smoothstep(0.5,2.0,reach-r);
    return mix(base,sum.xyz/max(sum.w,0.001),alpha);
}

fn filter_background(x: u32, y: u32) -> vec3f {
    let center = textureLoad(bg, vec2u(x, y), 0);
    let r = radius(center.w);
    if (enhanced && P.quality > 0.0) {
        var colour = center.xyz;
        if (r >= 0.35) { colour = defocus(vec2u(x,y), center, r); }
        if (P.quality >= 2.0 && (u32(P.effects) & 2u) != 0u && r < 0.5*P.max_radius) {
            colour = foreground_spread(vec2u(x,y),center,colour,r);
        }
        return colour;
    }
    if (r < 0.35) { return center.xyz; }
    let t = tier(r);
    var sum = vec3f(0.0);
    var weight = 0.0;
    for (var k = 0u; k < t.y; k++) {
        let c = contributors(vec2f(f32(x), f32(y)) + S.taps[t.x + k].xy * r);
        let pa = textureLoad(bg, c.a, 0);
        let pb = textureLoad(bg, c.b, 0);
        let pc = textureLoad(bg, c.c, 0);
        let pd = textureLoad(bg, c.d, 0);
        if (compatible(center.w, pa.w)) { sum += pa.xyz * c.w.x; weight += c.w.x; }
        if (compatible(center.w, pb.w)) { sum += pb.xyz * c.w.y; weight += c.w.y; }
        if (compatible(center.w, pc.w)) { sum += pc.xyz * c.w.z; weight += c.w.z; }
        if (compatible(center.w, pd.w)) { sum += pd.xyz * c.w.w; weight += c.w.w; }
    }
    if (weight > 0.0) {
        return sum / weight;
    }
    return center.xyz;
}

// The background's blur at a depth edge, where no grid point shares the pixel's depth: the
// sparsest disc, a texel per tap. Cheap enough that the few such pixels don't hold up the many
// that share their GPU batch, and within ~0.3/255 of the full filter on average.
fn filter_edge(x: u32, y: u32) -> vec3f {
    let center = textureLoad(bg, vec2u(x, y), 0);
    let r = radius(center.w);
    var sum = vec3f(0.0);
    var weight = 0.0;
    let hi = vec2f(f32(P.sw - 1u), f32(P.sh - 1u));
    for (var k = 0u; k < 8u; k++) {
        let p = textureLoad(bg, vec2u(round(clamp(vec2f(f32(x), f32(y)) + S.taps[k].xy * r, vec2f(0.0), hi))), 0);
        if (compatible(center.w, p.w)) {
            sum += p.xyz;
            weight += 1.0;
        }
    }
    if (weight > 0.0) {
        return sum / weight;
    }
    return center.xyz;
}

// A layer's pixel where it covers and lies at a compatible depth, else nothing.
fn layer_tap(s: u32, at: vec2u, z: f32) -> vec4f {
    let p = textureLoad(lcol, at, s, 0);
    if (p.a > 0.0 && (S.slots[s].z > 0.0 || compatible(z, textureLoad(lz, at, s, 0).r))) {
        return p;
    }
    return vec4f(0.0);
}

fn filter_foreground(s: u32, x: u32, y: u32, plane_z: f32) -> vec4f {
    let center = textureLoad(lcol, vec2u(x, y), s, 0);
    var z = plane_z;
    if (center.a > 0.99 || (S.slots[s].z > 0.0 && center.a > 0.0)) {
        z = textureLoad(lz, vec2u(x, y), s, 0).r;
    }
    let r = radius(z);
    if (r < 0.35) {
        return center;
    }
    let t = tier(r);
    var sum = vec4f(0.0);
    for (var k = 0u; k < t.y; k++) {
        let c = contributors(vec2f(f32(x), f32(y)) + S.taps[t.x + k].xy * r);
        sum += layer_tap(s, c.a, z) * c.w.x + layer_tap(s, c.b, z) * c.w.y + layer_tap(s, c.c, z) * c.w.z + layer_tap(s, c.d, z) * c.w.w;
    }
    // Transparent samples remain in the denominator: colour and coverage spread together.
    let blurred = sum / f32(t.y);
    if (enhanced && P.quality > 0.0) { return mix(center, blurred, smoothstep(0.35, 1.5, r)); }
    return blurred;
}

@fragment
fn blur(v: Vertex) -> @location(0) vec4f {
    return vec4f(filter_background(u32(v.pos.x) * P.step, u32(v.pos.y) * P.step), 1.0);
}

@fragment
fn layer_blur(v: Vertex) -> @location(0) vec4f {
    let x = u32(v.pos.x) * P.step;
    let y = u32(v.pos.y) * P.step;
    let dv = view_dir(f32(x), f32(y));
    return filter_foreground(v.slot, x, y, plane_depth(S.slots[v.slot].x, dv.xyz, dv.w));
}

// ---------------------------------------------------------------- compose

struct Up {
    v: vec4f,
    ok: bool,
};

// The grid's four points around padded pixel (x, y) and their bilinear weights.
struct Grid {
    xs: vec4u,
    ys: vec4u,
    ws: vec4f,
};

fn grid(x: u32, y: u32) -> Grid {
    let x0 = x / P.step;
    let y0 = y / P.step;
    let x1 = min(x0 + 1u, P.cw - 1u);
    let y1 = min(y0 + 1u, P.ch - 1u);
    let tx = f32(x % P.step) / f32(P.step);
    let ty = f32(y % P.step) / f32(P.step);
    return Grid(vec4u(x0, x1, x0, x1), vec4u(y0, y0, y1, y1), vec4f((1.0 - tx) * (1.0 - ty), tx * (1.0 - ty), (1.0 - tx) * ty, tx * ty));
}

// The background's blur from the grid, over the points at a depth compatible with `z`.
fn upsample_bg(x: u32, y: u32, z: f32) -> Up {
    let g = grid(x, y);
    var sum = vec4f(0.0);
    var total = 0.0;
    for (var q = 0u; q < 4u; q++) {
        let at = vec2u(g.xs[q], g.ys[q]);
        if (g.ws[q] > 0.0 && compatible(z, textureLoad(bg, at * P.step, 0).w)) {
            sum += textureLoad(bg_blur, at, 0) * g.ws[q];
            total += g.ws[q];
        }
    }
    if (total > 0.0) {
        return Up(sum / total, true);
    }
    return Up(vec4f(0.0), false);
}

// A layer's blur from the grid.
fn upsample_layer(x: u32, y: u32, slot: u32) -> vec4f {
    let g = grid(x, y);
    var sum = vec4f(0.0);
    for (var q = 0u; q < 4u; q++) {
        sum += textureLoad(lblur, vec2u(g.xs[q], g.ys[q]), slot, 0) * g.ws[q];
    }
    return sum;
}

struct Composed {
    // sRGB bytes.
    @location(0) picture: vec4f,
    // Depth and object id, the nearest opaque layer's where it's in front.
    @location(1) dz: vec4f,
};

// The background's colour at padded pixel (x, y): blurred from the grid where it's out of focus.
fn background_at(x: u32, y: u32, b: vec4f) -> vec3f {
    if (P.half_blur != 0u) {
        if (radius(b.w) >= 0.75) {
            let u = upsample_bg(x, y, b.w);
            if (u.ok) {
                return u.v.xyz;
            }
            if (enhanced && P.quality > 0.0) { return filter_background(x,y); }
            return filter_edge(x, y);
        }
        return b.xyz;
    }
    if (P.focus != 0u) {
        return filter_background(x, y);
    }
    return b.xyz;
}

fn encode(c: vec3f) -> vec4f {
    let o = round(vec3f(l2s(clamp(c.x, 0.0, 1.0)), l2s(clamp(c.y, 0.0, 1.0)), l2s(clamp(c.z, 0.0, 1.0))) * 255.0) / 255.0;
    return vec4f(o, 1.0);
}

// A scene without layers: the picture alone (depth and IDs are project's, copied out).
@fragment
fn compose_plain(v: Vertex) -> @location(0) vec4f {
    let x = u32(v.pos.x) + P.pad;
    let y = u32(v.pos.y) + P.pad;
    return encode(background_at(x, y, textureLoad(bg, vec2u(x, y), 0)));
}

@fragment
fn compose(v: Vertex) -> Composed {
    let x = u32(v.pos.x) + P.pad;
    let y = u32(v.pos.y) + P.pad;
    let at = vec2u(x, y);
    let half = P.half_blur != 0u;
    let focus = P.focus != 0u;
    var c = background_at(x, y, textureLoad(bg, at, 0));
    let exact = textureLoad(dz, at, 0);
    var z = exact.r;
    var id = exact.g;
    let dv = view_dir(f32(x), f32(y));
    for (var s = 0u; s < P.n_layers; s++) {
        let reach = R.rects[s];
        if (x < reach.x || y < reach.y || x >= reach.z || y >= reach.w) {
            continue;
        }
        let center = textureLoad(lcol, at, s, 0);
        let center_z = textureLoad(lz, at, s, 0).r;
        // A baked ground shadow changes colour, never the ground's ID or AF.
        if (center.a > 0.5 && center_z < z && (S.slots[s].z == 0.0 || !compatible(center_z, z))) {
            z = center_z;
            id = S.slots[s].y;
        }
        let pd = plane_depth(S.slots[s].x, dv.xyz, dv.w);
        var layer_z = pd;
        if (center.a > 0.99 || (S.slots[s].z > 0.0 && center.a > 0.0)) {
            layer_z = center_z;
        }
        var a = center;
        if (half) {
            if (radius(layer_z) >= 0.75) {
                a = upsample_layer(x, y, s);
            }
        } else if (focus) {
            a = filter_foreground(s, x, y, pd);
        }
        c = a.xyz + c * (1.0 - a.w);
    }
    return Composed(encode(c), vec4f(z, id, 0.0, 0.0));
}
