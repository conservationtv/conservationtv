# Gateways

A gateway is somewhere a stream is delivered to and read from: the built-in conservation.tv MoQ relay, or one of an
organisation's own, such as the MediaMTX an agent runs on a site's network. Everything the studio API knows about a
kind of gateway is its **provider** (`apps/studio/api/src/gateways/provider.ts`), listed in the registry
(`src/gateways/index.ts`). Nothing that publishes or reads knows a kind by name: the plan, the agent, the encoder
screens, stream keys and membership all ask the provider.

Adding a kind is its provider file and one registry line, plus whatever lifecycle of its own it has (an account
connection, resources it makes) and, where the generic gateway screens can't show it, its own studio component.

## Protocols

What a delivery protocol is lives in one package, `@conservationtv/protocols`, which the API, the agent and the web app
import: its name and label, whether a URL by it is encrypted, its plain and TLS pair (RTSP and RTSPS), and how MediaMTX
names it as a source to pull or a destination to push to (`whep(s):`, `whip(s):`). It says nothing of which protocols
a gateway or a caller speaks. Those are each one's own:

| Whose                   | Where                                                        | What                                         |
| ----------------------- | ------------------------------------------------------------ | -------------------------------------------- |
| a gateway's             | its provider's `ingest` and `egress`                         | what it is published to and read by          |
| the agent's, publishing | `PUBLISH_PROTOCOLS`, beside its MediaMTX pin                 | `moq`, `srt`, `rtmps`, `rtmp`, in that order |
| the agent's, relaying   | `PULLED_PROTOCOLS` (apps/agent/core/src/output/obs/relay.ts) | what OBS's inputs are pulled by              |
| an encoder's            | `ENCODER_PROTOCOLS` (src/gateways/publish.ts)                | what OBS and phones' streaming apps send     |

## Negotiation

Every caller names the protocols it can send or play, in its own order of preference, and the provider's registry
settles on one (`negotiate`): the first the gateway speaks for the action and has a server for now (`served`), else
the first it speaks at all, which its provider refuses as `gateway_unavailable` until it does. `unsupported_protocol`
when it speaks none of them. The answer's `protocol` says which.

- Readers ask `organisations.streams.connect` with `protocols` (`chooseDelivery`, src/gateways/delivery.ts).
- Publishers ask `organisations.streams.exposures.connect` and `organisations.outputs.previews.connect` from version 3
  with `protocols`. The agent puts SRT before RTMPS because MediaMTX's RTMPS push failed against Cloudflare Stream's
  ingest while its SRT push worked; RTMPS moves up in `PUBLISH_PROTOCOLS` alone once a MediaMTX release fixes it. The agent sends `PUBLISH_PROTOCOLS`, and turns what it is given into a mechanism by one table:
  `moq` runs a MoQ publisher (the moq CLI); any protocol by URL is a MediaMTX `forward` of the exposure's path from
  `_forward/<exposure>` (apps/agent/core/src/gateway/streams/builders/forwards.ts), or of the programme, for a
  preview.

The plan (`src/configuration/plan`) says what to publish and where, never how: `deviceConfiguration.get` version 5
names each publisher's gateway and a revision of what admits its stream (`credentials`), and no protocol. Versions
before 5, which agents built from earlier releases ask for, are told MoQ (or RTMP, for a preview at a gateway that
takes no MoQ), and only the hops a gateway takes by it (`src/configuration/protocols.ts`): an old agent is never handed
a hop it could not publish.

A credential that lasts until it is replaced (no `expiresAt`, as a gateway's own stream key does) is kept until the
configuration names another gateway for the exposure, or another `credentials` revision, or until its push fails
(MediaMTX says the forward is in error), when it is asked for again, at once and then less and less often. The agent
times no lease out itself. What a forward or a publisher carries is kept out of every process's log
(apps/agent/core/src/gateway/streams/redact.ts).

## What a provider declares

Each capability has a default, so a kind says only how it differs:

| Capability           | Default                                     | Meaning                                                                                                                           |
| -------------------- | ------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------- |
| `agent`              | `false`                                     | The network's active agent runs it: serves its protocols, registers its endpoints, signs its tokens                               |
| `onward`             | as `agent`                                  | A pushed ingest here gets the MoQ hop to conservation.tv, republished by the agent running it                                     |
| `admission`          | `streamKey`                                 | How an encoder is admitted: by the stream's key, or `own` secrets, which need `credentialsChanged`                                |
| `credentialsChanged` | none                                        | Replaces the provider's own secrets when what admits a stream changes                                                             |
| `playable`           | every egress it serves                      | Which egress protocols each delivery can be read by now, for one where that depends on how it is published                        |
| `live`               | none                                        | Which deliveries are live, from the gateway's own source of truth                                                                 |
| `health`             | `agent` if an agent runs it, else `unknown` | Where a delivery's health comes from; `unknown` shows a delivery nothing reports as unknown, not off                              |
| `removal`            | none                                        | Cleanup outside this database once a gateway of the kind is deleted                                                               |
| `origin`             | `manual`                                    | `manual`: made by `organisations.gateways.create` from settings. `connected`: by its own flow, and `update` changes only its name |
| `encoder`            | none                                        | What an encoder that only takes a URL pastes: `{ protocol, url, fields }`, each field named, labelled, and secret or not          |
| `served`             | all, always                                 | Which of its protocols have a server now, given what is registered for it                                                         |
| `singular`           | `false`                                     | One place for a stream alone: holds one exposure at a time, takes no previews, published to only when named (docs/shows.md)       |
| `stats`, `page`      | none                                        | Where an agent reads its relays' stats: by MoQ (`stats`, built in) or a page to poll (`page`), so an agent covers each delivery   |
| `credentials`        | none                                        | An organisation's kind's secrets, written but never read back by request sessions: any given are refused without it               |
| `hosted`             | `false`                                     | An organisation's kind run by someone else on the internet: a network for one is refused                                          |
| `identity`           | none                                        | What a gateway's credentials stand for outside this API, unique in the organisation, so one relay is never registered twice       |

An IRLrelays relay (`src/gateways/irlrelays.ts`) is the kind that declares the most: published to by `srt`, `srtla`,
`rtmp` and `rist` and read by `srt`, `singular`, `hosted`, with `credentials` (its dashboard's addresses), an
`identity` (its playback URL) and a stats `page`. It admits encoders by its `own` addresses, which IRLrelays has no
API to replace, so its `credentialsChanged` does nothing; no agent runs it, so it has no `onward` hop, and its
`health` is the agent covering its stats page's.

Gateway responses from `organisations.gateways.*` version 2 carry `kind` as any string, with `origin` beside it, so a
client tells made from connected without knowing every kind. `create`'s body takes only `manual` kinds; a connected
kind's own operations live under `organisations.gateways.<kind>.*`.

## Stream credentials

What admits a stream changes in one place: `streamCredentialsChanged(organisationId, streamIds)`
(src/services/credentials.ts), run after commit by every path that replaces or removes a stream's key, or drops a
member's personal streams' keys once they may no longer publish. It calls each delivering gateway's
`credentialsChanged`. A gateway admitting by the stream's key needs none: its agent's next configuration refuses the
old key. Whatever publishes a delivery onward learns from its next configuration, by the `credentials` revision, and
asks again rather than finding out by being refused.

## Not yet generic

Left for when a second connected kind is real: the OAuth authorization-code helper, the documented pattern for a kind's
own connection row and a generic per-delivery resource table, a gateway-owned DNS name helper, and studio gateway kinds
as composable parts (the gateways page still lays MediaMTX out itself).
