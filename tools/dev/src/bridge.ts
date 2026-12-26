// Linux only: lets Docker's containers reach a port of this machine that is served on loopback alone, as Docker Desktop
// does by itself. The relays call gatekeeper's dev server through `host.docker.internal`, which on Linux is the
// address of Docker's own bridge: this listens there, where only containers and this machine are, and passes it on.
//
//   node bridge.ts <port>

import { spawnSync } from 'node:child_process';
import { connect, createServer } from 'node:net';

const port = Number(process.argv[2]);
const format = '{{(index .IPAM.Config 0).Gateway}}';
const inspected = spawnSync('docker', ['network', 'inspect', 'bridge', '--format', format], { encoding: 'utf8' });
const host = inspected.stdout?.trim();
if (inspected.status !== 0 || !host) throw new Error(`Docker's bridge can't be found: ${inspected.stderr}`);

const server = createServer(from => {
  const to = connect({ host: 'localhost', port });
  from.pipe(to).pipe(from);
  from.on('error', () => to.destroy());
  to.on('error', () => from.destroy());
});
server.listen(port, host, () => console.log(`Passing ${host}:${port} on to localhost:${port}`));
