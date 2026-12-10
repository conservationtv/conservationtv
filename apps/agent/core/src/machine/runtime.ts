import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { machineMetrics } from '@conservationtv/reports';
import { BehaviorSubject } from 'rxjs';
import { z } from 'zod';
import type { AgentConfiguration } from '../config.ts';
import { AddressReporter, type LanAddress, lanAddresses } from './addresses.ts';
import { machineClockOffsetMs } from './clock.ts';
import { availableMemory } from './memory.ts';
import { type Metric, type MetricQueue, type MetricReporter, gauge, useMetricReporter } from '../reporting/reporter.ts';

// Machine metrics: on an interval, sample the machine the agent runs on and submit the samples to the studio API as
// metrics about the agent's device (see reporting/reporter.ts). Each sample also finds the machine's addresses (addresses.ts),
// reported whenever they change.
//
// Each sample is submitted as it is, a gauge, rather than summarised per interval as the other monitors' are, so this
// runtime keeps its own timer rather than a sampler's (reporting/sampler.ts): it shares only the agent's reporter.
//
// The machine's clock offset, as its time service says (clock.ts), is asked at most every `CLOCK_CHECK_MS`, since
// Windows asks its time server each time; it is submitted beside the sample it was asked with, where there is one.

/** How often the machine's clock offset is asked, at most. */
const CLOCK_CHECK_MS = 60_000;

/** What the machine metrics runtime should do. */
export const MachineSpecSchema = z.object({
  /** How often to sample and submit. */
  intervalMs: z.number().int().min(1_000)
});
export type MachineSpec = z.output<typeof MachineSpecSchema>;

/** A store's capacity and what is left of it, in bytes. */
export interface Capacity {
  total: number;
  free: number;
}

/** The machine's memory, in bytes. */
export interface MemoryCapacity extends Capacity {
  /**
   * What the machine can give programs without swapping, counting the cache it would drop for them, as the OS judges
   * it (memory.ts). What to judge memory by: `free` is what is unused outright, which macOS keeps near nothing.
   */
  available: number;
}

/** One sample of the machine. Byte counts are bytes; utilisation is a percentage of every core. */
export interface MachineSample {
  /** ISO 8601. */
  observedAt: string;
  /** Busy time across every core since the previous sample; `null` for the first, which has nothing to compare. */
  cpuUtilisation: number | null;
  cpuCount: number;
  /**
   * The kernel's 1-minute load average. Its 5- and 15-minute averages are not reported: sampled every 15 seconds,
   * this one is a record of load that longer windows can be computed from when it is read.
   */
  load: number;
  memory: MemoryCapacity;
  /** The filesystem the agent's directory is on; `null` when it cannot be read. */
  disk: Capacity | null;
  uptimeSeconds: number;
  /** The agent's own resident memory. */
  agentRss: number;
  /** Where the machine can be reached on its network, the default route's first. */
  addresses: LanAddress[];
}

export interface MachineStatus {
  /** Whether a spec is applied and the machine is being sampled. */
  running: boolean;
  intervalMs: number | null;
  /** The subject the reports are about, once the studio API has said which device the agent is. */
  subjectId: string | null;
  latest: MachineSample | null;
  /** Reports sampled but not yet accepted. */
  pending: number;
  /** Reports accepted since the agent started; carried across spec changes. */
  submitted: number;
  /** ISO 8601. */
  lastSubmittedAt: string | null;
  /** Why the last attempt to identify or submit failed; cleared by the next success. */
  lastError: string | null;
}

const STOPPED: MachineStatus = {
  running: false,
  intervalMs: null,
  subjectId: null,
  latest: null,
  pending: 0,
  submitted: 0,
  lastSubmittedAt: null,
  lastError: null
};

/** Every core's busy and total time so far, in milliseconds. */
function cpuTimes() {
  let busy = 0;
  let total = 0;
  for (const cpu of os.cpus()) {
    const { user, nice, sys, idle, irq } = cpu.times;
    busy += user + nice + sys + irq;
    total += user + nice + sys + idle + irq;
  }
  return { busy, total };
}

type CpuTimes = ReturnType<typeof cpuTimes>;

async function diskUsage(directory: string): Promise<Capacity | null> {
  try {
    const stats = await statfs(directory);
    return { total: stats.blocks * stats.bsize, free: stats.bavail * stats.bsize };
  } catch {
    return null;
  }
}

/** The sample's metrics, as the studio API takes them. */
function metricsOf(sample: MachineSample): Metric[] {
  const metrics = [
    gauge(machineMetrics.cpuCount, sample.cpuCount),
    gauge(machineMetrics.load, sample.load, { window: '1m' }),
    gauge(machineMetrics.memoryTotal, sample.memory.total),
    gauge(machineMetrics.memoryAvailable, sample.memory.available),
    gauge(machineMetrics.uptime, sample.uptimeSeconds),
    gauge(machineMetrics.agentMemory, sample.agentRss)
  ];
  if (sample.cpuUtilisation !== null) metrics.push(gauge(machineMetrics.cpuUtilisation, sample.cpuUtilisation));
  if (sample.disk !== null) {
    metrics.push(gauge(machineMetrics.diskTotal, sample.disk.total));
    metrics.push(gauge(machineMetrics.diskFree, sample.disk.free));
  }
  return metrics;
}

