import { spawn, type ChildProcess } from 'node:child_process';
import type { StartedMoqCluster } from './relays.ts';

/** The moq CLI (moq-cli 0.14.3), a real MoQ client, here a publisher or viewer of a broadcast through one relay. */
export const MOQ_CLI_IMAGE = 'moqdev/moq:0.14.3';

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
}

let clientCounter = 0;

/**
 * Run the CLI in a container on the cluster's network. Docker keeps the container's stdin open for as long as the
 * process holds it, so a publisher (`import avc3`, raw H.264 from stdin) stays connected with nothing to send until
 * its input is closed; a viewer (`export`) stays subscribed until it is interrupted.
 */
function run(cluster: StartedMoqCluster, dial: Dial, stage: string[]): MoqClient {
  const name = `moq-client-${process.pid}-${(clientCounter += 1)}`;
  const url = `https://${dial.node}/${dial.root}?jwt=${dial.token}`;
  // The CA is written inside the container, so nothing needs mounting from the host.
  const script = 'printf "%s" "$MOQ_TEST_CA" > /tmp/ca.pem && exec /bin/moq "$@"';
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
      '-e',
      'MOQ_TEST_CA',
      '--entrypoint',
      '/bin/sh',
      MOQ_CLI_IMAGE,
      '-c',
      script,
      'moq',
      '--connect',
      url,
      '--connect-tls-root',
      '/tmp/ca.pem',
      '--broadcast',
      BROADCAST,
      ...stage
    ],
    { env: { ...process.env, MOQ_TEST_CA: cluster.ca }, stdio: ['pipe', 'ignore', 'pipe'] }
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
export const publisher = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['import', 'avc3']);

/** A viewer of the broadcast beneath the credential's root, subscribed until stopped. */
export const viewer = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['export', 'h264']);
