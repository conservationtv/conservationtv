import { and, eq, sql } from 'drizzle-orm';
import { devices, exposures, recorders, shows, showStreams, streams } from '../db/schema.ts';
import { useDB } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import { checkChain, checkPlanned, checkSizes } from '../topology/exposures.ts';
import { checkImmutable } from '../topology/immutable.ts';
import type { ExposureParams, Settings } from '../topology/settings.ts';
import type { ExposureSizes } from '../topology/sizes.ts';
import { unchanged } from '../topology/transaction.ts';
import type { ProposedDelivery } from '../plan/propose.ts';

// An organisation's streams, each with the exposures that deliver it and the recorders that record them. The database's
// composite foreign keys keep every reference inside one organisation, and stream; what they cannot check, an
// exposure's gateway (which may be built in) and its upstream chain, each write checks after it is made
// (src/topology/exposures.ts), so row-level security has refused a principal who may not first, and checks only what
// the change could break.

export interface NewStream {
  name: string;
  code?: string | null;
  sourceDeviceId: string | null;
}

export interface StreamChanges {
  name?: string;
  code?: string | null;
  sourceDeviceId?: string | null;
}

/** What a stream is read with from the versions that have short codes, which earlier versions leave out. */
interface CodedStream {
  code: string | null;
}

/** A stream as the operations before short codes return it. */
export function withoutCode<Stream extends CodedStream>(stream: Stream) {
  const { code: _code, ...rest } = stream;
  return rest;
}

export interface NewExposure {
  gatewayId: string;
  publisherDeviceId: string | null;
  upstreamExposureId: string | null;
  params: ExposureParams;
  /** None when left out. */
  sizes?: ExposureSizes;
}

export interface ExposureChanges {
  gatewayId?: string;
  publisherDeviceId?: string | null;
  upstreamExposureId?: string | null;
  params?: ExposureParams;
  sizes?: ExposureSizes;
}

export interface NewRecorder {
  exposureId: string;
  kind: string;
  params: Settings;
}

export interface RecorderChanges {
  exposureId?: string;
  kind?: string;
  params?: Settings;
}

/** The organisation's streams, oldest first, each with its exposures and recorders, oldest first. */
export function listStreams(organisationId: string) {
  const db = useDB();
  return db.query.streams.findMany({
    columns: { id: true, name: true, code: true, sourceDeviceId: true, createdAt: true },
    with: {
      exposures: {
        columns: {
          id: true,
          gatewayId: true,
          publisherDeviceId: true,
          upstreamExposureId: true,
          params: true,
          sizes: true,
          createdAt: true
        },
        orderBy: { id: 'asc' }
      },
      recorders: {
        columns: { id: true, exposureId: true, kind: true, params: true, createdAt: true },
        orderBy: { id: 'asc' }
      }
    },
    where: { organisationId },
    orderBy: { id: 'asc' }
  });
}

/** The stream, if it is visible. */
export async function getStream(organisationId: string, streamId: string) {
  const db = useDB();
  const [row] = await db
    .select({
      id: streams.id,
      name: streams.name,
      code: streams.code,
      sourceDeviceId: streams.sourceDeviceId,
      createdAt: streams.createdAt
    })
    .from(streams)
    .where(and(eq(streams.organisationId, organisationId), eq(streams.id, streamId)));
  return row;
}

/** The streams that come from the device, oldest first. */
export function listSourceStreams(organisationId: string, deviceId: string) {
  const db = useDB();
  return db
    .select({ id: streams.id })
    .from(streams)
    .where(and(eq(streams.organisationId, organisationId), eq(streams.sourceDeviceId, deviceId)))
    .orderBy(streams.id);
}

