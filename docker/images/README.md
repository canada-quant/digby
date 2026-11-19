# Digby-built infrastructure images

Every container in the Digby stack runs an image built from a Dockerfile in this
repository. These five replace the third-party application images the stack used
before:

| Image (`ghcr.io/canada-quant/digby-<name>`) | Replaces | Built from |
| --- | --- | --- |
| `postgres` | `pgvector/pgvector:pg16` | PostgreSQL 16 + pgvector from the PostgreSQL project's apt repository, on Debian 12 |
| `redis` | `redis:7-alpine` | Redis 8 compiled from the upstream source release (sha256-pinned) |
| `caddy` | `caddy:2-alpine` | Caddy compiled from source (stock modules) |
| `docker-socket-proxy` | `tecnativa/docker-socket-proxy` | `main.go` in this directory, on an empty (`scratch`) base |
| `stt` | `ghcr.io/achetronic/parakeet` | the Apache-2.0 Parakeet server pinned to one commit; ASR models **exported during the build** from NVIDIA's official checkpoint |

The base layers are official OS and toolchain images (`debian:bookworm-slim`, and
`golang` / `python` for build stages only). Nothing from a third party runs as an
application.

## Drop-in compatibility

Existing data volumes keep working when an install switches images. Each
`smoke.sh` tests this against the image it replaces:

- **postgres**: same major version (16), the same glibc (Debian 12, so text-index
  collation order is identical), the `en_US.UTF-8` locale, uid/gid 999, and the
  `POSTGRES_*` first-run contract. A volume initialised by
  `pgvector/pgvector:pg16` starts unchanged: rows, text-index order and vector
  search survive, and an `amcheck` B-tree check passes.
- **redis**: Redis 8 reads the Redis 7.4 files that `redis:7-alpine` wrote (RDB v12
  base plus the incremental AOF). Older Redis and Valkey cannot read them. The
  server runs as uid 999.
- **docker-socket-proxy**: the same env-flag contract (`CONTAINERS=1`, `EXEC=1`, …).
  `docker exec` works through it: it is an HTTP upgrade that carries a body, which
  HTTP-layer proxies refuse to upgrade. The proxy also forces one request per
  connection, so nothing unchecked can follow an allowed request.
- **caddy**: the same paths (`/etc/caddy/Caddyfile`, `/data`, `/config`).
- **stt**: the same server, route and port (`POST /v1/audio/transcriptions` on
  `:5092`).

## Build

```bash
docker build -t digby-postgres:dev docker/images/postgres
./docker/images/postgres/smoke.sh digby-postgres:dev
```

To build behind a TLS-inspecting proxy, pass its CA as the optional `extra_ca`
build secret. It is trusted during the build only and never reaches the final
image:

```bash
docker build --secret id=extra_ca,src=/path/to/proxy-ca.pem -t digby-redis:dev docker/images/redis
```

CI (`.github/workflows/own-images.yml`) builds and smoke-tests every image on each
change. `publish-images.yml` publishes them with every release.

## Rollout

`install.sh` downloads the compose file from `main` and pulls `:latest` images. The
compose services therefore switch to these images only **after a release has
published them**; switching first would make every new install fail to pull. For
the same reason, the air-gap bundle builder (`scripts/airgap/build-bundle.sh`)
uses a release's Digby-built image when it exists, and otherwise the upstream
image that release shipped with.

## Not covered yet

- **The coding runner image.** Coding sessions start their sandbox from
  `CODING_RUNNER_IMAGE`, default `node:20`, which the first coding session pulls
  at run time. A Digby-built runner image (and putting it in the air-gap bundle)
  is the next step. Until then, set `CODING_RUNNER_IMAGE` to an image you build
  and host yourself.
