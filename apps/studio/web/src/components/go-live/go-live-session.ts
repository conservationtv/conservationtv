import { useEffect, useRef, useState } from 'react';
import { BroadcastPipeline, resolveBroadcast } from '@conservationtv/broadcast';
import { HttpError } from '@conservationtv/studio-sdk';

import {
  personalDevice,
  profileFor,
  publishMoq,
  publishProtocols,
  type MoqTarget,
  type CaptureSource,
  type PublishConnection,
  type SessionState
} from '@/lib/publishing';
import { askToPublish, useEnsurePersonalStream, type Expiring, type ExpiringConnection } from '@/queries/publishing';

// Going live from this browser, as a session the page starts and stops: the stream its person goes live on from this
// kind of device (made the first time), a credential for conservation.tv, and then sending by MoQ
// (src/lib/publishing.ts) until stopped. What is sent is resolved once, for this device and this capture, as one
// broadcast pipeline: a ladder of sizes, each encoded only while someone watches it. The session redials by itself,
// and its credential is renewed before it expires; asking for one that fails for a moment is tried again.

export type GoLivePhase = 'idle' | 'starting' | SessionState | 'failed';

export interface GoLiveStatus {
  phase: GoLivePhase;
  message?: string;
  streamId?: string;
}

const RETRY_MS = 3_000;

const RETRY_MAX_MS = 30_000;

const RENEW_BEFORE_MS = 5 * 60_000;

interface Publication {
  organisationId: string;
  streamId: string;
  protocols: string[];
  pipeline: BroadcastPipeline;
}

type Report = (status: Omit<GoLiveStatus, 'streamId'>) => void;

/**
 * Resolves once `signal` aborts, at once if it already has: an abort that has already happened never fires its event,
 * so a listener added after it would wait for ever.
 */
function aborted(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
}

async function pause(ms: number, signal: AbortSignal): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined = undefined;
  const elapsed = new Promise<void>(resolve => {
    timer = setTimeout(resolve, ms);
  });
  await Promise.race([elapsed, aborted(signal)]);
  clearTimeout(timer);
}

function renewIn(expiresAt: string | undefined): number {
  if (expiresAt === undefined) return Number.MAX_SAFE_INTEGER;
  return Math.max(Date.parse(expiresAt) - Date.now() - RENEW_BEFORE_MS, 60_000);
}

function isMoq(connection: PublishConnection): connection is MoqTarget {
  return connection.protocol === 'moq' && 'relay' in connection;
}

async function publishByMoq(
  publication: Publication,
  connection: MoqTarget & Expiring,
  signal: AbortSignal,
  report: Report
) {
  const session = await publishMoq(publication.pipeline, connection, {
    onState: (phase, message) => report({ phase, message })
  });
  let expiresAt = connection.expiresAt;
  try {
    while (!signal.aborted) {
      await pause(renewIn(expiresAt), signal);
      if (signal.aborted) break;
      try {
        const { organisationId, streamId, protocols } = publication;
        const renewed = await askToPublish(organisationId, streamId, protocols, null, signal);
        session.renew(renewed.connection);
        expiresAt = renewed.connection.expiresAt;
      } catch {
        expiresAt = new Date(Date.now() + RENEW_BEFORE_MS + 60_000).toISOString();
      }
    }
  } finally {
    session.close();
  }
}

async function publishSession(
  publication: Publication,
  connection: ExpiringConnection,
  signal: AbortSignal,
  report: Report
): Promise<void> {
  if (signal.aborted) return;
  // Only MoQ is asked for, so anything else is the API's mistake, and asking again would not change it.
  if (!isMoq(connection)) throw new Error('conservation.tv offered no way to go live from this browser.');
  report({ phase: 'connecting' });
  await publishByMoq(publication, connection, signal, report);
}

/**
 * Whether the API's refusal will be the same however often it is asked: no right to publish, a stream with a source of
 * its own, a stream that is gone, nowhere to publish it. Anything else (no answer at all, a 5xx, a timeout, being asked
 * to slow down) is a moment's trouble, as a phone moving between networks has.
 */
function isPermanent(error: Error): boolean {
  return error instanceof HttpError && error.status < 500 && error.status !== 408 && error.status !== 429;
}

async function publishUntil(publication: Publication, signal: AbortSignal, report: Report) {
  let failures = 0;
  while (!signal.aborted) {
    try {
      const { organisationId, streamId, protocols } = publication;
      const { connection } = await askToPublish(organisationId, streamId, protocols, null, signal);
      await publishSession(publication, connection, signal, report);
      return;
    } catch (error) {
      if (signal.aborted) return;
      if (error instanceof Error && isPermanent(error)) throw error;
      report({ phase: 'lost', message: 'Can’t reach conservation.tv. Trying again.' });
      failures += 1;
    }
    await pause(Math.min(RETRY_MS * 2 ** Math.max(failures - 1, 0), RETRY_MAX_MS), signal);
  }
}

/**
 * Going live from this browser: `start` sends a capture of a source (a camera or a screen) until `stop`; `status`
 * says how it is going. Stopping, or leaving the page, ends the session but leaves the capture to whoever made it.
 */
export function useGoLiveSession(organisationId: string) {
  const ensure = useEnsurePersonalStream(organisationId);
  const [status, setStatus] = useState<GoLiveStatus>({ phase: 'idle' });
  const running = useRef<AbortController | null>(null);
  useEffect(() => () => running.current?.abort(), []);

  const start = async (media: MediaStream, source: CaptureSource) => {
    running.current?.abort();
    const controller = new AbortController();
    running.current = controller;
    setStatus({ phase: 'starting' });
    let pipeline: BroadcastPipeline | undefined = undefined;
    try {
      const stream = await ensure.mutateAsync(personalDevice());
      const protocols = await publishProtocols();
      if (protocols.length === 0) throw new Error('This browser can’t go live: try another browser.');
      const broadcast = await resolveBroadcast(profileFor(source), media);
      if (controller.signal.aborted) return;
      pipeline = new BroadcastPipeline(media, broadcast);
      const report: Report = next => {
        if (!controller.signal.aborted) setStatus({ ...next, streamId: stream.id });
      };
      report({ phase: 'starting' });
      await publishUntil({ organisationId, streamId: stream.id, protocols, pipeline }, controller.signal, report);
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Going live failed.';
      if (!controller.signal.aborted) setStatus(current => ({ ...current, phase: 'failed', message }));
    } finally {
      pipeline?.close();
    }
  };

  const stop = () => {
    running.current?.abort();
    running.current = null;
    setStatus({ phase: 'idle' });
  };

  return { status, start, stop };
}
