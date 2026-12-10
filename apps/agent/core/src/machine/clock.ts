import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

// The machine's clock against the time servers it follows, as its time service says, so a wrong agent clock is a
// finding about the device rather than a mystery about every camera on it (`machine.clock.offset`): chrony's
// `chronyc tracking` where it is installed (Linux, and macOS with chrony), and Windows Time's `w32tm /stripchart`
// against the server it is configured with. Nothing where neither is installed or answers.

const run = promisify(execFile);

/** How long the time service has to answer. */
const TIMEOUT_MS = 5_000;

/**
 * The offset `chronyc tracking` gives, in milliseconds, positive when the machine's clock is ahead: its `System time`
 * line, `0.000012345 seconds fast of NTP time` (ahead) or `slow`. None when the output has no such line.
 */
export function chronycOffsetMs(output: string): number | undefined {
  const [, seconds, direction] = /^System time\s*:\s*([\d.]+) seconds (fast|slow) of NTP time/mu.exec(output) ?? [];
  if (seconds === undefined) return undefined;
  const ms = Number(seconds) * 1000;
  if (!Number.isFinite(ms)) return undefined;
  return direction === 'fast' ? ms : -ms;
}

/**
 * The offset `w32tm /stripchart … /dataonly` gives, in milliseconds, positive when the machine's clock is ahead: its
 * last sample line, `12:00:00, +00.0123456s`, is how far the server's clock is from the machine's (positive when the
 * machine's is behind), so its sign is turned. None when there is no sample: the server did not answer.
 */
export function w32tmOffsetMs(output: string): number | undefined {
  const samples = [...output.matchAll(/^\d{1,2}:\d{2}:\d{2},\s*([+-]?\d+(?:\.\d+)?)s\s*$/gmu)];
  const seconds = samples.at(-1)?.[1];
  if (seconds === undefined) return undefined;
  const ms = Number(seconds) * 1000;
  return Number.isFinite(ms) ? -ms : undefined;
}

/** The server Windows Time follows, from `w32tm /query /source`: none when it follows the local clock alone. */
function w32tmSource(output: string): string | undefined {
  const source = output.trim().split(',')[0]?.trim();
  if (source === undefined || source === '' || /local cmos clock|free-running/iu.test(source)) return undefined;
  return source;
}

/** What a command wrote, or none when it is not installed, fails or takes too long. */
async function output(command: string, args: string[]): Promise<string | undefined> {
  try {
    const { stdout } = await run(command, args, { timeout: TIMEOUT_MS, windowsHide: true });
    return stdout;
  } catch {
    return undefined;
  }
}

/** The machine's clock offset from its time service, in milliseconds (positive when ahead); none where it can't say. */
export async function machineClockOffsetMs(platform = process.platform): Promise<number | undefined> {
  if (platform === 'win32') {
    const source = w32tmSource((await output('w32tm', ['/query', '/source'])) ?? '');
    if (source === undefined) return undefined;
    const chart = await output('w32tm', ['/stripchart', `/computer:${source}`, '/samples:1', '/dataonly']);
    return chart === undefined ? undefined : w32tmOffsetMs(chart);
  }
  const tracking = await output('chronyc', ['tracking']);
  return tracking === undefined ? undefined : chronycOffsetMs(tracking);
}
