import type {
  ChannelContext,
  DeviceContext,
  ExposureContext,
  ForwardContext,
  JudgedKind,
  OutputPart,
  ProgramContext,
  SubjectContexts
} from '@conservationtv/health';
import { and, eq, exists, inArray, sql } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { cameras, devices, exposures, outputForwards, outputPreviews, outputs, streams } from '../db/schema.ts';
import type { Transaction } from '../db/transaction.ts';

// What each subject is meant to be doing, from the topology: the context its kind's evaluator judges it against
// (@conservationtv/health), such as whether a forward is switched on. Metrics alone can't tell an outage from
// something that is off. Loaded for every subject of a kind a batch is about at once, since a batch is usually about
// several (src/health/consumer.ts).

/**
 * What each of an organisation's subjects of one kind is meant to be doing, by the ID after its kind (`entityId`),
 * read in the trusted transaction `db`. Those no longer in the topology are left out.
 */
export type LoadContexts<Context> = (
  db: Transaction,
  organisationId: string,
  entityIds: string[]
) => Promise<Map<string, Context>>;

/** What each device is, and whether it is switched off, as a camera can be. */
const deviceContexts: LoadContexts<DeviceContext> = async (db, organisationId, deviceIds) => {
  const found = await db
    .select({ id: devices.id, kind: devices.kind, cameraState: cameras.state })
    .from(devices)
    .leftJoin(cameras, eq(cameras.id, devices.id))
    .where(and(eq(devices.organisationId, organisationId), inArray(devices.id, deviceIds)));
  return new Map(found.map(({ id, ...device }) => [id, device]));
};

/** What the topology expects of each exposure; one that is gone is left out. */
const exposureContexts: LoadContexts<ExposureContext> = async (db, organisationId, exposureIds) => {
  const downstream = alias(exposures, 'downstream');
  const publishedFrom = db
    .select({ id: downstream.id })
    .from(downstream)
    .where(and(eq(downstream.organisationId, organisationId), eq(downstream.upstreamExposureId, exposures.id)));
  const found = await db
    .select({
      id: exposures.id,
      upstreamExposureId: exposures.upstreamExposureId,
      sourceDeviceId: streams.sourceDeviceId,
      cameraState: cameras.state,
      published: sql<boolean>`${exists(publishedFrom)}`
    })
    .from(exposures)
    .innerJoin(streams, eq(streams.id, exposures.streamId))
    .leftJoin(cameras, eq(cameras.id, streams.sourceDeviceId))
    .where(and(eq(exposures.organisationId, organisationId), inArray(exposures.id, exposureIds)));
  return new Map(
    found.map((exposure): [string, ExposureContext] => [
      exposure.id,
      {
        published: exposure.published,
        upstreamExposureId: exposure.upstreamExposureId,
        sourceOff: exposure.cameraState !== null && exposure.cameraState !== 'enabled',
        pushed: exposure.sourceDeviceId === null
      }
    ])
  );
};

/** What each output's programme is meant to be: its frame rate, as the output encodes it. */
const programContexts: LoadContexts<ProgramContext> = async (db, organisationId, outputIds) => {
  const found = await db
    .select({ id: outputs.id, fps: outputs.fps })
    .from(outputs)
    .where(and(eq(outputs.organisationId, organisationId), inArray(outputs.id, outputIds)));
  return new Map(found.map(({ id, ...output }) => [id, output]));
};

/** Whether each output's forward is switched on, and the output it forwards. */
const forwardContexts: LoadContexts<ForwardContext> = async (db, organisationId, forwardIds) => {
  const found = await db
    .select({ id: outputForwards.id, enabled: outputForwards.enabled, outputId: outputForwards.outputId })
    .from(outputForwards)
    .where(and(eq(outputForwards.organisationId, organisationId), inArray(outputForwards.id, forwardIds)));
  return new Map(found.map(({ id, ...forward }) => [id, forward]));
};

/** The output each preview is of. */
const previewContexts: LoadContexts<OutputPart> = async (db, organisationId, previewIds) => {
  const found = await db
    .select({ id: outputPreviews.id, outputId: outputPreviews.outputId })
    .from(outputPreviews)
    .where(and(eq(outputPreviews.organisationId, organisationId), inArray(outputPreviews.id, previewIds)));
  return new Map(found.map(({ id, ...preview }) => [id, preview]));
};

/** Whether any output's forward to each channel is switched on, so the channel should be live. */
const channelContexts: LoadContexts<ChannelContext> = async (db, organisationId, channelIds) => {
  const found = await db
    .selectDistinct({ channelId: outputForwards.channelId })
    .from(outputForwards)
    .where(
      and(
        eq(outputForwards.organisationId, organisationId),
        inArray(outputForwards.channelId, channelIds),
        eq(outputForwards.enabled, true)
      )
    );
  const forwarded = new Set(found.map(({ channelId }) => channelId));
  return new Map(channelIds.map(channelId => [channelId, { forwarded: forwarded.has(channelId) }]));
};

/** A recorder is judged by its metrics alone: every one asked about is there, with nothing to say of it. */
const recorderContexts: LoadContexts<null> = async (_db, _organisationId, recorderIds) =>
  new Map(recorderIds.map(recorderId => [recorderId, null]));

/** How each kind's contexts are loaded: one for every kind judged by its own reports. */
export const contexts = {
  device: deviceContexts,
  exposure: exposureContexts,
  program: programContexts,
  forward: forwardContexts,
  preview: previewContexts,
  recorder: recorderContexts,
  channel: channelContexts
} satisfies { [Kind in JudgedKind]: LoadContexts<SubjectContexts[Kind]> };
