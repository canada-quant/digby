#!/usr/bin/env bash
# auto-update.test.sh — pin the ISOLATION BOUNDARY of the self-host auto-updater.
#
# ── WHY THIS FILE EXISTS (todo 844d1c7d) ─────────────────────────────────────
# `scripts/selfhost/auto-update.sh` is the ONLY path by which a self-hosted /
# Edge box advances its own source. Before this guard it ran
#     git fetch origin main   →   git merge --ff-only origin/main
# UNCONDITIONALLY. An Edge whose `origin` was the production repo therefore
# tracked PRODUCTION MAIN: every merge to prod main rebuilt the customer's
# instance, and its schema/features moved with a repo it does not own. That is
# the "Edge updater coupled to production main" defect this todo set out to
# close, and it is invisible in every single-instance review — the script is
# correct for production, which is the only place anyone ever read it.
#
# ── HOW IT IS PROVEN (behavioural, not a regex over the source) ──────────────
# A REAL git repo is built in a temp dir per case. The script is then EXECUTED
# against it and its exit code is the assertion:
#
#   * non-prod + production origin  → exit 3, refusal named, and it must refuse
#     BEFORE fetching (so production objects never enter the object store)
#   * non-prod + every URL/case/.git spelling that RESOLVES to the production
#     repo → all exit 3. Not pedantry: `example-org/crossmodel` resolves to the
#     production repo on GitHub, and a case-sensitive literal match was a REAL
#     bypass already recorded in scripts/deploy/red-window-guard.test.sh.
#   * non-prod + own repo           → proceeds PAST the boundary (exit 0 on an
#     up-to-date checkout), proving the guard is not a blanket refusal
#   * prod (unset / 'prod') + production origin → proceeds (historical
#     behaviour, so no existing deployment changes)
#   * non-prod + no origin          → exit 3, never a silent production fallback
#   * dirty tree on a PERMITTED target → still exit 1 (the boundary did not
#     swallow the ordinary refusal)
#
# No docker, no network, no root in cases 1–8: the permitted cases exit at the
# "up to date" branch, long before `docker compose` is reached (the drift
# check's `docker compose ps` fails harmlessly on the empty fixture compose
# file). Case 9 (2026-11-23) stubs docker to exercise the drift-reconcile and
# deploy-lock paths.
#
# FIXTURE NOTE: `git remote get-url` applies `url.<base>.insteadOf` rewriting,
# so the permitted cases (which must actually FETCH) use an `insteadOf` mapping
# and the URL the guard sees is the rewritten local path — that is correct for
# them. The REFUSAL cases need the un-rewritten production URL, so they carry
# NO mapping at all: the guard exits 3 before `git fetch` is ever reached, which
# is exactly the ordering property the "refused before fetch" assert proves.
#
# Run: bash scripts/selfhost/auto-update.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
SCRIPT="$HERE/auto-update.sh"
[ -f "$SCRIPT" ] || { echo "FATAL: $SCRIPT not found" >&2; exit 1; }

pass=0; fail=0
ok()  { pass=$((pass+1)); printf '  ok: %s\n' "$1"; }
bad() { fail=$((fail+1)); printf '  FAIL: %s\n' "$1"; }

SBX="$(mktemp -d)"
trap 'rm -rf "$SBX"' EXIT

# Never touch a user/global git config and never prompt on this host.
export GIT_CONFIG_GLOBAL=/dev/null GIT_CONFIG_SYSTEM=/dev/null GIT_TERMINAL_PROMPT=0
export GIT_AUTHOR_NAME=t GIT_AUTHOR_EMAIL=t@example.invalid
export GIT_COMMITTER_NAME=t GIT_COMMITTER_EMAIL=t@example.invalid

