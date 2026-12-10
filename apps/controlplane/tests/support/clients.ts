import { MOQ_CLI_VERSION, MOQ_WIRE } from '@conservationtv/moq-generation';
import { spawn, type ChildProcess } from 'node:child_process';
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

/**
 * Run the CLI in a container on the cluster's network. Docker keeps the container's stdin open for as long as the
 * process holds it, so a publisher (`import h264`, Annex B H.264 from stdin) stays connected with nothing to send until
 * its input is closed; a viewer (`export`) stays subscribed until it is interrupted.
 */
function run(cluster: StartedMoqCluster, dial: Dial, stage: string[]): MoqClient {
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
      BROADCAST,
      ...stage
    ],
    { stdio: ['pipe', 'ignore', 'pipe'] }
  );
  const log: string[] = [];
  child.stderr?.on('data', (chunk: Buffer) => log.push(chunk.toString()));
  const exited = new Promise<number | null>(resolve => child.on('exit', resolve));
  return {
    log,
    exited,
    async stop() {
      if (child.exitCode !== null) return child.exitCode;
      if (stage[0] === 'import') child.stdin?.end();
      else spawn('docker', ['kill', '--signal', 'INT', name], { stdio: 'ignore' });
      const timeout = setTimeout(() => spawn('docker', ['rm', '-f', name], { stdio: 'ignore' }), 15_000);
      const code = await exited;
      clearTimeout(timeout);
      return code;
    }
  };
}

/** A publisher of the broadcast beneath the credential's root, holding its session open. */
export const publisher = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['import', 'h264']);

/** A viewer of the broadcast beneath the credential's root, subscribed until stopped. */
export const viewer = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['export', 'h264']);
