# syntax=docker/dockerfile:1
# Build stage
FROM node:20-alpine AS build

# ── Source revision provenance (ticket b37bf85f, 2026-11-06) ────────────────
# The commit this image was built from. Two consumers, both of which used to
# have NOTHING to answer "which revision is this container running?":
#   • the OCI label org.opencontainers.image.revision (readable from the image
#     with `docker image inspect` — works even before the container starts);
#   • DEPLOY_SHA, baked into the production stage below, which the backend
#     reports on GET /api/health as `revision` (app.ts → platform/build-revision).
# Default is EMPTY, not a fake sha: an unstamped local `docker build` then
# reports null ("unknown") rather than a plausible-looking lie.
ARG DEPLOY_SHA=
# Source URL is a constant, not a knob: it names the PUBLIC repo the image
# came from and is never instance-specific, so an operator setting it could
# only make the label lie.
LABEL org.opencontainers.image.revision=$DEPLOY_SHA \
      org.opencontainers.image.source=https://github.com/canada-quant/digby \
      org.opencontainers.image.title="digby-backend"

WORKDIR /app

COPY package*.json ./
COPY prisma ./prisma/

# npm cache mount (see frontend/Dockerfile) — persists across deploys.
RUN --mount=type=cache,id=npm-backend,target=/root/.npm npm ci

COPY . .

RUN npm run prisma:generate
# Heap headroom for tsc (2026-10-04): the backend program outgrew Node's
# ~2 GB default old-space ceiling (deploy run 37184912588 on 5ff43f4f:
# "FATAL ERROR: Reached heap limit ... 2018.7 (2086.4) MB" — same tree's
# tsc passed on the 2× larger CI runner, so the box-local docker build with
# its default heap is the binding constraint). 4 GB matches the repo's
# selfhost convention (NODE_OPTIONS=--max-old-space-size=2560 there; this
# build stage is the heavier one) and fits the 7.6 GiB prod boxes with room
# for the concurrent frontend image build.
ENV NODE_OPTIONS="--max-old-space-size=4096"
RUN npm run build

# Production stage
FROM node:20-alpine AS production

WORKDIR /app

# git: required by the Digby Code agentic-coding module (repo clone + per-session
# git worktrees). openssh-client lets git use SSH remotes if ever needed.
# su-exec: the entrypoint fixes coding-workspace volume ownership as root, then
# drops to the nodejs app user.
RUN apk add --no-cache git openssh-client su-exec bash docker-cli

