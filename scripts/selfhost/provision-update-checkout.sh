#!/usr/bin/env bash
# provision-update-checkout.sh — make digby-selfhost-update.timer actually able to
# update a box whose tree was provisioned by rsync/copy rather than by `git clone`.
#
# ── WHY THIS EXISTS ────────────────────────────────────────────────────────────
# `scripts/selfhost/auto-update.sh` opens with `git fetch`, so it needs a real
# checkout. A DIGBY_REPO_DIR that is not a git repository makes the unit exit 128 on
# every fire — a timer that runs, reports failure, and updates nothing. This script
# turns such a directory into a checkout driven by a READ-ONLY deploy key, and fixes
# the two systemd-specific traps that make the unit fail even once `.git` exists
# (see "SYSTEMD TRAPS" below).
#
# ── TWO ROUTES, AND WHY THIS ONE ───────────────────────────────────────────────
# A box installed from `install.sh` tracks PUBLISHED IMAGE TAGS
# (docker-compose.selfhost.published.yml) and needs none of this. A box provisioned
# from the PRIVATE source line cannot use published images: the published artifacts
# are built from the public tree, which lags the private line. Pointing such a box at
# published tags moves it BACKWARDS across a schema boundary. Check before choosing:
#
#   git -C "$DIGBY_IMAGE_TAG_SOURCE" ...   # or compare migration counts:
#   ls backend/prisma/migrations | wc -l    vs the published image's migration count
#
# If the counts differ, use THIS script (private source + deploy key).
#
# ── USAGE ──────────────────────────────────────────────────────────────────────
#   1. On the box: create the key and print ONLY the public half —
#        sudo ./provision-update-checkout.sh --keygen
#   2. Register that public key on the repo as a DEPLOY KEY with read-only access.
#   3. sudo DIGBY_REPO_DIR=/opt/digby-selfhost ./provision-update-checkout.sh
#
# Idempotent, and it never prints private key material.
#
# ── SYSTEMD TRAPS THIS SCRIPT WORKS AROUND (both measured 2026-11-08) ──────────
# 1. systemd gives a Type=oneshot service NO HOME (a `systemd-run` probe printed
#    HOME=[]). git then cannot find $HOME/.gitconfig and ssh cannot find
#    $HOME/.ssh/{config,known_hosts} or the key. Fix: Environment=HOME= in the unit.
# 2. When the checkout is owned by a DIFFERENT user than the unit runs as, git aborts
#    with "detected dubious ownership". `git config --global safe.directory` does NOT
#    help, because of trap 1 — it is written to a file git cannot locate. The entry
#    must be SYSTEM-wide (/etc/gitconfig). This script writes it there.
set -euo pipefail

REPO_DIR="${DIGBY_REPO_DIR:-/opt/digby}"
KEY="${DIGBY_DEPLOY_KEY:-/root/.ssh/digby-selfhost-deploy}"
REMOTE="${DIGBY_REMOTE:-}"
BRANCH="${DIGBY_BRANCH:-main}"

log() { echo "[provision-update $(date -u +%H:%M:%SZ)] $*"; }
die() { echo "ERROR: $*" >&2; exit 1; }

# ── --keygen: create the key, print the PUBLIC half only ──────────────────────
# NOTE: this runs BEFORE the DIGBY_REMOTE requirement below. `--keygen` only mints
# a keypair and must stay usable with no remote decided yet (the docs' step 1 calls
# it with no DIGBY_REMOTE). Its "register on $REMOTE" line is informational only.
if [ "${1:-}" = "--keygen" ]; then
  mkdir -p "$(dirname "$KEY")" && chmod 700 "$(dirname "$KEY")"
  if [ -f "$KEY" ]; then
    log "key already exists at $KEY — printing the public half"
  else
    ssh-keygen -t ed25519 -N '' -C "digby-selfhost-auto-update@$(hostname)" -f "$KEY" >/dev/null
    log "generated $KEY (private, mode 600 — never copied off this host)"
  fi
  chmod 600 "$KEY"
  echo
  echo "Register the following as a READ-ONLY deploy key on $REMOTE :"
  echo
  cat "$KEY.pub"
  echo
  exit 0
