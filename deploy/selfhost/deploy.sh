#!/usr/bin/env bash
# Digby self-host deploy — pull the published release and recreate the stack.
#
# Triggered by digby-deploy.path when the backend writes deploy-state/request.json
# (Framework → Deploy now). The backend never runs docker itself; this host-side
# script does the pull + recreate and writes deploy-state/status.json back.
#
# Modes:
#   pull  — docker compose pull + up -d --wait using
#           docker-compose.selfhost.published.yml at the requested
#           DIGBY_IMAGE_TAG from the upstream registry (canada-quant/digby).
#           A tag omitted in the request KEEPS the operator's .env
#           DIGBY_IMAGE_TAG (pinning is never silently un-pinned — review M1).
#           Fork-only changes that are not merged AND released upstream are
#           NOT included.
#   fork  — advance the instance's own checkout (DIGBY_REPO_DIR, DIGBY_BRANCH)
#           and rebuild via scripts/selfhost/auto-update.sh — the SAME
#           sanctioned path as the update timer (isolation boundary, ff-only
#           merge, DEPLOY_SHA provenance, build-failure rollback), plus
#           drift reconciliation: if the checkout is current but the RUNNING
#           containers are not, they are rebuilt to match. This is the
#           fork-first default for boxes that track their own fork
#           (DEPLOY_DEFAULT_MODE=fork on the backend side).
#
# DEPLOY LOCK (2026-11-23 incident): the button's pull and the fork's own
# rebuild manage the SAME container names from two compose projects; run
# concurrently they wedge each other mid-recreate ("/digby-worker is already
# in use") and the site 502s. deploy.sh holds the deploy lock for its whole
# docker phase and sweeps the cross-project rename corpses before up — see
# scripts/selfhost/deploy-lock.sh.
#
# HEALTH GATE (review B4): `up -d --wait` blocks until containers are healthy
# (not merely started) and `docker inspect -f '{{.State.Health.Status}}'` on the
# backend is the final word; a red or missing health status ⇒ result "failed",
# never "success".
#
# Env:
#   DIGBY_DIR       deployment directory (default: $PWD)
#   DIGBY_INSTANCE  deployment kind (default: prod). A non-prod instance
#                   REFUSES to pull production images (ISOLATION BOUNDARY,
#                   ticket c75b5f34 — see the guard below).
#   DIGBY_REPO_DIR  fork mode: the instance's own checkout (default /opt/digby)
#   DIGBY_BRANCH    fork mode: the branch that checkout tracks (default main)
set -uo pipefail

DIR="${DIGBY_DIR:-$PWD}"
cd "$DIR" || exit 1
STATE="$DIR/deploy-state"
REQ="$STATE/request.json"
STATUS="$STATE/status.json"
LOG="$STATE/deploy.log"

# No request ⇒ nothing to do (review r7-B2): a manual `systemctl start` or a
# path-unit re-arm with no pending request must NOT truncate deploy.log or
# overwrite status.json — the card keeps the last real deploy's result and
# log tail (the only evidence when a deploy failed).
if [ ! -f "$REQ" ]; then
  exit 0
fi

mkdir -p "$STATE"
chmod 0770 "$STATE" 2>/dev/null || true
: > "$LOG"
chmod 0660 "$LOG" 2>/dev/null || true

log() { echo "[$(date -Is)] $*" >> "$LOG"; }

