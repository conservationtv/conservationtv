# Gatekeeper admin

The control plane's admin UI (`@conservationtv/controlplane-admin`): a React single-page app for the gatekeeper's
admin API (`apps/controlplane/gatekeeper/src/routes/admin.ts`), served by the gatekeeper Worker beneath `/admin/`.

- **Relays**: each relay's capacity, budgets, expected load and live sessions, read every 10 seconds.
- **Sessions**: the ledger's open MoQ sessions, by namespace, organisation and node.
- **Consumers**: suspend, resume and delete them, and create one or replace its token.
- **Grants**: the grant audit records, by namespace, organisation, subject and status; revoke one, or all of a
  subject's or organisation's.
- **Usage**: bytes, minutes and sessions per organisation for a month.
- **Quotas**: each organisation's limits against what it uses now; set and remove them.

It is built as the studio web app is (`apps/studio/web`): React Router in framework SPA mode, TanStack Query with
suspense queries, Tailwind and the shared components in `@conservationtv/ui`. It calls the API through the generated
`@conservationtv/controlplane-sdk`, on its own origin.

## Development

Start the gatekeeper (`pnpm --filter @conservationtv/gatekeeper dev`, on 6422), then:

```sh
pnpm --filter @conservationtv/controlplane-admin dev
```

and open <http://localhost:6424/admin/>. The dev server proxies `/admin/api`, `/operations.json` and `/openapi.json`
to the gatekeeper, whose `ADMIN_DEV_IDENTITY` stands in for Cloudflare Access (as `developer@localhost`).

`pnpm --filter @conservationtv/controlplane-admin typecheck` generates the route types and type-checks.

## Build and serving

`pnpm --filter @conservationtv/controlplane-admin build` builds the app into `build/client` (`index.html`, the root's
loading screen, and its assets under `/admin/assets/`) and copies it into the gatekeeper's
`.admin/admin/` (gitignored), replacing what was there. The gatekeeper's Vite config serves `.admin` as the Worker's
static assets, and its `build` and `upload` scripts build this app first.

The Worker answers `/admin/*` itself (`src/app.ts`): an asset where there is one, and `index.html` for every other path,
which the app's router takes from there. `/admin` redirects to `/admin/`.

## Security

Everything beneath `/admin` is behind Cloudflare Access. The Worker also verifies the Access JWT on every request, the
pages as well as `/admin/api/*`, and refuses anything without one. The app sends no credentials of its own: Access's
cookie rides along with its same-origin calls. Tokens are never shown once set: gatekeeper keeps only their digests.
