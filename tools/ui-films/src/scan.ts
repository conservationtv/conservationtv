/* oxlint-disable complexity, house/require-complexity-comment -- it lays out a place, one thing after another; what each is, is said above it. */
import type { Info, Vec3 } from '../../../apps/simulator/desktop/src/view.ts';

// A made-up scan for the simulator's scan editor: an otter holt behind its fence, scattered as the coloured blobs
// (Gaussian splats) a phone's scan of a real place is made of. In metres, X right, Y forward and Z up.

interface Splat {
  at: Vec3;
  /** Its reach each way. */
  size: Vec3;
  colour: Vec3;
  opacity?: number;
}

/** The same numbers every time, so a film made again is the same film. */
function chance(seed: number) {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function holt(): Splat[] {
  const random = chance(7);
  const between = (low: number, high: number) => low + (high - low) * random();
  const splats: Splat[] = [];
  const shade = ([r, g, b]: Vec3, by: number): Vec3 => {
    const k = 1 + between(-by, by);
    return [r * k, g * k, b * k];
  };
  const pond = (x: number, y: number) => ((x - 1.6) / 2.1) ** 2 + ((y - 1.1) / 1.4) ** 2 + 0.06 * Math.sin(5 * x);
  const rise = (x: number, y: number) => 0.09 * Math.sin(x * 0.9) * Math.cos(y * 0.8);

  // The ground, by how far each point is from the pond's middle and the path's: the pond and its stony edge, then the
  // worn path, and grass everywhere else.
  for (let i = 0; i < 52_000; i++) {
    const [x, y] = [between(-5, 5), between(-4, 4)];
    const wet = pond(x, y);
    const path = Math.abs(y + 1.9 - 0.5 * Math.sin(x * 0.7)) < 0.45;
    if (wet < 1) {
      const deep = 1 - wet;
      const glint = random() < 0.05 ? 0.25 : 0;
      const colour: Vec3 = [0.2 - 0.08 * deep + glint, 0.36 - 0.08 * deep + glint, 0.38 - 0.02 * deep + glint];
      splats.push({ at: [x, y, -0.08], size: [0.05, 0.05, 0.006], colour: shade(colour, 0.08) });
    } else if (wet < 1.22) {
      const grey = between(0.42, 0.66);
      splats.push({
        at: [x, y, rise(x, y) + between(0, 0.1)],
        size: [0.05, 0.05, 0.035],
        colour: [grey, grey, grey * 0.94]
      });
    } else if (path) {
      splats.push({ at: [x, y, rise(x, y)], size: [0.045, 0.045, 0.01], colour: shade([0.6, 0.5, 0.37], 0.14) });
    } else {
      const patch = 0.5 + 0.5 * Math.sin(x * 1.7 + 2 * Math.cos(y * 1.3));
      const colour: Vec3 = [0.36 + 0.08 * patch, 0.42 + 0.05 * patch, 0.26 + 0.03 * patch];
      splats.push({
        at: [x, y, rise(x, y) + between(0, 0.05)],
        size: [0.032, 0.032, 0.03],
        colour: shade(colour, 0.22)
      });
    }
  }
  // A fence of upright boards round it, each its own brown.
  // The boards run along one side of it; each has a dark gap before the next.
  const boards = (from: Vec3, along: 0 | 1, length: number) => {
    for (let i = 0; i < length * 1500; i++) {
      const [on, z] = [between(0, length), between(0, 1.75)];
      const board = Math.floor(on / 0.16);
      const gap = on / 0.16 - board < 0.09;
      const tone = 0.78 + 0.22 * Math.abs(Math.sin(board * 12.9898));
      const colour = shade([0.55 * tone, 0.41 * tone, 0.27 * tone], gap ? 0.02 : 0.09);
      const at: Vec3 = along === 0 ? [from[0] + on, from[1], z] : [from[0], from[1] + on, z];
      const size: Vec3 = along === 0 ? [0.018, 0.014, 0.045] : [0.014, 0.018, 0.045];
      splats.push({ at, size, colour: gap ? [0.16, 0.12, 0.09] : colour });
    }
  };
  boards([-5, 4, 0], 0, 10);
  boards([-5, -4, 0], 1, 8);
  boards([5, -4, 0], 1, 8);
  boards([-5, -4, 0], 0, 10);
  // The holt itself: a low stone den with a turf roof and a dark way in.
  for (let i = 0; i < 9_000; i++) {
    const turn = between(0, Math.PI * 2);
    const z = between(0, 0.95);
    const reach = 1.15 - 0.12 * z;
    const [x, y] = [-2.7 + reach * Math.cos(turn), 1.9 + reach * 0.8 * Math.sin(turn)];
    const door = Math.hypot((turn - 4.95) * 1.1, z - 0.2) < 0.36;
    const stone = Math.sin(Math.floor(turn * 7) * 7.3 + Math.floor(z * 6) * 3.1) * 0.08;
    const grey: Vec3 = [0.56 + stone, 0.53 + stone, 0.47 + stone];
    splats.push({ at: [x, y, z], size: [0.035, 0.035, 0.035], colour: door ? [0.05, 0.045, 0.04] : shade(grey, 0.08) });
  }
  for (let i = 0; i < 7_000; i++) {
    const [turn, out] = [between(0, Math.PI * 2), Math.sqrt(random())];
    const at: Vec3 = [
      -2.7 + 1.22 * out * Math.cos(turn),
      1.9 + 1.0 * out * Math.sin(turn),
      1.22 - 0.3 * out * out + between(0, 0.05)
    ];
    splats.push({ at, size: [0.035, 0.035, 0.03], colour: shade([0.39, 0.45, 0.28], 0.25) });
  }
  // Logs to climb on: a point round each, a pale end.
  const log = ([x0, y0, z0]: Vec3, [x1, y1, z1]: Vec3, thick: number) => {
    const angle = Math.atan2(y1 - y0, x1 - x0);
    for (let i = 0; i < 3_200; i++) {
      const [on, turn] = [random(), between(0, Math.PI * 2)];
      const end = i % 12 === 0;
      const out = thick * (end ? Math.sqrt(random()) : 1) * Math.cos(turn);
      const t = end ? (i % 24 === 0 ? 0 : 1) : on;
      const at: Vec3 = [
        x0 + (x1 - x0) * t - Math.sin(angle) * out,
        y0 + (y1 - y0) * t + Math.cos(angle) * out,
        z0 + (z1 - z0) * t + thick * Math.sin(turn)
      ];
      const colour: Vec3 = end ? [0.76, 0.62, 0.42] : [0.36, 0.26, 0.18];
      splats.push({ at, size: [0.024, 0.024, 0.024], colour: shade(colour, 0.25) });
    }
  };
  log([-0.6, 0.1, 0.16], [0.7, 2.3, 0.22], 0.14);
  log([3.0, 2.3, 0.14], [4.2, 0.4, 0.5], 0.12);
  // Reeds at the water, and bushes in the corners.
  for (let clump = 0; clump < 60; clump++) {
    const turn = between(-0.6, 2.4);
    const [x, y] = [1.6 + 2.15 * Math.cos(turn), 1.1 + 1.45 * Math.sin(turn)];
    for (let stem = 0; stem < 9; stem++) {
      const [lean, dx, dy, tall] = [
        between(-0.16, 0.16),
        between(-0.12, 0.12),
        between(-0.12, 0.12),
        between(0.6, 1.15)
      ];
      const colour = shade([0.48, 0.51, 0.31], 0.22);
      for (let k = 0; k < 12; k++) {
        const up = k / 11;
        const head = up > 0.86;
        splats.push({
          at: [x + dx + lean * up, y + dy, up * tall],
          size: [0.012, 0.012, 0.055],
          colour: head ? [0.4, 0.25, 0.13] : colour
        });
      }
    }
  }
  const bush = (x: number, y: number, z: number, wide: number, leaf: Vec3) => {
    for (let i = 0; i < 5_200; i++) {
      const [a, b] = [between(0, Math.PI * 2), Math.acos(between(-1, 1))];
      const out = wide * (0.72 + 0.28 * random()) * (1 + 0.14 * Math.sin(a * 5) * Math.sin(b * 6));
      const at: Vec3 = [
        x + out * Math.sin(b) * Math.cos(a),
        y + out * Math.sin(b) * Math.sin(a),
        z + out * 0.85 * Math.cos(b)
      ];
      const lit = 0.72 + 0.42 * Math.max(0, Math.cos(b));
      const colour: Vec3 = [leaf[0] * lit, leaf[1] * lit, leaf[2] * lit];
      splats.push({ at, size: [0.034, 0.034, 0.026], colour: shade(colour, 0.24) });
    }
  };
  bush(-4.1, -3.1, 0.55, 0.75, [0.31, 0.39, 0.25]);
  bush(4.1, 3.2, 0.6, 0.8, [0.34, 0.42, 0.26]);
  bush(-0.6, 3.4, 0.45, 0.55, [0.38, 0.43, 0.28]);
  // A birch, its crown over the fence.
  log([3.6, -2.7, 0], [3.65, -2.65, 2.6], 0.09);
  bush(3.6, -2.7, 2.9, 1.05, [0.44, 0.49, 0.3]);
  // And what a phone's scan leaves hanging in the air, large and soft: clean-up's to hide.
  for (let i = 0; i < 46; i++) {
    const large = i < 20;
    const wide = large ? between(0.28, 0.5) : between(0.1, 0.2);
    const grey = between(0.62, 0.8);
    splats.push({
      at: [between(-4, 4), between(-0.5, 3.4), between(0.9, 2.3)],
      size: [wide, wide * 0.8, wide * 0.6],
      colour: [grey, grey * 1.01, grey * 0.98],
      opacity: large ? 0.42 : 0.5
    });
  }
  return splats;
}

/** What the app would measure of it. */
export const SCAN_INFO: Info = { lo: [-5, -4, 0], hi: [5, 4, 2.4], floor: 0, centre: [-0.3, -2.3, 0.8], roofed: false };

/** The scan as a file: a splat `.ply`, whose axes are Y down and Z forward. */
export function scanFile(): Buffer {
  const splats = holt();
  const fields = ['x', 'y', 'z', 'f_dc_0', 'f_dc_1', 'f_dc_2', 'opacity', 'scale_0', 'scale_1', 'scale_2'];
  const turns = ['rot_0', 'rot_1', 'rot_2', 'rot_3'];
  const head = [
    'ply',
    'format binary_little_endian 1.0',
    `element vertex ${splats.length}`,
    ...[...fields, ...turns].map(field => `property float ${field}`),
    'end_header\n'
  ].join('\n');
  const rows = new Float32Array(splats.length * 14);
  for (const [i, { at, size, colour, opacity = 0.97 }] of splats.entries()) {
    const [x, y, z] = at;
    const [across, along, up] = size;
    // Colours are kept as the first of a splat's harmonics.
    const shades = colour.map(shade => (Math.min(1, Math.max(0, shade)) - 0.5) / 0.28209479);
    const scales = [across, up, along].map(Math.log);
    rows.set([x, -z, y, ...shades, Math.log(opacity / (1 - opacity)), ...scales, 1, 0, 0, 0], i * 14);
  }
  return Buffer.concat([Buffer.from(head, 'latin1'), Buffer.from(rows.buffer)]);
}
