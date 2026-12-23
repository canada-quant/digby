#!/usr/bin/env bash
# Regression tests for scripts/selfhost/update.sh (stock published-image updater,
# zero-downtime digest check, macOS launchd & Linux systemd/cron auto-update,
# and in-app Deploy button host watcher).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"
UPDATER="${REPO_ROOT}/scripts/selfhost/update.sh"

PASS=0
FAIL=0
check() {
  local name="$1" want="$2" got="$3"
  if [ "$got" = "$want" ]; then
    echo "  PASS  $name"
    PASS=$((PASS + 1))
  else
    echo "  FAIL  $name (want '$want', got '$got')"
    FAIL=$((FAIL + 1))
  fi
}

TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

setup_fixture() {
  local d="$1"
  mkdir -p "$d/bin" "$d/deploy-state" "$d/launch-agents" "$d/systemd-user"
  cp "$UPDATER" "$d/update.sh"
  chmod +x "$d/update.sh"
  cat > "$d/docker-compose.selfhost.published.yml" <<'YML'
services:
  backend:
    image: ghcr.io/canada-quant/digby-backend:${DIGBY_IMAGE_TAG:-latest}
YML
  cat > "$d/.env" <<'ENV'
DIGBY_IMAGE_REGISTRY=ghcr.io/canada-quant
DIGBY_IMAGE_TAG=latest
ENV
  chmod 600 "$d/.env"
}

write_mock_docker() {
  local bin_dir="$1"
  local mode="$2" # unchanged | changed | pull_fail | unhealthy
  cat > "${bin_dir}/docker" <<EOF
#!/usr/bin/env bash
echo "DOCKER: \$*" >> "${bin_dir}/docker.log"
case "\$1" in
  compose)
    shift
    while [ "\$#" -gt 0 ]; do
      case "\$1" in
        -f|--profile) shift 2 ;;
        pull)
          [ "$mode" = "pull_fail" ] && { echo "manifest unknown" >&2; exit 1; }
          exit 0
          ;;
        up)
          exit 0
          ;;
        images)
          echo "sha256:new"
          exit 0
          ;;
        *) shift ;;
      esac
    done
    ;;
  ps)
    echo "digby-backend"
    ;;
  inspect)
    case "\$*" in
      *State.Health*)
        [ "$mode" = "unhealthy" ] && { echo "starting"; exit 0; }
        echo "healthy"
        ;;
      *org.opencontainers.image.revision*)
        echo "abcdef1234567890"
        ;;
      *Config.Image*)
        echo "ghcr.io/canada-quant/digby-backend:latest"
        ;;
      *.Image*)
        echo "sha256:old"
        ;;
    esac
    ;;
  image)
    if [ "$mode" = "unchanged" ]; then
      echo "sha256:old"
    else
      echo "sha256:new"
    fi
    ;;
esac
exit 0
EOF
  chmod +x "${bin_dir}/docker"
}

echo "1. Syntax check (POSIX sh -n)"
sh -n "$UPDATER"
check "sh -n passes" "0" "$?"

echo "2. Zero-downtime no-op when image digests are unchanged"
D1="$TMP/t1"
setup_fixture "$D1"
write_mock_docker "$D1/bin" "unchanged"
OUT1="$(PATH="$D1/bin:$PATH" DIGBY_DIR="$D1" sh "$D1/update.sh")"
check "reports already up to date" "y" "$(printf '%s' "$OUT1" | grep -q 'already up to date' && echo y || echo n)"
check "does NOT call docker compose up when unchanged" "n" "$(grep -q ' up ' "$D1/bin/docker.log" && echo y || echo n)"
check "records success in status.json" "success" "$(python3 -c "import json;print(json.load(open('$D1/deploy-state/status.json'))['result'])")"

echo "3. Recreates stack and records revision when image digest changed"
D2="$TMP/t2"
setup_fixture "$D2"
write_mock_docker "$D2/bin" "changed"
OUT2="$(PATH="$D2/bin:$PATH" DIGBY_DIR="$D2" sh "$D2/update.sh")"
check "calls docker compose up -d when changed" "y" "$(grep -q ' up -d --remove-orphans' "$D2/bin/docker.log" && echo y || echo n)"
check "records revision in status.json" "abcdef1234567890" "$(python3 -c "import json;print(json.load(open('$D2/deploy-state/status.json'))['revision'])")"

