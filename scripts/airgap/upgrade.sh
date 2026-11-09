#!/usr/bin/env bash
# upgrade.sh / rollback.sh — the air-gap upgrade and rollback pair.
# (Enterprise Phase 3, todo e1578987.)
#
# THE ONE IDEA THAT MAKES BOTH WORK WITHOUT A NETWORK
#   A "version" here is a BUNDLE, not a tag. Upgrading loads the new bundle's
#   images ALONGSIDE the old ones (docker load is additive) and switches the
#   compose file. Rolling back switches the compose file back — the old images
#   are still in the local daemon, so rollback needs no transfer, no registry and
#   no rebuild. That is why the bundle pins exact refs: the images ARE the
#   rollback targets.
#
# WHAT ROLLBACK DOES AND DOES NOT DO — read this before running it
#   It restores the APPLICATION (containers + manifests) to the previous bundle.
#   It does NOT restore the database schema. Prisma migrations are forward-only;
#   the repository says so explicitly ("ROLLBACK: there is none, by design").
#   A rollback across a migration that changed the schema in a way the older code
#   cannot read WILL break the app.
#
#   The pre-upgrade pg_dump (Helm path) / manual dump (compose path) is the only
#   thing that restores DATA, and restoring it LOSES every write made after the
#   dump was taken. The script says so out loud rather than letting an operator
#   discover it during an incident.
#
# USAGE
#   ./upgrade.sh  <new-bundle-dir>        # load + switch to the new bundle
#   ./rollback.sh <previous-bundle-dir>   # switch back to a bundle still loaded
set -euo pipefail

MODE=${AIRGAP_MODE:-$(basename "$0" .sh)}
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
TARGET=${1:-}
say() { echo "  $*"; }
step() { echo; echo "== $* =="; }
die() { echo "$MODE.sh: $1" >&2; exit "${2:-1}"; }

[ -n "$TARGET" ] || die "usage: $MODE.sh <bundle-dir>"
[ -d "$TARGET" ] || die "not a directory: $TARGET"

CURRENT=$HERE
CUR_COMPOSE=$CURRENT/compose/docker-compose.airgap.yml
NEW_COMPOSE=$TARGET/compose/docker-compose.airgap.yml

cur_version() { node -e 'try{console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).bundleVersion)}catch{console.log("unknown")}' "$1/manifest.json" 2>/dev/null || echo unknown; }

FROM=$(cur_version "$CURRENT")
TO=$(cur_version "$TARGET")
say "from bundle $FROM  ->  bundle $TO"

if [ "$MODE" = "upgrade" ]; then
  step "1/4 verifying the new bundle"
  bash "$TARGET/verify-bundle.sh" "$TARGET" || die "new bundle failed verification — aborting (nothing changed)" 2

  step "2/4 loading the new images (additive — the old images stay for rollback)"
  bash "$TARGET/load-images.sh" "$TARGET" || die "image load failed — nothing changed" 3

  step "3/4 database safety"
  cat <<'EOF'
  IMPORTANT: schema migrations are FORWARD-ONLY.
  If this upgrade includes a migration, the previous bundle may no longer be
  able to read the database, and rollback will NOT save you. Take a dump first:

    docker compose --env-file <current>/.env -f <current>/compose/docker-compose.airgap.yml exec -T postgres \
      pg_dump -U digby -d digby -Fc > digby-pre-upgrade-$(date -u +%Y%m%dT%H%M%SZ).dump

  Restoring that dump afterwards LOSES every write made since it was taken.
EOF
  printf 'Continue with the upgrade? [y/N] '; read -r a
  case "$a" in y|Y) ;; *) die "aborted — nothing changed";; esac
fi

step "$([ "$MODE" = "upgrade" ] && echo 4/4 || echo 1/2) switching the stack to bundle $TO"
# The migrate one-shot runs from the NEW compose on `up`, which is what applies
# the schema change — and why the dump warning above is not boilerplate.
( cd "$TARGET" && docker compose --env-file "$TARGET/.env" -f "$NEW_COMPOSE" up -d --remove-orphans )

step "$([ "$MODE" = "upgrade" ] && echo "4/4 health" || echo 2/2 health)"
PORT=$(grep -E '^SELFHOST_PORT=' "$TARGET/.env" 2>/dev/null | cut -d= -f2)
PORT=${PORT:-8080}
BASE="http://127.0.0.1:${PORT}"
HEALTHY=0
for i in $(seq 1 60); do
  if curl -fsS "$BASE/api/health" 2>/dev/null | grep -q '"healthy"'; then HEALTHY=1; break; fi
  sleep 15
done
if [ "$HEALTHY" != "1" ]; then
  echo "--- diagnostics ---" >&2
  ( cd "$TARGET" && docker compose --env-file "$TARGET/.env" -f "$NEW_COMPOSE" ps ) >&2 || true
  ( cd "$TARGET" && docker compose --env-file "$TARGET/.env" -f "$NEW_COMPOSE" logs --no-color --tail=80 migrate backend ) >&2 || true
  die "bundle $TO is NOT healthy. Roll back with: $CURRENT/rollback.sh $CURRENT" 4
fi

# The revision label proves WHICH code is serving — the same binding the release
# pipeline uses (image label org.opencontainers.image.revision == health revision).
REV=$(curl -fsS "$BASE/api/health" | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).revision||"unknown")}catch{console.log("unknown")}})' 2>/dev/null || echo unknown)
say "healthy; serving revision $REV"
echo
echo "$MODE OK — bundle $TO is live (was $FROM)"
echo "  Roll back with: $TARGET/rollback.sh $CURRENT"