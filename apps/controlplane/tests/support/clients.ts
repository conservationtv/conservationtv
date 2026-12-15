import { MOQ_CLI_VERSION, MOQ_WIRE } from '@conservationtv/moq-generation';
import { spawn, type ChildProcess } from 'node:child_process';
import type { Readable } from 'node:stream';
import { z } from 'zod';
import type { StartedMoqCluster } from './relays.ts';

/**
 * Upstream's moq CLI at the release our build of it is based on (`0.22.2` of `0.22.2-ctv.1`), a real MoQ client, here a
 * publisher or viewer of a broadcast through one relay. Stock, so these tests need no release of ours.
 */
export const MOQ_CLI_IMAGE = `moqdev/moq:${MOQ_CLI_VERSION.replace(/-ctv\.\d+$/, '')}`;

/** The broadcast every client publishes or reads beneath its credential's root. */
const BROADCAST = 'live';

/** A MoQ client process: a container on the cluster's network, dialing one relay with a credential. */
export interface MoqClient {
  /** Everything it has written to stderr, for diagnosing a refusal. */
  log: string[];
  /** Resolves with its exit code when it exits. */
  exited: Promise<number | null>;
  /** End it as its holder would: a publisher's input closes, a viewer is interrupted. */
  stop(): Promise<number | null>;
}

/** Where and with what a client dials. */
export interface Dial {
  /** The relay's node, which is its name on the cluster's network. */
  node: string;
  /** The credential's root: the path to dial. */
  root: string;
  token: string;
  /**
   * Credentials attached in band after it connects: the URL keeps `token` as `?jwt=`, so each of these rides its own
   * AUTH stream (moq-lite-07), which the relay asks gatekeeper about as an `attach`.
   */
  renewals?: string[];
}

let clientCounter = 0;

/** What a client runs beside its stage: the broadcast it names, and what it reads from stdin or writes to stdout. */
interface Run {
  broadcast?: string;
  /** Piped to its stdin: a publisher's media. Without it, stdin stays open with nothing on it. */
  input?: Readable;
  /** Called with each piece of its stdout. */
  output?: (chunk: string) => void;
}

/**
 * Run the CLI in a container on the cluster's network. Docker keeps the container's stdin open for as long as the
 * process holds it, so a publisher (`import h264`, Annex B H.264 from stdin) stays connected with nothing to send until
 * its input is closed; a viewer (`export`) stays subscribed until it is interrupted.
 */
function run(cluster: StartedMoqCluster, dial: Dial, stage: string[], options: Run = {}): MoqClient {
  const name = `moq-client-${process.pid}-${(clientCounter += 1)}`;
  const url = `https://${dial.node}/${dial.root}?jwt=${dial.token}`;
  // The image has no shell: the CA is mounted read-only from the cluster's directory, where the relays' was issued.
  const child: ChildProcess = spawn(
    'docker',
    [
      'run',
      '--rm',
      '-i',
      '--name',
      name,
      '--network',
      cluster.network.getName(),
      '--volume',
      `${cluster.caPath}:/etc/moq/test-ca.pem:ro`,
      MOQ_CLI_IMAGE,
      '--connect-version',
      MOQ_WIRE,
      '--connect',
      url,
      '--connect-tls-root',
      '/etc/moq/test-ca.pem',
      ...(dial.renewals ?? []).flatMap(renewal => ['--connect-token', renewal]),
      '--broadcast',
      options.broadcast ?? BROADCAST,
      ...stage
    ],
    { stdio: ['pipe', options.output === undefined ? 'ignore' : 'pipe', 'pipe'] }
  );
  const log: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  child.stdout?.on('data', (chunk: Buffer) => options.output?.(chunk.toString()));
  if (options.input !== undefined && child.stdin !== null) options.input.pipe(child.stdin);
  // A publisher stopped while its input still writes: the pipe breaking is how its input learns it is gone.
  child.stdin?.on('error', () => undefined);
  const exited = new Promise<number | null>(resolve => child.on('exit', resolve));
  return {
    log,
    exited,
    async stop() {
      // A publisher ends when its input closes, anything else when interrupted; either is removed if it hangs on.
      if (child.exitCode !== null) return child.exitCode;
      if (stage[0] === 'import') {
        options.input?.unpipe();
        child.stdin?.end();
      } else spawn('docker', ['kill', '--signal', 'INT', name], { stdio: 'ignore' });
      const timeout = setTimeout(() => spawn('docker', ['rm', '-f', name], { stdio: 'ignore' }), 15_000);
      const code = await exited;
      clearTimeout(timeout);
      return code;
    }
  };
}

/**
 * A publisher of the broadcast beneath the credential's root, holding its session open: sending `media` (Annex B H.264)
 * as it arrives, or nothing.
 */
export const publisher = (cluster: StartedMoqCluster, dial: Dial, media?: Readable) =>
  run(cluster, dial, ['import', 'h264'], { input: media });

/** A viewer of the broadcast beneath the credential's root, subscribed until stopped. */
export const viewer = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['export', 'h264']);

/** How long `fetchFrame` waits for a frame before it gives up. */
const FETCH_TIMEOUT_MS = 20_000;

/** A frame as `moq fetch --json` prints it: where it is in its track, and its payload in base64. */
const FrameSchema = z.object({ group: z.number(), frame: z.number(), payload: z.base64() });
type Frame = z.output<typeof FrameSchema>;

/**
 * The payload of the first frame of `track` on `broadcast` (relative to the credential's root), as `moq fetch --json`
 * prints it: the newest group's first frame, which for a snapshot track is the whole value. The client is stopped once
 * it has it.
 */
export async function fetchFrame(cluster: StartedMoqCluster, dial: Dial, broadcast: string, track: string) {
  let text = '';
  let found: (line: string) => void = () => undefined;
  const line = new Promise<string>(resolve => {
    found = resolve;
  });
  const client = run(cluster, dial, ['fetch', '--json', track], {
    broadcast,
    output: chunk => {
      text += chunk;
      const end = text.indexOf('\n');
      if (end !== -1) found(text.slice(0, end));
    }
  });
  const timeout = new Promise<undefined>(resolve => setTimeout(resolve, FETCH_TIMEOUT_MS));
  // One that exits first (a short group) has printed all it will.
  const ended = client.exited.then(() => (text.trim() === '' ? undefined : text.trim().split('\n')[0]));
  const first = await Promise.race([line, ended, timeout]);
  await client.stop();
  if (first === undefined) throw new Error(`moq fetch printed no frame of ${track}: ${client.log.join('')}`);
  const frame: Frame = FrameSchema.parse(JSON.parse(first));
  return Buffer.from(frame.payload, 'base64');
}