# Write a terminal status and consume the request (review r2-minor 4): a
# refusal must reach the UI as a failed deploy with a reason — never leave
# request.json pending forever or a stale status rendered as the last deploy.
# Single atomic-ish write including the revision (review r3-M2: no second
# rewrite a polling reader could observe half-done).
write_status() { # write_status <mode> <tag> <result> <reason> <by> <revision>
  python3 - "$STATUS" "$1" "$2" "$3" "$6" "$5" "$LOG" "$4" <<'PY'
import json, sys, datetime
status, mode, tag, result, revision, by, logpath, reason = sys.argv[1:9]
try:
    tail = "\n".join(open(logpath, encoding="utf-8", errors="ignore").read().splitlines()[-40:])
except Exception:
    tail = ""
json.dump({
    "at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
    "mode": mode, "tag": tag, "result": result, "reason": reason or None,
    "revision": revision or None, "by": by, "logTail": tail,
}, open(status, "w", encoding="utf-8"))
PY
  chmod 0660 "$STATUS" "$LOG" 2>/dev/null || true
  # Match BOTH uid AND gid of $STATE (2026-12-07 live bug): the backend
  # container runs as uid=1001(nodejs) with primary gid=65533(nogroup), NOT
  # gid=1001. chgrp-only left status.json owned by 0:1001 (0660), giving the
  # backend EACCES on readDeployStatus() so the UI always showed "No deploy
  # recorded yet." Numeric %u:%g also works when uid/gid have no host name.
  _state_owner="$(stat -c '%u:%g' "$STATE" 2>/dev/null || true)"
  if [ -n "$_state_owner" ]; then
    chown -h "$_state_owner" "$STATUS" "$LOG" 2>/dev/null || true
  else
    log "WARN: cannot resolve $STATE owner (stat failed); skipping chown"
  fi
  mv -f "$REQ" "$STATE/request.done.json" 2>/dev/null || true
}

# ── DEPLOY LOCK (2026-11-23 incident) ─────────────────────────────────────────
# One stack-recreating deploy at a time, across every path that can recreate
# the stack — the button's pull and the fork's own rebuild manage the SAME
# container names from two compose projects, and raced they wedge each other
# mid-recreate ("/digby-worker is already in use") with the site dark. Source
# the shared lock library: next to this script in the repo tree (deploy dirs
# usually hold a symlink into a checkout — resolve through it), in the fork
# checkout (DIGBY_REPO_DIR), or beside a standalone deploy-dir copy. Fail
# closed if none exists: a lockless deploy is the exact race the library
# exists to prevent.
SELF="$(readlink -f "$0" 2>/dev/null || printf '%s' "$0")"
HERE="$(cd "$(dirname "$SELF")" && pwd)"
LOCK_LIB=""
for _cand in \
  "$HERE/../../scripts/selfhost/deploy-lock.sh" \
  "${DIGBY_REPO_DIR:+$DIGBY_REPO_DIR/scripts/selfhost/deploy-lock.sh}" \
  "${DIGBY_DIR:+$DIGBY_DIR/scripts/selfhost/deploy-lock.sh}"; do
  if [ -n "$_cand" ] && [ -f "$_cand" ]; then LOCK_LIB="$_cand"; break; fi
done
if [ -z "$LOCK_LIB" ]; then
  log "FATAL: deploy-lock.sh not found (looked next to the script, in DIGBY_REPO_DIR=${DIGBY_REPO_DIR:-<unset>}, and in ${DIR}/scripts/selfhost/) — deploy.sh must ship with scripts/selfhost/deploy-lock.sh (docs/SELF_HOST.md § Deploy button)."
  echo "[digby-deploy $(date -Is)] FATAL: deploy-lock.sh not found — broken install (deploy.sh must ship with scripts/selfhost/deploy-lock.sh)." >&2
  write_status pull "keep" failed "deploy-lock.sh missing — broken install (deploy.sh must ship with scripts/selfhost/deploy-lock.sh)" "" ""
  exit 3
fi
# shellcheck source=scripts/selfhost/deploy-lock.sh
. "$LOCK_LIB"