fi

# ── ISOLATION BOUNDARY (ticket c75b5f34 / todo 844d1c7d) ──────────────────────
# This script exists ONLY to point a self-hosted/Edge box at ITS OWN repo. It used
# to default DIGBY_REMOTE to the PRODUCTION repo, so the command the docs told an
# operator to run —
#     sudo DIGBY_REPO_DIR=/opt/digby ./provision-update-checkout.sh
# — silently provisioned the box to TRACK PRODUCTION: the exact coupling
# auto-update.sh now refuses at UPDATE time. Refusing only at update time is too
# late — by then the checkout exists and a deploy key has already been registered
# on the production repo. So the default is gone: DIGBY_REMOTE is REQUIRED.
# Deliberately placed AFTER --keygen (which needs no remote) and BEFORE any
# root/checkout/host-key work, so a misconfigured run fails on the real cause.
if [ -z "$REMOTE" ]; then
  die "DIGBY_REMOTE is required — this box must track ITS OWN fork, not production.
       There is deliberately no production default (ticket c75b5f34): a box
       provisioned onto production main would rebuild itself with every upstream
       merge, moving its schema with a repo you do not own.
       Pass your own repo, e.g.:
         sudo DIGBY_REMOTE=ssh://git@github.com/<org>/<fork>.git \\
              DIGBY_REPO_DIR=${REPO_DIR} $0"
fi

[ "$(id -u)" = "0" ] || die "run as root (the unit runs as root)"
[ -d "$REPO_DIR" ] || die "DIGBY_REPO_DIR=$REPO_DIR does not exist"
[ -f "$KEY" ] || die "no deploy key at $KEY — run '$0 --keygen' first, then register the public half"