# youtube_pipe slow path (audio for videos without captions): yt-dlp needs an
# external JS runtime for YouTube player challenges since 2025-11 — Deno is the
# officially recommended one. musl-native pieces ONLY (Alpine has no glibc —
# the gnu-linked yt-dlp_linux/deno zip binaries will not run here): yt-dlp's
# musllinux static binary + Deno from Alpine community. yt-dlp is PINNED —
# `latest` makes deploy builds nondeterministic, and YouTube breakage means
# this wants a deliberate bump every few months. A failed download fails the
# BUILD on purpose: a silently missing binary degrades the pipe to
# captions-only at runtime, which is much harder to notice than a red build.
#
# ── BOUNDED RETRY on the asset fetch (ticket 10a3a517, 2026-11-08) ──────────
# This fetch used to be ONE `wget`. When the GitHub release CDN answered
# `HTTP 504 Gateway Time-out` the whole backend image build died, the blue-green
# wave failed, and — because red-window-guard.yml blocks every merge to main
# while main's latest completed deploy is red — ONE CDN hiccup froze the FLEET's
# merge queue. Measured: deploy runs 42465096300 / 42466833865 / 42470837536 all
# died here; the identical URL served HTTP 200 / 40,731,592 bytes from an
# ordinary container at the same moment. Reproduced again from a coding
# container while writing this: the pinned URL returned `HTTP 503` (107-byte
# body) on 2026-11-08T10:42Z. Sibling runs show the SAME host re-serving the
# asset fine minutes later — a flaky edge, not a bad pin.
#
# There IS an outer build-level retry (scripts/deploy/build-retry.sh, 3 attempts,
# 20 s/40 s backoff) and it DID fire — three `compose build` attempts at
# 09:12:12 / 09:12:50 / 09:13:36 in run 42465096300, each dying on the same
# one-shot `wget`. Its regex matches, so the wrapper is NOT blind to a 504; it
# simply lost.
#
# ── THE BUDGET, ARGUED AGAINST THE MEASURED WINDOW (this is the load-bearing
#    part; a retry that buys less than the observed outage is theatre) ────────
# MEASURED OUTAGE — TWO windows, and the SECOND one is the binding constraint.
# (1) The original three waves each failed inside a ~83 s window of 504s (run
#     42465096300: 09:12:27 / 09:12:54 / 09:13:50; run 42466833865 independently:
#     09:48:35 / 09:49:12 / 09:49:58). So ~83 s of coverage, spread over 3
#     EXPENSIVE whole-image attempts, was insufficient.
# (2) This block was first written against (1). Run 42477523411 then measured a
#     MUCH longer wobble — 504s at 11:59:14, 12:01:41 and 12:04:30, i.e. the CDN
#     stayed bad for 316 s (~5.3 min) across three whole-image attempts. THAT is
#     the number the default must clear, and 83 s no longer is.
# PER-ATTEMPT LATENCY IS SERVER-CONTROLLED, and the first draft of this comment
# got it wrong: it assumed ~15-22 s per failed attempt (from the fast-failing
# logs above). Run 42477523411 shows a failing attempt actually BLOCKS for
# 110.4 / 118.0 / 118.4 s (from "OK: 158.1 MiB in 49 packages" / deno installed,
# i.e. the start of the wget, to the 504 line) — mean 115.6 s, max 118.4 s. So an
# attempt-count cap alone is NOT a bounded cost: 6 tries of a HANGING CDN is
# ~814 s (6 × 115.6 s + 120 s of sleeps ≈ 13.6 min), which would eat the wave's
# remaining headroom. Hence the SECOND bound below.
#
# WHAT THIS LOOP BUYS, against (2): ~400 s of fetch covers the 316 s measured
# window, and because the outer wrapper STILL retries this build 3× on a
# transient signature, the combined coverage before a wave can fail is ~3 × the
# budget ≈ 20 min of CDN wobble. Each roll is ALSO far cheaper than before: this
# loop re-asks one URL, while the outer wrapper tears down and rebuilds the
# whole image.
# THE REAL CEILINGS, verified at source rather than assumed (the first draft of
# this comment claimed a `timeout 1800`-wrapped build — WRONG, and corrected
# here): `timeout 1800` in .github/workflows/deploy.yml:580 wraps the BACKGROUND
# PREBUILD (prebuild-inactive.sh) whose failure only warns. This deploy's OWN
# build runs inside the wave-level
# `timeout --signal=TERM --kill-after=30 3300 bash deploy-blue-green.sh`
# (deploy.yml:625), and a healthy wave already consumes ~46 min of that 3300 s,
# i.e. ~9 min (~540 s) of headroom. So the fetch must fit under ~540 s or a dead
# CDN turns a NAMED build failure into an opaque wave timeout.
# HENCE TWO BOUNDS, not one: YTDLP_FETCH_TRIES caps attempts, and
# YTDLP_FETCH_BUDGET_SEC (default 300 s) caps TOTAL elapsed wall clock in the
# loop — whichever bites first. Size the budget from the WORST CASE, not from
# the nominal value: the check runs AFTER an attempt returns, so a build can
# spend `budget` PLUS one in-flight hang. With 300 s + 118.4 s (the MAX measured
# hang, not the mean) ≈ 418 s (~7.0 min) that sits under the ~540 s headroom with
# ~120 s to spare, and still covers the 316 s measured window inside a SINGLE
# build (so even the first outer attempt now outlasts the whole outage that
# killed three of them). A 420 s budget was considered and REJECTED for exactly
# this reason — 420 + 118 = 538 s leaves ~2 s of margin, i.e. it would trade an
# opaque wave timeout for a slightly later one.
#
# BOTH bounds are live, in different regimes — this is deliberate, not vestigial:
#   * FAST-FAIL CDN (a 5xx in <1 s, as in runs 42465096300/42466833865): 6
#     attempts with 10+20+30+30+30 = 120 s of sleeps, well inside 300 s, so
#     YTDLP_FETCH_TRIES binds.
#   * HANGING CDN (run 42477523411: ~114 s per attempt): only ~3 attempts fit in
#     300 s, so YTDLP_FETCH_BUDGET_SEC binds and the build fails on the NAMED
#     cause below after ~7.0 min instead of being beheaded by the wave timeout.
#
# An explicit shell loop, NOT `wget --tries`: busybox wget's treatment of an
# HTTP 5xx *status* (as opposed to a connection error) is not something this repo
# can assume, and a retry flag that silently does nothing is worse than none —
# the loop's semantics are ours and are pinned by
# scripts/deploy/dockerfile-fetch-retry.test.sh, which extracts and RUNS this
# block (including a leg asserting the total sleep budget stays above the
# measured 83.3 s window, and legs proving the elapsed BUDGET clears the 316 s
# window while still biting before the attempt cap, so a future edit cannot
# quietly shrink it).
# FAIL-CLOSED is the point and is enforced twice: after YTDLP_FETCH_TRIES
# failures the build `exit 1`s, and an attempt only counts as a success when the
# file is NON-EMPTY (`[ -s … ]`). That second gate closes a real fail-open — a
# `200` with a zero-byte body makes an empty file executable, and an empty file
# is a valid (empty) shell script, so `yt-dlp --version` alone exited 0 on it.
# `yt-dlp --version` still runs as the final gate for a non-empty bad body. The
# pin (YTDLP_VERSION) is untouched. Kill switch: `--build-arg YTDLP_FETCH_TRIES=1`
# restores exactly the old single-shot behaviour (pinned by the test's
# kill-switch leg). `YTDLP_FETCH_BUDGET_SEC=1` is deliberately NOT offered as a
# second kill switch — measured, not assumed: against a FAST-failing CDN the
# elapsed clock stays at 0 between attempts, so elapsed >= budget is false and
# the loop still ran all 6 tries. The budget is a wall-clock ceiling for the
# HANGING regime only; the attempt cap is the switch.
# Note its REACH honestly: that is a `docker build` flag, and the deploy path
# does not forward it
# (docker-compose.app.yml declares only BACKEND_CHOWN_RECURSIVE; adding a knob
# there means touching the owner-guarded deploy scripts, deliberately out of this
# change's scope). To disable the retry in production, either pass the build arg
# by hand or edit the ARG default here.
#
# NOT attempted here, and why (the durable fix): a build-cache mount or internal
# mirror of the asset (the ticket's option 2) is the only thing that makes a CDN
# outage structurally unable to fail a build. It needs a durable host or bucket
# plus an owner decision on where that lives, and "do not vendor a 40MB binary
# into git" rules out the simplest version. Retry narrows the window; a mirror
# closes it. Left as a named follow-up rather than half-built.
ARG YTDLP_VERSION=2026.07.04
ARG YTDLP_FETCH_TRIES=6
ARG YTDLP_FETCH_BUDGET_SEC=300
RUN apk add --no-cache ca-certificates deno && \
    set -e; \
    arch="$(uname -m)"; \
    case "$arch" in \
      x86_64)  YTDLP_BIN=yt-dlp_musllinux ;; \
      aarch64) YTDLP_BIN=yt-dlp_musllinux_aarch64 ;; \
      *) echo "unsupported arch: $arch"; exit 1 ;; \
    esac; \
    url="https://github.com/yt-dlp/yt-dlp/releases/download/${YTDLP_VERSION}/${YTDLP_BIN}"; \
    tries="${YTDLP_FETCH_TRIES}"; \
    case "$tries" in ''|*[!0-9]*|0) echo "invalid YTDLP_FETCH_TRIES='$tries' — using 6" >&2; tries=6 ;; esac; \
    if [ "${#tries}" -gt 2 ]; then echo "YTDLP_FETCH_TRIES='$tries' is out of range — using 6" >&2; tries=6; fi; \
    budget="${YTDLP_FETCH_BUDGET_SEC}"; \
    case "$budget" in ''|*[!0-9]*|0) echo "invalid YTDLP_FETCH_BUDGET_SEC='$budget' — using 300" >&2; budget=300 ;; esac; \
    if [ "${#budget}" -gt 4 ]; then echo "YTDLP_FETCH_BUDGET_SEC='$budget' is out of range — using 300" >&2; budget=300; fi; \
    started=$(date +%s); \
    n=1; \
    while :; do \
      if wget -q -O /usr/local/bin/yt-dlp "$url" && [ -s /usr/local/bin/yt-dlp ]; then break; fi; \
      rm -f /usr/local/bin/yt-dlp; \
      elapsed=$(( $(date +%s) - started )); \
      if [ "$n" -ge "$tries" ] || [ "$elapsed" -ge "$budget" ]; then \
        echo "FATAL: $url failed after $n attempt(s) in ${elapsed}s (tries=$tries budget=${budget}s) — refusing to ship an image without yt-dlp" >&2; \
        exit 1; \
      fi; \
      backoff=$((n * 10)); \
      [ "$backoff" -gt 30 ] && backoff=30; \
      remaining=$((budget - elapsed)); \
      if [ "$backoff" -gt "$remaining" ]; then backoff="$remaining"; fi; \
      echo "yt-dlp fetch attempt $n/$tries failed after ${elapsed}s (transient CDN?) — retrying in ${backoff}s" >&2; \
      sleep "$backoff"; \
      n=$((n + 1)); \
    done; \
    chmod +x /usr/local/bin/yt-dlp; \
    yt-dlp --version && deno --version

