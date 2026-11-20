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
| `stt` | `ghcr.io/achetronic/parakeet` | the Apache-2.0 Parakeet server pinned to one commit; ASR models **exported during the build** from NVIDIA's official checkpoint; plus Digby's speaker diarization (`speakers/`, `overlay/`, `patches/`) with the 3D-Speaker CAM++ speaker-embedding model (Apache-2.0, sha256-pinned) baked in |
| `coding-runner` | `node:20` (the `CODING_RUNNER_IMAGE` default, see Rollout) | Node.js 20 from the nodejs.org release tarball (sha256-pinned) plus the Debian packages `node:20` installs, on Debian 12, and the coding agent's language servers (sha512-pinned npm tarballs), plus the chat code interpreter's hash-pinned Python data libraries |
| `lite` | — (new: the whole product in one container, roadmap SEC-5) | Debian 12 + the `postgres` image's PostgreSQL 16 + pgvector (PGDG) and its entrypoint, Node.js 20 from the nodejs.org tarball (the `coding-runner` pins), `tini` from Debian, and the backend + frontend built from this repository; see [Digby Lite](#digby-lite-one-container) |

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
  `:5092`). A request without `diarize=true` is answered byte for byte as
  before. Speaker diarization is an addition: `diarize=true` (with optional
  `num_speakers` / `min_speakers` / `max_speakers`) returns speaker-labelled
  segments, and `GET /v1/audio/capabilities` advertises it (see
  [STT speaker diarization](#stt-speaker-diarization)).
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

## The chat code interpreter (coding-runner)

The coding runner is also the image of the chat code interpreter: the
`run_python` chat tool runs Python in a per-chat sandbox started from it
(`backend/src/modules/crossmodel/coding/chat-python-sandbox.ts`; user guide:
`docs/CODE_INTERPRETER.md`). For it, the image carries a data-analysis set on
Debian's Python 3.11: **numpy, pandas, matplotlib, openpyxl and pyarrow**, and
the packages they depend on.

- **Pinned by hash.** `coding-runner/data-requirements.txt` lists every wheel
  with its version and the sha256 PyPI publishes, for x86_64 and aarch64. A build
  stage installs them with `pip install --require-hashes --only-binary=:all:
  --no-deps`, so a file whose hash is not listed, a source build, or an unlisted
  dependency fails the build. pip itself never reaches the final image; the
  installed tree is copied in and put on Python's path with a `.pth` file. To
  bump a library, change its version, replace its hashes from
  `https://pypi.org/pypi/<name>/<version>/json`, rebuild and run the smoke.
- **Why wheels, not Debian packages.** Debian 12's `python3-fonttools` (a
  matplotlib dependency) pulls scipy, sympy and pythran, whose build
  dependencies added about 550 MB to the image; the wheels add about 200 MB.
- **How the sandbox runs it.** No network, uid 1001, a read-only root with
  in-memory `/work` (1 GB) and `/tmp`, 2 GB of memory with no swap, one CPU,
  256 processes, no capabilities. The program arrives on stdin and runs under
  `timeout` inside the container. `smoke.sh` section 3 creates a container with
  exactly those flags and checks the libraries (a chart, an xlsx and a parquet
  round trip), that the network and the root are unreachable, and that the
  wall-clock kill answers 124.
- **Which image the sandbox uses.** `CHAT_PYTHON_IMAGE`, else a
  `CODING_RUNNER_IMAGE` that is this image, else
  `ghcr.io/canada-quant/digby-coding-runner:latest`. It never falls back to
  `node:20`, which has none of the libraries.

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

## STT speaker diarization

`docker/images/stt` adds "who said what" to the Parakeet server, with no
hosted dependency and nothing fetched at run time:

- **Model.** `3dspeaker_speech_campplus_sv_zh_en_16k-common_advanced.onnx`
  (3D-Speaker CAM++, Apache-2.0, ModelScope
  `iic/speech_campplus_sv_zh_en_16k-common_advanced`, as exported by
  sherpa-onnx). It is 28 MB and gives 192-dim embeddings. The `speaker`
  build stage downloads it from the sherpa-onnx release (`SPEAKER_MODEL_URL`)
  and checks `SPEAKER_MODEL_SHA256`. It is baked in at
  `/models/speaker/embedding.onnx`. An air-gapped build host points
  `SPEAKER_MODEL_URL` at its own mirror. Any sherpa-onnx speaker-embedding
  model (WeSpeaker, ERes2Net) can be swapped in the same way: the server reads
  the model's own metadata for its input scaling.
- **Code.** `speakers/` is the diarizer, a Go package with its own `go.mod`
  so `cd docker/images/stt/speakers && go test ./...` runs without Docker or
  the parakeet tree. It holds the Silero VAD speech regions, the windows, the
  Kaldi fbank (pinned against kaldi-native-fbank), the ONNX embeddings, the
  average-linkage clustering and the word-to-speaker assignment.
  `overlay/internal/server/digby_speakers.go` holds the `diarize=true`
  handler and `GET /v1/audio/capabilities`. `patches/parakeet-speakers.patch`
  is the few lines that wire both into the upstream server. The build
  copies them in, applies the patch, then runs `go vet` and `go test` on
  both packages before `go build`. If a new `PARAKEET_COMMIT` breaks the
  patch, the build fails.
- **Why in-process (and not a sidecar).** The server already decodes the
  audio and has per-word timings from the decoder. The diarizer runs beside
  the transcription on the same samples, in the same ONNX Runtime and the
  same port. A sentence that spans a change of speaker is split at the word,
  which a sidecar working from segment timings could not do.
- **Upstream's own diarizer.** The pinned parakeet commit also ships an
  optional NVIDIA Nemotron-3-Diarization path (`-enable-diarization`). This
  image does not bake that model in. The Digby path takes `diarize=true`
  whenever its model is present.

Smoke (`smoke.sh`) checks that the capabilities route reports diarization
and that `diarize=true` answers the speaker JSON. When the host can fetch
parakeet's two-voice test clip (pinned by commit and sha256), it also checks
that the clip comes back as exactly two speakers alternating A, B, A, B.
Tuning and the API are in [docs/VOICE.md](../../docs/VOICE.md#for-admins).

## Digby Lite (one container)

`docker/images/lite` is the one image that is not a building block of the
compose stack: it is the whole product, for installs that want one container
and one volume (user guide: [docs/DIGBY_LITE.md](../../docs/DIGBY_LITE.md)).

- **Build context is the repository root.** It compiles the backend and the
  frontend, so `docker build -f docker/images/lite/Dockerfile .`.
  `Dockerfile.dockerignore` next to the Dockerfile is its allowlist; nothing
  else from the tree reaches the build.
- **Same conventions.** Debian 12 base, pinned inputs (the Node.js tarball's
  sha256, the PGDG packages `postgres` installs), the optional `extra_ca`
  build secret, `node:20`-free build stages, and a `smoke.sh` that `own-images.yml`
  runs.
- **PostgreSQL is the `postgres` image's.** The same packages and locale, uid/gid
  999, and its `docker-entrypoint.sh` copied byte for byte (as
  `digby-postgres-entrypoint`), so a Lite data directory is a drop-in for the
  stack's database volume. Lite only adds `-c listen_addresses=127.0.0.1` on the
  command line.
- **No Redis server.** The backend runs with `REDIS_URL=memory://`, the in-process
  store in `backend/src/config/redis-memory.ts`. That is correct only because
  Lite runs the web and cron tiers in one process.
- **Users.** `tini` (PID 1) and the supervisor run as root; PostgreSQL as 999; the
  backend, frontend and proxy as 1001. Only `:8080` listens on a non-loopback
  address.

`smoke.sh` boots a fresh volume with only an admin email. It checks that
secrets are generated 0600 and root-only, that migrations run before the
server, the uids, and that only `:8080` listens publicly. It then registers
and logs in the first admin, checks the setup checklist's Lite rows and the
coding 503, and checks the login lockout and the auth rate limiter on the
in-process store. Finally it checks that a restart keeps the secrets, data and
tokens, and that `docker stop` shuts PostgreSQL down cleanly.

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
- **The chat code interpreter's image on an air-gapped host.** The sandbox
  pulls its image on first use like the coding runner does; an air-gapped
  install must load it and set `CHAT_PYTHON_IMAGE` to the loaded ref.
