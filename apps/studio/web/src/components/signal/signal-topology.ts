import type {
  SignalBroadcast,
  SignalChannel,
  SignalNetwork,
  SignalSource,
  SignalStatus,
  SignalSubgroup,
  SignalSystem
} from '@/components/signal/signal-system';

export interface SignalLink {
  from: string;
  to: string;
  status: SignalStatus;
  off?: boolean;
  via: string[];
  curved?: boolean;
}

export interface SourceView extends SignalSource {
  /** Its health as seen: unknown when its network's agent can't be reached. */
  seen: SignalStatus;
}

export interface SubgroupView {
  id: string;
  name: string;
  sources: SourceView[];
  /** Its health at a glance: as its network's, but it has no agent of its own to be down. */
  status: SignalStatus;
  trouble: string | null;
  stopped: SourceView[];
}

/** A network and its cameras; or the ingests, which are no network's and are always listed one by one. */
export interface GroupView {
  id: string;
  name: string;
  network: SignalNetwork | null;
  /** Its agent can't be reached: nothing in it can be seen. */
  down: boolean;
  status: SignalStatus;
  trouble: string | null;
  /** Every member, grouped or not. */
  sources: SourceView[];
  stopped: SourceView[];
  subgroups: SubgroupView[];
  ungrouped: SourceView[];
}

export interface SignalTopology {
  system: SignalSystem;
  groups: GroupView[];
  links: SignalLink[];
  onPage: ReadonlySet<string>;
}

const INGESTS_ID = 'ingests';

export const joinId = (group: string) => `join-${group}`;

const notSending = (sources: SourceView[]) => sources.filter(source => source.seen === 'failing').length;

/** Those with something wrong first, each lot in the order it came in. */
export function troubledFirst<T>(things: T[], troubled: (thing: T) => boolean): T[] {
  return [...things.filter(troubled), ...things.filter(thing => !troubled(thing))];
}

const sourceTroubled = (source: SourceView) => sourceTrouble(source) !== null;

function subgroupOf(subgroup: SignalSubgroup, members: SourceView[], down: boolean): SubgroupView {
  const sources = troubledFirst(
    members.filter(source => subgroup.cameras.includes(source.id)),
    sourceTroubled
  );
  const failing = notSending(sources);
  const status: SignalStatus = down ? 'unknown' : failing > 0 ? 'degraded' : 'ok';
  return {
    id: subgroup.id,
    name: subgroup.name,
    sources,
    status,
    trouble: failing > 0 ? `${String(failing)} not sending` : null,
    stopped: sources.filter(sourceTroubled)
  };
}

function networkGroup(system: SignalSystem, network: SignalNetwork): GroupView {
  const down = network.status === 'failing';
  const sources = troubledFirst(
    system.cameras
      .filter(camera => camera.network === network.id)
      .map((camera): SourceView => ({ ...camera, seen: down ? 'unknown' : camera.status })),
    sourceTroubled
  );
  const subgroups = troubledFirst(
    system.subgroups
      .filter(subgroup => subgroup.network === network.id)
      .map(subgroup => subgroupOf(subgroup, sources, down)),
    subgroup => subgroup.trouble !== null
  );
  const grouped = new Set(subgroups.flatMap(subgroup => subgroup.sources.map(source => source.id)));
  const failing = notSending(sources);
  const status: SignalStatus = down ? 'failing' : failing > 0 ? 'degraded' : 'ok';
  const stopped = failing > 0 ? `${String(failing)} not sending` : null;
  return {
    id: network.id,
    name: network.name,
    network,
    down,
    status,
    trouble: down ? `${network.agent} not answering` : stopped,
    sources,
    stopped: sources.filter(sourceTroubled),
    subgroups,
    ungrouped: sources.filter(source => !grouped.has(source.id))
  };
}

function ingestGroup(system: SignalSystem): GroupView {
  const sources = troubledFirst(
    system.ingests.map((ingest): SourceView => ({ ...ingest, seen: ingest.status })),
    sourceTroubled
  );
  return {
    id: INGESTS_ID,
    name: 'Ingests',
    network: null,
    down: false,
    status: notSending(sources) > 0 ? 'degraded' : 'ok',
    trouble: null,
    sources,
    stopped: sources.filter(sourceTroubled),
    subgroups: [],
    ungrouped: sources
  };
}

interface Feed {
  id: string;
  group: string;
  status: SignalStatus;
  sources: SourceView[];
}

interface Reach {
  to: string;
  rail: string;
}

function reachOf(system: SignalSystem, sources: SourceView[], first: string): Reach[] {
  return system.broadcasts.flatMap(broadcast => {
    const feeding = sources.filter(source => source.feeds.includes(broadcast.id));
    const rails = system.gateways
      .map(gateway => gateway.id)
      .filter(rail => feeding.some(source => (source.gateway ?? first) === rail));
    return rails.map(rail => ({ to: broadcast.id, rail }));
  });
}