# ── ISOLATION BOUNDARY (ticket c75b5f34) ──────────────────────────────────────
# A non-prod instance ('selfhost' / 'edge' / anything not 'prod') must not have
# its stack recreated from the CLOUD PRODUCTION repo's images — that couples
# the instance to production's release train, exactly the coupling
# auto-update.sh's origin guard severs. The guard is keyed on the RESOLVED
# registry (review r3-B1), the same way auto-update.sh compares the resolved
# origin: pulling THIS repo's own published channel (the self-host edition's
# releases — the button's whole purpose) proceeds; a registry that resolves to
# the production repo refuses. Production (unset/'prod') is never refused.
# The unit file arms DIGBY_INSTANCE=selfhost (compose-only env never reaches a
# host unit — the same lesson as digby-selfhost-update.service, review r2-B2);
# with the registry key that arming is safe: the product channel still flows.
# Cloud production repo (auto-update.sh PROD_REPO_SLUG analogue). The tree
# ships a NEUTRALISED placeholder (the real slug is redacted from the public
# tree — same treatment as auto-update.sh:63); an operator/deployment MUST set
# DIGBY_PROD_REGISTRY to the real production repo slug for the guard to fire
# against it (review r7-B1). docs state this explicitly.
PROD_IMAGE_REPO="${DIGBY_PROD_REGISTRY:-example-org/crossmodel}"
INSTANCE_KIND="${DIGBY_INSTANCE:-prod}"
# Resolve the registry the way COMPOSE does (review r4-B1): DIGBY_IMAGE_REGISTRY
# lives in the operator's .env, which compose interpolates — the process env of
# this unit does NOT carry it. Precedence mirrors compose: explicit process env
# first, then a grep of $DIR/.env (parsed, never sourced — an .env is not a
# shell script), then the built-in default. Everything is logged AFTER
# credential stripping (review r4-M1, the auto-update.sh D3 lesson: strip
# userinfo FIRST so a token never reaches a log or status file).
# Resolve DIGBY_IMAGE_REGISTRY the way compose does, FAIL CLOSED (reviews
# r5-B1 and r6-B1/B2/B3): compose's env-file parser accepts more shapes than
# a shell parser can faithfully reproduce — unquoted AND quoted inline
# comments, matched-quote stripping, $VAR and ${VAR} interpolation from
# earlier lines, even YAML-style 'KEY: value'. This is a security boundary:
# a value we cannot reduce to a confident literal is UNRESOLVABLE and the
# deploy REFUSES. Never guess, never fall back to the default while a
# non-literal line exists.
registry_unresolved=0
registry_raw=""
if [ -n "${DIGBY_IMAGE_REGISTRY:-}" ]; then
  registry_raw="$DIGBY_IMAGE_REGISTRY"
elif [ -f "$DIR/.env" ]; then
  # A YAML-style 'KEY: value' line the '=' grep cannot read is itself
  # unresolvable (r6-B3): compose would use it; we must not fall to the
  # default while one exists and no '=' form overrides it.
  if grep -Eq '^[[:space:]]*(export[[:space:]]+)?DIGBY_IMAGE_REGISTRY[[:space:]]*:' "$DIR/.env" \
     && ! grep -Eq '^[[:space:]]*(export[[:space:]]+)?DIGBY_IMAGE_REGISTRY[[:space:]]*=' "$DIR/.env"; then
    registry_unresolved=1
  fi
  line="$(grep -E '^[[:space:]]*(export[[:space:]]+)?DIGBY_IMAGE_REGISTRY[[:space:]]*=' "$DIR/.env" | tail -1 || true)"
  if [ -n "$line" ]; then
    # Strip an unquoted ' #…' comment BEFORE quote handling (r6-B1: a
    # trailing comment after a quoted value must leave the clean value,
    # not a dangling quote), then trim, then strip ONE matched pair of
    # surrounding quotes. Unbalanced or inner quotes survive the strip and
    # are caught by the literal checks below.
    v="$(printf '%s' "$line" | sed -E 's/^[[:space:]]*(export[[:space:]]+)?DIGBY_IMAGE_REGISTRY[[:space:]]*=//; s/[[:space:]]+#.*$//; s/^[[:space:]]*//; s/[[:space:]]*$//')"
    # Strip ONE matched pair of surrounding quotes (double, then single) via
    # parameter expansion. Unbalanced or inner quotes survive and are caught
    # by the literal checks below (fail closed).
    if [ "${#v}" -ge 2 ] && [ "${v:0:1}" = '"' ] && [ "${v: -1}" = '"' ]; then
      v="${v:1:${#v}-2}"
    fi
    if [ "${#v}" -ge 2 ] && [ "${v:0:1}" = "'" ] && [ "${v: -1}" = "'" ]; then
      v="${v:1:${#v}-2}"
    fi
    registry_raw="$v"
  fi
