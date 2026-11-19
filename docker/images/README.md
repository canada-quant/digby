# Digby-built infrastructure images

Every container in the Digby stack runs an image built from a Dockerfile in this
repository. These replace the third-party application images the stack used
before:

| Image (`ghcr.io/canada-quant/digby-<name>`) | Replaces | Built from |
| --- | --- | --- |
| `postgres` | `pgvector/pgvector:pg16` | PostgreSQL 16 + pgvector from the PostgreSQL project's apt repository, on Debian 12 |
| `redis` | `redis:7-alpine` | Redis 8 compiled from the upstream source release (sha256-pinned) |
| `caddy` | `caddy:2-alpine` | Caddy compiled from source (stock modules) |
| `docker-socket-proxy` | `tecnativa/docker-socket-proxy` | `main.go` in this directory, on an empty (`scratch`) base |
| `stt` | `ghcr.io/achetronic/parakeet` | the Apache-2.0 Parakeet server pinned to one commit; ASR models **exported during the build** from NVIDIA's official checkpoint |
| `coding-runner` | `node:20` (the `CODING_RUNNER_IMAGE` default, see Rollout) | Node.js 20 from the nodejs.org release tarball (sha256-pinned) plus the Debian packages `node:20` installs, on Debian 12, and the coding agent's language servers (sha512-pinned npm tarballs) |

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
- **coding-runner**: a superset of `node:20`: every Debian package it installs
  and every command on its `PATH` (plus `netcat-openbsd` for the dev container's
  `tssh`), the same Node.js build (20.20.2, byte-identical binary), yarn 1.22.22
  and corepack. The default user is root, as in `node:20`: session containers
  are created with `--user 1001:1001` anyway, and the shared dev container's boot
  script needs root. `node` is uid/gid 1000, and the uid-1001 session row the
  harness adds is already there. The smoke runs the harness's own command
  shapes as uid 1001 with no network, and passes against `node:20` too, apart
  from the language-server check (below), which `node:20` cannot pass.

## Language servers (coding-runner)

The coding agent's `lsp_*` tools (definition, references, diagnostics, rename —
`docs/DIGBY_CODE.md`, "Language server") talk to a language server inside the
session container. The coding-runner image ships them, pinned like the rest of
the image: each is an npm registry tarball checked against the registry's own
`dist.integrity` (sha512, base64 → hex in the Dockerfile `ARG`s).

| Package | Version | Why this version |
| --- | --- | --- |
| `typescript-language-server` | 5.3.0 | the last line that runs on Node 20 (6.x needs Node 22) |
| `typescript` | 6.0.3 | the bundled TypeScript, used when a repository has no `node_modules/typescript` of its own; 7.x (the native port) ships no `tsserver.js` |
| `pyright` | 1.1.414 | `pyright-langserver` for Python |

None of the three has a runtime dependency (pyright's only one, `fsevents`, is
macOS-only). They unpack side by side under `/opt/digby-lsp/node_modules`, so the
TypeScript server's own module resolution finds the bundled TypeScript; only
`typescript-language-server` and `pyright-langserver` are linked into
`/usr/local/bin`. To move a version, change its `ARG` pair: the version and the
sha512 of `https://registry.npmjs.org/<name>/-/<name>-<version>.tgz`.

`smoke.sh` checks that both servers start and answer an LSP `initialize` as uid
1001 with no network, in a worktree with no `node_modules/typescript` (so the
TypeScript server has to find the bundled one). On `node:20` (today's
`CODING_RUNNER_IMAGE` default) there are no language servers; every `lsp_*` tool
then answers "language server not available" and the run carries on.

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

The `CODING_RUNNER_IMAGE` default (`node:20`, in `container.service.ts` and
`dev-container.service.ts`) switches to `digby-coding-runner` the same way: only
after a release has published it.

## Not covered yet

- **The coding runner default and the air-gap bundle.** Until the default
  switches (see Rollout), coding sessions start their sandbox from `node:20`,
  which the first coding session pulls at run time, and the air-gap bundle does
  not carry a runner image. To use the Digby-built one now, set
  `CODING_RUNNER_IMAGE=ghcr.io/canada-quant/digby-coding-runner:<release>` once
  a release has published it, or build it yourself.
