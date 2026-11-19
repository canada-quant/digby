#!/usr/bin/env bash
# deploy.test.sh — pin the deploy-button host script's three hard guarantees.
#
# WHY (PR #33 review, 2026-11-13): deploy.sh is the only code that runs docker
# for the "Deploy now" button. The adversarial review found the shipped script
# executed unvalidated request fields, un-pinned a pinned release by default
# and had no isolation boundary. These cases EXECUTE the script's guard and
# parsing stages (docker never runs — every case exits before compose) and
# assert on exit code and written state.
set -uo pipefail
HERE="$(cd "$(dirname "$0")" && pwd)"
SCRIPT="$HERE/../../deploy/selfhost/deploy.sh"
FAIL=0
say() { printf '%s\n' "$*"; }
check() { # check <desc> <expected> <actual>
  if [ "$2" = "$3" ]; then say "PASS: $1"; else say "FAIL: $1 (expected $2, got $3)"; FAIL=1; fi
}

# r7-B2: a run with NO request must not destroy the previous deploy's
# status/log (manual `systemctl start` or a re-arm with nothing pending).
tmp0="$(mktemp -d)"; mkdir -p "$tmp0/deploy-state"
python3 -c 'import json;json.dump({"at":"t","mode":"pull","tag":"keep","result":"success"},open("'"$tmp0"'/deploy-state/status.json","w"))'
echo "previous log evidence" > "$tmp0/deploy-state/deploy.log"
( cd "$tmp0" && DIGBY_DIR="$tmp0" PATH="/nonexistent:$PATH" bash "$SCRIPT" >/dev/null 2>&1 )
check "no request ⇒ exit 0, previous status preserved" success "$(python3 -c 'import json;print(json.load(open("'"$tmp0"'/deploy-state/status.json"))["result"])')"
check "no request ⇒ deploy.log untouched" y "$(grep -q 'previous log evidence' "$tmp0/deploy-state/deploy.log" && echo y || echo n)"
rm -rf "$tmp0"

# ── ISOLATION BOUNDARY (ticket c75b5f34; keyed on the RESOLVED registry,
# review r3-B1) ────────────────────────────────────────────────────────────────
# A non-prod instance pulling the PRODUCTION repo's registry must refuse
# BEFORE docker is invoked; pulling the self-host channel's own registry (the
# default) proceeds — that is the button's purpose.
tmp="$(mktemp -d)"
mkdir -p "$tmp/deploy-state"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_IMAGE_REGISTRY=ghcr.io/example-org/crossmodel bash "$SCRIPT" 2>&1)"; rc=$?
check "non-prod + production registry refuses (exit 3)" 3 "$rc"

# r7-B1: DIGBY_PROD_REGISTRY overrides the neutralised placeholder slug so the
# guard can fire on the real production repo in a real deployment.
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_PROD_REGISTRY=my-cloud/digby DIGBY_IMAGE_REGISTRY=ghcr.io/my-cloud/digby bash "$SCRIPT" 2>&1)"; rc=$?
check "DIGBY_PROD_REGISTRY override makes the guard fire on the real slug" 3 "$rc"
case "$out" in *ISOLATION\ BOUNDARY*) check "refusal names the boundary" y y;; *) check "refusal names the boundary" y n; FAIL=1;; esac
check "refusal writes a failed status (UI sees it)" failed "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])' 2>/dev/null || echo none)"
check "refusal names the isolation reason" y "$(python3 -c 'import json;print((json.load(open("'"$tmp"'/deploy-state/status.json")) or {}).get("reason",""))' 2>/dev/null | grep -qi 'isolation' && echo y || echo n)"
check "refusal consumes the request" y "$([ -f "$tmp/deploy-state/request.done.json" ] && echo y || echo n)"

# non-prod + the SELF-HOST channel (default registry) proceeds past the
# boundary (r3-B1: arming selfhost must not brick the documented install).
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
rm -f "$tmp/stub.log"
stubbin2="$(mktemp -d)"
cat > "$stubbin2/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
if [ "$1" = "inspect" ]; then
  case "$*" in *State.Health*) echo healthy;; *revision*) echo stubrev123;; esac
  exit 0
fi
exit 0
STUB
chmod +x "$stubbin2/docker"
( cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost STUB_LOG="$tmp/stub.log" \
    PATH="$stubbin2:$PATH" bash "$SCRIPT" >/dev/null 2>&1 )
check "non-prod + own channel proceeds (no refusal)" success "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"
rm -rf "$stubbin2"

# r4-B1: the registry compose actually resolves lives in the operator's .env —
# the guard must read it there (parsed, never sourced) when the process env is
# unset, in BOTH directions: production images only in .env ⇒ refuse; a fork
# only in .env ⇒ proceed. The process env still wins (compose precedence).
echo 'DIGBY_IMAGE_REGISTRY=ghcr.io/example-org/crossmodel' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "non-prod + production registry in .env refuses (exit 3)" 3 "$rc"

