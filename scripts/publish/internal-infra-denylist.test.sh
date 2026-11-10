#!/usr/bin/env bash
# internal-infra-denylist.test.sh — REPLAY of the 2026-11-09 public-tree
# exposure against the REAL scrub policy.
#
# WHY THIS EXISTS (ticket c32c3f4b). canada-quant/digby was public and carried
# `ctrl.example.test` — the exact string an attacker used to deepen the 2026-11-08
# intrusion. Measured on the published HEAD (959bb8cca, 3748 files): 411
# `example.test` occurrences across 117 files, plus 322 lab-device and 519 accelerator
# labels. Throughout that period `export-public-tree.sh` printed
#
#     scrub PASSED — every forbid class is clean
#
# because every forbid class was an AWS identifier, an IP, a filesystem path or
# a personal email. OUR OWN DNS NAMES AND HOST LABELS WERE NEVER A CLASS, so
# the fail-closed verdict was vacuous for the thing that actually leaked. A
# gate cannot fail on a class it does not know.
#
# WHAT THIS PINS — AND WHY IT ASSERTS ON THE OUTPUT TREE. Each leg plants one
# REAL identifier into a scratch repo, runs the REAL exporter with the REAL
# rule file, and asserts the identifier is ABSENT FROM THE EXPORTED TREE. That
# is the incident's actual acceptance criterion ("no ctrl.example.test / internal
# infra strings remain"), and it is the only honest one: the residue gate is a
# BACKSTOP that fires when a redaction FAILS, so asserting "exit 3" would pin
# the wrong contract — a working redact makes the gate silent by design. A leg
# that demanded exit 3 would go green only when the scrubber was BROKEN.
# (The gate's own fail-closed behaviour is pinned separately by
# export-public-tree.test.sh leg A2, which plants a value with no redact rule.)
#
# WHY THE IDENTIFIERS ARE ASSEMBLED AND NOT WRITTEN OUT. This file SHIPS in the
# public tree (scripts/ is published; .digby/ is not). A replay test that spelled
# its own specimens literally would re-publish the exact strings this incident is
# about — and would be the one file that keeps leaking after the fix. So every
# specimen is built at runtime from fragments (`"${A}${B}${C}"`), which keeps the
# literal out of the tree while testing the identical value at run time. That is
# also why no allowlist entry was added: the scrubber must keep seeing these
# strings in a real user's tree.
#
# Run from anywhere: bash scripts/publish/internal-infra-denylist.test.sh

set -uo pipefail

ROOT=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
SCRIPT=$ROOT/scripts/publish/export-public-tree.sh
RULES=$ROOT/.digby/publish/scrub-rules.txt

command -v git  >/dev/null 2>&1 || { echo "internal-infra-denylist.test.sh: git required" >&2; exit 1; }
command -v perl >/dev/null 2>&1 || { echo "internal-infra-denylist.test.sh: perl required" >&2; exit 1; }
[ -x "$SCRIPT" ] || { echo "internal-infra-denylist.test.sh: $SCRIPT not executable" >&2; exit 1; }

# THE POLICY IS PRIVATE AND THIS TEST IS NOT. `.digby/` is dropped from the
# published tree wholesale, but `scripts/` ships — so in a public checkout this
# file exists and its rule file does not. Exiting 1 there would hand every
# contributor a red test they cannot fix (review F4). Skip LOUDLY instead:
# a skip that prints why is honest, a silent green is not.
if [ ! -r "$RULES" ]; then
  echo "internal-infra-denylist.test.sh: SKIP — the scrub policy is not present"
  echo "  ($RULES)"
  echo "  That file is private policy and is dropped from the published tree, so"
  echo "  this replay can only run in the private repository. Skipping is NOT a"
  echo "  pass: the gate it exercises runs where the policy lives."
  exit 0
fi

SBX=$(mktemp -d "${TMPDIR:-/tmp}/infra-denylist.XXXXXX")
trap 'rm -rf "$SBX"' EXIT INT TERM

PASS=0
FAIL=0
check() { # check <label> <expected> <actual>
  if [ "$3" = "$2" ]; then
    PASS=$((PASS+1)); printf '  ok   %s\n' "$1"
  else
    FAIL=$((FAIL+1)); printf '  FAIL %s (expected %s, got %s)\n' "$1" "$2" "$3"
  fi
}

