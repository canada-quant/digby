#!/usr/bin/env bash
# selfhost-secret-custody.test.sh — pins WHERE each self-host secret is read from,
# so provisioning steps cannot quietly point at a store nothing reads (todo 63514e72).
#
# WHY THIS EXISTS
#   SUPPORT_RUNBOOK §8.5 is the paste-ready instruction an owner follows to provision
#   the self-host secret custody. It used to say, in one numbered step:
#
#       "Create the parameters: /digby/selfhost/update-deploy-key as a SecureString
#        ..., plus AUDIT_SINK_SECRET_KEY and the licence public key where those are wanted."
#
#   That is a SILENT NO-OP for the last two. They are read from process env
#   (`audit-sink.service.ts` -> AUDIT_SINK_SECRET_KEY; `resolveLicencePublicKeyKeyPem`
#   -> DIGBY_LICENCE_PUBLIC_KEY) and the backend has ZERO SSM SDK call sites. An
#   operator following the step would create SSM parameters, see them in the console,
#   believe the feature provisioned, and have a box where audit-sink sealing still
#   has no key. Nothing errors: the env stays blank, and blank means "not configured".
#
#   The same audit found the third identity missing entirely: §8.3a fetches
#   /digby/selfhost/update-deploy-key at BOOT as the box's INSTANCE ROLE, not as
#   `digby-selfhost-deployer`. The runbook named that only in passing, and the boot
#   unit fails soft (ExecStart=-..., exit 0) — so a missing instance-role grant
#   leaves a box that boots, looks healthy, and silently stops updating.
#
# FULLY STATIC: reads committed files, no AWS, no network, no credentials.
set -u

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
RUNBOOK="$ROOT/docs/SUPPORT_RUNBOOK.md"
BACKEND_SRC="$ROOT/backend/src"
PROD_COMPOSE="$ROOT/docker-compose.prod.yml"
SELFHOST_COMPOSE="$ROOT/docker-compose.selfhost.yml"
BOOTSTRAP="$ROOT/scripts/selfhost/bootstrap-update-key.sh"

ENV_ONLY_KEYS='AUDIT_SINK_SECRET_KEY|DIGBY_LICENCE_PUBLIC_KEY'

fails=0
ok()  { printf 'ok   %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# ── preconditions ────────────────────────────────────────────────────────────
for f in "$RUNBOOK" "$PROD_COMPOSE" "$SELFHOST_COMPOSE" "$BOOTSTRAP"; do
  [ -f "$f" ] || { bad "missing $f"; echo "RESULT: FAIL ($fails)"; exit 1; }
done
[ -d "$BACKEND_SRC" ] && ok "runbook, both compose files, bootstrap script and backend/src present" \
  || { bad "missing backend/src"; echo "RESULT: FAIL ($fails)"; exit 1; }

# ── 1. The factual premise: the backend reads NO SSM parameters ──────────────
# If this ever becomes non-zero, the custody text must be RE-DERIVED (maybe those
# keys genuinely moved to SSM) rather than silently kept. Fail loudly so a human
# revisits instead of the doc quietly going stale.
SSM_READS=$(grep -rE 'SSMClient|GetParameterCommand|GetParametersByPathCommand' \
              "$BACKEND_SRC" --include='*.ts' 2>/dev/null | wc -l | tr -d ' ')
if [ "$SSM_READS" -eq 0 ]; then
  ok "backend has no SSM SDK reads (0) — env-only custody is the correct shape"
else
  bad "backend now has $SSM_READS SSM SDK call site(s) — §8.5 custody text must be re-derived, not assumed"
fi

# ── 2. The env-only keys are consumed from process.env (not from a parameter) ─
for key in AUDIT_SINK_SECRET_KEY DIGBY_LICENCE_PUBLIC_KEY; do
  if grep -rq "process\.env\.$key\|'$key'\|\"$key\"" "$BACKEND_SRC" --include='*.ts' 2>/dev/null; then
    ok "$key is read by the backend"
  else
    bad "$key is not read anywhere in backend/src — did it move? custody text would be stale"
  fi
done

# ── 3. Both compose files forward each key on BOTH services ──────────────────
# There is no `env_file:` in either file, so an unlisted variable reaches NO
# container. Backend and worker each carry a VERBATIM allowlist; drift between the
# two halves is the half-wired bug class that shipped twice.
for compose in "$PROD_COMPOSE" "$SELFHOST_COMPOSE"; do
  name=$(basename "$compose")
  for key in AUDIT_SINK_SECRET_KEY DIGBY_LICENCE_PUBLIC_KEY; do
    n=$(grep -cE "^[[:space:]]*-[[:space:]]*$key=" "$compose" 2>/dev/null || true)
    if [ "${n:-0}" -ge 2 ]; then
      ok "$name forwards $key on both services ($n entries)"
    else
      bad "$name forwards $key ${n:-0} time(s) — expected >=2 (backend + worker); an unlisted var reaches no container"
    fi
  done
done

# ── 4. The runbook states the negation (this is the fix, pinned) ─────────────
if grep -qF 'do NOT go in SSM' "$RUNBOOK"; then
  ok "runbook states env-only keys do NOT go in SSM"
else
  bad "runbook lost the 'do NOT go in SSM' statement — the silent no-op instruction can return"
fi

# ── 5. The runbook names the box's INSTANCE ROLE as a third identity ─────────
if grep -qF "box's instance role" "$RUNBOOK" && grep -qi 'third.*identity\|not optional' "$RUNBOOK"; then
  ok "runbook names the instance-role read grant as a required third identity"
else
  bad "runbook no longer requires the instance-role ssm:GetParameter grant — box would boot soft and never update"
fi

# ── 6. bootstrap-update-key.sh really does read as the instance role ─────────
if grep -qi 'instance role' "$BOOTSTRAP"; then
  ok "bootstrap-update-key.sh documents reading the parameter as the instance role"
else
  bad "bootstrap-update-key.sh no longer describes the instance-role read — §8.3a premise changed"
fi

# ── 7. Negative self-checks: the matchers must be able to FAIL ───────────────
# A guard that cannot fail is decoration. Prove the compose-forward matcher
# rejects a comment-only mention and accepts a real allowlist entry.
if printf '      #   AUDIT_SINK_SECRET_KEY   comment only\n' \
     | grep -qE "^[[:space:]]*-[[:space:]]*AUDIT_SINK_SECRET_KEY="; then
  bad "negative control: compose matcher accepted a COMMENT as a forward"
else
  ok "negative control: compose matcher ignores comment-only mentions"
fi
if printf '      - AUDIT_SINK_SECRET_KEY=${AUDIT_SINK_SECRET_KEY:-}\n' \
     | grep -qE "^[[:space:]]*-[[:space:]]*AUDIT_SINK_SECRET_KEY="; then
  ok "negative control: compose matcher accepts a real allowlist entry"
else
  bad "negative control: compose matcher rejected a real allowlist entry"
fi

echo
if [ "$fails" -eq 0 ]; then
  echo "RESULT: PASS (self-host secret custody matches where each value is actually read)"
  exit 0
fi
echo "RESULT: FAIL ($fails)"
exit 1