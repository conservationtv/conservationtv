// How a vignette stream composed elsewhere is followed (docs/shows.md, "Layers"): what its address can't say, as SSE
// and polling are both read by `https:`. Named as vignette names its transports (`@strangecyan/vignette/transports`).

/**
 * The transports a stream from elsewhere is followed by: `sse`, server-sent events; `websocket`, a WebSocket; `poll`,
 * one JSON document read again every few seconds, which needs no more than file storage to serve.
 */
export const STREAM_TRANSPORTS = ['sse', 'websocket', 'poll'] as const;

export type StreamTransport = (typeof STREAM_TRANSPORTS)[number];

/** Whether `transport` reads the address `url`: a WebSocket by `wss:` (or `ws:`), the others by `https:` (or `http:`). */
export function transportReads(transport: StreamTransport, url: string): boolean {
  return (transport === 'websocket' ? /^wss?:/iu : /^https?:/iu).test(url);
}
