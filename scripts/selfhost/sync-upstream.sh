#!/usr/bin/env bash
# sync-upstream.sh — autonomous upstream sync & contribution helper for
# self-hosted forks of Digby (canada-quant/digby).
#
# EXIT CODES:
#   0   clean / up-to-date / synced / PR opened
#   1   usage, prerequisite, or runtime error
#   3   ISOLATION / REMOTE BOUNDARY refusal (prod slug, missing origin, origin == upstream, or upstream URL mismatch)
#   10  merge or cherry-pick conflicts detected (JSON output lists `conflicted_files`)
#   11  verification command failed after merge/cherry-pick (reverted cleanly)
#   12  scrub pre-flight refused push (secret, binary, private-infra marker, or invalid rules file)
set -euo pipefail

UPSTREAM_REMOTE="${DIGBY_UPSTREAM_REMOTE:-upstream}"
UPSTREAM_URL="${DIGBY_UPSTREAM_URL:-https://github.com/canada-quant/digby.git}"
UPSTREAM_BRANCH="${DIGBY_UPSTREAM_BRANCH:-main}"
LOCAL_BRANCH="${DIGBY_BRANCH:-main}"
# Default matches sibling scripts/selfhost/auto-update.sh & instance-targets.ts
# (unset/prod = prod; selfhost/edge/anything else = non-prod isolation armed).
INSTANCE_KIND="${DIGBY_INSTANCE:-prod}"
PROD_REPO_SLUG="example-org/crossmodel"
SCRUB_RULES_FILE="${DIGBY_SCRUB_RULES_FILE:-}"

MODE=""
APPLY=0
KEEP_CONFLICTS=0
VERIFY_CMD=""
COMMITS=""
PR_BRANCH=""
PR_TITLE=""
PR_BODY=""
UPSTREAM_SLUG="${DIGBY_UPSTREAM_SLUG:-canada-quant/digby}"

usage() {
  cat <<'EOF'
Usage:
  DIGBY_INSTANCE=selfhost sync-upstream.sh --check
  DIGBY_INSTANCE=selfhost sync-upstream.sh --sync [--apply] [--keep-conflicts] [--verify-cmd "<cmd>"]
  DIGBY_INSTANCE=selfhost sync-upstream.sh --propose-pr --commits "<sha|range>" --branch "<name>" --title "<title>" [--body "<text>"] [--verify-cmd "<cmd>"]
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --check)          MODE="check"; shift ;;
    --sync)           MODE="sync"; shift ;;
    --propose-pr)     MODE="propose-pr"; shift ;;
    --apply)          APPLY=1; shift ;;
    --keep-conflicts) KEEP_CONFLICTS=1; shift ;;
    --verify-cmd)     VERIFY_CMD="${2:?--verify-cmd needs a command}"; shift 2 ;;
    --commits)        COMMITS="${2:?--commits needs a sha or range}"; shift 2 ;;
    --branch)         PR_BRANCH="${2:?--branch needs a branch name}"; shift 2 ;;
    --title)          PR_TITLE="${2:?--title needs a title}"; shift 2 ;;
    --body)           [ $# -ge 2 ] || { echo "sync-upstream.sh: --body needs a value" >&2; exit 1; }; PR_BODY="$2"; shift 2 ;;
    -h|--help)        usage; exit 0 ;;
    *) echo "sync-upstream.sh: unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

[ -n "$MODE" ] || { usage >&2; exit 1; }

if ! command -v python3 >/dev/null 2>&1; then
  echo "sync-upstream.sh: ERROR: python3 is required on PATH" >&2
  exit 1
fi

normalize_slug() {
  printf '%s' "$1" \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's#^[a-z][a-z0-9+.-]*://##; s#^[^/]*@##; s#^([a-z0-9-]+\.)*github\.com\.?(:[0-9]+)?[:/]#github.com/#; s#\.git/?$##; s#/*$##' \
    | sed -E 's#^github\.com/##'
}

