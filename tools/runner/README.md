# Runner

The checks a pull request is signed off with, run on a developer's machine rather than on Actions, and what they leave
for the review tool (`tools/review`) to show.

```sh
pnpm signoff                    # every signoff, at the checked-out commit
pnpm signoff lint typecheck     # some of them (also pnpm signoff:lint, …)
pnpm signoff --no-signoff       # run and upload, without giving any
pnpm signoff --no-upload        # give them without uploading anything
pnpm signoff guide --pr 174     # a report for any pull request, from a worktree of its head
pnpm signoff guide --notes      # the guide, with an agent's notes on it
pnpm signoff guide --out out    # also keep what the reports wrote, under out/<commit>/<report>/
REVIEW_URL=http://localhost:6423 pnpm signoff test   # upload to a local review tool
```

Each signoff ([`src/signoffs.ts`](src/signoffs.ts)) runs its commands from the repository's root, streaming them to the
terminal. It fails when a command does, or when the run changes a file the commit has (a stale generated file, say);
that also stops the signoffs after it, which would no longer be of the commit. Then:

1. Its log and `result.json` ([`src/results.ts`](src/results.ts)) are uploaded to the review tool, under
   `<commit>/<signoff>/`, with `gh auth token`: the review tool checks with GitHub that the token's owner can push to
   the repository, and records them as who ran it.
2. One that passed is given with `gh signoff <name> --commit <sha> --url <its result>`, so the commit status links to
   the log. `gh signoff` keeps its own guards: it refuses a commit that isn't pushed, or a tree with changes.

| Signoff     | Runs                                                                         |
| ----------- | ---------------------------------------------------------------------------- |
| `lint`      | `pnpm lint`                                                                  |
| `typecheck` | every package's `typecheck`                                                  |
| `generated` | every API's `generate` (document, SDK, CLI): nothing moves                   |
| `rust`      | the Cargo workspace's `cargo fmt --check`, `clippy -D warnings` and `build`  |
| `test`      | every package's `test`, but the control plane's end-to-end                   |
| `contracts` | `pnpm contracts` and `pnpm contracts:snapshots`                              |

Reports give no commit status: they are uploaded for the review tool, and fail only when they can't be made.

| Report      | Makes                                                                                      |
| ----------- | ------------------------------------------------------------------------------------------ |
| `calls`     | `calls.json`: changed units, every use of them, and each topic's diffed call tree          |
| `guide`     | `guide.json`: the pull request a page per project, each in stages; `notes.json` if asked   |
| `scenarios` | `report.json` and images: the web app across generated worlds, merge base against the head |

`scenarios` builds the web app at the merge base and the head, so `pnpm signoff` makes it only when the change touches
what the web app is built from (its paths are in [`src/reports.ts`](src/reports.ts)); named, it is made regardless. Only
pages whose code changed are screenshotted again: the head takes every other page's shots from the base's, and the base
takes what it can from reports already uploaded (its own commit's, and the head of the pull request merged as it),
before capturing the rest; the base's shots are then kept on this machine for the next pull request on it. It installs Playwright's Chromium shell the first time. `SCENARIOS_ARGS` narrows a run with the scenarios package's own `report` options, such as `--scenarios typical --random 0 --themes light`.

## The guide

`guide` ([`src/report-guide.ts`](src/report-guide.ts), [`src/guide/`](src/guide)) lays the pull request out to be read:
a page per project of the workspace, in the order the projects depend on each other, each page in stages from what the
project installs and serves down to what it stores. Every changed file is in exactly one stage of one page. Nothing in
it is written by hand or by a model: the same commit always makes the same `guide.json`.

A project is laid out by what it holds ([`src/guide/projects.ts`](src/guide/projects.ts)): one with a
`contracts/openapi.json` as an API, one with a React Router route table as a web app, anything else as a library.
The SDK and CLI generated from an API are read with that API's operations, not as pages of their own.

| Stage                   | Files                                               | Worked out from the checkout                                                                                                                                                              |
| ----------------------- | --------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Packages & environment  | `package.json`, configs, `src/env`, `.dev.vars`     | Dependencies that differ (with what a `catalog:` entry stands for), scripts, and names added to or taken from the environment                                                             |
| Operations              | `contracts/`, and the generated SDK and CLI         | Each operation version added, changed or retired, as the `contracts` signoff compares them; the release that froze it; its documentation on both sides; every call of it in the workspace |
| Public API (libraries)  | none: its files are the implementation's            | Each export added, changed or removed, followed through re-exports from the package's `exports`; where the workspace imports and uses it                                                  |
| Routes & middleware     | `src/routes`, `src/middleware`, `src/api`, the app  | Each Hono route touched: the operation it serves, the steps before its handler on both sides, its handler's diffed call tree                                                              |
| Routes & screens (web)  | `src/routes.ts`, `src/routes/`                      | Each URL whose route or module changed, the layouts around it, and the operations it reaches through what it imports                                                                      |
| Configuration, Runtimes | `configuration.ts`; directories with a `runtime.ts` | Only in a project that has runtimes: each runtime's files are read together                                                                                                               |
| Services, Components…   | the rest of `src`                                   | Per changed unit: what uses it, the tables it names, the operations it calls; files ordered nearest the page's entry points first                                                         |
| Database                | `src/db`, `drizzle/`                                | Per migration: its tables, columns and constraints from Drizzle's snapshot; statements that change rows or drop things; a whole-written migration against the one it replaces             |

Operation calls are found in the text (`client.organisations.cameras.create.v2(`), with names bound to part of a
client (`const { create } = client.organisations.cameras`) read as what they stand for.

`--notes` asks an agent for notes on the guide ([`src/guide/notes.ts`](src/guide/notes.ts)), uploaded beside it as
`notes.json`: a few sentences on each page, a line on a stage, and a note with things to check on whichever files,
operations, migrations or exports are worth one. Each page is briefed on its own, with the pull request's description,
the page's stages and its hand-written diffs, and the brief is piped to `claude -p` without tools (or to the command
in `GUIDE_AGENT`, which is given the brief on stdin and prints the notes as JSON). Notes are keyed by what the guide
already lists, and a note on anything else is dropped. The guide is whole without them, and a page the agent fails on
is left without.

The gatekeeper's tests start a Postgres container, so `test` needs Docker running. The control plane's end-to-end
tests also need the relay images, so they are left to
`pnpm --filter @conservationtv/controlplane-tests test`.
