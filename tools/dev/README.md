# The dev stack

```sh
pnpm dev                    # everything on this machine
pnpm dev:staging            # the same, against staging's controlplane
pnpm dev --with simulator   # an optional service too: simulator, review or email (repeat it for more)
pnpm dev --logs             # every log in the terminal as well
pnpm dev --no-open          # without opening the page
```

Both need Docker, and Rust for the agent. They open <http://localhost:6425>, which shows each service's status and log,
links to its UI, and starts, stops or restarts it. Ctrl-C stops them all but the databases and relays, which Docker
keeps running.

| Service          | Address                        | `dev` | `dev:staging` |
| ---------------- | ------------------------------ | ----- | ------------- |
| Studio           | <http://localhost:6420>        | yes   | yes           |
| Studio API       | <http://localhost:6421>        | yes   | yes           |
| Gatekeeper       | <http://localhost:6422>        | yes   | staging's     |
| Gatekeeper admin | <http://localhost:6424/admin/> | yes   | no            |
| Agent, its UI    | <http://localhost:6430>        | yes   | yes           |
| Review tool      | <http://localhost:6423>        | asked | asked         |
| Camera simulator | <http://localhost:6431>        | asked | asked         |
| Emails           | <http://localhost:3030>        | asked | asked         |

- **Databases** are migrated, and gatekeeper's seeded, each time. Only ever the local ones: `DATABASE_URL` is ignored.
- **Secrets** (`.dev.vars`) the API and gatekeeper need are made from their examples when there are none, and never
  changed after. `pnpm dev:staging` reads the API's `.dev.vars.staging`, with staging's token
  ([the API's README](../../apps/studio/api/README.md#develop)), and `.env.staging.local` at the root.
- **The agent** is the desktop app's, with its UI in the browser
  ([docs/rust-agent.md](../../docs/rust-agent.md#in-a-browser)). It is rebuilt when any crate it is made of changes, and
  restarted once the build is good: while one fails, the last good build keeps running.
- **On Linux**, containers can't reach a server on loopback, so a forwarder on Docker's bridge
  ([`src/bridge.ts`](src/bridge.ts)) lets the relays call gatekeeper.

[`src/services.ts`](src/services.ts) lists what runs and what each needs.