_n=0
# make_checkout <origin-url> [fetchable]
#   fetchable=1  → add an insteadOf mapping so `git fetch` really works
#   fetchable=0  → no mapping; origin reports the URL VERBATIM (refusal cases)
# Echoes the checkout path. The checkout is up to date with origin/main, so a
# permitted run stops at the "up to date" branch and never touches docker.
#
# NB: this function is called as `co="$(make_checkout …)"`, i.e. in a SUBSHELL,
# so a persistent counter would NOT advance between calls and every case would
# silently reuse one directory (a later case then deletes the shared origin and
# every subsequent case dies with "No such remote 'origin'" — a fixture bug
# masquerading as a script failure). `mktemp -d` is unconditional and correct.
make_checkout() {
  local url="$1" fetchable="${2:-0}"
  local base
  base="$(mktemp -d "$SBX/co.XXXXXX")"
  git init -q --bare "$base/remote.git"
  git init -q "$base/seed"
  (
    cd "$base/seed" || exit 1
    : > Dummy
    # Tracked, so a permitted checkout is CLEAN and reaches the update logic —
    # an untracked compose file would make every case exit 1 (dirty tree).
    : > docker-compose.selfhost.yml
    git add -A
    git commit -qm seed
    git branch -M main
    git remote add origin "$base/remote.git"
    git push -q origin main
  ) >/dev/null 2>&1
  # Point the bare repo's HEAD at main. `git init --bare` defaults HEAD to
  # refs/heads/master, which is UNBORN here: a clone would then check out
  # nothing, leaving the checkout without a commit — and every later
  # `git rev-parse HEAD` would die with "ambiguous argument 'HEAD'", turning a
  # fixture defect into a fake script failure.
  git -C "$base/remote.git" symbolic-ref HEAD refs/heads/main
  git clone -q "$base/remote.git" "$base/co" >/dev/null 2>&1
  git -C "$base/co" remote set-url origin "$url"
  if [ "$fetchable" = "1" ]; then
    git -C "$base/co" config "url.$base/remote.git.insteadOf" "$url"
  fi
  printf '%s' "$base/co"
}

# run_case <checkout> [DIGBY_INSTANCE value | __unset__] → exit code
run_case() {
  local co="$1" kind="${2-__unset__}"
  if [ "$kind" = "__unset__" ]; then
    ( cd / && env -u DIGBY_INSTANCE DIGBY_REPO_DIR="$co" bash "$SCRIPT" > "$SBX/out" 2>&1 )
  else
    ( cd / && DIGBY_INSTANCE="$kind" DIGBY_REPO_DIR="$co" bash "$SCRIPT" > "$SBX/out" 2>&1 )
  fi
  echo $?
}

echo "auto-update.test.sh — pinning the isolation boundary of auto-update.sh"

# ── 1. non-prod + the production repo: REFUSED, before any fetch ────────────
co="$(make_checkout 'https://github.com/example-org/crossmodel.git' 0)"
before_refs="$(git -C "$co" for-each-ref --format='%(refname)' refs/remotes | sort)"
rc="$(run_case "$co" selfhost)"
after_refs="$(git -C "$co" for-each-ref --format='%(refname)' refs/remotes | sort)"

[ "$rc" = "3" ] && ok "non-prod + production origin exits 3" \
  || { bad "non-prod + production origin: expected rc=3, got $rc"; sed -n '1,8p' "$SBX/out"; }
grep -q "ISOLATION BOUNDARY" "$SBX/out" && ok "the refusal names the ISOLATION BOUNDARY" \
  || bad "the refusal does not name the ISOLATION BOUNDARY"
grep -q "example-org/crossmodel" "$SBX/out" && ok "the refusal names the production repo it refused" \
  || bad "the refusal does not name the production repo"
[ "$before_refs" = "$after_refs" ] && ok "refused BEFORE the fetch (no production objects landed)" \
  || bad "the refused run still moved refs/remotes — the guard runs too late"
grep -q "provision-update-checkout.sh" "$SBX/out" && ok "the refusal prints the legitimate remedy" \
  || bad "the refusal does not point at provision-update-checkout.sh"

