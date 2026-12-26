// The page the stack is followed on, and what it asks: the services and their logs as they happen (server-sent
// events), and to start, stop or restart one. For this machine only: it listens on loopback, answers only to a
// loopback name (so a site can't reach it by pointing its own name here), and takes a change only as JSON, which a
// browser won't send from another site without asking first.

import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { View } from './service.ts';
import type { Happened, Stack } from './stack.ts';

const PAGE = new URL('page.html', import.meta.url);
const NAMES = new Set(['localhost', '127.0.0.1', '[::1]']);
const ACTIONS = new Set(['start', 'stop', 'restart']);
const ACTION = /^\/api\/services\/([\w-]+)\/([a-z]+)$/;

/** Everything so far, which a page is told first. */
interface Everything {
  type: 'all';
  title: string;
  services: readonly View[];
  logs: Record<string, readonly string[]>;
}

function answer(response: ServerResponse, status: number, body = '') {
  response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8' }).end(body);
}

function events(stack: Stack, title: string, request: IncomingMessage, response: ServerResponse) {
  response.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store' });
  const send = (event: Everything | Happened) => response.write(`data: ${JSON.stringify(event)}\n\n`);
  const services = stack.views;
  const logs = Object.fromEntries(services.map(({ name }) => [name, stack.logOf(name)]));
  send({ type: 'all', title, services, logs });
  const unfollow = stack.follow(send);
  request.on('close', unfollow);
}

// Refused unless it is JSON (what another site can't send unasked) for a service and an action there are.
function act(stack: Stack, request: IncomingMessage, response: ServerResponse, [, name, action]: RegExpExecArray) {
  if (request.headers['content-type'] !== 'application/json') return answer(response, 415);
  if (!stack.has(name) || !ACTIONS.has(action)) return answer(response, 404);
  if (action === 'start') stack.start(name);
  else if (action === 'stop') void stack.stop(name);
  else void stack.restart(name);
  answer(response, 202);
}

/** Serves the page. */
export function serve(stack: Stack, title: string, port: number): Promise<Server> {
  const server = createServer((request, response) => {
    // The host is checked before anything, then the page, its events, and what it asks for.
    const host = (request.headers.host ?? '').replace(/:\d+$/, '');
    if (!NAMES.has(host)) return answer(response, 403);
    const route = `${request.method} ${request.url}`;
    const action = ACTION.exec(request.url ?? '');
    if (route === 'GET /') {
      response.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY' });
      response.end(readFileSync(PAGE));
    } else if (route === 'GET /api/events') events(stack, title, request, response);
    else if (request.method === 'POST' && action !== null) act(stack, request, response, action);
    else answer(response, 404);
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve(server));
  });
}
