import { eq, gte } from 'drizzle-orm';
import { z } from 'zod';
import type { Database, Queryable } from '../db/client.ts';
import { relayMachines } from '../db/schema.ts';
import type { MachineServices, PrivateService } from '../env/config.ts';
import { useEnvironment } from '../env/env.ts';

// Reading each relay machine: what the machine itself is doing, from its Netdata, and what the Iroh relay on it is
// doing, from the relay's metrics. Neither listens to the internet: each is reached through the machine's Cloudflare
// Tunnel, by a VPC service binding of its own (`MACHINE_SERVICES`). The scheduled run keeps the latest of each
// (`relay_machines`): placement holds a relay to its machine's CPU and memory limits by it (src/placement/place.ts),
// and the admin UI shows both.

/** How long a machine has to answer one request. */
const REQUEST_TIMEOUT_MS = 5_000;

/** How long a reading is averaged over: the scheduled run's interval. */
const AVERAGED_SECONDS = 60;

/**
 * A VPC service takes its destination from the binding, not the URL: the host here only reads well in a log.
 */
const ORIGIN = 'http://machine.internal';

async function read(service: PrivateService, path: string): Promise<string> {
  const response = await service.fetch(`${ORIGIN}${path}`, { signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`GET ${path} failed (${String(response.status)})`);
  return response.text();
}

/** What Netdata answers a query of one chart with: its dimensions' names after `time`, and a row of their values. */
const ChartSchema = z.object({
  labels: z.array(z.string()),
  data: z.array(z.array(z.number().nullable())).min(1)
});
type Chart = z.output<typeof ChartSchema>;

/** A chart's dimensions over the last minute, averaged, by name. */
async function chart(netdata: PrivateService, name: string): Promise<Map<string, number>> {
  const query = new URLSearchParams({
    chart: name,
    after: String(-AVERAGED_SECONDS),
    points: '1',
    group: 'average',
    format: 'json'
  });
  const answer: Chart = ChartSchema.parse(JSON.parse(await read(netdata, `/api/v1/data?${query.toString()}`)));
  const [row] = answer.data;
  const dimensions = new Map<string, number>();
  answer.labels.forEach((label, index) => {
    // The first column is the row's time; a dimension with nothing collected in the minute has no value.
    const value = row?.[index] ?? undefined;
    if (index > 0 && value !== undefined) dimensions.set(label, value);
  });
  return dimensions;
}

/** What a machine is doing: the shares of its CPU and memory in use, as fractions, and what it has. */
export interface MachineReading {
  cpu: number;
  memory: number;
  memoryTotalMb: number;
  load1: number | null;
}

const sum = (values: Iterable<number>) => [...values].reduce((total, value) => total + value, 0);

/**
 * Read a machine from its Netdata. `system.cpu` has a dimension for each way the CPU is busy, in percent of every
 * core, and none for idle: their sum is what is in use. `system.ram` has what is free, used, cached and buffered, in
 * MiB: `used` leaves out what the kernel would give back.
 */
export async function readMachine(netdata: PrivateService): Promise<MachineReading> {
  const [cpu, ram, load] = await Promise.all([
    chart(netdata, 'system.cpu'),
    chart(netdata, 'system.ram'),
    chart(netdata, 'system.load')
  ]);
  const total = sum(ram.values());
  const used = ram.get('used');
  if (cpu.size === 0 || used === undefined || total <= 0) throw new Error('Netdata answered without CPU or memory');
  return {
    cpu: Math.min(1, Math.max(0, sum(cpu.values()) / 100)),
    memory: Math.min(1, Math.max(0, used / total)),
    memoryTotalMb: Math.round(total),
    load1: load.get('load1') ?? null
  };
}

/** What an Iroh relay has done since it started. */
export interface IrohReading {
  /** Endpoints connected now: those accepted, less those that have left. */
  clients: number;
  /** Bytes received and sent together. */
  bytes: number;
}

/** A Prometheus exposition's samples without labels, by name: all an Iroh relay's metrics are. */
function samples(text: string): Map<string, number> {
  const found = new Map<string, number>();
  for (const line of text.split('\n')) {
    // `name value`; comments start with `#`, and a value that is not a number is not a sample.
    const [name, value] = line.trim().split(/\s+/u);
    if (name === undefined || value === undefined || name.startsWith('#')) continue;
    const number = Number(value);
    if (Number.isFinite(number)) found.set(name, number);
  }
  return found;
}

/** Read an Iroh relay from its metrics. */
export async function readIroh(iroh: PrivateService): Promise<IrohReading> {
  const metrics = samples(await read(iroh, '/metrics'));
  const accepts = metrics.get('relayserver_accepts_total');
  const disconnects = metrics.get('relayserver_disconnects_total');
  if (accepts === undefined || disconnects === undefined) throw new Error('The Iroh relay answered without its counts');
  const received = metrics.get('relayserver_bytes_recv_total') ?? 0;
  const sent = metrics.get('relayserver_bytes_sent_total') ?? 0;
  return { clients: Math.max(0, accepts - disconnects), bytes: received + sent };
}

/** Record a machine's reading, leaving its Iroh half as it was. */
export async function recordMachine(db: Database, node: string, reading: MachineReading, at: Date) {
  const values = { ...reading, machineAt: at };
  await db
    .insert(relayMachines)
    .values({ node, ...values })
    .onConflictDoUpdate({ target: relayMachines.node, set: values });
}

/**
 * Record an Iroh relay's reading, leaving the machine's half as it was. Its rate is what it carried since the last
 * reading; none for the first, or when its count went backwards: the relay restarted.
 */
export async function recordIroh(db: Database, node: string, reading: IrohReading, at: Date) {
  const [before] = await db
    .select({ bytes: relayMachines.irohBytes, at: relayMachines.irohAt })
    .from(relayMachines)
    .where(eq(relayMachines.node, node))
    .limit(1);
  const seconds = before?.at == null ? 0 : (at.getTime() - before.at.getTime()) / 1000;
  const carried = before?.bytes == null ? -1 : reading.bytes - before.bytes;
  const irohKbps = seconds > 0 && carried >= 0 ? Math.round((carried * 8) / 1000 / seconds) : null;
  const values = { irohClients: reading.clients, irohBytes: reading.bytes, irohKbps, irohAt: at };
  await db
    .insert(relayMachines)
    .values({ node, ...values })
    .onConflictDoUpdate({ target: relayMachines.node, set: values });
}

/** Read one of a machine's listeners and record it; one that cannot be read keeps what it last read, and its time. */
async function sample<Reading>(
  machine: MachineServices,
  name: string | undefined,
  what: string,
  readFrom: (service: PrivateService) => Promise<Reading>,
  record: (reading: Reading) => Promise<void>
): Promise<void> {
  const service = name === undefined ? undefined : useEnvironment().privateService(name);
  if (service === undefined) return;
  try {
    await record(await readFrom(service));
  } catch (error) {
    console.warn(JSON.stringify({ event: 'relay_machine_unread', node: machine.node, what, error: String(error) }));
  }
}

/** Read every machine and the Iroh relay on it. Each is read apart: one failing leaves the others' readings whole. */
export async function sampleMachines(): Promise<void> {
  const environment = useEnvironment();
  const db = await environment.database();
  const now = () => new Date(environment.clock());
  await Promise.all(
    environment.variables.MACHINE_SERVICES.flatMap(machine => [
      sample(machine, machine.netdata, 'machine', readMachine, reading =>
        recordMachine(db, machine.node, reading, now())
      ),
      sample(machine, machine.iroh, 'iroh', readIroh, reading => recordIroh(db, machine.node, reading, now()))
    ])
  );
}

/** A machine's reading as placement and the admin UI take it: absent once it is older than `freshSince`. */
export interface MachineStanding {
  cpu: number;
  memory: number;
  memoryTotalMb: number | null;
  load1: number | null;
  at: Date;
}

/** Each machine's reading, where it was read since `freshSince`. */
export async function machineStandings(db: Queryable, freshSince: Date): Promise<Map<string, MachineStanding>> {
  const rows = await db
    .select({
      node: relayMachines.node,
      cpu: relayMachines.cpu,
      memory: relayMachines.memory,
      memoryTotalMb: relayMachines.memoryTotalMb,
      load1: relayMachines.load1,
      at: relayMachines.machineAt
    })
    .from(relayMachines)
    .where(gte(relayMachines.machineAt, freshSince));
  const standings = new Map<string, MachineStanding>();
  for (const { node, cpu, memory, at, ...rest } of rows) {
    if (cpu !== null && memory !== null && at !== null) standings.set(node, { cpu, memory, at, ...rest });
  }
  return standings;
}
