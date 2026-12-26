import type { Area, Film } from '../film.ts';
import type { Point, Stage } from '../stage.ts';
import { CAMERAS, DECK, VIEW } from '../cameras.ts';
import { keepLogos } from '../services.ts';
import {
  CANVAS,
  FEW,
  MAP,
  NIGHT_WATCH,
  openSignal,
  SANCTUARY,
  signalOf,
  STACK,
  TWITCH,
  type Overlooked,
  type Signal
} from '../signal.ts';
import { PAGE } from '../studio-parts.ts';
import { madeId } from '../studio-world.ts';

// The signal map and the stack it becomes: a few channels, broadcasts and cameras, resting on them, opening their
// networks and pages, and how they change by themselves as something happens.

const card = (name: string) => `${MAP} [data-variant="card"]:has-text("${name}")`;
const pill = (name: string) => `${MAP} [data-variant="pill"]:has-text("${name}")`;
const network = (name: string, within = MAP) => `${within} [aria-expanded]:has-text("${name}")`;
const RAIL = `${MAP} [aria-label="conservation.tv"]`;
/** Only the map's column of channels; or that and its broadcasts'. */
const HEADERS = `${MAP} section > header:first-child { display: none !important }`;

interface Mapped extends Pick<Film, 'covers' | 'play'>, Partial<Overlooked> {
  start?: Film['start'];
  staging?: Partial<Film['staging']>;
  viewport?: Film['viewport'];
}

const overlooking = (film: Mapped): Film => {
  const {
    covers,
    play,
    width = 862,
    start = [960, 560],
    staging,
    viewport = { width: 1060, height: 640 },
    ...how
  } = film;
  return {
    app: 'studio',
    covers,
    play,
    viewport,
    start,
    staging: { parts: [{ at: CANVAS }, { at: '[data-slot="tooltip-content"]' }], nudge: [4, 6], ...staging },
    open: page => openSignal(page, { width, ...how })
  };
};

const few = (signal: Signal) => signal.onlyCameras(...FEW);

/** Changes something of the signal, and has the page told to look again. */
async function happen(stage: Stage, change: (signal: Signal) => void) {
  const signal = signalOf(stage.page);
  change(signal);
  signal.site.tell();
  // It waits a moment for whatever else has changed.
  await stage.hold(0.35);
  await signal.site.world.quiet();
}

