# TEMPORARY: signals, gateways and the plan

> Working document for the redesign pass (2026-12-04). It replaces `gateways.md`, `outputs.md`, `show-topology.md`,
> `obs-agent.md` and the Delivery, Going live, Health and Reads sections of `shows.md`, which described five
> overlapping generations of the same ideas. Their full text is in git at `2f3f195a` (the local preview of main plus
> the eight open PRs). Delete this file once the redesign is built and its permanent documentation is written.
>
> Nothing here is built. Part 1 is what exists; part 2 is why it hurts; part 3 is the proposed pattern; part 4 is the
> order of work; part 5 is what needs deciding.

## 1. What exists today

### The nouns, as stored

| Stored thing                    | Means                                                                                                    | Notes                                                                                                                                                                                 |
| ------------------------------- | -------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `stream`                        | A lasting feed. `source_device_id` set: a camera's. Null: "pushed" (a phone, PC, OBS, encoder).          | Pushed has no column of its own; it is re-derived as `source === null` in five files.                                                                                                 |
| `exposure`                      | A stream at a gateway.                                                                                   | Plays four roles, told apart only by null patterns: a camera's delivery, a pushed ingest, an onward copy, a relay's one slot. No uniqueness per stream and gateway.                   |
| `gateway`                       | A place streams are held. Kinds: built-in `conservationtv` (code only, no row), `mediamtx`, `irlrelays`. | `exposure.gateway_id` is text mixing slugs and UUIDs, no foreign key. Capability is spread over `kind`, eleven provider flags, `settings`, `credentials`, endpoints and certificates. |
| `gateway_endpoint`              | "Protocol X of this gateway listens at this URL", leased by the agent that runs it.                      |                                                                                                                                                                                       |
| `stream_key`, `personal_stream` | A pushed stream's one encoder secret; a member's phone or computer stream.                               |                                                                                                                                                                                       |
| `output` (+ `output_device`)    | One OBS on one agent, and what goes out from it.                                                         |                                                                                                                                                                                       |
| `output_preview`                | The programme at a gateway.                                                                              | An exposure in all but table: same providers, same ID namespace, a mirrored `connect` with the same three versions.                                                                   |
| `output_forward` (+ `channel`)  | The programme sent to a channel (Twitch, an RTMP destination). One output per channel at a time.         | A third "media sent to a place by a protocol", with its own credential read (`channels.ingest`).                                                                                      |
| `recorder`, `output_recorder`   | A recording of an exposure; of a programme.                                                              | Nothing acts on stream recorders.                                                                                                                                                     |
| `show`, `show_stream`           | What is on screen: lineup, slots, takeover, mix.                                                         | Not part of this problem, apart from "which streams can be added" and "which can an output reach".                                                                                    |

### The decisions, and where each is made

Every row below is a planning decision. None is stored, and no two share code.

