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
# MULTI-USER: holders are root (systemd path/timer units) AND operators in the
# `docker` group (digby-up.sh, agent shells). The lock lives under a root-owned
# directory (`/run/digby/deploy.lock`, 0660 root:docker) provisioned by
# digby-deploy-tmpfiles.conf at boot — never a world-writable /var/tmp file —
# so unprivileged local users cannot pre-create, symlink, or DoS-hold the lock.
# flock is advisory and per-inode — the mode of the fd does not matter, which
# also lets a hardened unit (ProtectSystem=strict) take the exclusive lock by
# opening the pre-provisioned file READ-ONLY. If the file is missing and cannot
# be created safely, acquire FAILS CLOSED — a deploy without the lock is exactly
# the race this file exists to prevent.
#
# Env:
#   DIGBY_DEPLOY_LOCK      lock file path (default /run/digby/deploy.lock)
#   DIGBY_DEPLOY_LOCK_WAIT default wait (overridden by the acquire argument)

deploy_lock_file() { printf '%s' "${DIGBY_DEPLOY_LOCK:-/run/digby/deploy.lock}"; }

# deploy_lock_acquire <wait-seconds> → 0 = held (fd 9), non-zero = busy/failed.
deploy_lock_acquire() {
  local f d w old_umask
  f="$(deploy_lock_file)"
  d="$(dirname "$f")"
  w="${1:-${DIGBY_DEPLOY_LOCK_WAIT:-60}}"
  # Refuse bare world-writable temp roots (/tmp, /var/tmp) where an unprivileged
  # local user could race symlink/file creation; callers must use the root-owned
  # /run/digby directory (default) or a private subdirectory (e.g. mktemp -d).
  case "$d" in
    /tmp|/var/tmp) return 1 ;;
  esac
  # Best-effort symlink guard (primary TOCTOU protection is the root-owned 0755
  # /run/digby parent provisioned by digby-deploy-tmpfiles.conf).
  if [ -L "$d" ] || [ -L "$f" ]; then
    return 1
  fi
  # Release any stale fd 9 left open by an earlier call in the same shell.
  exec 9>&- 2>/dev/null || true
  # Create the parent directory when writable (unsandboxed root or tests);
  # inside a hardened unit this fails harmlessly when tmpfiles already made it.
  if [ ! -d "$d" ]; then
    mkdir -p -m 0755 -- "$d" 2>/dev/null || true
  fi
  if [ -L "$d" ] || [ -L "$f" ]; then
    return 1
  fi
  # Refuse any group- or world-writable parent directory (closes symlink/file
  # swap races outside /run/digby 0755 root:root and private 0700 sandboxes).
  local dmode
  dmode="$(stat -c '%a' "$d" 2>/dev/null || stat -f '%Lp' "$d" 2>/dev/null || true)"
  if [ -z "$dmode" ] || [ $(( 8#$dmode & 0022 )) -ne 0 ]; then
    return 1
  fi
  # Never chmod 0666; when creating the lock file directly, restrict new files
  # to 0660 via umask (no post-touch chmod TOCTOU). For an existing pre-created
  # file under a hardened ProtectSystem=strict unit, fall back to a read-only fd
  # (flock is advisory and works on a read-only fd). NB: exec redirections
  # PERSIST — never fold a 2>/dev/null into these lines (an earlier revision
  # silenced the CALLER's stderr for the rest of the script and ate digby-up.sh's
  # lock-busy message; found live 2026-11-23).
  old_umask="$(umask)"
  umask 007
  if [ -e "$f" ]; then
    exec 9>>"$f" || exec 9<"$f" || { umask "$old_umask"; return 1; }
  else
    exec 9>>"$f" || { umask "$old_umask"; return 1; }
  fi
  umask "$old_umask"
  flock -w "$w" 9
}

# deploy_lock_is_held — returns 0 iff DIGBY_DEPLOY_LOCK_HELD=1 AND fd 9 refers
# to the exact lock file inode (so an unrelated inherited fd 9 or forged env
# var cannot bypass locking).
deploy_lock_is_held() {
  [ "${DIGBY_DEPLOY_LOCK_HELD:-0}" = "1" ] || return 1
  local f fd_ino file_ino
  f="$(deploy_lock_file)"
  [ -e "$f" ] || return 1
  if [ -e /proc/self/fd/9 ]; then
    fd_ino="$(stat -L -c '%d:%i' /proc/self/fd/9 2>/dev/null || true)"
    file_ino="$(stat -L -c '%d:%i' "$f" 2>/dev/null || true)"
  elif [ -e /dev/fd/9 ]; then
    fd_ino="$(stat -L -f '%i' /dev/fd/9 2>/dev/null || true)"
    file_ino="$(stat -L -f '%i' "$f" 2>/dev/null || true)"
  else
    return 1
  fi
  [ -n "$fd_ino" ] && [ "$fd_ino" = "$file_ino" ]
}

# deploy_lock_release — explicit release (process exit also releases).
deploy_lock_release() { exec 9>&- 2>/dev/null || true; }

# deploy_stack_sweep — remove compose's cross-project replace corpses.
# When two compose projects fight over the same container_name, docker's
# replace renames the loser to `^<12-hex-id>_digby-<service>` and the losing
# container is left in Created, never started. The NEXT recreate then hits
# "Error when allocating new name: Conflict" and wedges (2026-11-23). These
# corpses hold no state (they never ran) — filtering to status=created AND
# compose-managed containers (`label=com.docker.compose.service`) ensures
# running/restarting or non-compose containers are never touched, and running
# under the lock ensures no cooperating replace is mid-flight.
deploy_stack_sweep() {
  docker ps -a --filter status=created --filter label=com.docker.compose.service --format '{{.Names}}' 2>/dev/null \
    | grep -E '^[0-9a-f]{12}_digby-' \
    | xargs -r docker rm -- >/dev/null 2>&1 || true
}
