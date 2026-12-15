import type { InvokeArgs } from '@tauri-apps/api/core';
import { emit } from '@tauri-apps/api/event';
import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { z } from 'zod';
import defaultModel from '../../models/default.json';
import picture from './browser-picture.svg?no-inline';
import type { Args, CameraRequest, Command } from './commands.ts';
import type { CameraView, Info, Placed, SessionView, View } from './view.ts';

// Development only, outside Tauri: the window in a browser, under Vite's live reload, with a stand-in for the app
// answering its commands from made-up cameras. Nothing is hosted or baked; making a camera pretends to.
//
// A real scan can be drawn: `VITE_SCAN` names a splat file (served by Vite, which is allowed to read its folder) and
// `VITE_SCAN_INFO` what the app measured of it (the JSON of src-tauri/src/scans.rs's `Info`). `?scan` opens it.

const camera = (id: number, title: string, folder: string, change: Partial<CameraView> = {}): CameraView => {
  const http = 8080 + id;
  const rtsp = 18554 + id;
  return {
    id,
    title,
    folder,
    status: 'running',
    error: null,
    // A file Vite serves, so it can be asked for again and again as a camera's snapshot is.
    snapshot: picture,
    urls: {
      rtsp: `rtsp://127.0.0.1:${rtsp}/axis-media/media.amp`,
      mjpeg: `http://127.0.0.1:${http}/axis-cgi/mjpg/video.cgi`,
      snapshot: `http://127.0.0.1:${http}/axis-cgi/jpg/image.cgi`,
      ptz: `http://127.0.0.1:${http}/axis-cgi/com/ptz.cgi`
    },
    model: { name: 'Default PTZ', about: '70–3.2° · 360° pan at 120°/s · tilt -90…20°' },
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
  };
};

declare global {
  interface ImportMetaEnv {
    /** A splat file for the preview to draw. */
    readonly VITE_SCAN?: string;
    /** What the app measured of it: the JSON of src-tauri/src/scans.rs's `Info`. */
    readonly VITE_SCAN_INFO?: string;
  }

  interface Window {
    /** Tauri's bridge, which the mocks set up outside Tauri. */
    __TAURI_INTERNALS__?: TauriInternals;
  }
}

/** The part of Tauri's bridge the preview stands in for itself. */
interface TauriInternals {
  convertFileSrc: (path: string) => string;
}

/** A point in the simulator's world, in metres. */
const vec3 = () => z.tuple([z.number(), z.number(), z.number()]);

/** What the app measured of a scan, as `VITE_SCAN_INFO` gives it. */
const ScanInfoSchema = z.object({
  lo: vec3(),
  hi: vec3(),
  floor: z.number(),
  centre: vec3(),
  roofed: z.boolean()
}) satisfies z.ZodType<Info>;
type ScanInfo = z.output<typeof ScanInfoSchema>;

const scanFile = import.meta.env.VITE_SCAN;
const scanInfo = import.meta.env.VITE_SCAN_INFO;
const SCAN_DIR = '/demo/scans/room';

/** The made-up app: its view, and the cameras placed in its one scan. */
interface State extends View {
  placed: Placed[];
}

const state: State = {
  share: false,
  quality: 'auto',
  address: '127.0.0.1',
  notice: null,
  cameras: [
    camera(0, 'Fox woodland habitat · 16 × 24 m', '~/scenes/fox'),
    camera(1, 'Serval woodland habitat', '~/scenes/serval', {
      daynight: { light: 0.1, irCutFilter: 'auto', irLight: true, day: false, mode: 'Night mode · IR lit' }
    }),
    camera(2, 'Macaw garden aviary', '~/scenes/macaw', { status: 'loading' }),
    camera(3, 'Tortoise sun courtyard', '~/scenes/tortoise', {
      status: 'failed',
      error: 'Port 8083: Address already in use (os error 48)'
    })
  ],
  scans: scanFile === undefined ? [] : [{ dir: SCAN_DIR, name: 'Living room', cameras: 0 }],
  scan: null,
  placed: []
};

const changed = () => void emit('changed');

const session = (): SessionView | null =>
  state.scan === null
    ? null
    : {
        ...state.scan,
        cameras: state.placed,
        nextCameraName: `${state.scans[0]?.name ?? 'Scan'} · camera ${state.placed.length + 1}`
      };

/** What the app measured of the scan, or (null) why the preview can't say. */
const measured = (): ScanInfo | null => (scanInfo === undefined ? null : ScanInfoSchema.parse(JSON.parse(scanInfo)));

const openScan = () => {
  if (scanFile === undefined) return;
  state.scan = {
    dir: SCAN_DIR,
    name: state.scans[0]?.name ?? 'Scan',
    file: null,
    up: 'auto',
    axes: scanFile.toLowerCase().endsWith('.ply') ? 'y-down' : 'y-up',
    info: null,
    error: null,
    baking: null,
    made: null,
    cameras: [],
    nextCameraName: ''
  };
  // As the app does: the file is ready first, then the scan is measured.
  setTimeout(() => {
    if (state.scan === null) return;
    state.scan.file = scanFile;
    changed();
    setTimeout(() => {
      if (state.scan === null) return;
      state.scan.info = measured();
      state.scan.error = scanInfo === undefined ? 'VITE_SCAN_INFO is not set' : null;
      changed();
    }, 300);
  }, 100);
};

