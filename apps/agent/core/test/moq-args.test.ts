import { describe, expect, it } from 'vitest';
import { moqExportArgs, moqPublishArgs, moqSocketsEnv } from '../src/binaries/moq.ts';
import { PROGRAMME_PACING } from '../src/output/obs/relay.ts';

// The moq CLI's arguments, as conservationtv/moq 0.22.2-ctv.1 parses them: global flags before the verb, RTSP into
// MoQ for every publisher, and RTMP out of it for OBS's inputs.

describe("a publisher's moq CLI", () => {
  it("pulls its source over RTSP, the camera's own sizes beside it, reporting on its uplink, and makes no size itself", () => {
    const camera = [{ width: 640, height: 360, bitrate: 300_000, url: 'rtsp://127.0.0.1:8554/e1/size-360' }];
    expect(moqPublishArgs('live.hang', 'rtsp://127.0.0.1:8554/_publish/e1/cam', { camera })).toEqual([
      '--connect-version',
      'moq-lite-07',
      '--connect-timeout',
      '5s',
      'import',
      '--broadcast',
      'live.hang',
      '--report',
      'rtsp',
      '--connect',
      'rtsp://127.0.0.1:8554/_publish/e1/cam',
      '--camera-size',
      '640x360@300000=rtsp://127.0.0.1:8554/e1/size-360'
    ]);
    expect(moqPublishArgs('live.hang', 'rtsp://127.0.0.1:8554/_publish/e1/cam').slice(4)).toEqual([
      'import',
      '--broadcast',
      'live.hang',
      '--report',
      'rtsp',
      '--connect',
      'rtsp://127.0.0.1:8554/_publish/e1/cam'
    ]);
  });
});

describe("an OBS input's moq CLI", () => {
  it('pushes into its MediaMTX path as /<app>/<key>, holding frames back from their arrival, with no --max-age', () => {
    const target = 'rtmp://127.0.0.1:19350/inputs/0198c9f2-1d1e-7c3a-9f00-1234567890ab';
    const args = moqExportArgs('live.hang', target, { delay: '300ms' });
    expect(args).toEqual([
      '--connect-version',
      'moq-lite-07',
      '--connect-timeout',
      '5s',
      '--broadcast',
      'live.hang',
      'export',
      'rtmp',
      '--connect',
      'rtmp://127.0.0.1:19350/inputs/0198c9f2-1d1e-7c3a-9f00-1234567890ab',
      '--delay',
      '300ms'
    ]);
    expect(args).not.toContain('--max-age');
    expect(moqExportArgs('live.hang', target, { delay: '300ms', delayFrom: 'arrival' })).toEqual(args);
  });

  it("counts the programme's delay from each frame's capture, as every OBS input does", () => {
    const target = 'rtmp://127.0.0.1:19350/inputs/0198c9f2-1d1e-7c3a-9f00-1234567890ab';
    expect(moqExportArgs('live.hang', target, PROGRAMME_PACING).slice(4)).toEqual([
      '--broadcast',
      'live.hang',
      'export',
      'rtmp',
      '--connect',
      target,
      '--delay',
      '800ms',
      '--delay-from',
      'capture'
    ]);
  });

  it('is told its sockets in its environment, the rendition selection socket among them', () => {
    const sockets = { relays: '/tmp/r', status: '/tmp/s', renditionSelection: '/tmp/q' };
    expect(moqSocketsEnv(sockets, { MOQ_SOCKET_SECRET: 'secret' })).toEqual({
      MOQ_SOCKET_SECRET: 'secret',
      MOQ_RELAYS_SOCKET: '/tmp/r',
      MOQ_STATUS_SOCKET: '/tmp/s',
      MOQ_RENDITION_SELECTION_SOCKET: '/tmp/q'
    });
  });
});
