# Control plane end-to-end tests

The gatekeeper against the published relay images, run with Testcontainers. Docker and OpenSSL 3 must be available,
and ffmpeg (with libx264) for the stats suite's publisher.

```sh
pnpm --filter @conservationtv/controlplane-tests test   # builds fleet, the Worker and SDK first
```

Each file starts Postgres (migrated with gatekeeper's Drizzle migrations) and its relay containers, and runs the
built gatekeeper Worker in Miniflare/workerd through `@conservationtv/gatekeeper/testing`. A host HTTP proxy records relay callouts and forwards them to the Worker. Grants are exchanged through
the generated SDK (`@conservationtv/controlplane-sdk`), and the relays call back into the gatekeeper:

- **moq-relay** (`moq-relay.test.ts`): sessions over the relay's HTTP routes (`/announced`), each admitted or refused
  by gatekeeper's moq-auth callout; two real relays also mesh from gatekeeper's peer list (`MOQ_CLUSTER_API_URL`):
  the first dials the second with a peer token signed for that link, recorded as `relay:<from>`, gatekeeper reads the
  link from the dialer's `/nodes`, and a renewed token is presented in band (`attach`) without redialing. The mesh
  uses fleet's production TOML renderer and a temporary server certificate/CA in place of public ACME.
- **a cluster of three moq-relays** (`moq-cluster.test.ts`): fleet's production TOML, meshed by the peer list, with real MoQ
  clients (upstream's moq CLI at the MoQ generation, `moqdev/moq:0.22.2`, as publishers and viewers over WebTransport) and gatekeeper configured
  with each relay's position and a small capacity, so its budgets are reached in a handful of sessions: nearest
  placement, viewers joining their publisher's relay, spilling to the next nearest, refusal at connect over a hard
  budget, a paused relay passed over as silent and returned to, usage from QUIC end events, and a lowered quota
  closing the newest session at revalidation. `MOQ_TEST_LOGS=1` prints the relays' logs.
- **a relay's stats** (`moq-stats.test.ts`): one relay on fleet's production TOML (`[stats] roots`), a real publisher
  sending H.264 (ffmpeg's test pattern) to a real viewer through it, and gatekeeper's scheduled run reading the node's
  `totals.json` (each tier's counters, the tenant's metered usage, the node's rate) and the live delivery's own view
  (its rates and viewers) over the relay's HTTPS `/fetch`, through the host proxy (`publicRelays`, since the Worker
  trusts no test CA); and a `stats: true` credential reading its organisation's `prefix.json` over MoQ with `moq fetch`.
- **iroh-relay** (`iroh-relay.test.ts`): real iroh endpoints (`@number0/iroh`) homing on the relay, admitted only while
  gatekeeper holds a lease for them.

Containers reach the host as `host.docker.internal` (mapped to `host-gateway` on Linux). moq-relay only accepts
`http://` auth URLs on loopback, so a socat sidecar sharing its network namespace forwards to the gatekeeper. The
MoQ image is pinned in `support/relays.ts`. Iroh uses fleet's digest-pinned `IROH_RELAY_IMAGE`
and `renderIrohRelayToml()`, with TLS/QUIC disabled and the HTTP listener exposed for
local containers. The callback token uses the production `IROH_RELAY_HTTP_BEARER_TOKEN`
environment variable. The test script builds fleet before running the suites.

Peer relays are waited on by their public HTTPS `/health`: moq-relay's internal listener answers only
requests for its own address. A second socat sidecar forwards it, and the host proxy sends gatekeeper's `/nodes` reads
(`MOQ_INTERNAL_URLS`) through it with `Host: 127.0.0.1:9101`, as a stack's tunnel does. The MoQ peer handshake is real server-authenticated TLS, with no client certificate. MoQ relays carry the gatekeeper
relay key in their auth URL built by fleet's `moqAuthUrl()`, so the real relay sends it as HTTP Basic credentials; a
relay with the wrong key is refused. Certificate generation is local and temporary, and all generated files are
removed when the peer test finishes.
