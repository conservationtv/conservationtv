import { spawn, type ChildProcess } from 'node:child_process';
import type { StartedMoqCluster } from './relays.ts';

export const MOQ_CLI_IMAGE = 'moqdev/moq:0.14.3';

const BROADCAST = 'live';

export interface MoqClient {
  log: string[];
  /** Resolves with its exit code when it exits. */
  exited: Promise<number | null>;
  stop(): Promise<number | null>;
}

/** Where and with what a client dials. */
export interface Dial {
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

export const publisher = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['import', 'avc3']);

export const viewer = (cluster: StartedMoqCluster, dial: Dial) => run(cluster, dial, ['export', 'h264']);
