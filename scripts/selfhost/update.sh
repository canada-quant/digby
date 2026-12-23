#!/bin/sh
# update.sh — Self-hosted Digby updater & auto-update manager for PUBLISHED images.
#
# Works on macOS (Docker Desktop / OrbStack / Rancher) AND Linux without sudo
# and without a git clone. Keeps your .env, branding/, and data volumes intact.
#
# Usage:
#   ./update.sh                        Pull latest/pinned images; restart ONLY if changed
#   ./update.sh --force                Pull and recreate containers even if unchanged
#   ./update.sh --refresh-compose      Also refresh docker-compose.selfhost.published.yml
#   ./update.sh --tag 1.3.2            Pull a specific release tag (does not edit .env)
#   ./update.sh --enable-auto          Enable daily automatic background updates (04:00)
#   ./update.sh --enable-auto --hourly Enable hourly automatic background updates
#   ./update.sh --disable-auto         Disable automatic background updates
#   ./update.sh --enable-deploy-button Enable the in-app "Deploy now" button (macOS + Linux)
#   ./update.sh --disable-deploy-button Disable the in-app "Deploy now" watcher
#   ./update.sh --status               Show current version, auto-update & watcher status
#
# POSIX sh on purpose: runs cleanly on macOS, Linux, Alpine, and minimal Debian.

set -eu

# Ensure Docker CLI is reachable inside non-interactive launchd / cron / systemd shells.
PATH="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:${HOME:-/root}/.orbstack/bin:${HOME:-/root}/.rd/bin:${PATH:-/usr/bin:/bin:/usr/sbin:/sbin}"
export PATH

