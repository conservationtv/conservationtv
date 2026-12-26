/* oxlint-disable house/require-complexity-comment, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-returns, anti-slop/no-known-value-widening, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-object-parameters --
   `pretend` stands in for the whole of the app behind the window: a table of its commands, each with its own arguments
   and answer, which commands.ts and the app's own tests hold to their types. */
import { readFileSync } from 'node:fs';
import type { Frame, Page } from 'playwright';
import { originOf } from './apps.ts';
import { SCAN_INFO, scanFile } from './scan.ts';
import { loadFonts } from './studio.ts';
import { startOn } from './tauri.ts';
import type { CameraView, Pose, SessionView, View } from '../../../apps/simulator/desktop/src/view.ts';

// The simulator's window, with a stand-in for its app: made-up cameras, and commands that do to them what the app
// does (apps/simulator/desktop/src-tauri/src), as long as it takes.

const read = (path: string) => readFileSync(new URL(`../../../apps/simulator/${path}`, import.meta.url), 'utf8');

const PICTURE = read('desktop/src/browser-picture.svg');

/** The app's own camera models, by what it calls them. */
const MODELS: Record<string, Model> = Object.fromEntries(
  ['default', 'outdoor-ptz', 'mini-ptz-close-focus', 'wall-mount-ptz', 'fixed'].map(id => [
    id,
    // SAFETY: each is a file of the simulator's in one shape, of which this needs the name.
    JSON.parse(read(`models/${id}.json`)) as Model
  ])
);

interface Model {
  name: string;
  [field: string]: unknown;
}

/** The stand-in picture the simulator's own browser preview uses, turned `pan` across and `wide` of its 480: in colour or, as a night-mode camera sees, in grey, `lit` or not. */
export function picture({ day = true, lit = true, pan = 0, wide = 420 }): string {
  const high = (wide * 9) / 16;
  const turned = PICTURE.replace(
    'viewBox="0 0 480 270"',
    `viewBox="${(480 - wide) / 2 + pan} ${(270 - high) / 2} ${wide} ${high}"`
  );
  if (day) return turned;
  const light = lit ? 0.62 : 0.16;
  return turned.replaceAll(/#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/gu, (_, r: string, g: string, b: string) => {
    const grey = Math.round((0.35 * parseInt(r, 16) + 0.5 * parseInt(g, 16) + 0.15 * parseInt(b, 16)) * light)
      .toString(16)
      .padStart(2, '0');
    return `#${grey}${grey}${grey}`;
  });
}

const urls = (id: number, address: string) => ({
  rtsp: `rtsp://${address}:${18554 + id}/axis-media/media.amp`,
  mjpeg: `http://${address}:${8080 + id}/axis-cgi/mjpg/video.cgi`,
  snapshot: `http://${address}:${8080 + id}/axis-cgi/jpg/image.cgi`,
  ptz: `http://${address}:${8080 + id}/axis-cgi/com/ptz.cgi`
});

export const simulatorCamera = (
  id: number,
  title: string,
  folder: string,
  change: Partial<CameraView> = {}
): CameraView => ({
  id,
  title,
  folder,
  status: 'running',
  error: null,
  snapshot: `/film/day-${id}.svg`,
  urls: urls(id, '127.0.0.1'),
  model: { name: 'Default PTZ', about: '70–3.2° · 360° pan at 90°/s · tilt -89…89°' },
  video: {
    width: 1280,
    height: 720,
    fps: 30,
    threads: 2,
    quality: null,
    profiles: [
      { name: 'stream', description: '', parameters: 'videocodec=h264&resolution=1280x720&fps=30' },
      { name: 'hq', description: '', parameters: 'videocodec=h264&resolution=1280x720&fps=30' },
      { name: 'lq', description: '', parameters: 'videocodec=h264&resolution=640x360&fps=15' }
    ],
    output: '1280×720 · 30 fps',
    about: 'Auto quality · profiles stream, hq, lq'
  },
  audio: null,
  daynight: { light: 1, irCutFilter: 'auto', irLight: true, day: true, mode: 'Day mode · colour' },
  highlights: true,
  discovery: null,
  scan: null,
  ...change
});

