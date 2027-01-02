#!/bin/sh
# Signs the lab's account in on the lab's API (dev/api.sh) and keeps its session token in .state/dev-token. The API
# logs the one-time code (OTP_DELIVERY=log): pass the Rex block running it, or the code itself as the second argument.
set -eu
api=http://localhost:6521
email=ha-lab@halab.invalid
origin=${HALAB_WEB_ORIGIN:?set HALAB_WEB_ORIGIN to an origin the API trusts, such as the studio web app this worktree serves}
state=$(cd "$(dirname "$0")/.." && pwd)/.state
curl -fsS -X POST "$api/auth/email-otp/send-verification-otp" -H 'content-type: application/json' -H "origin: $origin" \
  -d "{\"email\":\"$email\",\"type\":\"sign-in\"}" >/dev/null
otp=${2:-}
if [ -z "$otp" ]; then
  rex="/Applications/Rex.app/Contents/Helpers/Rex Server.rex/Contents/MacOS/rex"
  sleep 1
  otp=$("$rex" capture -b "$1" --trim | grep -o '"otp":"[0-9]*"' | tail -1 | grep -o '[0-9]*')
fi
headers=$(mktemp)
curl -fsS -D "$headers" -o /dev/null -X POST "$api/auth/sign-in/email-otp" -H 'content-type: application/json' \
  -H "origin: $origin" -d "{\"email\":\"$email\",\"otp\":\"$otp\"}"
mkdir -p "$state"
(umask 077; grep -i '^set-auth-token:' "$headers" | cut -d' ' -f2 | tr -d '\r\n' > "$state/dev-token")
rm -f "$headers"
# Only global administrators create organisations, and the lab makes its own.
STUDIO_LOCAL_POSTGRES_PORT=5444 pnpm --filter @conservationtv/studio-api grant:global-admin "$email"
echo signed in