| Decision                                                           | Made by                                                | Where                                                                                                                                                                                                                 | Pure?                                                         | Tested?                     |
| ------------------------------------------------------------------ | ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- | --------------------------- |
| Which deliveries a new stream gets, fed by what, published by whom | The **browser**                                        | `web/src/components/streams/new-stream-plan.ts` (a hand mirror of the API's planner), then N non-atomic `exposures.create` calls                                                                                      | Yes                                                           | No                          |
| Where a pushed stream lands, and its onward copy                   | The API, as a side effect of asking for a credential   | `chooseIngest` + `ensureChain` (`gateways/publish.ts`), reached from `streams.connect` publish and from `encoder.ensure`                                                                                              | Half                                                          | Half                        |
| Which agent serves or publishes each exposure                      | The API, per agent poll                                | `delivered()` SQL predicate and `planActiveAgent` (`configuration/plan`), again in `publishes()` (`gateways/connect.ts`), again in `selectRelayCoverage`                                                              | No (reads the database, the environment, MediaMTX path names) | No                          |
| Which agent observes a delivery nobody of ours publishes           | The API                                                | `selectRelayCoverage`                                                                                                                                                                                                 | No                                                            | No                          |
| Which delivery a reader reads                                      | The API, at each read                                  | `chooseDelivery` (`gateways/delivery.ts`), with health and liveness fetched around it                                                                                                                                 | Yes                                                           | Yes                         |
| Whether a show's output can reach a stream                         | The API                                                | `shows/reach.ts` (reuses `reachable`, ignores protocols)                                                                                                                                                              | Yes                                                           | Yes                         |
| Which protocol a hop uses                                          | Negotiated at credential time, per hop, per agent poll | `negotiate` (`gateways/provider.ts`); the preference lists live on the **agent** (`PUBLISH_PROTOCOLS`, `PULLED_PROTOCOLS`), which also re-validates the answer in three places and retries with a plain-protocol list | Yes / no                                                      | No                          |
| How a hop is actually run                                          | The agent                                              | Six separate "read a local path, send it elsewhere" implementations (two MediaMTX hooks, an agent-run CLI, two MediaMTX forwards, a private pulling MediaMTX), with four credential-renewal schemes                   | No                                                            | No (the agent has no tests) |
| Whether something is "live"                                        | Three ways                                             | `streams.live.list` (ask the gateway), `subject_state` (agent reports judged over 120 s), the web's `isFed` (has a source)                                                                                            | —                                                             | Partly                      |
| What a gateway can do                                              | Scattered                                              | Provider flags in the API; literal protocol lists and five `isRelayGateway` filters in the web app                                                                                                                    | —                                                             | No                          |

### How a signal moves today

```
camera ──pull──▶ site gateway (agent's MediaMTX) ──moq──▶ conservation.tv ──▶ browsers
                        │                                        │
                        └────────── rtsp(s)/rtmp(s) ─────────────┴──▶ output agent ──▶ OBS input
phone/PC ──moq──────────────────────────────────────────▶ conservation.tv
encoder ──rtmp(s)/whip──▶ site gateway ──moq (onward)───▶ conservation.tv
backpack ──srt/srtla/rist/rtmp──▶ IRLrelays relay ──srt/rtmp──▶ output agent ──▶ OBS input
OBS ──▶ programme ──▶ preview at a gateway (moq, or pushed by URL) ──▶ browsers
                  └─▶ channel (rtmp) ──▶ Twitch
```

Every arrow is the same thing: one party moving one signal from one place to another by one protocol, admitted by one
credential, observed by someone. The code has a different name, table, operation and agent mechanism for nearly every
arrow.

## 2. Why it hurts

What the backpack evening showed, each traced to its cause:

| What happened                                                                                             | Cause                                                                                                                                         |
| --------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| The relay's publish details live in an "Encoder" section, not with the stream's other connection details. | Publishing in is not modelled as a hop. `encoder.ensure` is a credential read that also creates deliveries.                                   |
| A relay delivery cannot be added from "Add delivery", only as a side effect of opening encoder settings.  | Deliveries are created by four routes (the browser's plan, `exposures.create`, `streams.connect`, `encoder.ensure`), each with its own rules. |
| The stream could not be added to a show, with no reason given.                                            | "Published" is one of three notions of live, and nothing explains which fact is missing.                                                      |
| The browser tile says "Loading" for ever.                                                                 | Whether a reader can play a delivery (browser + SRT-only relay: never) is known to no one before the read fails.                              |
| OBS shows black and the studio says the stream is healthy.                                                | A read is not a planned hop, so nothing observes it or reports its failure against anything.                                                  |
| The stream page says "publisher chosen by the system" and never who, by what protocol, or why not.        | The plan exists only as each agent's private configuration. There is nothing to show.                                                         |

Structural causes:

1. **No plan.** Who carries what, where, by what, is recomputed in six places from the rows, each with its own rule.
   The agent's configuration is the nearest thing to a plan, and it is per agent, entangled with database reads and
   MediaMTX naming, untested, and invisible to the studio.
2. **One idea, many names.** A delivery is `exposure`, `output_preview` and `output_forward`. "Relay" means a MoQ
   server, the agent's OBS-input process and a hosted SRT service. "Forward", "push", "ingest", "publisher",
   "preview" and "output" each mean two to four things.
3. **Rows made as side effects.** Asking for a credential creates deliveries. So the topology a person sees is not
   only what they made, and "ensure" operations hide four steps.
4. **Rules mirrored, not shared.** The web app re-implements the planner, loop avoidance, relay exclusions and
   protocol lists. The agent re-implements protocol preference and validation.
5. **Implementation names in the API.** `mediamtx.paths`, `obs`, `runOnDemand`, `_forward/<id>`, `mediamtxPath`,
   `mediamtx_permissions` appear in the API's plan, contracts and tokens, so the API cannot describe a hop without
   describing MediaMTX.

## 3. The proposed pattern

### Six concepts

| Concept        | Is                                                                                                                                                                                                         | Replaces                                                                                                         |
| -------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------- |
| **Signal**     | A live picture with sound that has an identity: a **stream** or an output's **programme**. Its **origin** is a camera (pulled), a publisher (pushed by a person's device or encoder) or an output (mixed). | `stream`; the programme as a special case; "pushed" as a null                                                    |
| **Gateway**    | A place a signal is held, to be read or handed on. Described by data, not by kind checks (below). A channel is a gateway that accepts and offers nothing to read.                                          | `gateway` kinds, built-ins, `channel` as a destination                                                           |
| **Delivery**   | A signal at a gateway. One table, one set of operations. Stored: the signal, the gateway, what feeds it (the origin or another delivery), an optional pinned carrier, whether it is on.                    | `exposure`, `output_preview`, `output_forward`, the "encoder", ingest, onward hop                                |
| **Leg**        | One movement of a signal, derived and never stored: from (origin or delivery) to (delivery or reader), by a **carrier**, over a **protocol**, admitted by a credential, watched by an **observer**.        | paths, publishers, forwards, previews, watched, pages, inputs, pulls                                             |
| **Plan**       | Every leg of an organisation, with a reason wherever one cannot run. A pure function of the topology.                                                                                                      | `planActiveAgent`, `delivered`, `selectRelayCoverage`, `new-stream-plan.ts`, `ensureChain`, `reach.ts`           |
| **Connection** | The address and credential for one end of one leg, given to the leg's carrier or reader.                                                                                                                   | `exposures.connect`, `previews.connect`, `streams.connect`, `stats.connect`, `channels.ingest`, `encoder.ensure` |

A **carrier** is whoever moves a leg: an agent, a browser, or an **external** party we give details to and do not
control (an encoder, a backpack, OBS on someone's laptop).

### A gateway is its description

A kind's provider declares one record. Nothing outside the provider asks what kind a gateway is.

| Field      | Values                                                | conservation.tv | Site gateway                                     | IRLrelays relay        | Twitch channel |
| ---------- | ----------------------------------------------------- | --------------- | ------------------------------------------------ | ---------------------- | -------------- |
| `accepts`  | protocols in                                          | moq             | rtsp(s), rtmp(s), webrtc, srt (those registered) | srt, srtla, rtmp       | rtmps          |
| `offers`   | protocols out                                         | moq             | rtsp(s), rtmp(s), hls, webrtc                    | srt or rtmp(s), paired | none           |
| `capacity` | `many`, `one`                                         | many            | many                                             | one                    | one            |
| `host`     | `platform`, `agent`, `hosted`                         | platform        | agent                                            | hosted                 | hosted         |
| `reach`    | `internet`, a network                                 | internet        | its network                                      | internet               | internet       |
| `admits`   | `token`, `streamKey`, `ownAddress`                    | token           | token, streamKey                                 | ownAddress             | ownAddress     |
| `observed` | `hostAgent`, `stats`, `statsPage`, `platform`, `none` | stats           | hostAgent                                        | statsPage or none      | platform       |

Setup that is truly a kind's own (IRLrelays' dashboard fields, Twitch's OAuth, MediaMTX's URL overrides, TLS
certificates) stays in the API under that kind, outside the planner. The planner sees only the record.

"Singular" is `capacity: one`. "Takes no previews", "is never chosen", "feeds nothing" stop being special rules: they
fall out of `capacity`, `offers` and `host` in the planner, and are reported as reasons.

### The planner

```
loadFacts(organisation)      rows → plain data. The only part that touches the database.
plan(facts)                  → Plan { deliveries, legs, problems }. Pure. No database, environment, clock or kind names.
routes(plan, reader, seen)   → ranked ways a reader can read a signal, each excluded one with its reason. Pure.
project(plan, agent, v)      → that agent's configuration at contract version v. Pure.
explain(plan, signal)        → what the studio draws. Pure.
check(facts, change)         → plan(facts + change): refused problems refuse the write; the rest are shown first.
```

`Facts` are networks, devices (agents with what they can send and play, in their order), gateways as records,
signals, deliveries, outputs and what each show places. `seen` is the observed side: registered endpoints, health,
liveness.

A leg, in full:

```ts
interface Leg {
  id: string; // stable: derived from what it joins, so reports and credentials name it
  signal: SignalRef; // a stream or a programme
  from: OriginRef | DeliveryRef;
  to: DeliveryRef | ReaderRef;
  carrier: AgentRef | BrowserRef | External | null;
  protocol: Protocol | null; // first of the carrier's that the far end takes; null with a reason
  admission: 'token' | 'streamKey' | 'ownAddress';
  observer: AgentRef | 'platform' | null;
  because: Reason[]; // why this carrier, this protocol; or why it cannot run
}
```

Rules the planner owns, each written once and each producing a `Reason`:

- **Carrier.** A pinned one; else the active agent of the network the leg starts on; else, for a publisher's origin,
  `external` (or the member's browser). No carrier is a problem: "No active agent on Hide's network".
- **Protocol.** The first protocol in the carrier's order that the destination accepts and currently serves. The
  agent keeps ownership of its order by stating it; it stops negotiating, validating and retrying.
- **Capacity.** A second delivery at a `one` gateway is refused, with the holder named.
- **Chain.** A delivery fed by one that offers nothing, or by itself, is refused.
- **Observer.** The carrier if it is an agent; else the gateway's own means (`observed`); else the oldest active
  agent; else none, and the delivery reads as unknown rather than off.
- **Routes.** For each reader (a browser, an output's agent): the deliveries it reaches, by a protocol it plays,
  ranked as `chooseDelivery` ranks today. "A browser cannot play this: its only delivery offers SRT" is a route with
  no candidates and a reason, known before anyone presses play.

What this buys, against the brief:

- **Unit tested.** Fixtures of facts in, plans out. The eight flows in the diagram above are the first eight tests;
  every bug becomes a fixture. (New test files need your go-ahead; this is where they would be.)
- **Repeatable.** Same facts, same plan, byte for byte. A plan has a revision: the hash of its content.
- **Shown.** The stream and output pages draw `explain`: each leg, its carrier, protocol and reason. The Connect tab
  is the legs into a signal's deliveries: details to copy where the carrier is `external`, the same rows greyed with
  "Hide agent sends this" where it is an agent. The Outputs tab is the legs out. Creating or changing anything shows
  the plan it would produce before it is saved, from `check`, not from mirrored client code.
- **Audited.** Every topology write records the plan revision before and after and the legs that changed. Every
  agent configuration names the revision it was projected from, and the agent reports the revision it applied.

### Nothing is made as a side effect

- Deliveries are made by one operation, by a person or by a named default applied when a signal is created
  (atomically, in the API): a camera's stream gets its site gateway and conservation.tv; a member's phone stream gets
  conservation.tv.
- A relay is given a stream by adding a delivery there, like any gateway.
- Asking for a connection never writes. `encoder.ensure`, `streams.connect` publish and `ensureChain` go.
- A stream key is made with the first delivery that admits by one.

### One live, one health

A delivery is `off` (not planned to run), `idle` (planned, nothing arriving), `live`, `failing` or `unknown` (no
observer). A signal is live while a delivery of it is. One function, fed by the leg's observer, used by the streams
list, the show's "can be added", Go live and the status roll-up. Reads become legs, so an OBS input that cannot read
its delivery is a failing leg with a subject, not a black rectangle.

### The API speaks concepts; the agent translates

Yes to your suggestion, and it falls out of the above rather than being extra work. The agent's configuration becomes:

```
host:    gateways this agent runs, with what each must accept and offer
carry:   legs this agent moves: from, to, protocol, how to get the connection
produce: programmes this agent mixes: encoding, who drives the scenes, the show to follow
observe: deliveries this agent watches, and by what means
reach:   cameras and peers (unchanged)
```

No `mediamtx`, `obs`, path names, hooks or `runOnDemand`. On the agent, one module turns a leg into a mechanism by
one table (MoQ out: the moq CLI; URL out: a forward; URL in: a pull; MoQ in: the moq CLI), replacing the six
implementations and four renewal schemes with one of each. That table is pure and testable too.

What stays kind-specific in the API, clearly apart from the planner: IRLrelays credentials, Twitch OAuth and stats,
gateway certificates and DNS, MediaMTX URL overrides. Token claims and the encoder URL templates stop naming
MediaMTX: the agent registers each protocol's address as a template, and the API fills it in.

Cost: agents in the field read frozen configuration versions 1 to 3 (and 4 and 5 once released). Those stay, as
projections of the same plan, so old agents see no change. The clean shape is a new version.

## 4. Order of work, and where it stands

Each step ships alone and leaves the system working. Branch `changebyjames/signal-plan`.

1. **Done. The planner beside the old code, changing no behaviour.** `loadFacts`, `plan`, `project`; the old planner,
   `delivered`, `selectRelayCoverage` and `publishes` replaced by it. Checked equal to the old planner on the local
   topology and on 20,000 random ones.
2. **Done. Show it.** `organisations.plan.get` (legs, reader routes, gateway records). On the stream page: what the
   plan says of each delivery, or why it cannot run; who can read it and how; a Connect tab in place of the Encoder
   section. What a gateway takes is read from the plan's record of it, never its kind (the kind filters are gone but
   for gateway setup itself). Scenarios answer with the API's own planner, and have a hosted relay
   (`backpack-relay`).
3. **Partly done. Stop the side effects.**
   - Done: `organisations.streams.encoder.ensure` is removed. Reading what to publish a delivery with
     (`organisations.streams.exposures.publishing.get`) makes nothing; a key is made on a press.
   - Done: what a new stream is made with is decided in one pure place (`delivery.defaults`), proposed before it is
     made (`organisations.plan.propose`) and made with it in one write (`streams.create` with `gatewayIds`). The
     browser's copy of the planner is deleted.
   - Done: which gateway a publisher going live is sent to, and which delivery a reader is given, are rules
     (`route.ingest`, `route.delivery`), the same ones the plan's reader routes are said by (`route.reader`).
   - Done: the delivery onward that going live on site adds is a rule too (`delivery.onward`).
   - Left: `organisations.streams.connect` (`publish`) still makes a pushed stream's chain when someone goes live.
     It is a press, and audited, and every choice in it is now a rule; what is left is that it writes at all.
   - Left: one liveness. `live`, a subject's state and `failing` are still three answers.
4. **Not started. Collapse the tables and operations.** Previews, then forwards, become deliveries of a programme;
   one `connect` per leg; gateways get a typed reference. Old operation versions kept as shims where frozen. This is
   the step with migrations in it, on a database every worktree shares: it wants a go-ahead of its own.
5. **Mostly done. Clean the agent contract.**
   - Done: an agent's part of the plan in the plan's words (`src/plan/duties.ts`, rule `agent.duty`): for each
     delivery that is its business, whether it holds or sends it, and from what. `organisations.plan.get` answers
     every agent's, and the agent page shows it ("What it is doing").
   - Done: what a gateway serves to do its duties is one rule, `agent.serve`, in a package the studio API and the
     agent share (`@conservationtv/duties`). The API says the released configurations (versions 1 to 5) from it.
   - Done: `deviceConfiguration.get` version 6. Sections `gateway` (duties, cameras to probe, previews held) and
     `output`; nothing named for what the agent runs. The agent turns duties into what it runs in one module
     (`apps/agent/core/src/gateway/duties.ts`) by the same rule. Checked: on 20,000 random topologies what the agent
     makes of version 6 is exactly what version 5 tells it. Agents in the field keep asking for the versions they
     know.
   - Done: who plays and sends what, in what order, is said once (`@conservationtv/protocols`: `AGENT_PLAYS`,
     `AGENT_SENDS`, `BROWSER_PLAYS`), asked with by the agent and planned from by the API.
   - Left: an agent of an older build may have another order; the plan says what a current one would do. Agents
     reporting their own orders (a stored fact per device) closes that.
   - Left: on the agent, how a leg is carried is still several modules (MoQ publisher, forward, OBS's pull, preview
     push), each with its own renewal. One leg-to-mechanism table is the agent-side half of this step.
   - Left: version 6's `output` section is version 5's `obs`, renamed. Its previews and forwards become duties when
     step 4 makes them deliveries. Two schema names in the contract still say MediaMTX (`MediamtxAuth`,
     `MediamtxTls`): they are shared with frozen versions.

### Rules

The plan's decisions are rules (`@conservationtv/rules`, `packages/rules`): each a pure function declared with an ID,
a title, a description and Zod schemas for what it takes and gives.

```ts
export const CopyCarrierRule = rule({ id: 'carrier.copy', title, description, input, output, run });
export type CopyCarrierInput = rule.input<typeof CopyCarrierRule>;
export type CopyCarrierOutput = rule.output<typeof CopyCarrierRule>;
```

- Called as a function. Both ends are parsed every time: on 20,000 topologies the whole equivalence run takes under
  two seconds, so validation is not switched off anywhere.
- Rules call rules (`carrier` chooses between `carrier.pinned`, `carrier.copy` and `carrier.origin`).
- Inside `recording(() => …)` each rule that finishes is recorded, so every leg carries `decisions`: the rule's ID and
  what it gave. `plan.rules.list` is the catalogue (ID, title, description, input and output as JSON Schema), and the
  stream page shows a leg's rules under "How this was decided".
- Lint (`tools/oxlint/house`): a rule is named `FooRule` (`require-pascal-case-rule-name`), and an exported one
  exports `FooInput` and `FooOutput` inferred from it (`require-rule-io-types`).
- A rule is for a decision someone will ask "why?" of. Lookups and ordering stay plain functions (`plan.ts`).

The rules today (`src/plan/rules.ts`, and `agent.serve` in `@conservationtv/duties`): `carrier`, `carrier.pinned`,
`carrier.copy`, `carrier.origin`, `held`, `observer`, `reasons.place`, `reasons.feed`, `reasons.origin`,
`reasons.programme`, `delivery.defaults`, `route.delivery`, `route.ingest`, `route.reader`, `agent.duty`,
`agent.serve`, `delivery.onward`. Still to become a rule: on the agent, which
mechanism carries a leg.

### Writes share the plan's rules

Done (2026-12-05). A write that makes or changes a delivery (an exposure, an output's preview, the ingest made by
going live) no longer checks by hand what a gateway takes. After the write, in the same transaction, the plan is made
of the topology as the write leaves it (`loadTopology`, read as the caller, with no credentials), and the write is
refused when the leg it made has a `permanent` reason (`delivery.refusal`; `checkPlanned` in
`src/topology/exposures.ts`). So a proposal and the write it precedes are decided by the same rules.

- Each reason is `permanent` or not, said once (`PERMANENT_REASONS`). Permanent: only changing the delivery lifts it,
  and a write that would make it is refused. The rest (a camera off, no active agent) are shown and pass.
- New reasons for what only the write checks knew: `gateway_takes_publishers_only`, `feed_sends_nothing_on`,
  `pinned_cannot_send` (`reasons.fit`, `reasons.feed`, `reasons.programme`). `Facts` gained `cameraIds` for the last.
- Error codes are unchanged (`invalid_reference`, `unsupported_delivery`, `in_use`): the rule maps reasons to them.
- `organisations.plan.deliveries.propose` answers for one delivery to make or change; the add and edit dialogs show it
  and cannot be sent while it is refused. `organisations.plan.propose` gained `refusal`.
- Left to the database: the locks, the gateway's existence, a chain that loops (`exposure_cycle`), a gateway still in
  use on delete. The studio still hides previews at a gateway that takes publishers only, and Edit on a delivery
  there, by the gateway's `capacity`: there is no proposal for a preview yet.

### What else could be a rule

A pass over the rest of the project (2026-12-05). Strongest first; the first three are decisions made in more than
one place that already disagree.

1. **Done. Whether anything is set to report on a delivery.** The status reads the plan's legs, and one rule
   (`delivery.heard`) says what silence means: off for a delivery that does not run, unknown for one that runs
   unwatched, a failure otherwise.
2. **Done. Which streams can be added, swapped or take over a show.** Locked is locked for everyone, until an
   administrator unlocks the camera: one rule (`show.use`, `src/shows/rules.ts`) for the studio and for chat.
3. **Done. What "on site" means**: `isOnSite` (`src/plan/facts.ts`), read by the plan, going live and the web (the
   plan's gateways say `onSite`). The provider's `onward` flag is gone.
4. A subject's own status and whether it is affected by what feeds it (`ownStatus`, `settled`); rolling a group up
   into one status (`overall`, copied twice in the web with different orders).
5. What one use of a chat command comes to (`decideUse`, `src/chat/decide.ts`): already pure, no tests.
6. A stream's card, offline or loading (`broadcastStream`, `src/shows/resolve.ts`).
7. Health: when an opinion takes a new verdict (`hysteresis`), and combining reporters' opinions (`combine`).
8. Which agent runs a gateway, signs its tokens or serves a camera: seven places, mostly SQL, with different filters.
9. Protocol negotiation (`negotiate`, `src/gateways/provider.ts`), how a gateway is observed (`recordOf`), when a
   certificate is due (`due`), what a device may read (`outputReads`).
10. On the agent: when to ask again where to push (`forgetFailedPush`), when a read carries on or restarts
    (`carriesOn`), who wins a camera (`heldAgainst`).

Not rules: metric thresholds (each finding already says why), orderings (`worstHealth`), lineup sorting, the
version shims, integrity checks tied to locks and SQL, port and hostname choosing, wording.

## 5. To decide

1. **How far the collapse goes.** Previews as deliveries is clear. Channels as gateways (step 4) is the larger
   reach: it removes a table and a credential path, and makes "one output per channel" the same rule as a relay's one
   stream, but Twitch's chat, stats and OAuth hang off `channel` today.
2. **The baseline.** This builds on #176 (protocol vocabulary) and #184 (relays). Merge the eight open PRs first, or
   fold #184's relay special cases straight into the new model instead of landing them.
3. **Protocol choice in the plan.** It needs agents to state what they can send and play. Until agents that do so
   are deployed, the planner uses a table by agent version.
4. **Whether the plan refuses or warns.** A delivery no one can carry is allowed silently today. Proposed: refuse
   what can never work (capacity, loops), warn and show what cannot work yet (no active agent).
5. **Names.** "Delivery" is already the studio's word for exposure, so the table would be renamed to match.
   "Signal" and "leg" are new; "carrier" replaces "publisher" in its pinned-device sense.
6. **Recorders.** A recording could be a leg to storage. Nothing acts on stream recorders today, so they are left
   out of this pass unless you want them in.

## Appendix: facts worth keeping from the deleted documents

Checked by hand or decided, and still true. Full text at `2f3f195a`.

- A site gateway admits its own publishers by a token the API signs as the agent, and an encoder by the stream's key,
  of which the agent holds only the SHA-256. Asking the API at connect time was rejected: a site would refuse
  encoders whenever its internet link was down. (`shows.md`, Admitting a publisher; checked 2026-11-26.)
- MediaMTX remakes a path whose configuration changes, cutting its publisher and readers, so pushed paths run one
  fixed hook and the agent runs the onward publisher itself. Input paths get no configuration of their own for the
  same reason. (`shows.md`, In the agent's plan; `outputs.md`, Inputs.)
- A gateway checks a token only as a reader connects, so a running pull outlives its token; a MoQ session ends as its
  token expires, so MoQ reads restart hourly, kept 15 s apart. (`outputs.md`, Inputs.)
- OBS streams only to a MediaMTX of the agent's own, which forwards the programme and holds the slate, so OBS can
  restart without the channel going offline. (`obs-agent.md`.)
- The agent sends SRT before RTMPS because MediaMTX's RTMPS push failed against Cloudflare Stream's ingest.
  (`gateways.md`, Negotiation.)
- RTMP between the relay and OBS drops Opus, so a stream whose sound is Opus plays silent in OBS. (`outputs.md`.)
- IRLrelays has no API: its addresses carry their own admission and cannot be revoked from here. (`shows.md`,
  Singular gateways.)
- Made-as fields cannot change: a gateway's kind, a delivery's gateway, a recorder's kind, whether a stream has a
  source. (`shows.md`, Made as, and one at a time.)
- External control of an output is an explicit mode, never what a missing show means, so leaving a show cannot widen
  what an agent may read. (`outputs.md`, Who drives an output.)
- An IRLrelays relay does not carry a stream from one protocol to another: published by RTMP, its SRT playback URL
  accepts a connection and closes it with no data, as for a stream that isn't there, while its RTMP URL plays. So a
  relay's addresses are pairs, published and read by one protocol (SRT's, published by SRT or SRTLA; RTMP's), and its
  settings name the pair it is used by (`apps/studio/api/src/gateways/irlrelays.ts`).
