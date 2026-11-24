#!/usr/bin/env bash
# Digby hourly maintenance loop — one unattended opencode pass.
#
# This script is PUBLIC-SAFE (review r1-major-3): scripts/selfhost/ is served
# from this repo's main branch (install-smoke.yml curls
# .../main/scripts/selfhost/install.sh), so it carries NO instance details —
# no URLs, no emails, no box paths. Everything deployment-specific is read
# from an instance config file that the box keeps OUT of git
# (digby-maintenance.env, gitignored, mode 600 — created by hand or from
# digby-maintenance.env.example).
#
# Registered as a cron entry (hourly). Each fire runs ONE agent session that:
#   1. audits the live self-host UI with Playwright (real browser, real pages),
#   2. checks container/backend logs for errors,
#   3. runs the frontend + backend test suites,
#   4. fixes / optimizes / cleans / organizes what it finds,
#   5. commits to the lab repo (the 10-min digby-selfhost-update.timer picks it
#      up, rebuilds and redeploys automatically),
#   6. verifies the live UI after any deploy.
#
# State:
#   - the opencode session is CONTINUED across fires (-s <fixed id>) so each
#     hour builds on the last (memory of what was already checked/fixed);
#   - a lockfile prevents overlapping fires if a pass runs long;
#   - output is appended to the instance log.
set -uo pipefail

# ── instance config (NOT in git; see digby-maintenance.env.example) ───────────
# Required: DIGBY_DIR, DIGBY_BASE_URL, DIGBY_ADMIN_EMAIL, DIGBY_ADMIN_PW_FILE.
SELF=$(readlink -f "${BASH_SOURCE[0]}")
REPO=${REPO:-$(cd "$(dirname "$SELF")/../.." && pwd)}
CFG="${DIGBY_MAINT_CFG:-$REPO/scripts/selfhost/digby-maintenance.env}"
if [ ! -r "$CFG" ]; then
  echo "digby-maintenance: instance config not found at $CFG" >&2
  echo "create it from scripts/selfhost/digby-maintenance.env.example (gitignored; keep mode 600)" >&2
  exit 2
fi
set -a
# shellcheck disable=SC1090
. "$CFG"
set +a
: "${DIGBY_DIR:?DIGBY_DIR not set in $CFG}"
: "${DIGBY_BASE_URL:?DIGBY_BASE_URL not set in $CFG}"
: "${DIGBY_ADMIN_EMAIL:?DIGBY_ADMIN_EMAIL not set in $CFG}"
: "${DIGBY_ADMIN_PW_FILE:?DIGBY_ADMIN_PW_FILE not set in $CFG}"
export DIGBY_BASE_URL DIGBY_ADMIN_EMAIL DIGBY_ADMIN_PW_FILE

LOG="$DIGBY_DIR/maintenance.log"
LOCK=/tmp/digby-maintenance.lock
STATE="$DIGBY_DIR/maintenance-session-id"
BASELINE="$DIGBY_DIR/probe-baseline.json"
PROBE_SCRIPT="$REPO/scripts/selfhost/digby-probe.mjs"
OPENCODE_BIN=${OPENCODE_BIN:-opencode}

mkdir -p "$DIGBY_DIR"
exec 9>"$LOCK"
if ! flock -n 9; then
  echo "[$(date -Is)] previous maintenance pass still running — skipping" >> "$LOG"
  exit 0
fi

# Continue ONE persistent session across fires so each hour builds on the last.
# First fire creates the session and records its ID; later fires resume it.
SESS_ARGS=()
if [ -s "$STATE" ]; then
  SESS_ARGS=(--session "$(cat "$STATE")")
fi

PROBE_RUN="node $PROBE_SCRIPT $BASELINE"

PROMPT="Hourly Digby self-host OPTIMIZATION pass. You are hardening this framework toward PUBLIC RELEASE — not just keeping it alive. Deployment: \$DIGBY_DIR (compose: ./digby-up.sh, see instance config). Source repo: \$DIGBY_DIR/digby-selfhost-lab (upstream = the repo this script lives in). Live app: \$DIGBY_BASE_URL (admin: \$DIGBY_ADMIN_EMAIL / password file \$DIGBY_ADMIN_PW_FILE — read it, never paste it). Playwright: import from the path in DIGBY_PLAYWRIGHT if set. Work in a scratch dir under \$DIGBY_DIR. Persistent backlog: \$DIGBY_DIR/maintenance-backlog.md (create if missing).

