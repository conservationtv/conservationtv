// A metering reverse proxy in front of the lab's API (dev/api.sh): every request's method, path, status, sizes, time
// and signing device, one JSON line each in .state/meter.jsonl, so what the agents cost the API can be counted
// (dev/meter-report.mjs). devnet's ha-api route points here (6522); it forwards to the API on 6521. WebSocket upgrades
// are piped through and logged when they open.
import { appendFileSync, mkdirSync } from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import { fileURLToPath } from 'node:url';

const state = fileURLToPath(new URL('../.state/', import.meta.url));
mkdirSync(state, { recursive: true });
const file = `${state}meter.jsonl`;
const upstream = { host: '::1', port: 6521 };

// The device that signed (RFC 9421: `Signature-Input: sig=(...);keyid="..."`), or the session, never its token.
function caller(headers) {
  const keyid = /keyid="([^"]+)"/.exec(String(headers['signature-input'] ?? ''))?.[1];
  if (keyid) return `device:${keyid.slice(0, 16)}`;
  return headers.authorization ? 'session' : 'anonymous';
}

const server = http.createServer((request, response) => {
  const started = process.hrtime.bigint();
  let sent = 0;
  let received = 0;
  const forward = http.request(
    { ...upstream, method: request.method, path: request.url, headers: request.headers },
    answer => {
      response.writeHead(answer.statusCode ?? 502, answer.headers);
      answer.on('data', chunk => (received += chunk.length));
      answer.pipe(response);
      answer.on('end', () => {
        appendFileSync(
          file,
          `${JSON.stringify({
            t: Date.now(),
            method: request.method,
            path: request.url?.split('?')[0],
            status: answer.statusCode,
            ms: Number(process.hrtime.bigint() - started) / 1e6,
            requestBytes: sent,
            responseBytes: received,
            caller: caller(request.headers),
            agent: request.headers['user-agent']
          })}\n`
        );
      });
    }
  );
  forward.on('error', () => {
    response.writeHead(502).end();
  });
  request.on('data', chunk => (sent += chunk.length));
  request.pipe(forward);
});

server.on('upgrade', (request, socket, head) => {
  const up = net.connect(upstream.port, upstream.host, () => {
    const lines = [`${request.method} ${request.url} HTTP/1.1`];
    for (let i = 0; i < request.rawHeaders.length; i += 2)
      lines.push(`${request.rawHeaders[i]}: ${request.rawHeaders[i + 1]}`);
    up.write(`${lines.join('\r\n')}\r\n\r\n`);
    up.write(head);
    socket.pipe(up);
    up.pipe(socket);
    appendFileSync(
      file,
      `${JSON.stringify({ t: Date.now(), method: 'UPGRADE', path: request.url?.split('?')[0], caller: caller(request.headers) })}\n`
    );
  });
  up.on('error', () => socket.destroy());
  socket.on('error', () => up.destroy());
});

server.listen(6522, '::', () => console.log('metering on 6522 → 6521'));