# ── Time-zone data newer than this Node's own copy (2026-11-25) ─────────────
# Node 20 ships tzdata 2025c; 2026e moved BC, Alberta, Manitoba & western NWT
# to permanent daylight time. ICU reads ICU_TIMEZONE_FILES_DIR at start-up;
# verify.cjs fails the build if broken and prunes automatically once Node ships >=2026e.
COPY icu-tz /opt/icu-tz
ENV ICU_TIMEZONE_FILES_DIR=/opt/icu-tz
RUN node /opt/icu-tz/verify.cjs --prune

COPY package*.json ./

# Separate mount id from the build stage — dev vs production dep sets differ.
RUN --mount=type=cache,id=npm-backend-prod,target=/root/.npm npm ci --only=production

# Ownership (deploy_speedups #2, 2026-09-26): the app user is uid/gid 1001
# (created below). Every tree the image ships for the app is COPY --chown'ed
# at copy time (numeric ids — the user need not exist yet), so the old
# `chown -R nodejs:nodejs /app` — a 108-120 s metadata walk over node_modules
# on the 2-vCPU web boxes, ~2 min of every backend build, on every box — is
# gone. node_modules from `npm ci` above stays root-owned: the app only READS
# it (npm installs 755/644; nothing writes there at runtime — prisma engines
# are installed at build time). /app itself and the workspace root are
# chown'ed NON-recursively (one inode each) so the app can create top-level
# entries (uploads/, the volume mount points); the entrypoint still chowns the
# mounted volume roots at boot. BACKEND_CHOWN_RECURSIVE=1 (compose build arg ←
# runner Variable or the box .env) restores the recursive walk.
COPY --chown=1001:1001 prisma ./prisma/
COPY --chown=1001:1001 prisma.config.ts ./
# dist/ carries src/scripts/* too (tsconfig include src/**/*) — the ops CLIs
# that must run INSIDE the image ship here, e.g. the decision-gate readiness
# ruler: `node dist/scripts/decision-gate-fit-temperature.js --stamp`
# (2026-09-25: there is no scripts/ dir and no tsx in this stage on purpose).
COPY --from=build --chown=1001:1001 /app/dist ./dist
COPY --from=build --chown=1001:1001 /app/node_modules/.prisma ./node_modules/.prisma
COPY --from=build --chown=1001:1001 /app/openapi.json ./openapi.json

