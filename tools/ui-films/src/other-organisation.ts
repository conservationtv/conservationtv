import type { Page } from 'playwright';
import { change, type JsonObject } from './answers.ts';
import { ORGANISATION } from './studio.ts';

// A second organisation for the account to be in.

export const OTHER = '019a4b7c-52d0-7c11-9a0e-2d1c7b9e4f20';
const other = { id: OTHER, name: 'Riverbank Trust' };

interface OrganisationsSaid extends JsonObject {
  organisations: JsonObject[];
}

/**
 * Has the made-up world answer for a second organisation too: the first one's things, under its name. Once the
 * account has `left` the first, it is only in the second.
 */
export async function answerOther(page: Page, left = () => false) {
  await change<OrganisationsSaid>(page, /\/w\/typical\/organisations$/u, ({ organisations }) => ({
    organisations: [...(left() ? [] : organisations), { ...organisations[0], ...other }]
  }));
  await page.route(new RegExp(`/w/typical/organisations/${OTHER}(/|$)`, 'u'), async route => {
    // What every studio film is answered, whatever the organisation.
    if (/\/(access|setup|controller|frames)$/u.test(route.request().url())) return route.fallback();
    const response = await route.fetch({ url: route.request().url().replace(OTHER, ORGANISATION) });
    const body = (await response.text()).replaceAll(ORGANISATION, OTHER).replaceAll('Simulo Sanctuary', other.name);
    return route.fulfill({ response, body });
  });
}