# ── 2. every spelling that RESOLVES to the production repo is refused ───────
# Each is a real bypass shape: GitHub resolves the uppercase form to the
# production repo, and the URL/.git/slash forms are what `git remote -v` shows.
for spelling in \
  'https://github.com/example-org/crossmodel' \
  'https://github.com/example-org/crossmodel.git' \
  'https://github.com/example-org/crossmodel/' \
  'git@github.com:example-org/crossmodel.git' \
  'git@github.com:example-org/crossmodel.git' \
  'ssh://git@github.com/example-org/crossmodel.git' \
  'https://x-access-token:ghs_deploytoken@github.com/example-org/crossmodel' \
  'https://user:tok@github.com/example-org/crossmodel.git' \
  'ssh://git:tok@github.com/example-org/crossmodel.git' \
  'https://ghs_token@github.com/example-org/crossmodel'
do
  co="$(make_checkout "$spelling" 0)"
  rc="$(run_case "$co" edge)"
  [ "$rc" = "3" ] && ok "refused: $spelling" \
    || { bad "NOT refused ($rc): $spelling"; sed -n '1,4p' "$SBX/out"; }
done

# ── 3. non-prod + ITS OWN repo: proceeds past the boundary ─────────────────
co="$(make_checkout 'https://github.com/acme/edge-digby.git' 1)"
rc="$(run_case "$co" selfhost)"
[ "$rc" = "0" ] && ok "non-prod + own repo proceeds (up-to-date checkout exits 0)" \
  || { bad "own repo: expected rc=0, got $rc"; sed -n '1,8p' "$SBX/out"; }
grep -q "ISOLATION BOUNDARY" "$SBX/out" && bad "own-repo case emitted a boundary refusal" \
  || ok "own-repo case emitted no boundary refusal"
grep -q "isolation boundary ok" "$SBX/out" && ok "own-repo case logs the boundary it is tracking" \
  || bad "own-repo case does not log what it tracks"

# ── 4. non-prod + no origin at all: refused, never a production fallback ────
co="$(make_checkout 'https://example.invalid/none.git' 0)"
git -C "$co" remote remove origin >/dev/null 2>&1
rc="$(run_case "$co" selfhost)"
[ "$rc" = "3" ] && ok "non-prod + no origin exits 3 (no production fallback)" \
  || { bad "no origin: expected rc=3, got $rc"; sed -n '1,6p' "$SBX/out"; }

# ── 5. PRODUCTION keeps the historical behaviour (no regression) ───────────
# Digby's own prod instance legitimately tracks example-org/crossmodel; the guard
# must be invisible there, or every existing deployment breaks.
co="$(make_checkout 'https://github.com/example-org/crossmodel.git' 1)"
rc="$(run_case "$co" __unset__)"
[ "$rc" = "0" ] && ok "prod (DIGBY_INSTANCE unset) + production origin proceeds" \
  || { bad "prod unset: expected rc=0, got $rc"; sed -n '1,8p' "$SBX/out"; }

co="$(make_checkout 'https://github.com/example-org/crossmodel.git' 1)"
rc="$(run_case "$co" prod)"
[ "$rc" = "0" ] && ok "prod (DIGBY_INSTANCE=prod) + production origin proceeds" \
  || { bad "prod explicit: expected rc=0, got $rc"; sed -n '1,8p' "$SBX/out"; }
grep -q "ISOLATION BOUNDARY" "$SBX/out" && bad "prod run emitted an isolation refusal" \
  || ok "prod run emitted no isolation refusal"

# ── 6. the dirty-tree guard still fires on a PERMITTED target ──────────────
# The boundary must not swallow the ordinary refusal: exit 1, not 3 and not 0.
co="$(make_checkout 'https://github.com/acme/edge-digby.git' 1)"
: > "$co/uncommitted.txt"
rc="$(run_case "$co" selfhost)"
[ "$rc" = "1" ] && ok "dirty tree on a permitted target still exits 1" \
  || { bad "dirty tree: expected rc=1, got $rc"; sed -n '1,8p' "$SBX/out"; }

