import { useEffect } from 'react';
import { queryOptions, useQuery, useQueryClient } from '@tanstack/react-query';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

// What the window shows: the app's `view` (src-tauri/src/view.rs), asked for again whenever the app says it `changed`.

export type Status = 'disabled' | 'loading' | 'running' | 'failed';
export type IrCutFilter = 'auto' | 'on' | 'off';
/** How finely the GPU draws a camera. Auto moves between Balanced and High as frame times allow. */
export type Quality = 'auto' | 'performance' | 'balanced' | 'high' | 'ultra';
export type Up = 'auto' | 'y-down' | 'y-up' | 'z-up';
export type Surroundings = 'outdoors' | 'indoors';
export type Cleanup = 'off' | 'light' | 'strong';
export type Vec3 = [number, number, number];

export interface StreamProfile {
  name: string;
  description: string;
  parameters: string;
}

/** Where a camera is reached, on the address the view shows. */
export interface CameraUrls {
  rtsp: string;
  mjpeg: string;
  snapshot: string;
  ptz: string;
}

/** The camera model a camera is, in a line. */
export interface CameraModel {
  name: string;
  about: string;
}

/** A camera's video: its output, rendering and stream profiles. */
export interface CameraVideo {
  width: number;
  height: number;
  fps: number;
  threads: number;
  /** The camera's own rendering quality; null follows the app's. */
  quality: Quality | null;
  profiles: StreamProfile[];
  output: string;
  about: string;
}

/** The light on a camera's scene, and the day and night mode it puts the camera in. */
export interface DayNight {
  light: number;
  irCutFilter: IrCutFilter;
  irLight: boolean;
  day: boolean;
  mode: string;
}

/** A scan, as a camera made in it names it. */
export interface ScanRef {
  dir: string;
  name: string;
}

export interface CameraView {
  id: number;
  title: string;
  /** The bundle folder, with the home folder as `~`. */
  folder: string;
  status: Status;
  error: string | null;
  /** The camera's own snapshot URL, on loopback: where its picture comes from. */
  snapshot: string;
  urls: CameraUrls;
  model: CameraModel;
  video: CameraVideo;
  audio: string | null;
  daynight: DayNight;
  highlights: boolean;
  /** What discovery announces, while sharing. */
  discovery: string | null;
  /** The scan the camera was made in. */
  scan: ScanRef | null;
}

export interface ScanView {
  dir: string;
  name: string;
  cameras: number;
}

/** A viewpoint in a scan: metres (X right, Y forward, Z up), degrees right of +Y, degrees up. */
export interface Pose {
  position: Vec3;
  yaw: number;
  pitch: number;
}

/** What loading the scan found, in the simulator's world. */
export interface Info {
  /** The box holding the scan's dense middle: what the plan frames. */
  lo: Vec3;
  hi: Vec3;
  floor: number;
  centre: Vec3;
  /** Whether it has a roof, as a room does. */
  roofed: boolean;
}

/** A camera made in the scan: where it was baked from, and how. */
export interface Placed {
  id: number;
  title: string;
  pose: Pose;
  surroundings: Surroundings;
  cleanup: Cleanup;
  faceSize: number;
}

/** The camera last made or moved in the scan. */
export interface Made {
  text: string;
  camera: number;
  moved: boolean;
  /** Counts up with each camera made, so the same text twice is still news. */
  serial: number;
}

export interface SessionView {
  dir: string;
  name: string;
  /** The app's copy of the scan, once it is there to draw. */
  file: string | null;
  /** Which way up the file is, as chosen, and as its type takes it when the choice is auto. */
  up: Up;
  axes: Exclude<Up, 'auto'>;
  info: Info | null;
  error: string | null;
  /** Cube faces done, while a camera is being made. */
  baking: number | null;
  made: Made | null;
  cameras: Placed[];
  nextCameraName: string;
}

/** What a running camera's renderer is doing. */
export interface RenderStats {
  /** The GPU's name and API, or the CPU. */
  renderer: string;
  /** The quality in force, which Auto moves between Balanced and High. */
  quality: Quality;
  width: number;
  height: number;
  /** The last freshly drawn frame, and the time a frame has, in milliseconds. */
  frameMs: number;
  budgetMs: number;
  /** The forward face's width in pixels: wider when detailed assets are loaded. */
  detailWidth: number;
}

export interface View {
  share: boolean;
  /** The rendering quality of every camera that hasn't one of its own. */
  quality: Quality;
  /** The address the URLs show. */
  address: string;
  notice: string | null;
  cameras: CameraView[];
  scans: ScanView[];
  scan: SessionView | null;
}

/** The app's whole view. */
export const viewQueryOptions = queryOptions({
  queryKey: ['view'] as const,
  queryFn: () => invoke<View>('view')
});

/**
 * The app's view, or null until it has first answered, asked for again whenever the app says it `changed`. A change
 * that arrives while it is being asked for starts the asking over, so only the latest answer is shown.
 */
export const useView = (): View | null => {
  const client = useQueryClient();
  useEffect(() => {
    const unlisten = listen('changed', () => void client.invalidateQueries({ queryKey: viewQueryOptions.queryKey }));
    return () => void unlisten.then(stop => stop());
  }, [client]);
  return useQuery(viewQueryOptions).data ?? null;
};