echo 'DIGBY_IMAGE_REGISTRY=ghcr.io/my-fork/digby' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
rm -f "$tmp/stub.log"
stubbin3="$(mktemp -d)"
cat > "$stubbin3/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
if [ "$1" = "inspect" ]; then
  case "$*" in *State.Health*) echo healthy;; *revision*) echo stubrev123;; esac
  exit 0
fi
exit 0
STUB
chmod +x "$stubbin3/docker"
( cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost STUB_LOG="$tmp/stub.log" \
    PATH="$stubbin3:$PATH" bash "$SCRIPT" >/dev/null 2>&1 )
check "non-prod + fork registry in .env proceeds" success "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"
rm -rf "$stubbin3"

# process env wins over .env (compose precedence — an explicit export overrides)
echo 'DIGBY_IMAGE_REGISTRY=ghcr.io/my-fork/digby' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_IMAGE_REGISTRY=ghcr.io/example-org/crossmodel bash "$SCRIPT" 2>&1)"; rc=$?
check "process env registry wins over .env (prod env ⇒ refuse)" 3 "$rc"

# r4-M1: a credential-bearing registry never reaches a log or status file
rm -f "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_IMAGE_REGISTRY='https://deployer:ghp_FAKE_TOKEN_123@ghcr.io/example-org/crossmodel' bash "$SCRIPT" 2>&1)"; rc=$?
check "credentialed prod registry still refuses" 3 "$rc"
check "credential stripped from refusal output" n "$(printf '%s' "$out" | grep -q 'ghp_FAKE_TOKEN_123' && echo y || echo n)"
check "credential stripped from status reason" n "$(python3 -c 'import json;print(json.dumps(json.load(open("'"$tmp"'/deploy-state/status.json")))' 2>/dev/null | grep -q 'ghp_FAKE_TOKEN_123' && echo y || echo n)"
check "credential stripped from deploy.log" n "$(grep -q 'ghp_FAKE_TOKEN_123' "$tmp/deploy-state/deploy.log" 2>/dev/null && echo y || echo n)"

# r5-B1: compose-faithful .env shapes must not silently bypass the guard —
# inline comment, spaces around '=', and ${...} interpolation.
echo 'DIGBY_IMAGE_REGISTRY=ghcr.io/example-org/crossmodel # cloud production' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "prod registry with inline .env comment refuses" 3 "$rc"

printf 'DIGBY_IMAGE_REGISTRY = ghcr.io/example-org/crossmodel\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "prod registry with spaces around = refuses" 3 "$rc"

printf 'REGISTRY_ORG=example-org\nDIGBY_IMAGE_REGISTRY=ghcr.io/${REGISTRY_ORG}/crossmodel\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "prod registry via \${...} interpolation refuses (fail closed)" 3 "$rc"

# a fork line whose COMMENT names the production repo must NOT be refused
echo 'DIGBY_IMAGE_REGISTRY=ghcr.io/my-fork/digby # moved off ghcr.io/example-org/crossmodel' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
rm -f "$tmp/stub.log"
stubbin4="$(mktemp -d)"
cat > "$stubbin4/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
if [ "$1" = "inspect" ]; then
  case "$*" in *State.Health*) echo healthy;; *revision*) echo stubrev123;; esac
  exit 0
fi
exit 0
STUB
chmod +x "$stubbin4/docker"
( cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost STUB_LOG="$tmp/stub.log" \
    PATH="$stubbin4:$PATH" bash "$SCRIPT" >/dev/null 2>&1 )
check "fork registry whose comment names prod proceeds" success "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"
rm -rf "$stubbin4"
rm -f "$tmp/.env"

# r5-M1: credential strip robust to uppercase scheme + leading space
for variant in "HTTPS://deployer:ghp_TOKEN_ABC@ghcr.io/example-org/crossmodel" " https://deployer:ghp_TOKEN_ABC@ghcr.io/example-org/crossmodel"; do
  echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
  out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_IMAGE_REGISTRY="$variant" bash "$SCRIPT" 2>&1)"; rc=$?
  check "credentialed variant refuses" 3 "$rc"
  check "credential absent from stderr output" n "$(printf '%s' "$out" | grep -q 'ghp_TOKEN_ABC' && echo y || echo n)"
  check "credential absent from deploy.log" n "$(grep -q 'ghp_TOKEN_ABC' "$tmp/deploy-state/deploy.log" 2>/dev/null && echo y || echo n)"
  check "credential absent from status reason" n "$(python3 -c 'import json;print(json.dumps(json.load(open("'"$tmp"'/deploy-state/status.json"))))' 2>/dev/null | grep -q 'ghp_TOKEN_ABC' && echo y || echo n)"
