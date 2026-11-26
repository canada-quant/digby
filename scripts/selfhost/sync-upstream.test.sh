#!/usr/bin/env bash
# sync-upstream.test.sh — hermetic tests for scripts/selfhost/sync-upstream.sh
# Uses strictly synthetic RFC6598/example specimens (zero real infra literals).
set -euo pipefail
export GIT_TERMINAL_PROMPT=0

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
if [ "${1:-}" = "auth" ] && [ "${2:-}" = "status" ]; then
  [ "${GH_STUB_AUTH_FAIL:-0}" = "1" ] && exit 1
  exit 0
fi
echo "GH_ARGS: $*" >> "${GH_STUB_LOG:?}"
if [ "${GH_STUB_PR_FAIL:-0}" = "1" ]; then
  echo "simulated gh pr create failure" >&2
  exit 1
fi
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

# 3b. --sync dry-run (without --apply) succeeds cleanly without advancing HEAD
HEAD_DRY="$(git rev-parse HEAD)"
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync)"
if echo "$OUT" | grep -q '"status":"clean_dry_run"' && [ "$(git rev-parse HEAD)" = "$HEAD_DRY" ] && [ -z "$(git status --porcelain)" ]; then
  ok "--sync dry-run checks clean merge without advancing HEAD"
else
  bad "--sync dry-run failed: out=$OUT"
fi

# 4. --sync --apply succeeds and pulls upstream-feature.txt while keeping fork learning (and reports post-merge behind:0)
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply --verify-cmd "test -f upstream-feature.txt")"
if echo "$OUT" | grep -q '"status":"synced"' && echo "$OUT" | grep -q '"behind":0' && [ -f upstream-feature.txt ] && grep -q "local-learning" fork.txt; then
  ok "--sync --apply merges upstream cleanly, preserves fork customization, and reports post-merge behind:0"
else
  bad "--sync --apply failed: $OUT"
fi

# 5. --propose-pr happy path (also verifies anchored sk- does NOT false-positive on prose like task-migration-...,
#    and deletes local temp PR branch so retrying the same branch name succeeds)
echo "reusable-fix task-migration-to-the-new-architecture" > good-fix.txt
git add good-fix.txt && git commit -m "feat: reusable fix" >/dev/null
GOOD_SHA="$(git rev-parse HEAD)"
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/good-fix" --title "feat: reusable fix" --verify-cmd "test -f good-fix.txt")"
if echo "$OUT" | grep -q '"status":"pr_created"' \
  && echo "$OUT" | grep -q 'pull/999' \
  && git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/good-fix \
  && ! git show-ref --verify --quiet refs/heads/upstream/good-fix \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr pushes clean branch, opens PR via gh, restores branch, and cleans local temp branch"
else
  bad "--propose-pr happy path failed: out=$OUT branch=$(git rev-parse --abbrev-ref HEAD)"
fi

# 5b. --propose-pr preflights gh auth status BEFORE creating/pushing any branch (exit 1)
set +e
OUT="$(PATH="$WORK/bin:$PATH" GH_STUB_AUTH_FAIL=1 DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/no-gh-auth" --title "feat: unauthed" 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 1 ] \
  && echo "$OUT" | grep -q "not authenticated" \
  && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/no-gh-auth \
  && ! git show-ref --verify --quiet refs/heads/upstream/no-gh-auth \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr preflights gh auth before branch creation or push (exit 1)"
else
  bad "--propose-pr gh auth preflight failed: rc=$RC out=$OUT branch=$(git rev-parse --abbrev-ref HEAD)"
fi

# 5c. --propose-pr trap restores ORIG_BRANCH, deletes local PR_BRANCH, AND deletes pushed remote branch if gh pr create fails
set +e
OUT="$(PATH="$WORK/bin:$PATH" GH_STUB_PR_FAIL=1 DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/gh-fail-trap" --title "feat: trap test" 2>&1)"
RC=$?
set -e
if [ "$RC" -ne 0 ] \
  && ! git show-ref --verify --quiet refs/heads/upstream/gh-fail-trap \
  && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/gh-fail-trap \
  && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr EXIT trap restores main and removes both local and pushed remote branch on gh failure"
