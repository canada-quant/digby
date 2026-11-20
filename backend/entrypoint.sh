#!/bin/sh
# Fix ownership of the coding-workspaces volume, then drop to the app user.
# A Docker named volume mounts root-owned regardless of the image dir's owner
# (and an already-created volume is never re-initialized), so the app user
# (nodejs) can't write to it without this. Runs as root, then exec's as nodejs.
set -e

# Boot visibility (2026-08-07): the backend produced ZERO log lines for 77s on
# a loaded box, so the failed deploy's `docker logs --tail 30` was empty and
# the slow boot looked like a dead container. Say something immediately.
echo "[entrypoint] container starting $(date -u +%Y-%m-%dT%H:%M:%SZ) — app boot logs follow (can take ~30-90s under load)"

WORKSPACE="${CODING_WORKSPACE_ROOT:-/app/coding-workspaces}"
mkdir -p "$WORKSPACE" 2>/dev/null || true

# Session-env sidecar volume (CODING_ENV_ROOT, added 2026-08-20 with the
# coding_session_env compose volume): the same root-owned named-volume problem,
# but this chown was missed — the nodejs server got EACCES on every env persist
# (8,299 app_error_log rows/48h storm, found 2026-08-22) and the sidecar never
# captured.
ENVROOT="${CODING_ENV_ROOT:-/app/coding-session-env}"
mkdir -p "$ENVROOT" 2>/dev/null || true

# Ownership repair (2026-09-01 deploy-stall fix): the recursive chown used to
# run SYNCHRONOUSLY at every container start and grew with the shared volume —
# 2,911,179 files = a 4m06s metadata walk measured on prod 2026-09-01 (ec2-ops
# probe run 33513802564; 77s on 2026-08-07, ~190s on 2026-08-31, ~306s at the
# failures) — until boots started losing the blue-green health-gate race
# against the ~330s docker-unhealthy budget (deploy run 33505472300 failed the
# gate 3×; the 10:20Z deploy won the same race by ~20s). Now:
#   * synchronous NON-recursive chown of the two roots (instant — one inode
#     each) so the app can create new top-level entries immediately;
#   * the deep repair in the BACKGROUND, serialized with flock -n across the
#     boot wave (backend + worker + migration run-containers share this
#     entrypoint AND both volumes: first container walks, the rest skip), and
#     rate-limited by a freshness marker to at most one walk per hour across
#     all containers/restarts. Root-owned files created between walks (the
#     coding dev containers write as root) are repaired within the hour —
#     pre-fix EVERY boot repaired them synchronously.
# Self-host deploy button (2026-11-12): the deploy-state bind mount must be
# writable by the nodejs server (it writes request.json atomically) — without
# this chown every POST /admin/deploy answers 500 EACCES (review B2, the
# 2026-08-20 coding_session_env incident class). Best-effort: absent on
# deployments without the mount.
DEPLOY_STATE="${DEPLOY_STATE_DIR:-/deploy-state}"
if [ -d "$DEPLOY_STATE" ]; then
  chown nodejs:nodejs "$DEPLOY_STATE" 2>/dev/null || true
fi
chown nodejs:nodejs "$WORKSPACE" "$ENVROOT" 2>/dev/null || true
# ENG-17 training-data volume (TRAINING_DATA_DIR, digby_training_data): the same
# root-owned named-volume problem as the two roots above. Exports and the rolling
# capture are written by nodejs, so the ROOT inode is all that needs repairing —
# no walk. Absent/unset on deployments without the volume.
TRAINING="${TRAINING_DATA_DIR:-}"
if [ -n "$TRAINING" ] && [ -d "$TRAINING" ]; then
  chown nodejs:nodejs "$TRAINING" 2>/dev/null || true
fi