# Enumerate configured fetch + push URLs for a remote, including remote.<r>.pushurl
# and url.<base>.(push)insteadOf rewrites (pushInsteadOf and insteadOf resolved
# independently with longest-prefix precedence; real git/config errors fail closed).
remote_all_slugs() {
  local remote="$1" u
  python3 - "$remote" <<'PY' | while IFS= read -r u; do
import subprocess, sys
remote = sys.argv[1]
def run_strict(*cmd, ok_codes=(0,)):
    p = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True)
    if p.returncode not in ok_codes:
        sys.stderr.write(f"sync-upstream.sh: ERROR: {' '.join(cmd)} failed (rc={p.returncode}): {p.stderr.strip()}\n")
        sys.exit(1)
    return [line for line in p.stdout.splitlines() if line] if p.returncode == 0 else []

remotes = set(run_strict("git", "remote"))
if remote not in remotes:
    sys.exit(0)

urls = set()
urls.update(run_strict("git", "remote", "get-url", "--all", remote))
urls.update(run_strict("git", "remote", "get-url", "--push", "--all", remote))
urls.update(run_strict("git", "config", "--get-all", f"remote.{remote}.pushurl", ok_codes=(0, 1)))

push_rewrites = []
instead_rewrites = []
for line in run_strict("git", "config", "--get-regexp", r"^url\..*\.(push)?insteadof$", ok_codes=(0, 1)):
    key, _, prefix = line.partition(" ")
    if key.startswith("url.") and prefix:
        base, _, kind = key[len("url."):].rpartition(".")
        if kind.lower() == "pushinsteadof":
            push_rewrites.append((prefix, base))
        elif kind.lower() == "insteadof":
            instead_rewrites.append((prefix, base))
push_rewrites.sort(key=lambda x: len(x[0]), reverse=True)
instead_rewrites.sort(key=lambda x: len(x[0]), reverse=True)

for u in list(urls):
    for table in (push_rewrites, instead_rewrites):
        for prefix, base in table:
            if u.startswith(prefix):
                urls.add(base + u[len(prefix):])
                break
for u in sorted(urls):
    print(u)
PY
    [ -n "$u" ] && printf '%s\n' "$(normalize_slug "$u")"
  done | sort -u
}

# Isolation boundary: a non-prod self-host fork must have a resolvable origin
# and must never sync from, push to, or open PRs against the production slug.
if [ "$INSTANCE_KIND" != "prod" ]; then
  origin_slugs="$(remote_all_slugs origin)"
  upstream_check_slugs="$(remote_all_slugs "$UPSTREAM_REMOTE")"
  if [ -z "$upstream_check_slugs" ]; then
    upstream_check_slugs="$(normalize_slug "$UPSTREAM_URL")"
  fi
  pr_target_slug="$(normalize_slug "$UPSTREAM_SLUG")"
  if [ -z "$origin_slugs" ]; then
    echo "sync-upstream.sh: ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} has no resolvable 'origin' remote" >&2
    exit 3
  fi
  if printf '%s\n%s\n%s\n' "$origin_slugs" "$upstream_check_slugs" "$pr_target_slug" | grep -Fxq -- "$PROD_REPO_SLUG"; then
    echo "sync-upstream.sh: ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} refuses to target ${PROD_REPO_SLUG}" >&2
    exit 3
  fi
fi

ensure_upstream_remote() {
  local existing_url expected_slug actual_slug
  if existing_url="$(git remote get-url "$UPSTREAM_REMOTE" 2>/dev/null)"; then
    expected_slug="$(normalize_slug "$UPSTREAM_URL")"
    actual_slug="$(normalize_slug "$existing_url")"
    if [ "$actual_slug" != "$expected_slug" ]; then
      echo "sync-upstream.sh: ERROR: REMOTE BOUNDARY — existing remote '${UPSTREAM_REMOTE}' points to '${actual_slug}' (expected '${expected_slug}')" >&2
      exit 3
    fi
  else
    git remote add "$UPSTREAM_REMOTE" "$UPSTREAM_URL"
  fi
  git fetch --quiet "$UPSTREAM_REMOTE" "$UPSTREAM_BRANCH"
}