else
  bad "--propose-pr trap cleanup failed: rc=$RC out=$OUT branch=$(git rev-parse --abbrev-ref HEAD)"
fi

# 5c2. --propose-pr works from detached HEAD and restores exact detached SHA
DETACH_SHA="$(git rev-parse HEAD)"
git checkout -q --detach "$DETACH_SHA"
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/detached-ok" --title "feat: detached")"
AFTER_DETACH_REF="$(git rev-parse --abbrev-ref HEAD)"
AFTER_DETACH_SHA="$(git rev-parse HEAD)"
git checkout -q main
if echo "$OUT" | grep -q '"status":"pr_created"' && [ "$AFTER_DETACH_REF" = "HEAD" ] && [ "$AFTER_DETACH_SHA" = "$DETACH_SHA" ]; then
  ok "--propose-pr restores exact detached HEAD SHA after run"
else
  bad "--propose-pr detached HEAD restore failed: ref=$AFTER_DETACH_REF sha=$AFTER_DETACH_SHA expected=$DETACH_SHA out=$OUT"
fi

# 5c3. --propose-pr fails closed (exit 12) when a scrub channel fails (even inside errexit-suppressed `if !` context)
mkdir -p "$WORK/bad-awk"
cat > "$WORK/bad-awk/awk" <<'EOF'
#!/usr/bin/env bash
exit 2
EOF
chmod +x "$WORK/bad-awk/awk"
set +e
OUT="$(PATH="$WORK/bad-awk:$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/scrub-ch-fail" --title "feat: ch fail" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] \
  && echo "$OUT" | grep -q 'scrub_channel_failed:diff_awk' \
  && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/scrub-ch-fail; then
  ok "--propose-pr scrub channel failure fails closed (exit 12, zero push)"
else
  bad "--propose-pr scrub channel fail-closed test failed: rc=$RC out=$OUT"
fi

# 5d. --propose-pr refuses option injection in --commits and separates non-conflict cherry-pick failure (exit 1)
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "--help" --branch "upstream/opt-inj" --title "feat: opt" 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q "invalid commit specifier"; then
  ok "--propose-pr rejects option-like --commits specifier (exit 1)"
else
  bad "--propose-pr option-injection guard failed: rc=$RC out=$OUT"
fi

# Empty commit causes cherry-pick failure with zero unmerged files -> exit 1 (cherry_pick_failed), not exit 10
git commit --allow-empty -m "chore: empty commit" >/dev/null
EMPTY_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$EMPTY_SHA" --branch "upstream/empty-pick" --title "chore: empty" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q '"status":"cherry_pick_failed"' && [ "$(git rev-parse --abbrev-ref HEAD)" = "main" ]; then
  ok "--propose-pr separates non-conflict cherry-pick failure (exit 1) from conflicts (exit 10)"
else
  bad "--propose-pr non-conflict cherry-pick test failed: rc=$RC out=$OUT"
fi

# 6. --propose-pr scrub pre-flight blocks top-of-range synthetic RFC6598 CGNAT IP in diff BEFORE push (exit 12)
SYNTH_CGNAT="100.127.254.254"
echo "+host=${SYNTH_CGNAT}" > leak.txt
git add leak.txt && git commit -m "chore: synthetic cgnat specimen with leading plus" >/dev/null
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
  ok "--propose-pr scrub pre-flight blocks synthetic CGNAT IP (even on leading-'+' line) before push (exit 12)"
else
  bad "--propose-pr scrub pre-flight CGNAT failed: rc=$RC out=$OUT"
fi

# 6b. Structural diff header stripping still scans real added lines starting with '+++ b/'
echo "+++ b/host=${SYNTH_CGNAT}" > plus-header-leak.txt
git add plus-header-leak.txt && git commit -m "chore: added line starting with +++ b/" >/dev/null
PLUS_HDR_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$PLUS_HDR_SHA" --branch "upstream/plus-hdr-leak" --title "chore: hdr" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'tailnet_cgnat_ip'; then
  ok "--propose-pr structural header strip still scans added lines starting with '+++ b/' (exit 12)"
else
  bad "--propose-pr +++ b/ added-line scrub failed: rc=$RC out=$OUT"
fi

# 7. --propose-pr scrub pre-flight blocks sk-proj key, db_infra_url, aws_infra_id, prod_repo_slug (commit msg),
#    file path channel, author email channel, branch name channel, binary files, and gitleaks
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

# 7b. db_infra_url + aws_infra_id in diff
echo "url=postgresql://app:pw@db.example.rds.amazonaws.com/db ec2=i-0123456789abcdef0" > infra-leak.txt
git add infra-leak.txt && git commit -m "chore: infra specimen" >/dev/null
INFRA_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$INFRA_SHA" --branch "upstream/infra-leak" --title "chore: infra" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'db_infra_url' && echo "$OUT" | grep -q 'aws_infra_id'; then
  ok "--propose-pr blocks db_infra_url and aws_infra_id in diff (exit 12)"
else
  bad "--propose-pr db/aws scrub failed: rc=$RC out=$OUT"
fi

# 7c. prod_repo_slug in commit message channel
echo "clean-content" > msg-leak.txt
git add msg-leak.txt && git commit -m "chore: synced from example-org/crossmodel" >/dev/null
MSG_LEAK_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$MSG_LEAK_SHA" --branch "upstream/msg-leak" --title "chore: clean title" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'prod_repo_slug'; then
  ok "--propose-pr blocks prod_repo_slug in commit message channel (exit 12)"
else
  bad "--propose-pr commit-message scrub failed: rc=$RC out=$OUT"
fi

# 7d. Custom rules (incl. CRLF) block PR title, branch name, file path, AND commit author email channels
printf 'forbid\tinternal-domain\tinternal\\.example\\.lan\r\n' > "$WORK/custom-scrub.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/custom-scrub.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/custom-rule" --title "connect to internal.example.lan" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rule:internal-domain' && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/custom-rule; then
  ok "--propose-pr honors CRLF DIGBY_SCRUB_RULES_FILE forbid rules on PR title (exit 12)"
else
  bad "--propose-pr custom scrub rule (CRLF/title) failed: rc=$RC out=$OUT"
fi

set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/custom-scrub.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/internal.example.lan-fix" --title "clean title" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rule:internal-domain'; then
  ok "--propose-pr scans PR branch-name channel (exit 12)"
else
  bad "--propose-pr branch-name scrub failed: rc=$RC out=$OUT"
fi

mkdir -p ops
echo "clean runbook" > ops/internal.example.lan-runbook.md
git add ops/internal.example.lan-runbook.md && git commit -m "docs: clean runbook" >/dev/null
PATH_LEAK_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/custom-scrub.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$PATH_LEAK_SHA" --branch "upstream/path-leak" --title "docs: runbook" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rule:internal-domain'; then
  ok "--propose-pr scans changed file-path channel (exit 12)"
else
  bad "--propose-pr file-path scrub failed: rc=$RC out=$OUT"
fi

echo "clean author test" > author-test.txt
git add author-test.txt
GIT_AUTHOR_EMAIL="ops@internal.example.lan" GIT_COMMITTER_EMAIL="ops@internal.example.lan" git commit -m "chore: clean" >/dev/null
AUTHOR_LEAK_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/custom-scrub.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$AUTHOR_LEAK_SHA" --branch "upstream/author-leak" --title "chore: clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rule:internal-domain'; then
  ok "--propose-pr scans commit author/committer email channel (exit 12)"
else
  bad "--propose-pr author-email scrub failed: rc=$RC out=$OUT"
fi

# 7e. Fail-closed DIGBY_SCRUB_RULES_FILE: unreadable, malformed, unknown directive, invalid regex, empty (0 rules)
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/does-not-exist.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-rules-1" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rules_file_unreadable'; then
  ok "DIGBY_SCRUB_RULES_FILE fails closed on unreadable path (exit 12)"
else
  bad "unreadable rules file did not fail closed: rc=$RC out=$OUT"
fi

printf 'forbid\tmissing-regex\n' > "$WORK/malformed.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/malformed.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-rules-2" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rules_malformed_line:1'; then
  ok "DIGBY_SCRUB_RULES_FILE fails closed on malformed forbid line (exit 12)"
else
  bad "malformed rules file did not fail closed: rc=$RC out=$OUT"
fi

printf 'forbid bad-regex [unclosed\n' > "$WORK/space-sep.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/space-sep.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-rules-3" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rules_unknown_directive:1'; then
  ok "DIGBY_SCRUB_RULES_FILE fails closed on non-tab/unknown directive (exit 12)"
else
  bad "unknown directive rules file did not fail closed: rc=$RC out=$OUT"
fi

printf 'forbid\tbroken-re\t[unclosed\n' > "$WORK/invalid-re.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/invalid-re.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-rules-4" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rules_invalid_regex:broken-re'; then
  ok "DIGBY_SCRUB_RULES_FILE fails closed on invalid regex (exit 12)"
else
  bad "invalid regex rules file did not fail closed: rc=$RC out=$OUT"
fi

printf '# comments only\n\n' > "$WORK/empty.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/empty.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-rules-5" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rules_file_empty'; then
  ok "DIGBY_SCRUB_RULES_FILE fails closed when 0 forbid rules loaded (exit 12)"
else
  bad "empty rules file did not fail closed: rc=$RC out=$OUT"
fi

printf 'redact\tignored\tfoo\n' > "$WORK/unsupported.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/unsupported.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/bad-rules-6" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rules_unsupported_directive:redact:1'; then
  ok "DIGBY_SCRUB_RULES_FILE fails closed on unsupported directive (redact) (exit 12)"
else
  bad "unsupported directive rules file did not fail closed: rc=$RC out=$OUT"
fi

# 7f. Binary file refusal (default DIGBY_ALLOW_BINARY_PR=0 blocks; =1 permits)
python3 -c 'open("blob.bin","wb").write(b"\x00\x01\x02\x03\xff\xfe")'
git add blob.bin && git commit -m "chore: binary asset" >/dev/null
BIN_SHA="$(git rev-parse HEAD)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$BIN_SHA" --branch "upstream/bin-blocked" --title "chore: bin" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'binary_file_in_diff'; then
  ok "--propose-pr blocks binary additions by default (exit 12)"
else
  bad "--propose-pr binary refusal failed: rc=$RC out=$OUT"
fi

OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_ALLOW_BINARY_PR=1 DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$BIN_SHA" --branch "upstream/bin-allowed" --title "chore: bin allowed")"
if echo "$OUT" | grep -q '"status":"pr_created"'; then
  ok "--propose-pr permits binary additions when DIGBY_ALLOW_BINARY_PR=1"
else
  bad "--propose-pr DIGBY_ALLOW_BINARY_PR=1 failed: out=$OUT"
fi

# 7g. gitleaks dir leg (stubbed) blocks push with exit 12
mkdir -p "$WORK/gl-bin"
cat > "$WORK/gl-bin/gitleaks" <<'EOF'
#!/usr/bin/env bash
[ "${1:-}" = "dir" ] && exit 1
exit 0
EOF
chmod +x "$WORK/gl-bin/gitleaks"
set +e
OUT="$(PATH="$WORK/gl-bin:$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/gl-block" --title "clean" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'gitleaks'; then
  ok "--propose-pr invokes gitleaks dir and blocks on findings (exit 12)"
else
  bad "--propose-pr gitleaks dir test failed: rc=$RC out=$OUT"
fi

# 8. --propose-pr verify failure AND mutating --verify-cmd roll back cleanly (exit 11)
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

set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/mut-verify" --title "mut" --verify-cmd "echo dirty > extra.tmp" 2>/dev/null)"
RC=$?
set -e
rm -f extra.tmp
if [ "$RC" -eq 11 ] && echo "$OUT" | grep -q '"status":"verify_mutated_tree"' && ! git -C "$WORK/fork.git" show-ref --verify --quiet refs/heads/upstream/mut-verify; then
  ok "--propose-pr rejects mutating --verify-cmd before scrub/push (exit 11)"