/** Refuses a source, already written, that is not a camera (`invalid_reference`): only a camera is one so far. */
async function checkSource(organisationId: string, deviceId: string) {
  const db = useDB();
  const [source] = await db
    .select({ kind: devices.kind })
    .from(devices)
    .where(and(eq(devices.organisationId, organisationId), eq(devices.id, deviceId)));
  if (source?.kind !== 'camera') throw new ApiFailure('invalid_reference', { cause: 'A source is a camera' });
}

/**
 * Add a stream: one that comes from a camera, or, with no source, one that is pushed, which it stays.
 * `invalid_reference` for a source that is not a camera.
 */
export async function createStream(organisationId: string, payload: NewStream) {
  const db = useDB();
  const [row] = await db
    .insert(streams)
    .values({ organisationId, name: payload.name, code: payload.code, sourceDeviceId: payload.sourceDeviceId })
    .returning({
      id: streams.id,
      name: streams.name,
      code: streams.code,
      sourceDeviceId: streams.sourceDeviceId,
      createdAt: streams.createdAt
    });
  if (row!.sourceDeviceId !== null) await checkSource(organisationId, row!.sourceDeviceId);
  return row!;
}

/**
 * Create a stream with its deliveries, in the caller's one write: each proposed delivery (src/plan/propose.ts) in turn,
 * fed by the exposure made for the one that feeds it. A delivery refused as `createExposure` refuses one refuses the
 * stream with it, so a stream is never left with part of what was asked for.
 */
export async function createStreamDelivered(
  organisationId: string,
  payload: NewStream,
  deliveries: readonly ProposedDelivery[]
) {
  const row = await createStream(organisationId, payload);
  const made = new Map<string, string>();
  const exposures = [];
  for (const delivery of deliveries) {
    const upstreamExposureId = delivery.feedGatewayId === null ? null : (made.get(delivery.feedGatewayId) ?? null);
    const exposure = await createExposure(organisationId, row.id, {
      gatewayId: delivery.gatewayId,
      publisherDeviceId: delivery.pinnedDeviceId,
      upstreamExposureId,
      params: {}
    });
    made.set(delivery.gatewayId, exposure.id);
    exposures.push(exposure);
  }
  return { ...row, exposures };
}

/**
 * Rename the stream, change its short code, or the camera it comes from: `forbidden` or `not_found` when the write
 * reaches no row, `conflict` for a code another of the organisation's streams has, `invalid_reference` for a source
 * that is not a camera. Whether it comes from a source or is pushed is what it was made as (`immutable` for the other:
 * src/topology/immutable.ts): its deliveries, its key and whose it is to go live on all follow from it.
 */
export async function updateStream(organisationId: string, streamId: string, changes: StreamChanges) {
  const db = useDB();
  const [changed] = await db
    .update(streams)
    .set({ name: changes.name, code: changes.code, sourceDeviceId: changes.sourceDeviceId })
    .where(and(eq(streams.organisationId, organisationId), eq(streams.id, streamId)))
    .returning({
      id: streams.id,
      name: streams.name,
      code: streams.code,
      sourceDeviceId: streams.sourceDeviceId,
      createdAt: streams.createdAt,
      // What it came from before this change, which the statement itself says (`old`, PostgreSQL 18).
      previousSourceDeviceId: sql<string | null>`old.source_device_id`
    });
  if (!changed) throw await unchanged(streams.id, streamId);
  const { previousSourceDeviceId, ...row } = changed;
  const pushed = changes.sourceDeviceId === undefined ? undefined : changes.sourceDeviceId === null;
  checkImmutable(pushed, previousSourceDeviceId === null);
  if (changes.sourceDeviceId != null) await checkSource(organisationId, changes.sourceDeviceId);
  return row;
}

/**
 * Delete the stream, with its exposures and recorders and its settings in each show: `forbidden` or `not_found` when
 * the write reaches no row. A show it is armed to take over is disarmed first, and a show's stream that brings its
 * sound goes back to its own, since their foreign keys cannot clear just the one column (src/db/schemas/shows.ts).
 */
