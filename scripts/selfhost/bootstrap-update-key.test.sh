#!/usr/bin/env bash
# bootstrap-update-key.test.sh — proves the re-image key bootstrap's custody
# contract (todo 63514e72, residual 3).
#
# WHY THIS EXISTS
#   `bootstrap-update-key.sh` fetches the read-only deploy key from an SSM
#   SecureString so a RE-IMAGED box can update itself again. Every property that
#   makes it safe is invisible in a passing run: the key is never echoed, the
#   file is never briefly world-readable, a broken key is removed rather than
#   left for provisioning to trip over, and a missing parameter must NOT fail the
#   boot. Those are exactly the behaviours that silently rot, so they are pinned
#   here with a PATH-shimmed `aws`/`ssh-keygen` and a temp KEY path.
#
# FULLY MOCKED, same idiom as install-fetch.test.sh and restore-drill.test.sh:
# no AWS, no root, no network.
#
#   * a missing parameter / denied role → exit 0 (fail-soft, box still boots)
#   * parameter present             → key installed 0600 in a 0700 dir
#   * the private key NEVER reaches stdout or stderr
#   * garbage in the parameter      → key REMOVED, exit 0 (not left broken)
#   * an existing usable key        → no fetch at all (idempotent)
#   * provisioning failure          → exit 1 (a real fault, not silent)
set -u

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SCRIPT=$ROOT/scripts/selfhost/bootstrap-update-key.sh

PASS=0; FAIL=0
ok()  { PASS=$((PASS+1)); printf '  ok: %s\n' "$1"; }
bad() { FAIL=$((FAIL+1)); printf '  FAIL: %s\n' "$1"; }

[ -f "$SCRIPT" ] || { echo "FATAL: no $SCRIPT"; exit 1; }

WORK=$(mktemp -d) || exit 1
trap 'rm -rf "$WORK"' EXIT
mkdir -p "$WORK/bin" "$WORK/ssh"

# A REAL ed25519 key for the happy path, generated locally so no fixture literal
# is committed (a private key in a repo, even a throwaway, is a secret-shaped
# string and gets flagged by every scanner — rightly).
ssh-keygen -t ed25519 -N '' -C 'bootstrap-test' -f "$WORK/ssh/real" >/dev/null 2>&1 \
  || { echo "FATAL: could not generate a test key"; exit 1; }
REAL_KEY_MATERIAL=$(cat "$WORK/ssh/real")

# ── aws shim: answers from SHIM_PARAM / SHIM_AWS_RC, counts invocations ───────
cat > "$WORK/bin/aws" <<'SHIM'
#!/usr/bin/env bash
n=0; [ -f "$SHIM_STATE/aws_calls" ] && n=$(cat "$SHIM_STATE/aws_calls")
echo $((n+1)) > "$SHIM_STATE/aws_calls"
if [ "${SHIM_AWS_RC:-0}" != "0" ]; then
  echo "An error occurred (ParameterNotFound)" >&2
  exit "${SHIM_AWS_RC}"
fi
[ -n "${SHIM_PARAM:-}" ] || { echo "None"; exit 0; }
printf '%s' "$SHIM_PARAM"
SHIM

# ── ssh-keygen shim: real `-y` validation is what makes "usable" honest ──────
# Delegating to the real binary is deliberate: a stub that always succeeded
# would make the "garbage parameter" leg pass vacuously.
cat > "$WORK/bin/ssh-keygen" <<SHIM
#!/usr/bin/env bash
exec /usr/bin/ssh-keygen "\$@"
SHIM
chmod +x "$WORK/bin/aws" "$WORK/bin/ssh-keygen"

run() { # run [extra env...] -- env vars are exported by the caller
  SHIM_STATE="$WORK" \
    DIGBY_DEPLOY_KEY="$WORK/ssh/target" \
    DIGBY_REPO_DIR="$WORK/repo" \
    DIGBY_SKIP_PROVISION="${DIGBY_SKIP_PROVISION:-1}" \
    PATH="$WORK/bin:$PATH" \
    bash "$SCRIPT" >"$WORK/out" 2>"$WORK/err"
  echo $?
}

reset() { rm -f "$WORK/ssh/target" "$WORK/ssh/target.pub" "$WORK/aws_calls"; }

# ── 1. missing parameter → fail-soft, boot not blocked ───────────────────────
reset
rc=$(SHIM_AWS_RC=254 run)
[ "$rc" = "0" ] && ok "missing/denied parameter exits 0 (boot is not blocked)" \
                || bad "missing parameter should exit 0, got $rc"
[ ! -f "$WORK/ssh/target" ] && ok "no key file created on a failed fetch" \
                            || bad "a key file was created despite the fetch failing"
grep -qi "does the instance role\|is it created" "$WORK/err" \
  && ok "the failure is LOUD on stderr (discoverable, not silent)" \
  || bad "missing-parameter cause was not explained on stderr"