else
  bad "--propose-pr mutating verify test failed: rc=$RC out=$OUT"
fi

# 8b. --body as last arg exits 1 cleanly
set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check --body 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q -- '--body needs a value'; then
  ok "--body without value exits 1 cleanly"
else
  bad "--body missing value test failed: rc=$RC out=$OUT"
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
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --sync --apply --keep-conflicts 2>/dev/null)"
RC=$?
set -e
KEPT_STATUS="$(git status --porcelain)"
git merge --abort >/dev/null 2>&1 || true
if [ "$RC" -eq 10 ] && echo "$OUT" | grep -q '"kept_in_worktree": true' && [ -n "$KEPT_STATUS" ]; then
  ok "--sync --apply --keep-conflicts preserves conflict markers in worktree (exit 10)"
else
  bad "--sync --keep-conflicts test failed: rc=$RC out=$OUT status=$KEPT_STATUS"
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
git remote set-url upstream "$WORK/upstream.git"
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "ISOLATION BOUNDARY"; then
  ok "isolation boundary blocks production upstream remote (exit 3)"
else
  bad "isolation boundary upstream remote failed: rc=$RC out=$OUT"
fi

# 10b. --propose-pr unconditionally refuses when origin == upstream (even with default DIGBY_INSTANCE=prod!)
#      including explicit-port GitHub URLs (https://github.com:443/... and ssh://git@github.com:22/...)
git remote set-url origin "$WORK/upstream.git"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/origin-eq-up" --title "should fail" 2>&1)"
RC=$?
set -e
git remote set-url origin "$WORK/fork.git"
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY" && ! git -C "$WORK/upstream.git" show-ref --verify --quiet refs/heads/upstream/origin-eq-up; then
  ok "--propose-pr unconditionally refuses origin == upstream (even at DIGBY_INSTANCE=prod) (exit 3)"
else
  bad "--propose-pr origin == upstream guard failed: rc=$RC out=$OUT"
fi

for port_url in \
  "https://github.com:443/canada-quant/digby.git" \
  "ssh://git@github.com:22/canada-quant/digby.git" \
  "ssh://git@ssh.github.com:443/canada-quant/digby.git" \
  "https://www.github.com/canada-quant/digby.git" \
  "HTTPS://TOKEN@GITHUB.COM/Canada-Quant/Digby.git" \
  "https://git@evil.com@github.com./canada-quant/digby.git"; do
  git remote set-url origin "$port_url"
  set +e
  OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
    --propose-pr --commits "$GOOD_SHA" --branch "upstream/port-evade" --title "should fail" 2>&1)"
  RC=$?
  set -e
  git remote set-url origin "$WORK/fork.git"
  if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY"; then
    ok "--propose-pr refuses normalized upstream URL variant (${port_url}) (exit 3)"
  else
    bad "--propose-pr URL variant guard failed for ${port_url}: rc=$RC out=$OUT"
  fi
done

# 10b1. Isolation boundary ALSO catches ssh.github.com:443 targeting the production slug (exit 3)
git remote set-url origin "ssh://git@ssh.github.com:443/example-org/crossmodel.git"
set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check 2>&1)"
RC=$?
set -e
git remote set-url origin "$WORK/fork.git"
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "ISOLATION BOUNDARY"; then
  ok "isolation boundary blocks ssh.github.com:443 prod slug (exit 3)"
else
  bad "isolation boundary ssh.github.com:443 failed: rc=$RC out=$OUT"
fi

# 10b2. Divergent remote.origin.pushurl, url.<upstream>.pushInsteadOf, AND pushurl+pushInsteadOf combo all fail closed (exit 3)
git remote set-url --push origin "$WORK/upstream.git"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/pushurl-evade" --title "should fail" 2>&1)"
RC=$?
set -e
git config --unset-all remote.origin.pushurl || true
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY" && ! git -C "$WORK/upstream.git" show-ref --verify --quiet refs/heads/upstream/pushurl-evade; then
  ok "--propose-pr refuses divergent remote.origin.pushurl pointing at upstream (exit 3)"
