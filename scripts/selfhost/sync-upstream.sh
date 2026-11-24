#!/usr/bin/env bash
# sync-upstream.sh — autonomous upstream sync & contribution helper for
# self-hosted forks of Digby (canada-quant/digby).
#
# WHY THIS EXISTS:
#   scripts/selfhost/auto-update.sh only fast-forwards `origin/main` (the
#   operator's own fork). A self-hosted fork that self-enhances and learns on
#   its own context also needs a deterministic, fail-closed way to:
#     1. Check divergence against `upstream/main` (--check)
#     2. Pull & merge `upstream/main` cleanly, or emit the exact conflict list
#        for an agent/operator to resolve with tests (--sync)
#     3. Propose generalizable fork commits back upstream as a clean PR off
#        `upstream/main` (--propose-pr)
#
# EXIT CODES:
#   0   clean / up-to-date / synced / PR opened
#   1   usage or runtime error
#   3   ISOLATION BOUNDARY refusal (non-prod instance targeting prod slug)
#   10  merge conflicts detected (JSON output lists `conflicted_files`)
#   11  verification command failed after merge (reverted cleanly)
set -euo pipefail

UPSTREAM_REMOTE="${DIGBY_UPSTREAM_REMOTE:-upstream}"
UPSTREAM_URL="${DIGBY_UPSTREAM_URL:-https://github.com/canada-quant/digby.git}"
UPSTREAM_BRANCH="${DIGBY_UPSTREAM_BRANCH:-main}"
LOCAL_BRANCH="${DIGBY_BRANCH:-main}"
INSTANCE_KIND="${DIGBY_INSTANCE:-selfhost}"
PROD_REPO_SLUG="example-org/crossmodel"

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
  sync-upstream.sh --check
  sync-upstream.sh --sync [--apply] [--keep-conflicts] [--verify-cmd "<cmd>"]
  sync-upstream.sh --propose-pr --commits "<sha|range>" --branch "<name>" --title "<title>" [--body "<text>"]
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
    --body)           PR_BODY="${2:-}"; shift 2 ;;
    -h|--help)        usage; exit 0 ;;
    *) echo "sync-upstream.sh: unknown argument: $1" >&2; usage >&2; exit 1 ;;
  esac
done

[ -n "$MODE" ] || { usage >&2; exit 1; }

normalize_slug() {
  printf '%s' "$1" \
    | sed -E 's#^([a-z][a-z0-9+.-]*://)?[^/@]*@#\1#' \
    | tr '[:upper:]' '[:lower:]' \
    | sed -E 's#^[a-z][a-z0-9+.-]*://##; s#^git@github\.com[:/]#github.com/#; s#^github\.com[:/]#github.com/#; s#\.git/?$##; s#/*$##' \
    | sed -E 's#^github\.com/##'
}

# Isolation boundary: a non-prod self-host fork must never sync from or push to
# the private production repo slug.
if [ "$INSTANCE_KIND" != "prod" ]; then
  origin_slug="$(normalize_slug "$(git remote get-url origin 2>/dev/null || true)")"
  upstream_check_slug="$(normalize_slug "$(git remote get-url "$UPSTREAM_REMOTE" 2>/dev/null || printf '%s' "$UPSTREAM_URL")")"
  if [ "$origin_slug" = "$PROD_REPO_SLUG" ] || [ "$upstream_check_slug" = "$PROD_REPO_SLUG" ]; then
    echo "sync-upstream.sh: ERROR: ISOLATION BOUNDARY — DIGBY_INSTANCE=${INSTANCE_KIND} refuses to target ${PROD_REPO_SLUG}" >&2
    exit 3
  fi
fi

