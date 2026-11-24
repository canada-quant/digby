#!/usr/bin/env bash
# sync-upstream.test.sh — hermetic tests for scripts/selfhost/sync-upstream.sh
# Uses strictly synthetic RFC6598/example specimens (zero real infra literals).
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
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check)"
if echo "$OUT" | grep -q '"behind": 1' && echo "$OUT" | grep -q '"ahead": 1' && echo "$OUT" | grep -q '"clean_merge_possible": true'; then
  ok "--check detects ahead=1 behind=1 clean_merge_possible=true"
else
  bad "--check unexpected output: $OUT"
fi

# 2. --sync --apply refuses wrong branch (DIGBY_BRANCH guard)
git checkout -q -b other-branch
set +e
DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply >/dev/null 2>&1
RC=$?
set -e
git checkout -q main
git branch -q -D other-branch
if [ "$RC" -eq 1 ]; then
  ok "--sync --apply refuses branch != DIGBY_BRANCH"
else
  bad "expected branch mismatch refusal rc=1, got $RC"
fi

# 3. --sync --apply --verify-cmd "exit 1" rolls back cleanly with exit 11
HEAD_BEFORE="$(git rev-parse HEAD)"
set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply --verify-cmd "exit 1" 2>/dev/null)"
RC=$?
set -e
HEAD_AFTER="$(git rev-parse HEAD)"
if [ "$RC" -eq 11 ] && [ "$HEAD_BEFORE" = "$HEAD_AFTER" ]; then
  ok "--sync rolls back cleanly when --verify-cmd fails (exit 11)"
else
  bad "verify rollback failed: rc=$RC before=$HEAD_BEFORE after=$HEAD_AFTER out=$OUT"
fi

# 4. --sync --apply succeeds and pulls upstream-feature.txt while keeping fork learning
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply --verify-cmd "test -f upstream-feature.txt")"
if echo "$OUT" | grep -q '"status":"synced"' && [ -f upstream-feature.txt ] && grep -q "local-learning" fork.txt; then
  ok "--sync --apply merges upstream cleanly and preserves fork customization"
else
  bad "--sync --apply failed: $OUT"
fi

# 5. --propose-pr happy path: cherry-picks a clean fork commit onto upstream/main, pushes to fork.git, calls gh pr create
echo "reusable-fix" > good-fix.txt
git add good-fix.txt && git commit -m "feat: reusable fix" >/dev/null
GOOD_SHA="$(git rev-parse HEAD)"
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/good-fix" --title "feat: reusable fix" --verify-cmd "test -f good-fix.txt")"
if echo "$OUT" | grep -q '"status":"pr_created"' \
  && echo "$OUT" | grep -q 'pull/999' \
  && git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/good-fix \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr pushes clean branch to fork, opens PR via gh, and restores original branch"
else
  bad "--propose-pr happy path failed: out=$OUT branch=$(git rev-parse --abbrev-ref HEAD)"
fi

# 6. --propose-pr scrub pre-flight blocks synthetic RFC6598 CGNAT IP in diff BEFORE push (exit 12)
SYNTH_CGNAT="100.64.0.9"
echo "host=${SYNTH_CGNAT}" > leak.txt
git add leak.txt && git commit -m "chore: synthetic cgnat specimen" >/dev/null
LEAK_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$LEAK_SHA" --branch "upstream/leak-test" --title "chore: leak" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] \
  && echo "$OUT" | grep -q '"status":"scrub_preflight_failed"' \
  && echo "$OUT" | grep -q 'tailnet_cgnat_ip' \
  && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/leak-test \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr scrub pre-flight blocks synthetic CGNAT IP before push (exit 12)"
else
  bad "--propose-pr scrub pre-flight CGNAT failed: rc=$RC out=$OUT"
fi

# 7. --propose-pr scrub pre-flight blocks modern sk-proj key shape AND PR body leaks AND custom forbid rules (exit 12)
SYNTH_KEY="sk-proj-$(printf 'A%.0s' {1..24})"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/body-leak" --title "feat: clean" --body "leaked ${SYNTH_KEY}" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'secret_shape' && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/body-leak; then
  ok "--propose-pr scrub pre-flight blocks sk-proj key in PR body before push (exit 12)"
else
  bad "--propose-pr body scrub failed: rc=$RC out=$OUT"
fi

printf 'forbid\tinternal-domain\tinternal\\.example\\.lan\n' > "$WORK/custom-scrub.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/custom-scrub.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/custom-rule" --title "connect to internal.example.lan" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rule:internal-domain' && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/custom-rule; then
  ok "--propose-pr honors custom DIGBY_SCRUB_RULES_FILE forbid rules on PR title (exit 12)"
else
  bad "--propose-pr custom scrub rule failed: rc=$RC out=$OUT"
fi

# 8. --propose-pr verify failure rolls back and does NOT push (exit 11)
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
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

# 9. Conflict case (including modify/delete): --check parses exact filenames, --sync exits 10, --propose-pr cherry-pick conflict exits 10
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

CHECK_OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check)"
if echo "$CHECK_OUT" | grep -q '"clean_merge_possible": false' \
  && echo "$CHECK_OUT" | grep -q '"shared.txt"' \
  && echo "$CHECK_OUT" | grep -q '"moddel.txt"' \
  && ! echo "$CHECK_OUT" | grep -q '"tree."'; then
  ok "--check accurately lists both content and modify/delete conflicted paths"
else
  bad "--check conflict parsing failed: $CHECK_OUT"
fi

set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 10 ] && echo "$OUT" | grep -q '"status": "conflicts"' && echo "$OUT" | grep -q 'shared.txt' && [ -z "$(git status --porcelain)" ]; then
  ok "--sync conflicts return exit 10 with JSON conflicted_files and abort cleanly"
else
  bad "--sync conflict test failed: rc=$RC out=$OUT status=$(git status --porcelain)"
fi

set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$CONFLICT_SHA" --branch "upstream/conflict-test" --title "conflict" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 10 ] && echo "$OUT" | grep -q '"status":"cherry_pick_conflicts"' && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ] && [ -z "$(git status --porcelain)" ]; then
  ok "--propose-pr cherry-pick conflict exits 10 and cleans branch cleanly"
else
  bad "--propose-pr conflict test failed: rc=$RC out=$OUT"
fi

# 10. Isolation boundary blocks DIGBY_UPSTREAM_SLUG=example-org/crossmodel AND upstream prod remote (exit 3)
set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_SLUG="example-org/crossmodel" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "ISOLATION BOUNDARY"; then
  ok "isolation boundary blocks DIGBY_UPSTREAM_SLUG targeting production slug (exit 3)"
else
  bad "isolation boundary PR-target slug failed: rc=$RC out=$OUT"
fi

git remote set-url upstream "https://github.com/example-org/crossmodel.git"
set +e
OUT="$(DIGBY_INSTANCE=selfhost bash "$SCRIPT" --check 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "ISOLATION BOUNDARY"; then
  ok "isolation boundary blocks production upstream remote (exit 3)"
else
  bad "isolation boundary upstream remote failed: rc=$RC out=$OUT"
fi

# 11. Isolation boundary fails closed when origin remote is missing/empty
git remote remove origin
set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "no resolvable 'origin'"; then
  ok "isolation boundary fails closed on missing origin remote (exit 3)"
else
  bad "missing origin isolation boundary failed: rc=$RC out=$OUT"
fi

echo "sync-upstream.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]