else
  bad "--propose-pr pushurl divergence guard failed: rc=$RC out=$OUT"
fi

git config "url.${WORK}/upstream.git.pushInsteadOf" "${WORK}/fork.git"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/pushinstead-evade" --title "should fail" 2>&1)"
RC=$?
set -e
git config --unset-all "url.${WORK}/upstream.git.pushInsteadOf" || true
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY" && ! git -C "$WORK/upstream.git" show-ref --verify --quiet refs/heads/upstream/pushinstead-evade; then
  ok "--propose-pr refuses url.<upstream>.pushInsteadOf rewriting fork push to upstream (exit 3)"
else
  bad "--propose-pr pushInsteadOf guard failed: rc=$RC out=$OUT"
fi

git remote set-url --push origin "mirror://fork-alias"
git config "url.${WORK}/upstream.git.pushInsteadOf" "mirror://fork-alias"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/combo-evade" --title "should fail" 2>&1)"
RC=$?
set -e
git config --unset-all remote.origin.pushurl || true
git config --unset-all "url.${WORK}/upstream.git.pushInsteadOf" || true
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY" && ! git -C "$WORK/upstream.git" show-ref --verify --quiet refs/heads/upstream/combo-evade; then
  ok "--propose-pr refuses pushurl + pushInsteadOf chained rewrite to upstream (exit 3)"
else
  bad "--propose-pr pushurl+pushInsteadOf combo guard failed: rc=$RC out=$OUT"
fi

# 10b3. --commits range containing a merge commit is refused explicitly (exit 1)
MERGE_BASE_TEST="$(git rev-parse HEAD~3)"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "${MERGE_BASE_TEST}..HEAD" --branch "upstream/merge-range" --title "merge range" 2>&1)"
RC=$?
set -e
# Confirm whether our fork-wc history has a merge commit in HEAD~3..HEAD; if not, test explicitly from root..HEAD
if [ "$RC" -ne 1 ] || ! echo "$OUT" | grep -q "contains merge commit"; then
  FIRST_COMMIT="$(git rev-list --max-parents=0 HEAD | head -n1)"
  set +e
  OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
    --propose-pr --commits "${FIRST_COMMIT}..HEAD" --branch "upstream/merge-range" --title "merge range" 2>&1)"
  RC=$?
  set -e
fi
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q "contains merge commit"; then
  ok "--propose-pr refuses --commits range containing merge commit(s) (exit 1)"
else
  bad "--propose-pr merge-in-range guard failed: rc=$RC out=$OUT"
fi

# 10d. --propose-pr refuses to overwrite/delete a pre-existing local branch with colliding name (preserves unpushed work)
git checkout -q -b "upstream/existing-work"
echo "unpushed-operator-work" > precious.txt
git add precious.txt && git commit -m "wip: operator work" >/dev/null
PRECIOUS_SHA="$(git rev-parse HEAD)"
git checkout -q main
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/existing-work" --title "collide" 2>&1)"
RC=$?
set -e
AFTER_SHA="$(git rev-parse refs/heads/upstream/existing-work 2>/dev/null || true)"
git branch -q -D "upstream/existing-work"
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q "already exists" && [ "$AFTER_SHA" = "$PRECIOUS_SHA" ]; then
  ok "--propose-pr refuses colliding local --branch without destroying operator commits (exit 1)"
else
  bad "--propose-pr branch-collision guard failed: rc=$RC out=$OUT before=$PRECIOUS_SHA after=$AFTER_SHA"
fi