# ── 2. happy path → installed 0600 in a 0700 dir, key never echoed ───────────
reset
rc=$(SHIM_PARAM="$REAL_KEY_MATERIAL" run)
[ "$rc" = "0" ] && ok "present parameter exits 0" || bad "happy path exit $rc"
if [ -f "$WORK/ssh/target" ]; then
  ok "key written"
  perm=$(stat -c '%a' "$WORK/ssh/target")
  [ "$perm" = "600" ] && ok "key is 0600 (got $perm)" || bad "key mode $perm, expected 600"
  dperm=$(stat -c '%a' "$WORK/ssh")
  [ "$dperm" = "700" ] && ok "key dir is 0700 (got $dperm)" || bad "dir mode $dperm, expected 700"
  cmp -s "$WORK/ssh/target" "$WORK/ssh/real" \
    && ok "installed key is byte-identical to the source" \
    || bad "installed key does not match the source material"
else
  bad "key not written on the happy path"
fi

# ── 3. THE CUSTODY ASSERT: the private half never reaches a log ─────────────
# Any base64 line from the key body is enough to detect a leak.
needle=$(printf '%s\n' "$REAL_KEY_MATERIAL" | awk 'NR==2' | cut -c1-40)
if [ -n "$needle" ] && grep -qF "$needle" "$WORK/out" "$WORK/err" 2>/dev/null; then
  bad "PRIVATE KEY MATERIAL APPEARED IN OUTPUT"
else
  ok "private key material never reaches stdout or stderr"
fi
grep -qE 'BEGIN (OPENSSH|RSA|EC) PRIVATE KEY' "$WORK/out" "$WORK/err" 2>/dev/null \
  && bad "a private-key PEM header was printed" \
  || ok "no private-key header was printed"
# `log()` writes to stdout and `soft()` to stderr, so the fingerprint may be on
# either — assert it appears in the combined output, which is the property that
# matters (the operator must be able to match it against the repo's key list).
grep -q "public fingerprint" "$WORK/out" "$WORK/err" 2>/dev/null \
  && ok "a PUBLIC fingerprint is logged (matchable, not reconstructable)" \
  || bad "no public fingerprint logged"

# ── 4. garbage parameter → key REMOVED, still fail-soft ─────────────────────
reset
rc=$(SHIM_PARAM="this-is-not-a-key" run)
[ "$rc" = "0" ] && ok "garbage parameter exits 0 (fail-soft)" || bad "garbage exit $rc"
[ ! -f "$WORK/ssh/target" ] \
  && ok "an unusable key is REMOVED, not left for provisioning to trip on" \
  || bad "a broken key was left in place — provisioning would accept its existence"

# ── 5. idempotent: an existing usable key means NO fetch ────────────────────
reset
cp "$WORK/ssh/real" "$WORK/ssh/target"; chmod 600 "$WORK/ssh/target"
cp "$WORK/ssh/real.pub" "$WORK/ssh/target.pub"
rc=$(SHIM_PARAM="$REAL_KEY_MATERIAL" run)
[ "$rc" = "0" ] && ok "re-run with a good key exits 0" || bad "idempotent exit $rc"
calls=$(cat "$WORK/aws_calls" 2>/dev/null || echo 0)
[ "$calls" = "0" ] && ok "no SSM call when the key already exists (idempotent)" \
                   || bad "expected 0 aws calls, got $calls"

# ── 6. provisioning failure is a REAL fault → exit 1, not silent ────────────
reset
mkdir -p "$WORK/fakebin.d" "$WORK/repo"
# Copy the script next to a stub provisioning script that fails, so the
# delegation path (and only it) is exercised. SHIM_PARAM MUST be set here: with
# no parameter the script correctly takes its fail-soft path and exits 0 before
# reaching provisioning, which would make this leg pass for the wrong reason.
cp "$SCRIPT" "$WORK/fakebin.d/bootstrap-update-key.sh"
printf '#!/usr/bin/env bash\nexit 1\n' > "$WORK/fakebin.d/provision-update-checkout.sh"
SHIM_STATE="$WORK" \
  SHIM_PARAM="$REAL_KEY_MATERIAL" \
  DIGBY_DEPLOY_KEY="$WORK/ssh/target" \
  DIGBY_REPO_DIR="$WORK/repo" \
  DIGBY_SKIP_PROVISION=0 \
  PATH="$WORK/bin:$PATH" \
  bash "$WORK/fakebin.d/bootstrap-update-key.sh" >"$WORK/out2" 2>"$WORK/err2"
rc=$?
[ "$rc" = "1" ] && ok "provisioning failure exits 1 (actionable, not swallowed)" \
                || bad "expected exit 1 on provisioning failure, got $rc"
[ -f "$WORK/ssh/target" ] \
  && ok "the key is LEFT in place on provisioning failure (retry needs no refetch)" \
  || bad "the key was removed on a provisioning failure"

echo
echo "bootstrap-update-key.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ]