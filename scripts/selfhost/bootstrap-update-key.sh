#!/usr/bin/env bash
# bootstrap-update-key.sh — restore the read-only deploy key on a RE-IMAGED box,
# then (re)apply the auto-update checkout provisioning.
#
# ── THE GAP THIS CLOSES (todo 63514e72, residual 3) ───────────────────────────
# `docs/SUPPORT_RUNBOOK.md` §8.3 stands up an unattended update path: a
# read-only deploy key at ~root/.ssh/digby-selfhost-deploy, its public half
# registered on the repo, a real checkout at $DIGBY_REPO_DIR, and a timer. It
# works — proven, `ExecMainStatus=0`, `22/22` after an unattended update.
#
# But the key is material ON THE BOX, and its public half is on the repo. Neither
# survives a re-image: a box rebuilt from an AMI comes up with no key, so
# provision-update-checkout.sh refuses ("no deploy key at …") and the timer goes
# back to exiting 128 on every fire. §8.3's own text says a re-imaged box "needs
# §8.3 re-applied" — i.e. an operator must remember, and the failure is silent
# until someone notices the box has stopped updating.
#
# This script is that re-application, automated, with the key kept OUT of the
# image and out of the repo: the private half lives as an SSM Parameter Store
# SecureString and is fetched at boot by the box's own instance role. That is
# the same custody shape scripts/deploy/sync-db-secret.sh already uses for the
# DB credential, so this adds no new secret-handling machinery.
#
# ── FAIL-SOFT ON PURPOSE, AND WHY THAT IS SAFE ───────────────────────────────
# If the parameter is missing, or the instance role lacks ssm:GetParameter, this
# logs and exits 0 WITHOUT failing the boot. A box that cannot fetch its update
# key is still a working product — its stack is already running from the image.
# Blocking boot over an update credential would trade a stale box for a DEAD
# one, which is a strictly worse failure. The absence is loud in the journal and
# §8.3's verification commands show it, so it is discoverable without being fatal.
#
# ── WHAT IS NEVER PRINTED ────────────────────────────────────────────────────
# The private key never reaches stdout/stderr, never goes in a git object, and
# the parameter value is passed straight to a 0600 file with the umask set first
# (a brief world-readable window on a freshly-mkdir'd root dir is exactly the
# race a naive `aws … > key` leaves open). Only a fingerprint of the PUBLIC half
# is logged, which is enough to match it against the repo's deploy key listing.
#
# ── ENV KNOBS (all optional) ─────────────────────────────────────────────────
#   DIGBY_UPDATE_KEY_PARAM   SSM SecureString name  (default /digby/selfhost/update-deploy-key)
#   AWS_REGION               region for the lookup   (default ca-central-1)
#   DIGBY_DEPLOY_KEY         destination path       (default /root/.ssh/digby-selfhost-deploy)
#   DIGBY_REPO_DIR           checkout path          (default /opt/digby)
#   DIGBY_SKIP_PROVISION=1   fetch the key only, do not re-run provisioning
#
# EXIT CODES
#   0  key present (fetched now, or already there) and provisioning ran/skipped
#   0  fail-soft: no parameter / no permission — boot must not be blocked
#   1  the key was fetched but provisioning FAILED (a real, actionable fault)
set -uo pipefail

KEY="${DIGBY_DEPLOY_KEY:-/root/.ssh/digby-selfhost-deploy}"
PARAM="${DIGBY_UPDATE_KEY_PARAM:-/digby/selfhost/update-deploy-key}"
AWS_REGION="${AWS_REGION:-ca-central-1}"
REPO_DIR="${DIGBY_REPO_DIR:-/opt/digby}"

log()  { printf '[bootstrap-update-key %s] %s\n' "$(date -u +%H:%M:%SZ)" "$*"; }
soft() { printf '[bootstrap-update-key %s] SKIP: %s\n' "$(date -u +%H:%M:%SZ)" "$*" >&2; }

key_usable() {
  [ -f "$KEY" ] || return 1
  # A zero-length or unparseable key is worse than a missing one: provisioning
  # would accept its existence and then fail at `git fetch` with a confusing
  # SSH error. Validate, and treat a broken key as absent so it is re-fetched.
  ssh-keygen -y -f "$KEY" >/dev/null 2>&1
}

if key_usable; then
  log "deploy key already present at $KEY"
else
  if ! command -v aws >/dev/null 2>&1; then
    soft "aws CLI not available — cannot fetch $PARAM (box boots; auto-update stays unprovisioned)"
    exit 0
  fi
  log "fetching $PARAM (region $AWS_REGION)"
  # No --with-decryption output is ever echoed. If the parameter is absent or the
  # role is unauthorised, aws exits non-zero and we fail soft.
  if ! key_material=$(aws ssm get-parameter \
        --region "$AWS_REGION" \
        --name "$PARAM" \
        --with-decryption \
        --query 'Parameter.Value' \
        --output text 2>/dev/null); then
    soft "cannot read $PARAM — is it created and does the instance role allow ssm:GetParameter? (box boots; auto-update stays unprovisioned)"
    exit 0
  fi
  if [ -z "${key_material:-}" ] || [ "${key_material}" = "None" ]; then
    soft "$PARAM is empty — nothing to install (box boots; auto-update stays unprovisioned)"
    exit 0
  fi

  key_dir="$(dirname "$KEY")"
  mkdir -p "$key_dir"
  chmod 700 "$key_dir"
  # umask BEFORE the redirect: the shell creates the file 0600 from the first
  # byte, so there is no window where it exists more permissively.
  ( umask 077; printf '%s\n' "$key_material" > "$KEY" )
  chmod 600 "$KEY"
  unset key_material

  if ! key_usable; then
    # Do not leave a broken key behind — provisioning would accept its presence.
    rm -f "$KEY"
    soft "$PARAM did not contain a usable private key (removed; auto-update stays unprovisioned)"
    exit 0
  fi
  # Log a PUBLIC fingerprint only — enough to match the repo's deploy-key list,
  # never enough to reconstruct the private half.
  #
  # NOTE: the public half is DERIVED from the private key rather than read from
  # "$KEY.pub". A key fetched from SSM arrives without its .pub — assuming one
  # exists is how this logged "n/a" instead of a usable fingerprint on the very
  # first real run.
  pub_fp=$(ssh-keygen -y -f "$KEY" 2>/dev/null | ssh-keygen -lf - 2>/dev/null | awk '{print $2}')
  log "installed deploy key (public fingerprint: ${pub_fp:-n/a})"
fi

if [ "${DIGBY_SKIP_PROVISION:-0}" = "1" ]; then
  log "DIGBY_SKIP_PROVISION=1 — key handled, not re-running provisioning"
  exit 0
fi

# Delegate the actual checkout work: this script's job is CUSTODY, not plumbing.
# Keeping the split means the provisioning logic (host-key verification against
# api.github.com/meta, the systemd traps, the safe.directory entry) has exactly
# one implementation, already exercised.
provision="$(dirname "$0")/provision-update-checkout.sh"
if [ ! -f "$provision" ]; then
  log "no provision-update-checkout.sh next to this script — key installed, provisioning skipped"
  exit 0
fi

log "running provision-update-checkout.sh for $REPO_DIR"
if DIGBY_REPO_DIR="$REPO_DIR" DIGBY_DEPLOY_KEY="$KEY" bash "$provision"; then
  log "provisioning complete"
  exit 0
fi
log "ERROR: provisioning failed — the key is installed, so this is a real fault (check repo deploy-key registration and known_hosts)"
exit 1