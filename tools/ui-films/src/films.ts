import { readdirSync, readFileSync } from 'node:fs';
import type { Area, Film } from './film.ts';

// Every film there is, from the files of src/films/, and which of the interactions they leave to be filmed.

const folder = new URL('films/', import.meta.url);

const areas = await Promise.all(
  readdirSync(folder)
    .filter(file => file.endsWith('.ts'))
    .map(async file => {
      // SAFETY: every file of src/films/ exports its films as `area`, which its own annotation holds it to.
      const { area } = (await import(new URL(file, folder).href)) as AreaModule;
      return area;
    })
);

interface AreaModule {
  area: Area;
}

interface Interaction {
  id: string;
}

const films = areas.flatMap(({ films: own }) => Object.entries(own));
const named = films.map(([id]) => id);
const twice = named.filter((id, i) => named.indexOf(id) !== i);
if (twice.length > 0) throw new Error(`Two films are called ${twice.join(', ')}`);

export const FILMS = new Map<string, Film>(films);

/** The entries no film shows and nothing says why, and those named that aren't in the list. */
export function coverage() {
  const file = new URL('../interactions/interactions.json', import.meta.url);
  // SAFETY: scripts/interactions.py writes the list, each entry with its id.
  const listed = (JSON.parse(readFileSync(file, 'utf8')) as Interaction[]).map(({ id }) => id);
  const leftOut = areas.flatMap(area => Object.keys(area.leftOut ?? {}));
  const shown = films.flatMap(([, { covers }]) => covers);
  const said = new Set([...shown, ...leftOut]);
  return {
    listed: listed.length,
    shown: listed.filter(id => shown.includes(id)).length,
    leftOut: leftOut.length,
    missing: listed.filter(id => !said.has(id)),
    unknown: [...said].filter(id => !listed.includes(id))
  };
}
