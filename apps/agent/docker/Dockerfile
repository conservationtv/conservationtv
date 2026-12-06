# syntax=docker/dockerfile:1

# The agent runner as an image, for linux/amd64 and linux/arm64 (Raspberry Pis on a 64-bit OS). Build from the
# repository root, which holds the workspace the runner depends on:
#   docker build -f apps/agent/docker/Dockerfile --build-arg VARIANT=lite .
# or `docker compose up --build` from this directory. CI publishes each variant as ghcr.io/conservationtv/agent
# (.github/workflows/release.yml).
#
# VARIANT is which binaries the image carries in its cache, for its platform (apps/agent/core/src/binaries/variants.ts):
# lite (the default), publisher or heavy. The agent looks there before downloading one, so the image starts without
# fetching anything it carries, and still downloads what it doesn't.

# Each platform is built on its own (CI builds each on a runner of its own architecture), so nothing here is
# emulated. The base images are pinned by digest, which Dependabot bumps (.github/dependabot.yml).

# Debian, glibc, in every stage: the binaries the agent runs for linux-x64 and linux-arm64 are glibc builds (moq has no
# musl one), so the build installs iroh's glibc addon to match. pnpm at the version the repository's package.json
# names, so it is said once.
FROM node:26-trixie-slim@sha256:0266f6c9d930c7e62881a56f737231ea23fc02b0e96703da0784a09032f71389 AS base
RUN apt-get update \
 && apt-get install --yes --no-install-recommends binutils ca-certificates \
 && rm -rf /var/lib/apt/lists/*
COPY package.json /tmp/package.json
RUN npm install --global "$(node -p "require('/tmp/package.json').packageManager")"

# Only what the runner is built from: the workspace's root files, and the packages the runner depends on, found by
# pnpm. This stage runs again whenever anything in the repository changes, but what it copies out is compared by
# content, so a change elsewhere (the studio's web app, say) reuses the install and build below.
FROM base AS context
WORKDIR /src
COPY . .
RUN mkdir -p /manifests /source \
 && cp package.json pnpm-lock.yaml pnpm-workspace.yaml .pnpmfile.cjs /manifests/ \
 && pnpm --filter '@conservationtv/agent-runner...' ls --depth -1 --json \
  | node -e "let s='';process.stdin.on('data',d=>s+=d).on('end',()=>{for(const p of JSON.parse(s))console.log(require('node:path').relative('/src',p.path))})" \
  > /tmp/packages \
 && test -s /tmp/packages \
 && while read -r dir; do \
      mkdir -p "/manifests/$dir" "/source/$dir" \
   && cp "$dir/package.json" "/manifests/$dir/" \
   && cp -R "$dir/." "/source/$dir/"; \
    done < /tmp/packages

# The runner and its workspace dependencies: installed from their manifests and the lockfile alone, so the install is
# reused until one of those changes, then bundled by esbuild into one file. The store is cached between local builds.
FROM base AS build
WORKDIR /repo
COPY --from=context /manifests/ ./
RUN --mount=type=cache,id=pnpm-store,target=/pnpm/store \
    pnpm install --frozen-lockfile --store-dir /pnpm/store --filter '@conservationtv/agent-runner...'
COPY --from=context /source/ ./
RUN pnpm --filter @conservationtv/agent-runner build
# The app: the bundle, WebTransport's native addon for this platform, which the bundle requires from beside it (the
# build copies one there for each platform), and iroh, the one dependency left external for its native addon, with
# only its loader and the addon itself. The bundle imports the loader as @number0/iroh, which may be an alias; the loader requires its addon by
# the addon package's own name. Node ships with debug symbols; stripping them saves a tenth of the image.
RUN mkdir -p /out/app/node_modules/@number0/iroh /out/usr/local/bin \
 && cp apps/agent/runner/dist/index.js /out/app/ \
 && cp apps/agent/runner/dist/web-transport.linux-"$(node -p "process.arch")"-gnu.node /out/app/ \
 && echo '{"type":"module"}' > /out/app/package.json \
 && iroh=$(cd apps/agent/core && node -p "require('node:path').dirname(require.resolve('@number0/iroh/package.json'))") \
 && addon=$(echo "$iroh"-linux-*-gnu) \
 && test -d "$addon" \
 && addon_name=$(node -p "require('$addon/package.json').name") \
 && mkdir -p /out/app/node_modules/"$addon_name" \
 && cp -L "$iroh"/package.json "$iroh"/index.js /out/app/node_modules/@number0/iroh/ \
 && cp -L "$addon"/package.json "$addon"/*.node /out/app/node_modules/"$addon_name"/ \
 && strip -o /out/usr/local/bin/node /usr/local/bin/node \
 && mkdir -p /out/app/data

# The variant's binaries, installed by the agent's own store for the platform being built, checksums and checks and
# all. From the seed script alone (a bundle needing nothing beside it), so they are downloaded again only when it
# changes (a new release in a manifest, say), not with every change to the agent; and another variant reuses the rest.
FROM base AS binaries
COPY --from=build /repo/apps/agent/runner/dist/seed.js /seed.js
ARG VARIANT=lite
RUN node /seed.js "$VARIANT" /out/opt/agent/binaries

# Debian's slim image, for what the agent needs to run its binaries and download any it doesn't carry: glibc and
# libstdc++, tar to unpack them, certificates for MediaMTX and moq, which read the system's (Node has its own), and
# tini. Node beside it: no npm, no package manager left behind.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0
RUN apt-get update \
 && apt-get install --yes --no-install-recommends ca-certificates tini \
 && rm -rf /var/lib/apt/lists/*
COPY --from=build /out/usr/local/bin/node /usr/local/bin/node
# The cache, owned by root: the agent reads it and never writes to it.
COPY --from=binaries /out/opt/agent/binaries /opt/agent/binaries
# The agent's directory, data/, holds the binaries it installs beside MediaMTX's config, certificates and log. Mount
# a volume there so an upgraded container keeps them rather than downloading them again; a new named volume starts
# with this empty directory, owned by the agent's user.
COPY --from=build --chown=1000:1000 /out/app /app
ENV NODE_ENV=production HOME=/app AGENT_BINARY_CACHE=/opt/agent/binaries
WORKDIR /app
USER 1000:1000
# Nothing to expose: the agent dials out to iroh's relays and peers reach it through them, or hole-punch directly. On a
# device, run it on the host's network, so MediaMTX's endpoints are the host's addresses.
# tini as PID 1: it passes `docker stop`'s SIGTERM to Node, where close-with-grace stops the agent gracefully, and reaps
# what Node can't, such as a moq that MediaMTX started (runOnInit) and left behind when it exited.
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/node", "index.js"]
