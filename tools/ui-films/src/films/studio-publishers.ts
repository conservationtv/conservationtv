import type { Page } from 'playwright';
import type { Area } from '../film.ts';
import { HILLTOP_PI, Site } from '../studio-infrastructure.ts';
import { isolated, press, until } from '../isolated.ts';
import { marked, visited } from '../studio-parts.ts';

const CARD = 'main section:has(> header):has(> ul)';
const BROWSER = '019c843b-c153-7cfa-acdb-2141c785a047';

const sites = new WeakMap<Page, Site>();

/** Two streams sent up by an agent, and one by somebody's browser. */
async function publishing(page: Page) {
  const site = await Site.over(page);
  sites.set(page, site);
  for (const [i, stream] of site.list('streams').entries()) {
    const [first] = stream.exposures;
    first.publisherDeviceId = [HILLTOP_PI, HILLTOP_PI, BROWSER][i] ?? null;
    first.gatewayId = 'conservationtv';
    site.judge(`exposure:${first.id}`, 'healthy');
  }
}

/** The pages' titles and what they say of themselves, between the tabs and what is on them. */
const HEADINGS = ['main header:has(h1):not(:has([aria-pressed]))'];

/** The names on the page: of the devices, and of the streams each publishes. */
const names = { device: ['main section header a', 'hilltop-enclosure-pi-1'] } satisfies Record<
  string,
  [string, string]
>;

export const area: Area = {
  films: {
    'publishers-view': isolated({
      covers: ['publishers-view'],
      path: '/networks',
      ready: 'main [data-slot="item"]',
      world: publishing,
      parts: ['[data-slot="tabs-list"]', `${CARD} > header > div, ${CARD} li`],
      without: HEADINGS,
      viewport: { width: 480, height: 420 },
      start: [440, 130],
      // The page opens with all of them well, and then one fails.
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('[data-slot="tabs-trigger"]:has-text("Publishers")', { ...press, seconds: 0.6 });
        await stage.page.waitForTimeout(400);
        await stage.hold(1.2);
        const site = sites.get(stage.page);
        const [exposure] = site?.list('streams')[0].exposures ?? [];
        site?.judge(`exposure:${exposure.id}`, 'failing', ['Nothing has arrived for a minute.']);
        site?.tell();
        await until(stage, `${CARD} li:has-text("Failing")`);
        await stage.hold(1.4);
      }
    }),
    'publishers-follow-link': isolated({
      covers: ['publishers-follow-link'],
      path: '/publishers',
      ready: CARD,
      world: publishing,
      names: {
        ...names,
        card: [CARD, 'hilltop-enclosure-pi-1'],
        page: ['main div:has(> div > h1)', 'hilltop-enclosure']
      },
      parts: [`${marked('card')} > header > div`, `${marked('card')} li`, marked('page')],
      without: [...HEADINGS, '[data-slot="tabs-list"]'],
      // The page it opens comes at its top.
      top: null,
      arrange: page => visited(page, marked('device'), marked('page'), CARD),
      viewport: { width: 480, height: 420 },
      start: [360, 240],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at(`${marked('card')} li a >> nth=0`, 0.7, 0.8), 0.6);
        await stage.hold(0.5);
        await stage.click(marked('device'), { across: 0.7, down: 0.8, seconds: 0.4 });
        await stage.page.waitForTimeout(500);
        await stage.hold(0.6);
        await stage.move([360, 240], 0.6);
        await stage.hold(1);
      }
    })
  }
};
