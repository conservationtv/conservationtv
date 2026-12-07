import {
  channelSubject,
  deviceSubject,
  exposureSubject,
  forwardSubject,
  previewSubject,
  programSubject,
  recorderSubject
} from '@conservationtv/reports';
import { HeardRule } from '../plan/rules.ts';
import type { AgentPlan, Plan } from '../plan/schemas.ts';
import type { Activity, Health } from './health.ts';

/**
 * How a subject is doing, its upstream considered. `healthy`, `degraded` and `failing` are its own (`failing` is
 * reporting unhealthy, or gone quiet); `affected` is fed by something failing; `idle` and `off` aren't judged, since
 * nothing asks for it or it is switched off; `unknown` has reported nothing to judge by.
 */
export const STATUSES = ['healthy', 'degraded', 'failing', 'affected', 'idle', 'off', 'unknown'] as const;
export type Status = (typeof STATUSES)[number];

export interface StateInput {
  subjectId: string;
  health: Health;
  activity: Activity;
  freshness: 'fresh' | 'stale';
  observedAt: Date;
  state: StateFindings;
}
interface StateFindings {
  findings: FindingInput[];
}
interface FindingInput {
  health: Health;
  summary: string;
}

interface ExposureInput {
  id: string;
  gatewayId: string;
  upstreamExposureId: string | null;
}
interface StreamInput {
  id: string;
  name: string;
  sourceDeviceId: string | null;
  exposures: ExposureInput[];
}
interface NamedInput {
  id: string;
  name: string;
}
interface ShowInput extends NamedInput {
  streams: string[];
}
interface OutputDeviceInput {
  deviceId: string;
}
interface ForwardInput {
  id: string;
  channelId: string;
  enabled: boolean;
}
interface PreviewInput {
  id: string;
  gatewayId: string;
}
interface OutputInput extends NamedInput {
  showId: string | null;
  device: OutputDeviceInput | null;
  forwards: ForwardInput[];
  previews: PreviewInput[];
  recorders: Identified[];
}
interface Identified {
  id: string;
}
interface DeviceInput extends NamedInput {
  kind: string;
}
interface CameraInput {
  id: string;
  state: string;
}

interface GatewayInput extends NamedInput {
  /** The network it is on: null on the internet. */
  networkId: string | null;
}
/** What the plan says of one delivery: whether it runs, and the agent watching it, if any. */
export interface PlannedDelivery {
  id: string;
  runs: boolean;
  watchedBy: string | null;
}

/** What the status reads of a plan: each stream's delivery, and the cameras its agents probe. */
export function plannedStatus(planned: Plan, agents: readonly AgentPlan[]): PlannedStatus {
  const deliveries = planned.legs
    .filter(leg => leg.signal.kind === 'stream')
    .map(leg => ({
      id: leg.id,
      runs: leg.runs,
      watchedBy: leg.observer.means === 'none' ? null : leg.observer.agentId
    }));
  return { deliveries, probedCameraIds: [...new Set(agents.flatMap(agent => agent.probes))] };
}

export interface PlannedStatus {
  deliveries: PlannedDelivery[];
  probedCameraIds: string[];
}

export interface StatusInputs {
  devices: DeviceInput[];
  cameras: CameraInput[];
  gateways: GatewayInput[];
  streams: StreamInput[];
  shows: ShowInput[];
  outputs: OutputInput[];
  channels: NamedInput[];
  states: StateInput[];
  /**
   * The organisation's plan, for each of its streams' deliveries (src/plan/plan.ts): whether it runs, and which agent
   * watches it. A delivery the plan does not have is taken not to run.
   */
  deliveries: readonly PlannedDelivery[];
  probedCameraIds: readonly string[];
}

interface Node {
  subjectId: string;
  kind: string;
  name: string;
  fedBy: string[];
  unreported?: string;
}

interface PlacedNode extends Node {
  unwatched?: string;
}

type Unheard = Pick<PlacedNode, 'unreported' | 'unwatched'>;

export interface SubjectStatus extends Node {
  status: Status;
  own: Status;
  /** Null when no state has been derived for it. */
  health: Health | null;
  activity: Activity | null;
  freshness: 'fresh' | 'stale' | null;
  reasons: string[];
  causedBy: string[];
}

export type GroupStatus = Exclude<Status, 'affected'>;

export interface Group {
  id: string;
  name: string;
  status: GroupStatus;
  summary: string;
  subjectIds: string[];
  causes: string[];
}

export interface Affected {
  kind: 'stream' | 'show' | 'output' | 'channel';
  id: string;
  name: string;
}

