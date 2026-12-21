#!/bin/sh
# Builds the agent from this worktree for the lab's VMs (linux/amd64) into .state/build/ctv-agent, to be
# served at HALAB_AGENT_BINARY_URL. About six minutes after a change; `pnpm lab agents` then runs it on the VMs.
set -eu
root=$(cd "$(dirname "$0")/../../.." && pwd)
cd "$root"
mkdir -p tools/ha-lab/.state/build
docker build -q -f apps/agent/docker/Dockerfile --platform linux/amd64 --target binary \
  --output type=local,dest=tools/ha-lab/.state/build . 2>&1 | tail -20
shasum -a 256 tools/ha-lab/.state/build/ctv-agent | cut -c1-12
