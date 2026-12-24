#!/usr/bin/env bash
# Self-host auto-update for the digby stack (docker-compose.selfhost.yml).
#
# What it does:
#   1. git fetch origin and compare the local checkout against origin/$DIGBY_BRANCH
#   2. if up to date -> exit 0 (cheap; safe to run every few minutes)
#   3. if behind     -> fast-forward pull, `docker compose up -d --build`
#      (the one-shot `migrate` service applies new schema migrations on the way up)
#   4. prune dangling build images and bound BuildKit build cache
#
# Intended to be driven by deploy/selfhost/digby-selfhost-update.{service,timer},
# but works standalone:  DIGBY_REPO_DIR=~/crossmodel ./auto-update.sh
#
# Env knobs:
#   DIGBY_REPO_DIR          repo checkout on the host      (default: /opt/digby)
#   DIGBY_BRANCH            branch to track                (default: main)
#   DIGBY_INSTANCE          deployment kind                (default: prod)
#   DIGBY_COMPOSE_PROFILES  compose profiles, comma-sep    (default: none; e.g. "mcp,tools")
#   DIGBY_UPDATE_FORCE=1    hard-reset a dirty checkout to origin instead of bailing
#   DIGBY_BUILD_CACHE_MAX   max private BuildKit cache     (default: 8GB; 0 to skip prune)
#   DIGBY_BUILD_CACHE_UNTIL evict BuildKit layers older    (default: 72h)
#
# ── ISOLATION BOUNDARY (ticket c75b5f34 / todo 844d1c7d) ──────────────────────
# This script is the ONLY path by which a self-hosted/Edge box advances its own
# source. Before this guard it advanced along `origin` + `main` UNCONDITIONALLY,
# so an Edge whose `origin` was the production repo silently tracked PRODUCTION
# MAIN: every merge to prod main rebuilt the customer's instance, and the box's
# schema/features moved with a repo it does not own. That is the coupling this
# guard severs.
#
# Production (DIGBY_INSTANCE unset/empty/'prod') keeps the historical behaviour
# unchanged — every pre-existing deployment is unaffected.
#
# A NON-prod instance ('selfhost' / 'edge' / anything else) must track ITS OWN
# branch/fork: if the checkout's `origin` resolves to the production repo, the
# update REFUSES (exit 3) instead of fast-forwarding into production's history.
# There is no production fallback by design, matching instance-targets.ts, the
# red-window guard and digby-backup.sh. Normalization is case-insensitive and
# strips the URL wrapper / `.git` / trailing slash, because the GitHub API
# resolves `example-org/crossmodel` to the production repo (a case-sensitive
# literal match was a real bypass, already recorded in the red-window guard).
#
# Remedy (operator, on the box): point `origin` at the instance's own fork and
# set DIGBY_BRANCH to its branch —
#   sudo DIGBY_REMOTE=ssh://git@github.com/<org>/<fork>.git \
#        DIGBY_REPO_DIR=/opt/digby ./scripts/selfhost/provision-update-checkout.sh
#
# SOURCE REVISION (ticket b37bf85f). This script is the sanctioned update path,
# so it is the one place that KNOWS which commit the build is about to read: it
# exports DEPLOY_SHA from the checkout AFTER the fast-forward and before
# `docker compose up -d --build`. Compose forwards it as a build arg, the
# Dockerfiles bake it into the images (OCI org.opencontainers.image.revision)
# and the backend reports it as `revision` on GET /api/health. Without this the
# containers carry no provenance at all and "is this Edge up to date?" can only
# be guessed at from dist mtimes.
set -euo pipefail

REPO_DIR="${DIGBY_REPO_DIR:-/opt/digby}"
BRANCH="${DIGBY_BRANCH:-main}"
COMPOSE_FILE="docker-compose.selfhost.yml"
PROFILES="${DIGBY_COMPOSE_PROFILES:-}"

# The production repo — the single target a non-prod instance must never track.
# Mirrors PROD_REPO in backend/src/modules/digby/platform/instance-targets.ts.
PROD_REPO_SLUG="example-org/crossmodel"
INSTANCE_KIND="${DIGBY_INSTANCE:-prod}"

log() { echo "[digby-auto-update $(date -Is)] $*"; }