json_escape_array() {
  python3 -c '
import json, sys
items = [line.strip() for line in sys.stdin if line.strip()]
print(json.dumps(items))
'
}

json_obj() {
  python3 -c '
import json, sys
out = {}
args = sys.argv[1:]
for i in range(0, len(args), 2):
    out[args[i]] = args[i+1]
print(json.dumps(out, separators=(",", ":")))
' "$@"
}

# Mechanical scrub pre-flight across ALL publish channels before pushing:
#   1. added lines in git diff (including lines starting with '+')
#   2. changed file paths (git diff --name-status)
#   3. commit author/committer names, emails, and message bodies
#   4. PR branch name, title, and body
#   5. binary file additions (unless DIGBY_ALLOW_BINARY_PR=1)
#   6. FAIL-CLOSED operator-private forbid rules file (DIGBY_SCRUB_RULES_FILE)
#   7. gitleaks when installed on PATH
scrub_preflight_all() {
  local base_ref="$1" pr_branch="$2" pr_title="$3" pr_body="$4"
  local tmp_dir tmp_diff tmp_bundle tmp_numstat hits=""
  tmp_dir="$(mktemp -d)"
  tmp_diff="${tmp_dir}/diff.patch"
  tmp_bundle="${tmp_dir}/bundle.txt"
  tmp_numstat="${tmp_dir}/numstat.txt"

  # Explicit rc checks on every channel: scrub_preflight_all is invoked inside
  # `if ! ...` where bash suppresses errexit, so every producer MUST fail closed.
  if ! git diff --no-ext-diff --no-textconv "${base_ref}..HEAD" > "$tmp_diff"; then
    hits="${hits}scrub_channel_failed:git_diff "
  fi

  if ! : > "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:bundle_init "
  fi
  if ! awk '
      /^diff --git / { in_hdr = 1; next }
      in_hdr && /^\+\+\+ / { in_hdr = 0; next }
      in_hdr && /^@@ / { in_hdr = 0; next }
      !in_hdr && /^\+/ { print substr($0, 2) }
    ' "$tmp_diff" >> "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:diff_awk "
  fi
  if ! printf '\n' >> "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:bundle_append "
  fi
  if ! git diff --no-ext-diff --no-textconv --name-status "${base_ref}..HEAD" >> "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:diff_name_status "
  fi
  if ! printf '\n' >> "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:bundle_append "
  fi
  if ! git log --format='%an%n%ae%n%cn%n%ce%n%B' "${base_ref}..HEAD" >> "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:git_log "
  fi
  if ! printf '\n%s\n%s\n%s\n' "$pr_branch" "$pr_title" "$pr_body" >> "$tmp_bundle"; then
    hits="${hits}scrub_channel_failed:bundle_append "
  fi

  if [ "${DIGBY_ALLOW_BINARY_PR:-0}" != "1" ]; then
    if ! git diff --no-ext-diff --no-textconv --numstat "${base_ref}..HEAD" > "$tmp_numstat"; then
      hits="${hits}scrub_channel_failed:diff_numstat "
    elif awk '$1 == "-" && $2 == "-" { found=1 } END { exit !found }' "$tmp_numstat"; then
      hits="${hits}binary_file_in_diff "
    fi
  fi
  if grep -Eq 'BEGIN (RSA |EC |OPENSSH |DSA )?PRIVATE KEY|gh[pousr]_[A-Za-z0-9_]{20,}|AKIA[0-9A-Z]{16}|AWS_SECRET_ACCESS_KEY[[:space:]]*[:=]|(^|[^A-Za-z0-9])sk-(proj-|ant-api[0-9]+-)?[A-Za-z0-9_-]{20,}|(^|[^A-Za-z0-9])sk_(live|test)_[A-Za-z0-9]{16,}' "$tmp_bundle"; then
    hits="${hits}secret_shape "
  fi
  if grep -Eq 'postgres(ql)?://[^/[:space:]]+:[^@[:space:]]+@|\.rds\.amazonaws\.com' "$tmp_bundle"; then
    hits="${hits}db_infra_url "
  fi
  if grep -Eq '100\.(6[4-9]|[7-9][0-9]|1[0-1][0-9]|12[0-7])\.[0-9]{1,3}\.[0-9]{1,3}' "$tmp_bundle"; then
    hits="${hits}tailnet_cgnat_ip "
  fi
  if grep -Eq '\bi-[0-9a-f]{17}\b|\bsg-[0-9a-f]{8,17}\b|arn:aws:iam::[0-9]{12}:' "$tmp_bundle"; then
    hits="${hits}aws_infra_id "
  fi
  if grep -Fqi "$PROD_REPO_SLUG" "$tmp_bundle"; then
    hits="${hits}prod_repo_slug "
  fi

  # FAIL-CLOSED operator-private forbid rules (TAB-separated `forbid <label> <regex>`):
  # unreadable path, malformed line, invalid regex (grep rc=2), or 0 usable rules
  # all abort the push — mirroring scripts/publish/export-public-tree.sh.
  if [ -n "$SCRUB_RULES_FILE" ]; then
    if [ ! -r "$SCRUB_RULES_FILE" ]; then
      hits="${hits}rules_file_unreadable "
    else
      local rule_count=0 lineno=0
      while IFS=$'\t' read -r raw_kind raw_label raw_regex _raw_allow || [ -n "${raw_kind:-}" ]; do
        lineno=$((lineno + 1))
        local kind="${raw_kind%$'\r'}"
        local label="${raw_label%$'\r'}"
        local regex="${raw_regex%$'\r'}"
        case "$kind" in
          ''|'#'*) continue ;;
          redact|drop|supply)
            hits="${hits}rules_unsupported_directive:${kind}:${lineno} "
            ;;
          forbid)
            if [ -z "$label" ] || [ -z "$regex" ]; then
              hits="${hits}rules_malformed_line:${lineno} "
              continue
            fi
            rule_count=$((rule_count + 1))
            set +e
            grep -Eq -- "$regex" "$tmp_bundle"
            local grc=$?
            set -e
            if [ "$grc" -eq 0 ]; then
              hits="${hits}rule:${label} "
            elif [ "$grc" -ne 1 ]; then
              hits="${hits}rules_invalid_regex:${label} "
            fi
            ;;
          *)
            hits="${hits}rules_unknown_directive:${lineno} "
            ;;
        esac
      done < "$SCRUB_RULES_FILE"
      if [ "$rule_count" -eq 0 ]; then
        hits="${hits}rules_file_empty "
      fi
    fi
  fi

  if command -v gitleaks >/dev/null 2>&1; then
    set +e
    gitleaks dir "$tmp_dir" --no-banner >/dev/null 2>&1
    local glrc=$?
    set -e
    if [ "$glrc" -ne 0 ]; then
      hits="${hits}gitleaks "
    fi
  fi

  rm -rf "$tmp_dir"
  if [ -n "$hits" ]; then
    printf '%s' "${hits% }"
    return 1
  fi
  return 0
}

