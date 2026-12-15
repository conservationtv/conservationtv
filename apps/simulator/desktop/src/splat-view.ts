import * as THREE from 'three';
import { SparkRenderer, SplatFileType, SplatMesh } from '@sparkjsdev/spark';
import type { Cleanup, Pose, Surroundings, Up, Vec3 } from './view.ts';

// The open scan, drawn here with Spark (World Labs' Gaussian splat renderer for three.js) rather than by the app: the
// fly-through view on the GPU at the window's own size and rate, and a plan from above. The app bakes the camera
// itself (splat.rs in the engine); this follows its world and its settings so the view is the picture it will bake:
//
// - the simulator's world is X right, Y forward, Z up, and the file's own axes are turned into it as the engine turns
//   them (`Up::matrix`): Spark reads positions as they are stored, as the engine does;
// - the view's horizontal field is a camera's widest with the default lens, 70°;
// - gaussians nearer than 0.3 m are left out, and outdoors anything past 100 m is sky;
// - clean-up hides gaussians larger than 0.25 m (light) or 0.08 m (strong);
// - outdoors the sky is the engine's plain sky, paler toward the horizon; indoors it is near-black.

/** The view's horizontal field in degrees. */
export const FOV = 70;
/** The picture's shape: a camera's 16:9. */
export const ASPECT = 16 / 9;
const NEAR_METRES = 0.3;
const SKY_METRES = 100;
const SKY_HORIZON = [0.8, 0.82, 0.84] satisfies Vec3;
const SKY_ZENITH = [0.5, 0.58, 0.7] satisfies Vec3;
const INDOORS = [0.05, 0.05, 0.06] satisfies Vec3;
const PLAN_BACKGROUND = [0.1, 0.1, 0.11] satisfies Vec3;

/** Gaussians larger than this (metres, their largest axis) are hidden. */
export const largest = (cleanup: Cleanup): number =>
  cleanup === 'light' ? 0.25 : cleanup === 'strong' ? 0.08 : Infinity;

/** The rotation taking the file's axes to the simulator's, by rows: the engine's `Up::matrix`. */
const AXES = {
  'y-down': [
    [1, 0, 0],
    [0, 0, 1],
    [0, -1, 0]
  ],
  'y-up': [
    [1, 0, 0],
    [0, 0, -1],
    [0, 1, 0]
  ],
  'z-up': [
    [1, 0, 0],
    [0, 1, 0],
    [0, 0, 1]
  ]
} satisfies Record<Exclude<Up, 'auto'>, number[][]>;

/** Where a pose looks: unit, in the simulator's world. */
export const direction = (yaw: number, pitch: number): Vec3 => {
  const y = (yaw * Math.PI) / 180;
  const p = (pitch * Math.PI) / 180;
  return [Math.sin(y) * Math.cos(p), Math.cos(y) * Math.cos(p), Math.sin(p)];
};

/** The vertical field that gives `FOV` across a 16:9 picture, as three.js wants it. */
const verticalFov = (): number => (2 * Math.atan(Math.tan((FOV * Math.PI) / 360) / ASPECT) * 180) / Math.PI;

const SKY_VERTEX = `
varying vec3 vWorld;
void main() {
  vec4 world = modelMatrix * vec4(position, 1.0);
  vWorld = world.xyz;
  gl_Position = projectionMatrix * viewMatrix * world;
}`;

// The engine's sky: its colours are display-referred, so they are written as they are.
const SKY_FRAGMENT = `
uniform vec3 horizon;
uniform vec3 zenith;
varying vec3 vWorld;
void main() {
  vec3 direction = normalize(vWorld - cameraPosition);
  float up = sqrt(clamp(direction.z, 0.0, 1.0));
  gl_FragColor = vec4(mix(horizon, zenith, up), 1.0);
}`;

/** What the plan needs of every gaussian, in the simulator's world. */
interface Points {
  count: number;
  position: Float32Array;
  size: Float32Array;
  opacity: Float32Array;
  colour: Uint8Array;
}

export class SplatView {
  private readonly renderer: THREE.WebGLRenderer;
  private readonly spark: SparkRenderer;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private readonly sky: THREE.Mesh;
  private mesh: SplatMesh | null = null;
  private points: Points | null = null;
  private cleanup: Cleanup = 'off';
  private frame = 0;
  private disposed = false;

