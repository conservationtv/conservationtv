import { createStore } from '@conservationtv/store';
import { BehaviorSubject } from 'rxjs';

// Whether a camera's clock is trusted: whether the agent's MediaMTX passes on the camera's own capture times
// (`useAbsoluteTimestamp` on its paths, gateway/streams/builders) rather than stamping frames as they reach it. A camera
// with no NTP is common, and one hours out would publish a catalog clock (`sync.clock`) hours out, so a camera is
// trusted only once its clock has agreed with the agent's for a while, as its sender reports say (rtsp.ts,
// `readCameraClock`, read by the probes in runtime.ts).
//
// A changed flag rewrites the camera's paths, which restarts their publishers, so trust is sticky: a camera is trusted
// once it has been within `CLOCK_TRUSTED_WITHIN_MS` for `CLOCK_TRUSTED_AFTER_MS` running, and only stops being trusted
// once it has been beyond `CLOCK_UNTRUSTED_BEYOND_MS` for `CLOCK_UNTRUSTED_AFTER_MS` running. In between it stays as it
// was, so a camera at the line never flaps.

/** A camera's own capture times are passed on only while its clock agrees with the agent's: within this, for this long. */
export const CLOCK_TRUSTED_WITHIN_MS = 150;
export const CLOCK_TRUSTED_AFTER_MS = 10 * 60_000;
/** A trusted camera stops being trusted only once its clock has been this far out, for this long. */
export const CLOCK_UNTRUSTED_BEYOND_MS = 500;
export const CLOCK_UNTRUSTED_AFTER_MS = 60_000;

/** Where a camera's clock trust is: trusted or not, and since when the readings have pointed the other way. */
export interface ClockTrust {
  trusted: boolean;
  /**
   * Epoch milliseconds since which every reading has pointed the other way (within, when not trusted; beyond, when
   * trusted); none while the last did not.
   */
  turningSince: number | undefined;
}

export const UNTRUSTED: ClockTrust = { trusted: false, turningSince: undefined };

/**
 * The camera's trust after a reading of its clock's offset taken `at` (epoch milliseconds), or after a probe that read
 * none (`undefined`). An untrusted camera's readings must run on unbroken to trust it: one missing starts it again. A
 * trusted camera's missing one changes nothing, as its paths would otherwise restart whenever a report was late.
 */
export function nextClockTrust(trust: ClockTrust, offsetMs: number | undefined, at: number): ClockTrust {
  if (!trust.trusted) {
    // Untrusted: a reading within the line extends the run (or starts it), anything else ends it.
    if (offsetMs === undefined || Math.abs(offsetMs) > CLOCK_TRUSTED_WITHIN_MS) return UNTRUSTED;
    const since = trust.turningSince ?? at;
    if (at - since >= CLOCK_TRUSTED_AFTER_MS) return { trusted: true, turningSince: undefined };
    return { trusted: false, turningSince: since };
  }
  if (offsetMs === undefined) return trust;
  if (Math.abs(offsetMs) <= CLOCK_UNTRUSTED_BEYOND_MS) return { trusted: true, turningSince: undefined };
  const since = trust.turningSince ?? at;
  if (at - since >= CLOCK_UNTRUSTED_AFTER_MS) return UNTRUSTED;
  return { trusted: true, turningSince: since };
}

/** The RTSP port a URL without one is reached on, by its scheme. */
const DEFAULT_PORTS = new Map([
  ['rtsp:', '554'],
  ['rtsps:', '322']
]);

/**
 * The camera a URL reaches, as `host:port`: what its clock is known by. The probe's URL and each of the camera's
 * streams' are on the same host, whatever their paths and credentials. None for a URL that isn't one.
 */
export function cameraHostOf(url: string): string | undefined {
  try {
    const parsed = new URL(url);
    const port = parsed.port === '' ? (DEFAULT_PORTS.get(parsed.protocol) ?? '') : parsed.port;
    return `${parsed.hostname}:${port}`;
  } catch {
    return undefined;
  }
}

/**
 * Every camera's clock trust, by its host (`cameraHostOf`): the probes feed it their readings, and the gateway's
 * MediaMTX config reads which are trusted, re-rendered whenever that changes (`trusted$`).
 */
export class CameraClocks {
  /** The hosts of the cameras whose clocks are trusted now. */
  readonly trusted$ = new BehaviorSubject<ReadonlySet<string>>(new Set());
  private readonly trusts = new Map<string, ClockTrust>();

  /** A probe's reading of the camera at `host`, `at` (epoch milliseconds): its clock's offset, or none read. */
  observe(host: string, offsetMs: number | undefined, at: number): void {
    const next = nextClockTrust(this.trusts.get(host) ?? UNTRUSTED, offsetMs, at);
    this.trusts.set(host, next);
    this.publish();
  }

  /** Forget every camera but those at `hosts`: one no longer probed is no longer trusted. */
  keep(hosts: ReadonlySet<string>): void {
    for (const host of this.trusts.keys()) if (!hosts.has(host)) this.trusts.delete(host);
    this.publish();
  }

  dispose(): void {
    this.trusted$.complete();
  }

  /** Says which are trusted, only when that has changed. */
  private publish(): void {
    if (this.trusted$.closed) return;
    const trusted = new Set([...this.trusts].filter(([, trust]) => trust.trusted).map(([host]) => host));
    const current = this.trusted$.getValue();
    if (trusted.size === current.size && [...trusted].every(host => current.has(host))) return;
    this.trusted$.next(trusted);
  }
}

export const [withCameraClocks, useCameraClocks] = createStore<CameraClocks>('cameraClocks');
