import { readFileSync } from 'node:fs';
import type { Area } from '../film.ts';
import { originOf } from '../apps.ts';
import { installTauri } from '../tauri.ts';
import { loadFonts } from '../studio.ts';

const PICTURE = readFileSync(
  new URL('../../../../apps/simulator/desktop/src/browser-picture.svg', import.meta.url),
  'utf8'
);

/** The stand-in picture the simulator's own browser preview uses, in colour or, as a night-mode camera sees, in grey. */
const picture = (day: boolean) =>
  day
    ? PICTURE
    : PICTURE.replaceAll(/#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})/gu, (_, r: string, g: string, b: string) => {
        const grey = Math.round((0.35 * parseInt(r, 16) + 0.5 * parseInt(g, 16) + 0.15 * parseInt(b, 16)) * 0.62)
          .toString(16)
          .padStart(2, '0');
        return `#${grey}${grey}${grey}`;
      });

const simulatorCamera = (id: number, title: string, folder: string) => ({
  id,
  title,
  folder,
  status: 'running',
  error: null,
  snapshot: '/film/picture.svg',
  urls: {
    rtsp: `rtsp://127.0.0.1:${18554 + id}/axis-media/media.amp`,
    mjpeg: `http://127.0.0.1:${8080 + id}/axis-cgi/mjpg/video.cgi`,
    snapshot: `http://127.0.0.1:${8080 + id}/axis-cgi/jpg/image.cgi`,
    ptz: `http://127.0.0.1:${8080 + id}/axis-cgi/com/ptz.cgi`
  },
  model: { name: 'Default PTZ', about: '70–3.2° · 360° pan at 120°/s · tilt -90…20°' },
  video: {
    width: 1280,
    height: 720,
    fps: 30,
    threads: 2,
    quality: null,
    profiles: [],
    output: '1280×720 · 30 fps',
    about: 'Auto quality · profiles stream, hq, lq'
  },
  audio: null,
  daynight: { light: 1, irCutFilter: 'auto', irLight: true, day: true, mode: 'Day mode · colour' },
  highlights: true,
  discovery: null,
  scan: null
});

export const area: Area = {
  films: {
    'camera-card': {
      covers: ['sim-camera-switch', 'sim-scene-light', 'sim-advanced-open'],
      app: 'simulator',
      viewport: { width: 800, height: 760 },
      start: [520, 470],
      staging: { parts: [{ at: 'section.bg-card:not(section ~ section)', as: 'card' }], nudge: [3, 8] },
      open: async page => {
        const view = {
          share: false,
          quality: 'auto',
          address: '127.0.0.1',
          notice: null,
          cameras: [
            simulatorCamera(0, 'Fox woodland habitat · 16 × 24 m', '~/scenes/fox'),
            simulatorCamera(1, 'Serval woodland habitat', '~/scenes/serval')
          ],
          scans: [],
          scan: null
        };
        await page.route(/\/film\/(day|night|picture)\.svg/u, route =>
          route.fulfill({ contentType: 'image/svg+xml', body: picture(!route.request().url().includes('night')) })
        );
        await page.addInitScript(installTauri, view);
        await page.goto(`${originOf('simulator')}/`);
        await page.locator('[aria-label="Camera on"]').first().waitFor();
        await loadFonts(page);
        await page.waitForTimeout(500);
        // As the app does: the light sets the mode (src-tauri/src/view.rs), and the switch passes through Loading.
        await page.evaluate(view => {
          const camera = view.cameras[0];
          const change = (changes: Partial<typeof camera>) => {
            Object.assign(camera, changes);
            globalThis.filmSetView(structuredClone(view));
          };
          globalThis.filmInvoke = async (command, { light, enabled }) => {
            // Two commands change the camera; any other is only taken.
            if (command === 'set_light') {
              const day = Number(light) >= 0.3;
              const mode = day ? 'Day mode · colour' : 'Night mode · IR lit';
              const daynight = { ...camera.daynight, light: Number(light), day, mode };
              change({ daynight, snapshot: day ? '/film/day.svg' : '/film/night.svg' });
            }
            if (command === 'set_camera_enabled') change({ status: enabled ? 'loading' : 'disabled' });
            if (enabled) setTimeout(() => change({ status: 'running' }), 500);
            return null;
          };
        }, view);
      },
      play: async stage => {
        const { page } = stage;
        const light = (name: string) => `[aria-label="Scene light"] >> nth=0 >> text="${name}"`;
        const settle = () => page.waitForTimeout(120);
        stage.aim([400, 197.5], 2.2);
        await stage.hold(0.3);
        await stage.move(await stage.at(light('Night')), 0.6);
        await stage.hold(0.2);
        await stage.press();
        await settle();
        await stage.hold(0.5);
        await stage.move(await stage.at('[data-slot="collapsible-trigger"]', 0.07), 0.5);
        await stage.hold(0.2);
        stage.aim([400, 385.5], 1.72, -0.5);
        await stage.press();
        await stage.hold(0.7);
        stage.aim([400, 300], 2.4);
        await stage.move(await stage.at('[aria-label="Camera on"]'), 0.7);
        await stage.hold(0.15);
        await stage.press();
        await settle();
        await stage.hold(0.7);
        await stage.press();
        await settle();
        await stage.hold(0.3);
        await stage.hold(0.8);
      }
    }
  }
};
