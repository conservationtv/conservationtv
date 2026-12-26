import type { Area, Film } from '../film.ts';
import { FOX, openSimulator, picture, SERVAL, type World } from '../simulator.ts';
import type { CameraView } from '../../../../apps/simulator/desktop/src/view.ts';
import type { Stage, Staging } from '../stage.ts';

// The simulator's camera cards: what a camera does, and the switches on it.

const CARD = 'section.bg-card:not(section ~ section)';
const ADVANCED = `${CARD} >> [data-slot="collapsible-trigger"]`;
const TRIGGER = `${CARD} [data-slot="collapsible-trigger"]`;
const HEADING = `${CARD} div:has(> [aria-label="Camera on"])`;
const LIGHT = `${CARD} div:has(> [aria-label="Scene light"])`;
const REACH = `${CARD} div:has(> div > code):not(:has(h3))`;
const FOLDED = `${CARD} [data-slot="collapsible"]`;
const GROUP = `${CARD} [data-slot="collapsible-content"] div:has(> h3)`;
/** Everything under Advanced but one of its lines. */
const allBut = (line: string) => [TRIGGER, `${CARD} h3`, `${GROUP} ~ p`, `${GROUP} > div:not(${line})`];
const NIGHT: Partial<CameraView> = {
  daynight: { light: 0.1, irCutFilter: 'auto', irLight: true, day: false, mode: 'Night mode · IR lit' },
  snapshot: '/film/night-0.svg'
};

/** What the app answers with gets there, and any picture it names. */
const settle = ({ page }: Stage) => page.waitForTimeout(120);

interface Card extends Pick<Film, 'covers' | 'play'> {
  world?: World;
  advanced?: boolean;
  width?: number;
  height?: number;
  start?: Film['start'];
  staging?: Partial<Staging>;
}

/** Most films differ only in these, so each has the value most of them want. */
const film = ({
  covers,
  play,
  world = {},
  advanced,
  width = 640,
  height = 760,
  start = [560, 470],
  staging
}: Card): Film => ({
  covers,
  app: 'simulator',
  viewport: { width, height },
  start,
  staging: { parts: [{ at: CARD, as: 'card' }], nudge: [3, 8], ...staging },
  open: async page => {
    await openSimulator(page, world);
    if (advanced) await page.locator(ADVANCED).click();
    await page.waitForTimeout(300);
  },
  play
});

