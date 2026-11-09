#!/usr/bin/env bash
# rollback.sh — return an air-gapped install to a PREVIOUS bundle.
#
# This is deliberately a thin dispatcher, not a second implementation. Upgrade
# and rollback are the same operation in opposite directions: load the target
# bundle's images (already present — docker load is additive, so a rollback after
# an upgrade needs no transfer) and switch the compose file. A separate
# implementation would drift from upgrade.sh, and the half that drifts is the one
# nobody exercises until an incident.
#
# THE HONEST LIMIT: this restores the APPLICATION, not the SCHEMA.
#   Prisma migrations are forward-only — the repository states it plainly
#   ("ROLLBACK: there is none, by design"). Rolling back across a migration the
#   older code cannot read WILL break the app. The only data-level restore is a
#   pre-upgrade dump, and restoring it loses every write made after it was taken.
#
# USAGE   ./rollback.sh <previous-bundle-dir>
set -euo pipefail
HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
AIRGAP_MODE=rollback exec "$HERE/upgrade.sh" "$@"