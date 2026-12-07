import {
  cameraMetrics,
  channelMetrics,
  formatShare,
  forwardMetrics,
  machineMetrics,
  previewMetrics,
  programMetrics,
  programSubject,
  recorderMetrics,
  type MetricDefinition,
  SUBJECT_KINDS
} from '@conservationtv/reports';
import { and, eq } from 'drizzle-orm';
import { cameras, devices, outputForwards, outputPreviews, outputs } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { ceiling, evidenceOf, floor, nothingIn, period, share, worstOf } from './checks.ts';
import {
  allOf,
  type Check,
  defineEvaluator,
  type Evaluator,
  hysteresis,
  inactive,
  type Subject,
  verdictOf,
  windowOf
} from './evaluator.ts';
import { evaluateExposure, exposureContext } from './exposure.ts';
import { FINDINGS_LOCALE, type Finding, type Health } from './health.ts';

export type SubjectKind = (typeof SUBJECT_KINDS)[number];

const WINDOW = 120;

const TTL = 180;

interface FreeThresholds {
  unhealthyBelow: number;
  degradedBelow: number;
}

function freeShare(
  label: string,
  free: MetricDefinition,
  total: MetricDefinition,
  { unhealthyBelow, degradedBelow }: FreeThresholds
): Check<unknown> {
  return async input => {
    const { metrics } = input;
    const over = windowOf(input, WINDOW);
    const [frees, totals] = await Promise.all([metrics.over(free, over), metrics.over(total, over)]);
    const worstFree = worstOf(frees, 'last', 'least');
    const worstTotal = worstOf(totals, 'last', 'greatest');
    if (worstFree === undefined || worstTotal === undefined || worstTotal.summary.last <= 0)
      return nothingIn(free, over);
    const value = worstFree.summary.last / worstTotal.summary.last;
    const health: Health = value < unhealthyBelow ? 'unhealthy' : value < degradedBelow ? 'degraded' : 'healthy';
    return {
      check: free.name,
      health,
      summary: `${label} ${formatShare(value, FINDINGS_LOCALE)} free`,
      evidence: [evidenceOf(worstFree, value)]
    };
  };
}

async function deviceContext({ organisationId, entityId }: Subject) {
  const db = useDB({ trusted: true });
  const [device] = await db
    .select({ kind: devices.kind, cameraState: cameras.state })
    .from(devices)
    .leftJoin(cameras, eq(cameras.id, devices.id))
    .where(and(eq(devices.organisationId, organisationId), eq(devices.id, entityId)));
  return device;
}

/** What a device is. */
interface DeviceContext {
  kind: string;
  cameraState: string | null;
}

const machineChecks = allOf(
  ceiling(machineMetrics.cpuUtilisation, { over: WINDOW, degradedAbove: 85, unhealthyAbove: 97 }),
  freeShare('Memory', machineMetrics.memoryAvailable, machineMetrics.memoryTotal, {
    unhealthyBelow: 0.03,
    degradedBelow: 0.1
  }),
  freeShare('Disk', machineMetrics.diskFree, machineMetrics.diskTotal, { unhealthyBelow: 0.03, degradedBelow: 0.1 })
);

const cameraChecks = allOf(share(cameraMetrics.reachable, { over: WINDOW, unhealthyBelow: 0.5, degradedBelow: 0.99 }));

const device = defineEvaluator<DeviceContext>({
  ttl: TTL,
  context: deviceContext,
  async evaluate(input) {
    if (input.context.kind !== 'camera') return machineChecks(input);
    if (input.context.cameraState !== null && input.context.cameraState !== 'enabled')
      return inactive('off', 'state', 'Switched off');
    return cameraChecks(input);
  }
});

const exposure = defineEvaluator({ ttl: TTL, context: exposureContext, evaluate: evaluateExposure });

async function programContext({ organisationId, entityId }: Subject): Promise<ProgramContext | undefined> {
  const db = useDB({ trusted: true });
  const [output] = await db
    .select({ fps: outputs.fps })
    .from(outputs)
    .where(and(eq(outputs.organisationId, organisationId), eq(outputs.id, entityId)));
  return output;
}

/** What an output's programme is meant to be. */
interface ProgramContext {
  fps: number;
}

const obsChecks = allOf<ProgramContext>(
  input =>
    floor(programMetrics.fps, {
      over: WINDOW,
      degradedBelow: input.context.fps * 0.9,
      unhealthyBelow: input.context.fps * 0.5
    })(input),
  ceiling(programMetrics.renderSkipped, { over: WINDOW, degradedAbove: 0.5, unhealthyAbove: 5 }),
  ceiling(programMetrics.outputSkipped, { over: WINDOW, degradedAbove: 0.5, unhealthyAbove: 5 }),
  ceiling(programMetrics.congestion, { over: WINDOW, degradedAbove: 0.3, unhealthyAbove: 0.8 }),
  ceiling(programMetrics.reconnecting, { over: WINDOW, of: 'max', unhealthyAbove: 0, whole: true })
);