export async function deleteStream(organisationId: string, streamId: string) {
  const db = useDB();
  await db
    .update(shows)
    .set({ takeoverStreamId: null, takeoverLive: false })
    .where(and(eq(shows.organisationId, organisationId), eq(shows.takeoverStreamId, streamId)));
  await db
    .update(showStreams)
    .set({ audioStreamId: null })
    .where(and(eq(showStreams.organisationId, organisationId), eq(showStreams.audioStreamId, streamId)));
  const deleted = await db
    .delete(streams)
    .where(and(eq(streams.organisationId, organisationId), eq(streams.id, streamId)))
    .returning({ id: streams.id });
  if (deleted.length === 0) throw await unchanged(streams.id, streamId);
}

/** The stream's exposures, oldest first. */
export function listExposures(organisationId: string, streamId: string) {
  const db = useDB();
  return db
    .select({
      id: exposures.id,
      gatewayId: exposures.gatewayId,
      publisherDeviceId: exposures.publisherDeviceId,
      upstreamExposureId: exposures.upstreamExposureId,
      params: exposures.params,
      sizes: exposures.sizes,
      createdAt: exposures.createdAt
    })
    .from(exposures)
    .where(and(eq(exposures.organisationId, organisationId), eq(exposures.streamId, streamId)))
    .orderBy(exposures.id);
}

/**
 * Expose the stream, unless the plan says the exposure could never run (`checkPlanned`): `invalid_reference` for a
 * gateway that is not there, or a pinned publisher that is a camera; `unsupported_delivery` for an upstream at a
 * gateway nothing is sent on from, or what a gateway that takes publishers only has no place for, and `in_use` for
 * one that holds another. A new exposure is no one's upstream yet, so its chain cannot loop.
 */
export async function createExposure(organisationId: string, streamId: string, payload: NewExposure) {
  const db = useDB();
  const [row] = await db
    .insert(exposures)
    .values({
      organisationId,
      streamId,
      gatewayId: payload.gatewayId,
      publisherDeviceId: payload.publisherDeviceId,
      upstreamExposureId: payload.upstreamExposureId,
      params: payload.params,
      sizes: payload.sizes ?? []
    })
    .returning({
      id: exposures.id,
      gatewayId: exposures.gatewayId,
      publisherDeviceId: exposures.publisherDeviceId,
      upstreamExposureId: exposures.upstreamExposureId,
      params: exposures.params,
      sizes: exposures.sizes,
      createdAt: exposures.createdAt
    });
  await checkPlanned(organisationId, row!.gatewayId, row!.id);
  await checkSizes(organisationId, row!.gatewayId, row!.sizes);
  return row!;
}

/**
 * Change the exposure: `forbidden` or `not_found` when the write reaches no row, then what the change could break:
 * the chain when it gained an upstream (`exposure_cycle`), and what it is fed by, as when it is made. Its gateway is
 * what it was made at (`immutable` for another: src/topology/immutable.ts). With nothing to change, as a released
 * version's change of renditions alone, it is written as it is, so whether the caller may is decided the same.
 */
export async function updateExposure(
  organisationId: string,
  streamId: string,
  exposureId: string,
  changes: ExposureChanges
) {
  const db = useDB();
  if (changes.upstreamExposureId === exposureId) throw new ApiFailure('exposure_cycle');
  const [row] = await db
    .update(exposures)
    .set({
      publisherDeviceId: changes.publisherDeviceId,
      upstreamExposureId: changes.upstreamExposureId,
      params: changes.params ?? sql`${exposures.params}`,
      sizes: changes.sizes
    })
    .where(
      and(eq(exposures.organisationId, organisationId), eq(exposures.streamId, streamId), eq(exposures.id, exposureId))
    )
    .returning({
      id: exposures.id,
      gatewayId: exposures.gatewayId,
      publisherDeviceId: exposures.publisherDeviceId,
      upstreamExposureId: exposures.upstreamExposureId,
      params: exposures.params,
      sizes: exposures.sizes,
      createdAt: exposures.createdAt
    });
  if (!row) throw await unchanged(exposures.id, exposureId);
  checkImmutable(changes.gatewayId, row.gatewayId);
  // The chain before the gateway: the order going live takes their locks in (src/gateways/publish.ts).
  if (changes.upstreamExposureId) await checkChain(streamId, exposureId);
  // What feeds it changed: the plan says whether it can still run as it now is.
  const fed = changes.publisherDeviceId !== undefined || changes.upstreamExposureId !== undefined;
  if (fed) await checkPlanned(organisationId, row.gatewayId, row.id);
  if (changes.sizes !== undefined) await checkSizes(organisationId, row.gatewayId, row.sizes);
  return row;
}