done

# r6-B1/B2/B3: quoted values, brace-less interpolation and YAML-style keys —
# compose resolves each to the production registry; the guard must fail closed.
printf 'DIGBY_IMAGE_REGISTRY="ghcr.io/example-org/crossmodel"  # cloud production\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "quoted prod registry with trailing comment refuses" 3 "$rc"

printf 'DIGBY_IMAGE_REGISTRY=ghcr.io/$REGISTRY_ORG/crossmodel\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "brace-less \$VAR interpolation refuses (fail closed)" 3 "$rc"

printf 'DIGBY_IMAGE_REGISTRY: ghcr.io/example-org/crossmodel\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "YAML-style 'KEY: value' refuses (fail closed)" 3 "$rc"

printf 'DIGBY_IMAGE_REGISTRY="ghcr.io/example-org/crossmodel\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost bash "$SCRIPT" 2>&1)"; rc=$?
check "unbalanced quote refuses (fail closed)" 3 "$rc"

# the same shapes with a FORK registry proceed — the guard is not a blanket refusal
printf 'DIGBY_IMAGE_REGISTRY="ghcr.io/my-fork/digby"  # fork channel\n' > "$tmp/.env"
echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
rm -f "$tmp/stub.log"
stubbin5="$(mktemp -d)"
cat > "$stubbin5/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
if [ "$1" = "inspect" ]; then
  case "$*" in *State.Health*) echo healthy;; *revision*) echo stubrev123;; esac
  exit 0
fi
exit 0
STUB
chmod +x "$stubbin5/docker"
( cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost STUB_LOG="$tmp/stub.log" \
    PATH="$stubbin5:$PATH" bash "$SCRIPT" >/dev/null 2>&1 )
check "quoted fork registry with trailing comment proceeds" success "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"
rm -rf "$stubbin5"
rm -f "$tmp/.env"

# r4-M2: trailing space / trailing dot .env typos still refuse
for variant in "ghcr.io/example-org/crossmodel " "ghcr.io/example-org/crossmodel."; do
  echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
  out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_IMAGE_REGISTRY="$variant" bash "$SCRIPT" 2>&1)"; rc=$?
  check "prod registry with trailing junk '${variant##*crossmodel}' refuses" 3 "$rc"
done
rm -f "$tmp/.env"

# case/spelling variants of the production registry still refuse (the
# auto-update.sh lesson: normalization, never a literal case-sensitive match)
for variant in "ghcr.io/Example-Org/CrossModel" "https://ghcr.io/example-org/crossmodel/" "example-org/crossmodel"; do
  echo '{"mode":"pull","tag":"latest","by":"x"}' > "$tmp/deploy-state/request.json"
  out="$(cd "$tmp" && DIGBY_DIR="$tmp" DIGBY_INSTANCE=selfhost DIGBY_IMAGE_REGISTRY="$variant" bash "$SCRIPT" 2>&1)"; rc=$?
  check "non-prod + prod registry variant '$variant' refuses" 3 "$rc"
done

# ── PROD PASSES THE BOUNDARY AND RUNS THE FULL HEALTH-GATED PATH ─────────────
# The script always exits 0 (a oneshot that records status.json), so the
# assertion is BEHAVIOURAL: with a docker stub, prod must (a) invoke compose
# pull AND up --wait, (b) require the backend health probe for success, (c)
# not export DIGBY_IMAGE_TAG when the request omits one (keep the .env pin).
stubbin="$(mktemp -d)"; mkdir -p "$stubbin"
cat > "$stubbin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $* tag=${DIGBY_IMAGE_TAG:-<unset>}" >> "$STUB_LOG"
if [ "$1" = "inspect" ]; then
  case "$*" in *State.Health*) echo healthy;; *revision*) echo stubrev123;; esac
  exit 0
fi
exit ${STUB_RC:-0}
STUB
chmod +x "$stubbin/docker"

run_prod_case() { # run_prod_case <request-json> <stub_rc>
  echo "$1" > "$tmp/deploy-state/request.json"
  rm -f "$tmp/stub.log"
  ( cd "$tmp" && DIGBY_DIR="$tmp" STUB_LOG="$tmp/stub.log" STUB_RC="${2:-0}" \
      PATH="$stubbin:$PATH" bash "$SCRIPT" >/dev/null 2>&1 )
}

# (a) healthy path: pull + up --wait invoked, result=success, revision recorded
run_prod_case '{"mode":"pull","tag":"1.0.3","by":"a@b.c"}' 0
check "prod invokes compose pull" y "$(grep -q 'compose -f docker-compose.selfhost.published.yml pull' "$tmp/stub.log" && echo y || echo n)"
check "prod invokes health-gated up --wait" y "$(grep -q 'up -d --wait' "$tmp/stub.log" && echo y || echo n)"
check "healthy deploy ⇒ result success" success "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"
check "revision recorded from image label" stubrev123 "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["revision"])')"
check "explicit tag reaches compose env" y "$(grep -q 'tag=1.0.3' "$tmp/stub.log" && echo y || echo n)"