SCRIPT_PATH="$0"
case "$SCRIPT_PATH" in
  /*) ;;
  *) SCRIPT_PATH="$(pwd)/$SCRIPT_PATH" ;;
esac
SCRIPT_DIR="$(cd "$(dirname "$SCRIPT_PATH")" && pwd)"
SCRIPT_ABS="${SCRIPT_DIR}/$(basename "$SCRIPT_PATH")"

# Resolve deployment directory: explicit DIGBY_DIR, else script dir if compose lives
# alongside it, else current working directory.
if [ -n "${DIGBY_DIR:-}" ]; then
  DIR="$DIGBY_DIR"
elif [ -f "${SCRIPT_DIR}/docker-compose.selfhost.published.yml" ]; then
  DIR="$SCRIPT_DIR"
else
  DIR="$(pwd)"
fi
DIR="$(cd "$DIR" && pwd)"

COMPOSE_FILE="${DIGBY_COMPOSE_FILE:-docker-compose.selfhost.published.yml}"
REPO="${DIGBY_REPO:-canada-quant/digby}"
BRANCH="${DIGBY_REF:-main}"
RAW="https://raw.githubusercontent.com/${REPO}/${BRANCH}"
STATE_DIR="${DIR}/deploy-state"
REQ_FILE="${STATE_DIR}/request.json"
STATUS_FILE="${STATE_DIR}/status.json"
LOG_FILE="${STATE_DIR}/deploy.log"
AUTO_LOG_FILE="${STATE_DIR}/auto-update.log"
LOCK_DIR="${DIR}/.digby-update.lock"

HOST_OS="${DIGBY_UPDATE_OS:-$(uname -s 2>/dev/null || printf 'Linux')}"
LAUNCH_AGENTS_DIR="${DIGBY_LAUNCH_AGENTS_DIR:-${HOME}/Library/LaunchAgents}"
SYSTEMD_USER_DIR="${DIGBY_SYSTEMD_USER_DIR:-${HOME}/.config/systemd/user}"
AUTO_PLIST="${LAUNCH_AGENTS_DIR}/ai.digby.update.plist"
WATCH_PLIST="${LAUNCH_AGENTS_DIR}/ai.digby.deploy-watch.plist"
# Legacy plist paths from releases that used a non-neutral label namespace.
# Kept only so enable/disable/status can retire or report an existing install.
LEGACY_AUTO_PLIST="${LAUNCH_AGENTS_DIR}/ca.cql.digby.update.plist"
LEGACY_WATCH_PLIST="${LAUNCH_AGENTS_DIR}/ca.cql.digby.deploy-watch.plist"

ACTION="update"
FORCE=0
REFRESH_COMPOSE=0
QUIET_AUTO=0
TAG_OVERRIDE=""
AUTO_SCHEDULE="daily"
AUTO_HOUR="4"

say() { printf '%s\n' "$*"; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }
have() { command -v "$1" >/dev/null 2>&1; }

usage() {
  cat <<'EOF'
Usage: ./update.sh [options]

Update commands:
  (default)                Pull images and restart ONLY if a newer image digest is available
  --force                  Recreate containers even if image digests have not changed
  --refresh-compose        Refresh docker-compose.selfhost.published.yml (backs up existing file)
  --tag <tag>              Pull a specific release tag for this run without changing .env

Automation (macOS launchd & Linux systemd --user / cron, no sudo needed):
  --enable-auto            Enable automatic background updates (default: daily at 04:00)
  --hour <0-23>            Hour of day for daily auto-updates (use with --enable-auto)
  --hourly                 Check for updates every hour (use with --enable-auto)
  --disable-auto           Remove scheduled automatic background updates
  --enable-deploy-button   Set DEPLOY_ENABLED=1 and install host watcher for the UI Deploy button
  --disable-deploy-button  Remove the UI Deploy button watcher and set DEPLOY_ENABLED=0
  --status                 Print current update configuration and last deploy status
  -h, --help               Show this help
EOF
}

while [ $# -gt 0 ]; do
  case "$1" in
    --force) FORCE=1 ;;
    --refresh-compose) REFRESH_COMPOSE=1 ;;
    --auto) ACTION="update"; QUIET_AUTO=1 ;;
    --from-request) ACTION="from_request" ;;
    --enable-auto) ACTION="enable_auto" ;;
    --disable-auto) ACTION="disable_auto" ;;
    --enable-deploy-button) ACTION="enable_deploy_button" ;;
    --disable-deploy-button) ACTION="disable_deploy_button" ;;
    --status) ACTION="status" ;;
    --hourly) AUTO_SCHEDULE="hourly" ;;
    --hour)
      shift || die "--hour requires a value (0-23)"
      AUTO_HOUR="$1"
      case "$AUTO_HOUR" in
        ''|*[!0-9]*) die "--hour must be an integer 0-23" ;;
      esac
      if [ "$AUTO_HOUR" -lt 0 ] || [ "$AUTO_HOUR" -gt 23 ]; then
        die "--hour must be between 0 and 23"
      fi
      ;;
    --tag)
      shift || die "--tag requires a value"
      TAG_OVERRIDE="$1"
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      die "unknown option: $1 (run with --help for usage)"
      ;;
  esac
  shift
done

# Validate strict docker tag grammar (no shell metacharacters).
validate_tag() {
  _vt="$1"
  [ -z "$_vt" ] && return 0
  [ "${#_vt}" -le 64 ] || return 1
  case "$_vt" in
    *[!A-Za-z0-9._-]*) return 1 ;;
  esac
  return 0
}

# Validate paths before interpolating into launchd plist or systemd unit files.
validate_safe_path() {
  _vp="$1"
  case "$_vp" in
    *'<'*|*'>'*|*'&'*|*'"'*|*"'"*|*'
'*)
      die "unsafe character in path: $_vp"
      ;;
  esac
}

get_env_key() {
  _gk="$1"
  [ -f "${DIR}/.env" ] || return 0
  DIGBY_K="$_gk" awk '
    BEGIN { k = ENVIRON["DIGBY_K"] }
    index($0, k "=") == 1 {
      print substr($0, length(k) + 2)
      exit
    }
  ' "${DIR}/.env" 2>/dev/null || true
}

set_env_key() {
  _sk="$1"
  _sv="$2"
  [ -f "${DIR}/.env" ] || die ".env not found in ${DIR} — run install.sh first"
  _st="$(mktemp "${DIR}/.digby-env.XXXXXX")" || die "could not create temp .env file"
  DIGBY_K="$_sk" DIGBY_V="$_sv" awk '
    BEGIN { k = ENVIRON["DIGBY_K"]; v = ENVIRON["DIGBY_V"]; done = 0 }
    {
      if (!done && index($0, k "=") == 1) {
        print k "=" v
        done = 1
      } else {
        print $0
      }
    }
    END {
      if (!done) print k "=" v
    }
  ' "${DIR}/.env" >"$_st" || { rm -f "$_st"; die "failed updating $_sk in .env"; }
  chmod 600 "$_st"
  mv "$_st" "${DIR}/.env"
}

acquire_lock() {
  if mkdir "$LOCK_DIR" 2>/dev/null; then
    printf '%s\n' "$$" > "${LOCK_DIR}/pid"
    trap 'rm -rf "$LOCK_DIR"' EXIT INT TERM
    return 0
  fi
  if [ -f "${LOCK_DIR}/pid" ]; then
    _old_pid="$(cat "${LOCK_DIR}/pid" 2>/dev/null || true)"
    case "$_old_pid" in
      ''|*[!0-9]*) _old_pid="" ;;
    esac
    if [ -n "$_old_pid" ] && ! kill -0 "$_old_pid" 2>/dev/null; then
      rm -rf "$LOCK_DIR"
      if mkdir "$LOCK_DIR" 2>/dev/null; then
        printf '%s\n' "$$" > "${LOCK_DIR}/pid"
        trap 'rm -rf "$LOCK_DIR"' EXIT INT TERM
        return 0
      fi
    fi
  fi
  return 1
}

# Build docker compose profile args (preserves optional local STT when enabled).
compose_profile_args() {
  _stt_url="$(get_env_key STT_BASE_URL)"
  case "$_stt_url" in
    http://stt:*|http://stt/*|https://stt:*)
      printf '%s' "--profile stt"
      return 0
      ;;
  esac
  if docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'digby-stt'; then
    printf '%s' "--profile stt"
    return 0
  fi
  return 0
}

json_escape() {
  printf '%s' "$1" | awk '
    BEGIN { ORS = "" }
    {
      gsub(/\\/, "\\\\")
      gsub(/"/, "\\\"")
      gsub(/\r/, "")
      gsub(/\t/, "\\t")
      if (NR > 1) printf "\\n"
      printf "%s", $0
    }
  '
}

write_status() {
  _ws_mode="$1"
  _ws_tag="$2"
  _ws_result="$3"
  _ws_reason="$4"
  _ws_by="$5"
  _ws_rev="$6"
  _ws_logpath="$7"

  mkdir -p "$STATE_DIR"
  _ws_at="$(date -u '+%Y-%m-%dT%H:%M:%SZ')"
  _ws_tail=""
  if [ -f "$_ws_logpath" ]; then
    _ws_tail="$(tail -n 40 "$_ws_logpath" 2>/dev/null || true)"
  fi

  _ws_tmp="$(mktemp "${STATE_DIR}/.status.XXXXXX")" || return 1
  {
    printf '{"at":"%s","mode":"%s","tag":"%s","result":"%s",' \
      "$(json_escape "$_ws_at")" \
      "$(json_escape "$_ws_mode")" \
      "$(json_escape "$_ws_tag")" \
      "$(json_escape "$_ws_result")"
    if [ -n "$_ws_reason" ]; then
      printf '"reason":"%s",' "$(json_escape "$_ws_reason")"
    else
      printf '"reason":null,'
    fi
    if [ -n "$_ws_rev" ]; then
      printf '"revision":"%s",' "$(json_escape "$_ws_rev")"
    else
      printf '"revision":null,'
    fi
    printf '"by":"%s","logTail":"%s"}\n' \
      "$(json_escape "$_ws_by")" \
      "$(json_escape "$_ws_tail")"
  } > "$_ws_tmp"
  chmod 664 "$_ws_tmp" 2>/dev/null || true
  mv -f "$_ws_tmp" "$STATUS_FILE"
  chmod 664 "$_ws_logpath" 2>/dev/null || true
}

read_backend_revision() {
  docker inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' digby-backend 2>/dev/null \
    || docker exec digby-backend printenv DEPLOY_SHA 2>/dev/null \
    || true
}

wait_backend_healthy() {
  _wb_max="${DIGBY_HEALTH_WAIT_SECS:-120}"
  _wb_i=0
  while [ "$_wb_i" -lt "$_wb_max" ]; do
    _wb_st="$(docker inspect --format '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}' digby-backend 2>/dev/null || true)"
    if [ "$_wb_st" = "healthy" ]; then
      return 0
    fi
    sleep 2
    _wb_i=$((_wb_i + 2))
  done
  return 1
}

fetch_file() {
  _ff_url="$1"
  _ff_dst="$2"
  _ff_tmp="$(mktemp "$(dirname "$_ff_dst")/.digby-fetch.XXXXXX")" || return 1
  if have curl; then
    curl -fsSL "$_ff_url" -o "$_ff_tmp" || { rm -f "$_ff_tmp"; return 1; }
  elif have wget; then
    wget -qO "$_ff_tmp" "$_ff_url" || { rm -f "$_ff_tmp"; return 1; }
  else
    rm -f "$_ff_tmp"
    return 1
  fi
  chmod 644 "$_ff_tmp"
  mv -f "$_ff_tmp" "$_ff_dst"
}

run_update() {
  _ru_by="$1"
  _ru_req_tag="$2"
  _ru_log="$3"

  mkdir -p "$STATE_DIR"
  : > "$_ru_log"
  log_line() {
    _ll="[$(date -u '+%Y-%m-%dT%H:%M:%SZ')] $*"
    printf '%s\n' "$_ll" >> "$_ru_log"
    if [ "$QUIET_AUTO" != "1" ]; then
      say "$*"
    fi
  }

  cd "$DIR"
  if [ ! -f "$COMPOSE_FILE" ]; then
    log_line "ERROR: ${COMPOSE_FILE} not found in ${DIR}."
    write_status "pull" "${_ru_req_tag:-keep}" "failed" "${COMPOSE_FILE} not found in ${DIR}" "$_ru_by" "" "$_ru_log"
    return 1
  fi

  have docker || {
    log_line "ERROR: docker not found on PATH."
    write_status "pull" "${_ru_req_tag:-keep}" "failed" "docker not found on PATH" "$_ru_by" "" "$_ru_log"
    return 1
  }
  docker compose version >/dev/null 2>&1 || {
    log_line "ERROR: docker compose v2 is required."
    write_status "pull" "${_ru_req_tag:-keep}" "failed" "docker compose v2 required" "$_ru_by" "" "$_ru_log"
    return 1
  }

  validate_tag "$_ru_req_tag" || {
    log_line "ERROR: invalid release tag '${_ru_req_tag}'."
    write_status "pull" "invalid" "failed" "invalid image tag" "$_ru_by" "" "$_ru_log"
    return 1
  }

  # Optional isolation boundary (mirrors deploy.sh): if DIGBY_INSTANCE is non-prod
  # and DIGBY_PROD_REGISTRY is explicitly set, refuse pulling from it.
  _env_reg="$(get_env_key DIGBY_IMAGE_REGISTRY)"
  _reg="${DIGBY_IMAGE_REGISTRY:-${_env_reg:-ghcr.io/canada-quant}}"
  if [ -n "${DIGBY_PROD_REGISTRY:-}" ] && [ "${DIGBY_INSTANCE:-selfhost}" != "prod" ]; then
    case "$_reg" in
      *"${DIGBY_PROD_REGISTRY}"*)
        log_line "ERROR: refusing to pull production registry '${_reg}' on non-prod instance."
        write_status "pull" "${_ru_req_tag:-keep}" "failed" "refused production registry" "$_ru_by" "" "$_ru_log"
        return 1
        ;;
    esac
  fi

  if [ "$REFRESH_COMPOSE" = "1" ]; then
    _bak="${COMPOSE_FILE}.bak.$(date -u '+%Y%m%dT%H%M%SZ')"
    cp "$COMPOSE_FILE" "$_bak"
    if fetch_file "${RAW}/${COMPOSE_FILE}" "$COMPOSE_FILE"; then
      log_line "Refreshed ${COMPOSE_FILE} (backup saved to ${_bak})."
    else
      mv -f "$_bak" "$COMPOSE_FILE"
      log_line "ERROR: failed refreshing ${COMPOSE_FILE} from ${RAW}."
      write_status "pull" "${_ru_req_tag:-keep}" "failed" "failed refreshing compose file" "$_ru_by" "" "$_ru_log"
      return 1
    fi
  fi

  _env_tag="$(get_env_key DIGBY_IMAGE_TAG)"
  _effective_tag="${_ru_req_tag:-${_env_tag:-latest}}"
  _profiles="$(compose_profile_args)"

  # Snapshot image IDs of running core services BEFORE pull so we skip restarts
  # when images are already up to date.
  _before_ids="$(docker inspect --format '{{.Image}}' digby-backend digby-worker digby-frontend 2>/dev/null | tr '\n' ' ' || true)"

  log_line "Pulling Digby images (registry=${_reg}, tag=${_effective_tag})..."
  if [ -n "$_ru_req_tag" ]; then
    # shellcheck disable=SC2086
    if ! DIGBY_IMAGE_TAG="$_ru_req_tag" docker compose -f "$COMPOSE_FILE" $_profiles pull >> "$_ru_log" 2>&1; then
      log_line "ERROR: docker compose pull failed."
      write_status "pull" "$_effective_tag" "failed" "docker compose pull failed" "$_ru_by" "" "$_ru_log"
      return 1
    fi
  else
    # shellcheck disable=SC2086
    if ! docker compose -f "$COMPOSE_FILE" $_profiles pull >> "$_ru_log" 2>&1; then
      log_line "ERROR: docker compose pull failed."
      write_status "pull" "$_effective_tag" "failed" "docker compose pull failed" "$_ru_by" "" "$_ru_log"
      return 1
    fi
  fi

  # Compare running container image IDs vs freshly pulled image IDs.
  _changed=0
  if [ "$FORCE" = "1" ] || [ -z "$(printf '%s' "$_before_ids" | tr -d ' ')" ]; then
    _changed=1
  else
    for _cid in digby-backend digby-worker digby-frontend; do
      _run_img="$(docker inspect --format '{{.Image}}' "$_cid" 2>/dev/null || true)"
      _cfg_img="$(docker inspect --format '{{.Config.Image}}' "$_cid" 2>/dev/null || true)"
      _new_img=""
      [ -n "$_cfg_img" ] && _new_img="$(docker image inspect --format '{{.Id}}' "$_cfg_img" 2>/dev/null || true)"
      if [ -n "$_new_img" ] && [ "$_run_img" != "$_new_img" ]; then
        _changed=1
      fi
    done
    if [ -n "$_ru_req_tag" ] && [ "$_ru_req_tag" != "${_env_tag:-latest}" ]; then
      _changed=1
    fi
  fi

  if [ "$_changed" = "0" ] && [ "$ACTION" != "from_request" ]; then
    log_line "Digby is already up to date (tag=${_effective_tag}) — no restart needed."
    if [ "$QUIET_AUTO" != "1" ]; then
      _rev="$(read_backend_revision)"
      write_status "pull" "$_effective_tag" "success" "" "$_ru_by" "$_rev" "$_ru_log"
    fi
    return 0
  fi

  log_line "Applying update (recreating changed containers)..."
  if [ -n "$_ru_req_tag" ]; then
    # shellcheck disable=SC2086
    if ! DIGBY_IMAGE_TAG="$_ru_req_tag" docker compose -f "$COMPOSE_FILE" $_profiles up -d --remove-orphans >> "$_ru_log" 2>&1; then
      log_line "ERROR: docker compose up failed."
      write_status "pull" "$_effective_tag" "failed" "docker compose up failed" "$_ru_by" "" "$_ru_log"
      return 1
    fi
  else
    # shellcheck disable=SC2086
    if ! docker compose -f "$COMPOSE_FILE" $_profiles up -d --remove-orphans >> "$_ru_log" 2>&1; then
      log_line "ERROR: docker compose up failed."
      write_status "pull" "$_effective_tag" "failed" "docker compose up failed" "$_ru_by" "" "$_ru_log"
      return 1
    fi
  fi

  log_line "Waiting for digby-backend to become healthy..."
  if ! wait_backend_healthy; then
    log_line "ERROR: digby-backend did not become healthy within timeout."
    write_status "pull" "$_effective_tag" "failed" "backend health check timed out" "$_ru_by" "" "$_ru_log"
    return 1
  fi

  _rev="$(read_backend_revision)"
  log_line "Update complete! Running revision: ${_rev:-unknown} (tag=${_effective_tag})."
  write_status "pull" "$_effective_tag" "success" "" "$_ru_by" "$_rev" "$_ru_log"
  return 0
}

parse_request_field() {
  _prf_file="$1"
  _prf_key="$2"
  if have python3; then
    python3 - "$_prf_file" "$_prf_key" <<'PY' 2>/dev/null || true
import json, sys
try:
    data = json.load(open(sys.argv[1], encoding="utf-8"))
    val = data.get(sys.argv[2], "")
    print("" if val is None else str(val))
except Exception:
    pass
PY
  else
    # Minimal POSIX fallback for flat JSON strings like {"mode":"pull","tag":"","by":"admin"}.
    awk -v k="\"${_prf_key}\"" '
      {
        p = index($0, k)
        if (p > 0) {
          s = substr($0, p + length(k))
          sub(/^[[:space:]]*:[[:space:]]*"/, "", s)
          sub(/".*/, "", s)
          print s
          exit
        }
      }
    ' "$_prf_file" 2>/dev/null || true
  fi
}