# ── DEPLOY LOCK (2026-11-23 incident) ─────────────────────────────────────────
# Exactly one stack-recreating deploy may run at a time: the Deploy-now
# button's compose (published images) and this updater's compose (built from
# the checkout) manage the SAME container names from two compose projects, and
# when raced both wedge mid-recreate ("/digby-worker is already in use") with
# the site dark. Source the shared lock library; acquire it just before any
# compose up (below). The lib also ships the sweep for the rename corpses a
# raced replace leaves behind.
HERE="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
LOCK_LIB="$HERE/deploy-lock.sh"
if [ ! -f "$LOCK_LIB" ]; then
  # Fail closed — the updater and its lock library ship together.
  echo "[digby-auto-update $(date -Is)] FATAL: deploy-lock.sh not found at ${LOCK_LIB} — broken install." >&2
  exit 3
fi
# shellcheck source=scripts/selfhost/deploy-lock.sh
. "$LOCK_LIB"

cd "$REPO_DIR"

# ── ISOLATION BOUNDARY (ticket c75b5f34 / todo 844d1c7d) ─────────────────────
# Runs BEFORE the fetch, so a misconfigured Edge never even gets production's
# objects into its object store. Production keeps the historical behaviour.
if [ "$INSTANCE_KIND" != "prod" ]; then
  # Normalize like normalizeGithubRepoTarget: lowercase, strip the URL wrapper,
  # `.git` and trailing slash. `example-org/crossmodel` resolves to the
  # PRODUCTION repo on GitHub, so a case-sensitive literal match is a bypass.
  origin_url="$(git remote get-url origin 2>/dev/null || true)"
  # Strip credentials, the scheme (https://, ssh://, git://…), the scp-like
  # `git@github.com:` and `git@github.com/` forms, a `.git` suffix and trailing
  # slashes. ORDER MATTERS (review D3): the credential strip must come FIRST.
  # `https://x-access-token:ghs_…@github.com/example-org/crossmodel` otherwise
  # normalizes to `x-access-token:ghs_…@github.com/example-org/crossmodel`, which
  # matches neither the slug nor the old host-prefixed compare — a BYPASS that
  # let a deploy-token URL through the guard. Any URL shape with userinfo
  # (`user:token@`, `token@`) is now reduced to its host/path before comparison.
  origin_norm="$(printf '%s' "$origin_url" \
    | sed -E 's#^([a-z][a-z0-9+.-]*://)?[^/@]*@#\1#' \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's#^[a-z][a-z0-9+.-]*://##; s#^git@github\.com[:/]#github.com/#; s#^github\.com[:/]#github.com/#; s#\.git/?$##; s#/*$##')"
  # Compare on the SLUG (host prefix stripped) so a bare `owner/repo` spelling —
  # which is what a local `insteadOf` mapping or a hand-set remote can yield —
  # cannot slip past a host-only comparison.
  origin_slug="$(printf '%s' "$origin_norm" | sed -E 's#^github\.com/##')"
  if [ -z "$origin_slug" ]; then
    log "ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} has no resolvable 'origin' remote in ${REPO_DIR}."
    log "       Refusing to update: there is no production fallback by design (ticket c75b5f34)."
    log "       Fix: provision a checkout of THIS instance's own fork — see scripts/selfhost/provision-update-checkout.sh"
    exit 3
  fi
  if [ "$origin_slug" = "$PROD_REPO_SLUG" ]; then
    log "ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} refuses to track the PRODUCTION repo (${PROD_REPO_SLUG})."
    # NEVER print origin_url: a credential-bearing remote URL would land the token
    # in the journal (review D3). The normalized slug is safe.
    log "       origin resolves to ${origin_slug}, which is the production line; auto-updating from it would move this instance with prod main."
    log "       Fix (on the box): repoint origin at this instance's own fork, e.g."
    log "         sudo DIGBY_REMOTE=ssh://git@github.com/<org>/<fork>.git DIGBY_REPO_DIR=${REPO_DIR} \\"
    log "              ${REPO_DIR}/scripts/selfhost/provision-update-checkout.sh"
    exit 3
  fi
  log "isolation boundary ok: DIGBY_INSTANCE=${INSTANCE_KIND} tracks ${origin_norm} (branch ${BRANCH})"
fi

