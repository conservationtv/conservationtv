import { describe, expect, it } from 'vitest';
import { CameraClocks, type ClockTrust, cameraHostOf, nextClockTrust, UNTRUSTED } from '../src/cameras/clock.ts';
import { absoluteTimestamps, originUrl } from '../src/gateway/streams/builders/clock.ts';

// A camera's clock trust: trusted after ten minutes within 150 ms, untrusted only after a minute beyond 500 ms, and
// steady in between, so a camera near the line never restarts its paths.

const MINUTE = 60_000;

/** The trust after readings `every` milliseconds apart from `start`, each an offset or none. */
function readings(offsets: (number | undefined)[], every = 30_000, from: ClockTrust = UNTRUSTED, start = 0) {
  let trust = from;
  const seen: boolean[] = [];
  offsets.forEach((offset, index) => {
    trust = nextClockTrust(trust, offset, start + index * every);
    seen.push(trust.trusted);
  });
  return { trust, seen };
}

describe('a camera clock trust', () => {
  it('is trusted once readings have been within 150 ms for ten minutes running', () => {
    const { seen } = readings(Array.from({ length: 22 }, (_, index) => (index % 2 === 0 ? 140 : -120)));
    // Readings at 0 s … 630 s: the one at 600 s is the first ten minutes after the first.
    expect(seen.indexOf(true)).toBe(20);
    expect(seen.slice(20)).toEqual([true, true]);
  });

  it('starts again after a reading beyond 150 ms, or one missing, while untrusted', () => {
    const beyond = readings([...Array(10).fill(10), 151, ...Array(21).fill(10)]);
    expect(beyond.seen.indexOf(true)).toBe(11 + 20);
    const missing = readings([...Array(10).fill(10), undefined, ...Array(21).fill(10)]);
    expect(missing.seen.indexOf(true)).toBe(11 + 20);
  });

  it('stays trusted between 150 and 500 ms, and through readings missing, without end', () => {
    const trusted: ClockTrust = { trusted: true, turningSince: undefined };
    const { seen } = readings(
      Array.from({ length: 200 }, (_, index) => (index % 3 === 0 ? undefined : index % 2 ? 499 : -300)),
      30_000,
      trusted
    );
    expect(seen.every(Boolean)).toBe(true);
  });

  it('is no longer trusted only once readings have been beyond 500 ms for a minute running', () => {
    const trusted: ClockTrust = { trusted: true, turningSince: undefined };
    // Beyond, back within, beyond again: never a minute running, so trusted throughout.
    expect(readings([600, 600, 400, 600, 600, 10, -700, -700], 30_000, trusted).seen.every(Boolean)).toBe(true);
    // A minute running beyond: the third reading, at 60 s after the first, turns it.
    expect(readings([600, -900, 700], 30_000, trusted).seen).toEqual([true, true, false]);
  });

  it('is not trusted again until it has another ten minutes within 150 ms', () => {
    const trusted: ClockTrust = { trusted: true, turningSince: undefined };
    const demoted = readings([600, 600, 600], 30_000, trusted).trust;
    expect(demoted.trusted).toBe(false);
    const { seen } = readings(Array(21).fill(0), 30_000, demoted, 90_000);
    expect(seen.indexOf(true)).toBe(20);
    expect(10 * MINUTE).toBe(20 * 30_000);
  });
});

describe("the agent's camera clocks", () => {
  it('says which cameras are trusted, by host, only when that changes, and forgets one no longer probed', () => {
    const clocks = new CameraClocks();
    const told: string[][] = [];
    clocks.trusted$.subscribe(trusted => told.push([...trusted]));
    for (let at = 0; at <= 10 * MINUTE; at += 30_000) {
      clocks.observe('cam-a:554', 20, at);
      clocks.observe('cam-b:554', 3_600_000, at);
    }
    expect(told).toEqual([[], ['cam-a:554']]);
    clocks.keep(new Set(['cam-b:554']));
    expect(told.at(-1)).toEqual([]);
  });

  it('knows a camera by its host and port, whatever the path, credentials or default port', () => {
    expect(cameraHostOf('rtsp://user:pass@10.0.0.5/axis-media/media.amp?resolution=640x360')).toBe('10.0.0.5:554');
    expect(cameraHostOf('rtsp://10.0.0.5:554/other')).toBe('10.0.0.5:554');
    expect(cameraHostOf('rtsp://10.0.0.5:8554/other')).toBe('10.0.0.5:8554');
    expect(cameraHostOf('not a url')).toBeUndefined();
  });
});

describe("a trusted camera's paths", () => {
  const paths = [
    { name: 'cam', exposureId: '0198c9f2-1d1e-7c3a-9f00-1234567890aa', source: { url: 'rtsp://u:p@10.0.0.5/main' } },
    { name: 'copy', exposureId: '0198c9f2-1d1e-7c3a-9f00-1234567890ab', source: { path: 'cam' } },
    { name: 'pushed', exposureId: '0198c9f2-1d1e-7c3a-9f00-1234567890ac' }
  ];

  it('pass on its capture times, through paths read from its own, and others are left as they were', () => {
    const trusted = new Set(['10.0.0.5:554']);
    expect(absoluteTimestamps(originUrl(paths, 'copy'), trusted)).toEqual({ useAbsoluteTimestamp: true });
    expect(absoluteTimestamps('rtsp://10.0.0.5/axis-media?resolution=640x360', trusted)).toEqual({
      useAbsoluteTimestamp: true
    });
    expect(absoluteTimestamps(originUrl(paths, 'cam'), new Set())).toEqual({});
    expect(absoluteTimestamps(originUrl(paths, 'pushed'), trusted)).toEqual({});
  });
});