echo "4. Preserves --profile stt when STT_BASE_URL uses bundled stt service"
D3="$TMP/t3"
setup_fixture "$D3"
printf 'STT_BASE_URL=http://stt:5092/v1\n' >> "$D3/.env"
write_mock_docker "$D3/bin" "changed"
PATH="$D3/bin:$PATH" DIGBY_DIR="$D3" sh "$D3/update.sh" >/dev/null
check "passes --profile stt to compose" "y" "$(grep -q -- '--profile stt pull' "$D3/bin/docker.log" && echo y || echo n)"

echo "5. --from-request: no request is a silent no-op; valid request pulls, writes status, archives request"
D4="$TMP/t4"
setup_fixture "$D4"
write_mock_docker "$D4/bin" "changed"
PATH="$D4/bin:$PATH" DIGBY_DIR="$D4" sh "$D4/update.sh" --from-request
check "missing request leaves status.json untouched" "n" "$([ -f "$D4/deploy-state/status.json" ] && echo y || echo n)"

printf '{"mode":"pull","tag":"1.3.2","by":"admin@example.com","at":"2026-12-22T00:00:00Z"}\n' > "$D4/deploy-state/request.json"
PATH="$D4/bin:$PATH" DIGBY_DIR="$D4" sh "$D4/update.sh" --from-request >/dev/null
check "consumes request.json into request.done.json" "y" "$([ ! -f "$D4/deploy-state/request.json" ] && [ -f "$D4/deploy-state/request.done.json" ] && echo y || echo n)"
check "writes status.json with requested tag and actor" "1.3.2|admin@example.com|success" "$(python3 -c "import json;d=json.load(open('$D4/deploy-state/status.json'));print(f\"{d['tag']}|{d['by']}|{d['result']}\")")"

echo "6. Rejects unsafe image tag (shell metacharacters)"
D5="$TMP/t5"
setup_fixture "$D5"
write_mock_docker "$D5/bin" "changed"
printf '{"mode":"pull","tag":"latest;id","by":"bad"}\n' > "$D5/deploy-state/request.json"
if PATH="$D5/bin:$PATH" DIGBY_DIR="$D5" sh "$D5/update.sh" --from-request >/dev/null 2>&1; then
  check "rejects bad tag" "fail" "pass"
else
  check "rejects bad tag" "failed" "$(python3 -c "import json;print(json.load(open('$D5/deploy-state/status.json'))['result'])")"
fi

echo "7. macOS launchd auto-update and Deploy-button WatchPaths plists"
D6="$TMP/t6"
setup_fixture "$D6"
write_mock_docker "$D6/bin" "changed"
PATH="$D6/bin:$PATH" DIGBY_DIR="$D6" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D6/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D6/update.sh" --enable-auto --hour 3 >/dev/null
check "creates macOS auto-update plist" "y" "$([ -f "$D6/launch-agents/ai.digby.update.plist" ] && echo y || echo n)"
check "auto-update plist sets Hour=3" "y" "$(grep -q '<integer>3</integer>' "$D6/launch-agents/ai.digby.update.plist" && echo y || echo n)"
check "auto-update plist uses neutral Label" "y" "$(grep -q '<string>ai.digby.update</string>' "$D6/launch-agents/ai.digby.update.plist" && echo y || echo n)"
check "auto-update plist includes OrbStack and Rancher PATH" "y" "$(grep -q '\.orbstack/bin' "$D6/launch-agents/ai.digby.update.plist" && grep -q '\.rd/bin' "$D6/launch-agents/ai.digby.update.plist" && echo y || echo n)"