# ── 7. the SHIPPED UNIT must ARM the boundary (the defect this missed) ─────
# Sections 1-6 prove the script REFUSES when DIGBY_INSTANCE is non-prod. They all
# pass DIGBY_INSTANCE themselves, so they are silent about the only thing that
# decides whether a real box is behind the boundary at all: the env the unit gives
# the script. It did not give one, and auto-update.sh defaults INSTANCE_KIND=prod
# — so the guard was DEAD CODE on every box installed from the shipped unit, and
# digby.example.test went on fast-forwarding PRODUCTION main for hours after the guard
# merged (measured 2026-11-10: it served a prod commit merged at 21:03-07:00,
# booted ~04:12Z, while the guard landed 18:35-07:00). A script-level test cannot
# see that; this one can. It is a CONTRACT assertion on the unit file, paired with
# a behavioural replay so it cannot rot into a comment-grepping tautology.
UNIT="$REPO_ROOT/deploy/selfhost/digby-selfhost-update.service"
if [ ! -f "$UNIT" ]; then
  bad "shipped update unit not found at $UNIT"
else
  # ExecStart + Environment from the unit, comments stripped.
  unit_exec="$(sed -e 's/#.*$//' -e 's/[[:space:]]*$//' "$UNIT" | sed -n 's/^[[:space:]]*ExecStart=//p')"
  unit_env="$(sed -e 's/#.*$//' -e 's/[[:space:]]*$//' "$UNIT" | sed -n 's/^[[:space:]]*Environment=//p')"

  printf '%s\n' "$unit_env" | grep -qx 'DIGBY_INSTANCE=selfhost' \
    && ok "shipped unit arms DIGBY_INSTANCE=selfhost (guard is not dead code)" \
    || bad "shipped unit does NOT set DIGBY_INSTANCE — the isolation guard is skipped on every real box"

  # Behavioural half: run the script with EXACTLY the unit's env against a
  # production origin. The unit (not the test) must supply the non-prod value.
  # NB: the unit's ExecStart is the path ON THE BOX (/opt/digby/...), which does not
  # exist in the repo — assert its SHAPE, never that the file is present here.
  case "$unit_exec" in
    */scripts/selfhost/auto-update.sh)
      ok "unit ExecStart points at scripts/selfhost/auto-update.sh" ;;
    *)
      bad "unit ExecStart ($unit_exec) does not point at scripts/selfhost/auto-update.sh" ;;
  esac

  co="$(make_checkout 'https://github.com/example-org/crossmodel.git' 0)"
  unit_rc=0
  (
    cd / || exit 1
    # shellcheck disable=SC2046  # word-splitting the unit's Environment lines is the point
    env -u DIGBY_INSTANCE $(printf '%s ' "$unit_env") DIGBY_REPO_DIR="$co" \
      bash "$SCRIPT" > "$SBX/unit_out" 2>&1
  ) || unit_rc=$?
  [ "$unit_rc" = "3" ] && ok "unit-as-shipped + production origin exits 3 (refused)" \
    || { bad "unit-as-shipped + production origin: expected rc=3, got $unit_rc"; sed -n '1,6p' "$SBX/unit_out"; }
  grep -q "ISOLATION BOUNDARY" "$SBX/unit_out" \
    && ok "unit-as-shipped emits the isolation refusal" \
    || bad "unit-as-shipped emitted no isolation refusal"
fi

# ── 8. provision-update-checkout.sh must not DEFAULT to production ─────────
# The same coupling, one step earlier: provisioning a box onto production is worse
# than updating from it, because it also registers a deploy key on that repo. The
# docs told operators to run it with no DIGBY_REMOTE, which used to mean the
# production repo. It must now refuse instead.
PROVISION="$REPO_ROOT/scripts/selfhost/provision-update-checkout.sh"
if [ ! -f "$PROVISION" ]; then
  bad "provision-update-checkout.sh not found at $PROVISION"
else
  # --help-free, non-root refusal: the DIGBY_REMOTE check must come before the
  # root/checkout checks so the message is about the REMOTE, not about uid.
  prov_out="$(env -u DIGBY_REMOTE DIGBY_REPO_DIR="$SBX/nope" bash "$PROVISION" 2>&1)"
  prov_rc=$?
  [ "$prov_rc" != "0" ] && ok "provision with no DIGBY_REMOTE refuses (rc=$prov_rc)" \
    || bad "provision with no DIGBY_REMOTE SUCCEEDED — production default is back"
  printf '%s' "$prov_out" | grep -q "DIGBY_REMOTE is required" \
    && ok "the refusal names DIGBY_REMOTE as required" \
    || bad "the refusal does not name DIGBY_REMOTE"
  printf '%s' "$prov_out" | grep -q "example-org/crossmodel" \
    && bad "the refusal still offers the production repo as the default" \
    || ok "the refusal offers no production default"
fi

# ── 9. DRIFT RECONCILIATION + DEPLOY LOCK (2026-11-23 incident) ──────────────
# The Deploy-now button can legally replace the RUNNING containers with the
# upstream published release while this checkout stays at the fork HEAD; the
# timer used to report "up to date" forever and the drift survived. It must
# now RECONCILE: rebuild when the backend container exists and its baked
# revision is not HEAD, leave a box with no backend container alone, and SKIP
# the fire (not fail) when another deploy holds the lock. All three run the
# REAL script on a permitted, up-to-date checkout with a stubbed docker.

# Sandbox the deploy lock — never touch (or block on) the real one.
export DIGBY_DEPLOY_LOCK="$SBX/deploy-test.lock"

driftbin="$(mktemp -d)"
cat > "$driftbin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
case "$1 $2" in
  "compose -f")
    case "$*" in
      *"ps -q -a backend") echo driftbackendid1 ;;
      *"config --services")
        if [ -n "${STUB_SERVICES:-}" ]; then
          printf '%s\n' $STUB_SERVICES
        fi
        ;;
      *"build" | *"up -d"*) : ;;
    esac
    ;;
  "inspect driftbackendid1") echo "$DRIFT_REV" ;;
  "builder prune")
    if [ "${3:-}" = "--help" ]; then
      if [ "${STUB_DOCKER_MODERN_PRUNE:-1}" = "1" ]; then
        echo "      --max-used-space bytes"
      else
        echo "      --keep-storage bytes"
      fi
    fi
    ;;
esac
exit 0
STUB
chmod +x "$driftbin/docker"

drift_co="$(make_checkout 'https://github.com/example-org/digby-selfhost-lab.git' 1)"
drift_head="$(git -C "$drift_co" rev-parse HEAD)"

# 9a. drift ⇒ reconcile: compose build + up -d runs with DEPLOY_SHA=HEAD
rm -f "$SBX/drift1.log"
( cd / && env DIGBY_INSTANCE=selfhost DIGBY_REPO_DIR="$drift_co" \
    PATH="$driftbin:$PATH" STUB_LOG="$SBX/drift1.log" DRIFT_REV="dead00dead00dead00" \
    bash "$SCRIPT" > "$SBX/drift1_out" 2>&1 )
grep -q "drift: the stack runs dead00dead00dead00" "$SBX/drift1_out" \
  && ok "drift is detected and named (running rev vs checkout HEAD)" \
  || { bad "drift was not reported"; sed -n '1,8p' "$SBX/drift1_out"; }
grep -q "compose -f .* build$" "$SBX/drift1.log" && grep -q "up -d --no-build" "$SBX/drift1.log" \
  && ok "drift ⇒ the stack is rebuilt (compose build + up -d --no-build)" \
  || bad "drift did NOT trigger a rebuild"
grep -qv "up to date" "$SBX/drift1_out" \
  && ok "drift is not reported as up-to-date" \
  || bad "drift run still claimed up to date"

# 9b. matching revision (or no container) ⇒ genuinely up to date, NO rebuild
rm -f "$SBX/drift2.log"
( cd / && env DIGBY_INSTANCE=selfhost DIGBY_REPO_DIR="$drift_co" \
    PATH="$driftbin:$PATH" STUB_LOG="$SBX/drift2.log" DRIFT_REV="$drift_head" \
    bash "$SCRIPT" > "$SBX/drift2_out" 2>&1 )
grep -q "up to date" "$SBX/drift2_out" \
  && ok "matching running revision ⇒ up to date" \
  || { bad "matching revision was not treated as up to date"; sed -n '1,8p' "$SBX/drift2_out"; }
if [ -f "$SBX/drift2.log" ] && grep -Eq "compose -f .* (build$|up -d)" "$SBX/drift2.log"; then
  bad "up-to-date run still rebuilt the stack"
else
  ok "up-to-date run leaves the stack alone"
fi

# 9c. another deploy holds the lock ⇒ SKIP the fire (exit 0), no rebuild —
# the next timer fire retries; queueing behind a long build is pointless.
rm -f "$SBX/lock_ready" "$SBX/drift3.log"
flock "$DIGBY_DEPLOY_LOCK" bash -c 'touch "$1"; sleep 5' _ "$SBX/lock_ready" & holder=$!
for _i in 1 2 3 4 5 6 7 8 9 10 11 12 13 14 15 16 17 18 19 20; do
  [ -f "$SBX/lock_ready" ] && break
  sleep 0.1
done
( cd / && env DIGBY_INSTANCE=selfhost DIGBY_REPO_DIR="$drift_co" \
    PATH="$driftbin:$PATH" STUB_LOG="$SBX/drift3.log" DRIFT_REV="dead00dead00dead00" \
    DIGBY_DEPLOY_LOCK_WAIT=1 bash "$SCRIPT" > "$SBX/drift3_out" 2>&1 ); rc9c=$?
kill "$holder" 2>/dev/null; wait "$holder" 2>/dev/null
[ "$rc9c" = "0" ] && ok "lock busy ⇒ skipped, not failed (rc=0)" \
  || bad "lock busy ⇒ rc=$rc9c (the timer must skip, not fail)"
grep -q "another deploy holds the lock" "$SBX/drift3_out" \
  && ok "the skip names the deploy lock" \
  || { bad "the skip did not name the lock"; sed -n '1,8p' "$SBX/drift3_out"; }
if [ -f "$SBX/drift3.log" ] && grep -Eq "compose -f .* (build$|up -d)" "$SBX/drift3.log"; then
  bad "a skipped fire still rebuilt the stack"
else
  ok "a skipped fire rebuilds nothing"
fi

# ── 10. TWO-PHASE ROLLOUT (2026-11-30 30m 502 outage) ───────────────────────
# When `worker` is present in compose services, web/API services must come up
# FIRST (without `worker`), and `worker` rolls separately via `--no-deps worker`
# so its 30m graceful drain never stalls backend/frontend in Created state.
rm -f "$SBX/phase.log"
( cd / && env DIGBY_INSTANCE=selfhost DIGBY_REPO_DIR="$drift_co" \
    PATH="$driftbin:$PATH" STUB_LOG="$SBX/phase.log" DRIFT_REV="dead00dead00dead00" \
    STUB_SERVICES="postgres redis migrate backend relay frontend caddy worker" \
    bash "$SCRIPT" > "$SBX/phase_out" 2>&1 ); rc10=$?
[ "$rc10" = "0" ] && ok "two-phase rollout exits 0" \
  || { bad "two-phase rollout exited $rc10"; sed -n '1,12p' "$SBX/phase_out"; }
