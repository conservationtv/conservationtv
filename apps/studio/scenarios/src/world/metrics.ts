import {
  cameraMetrics,
  channelMetrics,
  forwardMetrics,
  machineMetrics,
  pathMetrics,
  previewMetrics,
  programMetrics,
  recorderMetrics,
  relayMetrics,
  type MetricDefinition
} from '@conservationtv/reports';
import type { MetricQueryV1Output } from '@conservationtv/studio-sdk/versions';

import type { StateRow, World } from './model.ts';
import { Rng } from './rng.ts';

type Series = MetricQueryV1Output['series'][number];

const DEFINITIONS = new Map<string, MetricDefinition>(
  [
    pathMetrics,
    relayMetrics,
    machineMetrics,
    cameraMetrics,
    programMetrics,
    forwardMetrics,
    previewMetrics,
    recorderMetrics,
    channelMetrics
  ].flatMap(group =>
    Object.values(group).map((definition): [string, MetricDefinition] => [definition.name, definition])
  )
);

const PREFIXES = new Map(
  Object.entries({
    agent: ['machine.', 'agent.'],
    camera: ['camera.'],
    exposure: ['path.', 'relay.'],
    program: ['program.', 'obs.'],
    forward: ['forward.'],
    preview: ['preview.'],
    recorder: ['recorder.'],
    channel: ['channel.']
  })
);

interface Baseline {
  value: number;
  spread: number;
}

type BaselineOf = (rng: Rng, definition: MetricDefinition) => Baseline;

const audience: BaselineOf = rng => ({ value: rng.int(1, 240), spread: 0.15 });

const BASELINES = new Map(
  Object.entries({
    boolean: () => ({ value: 1, spread: 0 }),
    'bits/s': rng => ({ value: rng.int(2_500_000, 6_500_000), spread: 0.08 }),
    percent: rng => ({ value: rng.int(8, 45), spread: 0.3 }),
    ratio: () => ({ value: 0.02, spread: 0.5 }),
    'frames/s': (_rng, definition) => ({ value: definition.name === 'obs.fps' ? 30 : 0, spread: 0.02 }),
    bytes: rng => ({ value: rng.int(2, 16) * 1_073_741_824, spread: 0.01 }),
    seconds: (rng, definition) => ({
      value: definition.name.endsWith('uptime') ? rng.int(3_600, 2_000_000) : 0.4,
      spread: 0.1
    }),
    viewers: audience,
    readers: audience,
    sessions: audience,
    cores: () => ({ value: 4, spread: 0 })
  } satisfies Record<string, BaselineOf>)
);

function baseline(rng: Rng, definition: MetricDefinition): Baseline {
  const of = BASELINES.get(definition.unit);
  return of ? of(rng, definition) : { value: rng.int(1, 10), spread: 0.1 };
}

function higherIsBetter(definition: MetricDefinition): boolean {
  return !/errors|skipped|congestion|reconnecting|fallback|probe|load|utilisation/u.test(definition.name);
}

interface MetricRange {
  from: number;
  to: number;
  step: number;
}

interface SeriesTrend {
  definition: MetricDefinition;
  state: StateRow;
  baseline: Baseline;
  better: boolean;
  onset: number;
}

function troubled(trend: SeriesTrend, reading: number): number {
  const { better, definition } = trend;
  if (trend.state.health === 'unhealthy')
    return better ? (definition.unit === 'boolean' ? 0 : reading * 0.02) : reading * 20 + 5;
  if (trend.state.health === 'degraded') return better ? reading * 0.6 : reading * 4 + 2;
  return reading;
}

function readingAt(trend: SeriesTrend, at: number, wander: number): number {
  const boolean = trend.definition.unit === 'boolean';
  let reading = trend.baseline.value * (1 + (wander - 0.5) * 2 * trend.baseline.spread);
  if (trend.state.activity !== 'active') reading = boolean ? 0 : reading * 0.05;
  else if (at >= trend.onset) reading = troubled(trend, reading);
  if (boolean) reading = reading >= 0.5 ? 1 : 0;
  return Math.round(reading * 1000) / 1000;
}

function pointsOf(rng: Rng, trend: SeriesTrend, range: MetricRange): Series['points'] {
  const quietFrom = trend.state.freshness === 'stale' ? new Date(trend.state.observedAt).getTime() : Infinity;
  const points: Series['points'] = [];
  for (let at = range.from; at < range.to && at <= quietFrom; at += range.step * 1000) {
    const reading = readingAt(trend, at, rng.float());
    points.push({
      at: new Date(at).toISOString(),
      min: reading,
      max: reading,
      avg: reading,
      last: reading,
      count: Math.max(1, Math.round(range.step / 10))
    });
  }
  return points;
}

/** A series of the metric about the subject, if it is a metric there is and something reports about the subject. */
function seriesFor(
  world: World,
  subjectId: string,
  name: string,
  state: StateRow | undefined,
  range: MetricRange
): Series | undefined {
  const definition = DEFINITIONS.get(name);
  const reporterId = state?.contributingReporterIds[0];
  if (!definition || !state || !reporterId) return undefined;
  const rng = new Rng(`metrics/${world.spec.seed}/${subjectId}/${name}`);
  const trend: SeriesTrend = {
    definition,
    state,
    baseline: baseline(rng.child('baseline'), definition),
    better: higherIsBetter(definition),
    onset: range.from + (range.to - range.from) * (0.35 + rng.float() * 0.4)
  };
  return {
    points: pointsOf(rng, trend, range),
    id: rng.child('id').uuid(new Date(range.from)),
    subjectId,
    name,
    reporterId,
    unit: definition.unit,
    dimensions: {},
    createdAt: new Date(range.from).toISOString()
  };
}

export interface MetricQuery {
  subjectIds: string[];
  names: string[];
  from: string;
  to?: string;
  step?: number;
}

function subjectKindOf(world: World, subjectId: string): string {
  const [kind = '', id = ''] = subjectId.split(':');
  if (kind !== 'device') return kind;
  return world.agents.some(agent => agent.id === id) ? 'agent' : 'camera';
}

export function queryMetrics(world: World, query: MetricQuery): MetricQueryV1Output {
  const to = query.to ? new Date(query.to).getTime() : new Date(world.now).getTime();
  const from = new Date(query.from).getTime();
  const step = Math.max(query.step ?? 60, Math.ceil((to - from) / 1000 / 1000));
  const states = new Map(world.states.map(state => [state.subjectId, state]));
  const series: Series[] = [];
  for (const subjectId of query.subjectIds) {
    const prefixes = PREFIXES.get(subjectKindOf(world, subjectId)) ?? [];
    for (const name of query.names.filter(wanted => prefixes.some(prefix => wanted.startsWith(prefix)))) {
      const made = seriesFor(world, subjectId, name, states.get(subjectId), { from, to, step });
      if (made) series.push(made);
    }
  }
  return { series, from: new Date(from).toISOString(), to: new Date(to).toISOString(), step };
}