PATH="$D6/bin:$PATH" DIGBY_DIR="$D6" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D6/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D6/update.sh" --enable-deploy-button >/dev/null
check "creates macOS WatchPaths plist" "y" "$(grep -q '<key>WatchPaths</key>' "$D6/launch-agents/ai.digby.deploy-watch.plist" && echo y || echo n)"
check "WatchPaths plist uses neutral Label" "y" "$(grep -q '<string>ai.digby.deploy-watch</string>' "$D6/launch-agents/ai.digby.deploy-watch.plist" && echo y || echo n)"
check "WatchPaths plist includes OrbStack and Rancher PATH" "y" "$(grep -q '\.orbstack/bin' "$D6/launch-agents/ai.digby.deploy-watch.plist" && grep -q '\.rd/bin' "$D6/launch-agents/ai.digby.deploy-watch.plist" && echo y || echo n)"
check "sets DEPLOY_ENABLED=1 in .env" "y" "$(grep -qx 'DEPLOY_ENABLED=1' "$D6/.env" && echo y || echo n)"

ST6="$(PATH="$D6/bin:$PATH" DIGBY_DIR="$D6" DIGBY_UPDATE_OS="Darwin" DIGBY_LAUNCH_AGENTS_DIR="$D6/launch-agents" sh "$D6/update.sh" --status)"
check "--status reports enabled LaunchAgent auto-update" "y" "$(printf '%s' "$ST6" | grep -q 'enabled (macOS LaunchAgent' && echo y || echo n)"

PATH="$D6/bin:$PATH" DIGBY_DIR="$D6" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D6/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" \
  sh "$D6/update.sh" --disable-auto >/dev/null
PATH="$D6/bin:$PATH" DIGBY_DIR="$D6" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D6/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" \
  sh "$D6/update.sh" --disable-deploy-button >/dev/null
check "removes both plists on disable" "n" "$([ -f "$D6/launch-agents/ai.digby.update.plist" ] || [ -f "$D6/launch-agents/ai.digby.deploy-watch.plist" ] && echo y || echo n)"

# 7b. An install from an older release (legacy label namespace) is migrated on
# enable and retired by disable/status instead of lingering or reading disabled.
D8="$TMP/t8"
setup_fixture "$D8"
write_mock_docker "$D8/bin" "changed"
printf '<plist version="1.0"><dict><key>Label</key><string>ca.cql.digby.update</string></dict></plist>\n' > "$D8/launch-agents/ca.cql.digby.update.plist"
printf '<plist version="1.0"><dict><key>Label</key><string>ca.cql.digby.deploy-watch</string></dict></plist>\n' > "$D8/launch-agents/ca.cql.digby.deploy-watch.plist"
ST8="$(PATH="$D8/bin:$PATH" DIGBY_DIR="$D8" DIGBY_UPDATE_OS="Darwin" DIGBY_LAUNCH_AGENTS_DIR="$D8/launch-agents" sh "$D8/update.sh" --status)"
check "--status reports a legacy auto-update plist as enabled" "y" "$(printf '%s' "$ST8" | grep -q 'Automatic updates:.*enabled (macOS LaunchAgent' && echo y || echo n)"
check "--status reports a legacy watcher plist as enabled" "y" "$(printf '%s' "$ST8" | grep -q 'host watcher: enabled (macOS LaunchAgent WatchPaths)' && echo y || echo n)"
PATH="$D8/bin:$PATH" DIGBY_DIR="$D8" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D8/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D8/update.sh" --enable-auto --hour 3 >/dev/null
check "enable-auto retires the legacy update plist" "n" "$([ -f "$D8/launch-agents/ca.cql.digby.update.plist" ] && echo y || echo n)"
check "enable-auto writes the neutral update plist" "y" "$([ -f "$D8/launch-agents/ai.digby.update.plist" ] && echo y || echo n)"
PATH="$D8/bin:$PATH" DIGBY_DIR="$D8" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D8/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D8/update.sh" --enable-deploy-button >/dev/null
check "enable-deploy-button retires the legacy watcher plist" "n" "$([ -f "$D8/launch-agents/ca.cql.digby.deploy-watch.plist" ] && echo y || echo n)"
check "enable-deploy-button writes the neutral watcher plist" "y" "$([ -f "$D8/launch-agents/ai.digby.deploy-watch.plist" ] && echo y || echo n)"

D9="$TMP/t9"
setup_fixture "$D9"
write_mock_docker "$D9/bin" "changed"
printf '<plist version="1.0"/>
' > "$D9/launch-agents/ca.cql.digby.update.plist"
printf '<plist version="1.0"/>
' > "$D9/launch-agents/ca.cql.digby.deploy-watch.plist"
PATH="$D9/bin:$PATH" DIGBY_DIR="$D9" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D9/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" \
  sh "$D9/update.sh" --disable-auto >/dev/null
