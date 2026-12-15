import {
  defaultFrame,
  FRAMED_LAYOUTS,
  LAYER_COMPOSITION_KEYS,
  LAYER_COMPOSITIONS,
  MAX_SLOTS,
  ORIENTATIONS,
  type FramedLayout,
  type ShowOrientation
} from '@conservationtv/shows';
import { MAX_SYNC_OFFSET_MS, MIN_SYNC_OFFSET_MS } from '@strangecyan/vignette';
import { Hono } from 'hono';
import { HTTPException } from 'hono/http-exception';
import { describeRoute } from 'hono-openapi';
import { requires } from '../permissions/requirement.ts';
import { z } from 'zod';
import { transaction, trustedTransaction } from '../db/transaction.ts';
import { useEnvironment } from '../env/env.ts';
import { ApiFailure } from '../errors.ts';
import { useDevice } from '../middleware/device.ts';
import { requirePrincipal, usePrincipal } from '../middleware/principal.ts';
import { audited } from '../audit/audit.ts';
import { selectDeviceOutput } from '../services/outputs.ts';
import { checkLayerParams } from '../shows/layers.ts';
import {
  frameAsset,
  frameHash,
  frameIssue,
  frameKey,
  frameUrl,
  MAX_FRAME_BYTES,
  type KeptFrame
} from '../shows/frames.ts';
import {
  chooseShowFrame,
  frameInUse,
  listShowFrames,
  requireFrameChoice,
  resetShowFrame,
  type FrameChange
} from '../services/show-frames.ts';
import {
  addShowLayer,
  addToLineup,
  createShow,
  deleteShow,
  getShow,
  getShowLineup,
  listShows,
  orderShowLayers,
  removeFromLineup,
  removeShowLayer,
  renameShow,
  showVisible,
  swapLineup,
  updateShowControls,
  updateShowLayer,
  updateShowStream,
  withoutControls,
  withoutOrientation
} from '../services/shows.ts';
import {
  conflict,
  forbidden,
  invalidReference,
  invalidRequest,
  notFound,
  operationVersion,
  unauthenticated,
  unavailable,
  validator,
  versionMismatch,
  webSocket
} from './openapi.ts';

const OrganisationParamsSchema = z.object({ id: z.uuid().describe('The organisation.') });
export type OrganisationParams = z.output<typeof OrganisationParamsSchema>;
const ShowParamsSchema = OrganisationParamsSchema.extend({ showId: z.uuid().describe('The show.') });
export type ShowParams = z.output<typeof ShowParamsSchema>;
const ShowNameSchema = z.string().trim().min(1).max(120).describe('What the show is called in the studio.');
export type ShowName = z.output<typeof ShowNameSchema>;
const OrientationSchema = z
  .enum(ORIENTATIONS)
  .describe(
    'Its canvas: `landscape`, 1920×1080, or `portrait`, 1080×1920, for vertical video. Each has its own layouts. Chosen when the show is made, and never changed.'
  );
export type Orientation = z.output<typeof OrientationSchema>;
const ShowStreamParamsSchema = ShowParamsSchema.extend({ streamId: z.uuid().describe('The stream.') });
export type ShowStreamParams = z.output<typeof ShowStreamParamsSchema>;
const SlotsSchema = z
  .int()
  .min(0)
  .max(MAX_SLOTS)
  .describe('How many slots its layout has, from none to six; the lineup fills them in order.');
export type Slots = z.output<typeof SlotsSchema>;
const VolumeSchema = z.number().min(-60).max(12).describe('A level, in decibels: 0 is standard volume.');
export type Volume = z.output<typeof VolumeSchema>;
const MutedSchema = z.boolean().describe('Whether it is muted.');
export type Muted = z.output<typeof MutedSchema>;
const TakeoverStreamSchema = z
  .uuid()
  .nullable()
  .describe(
    "The stream armed to take over the screen, any of the organisation's: placed off air, so it is already playing when it goes live. Arming another, or null to disarm, ends a live takeover unless `takeoverLive` is given too."
  );
export type TakeoverStream = z.output<typeof TakeoverStreamSchema>;
const TakeoverLiveSchema = z
  .boolean()
  .describe('Whether the armed stream has taken over the screen. Only while one is armed.');
export type TakeoverLive = z.output<typeof TakeoverLiveSchema>;
const StreamReferenceSchema = z
  .union([
    z.strictObject({ streamId: z.uuid().describe('A stream in the lineup.') }),
    z.strictObject({ position: z.int().min(1).describe('A position in the lineup, from 1.') })
  ])
  .describe('A stream in the lineup, by its ID or its position.');
export type StreamReference = z.output<typeof StreamReferenceSchema>;
const SyncOffsetSchema = z
  .int()
  .min(MIN_SYNC_OFFSET_MS)
  .max(MAX_SYNC_OFFSET_MS)
  .describe(
    'How far its sound is shifted against its picture, in milliseconds: later when positive, and when negative its picture is held back instead, by at most 950.'
  );