# Provisioning-critical paths (ticket 9f31aa75, 2026-11-12). The non-recursive
# chown above covers only the ROOT inode, and the deep walk below is gated by a
# 60-minute freshness marker — so between walks, `repos/` and `worktrees/` and
# each mirror's control files had NO synchronous repair at all. Whenever
# something root-owned re-created them (Docker materialises `volume-subpath`
# directories as root; a root-run runner container can too), EVERY session on
# the project died at provisioning for up to an hour — the marker-gated walk
# that would have healed it is only ever EVALUATED at boot, so a boot landing
# <60min after another container's walk skipped the repair and the drift
# persisted until the next deploy. Prod 2026-11-12: 5 identical failures
# 00:19→05:28Z, "could not lock config file config: Permission denied" on
# `git remote set-url` and "could not create leading directories of
# …/worktrees/<sid>/.git: Permission denied" on `git worktree add`.
# Repair them on EVERY boot, synchronously, but keep it BOUNDED (a handful of
# control entries per mirror): the bulk `objects/` fanout is pruned and left to
# the background walk, so this stays instant even on a multi-GB volume.
# Both workspace layouts are covered: legacy `<root>/{repos,worktrees}` and the
# per-user subtree `<root>/<key>/{repos,worktrees}`.
# (a) the two container dirs + their DIRECT children (the per-session worktree
#     root, the per-project mirror): one chown per session/project, never a
#     walk into the trees themselves.
for d in repos worktrees; do
  for base in "$WORKSPACE/$d" "$WORKSPACE"/*/"$d"; do
    [ -d "$base" ] || continue
    chown -h nodejs:nodejs "$base" 2>/dev/null || true
    find "$base" -mindepth 1 -maxdepth 1 -exec chown -h nodejs:nodejs {} + 2>/dev/null || true
  done
done
# (a2) the per-user subtree ROOT itself, and the per-session HOME dirs.
# `.sandbox-home/<sid>` is ALSO a `volume-subpath` mount (container.service
# mounts it as the session's durable HOME), so it is root-materialised by the
# same Docker mechanism — a root-owned per-session HOME breaks the runner's
# writes just as a root-owned worktree does. Only the immediate `.sandbox-home`
# dir is a child of `worktrees/`; the per-session dirs inside it are not, so
# they need this pass. Both layouts: legacy `<root>/worktrees/.sandbox-home`
# and per-user `<root>/<key>/.sandbox-home` (workspace-layout.ts:303).
for base in "$WORKSPACE"/*/; do
  [ -d "$base" ] || continue
  chown -h nodejs:nodejs "$base" 2>/dev/null || true
done
for h in "$WORKSPACE/worktrees/.sandbox-home" "$WORKSPACE"/*/.sandbox-home; do
  [ -d "$h" ] || continue
  chown -h nodejs:nodejs "$h" 2>/dev/null || true
  find "$h" -mindepth 1 -maxdepth 1 -exec chown -h nodejs:nodejs {} + 2>/dev/null || true
done
# (b) each bare mirror's control surface: its top-level entries (config, HEAD,
#     packed-refs, refs/, objects/, …) plus the small trees git must lock or
#     write — refs/, logs/, info/, hooks/ and the mirror's own worktrees/
#     control dir. `maxdepth 1` on objects/ chowns the INODE ONLY (so git can
#     create loose objects) and never descends its fanout: that is the one
#     unbounded subtree, left to the background walk. ~125 entries per mirror
#     measured on prod (2026-11-12), i.e. milliseconds.
# NOTE: plain globs, not `find -exec sh -c '…{} +…' sh {} +`. The `+` form
# accepts exactly ONE `{}` in the whole argv, so a nested inner `-exec … {} +`
# inside the script string makes the OUTER find abort with "Only one instance
# of {} is supported with -exec ... +" — and under `|| true` that abort is
# SILENT: the repair would do nothing at all. (Cost measured on the affected
# volume 2026-11-12: 131 entries, 12 ms for this whole block.)
for mbase in "$WORKSPACE/repos" "$WORKSPACE"/*/repos; do
  [ -d "$mbase" ] || continue
  for m in "$mbase"/*.git; do
    [ -d "$m" ] || continue
    chown -h nodejs:nodejs "$m" 2>/dev/null || true
    find "$m" -mindepth 1 -maxdepth 1 -exec chown -h nodejs:nodejs {} + 2>/dev/null || true
    for c in refs logs info hooks worktrees objects/pack objects/info; do
      [ -d "$m/$c" ] || continue
      find "$m/$c" -exec chown -h nodejs:nodejs {} + 2>/dev/null || true
    done
  done
done

REPAIR_MARKER="$ENVROOT/.ownership-repair-at"
REPAIR_LOCK="$ENVROOT/.ownership-repair.lock"
if [ -z "$(find "$REPAIR_MARKER" -mmin -60 2>/dev/null)" ]; then
  if command -v flock >/dev/null 2>&1; then
    (
      flock -n 9 || exit 0
      # Re-check under the lock: a container queued behind a just-finished
      # walk must not immediately re-walk the same volume.
      [ -z "$(find "$REPAIR_MARKER" -mmin -60 2>/dev/null)" ] || exit 0
      echo "[entrypoint] background ownership repair starting (recursive chown of coding volumes)"
      chown -R nodejs:nodejs "$WORKSPACE" "$ENVROOT" 2>/dev/null || true
      touch "$REPAIR_MARKER" 2>/dev/null || true
      echo "[entrypoint] background ownership repair done"
    ) 9>"$REPAIR_LOCK" &
  else
    # No flock on this image: still never block boot — walk unlocked (the
    # pre-fix repair semantics, minus the boot stall).
    (
      echo "[entrypoint] background ownership repair starting (recursive chown of coding volumes; no flock — unlocked)"
      chown -R nodejs:nodejs "$WORKSPACE" "$ENVROOT" 2>/dev/null || true
      touch "$REPAIR_MARKER" 2>/dev/null || true
      echo "[entrypoint] background ownership repair done"
    ) &
  fi
fi

# NOTE: Digby Code container mode talks to the daemon over TCP via the
# docker-socket-proxy (DOCKER_HOST=tcp://…), so no host socket is mounted here
# and no socket permission changes are needed.

exec su-exec nodejs "$@"