# 10d2. --propose-pr refuses colliding REMOTE branch on origin (even when no local branch exists) and NEVER deletes it
git checkout -q -b "upstream/remote-existing-tmp"
echo "remote-operator-work" > remote-precious.txt
git add remote-precious.txt && git commit -m "wip: remote operator work" >/dev/null
REMOTE_PRECIOUS_SHA="$(git rev-parse HEAD)"
git push -q origin "upstream/remote-existing-tmp:refs/heads/upstream/remote-existing"
git checkout -q main
git branch -q -D "upstream/remote-existing-tmp"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/remote-existing" --title "collide remote" 2>&1)"
RC=$?
set -e
REMOTE_AFTER_SHA="$(git -C "$WORK/fork.git" rev-parse refs/heads/upstream/remote-existing 2>/dev/null || true)"
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q "already exists on 'origin'" && [ "$REMOTE_AFTER_SHA" = "$REMOTE_PRECIOUS_SHA" ]; then
  ok "--propose-pr refuses colliding remote --branch on origin without deleting pre-existing remote work (exit 1)"
else
  bad "--propose-pr remote branch-collision guard failed: rc=$RC out=$OUT before=$REMOTE_PRECIOUS_SHA after=$REMOTE_AFTER_SHA"
fi

# 10d3. Longer insteadOf decoy cannot shadow shorter pushInsteadOf rewriting pushurl to upstream (exit 3)
git remote set-url --push origin "alias://sub/upstream.git"
git config "url.https://example.com/decoy.insteadOf" "alias://sub/upstream"
git config "url.${WORK}/.pushInsteadOf" "alias://sub/"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/decoy-evade" --title "should fail" 2>&1)"
RC=$?
set -e
git config --unset-all remote.origin.pushurl || true
git config --unset-all "url.https://example.com/decoy.insteadOf" || true
git config --unset-all "url.${WORK}/.pushInsteadOf" || true
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY"; then
  ok "--propose-pr resolves pushInsteadOf independently of longer insteadOf decoys (exit 3)"
else
  bad "--propose-pr rewrite-kind precedence test failed: rc=$RC out=$OUT"
fi

# 10e. Invalid --branch name, invalid range, and leading-dash forbid regex
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "bad..branch" --title "invalid branch" 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q "invalid --branch"; then
  ok "--propose-pr validates --branch with git check-ref-format (exit 1)"
else
  bad "--propose-pr branch validation failed: rc=$RC out=$OUT"
fi

set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "deadbeef..cafebabe" --branch "upstream/bad-range" --title "bad range" 2>&1)"
RC=$?
set -e
if [ "$RC" -eq 1 ] && echo "$OUT" | grep -q "invalid commit range"; then
  ok "--propose-pr fails closed on invalid commit range (exit 1)"
else
  bad "--propose-pr invalid range guard failed: rc=$RC out=$OUT"
fi

printf 'forbid\tdash-pattern\t-secret-flag\n' > "$WORK/dash.rules"
set +e
OUT="$(PATH="$WORK/bin:$PATH" DIGBY_INSTANCE=selfhost DIGBY_SCRUB_RULES_FILE="$WORK/dash.rules" DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" \
  --propose-pr --commits "$GOOD_SHA" --branch "upstream/dash-rule" --title "uses -secret-flag" 2>/dev/null)"
RC=$?
set -e
if [ "$RC" -eq 12 ] && echo "$OUT" | grep -q 'rule:dash-pattern'; then
  ok "DIGBY_SCRUB_RULES_FILE guards leading-dash regex with '--' (exit 12)"
else
  bad "leading-dash rules regex failed: rc=$RC out=$OUT"
fi

# 10c. Existing upstream remote pointing at a different URL than DIGBY_UPSTREAM_URL fails closed (exit 3)
#      and never leaks credentials from the raw remote URL into stderr
git remote set-url upstream "https://user:supersecretpass@github.com/other-org/mirror.git"
set +e
OUT="$(DIGBY_INSTANCE=selfhost DIGBY_UPSTREAM_URL="$WORK/upstream.git" bash "$SCRIPT" --check 2>&1)"
RC=$?
set -e
git remote set-url upstream "$WORK/upstream.git"
if [ "$RC" -eq 3 ] && echo "$OUT" | grep -q "REMOTE BOUNDARY" && ! echo "$OUT" | grep -q "supersecretpass"; then
  ok "existing upstream remote URL mismatch fails closed without leaking credentials (exit 3)"
else
  bad "upstream URL mismatch guard failed: rc=$RC out=$OUT"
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
