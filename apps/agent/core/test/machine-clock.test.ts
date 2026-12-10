import { describe, expect, it } from 'vitest';
import { chronycOffsetMs, w32tmOffsetMs } from '../src/machine/clock.ts';

// The machine's clock offset, as its time service writes it: positive when the machine's clock is ahead.

describe("the machine's clock offset", () => {
  it("is chrony's System time, fast ahead and slow behind", () => {
    const tracking = [
      'Reference ID    : A29FC87B (time.cloudflare.com)',
      'Stratum         : 4',
      'System time     : 0.012345678 seconds fast of NTP time',
      'Last offset     : -0.000021334 seconds'
    ].join('\n');
    expect(chronycOffsetMs(tracking)).toBeCloseTo(12.345678, 6);
    expect(chronycOffsetMs(tracking.replace('fast', 'slow'))).toBeCloseTo(-12.345678, 6);
    expect(chronycOffsetMs('506 Cannot talk to daemon')).toBeUndefined();
  });

  it("is w32tm's last sample turned round, the server's offset from the machine", () => {
    const chart = [
      'Tracking time.windows.com [20.101.57.9:123].',
      'Collecting 2 samples.',
      'The current time is 10/12/2026 12:00:00.',
      '12:00:00, +00.0123456s',
      '12:00:02, -01.5000000s'
    ].join('\r\n');
    expect(w32tmOffsetMs(chart)).toBeCloseTo(1500, 6);
    expect(w32tmOffsetMs('12:00:00, error: 0x800705B4')).toBeUndefined();
  });
});