ensure_upstream_remote() {
  if ! git remote get-url "$UPSTREAM_REMOTE" >/dev/null 2>&1; then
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

ensure_upstream_remote

UPSTREAM_REF="${UPSTREAM_REMOTE}/${UPSTREAM_BRANCH}"
LOCAL_HEAD="$(git rev-parse HEAD)"
UPSTREAM_HEAD="$(git rev-parse "$UPSTREAM_REF")"
MERGE_BASE="$(git merge-base "$LOCAL_HEAD" "$UPSTREAM_HEAD" 2>/dev/null || true)"
AHEAD="$(git rev-list --count "${UPSTREAM_HEAD}..${LOCAL_HEAD}")"
BEHIND="$(git rev-list --count "${LOCAL_HEAD}..${UPSTREAM_HEAD}")"

if [ "$MODE" = "check" ]; then
  # Probe mergeability in-memory with git merge-tree (Git >= 2.38) when available
  CLEAN="null"
  CONFLICTS_JSON="[]"
  if [ "$BEHIND" -eq 0 ]; then
    CLEAN="true"
  elif git merge-tree --write-tree "$LOCAL_HEAD" "$UPSTREAM_HEAD" >/tmp/sync-mt-out.$$ 2>/dev/null; then
    CLEAN="true"
  else
    CLEAN="false"
    CONFLICTS_JSON="$(awk '/^CONFLICT /{print $NF}' /tmp/sync-mt-out.$$ | sort -u | json_escape_array)"
  fi
  rm -f /tmp/sync-mt-out.$$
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
  if [ "$BEHIND" -eq 0 ]; then
    printf '{"status":"up_to_date","local_head":"%s","upstream_head":"%s","ahead":%s,"behind":0}\n' \
      "$LOCAL_HEAD" "$UPSTREAM_HEAD" "$AHEAD"
    exit 0
  fi

  if git merge --no-commit --no-ff "$UPSTREAM_REF" >/dev/null 2>&1; then
    if [ "$APPLY" = "1" ]; then
      git commit -m "chore(sync): merge upstream ${UPSTREAM_BRANCH} (${UPSTREAM_HEAD:0:8})" >/dev/null
      NEW_HEAD="$(git rev-parse HEAD)"
      if [ -n "$VERIFY_CMD" ]; then
        if ! bash -c "$VERIFY_CMD" >&2; then
          git reset --hard "$LOCAL_HEAD" >/dev/null
          printf '{"status":"verify_failed","reverted_to":"%s","upstream_head":"%s"}\n' "$LOCAL_HEAD" "$UPSTREAM_HEAD"
          exit 11
        fi
      fi
      printf '{"status":"synced","previous_head":"%s","new_head":"%s","upstream_head":"%s","ahead":%s,"behind":%s}\n' \
        "$LOCAL_HEAD" "$NEW_HEAD" "$UPSTREAM_HEAD" "$AHEAD" "$BEHIND"
      exit 0
    else
      git merge --abort >/dev/null 2>&1 || git reset --merge >/dev/null 2>&1 || true
      printf '{"status":"clean_dry_run","local_head":"%s","upstream_head":"%s","ahead":%s,"behind":%s}\n' \
        "$LOCAL_HEAD" "$UPSTREAM_HEAD" "$AHEAD" "$BEHIND"
      exit 0
    fi
  else
    CONFLICTS_JSON="$(git diff --name-only --diff-filter=U | sort -u | json_escape_array)"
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
  if [ -n "$(git status --porcelain)" ]; then
    echo "sync-upstream.sh: refusing --propose-pr on a dirty working tree" >&2
    exit 1
  fi
  ORIG_BRANCH="$(git rev-parse --abbrev-ref HEAD)"
  git checkout -b "$PR_BRANCH" "$UPSTREAM_REF" >/dev/null
  if ! git cherry-pick $COMMITS >/dev/null 2>&1; then
    CONFLICTS_JSON="$(git diff --name-only --diff-filter=U | sort -u | json_escape_array)"
    git cherry-pick --abort >/dev/null 2>&1 || true
    git checkout "$ORIG_BRANCH" >/dev/null 2>&1 || true
    git branch -D "$PR_BRANCH" >/dev/null 2>&1 || true
    printf '{"status":"cherry_pick_conflicts","commits":"%s","conflicted_files":%s}\n' "$COMMITS" "$CONFLICTS_JSON"
    exit 10
  fi
  if [ -n "$VERIFY_CMD" ]; then
    if ! bash -c "$VERIFY_CMD" >&2; then
      git checkout "$ORIG_BRANCH" >/dev/null 2>&1 || true
      git branch -D "$PR_BRANCH" >/dev/null 2>&1 || true
      printf '{"status":"verify_failed","commits":"%s"}\n' "$COMMITS"
      exit 11
    fi
  fi
  git push -u origin "$PR_BRANCH" >&2
  PR_URL="$(gh pr create --repo "$UPSTREAM_SLUG" --base "$UPSTREAM_BRANCH" --title "$PR_TITLE" --body "${PR_BODY:-Proposed upstream from self-hosted fork via sync-upstream.sh.}")"
  git checkout "$ORIG_BRANCH" >/dev/null 2>&1 || true
  printf '{"status":"pr_created","branch":"%s","pr_url":"%s"}\n' "$PR_BRANCH" "$PR_URL"
  exit 0
fi