handle_from_request() {
  # No pending request ⇒ exit silently without touching status.json or deploy.log.
  [ -f "$REQ_FILE" ] || exit 0

  if ! acquire_lock; then
    write_status "pull" "keep" "failed" "another update is already running" "ui" "" "$LOG_FILE"
    mv -f "$REQ_FILE" "${STATE_DIR}/request.done.json" 2>/dev/null || true
    exit 1
  fi

  _req_mode="$(parse_request_field "$REQ_FILE" "mode")"
  _req_tag="$(parse_request_field "$REQ_FILE" "tag")"
  _req_by="$(parse_request_field "$REQ_FILE" "by")"
  _req_refresh="$(parse_request_field "$REQ_FILE" "refreshCompose")"
  [ -n "$_req_mode" ] || _req_mode="pull"
  [ -n "$_req_by" ] || _req_by="ui"
  case "$_req_refresh" in
    1|true|True|TRUE) REFRESH_COMPOSE=1 ;;
  esac

  if [ "$_req_mode" != "pull" ]; then
    mkdir -p "$STATE_DIR"
    printf 'Stock-image updater only handles pull mode (received mode=%s).\n' "$_req_mode" > "$LOG_FILE"
    write_status "$_req_mode" "${_req_tag:-keep}" "failed" "stock updater only supports pull mode" "$_req_by" "" "$LOG_FILE"
    mv -f "$REQ_FILE" "${STATE_DIR}/request.done.json" 2>/dev/null || true
    exit 1
  fi

  _rc=0
  run_update "$_req_by" "$_req_tag" "$LOG_FILE" || _rc=$?
  mv -f "$REQ_FILE" "${STATE_DIR}/request.done.json" 2>/dev/null || true
  exit "$_rc"
}

