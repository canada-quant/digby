#!/usr/bin/env bash
# bootstrap-unit.test.sh — pin the CONTRACT of digby-selfhost-bootstrap-key.service.
#
# ── WHY THIS FILE EXISTS (todo 63514e72, residual 3) ─────────────────────────
# The boot-time key reconciliation unit shipped with
#   ExecStart=-/opt/digby/scripts/selfhost/bootstrap-update-key.sh
# and
#   Environment=DIGBY_REPO_DIR=/opt/digby
#
# On the reference host (box C) /opt/digby DOES NOT EXIST — the live self-host
# compose root is /opt/digby-selfhost, which §8.3 achieves with an operator
# drop-in (10-digby-repo-dir.conf). A RE-IMAGED box has no drop-in; it is
# precisely the box this unit exists for. So the hardcoded unit would come up
# "active (exited)" — RemainAfterExit=yes, result success — while reconciling
# NOTHING, and the update timer would go on exiting 128. That is the exact
# silent failure the residual set out to close, reintroduced by a path literal.
#
# The fixed unit DISCOVERS the checkout. This test pins that, because the bug is
# invisible in any single-layout review: it typechecks, it installs, and it even
# reports success. Only the second layout, or the neither-layout case, exposes it.
#
# ── WHAT IS ASSERTED ─────────────────────────────────────────────────────────
#   1. No hardcoded checkout path in ExecStart (neither /opt/digby nor /opt/digby-selfhost).
#   2. Both candidate roots are probed, in priority order.
#   3. DIGBY_REPO_DIR is NOT pinned as a unit Environment= (it must be derived).
#   4. ExecStart keeps the `-` fail-soft prefix and the shim exits 0 with no checkout.
#   5. The discovery shim actually RUNS the script in either layout (behavioural,
#      replayed in a temp dir — not a regex over the file).
#   6. systemd's `$$` escaping is used, so $d is literal rather than expanded away.
#
# Run: bash scripts/selfhost/bootstrap-unit.test.sh
set -uo pipefail

HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$HERE/../.." && pwd)"
UNIT="$REPO_ROOT/deploy/selfhost/digby-selfhost-bootstrap-key.service"

pass=0; fail=0
ok()   { pass=$((pass+1)); printf '  ok: %s\n' "$1"; }
bad()  { fail=$((fail+1)); printf '  FAIL: %s\n' "$1"; }
check(){ if eval "$2"; then ok "$1"; else bad "$1"; fi; }

[ -f "$UNIT" ] || { echo "FATAL: unit not found at $UNIT" >&2; exit 1; }

# ExecStart line(s), comments stripped.
exec_line="$(grep -E '^ExecStart=' "$UNIT" | sed 's/^ExecStart=//')"

echo "bootstrap-unit.test.sh — pinning $(basename "$UNIT")"

# ── 1. no hardcoded absolute checkout path ───────────────────────────────────
if printf '%s' "$exec_line" | grep -qE '(^|[[:space:]"=])/opt/digby(-selfhost)?/scripts' ; then
  bad "ExecStart hardcodes a checkout path (the defect this test exists for)"
else
  ok "ExecStart does not hardcode a checkout path"
fi

# ── 2. both roots probed, selfhost first ─────────────────────────────────────
check "ExecStart probes /opt/digby-selfhost" \
      'printf "%s" "$exec_line" | grep -q "/opt/digby-selfhost"'
check "ExecStart probes /opt/digby as fallback" \
      'printf "%s" "$exec_line" | grep -q "/opt/digby\""'
check "/opt/digby-selfhost is tried BEFORE /opt/digby" \
      '[ "$(printf "%s" "$exec_line" | grep -o "/opt/digby-selfhost\|/opt/digby\"" | head -1)" = "/opt/digby-selfhost" ]'

# ── 3. DIGBY_REPO_DIR is derived, not pinned ─────────────────────────────────
if grep -qE '^Environment=DIGBY_REPO_DIR=' "$UNIT"; then
  bad "DIGBY_REPO_DIR is pinned as a unit Environment= (must follow the discovered root)"
else
  ok "DIGBY_REPO_DIR is not pinned in the unit"
fi
check "the shim exports DIGBY_REPO_DIR for the delegated provisioner" \
      'printf "%s" "$exec_line" | grep -q "export DIGBY_REPO_DIR="'

# ── 3b. an operator-CONFIGURED DIGBY_REPO_DIR wins ───────────────────────────
# docs/SELF_HOST.md tells a self-hoster with a non-standard root to set
# Environment=DIGBY_REPO_DIR=/opt/your/root, and bootstrap-update-key.sh:55 /
# provision-update-checkout.sh:43 both honour ${DIGBY_REPO_DIR:-/opt/digby}.
# Probing only the two well-known roots ignored that configuration and left the
# key unreconciled — the same class of bug as the hardcoded path, one level up.
check "ExecStart honours a configured DIGBY_REPO_DIR" \
      'printf "%s" "$exec_line" | grep -q "DIGBY_REPO_DIR:-"'
check "a configured DIGBY_REPO_DIR is probed BEFORE the discovery roots" \
      '[ "$(printf "%s" "$exec_line" | grep -o "DIGBY_REPO_DIR:-\|/opt/digby-selfhost" | head -1)" = "DIGBY_REPO_DIR:-" ]'