export const area: Area = {
  films: {
    'camera-card': film({
      covers: ['sim-camera-switch', 'sim-scene-light', 'sim-advanced-open'],
      width: 800,
      start: [520, 470],
      play: async stage => {
        const light = (name: string) => `[aria-label="Scene light"] >> nth=0 >> text="${name}"`;
        stage.aim([400, 197.5], 2.2);
        await stage.hold(0.3);
        await stage.move(await stage.at(light('Night')), 0.6);
        await stage.hold(0.2);
        await stage.press();
        await settle(stage);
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
        await settle(stage);
        await stage.hold(0.7);
        await stage.press();
        await settle(stage);
        await stage.hold(0.6);
        await settle(stage);
        await stage.hold(0.8);
      }
    }),
    'camera-light': film({
      covers: ['sim-scene-light'],
      staging: { without: [HEADING, REACH, FOLDED] },
      start: [480, 300],
      play: async stage => {
        const light = (name: string) => `[aria-label="Scene light"] >> nth=0 >> text="${name}"`;
        await stage.hold(0.4);
        for (const name of ['Dusk', 'Night', 'Day']) {
          await stage.click(light(name), { across: 0.8, down: 0.8, seconds: 0.4 });
          await settle(stage);
          await stage.hold(1.1);
        }
      }
    }),
    'camera-switch': film({
      covers: ['sim-camera-switch'],
      staging: { without: [LIGHT, REACH, FOLDED] },
      start: [480, 300],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Camera on"]', { across: 0.7, down: 0.75 });
        await settle(stage);
        await stage.hold(1.2);
        await stage.press();
        await settle(stage);
        await stage.hold(0.6);
        await settle(stage);
        await stage.hold(1.2);
      }
    }),
    'camera-starting': film({
      covers: ['sim-camera-starting'],
      world: { cameras: [{ ...FOX, status: 'loading' }, SERVAL] },
      staging: { noPointer: true, without: [LIGHT, REACH, FOLDED] },
      play: async stage => {
        await stage.hold(1.4);
        await stage.page.evaluate(() => globalThis.filmChange(view => (view.cameras[0].status = 'running')));
        await stage.hold(0.15);
        await settle(stage);
        await stage.hold(1.8);
      }
    }),
    'camera-live-picture': film({
      covers: ['sim-live-picture'],
      staging: { parts: [{ at: `${CARD} div:has(> img)` }], closest: 5, noPointer: true },
      play: async stage => {
        // The camera has panned a little further each time it is asked, from where it is as the film begins.
        let asked = 1;
        await stage.page.route(/\/film\/day-0\.svg/u, route => {
          asked += 1;
          return route.fulfill({ contentType: 'image/svg+xml', body: picture({ pan: asked * 36 - 66, wide: 320 }) });
        });
        for (let i = 0; i < 25; i++) {
          await stage.hold(0.25);
          if (i % 2 === 0) await settle(stage);
        }
      }
    }),
    'camera-failed': film({
      covers: ['sim-camera-failed'],
      world: { cameras: [{ ...FOX, status: 'loading' }, SERVAL] },
      staging: { noPointer: true, without: [LIGHT, FOLDED] },
      play: async stage => {
        await stage.hold(1.2);
        await stage.page.evaluate(() =>
          globalThis.filmChange(view => {
            view.cameras[0].status = 'failed';
            view.cameras[0].error = 'Port 8080: Address already in use (os error 48)';
          })
        );
        await stage.hold(2.2);
      }
    }),
    'camera-copy-address': film({
      covers: ['sim-copy-address'],
      start: [480, 330],
      staging: { parts: [{ at: REACH }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Copy the address"]', { across: 0.6, down: 0.7 });
        await stage.hold(0.7);
        await stage.click('[aria-label="Copy the RTSP URL"]', { across: 0.6, down: 0.7, seconds: 0.4 });
        await stage.hold(2.2);
      }
    }),
    'camera-ir-cut': film({
      covers: ['sim-ir-cut'],
      advanced: true,
      staging: { without: [HEADING, REACH, ...allBut(':has([aria-label="IR cut filter"])')] },
      play: async stage => {
        const filter = (name: string) => `[aria-label="IR cut filter"] >> nth=0 >> text="${name}"`;
        await stage.hold(0.4);
        await stage.click(filter('Off'), { across: 0.8, down: 0.8 });
        await settle(stage);
        await stage.hold(1.3);
        await stage.click(filter('On'), { across: 0.8, down: 0.8, seconds: 0.4 });
        await settle(stage);
        await stage.hold(1.3);
      }
    }),
    'camera-ir-light': film({
      covers: ['sim-ir-light'],
      world: { cameras: [{ ...FOX, ...NIGHT }, SERVAL] },
      advanced: true,
      staging: { without: [HEADING, REACH, ...allBut(':has([aria-label="IR light"])')] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="IR light"]', { across: 0.7, down: 0.7 });
        await settle(stage);
        await stage.hold(1.4);
        await stage.press();
        await settle(stage);
        await stage.hold(1.2);
      }
    }),
    'camera-highlights': film({
      covers: ['sim-highlights'],
      advanced: true,
      start: [330, 420],
      staging: { parts: [{ at: `${GROUP} > div:has([aria-label="Highlight boost"])` }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Highlight boost"]', { across: 0.7, down: 0.7 });
        await stage.hold(1.4);
        await stage.press();
        await stage.hold(1.2);
      }
    }),
    'camera-audio': film({
      covers: ['sim-audio'],
      world: { picks: ['/sounds/dawn-chorus.aac'] },
      advanced: true,
      start: [500, 420],
      staging: { parts: [{ at: `${GROUP}:first-child > div:last-child` }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('button:has-text("Choose…")', { across: 0.85, down: 0.75 });
        // The system's own picker opens over the window here.
        await stage.hold(0.5);
        await settle(stage);
        await stage.hold(1.6);
        await stage.click(`${CARD} >> button:has-text("Remove")`, { across: 0.85, down: 0.75, seconds: 0.4 });
        await stage.hold(0.5);
        await settle(stage);
        await stage.hold(1.4);
      }
    })
  }
};
