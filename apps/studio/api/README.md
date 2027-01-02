# Studio API

The conservation.tv studio API: a Cloudflare Worker (Hono) backed by Postgres through Hyperdrive, built the same way
as [gatekeeper](../../controlplane/gatekeeper). Its API is versioned per operation and publishes an OpenAPI bundle
from which the SDK (`../sdk`) and CLI (`../cli`) are generated; the versioning router, contract generation, release
gates and generators are shared through [`@conservationtv/versioned-api`](../../../packages/versioned-api).

Unlike gatekeeper, requests run as a signed-in account and the database decides what that account can see:
authorization is [`@conservationtv/umbrella`](../../../packages/umbrella), which compiles access definitions written
beside each Drizzle table into PostgreSQL row-level security. Read its [guide](../../../packages/umbrella/GUIDE.md).

Its Worker, database and secrets are the studio Pulumi stack's ([`../infrastructure`](../infrastructure)), which
releases it the way gatekeeper is released. Locally, the Hyperdrive and KV IDs are placeholders.

## Endpoints

| Route                                                                                       | Audience                                     | Contract                                                                                                    |
| ------------------------------------------------------------------------------------------- | -------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `GET /health`                                                                               | anyone                                       | `health.get`, versionless                                                                                   |
| `GET /account`                                                                              | accounts                                     | `account.get` v1: the signed-in account                                                                     |
| `GET /account/permissions`                                                                  | accounts                                     | `account.permissions.get` v1: whether it may create organisations                                           |
| `PATCH /account`                                                                            | accounts                                     | `account.update` v1: its profile fields (`name`, `image`)                                                   |
| `GET /organisations`                                                                        | accounts                                     | `organisations.list` v1: the organisations it is a member of                                                |
| `POST /organisations`                                                                       | global administrators                        | `organisations.create` v1: a new organisation, administered by its creator                                  |
| `GET /organisations/{id}`                                                                   | members                                      | `organisations.get` v1                                                                                      |
| `PATCH /organisations/{id}`                                                                 | administrators                               | `organisations.update` v1: its `name`                                                                       |
| `DELETE /organisations/{id}`                                                                | global administrators                        | `organisations.delete` v1: with its memberships, profiles, invitations and grants                           |
| `GET /organisations/{id}/members`                                                           | members                                      | `organisations.members.list` v1: the directory, with each member's profile                                  |
| `PATCH /organisations/{id}/members/me`                                                      | members                                      | `organisations.members.updateSelf` v1: your `displayName` there                                             |
| `DELETE /organisations/{id}/members/{userId}`                                               | administrators, or `me`                      | `organisations.members.remove` v1: remove a member, or leave                                                |
| `PUT`, `DELETE /organisations/{id}/members/{userId}/admin`                                  | administrators                               | `organisations.members.grantAdmin`, `revokeAdmin` v1: make or unmake an administrator                       |
| `PUT`, `DELETE /organisations/{id}/members/{userId}/publisher`                              | administrators                               | `organisations.members.grantPublisher`, `revokePublisher` v1: who may go live (`streamPublisher`)           |
| `GET /organisations/{id}/invitations`                                                       | administrators                               | `organisations.invitations.list` v1                                                                         |
| `POST /organisations/{id}/invitations`                                                      | administrators                               | `organisations.invitations.create` v1: an `email` (sent a link) or a `userId`                               |
| `DELETE /organisations/{id}/invitations/{invitationId}`                                     | administrators                               | `organisations.invitations.cancel` v1                                                                       |
| `GET /invitations`                                                                          | accounts                                     | `invitations.listMine` v1: open invitations to the signed-in account                                        |
| `GET /invitations/{id}`                                                                     | anyone with the link                         | `invitations.get` v1: the organisation it is for                                                            |
| `POST /invitations/{id}/accept`                                                             | invitees                                     | `invitations.accept` v1: join, with a `displayName` and an emailed invitation's `code`                      |
| `POST /invitations/{id}/decline`                                                            | invitees                                     | `invitations.decline` v1                                                                                    |
| `GET`, `POST /organisations/{id}/networks`; `GET`, `PATCH`, `DELETE …/networks/{networkId}` | members read, administrators write           | `organisations.networks.*` v1                                                                               |
| `PUT /organisations/{id}/networks/{networkId}/active-agent`                                 | administrators                               | `organisations.networks.setActiveAgent` v1                                                                  |
| `GET /organisations/{id}/devices`; `GET`, `PATCH …/devices/{deviceId}`                      | members read, administrators rename and move | `organisations.devices.*` v1: every kind                                                                    |
| `GET /organisations/{id}/devices/{deviceId}/key-pair`                                       | administrators                               | `organisations.devices.getKeyPair` v1: with its private key                                                 |
| `GET /organisations/{id}/devices/allowlist`                                                 | members, and devices by signature            | `organisations.devices.allowlist` v1: for iroh allowlists                                                   |
| `GET /organisations/{id}/devices/{deviceId}/addresses`                                      | members                                      | `organisations.devices.listAddresses` v1: where it last said it is reachable on its network                 |
| `GET`, `POST /organisations/{id}/cameras`; `GET`, `PATCH`, `DELETE …/cameras/{cameraId}`    | members read, administrators write           | `organisations.cameras.*` v1; v2 with each camera's chat `aliases` and its `presets`                        |
| `POST …/cameras/{cameraId}/presets`; `PATCH`, `DELETE …/presets/{presetId}`                 | administrators                               | `organisations.cameras.presets.*` v1: positions saved by name, in the control contract's units              |
| `GET`, `PUT`, `DELETE …/cameras/{cameraId}/presets/{presetId}/thumbnail`                    | members read, administrators write           | `organisations.cameras.presets.thumbnail.*` v1: a small picture of the preset's view, kept in `MEDIA`       |
| `POST /organisations/{id}/cameras/{cameraId}/control`                                       | administrators                               | `organisations.cameras.control.connect` v1: the agent that reaches the camera, and a grant to present to it |
| `GET`, `POST /organisations/{id}/chat-commands`; `GET`, `PATCH`, `DELETE …/{commandId}`     | members read, administrators write           | `organisations.chatCommands.*`: its own, which reply (v2); `create`, `update` v1 retired                    |
| `GET /organisations/{id}/standard-chat-commands`; `PATCH`, `DELETE …/{name}`                | members read, administrators write           | `organisations.chatCommands.standard.*` v1: as it has them (docs/chat.md)                                   |
| `POST /organisations/{id}/chat-uses`                                                        | devices, by signature                        | `organisations.chatCommands.uses.create` v1: an agent says a command was used                               |
| `POST /organisations/{id}/chat-uses/settlements`                                            | devices, by signature                        | `organisations.chatCommands.uses.settle` v1: what came of a planned use                                     |
| `POST /organisations/{id}/chat-commands/{commandId}/triggers`                               | devices, by signature                        | `organisations.chatCommands.trigger` v1: the same, by an own command's ID                                   |
| `POST /organisations/{id}/chat-commands/{commandId}/settlements`                            | devices, by signature                        | `organisations.chatCommands.settle` v1: what came of a use triggered so                                     |
| `PUT /organisations/{id}/browser`                                                           | members                                      | `organisations.browser.ensure` v1: this session's browser device, with its private key                      |
| `GET`, `POST /organisations/{id}/agents`; `GET`, `PATCH`, `DELETE …/agents/{agentId}`       | members read, administrators write           | `organisations.agents.*` v1                                                                                 |
| `GET`, `POST /organisations/{id}/gateways`; `GET`, `PATCH`, `DELETE …/gateways/{gatewayId}` | members read, administrators write           | `organisations.gateways.*` v1: with the built-in gateways, read-only                                        |
| `GET`, `POST /organisations/{id}/streams`; `GET`, `PATCH`, `DELETE …/streams/{streamId}`    | members read, administrators write           | `organisations.streams.*` v1, v2 with each stream's short `code`                                            |
| `…/streams/{streamId}/exposures`, `…/recorders` (create, update, delete)                    | administrators                               | `organisations.streams.exposures.*`, `.recorders.*` v1                                                      |
| `POST /organisations/{id}/streams/{streamId}/exposures/{exposureId}/connections`            | members read, devices by signature           | `organisations.streams.exposures.connect` v1: where to read or publish it, with a short-lived credential    |
| `POST /organisations/{id}/streams/{streamId}/connections`                                   | members, output agents by signature          | `organisations.streams.connect` v1: read or publish a stream by whatever delivers it                        |
| `PUT /organisations/{id}/streams/personal/{device}`                                         | publishers                                   | `organisations.streams.personal.ensure` v1: the stream you go live on from a `phone` or `computer`          |
| `PUT …/streams/{streamId}/encoder`; `POST`, `DELETE …/streams/{streamId}/key`               | publishers                                   | `organisations.streams.encoder.ensure`, `.key.replace`, `.key.delete` v1: an encoder's URL and key          |
| `GET`, `POST /organisations/{id}/shows`; `GET`, `PATCH`, `DELETE …/shows/{showId}`          | members read, administrators write           | `organisations.shows.*` v1; `list`, `get` v2: how each is operated, and its lineup (docs/shows.md)          |
| `PATCH …/shows/{showId}/controls`                                                           | members                                      | `organisations.shows.controls.update` v1: layout, mix and takeover                                          |
| `POST …/shows/{showId}/lineup/swap`; `PATCH …/shows/{showId}/streams/{streamId}`            | members                                      | `organisations.shows.lineup.swap`, `organisations.shows.streams.mix` v1: order, and a stream's sound        |
| `GET …/shows/{showId}/follow`                                                               | members, output agents by signature          | `organisations.shows.follow`, versionless: a WebSocket of its composition                                   |
| `GET /organisations/{id}/streams/live`                                                      | members                                      | `organisations.streams.live.list` v1: which exposures are live now, as each gateway says (docs/shows.md)    |
| `/organisations/{id}/subjects/{subjectId}/state`, `…/observations`, `…/metrics`, `…/logs`   | members                                      | `organisations.subjects.*` v1                                                                               |
| `GET /organisations/{id}/subjects/{subjectId}/metrics/{seriesId}`                           | members                                      | `organisations.subjects.metrics.get` v1: one series' points over a time range, in buckets                   |
| `GET /organisations/{id}/topology`                                                          | members                                      | `organisations.topology.get` v1: everything the lists read, the subjects' states, what the broadcast places |
| `POST /reports`                                                                             | devices, by signature                        | `reports.submit` v1: a batch of events, metrics and logs                                                    |
| `GET /device-configuration`                                                                 | devices, by signature                        | `deviceConfiguration.get` v1 to v4: what the signing device runs, derived from the topology when it asks    |
| `PUT /device-addresses`                                                                     | devices, by signature                        | `deviceAddresses.replace` v1: the addresses the signing device found on its interfaces, replaced whole      |
| `POST /iroh-sessions`                                                                       | devices, by signature                        | `irohSessions.create` v1: the one iroh relay every device uses, asked for each time an endpoint is bound    |
| `GET /whoami`                                                                               | devices, by signature                        | `whoami.get` v1: the signing device's ID, organisation and kind, which it reports about itself as           |
| `GET /operations.json`                                                                      | SDK                                          | the operation manifest: each versioned operation's served versions, read by the handshake                   |
| `GET /openapi.json`                                                                         | SDK/CLI                                      | the published capability bundle; SDKs older than the manifest handshake here                                |
| `/auth/*`                                                                                   | accounts                                     | Better Auth's routes, hidden from the contract                                                              |