/** Remove the exposure: `forbidden` or `not_found` when the write reaches no row. */
export async function deleteExposure(organisationId: string, streamId: string, exposureId: string) {
  const db = useDB();
  const deleted = await db
    .delete(exposures)
    .where(
      and(eq(exposures.organisationId, organisationId), eq(exposures.streamId, streamId), eq(exposures.id, exposureId))
    )
    .returning({ id: exposures.id });
  if (deleted.length === 0) throw await unchanged(exposures.id, exposureId);
}

/** The stream's recorders, oldest first. */
export function listRecorders(organisationId: string, streamId: string) {
  const db = useDB();
  return db
    .select({
      id: recorders.id,
      exposureId: recorders.exposureId,
      kind: recorders.kind,
      params: recorders.params,
      createdAt: recorders.createdAt
    })
    .from(recorders)
    .where(and(eq(recorders.organisationId, organisationId), eq(recorders.streamId, streamId)))
    .orderBy(recorders.id);
}

/** Record what an exposure of the stream carries. */
export async function createRecorder(organisationId: string, streamId: string, payload: NewRecorder) {
  const db = useDB();
  const [row] = await db
    .insert(recorders)
    .values({
      organisationId,
      streamId,
      exposureId: payload.exposureId,
      kind: payload.kind,
      params: payload.params
    })
    .returning({
      id: recorders.id,
      exposureId: recorders.exposureId,
      kind: recorders.kind,
      params: recorders.params,
      createdAt: recorders.createdAt
    });
  return row!;
}

/**
 * Change the recorder: `forbidden` or `not_found` when the write reaches no row. Its kind is what it was made as
 * (`immutable` for another: src/topology/immutable.ts). With nothing to change, as a released version's change of
 * rendition alone, it is written as it is, so whether the caller may is decided the same.
 */
export async function updateRecorder(
  organisationId: string,
  streamId: string,
  recorderId: string,
  changes: RecorderChanges
) {
  const db = useDB();
  const [row] = await db
    .update(recorders)
    .set({ exposureId: changes.exposureId ?? sql`${recorders.exposureId}`, params: changes.params })
    .where(
      and(eq(recorders.organisationId, organisationId), eq(recorders.streamId, streamId), eq(recorders.id, recorderId))
    )
    .returning({
      id: recorders.id,
      exposureId: recorders.exposureId,
      kind: recorders.kind,
      params: recorders.params,
      createdAt: recorders.createdAt
    });
  if (!row) throw await unchanged(recorders.id, recorderId);
  checkImmutable(changes.kind, row.kind);
  return row;
}

/** Remove the recorder: `forbidden` or `not_found` when the write reaches no row. */
export async function deleteRecorder(organisationId: string, streamId: string, recorderId: string) {
  const db = useDB();
  const deleted = await db
    .delete(recorders)
    .where(
      and(eq(recorders.organisationId, organisationId), eq(recorders.streamId, streamId), eq(recorders.id, recorderId))
    )
    .returning({ id: recorders.id });
  if (deleted.length === 0) throw await unchanged(recorders.id, recorderId);
}