/** Puts the camera made (or moved) into the scan and, if it is new, into the camera list. */
const place = ({ camera: moving, name, pose, surroundings, cleanup, faceSize }: CameraRequest, scan: SessionView) => {
  const id = moving ?? 100 + state.placed.length;
  const placed = { id, title: name, pose, surroundings, cleanup, faceSize };
  state.placed = [...state.placed.filter(p => p.id !== id), placed];
  if (moving === null) {
    state.cameras.push(
      camera(id, name, `~/Library/Application Support/scans/room/cameras/camera-${id}`, {
        scan: { dir: SCAN_DIR, name: state.scans[0].name }
      })
    );
  }
  state.scans[0].cameras = state.placed.length;
  const serial = (scan.made?.serial ?? 0) + 1;
  scan.made = {
    text: moving === null ? `Made ${name}. It's running in the camera list.` : `Moved ${name}. It has restarted.`,
    camera: id,
    moved: moving !== null,
    serial
  };
};

/** Pretends to bake the camera: a face every 150 ms, then the camera is placed. */
const makeCamera = (request: CameraRequest) => {
  if (state.scan === null) return;
  let faces = 0;
  state.scan.baking = 0;
  const tick = () => {
    if (state.scan === null) return;
    faces += 1;
    if (faces < 6) {
      state.scan.baking = faces;
      setTimeout(tick, 150);
    } else {
      state.scan.baking = null;
      place(request, state.scan);
    }
    changed();
  };
  setTimeout(tick, 150);
};

const camerasOf = (id: number, change: (camera: CameraView) => void) => {
  const found = state.cameras.find(c => c.id === id);
  if (found !== undefined) change(found);
};

/** What the preview answers the window's questions with: none of them changes anything. */
const QUERIES = {
  // A copy, as the app's answer is: the cameras here change in place, which the window must not see as no change.
  view: () => structuredClone({ ...state, scan: session() }),
  render_stats: () => ({
    renderer: 'Apple M-series GPU (Metal)',
    quality: 'balanced',
    width: 1280,
    height: 720,
    frameMs: 6 + Math.random() * 3,
    budgetMs: 33.3,
    detailWidth: 2048
  }),
  default_profiles: () => state.cameras[0]?.video.profiles ?? [],
  camera_editor: () => ({
    models: [{ id: 'default', name: defaultModel.name, builtIn: true, userFile: false, cameras: 4 }],
    modelId: 'default',
    scope: 'model',
    sceneOptics: defaultModel.lens ?? {
      wide_fov_degrees: 70,
      tele_fov_degrees: 3.2,
      min_focus_m: 0.5,
      max_focus_m: 1000,
      defocus_scale: 1
    }
  }),
  model_draft: () => ({ base: defaultModel, draft: defaultModel }),
  'plugin:dialog|open': () => null
};

type Query = keyof typeof QUERIES;

const isQuery = (command: string): command is Query => Object.hasOwn(QUERIES, command);

/** The commands the preview acts on, each changing the made-up app as the app would. */
type Change = Exclude<Command, 'default_profiles' | 'remove_model'>;
type Changes = { [C in Change]: (args: Args<C>) => void };

const CHANGES: Changes = {
  dismiss_notice: () => {
    state.notice = null;
  },
  import_paths: () => {
    state.notice = "The browser preview doesn't import anything";
  },
  set_share: ({ share }) => {
    state.share = share;
  },
  set_quality: ({ quality }) => {
    state.quality = quality;
  },
  set_light: ({ id, light }) => camerasOf(id, c => (c.daynight.light = light)),
  set_ir_cut_filter: ({ id, filter }) => camerasOf(id, c => (c.daynight.irCutFilter = filter)),
  set_ir_light: ({ id, on }) => camerasOf(id, c => (c.daynight.irLight = on)),
  set_highlights: ({ id, on }) => camerasOf(id, c => (c.highlights = on)),
  set_camera_enabled: ({ id, enabled }) => camerasOf(id, c => (c.status = enabled ? 'running' : 'disabled')),
  remove_camera: ({ id }) => {
    state.cameras = state.cameras.filter(c => c.id !== id);
    state.placed = state.placed.filter(p => p.id !== id);
  },
  set_audio: () => warn('set_audio'),
  save_video: () => {},
  save_camera_model: () => {},
  open_scan: () => openScan(),
  close_scan: () => {
    state.scan = null;
  },
  rename_scan: ({ name }) => {
    state.scans[0].name = name;
    if (state.scan !== null) state.scan.name = name;
  },
  set_scan_up: ({ up }) => {
    if (state.scan !== null) state.scan.up = up;
  },
  make_camera: ({ request }) => makeCamera(request),
  remove_scan: () => {
    state.scans = [];
  }
};

const isChange = (command: string): command is Change => Object.hasOwn(CHANGES, command);

const change = <C extends Change>(command: C, args: Args<C>) => CHANGES[command](args);

const warn = (command: string) => console.warn(`The browser preview doesn't answer ${command}`);

/**
 * Answers a command as the app would: a question from the made-up state; a change by making it, then saying the view
 * has `changed`, as the app does for every other command too.
 */
const respond = (command: string, payload: InvokeArgs | undefined) => {
  if (isQuery(command)) return QUERIES[command]();
  if (isChange(command)) {
    // SAFETY: the window asks for every command in `Commands` through commands.ts (`call`, `useRun`), which types its
    // arguments by `Commands`, so a payload sent with one of them is that command's `Args`.
    change(command, payload as Args<Change>);
  } else {
    warn(command);
  }
  setTimeout(changed);
  return undefined;
};

export const install = () => {
  mockWindows('main');
  mockIPC(respond, { shouldMockEvents: true });
  // The scan file, served by Vite from where it lies.
  const internals = window.__TAURI_INTERNALS__;
  if (internals === undefined) throw new Error('The Tauri mocks set up no __TAURI_INTERNALS__');
  internals.convertFileSrc = path => `/@fs${encodeURI(path)}`;
  if (new URLSearchParams(location.search).has('scan')) openScan();
};