Request and response fields are camelCase. Failures use the shared `{ "error", "error_description" }`: 400 for malformed requests, 401 without a session, 403 when the row
is visible but the account may not change it (or `invalid_invitation_code`), 404 when the row is not visible to the
account (or `account_not_found` for an invitation), 409 for `already_member`, `already_invited` and `last_admin`, 410
for `invitation_expired`, 412 for an unserved operation version, and 503 when the database is unavailable.

## Authentication

[Better Auth](https://www.better-auth.com) is mounted at `/auth` (`src/auth/auth.ts`). There are no passwords, and
organisations are this API's own tables rather than Better Auth's (see [Organisations](#organisations)):

- **Sign-up and sign-in** by emailed one-time code (`emailOTP`): `POST /auth/email-otp/send-verification-otp` with
  `{ email, type: "sign-in" }`, then `POST /auth/sign-in/email-otp` with `{ email, otp }`. A new email creates the
  account.
- **Devices** (the `ctv` CLI, [`apps/cli`](../../cli)) by the OAuth device flow (`deviceAuthorization`): the device asks
  `/auth/device/code` for a code as client `studio-cli`, shows it, and polls `/auth/device/token`; the person approves it in the web app at
  `<first WEB_ORIGINS entry>/device`, signing in there first if needed. The token is sent as
  `Authorization: Bearer …` (the `bearer` plugin), so `requirePrincipal` needs no cookie.
- **Passkeys** as an alternative sign-in only: `/auth/passkey/generate-register-options` and `/auth/passkey/verify-registration`
  need an existing session, so a passkey can never create an account; `/auth/sign-in/passkey` signs in with one. The
  relying party is the web app's host (the first `WEB_ORIGINS` entry), with `WEB_ORIGINS` as allowed origins.

`requirePrincipal` (`src/middleware/principal.ts`) resolves the session cookie with `auth.api.getSession` and runs
the rest of the request with its umbrella principal, `user(<account id>)`, which handlers read with `usePrincipal()`. Better Auth itself uses the admin connection and owns its
tables; request handlers never query them.

Codes, like invitations, are delivered according to `EMAIL_DELIVERY` (`src/email/mailer.ts`). Deployed stacks `send`:
the `@conservationtv/email` templates are rendered and sent from `noreply@mail.conservation.tv` through the `MAIL`
binding, Cloudflare Email Sending on the zone's `mail.conservation.tv` subdomain. Local development defaults to `log`,
which prints the code (`"event":"email_otp"`) or link (`"event":"organisation_invitation"`) to the dev server's log
instead. `EMAIL_DELIVERY=send pnpm dev` sends real email locally, through the remote `MAIL` binding, so `cf` must be
signed in to the account (with `CLOUDFLARE_ACCOUNT_ID` set to the zone's account if it can reach several). The emails' images are served from the API at `/email/` (`pnpm bundle:email`).

## Authorization

`src/db/schemas/users.ts` wraps Better Auth's `user` table with `withAccess`: each account is its own `user` scope, with
`read` and `edit` actions and an `owner` role that opts into the shared `self` role (`src/db/roles.ts`). When Better
Auth creates an account, a `databaseHooks.user.create.after` hook grants `self` at that account's scope. Email,
verification and creation time are immutable through request sessions.

`src/access.ts` compiles the definitions once with `defineAuthorization`. Route handlers (`src/routes/`) validate the
request and open the transaction; the queries they compose inside it live in `src/services/`, one file per route file,
as functions taking the IDs they work on, largest first, then one payload. Handlers run them inside
`transaction()` (`src/db/transaction.ts`), a session as the request's principal over the application connection only, so an account can only ever read or
update its own row; a different account's row is simply absent. Only Better Auth's provisioning hooks and trusted code in `trustedTransaction()` (see [Organisations](#organisations)) hold
`authorization.access(admin)`, and a request that never grants opens no admin connection. Umbrella needs two database roles, so there are two Hyperdrive
bindings:

| Binding                | Kind       | Purpose                                                                                                              |
| ---------------------- | ---------- | -------------------------------------------------------------------------------------------------------------------- |
| `HYPERDRIVE_ADMIN`     | Hyperdrive | the owning role: migrations, Better Auth, grants                                                                     |
| `HYPERDRIVE_APP`       | Hyperdrive | the application role (`studio_app`): request sessions, under RLS                                                     |
| `CACHE`                | KV         | the key-value cache: Twitch connection state until its callback                                                      |
| `MEDIA`                | R2         | the files the studio keeps: camera presets' thumbnails                                                               |
| `BETTER_AUTH_SECRET`   | secret     | Better Auth's signing secret                                                                                         |
| `FIELD_KEY`            | secret     | base64 32-byte master key for encrypted columns and blind indexes                                                    |
| `APP_URL`              | text       | where the API is served; Better Auth's base URL                                                                      |
| `WEB_ORIGINS`          | text       | comma-separated browser origins allowed with credentials; the first hosts `/device` and is the passkey relying party |
| `EMAIL_DELIVERY`       | text       | `send` (deployed) or `log` (local default), see above                                                                |
| `MAIL_FROM`            | text       | the address emails are sent from, `noreply@mail.conservation.tv`                                                     |
| `MAIL`                 | send email | Cloudflare Email Sending, as `MAIL_FROM` only; remote locally only with `EMAIL_DELIVERY=send`                        |
| `GATEKEEPER_URL`       | text       | the control plane naming the iroh and MoQ relays, and admitting devices                                              |
| `GATEKEEPER_TOKEN`     | secret     | that control plane environment's token for this consumer, whose MoQ paths it places beneath the consumer's namespace |
| `TWITCH_CLIENT_ID`     | text       | the Twitch application channels are connected through                                                                |
| `TWITCH_CLIENT_SECRET` | secret     | that application's client secret                                                                                     |
| `GATEWAY_DOMAIN`       | text       | optional: the zone MediaMTX gateways get hostnames and certificates in, see below                                    |
| `CLOUDFLARE_ZONE_ID`   | text       | with `GATEWAY_DOMAIN`: its Cloudflare zone                                                                           |
| `CLOUDFLARE_API_TOKEN` | secret     | with `GATEWAY_DOMAIN`: a token that may edit that zone's DNS records                                                 |
| `ACME_DIRECTORY_URL`   | text       | with `GATEWAY_DOMAIN`: the ACME directory certificates come from (Let's Encrypt)                                     |
| `ACME_ACCOUNT_KEY`     | secret     | with `GATEWAY_DOMAIN`: the ACME account key, one ES256 JWK with its private `d`                                      |

The application role is `studio_app` in every environment, created by the `application_role` migration. Locally,
`docker/init.sql` creates it as a login role first; deployed, PlanetScale's login role is made a member of it (see
[the stack's README](../infrastructure/README.md#database-roles)). Its privileges on
every protected table are generated, not written: `umbrella generate --role studio_app` derives them from the access
definitions in each access-policies migration (every operation an action declares except `trusted` ones; `select`
of every column but `hidden` ones; `update` of every column that is not a primary key, generated or immutable), and
replaces whatever the role held before. The only hand-written grant left is `grants_readable`, on umbrella's own
grants table. Umbrella refuses to run request sessions on a connection that could bypass row-level security.

## Develop

```sh
pnpm install
pnpm --filter @conservationtv/studio-api db:up       # Postgres 18/TimescaleDB on :5434, PgBouncer on :6434
pnpm --filter @conservationtv/studio-api db:migrate
cp .dev.vars.example .dev.vars                       # then set BETTER_AUTH_SECRET and FIELD_KEY
pnpm --filter @conservationtv/studio-api dev         # http://localhost:6421
```

Local Hyperdrive bindings pass connections through without pooling. Both API database roles therefore connect via
PgBouncer on `:6434`, which uses transaction pooling with up to 10 Postgres connections per role and 20 in total.
Migrations and schema tooling connect directly to Postgres on `:5434`. `db:up` starts and waits for both services;
`db:down` stops both. The PgBouncer user list contains only the fixed local development credentials from this stack.

Gatekeeper names the relays and admits devices to them, so the API always runs against one. `pnpm dev` uses the local
controlplane's (see [gatekeeper's README](../../controlplane/gatekeeper/README.md#develop)), with `.dev.vars`'s
`GATEKEEPER_TOKEN=local-consumer-token`, the consumer gatekeeper's `pnpm db:seed` sets. Credentials are exchanged at
`grants.exchange` v2, placed on the relay nearest the caller by the edge's position (none locally, so by load). `pnpm dev:staging` uses staging's instead, and reads its secrets from
`.dev.vars.staging`, which replaces `.dev.vars`: copy `.dev.vars` and set `GATEKEEPER_TOKEN` to staging's `local`
consumer token from 1Password (`gatekeeper_staging_local_consumer_token`). Gatekeeper places that consumer's MoQ paths
beneath `local/`, apart from deployed staging's and previews'. Text bindings are never read from `.dev.vars` files, only from the environment.

Sign in from the terminal with the CLI, which opens the device flow (the web app must be running for the approval
page) and then registers the session's browser device in an organisation you pick, or with curl: request a code, read it from the dev server's log (`"event":"email_otp"`), exchange it, and use
the returned session cookie:

```sh
pnpm --filter @conservationtv/cli cli login && pnpm --filter @conservationtv/cli cli account get v1

curl -X POST localhost:6421/auth/email-otp/send-verification-otp -H 'content-type: application/json' \
  -H 'origin: http://localhost:6420' -d '{"email":"you@example.com","type":"sign-in"}'
curl -c jar -X POST localhost:6421/auth/sign-in/email-otp -H 'content-type: application/json' \
  -H 'origin: http://localhost:6420' -d '{"email":"you@example.com","otp":"<code>"}'
curl -b jar localhost:6421/account
```

Schema changes: edit the tables in `src/db/schemas/` (`src/db/schema.ts` exports everything drizzle-kit migrates), then `pnpm db:generate` (drizzle-kit, then `umbrella generate --role studio_app` for the
access policies and privileges) and commit the migrations in `drizzle/`. Regenerate Better Auth's tables with `pnpm auth:generate`
after changing its plugins; the access definitions live beside it in `src/db/schemas/`, so regeneration never overwrites them.
Relational queries (`db.query`, also inside request sessions) use the relations in `src/db/relations.ts`.

Request handling reads its dependencies through `useEnvironment()`, a `createStore` from `@conservationtv/store`
(AsyncLocalStorage, `src/env/env.ts`): the deployment's `variables` and the clients built from them. Only the
production Worker entrypoint creates it, through `createEnvironment` (`src/env/config.ts`), whose `services`
initialises every client that uses some configuration; the database clients, the authorization client, Better Auth
and gatekeeper's client open on first use within a request, and an optional client (gatekeeper) is absent when its
variables are unset. The text bindings and secrets (`config`, ArkEnv over `process.env`) are parsed on the first
request in each isolate; an invalid deployment fails every request.

## Organisations

An account can belong to any number of organisations. Four tables, in `src/db/schemas/organisations.ts` and `invitations.ts`, with IDs from
Postgres's `uuidv7()` (so Postgres 18 or newer):

- `organisation`: its own `organisation` scope.
- `organisation_membership`: one per account and organisation. Members read every membership of their organisations,
  and each account reads its own.
- `organisation_profile`: what members see of each other (`display_name`), one per membership and deleted with it. The
  account behind it stays private. Each account edits its own profiles, and administrators edit any in their
  organisation.
- `organisation_invitation`: an open invitation, to either an account (`user_id`) or an `email` address, lasting 14
  days. An emailed invitation is sent a link to `<first WEB_ORIGINS entry>/invitations/{id}?code=…` (delivered by
  `EMAIL_DELIVERY`); inviting the same address again replaces its invitation, open or expired, with a new link, so a
  failed or lost email is put right by inviting again. Only the code's hash is stored, and the application role cannot read it.
  Whoever signs in and presents the code may accept, so an invitation can be passed on to another address. An
  invitation to an account is accepted by signing in as it.

Access comes from shared roles granted at the organisation (`src/db/roles.ts`): `organisationMember` (read the
organisation, its memberships and directory) and `organisationAdmin` (rename the organisation, manage invitations,
remove members, edit profiles). Creating or deleting an organisation needs `globalAdmin`, granted only at the global
scope and only by trusted code: nothing in the API grants it, so make an operator one, once they have signed in, with
`pnpm --filter @conservationtv/studio-api grant:global-admin <email>` (on the local database, or the one `DATABASE_URL`
names, as its owning role). The creator of an organisation
is its first administrator, and administrators make others (`organisations.members.grantAdmin`). They also give a
member `streamPublisher` on its own (`organisations.members.grantPublisher`): going live from a browser, and reading
and replacing stream keys (docs/shows.md, Going live), which administrators hold as part of their role. The member
list and the organisation list carry the grants each holds; what the signed-in account may do is read as permissions
instead ([Permissions](#permissions)).

### Permissions

A permission is one action on one protected table, `<resource>.<action>`: `cameras.edit`, `streams.read`
(`src/permissions/vocabulary.ts`, where `Permission` is their union, derived from the schema). Most actions are row-level
security's own. Some map to no SQL operation (`operate: []` beside `edit: ['update']`), for what changes no row of the
table or goes through trusted code: `cameras.operate` (control a camera), `streams.watch` and `outputs.preview` (be given
a connection to video), `channels.connect` (approve a platform account), `devices.provision` (read a key pair) and
`organisationMemberships.grant` (give and take roles). Nothing in the database checks those, so roles carry them like any
other action and the API checks them: the policies don't change when one is added (`umbrella generate` finds nothing to
write).

An operation declares what it requires beside the rest of its description, `...requires('cameras.create',
'devices.create')` for all of them or `...requiresAny(…)` for one (`src/permissions/requirement.ts`). The OpenAPI document
carries it as `x-permissions`, and `requirePrincipal` and `requireDevice` check it as soon as they have authenticated the
caller, before the operation's own handlers, against what the caller may do at the organisation its path names, read once
per request (`src/permissions/enforce.ts`): `forbidden` for a caller who lacks one, `not_found` for one with no part in
the organisation. The app refuses to start if an operation requires permissions without authenticating through either.
A handler that changes who may do what (granting or revoking a role) asks again under the organisation's lock,
`requireUnderLock(organisationId, …)`, so a caller whose access was taken away meanwhile can't commit.

A client reads everything it may do in an organisation at once (`organisations.access.get`, one query through umbrella's
`permissionsAt`) and checks each permission from that; the studio's pages do, through `usePermissionCheck`.

Administrators create, list and cancel invitations in their request session (`src/services/invitations.ts`): that
changes no grants, so row-level security alone decides who may. The invitee's side (reading an invitation by its link,
listing your own, accepting, declining) is trusted code, because an emailed invitation belongs to no account until
someone presents its code. Creating an organisation, joining, removing and deleting change grants as well as rows, so
they run as trusted code in one admin transaction (`src/services/organisations.ts`), taking their decisions from the
access definitions through `inspect`. Changes to an organisation's administrators lock its row, and its last
administrator cannot leave or be removed. Deleting an organisation and removing a member are therefore `trusted` actions: declared for `inspect`, never granted to request sessions.

Deleting an organisation is soft (`deleteOrganisation`): it revokes every grant at it, deletes its browsers,
invitations and memberships, and sets `deleted_at`. Its row, topology and reports stay, and its devices can no longer
authenticate. Reports (`observation`, `log_record`, `metric_series` and `metric_point`) do not cascade from their
organisation, so deleting one never deletes its whole history in a single transaction: a hard delete of an
organisation with reports fails on their foreign keys.

Request sessions may read umbrella's grants table (the `grants_readable` migration, a select-only policy): the member
directory and your organisation list show roles, and run under row-level security like every other read. A bug in
those routes can therefore leak role assignments, never other data; writes to grants stay with trusted code, which
lists the roles it checks itself (`requireAdmin`, `keepAnotherAdmin`) in its own locked transaction.

## Stream topology

What each organisation runs, in `src/db/schemas/`: networks, devices of three kinds, cameras, agents (which serve the
network they are on, one active at a time) and signed-in browsers, gateways, streams with a source device, their
exposures (gateway, publisher, upstream) and recorders (always backed by an exposure of the same stream, recording
the largest picture it carries).

Every row binds to its organisation's scope through `organisation_id`: `organisationMember` reads it all and
`organisationAdmin` manages it, in the request session. References between rows are composite foreign keys that
include `organisation_id`, so the database refuses a reference into another organisation (422 `invalid_reference`)
and a delete of something still used (409 `in_use`). A partial unique index allows one active agent per network.

A device is minimal: a name, a network (or the internet), a `kind` and an Ed25519 identity, generated when it is
created (`src/topology/identity.ts`): `publicKey` (unpadded base64url) and `publicId`, derived as iroh derives an
endpoint ID (the public key bytes in lowercase hex, unique). The private key, the 32-byte seed iroh calls a
`SecretKey`, is stored encrypted and request sessions cannot select it: it is written once, at creation, and only
trusted code can read it. The kind and identity never change.

Everything else belongs to the device's kind, a table whose row shares the device's ID: a `camera` adds its `settings`,
which name the driver that reads it (`src/cameras/drivers.ts`: `axis`, which can also encode a smaller picture within
its resolutions, or `rtsp`, one stream as it comes) and where its streams are, and its `credentials`, encrypted and write-only; an `agent` adds the network it serves (the device's own),
its standby priority and whether it is active. Each kind's table carries its kind as a generated column in a composite
foreign key to the device, so a device is only ever the kind it was created as. `POST …/cameras` and `POST …/agents`
create the device, with its identity, and its kind's row together, and their `DELETE` removes both. Their routes
nest the device's fields under `device` (a network its active agent under `activeAgent`), each read with one relational query (`src/db/relations.ts`). `/devices` lists
every device and renames or moves one, but never creates or deletes: an agent's device cannot change network (409 `in_use`), and a device a stream uses as its source cannot be removed.

A device may report the addresses it can be reached at on its own network (`device_address`, `src/services/device-addresses.ts`):
what it found on its interfaces, with the one its default route leaves by marked `preferred`, replaced whole each time
it reports (`PUT /device-addresses`, signed as the device) so the rows are always its latest report. Nothing verifies
them; they are where an agent says a reader on its network could find it. Members read them (`GET …/devices/{deviceId}/addresses`);
trusted code writes them, as for reports, since the device's signature says whose they are. They go with their device.

A `browser` is one auth session's device in one organisation, for iroh connections from the web app through a relay.
`PUT …/browser` gets or creates it for the session that calls it, in an organisation the account belongs to, and
returns it with its private key (the raw seed, unpadded base64url), so the browser can act as it; concurrent first
requests make one between them. It is trusted code (`src/services/browsers.ts`), so any member may make their own, and
it is named after the session's user agent. A browser is always on the internet (409 `conflict` if moved), and
belongs to the account as well as the organisation: its row references the auth session and the account's membership.
Neither reference cascades. Instead the code that ends them deletes the browser and its device first: Better Auth's
session-delete hook, which runs for sign-out, bulk revocation, expired sessions and account deletion, and
`endMembership`. A path that forgot would be refused by the foreign key rather than leave a device behind. Members see
every browser under `/devices`, as they see every device; nothing reads a browser's private key but its own session.

Every device is also a principal, `device(<id>)`, in its organisation, holding the shared `organisationDevice` role
there (`src/services/devices.ts`). That role reads the organisation's devices and nothing else, so a device,
like any member, can list its organisation's public IDs for an iroh allowlist. The grant is made in the transaction
that creates the device and revoked in the one that deletes it, so a device never exists without it. Request sessions
cannot write grants, so creating and deleting agents, cameras and browsers is trusted code: `changeDevices` first
checks the principal's own permissions on devices, giving the same 404 or 403 row-level security would. Deleting an
organisation revokes every grant at it. Device routes run their queries with
`authorization.as(app, useDevice().principal)`.

### Gateways and exposures

A `gateway` is somewhere streams are delivered to: on a network, or (`networkId` null) the internet. Its `kind` is one
of the gateway providers (`src/gateways/`): `mediamtx`, on a network, which that network's active agent runs, so it
fails over with the agent; `irlrelays`, a hosted relay on the internet that holds one pushed stream at a time
(`docs/shows.md`, Singular gateways); or `cloudflare/moq`, a MoQ relay in the organisation's own Cloudflare account,
published to and read by MoQ with the relay's two connection tokens, which admit whoever holds them to everything on
it. Its kind is what it was made as, and never changes (422 `immutable`: remove it
and make another). The provider decides how a publisher delivers to it (its ingest protocols) and how readers read it
(its egress protocols), and the `settings` it is registered with, such as where its servers listen (422
`invalid_settings` otherwise).

Every organisation also has the built-in gateways (`src/gateways/index.ts`), such as `conservationtv`, a MoQ relay:
defined in code rather than stored, always on the internet, and identified by their slug. Where each one is belongs to
the deployment, so they show no `settings`. `…/gateways` lists them first, then the organisation's own (`builtin`
tells them apart), and reads either; changing or removing a built-in gateway is 403 `forbidden`.

An `exposure` delivers a stream to one gateway, built in or the organisation's own: the one picture its source gives,
and, where its protocol can carry them (a MoQ broadcast's catalog), smaller pictures beside it, which the system
decides from what the source can do and nobody configures (none yet: see `docs/shows.md`, Delivery). Its `gatewayId` is a slug or a UUID, and no foreign key: the code checks that it
names a gateway of the organisation (422 `invalid_reference`), and refuses removing a gateway an exposure uses (409
`in_use`). It stays at the gateway it was made at (`immutable` for another: remove it and make one there). Its
publisher, the device that sends it there, is `publisherDeviceId` when pinned, an agent or a browser and never a camera
(422 `invalid_reference`), or (null) whichever the configuration builders choose: an agent on its network. What
it publishes is the stream's source, or `upstreamExposureId`, another exposure of the same stream, so exposures chain:
a camera into MediaMTX on its network, then an agent from there to a relay on the internet. A chain cannot loop (409
`exposure_cycle`), and an exposure another uses as its upstream cannot be deleted (409 `in_use`). The database checks
the other references; `src/topology/exposures.ts` checks the gateway and the chain, after the write, so row-level
security has already refused a principal who may not make it, under a per-stream advisory lock so two concurrent
changes cannot each leave half an inconsistency, and sharing the gateway's row lock so its removal is serialised with
the write.

Readers choose a protocol when they connect (`…/exposures/{exposureId}/connections`), among the gateway's egress
protocols, and say what size they need only to a MoQ player: a protocol by URL (RTSP, WebRTC, HLS) carries the one
picture, at an exposure's MediaMTX path, `{exposureId}/live`; a MoQ broadcast's catalog lists each picture it has by
its size. Publishers connect the same way, by an ingest protocol. A stream read or published by whatever delivers it
(`organisations.streams.connect`, docs/shows.md) is given a MediaMTX gateway only by a protocol it has a server for
now: one its agent registered (`…/gateways/{gatewayId}/endpoints`) or its settings override (`served`,
`src/gateways/provider.ts`), so it is never handed one to be refused `gateway_unavailable`. The operation versions released before renditions
went (`src/topology/renditions.ts`) answer as if every exposure, recorder and preview offered `default` alone, accept
the `renditions` an old client sends, and refuse any other rendition to connect to or record (422
`rendition_not_offered`).

There are no stored configuration revisions: a device's configuration is to be derived from the topology when it asks
for it. Part of it is who reports about each exposure on a gateway whose relays publish stats, conservation.tv
(`selectRelayCoverage`, `src/configuration/plan/helpers.ts`): exactly one agent, the one that delivers it, otherwise
the organisation's oldest active agent, which watches it on the relay, so an exposure a browser publishes straight
there is reported about too (`deviceConfiguration.get` v4's `relays`; docs/shows.md, Health and stats without an
agent).

#### Gateway hostnames and certificates

With `GATEWAY_DOMAIN` set, each MediaMTX gateway an agent runs gets a hostname, `<gateway>.<organisation>.<domain>`,
and a certificate for it (`gateway_certificate`, `src/gateways/certificates.ts`), so readers and publishers on the
network reach it by name over TLS (RTSPS, RTMPS, HTTPS for HLS and WebRTC) and browsers treat it as a secure origin.
The domain is bought for this alone and not shared with the app. The labels come from the gateway's and organisation's
names (letters and digits, lowercase, anything else a hyphen), chosen the first time and kept, so renaming either
changes nothing; a gateway whose plain hostname another already has gets part of its ID in its label. The hostname's A
record, in the domain's Cloudflare zone (`src/gateways/dns.ts`), follows the address the active agent reports its
default route leaves by (`device_address`), so the name moves with the agent. Public DNS, private address: Cloudflare
serves the name and never the traffic.

Certificates come from an ACME authority by DNS-01 (`src/gateways/acme.ts`, a minimal RFC 8555 client over `jose` and
WebCrypto): the challenge token goes in a TXT record the API creates and removes. The private key is generated here,
stored encrypted and hidden from request sessions, and handed only to the agent running the gateway, in its
configuration (`deviceConfiguration.get`, under `mediamtx.tls`), with the chain and the hostname. All of it happens
while the agent asks for its configuration, after the plan's transaction: the first ask with a new gateway, and any ask
within 48 hours of the certificate expiring, waits the tens of seconds the authority takes. A failed attempt is recorded
(`attempted_at`, `error`) and not repeated for ten minutes, so the authority's rate limits hold and the asks between
stay quick; the agent keeps the certificate it had until it expires. Nothing runs in the background.

### Device authentication

Devices sign their requests with their own identity: no other credential exists for them. `requireDevice`
(`src/middleware/device.ts`) verifies an RFC 9421 HTTP Message Signature (`http-message-sig`) by the device's Ed25519
key, with its public ID as `keyid`. The signature must cover `@method`, `@target-uri`, the RFC 9530 `Content-Digest`
(of empty content for a request without a body) and `Content-Type` when present, with `created` and `expires`; it may
be at most a minute old, with five seconds' clock skew. The body must match the signed digest (`httpbis-digest-headers`).
Nothing stops a captured request being sent again within that minute: the window bounds a replay, and a request
carries no secret the TLS it travels over does not already protect. A replay is not always harmless: it can store a
report batch twice, or put back a value a later PUT replaced (an output's control report, an address, an endpoint).
`requirePrincipal` accepts a device's signature, so every operation a device may call can be replayed this way; one
that must not run twice needs its own guard. Every failure is 401 `invalid_signature`, and a
retry needs a fresh signature. Downstream, `useDevice()` is the device and its principal.

### Chat commands

A use of a chat command runs through four processes, set out in `src/chat/decide.ts`. The agent of an output that goes
out to a Twitch channel hears it, and drops it when the viewer is outside the command's audience (`@conservationtv/chat`,
shared with this API) or the command rests until the `restsUntil` it was last told. It tells this API (`trigger`), which
decides, in order: the device is that agent; the command is there and enabled; the viewer is in its audience; its
words name a camera and preset (`src/chat/resolve.ts`); an agent reaches that camera. Steps up to there only read, so a
use that falls at one (`notRun`: `disabled`, `audience`, `unresolved`, `unavailable`) spends nothing of the cooldown.
Only then is the command's turn taken, one conditional `UPDATE` that two uses at once cannot both win (`resting`
otherwise). A `reply` command is said in chat there (`ran`). A camera command is `planned`: a grant for exactly that
move, for the agent to carry to the agent that reaches the camera, and a `receipt`. Nothing is said in chat until the
agent settles the use with the receipt and what came of carrying it out (`settle`: `carried`, `held`, `unreachable`,
`refused`, `failed`); this API then answers in chat, and when the camera didn't move gives the turn back as it was,
unless another use has taken it since, so `triggeredAt` ("last used") is when the command last did something.

A receipt is a JWT (HS256) under a key only this API holds, a subkey of the field key (`signingKey`,
`src/db/encrypted.ts`), for the device that triggered the use, lasting a minute (`src/chat/receipts.ts`); it carries
everything settling needs, so nothing is stored between the two. It is not single-use: settling again within the
minute answers in chat again, though the turn is only ever given back once. Twitch is called outside the transaction.

### Cache

`Cache` (`src/cache/cache.ts`) is a key-value cache for short-lived values, bound per request by the entrypoint and
read with `useEnvironment().cache`: `get` and `put`, with a TTL. The implementation is Workers KV (`src/cache/kv.ts`,
the `CACHE` binding), which raises TTLs to KV's minimum of a minute and is eventually consistent.

The only triggers are umbrella's `authz_immutable`, which refuse request sessions' changes to immutable columns.

Devices report to `POST /reports` without a session: the request is signed by the device's identity (above), and
the body is `{ reports: [...] }`, up to 1000 reports of any kind (`event`, `metric` or `log`) and subject, each with
its own `observedAt`, and at most 1 MiB. Any device may report, and is the reporter of what it sends. Ingestion is
trusted code (`src/reports/ingest.ts`): it refuses malformed reports and those observed more than five minutes ahead,
and stores the batch in the device's organisation. A batch is stored or refused whole, and only for trust or shape.
Nothing deduplicates events and logs: a retried batch, or one replayed within its signature's minute, may be stored
twice. A metric point is keyed by its series and time, so a retried one is skipped. A report's reporter is named in the subject convention below, always
`device:<id>` for the signing device, and like its subject is recorded as given rather than referenced, so reports
stay when their device is deleted, and when their organisation is. Request sessions only
read reports.

A report's `subjectId` names what it is about, and its `reporterId` who sent it, by one convention
(`@conservationtv/reports`, shared with the agent and web app), not by reference: `<kind>:<id>` for a network, device, agent, stream or exposure, such as
`device:0199e8b2-…`, or `external:<name>` for anything outside the topology, such as `external:https://example.org`.
Nothing checks the entity exists, so reports by or about a deleted entity remain. Read them under `/organisations/{id}/subjects/{subjectId}/…`, with the subject
URL-encoded.

### Metrics

A metric report is a point in a series: a metric's `name`, `unit` and `dimensions` about its subject, from the
reporting device, such as `path.ingest.bitrate` in `bits/s` for `{ path: "cam1" }`. Its point is one sample's `value`,
or a `summary` of the interval ending at `observedAt`: the `min`, `max`, `avg` and `last` of `count` samples, so a
reporter that samples often and reports every 15 seconds keeps the dips and spikes in between. Two tables, in
`src/db/schemas/metrics.ts`:

- `metric_series`: one row per series, made the first time a report names it. Two reporters measuring the same thing
  are two series, never summed.
- `metric_point`: the points, keyed by series and time, in a [TimescaleDB](https://docs.timescale.com) hypertable of
  one-day chunks (the `metric_point_hypertable` migration).

`…/metrics` lists a subject's series, so a client picks one by its dimensions, such as one MediaMTX path, and
`…/metrics/{seriesId}?from&to&step` reads that series alone in buckets (`time_bucket`): each bucket's least and greatest
values, the mean weighted by samples, the last value and the count, with the step widened to at most 1000 buckets. A
bucket without points is absent, so gaps are times nothing was reported.

Only TimescaleDB's Apache-licensed features are used, because PlanetScale ships no others: hypertables, `time_bucket`,
`last` and `drop_chunks`, but no continuous aggregates, compression or retention policies. Local Postgres runs the
`-oss` image, which has nothing else. Nothing rolls points up or drops old chunks yet. An agent's series have a point
every 15 seconds while something about them is news and a point a minute while nothing is (the agent's
`ctv_agent_core::cadence`), at most about 173,000 a month, and channels' a point a minute; a read is bucketed to at
most 1000 steps, so a month of one series is still one bounded query. When retention is needed, one scheduled
`select drop_chunks('metric_point', older_than => interval '…')` is enough. On PlanetScale, enable the extension in the
cluster's configuration before migrating.

Not built yet: provisioning an agent or camera with its private key, rotating or revoking a device identity, the
failover from expired agent state, choosing a
publisher for an exposure that pins none (`deviceConfiguration.get` plans only the active agent's MediaMTX gateway and
what is pinned to it), smaller pictures beside an exposure's own (docs/shows.md, Delivery), and sharing across
organisations.

### Health

Health is judged in two kinds of Durable Object, and written to Postgres as `reporter_opinion` (one per reporter) and
`subject_state` (all of them combined) rows, with a `subject_transition` for each change of health or activity, which
`…/state`, `…/states` and `…/transitions` read. Health is `healthy`, `degraded` (working, but not as it should),
`unhealthy` or `unknown` (nothing to judge by); whether a subject still reports at all is its freshness, evaluated
when read against the state's expiry.

- **A reporter's object** (`ReporterHost`, `src/health/reporter-host.ts`), one per reporting device. Ingestion stores
  a batch, then hands it the metric points it stored, and waits for it to judge them before responding; a batch it
  fails to judge is logged, and stays stored. It keeps the last five minutes of its device's points
  (`src/health/windows.ts`) and its last opinion of each subject, so it judges from those rather than reading them
  back from Postgres; the one thing it reads is what the topology expects of each subject (`src/health/contexts.ts`),
  at most every thirty seconds. It stores them a batch to a row (`src/health/reporter-storage.ts`), three rows written
  a batch however large, since its memory doesn't last between batches and its storage bills by the row. An opinion is
  sent on only when it is news (`src/health/judge.ts`): the first, one whose activity, health, any check's health or
  pending change differs from the last sent, or one whose last-sent expiry is half spent. A batch older than an
  opinion is skipped. An object with nothing stored takes what Postgres has of its reporter first.
- **An organisation's object** (`OrganisationHealthHost`, `src/health/organisation-host.ts`), one per organisation,
  through which its opinions reach Postgres, one batch at a time: it writes them, combines each subject's state from
  what Postgres then has (`src/health/combine.ts`), and writes the states and transitions, in one transaction
  (`src/health/states.ts`). It keeps nothing of health itself, only when it next has something to do. Its alarm wakes
  when the next opinion lapses, so a reporter that stops reporting is noticed then, not when someone next reads; a
  subject left with no fresh opinion is not combined again, only noticed. Whenever a state's health or activity
  changes, or a subject goes quiet or comes back, it pokes the organisation's shows beside what it takes in turn, so
  that never holds up reports.

One evaluator per subject kind (`@conservationtv/health`, which agents judge their own metrics with too; a kind that isn't judged by its own reports, such as a
stream, is `null`, and the studio rolls it up from its parts) forms the reporter's opinion in three steps:

1. `context`: what the subject is meant to be doing, from the topology, such as whether a forward is switched on.
2. `evaluate`: a verdict and its findings, from the reporter's metrics, which it reads as it needs them through a
   client scoped to the subject, the reporter and the newest report's time (`src/health/windows.ts`: `over(seconds)`,
   an hour back at most, so each finding says what window it judged). Usually the worst of a few checks (`allOf` of
   `share`, `floor` and `ceiling`), each judging the worst series of its metric, and citing it.
3. `settle`: whether to take the verdict yet (`hysteresis`, by time: worse at once, better after a minute, unless the
   evaluator says otherwise), so a subject doesn't flap.

The opinion keeps its findings (`Ready 62% of the last 2 min`), what it read, since when it has held its health, and a
change it is waiting to take. It holds for its evaluator's `ttl`, three of the slowest report intervals (agents report
every 15 seconds while something is changing and every minute while nothing is, and a channel every minute). The subject's state is the worst of its fresh opinions, with their
findings; with none fresh, it keeps the health it had, and is stale. The thresholds are a first opinion, to be tuned
against what the fleet reports. They are one table, `HEALTH_RULES` (packages/health/src/rules.ts), which the agent
judges what it is about to report by too (packages/schema emits it, and its `ctv-health` crate ports the evaluators),
to know when something is news.

Some checks judge a window's greatest sample rather than its mean, where any of it is the outage: one reconnection of
a show's programme, however brief, holds it unhealthy until the reconnection leaves the two-minute window, and then
for the minute recovery waits, even once it has moved to the offline segment.

## Encrypted columns

`encrypted(purpose, codec)` (`src/db/encrypted.ts`) is a `bytea` column sealed with AES-256-GCM in the application, so
the database and its backups only hold ciphertext. The codec maps plaintext bytes to the column's TypeScript type
(`BytesSchema`, `Utf8Schema`, `json(schema)`, which can nest codecs such as `IsoDatetimeSchema`). Each purpose seals
under its own subkey (HKDF-SHA256 of the field key, the purpose as its info), so a ciphertext copied into another
column fails to open; the purpose must never change, which keeps renamed columns readable. The field key comes from
`FIELD_KEY`, which the config decodes to its 32 bytes (`useEnvironment().variables.FIELD_KEY`), so sealing and opening need
the request's services. `blindIndex(purpose, codec, value)` is a keyed hash for equality lookups on an encrypted value,
kept in a column beside it, under its own subkey. `signingKey(purpose)` is a subkey for signing what only this API
checks, such as a chat command's receipt.

A sealed value is `version ‖ iv ‖ tag ‖ ciphertext`, and the version is always 1: there is one key and no rotation, since
nothing re-seals existing rows yet. The version byte is there so rotation can be added without rewriting stored values.
Rotating would also change every blind index, so those would need recomputing too.

## Contracts, SDK and CLI

```sh
pnpm --filter @conservationtv/studio-api generate             # contracts/openapi.json and operations.json from routes + handler types
pnpm --filter @conservationtv/studio-sdk generate
pnpm --filter @conservationtv/studio-cli generate           # the commands apps/cli mounts at its top level
```

`pnpm snapshot studio-api-v1.0.0` freezes the current bundle under `contracts/snapshots/`, and `check:snapshot`,
`check:release` and `ci:contracts` gate releases, as for gatekeeper. No snapshot has been cut yet, so every contract
is still provisional.