ensure_upstream_remote

UPSTREAM_REF="${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}"
LOCAL_HEAD="$(git rev-parse HEAD)"
UPSTREAM_HEAD="$(git rev-parse "$UPSTREAM_REF")"
MERGE_BASE="$(git merge-base "$LOCAL_HEAD" "$UPSTREAM_HEAD" 2>/dev/null || true)"
AHEAD="$(git rev-list --count "${UPSTREAM_HEAD}..${LOCAL_HEAD}")"
BEHIND="$(git rev-list --count "${LOCAL_HEAD}..${UPSTREAM_HEAD}")"

if [ "$MODE" = "check" ]; then
  CLEAN="null"
  CONFLICTS_JSON="[]"
  if [ "$BEHIND" -eq 0 ]; then
    CLEAN="true"
  else
    if ! { git merge-tree -h 2>&1 || true; } | grep -q -- '--write-tree'; then
      echo "sync-upstream.sh: ERROR: git >= 2.38 (with 'git merge-tree --write-tree') is required for --check" >&2
      exit 1
    fi
    mt_out="$(mktemp)"
    mt_err="$(mktemp)"
    set +e
    git merge-tree --write-tree --name-only "$LOCAL_HEAD" "$UPSTREAM_HEAD" >"$mt_out" 2>"$mt_err"
    mt_rc=$?
    set -e
    if [ "$mt_rc" -eq 0 ]; then
      CLEAN="true"
    elif [ "$mt_rc" -eq 1 ]; then
      CLEAN="false"
      CONFLICTS_JSON="$(awk 'NR==1{next} /^$/{exit} {print}' "$mt_out" | sort -u | json_escape_array)"
    else
      CLEAN="null"
    fi
    rm -f "$mt_out" "$mt_err"
  fi
  cat <<EOF
{
  "status": "$([ "$BEHIND" -eq 0 ] && echo "up_to_date" || echo "behind")",
  "local_head": "$LOCAL_HEAD",
  "upstream_head": "$UPSTREAM_HEAD",
  "merge_base": "$MERGE_BASE",
  "ahead": $AHEAD,
  "behind": $BEHIND,
  "clean_merge_possible": $CLEAN,
  "conflicted_files": $CONFLICTS_JSON
}
EOF
  exit 0
