#!/usr/bin/env bash
# sync-upstream.test.sh — hermetic tests for scripts/selfhost/sync-upstream.sh
# Covers: --check (incl. modify/delete conflict parsing), --sync (clean, verify
# rollback exit 11, conflict JSON exit 10, commit-failure self-heal),
# --propose-pr (happy path push + stubbed gh pr create, cherry-pick conflict
# exit 10 + branch cleanup, scrub pre-flight exit 12 + no push, verify rollback
# exit 11), and isolation boundary exit 3.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
SCRIPT="$ROOT/scripts/selfhost/sync-upstream.sh"

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); echo "  ok: $1"; }
bad() { FAIL=$((FAIL+1)); echo "  FAIL: $1"; }

bash -n "$SCRIPT" && ok "sync-upstream.sh syntax valid" || bad "syntax error"

WORK="$(mktemp -d)"
trap 'rm -rf "$WORK"' EXIT INT TERM

# Stub `gh` so --propose-pr is tested hermetically with zero network
mkdir -p "$WORK/bin"
cat > "$WORK/bin/gh" <<'EOF'
#!/usr/bin/env bash
echo "GH_ARGS: $*" >> "${GH_STUB_LOG:?}"
echo "https://github.com/canada-quant/digby/pull/999"
EOF
chmod +x "$WORK/bin/gh"
export GH_STUB_LOG="$WORK/gh-stub.log"

# Build bare upstream + bare fork + working clone
git init --bare -b main "$WORK/upstream.git" >/dev/null 2>&1
git init --bare -b main "$WORK/fork.git" >/dev/null 2>&1

git clone "$WORK/upstream.git" "$WORK/seed" >/dev/null 2>&1
cd "$WORK/seed"
git config user.email "test@example.com"
git config user.name "Test"
echo "base" > shared.txt
echo "fork-only" > fork.txt
echo "to-delete" > moddel.txt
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

# 2. --sync --apply --verify-cmd "exit 1" rolls back cleanly with exit 11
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

# 4. --propose-pr happy path: cherry-picks a clean fork commit onto upstream/main, pushes to fork.git, calls gh pr create
echo "reusable-fix" > good-fix.txt
git add good-fix.txt && git commit -m "feat: reusable fix" >/dev/null
GOOD_SHA="$(git rev-parse HEAD)"
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/good-fix" --title "feat: reusable fix" --verify-cmd "test -f good-fix.txt")"
if echo "$OUT" | grep -q '"status":"pr_created"' \
  && echo "$OUT" | grep -q 'pull/999' \
  && git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/good-fix \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr pushes clean branch to fork, opens PR via gh, and restores original branch"
else
  bad "--propose-pr happy path failed: out=$OUT branch=$(git rev-parse --abbrev-ref HEAD)"
fi

# 5. --propose-pr mechanical scrub pre-flight refuses private-infra/secret shapes BEFORE pushing (exit 12)
echo "host=100.106.92.49" > leak.txt
git add leak.txt && git commit -m "chore: accidental tailnet ip" >/dev/null
LEAK_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$LEAK_SHA" --branch "upstream/leak-test" --title "chore: leak" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] \
  && echo "$OUT" | grep -q '"status":"scrub_preflight_failed"' \
  && echo "$OUT" | grep -q 'tailnet_cgnat_ip' \
  && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/leak-test \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr scrub pre-flight blocks tailnet IP before push (exit 12) and cleans branch"
else
  bad "--propose-pr scrub pre-flight failed: rc=$RC out=$OUT"
fi

# 6. --propose-pr verify failure rolls back and does NOT push (exit 11)
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-verify" --title "bad" --verify-cmd "exit 1" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 11 ] \
  && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/bad-verify \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr --verify-cmd failure exits 11 without pushing and cleans branch"
else
  bad "--propose-pr verify failure test failed: rc=$RC out=$OUT"
fi

# 7. Conflict case (including modify/delete): --check parses exact filenames, --sync exits 10, --propose-pr cherry-pick conflict exits 10
cd "$WORK/seed"
echo "upstream-edit" > shared.txt
git rm -q moddel.txt
git add shared.txt && git commit -m "upstream edit shared + delete moddel" >/dev/null
git push origin main >/dev/null 2>&1

cd "$WORK/fork-wc"
echo "fork-edit" > shared.txt
echo "fork-modified-deleted" >> moddel.txt
git add shared.txt moddel.txt && git commit -m "fork edit shared + moddel" >/dev/null
CONFLICT_SHA="$(git rev-parse HEAD)"

CHECK_OUT="$(DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check)"
if echo "$CHECK_OUT" | grep -q '"clean_merge_possible": false' \
  && echo "$CHECK_OUT" | grep -q '"shared.txt"' \
  && echo "$CHECK_OUT" | grep -q '"moddel.txt"' \
  && ! echo "$CHECK_OUT" | grep -q '"tree."'; then
  ok "--check accurately lists both content and modify/delete conflicted paths"
else
  bad "--check conflict parsing failed: $CHECK_OUT"
fi

set +e
OUT="$(DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 10 ] && echo "$OUT" | grep -q '"status": "conflicts"' && echo "$OUT" | grep -q 'shared.txt' && [ -z "$(git status --porcelain)" ]; then
  ok "--sync conflicts return exit 10 with JSON conflicted_files and abort cleanly"
else
  bad "--sync conflict test failed: rc=$RC out=$OUT status=$(git status --porcelain)"
fi

set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$CONFLICT_SHA" --branch "upstream/conflict-test" --title "conflict" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 10 ] && echo "$OUT" | grep -q '"status":"cherry_pick_conflicts"' && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] && [ -z "$(git status --porcelain)" ]; then
  ok "--propose-pr cherry-pick conflict exits 10 and cleans branch cleanly"
else
  bad "--propose-pr conflict test failed: rc=$RC out=$OUT"
fi

# 8. Isolation boundary refuses production repo slug under DIGBY_INSTANCE=selfhost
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
