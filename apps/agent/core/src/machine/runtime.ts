import { statfs } from 'node:fs/promises';
import os from 'node:os';
import { machineMetrics } from '@conservationtv/reports';
import { BehaviorSubject } from 'rxjs';
import { z } from 'zod';
import type { AgentConfiguration } from '../config.ts';
import { AddressReporter, type LanAddress, lanAddresses } from './addresses.ts';
import { availableMemory } from './memory.ts';
import { type Metric, type MetricQueue, type MetricReporter, gauge, useMetricReporter } from '../reporting/reporter.ts';

export const MachineSpecSchema = z.object({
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

export interface MachineSample {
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
  agentRss: number;
  addresses: LanAddress[];
}

export interface MachineStatus {
  running: boolean;
  intervalMs: number | null;
  subjectId: string | null;
  latest: MachineSample | null;
  pending: number;
  /** Reports accepted since the agent started; carried across spec changes. */
  submitted: number;
  lastSubmittedAt: string | null;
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

export class MachineRuntime {
  readonly status$ = new BehaviorSubject<MachineStatus>(STOPPED);
  private readonly reporter: MetricReporter;
  private readonly queue: MetricQueue;
  private readonly addresses: AddressReporter;
  private timer: ReturnType<typeof setInterval> | undefined = undefined;
  private previousCpu: CpuTimes | undefined = undefined;
  /** Whether a tick is under way: a slow submission skips the ticks it overlaps rather than piling up. */
  private ticking = false;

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
      this.queue.queue(sample.observedAt, metricsOf(sample));
      this.update({ latest: sample });
      await this.submit(sample.addresses);
    } finally {
      this.ticking = false;
    }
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