export type SyncOffset = z.output<typeof SyncOffsetSchema>;
const ShowLayerParamsSchema = ShowParamsSchema.extend({ layerId: z.uuid().describe('The layer.') });
export type ShowLayerParams = z.output<typeof ShowLayerParamsSchema>;
const LayerCompositionSchema = z
  .enum(LAYER_COMPOSITION_KEYS)
  .describe(
    `The composition it draws, from packages/shows' registry: ${LAYER_COMPOSITION_KEYS.map(key => `\`${key}\`, ${LAYER_COMPOSITIONS[key].description}`).join('; ')}.`
  );
export type LayerComposition = z.output<typeof LayerCompositionSchema>;
const LayerParamsSchema = z
  .record(z.string().max(120), z.json())
  .describe("Its composition's params, as that composition's schema in packages/shows takes them.");
export type LayerParams = z.output<typeof LayerParamsSchema>;
const LayerNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(120)
  .describe("What the layer is called in the studio: its composition's name, or `Vignette stream`, unless given.");
export type LayerName = z.output<typeof LayerNameSchema>;
const StreamUrlSchema = z
  .url({ protocol: /^wss?$/u })
  .max(2048)
  .describe(
    'A vignette stream composed elsewhere, by `wss:` (or `ws:`). Followed by every member watching the show and every output sending it out, so it is no secret.'
  );
export type StreamUrl = z.output<typeof StreamUrlSchema>;
const NewShowLayerFieldsSchema = z.strictObject({
  name: LayerNameSchema.optional(),
  composition: LayerCompositionSchema.optional(),
  params: LayerParamsSchema.optional(),
  url: StreamUrlSchema.optional()
});
export type NewShowLayerFields = z.output<typeof NewShowLayerFieldsSchema>;
const NewShowLayerSchema = NewShowLayerFieldsSchema.superRefine((layer, context) => {
  for (const issue of layerIssues(layer)) context.addIssue({ code: 'custom', ...issue });
});
export type NewShowLayer = z.output<typeof NewShowLayerSchema>;
/** A frame's picture, from its base64. */
function framePicture(data: string): Uint8Array<ArrayBuffer> {
  return new Uint8Array(Buffer.from(data, 'base64'));
}

const ShowFrameParamsSchema = ShowParamsSchema.extend({
  slots: z.coerce
    .number()
    .pipe(z.union(FRAMED_LAYOUTS.map(layout => z.literal(layout))))
    .describe('The layout, by how many slots it has: 2 to 6.')
});

type ShowFrameParams = z.output<typeof ShowFrameParamsSchema>;

const ShowFrameChoiceSchema = z
  .discriminatedUnion('frame', [
    z.strictObject({ frame: z.literal('default').describe("The layout's default frame.") }),
    z.strictObject({ frame: z.literal('none').describe('No frame: the cameras alone.') }),
    z.strictObject({
      frame: z.literal('custom').describe("A picture of the show's own."),
      data: z
        .base64()
        .min(1)
        .max(Math.ceil((MAX_FRAME_BYTES * 4) / 3) + 4)
        .describe(
          "The picture, as base64: a PNG of the show's orientation, at most 4 MiB: 16:9 for a landscape show, from 1280×720 to 3840×2160, and 9:16 for a portrait one, from 720×1280 to 2160×3840."
        )
        .superRefine((data, context) => {
          const issue = frameIssue(framePicture(data));
          if (issue !== undefined) context.addIssue({ code: 'custom', message: issue });
        })
    })
  ])
  .describe("What a layout of the show is drawn with: its default frame, none, or a picture of the show's own.");
type ShowFrameChoice = z.output<typeof ShowFrameChoiceSchema>;

const AudioStreamSchema = z
  .uuid()
  .nullable()
  .describe("The stream whose sound it brings, one of the organisation's: null for its own.");
export type AudioStream = z.output<typeof AudioStreamSchema>;

// An organisation's shows (src/services/shows.ts, docs/shows.md): what is on screen, each composed by an object of
// its own (src/shows/host.tsx, keyed by the show's ID) from what is in the database. Members read and operate them:
// the layout, the lineup's order, the mix and the takeover. Administrators create, name and delete them. How a show
// goes out is each output's that follows it (src/routes/outputs.ts). Each command on a show is audited as a
// configuration change, which pokes that show's object once it has committed (src/audit/audit.ts,
// src/shows/pokes.ts), so it looks again; any other change to what it is composed from reaches it from where that
// change is made.
//
// A show is its base, the grid, with its layers over it, bottom first (src/shows/layers.ts): members turn layers on and
// off and put them in order, administrators add and remove them. The base, at the show's own `…/follow`, and each
// layer this API composes, at `…/layers/:layerId/follow`, is followed as a vignette stream over a WebSocket of its own,
// by members signed in by their session cookie and by the agents of the outputs following the show, signed as their
// devices. The first follow since the show's object started syncs it first. Following is a versionless operation: it is a WebSocket, which the SDK gives the address of (`webSocket`).
// A frame page (packages/shows' `*.frame.tsx`, as OBS or an iframe opens it) follows its own source over a WebSocket
// too, with no session at all, so that socket serves frame sources only (src/shows/host.tsx). The show's bundle names
// that address (src/shows/broadcast.ts), so it is no operation: its route is hidden.
// The show's object does not run under row-level security, so the routes that reach it for a member first read the
// show as the caller: members of other organisations get `not_found`.
// Cross-site requests are left to Better Auth's session cookie, which is `SameSite=Lax`: no other site's page can send
// it with a WebSocket handshake or a POST. Same-site pages can, and a WebSocket has no CORS to keep them from reading
// it, so this relies on every host under conservation.tv being ours, gateways' included.

/** A field of a new layer, and what is wrong with it. */
interface LayerIssue {
  path: PropertyKey[];
  message: string;
}

/**
 * What is wrong with a new layer, if anything: it is a composition with its params, which its schema in packages/shows
 * takes, or a stream from elsewhere at its URL, and not both.
 */
function layerIssues(layer: NewShowLayerFields): LayerIssue[] {
  if (layer.url !== undefined) {
    const composed = layer.composition !== undefined || layer.params !== undefined;
    return composed ? [{ path: ['url'], message: 'A stream from elsewhere has a URL, and no composition' }] : [];
  }
  if (layer.composition === undefined) return [{ path: ['composition'], message: 'Give a composition, or a URL' }];
  const checked = checkLayerParams(layer.composition, layer.params ?? {});
  if (checked.ok) return [];
  return checked.issues.map(issue => ({ path: ['params', ...issue.path], message: issue.message }));
}

/** What a layout of a show is drawn with, as the frame operations answer: its default, none, or the show's own. */
interface FrameView {
  slots: FramedLayout;
  frame: 'default' | 'none' | 'custom';
  /** Where its picture is served, for a page to show it; null for none. */
  url: string | null;
}

/** Every layout that has a frame, with what the show draws it with. A portrait layout's default is none yet. */
function frameViews(
  organisationId: string,
  orientation: ShowOrientation,
  kept: readonly KeptFrame[],
  apiUrl: string
): FrameView[] {
  return FRAMED_LAYOUTS.map(slots => {
    const own = kept.find(frame => frame.slots === slots);
    if (own === undefined) {
      const asset = defaultFrame(orientation, slots);
      return { slots, frame: 'default', url: asset === null ? null : frameUrl(apiUrl, asset) };
    }
    if (own.hash === null) return { slots, frame: 'none', url: null };
    return { slots, frame: 'custom', url: frameUrl(apiUrl, frameAsset(organisationId, own.hash)) };
  });
}

/**
 * Forget the picture a layout had once no layout of the organisation's shows uses it. A failure leaves a picture
 * nothing reads, and is logged.
 */
async function discardFrame(organisationId: string, change: FrameChange) {
  const { before } = change;
  if (before === undefined || before === null || change.frames.some(frame => frame.hash === before)) return;
  try {
    if (await transaction(() => frameInUse(organisationId, before))) return;
    const environment = useEnvironment();
    await environment.media.delete(frameKey(organisationId, before));
  } catch (error) {
    console.warn(JSON.stringify({ event: 'show_frame_discard_failed', hash: before, error: String(error) }));
  }
}

/**
 * Give a layout of the show what the caller chose: its default, none, or a picture, which is kept before the layout
 * names it, so the show is never composed naming one that is not there yet. Who may choose is checked first, so nothing
 * is kept for anyone else.
 */
async function applyFrameChoice({ id, showId, slots }: ShowFrameParams, choice: ShowFrameChoice): Promise<FrameChange> {
  const principal = usePrincipal();
  if (choice.frame === 'default') return transaction(() => resetShowFrame(principal, id, showId, slots));
  if (choice.frame === 'none') return transaction(() => chooseShowFrame(principal, id, showId, slots, null));
  const bytes = framePicture(choice.data);
  const orientation = await transaction(() => requireFrameChoice(principal, id, showId));
  // The request was checked against either orientation; the picture must be its show's: a malformed request otherwise.
  const issue = frameIssue(bytes, orientation);
  if (issue !== undefined) throw new HTTPException(400, { message: issue });
  const hash = await frameHash(bytes);
  const environment = useEnvironment();
  await environment.media.put(frameKey(id, hash), bytes, 'image/png');
  return transaction(() => chooseShowFrame(principal, id, showId, slots, hash));
}

/** Refuse any device but those of the outputs following the show (`not_found`), as trusted code. */
async function requireFollower(organisationId: string, showId: string) {
  const device = useDevice();
  const output = await trustedTransaction(() => selectDeviceOutput(device.id));
  if (output?.organisationId !== organisationId || output.showId !== showId) throw new ApiFailure('not_found');
}

/** Refuse a show the caller cannot see (`not_found`). */
async function requireShow(organisationId: string, showId: string) {
  const visible = await transaction(() => showVisible(organisationId, showId));
  if (!visible) throw new ApiFailure('not_found');
}

export default new Hono()
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.shows.list',
      ...operationVersion(1),
      summary: "List an organisation's shows",
      description:
        'Each with the outputs following it, as `organisations.shows.get` reads one. Empty for organisations you are not a member of.',
      responses: {
        200: { description: 'The shows, oldest first' },
        400: invalidRequest,
        401: unauthenticated,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const rows = await transaction(() => listShows(id));
      // As they were before shows had controls.
      const shows = rows.map(withoutControls);
      c.header('Cache-Control', 'no-store');
      return c.json({ shows }, 200);
    }
  )
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.shows.list',
      ...operationVersion(2),
      summary: "List an organisation's shows",
      description:
        'Each with how it is operated (its layout, its mix and its takeover), the outputs following it and its layers, as `organisations.shows.get` reads one, without its lineup. Empty for organisations you are not a member of.',
      responses: {
        200: { description: 'The shows, oldest first' },
        400: invalidRequest,
        401: unauthenticated,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const rows = await transaction(() => listShows(id));
      c.header('Cache-Control', 'no-store');
      // As they were before shows had orientations.
      return c.json({ shows: rows.map(withoutOrientation) }, 200);
    }
  )
  .get(
    '/',
    describeRoute({
      operationId: 'organisations.shows.list',
      ...operationVersion(3),
      summary: "List an organisation's shows",
      description:
        'Each with its orientation, how it is operated (its layout, its mix and its takeover), the outputs following it and its layers, as `organisations.shows.get` reads one, without its lineup. Empty for organisations you are not a member of.',
      responses: {
        200: { description: 'The shows, oldest first' },
        400: invalidRequest,
        401: unauthenticated,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', OrganisationParamsSchema),
    async c => {
      const { id } = c.req.valid('param');
      const rows = await transaction(() => listShows(id));
      c.header('Cache-Control', 'no-store');
      return c.json({ shows: rows }, 200);
    }
  )
  .post(
    '/',
    describeRoute({
      operationId: 'organisations.shows.create',
      ...operationVersion(1),
      summary: 'Create a show',
      description:
        'Administrators only. It is landscape (`organisations.shows.create` v2 makes a portrait one). It starts with a grid and a clock over it (`organisations.shows.layers.add` adds more). It is on screen once it is composed, and goes out through each output that follows it (`organisations.outputs.update`).',
      responses: {
        201: { description: 'The new show' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', OrganisationParamsSchema),
    validator('json', z.strictObject({ name: ShowNameSchema })),
    async c => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const row = await transaction(() => createShow(id, body));
      c.header('Cache-Control', 'no-store');
      return c.json(withoutOrientation(row), 201);
    }
  )
  .post(
    '/',
    describeRoute({
      operationId: 'organisations.shows.create',
      ...operationVersion(2),
      summary: 'Create a show',
      description:
        'Administrators only. Its `orientation` is its canvas, `landscape` (the default) or `portrait`, and is never changed: a vertical stream is a portrait show of its own. It starts with a grid and a clock over it (`organisations.shows.layers.add` adds more). It is on screen once it is composed, and goes out through each output that follows it (`organisations.outputs.update`), which must be the same orientation.',
      responses: {
        201: { description: 'The new show' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', OrganisationParamsSchema),
    validator('json', z.strictObject({ name: ShowNameSchema, orientation: OrientationSchema.optional() })),
    async c => {
      const { id } = c.req.valid('param');
      const body = c.req.valid('json');
      const row = await transaction(() => createShow(id, body));
      c.header('Cache-Control', 'no-store');
      return c.json(row, 201);
    }
  )
  .get(
    '/:showId',
    describeRoute({
      operationId: 'organisations.shows.get',
      ...operationVersion(1),
      summary: 'Read a show',
      description: 'With the outputs following it.',
      responses: {
        200: { description: 'The show' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      const row = await transaction(() => getShow(id, showId));
      if (!row) throw new ApiFailure('not_found');
      c.header('Cache-Control', 'no-store');
      return c.json(withoutControls(row), 200);
    }
  )
  .get(
    '/:showId',
    describeRoute({
      operationId: 'organisations.shows.get',
      ...operationVersion(2),
      summary: 'Read a show',
      description:
        'How it is operated (`slots`, its layout; `volumeDb` and `muted`, its own mix; `takeoverStreamId`, the stream armed to take over, and `takeoverLive`, whether it has), the outputs following it, and its `lineup`: the streams its operators put in it, in order (the first `slots` with a position are on screen), each with its position (from 1), or none while it is skipped because its camera is locked (`absence: locked`; it keeps its place, and the rest move up), and each with how the show mixes its sound. Anything else in the lineup keeps its place, showing its offline card while it has nothing to show, until it is removed (`organisations.shows.lineup.remove`). A camera stream new to the show joins at the end once it is enabled and delivered; anything else is added (`organisations.shows.lineup.add`). `addable` is what could be: every camera stream out of the lineup (`state`: `ready`, `locked`, which cannot be added, `disabled` or `undelivered`) and every pushed stream someone is publishing (`live`, as the health of its deliveries says). `takeoverMix` is how the show mixes the stream armed to take over, as a lineup entry says it but for where it is (null with none armed): a stream not in the lineup has its level and mute here. `unreachable` says, for each output following the show that has an agent (an output with none reads nothing, and is left out), which of the streams the show needs its agent reaches no delivery of (`streamIds`, empty when it reaches them all): the cameras on screen, the stream armed to take over, and any stream one of those brings the sound of, each with at least one delivery but none at a gateway the agent reaches, from its network or the internet, and only at the gateway the output reads from when it names one (`inputGatewayId`). The output still places such a stream, so its card shows there. Protocols are not considered: which an agent asks with is its own.',
      responses: {
        200: { description: 'The show' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      const row = await transaction(async () => {
        // The show, its lineup, its takeover's mix and what its outputs cannot reach, as one transaction sees them;
        // nothing for one it cannot see.
        const show = await getShow(id, showId);
        if (!show) return undefined;
        const mixed = await getShowLineup(id, showId);
        const unreachable = mixed?.unreachable ?? [];
        return {
          ...show,
          lineup: mixed?.lineup ?? [],
          addable: mixed?.addable ?? [],
          takeoverMix: mixed?.takeover ?? null,
          unreachable
        };
      });
      if (!row) throw new ApiFailure('not_found');
      c.header('Cache-Control', 'no-store');
      // As it was before shows had orientations.
      return c.json(withoutOrientation(row), 200);
    }
  )
  .get(
    '/:showId',
    describeRoute({
      operationId: 'organisations.shows.get',
      ...operationVersion(3),
      summary: 'Read a show',
      description:
        'Its `orientation`: its canvas, `landscape` (1920×1080) or `portrait` (1080×1920), chosen when it was made and never changed, which its layouts are of. How it is operated (`slots`, its layout; `volumeDb` and `muted`, its own mix; `takeoverStreamId`, the stream armed to take over, and `takeoverLive`, whether it has), the outputs following it, and its `lineup`: the streams its operators put in it, in order (the first `slots` with a position are on screen), each with its position (from 1), or none while it is skipped because its camera is locked (`absence: locked`; it keeps its place, and the rest move up), and each with how the show mixes its sound. Anything else in the lineup keeps its place, showing its offline card while it has nothing to show, until it is removed (`organisations.shows.lineup.remove`). A camera stream new to the show joins at the end once it is enabled and delivered; anything else is added (`organisations.shows.lineup.add`). `addable` is what could be: every camera stream out of the lineup (`state`: `ready`, `locked`, which cannot be added, `disabled` or `undelivered`) and every pushed stream someone is publishing (`live`, as the health of its deliveries says). `takeoverMix` is how the show mixes the stream armed to take over, as a lineup entry says it but for where it is (null with none armed): a stream not in the lineup has its level and mute here. `unreachable` says, for each output following the show that has an agent (an output with none reads nothing, and is left out), which of the streams the show needs its agent reaches no delivery of (`streamIds`, empty when it reaches them all): the cameras on screen, the stream armed to take over, and any stream one of those brings the sound of, each with at least one delivery but none at a gateway the agent reaches, from its network or the internet, and only at the gateway the output reads from when it names one (`inputGatewayId`). The output still places such a stream, so its card shows there. Protocols are not considered: which an agent asks with is its own.',
      responses: {
        200: { description: 'The show' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      const row = await transaction(async () => {
        // The show, its lineup, its takeover's mix and what its outputs cannot reach, as one transaction sees them;
        // nothing for one it cannot see.
        const show = await getShow(id, showId);
        if (!show) return undefined;
        const mixed = await getShowLineup(id, showId);
        const unreachable = mixed?.unreachable ?? [];
        return {
          ...show,
          lineup: mixed?.lineup ?? [],
          addable: mixed?.addable ?? [],
          takeoverMix: mixed?.takeover ?? null,
          unreachable
        };
      });
      if (!row) throw new ApiFailure('not_found');
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .patch(
    '/:showId',
    describeRoute({
      operationId: 'organisations.shows.update',
      ...operationVersion(1),
      summary: 'Rename a show',
      description: 'Administrators only.',
      responses: {
        200: { description: 'The updated show, without its outputs' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator('json', z.strictObject({ name: ShowNameSchema })),
    async c => {
      const { id, showId } = c.req.valid('param');
      const body = c.req.valid('json');
      const principal = usePrincipal();
      const row = await trustedTransaction(() => renameShow(principal, id, showId, body));
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .patch(
    '/:showId/controls',
    describeRoute({
      operationId: 'organisations.shows.controls.update',
      ...operationVersion(1),
      ...requires('shows.operate'),
      summary: 'Operate a show',
      description:
        "Any member: change its layout (`slots`), its own mix (`volumeDb`, `muted`), or its takeover: `takeoverStreamId` arms any of the organisation's streams, placed off air so it is already playing, and `takeoverLive` puts it on air, which takes the grid off and releases its cameras. Arming another stream, or disarming (`takeoverStreamId: null`), ends a live takeover unless `takeoverLive` is given too: `{ takeoverStreamId, takeoverLive: true }` cuts straight to the new stream. A stream whose camera is locked or switched off cannot be armed, by anyone (`conflict`), until an administrator unlocks it (`organisations.cameras.update`). A takeover whose stream drops holds on its card until someone ends it. Only the fields given change; everyone following the show sees the result as its next update.",
      responses: {
        200: { description: 'The show, without its outputs and lineup' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        409: conflict,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator(
      'json',
      z
        .strictObject({
          slots: SlotsSchema.optional(),
          volumeDb: VolumeSchema.optional(),
          muted: MutedSchema.optional(),
          takeoverStreamId: TakeoverStreamSchema.optional(),
          takeoverLive: TakeoverLiveSchema.optional()
        })
        .refine(changes => Object.keys(changes).length > 0, 'Provide at least one field to change')
    ),
    async c => {
      const { id, showId } = c.req.valid('param');
      const body = c.req.valid('json');
      const row = await transaction(() => updateShowControls(id, showId, body));
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .post(
    '/:showId/lineup/swap',
    describeRoute({
      operationId: 'organisations.shows.lineup.swap',
      ...operationVersion(1),
      ...requires('shows.operate'),
      summary: "Swap two streams in a show's lineup",
      description:
        'Any member. `a` and `b` each name a stream in the lineup, by its ID or its position (from 1), resolved against the lineup as it is when the swap is made; the two exchange places wherever they are: both on screen, or one off it, which is how a stream is brought on. Refused (`invalid_reference`) for a stream that is not in the lineup, a position past its end, or a camera that is locked: locked is locked for everyone, until an administrator unlocks it. Returns the lineup after, as `organisations.shows.get` reads it.',
      responses: {
        200: { description: 'The lineup after the swap' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator('json', z.strictObject({ a: StreamReferenceSchema, b: StreamReferenceSchema })),
    async c => {
      const { id, showId } = c.req.valid('param');
      const { a, b } = c.req.valid('json');
      const principal = usePrincipal();
      const lineup = await trustedTransaction(() => swapLineup(principal, id, showId, a, b));
      c.header('Cache-Control', 'no-store');
      return c.json({ lineup }, 200);
    }
  )
  .post(
    '/:showId/lineup/add',
    describeRoute({
      operationId: 'organisations.shows.lineup.add',
      ...operationVersion(1),
      ...requires('shows.operate'),
      summary: "Add a stream to a show's lineup",
      description:
        'Any member. Adds `streamId` at the end of the lineup: on screen at once if a slot is free, otherwise off it, to be swapped on. Any of `addable` but a locked camera: refused (`invalid_reference`) for a stream already in the lineup, a camera that is locked, a pushed stream nobody is publishing, or a stream that is neither. Returns the lineup and `addable` after, as `organisations.shows.get` reads them.',
      responses: {
        200: { description: 'The lineup after the stream is added' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator('json', z.strictObject({ streamId: z.uuid().describe('The stream to add.') })),
    async c => {
      const { id, showId } = c.req.valid('param');
      const { streamId } = c.req.valid('json');
      const principal = usePrincipal();
      const result = await trustedTransaction(() => addToLineup(principal, id, showId, streamId));
      c.header('Cache-Control', 'no-store');
      return c.json(result, 200);
    }
  )
  .post(
    '/:showId/lineup/remove',
    describeRoute({
      operationId: 'organisations.shows.lineup.remove',
      ...operationVersion(1),
      ...requires('shows.operate'),
      summary: "Take a stream out of a show's lineup",
      description:
        'Any member. Takes `stream` (by its ID or its position, from 1) out of the lineup, and the rest move up. It is then among `addable`, and a camera does not rejoin by itself. Refused (`invalid_reference`) for a stream that is not in the lineup, or a position past its end. Returns the lineup and `addable` after, as `organisations.shows.get` reads them.',
      responses: {
        200: { description: 'The lineup after the stream is taken out' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator('json', z.strictObject({ stream: StreamReferenceSchema })),
    async c => {
      const { id, showId } = c.req.valid('param');
      const { stream } = c.req.valid('json');
      const principal = usePrincipal();
      const result = await trustedTransaction(() => removeFromLineup(principal, id, showId, stream));
      c.header('Cache-Control', 'no-store');
      return c.json(result, 200);
    }
  )
  .patch(
    '/:showId/streams/:streamId',
    describeRoute({
      operationId: 'organisations.shows.streams.mix',
      ...operationVersion(1),
      ...requires('shows.operate'),
      summary: 'Set how a show mixes a stream',
      description:
        "Any member: the stream's level (`volumeDb`), whether it is muted, how far its sound is shifted against its picture (`syncOffsetMs`), and whose sound it brings (`audioStreamId`, null for its own). Kept for the show whether or not the stream is on screen. A stream never given any is at standard volume, not muted. A stream that brings another's sound is placed without its own, and the other is placed for its sound alone. Only the fields given change; everyone following the show hears the result in its next update.",
      responses: {
        200: { description: "The stream's settings in the show" },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowStreamParamsSchema),
    validator(
      'json',
      z
        .strictObject({
          volumeDb: VolumeSchema.optional(),
          muted: MutedSchema.optional(),
          syncOffsetMs: SyncOffsetSchema.optional(),
          audioStreamId: AudioStreamSchema.optional()
        })
        .refine(changes => Object.keys(changes).length > 0, 'Provide at least one field to change')
    ),
    async c => {
      const { id, showId, streamId } = c.req.valid('param');
      const body = c.req.valid('json');
      const row = await transaction(() => updateShowStream(id, showId, streamId, body));
      c.header('Cache-Control', 'no-store');
      return c.json(row, 200);
    }
  )
  .delete(
    '/:showId',
    describeRoute({
      operationId: 'organisations.shows.delete',
      ...operationVersion(1),
      summary: 'Delete a show',
      description:
        'Administrators only. The outputs following it follow nothing until given another show: their OBS keeps streaming, with no scenes of the show.',
      responses: {
        204: { description: 'Deleted' },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      await transaction(() => deleteShow(id, showId));
      return c.body(null, 204);
    }
  )
  .post(
    '/:showId/layers',
    describeRoute({
      operationId: 'organisations.shows.layers.add',
      ...operationVersion(1),
      summary: 'Add a layer to a show',
      description:
        "Administrators only. Adds a layer at the top of the show, over its base and every other layer, shown at once: one of the compositions in packages/shows' registry (`composition`, with its `params`, which its schema checks), or a vignette stream composed elsewhere (`url`). A page or stream from elsewhere runs in every OBS sending the show out and on every member's screen watching it, so add only what you trust. What a layer is cannot be changed: remove it and add another. Returns the show's layers after, bottom first.",
      responses: {
        200: { description: "The show's layers after" },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        409: conflict,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator('json', NewShowLayerSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      const body = c.req.valid('json');
      const layers = await transaction(() => addShowLayer(id, showId, body));
      c.header('Cache-Control', 'no-store');
      return c.json({ layers }, 200);
    }
  )
  .put(
    '/:showId/layers/order',
    describeRoute({
      operationId: 'organisations.shows.layers.order',
      ...operationVersion(1),
      summary: "Put a show's layers in order",
      description:
        "Any member. `layerIds` is every one of the show's layers, each once, bottom first: each is drawn over those before it. Refused (`invalid_reference`) for a list that is not exactly the show's layers, as when someone added or removed one meanwhile: read the show again, and order what it has. Returns the show's layers after, bottom first.",
      responses: {
        200: { description: "The show's layers after" },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        422: invalidReference,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowParamsSchema),
    validator(
      'json',
      z.strictObject({
        layerIds: z.array(z.uuid()).min(1).max(64).describe("Every one of the show's layers, bottom first.")
      })
    ),
    async c => {
      const { id, showId } = c.req.valid('param');
      const { layerIds } = c.req.valid('json');
      const layers = await transaction(() => orderShowLayers(id, showId, layerIds));
      c.header('Cache-Control', 'no-store');
      return c.json({ layers }, 200);
    }
  )
  .patch(
    '/:showId/layers/:layerId',
    describeRoute({
      operationId: 'organisations.shows.layers.update',
      ...operationVersion(1),
      summary: 'Turn a layer of a show on or off',
      description:
        "Any member. A layer turned off keeps its place in the show, and is left out of what every output sends and every member watching sees until it is turned on. Returns the show's layers after, bottom first.",
      responses: {
        200: { description: "The show's layers after" },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowLayerParamsSchema),
    validator('json', z.strictObject({ enabled: z.boolean().describe('Whether the layer is shown.') })),
    async c => {
      const { id, showId, layerId } = c.req.valid('param');
      const body = c.req.valid('json');
      const layers = await transaction(() => updateShowLayer(id, showId, layerId, body));
      c.header('Cache-Control', 'no-store');
      return c.json({ layers }, 200);
    }
  )
  .delete(
    '/:showId/layers/:layerId',
    describeRoute({
      operationId: 'organisations.shows.layers.remove',
      ...operationVersion(1),
      summary: 'Remove a layer from a show',
      description:
        "Administrators only. Anyone following the layer is told it is gone (code 4404). Returns the show's layers after, bottom first.",
      responses: {
        200: { description: "The show's layers after" },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowLayerParamsSchema),
    async c => {
      const { id, showId, layerId } = c.req.valid('param');
      const layers = await transaction(() => removeShowLayer(id, showId, layerId));
      c.header('Cache-Control', 'no-store');
      return c.json({ layers }, 200);
    }
  )
  .get(
    '/:showId/frames',
    describeRoute({
      operationId: 'organisations.shows.frames.list',
      ...operationVersion(1),
      summary: "Read a show's frames",
      description:
        "Any member. What the grid draws over its cameras, under their names, for each layout of two to six slots of the show's orientation: its default frame, none, or a picture of the show's own, with where that picture is served (`url`, null for none). A portrait layout has no default frame yet, so its default's `url` is null.",
      responses: {
        200: { description: "The show's frames, by layout" },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      const { orientation, frames } = await transaction(() => listShowFrames(id, showId));
      const environment = useEnvironment();
      c.header('Cache-Control', 'no-store');
      return c.json({ frames: frameViews(id, orientation, frames, environment.variables.APP_URL) }, 200);
    }
  )
  .put(
    '/:showId/frames/:slots',
    describeRoute({
      operationId: 'organisations.shows.frames.set',
      ...operationVersion(1),
      summary: "Choose a show's frame for a layout",
      description:
        "Administrators only. What the grid draws over its cameras, under their names, while the show has this layout: its default frame, none, or a picture of the show's own. A picture is a PNG of the show's orientation, at most 4 MiB, transparent wherever the cameras should show: 16:9 for a landscape show, from 1280×720 to 3840×2160, and 9:16 for a portrait one, from 720×1280 to 2160×3840. One of the other orientation is refused (`invalid_request`). It is drawn stretched over the whole canvas. Every output sending the show out downloads it before drawing it. A portrait layout has no default frame yet: its default is none. Returns the show's frames after, by layout.",
      responses: {
        200: { description: "The show's frames after, by layout" },
        400: invalidRequest,
        401: unauthenticated,
        403: forbidden,
        404: notFound,
        412: versionMismatch,
        503: unavailable
      }
    }),
    requirePrincipal,
    audited('configuration'),
    validator('param', ShowFrameParamsSchema),
    validator('json', ShowFrameChoiceSchema),
    async c => {
      const params = c.req.valid('param');
      const choice = c.req.valid('json');
      const change = await applyFrameChoice(params, choice);
      const { id } = params;
      await discardFrame(id, change);
      const environment = useEnvironment();
      c.header('Cache-Control', 'no-store');
      return c.json({ frames: frameViews(id, change.orientation, change.frames, environment.variables.APP_URL) }, 200);
    }
  )
  .get(
    '/:showId/layers/:layerId/follow',
    describeRoute({
      operationId: 'organisations.shows.layers.follow',
      ...webSocket(),
      summary: "Follow a show's layer",
      description:
        "A WebSocket, sent one of the layers this API composes (a `grid`, `clock` or `web` layer) as a vignette stream: its setup and latest update first, then each update as it is composed. Followed by the organisation's members, and by the agents of the outputs following the show, signed as their devices. A show never composed is composed first. Closed with code 4404 once the layer or the show is gone. A `vignette` layer is followed at its own URL.",
      responses: {
        101: { description: 'Following the layer' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        426: { description: 'The request is not a WebSocket handshake' },
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowLayerParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
      const principal = usePrincipal();
      if (principal.kind === 'device') await requireFollower(id, showId);
      else await requireShow(id, showId);
      const environment = useEnvironment();
      const broadcast = environment.broadcasts.get(showId);
      return broadcast.fetch(c.req.raw);
    }
  )
  .get(
    '/:showId/layers/:layerId/stream',
    describeRoute({ hide: true }),
    validator('param', ShowLayerParamsSchema),
    async c => {
      const { showId } = c.req.valid('param');
      if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
      const environment = useEnvironment();
      const broadcast = environment.broadcasts.get(showId);
      return broadcast.fetch(c.req.raw);
    }
  )
  .get(
    '/:showId/follow',
    describeRoute({
      operationId: 'organisations.shows.follow',
      ...webSocket(),
      summary: 'Follow a show',
      description:
        "A WebSocket, sent the show's grid layer as a vignette stream, as `organisations.shows.layers.follow` sends it: its setup and latest update first, then each update as it is composed. For agents from before shows had layers: follow each layer instead. Followed by the organisation's members, and by the agents of the outputs following it, signed as their devices. A show never composed is composed first; 404 for a show with no grid. Closed with code 4404 once the show or its grid is gone.",
      responses: {
        101: { description: 'Following the show' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        426: { description: 'The request is not a WebSocket handshake' },
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
      const principal = usePrincipal();
      if (principal.kind === 'device') await requireFollower(id, showId);
      else await requireShow(id, showId);
      const environment = useEnvironment();
      const broadcast = environment.broadcasts.get(showId);
      return broadcast.fetch(c.req.raw);
    }
  )
  .get('/:showId/stream', describeRoute({ hide: true }), validator('param', ShowParamsSchema), async c => {
    const { showId } = c.req.valid('param');
    if (c.req.header('Upgrade') !== 'websocket') return c.text('Expected a WebSocket', 426);
    const environment = useEnvironment();
    const broadcast = environment.broadcasts.get(showId);
    return broadcast.fetch(c.req.raw);
  })
  // Released versionless, while a show was composed by hand; kept, in its released shape, for the web tabs and CLIs
  // from then. A show composes itself now, so this only asks it to look again.
  .post(
    '/:showId/compose',
    describeRoute({
      operationId: 'organisations.shows.compose',
      deprecated: true,
      summary: 'Compose a show',
      description:
        'Deprecated: a show is composed from its state whenever that changes (`organisations.shows.controls.update`, `organisations.shows.lineup.swap`). This asks it to look again, and answers once it has. Any member.',
      responses: {
        204: { description: 'Composed' },
        400: invalidRequest,
        401: unauthenticated,
        404: notFound,
        503: unavailable
      }
    }),
    requirePrincipal,
    validator('param', ShowParamsSchema),
    async c => {
      const { id, showId } = c.req.valid('param');
      await requireShow(id, showId);
      const environment = useEnvironment();
      const broadcast = environment.broadcasts.get(showId);
      await broadcast.sync();
      return c.body(null, 204);
    }
  );
