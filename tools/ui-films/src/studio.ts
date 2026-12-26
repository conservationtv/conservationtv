import { readFileSync } from 'node:fs';
import type { Page } from 'playwright';
import { originOf } from './apps.ts';

// The studio, opened on the scenarios' typical world.

export const ORGANISATION = '0199142a-032a-77d3-b16d-6eaedbde6aad';
export const SHOW = '019b4ed0-4883-76ce-b8d7-d00365a38000';

/** Every permission the studio's contract names. */
const PERMISSIONS = [
  ...readFileSync(
    new URL('../../../apps/studio/sdk/src/versions/organisations.access.get-v2/zod.gen.ts', import.meta.url),
    'utf8'
  )
    .split('permissions: z.array(z.enum([')[1]
    .split(']')[0]
    .matchAll(/'([^']+)'/gu)
].map(match => match[1]);

/** Loads every font the page may come to use, so none arrives in the middle of a film. */
export const loadFonts = (page: Page) =>
  page.evaluate(async () => {
    await Promise.all([...document.fonts].map(face => face.load().catch(() => undefined)));
  });

/** A page of the studio, on the typical world, once it has stopped arriving. */
export async function openStudio(page: Page, path: string, ready: string) {
  // What the mock API doesn't answer yet. The films are all seen as an administrator, who may do anything, of an
  // organisation that has finished getting started and has its shows' default frames.
  const answers: [RegExp, unknown][] = [
    [/\/organisations\/[^/]+\/access$/u, { permissions: PERMISSIONS, changesAt: null }],
    [/\/organisations\/[^/]+\/setup$/u, { step: null }],
    [/\/organisations\/[^/]+\/controller$/u, { agents: [], decisions: [] }],
    [/\/shows\/[^/]+\/frames$/u, { frames: [2, 3, 4, 5, 6].map(slots => ({ slots, frame: 'default', url: null })) }]
  ];
  for (const [url, json] of answers) await page.route(url, route => route.fulfill({ json }));
  await page.context().addCookies([{ name: 'scenario', value: 'typical', url: originOf('studio') }]);
  await page.goto(`${originOf('studio')}/organisations/${ORGANISATION}${path}`);
  await page.locator(ready).first().waitFor();
  await loadFonts(page);
  // What draws itself in as the page opens is a film of its own.
  await page.waitForTimeout(3500);
}
