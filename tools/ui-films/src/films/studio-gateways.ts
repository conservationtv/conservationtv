import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import type { Stage } from '../stage.ts';
import { HILLTOP, Site } from '../studio-infrastructure.ts';
import { answered, isolated, press, under, until } from '../isolated.ts';
import { ALERT, DIALOG, marked, retype } from '../studio-parts.ts';
import { answer, MADE, madeId, World } from '../studio-world.ts';

const MEDIAMTX = '019e5295-3e7d-7a37-b0b7-05a3ba21cabf';
const ROW = 'main [data-slot="item-group"] > *';
const CONTENT = `${marked('row')} [data-slot="item-content"]`;
const NAME = [`${marked('row')} [data-slot="item-title"]`, `${marked('row')} [data-slot="item-description"]`];
const PRESSED = `${marked('row')} ${marked('pressed')}`;

/** The gateways, with the organisation's own being those named: one network, so none is to be chosen. */
async function gateways(page: Page, ...own: string[]) {
  const site = await Site.over(page);
  site.only('networks', HILLTOP);
  site.only('gateways', 'conservationtv', ...own);
  return site;
}

type Shown = Pick<Film, 'covers' | 'start' | 'play'> & Partial<Parameters<typeof isolated>[0]>;

const list = (film: Shown) =>
  isolated({
    path: '/gateways',
    ready: ROW,
    world: async page => void (await gateways(page, MEDIAMTX)),
    parts: [...NAME, PRESSED],
    ...film
  });

/** A film of adding the first: its button, the dialog filled in, and the gateway listed. */
const added = (covers: string, words: string, name: string, fill: (stage: Stage) => Promise<void>) =>
  list({
    covers: [covers],
    names: { add: ['main header a', words], row: [ROW, name] },
    parts: [marked('add'), ...NAME].map(under),
    tall: true,
    viewport: { width: 640, height: 460 },
    world: async page => void (await gateways(page)),
    start: [480, 220],
    play: async stage => {
      await stage.hold(0.4);
      await stage.click(marked('add'), { ...press, seconds: 0.7 });
      await stage.hold(0.6);
      await field(stage, 'name', name, 0.05);
      await fill(stage);
      await stage.hold(0.2);
      await answered(stage, `${DIALOG} button[type="submit"]`, { held: 1.6 });
    }
  });

/** Fills in a field of the dialog: typed, or pasted all at once. */
async function field(stage: Stage, name: string, text: string, each?: number) {
  await stage.click(`${DIALOG} input[name="${name}"]`, { across: 0.8, down: 0.7, seconds: 0.4 });
  await stage.hold(0.1);
  if (each) await stage.type(text, each);
  else await stage.page.keyboard.insertText(text);
  await stage.hold(0.25);
}

/** Scrolls the dialog, which is taller than the window. */
async function scrolled(stage: Stage, by: number) {
  await stage.scroll(by, 0.7);
  await stage.hold(0.15);
}

const token = (name: string) => `made-up.${name}-token-for-this-film.signature`;

