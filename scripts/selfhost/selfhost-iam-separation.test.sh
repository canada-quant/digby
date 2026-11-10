#!/usr/bin/env bash
# selfhost-iam-separation.test.sh — proves the SELF-HOST deployer identity and the
# CLOUD operator identity stay separated (todo 63514e72).
#
# WHY THIS EXISTS
#   `/digby/selfhost/update-deploy-key` holds the private half of the self-host
#   read-only deploy key. The point of a DEDICATED principal is that the identity
#   which can read that key is NOT the identity that can also reboot production,
#   start backups, reach RDS or authorise IAM. That separation is invisible in a
#   passing run and erodes by a one-line edit to any of the policy files, so it is
#   pinned mechanically here.
#
#   The failure this blocks is concrete and was hit for real: `ssm:PutParameter`
#   was denied to `digby-operator` for both `/digby/selfhost/...` (probed
#   2026-11-10: RC=254) AND for backups, because that one cloud identity is
#   deliberately narrow. The tempting "fix" is to bolt self-host SSM grants onto
#   `digby-operator` — which would hand the cloud deploy credential access to the
#   self-host key. This test refuses that edit.
#
# FULLY STATIC: reads the committed JSON/sh, no AWS, no network, no credentials.
#
#   * every policy file is valid JSON with a Statement array
#   * the self-host policy grants NO cloud lifecycle / backup / RDS / IAM action
#   * the cloud operator policies grant NO /digby/selfhost ssm access
#   * the self-host policy's SSM resources are region- and path-scoped
#   * bootstrap-update-key.sh's default parameter is inside the granted subtree
set -u

ROOT=$(cd "$(dirname "$0")/../.." && pwd)
SELFHOST_POLICY="$ROOT/docs/iam/digby-selfhost-deployer-policy.json"
BOOTSTRAP="$ROOT/scripts/selfhost/bootstrap-update-key.sh"
IAM_DIR="$ROOT/docs/iam"

fails=0
ok()  { printf 'ok   %s\n' "$*"; }
bad() { printf 'FAIL %s\n' "$*"; fails=$((fails + 1)); }

# ── preconditions ────────────────────────────────────────────────────────────
[ -f "$SELFHOST_POLICY" ] && ok "self-host deployer policy exists" \
  || { bad "missing $SELFHOST_POLICY"; echo "RESULT: FAIL ($fails)"; exit 1; }
[ -f "$BOOTSTRAP" ] && ok "bootstrap-update-key.sh exists" \
  || bad "missing $BOOTSTRAP"

