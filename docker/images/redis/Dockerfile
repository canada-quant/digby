# syntax=docker/dockerfile:1
#
# digby-redis — Redis built from the upstream source release by Digby (no
# third-party application image). Replaces redis:7-alpine, which ran Redis
# 7.4: its AOF/RDB files (RDB v12) only load in Redis >= 7.4, so this builds
# the Redis 8 line (AGPLv3 option, compatible with Digby's own licence), which
# reads them unchanged (core server only: the optional Redis 8 modules —
# search, JSON, bloom, timeseries — are not built; Digby uses none of them).
# The redis user is uid/gid 999 like the image it
# replaces, so an existing /data volume stays readable.
ARG DEBIAN_BASE=debian:bookworm-slim

FROM ${DEBIAN_BASE} AS build
ARG REDIS_VERSION=8.10.3
# sha256 from https://github.com/redis/redis-hashes (the project's own list).
ARG REDIS_SHA256=edde778f6bdee7581e42fc139ca9e07e2822212092f7501f99989656e3629d02
# Optional build secret `extra_ca` (TLS-inspecting proxy), build stage only.
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl build-essential pkg-config; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    curl -fsSL -o /tmp/redis.tar.gz "https://download.redis.io/releases/redis-${REDIS_VERSION}.tar.gz"; \
    echo "${REDIS_SHA256}  /tmp/redis.tar.gz" | sha256sum -c -; \
    mkdir -p /usr/src/redis; tar -xzf /tmp/redis.tar.gz -C /usr/src/redis --strip-components=1; \
    # Protected mode off by default, as in the image this replaces (redis:7-alpine
    # patches the same line): with no password, upstream's default refuses every
    # client that is not on loopback, so the backend and worker in other
    # containers or pods were dropped right after connecting (found by the
    # helm-kind run). Access is limited by the network (compose network, the
    # chart's NetworkPolicy), not by Redis. The greps fail the build if the line
    # moves.
    grep -E '^ *createBoolConfig[(]"protected-mode",.*, *1 *,.*[)],$' /usr/src/redis/src/config.c; \
    sed -ri 's!^( *createBoolConfig[(]"protected-mode",.*, *)1( *,.*[)],)$!\10\2!' /usr/src/redis/src/config.c; \
    grep -E '^ *createBoolConfig[(]"protected-mode",.*, *0 *,.*[)],$' /usr/src/redis/src/config.c; \
    make -C /usr/src/redis/src -j"$(nproc)" BUILD_TLS=no USE_SYSTEMD=no MALLOC=jemalloc; \
    make -C /usr/src/redis/src install PREFIX=/opt/redis; \
    /opt/redis/bin/redis-server --version

FROM ${DEBIAN_BASE}
RUN set -eux; \
    groupadd -r -g 999 redis; \
    useradd -r -g redis -u 999 --home-dir=/data --shell=/usr/sbin/nologin redis; \
    mkdir -p /data; chown redis:redis /data
COPY --from=build /opt/redis/bin/ /usr/local/bin/
COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh
VOLUME /data
WORKDIR /data
EXPOSE 6379
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["redis-server"]
