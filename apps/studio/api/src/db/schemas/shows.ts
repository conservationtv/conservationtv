import { withAccess } from '@conservationtv/umbrella';
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  doublePrecision,
  foreignKey,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  unique,
  uuid
} from 'drizzle-orm/pg-core';
import type { StreamTransport } from '../../shows/transports.ts';
import type { Settings } from '../../topology/settings.ts';
import { organisationAdmin, organisationMember } from '../roles.ts';
import { organisations } from './organisations.ts';
import { streams } from './streams.ts';
import { topologyActions, topologyRoles } from './topology-access.ts';

/**
 * A show (docs/shows.md): what is on screen, and the few attributes it is operated by. It is its base, the grid, with
 * its layers (`show_layer`) over it. `slots` is the grid's layout, from none to six (packages/shows); `volume_db` and
 * `muted` its own mix, every layer's master; `takeover_stream_id` arms a stream to take over the grid, and
 * `takeover_live` puts it on air, never without one armed. Its object (src/shows/host.tsx, keyed by the show's ID)
 * composes the grid from these and its streams (`show_stream`), and each layer from its own params, and is followed by
 * the outputs that send it out
 * (`output.show_id`, src/db/schemas/outputs.ts). It says nothing of how it goes out: an output's encoding, forwards,
 * previews and recorders are the output's.
 *
 * Any member operates a show: `operate` is the one update, of everything but its name. Administrators alone create,
 * name and delete one. The name is immutable to every request session, so a rename is trusted code that first asks
 * umbrella whether the caller may `create` shows (renameShow, src/services/shows.ts): umbrella grants columns to the
 * application role, not to a principal, so a member's update cannot be kept off one column any other way.
 *
 * A takeover stream is cleared before its stream is deleted (src/services/streams.ts): its foreign key cannot do it,
 * as setting both its columns null would clear `organisation_id`.
 */
