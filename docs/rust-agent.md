# The Rust agent

The Rust agent is one binary that runs every key the studio configures.
Splitting it into a gateway agent and an output agent stays possible, but only when a use case
needs it: each key's crate takes its spec and its services and runs anywhere. The same agent runs in process in the
desktop app (apps/agent/desktop, [below](#the-desktop-app)).

## What changes with it

- **OBS is unmanaged.** The agent no longer installs, launches, configures or restarts OBS. It connects to an OBS the
  user runs, at `AGENT_OBS_URL` (default `ws://127.0.0.1:4455`), with `AGENT_OBS_PASSWORD`. Everything the managed OBS
  had written into its profile files now goes over obs-websocket:
  - the stream target, pointed at the program MediaMTX (`SetStreamServiceSettings`);
  - starting and keeping the stream (the watchdog, which reconnects instead of relaunching);
  - the inputs the show places.

  The encoding (x264 CBR, keyframe interval, AAC 48 kHz stereo) can't be set over obs-websocket. The agent reads what
  OBS uses, and reports a mismatch with the plan in `obs.lastError` instead of rewriting it. Profiles and scene
  collections belong to the user. What the agent does change (the stream's service, the record directory) it puts
  back when it is done with them. `AGENT_OBS_URL` must be on this machine: OBS streams to the program MediaMTX on
  loopback and records into the agent's directories. The `obs` status reports `installing` during binary
  downloads. For an OBS output, `pid` is null and `version` comes from `GetVersion`.

- **Stopping leaves nothing running.** Every key stops at once, and MediaMTX is stopped with SIGINT, the only signal
  it shuts down gracefully on: on SIGTERM it dies outright, leaving the moq publishers it runs (in process groups of
  their own) behind. Once the agent is stopping nothing is started or restarted, and whatever a key didn't get to stop
  by the shutdown delay is stopped then, and killed with what it started if it doesn't go (`process::stop_all`). A
  MediaMTX that crashes outright still orphans its hooks; running moq in the agent ends that.
- **OBS shows use Vignette 4.** The `vignette-obs` crate's `ObsRuntime`
  follows the show's layer streams, and `stack::ObsStack` stacks them. `ctv-stream` is a source plugin
  (`ObsSourcePlugin`) in this crate, which places each exposure as an input reading its relay.
- **One generation of contracts.** The agent asks only for `deviceConfiguration` v6, where the API has already worked
  out the agent's duties. It serves every version of the agent API over iroh, and its contract is defined here
  ([below](#the-agent-apis-contract)).

## The native renderer

An output's `renderer` (studio: `output.renderer`, `obs` or `native`; `native` only under `show` control) reaches the
agent in the device configuration's `output` section and the `obs` key's spec (`output.renderer`, `system.spec` v3).
Under `native`, the agent uses [Vignette 4.0.1](https://github.com/changesbyjames/vignette/releases/tag/v4.0.1).
Its driver, OBS runtime and shared target crates all come from that tag.

- **Runtime selection.** An explicit `AGENT_VIGNETTE_NATIVE` executable takes priority. Otherwise the first native
  output checks the agent's binary cache and local installs, then downloads the matching archive for macOS or Linux
  (arm64 and x64) or Windows (x64). The store verifies its pinned SHA-256, extracts the complete directory, and runs
  `--version` before committing the install. A failed download leaves the existing renderer selected. An output
  using OBS alone never downloads the native renderer. The desktop app doesn't bundle it: it downloads it like
  every other host.
- **The driver.** `vignette-native-process` (tokio and `vignette-target`; no FFmpeg, Chromium or wgpu):
  `NativeProcess` runs `vignette-native - --control --dir <agent>/obs/native`, speaks its JSON-lines protocol on
  stdio, and supervises it: a runtime that exits, or reports nothing for three statistics intervals, is started again
  with backoff, and the configuration, the layers and each layer's setup and latest update are replayed into it.
- **The renderer** (`ctv_agent_output::native::NativeRenderer`), a second `ProgramRenderer` beside `ObsRenderer`, owned
  by the `obs` key, which runs whichever the spec says and stops the other when it changes:
  - `configure`'s `encoding` is the plan's (size, frame rate, video bitrate, keyframe interval; AAC at the runtime's
    default). H.264 is the default video codec. Set `AGENT_NATIVE_VIDEO_CODEC=hevc` only for destinations that
    accept HEVC. FFmpeg selects the encoder for the host.
  - a `stream` output to the program target (`rtmp://127.0.0.1:<port>/show/program`), and a `record` output into the
    recorder's directory while there is one; a configuration is sent only when it changes;
  - the process's phase, `outputs` and `stats` give `RendererStatus` (`version` is `vignette-native <version> (<GPU>)`,
    no scene collection) and `RendererReading` (frames composited a second; late and dropped frames as running totals,
    for OBS's render and output skips; the program output's congestion; the recording's bytes).

  The program MediaMTX, the inputs and relays and the program metrics are as under OBS. There is no obs-websocket
  connection and no `organisations.outputs.control.report`.

- **The show.** The `obs` key says which renderer draws the output (`ObsRuntime::renderer_choice`); the `show` key
  waits for it, and follows the show again whenever it changes. Under `native` it stacks the base and its layers into
  the same process (`set_layers`, one layer per show, bottom first; `follow_layer` with the same `show_stream`s, signed
  for the studio's own, unsigned for those composed elsewhere) instead of `ObsStack`, and its status is the process's
  while it isn't running, else the first layer not settled (`layer_statuses`). The drawn sizes for the relays come from
  each composed layer's snapshots, as under OBS. The process runs while either key holds it.
- **`ctv-stream`.** A process plugin, the agent's own executable (`--source <executable>`,
  `vignette_native_process::plugin::serve`, `ctv_agent_output::native::source`). The runtime starts a plugin with no
  arguments, so `ctv_agent::prelude()` runs it when `VIGNETTE_PLUGIN_TARGET=native` and `CTV_AGENT_NATIVE_INPUTS` (the
  program MediaMTX's inputs template, `rtmp://127.0.0.1:<port>/inputs/{streamId}`, in the runtime's environment, which
  plugins inherit) are set, or as `<exe> native-source`; the desktop app's executable works the same. Each source is
  `NativeInput::live` of its stream's path, the same relay path OBS reads, ready once its first frame is drawn, as
  OBS's media source is for `<Pending hold>`. A program MediaMTX that moves its RTMP port starts the process afresh
  with the new template, and the show follows into it. The plugin serves every layer, so a layer composed elsewhere
  has its `ctv-stream` sources (and the items placing them) taken out of its stream first.

### Deployment considerations

- **GPU access.** Use a GPU-backed host for native output and make the GPU available inside the container.
  Running without a GPU is supported on a best-effort basis. Software rendering can fall behind or fail
  during Chromium startup, as seen in [Linux container checks](../tools/native-renderer/README.md#43-linux-container-startup).
- **Docker.** Set `AGENT_VARIANT=publisher` or `AGENT_VARIANT=heavy` when building with Compose, or pass
  `--build-arg VARIANT=publisher` or `--build-arg VARIANT=heavy` to Docker. Both images include Chromium's
  required libraries, fonts, EGL and Mesa software Vulkan for hosts without GPU access. Use the default
  `lite` for gateways. Each image carries MediaMTX and moq. Mount a persistent volume at `/app/data` to
  retain the downloaded native runtime when replacing a container.
- **Other Linux hosts.** Install the system libraries listed in the [agent Dockerfile](../apps/agent/docker/Dockerfile)
  and provide a compatible graphics driver.
- **External layers.** Each plugin loads once for the entire stack. The agent filters external layers before
  they reach the process so they cannot request local camera inputs.
- **Desktop settings.** The app still exposes OBS settings when the output uses native rendering.

## The agent API's contract

The Rust agent defines the agent API. `apps/agent/contract` (the `ctv-agent-contract` crate, and the
`@conservationtv/agent-contract` package around it) holds every operation at each version it serves (`src/api.rs`) and
the types each takes and answers with (`src/types`). The agent's handlers take and answer with those types: a status or
spec that isn't the contract's is a 500, not something undescribed. A request body is checked against the schema the
contract publishes, with Zod's issues (`src/validate.rs`).

Each type's JSON Schema comes from its serde attributes (`#[derive(Describe)]`, `derive/`). That is a small
hand-rolled description, not `schemars` or `utoipa`, because the contract was the TypeScript agent's, inferred from its
handlers' types: members in the order it wrote them, `anyOf` with `null` for a nullable member, `{ type, const }`
literals, no titles or formats, and a resource named once (`System`) and inlined where a second operation shares the
name. Matching that byte for byte keeps the published bundle, its snapshot and both SDKs unchanged.

`cargo run -p ctv-agent-contract` writes `contracts/openapi.json` (the release bundle), `operations.json` (the manifest
a handshake reads) and `inputs.json` (`system.spec`'s input side, with each key's defaults, which the Rust SDK reads);
`--check` writes nothing and fails if any is stale. The agent serves the bundle and the manifest generated from the
same declarations. `api-contracts` (packages/versioned-api) runs the generator for `generate`, and freezes and checks the
bundle as it does every API's (`contracts.config.ts`: `generator` instead of a Hono app). The `rust` signoff runs the
check.

## What is shared with the studio

The studio's TypeScript and Zod stay the source of truth for what the studio says.

- **`packages/schema`** emits JSON (`json/`, committed). The `conservationtv-schema` crate generates its types from it:
  - protocols and their facts;
  - report subjects and metrics;
  - the windows and thresholds health is judged by (`@conservationtv/health`'s `HEALTH_RULES`);
  - chat commands and audiences;
  - camera grants;
  - MoQ constants;
  - the `ctv-stream` props.
- **SDKs:** `apps/studio/sdk-rust` (the studio API, with the device signature) and `apps/agent/sdk-rust` (the agent
  API, from the agent contract: its status and spec shapes, and dialling other agents) are generated by
  `packages/versioned-api`'s Rust generator. `pnpm generate` keeps all three up to date, and the `generated` signoff
  checks them.

Each key's spec and status serialise exactly as the agent contract's `system.spec` and `system.get` say: the
generated types in `conservationtv_agent_sdk::versions::system_{spec,get}_v3`, which the key crates use, are those
shapes. A `spec.json` written by the TypeScript agent restores into the Rust one.

## Crates (`apps/agent/rust`)

| Crate                 | Ports                                                                                                                                               |
| --------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ctv-agent-core`      | `config.ts`, `studio.ts`, `relays.ts`, `reporting/` (with its cadence), `@conservationtv/converge` (converge, process, binaries), `binaries/`       |
| `ctv-health`          | `@conservationtv/health`: the evaluators, by `HEALTH_RULES`, which the reporter's cadence judges what it is about to send by                        |
| `ctv-mediamtx`        | `mediamtx/`, `binaries/mediamtx.ts`                                                                                                                 |
| `ctv-agent-gateway`   | `gateway/streams`, `gateway/configuration.ts`: keys `streams`                                                                                       |
| `ctv-agent-telemetry` | `machine/`, `gateway/metrics`, `gateway/relay-traffic`: keys `machine`, `metrics`, `relayTraffic`                                                   |
| `ctv-agent-cameras`   | `cameras/`: keys `probes`, `cameras`, and the camera courier                                                                                        |
| `ctv-agent-output`    | `output/obs`, `output/show`, `output/channels`, `output/configuration.ts`: keys `obs`, `show`, `channels`                                           |
| `ctv-agent-chat`      | `output/chat`: key `chat`                                                                                                                           |
| `ctv-agent`           | `agent.ts`, `system/`, `iroh/`, `api/`: the configuration poll, the iroh endpoint with admission and peers, and the agent API served over iroh-http |

`vendor/iroh-http` is iroh-http 0.4 with its iroh pin relaxed. The workspace patches iroh to the
`changesbyjames/iroh` fork, whose `Incoming::accept_with` lets a peer allowed only through the relay be admitted
without NAT traversal.

## Running it

Run `pnpm dev`, or `pnpm dev:staging`, to start it with the rest of the stack ([tools/dev](../tools/dev/README.md)),
rebuilt and restarted as its crates change, with the desktop app's UI in the browser at <http://localhost:6430>
([below](#in-a-browser)). It runs from `apps/agent/runner`, which keeps its `.env` and `data`. Without an
`AGENT_SECRET_KEY` there, "Log in" on that page makes an agent in the local studio; to make another, delete
`data/app`. The agent reads `AGENT_NAME`, `AGENT_SECRET_KEY`, `STUDIO_API_URL` and `MEDIAMTX_PATHS`.
Output hosts can also set the following variables.

- `AGENT_OBS_URL`: obs-websocket, `ws://127.0.0.1:4455` by default;
- `AGENT_OBS_PASSWORD`: its password, when it has authentication on;
- Set `AGENT_VIGNETTE_NATIVE` to override the [native executable](#the-native-renderer).

The agent's directory (`AGENT_DATA_DIR`, `data` in the runner) is laid out as the TypeScript agent's, so its
`spec.json` and binaries carry over.

### OBS for an output

Start OBS yourself, with obs-websocket on (Tools → WebSocket Server Settings), before or after the agent: it connects
within a few seconds, and again whenever OBS comes back. It needs OBS 30 or later. OBS 32.2.2 crashes at launch on
macOS 27 (in Qt's `setCursor`), while 33.0.1 runs. An OBS that was killed opens on its Safe Mode prompt, which leaves
obs-websocket off until someone answers it.

## The desktop app

`apps/agent/desktop` is a Tauri v2 app over `ctv-agent-app` (`apps/agent/app`), which has all of it that needs no
window: signing in (`setup.rs`, `signin.rs`), what is kept (`store.rs`), the agent (`runner.rs`) and what the UI shows
(`view.rs`). It runs the agent in process, while it is open, or as a service (see
[Running as a service](#running-as-a-service)). `ctv-agent` is a library with a
thin binary over it (`main.rs`), and the app is a second host of the library (`host.rs`):

- `prelude()`, first thing in `main`: the host's own executable is what MediaMTX runs as `<exe> mediamtx-hold ...`,
  what `seed` runs as, and vignette's native runtime's `ctv-stream` plugin;
- `Host::new()` gives the agent's tracing layer, which feeds the log tail and sends the running agent's warnings and
  errors to the studio: the host installs it beside its own output (the bin's JSON console, the app's log file);
- `Host::start(AgentConfig)` starts a `RunningAgent`, whose `status()` is each key's `system.get` status
  (`key_applies` reads each key's apply state and error from it), and `renderer()` is which renderer the `obs` key's
  spec last said draws the output's programme; `Host::logs()` is the log tail;
- `RunningAgent::stop()`, or `stop_within(deadline)`, then `stop_processes()` for whatever it didn't get to stop.

The window is small and fixed (330×520), in the studio web app's look: the sign-in page's logo and wordmark on the
canvas light of the app's rail, light or dark as the system is. It is a Vite, React and Tailwind app (`src/`) on
`@conservationtv/ui`, which holds what it shares with the studio: the brand marks, the canvas (`canvas.css`), the copy
button and the components. `pnpm dev` runs `tauri dev` with Vite as its dev server (port 6430), and `pnpm build`
builds the window into `dist/` and the app around it. It shows one thing at a time:

- signed out, a "Log in" button; the environment is chosen in the app's menu (Prod by default, Staging, or Local at
  `localhost:6421`) and named under the button when it isn't prod;
- while setting up, the device code to confirm in the browser, then a choice of organisation and of network where there
  is more than one;
- set up, the agent's name, its status, the port and password to set OBS's WebSocket server to while OBS draws an
  output's programme (the agent has an `obs` key whose renderer is `obs`: not for a native one, nor before the spec
  says), "Open in the studio", which opens the agent's page (`<web>/organisations/<organisation>/agents/<agent>`), and
  "Always run in the background" or "Stop running in the background".

The status is derived in Rust (`runner.rs`) from the runner and `key_applies`: **Loading** while it starts or stops or
any key applies, **Failing** when it failed to start or a key failed (the first error is the status's tooltip),
**Running** when everything is applied and it has a key beyond `machine`, `peers` and `relayTraffic`, which every agent
has, and **Idle** otherwise.

Setting up always makes a new agent. It signs in with a device code, as the `ctv` CLI does, as the client
`agent-desktop`; chooses the organisation and then the network (`organisations.networks.list`), asking only when there
is more than one; makes the agent with `organisations.agents.create` (administrators only), named after the computer
(macOS's Computer Name, or the host name without its domain), at priority 0; fetches its key with
`organisations.devices.getKeyPair`; and signs the session out: it only ever acts as the agent. The web app's origin is
kept from the device flow's `verification_uri`.

The app owns OBS's WebSocket credentials rather than asking for them: port 4455, obs-websocket's default, and a random
20-character password made at setup. The agent connects to `ws://127.0.0.1:4455` with them and reports them to the
studio (`organisations.outputs.control.report`), so the window shows what the output's page shows. The person enables
OBS's WebSocket server (Tools → WebSocket Server Settings) and types them in.

What it keeps is in its data folder: `settings.json` (the agent, its studio and organisation), `preferences.json` (the
environment), `secrets.json` (the agent's key and OBS's password), and the agent's directory, `agents/<id>`. Secrets
are in a file only the user can read (mode 0600 on Unix, the per-user AppData folder's ACL on Windows), as the CLI's and
Docker's agents keep their key, not in the OS's keychain: macOS asks for the keychain again on every unsigned build, and
each platform asks differently. Logs go to `agent.log` in the OS's log folder for the app.

The app's menu has the rest: Agent → Open Log Folder, Open Data Folder, and Forget This Agent…, which stops it (and
uninstalls its service) and deletes its secrets, settings and directory but leaves the agent in the studio; and
Environment, while signed out.

### In a browser

`pnpm dev` runs the UI in a browser, on the real agent, without Tauri. `ctv-agent-dev` (`apps/agent/dev`) serves
`ctv-agent-app` over HTTP on `127.0.0.1:6429`: the view, the window's commands, and server-sent events for its changes
and the pages to open. Outside Tauri, a development build of the UI has its IPC calls answered from there, through Vite
(`src/browser.ts`), so the UI is the same code in both, and none of this is in the app that ships. An edit to the UI is
hot reloaded; one to the Rust restarts the server, which the page waits for.

What is only the desktop app's (its menu, its window and running as a service) is run with
`pnpm --filter @conservationtv/agent-desktop dev`, with the stack's Agent UI stopped, as both serve port 6430.

### Running as a service

"Always run in the background" stops the agent in process and installs the app's own executable as a user service,
run as `<exe> service --data <data folder> --logs <log folder>` with no window, from login until "Stop running in the
background" (`service.rs`). It runs as the person, in their session, as OBS does: a launchd agent on macOS
(`~/Library/LaunchAgents/tv.conservation.agent.service.plist`), a systemd user unit on Linux
(`~/.config/systemd/user/tv.conservation.agent.service`), a scheduled task at logon on Windows (`Conservation.tv
Agent`). Each restarts it when it fails, not when it ends on purpose; it retries an agent that fails to start every 30
seconds, as the network may not be up at login. It logs to `service.log` beside `agent.log`.

The agent runs in one process at a time: while the service is installed the app doesn't run one, but follows the
service's over its control socket (`service.sock` in the data folder; a per-user named pipe on Windows), which sends a
JSON snapshot (status, detail, whether OBS draws an output) on connecting and on each change, and takes a `stop` line,
as Windows has no SIGTERM. "Stop running in the background" uninstalls it, waits for it to stop, and runs the agent in process again.
`service.json` in the data folder records which executable and version installed it: an app moved or updated installs
it again when it opens.
`pnpm --filter @conservationtv/agent-desktop dev` runs it, and `build` makes the macOS `.app`, unsigned. The release
workflow builds it for Apple silicon and Intel in one app, signed with the Developer ID and notarized; see
[Release files](#release-files).

## Release files

Each release (`.github/workflows/release.yml`) attaches, at its version:

| File                                                            | What it is                                                         | Signed                                             |
| --------------------------------------------------------------- | ------------------------------------------------------------------ | -------------------------------------------------- |
| `Conservation.tv-Agent-<version>-macos.zip`                     | the desktop app, one app for Apple silicon and Intel               | Developer ID, hardened runtime, notarized, stapled |
| `ctv-agent-<version>-{aarch64,x86_64}-apple-darwin.tar.gz`      | the agent binary for macOS                                         | Developer ID, hardened runtime, notarized          |
| `ctv-agent-<version>-{x86_64,aarch64}-unknown-linux-gnu.tar.gz` | the agent binary for Linux (glibc 2.36 and later): the image's own | through `SHA256SUMS`                               |
| `ctv-agent-<version>-x86_64-pc-windows-msvc.zip`                | the agent binary for Windows                                       | through `SHA256SUMS` only: no Authenticode yet     |
| `SHA256SUMS`, `SHA256SUMS.sigstore.json`                        | every file's SHA-256, and cosign's keyless signature of them       | by the release workflow's identity, in Rekor       |

Check a download with cosign and the sums:

```sh
cosign verify-blob --bundle SHA256SUMS.sigstore.json \
  --certificate-identity-regexp 'https://github.com/conservationtv/.+/release.yml@.+' \
  --certificate-oidc-issuer https://token.actions.githubusercontent.com SHA256SUMS
sha256sum --check --ignore-missing SHA256SUMS
```

The macOS jobs read the Developer ID from the repository's `apple` environment, under the names
changesbyjames/vignette's native workflow uses: `APPLE_CERTIFICATE` (the Developer ID Application certificate and its key
as a .p12, base64), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY` (`Developer ID Application: <name> (<team>)`),
and an App Store Connect API key for notarization: `APPLE_API_KEY` (the .p8, base64), `APPLE_API_KEY_ID` and
`APPLE_API_ISSUER`. Without them those jobs fail rather than ship an unsigned build. The images are signed separately,
with cosign, as before.

## Not ported yet

- **Older contract versions**: only `deviceConfiguration` v6 and `previews.connect` v3 are asked for.

Reading back through the relays (relay check, uplink reports, relay traffic) uses the `ctv-agent-moq` crate, on
conservationtv/moq's Rust crates at the generation the rest runs (`v0.22.2-ctv.1`), which need the pinned toolchain
(`rust-toolchain.toml`).
