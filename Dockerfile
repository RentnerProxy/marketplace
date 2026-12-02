FROM rust:1.100.0-alpine3.24@sha256:8d0e82abfdf9a38071e07cabc5afba4ddbe077631a80e4e742a760c38beadc33 AS core-sources

WORKDIR /app/core
RUN apk add --no-cache musl-dev
COPY core/Cargo.toml core/Cargo.lock core/rust-toolchain.toml ./
COPY core/src ./src
COPY core/app-catalog/Cargo.toml ./app-catalog/
COPY core/app-catalog/src ./app-catalog/src
COPY core/app-pipeline/Cargo.toml ./app-pipeline/
COPY core/app-pipeline/src ./app-pipeline/src
COPY core/tooling/Cargo.toml ./tooling/
COPY core/tooling/src ./tooling/src
COPY core/ffi/Cargo.toml ./ffi/Cargo.toml
COPY core/ffi/src ./ffi/src

FROM core-sources AS candidate-probe-builder
RUN --mount=type=cache,id=rentnerproxy-marketplace-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=rentnerproxy-marketplace-cargo-musl-smoke-probe,target=/app/core/target,sharing=locked \
    cargo build --release --locked -p marketplace-app-pipeline --no-default-features --features smoke-probe --bin candidate-smoke \
    && cp target/release/candidate-smoke /candidate-smoke

FROM scratch AS candidate-probe
COPY --from=candidate-probe-builder /candidate-smoke /candidate-smoke

# Offline builder for candidates with a Rust backend. It runs Debian 13 like the appliance, and its
# Bun comes from the pinned appliance image that checks and runs the packages.
FROM ghcr.io/rentnerproxy/platform@sha256:6a9ecb2330c20f366590f4c6c1c32441104a44c8435d7858cbef4d9496e07b46 AS candidate-appliance

FROM rust:1.100-slim-trixie@sha256:3b199fd6db7d709274df56565b8f4003f9e30d7bfcff9d53148c86053b7855e2 AS candidate-builder
COPY --from=candidate-appliance /usr/local/bin/bun /usr/local/bin/bun
# Candidates call the toolchain here, without rustup, so rust-toolchain.toml cannot select another one.
RUN ln -s "$(rustc --print sysroot)" /opt/candidate-rust \
    && /opt/candidate-rust/bin/cargo --version \
    && bun --version

FROM core-sources AS core-builder
RUN --mount=type=cache,id=rentnerproxy-marketplace-cargo-registry,target=/usr/local/cargo/registry,sharing=locked \
    --mount=type=cache,id=rentnerproxy-marketplace-cargo-musl-release,target=/app/core/target,sharing=locked \
    cargo build --release --locked --bins -p marketplace-core -p marketplace-app-pipeline \
    && RUSTFLAGS='-C target-feature=-crt-static' cargo build --locked --profile ffi -p marketplace-storage-ffi \
    && mkdir /native \
    && find target/release -maxdepth 1 -type f -name 'marketplace-*' ! -name '*.d' -exec cp '{}' /native/ ';' \
    && cp target/ffi/libmarketplace_storage.so /native/ \
    && test -x /native/marketplace-appliance \
    && test -x /native/marketplace-archive \
    && test -x /native/marketplace-app-pipeline \
    && test -x /native/marketplace-storage

FROM valkey/valkey:9.2.1-alpine@sha256:3ad5a213cb1bc2fd4a113c89b6248a88655a6bf1dda69519d04e03cd3e3d2742 AS valkey-runtime

FROM oven/bun:1.4.5-alpine@sha256:da816670775f4c2b4e990b6b1847cf5540dcdc721a42033dd331ce7a88ba6a3b AS base

WORKDIR /app

FROM postgres:18.7-alpine3.24@sha256:0115267ab5a509022df9319c77be365cef335adb71556c75f60f5360ee247e71 AS postgres-runtime

# Marketplace starts PostgreSQL through its own supervisor and su-exec.
RUN rm -f /usr/local/bin/gosu \
    /usr/local/bin/docker-entrypoint.sh \
    /usr/local/bin/docker-ensure-initdb.sh \
    /usr/local/bin/docker-enforce-initdb.sh

# Copy the filesystem so the appliance controls mounts, ports and startup.
FROM scratch AS runtime-base
COPY --from=postgres-runtime / /

WORKDIR /app

ENV BUN_RUNTIME_TRANSPILER_CACHE_PATH=0 \
    BUN_INSTALL_BIN=/usr/local/bin \
    LANG=C.UTF-8 \
    PGDATA=/data/postgresql/18/docker

COPY --from=base /usr/local/bin/bun /usr/local/bin/bun

RUN apk upgrade --no-cache \
    && apk add --no-cache su-exec tini bash openssl libgcc libstdc++ ca-certificates \
    && addgroup -g 1000 bun \
    && adduser -u 1000 -G bun -s /bin/sh -D bun \
    && addgroup -g 1001 valkey \
    && adduser -u 1001 -G valkey -s /bin/sh -D valkey \
    && ln -s /usr/local/bin/bun /usr/local/bin/bunx \
    && ln -s /usr/local/bin/bun /usr/local/bin/node

