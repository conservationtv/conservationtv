import type { Page } from 'playwright';
import type { Area, Film } from '../film.ts';
import { press, until } from '../isolated.ts';
import { openSite } from '../studio.ts';

const CAMERA = '/docs/first-camera';
const ASIDE = 'article aside';

interface Reading extends Pick<Film, 'covers' | 'start' | 'play' | 'viewport'> {
  path?: string;
  /** What is on the page once it has come: the first of its parts, unless that is folded away. */
  ready?: string;
  without?: string[];
  parts: string[];
  /** Where the first part goes, from the top of the window; none to leave the page at its top. */
  top?: number;
  arrange?: (page: Page) => Promise<void>;
}

/** A film of some parts of a document by themselves. */
const reading = ({
  covers,
  start,
  play,
  viewport,
  path = CAMERA,
  parts,
  ready = parts[0],
  without,
  top,
  arrange
}: Reading): Film => ({
  app: 'studio',
  covers,
  viewport,
  start,
  play,
  staging: { parts: parts.map(at => ({ at })), without },
  open: async page => {
    await openSite(page, path, ready);
    // The site's header lies over what is scrolled under it, and isn't used.
    await page.addStyleTag({ content: 'body > div > header { display: none !important }' });
    await arrange?.(page);
    if (top === undefined) return;
    await page.evaluate(
      ([first, top]) => {
        document.body.style.paddingBottom = '900px';
        scrollBy(0, document.querySelector(first)!.getBoundingClientRect().top - top);
      },
      [parts[0], top] as const
    );
  }
});

export const area: Area = {
  films: {
    'docs-open-document': reading({
      covers: ['docs-open-document'],
      path: '/docs',
      parts: ['article ul.grid li:first-child > a', 'article header:has(> a)'],
      viewport: { width: 640, height: 480 },
      start: [430, 290],
      play: async stage => {
        const card = 'article ul.grid li:first-child > a';
        await stage.hold(0.4);
        await stage.move(await stage.at(card, 0.85, 0.85), 0.7);
        await stage.hold(0.6);
        await stage.press();
        await stage.page.waitForTimeout(400);
        await until(stage, 'article header > a');
        await stage.hold(1.8);
      }
    }),
    'docs-anchor-jump': reading({
      covers: ['docs-anchor-jump'],
      parts: ['article ul.grid > li:first-child', '#agent-on-site'],
      without: ['article ul.grid > li:not(:first-child)', 'article ul.grid > li > ul'],
      top: 40,
      viewport: { width: 520, height: 460 },
      start: [470, 200],
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at('a[href$="#agent-on-site"]', 0.8, 0.7), 0.7);
        await stage.hold(0.5);
        await stage.press();
        await stage.hold(2);
      }
    }),
    'docs-fold': reading({
      covers: ['docs-fold'],
      path: '/docs/fix/camera-not-loading',
      parts: ['#one-camera'],
      top: 60,
      viewport: { width: 640, height: 460 },
      start: [420, 160],
      play: async stage => {
        await stage.hold(0.4);
        await stage.click('#one-camera > summary', { across: 0.8, down: 0.75, seconds: 0.7 });
        await stage.hold(1.8);
        await stage.press();
        await stage.hold(1.1);
      }
    }),
    'docs-checklist': reading({
      covers: ['docs-checklist'],
      parts: ['article section[aria-labelledby$="checklist"] ul'],
      top: 60,
      viewport: { width: 480, height: 420 },
      start: [330, 185],
      play: async stage => {
        const line = (n: number) => `article section[aria-labelledby$="checklist"] li:nth-child(${n}) label`;
        await stage.hold(0.4);
        await stage.click(line(1), { across: 0.9, down: 0.6, seconds: 0.7 });
        await stage.hold(0.6);
        await stage.click(line(2), { across: 0.9, down: 0.6, seconds: 0.5 });
        await stage.hold(1.6);
      }
    }),
    'docs-copy-link': reading({
      covers: ['docs-copy-link'],
      parts: [`${ASIDE} button`],
      top: 80,
      viewport: { width: 480, height: 420 },
      start: [170, 150],
      arrange: async page => void (await page.context().grantPermissions(['clipboard-write'])),
      play: async stage => {
        await stage.hold(0.5);
        await stage.click(`${ASIDE} button`, { ...press, seconds: 0.6 });
        await stage.hold(2.6);
      }
    }),
    'docs-side-sticky': reading({
      covers: ['docs-side-sticky'],
      parts: ['article ol:not(.list-decimal) > li > div', ASIDE],
      without: [
        'article > header',
        'article ol:not(.list-decimal) > li:not(:nth-child(2))',
        'article section',
        'article details',
        // Enough of each column to see one stay and the other go.
        'article ol.list-decimal > li:nth-child(n + 3)',
        `${ASIDE} > :last-child`
      ],
      viewport: { width: 1024, height: 520 },
      start: [655, 250],
      // As wide as it needs to be for two columns, and no wider; and as long as the whole of it is.
      arrange: async page =>
        void (await page.addStyleTag({
          content: 'article { max-width: 860px !important } article > div { min-height: 1100px }'
        })),
      play: async stage => {
        await stage.hold(0.6);
        await stage.scroll(90, 0.7);
        await stage.hold(0.3);
        await stage.scroll(150, 1.1);
        await stage.hold(1.4);
      }
    }),
    'docs-links': reading({
      covers: ['docs-links'],
      ready: 'article',
      parts: ['article details li', `${ASIDE} > :first-child p:not(:first-child)`, 'article #show'],
      top: 60,
      viewport: { width: 480, height: 420 },
      start: [400, 260],
      arrange: async page =>
        page.evaluate(() => void document.querySelector('article details')!.setAttribute('open', '')),
      play: async stage => {
        await stage.hold(0.4);
        await stage.move(await stage.at('article details li a', 0.85, 0.8), 0.6);
        await stage.hold(0.5);
        await stage.move(await stage.at(`${ASIDE} a[href$="#output"]`, 0.5, 0.85), 0.6);
        await stage.hold(0.5);
        const term = `${ASIDE} a[href$="#show"]`;
        await stage.move(await stage.at(term, 0.7, 0.85), 0.5);
        await stage.hold(0.5);
        await stage.press();
        await stage.page.waitForTimeout(400);
        await until(stage, 'article #show');
        await stage.hold(1.7);
      }
    })
  }
};