  constructor(canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: false });
    this.renderer.setPixelRatio(window.devicePixelRatio);
    this.spark = new SparkRenderer({ renderer: this.renderer, onDirty: () => this.invalidate() });
    this.scene.add(this.spark);
    this.camera = new THREE.PerspectiveCamera(verticalFov(), ASPECT, NEAR_METRES, SKY_METRES);
    this.camera.up.set(0, 0, 1);
    // A sphere round the view, drawn first, that the splat is drawn over; inside the far plane.
    this.sky = new THREE.Mesh(
      new THREE.SphereGeometry(SKY_METRES * 0.5, 32, 16),
      new THREE.ShaderMaterial({
        vertexShader: SKY_VERTEX,
        fragmentShader: SKY_FRAGMENT,
        uniforms: {
          horizon: { value: new THREE.Vector3(...SKY_HORIZON) },
          zenith: { value: new THREE.Vector3(...SKY_ZENITH) }
        },
        side: THREE.BackSide,
        depthWrite: false,
        depthTest: false
      })
    );
    this.sky.renderOrder = -1;
    this.sky.frustumCulled = false;
    this.scene.add(this.sky);
    this.setSurroundings('outdoors');
  }

  /** Loads the scan from `url`, its file's axes turned into the simulator's. */
  async load(url: string, file: string, axes: Exclude<Up, 'auto'>): Promise<void> {
    const mesh = new SplatMesh({
      url,
      fileType: file.toLowerCase().endsWith('.ply') ? SplatFileType.PLY : SplatFileType.SPZ,
      // Clean-up edits the splats themselves, which a level-of-detail tree wouldn't follow.
      lod: false
    });
    const rows = AXES[axes];
    mesh.matrixAutoUpdate = false;
    const [a, b, c] = rows;
    mesh.matrix.set(a[0], a[1], a[2], 0, b[0], b[1], b[2], 0, c[0], c[1], c[2], 0, 0, 0, 0, 1);
    mesh.matrixWorldNeedsUpdate = true;
    await mesh.initialized;
    if (this.disposed) {
      mesh.dispose();
      return;
    }
    this.mesh?.removeFromParent();
    this.mesh?.dispose();
    this.mesh = mesh;
    this.points = this.read(mesh, rows);
    this.scene.add(mesh);
    this.applyCleanup();
    this.invalidate();
  }

  /** Every gaussian's position, size, opacity and colour, for the plan and clean-up. */
  private read(mesh: SplatMesh, rows: number[][]): Points {
    const count = mesh.packedSplats?.numSplats ?? 0;
    const points: Points = {
      count,
      position: new Float32Array(count * 3),
      size: new Float32Array(count),
      opacity: new Float32Array(count),
      colour: new Uint8Array(count * 3)
    };
    mesh.forEachSplat((i, centre, scales, _quaternion, opacity, colour) => {
      const p = [centre.x, centre.y, centre.z];
      for (let axis = 0; axis < 3; axis += 1) {
        const row = rows[axis];
        points.position[i * 3 + axis] = row[0] * p[0] + row[1] * p[1] + row[2] * p[2];
      }
      points.size[i] = Math.max(scales.x, scales.y, scales.z);
      points.opacity[i] = opacity;
      points.colour[i * 3] = Math.round(THREE.MathUtils.clamp(colour.r, 0, 1) * 255);
      points.colour[i * 3 + 1] = Math.round(THREE.MathUtils.clamp(colour.g, 0, 1) * 255);
      points.colour[i * 3 + 2] = Math.round(THREE.MathUtils.clamp(colour.b, 0, 1) * 255);
    });
    return points;
  }

  /** Hides the gaussians clean-up leaves out, and shows the rest as loaded. */
  setCleanup(cleanup: Cleanup): void {
    if (cleanup === this.cleanup) return;
    this.cleanup = cleanup;
    this.applyCleanup();
  }

  // Each loaded gaussian whose opacity isn't what clean-up wants (none for one too large, else its own) is set to it;
  // the view is drawn again only if one was.
  private applyCleanup(): void {
    const { mesh, points } = this;
    const packed = mesh?.packedSplats;
    if (mesh === null || points === null || packed === undefined) return;
    const limit = largest(this.cleanup);
    let changed = false;
    packed.forEachSplat((i, centre, scales, quaternion, opacity, colour) => {
      const wanted = points.size[i] > limit ? 0 : points.opacity[i];
      if (Math.abs(opacity - wanted) > 1 / 512) {
        packed.setSplat(i, centre, scales, quaternion, wanted, colour);
        changed = true;
      }
    });
    if (changed) {
      packed.needsUpdate = true;
      mesh.updateVersion();
      this.invalidate();
    }
  }

  setSurroundings(surroundings: Surroundings): void {
    const outdoors = surroundings === 'outdoors';
    this.sky.visible = outdoors;
    this.scene.background = outdoors ? null : new THREE.Color().setRGB(...INDOORS, THREE.SRGBColorSpace);
    // Outdoors, past this is sky; indoors the room goes on.
    this.camera.far = outdoors ? SKY_METRES : SKY_METRES * 10;
    this.camera.updateProjectionMatrix();
    this.invalidate();
  }

  setPose(pose: Pose): void {
    const [x, y, z] = pose.position;
    const [dx, dy, dz] = direction(pose.yaw, pose.pitch);
    this.camera.position.set(x, y, z);
    this.camera.lookAt(x + dx, y + dy, z + dz);
    this.sky.position.set(x, y, z);
    this.invalidate();
  }

  /** Matches the canvas's drawing buffer to its size on screen. */
  resize(width: number, height: number): void {
    this.renderer.setSize(width, height, false);
    this.invalidate();
  }

  /** Draws on the next frame, once however often it is asked. */
  invalidate(): void {
    if (this.frame !== 0 || this.disposed) return;
    this.frame = requestAnimationFrame(() => {
      this.frame = 0;
      this.renderer.render(this.scene, this.camera);
    });
  }

  /**
   * The scan from above, north (+Y) up, into `canvas`: per pixel, the highest gaussian below `ceiling` (so a room's
   * plan is its floor and furniture, not its ceiling), leaving out what clean-up does and always the largest blobs.
   */
  drawPlan(canvas: HTMLCanvasElement, centre: [number, number], metres: number, ceiling: number): void {
    const { points } = this;
    const context = canvas.getContext('2d');
    if (points === null || context === null) return;
    const plan = blankPlan(context, canvas.width);
    const limit = Math.min(largest(this.cleanup), largest('light'));
    const scale = plan.side / metres;
    const left = centre[0] - metres / 2;
    const far = centre[1] + metres / 2;
    // A gaussian covers a pixel or two at this scale; two by two keeps a sparse scan from looking like dust.
    const reach = Math.max(1, Math.round(plan.side / 400));
    for (let i = 0; i < points.count; i += 1) {
      if (offPlan(points, i, ceiling, limit)) continue;
      const px = Math.floor((points.position[i * 3] - left) * scale);
      const py = Math.floor((far - points.position[i * 3 + 1]) * scale);
      for (let oy = 0; oy < reach; oy += 1) {
        for (let ox = 0; ox < reach; ox += 1) plot(plan, points, i, px + ox, py + oy);
      }
    }
    context.putImageData(plan.image, 0, 0);
  }

  get loaded(): boolean {
    return this.points !== null;
  }

  dispose(): void {
    this.disposed = true;
    if (this.frame !== 0) cancelAnimationFrame(this.frame);
    this.mesh?.dispose();
    this.spark.dispose();
    this.renderer.dispose();
  }
}

