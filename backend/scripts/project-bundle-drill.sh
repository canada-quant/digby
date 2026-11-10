#!/usr/bin/env bash
# Project-bundle RESTORE DRILL runner (goal 7ee40dc6 / todo 16c321e5).
#
# Builds a DISPOSABLE local pgvector cluster under the worktree's gitignored tmp/,
# applies the real migration chain, seeds a synthetic Schooltime-shaped fixture,
# then runs the SHIPPED export and import paths across two databases and asserts
# the result. Never touches production or a paired Edge instance: every URL is
# 127.0.0.1 and the cluster is deleted by `rm -rf tmp/pgdata`.
#
# Usage: bash backend/scripts/project-bundle-drill.sh          (full drill)
#        bash backend/scripts/project-bundle-drill.sh --keep   (leave the cluster up)
set -euo pipefail

WT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
PORT="${PGPORT_LOCAL:-55432}"
export LD_LIBRARY_PATH="$WT/tmp/pglocal/usr/lib/x86_64-linux-gnu:${LD_LIBRARY_PATH:-}"
export PSQL="$WT/tmp/pglocal/usr/lib/postgresql/15/bin/psql"
SRC_URL="postgresql://postgres@127.0.0.1:$PORT/bundle_src?sslmode=disable"
DST_URL="postgresql://postgres@127.0.0.1:$PORT/bundle_dst?sslmode=disable"
NEW_URL="postgresql://postgres@127.0.0.1:$PORT/bundle_new?sslmode=disable"
WORK="$WT/tmp/drill"
BUNDLE="$WORK/bundle.json"

hr() { printf '\n=== %s ===\n' "$*"; }

hr "0. local pgvector cluster"
bash "$WT/backend/scripts/pg-ephemeral.sh"

hr "1. migration chain on the scratch databases"
# bundle_src is REBUILT every run (the fixture is the input to the drill and must
# be reproducible). The two TARGET databases are DROPPED and recreated, so a
# re-run can never inherit a previous run's project and quietly "pass".
for db in bundle_src bundle_dst bundle_new; do
  "$PSQL" -h 127.0.0.1 -p "$PORT" -U postgres -q \
    -c "DROP DATABASE IF EXISTS $db WITH (FORCE)" \
    -c "CREATE DATABASE $db" >/dev/null
done
echo "dropped + recreated bundle_src, bundle_dst, bundle_new (disposable by construction)"
cd "$WT/backend"
for db in bundle_src bundle_dst bundle_new; do
  DATABASE_URL="postgresql://postgres@127.0.0.1:$PORT/$db?sslmode=disable" npx prisma migrate deploy >/dev/null
done
echo "migration chain: $(DATABASE_URL=$SRC_URL npx prisma migrate status 2>&1 | grep -oE '[0-9]+ migrations have been applied' | head -1) on bundle_src, and the same chain on bundle_dst + bundle_new"

# The service boots through src/config/env.ts, which zod-validates and exits on a
# missing REQUIRED var. These are drill-local dummies — no real secret is used and
# nothing here is read by the bundle path.
export NODE_ENV=test
export REDIS_URL='redis://127.0.0.1:6379'
export JWT_SECRET='drill-drill-drill-drill-drill-drill-0001'
export JWT_REFRESH_SECRET='drill-drill-drill-drill-drill-drill-0002'

hr "2. seed the Schooltime-shaped fixture (source)"
DATABASE_URL="$SRC_URL" npx tsx src/scripts/project-bundle-drill.ts seed "$SRC_URL"

hr "3. denylist refusal proof (both directions, no database)"
npx tsx src/scripts/project-bundle-drill.ts denylist

hr "4. EXPORT through the shipped CLI path"
mkdir -p "$WORK"
DATABASE_URL="$SRC_URL" npx tsx src/scripts/project-bundle.ts export drill-schooltime "$BUNDLE"

hr "5. PRE-CREATE destination accounts (accounts are never bulk-copied)"
DATABASE_URL="$DST_URL" npx tsx src/scripts/project-bundle-drill.ts seed-accounts "$DST_URL"
DATABASE_URL="$NEW_URL" npx tsx src/scripts/project-bundle-drill.ts seed-accounts "$NEW_URL"

hr "6. IMPORT through the shipped CLI path (preserve ids)"
DATABASE_URL="$DST_URL" npx tsx src/scripts/project-bundle.ts import "$BUNDLE" --owner-user drill-user-owner

hr "7. ASSERT source vs target"
DATABASE_URL="$DST_URL" npx tsx src/scripts/project-bundle-drill.ts assert "$SRC_URL" "$DST_URL" "$BUNDLE"

hr "8. RE-EMBED the imported chunks through the SHIPPED repair path"
DATABASE_URL="$DST_URL" npx tsx src/scripts/project-bundle-drill.ts reembed "$DST_URL" drill-schooltime

hr "9. IMPORT again with --new-ids (proves ids are REMAPPED, not just preserved)"
DATABASE_URL="$NEW_URL" npx tsx src/scripts/project-bundle.ts import "$BUNDLE" \
  --owner-user drill-user-owner --new-ids --name 'Schooltime Pilot (remapped)'

hr "10. ASSERT the remapped copy"
DATABASE_URL="$NEW_URL" npx tsx src/scripts/project-bundle-drill.ts assert-remapped "$SRC_URL" "$NEW_URL"

hr "11. RE-IMPORT refusal (a project id already present must be refused)"
set +e
DATABASE_URL="$DST_URL" npx tsx src/scripts/project-bundle.ts import "$BUNDLE" --owner-user drill-user-owner >"$WORK/reimport.log" 2>&1
REIMPORT_RC=$?
set -e
echo "re-import exit code: $REIMPORT_RC (must be 4 = refused)"
tail -2 "$WORK/reimport.log"
test "$REIMPORT_RC" -eq 4 || { echo "FAIL: re-import was not refused"; exit 1; }

if [ "${1:-}" != "--keep" ]; then
  hr "done"
  echo "Cluster left running on 127.0.0.1:$PORT (rm -rf $WT/tmp/pgdata to discard)."
fi

echo
echo "DRILL COMPLETE — export→import round-tripped across three scratch databases."