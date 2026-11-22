# syntax=docker/dockerfile:1
#
# digby-lite — the whole of Digby in ONE container (roadmap SEC-5). Built by
# Digby from this repository on Debian 12; no third-party application image.
#
#   tini        PID 1, from Debian (reaps zombies, forwards signals)
#   supervisor  backend/src/lite/supervisor.ts, as root: prepares the volume,
#               generates the secrets on first boot, starts and stops the rest
#   PostgreSQL  16 + pgvector from the PostgreSQL project's apt repository, the
#               exact build docker/images/postgres ships (same Debian 12 glibc,
#               en_US.UTF-8, uid/gid 999, and its own entrypoint) — so the data
#               directory is a drop-in for the full stack's database volume.
#               Bound to 127.0.0.1, run as uid 999.
#   backend     Express API + the durable cron tier in ONE Node process, with the
#               in-process Redis store (REDIS_URL=memory://) — no Redis server.
#               127.0.0.1:4000, uid 1001.
#   frontend    Next.js standalone server, 127.0.0.1:3000, uid 1001.
#   proxy       the one published port, :8080 (/api/* → backend, rest → frontend),
#               uid 1001.
#
# Node.js 20 is the nodejs.org release tarball, sha256-pinned (the pins the
# coding-runner image uses). Build from the REPOSITORY ROOT:
#   docker build -f docker/images/lite/Dockerfile -t digby-lite:dev .
#   ./docker/images/lite/smoke.sh digby-lite:dev
# Behind a TLS-inspecting proxy, pass its CA as the build-only secret `extra_ca`
# (trusted during the build, never in the image):
#   docker build --secret id=extra_ca,src=/path/to/ca.pem -f docker/images/lite/Dockerfile .
# Run: docs/DIGBY_LITE.md.
ARG DEBIAN_BASE=debian:bookworm-slim

# ── Node.js 20 (nodejs.org tarball, sha256-pinned) ───────────────────────────
FROM ${DEBIAN_BASE} AS node
ARG NODE_VERSION=20.20.2
# sha256 from https://nodejs.org/dist/v20.20.2/SHASUMS256.txt (the release's own list).
ARG NODE_SHA256_X64=df770b2a6f130ed8627c9782c988fda9669fa23898329a61a871e32f965e007d
ARG NODE_SHA256_ARM64=73093db209e4e9e09dd7d15a47aeaab1b74833830df03efa5f942a1122c5fa71
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl xz-utils; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    case "$(dpkg --print-architecture)" in \
      amd64) node_arch=x64; node_sha=${NODE_SHA256_X64} ;; \
      arm64) node_arch=arm64; node_sha=${NODE_SHA256_ARM64} ;; \
      *) echo "no pinned Node.js build for $(dpkg --print-architecture)" >&2; exit 1 ;; \
    esac; \
    curl -fsSL -o /tmp/node.tar.xz "https://nodejs.org/dist/v${NODE_VERSION}/node-v${NODE_VERSION}-linux-${node_arch}.tar.xz"; \
    echo "${node_sha}  /tmp/node.tar.xz" | sha256sum -c -; \
    mkdir -p /opt/node; \
    tar -xJf /tmp/node.tar.xz -C /opt/node --strip-components=1 --no-same-owner; \
    rm -f /tmp/node.tar.xz; \
    /opt/node/bin/node --version

# ── build base: Debian + Node + npm (build stages only) ──────────────────────
FROM ${DEBIAN_BASE} AS buildbase
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates openssl; \
    rm -rf /var/lib/apt/lists/*
COPY --from=node /opt/node /usr/local
WORKDIR /src

# ── backend: compile, and the runtime dependency tree ────────────────────────
FROM buildbase AS backend-build
WORKDIR /src/backend
COPY backend/package.json backend/package-lock.json ./
COPY backend/prisma ./prisma
RUN --mount=type=secret,id=extra_ca,required=false --mount=type=cache,id=npm-lite-backend,target=/root/.npm set -eux; \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --no-audit --no-fund
COPY backend/tsconfig.json backend/tsconfig.build.json backend/prisma.config.ts backend/openapi.json ./
COPY backend/src ./src
ENV NODE_OPTIONS="--max-old-space-size=4096"
RUN set -eux; npx prisma generate; npm run build; test -f dist/lite/supervisor.js

FROM buildbase AS backend-deps
WORKDIR /src/backend
COPY backend/package.json backend/package-lock.json ./
COPY backend/prisma ./prisma
COPY backend/prisma.config.ts ./
# --omit=dev keeps the prisma CLI: it is an optional peer of @prisma/client, so
# the lockfile marks it devOptional (the check below fails the build if that
# ever changes — Lite applies its migrations at start with this CLI).
RUN --mount=type=secret,id=extra_ca,required=false --mount=type=cache,id=npm-lite-backend,target=/root/.npm set -eux; \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --omit=dev --no-audit --no-fund; \
    node node_modules/prisma/build/index.js --version; \
    # musl builds of native modules never load on this glibc image
    rm -rf node_modules/.cache node_modules/@*/*-linux-*-musl node_modules/@*/*-linuxmusl-*
COPY --from=backend-build /src/backend/node_modules/.prisma ./node_modules/.prisma

# ── frontend: Next.js standalone, hostname-portable (relative /api) ─────────
FROM buildbase AS frontend-build
WORKDIR /src/frontend
COPY frontend/package.json frontend/package-lock.json ./
RUN --mount=type=secret,id=extra_ca,required=false --mount=type=cache,id=npm-lite-frontend,target=/root/.npm set -eux; \
    if [ -s /run/secrets/extra_ca ]; then export NODE_EXTRA_CA_CERTS=/run/secrets/extra_ca; fi; \
    npm ci --no-audit --no-fund
COPY frontend/ ./
ARG DEPLOY_SHA=
# The published frontend image's build arguments (publish-images.yml): a RELATIVE
# API base so one image works on any hostname, the self-host instance kind, and
# no ad or analytics tag compiled in.
ENV NEXT_PUBLIC_API_URL=/api \
    DIGBY_INSTANCE=selfhost \
    NEXT_PUBLIC_GOOGLE_ADS_TAG_DISABLED=1 \
    NEXT_PUBLIC_GOOGLE_ANALYTICS_DISABLED=1 \
    NEXT_PUBLIC_META_PIXEL_DISABLED=1 \
    NEXT_PUBLIC_DEPLOY_SHA=${DEPLOY_SHA} \
    NEXT_TELEMETRY_DISABLED=1 \
    NODE_OPTIONS="--max-old-space-size=4096"
RUN set -eux; \
    npm run build; \
    # The digby.ai-only installers and update feeds never ship in a self-host image (frontend/Dockerfile does the same).
    rm -f public/Digby.dmg public/Digby-Setup.exe public/DigbyAgent.pkg public/digby-imessage-agent.tar.gz public/desktop-latest.json public/windows-latest.json; \
    rm -rf .next/standalone/public .next/standalone/*/public; \
    test -f .next/standalone/server.js