# A dirty tree usually means someone hand-edited the checkout; don't silently
# stomp it. Force with DIGBY_UPDATE_FORCE=1.
if [ -n "$(git status --porcelain)" ] && [ "${DIGBY_UPDATE_FORCE:-0}" != "1" ]; then
  log "ERROR: working tree has local changes; refusing to update (DIGBY_UPDATE_FORCE=1 to override)"
  git status --short >&2
  exit 1
fi

# ── DEPLOY LOCK (cont.) ───────────────────────────────────────────────────────
# Acquire BEFORE fetching, inspecting container drift, or advancing git HEAD so:
#   1. git fetch + drift read + ff-only merge + build are atomic under one lock,
#   2. the drift read cannot race a concurrent mid-recreate deploy, and
#   3. a busy-lock skip never leaves HEAD fast-forwarded without a rebuild.
# DIGBY_DEPLOY_LOCK_HELD=1 marks a caller that already holds the lock
# (deploy.sh fork mode runs this script under its own lock — without the
# marker the child would deadlock against its parent). Only honour the marker
# when fd 9 is actually open in this process so a stale/injected env var cannot
# bypass locking.
if [ "${DIGBY_DEPLOY_LOCK_HELD:-0}" = "1" ]; then
  if ! deploy_lock_is_held; then
    log "ERROR: DIGBY_DEPLOY_LOCK_HELD=1 set but fd 9 is not bound to $(deploy_lock_file) — refusing unlocked run"
    exit 1
  fi
else
  if ! deploy_lock_acquire "${DIGBY_DEPLOY_LOCK_WAIT:-60}"; then
    log "another deploy holds the lock — skipping this fire (the next timer fire retries)"
    exit 0
  fi
fi

git fetch --quiet origin "$BRANCH"

LOCAL="$(git rev-parse HEAD)"
REMOTE="$(git rev-parse "origin/$BRANCH")"

if [ "$LOCAL" = "$REMOTE" ]; then
  # ── DRIFT CHECK (2026-11-23 incident) ───────────────────────────────────────
  # "Up to date" compared only git refs. The Deploy-now button can legally
  # replace the RUNNING containers with the upstream published release (pull
  # mode) while this checkout stays at the fork HEAD — the timer then said
  # "up to date" forever and the drift survived with the site silently
  # running the wrong build. Converge instead: when a backend container
  # EXISTS but its baked revision is not HEAD, rebuild it to match. A box
  # with NO backend container is not ours to bootstrap (never started, or
  # deliberately down) — leave it and stay "up to date".
  running_id="$(docker compose -f "$COMPOSE_FILE" ps -q -a backend 2>/dev/null | head -n1 || true)"
  running_rev=""
  if [ -n "$running_id" ]; then
    running_rev="$(docker inspect "$running_id" --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)"
  fi
  if [ -z "$running_id" ] || [ "$running_rev" = "$LOCAL" ]; then
    log "up to date (${LOCAL:0:8})"
    exit 0
  fi
  log "drift: the stack runs ${running_rev:-<no revision label>} but the checkout is ${LOCAL:0:8} — reconciling (the deploy button may have pulled the published release over this fork build)"
  # Provenance for the reconcile build: the checkout HEAD we are about to read.
  DEPLOY_SHA="$LOCAL"
  export DEPLOY_SHA
  log "building revision ${DEPLOY_SHA} (drift reconcile)"
else
  log "updating ${LOCAL:0:8} -> ${REMOTE:0:8}"
  if [ "${DIGBY_UPDATE_FORCE:-0}" = "1" ]; then
    git reset --hard "origin/$BRANCH"
  else
    git merge --ff-only "origin/$BRANCH"
  fi

  # The exact revision this build reads. Read from the checkout we JUST
  # fast-forwarded (not from origin, not from the earlier LOCAL variable, and
  # not from the up-to-date branch above — this is executed after the merge so
  # HEAD is the tree compose is about to build). Exported so compose's
  # `DEPLOY_SHA=${DEPLOY_SHA:-}` build args pick it up.
  DEPLOY_SHA="$(git rev-parse HEAD)"
  export DEPLOY_SHA
  log "building revision ${DEPLOY_SHA}"
fi

compose=(docker compose -f "$COMPOSE_FILE")
if [ -n "$PROFILES" ]; then
  IFS=',' read -ra _profiles <<< "$PROFILES"
  for p in "${_profiles[@]}"; do compose+=(--profile "$p"); done