COPY --from=valkey-runtime /usr/local/bin/valkey-server /usr/local/bin/valkey-cli /usr/local/bin/
COPY --chmod=755 \
    docker/container-entrypoint.sh \
    docker/container-healthcheck.sh \
    docker/appliance-psql \
    docker/valkey/valkey-entrypoint.sh \
    docker/valkey/valkey-healthcheck.sh \
    /usr/local/bin/

RUN bun --version \
    && postgres --version | grep -E '^postgres \(PostgreSQL\) 18\.' \
    && pg_dump --version | grep -E '^pg_dump \(PostgreSQL\) 18\.' \
    && pg_restore --version | grep -E '^pg_restore \(PostgreSQL\) 18\.' \
    && valkey-server --version && valkey-cli --version

HEALTHCHECK --interval=30s --timeout=15s --start-period=5m --retries=3 \
    CMD ["container-healthcheck.sh"]

ENTRYPOINT ["tini", "--", "container-entrypoint.sh"]
STOPSIGNAL SIGTERM
CMD ["start"]

FROM base AS deps

COPY package.json bun.lock bunfig.toml ./
COPY patches ./patches
RUN export BUN_FEATURE_FLAG_DISABLE_NATIVE_DEPENDENCY_LINKER=1 && \
    if ! bun ci --linker=isolated; then \
        echo "Bun cache is corrupt or download incomplete; retrying with an empty cache."; \
        bun pm cache rm; \
        bun ci --linker=isolated; \
    fi

FROM base AS builder

ARG APP_VERSION
ARG VITE_REALTIME_WS_URL=

RUN test -n "$APP_VERSION"

ENV VITE_APP_VERSION=$APP_VERSION \
    VITE_REALTIME_WS_URL=$VITE_REALTIME_WS_URL

COPY --from=deps /app/node_modules ./node_modules
COPY . .
RUN bun run build

FROM base AS production-deps

COPY package.json bun.lock bunfig.toml ./
COPY patches ./patches
RUN export BUN_FEATURE_FLAG_DISABLE_NATIVE_DEPENDENCY_LINKER=1 && \
    if ! bun ci --linker=isolated --production --omit=peer; then \
        echo "Bun cache is corrupt or download incomplete; retrying with an empty cache."; \
        bun pm cache rm; \
        bun ci --linker=isolated --production --omit=peer; \
    fi

FROM runtime-base AS runner

USER root

ARG APP_VERSION
ARG VITE_REALTIME_WS_URL=

LABEL org.opencontainers.image.title="RentnerProxy Marketplace" \
      org.opencontainers.image.version="$APP_VERSION"

ENV NODE_ENV=production \
    VITE_APP_VERSION=$APP_VERSION \
    VITE_REALTIME_WS_URL=$VITE_REALTIME_WS_URL \
    PORT=3000 \
    INTERNAL_APP_PORT=3002 \
    HOST=0.0.0.0 \
    APP_STORAGE_DIR=/data/storage/public \
    APP_PRIVATE_STORAGE_DIR=/data/storage/private \
    POSTGRES_HOST=127.0.0.1 \
    POSTGRES_PORT=5432 \
    POSTGRES_DB=rentnerproxy_marketplace \
    POSTGRES_USER=postgres \
    VALKEY_URL=redis://127.0.0.1:6379 \
    CONTAINER_LOG_READER_URL=http://127.0.0.1:3004 \
    BACKUP_DIR=/data/backups \
    MAIL_FROM_NAME="RentnerProxy Marketplace"

COPY --from=production-deps /app/node_modules ./node_modules
COPY --from=builder /app/.output ./.output
COPY --from=builder /app/web/drizzle ./web/drizzle
COPY --from=builder /app/package.json ./package.json
COPY LICENSE /app/LICENSE
COPY --from=builder /app/web ./web
COPY --from=builder /app/tsconfig.json ./tsconfig.json
COPY --from=core-builder /native/ /usr/local/bin/

EXPOSE 3000

CMD ["start"]

FROM runtime-base AS core-integration

COPY package.json tsconfig.json bunfig.toml ./
COPY --from=deps /app/node_modules ./node_modules
COPY --from=core-builder /native/ /usr/local/bin/
COPY --from=integration-web ./src ./web/src
COPY core/tests/fixtures ./core/tests/fixtures
ENV NODE_ENV=test \
    CORE_BINARY_DIR=/usr/local/bin \
    CORE_STORAGE_FFI=required
HEALTHCHECK NONE
USER bun
ENTRYPOINT ["bun", "--no-env-file", "test", "--isolate", "--timeout", "30000", "--path-ignore-patterns", "__no_ignore__", ".core.test.ts"]
CMD []

FROM runner AS production
