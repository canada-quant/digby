# syntax=docker/dockerfile:1
#
# digby-postgres — PostgreSQL 16 + pgvector, built by Digby (no third-party
# application image). Drop-in for the pgvector/pgvector:pg16 image the stack
# used before, so an EXISTING data volume starts unchanged:
#   - Debian 12 (bookworm): the same glibc as postgres:16, so text-index
#     collation ordering is identical (an Alpine/musl base would corrupt it);
#   - the postgres user is uid/gid 999, the owner of every existing volume;
#   - the en_US.UTF-8 locale existing clusters were initialised with;
#   - PGDATA=/var/lib/postgresql/data and the POSTGRES_USER / POSTGRES_PASSWORD /
#     POSTGRES_DB / POSTGRES_INITDB_ARGS first-run contract, plus
#     /docker-entrypoint-initdb.d/*.sql|*.sh, implemented by our entrypoint.
# Packages come from the PostgreSQL project's own apt repository (PGDG).
ARG DEBIAN_BASE=debian:bookworm-slim
FROM ${DEBIAN_BASE}

ARG PG_MAJOR=16

ENV PG_MAJOR=${PG_MAJOR} \
    LANG=en_US.utf8 \
    PGDATA=/var/lib/postgresql/data \
    PATH=/usr/lib/postgresql/${PG_MAJOR}/bin:$PATH

# uid/gid 999 BEFORE the package creates its own user, so existing volumes
# (owned by 999 under the previous image) stay readable.
RUN set -eux; \
    groupadd -r -g 999 postgres; \
    useradd -r -g postgres -u 999 --home-dir=/var/lib/postgresql --shell=/bin/bash postgres; \
    mkdir -p /var/lib/postgresql; chown -R postgres:postgres /var/lib/postgresql

# Optional build secret `extra_ca`: a PEM bundle trusted DURING THE BUILD ONLY
# (building behind a TLS-inspecting proxy). It is removed before the layer is
# committed and never reaches the final image:
#   docker build --secret id=extra_ca,src=/path/to/ca.pem docker/images/postgres
RUN --mount=type=secret,id=extra_ca,required=false set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl gnupg locales; \
    if [ -s /run/secrets/extra_ca ]; then cp /run/secrets/extra_ca /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates; fi; \
    localedef -i en_US -c -f UTF-8 -A /usr/share/locale/locale.alias en_US.UTF-8; \
    install -d -m 0755 /usr/share/keyrings; \
    curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc | gpg --dearmor -o /usr/share/keyrings/pgdg.gpg; \
    echo "deb [signed-by=/usr/share/keyrings/pgdg.gpg] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list; \
    apt-get update; \
    # Keep the packaged cluster tooling from creating a default cluster.
    mkdir -p /etc/postgresql-common/createcluster.d; \
    echo 'create_main_cluster = false' > /etc/postgresql-common/createcluster.d/digby.conf; \
    apt-get install -y --no-install-recommends "postgresql-${PG_MAJOR}" "postgresql-${PG_MAJOR}-pgvector"; \
    apt-get purge -y --auto-remove curl gnupg; \
    rm -f /usr/local/share/ca-certificates/digby-build-extra.crt; update-ca-certificates --fresh >/dev/null; \
    rm -rf /var/lib/apt/lists/*; \
    mkdir -p /docker-entrypoint-initdb.d /var/run/postgresql "$PGDATA"; \
    chown -R postgres:postgres /var/run/postgresql "$PGDATA"; \
    chmod 3777 /var/run/postgresql; chmod 700 "$PGDATA"

COPY --chmod=0755 docker-entrypoint.sh /usr/local/bin/docker-entrypoint.sh

VOLUME /var/lib/postgresql/data
STOPSIGNAL SIGINT
EXPOSE 5432
ENTRYPOINT ["docker-entrypoint.sh"]
CMD ["postgres"]