# ── 1. Verify github.com's host key against GitHub's PUBLISHED fingerprints ───
# Never learn a host key blind: compare ssh-keyscan against api.github.com/meta
# before writing known_hosts.
log "verifying github.com SSH host key against api.github.com/meta"
meta=$(curl -fsS -m 25 https://api.github.com/meta) || die "could not reach api.github.com/meta"
# The published values are BARE base64; ssh-keygen -lf prints a "SHA256:" prefix.
# Compare the bare form on BOTH sides or a good host key is refused.
want_ed=$(printf '%s' "$meta" | sed -n 's/.*"SHA256_ED25519"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
want_rsa=$(printf '%s' "$meta" | sed -n 's/.*"SHA256_RSA"[[:space:]]*:[[:space:]]*"\([^"]*\)".*/\1/p')
[ -n "$want_ed" ] || die "could not read the published ED25519 fingerprint"

scanned=$(mktemp)
trap 'rm -f "$scanned"' EXIT
ssh-keyscan -T 20 -t rsa,ed25519 github.com >"$scanned" 2>/dev/null || true
[ -s "$scanned" ] || die "ssh-keyscan returned nothing for github.com"

got_ed=$(ssh-keygen -lf "$scanned" 2>/dev/null | awk '/ED25519/{print $2}' | sed 's/^SHA256://')
got_rsa=$(ssh-keygen -lf "$scanned" 2>/dev/null | awk '/RSA/{print $2}' | sed 's/^SHA256://')
[ "$got_ed" = "${want_ed#SHA256:}" ] || {
  log "published ed25519=${want_ed#SHA256:}"; log "scanned   ed25519=$got_ed"
  die "github.com ED25519 host key does NOT match GitHub's published fingerprint"
}
if [ -n "$want_rsa" ] && [ -n "$got_rsa" ] && [ "$got_rsa" != "${want_rsa#SHA256:}" ]; then
  die "github.com RSA host key does NOT match GitHub's published fingerprint"
fi
log "host key fingerprints match"

ssh_dir="$(dirname "$KEY")"
mkdir -p "$ssh_dir" && chmod 700 "$ssh_dir"
touch "$ssh_dir/known_hosts" && chmod 600 "$ssh_dir/known_hosts"
ssh-keygen -R github.com -f "$ssh_dir/known_hosts" >/dev/null 2>&1 || true
while IFS= read -r line; do
  case "$line" in \#*|'') continue;; esac
  grep -qxF "$line" "$ssh_dir/known_hosts" 2>/dev/null || printf '%s\n' "$line" >>"$ssh_dir/known_hosts"
done <"$scanned"
log "known_hosts pinned: $(grep -c github.com "$ssh_dir/known_hosts") entries"

# ── 2. ssh config so the deploy key is used for github.com and nothing else ──
cfg="$ssh_dir/config"
if [ ! -f "$cfg" ]; then
  printf 'Host github.com\n  HostName github.com\n  User git\n  IdentityFile %s\n  IdentitiesOnly yes\n  StrictHostKeyChecking yes\n' "$KEY" >"$cfg"
  chmod 600 "$cfg"; log "wrote $cfg"
elif ! grep -qF "$KEY" "$cfg"; then
  printf '\nHost github.com\n  HostName github.com\n  User git\n  IdentityFile %s\n  IdentitiesOnly yes\n  StrictHostKeyChecking yes\n' "$KEY" >>"$cfg"
  chmod 600 "$cfg"; log "appended a github.com block to $cfg"
else
  log "$cfg already references the deploy key"
fi

# ── 3. safe.directory SYSTEM-wide (trap 2 — --global is useless under systemd) ──
if ! git config --system --get-all safe.directory 2>/dev/null | grep -qxF "$REPO_DIR"; then
  git config --system --add safe.directory "$REPO_DIR"
  log "added $REPO_DIR to /etc/gitconfig safe.directory"
fi

# ── 4. Make the tree a checkout ───────────────────────────────────────────────
cd "$REPO_DIR"
if [ ! -d .git ]; then git init -q; log "git init in $REPO_DIR"; fi
if git remote get-url origin >/dev/null 2>&1; then
  [ "$(git remote get-url origin)" = "$REMOTE" ] \
    || die "origin already points at $(git remote get-url origin) — refusing to repoint"
else
  git remote add origin "$REMOTE"; log "origin -> $REMOTE"
fi

# Operator/runtime state is a property of THIS BOX, not of the source tree, so it goes
# in .git/info/exclude — not .gitignore. This matters: auto-update.sh REFUSES to run
# on a dirty tree, so a single untracked operator file makes every timer fire fail
# with "working tree has local changes" and nothing ever updates again.
mkdir -p .git/info
for pat in '.env' '.env.local' '.deploy-sha' '.admin-credentials' 'branding/'; do
  grep -qxF "$pat" .git/info/exclude 2>/dev/null || printf '%s\n' "$pat" >>.git/info/exclude
done
log "operator state excluded via .git/info/exclude"

log "fetching origin/$BRANCH over ssh"
GIT_TERMINAL_PROMPT=0 git fetch --prune origin "$BRANCH" >/dev/null 2>&1 \
  || die "git fetch failed — is the deploy key registered (read-only) and known_hosts pinned?"
git rev-parse --verify -q "origin/$BRANCH" >/dev/null || die "fetch produced no origin/$BRANCH"

if [ "$(git rev-parse HEAD 2>/dev/null || echo none)" != "$(git rev-parse "origin/$BRANCH")" ]; then
  # Adopt the tracked revision; the update service will fast-forward on its next fire.
  git reset --hard "origin/$BRANCH" >/dev/null
  log "checkout reset to $(git rev-parse --short HEAD)"
fi

echo
echo "=== RESULT ==="
echo "repo        : $REPO_DIR"
echo "remote      : $REMOTE"
echo "HEAD        : $(git rev-parse HEAD)"
echo "origin/$BRANCH: $(git rev-parse "origin/$BRANCH")"
dirty=$(git status --porcelain)
if [ -n "$dirty" ]; then
  echo "UNTRACKED/MODIFIED (must be empty or the updater will refuse):"
  printf '%s\n' "$dirty"
  exit 1
fi
echo "git status  : CLEAN (the updater's dirty-tree guard will pass)"
echo
echo "Next: ensure the unit has Environment=HOME= set (systemd oneshots get no HOME),"
echo "then: systemctl start digby-selfhost-update.service   # expect rc=0"
echo "Only after that: systemctl enable --now digby-selfhost-update.timer"