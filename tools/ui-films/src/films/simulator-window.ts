import type { Area, Film } from '../film.ts';
import { FOX, MACAW, openSimulator, SERVAL, simulatorCamera, type World } from '../simulator.ts';
import type { Stage, Staging } from '../stage.ts';

// The simulator's window: what it opens on, bringing scenes in, and what is set for every camera.

const HEADER = 'header';
const IMPORT = 'header button:has-text("Import folder")';
const LIST = 'main section:not(.bg-card)';
const FOLDER = '/scenes/aviaries';

const settle = ({ page }: Stage) => page.waitForTimeout(120);

interface Window extends Pick<Film, 'covers' | 'play'> {
  world: World;
  height?: number;
  start?: Film['start'];
  staging?: Partial<Staging>;
}

const film = ({ covers, play, world, height = 560, start = [470, 430], staging }: Window): Film => ({
  covers,
  app: 'simulator',
  viewport: { width: 860, height },
  start,
  staging: { parts: [{ at: 'body', as: 'page' }], nudge: [3, 8], ...staging },
  open: page => openSimulator(page, world),
  play
});

export const area: Area = {
  films: {
    'simulator-empty': film({
      covers: ['sim-empty'],
      world: { cameras: [] },
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(5);
      }
    }),
    'simulator-drop': film({
      covers: ['sim-drop-files'],
      world: { cameras: [], imports: { [FOLDER]: [FOX, SERVAL] } },
      start: [40, 520],
      play: async stage => {
        const { page } = stage;
        const drag = (event: string, paths: string[]) =>
          page.evaluate(([event, paths]) => globalThis.filmEmit(event, { paths, position: { x: 300, y: 300 } }), [
            `tauri://drag-${event}`,
            paths
          ] as const);
        await stage.hold(0.5);
        await stage.move([170, 420], 0.3);
        await drag('enter', [FOLDER]);
        await stage.move([400, 330], 0.6);
        await stage.hold(0.5);
        await drag('drop', [FOLDER]);
        await stage.hold(0.1);
        await settle(stage);
        await stage.hold(0.9);
        await settle(stage);
        await stage.hold(1.4);
      }
    }),
    'simulator-import': film({
      covers: ['sim-import-folder'],
      world: {
        cameras: [FOX],
        picks: [FOLDER],
        imports: { [FOLDER]: [{ ...SERVAL }, { ...MACAW }] }
      },
      height: 640,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(IMPORT, { across: 0.85, down: 0.75 });
        // The system's own picker opens over the window here.
        await stage.hold(0.5);
        await settle(stage);
        await stage.hold(1);
        await settle(stage);
        await stage.hold(1.5);
      }
    }),
    'simulator-notice': film({
      covers: ['sim-notice'],
      world: { picks: ['~/scenes/fox'] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(IMPORT, { across: 0.85, down: 0.75 });
        await stage.hold(0.3);
        await settle(stage);
        await stage.hold(1.4);
        await stage.click('[aria-label="Dismiss"]', { across: 0.65, down: 0.7 });
        await stage.hold(1.2);
      }
    }),
    'simulator-share': film({
      covers: ['sim-share-network'],
      world: { cameras: [FOX, SERVAL], starting: 900 },
      height: 640,
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('header [data-slot="switch"]', { across: 0.7, down: 0.7, seconds: 0.8 });
        await stage.hold(1);
        await settle(stage);
        await stage.hold(0.6);
        await settle(stage);
        await stage.hold(0.5);
        await stage.click('section.bg-card >> nth=0 >> [data-slot="collapsible-trigger"]', { across: 0.07 });
        await stage.page.locator('text=Bonjour').first().scrollIntoViewIfNeeded();
        await stage.hold(1.8);
      }
    }),
    'simulator-running': film({
      covers: ['sim-running-summary'],
      world: {
        cameras: [FOX, SERVAL, MACAW, simulatorCamera(3, 'Tortoise sun courtyard', '~/scenes/tortoise')].map(
          camera => ({ ...camera, status: 'loading' as const })
        )
      },
      staging: { parts: [{ at: `${HEADER} > div` }], sheet: 18, noPointer: true },
      play: async stage => {
        const change = (index: number, status: 'running' | 'disabled') =>
          stage.page.evaluate(
            ([index, status]) => globalThis.filmChange(view => (view.cameras[index].status = status)),
            [index, status] as const
          );
        await stage.hold(0.8);
        for (const index of [0, 1, 2, 3]) {
          await change(index, 'running');
          await stage.hold(0.5);
        }
        await stage.hold(0.5);
        await change(3, 'disabled');
        await stage.hold(1.5);
      }
    }),
    'simulator-quality': film({
      covers: ['sim-global-quality'],
      world: { starting: 900 },
      start: [540, 330],
      staging: { parts: [{ at: LIST }], sheet: 18 },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Rendering quality"] >> text="High"', { across: 0.85, down: 0.8 });
        await stage.hold(1);
        await settle(stage);
        await stage.hold(0.5);
        await settle(stage);
        await stage.hold(1.2);
      }
    }),
    'simulator-remove': film({
      covers: ['sim-camera-remove'],
      world: { cameras: [FOX, SERVAL] },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[aria-label="Remove"] >> nth=0', { across: 0.65, down: 0.7 });
        await stage.hold(0.2);
        await settle(stage);
        await stage.hold(1.5);
      }
    })
  },
  leftOut: {
    'sim-window': 'The system resizes and closes the window.',
    'sim-follow-appearance': 'What changes is mostly the background. Cut from a light film to its dark one.'
  }
};