build_ln="$(grep -n "compose -f .* build$" "$SBX/phase.log" | head -n1 | cut -d: -f1)"
web_ln="$(grep -n "up -d --no-build --remove-orphans postgres redis migrate backend relay frontend caddy$" "$SBX/phase.log" | head -n1 | cut -d: -f1)"
worker_ln="$(grep -n "up -d --no-build --no-deps worker$" "$SBX/phase.log" | head -n1 | cut -d: -f1)"
[ -n "$build_ln" ] && [ -n "$web_ln" ] && [ -n "$worker_ln" ] && [ "$build_ln" -lt "$web_ln" ] && [ "$web_ln" -lt "$worker_ln" ] \
  && ok "two-phase order: build ($build_ln) < web/API up ($web_ln, no worker) < worker up --no-deps ($worker_ln)" \
  || { bad "two-phase order broken (build=$build_ln web=$web_ln worker=$worker_ln)"; cat "$SBX/phase.log"; }

# ── 11. BUILDKIT BUILD-CACHE PRUNING AFTER SOURCE REBUILDS ──────────────────
# Repeated source rebuilds leak gigabytes of BuildKit cache unless pruned.
# Verify both age-based shared-layer eviction (`--filter until=...`) and size
# cap (`--max-used-space` on Docker 28+, `--keep-storage` fallback on older
# Docker), plus DIGBY_BUILD_CACHE_MAX=0 opt-out.
grep -q "docker builder prune -a -f --filter until=72h$" "$SBX/phase.log" \
  && ok "modern docker: evicts stale BuildKit cache layers (>72h)" \
  || { bad "missing age-based builder prune"; cat "$SBX/phase.log"; }
grep -q "docker builder prune -f --max-used-space 8GB$" "$SBX/phase.log" \
  && ok "modern docker: caps BuildKit cache with --max-used-space 8GB" \
  || { bad "missing --max-used-space builder prune"; cat "$SBX/phase.log"; }

rm -f "$SBX/legacy_prune.log"
( cd / && env DIGBY_INSTANCE=selfhost DIGBY_REPO_DIR="$drift_co" \
    PATH="$driftbin:$PATH" STUB_LOG="$SBX/legacy_prune.log" DRIFT_REV="dead00dead00dead00" \
    STUB_DOCKER_MODERN_PRUNE=0 DIGBY_BUILD_CACHE_MAX=4GB DIGBY_BUILD_CACHE_UNTIL=48h \
    bash "$SCRIPT" > "$SBX/legacy_prune_out" 2>&1 )
grep -q "docker builder prune -a -f --filter until=48h$" "$SBX/legacy_prune.log" \
  && ok "legacy docker: honors DIGBY_BUILD_CACHE_UNTIL=48h" \
  || { bad "legacy docker did not honor DIGBY_BUILD_CACHE_UNTIL"; cat "$SBX/legacy_prune.log"; }
grep -q "docker builder prune -f --keep-storage 4GB$" "$SBX/legacy_prune.log" \
  && ok "legacy docker: falls back to --keep-storage 4GB" \
  || { bad "legacy docker did not fall back to --keep-storage"; cat "$SBX/legacy_prune.log"; }

rm -f "$SBX/skip_prune.log"
( cd / && env DIGBY_INSTANCE=selfhost DIGBY_REPO_DIR="$drift_co" \
    PATH="$driftbin:$PATH" STUB_LOG="$SBX/skip_prune.log" DRIFT_REV="dead00dead00dead00" \
    DIGBY_BUILD_CACHE_MAX=0 \
    bash "$SCRIPT" > "$SBX/skip_prune_out" 2>&1 )
if grep -q "docker builder prune" "$SBX/skip_prune.log"; then
  bad "DIGBY_BUILD_CACHE_MAX=0 still invoked docker builder prune"
else
  ok "DIGBY_BUILD_CACHE_MAX=0 skips docker builder prune"
fi

rm -rf "$driftbin"

echo
echo "auto-update.test.sh: $pass passed, $fail failed"
[ "$fail" -eq 0 ] || exit 1