export interface Problem {
  subjectId: string;
  kind: string;
  name: string;
  status: 'failing' | 'degraded';
  reasons: string[];
  affects: Affected[];
}

export interface OrganisationStatus {
  status: GroupStatus;
  /** The whole in a sentence or two. */
  summary: string;
  problems: Problem[];
  streams: Group[];
  shows: Group[];
  outputs: Group[];
  channels: Group[];
  subjects: SubjectStatus[];
}

function unheardStatus(state: StateInput | undefined, unheard: Unheard): Status | undefined {
  if (state?.freshness === 'fresh') return undefined;
  if (unheard.unreported !== undefined) return 'off';
  return unheard.unwatched === undefined ? undefined : 'unknown';
}

function ownStatus(state: StateInput | undefined, unheard: Unheard): Status {
  const silent = unheardStatus(state, unheard);
  if (silent !== undefined) return silent;
  if (state === undefined) return 'unknown';
  if (state.activity === 'off') return 'off';
  if (state.freshness === 'stale') return 'failing';
  return state.activity === 'idle' ? 'idle' : HEALTH_STATUS[state.health];
}

/** Whether a subject is failing by its own state, whatever feeds it: reporting unhealthy, or gone quiet. */
export function isFailing(state: StateInput | undefined): boolean {
  return ownStatus(state, {}) === 'failing';
}

/** A stream as `streamOffline` judges it: its source, and its deliveries. */
export interface StreamSubjectsInput {
  sourceDeviceId: string | null;
  exposures: Identified[];
}

/**
 * Whether a stream is offline to whoever reads it, as a show's card says (docs/shows.md): its source is failing, or
 * every delivery of it is, each by its own state (failing is reporting unhealthy, or gone quiet). A stream with no
 * deliveries, or one nothing has said anything of, is not: it may yet start.
 */
export function streamOffline(stream: StreamSubjectsInput, states: ReadonlyMap<string, StateInput>): boolean {
  const failing = (subjectId: string) => isFailing(states.get(subjectId));
  if (stream.sourceDeviceId !== null && failing(deviceSubject(stream.sourceDeviceId))) return true;
  return stream.exposures.length > 0 && stream.exposures.every(exposure => failing(exposureSubject(exposure.id)));
}

const HEALTH_STATUS = {
  healthy: 'healthy',
  degraded: 'degraded',
  unhealthy: 'failing',
  unknown: 'unknown'
} satisfies Record<Health, Status>;

function reasonsOf(node: PlacedNode, state: StateInput | undefined, own: Status): string[] {
  if (node.unreported !== undefined && state?.freshness !== 'fresh') return [node.unreported];
  if (node.unwatched !== undefined && state?.freshness !== 'fresh') return [node.unwatched];
  if (state === undefined) return [];
  if (state.freshness === 'stale' && own === 'failing')
    return [`Stopped reporting: last heard from at ${state.observedAt.toISOString()}`];
  return state.state.findings.filter(finding => finding.health !== 'healthy').map(finding => finding.summary);
}

const DOWN = {
  healthy: false,
  degraded: false,
  failing: true,
  affected: true,
  idle: false,
  off: false,
  unknown: false
} satisfies Record<Status, boolean>;

const TROUBLED = {
  healthy: false,
  degraded: true,
  failing: true,
  affected: true,
  idle: false,
  off: false,
  unknown: false
} satisfies Record<Status, boolean>;

function switchedOff(deviceId: string | null, cameras: CameraInput[]): string | undefined {
  const camera = cameras.find(candidate => candidate.id === deviceId);
  return camera !== undefined && camera.state !== 'enabled' ? 'Switched off' : undefined;
}

function sourceNode(stream: StreamInput, { devices, cameras }: StatusInputs, probed: boolean): Node | undefined {
  const source = devices.find(device => device.id === stream.sourceDeviceId);
  if (source === undefined) return undefined;
  const kind = source.kind === 'camera' ? 'Camera' : 'Source';
  const unreported =
    switchedOff(source.id, cameras) ?? (probed ? undefined : 'No agent delivers its stream, so nothing probes it');
  return { subjectId: deviceSubject(source.id), kind, name: source.name, fedBy: [], unreported };
}

function unheardOf(planned: PlannedDelivery | undefined): Unheard {
  const { says, why } = HeardRule({ runs: planned?.runs ?? false, watchedBy: planned?.watchedBy ?? null });
  if (says === 'reported' || why === null) return {};
  return says === 'off' ? { unreported: why } : { unwatched: why };
}

