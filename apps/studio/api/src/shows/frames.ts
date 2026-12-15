import {
  canvasOf,
  FRAMED_LAYOUTS,
  fitsOrientation,
  type FramedLayout,
  type ShowFrames,
  type ShowOrientation
} from '@conservationtv/shows';
import type { AssetEntry, AssetManifest } from '@strangecyan/vignette';
import { SHOW_BUNDLE_PATH } from './broadcast.ts';

// A show's own frames (packages/shows' frames, docs/shows.md): pictures an administrator gives a show for its layouts,
// in place of their defaults, or none at all. Each is a PNG of its show's orientation, kept in the media bucket by
// its SHA-256, so the same picture is kept once per organisation however many shows and layouts use it. The show's
// base lists each of its own frames among its assets (vignette's manifest, beside the bundle's), named for where this
// API serves it: under the bundle's assets, at `custom/<organisation>/<sha256>.png`, with no session, since OBS and
// the frame pages fetch assets without one. The hash in the address is the only way to it.

/** The largest frame, in bytes. */
export const MAX_FRAME_BYTES = 4 * 1024 * 1024;

/** A frame's longer side, in pixels, at least and at most: from 720p to 4K, either way up. */
export const MIN_FRAME_SIDE = 1280;
export const MAX_FRAME_SIDE = 3840;

/** The first eight bytes of every PNG. */
const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

/** Where a PNG's header chunk starts, and the size of what is read from it. */
const IHDR_OFFSET = 12;
const IHDR_END = 24;

/** A frame's lowercase hex SHA-256, as its address and its row name it. */
const FRAME_HASH = /^[0-9a-f]{64}$/u;

/** What a frame's address names: its organisation and file, `<sha256>.png`. */
const FRAME_FILE = /^([0-9a-f]{64})\.png$/u;

/**
 * An orientation's frames, in words: its proportions and the smallest and largest size, as `frameIssue` checks them.
 */
export function frameSizes(orientation: ShowOrientation): string {
  const canvas = canvasOf(orientation);
  const size = (longer: number) => {
    const shorter = (longer * Math.min(canvas.width, canvas.height)) / Math.max(canvas.width, canvas.height);
    return orientation === 'landscape'
      ? `${String(longer)}×${String(shorter)}`
      : `${String(shorter)}×${String(longer)}`;
  };
  const ratio = orientation === 'landscape' ? '16:9' : '9:16';
  return `${ratio}, from ${size(MIN_FRAME_SIDE)} to ${size(MAX_FRAME_SIDE)}`;
}

/** A picture's size, in pixels. */
interface PictureSize {
  width: number;
  height: number;
}

/** A PNG's size, from its header, or nothing for what is not a PNG. */
function pngSize(bytes: Uint8Array): PictureSize | undefined {
  if (bytes.length < IHDR_END || PNG_SIGNATURE.some((byte, index) => bytes[index] !== byte)) return undefined;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const chunk = String.fromCharCode(...bytes.subarray(IHDR_OFFSET, IHDR_OFFSET + 4));
  if (chunk !== 'IHDR') return undefined;
  return { width: view.getUint32(IHDR_OFFSET + 4), height: view.getUint32(IHDR_OFFSET + 8) };
}

/**
 * Why a picture is refused as a frame, or nothing for one that is fine: a PNG of at most 4 MiB, of the orientation
 * given, or of either orientation when none is, which is all a request can be checked against before its show is read.
 */
export function frameIssue(bytes: Uint8Array, orientation?: ShowOrientation): string | undefined {
  if (bytes.length > MAX_FRAME_BYTES) return 'A frame is at most 4 MiB';
  const size = pngSize(bytes);
  if (size === undefined) return 'A frame is a PNG';
  const { width, height } = size;
  const orientations: ShowOrientation[] = orientation === undefined ? ['landscape', 'portrait'] : [orientation];
  const fits = orientations.find(each => fitsOrientation(each, width, height));
  if (fits === undefined) {
    return orientation === undefined
      ? 'A frame is its show’s orientation, 16:9 or 9:16'
      : `A frame is its show’s orientation, ${frameSizes(orientation)}`;
  }
  const longer = Math.max(width, height);
  if (longer < MIN_FRAME_SIDE || longer > MAX_FRAME_SIDE) return `A frame is ${frameSizes(fits)}`;
  return undefined;
}

/** A frame's SHA-256, as lowercase hex. */
export async function frameHash(bytes: Uint8Array<ArrayBuffer>): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  return Array.from(digest, byte => byte.toString(16).padStart(2, '0')).join('');
}

/** Where a frame is kept in the media bucket. */
export function frameKey(organisationId: string, hash: string): string {
  return `organisations/${organisationId}/show-frames/${hash}.png`;
}

/** A frame's name among the show's assets, which is where under the bundle's assets this API serves it. */
export function frameAsset(organisationId: string, hash: string): string {
  return `custom/${organisationId}/${hash}.png`;
}

/** Where this API serves a frame, by organisation and file, under the bundle's assets (`frameAsset`). */
export const FRAME_ROUTE = `${SHOW_BUNDLE_PATH}assets/custom/:organisationId/:file`;

/** The hash a frame's file names (`<sha256>.png`), or nothing for any other file. */
export function frameFileHash(file: string): string | undefined {
  return FRAME_FILE.exec(file)?.[1];
}

/** The frame's address: where its asset is served, for a page to show it. */
export function frameUrl(apiUrl: string, asset: string): string {
  return new URL(`${SHOW_BUNDLE_PATH}assets/${asset}`, apiUrl).href;
}

/** A frame as kept: its layout, and its picture's hash, or null for no frame. */
export interface KeptFrame {
  slots: number;
  hash: string | null;
}

/** The layouts a show has its own frame for, as the base is drawn with them: its pictures by their assets, or none. */
export function showFramesOf(organisationId: string, kept: readonly KeptFrame[]): ShowFrames {
  const frames: ShowFrames = {};
  for (const { slots, hash } of kept) {
    const layout = framedLayout(slots);
    if (layout === undefined) continue;
    frames[layout] = hash === null ? null : frameAsset(organisationId, hash);
  }
  return frames;
}

function framedLayout(slots: number): FramedLayout | undefined {
  return FRAMED_LAYOUTS.find(layout => layout === slots);
}

/**
 * The base's assets: the bundle's, and each of the show's own frames, by its hash in vignette's form (`sha256-` and
 * base64), so its targets download and verify them as they do the bundle's. The bundle's manifest as it is when the
 * show has none of its own.
 */
export async function withFrames(
  bundle: AssetManifest,
  organisationId: string,
  kept: readonly KeptFrame[]
): Promise<AssetManifest> {
  const hashes = [...new Set(kept.flatMap(({ hash }) => (hash !== null && FRAME_HASH.test(hash) ? [hash] : [])))];
  if (hashes.length === 0) return bundle;
  const frames: AssetEntry[] = hashes.sort().map(hash => ({
    name: frameAsset(organisationId, hash),
    hash: `sha256-${base64(hexBytes(hash))}`
  }));
  const entries = [...bundle.entries, ...frames];
  const version = new TextEncoder().encode(JSON.stringify(entries));
  const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', version));
  return { version: `sha256-${base64(digest)}`, entries };
}

function hexBytes(hex: string): Uint8Array {
  return Uint8Array.from(hex.match(/../gu) ?? [], pair => Number.parseInt(pair, 16));
}

function base64(bytes: Uint8Array): string {
  return btoa(String.fromCharCode(...bytes));
}