PATH="$D9/bin:$PATH" DIGBY_DIR="$D9" DIGBY_UPDATE_OS="Darwin" \
  DIGBY_LAUNCH_AGENTS_DIR="$D9/launch-agents" DIGBY_SKIP_SERVICE_RELOAD="1" \
  sh "$D9/update.sh" --disable-deploy-button >/dev/null
check "disable removes legacy plists" "n" "$([ -f "$D9/launch-agents/ca.cql.digby.update.plist" ] || [ -f "$D9/launch-agents/ca.cql.digby.deploy-watch.plist" ] && echo y || echo n)"
check "resets DEPLOY_ENABLED=0 on disable" "y" "$(grep -qx 'DEPLOY_ENABLED=0' "$D6/.env" && echo y || echo n)"

echo "8. Linux systemd --user timer and path unit generation"
D7="$TMP/t7"
setup_fixture "$D7"
write_mock_docker "$D7/bin" "changed"
cat > "$D7/bin/systemctl" <<'SC'
#!/usr/bin/env bash
exit 0
SC
chmod +x "$D7/bin/systemctl"
PATH="$D7/bin:$PATH" DIGBY_DIR="$D7" DIGBY_UPDATE_OS="Linux" \
  DIGBY_SYSTEMD_USER_DIR="$D7/systemd-user" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D7/update.sh" --enable-auto --hourly >/dev/null
PATH="$D7/bin:$PATH" DIGBY_DIR="$D7" DIGBY_UPDATE_OS="Linux" \
  DIGBY_SYSTEMD_USER_DIR="$D7/systemd-user" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D7/update.sh" --enable-deploy-button >/dev/null
check "creates systemd user timer (hourly)" "y" "$(grep -q 'OnCalendar=hourly' "$D7/systemd-user/digby-stock-update.timer" && echo y || echo n)"
check "auto-update ExecStart quotes the script path" "y" "$(grep -qF "ExecStart=/bin/sh \"${D7}/update.sh\" --auto" "$D7/systemd-user/digby-stock-update.service" && echo y || echo n)"
check "creates systemd user path unit" "y" "$(grep -q 'PathModified=' "$D7/systemd-user/digby-deploy-watch.path" && echo y || echo n)"
check "deploy-watch ExecStart quotes the script path" "y" "$(grep -qF "ExecStart=/bin/sh \"${D7}/update.sh\" --from-request" "$D7/systemd-user/digby-deploy-watch.service" && echo y || echo n)"

# 9. A systemd install path containing spaces stays a single ExecStart argv.
D10="$TMP/t10 space"
setup_fixture "$D10"
mkdir -p "$D10/bin"
printf '#!/usr/bin/env bash\nexit 0\n' > "$D10/bin/systemctl"
chmod +x "$D10/bin/systemctl"
PATH="$D10/bin:$PATH" DIGBY_DIR="$D10" DIGBY_UPDATE_OS="Linux" \
  DIGBY_SYSTEMD_USER_DIR="$D10/systemd-user" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D10/update.sh" --enable-auto --hourly >/dev/null
PATH="$D10/bin:$PATH" DIGBY_DIR="$D10" DIGBY_UPDATE_OS="Linux" \
  DIGBY_SYSTEMD_USER_DIR="$D10/systemd-user" DIGBY_SKIP_SERVICE_RELOAD="1" DIGBY_SKIP_DOCKER_RELOAD="1" \
  sh "$D10/update.sh" --enable-deploy-button >/dev/null
check "spaced path quoted in auto-update ExecStart" "y" "$(grep -qF "ExecStart=/bin/sh \"${D10}/update.sh\" --auto" "$D10/systemd-user/digby-stock-update.service" && echo y || echo n)"
check "spaced path quoted in deploy-watch ExecStart" "y" "$(grep -qF "ExecStart=/bin/sh \"${D10}/update.sh\" --from-request" "$D10/systemd-user/digby-deploy-watch.service" && echo y || echo n)"

echo ""
echo "Results: ${PASS} passed, ${FAIL} failed"
[ "$FAIL" -eq 0 ]
