import type { ReactElement } from 'react';
import { AssetManifestSchema, FramesJsonSchema, type AssetManifest, type Serve } from '@strangecyan/vignette';
import type { StaticAssets } from '../env/config.ts';

/**
 * One vignette show the show's object composes: the show's base, the grid, under the show's own ID, or one of its
 * layers, under the layer's; what it is, as vignette's show; where what its targets fetch is served; and the assets
 * its targets download: the bundle's, and for the base the show's own frames too (src/shows/frames.ts).
 */
export interface PresentedLayer {
  id: string;
  element: ReactElement;
  serve: Serve;
  assets: AssetManifest;
}

/**
 * What a show is composed from: which show it is, its base and each layer this API composes, bottom first, and the
 * build of the bundle's frame page (see `ShowBundle`). Not all it depends on: the compositions' code does too, which
 * is why its object composes afresh on every sync rather than comparing these (src/shows/host.tsx).
 */
export interface Presentation {
  showId: string;
  layers: PresentedLayer[];
  frameBuild?: string;
}

/**
 * The show's bundle, as this API serves it from its static assets: its assets (the fonts), and the build of its frame page's code,
 * which vignette stamps on every frame source so an open frame page reloads when it changes. No build for a show
 * without frames.
 */
export interface ShowBundle {
  assets: AssetManifest;
  frameBuild?: string;
}

/** A show, as request handling reaches it: its object (src/shows/host.tsx), by RPC. */
export interface Broadcast {
  /**
   * Look again: read the show and its streams from the database, compose it, and send what changed to everyone
   * following it. Takes nothing, so no caller can hand it stale state (src/shows/pokes.ts). Never rejects for a sync
   * that failed: that is logged in the object, whose alarm tries again.
   */
  sync(): Promise<void>;
  /**
   * Hand a WebSocket upgrade to the show, to follow its base (`…/follow`) or one of its layers
   * (`…/layers/:layerId/follow`), or a frame page's to follow its source (`…/stream?source=`, or a layer's). The first
   * follow since the object started syncs first; 404 for a show or layer that is not composed.
   */
  fetch(request: Request): Promise<Response>;
  /**
   * Each layer's revision as last composed, by layer ID (the base under the show's own ID), and when it was composed
   * (epoch milliseconds, null for one kept before that was recorded). Empty for a show never composed.
   */
  revisions(): Promise<LayerRevisions>;
}

/** A layer's revision as its show's object last composed it, and when. */
export interface LayerRevision {
  revision: number;
  composedAt: number | null;
}

/** Each layer's revision as composed, by layer ID. */
export type LayerRevisions = Record<string, LayerRevision>;

/** Every show's object, by the show's ID. */
export interface Broadcasts {
  get(showId: string): Broadcast;
}

/** Where this API serves the show's bundle (`pnpm bundle:show`, packages/shows) from its static assets (contracts/). */
export const SHOW_BUNDLE_PATH = '/show/';

/**
 * Where what the targets of the show's base, or of one of its layers, fetch is served, all by this API: the bundle's
 * assets and frame page, and the stream a frame page follows (narrowed to its own source), at the show's or the
 * layer's. The stream is a WebSocket (`wss:`, or `ws:` for a local API on `http:`), which is how a frame page knows to
 * follow it by one.
 */
export function showServe(organisationId: string, showId: string, layerId: string | undefined, apiUrl: string): Serve {
  const bundle = new URL(SHOW_BUNDLE_PATH, apiUrl);
  const show = `/organisations/${organisationId}/shows/${showId}`;
  const stream = new URL(layerId === undefined ? `${show}/stream` : `${show}/layers/${layerId}/stream`, apiUrl);
  stream.protocol = stream.protocol === 'https:' ? 'wss:' : 'ws:';
  return {
    assets: new URL('assets/', bundle).href,
    frames: new URL('frames.html', bundle).href,
    stream: stream.href
  };
}

/**
 * The bundle in the Worker's static assets: the manifest of its assets (`assets.json`), so the composition names the
 * fonts it serves, and its frame build (`frames.json`; none if it is missing or has none). Throws when either cannot
 * be read. The asset server ignores the URL's origin, so the API's own stands in for it.
 */
export async function broadcastBundle(assets: StaticAssets, apiUrl: string): Promise<ShowBundle> {
  const [manifestFile, framesFile] = await Promise.all([
    bundleFile(assets, apiUrl, 'assets.json'),
    bundleFile(assets, apiUrl, 'frames.json')
  ]);
  if (manifestFile === undefined)
    throw new Error("The show's assets.json is not in the static assets: run `pnpm bundle:show`");
  const manifest = AssetManifestSchema.parse(await manifestFile.json());
  const { build } = framesFile === undefined ? {} : FramesJsonSchema.parse(await framesFile.json());
  return build === undefined ? { assets: manifest } : { assets: manifest, frameBuild: build };
}

/** One of the bundle's files from the static assets: `undefined` if there is none. Throws for any other failure. */
async function bundleFile(assets: StaticAssets, apiUrl: string, name: string): Promise<Response | undefined> {
  const url = new URL(name, new URL(SHOW_BUNDLE_PATH, apiUrl));
  const response = await assets.fetch(new Request(url));
  if (response.status === 404) return undefined;
  if (!response.ok)
    throw new Error(`The show's ${name} could not be read from the static assets: HTTP ${response.status}`);
  return response;
}