fi

# Under the lock: clear cross-project rename corpses a raced replace left
# behind before recreating (2026-11-23 incident).
deploy_stack_sweep

# Rebuild only what changed, restart the stack, run migrations via the
# one-shot `migrate` service (backend/worker wait on it).
#
# TWO-PHASE ROLLOUT (2026-11-30): `worker` carries a 30m stop_grace_period so
# active coding runs drain in place instead of dying mid-turn. A monolithic
# `docker compose up -d --build` stops backend/frontend first, leaves them in
# `Created`, and blocks for up to 30 minutes waiting for `worker` to exit —
# turning every deploy during an active run into a 30-minute 502 outage.
#
# Phase 1: build all images once (zero downtime while building).
# Phase 2: recreate/start every non-worker service first (migrate → backend,
#          relay, frontend, caddy, etc.) so the web/API stack recovers in ~15s.
# Phase 3: roll `worker` separately (`--no-deps`) so its graceful drain runs
#          while the UI and API stay online.
#
# BUILD-FAILURE ROLLBACK (2026-11-08). The merge above already moved HEAD, so a
# failed build leaves the checkout ADVANCED while the containers still run the
# OLD image — and the next fire then reports `up to date (<new sha>)` and exits
# 0 forever: green on a stale image, with no signal that anything is wrong.
# That is the exact failure this timer exists to prevent, so on a build failure
# put the checkout BACK where it was. The next fire then re-attempts the update
# instead of silently declaring success.
roll_stack() {
  "${compose[@]}" build || return 1
  local services non_worker=() has_worker=0 svc
  services="$("${compose[@]}" config --services 2>/dev/null || true)"
  if [ -n "$services" ]; then
    while IFS= read -r svc; do
      [ -n "$svc" ] || continue
      if [ "$svc" = "worker" ]; then
        has_worker=1
      else
        non_worker+=("$svc")
      fi
    done <<< "$services"
  fi
  if [ "$has_worker" -eq 1 ] && [ "${#non_worker[@]}" -gt 0 ]; then
    "${compose[@]}" up -d --no-build --remove-orphans "${non_worker[@]}" || return 1
    log "web/API stack live; rolling worker separately (graceful drain up to stop_grace_period)"
    "${compose[@]}" up -d --no-build --no-deps worker || return 1
  else
    "${compose[@]}" up -d --no-build --remove-orphans || return 1
  fi
}

if ! roll_stack; then
  log "ERROR: build/up failed for revision ${DEPLOY_SHA}"
  log "rolling the checkout back to ${LOCAL} so the next fire retries instead of reporting 'up to date'"
  git reset --hard "$LOCAL" || log "WARNING: checkout reset failed; HEAD is still ${DEPLOY_SHA}"
  log "previous images remain live (see the rollback-* tags); stack NOT updated"
  exit 1
fi

# Bound BuildKit build cache after source rebuilds so repeated updates do not
# grow /var/lib/docker unboundedly while preserving recent layers for fast
# incremental rebuilds:
#   1. `--all --filter until=<age>` evicts stale shared + private layers older
#      than DIGBY_BUILD_CACHE_UNTIL (default 72h); size-only prune leaves stale
#      `SHARED=true` cache entries behind.
#   2. `--max-used-space` (Docker 28+) / `--keep-storage` (older Docker) caps
#      remaining hot build cache to DIGBY_BUILD_CACHE_MAX (default 8GB).
# Set DIGBY_BUILD_CACHE_MAX=0 to skip build-cache pruning.
prune_build_cache() {
  local cap="${DIGBY_BUILD_CACHE_MAX:-8GB}"
  local age="${DIGBY_BUILD_CACHE_UNTIL:-72h}"
  [ "$cap" = "0" ] && return 0
  docker builder prune -a -f --filter "until=${age}" >/dev/null 2>&1 || true
  if { docker builder prune --help 2>&1 || true; } | grep -q -- '--max-used-space'; then
    docker builder prune -f --max-used-space "$cap" >/dev/null 2>&1 || true
  else
    docker builder prune -f --keep-storage "$cap" >/dev/null 2>&1 || true
  fi
}

docker image prune -f >/dev/null 2>&1 || true
prune_build_cache
log "update complete; stack status:"
"${compose[@]}" ps --format '  {{.Name}}\t{{.Status}}' || true
