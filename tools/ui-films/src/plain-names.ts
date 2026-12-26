import { registerHooks } from 'node:module';

// Records films with plain names for what is in their world, in place of a sanctuary's, so what each thing is reads at
// once: `pnpm record:plain <film…>`. Loaded before anything else, in the recorder and in the studio's server alike, it
// changes the names in the films' own code and in what the world is generated from; neither is changed on disk.

/** Each name, and what it is called instead: a longer one before what begins it. */
const NAMES: [string, string][] = [
  ['Simulo Sanctuary', 'Demo organisation'],
  ['Simulo', 'Demo'],
  ['simulosanctuary', 'mychannel'],
  ['alex.morgan@example.org', 'you@example.org'],
  ['night.team@example.org', 'team@example.org'],
  ['night.team', 'team'],
  // Where things are, and what runs there.
  ['Hilltop Enclosure', 'Main site'],
  ['Hilltop', 'Main site'],
  ['Riverside', 'Second site'],
  ['hilltop-enclosure-pi-1', 'Site computer'],
  ['hilltop-enclosure-pi-2', 'Spare computer'],
  ['riverside-pi-1', 'Streaming computer'],
  ['gatehouse-mini', 'Backup computer'],
  ['Hide laptop', 'Office laptop'],
  // Cameras, in the order the show has them.
  ['Hedgehog wide', 'Camera 1'],
  ['Badger overhead', 'Camera 2'],
  ['Badger', 'Camera 2'],
  ['Kestrel close-up', 'Camera 3'],
  ['Feeding station close-up', 'Camera 4'],
  ['Feeding station', 'Camera 4'],
  ['Capybara east', 'Camera 5'],
  ['Flamingo cam', 'Camera 6'],
  ['HEDG', 'CAM1'],
  ['BADG', 'CAM2'],
  ['KEST', 'CAM3'],
  ['FEED', 'CAM4'],
  ['CAPY', 'CAM5'],
  ['FLAM', 'CAM6'],
  ['Otter holt', 'Entrance camera'],
  ['Barn owl box', 'Garden camera'],
  ['Field phone', 'Phone'],
  // What goes out.
  ['Night watch — OBS', 'Main output'],
  ['Night watch', 'Main show'],
  ['Live from the sanctuary — OBS', 'Second output'],
  ['Live from the sanctuary — Main', 'Second output'],
  ['Live from the sanctuary — Backup', 'Second output'],
  ['Live from the sanctuary', 'Second show'],
  ['Feeding time', 'Banner']
];
/** Presets, whose names are words that code uses too: only where they are whole strings. */
const PRESETS: [string, string][] = [
  ['sett', 'close-up'],
  ['pond', 'left'],
  ['far trees', 'far away'],
  ['feeder', 'right'],
  ['ridge', 'wide']
];

const called = new Map([...NAMES, ...PRESETS.map(([from, to]) => [`'${from}'`, `'${to}'`] as const)]);
const any = new RegExp(
  [...called.keys()]
    .map(name => (name.startsWith("'") ? name : `(?<![\\w-])${name.replaceAll('.', '\\.')}(?![\\w-])`))
    .join('|'),
  'gu'
);
const plain = (text: string) => text.replaceAll(any, name => called.get(name) ?? name);

/** A name, or what holds some, in plain words. */
const plainly = (made: unknown): unknown => {
  if (typeof made === 'string') return plain(made);
  if (typeof made !== 'object' || made === null) return made;
  return Object.fromEntries(Object.entries(made).map(([key, value]) => [key, plainly(value)]));
};
const before = new Map(NAMES.toReversed().map(([from, to]) => [to, from]));

/** Has the world's namer answer in plain words. It is asked with the names it knows, as it chooses others by them. */
function rename(namer: { prototype: object }) {
  for (const key of Object.getOwnPropertyNames(namer.prototype)) {
    const was: unknown = Reflect.get(namer.prototype, key);
    if (key === 'constructor' || key === 'styled' || typeof was !== 'function') continue;
    Reflect.set(namer.prototype, key, function (this: unknown, ...asked: unknown[]) {
      return plainly(
        was.apply(
          this,
          asked.map(each => (typeof each === 'string' ? (before.get(each) ?? each) : each))
        )
      );
    });
  }
}
Object.assign(globalThis, { filmRename: rename });

const HERE = new URL('.', import.meta.url).href;
const NAMER = '/apps/studio/scenarios/src/world/names.ts';
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    const [path] = url.split('?');
    const ours = path.startsWith(HERE) && path !== import.meta.url;
    if ((!ours && !path.endsWith(NAMER)) || !loaded.source) return loaded;
    const source = typeof loaded.source === 'string' ? loaded.source : new TextDecoder().decode(loaded.source);
    return { ...loaded, source: ours ? plain(source) : `${source}\nglobalThis.filmRename(Namer);\n` };
  }
});