fi
# Literal checks (r6-B1/B2): any $ (brace-less or braced) is interpolation
# compose would expand; any surviving quote is a shape we did not parse.
case "$registry_raw" in
  *'$'*) registry_unresolved=1 ;;
esac
case "$registry_raw" in
  *'"'* | *"'"*) registry_unresolved=1 ;;
esac
[ -z "$registry_raw" ] && registry_raw="ghcr.io/canada-quant/digby"
# Normalize for comparison AND for logging (review r5-M1): trim FIRST, then
# lowercase, then strip the scheme, then strip userinfo — in that order, so an
# uppercase scheme or a leading space cannot defeat the credential strip. A
# token-shaped value never reaches deploy.log, status.json or stderr.
registry_norm="$(printf '%s' "$registry_raw" \
  | sed -E 's/^[[:space:]]+//; s/[[:space:]]+$//' \
  | tr '[:upper:]' '[:lower:]' \
  | sed -E 's#^[a-z][a-z0-9+.-]*://##; s#^git@##; s#^[^/@]*@##; s#[[:space:]]+$##; s#[.]+$##; s#/*$##')"
if [ "$registry_unresolved" -eq 1 ] && [ "$INSTANCE_KIND" != "prod" ]; then
  log "ERROR: ISOLATION BOUNDARY — DIGBY_IMAGE_REGISTRY is not a literal value (interpolation or a quoting/shape the parser cannot reduce); the true registry is unknown. Refusing rather than guessing (ticket c75b5f34)."
  log "Fix: write the fully resolved registry value into .env's DIGBY_IMAGE_REGISTRY."
  echo "[digby-deploy $(date -Is)] ERROR: ISOLATION BOUNDARY — DIGBY_IMAGE_REGISTRY is not a literal value; refusing (unresolvable registry, ticket c75b5f34)." >&2
  write_status pull "keep" failed "isolation boundary: DIGBY_IMAGE_REGISTRY is not a literal value (interpolation or unparseable quoting) — write the resolved registry (ticket c75b5f34)" "" ""
  exit 3
fi
if [ "$INSTANCE_KIND" != "prod" ] && printf '%s' "$registry_norm" | grep -qE "(^|/)$(printf '%s' "$PROD_IMAGE_REPO" | sed 's/\./\./g')(/|$)"; then
  log "ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} refuses to pull the production repo's images (${registry_norm}, ticket c75b5f34)."
  log "Fix: point DIGBY_IMAGE_REGISTRY at this instance's own registry (e.g. its fork's), or unset DIGBY_INSTANCE on a production install."
  # journalctl-visible too (the log file lives behind the mount being refused)
  echo "[digby-deploy $(date -Is)] ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} refuses to pull the production repo's images (ticket c75b5f34)." >&2
  write_status pull "keep" failed "isolation boundary: DIGBY_INSTANCE=${INSTANCE_KIND} registry ${registry_norm} is the production repo (ticket c75b5f34)" "" ""
  exit 3
fi
if [ "$INSTANCE_KIND" != "prod" ]; then
  log "isolation boundary ok: non-prod instance pulling its own channel (${registry_norm})"
fi

MODE="pull"
TAG=""   # empty = keep the operator's .env DIGBY_IMAGE_TAG (do not un-pin)
BY=""
# Parse the request with UNIT-SEPARATOR-delimited fields (review r2-B1): an
# empty tag must never shift the `by` field into TAG (bash `read` collapses
# IFS runs), and `by` may contain spaces (an email display name can). The
# python below prints mode\x1ftag\x1fby; IFS is set to the unit separator for
# the read only. Fields are re-validated after the read.
req_fields="$(python3 - "$REQ" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    d = {}
def clean(v, default=""):
    s = str(v or default).replace("\x1f", " ")
    return s if s.isprintable() and len(s) <= 128 else default
