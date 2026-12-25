# Gatekeeper

The conservation.stream control plane: a **relay capability broker** for the MoQ and Iroh relays. Each environment
(local, staging, prod) has its own gatekeeper and relays, and one or more **consumers**, each with its own token and
**namespace**: prod's studio API in prod; staging's, developers' local ones (`local`) and previews (`preview`) in
staging. A consumer authenticates its own users, decides what they may do, and asks for relay credentials on their
behalf. Its MoQ roots are placed beneath its namespace, so consumers sharing the relays can use the same paths. Gatekeeper records each grant and issues:

- a control-plane-signed **moq-relay token**, placed on the nearest MoQ relay with room for it, and/or
- a short-lived **Iroh endpoint lease**, checked by the Iroh relay's access callout.

It also keeps the **session ledger** (every MoQ session the relays admit, from their callbacks), each tenant's
**usage** and **quotas** (a tenant is an organisation, the first segment of a consumer's roots, within its namespace),
and serves an **admin API and UI** under `/admin`, behind Cloudflare Access. The studio owns plans and billing;
gatekeeper owns enforcement and the records; live meters are the relays' `.stats` broadcasts.

It is a Cloudflare Worker (Hono) backed by Postgres through Hyperdrive. Its API is versioned per operation and
publishes an OpenAPI bundle from which the SDK (`../sdk`) and CLI (`../cli`) are generated, following
[perfect-versioned-api](../../../../personal/perfect-versioned-api). The versioning router, contract generation,
release gates and SDK/CLI generators are shared through [`@conservationtv/versioned-api`](../../../packages/versioned-api).

## Endpoints

| Route                         | Audience   | Contract                                                                                  |
| ----------------------------- | ---------- | ----------------------------------------------------------------------------------------- |
| `GET /health`                 | anyone     | `health.get`, versionless                                                                 |
| `POST /grants/exchange`       | consumer   | `grants.exchange` v1 and v2 (`Operation-Version`), with the consumer token                |
| `GET /sessions`               | consumer   | `sessions.list` v1: the namespace's live MoQ sessions                                     |
| `GET /usage`                  | consumer   | `usage.get` v1: bytes and minutes per organisation for a month                            |
| `GET /quotas`                 | consumer   | `quotas.get` v1: the namespace's quotas, with what counts against them                    |
| `PUT /quotas/{organisation}`  | consumer   | `quotas.set` v1                                                                           |
| `/admin/api/*`                | admin      | `admin.*` v1, behind Cloudflare Access: any namespace, consumers, grants, relays          |
| `GET /admin/*`                | admin      | the admin UI (`../admin`), behind Cloudflare Access                                       |
| `GET /operations.json`        | SDK        | the operation manifest: each versioned operation's served versions, read by the handshake |
| `GET /openapi.json`           | SDK/CLI    | the published capability bundle; SDKs older than the manifest handshake here              |
| `POST /relays/moq/admission`  | MoQ relay  | moq-relay `--auth-url`: a moq-auth `Request` in, a `Grant` or 401/403 out                 |
| `POST /relays/iroh/admission` | Iroh relay | iroh-relay `access.http`: `200 true` admits, anything else refuses                        |

Relay-facing routes speak each relay's fixed protocol, so they are hidden from the published contract, SDK and CLI.
Signing keys are never published: the control plane is the only party that verifies its own MoQ tokens.

## Grant exchange

`POST /grants/exchange` requires one of the environment's consumer tokens as `Authorization: Bearer <token>`.
Consumers live in the database (`consumers`), kept by their token's SHA-256 digest, and are set by an administrator
(`admin.consumers.set`; Pulumi does it for each stack's consumers, and `pnpm db:seed` for local development). A
suspended consumer's token is refused. It takes the grant itself as strict JSON (duplicate members and unknown fields
are refused at every level):

```json
{
  "subject": "studio:device:42",
  "requested_capabilities": {
    "moq": { "root": "org/stream", "publish": ["camera"], "subscribe": [] },
    "iroh": { "endpoint_id": "<lowercase hex Ed25519 public key>", "action": "connect" }
  },
  "expires_in": 3600,
  "location": { "latitude": 51.5, "longitude": -0.1 }
}
```

`location` (version 2) is roughly where the credentials' holder is, such as the Cloudflare edge's position for their
request; `moq.kind` (version 2) is what its sessions carry: `publisher`, `viewer` or `monitor` (a brief check, such as
what is announced). Without one, a capability that may publish is a publisher and any other a viewer; stats
capabilities are always weighed as stats.

`subject` is the consumer's own label for who the credentials are for, kept for audit with the consumer's namespace.
Paths are canonical (no empty, `.`, `..`, wildcard or encoded segments), at most one of each capability, and at least
one. The consumer is trusted with its namespace, so the grant is issued as asked: there are no delegation ceilings. The only refusal beyond validation is an endpoint in `DENIED_IROH_ENDPOINTS`. In one transaction, gatekeeper
writes the grant audit record, signs the MoQ token and creates the Iroh lease; a rejection leaves nothing behind.

The MoQ root is relative to the consumer's namespace: gatekeeper signs the token for `<namespace>/<root>` and returns
that as `credentials.moq.root`, the path to dial. A consumer's root has one segment fewer (15) and 33 characters fewer
(223) than a token's, leaving room for the namespace. Iroh leases are not namespaced: an endpoint ID is the endpoint's
own key, and the relay admits it whichever consumer leased it.

Each credential names the relay it is for: `credentials.moq.relay` (dial it, presenting the token; version 2 also
names its `node`) and `credentials.iroh.relay` (bind the endpoint to it, the environment's `IROH_RELAY_URL`), so
consumers configure only gatekeeper. The MoQ relay is placed (below); every Iroh endpoint gets the same relay, where
each finds the others. Credentials are not tied to one relay (every relay asks gatekeeper), so the URL only says where
to connect, and the relay a session dials is the one its load counts against.

The credential lifetime is the lowest of the requested `expires_in`, `MAX_CREDENTIAL_LIFETIME_SECONDS` and 24 hours.

Failures use `{ "error", "error_description" }` with fixed, non-revealing descriptions: 400 `invalid_request` for
malformed requests, 401 `invalid_token` without the consumer token, 403 `invalid_endpoint_id` for a denied endpoint,
403 `quota_exceeded` (version 2) when the organisation is over a quota, 503 `relay_busy` (version 2, with
`Retry-After`) when no relay has room within its hard budget, and 503 `relay_unavailable` when the database is
unavailable, or (version 1, which has no `relay_busy`) when no relay has room. Version 1 does not check quotas at
exchange; its sessions are still checked at connect. Every response is `Cache-Control: no-store`.

## Placement

Each MoQ relay (`MOQ_RELAYS`) has a capacity, the load it carries safely (its machine's port speed), in kbit/s, and two
budgets as fractions of it (`MOQ_BUDGET`, 0.7 and 0.9 by default).

The relays say what they carry. Each node (moq-relay 0.22) publishes its stats as one broadcast, `.stats/node/<node>`,
and every minute the scheduled run reads its `totals.json` over the relay's HTTP `/fetch` route with a token
gatekeeper signs for itself (`src/relays/traffic.ts`). The track is a moq-json snapshot, which `/fetch` streams as the
snapshot then its merge patches without ever going quiet, so the run folds what arrives first and stops about a
second later (`src/relays/snapshot.ts`). It keeps the node's cumulative bytes received and sent over every stats tier,
and the rate between samples. The reader's grant is rooted at the one stats broadcast it asks for, which is what
`/fetch` reads. Per-delivery counters are not read yet, so the broadcasts' last samples age out.

Each session is weighed by what it is expected to carry. A publisher or viewer is weighed by what the relays measured
receiving of the broadcasts at or beneath its path (`src/placement/measured.ts`), a viewer carrying a copy of what its
publisher sends. A path the relays have not carried in the last six hours, and every other kind, is weighed by its
kind's default (`MOQ_SESSION_WEIGHTS`: a publisher 4000 kbit/s, a viewer 1500, a monitor or stats reader 50; sessions
over the relays' one-shot HTTP routes weigh nothing).

A relay's load is what it was last measured receiving and sending, plus the weights of the sessions that connected in
the two minutes before that sample or since, which are not in it yet. A relay with no sample in the last three minutes
(it could not be read, or has only just started carrying anything) carries the weights of its live sessions in the
ledger (still revalidating) instead. Either way the credentials placed on it whose sessions have not connected yet are
added (each holds its weight there for `MOQ_RESERVATION_SECONDS`, and its first session's connect replaces it).
Placements are serialised by an advisory
lock, so two exchanges never take the same headroom. From version 2 the credential also names the other relays, as
`fallbacks`, in the order to try them when the one it is placed on cannot be reached (those not silent first, nearest
first): every relay admits the token, nothing is reserved on a fallback, and a session counts on the relay it dials.
A client that moves stays where it lands until its credential is renewed, rather than going back as soon as the first
relay recovers, which would be a second gap. For each MoQ credential (`src/placement/place.ts`):

1. **Silent relays are passed over**: one whose sessions stopped revalidating (none heard for `MOQ_SILENCE_SECONDS`)
   while nothing else was heard from it. Its next callback makes it healthy again, so when its clients reconnect their
   new credentials land somewhere healthy. So is one the scheduled run could not read the stats of
   (`relay_nodes.unread_since`): that is known within a minute, sessions or none, and lasts until a run reads it
   again. If every relay is silent gatekeeper cannot tell, and places anyway.
2. **A viewer joins its publisher**: on a relay already carrying a publisher of a path its root covers or is covered by,
   nearest first, while that relay stays within its soft budget. A broadcast crosses to another relay once however
   many viewers it has there; each viewer kept with it saves that crossing.
3. **The nearest relay with headroom**: nearest to `location` (or least loaded, without one) that stays within its
   soft budget.
4. **The least loaded anywhere** that stays within its hard budget.
5. **Otherwise refused**, `relay_busy` with `Retry-After: MOQ_BUSY_RETRY_SECONDS`, so existing streams keep their
   headroom rather than everything degrading together.

A relay is within a limit, soft or hard, while the credential keeps its traffic within that budget and its machine is
within its own limits. The scheduled run reads each relay machine's Netdata every minute (`src/relays/machines.ts`):
the share of its CPU in use, averaged over that minute, and the share of its memory in use, not counting what the
kernel caches. Each has a soft and a hard limit (`MOQ_RESOURCE_LIMITS`: CPU 0.7 and 0.9, memory 0.8 and 0.9 by
default), and a machine over one counts as its relay over the budget of the same name, whatever traffic it carries.
A machine with no reading in the last three minutes, or none at all, is held to its budget alone.

At a relay's `connect` callback, a session that would take that relay over its hard budget is refused too, wherever
its credential was placed, and so is one for a relay whose machine is over a hard limit. A revalidation is never refused for a budget: placement protects the sessions already
running. Live sessions cannot be moved off a busy relay (that needs a relay of our own), only drained with the whole
relay.

## Session ledger, usage and quotas

Every MoQ session the relays admit is a row of `moq_sessions`, keyed by the relay's node and its session ID: written
at `connect` (with its grant, tenant, subject, path, kind and weight), kept fresh by each revalidation, and closed by
`end`, which reports the session's reason, duration and bytes (only over QUIC; other transports report none). The
ended session's bytes and duration are added to its tenant's `usage` for the month. Peer sessions are recorded without
a tenant: their revalidations are each relay's heartbeat. A refused session is not recorded. Only the relay's `end`
ends a session: one that stops revalidating is simply not live (`isLive`: not ended, and revalidated within
`MOQ_SILENCE_SECONDS`), which every decision works out when it is made, so a session that comes back is live again. A
relay is silent while it has not called back within that window and has a session it never ended that was still
revalidating when it last did; it is heard again at its next callback. The `end` of gatekeeper's own stats read is
not recorded: a scheduled run that reads and records a relay's stats counts as hearing from it instead, which is all
that is heard from a relay with no sessions. So that rests on the run recording every minute; the default window of
150 seconds covers two missed runs.

A session may outlive the grant it connected with: a client renews in band (moq-lite-07 AUTH), and each credential it
attaches is a row of `moq_session_credentials` (node, session ID and the relay's `auth` ID), with its own grant,
revalidations and end. Its revalidations keep the session fresh too. An attachment adds no weight and releases its
grant's reservation; the session's own `end` closes whatever is still attached. Each grant belongs to a
chain of renewals, its `lineage` (its own ID for a first grant): revoking any grant revokes its whole chain, and a
reservation whose chain already has a session running does not count against its relay.

A tenant's `quotas` are its concurrent publisher and viewer sessions (monitors and stats readers are not counted) and
its bytes in a calendar month (UTC): what ended sessions reported, plus what live ones are estimated to have moved
(their weight over the time since they connected), since bytes come only at the end. Gatekeeper enforces them at
exchange (version 2), at connect, and every revalidation: a session over a lowered session limit is closed, newest
first, and once a month's bytes are over, only monitors and stats readers are admitted. The relay can only close a
live session, not narrow it: a narrower grant ends it. A chain of grants holds one place for the shape of a dual-homed
holder mid-handoff: its links to two relays (the second, its standby, weighed at nothing), and on each at most one
session draining beside its live one. A link to a third relay, or a third concurrent session on one, counts (and
weighs) as a session of its own.

`sessions.list`, `usage.get`, `quotas.get` and `quotas.set` give a consumer these records for its own namespace; the
`admin.*` operations give them for any. Usage suits billing totals rather than live meters, which are the relays'
`.stats` broadcasts, read with a stats capability. Sessions carry no stats tier yet, so they count in the relay's
default one; the relays' own peering is a tier of its own (`cluster`).

## Admin API and UI

`/admin/api/*` (`admin.identity.get`, `admin.consumers.{list,set,update,delete}`, `admin.grants.{list,revoke,
revokeMatching}`, `admin.sessions.list`, `admin.usage.get`, `admin.quotas.{list,set,delete}`, `admin.relays.{list,drain}`, `admin.iroh.list`)
and the admin UI at `/admin/` (`../admin`, built into the Worker's static assets by `pnpm build` and `pnpm upload`)
are behind a Cloudflare Access application on `<gatekeeperDomain>/admin`. Gatekeeper verifies the Access JWT itself
(the `Cf-Access-Jwt-Assertion` header, or the `CF_Authorization` cookie): signed by the team's keys
(`ACCESS_TEAM_DOMAIN/cdn-cgi/access/certs`), issued by the team, for the application's audience (`ACCESS_AUD`). A
person is identified by their email; a service token (Pulumi, CI, the CLI) by its client ID. Revocations, quotas and
consumers record who changed them.

Locally there is no Access: `ADMIN_DEV_IDENTITY` (`developer@localhost`, declared only when no stack is given) acts
for every admin request. The configuration refuses it alongside Access, so a deployed version never has it. With
neither, every admin request is refused.

### MoQ tokens

Signed with the control plane's own ES256 key (`kid` = the active key). Tokens carry only `root`, `publish`,
`subscribe`, `iat`, `exp` and `jti` (the grant ID), the claim set moq tooling understands. Each requested path
authorises its subtree (`camera` → `camera/**`); the empty path authorises the whole root (`**`). Grants answered to
the relays spell the same subtrees as 0.22 prefixes (`camera`, and `''` for everything). `sub` is
deliberately omitted because older moq-token releases read it as the subscribe list.

moq-relay 0.22 asks gatekeeper about each session. Relay callbacks authenticate with a shared relay key,
`MOQ_RELAY_TOKEN`. moq-relay has no header setting for its auth callout, so the key is userinfo in its auth URL
(`https://moq-relay:<key>@<gatekeeper>/relays/moq/admission`), which the relay sends as HTTP Basic credentials.
Gatekeeper compares the Basic password with the fixed-length digest comparison and ignores the username. The
callback's `node` is the relay's `[stats] node`, which the ledger records and a peer token must name. Requests are read with `@moq/auth`'s `RequestSchema`;
one that is not a moq-auth request gets 400. Invalid callback authentication gets 401, and an accepted `end` event
gets 204. A refused session gets 403 with moq-auth's `{ "reason" }`, which tells the client what to do: `expired`
(renew and retry), `malformed` (no or unreadable token: a bug), `forbidden` (revoked, forged or out of scope: not with
this token) or `refused` (over a quota, a hard budget or a machine limit: later or elsewhere).

A credential attached to a live session in band (`attach`, and that credential's `revalidate` and `end`, all carrying
`auth`) is read from the request's `token` alone: `query` still holds the session's first `?jwt=`. It must be for the
session's tenant and path and in the session's chain of grants, or for the same subject of the same consumer, so a
holder may renew its own credential but never graft on another's. It is checked against quotas as the session it
joins (never the hard budget), and its `end` ends only it. A cluster peer renewing in band gets the same peer grant,
from a peer token for the same link only.

For consumer sessions, the client's token comes from `?jwt=` or a type 0 SETUP token (both only if they agree).
Gatekeeper verifies the ES256 signature and recorded grant, checks revocation, and scopes permissions to the dialed
path, then checks the tenant's quotas and (at connect) the relay's hard budget. Grants expire with the token and
revalidate every `MOQ_REVALIDATE_SECONDS` (60). A consumer token never receives a `link`.

### The mesh: peer lists and peer tokens

Each relay fetches the peers it dials from gatekeeper, `GET /relays/moq/peers?node=<node>` (its `[cluster.api] url`,
which fleet passes as `MOQ_CLUSTER_API_URL` beside `MOQ_AUTH_URL`, carrying the relay key as userinfo the same way),
and reconciles its links with the list as its `Cache-Control` (`private, max-age=60`) says. moq-relay appends its own
`cluster.node` URL as a further `node` parameter; gatekeeper takes the first `node` that names a configured relay, by
node name or URL. A relay dials every configured relay after it in name order, so each pair has one link and the last
relay dials nobody; a relay gatekeeper does not know gets an empty list and runs alone. Adding a relay changes the
lists, never another relay's files.

```json
[{ "url": "https://moq.ams.example/", "cost": 4, "token": "<peer JWT>" }]
```

A link costs about one per 100 km between its relays (never less than one), or 1000 to or from a relay being drained
(`admin.relays.drain`), so routes through it lose to any other.

Each link's `token` is a peer JWT gatekeeper signs with the MoQ keyring: `{ use: "peer", from, to, iat, exp, jti }`,
valid for an hour. The dialer presents it to its peer, whose callout passes it to gatekeeper opaque. It admits only
`from` on `to`, for a root peer session (WebTransport for an `https://` peer URL, raw QUIC for `moql://`, or
WebSocket), while both are configured relays, with `{ publish: [""], subscribe: [""], tier: "cluster", link: "peer" }`
expiring with the token. The ledger records the session with `subject = relay:<from>`. The token is kept in
`relay_links` and handed out again until less than 20 minutes of it remain, then replaced; the relay presents the
new one in band (`attach`, which must be for the same link) and the old one lapses. A link therefore outlives
gatekeeper being unreachable for at most the rest of its token's hour. There is no shared cluster secret.

```toml
[connect]
version = ["moq-lite-07"]
bind = "[::]:0"

[cluster]
node = "https://relay-1.example.com/"
tier = "cluster"
```

The auth and peer-list URLs are not in `relay.toml`: fleet passes them in the environment from the `0600` compose
file, because they carry the relay key. Peer connections use normal server-authenticated TLS with public ACME
certificates. No client certificates are used anywhere, and client certificate facts in a session's JSON grant
nothing.

The scheduled run reads each relay's internal `GET /nodes` (the links it dials and their live connections), through
the machine's Cloudflare Tunnel as the `VPC_MOQ_<n>` binding (`127.0.0.1:9101`), and records each link's
`connected`, `last_connected_at` and `observed_at` in `relay_links`. In a cluster of more than one, a relay whose
links (those it dials and those dialed to it) were all observed in the last few minutes and none connected is
`isolated`: placement passes over it as if silent, though it still admits sessions. A link to a silent relay is left
out, so a relay that survives its only peer is not isolated; and when every relay is down, one that still answers,
though cut off, is placed on (and fallen back to) ahead of a silent one. `admin.relays.list` lists each
relay's links and whether it is isolated or draining.

Deploy gatekeeper with the secret `MOQ_RELAY_TOKEN` (the relay key) before starting relays. It rotates by replacing
it, updating the Worker binding and rolling the relays. Iroh's bearer-authenticated callback is unchanged.

### Iroh leases

Point the relay at the callout:

```toml
access.http.url = "https://<gatekeeper>/relays/iroh/admission"
access.http.bearer_token = "<IROH_RELAY_TOKEN>"
```

Fleet's `IrohRelayWorkload` takes `admissionUrl` pointing to this endpoint and
`admissionToken` matching `IROH_RELAY_TOKEN`. It supplies the token through
`IROH_RELAY_HTTP_BEARER_TOKEN`, which iroh-relay uses for the callback's Authorization
header. The default relay image is pinned to v1.3.0 and its multi-platform digest.

An endpoint is admitted while it holds an active, unexpired lease. The lease's grant must not be revoked, and the
endpoint must not be in `DENIED_IROH_ENDPOINTS`.
Iroh v1.3.0 performs this check on connection; expiry and revocation prevent subsequent
connections but do not terminate an already admitted connection. Both
`X-Iroh-Endpoint-Id` and the deprecated `X-Iroh-NodeId` are accepted; iroh-relay v1.3.0 still sends only the latter.

### The Iroh relay in use

Iroh relays are independent: two endpoints find each other only on the same one. So every lease names the same URL,
`IROH_RELAY_URL`, whose hostname resolves to one relay at a time, the one in use; the others (`IROH_RELAYS`) stand by.
The first listed is in use until another takes over (`iroh_active_relay`, `src/relays/iroh-active.ts`).

The scheduled run asks the relay in use whether it answers. When it has not, twice five seconds apart, the hostname's
A record is rewritten to the first other relay that does answer, and that one is in use from then on. An endpoint
whose relay connection dropped resolves the name again as it retries, and lands on the new relay by itself: about two
minutes at worst, the run's minute and the record's 60 second TTL.

Nothing moves back when the first relay recovers. Endpoints stay connected to the relay they are on, so pointing the
name elsewhere would put new endpoints apart from them. For the same reason only the relay in use admits endpoints:
each relay names itself on its callout (`?node=<node>`), and one standing by is answered `false`, so an endpoint that
reaches it by an old address is refused and retries. To move back by hand, stop the relay in use: the next run moves
the name to the first that answers.

A run that finds the relay in use answering also checks the record points at it, and corrects it where it does not:
the stack sets the record once and then leaves it, so reordering or removing sites would otherwise strand the name.

### Reading the machines

Neither a machine's Netdata nor its Iroh relay's metrics listens to the internet. Each relay machine runs a Cloudflare
Tunnel, and the stack makes two VPC services on it: Netdata on the machine's loopback, port 19999, and the Iroh
relay's metrics on 9090. Gatekeeper has a VPC service binding to each (`VPC_NETDATA_<n>`, `VPC_IROH_<n>`), named to it
by machine in `MACHINE_SERVICES`, and can reach nothing else on the machine through them.

Every minute the scheduled run reads both (`src/relays/machines.ts`) and keeps the latest in `relay_machines`: the
machine's CPU, memory and load, and the Iroh relay's connected endpoints (those it has accepted, less those that have
left) and what it carried since the reading before. The two are read apart, and one that cannot be read keeps what
it last read: readings older than three minutes are not used. The admin UI shows the machine beside each relay, and
the Iroh relays on a page of their own (`admin.iroh.list`): the one in use, since when, and those standing by.

## Configuration

All bindings are declared by `config` in `src/env/config.ts` (ArkEnv over `process.env`) and parsed on the first
request in each isolate; an invalid one fails every request rather than falling back to a default. Apply changes
through a deployment/restart. Revocation options are:

- replace or suspend a consumer (`admin.consumers.set` or `update`), which stops its new exchanges (issued credentials
  last until they expire or are revoked);
- add an endpoint to `DENIED_IROH_ENDPOINTS`;
- revoke a grant, or every grant of a subject or organisation (`admin.grants.revoke`, `revokeMatching`, or the admin
  UI), which immediately stops Iroh admission for those grants' leases and closes their MoQ sessions at their next
  revalidation.

| Binding                             | Kind              | Purpose                                                                |
| ----------------------------------- | ----------------- | ---------------------------------------------------------------------- |
| `DENIED_IROH_ENDPOINTS`             | text (JSON array) | Denied endpoint IDs; `[]` by default                                   |
| `HYPERDRIVE`                        | Hyperdrive        | PlanetScale Postgres, uncached; ID from the controlplane stack         |
| `MOQ_SIGNING_KEYS`                  | secret            | `{ active_kid, keys: [private ES256 JWK…] }`                           |
| `IROH_RELAY_TOKEN`                  | secret            | shared with the Iroh relay's `access.http.bearer_token`                |
| `MOQ_RELAY_TOKEN`                   | secret            | Pulumi-generated key MoQ relays present on admission callbacks         |
| `MAX_CREDENTIAL_LIFETIME_SECONDS`   | text              | environment ceiling on credential lifetimes                            |
| `MOQ_RELAYS`                        | text (JSON array) | `{ node, url, latitude, longitude, capacity_kbps }` per relay          |
| `MOQ_BUDGET`                        | text (JSON)       | `{ soft, hard }` fractions of capacity; 0.7 and 0.9                    |
| `MOQ_RESOURCE_LIMITS`               | text (JSON)       | `{ cpu, memory }`, each `{ soft, hard }` fractions of the machine      |
| `MACHINE_SERVICES`                  | text (JSON array) | each machine's `node`, and its `netdata`, `iroh` and `moq` bindings    |
| `VPC_NETDATA_<n>`, `VPC_IROH_<n>`   | VPC service       | a machine's Netdata, and its Iroh relay's metrics; from the stack      |
| `VPC_MOQ_<n>`                       | VPC service       | a machine's MoQ relay internal listener (`/nodes`); from the stack     |
| `MOQ_INTERNAL_URLS`                 | text (JSON array) | `{ node, url }` of relays' internal listeners without a binding; tests |
| `MOQ_SESSION_WEIGHTS`               | text (JSON)       | kbit/s per `publisher`, `viewer`, `monitor`, `stats`                   |
| `MOQ_REVALIDATE_SECONDS`            | text              | relays' revalidation cadence; 60                                       |
| `MOQ_SILENCE_SECONDS`               | text              | without a revalidation, a session no longer counts; 150                |
| `MOQ_RESERVATION_SECONDS`           | text              | how long a placed credential holds its weight; 30                      |
| `MOQ_BUSY_RETRY_SECONDS`            | text              | `relay_busy`'s `Retry-After`; 15                                       |
| `ACCESS_TEAM_DOMAIN`, `ACCESS_AUD`  | text              | the Access team and admin application; from the stack                  |
| `ADMIN_DEV_IDENTITY`                | text              | local development only, refused alongside Access                       |
| `ASSETS`                            | static assets     | the admin UI                                                           |
| `IROH_RELAY_URL`                    | text              | the Iroh relay leases name; from the controlplane stack                |
| `IROH_RELAYS`                       | text (JSON array) | every relay behind that URL: `node`, `url`, `address`; `[]`            |
| `IROH_DNS_ZONE_ID`, `IROH_DNS_NAME` | text              | the A record that URL's hostname resolves by                           |
| `CLOUDFLARE_DNS_TOKEN`              | secret            | may edit that zone's DNS records; without it nothing moves             |

Each controlplane Pulumi stack (`staging`, `prod`) owns its Worker, Hyperdrive config and every secret, including the
signing keys, the consumer tokens (`pulumi stack output gatekeeperConsumerTokens --show-secrets`), which it applies
through the admin API, and the admin service token (`gatekeeperAdminServiceToken`).
`pnpm upload` uploads a version without deploying it; the Hyperdrive ID and relay URLs come from that stack's outputs, passed as
`STACK_OUTPUT_JSON`. CI releases it on pushes to `main`, as described in the
[controlplane README](../infrastructure/README.md#release-gatekeeper), which also covers key rotation.

A cron trigger (every minute) samples each relay's machine, links and traffic, keeps the Iroh relays' name on one that
answers, and purges leases that expired over a day ago. It writes observations and collects garbage only: no decision
waits on it to write a conclusion. Grant audit records, sessions and usage are kept.

## Develop

The local environment runs everything on this machine: Postgres and both relays in docker compose, gatekeeper's dev
server on the host, which the relays call back to through `host.docker.internal:6422`.

```sh
pnpm install
pnpm --filter @conservationtv/gatekeeper local:up     # Postgres on :5433, iroh-relay on :3340, moq-relay on :4433/:4443
pnpm --filter @conservationtv/gatekeeper db:migrate
pnpm --filter @conservationtv/gatekeeper db:seed     # the local consumer, local-consumer-token
cp .dev.vars.example .dev.vars                       # then generate MOQ_SIGNING_KEYS as it describes
pnpm --filter @conservationtv/gatekeeper dev         # http://localhost:6422
pnpm --filter @conservationtv/gatekeeper test        # builds Worker, then tests in workerd; needs Docker
```

The admin UI's own dev server (`pnpm --filter @conservationtv/controlplane-admin dev`, http://localhost:6424/admin/)
proxies the admin API to this one; `pnpm build` serves the built UI at http://localhost:6422/admin/ too. Locally every
admin request acts as `developer@localhost`.

The local tokens are fixed in `.dev.vars.example`, `scripts/seed-local.ts` (one consumer, `local`), the compose file and the studio API's `.dev.vars.example`, so the
studio API leases endpoints on the local iroh-relay with `pnpm dev` (see its README). iroh-relay runs in `--dev` mode over plain HTTP. moq-relay generates a
certificate for `localhost` and publishes its hash at `http://localhost:4443/certificate.sha256`, for WebTransport's
`serverCertificateHashes`. `pnpm db:up` starts Postgres alone; `pnpm local:down` stops everything.

To use staging's relays from a local studio API instead, run its `pnpm dev:staging`; no local gatekeeper is involved.

Tests run the production `cf build` output in Miniflare/workerd, including `src/index.ts`, its configuration
validation, signing-key loading and per-request database connections. Node/Vitest uses ordinary HTTP requests to the
Worker's local server. Relay tests additionally use Miniflare's trusted `cf` metadata injection to model the
Cloudflare edge; there is no application auth bypass or trusted-header fallback. Postgres is real: Vitest's global
setup (`test/support/database.ts`) starts a `postgres:18-alpine` container with Testcontainers for the run and
migrates it, or uses `DATABASE_URL` when set (such as `pnpm db:up`'s). Testcontainers is pointed at the Docker the
`docker` CLI's current context uses (OrbStack, Colima, Docker Desktop). No application services or Worker clock are replaced. Each case starts a fresh Worker and
clears the shared database, so files run serially. Each suite explicitly owns and closes its Worker and database;
configuration changes use `worker.restart(bindings)`. For a focused run, build first, then use `pnpm exec vitest run <file>`.

Expiry cases issue short-lived credentials and observe admission until expiry, rather than advancing the Worker's
clock.

End-to-end tests against real relay images live in [`../tests`](../tests). They use the same built-Worker harness
through `@conservationtv/gatekeeper/testing`, with isolated Postgres containers and the generated SDK.

Schema changes: edit `src/db/schema.ts`, then `pnpm db:generate` and commit the migration in `drizzle/`.

Request handling reads its dependencies through `useEnvironment()`, a `createStore` from `@conservationtv/store`
(AsyncLocalStorage, `src/env/env.ts`): the deployment's `variables` and the clients built from them. Only the
production Worker entrypoint creates it, through `createEnvironment` (`src/env/config.ts`), whose `services`
initialises every client that uses some configuration.

## Contracts, SDK and CLI

```sh
pnpm --filter @conservationtv/gatekeeper generate             # contracts/openapi.json and operations.json from routes + handler types
pnpm --filter @conservationtv/controlplane-sdk generate
pnpm --filter @conservationtv/controlplane-cli generate
GATEKEEPER_URL=http://localhost:6422 GATEKEEPER_TOKEN=local-consumer-token pnpm --filter @conservationtv/controlplane-cli \
  cli grants exchange v2 --subject cli:me --requested_capabilities '{"iroh":{"endpoint_id":"<id>","action":"connect"}}' \
  --expires_in 300
GATEKEEPER_URL=https://<gatekeeperDomain> GATEKEEPER_ACCESS_CLIENT_ID=… GATEKEEPER_ACCESS_CLIENT_SECRET=… \
  pnpm --filter @conservationtv/controlplane-cli cli admin relays list v1     # the admin service token's, from the stack
```

Every API in the repository releases together under one version, `vX.Y.Z` (`pnpm release:prepare` at the root, then a
GitHub release; see tools/release). A release that changes the gatekeeper's contracts freezes its bundle as
`contracts/snapshots/vX.Y.Z.json`, and `check:snapshot`, `check:release` and `ci:contracts` gate releases. These scripts
are the shared `api-contracts` command reading `contracts.config.ts`. v1.0.0 is the first release.

Toolchain note: every package type-checks with TypeScript 7 (the workspace catalog). Response inference and Hey API
need the TypeScript compiler API, which TypeScript 7 does not ship: the shared package imports TypeScript 6 as
`typescript-api`, and `.pnpmfile.cjs` gives Hey API (and Pulumi) a TypeScript 6 of their own.