const program = defineEvaluator({
  ttl: TTL,
  context: programContext,
  async evaluate(input) {
    const ready = await share(programMetrics.ready, { over: WINDOW, unhealthyBelow: 0.5, degradedBelow: 0.99 })(input);
    const over = windowOf(input, WINDOW);
    const fallback = await input.metrics.over(programMetrics.fallback, over);
    const mostlyOffline = worstOf(fallback, 'avg', 'greatest');
    const findings: Finding[] = ready === undefined ? [] : [ready];
    if (mostlyOffline !== undefined && mostlyOffline.summary.avg > 0) {
      const value = mostlyOffline.summary.avg;
      findings.push({
        check: programMetrics.fallback.name,
        health: 'degraded',
        summary: `On the offline segment ${formatShare(value, FINDINGS_LOCALE)} of the last ${period(over)}`,
        evidence: [evidenceOf(mostlyOffline, value)]
      });
      if (mostlyOffline.summary.min === 1) return verdictOf(findings);
    }
    const obs = await obsChecks(input);
    return verdictOf([...findings, ...obs.findings]);
  }
});

async function forwardContext({ organisationId, entityId }: Subject) {
  const db = useDB({ trusted: true });
  const [forward] = await db
    .select({ enabled: outputForwards.enabled, outputId: outputForwards.outputId })
    .from(outputForwards)
    .where(and(eq(outputForwards.organisationId, organisationId), eq(outputForwards.id, entityId)));
  return forward;
}

interface OutputPart {
  outputId: string;
}

function sendsProgramme(egress: MetricDefinition, label: string): Check<OutputPart> {
  return async input => {
    const over = windowOf(input, WINDOW);
    const program = input.metrics.about(programSubject(input.context.outputId));
    const [sent, received] = await Promise.all([
      input.metrics.over(egress, over),
      program.over(programMetrics.ingestBitrate, over)
    ]);
    const sending = worstOf(sent, 'avg', 'least');
    if (sending === undefined) return nothingIn(egress, over);
    const receiving = worstOf(received, 'avg', 'least');
    if (receiving === undefined || receiving.summary.avg <= 0)
      return floor(egress, { over: WINDOW, unhealthyBelow: 1 })(input);
    const value = sending.summary.avg / receiving.summary.avg;
    const health: Health = value < 0.5 ? 'unhealthy' : value < 0.9 ? 'degraded' : 'healthy';
    const formatted = formatShare(Math.min(1, value), FINDINGS_LOCALE);
    return {
      check: egress.name,
      health,
      summary: `${label} sent ${formatted} of what the programme received in the last ${period(over)}`,
      evidence: [evidenceOf(sending, value)]
    };
  };
}

const forwardChecks = allOf<OutputPart>(
  share(forwardMetrics.connected, { over: WINDOW, unhealthyBelow: 0.5, degradedBelow: 0.99 }),
  sendsProgramme(forwardMetrics.egressBitrate, 'The forward')
);

const forward = defineEvaluator({
  ttl: TTL,
  context: forwardContext,
  async evaluate(input) {
    if (!input.context.enabled) return inactive('off', 'enabled', 'Switched off');
    return forwardChecks(input);
  }
});

async function previewContext({ organisationId, entityId }: Subject) {
  const db = useDB({ trusted: true });
  const [preview] = await db
    .select({ outputId: outputPreviews.outputId })
    .from(outputPreviews)
    .where(and(eq(outputPreviews.organisationId, organisationId), eq(outputPreviews.id, entityId)));
  return preview;
}

const preview = defineEvaluator({
  ttl: TTL,
  context: previewContext,
  evaluate: allOf<OutputPart>(
    share(previewMetrics.connected, { over: WINDOW, unhealthyBelow: 0.5, degradedBelow: 0.99 }),
    sendsProgramme(previewMetrics.egressBitrate, 'The preview')
  )
});

/** An output's recorder: OBS records whenever the output has one, so not recording is a failure. */
const recorder = defineEvaluator({
  ttl: TTL,
  evaluate: allOf(share(recorderMetrics.active, { over: WINDOW, unhealthyBelow: 0.5, degradedBelow: 0.99 }))
});

async function channelContext({ organisationId, entityId }: Subject) {
  const db = useDB({ trusted: true });
  const [forwarded] = await db
    .select({ id: outputForwards.id })
    .from(outputForwards)
    .where(
      and(
        eq(outputForwards.organisationId, organisationId),
        eq(outputForwards.channelId, entityId),
        eq(outputForwards.enabled, true)
      )
    )
    .limit(1);
  return { forwarded: forwarded !== undefined };
}

const channelChecks = allOf(share(channelMetrics.live, { over: WINDOW, unhealthyBelow: 0.5, degradedBelow: 0.99 }));

/**
 * A channel an output goes out to, as its platform says: live while a forward sends to it. The platform takes a while to
 * notice a stream starting, so the opinion waits two minutes before taking a worse verdict.
 */
const channel = defineEvaluator({
  ttl: TTL,
  context: channelContext,
  async evaluate(input) {
    if (!input.context.forwarded) return inactive('off', 'forwarded', 'Nothing forwards to it');
    return channelChecks(input);
  },
  settle: hysteresis({ worsenAfter: 120 })
});

/** Each kind of subject's evaluator, or `null` for one judged by its parts. */
export const evaluators = {
  network: null,
  device,
  agent: null,
  stream: null,
  exposure,
  program,
  forward,
  preview,
  recorder,
  channel
} as const satisfies Record<SubjectKind, Evaluator | null>;

export function evaluatorOf(subjectId: string): Evaluator | null {
  const prefix = subjectId.slice(0, subjectId.indexOf(':'));
  const kind = SUBJECT_KINDS.find(known => known === prefix);
  if (kind === undefined) return null;
  return evaluators[kind];
}