export const area: Area = {
  films: {
    'gateways-add-mediamtx': added('gateways-add-mediamtx', 'Add gateway', 'Hide MediaMTX', async stage => {
      await field(stage, 'urls.rtsp', 'rtsp://hide.example.org:8554');
      await scrolled(stage, 400);
    }),
    'gateways-add-irlrelays': added('gateways-add-irlrelays', 'Add IRLrelays relay', 'Field relay', async stage => {
      await scrolled(stage, 260);
      await field(stage, 'srtla', 'srtla://relay.example.com:4002?streamid=field');
      await field(stage, 'srtRead', 'srt://relay.example.com:4000?streamid=field');
      await scrolled(stage, 600);
    }),
    'gateways-add-cloudflare': added(
      'gateways-add-cloudflare',
      'Add Cloudflare MoQ relay',
      'Reserve relay',
      async stage => {
        await field(stage, 'publish', token('publish'));
        await field(stage, 'subscribe', token('subscribe'));
        await scrolled(stage, 300);
      }
    ),
    'gateways-expand-reachable': list({
      covers: ['gateways-expand-reachable'],
      names: { row: [ROW, 'Hilltop Enclosure MediaMTX'], pressed: ['main button', 'Where it’s reachable'] },
      parts: [
        `${marked('row')} [data-slot="item-title"]`,
        PRESSED,
        `${marked('row')} > :last-child table, ${marked('row')} [data-slot="collapsible-content"]`
      ],
      viewport: { width: 760, height: 520 },
      start: [420, 220],
      world: async page => {
        const { world } = await gateways(page, MEDIAMTX);
        const said = await World.read(`/gateways/${MEDIAMTX}/endpoints`);
        world.serve(`/gateways/${MEDIAMTX}/endpoints`, () => said);
        world.wait(`/gateways/${MEDIAMTX}/endpoints`);
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(PRESSED, { ...press, seconds: 0.7 });
        await stage.hold(0.8);
        await answer(stage.page);
        await stage.hold(1.5);
        await stage.press();
        await stage.hold(1);
      }
    }),
    'gateways-edit': list({
      covers: ['gateways-edit'],
      names: { row: [ROW, 'Hilltop'], pressed: ['main [data-slot="item-actions"] button', /^Edit$/u] },
      parts: [...NAME, PRESSED].map(under),
      tall: true,
      viewport: { width: 640, height: 460 },
      start: [330, 170],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(PRESSED, { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await retype(stage, `${DIALOG} input[name="name"]`, 'Hilltop hide', 0.06);
        await stage.hold(0.2);
        await scrolled(stage, 400);
        await answered(stage, `${DIALOG} button[type="submit"]`);
      }
    }),
    'gateways-delete': list({
      covers: ['gateways-delete'],
      // The one under it closes up the gap.
      names: {
        row: [ROW, 'Spring relay'],
        next: [ROW, 'Summer relay'],
        pressed: ['main [data-slot="item-actions"] button', /^Delete$/u]
      },
      parts: [...NAME, marked('pressed'), `${marked('next')} [data-slot="item-content"]`],
      viewport: { width: 640, height: 620 },
      start: [330, 230],
      world: async page => {
        const site = await gateways(page);
        for (const [i, name] of ['Spring relay', 'Summer relay'].entries())
          site.add('gateways', {
            id: madeId(i + 1),
            builtin: false,
            name,
            kind: 'irlrelays',
            networkId: null,
            settings: { protocol: 'srt' },
            createdAt: MADE,
            tls: null
          });
      },
      play: async stage => {
        await stage.hold(0.4);
        await stage.click(PRESSED, { ...press, seconds: 0.7 });
        await stage.hold(0.6);
        await answered(stage, `${ALERT} button:text-is("Delete")`);
      }
    }),
    'gateways-certificate': certificate()
  }
};

/** A gateway given its hostname, and then the certificate for it. */
function certificate(): Film {
  // A film's two takes record at once, each with a site of its own.
  const sites = new WeakMap<Page, Site>();
  return list({
    covers: ['gateways-certificate'],
    names: { row: [ROW, 'Hilltop Enclosure MediaMTX'] },
    parts: [CONTENT],
    start: [560, 200],
    world: async page => {
      const site = await gateways(page, MEDIAMTX);
      sites.set(page, site);
      site.find('gateways', MEDIAMTX).tls = null;
    },
    play: async stage => {
      const issuing = {
        hostname: 'b605bd3d.gateways.conservation.tv',
        address: '192.168.10.196',
        issuedAt: null,
        notAfter: null,
        attemptedAt: null,
        error: null
      };
      const certified = { ...issuing, issuedAt: MADE, notAfter: '2026-08-30T10:30:00.000Z', attemptedAt: MADE };
      await stage.hold(1.1);
      for (const [tls, words] of [
        [issuing, 'Issuing'],
        [certified, 'until']
      ] as const) {
        const site = sites.get(stage.page);
        if (site) site.find('gateways', MEDIAMTX).tls = tls;
        // The page asks again when it is come back to, half a minute after it last did.
        await stage.page.clock.runFor(31_000);
        await stage.page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')));
        await until(stage, `${CONTENT}:has-text("${words}")`);
        await stage.hold(1.4);
      }
    }
  });
}