export const shows = withAccess(
  pgTable(
    'show',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      name: text('name').notNull(),
      slots: integer('slots').default(6).notNull(),
      volumeDb: doublePrecision('volume_db').default(0).notNull(),
      muted: boolean('muted').default(false).notNull(),
      takeoverStreamId: uuid('takeover_stream_id'),
      takeoverLive: boolean('takeover_live').default(false).notNull(),
      createdAt: timestamp('created_at').defaultNow().notNull()
    },
    t => [
      unique('show_organisation_id').on(t.organisationId, t.id),
      check('show_slots', sql`${t.slots} between 0 and 6`),
      // A takeover is on air only while a stream is armed for it.
      check('show_takeover_live', sql`${t.takeoverStreamId} is not null or not ${t.takeoverLive}`),
      foreignKey({
        name: 'show_takeover_stream_fk',
        columns: [t.organisationId, t.takeoverStreamId],
        foreignColumns: [streams.organisationId, streams.id]
      }),
      index('show_takeover_stream_idx').on(t.takeoverStreamId)
    ]
  ),
  t => ({
    name: 'shows',
    scope: organisations.$access.scope.via(t.organisationId),
    immutable: [t.name, t.createdAt],
    actions: { read: ['select'], create: ['insert'], operate: ['update'], remove: ['delete'] },
    roles: {
      member: {
        label: 'Operator',
        permissions: ['read', 'operate'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: {
        label: 'Administrator',
        permissions: ['read', 'create', 'operate', 'remove'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);

/**
 * One stream's membership of one show: its place in the lineup (`rank`, none while it is out of it), and its channel
 * in the show's mix: its level, whether it is muted, how far its sound is shifted, and whose sound it brings
 * (`audio_stream_id`, null for its own). Made the first time something needs it (a sync placing a camera in the
 * lineup, or someone setting its sound), and gone with its show or its stream; the sound settings outlive the stream's
 * time on screen. Positions are never stored: the lineup is the show's streams in rank order (src/shows/resolve.ts).
 *
 * Members read and write it, as they operate the show. An audio stream is cleared before its stream is deleted
 * (src/services/streams.ts), as a takeover stream is.
 */
export const showStreams = withAccess(
  pgTable(
    'show_stream',
    {
      showId: uuid('show_id').notNull(),
      streamId: uuid('stream_id').notNull(),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      rank: integer('rank'),
      volumeDb: doublePrecision('volume_db').default(0).notNull(),
      muted: boolean('muted').default(false).notNull(),
      syncOffsetMs: integer('sync_offset_ms').default(0).notNull(),
      audioStreamId: uuid('audio_stream_id')
    },
    t => [
      primaryKey({ name: 'show_stream_pk', columns: [t.showId, t.streamId] }),
      foreignKey({
        name: 'show_stream_show_fk',
        columns: [t.organisationId, t.showId],
        foreignColumns: [shows.organisationId, shows.id]
      }).onDelete('cascade'),
      foreignKey({
        name: 'show_stream_stream_fk',
        columns: [t.organisationId, t.streamId],
        foreignColumns: [streams.organisationId, streams.id]
      }).onDelete('cascade'),
      foreignKey({
        name: 'show_stream_audio_stream_fk',
        columns: [t.organisationId, t.audioStreamId],
        foreignColumns: [streams.organisationId, streams.id]
      }),
      index('show_stream_stream_idx').on(t.streamId),
      index('show_stream_audio_stream_idx').on(t.audioStreamId),
      index('show_stream_organisation_idx').on(t.organisationId)
    ]
  ),
  t => ({
    name: 'showStreams',
    scope: organisations.$access.scope.via(t.organisationId),
    immutable: [t.showId, t.streamId],
    actions: topologyActions,
    roles: {
      member: {
        label: 'Operator',
        permissions: ['read', 'create', 'edit'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: topologyRoles.admin
    }
  })
);

/**
 * One layer of a show (docs/shows.md, packages/shows/src/layer.tsx): drawn over the show's base, the grid, and over the
 * layers under it. Its place (`position`: lower is under; the show's layers are read ordered by position, then ID, and
 * positions are kept in order, not dense), whether it is shown (`enabled`), what it is called, and what it draws:
 * either one of the compositions in packages/shows' registry (`composition`, its key, with its `params`), which the
 * show's object composes, or a vignette stream composed elsewhere, followed at its `url` (`wss:`). Which compositions
 * there are is the registry's, so the database keeps any key, and the API checks a new layer's params against its
 * composition's schema.
 *
 * Members read it, and operate it as they do the show: turning a layer on or off and moving it. Administrators alone
 * add and remove layers; what a layer is (its composition and params, its URL, its name) is immutable to every request
 * session, so a layer that should be another is removed, and another added. Its params and URL are read by every member
 * and by the agents of the outputs sending the show out, so they are no secret.
 */
/**
 * A show's own frame for one of its layouts (packages/shows' frames): a picture of its own, kept in the media bucket
 * by its SHA-256 (`hash`, lowercase hex), or none at all (`hash` null). A layout with no row has its default frame.
 * Members read them; administrators choose them.
 */
export const showFrames = withAccess(
  pgTable(
    'show_frame',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      showId: uuid('show_id').notNull(),
      slots: integer('slots').notNull(),
      hash: text('hash'),
      createdAt: timestamp('created_at').defaultNow().notNull()
    },
    t => [
      foreignKey({
        name: 'show_frame_show_fk',
        columns: [t.organisationId, t.showId],
        foreignColumns: [shows.organisationId, shows.id]
      }).onDelete('cascade'),
      check('show_frame_slots', sql`${t.slots} between 2 and 6`),
      check('show_frame_hash', sql`${t.hash} is null or ${t.hash} ~ '^[0-9a-f]{64}$'`),
      unique('show_frame_layout').on(t.showId, t.slots),
      index('show_frame_organisation_idx').on(t.organisationId, t.hash)
    ]
  ),
  t => ({
    name: 'showFrames',
    scope: organisations.$access.scope.via(t.organisationId),
    immutable: [t.showId, t.slots, t.createdAt],
    actions: { read: ['select'], create: ['insert'], edit: ['update'], remove: ['delete'] },
    roles: {
      member: {
        label: 'Operator',
        permissions: ['read'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: {
        label: 'Administrator',
        permissions: ['read', 'create', 'edit', 'remove'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);

export const showLayers = withAccess(
  pgTable(
    'show_layer',
    {
      id: uuid('id')
        .primaryKey()
        .default(sql`uuidv7()`),
      organisationId: uuid('organisation_id')
        .notNull()
        .references(() => organisations.id, { onDelete: 'cascade' }),
      showId: uuid('show_id').notNull(),
      position: integer('position').notNull(),
      enabled: boolean('enabled').default(true).notNull(),
      name: text('name').notNull(),
      composition: text('composition'),
      params: jsonb('params').$type<Settings>(),
      url: text('url'),
      transport: text('transport').$type<StreamTransport>(),
      createdAt: timestamp('created_at').defaultNow().notNull()
    },
    t => [
      foreignKey({
        name: 'show_layer_show_fk',
        columns: [t.organisationId, t.showId],
        foreignColumns: [shows.organisationId, shows.id]
      }).onDelete('cascade'),
      // A composition with its params, or a stream from elsewhere at its URL: one or the other.
      check('show_layer_source', sql`(${t.composition} is null) <> (${t.url} is null)`),
      check('show_layer_params', sql`(${t.composition} is null) = (${t.params} is null)`),
      // How that stream is followed (src/shows/transports.ts), at an address it reads.
      check('show_layer_transport', sql`(${t.url} is null) = (${t.transport} is null)`),
      check(
        'show_layer_transport_known',
        sql`${t.transport} is null or ${t.transport} in ('sse', 'websocket', 'poll')`
      ),
      check(
        'show_layer_url_scheme',
        sql`${t.url} is null or ${t.url} ~ (case when ${t.transport} = 'websocket' then '^wss?://' else '^https?://' end)`
      ),
      check('show_layer_name', sql`length(${t.name}) between 1 and 120`),
      index('show_layer_show_idx').on(t.showId, t.position),
      index('show_layer_organisation_idx').on(t.organisationId)
    ]
  ),
  t => ({
    name: 'showLayers',
    scope: organisations.$access.scope.via(t.organisationId),
    immutable: [t.showId, t.composition, t.params, t.name, t.url, t.transport, t.createdAt],
    actions: { read: ['select'], create: ['insert'], operate: ['update'], remove: ['delete'] },
    roles: {
      member: {
        label: 'Operator',
        permissions: ['read', 'operate'],
        assignableScopes: ['organisation'],
        includedIn: [organisationMember]
      },
      admin: {
        label: 'Administrator',
        permissions: ['read', 'create', 'operate', 'remove'],
        assignableScopes: ['organisation'],
        includedIn: [organisationAdmin]
      }
    }
  })
);
