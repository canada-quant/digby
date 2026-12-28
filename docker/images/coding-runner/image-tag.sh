#!/bin/sh
# Prints the production tag of the coding-runner image built from the Dockerfile
# next to this script: node<NODE_VERSION>-r<DIGBY_RUNNER_REVISION>.
# The CI job (.github/workflows/coding-runner-image.yml) tags with it, and
# backend/src/modules/digby/coding/container.service.ts DIGBY_CODING_RUNNER_IMAGE
# must name the same tag (pinned by coding/runner-image.test.ts).
set -eu
f="$(dirname "$0")/Dockerfile"
node=$(sed -n 's/^ARG NODE_VERSION=//p' "$f")
rev=$(sed -n 's/^ARG DIGBY_RUNNER_REVISION=//p' "$f")
[ -n "$node" ] && [ -n "$rev" ] || { echo "image-tag.sh: NODE_VERSION / DIGBY_RUNNER_REVISION not found in $f" >&2; exit 1; }
echo "node${node}-r${rev}"
