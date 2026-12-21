#!/bin/sh
# This worktree's studio API for the lab: staging mode (staging's gatekeeper and relays), the lab's own database
# (docker-compose.yml here), on port 6521, which devnet publishes as ha-api.ctv on the tailnet.
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"
set -a
[ ! -f .env.staging.local ] || . ./.env.staging.local
STUDIO_LOCAL_POSTGRES_PORT=5444
STUDIO_LOCAL_POOLED_PORT=6444
GATEKEEPER_URL=https://gatekeeper.staging.conservation.tv
set +a
docker compose -f tools/ha-lab/dev/docker-compose.yml up -d --wait
cd apps/studio/api
pnpm bundle
pnpm db:migrate
exec pnpm exec cf dev --mode staging -- --port 6521 --strictPort