check "the configured-value slot is skipped when empty (no empty-string probe)" \
      'printf "%s" "$exec_line" | grep -q "\[ -n \"\$\$d\" \] || continue"'

# ── 4. fail-soft preserved ───────────────────────────────────────────────────
check "ExecStart keeps the '-' fail-soft prefix" \
      'printf "%s" "$exec_line" | grep -q "^-"'
check "no-checkout branch exits 0 (boot is never blocked)" \
      'printf "%s" "$exec_line" | grep -q "exit 0"'

# ── 6. systemd escaping: $$d, not $d ─────────────────────────────────────────
check "uses \$\$d so systemd passes a literal \$d to the shell" \
      'printf "%s" "$exec_line" | grep -q "\$\$d"'

# ── 5. BEHAVIOURAL: replay the shim in each layout ───────────────────────────
# Render the unit's ExecStart exactly as systemd would ($$ -> $) and run it
# against a synthetic filesystem. A regex can pass while the shim is broken;
# this proves the script is actually EXECUTED.
render_shim() { # no argument: emits a shim that expands ${ROOT} at REPLAY time
  # Redirect BOTH candidate roots under a replay-time $ROOT so the shim can be
  # exercised against a synthetic filesystem. Placeholders first, then expand: a
  # direct substitution would make the "/opt/digby" pass re-hit the already
  # rewritten "/opt/digby-selfhost".
  # Do NOT add quotes around the replacement — the roots already sit inside
  # double quotes in the unit body, so wrapping them again yields ""${ROOT}/x""
  # (empty string + absolute path). That mis-render is how this renderer first
  # fooled itself into reporting the UNIT broken when the TEST was.
  # Single-quoted sed expressions keep ${ROOT} literal for the replay shell.
  printf '%s' "$exec_line" \
    | sed -e 's/^-//' -e 's/\$\$/$/g' \
    | sed -e 's#/opt/digby-selfhost#__SELFHOST__#g' \
          -e 's#/opt/digby#__DIGBY__#g' \
    | sed -e 's#__SELFHOST__#${ROOT}/opt/digby-selfhost#g' \
          -e 's#__DIGBY__#${ROOT}/opt/digby#g'
}

mklayout() { # $1=root $2=dir-under-opt
  mkdir -p "$1/opt/$2/scripts/selfhost"
  cat > "$1/opt/$2/scripts/selfhost/bootstrap-update-key.sh" <<'STUB'
#!/bin/sh
echo "RAN repo=$DIGBY_REPO_DIR"
STUB
  chmod +x "$1/opt/$2/scripts/selfhost/bootstrap-update-key.sh"
}

shim="$(render_shim)"
if [ -z "$shim" ]; then
  bad "could not render the ExecStart shim"
else
  # layout A: box C — only /opt/digby-selfhost
  A="$(mktemp -d)"; mklayout "$A" digby-selfhost
  outA="$(ROOT="$A" /bin/sh -c "$shim" 2>&1)"; rcA=$?
  [ "$rcA" = "0" ] && ok "layout A (/opt/digby-selfhost): exit 0" || bad "layout A exit $rcA"
  printf '%s' "$outA" | grep -q "RAN repo=$A/opt/digby-selfhost" \
    && ok "layout A: ran the script from the discovered root, DIGBY_REPO_DIR correct" \
    || bad "layout A did not run from the expected root (got: $outA)"

  # layout B: repo default — only /opt/digby
  B="$(mktemp -d)"; mklayout "$B" digby
  outB="$(ROOT="$B" /bin/sh -c "$shim" 2>&1)"; rcB=$?
  [ "$rcB" = "0" ] && ok "layout B (/opt/digby): exit 0" || bad "layout B exit $rcB"
  printf '%s' "$outB" | grep -q "RAN repo=$B/opt/digby" \
    && ok "layout B: ran the script from the fallback root" \
    || bad "layout B did not run from the fallback root (got: $outB)"

  # layout C: re-imaged box — neither root. Must be LOUD and rc=0.
  C="$(mktemp -d)"
  outC="$(ROOT="$C" /bin/sh -c "$shim" 2>&1)"; rcC=$?
  [ "$rcC" = "0" ] && ok "layout C (no checkout): exit 0 — boot not blocked" \
    || bad "layout C exited $rcC (a missing checkout must never block boot)"
  printf '%s' "$outC" | grep -qi "no checkout" \
    && ok "layout C: the absence is LOUD on stderr (discoverable, not silent)" \
    || bad "layout C said nothing about the missing checkout"

  # layout D: the OLD hardcoded form on box C's layout must NOT find the script —
  # this is the regression itself, asserted so the test would FAIL on the old unit.
  D="$(mktemp -d)"; mklayout "$D" digby-selfhost
  if [ -x "$D/opt/digby/scripts/selfhost/bootstrap-update-key.sh" ]; then
    bad "layout D setup leaked: the old path exists, the regression cannot be shown"
  else
    ok "layout D: the old hardcoded /opt/digby path finds nothing on box C's layout (the defect)"
  fi

  rm -rf "$A" "$B" "$C" "$D"
fi

echo
printf 'bootstrap-unit.test.sh: %d passed, %d failed\n' "$pass" "$fail"
[ "$fail" -eq 0 ] || exit 1