function feedsOf(groups: GroupView[], open: string[]): Feed[] {
  return groups.flatMap((group): Feed[] => {
    const single = (source: SourceView): Feed => ({
      id: source.id,
      group: group.id,
      status: source.seen,
      sources: [source]
    });
    const own: Feed[] =
      group.network === null ? [] : [{ id: group.id, group: group.id, status: group.status, sources: group.sources }];
    if (group.network !== null && !open.includes(group.id)) return [...own, ...group.stopped.map(single)];
    const within = group.subgroups.flatMap((subgroup): Feed[] => [
      { id: subgroup.id, group: group.id, status: subgroup.status, sources: subgroup.sources },
      ...(open.includes(subgroup.id) ? subgroup.sources : subgroup.stopped).map(single)
    ]);
    return [...own, ...within, ...group.ungrouped.map(single)];
  });
}

function linksOf(system: SignalSystem, feeds: Feed[]): SignalLink[] {
  const first = system.gateways[0]?.id ?? 'gateway';
  const broadcastStatus = new Map(system.broadcasts.map(broadcast => [broadcast.id, broadcast.status]));
  const onward = system.channels.map((channel): SignalLink => ({
    from: channel.broadcast,
    to: channel.id,
    status: channel.status,
    off: channel.off,
    via: []
  }));
  const inward = feeds.flatMap(feed => {
    const within = feed.group !== feed.id && feed.group !== INGESTS_ID;
    return reachOf(system, feed.sources, first).map(({ to, rail }): SignalLink => ({
      from: feed.id,
      to,
      status: broadcastStatus.get(to) === 'failing' ? 'affected' : feed.status,
      via: within ? [joinId(feed.group), rail] : [rail],
      curved: !within
    }));
  });
  return [...onward, ...inward];
}

export function topologyOf(system: SignalSystem, open: string[]): SignalTopology {
  const ingests = system.ingests.length > 0 ? [ingestGroup(system)] : [];
  const groups = [...system.networks.map(network => networkGroup(system, network)), ...ingests];
  const feeds = feedsOf(groups, open);
  return {
    system,
    groups,
    links: linksOf(system, feeds),
    onPage: new Set([
      ...system.channels.map(channel => channel.id),
      ...system.broadcasts.map(broadcast => broadcast.id),
      ...feeds.map(feed => feed.id)
    ])
  };
}

/** Every node a link path runs through from `id`: all it is fed by, and all it feeds. */
export function pathThrough(id: string, links: SignalLink[]): Set<string> {
  const reached = new Set([id]);
  const walk = (start: string, next: (link: SignalLink) => string) => {
    const queue = [start];
    while (queue.length > 0) {
      const current = queue.pop();
      for (const link of links) {
        if (next(link) !== current) continue;
        const neighbour = link.from === current ? link.to : link.from;
        if (reached.has(neighbour)) continue;
        reached.add(neighbour);
        queue.push(neighbour);
      }
    }
  };
  walk(id, link => link.from);
  walk(id, link => link.to);
  return reached;
}

/** What's picked, and what that keeps in full while the rest fades. */
export interface SignalFocus {
  picked: string | null;
  path: ReadonlySet<string> | null;
  lit: ReadonlySet<string> | null;
}

export const NO_FOCUS: SignalFocus = { picked: null, path: null, lit: null };

export function focusOf(topology: SignalTopology, picked: string | null): SignalFocus {
  if (picked === null || !topology.onPage.has(picked)) return NO_FOCUS;
  const path = pathThrough(picked, topology.links);
  const holds = (sources: SourceView[]) => sources.some(source => path.has(source.id));
  const holders = topology.groups.flatMap(group => [
    ...(holds(group.sources) ? [group.id] : []),
    ...group.subgroups.filter(subgroup => holds(subgroup.sources)).map(subgroup => subgroup.id)
  ]);
  return { picked, path, lit: new Set([...path, ...holders]) };
}

export interface SignalTrouble {
  tone: 'warning' | 'destructive';
  text: string;
}

export function channelTrouble(channel: SignalChannel): SignalTrouble | null {
  if (channel.status === 'degraded') return { tone: 'warning', text: 'Dropping frames' };
  if (channel.status === 'failing') return { tone: 'destructive', text: 'Not sending' };
  if (channel.status === 'affected') return { tone: 'destructive', text: 'Its broadcast is down' };
  return null;
}

export const broadcastTrouble = (broadcast: SignalBroadcast) =>
  broadcast.status === 'failing' ? 'Renderer not answering' : null;

export const sourceTrouble = (source: SourceView) => (source.seen === 'failing' ? 'Not sending' : null);

export const channelTroubled = (channel: SignalChannel) => channelTrouble(channel) !== null;
export const broadcastTroubled = (broadcast: SignalBroadcast) => broadcastTrouble(broadcast) !== null;
export const groupTroubled = (group: GroupView) => group.trouble !== null;