function streamNodes(stream: StreamInput, inputs: StatusInputs): PlacedNode[] {
  const planned = new Map(inputs.deliveries.map(delivery => [delivery.id, delivery]));
  const probed = stream.sourceDeviceId !== null && inputs.probedCameraIds.includes(stream.sourceDeviceId);
  const source = sourceNode(stream, inputs, probed);
  const cameraOff =
    switchedOff(stream.sourceDeviceId, inputs.cameras) === undefined ? undefined : 'Its camera is switched off';
  const exposures = stream.exposures.map((exposure): PlacedNode => {
    const gateway = inputs.gateways.find(candidate => candidate.id === exposure.gatewayId);
    const upstream = stream.exposures.find(candidate => candidate.id === exposure.upstreamExposureId);
    const feeder = upstream === undefined ? source?.subjectId : exposureSubject(upstream.id);
    const node = {
      subjectId: exposureSubject(exposure.id),
      kind: `Delivery to ${gateway?.name ?? 'a gateway'}`,
      name: stream.name,
      fedBy: feeder === undefined ? [] : [feeder]
    };
    if (cameraOff !== undefined) return { ...node, unreported: cameraOff };
    return { ...node, ...unheardOf(planned.get(exposure.id)) };
  });
  return source === undefined ? exposures : [source, ...exposures];
}

function agentNode(output: OutputInput, devices: DeviceInput[]): Node | undefined {
  const agent = devices.find(device => device.id === output.device?.deviceId);
  if (agent === undefined) return undefined;
  return { subjectId: deviceSubject(agent.id), kind: 'Agent', name: agent.name, fedBy: [] };
}

function unrun(output: OutputInput): string | undefined {
  return output.device === null ? 'No agent runs its output' : undefined;
}

function programmeParts(output: OutputInput, { gateways, channels }: StatusInputs): Node[] {
  const fedBy = [programSubject(output.id)];
  const name = output.name;
  const unreported = unrun(output);
  const forwards = output.forwards.map((forward): Node => {
    const channel = channels.find(candidate => candidate.id === forward.channelId);
    const kind = `Forward to ${channel?.name ?? 'a channel'}`;
    // A forward that is switched off isn't sent to the output's agent, so nothing reports about it.
    const reason = forward.enabled ? unreported : 'Switched off';
    return { subjectId: forwardSubject(forward.id), kind, name, fedBy, unreported: reason };
  });
  const previews = output.previews.map((preview): Node => {
    const gateway = gateways.find(candidate => candidate.id === preview.gatewayId);
    const kind = `Preview at ${gateway?.name ?? 'a gateway'}`;
    return { subjectId: previewSubject(preview.id), kind, name, fedBy, unreported };
  });
  const recorders = output.recorders.map((recorder): Node => {
    return { subjectId: recorderSubject(recorder.id), kind: 'Recorder', name, fedBy, unreported };
  });
  return [...forwards, ...previews, ...recorders];
}

function outputNodes(output: OutputInput, inputs: StatusInputs): Node[] {
  const agent = agentNode(output, inputs.devices);
  const programme: Node = {
    subjectId: programSubject(output.id),
    kind: 'Programme',
    name: output.name,
    fedBy: agent === undefined ? [] : [agent.subjectId],
    unreported: unrun(output)
  };
  const before = agent === undefined ? [] : [agent];
  return [...before, programme, ...programmeParts(output, inputs)];
}

function channelNode(channel: NamedInput, outputs: OutputInput[]): Node {
  const feeding = outputs.flatMap(output =>
    output.forwards
      .filter(forward => forward.channelId === channel.id && forward.enabled)
      .map(forward => ({ forward, run: output.device !== null }))
  );
  return {
    subjectId: channelSubject(channel.id),
    kind: 'Channel',
    name: channel.name,
    fedBy: feeding.map(({ forward }) => forwardSubject(forward.id)),
    unreported: feeding.some(({ run }) => run) ? undefined : 'No output with an agent forwards to it'
  };
}

function settled(node: PlacedNode, state: StateInput | undefined, feeders: SubjectStatus[]): SubjectStatus {
  const own = ownStatus(state, node);
  const cut = feeders.length > 0 && feeders.every(feeder => DOWN[feeder.status]);
  const affected = cut && own !== 'off';
  const troubled = feeders.filter(feeder => TROUBLED[feeder.status]);
  const consequence = affected || (own === 'degraded' && troubled.length > 0);
  const roots = troubled.flatMap(feeder => (feeder.causedBy.length > 0 ? feeder.causedBy : [feeder.subjectId]));
  const { unwatched: _unwatched, ...shown } = node;
  return {
    ...shown,
    ...stateFields(state),
    status: affected ? 'affected' : own,
    own,
    reasons: reasonsOf(node, state, own),
    causedBy: consequence ? [...new Set(roots)] : []
  };
}