export const FOX = simulatorCamera(0, 'Fox woodland habitat · 16 × 24 m', '~/scenes/fox');
export const SERVAL = simulatorCamera(1, 'Serval woodland habitat', '~/scenes/serval');
export const MACAW = simulatorCamera(2, 'Macaw garden aviary', '~/scenes/macaw');

const HOLT = { dir: '/scans/holt', name: 'Otter holt' };

/** The made-up scan, as the app has it once it is open and measured, with some cameras made in it. */
export const session = (cameras: SessionView['cameras'] = []): SessionView => ({
  ...HOLT,
  file: '/film/scan.ply',
  up: 'auto',
  axes: 'y-down',
  info: SCAN_INFO,
  error: null,
  baking: null,
  made: null,
  cameras,
  nextCameraName: `${HOLT.name} · camera ${cameras.length + 1}`
});

/** A camera made in the scan, as the camera list and the scan each have it. */
export const PLACED: SessionView['cameras'][number] = {
  id: 100,
  title: 'Otter holt · camera 1',
  pose: { position: [3.4, -1.2, 1.9], yaw: -62, pitch: -16 },
  surroundings: 'outdoors',
  cleanup: 'off',
  faceSize: 2048
};
export const IN_SCAN = simulatorCamera(100, PLACED.title, '~/scans/holt/cameras/camera-1', {
  scan: HOLT,
  snapshot: '/film/scan-100.jpg'
});

/** What the simulator's window opens on, and what its app will answer. */
export interface World extends Partial<View> {
  /** What each picker answers with, in turn: the system's own window, which no film shows. */
  picks?: string[];
  /** The cameras each import adds, by the path picked or dropped. */
  imports?: Record<string, CameraView[]>;
  /** The editor's models, most as the app has them. */
  models?: Listed[];
  /** What the first camera is: its model, and any changes of its own. */
  modelId?: string;
  own?: Record<string, unknown>;
  /** Milliseconds a camera takes to start. */
  starting?: number;
  /** The scan imported or opened, once its file is there and it is measured. */
  session?: SessionView;
}

/** One of the editor's models: as the app has it, but for what is said here. */
interface Listed {
  id: string;
  userFile?: boolean;
  builtIn?: boolean;
  cameras?: number;
  model?: Partial<Model>;
}

interface Kept extends Required<Listed> {
  name: string;
  model: Model;
}

/** The model a camera is, and whether the editor opens on it or on the camera's own changes. */
interface Chosen {
  modelId: string;
  scope: string;
}

interface Standing {
  view: View;
  world: World;
  models: Kept[];
}

interface ScanRenderer {
  setPixelRatio: (ratio: number) => void;
  render: (scene: object, camera: object) => void;
  readRenderTargetPixels: (...read: unknown[]) => void;
  readRenderTargetPixelsAsync: (...read: unknown[]) => Promise<unknown>;
}

interface ScanSorter {
  sorting: boolean;
  readPause: number;
}

interface ScanViewClass {
  new (canvas: HTMLCanvasElement): ScanView;
  prototype: ScanView;
}

/** What splat-view.ts has, as a page imports it. */
interface ScanModule {
  SplatView: ScanViewClass;
}

/** What the film needs of the app's view of a scan (splat-view.ts), some of which it keeps to itself. */
interface ScanView {
  renderer: ScanRenderer;
  spark: ScanSorter;
  scene: object;
  camera: object;
  mesh: object | null;
  frame: number;
  disposed: boolean;
  load: (...file: unknown[]) => Promise<void>;
  resize: (width: number, height: number) => void;
  setPose: (pose: Pose) => void;
  dispose: () => void;
  invalidate: () => void;
}

declare global {
  /** How many scans are being loaded. */
  var filmScans: number | undefined;
  /** Changes the made-up app's view as the film says, as if by itself. */
  var filmChange: (change: (view: View) => void) => void;
}