# ── the image ────────────────────────────────────────────────────────────────
FROM ${DEBIAN_BASE}
ARG PG_MAJOR=16
ARG DEPLOY_SHA=
LABEL org.opencontainers.image.revision=$DEPLOY_SHA \
      org.opencontainers.image.source=https://github.com/canada-quant/digby \
      org.opencontainers.image.title="digby-lite"
ENV PG_MAJOR=${PG_MAJOR} \
    LANG=en_US.utf8 \
    NODE_ENV=production \
    DEPLOY_SHA=${DEPLOY_SHA} \
    PATH=/usr/lib/postgresql/${PG_MAJOR}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin

# postgres uid/gid 999 (as digby-postgres, so a full-stack volume and this one
# are interchangeable) BEFORE the package creates its own; digby 1001 runs Node.
RUN set -eux; \
    groupadd -r -g 999 postgres; \
    useradd -r -g postgres -u 999 --home-dir=/var/lib/postgresql --shell=/bin/bash postgres; \
    mkdir -p /var/lib/postgresql; chown -R postgres:postgres /var/lib/postgresql; \
    groupadd -g 1001 digby; \
    useradd -u 1001 -g digby --home-dir=/data/app/home --no-create-home --shell=/usr/sbin/nologin digby

# PostgreSQL + pgvector exactly as docker/images/postgres installs them (PGDG),
# plus tini. Optional build secret `extra_ca`, removed before the layer commits.
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg locales tini; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    localedef -i en_US -c -f UTF-8 -A /usr/share/locale/locale.alias en_US.UTF-8; \
    install -d -m 0755 /usr/share/keyrings; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    mkdir -p /etc/postgresql-common/createcluster.d; \
    echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.d/digby.conf; \
    apt-get install -y --no-install-recommends "postgresql-${PG_MAJOR}" "postgresql-${PG_MAJOR}-pgvector"; \
    apt-get purge -y --auto-remove curl gnupg; \
    rm -f /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates --fresh >/dev/null; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /var/run/postgresql /data; \
    chown -R postgres:postgres /var/run/postgresql; chmod 3777 /var/run/postgresql; \
    postgres --version; tini --version

# Node: the binary only (no npm/npx at run time).
COPY --from=node /opt/node/bin/node /usr/local/bin/node
COPY --from=node /opt/node/LICENSE /usr/local/share/doc/node/LICENSE

# digby-postgres' own first-run entrypoint, byte for byte (POSTGRES_* contract, setpriv to uid 999).
COPY --chmod=0755 docker/images/postgres/docker-entrypoint.sh /usr/local/bin/digby-postgres-entrypoint

# Backend: compiled JS + runtime deps + the schema/migrations; root-owned (the app user cannot rewrite code).
WORKDIR /app/backend
COPY --from=backend-deps /src/backend/node_modules ./node_modules
COPY --from=backend-build /src/backend/dist ./dist
COPY backend/package.json backend/prisma.config.ts backend/openapi.json ./
COPY backend/prisma ./prisma

# Frontend: the standalone server, its static chunks, public/ and the in-app help content.
WORKDIR /app/frontend
COPY --from=frontend-build /src/frontend/.next/standalone ./
COPY --from=frontend-build /src/frontend/.next/static ./.next/static
COPY --from=frontend-build /src/frontend/public ./public
COPY --from=frontend-build /src/frontend/content ./content
# Next writes its image-optimisation cache under .next/cache at run time.
RUN set -eux; mkdir -p .next/cache; chown -R 1001:1001 .next/cache; \
    node -e "require('/app/backend/dist/lite/lite-env.js')"

WORKDIR /app
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=15s --timeout=10s --start-period=300s --retries=4 \
  CMD ["node", "/app/backend/dist/lite/healthcheck.js"]
ENTRYPOINT ["/usr/bin/tini", "--", "node", "/app/backend/dist/lite/supervisor.js"]
