import { mockIPC, mockWindows } from '@tauri-apps/api/mocks';
import { emit } from '@tauri-apps/api/event';
import defaultModel from '../../models/default.json';
import picture from './browser-picture.svg?no-inline';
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

const scanFile = import.meta.env.VITE_SCAN as string | undefined;
const scanInfo = import.meta.env.VITE_SCAN_INFO as string | undefined;
const SCAN_DIR = '/demo/scans/room';

const state: View & { placed: Placed[] } = {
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
      state.scan.info = scanInfo === undefined ? null : (JSON.parse(scanInfo) as Info);
      state.scan.error = scanInfo === undefined ? 'VITE_SCAN_INFO is not set' : null;
      changed();
    }, 300);
  }, 100);
};

interface Request {
  camera: number | null;
  name: string;
  pose: Placed['pose'];
  surroundings: Placed['surroundings'];
  cleanup: Placed['cleanup'];
  faceSize: number;
}

const makeCamera = ({ camera: moving, name, pose, surroundings, cleanup, faceSize }: Request) => {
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
      const serial = (state.scan.made?.serial ?? 0) + 1;
      state.scan.made = {
        text: moving === null ? `Made ${name}. It's running in the camera list.` : `Moved ${name}. It has restarted.`,
        camera: id,
        moved: moving !== null,
        serial
      };
    }
    changed();
  };
  setTimeout(tick, 150);
};

const camerasOf = (id: number, change: (camera: CameraView) => void) => {
  const found = state.cameras.find(c => c.id === id);
  if (found !== undefined) change(found);
};

export const install = () => {
  mockWindows('main');
  mockIPC(
    (command, args) => {
      const a = (args ?? {}) as Record<string, never>;
      switch (command) {
        case 'view':
          // A copy, as the app's answer is: the cameras here change in place, which the window must not see as no change.
          return structuredClone({ ...state, scan: session() });
        case 'dismiss_notice':
          state.notice = null;
          break;
        case 'import_paths':
          state.notice = "The browser preview doesn't import anything";
          break;
        case 'set_share':
          state.share = a.share;
          break;
        case 'set_quality':
          state.quality = a.quality;
          break;
        case 'render_stats':
          return {
            renderer: 'Apple M-series GPU (Metal)',
            quality: 'balanced',
            width: 1280,
            height: 720,
            frameMs: 6 + Math.random() * 3,
            budgetMs: 33.3,
            detailWidth: 2048
          };
        case 'set_light':
          camerasOf(a.id, c => (c.daynight.light = a.light));
          break;
        case 'set_ir_cut_filter':
          camerasOf(a.id, c => (c.daynight.irCutFilter = a.filter));
          break;
        case 'set_ir_light':
          camerasOf(a.id, c => (c.daynight.irLight = a.on));
          break;
        case 'set_highlights':
          camerasOf(a.id, c => (c.highlights = a.on));
          break;
        case 'set_camera_enabled':
          camerasOf(a.id, c => (c.status = a.enabled ? 'running' : 'disabled'));
          break;
        case 'remove_camera':
          state.cameras = state.cameras.filter(c => c.id !== a.id);
          state.placed = state.placed.filter(p => p.id !== a.id);
          break;
        case 'default_profiles':
          return state.cameras[0]?.video.profiles ?? [];
        case 'save_video':
          break;
        case 'camera_editor':
          return {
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
          };
        case 'model_draft':
          return { base: defaultModel, draft: defaultModel };
        case 'save_camera_model':
          break;
        case 'open_scan':
          openScan();
          break;
        case 'close_scan':
          state.scan = null;
          break;
        case 'rename_scan':
          state.scans[0].name = a.name;
          if (state.scan !== null) state.scan.name = a.name;
          break;
        case 'set_scan_up':
          if (state.scan !== null) state.scan.up = a.up;
          break;
        case 'make_camera':
          makeCamera(a.request);
          break;
        case 'remove_scan':
          state.scans = [];
          break;
        case 'plugin:dialog|open':
          return null;
        default:
          console.warn(`The browser preview doesn't answer ${command}`);
      }
      setTimeout(changed);
      return undefined;
    },
    { shouldMockEvents: true }
  );
  // The scan file, served by Vite from where it lies.
  (
    window as unknown as { __TAURI_INTERNALS__: { convertFileSrc: (path: string) => string } }
  ).__TAURI_INTERNALS__.convertFileSrc = path => `/@fs${encodeURI(path)}`;
  if (new URLSearchParams(location.search).has('scan')) openScan();
};
