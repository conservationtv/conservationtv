import { describe, expect, it } from 'vitest';
import { withWebSocketLayers, type TransportedShowLayer } from '../../src/configuration/plan/index.ts';
import { transportReads } from '../../src/shows/transports.ts';

describe('how a stream from elsewhere is followed', () => {
  it('is by a transport that reads its address', () => {
    expect(transportReads('websocket', 'wss://example.com/show')).toBe(true);
    expect(transportReads('sse', 'https://example.com/show')).toBe(true);
    expect(transportReads('poll', 'https://example.com/show.json')).toBe(true);
    expect(transportReads('websocket', 'https://example.com/show')).toBe(false);
    expect(transportReads('sse', 'wss://example.com/show')).toBe(false);
    expect(transportReads('poll', 'wss://example.com/show')).toBe(false);
  });

  it('tells agents from before transports only of the layers they can follow', () => {
    const composed: TransportedShowLayer = {
      id: 'clock',
      url: 'https://api.example.com/clock/follow',
      transport: 'websocket',
      external: false
    };
    const socket: TransportedShowLayer = {
      id: 'socket',
      url: 'wss://example.com/show',
      transport: 'websocket',
      external: true
    };
    const polled: TransportedShowLayer = {
      id: 'polled',
      url: 'https://example.com/show.json',
      transport: 'poll',
      external: true
    };
    const show = { id: 'show', url: 'https://api.example.com/follow', layers: [composed, polled, socket] };
    const told = withWebSocketLayers({ peers: [], show });
    expect(told.show?.layers).toEqual([
      { id: 'clock', url: composed.url, external: false },
      { id: 'socket', url: socket.url, external: true }
    ]);
  });
});
