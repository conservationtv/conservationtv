import type { FramedLayout, ShowOrientation } from '@conservationtv/shows';
import type { Principal } from '@conservationtv/umbrella';
import { and, eq } from 'drizzle-orm';
import { showFrames, shows } from '../db/schema.ts';
import { useAccess, useDB } from '../db/transaction.ts';
import { ApiFailure } from '../errors.ts';
import type { KeptFrame } from '../shows/frames.ts';
import { organisationScope } from './organisations.ts';

// A show's own frames (src/db/schemas/shows.ts, src/shows/frames.ts), in the principal's request session: members
// read them, administrators choose them. Each write is followed by a poke of the show's object once it commits
// (src/shows/pokes.ts), so its base is composed with the frame it now has. The pictures are the route's to keep and
// discard (src/routes/shows.ts); these keep which layout has which.

/** The show's orientation, if the caller can see it: what its frames are drawn over. */
async function selectShowOrientation(organisationId: string, showId: string): Promise<ShowOrientation | undefined> {
  const db = useDB();
  const [row] = await db
    .select({ orientation: shows.orientation })
    .from(shows)
    .where(and(eq(shows.organisationId, organisationId), eq(shows.id, showId)));
  return row?.orientation;
}

/**
 * Refuse a show the caller cannot see (`not_found`), and a caller who may not choose its frames (`forbidden`). Returns
 * the show's orientation, which every picture of its own must be.
 */
export async function requireFrameChoice(
  principal: Principal,
  organisationId: string,
  showId: string
): Promise<ShowOrientation> {
  const access = useAccess();
  const scope = organisationScope(organisationId);
  const decision = await access.inspect({ principal, resource: showFrames, scope });
  const orientation = decision.permissions.read?.allowed
    ? await selectShowOrientation(organisationId, showId)
    : undefined;
  if (orientation === undefined) throw new ApiFailure('not_found');
  const { create, edit, remove } = decision.permissions;
  if (!create?.allowed || !edit?.allowed || !remove?.allowed) throw new ApiFailure('forbidden');
  return orientation;
}

/** A show's frames as kept, and its orientation, which says what each layout's default is. */
export interface ShowFramesOf {
  orientation: ShowOrientation;
  frames: KeptFrame[];
}

/**
 * The show's orientation, and its own frames, each layout's that has one: its picture's hash, or null for none.
 * `not_found` for a show the caller cannot see.
 */
export async function listShowFrames(organisationId: string, showId: string): Promise<ShowFramesOf> {
  const orientation = await selectShowOrientation(organisationId, showId);
  if (orientation === undefined) throw new ApiFailure('not_found');
  return { orientation, frames: await selectShowFrames(organisationId, showId) };
}

function selectShowFrames(organisationId: string, showId: string): Promise<KeptFrame[]> {
  const db = useDB();
  return db
    .select({ slots: showFrames.slots, hash: showFrames.hash })
    .from(showFrames)
    .where(and(eq(showFrames.organisationId, organisationId), eq(showFrames.showId, showId)))
    .orderBy(showFrames.slots);
}

/** The picture a layout of the show has now: its hash, null for none, or undefined for its default. */
async function selectFrame(organisationId: string, showId: string, slots: FramedLayout) {
  const db = useDB();
  const [row] = await db
    .select({ hash: showFrames.hash })
    .from(showFrames)
    .where(
      and(eq(showFrames.organisationId, organisationId), eq(showFrames.showId, showId), eq(showFrames.slots, slots))
    );
  return row?.hash;
}

/**
 * What choosing a layout's frame changed: the picture it had (to discard once nothing uses it), and the show's
 * orientation and frames after.
 */
export interface FrameChange extends ShowFramesOf {
  before: string | null | undefined;
}

/**
 * Give a layout of the show its own frame: the picture of `hash`, already kept, or none (null). Administrators only
 * (`forbidden`); `not_found` for a show the caller cannot see.
 */
export async function chooseShowFrame(
  principal: Principal,
  organisationId: string,
  showId: string,
  slots: FramedLayout,
  hash: string | null
): Promise<FrameChange> {
  const orientation = await requireFrameChoice(principal, organisationId, showId);
  const before = await selectFrame(organisationId, showId, slots);
  const db = useDB();
  await db
    .insert(showFrames)
    .values({ organisationId, showId, slots, hash })
    .onConflictDoUpdate({ target: [showFrames.showId, showFrames.slots], set: { hash } });
  return { before, orientation, frames: await selectShowFrames(organisationId, showId) };
}

/** Give a layout of the show its default frame again. Administrators only (`forbidden`); `not_found` as above. */
export async function resetShowFrame(
  principal: Principal,
  organisationId: string,
  showId: string,
  slots: FramedLayout
): Promise<FrameChange> {
  const orientation = await requireFrameChoice(principal, organisationId, showId);
  const db = useDB();
  const [deleted] = await db
    .delete(showFrames)
    .where(
      and(eq(showFrames.organisationId, organisationId), eq(showFrames.showId, showId), eq(showFrames.slots, slots))
    )
    .returning({ hash: showFrames.hash });
  return { before: deleted?.hash, orientation, frames: await selectShowFrames(organisationId, showId) };
}

/** Whether any layout of any of the organisation's shows still has the picture of `hash`. */
export async function frameInUse(organisationId: string, hash: string): Promise<boolean> {
  const db = useDB();
  const rows = await db
    .select({ id: showFrames.id })
    .from(showFrames)
    .where(and(eq(showFrames.organisationId, organisationId), eq(showFrames.hash, hash)))
    .limit(1);
  return rows.length > 0;
}
