#!/usr/bin/env bash
# sync-upstream.test.sh — hermetic tests for scripts/selfhost/sync-upstream.sh
# (check, clean sync, verify-cmd rollback, conflict JSON exit 10, isolation boundary).
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/selfhost/sync-upstream.sh"

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

bash -n "$SCRIPT" && ok "sync-upstream.sh syntax valid" || bad "syntax error"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

# Build bare upstream + bare fork + working clone
git init --bare -b main "$WORK/upstream.git" >/dev/null 2>&1
git init --bare -b main "$WORK/fork.git" >/dev/null 2>&1

git clone "$WORK/upstream.git" "$WORK/seed" >/dev/null 2>&1
cd "$WORK/seed"
git config user.email "test@example.com"
git config user.name "Test"
echo "base" > shared.txt
echo "fork-only" > fork.txt
git add . && git commit -m "initial" >/dev/null
git push origin main >/dev/null 2>&1
git push "$WORK/fork.git" main >/dev/null 2>&1

# Upstream advances cleanly on a disjoint file
echo "from-upstream" > upstream-feature.txt
git add upstream-feature.txt && git commit -m "upstream feature" >/dev/null
git push origin main >/dev/null 2>&1

# Working fork clone
git clone "$WORK/fork.git" "$WORK/fork-wc" >/dev/null 2>&1
cd "$WORK/fork-wc"
git config user.email "test@example.com"
git config user.name "Test"
git remote add upstream "$WORK/upstream.git"
echo "local-learning" >> fork.txt
git add fork.txt && git commit -m "fork learning" >/dev/null

# 1. --check reports ahead=1 behind=1 clean_merge_possible=true
OUT="$(DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check)"
if echo "$OUT" | grep -q '"behind": 1' && echo "$OUT" | grep -q '"ahead": 1' && echo "$OUT" | grep -q '"clean_merge_possible": true'; then
  ok "--check detects ahead=1 behind=1 clean_merge_possible=true"
else
  bad "--check unexpected output: $OUT"
fi

# 2. --sync --apply --verify-cmd "false" rolls back cleanly with exit 11
HEAD_BEFORE="$(git rev-parse HEAD)"
set +e
OUT="$(DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply --verify-cmd "exit 1" 2>/dev/null)"
RC=$?
set -e
HEAD_AFTER="$(git rev-parse HEAD)"
if [ "$RC" -eq 11 ] && [ "$HEAD_BEFORE" = "$HEAD_AFTER" ]; then
  ok "--sync rolls back cleanly when --verify-cmd fails (exit 11)"
else
  bad "verify rollback failed: rc=$RC before=$HEAD_BEFORE after=$HEAD_AFTER out=$OUT"
fi

# 3. --sync --apply succeeds and pulls upstream-feature.txt while keeping fork learning
OUT="$(DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply --verify-cmd "test -f upstream-feature.txt")"
if echo "$OUT" | grep -q '"status":"synced"' && [ -f upstream-feature.txt ] && grep -q "local-learning" fork.txt; then
  ok "--sync --apply merges upstream cleanly and preserves fork customization"
else
  bad "--sync --apply failed: $OUT"
fi

# 4. Conflict case: both upstream and fork edit shared.txt -> exit 10 + conflicted_files JSON
cd "$WORK/seed"
echo "upstream-edit" > shared.txt
git add shared.txt && git commit -m "upstream edit shared" >/dev/null
git push origin main >/dev/null 2>&1

cd "$WORK/fork-wc"
echo "fork-edit" > shared.txt
git add shared.txt && git commit -m "fork edit shared" >/dev/null

set +e
OUT="$(DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 10 ] && echo "$OUT" | grep -q '"status": "conflicts"' && echo "$OUT" | grep -q 'shared.txt' && [ -z "$(git status --porcelain)" ]; then
  ok "conflicts return exit 10 with JSON conflicted_files and abort cleanly by default"
else
  bad "conflict test failed: rc=$RC out=$OUT status=$(git status --porcelain)"
fi

# 5. Isolation boundary refuses production repo slug under DIGBY_INSTANCE=selfhost
git remote set-url upstream "https://github.com/example-org/crossmodel.git"
set +e
OUT="$(DIGBY_INSTANCE=selfhost bash "$SCRIPT" --check 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "ISOLATION BOUNDARY"; then
  ok "isolation boundary blocks production repo slug (exit 3)"
else
  bad "isolation boundary failed: rc=$RC out=$OUT"
fi

echo "sync-upstream.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
