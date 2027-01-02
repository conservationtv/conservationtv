# Relay deployment

Each stack runs on OVH VPSes that were ordered beforehand, one per relay site, reinstalled with Ubuntu 24.04 when the stack first takes them over. Every site runs a MoQ relay, and the relays dial each other in a full mesh; every site also runs an Iroh relay, of which devices are given the first site's. Cloudflare provides DNS; Let's Encrypt provides public TLS certificates. Docker Compose runs the relays.

There are two stacks of this program, each an environment of its own: `prod` (`conservation.tv`), which production services use, and `staging` (`staging.conservation.tv`), which trusted developers use from their local studio API. Each has its own relays, gatekeeper and consumer token. The third environment, local, is docker compose; see [gatekeeper's README](../gatekeeper/README.md#develop).

Each stack also owns gatekeeper's Worker, its PlanetScale Postgres database and Hyperdrive config, and all of its secrets. Gatekeeper's code is uploaded from its build as Worker versions; this stack routes traffic to the deployed version and owns the custom domain and cron trigger. See [Release gatekeeper](#release-gatekeeper).

## Configure and deploy

From the repository root:

```sh
pnpm install
pnpm --filter @conservationtv/controlplane-infrastructure build
cd apps/controlplane/infrastructure
```

Use the repository's [Pulumi credentials workflow](../../../docs/infra/pulumi.md) for the commands below. From this directory, the wrapper is `op run --env-file=../../../.env.pulumi -- pulumi …`.

```sh
pulumi stack select prod                             # or: pulumi stack init staging, the first time
pulumi config set domain example.com
pulumi config set zoneId CLOUDFLARE_ZONE_ID
pulumi config set acmeEmail ops@example.com
pulumi config set gatekeeperDomain gatekeeper.example.com
pulumi config set planetscaleOrganization conservationtv
pulumi preview
pulumi up
```

Gatekeeper's `/admin` (the admin UI and API) is open to every member of the Cloudflare account, whatever their role in
it, and needs no configuration. The stack creates a self-hosted Access application on `<gatekeeperDomain>/admin` with
two policies: members of the account, who sign in with their Cloudflare account, and a service token
(`gatekeeperAdminServiceToken`, for this stack's own automation and the CLI). Signing in with a Cloudflare account is
an identity provider of the account's Zero Trust organisation, shared by every stack: the first stack to run makes it
if the account has none, and it is kept when a stack is destroyed. Gatekeeper receives the organisation's team domain
and the application's audience as `ACCESS_TEAM_DOMAIN` and `ACCESS_AUD`, and verifies every admin request's Access JWT
against them. The account must have a Zero Trust organisation, and the Cloudflare token must be able to read it and
edit Access identity providers, applications and policies.

Each stack lists its relay sites in `relaySites` (`Pulumi.<stack>.yaml`): each `{ site, vps, region, latitude,
longitude, capacityKbps }` is a machine named `moq-<site>` whose MoQ relay is at `moq.<site>.nodes.<domain>`. `vps` is
the VPS's OVH service name and `region` its datacentre. `capacityKbps` is the VPS's port speed, which OVH does not
meter: 2 Gbit/s for a VPS-3 and 1 Gbit/s for a VPS-2. Gatekeeper's soft budget is 70% of it and its hard budget 90%, of
what the relay receives and sends together. Each machine's CPU and memory have limits of their own, which gatekeeper
reads from the machine every minute (gatekeeper's README, Placement). Gatekeeper receives the list as `MOQ_RELAYS` and places each credential on the nearest
relay with room. Each site's Iroh relay is at `iroh.<site>.nodes.<domain>` on port 8443, since MoQ has 443 on the
machine. Iroh relays are independent, so every device is given the same URL, at `iroh.nodes.<domain>`, which resolves
to the relay in use. This stack makes that record pointing at the first site's relay and then leaves it alone:
gatekeeper moves it to another relay when the one in use stops answering, with a token this stack makes for it that
may edit the zone's DNS records and nothing else. Making that token needs the stack's own Cloudflare token to hold
`User: API Tokens: Edit`.

Each machine also runs Netdata and a Cloudflare Tunnel. Nothing is published through the tunnel: the stack makes two
VPC services on it, Netdata (port 19999) and the Iroh relay's metrics (9090), both on the machine's loopback, and
gatekeeper binds to those to read the machine every minute. Making them needs the stack's Cloudflare token to hold
`Cloudflare Tunnel: Edit` and `Connectivity Directory: Admin` on its account.

| Stack     | Site   | VPS                        | Plan  | Datacentre           | OVH account |
| --------- | ------ | -------------------------- | ----- | -------------------- | ----------- |
| `prod`    | `lim1` | `vps-0de28c5d.vps.ovh.net` | VPS-3 | Germany (Limburg)    | `ovh-eu`    |
| `prod`    | `vin1` | `vps-5d2edc3b.vps.ovh.us`  | VPS-3 | Virginia (Vint Hill) | `ovh-us`    |
| `prod`    | `hil1` | `vps-5e933310.vps.ovh.us`  | VPS-2 | Oregon (Hillsboro)   | `ovh-us`    |
| `staging` | `gra1` | `vps-ac6da78f.vps.ovh.net` | VPS-3 | Gravelines           | `ovh-eu`    |
| `staging` | `bhs1` | `vps-0a3ccd5f.vps.ovh.ca`  | VPS-2 | Beauharnois          | `ovh-eu`    |
| `staging` | `ldn1` | `vps-1753ec31.vps.ovh.net` | VPS-3 | UK (London)          | `ovh-eu`    |

A VPS belongs to one stack: a second stack naming it would reinstall it under the first.

To add a site, order a VPS and list it. The first `pulumi up` that names a VPS reinstalls it, erasing everything on
it; removing a site from the list leaves its VPS as it is, and its subscription running. OVH's Edge Network Firewall
must stay off for the relays' addresses: enabled, it drops UDP 443, which is QUIC. Each machine has a firewall of its
own instead (nftables), open only to SSH and its relays' public ports.

No provider credential is stack config. The machines are reinstalled through OVH's API as a service account, `pulumi-controlplane`, read from `OVH_CLIENT_ID` and `OVH_CLIENT_SECRET`; its IAM policy (also `pulumi-controlplane`) lets it read and rebuild the `ovh-eu` VPSes above and nothing else, so list a new VPS in the policy before the stack. VPSes in the US belong to a separate OVHcloud US account with a service account and policy of its own, of the same names, read from `OVH_US_CLIENT_ID` and `OVH_US_CLIENT_SECRET`. The Cloudflare provider, the ACME DNS challenge and `cf` all read `CLOUDFLARE_API_TOKEN`, which `.env.pulumi` loads from the `cloudflare_api_token` item in the `conservationtv` 1Password vault. It is a user token, "pulumi controlplane prod (conservation.tv)", with `Zone Read`, `DNS Write` and `Workers Routes Write` on the zone and `Workers Scripts Write`, `Hyperdrive Write`, `Access: Apps and Policies Write` and `Access: Service Tokens Write` on its account. The Cloudflare account is the zone's. The PlanetScale provider reads a service token from `PLANETSCALE_SERVICE_TOKEN_ID` and `PLANETSCALE_SERVICE_TOKEN`; `.env.pulumi` reads both from the `planetscale_service_token` item in the `conservationtv` 1Password vault. The token (`pulumi-controlplane`) has only the organization accesses `create_databases`, `read_databases` and `read_organization`: PlanetScale grants a token full access to the databases it creates, so it controls the gatekeeper databases (`gatekeeper`, `gatekeeper-staging`) and nothing else. `gatekeeperDomain` is the hostname gatekeeper is served on; relays call back to `https://<gatekeeperDomain>`.

Gatekeeper's database is `gatekeeper` in `aws-eu-west-2` on `PS_5_AWS_X86` (PS-5 is only offered on x86 in London; `databaseClusterSize` overrides it). `placement` in gatekeeper's `cloudflare.config.ts` runs the Worker beside it, and must name the same region. Account-wide names (the Worker, its database and Hyperdrive config) are `gatekeeper` for prod and `gatekeeper-<stack>` otherwise; the stack exports the Worker's name as `gatekeeper.workerName`, which the upload reads. The PlanetScale provider creates it with its `main` branch and cannot choose single-node, so it runs as HA (a primary and two replicas). The branch is protected in Pulumi and deletion-protected in PlanetScale. The Worker connects through Hyperdrive as the read/write `gatekeeper` role; migrations run as `gatekeeper_migrate`, which inherits `postgres`. The PlanetScale SDK in `sdks/` is generated by `pulumi package add terraform-provider planetscale/planetscale 1.12.0`; rerun it to upgrade.

Deployment connects to the machines over SSH on port 2222. SSH is key-only and open to any source, so `pulumi up` works from CI as well as a workstation. Relays are named `<service>.<site>.nodes.<domain>`: `https://moq.ldn1.nodes.example.com/` and `https://iroh.ldn1.nodes.example.com:8443/`. The records are DNS-only so clients connect directly to the relays. Each machine raises the UDP socket buffer ceiling to 8 MiB for QUIC.

## Release gatekeeper

Gatekeeper releases like an image: upload a version as the artefact, then deploy it by tag. The [`controlplane` workflow](../../../.github/workflows/controlplane.yml) releases `staging` on every push to `main` that touches the controlplane, the fleet package or the lockfile. `prod` is released by running it by hand (`gh workflow run controlplane -f stack=prod`) on a commit staging already runs. It runs in the GitHub environment named after the stack, which only `main` can deploy to, and:

1. runs `pulumi up` without `gatekeeperVersion`, applying infrastructure changes while keeping the deployed version;
2. applies gatekeeper's migrations as `gatekeeperMigrationUrl`;
3. uploads a version tagged with the commit (`pnpm --filter @conservationtv/gatekeeper upload`), passing this stack's outputs as `STACK_OUTPUT_JSON` for the Hyperdrive binding and `gatekeeperSecrets` as the version's secrets;
4. runs `pulumi up --config gatekeeperVersion=<commit>` to route traffic to it.

`gatekeeperVersion` is not kept in `Pulumi.prod.yaml`. When it is unset, the stack reads the deployed tag from its own last outputs and keeps it, so a `pulumi up` from a workstation never rolls gatekeeper back. To roll back, `pulumi up --config gatekeeperVersion=<earlier commit>`.

The `staging` and `prod` environments each hold `PULUMI_CONFIG_PASSPHRASE`, `PULUMI_STATE_ACCESS_KEY_ID`, `PULUMI_STATE_SECRET_ACCESS_KEY` (the state bucket's credentials, passed to Pulumi as `AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY`), `PLANETSCALE_SERVICE_TOKEN_ID`, `PLANETSCALE_SERVICE_TOKEN`, `CLOUDFLARE_API_TOKEN`, `OVH_CLIENT_ID` and `OVH_CLIENT_SECRET` as secrets, copied from the 1Password items `.env.pulumi` refers to, and `CLOUDFLARE_ACCOUNT_ID` as a variable. `prod` also holds `OVH_US_CLIENT_ID` and `OVH_US_CLIENT_SECRET`, for its US machines. The state backend is the project's `backend.url` in `Pulumi.yaml`; see [Pulumi](../../../docs/infra/pulumi.md). To rotate one, update 1Password and run `op read --no-newline <reference> | gh secret set <NAME> --env <stack> -R conservationtv/conservationtv`.

Secrets reach gatekeeper only with a release. After rotating one here, release to apply it. Uploads keep secrets that are not in the file.

Each stack lists its consumers in `consumers`, a map from namespace to token generation (starting at 1): `prod` for prod, and `staging`, `local` (developers' machines) and `preview` for staging. Gatekeeper keeps its consumers in its database: the stack applies each one through the admin API (`admin.consumers.set`, with the admin service token, in `consumers.ts`) once the deployed version serves it, on every `pulumi up`, and gatekeeper places each consumer's MoQ roots beneath its namespace, so consumers sharing the relays can use the same paths. On the first release with the admin API, infrastructure is applied before the new version is deployed, so each consumer is applied by the release's deploy step, moments after the new version starts serving. Read a token with `pulumi stack output gatekeeperConsumerTokens --show-secrets`. The consumer named after the stack is that stack's studio's `GATEKEEPER_TOKEN`; staging's `local` token lives in 1Password for trusted developers. To rotate one, increment its generation, release, and give its holders the new value: there is no overlap.

MoQ calls `/relays/moq/admission` with its generated relay key as HTTP Basic credentials. Iroh calls `/relays/iroh/admission` with its generated bearer token. Gatekeeper receives the MoQ node list as `MOQ_RELAYS`; each relay names itself by its node (`moq-<site>`) on callbacks.

`moqDirectory` and `irohDirectory` contain the public relay endpoints, and `gatekeeper.moqRelays` the relays as gatekeeper places on them. `sshConfig` and secret `sshPrivateKey` provide administrative access.

## Renewal

Run `pulumi up --refresh` regularly to renew and redistribute public certificates when they have fewer than 30 days left. There is no background renewal service. The MoQ relays have no shared peer credential to rotate: gatekeeper signs each link's token and rotates it through the peer list.

Gatekeeper's MoQ signing keys are generated per generation (`controlplane-moq-<n>`, starting at 1): it signs with the current generation's key and still verifies the previous one's. To rotate, increment `moqSigningKeyGeneration` (`pulumi config set moqSigningKeyGeneration 2`) and push to `main`; tokens signed with the old key keep verifying until they expire. The previous key is dropped at the next rotation, so leave at least `MAX_CREDENTIAL_LIFETIME_SECONDS` (an hour) between rotations.