export const area: Area = {
  films: {
    'signal-arrive': overlooking({
      covers: ['signal-map-intro'],
      change: few,
      arriving: true,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(3.2);
      }
    }),
    'signal-hover': overlooking({
      covers: ['signal-hover-preview'],
      change: few,
      css: HEADERS,
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(pill('Badger'), 0.8, 0.7), 0.7);
        await stage.hold(2.2);
        await stage.move(await stage.at(card('Live from the sanctuary'), 0.6, 0.6), 0.6);
        await stage.hold(1.5);
        await stage.move([960, 560], 0.6);
        await stage.hold(0.8);
      }
    }),
    'signal-open': overlooking({
      covers: ['signal-open-page'],
      change: few,
      css: `${HEADERS} ${PAGE}:has(${VIEW}) > :is(a, header) { display: none !important } ${DECK} { width: 640px !important }`,
      staging: { parts: [{ at: CANVAS }, { at: VIEW }] },
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(pill('Badger'), { across: 0.8, down: 0.7 });
        await signalOf(stage.page).site.world.quiet();
        await stage.hold(1.6);
      }
    }),
    'signal-networks': overlooking({
      covers: ['signal-network-accordion'],
      css: HEADERS,
      play: async stage => {
        await stage.hold(0.3);
        const rest: Point = [920, 470];
        await stage.click(network('Riverside'), { across: 0.35, down: 0.8 });
        // Off what opens under it, which it would rest on.
        await stage.hold(0.2);
        await stage.move(rest, 0.5);
        await stage.hold(1);
        await stage.click(network('Hilltop'), { across: 0.5, down: 0.8 });
        await stage.hold(0.2);
        await stage.move(rest, 0.5);
        await stage.hold(1);
      }
    }),
    'signal-rail': overlooking({
      covers: ['signal-shut-network-rail'],
      change: few,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(0.5);
        await happen(stage, signal => signal.addGateway('Field relay', CAMERAS.feeding));
        await stage.hold(2.2);
        await happen(stage, ({ topology }) => {
          for (const { exposures } of topology.streams)
            for (const exposure of exposures)
              if (exposure.gatewayId === topology.gateways.at(-1).id) exposure.gatewayId = 'conservationtv';
        });
        await stage.hold(1.6);
      }
    }),
    'signal-rail-name': overlooking({
      covers: ['signal-rail-tooltip'],
      change: signal => {
        few(signal);
        signal.addGateway('Field relay', CAMERAS.feeding);
      },
      start: [760, 330],
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(RAIL, 0.6, 0.6), 0.6);
        await stage.hold(1);
        await stage.move(await stage.at(`${MAP} [aria-label="Field relay"]`, 0.6, 0.6), 0.4);
        await stage.hold(1);
        await stage.move([760, 330], 0.6);
        await stage.hold(0.4);
      }
    }),
    'signal-channel': overlooking({
      covers: ['signal-channel-note-swap', 'signal-bars'],
      change: signal => {
        few(signal);
        signal.judgeChannel(TWITCH, 'unknown');
      },
      css: `${HEADERS} ${MAP} section ~ section, ${MAP} svg:not(section svg) { visibility: hidden !important }`,
      staging: { parts: [{ at: `${MAP} section:first-child` }], noPointer: true },
      play: async stage => {
        await stage.hold(0.6);
        await happen(stage, signal => signal.judgeChannel(TWITCH, 'healthy'));
        await stage.hold(1.4);
        await happen(stage, signal => signal.judgeChannel(TWITCH, 'degraded'));
        await stage.hold(1.8);
        await happen(stage, signal => signal.judgeChannel(TWITCH, 'failing'));
        await stage.hold(1.8);
        await happen(stage, signal => signal.judgeChannel(TWITCH, 'healthy'));
        await stage.hold(1.4);
      }
    }),
    'signal-status': overlooking({
      covers: ['signal-status-change'],
      change: few,
      // A name a little long for its box has the room beside it, rather than an ellipsis.
      css: `${HEADERS} ${MAP} [data-variant] .truncate { overflow: visible !important; text-overflow: clip !important }`,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(0.6);
        await happen(stage, signal => signal.judgeCamera(CAMERAS.feeding, 'failing'));
        await stage.hold(2.4);
        await happen(stage, signal => signal.judgeCamera(CAMERAS.feeding, 'healthy'));
        await stage.hold(1.6);
      }
    }),
    // One broadcast out to three channels drawing itself in, and a camera of it that stops and starts, for a reel.
    'signal-health': overlooking({
      covers: ['signal-map-intro', 'signal-status-change'],
      change: signal => {
        few(signal);
        signal.onlyOutputs(NIGHT_WATCH);
        const { topology } = signal;
        const output = signal.output(NIGHT_WATCH);
        const [twitch] = output.forwards;
        for (const [i, name] of ['YouTube', 'Instagram'].entries()) {
          const id = madeId(90 + i);
          topology.channels.push({ ...topology.channels[0], id, name, kind: 'rtmp', externalLogin: null });
          output.forwards.push({ ...twitch, id, channelId: id });
          signal.site.judge(`forward:${id}`, 'healthy');
          signal.site.judge(`channel:${id}`, 'healthy');
        }
      },
      arriving: true,
      css: `${HEADERS} ${MAP} [data-variant] .truncate { overflow: visible !important; text-overflow: clip !important }`,
      staging: { noPointer: true },
      play: async stage => {
        await keepLogos(stage.page);
        await stage.hold(2.6);
        await happen(stage, signal => signal.judgeCamera(CAMERAS.badger, 'failing'));
        await stage.hold(2);
        await happen(stage, signal => signal.judgeCamera(CAMERAS.badger, 'healthy'));
        await stage.hold(1.6);
      }
    }),
    'signal-attention': overlooking({
      covers: ['signal-needs-attention'],
      change: few,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(0.6);
        await happen(stage, signal => signal.site.judge(`program:${SANCTUARY}`, 'failing'));
        await stage.hold(2.6);
        await happen(stage, signal => signal.site.judge(`program:${SANCTUARY}`, 'healthy'));
        await stage.hold(1.6);
      }
    }),
    'signal-recording': overlooking({
      covers: ['signal-recording-flag'],
      change: signal => {
        few(signal);
        signal.onlyOutputs(NIGHT_WATCH);
      },
      staging: { parts: [{ at: `${MAP} [data-variant="card"]` }], noPointer: true },
      play: async stage => {
        await stage.hold(0.6);
        await happen(stage, signal => {
          signal.output(NIGHT_WATCH).recorders = [
            { id: 'made-up', kind: 'obs', params: {}, createdAt: '2026-06-01T10:30:00.000Z' }
          ];
        });
        await stage.hold(1.6);
      }
    }),
    'signal-joins': overlooking({
      covers: ['signal-new-item'],
      change: few,
      css: HEADERS,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(0.6);
        await happen(stage, signal => signal.addCamera('Otter holt', NIGHT_WATCH));
        await stage.hold(2.2);
        await happen(stage, ({ topology }) => void topology.devices.pop());
        await stage.hold(1.6);
      }
    }),
    'signal-pan': overlooking({
      covers: ['signal-sideways-scroll'],
      change: signal => {
        signal.onlyCameras(
          CAMERAS.badger,
          CAMERAS.feeding,
          CAMERAS.capybara,
          CAMERAS.kestrel,
          CAMERAS.hedgehog,
          CAMERAS.flamingo
        );
        const relays = ['Field relay', 'Night relay', 'River relay', 'Spare relay', 'Visitor relay'];
        const cameras = [CAMERAS.badger, CAMERAS.feeding, CAMERAS.kestrel, CAMERAS.hedgehog, CAMERAS.badger];
        for (const [i, name] of relays.entries()) signal.addGateway(name, cameras[i]);
      },
      width: 850,
      start: [560, 300],
      play: async stage => {
        await stage.hold(0.5);
        await stage.scroll(130, 1, 'right');
        await stage.hold(0.7);
        await stage.scroll(-130, 1, 'right');
        await stage.hold(0.5);
      }
    }),
    'signal-narrows': overlooking({
      covers: ['signal-map-to-stack'],
      change: few,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(0.6);
        const canvas = stage.page.locator(`section:has(${CANVAS})`);
        for (let i = 1; i <= 90; i++) {
          const p = (1 - Math.cos((Math.PI * i) / 90)) / 2;
          await canvas.evaluate(
            (section, width) => section.style.setProperty('width', `${width}px`, 'important'),
            862 - 392 * p
          );
          await stage.hold(1 / 60);
        }
        await stage.hold(1.4);
      }
    }),
    'signal-stack-arrive': overlooking({
      covers: ['signal-stack-intro'],
      change: few,
      width: 470,
      arriving: true,
      staging: { noPointer: true },
      play: async stage => {
        await stage.hold(2);
      }
    }),
    'signal-stack-hover': overlooking({
      covers: ['signal-stack-trace'],
      change: few,
      width: 470,
      start: [620, 400],
      play: async stage => {
        await stage.hold(0.3);
        await stage.move(await stage.at(`${STACK} [role="link"]:has-text("Night watch")`, 0.7, 0.7), 0.6);
        await stage.hold(2.2);
        await stage.move([620, 400], 0.6);
        await stage.hold(0.9);
      }
    }),
    'signal-stack-networks': overlooking({
      covers: ['signal-stack-network'],
      width: 470,
      css: `${STACK} section:not(:last-child) { display: none !important }`,
      start: [620, 400],
      play: async stage => {
        await stage.hold(0.3);
        await stage.click(network('Riverside', STACK), { across: 0.7, down: 0.7 });
        await stage.hold(0.2);
        await stage.move([620, 400], 0.5);
        await stage.hold(1);
        await stage.click(network('Hilltop', STACK), { across: 0.7, down: 0.7 });
        await stage.hold(0.2);
        await stage.move([620, 400], 0.5);
        await stage.hold(1);
      }
    })
  },
  leftOut: Object.fromEntries(
    ['edit-toggle', 'edit-open-form', 'add-source', 'new-network', 'new-broadcast', 'new-channel'].map(name => [
      `signal-${name}`,
      'A prototype no page of the app mounts, so there is nothing to open and film.'
    ])
  )
};