mode = clean(d.get("mode"), "")
tag = clean(d.get("tag"), "")
by = clean(d.get("by"), "")
print("\x1f".join((mode, tag, by)))
PY
)"
IFS=$'\x1f' read -r MODE TAG BY <<REQEOF
$req_fields
REQEOF
# Validate AFTER the read (review r2-minor 5): a malformed/unknown mode
# refuses the deploy instead of silently arming one.
case "$MODE" in
  pull|fork) ;;
  *) MODE="" ;;
esac
# Fork mode is self-host-only (cloud production deploys via Actions blue-green,
# never deploy/selfhost/deploy.sh). Refuse DIGBY_INSTANCE=prod BEFORE taking
# the shared deploy lock so a misconfigured prod invocation never serializes
# against real deploys.
if [ "$MODE" = "fork" ] && [ "${DIGBY_INSTANCE:-}" = "prod" ]; then
  REASON="ISOLATION BOUNDARY: fork mode is self-host-only and refuses DIGBY_INSTANCE=prod"
  log "ERROR: $REASON"
  write_status fork "${DIGBY_BRANCH:-main}" failed "$REASON" "$BY" ""
  exit 3
fi
if [ -n "$TAG" ] && ! printf '%s' "$TAG" | grep -qE '^[A-Za-z0-9._-]{1,64}$'; then
  TAG=""
fi

# Same lab-only guard as auto-update.sh: never let a shell-exported provider key
# reach the containers during a deploy.
strip_keys=(env
  -u DEEPSEEK_API_KEY -u MOONSHOT_API_KEY -u ZAI_API_KEY -u DASHSCOPE_API_KEY
  -u TYPESAFE_API_KEY -u OPENAI_API_KEY -u XAI_API_KEY -u XAI_GROK_API_KEY
  -u GOOGLE_GEMINI_API_KEY -u COHERE_API_KEY -u ANTHROPIC_API_KEY -u HF_API_KEY
  -u BRIGHTDATA_API_TOKEN)

# ── DEPLOY LOCK (2026-11-23 incident) ─────────────────────────────────────────
# One stack-recreating deploy at a time, held for the whole docker phase
# (pull included — a deploy that finished pulling must not be overtaken before
# its up). A busy lock is a FAILED deploy with a reason, not a silent skip:
# the UI must never show a stale "success" over a request that never ran.
if ! deploy_lock_is_held; then
  if ! deploy_lock_acquire "${DIGBY_DEPLOY_LOCK_WAIT:-600}"; then
    log "deploy: refusing — another deploy holds the lock (waited ${DIGBY_DEPLOY_LOCK_WAIT:-600}s; see scripts/selfhost/deploy-lock.sh)"
    write_status "$MODE" "${TAG:-keep}" failed "another deploy is running (deploy lock busy after ${DIGBY_DEPLOY_LOCK_WAIT:-600}s)" "$BY" ""
    exit 0
  fi
fi

# Health-gated result (B4): success requires containers RUNNING+HEALTHY.
# `up -d --wait` already fails on an unhealthy container; the explicit inspect
# is the belt-and-braces verdict for the status file.
deploy_health() {
  local h
  h=$(docker inspect digby-backend --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}unknown{{end}}' 2>/dev/null || echo missing)
  [ "$h" = "healthy" ]
}

RESULT=failed
REASON=""
if [ -z "$MODE" ]; then
  REASON="invalid or missing mode in request"
  log "deploy: refusing — $REASON"
elif [ "$MODE" = "pull" ]; then
  log "deploy: pulling published images tag=${TAG:-<keep .env pin>} (requested by ${BY:-unknown})"
  # TAG is empty ⇒ do NOT export DIGBY_IMAGE_TAG, so compose falls back to the
  # operator's .env value (M1: never silently un-pin a pinned install).
  if "${strip_keys[@]}" ${TAG:+DIGBY_IMAGE_TAG="$TAG"} \
      docker compose -f docker-compose.selfhost.published.yml pull >> "$LOG" 2>&1; then
    log "deploy: pull ok — recreating (health-gated)"
    # Under the lock: clear any cross-project rename corpses from a previous
    # raced deploy before the recreate (2026-11-23 incident).
    deploy_stack_sweep
    if "${strip_keys[@]}" ${TAG:+DIGBY_IMAGE_TAG="$TAG"} \
        docker compose -f docker-compose.selfhost.published.yml up -d --wait >> "$LOG" 2>&1 \
        && deploy_health; then
      RESULT=success
    else
      RESULT=failed
      REASON="recreate failed or unhealthy (see log tail)"
      log "deploy: up -d --wait FAILED or backend not healthy"
    fi
  else
    REASON="pull failed (see log tail)"
    log "deploy: pull FAILED"
  fi