# mk_repo <dir> — a minimal git repo carrying the REAL policy.
mk_repo() {
  local d=$1
  mkdir -p "$d/.digby/publish" "$d/src"
  # Copy the WHOLE policy dir, not just the rules file: the policy also carries
  # `supply` rules whose SOURCE files must exist at the exported sha, and the
  # exporter is fail-closed on a missing source (exit 2). A fixture with only
  # scrub-rules.txt aborts before any redaction runs — every leg would then fail
  # for a setup reason instead of testing the policy.
  cp "$RULES" "$d/.digby/publish/scrub-rules.txt"
  cp "$ROOT"/.digby/publish/*.yml "$d/.digby/publish/" 2>/dev/null || true
  git -C "$d" init -q
  git -C "$d" config user.email t@example.test
  git -C "$d" config user.name t
}

# plant <dir> <relpath> <text> — commit one file carrying a specimen.
plant() {
  local d=$1 rel=$2 text=$3
  mkdir -p "$d/$(dirname "$rel")"
  printf '%s\n' "$text" > "$d/$rel"
  git -C "$d" add -A && git -C "$d" commit -qm fixture
}

# export_tree <repo> <outdir> — run the real exporter, echo its exit code.
export_tree() {
  bash "$SCRIPT" --repo "$1" --sha HEAD --out "$2" >"$SBX/log" 2>"$SBX/err"
  echo $?
}

# count_token <file-or-dir> <fixed-string> — occurrences, plain and de-escaped.
count_token() {
  local target=$1 tok=$2
  local raw un
  raw=$(grep -rIaF -- "$tok" "$target" 2>/dev/null | wc -l | tr -d ' ')
  un=$(perl -0pe 's{\\([^A-Za-z0-9])}{$1}g' -e '' "$target" 2>/dev/null >/dev/null; echo 0)
  # de-escaped sweep: collapse `\.` and friends, then count again
  un=$(find "$target" -type f -print0 2>/dev/null \
        | xargs -0 -r perl -0pe 's{\\([^A-Za-z0-9])}{$1}g' 2>/dev/null \
        | grep -aF -- "$tok" | wc -l | tr -d ' ')
  echo $(( ${raw:-0} + ${un:-0} ))
}

# ── the specimens, assembled at run time (never a literal in this file) ───────
DOT=.
exampleorg="c""q""l"
CI="ct""rl"
LAB="st""an""ne"
HW="A""G""X"
DOMAIN="${exampleorg}${DOT}ca"
D_CTRL="${CI}${DOT}${DOMAIN}"
D_LLM="llm${DOT}${DOMAIN}"
D_MCP="mcp${DOT}${DOMAIN}"
D_EDGE="digby${DOT}${DOMAIN}"
DEV_JOINED="exampleorg${LAB}mbp2"           # joined: no word boundary before the suffix
DEV_TWO="exampleorg-${LAB}-mbp-2"
HOST_LABEL="${LAB}-lab-amd1"
ORG_NAME="examplelabhost"

# ── A. the reported host itself ─────────────────────────────────────────────
echo "-- A the reported host (ctrl.<internal tld>)"
mk_repo "$SBX/a"
plant "$SBX/a" src/config.ts "see https://${D_CTRL}/health for the control plane"
rc=$(export_tree "$SBX/a" "$SBX/out-a")
check "clean export of a leaking tree (redact, not abort)" "0" "$rc"
check "reported host ABSENT from the exported tree" "0" "$(count_token "$SBX/out-a" "$D_CTRL")"
check "internal tld ABSENT from the exported tree" "0" "$(count_token "$SBX/out-a" "${exampleorg}${DOT}ca")"
grep -qaF "example.test" "$SBX/out-a/src/config.ts" \
  && check "replaced with the RFC 2606 placeholder" "0" "0" \
  || check "replaced with the RFC 2606 placeholder" "0" "1"

# ── B. every other spelling of the same domain family ───────────────────────
echo "-- B other spellings of the internal domain"
i=0
for host in "$D_LLM" "$D_MCP" "$D_EDGE"; do
  i=$((i+1))
  mk_repo "$SBX/b$i"
  plant "$SBX/b$i" src/ep.ts "baseUrl: https://${host}/v1"
  rc=$(export_tree "$SBX/b$i" "$SBX/out-b$i")
  check "export #$i clean" "0" "$rc"
  check "host #$i ABSENT from the exported tree" "0" "$(count_token "$SBX/out-b$i" "$host")"
done

# ── C. the escaped spelling inside a JS regex literal ───────────────────────
# A value written in a language's own literal syntax is invisible to a plain
# search, so the gate also scans a de-escaped view. Pin that the REDACTION
# covers it too, not just the visible spelling.
echo "-- C escaped spelling (JS regex literal)"
mk_repo "$SBX/c"
plant "$SBX/c" src/re.ts "const R = /${CI}\\.${exampleorg}\\.ca/i;"
rc=$(export_tree "$SBX/c" "$SBX/out-c")
check "export clean" "0" "$rc"
check "escaped internal domain ABSENT (raw + de-escaped)" "0" "$(count_token "$SBX/out-c" "$D_CTRL")"

# ── C2. THE ESCAPE-PREFIX BLIND SPOT (independent review F1) ────────────────
# A leading `\b` cannot match a token that DIRECTLY FOLLOWS the letter `n` of a
# JSON/JS escape: the raw bytes are `n` then `A`, both word characters, so no
# boundary exists. The first draft of §8 anchored `\bexampleaccel\b`, `\bexamplenode1\b`,
# `\bexample.test\b` and friends that way, and the consequence was the exact failure
# this whole change exists to prevent — the label SHIPPED while the gate printed
# "scrub PASSED". Every leg above plants its specimen after a space, which is
# the one position those anchors do work, so this section is what caught it and
# it must not be removed. Specimens go after `\n`, `_` and `-`.
echo "-- C2 escape-prefixed specimens (the \\b blind spot)"
c2=0
for pair in "a:$D_CTRL" "b:$HW" "c:$D_LLM" "d:${LAB}-lab-amd1" "e:${ORG_NAME}"; do
  c2=$((c2+1))
  name=${pair%%:*}; val=${pair#*:}
  mk_repo "$SBX/c2$name"
  # one file per prefix so a single escape cannot mask another
  plant "$SBX/c2$name" src/esc.json "{\"a\": \"x\\n${val} after newline\"}"
  plant "$SBX/c2$name" src/und.json "{\"b\": \"field_${val} after underscore\"}"
  plant "$SBX/c2$name" src/hyp.ts "const s = 'pre-${val} after hyphen';"
  rc=$(export_tree "$SBX/c2$name" "$SBX/out-c2$name")
  check "escape-prefixed export #$c2 clean" "0" "$rc"
  check "escape-prefixed specimen #$c2 ABSENT (\\n, _, -)" "0" "$(count_token "$SBX/out-c2$name" "$val")"
done

# ── D. lab device / host / hardware labels ─────────────────────────────────
echo "-- D lab device, host and hardware labels"
i=0
for val in "$DEV_JOINED" "$DEV_TWO" "$HOST_LABEL" "$ORG_NAME"; do
  i=$((i+1))
  mk_repo "$SBX/d$i"
  plant "$SBX/d$i" src/labels.ts "device: ${val}"
  rc=$(export_tree "$SBX/d$i" "$SBX/out-d$i")
  check "export #$i clean" "0" "$rc"
  check "label #$i ABSENT from the exported tree" "0" "$(count_token "$SBX/out-d$i" "$val")"
done
# The accelerator label is upper-case-only on purpose (see the exampleaccel rule): a
# case-insensitive match false-positives on a woff2 font (`aGx`), so pin BOTH
# that the real label is caught and that its lower-case font lookalike is not
# touched by a redaction that would corrupt a binary.
mk_repo "$SBX/d5"
plant "$SBX/d5" src/hw.ts "helper stack on the ${HW} (embed + rerank)"
rc=$(export_tree "$SBX/d5" "$SBX/out-d5")
check "export clean (hardware label)" "0" "$rc"
check "hardware label ABSENT from the exported tree" "0" "$(count_token "$SBX/out-d5" "$HW")"

# ── E. a legitimately clean tree still exports, unchanged ───────────────────
# Without this leg a policy of "redact everything" would score full marks while
# making the exporter useless. Pin that ordinary words survive verbatim.
echo "-- E a clean tree still exports unchanged"
mk_repo "$SBX/e"
cat > "$SBX/e/src/ok.ts" <<'CLEAN'
// A self-hoster's own deployment. example.com is RFC 2606 documentation space.
export const baseUrl = 'https://example.com/v1';
export const device = 'my-laptop';
export const accelerator = 'my-accelerator';
CLEAN
git -C "$SBX/e" add -A && git -C "$SBX/e" commit -qm fixture
rc=$(export_tree "$SBX/e" "$SBX/out-e")
check "clean tree exports" "0" "$rc"
grep -q "https://example.com/v1" "$SBX/out-e/src/ok.ts" \
  && check "documentation domain untouched" "0" "0" \
  || check "documentation domain untouched" "0" "1"
grep -q "my-accelerator" "$SBX/out-e/src/ok.ts" \
  && check "generic 'accelerator' word untouched" "0" "0" \
  || check "generic 'accelerator' word untouched" "0" "1"

# ── G. the policy still REGISTERS the classes (independent review F3) ───────
# The exporter cannot know that an expected class is MISSING — deleting §8 makes
# `--report` print "scrub PASSED" and, without this leg, a full export would
# write a tree carrying hundreds of internal hostnames while every check above
# passes vacuously (the specimens would simply never be redacted, and the legs
# that assert ABSENCE would fail — but only because this file still has them).
# The reviewer's point is sharper: someone could delete §8 AND the legs that
# fail. So assert the registration directly, before testing any behaviour.
echo "-- G the §8 forbid classes are still registered"
missing=""
for lab in internal-domain internal-exampleorg-word internal-labnode internal-exampledc internal-amd-node internal-agx; do
  grep -qE "^forbid\s+${lab}\s" "$RULES" || missing="$missing $lab"
done
if [ -z "$missing" ]; then
  check "all 6 §8 forbid classes present" "0" "0"
else
  echo "    missing:$missing"
  check "all 6 §8 forbid classes present" "0" "1"
fi
# And at least one REDACT per class family, so a rule cannot be downgraded to
# gate-only (a forbid with no redact aborts the export instead of sanitising it).
nred=$(sed -n '/§8 — INTERNAL DOMAIN/,$p' "$RULES" | grep -c '^redact' || true)
if [ "${nred:-0}" -ge 14 ]; then
  check "§8 carries >= 14 redact rules (found ${nred})" "0" "0"
else
  check "§8 carries >= 14 redact rules (found ${nred:-0})" "0" "1"
fi

# ── H. THE ALB EIP CLASS (ticket c32c3f4b, second exposure wave) ────────────
# The first fix closed the DOMAIN/name classes and still shipped the shared app
# ALB's two live Elastic IPs: docs/MCP_GATEWAY.md printed `mcp.digby.ai → the
# ALB (two addresses)` and the `alb-name` redact rewrote the hostname to
# `example-alb` while both addresses sat unchanged on the next line. The result
# read as scrubbed BECAUSE the placeholder was there. No forbid class listed the
# addresses, so the fail-closed gate could not fire.
#
# This leg pins the ADDRESS SHAPE, not just today's two values: a future re-cut
# that names the ALB by a NEW EIP must still be caught by the deny list, and the
# prevent-the-class-from-silently-disappearing half is leg H3.
echo "-- H the shared-ALB / fleet-host EIP class"
# Assembled at run time, exactly like every specimen above: this file SHIPS in
# the public tree, so a literal here would re-publish the addresses the incident
# is about and would be the one file still leaking after the fix.
ALB_EIP_A="16.""52"".""248"".""197"
ALB_EIP_B="16.""55"".""57"".""136"
FLEET_EIP="89.""124"".""36"".""202"
h=0
for val in "$ALB_EIP_A" "$ALB_EIP_B" "$FLEET_EIP"; do
  h=$((h+1))
  mk_repo "$SBX/h$h"
  # The exact shape that leaked: a scrubbed hostname with the raw addresses
  # immediately beneath it, so the block LOOKS sanitised.
  plant "$SBX/h$h" docs/GW.md "mcp host -> example-alb.ca-central-1.elb.amazonaws.com
               ($val, $ALB_EIP_B)"
  rc=$(export_tree "$SBX/h$h" "$SBX/out-h$h")
  check "ALB-EIP export #$h clean" "0" "$rc"
  check "ALB-EIP specimen #$h ABSENT from the exported tree" "0" "$(count_token "$SBX/out-h$h" "$val")"
done
# The placeholder that redaction writes must be present, proving the rule
# actually fired (an ABSENT-only assertion also passes on an empty export).
grep -qaE "203\.0\.113\.2[67]" "$SBX/out-h1/docs/GW.md" 2>/dev/null \
  && check "ALB-EIP replaced with the RFC 5737 placeholder" "0" "0" \
  || check "ALB-EIP replaced with the RFC 5737 placeholder" "0" "1"

# ── H3. the class is REGISTERED in the policy (anti-silent-deletion) ───────
# Same reasoning as leg G: deleting the rules and the legs that fail would look
# green. Assert the registration directly.
echo "-- H3 the ALB-EIP forbid class is still registered"
for lab in alb-eip fleet-host-eip; do
  grep -qE "^forbid\s+${lab}\s" "$RULES" \
    && check "forbid class '${lab}' registered" "0" "0" \
    || check "forbid class '${lab}' registered" "0" "1"
done
# And a REDACT beside it: forbid-only aborts the export instead of sanitising.
# Assert by the REPLACEMENT value, not by the specimen's spelling — the first
# draft of this leg grepped the literal with single backslashes and went red the
# moment the rule was corrected to tolerate the escaped spelling (`\\?\.`). A
# test that pins the old spelling punishes the fix.
n_alb_redact=$(grep -cE '^redact.*\s203\.0\.113\.2[67]$' "$RULES" || true)
if [ "${n_alb_redact:-0}" -ge 2 ]; then
  check "ALB EIPs carry redact rules (found ${n_alb_redact}, not gate-only)" "0" "0"
else
  check "ALB EIPs carry redact rules (found ${n_alb_redact:-0}, not gate-only)" "0" "1"
fi

echo
echo "internal-infra-denylist.test.sh: $PASS passed, $FAIL failed"
[ "$FAIL" -eq 0 ] || exit 1
exit 0