/** Runs in the page: answers the window's commands. */
function pretend({ view, world, models }: Standing) {
  const starting = world.starting ?? 600;
  const later = (ms: number, change: () => void) => setTimeout(change, ms);
  const show = () => globalThis.filmSetView(structuredClone(view) as never);
  globalThis.filmChange = change => {
    change(view);
    show();
  };
  const picks = [...(world.picks ?? [])];
  const labels = { auto: 'Auto', performance: 'Performance', balanced: 'Balanced', high: 'High', ultra: 'Ultra' };
  const restart = (camera: CameraView) => {
    if (camera.status === 'disabled') return;
    camera.status = 'loading';
    later(starting + 250 * view.cameras.indexOf(camera), () => {
      if (camera.status === 'loading') camera.status = 'running';
      show();
    });
  };
  /** The mode its light and filter put a camera in, and the picture that gives. */
  const see = (camera: CameraView) => {
    const now = camera.daynight;
    now.day = now.irCutFilter === 'auto' ? now.light >= 0.3 : now.irCutFilter === 'on';
    now.mode = now.day ? 'Day mode · colour' : now.irLight ? 'Night mode · IR lit' : 'Night mode · no IR';
    camera.snapshot = `/film/${now.day ? 'day' : now.irLight ? 'night' : 'dark'}-${camera.id}.svg`;
  };
  const about = (camera: CameraView) => {
    const { video } = camera;
    video.output = `${video.width}×${video.height} · ${video.fps} fps${video.threads === 2 ? '' : ` · ${video.threads} render threads`}`;
    const quality = `${labels[video.quality ?? view.quality]} quality${video.quality === null ? '' : ', its own'}`;
    video.about = `${quality} · profiles ${video.profiles.map(({ name }) => name).join(', ')}`;
  };
  let changedModel: Chosen = {
    modelId: world.modelId ?? 'default',
    scope: world.own ? 'camera' : 'model'
  };
  let frames = 0;
  const optics = {
    wide_fov_degrees: 70,
    tele_fov_degrees: 3.2,
    min_focus_m: 0.5,
    max_focus_m: 1000,
    defocus_scale: 1
  };
  const measured = world.session;
  const openScan = (over = false) => {
    if (!measured?.info) return;
    const { lo, hi, floor } = measured.info;
    // Stood on its head, it is turned about X, and its floor is what was its top.
    const info = over
      ? { ...measured.info, lo: [lo[0], -hi[1], -hi[2]], hi: [hi[0], -lo[1], -floor], floor: -hi[2] }
      : measured.info;
    view.scan = structuredClone({ ...measured, file: null, info: null });
    later(250, () => {
      if (view.scan) view.scan.file = measured.file;
      show();
    });
    later(900, () => {
      if (view.scan) view.scan.info = info as SessionView['info'];
      show();
    });
  };
  const nextName = () => {
    if (view.scan) view.scan.nextCameraName = `${view.scan.name} · camera ${view.scan.cameras.length + 1}`;
  };

  // oxlint-disable-next-line typescript/no-explicit-any -- each command's own arguments, as commands.ts types them
  const answers: Record<string, (args: any) => unknown> = {
    'plugin:dialog|open': () => picks.shift() ?? null,
    import_paths: ({ paths }) => {
      const [path] = paths;
      const found = world.imports?.[path];
      if (/\.(ply|spz)$/u.test(path)) openScan();
      else if (!found) view.notice = `Already added: ${path}`;
      else
        for (const camera of structuredClone(found)) {
          view.cameras.push(camera);
          restart(camera);
        }
    },
    dismiss_notice: () => (view.notice = null),
    set_share: ({ share }) => {
      view.share = share;
      view.address = share ? '192.168.4.20' : '127.0.0.1';
      for (const camera of view.cameras) {
        for (const [name, url] of Object.entries(camera.urls))
          Object.assign(camera.urls, { [name]: url.replace(/\/\/[\d.]+:/u, `//${view.address}:`) });
        camera.discovery = share ? `AXIS SIM-PTZ - ACCC8E0000${String(10 + camera.id)}` : null;
        restart(camera);
      }
    },
    set_quality: ({ quality }) => {
      view.quality = quality;
      for (const camera of view.cameras)
        if (camera.video.quality === null) {
          about(camera);
          restart(camera);
        }
    },
    default_profiles: ({ width, height, fps }) => {
      const half = (size: number) => Math.round(size / 4) * 2;
      const whole = `videocodec=h264&resolution=${width}x${height}&fps=${fps}`;
      return [
        { name: 'stream', description: '', parameters: whole },
        { name: 'hq', description: '', parameters: whole },
        { name: 'lq', description: '', parameters: `videocodec=h264&resolution=${half(width)}x${half(height)}&fps=15` }
      ];
    },
    render_stats: () => {
      frames += 1;
      return {
        renderer: 'Apple M4 (Metal)',
        quality: 'balanced',
        width: 1280,
        height: 720,
        frameMs: 7.4 + 1.3 * Math.sin(frames * 2.3),
        budgetMs: 33.3,
        detailWidth: 2048
      };
    },
    camera_editor: () => ({
      models: models.map(({ id, name, builtIn, userFile, cameras }) => ({ id, name, builtIn, userFile, cameras })),
      ...changedModel,
      sceneOptics: optics
    }),
    model_draft: ({ modelId, scope }) => {
      const base = models.find(({ id }) => id === modelId)!.model;
      return { base, draft: scope === 'camera' ? { ...base, ...world.own } : base };
    },
    remove_model: ({ modelId }) => {
      const found = models.find(({ id }) => id === modelId)!;
      if (found.builtIn) found.userFile = false;
      else {
        models.splice(models.indexOf(found), 1);
        models[0].cameras += found.cameras;
      }
      changedModel = { modelId: found.builtIn ? modelId : 'default', scope: 'model' };
      return changedModel.modelId;
    },
    open_scan: () => openScan(),
    close_scan: () => (view.scan = null),
    remove_scan: ({ dir }) => {
      view.scans = view.scans.filter(scan => scan.dir !== dir);
      view.cameras = view.cameras.filter(camera => camera.scan?.dir !== dir);
    },
    rename_scan: ({ name }) => {
      if (view.scan) view.scan.name = name;
      nextName();
    },
    set_scan_up: ({ up }) => {
      openScan(up === 'y-up');
      if (view.scan) view.scan.up = up;
      if (view.scan && up !== 'auto') view.scan.axes = up;
    },
    make_camera: ({ request }) => {
      const { scan } = view;
      if (!scan) return;
      scan.baking = 0;
      const face = () => {
        scan.baking = (scan.baking ?? 0) + 1;
        if (scan.baking < 6) {
          later(260, face);
        } else {
          scan.baking = null;
          const id = request.camera ?? 100 + scan.cameras.length;
          const { name: title, pose, surroundings, cleanup, faceSize } = request;
          const placed = { id, title, pose, surroundings, cleanup, faceSize };
          const at = scan.cameras.findIndex(camera => camera.id === id);
          if (at < 0) scan.cameras.push(placed);
          else scan.cameras[at] = placed;
          if (at < 0)
            view.cameras.push({
              ...structuredClone(view.cameras[0]),
              id,
              title,
              scan: { dir: scan.dir, name: scan.name }
            });
          const text =
            at < 0
              ? `Made ${title}. It's running in the camera list.`
              : `Moved ${title}. It has restarted with its new view.`;
          scan.made = { text, camera: id, moved: at >= 0, serial: (scan.made?.serial ?? 0) + 1 };
          nextName();
        }
        show();
      };
      later(260, face);
    },
    remove_camera: ({ id }) => {
      view.cameras = view.cameras.filter(camera => camera.id !== id);
      if (view.scan) view.scan.cameras = view.scan.cameras.filter(camera => camera.id !== id);
      nextName();
    }
  };
  /** The commands that change one camera. */
  // oxlint-disable-next-line typescript/no-explicit-any -- as above
  const changes: Record<string, (camera: CameraView, args: any) => void> = {
    set_light: (camera, { light }) => {
      camera.daynight.light = light;
      see(camera);
    },
    set_ir_cut_filter: (camera, { filter }) => {
      camera.daynight.irCutFilter = filter;
      see(camera);
    },
    set_ir_light: (camera, { on }) => {
      camera.daynight.irLight = on;
      see(camera);
    },
    set_highlights: (camera, { on }) => (camera.highlights = on),
    set_camera_enabled: (camera, { enabled }) => {
      camera.status = enabled ? 'loading' : 'disabled';
      if (enabled) restart(camera);
    },
    set_audio: (camera, { audio }) => {
      camera.audio = audio === null ? null : audio.split('/').at(-1);
      restart(camera);
    },
    save_video: (camera, { video }) => {
      camera.video = { ...camera.video, ...video };
      about(camera);
      restart(camera);
    },
    save_camera_model: (camera, { modelId, draft }) => {
      const named = models.find(({ id }) => id === modelId)!;
      const lens = draft.lens ?? optics;
      const reach = draft.pan?.continuous === false ? draft.pan.max_degrees - draft.pan.min_degrees : 360;
      camera.model = {
        name: named.name,
        about:
          draft.ptz === false
            ? `${lens.wide_fov_degrees}° · fixed`
            : `${lens.wide_fov_degrees}–${lens.tele_fov_degrees}° · ${reach}° pan at ${draft.pan.max_speed_dps}°/s · tilt ${draft.tilt.min_degrees}…${draft.tilt.max_degrees}°`
      };
      restart(camera);
    }
  };
  /** Those that take the app a moment, which their button shows. */
  const slow = new Set(['save_video', 'save_camera_model']);
  globalThis.filmInvoke = async (command, args) => {
    if (slow.has(command)) await new Promise(resolve => setTimeout(resolve, 550));
    const camera = view.cameras.find(({ id }) => id === args.id);
    const answer = changes[command] && camera ? changes[command](camera, args) : answers[command]?.(args);
    if (/^(default_profiles|render_stats|camera_editor|model_draft|plugin)/u.test(command)) return answer as never;
    setTimeout(show);
    return command === 'remove_model' ? (answer as never) : null;
  };
}