fi

if [ "$MODE" = "sync" ]; then
  if [ -n "$(git status --porcelain)" ]; then
    echo "sync-upstream.sh: refusing --sync on a dirty working tree" >&2
    exit 1
  fi
  if [ "$APPLY" = "1" ]; then
    CUR_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
    if [ "$CUR_BRANCH" != "$LOCAL_BRANCH" ]; then
      echo "sync-upstream.sh: refusing --sync --apply on branch '${CUR_BRANCH}' (expected DIGBY_BRANCH='${LOCAL_BRANCH}')" >&2
      exit 1
    fi
  fi
  if [ "$BEHIND" -eq 0 ]; then
    printf '{"status":"up_to_date","local_head":"%s","upstream_head":"%s","ahead":%s,"behind":0}\n' \
      "$LOCAL_HEAD" "$UPSTREAM_HEAD" "$AHEAD"
    exit 0
  fi

  if git merge --no-commit --no-ff "$UPSTREAM_REF" >/dev/null 2>&1; then
    if [ "$APPLY" = "1" ]; then
      if ! git commit -m "chore(sync): merge upstream ${UPSTREAM_BRANCH} (${UPSTREAM_HEAD:0:8})" >/dev/null 2>&1; then
        git merge --abort >/dev/null 2>&1 || git reset --merge >/dev/null 2>&1 || true
        echo "sync-upstream.sh: git commit failed during --sync --apply; aborted merge cleanly" >&2
        exit 1
      fi
      NEW_HEAD="$(git rev-parse HEAD)"
      if [ -n "$VERIFY_CMD" ]; then
        if ! bash -c "$VERIFY_CMD" >&2; then
          git reset --hard "$LOCAL_HEAD" >/dev/null
          json_obj status verify_failed reverted_to "$LOCAL_HEAD" upstream_head "$UPSTREAM_HEAD"
          exit 11
        fi
      fi
      POST_AHEAD="$(git rev-list --count "${UPSTREAM_HEAD}..${NEW_HEAD}")"
      printf '{"status":"synced","previous_head":"%s","new_head":"%s","upstream_head":"%s","ahead":%s,"behind":0}\n' \
        "$LOCAL_HEAD" "$NEW_HEAD" "$UPSTREAM_HEAD" "$POST_AHEAD"
      exit 0
    else
      git merge --abort >/dev/null 2>&1 || git reset --merge >/dev/null 2>&1 || true
      printf '{"status":"clean_dry_run","local_head":"%s","upstream_head":"%s","ahead":%s,"behind":%s}\n' \
        "$LOCAL_HEAD" "$UPSTREAM_HEAD" "$AHEAD" "$BEHIND"
      exit 0
    fi
  else
    CONFLICT_LIST="$(git diff --name-only --diff-filter=U | sort -u)"
    if [ -z "$CONFLICT_LIST" ]; then
      git merge --abort >/dev/null 2>&1 || true
      echo "sync-upstream.sh: git merge failed with no conflicted paths (check unrelated histories or git state)" >&2
      exit 1
    fi
    CONFLICTS_JSON="$(printf '%s\n' "$CONFLICT_LIST" | json_escape_array)"
    if [ "$KEEP_CONFLICTS" != "1" ]; then
      git merge --abort >/dev/null 2>&1 || true
    fi
    cat <<EOF
{
  "status": "conflicts",
  "local_head": "$LOCAL_HEAD",
  "upstream_head": "$UPSTREAM_HEAD",
  "ahead": $AHEAD,
  "behind": $BEHIND,
  "kept_in_worktree": $([ "$KEEP_CONFLICTS" = "1" ] && echo "true" || echo "false"),
  "conflicted_files": $CONFLICTS_JSON
}
EOF
    exit 10
  fi
