# syntax=docker/dockerfile:1

# The agent (ctv-agent, apps/agent/rust, docs/rust-agent.md) as an image, for linux/amd64 and linux/arm64 (Raspberry
# Pis on a 64-bit OS). Build from the repository root, which holds the Cargo workspace:
#   docker build -f apps/agent/docker/Dockerfile --build-arg VARIANT=lite .
# or `docker compose up --build` from this directory. CI publishes each variant as ghcr.io/conservationtv/agent
# (.github/workflows/release.yml).
#
# Every variant carries MediaMTX and the moq CLI in its cache. Use lite (the default) for gateways.
# Publisher and heavy also include Chromium's system libraries, fonts and Vulkan for native output.
# The agent downloads Vignette itself only when a native output first needs it.
#
# The agent is compiled on the build's own platform and cross-compiled for the target's, so a build for the other
# architecture compiles natively and only the seeding below runs emulated. CI builds each platform on a runner of its
# own architecture, where the two are the same and nothing is cross-compiled or emulated. The base images are pinned
# by digest, which Dependabot bumps (.github/dependabot.yml).

# Debian, glibc, in every stage: the binaries the agent downloads for linux-x64 and linux-arm64 are glibc builds (moq has
# no musl one). The agent is built on bookworm, so it needs no newer glibc than 2.36 and the binary the `binary` stage
# gives also runs on bookworm-based systems (Raspberry Pi OS) outside the image; it runs on trixie as well. Rust at the
# version rust-toolchain.toml pins, so rustup has nothing to install.
FROM --platform=$BUILDPLATFORM rust:1.98.1-slim-bookworm@sha256:ff521445a372125ed4f76e1453a1f8098f2d05332d1601d30db1c1f62757e730 AS build
ARG TARGETARCH
ARG BUILDARCH
# The target's Rust triple, and when it isn't the build's own, a C cross-compiler and libc for it (ring and aws-lc
# compile C) and the linker cargo uses.
RUN case "$TARGETARCH" in \
      amd64) triple=x86_64-unknown-linux-gnu gcc=x86-64-linux-gnu prefix=x86_64-linux-gnu ;; \
      arm64) triple=aarch64-unknown-linux-gnu gcc=aarch64-linux-gnu prefix=aarch64-linux-gnu ;; \
      *) echo "No agent build for $TARGETARCH" >&2; exit 1 ;; \
    esac \
 && echo "$triple" > /triple \
 && if [ "$TARGETARCH" != "$BUILDARCH" ]; then \
      apt-get update \
   && apt-get install --yes --no-install-recommends "gcc-$gcc" "libc6-dev-$TARGETARCH-cross" \
   && rm -rf /var/lib/apt/lists/* \
   && rustup target add "$triple" \
   && env=$(echo "$triple" | tr 'a-z-' 'A-Z_') \
   && { echo "CARGO_TARGET_${env}_LINKER=${prefix}-gcc"; \
        echo "CC_$(echo "$triple" | tr '-' '_')=${prefix}-gcc"; \
        echo "AR_$(echo "$triple" | tr '-' '_')=${prefix}-ar"; } > /cross.env; \
    else \
      touch /cross.env; \
    fi
WORKDIR /src
# Only what the workspace is built from: its manifests, its members (the agent contract among them) and the schema's
# JSON, which build.rs reads. A change elsewhere (the studio's web app, say) reuses the build.
COPY Cargo.toml Cargo.lock rust-toolchain.toml ./
COPY packages/schema/rust packages/schema/rust
COPY packages/schema/json packages/schema/json
COPY packages/versioned-api/rust packages/versioned-api/rust
COPY apps/studio/sdk-rust apps/studio/sdk-rust
COPY apps/agent/sdk-rust apps/agent/sdk-rust
COPY apps/agent/contract apps/agent/contract
COPY apps/agent/rust apps/agent/rust
# A workspace member, so Cargo can load the workspace; it isn't built here.
COPY apps/agent/desktop/src-tauri apps/agent/desktop/src-tauri
# The registry, git checkouts and target directory are cached between local builds; the binary is copied out of the
# cached target directory, its symbols stripped. COPY keeps the context's modification times, which Cargo goes by, so
# a source older than the cached build of another tree would pass for built: the workspace's own sources are touched,
# and only the dependencies come from the cache.
RUN --mount=type=cache,id=agent-cargo-registry,target=/usr/local/cargo/registry \
    --mount=type=cache,id=agent-cargo-git,target=/usr/local/cargo/git \
    --mount=type=cache,id=agent-target-$TARGETARCH,target=/src/target \
    set -a && . /cross.env && set +a \
 && triple=$(cat /triple) \
 && find packages apps -type f -exec touch {} + \
 && CARGO_PROFILE_RELEASE_STRIP=symbols cargo build --locked --release -p ctv-agent --target "$triple" \
 && mkdir -p /out \
 && cp "target/$triple/release/ctv-agent" /out/ctv-agent

# The binary on its own, for `docker build --target binary --output type=local,dest=...` to extract.
FROM scratch AS binary
COPY --from=build /out/ctv-agent /ctv-agent

# Keep the system layer independent of the Rust build. Mesa provides software Vulkan on hosts
# without a GPU. Chromium paints offscreen and needs no display server.
FROM debian:trixie-slim@sha256:8aa5a7bf5a1955bddbe7d74fcdd0b91ab30e74362a8b73af672b0481b35b44a0 AS system
ARG VARIANT=lite
RUN set -eu; \
    set -- ca-certificates tini; \
    case "$VARIANT" in \
      lite) ;; \
      publisher|heavy) \
        set -- "$@" fonts-dejavu-core libvulkan1 mesa-vulkan-drivers libegl1 libgl1-mesa-dri \
          libnss3 libatk1.0-0t64 libatk-bridge2.0-0t64 libcups2t64 libdrm2 libxkbcommon0 \
          libxcomposite1 libxdamage1 libxfixes3 libxrandr2 libgbm1 libpango-1.0-0 libcairo2 libasound2t64 ;; \
      *) echo "Unknown agent variant: $VARIANT" >&2; exit 1 ;; \
    esac; \
    apt-get update; \
    apt-get install --yes --no-install-recommends "$@"; \
    rm -rf /var/lib/apt/lists/*

FROM system AS runtime
COPY --from=build /out/ctv-agent /usr/local/bin/ctv-agent

# The variant's binaries, installed by the agent's own store for the platform being built (`ctv-agent seed`, seed.rs),
# checksums and checks and all. On the target's platform, since it runs what it installs to check its version.
FROM runtime AS binaries
ARG VARIANT=lite
RUN ctv-agent seed "$VARIANT" /out/opt/agent/binaries

FROM runtime
# The cache, owned by root: the agent reads it and never writes to it.
COPY --from=binaries /out/opt/agent/binaries /opt/agent/binaries
# The agent's directory, /app/data, holds the binaries it installs beside MediaMTX's config, certificates and log.
# Mount a volume there so an upgraded container keeps them rather than downloading them again; a new named volume
# starts with this empty directory, owned by the agent's user.
RUN mkdir -p /app/data && chown -R 1000:1000 /app
ENV HOME=/app AGENT_DATA_DIR=/app/data AGENT_BINARY_CACHE=/opt/agent/binaries
WORKDIR /app
USER 1000:1000
# Nothing to expose: the agent dials out to iroh's relays and peers reach it through them, or hole-punch directly. On a
# device, run it on the host's network, so MediaMTX's endpoints are the host's addresses.
# tini as PID 1: it passes `docker stop`'s SIGTERM to the agent, which stops gracefully, and reaps what the agent
# can't, such as a moq that MediaMTX started (runOnInit) and left behind when it exited.
ENTRYPOINT ["/usr/bin/tini", "--", "/usr/local/bin/ctv-agent"]