/**
 * Runs in the page: has the film's frames wait for the scan to be drawn from where the view is. The app draws it a frame
 * after the view moves, and then as its blobs are put in order by a worker, whenever that is done.
 */
async function watchScans(path: string) {
  // SAFETY: the path is splat-view.ts's own, as the dev server has it: the same one the window draws with.
  const { SplatView } = (await import(path)) as ScanModule;
  const { load, invalidate, resize } = SplatView.prototype;
  let view: ScanView | null = null;
  globalThis.filmScans = 0;
  // The one last drawn is the one there is; what it reads back is had at once, as waiting for it needs the page's clock.
  const watch = (drawn: ScanView) => {
    if (view === drawn) return;
    const { renderer, spark } = drawn;
    spark.readPause = 0;
    renderer.readRenderTargetPixelsAsync = (...read) => {
      renderer.readRenderTargetPixels(...read);
      return Promise.resolve(read[5]);
    };
    view = drawn;
  };
  SplatView.prototype.invalidate = function (this: ScanView) {
    watch(this);
    invalidate.call(this);
  };
  SplatView.prototype.resize = function (this: ScanView, width: number, height: number) {
    // A view shown larger than the window has it is drawn as finely as it is shown.
    this.renderer.setPixelRatio(Math.min(4, 2400 / width));
    resize.call(this, width, height);
  };
  SplatView.prototype.load = async function (this: ScanView, ...file) {
    globalThis.filmScans! += 1;
    await load.apply(this, file).finally(() => (globalThis.filmScans! -= 1));
  };
  const turn = () =>
    new Promise<void>(done => {
      const { port1, port2 } = new MessageChannel();
      port1.onmessage = () => done();
      port2.postMessage(null);
    });
  globalThis.filmDraw = async () => {
    // Drawing finds what is out of order and has it sorted, which asks for it to be drawn again, until nothing does.
    while (view?.mesh && !view.disposed && (view.frame !== 0 || view.spark.sorting)) {
      if (view.spark.sorting) await turn();
      else {
        cancelAnimationFrame(view.frame);
        view.frame = 0;
        view.renderer.render(view.scene, view.camera);
      }
    }
  };
}

