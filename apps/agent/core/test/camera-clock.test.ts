import { createServer, type Server } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { readCameraClock, senderReportTime } from '../src/cameras/rtsp.ts';

// A camera's clock, read from the first RTCP sender report on one of its streams, played over the probe's connection.

const NTP_UNIX_OFFSET_SECONDS = 2_208_988_800;

/** An RTCP sender report saying its NTP clock read `ms` (Unix epoch milliseconds), after a receiver report. */
function compound(ms: number): Buffer {
  const receiver = Buffer.alloc(8);
  receiver.writeUInt8(0x80, 0);
  receiver.writeUInt8(201, 1);
  receiver.writeUInt16BE(1, 2);
  const sender = Buffer.alloc(28);
  sender.writeUInt8(0x80, 0);
  sender.writeUInt8(200, 1);
  sender.writeUInt16BE(6, 2);
  const seconds = Math.floor(ms / 1000);
  sender.writeUInt32BE(seconds + NTP_UNIX_OFFSET_SECONDS, 8);
  sender.writeUInt32BE(Math.round(((ms - seconds * 1000) / 1000) * 2 ** 32), 12);
  return Buffer.concat([receiver, sender]);
}

function interleaved(channel: number, payload: Buffer): Buffer {
  const head = Buffer.from([0x24, channel, 0, 0]);
  head.writeUInt16BE(payload.length, 2);
  return Buffer.concat([head, payload]);
}

const SDP = [
  'v=0',
  'm=video 0 RTP/AVP 96',
  'a=control:trackID=1',
  'm=audio 0 RTP/AVP 97',
  'a=control:trackID=2',
  ''
].join('\r\n');

/** A camera that answers DESCRIBE, SETUP and PLAY, then sends RTP and then a sender report `ahead` ms ahead of now. */
function camera(ahead: number | undefined, requests: string[]): Promise<Server> {
  const server = createServer(socket => {
    let received = '';
    socket.on('data', chunk => {
      // Each whole request is answered in turn: DESCRIBE with the description, SETUP with a session, PLAY with media.
      received += chunk.toString('latin1');
      for (let end = received.indexOf('\r\n\r\n'); end !== -1; end = received.indexOf('\r\n\r\n')) {
        // The request's method says what to answer with.
        const request = received.slice(0, end);
        received = received.slice(end + 4);
        requests.push(request.split('\r\n')[0]!);
        const cseq = /CSeq: (\d+)/u.exec(request)?.[1];
        const method = request.split(' ')[0];
        const headers = [`RTSP/1.0 200 OK`, `CSeq: ${cseq}`];
        if (method === 'DESCRIBE') {
          headers.push('Content-Type: application/sdp', `Content-Length: ${SDP.length}`, 'Content-Base: rtsp://cam/');
          socket.write(`${headers.join('\r\n')}\r\n\r\n${SDP}`);
        } else if (method === 'SETUP') {
          socket.write(`${[...headers, 'Session: 12345678;timeout=60'].join('\r\n')}\r\n\r\n`);
        } else if (method === 'PLAY') {
          socket.write(`${[...headers, 'Session: 12345678'].join('\r\n')}\r\n\r\n`);
          socket.write(interleaved(0, Buffer.alloc(40, 1)));
          if (ahead !== undefined) setTimeout(() => socket.write(interleaved(1, compound(Date.now() + ahead))), 20);
        }
      }
    });
  });
  return new Promise(resolve => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) server.close();
});

async function urlOf(ahead: number | undefined, requests: string[]): Promise<string> {
  const server = await camera(ahead, requests);
  servers.push(server);
  const { port } = z.object({ port: z.number() }).parse(server.address());
  return `rtsp://127.0.0.1:${port}/stream`;
}

describe('an RTCP sender report', () => {
  it('says its NTP time in Unix milliseconds, found after any other report in its compound packet', () => {
    expect(senderReportTime(compound(1_765_000_000_250))).toBeCloseTo(1_765_000_000_250, 3);
    expect(senderReportTime(Buffer.from([0x80, 201, 0, 1, 0, 0, 0, 0]))).toBeUndefined();
    expect(senderReportTime(Buffer.from('not rtcp'))).toBeUndefined();
  });
});

describe("a camera's clock", () => {
  it("is its first sender report's time against the agent's clock as it arrived, read off its sound's stream", async () => {
    const requests: string[] = [];
    const read = await readCameraClock(await urlOf(2_000, requests), AbortSignal.timeout(2_000));
    expect(read.ok).toBe(true);
    if (read.ok) expect(read.offsetMs).toBeGreaterThan(1_900);
    if (read.ok) expect(read.offsetMs).toBeLessThan(2_100);
    expect(requests).toEqual([
      expect.stringMatching(/^DESCRIBE rtsp:\/\/127\.0\.0\.1:\d+\/stream RTSP\/1\.0$/u),
      'SETUP rtsp://cam/trackID=2 RTSP/1.0',
      'PLAY rtsp://cam/ RTSP/1.0'
    ]);
  });

  it('says nothing of a camera that sends no sender report in time', async () => {
    const read = await readCameraClock(await urlOf(undefined, []), AbortSignal.timeout(300));
    expect(read).toEqual({ ok: false, reason: 'timed out' });
  });
});