launchctl_load() {
  _ll_plist="$1"
  [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" = "1" ] && return 0
  have launchctl || return 0
  _uid="$(id -u)"
  launchctl bootout "gui/${_uid}" "$_ll_plist" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "gui/${_uid}" "$_ll_plist" >/dev/null 2>&1; then
    launchctl load -w "$_ll_plist" >/dev/null 2>&1 || true
  fi
}

launchctl_unload() {
  _lu_plist="$1"
  [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" = "1" ] && return 0
  have launchctl || return 0
  _uid="$(id -u)"
  launchctl bootout "gui/${_uid}" "$_lu_plist" >/dev/null 2>&1 \
    || launchctl unload -w "$_lu_plist" >/dev/null 2>&1 \
    || true
}

# Unload and remove a LaunchAgent plist. Returns 1 when the file did not exist.
remove_plist() {
  _rp_plist="$1"
  [ -f "$_rp_plist" ] || return 1
  launchctl_unload "$_rp_plist"
  rm -f "$_rp_plist"
  return 0
}

enable_auto() {
  [ -f "$SCRIPT_ABS" ] || die "save update.sh inside your Digby directory before enabling automatic updates"
  validate_safe_path "$DIR"
  validate_safe_path "$SCRIPT_ABS"
  mkdir -p "$STATE_DIR"

  if [ "$HOST_OS" = "Darwin" ]; then
    mkdir -p "$LAUNCH_AGENTS_DIR"
    # Retire a pre-rename LaunchAgent so the legacy label stops firing.
    remove_plist "$LEGACY_AUTO_PLIST" || true
    _mac_home="${HOME:-/Users/root}"
    validate_safe_path "$_mac_home"
    _mac_path="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:${_mac_home}/.orbstack/bin:${_mac_home}/.rd/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    if [ "$AUTO_SCHEDULE" = "hourly" ]; then
      _sched_xml="  <key>StartInterval</key>
  <integer>3600</integer>"
      _sched_desc="every hour"
    else
      _sched_xml="  <key>StartCalendarInterval</key>
  <dict>
    <key>Hour</key>
    <integer>${AUTO_HOUR}</integer>
    <key>Minute</key>
    <integer>0</integer>
  </dict>"
      _sched_desc="daily at $(printf '%02d:00' "$AUTO_HOUR")"
    fi
    cat > "$AUTO_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.digby.update</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${SCRIPT_ABS}</string>
    <string>--auto</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DIGBY_DIR</key>
    <string>${DIR}</string>
    <key>PATH</key>
    <string>${_mac_path}</string>
  </dict>
${_sched_xml}
  <key>StandardOutPath</key>
  <string>${AUTO_LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${AUTO_LOG_FILE}</string>
</dict>
</plist>
EOF
    launchctl_load "$AUTO_PLIST"
    say "Automatic stock-image updates enabled on macOS (${_sched_desc})."
    say "  LaunchAgent: ${AUTO_PLIST}"
    say "  Log:         ${AUTO_LOG_FILE}"
    say "  Disable:     ./update.sh --disable-auto"
    return 0
  fi

  # Linux: prefer systemd --user timer; fall back to user crontab.
  if [ "${DIGBY_FORCE_CRON:-0}" != "1" ] && have systemctl && { [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" = "1" ] || systemctl --user show-environment >/dev/null 2>&1; }; then
    mkdir -p "$SYSTEMD_USER_DIR"
    if [ "$AUTO_SCHEDULE" = "hourly" ]; then
      _on_cal="hourly"
      _sched_desc="every hour"
    else
      _on_cal="$(printf '*-*-* %02d:00:00' "$AUTO_HOUR")"
      _sched_desc="daily at $(printf '%02d:00' "$AUTO_HOUR")"
    fi
    cat > "${SYSTEMD_USER_DIR}/digby-stock-update.service" <<EOF
[Unit]
Description=Digby self-host published-image auto-update

[Service]
Type=oneshot
WorkingDirectory=${DIR}
Environment=DIGBY_DIR=${DIR}
ExecStart=/bin/sh "${SCRIPT_ABS}" --auto
EOF
    cat > "${SYSTEMD_USER_DIR}/digby-stock-update.timer" <<EOF
[Unit]
Description=Check for Digby published-image updates (${_sched_desc})

[Timer]
OnCalendar=${_on_cal}
RandomizedDelaySec=600
Persistent=true

[Install]
WantedBy=timers.target
EOF
    if [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" != "1" ]; then
      systemctl --user daemon-reload
      systemctl --user enable --now digby-stock-update.timer
    fi
    say "Automatic stock-image updates enabled via systemd --user (${_sched_desc})."
    say "  Timer:   ${SYSTEMD_USER_DIR}/digby-stock-update.timer"
    say "  Disable: ./update.sh --disable-auto"
    return 0
  fi

  if have crontab; then
    if [ "$AUTO_SCHEDULE" = "hourly" ]; then
      _cron_expr="0 * * * *"
      _sched_desc="every hour"
    else
      _cron_expr="0 ${AUTO_HOUR} * * *"
      _sched_desc="daily at $(printf '%02d:00' "$AUTO_HOUR")"
    fi
    _cron_line="${_cron_expr} DIGBY_DIR=\"${DIR}\" /bin/sh \"${SCRIPT_ABS}\" --auto >> \"${AUTO_LOG_FILE}\" 2>&1 # digby-stock-auto-update"
    _existing="$(crontab -l 2>/dev/null | grep -v '# digby-stock-auto-update' || true)"
    if [ -n "$_existing" ]; then
      printf '%s\n%s\n' "$_existing" "$_cron_line" | crontab -
    else
      printf '%s\n' "$_cron_line" | crontab -
    fi
    say "Automatic stock-image updates enabled via user crontab (${_sched_desc})."
    say "  Disable: ./update.sh --disable-auto"
    return 0
  fi

  die "neither launchd, systemd --user, nor crontab is available on this host"
}

disable_auto() {
  _removed=0
  if remove_plist "$AUTO_PLIST"; then _removed=1; fi
  if remove_plist "$LEGACY_AUTO_PLIST"; then _removed=1; fi
  if [ -f "${SYSTEMD_USER_DIR}/digby-stock-update.timer" ] || [ -f "${SYSTEMD_USER_DIR}/digby-stock-update.service" ]; then
    if [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" != "1" ] && have systemctl; then
      systemctl --user disable --now digby-stock-update.timer >/dev/null 2>&1 || true
    fi
    rm -f "${SYSTEMD_USER_DIR}/digby-stock-update.timer" "${SYSTEMD_USER_DIR}/digby-stock-update.service"
    if [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" != "1" ] && have systemctl; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
    _removed=1
  fi
  if have crontab; then
    _cur="$(crontab -l 2>/dev/null || true)"
    if printf '%s\n' "$_cur" | grep -q '# digby-stock-auto-update'; then
      printf '%s\n' "$_cur" | grep -v '# digby-stock-auto-update' | crontab - || true
      _removed=1
    fi
  fi
  if [ "$_removed" = "1" ]; then
    say "Automatic stock-image updates disabled."
  else
    say "Automatic stock-image updates were not enabled."
  fi
}

enable_deploy_button() {
  [ -f "$SCRIPT_ABS" ] || die "save update.sh inside your Digby directory before enabling the Deploy button watcher"
  validate_safe_path "$DIR"
  validate_safe_path "$SCRIPT_ABS"
  mkdir -p "$STATE_DIR"
  chmod 0775 "$STATE_DIR" 2>/dev/null || true
  set_env_key "DEPLOY_ENABLED" "1"

  if [ "$HOST_OS" = "Darwin" ]; then
    mkdir -p "$LAUNCH_AGENTS_DIR"
    # Retire a pre-rename watcher so the legacy label stops firing.
    remove_plist "$LEGACY_WATCH_PLIST" || true
    _mac_home="${HOME:-/Users/root}"
    validate_safe_path "$_mac_home"
    _mac_path="/opt/homebrew/bin:/usr/local/bin:/Applications/Docker.app/Contents/Resources/bin:${_mac_home}/.orbstack/bin:${_mac_home}/.rd/bin:/usr/bin:/bin:/usr/sbin:/sbin"
    cat > "$WATCH_PLIST" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>ai.digby.deploy-watch</string>
  <key>ProgramArguments</key>
  <array>
    <string>/bin/sh</string>
    <string>${SCRIPT_ABS}</string>
    <string>--from-request</string>
  </array>
  <key>WorkingDirectory</key>
  <string>${DIR}</string>
  <key>EnvironmentVariables</key>
  <dict>
    <key>DIGBY_DIR</key>
    <string>${DIR}</string>
    <key>PATH</key>
    <string>${_mac_path}</string>
  </dict>
  <key>WatchPaths</key>
  <array>
    <string>${STATE_DIR}</string>
  </array>
  <key>ThrottleInterval</key>
  <integer>5</integer>
  <key>StandardOutPath</key>
  <string>${AUTO_LOG_FILE}</string>
  <key>StandardErrorPath</key>
  <string>${AUTO_LOG_FILE}</string>
</dict>
</plist>
EOF
    launchctl_load "$WATCH_PLIST"
    say "In-app Deploy button enabled on macOS (LaunchAgent WatchPaths)."
    say "  Watcher: ${WATCH_PLIST}"
  elif have systemctl && { [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" = "1" ] || systemctl --user show-environment >/dev/null 2>&1; }; then
    mkdir -p "$SYSTEMD_USER_DIR"
    cat > "${SYSTEMD_USER_DIR}/digby-deploy-watch.service" <<EOF
[Unit]
Description=Digby self-host in-app Deploy button runner (published images)

[Service]
Type=oneshot
WorkingDirectory=${DIR}
Environment=DIGBY_DIR=${DIR}
ExecStart=/bin/sh "${SCRIPT_ABS}" --from-request
EOF
    cat > "${SYSTEMD_USER_DIR}/digby-deploy-watch.path" <<EOF
[Unit]
Description=Watch for Digby in-app Deploy requests

[Path]
PathModified=${REQ_FILE}
Unit=digby-deploy-watch.service

[Install]
WantedBy=default.target
EOF
    if [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" != "1" ]; then
      systemctl --user daemon-reload
      systemctl --user enable --now digby-deploy-watch.path
    fi
    say "In-app Deploy button enabled via systemd --user path unit."
    say "  Path unit: ${SYSTEMD_USER_DIR}/digby-deploy-watch.path"
  else
    say "Set DEPLOY_ENABLED=1 in .env."
    say "  Note: systemd --user is not active in this shell — install deploy/selfhost/digby-deploy.path"
    say "  for root systemd, or run ./update.sh directly whenever updates are available."
  fi

  # Apply DEPLOY_ENABLED=1 to running backend/worker right away if the stack is up.
  if [ "${DIGBY_SKIP_DOCKER_RELOAD:-0}" != "1" ] && have docker && docker ps --format '{{.Names}}' 2>/dev/null | grep -qx 'digby-backend'; then
    _profiles="$(compose_profile_args)"
    say "Reloading backend and worker to unlock the Deploy button in the UI..."
    # shellcheck disable=SC2086
    docker compose -f "${DIR}/${COMPOSE_FILE}" $_profiles up -d backend worker >/dev/null 2>&1 || true
  fi
}

disable_deploy_button() {
  if [ -f "${DIR}/.env" ]; then
    set_env_key "DEPLOY_ENABLED" "0"
  fi
  remove_plist "$WATCH_PLIST" || true
  remove_plist "$LEGACY_WATCH_PLIST" || true
  if [ -f "${SYSTEMD_USER_DIR}/digby-deploy-watch.path" ] || [ -f "${SYSTEMD_USER_DIR}/digby-deploy-watch.service" ]; then
    if [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" != "1" ] && have systemctl; then
      systemctl --user disable --now digby-deploy-watch.path >/dev/null 2>&1 || true
    fi
    rm -f "${SYSTEMD_USER_DIR}/digby-deploy-watch.path" "${SYSTEMD_USER_DIR}/digby-deploy-watch.service"
    if [ "${DIGBY_SKIP_SERVICE_RELOAD:-0}" != "1" ] && have systemctl; then
      systemctl --user daemon-reload >/dev/null 2>&1 || true
    fi
  fi
  say "In-app Deploy button watcher disabled (DEPLOY_ENABLED=0)."
}

show_status() {
  _reg="$(get_env_key DIGBY_IMAGE_REGISTRY)"
  _tag="$(get_env_key DIGBY_IMAGE_TAG)"
  _dep="$(get_env_key DEPLOY_ENABLED)"
  _auto="disabled"
  if [ -f "$AUTO_PLIST" ]; then
    _auto="enabled (macOS LaunchAgent: ${AUTO_PLIST})"
  elif [ -f "$LEGACY_AUTO_PLIST" ]; then
    _auto="enabled (macOS LaunchAgent: ${LEGACY_AUTO_PLIST})"
  elif [ -f "${SYSTEMD_USER_DIR}/digby-stock-update.timer" ]; then
    _auto="enabled (systemd --user timer)"
  elif have crontab && crontab -l 2>/dev/null | grep -q '# digby-stock-auto-update'; then
    _auto="enabled (user crontab)"
  fi
  _watch="disabled"
  if [ -f "$WATCH_PLIST" ]; then
    _watch="enabled (macOS LaunchAgent WatchPaths)"
  elif [ -f "$LEGACY_WATCH_PLIST" ]; then
    _watch="enabled (macOS LaunchAgent WatchPaths)"
  elif [ -f "${SYSTEMD_USER_DIR}/digby-deploy-watch.path" ]; then
    _watch="enabled (systemd --user path unit)"
  fi
  say "Digby self-host updater status"
  say "  Install directory:     ${DIR}"
  say "  Compose file:          ${COMPOSE_FILE}"
  say "  Image registry / tag:  ${_reg:-ghcr.io/canada-quant} : ${_tag:-latest}"
  say "  Automatic updates:     ${_auto}"
  say "  In-app Deploy button:  DEPLOY_ENABLED=${_dep:-0} (host watcher: ${_watch})"
  if [ -f "$STATUS_FILE" ]; then
    say "  Last update status:    $(cat "$STATUS_FILE")"
  else
    say "  Last update status:    none recorded yet"
  fi
}

case "$ACTION" in
  from_request) handle_from_request ;;
  enable_auto) enable_auto ;;
  disable_auto) disable_auto ;;
  enable_deploy_button) enable_deploy_button ;;
  disable_deploy_button) disable_deploy_button ;;
  status) show_status ;;
  update)
    if ! acquire_lock; then
      die "another Digby update is already running (lock: ${LOCK_DIR})"
    fi
    run_update "$([ "$QUIET_AUTO" = "1" ] && printf 'auto-update' || printf 'manual')" "$TAG_OVERRIDE" "$([ "$QUIET_AUTO" = "1" ] && printf '%s' "$AUTO_LOG_FILE" || printf '%s' "$LOG_FILE")"
    ;;
esac
