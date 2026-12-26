import { registerHooks } from 'node:module';

// Records films with plain names for what is in their world, in place of a sanctuary's, so what each thing is reads at
// once: `pnpm record:plain <film…>`. Loaded before anything else, in the recorder and in the studio's server alike, it
// changes the names in the films' own code and in what the world is generated from; neither is changed on disk.

/** Each name, and what it is called instead: a longer one before what begins it. */
const NAMES: [string, string][] = [
  ['Simulo Sanctuary', 'Example Sanctuary'],
  ['Simulo', 'Example'],
  ['simulosanctuary', 'examplesanctuary'],
  ['alex.morgan@example.org', 'you@example.org'],
  ['night.team@example.org', 'team@example.org'],
  ['night.team', 'team'],
  // Where things are, and what runs there.
  ['Hilltop Enclosure', 'Office'],
  ['Hilltop', 'Office'],
  ['Riverside', 'Vet Centre'],
  ['hilltop-enclosure-pi-1', 'Site computer'],
  ['hilltop-enclosure-pi-2', 'Spare computer'],
  ['riverside-pi-1', 'Streaming computer'],
  ['gatehouse-mini', 'Backup computer'],
  ['Hide laptop', 'Office PC'],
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
  ['Night watch — OBS', 'Main stream'],
  ['Night watch', 'Main show'],
  ['Live from the sanctuary — OBS', 'Vertical social media stream'],
  ['Live from the sanctuary — Main', 'Vertical social media stream'],
  ['Live from the sanctuary — Backup', 'Vertical social media stream'],
  ['Live from the sanctuary', 'Second show'],
  ['Feeding time at 5 pm', 'Next feeding: 5 pm'],
  ['Feeding time', 'Schedule']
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

/** What the world knows a thing as, whose other names it chooses by that one. */
const known = new Map(NAMES.toReversed().map(([from, to]) => [to, from]));
const knownAs = (name: string) => known.get(name) ?? name;

interface ChannelName {
  name: string;
  login: string | null;
}

/** What names the world's things: `Namer` in apps/studio/scenarios/src/world/names.ts, by what is renamed of it. */
interface Namer {
  organisation: (this: Namer, index: number) => string;
  network: (this: Namer, index: number) => string;
  agent: (this: Namer, networkName: string, index: number) => string;
  camera: (this: Namer, index: number) => string;
  gateway: (this: Namer, networkName: string, index: number) => string;
  show: (this: Namer, index: number) => string;
  output: (this: Namer, showName: string | null, index: number) => string;
  channel: (this: Namer, index: number, kind: 'twitch' | 'rtmp') => ChannelName;
}

/** Has the world's namer answer in plain words. */
function rename(namer: Namer) {
  const { organisation, network, agent, camera, gateway, show, output, channel } = namer;
  namer.organisation = function (index) {
    return plain(organisation.call(this, index));
  };
  namer.network = function (index) {
    return plain(network.call(this, index));
  };
  namer.agent = function (networkName, index) {
    return plain(agent.call(this, knownAs(networkName), index));
  };
  namer.camera = function (index) {
    return plain(camera.call(this, index));
  };
  namer.gateway = function (networkName, index) {
    return plain(gateway.call(this, knownAs(networkName), index));
  };
  namer.show = function (index) {
    return plain(show.call(this, index));
  };
  namer.output = function (showName, index) {
    return plain(output.call(this, showName && knownAs(showName), index));
  };
  namer.channel = function (index, kind) {
    const { name, login } = channel.call(this, index, kind);
    return { name: plain(name), login: login && plain(login) };
  };
}
Object.assign(globalThis, { filmRename: rename });

const HERE = new URL('.', import.meta.url).href;
const NAMER = '/apps/studio/scenarios/src/world/names.ts';
registerHooks({
  load(url, context, nextLoad) {
    const loaded = nextLoad(url, context);
    const [path] = url.split('?');
    const source = () => loaded.source?.toString() ?? '';
    if (path.endsWith(NAMER)) return { ...loaded, source: `${source()}\nglobalThis.filmRename(Namer.prototype);\n` };
    if (path.startsWith(HERE) && path !== import.meta.url) return { ...loaded, source: plain(source()) };
    return loaded;
  }
});