# Source revision (ticket b37bf85f). RE-DECLARED here on purpose: a build-stage
# ARG does not cross a `FROM` boundary, so without this line the label and the
# ENV below would expand to empty in the RUNTIME image even when the build was
# stamped (frontend/Dockerfile documents the same trap for DIGBY_BRANDING_DIR).
# ENV (not just LABEL) because `docker image inspect` cannot be run from inside
# the container on every runtime — /api/health reads the ENV.
ARG DEPLOY_SHA=
# Source URL is a constant, not a knob: it names the PUBLIC repo the image
# came from and is never instance-specific, so an operator setting it could
# only make the label lie.
ENV DEPLOY_SHA=$DEPLOY_SHA
LABEL org.opencontainers.image.revision=$DEPLOY_SHA \
      org.opencontainers.image.source=https://github.com/canada-quant/digby \
      org.opencontainers.image.title="digby-backend"

ARG BACKEND_CHOWN_RECURSIVE=0
RUN addgroup -g 1001 -S nodejs && \
    adduser -S nodejs -u 1001 && \
    mkdir -p /app/coding-workspaces && \
    if [ "$BACKEND_CHOWN_RECURSIVE" = "1" ]; then chown -R nodejs:nodejs /app; else chown nodejs:nodejs /app /app/coding-workspaces; fi

COPY entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh

# NOTE: no `USER nodejs` — the entrypoint starts as root to chown the mounted
# workspace volume, then exec's the server as nodejs via su-exec.
EXPOSE 4000

ENTRYPOINT ["/entrypoint.sh"]
CMD ["node", "dist/server.js"]