/** A plan being drawn: its pixels, and the height of the gaussian each shows so far. */
interface Plan {
  side: number;
  image: ImageData;
  top: Float32Array;
}

/** A square plan `side` pixels across, all background, showing nothing yet. */
const blankPlan = (context: CanvasRenderingContext2D, side: number): Plan => {
  const image = context.createImageData(side, side);
  const [r0, g0, b0] = PLAN_BACKGROUND.map(c => Math.round(c * 255));
  for (let i = 0; i < side * side; i += 1) {
    image.data.set([r0, g0, b0, 255], i * 4);
  }
  return { side, image, top: new Float32Array(side * side).fill(-Infinity) };
};

/** Whether the plan leaves gaussian `i` out: above the ceiling, larger than `limit`, or too faint to see. */
const offPlan = (points: Points, i: number, ceiling: number, limit: number): boolean =>
  points.position[i * 3 + 2] > ceiling || points.size[i] > limit || points.opacity[i] < 0.2;

// Pixel (x, y) takes gaussian `i`'s colour if it is on the plan and the gaussian is higher than what the pixel shows
// so far: from above, the highest wins.
const plot = (plan: Plan, points: Points, i: number, x: number, y: number): void => {
  const { side, image, top } = plan;
  if (x < 0 || y < 0 || x >= side || y >= side) return;
  const z = points.position[i * 3 + 2];
  const pixel = y * side + x;
  if (z <= top[pixel]) return;
  top[pixel] = z;
  image.data[pixel * 4] = points.colour[i * 3];
  image.data[pixel * 4 + 1] = points.colour[i * 3 + 1];
  image.data[pixel * 4 + 2] = points.colour[i * 3 + 2];
};