# (b) no tag in the request ⇒ compose runs WITHOUT DIGBY_IMAGE_TAG (keep .env
# pin). Anchored to the COMPOSE lines only (r2-M4: the docker *inspect* calls
# also log tag=<unset> and made the previous assertion vacuous). Also asserts
# the r2-B1 field-shift regression END-TO-END: with `by` present and no tag,
# `by` must NOT leak into TAG (the status tag must be "keep", never the email).
run_prod_case '{"mode":"pull","by":"a@b.c"}' 0
check "no tag ⇒ no compose call exports DIGBY_IMAGE_TAG" y "$(grep 'compose' "$tmp/stub.log" | grep -qv 'tag=<unset>' && echo n || echo y)"
check "no tag ⇒ status tag is keep (by does not shift into TAG)" keep "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["tag"])')"
check "no tag ⇒ status by preserved" a@b.c "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["by"])')"
check "request consumed (moved to done)" y "$([ -f "$tmp/deploy-state/request.done.json" ] && echo y || echo n)"

# (b2) `by` with SPACES + no tag: the unit-separator read must keep the fields
# apart (the old IFS-collapsing read put "Paul" into TAG).
run_prod_case '{"mode":"pull","by":"Paul Smith <digby@digby.ai>"}' 0
check "by with spaces ⇒ status tag is still keep" keep "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["tag"])')"

# (b3) invalid mode ⇒ refused with a reason (never silently armed as pull)
run_prod_case '{"mode":"build","by":"a@b.c"}' 0
check "invalid mode ⇒ result failed" failed "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"
check "invalid mode ⇒ no compose run" n "$(grep -q 'compose -f' "$tmp/stub.log" && echo y || echo n)"

# (c) unhealthy backend ⇒ result failed even though compose exited 0 (review B4)
cat > "$stubbin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
if [ "$1" = "inspect" ]; then
  case "$*" in *State.Health*) echo unhealthy;; *revision*) echo stubrev123;; esac
  exit 0
fi
exit 0
STUB
chmod +x "$stubbin/docker"
run_prod_case '{"mode":"pull","tag":"1.0.3","by":"a@b.c"}' 0
check "unhealthy backend ⇒ result failed (health gate)" failed "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"

# (d) compose failure ⇒ result failed with a reason
cat > "$stubbin/docker" <<'STUB'
#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
exit 1
STUB
chmod +x "$stubbin/docker"
run_prod_case '{"mode":"pull","tag":"1.0.3","by":"a@b.c"}' 1
check "compose failure ⇒ result failed" failed "$(python3 -c 'import json;print(json.load(open("'"$tmp"'/deploy-state/status.json"))["result"])')"

rm -rf "$stubbin"

# ── REQUEST PARSING: tag validation (review M1, minors) ──────────────────────
# The end-to-end keep-pin/field-shift behaviour is covered ABOVE by executing
# the REAL script (run_prod_case); req_case here pins only the validator's
# charset rules in isolation.
req_case() { # req_case <json> -> prints "mode tag by"
  echo "$1" > "$tmp/deploy-state/request.json"
  python3 - "$tmp/deploy-state/request.json" <<'PY'
import json, sys
try:
    d = json.load(open(sys.argv[1]))
except Exception:
    d = {}
def clean(v, default=""):
    s = str(v or default)
    return s if s.isprintable() and len(s) <= 128 else default
mode = clean(d.get("mode"), "pull")
tag = clean(d.get("tag"), "")
by = clean(d.get("by"), "")
if not (tag and all(c in "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789._-" for c in tag) and 1 <= len(tag) <= 64):
    tag = ""
print(f"{mode} {tag} {by}")
PY
}
check "safe tag passes through" "pull 1.0.3 a@b.c" "$(req_case '{"mode":"pull","tag":"1.0.3","by":"a@b.c"}')"
check "no tag ⇒ keep .env pin (empty)" "pull  x" "$(req_case '{"mode":"pull","by":"x"}')"
check "path tag is discarded" "pull  x" "$(req_case '{"mode":"pull","tag":"../evil","by":"x"}')"
check "shell-metachar tag is discarded" "pull  x" "$(req_case '{"mode":"pull","tag":"a;b","by":"x"}')"

rm -rf "$tmp"
if [ "$FAIL" -eq 0 ]; then say "deploy.test.sh: ALL PASS"; exit 0; else say "deploy.test.sh: FAILURES"; exit 1; fi