/** Runs in the page: what a camera placed in the scan sees, for its card. */
async function photograph([path, pose]: [string, Pose]) {
  // SAFETY: as in `watchScans`.
  const { SplatView } = (await import(path)) as ScanModule;
  const canvas = document.createElement('canvas');
  const view = new SplatView(canvas);
  view.resize(640, 360);
  await view.load('/film/scan.ply', 'scan.ply', 'y-down');
  view.setPose(pose);
  await globalThis.filmDraw?.();
  const url = canvas.toDataURL('image/jpeg', 0.95);
  view.dispose();
  return url;
}

/** Waits for the scan being opened to be there, which takes this machine's own time: the film's stands still. */
export async function scanLoaded(page: Page) {
  const deadline = Date.now() + 30_000;
  while ((await page.evaluate(() => globalThis.filmScans)) !== 0) {
    if (Date.now() > deadline) throw new Error('The scan did not load');
    await page.waitForTimeout(50);
  }
}

/** The simulator's window on a made-up world, once it has stopped arriving: the page, or one of its windows (beside.ts). */
export async function openSimulator(page: Page, world: World, window: Page | Frame = page) {
  const view: View = {
    share: false,
    quality: 'auto',
    address: '127.0.0.1',
    notice: null,
    cameras: [FOX, SERVAL],
    scans: [],
    scan: null,
    ...world
  };
  const listed: Listed[] = world.models ?? Object.keys(MODELS).map(id => ({ id }));
  const models = listed.map(({ id, builtIn = true, userFile = false, cameras, model }) => {
    const whole = { ...(MODELS[id] ?? MODELS.default), ...model };
    return { id, name: whole.name, builtIn, userFile, cameras: cameras ?? (id === 'default' ? 2 : 0), model: whole };
  });
  // Each camera looks its own way.
  await page.route(/\/film\/\w+-\d+\.svg/u, route => {
    const [, light, id] = /\/(\w+)-(\d+)\.svg/u.exec(route.request().url())!;
    const body = picture({ day: light === 'day', lit: light !== 'dark', pan: (Number(id) % 3) * 24 - 24 });
    return route.fulfill({ contentType: 'image/svg+xml', body });
  });
  // The picture of a camera in the scan, which its card waits for.
  const taken = Promise.withResolvers<Buffer>();
  await page.route('**/film/scan-100.jpg*', async route =>
    route.fulfill({ contentType: 'image/jpeg', body: await taken.promise })
  );
  if (world.session) {
    await page.route('**/film/scan.ply', route => route.fulfill({ body: scanFile() }));
    // The scan is drawn on the GPU, whose picture is otherwise gone by the time the film keeps it.
    await page.addInitScript(() => {
      const getContext = HTMLCanvasElement.prototype.getContext;
      HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, options?: object) {
        const kept = kind.startsWith('webgl') ? { ...options, preserveDrawingBuffer: true } : options;
        return getContext.call(this, kind as '2d', kept);
      } as typeof getContext;
    });
  }
  await startOn(page, 'simulator', JSON.parse(JSON.stringify(view)));
  await window.goto(`${originOf('simulator')}/`);
  await window.locator('header').waitFor();
  await loadFonts(window);
  await window.evaluate(pretend, { view, world, models } satisfies Standing);
  if (world.session) {
    const path = '/src/splat-view.ts';
    await window.evaluate(watchScans, path);
    if (view.cameras.some(({ scan }) => scan)) {
      const url = await window.evaluate(photograph, [path, PLACED.pose] satisfies [string, Pose]);
      taken.resolve(Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
    }
  }
  await page.waitForTimeout(500);
}
