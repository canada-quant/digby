#!/usr/bin/env bash
# deploy-lock.sh — ONE stack-recreating deploy at a time, across every path.
#
# WHY (2026-11-23 incident): the Deploy-now button's compose (published images)
# and the fork's own rebuild (auto-update / maintenance shells) manage the SAME
# `container_name:` set from two different compose projects. Run concurrently,
# both wedge mid-recreate on `"/digby-worker" is already in use` — the app
# containers sit in Created, the site 502s, and each side then retries into the
# other's half-finished rename. Every path that can recreate the stack must
# therefore hold this lock: deploy.sh (button path unit), auto-update.sh
# (update timer), digby-up.sh, and maintenance/agent shells.
#
# USAGE — source, never execute:
#   . /path/to/scripts/selfhost/deploy-lock.sh
#   if ! deploy_lock_acquire 600; then echo "busy"; exit 1; fi
#   docker compose … up -d …        # fd 9 stays open for the caller's lifetime
#   deploy_stack_sweep              # remove cross-project rename corpses
#   # process exit releases the lock (no explicit release needed)
#
# NESTING: a caller that already holds the lock exports
# DIGBY_DEPLOY_LOCK_HELD=1 for children (deploy.sh fork mode runs
# auto-update.sh under its own lock). Children then skip acquiring; the
# parent's fd 9 is inherited, so the lock stays held for the whole tree.
#
# MULTI-USER: holders are root (systemd path/timer units) AND the operator
# (digby-up.sh, agent shells), so the lock file is created world-writable.
# flock is advisory and per-inode — the mode of the fd does not matter, which
# also lets a hardened unit (ProtectSystem=strict ⇒ a read-only /var/tmp)
# take the exclusive lock by opening the file READ-ONLY. The file is
# provisioned by digby-deploy-tmpfiles.conf at boot (systemd-tmpfiles runs
# before any digby unit); if it is somehow missing and cannot be created,
# acquire FAILS CLOSED — a deploy without the lock is exactly the race this
# file exists to prevent.
#
# Env:
#   DIGBY_DEPLOY_LOCK      lock file path (default /var/tmp/digby-deploy.lock)
#   DIGBY_DEPLOY_LOCK_WAIT default wait (overridden by the acquire argument)

deploy_lock_file() { printf '%s' "${DIGBY_DEPLOY_LOCK:-/var/tmp/digby-deploy.lock}"; }

# deploy_lock_acquire <wait-seconds> → 0 = held (fd 9), non-zero = busy/failed.
deploy_lock_acquire() {
  local f w
  f="$(deploy_lock_file)"
  w="${1:-${DIGBY_DEPLOY_LOCK_WAIT:-60}}"
  # Refuse a symlink at the lock path so a world-writable /var/tmp lock cannot
  # be redirected onto an arbitrary file by touch/chmod/exec.
  if [ -L "$f" ]; then
    return 1
  fi
  # Release any stale fd 9 left open by an earlier call in the same shell.
  exec 9>&- 2>/dev/null || true
  # Create + widen when we can (unsandboxed root or the operator); inside a
  # hardened unit both fail harmlessly — the tmpfiles entry already made the
  # file, and an exclusive flock works on a read-only fd.
  touch "$f" 2>/dev/null || true
  chmod 0666 "$f" 2>/dev/null || true
  if [ -L "$f" ]; then
    return 1
  fi
  if [ -e "$f" ]; then
    # Prefer read-write (a creating caller must be able to make the file);
    # fall back to read-only for sandboxed holders. NB: exec redirections
    # PERSIST — never fold a 2>/dev/null into these lines (an earlier
    # revision silenced the CALLER's stderr for the rest of the script and
    # ate digby-up.sh's lock-busy message; found live 2026-11-23).
    exec 9>>"$f" || exec 9<"$f" || return 1
  else
    exec 9>>"$f" || return 1
  fi
  flock -w "$w" 9
}

# deploy_lock_release — explicit release (process exit also releases).
deploy_lock_release() { exec 9>&- 2>/dev/null || true; }

# deploy_stack_sweep — remove compose's cross-project replace corpses.
# When two compose projects fight over the same container_name, docker's
# replace renames the loser to `^<12-hex-id>_digby-<service>` and the losing
# container is left in Created, never started. The NEXT recreate then hits
# "Error when allocating new name: Conflict" and wedges (2026-11-23). These
# corpses hold no state (they never ran) and only ever exist for this repo's
# `digby-*` container names — filtering to status=created ensures a running or
# restarting container is never touched, and running under the lock ensures no
# replace is mid-flight.
deploy_stack_sweep() {
  docker ps -a --filter status=created --format '{{.Names}}' 2>/dev/null \
    | grep -E '^[0-9a-f]{12}_digby-' \
    | xargs -r docker rm >/dev/null 2>&1 || true
}