function stateFields(state: StateInput | undefined): Pick<SubjectStatus, 'health' | 'activity' | 'freshness'> {
  if (state === undefined) return { health: null, activity: null, freshness: null };
  const { health, activity, freshness } = state;
  return { health, activity, freshness };
}

function settle(nodes: Map<string, Node>, states: Map<string, StateInput>): Map<string, SubjectStatus> {
  const done = new Map<string, SubjectStatus>();
  const visit = (node: PlacedNode, path: Set<string>): SubjectStatus => {
    const known = done.get(node.subjectId);
    if (known !== undefined) return known;
    const onward = new Set([...path, node.subjectId]);
    const feeders = node.fedBy
      .filter(subjectId => !onward.has(subjectId))
      .flatMap(subjectId => {
        const feeder = nodes.get(subjectId);
        return feeder === undefined ? [] : [visit(feeder, onward)];
      });
    const status = settled(node, states.get(node.subjectId), feeders);
    done.set(node.subjectId, status);
    return status;
  };
  for (const node of nodes.values()) visit(node, new Set());
  return done;
}

function overall(statuses: Status[]): GroupStatus {
  if (statuses.some(status => DOWN[status])) return 'failing';
  for (const status of ['degraded', 'healthy', 'idle', 'off'] as const) if (statuses.includes(status)) return status;
  return 'unknown';
}

type Wording = Record<GroupStatus, string>;

const STREAM_WORDS = {
  healthy: 'Delivering',
  degraded: 'Delivering, degraded',
  failing: 'Failing',
  idle: 'Idle: nothing is asking for it',
  off: 'Switched off',
  unknown: 'No reports'
} satisfies Wording;
const SHOW_WORDS = {
  healthy: 'Every stream it places is delivering',
  degraded: 'A stream it places is degraded',
  failing: 'A stream it places is failing',
  idle: 'Nothing is watching the streams it places',
  off: 'The streams it places are switched off',
  unknown: 'No reports'
} satisfies Wording;
const OUTPUT_WORDS = {
  healthy: 'Going out',
  degraded: 'Going out, degraded',
  failing: 'Failing',
  idle: 'Idle',
  off: 'Switched off',
  unknown: 'No reports'
} satisfies Wording;
const CHANNEL_WORDS = {
  healthy: 'Live',
  degraded: 'Live, degraded',
  failing: 'Not live',
  idle: 'Idle',
  off: 'Nothing forwards to it',
  unknown: 'No reports'
} satisfies Wording;

function isRootCause({ status, causedBy }: SubjectStatus): boolean {
  return (status === 'failing' || status === 'degraded') && causedBy.length === 0;
}

function groupOf(named: NamedInput, subjectIds: string[], subjects: Map<string, SubjectStatus>, words: Wording): Group {
  const parts = subjectIds.flatMap(subjectId => subjects.get(subjectId) ?? []);
  const status = overall(parts.map(part => part.status));
  const wrong = parts.filter(isRootCause);
  const upstream = parts.flatMap(part => part.causedBy);
  const causes = [...new Set([...wrong.map(part => part.subjectId), ...upstream])];
  const names = causes.flatMap(subjectId => {
    const cause = subjects.get(subjectId);
    return cause === undefined ? [] : [`${cause.kind} (${cause.name})`];
  });
  const summary = names.length === 0 ? words[status] : `${words[status]}: ${names.join(', ')}`;
  return { id: named.id, name: named.name, status, summary, subjectIds, causes };
}

function placedSubjects(show: ShowInput, perStream: readonly StreamNodes[]): string[] {
  return show.streams.flatMap(streamId => {
    const placed = perStream.find(({ stream }) => stream.id === streamId);
    return placed === undefined ? [] : placed.nodes.map(node => node.subjectId);
  });
}

/** A stream, and its nodes in the signal's path. */
interface StreamNodes {
  stream: StreamInput;
  nodes: PlacedNode[];
}

function affectedBy(subjectId: string, groups: Record<Affected['kind'], Group[]>): Affected[] {
  const kinds = ['stream', 'show', 'output', 'channel'] as const;
  return kinds.flatMap(kind =>
    groups[kind]
      .filter(group => group.causes.includes(subjectId))
      .map(group => ({ kind, id: group.id, name: group.name }))
  );
}