# ── 1. JSON validity for EVERY policy file in docs/iam ──────────────────────
shopt -s nullglob
policy_files=("$IAM_DIR"/*.json)
shopt -u nullglob
[ "${#policy_files[@]}" -ge 2 ] && ok "found ${#policy_files[@]} policy files" \
  || bad "expected >=2 policy files in docs/iam, found ${#policy_files[@]}"

for f in "${policy_files[@]}"; do
  if ! node -e 'JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"))' "$f" 2>/dev/null; then
    bad "invalid JSON: $(basename "$f")"
    continue
  fi
  if node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    if (!Array.isArray(p.Statement) || p.Statement.length === 0) process.exit(1);
  ' "$f" 2>/dev/null; then
    ok "valid JSON + Statement array: $(basename "$f")"
  else
    bad "no non-empty Statement array: $(basename "$f")"
  fi
done

# ── 1b. A paste-ready policy may carry ONLY `Version` and `Statement` ──────
# The IAM API rejects unknown top-level keys with MalformedPolicyDocument, so an
# explanatory `_comment`/`Description` key makes the file UNPASTEABLE — the one
# job it has. This is not hypothetical: the first cut of
# digby-selfhost-deployer-policy.json carried a `_comment` and would have failed
# on paste. Keep the prose in the runbook (§8.5), the JSON strictly to the two
# keys IAM accepts.
for f in "${policy_files[@]}"; do
  # NOTE: a double redirect here (`2>/tmp/x 2>&1`) silently discards the capture
  # — the LAST redirect wins — leaving the failure message with an empty key
  # list. Capture stderr into a variable instead.
  extra=$(node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    const allowed = new Set(["Version", "Statement"]);
    const extra = Object.keys(p).filter(k => !allowed.has(k));
    if (extra.length) { console.log(extra.join(",")); process.exit(1); }
  ' "$f" 2>&1)
  if [ "$extra" = "" ]; then
    ok "only Version+Statement keys: $(basename "$f")"
  else
    bad "unpasteable (extra top-level key(s): $extra): $(basename "$f")"
  fi
done
# A Version is required, and must be the IAM policy language version.
for f in "${policy_files[@]}"; do
  v=$(node -e 'console.log(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).Version||"")' "$f" 2>/dev/null)
  [ "$v" = "2012-10-17" ] && ok "policy language version 2012-10-17: $(basename "$f")" \
    || bad "missing/incorrect Version '$v': $(basename "$f")"
done

# Helper: emit every Action string in a policy file, one per line.
actions_of() {
  node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    const out = new Set();
    for (const s of (p.Statement || [])) {
      for (const a of (Array.isArray(s.Action) ? s.Action : [s.Action])) {
        if (typeof a === "string") out.add(a);
      }
    }
    console.log([...out].join("\n"));
  ' "$1"
}

# Helper: emit every Resource string in a policy file, one per line.
resources_of() {
  node -e '
    const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
    const out = [];
    for (const s of (p.Statement || [])) {
      for (const r of (Array.isArray(s.Resource) ? s.Resource : [s.Resource])) {
        if (typeof r === "string") out.push(r);
      }
    }
    console.log(out.join("\n"));
  ' "$1"
}

# ── 2. The self-host identity must NOT hold cloud/privilege actions ─────────
# Any of these on the self-host principal means the separation has collapsed:
# the key-custody identity could then also drive production or widen itself.
FORBIDDEN='^(ec2:(Reboot|Stop|Start|Terminate|Run)|backup:|rds:|iam:|organizations:|sts:AssumeRole$|s3:(Delete|Put)|kms:CreateKey)'
if actions_of "$SELFHOST_POLICY" | grep -Eq "$FORBIDDEN"; then
  bad "self-host policy grants a forbidden cloud/privilege action:"
  actions_of "$SELFHOST_POLICY" | grep -E "$FORBIDDEN" | sed 's/^/       /' >&2
else
  ok "self-host policy grants no cloud lifecycle / backup / RDS / IAM action"
fi

# ── 3. The cloud operator must NOT be able to read self-host secrets ───────
# docs/iam/digby-operator-*.json are the CLOUD identity's grants. If any names
# the /digby/selfhost path, the two identities overlap and the separation is a
# fiction — regardless of what the self-host policy says.
shopt -s nullglob
cloud_policies=("$IAM_DIR"/digby-operator-*.json)
shopt -u nullglob
overlap=0
for f in "${cloud_policies[@]}"; do
  if resources_of "$f" | grep -q '/digby/selfhost'; then
    bad "cloud operator policy $(basename "$f") references /digby/selfhost"
    overlap=1
  fi
done
[ "$overlap" -eq 0 ] && ok "no cloud operator policy references /digby/selfhost"

# A self-host SSM grant bolted onto a cloud policy is the exact erosion this
# guards; assert no cloud policy carries ssm:PutParameter on the selfhost tree.
for f in "${cloud_policies[@]}"; do
  if actions_of "$f" | grep -q '^ssm:PutParameter$' && \
     resources_of "$f" | grep -q '/digby/selfhost'; then
    bad "cloud operator policy $(basename "$f") can write self-host parameters"
  fi
done

# ── 4. Region + path scoping on the self-host SSM grants ────────────────────
if resources_of "$SELFHOST_POLICY" | grep -q 'arn:aws:ssm:ca-central-1:'; then
  ok "self-host SSM resources are pinned to ca-central-1"
else
  bad "self-host SSM resources are not region-pinned"
fi

if resources_of "$SELFHOST_POLICY" | grep -q 'parameter/digby/selfhost'; then
  ok "self-host SSM resources are scoped to /digby/selfhost*"
else
  bad "self-host SSM resources are not scoped to /digby/selfhost"
fi

# A wildcard SSM resource on the self-host identity would reach production
# parameters (/example/ca/rds/*) — the whole point of the split.
if resources_of "$SELFHOST_POLICY" | grep -Eq 'parameter/\*$|parameter/digby/\*$'; then
  bad "self-host policy grants a wildcard SSM resource (reaches production params)"
else
  ok "self-host policy has no wildcard SSM resource"
fi

# Every SSM statement must carry the region condition (belt and braces against
# an ARN typo reintroducing cross-region reach).
if node -e '
  const p = JSON.parse(require("fs").readFileSync(process.argv[1],"utf8"));
  const ssm = (p.Statement || []).filter(s =>
    (Array.isArray(s.Action) ? s.Action : [s.Action]).some(a => typeof a === "string" && a.startsWith("ssm:")));
  if (ssm.length === 0) process.exit(1);
  const bad = ssm.filter(s => {
    const c = s.Condition && s.Condition.StringEquals;
    return !c || c["aws:RequestedRegion"] !== "ca-central-1";
  });
  process.exit(bad.length === 0 ? 0 : 1);
' "$SELFHOST_POLICY" 2>/dev/null; then
  ok "every ssm statement carries the ca-central-1 region condition"
else
  bad "an ssm statement is missing the ca-central-1 region condition"
fi

# ── 5. The bootstrap script's default parameter must be inside the grant ────
default_param=$(grep -oE 'DIGBY_UPDATE_KEY_PARAM:-[^}]+' "$BOOTSTRAP" 2>/dev/null | sed 's/.*:-//')
if [ -n "$default_param" ]; then
  ok "bootstrap default parameter: $default_param"
  case "$default_param" in
    /digby/selfhost/*)
      ok "bootstrap default parameter is inside the granted subtree" ;;
    *)
      bad "bootstrap default parameter '$default_param' is outside /digby/selfhost" ;;
  esac
else
  bad "could not read DIGBY_UPDATE_KEY_PARAM default from bootstrap-update-key.sh"
fi

# ── 6. Negative self-checks: the guard must be able to FAIL ────────────────
# A guard that cannot fail is decoration. Prove the FORBIDDEN matcher rejects a
# known-bad action and accepts a known-good one.
if printf 'ec2:RebootInstances\n' | grep -Eq "$FORBIDDEN"; then
  ok "negative control: forbidden matcher rejects ec2:RebootInstances"
else
  bad "negative control: forbidden matcher accepted ec2:RebootInstances"
fi
if printf 'ssm:GetParameter\n' | grep -Eq "$FORBIDDEN"; then
  bad "negative control: forbidden matcher wrongly rejects ssm:GetParameter"
else
  ok "negative control: forbidden matcher accepts ssm:GetParameter"
fi

echo
if [ "$fails" -eq 0 ]; then
  echo "RESULT: PASS (self-host and cloud identities are separated)"
  exit 0
fi
echo "RESULT: FAIL ($fails)"
exit 1