fi

if [ "$MODE" = "propose-pr" ]; then
  [ -n "$COMMITS" ] && [ -n "$PR_BRANCH" ] && [ -n "$PR_TITLE" ] || { usage >&2; exit 1; }
  if ! git check-ref-format --branch "$PR_BRANCH" >/dev/null 2>&1; then
    echo "sync-upstream.sh: ERROR: invalid --branch name '${PR_BRANCH}'" >&2
    exit 1
  fi
  if git show-ref --verify --quiet "refs/heads/${PR_BRANCH}"; then
    echo "sync-upstream.sh: ERROR: local branch '${PR_BRANCH}' already exists — delete/rename it or choose another --branch name (refusing to overwrite)" >&2
    exit 1
  fi
  if [ -n "$(git status --porcelain)" ]; then
    echo "sync-upstream.sh: refusing --propose-pr on a dirty working tree" >&2
    exit 1
  fi
  # Unconditional push-target guard: check configured fetch + push URLs of origin
  # (including remote.origin.pushurl, url.<base>.(push)insteadOf, and canonical
  # GitHub host aliases) before creating or pushing a fork PR branch.
  pr_origin_slugs="$(remote_all_slugs origin)"
  pr_upstream_target_slug="$(normalize_slug "$UPSTREAM_SLUG")"
  pr_upstream_url_slug="$(normalize_slug "$UPSTREAM_URL")"
  if [ -z "$pr_origin_slugs" ]; then
    echo "sync-upstream.sh: ERROR: REMOTE BOUNDARY — --propose-pr requires a resolvable 'origin' fork remote" >&2
    exit 3
  fi
  if printf '%s\n' "$pr_origin_slugs" | grep -Fxq -- "$pr_upstream_target_slug" \
    || printf '%s\n' "$pr_origin_slugs" | grep -Fxq -- "$pr_upstream_url_slug"; then
    echo "sync-upstream.sh: ERROR: REMOTE BOUNDARY — refusing --propose-pr when origin fetch/push URL matches upstream (${pr_upstream_target_slug})" >&2
    exit 3
  fi
  # Preflight gh CLI and auth BEFORE creating or pushing any branch.
  if ! command -v gh >/dev/null 2>&1; then
    echo "sync-upstream.sh: ERROR: 'gh' CLI is required on PATH for --propose-pr" >&2
    exit 1
  fi
  if ! gh auth status >/dev/null 2>&1; then
    echo "sync-upstream.sh: ERROR: 'gh' CLI is not authenticated (run 'gh auth login' first)" >&2
    exit 1
  fi
  # Refuse to collide with a pre-existing remote branch on origin (mirrors local guard).
  if ! remote_branch_check="$(git ls-remote --heads origin "refs/heads/${PR_BRANCH}" 2>/dev/null)"; then
    echo "sync-upstream.sh: ERROR: unable to query remote 'origin' for existing branch '${PR_BRANCH}'" >&2
    exit 1
  fi
  if [ -n "$remote_branch_check" ]; then
    echo "sync-upstream.sh: ERROR: remote branch '${PR_BRANCH}' already exists on 'origin' — choose another --branch name (refusing to overwrite or delete)" >&2
    exit 1
  fi
  # Validate and expand commit list safely (blocks option injection, invalid ranges, and merge commits).
  read -r -a RAW_COMMIT_TOKENS <<< "$COMMITS"
  PICK_SHAS=()
  for tok in "${RAW_COMMIT_TOKENS[@]}"; do
    case "$tok" in
      -*)
        echo "sync-upstream.sh: ERROR: invalid commit specifier '${tok}'" >&2
        exit 1
        ;;
      *..*)
        if ! range_list="$(git rev-list --reverse "$tok" 2>/dev/null)"; then
          echo "sync-upstream.sh: ERROR: invalid commit range '${tok}'" >&2
          exit 1
        fi
        merge_list="$(git rev-list --merges "$tok" 2>/dev/null || true)"
        if [ -n "$merge_list" ]; then
          echo "sync-upstream.sh: ERROR: commit range '${tok}' contains merge commit(s) — nominate non-merge commits explicitly" >&2
          exit 1
        fi
        while IFS= read -r sha; do
          [ -n "$sha" ] && PICK_SHAS+=("$sha")
        done <<< "$range_list"
        ;;
      *)
        sha="$(git rev-parse --verify "${tok}^{commit}" 2>/dev/null || true)"
        if [ -z "$sha" ]; then
          echo "sync-upstream.sh: ERROR: unknown commit '${tok}'" >&2
          exit 1
        fi
        PICK_SHAS+=("$sha")
        ;;
    esac
  done
  if [ "${#PICK_SHAS[@]}" -eq 0 ]; then
    echo "sync-upstream.sh: ERROR: --commits '${COMMITS}' resolved to 0 commits" >&2
    exit 1
  fi
  ORIG_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  ORIG_SHA="$(git rev-parse HEAD)"
  CREATED_PR_BRANCH=0
  PUSHED_PR_BRANCH=0
  CLEANED_UP=0
  restore_orig_head() {
    if [ "$ORIG_BRANCH" = "HEAD" ]; then
      if ! git checkout --detach "$ORIG_SHA" >/dev/null 2>&1; then
        echo "sync-upstream.sh: WARN: failed to restore detached HEAD ${ORIG_SHA}" >&2
      fi
    else
      if ! git checkout "$ORIG_BRANCH" >/dev/null 2>&1; then
        echo "sync-upstream.sh: WARN: failed to restore branch '${ORIG_BRANCH}'" >&2
      fi
    fi
  }
  cleanup_pr_branch() {
    [ "$CLEANED_UP" = "1" ] && return 0
    CLEANED_UP=1
    git cherry-pick --abort >/dev/null 2>&1 || true
    git reset --hard HEAD >/dev/null 2>&1 || true
    restore_orig_head
    if [ "$CREATED_PR_BRANCH" = "1" ]; then
      if ! git branch -D "$PR_BRANCH" >/dev/null 2>&1; then
        echo "sync-upstream.sh: WARN: failed to delete local temp branch '${PR_BRANCH}'" >&2
      fi
    fi
    if [ "$PUSHED_PR_BRANCH" = "1" ] && [ -n "${PICKED_HEAD:-}" ]; then
      local remote_sha=""
      remote_sha="$(git ls-remote --heads origin "refs/heads/${PR_BRANCH}" 2>/dev/null | awk 'NR==1 {print $1}')" || true
      if [ "$remote_sha" = "$PICKED_HEAD" ]; then
        if ! git push origin --delete "$PR_BRANCH" >/dev/null 2>&1; then
          echo "sync-upstream.sh: WARN: failed to delete pushed remote branch '${PR_BRANCH}' on origin" >&2
        fi
      fi
    fi
  }
  trap 'cleanup_pr_branch' EXIT
  trap 'cleanup_pr_branch; exit 129' HUP
  trap 'cleanup_pr_branch; exit 130' INT
  trap 'cleanup_pr_branch; exit 131' QUIT
  trap 'cleanup_pr_branch; exit 143' TERM
  git checkout -b "$PR_BRANCH" "$UPSTREAM_REF" >/dev/null
  CREATED_PR_BRANCH=1
  if ! git cherry-pick "${PICK_SHAS[@]}" >/dev/null 2>&1; then
    CONFLICT_LIST="$(git diff --name-only --diff-filter=U | sort -u)"
    if [ -z "$CONFLICT_LIST" ]; then
      cleanup_pr_branch
      trap - EXIT HUP INT QUIT TERM
      json_obj status cherry_pick_failed commits "$COMMITS"
      exit 1
    fi
    CONFLICTS_JSON="$(printf '%s\n' "$CONFLICT_LIST" | json_escape_array)"
    cleanup_pr_branch
    trap - EXIT HUP INT QUIT TERM
    python3 -c 'import json,sys; print(json.dumps({"status":"cherry_pick_conflicts","commits":sys.argv[1],"conflicted_files":json.loads(sys.argv[2])}, separators=(",",":")))' "$COMMITS" "$CONFLICTS_JSON"
    exit 10
  fi
  PICKED_HEAD="$(git rev-parse HEAD)"
  if [ -n "$VERIFY_CMD" ]; then
    if ! bash -c "$VERIFY_CMD" >&2; then
      cleanup_pr_branch
      trap - EXIT HUP INT QUIT TERM
      json_obj status verify_failed commits "$COMMITS"
      exit 11
    fi
    if [ "$(git rev-parse HEAD)" != "$PICKED_HEAD" ] || [ -n "$(git status --porcelain)" ]; then
      cleanup_pr_branch
      trap - EXIT HUP INT QUIT TERM
      json_obj status verify_mutated_tree commits "$COMMITS"
      exit 11
    fi
  fi
  SCRUB_HITS=""
  if ! SCRUB_HITS="$(scrub_preflight_all "$UPSTREAM_REF" "$PR_BRANCH" "$PR_TITLE" "$PR_BODY")"; then
    cleanup_pr_branch
    trap - EXIT HUP INT QUIT TERM
    json_obj status scrub_preflight_failed commits "$COMMITS" reasons "$SCRUB_HITS"
    exit 12
  fi
  PUSHED_PR_BRANCH=1
  git push -u origin "$PR_BRANCH" >&2
  PR_URL="$(gh pr create --repo "$UPSTREAM_SLUG" --base "$UPSTREAM_BRANCH" --title "$PR_TITLE" --body "${PR_BODY:-Proposed upstream from self-hosted fork via sync-upstream.sh.}")"
  PUSHED_PR_BRANCH=0
  trap - EXIT HUP INT QUIT TERM
  restore_orig_head
  if ! git branch -D "$PR_BRANCH" >/dev/null 2>&1; then
    echo "sync-upstream.sh: WARN: failed to delete local temp branch '${PR_BRANCH}'" >&2
  fi
  json_obj status pr_created branch "$PR_BRANCH" pr_url "$PR_URL"
  exit 0
fi