/** Samples the machine on an interval, and submits each sample to the studio API as metrics about the agent's device. */
export class MachineRuntime {
  readonly status$ = new BehaviorSubject<MachineStatus>(STOPPED);
  private readonly reporter: MetricReporter;
  private readonly queue: MetricQueue;
  private readonly addresses: AddressReporter;
  private timer: ReturnType<typeof setInterval> | undefined = undefined;
  private previousCpu: CpuTimes | undefined = undefined;
  /** Whether a tick is under way: a slow submission skips the ticks it overlaps rather than piling up. */
  private ticking = false;
  /** When the clock's offset was last asked (epoch milliseconds). */
  private clockAskedAt: number | undefined = undefined;

  constructor(private readonly config: AgentConfiguration) {
    this.reporter = useMetricReporter();
    this.queue = this.reporter.queue();
    this.addresses = new AddressReporter();
  }

  /** Sample at `spec`'s interval from now on. Accepted as soon as the timer is set; the studio API is asked later. */
  async apply(spec: MachineSpec): Promise<void> {
    if (this.config.type === 'direct') throw new Error('A direct agent has no studio API to report to');
    this.clear();
    this.previousCpu = cpuTimes();
    const current = this.status$.getValue();
    this.status$.next({ ...current, running: true, intervalMs: spec.intervalMs });
    this.timer = setInterval(() => void this.tick(), spec.intervalMs);
  }

  /** Stop sampling, and drop what was not submitted. Safe when it never started. */
  async teardown(): Promise<void> {
    this.clear();
    this.queue.clear();
    this.addresses.clear();
    const current = this.status$.getValue();
    this.status$.next({ ...current, running: false, intervalMs: null, pending: 0 });
  }

  /** Stop the timer for good when the agent stops; not a removal, so the status is left as it was. */
  dispose(): void {
    this.clear();
    this.status$.complete();
  }

  private async tick(): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      const sample = await this.sample();
      const clock = await this.clockOffset();
      const metrics = metricsOf(sample);
      if (clock !== undefined) metrics.push(gauge(machineMetrics.clockOffset, clock));
      this.queue.queue(sample.observedAt, metrics);
      this.update({ latest: sample });
      await this.submit(sample.addresses);
    } finally {
      this.ticking = false;
    }
  }

  /** The clock's offset in milliseconds, when it was not asked in the last `CLOCK_CHECK_MS` and the machine says. */
  private async clockOffset(): Promise<number | undefined> {
    const now = Date.now();
    if (this.clockAskedAt !== undefined && now - this.clockAskedAt < CLOCK_CHECK_MS) return undefined;
    this.clockAskedAt = now;
    return machineClockOffsetMs();
  }

  private async sample(): Promise<MachineSample> {
    const cpu = cpuTimes();
    const previous = this.previousCpu;
    this.previousCpu = cpu;
    const elapsed = previous === undefined ? 0 : cpu.total - previous.total;
    const cpuUtilisation = previous === undefined || elapsed <= 0 ? null : ((cpu.busy - previous.busy) / elapsed) * 100;
    const [load] = os.loadavg();
    const disk = await diskUsage(this.config.directory);
    const addresses = await lanAddresses();
    const available = await availableMemory();
    const memory = process.memoryUsage();
    const now = new Date();
    return {
      observedAt: now.toISOString(),
      cpuUtilisation,
      cpuCount: os.availableParallelism(),
      load: load!,
      memory: { total: os.totalmem(), free: os.freemem(), available },
      disk,
      uptimeSeconds: os.uptime(),
      agentRss: memory.rss,
      addresses
    };
  }

  /**
   * Submit every pending report, keeping them for the next tick if that fails, and the addresses if they changed,
   * tried again next tick likewise.
   */
  private async submit(addresses: LanAddress[]) {
    try {
      const { accepted, submittedAt } = await this.queue.submit();
      const current = this.status$.getValue();
      this.update({ submitted: current.submitted + accepted, lastSubmittedAt: submittedAt, lastError: null });
      await this.addresses.submit(addresses);
    } catch (error) {
      const failure = error instanceof Error ? error : new Error(String(error));
      this.update({ lastError: failure.message });
    }
  }

  private update(change: Partial<MachineStatus>) {
    if (this.status$.closed) return;
    const current = this.status$.getValue();
    const { reporter, queue } = this;
    this.status$.next({ ...current, ...change, subjectId: reporter.subjectId, pending: queue.queued });
  }

  private clear(): void {
    if (this.timer === undefined) return;
    clearInterval(this.timer);
    this.timer = undefined;
  }
}