MANDATORY, in this order:
1. LATENCY PROBE (always, first): run \`$PROBE_RUN\` — it measures TTFB/load/LCP/payload of the real pages and the hottest API call, diffs against the baseline, and exits 1 on regression. On a regression: find the cause (bundle bloat, N+1, missing cache header, slow query) and fix it. Keep the baseline file updated. AUTH DISCIPLINE: log in ONCE per pass and reuse that session for every check (the per-IP login limit is 20/15 min — a fresh login per script exhausts it and 429s the pass). The chat send/reply test must REUSE the one dedicated probe chat titled exactly \"digby-probe\" and LEAVE IT ARCHIVED when the pass ends (the probe restores it, sends the turn, then archives it again; check \`probeChat.archivedAfter: true\` and that the default chats list shows NO probe chat). The owner sidebar must never show a probe chat between passes — one unarchived probe chat reads as \"the loop never stopped\" (owner ask 2026-11-18). Also DELETE any other chat titled EXACTLY \"digby-probe\" — never a fuzzier match (r1-major-1: the /probe/i sweep deleted owner chats).
2. BACKLOG: read the backlog file. Pick the HIGHEST-VALUE item (release-blocking > correctness > performance > UX polish) and do it this pass. If the backlog is empty, find something new (step 3-6) and add it.
3. FIND NEW WORK — audit ONE area per pass, rotating: (a) UX journeys as a NEW user would walk them (sign-up, first message, project creation, file upload) — dead ends, confusing labels, missing empty/loading/error states, inconsistent patterns; (b) UI consistency — run the design-system pin tests (frontend p1-shell-pins, p3-token-guards, ui-polish-pins, p4-pattern-pins) and look for surfaces that violate the tokens; (c) performance — slow queries, N+1s, unbounded lists, missing indexes, large payloads, cache headers; (d) hardening — security headers, auth edge cases, rate limits, error handling, secrets in logs, \`npm audit\` in frontend and backend; (e) release readiness — docs accuracy, migration safety, rollback story, openapi.json accuracy.
4. FIX: implement the top item properly, following repo conventions. Every fix gets a test when testable. Commit IMMEDIATELY after verifying — NEVER leave the tree dirty (the 10-min auto-updater builds the working tree and git-resets on failure, destroying uncommitted work).
5. DEPLOY + VERIFY: after committing, check the updater's journal for build failures (journalctl -u digby-selfhost-update.service --since \"15 min ago\"); if the updater skipped a rebuild (HEAD already pushed) or failed, rebuild/redeploy yourself (docker compose -f docker-compose.selfhost.yml up -d --no-deps <service> with DEPLOY_SHA=\$(git rev-parse HEAD)). Then re-run the probe and re-verify the affected UI surface live.
6. UPSTREAM (real fixes only, not instance tweaks): cherry-pick onto a branch off upstream/main in a temp worktree, verify tests there, push to upstream, open PR with gh. For findings too big to fix this pass, file a GitHub issue on the upstream repo instead (it is the state store — do not lose findings in the backlog file alone).
7. UPDATE THE BACKLOG: remove completed items, append new findings with evidence (measurements, screenshots, log lines).
8. REPORT: end with a 6-line summary — probe result (numbers), what was fixed (commit hashes), what was added to the backlog, upstream actions, live verification, and the current release-readiness verdict (one sentence). ALSO write that summary verbatim to \$DIGBY_DIR/last-pass-summary.md (overwrite — that file is the delivery channel into the owner chat).

Rules: never restart/repeat reasoning; never leave uncommitted changes; never push to origin/main without a green test run; keep the pass under ~25 minutes of work; NEVER run \`docker compose up/build\` directly — a button deploy or the update timer may be mid-recreate on the same container names and the race wedges both (2026-11-23 incident): source \$REPO/scripts/selfhost/deploy-lock.sh and deploy_lock_acquire 600 first (or use digby-up.sh, which holds it); if you genuinely find nothing improvable, say so WITH the evidence you checked (probe numbers, tests run, area audited) — that is a valid outcome, \"nothing\" without evidence is not."

echo "[$(date -Is)] maintenance pass starting" >> "$LOG"
cd "$REPO"
timeout 3300 "$OPENCODE_BIN" run \
  "${SESS_ARGS[@]}" \
  --archived \
  --auto \
  --title "digby hourly maintenance" \
  "$PROMPT" >> "$LOG" 2>&1
RC=$?
# Record the session ID on the first fire (it was not in the state file yet).
if [ ! -s "$STATE" ] && command -v "$OPENCODE_BIN" >/dev/null 2>&1; then
  NEW_ID=$("$OPENCODE_BIN" session list -n 30 2>/dev/null | awk -F'\t' '$2 == "digby hourly maintenance" {print $1; exit}')
  [ -n "$NEW_ID" ] && echo "$NEW_ID" > "$STATE"
fi
echo "[$(date -Is)] maintenance pass finished rc=$RC" >> "$LOG"

# Deliver this pass's report into the owner's chat session (the session that
# asked for results here). The agent writes the summary to last-pass-summary.md
# as its final step; post it as a message into the report session. Never let a
# delivery failure fail the pass. fd 9 is closed first so the lock does not
# linger while the (backgrounded) report delivers (r1-note-11).
REPORT_SESSION=$(cat "$DIGBY_DIR/report-session-id" 2>/dev/null || true)
SUMMARY_FILE="$DIGBY_DIR/last-pass-summary.md"
exec 9>&-
if [ -n "$REPORT_SESSION" ] && [ -s "$SUMMARY_FILE" ]; then
  (
    REPORT=$(cat "$SUMMARY_FILE")
    timeout 300 "$OPENCODE_BIN" run \
      --session "$REPORT_SESSION" \
      --auto \
      "AUTOMATED HOURLY MAINTENANCE REPORT ($(date -Is), pass rc=$RC) — do not act on this, do not run tools, just acknowledge in one line that it is logged:

$REPORT" >> "$LOG" 2>&1
    echo "[$(date -Is)] report delivered to chat rc=$?" >> "$LOG"
  ) &
fi
exit $RC
