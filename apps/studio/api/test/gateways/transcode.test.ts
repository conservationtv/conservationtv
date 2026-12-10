import type { CameraSettings } from '@conservationtv/cameras';
import { describe, expect, it } from 'vitest';
import { announcedLive, connectedBroadcast } from '../../src/gateways/conservationtv.ts';
import { madeSizes } from '../../src/topology/sizes.ts';

// Made sizes (docs/TEMP-moq-022/11-transcode.md, stage 1): which of an exposure's sizes `moq transcode` makes, and the
// broadcast the conservation.tv gateway tells its readers to watch for them.

const AXIS: CameraSettings = {
  driver: 'axis',
  host: 'http://192.168.1.10',
  resolutions: ['1920x1080', '1280x720', '640x480', '640x360']
};

describe("an exposure's made sizes", () => {
  it('leaves out every size the camera gives itself, its own picture included', () => {
    expect(madeSizes([1080, 720, 540, 360], AXIS)).toEqual([540]);
  });

  it('makes every size of a camera that gives one picture of no known size, or of no camera at all', () => {
    const rtsp: CameraSettings = { driver: 'rtsp', url: 'rtsp://192.168.1.11/stream' };
    expect(madeSizes([720, 360], rtsp)).toEqual([720, 360]);
    expect(madeSizes([720, 360], undefined)).toEqual([720, 360]);
  });

  it('is none for an exposure with no sizes', () => {
    expect(madeSizes([], AXIS)).toEqual([]);
  });
});

// What `conservationtv.connect` names as a connection's `broadcast`.
describe('the broadcast a caller is told of', () => {
  it('is transcode.hang beside live.hang for a reader of a delivery with made sizes', () => {
    expect(connectedBroadcast('read', { id: 'd1', made: true })).toBe('live.hang/transcode.hang');
  });

  it('is live.hang for a delivery without them, or for its publisher', () => {
    expect(connectedBroadcast('read', { id: 'd1' })).toBe('live.hang');
    expect(connectedBroadcast('read', { id: 'd1', made: false })).toBe('live.hang');
    expect(connectedBroadcast('publish', { id: 'd1', made: true })).toBe('live.hang');
  });
});

describe('the conservation.tv gateway', () => {
  it("takes a delivery as live by its publisher's live.hang, never by transcode.hang alone", () => {
    expect(announcedLive(new Set(['d1/live.hang', 'd1/live.hang/transcode.hang']), 'd1')).toBe(true);
    expect(announcedLive(new Set(['d1/live.hang/transcode.hang']), 'd1')).toBe(false);
    expect(announcedLive(new Set(['d1']), 'd1')).toBe(true);
    expect(announcedLive(new Set(['d2/live.hang']), 'd1')).toBe(false);
  });
});
