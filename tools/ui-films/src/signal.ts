import type { Page } from 'playwright';
import { CAMERAS, withCameras } from './cameras.ts';
import { openArriving, openStudio, ORGANISATION } from './studio.ts';
import { Site, type Listed } from './studio-infrastructure.ts';
import { MADE, madeId, World } from './studio-world.ts';

// The organisation's signal on its overview: a few channels, broadcasts and cameras, and how each is doing, which the
// films change as the organisation's controller tells the page to look again.

export const NIGHT_WATCH = '019b6283-304f-79d8-8e57-ee27ba4131d0';
export const SANCTUARY = '019d4e47-03b5-7abb-a1d6-fd3cb888d3d4';
/** Each channel as its broadcast forwards to it, which is what the map draws. */
export const TWITCH = '019e5a9c-c73b-71c8-90ff-32cd98305cdd';

export class Signal {
  readonly site: Site;
  readonly topology: Listed;
  private made = 70;

  private constructor(site: Site, topology: Listed) {
    this.site = site;
    this.topology = topology;
  }

  /** Readies a page for it, before it is opened. */
  static async over(page: Page): Promise<Signal> {
    const site = await Site.over(page);
    const signal = new Signal(site, await World.read('/topology', 2));
    site.world.serve('/topology', () => signal.topology);
    const { outputs } = signal.topology;
    for (const output of outputs) {
      output.name = output.name.split(' — ')[0];
      output.forwards = output.forwards.filter((forward: Listed) => forward.enabled);
      output.recorders = [];
    }
    return signal;
  }

  /** Leaves only some of its outputs, with the channels they go out to. */
  onlyOutputs(...ids: string[]) {
    this.topology.outputs = this.topology.outputs.filter(({ id }: Listed) => ids.includes(id));
  }

  /** Leaves only some of its cameras, with their networks. */
  onlyCameras(...ids: string[]) {
    const { topology } = this;
    const kept = ({ id, kind }: Listed) => kind !== 'camera' || ids.includes(id);
    topology.devices = topology.devices.filter(kept);
    topology.networks = topology.networks.filter(({ id }: Listed) =>
      topology.devices.some((device: Listed) => device.kind === 'camera' && device.networkId === id)
    );
  }

  output(id: string): Listed {
    return this.topology.outputs.find((output: Listed) => output.id === id);
  }

  /** How a camera is sending, by its deliveries, as nothing reports about a camera itself. */
  judgeCamera(id: string, status: string) {
    for (const stream of this.topology.streams.filter((each: Listed) => each.sourceDeviceId === id))
      for (const exposure of stream.exposures) this.site.judge(`exposure:${exposure.id}`, status);
  }

  /** How a channel is being sent to. */
  judgeChannel(forward: string, status: string) {
    this.site.judge(`forward:${forward}`, status);
    for (const output of this.topology.outputs)
      for (const { id, channelId } of output.forwards)
        if (id === forward) this.site.judge(`channel:${channelId}`, status);
  }

  /** Adds a camera to the first network, placed by the show an output follows, and gives its ID. */
  addCamera(name: string, output: string): string {
    const id = madeId(this.made++);
    const [{ id: networkId }] = this.topology.networks;
    const exposure = { params: {}, renditions: ['default'], createdAt: MADE, publisherDeviceId: null };
    const delivered = { ...exposure, id: madeId(this.made++), gatewayId: 'conservationtv', upstreamExposureId: null };
    const publicKey = 'made-up';
    this.topology.devices.push({
      id,
      kind: 'camera',
      name,
      networkId,
      publicKey,
      publicId: 'c1'.repeat(32),
      createdAt: MADE
    });
    this.topology.streams.push({
      id: madeId(this.made++),
      name,
      createdAt: MADE,
      sourceDeviceId: id,
      exposures: [delivered],
      recorders: []
    });
    this.shownBy(output).placed.push(delivered.id);
    this.site.judge(`exposure:${delivered.id}`, 'healthy');
    return id;
  }

  /** Adds a gateway on the internet, which a camera is read at from then on, and gives its ID. */
  addGateway(name: string, camera: string): string {
    const id = madeId(this.made++);
    this.topology.gateways.push({
      id,
      builtin: false,
      name,
      kind: 'moq-relay',
      networkId: null,
      settings: {},
      createdAt: MADE
    });
    const stream = this.topology.streams.find((each: Listed) => each.sourceDeviceId === camera);
    for (const exposure of stream.exposures) if (exposure.gatewayId === 'conservationtv') exposure.gatewayId = id;
    return id;
  }

  private shownBy(output: string): Listed {
    const { showId } = this.output(output);
    return this.topology.shows.find(({ id }: Listed) => id === showId);
  }
}

/** The canvas the map and the stack are on, whichever it has room for. */
export const CANVAS = '[class~="@container/signal"]';
export const MAP = `${CANVAS} > :first-child`;
export const STACK = `${CANVAS} > :last-child`;
/** What a broadcast's card has under its name, and at its end, which films of the signal alone leave out. */
export const SHOWN = `[data-variant="card"] > :nth-child(2)`;
export const ACTIONS = `[data-variant="card"] > :first-child > :nth-child(2)`;

const signals = new WeakMap<Page, Signal>();
export const signalOf = (page: Page) => signals.get(page)!;

export interface Overlooked {
  /** How wide the canvas is: the map wants 848 and up. */
  width: number;
  change?: (signal: Signal) => void;
  /** What isn't shown, and how the rest is laid out. */
  css?: string;
  /** Has it stopped as it begins to draw itself in. */
  arriving?: boolean;
}

/** The canvas alone at the page's top, its cards no more than their names. */
const styleOf = (width: number, css: string) => `
  main:has(${CANVAS}) header:has(h1), section:has(${CANVAS}) ~ *, ${SHOWN}, ${ACTIONS} { display: none !important }
  section:has(${CANVAS}) { width: ${width}px !important; max-width: none !important; border: 0 !important; padding: 0 !important }
  ${css}`;

/** Opens the overview with only its signal. */
export async function openSignal(page: Page, { width, change, css = '', arriving = false }: Overlooked) {
  // For a film that goes on to a camera's own page.
  await withCameras(page);
  const signal = await Signal.over(page);
  signals.set(page, signal);
  change?.(signal);
  await page.addInitScript(
    content => {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(content);
      document.adoptedStyleSheets.push(sheet);
    },
    styleOf(width, css)
  );
  await (arriving ? openArriving(page, `/organisations/${ORGANISATION}`, CANVAS) : openStudio(page, '', CANVAS));
}

/** What a film needs of the typical world's cameras. */
export const FEW = [CAMERAS.badger, CAMERAS.feeding, CAMERAS.kestrel, CAMERAS.hedgehog];