function tally(groups: Group[], words: Partial<Record<GroupStatus, string>>): string {
  const order = ['failing', 'degraded', 'healthy', 'idle', 'off', 'unknown'] as const;
  const counted = order.flatMap(status => {
    const count = groups.filter(group => group.status === status).length;
    const word = words[status];
    return count === 0 || word === undefined ? [] : [`${count} ${word}`];
  });
  return counted.join(', ');
}

export function organisationStatus(inputs: StatusInputs): OrganisationStatus {
  const { devices, streams, shows, outputs, channels } = inputs;
  const states = new Map(inputs.states.map(state => [state.subjectId, state]));

  const perStream = streams.map((stream): StreamNodes => ({ stream, nodes: streamNodes(stream, inputs) }));
  const perOutput = outputs.map(output => ({ output, nodes: outputNodes(output, inputs) }));
  const perChannel = channels.map(channel => ({ channel, node: channelNode(channel, outputs) }));
  // An agent or a camera that nothing above reaches still has a status: an agent that serves a gateway, say. Other
  // devices, such as a browser, report nothing about themselves.
  const reporting = devices.filter(device => device.kind === 'agent' || device.kind === 'camera');
  const others = reporting.map((device): Node => {
    const camera = device.kind === 'camera';
    const unreported = camera
      ? (switchedOff(device.id, inputs.cameras) ?? 'No stream comes from it, so nothing probes it')
      : undefined;
    return {
      subjectId: deviceSubject(device.id),
      kind: camera ? 'Camera' : 'Agent',
      name: device.name,
      fedBy: [],
      unreported
    };
  });
  const every = [
    ...perStream.flatMap(each => each.nodes),
    ...perOutput.flatMap(each => each.nodes),
    ...perChannel.map(each => each.node),
    ...others
  ];
  const nodes = new Map<string, Node>();
  for (const node of every) if (!nodes.has(node.subjectId)) nodes.set(node.subjectId, node);
  const subjects = settle(nodes, states);

  const idsOf = (group: Node[]) => group.map(node => node.subjectId);
  const groups = {
    stream: perStream.map(({ stream, nodes: parts }) => groupOf(stream, idsOf(parts), subjects, STREAM_WORDS)),
    show: shows.map(show => groupOf(show, placedSubjects(show, perStream), subjects, SHOW_WORDS)),
    output: perOutput.map(({ output, nodes: parts }) => groupOf(output, idsOf(parts), subjects, OUTPUT_WORDS)),
    channel: perChannel.map(({ channel, node }) => groupOf(channel, [node.subjectId], subjects, CHANNEL_WORDS))
  };

  const problems = [...subjects.values()].flatMap((subject): Problem[] => {
    const { subjectId, kind, name, status, reasons } = subject;
    if (!isRootCause(subject) || (status !== 'failing' && status !== 'degraded')) return [];
    return [{ subjectId, kind, name, status, reasons, affects: affectedBy(subjectId, groups) }];
  });
  problems.sort((a, b) => Number(b.status === 'failing') - Number(a.status === 'failing'));

  const status = overall([...subjects.values()].map(subject => subject.status));
  const failing = problems.filter(problem => problem.status === 'failing').length;
  const degraded = problems.length - failing;
  const headline =
    problems.length === 0
      ? 'Nothing that is asked for is failing'
      : [failing > 0 ? `${failing} failing` : '', degraded > 0 ? `${degraded} degraded` : '']
          .filter(part => part !== '')
          .join(', ');
  const parts = [
    [
      'Streams',
      tally(groups.stream, {
        failing: 'failing',
        degraded: 'degraded',
        healthy: 'delivering',
        idle: 'idle',
        off: 'off',
        unknown: 'not reporting'
      })
    ],
    [
      'Outputs',
      tally(groups.output, {
        failing: 'failing',
        degraded: 'degraded',
        healthy: 'going out',
        idle: 'idle',
        off: 'off',
        unknown: 'not reporting'
      })
    ],
    [
      'Channels',
      tally(groups.channel, {
        failing: 'not live',
        degraded: 'degraded',
        healthy: 'live',
        off: 'not forwarded to',
        unknown: 'not reporting'
      })
    ]
  ] as const;
  const detail = parts.filter(([, counted]) => counted !== '').map(([label, counted]) => `${label}: ${counted}`);
  const summary = [headline, ...detail].join('. ');

  return {
    status,
    summary,
    problems,
    streams: groups.stream,
    shows: groups.show,
    outputs: groups.output,
    channels: groups.channel,
    subjects: [...subjects.values()]
  };
}