elif [ "$MODE" = "fork" ]; then
  # Fork self-deploy: the button's fork-first path (owner-confirmed design
  # 2026-11-23: the instance tracks its own fork, self-enhances and
  # self-deploys). Explicit DIGBY_INSTANCE=prod was already refused before lock
  # acquisition above, and unset DIGBY_INSTANCE is forced to `selfhost` below so
  # auto-update's isolation boundary always refuses any production origin.
  # Runs the SAME sanctioned updater as the timer so there is
  # exactly one code path that advances the stack: isolation boundary,
  # ff-only merge, DEPLOY_SHA provenance, build-failure rollback. It also
  # reconciles drift — a pull deploy may have replaced the fork build with
  # published images while the checkout stayed current; auto-update's drift
  # check rebuilds them here.
  REPO_DIR="${DIGBY_REPO_DIR:-/opt/digby}"
  BRANCH="${DIGBY_BRANCH:-main}"
  AUTO_UPDATE="$REPO_DIR/scripts/selfhost/auto-update.sh"
  log "deploy: fork self-deploy from ${REPO_DIR} (branch ${BRANCH}) (requested by ${BY:-unknown})"
  if [ ! -f "$AUTO_UPDATE" ]; then
    REASON="fork mode: no auto-update checkout at ${REPO_DIR} — set DIGBY_REPO_DIR/DIGBY_BRANCH in the deploy unit (see docs/SELF_HOST.md)"
    log "deploy: refusing — $REASON"
  else
    # Lock already held above; DIGBY_DEPLOY_LOCK_HELD=1 tells the child so it
    # does not deadlock against its own parent.
    deploy_stack_sweep
    # Fork mode is self-host-only (cloud production deploys via Actions blue-green,
    # never deploy/selfhost/deploy.sh), so default an unset DIGBY_INSTANCE to
    # `selfhost` (fail-closed isolation boundary — pinned by deploy.test.sh).
    if "${strip_keys[@]}" \
        DIGBY_REPO_DIR="$REPO_DIR" \
        DIGBY_BRANCH="$BRANCH" \
        DIGBY_INSTANCE="${DIGBY_INSTANCE:-selfhost}" \
        DIGBY_DEPLOY_LOCK="$(deploy_lock_file)" \
        DIGBY_DEPLOY_LOCK_HELD=1 \
        bash "$AUTO_UPDATE" >> "$LOG" 2>&1; then
      # auto-update exits 0 both after a rebuild AND on "up to date" — the
      # health gate is the verdict either way (review B4 discipline).
      if deploy_health; then
        RESULT=success
      else
        REASON="fork deploy finished but backend is not healthy (see log tail)"
        log "deploy: fork self-deploy completed but backend NOT healthy"
      fi
    else
      REASON="fork self-deploy failed (see log tail)"
      log "deploy: fork self-deploy FAILED"
    fi
  fi
else
  REASON="unknown mode"
  log "deploy: unknown mode '$MODE'"
fi

REVISION=$(docker inspect digby-backend --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' 2>/dev/null || true)
# Both sides must be able to read/replace these files (nodejs uid 1001 owns the
# API side; root runs this unit) — write_status chowns status.json + deploy.log
# to $STATE's numeric uid:gid so the request/status exchange works cleanly.
write_status "$MODE" "${TAG:-keep}" "$RESULT" "$REASON" "$BY" "$REVISION"
log "deploy: $RESULT (revision=${REVISION:-unknown})"
exit 0
